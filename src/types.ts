export interface KbDoc {
  uri: string;
  score: number;
  content?: string;
}

export interface KbFileRef {
  uri: string;
  modTime: string | null;
  size: number;
}

export interface KbSection {
  uri: string;
  heading: string;
  level: number;
  text: string;
}

export interface SectionStore {
  getSections(uri: string): KbSection[] | null;
}

export interface KbClient {
  find(query: string, options: { limit: number; readContent: boolean }): Promise<KbDoc[]>;
  listFiles?(): Promise<KbFileRef[]>;
  readContent?(uri: string): Promise<string>;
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
  /** active unit 对 source section 的重排加权；缺省 0.15。 */
  unitWeight?: number;
  /** active unit 图扩散对 source section 的加权；缺省 0.15。 */
  graphWeight?: number;
}

export interface SearchHit {
  uri: string;
  heading: string;
  rank: number;
  score: number;
  lexical: number;
  snippet: string;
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
}

export interface AnswerRunner {
  answer(query: string, topK?: number, mode?: AnswerMode): Promise<AnswerResult>;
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
}

export interface GatewayRunner {
  search(query: string, topK?: number): Promise<SearchResponse>;
}

export interface LlmConfig {
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  api: 'chat-completions';
}

export interface AppConfig {
  openviking: {
    baseUrl: string;
    kbUri: string;
    project: string;
  };
  server: {
    host: string;
    port: number;
  };
  gateway: GatewayConfig;
  llm?: LlmConfig;
  answer?: AnswerConfig;
}
