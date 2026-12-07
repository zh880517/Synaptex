/**
 * 结构化访问日志：每次成功 /api/search、/api/answer 各一条稳定 JSON 行（缺省 stderr）。
 * 只用于可观测，绝不打印完整 query / 请求头 / 密钥；日志通道异常不影响请求。
 */
import type { HttpLogEntry, HttpServerOptions } from './types.js';

/** 结构化访问日志里的 query 截断上限：只用于可观测，绝不打印完整 query。 */
export const MAX_LOG_QUERY_CHARS = 120;

/** 缺省日志通道：一行 JSON 写 stderr（与既有 `[synaptex]` 错误日志共用 stderr，不混入 stdout）。 */
function defaultHttpLog(entry: HttpLogEntry): void {
  console.error(JSON.stringify(entry));
}

/** 截断 query 供日志使用；完整内容只在请求体/响应里，不落日志。 */
export function truncateLogQuery(query: string): string {
  return query.length > MAX_LOG_QUERY_CHARS ? query.slice(0, MAX_LOG_QUERY_CHARS) : query;
}

/** 提交一条结构化访问日志；日志失败绝不影响请求（可观测性不能成为请求失败原因）。 */
export function emitHttpLog(options: HttpServerOptions, entry: HttpLogEntry): void {
  if (options.log === null) return;
  try {
    (options.log ?? defaultHttpLog)(entry);
  } catch {
    /* ignore：日志通道异常不影响响应 */
  }
}
