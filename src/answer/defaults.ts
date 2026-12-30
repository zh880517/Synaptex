import type { AnswerBudget, AnswerConfig } from '../types.js';

export const DEFAULT_ANSWER = Object.freeze({
  useDsh: true,
  mode: 'auto',
  candidateTopK: 15,
  timeoutMs: 30_000,
  // 默认不额外调 LLM 校验 citation（+2~4s）；strict 模式可开。
  verifyCitations: false,
  // 默认启发式：纯词面校验，不产生 LLM 延迟；strict 才调 verifier。
  citationCheck: 'heuristic',
  // 启发式覆盖率下限：0.45 按历史抽检校准（详见 git 历史）。
  citationMinSupport: 0.45,
  // strict 三档分流：覆盖率 ≥0.8 直接保留，不再调 verifier。
  citationKeepSupport: 0.8,
  // 默认开启通用 answerability：top1 lexical/score 双阈值，低于阈值直接弃权。
  answerability: 'heuristic',
  // 阈值按当时正/负样本的 top15 检索结果校准（详见 git 历史）。
  answerabilityMinLexical: 0.045,
  answerabilityMinScore: 0.355,
  // M1.1b E2 实验后默认：单 section 2400（多跳答案覆盖提升、旧基集略降）。
  sectionTextLimit: 2_400,
  // 单次 prompt（不含 system 段）输入总字符硬护栏：15×(2400+headers) 约 36k，取 40000 留余量。
  promptCharLimit: 40_000,
  // 答案总字符预算；E2 定为 900；超预算时 parse 会把最后一条点按剩余预算截断。
  maxAnswerChars: 900,
  // 自条件化多跳指令由模型自行判断是否适用，不写代码分类器。
  multiHopPrompt: true,
  budget: Object.freeze({
    maxToolCalls: 6,
    maxSearchCalls: 4,
    maxExpandCalls: 2,
  }),
} satisfies AnswerConfig);

/** workspace 分支的内部总时限，超时后回退到本轮 KB 命中。数值不写入 Agent prompt。 */
export const WORKSPACE_ANSWER_TIMEOUT_MS = 5 * 60_000;
export const WORKSPACE_TOOL_TIMEOUT_MS = 8_000;
// CodeGraph status opens the project database. Large indexes can take several
// seconds on Windows before returning JSON, so a short timeout falsely hides a
// healthy code index from DSH.
export const WORKSPACE_STATUS_TIMEOUT_MS = 15_000;
export const WORKSPACE_SYNC_TIMEOUT_MS = 20_000;

/** deep 模式总超时上限：工具多轮调用不能把单请求拖过 15s。 */
export const DEEP_ANSWER_TIMEOUT_CAP_MS = 15_000;
/** deep 模式单次工具调用超时。 */
export const DEFAULT_TOOL_TIMEOUT_MS = 8_000;
/** knowledge_search 返回条数上限。 */
export const SEARCH_TOPK_CAP = 10;
/** 单 section 输入预算缺省值；M1.1b E2 实验后定为 2400（多跳答案覆盖提升）。 */
export const DEFAULT_SECTION_TEXT_LIMIT = DEFAULT_ANSWER.sectionTextLimit;
/** 单次 prompt(不含 system 段) 的输入总字符护栏缺省值；覆盖 15×2400 及 headers。 */
export const DEFAULT_PROMPT_CHAR_LIMIT = DEFAULT_ANSWER.promptCharLimit;
/** 答案总字符预算缺省值；M1.1b E2 实验后定为 900。 */
export const DEFAULT_MAX_ANSWER_CHARS = DEFAULT_ANSWER.maxAnswerChars;

export const WORKSPACE_BUDGET: AnswerBudget = Object.freeze({
  maxToolCalls: 12,
  maxSearchCalls: 4,
  maxExpandCalls: 2,
});
export const WORKSPACE_BUDGET_EXTRAS = Object.freeze({
  codegraphSearch: 4,
  codegraphRead: 4,
  codeGrep: 3,
});

/** 兼容显式无限工作区策略，生产流程使用上面的有限预算。 */
export const UNLIMITED_WORKSPACE_BUDGET: AnswerBudget = Object.freeze({
  maxToolCalls: Number.POSITIVE_INFINITY,
  maxSearchCalls: Number.POSITIVE_INFINITY,
  maxExpandCalls: Number.POSITIVE_INFINITY,
});
export const UNLIMITED_WORKSPACE_TOOL_TIMEOUT_MS = Number.POSITIVE_INFINITY;
