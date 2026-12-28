/**
 * 设置 / 索引 API 路由（T5 §2.2 R1-R7；P2-R8/R9 追加记忆查询开关）。
 *
 * 契约要点：
 * - 方法不匹配 → 405 + `allow`（对象体，`sendApiMethodNotAllowed`）；
 * - 写接口先过 `guardWriteRequest`（Content-Type / X-Synaptex-Request / Origin），不过 403 且**不读 body**；
 * - 依赖未装配 → 503 `EUNAVAILABLE`；
 * - 请求体上限 256KB、空体视为 `{}`；字段语义（必填/档位/互斥/DPAPI）**全部交门面**，本层不复制规则
 *   （唯一例外：P2 的记忆查询路由额外做未知键/枚举拒绝，因为它是新契约且不接受四键原值）；
 * - 本文件内部消化所有异常（`sendApiErrorFrom`），绝不把异常抛回 router（否则会落进旧字符串错误体）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SettingsError } from '../settings/errors.js';
import type { LlmSettingsSaveInput } from '../settings/llm.js';
import { clampHistoryLimit } from '../settings/rebuild-monitor.js';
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
import { sendBytes, sendJson } from './respond.js';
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
const ANSWER_KEYS: ReadonlySet<string> = new Set(['useDsh', 'mode', 'candidateTopK', 'timeoutMs', 'citationCheck']);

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

/** `POST /api/settings/openviking-memory` 的未知键白名单（只接受开关语义，不接受四键原值）。 */
const MEMORY_APPLY_KEYS: ReadonlySet<string> = new Set(['queryAccess', 'expectedDigest']);

/**
 * `POST /api/settings/openviking-memory/restore` 的未知键白名单。
 * `name` 是 p2-plan §6.3 的契约字段；`backup` 作为同义别名接受（Lead 派单口径），
 * 二者同时出现或都缺失 → 400（不做"猜一个"的隐式行为）。
 */
const MEMORY_RESTORE_KEYS: ReadonlySet<string> = new Set(['name', 'backup', 'expectedDigest']);

/** 开关枚举（与门面 `QUERY_ACCESS_VALUES` 同源语义；本层只做形状/枚举拒绝）。 */
const MEMORY_QUERY_VALUES: ReadonlySet<string> = new Set(['on', 'off']);

const SETTINGS_PATHS: ReadonlySet<string> = new Set([
  '/api/settings/embedding',
  '/api/settings/embedding/test',
  '/api/settings/llm',
  '/api/settings/llm/test',
  '/api/settings/sources',
  '/api/settings/sources/test',
  '/api/settings/workspaces',
  '/api/settings/openviking-memory',
  '/api/settings/openviking-memory/restore',
  '/api/settings/export',
  '/api/settings/backups',
  '/api/settings/backups/download',
  '/api/index/rebuild',
  '/api/index/rebuild/status',
  '/api/index/rebuild/history',
]);

/** `PUT /api/settings/workspaces` 的未知顶层字段白名单。 */
const WORKSPACES_SAVE_KEYS: ReadonlySet<string> = new Set(['workspaces', 'expectedDigest']);
const WORKSPACE_ENTRY_KEYS: ReadonlySet<string> = new Set(['path', 'group']);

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

/**
 * `PUT /api/settings/workspaces` 的路由层形状校验：只允许 `workspaces` 与 `expectedDigest`；
 * `expectedDigest` 必填（16 位小写 hex）；条目只允许 `{path, group}` 字符串字段。
 * 路径/组语义（空、相对、重复、组不存在）由门面 `save()` 给字段级错误。
 */
function parseWorkspacesSaveBody(raw: Record<string, unknown>): {
  workspaces: unknown;
  expectedDigest: string;
} {
  const fields: ApiErrorField[] = [];
  for (const key of Object.keys(raw)) {
    if (!WORKSPACES_SAVE_KEYS.has(key)) fields.push({ path: key, message: `未知字段：${key}` });
  }
  const rawDigest = raw.expectedDigest;
  if (typeof rawDigest !== 'string' || !/^[0-9a-f]{16}$/.test(rawDigest)) {
    fields.push({ path: 'expectedDigest', message: 'expectedDigest 必填且需为 16 位小写十六进制' });
  }
  const rawWorkspaces = raw.workspaces;
  if (!Array.isArray(rawWorkspaces)) {
    fields.push({ path: 'workspaces', message: 'workspaces 需为数组' });
  } else {
    for (let index = 0; index < rawWorkspaces.length; index += 1) {
      const entry: unknown = rawWorkspaces[index];
      const label = `workspaces[${index}]`;
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        fields.push({ path: label, message: `${label} 需为对象（path/group）` });
        continue;
      }
      const record = entry as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        if (!WORKSPACE_ENTRY_KEYS.has(key)) fields.push({ path: `${label}.${key}`, message: `未知字段：${label}.${key}` });
      }
      if (typeof record.path !== 'string') fields.push({ path: `${label}.path`, message: 'path 需为字符串' });
      if (typeof record.group !== 'string') fields.push({ path: `${label}.group`, message: 'group 需为字符串' });
    }
  }
  if (fields.length > 0) throw invalidBody('工作区映射保存失败：请求体校验未通过。', fields);
  return { workspaces: rawWorkspaces, expectedDigest: rawDigest as string };
}

/** 工作区映射：`GET|HEAD /api/settings/workspaces`、`PUT /api/settings/workspaces`。 */
async function handleWorkspaces(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<true> {
  const method = methodOf(req);
  const deps = options.console;
  if (isReadMethod(method)) {
    if (deps === undefined || deps.workspaces === undefined) return unavailable(res);
    sendJson(res, 200, deps.workspaces.view());
    return true;
  }
  if (method !== 'PUT') {
    sendApiMethodNotAllowed(res, 'GET, PUT');
    return true;
  }
  if (guardWriteRequest(req, res)) return true;
  if (deps === undefined || deps.workspaces === undefined) return unavailable(res);
  const body = await readOptionalJsonObject(req);
  const input = parseWorkspacesSaveBody(body);
  sendJson(res, 200, await deps.workspaces.save(input));
  return true;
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

/** P2-R8 的路由层校验：`{queryAccess:'on'|'off', expectedDigest?}`；未知键/枚举错 → 400。 */
function parseMemoryApplyBody(raw: Record<string, unknown>): {
  queryAccess: 'on' | 'off';
  expectedDigest?: string;
} {
  const fields: ApiErrorField[] = [];
  for (const key of Object.keys(raw)) {
    if (!MEMORY_APPLY_KEYS.has(key)) fields.push({ path: key, message: `未知字段：${key}` });
  }
  const rawAccess = raw.queryAccess;
  let queryAccess: 'on' | 'off' | undefined;
  if (typeof rawAccess !== 'string' || !MEMORY_QUERY_VALUES.has(rawAccess)) {
    fields.push({ path: 'queryAccess', message: 'queryAccess 需为 on/off' });
  } else {
    queryAccess = rawAccess as 'on' | 'off';
  }
  const rawDigest = raw.expectedDigest;
  const digest = checkDigestField(rawDigest, fields);
  if (fields.length > 0) throw invalidBody('记忆查询设置保存失败：请求体校验未通过。', fields);
  return {
    queryAccess: queryAccess as 'on' | 'off',
    ...(digest === undefined ? {} : { expectedDigest: digest }),
  };
}

/** P2-R9 的路由层校验：`{name | backup, expectedDigest?}`；两者互斥、必须恰有一个。 */
function parseMemoryRestoreBody(raw: Record<string, unknown>): { name: string; expectedDigest?: string } {
  const fields: ApiErrorField[] = [];
  for (const key of Object.keys(raw)) {
    if (!MEMORY_RESTORE_KEYS.has(key)) fields.push({ path: key, message: `未知字段：${key}` });
  }
  const rawName = raw.name;
  const rawBackup = raw.backup;
  if (rawName !== undefined && rawBackup !== undefined) {
    fields.push({ path: 'name', message: 'name 与 backup 不能同时提供（二者同义）' });
  }
  const chosen = rawName !== undefined ? rawName : rawBackup;
  const fieldPath = rawName !== undefined ? 'name' : 'backup';
  let name: string | undefined;
  if (typeof chosen !== 'string' || chosen.trim() === '') {
    fields.push({ path: fieldPath, message: '需提供非空备份文件名（name 或 backup）' });
  } else {
    name = chosen.trim();
  }
  const digest = checkDigestField(raw.expectedDigest, fields);
  if (fields.length > 0) throw invalidBody('记忆查询设置恢复失败：请求体校验未通过。', fields);
  return { name: name as string, ...(digest === undefined ? {} : { expectedDigest: digest }) };
}

/** 共同的 `expectedDigest` 形状校验（缺省/`null` 视为未提供）。 */
function checkDigestField(raw: unknown, fields: ApiErrorField[]): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || !/^[0-9a-f]{16}$/.test(raw)) {
    fields.push({ path: 'expectedDigest', message: 'expectedDigest 需为 16 位小写十六进制' });
    return undefined;
  }
  return raw;
}

/**
 * P2-R8：`GET|HEAD /api/settings/openviking-memory`（只读视图）+ `POST`（切换开关）。
 *
 * - GET **永不 500**：门面 `view()` 把缺失/不可读/坏 JSON 都映射成 `available:false` + `reason`；
 *   本层只兜「依赖未装配」→ 503。
 * - POST 走 T5 的 CSRF 三条件（不通过 403 且不读 body）；路由层只拒形状/未知键/枚举，
 *   事务语义（digest 锁、白名单、备份、回滚）全部门面内。
 */
async function handleMemory(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<true> {
  const method = methodOf(req);
  const deps = options.console;
  if (isReadMethod(method)) {
    if (deps === undefined || deps.openvikingMemory === undefined) return unavailable(res);
    sendJson(res, 200, deps.openvikingMemory.view());
    return true;
  }
  if (method !== 'POST') {
    sendApiMethodNotAllowed(res, 'GET, POST');
    return true;
  }
  if (guardWriteRequest(req, res)) return true;
  if (deps === undefined || deps.openvikingMemory === undefined) return unavailable(res);
  const body = await readOptionalJsonObject(req);
  const input = parseMemoryApplyBody(body);
  sendJson(res, 200, await deps.openvikingMemory.apply(input));
  return true;
}

/** R9：`POST /api/settings/openviking-memory/restore`（整文件回到某个备份）。 */
async function handleMemoryRestore(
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
  if (deps === undefined || deps.openvikingMemory === undefined) return unavailable(res);
  const body = await readOptionalJsonObject(req);
  const input = parseMemoryRestoreBody(body);
  sendJson(res, 200, await deps.openvikingMemory.restore(input));
  return true;
}

/**
 * P3-R10/R11：两条**只读**重建可观测路由（无需 CSRF，与 `/api/settings/overview` 同口径）。
 *
 * - `GET/HEAD /api/index/rebuild/status` → 200 `RebuildStatusView`（正常为纯内存快照；依赖实现若抛错，
 *   由 `sendApiErrorFrom` 映射 500 `EINTERNAL` 固定文案，见 A14 —— 不是"永不 500"）；
 * - `GET/HEAD /api/index/rebuild/history?limit=` → 200 `RebuildHistoryView`（`limit` 钳位到 1..50，缺省 20；
 *   钳位不报错）；历史文件坏/不可读只体现为 `warnings`，仍是 200。
 *
 * 依赖未装配（`console` 或 `rebuildMonitor` 缺省）→ 503 `EUNAVAILABLE`；方法不符 → 405 + `allow: GET`。
 */
async function handleRebuildStatus(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<true> {
  if (!isReadMethod(methodOf(req))) {
    sendApiMethodNotAllowed(res, 'GET');
    return true;
  }
  const monitor = options.console?.rebuildMonitor;
  if (monitor === undefined) return unavailable(res);
  sendJson(res, 200, monitor.status());
  return true;
}

async function handleRebuildHistory(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<true> {
  if (!isReadMethod(methodOf(req))) {
    sendApiMethodNotAllowed(res, 'GET');
    return true;
  }
  const monitor = options.console?.rebuildMonitor;
  if (monitor === undefined) return unavailable(res);
  // 路由层先钳位（`clampHistoryLimit` 是门面的同一实现），门面再兜一次（防御）。
  const raw = url.searchParams.get('limit');
  sendJson(res, 200, monitor.history({ limit: raw === null ? undefined : clampHistoryLimit(raw) }));
  return true;
}

/**
 * P4-B：`GET/HEAD /api/settings/export?what=config` —— **脱敏配置导出**（附件、只读、不落盘）。
 *
 * - `what` 缺省或 `config` → 200（`content-disposition: attachment; filename="config.json"` +
 *   `x-content-type-options: nosniff` + `cache-control: no-store`）；其它值 → 400 `EINVALID` + `fields[path=what]`；
 * - `console` 未装配 / `logs` 缺省 / `settings.snapshot()` 无 `raw`（老假 deps）/ `exists:false` / JSON 语法错 → 503 `EUNAVAILABLE`；
 * - 导出文本 >1MiB → 400 `EINVALID`（固定文案，不带路径）；
 * - 不需要 CSRF：GET/HEAD 在写守卫之前直接返回（与 `/api/index/rebuild/*` 同口径）。
 */
async function handleExport(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<true> {
  if (!isReadMethod(methodOf(req))) {
    sendApiMethodNotAllowed(res, 'GET');
    return true;
  }
  const deps = options.console;
  if (deps === undefined || deps.logs === undefined) return unavailable(res);
  // F3：重复 `what` 一律 400（不允许「第一个是 config 就放行」的 order-dependent 行为）。
  const values = url.searchParams.getAll('what');
  if (values.length > 1 || (values.length === 1 && values[0] !== 'config')) {
    sendApiError(res, 400, 'EINVALID', '导出失败：what 只能是 config（且不能重复）。', [
      { path: 'what', message: 'what 只能是 config，且不能重复' },
    ]);
    return true;
  }
  const snapshot = deps.settings.snapshot('disk');
  const view = deps.logs.exportConfig({
    exists: snapshot.exists,
    invalid: snapshot.invalid,
    ...(snapshot.raw === undefined ? {} : { raw: snapshot.raw }),
  });
  sendBytes(res, Buffer.from(view.text, 'utf8'), {
    contentType: 'application/json; charset=utf-8',
    headers: {
      'content-disposition': `attachment; filename="${view.name}"`,
      'x-content-type-options': 'nosniff',
    },
  });
  return true;
}

/**
 * P4-C：`GET/HEAD /api/settings/backups` —— 备份**裸数组**（`[{name,createdAt,size}]`，倒序、≤200）。
 *
 * - 空列表 → `[]`（200，不是 404/204）；**不含** `path`、也**不含**任何备份内容；
 * - `settings.listBackups` 或 `logs` 缺省 → 503 `EUNAVAILABLE`；非 GET/HEAD → 405 + `allow: GET`。
 */
async function handleBackups(options: HttpServerOptions, req: IncomingMessage, res: ServerResponse): Promise<true> {
  if (!isReadMethod(methodOf(req))) {
    sendApiMethodNotAllowed(res, 'GET');
    return true;
  }
  const deps = options.console;
  if (deps === undefined || deps.logs === undefined || deps.settings.listBackups === undefined) {
    return unavailable(res);
  }
  sendJson(res, 200, deps.logs.backups(deps.settings.listBackups()));
  return true;
}

/**
 * P4-C：`GET/HEAD /api/settings/backups/download?name=…` —— **字节保真**的单个备份下载。
 *
 * - `name` 缺省/穿越/不在名单/非普通文件/过大 → 400 `EINVALID` + `fields[path=name]`；
 * - 读失败 / `listBackups` 或 `logs` 缺省 → 503 `EUNAVAILABLE`；
 * - 200 头与导出同口径（`attachment; filename="<name>"` + `nosniff` + `no-store`），body 是磁盘**原样字节**；
 * - 不写 dataDir、不删备份、不创建目录。
 */
async function handleBackupDownload(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<true> {
  if (!isReadMethod(methodOf(req))) {
    sendApiMethodNotAllowed(res, 'GET');
    return true;
  }
  const deps = options.console;
  if (deps === undefined || deps.logs === undefined || deps.settings.listBackups === undefined) {
    return unavailable(res);
  }
  const view = deps.logs.backupFile({
    name: url.searchParams.get('name'),
    list: deps.settings.listBackups(),
  });
  sendBytes(res, view.bytes, {
    contentType: 'application/json; charset=utf-8',
    headers: {
      'content-disposition': `attachment; filename="${view.name}"`,
      'x-content-type-options': 'nosniff',
    },
  });
  return true;
}

/**
 * 8 条 settings/index 路由 + 2 条记忆查询 + 2 条重建只读路由 + 3 条 P4-B/C 只读路由（共 15 条）。
 * 返回 true = 已写响应；false = 不归我管（调用方继续走下一条）。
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
      case '/api/settings/embedding':
      case '/api/settings/embedding/test': {
        const test = pathname.endsWith('/test');
        const method = methodOf(req);
        const embedding = options.console?.embedding;
        if (!test && isReadMethod(method)) {
          if (!embedding) return unavailable(res);
          sendJson(res, 200, embedding.view());
          return true;
        }
        if (method !== (test ? 'POST' : 'PUT')) {
          sendApiMethodNotAllowed(res, test ? 'POST' : 'GET, PUT');
          return true;
        }
        if (guardWriteRequest(req, res)) return true;
        if (!embedding) return unavailable(res);
        const body = await readOptionalJsonObject(req);
        sendJson(res, 200, test ? await embedding.test(body) : await embedding.save(body));
        return true;
      }
      case '/api/settings/llm':
        return await handleLlm(options, req, res);
      case '/api/settings/llm/test':
        return await handleLlmTest(options, req, res);
      case '/api/settings/sources':
        return await handleSources(options, req, res);
      case '/api/settings/sources/test':
        return await handleSourcesTest(options, req, res);
      case '/api/settings/workspaces':
        return await handleWorkspaces(options, req, res);
      case '/api/settings/openviking-memory':
        return await handleMemory(options, req, res);
      case '/api/settings/openviking-memory/restore':
        return await handleMemoryRestore(options, req, res);
      case '/api/settings/export':
        return await handleExport(options, req, res, url);
      case '/api/settings/backups':
        return await handleBackups(options, req, res);
      case '/api/settings/backups/download':
        return await handleBackupDownload(options, req, res, url);
      case '/api/index/rebuild/status':
        return await handleRebuildStatus(options, req, res);
      case '/api/index/rebuild/history':
        return await handleRebuildHistory(options, req, res, url);
      default:
        return await handleRebuild(options, req, res);
    }
  } catch (err) {
    sendApiErrorFrom(res, err);
    return true;
  }
}
