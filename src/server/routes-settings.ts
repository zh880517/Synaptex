/**
 * 设置 / 索引 API 路由（T5 §2.2 R1-R7）。
 *
 * 契约要点：
 * - 方法不匹配 → 405 + `allow`（对象体，`sendApiMethodNotAllowed`）；
 * - 写接口先过 `guardWriteRequest`（Content-Type / X-Synaptex-Request / Origin），不过 403 且**不读 body**；
 * - 依赖未装配 → 503 `EUNAVAILABLE`；
 * - 请求体上限 256KB、空体视为 `{}`；字段语义（必填/档位/互斥/DPAPI）**全部交门面**，本层不复制规则；
 * - 本文件内部消化所有异常（`sendApiErrorFrom`），绝不把异常抛回 router（否则会落进旧字符串错误体）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SettingsError } from '../settings/errors.js';
import type { LlmSettingsSaveInput } from '../settings/llm.js';
import type { SourcesSaveInput, SourcesTestInput } from '../settings/sources.js';
import {
  CONSOLE_UNAVAILABLE_MESSAGE,
  sendApiError,
  sendApiErrorFrom,
  sendApiMethodNotAllowed,
} from './api-errors.js';
import type { ApiErrorField } from './api-errors.js';
import { guardWriteRequest } from './csrf.js';
import { readOptionalJsonObject } from './request.js';
import { sendJson } from './respond.js';
import type { HttpServerOptions } from './types.js';

/** `PUT /api/settings/llm` 的未知顶层字段白名单（Q5）。 */
const LLM_SAVE_KEYS: ReadonlySet<string> = new Set([
  'baseUrl',
  'api',
  'model',
  'reasoningEffort',
  'apiKeyEnv',
  'apiKey',
  'clearKey',
  'answer',
  'expectedDigest',
]);

/** `answer` 子键白名单（其余答案参数本期无写路由）。 */
const ANSWER_KEYS: ReadonlySet<string> = new Set(['mode', 'candidateTopK', 'timeoutMs', 'citationCheck']);

/**
 * `POST /api/settings/llm/test` 的未知顶层字段白名单（D5 / Q5 同口径）；
 * 注意**不包含** `api`/`answer`/`clearKey`/`expectedDigest` —— 这些键只属于保存路径。
 */
const LLM_TEST_KEYS: ReadonlySet<string> = new Set([
  'baseUrl',
  'model',
  'apiKeyEnv',
  'reasoningEffort',
  'apiKey',
]);

/** `POST /api/index/rebuild` 的未知键白名单。 */
const REBUILD_KEYS: ReadonlySet<string> = new Set(['sourceId']);

const SETTINGS_PATHS: ReadonlySet<string> = new Set([
  '/api/settings/llm',
  '/api/settings/llm/test',
  '/api/settings/sources',
  '/api/settings/sources/test',
  '/api/index/rebuild',
]);

function methodOf(req: IncomingMessage): string {
  return (req.method ?? 'GET').toUpperCase();
}

function isReadMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

/** 依赖未装配：写 503 并返回 true（调用方立即 return）。 */
function unavailable(res: ServerResponse): true {
  sendApiError(res, 503, 'EUNAVAILABLE', CONSOLE_UNAVAILABLE_MESSAGE);
  return true;
}

function invalidBody(message: string, fields: readonly ApiErrorField[]): SettingsError {
  return new SettingsError(message, { code: 'EINVALID', fields });
}

/** R2 的路由层校验：对象（已由 reader 保证）/ 未知顶层键 / `answer` 形状与子键。 */
function parseLlmSaveBody(raw: Record<string, unknown>): LlmSettingsSaveInput {
  const fields: ApiErrorField[] = [];
  for (const key of Object.keys(raw)) {
    if (!LLM_SAVE_KEYS.has(key)) fields.push({ path: key, message: `未知字段：${key}` });
  }
  const answer = raw.answer;
  if (answer !== undefined) {
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
      fields.push({ path: 'answer', message: 'answer 需为对象' });
    } else {
      for (const key of Object.keys(answer)) {
        if (!ANSWER_KEYS.has(key)) fields.push({ path: `answer.${key}`, message: `未知字段：answer.${key}` });
      }
    }
  }
  if (fields.length > 0) throw invalidBody('配置保存失败：请求体校验未通过。', fields);
  return raw as unknown as LlmSettingsSaveInput;
}

/** R3 的路由层校验：只允许 5 个键；`apiKey` 空串语义仍交门面（`EINVALID`）。 */
function parseLlmTestBody(raw: Record<string, unknown>): Partial<LlmSettingsSaveInput> {
  const fields: ApiErrorField[] = [];
  for (const key of Object.keys(raw)) {
    if (!LLM_TEST_KEYS.has(key)) fields.push({ path: key, message: `未知字段：${key}` });
  }
  if (fields.length > 0) throw invalidBody('测试连接失败：请求体校验未通过。', fields);
  return raw as unknown as Partial<LlmSettingsSaveInput>;
}

/** R7 的路由层校验：`{sourceId?}`；未知键 / 非空字符串以外的 sourceId → 400。 */
function parseRebuildOptions(raw: Record<string, unknown>): { sourceId?: string } {
  const fields: ApiErrorField[] = [];
  for (const key of Object.keys(raw)) {
    if (!REBUILD_KEYS.has(key)) fields.push({ path: key, message: `未知字段：${key}` });
  }
  const rawId = raw.sourceId;
  let sourceId: string | undefined;
  if (rawId !== undefined && rawId !== null) {
    if (typeof rawId !== 'string' || rawId.trim() === '') {
      fields.push({ path: 'sourceId', message: 'sourceId 需为非空字符串' });
    } else {
      sourceId = rawId.trim();
    }
  }
  if (fields.length > 0) throw invalidBody('索引重建失败：请求体校验未通过。', fields);
  return { sourceId };
}

/** R1/R2：`GET|HEAD /api/settings/llm`、`PUT /api/settings/llm`。 */
async function handleLlm(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<true> {
  const method = methodOf(req);
  if (isReadMethod(method)) {
    const deps = options.console;
    if (deps === undefined) return unavailable(res);
    sendJson(res, 200, deps.llm.view());
    return true;
  }
  if (method !== 'PUT') {
    sendApiMethodNotAllowed(res, 'GET, PUT');
    return true;
  }
  if (guardWriteRequest(req, res)) return true;
  const deps = options.console;
  if (deps === undefined) return unavailable(res);
  const body = await readOptionalJsonObject(req);
  const input = parseLlmSaveBody(body);
  sendJson(res, 200, await deps.llm.save(input));
  return true;
}

/** R3：`POST /api/settings/llm/test`（`{}` 合法；连接失败也是 200 + `ok:false`）。 */
async function handleLlmTest(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<true> {
  if (methodOf(req) !== 'POST') {
    sendApiMethodNotAllowed(res, 'POST');
    return true;
  }
  if (guardWriteRequest(req, res)) return true;
  const deps = options.console;
  if (deps === undefined) return unavailable(res);
  const body = await readOptionalJsonObject(req);
  sendJson(res, 200, await deps.llm.test(parseLlmTestBody(body)));
  return true;
}

/** R4/R5：`GET|HEAD /api/settings/sources`、`PUT /api/settings/sources`（整段语义）。 */
async function handleSources(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<true> {
  const method = methodOf(req);
  if (isReadMethod(method)) {
    const deps = options.console;
    if (deps === undefined) return unavailable(res);
    sendJson(res, 200, deps.sources.view());
    return true;
  }
  if (method !== 'PUT') {
    sendApiMethodNotAllowed(res, 'GET, PUT');
    return true;
  }
  if (guardWriteRequest(req, res)) return true;
  const deps = options.console;
  if (deps === undefined) return unavailable(res);
  // R5：未知字段/枚举/expectedDigest 校验已由 `sources.save()` 提供，路由只保证是对象。
  const body = await readOptionalJsonObject(req);
  sendJson(res, 200, await deps.sources.save(body as unknown as SourcesSaveInput));
  return true;
}

/** R6：`POST /api/settings/sources/test`（连不上也是 200 + `ok:false`）。 */
async function handleSourcesTest(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<true> {
  if (methodOf(req) !== 'POST') {
    sendApiMethodNotAllowed(res, 'POST');
    return true;
  }
  if (guardWriteRequest(req, res)) return true;
  const deps = options.console;
  if (deps === undefined) return unavailable(res);
  const body = await readOptionalJsonObject(req);
  sendJson(res, 200, await deps.sources.test(body as unknown as SourcesTestInput));
  return true;
}

/**
 * R7：`POST /api/index/rebuild`。
 * 同步执行（Phase 1 接受）；per-source 失败仍 200 + `ok:false`；并发 → 409 EBUSY；开库/写库失败 → 500 EINDEX。
 */
async function handleRebuild(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<true> {
  if (methodOf(req) !== 'POST') {
    sendApiMethodNotAllowed(res, 'POST');
    return true;
  }
  if (guardWriteRequest(req, res)) return true;
  const deps = options.console;
  if (deps === undefined) return unavailable(res);
  const body = await readOptionalJsonObject(req);
  sendJson(res, 200, await deps.sources.rebuild(parseRebuildOptions(body)));
  return true;
}

/**
 * 7 条 settings/index 路由。返回 true = 已写响应；false = 不归我管（调用方继续走下一条）。
 */
export async function handleSettingsApi(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  const pathname = url.pathname;
  if (!SETTINGS_PATHS.has(pathname)) return false;
  try {
    switch (pathname) {
      case '/api/settings/llm':
        return await handleLlm(options, req, res);
      case '/api/settings/llm/test':
        return await handleLlmTest(options, req, res);
      case '/api/settings/sources':
        return await handleSources(options, req, res);
      case '/api/settings/sources/test':
        return await handleSourcesTest(options, req, res);
      default:
        return await handleRebuild(options, req, res);
    }
  } catch (err) {
    sendApiErrorFrom(res, err);
    return true;
  }
}
