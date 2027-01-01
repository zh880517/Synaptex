/**
 * M2 T6 `/mcp`（Streamable HTTP）**独立验收**（测试角色）。
 *
 * 目的：不复用 `tests/mcp-http.test.ts` / `tests/mcp-http-service.test.ts` 的夹具与断言顺序，
 * 用自建的假 gateway / index / answer 重新走一遍 `plan §3` 的端点契约、`plan §4` 的关键用例、
 * `board §7` 的验收清单与 `plan §6` 的 4/5 条，独立复核「实现是否真的按契约工作」。
 *
 * 分层：
 * - `createHttpServer` + `listen(0)` + 真实 `@modelcontextprotocol/sdk` 客户端：协议/工具/边界/并发；
 * - 原始 `node:http` 请求：405/404/406/415/400/413 这类非 MCP 语义的响应；
 * - 真实 `startService`：真实 index.db 的 expand（E6）、热应用新快照、close 释放端口、控制面回归；
 * - `@deepseek-ai/dsh-mcp-client` 的 `probeServer`：DSH 真客户端（`versionNegotiation: auto`）接入。
 *
 * 全程只写 `makeTempDir` 的 `<repo>/.tmp/tests/**`；不 boot DSH、不 spawn、不触网、不写用户目录。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createNetServer } from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Context } from '@deepseek-ai/cordis';
import { defaultConfig } from '../src/config.js';
import { IndexStore } from '../src/index/store.js';
import { packageVersion } from '../src/package-version.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { ServiceStartError, startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpIndex, HttpLogEntry } from '../src/server/index.js';
import type {
  AnswerMode,
  AnswerResult,
  AppConfig,
  GatewayRunner,
  KbSection,
  SearchContext,
  SearchResponse,
} from '../src/types.js';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { registerProjectMcp } from './helpers/project-mcp.js';

// ---------------------------------------------------------------------------
// 夹具：与 dev 测试不同的一组值，避免「抄同一个 fixture 导致同错同过」
// ---------------------------------------------------------------------------

const SECTION: KbSection = {
  uri: 'viking://kb/independent/e2e.md',
  heading: '独立验收章节',
  level: 3,
  text: '独立验收正文：只能来自进程内的 SectionStore',
};

/** 注入 answer 的专属标记：响应里出现它，才证明答案由进程内 fake 产生。 */
const ANSWER_MARKER = 'independent-in-process-answer-7c1f';

interface SearchCall {
  query: string;
  topK?: number;
  context?: SearchContext;
}

interface AnswerCall {
  query: string;
  topK?: number;
  mode?: AnswerMode;
  context?: SearchContext;
}

const searchCalls: SearchCall[] = [];
const answerCalls: AnswerCall[] = [];
/** 并发用例的完成顺序（只有命延迟表的 query 会写入）。 */
const completedOrder: string[] = [];
const DELAY_MS: Readonly<Record<string, number>> = { 'e2e-slow': 50, 'e2e-fast': 5 };

const gateway: GatewayRunner = {
  async search(query, topK, context): Promise<SearchResponse> {
    searchCalls.push({ query, topK, context });
    const delay = DELAY_MS[query];
    if (delay !== undefined) {
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      completedOrder.push(query);
    }
    if (query === 'multi-source') {
      // 多 source 归属 + 部分失败：锁 `src/mcp.ts` 的可选字段透传（与 stdio 同一工厂）。
      return {
        query,
        results: [{
          uri: SECTION.uri,
          heading: SECTION.heading,
          rank: 1,
          score: 0.93,
          lexical: 0.41,
          snippet: '独立片段',
          source: 'mlbb',
          project: 'mltrunk',
          scope: 'project',
        }],
        latencyMs: 4,
        degraded: false,
        partial: true,
        error: '部分失败',
        sources: ['mlbb', 'global'],
      };
    }
    return {
      query,
      results: [{
        uri: SECTION.uri,
        heading: SECTION.heading,
        rank: 1,
        score: 0.93,
        lexical: 0.41,
        snippet: '独立片段',
      }],
      latencyMs: 3,
      degraded: false,
    };
  },
};

const answer: GatewayRunner & { answer: (q: string, k?: number, m?: AnswerMode, c?: SearchContext) => Promise<AnswerResult> } = {
  /** 本对象只用于满足 `AnswerRunner`；实际注册在下面 `answerRunner`。 */
  async search(): Promise<SearchResponse> {
    throw new Error('answer fake 不应被当作 gateway 使用');
  },
  async answer(query, topK, mode, context): Promise<AnswerResult> {
    answerCalls.push({ query, topK, mode, context });
    return {
      query,
      answer: {
        points: [{ text: ANSWER_MARKER, citations: [`${SECTION.uri}#${SECTION.heading}`] }],
        citations: [`${SECTION.uri}#${SECTION.heading}`],
        chars: ANSWER_MARKER.length,
        tokensEstimate: 9,
      },
      results: [],
      latencyMs: 2,
      degraded: false,
      mode: mode ?? 'fast',
    };
  },
};

const answerRunner = answer;

const index: HttpIndex = {
  counts: () => ({ documents: 1, sections: 1 }),
  logRetrieval: () => 7,
  logFeedback: () => undefined,
  getSections: (uri) => (uri === SECTION.uri ? [SECTION] : null),
};

const logEntries: HttpLogEntry[] = [];

// ---------------------------------------------------------------------------
// 原始 HTTP / SDK 客户端小工具
// ---------------------------------------------------------------------------

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** MCP 客户端每次 POST 必须带两个头；缺任一个分别 406/415。 */
const MCP_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

function send(
  port: number,
  options: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        res.setEncoding('utf8');
        let body = '';
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/**
 * 只发头、声明超大 `content-length`、不发 body：命中 SDK「声明超限即拒」的短路分支
 * （`requestBody.js` 在读取前就按 content-length 判定 tooLarge）。
 * 服务端回 413 后回收连接，因此响应结束就 destroy，避免悬挂的连接。
 */
function sendDeclaredOversize(port: number, declaredBytes: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/mcp',
        headers: { ...MCP_HEADERS, 'content-length': String(declaredBytes) },
      },
      (res) => {
        res.setEncoding('utf8');
        let body = '';
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          finish(() => {
            req.destroy();
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
          });
        });
      },
    );
    req.on('error', (err) => finish(() => reject(err)));
    req.flushHeaders();
  });
}

async function withClient(endpoint: number | URL, run: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ name: 'synaptex-independent-test', version: '0.0.0' });
  const url = typeof endpoint === 'number' ? new URL(`http://127.0.0.1:${endpoint}/mcp`) : endpoint;
  const transport = new StreamableHTTPClientTransport(url);
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    await client.close();
  }
}

function listenServer(servers: http.Server[], server: http.Server, host = '127.0.0.1'): Promise<number> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once('error', onError);
    server.listen(0, host, () => {
      server.removeListener('error', onError);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  return content?.[0]?.text ?? '';
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

const TOOL_NAMES = ['synaptex_answer'];
const PROJECT_TOOL_NAMES = ['synaptex_answer', 'synaptex_project_configure'];

// ---------------------------------------------------------------------------
// 第一层：进程内 `createHttpServer`（假依赖）+ 真实 SDK 客户端
// ---------------------------------------------------------------------------

describe('`/mcp` 独立验收：协议 / 工具 / 边界 / 并发（进程内假依赖）', () => {
  const servers: http.Server[] = [];
  let port = 0;
  /** 第二台 server：**不带 index / answer**，覆盖 `NO_INDEX_SECTIONS` 与未装配 answer 分支。 */
  let barePort = 0;

  before(async () => {
    port = await listenServer(servers, createHttpServer({
      gateway,
      config: defaultConfig(),
      index,
      answer: answerRunner,
      log: (entry) => logEntries.push(entry),
    }));
    barePort = await listenServer(servers, createHttpServer({
      gateway,
      config: defaultConfig(),
      log: (entry) => logEntries.push(entry),
    }));
  });

  after(async () => {
    for (const server of servers) {
      if (!server.listening) continue;
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  beforeEach(() => {
    searchCalls.length = 0;
    answerCalls.length = 0;
    completedOrder.length = 0;
    logEntries.length = 0;
  });

  it('initialize：协议版本回显、serverInfo.name=synaptex、capabilities.tools、无 Mcp-Session-Id', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 700,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'independent-raw-probe', version: '1.2.3' },
        },
      }),
    });
    assert.equal(res.status, 200);
    // 无状态 + JSON 响应模式：直接 application/json，不是 SSE 流。
    assert.match(res.headers['content-type'] ?? '', /^application\/json/);
    assert.equal(res.headers['mcp-session-id'], undefined);
    const body = JSON.parse(res.body) as {
      jsonrpc?: string;
      result?: {
        protocolVersion?: string;
        serverInfo?: { name?: string; version?: string };
        capabilities?: { tools?: unknown };
      };
    };
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.result?.protocolVersion, '2025-06-18');
    assert.equal(body.result?.serverInfo?.name, 'synaptex');
    assert.equal(body.result?.serverInfo?.version, packageVersion());
    assert.notEqual(body.result?.capabilities?.tools, undefined);

    // 同一 server 也要能被真实 SDK 客户端正常握手。
    await withClient(port, async (client) => {
      assert.equal(client.getServerVersion()?.name, 'synaptex');
      assert.notEqual(client.getServerCapabilities()?.tools, undefined);
    });
  });

  it('tools/list：只有 synaptex_answer，schema 与 stdio 同源（含可选 workspace 与旧参数）', async () => {
    await withClient(port, async (client) => {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name), TOOL_NAMES);

      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      assert.equal(byName.has('synaptex_search'), false);
      assert.equal(byName.has('synaptex_expand'), false);
      const answerTool = byName.get('synaptex_answer');
      assert.ok(answerTool);
      const answerProps = answerTool.inputSchema.properties as Record<string, {
        type?: string;
        minimum?: number;
        maximum?: number;
        items?: { enum?: string[] };
      }>;
      assert.equal(answerProps.query?.type, 'string');
      assert.equal(answerProps.workspace?.type, 'string');
      assert.equal(answerProps.topK?.type, 'integer');
      assert.equal(answerProps.topK?.minimum, 1);
      assert.equal(answerProps.topK?.maximum, 50);
      assert.deepEqual(answerProps.scopes?.items?.enum, ['project', 'global']);
      assert.notEqual(answerProps.mode, undefined);
      assert.equal((answerProps as Record<string, unknown>).federation, undefined);
      // 只锁「复用同一工厂」的关键 schema 事实（完整 schema 断言在 tests/mcp.test.ts）。
      assert.deepEqual(answerTool.inputSchema.required, ['query']);
    });
  });

  it('tools/call synaptex_answer（无 answer 后端）：参数归一透传 + 返回 KB 命中 JSON 与 stdio 同形', async () => {
    await withClient(barePort, async (client) => {
      const result = await client.callTool({
        name: 'synaptex_answer',
        arguments: {
          query: '施法链路',
          topK: 3,
          project: '  mltrunk  ',
          scopes: ['project', 'global', 'project'],
        },
      });
      assert.notEqual(result.isError, true);
      // project 去空格、scopes 去重保序；topK 原样。
      assert.deepEqual(searchCalls, [{
        query: '施法链路',
        topK: 3,
        context: { project: 'mltrunk', scopes: ['project', 'global'], federation: false },
      }]);

      const payload = JSON.parse(firstText(result)) as {
        query: string;
        degraded: boolean;
        results: Array<Record<string, unknown>>;
      };
      // 单 source 旧形状：不夹带 lexical/source/project/scope 等额外键。
      assert.deepEqual(payload, {
        query: '施法链路',
        degraded: false,
        results: [{
          uri: SECTION.uri,
          heading: SECTION.heading,
          rank: 1,
          score: 0.93,
          snippet: '独立片段',
        }],
      });
    });
  });

  it('tools/call synaptex_answer（无 answer 后端）：多 source 归属 / sources / partial / error 字段透传', async () => {
    await withClient(barePort, async (client) => {
      const result = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: 'multi-source' },
      });
      assert.notEqual(result.isError, true);
      // 与 stdio 同一工厂的可选键集：source/project/scope、sources、partial、error 都要原样出来。
      assert.deepEqual(JSON.parse(firstText(result)), {
        query: 'multi-source',
        degraded: false,
        results: [{
          uri: SECTION.uri,
          heading: SECTION.heading,
          rank: 1,
          score: 0.93,
          snippet: '独立片段',
          source: 'mlbb',
          project: 'mltrunk',
          scope: 'project',
        }],
        error: '部分失败',
        partial: true,
        sources: ['mlbb', 'global'],
      });
      assert.deepEqual(searchCalls, [{ query: 'multi-source', topK: undefined, context: { federation: false } }]);
    });
  });

  it('tools/call synaptex_answer：只命注入的进程内 fake 一次，文本带专属标记', async () => {
    await withClient(port, async (client) => {
      const result = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: '答案探针', mode: 'deep', topK: 4, project: ' p-e2e ', scopes: ['global'] },
      });
      assert.notEqual(result.isError, true);
      assert.deepEqual(answerCalls, [{
        query: '答案探针',
        topK: 4,
        mode: 'deep',
        context: { project: 'p-e2e', scopes: ['global'], federation: false },
      }]);
      assert.equal(firstText(result), ANSWER_MARKER);
    });
    // 给可能的异步派生留出时间窗：若存在第二条路径，这里应看到第二笔。
    await sleep(30);
    assert.equal(answerCalls.length, 1);
  });

  it('synaptex_expand / synaptex_search 已从工具面移除：调用返回工具不存在错误', async () => {
    await withClient(port, async (client) => {
      const expand = await client.callTool({
        name: 'synaptex_expand',
        arguments: { uri: SECTION.uri, heading: SECTION.heading },
      });
      assert.equal(expand.isError, true);
      assert.match(firstText(expand), /synaptex_expand/);
      const search = await client.callTool({
        name: 'synaptex_search',
        arguments: { query: 'q' },
      });
      assert.equal(search.isError, true);
      assert.match(firstText(search), /synaptex_search/);
    });
  });

  it('无 index / 无 answer 的 server：answer 回退 KB JSON；未知工具报错；非法入参不落网关；服务仍可用', async () => {
    await withClient(barePort, async (client) => {
      const expand = await client.callTool({
        name: 'synaptex_expand',
        arguments: { uri: SECTION.uri, heading: SECTION.heading },
      });
      assert.equal(expand.isError, true);
      assert.match(firstText(expand), /synaptex_expand/);

      const answerResult = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: '没有答案后端' },
      });
      assert.notEqual(answerResult.isError, true);
      assert.match(firstText(answerResult), /"query":"没有答案后端"/);

      // zod 入参校验：缺必填 query 由 SDK 打包成工具错误，不得落 500、也不得触达网关。
      const invalid = await client.callTool({ name: 'synaptex_answer', arguments: {} });
      assert.equal(invalid.isError, true);
      assert.match(firstText(invalid), /-32602/);
      assert.match(firstText(invalid), /query/);
      assert.deepEqual(searchCalls.length, 1, '只有前面那次合法调用触达网关');

      // 失败的工具体调用不能让进程/端点崩掉。
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name), TOOL_NAMES);
    });
  });

  const REJECTED_METHODS = ['GET', 'HEAD', 'DELETE', 'OPTIONS', 'PUT', 'PATCH'] as const;

  it('非 POST /mcp 全方法矩阵：405 + allow: POST + 旧字符串体 + 无 CORS 头', async () => {
    for (const method of REJECTED_METHODS) {
      const res = await send(port, { method, path: '/mcp' });
      assert.equal(res.status, 405, `${method} 应 405`);
      assert.equal(res.headers.allow, 'POST', `${method} 的 allow`);
      assert.equal(res.headers['access-control-allow-origin'], undefined, `${method} 不应有 CORS 头`);
      // HEAD 由 Node 抑制 body；其它方法逐字断言旧字符串体（不是 T5 对象体、也不是 JSON-RPC）。
      if (method === 'HEAD') {
        assert.equal(res.body, '', 'HEAD 不写 body');
      } else {
        assert.equal(res.body, JSON.stringify({ error: 'method not allowed; use POST' }), method);
      }
    }
  });

  it('路径语义：`/mcp/` 404 原形状、`/mcp?x=1` 正常、`/nope` 404 不回归', async () => {
    const slash = await send(port, {
      method: 'POST',
      path: '/mcp/',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 701, method: 'tools/list' }),
    });
    assert.equal(slash.status, 404);
    assert.deepEqual(JSON.parse(slash.body), { error: 'not found', path: '/mcp/' });

    const withQuery = await send(port, {
      method: 'POST',
      path: '/mcp?x=1&probe=2',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 702, method: 'tools/list' }),
    });
    assert.equal(withQuery.status, 200);
    const listBody = JSON.parse(withQuery.body) as { result?: { tools?: Array<{ name: string }> } };
    assert.deepEqual(listBody.result?.tools?.map((tool) => tool.name).sort(), TOOL_NAMES);

    const nope = await send(port, { method: 'GET', path: '/nope' });
    assert.equal(nope.status, 404);
    assert.deepEqual(JSON.parse(nope.body), { error: 'not found', path: '/nope' });
  });

  it('Accept 边界：缺 text/event-stream 或只有它 → 406 + -32000，id 为 null', async () => {
    for (const accept of ['application/json', 'text/event-stream']) {
      const res = await send(port, {
        method: 'POST',
        path: '/mcp',
        headers: { 'content-type': 'application/json', accept },
        body: JSON.stringify({ jsonrpc: '2.0', id: 703, method: 'tools/list' }),
      });
      assert.equal(res.status, 406, `accept=${accept}`);
      const body = JSON.parse(res.body) as {
        jsonrpc?: string;
        id?: unknown;
        error?: { code?: number; message?: string };
      };
      assert.equal(body.jsonrpc, '2.0');
      assert.equal(body.id, null);
      assert.equal(body.error?.code, -32000);
      assert.match(body.error?.message ?? '', /Not Acceptable/);
    }
  });

  it('Content-Type 边界：text/plain → 415 + -32000', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'text/plain', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 704, method: 'tools/list' }),
    });
    assert.equal(res.status, 415);
    assert.match(res.headers['content-type'] ?? '', /^application\/json/);
    const body = JSON.parse(res.body) as { id?: unknown; error?: { code?: number; message?: string } };
    assert.equal(body.id, null);
    assert.equal(body.error?.code, -32000);
    assert.match(body.error?.message ?? '', /Unsupported Media Type/);
  });

  it('JSON 边界：坏 JSON 与非法 JSON-RPC → 400 + -32700（不落业务 500）', async () => {
    for (const body of ['{', '{}', JSON.stringify({ id: 705, method: 'tools/list' })]) {
      const res = await send(port, { method: 'POST', path: '/mcp', headers: MCP_HEADERS, body });
      assert.equal(res.status, 400, body.slice(0, 40));
      const parsed = JSON.parse(res.body) as { id?: unknown; error?: { code?: number; message?: string } };
      assert.equal(parsed.id, null);
      assert.equal(parsed.error?.code, -32700, body.slice(0, 40));
      assert.match(parsed.error?.message ?? '', /Parse error/);
    }
  });

  it('batch 边界：2 条 batch 正常回数组，>100 条 → 400 + -32600', async () => {
    const ok = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 706, method: 'tools/list' },
        { jsonrpc: '2.0', id: 707, method: 'tools/list' },
      ]),
    });
    assert.equal(ok.status, 200);
    const okBody = JSON.parse(ok.body) as unknown;
    assert.equal(Array.isArray(okBody), true);
    assert.equal((okBody as unknown[]).length, 2);

    const tooMany = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify(Array.from({ length: 101 }, (_, i) => ({
        jsonrpc: '2.0',
        id: 800 + i,
        method: 'tools/list',
      }))),
    });
    assert.equal(tooMany.status, 400);
    const tooManyBody = JSON.parse(tooMany.body) as { id?: unknown; error?: { code?: number; message?: string } };
    assert.equal(tooManyBody.id, null);
    assert.equal(tooManyBody.error?.code, -32600);
    assert.match(tooManyBody.error?.message ?? '', /Batch must not exceed 100/);
  });

  it('body 超 4 MiB：chunked 实发与声明 content-length 两条分支都 413 + -32000', async (t) => {
    // 分支 1：不设 content-length → Node 用 chunked，SDK 边读边判（流式上限）。
    const oversizedBody = `{"jsonrpc":"2.0","id":708,"pad":"${'x'.repeat(4 * 1024 * 1024 + 1024)}"}`;
    const chunkedStart = Date.now();
    const chunked = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: oversizedBody,
    });
    t.diagnostic(`chunked 实发 ${oversizedBody.length} bytes，往返 ${Date.now() - chunkedStart}ms`);
    assert.equal(chunked.status, 413);
    const chunkedBody = JSON.parse(chunked.body) as { id?: unknown; error?: { code?: number; message?: string } };
    assert.equal(chunkedBody.id, null);
    assert.equal(chunkedBody.error?.code, -32000);
    assert.match(chunkedBody.error?.message ?? '', /Payload Too Large/);

    // 分支 2：显式声明超大 content-length 且不发 body → 读前短路。
    const declaredStart = Date.now();
    const declared = await sendDeclaredOversize(port, 4 * 1024 * 1024 + 1);
    t.diagnostic(`声明超限短路：往返 ${Date.now() - declaredStart}ms`);
    assert.equal(declared.status, 413);
    const declaredBody = JSON.parse(declared.body) as { id?: unknown; error?: { code?: number; message?: string } };
    assert.equal(declaredBody.id, null);
    assert.equal(declaredBody.error?.code, -32000);
    assert.match(declaredBody.error?.message ?? '', /Payload Too Large/);
  });

  it('未知 JSON-RPC 方法 server/discover → 200 + -32601（id 回显，不落 500）', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 709, method: 'server/discover', params: {} }),
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as {
      id?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    assert.equal(body.id, 709);
    assert.equal(body.result, undefined);
    assert.equal(body.error?.code, -32601);
    assert.match(body.error?.message ?? '', /Method not found/);
  });

  it('stateless：未 initialize 直接 tools/list 也 200；通知 202 空体；两者都无 session 头', async () => {
    const direct = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 710, method: 'tools/list' }),
    });
    assert.equal(direct.status, 200);
    assert.equal(direct.headers['mcp-session-id'], undefined);
    const directBody = JSON.parse(direct.body) as { result?: { tools?: Array<{ name: string }> } };
    assert.deepEqual(directBody.result?.tools?.map((tool) => tool.name).sort(), TOOL_NAMES);

    const notify = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notify.status, 202);
    assert.equal(notify.body, '');
    assert.equal(notify.headers['mcp-session-id'], undefined);
  });

  it('并发两笔 tools/call：各自结果不串，完成顺序 5ms 先于 50ms', async () => {
    await withClient(barePort, async (client) => {
      const [slow, fast] = await Promise.all([
        client.callTool({ name: 'synaptex_answer', arguments: { query: 'e2e-slow' } }),
        client.callTool({ name: 'synaptex_answer', arguments: { query: 'e2e-fast' } }),
      ]);
      const slowPayload = JSON.parse(firstText(slow)) as { query: string };
      const fastPayload = JSON.parse(firstText(fast)) as { query: string };
      assert.equal(slowPayload.query, 'e2e-slow');
      assert.equal(fastPayload.query, 'e2e-fast');
      // 慢请求先发；若被串行化，完成顺序会是 slow→fast。
      assert.deepEqual(completedOrder, ['e2e-fast', 'e2e-slow']);
      assert.equal(searchCalls.length, 2);
    });
  });

  it('并发两个 initialize：均 200、均无 Mcp-Session-Id、各自回显版本', async () => {
    const body = (id: number): string => JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: `independent-concurrent-${id}`, version: '0.0.0' },
      },
    });
    const [first, second] = await Promise.all([
      send(port, { method: 'POST', path: '/mcp', headers: MCP_HEADERS, body: body(711) }),
      send(port, { method: 'POST', path: '/mcp', headers: MCP_HEADERS, body: body(712) }),
    ]);
    for (const res of [first, second]) {
      assert.equal(res.status, 200);
      assert.equal(res.headers['mcp-session-id'], undefined);
      const parsed = JSON.parse(res.body) as { id?: number; result?: { protocolVersion?: string } };
      assert.equal(parsed.result?.protocolVersion, '2025-06-18');
    }
    assert.deepEqual(
      [JSON.parse(first.body), JSON.parse(second.body)].map((entry) => (entry as { id?: number }).id).sort(),
      [711, 712],
    );
  });

  it('进程内取证：mcp-http 层不 import child_process / 不 import DSH / 工具注册只有一处', () => {
    const mcpHttpDir = path.join(WORKSPACE_ROOT, 'src', 'mcp-http');
    const files = readdirSync(mcpHttpDir).filter((name) => name.endsWith('.ts'));
    assert.ok(files.length >= 3, `src/mcp-http 应至少 3 个 .ts，实际 ${files.join(',')}`);
    for (const file of files) {
      const text = readFileSync(path.join(mcpHttpDir, file), 'utf8');
      assert.equal(/child_process/.test(text), false, `${file} 不得引用 child_process`);
      assert.equal(/@deepseek-ai\//.test(text), false, `${file} 不得 import DSH（不 boot DSH 进程）`);
      assert.equal(/\bimport\s*\(/.test(text), false, `${file} 不得动态 import 其它执行路径`);
      assert.equal(/\breadJsonObject\s*\(/.test(text), false, `${file} 不得自行读 body（4 MiB 归 SDK）`);
      assert.equal(/registerTool\s*\(/.test(text), false, `${file} 不得再注册一份工具`);
    }

    // 全 src 只有 transport.ts 构造 SDK 传输；工具注册只有 mcp.ts。
    const stack = [path.join(WORKSPACE_ROOT, 'src')];
    const sources: string[] = [];
    while (stack.length > 0) {
      const current = stack.pop();
      assert.ok(current);
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && entry.name.endsWith('.ts')) sources.push(full);
      }
    }
    const transportConstructors = sources
      .filter((file) => readFileSync(file, 'utf8').includes('new StreamableHTTPServerTransport'))
      .map((file) => path.relative(WORKSPACE_ROOT, file).split(path.sep).join('/'));
    assert.deepEqual(transportConstructors, ['src/mcp-http/transport.ts']);

    const toolRegistrars = sources
      .filter((file) => /server\.registerTool\s*\(/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(WORKSPACE_ROOT, file).split(path.sep).join('/'));
    assert.deepEqual(toolRegistrars, ['src/mcp.ts']);

    // 行为侧由上面两条用例取证：answer 文本只可能是注入 fake 的标记且恰 1 次调用、
    // search 只命中进程内 gateway（若存在 spawn/DSH 第二路径，这些计数与标记都无法成立）。
  });

  it('安全：MCP 不写检索日志、不回显请求头/密钥、无 CORS/Set-Cookie，且 /api/search 正向对照可写日志', async () => {
    const secret = 'independent-secret-header-9f3c';
    const originalError = console.error;
    const stderrLines: string[] = [];
    console.error = (...args: unknown[]): void => {
      stderrLines.push(args.map(String).join(' '));
    };
    let res: RawResponse;
    try {
      res = await send(port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          ...MCP_HEADERS,
          'x-independent-secret': secret,
          authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 713,
          method: 'tools/call',
          params: { name: 'synaptex_answer', arguments: { query: '安全探针' } },
        }),
      });
    } finally {
      console.error = originalError;
    }
    assert.equal(res.status, 200);
    // 请求头/密钥不得回显到响应体。
    assert.equal(res.body.includes(secret), false);
    assert.equal(res.headers['set-cookie'], undefined);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(
      Object.keys(res.headers).some((name) => name.toLowerCase().startsWith('access-control-')),
      false,
    );
    // MCP 调用不产生 search/answer 结构化日志（与 stdio 一致，§18.6 M1）。
    assert.equal(logEntries.length, 0);
    // 正常路径不得往 stderr 打「mcp request failed」之类的诊断（日志不含请求体/头）。
    assert.deepEqual(stderrLines, []);

    // 正向对照：同一 log 通道在 /api/search 上必须真的有输出，否则上面的「空」是空转。
    const api = await send(port, {
      method: 'POST',
      path: '/api/search',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '正向对照' }),
    });
    assert.equal(api.status, 200);
    assert.equal(logEntries.length, 1);
    assert.equal(logEntries[0]?.event, 'search');
    assert.equal(logEntries[0]?.query, '正向对照');
  });

  it('DSH 真客户端（@deepseek-ai/dsh-mcp-client McpClientHost，auto 协商）接入 /mcp', async (t) => {
    interface DshProbeResult {
      ok: boolean;
      serverInfo?: { name?: string; version?: string };
      toolNames?: string[];
      truncated?: boolean;
      closeConfirmed?: boolean;
    }
    interface DshProbeModule {
      McpClientHost: new (ctx: unknown) => {
        validate(input: unknown, path: readonly string[]): unknown;
        probe(config: unknown): Promise<DshProbeResult>;
      };
    }

    // 0.4 的 dsh-mcp-client 通过 McpClientHost 暴露 probe，内部仍使用 auto 协商。
    const specifier = '@deepseek-ai/dsh-mcp-client';
    let mod: DshProbeModule;
    try {
      mod = (await import(specifier)) as DshProbeModule;
    } catch {
      t.skip('@deepseek-ai/dsh-mcp-client 未安装，跳过 DSH 真客户端接入');
      return;
    }

    const config = {
      transport: 'streamable-http',
      serverName: 'synaptex',
      url: `http://127.0.0.1:${port}/mcp`,
      headers: {},
      toolCallTimeoutMs: 5_000,
      closeTimeoutMs: 2_000,
      expandTemplates: false,
      failOnStartupError: true,
    };
    const ctx = new Context();
    const host = new mod.McpClientHost(ctx);
    try {
      const resolved = host.validate(config, ['synaptex']);
      const result = await host.probe(resolved);
      assert.equal(result.ok, true, `probe 失败：${JSON.stringify(result)}`);
      assert.equal(result.serverInfo?.name, 'synaptex');
      assert.equal(result.serverInfo?.version, packageVersion());
      assert.deepEqual([...(result.toolNames ?? [])].sort(), TOOL_NAMES);
      assert.equal(result.truncated, false);
      assert.equal(result.closeConfirmed, true);
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('DSH 桥接适配器（createMcpToolDefinition + v2 客户端 auto）真实调用 synaptex_answer', async (t) => {
    interface V2Tool {
      name: string;
      description?: string;
      inputSchema: Record<string, unknown>;
    }
    interface V2ToolResult {
      content?: Array<{ text?: string }>;
      isError?: boolean;
    }
    interface V2Client {
      connect(transport: unknown): Promise<void>;
      listTools(): Promise<{ tools: V2Tool[] }>;
      callTool(
        params: { name: string; arguments?: Record<string, unknown> },
        options?: { signal?: AbortSignal; timeout?: number },
      ): Promise<V2ToolResult>;
      close(): Promise<void>;
    }
    interface V2Module {
      Client: new (info: { name: string; version: string }, options?: unknown) => V2Client;
      StreamableHTTPClientTransport: new (url: URL) => unknown;
    }
    interface DshDefinition {
      execute(
        args: Record<string, unknown>,
        execution: { signal: AbortSignal },
      ): Promise<{ content?: Array<{ type?: string; text?: string }> }>;
    }
    interface DshToolsModule {
      createMcpToolDefinition(ctx: unknown, options: unknown): DshDefinition;
    }

    // 与上一条同一 v2 客户端家族：DSH 的 `syncTools` 就是「listTools → 逐工具建
    // createMcpToolDefinition，call 内 client.callTool」的组合（见 dsh-mcp-client/src/tools.ts:126-167；
    // syncTools 未从包根导出，这里复刻同一调用组合，并让适配器真实校验/投影我们返回的 CallToolResult）。
    const v2Specifier = '@modelcontextprotocol/client';
    const dshSpecifier = '@deepseek-ai/dsh-mcp-client';
    let v2: V2Module;
    let dsh: DshToolsModule;
    try {
      v2 = (await import(v2Specifier)) as unknown as V2Module;
      dsh = (await import(dshSpecifier)) as unknown as DshToolsModule;
    } catch {
      t.skip('@modelcontextprotocol/client 或 @deepseek-ai/dsh-mcp-client 未安装，跳过 DSH 桥接');
      return;
    }

    const client = new v2.Client(
      { name: 'synaptex-dsh-bridge-test', version: '0.0.0' },
      { capabilities: {}, versionNegotiation: { mode: 'auto' } },
    );
    const transport = new v2.StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      const upstream = tools.find((tool) => tool.name === 'synaptex_answer');
      assert.ok(upstream, 'tools/list 应含 synaptex_answer');

      const definition = dsh.createMcpToolDefinition(
        // 文本结果不触碰 ctx（只有 image 结果才走 attachments/llm 服务）。
        { get: () => undefined },
        {
          name: 'mcp__synaptex__synaptex_answer',
          rawName: upstream.name,
          description: upstream.description ?? '',
          inputSchema: upstream.inputSchema,
          call: async (args: Record<string, unknown>, execution: { signal: AbortSignal }) =>
            client.callTool(
              { name: upstream.name, arguments: args },
              { signal: execution.signal, timeout: 5_000 },
            ),
        },
      );
      const value = await definition.execute(
        { query: 'dsh-bridge-call', topK: 2 },
        { signal: new AbortController().signal },
      );
      const text = value.content?.[0]?.text ?? '';
      assert.equal(text, ANSWER_MARKER);
      // 适配器默认按 `mcp__<server>__<tool>` 公开名注册（这里是手写复刻，仅锁调用语义）。
      assert.deepEqual(answerCalls, [{
        query: 'dsh-bridge-call',
        topK: 2,
        mode: undefined,
        context: { federation: false },
      }]);
    } finally {
      await client.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 第二层：真实 `startService`（真实装配 + 真实临时 index.db）
// ---------------------------------------------------------------------------

const KEY_ENV = 'SYNAPTEX_E2E_T6_KEY';
const REAL_URI = 'viking://kb/independent/real-index.md';
const REAL_HEADING = '真实索引章节';
const REAL_BODY = '真实 index.db 里的章节正文（E6 断言目标）';

interface GatewayCall {
  query: string;
  topK?: number;
  context?: SearchContext;
}

interface FakeGateway extends GatewayRunner {
  id: number;
  calls: number;
  seen: GatewayCall[];
}

interface FakeAnswer {
  calls: number;
}

interface Started {
  service: ServiceHandle;
  dir: string;
  url: string;
  gateways: FakeGateway[];
  answers: FakeAnswer[];
}

function makeConfig(): AppConfig {
  const base = defaultConfig();
  const llm = base.llm;
  assert.ok(llm, 'defaultConfig 必须带 llm 段');
  return { ...base, llm: { ...llm, apiKeyEnv: KEY_ENV } };
}

/** 起真实服务：临时 dataDir、port 0、无单实例锁、内存 SecretStore、记录型 gateway/answer。 */
async function startForTest(options: { dir?: string; answer?: boolean } = {}): Promise<Started> {
  const dir = options.dir ?? makeTempDir('t6-e2e-');
  const gateways: FakeGateway[] = [];
  const answers: FakeAnswer[] = [];
  const service = await startService({
    config: makeConfig(),
    dataDir: dir,
    port: 0,
    lockFile: null,
    secretStore: createMemorySecretStore('sk-e2e-initial'),
    createGateway: (): GatewayRunner => {
      const gatewayState: FakeGateway = {
        id: gateways.length + 1,
        calls: 0,
        seen: [],
        async search(query, topK, context): Promise<SearchResponse> {
          gatewayState.calls += 1;
          gatewayState.seen.push({ query, topK, context });
          return { query, results: [], latencyMs: 1, degraded: false };
        },
      };
      gateways.push(gatewayState);
      return gatewayState;
    },
    createAnswer: options.answer === true
      ? () => {
        const state: FakeAnswer = { calls: 0 };
        answers.push(state);
        return {
          async answer(query: string, _topK?: number, mode?: AnswerMode): Promise<AnswerResult> {
            state.calls += 1;
            return {
              query,
              answer: {
                points: [{ text: ANSWER_MARKER, citations: [] }],
                citations: [],
                chars: ANSWER_MARKER.length,
                tokensEstimate: 3,
              },
              results: [],
              latencyMs: 1,
              degraded: false,
              mode: mode ?? 'fast',
            };
          },
          async dispose(): Promise<void> {
            // 记录型替身：只保证真实装配/热应用/关闭路径能调到 dispose 而不抛。
          },
        };
      }
      : () => undefined,
    createMemoryTools: () => [],
    log: null,
    info: () => undefined,
    error: () => undefined,
  });
  return { service, dir, url: `http://127.0.0.1:${service.port}`, gateways, answers };
}

async function stop(started: Started): Promise<void> {
  try {
    await started.service.close();
  } finally {
    delete process.env[KEY_ENV];
    cleanupTempDir(started.dir);
  }
}

interface JsonResponse {
  status: number;
  text: string;
  body: any;
}

async function getJson(baseUrl: string, pathname: string): Promise<JsonResponse> {
  const res = await fetch(`${baseUrl}${pathname}`);
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
}

function jsonHeaders(): Record<string, string> {
  return { 'content-type': 'application/json', 'x-synaptex-request': '1' };
}

async function sendJson(
  baseUrl: string,
  method: string,
  pathname: string,
  payload: unknown,
  headers: Record<string, string> = jsonHeaders(),
): Promise<JsonResponse> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
}

function putJson(baseUrl: string, pathname: string, payload: unknown): Promise<JsonResponse> {
  return sendJson(baseUrl, 'PUT', pathname, payload);
}

function postJson(baseUrl: string, pathname: string, payload: unknown): Promise<JsonResponse> {
  return sendJson(baseUrl, 'POST', pathname, payload);
}

function rebindPort(port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve());
    });
  });
}

function seedRealIndex(dir: string): void {
  const store = new IndexStore(path.join(dir, 'index.db'));
  try {
    store.upsertDocument(
      REAL_URI,
      'independent-hash-1',
      null,
      Buffer.byteLength(REAL_BODY),
      REAL_BODY,
      [{ uri: REAL_URI, heading: REAL_HEADING, level: 2, text: REAL_BODY }],
    );
  } finally {
    store.close();
  }
}

describe('项目 MCP 独立验收：真实 startService 服务级', () => {
  it('真实 index.db：MCP 工具面仍只有 synaptex_answer；/api/index/status built=true；只 bind 回环', async () => {
    const dir = makeTempDir('t6-e2e-real-index-');
    seedRealIndex(dir);
    const started = await startForTest({ dir });
    try {
      // 服务只监听回环地址（/mcp 没有新增监听面）。
      assert.equal(started.service.host, '127.0.0.1');
      assert.equal((await getJson(started.url, '/health')).status, 200);

      // 工具面切换后 expand 不再暴露；MCP 仍可用 synaptex_answer（无 answer 后端时回退 KB 命中 JSON）。
      await withClient(await registerProjectMcp(started.url, started.dir), async (client) => {
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((tool) => tool.name), PROJECT_TOOL_NAMES);
        const fallback = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '真实索引' },
        });
        assert.notEqual(fallback.isError, true);
        assert.deepEqual(JSON.parse(firstText(fallback)), { query: '真实索引', degraded: false, results: [] });
      });

      const status = await getJson(started.url, '/api/index/status');
      assert.equal(status.status, 200);
      assert.equal(status.body.built, true);
      assert.equal(status.body.documents, 1);
      assert.equal(status.body.sections, 1);
    } finally {
      await stop(started);
    }
  });

  it('热应用：项目 MCP 用新 gateway，HTTP 用新 answer（旧实例零新增调用）', async () => {
    const started = await startForTest({ answer: true });
    try {
      // 基线：先打一笔 answer，让新旧实例的调用计数可区分。
      const endpoint = await registerProjectMcp(started.url, started.dir);
      const first = await postJson(started.url, '/api/answer', { query: '热应用前答案', mode: 'fast' });
      assert.equal(first.status, 200, first.text);
      assert.equal(first.body.answer.points[0].text, ANSWER_MARKER);
      assert.equal(started.gateways.length, 1);
      assert.equal(started.answers.length, 1);
      const oldGateway = started.gateways[0];
      const oldAnswer = started.answers[0];
      assert.ok(oldGateway);
      assert.ok(oldAnswer);
      assert.equal(oldGateway.calls, 0, 'answer 正常路径不调用 gateway');
      assert.equal(oldAnswer.calls, 1);

      // 安全回归：控制台写接口仍要求 CSRF 自定义头；/mcp 的「无 CSRF」没有扩散。
      const noCsrf = await sendJson(
        started.url,
        'PUT',
        '/api/settings/sources',
        { mode: 'single' },
        { 'content-type': 'application/json' },
      );
      assert.equal(noCsrf.status, 403, noCsrf.text);
      assert.equal(noCsrf.body.error.code, 'EFORBIDDEN');

      const before = await getJson(started.url, '/api/settings/sources');
      assert.equal(before.status, 200, before.text);
      const saved = await putJson(started.url, '/api/settings/sources', {
        mode: 'single',
        openviking: {
          baseUrl: 'http://127.0.0.1:1933',
          kbUri: 'viking://resources/t6-e2e-hot',
          project: 't6-e2e-hot',
        },
        expectedDigest: before.body.digest,
      });
      assert.equal(saved.status, 200, saved.text);
      assert.equal(saved.body.noop, false, '配置确实变化，不能是 noop');
      assert.equal(started.gateways.length, 2, '热应用必须重建 gateway');
      assert.equal(started.answers.length, 2, '热应用必须重建 answer');
      const newGateway = started.gateways[1];
      const newAnswer = started.answers[1];
      assert.ok(newGateway);
      assert.ok(newAnswer);

      // 保存一条工作区映射（指向 temp 数据目录，组 = default）：MCP 带 workspace 且 answer 无
      // answerWorkspace 时走 resolver 回退路径，从而触达新的快照 gateway。
      const wsBefore = await getJson(started.url, '/api/settings/workspaces');
      assert.equal(wsBefore.status, 200, wsBefore.text);
      const wsSaved = await putJson(started.url, '/api/settings/workspaces', {
        workspaces: [{ path: started.dir, group: 'default' }],
        expectedDigest: wsBefore.body.digest,
      });
      assert.equal(wsSaved.status, 200, wsSaved.text);

      const second = await postJson(started.url, '/api/answer', { query: '热应用后答案', mode: 'fast' });
      assert.equal(second.status, 200, second.text);
      assert.equal(second.body.answer.points[0].text, ANSWER_MARKER);
      await withClient(endpoint, async (client) => {
        const workspaceResult = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '热应用后工作区', workspace: started.dir },
        });
        assert.notEqual(workspaceResult.isError, true);
        assert.deepEqual(JSON.parse(firstText(workspaceResult)), {
          query: '热应用后工作区',
          degraded: false,
          results: [],
        });
      });

      assert.equal(newGateway.calls, 1, 'MCP workspace 回退必须用热应用后的新 gateway');
      assert.equal(oldGateway.calls, 0, '旧 gateway 不得再被调用');
      assert.equal(newAnswer.calls, 1, 'HTTP answer 必须用热应用后的新 answer');
      assert.equal(oldAnswer.calls, 1, '旧 answer 不得再被调用');
    } finally {
      await stop(started);
    }
  });

  it('close() 释放端口：MCP 请求后关闭不挂起、端口可立即重绑、二次 close 幂等', async () => {
    const started = await startForTest();
    const port = started.service.port;
    try {
      await withClient(await registerProjectMcp(started.url, started.dir), async (client) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '关闭前最后一笔' },
        });
        assert.notEqual(result.isError, true);
      });
      await started.service.close();
      assert.equal(started.service.server.listening, false);
      await rebindPort(port);
      await started.service.close();
    } finally {
      await stop(started);
    }
  });

  it('既有 HTTP 面回归：/nope 404、/api/search、/settings、/、/api/index/status(built=false)', async () => {
    const started = await startForTest();
    try {
      const search = await postJson(started.url, '/api/search', { query: '服务级回归' });
      assert.equal(search.status, 200, search.text);
      assert.equal(search.body.query, '服务级回归');
      assert.deepEqual(started.gateways[0]?.seen, [{
        query: '服务级回归',
        topK: undefined,
        context: undefined,
      }]);

      const nope = await getJson(started.url, '/nope');
      assert.equal(nope.status, 404);
      assert.deepEqual(nope.body, { error: 'not found', path: '/nope' });

      const settingsPage = await fetch(`${started.url}/settings`);
      assert.equal(settingsPage.status, 200);
      assert.match(await settingsPage.text(), /data-page="settings"/);
      // T5 的页面安全头不能因 /mcp 挂载而丢失。
      assert.match(
        settingsPage.headers.get('content-security-policy') ?? '',
        /default-src 'self'/,
      );

      const home = await fetch(`${started.url}/`);
      assert.equal(home.status, 200);
      assert.match(await home.text(), /id="overview"/);

      const status = await getJson(started.url, '/api/index/status');
      assert.equal(status.status, 200);
      assert.equal(status.body.built, false, '未建库时必须如实报 built=false');
      assert.equal(status.body.documents, 0);
      assert.equal(status.body.sections, 0);

      // E7：T5 控制面仍读到真实监听端口，说明挂载点没破坏控制台分发。
      const overview = await getJson(started.url, '/api/settings/overview');
      assert.equal(overview.status, 200);
      assert.equal(overview.body.server.port, started.service.port);
    } finally {
      await stop(started);
    }
  });

  it('回环约束不变：host=0.0.0.0 启动直接 EHOST（不静默监听公网）', async () => {
    const dir = makeTempDir('t6-e2e-host-');
    try {
      await assert.rejects(
        startService({
          config: makeConfig(),
          dataDir: dir,
          host: '0.0.0.0',
          port: 0,
          lockFile: null,
          secretStore: createMemorySecretStore('sk-e2e-host'),
          createGateway: () => gateway,
          createAnswer: () => undefined,
          createMemoryTools: () => [],
          log: null,
          info: () => undefined,
          error: () => undefined,
        }),
        (err: unknown) => {
          assert.ok(err instanceof ServiceStartError, `应抛 ServiceStartError，实际 ${String(err)}`);
          assert.equal(err.code, 'EHOST');
          return true;
        },
      );
    } finally {
      cleanupTempDir(dir);
    }
  });
});
