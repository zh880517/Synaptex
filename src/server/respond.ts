/** HTTP 响应写出原语：JSON / 字节（静态资源）/ 405。响应头形状与拆分前逐字一致。 */
import type { ServerResponse } from 'node:http';

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(body);
}

export interface SendBytesOptions {
  /** 缺省 200。 */
  status?: number;
  /** 完整 content-type（含 charset）。 */
  contentType: string;
  /** 额外响应头（安全头等）。 */
  headers?: Record<string, string>;
}

/**
 * 写出原始字节（`web/` 静态资源 / 页面）。
 * `HEAD` 不需要特判：Node 对 HEAD 不写 body，但保留这里给出的 `content-length`。
 */
export function sendBytes(res: ServerResponse, body: Buffer, options: SendBytesOptions): void {
  res.writeHead(options.status ?? 200, {
    'content-type': options.contentType,
    'content-length': body.byteLength,
    'cache-control': 'no-store',
    ...options.headers,
  });
  res.end(body);
}

export function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  sendJson(res, 405, { error: `method not allowed; use ${allow}` }, { allow });
}
