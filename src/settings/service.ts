/**
 * Settings 服务门面：把「文档 + 校验 + 备份 + 原子写 + 热应用」组合成唯一写入口。
 *
 * 事务顺序（不可变）：
 *   读快照 → 乐观锁 → 合并/校验 → 无变化则 noop →
 *   beforeBuild（可选，返回 undo）→ build 新组件 →
 *   beforeSwap（写前复核 → 伴随写 → 备份 → 原子写 → 读回复核）→
 *   swap → dispose 旧组件（等在途/超时）
 * 钩子是**每次 apply 专属**的（`ApplySettingsRunOptions.hooks`），引擎不持有任何全局意图状态。
 *
 * 失败语义：
 * - 落盘之前失败：undo（撤销 beforeBuild）→ afterRollback（撤销伴随写）→ 配置不变、旧组件不变、丢弃新件；
 * - 落盘之后失败：用**内存快照字节**（优先于备份）原子回滚文件，`rolledBack` 如实标注；
 * - dispose 旧组件失败/超时：**不回滚**（新配置已生效），结果里标注；
 * - 绝不「先改配置后补组件」。
 */
import path from 'node:path';
import { defaultConfig } from '../config.js';
import type { AppConfig } from '../types.js';
import {
  backupConfigFile,
  digestOf,
  isStrictlyInside,
  listConfigBackups,
  nodeFileOps,
  serializeConfig,
  sweepStaleTempFiles,
  systemTimers,
  writeConfigAtomic,
} from './config-store.js';
import type { ConfigBackupInfo } from './config-store.js';
import { diffDocuments, formatDiffLine } from './diff.js';
import { drainWithTimeout } from './drain.js';
import { SettingsError, toSettingsError, withRecoveryState } from './errors.js';
import { createHotApply, HotApplyError } from './hot-apply.js';
import type { HotApplyComponents, HotApplyOutcome } from './hot-apply.js';
import { findSecretFields, mergeDocument, readConfigSnapshot, validateDocument } from './validate.js';
import type {
  ApplySettingsResult,
  FileOps,
  SettingsPatch,
  SettingsSnapshot,
  TimerApi,
} from './types.js';

/** `beforeBuild` 返回的撤销函数（失败时精确还原它做的副作用）。 */
export type SettingsUndo = () => Promise<void> | void;

/**
 * **一次 apply 专属**的钩子（不存在构造期全局钩子：并发/非 LLM apply 不会消费其它事务的意图）。
 *
 * 顺序（失败语义与 T2 事务一致）：
 *   校验/合并/noop 判定 → `beforeBuild`（返回 undo）→ build → `beforePersist`
 *   → 备份 → 原子写 → 读回校验 → swap → dispose(旧)。
 * 任一步失败：先 `undo`（撤销 beforeBuild），再 `afterRollback`（撤销 beforePersist）；两者都不得抛出。
 */
export interface ApplySettingsHooks {
  /** 构造新组件之前调用（T3：把待保存密钥临时注入 env，让 build 判定 answer 可用）。 */
  beforeBuild?(next: AppConfig): Promise<SettingsUndo | void> | SettingsUndo | void;
  /** 组件构造成功、备份/写盘之前调用（T3：写 DPAPI 密钥 → 渲染运行时 profile → 同步 env）。 */
  beforePersist?(next: AppConfig): Promise<void> | void;
  /** 任一失败时撤销 `beforeBuild`/`beforePersist` 的副作用（不得抛出）。 */
  afterRollback?(next: AppConfig, cause: unknown): Promise<void> | void;
}

export interface ApplySettingsRunOptions {
  refreshRuntime?: boolean;
  reason?: string;
  expectedDigest?: string;
  hooks?: ApplySettingsHooks;
}

export interface SettingsServiceOptions<H> {
  /** config.json 绝对路径；必须严格位于 `dataDir` 之下（构造函数断言）。 */
  configPath: string;
  dataDir: string;
  /** 由有效配置构造新组件（T3: gateway+answer+memoryTools；T4: gateway）。 */
  build(config: AppConfig): Promise<H> | H;
  /** 内存句柄槽（由接线方提供；`swap` 必须是同步赋值、不抛）。 */
  components: HotApplyComponents<H>;
  dispose(previous: H): Promise<void> | void;
  /** startService 已 load 的配置；用于 `current()` 与「文件不存在」的基线。 */
  initialConfig?: AppConfig;
  onPublished?(config: AppConfig): void;
  log?: (line: string) => void;
  error?: (line: string) => void;
  fs?: FileOps;
  timers?: TimerApi;
  buildTimeoutMs?: number;
  drainTimeoutMs?: number;
  /** `dispose()` 等待在途事务的上限；超时只记录，不取消底层事务。 */
  disposeTimeoutMs?: number;
}

export interface SettingsService<H> {
  /** 默认返回已发布版本，标记外部改写。仅磁盘导出显式指定 disk。 */
  snapshot(mode?: 'disk'): SettingsSnapshot;
  /** 最近一次成功的有效配置（内存）。 */
  config(): AppConfig;
  apply(patch: SettingsPatch, options?: ApplySettingsRunOptions): Promise<ApplySettingsResult>;
  applyDocument(
    nextRaw: Readonly<Record<string, unknown>>,
    options?: ApplySettingsRunOptions,
  ): Promise<ApplySettingsResult>;
  restore(backupPath: string, options?: ApplySettingsRunOptions): Promise<ApplySettingsResult>;
  listBackups(): ConfigBackupInfo[];
  /**
   * 幂等关闭：置关闭标记（新 apply 返回 `EAPPLY`）→ 等待队列中/在途事务结束（有超时并记录）
   * → 释放。**不回滚配置**，也不取消底层事务。
   */
  dispose(): Promise<void>;
}

type TransactionInput =
  | { mode: 'patch'; patch: SettingsPatch; options: ApplySettingsRunOptions }
  | { mode: 'document'; document: Record<string, unknown>; options: ApplySettingsRunOptions };

const BACKUP_NAME = /\.bak-\d{14}(?:-\d+)?$/;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errnoOf(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneDocument(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
}

function conflictError(expected: string, actual: string): SettingsError {
  return new SettingsError(
    '配置保存失败：config.json 已被其它进程或手工修改。'
      + `原因：文件指纹不匹配（期望 ${expected}，实际 ${actual}）。请刷新页面后重新提交。`,
    { code: 'ECONFLICT', details: { expected, actual } },
  );
}

/** 构造服务；构造函数只做路径断言 + 陈旧临时文件清扫（best-effort），不写配置。 */
export function createSettingsService<H>(options: SettingsServiceOptions<H>): SettingsService<H> {
  const configPath = path.resolve(options.configPath);
  const dataDir = path.resolve(options.dataDir);
  if (!isStrictlyInside(dataDir, configPath)) {
    throw new SettingsError(
      `settings 配置路径必须严格位于数据目录之下：configPath=${configPath}，dataDir=${dataDir}`,
      { code: 'EINVALID', details: { configPath, dataDir } },
    );
  }

  const ops = options.fs ?? nodeFileOps;
  const timers = options.timers ?? systemTimers;
  const log = options.log ?? (() => undefined);
  const error = options.error ?? (() => undefined);
  const hot = createHotApply<H>(options.components, {
    dispose: options.dispose,
    ...(options.buildTimeoutMs === undefined ? {} : { buildTimeoutMs: options.buildTimeoutMs }),
    ...(options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
    log,
    error,
    timers,
  });

  const safeError = (line: string): void => {
    try {
      error(line);
    } catch {
      // 日志通道异常不得影响事务状态。
    }
  };

  // 陈旧临时文件清扫：只删本前缀 + 死 pid；失败只记一行。
  try {
    const removed = sweepStaleTempFiles(configPath, { fs: ops });
    if (removed.length > 0) log(`[settings] 已清理残留临时文件 ${removed.length} 个`);
  } catch (err) {
    safeError(`[settings] 清理残留临时文件失败: ${messageOf(err)}`);
  }

  let published = readConfigSnapshot(configPath, { fs: ops, initialConfig: options.initialConfig });
  let currentConfig = options.initialConfig ?? published.config ?? defaultConfig();
  let disposed = false;
  let disposePromise: Promise<void> | undefined;

  // 进程内 FIFO：整个事务（含读快照/校验）串行，第二个 apply 读到的是第一个写完后的状态。
  let chain: Promise<unknown> = Promise.resolve();
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const task = chain.then(() => work());
    chain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  const verifyReadBack = (expectedText: string): void => {
    let actual: string;
    try {
      actual = ops.readText(configPath);
    } catch (err) {
      throw new SettingsError(
        `配置保存失败：写入后无法读回 config.json。原因：${errnoOf(err) ?? messageOf(err)}。`,
        { code: 'EWRITE', cause: err, details: { file: configPath } },
      );
    }
    if (actual !== expectedText) {
      throw new SettingsError(
        '配置保存失败：读回校验失败（磁盘内容与写入内容不一致）。原因：文件被并发修改或写入不完整。',
        { code: 'EWRITE', details: { file: configPath } },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(actual);
    } catch (err) {
      throw new SettingsError(`配置保存失败：读回内容不是合法 JSON。原因：${messageOf(err)}。`, {
        code: 'EWRITE',
        cause: err,
      });
    }
    try {
      validateDocument(parsed);
    } catch (err) {
      throw new SettingsError(`配置保存失败：读回内容校验失败。原因：${messageOf(err)}。`, {
        code: 'EWRITE',
        cause: err,
      });
    }
  };

  /**
   * 用内存快照字节恢复文件（优先），失败再尝试备份；恢复后校验摘要。
   * `existedBefore=false`（首次创建）时回滚 = 删除本次新建的文件，**不得写出 0 字节 config.json**
   * （审查 I-1：空文件会让下一次 loadConfig 抛 JSON SyntaxError）。
   */
  const restoreConfigText = (
    previousText: string,
    backupPath: string | undefined,
    existedBefore: boolean,
    writtenText: string,
  ): void => {
    if (!existedBefore) {
      // 只删「本次写进去的那份」：若写后有人外部改写，内容不匹配就不删（避免误删他人写入）。
      let current: string | undefined;
      try {
        current = ops.exists(configPath) ? ops.readText(configPath) : undefined;
      } catch (err) {
        throw new SettingsError(
          `配置保存失败：回滚前无法读取 config.json。原因：${errnoOf(err) ?? messageOf(err)}。`,
          { code: 'EWRITE', cause: err, backupPath, rolledBack: false },
        );
      }
      if (current === undefined) return;
      if (digestOf(current) !== digestOf(writtenText)) {
        throw new SettingsError(
          '配置保存失败：本次新建的 config.json 已被外部改写，未删除以免丢失外部修改。'
            + '请人工核对后处理。',
          { code: 'EWRITE', backupPath, rolledBack: false },
        );
      }
      try {
        ops.unlink(configPath);
      } catch (err) {
        throw new SettingsError(
          `配置保存失败：无法回滚本次新建的 config.json。原因：${errnoOf(err) ?? messageOf(err)}。`
            + '请手工删除该文件后重试。',
          { code: 'EWRITE', cause: err, backupPath, rolledBack: false },
        );
      }
      if (ops.exists(configPath)) {
        throw new SettingsError(
          '配置保存失败：回滚后 config.json 仍然存在。请手工删除该文件后重试。',
          { code: 'EWRITE', backupPath, rolledBack: false },
        );
      }
      return;
    }
    let currentText = '';
    try {
      currentText = ops.readText(configPath);
    } catch (err) {
      if (errnoOf(err) !== 'ENOENT') {
        throw new SettingsError(`配置保存失败：回滚前无法读取 config.json。原因：${errnoOf(err) ?? messageOf(err)}。`, {
          code: 'EWRITE',
          cause: err,
        });
      }
    }
    if (currentText === previousText) return;
    if (currentText !== writtenText) {
      throw new SettingsError('回滚前发现 config.json 已被外部改写，未覆盖。', { code: 'EWRITE', rolledBack: false });
    }

    let firstErr: unknown;
    try {
      writeConfigAtomic(configPath, previousText, { fs: ops, timers });
    } catch (err) {
      firstErr = err;
    }

    if (firstErr !== undefined) {
      // 内存快照写失败：退到备份文件（仅当摘要一致，避免把别人的修改倒退掉）。
      let restoredFromBackup = false;
      if (backupPath !== undefined) {
        try {
          const backupText = ops.readText(backupPath);
          if (digestOf(backupText) === digestOf(previousText)) {
            writeConfigAtomic(configPath, backupText, { fs: ops, timers });
            restoredFromBackup = true;
          }
        } catch {
          // 落到下面的失败分支。
        }
      }
      if (!restoredFromBackup) {
        const hint = backupPath === undefined
          ? '且无可用备份'
          : `请用备份 ${backupPath} 手工覆盖 config.json`;
        throw new SettingsError(
          `配置保存失败：无法恢复旧配置（内存快照与备份均写入失败）。`
            + `原因：${errnoOf(firstErr) ?? messageOf(firstErr)}。${hint}。`,
          { code: 'EWRITE', cause: firstErr, backupPath, rolledBack: false },
        );
      }
    }

    const restored = ops.readText(configPath);
    if (restored !== previousText) {
      throw new SettingsError(
        '配置保存失败：旧配置恢复后校验不一致。请用最近的备份手工覆盖 config.json。',
        { code: 'EWRITE', backupPath, rolledBack: false },
      );
    }
  };

  /** 把引擎/持久化错误归一成 SettingsError，并补上「旧配置是否已恢复」的结论。 */
  const finalizeError = (
    cause: unknown,
    state: { wrote: boolean; rolledBack: boolean; backupPath: string | undefined },
  ): SettingsError => {
    const suffix = state.wrote
      ? state.rolledBack
        ? `旧配置已恢复（备份：${state.backupPath ?? '无'}）。`
        : `旧配置未恢复，请用备份 ${state.backupPath ?? '（无）'} 手工覆盖 config.json。`
      : '配置未改动。';
    // `rolledBack` 的语义是「磁盘已确认处于旧配置状态」（未落盘时也成立），不是「执行过回滚动作」；
    // 是否真的写过由 `wrote` 决定，错误文案已据此区分（见 suffix）。
    if (cause instanceof SettingsError) {
      return withRecoveryState(cause, {
        rolledBack: state.rolledBack,
        backupPath: cause.backupPath ?? state.backupPath,
        messageSuffix: suffix,
      });
    }
    if (cause instanceof HotApplyError) {
      const code = cause.code === 'EAPPLY' ? 'EAPPLY' : 'EBUILD';
      return new SettingsError(cause.message, {
        code,
        rolledBack: state.rolledBack,
        ...(state.backupPath === undefined ? {} : { backupPath: state.backupPath }),
        cause,
      });
    }
    return new SettingsError(`配置应用失败：${messageOf(cause)}。${suffix}`, {
      code: 'EAPPLY',
      rolledBack: state.rolledBack,
      ...(state.backupPath === undefined ? {} : { backupPath: state.backupPath }),
      cause,
    });
  };

  const logFailed = (failure: SettingsError, reason: string, started: number): void => {
    safeError(
      `[settings] apply failed code=${failure.code} rolledBack=${failure.rolledBack}`
        + ` reason=${reason} fields=[${failure.fields.map((field) => field.path).join(',')}]`
        + ` elapsedMs=${Date.now() - started}`,
    );
  };

  const runTransaction = async (input: TransactionInput): Promise<ApplySettingsResult> => {
    const started = Date.now();
    const reason = input.options.reason ?? (input.mode === 'patch' ? 'patch' : 'document');
    const expectedDigest = input.options.expectedDigest
      ?? (input.mode === 'patch' ? input.patch.expectedDigest : undefined);

    const fail: (failure: SettingsError) => never = (failure) => {
      logFailed(failure, reason, started);
      throw failure;
    };

    const snapshot = readConfigSnapshot(configPath, { fs: ops, initialConfig: currentConfig });
    // 文件存在但 JSON 无法解析：不能把「空文档 + patch」写成新配置（会丢光旧键）→ EINVALID。
    const syntaxError = snapshot.invalid.find((field) => field.path === '');
    if (syntaxError !== undefined) {
      fail(new SettingsError(
        `配置保存失败：当前 config.json 无法解析。原因：${syntaxError.message}。`
          + '请先修复该文件的 JSON 语法（或恢复备份）后重试。',
        { code: 'EINVALID', fields: [syntaxError] },
      ));
    }
    if (snapshot.digest !== published.digest) fail(conflictError(published.digest, snapshot.digest));
    if (expectedDigest !== undefined && expectedDigest !== snapshot.digest) {
      fail(conflictError(expectedDigest, snapshot.digest));
    }

    let nextRaw: Record<string, unknown>;
    if (input.mode === 'patch') {
      try {
        nextRaw = mergeDocument(snapshot.raw, input.patch.sections);
      } catch (err) {
        fail(toSettingsError(err));
      }
    } else {
      if (!isPlainObject(input.document)) {
        fail(new SettingsError('配置保存失败：完整配置文档必须是 JSON 对象。', {
          code: 'EINVALID',
          fields: [{ path: '', message: '完整配置文档必须是 JSON 对象' }],
        }));
      }
      nextRaw = cloneDocument(input.document);
    }

    // G-03：写路径拒绝明文密钥槽位（只给字段名，不回显值）。
    const secretPath = findSecretFields(nextRaw);
    if (secretPath !== undefined) {
      fail(new SettingsError(
        `配置保存失败：不允许在 config.json 中保存明文密钥（${secretPath}）。`
          + '请改用 apiKeyEnv 环境变量或密钥存储；配置文件永不出现密钥明文。',
        {
          code: 'EINVALID',
          fields: [{ path: secretPath, message: `${secretPath}：不允许保存明文密钥` }],
        },
      ));
    }

    let nextConfig: AppConfig;
    try {
      nextConfig = validateDocument(nextRaw);
    } catch (err) {
      fail(toSettingsError(err));
    }

    const diff = diffDocuments(snapshot.raw, nextRaw);
    const unchanged = diff.changed.length === 0;
    if (unchanged && !input.options.refreshRuntime) {
      log(
        `[settings] apply noop reason=${reason} changed=[] digest=${snapshot.digest} elapsedMs=${Date.now() - started}`,
      );
      return {
        applied: true,
        noop: true,
        changed: [],
        diff: { changed: [], truncated: false },
        digest: snapshot.digest,
        disposeTimedOut: false,
        requiresRestart: false,
      };
    }

    if (unchanged) nextConfig = currentConfig;
    const nextText = unchanged ? snapshot.text : serializeConfig(nextRaw);
    const nextDigest = digestOf(nextText);
    let previousText = snapshot.text;
    let existedBefore = snapshot.exists;
    let backupPath: string | undefined;
    let wrote = false;
    let rollbackCompleted = false;
    const hooks = input.options.hooks;
    /** `beforeBuild` 返回的撤销函数（任一步失败时执行；不同事务之间绝不共享）。 */
    let undoBeforeBuild: SettingsUndo | undefined;
    let rollbackRan = false;

    /**
     * 失败撤销（幂等、不得外抛）：先撤销 `beforeBuild` 的 env 注入，再调 per-call `afterRollback`
     * （恢复密钥/profile/env）。build 失败不会经过 hot-apply 的 `onRollback`，由下面的 catch 补齐。
     */
    const runRollback = async (cause: unknown): Promise<void> => {
      if (rollbackRan) return;
      rollbackRan = true;
      if (undoBeforeBuild !== undefined) {
        try {
          await undoBeforeBuild();
        } catch (err) {
          safeError(`[settings] 撤销事务准备副作用失败: ${messageOf(err)}`);
        }
      }
      if (hooks?.afterRollback !== undefined) {
        try {
          await hooks.afterRollback(nextConfig, cause);
        } catch (err) {
          safeError(`[settings] 撤销伴随写入失败: ${messageOf(err)}`);
        }
      }
    };

    if (hooks?.beforeBuild !== undefined) {
      try {
        undoBeforeBuild = (await hooks.beforeBuild(nextConfig)) ?? undefined;
      } catch (err) {
        await runRollback(err);
        fail(new SettingsError(
          `配置应用失败：事务准备失败（例如密钥注入）。原因：${messageOf(err)}。`
            + '配置未改动，旧组件仍在服务中；请检查日志后重试。',
          { code: 'EBUILD', cause: err },
        ));
      }
    }

    let outcome: HotApplyOutcome<H>;
    try {
      outcome = await hot.apply(
        async () => options.build(nextConfig),
        {
          publish: () => {
            published = { ...snapshot, text: nextText, digest: nextDigest, config: nextConfig,
              raw: nextRaw, exists: snapshot.exists || !unchanged, invalid: [], sizeBytes: Buffer.byteLength(nextText) };
            currentConfig = nextConfig;
            try { options.onPublished?.(nextConfig); }
            catch (err) { safeError('[settings] 通知索引更新失败：' + messageOf(err)); }
          },
          beforeSwap: async () => {
            // ① 写前复核：状态在 build 期间可能被外部修改 → ECONFLICT（不写）。
            const rebased = readConfigSnapshot(configPath, { fs: ops });
            if (rebased.digest !== snapshot.digest) {
              throw conflictError(snapshot.digest, rebased.digest);
            }
            previousText = rebased.text;
            existedBefore = rebased.exists;

            // ② 伴随写（T3：密钥先落盘、渲染运行时 profile、同步 env）；失败 → 事务终止，config 未写。
            if (hooks?.beforePersist !== undefined) {
              try {
                await hooks.beforePersist(nextConfig);
              } catch (err) {
                throw new SettingsError(
                  `配置应用失败：新配置的伴随写入失败。原因：${messageOf(err)}。`
                    + '配置未改动，旧组件仍在服务中；请检查日志后重试。',
                  { code: 'EBUILD', cause: err },
                );
              }
            }

            // ③ 备份「紧邻写入前」的真实旧字节（文件存在才备份）。
            const latest = readConfigSnapshot(configPath, { fs: ops });
            if (latest.digest !== snapshot.digest) throw conflictError(snapshot.digest, latest.digest);
            if (unchanged) return;
            if (rebased.exists) {
              backupPath = backupConfigFile(configPath, previousText, {
                fs: ops,
                now: () => timers.now(),
              });
            }

            // ④ 原子写；⑤ 读回校验。
            writeConfigAtomic(configPath, nextText, { fs: ops, timers });
            wrote = true;
            verifyReadBack(nextText);
          },
          onRollback: async (_next, cause) => {
            if (wrote) {
              try {
                restoreConfigText(previousText, backupPath, existedBefore, nextText);
                rollbackCompleted = true;
              } catch (err) {
                rollbackCompleted = false;
                const failure = err instanceof SettingsError
                  ? err
                  : new SettingsError(`配置保存失败：回滚失败。原因：${messageOf(err)}。`, {
                    code: 'EWRITE',
                    cause: err,
                    rolledBack: false,
                  });
                safeError(`[settings] 回滚失败: ${failure.message}`);
                throw failure;
              }
            } else {
              // 事务从未落盘：磁盘无需回滚。
              rollbackCompleted = true;
            }
            await runRollback(cause);
          },
        },
      );
    } catch (cause) {
      await runRollback(cause);
      const failure = finalizeError(cause, {
        wrote,
        rolledBack: rollbackCompleted,
        backupPath,
      });
      logFailed(failure, reason, started);
      throw failure;
    }

    const elapsedMs = Date.now() - started;
    log(
      `[settings] apply ok reason=${reason} changed=[${diff.changed.map((entry) => entry.path).join(',')}]`
        + ` digest=${nextDigest} backup=${backupPath ?? '-'} elapsedMs=${elapsedMs}`
        + ` disposeTimedOut=${outcome.disposeTimedOut}`,
    );
    // diff 明细：已脱敏，只给路径/值摘要；最多 10 行避免刷屏。
    for (const entry of diff.changed.slice(0, 10)) log(`[settings] diff ${formatDiffLine(entry)}`);

    const result: ApplySettingsResult = {
      applied: true,
      noop: false,
      changed: diff.changed.map((entry) => entry.path),
      diff,
      digest: nextDigest,
      disposeTimedOut: outcome.disposeTimedOut,
      requiresRestart: false,
    };
    if (backupPath !== undefined) result.backupPath = backupPath;
    if (outcome.disposeError !== undefined) result.disposeError = outcome.disposeError;
    return result;
  };

  const disposedError = (): SettingsError => new SettingsError(
    '配置服务已关闭，不能再写入配置。请重启服务后重试。',
    { code: 'EAPPLY' },
  );

  const validateRestorePath = (backupPath: string): string => {
    const resolved = path.resolve(backupPath);
    if (!isStrictlyInside(dataDir, resolved) || resolved === configPath) {
      throw new SettingsError(
        `配置恢复失败：备份路径不合法（${backupPath}）。原因：必须是数据目录内的 config.json 备份。`
          + '请改用 listBackups 返回的其它备份。',
        { code: 'ERESTORE', details: { backupPath: resolved } },
      );
    }
    const name = path.basename(resolved);
    if (!name.startsWith(`${path.basename(configPath)}.bak-`) || !BACKUP_NAME.test(name)) {
      throw new SettingsError(
        `配置恢复失败：备份不可用（${backupPath}）。原因：文件名不是 config.json.bak-<UTC 时间戳>。`
          + '请改用 listBackups 返回的其它备份。',
        { code: 'ERESTORE', details: { backupPath: resolved } },
      );
    }
    return resolved;
  };

  return {
    snapshot: (mode) => {
      const disk = readConfigSnapshot(configPath, { fs: ops, initialConfig: currentConfig });
      if (mode === 'disk' || disk.digest === published.digest) return disk;
      if (disk.invalid.some(item => item.path === '')) {
        return { ...published, config: undefined, invalid: disk.invalid };
      }
      return { ...published, invalid: [{ path: '', message: 'config.json 已被外部修改，请核对文件并重启服务。' }] };
    },
    config: () => currentConfig,
    apply: (patch, runOptions = {}) => {
      if (disposed) return Promise.reject(disposedError());
      return enqueue(() => runTransaction({ mode: 'patch', patch, options: runOptions }));
    },
    applyDocument: (nextRaw, runOptions = {}) => {
      if (disposed) return Promise.reject(disposedError());
      if (!isPlainObject(nextRaw)) {
        return Promise.reject(new SettingsError('配置保存失败：完整配置文档必须是 JSON 对象。', {
          code: 'EINVALID',
          fields: [{ path: '', message: '完整配置文档必须是 JSON 对象' }],
        }));
      }
      return enqueue(() =>
        runTransaction({ mode: 'document', document: cloneDocument(nextRaw), options: runOptions }),
      );
    },
    restore: (backupPath, runOptions = {}) => {
      if (disposed) return Promise.reject(disposedError());
      return enqueue(async () => {
        const resolved = validateRestorePath(backupPath);
        let text: string;
        try {
          text = ops.readText(resolved);
        } catch (err) {
          throw new SettingsError(
            `配置恢复失败：备份不可用（${resolved}）。原因：${errnoOf(err) ?? messageOf(err)}。`
              + '请改用 listBackups 返回的其它备份。',
            { code: 'ERESTORE', cause: err, details: { backupPath: resolved } },
          );
        }
        let raw: unknown;
        try {
          raw = JSON.parse(text);
        } catch (err) {
          throw new SettingsError(
            `配置恢复失败：备份内容不是合法 JSON（${resolved}）。原因：${messageOf(err)}。`
              + '请改用 listBackups 返回的其它备份。',
            { code: 'ERESTORE', cause: err, details: { backupPath: resolved } },
          );
        }
        try {
          validateDocument(raw);
        } catch (err) {
          throw new SettingsError(
            `配置恢复失败：备份内容校验失败（${resolved}）。原因：${messageOf(err)}。`
              + '请改用 listBackups 返回的其它备份。',
            { code: 'ERESTORE', cause: err, details: { backupPath: resolved } },
          );
        }
        if (!isPlainObject(raw)) {
          throw new SettingsError(`配置恢复失败：备份内容不是配置对象（${resolved}）。`, {
            code: 'ERESTORE',
            details: { backupPath: resolved },
          });
        }
        return runTransaction({
          mode: 'document',
          document: raw,
          options: { ...runOptions, reason: runOptions.reason ?? 'restore' },
        });
      });
    },
    listBackups: () => listConfigBackups(configPath, { fs: ops }),
    dispose: () => (disposePromise ??= (async () => {
      // ① 置关闭标记：此后新 apply/restore 一律 EAPPLY（已入队的继续执行）。
      disposed = true;
      // ② 等待队列中/在途事务结束（含已 swap 的那件）；超时只记录，不取消底层事务。
      const timeoutMs = options.disposeTimeoutMs ?? 5_000;
      const pending = chain;
      const drained = await drainWithTimeout(() => pending.then(() => undefined), {
        timeoutMs,
        timers,
        onTimeout: (elapsedMs) => {
          safeError(
            `[settings] 关闭时等待在途事务超时（>${timeoutMs}ms，已等 ${elapsedMs}ms）；未取消底层事务。`,
          );
        },
      });
      if (drained.completed) log(`[settings] 关闭前事务已排空 elapsedMs=${drained.elapsedMs}`);
    })()),
  };
}
