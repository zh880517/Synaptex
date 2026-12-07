/**
 * `src/settings/**` 的稳定导出面（只 re-export，不放逻辑）。
 *
 * 依赖方向（防循环）：`settings/*` 可 import `../config.js` / `../types.js` / `node:*`；
 * `src/config.ts` **只允许** import `./settings/config-store.js`（该文件不 import `../config.js`）。
 * 需要 `isProcessAlive` 时只 import `../service/instance-lock.js`（不经过 service barrel）。
 */
export { SETTINGS_SECTIONS } from './types.js';
export type {
  ApplySettingsResult,
  ConfigDiff,
  ConfigDiffEntry,
  ConfigDocument,
  DisposableLike,
  FieldError,
  FileOps,
  ServiceComponents,
  SettingsPatch,
  SettingsSectionName,
  SettingsSnapshot,
  TimerApi,
} from './types.js';

export { SettingsError, fieldMessage, isConfigValidationError, toSettingsError, withRecoveryState } from './errors.js';
export type { SettingsErrorCode, SettingsErrorOptions } from './errors.js';

export {
  BACKUP_INFIX,
  CONFIG_FILE_NAME,
  MAX_BACKUP_PROBES,
  RENAME_RETRY_DELAYS_MS,
  TMP_PREFIX,
  backupConfigFile,
  backupName,
  digestOf,
  listConfigBackups,
  nodeFileOps,
  parseTempPid,
  readConfigDocument,
  serializeConfig,
  sweepStaleTempFiles,
  systemTimers,
  utcStamp,
  writeConfigAtomic,
} from './config-store.js';
export type { ConfigBackupInfo } from './config-store.js';

export { collectFieldErrors, findSecretFields, mergeDocument, readConfigSnapshot, validateDocument } from './validate.js';

export { DIFF_MAX_ENTRIES, SENSITIVE_KEY, diffDocuments, formatDiffLine, isSensitivePath, redactUrlUserinfo } from './diff.js';

export { drainWithTimeout } from './drain.js';
export type { DrainOptions, DrainResult } from './drain.js';

export { HotApplyError, createHotApply, createSlot } from './hot-apply.js';
export type {
  HotApply,
  HotApplyComponents,
  HotApplyErrorCode,
  HotApplyHooks,
  HotApplyOptions,
  HotApplyOutcome,
  HotApplyPhase,
} from './hot-apply.js';

export { createSettingsService } from './service.js';
export type { ApplySettingsRunOptions, SettingsService, SettingsServiceOptions } from './service.js';
