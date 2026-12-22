import { lookup, pointer } from '../kb/pointer.js';
import { randomUUID } from 'node:crypto';
import { bootDsh, type DshRuntime } from '../dsh/boot.js';
import type { AnswerBudget, AnswerDigest, GatewayRunner, SearchContext, SectionStore } from '../types.js';
import type { AnswerSection } from './distill.js';
import { emptyAnswer, parseAnswerContent } from './parse.js';
import type { Answerer, WorkspaceDshInput, WorkspaceDshRunner } from './types.js';
import { ToolState } from './tool-state.js';
import { registerCodeTools } from '../workspace/tools.js';
import type { CodeGraphBackend } from '../workspace/codegraph.js';
import type { CodeGraphDetector } from '../workspace/detect.js';
import type { GrepBackend } from '../workspace/grep.js';

export type { WorkspaceDshInput, WorkspaceDshRunner };

export interface DshAnswererOptions {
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
  /** 是否在 fast/deep system prompt 追加自条件化多跳指令；缺省 true。 */
  multiHopPrompt?: boolean;
  /** workspace 分支整体超时（毫秒）；缺省 55000（测试可注入小值）。 */
  workspaceTimeoutMs?: number;
  /** workspace 分支单工具超时（毫秒）；缺省 8000。 */
  workspaceToolTimeoutMs?: number;
}

const DEFAULT_PROVIDER = 'litllm';
const DEFAULT_MODEL = 'deepseek-flash';
const DEFAULT_TIMEOUT_MS = 180_000;
/** deep 模式总超时上限：工具多轮调用不能把单请求拖过 15s。 */
export const DEEP_ANSWER_TIMEOUT_CAP_MS = 15_000;
/** deep 模式单次工具调用超时。 */
export const DEFAULT_TOOL_TIMEOUT_MS = 8_000;
/** knowledge_search 返回条数上限。 */
export const SEARCH_TOPK_CAP = 10;
/** 单 section 输入预算缺省值；M1.1b E2 实验后定为 2400（多跳答案覆盖提升）。 */
export const DEFAULT_SECTION_TEXT_LIMIT = 2_400;
/** 单次 prompt(不含 system 段) 的输入总字符护栏缺省值；覆盖 15×2400 及 headers。 */
export const DEFAULT_PROMPT_CHAR_LIMIT = 40_000;
/** 答案总字符预算缺省值；M1.1b E2 实验后定为 900。 */
export const DEFAULT_MAX_ANSWER_CHARS = 900;
/** workspace 分支固定超时与预算（plan §7.5；不读 answer.budget）。 */
export const WORKSPACE_ANSWER_TIMEOUT_MS = 55_000;
export const WORKSPACE_TOOL_TIMEOUT_MS = 8_000;
export const WORKSPACE_BUDGET: AnswerBudget = {
  maxToolCalls: 12,
  maxSearchCalls: 4,
  maxExpandCalls: 2,
};
export const WORKSPACE_BUDGET_EXTRAS = {
  codegraphSearch: 4,
  codegraphRead: 4,
  codeGrep: 3,
} as const;
/** 多跳指令缺省开启。 */
const DEFAULT_MULTI_HOP_PROMPT = true;
const DEFAULT_BUDGET: AnswerBudget = {
  maxToolCalls: 6,
  maxSearchCalls: 4,
  maxExpandCalls: 2,
};

/** 自条件化多跳指令：不写代码分类器，由模型自行判断问题是否含多个子问题。 */
const MULTI_HOP_PROMPT = `多跳问题处理（若适用）：
- 如果问题包含多个子问题（从…到…、分别、哪些环节、完整链路等），先在心中拆成 2~4 个；每个子问题至少输出 1 条关键点；
- 按原问句顺序组织；每条只引用一个 section，跨子问题请拆成不同点；
- 每条尽量给机制/条件/数字/锚点，不要只复述一段。`;

function fastSystemPrompt(maxAnswerChars: number): string {
  return `你是战斗代码知识库的最小答案生成器。只输出一个 JSON 对象，不要 markdown，不要解释。
输入会给出问题与编号的 KB section（S1、S2...）。
输出格式：
{"answerable": true|false, "points": [{"text": "一句话关键点", "citations": ["S1"]}]}
要求：
- 只回答“问题直接需要的关键点”，1~5 条，总长不超过 ${maxAnswerChars} 字；
- 不要背景铺垫、不要大段原文、不要重复问题；
- 每条 citation 用 S1/S2 引用给出的 section；
- 每条结论必须能由对应 section 原文直接支持；不要写 section 没明说的推断、合并或经验补充；
- 如果 section 不足以回答，或问题问的是 KB 未记录的内容，answerable=false、points=[]；
- 不要调用工具，不要编造输入中没有的结论。`;
}

function deepSystemPrompt(maxAnswerChars: number): string {
  return `你是战斗代码知识库的检索型答案 Agent。只输出一个 JSON 对象，不要 markdown，不要解释。
你可以调用工具：
- knowledge_search(query, topK?)：搜索 KB 章节，返回 uri/heading/snippet；
- knowledge_expand(uri, heading)：展开某个章节的完整正文。
工作要求：
1. **必须先调用 knowledge_search 查询**，不能凭记忆或未经验证的直觉回答；需要细节时用 knowledge_expand；
2. 只根据工具返回的 KB 内容回答，不要编造；
3. 输出格式：{"answerable": true|false, "points": [{"text": "一句话关键点", "citations": ["uri#heading"]}]}
4. 1~5 条，总长不超过 ${maxAnswerChars} 字；citations 用工具返回的 uri#heading 原文；
5. 每条结论必须能由其 citation 的 section 原文直接支持；不要写 section 没明说的推断或跨 section 合并；
6. 如果 KB 不足以回答或问题问的是 KB 未记录的内容，answerable=false、points=[]。`;
}

export interface SystemPromptOptions {
  /** 答案总字符预算；缺省 900。 */
  maxAnswerChars?: number;
  /** 是否追加多跳指令；缺省 true。 */
  multiHopPrompt?: boolean;
}

/** 组装 fast/deep system prompt（含答案字数预算与可选多跳指令）。 */
export function buildSystemPrompt(useTools: boolean, options: SystemPromptOptions = {}): string {
  const maxAnswerChars = options.maxAnswerChars ?? DEFAULT_MAX_ANSWER_CHARS;
  const base = useTools ? deepSystemPrompt(maxAnswerChars) : fastSystemPrompt(maxAnswerChars);
  return (options.multiHopPrompt ?? DEFAULT_MULTI_HOP_PROMPT) ? `${base}\n\n${MULTI_HOP_PROMPT}` : base;
}

export interface BuildPromptOptions {
  query: string;
  sections: readonly AnswerSection[];
  useTools: boolean;
  budget: AnswerBudget;
  /** 单 section 字符上限；缺省 2400。 */
  sectionTextLimit?: number;
  /** prompt（不含 system 段）总字符护栏；缺省 40000。 */
  promptCharLimit?: number;
  /** 是否追加自条件化多跳指令；缺省 true。 */
  multiHopPrompt?: boolean;
  /** 答案总字符预算（写入 system prompt）；缺省 900。 */
  maxAnswerChars?: number;
}

/**
 * 用内嵌 DSH Agent 生成最小答案：DSH 负责调用模型/编排，输入仍是 top sections。
 * DSH runtime 懒启动、进程内复用；每个请求独立 session/agent，结束后 dispose。
 */
export class DshAnswerer implements Answerer, WorkspaceDshRunner {
  private readonly provider: string;
  private readonly model: string;
  private readonly dshHome: string | undefined;
  private readonly profileDir: string | undefined;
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
  private readonly multiHopPrompt: boolean;
  private readonly workspaceTimeoutMs: number;
  private readonly workspaceToolTimeoutMs: number;
  private runtime: DshRuntime | undefined;
  private booting: Promise<DshRuntime> | undefined;
  private bootGeneration = 0;

  constructor(options: DshAnswererOptions = {}) {
    this.provider = options.provider ?? DEFAULT_PROVIDER;
    this.model = options.model ?? DEFAULT_MODEL;
    this.dshHome = options.dshHome;
    this.profileDir = options.profileDir;
    // `auto` 与缺省同义：省略 agentOptions.reasoningEffort（适配器用 profile/路由默认）。
    this.reasoningEffort = options.reasoningEffort === 'auto' ? undefined : options.reasoningEffort;
    this.gateway = options.gateway;
    this.sections = options.sections;
    this.useTools = options.useTools ?? true;
    this.budget = options.budget ?? DEFAULT_BUDGET;
    this.log = options.log ?? (() => undefined);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    this.sectionTextLimit = options.sectionTextLimit ?? DEFAULT_SECTION_TEXT_LIMIT;
    this.promptCharLimit = options.promptCharLimit ?? DEFAULT_PROMPT_CHAR_LIMIT;
    this.maxAnswerChars = options.maxAnswerChars ?? DEFAULT_MAX_ANSWER_CHARS;
    this.multiHopPrompt = options.multiHopPrompt ?? DEFAULT_MULTI_HOP_PROMPT;
    this.workspaceTimeoutMs = options.workspaceTimeoutMs ?? WORKSPACE_ANSWER_TIMEOUT_MS;
    this.workspaceToolTimeoutMs = options.workspaceToolTimeoutMs ?? WORKSPACE_TOOL_TIMEOUT_MS;
  }

  async answer(query: string, sections: readonly AnswerSection[], context?: SearchContext): Promise<AnswerDigest> {
    const useTools = this.useTools && Boolean(this.gateway);
    if (sections.length === 0 && !useTools) return emptyAnswer();
    const seeds = useTools ? [] : sections;
    const toolState = useTools ? new ToolState(this.budget) : undefined;
    const timeoutMs = resolveAnswerTimeoutMs(this.timeoutMs, useTools);
    const runtime = await this.ensureRuntime();
    const agents = runtime.ctx.get('agents');
    if (!agents) throw new Error('DSH agents 服务不可用');
    const sessionId = randomUUID();
    let lastText = '';
    const off = runtime.ctx.on('session/event', (session: any, event: any) => {
      if (session?.id !== sessionId) return;
      if (event?.type !== 'assistant/message') return;
      const content = event.data?.message?.content;
      if (!Array.isArray(content)) return;
      let text = '';
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
      }
      if (text.trim()) lastText = text;
    });

    let handle: any;
    try {
      handle = await withTimeout(
        agents.create({
          sessionId,
          agentOptions: {
            provider: this.provider,
            model: this.model,
            // 'auto' 时该键不存在（spec §4.1-3）：显式档位才写入。
            ...(this.reasoningEffort === undefined ? {} : { reasoningEffort: this.reasoningEffort }),
          },
          setup: async (agentCtx: any) => {
            // context 按请求闭包传入：不能用实例字段，否则并发请求会串项目。
            await this.registerTools(agentCtx, toolState, useTools, context);
          },
        }),
        timeoutMs,
        'DSH agent create timeout',
      );
      handle.agent.followup({
        content: [{
          type: 'text',
          text: buildPrompt({
            query,
            sections: seeds,
            useTools,
            budget: this.budget,
            sectionTextLimit: this.sectionTextLimit,
            promptCharLimit: this.promptCharLimit,
            multiHopPrompt: this.multiHopPrompt,
            maxAnswerChars: this.maxAnswerChars,
          }),
        }],
        source: { kind: 'user' },
      });
      await withTimeout(handle.agent.whenIdle(), timeoutMs, 'DSH agent answer timeout');
      // assistant/message 事件在 whenIdle 前后同一批提交；留一帧确保监听器已收齐。
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      off();
      try { await handle?.dispose?.(); } catch (error) {
        this.log(`DSH agent dispose 失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!lastText.trim()) throw new Error('DSH agent 未返回 assistant 文本');
    if (toolState) this.log(`tool usage ${JSON.stringify(toolState.snapshot())}`);
    return parseAnswerContent(lastText, sections, { maxTotalChars: this.maxAnswerChars });
  }

  /**
   * workspace 分支（plan §7 / plan.md §3.6）：统一带工具流程；不解析 JSON、不做 citation 校验；
   * 返回 trim 后按 maxAnswerChars 截断的纯文本；空文本/失败抛错由上层转为 KB 回退。
   */
  async answerWorkspace(input: WorkspaceDshInput): Promise<string> {
    const seeds = input.seeds ?? input.sections ?? [];
    const kbContext = input.kbContext;
    // CR-11：kbEnabled 仅当确实带本次请求的 kbContext 才生效（无 context 时不注册/不声称 KB 可用）。
    const kbEnabled = input.kbEnabled === true && kbContext !== undefined;
    const state = new ToolState(WORKSPACE_BUDGET, { ...WORKSPACE_BUDGET_EXTRAS });
    const maxAnswerChars = normalizeLimit(input.maxAnswerChars ?? this.maxAnswerChars, DEFAULT_MAX_ANSWER_CHARS);
    const externalTimeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
      ? Math.max(1, Math.floor(input.timeoutMs))
      : undefined;
    // 外部剩余预算与实例超时取 min：调用方单一 deadline 优先。
    const totalTimeoutMs = externalTimeoutMs === undefined
      ? this.workspaceTimeoutMs
      : Math.min(this.workspaceTimeoutMs, externalTimeoutMs);
    const startedAt = Date.now();
    const remaining = (): number => Math.max(1, totalTimeoutMs - (Date.now() - startedAt));
    let runtime: DshRuntime;
    try {
      // boot 纳入同一 deadline（CR-2）；超时后隔离悬挂的 booting promise，避免后续请求复用卡死。
      runtime = await withBootTimeout(this.ensureRuntime(), remaining());
    } catch (error) {
      if (error instanceof DshBootTimeoutError) this.abandonBooting();
      throw error;
    }
    const agents = runtime.ctx.get('agents');
    if (!agents) throw new Error('DSH agents 服务不可用');
    const sessionId = randomUUID();
    let lastText = '';
    const off = runtime.ctx.on('session/event', (session: any, event: any) => {
      if (session?.id !== sessionId) return;
      if (event?.type !== 'assistant/message') return;
      const content = event.data?.message?.content;
      if (!Array.isArray(content)) return;
      let text = '';
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
      }
      if (text.trim()) lastText = text;
    });

    let handle: any;
    try {
      handle = await withTimeout(
        agents.create({
          sessionId,
          agentOptions: {
            provider: this.provider,
            model: this.model,
            ...(this.reasoningEffort === undefined ? {} : { reasoningEffort: this.reasoningEffort }),
          },
          setup: async (agentCtx: any) => {
            // 请求级闭包：workspace/kbContext/代码后端状态按本次请求传入，不落实例字段。
            await this.registerWorkspaceTools(agentCtx, state, {
              workspace: input.workspace,
              kbEnabled,
              ...(kbContext === undefined ? {} : { kbContext }),
              detector: input.detector,
              codeGraphAvailable: input.codeGraphAvailable === true,
              ...(input.codeGraphBackend === undefined ? {} : { codeGraphBackend: input.codeGraphBackend }),
              ...(input.grepBackend === undefined ? {} : { grepBackend: input.grepBackend }),
              toolTimeoutMs: this.workspaceToolTimeoutMs,
              deadlineMs: startedAt + totalTimeoutMs,
            });
          },
        }),
        remaining(),
        'DSH agent create timeout',
      );
      handle.agent.followup({
        content: [{
          type: 'text',
          text: buildWorkspacePrompt({
            query: input.query,
            seeds,
            kbEnabled,
            ...(kbContext === undefined ? {} : { kbContext }),
            codegraphAvailable: input.codeGraphAvailable === true,
            maxAnswerChars,
            sectionTextLimit: this.sectionTextLimit,
            promptCharLimit: this.promptCharLimit,
          }),
        }],
        source: { kind: 'user' },
      });
      await withTimeout(handle.agent.whenIdle(), remaining(), 'DSH agent answer timeout');
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      if (typeof off === 'function') off();
      try { await handle?.dispose?.(); } catch (error) {
        this.log(`DSH agent dispose 失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!lastText.trim()) throw new Error('DSH agent 未返回 assistant 文本');
    this.log(`workspace tool usage ${JSON.stringify(state.snapshot())}`);
    const text = lastText.trim();
    return text.length > maxAnswerChars ? text.slice(0, maxAnswerChars) : text;
  }
  async dispose(): Promise<void> {
    const runtime = this.runtime;
    this.runtime = undefined;
    this.booting = undefined;
    await runtime?.dispose();
  }

  /**
   * workspace 请求的工具注册（KB 工具仅当 kbEnabled；codegraph_* 仅当可用；code_grep 恒注册），
   * 并按其实际注册集合限制其它 DSH 全局工具（keep-set 不误 deny scoped 工具）。
   */
  private async registerWorkspaceTools(
    agentCtx: any,
    state: ToolState,
    registration: WorkspaceRegistration,
  ): Promise<void> {
    if (!agentCtx?.tools) return;
    const { defineTool } = await import('@deepseek-ai/dsh-tools');
    const log = this.log;
    const toolTimeoutMs = registration.toolTimeoutMs ?? WORKSPACE_TOOL_TIMEOUT_MS;
    const budgetResult = (reason: string): string => JSON.stringify({
      error: 'BUDGET_EXCEEDED',
      reason,
      instruction: '不要再调用工具；立刻用已获得内容输出最终答案正文。',
    });
    const keep = new Set<string>();
    if (registration.kbEnabled && registration.kbContext !== undefined && this.gateway !== undefined) {
      const gateway = this.gateway;
      const context = registration.kbContext;
      agentCtx.tools.register(defineTool({
        name: 'knowledge_search',
        description: '搜索知识库章节，返回 uri、heading 与短片段；需要更多内容时再用 knowledge_expand。',
        parameters: {
          query: { type: 'string', required: true, description: '搜索问题' },
          topK: { type: 'number', description: `返回条数，1~${SEARCH_TOPK_CAP}，缺省 8` },
        },
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args: { query: string; topK?: number }): Promise<string> {
          const cachedResult = state.cachedSearch(args.query);
          if (cachedResult !== undefined) {
            log(`knowledge_search(${args.query}) -> cache hit`);
            return cachedSearchPayload(cachedResult);
          }
          const gate = state.allowSearch();
          if (!gate.ok) {
            log(`knowledge_search blocked: ${gate.reason}`);
            return budgetResult(gate.reason);
          }
          const topK = clampSearchTopK(args.topK);
          const response = await withToolTimeout(
            // 闭包捕获本次请求的 kbContext（组 source + global），不泄漏到其它组。
            gateway.search(args.query, topK, context),
            toolTimeoutMs,
            'knowledge_search',
          ).catch((error) => {
            if (error instanceof ToolTimeoutError) return undefined;
            throw error;
          });
          if (!response) {
            log(`knowledge_search(${args.query}, topK=${topK}) -> TOOL_TIMEOUT`);
            return toolTimeoutResult();
          }
          log(`knowledge_search(${args.query}, topK=${topK}) -> ${response.results.length} results`);
          const payload = JSON.stringify({
            degraded: response.degraded,
            results: response.results.map((result) => ({
              uri: result.uri,
              heading: pointer(result),
              snippet: result.snippet,
              score: result.score,
            })),
          });
          if (shouldCacheSearch(response)) state.cacheSearch(args.query, payload);
          return payload;
        },
      }));
      keep.add('knowledge_search');
    }
    if (registration.kbEnabled && registration.kbContext !== undefined && (this.sections || this.gateway?.sectionsFor)) {
      const sections = this.gateway?.sectionsFor?.(registration.kbContext) ?? this.sections!;
      agentCtx.tools.register(defineTool({
        name: 'knowledge_expand',
        description: '按 uri + heading 展开一个 KB 章节的完整正文（最长 6000 字）。同一 section 已展开过会返回 ALREADY_EXPANDED。',
        parameters: {
          uri: { type: 'string', required: true, description: 'section 的 viking:// uri' },
          heading: { type: 'string', required: true, description: '完整复制搜索返回的 heading，包括末尾的精确章节指针' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args: { uri: string; heading: string }): Promise<string> {
          const cached = state.cachedSection(args.uri, args.heading);
          if (cached) {
            log(`knowledge_expand(${args.uri}#${args.heading}) -> cache hit`);
            return JSON.stringify({
              cached: true,
              instruction: '该 section 已在上文展开，直接使用已读内容，不要重复请求。',
            });
          }
          const gate = state.allowExpand();
          if (!gate.ok) {
            log(`knowledge_expand blocked: ${gate.reason}`);
            return budgetResult(gate.reason);
          }
          let timedOut = false;
          const section = await withToolTimeout(
            Promise.resolve().then(() => lookup(sections, args.uri, args.heading)),
            toolTimeoutMs,
            'knowledge_expand',
          ).catch((error) => {
            if (error instanceof ToolTimeoutError) {
              timedOut = true;
              return undefined;
            }
            throw error;
          });
          if (timedOut) {
            log(`knowledge_expand(${args.uri}#${args.heading}) -> TOOL_TIMEOUT`);
            return toolTimeoutResult();
          }
          log(`knowledge_expand(${args.uri}#${args.heading}) -> ${section ? 'ok' : 'NOT_FOUND'}`);
          if (!section) return 'NOT_FOUND';
          const text = section.text.slice(0, 6000);
          state.cacheSection(args.uri, args.heading, text);
          return text;
        },
      }));
      keep.add('knowledge_expand');
    }
    if (registration.codeGraphAvailable && registration.codeGraphBackend !== undefined) {
      keep.add('codegraph_search');
      keep.add('codegraph_read');
    }
    keep.add('code_grep');
    await registerCodeTools(
      agentCtx,
      {
        workspace: registration.workspace,
        state,
        detector: registration.detector,
        codeGraphAvailable: registration.codeGraphAvailable,
        ...(registration.codeGraphBackend === undefined ? {} : { codeGraph: registration.codeGraphBackend }),
        ...(registration.grepBackend === undefined ? {} : { grep: registration.grepBackend }),
        toolTimeoutMs,
        deadlineMs: registration.deadlineMs,
        log,
      },
      defineTool as unknown as (spec: unknown) => unknown,
    );
    try {
      const names = agentCtx.tools.schemas()
        .map((schema: any) => String(schema?.name ?? ''))
        .filter((name: string) => name && !keep.has(name));
      if (names.length > 0) {
        agentCtx.tools.restrict({ deny: names });
        log(`restricted ${names.length} global tools (workspace mode)`);
      }
    } catch (error) {
      log(`tool restriction failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 注册 KB 工具并屏蔽 DSH base 的全局工具；fast 模式则全部屏蔽。 */
  private async registerTools(
    agentCtx: any,
    state: ToolState | undefined,
    useTools: boolean,
    context?: SearchContext,
    workspaceRegistration?: WorkspaceRegistration,
  ): Promise<void> {
    if (!agentCtx?.tools) return;
    if (workspaceRegistration !== undefined) {
      await this.registerWorkspaceTools(
        agentCtx,
        state ?? new ToolState(WORKSPACE_BUDGET, { ...WORKSPACE_BUDGET_EXTRAS }),
        workspaceRegistration,
      );
      return;
    }
    if (useTools && state) {
      const { defineTool } = await import('@deepseek-ai/dsh-tools');
      const gateway = this.gateway;
      const sections = gateway?.sectionsFor?.(context) ?? this.sections;
      const log = this.log;
      const toolTimeoutMs = this.toolTimeoutMs;
      const budgetResult = (reason: string): string => JSON.stringify({
        error: 'BUDGET_EXCEEDED',
        reason,
        instruction: '不要再调用工具；立刻用已经获得的内容输出最终 JSON 答案。',
      });
    if (gateway) {
      agentCtx.tools.register(defineTool({
        name: 'knowledge_search',
        description: '搜索战斗代码知识库的章节，返回 uri、heading 与短片段。需要更多内容时再用 knowledge_expand；相同 query 重复调用会命中缓存。',
        parameters: {
          query: { type: 'string', required: true, description: '搜索问题' },
          topK: { type: 'number', description: `返回条数，1~${SEARCH_TOPK_CAP}，缺省 8` },
        },
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args: { query: string; topK?: number }): Promise<string> {
          // 缓存命中不是一次真实调用：直接返回且不消耗 tool/search 预算（刻意设计）。
          const cachedResult = state.cachedSearch(args.query);
          if (cachedResult !== undefined) {
            log(`knowledge_search(${args.query}) -> cache hit`);
            return cachedSearchPayload(cachedResult);
          }
          const gate = state.allowSearch();
          if (!gate.ok) {
            log(`knowledge_search blocked: ${gate.reason}`);
            return budgetResult(gate.reason);
          }
          const topK = clampSearchTopK(args.topK);
          const response = await withToolTimeout(
            // 每次 agent 创建时 registerTools 的闭包捕获本次请求 context（见 answer 的 setup）。
            gateway.search(args.query, topK, context),
            toolTimeoutMs,
            'knowledge_search',
          ).catch((error) => {
            if (error instanceof ToolTimeoutError) return undefined;
            throw error;
          });
          if (!response) {
            log(`knowledge_search(${args.query}, topK=${topK}) -> TOOL_TIMEOUT`);
            return toolTimeoutResult();
          }
          log(`knowledge_search(${args.query}, topK=${topK}) -> ${response.results.length} results`);
          const payload = JSON.stringify({
            degraded: response.degraded,
            results: response.results.map((result) => ({
              uri: result.uri,
              heading: pointer(result),
              snippet: result.snippet,
              score: result.score,
            })),
          });
          // 只缓存正常检索结果：degraded 是网关故障（results 多为空），
          // 若写入缓存，同请求内重试会命中并丢失 degraded 标记，被误读成“KB 无内容”。
          if (shouldCacheSearch(response)) state.cacheSearch(args.query, payload);
          return payload;
        },
      }));
    }
    if (sections) {
      agentCtx.tools.register(defineTool({
        name: 'knowledge_expand',
        description: '按 uri + heading 展开一个 KB 章节的完整正文（最长 6000 字）。同一 section 已展开过会返回 ALREADY_EXPANDED。',
        parameters: {
          uri: { type: 'string', required: true, description: 'section 的 viking:// uri' },
          heading: { type: 'string', required: true, description: '完整复制搜索返回的 heading，包括末尾的精确章节指针' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args: { uri: string; heading: string }): Promise<string> {
          const cached = state.cachedSection(args.uri, args.heading);
          if (cached) {
            log(`knowledge_expand(${args.uri}#${args.heading}) -> cache hit`);
            return JSON.stringify({
              cached: true,
              instruction: '该 section 已在上文展开，直接使用已读内容，不要重复请求。',
            });
          }
          const gate = state.allowExpand();
          if (!gate.ok) {
            log(`knowledge_expand blocked: ${gate.reason}`);
            return budgetResult(gate.reason);
          }
          let timedOut = false;
          // 结构性包裹：SectionStore.getSections 目前是同步 SQLite 调用，定时器无法抢占同步阻塞；
          // 只有 SectionStore 异步化后才能真正防住卡死，这里保证不把异常抛给 agent。
          const section = await withToolTimeout(
            Promise.resolve().then(() => lookup(sections, args.uri, args.heading)),
            toolTimeoutMs,
            'knowledge_expand',
          ).catch((error) => {
            if (error instanceof ToolTimeoutError) {
              timedOut = true;
              return undefined;
            }
            throw error;
          });
          if (timedOut) {
            log(`knowledge_expand(${args.uri}#${args.heading}) -> TOOL_TIMEOUT`);
            return toolTimeoutResult();
          }
          log(`knowledge_expand(${args.uri}#${args.heading}) -> ${section ? 'ok' : 'NOT_FOUND'}`);
          if (!section) return 'NOT_FOUND';
          const text = section.text.slice(0, 6000);
          state.cacheSection(args.uri, args.heading, text);
          return text;
        },
      }));
    }
    }
    // 屏蔽 DSH base 的全局工具：scoped 的 knowledge_* 不受影响；fast 模式最终只剩 0 个工具。
    try {
      const keep = new Set(['knowledge_search', 'knowledge_expand']);
      const names = agentCtx.tools.schemas()
        .map((schema: any) => String(schema?.name ?? ''))
        .filter((name: string) => name && !keep.has(name));
      if (names.length > 0) {
        agentCtx.tools.restrict({ deny: names });
        this.log(`restricted ${names.length} global tools${useTools ? '' : ' (fast mode)'}`);
      }
    } catch (error) {
      this.log(`tool restriction failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async ensureRuntime(): Promise<DshRuntime> {
    if (this.runtime) return this.runtime;
    if (!this.booting) {
      const generation = ++this.bootGeneration;
      this.booting = bootDsh({
        ...(this.dshHome === undefined ? {} : { dshHome: this.dshHome }),
        // 运行期 profile（`<dataDir>/dsh-profile`）：provider 配置由 settings 渲染，不再写死在包内。
        ...(this.profileDir === undefined ? {} : { profileDir: this.profileDir }),
        log: this.log,
      })
        .then((runtime) => {
          if (this.bootGeneration !== generation) {
            // 该次 boot 已被超时放弃：不挂到实例上，异步释放避免泄漏。
            void Promise.resolve()
              .then(() => runtime.dispose?.())
              .catch((error) => this.log(`DSH 启动丢弃后的 dispose 失败: ${error instanceof Error ? error.message : String(error)}`));
            throw new Error('DSH runtime boot discarded');
          }
          this.runtime = runtime;
          this.booting = undefined;
          return runtime;
        })
        .catch((error) => {
          if (this.bootGeneration === generation) this.booting = undefined;
          throw error;
        });
    }
    return this.booting;
  }

  /** 放弃悬挂的 boot 单飞（仅超时路径调用）：后续请求会重新 boot，旧 boot 完成则丢弃并释放。 */
  private abandonBooting(): void {
    if (this.booting === undefined) return;
    this.bootGeneration += 1;
    this.booting = undefined;
  }
}

export interface WorkspaceRegistration {
  workspace: string;
  kbEnabled: boolean;
  kbContext?: SearchContext;
  detector: Pick<CodeGraphDetector, 'invalidate'>;
  codeGraphAvailable: boolean;
  codeGraphBackend?: CodeGraphBackend;
  grepBackend?: GrepBackend;
  deadlineMs?: number;
  toolTimeoutMs?: number;
}

export interface WorkspacePromptOptions {
  query: string;
  /** KB 初始候选（plan.md 命名 seeds；兼容旧字段 sections）。 */
  seeds?: readonly AnswerSection[];
  sections?: readonly AnswerSection[];
  kbEnabled: boolean;
  kbContext?: SearchContext;
  codegraphAvailable?: boolean;
  maxAnswerChars?: number;
  sectionTextLimit?: number;
  promptCharLimit?: number;
  budget?: AnswerBudget;
}

export function buildWorkspaceSystemPrompt(options: {
  maxAnswerChars?: number;
  kbEnabled?: boolean;
  codegraphAvailable?: boolean;
} = {}): string {
  const maxAnswerChars = options.maxAnswerChars ?? DEFAULT_MAX_ANSWER_CHARS;
  const kbEnabled = options.kbEnabled !== false;
  const codegraphAvailable = options.codegraphAvailable === true;
  const toolLines: string[] = [];
  if (kbEnabled) {
    toolLines.push('- knowledge_search(query, topK?)：搜索 KB 章节，返回 uri/heading/snippet');
    toolLines.push('- knowledge_expand(uri, heading)：展开某个 KB 章节正文');
  }
  if (codegraphAvailable) {
    toolLines.push('- codegraph_search(query, limit?)：在 CodeGraph 索引中查符号指针');
    toolLines.push('- codegraph_read(symbol?, file?, offset?, limit?)：读取符号源码或文件行范围');
  }
  toolLines.push('- code_grep(pattern, path?, limit?, contextLines?)：字面量、大小写敏感的文本检索');
  const kbRule = kbEnabled
    ? '1. 若提供 KB，先用 knowledge_search 查 KB 作为背景；KB 命中可能为空、低分或不充分，不要只凭记忆回答，也不要在 KB 不足时提前结束。'
    : '1. 本请求未提供知识库（未命中工作区→组映射）：不要调用 knowledge_* 工具，直接用代码工具查证。';
  return `你是 Synaptex 的一站解答 Agent。请在单次请求内完成知识库与代码的查证并直接给用户最终答案。
可用工具：
${toolLines.join('\n')}
规则：
${kbRule}
2. 在最终回答前，必须读取与问题相关的代码（有 CodeGraph 时优先 codegraph_search/codegraph_read；符号或文本不足时用 code_grep），即使 KB 已足够，也要给出代码依据。
3. KB 不足以提供信息或不足以证明时，自行构造代码查询参数继续用 CodeGraph/grep 查证；不要向调用方返回“需要更多信息”、不要向调用方索要更多信息或“请再搜索”。
4. 最终只输出答案正文（可 Markdown）；代码引用内联在正文，格式用 workspace 相对路径 + 行范围，例如 （src/gateway.ts:60-80）。
5. 不在正文中写 KB 引用或来源列表、不输出 KB 结果列表、不输出工具调用过程、不输出 DSH 相关说明。
6. 读不到代码或代码工具不可用时，仍根据 KB 整理答案；只在有代码依据时写代码引用，没有代码依据时不写代码引用；完全没有依据时简明说明。
答案正文总长不超过 ${maxAnswerChars} 字符（代码引用计入长度）；达到工具调用预算后立即输出最终答案正文。`;
}

/** 组装 workspace 分支 prompt（与 fast/deep JSON prompt 分开；含 §7.4 六条 + 预算 + seeds）。 */
export function buildWorkspacePrompt(options: WorkspacePromptOptions): string {
  const sections = options.seeds ?? options.sections ?? [];
  const sectionTextLimit = normalizeLimit(options.sectionTextLimit, DEFAULT_SECTION_TEXT_LIMIT);
  const promptCharLimit = normalizeLimit(options.promptCharLimit, DEFAULT_PROMPT_CHAR_LIMIT);
  const maxAnswerChars = normalizeLimit(options.maxAnswerChars, DEFAULT_MAX_ANSWER_CHARS);
  const budget = options.budget ?? WORKSPACE_BUDGET;
  const codegraphAvailable = options.codegraphAvailable === true;
  const system = buildWorkspaceSystemPrompt({
    maxAnswerChars,
    kbEnabled: options.kbEnabled,
    codegraphAvailable,
  });
  const budgetLine = `\n工具预算：最多 ${budget.maxToolCalls} 次调用（knowledge_search ${budget.maxSearchCalls}、knowledge_expand ${budget.maxExpandCalls}、codegraph_search ${WORKSPACE_BUDGET_EXTRAS.codegraphSearch}、codegraph_read ${WORKSPACE_BUDGET_EXTRAS.codegraphRead}、code_grep ${WORKSPACE_BUDGET_EXTRAS.codeGrep}）；答案正文不超过 ${maxAnswerChars} 字符。`;
  let kbSection: string;
  if (options.kbEnabled) {
    const head = '\n\nKB 初始候选（可能为空、低分或不足；可用 knowledge_search/knowledge_expand 补充）：\n';
    const contextBudget = Math.max(0, promptCharLimit - head.length - budgetLine.length - options.query.length);
    const rendered = renderSections(sections, sectionTextLimit, contextBudget);
    kbSection = `${head}${rendered || '（KB 暂无命中；可用 knowledge_search 补充，或直接用代码工具查证）'}`;
  } else {
    kbSection = '\n\n本请求未命中工作区→组映射：没有 KB 可用，不要调用 knowledge_* 工具。请直接使用代码工具查证并回答。';
  }
  return `${system}\n\n问题：${options.query}${budgetLine}${kbSection}`;
}

/**
 * 组装一次请求的 prompt：system 段 + 工具预算 + 问题 + 逐 section 截断后的正文。
 * 输入预算规则：单 section 正文 ≤ sectionTextLimit；题头 + 各 section（含 headers，system 段不计入）
 * 总长 ≤ promptCharLimit（设计 §3 Task 1）；剩余预算不足时截断该 section 正文或停止追加。
 */
export function buildPrompt(options: BuildPromptOptions): string {
  const { query, sections, useTools, budget } = options;
  const sectionTextLimit = normalizeLimit(options.sectionTextLimit, DEFAULT_SECTION_TEXT_LIMIT);
  const promptCharLimit = normalizeLimit(options.promptCharLimit, DEFAULT_PROMPT_CHAR_LIMIT);
  const maxAnswerChars = normalizeLimit(options.maxAnswerChars, DEFAULT_MAX_ANSWER_CHARS);
  const system = buildSystemPrompt(useTools, {
    maxAnswerChars,
    multiHopPrompt: options.multiHopPrompt,
  });
  const seedLabel = useTools
    ? '初始 candidates（可用 S1..Sn 引用；工具返回的 section 用 uri#heading 原文引用）：'
    : 'KB sections（用 S1..Sn 引用）：';
  const budgetText = useTools
    ? `\n工具预算：最多 ${budget.maxToolCalls} 次调用、${budget.maxSearchCalls} 次 search、${budget.maxExpandCalls} 次 expand；达到预算立即输出最终 JSON。`
    : '';
  const head = `${budgetText}\n\n问题：${query}\n\n${seedLabel}\n`;
  const contextBudget = Math.max(0, promptCharLimit - head.length);
  const context = renderSections(sections, sectionTextLimit, contextBudget);
  return `${system}${head}${context || '（无，先用 knowledge_search 搜索）'}`;
}

/** 逐 section 渲染；headers 也计入 contextBudget，预算不足时截断正文或停止追加。 */
function renderSections(
  sections: readonly AnswerSection[],
  sectionTextLimit: number,
  contextBudget: number,
): string {
  const entries: string[] = [];
  let used = 0;
  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index]!;
    const header = `[S${index + 1}] ${section.uri}#${section.heading}`;
    const separator = entries.length > 0 ? 2 : 0;
    const available = contextBudget - used - separator;
    // 连 header + 换行都放不下时停止追加，避免后续 section 只留半截标题。
    if (available <= header.length + 1) break;
    const text = section.text.slice(0, Math.min(sectionTextLimit, available - header.length - 1));
    const entry = `${header}\n${text}`;
    entries.push(entry);
    used += separator + entry.length;
  }
  return entries.join('\n\n');
}

/** 预算参数归一：非有限值用缺省；负数/小数收敛为 0 起的整数。 */
function normalizeLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** boot 超时专用错误：与 boot 自身失败区分，只有超时才放弃悬挂的 booting promise。 */
class DshBootTimeoutError extends Error {}

async function withBootTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new DshBootTimeoutError('DSH runtime boot timeout')), Math.max(1, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** deep 模式总超时：工具多轮调用封顶 15s；fast 保持调用方 timeout。 */
export function resolveAnswerTimeoutMs(timeoutMs: number, useTools: boolean): number {
  return useTools ? Math.min(timeoutMs, DEEP_ANSWER_TIMEOUT_CAP_MS) : timeoutMs;
}

/** knowledge_search 的 topK 收敛：缺省 8，范围 1~10。 */
export function clampSearchTopK(value: number | undefined): number {
  const requested = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 8;
  return Math.max(1, Math.min(SEARCH_TOPK_CAP, requested));
}

/** 工具超时给 agent 的返回值：转成 JSON 提示收口，不把异常抛给 agent。 */
export function toolTimeoutResult(): string {
  return JSON.stringify({
    error: 'TOOL_TIMEOUT',
    instruction: '工具调用超时，不要重试同一调用；用已经获得的内容立刻输出最终 JSON 答案。',
  });
}

/** 只有正常检索结果可写缓存；degraded 是网关故障，缓存会把一次性故障固化成“KB 无内容”。 */
export function shouldCacheSearch(response: { degraded: boolean }): boolean {
  return !response.degraded;
}

/** 命中 search 缓存给 agent 的返回值：保留 results 并标记 cached。 */
export function cachedSearchPayload(result: string): string {
  let results: unknown = [];
  try {
    const parsed = JSON.parse(result) as { results?: unknown } | null;
    if (Array.isArray(parsed?.results)) results = parsed.results;
  } catch {
    // 缓存内容不是合法 JSON 时按空结果返回，避免把坏数据抛给 agent。
  }
  return JSON.stringify({ cached: true, results });
}

/** 工具调用超时专用错误：只在工具边界内被捕获，不向外抛。 */
class ToolTimeoutError extends Error {}

async function withToolTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new ToolTimeoutError(`${message} timeout after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
