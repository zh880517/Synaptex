/**
 * 控制台 API 的依赖面（T5）：`undefined` = 未装配 → `/api/settings/*`、`/api/shutdown` 一律 503。
 *
 * 纯类型（运行期零 import）→ 不产生任何循环依赖；门面内部读 `settings.config()`，
 * 因此热应用后 `/api/settings/*` 天然看到新配置（本层不做缓存）。
 */
import type { LlmSettings } from '../settings/llm.js';
import type { OpenVikingMemory } from '../settings/openviking-memory.js';
import type { RebuildHistoryView, RebuildStatusView } from '../settings/rebuild-monitor.js';
import type { SourcesSettings } from '../settings/sources.js';
import type { SettingsSnapshot } from '../settings/types.js';

/**
 * P3：重建进度/历史的**只读窄接口**（路由只需要 status/history；`begin` 留在服务层）。
 * 真实 `RebuildMonitor` 结构兼容，可直接传入。
 */
export interface HttpRebuildMonitor {
  status(): RebuildStatusView;
  history(options?: { limit?: unknown }): RebuildHistoryView;
}

export interface HttpConsoleDeps {
  /** T2 服务（只读用途：磁盘快照摘要；config 用不到，故不暴露——F6 删除死接口）。 */
  readonly settings: {
    snapshot(): Pick<SettingsSnapshot, 'digest' | 'invalid' | 'exists'>;
  };
  /** T3 LLM 设置门面（view/save/test）。 */
  readonly llm: LlmSettings;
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
  /** `<dataDir>` 绝对路径（overview 展示 + 路径入口）。 */
  readonly dataDir: string;
  /** `startService` 入口时刻（overview.uptimeMs 用；不是进程 uptime）。 */
  readonly startedAt: number;
  /** 优雅退出钩子（`POST /api/shutdown`）。缺省 → 503。 */
  shutdown?: () => void | Promise<void>;
  /** 诊断通道（不打印请求头/密钥）：用于 shutdown 失败等受控诊断。 */
  log?: (line: string) => void;
}
