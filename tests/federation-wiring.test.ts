/**
 * M1.3 T5 接线测试：sources 工厂 + HTTP / MCP / CLI 三个入口的联邦开关与关闭态逐字兼容。
 *
 * 覆盖：
 * - `src/sources/index.ts`：配置 → 适配器工厂（http/mcp）、薄包装元数据、close 幂等；
 * - HTTP：真实 `node:http` server（`127.0.0.1:0`）+ 内存 fake KB / 注入 fake 记忆源，
 *   断言关闭态 JSON 逐字不变、请求级 federation 覆盖配置、非法值 400、answer 不接联邦、
 *   server close 关闭记忆工具、记忆源失败只降级 federation；
 * - MCP：`InMemoryTransport` 直连（零子进程），断言 schema、开关语义、output 可选键、answer/expand 不调记忆工具；
 * - CLI：`spawn dist/src/cli.js search` + 进程内 mock OpenViking/记忆 HTTP server 3 例（开启联邦 / `--no-federation` / 无 memoryTools），另有参数解析失败路径（不触真实网络）。
 *
 * 安全：fake `MemoryToolSource` 由 `createMemoryTools({ createSource })` 注入，不连真实 OpenViking；
 * CLI 的 `SYNAPTEX_HOME` 只指向 `makeTempDir()`（`<repo>/.tmp/tests/**`）并清理。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { defaultConfig, resolveMemoryTools } from '../src/config.js';
import { buildFederatedGateway, closeMemoryTools, wrapMemoryTool } from '../src/sources/index.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpServerOptions } from '../src/server/index.js';
import { createMcpServer } from '../src/mcp.js';
import {
  createMemoryToolSource,
  createMemoryTools,
} from '../src/sources/index.js';
import { HttpMemorySource } from '../src/sources/http-memory.js';
import { McpMemorySource } from '../src/sources/mcp-memory.js';
import type { FederationTool } from '../src/federation.js';
import { FederatedGateway } from '../src/federation.js';
import type {
  AnswerMode,
  AnswerRunner,
  AppConfig,
  GatewayRunner,
  KbSection,
  MemorySearchOptions,
  MemoryToolSource,
  SearchContext,
  SearchHit,
  SearchResponse,
  SectionStore,
  ToolHit,
} from '../src/types.js';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';

// ---------------------------------------------------------------------------
// 通用 fake：KB 网关 / 记忆源 / 配置
// ---------------------------------------------------------------------------

const KB_RESULTS: SearchHit[] = [
  {
    uri: 'viking://resources/mlbb/battle/skills.md',
    heading: '技能施法主链路',
    rank: 1,
    score: 0.91,
    lexical: 0.5,
    snippet: '施法主链路片段',
  },
  {
    uri: 'viking://resources/mlbb/battle/state.md',
    heading: '状态同步',
    rank: 2,
    score: 0.72,
    lexical: 0.3,
    snippet: '状态同步片段',
  },
];

const DEFAULT_HIT: ToolHit = {
  toolId: 'ovmem',
  entryId: 'viking://user/default/memories/m1.md',
  title: 'M1 记忆',
  snippet: '记忆摘要片段',
  score: 0.8,
};

/** 裸 KB 网关的确定性响应（关闭态逐字对比的基准）。 */
function expectedKbResponse(query: string): SearchResponse {
  return {
    query,
    results: KB_RESULTS.map((hit) => ({ ...hit })),
    latencyMs: 3,
    degraded: false,
  };
}

interface KbHarness {
  gateway: GatewayRunner;
  calls: Array<{ query: string; topK?: number; context?: SearchContext }>;
}

/** 内存 fake KB：记录调用并返回固定结果，不访问真实 OpenViking。 */
function makeKb(): KbHarness {
  const calls: KbHarness['calls'] = [];
  const gateway: GatewayRunner = {
    async search(query, topK, context) {
      calls.push({ query, topK, context });
      return expectedKbResponse(query);
    },
  };
  return { gateway, calls };
}

interface FakeSource extends MemoryToolSource {
  calls: Array<{ query: string; options: MemorySearchOptions }>;
  closeCalls: number;
  failWith: Error | undefined;
  setHits(hits: readonly ToolHit[]): void;
}

/** 注入用 fake 记忆源：可记录调用、失败、替换命中。 */
function makeFakeSource(id = 'ovmem'): FakeSource {
  let hits: ToolHit[] = [{ ...DEFAULT_HIT, toolId: id }];
  const source: FakeSource = {
    id,
    calls: [],
    closeCalls: 0,
    failWith: undefined,
    setHits(next) {
      hits = next.map((hit) => ({ ...hit }));
    },
    async search(query, options) {
      source.calls.push({ query, options });
      if (source.failWith !== undefined) throw source.failWith;
      return hits.map((hit) => ({ ...hit, toolId: id }));
    },
    close() {
      source.closeCalls += 1;
    },
  };
  return source;
}

/** 含一个 http 记忆工具的配置；enabled 控制 `federation.enabled`。 */
function memoryConfig(options: { enabled?: boolean; scopeMap?: Record<string, string> } = {}): AppConfig {
  const config = defaultConfig();
  const tool = {
    id: 'ovmem',
    transport: 'http' as const,
    url: 'http://127.0.0.1:1',
    ...(options.scopeMap === undefined
      ? { targetUri: 'viking://user/default/memories' }
      : { scopeMap: options.scopeMap }),
  };
  config.memoryTools = [tool];
  config.federation = { enabled: options.enabled === true };
  return config;
}

/** 用注入点把 fake 记忆源包成 Federation 工具（元数据来自配置）。 */
function makeTools(config: AppConfig, source: FakeSource): FederationTool[] {
  return createMemoryTools(config, { createSource: () => source });
}

/** 用配置派生值 + fake 源构造真实 FederatedGateway（MCP 侧接线用）。 */
function makeWiredGateway(config: AppConfig, kb: GatewayRunner, source: FakeSource): GatewayRunner {
  const resolved = resolveMemoryTools(config);
  return buildFederatedGateway(kb, makeTools(config, source), {
    enabled: resolved.enabled,
    maxRefs: resolved.maxRefs,
    perToolLimit: resolved.perToolLimit,
    timeoutMs: resolved.timeoutMs,
    defaultProject: 'mltrunk',
  });
}

// ---------------------------------------------------------------------------
// HTTP 测试基建：真实 server（127.0.0.1:0）
// ---------------------------------------------------------------------------

interface RunningServer {
  baseUrl: string;
  close(): Promise<void>;
}

async function startServer(options: HttpServerOptions): Promise<RunningServer> {
  const server: Server = createHttpServer(options);
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function postJson(baseUrl: string, pathname: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** 轮询等待条件成立（server 'close' 事件回调是异步触发）。 */
async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

// ---------------------------------------------------------------------------
// 1) sources/index：工厂、薄包装元数据、close 幂等
// ---------------------------------------------------------------------------

describe('sources/index：记忆工具工厂与关闭', () => {
  it('未配置 memoryTools → 空工具集；buildFederatedGateway 返回裸 gateway（引用相等）', async () => {
    const tools = createMemoryTools(defaultConfig());
    assert.deepEqual(tools, []);
    await closeMemoryTools(tools);
    await closeMemoryTools(tools);

    const kb = makeKb();
    const wired = buildFederatedGateway(kb.gateway, tools, {
      enabled: true,
      maxRefs: 3,
      perToolLimit: 3,
      timeoutMs: 800,
    });
    assert.equal(wired, kb.gateway, '无工具时必须返回裸 gateway，保证关闭态零改动');
  });

  it('默认工厂按 transport 构造真实适配器（HttpMemorySource / McpMemorySource，不触网）', async () => {
    const httpConfig = defaultConfig();
    httpConfig.memoryTools = [{ id: 'http1', transport: 'http', url: 'http://127.0.0.1:1' }];
    const mcpConfig = defaultConfig();
    mcpConfig.memoryTools = [{ id: 'mcp1', transport: 'mcp', url: 'http://127.0.0.1:1/mcp' }];

    const httpSource = createMemoryToolSource(httpConfig.memoryTools[0]!);
    const mcpSource = createMemoryToolSource(mcpConfig.memoryTools[0]!);
    assert.ok(httpSource instanceof HttpMemorySource);
    assert.ok(mcpSource instanceof McpMemorySource);

    // createMemoryTools 返回薄包装（不是适配器实例），id 保留。
    const httpTools = createMemoryTools(httpConfig);
    assert.equal(httpTools.length, 1);
    assert.equal(httpTools[0]?.id, 'http1');
    assert.equal(httpTools[0] instanceof HttpMemorySource, false);
    await closeMemoryTools(httpTools);
  });

  it('薄包装挂 T4 元数据并转发 search/close；close 幂等（只关一次）', async () => {
    const config = memoryConfig({ scopeMap: { mltrunk: 'viking://user/default/memories/peers/x' } });
    config.memoryTools = [{
      id: 'ovmem',
      transport: 'http',
      url: 'http://127.0.0.1:1',
      scopeMap: { mltrunk: 'viking://user/default/memories/peers/x' },
      quota: 1,
      timeoutMs: 1200,
    }];
    const source = makeFakeSource();
    const tools = makeTools(config, source);
    const tool = tools[0]!;

    assert.equal(tool.id, 'ovmem');
    assert.equal(tool.enabled, true);
    assert.deepEqual(tool.scopeMap, { mltrunk: 'viking://user/default/memories/peers/x' });
    assert.equal(tool.targetUri, undefined);
    assert.equal(tool.quota, 1);
    assert.equal(tool.timeoutMs, 1200);

    const hits = await tool.search('施法', { project: 'mltrunk', limit: 1, timeoutMs: 1200 });
    assert.equal(hits.length, 1);
    assert.deepEqual(source.calls, [{
      query: '施法',
      options: { project: 'mltrunk', limit: 1, timeoutMs: 1200 },
    }]);

    await closeMemoryTools(tools);
    await closeMemoryTools(tools);
    assert.equal(source.closeCalls, 1, '重复关闭不得二次执行底层 close');
  });
});

// ---------------------------------------------------------------------------
// 2) HTTP /api/search：开关优先级、关闭态逐字、400、answer 隔离、生命周期
// ---------------------------------------------------------------------------

describe('HTTP /api/search 联邦接线', () => {
  it('关闭态：config 关闭且请求不带/federation=false → JSON 与裸 gateway 逐字相同', async () => {
    for (const body of [
      { query: 'q' },
      { query: 'q', federation: false },
    ]) {
      const config = memoryConfig({ enabled: false });
      const source = makeFakeSource();
      const kb = makeKb();
      const server = await startServer({
        gateway: kb.gateway,
        config,
        memoryTools: makeTools(config, source),
      });
      try {
        const res = await postJson(server.baseUrl, '/api/search', body);
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.equal(
          text,
          JSON.stringify(expectedKbResponse('q')),
          `关闭态响应必须逐字一致（body=${JSON.stringify(body)}）`,
        );
        assert.equal(source.calls.length, 0, '关闭态零记忆工具调用');
      } finally {
        await server.close();
      }
    }
  });

  it('请求级 federation=true 在配置关闭时也能开启；KB results 不变、toolRefs/federation 追加', async () => {
    const config = memoryConfig({ enabled: false });
    const source = makeFakeSource();
    const kb = makeKb();
    const server = await startServer({
      gateway: kb.gateway,
      config,
      memoryTools: makeTools(config, source),
    });
    try {
      const res = await postJson(server.baseUrl, '/api/search', { query: 'q', federation: true });
      assert.equal(res.status, 200);
      const body = (await res.json()) as SearchResponse;
      const baseline = expectedKbResponse('q');

      assert.deepEqual(body.results, baseline.results, 'KB results 必须与关闭态 deepEqual');
      assert.equal(body.degraded, false);
      assert.equal(typeof body.latencyMs, 'number');
      // 键顺序：KB 原键 + 尾部追加 toolRefs/federation。
      assert.deepEqual(Object.keys(body), [
        'query',
        'results',
        'latencyMs',
        'degraded',
        'toolRefs',
        'federation',
      ]);
      assert.deepEqual(body.toolRefs, [{
        toolId: 'ovmem',
        entryId: DEFAULT_HIT.entryId,
        title: DEFAULT_HIT.title,
        snippet: DEFAULT_HIT.snippet,
        score: DEFAULT_HIT.score,
      }]);
      assert.deepEqual(body.federation, { tried: ['ovmem'], degraded: false });
      assert.equal(source.calls.length, 1);
      // targetUri 缺省（非 scopeMap）：不下传 project；limit/timeout 用 federation 缺省。
      assert.deepEqual(source.calls[0], {
        query: 'q',
        options: { project: undefined, limit: 3, timeoutMs: 800 },
      });
    } finally {
      await server.close();
    }
  });

  it('配置 enabled=true + 请求 federation=false 时逐字回到关闭态且零调用', async () => {
    const config = memoryConfig({ enabled: true });
    const source = makeFakeSource();
    const server = await startServer({
      gateway: makeKb().gateway,
      config,
      memoryTools: makeTools(config, source),
    });
    try {
      const res = await postJson(server.baseUrl, '/api/search', { query: 'q', federation: false });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), JSON.stringify(expectedKbResponse('q')));
      assert.equal(source.calls.length, 0);
    } finally {
      await server.close();
    }
  });

  it('配置 enabled=true 时默认开启；scopeMap 命中 → 下传 project、toolRef 继承 project', async () => {
    const config = memoryConfig({
      enabled: true,
      scopeMap: { mltrunk: 'viking://user/default/memories' },
    });
    const source = makeFakeSource();
    const server = await startServer({
      gateway: makeKb().gateway,
      config,
      memoryTools: makeTools(config, source),
      defaultProject: 'mltrunk',
    });
    try {
      const res = await postJson(server.baseUrl, '/api/search', { query: 'q', project: 'mltrunk' });
      assert.equal(res.status, 200);
      const body = (await res.json()) as SearchResponse;
      assert.deepEqual(body.results, expectedKbResponse('q').results);
      assert.deepEqual(body.federation, { tried: ['ovmem'], degraded: false });
      assert.equal(body.toolRefs?.length, 1);
      assert.equal(body.toolRefs?.[0]?.project, 'mltrunk');
      assert.equal(source.calls.length, 1);
      assert.deepEqual(source.calls[0]?.options, { project: 'mltrunk', limit: 3, timeoutMs: 800 });
    } finally {
      await server.close();
    }
  });

  it('非法 federation 值（非 boolean）→ 400 且不调用记忆工具', async () => {
    const config = memoryConfig({ enabled: true });
    const source = makeFakeSource();
    const server = await startServer({
      gateway: makeKb().gateway,
      config,
      memoryTools: makeTools(config, source),
    });
    try {
      for (const federation of ['yes', 'true', 1, 0, [], {}, null]) {
        const res = await postJson(server.baseUrl, '/api/search', { query: 'q', federation });
        assert.equal(res.status, 400, `federation=${JSON.stringify(federation)} 应 400`);
        const payload = (await res.json()) as { error: string };
        assert.match(payload.error, /federation/);
      }
      assert.equal(source.calls.length, 0);
    } finally {
      await server.close();
    }
  });

  it('无 memoryTools 时不安装 wrapper：federation 键合法但不生效、响应键集与旧形状一致', async () => {
    const kb = makeKb();
    const server = await startServer({ gateway: kb.gateway, config: defaultConfig() });
    try {
      const res = await postJson(server.baseUrl, '/api/search', { query: 'q', federation: true });
      assert.equal(res.status, 200);
      const body = (await res.json()) as SearchResponse;
      assert.deepEqual(body, expectedKbResponse('q'));
      assert.deepEqual(Object.keys(body).sort(), ['degraded', 'latencyMs', 'query', 'results']);
      // 请求级开关被解析进 context（即使没有 wrapper），KB 调用参数不变。
      assert.deepEqual(kb.calls[0]?.context, { federation: true });
    } finally {
      await server.close();
    }
  });

  it('/api/answer 继续用裸 gateway：记忆工具零调用、输出无 toolRefs/federation', async () => {
    const config = memoryConfig({ enabled: true });
    const source = makeFakeSource();
    const answerCalls: Array<{ query: string; topK?: number; mode?: AnswerMode }> = [];
    const answer: AnswerRunner = {
      async answer(query, topK, mode) {
        answerCalls.push({ query, topK, mode });
        return {
          query,
          answer: { points: [], citations: [], chars: 0, tokensEstimate: 0 },
          results: [],
          latencyMs: 1,
          degraded: false,
          mode: mode ?? 'auto',
        };
      },
    };
    const server = await startServer({
      gateway: makeKb().gateway,
      config,
      memoryTools: makeTools(config, source),
      answer,
    });
    try {
      const res = await postJson(server.baseUrl, '/api/answer', { query: 'q', mode: 'fast' });
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.deepEqual(
        Object.keys(body).sort(),
        ['answer', 'degraded', 'latencyMs', 'mode', 'query', 'results'],
      );
      assert.equal(source.calls.length, 0, 'answer 路径不得调用记忆工具');
      assert.equal(answerCalls.length, 1);
    } finally {
      await server.close();
    }
  });

  it('记忆源失败只降级 federation：HTTP 200、KB 不变、toolRefs 省略', async () => {
    const config = memoryConfig({ enabled: true });
    const source = makeFakeSource();
    source.failWith = new Error('memory server down');
    const server = await startServer({
      gateway: makeKb().gateway,
      config,
      memoryTools: makeTools(config, source),
    });
    try {
      const res = await postJson(server.baseUrl, '/api/search', { query: 'q' });
      assert.equal(res.status, 200, '记忆源失败不得改变 HTTP 状态码');
      const body = (await res.json()) as SearchResponse;
      assert.deepEqual(body.results, expectedKbResponse('q').results);
      assert.equal(body.degraded, false, 'KB degraded 不得被记忆源失败污染');
      assert.equal(body.toolRefs, undefined);
      assert.deepEqual(body.federation, {
        tried: ['ovmem'],
        degraded: true,
        errors: ['ovmem: memory server down'],
      });
    } finally {
      await server.close();
    }
  });

  it('记忆工具 URL 凭据不进入 federation.errors（审查 S-1 复现：响应脱敏 + KB 不变）', async () => {
    // 配置层已拒绝 userinfo；这里模拟“运行期已构造出带凭据适配器”的审查场景，
    // 断言错误链（适配器 → Federation）不会把凭据/完整 URL 写进响应。
    const password = 's3cr3t-token';
    const username = 'alice';
    const targetUri = 'viking://user/default/memories';
    const source = new HttpMemorySource({
      id: 'ovmem',
      url: `http://${username}:${password}@127.0.0.1:1`,
      targetUri,
    });
    const tools = [wrapMemoryTool(source, { id: 'ovmem', transport: 'http', url: 'http://127.0.0.1:1', targetUri })];
    const config = memoryConfig({ enabled: true });
    const server = await startServer({ gateway: makeKb().gateway, config, memoryTools: tools });
    try {
      const res = await postJson(server.baseUrl, '/api/search', { query: 'q' });
      assert.equal(res.status, 200, '凭据错误不得改变 HTTP 状态码');
      const body = (await res.json()) as SearchResponse;
      assert.deepEqual(body.results, expectedKbResponse('q').results, 'KB 结果必须不变');
      assert.equal(body.federation?.degraded, true);
      assert.deepEqual(body.federation?.tried, ['ovmem']);
      const serialized = JSON.stringify(body.federation);
      assert.equal(serialized.includes(password), false, 'federation.errors 不得含凭据');
      assert.equal(serialized.includes(username), false, 'federation.errors 不得含用户名');
      assert.equal(serialized.includes('/api/v1/search/find'), false, 'federation.errors 不得含完整 URL');
      assert.match(serialized, /凭据|网络连接失败/, '应为稳定脱敏文案');
    } finally {
      await server.close();
    }
  });

  it('server close 关闭记忆工具（幂等，不会二次 close）', async () => {
    const config = memoryConfig({ enabled: true });
    const source = makeFakeSource();
    const tools = makeTools(config, source);
    const server = await startServer({ gateway: makeKb().gateway, config, memoryTools: tools });
    await server.close();
    await waitFor(() => source.closeCalls === 1);
    await closeMemoryTools(tools);
    assert.equal(source.closeCalls, 1, '重复关闭不得二次执行底层 close');
  });
});

// ---------------------------------------------------------------------------
// 3) MCP synaptex_search：schema、开关语义、answer/expand 隔离
// ---------------------------------------------------------------------------

const SECTION: KbSection = {
  uri: 'viking://resources/mlbb/battle/skills.md',
  heading: '技能施法主链路',
  level: 2,
  text: '完整 section 正文',
};

const fakeSections: SectionStore = {
  getSections(uri) {
    return uri === SECTION.uri ? [SECTION] : null;
  },
};

function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  return content?.[0]?.text ?? '';
}

/** MCP synaptex_search 的旧输出形状（关闭态基准）。 */
function expectedMcpSearchOutput(query: string): Record<string, unknown> {
  return {
    query,
    degraded: false,
    results: KB_RESULTS.map((hit) => ({
      uri: hit.uri,
      heading: hit.heading,
      rank: hit.rank,
      score: hit.score,
      snippet: hit.snippet,
    })),
  };
}

interface McpOptions {
  gateway: GatewayRunner;
  answer?: AnswerRunner;
}

async function withMcp(options: McpOptions, run: (client: Client) => Promise<void>): Promise<void> {
  const server = createMcpServer({
    gateway: options.gateway,
    sections: fakeSections,
    ...(options.answer === undefined ? {} : { answer: options.answer }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'synaptex-wiring-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

describe('MCP 联邦接线', () => {
  it('MCP 工具面只有 synaptex_answer：schema 无 federation，含可选 workspace；search/expand 已移除', async () => {
    await withMcp({ gateway: makeKb().gateway }, async (client) => {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name), ['synaptex_answer']);
      const search = tools.find((tool) => tool.name === 'synaptex_search');
      assert.equal(search, undefined);

      const answer = tools.find((tool) => tool.name === 'synaptex_answer');
      assert.ok(answer);
      const answerProps = answer.inputSchema.properties as Record<string, any>;
      assert.equal(answerProps.federation, undefined);
      assert.equal(answerProps.workspace?.type, 'string');
      assert.deepEqual(answer.inputSchema.required, ['query']);
      const expand = tools.find((tool) => tool.name === 'synaptex_expand');
      assert.equal(expand, undefined);
    });
  });

  it('MCP 回退不启用记忆工具联邦：配置开启也零记忆工具调用、输出无 toolRefs/federation', async () => {
    const config = memoryConfig({ enabled: true });
    const source = makeFakeSource();
    const gateway = makeWiredGateway(config, makeKb().gateway, source);
    await withMcp({ gateway }, async (client) => {
      const result = await client.callTool({ name: 'synaptex_answer', arguments: { query: 'q' } });
      assert.equal(result.isError, undefined);
      assert.deepEqual(JSON.parse(firstText(result)), expectedMcpSearchOutput('q'));
      assert.equal(source.calls.length, 0);
    });
  });

  it('MCP 回退 JSON 形状固定：只有 query/degraded/results，KB results 不变', async () => {
    const config = memoryConfig({ enabled: true });
    const source = makeFakeSource();
    const gateway = makeWiredGateway(config, makeKb().gateway, source);
    await withMcp({ gateway }, async (client) => {
      const result = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: 'q' },
      });
      assert.equal(result.isError, undefined);
      const body = JSON.parse(firstText(result)) as Record<string, any>;
      assert.deepEqual(body.results, expectedMcpSearchOutput('q').results);
      assert.deepEqual(Object.keys(body), ['query', 'degraded', 'results']);
      assert.equal(source.calls.length, 0);
    });
  });

  it('MCP 未暴露 federation 参数：即使配置开启也无 toolRefs/federation 且零调用', async () => {
    const config = memoryConfig({ enabled: true });
    const source = makeFakeSource();
    const gateway = makeWiredGateway(config, makeKb().gateway, source);
    await withMcp({ gateway }, async (client) => {
      const result = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: 'q' },
      });
      assert.deepEqual(JSON.parse(firstText(result)), expectedMcpSearchOutput('q'));
      assert.equal(source.calls.length, 0);
    });
  });

  it('synaptex_answer 回退不调用记忆工具、输出无 toolRefs/federation；expand 已移除', async () => {
    const config = memoryConfig({ enabled: true });
    const source = makeFakeSource();
    const answer: AnswerRunner = {
      async answer(query, _topK, mode) {
        return {
          query,
          answer: { points: [], citations: [], chars: 0, tokensEstimate: 0 },
          results: [],
          latencyMs: 1,
          degraded: false,
          mode: mode ?? 'auto',
        };
      },
    };
    const gateway = makeWiredGateway(config, makeKb().gateway, source);
    await withMcp({ gateway, answer }, async (client) => {
      const answered = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: 'q', mode: 'fast' },
      });
      assert.equal(answered.isError, undefined);
      const answerBody = JSON.parse(firstText(answered)) as Record<string, unknown>;
      assert.deepEqual(Object.keys(answerBody).sort(), ['degraded', 'query', 'results']);

      const expanded = await client.callTool({
        name: 'synaptex_expand',
        arguments: { uri: SECTION.uri, heading: SECTION.heading },
      });
      assert.equal(expanded.isError, true);
      assert.equal(source.calls.length, 0, 'answer/expand 路径不得调用记忆工具');
    });
  });

  it('MCP 不触发记忆源调用：失败源不影响 synaptex_answer 回退（不返 isError、无 federation 字段）', async () => {
    const config = memoryConfig({ enabled: true });
    const source = makeFakeSource();
    source.failWith = new Error('mem boom');
    const gateway = makeWiredGateway(config, makeKb().gateway, source);
    await withMcp({ gateway }, async (client) => {
      const result = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: 'q' },
      });
      assert.equal(result.isError, undefined);
      const body = JSON.parse(firstText(result)) as Record<string, any>;
      assert.deepEqual(body.results, expectedMcpSearchOutput('q').results);
      assert.equal(body.toolRefs, undefined);
      assert.equal(body.federation, undefined);
      assert.equal(source.calls.length, 0, 'MCP 回退不启用记忆工具联邦');
    });
  });
});

// ---------------------------------------------------------------------------
// 4) CLI --federation / --no-federation 参数解析（spawn，仅失败路径，不触网）
// ---------------------------------------------------------------------------

const CLI_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'cli.js');

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: readonly string[], synaptexHome: string): CliRun {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: WORKSPACE_ROOT,
    encoding: 'utf8',
    env: { ...process.env, SYNAPTEX_HOME: synaptexHome },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

describe('CLI search：--federation / --no-federation 解析', () => {
  it('非法 federation 取值 exit 2、stderr 提示、stdout 无 JSON（不进入网络/索引）', () => {
    const synaptexHome = makeTempDir('wiring-cli-bad-');
    try {
      const cases: ReadonlyArray<{ args: string[]; expectedStderr: string }> = [
        { args: ['search', '--federation=maybe', 'q'], expectedStderr: '--federation 需为 true/false' },
        { args: ['search', '--federation=', 'q'], expectedStderr: '--federation 需为 true/false' },
        { args: ['search', '--no-federation=1', 'q'], expectedStderr: '--no-federation 不接受取值' },
      ];
      for (const { args, expectedStderr } of cases) {
        const run = runCli(args, synaptexHome);
        assert.equal(run.status, 2, `exit code 应为 2：synaptex ${args.join(' ')}\nstderr=${run.stderr}`);
        assert.ok(
          run.stderr.includes(expectedStderr),
          `stderr 应包含「${expectedStderr}」：synaptex ${args.join(' ')}\nstderr=${run.stderr}`,
        );
        assert.equal(run.stdout.trim(), '', `解析失败不得输出 JSON：synaptex ${args.join(' ')}`);
      }
    } finally {
      cleanupTempDir(synaptexHome);
    }
  });

  it('裸 --federation / --no-federation 解析合法（缺 query 才 exit 2 用法提示）', () => {
    const synaptexHome = makeTempDir('wiring-cli-ok-');
    try {
      for (const args of [
        ['search', '--federation'],
        ['search', '--no-federation'],
        ['search', '--federation=false', '--no-federation'],
      ]) {
        const run = runCli(args, synaptexHome);
        assert.equal(run.status, 2, `缺 query 应 exit 2：synaptex ${args.join(' ')}\nstderr=${run.stderr}`);
        assert.ok(run.stderr.includes('用法'), `应走用法分支而非参数错误：${run.stderr}`);
        assert.ok(!run.stderr.includes('--federation 需为'), `合法开关不得报取值错误：${run.stderr}`);
        assert.ok(run.stderr.includes('--federation|--no-federation'), '用法行应列出联邦开关');
        assert.equal(run.stdout.trim(), '');
      }
    } finally {
      cleanupTempDir(synaptexHome);
    }
  });
});

// ---------------------------------------------------------------------------
// 5) CLI search：联邦端到端（S-3：spawn + 进程内 mock OpenViking/记忆 HTTP server）
// ---------------------------------------------------------------------------

const CLI_KB_URI = 'viking://resources/mlbb/battle';
const CLI_MEMORY_TARGET = 'viking://user/default/memories';
const CLI_MEMORY_URI = 'viking://user/default/memories/cases/cli-e2e.md';

interface MockOpenVikingRequest {
  targetUri: unknown;
  readContent: unknown;
}

interface MockOpenViking {
  url: string;
  requests: MockOpenVikingRequest[];
  close(): Promise<void>;
}

/** 进程内 mock：按 target_uri 区分 KB find 与记忆 find（CLI 子进程会真实请求它）。 */
async function startMockOpenViking(): Promise<MockOpenViking> {
  const requests: MockOpenVikingRequest[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const pathname = (req.url ?? '').split('?', 1)[0];
      if (req.method !== 'POST' || pathname !== '/api/v1/search/find') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      requests.push({ targetUri: body.target_uri, readContent: body.read_content });
      const payload = body.target_uri === CLI_MEMORY_TARGET
        ? {
          status: 'ok',
          result: {
            memories: [{ uri: CLI_MEMORY_URI, score: 0.9, abstract: '# CLI 记忆\n\n端到端记忆摘要' }],
          },
        }
        : {
          status: 'ok',
          result: {
            resources: [
              { uri: `${CLI_KB_URI}/skills.md`, score: 0.92, content: '# 施法主链路\n\n技能施法主链路内容' },
            ],
          },
        };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/** 写 CLI 测试配置到 SYNAPTEX_HOME 临时目录（`<repo>/.tmp/tests/**`，不写工作区外）。 */
function writeCliConfig(
  home: string,
  openvikingUrl: string,
  options: { withMemoryTool?: boolean; federationEnabled?: boolean } = {},
): void {
  const config: Record<string, unknown> = {
    openviking: { baseUrl: openvikingUrl, kbUri: CLI_KB_URI, project: 'mltrunk' },
    federation: { enabled: options.federationEnabled === true },
  };
  if (options.withMemoryTool !== false) {
    config.memoryTools = [{
      id: 'ovmem',
      transport: 'http',
      url: openvikingUrl,
      targetUri: CLI_MEMORY_TARGET,
    }];
  }
  writeFileSync(path.join(home, 'config.json'), JSON.stringify(config), 'utf8');
}

/** spawn（不是 spawnSync）：测试进程内的 mock server 才能在子进程运行期间响应请求。 */
function runCliAsync(args: readonly string[], synaptexHome: string): Promise<CliRun> {
  return new Promise<CliRun>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: WORKSPACE_ROOT,
      env: { ...process.env, SYNAPTEX_HOME: synaptexHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI 未在 20s 内退出：synaptex ${args.join(' ')}`));
    }, 20_000);
    timer.unref?.();
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

describe('CLI search：联邦端到端（S-3：spawn + mock 记忆/KB HTTP server）', () => {
  it('配置 memoryTools + federation.enabled → stdout 含 toolRefs/federation.tried；记忆请求 read_content=false', async () => {
    const openviking = await startMockOpenViking();
    const synaptexHome = makeTempDir('wiring-cli-federation-');
    try {
      writeCliConfig(synaptexHome, openviking.url, { federationEnabled: true });
      const run = await runCliAsync(['search', '施法主链路'], synaptexHome);
      assert.equal(run.status, 0, `CLI 应 exit 0\nstderr=${run.stderr}`);
      const body = JSON.parse(run.stdout) as SearchResponse;
      assert.equal(body.query, '施法主链路');
      assert.ok((body.results?.length ?? 0) > 0, 'mock KB 应有结果');
      assert.deepEqual(body.federation, { tried: ['ovmem'], degraded: false });
      assert.deepEqual(
        body.toolRefs?.map((ref) => ({ toolId: ref.toolId, entryId: ref.entryId })),
        [{ toolId: 'ovmem', entryId: CLI_MEMORY_URI }],
      );
      const memoryRequests = openviking.requests.filter((request) => request.targetUri === CLI_MEMORY_TARGET);
      assert.equal(memoryRequests.length, 1, 'CLI 应真实调用记忆工具一次');
      assert.equal(memoryRequests[0]?.readContent, false, '记忆请求必须固定 read_content=false（只读边界）');
      assert.equal(
        openviking.requests.filter((request) => request.targetUri === CLI_KB_URI).length,
        1,
        'KB find 应真实请求一次',
      );
    } finally {
      await openviking.close();
      cleanupTempDir(synaptexHome);
    }
  });

  it('--no-federation → 零记忆请求、输出无 toolRefs/federation 键（旧形状）', async () => {
    const openviking = await startMockOpenViking();
    const synaptexHome = makeTempDir('wiring-cli-nofed-');
    try {
      writeCliConfig(synaptexHome, openviking.url, { federationEnabled: true });
      const run = await runCliAsync(['search', '施法主链路', '--no-federation'], synaptexHome);
      assert.equal(run.status, 0, `CLI 应 exit 0\nstderr=${run.stderr}`);
      const body = JSON.parse(run.stdout) as SearchResponse;
      assert.equal('toolRefs' in body, false, '--no-federation 不得出现 toolRefs');
      assert.equal('federation' in body, false, '--no-federation 不得出现 federation');
      assert.equal(
        openviking.requests.filter((request) => request.targetUri === CLI_MEMORY_TARGET).length,
        0,
        '请求级关闭时零记忆请求',
      );
      assert.ok((body.results?.length ?? 0) > 0, '关闭联邦不影响 KB 结果');
    } finally {
      await openviking.close();
      cleanupTempDir(synaptexHome);
    }
  });

  it('未配置 memoryTools → 零记忆请求、JSON 与旧形状一致（无两键）', async () => {
    const openviking = await startMockOpenViking();
    const synaptexHome = makeTempDir('wiring-cli-no-tools-');
    try {
      writeCliConfig(synaptexHome, openviking.url, { withMemoryTool: false, federationEnabled: true });
      const run = await runCliAsync(['search', '施法主链路', '--federation'], synaptexHome);
      assert.equal(run.status, 0, `CLI 应 exit 0\nstderr=${run.stderr}`);
      const body = JSON.parse(run.stdout) as SearchResponse;
      assert.deepEqual(Object.keys(body).sort(), ['answer', 'degraded', 'latencyMs', 'query', 'results']);
      assert.equal(
        openviking.requests.filter((request) => request.targetUri === CLI_MEMORY_TARGET).length,
        0,
        '未配置 memoryTools 时零记忆请求',
      );
    } finally {
      await openviking.close();
      cleanupTempDir(synaptexHome);
    }
  });
});

describe('R6 FederatedGateway workspaceScope 透传', () => {
  it('带 workspaceScope 的 context 原样到达下游 gateway（不被重建/丢弃）', async () => {
    const seen: Array<SearchContext | undefined> = [];
    const inner: GatewayRunner = {
      async search(query, _topK, context): Promise<SearchResponse> {
        seen.push(context);
        return { query, results: KB_RESULTS.map((hit) => ({ ...hit })), latencyMs: 1, degraded: false };
      },
    };
    const wrapped = new FederatedGateway({
      gateway: inner,
      enabled: true,
      federation: {
        async search() {
          return { refs: [], status: { tried: [], degraded: false } };
        },
      },
    });
    const context: SearchContext = {
      workspaceScope: { sourceIds: ['g1'], includeGlobal: true },
      federation: false,
    };
    const response = await wrapped.search('q', 5, context);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], {
      workspaceScope: { sourceIds: ['g1'], includeGlobal: true },
      federation: false,
    });
    assert.equal(seen[0], context, 'context 应原样透传（不重建）');
    assert.ok(response.results.length > 0);
  });
});
