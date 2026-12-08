/**
 * `/mcp` Streamable HTTP 端点契约（M2 T6；依据 `.tmp/m2/reports/t6-plan.md` §3 / §4.1）。
 *
 * 真实链路：`createHttpServer` + `listen(0)`，请求走真实 `@modelcontextprotocol/sdk` 客户端
 * （`Client` + `StreamableHTTPClientTransport`）；只有工具背后的 gateway / index / answer 是假的。
 * 这是唯一能证明「线上 wire 契约」而不只是「工厂函数返回形状」的方式。
 *
 * 覆盖面（全部为真实 wire 行为）：
 * - 握手/协议：initialize 回显 + serverInfo、tools/list、`server/discover` → `-32601`、并发 initialize；
 * - 工具：search / answer / expand（命中、缺失、**无 index** 的 `NO_INDEX_SECTIONS`）；
 * - 传输边界：Accept 406、Content-Type 415、坏 JSON 400、body 超 4 MiB 413（chunked 实发 + 声明超限短路）；
 * - 路径/方法：`/mcp/` 404、非 POST 405 + `allow`、query 忽略、`/nope` 与既有 API 不回归；
 * - stateless/并发：无 session 头、连续 POST、两笔并发 `tools/call` 不串、通知 202；
 * - v2 客户端（`@modelcontextprotocol/client`）全链路互通。
 * 已知缺口：DSH **插件级**接入（需 cordis 宿主 boot，未做；同一 v2 客户端的 `server/discover`
 * auto 协商路径由 `tests/mcp-http-independent.test.ts` 的 `probeServer` 用例覆盖）。
 * 真实 `index.db` 的服务级 expand（E6）见 `tests/mcp-http-independent.test.ts`；
 * answer 热应用见 `tests/mcp-http-service.test.ts`（服务级，F2-E3）。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { defaultConfig } from '../src/config.js';
import { MCP_ALLOWED_METHOD } from '../src/mcp-http/index.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpIndex } from '../src/server/index.js';
import type {
  AnswerMode,
  AnswerRunner,
  GatewayRunner,
  KbSection,
  SearchContext,
  SearchHit,
  SearchResponse,
} from '../src/types.js';

const SECTION: KbSection = {
  uri: 'viking://kb/A.md',
  heading: '技能施法主链路',
  level: 2,
  text: '完整 section 正文',
};

/** `synaptex_answer` 的返回文本里必须出现这个标记：证明答案来自注入的进程内 fake。 */
const ANSWER_MARKER = 'in-process-fake-answer';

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

/** 并发用例的确定性延迟表：命中的 query 先睡指定毫秒，其它 query 立即返回。 */
const SEARCH_DELAY_MS: Readonly<Record<string, number>> = { 'slow-query': 60, 'fast-query': 10 };
/** 网关**完成**顺序：并发用例用它证明两笔请求真的交错，而不是被串行化。 */
const searchCompleted: string[] = [];

/** 假网关：记录调用参数，返回与 `tests/mcp.test.ts` 同形的单条命中。 */
const gateway: GatewayRunner = {
  async search(query, topK, context): Promise<SearchResponse> {
    searchCalls.push({ query, topK, context });
    const delay = SEARCH_DELAY_MS[query];
    if (delay !== undefined) {
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      searchCompleted.push(query);
    }
    const hit: SearchHit = {
      uri: SECTION.uri,
      heading: SECTION.heading,
      rank: 1,
      score: 0.92,
      lexical: 0.4,
      snippet: '片段',
    };
    return { query, results: [hit], latencyMs: 2, degraded: false };
  },
};

/**
 * 注入的 AnswerService spy：正常路径**必须**在进程内命中这里。
 *
 * 「不 spawn 子进程 / 不 boot DSH」的取证口径：返回体只可能由本对象产生
 * （标记文案 + `answerCalls` 恰好 1 次），而 `src/mcp-http/handler.ts` 只做
 * `createMcpServer({ gateway, sections, answer })` 的一次性接线（`src/mcp.ts` 的工具体
 * 直接 `await options.answer.answer(...)`），路由层不 import `node:child_process`。
 */
const answer: AnswerRunner = {
  async answer(query, topK, mode, context) {
    answerCalls.push({ query, topK, mode, context });
    return {
      query,
      answer: {
        points: [{ text: ANSWER_MARKER, citations: [`${SECTION.uri}#${SECTION.heading}`] }],
        citations: [`${SECTION.uri}#${SECTION.heading}`],
        chars: ANSWER_MARKER.length,
        tokensEstimate: 8,
      },
      results: [],
      latencyMs: 1,
      degraded: false,
      mode: mode ?? 'fast',
    };
  },
};

/** 最小假索引：`/api/search` 会调 `logRetrieval`，`synaptex_expand` 可读 section。 */
const index: HttpIndex = {
  counts: () => ({ documents: 1, sections: 1 }),
  logRetrieval: () => 7,
  logFeedback: () => undefined,
  getSections: (uri) => (uri === SECTION.uri ? [SECTION] : null),
};

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** 原始 HTTP 请求（`http.request`）：405/404 这类非 MCP 语义的响应只能这样断言。 */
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
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** MCP 客户端每次 POST 必须带的两个头（SDK 硬校验；缺任一个分别回 406/415）。 */
const MCP_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

/** 连一次真实 SDK 客户端，跑完即关（每例独立，避免共享 session/状态）。 */
async function withClient(port: number, run: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ name: 'synaptex-http-test', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    await client.close();
  }
}

/** 起一个回环 0 端口 server，返回实际端口（server 记进 `servers`，由 after 统一关）。 */
function listenServer(servers: http.Server[], server: http.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

/**
 * 只发请求头、声明超大 `content-length`、**不发 body**：命中 SDK 的「声明超限直接 413」短路分支
 * （`requestBody.js`：`Number(content-length) > max` 时在读取前就返回 tooLarge）。
 * 服务端写响应后会回收这条连接，所以 resolve 后主动 destroy，避免悬挂的请求体。
 */
function sendDeclaredOversize(port: number, declaredBytes: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void): void => {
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
          settle(() => {
            req.destroy();
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
          });
        });
      },
    );
    req.on('error', (err) => settle(() => reject(err)));
    // 只 flush 头：服务端在 content-length 超限时不必等 body 就会回 413。
    req.flushHeaders();
  });
}

function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  return content?.[0]?.text ?? '';
}

describe('`/mcp` Streamable HTTP 契约（T6）', () => {
  const servers: http.Server[] = [];
  let port = 0;
  /** 第二台 server：**不带 index**，专测 `NO_INDEX_SECTIONS` 分支。 */
  let noIndexPort = 0;

  before(async () => {
    port = await listenServer(servers, createHttpServer({ gateway, config: defaultConfig(), index, answer }));
    noIndexPort = await listenServer(servers, createHttpServer({ gateway, config: defaultConfig() }));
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
    searchCompleted.length = 0;
  });

  it('initialize：serverInfo.name=synaptex、协议版本回显、capabilities.tools 存在', async () => {
    // 1) 原始 POST：锁「协议版本回显」（客户端要 2025-06-18，服务端支持就原样回）。
    const raw = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'raw-probe', version: '0.0.0' },
        },
      }),
    });
    assert.equal(raw.status, 200);
    assert.match(raw.headers['content-type'] ?? '', /^application\/json/);
    // stateless：不签发 session。
    assert.equal(raw.headers['mcp-session-id'], undefined);
    const body = JSON.parse(raw.body) as {
      result?: {
        protocolVersion?: string;
        serverInfo?: { name?: string };
        capabilities?: { tools?: unknown };
      };
    };
    assert.equal(body.result?.protocolVersion, '2025-06-18');
    assert.equal(body.result?.serverInfo?.name, 'synaptex');
    assert.notEqual(body.result?.capabilities?.tools, undefined);

    // 2) SDK 客户端握手：同一个 server 也能被真实客户端正常初始化。
    await withClient(port, async (client) => {
      assert.equal(client.getServerVersion()?.name, 'synaptex');
      assert.notEqual(client.getServerCapabilities()?.tools, undefined);
    });
  });

  it('tools/list：恰好三个工具，且三份 inputSchema 是具体契约（非「是 object」）', async () => {
    await withClient(port, async (client) => {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name).sort(), [
        'synaptex_answer',
        'synaptex_expand',
        'synaptex_search',
      ]);
      // R-53：原来只断言 `typeof description === 'string'` / `typeof inputSchema === 'object'`，
      // 近乎恒真（任何注册过的工具都满足）。这里锁真实的 schema 形状（与 stdio 侧 mcp.test.ts 同源）。
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      const search = byName.get('synaptex_search');
      assert.ok(search);
      assert.match(String(search.description), /章节指针/);
      const searchProps = search.inputSchema.properties as Record<string, any>;
      assert.deepEqual(Object.keys(searchProps).sort(), ['federation', 'project', 'query', 'scopes', 'topK']);
      assert.deepEqual(search.inputSchema.required, ['query'], '唯一必填参数是 query');
      assert.equal(searchProps.federation?.type, 'boolean');
      assert.deepEqual(searchProps.scopes?.items?.enum, ['project', 'global']);
      assert.equal(searchProps.topK?.maximum, 50);

      const expand = byName.get('synaptex_expand');
      assert.ok(expand);
      assert.deepEqual(Object.keys(expand.inputSchema.properties as object).sort(), ['heading', 'uri']);
      assert.deepEqual([...(expand.inputSchema.required ?? [])].sort(), ['heading', 'uri']);

      const answerTool = byName.get('synaptex_answer');
      assert.ok(answerTool);
      const answerProps = answerTool.inputSchema.properties as Record<string, any>;
      assert.deepEqual(answerProps.mode?.enum, ['fast', 'deep', 'auto'], 'mode 三档必须是显式枚举');
      assert.deepEqual(answerTool.inputSchema.required, ['query']);
    });
  });

  it('tools/call synaptex_search：走注入网关一次并回既有 JSON 文本', async () => {
    await withClient(port, async (client) => {
      const result = await client.callTool({
        name: 'synaptex_search',
        arguments: { query: '施法', topK: 2, project: ' mltrunk ' },
      });
      assert.notEqual(result.isError, true);
      // 只调一次；project 前后空格被工具归一（与 stdio 同一实现）。
      assert.deepEqual(searchCalls, [{ query: '施法', topK: 2, context: { project: 'mltrunk' } }]);

      const text = firstText(result);
      assert.notEqual(text, '');
      const payload = JSON.parse(text) as { query: string; results: SearchHit[]; degraded: boolean };
      assert.equal(payload.query, '施法');
      assert.equal(payload.degraded, false);
      assert.equal(payload.results.length, 1);
      assert.equal(payload.results[0]?.uri, SECTION.uri);
      assert.equal(payload.results[0]?.heading, SECTION.heading);
    });
  });

  it('tools/call synaptex_answer：命中注入 AnswerService 一次，未派生任何子进程', async () => {
    await withClient(port, async (client) => {
      const result = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: '答一下', mode: 'fast' },
      });
      assert.notEqual(result.isError, true);
      assert.equal(answerCalls.length, 1);
      assert.equal(answerCalls[0]?.query, '答一下');
      assert.equal(answerCalls[0]?.mode, 'fast');

      // 返回体必须由注入的进程内 fake 产生（标记文案），即没有额外 spawn/boot 出一条独立 CLI/DSH 路径。
      const payload = JSON.parse(firstText(result)) as {
        answer: { points: Array<{ text: string }> };
        mode?: string;
      };
      assert.equal(payload.answer.points[0]?.text, ANSWER_MARKER);
      assert.equal(payload.mode, 'fast');
      // 调用结束后也没有第二次 answer 调用（异步派生路径会在这里留下第二笔记录）。
      assert.equal(answerCalls.length, 1);
    });
  });

  it('tools/call synaptex_expand：命中返回该 section 正文（与 stdio 逐字一致）', async () => {
    await withClient(port, async (client) => {
      const result = await client.callTool({
        name: 'synaptex_expand',
        arguments: { uri: SECTION.uri, heading: SECTION.heading },
      });
      assert.notEqual(result.isError, true);
      assert.equal(firstText(result), SECTION.text);
    });
  });

  it('tools/call synaptex_expand：heading 不存在 → isError + 逐字 `section not found: uri#heading`', async () => {
    await withClient(port, async (client) => {
      const result = await client.callTool({
        name: 'synaptex_expand',
        arguments: { uri: SECTION.uri, heading: '不存在的章节' },
      });
      assert.equal(result.isError, true);
      // R-53：前缀匹配太弱（换个人写 `section not found (x):` 也能过）；锁逐字文案，含 uri#heading。
      assert.equal(firstText(result), `section not found: ${SECTION.uri}#不存在的章节`);
    });
  });

  it('无 index 的 server：synaptex_expand → isError（NO_INDEX_SECTIONS 分支，同款逐字文案）', async () => {
    await withClient(noIndexPort, async (client) => {
      const result = await client.callTool({
        name: 'synaptex_expand',
        arguments: { uri: SECTION.uri, heading: SECTION.heading },
      });
      assert.equal(result.isError, true);
      assert.equal(firstText(result), `section not found: ${SECTION.uri}#${SECTION.heading}`);
    });
  });

  const REJECTED_METHODS = ['GET', 'HEAD', 'DELETE', 'OPTIONS', 'PUT', 'PATCH'] as const;

  it('非 POST /mcp（GET/HEAD/DELETE/OPTIONS/PUT/PATCH）→ 405 + allow: POST', async () => {
    for (const method of REJECTED_METHODS) {
      const res = await send(port, { method, path: '/mcp' });
      assert.equal(res.status, 405, `${method} 应 405`);
      // 断言用实现导出的常量（F5）：避免测试里写死 'POST' 与实现漂移。
      assert.equal(res.headers.allow, MCP_ALLOWED_METHOD, `${method} 的 allow`);
      assert.equal(res.headers['access-control-allow-origin'], undefined, `${method} 不应有 CORS 头`);
      if (method === 'HEAD') {
        // R-53 复核结论：这条**保留**——HEAD 不写 body 是传输层契约（不是行为弱断言），
        // 且 HEAD 下 405 状态与 allow 头已在上方锁定；改动它只会把 Node 的 HEAD 语义测成实现细节。
        assert.equal(res.body, '', 'HEAD 不写 body');
      } else {
        assert.deepEqual(JSON.parse(res.body), { error: 'method not allowed; use POST' }, method);
      }
    }
  });

  it('POST /mcp/ → 404 原形状（不做尾斜杠归一）', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/mcp/',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(res.status, 404);
    assert.deepEqual(JSON.parse(res.body), { error: 'not found', path: '/mcp/' });
  });

  it('GET /nope → 404 原形状（T5 回归：未命中页路由不改变既有 404）', async () => {
    const res = await send(port, { method: 'GET', path: '/nope' });
    assert.equal(res.status, 404);
    assert.deepEqual(JSON.parse(res.body), { error: 'not found', path: '/nope' });
  });

  it('既有 POST /api/search 仍可达（挂载 /mcp 未牵动 API 分发）', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/api/search',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '既有路由' }),
    });
    assert.equal(res.status, 200);
    const payload = JSON.parse(res.body) as { query?: string; queryId?: number };
    assert.equal(payload.query, '既有路由');
    assert.equal(payload.queryId, 7);
    assert.deepEqual(searchCalls, [{ query: '既有路由', topK: undefined, context: undefined }]);
  });

  it('Accept 缺 text/event-stream：406 + JSON-RPC -32000', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'tools/list' }),
    });
    assert.equal(res.status, 406);
    assert.match(res.headers['content-type'] ?? '', /^application\/json/);
    const body = JSON.parse(res.body) as {
      jsonrpc?: string;
      id?: unknown;
      error?: { code?: number; message?: string };
    };
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, null);
    assert.equal(body.error?.code, -32000);
    assert.match(body.error?.message ?? '', /Not Acceptable/);
  });

  it('Content-Type: text/plain：415 + JSON-RPC -32000', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'text/plain', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/list' }),
    });
    assert.equal(res.status, 415);
    const body = JSON.parse(res.body) as { error?: { code?: number; message?: string } };
    assert.equal(body.error?.code, -32000);
    assert.match(body.error?.message ?? '', /Unsupported Media Type/);
  });

  it('坏 JSON body：400 + -32700（SDK 读体/解析层，不落进业务 500）', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: '{',
    });
    assert.equal(res.status, 400);
    const body = JSON.parse(res.body) as { error?: { code?: number; message?: string } };
    assert.equal(body.error?.code, -32700);
    assert.match(body.error?.message ?? '', /Parse error/);
  });

  it('body 超 4 MiB（chunked 实发）：413 + -32000（命中 SDK 流式上限）', async (t) => {
    const oversizedBody = `{"jsonrpc":"2.0","id":104,"pad":"${'x'.repeat(4 * 1024 * 1024 + 1024)}"}`;
    const startedAt = Date.now();
    // `send()` 未显式设 content-length → Node 用 chunked，服务端只能边读边判 → 走 SDK 的流式上限分支。
    const res = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: oversizedBody,
    });
    const elapsedMs = Date.now() - startedAt;
    t.diagnostic(`413 chunked：body ${oversizedBody.length} bytes，往返 ${elapsedMs}ms`);
    assert.equal(res.status, 413);
    const body = JSON.parse(res.body) as { error?: { code?: number; message?: string } };
    assert.equal(body.error?.code, -32000);
    assert.match(body.error?.message ?? '', /Payload Too Large/);
  });

  it('body 超 4 MiB（声明 content-length 短路）：413 + -32000，服务端不读 body', async (t) => {
    const startedAt = Date.now();
    const res = await sendDeclaredOversize(port, 4 * 1024 * 1024 + 1);
    t.diagnostic(`413 声明超限短路：往返 ${Date.now() - startedAt}ms`);
    assert.equal(res.status, 413);
    const body = JSON.parse(res.body) as { error?: { code?: number; message?: string } };
    assert.equal(body.error?.code, -32000);
    assert.match(body.error?.message ?? '', /Payload Too Large/);
  });

  it('stateless：无 mcp-session-id、initialize 回显协议版本、连续两次 POST 均 200', async () => {
    const initialize = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 105,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'stateless-probe', version: '0.0.0' },
        },
      }),
    });
    assert.equal(initialize.status, 200);
    assert.equal(initialize.headers['mcp-session-id'], undefined);
    const initBody = JSON.parse(initialize.body) as { result?: { protocolVersion?: string } };
    assert.equal(initBody.result?.protocolVersion, '2025-06-18');

    // 第二个 POST 不带 session / 不带 mcp-protocol-version：stateless 语义下必须照常 200。
    const list = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 106, method: 'tools/list' }),
    });
    assert.equal(list.status, 200);
    assert.equal(list.headers['mcp-session-id'], undefined);
    const listBody = JSON.parse(list.body) as { result?: { tools?: Array<{ name: string }> } };
    assert.equal(listBody.result?.tools?.length, 3);
  });

  it('通知 notifications/initialized：202 空体（无 JSON-RPC 响应）', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(res.status, 202);
    assert.equal(res.body, '');
  });

  it('POST /mcp?probe=1：query 被忽略，tools/list 仍 200 + 3 工具', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/mcp?probe=1',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 109, method: 'tools/list' }),
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { result?: { tools?: Array<{ name: string }> } };
    assert.deepEqual(
      body.result?.tools?.map((tool) => tool.name).sort(),
      ['synaptex_answer', 'synaptex_expand', 'synaptex_search'],
    );
  });

  it('未知 JSON-RPC 方法 server/discover：200 + error -32601（id 回显、不落 500）', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 110, method: 'server/discover', params: {} }),
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as {
      id?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    assert.equal(body.id, 110);
    assert.equal(body.result, undefined);
    assert.equal(body.error?.code, -32601);
  });

  it('并发两个 initialize：均 200、均无 mcp-session-id', async () => {
    const initializeBody = (id: number): string => JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: `concurrent-${id}`, version: '0.0.0' },
      },
    });
    const [first, second] = await Promise.all([
      send(port, { method: 'POST', path: '/mcp', headers: MCP_HEADERS, body: initializeBody(111) }),
      send(port, { method: 'POST', path: '/mcp', headers: MCP_HEADERS, body: initializeBody(112) }),
    ]);
    for (const res of [first, second]) {
      assert.equal(res.status, 200);
      assert.equal(res.headers['mcp-session-id'], undefined);
      const body = JSON.parse(res.body) as { result?: { protocolVersion?: string } };
      assert.equal(body.result?.protocolVersion, '2025-06-18');
    }
  });

  it('并发两笔 tools/call：各回自己的文本、完成顺序 10ms 先于 60ms（无串扰）', async () => {
    await withClient(port, async (client) => {
      const [slow, fast] = await Promise.all([
        client.callTool({ name: 'synaptex_search', arguments: { query: 'slow-query' } }),
        client.callTool({ name: 'synaptex_search', arguments: { query: 'fast-query' } }),
      ]);
      const slowPayload = JSON.parse(firstText(slow)) as { query: string };
      const fastPayload = JSON.parse(firstText(fast)) as { query: string };
      assert.equal(slowPayload.query, 'slow-query');
      assert.equal(fastPayload.query, 'fast-query');
      // 两笔都延迟、且慢的先发：完成顺序仍应是 10ms 的那笔先回来（证明真的并发，不是串行排队）。
      assert.deepEqual(searchCompleted, ['fast-query', 'slow-query']);
      assert.equal(searchCalls.length, 2);
    });
  });

  it('未知工具 synaptex_nope：200 + result isError（实测：SDK 把 -32602 包成工具错误内容）', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/mcp',
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 108,
        method: 'tools/call',
        params: { name: 'synaptex_nope', arguments: {} },
      }),
    });
    assert.equal(res.status, 200);
    // 实测（SDK 1.32.2）：未知工具不是 JSON-RPC error 响应，而是 result.isError=true +
    // 文本 `MCP error -32602: Tool synaptex_nope not found`；HTTP 仍是 200，进程不崩。
    const body = JSON.parse(res.body) as {
      id?: unknown;
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
      error?: unknown;
    };
    assert.equal(body.id, 108);
    assert.equal(body.error, undefined);
    assert.equal(body.result?.isError, true);
    const text = body.result?.content?.[0]?.text ?? '';
    assert.match(text, /-32602/);
    assert.match(text, /synaptex_nope/);
  });

  it('v2 客户端（@modelcontextprotocol/client）互通：initialize / tools/list / tools/call 全链路', async (t) => {
    interface V2ToolResult {
      content?: Array<{ text?: string }>;
      isError?: boolean;
    }
    interface V2Client {
      connect(transport: unknown): Promise<void>;
      listTools(): Promise<{ tools: Array<{ name: string }> }>;
      callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<V2ToolResult>;
      close(): Promise<void>;
    }
    interface V2Module {
      Client: new (info: { name: string; version: string }) => V2Client;
      StreamableHTTPClientTransport: new (url: URL) => unknown;
    }

    // 该包是 `@deepseek-ai/dsh-mcp-client` 的**传递**依赖，不是本仓库直接依赖（不进 package.json）；
    // 用变量说明符动态导入：缺失时 TS 构建不受影响，运行时 skip。
    const v2Specifier = '@modelcontextprotocol/client';
    let v2: V2Module;
    try {
      v2 = (await import(v2Specifier)) as V2Module;
    } catch {
      t.skip('@modelcontextprotocol/client 未安装（传递依赖缺失），跳过 v2 互通');
      return;
    }

    const client = new v2.Client({ name: 'synaptex-v2-test', version: '0.0.0' });
    const transport = new v2.StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name).sort(), [
        'synaptex_answer',
        'synaptex_expand',
        'synaptex_search',
      ]);
      const result = await client.callTool({
        name: 'synaptex_search',
        arguments: { query: 'v2 互通' },
      });
      assert.notEqual(result.isError, true);
      const text = result.content?.[0]?.text ?? '';
      assert.notEqual(text, '');
      const payload = JSON.parse(text) as { query: string };
      assert.equal(payload.query, 'v2 互通');
    } finally {
      await client.close();
    }
  });
});
