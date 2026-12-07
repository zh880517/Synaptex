/**
 * 共享超时/中止工具（M1.3 记忆联邦：HTTP / MCP 适配器与 Federation wrapper 复用）。
 *
 * 约定：
 * - 无第三方依赖、不改全局状态；定时器 `unref()`，结算后清理，不拖住进程退出；
 * - 错误 message 形状稳定：`timeout after <ms>ms (<label>)`，供 `federation.errors` 与测试匹配；
 * - 只对已有 promise 加超时的 `withTimeout` **不能**真正中止底层请求（HTTP 必须用
 *   `withAbortTimeout`，它把 AbortSignal 交给底层 fetch，超时后真正 abort）。
 */

/** 超时错误：稳定 message 形状 `timeout after <ms>ms (<label>)`。 */
export class TimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  readonly timeoutMs: number;
  readonly label: string;

  constructor(timeoutMs: number, label: string) {
    super(`timeout after ${timeoutMs}ms (${label})`);
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
    this.label = label;
  }
}

/** 判断是否超时错误（兼容本模块 TimeoutError 与 DOM 的 `name=TimeoutError`/`code=ETIMEDOUT`）。 */
export function isTimeoutError(error: unknown): error is TimeoutError {
  if (error instanceof TimeoutError) return true;
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === 'TimeoutError' || record.code === 'ETIMEDOUT';
}

/** 判断是否 AbortSignal 中止产生的错误（DOMException `name=AbortError` / `code=ABORT_ERR`）。 */
export function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === 'AbortError' || record.code === 'ABORT_ERR';
}

export interface AbortTimeoutOptions {
  /** 外部中止信号（如请求级 signal）：外部中止时立即中止内部信号，并抛出外部原因。 */
  signal?: AbortSignal;
}

/**
 * 超时 + 真中止：把内部 AbortSignal 交给 `work`，超时后先 reject `TimeoutError` 再 abort，
 * 保证调用方稳定拿到超时错误而不是底层 fetch 的 AbortError。`work` 不响应 signal 时，
 * race 仍会在 timeoutMs 后返回，不会挂住调用方。
 */
export async function withAbortTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
  options: AbortTimeoutOptions = {},
): Promise<T> {
  assertTimeoutMs(timeoutMs, label);
  if (typeof work !== 'function') {
    throw new TypeError(`withAbortTimeout work 需为函数（${label}）`);
  }
  const external = options.signal;
  if (external?.aborted) throw abortReasonOf(external, label);

  const controller = new AbortController();
  const timeoutError = new TimeoutError(timeoutMs, label);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // 先 reject 再 abort：即使底层 abort 立刻以 AbortError 结算，race 拿到的也是 TimeoutError。
      reject(timeoutError);
      controller.abort(timeoutError);
    }, timeoutMs);
    timer.unref?.();
  });
  const onExternalAbort = (): void => {
    controller.abort(abortReasonOf(external, label));
  };
  external?.addEventListener('abort', onExternalAbort, { once: true });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * plan §2.6 签名的超时封装：只对已有 promise 计时，无法中止底层工作。
 * HTTP/MCP 等需要真正中止的场景请用 `withAbortTimeout`。
 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return withAbortTimeout(() => promise, timeoutMs, label);
}

function assertTimeoutMs(timeoutMs: number, label: string): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`超时需为 > 0 的有限毫秒数（${label}，实际: ${String(timeoutMs)}）`);
  }
}

function abortReasonOf(signal: AbortSignal | undefined, label: string): unknown {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  // 兜底：external 无 reason（理论上不会）时给出稳定形态的 AbortError。
  const fallback = new Error(`aborted (${label})`);
  fallback.name = 'AbortError';
  return fallback;
}
