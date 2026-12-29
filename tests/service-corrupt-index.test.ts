/**
 * R-48：`<dataDir>/index.db` **存在但不可读**（内容不是 SQLite）时的降级口径（M2 T9-A）。
 *
 * 修复前（t9-plan §1.1 已核实）：
 * - 启动：`assembleComponents()` 读 `deps.sections` getter → `index.current()` 抛 `ERR_SQLITE_ERROR`
 *   （`file is not a database`）→ 外层包成 `ESTART`，服务起不来；
 * - 运行期：`createHttpServer` 每个请求先求值 `runtime.current()`（同一处 `index.current()`），
 *   异常不在任何 try 内 → 未捕获异常 → 进程退出（不是 500）。
 *
 * 修复后必须成立的**真实行为**（本文件逐条断言）：
 * 启动成功 + 一条可见日志；HTTP/MCP 各面降级但不崩；`/api/answer` 503（D-T9-4 接受，
 * 因为无 sections 时 answer 关闭）；`ensure()` 语义不变 —— 重建仍 500 `EINDEX`。
 *
 * 安全边界：只写 `makeTempDir()` 的 `<repo>/.tmp/tests/**`；gateway 用记录型替身（不触网）、
 * 不 boot DSH、不写用户目录、不启动额外宿主。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpServerOptions } from '../src/server/types.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { registerProjectMcp } from './helpers/project-mcp.js';

const KEY_ENV = 'SYNAPTEX_T9_CORRUPT_INDEX_KEY';
/** 非 SQLite 的文件内容：`new IndexStore()` 构造时以 `file is not a database` 抛错。 */
const CORRUPT_DB = 'this is not a sqlite database file';
/** 启动日志里「索引库不可读」的唯一一条（一次性；多打一条即视为失败）。 */
const UNREADABLE_MARK = '索引库不可读';
const TOOL_NAMES = ['synaptex_answer', 'synaptex_project_configure'];

interface Started {
  service: ServiceHandle;
  dir: string;
  url: string;
  info: string[];
  errors: string[];
  gatewayCalls: () => number;
}

function makeConfig(): AppConfig {
  const base = defaultConfig();
  const llm = base.llm;
  assert.ok(llm, 'defaultConfig 必须带 llm 段');
  return { ...base, llm: { ...llm, apiKeyEnv: KEY_ENV } };
}

/** 起真实服务：dataDir 内先写入损坏的 index.db；其余依赖（密钥/记忆工具）用无副作用替身。 */
async function startWithCorruptIndex(): Promise<Started> {
  const dir = makeTempDir('t9-corrupt-index-');
  writeFileSync(path.join(dir, 'index.db'), CORRUPT_DB);
  const info: string[] = [];
  const errors: string[] = [];
  let calls = 0;
  const service = await startService({
    config: makeConfig(),
    dataDir: dir,
    port: 0,
    // 有 key：`/api/answer` 若因「库坏了」而关闭，只能由「无 sections」解释（不是缺 key）。
    secretStore: createMemorySecretStore('sk-t9-corrupt-index'),
    createGateway: (): GatewayRunner => ({
      async search(query: string): Promise<SearchResponse> {
        calls += 1;
        return { query, results: [], latencyMs: 1, degraded: false };
      },
    }),
    createMemoryTools: () => [],
    log: null,
    info: (line: string) => {
      info.push(line);
    },
    error: (line: string) => {
      errors.push(line);
    },
  });
  return { service, dir, url: `http://127.0.0.1:${service.port}`, info, errors, gatewayCalls: () => calls };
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

function postJson(baseUrl: string, pathname: string, payload: unknown): Promise<JsonResponse> {
  return sendJson(baseUrl, 'POST', pathname, payload);
}

/** 连一次真实 SDK 客户端到 项目 MCP 端点，跑完即关。 */
async function withClient(endpoint: URL, run: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ name: 'synaptex-corrupt-index-test', version: '0.0.0' });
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

function unreadableLogs(started: Started): string[] {
  return started.errors.filter((line) => line.includes(UNREADABLE_MARK));
}

describe('R-48 损坏 index.db：降级不崩（真实 startService）', () => {
  let started: Started;

  before(async () => {
    started = await startWithCorruptIndex();
  });

  after(async () => {
    await stop(started);
  });

  it('C1 启动成功：banner「索引: 未构建」+「索引库不可读」恰 1 条且不删改原文件', () => {
    // 启动成功本身就是首要断言：修复前这里抛 ESTART（assembleComponents 的 sections getter 先撞上）。
    assert.equal(started.service.server.listening, true);
    assert.equal(started.service.port > 0, true);
    assert.equal(started.service.dataDir, path.resolve(started.dir));

    const banner = started.info.filter((line) => line.includes('索引: 未构建（实时查 OpenViking）'));
    assert.equal(banner.length, 1, `启动 banner 应如实报「未构建」：${JSON.stringify(started.info)}`);

    const logs = unreadableLogs(started);
    assert.equal(logs.length, 1, `降级日志必须恰 1 条（一次性）：${JSON.stringify(started.errors)}`);
    const line = logs[0] ?? '';
    assert.match(line, /\[service\] 索引库不可读/);
    assert.match(line, /index\.db/, '日志要指出是哪个文件');
    assert.match(line, /file is not a database/, '日志要带原始原因（不吞掉真实错误）');

    // 降级不等于"修好"：不得删除/重建/覆盖用户那份坏文件（重建只能由 /api/index/rebuild 显式触发）。
    const file = path.join(started.dir, 'index.db');
    assert.equal(existsSync(file), true);
    assert.equal(readFileSync(file, 'utf8'), CORRUPT_DB);
  });

  it('C2 GET /health 与 GET /（检索页）都 200', async () => {
    const health = await getJson(started.url, '/health');
    assert.equal(health.status, 200, health.text);
    assert.equal(health.body.status, 'ok');

    const home = await fetch(`${started.url}/`, { redirect: 'manual' });
    assert.equal(home.status, 302);
    assert.equal(home.headers.get('location'), '/settings#overview');
  });

  it('C3 GET /api/index/status → 200 且 built:false/documents:0/sections:0', async () => {
    const status = await getJson(started.url, '/api/index/status');
    assert.equal(status.status, 200, status.text);
    assert.deepEqual(status.body, { built: false, documents: 0, sections: 0 });
  });

  it('C4 GET /api/settings/overview → 200；index.built=false 且 answerAvailable=false（视图如实带 warning）', async () => {
    const overview = await getJson(started.url, '/api/settings/overview');
    assert.equal(overview.status, 200, overview.text);
    assert.equal(overview.body.index.built, false);
    assert.equal(overview.body.index.documents, 0);
    assert.equal(overview.body.index.sections, 0);
    // 有 key 仍 answerAvailable=false → 只能由「无 sections」解释（D-T9-4 的装配口径）。
    assert.equal(overview.body.llm.answerAvailable, false);
    assert.equal(overview.body.llm.keyConfigured, true, 'key 已注入，排除"缺 key 才关 answer"的解释');
    // 视图侧（sources.ts 既有兜底）必须把"读不动索引"如实报出来，而不是假装 0 条数据。
    assert.match(String(overview.body.openviking.warnings), /索引状态不可读/);
  });

  it('C5 POST /api/search 200（实时检索照常）+ /mcp/<id> tools/list 仅 synaptex_answer + expand 已移除', async () => {
    const search = await postJson(started.url, '/api/search', { query: '损坏索引下的检索' });
    assert.equal(search.status, 200, search.text);
    assert.equal(search.body.query, '损坏索引下的检索');
    assert.equal(Array.isArray(search.body.results), true);
    assert.equal(search.body.queryId, undefined, '无索引时不得写检索日志（不虚构 queryId）');
    assert.equal(started.gatewayCalls(), 1, '检索必须照常走快照 gateway');

    await withClient(await registerProjectMcp(started.url, started.dir), async (client) => {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name), TOOL_NAMES);
      const expanded = await client.callTool({
        name: 'synaptex_expand',
        arguments: { uri: 'viking://resources/t9-corrupt', heading: '章节' },
      });
      assert.equal(expanded.isError, true, 'expand 已从 MCP 撤下，调用只能报错');
      assert.match(firstText(expanded), /synaptex_expand/);
    });
  });

  it('C6 POST /api/answer → 503（无 sections ⇒ answer 关闭；D-T9-4 接受该降级）', async () => {
    const answer = await postJson(started.url, '/api/answer', { query: '损坏索引下的问答' });
    assert.equal(answer.status, 503, answer.text);
    assert.equal(answer.body.error, 'LLM answer is not configured');
  });

  it('C7 POST /api/index/rebuild → 500 EINDEX（ensure() 仍抛，语义不变）', async () => {
    const rebuild = await postJson(started.url, '/api/index/rebuild', {});
    assert.equal(rebuild.status, 500, rebuild.text);
    assert.equal(rebuild.body.error.code, 'EINDEX');
    assert.match(rebuild.body.error.message, /无法打开索引数据库/);
    // 重建失败不得顺手删掉那份坏文件（回滚位置必须还在）。
    assert.equal(readFileSync(path.join(started.dir, 'index.db'), 'utf8'), CORRUPT_DB);
  });

  it('C8 连发 5 请求不崩 + 日志仍 1 条 + close() 释放端口与单实例锁', async () => {
    const port = started.service.port;
    for (let i = 0; i < 5; i += 1) {
      const status = await getJson(started.url, '/api/index/status');
      assert.equal(status.status, 200, `第 ${i + 1} 次请求失败：${status.text}`);
      assert.equal(status.body.built, false);
    }
    assert.equal(unreadableLogs(started).length, 1, '重复降级不得反复刷日志（一次性）');

    await started.service.close();
    assert.equal(started.service.server.listening, false);
    assert.equal(existsSync(path.join(started.dir, 'synaptex.lock')), false, 'close() 必须删除自己的锁');
    // 端口能立刻被重新绑定 = 没有残留监听/未决句柄。
    await rebindPort(port);
    // close() 幂等：二次调用不抛。
    await started.service.close();
  });
});

/**
 * `src/server/http.ts` 的 R-48 防御分支（正常不可达，故用注入式运行时直接打）。
 *
 * service 侧兜底之后快照不再抛，这条路径在真实服务里走不到；它存在的意义是「回归护栏」：
 * 一旦 `runtime.current()` 又变成抛错源，异常绝不能从 `createServer` 回调逃出去（那会杀进程）。
 * 本用例直接喂一个必抛的 runtime，断言：请求照常 200、日志只 1 条、关闭不挂。
 */
describe('R-48 http.ts 防御分支：快照抛错不得冒泡出请求回调', () => {
  function staticOptions(): HttpServerOptions {
    return {
      config: defaultConfig(),
      gateway: {
        async search(query: string): Promise<SearchResponse> {
          return { query, results: [], latencyMs: 1, degraded: false };
        },
      },
      memoryTools: [],
    };
  }

  it('C9 runtime.current() 抛错 → /health 仍 200、仅 1 条回退日志、close 正常', async (t) => {
    const seen: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => {
      // 回退日志是 `console.error(前缀, 原因)` 两个参数，拼起来再断言。
      seen.push(args.map((arg) => String(arg)).join(' '));
    });
    const server = createHttpServer({
      ...staticOptions(),
      runtime: {
        current: () => {
          throw new Error('snapshot boom');
        },
      },
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      for (let i = 0; i < 2; i += 1) {
        // 旧实现里异常在写响应前就冒出回调，请求会一直挂着；给个超时让回归形态是「快速失败」而不是挂住 CI。
        const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(5_000) });
        assert.equal(res.status, 200, '快照抛错不得让请求失败（更不能杀进程）');
        const body = (await res.json()) as { status?: string };
        assert.equal(body.status, 'ok');
      }

      const fallbackLogs = seen.filter((line) => line.includes('请求快照不可用'));
      assert.equal(fallbackLogs.length, 1, '回退日志只打一次（一次性标记）');
      assert.match(String(fallbackLogs[0]), /snapshot boom/, '日志要带原始原因');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    assert.equal(server.listening, false);
  });
});
