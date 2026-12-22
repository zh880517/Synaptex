/**
 * 请求体读取 + 全部入参校验（HTTP 层唯一的输入解析点）。
 *
 * 所有非法输入抛 `HttpError(400/413)`，由 `handleRequest` 兜底转 JSON 错误响应；
 * 校验规则与拆分前逐字一致（既有 http 测试锁定状态码与文案）。
 */
import type { IncomingMessage } from 'node:http';
import type { SearchContext, SourceScope } from '../types.js';
import { HttpError } from './errors.js';

/** 请求体上限：64KB，超出返回 413。 */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * 控制台写接口的请求体上限：256KB（t5-plan §2.5 / spec §6.1）。
 * 既有 64KB 语义逐字不动：本常量只给 `readOptionalJsonObject` 用。
 */
export const MAX_CONSOLE_BODY_BYTES = 256 * 1024;

export const MAX_TOP_K = 50;
/** 检索可见范围枚举；HTTP 与 Gateway 共用同一字面量集合。 */
export const SOURCE_SCOPES: readonly SourceScope[] = ['project', 'global'];

/** 读取请求体，超过 maxBytes 立即以 413 拒绝（不再继续累积）。 */
export function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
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

/**
 * JSON 对象体解析的唯一实现；两个导出函数只在「空体是否合法」上分叉。
 * 空体且不允许 → 400 `request body must be a JSON object`（旧语义逐字保留）。
 */
function parseJsonObject(raw: Buffer, options: { allowEmpty: boolean }): Record<string, unknown> {
  const text = raw.toString('utf8').trim();
  if (!text) {
    if (options.allowEmpty) return {};
    throw new HttpError(400, 'request body must be a JSON object');
  }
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

/** 解析 JSON 对象请求体；空体 / 非法 JSON / 非对象均 400（既有 3 个 POST 用，语义逐字不动）。 */
export async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readRequestBody(req, MAX_BODY_BYTES);
  return parseJsonObject(raw, { allowEmpty: false });
}

/**
 * 控制台写接口用：读 JSON 对象体，**空体视为 `{}`**（`POST /api/shutdown` 允许空体）。
 * 上限缺省 256KB；非法 JSON / 非对象 400；超限 413（复用 `readRequestBody` 的同一语义）。
 */
export async function readOptionalJsonObject(
  req: IncomingMessage,
  maxBytes: number = MAX_CONSOLE_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const raw = await readRequestBody(req, maxBytes);
  return parseJsonObject(raw, { allowEmpty: true });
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
export function parseScopes(raw: unknown): SourceScope[] | undefined {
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

/**
 * 解析 /api/stats 的可选时间窗口：
 * - 缺省 → undefined（全量）；
 * - 纯数字字符串 → Unix 毫秒（含边界 created_at >= sinceMs）；
 * - ISO 8601 时间戳（`yyyy-...` 开头）→ Date.parse 后转 Unix 毫秒；
 * - 其余（负号、小数、无法解析、空串）→ 400，避免把坏参数静默当全量。
 */
export function parseSinceMs(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const text = raw.trim();
  if (/^\d+$/.test(text)) {
    const value = Number(text);
    if (Number.isSafeInteger(value)) return value;
    throw new HttpError(400, 'since must be a non-negative integer (Unix ms) or an ISO 8601 timestamp');
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const value = Date.parse(text);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  throw new HttpError(400, 'since must be a non-negative integer (Unix ms) or an ISO 8601 timestamp');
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

export function parseSearchRequest(body: Record<string, unknown>): {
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

export function parseAnswerMode(raw: unknown): 'fast' | 'deep' | 'auto' | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw === 'fast' || raw === 'deep' || raw === 'auto') return raw;
  throw new HttpError(400, 'mode must be fast, deep, or auto');
}

export function parseFeedbackRequest(body: Record<string, unknown>): {
  queryId: number | null;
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
