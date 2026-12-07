import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolveDefaultProject, resolveMemoryTools } from './config.js';
import { FederatedGateway } from './federation.js';
import type { FederationTool } from './federation.js';
import { closeMemoryTools } from './sources/index.js';
import type {
  AnswerRunner,
  AppConfig,
  GatewayRunner,
  KbSection,
  SearchContext,
  SourceScope,
} from './types.js';

/** 请求体上限：64KB，超出返回 413。 */
const MAX_BODY_BYTES = 64 * 1024;

/** 编译后位于 dist/src/http.js，向上两级即仓库根 web/ 目录。 */
const INDEX_HTML_PATH = new URL('../../web/index.html', import.meta.url);

const MAX_TOP_K = 50;
/** 检索可见范围枚举；HTTP 与 Gateway 共用同一字面量集合。 */
const SOURCE_SCOPES: readonly SourceScope[] = ['project', 'global'];

/** HTTP 层可选接的本地索引：状态、检索日志与反馈。 */
export interface HttpIndex {
  counts(): { documents: number; sections: number };
  /** 各 source 计数；存在且实际 source 数 >1 时 /api/index/status 才追加 sources 段。 */
  countsBySource?(): ReadonlyArray<{ sourceId: string; documents: number; sections: number }>;
  logRetrieval(
    query: string,
    resultsJson: string,
    latencyMs: number,
    degraded: boolean,
    context?: SearchContext,
  ): number;
  logFeedback(queryId: number | null, usedIds: readonly string[], negative: boolean): void;
  getSections(uri: string): KbSection[] | null;
}

export interface HttpServerOptions {
  gateway: GatewayRunner;
  config: AppConfig;
  index?: HttpIndex;
  answer?: AnswerRunner;
  /**
   * 记忆工具（M1.3 T5，由配置构造）。**非空时** `/api/search` 自动包 `FederatedGateway`；
   * 缺省/空数组时保持裸 gateway（关闭态响应逐字不变）。
   */
  memoryTools?: readonly FederationTool[];
  /** 联邦 tools 的有效 project 缺省；缺省由 config 派生（`resolveDefaultProject`）。 */
  defaultProject?: string;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function sendJson(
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

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    'cache-control': 'no-store',
  });
  res.end(html);
}

function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  sendJson(res, 405, { error: `method not allowed; use ${allow}` }, { allow });
}

/** 读取请求体，超过 maxBytes 立即以 413 拒绝（不再继续累积）。 */
function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      action();
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settle(() => reject(new HttpError(413, `request body exceeds ${maxBytes} bytes`)));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => settle(() => resolve(Buffer.concat(chunks))));
    req.on('error', (err: Error) => settle(() => reject(err)));
  });
}

/** 解析 JSON 对象请求体；空体 / 非法 JSON / 非对象均 400。 */
async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readRequestBody(req, MAX_BODY_BYTES);
  const text = raw.toString('utf8').trim();
  if (!text) throw new HttpError(400, 'request body must be a JSON object');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** 解析可选 project：undefined/null 视为未提供；空串/非 string 一律 400。 */
function parseProject(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new HttpError(400, 'project must be a non-empty string');
  const project = raw.trim();
  if (!project) throw new HttpError(400, 'project must be a non-empty string');
  return project;
}

/**
 * 解析可选 scopes：undefined/null 视为未提供；空数组显式 400（否则网关会返回
 * "no source for project/scopes" 的 200，把调用方错误伪装成正常空结果）。
 */
function parseScopes(raw: unknown): SourceScope[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new HttpError(400, 'scopes must be an array of project/global');
  if (raw.length === 0) throw new HttpError(400, 'scopes must not be empty');
  const scopes: SourceScope[] = [];
  for (const item of raw) {
    const scope = SOURCE_SCOPES.find((candidate) => candidate === item);
    if (!scope) throw new HttpError(400, 'scopes must contain only project or global');
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  return scopes;
}

/**
 * 解析可选 federation 开关（M1.3 请求级开关）：
 * - 缺省（键不存在）→ undefined，跟 config.federation.enabled；
 * - 显式 boolean → 用请求值覆盖配置；
 * - 其它任何值（含 null，MCP 侧同样会被 zod 拒绝）→ 400，与 project/scopes 的校验风格一致。
 */
function parseFederation(raw: unknown): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') throw new HttpError(400, 'federation must be a boolean');
  return raw;
}

/** 把解析结果组装成 SearchContext；三项都未提供时返回 undefined，保持旧调用形状。 */
function toSearchContext(
  project: string | undefined,
  scopes: SourceScope[] | undefined,
  federation: boolean | undefined,
): SearchContext | undefined {
  if (project === undefined && scopes === undefined && federation === undefined) return undefined;
  return {
    ...(project === undefined ? {} : { project }),
    ...(scopes === undefined ? {} : { scopes }),
    ...(federation === undefined ? {} : { federation }),
  };
}

function parseSearchRequest(body: Record<string, unknown>): {
  query: string;
  topK?: number;
  context?: SearchContext;
} {
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (!query) throw new HttpError(400, 'query must be a non-empty string');

  const project = parseProject(body.project);
  const scopes = parseScopes(body.scopes);
  const federation = parseFederation(body.federation);
  const context = toSearchContext(project, scopes, federation);

  const rawTopK = body.topK;
  if (rawTopK === undefined || rawTopK === null) return { query, ...(context ? { context } : {}) };
  if (
    typeof rawTopK !== 'number' ||
    !Number.isInteger(rawTopK) ||
    rawTopK < 1 ||
    rawTopK > MAX_TOP_K
  ) {
    throw new HttpError(400, `topK must be an integer between 1 and ${MAX_TOP_K}`);
  }
  return { query, topK: rawTopK, ...(context ? { context } : {}) };
}

function parseAnswerMode(raw: unknown): 'fast' | 'deep' | 'auto' | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw === 'fast' || raw === 'deep' || raw === 'auto') return raw;
  throw new HttpError(400, 'mode must be fast, deep, or auto');
}

function parseFeedbackRequest(body: Record<string, unknown>): {  queryId: number | null;
  usedIds: string[];
  negative: boolean;
} {
  const rawQueryId = body.queryId;
  let queryId: number | null = null;
  if (rawQueryId !== undefined && rawQueryId !== null) {
    if (typeof rawQueryId !== 'number' || !Number.isInteger(rawQueryId) || rawQueryId <= 0) {
      throw new HttpError(400, 'queryId must be a positive integer');
    }
    queryId = rawQueryId;
  }
  const rawUsed = body.usedIds;
  let usedIds: string[] = [];
  if (rawUsed !== undefined && rawUsed !== null) {
    if (!Array.isArray(rawUsed) || rawUsed.some((id) => typeof id !== 'string')) {
      throw new HttpError(400, 'usedIds must be an array of strings');
    }
    usedIds = rawUsed as string[];
  }
  const rawNegative = body.negative;
  if (rawNegative !== undefined && rawNegative !== null && typeof rawNegative !== 'boolean') {
    throw new HttpError(400, 'negative must be a boolean');
  }
  return { queryId, usedIds, negative: rawNegative === true };
}

/**
 * `/api/search` 实际使用的网关：
 * - 无 memoryTools（未配置/空数组）→ 裸 gateway，请求级 federation 只进 context 不生效（M0 路径不变）；
 * - 有 memoryTools → 包 `FederatedGateway`，enabled 取 config.federation.enabled，
 *   请求体 `federation` 由 wrapper 在 SearchContext 上覆盖（显式请求值优先于配置）。
 */
function buildSearchGateway(options: HttpServerOptions): GatewayRunner {
  const tools = options.memoryTools;
  if (tools === undefined || tools.length === 0) return options.gateway;
  const resolved = resolveMemoryTools(options.config);
  const defaultProject = options.defaultProject ?? resolveDefaultProject(options.config).project;
  return new FederatedGateway({
    gateway: options.gateway,
    tools,
    enabled: resolved.enabled,
    maxRefs: resolved.maxRefs,
    perToolLimit: resolved.perToolLimit,
    timeoutMs: resolved.timeoutMs,
    ...(defaultProject === undefined ? {} : { defaultProject }),
    warn: (message) => console.error(message),
  });
}

async function handleRequest(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const { gateway, config, index, answer } = options;

  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    if (pathname === '/') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET');
        return;
      }
      const html = await readFile(INDEX_HTML_PATH, 'utf8');
      sendHtml(res, html);
      return;
    }

    if (pathname === '/health') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET');
        return;
      }
      sendJson(res, 200, {
        status: 'ok',
        project: config.openviking.project,
        kbUri: config.openviking.kbUri,
        serverTime: new Date().toISOString(),
      });
      return;
    }

    if (pathname === '/api/config') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET');
        return;
      }
      const payload: Record<string, unknown> = {
        openviking: {
          baseUrl: config.openviking.baseUrl,
          kbUri: config.openviking.kbUri,
          project: config.openviking.project,
        },
        gateway: {
          topK: config.gateway.topK,
        },
      };
      // 只有显式多 source 配置才返回脱敏来源；旧单 KB/单 source JSON 逐字不变。
      if (Array.isArray(config.sources) && config.sources.length > 1) {
        payload.sources = config.sources.map((source) => ({
          id: source.id,
          project: source.project,
          scope: source.scope,
          kbUri: source.kbUri,
        }));
      }
      sendJson(res, 200, payload);
      return;
    }

    if (pathname === '/api/section') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET');
        return;
      }
      if (!index) throw new HttpError(503, 'index is not built; section lookup unavailable');
      const uri = url.searchParams.get('uri') ?? '';
      const heading = url.searchParams.get('heading') ?? '';
      if (!uri || !heading) throw new HttpError(400, 'uri and heading are required');
      const section = index.getSections(uri)?.find((item) => item.heading === heading);
      if (!section) throw new HttpError(404, 'section not found');
      sendJson(res, 200, section);
      return;
    }

    if (pathname === '/api/index/status') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET');
        return;
      }
      if (!index) {
        sendJson(res, 200, { built: false, documents: 0, sections: 0 });
        return;
      }
      const payload: Record<string, unknown> = { built: true, ...index.counts() };
      // 实际多 source 才追加 sources；单 source 保持旧 JSON 逐字不变（不按“能力是否存在”判断）。
      const bySource = index.countsBySource?.();
      if (bySource && bySource.length > 1) {
        payload.sources = bySource.map((item) => ({
          id: item.sourceId,
          documents: item.documents,
          sections: item.sections,
        }));
      }
      sendJson(res, 200, payload);
      return;
    }

    if (pathname === '/api/search') {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, 'POST');
        return;
      }
      const body = await readJsonObject(req);
      const { query, topK, context } = parseSearchRequest(body);
      const response = await gateway.search(query, topK, context);
      if (index) {
        try {
          response.queryId = index.logRetrieval(
            query,
            JSON.stringify(response.results),
            response.latencyMs,
            response.degraded,
            // 日志记请求上下文，不用命中自身归属（global 命中的 project 不是调用方 project）。
            context,
          );
        } catch (err) {
          console.error('[synaptex] retrieval log failed:', err);
        }
      }
      sendJson(res, 200, response);
      return;
    }

    if (pathname === '/api/answer') {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, 'POST');
        return;
      }
      if (!answer) throw new HttpError(503, 'LLM answer is not configured');
      const body = await readJsonObject(req);
      const { query, topK, context } = parseSearchRequest(body);
      const mode = parseAnswerMode(body.mode);
      const result = await answer.answer(query, topK, mode, context);
      if (index) {
        try {
          index.logRetrieval(
            query,
            JSON.stringify(result.results),
            result.latencyMs,
            result.degraded,
            context,
          );
        } catch (err) {
          console.error('[synaptex] answer log failed:', err);
        }
      }
      sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/feedback') {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, 'POST');
        return;
      }
      if (!index) throw new HttpError(503, 'index is not built; feedback unavailable');
      const body = await readJsonObject(req);
      const { queryId, usedIds, negative } = parseFeedbackRequest(body);
      index.logFeedback(queryId, usedIds, negative);
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: 'not found', path: pathname });
  } catch (err) {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: err.message });
      return;
    }
    console.error('[synaptex] request failed:', err);
    sendJson(res, 500, { error: 'internal server error' });
  }
}

/** 本地检索 HTTP 服务；监听地址/端口由调用方（CLI）负责。 */
export function createHttpServer(options: HttpServerOptions): Server {
  // 只有配置了记忆工具才安装 wrapper：关闭态/无工具时 gateway 引用不变、响应零额外键。
  const routed: HttpServerOptions = { ...options, gateway: buildSearchGateway(options) };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(routed, req, res);
  });
  const memoryTools = options.memoryTools;
  if (memoryTools !== undefined && memoryTools.length > 0) {
    // server 关闭即关闭记忆工具（MCP Client/子进程不泄漏）；幂等，CLI 退出路径也会再关一次。
    server.once('close', () => {
      void closeMemoryTools(memoryTools);
    });
  }
  return server;
}
