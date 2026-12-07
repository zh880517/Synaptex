/**
 * MCP 记忆适配器测试（M1.3-T3）。
 *
 * 覆盖（plan §4.3 测试清单）：
 * 1) in-memory MCP Server + InMemoryTransport：人读文本解析、结构化 content、JSON 文本、
 *    工具名/参数、scopeMap/default targetUri、空结果、文本容错、isError、超时、连接复用、
 *    close 幂等、连接断开后下一次调用重连；
 * 2) 真实 stdio 子进程（`tests/helpers/mock-mcp-server-stdio.ts` 编译产物）：
 *    正常解析、isError、挂起超时、close 后子进程退出（pid 文件 + `process.kill(pid, 0)` 断言无泄漏）。
 *
 * 不依赖真实 OpenViking；不触网（in-memory）或只起本仓库内 mock 子进程；
 * 临时目录只用 `tests/helpers/tmp.ts` 的 `makeTempDir/cleanupTempDir`。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { McpMemorySource } from '../src/sources/mcp-memory.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

/** 与 `tests/helpers/mock-mcp-server-stdio.ts` 的 MOCK_FIND_TEXT 同一段合成文本（两处各留一份，避免 helper 反向依赖测试）。 */
const FIND_TEXT = [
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

const ALPHA_URI = 'viking://user/default/memories/cases/alpha.md';
const BETA_URI = 'viking://user/default/memories/entities/beta.md';
const PEER_MEMORIES = 'viking://user/default/peers/synaptex/memories';
const DEFAULT_TARGET = 'viking://user/default/memories';
const STDIO_HELPER = fileURLToPath(new URL('./helpers/mock-mcp-server-stdio.js', import.meta.url));

interface FakeCall {
  name: string;
  args: Record<string, unknown>;
}

type FakeHandler = (call: FakeCall) => CallToolResult | Promise<CallToolResult>;

interface FakeMcpServer {
  server: McpServer;
  clientTransport: InMemoryTransport;
  calls: FakeCall[];
  readonly initCount: number;
  start(): Promise<void>;
  close(): Promise<void>;
}

/** 起一个 in-memory MCP server；注册 find/search（默认 find），handler 决定每次调用的结果。 */
function createFakeMcpServer(handler: FakeHandler, toolNames: readonly string[] = ['find']): FakeMcpServer {
  const calls: FakeCall[] = [];
  let initCount = 0;
  const server = new McpServer({ name: 'mock-memory', version: '0.0.0' });
  // Server 在收到 initialized 通知时回调；用于断言“两次 search 只握手一次”。
  server.server.oninitialized = () => {
    initCount += 1;
  };
  for (const toolName of toolNames) {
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
      async (args) => {
        const call: FakeCall = { name: toolName, args: args as Record<string, unknown> };
        calls.push(call);
        return await handler(call);
      },
    );
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  return {
    server,
    clientTransport,
    calls,
    get initCount() {
      return initCount;
    },
    async start() {
      await server.connect(serverTransport);
    },
    async close() {
      try {
        await server.close();
      } catch {
        // 适配器 close()/断链后再次关闭可能已无 transport；测试收尾不因重复关闭失败。
      }
    },
  };
}

/** transportFactory：每次惰性连接都新建 server 对并优先起 server 侧，返回 client 侧 transport。 */
function fakeFactory(
  handler: FakeHandler,
  servers: FakeMcpServer[],
  toolNames: readonly string[] = ['find'],
): () => Promise<Transport> {
  return async () => {
    const fake = createFakeMcpServer(handler, toolNames);
    servers.push(fake);
    await fake.start();
    return fake.clientTransport;
  };
}

function textHandler(text: string): FakeHandler {
  return () => ({ content: [{ type: 'text', text }] });
}

async function closeServers(servers: readonly FakeMcpServer[]): Promise<void> {
  for (const server of servers) await server.close();
}

interface FakeHttpMcpServer {
  url: string;
  calls: FakeCall[];
  initCount(): number;
  close(): Promise<void>;
}

function readRequestBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text === '') {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/** 真起 streamable HTTP MCP server（127.0.0.1:0），用于覆盖适配器 `url` 原生 transport 路径。 */
async function startHttpFakeMcpServer(handler: FakeHandler): Promise<FakeHttpMcpServer> {
  const calls: FakeCall[] = [];
  let initCount = 0;
  const server = new McpServer({ name: 'mock-memory-http', version: '0.0.0' });
  server.server.oninitialized = () => {
    initCount += 1;
  };
  server.registerTool(
    'find',
    {
      description: 'mock 记忆搜索工具（只读）',
      inputSchema: {
        query: z.string(),
        target_uri: z.string().optional(),
        limit: z.number().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const call: FakeCall = { name: 'find', args: args as Record<string, unknown> };
      calls.push(call);
      return await handler(call);
    },
  );
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await server.connect(transport);
  const httpServer = createServer((req, res) => {
    void (async () => {
      try {
        const body = await readRequestBody(req);
        await transport.handleRequest(req, res, body);
      } catch {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'mock http mcp error' }, id: null }));
        } else {
          res.end();
        }
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    httpServer.close();
    throw new Error('mock MCP HTTP server 未拿到端口');
  }
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    calls,
    initCount() {
      return initCount;
    },
    async close() {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
      try {
        await server.close();
      } catch {
        // 适配器 close 后可能已关闭；收尾不因重复关闭失败。
      }
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForFile(file: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (existsSync(file)) {
      const content = readFileSync(file, 'utf8').trim();
      if (content !== '') return content;
    }
    if (Date.now() > deadline) assert.fail(`等待文件超时（${timeoutMs}ms）: ${file}`);
    await delay(25);
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!isProcessAlive(pid)) return;
    if (Date.now() > deadline) assert.fail(`子进程 ${pid} 在 ${timeoutMs}ms 内未退出（疑似句柄/进程泄漏）`);
    await delay(50);
  }
}

function expectedAlpha(project?: string): Record<string, unknown> {
  return {
    toolId: 'ovmem',
    entryId: ALPHA_URI,
    title: 'alpha 记忆',
    snippet: '# alpha 记忆 ## Task Signature 第一条摘要内容。',
    score: 0.76,
    ...(project === undefined ? {} : { project }),
  };
}

function expectedBeta(project?: string): Record<string, unknown> {
  return {
    toolId: 'ovmem',
    entryId: BETA_URI,
    title: 'beta 记忆',
    snippet: '# beta 记忆 第二条摘要内容。',
    score: 0.52,
    ...(project === undefined ? {} : { project }),
  };
}

// ---------------------------------------------------------------------------
// 文本 / 结构化解析（in-memory，零网络）
// ---------------------------------------------------------------------------

test('MCP 文本解析：人读 find 文本 → ToolHit 字段逐项断言（scopeMap 命中继承 project，参数正确）', async () => {
  const servers: FakeMcpServer[] = [];
  const source = new McpMemorySource({
    id: 'ovmem',
    tool: 'find',
    scopeMap: { synaptex: PEER_MEMORIES },
    transportFactory: fakeFactory(textHandler(FIND_TEXT), servers),
  });
  try {
    const hits = await source.search('M1.2 多 source 实现', { project: 'synaptex', limit: 2, timeoutMs: 800 });
    assert.equal(servers.length, 1, '首次 search 应惰性连接一次');
    assert.deepEqual(hits, [expectedAlpha('synaptex'), expectedBeta('synaptex')]);
    // 真正传给 MCP 工具的参数：query / target_uri（scopeMap 映射根）/ limit。
    assert.deepEqual(servers[0]?.calls, [
      { name: 'find', args: { query: 'M1.2 多 source 实现', target_uri: PEER_MEMORIES, limit: 2 } },
    ]);
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

test('MCP 默认 targetUri：scopeMap 未命中时用默认目标，命中条目不回填 project', async () => {
  const servers: FakeMcpServer[] = [];
  const source = new McpMemorySource({
    id: 'ovmem',
    targetUri: DEFAULT_TARGET,
    scopeMap: { other: 'viking://user/default/other' },
    transportFactory: fakeFactory(textHandler(FIND_TEXT), servers),
  });
  try {
    const hits = await source.search('记忆', { project: 'synaptex', limit: 3, timeoutMs: 800 });
    assert.deepEqual(hits, [expectedAlpha(), expectedBeta()]);
    assert.deepEqual(servers[0]?.calls, [
      { name: 'find', args: { query: '记忆', target_uri: DEFAULT_TARGET, limit: 3 } },
    ]);
    // 默认 targetUri 不归因 project（plan Q5：只有 scopeMap 命中才继承请求 project）。
    for (const hit of hits) assert.equal('project' in hit, false);
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

test('MCP 结构化 content：structuredContent.results 优先于不可解析文本', async () => {
  const servers: FakeMcpServer[] = [];
  const handler: FakeHandler = () => ({
    // 若结构化字段被忽略，这段文本会解析失败 → 断言能证明结构化优先。
    content: [{ type: 'text', text: 'structured-only payload without find text' }],
    structuredContent: {
      results: [{
        uri: 'viking://user/default/memories/json/nested.md',
        score: 0.91,
        abstract: '# JSON 条目\n\n结构化摘要。',
      }],
    },
  });
  const source = new McpMemorySource({
    id: 'ovmem',
    targetUri: DEFAULT_TARGET,
    transportFactory: fakeFactory(handler, servers),
  });
  try {
    const hits = await source.search('结构化', { limit: 1, timeoutMs: 800 });
    assert.deepEqual(hits, [{
      toolId: 'ovmem',
      entryId: 'viking://user/default/memories/json/nested.md',
      title: 'JSON 条目',
      snippet: '# JSON 条目 结构化摘要。',
      score: 0.91,
    }]);
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

test('MCP JSON 文本：content text 为 {"results":[...]} 时兼容解析（防代理/升级差异）', async () => {
  const servers: FakeMcpServer[] = [];
  const payload = {
    results: [{
      uri: 'viking://user/default/memories/json/text.md',
      score: 0.61,
      abstract: '# 文本 JSON\n\n来自文本 JSON。',
    }],
  };
  const source = new McpMemorySource({
    id: 'ovmem',
    targetUri: DEFAULT_TARGET,
    transportFactory: fakeFactory(textHandler(JSON.stringify(payload)), servers),
  });
  try {
    const hits = await source.search('json', { limit: 2, timeoutMs: 800 });
    assert.deepEqual(hits, [{
      toolId: 'ovmem',
      entryId: 'viking://user/default/memories/json/text.md',
      title: '文本 JSON',
      snippet: '# 文本 JSON 来自文本 JSON。',
      score: 0.61,
    }]);
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

test('MCP 工具名可配：tool=search → server 收到 search 工具与 query/target_uri/limit', async () => {
  const servers: FakeMcpServer[] = [];
  const source = new McpMemorySource({
    id: 'dshmem',
    tool: 'search',
    targetUri: DEFAULT_TARGET,
    transportFactory: fakeFactory(textHandler(FIND_TEXT), servers, ['find', 'search']),
  });
  try {
    const hits = await source.search('可配工具名', { limit: 2, timeoutMs: 800 });
    assert.equal(hits.length, 2);
    assert.deepEqual(servers[0]?.calls, [
      { name: 'search', args: { query: '可配工具名', target_uri: DEFAULT_TARGET, limit: 2 } },
    ]);
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

test('MCP url：streamable HTTP MCP 端点（真实 HTTP server）解析成功，两次 search 复用单连接', async () => {
  const http = await startHttpFakeMcpServer(textHandler(FIND_TEXT));
  const source = new McpMemorySource({
    id: 'ovmem',
    url: http.url,
    targetUri: DEFAULT_TARGET,
    timeoutMs: 8_000,
  });
  try {
    const first = await source.search('HTTP 第一次', { limit: 2, timeoutMs: 8_000 });
    const second = await source.search('HTTP 第二次', { limit: 2, timeoutMs: 8_000 });
    assert.deepEqual(first, [expectedAlpha(), expectedBeta()]);
    assert.deepEqual(second, [expectedAlpha(), expectedBeta()]);
    assert.deepEqual(http.calls, [
      { name: 'find', args: { query: 'HTTP 第一次', target_uri: DEFAULT_TARGET, limit: 2 } },
      { name: 'find', args: { query: 'HTTP 第二次', target_uri: DEFAULT_TARGET, limit: 2 } },
    ]);
    assert.equal(http.initCount(), 1, '两次 search 复用同一个 HTTP MCP 会话/Client');
    await source.close();
    await source.close(); // 幂等：HTTP transport 无子进程，重复 close 不抛
  } finally {
    await source.close();
    await http.close();
  }
});

test('MCP 无 target：scopeMap 未命中且无 targetUri → 返回空且零连接零请求', async () => {
  const servers: FakeMcpServer[] = [];
  const source = new McpMemorySource({
    id: 'ovmem',
    scopeMap: { other: 'viking://user/default/other' },
    transportFactory: fakeFactory(textHandler(FIND_TEXT), servers),
  });
  try {
    const hits = await source.search('记忆', { project: 'synaptex', limit: 2, timeoutMs: 800 });
    assert.deepEqual(hits, []);
    assert.equal(servers.length, 0, '无适用 target 时不得建立连接');
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

test('MCP scopeMap 原型键防御（S-2）：project=__proto__/constructor/toString 不命中 → 返回空且零连接零请求', async () => {
  for (const project of ['__proto__', 'constructor', 'toString']) {
    const servers: FakeMcpServer[] = [];
    const source = new McpMemorySource({
      id: 'ovmem',
      scopeMap: { synaptex: PEER_MEMORIES },
      transportFactory: fakeFactory(textHandler(FIND_TEXT), servers),
    });
    try {
      assert.deepEqual(
        await source.search('原型键', { project, limit: 2, timeoutMs: 800 }),
        [],
        `project=${project} 应返回空结果（不得命中 Object.prototype 成员）`,
      );
      assert.equal(servers.length, 0, `project=${project} 不得建立连接/发起请求`);
    } finally {
      await source.close();
      await closeServers(servers);
    }
  }
});

test('MCP 连接错误脱敏（S-1）：URL 凭据被替换为 ***、不回显 secret/完整 URL', async () => {
  const password = 's3cr3t-token';
  const username = 'alice';
  const source = new McpMemorySource({
    id: 'ovmem',
    url: `http://${username}:${password}@127.0.0.1:1/mcp`,
    targetUri: DEFAULT_TARGET,
    timeoutMs: 1_500,
  });
  try {
    await assert.rejects(source.search('脱敏', { limit: 1, timeoutMs: 1_500 }), (error: unknown) => {
      assert.equal(error instanceof Error, true);
      const message = (error as Error).message;
      assert.match(message, /^MCP 连接失败: /);
      assert.equal(message.includes(password), false, '不得回显密码');
      assert.equal(message.includes(username), false, '不得回显用户名');
      assert.match(message, /\*\*\*/, 'userinfo 应替换为 ***');
      assert.equal(message.includes('/mcp'), false, '不得回显完整 URL 路径');
      assert.match(message, /127\.0\.0\.1/, '仅保留脱敏后的 origin 供诊断');
      return true;
    });
  } finally {
    await source.close();
  }
});

test('MCP 调用错误脱敏（S-1）：transport 错误文本中的 URL 凭据不进入源级错误', async () => {
  const password = 's3cr3t-token';
  const username = 'alice';
  const source = new McpMemorySource({
    id: 'ovmem',
    targetUri: DEFAULT_TARGET,
    transportFactory: () => {
      throw new Error(`connect failed: http://${username}:${password}@127.0.0.1:1/mcp?token=leak`);
    },
  });
  try {
    await assert.rejects(source.search('脱敏', { limit: 1, timeoutMs: 800 }), (error: unknown) => {
      const message = (error as Error).message;
      assert.match(message, /^MCP 连接失败: /);
      assert.equal(message.includes(password), false, '不得回显密码');
      assert.equal(message.includes(username), false, '不得回显用户名');
      assert.equal(message.includes('token=leak'), false, '不得回显 query 参数');
      assert.match(message, /http:\/\/\*\*\*@127\.0\.0\.1:1/, '保留半脱敏 origin');
      return true;
    });
  } finally {
    await source.close();
  }
});

test('MCP 空结果：空 content 与 Found 0 item(s) 都返回 [] 不报错', async () => {
  const servers: FakeMcpServer[] = [];
  let mode: 'empty' | 'zero' = 'empty';
  const handler: FakeHandler = () => {
    if (mode === 'empty') return { content: [] };
    return { content: [{ type: 'text', text: 'Found 0 item(s):\n\n' }] };
  };
  const source = new McpMemorySource({
    id: 'ovmem',
    targetUri: DEFAULT_TARGET,
    transportFactory: fakeFactory(handler, servers),
  });
  try {
    assert.deepEqual(await source.search('空', { limit: 2, timeoutMs: 800 }), []);
    mode = 'zero';
    assert.deepEqual(await source.search('零条', { limit: 2, timeoutMs: 800 }), []);
    assert.equal(servers.length, 1, '两次 search 复用同一连接');
    assert.equal(servers[0]?.initCount, 1);
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

test('MCP 文本容错：未知格式 / 声明条数不一致 → 抛源级错误（不返回半成品）', async () => {
  const servers: FakeMcpServer[] = [];
  let mode: 'unknown' | 'mismatch' = 'unknown';
  const handler: FakeHandler = () => {
    if (mode === 'unknown') return { content: [{ type: 'text', text: 'proxy output without any find items' }] };
    // 声明 2 条但只给 1 条：格式漂移的半截输出应显式报错，由 Federation 降级。
    return { content: [{ type: 'text', text: `Found 2 item(s):\n\n- [memory 76%] ${ALPHA_URI}\n    # alpha 记忆` }] };
  };
  const source = new McpMemorySource({
    id: 'ovmem',
    targetUri: DEFAULT_TARGET,
    transportFactory: fakeFactory(handler, servers),
  });
  try {
    await assert.rejects(
      source.search('未知格式', { limit: 2, timeoutMs: 800 }),
      /MCP 返回无法解析的文本/,
    );
    mode = 'mismatch';
    await assert.rejects(
      source.search('条数不一致', { limit: 2, timeoutMs: 800 }),
      /MCP 返回条数不一致：期望 2 条，实际解析 1 条/,
    );
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

test('MCP isError：抛工具错误文本，连接保留（下一次调用不重连）', async () => {
  const servers: FakeMcpServer[] = [];
  let first = true;
  const handler: FakeHandler = () => {
    if (first) {
      first = false;
      return { isError: true, content: [{ type: 'text', text: 'mock find failed' }] };
    }
    return { content: [{ type: 'text', text: FIND_TEXT }] };
  };
  const source = new McpMemorySource({
    id: 'ovmem',
    targetUri: DEFAULT_TARGET,
    transportFactory: fakeFactory(handler, servers),
  });
  try {
    await assert.rejects(
      source.search('失败', { limit: 2, timeoutMs: 800 }),
      /MCP 工具返回错误: mock find failed/,
    );
    const hits = await source.search('恢复', { limit: 2, timeoutMs: 800 });
    assert.equal(hits.length, 2);
    assert.equal(servers.length, 1, 'isError 不是连接错误，不应重建连接');
    assert.equal(servers[0]?.calls.length, 2);
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

// ---------------------------------------------------------------------------
// 生命周期：超时 / 复用 / close 幂等 / 断链重连
// ---------------------------------------------------------------------------

test('MCP 超时：挂起工具 → timeout after 80ms 且真实耗时 <800ms；下一次调用重连成功', async () => {
  const servers: FakeMcpServer[] = [];
  let calls = 0;
  const handler: FakeHandler = () => {
    calls += 1;
    if (calls === 1) return new Promise<CallToolResult>(() => {});
    return { content: [{ type: 'text', text: FIND_TEXT }] };
  };
  const source = new McpMemorySource({
    id: 'ovmem',
    // 构造缺省 800，但本次调用显式 80ms。
    targetUri: DEFAULT_TARGET,
    transportFactory: fakeFactory(handler, servers),
  });
  try {
    const started = performance.now();
    await assert.rejects(
      source.search('挂起', { limit: 2, timeoutMs: 80 }),
      /timeout after 80ms \(ovmem\)/,
    );
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 800, `超时应快速返回（实际 ${Math.round(elapsed)}ms）`);

    const hits = await source.search('恢复', { limit: 2, timeoutMs: 800 });
    assert.equal(hits.length, 2);
    assert.equal(servers.length, 2, '超时后丢弃 Client，下一次调用重新连接');
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

test('MCP 复用与 close 幂等：两次 search 单连接单握手；close 两次不抛；关后再 search 重连', async () => {
  const servers: FakeMcpServer[] = [];
  const source = new McpMemorySource({
    id: 'ovmem',
    targetUri: DEFAULT_TARGET,
    transportFactory: fakeFactory(textHandler(FIND_TEXT), servers),
  });
  try {
    const first = await source.search('第一次', { limit: 2, timeoutMs: 800 });
    const second = await source.search('第二次', { limit: 2, timeoutMs: 800 });
    assert.equal(first.length, 2);
    assert.equal(second.length, 2);
    assert.equal(servers.length, 1, '单 Client 复用');
    assert.equal(servers[0]?.initCount, 1, '两次 search 只握手一次');
    assert.equal(servers[0]?.calls.length, 2);

    await source.close();
    await source.close(); // 幂等：重复 close 不抛

    const afterReopen = await source.search('关闭后', { limit: 2, timeoutMs: 800 });
    assert.equal(afterReopen.length, 2);
    assert.equal(servers.length, 2, 'close() 后再次 search 懒连接');
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

test('MCP 断链：连接错误本次抛出，下一次调用重连一次并恢复', async () => {
  const servers: FakeMcpServer[] = [];
  const source = new McpMemorySource({
    id: 'ovmem',
    targetUri: DEFAULT_TARGET,
    transportFactory: fakeFactory(textHandler(FIND_TEXT), servers),
  });
  try {
    assert.equal((await source.search('在线', { limit: 2, timeoutMs: 800 })).length, 2);
    assert.equal(servers.length, 1);

    // 模拟传输断开（HTTP 会话关闭 / stdio 子进程退出）：关闭 server 侧传输。
    await servers[0]?.close();

    await assert.rejects(
      source.search('断链', { limit: 2, timeoutMs: 800 }),
      /MCP 调用失败:/,
    );
    const recovered = await source.search('重连', { limit: 2, timeoutMs: 800 });
    assert.equal(recovered.length, 2);
    assert.equal(servers.length, 2, '丢弃旧 Client 后下一次调用重连（不是无限重试）');
  } finally {
    await source.close();
    await closeServers(servers);
  }
});

// ---------------------------------------------------------------------------
// 真实 stdio 子进程：解析 / isError / 超时 / close 后子进程退出（无泄漏）
// ---------------------------------------------------------------------------

test('MCP stdio：真实子进程解析 find 文本；close 幂等且子进程退出（无泄漏）', async () => {
  assert.ok(existsSync(STDIO_HELPER), `缺少编译后的 stdio mock server: ${STDIO_HELPER}`);
  const tempDir = makeTempDir('mcp-stdio-ok-');
  const pidFile = path.join(tempDir, 'server.pid');
  const source = new McpMemorySource({
    id: 'ovmem',
    command: process.execPath,
    args: [STDIO_HELPER],
    env: { MOCK_MCP_MODE: 'ok', MOCK_MCP_PID_FILE: pidFile },
    targetUri: DEFAULT_TARGET,
    timeoutMs: 8_000,
  });
  let pid: number | undefined;
  try {
    const hits = await source.search('stdio 正常', { limit: 2, timeoutMs: 8_000 });
    assert.deepEqual(hits, [expectedAlpha(), expectedBeta()]);

    pid = Number(await waitForFile(pidFile, 5_000));
    assert.ok(Number.isInteger(pid) && pid > 0, `pid 文件内容非法: ${String(pid)}`);
    assert.notEqual(pid, process.pid);
    assert.equal(isProcessAlive(pid), true, 'close 前子进程应存活');

    await source.close();
    await source.close(); // 幂等
    await waitForProcessExit(pid, 2_000);
  } finally {
    await source.close();
    if (pid !== undefined) {
      try {
        await waitForProcessExit(pid, 2_000);
      } catch {
        // 主路径已断言退出；finally 只做尽力等待，避免掩盖主断言。
      }
    }
    cleanupTempDir(tempDir);
  }
});

test('MCP stdio：isError → 抛工具错误文本，close 后子进程退出', async () => {
  assert.ok(existsSync(STDIO_HELPER), `缺少编译后的 stdio mock server: ${STDIO_HELPER}`);
  const tempDir = makeTempDir('mcp-stdio-error-');
  const pidFile = path.join(tempDir, 'server.pid');
  const source = new McpMemorySource({
    id: 'ovmem',
    command: process.execPath,
    args: [STDIO_HELPER],
    env: { MOCK_MCP_MODE: 'error', MOCK_MCP_PID_FILE: pidFile },
    targetUri: DEFAULT_TARGET,
    timeoutMs: 8_000,
  });
  let pid: number | undefined;
  try {
    await assert.rejects(
      source.search('stdio 错误', { limit: 2, timeoutMs: 8_000 }),
      /MCP 工具返回错误: mock find failed/,
    );
    pid = Number(await waitForFile(pidFile, 5_000));
    assert.ok(pid > 0);
    await source.close();
    await waitForProcessExit(pid, 2_000);
  } finally {
    await source.close();
    if (pid !== undefined) {
      try {
        await waitForProcessExit(pid, 2_000);
      } catch {
        // 同上：尽力等待。
      }
    }
    cleanupTempDir(tempDir);
  }
});

test('MCP stdio：挂起工具 → 超时后 close 终止子进程（无泄漏）', async () => {
  assert.ok(existsSync(STDIO_HELPER), `缺少编译后的 stdio mock server: ${STDIO_HELPER}`);
  const tempDir = makeTempDir('mcp-stdio-hang-');
  const pidFile = path.join(tempDir, 'server.pid');
  const source = new McpMemorySource({
    id: 'ovmem',
    command: process.execPath,
    args: [STDIO_HELPER],
    env: { MOCK_MCP_MODE: 'hang', MOCK_MCP_PID_FILE: pidFile },
    targetUri: DEFAULT_TARGET,
    timeoutMs: 8_000,
  });
  let pid: number | undefined;
  try {
    const started = performance.now();
    await assert.rejects(
      source.search('stdio 挂起', { limit: 2, timeoutMs: 150 }),
      /timeout after 150ms \(ovmem\)/,
    );
    assert.ok(performance.now() - started < 2_000, 'stdio 超时应快速返回');

    pid = Number(await waitForFile(pidFile, 5_000));
    assert.ok(pid > 0);
    await source.close();
    await waitForProcessExit(pid, 2_000);
  } finally {
    await source.close();
    if (pid !== undefined) {
      try {
        await waitForProcessExit(pid, 2_000);
      } catch {
        // 同上：尽力等待。
      }
    }
    cleanupTempDir(tempDir);
  }
});
