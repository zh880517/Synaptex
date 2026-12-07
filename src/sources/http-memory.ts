/**
 * HTTP 记忆工具适配器（M1.3 T2）：只读、结构化。
 *
 * 行为契约（plan §2.6 / decisions.md Q5·Q9）：
 * - `POST {url}{searchPath}`（searchPath 缺省 `/api/v1/search/find`）；
 * - body 固定 `read_content:false`（无配置项可改），含 `query/target_uri/limit`，
 *   配置了 `scoreThreshold` 时附 `score_threshold`；
 * - headers = `content-type` + 配置 `headers` +（`apiKeyEnv` 非空时）`x-api-key`；
 *   apiKey 每次调用时从 `process.env` 读取（不缓存/不打印/不落盘），变量缺失则匿名请求；
 * - 超时用 `withAbortTimeout`（把 AbortSignal 交给 fetch，超时真正 abort），
 *   错误 message 为 `timeout after <ms>ms (<id>)`；
 * - 非 2xx / 非 JSON / 响应形状异常 / 网络失败 → 抛源级 Error，由 Federation（T4）
 *   捕获并映射到 `federation.degraded/errors`，不会抛给最终调用方；
 * - 无适用 target_uri（scopeMap 未命中且未配置 targetUri）→ 返回 `[]` 且**不发请求**；
 * - 只读：不调用任何写接口，不持久化返回内容；snippet 只来自 abstract/content 前 N 字符。
 */
import type { MemorySearchOptions, MemoryToolSource, ToolHit } from '../types.js';
import { isTimeoutError, withAbortTimeout } from './timeout.js';

export interface HttpMemorySourceOptions {
  /** 工具 id（= MemoryToolConfig.id），用于 ToolHit.toolId 与错误 label。 */
  id: string;
  /** 记忆服务 base URL（如 http://127.0.0.1:1933）；尾斜杠会被去掉。 */
  url: string;
  /** 搜索路径；缺省 '/api/v1/search/find'。 */
  searchPath?: string;
  /** 默认 target_uri；scopeMap 未命中时使用。 */
  targetUri?: string;
  /** project → target_uri；命中时该源只查映射根，命中条目继承请求 project。 */
  scopeMap?: Record<string, string>;
  /** 鉴权环境变量名；变量缺失/为空时发匿名请求。 */
  apiKeyEnv?: string;
  /** 附加请求头（不打印）。 */
  headers?: Record<string, string>;
  /** 映射到请求体的 `score_threshold`（0..1）；缺省不发。 */
  scoreThreshold?: number;
  /** search 未显式给 timeoutMs 时的缺省超时（ms）；缺省 800。 */
  timeoutMs?: number;
  /** 返回前截断条数；缺省不限（由 Federation 控制）。 */
  quota?: number;
  /** snippet 字符上限；缺省 240。 */
  snippetChars?: number;
  /** 测试注入的 fetch；缺省用全局 fetch。 */
  fetchImpl?: typeof fetch;
}

/** 解析后的查询目标。 */
interface ResolvedTarget {
  uri: string;
  /** scopeMap 命中时的请求 project（命中条目继承）；默认 targetUri 时为 undefined。 */
  project?: string;
}

type EntryKind = 'memory' | 'resource';

/** 从响应中挑出的候选数组：memories 优先，其次 resources，再兼容 result 直接是数组。 */
interface SelectedEntries {
  entries: unknown[];
  kind: EntryKind;
}

const DEFAULT_SEARCH_PATH = '/api/v1/search/find';
const DEFAULT_TIMEOUT_MS = 800;
const DEFAULT_SNIPPET_CHARS = 240;
const TITLE_MAX_CHARS = 80;
const ERROR_BODY_LIMIT = 200;
/** 标题热上行：Markdown `# x`（允许 1~6 级，取首个命中）。 */
const HEADING_LINE = /^#{1,6}\s+/;

export class HttpMemorySource implements MemoryToolSource {
  readonly id: string;

  private readonly baseUrl: string;
  private readonly searchPath: string;
  private readonly targetUri: string | undefined;
  private readonly scopeMap: Record<string, string> | undefined;
  private readonly apiKeyEnv: string | undefined;
  private readonly headers: Record<string, string>;
  private readonly scoreThreshold: number | undefined;
  private readonly timeoutMs: number;
  private readonly quota: number | undefined;
  private readonly snippetChars: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpMemorySourceOptions) {
    const id = normalizeNonEmpty(options?.id);
    if (id === undefined) throw new Error('HttpMemorySource 需要非空 id');
    const url = normalizeNonEmpty(options?.url);
    if (url === undefined) throw new Error(`HttpMemorySource(${id}) 需要非空 url`);
    this.id = id;
    this.baseUrl = url.replace(/\/+$/, '');
    const searchPath = normalizeNonEmpty(options.searchPath) ?? DEFAULT_SEARCH_PATH;
    this.searchPath = searchPath.startsWith('/') ? searchPath : `/${searchPath}`;
    this.targetUri = normalizeNonEmpty(options.targetUri);
    this.scopeMap = options.scopeMap === undefined ? undefined : { ...options.scopeMap };
    this.apiKeyEnv = normalizeNonEmpty(options.apiKeyEnv);
    this.headers = options.headers === undefined ? {} : { ...options.headers };
    this.scoreThreshold = normalizeThreshold(options.scoreThreshold);
    this.timeoutMs = normalizePositiveInt(options.timeoutMs) ?? DEFAULT_TIMEOUT_MS;
    this.quota = normalizePositiveInt(options.quota);
    this.snippetChars = normalizePositiveInt(options.snippetChars) ?? DEFAULT_SNIPPET_CHARS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async search(query: string, options: MemorySearchOptions): Promise<ToolHit[]> {
    const target = this.resolveTarget(options?.project);
    // 无适用 target_uri：零请求返回空（Federation 侧记 skipped，适配器不重复判错）。
    if (target === undefined) return [];

    const body: Record<string, unknown> = {
      query,
      target_uri: target.uri,
      limit: normalizeLimit(options?.limit),
      read_content: false,
    };
    if (this.scoreThreshold !== undefined) body.score_threshold = this.scoreThreshold;

    const timeoutMs = normalizePositiveInt(options?.timeoutMs) ?? this.timeoutMs;
    const requestUrl = `${this.baseUrl}${this.searchPath}`;
    let text: string;
    try {
      text = await withAbortTimeout(
        async (signal) => {
          const response = await this.fetchImpl(requestUrl, {
            method: 'POST',
            headers: this.buildHeaders(),
            body: JSON.stringify(body),
            signal,
          });
          const responseText = await response.text();
          if (!response.ok) {
            throw new Error(
              `memory tool ${this.id} HTTP ${response.status}: ${responseText.slice(0, ERROR_BODY_LIMIT)}`,
            );
          }
          return responseText;
        },
        timeoutMs,
        this.id,
      );
    } catch (error) {
      throw this.wrapError(error);
    }
    return this.parseResponse(text, target.project);
  }

  /** HTTP 无底层连接可关；保持接口幂等 no-op（closeMemoryTools 统一调用）。 */
  async close(): Promise<void> {
    // no-op
  }

  // ---- target / headers ----

  private resolveTarget(project: string | undefined): ResolvedTarget | undefined {
    if (project !== undefined && project !== '') {
      const mapped = this.lookupScope(project);
      if (mapped !== undefined) return { uri: mapped, project };
    }
    return this.targetUri === undefined ? undefined : { uri: this.targetUri };
  }

  /** scopeMap 只认自有属性（防 project='constructor' 之类原型键误命中）。 */
  private lookupScope(project: string): string | undefined {
    const map = this.scopeMap;
    if (map === undefined || !Object.hasOwn(map, project)) return undefined;
    return normalizeNonEmpty(map[project]);
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...this.headers };
    if (this.apiKeyEnv !== undefined) {
      const apiKey = process.env[this.apiKeyEnv];
      if (typeof apiKey === 'string' && apiKey.trim() !== '') headers['x-api-key'] = apiKey.trim();
    }
    return headers;
  }

  // ---- 响应解析 ----

  private parseResponse(text: string, project: string | undefined): ToolHit[] {
    let payload: unknown;
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      throw new Error(`memory tool ${this.id} 返回非 JSON`);
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new Error(`memory tool ${this.id} 返回形状异常：顶层需为对象`);
    }
    const record = payload as Record<string, unknown>;
    // OpenViking 200 空结果 status='ok'；status 出现且非 ok 才视为源错误。
    if (record.status !== undefined && record.status !== 'ok') {
      throw new Error(`memory tool ${this.id} 返回 status=${String(record.status)}`);
    }
    if (!Object.hasOwn(record, 'result')) {
      throw new Error(`memory tool ${this.id} 返回形状异常：缺少 result`);
    }
    const selected = this.selectEntries(record.result);
    const hits: ToolHit[] = [];
    for (const raw of selected.entries) {
      const hit = this.normalizeEntry(raw, selected.kind, project);
      if (hit === undefined) continue;
      if (this.scoreThreshold !== undefined && hit.score < this.scoreThreshold) continue;
      hits.push(hit);
    }
    return this.quota === undefined ? hits : hits.slice(0, this.quota);
  }

  private selectEntries(result: unknown): SelectedEntries {
    if (Array.isArray(result)) return { entries: result, kind: 'memory' };
    if (typeof result !== 'object' || result === null) {
      throw new Error(`memory tool ${this.id} 返回形状异常：result 需为对象或数组`);
    }
    const record = result as Record<string, unknown>;
    if (Object.hasOwn(record, 'memories')) {
      if (!Array.isArray(record.memories)) {
        throw new Error(`memory tool ${this.id} 返回形状异常：result.memories 需为数组`);
      }
      return { entries: record.memories, kind: 'memory' };
    }
    if (Object.hasOwn(record, 'resources')) {
      if (!Array.isArray(record.resources)) {
        throw new Error(`memory tool ${this.id} 返回形状异常：result.resources 需为数组`);
      }
      return { entries: record.resources, kind: 'resource' };
    }
    // 200 + result 对象但无 memories/resources：正常空结果（plan §2.6“均无 → []”）。
    return { entries: [], kind: 'memory' };
  }

  /**
   * 单条映射：uri→entryId、score、abstract/content→snippet、标题两条来源。
   * 非法条目（非对象/缺 uri/score 非有限数）直接丢弃，不报错（plan §3.2 标准化校验）。
   */
  private normalizeEntry(raw: unknown, kind: EntryKind, project: string | undefined): ToolHit | undefined {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const entry = raw as Record<string, unknown>;
    const uri = normalizeNonEmpty(entry.uri);
    if (uri === undefined) return undefined;
    const score = typeof entry.score === 'number' && Number.isFinite(entry.score) ? entry.score : undefined;
    if (score === undefined) return undefined;

    // memory 取 abstract；resource 兼容 KB 形状取 content（read_content=false 时通常为空）。
    const text = kind === 'memory' ? entry.abstract : entry.content;
    const abstract = typeof text === 'string' ? text : '';
    const snippet = compressWhitespace(abstract).slice(0, this.snippetChars);
    const title = (kind === 'memory' ? headingTitle(abstract) : undefined) ?? titleFromUri(uri);
    const hit: ToolHit = {
      toolId: this.id,
      entryId: uri,
      title: title.slice(0, TITLE_MAX_CHARS),
      snippet,
      score,
    };
    if (project !== undefined) hit.project = project;
    return hit;
  }

  private wrapError(error: unknown): Error {
    // 超时保持 TimeoutError 原实例（Federation 依赖 message 里的 timeout 判定）。
    if (isTimeoutError(error)) return error;
    if (error instanceof Error) {
      // 已在请求阶段映射过的源级错误：响应体可能含 URL，脱敏后透传（仍保留状态码/摘要）。
      if (error.message.startsWith(`memory tool ${this.id}`)) {
        return new Error(redactSensitiveText(error.message), { cause: error });
      }
      // 网络/URL 构造错误（fetch/undici）message 常含完整请求 URL 与 userinfo：
      // 只给稳定、脱敏的类别文案，绝不回显原始 message。
      return new Error(`memory tool ${this.id} 请求失败: ${classifyRequestError(error)}`, {
        cause: error,
      });
    }
    return new Error(
      `memory tool ${this.id} 请求失败: ${redactSensitiveText(String(error).slice(0, ERROR_BODY_LIMIT))}`,
    );
  }
}

// ---- 私有工具函数（与 MCP 适配器各自实现，避免跨写域共享文件；见报告“与 plan 偏差”） ----

function normalizeNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function normalizePositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.trunc(value);
  return rounded > 0 ? rounded : undefined;
}

function normalizeLimit(value: unknown): number {
  // Federation 会传合法 perToolLimit；此处只做防御，避免 JSON 缺 limit 字段。
  return normalizePositiveInt(value) ?? 3;
}

function normalizeThreshold(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > 1) return undefined;
  return value;
}

/**
 * 错误文本脱敏（S-1）：把 URL userinfo 替换为 `***`，并把 http(s) URL 收敛为 origin
 * （去掉 path/query/fragment），避免凭据/完整 URL 进入 `federation.errors`。
 */
function redactSensitiveText(text: string): string {
  const userinfoRedacted = text.replace(/\b(https?:\/\/)[^/\s@]*@/gi, '$1***@');
  return userinfoRedacted.replace(/\bhttps?:\/\/[^\s)'"<>`]+/gi, (match) => {
    try {
      const url = new URL(match);
      const auth = url.username === '' ? '' : '***@';
      return `${url.protocol}//${auth}${url.host}`;
    } catch {
      return '<url>';
    }
  });
}

/**
 * 网络/URL 错误的稳定脱敏文案（S-1）：不回显 fetch/undici 原始 message（常含完整 URL/凭据），
 * 只保留错误类别与（可选的）底层错误码。
 */
function classifyRequestError(error: Error): string {
  const message = error.message;
  if (/credential/i.test(message)) return 'URL 含凭据，请求被拒绝';
  if (/invalid url|failed to parse url|url 无效/i.test(message)) return 'URL 无效';
  const code = errorCauseCode(error);
  return code === undefined ? '网络连接失败' : `网络连接失败（${code}）`;
}

/** 取 fetch/undici 错误的 cause.code（如 ECONNREFUSED），无则 undefined。 */
function errorCauseCode(error: Error): string | undefined {
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause !== 'object' || cause === null) return undefined;
  const code = (cause as { code?: unknown }).code;
  return typeof code === 'string' && code !== '' ? code : undefined;
}

/** 压缩空白（换行/多空格 → 单空格）并去首尾。 */
function compressWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** abstract 首个 `# ` 行的标题（去掉 # 与首尾空白）；无则 undefined。 */
function headingTitle(abstract: string): string | undefined {
  for (const line of abstract.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!HEADING_LINE.test(trimmed)) continue;
    const heading = trimmed.replace(/^#{1,6}\s+/, '').trim();
    if (heading !== '') return heading;
  }
  return undefined;
}

/** uri basename 作标题：去 query/hash、去尾斜杠、去 `.md` 后缀。 */
function titleFromUri(uri: string): string {
  const clean = uri.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const slash = clean.lastIndexOf('/');
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const title = base.replace(/\.md$/i, '').trim();
  return title === '' ? uri : title;
}
