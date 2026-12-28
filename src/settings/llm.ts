import { DEFAULT_ANSWER } from '../answer/defaults.js';
/**
 * LLM 设置门面（spec §3.2 / §4，决策 D2：HTTP 路由归 T5，本文件只提供 view/save/clearKey/test）。
 *
 * 事务边界（顺序不可变，全部复用 T2 的 `createSettingsService` 唯一写入口；I-1/I-4 修复后
 * 意图随 **per-call hooks** 传入，不存在构造期全局状态）：
 *   校验（模型目录 + 档位 + 互斥字段）→
 *   `settings.apply(patch, { hooks })` →
 *     ├─ `beforeBuild`：把"本次要保存 / 当前 DPAPI"的 key 临时注入 **新** `apiKeyEnv`（env 租约），
 *     │   保证 build 期就能判定 answer 可用（只改 apiKeyEnv 时不再建成 undefined）；
 *     ├─ 有配置变化：`beforePersist`（DPAPI 密钥 → 渲染+校验运行时 profile → 同步 env）
 *     │   → 备份/原子写/读回；
 *     └─ 仅密钥变化也在队列中刷新运行能力，跳过 config.json 写入
 *   失败：T2 先调用 `beforeBuild` 返回的 undo（精确还原 env），再调 `afterRollback`
 *   （恢复旧密钥 → 恢复旧 profile 文本 → 恢复 env），原错误原样上抛。
 *
 * 安全（S3/S7）：`apiKey` 只进内存；`config.json` 永不出现 key 字段（T2 已有明文守卫）；
 * 视图形状不含任何 key 字段；日志只打 `source`，不打变量名/值；错误文案不含 key。
 */
import type { AnswerConfig, AppConfig, LlmConfig, ReasoningEffort } from '../types.js';
import { defaultConfig } from '../config.js';
import { SettingsError } from './errors.js';
import { availableEfforts, modelCapability, resolveEffort } from './llm-catalog.js';
import type { EnvInjectionLease, KeySource, LlmKeyManager } from './llm-key.js';
import {
  ensureRuntimeProfile,
  readProfilePatchText,
  writeProfilePatchAtomic,
} from './llm-profile.js';
import type { SecretStore } from './llm-secret-store.js';
import { isOpenCodeGo, testLlmConnection } from './llm-test.js';
import type { LlmTestResult } from './llm-test.js';
import type { ApplySettingsHooks, ApplySettingsRunOptions, SettingsUndo } from './service.js';
import type { ApplySettingsResult, SettingsPatch } from './types.js';

/** spec §3.2 的视图 + 2 个 additive 字段（`availableReasoningEffortsSource` / `lastTest`）。 */
export interface LlmSettingsView {
  digest?: string;
  baseUrl: string;
  api: 'chat-completions';
  model: string;
  /** `'auto'` 或具体档位（旧配置无该键 → `'auto'`）。 */
  reasoningEffort: string;
  apiKeyEnv: string;
  /** DPAPI 里是否已存密钥（env 由 `keySource` 表示）。 */
  keyConfigured: boolean;
  /** `dpapi` > `env` > `none`。 */
  keySource: KeySource;
  /** 该模型可选的显式档位（不含 `auto`，页面自行加 `auto` 项）。 */
  availableReasoningEfforts: readonly string[];
  /** `catalog` = 命中内置目录；`fallback` = 未知模型的固定枚举（页面提示"未被模型确认"）。 */
  availableReasoningEffortsSource: 'catalog' | 'fallback';
  answer: Pick<AnswerConfig, 'mode' | 'candidateTopK' | 'timeoutMs' | 'citationCheck'> & { useDsh?: boolean };
  /** 最近一次测试连接结果（内存，不持久化）。 */
  lastTest?: { ok: boolean; at: string; detail?: string };
}

export interface LlmSettingsSaveInput {
  baseUrl: string;
  api?: 'chat-completions';
  model: string;
  reasoningEffort: ReasoningEffort;
  apiKeyEnv: string;
  /** 只进内存；与 `clearKey` 同时出现 → `EINVALID`。 */
  apiKey?: string;
  clearKey?: boolean;
  answer?: Partial<Pick<AnswerConfig, 'useDsh' | 'mode' | 'candidateTopK' | 'timeoutMs' | 'citationCheck'>>;
  expectedDigest?: string;
}

export interface LlmSettingsSaveResult extends Omit<ApplySettingsResult, 'requiresRestart'> {
  keySource: KeySource;
  availableReasoningEfforts: readonly string[];
}

export interface LlmSettings {
  view(): LlmSettingsView;
  save(input: LlmSettingsSaveInput): Promise<LlmSettingsSaveResult>;
  /** 清除 DPAPI 密钥 + 撤销 env 注入；不改 baseUrl/model（走 noop 语义）。 */
  clearKey(options?: { expectedDigest?: string }): Promise<LlmSettingsSaveResult>;
  /** 缺省用当前配置；body 覆盖项只在内存生效，不落盘。非法档位 → `EINVALID`（不发请求）。 */
  test(overrides?: Partial<LlmSettingsSaveInput>): Promise<LlmTestResult>;
}

/** 门面依赖的最小 settings 能力（结构化，便于用假实现做单测）。 */
export interface LlmSettingsTarget {
  snapshot?(): { digest: string };
  config(): AppConfig;
  apply(patch: SettingsPatch, options?: ApplySettingsRunOptions): Promise<ApplySettingsResult>;
}

/** 一次保存里"配置之外的伴随写"意图。 */
export interface LlmCompanionIntent {
  /** 本次要保存的明文 key（undefined = 不动密钥）。 */
  key?: string | undefined;
  /** 本次要清除密钥。 */
  clear?: boolean;
}

/** `begin()` 的入参（一次保存一份；**不得**跨事务共享）。 */
export interface LlmCompanionState {
  intent: LlmCompanionIntent;
  targetStore?: SecretStore;
  /** 新配置的 `apiKeyEnv`（决定临时注入到哪个变量）。 */
  apiKeyEnv: string;
  /**
   * 返回"事务开始前的有效 llm"（回滚时用它恢复 env）。
   * 用函数而不是值：事务在 T2 FIFO 里串行执行，求值时才读当前配置，避免并发 save 读到陈旧值。
   */
  previousLlm: () => LlmConfig | undefined;
}

/**
 * 一次保存的事务伴随写（T2 `ApplySettingsRunOptions.hooks` 的实现）。
 * 所有状态都是**闭包局部变量**：两个并发 save 的意图互不串扰（I-4）。
 */
export interface LlmCompanionTransaction {
  /** build 之前：临时注入 key（env 租约），返回失败时的 undo。 */
  beforeBuild(next: AppConfig): Promise<SettingsUndo | void>;
  /** build 成功、落盘之前：写 DPAPI 密钥 → 渲染运行时 profile（含 Config() 校验）→ 同步 env。 */
  beforePersist(next: AppConfig): Promise<void>;
  /** 任一失败：恢复旧密钥 / 旧 profile 文本 / 旧 env（每步独立 try，不得抛出）。 */
  afterRollback(next: AppConfig, cause: unknown): Promise<void>;
}

/** 伴随写协调器：`begin()` 只创建事务对象，自身不持有任何可变状态。 */
export interface LlmCompanion {
  begin(state: LlmCompanionState): LlmCompanionTransaction;
}

export interface LlmCompanionDeps {
  secret: SecretStore;
  keys: LlmKeyManager;
  dataDir: string;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 创建伴随写协调器（**无状态**工厂：每次 `begin()` 返回独立的 per-call hooks）。 */
export function createLlmCompanion(deps: LlmCompanionDeps): LlmCompanion {
  const log = deps.log ?? (() => undefined);
  const error = deps.error ?? (() => undefined);

  const safeError = (line: string): void => {
    try {
      error(line);
    } catch {
      // 日志通道异常不得影响事务状态。
    }
  };

  /** 落密钥（幂等）；返回是否动过密钥文件。DPAPI 不可用时 clear 视为无事可做。 */
  const applySecret = async (secret: SecretStore, intent: LlmCompanionIntent): Promise<boolean> => {
    if (intent.key !== undefined) {
      await secret.set(intent.key);
      return true;
    }
    if (intent.clear === true && secret.available()) {
      await secret.clear();
      return true;
    }
    return false;
  };

  return {
    begin({ intent, apiKeyEnv, previousLlm: previousLlmOf, targetStore: secret = deps.secret }) {
      // —— 以下全部是本次事务的闭包状态（并发 save 之间互不可见）——
      let previousLlm: LlmConfig | undefined;
      let previousLlmCaptured = false;
      let previousKey: string | undefined;
      let previousKeyCaptured = false;
      let previousPatchText: string | undefined;
      let previousPatchCaptured = false;
      let wroteSecret = false;
      let wrotePatch = false;
      let lease: EnvInjectionLease | undefined;
      let undone = false;

      const capturePreviousLlm = (): LlmConfig | undefined => {
        if (!previousLlmCaptured) {
          previousLlm = previousLlmOf();
          previousLlmCaptured = true;
        }
        return previousLlm;
      };

      /** 事务开始前 DPAPI 里的 key（恢复用）；必须在写新密钥之前调用。 */
      const capturePreviousKey = async (): Promise<string | undefined> => {
        if (previousKeyCaptured) return previousKey;
        previousKeyCaptured = true;
        if (secret.has()) {
          try {
            previousKey = await secret.get();
          } catch {
            // 无法保存回滚副本时禁止覆盖原密钥。
            if (intent.key !== undefined || intent.clear) throw new Error('无法读取原密钥，已中止写入');
            previousKey = undefined;
          }
        }
        return previousKey;
      };

      return {
        async beforeBuild(next) {
          capturePreviousLlm();
          // 目标变量名以"即将生效的配置"为准（只改 apiKeyEnv 时也要注入到新名字，I-1）。
          const targetEnv = next.llm?.apiKeyEnv ?? apiKeyEnv;
          if (intent.key !== undefined) {
            lease = deps.keys.preview(targetEnv, intent.key);
          } else if (intent.clear === true) {
            // 清除意图：让 build 看到"没有我们注入的 key"（用户自己的同名变量保持原样）。
            lease = deps.keys.preview(targetEnv, undefined);
          } else {
            // 不改密钥：把当前 DPAPI key 预先注入新变量名（否则 build 按旧 env 判定 answer 不可用）。
            const stored = await capturePreviousKey();
            lease = deps.keys.preview(targetEnv, stored);
          }
          return () => {
            lease?.undo();
            undone = lease !== undefined;
          };
        },
        async beforePersist(next) {
          // 旧值快照必须在写新密钥/新 profile 之前取（回滚用）。
          capturePreviousLlm();
          await capturePreviousKey();
          // ① 密钥（幂等）：只有本次带 key/clear 才动文件。
          wroteSecret = intent.key !== undefined || (intent.clear === true && secret.available());
          await applySecret(secret, intent);
          // ② 运行时 profile：渲染 + Config() 校验后原子写（紧邻备份之前，缩短旧 runtime 的窗口）。
          const llm = next.llm;
          if (llm !== undefined) {
            if (!previousPatchCaptured) {
              previousPatchText = readProfilePatchText(deps.dataDir);
              previousPatchCaptured = true;
            }
            wrotePatch = (await ensureRuntimeProfile({ dataDir: deps.dataDir, llm })).changed;
          }
          // ③ env 注入（DPAPI 优先；apiKeyEnv 改名时旧名由 keys.sync 撤销并还原用户原值）。
          await deps.keys.sync(next.llm);
        },
        async afterRollback(_next, cause) {
          // 版本序：密钥 → profile 文本 → env；每步独立 try，失败只记日志（不得外抛）。
          if (wroteSecret) {
            try {
              if (previousKey === undefined) await secret.clear();
              else await secret.set(previousKey);
            } catch (err) {
              safeError(`[settings] 撤销密钥写入失败: ${messageOf(err)}`);
            }
          }
          if (wrotePatch && previousPatchText !== undefined) {
            try {
              writeProfilePatchAtomic(deps.dataDir, previousPatchText);
            } catch (err) {
              safeError(`[settings] 撤销 profile 写入失败: ${messageOf(err)}`);
            }
          }
          try {
            if (!undone) await deps.keys.sync(previousLlm);
          } catch (err) {
            safeError(`[settings] 撤销 env 注入失败: ${messageOf(err)}`);
          }
          log(`[settings] llm 事务已回滚 cause=${cause instanceof Error ? cause.name : typeof cause}`);
        },

      };
    },
  };
}

export interface LlmSettingsDeps {
  /** T2 服务（唯一写入口）。 */
  settings: LlmSettingsTarget;
  secret: SecretStore;
  keys: LlmKeyManager;
  companion: LlmCompanion;
  secretFor?: (llm: LlmConfig) => SecretStore;
  /** 缺省 `testLlmConnection`。 */
  tester?: typeof testLlmConnection;
  /** 缺省 `() => new Date()`。 */
  now?: () => Date;
  log?: (line: string) => void;
}

const DEFAULT_LLM = (): LlmConfig => {
  const llm = defaultConfig().llm;
  if (llm === undefined) throw new Error('缺少内置 LLM 默认配置');
  return llm;
};

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SettingsError(`配置保存失败：${field} 不能为空。`, {
      code: 'EINVALID',
      fields: [{ path: field, message: `${field} 不能为空` }],
    });
  }
  return value.trim();
}

/** 密钥存储不可用时的明确错误（E10：无明文 fallback、不静默忽略）。 */
function secretUnavailable(): SettingsError {
  return new SettingsError(
    '配置保存失败：当前环境不支持安全密钥存储（需要 Windows + PowerShell 5.1 的 DPAPI），'
      + '因此没有保存 API Key，配置未改动。可改用环境变量方式：设置 apiKeyEnv 并自行导出该变量。',
    {
      code: 'EINVALID',
      fields: [{
        path: 'llm.apiKey',
        message: 'llm.apiKey：当前环境不支持安全密钥存储（Windows DPAPI 不可用），未保存密钥',
      }],
    },
  );
}

/** 创建 LLM 设置门面。 */
export function createLlmSettings(deps: LlmSettingsDeps): LlmSettings {
  const { settings, secret, keys, companion } = deps;
  const tester = deps.tester ?? testLlmConnection;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  let lastTest: LlmSettingsView['lastTest'];

  const currentLlm = (): LlmConfig => settings.config().llm ?? DEFAULT_LLM();

  const view = (): LlmSettingsView => {
    const config: AppConfig = settings.config();
    const llm = config.llm ?? DEFAULT_LLM();
    const answer = config.answer ?? DEFAULT_ANSWER;
    const capability = modelCapability(llm.model);
    const digest = settings.snapshot?.().digest;
    return {
      ...(digest === undefined ? {} : { digest }),
      baseUrl: llm.baseUrl,
      api: 'chat-completions',
      model: llm.model,
      reasoningEffort: llm.reasoningEffort ?? 'auto',
      apiKeyEnv: llm.apiKeyEnv,
      keyConfigured: (deps.secretFor?.(llm) ?? secret).has(),
      keySource: keys.source(llm),
      availableReasoningEfforts: [...capability.efforts],
      availableReasoningEffortsSource: capability.source,
      answer: {
        useDsh: answer.useDsh,
        mode: answer.mode,
        candidateTopK: answer.candidateTopK,
        timeoutMs: answer.timeoutMs,
        citationCheck: answer.citationCheck,
      },
      ...(lastTest === undefined ? {} : { lastTest }),
    };
  };

  /** 保存 / 清除的一次事务（`clearKey` = 意图里带 clear 的保存）。 */
  const save = async (input: LlmSettingsSaveInput): Promise<LlmSettingsSaveResult> => {
    const baseUrl = requireText(input.baseUrl, 'llm.baseUrl');
    // `api` 只接受 chat-completions（Phase 1 固定；随后 config.ts 再校验一次）。
    if (input.api !== undefined && input.api !== 'chat-completions') {
      throw new SettingsError('配置保存失败：llm.api 只能为 chat-completions（Phase 1 固定）。', {
        code: 'EINVALID',
        fields: [{ path: 'llm.api', message: 'llm.api 只能为 chat-completions' }],
      });
    }
    const model = requireText(input.model, 'llm.model');
    const apiKeyEnv = requireText(input.apiKeyEnv, 'llm.apiKeyEnv');
    const effort: ReasoningEffort = input.reasoningEffort ?? 'auto';
    // 非法档位 → EINVALID + details.availableReasoningEfforts（spec §4.3 的 400）。
    resolveEffort(model, effort);

    if (input.apiKey !== undefined && input.clearKey === true) {
      throw new SettingsError('配置保存失败：apiKey 与 clearKey 不能同时提交。', {
        code: 'EINVALID',
        fields: [{ path: 'llm.apiKey', message: 'apiKey 与 clearKey 互斥' }],
      });
    }
    const target: LlmConfig = { baseUrl, api: 'chat-completions', model, apiKeyEnv, reasoningEffort: effort };
    const targetStore = deps.secretFor?.(target) ?? secret;
    if (isOpenCodeGo(baseUrl) && model.startsWith('opencode-go/')) {
      throw new SettingsError('请直接填写模型 ID，去掉 opencode-go/ 前缀。', { code: 'EINVALID' });
    }
    let pendingKey: string | undefined;
    if (input.apiKey !== undefined) {
      const trimmed = input.apiKey.trim();
      if (trimmed === '') {
        throw new SettingsError('配置保存失败：apiKey 不能为空字符串（不传该字段表示不修改密钥）。', {
          code: 'EINVALID',
          fields: [{ path: 'llm.apiKey', message: 'llm.apiKey 不能为空字符串' }],
        });
      }
      if (!targetStore.available()) throw secretUnavailable();
      pendingKey = trimmed;
    }

    if (targetStore !== secret && !input.clearKey && !pendingKey && !targetStore.has()
      && (!process.env[apiKeyEnv]?.trim() || (currentLlm().apiKeyEnv === apiKeyEnv && keys.source(currentLlm()) === 'dpapi'))) {
      throw new SettingsError('请填写目标服务的密钥。测试连接后需重新输入才能保存。', { code: 'EINVALID' });
    }
    const patch: SettingsPatch = {
      sections: {
        llm: target,
        ...(input.answer === undefined ? {} : { answer: input.answer }),
      },
      ...(input.expectedDigest === undefined ? {} : { expectedDigest: input.expectedDigest }),
    };

    // per-call 意图：事务内部求值 previousLlm（并发 save 不会读到陈旧配置）。
    const transaction = companion.begin({
      intent: { key: pendingKey, clear: input.clearKey === true },
      targetStore,
      apiKeyEnv,
      previousLlm: () => settings.config().llm,
    });
    const hooks: ApplySettingsHooks = {
      beforeBuild: (next) => {
        const old = currentLlm();
        if (!pendingKey && !input.clearKey && old.baseUrl.replace(/\/+$/, '') !== baseUrl.replace(/\/+$/, '')
            && (targetStore === secret || (deps.secretFor?.(old) ?? secret) === targetStore) && (targetStore.has()
              || (old.apiKeyEnv === apiKeyEnv && keys.source(old) === 'env'))) {
          throw new SettingsError('更换回答服务地址时请重新填写密钥，防止旧密钥发往其他服务。', { code: 'EINVALID' });
        }
        return transaction.beforeBuild(next);
      },
      beforePersist: (next) => transaction.beforePersist(next),
      afterRollback: (next, cause) => transaction.afterRollback(next, cause),
    };
    const result = await settings.apply(patch, {
      reason: 'llm', hooks, refreshRuntime: pendingKey !== undefined || input.clearKey === true,
    });

    if (!result.noop) lastTest = undefined;
    const nextLlm = settings.config().llm ?? DEFAULT_LLM();
    log(
      `[settings] llm saved model=${nextLlm.model} effort=${nextLlm.reasoningEffort ?? 'auto'}`
        + ` keySource=${keys.source(nextLlm)} noop=${String(result.noop)}`,
    );
    return {
      applied: result.applied,
      noop: result.noop,
      changed: result.changed,
      diff: result.diff,
      digest: result.digest,
      disposeTimedOut: result.disposeTimedOut,
      ...(result.disposeError === undefined ? {} : { disposeError: result.disposeError }),
      ...(result.backupPath === undefined ? {} : { backupPath: result.backupPath }),
      keySource: keys.source(nextLlm),
      availableReasoningEfforts: [...availableEfforts(nextLlm.model)],
    };
  };

  return {
    view,
    save,
    async clearKey(options = {}): Promise<LlmSettingsSaveResult> {
      const llm = currentLlm();
      return save({
        baseUrl: llm.baseUrl,
        model: llm.model,
        reasoningEffort: llm.reasoningEffort ?? 'auto',
        apiKeyEnv: llm.apiKeyEnv,
        clearKey: true,
        ...(options.expectedDigest === undefined ? {} : { expectedDigest: options.expectedDigest }),
      });
    },
    async test(overrides = {}): Promise<LlmTestResult> {
      const llm = currentLlm();
      const baseUrl = requireText(overrides.baseUrl ?? llm.baseUrl, 'llm.baseUrl');
      const model = requireText(overrides.model ?? llm.model, 'llm.model');
      const apiKeyEnv = requireText(overrides.apiKeyEnv ?? llm.apiKeyEnv, 'llm.apiKeyEnv');
      if (apiKeyEnv === 'STRATA_API_KEY' && !['127.0.0.1', '[::1]'].includes(URL.parse(baseUrl)?.hostname ?? '')) {
        throw new SettingsError('Strata 预设请使用本机回环地址。', { code: 'EINVALID' });
      }
      if (isOpenCodeGo(baseUrl) && model.startsWith('opencode-go/')) {
        throw new SettingsError('请直接填写模型 ID，去掉 opencode-go/ 前缀。', { code: 'EINVALID' });
      }
      const effort = overrides.reasoningEffort ?? llm.reasoningEffort ?? 'auto';
      // 先校验档位（非法 → EINVALID，不发请求）。
      resolveEffort(model, effort);
      const overrideKey = overrides.apiKey?.trim();
      const target = { ...llm, baseUrl, apiKeyEnv };
      const same = llm.baseUrl.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '');
      // 测试草稿只读取已绑定的密钥。换站不能回退到当前注入的环境变量。
      const other = deps.secretFor?.(target);
      const go = isOpenCodeGo(baseUrl);
      const apiKey = overrideKey || (same && apiKeyEnv === llm.apiKeyEnv ? await keys.current(llm)
        : other && other !== secret && other !== (deps.secretFor?.(llm) ?? secret) && other.has() ? await other.get()
        : go && apiKeyEnv === 'OPENCODE_API_KEY' && llm.apiKeyEnv !== apiKeyEnv ? process.env.OPENCODE_API_KEY
        : undefined);
      let result = await tester(
        { baseUrl, model, apiKeyEnv, reasoningEffort: effort },
        { env: {}, ...(apiKey === undefined ? {} : { apiKey }) },
      );
      // 匿名跨站测试不接受上游回显的任意正文。
      if (!same && !apiKey && !result.ok && !go) {
        result = { ...result, detail: '匿名测试失败，已隐藏上游响应（***）。请检查地址和密钥。' };
      }
      lastTest = {
        ok: result.ok,
        at: now().toISOString(),
        ...(result.detail === undefined ? {} : { detail: result.detail }),
      };
      log(`[settings] llm test ok=${String(result.ok)} latencyMs=${result.latencyMs}`);
      return result;
    },
  };
}
