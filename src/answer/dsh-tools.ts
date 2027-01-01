import { lookup, pointer } from '../kb/pointer.js';
import type { GatewayRunner, SearchContext, SectionStore } from '../types.js';
import { SEARCH_TOPK_CAP } from './defaults.js';
import type { ToolState } from './tool-state.js';
import { registerCodeTools } from '../workspace/tools.js';
import type { CodeGraphBackend } from '../workspace/codegraph.js';
import type { CodeGraphDetector } from '../workspace/detect.js';
import type { GrepBackend } from '../workspace/grep.js';

export interface WorkspaceRegistration {
  workspace: string;
  kbEnabled: boolean;
  kbContext?: SearchContext;
  documentGateway?: GatewayRunner;
  onIncomplete?: () => void;
  useProjectCode?: boolean;
  detector: Pick<CodeGraphDetector, 'invalidate'>;
  codeGraphAvailable: boolean;
  codeGraphBackend?: CodeGraphBackend;
  grepBackend?: GrepBackend;
  deadlineMs?: number;
}

interface ToolBinding {
  gateway?: GatewayRunner;
  sections?: SectionStore;
  context?: SearchContext;
  state?: ToolState;
  workspace?: WorkspaceRegistration;
  log: (line: string) => void;
  toolTimeoutMs: number;
}

/** deep 和已映射工作区共用同一个按请求范围解析的读取器。fast 和未映射工作区不注册 KB 工具。 */
export async function registerDshTools(agentCtx: any, binding: ToolBinding): Promise<void> {
  if (!agentCtx?.tools) return;
  const { state, workspace, log, toolTimeoutMs } = binding;
  const local = workspace?.documentGateway;
  const gateway = local ?? binding.gateway;
  const keep = new Set<string>();
  if (state) {
    const { defineTool } = await import('@deepseek-ai/dsh-tools');
    const context = workspace ? workspace.kbContext : binding.context;
    const kbEnabled = !workspace || (workspace.kbEnabled && context !== undefined);
    // 纯文档模式缺少章节读取器时不提供展开工具，不能借用全局索引。
    const sections = kbEnabled ? gateway?.sectionsFor?.(context) ?? (local ? undefined : binding.sections) : undefined;
    const budgetResult = (reason: string): string => JSON.stringify({
      error: 'BUDGET_EXCEEDED',
      reason,
      instruction: workspace
        ? '不要再调用工具；立刻用已获得内容输出最终答案正文。'
        : '不要再调用工具；立刻用已经获得的内容输出最终 JSON 答案。',
    });
    if (kbEnabled && gateway) {
      agentCtx.tools.register(defineTool({
        name: 'knowledge_search',
        description: workspace
          ? '搜索知识库章节，返回 uri、heading 与短片段；需要更多内容时再用 knowledge_expand。'
          : '搜索战斗代码知识库的章节，返回 uri、heading 与短片段。需要更多内容时再用 knowledge_expand；相同 query 和 topK 重复调用会命中缓存。',
        parameters: {
          query: { type: 'string', required: true, description: '搜索问题' },
          topK: { type: 'number', description: `返回条数，1~${SEARCH_TOPK_CAP}，缺省 8` },
        },
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args: { query: string; topK?: number }): Promise<string> {
          const topK = clampSearchTopK(args.topK);
          const cachedResult = state.cachedSearch(args.query, topK);
          if (cachedResult !== undefined) {
            log(`knowledge_search(${args.query}) -> cache hit`);
            return cachedSearchPayload(cachedResult);
          }
          const gate = state.allowSearch();
          if (!gate.ok) {
            workspace?.onIncomplete?.();
            log(`knowledge_search blocked: ${gate.reason}`);
            return budgetResult(gate.reason);
          }
          const response = await withToolTimeout(
            gateway.search(args.query, topK, context),
            toolTimeoutMs,
            'knowledge_search',
          ).catch((error) => {
            workspace?.onIncomplete?.();
            if (error instanceof ToolTimeoutError) return undefined;
            throw error;
          });
          if (!response) {
            log(`knowledge_search(${args.query}, topK=${topK}) -> TOOL_TIMEOUT`);
            return toolTimeoutResult(!!workspace);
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
          if (response.degraded || response.partial || response.error) workspace?.onIncomplete?.();
          if (shouldCacheSearch({
            degraded: response.degraded,
            partial: response.partial,
            error: response.error,
            resultCount: response.results.length,
          })) state.cacheSearch(args.query, topK, payload);
          return payload;
        },
      }));
      keep.add('knowledge_search');
    }
    if (sections) {
      agentCtx.tools.register(defineTool({
        name: 'knowledge_expand',
        description: '按 uri + heading 展开一个 KB 章节的完整正文（最长 6000 字）。同一 section 已展开过会返回 ALREADY_EXPANDED。',
        parameters: {
          uri: { type: 'string', required: true, description: '完整复制搜索返回的章节 URI，保留原协议和编码' },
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
            workspace?.onIncomplete?.();
            log(`knowledge_expand blocked: ${gate.reason}`);
            return budgetResult(gate.reason);
          }
          let timedOut = false;
          const section = await withToolTimeout(
            Promise.resolve().then(() => lookup(sections, args.uri, args.heading)),
            toolTimeoutMs,
            'knowledge_expand',
          ).catch((error) => {
            workspace?.onIncomplete?.();
            if (error instanceof ToolTimeoutError) {
              timedOut = true;
              return undefined;
            }
            throw error;
          });
          if (timedOut) {
            log(`knowledge_expand(${args.uri}#${args.heading}) -> TOOL_TIMEOUT`);
            return toolTimeoutResult(!!workspace);
          }
          log(`knowledge_expand(${args.uri}#${args.heading}) -> ${section ? 'ok' : 'NOT_FOUND'}`);
          if (!section) {
            workspace?.onIncomplete?.();
            return 'NOT_FOUND';
          }
          const text = section.text.slice(0, 6000);
          state.cacheSection(args.uri, args.heading, text);
          return text;
        },
      }));
      keep.add('knowledge_expand');
    }
    if (workspace && (!local || workspace.useProjectCode)) {
      if (workspace.codeGraphAvailable && workspace.codeGraphBackend) {
        keep.add('codegraph_search');
        keep.add('codegraph_read');
      }
      keep.add('code_grep');
      await registerCodeTools(agentCtx, {
        workspace: workspace.workspace,
        state,
        detector: workspace.detector,
        codeGraphAvailable: workspace.codeGraphAvailable,
        codeGraph: workspace.codeGraphBackend,
        grep: workspace.grepBackend,
        toolTimeoutMs,
        deadlineMs: workspace.deadlineMs,
        log,
      }, defineTool as unknown as (spec: unknown) => unknown);
    }
  }
  // dsh-tools 0.4 exposes the public registry view through getAll().
  const definitions = typeof agentCtx.tools.getAll === 'function'
    ? agentCtx.tools.getAll()
    : [];
  const names = definitions
    .map((definition: any) => String(definition?.name ?? definition?.definition?.name ?? ''))
    .filter((name: string) => name && !keep.has(name));
  if (names.length > 0) {
    agentCtx.tools.restrict({ deny: names });
    log(`restricted ${names.length} global tools${workspace ? ' (workspace mode)' : state ? '' : ' (fast mode)'}`);
  }
}

/** knowledge_search 的 topK 收敛：缺省 8，范围 1~10。 */
export function clampSearchTopK(value: number | undefined): number {
  const requested = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 8;
  return Math.max(1, Math.min(SEARCH_TOPK_CAP, requested));
}

/** 工具超时给 agent 的返回值：转成 JSON 提示收口，不把异常抛给 agent。 */
export function toolTimeoutResult(workspace = false): string {
  return JSON.stringify({
    error: 'TOOL_TIMEOUT',
    instruction: workspace
      ? '工具调用超时，不要重试同一调用；用已经获得的内容立刻输出最终答案正文。'
      : '工具调用超时，不要重试同一调用；用已经获得的内容立刻输出最终 JSON 答案。',
  });
}

/** 只有完整、健康且非空的检索结果可写本次回答缓存。 */
export function shouldCacheSearch(response: {
  degraded: boolean;
  partial?: boolean;
  error?: string;
  resultCount: number;
}): boolean {
  return response.degraded === false
    && response.partial !== true
    && response.error === undefined
    && response.resultCount > 0;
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
  if (!Number.isFinite(timeoutMs)) return promise;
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
