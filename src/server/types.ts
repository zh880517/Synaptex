/**
 * HTTP 层公共类型：访问日志、可选索引契约、server 构造参数。
 *
 * 本文件只承载类型（无运行期逻辑），供 router / log / http 等模块共享，避免循环依赖。
 */
import type { FederationTool } from '../federation.js';
import type { FeedbackCounts, RetrievalStats } from '../index/store.js';
import type {
  AnswerMode,
  AnswerRunner,
  AppConfig,
  GatewayRunner,
  KbSection,
  SearchContext,
  SourceScope,
  WorkspaceAnswerRunner,
} from '../types.js';
import type { HttpConsoleDeps } from './console-types.js';

/** 结构化访问日志中的 scopes：请求上下文快照；未提供为 null。 */
export type LoggedScopes = readonly SourceScope[] | null;

/** 检索结构化日志（单行 JSON，缺省 stderr）。字段稳定，供日志采集按 event 解析。 */
export interface HttpSearchLogEntry {
  event: 'search';
  query: string;
  queryChars: number;
  project: string | null;
  scopes: LoggedScopes;
  degraded: boolean;
  partial: boolean;
  latencyMs: number;
  resultCount: number;
  toolRefs: number;
}

/** 答案结构化日志（单行 JSON，缺省 stderr）。字段稳定，供日志采集按 event 解析。 */
export interface HttpAnswerLogEntry {
  event: 'answer';
  query: string;
  queryChars: number;
  project: string | null;
  scopes: LoggedScopes;
  mode: AnswerMode | null;
  degraded: boolean;
  latencyMs: number;
  resultCount: number;
  answerChars: number;
  citations: number;
  abstain: string | null;
}

export type HttpLogEntry = HttpSearchLogEntry | HttpAnswerLogEntry;

/** HTTP 层可选接的本地索引：状态、检索日志与反馈。 */
export interface HttpIndex {
  counts(): { documents: number; sections: number };
  /** 各 source 计数；存在且实际 source 数 >1 时 /api/index/status 才追加 sources 段。 */
  countsBySource?(): ReadonlyArray<{ sourceId: string; documents: number; sections: number }>;
  /** 只读知识库浏览所需的文档清单与正文。 */
  listDocumentUris?(sourceId?: string): string[];
  getDocument?(uri: string, sourceId?: string): {
    origin: string | null; contentHash: string; content: string; modTime: string | null;
    size: number; sourceId: string; project: string;
  } | null;
  logRetrieval(
    query: string,
    resultsJson: string,
    latencyMs: number,
    degraded: boolean,
    context?: SearchContext,
  ): number;
  logFeedback(queryId: number | null, usedIds: readonly string[], negative: boolean): void;
  getSections(uri: string, sourceId?: string, origin?: string): KbSection[] | null;
  /** 只读统计（可选）：旧实现/测试假 index 可不提供，/api/stats 退化为零值。 */
  retrievalStats?(options?: { sinceMs?: number }): RetrievalStats;
  /** 只读反馈计数（可选）；语义同 retrievalStats 的 sinceMs 窗口。 */
  feedbackCounts?(options?: { sinceMs?: number }): FeedbackCounts;
}

/**
 * 热应用运行期视图（T3）：每个请求解析"当前生效"的快照。
 * 快照里的 `gateway` 必须**已经**由 `buildHttpSearchGateway` 预包（否则每次请求会重复联邦）；
 * 因此运行期模式下 HTTP 层不再二次包装。
 */
export interface HttpRuntime {
  current(): HttpServerOptions;
}

export interface HttpServerOptions {
  gateway: GatewayRunner;
  config: AppConfig;
  index?: HttpIndex;
  answer?: AnswerRunner;
  /**
   * 记忆工具（M1.3 T5，由配置构造）。**非空时** `/api/search` 自动包 `FederatedGateway`；
   * 缺省/空数组时保持裸 gateway（关闭态响应逐字不变）。
   */
  memoryTools?: readonly FederationTool[];
  /** 联邦 tools 的有效 project 缺省；缺省由 config 派生（`resolveDefaultProject`）。 */
  defaultProject?: string;
  /**
   * 结构化访问日志通道：每次成功 /api/search、/api/answer 各输出一条稳定 JSON 行。
   * 缺省 `console.error(JSON.stringify(entry))`（stderr）；传 `null` 关闭。
   */
  log?: ((entry: HttpLogEntry) => void) | null;
  /**
   * 热应用模式（T3）：提供后每个请求用 `runtime.current()` 的快照，忽略上面这些静态字段
   * （它们只作为构造期的初始快照，静态模式下行为逐字不变）。
   */
  runtime?: HttpRuntime;
  /**
   * 控制台 API 依赖（T5）：缺省 = 未装配，`/api/settings/*`、`/api/shutdown` 一律 503；
   * 页面与静态资源不受影响（页面本身就是静态文件）。
   */
  console?: HttpConsoleDeps;
  /**
   * workspace 分支 runner（MCP 带 workspace 的调用入口）；缺省时 MCP 返回防御性空回退。
   * 可选字段，缺省不破坏既有构造/测试。
   */
  workspaceAnswer?: WorkspaceAnswerRunner;
}
