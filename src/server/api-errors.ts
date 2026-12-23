/**
 * 控制台 API 错误体：`{error:{code,message,fields?}}`（t5-plan §1.3/§2.4 的唯一实现）。
 *
 * 双轨并存（有意）：既有路由继续用字符串错误体 `{error:"..."}`（`tests/http.test.ts` 锁定），
 * 只有新控制台路由经本模块。未知错误一律固定文案 `internal server error` + `EINTERNAL`，
 * **不回显** `err.message`（可能含 dataDir 绝对路径）；`SettingsError.details` 也绝不输出。
 */
import type { ServerResponse } from 'node:http';
import { SettingsError } from '../settings/errors.js';
import type { SettingsErrorCode } from '../settings/errors.js';
import type { FieldError } from '../settings/types.js';
import { HttpError } from './errors.js';
import { sendJson } from './respond.js';

export type ApiErrorCode =
  | 'EINVALID'
  | 'ECONFLICT'
  | 'EBUSY'
  | 'EINDEX'
  | 'EBUILD'
  | 'EWRITE'
  | 'EBACKUP'
  | 'EAPPLY'
  | 'ERESTORE'
  | 'EFORBIDDEN'
  | 'EMETHOD'
  | 'ETOOLARGE'
  | 'EUNAVAILABLE'
  | 'EINTERNAL';

export interface ApiErrorField {
  path: string;
  message: string;
}

export interface ApiErrorBody {
  error: { code: ApiErrorCode; message: string; fields?: ApiErrorField[] };
}

export interface DescribedApiError {
  status: number;
  code: ApiErrorCode;
  message: string;
  fields?: readonly ApiErrorField[];
}

/** `SettingsError.code` → 状态码/新码（测试逐行锁定）。 */
const SETTINGS_ERROR_MAP: Record<SettingsErrorCode, { status: number; code: ApiErrorCode }> = {
  EINVALID: { status: 400, code: 'EINVALID' },
  ECONFLICT: { status: 409, code: 'ECONFLICT' },
  EBACKUP: { status: 500, code: 'EBACKUP' },
  EWRITE: { status: 500, code: 'EWRITE' },
  EBUILD: { status: 500, code: 'EBUILD' },
  EAPPLY: { status: 500, code: 'EAPPLY' },
  ERESTORE: { status: 400, code: 'ERESTORE' },
  /** 依赖文件缺失/不可读（`ovcli.conf`）：服务端前置条件不满足，既非请求错也非冲突。 */
  EUNAVAILABLE: { status: 503, code: 'EUNAVAILABLE' },
};

/** `HttpError.status` → 新码（请求体读取/校验的三种状态）。 */
const HTTP_ERROR_CODES: Readonly<Record<number, ApiErrorCode>> = {
  400: 'EINVALID',
  403: 'EFORBIDDEN',
  405: 'EMETHOD',
  413: 'ETOOLARGE',
};

export const INTERNAL_ERROR_MESSAGE = 'internal server error';

/** console 依赖未装配时的固定文案（settings / console 两类路由共用）。 */
export const CONSOLE_UNAVAILABLE_MESSAGE = '控制台 API 未装配（server 未注入 console 依赖）';

/**
 * `SecretStoreError{ENOTSUP}` 的固定文案（D4 前置防御）。
 * 当前代码路径不可达（`beforePersist` 的密钥错误先被 T2 包成 `SettingsError{EBUILD}`），
 * 这里只兜住「未来某天门面直接抛出」或「假门面/测试注入」的情形，见 docs/development/architecture.md。
 */
export const SECRET_STORE_UNAVAILABLE_MESSAGE = '安全密钥存储不可用（当前环境不支持 DPAPI）';

/** cause 链最多看 4 层：`SettingsError` → `withRecoveryState` 再包一层 → `SecretStoreError` 足够覆盖。 */
const MAX_CAUSE_DEPTH = 4;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 沿 `cause` 链（≤4 层）识别「`name === 'SecretStoreError' && code === 'ENOTSUP'`」。
 * **鸭子类型**：不运行期 import `settings/llm-secret-store`（避免把 child_process 拖进 HTTP 错误映射）。
 */
function isSecretStoreUnavailable(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current === null || typeof current !== 'object') return false;
    const candidate = current as { name?: unknown; code?: unknown; cause?: unknown };
    if (candidate.name === 'SecretStoreError' && candidate.code === 'ENOTSUP') return true;
    current = candidate.cause;
  }
  return false;
}

/** `SourcesRebuildError` 的码（不引入 `settings/sources` 的重依赖，按码识别）。 */
function rebuildErrorCode(err: unknown): 'EBUSY' | 'EINDEX' | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return code === 'EBUSY' || code === 'EINDEX' ? code : undefined;
}

/** `SettingsError.fields` → 合法字段列表；空数组省略（保持 `{code,message}` 最小形状）。 */
function fieldsOf(raw: readonly FieldError[]): ApiErrorField[] | undefined {
  const fields: ApiErrorField[] = [];
  for (const field of raw) {
    if (typeof field?.path !== 'string' || typeof field.message !== 'string') continue;
    fields.push({ path: field.path, message: field.message });
  }
  return fields.length === 0 ? undefined : fields;
}

/** 任意错误 → `{status, code, message, fields?}`（唯一映射实现）。 */
export function describeApiError(err: unknown): DescribedApiError {
  // D4 前置防御：密钥存储不可用（ENOTSUP）沿 cause 链识别 → 503，不新增顶层错误码。
  // 必须在 SettingsError 分支之前：否则 `SettingsError{EBUILD, cause: SecretStoreError}` 会先落成 500。
  if (isSecretStoreUnavailable(err)) {
    return { status: 503, code: 'EUNAVAILABLE', message: SECRET_STORE_UNAVAILABLE_MESSAGE };
  }
  if (err instanceof HttpError) {
    const code = HTTP_ERROR_CODES[err.status] ?? 'EINTERNAL';
    return {
      status: err.status,
      code,
      message: code === 'EINTERNAL' ? INTERNAL_ERROR_MESSAGE : err.message,
    };
  }
  if (err instanceof SettingsError) {
    const mapped = SETTINGS_ERROR_MAP[err.code] ?? { status: 500, code: 'EINTERNAL' as ApiErrorCode };
    const fields = fieldsOf(err.fields);
    return {
      status: mapped.status,
      code: mapped.code,
      message: err.message,
      ...(fields === undefined ? {} : { fields }),
    };
  }
  const rebuild = rebuildErrorCode(err);
  if (rebuild === 'EBUSY') return { status: 409, code: 'EBUSY', message: messageOf(err) };
  if (rebuild === 'EINDEX') return { status: 500, code: 'EINDEX', message: messageOf(err) };
  return { status: 500, code: 'EINTERNAL', message: INTERNAL_ERROR_MESSAGE };
}

/** 直接写一个错误响应（无 CORS 头）。`headersSent` 之后只结束响应，不重写头。 */
export function sendApiError(
  res: ServerResponse,
  status: number,
  code: ApiErrorCode,
  message: string,
  fields?: readonly ApiErrorField[],
  headers?: Record<string, string>,
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body: ApiErrorBody = {
    error: {
      code,
      message,
      ...(fields === undefined || fields.length === 0 ? {} : { fields: [...fields] }),
    },
  };
  sendJson(res, status, body, headers ?? {});
}

/** `describeApiError` + `sendApiError`；任何异常都落成 500 EINTERNAL，**绝不抛**。 */
export function sendApiErrorFrom(res: ServerResponse, err: unknown): void {
  let described: DescribedApiError;
  try {
    described = describeApiError(err);
  } catch {
    described = { status: 500, code: 'EINTERNAL', message: INTERNAL_ERROR_MESSAGE };
  }
  const fields = described.fields;
  sendApiError(res, described.status, described.code, described.message, fields);
}

/** 控制台路由的 405（对象体 + `allow`；旧路由继续用 `respond.sendMethodNotAllowed`）。 */
export function sendApiMethodNotAllowed(res: ServerResponse, allow: string): void {
  sendApiError(res, 405, 'EMETHOD', `method not allowed; use ${allow}`, undefined, { allow });
}
