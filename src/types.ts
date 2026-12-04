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
