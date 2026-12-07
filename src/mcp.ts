import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { AnswerRunner, GatewayRunner, SearchContext, SectionStore } from './types.js';

export interface McpServerOptions {
  gateway: GatewayRunner;
  sections: SectionStore;
  answer?: AnswerRunner;
}

/** 与 HTTP 层同口径的 project/scopes/federation → SearchContext；都未提供时返回 undefined。 */
function toSearchContext(
  project?: string,
  scopes?: readonly ('project' | 'global')[],
  federation?: boolean,
): SearchContext | undefined {
  const normalizedProject = typeof project === 'string' ? project.trim() : '';
  if (!normalizedProject && (!scopes || scopes.length === 0) && federation === undefined) return undefined;
  return {
    ...(normalizedProject ? { project: normalizedProject } : {}),
    ...(scopes && scopes.length > 0 ? { scopes: [...new Set(scopes)] } : {}),
    ...(federation === undefined ? {} : { federation }),
  };
}

/**
 * 最小 MCP 工具面：
 * - synaptex_search：章节指针；
 * - synaptex_answer：最小关键点 + 指针；
 * - synaptex_expand：按 uri+heading 读正文。
 *
 * 所有日志必须走 stderr；stdout 只承载 MCP JSON-RPC。
 */
export function createMcpServer(options: McpServerOptions): McpServer {
  const server = new McpServer({ name: 'synaptex', version: '0.1.0' });

  server.registerTool(
    'synaptex_search',
    {
      description: '检索战斗代码知识库，返回最相关的 KB 章节指针（uri + heading + snippet），不返回长文。',
      inputSchema: {
        query: z.string().describe('要检索的问题或关键词'),
        topK: z.number().int().min(1).max(50).optional().describe('返回条数，默认 5'),
        project: z.string().optional().describe('检索项目；缺省用服务端默认项目'),
        scopes: z.array(z.enum(['project', 'global'])).optional()
          .describe('可见范围，缺省 project+global'),
        federation: z.boolean().optional()
          .describe('本次是否启用记忆工具联邦；缺省跟随服务端配置（默认关闭）'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, topK, project, scopes, federation }) => {
      const response = await options.gateway.search(
        query,
        topK,
        toSearchContext(project, scopes, federation),
      );
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            query,
            degraded: response.degraded,
            // 归属字段只在多 source 检索时存在于 SearchHit；单 source 输出保持旧形状。
            results: response.results.map((result) => ({
              uri: result.uri,
              heading: result.heading,
              rank: result.rank,
              score: result.score,
              snippet: result.snippet,
              ...(result.source === undefined ? {} : { source: result.source }),
              ...(result.project === undefined ? {} : { project: result.project }),
              ...(result.scope === undefined ? {} : { scope: result.scope }),
            })),
            ...(response.error ? { error: response.error } : {}),
            ...(response.partial ? { partial: true } : {}),
            ...(response.sources ? { sources: response.sources } : {}),
            // M1.3：仅联邦实际开启时 wrapper 才写这两个可选字段；关闭态键集逐字不变。
            ...(response.toolRefs === undefined ? {} : { toolRefs: response.toolRefs }),
            ...(response.federation === undefined ? {} : { federation: response.federation }),
          }),
        }],
      };
    },
  );

  server.registerTool(
    'synaptex_answer',
    {
      description: '生成最少最关键点的答案（1~5 条，带 KB section citations），用于降低 Agent 上下文占用。',
      inputSchema: {
        query: z.string().describe('要回答的问题'),
        topK: z.number().int().min(1).max(50).optional().describe('候选 section 数，默认 15'),
        mode: z.enum(['fast', 'deep', 'auto']).optional().describe('答案模式，默认 auto'),
        project: z.string().optional().describe('检索项目；缺省用服务端默认项目'),
        scopes: z.array(z.enum(['project', 'global'])).optional()
          .describe('可见范围，缺省 project+global'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, topK, mode, project, scopes }) => {
      if (!options.answer) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'answer backend 未配置：需要 LITLLM_API_KEY 与 DSH 依赖' }],
        };
      }
      const result = await options.answer.answer(query, topK, mode, toSearchContext(project, scopes));
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            query: result.query,
            answer: result.answer,
            results: result.results.map((item) => ({
              uri: item.uri,
              heading: item.heading,
              rank: item.rank,
              ...(item.source === undefined ? {} : { source: item.source }),
              ...(item.project === undefined ? {} : { project: item.project }),
              ...(item.scope === undefined ? {} : { scope: item.scope }),
            })),
            mode: result.mode,
            degraded: result.degraded,
            ...(result.error ? { error: result.error } : {}),
          }),
        }],
      };
    },
  );

  server.registerTool(
    'synaptex_expand',
    {
      description: '按 uri + heading 展开一个 KB 章节的完整正文（最长 6000 字）。',
      inputSchema: {
        uri: z.string().describe('KB section 的 viking:// uri'),
        heading: z.string().describe('章节标题原文'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ uri, heading }) => {
      const section = options.sections.getSections(uri)?.find((item) => item.heading === heading);
      if (!section) {
        return { isError: true, content: [{ type: 'text', text: `section not found: ${uri}#${heading}` }] };
      }
      return { content: [{ type: 'text', text: section.text.slice(0, 6000) }] };
    },
  );

  return server;
}

export async function runMcpStdio(options: McpServerOptions): Promise<McpServer> {
  const server = createMcpServer(options);
  await server.connect(new StdioServerTransport());
  return server;
}
