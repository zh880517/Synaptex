import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type {
  AnswerRunner,
  GatewayRunner,
  SearchContext,
  SearchHit,
  SearchResponse,
  SectionStore,
  WorkspaceAnswerInput,
  WorkspaceAnswerResult,
  WorkspaceAnswerRunner,
} from './types.js';
import { WorkspaceInputError, validateWorkspaceInput, workspacePathKey } from './workspace/store.js';
import { configureProject, type ProjectConfigureContext, type ProjectConfigureRequest } from './workspace/project-configure.js';
import { packageVersion } from './package-version.js';
import type { HistoryStore } from './service/history.js';

export interface McpServerOptions {
  boundWorkspace?: string;
  gateway: GatewayRunner;
  /** 旧构造参数（MCP 工具面已只保留 synaptex_answer；保留可选以兼容既有调用点）。 */
  sections?: SectionStore;
  answer?: AnswerRunner;
  /** workspace 分支 runner（AnswerService 或独立无 DSH 回退实例）。 */
  workspaceAnswer?: WorkspaceAnswerRunner;
  history?: HistoryStore;
  /** 项目管理工具的可选扩展，用于返回登记摘要并执行目录重定向。 */
  projectDetails?: () => Record<string, unknown>;
  projectSourceAuthorized?: ProjectConfigureContext['sourceAuthorized'];
  projectRedirect?: (input: ProjectConfigureRequest) => unknown | Promise<unknown>;
  projectId?: string;
}

interface FallbackShape {
  query: string;
  degraded: boolean;
  results: Array<Record<string, unknown>>;
  error?: string;
  partial?: boolean;
  sources?: string[];
}

/** 与 HTTP 层同口径的 search context + 强制 federation:false（MCP 不启用记忆工具联邦）。 */
function mcpSearchContext(
  project?: string,
  scopes?: readonly ('project' | 'global')[],
): SearchContext {
  const normalizedProject = typeof project === 'string' ? project.trim() : '';
  const context: SearchContext = { federation: false };
  if (normalizedProject !== '') context.project = normalizedProject;
  if (scopes && scopes.length > 0) context.scopes = [...new Set(scopes)];
  return context;
}

function mapResult(result: SearchHit): Record<string, unknown> {
  return {
    uri: result.uri,
    heading: result.heading,
    ...(result.sectionId ? { sectionId: result.sectionId } : {}),
    ...(result.indexed === false ? { indexed: false } : {}),
    rank: result.rank,
    score: result.score,
    snippet: result.snippet,
    ...(result.source === undefined ? {} : { source: result.source }),
    ...(result.project === undefined ? {} : { project: result.project }),
    ...(result.scope === undefined ? {} : { scope: result.scope }),
  };
}

/** 回退 JSON 固定形状（plan §4.3/§13）：query/degraded/results + 按需 error/partial/sources。 */
function fallbackFrom(
  query: string,
  source: {
    results?: readonly SearchHit[];
    degraded?: boolean;
    error?: string;
    partial?: boolean;
    sources?: string[];
  },
): FallbackShape {
  const results = Array.isArray(source.results) ? source.results : [];
  return {
    query,
    degraded: source.degraded === true,
    results: results.map(mapResult),
    ...(source.error ? { error: source.error } : {}),
    ...(source.partial === true ? { partial: true } : {}),
    ...(source.sources === undefined ? {} : { sources: source.sources }),
  };
}

/**
 * 非 workspace 回退 JSON 只保留 KB 侧错误（冻结 §4.3/§9：不返回 DSH 相关字段/提示）。
 * AnswerService 把 fast/deep（DSH/模型）失败原因拼进 `error`（`fast failed: …; deep failed: …`）；
 * 这里按 `; ` 分段剔除 DSH 侧段，保留 KB 侧段（如 `partialError`/网关故障），结果为空则省略 error。
 */
const DSH_ERROR_SEGMENT = /^(?:fast failed:|deep failed:|fast answer had no supported citations|deep answer had no supported citations|DSH\b)/i;

function kbSideError(error: string | undefined): string | undefined {
  if (typeof error !== 'string' || error.trim() === '') return undefined;
  const kept = error
    .split('; ')
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '' && !DSH_ERROR_SEGMENT.test(segment));
  return kept.length === 0 ? undefined : kept.join('; ').slice(0, 300);
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function jsonResult(payload: FallbackShape) {
  return textResult(JSON.stringify(payload));
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function isWorkspaceInputError(error: unknown): error is Error {
  return error instanceof WorkspaceInputError
    || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'WorkspaceInputError');
}

const answerGuidance = '仅在用户要求查库，或已有上下文和源码不足以确认项目规则、设计依据或跨模块关系时查询。'
  + '优先复用已核实的结论；简单追问、解释刚改的代码、参数调整或整理文档，信息足够时无需调用。只问尚未解决的问题。';

const projectInput = z.strictObject({
  query: z.string(),
  source: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/).optional()
    .describe('可选的工作区文档来源 ID。指定后仅检索该来源，由 DSH 返回答案。'),
  topK: z.number().int().min(1).max(50).optional(),
  workspace: z.string().optional().describe('兼容旧请求，只接受当前项目根目录'),
});

const projectConfigureInput = z.strictObject({
  operation: z.enum(['state', 'status', 'read', 'plan', 'apply', 'confirm', 'redirect-preview', 'redirect-confirm', 'redirect']).optional(),
  action: z.enum(['state', 'status', 'read', 'plan', 'apply', 'confirm', 'redirect-preview', 'redirect-confirm', 'redirect']).optional(),
  config: z.unknown().optional(),
  expectedDigest: z.string().regex(/^[a-f0-9]{16}$/).optional(),
  confirmation: z.string().min(10).max(128).optional(),
  path: z.string().optional(),
  token: z.string().min(10).max(128).optional(),
  digest: z.string().regex(/^[a-f0-9]{16}$/).optional(),
  configDigest: z.string().regex(/^[a-f0-9]{16}$/).optional(),
}).refine(input => input.operation === undefined || input.action === undefined || input.operation === input.action, {
  message: 'operation 与 action 不一致',
});

type Conversation = WorkspaceAnswerInput['conversation'];

/** 只转发宿主的聊天标识。请求号、连接、项目路径都不能代替聊天。 */
function conversation(meta?: Record<string, unknown>): Conversation {
  const valid = (value: unknown): value is string =>
    typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
  if (!valid(meta?.threadId) || (meta.sessionId !== undefined && !valid(meta.sessionId))) return;
  return { threadId: meta.threadId, ...(meta.sessionId !== undefined && { sessionId: meta.sessionId }) };
}

/** 本地代理与绑定项目的 HTTP 接口共用工具描述和严格参数校验。 */
export function createProjectMcpServer(
  answer: (input: z.infer<typeof projectInput>, signal: AbortSignal, chat: Conversation) => Promise<CallToolResult>,
  configure?: (input: ProjectConfigureRequest) => unknown | Promise<unknown>,
  redirect?: (input: ProjectConfigureRequest) => unknown | Promise<unknown>,
): McpServer {
  const server = new McpServer({ name: 'synaptex', version: packageVersion() });
  server.registerTool('synaptex_answer', {
    description: answerGuidance + '工作区已自动绑定，无需传路径。',
    inputSchema: projectInput,
    annotations: { readOnlyHint: true },
  }, (input, extra) => answer(input, extra.signal, conversation(extra._meta)));
  if (configure) {
    server.registerTool('synaptex_project_configure', {
      description: '读取、计划或应用当前绑定工作区的 .synaptex/config.json，也可预览、确认和提交工作区目录重定向。配置写入必须先 plan 再用一次性 confirmation apply，摘要变化会拒绝覆盖。',
      inputSchema: projectConfigureInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    }, async (input) => {
      try {
        const operation = input.operation ?? input.action ?? 'state';
        const handler = operation.startsWith('redirect-') || operation === 'redirect' ? redirect : configure;
        if (!handler) throw new Error('当前 MCP 未装配项目管理操作');
        return textResult(JSON.stringify(await handler(input)));
      } catch (error) {
        return { isError: true, ...textResult(errorMessage(error)) };
      }
    });
  }
  return server;
}

/**
 * 最小 MCP 工具面（plan §4.1）：只保留 `synaptex_answer`。
 * - 正常成功：一个 text block 最终答案正文（纯文本，可 Markdown）；
 * - 内嵌 DSH 不可用/未产出答案（弃权/空/degraded 抽取式兜底/无 backend）：KB 命中 JSON；
 * - 带 workspace：非法路径 isError；成功纯文本；runner 失败/缺失 → 回退 JSON（不携带代码结果/DSH 提示）。
 *
 * 所有日志必须走 stderr；stdout 只承载 MCP JSON-RPC。
 */
export function createMcpServer(options: McpServerOptions): McpServer {
  const root = options.boundWorkspace;
  if (root !== undefined) return createProjectMcpServer((input, _signal, chat) =>
    answerProject(options, root, input, chat), input => configureProject(root, input, {
      ...(options.projectDetails === undefined ? {} : { details: options.projectDetails }),
      ...(options.projectSourceAuthorized === undefined ? {} : { sourceAuthorized: options.projectSourceAuthorized }),
    }), options.projectRedirect);

  const server = new McpServer({ name: 'synaptex', version: packageVersion() });
  server.registerTool(
    'synaptex_answer',
    {
      description: answerGuidance + '传入 workspace 时，有 .synaptex/config.json 的工作区只查该目录配置的文档，其他工作区走知识库和代码查证流程。',
      inputSchema: {
        query: z.string().describe('要回答的问题'),
        workspace: z.string().optional()
          .describe('当前检出目录的根绝对路径。配置了文档索引时，首次调用会在根目录的 .synaptex 下建库并监听变化。'),
        topK: z.number().int().min(1).max(50).optional().describe('候选 section 数，默认 15；带 workspace 时为 KB 候选上限'),
        mode: z.enum(['fast', 'deep', 'auto']).optional().describe('答案模式（仅不传 workspace 的旧流程生效）'),
        project: z.string().optional().describe('检索项目；缺省用服务端默认项目（仅不传 workspace 时生效）'),
        scopes: z.array(z.enum(['project', 'global'])).optional()
          .describe('可见范围，缺省 project+global（仅不传 workspace 时生效）'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, workspace, topK, mode, project, scopes }, extra) => {
      if (workspace !== undefined) {
        return await answerWorkspaceBranch(options, query, workspace, topK, undefined, conversation(extra._meta));
      }
      return await answerNormalBranch(options, query, topK, mode, project, scopes);
    },
  );

  return server;
}

export function answerProject(options: McpServerOptions, root: string,
  { query, topK, workspace, source }: z.infer<typeof projectInput>, chat: Conversation) {
  if (workspace !== undefined) {
    let same = false;
    try { same = workspacePathKey(workspace) === workspacePathKey(root); }
    catch { /* 非绝对路径与其他目录一并拒绝。 */ }
    if (!same) return Promise.resolve({ isError: true, ...textResult('此地址仅能访问绑定的工作区。') });
  }
  return answerWorkspaceBranch({ ...options, boundWorkspace: root }, query, root, topK, source, chat);
}

async function answerWorkspaceBranch(
  options: McpServerOptions,
  query: string,
  workspace: string,
  topK: number | undefined,
  source?: string,
  chat?: Conversation,
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const validation = validateWorkspaceInput(workspace);
  if (!validation.ok) {
    return {
      isError: true,
      content: [{ type: 'text' as const, text: `workspace 参数无效：${validation.message}` }],
    };
  }
  const runner = options.workspaceAnswer;
  const dshUnavailable = () => ({
    isError: true, ...textResult('DSH 未能生成答案，请检查模型设置或稍后重试。'),
  });
  if (runner === undefined) {
    if (source !== undefined) return dshUnavailable();
    // runner 缺失：防御性回退（不进入 KB 检索/不等价旧流程）。
    return jsonResult({ query, degraded: true, results: [] });
  }
  const input: WorkspaceAnswerInput = {
    query,
    workspace: validation.path,
    ...(chat && { conversation: chat }),
    ...(options.boundWorkspace ? { projectBound: true } : {}),
    ...(source === undefined ? {} : { source }),
    ...(topK === undefined ? {} : { topK }),
  };
  let result: WorkspaceAnswerResult;
  try {
    result = await runner.answerWorkspace(input);
  } catch (error) {
    if (isWorkspaceInputError(error)) {
      if (options.boundWorkspace) return { isError: true, ...textResult(error.message) };
      return {
        isError: true,
        content: [{ type: 'text' as const, text: `workspace 参数无效：${error.message}` }],
      };
    }
    if (source !== undefined) return dshUnavailable();
    return jsonResult({ query, degraded: true, results: [] });
  }
  try {
    options.history?.record({
      kind: 'dsh',
      query,
      answer: result.text,
      sources: result.sources,
      latencyMs: result.latencyMs,
      status: result.answered === true ? (result.degraded ? 'degraded' : 'ok') : 'fallback',
      threadId: chat?.threadId,
      sessionId: chat?.sessionId,
      project: options.projectId,
    });
  } catch {
    // 历史写入失败不影响 MCP 回答。
  }
  if (result.answered === true && typeof result.text === 'string' && result.text.trim() !== '') {
    return textResult(result.text);
  }
  if (source !== undefined && result.dshDisabled !== true && result.timedOut !== true) return dshUnavailable();
  return jsonResult(fallbackFrom(result.query || query, {
    results: result.results,
    degraded: result.degraded,
    ...(result.error === undefined ? {} : { error: result.error }),
    ...(result.partial === true ? { partial: true } : {}),
    ...(result.sources === undefined ? {} : { sources: result.sources }),
  }));
}

async function answerNormalBranch(
  options: McpServerOptions,
  query: string,
  topK: number | undefined,
  mode: 'fast' | 'deep' | 'auto' | undefined,
  project: string | undefined,
  scopes: readonly ('project' | 'global')[] | undefined,
): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  const context = mcpSearchContext(project, scopes);
  if (typeof options.answer?.answer === 'function') {
    try {
      const result = await options.answer.answer(query, topK, mode, context);
      try {
        options.history?.record({
          kind: 'ai',
          query,
          answer: result.answer.points.map(point => point.text).join('\n'),
          citations: result.answer.citations,
          latencyMs: result.latencyMs,
          status: result.abstain === undefined ? (result.degraded ? 'degraded' : 'ok') : 'abstained',
          project,
        });
      } catch {
        // 历史写入失败不影响 MCP 回答。
      }
      const points = Array.isArray(result.answer?.points) ? result.answer.points : [];
      const text = points
        .map((point) => (typeof point?.text === 'string' ? point.text : ''))
        .join('\n');
      // D1：只有非空、非 degraded、未弃权且文本非空才算“产出答案”；否则回退 KB JSON。
      const usable = points.length > 0
        && result.degraded !== true
        && result.abstain === undefined
        && text.trim() !== '';
      if (usable) return textResult(text);
      const error = kbSideError(result.error);
      return jsonResult(fallbackFrom(result.query || query, {
        results: result.results,
        degraded: result.degraded,
        ...(error === undefined ? {} : { error }),
        ...(result.partial === true ? { partial: true } : {}),
        ...(result.sources === undefined ? {} : { sources: result.sources }),
      }));
    } catch {
      // answer backend 调用失败：按 DSH 不可用处理，回退 KB 命中。
    }
  }
  try {
    const response = await options.gateway.search(query, topK, context);
    return jsonResult(fallbackFrom(query, response));
  } catch (error) {
    return jsonResult({ query, degraded: true, results: [], error: errorMessage(error) });
  }
}

export async function runMcpStdio(options: McpServerOptions): Promise<McpServer> {
  const server = createMcpServer(options);
  await server.connect(new StdioServerTransport());
  return server;
}
