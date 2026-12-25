/**
 * `src/service` 的稳定导出面：CLI 与进程入口只 import 这里。
 */
export {
  buildAnswerService,
  buildGateway,
  resolveGatewayScope,
} from './assemble.js';
export type { GatewayScope } from './assemble.js';
export { displayHost, formatServiceUrl, isLoopbackHost } from './endpoint.js';
export { ServiceAlreadyRunningError, ServiceStartError } from './errors.js';
export type { ServiceErrorCode } from './errors.js';
export { buildFederatedSearchGateway, logFederationBanner } from './federated.js';
export { createIndexHandle, indexPath, openIndex } from './index-store.js';
export type { IndexStoreHandle } from './index-store.js';
export { LOCK_FILE_NAME, acquireInstanceLock, isProcessAlive } from './instance-lock.js';
export type { InstanceLock, InstanceLockEndpoint, InstanceLockOptions } from './instance-lock.js';
export { HISTORY_RETENTION_MS, createHistoryStore } from './history.js';
export type { HistoryItem, HistoryKind, HistoryRecordInput, HistoryStore } from './history.js';
export { startService } from './service.js';
export type {
  AssembleInput,
  DisposableAnswer,
  OpenVikingMemoryInjection,
  RebuildMonitorInjection,
  ServiceHandle,
  StartServiceOptions,
} from './service.js';
export type { OpenVikingMemory, OpenVikingMemoryView } from '../settings/openviking-memory.js';
export type {
  RebuildHistoryEntry,
  RebuildHistoryView,
  RebuildMonitor,
  RebuildStatusView,
} from '../settings/rebuild-monitor.js';
export { waitForShutdownSignals } from './signals.js';
