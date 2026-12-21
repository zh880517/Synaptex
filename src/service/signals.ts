/**
 * 入口共享的优雅退出等待（服务入口 `src/server/main.ts` 使用；T7 已删除 CLI `start`）。
 *
 * 首次 SIGINT/SIGTERM（或宿主经 `register` 注入的 `/api/shutdown` 触发）→ 打印一行 →
 * 移除两个信号监听器 → await close() → resolve(0)，因此顶层 `await` 正常收口、进程退出码 0。
 * close 由调用方保证幂等且不抛（`startService().close()` 逐段容错）。
 */
export interface ShutdownSignalOptions {
  info?: (message: string) => void;
  /**
   * 注册程序内关闭触发（HTTP `/api/shutdown`）：`requestShutdown(reason)` 与 SIGTERM 等价。
   * 由入口在拿到 service 后调用；若请求早于注册到达，由入口先缓存、注册时立即触发。
   */
  register?: (requestShutdown: (reason: string) => void) => void;
}

export function waitForShutdownSignals(
  close: () => Promise<void>,
  options: ShutdownSignalOptions = {},
): Promise<number> {
  const info = options.info ?? (() => {});
  return new Promise<number>((resolve) => {
    let closing = false;
    const shutdown = (reason: string): void => {
      if (closing) return;
      closing = true;
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
      info(`\n收到 ${reason}，正在关闭服务…`);
      void close().then(
        () => resolve(0),
        () => resolve(0),
      );
    };
    const onSigint = (): void => shutdown('SIGINT');
    const onSigterm = (): void => shutdown('SIGTERM');
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    options.register?.((reason) => shutdown(reason));
  });
}
