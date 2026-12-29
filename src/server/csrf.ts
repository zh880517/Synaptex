/**
 * 写接口 CSRF / Origin 守卫（t5-plan §3）——**只在新控制台路由上生效**。
 *
 * 三条件（顺序执行，第一条不过就 403，**不读 body**）：
 *   ① `Content-Type` 以 `application/json` 开头（允许 `; charset=utf-8`）；
 *   ② `X-Synaptex-Request: 1`（自定义头 → 跨站 fetch 必须过预检，而本服务永不应答预检）；
 *   ③ `Origin` 缺省（curl/本机客户端）放行；存在时必须是同端口的 `http` 回环源
 *      （`127.0.0.1` / `localhost` / `[::1]`，端口 == 本连接 `socket.localPort`）。
 *
 * 既有 3 个 POST（/api/search、/api/answer、/api/feedback）的代码路径完全不经过本模块，
 * 因此一行不改、也不要求新头（t5-plan §0.1 第 5 项）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { formatServiceUrl } from '../service/endpoint.js';
import { sendApiError } from './api-errors.js';

export const REQUEST_HEADER_NAME = 'x-synaptex-request';
export const REQUEST_HEADER_VALUE = '1';
export const LOOPBACK_ORIGIN_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '[::1]'];

export const ORIGIN_MISMATCH_MESSAGE = '跨站请求被拒绝（Origin 不匹配本服务）';
export const CONTENT_TYPE_MESSAGE = '写接口要求 Content-Type: application/json';
export const REQUEST_HEADER_MESSAGE = '写接口要求请求头 X-Synaptex-Request: 1';

export interface RequestOrigin {
  /** 本连接的真实本地地址（`socket.localAddress`）。 */
  readonly host: string;
  /** 本连接的真实本地端口（`socket.localPort`）。 */
  readonly port: number;
  /** 展示/校验用 URL（IPv6 自动加方括号）。 */
  readonly url: string;
}

function headerValue(raw: string | string[] | undefined): string {
  if (Array.isArray(raw)) return raw.join(',');
  return raw ?? '';
}

/** 本连接的真实监听端点（Origin 校验与 overview.server 共用）。 */
export function requestOrigin(req: IncomingMessage): RequestOrigin | undefined {
  const host = req.socket?.localAddress;
  const port = req.socket?.localPort;
  if (typeof host !== 'string' || host === '' || typeof port !== 'number' || port <= 0) return undefined;
  return { host, port, url: formatServiceUrl(host, port) };
}

export type WriteGuardResult = { ok: true } | { ok: false; message: string };

function reject(message: string): WriteGuardResult {
  return { ok: false, message };
}

/**
 * 纯判定（可单测）：三条件全过 → `{ok:true}`；否则带固定中文文案。
 * 注意：`Origin` **缺省**放行、字面量 `null` **拒绝**（`new URL('null')` 直接抛）。
 */
export function checkWriteGuard(req: IncomingMessage): WriteGuardResult {
  const contentType = headerValue(req.headers['content-type']).toLowerCase();
  if (!contentType.startsWith('application/json')) return reject(CONTENT_TYPE_MESSAGE);

  if (headerValue(req.headers[REQUEST_HEADER_NAME]).trim() !== REQUEST_HEADER_VALUE) {
    return reject(REQUEST_HEADER_MESSAGE);
  }

  const rawOrigin = req.headers.origin;
  if (rawOrigin === undefined) return { ok: true };
  const origin = headerValue(rawOrigin);
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return reject(ORIGIN_MISMATCH_MESSAGE);
  }
  if (parsed.protocol !== 'http:') return reject(ORIGIN_MISMATCH_MESSAGE);
  if (parsed.username !== '' || parsed.password !== '') return reject(ORIGIN_MISMATCH_MESSAGE);
  if (!LOOPBACK_ORIGIN_HOSTS.includes(parsed.hostname)) return reject(ORIGIN_MISMATCH_MESSAGE);
  const localPort = req.socket?.localPort;
  if (typeof localPort !== 'number' || Number(parsed.port) !== localPort) {
    return reject(ORIGIN_MISMATCH_MESSAGE);
  }
  return { ok: true };
}

/** 判定 + 写 403；返回 true = 已拒绝（调用方必须立即 return，不得再读 body）。 */
export function guardWriteRequest(req: IncomingMessage, res: ServerResponse): boolean {
  const check = checkWriteGuard(req);
  if (check.ok) return false;
  sendApiError(res, 403, 'EFORBIDDEN', check.message);
  return true;
}
