/**
 * 带超时的「等待在途 + 释放」工具（T3 用它包 `AnswerService.waitIdle()`）。
 *
 * 语义：超时**不**取消底层工作（JS 无法强杀 promise），只让调用方拿到
 * `{ completed:false }` 并记录超时；底层 reject 原样上抛（由调用方决定记录为 disposeError）。
 */
import { systemTimers } from './config-store.js';
import type { TimerApi } from './types.js';

export interface DrainResult {
  completed: boolean;
  elapsedMs: number;
}

export interface DrainOptions {
  timeoutMs: number;
  timers?: TimerApi;
  onTimeout?: (elapsedMs: number) => void;
}

export async function drainWithTimeout(
  work: () => Promise<void> | void,
  options: DrainOptions,
): Promise<DrainResult> {
  const timers = options.timers ?? systemTimers;
  const started = Date.now();
  let timer: { cancel(): void } | undefined;

  const timeout = new Promise<DrainResult>((resolve) => {
    timer = timers.setTimer(() => {
      const elapsedMs = Date.now() - started;
      options.onTimeout?.(elapsedMs);
      resolve({ completed: false, elapsedMs });
    }, options.timeoutMs);
  });

  const finished = Promise.resolve()
    .then(() => work())
    .then<DrainResult>(() => ({ completed: true, elapsedMs: Date.now() - started }));

  try {
    return await Promise.race([finished, timeout]);
  } finally {
    timer?.cancel();
  }
}
