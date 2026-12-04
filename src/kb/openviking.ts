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
const DEFAULT_TIMEOUT_MS = 20_000;
const ERROR_BODY_LIMIT = 200;
const PAGE_LIMIT = 100;
const MAX_PAGES = 50;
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
  private readonly baseUrl: string;
  private readonly kbUri: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: OpenVikingClientOptions) {
    this.baseUrl = String(options.baseUrl ?? '').replace(/\/+$/, '');
    this.kbUri = String(options.kbUri ?? '');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const timeout = options.timeoutMs;
    this.timeoutMs = typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
      ? timeout
      : DEFAULT_TIMEOUT_MS;
  }

  async find(query: string, options: { limit: number; readContent: boolean }): Promise<KbDoc[]> {
    const body = {
      query,
      target_uri: this.kbUri,
      limit: options.limit,
      read_content: options.readContent,
    };
    const payload = await this.requestJson(FIND_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return parseFindResponse(payload, options.readContent);
  }

  /** 递归列 KB 下的真实 .md 文件（过滤目录与虚拟节点）。 */
  async listFiles(): Promise<KbFileRef[]> {
    const files = new Map<string, KbFileRef>();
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
      const result = payload?.result;
      const rows = Array.isArray(result) ? result : [];
      const hasMore = payload?.has_more === true;
      for (const row of rows) {
        if (typeof row !== 'object' || row === null) continue;
        const entry = row as LsEntry;
        if (entry.isDir === true) continue;
        if (typeof entry.uri !== 'string' || entry.uri.trim() === '') continue;
        if (VIRTUAL_NODE.test(entry.uri)) continue;
        if (!entry.uri.toLowerCase().endsWith('.md')) continue;
        const modTime = typeof entry.modTime === 'string' ? entry.modTime : null;
        const size = typeof entry.size === 'number' && Number.isFinite(entry.size) ? entry.size : 0;
        files.set(entry.uri, { uri: entry.uri, modTime, size });
      }
      if (!hasMore || rows.length === 0) break;
      offset += rows.length;
    }
    return [...files.values()].sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
  }

  /** 按 uri 读取文档正文。 */
  async readContent(uri: string): Promise<string> {
    const url = new URL(`${this.baseUrl}${CONTENT_PATH}`);
    url.searchParams.set('uri', uri);
    const payload = await this.requestJson(`${CONTENT_PATH}?${url.searchParams.toString()}`, { method: 'GET' });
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
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`OpenViking HTTP ${response.status}: ${text.slice(0, ERROR_BODY_LIMIT)}`);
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
