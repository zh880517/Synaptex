/**
 * MCP stdio mock 服务器（M1.3-T3 测试用；由 `tests/sources-mcp.test.ts` 以
 * `process.execPath <本文件编译产物>` 起真实子进程）。
 *
 * 环境变量：
 * - `MOCK_MCP_MODE`：`ok`（缺省，返回人读 find 文本）/ `error`（isError:true）/ `hang`（工具永挂）；
 * - `MOCK_MCP_PID_FILE`：可选，写入本进程 pid，供测试断言 `close()` 后子进程确实退出（无泄漏）。
 *
 * 只允许写 `<repo>/.tmp/tests/**` 下的 pid 文件；stdout 只承载 MCP JSON-RPC（不打印任何日志）。
 */
import { writeFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

/** 与测试断言共用同一段合成文本（测试文件里有对应期望值）。 */
export const MOCK_FIND_TEXT = [
  'Found 2 item(s):',
  '',
  '- [memory 76%] viking://user/default/memories/cases/alpha.md',
  '    # alpha 记忆',
  '',
  '## Task Signature',
  '第一条摘要内容。',
  '',
  '- [memory 52%] viking://user/default/memories/entities/beta.md',
  '    # beta 记忆',
  '',
  '第二条摘要内容。',
  '',
  'Use the read tool to expand the URI.',
].join('\n');

const MODE = process.env.MOCK_MCP_MODE ?? 'ok';

function toolResult(): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } | Promise<never> {
  if (MODE === 'error') {
    return { isError: true, content: [{ type: 'text', text: 'mock find failed' }] };
  }
  if (MODE === 'hang') {
    // 永不 resolve：用于验证适配器超时与 close 后子进程退出。
    return new Promise<never>(() => {});
  }
  return { content: [{ type: 'text', text: MOCK_FIND_TEXT }] };
}

const server = new McpServer({ name: 'mock-mcp-memory', version: '0.0.0' });

for (const toolName of ['find', 'search']) {
  server.registerTool(
    toolName,
    {
      description: 'mock 记忆搜索工具（只读）',
      inputSchema: {
        query: z.string(),
        target_uri: z.string().optional(),
        limit: z.number().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async () => toolResult(),
  );
}

const pidFile = process.env.MOCK_MCP_PID_FILE;
if (pidFile) writeFileSync(pidFile, String(process.pid), 'utf8');

const transport = new StdioServerTransport();
await server.connect(transport);
