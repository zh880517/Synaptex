/**
 * 服务端点辅助：回环判定 + 展示用 URL。
 *
 * S1（安全边界）：服务只允许 bind 回环地址；非回环 host 由 `startService` 直接报错，
 * 不做「警告后继续监听公网」的降级。
 */

/** 允许监听的 host（大小写不敏感；`localhost` 交给系统解析）。 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1'
    || normalized === '::1'
    || normalized === '[::1]'
    || normalized === 'localhost';
}

/** 展示用 host：通配地址归一为 127.0.0.1（与既有 CLI 启动日志口径一致）。 */
export function displayHost(host: string): string {
  return host === '::' || host === '0.0.0.0' ? '127.0.0.1' : host;
}

/** IPv6 字面量必须加方括号，否则 `new URL()/fetch()` 无法解析（如 `::1` → `[::1]`）。 */
function urlHost(host: string): string {
  const display = displayHost(host);
  if (!display.includes(':') || display.startsWith('[')) return display;
  return `[${display}]`;
}

export function formatServiceUrl(host: string, port: number): string {
  return `http://${urlHost(host)}:${port}`;
}
