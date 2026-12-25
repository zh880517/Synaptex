/**
 * 控制台 API 的依赖面（T5）：`undefined` = 未装配 → `/api/settings/*`、`/api/shutdown` 一律 503。
 *
 * 纯类型（运行期零 import）→ 不产生任何循环依赖；门面内部读 `settings.config()`，
 * 因此热应用后 `/api/settings/*` 天然看到新配置（本层不做缓存）。
 */
import type { ConfigBackupInfo } from '../settings/config-store.js';
import type { Projects } from '../integration/agents.js';
import type { LlmSettings } from '../settings/llm.js';
import type { OpenVikingMemory } from '../settings/openviking-memory.js';
import type { RebuildHistoryView, RebuildStatusView } from '../settings/rebuild-monitor.js';
import type { SourcesSettings } from '../settings/sources.js';
import type { SettingsSnapshot } from '../settings/types.js';
import type {
  BackupFileView,
  BackupViewItem,
  ConfigExportView,
  LogsBufferView,
  LogsFileView,
} from '../service/diagnostics.js';
import type { WorkspacesSettings } from '../workspace/settings.js';
import type { WorkspaceKnowledge } from '../workspace/knowledge.js';
import type { HistoryStore } from '../service/history.js';

/**
 * P3：重建进度/历史的**只读窄接口**（路由只需要 status/history；`begin` 留在服务层）。
 * 真实 `RebuildMonitor` 结构兼容，可直接传入。
 */
export interface HttpRebuildMonitor {
  status(): RebuildStatusView;
  history(options?: { limit?: unknown }): RebuildHistoryView;
}

/** P4-B：导出用的只读快照（字段与 `ExportSnapshot` 同形；`raw` 缺省 = 老假 deps → 503）。 */
export interface HttpExportSnapshot {
  readonly exists: boolean;
  readonly invalid: readonly { readonly path: string; readonly message: string }[];
  readonly raw?: unknown;
}

/**
 * P4：日志 + 导出的**只读窄接口**（路由只需要「缓冲视图 / 文件尾部视图 / 配置导出」）。
 * 真实 `Diagnostics`（`src/service/diagnostics.ts`）结构兼容，可直接传入。
 */
export interface HttpLogs {
  logs(options?: { limit?: unknown }): LogsBufferView;
  /** 非法 `name` → `SettingsError{EINVALID}` → 400。 */
  fileLog(input: { name: unknown; limit?: unknown }): LogsFileView;
  /** P4-B：脱敏配置导出；`!exists`/语法错 → `EUNAVAILABLE`(503)，>1MiB → `EINVALID`(400)。 */
  exportConfig(snapshot: HttpExportSnapshot): ConfigExportView;
  /** P4-C：备份列表（裸数组、倒序、≤200）。 */
  backups(list: readonly ConfigBackupInfo[]): BackupViewItem[];
  /** P4-C：单个备份的原样字节；名单外/穿越/非普通文件/过大 → `EINVALID`，读失败 → `EUNAVAILABLE`。 */
  backupFile(input: { name: unknown; list: readonly ConfigBackupInfo[] }): BackupFileView;
}

export interface HttpConsoleDeps {
  readonly updates?: import('../service/updates.js').UpdateManager;
  /**
   * T2 服务（只读用途：磁盘快照摘要）。
   * P4-B：`raw`/`text` 为**可选**追加（老假 deps 只给 digest/invalid/exists 仍编译）。
   * P4-C：`listBackups?` 缺省 → 备份两条路由 503（既有假 deps 不受影响）。
   */
  readonly settings: {
    snapshot(mode?: 'disk'): Pick<SettingsSnapshot, 'digest' | 'invalid' | 'exists'>
      & Partial<Pick<SettingsSnapshot, 'text' | 'raw'>>;
    listBackups?(): ConfigBackupInfo[];
  };
  /** T3 LLM 设置门面（view/save/test）。 */
  readonly llm: LlmSettings;
  readonly embedding?: ReturnType<typeof import('../settings/embedding.js').createEmbeddingSettings>;
  /** T4 OpenViking 源设置门面（view/save/test/rebuild）。 */
  readonly sources: SourcesSettings;
  /**
   * P2 OpenViking 记忆查询开关门面（只读视图 + 写事务 + 恢复）。
   * **可选**：缺省时 `/api/settings/openviking-memory*` 一律 503 `EUNAVAILABLE`（不破坏既有假 deps）。
   */
  readonly openvikingMemory?: OpenVikingMemory;
  /**
   * P3：重建进度/历史（只读）。**可选**：缺省时 `/api/index/rebuild/{status,history}` 返回 503 `EUNAVAILABLE`。
   */
  readonly rebuildMonitor?: HttpRebuildMonitor;
  /**
   * P4：日志（只读：缓冲视图 + 托盘日志文件尾部）。**可选**：缺省时 `GET /api/logs` 返回 503 `EUNAVAILABLE`。
   */
  readonly logs?: HttpLogs;
  /** `<dataDir>` 绝对路径（overview 展示 + 路径入口）。 */
  readonly dataDir: string;
  /** `startService` 入口时刻（overview.uptimeMs 用；不是进程 uptime）。 */
  readonly startedAt: number;
  /** 优雅退出钩子（`POST /api/shutdown`）。缺省 → 503。 */
  shutdown?: () => void | Promise<void>;
  /** 诊断通道（不打印请求头/密钥）：用于 shutdown 失败等受控诊断。 */
  log?: (line: string) => void;
  readonly projects?: Projects;
  /**
   * 工作区 → 知识库组映射门面（`GET/HEAD/PUT /api/settings/workspaces`）。
   * **可选**：缺省时该路由一律 503 `EUNAVAILABLE`（避免破坏既有假 deps 测试）。
   */
  readonly workspaces?: WorkspacesSettings;
  readonly documents?: WorkspaceKnowledge;
  /** 本地只读 DSH/AI 历史，按 30 天保留。 */
  readonly history?: HistoryStore;
}

