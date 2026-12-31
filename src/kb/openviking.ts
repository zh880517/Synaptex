import { sourceOrigin } from './pointer.js';
import type { KbClient, KbDoc, KbFileRef } from '../types.js';

/**
 * OpenViking KB 访问实现（KbClient）：
 * - find：语义检索候选文档（可选带 content）；
 * - listFiles：递归列 KB 文件（索引构建用）；
 * - readContent：按 uri 读取文档正文（索引构建/回填用）。
 */

export interface OpenVikingClientOptions {
  baseUrl: string;
  kbUri: string;
  /** 测试/宿主可注入的 fetch；缺省用全局 fetch。 */
  fetchImpl?: typeof fetch;
  /** 单次请求超时（毫秒），缺省 20s。 */
  timeoutMs?: number;
}

const FIND_PATH = '/api/v1/search/find';
const LS_PATH = '/api/v1/fs/ls';
const CONTENT_PATH = '/api/v1/content/read';
const HEALTH_PATH = '/health';
const DEFAULT_TIMEOUT_MS = 20_000;
const ERROR_BODY_LIMIT = 200;

/** 保留状态码，避免检索层根据可变的错误文案识别拒绝访问。 */
export class OpenVikingHttpError extends Error {
  constructor(readonly status: number, text: string) {
    super(`OpenViking HTTP ${status}: ${text.slice(0, ERROR_BODY_LIMIT)}`);
  }
}

const PAGE_LIMIT = 100;
const MAX_PAGES = 50;
/** 测试连接缺省超时：远小于索引读的 20s（用户点「测试连接」等不了半分钟）。 */
export const PROBE_DEFAULT_TIMEOUT_MS = 5_000;
/** 测试连接错误的可读长度上限（避免把整段网关 HTML 回显给页面）。 */
export const PROBE_ERROR_MAX = 200;
/** 连接类 errno：映射成「无法连接 <origin>（code）」，其余按网络错误原文（已脱敏）。 */
const CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
]);
/** KB 目录里的虚拟聚合节点，不是真实文档。 */
const VIRTUAL_NODE = /\/(?:\.abstract|\.overview)\.md$/i;

interface FindResource {
  uri?: unknown;
  score?: unknown;
  content?: unknown;
}

interface LsEntry {
  uri?: unknown;
  modTime?: unknown;
  size?: unknown;
  isDir?: unknown;
}

export class OpenVikingClient implements KbClient {
  readonly origin: string;
  private readonly baseUrl: string;
  private readonly kbUri: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: OpenVikingClientOptions) {
    this.baseUrl = String(options.baseUrl ?? '').replace(/\/+$/, '');
    this.kbUri = String(options.kbUri ?? '');
    this.origin = sourceOrigin({ baseUrl: this.baseUrl, kbUri: this.kbUri });
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const timeout = options.timeoutMs;
    this.timeoutMs = typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
      ? timeout
      : DEFAULT_TIMEOUT_MS;
  }

  async find(query: string, options: { limit: number; readContent: boolean; signal?: AbortSignal }): Promise<KbDoc[]> {
    const body = {
      query,
      target_uri: this.kbUri,
      limit: options.limit,
      read_content: options.readContent,
    };
    const payload = await this.requestJson(FIND_PATH, {
      method: 'POST',
      signal: options.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (payload?.status !== 'ok' || !Array.isArray(payload.result?.resources)) {
      throw new Error('OpenViking find failed: invalid status or result');
    }
    const prefix = this.kbUri.replace(/\/+$/, '') + '/';
    return parseFindResponse(payload, options.readContent).filter(doc => doc.uri.startsWith(prefix));
  }

  /** 递归列 KB 下的真实 .md 文件（过滤目录与虚拟节点）。 */
  async listFiles(): Promise<KbFileRef[]> {
    const files = new Map<string, KbFileRef>();
    const seen = new Set<string>();
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const url = new URL(`${this.baseUrl}${LS_PATH}`);
      url.searchParams.set('uri', this.kbUri);
      url.searchParams.set('recursive', 'true');
      url.searchParams.set('simple', 'false');
      url.searchParams.set('sort_by', 'name');
      url.searchParams.set('limit', String(PAGE_LIMIT));
      url.searchParams.set('offset', String(offset));
      const payload = await this.requestJson(`${LS_PATH}?${url.searchParams.toString()}`, { method: 'GET' });
      const fail = (reason: string) => new Error(`OpenViking 清单不完整 (offset=${offset}): ${reason}`);
      if (payload?.status !== 'ok' || !Array.isArray(payload.result) || typeof payload.has_more !== 'boolean') {
        throw fail('无效的状态、结果或分页标志');
      }
      const rows = payload.result;
      if (rows.length > PAGE_LIMIT) throw fail('页长超过请求上限');
      const hasMore = payload.has_more;
      for (const row of rows) {
        if (!row || typeof row.uri !== 'string' || !row.uri.trim() || row.uri !== row.uri.trim()
          || (row.isDir !== undefined && typeof row.isDir !== 'boolean')) throw fail('无效条目');
        if (seen.has(row.uri)) throw fail('重复条目或分页未推进');
        seen.add(row.uri);
        const entry = row as LsEntry;
        if (entry.isDir === true) continue;
        if (typeof entry.uri !== 'string' || !entry.uri.startsWith(this.kbUri.replace(/\/+$/, '') + '/')) throw fail('条目超出知识库根目录');
        if (VIRTUAL_NODE.test(entry.uri)) continue;
        if (!entry.uri.toLowerCase().endsWith('.md')) continue;
        const modTime = typeof entry.modTime === 'string' ? entry.modTime : null;
        const size = typeof entry.size === 'number' && Number.isFinite(entry.size) ? entry.size : 0;
        files.set(entry.uri, { uri: entry.uri, modTime, size });
      }
      if (!hasMore) break;
      if (!rows.length || page + 1 === MAX_PAGES) throw fail('分页无进展或达到页数上限');
      offset += rows.length;
    }
    return [...files.values()].sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
  }

  /** 按 uri 读取文档正文。 */
  async readContent(uri: string, signal?: AbortSignal): Promise<string> {
    const url = new URL(`${this.baseUrl}${CONTENT_PATH}`);
    url.searchParams.set('uri', uri);
    const payload = await this.requestJson(`${CONTENT_PATH}?${url.searchParams.toString()}`, { method: 'GET', signal });
    if (payload?.status !== 'ok' || typeof payload.result !== 'string') {
      throw new Error(`OpenViking content read failed for ${uri}`);
    }
    return payload.result;
  }

  private async requestJson(pathname: string, init: RequestInit): Promise<Record<string, any> | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`OpenViking request timeout after ${this.timeoutMs}ms`));
    }, this.timeoutMs);
    timer.unref();
    let response: Response;
    let text: string;
    try {
      const signal = init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal;
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, { ...init, signal });
      text = await response.text();
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      throw new OpenVikingHttpError(response.status, text);
    }
    try {
      return JSON.parse(text) as Record<string, any>;
    } catch {
      throw new Error(`OpenViking 返回非 JSON（${pathname}）`);
    }
  }
}

function parseFindResponse(payload: Record<string, any> | null, requireContent: boolean): KbDoc[] {
  const resources = payload?.result?.resources;
  if (!Array.isArray(resources)) return [];
  const docs: KbDoc[] = [];
  for (const resource of resources) {
    if (typeof resource !== 'object' || resource === null) continue;
    const item = resource as FindResource;
    if (typeof item.uri !== 'string' || item.uri.trim() === '') continue;
    if (VIRTUAL_NODE.test(item.uri)) continue;
    const score = typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : 0;
    const content = typeof item.content === 'string' ? item.content : undefined;
    if (requireContent && content === undefined) continue;
    docs.push(content === undefined ? { uri: item.uri, score } : { uri: item.uri, score, content });
  }
  return docs;
}

/**
 * 由 createKbClient 为远端源构造客户端。
 */
export function createOpenVikingClient(
  source: { baseUrl: string; kbUri: string },
  options: Omit<OpenVikingClientOptions, 'baseUrl' | 'kbUri'> = {},
): OpenVikingClient {
  return new OpenVikingClient({ baseUrl: source.baseUrl, kbUri: source.kbUri, ...options });
}

export interface OpenVikingProbeInput {
  baseUrl: string;
  kbUri: string;
  /** 两步请求共用的总超时；缺省 `PROBE_DEFAULT_TIMEOUT_MS`。 */
  timeoutMs?: number;
  /** 测试注入；缺省全局 fetch。 */
  fetchImpl?: typeof fetch;
  /** 测试注入时钟；缺省 `Date.now`。 */
  now?: () => number;
}

/**
 * 「测试连接」结果（spec §5.1）：**只读探测**，不落到配置、不写索引。
 * `documents` 故意不提供：`fs/ls` 是分页的，单页无法给诚实总数；文档数由 `index.bySource`
 * 的真实计数给出（不编造数字，E7）。
 */
export interface OpenVikingProbeResult {
  ok: boolean;
  latencyMs: number;
  /** 被测地址的 `协议//host[:port]`（**永不**含 userinfo/path）。 */
  origin: string;
  /** `/health` 响应里的 `status` 字段（若有）。 */
  health?: string;
  /** `fs/ls` 是否成功（`ok` 的必要条件）。 */
  kbReachable: boolean;
  /** 可读失败原因（≤`PROBE_ERROR_MAX` 字符，已脱敏）。 */
  error?: string;
}

/**
 * 测试连接：`GET {base}/health` → `GET {base}/api/v1/fs/ls?uri=<kbUri>&limit=1`。
 * 两步共用总超时；任何一步失败都返回 `ok:false` + 可读 `error`（不抛）。
 * 本函数**不做任何 fs 操作**（不落盘），不读环境变量。
 */
export async function probeOpenVikingSource(input: OpenVikingProbeInput): Promise<OpenVikingProbeResult> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const now = input.now ?? (() => Date.now());
  const timeoutMs = probeTimeout(input.timeoutMs);
  const base = String(input.baseUrl ?? '').trim().replace(/\/+$/, '');
  const origin = probeOrigin(base);
  const started = now();

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`OpenViking probe timeout after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref();

  const fail = (error: string, extra: { health?: string; kbReachable?: boolean } = {}): OpenVikingProbeResult => ({
    ok: false,
    latencyMs: Math.max(0, now() - started),
    origin,
    ...(extra.health === undefined ? {} : { health: extra.health }),
    kbReachable: extra.kbReachable === true,
    error: sanitizeProbeText(error),
  });

  try {
    // ① 服务健康：非 2xx 直接判失败（地址写错 / 服务没起）。
    let health: string | undefined;
    try {
      const response = await fetchImpl(`${base}${HEALTH_PATH}`, { method: 'GET', signal: controller.signal });
      const text = await response.text().catch(() => '');
      if (!response.ok) return fail(`健康检查失败：HTTP ${response.status}（${origin}${HEALTH_PATH}）`);
      health = parseHealthStatus(text);
    } catch (error) {
      return fail(describeProbeError(error, origin, timeoutMs));
    }

    // ② KB 可读性：列出 1 条（不递归），确认 kbUri 真的存在且是目录。
    const query = new URLSearchParams({
      uri: String(input.kbUri ?? '').trim(),
      recursive: 'false',
      simple: 'false',
      limit: '1',
    });
    try {
      const response = await fetchImpl(`${base}${LS_PATH}?${query.toString()}`, {
        method: 'GET',
        signal: controller.signal,
      });
      const text = await response.text().catch(() => '');
      const withHealth = health === undefined ? {} : { health };
      if (!response.ok) {
        const hint = response.status === 404 ? '：请检查 kbUri 是否存在' : '';
        return fail(`知识库不可读：HTTP ${response.status}${hint}（uri=${query.get('uri') ?? ''}）`, withHealth);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        return fail('知识库不可读：响应不是合法 JSON', withHealth);
      }
      const rows = (payload as { result?: unknown } | null | undefined)?.result;
      if (!Array.isArray(rows)) {
        return fail('知识库不可读：响应形状不合法（缺少 result 数组）', withHealth);
      }
    } catch (error) {
      return fail(describeProbeError(error, origin, timeoutMs), health === undefined ? {} : { health });
    }

    return {
      ok: true,
      latencyMs: Math.max(0, now() - started),
      origin,
      ...(health === undefined ? {} : { health }),
      kbReachable: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

function probeTimeout(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return PROBE_DEFAULT_TIMEOUT_MS;
  return Math.max(100, Math.min(60_000, Math.floor(value)));
}

/** `协议//host[:port]`；解析失败时给固定占位（绝不回显原值，可能含凭据）。 */
function probeOrigin(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '(无法解析的地址)';
  }
}

function parseHealthStatus(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { status?: unknown } | null;
    return typeof parsed?.status === 'string' ? parsed.status : undefined;
  } catch {
    return undefined;
  }
}

/** 脱敏 + 截断：`//user:pass@host` → `//***@host`；空白压缩；≤`PROBE_ERROR_MAX`。 */
function sanitizeProbeText(text: string): string {
  const flattened = text.replace(/\s+/g, ' ').trim().replace(/\/\/[^/\s@]+@/g, '//***@');
  if (flattened.length <= PROBE_ERROR_MAX) return flattened;
  return `${flattened.slice(0, PROBE_ERROR_MAX - 1)}…`;
}

/** 沿 `cause`/`errors` 找 errno（undici 把 ECONNREFUSED 藏在 `TypeError.fetch failed` 的 cause 里）。 */
function errorCodeOf(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  const walk = (node: unknown, depth: number): string | undefined => {
    if (node === null || node === undefined || depth > 4 || seen.has(node)) return undefined;
    seen.add(node);
    const code = (node as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && code !== '') return code;
    const nested = (node as { errors?: unknown }).errors;
    if (Array.isArray(nested)) {
      for (const inner of nested) {
        const hit = walk(inner, depth + 1);
        if (hit !== undefined) return hit;
      }
    }
    return walk((node as { cause?: unknown }).cause, depth + 1);
  };
  return walk(error, 0);
}

function describeProbeError(error: unknown, origin: string, timeoutMs: number): string {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'AbortError' || name === 'TimeoutError' || /abort|timeout/i.test(message)) {
    return `超时：OpenViking 未在 ${timeoutMs}ms 内响应（${origin}）`;
  }
  const code = errorCodeOf(error);
  if (code !== undefined && CONNECT_ERROR_CODES.has(code)) return `无法连接 ${origin}（${code}）`;
  return `请求失败：${message}`;
}
