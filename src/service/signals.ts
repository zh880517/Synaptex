/**
 * 入口共享的优雅退出等待（服务入口 `src/server/main.ts` 使用；T7 已删除 CLI `start`）。
 *
 * 首次 SIGINT/SIGTERM → 打印一行 → 移除两个监听器 → await close() → resolve(0)。
 * close 由调用方保证幂等且不抛（`startService().close()` 逐段容错）。
 */
export function waitForShutdownSignals(
  close: () => Promise<void>,
  options: { info?: (message: string) => void } = {},
): Promise<number> {
  const info = options.info ?? (() => {});
  return new Promise<number>((resolve) => {
    let closing = false;
    const shutdown = (signal: string): void => {
      if (closing) return;
      closing = true;
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
      info(`\n收到 ${signal}，正在关闭服务…`);
      void close().then(
        () => resolve(0),
        () => resolve(0),
      );
    };
    const onSigint = (): void => shutdown('SIGINT');
    const onSigterm = (): void => shutdown('SIGTERM');
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
  });
}
