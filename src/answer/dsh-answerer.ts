import { bootDsh } from '../dsh/boot.js';
import type { AnswerBudget, AnswerDigest, GatewayRunner, SearchContext, SectionStore } from '../types.js';
import type { AnswerSection } from './distill.js';
import { emptyAnswer, parseAnswerContent } from './parse.js';
import type { Answerer, WorkspaceDshInput, WorkspaceDshRunner } from './types.js';
import { ToolState } from './tool-state.js';
import {
  DEFAULT_ANSWER, DEFAULT_SECTION_TEXT_LIMIT, DEFAULT_PROMPT_CHAR_LIMIT, DEFAULT_MAX_ANSWER_CHARS,
  DEFAULT_TOOL_TIMEOUT_MS, DEEP_ANSWER_TIMEOUT_CAP_MS, WORKSPACE_ANSWER_TIMEOUT_MS,
  UNLIMITED_WORKSPACE_BUDGET, WORKSPACE_BUDGET_EXTRAS, UNLIMITED_WORKSPACE_TOOL_TIMEOUT_MS,
} from './defaults.js';
import { DshRuntimeManager } from './dsh-runtime.js';
import { runDshSession } from './dsh-session.js';
import { WorkspaceConversations } from './dsh-continuity.js';
import { buildPrompt, buildWorkspacePrompt, normalizeLimit } from './dsh-prompt.js';
import { registerDshTools } from './dsh-tools.js';

export {
  DEFAULT_SECTION_TEXT_LIMIT, DEFAULT_PROMPT_CHAR_LIMIT, DEFAULT_MAX_ANSWER_CHARS,
  DEFAULT_TOOL_TIMEOUT_MS, DEEP_ANSWER_TIMEOUT_CAP_MS, SEARCH_TOPK_CAP, WORKSPACE_ANSWER_TIMEOUT_MS,
  WORKSPACE_BUDGET, WORKSPACE_BUDGET_EXTRAS, WORKSPACE_TOOL_TIMEOUT_MS,
  UNLIMITED_WORKSPACE_BUDGET,
  UNLIMITED_WORKSPACE_TOOL_TIMEOUT_MS,
} from './defaults.js';
export {
  buildPrompt, buildWorkspacePrompt, buildSystemPrompt, buildWorkspaceSystemPrompt,
  type BuildPromptOptions, type SystemPromptOptions, type WorkspacePromptOptions,
} from './dsh-prompt.js';
export {
  cachedSearchPayload, clampSearchTopK, shouldCacheSearch, toolTimeoutResult, type WorkspaceRegistration,
} from './dsh-tools.js';
export type { WorkspaceDshInput, WorkspaceDshRunner };

export interface DshAnswererOptions {
  /** 注入启动函数，测试时可使用内存 runtime。 */
  boot?: typeof bootDsh;
  provider?: string;
  model?: string;
  dshHome?: string;
  /** 运行时 DSH profile 目录（`<dataDir>/dsh-profile`，T3 生成）；缺省用包内 profile。 */
  profileDir?: string;
  /**
   * 思考强度（`off`/`low`/`medium`/`high`）；`undefined`/`'auto'` = 省略字段、交适配器默认。
   * 合法性由 `src/settings/llm-catalog.ts` 校验，这里不再重复判断。
   */
  reasoningEffort?: string;
  gateway?: GatewayRunner;
  sections?: SectionStore;
  useTools?: boolean;
  budget?: AnswerBudget;
  log?: (message: string) => void;
  timeoutMs?: number;
  /** deep 模式单个工具调用（search/expand）超时；缺省 8000。 */
  toolTimeoutMs?: number;
  /** 单个 section 送入 prompt 的字符上限；缺省 2400（M1.1b E2 实验后默认）。 */
  sectionTextLimit?: number;
  /** 单次 prompt（不含 system 段）的输入总字符护栏；缺省 40000。 */
  promptCharLimit?: number;
  /** 答案总字符预算（解析阶段生效）；缺省 900。 */
  maxAnswerChars?: number;
  /** workspace 答案字符上限；缺省不设上限。 */
  workspaceMaxAnswerChars?: number;
  /** 是否在 fast/deep system prompt 追加自条件化多跳指令；缺省 true。 */
  multiHopPrompt?: boolean;
  /** workspace 分支整体超时（毫秒）；缺省不设截止时间，测试可注入小值。 */
  workspaceTimeoutMs?: number;
  /** workspace 分支单工具超时（毫秒）；缺省 8000。 */
  workspaceToolTimeoutMs?: number;
}

const DEFAULT_PROVIDER = 'litllm';
const DEFAULT_MODEL = 'deepseek-flash';
const DEFAULT_TIMEOUT_MS = 180_000;

/**
 * 用内嵌 DSH Agent 生成最小答案：DSH 负责调用模型/编排，输入仍是 top sections。
 * DSH runtime 懒启动。文档工作区可按聊天续用 agent，普通问答仍逐次释放。
 */
export class DshAnswerer implements Answerer, WorkspaceDshRunner {
  private readonly provider: string;
  private readonly model: string;
  private readonly dshHome?: string;
  private readonly profileDir?: string;
  private readonly reasoningEffort: string | undefined;
  private readonly gateway: GatewayRunner | undefined;
  private readonly sections: SectionStore | undefined;
  private readonly useTools: boolean;
  private readonly budget: AnswerBudget;
  private readonly log: (message: string) => void;
  private readonly timeoutMs: number;
  private readonly toolTimeoutMs: number;
  private readonly sectionTextLimit: number;
  private readonly promptCharLimit: number;
  private readonly maxAnswerChars: number;
  private readonly workspaceMaxAnswerChars: number | undefined;
  private readonly multiHopPrompt: boolean;
  private readonly workspaceTimeoutMs: number;
  private readonly workspaceToolTimeoutMs: number;
  private readonly runtime: DshRuntimeManager;
  private readonly conversations = new WorkspaceConversations();
  private disposed = false;

  constructor(options: DshAnswererOptions = {}) {
    this.provider = options.provider ?? DEFAULT_PROVIDER;
    this.model = options.model ?? DEFAULT_MODEL;
    // `auto` 与缺省同义：省略 agentOptions.reasoningEffort（适配器用 profile/路由默认）。
    this.reasoningEffort = options.reasoningEffort === 'auto' ? undefined : options.reasoningEffort;
    this.gateway = options.gateway;
    this.sections = options.sections;
    this.useTools = options.useTools ?? true;
    this.budget = options.budget ?? DEFAULT_ANSWER.budget;
    this.log = options.log ?? (() => undefined);
    this.dshHome = options.dshHome;
    this.profileDir = options.profileDir;
    const boot = options.boot ?? bootDsh;
    this.runtime = new DshRuntimeManager(() => boot({
      dshHome: this.dshHome, profileDir: this.profileDir, log: this.log,
    }), this.log);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    this.sectionTextLimit = options.sectionTextLimit ?? DEFAULT_SECTION_TEXT_LIMIT;
    this.promptCharLimit = options.promptCharLimit ?? DEFAULT_PROMPT_CHAR_LIMIT;
    this.maxAnswerChars = options.maxAnswerChars ?? DEFAULT_MAX_ANSWER_CHARS;
    this.workspaceMaxAnswerChars = options.workspaceMaxAnswerChars;
    this.multiHopPrompt = options.multiHopPrompt ?? DEFAULT_ANSWER.multiHopPrompt;
    this.workspaceTimeoutMs = options.workspaceTimeoutMs ?? WORKSPACE_ANSWER_TIMEOUT_MS;
    this.workspaceToolTimeoutMs = options.workspaceToolTimeoutMs ?? UNLIMITED_WORKSPACE_TOOL_TIMEOUT_MS;
  }

  async answer(query: string, sections: readonly AnswerSection[], context?: SearchContext): Promise<AnswerDigest> {
    const useTools = this.useTools && Boolean(this.gateway);
    if (sections.length === 0 && !useTools) return emptyAnswer();
    const seeds = useTools ? [] : sections;
    const toolState = useTools ? new ToolState(this.budget) : undefined;
    const deadlineMs = Date.now() + resolveAnswerTimeoutMs(this.timeoutMs, useTools);
    const runtime = await this.acquireRuntime(deadlineMs);
    const lastText = await runDshSession(runtime, {
      ...this.sessionOptions(),
      deadlineMs,
      setup: agentCtx => this.registerTools(agentCtx, toolState, useTools, context),
      prompt: buildPrompt({
        query, sections: seeds, useTools, budget: this.budget,
        sectionTextLimit: this.sectionTextLimit, promptCharLimit: this.promptCharLimit,
        multiHopPrompt: this.multiHopPrompt, maxAnswerChars: this.maxAnswerChars,
      }),
    });
    if (toolState) this.log(`tool usage ${JSON.stringify(toolState.snapshot())}`);
    return parseAnswerContent(lastText, sections, { maxTotalChars: this.maxAnswerChars });
  }

  /**
   * workspace 分支（plan §7 / plan.md §3.6）：统一带工具流程；不解析 JSON、不做 citation 校验；
   * 返回 trim 后的纯文本，默认不截断；空文本/失败抛错由上层转为 KB 回退。
   */
  async answerWorkspace(input: WorkspaceDshInput): Promise<string> {
    const seeds = input.seeds ?? input.sections ?? [];
    const kbContext = input.kbContext;
    // CR-11：kbEnabled 仅当确实带本次请求的 kbContext 才生效（无 context 时不注册/不声称 KB 可用）。
    const kbEnabled = input.kbEnabled === true && kbContext !== undefined;
    if (input.documentGateway && !kbEnabled) throw new Error('文档工作区缺少检索上下文');
    const state = new ToolState(UNLIMITED_WORKSPACE_BUDGET, { ...WORKSPACE_BUDGET_EXTRAS }, { unlimited: true });
    const maxAnswerChars = input.maxAnswerChars ?? this.workspaceMaxAnswerChars;
    const externalTimeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
      ? Math.max(1, Math.floor(input.timeoutMs))
      : undefined;
    // 外部剩余预算与实例超时取 min：调用方单一 deadline 优先。
    const totalTimeoutMs = externalTimeoutMs === undefined
      ? this.workspaceTimeoutMs
      : Math.min(this.workspaceTimeoutMs, externalTimeoutMs);
    const deadlineMs = Date.now() + totalTimeoutMs;
    const runtime = await this.acquireRuntime(deadlineMs);
    const turn = {
      ...this.sessionOptions(),
      deadlineMs,
      setup: (agentCtx: unknown) => registerDshTools(agentCtx, {
        gateway: this.gateway, sections: this.sections, log: this.log, state,
        toolTimeoutMs: this.workspaceToolTimeoutMs,
        workspace: {
          workspace: input.workspace, kbEnabled, kbContext, detector: input.detector,
          documentGateway: input.documentGateway, useProjectCode: input.useProjectCode,
          onIncomplete: input.onIncomplete,
          codeGraphAvailable: input.codeGraphAvailable === true, codeGraphBackend: input.codeGraphBackend,
          grepBackend: input.grepBackend, deadlineMs,
        },
      }),
      onContextLimit: input.onIncomplete,
      prompt: buildWorkspacePrompt({
        query: input.query, seeds, kbEnabled, kbContext,
        documentsOnly: !!input.documentGateway && !input.useProjectCode,
        codegraphAvailable: input.codeGraphAvailable === true, maxAnswerChars,
        sectionTextLimit: this.sectionTextLimit, promptCharLimit: this.promptCharLimit,
        budget: UNLIMITED_WORKSPACE_BUDGET,
      }),
    };
    const lastText = await this.conversations.run(input, turn.setup, turn.prompt, deadlineMs, this.log,
      chat => runDshSession(runtime, turn, chat));
    this.log(`workspace tool usage ${JSON.stringify(state.snapshot())}`);
    const text = lastText.trim();
    return maxAnswerChars === undefined || text.length <= maxAnswerChars ? text : text.slice(0, maxAnswerChars);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.conversations.dispose();
    return this.runtime.dispose();
  }

  private async acquireRuntime(deadlineMs: number) {
    // 旧快照排空超时后，迟到的检索或代码检测仍可能尝试进入生成阶段。
    if (this.disposed) throw new Error('DSH answerer disposed');
    const remaining = Number.isFinite(deadlineMs) ? Math.max(1, deadlineMs - Date.now()) : undefined;
    const runtime = await this.runtime.get(remaining);
    if (this.disposed) throw new Error('DSH answerer disposed');
    return runtime;
  }

  private sessionOptions() {
    return { provider: this.provider, model: this.model, reasoningEffort: this.reasoningEffort, log: this.log };
  }

  private registerTools(agentCtx: any, state: ToolState | undefined, useTools: boolean, context?: SearchContext) {
    return registerDshTools(agentCtx, {
      gateway: this.gateway, sections: this.sections, log: this.log, state: useTools ? state : undefined,
      context, toolTimeoutMs: this.toolTimeoutMs,
    });
  }
}

/** deep 模式总超时：工具多轮调用封顶 15s；fast 保持调用方 timeout。 */
export function resolveAnswerTimeoutMs(timeoutMs: number, useTools: boolean): number {
  return useTools ? Math.min(timeoutMs, DEEP_ANSWER_TIMEOUT_CAP_MS) : timeoutMs;
}
