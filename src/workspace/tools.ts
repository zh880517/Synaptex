import { WORKSPACE_TOOL_TIMEOUT_MS } from '../answer/defaults.js';
/**
 * 内嵌 DSH 的代码工具注册（plan §7.3 / §13 / plan.md §3.5）：
 * `codegraph_search` / `codegraph_read` / `code_grep`。
 *
 * - 由当前请求 `workspace` 闭包绑定，任何工具 parameters 都没有 `workspace`；
 * - 注册条件：codegraph_* 仅 `codeGraphAvailable && codeGraph`；code_grep 恒注册；
 * - execute 先过 ToolState 预算（BUDGET_EXCEEDED），再外层超时保护；backend 失败/超时
 *   对 codegraph 工具调用 `detector.invalidate(workspace, msg)`，返回
 *   `JSON.stringify({error:'CODE_TOOL_ERROR',message})`；任何异常都不向 DSH 抛。
 */
import { defineTool as dshDefineTool } from '@deepseek-ai/dsh-tools';
import type { ToolState } from '../answer/tool-state.js';
import type { CodeGraphBackend, ToolOutcome } from './codegraph.js';
import type { CodeGraphDetector } from './detect.js';
import type { GrepBackend } from './grep.js';

export const CODE_TOOL_NAMES = ['codegraph_search', 'codegraph_read', 'code_grep'] as const;
export type CodeToolName = (typeof CODE_TOOL_NAMES)[number];
export const CODE_TOOL_TIMEOUT_MS = WORKSPACE_TOOL_TIMEOUT_MS;
export const BUDGET_INSTRUCTION = '不要再调用工具；立刻用已获得内容输出最终答案正文。';

export interface CodeToolBinding {
  /** 规范化绝对路径（闭包绑定，不接受 DSH 传 workspace）。 */
  workspace: string;
  state: ToolState;
  detector: Pick<CodeGraphDetector, 'invalidate'>;
  codeGraphAvailable: boolean;
  codeGraph?: CodeGraphBackend;
  grep?: GrepBackend;
  toolTimeoutMs?: number;
  deadlineMs?: number;
  log?: (line: string) => void;
}

export type DefineToolFn = (spec: unknown) => unknown;

function budgetResult(reason: string): string {
  return JSON.stringify({
    error: 'BUDGET_EXCEEDED',
    reason,
    instruction: BUDGET_INSTRUCTION,
  });
}

export function codeToolError(message: string): string {
  return JSON.stringify({ error: 'CODE_TOOL_ERROR', message: String(message).slice(0, 500) });
}

class ToolTimeout extends Error {}

async function withToolTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs)) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ToolTimeout(`${label} timeout after ${timeoutMs}ms`)), Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function textOutput() {
  return {
    schema: { type: 'string' },
    render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
  };
}

/** 注册代码工具到 DSH agentCtx（按当前请求条件；上层按同一条件自行组装 keep-set）。 */
export async function registerCodeTools(
  agentCtx: any,
  binding: CodeToolBinding,
  defineToolFn?: DefineToolFn,
): Promise<void> {
  const tools = agentCtx?.tools;
  if (!tools || typeof tools.register !== 'function') return;
  const define = defineToolFn ?? (dshDefineTool as unknown as DefineToolFn);
  const timeoutMs = binding.toolTimeoutMs ?? CODE_TOOL_TIMEOUT_MS;
  const log = binding.log ?? (() => undefined);

  const failCodeGraph = (message: string): string => {
    try {
      binding.detector.invalidate(binding.workspace, message);
    } catch {
      // 清缓存失败不影响本次错误返回。
    }
    log(`codegraph tool failed (${message}); workspace=${binding.workspace}`);
    return codeToolError(message);
  };

  if (binding.codeGraphAvailable && binding.codeGraph !== undefined) {
    const backend = binding.codeGraph;
    tools.register(define({
      name: 'codegraph_search',
      description: '在 CodeGraph 索引中按关键词/符号名搜索代码，返回紧凑符号指针（name/kind/file/line/endLine），不返回源码。',
      parameters: {
        query: { type: 'string', required: true, description: '搜索关键词或符号名（1..500 字符）' },
        limit: { type: 'number', description: '返回条数，1..20，缺省 8' },
      },
      output: textOutput(),
      async execute(args: Record<string, unknown>): Promise<string> {
        try {
          const gate = binding.state.allowCodegraphSearch();
          if (!gate.ok) return budgetResult(gate.reason);
          const input = (args ?? {}) as { query: string; limit?: number };
          const outcome: ToolOutcome = await withToolTimeout(
            backend.search(binding.workspace, input),
            timeoutMs,
            'codegraph_search',
          );
          if (!outcome.ok) {
            // 参数校验失败不是 CLI 失败：不清 CodeGraph 可用缓存（CR-8）。
            if (outcome.invalid === true) return codeToolError(outcome.message);
            return failCodeGraph(outcome.message);
          }
          return outcome.text;
        } catch (error) {
          if (error instanceof ToolTimeout) return failCodeGraph(error.message);
          return failCodeGraph(error instanceof Error ? error.message : String(error));
        }
      },
    }));

    tools.register(define({
      name: 'codegraph_read',
      description: '读取 CodeGraph 中的符号源码/调用关系，或按文件行范围读取源码。symbol 与 file 至少给一个；offset/limit 仅用于只给 file 的模式。',
      parameters: {
        symbol: { type: 'string', description: '符号名（可选）' },
        file: { type: 'string', description: 'workspace 内相对路径（可选）' },
        offset: { type: 'number', description: '起始行，1..1000000，缺省 1（仅 file 模式）' },
        limit: { type: 'number', description: '最多行数，1..200，缺省 80（仅 file 模式）' },
      },
      output: textOutput(),
      async execute(args: Record<string, unknown>): Promise<string> {
        try {
          const gate = binding.state.allowCodegraphRead();
          if (!gate.ok) return budgetResult(gate.reason);
          const input = (args ?? {}) as { symbol?: string; file?: string; offset?: number; limit?: number };
          const outcome: ToolOutcome = await withToolTimeout(
            backend.read(binding.workspace, input),
            timeoutMs,
            'codegraph_read',
          );
          if (!outcome.ok) {
            if (outcome.invalid === true) return codeToolError(outcome.message);
            return failCodeGraph(outcome.message);
          }
          return outcome.text;
        } catch (error) {
          if (error instanceof ToolTimeout) return failCodeGraph(error.message);
          return failCodeGraph(error instanceof Error ? error.message : String(error));
        }
      },
    }));
  }

  const grep = binding.grep;
  tools.register(define({
    name: 'code_grep',
    description: '在工作区内做字面量、大小写敏感的文本检索，返回匹配行及上下文（JSON）。',
    parameters: {
      pattern: { type: 'string', required: true, description: '字面量搜索文本（大小写敏感）' },
      path: { type: 'string', description: '工作区内相对路径，缺省整个工作区' },
      limit: { type: 'number', description: '最多匹配条数，1..200，缺省 30' },
      contextLines: { type: 'number', description: '匹配行前后上下文行数，0..10，缺省 2' },
    },
    output: textOutput(),
    async execute(args: Record<string, unknown>): Promise<string> {
      try {
        const gate = binding.state.allowCodeGrep();
        if (!gate.ok) return budgetResult(gate.reason);
        if (grep === undefined) return codeToolError('grep backend 未配置');
        const input = (args ?? {}) as { pattern: string; path?: string; limit?: number; contextLines?: number };
        const outcome: ToolOutcome = await withToolTimeout(
          grep.grep(binding.workspace, input, Math.min(Date.now() + timeoutMs, binding.deadlineMs ?? Infinity)),
          timeoutMs,
          'code_grep',
        );
        if (!outcome.ok) return codeToolError(outcome.message);
        return outcome.text;
      } catch (error) {
        if (error instanceof ToolTimeout) return codeToolError(error.message);
        return codeToolError(error instanceof Error ? error.message : String(error));
      }
    },
  }));
}
