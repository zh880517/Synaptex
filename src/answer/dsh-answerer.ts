import { randomUUID } from 'node:crypto';
import { bootDsh, type DshRuntime } from '../dsh/boot.js';
import type { AnswerBudget, AnswerDigest, GatewayRunner, SectionStore } from '../types.js';
import type { AnswerSection } from './distill.js';
import { emptyAnswer, parseAnswerContent } from './parse.js';
import type { Answerer } from './types.js';
import { ToolState } from './tool-state.js';

export interface DshAnswererOptions {
  provider?: string;
  model?: string;
  dshHome?: string;
  gateway?: GatewayRunner;
  sections?: SectionStore;
  useTools?: boolean;
  budget?: AnswerBudget;
  log?: (message: string) => void;
  timeoutMs?: number;
}

const DEFAULT_PROVIDER = 'litllm';
const DEFAULT_MODEL = 'deepseek-flash';
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_BUDGET: AnswerBudget = {
  maxToolCalls: 6,
  maxSearchCalls: 4,
  maxExpandCalls: 2,
};
const SECTION_TEXT_LIMIT = 900;
const ANSWER_CHAR_LIMIT = 600;

const FAST_SYSTEM_PROMPT = `你是战斗代码知识库的最小答案生成器。只输出一个 JSON 对象，不要 markdown，不要解释。
输入会给出问题与编号的 KB section（S1、S2...）。
输出格式：
{"answerable": true|false, "points": [{"text": "一句话关键点", "citations": ["S1"]}]}
要求：
- 只回答“问题直接需要的关键点”，1~5 条，总长不超过 ${ANSWER_CHAR_LIMIT} 字；
- 不要背景铺垫、不要大段原文、不要重复问题；
- 每条 citation 用 S1/S2 引用给出的 section；
- 每条结论必须能由对应 section 原文直接支持；不要写 section 没明说的推断、合并或经验补充；
- 如果 section 不足以回答，或问题问的是 KB 未记录的内容，answerable=false、points=[]；
- 不要调用工具，不要编造输入中没有的结论。`;

const SYSTEM_PROMPT = `你是战斗代码知识库的检索型答案 Agent。只输出一个 JSON 对象，不要 markdown，不要解释。
你可以调用工具：
- knowledge_search(query, topK?)：搜索 KB 章节，返回 uri/heading/snippet；
- knowledge_expand(uri, heading)：展开某个章节的完整正文。
工作要求：
1. **必须先调用 knowledge_search 查询**，不能凭记忆或未经验证的直觉回答；需要细节时用 knowledge_expand；
2. 只根据工具返回的 KB 内容回答，不要编造；
3. 输出格式：{"answerable": true|false, "points": [{"text": "一句话关键点", "citations": ["uri#heading"]}]}
4. 1~5 条，总长不超过 ${ANSWER_CHAR_LIMIT} 字；citations 用工具返回的 uri#heading 原文；
5. 每条结论必须能由其 citation 的 section 原文直接支持；不要写 section 没明说的推断或跨 section 合并；
6. 如果 KB 不足以回答或问题问的是 KB 未记录的内容，answerable=false、points=[]。`;

/**
 * 用内嵌 DSH Agent 生成最小答案：DSH 负责调用模型/编排，输入仍是 top sections。
 * DSH runtime 懒启动、进程内复用；每个请求独立 session/agent，结束后 dispose。
 */
export class DshAnswerer implements Answerer {
  private readonly provider: string;
  private readonly model: string;
  private readonly dshHome: string | undefined;
  private readonly gateway: GatewayRunner | undefined;
  private readonly sections: SectionStore | undefined;
  private readonly useTools: boolean;
  private readonly budget: AnswerBudget;
  private readonly log: (message: string) => void;
  private readonly timeoutMs: number;
  private runtime: DshRuntime | undefined;
  private booting: Promise<DshRuntime> | undefined;

  constructor(options: DshAnswererOptions = {}) {
    this.provider = options.provider ?? DEFAULT_PROVIDER;
    this.model = options.model ?? DEFAULT_MODEL;
    this.dshHome = options.dshHome;
    this.gateway = options.gateway;
    this.sections = options.sections;
    this.useTools = options.useTools ?? true;
    this.budget = options.budget ?? DEFAULT_BUDGET;
    this.log = options.log ?? (() => undefined);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async answer(query: string, sections: readonly AnswerSection[]): Promise<AnswerDigest> {
    const useTools = this.useTools && Boolean(this.gateway);
    if (sections.length === 0 && !useTools) return emptyAnswer();
    const seeds = useTools ? [] : sections;
    const toolState = useTools ? new ToolState(this.budget) : undefined;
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
          agentOptions: { provider: this.provider, model: this.model },
          setup: async (agentCtx: any) => {
            await this.registerTools(agentCtx, toolState, useTools);
          },
        }),
        this.timeoutMs,
        'DSH agent create timeout',
      );
      handle.agent.followup({
        content: [{ type: 'text', text: buildPrompt(query, seeds, useTools, this.budget) }],
        source: { kind: 'user' },
      });
      await withTimeout(handle.agent.whenIdle(), this.timeoutMs, 'DSH agent answer timeout');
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
    return parseAnswerContent(lastText, sections);
  }

  async dispose(): Promise<void> {
    const runtime = this.runtime;
    this.runtime = undefined;
    this.booting = undefined;
    await runtime?.dispose();
  }

  /** 注册 KB 工具并屏蔽 DSH base 的全局工具；fast 模式则全部屏蔽。 */
  private async registerTools(agentCtx: any, state: ToolState | undefined, useTools: boolean): Promise<void> {
    if (!agentCtx?.tools) return;
    if (useTools && state) {
      const { defineTool } = await import('@deepseek-ai/dsh-tools');
      const gateway = this.gateway;
      const sections = this.sections;
      const log = this.log;
      const budgetResult = (reason: string): string => JSON.stringify({
        error: 'BUDGET_EXCEEDED',
        reason,
        instruction: '不要再调用工具；立刻用已经获得的内容输出最终 JSON 答案。',
      });
    if (gateway) {
      agentCtx.tools.register(defineTool({
        name: 'knowledge_search',
        description: '搜索战斗代码知识库的章节，返回 uri、heading 与短片段。需要更多内容时再用 knowledge_expand。',
        parameters: {
          query: { type: 'string', required: true, description: '搜索问题' },
          topK: { type: 'number', description: '返回条数，1~20，缺省 8' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args: { query: string; topK?: number }): Promise<string> {
          const gate = state.allowSearch();
          if (!gate.ok) {
            log(`knowledge_search blocked: ${gate.reason}`);
            return budgetResult(gate.reason);
          }
          const topK = Math.max(1, Math.min(20, Math.floor(args.topK ?? 8)));
          const response = await gateway.search(args.query, topK);
          log(`knowledge_search(${args.query}, topK=${topK}) -> ${response.results.length} results`);
          return JSON.stringify({
            degraded: response.degraded,
            results: response.results.map((result) => ({
              uri: result.uri,
              heading: result.heading,
              snippet: result.snippet,
              score: result.score,
            })),
          });
        },
      }));
    }
    if (sections) {
      agentCtx.tools.register(defineTool({
        name: 'knowledge_expand',
        description: '按 uri + heading 展开一个 KB 章节的完整正文（最长 6000 字）。同一 section 已展开过会返回 ALREADY_EXPANDED。',
        parameters: {
          uri: { type: 'string', required: true, description: 'section 的 viking:// uri' },
          heading: { type: 'string', required: true, description: '章节标题原文' },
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
          const section = sections.getSections(args.uri)?.find((item) => item.heading === args.heading);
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
      this.booting = bootDsh({ dshHome: this.dshHome, log: this.log })
        .then((runtime) => {
          this.runtime = runtime;
          this.booting = undefined;
          return runtime;
        })
        .catch((error) => {
          this.booting = undefined;
          throw error;
        });
    }
    return this.booting;
  }
}

function buildPrompt(
  query: string,
  sections: readonly AnswerSection[],
  useTools: boolean,
  budget: AnswerBudget,
): string {
  const context = sections.map((section, index) => {
    const sid = `S${index + 1}`;
    return `[${sid}] ${section.uri}#${section.heading}\n${section.text.slice(0, SECTION_TEXT_LIMIT)}`;
  }).join('\n\n');
  const system = useTools ? SYSTEM_PROMPT : FAST_SYSTEM_PROMPT;
  const seedLabel = useTools
    ? '初始 candidates（可用 S1..Sn 引用；工具返回的 section 用 uri#heading 原文引用）：'
    : 'KB sections（用 S1..Sn 引用）：';
  const budgetText = useTools
    ? `\n工具预算：最多 ${budget.maxToolCalls} 次调用、${budget.maxSearchCalls} 次 search、${budget.maxExpandCalls} 次 expand；达到预算立即输出最终 JSON。`
    : '';
  return `${system}${budgetText}\n\n问题：${query}\n\n${seedLabel}\n${context || '（无，先用 knowledge_search 搜索）'}`;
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
