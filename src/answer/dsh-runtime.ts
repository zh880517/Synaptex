import type { DshRuntime } from '../dsh/boot.js';

/** 同一实例共享启动。超时的最后一位等待者可放弃启动，迟到的结果永不发布。 */
export class DshRuntimeManager {
  private runtime?: DshRuntime;
  private pending?: { promise: Promise<DshRuntime>; waiters: number };

  constructor(
    private readonly start: () => Promise<DshRuntime>,
    private readonly log: (line: string) => void,
  ) {}

  private begin() {
    const attempt = { promise: this.start().then(runtime => {
      if (attempt !== this.pending) {
        void Promise.resolve().then(() => runtime.dispose()).catch(error => this.log('DSH 启动丢弃后的 dispose 失败: ' + error));
        throw new Error('DSH runtime boot discarded');
      }
      this.runtime = runtime;
      return runtime;
    }).finally(() => {
      if (attempt === this.pending) this.pending = undefined;
    }), waiters: 0 };
    this.pending = attempt;
    return attempt;
  }

  async get(timeoutMs?: number): Promise<DshRuntime> {
    if (this.runtime) return this.runtime;
    const attempt = this.pending ?? this.begin();
    attempt.waiters++;
    try {
      return await (timeoutMs === undefined
        ? attempt.promise
        : withTimeout(attempt.promise, timeoutMs, 'DSH runtime boot timeout'));
    } finally {
      attempt.waiters--;
      if (!attempt.waiters && this.pending === attempt) this.pending = undefined;
    }
  }

  async dispose(): Promise<void> {
    const runtime = this.runtime;
    this.runtime = undefined;
    this.pending = undefined;
    await runtime?.dispose();
  }
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (!Number.isFinite(timeoutMs)) return promise;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
