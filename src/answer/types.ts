import type { AnswerDigest, GatewayRunner, SearchContext } from '../types.js';
import type { AnswerSection } from './distill.js';
import type { CodeGraphBackend } from '../workspace/codegraph.js';
import type { CodeGraphDetector } from '../workspace/detect.js';
import type { GrepBackend } from '../workspace/grep.js';
import type { AnswerEvidence } from './workspace-cache.js';

export {
  WORKSPACE_ANSWER_TIMEOUT_MS, WORKSPACE_TOOL_TIMEOUT_MS, WORKSPACE_STATUS_TIMEOUT_MS, WORKSPACE_SYNC_TIMEOUT_MS,
} from './defaults.js';

/** 内嵌 DSH workspace 流程输入（plan.md §3.6）。 */
export interface WorkspaceDshInput {
  query: string;
  workspace: string;
  kbEnabled: boolean;
  seeds: readonly AnswerSection[];
  kbContext?: SearchContext;
  /** 纯文档工作区的独立检索入口。只在当前请求使用。 */
  documentGateway?: GatewayRunner;
  continuity?: { key: string; revision: AbortSignal; evidence: AnswerEvidence; followup: boolean };
  /** 工具失败或证据不全时，禁止跨请求缓存。 */
  onIncomplete?: () => void;
  useProjectCode?: boolean;
  detector: CodeGraphDetector;
  codeGraphAvailable: boolean;
  codeGraphBackend?: CodeGraphBackend;
  grepBackend?: GrepBackend;
  maxAnswerChars?: number;
  /** 可选：调用方剩余预算（毫秒）；与实例 workspaceTimeoutMs 取 min（工作区整体 deadline）。 */
  timeoutMs?: number;
  /** 兼容字段（= seeds）。 */
  sections?: readonly AnswerSection[];
}

/** DSH workspace runner 接口（`DshAnswerer` 实现）。 */
export interface WorkspaceDshRunner {
  answerWorkspace(input: WorkspaceDshInput): Promise<string>;
}

export interface Answerer {
  /** context 用于 deep 模式的 knowledge_search：同一请求的检索项目/范围保持一致。 */
  answer(
    query: string,
    sections: readonly AnswerSection[],
    context?: SearchContext,
  ): Promise<AnswerDigest>;
  dispose?(): Promise<void>;
}
