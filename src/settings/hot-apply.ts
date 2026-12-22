/**
 * 与业务无关的热应用事务引擎：`build → beforeSwap → swap → dispose(old)`。
 *
 * - FIFO 串行（进程内）：第二次 apply 排队而不是并发重建（用户连点保存的直觉行为）；
 * - build 超时：放弃等待本次 build；**迟到的 build 结果必须 dispose**，避免泄漏 DSH runtime/MCP 子进程；
 * - beforeSwap 抛错：不 swap、丢弃新件、调用 `onRollback` 撤销副作用，**原错误原样上抛**
 *   （持久化错误 `ECONFLICT/EBACKUP/EWRITE` 的语义不能被引擎改写）；
 * - swap 抛错：尝试回切旧件 + 丢弃新件 + `onRollback`，抛 `HotApplyError{EAPPLY}`；
 * - dispose(old) 失败/超时：**不回滚**（新配置已生效），结果里如实标注。
 *
 * 引擎本身**不碰磁盘、不碰 HTTP**：持久化与撤销由 `beforeSwap/onRollback` 注入。
 */
import { drainWithTimeout } from './drain.js';
import { systemTimers } from './config-store.js';
import type { TimerApi } from './types.js';

export interface HotApplyComponents<H> {
  current(): H;
  /** 必须是**同步赋值且不抛**（正确实现下唯一失败方式是测试注入）。 */
  swap(next: H): void;
}

export interface HotApplyHooks<H> {
  /** Synchronous publication, before any drain or further await. */
  publish?(next: H): void;
  /** 持久化等副作用；抛错 → 不 swap，丢弃 next。 */
  beforeSwap?(next: H): Promise<void> | void;
  /** 撤销 `beforeSwap` 的副作用（持久化回滚/恢复旧密钥）。 */
  onRollback?(next: H, cause: unknown): Promise<void> | void;
}

export interface HotApplyOptions<H> {
  dispose(previous: H): Promise<void> | void;
  buildTimeoutMs?: number;
  drainTimeoutMs?: number;
  log?: (line: string) => void;
  error?: (line: string) => void;
  timers?: TimerApi;
}

export interface HotApplyOutcome<H> {
  handles: H;
  disposeTimedOut: boolean;
  disposeError?: string;
}

export interface HotApply<H> {
  apply(build: () => Promise<H>, hooks?: HotApplyHooks<H>): Promise<HotApplyOutcome<H>>;
  state(): { running: boolean; queued: number };
}

export type HotApplyErrorCode = 'EBUILD' | 'EBUILD_TIMEOUT' | 'EAPPLY';
export type HotApplyPhase = 'build' | 'beforeSwap' | 'swap' | 'dispose';

export class HotApplyError extends Error {
  readonly code: HotApplyErrorCode;
  readonly phase: HotApplyPhase;

  constructor(
    message: string,
    options: { code: HotApplyErrorCode; phase: HotApplyPhase; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'HotApplyError';
    this.code = options.code;
    this.phase = options.phase;
  }
}

/** 内存句柄槽：`swap` 同步赋值且不抛；接线方把它交给 `createSettingsService`。 */
export function createSlot<H>(initial: H): HotApplyComponents<H> {
  let current = initial;
  return {
    current: () => current,
    swap: (next: H) => {
      current = next;
    },
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createHotApply<H>(
  components: HotApplyComponents<H>,
  options: HotApplyOptions<H>,
): HotApply<H> {
  const timers = options.timers ?? systemTimers;
  const buildTimeoutMs = options.buildTimeoutMs ?? 30_000;
  const drainTimeoutMs = options.drainTimeoutMs ?? 5_000;
  const log = options.log ?? (() => undefined);
  const error = options.error ?? (() => undefined);

  let chain: Promise<unknown> = Promise.resolve();
  let running = false;
  let queued = 0;

  const safeError = (line: string): void => {
    try {
      error(line);
    } catch {
      // 日志通道异常不得影响事务状态。
    }
  };

  const disposeQuietly = async (handles: H, reason: string): Promise<void> => {
    try {
      await options.dispose(handles);
    } catch (err) {
      safeError(`[settings] 丢弃新组件失败（${reason}）: ${messageOf(err)}`);
    }
  };

  type BuildResult = { kind: 'ok'; value: H } | { kind: 'error'; error: unknown } | { kind: 'timeout' };

  const buildWithTimeout = (build: () => Promise<H>): Promise<BuildResult> => {
    const pending = Promise.resolve().then(() => build());
    return new Promise<BuildResult>((resolve) => {
      let settled = false;
      const timer = timers.setTimer(() => {
        if (settled) return;
        settled = true;
        resolve({ kind: 'timeout' });
      }, buildTimeoutMs);
      pending.then(
        (value) => {
          if (settled) return;
          settled = true;
          timer.cancel();
          resolve({ kind: 'ok', value });
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          timer.cancel();
          resolve({ kind: 'error', error: err });
        },
      );
    }).then((result) => {
      if (result.kind !== 'timeout') return result;
      // 迟到的 build 结果：必须释放，否则 DSH runtime / MCP 子进程泄漏。
      pending.then(
        (late) => disposeQuietly(late, 'build 超时后迟到'),
        () => undefined,
      );
      return result;
    });
  };

  async function runOne(build: () => Promise<H>, hooks: HotApplyHooks<H>): Promise<HotApplyOutcome<H>> {
    const previous = components.current();

    const built = await buildWithTimeout(build);
    if (built.kind === 'timeout') {
      throw new HotApplyError(`配置应用失败：新组件构建超时（>${buildTimeoutMs}ms）。`, {
        code: 'EBUILD_TIMEOUT',
        phase: 'build',
      });
    }
    if (built.kind === 'error') {
      throw new HotApplyError(
        `配置应用失败：新组件构建失败。原因：${messageOf(built.error)}。配置未改动，旧组件仍在服务中。`,
        { code: 'EBUILD', phase: 'build', cause: built.error },
      );
    }
    const next = built.value;

    try {
      await hooks.beforeSwap?.(next);
    } catch (cause) {
      await disposeQuietly(next, 'beforeSwap 失败');
      try {
        await hooks.onRollback?.(next, cause);
      } catch (err) {
        safeError(`[settings] 回滚钩子失败: ${messageOf(err)}`);
      }
      throw cause;
    }

    try {
      components.swap(next);
      hooks.publish?.(next);
    } catch (cause) {
      try {
        components.swap(previous);
      } catch (rollbackErr) {
        safeError(`[settings] 组件回切失败: ${messageOf(rollbackErr)}`);
      }
      await disposeQuietly(next, 'swap 失败');
      try {
        await hooks.onRollback?.(next, cause);
      } catch (err) {
        safeError(`[settings] 回滚钩子失败: ${messageOf(err)}`);
      }
      throw new HotApplyError(
        `配置应用失败：组件切换失败（已回滚）。原因：${messageOf(cause)}。请重试；若持续失败请重启服务。`,
        { code: 'EAPPLY', phase: 'swap', cause },
      );
    }

    let disposeTimedOut = false;
    let disposeError: string | undefined;
    try {
      const drained = await drainWithTimeout(() => options.dispose(previous), {
        timeoutMs: drainTimeoutMs,
        timers,
        onTimeout: (elapsedMs) => {
          disposeTimedOut = true;
          log(
            `[settings] 旧组件释放超时（>${drainTimeoutMs}ms，已等 ${elapsedMs}ms）；新配置已生效，未回滚。`,
          );
        },
      });
      if (!drained.completed) disposeTimedOut = true;
    } catch (err) {
      disposeError = messageOf(err);
      safeError(`[settings] 旧组件释放失败: ${disposeError}`);
    }

    const outcome: HotApplyOutcome<H> = { handles: next, disposeTimedOut };
    if (disposeError !== undefined) outcome.disposeError = disposeError;
    return outcome;
  }

  return {
    apply(build, hooks = {}) {
      const task = chain.then(async () => {
        queued = Math.max(0, queued - 1);
        running = true;
        try {
          return await runOne(build, hooks);
        } finally {
          running = false;
        }
      });
      chain = task.then(
        () => undefined,
        () => undefined,
      );
      queued += 1;
      return task;
    },
    state: () => ({ running, queued }),
  };
}
