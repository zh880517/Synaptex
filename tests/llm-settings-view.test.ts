/**
 * T3 LLM 设置门面（`src/settings/llm.ts`）：视图/保存/清除/测试连接/伴随写事务。
 *
 * 用**结构化假 target**（只有 config/apply）驱动门面，真实 `SecretStore`（内存替身）与真实
 * `LlmKeyManager`（注入 plain env 对象，不碰 process.env）。T2 的备份/原子写/回滚由
 * `llm-settings-hot-apply.test.ts` 用真实服务覆盖；这里覆盖门面语义与 `LlmCompanion` 的撤销逻辑。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { SettingsError } from '../src/settings/index.js';
import type { ApplySettingsRunOptions } from '../src/settings/index.js';
import { createLlmCompanion, createLlmSettings } from '../src/settings/llm.js';
import { createLlmKeyManager } from '../src/settings/llm-key.js';
import { ensureRuntimeProfile, readProfilePatchText } from '../src/settings/llm-profile.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import type { LlmTestResult } from '../src/settings/llm-test.js';
import type { ApplySettingsResult, SettingsPatch } from '../src/settings/types.js';
import type { AppConfig, LlmConfig } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const CANARY = 'sk-view-canary-2f8c1d4e-do-not-echo';
const KEY_ENV = 'SYNAPTEX_T3_TEST_KEY';

const BASE_LLM: LlmConfig = {
  baseUrl: 'https://llm.example.com/v1',
  model: 'deepseek-flash',
  apiKeyEnv: KEY_ENV,
  api: 'chat-completions',
  reasoningEffort: 'auto',
};

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return { ...defaultConfig(), ...overrides };
}

interface FakeTargetOptions {
  config: AppConfig;
}

interface FakeTarget {
  config(): AppConfig;
  apply(patch: SettingsPatch, options?: ApplySettingsRunOptions): Promise<ApplySettingsResult>;
  applyCalls: number;
}

/** 最小假 target：合并 llm/answer → 判 noop → 按 T2 顺序调 per-call hooks → 更新内存配置。 */
function makeFakeTarget(options: FakeTargetOptions): FakeTarget {
  let current = options.config;
  const target: FakeTarget = {
    applyCalls: 0,
    config: () => current,
    async apply(patch: SettingsPatch, runOptions: ApplySettingsRunOptions = {}) {
      target.applyCalls += 1;
      const llmPatch = patch.sections.llm;
      const nextLlm: LlmConfig = { ...(current.llm ?? BASE_LLM), ...(llmPatch ?? {}) } as LlmConfig;
      const nextAnswer = patch.sections.answer === undefined
        ? current.answer
        : { ...(current.answer ?? ({} as NonNullable<AppConfig['answer']>)), ...patch.sections.answer };
      const noop = JSON.stringify(nextLlm) === JSON.stringify(current.llm)
        && JSON.stringify(nextAnswer) === JSON.stringify(current.answer);
      if (noop && !runOptions.refreshRuntime) {
        return {
          applied: true,
          noop: true,
          changed: [],
          diff: { changed: [], truncated: false },
          digest: 'noop-digest',
          disposeTimedOut: false,
          requiresRestart: false,
        };
      }
      const next: AppConfig = { ...current, llm: nextLlm, answer: nextAnswer as AppConfig['answer'] };
      const hooks = runOptions.hooks;
      const undo = (await hooks?.beforeBuild?.(next)) ?? undefined;
      try {
        await hooks?.beforePersist?.(next);
      } catch (err) {
        await undo?.();
        await hooks?.afterRollback?.(next, err);
        throw err;
      }
      current = next;
      return {
        applied: true,
        noop: false,
        changed: ['llm'],
        diff: { changed: [{ path: 'llm.model', kind: 'value' }], truncated: false },
        digest: 'next-digest',
        disposeTimedOut: false,
        requiresRestart: false,
      };
    },
  };
  return target;
}

interface Harness {
  dir: string;
  env: NodeJS.ProcessEnv;
  secret: ReturnType<typeof createMemorySecretStore>;
  keys: ReturnType<typeof createLlmKeyManager>;
  companion: ReturnType<typeof createLlmCompanion>;
  target: FakeTarget;
  llm: ReturnType<typeof createLlmSettings>;
  testerCalls: Array<{ input: unknown; deps: unknown }>;
}

/** 组装门面：真实 companion（per-call transaction）+ 真实 key manager（注入 env 对象）+ 假 target。 */
function makeHarness(options: {
  config?: AppConfig;
  secretValue?: string;
  envValue?: string;
  testResult?: LlmTestResult;
} = {}): Harness {
  const dir = makeTempDir('llm-view-');
  const config = options.config ?? baseConfig({ llm: { ...BASE_LLM } });
  const env: NodeJS.ProcessEnv = {};
  if (options.envValue !== undefined) env[KEY_ENV] = options.envValue;
  const secret = createMemorySecretStore(options.secretValue);
  const keys = createLlmKeyManager({ secret, env });
  const target = makeFakeTarget({ config });
  const companion = createLlmCompanion({ secret, keys, dataDir: dir });
  const testerCalls: Array<{ input: unknown; deps: unknown }> = [];
  const tester = (async (input: unknown, deps: unknown) => {
    testerCalls.push({ input, deps });
    return options.testResult ?? { ok: true, latencyMs: 12, model: 'deepseek-flash' };
  }) as never;
  const llm = createLlmSettings({
    settings: target,
    secret,
    keys,
    companion,
    tester,
    now: () => new Date('2026-01-02T03:04:05.000Z'),
  });
  return { dir, env, secret, keys, companion, target, llm, testerCalls };
}

function cleanup(harness: Harness): void {
  cleanupTempDir(harness.dir);
}

describe('LlmSettings.view：字段与密钥边界', () => {
  it('字段齐全，档位来自内置目录，answer 段来自配置', () => {
    const harness = makeHarness();
    try {
      const view = harness.llm.view();
      assert.equal(view.baseUrl, BASE_LLM.baseUrl);
      assert.equal(view.api, 'chat-completions');
      assert.equal(view.model, 'deepseek-flash');
      assert.equal(view.reasoningEffort, 'auto');
      assert.equal(view.apiKeyEnv, KEY_ENV);
      assert.equal(view.keyConfigured, false);
      assert.equal(view.keySource, 'none');
      assert.deepEqual([...view.availableReasoningEfforts], ['off', 'low', 'medium', 'high']);
      assert.equal(view.availableReasoningEffortsSource, 'catalog');
      assert.equal(view.answer.mode, 'auto');
      assert.equal(view.answer.candidateTopK, 15);
      assert.equal(view.answer.timeoutMs, 30_000);
      assert.equal(view.answer.citationCheck, 'heuristic');
      assert.equal('lastTest' in view, false, '未测过时不应出现 lastTest');
    } finally {
      cleanup(harness);
    }
  });

  it('视图 JSON 永不含 key（DPAPI 里有 canary 时也不出现）', () => {
    const harness = makeHarness({ secretValue: CANARY });
    try {
      const json = JSON.stringify(harness.llm.view());
      assert.equal(json.includes(CANARY), false, `视图不得含 key: ${json}`);
      assert.equal(/apiKey"|"key":/.test(json), false, '不得出现 apiKey/key 字段');
      assert.equal(harness.llm.view().keyConfigured, true);
    } finally {
      cleanup(harness);
    }
  });

  it('keySource：dpapi > env > none', () => {
    const both = makeHarness({ secretValue: CANARY, envValue: 'env-key' });
    try {
      assert.equal(both.llm.view().keySource, 'dpapi');
    } finally {
      cleanup(both);
    }
    const envOnly = makeHarness({ envValue: 'env-key' });
    try {
      assert.equal(envOnly.llm.view().keySource, 'env');
      assert.equal(envOnly.llm.view().keyConfigured, false, 'keyConfigured 只表示 DPAPI');
    } finally {
      cleanup(envOnly);
    }
    const none = makeHarness();
    try {
      assert.equal(none.llm.view().keySource, 'none');
    } finally {
      cleanup(none);
    }
  });

  it('旧配置（无 reasoningEffort）→ auto；未知模型 → fallback 来源', () => {
    const legacyLlm = { ...BASE_LLM } as Partial<LlmConfig>;
    delete legacyLlm.reasoningEffort;
    const legacy = makeHarness({ config: baseConfig({ llm: legacyLlm as LlmConfig }) });
    try {
      assert.equal(legacy.llm.view().reasoningEffort, 'auto');
    } finally {
      cleanup(legacy);
    }
    const unknown = makeHarness({ config: baseConfig({ llm: { ...BASE_LLM, model: 'not-in-catalog' } }) });
    try {
      const view = unknown.llm.view();
      assert.equal(view.availableReasoningEffortsSource, 'fallback');
      assert.deepEqual([...view.availableReasoningEfforts], ['off', 'low', 'medium', 'high']);
    } finally {
      cleanup(unknown);
    }
  });
});

describe('LlmSettings.test：测试连接', () => {
  it('成功 → lastTest{ok,at}；detail 已脱敏；档位随 body 带出', async () => {
    const harness = makeHarness({ secretValue: CANARY });
    try {
      const result = await harness.llm.test({ reasoningEffort: 'high' });
      assert.equal(result.ok, true);
      const view = harness.llm.view();
      assert.deepEqual(view.lastTest, { ok: true, at: '2026-01-02T03:04:05.000Z' });
      const call = harness.testerCalls[0]!;
      const input = call.input as { reasoningEffort: string; baseUrl: string; model: string };
      assert.equal(input.reasoningEffort, 'high');
      assert.equal(input.baseUrl, BASE_LLM.baseUrl);
      const deps = call.deps as { apiKey?: string };
      assert.equal(deps.apiKey, CANARY, 'tester 应拿到已解析的 key');
      assert.equal(JSON.stringify(view).includes(CANARY), false, '视图仍不得回显 key');
    } finally {
      cleanup(harness);
    }
  });

  it('失败 → lastTest{ok:false, detail 已脱敏}', async () => {
    const harness = makeHarness({
      testResult: { ok: false, latencyMs: 10, model: 'deepseek-flash', detail: 'HTTP 401: ***' },
    });
    try {
      const result = await harness.llm.test();
      assert.equal(result.ok, false);
      assert.deepEqual(harness.llm.view().lastTest, {
        ok: false,
        at: '2026-01-02T03:04:05.000Z',
        detail: 'HTTP 401: ***',
      });
    } finally {
      cleanup(harness);
    }
  });

  it('非法档位 → EINVALID 且不发请求（不发请求 = tester 未被调用）', async () => {
    const harness = makeHarness();
    try {
      await assert.rejects(
        () => harness.llm.test({ reasoningEffort: 'xhigh' as never }),
        (err: unknown) => {
          assert.ok(err instanceof SettingsError);
          assert.equal(err.code, 'EINVALID');
          assert.deepEqual(err.details.availableReasoningEfforts, ['off', 'low', 'medium', 'high']);
          return true;
        },
      );
      assert.equal(harness.testerCalls.length, 0, '非法档位不得发请求');
      // 未知模型走 fallback：四个显式档位都允许。
      const fallback = await harness.llm.test({ model: 'not-in-catalog', reasoningEffort: 'medium' });
      assert.equal(fallback.ok, true);
      assert.equal(harness.testerCalls.length, 1);
    } finally {
      cleanup(harness);
    }
  });
});

describe('LlmSettings.save：校验与密钥', () => {
  it('保存带 apiKey：写入 DPAPI、注入 env、config 里没有 key 字段', async () => {
    const harness = makeHarness();
    try {
      const result = await harness.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'deepseek-flash',
        reasoningEffort: 'medium',
        apiKeyEnv: KEY_ENV,
        apiKey: CANARY,
      });
      assert.equal(result.applied, true);
      assert.equal(result.keySource, 'dpapi');
      assert.deepEqual([...result.availableReasoningEfforts], ['off', 'low', 'medium', 'high']);
      assert.equal(await harness.secret.get(), CANARY, '密钥应落到 SecretStore');
      assert.equal(harness.env[KEY_ENV], CANARY, 'env 注入供 DSH/verifier 读取');
      assert.equal(JSON.stringify(harness.target.config()).includes(CANARY), false, '配置里不得出现 key');
      assert.equal(harness.target.config().llm?.reasoningEffort, 'medium');
    } finally {
      cleanup(harness);
    }
  });

  it('非法档位 → EINVALID（字段路径 + availableReasoningEfforts）', async () => {
    const harness = makeHarness();
    try {
      await assert.rejects(
        () => harness.llm.save({
          baseUrl: BASE_LLM.baseUrl,
          model: 'deepseek-flash',
          reasoningEffort: 'xhigh' as never,
          apiKeyEnv: KEY_ENV,
        }),
        (err: unknown) => {
          assert.ok(err instanceof SettingsError);
          assert.equal(err.code, 'EINVALID');
          assert.equal(err.fields[0]?.path, 'llm.reasoningEffort');
          assert.deepEqual(err.details.availableReasoningEfforts, ['off', 'low', 'medium', 'high']);
          return true;
        },
      );
      assert.equal(harness.target.applyCalls, 0, '校验失败不得进入事务');
    } finally {
      cleanup(harness);
    }
  });

  it('apiKey 与 clearKey 同时提交 → EINVALID；空 apiKey → EINVALID', async () => {
    const harness = makeHarness();
    try {
      const base = {
        baseUrl: BASE_LLM.baseUrl,
        model: 'deepseek-flash',
        reasoningEffort: 'auto' as const,
        apiKeyEnv: KEY_ENV,
      };
      await assert.rejects(() => harness.llm.save({ ...base, apiKey: CANARY, clearKey: true }), /不能同时提交/);
      await assert.rejects(() => harness.llm.save({ ...base, apiKey: '   ' }), /不能为空字符串/);
      assert.equal(harness.target.applyCalls, 0);
    } finally {
      cleanup(harness);
    }
  });

  it('密钥存储不可用 + 带 apiKey → EINVALID（无明文 fallback），配置未改动', async () => {
    const harness = makeHarness();
    // 换成"不可用"的存储（非 Windows/无 PowerShell 的真实语义）。
    const unavailable = { ...harness.secret, available: () => false };
    const keys = createLlmKeyManager({ secret: unavailable, env: harness.env });
    const companion = createLlmCompanion({ secret: unavailable, keys, dataDir: harness.dir });
    const target = makeFakeTarget({ config: baseConfig({ llm: { ...BASE_LLM } }) });
    const llm = createLlmSettings({ settings: target, secret: unavailable, keys, companion });
    try {
      await assert.rejects(
        () => llm.save({
          baseUrl: BASE_LLM.baseUrl,
          model: 'deepseek-flash',
          reasoningEffort: 'auto',
          apiKeyEnv: KEY_ENV,
          apiKey: CANARY,
        }),
        (err: unknown) => {
          assert.ok(err instanceof SettingsError);
          assert.equal(err.code, 'EINVALID');
          assert.match(err.message, /不支持安全密钥存储/);
          assert.equal(err.message.includes(CANARY), false);
          return true;
        },
      );
      assert.equal(target.applyCalls, 0, '不支持时不得动用事务（配置未改动）');
    } finally {
      cleanup(harness);
    }
  });

  it('配置无变化但带 apiKey：刷新组件并写密钥', async () => {
    const same = baseConfig({ llm: { ...BASE_LLM } });
    const harness = makeHarness({ config: same });
    try {
      const result = await harness.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: BASE_LLM.model,
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        apiKey: CANARY,
      });
      assert.equal(result.noop, false);
      assert.equal(await harness.secret.get(), CANARY, '必须落密钥');
      assert.equal(harness.env[KEY_ENV], CANARY);
      assert.equal(result.keySource, 'dpapi');
    } finally {
      cleanup(harness);
    }
  });

  it('clearKey：清除 DPAPI 密钥并撤销 env 注入', async () => {
    const harness = makeHarness({ secretValue: CANARY });
    try {
      await harness.keys.sync(harness.target.config().llm);
      assert.equal(harness.env[KEY_ENV], CANARY);
      const result = await harness.llm.clearKey();
      assert.equal(result.keySource, 'none');
      assert.equal(await harness.secret.get(), undefined);
      assert.equal(KEY_ENV in harness.env, false, '注入的值必须被撤销');
    } finally {
      cleanup(harness);
    }
  });

  it('clearKey 不删用户自己导出的同名变量（不同值）', async () => {
    const harness = makeHarness({ envValue: 'user-own-key' });
    try {
      await harness.keys.sync(harness.target.config().llm);
      const result = await harness.llm.clearKey();
      assert.equal(result.keySource, 'env', '没有 DPAPI 时来源仍是 env');
      assert.equal(harness.env[KEY_ENV], 'user-own-key', '用户自己的变量不得被删');
    } finally {
      cleanup(harness);
    }
  });
});

describe('LlmCompanion：per-call 伴随写与撤销', () => {
  it('beforeBuild 注入 key；beforePersist 写密钥+profile；afterRollback 恢复旧密钥与旧 profile', async () => {
    const dir = makeTempDir('llm-companion-');
    const env: NodeJS.ProcessEnv = {};
    const secret = createMemorySecretStore('old-key');
    const keys = createLlmKeyManager({ secret, env });
    const companion = createLlmCompanion({ secret, keys, dataDir: dir });
    try {
      // 首次生成运行时 profile（模拟 startService 的启动步骤）。
      const oldLlm: LlmConfig = { ...BASE_LLM };
      const first = await ensureRuntimeProfile({ dataDir: dir, llm: oldLlm });
      const oldPatch = readFileSync(first.paths.patchPath, 'utf8');

      const next: AppConfig = baseConfig({ llm: { ...BASE_LLM, model: 'deepseek-pro' } });
      const transaction = companion.begin({
        intent: { key: 'new-key' },
        apiKeyEnv: KEY_ENV,
        previousLlm: () => oldLlm,
      });
      const undo = await transaction.beforeBuild(next);
      assert.equal(env[KEY_ENV], 'new-key', 'beforeBuild 后构建期应能看到待保存 key');
      await transaction.beforePersist(next);
      assert.equal(await secret.get(), 'new-key', '密钥应已写入');
      assert.equal(env[KEY_ENV], 'new-key', 'env 应指向新密钥');
      const writtenPatch = readFileSync(path.join(dir, 'dsh-profile', 'cordis.patch.yml'), 'utf8');
      assert.ok(writtenPatch.includes("'deepseek-pro'"), 'profile 应已按新配置渲染');

      await transaction.afterRollback(next, new Error('boom'));
      assert.equal(await secret.get(), 'old-key', '旧密钥必须恢复');
      assert.equal(env[KEY_ENV], 'old-key', 'env 必须回到旧密钥');
      assert.equal(readProfilePatchText(dir), oldPatch, '旧 profile 文本必须恢复');
      assert.equal(typeof undo, 'function', 'beforeBuild 必须返回 undo（env 租约）');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('beforeBuild 的 env 租约：undo 精确还原注入前状态（不存在 → delete；用户旧值 → 恢复）', async () => {
    const dir = makeTempDir('llm-companion-preview-');
    const env: NodeJS.ProcessEnv = {};
    const secret = createMemorySecretStore();
    const keys = createLlmKeyManager({ secret, env });
    const companion = createLlmCompanion({ secret, keys, dataDir: dir });
    const next = baseConfig({ llm: { ...BASE_LLM } });
    try {
      const absent = companion.begin({
        intent: { key: CANARY },
        apiKeyEnv: KEY_ENV,
        previousLlm: () => undefined,
      });
      const undoAbsent = await absent.beforeBuild(next);
      assert.equal(env[KEY_ENV], CANARY, 'begin 后构建期应能看到待保存 key');
      assert.equal(await secret.get(), undefined, 'preview 不落盘');
      undoAbsent?.();
      assert.equal(KEY_ENV in env, false, '注入前不存在 → undo 必须 delete');

      env[KEY_ENV] = 'user-own-value';
      const withUserValue = companion.begin({
        intent: { key: CANARY },
        apiKeyEnv: KEY_ENV,
        previousLlm: () => undefined,
      });
      const undoUser = await withUserValue.beforeBuild(next);
      assert.equal(env[KEY_ENV], CANARY);
      undoUser?.();
      assert.equal(env[KEY_ENV], 'user-own-value', '注入前有用户值 → undo 必须恢复原值');
    } finally {
      cleanupTempDir(dir);
    }
  });
});
