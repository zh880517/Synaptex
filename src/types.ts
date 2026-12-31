/** source 可见范围：project 只对本项目可见；global 跨项目可见。 */
export type SourceScope = 'project' | 'global';

export interface KbDoc {
  uri: string;
  score: number;
  content?: string;
  /** 命中文档所属 source；由 Gateway 在多 source 检索时注入。 */
  sourceId?: string;
  project?: string;
  scope?: SourceScope;
  /** global source 的最终分数权重；缺省不乘。 */
  sourceWeight?: number;
}

/** 配置层 source：一个 KB 的访问入口与归属。 */
export interface KbSourceConfig {
  /** 全配置唯一，如 'mlbb'。 */
  id: string;
  baseUrl: string;
  kbUri: string;
  project: string;
  scope: SourceScope;
  enabled: boolean;
}

/** 运行期 source：配置 + 客户端；由 Gateway 使用。 */
export interface KbSource {
  origin?: string;
  id: string;
  project: string;
  scope: SourceScope;
  client: KbClient;
  enabled?: boolean;
}

/** 内部工作区检索范围：按 source id 集合 + 可选启用 global 选源，忽略 project/scopes。 */
export interface WorkspaceScope {
  sourceIds: readonly string[];
  includeGlobal: boolean;
}

/** 检索上下文：项目与可见范围；HTTP/MCP/CLI/Answer/Gateway 共用。 */
export interface SearchContext {
  /** 仅用于工作区 DSH 的首轮候选。Web 查询和工具补查均保持原排序。 */
  workspaceSeeds?: boolean;
  project?: string;
  scopes?: readonly SourceScope[];
  /** 请求级记忆联邦开关；缺省跟随 config.federation.enabled。false 时零记忆工具调用。 */
  federation?: boolean;
  /** 仅内部 workspace 分支使用：存在时按 source id + 可选 global 选源，忽略 project/scopes。 */
  workspaceScope?: WorkspaceScope;
}

export interface KbFileRef {
  uri: string;
  modTime: string | null;
  size: number;
}

export interface KbSection {
  sourceId?: string;
  sectionId?: string;
  uri: string;
  heading: string;
  level: number;
  text: string;
}

export interface SectionStore {
  readonly embedded?: import('./index/embedded.js').EmbeddedIndex;
  getSections(uri: string, sourceId?: string, origin?: string): KbSection[] | null;
  /** 实验性全文召回，调用前必须已按请求范围选源。 */
  searchLocal?(sourceId: string, origin: string, query: string, limit: number, maxAgeMs: number): LocalSection[];
}

export interface LocalSection {
  uri: string;
  sectionId: string;
  fetchedAt: number;
}

export interface KbClient {
  readonly origin?: string;
  find(query: string, options: { limit: number; readContent: boolean; signal?: AbortSignal }): Promise<KbDoc[]>;
  listFiles?(): Promise<KbFileRef[]>;
  readContent?(uri: string, signal?: AbortSignal): Promise<string>;
}

export interface GatewayConfig {
  topK: number;
  candidateLimit: number;
  maxPerDoc: number;
  docWeight: number;
  lexWeight: number;
  headingBonus: number;
  bodyBonus: number;
  existenceCoverage: number;
  minLexical: number;
  /** global source 最终分数权重；缺省 0.9。 */
  globalWeight?: number;
  /** global source 最多保留条数；缺省 2。 */
  globalQuota?: number;
  /** 单 source find 超时（毫秒）；缺省 5000。 */
  sourceTimeoutMs?: number;
}

export interface SearchHit {
  /** false for a request-only pointer, unavailable to a later HTTP expansion. */
  indexed?: boolean;
  sectionId?: string;
  uri: string;
  heading: string;
  rank: number;
  score: number;
  lexical: number;
  snippet: string;
  /** 命中 source；仅在多 source 检索时输出，单 source 保持旧 JSON。 */
  source?: string;
  project?: string;
  scope?: SourceScope;
}

export interface AnswerPoint {
  text: string;
  citations: string[];
}

export interface AnswerDigest {
  points: AnswerPoint[];
  citations: string[];
  chars: number;
  tokensEstimate: number;
}

export type AnswerMode = 'fast' | 'deep' | 'auto';

/** LLM 默认思考强度（D6）：`auto` = 省略、交适配器默认；显式档位由模型目录校验（T3）。 */
export type ReasoningEffort = 'auto' | 'off' | 'low' | 'medium' | 'high';

/** citation 校验档位：off 不校验；heuristic 纯启发式；strict 启发式 + LLM 三档分流。 */
export type CitationCheckMode = 'off' | 'heuristic' | 'strict';

/** answerability 门禁档位：off 关闭；heuristic 按 top1 lexical/score 阈值弃权。 */
export type AnswerabilityMode = 'off' | 'heuristic';

export interface AnswerBudget {
  maxToolCalls: number;
  maxSearchCalls: number;
  maxExpandCalls: number;
}

export interface AnswerConfig {
  /** 是否使用 DSH 生成回答；关闭时直接返回知识库命中内容。 */
  useDsh: boolean;
  mode: AnswerMode;
  candidateTopK: number;
  timeoutMs: number;
  verifyCitations: boolean;
  /** 缺省 heuristic；显式配置优先，兼容 verifyCitations=true → strict。 */
  citationCheck: CitationCheckMode;
  /** 启发式 token 覆盖率下限；缺省 0.45。 */
  citationMinSupport: number;
  /** strict 模式“直接保留、不调 verifier”的覆盖率下限；缺省 0.8。 */
  citationKeepSupport: number;
  /** answerability 门禁档位；缺省 heuristic。 */
  answerability: AnswerabilityMode;
  /** top1 lexical 下限；低于则弃权；缺省 0.045。 */
  answerabilityMinLexical: number;
  /** top1 score 下限；低于则弃权；缺省 0.355。 */
  answerabilityMinScore: number;
  /** 单个 section 送入 prompt 的字符上限；缺省 2400（M1.1b E2 实验后默认）。 */
  sectionTextLimit: number;
  /** 单次 prompt（不含 system 段）输入总字符护栏；缺省 40000。 */
  promptCharLimit: number;
  /** 答案总字符预算；缺省 900。 */
  maxAnswerChars: number;
  /** 是否在 fast/deep system prompt 追加自条件化多跳指令；缺省 true。 */
  multiHopPrompt: boolean;
  budget: AnswerBudget;
}

export interface AnswerResult {
  query: string;
  answer: AnswerDigest;
  results: SearchHit[];
  latencyMs: number;
  degraded: boolean;
  mode?: AnswerMode;
  error?: string;
  /** 弃权原因（如 low-score）；有值表示 answerability 门禁主动返回空答案。 */
  abstain?: string;
  /** 部分 source 失败但有结果（Q2；MCP 回退复用；HTTP /api/answer 白名单不输出）。 */
  partial?: boolean;
  /** 实际参与检索的 source（仅多 source 时；MCP 回退复用；HTTP /api/answer 不输出）。 */
  sources?: string[];
}

export interface AnswerRunner {
  answer(query: string, topK?: number, mode?: AnswerMode, context?: SearchContext): Promise<AnswerResult>;
  /** workspace 分支入口（仅 `AnswerService` 实现；旧/假 AnswerRunner 可省略）。 */
  answerWorkspace?(request: WorkspaceAnswerInput): Promise<WorkspaceAnswerResult>;
}

/** `synaptex_answer` 带 workspace 的请求（工作区绝对路径；topK 作为 KB 候选上限）。 */
export interface WorkspaceAnswerInput {
  /** 仅用于隔离短期复用。由客户端请求元数据提供，不作为授权依据。 */
  conversation?: { threadId: string; sessionId?: string };
  /** 由项目 MCP 端点指定，禁止继承父目录映射和额外全局源。 */
  projectBound?: boolean;
  /** 由项目 MCP 指定的工作区文档来源 ID，仅限工作区索引。 */
  source?: string;
  query: string;
  workspace: string;
  topK?: number;
}
export type WorkspaceAnswerRequest = WorkspaceAnswerInput;

/** workspace 分支 runner（MCP 通过独立字段注入，不依赖 AnswerRunner 是否存在）。 */
export interface WorkspaceAnswerRunner {
  answerWorkspace(input: WorkspaceAnswerInput): Promise<WorkspaceAnswerResult>;
}

/**
 * workspace 分支结果：
 * - `answered=true` 时 `text` 为 DSH 最终纯文本答案，`results` 为空（不泄漏 KB 命中）；
 * - `answered=false` 时 `results` 为（有组映射时的）KB 命中，供 MCP 回退 JSON；
 *   未命中组映射/无组范围时 `results=[]`、`degraded=false`。
 */
export interface WorkspaceAnswerResult {
  query: string;
  /** DSH 最终纯文本答案正文；answered=false 时为 ''。 */
  text: string;
  answered: boolean;
  results: SearchHit[];
  degraded: boolean;
  partial?: boolean;
  sources?: string[];
  error?: string;
  /** 服务端显式关闭 DSH 时为 true，MCP 可直接返回检索命中。 */
  dshDisabled?: boolean;
  /** 工作区 DSH 达到总时限或工具超时，MCP 应返回已有 KB 命中。 */
  timedOut?: boolean;
  latencyMs: number;
}

export interface SearchResponse {
  query: string;
  results: SearchHit[];
  latencyMs: number;
  degraded: boolean;
  error?: string;
  /** HTTP 层追加：本次检索日志 id，供 /api/feedback 关联。 */
  queryId?: number;
  /** 最小关键点答案；由 top sections 提取，避免 Agent 读长文。 */
  answer?: AnswerDigest;
  /** 部分 source 失败但有结果时为 true（degraded=false）。 */
  partial?: boolean;
  /** 实际参与检索的 source；仅多 source 时输出。 */
  sources?: string[];
  /** 本次参与检索的本地目录和实际采用的检索模式。 */
  embeddedRetrieval?: Array<{ sourceId: string; mode: 'hybrid' | 'fulltext' }>;
  /** 仅实验用的候选来源与新鲜度。不会修改默认 HTTP 或 MCP 协议。 */
  localRetrieval?: Array<{
    sourceId: string;
    mode: 'fallback' | 'hybrid' | 'localOnly';
    sections: number;
    oldestFetchedAt: number;
    newestFetchedAt: number;
  }>;
  /** 记忆工具补充候选；仅联邦开启且 ≥1 条时出现（不参与 KB 排序/answer）。 */
  toolRefs?: ToolRef[];
  /** 联邦可观测状态；仅联邦开启时出现（即使 toolRefs 为空）。 */
  federation?: FederationStatus;
}

export interface GatewayRunner {
  /** 同一工作区文档快照共用的内存标识。未提供时不能跨请求复用答案。 */
  readonly documentRevision?: AbortSignal;
  readonly requireDsh?: boolean;
  hasWorkspaceSource?(id: string): boolean;
  sectionsFor?(context?: SearchContext): SectionStore;
  search(query: string, topK?: number, context?: SearchContext): Promise<SearchResponse>;
  /** 热应用排空与释放的可选生命周期钩子。 */
  waitIdle?(timeoutMs?: number): Promise<{ drained: boolean; inFlight: number }>;
  dispose?(): Promise<void> | void;
}

export interface LlmConfig {
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  api: 'chat-completions';
  /** D6：默认思考强度；缺省/旧配置无该字段时 = 'auto'。 */
  reasoningEffort?: ReasoningEffort;
}

export interface EmbeddingConfig {
  provider: 'ollama' | 'openai';
  baseUrl: string;
  model: string;
  dimensions: number;
  mode: 'hybrid' | 'fulltext';
  revision: number;
}

export interface AppConfig {
  embedding?: EmbeddingConfig;
  openviking: {
    baseUrl: string;
    kbUri: string;
    project: string;
  };
  /** 多 KB 配置；缺省/空数组时由 openviking 派生单 source（旧配置兼容）。 */
  sources?: KbSourceConfig[];
  /** 缺省项目；缺省时按 openviking.project → 首个 enabled project source 派生。 */
  defaultProject?: string;
  server: {
    host: string;
    port: number;
  };
  gateway: GatewayConfig;
  llm?: LlmConfig;
  answer?: AnswerConfig;
  /** 只读记忆工具配置；缺省不出现（不启用联邦）。 */
  memoryTools?: MemoryToolConfig[];
  /** 记忆联邦行为配置；缺省视为 { enabled:false }。 */
  federation?: FederationConfig;
}

// ---------------------------------------------------------------------------
// M1.3 记忆工具联邦：配置 / 标准化命中 / 只读引用 / 可观测状态。
// 约定：联邦默认关闭；关闭时不构造 wrapper、零网络，SearchResponse 不出现新键。
// ---------------------------------------------------------------------------

/** 记忆工具传输方式：http（REST）/ mcp（MCP 工具调用）。 */
export type MemoryTransport = 'http' | 'mcp';

/** 配置层记忆工具：一个只读记忆源。 */
export interface MemoryToolConfig {
  /** 全配置唯一（toolId），如 'ovmem'。 */
  id: string;
  /** 缺省 'http'。 */
  transport?: MemoryTransport;
  /** 缺省 true；false 时不调用、不进 status.tried。 */
  enabled?: boolean;
  /** http: base URL（如 http://127.0.0.1:1933）；mcp: streamable-HTTP MCP URL（如 http://127.0.0.1:1933/mcp）。 */
  url?: string;
  /** mcp stdio：可执行文件；与 url 二选一。 */
  command?: string;
  /** mcp stdio：参数数组（仅 command 时有效）。 */
  args?: string[];
  /** mcp stdio：附加环境变量（仅 command 时有效；值可能含密钥，禁止打印）。 */
  env?: Record<string, string>;
  /** mcp：工具名，缺省 'find'。 */
  tool?: string;
  /** http：搜索路径，缺省 '/api/v1/search/find'。 */
  searchPath?: string;
  /** http：鉴权环境变量名；变量缺失时发送匿名请求（本机 dev 模式可用）。 */
  apiKeyEnv?: string;
  /** http：附加请求头（不落日志）。 */
  headers?: Record<string, string>;
  /** http：映射到请求体的 score_threshold（0..1）；缺省不发。 */
  scoreThreshold?: number;
  /** http/mcp：默认 target_uri；scopeMap 未命中时使用。 */
  targetUri?: string;
  /** project → target_uri；命中时该源只查映射根，命中条目 project 继承请求 project。 */
  scopeMap?: Record<string, string>;
  /** 单工具超时（ms）；缺省 800（或 federation.timeoutMs），范围 50..10000。 */
  timeoutMs?: number;
  /** 单工具最多贡献条数；缺省 = federation.perToolLimit。 */
  quota?: number;
  /** snippet 字符上限；缺省 240，范围 40..2000。 */
  snippetChars?: number;
}

/** 联邦行为配置（AppConfig.federation）。 */
export interface FederationConfig {
  /** 缺省 false（默认关闭；开启需显式 true）。 */
  enabled?: boolean;
  /** toolRefs 总上限；缺省 3，范围 1..10。 */
  maxRefs?: number;
  /** 每工具候选条数；缺省 = maxRefs，范围 1..10。 */
  perToolLimit?: number;
  /** 默认单工具超时（ms）；缺省 800，范围 50..10000。 */
  timeoutMs?: number;
}

/** 标准化后的记忆命中（内部，适配器 search 返回）。 */
export interface ToolHit {
  /** 来源工具 id（= MemoryToolConfig.id）。 */
  toolId: string;
  /** 稳定条目 id；OpenViking = 条目 uri（viking://...）。 */
  entryId: string;
  /** 标题：abstract 首行 `# x` 或 uri basename；≤80 字符。 */
  title: string;
  /** 摘要：abstract 压缩空白后截断（缺省 240 字符）；不含正文（read_content=false）。 */
  snippet: string;
  /** 原始分数（0..1 语义）；非有限值丢弃。 */
  score: number;
  /** 命中归属 project：scopeMap 命中时 = 请求 project；默认 targetUri 时省略。 */
  project?: string;
}

/** 响应投影（SearchResponse.toolRefs 元素）。M1.3 与 ToolHit 同构，独立命名便于将来加字段。 */
export interface ToolRef {
  toolId: string;
  entryId: string;
  title: string;
  snippet: string;
  score: number;
  project?: string;
}

/** 联邦可观测状态（SearchResponse.federation）。 */
export interface FederationStatus {
  /** 实际调用的工具 id（含失败/超时）。 */
  tried: string[];
  /** 未调用（无适用 target_uri / enabled=false）的工具 id；无则省略。 */
  skipped?: string[];
  /** 任一尝试工具失败/超时。 */
  degraded: boolean;
  /** `"<toolId>: <message>"`，每条 ≤200 字符、最多 10 条；无则省略。 */
  errors?: string[];
}

/** 适配器调用参数。 */
export interface MemorySearchOptions {
  /** 有效 project（context.project ?? defaultProject）。 */
  project?: string;
  /** 本工具候选条数（= federation.perToolLimit）。 */
  limit: number;
  /** 本工具超时（ms）。 */
  timeoutMs: number;
}

/** 只读记忆工具适配器（HTTP / MCP 各实现一个）。 */
export interface MemoryToolSource {
  readonly id: string;
  search(query: string, options: MemorySearchOptions): Promise<ToolHit[]>;
  /** 预留：计划 §5.2 的 get(entryId)，M1.3 不实现。 */
  get?(entryId: string): Promise<{ uri: string; title: string; snippet?: string } | null>;
  /** 关闭底层连接（HTTP 无资源；MCP 关 Client/子进程）；幂等。 */
  close?(): Promise<void> | void;
}

/** Federation 构造参数。 */
export interface FederationOptions {
  tools: readonly MemoryToolSource[];
  /** 缺省 3。 */
  maxRefs?: number;
  /** 缺省 maxRefs。 */
  perToolLimit?: number;
  /** 缺省 800（每工具默认）。 */
  timeoutMs?: number;
}

export interface FederationResult {
  refs: ToolRef[];
  status: FederationStatus;
}

export interface FederationRunner {
  search(query: string, options: { project?: string }): Promise<FederationResult>;
}
