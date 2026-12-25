/**
 * 项目 MCP 服务级端到端：真实 `startService`，不假装配。
 *
 * 断言口径（对齐验收）：真实监听端口上的 MCP 握手/工具执行、热应用后**新**快照被使用、
 * answer 关闭/开启两条真实装配路径、关闭释放端口、既有 HTTP 面不回归。
 * 全程只写 `makeTempDir` 的 `<repo>/.tmp/tests/**`；gateway/answer 用记录型替身，
 * 不 boot DSH、不触网、不写用户目录。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createServer as createNetServer } from 'node:net';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { defaultConfig } from '../src/config.js';
import { WorkspaceAnswerService } from '../src/answer/workspace.js';
import type { WorkspaceDshRunner } from '../src/answer/types.js';
import { registerDshTools } from '../src/answer/dsh-tools.js';
import { ToolState } from '../src/answer/tool-state.js';
import { WORKSPACE_BUDGET, WORKSPACE_BUDGET_EXTRAS } from '../src/answer/defaults.js';
import { WorkspaceKnowledge } from '../src/workspace/knowledge.js';
import { createWorkspaceRuntime } from '../src/workspace/runtime.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import type {
  AppConfig,
  GatewayRunner,
  SearchContext,
  SearchResponse,
  WorkspaceAnswerInput,
} from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { registerProjectMcp } from './helpers/project-mcp.js';

const KEY_ENV = 'SYNAPTEX_T6_SERVICE_KEY';
/** 假 answer 的专属标记：MCP 返回文本里出现它，才能证明命中的是同一条真实装配路径。 */
const ANSWER_MARKER = 'service-fake-answer-marker-6f2a';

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

/** 起真实服务：dataDir 一律 makeTempDir、port 0、无单实例锁、内存 SecretStore。 */
async function startForTest(options: { answer?: boolean; dsh?: WorkspaceDshRunner | null } = {}): Promise<Started> {
  const dir = makeTempDir('t6-mcp-service-');
  const gateways: FakeGateway[] = [];
  const answers: FakeAnswer[] = [];
  const runtime = options.dsh === undefined ? undefined : createWorkspaceRuntime({
    dataDir: dir, knowledge: new WorkspaceKnowledge({ dataDir: dir, embed: async () => { throw new Error('offline'); } }),
  });
  const service = await startService({
    config: makeConfig(),
    dataDir: dir,
    port: 0,
    lockFile: null,
    secretStore: createMemorySecretStore('sk-initial'),
    workspaceRuntime: runtime,
    createGateway: (): GatewayRunner => {
      const gateway: FakeGateway = {
        id: gateways.length + 1,
        calls: 0,
        seen: [],
        async search(query, topK, context): Promise<SearchResponse> {
          gateway.calls += 1;
          gateway.seen.push({ query, topK, context });
          return { query, results: [], latencyMs: 1, degraded: false };
        },
      };
      gateways.push(gateway);
      return gateway;
    },
    createAnswer: runtime && options.dsh ? ({ gateway, config }) => {
      const runner = new WorkspaceAnswerService({
        gateway, sections: undefined, workspaces: runtime.store, sources: () => [],
        documents: root => runtime.knowledge.resolve(root, config.gateway),
        codeGraph: { ...runtime.detector, async ensureFresh() { return { available: false, checkedAt: 0 }; } },
        dsh: options.dsh ?? undefined,
      });
      return { async answer() { return assert.fail('不应调用全局回答'); }, answerWorkspace: input => runner.answerWorkspace(input) };
    } : options.answer === true
      ? () => {
        const state: FakeAnswer = { calls: 0 };
        answers.push(state);
        return {
          async answer(): Promise<never> {
            throw new Error('项目 MCP 不应调用全局 answer');
          },
          async answerWorkspace({ query, workspace }: WorkspaceAnswerInput) {
            assert.equal(workspace, dir);
            state.calls += 1;
            return {
              query,
              answered: true,
              text: ANSWER_MARKER,
              results: [],
              latencyMs: 1,
              degraded: false,
            };
          },
          async dispose(): Promise<void> {
            // 记录型替身：真实装配路径会调 dispose，这里只保证不抛。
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

function jsonHeaders(): Record<string, string> {
  return { 'content-type': 'application/json', 'x-synaptex-request': '1' };
}

async function getJson(baseUrl: string, pathname: string): Promise<JsonResponse> {
  const res = await fetch(`${baseUrl}${pathname}`);
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
}

async function sendJson(
  baseUrl: string,
  method: string,
  pathname: string,
  payload: unknown,
): Promise<JsonResponse> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: jsonHeaders(),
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

function mapSource({ service, dir }: Started): void {
  service.workspaces.save({
    workspaces: [{ path: dir, group: 'default' }],
    expectedDigest: service.workspaces.view().digest,
  });
}

/** 连一次真实 SDK 客户端到已注册的项目，跑完即关。 */
async function withClient(endpoint: URL, run: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ name: 'synaptex-service-test', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(endpoint);
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    await client.close();
  }
}

function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return content?.[0]?.text ?? '';
}

/** 端口是否可被重新绑定（关闭后必须为 true）。 */
function rebindPort(port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve());
    });
  });
}

const TOOL_NAMES = ['synaptex_answer', 'synaptex_project_configure'];

function setupDocs(root: string, publish = false) {
  mkdirSync(path.join(root, '.synaptex'));
  const sources = ['Main', 'Second'].map(id => {
    mkdirSync(path.join(root, id));
    writeFileSync(path.join(root, id, 'battle.md'), '## DamageFormula\n' + id + 'Evidence');
    if (publish && id === 'Main') writeFileSync(path.join(root, id, '.synaptex-revision'), randomUUID());
    return { id, name: id, root: id, include: ['**/*.md'], sync: publish && id === 'Main' ? 'publish' : 'watch' };
  });
  writeFileSync(path.join(root, '.synaptex', 'config.json'), JSON.stringify({ version: 2, sources }));
}

function askSource(client: Client, source?: string) {
  return client.callTool({ name: 'synaptex_answer', arguments: { query: 'DamageFormula', source } });
}

describe('`/mcp/<id>` 真实服务端到端', () => {
  it('指定来源时由 DSH 回答，首轮证据、补查和展开均限定到相同来源', async () => {
    const started = await startForTest({ dsh: { async answerWorkspace(input) {
      assert.deepEqual(input.kbContext?.workspaceScope, { sourceIds: ['Main'], includeGlobal: false });
      assert.deepEqual(input.seeds.map(s => s.text), ['MainEvidence']);
      const defs = new Map<string, { execute(args: unknown): Promise<string> }>();
      await registerDshTools({ tools: {
        register(def: any) { defs.set(def.name, def); },
        schemas: () => [...defs.keys()].map(name => ({ name })),
      } }, {
        workspace: input, log() {}, toolTimeoutMs: 1000,
        state: new ToolState(WORKSPACE_BUDGET, WORKSPACE_BUDGET_EXTRAS),
      });
      const followup = await defs.get('knowledge_search')!.execute({ query: 'DamageFormula' });
      const { results } = JSON.parse(followup);
      assert.equal(results.length, 1);
      assert.equal(results[0].uri, 'markdown://Main/battle.md');
      const expand = defs.get('knowledge_expand')!;
      assert.equal(await expand.execute(results[0]), 'MainEvidence');
      assert.equal(await expand.execute({ uri: 'markdown://Second/battle.md', heading: 'DamageFormula' }), 'NOT_FOUND');
      return ANSWER_MARKER;
    } } });
    try {
      setupDocs(started.dir, true);
      await withClient(await registerProjectMcp(started.url, started.dir), async client => {
        const response = await askSource(client, 'Main');
        assert.equal(firstText(response), ANSWER_MARKER);
        for (const name of ['synaptex_search', 'synaptex_read']) {
          assert.equal((await client.callTool({ name, arguments: { query: 'DamageFormula' } })).isError, true);
        }
      });
      assert.equal(started.gateways[0]?.calls, 0);
    } finally {
      await stop(started);
    }
  });

  it('指定外部来源以工作区授权为准，复制配置或取消授权均不能调用 DSH', async () => {
    let calls = 0;
    const started = await startForTest({ dsh: { async answerWorkspace(input) {
      calls++;
      assert.deepEqual(input.seeds.map(s => s.text), ['externalEvidence']);
      return ANSWER_MARKER;
    } } });
    try {
      const main = makeTempDir('main-', started.dir);
      const branch = makeTempDir('branch-', started.dir);
      const external = makeTempDir('external-', started.dir);
      const source = { id: 'battle', name: '专题', root: external, include: ['**/*.md'], exclude: [] };
      writeFileSync(path.join(external, 'battle.md'), '## DamageFormula\nexternalEvidence');
      for (const checkout of [main, branch]) {
        mkdirSync(path.join(checkout, '.synaptex'));
        writeFileSync(path.join(checkout, '.synaptex', 'config.json'), JSON.stringify({ version: 2, sources: [source] }));
      }
      const grants = started.service.workspaceRuntime.knowledge.grants;
      grants.update(main, [source], source);
      await withClient(await registerProjectMcp(started.url, main), async client => {
        assert.equal(firstText(await askSource(client, 'battle')), ANSWER_MARKER);
        await withClient(await registerProjectMcp(started.url, branch), async other => {
          assert.equal((await askSource(other, 'battle')).isError, true);
        });
        grants.update(main, []);
        assert.equal((await askSource(client, 'battle')).isError, true);
      });
      assert.equal(calls, 1);
    } finally {
      await stop(started);
    }
  });

  it('未启用、未知和非法来源均拒绝，不回退工作区组映射或调用 DSH', async () => {
    let calls = 0;
    const started = await startForTest({ dsh: { async answerWorkspace() { calls++; return ANSWER_MARKER; } } });
    try {
      mapSource(started);
      await withClient(await registerProjectMcp(started.url, started.dir), async client => {
        const missing = await askSource(client, 'default');
        assert.equal(missing.isError, true);
        assert.match(firstText(missing), /来源不存在/);
        setupDocs(started.dir);
        for (const source of ['unknown', 'main', '', '../Main']) {
          assert.equal((await askSource(client, source)).isError, true);
        }
      });
      assert.equal(calls, 0);
      assert.equal(started.gateways[0]?.calls, 0);
    } finally {
      await stop(started);
    }
  });

  it('DSH 不可用时指定来源不回退原文，旧工作区未指定来源仍返回命中', async () => {
    const started = await startForTest({ dsh: null });
    try {
      setupDocs(started.dir);
      await withClient(await registerProjectMcp(started.url, started.dir), async client => {
        const missing = await askSource(client, 'Main');
        assert.equal(missing.isError, true);
        assert.match(firstText(missing), /DSH/);
        assert.doesNotMatch(firstText(missing), /Evidence/);
        const legacy = await askSource(client);
        assert.notEqual(legacy.isError, true);
        assert.match(firstText(legacy), /MainEvidence/);
      });
    } finally {
      await stop(started);
    }
  });

  it('含发布来源的项目即使不指定来源，DSH 失败或返回空白也不暴露命中', async () => {
    let calls = 0;
    const started = await startForTest({ dsh: { async answerWorkspace() {
      if (++calls === 1) throw new Error('内部诊断');
      return ' ';
    } } });
    try {
      setupDocs(started.dir, true);
      await withClient(await registerProjectMcp(started.url, started.dir), async client => {
        for (const source of [undefined, 'Second']) {
          const result = await askSource(client, source);
          assert.equal(result.isError, true);
          assert.match(firstText(result), /DSH/);
          assert.doesNotMatch(firstText(result), /Evidence|内部诊断/);
        }
      });
      assert.equal(calls, 2);
    } finally {
      await stop(started);
    }
  });

  it('旧全局端点拒绝接入，不能触发检索或模型', async () => {
    const started = await startForTest({ answer: true });
    try {
      const response = await postJson(started.url, '/mcp', {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'synaptex_answer', arguments: { query: '旧端点', workspace: started.dir } },
      });
      assert.equal(response.status, 410);
      assert.equal(started.gateways[0]?.calls, 0);
      assert.equal(started.answers[0]?.calls, 0);
    } finally {
      await stop(started);
    }
  });

  it('嵌套工作区不继承上级的知识源映射，旧 project/scopes 参数也不能改写范围', async () => {
    const started = await startForTest();
    try {
      mapSource(started);
      const nested = makeTempDir('child-', started.dir);
      await withClient(await registerProjectMcp(started.url, nested), async (client) => {
        const name = 'synaptex_answer';
        const response = await client.callTool({ name, arguments: { query: '子项目' } });
        assert.notEqual(response.isError, true);
        assert.deepEqual(JSON.parse(firstText(response)).results, []);
        for (const selector of [{ project: 'other' }, { scopes: ['global'] }, { workspace: started.dir }]) {
          const denied = await client.callTool({ name, arguments: { query: '子项目', ...selector } });
          assert.equal(denied.isError, true);
        }
      });
      assert.equal(started.gateways[0]?.calls, 0);
    } finally {
      await stop(started);
    }
  });

  it('移除后旧 MCP 地址立即失效，同目录再次注册不复用旧地址', async () => {
    const started = await startForTest();
    try {
      const endpoint = await registerProjectMcp(started.url, started.dir);
      const id = endpoint.pathname.split('/').at(-1);
      const removed = await postJson(started.url, '/api/projects/remove', { id });
      assert.equal(removed.status, 200, removed.text);
      const next = await registerProjectMcp(started.url, started.dir);
      assert.notEqual(next.pathname, endpoint.pathname);
      const stale = await postJson(started.url, endpoint.pathname, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      assert.equal(stale.status, 404);
      await withClient(next, async client => {
        assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), TOOL_NAMES);
      });
    } finally {
      await stop(started);
    }
  });

  it('真实挂载：/health 200 + MCP initialize/tools/list 200 且仅 1 个工具', async () => {
    const started = await startForTest();
    try {
      const health = await getJson(started.url, '/health');
      assert.equal(health.status, 200);
      assert.equal(health.body.status, 'ok');

      await withClient(await registerProjectMcp(started.url, started.dir), async (client) => {
        assert.equal(client.getServerVersion()?.name, 'synaptex');
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((tool) => tool.name).sort(), TOOL_NAMES);
        assert.deepEqual(Object.keys(tools[0]!.inputSchema.properties ?? {}).sort(), ['query', 'source', 'topK', 'workspace']);
      });
      // R-53：`server.listening === true` 只证明 socket 绑上了，不证明能服务——改成真实请求。
      const home = await fetch(`${started.url}/`);
      assert.equal(home.status, 200);
      assert.match(await home.text(), /id="overview"/, '同一进程必须同时服务控制台页面');
      assert.equal(started.service.port > 0, true, '端口是实际监听的随机端口');
    } finally {
      await stop(started);
    }
  });

  it('无 answer 后端，项目 MCP 只查显式映射，透传 query 和 topK', async () => {
    const started = await startForTest();
    try {
      mapSource(started);
      await withClient(await registerProjectMcp(started.url, started.dir), async (client) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '服务级检索', topK: 2 },
        });
        assert.notEqual(result.isError, true);
        const text = firstText(result);
        assert.notEqual(text, '');
        assert.equal((JSON.parse(text) as { query: string }).query, '服务级检索');
      });

      assert.equal(started.gateways.length, 1, '启动装配只建一个 gateway');
      const gateway = started.gateways[0];
      assert.ok(gateway);
      assert.deepEqual(gateway.seen, [
        { query: '服务级检索', topK: 2, context: {
          workspaceScope: { sourceIds: ['default'], includeGlobal: false }, federation: false,
        } },
      ]);
    } finally {
      await stop(started);
    }
  });

  it('answer 未装配：synaptex_answer 回退 KB 命中 JSON，服务不崩', async () => {
    const started = await startForTest();
    try {
      await withClient(await registerProjectMcp(started.url, started.dir), async (client) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '没有答案后端' },
        });
        assert.notEqual(result.isError, true);
        const payload = JSON.parse(firstText(result)) as { query: string; degraded: boolean; results: unknown[] };
        assert.equal(payload.query, '没有答案后端');
        assert.equal(payload.degraded, false);
        assert.deepEqual(payload.results, []);
      });
      assert.equal(started.answers.length, 0, '未注入 createAnswer 时不得凭空造 answer');
      // 一次失败的工具调用不能影响进程：健康检查仍 200。
      assert.equal((await getJson(started.url, '/health')).status, 200);
    } finally {
      await stop(started);
    }
  });

  it('热应用：PUT /api/settings/sources 后 MCP 打到新 gateway、旧实例零调用', async () => {
    const started = await startForTest();
    try {
      mapSource(started);
      const project = await registerProjectMcp(started.url, started.dir);
      assert.equal(started.gateways.length, 1);
      const before = await getJson(started.url, '/api/settings/sources');
      assert.equal(before.status, 200, before.text);

      const saved = await putJson(started.url, '/api/settings/sources', {
        mode: 'single',
        openviking: {
          baseUrl: 'http://127.0.0.1:1933',
          kbUri: 'viking://resources/t6-hot',
          project: 't6-hot-proj',
        },
        expectedDigest: before.body.digest,
      });
      assert.equal(saved.status, 200, saved.text);
      assert.equal(saved.body.noop, false, '配置确实变了，不能是 noop');
      assert.equal(started.gateways.length, 2, '热应用必须重建 gateway（新快照）');

      const oldGateway = started.gateways[0];
      const newGateway = started.gateways[1];
      assert.ok(oldGateway);
      assert.ok(newGateway);
      assert.equal(newGateway.id, 2);

      await withClient(project, async (client) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '热应用之后' },
        });
        assert.notEqual(result.isError, true);
        assert.equal((JSON.parse(firstText(result)) as { query: string }).query, '热应用之后');
      });

      assert.equal(newGateway.calls, 1, 'MCP 必须用热应用后的新 gateway');
      assert.equal(oldGateway.calls, 0, '旧 gateway 不得再被任何请求使用');
    } finally {
      await stop(started);
    }
  });

  it('answer 已装配：synaptex_answer 返回注入 fake 的纯文本标记', async () => {
    const started = await startForTest({ answer: true });
    try {
      assert.equal(started.answers.length, 1, '启动装配应构造一次 answer');
      await withClient(await registerProjectMcp(started.url, started.dir), async (client) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '有答案后端' },
        });
        assert.notEqual(result.isError, true);
        assert.equal(firstText(result), ANSWER_MARKER);
      });
      assert.equal(started.answers[0]?.calls, 1, 'answer 必须恰被调用一次');
    } finally {
      await stop(started);
    }
  });

  it('answer 热应用：PUT /api/settings/sources 后 MCP answer 命中新实例、旧实例不再被调用', async () => {
    const started = await startForTest({ answer: true });
    try {
      assert.equal(started.answers.length, 1);
      // 先打一笔，拿到旧实例的调用计数基线。
      const project = await registerProjectMcp(started.url, started.dir);
      await withClient(project, async (client) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '热应用前' },
        });
        assert.notEqual(result.isError, true);
      });
      const oldAnswer = started.answers[0];
      assert.ok(oldAnswer);
      assert.equal(oldAnswer.calls, 1);

      const before = await getJson(started.url, '/api/settings/sources');
      const saved = await putJson(started.url, '/api/settings/sources', {
        mode: 'single',
        openviking: {
          baseUrl: 'http://127.0.0.1:1933',
          kbUri: 'viking://resources/t6-hot-answer',
          project: 't6-answer-proj',
        },
        expectedDigest: before.body.digest,
      });
      assert.equal(saved.status, 200, saved.text);
      assert.equal(started.answers.length, 2, '热应用必须重建 answer（新快照）');

      await withClient(project, async (client) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '热应用后' },
        });
        assert.notEqual(result.isError, true);
        assert.match(firstText(result), new RegExp(ANSWER_MARKER));
      });
      assert.equal(oldAnswer.calls, 1, '旧 answer 不得再被调用');
      assert.equal(started.answers[1]?.calls, 1, '新 answer 必须接手');
    } finally {
      await stop(started);
    }
  });

  it('close() 释放端口：MCP 请求后关闭不挂起、端口可重绑', async () => {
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
      // 端口能立刻被重新绑定 = 没有残留监听/未决句柄。
      await rebindPort(port);
      // close() 幂等：二次调用不抛。
      await started.service.close();
    } finally {
      await stop(started);
    }
  });

  it('回归：同进程 /api/search、/settings 页面、/api/index/status 均正常', async () => {
    const started = await startForTest();
    try {
      const search = await postJson(started.url, '/api/search', { query: '服务级 API' });
      assert.equal(search.status, 200, search.text);
      assert.equal(search.body.query, '服务级 API');

      const page = await fetch(`${started.url}/settings`);
      assert.equal(page.status, 200);
      const pageHtml = await page.text();
      assert.match(pageHtml, /data-page="settings"/);
      assert.match(pageHtml, /id="llm-form"/);

      const home = await fetch(`${started.url}/`);
      assert.equal(home.status, 200);
      assert.match(await home.text(), /id="overview"/);

      const status = await getJson(started.url, '/api/index/status');
      assert.equal(status.status, 200);
      assert.equal(status.body.built, false, '未重建索引时应如实报 built=false');
      assert.equal(started.gateways[0]?.calls, 1, '/api/search 也必须走快照 gateway');
    } finally {
      await stop(started);
    }
  });
});
