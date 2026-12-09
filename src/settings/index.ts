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
  isStrictlyInside,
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

export { findSecretFields, mergeDocument, readConfigSnapshot, validateDocument } from './validate.js';

export {
  DIFF_MAX_ENTRIES,
  SENSITIVE_KEY,
  diffDocuments,
  formatDiffLine,
  isSensitivePath,
  redactTextUserinfo,
  redactUrlUserinfo,
} from './diff.js';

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
export type {
  ApplySettingsHooks,
  ApplySettingsRunOptions,
  SettingsService,
  SettingsServiceOptions,
  SettingsUndo,
} from './service.js';

// ---- T3: LLM 设置（模型目录 / 密钥存储 / 运行时 profile / 测试连接 / 门面） ----

export {
  BUILTIN_MODEL_CATALOG,
  EFFORT_WIRE_VALUES,
  FALLBACK_EFFORTS,
  availableEfforts,
  modelCapability,
  resolveEffort,
  resolveEffortWithin,
  supportsReasoning,
} from './llm-catalog.js';
export type { EffortSource, ExplicitEffort, ModelCapability } from './llm-catalog.js';

export {
  DPAPI_TIMEOUT_MS,
  SECRETS_DIR_NAME,
  SECRET_FILE_NAME,
  SecretStoreError,
  createDpapiSecretStore,
  createMemorySecretStore,
} from './llm-secret-store.js';
export type {
  DpapiSecretStore,
  DpapiSecretStoreOptions,
  SecretStore,
  SecretStoreErrorCode,
  SpawnLike,
  SpawnedChild,
} from './llm-secret-store.js';

export { createLlmKeyManager } from './llm-key.js';
export type { EnvInjectionLease, KeySource, LlmKeyManager, LlmKeyManagerOptions } from './llm-key.js';

export {
  DEFAULT_MODEL,
  DSH_CONTEXT_WINDOW,
  DSH_PROVIDER_ID,
  PACKAGED_PROFILE_DIR_NAME,
  RUNTIME_PROFILE_DIR_NAME,
  buildProfileModel,
  defaultProfileSchemaValidator,
  ensureRuntimeProfile,
  packagedSeedDir,
  prepareDshRuntime,
  readProfilePatchText,
  renderProfilePatch,
  resolveDshLlmOptions,
  runtimeProfilePaths,
  writeProfilePatchAtomic,
} from './llm-profile.js';
export type {
  DshLlmOptions,
  EnsureProfileOptions,
  EnsureProfileResult,
  PrepareDshRuntimeOptions,
  PreparedDshRuntime,
  ProfileModel,
  ProfileProviderConfig,
  ProfileRenderInput,
  ProfileSchemaValidator,
  RuntimeProfilePaths,
} from './llm-profile.js';

export { LLM_TEST_DETAIL_MAX, LLM_TEST_TIMEOUT_MS, redactLlmDetail, testLlmConnection } from './llm-test.js';
export type { LlmTestDeps, LlmTestInput, LlmTestResult } from './llm-test.js';

export { createLlmCompanion, createLlmSettings } from './llm.js';
export type {
  LlmCompanion,
  LlmCompanionDeps,
  LlmCompanionIntent,
  LlmCompanionState,
  LlmCompanionTransaction,
  LlmSettings,
  LlmSettingsSaveInput,
  LlmSettingsSaveResult,
  LlmSettingsTarget,
  LlmSettingsView,
} from './llm.js';

// ---- T4: OpenViking 源配置（校验 / 视图 / 保存 / 测试连接 / 按 source 重建） ----

export {
  checkBaseUrl,
  endpointKey,
  normalizeSourceEntry,
  projectChoices,
  requireTextField,
  validateSourceList,
} from './sources-validate.js';
export type { Checked } from './sources-validate.js';

export { SourcesRebuildError, createSourcesSettings } from './sources.js';
export type {
  SourcesIndexEntry,
  SourcesIndexTarget,
  SourcesMode,
  SourcesOpenViking,
  SourcesRebuildErrorCode,
  SourcesRebuildOptions,
  SourcesRebuildResult,
  SourcesSaveInput,
  SourcesSaveResult,
  SourcesSettings,
  SourcesSettingsDeps,
  SourcesSettingsTarget,
  SourcesTestInput,
  SourcesTestResult,
  SourcesView,
} from './sources.js';

// ---- P2: OpenViking 记忆查询开关（Phase 2） ----

export {
  QUERY_ACCESS_VALUES,
  QUERY_KNOBS,
  READONLY_KNOBS,
  changedLeafPaths,
  createOpenVikingMemory,
  formatDisplayPath,
  resolveOvcliConfPath,
  whitelistViolations,
} from './openviking-memory.js';
export type {
  MemoryKnobSource,
  MemoryKnobValue,
  OpenVikingMemory,
  OpenVikingMemoryApplyInput,
  OpenVikingMemoryApplyResult,
  OpenVikingMemoryBackup,
  OpenVikingMemoryDeps,
  OpenVikingMemoryPluginInfo,
  OpenVikingMemoryReason,
  OpenVikingMemoryRestoreInput,
  OpenVikingMemoryRestoreResult,
  OpenVikingMemoryView,
  QueryAccess,
  QueryAccessState,
  QueryKnobName,
  ReadonlyKnobName,
} from './openviking-memory.js';

// ---- P3: 索引重建进度与历史（Phase 2） ----
export {
  REBUILD_ERROR_CHARS,
  REBUILD_ERROR_MAX,
  REBUILD_HISTORY_FILE_NAME,
  REBUILD_HISTORY_MAX_ENTRIES,
  REBUILD_HISTORY_VIEW_LIMIT_DEFAULT,
  REBUILD_HISTORY_VIEW_LIMIT_MAX,
  REBUILD_SOURCE_ID_CHARS,
  clampHistoryLimit,
  createRebuildMonitor,
} from './rebuild-monitor.js';
export type {
  RebuildBeginInput,
  RebuildHistoryEntry,
  RebuildHistoryView,
  RebuildMonitor,
  RebuildMonitorDeps,
  RebuildMonitorHistoryOptions,
  RebuildPhase,
  RebuildRun,
  RebuildRunOutcome,
  RebuildState,
  RebuildStatusView,
  RebuildTotals,
} from './rebuild-monitor.js';
