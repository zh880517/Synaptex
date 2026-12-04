import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AnswerRunner, AppConfig, GatewayRunner, KbSection } from './types.js';

/** 请求体上限：64KB，超出返回 413。 */
const MAX_BODY_BYTES = 64 * 1024;

/** 编译后位于 dist/src/http.js，向上两级即仓库根 web/ 目录。 */
const INDEX_HTML_PATH = new URL('../../web/index.html', import.meta.url);

const MAX_TOP_K = 50;

/** HTTP 层可选接的本地索引：状态、检索日志与反馈。 */
export interface HttpIndex {
  counts(): { documents: number; sections: number };
  logRetrieval(query: string, resultsJson: string, latencyMs: number, degraded: boolean): number;
  logFeedback(queryId: number | null, usedIds: readonly string[], negative: boolean): void;
  getSections(uri: string): KbSection[] | null;
}

export interface HttpServerOptions {
  gateway: GatewayRunner;
  config: AppConfig;
  index?: HttpIndex;
  answer?: AnswerRunner;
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

function parseSearchRequest(body: Record<string, unknown>): { query: string; topK?: number } {
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (!query) throw new HttpError(400, 'query must be a non-empty string');

  const rawTopK = body.topK;
  if (rawTopK === undefined || rawTopK === null) return { query };
  if (
    typeof rawTopK !== 'number' ||
    !Number.isInteger(rawTopK) ||
    rawTopK < 1 ||
    rawTopK > MAX_TOP_K
  ) {
    throw new HttpError(400, `topK must be an integer between 1 and ${MAX_TOP_K}`);
  }
  return { query, topK: rawTopK };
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
      sendJson(res, 200, {
        openviking: {
          baseUrl: config.openviking.baseUrl,
          kbUri: config.openviking.kbUri,
          project: config.openviking.project,
        },
        gateway: {
          topK: config.gateway.topK,
        },
      });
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
      sendJson(res, 200, index
        ? { built: true, ...index.counts() }
        : { built: false, documents: 0, sections: 0 });
      return;
    }

    if (pathname === '/api/search') {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, 'POST');
        return;
      }
      const body = await readJsonObject(req);
      const { query, topK } = parseSearchRequest(body);
      const response = await gateway.search(query, topK);
      if (index) {
        try {
          response.queryId = index.logRetrieval(
            query,
            JSON.stringify(response.results),
            response.latencyMs,
            response.degraded,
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
      const { query, topK } = parseSearchRequest(body);
      const mode = parseAnswerMode(body.mode);
      const result = await answer.answer(query, topK, mode);
      if (index) {
        try {
          index.logRetrieval(query, JSON.stringify(result.results), result.latencyMs, result.degraded);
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
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(options, req, res);
  });
}
