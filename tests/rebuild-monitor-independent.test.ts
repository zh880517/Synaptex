/**
 * P3 独立测试（测试角色自建场景，5 例）：不依赖开发自报，用**自己的**场景验证
 * 「重建进度/历史」的三处关键行为。
 *
 * 1. `T0` 监控器生命周期（自建 fixture，真实临时文件）：状态机迁移、深拷贝、重启回 idle 且历史保留、
 *    `running` 中 `begin` 惰性不覆盖现场、历史路径越界 `EINVALID`。
 * 2. `T1` 真实 HTTP 坏历史端到端（审查复核登记的缺口 / plan §9.1-C E7）：启动后把
 *    `index-history.json` 写成坏 JSON → `GET /api/index/rebuild/history` **200 + warnings**（不是 500、
 *    不是空态造假）；随后真实重建 → 历史自愈为 1 条合法记录。顺带锁 `GET /status` 的 12 键与 idle 不补零。
 * 3. `T2` 真实 HTTP partial 端到端（审查复核缺口 2）：两源其一 listFiles 失败 → POST 200 `ok:false`，
 *    历史条目 `outcome:'partial'` + `prune:'skipped-failures'` + `prunedDocuments:0`；`limit` 钳位在
 *    真实 monitor 上复核。
 * 4. `T3a`/`T3b` 页面轮询**真实调度时序**（`node:vm` 加载 `web/console.js` 里**原样**的
 *    `startRebuildPolling`/`pollRebuildOnce`/`stopRebuildPolling`/`shouldStopRebuildPolling`，
 *    只替换取数与定时器）：F1「POST 未返回时读到上一次终态不停止」、F3「停止后在飞 tick 不得续排」、
 *    重新启动可用、240 次上限兜底。
 *
 * 安全边界：所有 `dataDir` 来自 `makeTempDir()`（严格 `<repo>/.tmp/tests`）；不读真实 home/tmp；
 * 不改任何产品代码，只新增本文件。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import vm from 'node:vm';
import { defaultConfig } from '../src/config.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { REBUILD_HISTORY_FILE_NAME, createRebuildMonitor } from '../src/settings/index.js';
import type { RebuildMonitor } from '../src/settings/index.js';
import type { RebuildSourcesResult } from '../src/index/build.js';
import { startService } from '../src/service/index.js';
import type { RebuildMonitorInjection, ServiceHandle } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, SearchResponse } from '../src/types.js';
import { fakeTimers, faultyFs } from './helpers/settings-fs.js';
import { startOpenVikingMock } from './helpers/openviking-mock.js';
import { TEMP_ROOT, WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const T0 = new Date('2026-12-09T05:12:03.123Z');

const DOCS = [
  { uri: 'viking://kb/a/A.md', content: '# A\n\n正文 A\n\n## A-1\n\n子节\n' },
  { uri: 'viking://kb/a/B.md', content: '# B\n\n正文 B\n' },
];

/** `GET /api/index/rebuild/status` 的 12 个键（排序后）。 */
const STATUS_KEYS = [
  'currentSource',
  'elapsedMs',
  'errors',
  'finishedAt',
  'ok',
  'phase',
  'progress',
  'sourceCount',
  'sourceId',
  'startedAt',
  'state',
  'totals',
];

/** 既有 `POST /api/index/rebuild` 的 11 个键（排序后）。 */
const POST_KEYS = [
  'created',
  'elapsedMs',
  'enabledCount',
  'errors',
  'multi',
  'ok',
  'prune',
  'prunedDocuments',
  'sectionsVisible',
  'sources',
  'totals',
];

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) cleanupTempDir(dir);
});

function newTempDir(): string {
  const dir = makeTempDir('p3-ind-');
  tempDirs.push(dir);
  return dir;
}

function isUnderTempRoot(target: string): boolean {
  const relative = path.relative(TEMP_ROOT, path.resolve(target));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

// ---------------------------------------------------------------------------
// T0：监控器生命周期（自建 fixture）
// ---------------------------------------------------------------------------

function completedResult(): RebuildSourcesResult {
  return {
    ok: true,
    multi: true,
    enabledCount: 2,
    sources: [],
    totals: { total: 6, indexed: 2, skipped: 4, removed: 0, failed: 0 },
    prune: 'done',
    prunedDocuments: 2,
    errors: [],
  };
}

function timedMonitor(dir: string, errors: string[]): RebuildMonitor {
  const clock = fakeTimers(T0);
  return createRebuildMonitor({
    dataDir: dir,
    timers: clock,
    now: () => clock.now().getTime(),
    error: (line) => errors.push(line),
  });
}

describe('P3 独立测试：监控器生命周期（自建场景）', () => {
  it('T0 状态机迁移 + 深拷贝 + 重启回 idle 历史仍在 + running 重入惰性 + 路径守卫', () => {
    const dir = newTempDir();
    const errors: string[] = [];
    const monitor = timedMonitor(dir, errors);

    // idle：不补零、不造假。
    const idle = monitor.status();
    assert.deepEqual(Object.keys(idle).sort(), STATUS_KEYS, 'status 必须就是 12 键');
    assert.equal(idle.state, 'idle');
    assert.equal(idle.phase, 'idle');
    assert.equal(idle.ok, null);
    assert.equal(idle.startedAt, null);
    assert.equal(idle.finishedAt, null);
    assert.equal(idle.elapsedMs, null);
    assert.deepEqual(idle.totals, { total: 0, indexed: 0, skipped: 0, removed: 0, failed: 0 });

    // idle → running(starting) → building → pruning → succeeded。
    const run = monitor.begin({ startedAtMs: T0.getTime(), sourceId: null, sourceCount: 2 });
    const started = monitor.status();
    assert.equal(started.state, 'running');
    assert.equal(started.phase, 'starting');
    assert.equal(started.ok, null);
    assert.equal(started.sourceCount, 2);
    assert.equal(started.startedAt, T0.toISOString());

    run.sourceStart('sa');
    assert.equal(monitor.status().phase, 'building');
    assert.equal(monitor.status().currentSource, 'sa');

    // progress 输入是 build 的真实形状（sourceId/done/total/uri/skipped/failed）。
    run.progress({ sourceId: 'sa', done: 1, total: 3, uri: 'viking://kb/a/A.md', skipped: false, failed: false });
    const midway = monitor.status();
    assert.deepEqual(midway.progress, { done: 1, total: 3, uri: 'viking://kb/a/A.md' });
    assert.equal(midway.totals.indexed, 1);

    run.pruning();
    assert.equal(monitor.status().phase, 'pruning');
    assert.equal(monitor.status().currentSource, null);

    run.succeed(completedResult(), 123);
    const done = monitor.status();
    assert.equal(done.state, 'succeeded');
    assert.equal(done.phase, 'finished');
    assert.equal(done.ok, true);
    assert.equal(done.elapsedMs, 123);
    assert.deepEqual(done.totals, { total: 6, indexed: 2, skipped: 4, removed: 0, failed: 0 });

    // 深拷贝：改返回值不得污染内部现场。
    const copy = monitor.status();
    copy.totals.total = 999;
    copy.errors.push('伪造错误');
    copy.state = 'running';
    const afterMutate = monitor.status();
    assert.equal(afterMutate.state, 'succeeded');
    assert.equal(afterMutate.totals.total, 6);
    assert.deepEqual(afterMutate.errors, []);

    // 历史真实落盘：version 1 + 1 条 + outcome ok + 默认上限 50。
    const view = monitor.history();
    assert.equal(view.total, 1);
    assert.equal(view.items[0]?.outcome, 'ok');
    assert.equal(view.items[0]?.elapsedMs, 123);
    assert.equal(view.storage.maxEntries, 50);
    const file = JSON.parse(readFileSync(view.storage.path, 'utf8')) as { version: number; entries: unknown[] };
    assert.equal(file.version, 1);
    assert.equal(file.entries.length, 1);
    assert.equal(view.storage.path, path.join(dir, REBUILD_HISTORY_FILE_NAME));

    // 重启（新实例、同 dataDir）：内存回 idle，历史跨进程保留。
    const restartErrors: string[] = [];
    const restarted = timedMonitor(dir, restartErrors);
    assert.equal(restarted.status().state, 'idle', '重启后不得伪造上次运行状态');
    assert.equal(restarted.status().ok, null);
    assert.equal(restarted.history().total, 1, '历史必须跨重启保留');

    // running 中再次 begin → 惰性 run（不覆盖现场、不写历史、留一行 error 日志）。
    const live = restarted.begin({ startedAtMs: T0.getTime() + 5_000, sourceId: null, sourceCount: 1 });
    const before = restarted.status();
    const lazy = restarted.begin({ startedAtMs: T0.getTime() + 9_000, sourceId: 'other', sourceCount: 9 });
    lazy.succeed(completedResult(), 1);
    const afterLazy = restarted.status();
    assert.equal(afterLazy.state, 'running');
    assert.equal(afterLazy.sourceId, before.sourceId);
    assert.equal(afterLazy.startedAt, before.startedAt);
    assert.equal(restarted.history().total, 1, '惰性 run 不得写历史');
    assert.equal(restartErrors.length, 1, 'running 重入必须留一行 error 日志（证明走的是惰性分支）');
    assert.match(restartErrors[0] ?? '', /begin\(\)/);
    assert.deepEqual(errors, [], '正常路径不应产生 error 日志');
    live.succeed(completedResult(), 2);
    assert.equal(restarted.history().total, 2, '真实 run 结束后才 +1');

    // 路径守卫：历史文件必须严格在 dataDir 之下。
    assert.throws(
      () => createRebuildMonitor({ dataDir: dir, historyPath: path.join(dir, '..', 'escape.json') }),
      (err: unknown) => (err as { code?: string }).code === 'EINVALID',
    );

    // 写失败 best-effort：状态仍是 succeeded、warning 可见、**不留半成品**（原子写失败要清理 tmp）。
    const faultDir = newTempDir();
    const faultErrors: string[] = [];
    const faultMonitor = createRebuildMonitor({
      dataDir: faultDir,
      fs: faultyFs({ rename: { errno: 'EIO' } }),
      timers: fakeTimers(T0),
      now: () => T0.getTime(),
      error: (line) => faultErrors.push(line),
    });
    const faultRun = faultMonitor.begin({ startedAtMs: T0.getTime(), sourceId: null, sourceCount: 1 });
    faultRun.succeed(completedResult(), 7);
    assert.equal(faultMonitor.status().state, 'succeeded', '历史写失败不得把成功变失败');
    assert.equal(faultMonitor.status().ok, true);
    assert.match(faultMonitor.history().warnings[0] ?? '', /历史写入失败：EIO/);
    assert.equal(faultMonitor.history().storage.exists, false);
    assert.equal(existsSync(path.join(faultDir, REBUILD_HISTORY_FILE_NAME)), false);
    assert.deepEqual(readdirSync(faultDir), [], '写失败后不得残留 tmp/半成品文件');
    assert.equal(faultErrors.length, 1);
    assert.match(faultErrors[0] ?? '', /history write failed/);
  });
});

// ---------------------------------------------------------------------------
// 真实服务 e2e 公共件
// ---------------------------------------------------------------------------

interface ServiceCtx {
  dir: string;
  service: ServiceHandle;
  url: string;
  close(): Promise<void>;
}

function singleSourceConfig(mockUrl: string): AppConfig {
  return {
    ...defaultConfig(),
    defaultProject: 'p1',
    sources: [
      { id: 'sa', baseUrl: mockUrl, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
    ],
  };
}

function twoSourceConfig(mockUrl: string): AppConfig {
  return {
    ...defaultConfig(),
    defaultProject: 'p1',
    sources: [
      { id: 'sa', baseUrl: mockUrl, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
      { id: 'sb', baseUrl: mockUrl, kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: true },
    ],
  };
}

async function startCtx(
  config: AppConfig,
  options: { dir?: string; rebuildMonitor?: RebuildMonitorInjection } = {},
): Promise<ServiceCtx> {
  const dir = options.dir ?? newTempDir();
  const service = await startService({
    config,
    dataDir: dir,
    port: 0,
    lockFile: null,
    secretStore: createMemorySecretStore('sk-p3-independent'),
    createGateway: (): GatewayRunner => ({
      async search(query: string): Promise<SearchResponse> {
        return { query, results: [], latencyMs: 1, degraded: false };
      },
    }),
    createAnswer: () => undefined,
    createMemoryTools: () => [],
    log: null,
    info: () => undefined,
    error: () => undefined,
    ...(options.rebuildMonitor === undefined ? {} : { rebuildMonitor: options.rebuildMonitor }),
  });
  let closed = false;
  return {
    dir,
    service,
    url: `http://127.0.0.1:${service.port}`,
    async close() {
      if (closed) return;
      closed = true;
      await service.close();
    },
  };
}

interface JsonResponse {
  status: number;
  text: string;
  body: any;
  headers: Headers;
}

async function request(
  baseUrl: string,
  method: string,
  pathname: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<JsonResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    headers['x-synaptex-request'] = '1';
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${pathname}`, init);
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text), headers: res.headers };
}

const get = (baseUrl: string, pathname: string): Promise<JsonResponse> => request(baseUrl, 'GET', pathname);
const post = (baseUrl: string, pathname: string, body: unknown = {}): Promise<JsonResponse> =>
  request(baseUrl, 'POST', pathname, { body });

// ---------------------------------------------------------------------------
// T1：真实 HTTP 坏历史端到端
// ---------------------------------------------------------------------------

describe('P3 独立测试：坏历史 → 真实 HTTP 200 + warnings（端到端）', () => {
  it('T1 坏 index-history.json 仍 200 + warnings（不造假空态）；重建后自愈为 1 条', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await startCtx(singleSourceConfig(mock.url));
    try {
      // 1) idle 契约：12 键、不补零、历史不存在也无 warning（不造假）。
      const idle = await get(ctx.url, '/api/index/rebuild/status');
      assert.equal(idle.status, 200, idle.text);
      assert.deepEqual(Object.keys(idle.body).sort(), STATUS_KEYS);
      assert.equal(idle.body.state, 'idle');
      assert.equal(idle.body.ok, null);
      assert.equal(idle.body.sourceId, null);
      assert.equal(idle.body.progress, null);
      const emptyHistory = await get(ctx.url, '/api/index/rebuild/history');
      assert.equal(emptyHistory.status, 200);
      assert.deepEqual(Object.keys(emptyHistory.body).sort(), ['items', 'limit', 'storage', 'total', 'warnings']);
      assert.equal(emptyHistory.body.storage.exists, false);
      assert.deepEqual(emptyHistory.body.warnings, []);
      assert.equal(emptyHistory.body.total, 0);

      // 2) 参数错误：400 EINVALID，**不进状态机、不写历史**（begin 只在互斥之后调用）。
      const badSource = await post(ctx.url, '/api/index/rebuild', { sourceId: 'nope' });
      assert.equal(badSource.status, 400, badSource.text);
      assert.equal(badSource.body.error.code, 'EINVALID');
      const stillIdle = (await get(ctx.url, '/api/index/rebuild/status')).body;
      assert.equal(stillIdle.state, 'idle', '参数错误不得进入状态机');
      assert.equal(stillIdle.ok, null);
      const noHistory = (await get(ctx.url, '/api/index/rebuild/history')).body;
      assert.deepEqual(noHistory.items, []);
      assert.equal(noHistory.storage.exists, false, '参数错误不得写历史文件');

      // 3) 服务运行中把历史文件写坏（真实文件、真实路径）。
      const historyPath = path.join(ctx.dir, REBUILD_HISTORY_FILE_NAME);
      assert.equal(isUnderTempRoot(historyPath), true, '历史文件必须在 .tmp/tests 下');
      writeFileSync(historyPath, '{ "version": 1, "entries": [ 这不是 JSON', 'utf8');

      const broken = await get(ctx.url, '/api/index/rebuild/history');
      assert.equal(broken.status, 200, '坏历史不得变 500');
      assert.deepEqual(broken.body.items, []);
      assert.equal(broken.body.total, 0);
      assert.equal(broken.body.limit, 20);
      assert.equal(broken.body.storage.exists, true);
      assert.equal(broken.body.storage.path, historyPath);
      assert.equal(broken.body.storage.maxEntries, 50);
      assert.equal(broken.body.warnings.length, 1, '坏 JSON 必须给一条可见 warning');
      assert.match(String(broken.body.warnings[0]), /不是合法 JSON/);
      // 坏历史不得把 500 语义混进来，也不得回显文件内容。
      assert.equal(broken.body.error, undefined);
      assert.equal(/entries/.test(JSON.stringify(broken.body.warnings)), false, 'warning 不得回显坏文件片段');

      // HEAD 语义：无 body 且 content-length 与 GET 一致。
      const head = await request(ctx.url, 'HEAD', '/api/index/rebuild/history');
      assert.equal(head.status, 200);
      assert.equal(head.text, '');
      assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(broken.text)));

      // 3) 真实重建 → 历史自愈（坏文件被替换成 1 条合法记录）。
      const rebuilt = await post(ctx.url, '/api/index/rebuild');
      assert.equal(rebuilt.status, 200, rebuilt.text);
      assert.deepEqual(Object.keys(rebuilt.body).sort(), POST_KEYS, '既有 POST 响应键集不得变化');
      assert.equal(rebuilt.body.ok, true);
      const status = (await get(ctx.url, '/api/index/rebuild/status')).body;
      assert.equal(status.state, 'succeeded');
      assert.equal(status.ok, true);
      assert.deepEqual(status.totals, rebuilt.body.totals);
      assert.deepEqual(Object.keys(status).sort(), STATUS_KEYS);

      const healed = await get(ctx.url, '/api/index/rebuild/history');
      assert.equal(healed.status, 200);
      assert.deepEqual(healed.body.warnings, [], '成功写入后坏文件 warning 必须消失（不粘滞）');
      assert.equal(healed.body.total, 1);
      assert.equal(healed.body.storage.exists, true);
      assert.equal(healed.body.items[0]?.outcome, 'ok');
      const file = JSON.parse(readFileSync(historyPath, 'utf8')) as { version: number; entries: unknown[] };
      assert.equal(file.version, 1);
      assert.equal(file.entries.length, 1);
    } finally {
      await ctx.close();
      await mock.close();
    }
  });
});

// ---------------------------------------------------------------------------
// T2：真实 HTTP partial 端到端 + limit 钳位
// ---------------------------------------------------------------------------

describe('P3 独立测试：partial 端到端 + limit 钳位（真实 monitor）', () => {
  it('T2 两源其一 listFiles 失败 → 200 ok:false；历史 outcome partial + prune skipped-failures', async () => {
    const mock = await startOpenVikingMock({
      docs: DOCS,
      failLs: (root) => (root.includes('kb/b') ? 500 : undefined),
    });
    const ctx = await startCtx(twoSourceConfig(mock.url));
    try {
      const rebuilt = await post(ctx.url, '/api/index/rebuild');
      assert.equal(rebuilt.status, 200, 'source 失败仍是 200（既有 R-50 语义）');
      assert.equal(rebuilt.body.ok, false);
      assert.equal(rebuilt.body.prune, 'skipped-failures', '失败不得 prune');
      assert.equal(rebuilt.body.enabledCount, 2);

      const status = (await get(ctx.url, '/api/index/rebuild/status')).body;
      assert.equal(status.state, 'failed', 'ok:false → failed（partial 语义）');
      assert.equal(status.ok, false);
      assert.equal(status.phase, 'finished');
      assert.deepEqual(status.totals, rebuilt.body.totals);
      assert.ok(status.errors.length >= 1, 'status 必须暴露失败摘要');

      const history = (await get(ctx.url, '/api/index/rebuild/history')).body;
      assert.equal(history.total, 1);
      const item = history.items[0];
      assert.equal(item.outcome, 'partial', 'partial 必须如实入历史（不是 ok，也不是 failed）');
      assert.equal(item.prune, 'skipped-failures');
      assert.equal(item.prunedDocuments, 0);
      assert.equal(item.sourceId, null);
      assert.equal(item.sourceCount, 2);
      assert.ok(Array.isArray(item.errors) && item.errors.length >= 1);
      assert.match(String(item.errors[0]), /sb/, '错误摘要应指出失败的 source');
      const joined = [String(item.errors.join(' ')), String(status.errors.join(' '))].join(' ');
      assert.equal(/\bat .*\.(ts|js):\d+/.test(joined), false, '不得写入栈');
      assert.equal(joined.includes('sk-p3-independent'), false, '不得回显密钥');

      // limit 钳位：真实 monitor（不是假 monitor）+ 真实 HTTP 查询串。
      const cases: ReadonlyArray<[string, number]> = [
        ['?limit=999', 50],
        ['?limit=50', 50],
        ['?limit=0', 20],
        ['?limit=-1', 20],
        ['?limit=abc', 20],
        ['?limit=7', 7],
        ['', 20],
      ];
      for (const [query, expected] of cases) {
        const res = await get(ctx.url, `/api/index/rebuild/history${query}`);
        assert.equal(res.status, 200, `${query} 应仍是 200`);
        assert.equal(res.body.limit, expected, `limit 钳位不符合：${query}`);
        assert.ok(res.body.items.length <= expected);
        assert.equal(res.body.total, 1, 'total 是过滤后全量，不受 limit 影响');
      }
    } finally {
      await ctx.close();
      await mock.close();
    }
  });
});

// ---------------------------------------------------------------------------
// T3：页面轮询真实调度时序（vm 里执行 console.js 的原函数）
// ---------------------------------------------------------------------------

/** 从 `web/console.js` 抽出函数原文（含 `async` 前缀），抽不出直接失败。 */
function extractFunction(js: string, name: string): string {
  let start = js.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `web/console.js 缺少 ${name}`);
  if (js.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  let depth = 0;
  let index = js.indexOf('{', start);
  const bodyStart = index;
  for (; index < js.length; index += 1) {
    if (js[index] === '{') depth += 1;
    else if (js[index] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  assert.ok(index > bodyStart && depth === 0, `${name} 的函数体没有正确闭合`);
  return js.slice(start, index + 1);
}

interface PollHarness {
  startRebuildPolling(): void;
  stopRebuildPolling(): void;
  setRequestActive(value: boolean): void;
  setStatuses(list: ReadonlyArray<unknown>): void;
  attempts(): number;
  historyRefreshes(): number;
  indexRefreshes(): number;
  pendingTimers(): number;
  inFlight(): boolean;
  fireNext(): void;
}

/**
 * 用 vm 执行**真实的**轮询函数，只替换三样外部依赖：
 * `refreshRebuildStatus()`（脚本化状态序列）、`refreshRebuildHistory()`（计数）、`setTimeout/clearTimeout`（可控队列）。
 * 函数体逐字来自 `web/console.js`，所以断言的是真代码而不是复制品。
 */
function loadPollHarness(options: { mutate?: (functions: string) => string } = {}): PollHarness {
  const js = readFileSync(path.join(WORKSPACE_ROOT, 'web', 'rebuild.js'), 'utf8');
  const pollMs = Number((/var REBUILD_STATUS_POLL_MS = (\d+);/.exec(js) ?? [])[1]);
  const maxAttempts = Number((/var REBUILD_POLL_MAX_ATTEMPTS = (\d+);/.exec(js) ?? [])[1]);
  assert.ok(Number.isFinite(pollMs) && pollMs >= 1000 && pollMs <= 2000, `轮询间隔异常：${pollMs}`);
  assert.ok(Number.isFinite(maxAttempts) && maxAttempts >= 100, `轮询上限异常：${maxAttempts}`);
  const extracted = ['isTerminalRebuild', 'shouldStopRebuildPolling', 'stopRebuildPolling', 'pollRebuildOnce', 'startRebuildPolling']
    .map((name) => extractFunction(js, name))
    .join('\n');
  // 变异自检用：只改内存里的函数原文，绝不碰仓库文件。
  const functions = options.mutate === undefined ? extracted : options.mutate(extracted);
  const script = `(function () {
  var REBUILD_STATUS_POLL_MS = ${pollMs};
  var REBUILD_POLL_MAX_ATTEMPTS = ${maxAttempts};
  var rebuildPollTimer = null;
  var rebuildPollAttempts = 0;
  var rebuildPollInFlight = false;
  var rebuildPollGeneration = 0;
  var rebuildRequestActive = false;
  var statusQueue = [];
  var historyRefreshes = 0;
  var indexRefreshes = 0;
  async function reloadAfterRebuild() { indexRefreshes += 1; }
  var timers = [];
  var setTimeout = function (fn, ms) {
    var handle = { fn: fn, ms: ms, cancelled: false };
    timers.push(handle);
    return handle;
  };
  var clearTimeout = function (handle) {
    if (handle !== null && typeof handle === 'object') handle.cancelled = true;
  };
  function pendingTimers() {
    var count = 0;
    for (var i = 0; i < timers.length; i += 1) if (!timers[i].cancelled) count += 1;
    return count;
  }
  function refreshRebuildStatus() {
    if (statusQueue.length === 0) return Promise.resolve({ state: 'running' });
    return Promise.resolve(statusQueue.shift());
  }
  function refreshRebuildHistory() {
    historyRefreshes += 1;
    return Promise.resolve();
  }
${functions}
  return {
    startRebuildPolling: startRebuildPolling,
    stopRebuildPolling: stopRebuildPolling,
    setRequestActive: function (value) { rebuildRequestActive = value === true; },
    setStatuses: function (list) { statusQueue = list.slice(); },
    attempts: function () { return rebuildPollAttempts; },
    historyRefreshes: function () { return historyRefreshes; },
    indexRefreshes: function () { return indexRefreshes; },
    pendingTimers: pendingTimers,
    inFlight: function () { return rebuildPollInFlight; },
    fireNext: function () {
      for (var i = 0; i < timers.length; i += 1) {
        if (!timers[i].cancelled) {
          timers[i].cancelled = true;
          timers[i].fn();
          return;
        }
      }
      throw new Error('没有待触发的轮询定时器');
    }
  };
})()`;
  return vm.runInNewContext(script, {}) as PollHarness;
}

/** 让出一轮事件循环：轮询里是 await 链，用 setImmediate 确保微任务全部结算。 */
function flush(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe('P3 独立测试：页面轮询真实调度时序', () => {
  it('T3a F1：POST 在飞时上一次终态不停止，POST 返回后终态才停 + 刷新历史', async () => {
    const harness = loadPollHarness();
    // 脚本=第二次重建：先读到上一次 succeeded，再 running，最后本次 succeeded。
    harness.setStatuses([{ state: 'succeeded' }, { state: 'running' }, { state: 'succeeded' }]);
    harness.setRequestActive(true);

    harness.startRebuildPolling();
    await flush();
    assert.equal(harness.attempts(), 1, '点击后必须立刻读一次状态');
    assert.equal(harness.pendingTimers(), 1, 'POST 在飞 + 上一次终态 → 必须继续调度');
    assert.equal(harness.historyRefreshes(), 0, '读到旧终态不得刷新历史（那是上一次的）');
    assert.equal(harness.inFlight(), false);

    harness.fireNext();
    await flush();
    assert.equal(harness.attempts(), 2);
    assert.equal(harness.pendingTimers(), 1, 'running 必须继续');

    // POST 已返回（finally 复位标志）→ 同一终态才是本次终态。
    harness.setRequestActive(false);
    harness.fireNext();
    await flush();
    assert.equal(harness.attempts(), 3);
    assert.equal(harness.pendingTimers(), 0, 'POST 返回后终态 → 停止轮询');
    assert.equal(harness.historyRefreshes(), 1, '停止时刷新一次历史');
    assert.equal(harness.indexRefreshes(), 1, '停止时刷新一次全局索引摘要');
    assert.equal(harness.inFlight(), false);
  });

  it('T3b F3：在飞 tick 期间停止不会续排；重新启动可用；240 次上限兜底', async () => {
    const harness = loadPollHarness();
    harness.setStatuses([{ state: 'running' }]);
    harness.setRequestActive(true);
    harness.startRebuildPolling();
    // 关键竞态：tick 还在飞（await 中）时就停止。
    harness.stopRebuildPolling();
    await flush();
    assert.equal(harness.attempts(), 1);
    assert.equal(harness.pendingTimers(), 0, '代次已变：在飞 tick 返回后不得再续排');
    assert.equal(harness.historyRefreshes(), 0, '非终态停止不刷新历史');

    // 重新启动：attempts 重置、调度照常。
    harness.setStatuses([{ state: 'running' }, { state: 'succeeded' }]);
    harness.setRequestActive(false);
    harness.startRebuildPolling();
    await flush();
    assert.equal(harness.attempts(), 1, 'startRebuildPolling 必须重置 attempts');
    assert.equal(harness.pendingTimers(), 1, '重新启动后应继续调度');
    harness.fireNext();
    await flush();
    assert.equal(harness.pendingTimers(), 0, '终态停止');
    assert.equal(harness.historyRefreshes(), 1);

    // 上限兜底：一直 running 也不会无限轮询（240 次后自停）。
    const capped = loadPollHarness();
    capped.setStatuses(new Array(500).fill({ state: 'running' }));
    capped.startRebuildPolling();
    await flush();
    let safety = 0;
    while (capped.pendingTimers() > 0 && safety < 400) {
      capped.fireNext();
      await flush();
      safety += 1;
    }
    assert.equal(capped.pendingTimers(), 0, '必须在上限处自停');
    assert.equal(capped.attempts(), 240, '恰好 240 次（REBUILD_POLL_MAX_ATTEMPTS）');
  });

  it('T3c 变异自检：去掉「POST 在飞守卫」或「代次锁」后 T3a/T3b 的判定确实会翻转', async () => {
    // 变异 1：shouldStop 退回「读到终态就停」→ 首 tick 立刻停（正是 F1 的缺陷形态）。
    const noGuard = loadPollHarness({
      mutate: (fns) => fns.replace(
        'return requestActive !== true && isTerminalRebuild(currentState);',
        'return isTerminalRebuild(currentState);',
      ),
    });
    noGuard.setStatuses([{ state: 'succeeded' }]);
    noGuard.setRequestActive(true);
    noGuard.startRebuildPolling();
    await flush();
    assert.equal(noGuard.attempts(), 1);
    assert.equal(noGuard.pendingTimers(), 0, '去掉在飞守卫 → 首 tick 就读旧终态停下（反证 T3a 非永真）');

    // 变异 2：去掉续排前的代次比较 → 停止后仍在飞的 tick 会重新排上（正是 F3 的竞态形态）。
    const noGeneration = loadPollHarness({
      mutate: (fns) => fns.replace('generation === rebuildPollGeneration', 'true'),
    });
    noGeneration.setStatuses([{ state: 'running' }, { state: 'running' }]);
    noGeneration.startRebuildPolling();
    noGeneration.stopRebuildPolling();
    await flush();
    assert.equal(noGeneration.pendingTimers(), 1, '去掉代次锁 → 停止后仍被续排（反证 T3b 非永真）');
  });
});
