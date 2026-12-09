/**
 * Settings 层错误码与错误载体。
 *
 * 关键约束：本文件**不能**在运行期 import `../config.js`（`config.ts` → `settings/config-store.ts`
 * → 本文件，会形成运行时循环）。因此对 `ConfigValidationError` 的识别用鸭子类型（`name` 判定），
 * 只用 `import type` 引用其类型（编译后被擦除）。
 */
import type { ConfigValidationError } from '../config.js';
import type { FieldError } from './types.js';

export type SettingsErrorCode =
  | 'EINVALID'
  | 'ECONFLICT'
  | 'EBACKUP'
  | 'EWRITE'
  | 'EBUILD'
  | 'EAPPLY'
  | 'ERESTORE'
  /** 依赖文件缺失/不可读（如 `ovcli.conf` 不存在）→ 503，不是用户输入错也不是冲突。 */
  | 'EUNAVAILABLE';

export interface SettingsErrorOptions {
  code: SettingsErrorCode;
  fields?: readonly FieldError[];
  details?: Record<string, unknown>;
  /** 仅 EWRITE/EAPPLY 有意义：失败后旧配置是否已恢复（磁盘与内存一致）。 */
  rolledBack?: boolean;
  /** 备份文件绝对路径（失败提示用）。 */
  backupPath?: string;
  cause?: unknown;
}

/** settings 层统一错误：`code` 由 HTTP 层（T5）映射状态码，`fields` 给字段级提示。 */
export class SettingsError extends Error {
  readonly code: SettingsErrorCode;
  readonly fields: readonly FieldError[];
  readonly details: Readonly<Record<string, unknown>>;
  readonly rolledBack: boolean;
  readonly backupPath: string | undefined;

  constructor(message: string, options: SettingsErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SettingsError';
    this.code = options.code;
    this.fields = options.fields ?? [];
    this.details = options.details ?? {};
    this.rolledBack = options.rolledBack === true;
    this.backupPath = options.backupPath;
  }
}

/** 是否是 `src/config.ts` 抛出的配置校验错误（鸭子类型，避免运行时循环依赖）。 */
export function isConfigValidationError(err: unknown): err is ConfigValidationError {
  return err instanceof Error && err.name === 'ConfigValidationError';
}

/**
 * `ConfigValidationError` → 字段级消息；path 为空（整份文档非法）时用 `<config>`。
 * 返回的 message 形如 `llm.reasoningEffort：配置 llm.reasoningEffort 需为 ...`。
 */
export function fieldMessage(err: { message: string; path?: string | undefined }): FieldError {
  const path = typeof err.path === 'string' ? err.path : '';
  const label = path === '' ? '<config>' : path;
  return { path, message: `${label}：${err.message}` };
}

/** 把任意错误归一成 `SettingsError`：配置校验错误 → `EINVALID`，其它原样包装成 `EAPPLY`。 */
export function toSettingsError(err: unknown): SettingsError {
  if (err instanceof SettingsError) return err;
  if (isConfigValidationError(err)) {
    return new SettingsError(err.message, {
      code: 'EINVALID',
      fields: [fieldMessage(err)],
      cause: err,
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new SettingsError(message, { code: 'EAPPLY', cause: err });
}

/**
 * 用新的 rolledBack/backupPath 重建同码同文案的 `SettingsError`（只读字段不可原地改）。
 * 消息可追加恢复结论，但绝不包含配置值/密钥。
 */
export function withRecoveryState(
  err: SettingsError,
  state: { rolledBack: boolean; backupPath?: string | undefined; messageSuffix?: string },
): SettingsError {
  const suffix = state.messageSuffix === undefined ? '' : state.messageSuffix;
  return new SettingsError(`${err.message}${suffix}`, {
    code: err.code,
    fields: err.fields,
    details: err.details,
    rolledBack: state.rolledBack,
    ...(state.backupPath === undefined ? {} : { backupPath: state.backupPath }),
    cause: err,
  });
}
