import type { AnswerDigest, SearchContext } from '../types.js';
import type { AnswerSection } from './distill.js';
import type { CodeGraphBackend } from '../workspace/codegraph.js';
import type { CodeGraphDetector } from '../workspace/detect.js';
import type { GrepBackend } from '../workspace/grep.js';

/** workspace 分支整体答案超时 / 单工具超时 / 检测超时 / sync 超时（固定值）。 */
export const WORKSPACE_ANSWER_TIMEOUT_MS = 55_000;
export const WORKSPACE_TOOL_TIMEOUT_MS = 8_000;
export const WORKSPACE_STATUS_TIMEOUT_MS = 5_000;
export const WORKSPACE_SYNC_TIMEOUT_MS = 20_000;

/** 内嵌 DSH workspace 流程输入（plan.md §3.6）。 */
export interface WorkspaceDshInput {
  query: string;
  workspace: string;
  kbEnabled: boolean;
  seeds: readonly AnswerSection[];
  kbContext?: SearchContext;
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
