/**
 * `src/server` 的稳定导出面：测试与上层只 import 这里。
 *
 * 注意：`HttpError` 是内部错误载体，不导出（与拆分前 `src/http.ts` 一致）。
 */
export { createHttpServer } from './http.js';
export type { HttpConsoleDeps } from './console-types.js';
export type { HistoryItem, HistoryKind, HistoryRecordInput, HistoryStore } from '../service/history.js';
export type { SettingsOverview } from './overview.js';
export type {
  HttpAnswerLogEntry,
  HttpIndex,
  HttpLogEntry,
  HttpSearchLogEntry,
  HttpServerOptions,
} from './types.js';

