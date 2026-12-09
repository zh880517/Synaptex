/**
 * P3 S4：`startService` 装配重建监控的真实端到端（10 例）。
 *
 * 口径：真实服务（真实监听端口、真实 `index.db`、真实 OpenViking mock）+ 临时 `dataDir`；
 * 断言「监控是旁路」——重建结果/响应键集不变，但 status/history 能看到真实过程与历史。
 *
 * 安全边界：所有 `dataDir` 来自 `makeTempDir()`（严格 `<repo>/.tmp/tests`）；不读真实 home/tmp；
 * 历史文件只在注入的 dataDir 下。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { RebuildMonitorInjection, ServiceHandle } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, SearchResponse } from '../src/types.js';
import { fakeTimers, faultyFs } from './helpers/settings-fs.js';
import { startOpenVikingMock } from './helpers/openviking-mock.js';
import { cleanupTempDir, makeTempDir, TEMP_ROOT } from './helpers/tmp.js';

const DOCS = [
  { uri: 'viking://kb/a/A.md', content: '# A\n\n正文 A\n\n## A-1\n\n子节\n' },
  { uri: 'viking://kb/a/B.md', content: '# B\n\n正文 B\n' },
];

function makeConfig(mockUrl: string): AppConfig {
  return {
    ...defaultConfig(),
    defaultProject: 'p1',
    sources: [
      {
        id: 'sa',
        baseUrl: mockUrl,
        kbUri: 'viking://kb/a',
        project: 'p1',
        scope: 'project',
        enabled: true,
      },
    ],
  };
}

interface Ctx {
  dir: string;
  service: ServiceHandle;
  url: string;
  close(): Promise<void>;
}

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) cleanupTempDir(dir);
});

async function startCtx(options: {
  mockUrl: string;
  dir?: string;
  rebuildMonitor?: RebuildMonitorInjection;
  corruptIndex?: boolean;
}): Promise<Ctx> {
  const dir = options.dir ?? makeTempDir('p3-svc-');
  if (options.dir === undefined) tempDirs.push(dir);
  if (options.corruptIndex === true) {
    writeFileSync(path.join(dir, 'index.db'), 'not a sqlite database at all', 'utf8');
  }
  const service = await startService({
    config: makeConfig(options.mockUrl),
    dataDir: dir,
    port: 0,
    lockFile: null,
    secretStore: createMemorySecretStore('sk-p3-e2e'),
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
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
}

const get = (baseUrl: string, pathname: string): Promise<JsonResponse> =>
  request(baseUrl, 'GET', pathname);

const post = (baseUrl: string, pathname: string, body: unknown = {}): Promise<JsonResponse> =>
  request(baseUrl, 'POST', pathname, { body });

function historyPathOf(dir: string): string {
  return path.join(dir, 'index-history.json');
}

function isUnderTempRoot(target: string): boolean {
  const relative = path.relative(TEMP_ROOT, path.resolve(target));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

describe('P3 服务装配：真实重建 → status/history', () => {
  it('E1 重建成功：POST 键集不变 → status succeeded/totals 一致 → history 1 条落盘', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await startCtx({ mockUrl: mock.url });
    try {
      const before = await get(ctx.url, '/api/index/rebuild/status');
      assert.equal(before.status, 200, before.text);
      assert.equal(before.body.state, 'idle');

      const rebuilt = await post(ctx.url, '/api/index/rebuild');
      assert.equal(rebuilt.status, 200, rebuilt.text);
      assert.deepEqual(Object.keys(rebuilt.body).sort(), [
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
      ], '既有 POST 响应键集不得变化');
      assert.equal(rebuilt.body.ok, true);

      const status = (await get(ctx.url, '/api/index/rebuild/status')).body;
      assert.equal(status.state, 'succeeded');
      assert.equal(status.phase, 'finished');
      assert.equal(status.ok, true);
      assert.deepEqual(status.totals, rebuilt.body.totals);
      assert.equal(typeof status.elapsedMs, 'number');

      const history = (await get(ctx.url, '/api/index/rebuild/history')).body;
      assert.equal(history.total, 1);
      assert.equal(history.items[0]?.outcome, 'ok');
      assert.equal(history.storage.exists, true);
      assert.equal(isUnderTempRoot(history.storage.path), true, '历史文件必须在 .tmp/tests 下');
      assert.equal(existsSync(historyPathOf(ctx.dir)), true);
      // 历史文件是真 JSON：version 1 + 1 条
      const file = JSON.parse(readFileSync(historyPathOf(ctx.dir), 'utf8')) as { version: number; entries: unknown[] };
      assert.equal(file.version, 1);
      assert.equal(file.entries.length, 1);
    } finally {
      await ctx.close();
      await mock.close();
    }
  });

  it('E2 再重建一次 → history 2 条且新的在前（finishedAt 降序）', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await startCtx({ mockUrl: mock.url });
    try {
      await post(ctx.url, '/api/index/rebuild');
      const second = await post(ctx.url, '/api/index/rebuild');
      assert.equal(second.body.ok, true);
      const history = (await get(ctx.url, '/api/index/rebuild/history')).body;
      assert.equal(history.total, 2);
      const first = Date.parse(history.items[0]?.finishedAt ?? '');
      const last = Date.parse(history.items[1]?.finishedAt ?? '');
      assert.ok(first >= last, '新的在前');
      // 第二次是增量：skipped 覆盖全部文档
      assert.deepEqual(history.items[0]?.totals, second.body.totals);
    } finally {
      await ctx.close();
      await mock.close();
    }
  });

  it('E3 失败重建（损坏 index.db）→ POST 500 EINDEX、status failed、history failed 无栈', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await startCtx({ mockUrl: mock.url, corruptIndex: true });
    try {
      const rebuilt = await post(ctx.url, '/api/index/rebuild');
      assert.equal(rebuilt.status, 500, rebuilt.text);
      assert.equal(rebuilt.body.error.code, 'EINDEX');

      const status = (await get(ctx.url, '/api/index/rebuild/status')).body;
      assert.equal(status.state, 'failed');
      assert.equal(status.phase, 'failed');
      assert.equal(status.ok, null);

      const history = (await get(ctx.url, '/api/index/rebuild/history')).body;
      assert.equal(history.total, 1);
      assert.equal(history.items[0]?.outcome, 'failed');
      assert.equal(history.items[0]?.prune, null);
      assert.equal(/at .*\.(ts|js):\d+/.test(history.items[0]?.errors[0] ?? ''), false, '不得写栈');
    } finally {
      await ctx.close();
      await mock.close();
    }
  });
});

describe('P3 服务装配：并发与参数错误不写历史', () => {
  it('E4 并发第二次 EBUSY：status 保持 running，结束后 history 只有 1 条', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS, hang: true });
    const ctx = await startCtx({ mockUrl: mock.url });
    try {
      const inFlight = post(ctx.url, '/api/index/rebuild');
      await new Promise((resolve) => setTimeout(resolve, 60));
      const running = (await get(ctx.url, '/api/index/rebuild/status')).body;
      assert.equal(running.state, 'running');

      const busy = await post(ctx.url, '/api/index/rebuild');
      assert.equal(busy.status, 409, busy.text);
      assert.equal(busy.body.error.code, 'EBUSY');
      assert.equal((await get(ctx.url, '/api/index/rebuild/status')).body.state, 'running');

      await mock.close();
      const finished = await inFlight;
      assert.equal(finished.status, 200, finished.text);
      assert.equal(finished.body.ok, false, 'mock 断开 → 记录为失败而非抛错');
      const history = (await get(ctx.url, '/api/index/rebuild/history')).body;
      assert.equal(history.total, 1, 'EBUSY 的第二次不得写历史');
    } finally {
      await ctx.close();
    }
  });

  it('E5 未知 sourceId → 400 EINVALID，status 仍 idle，历史文件不存在', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await startCtx({ mockUrl: mock.url });
    try {
      const bad = await post(ctx.url, '/api/index/rebuild', { sourceId: 'nope' });
      assert.equal(bad.status, 400, bad.text);
      assert.equal(bad.body.error.code, 'EINVALID');
      assert.equal((await get(ctx.url, '/api/index/rebuild/status')).body.state, 'idle');
      assert.equal(existsSync(historyPathOf(ctx.dir)), false);
    } finally {
      await ctx.close();
      await mock.close();
    }
  });
});

describe('P3 服务装配：持久化与降级', () => {
  it('E6 重启（同 dataDir）→ status idle、历史仍在（条数不变）', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const first = await startCtx({ mockUrl: mock.url });
    let dir = first.dir;
    try {
      const rebuilt = await post(first.url, '/api/index/rebuild');
      assert.equal(rebuilt.body.ok, true);
      assert.equal((await get(first.url, '/api/index/rebuild/history')).body.total, 1);
    } finally {
      await first.close();
    }
    const second = await startCtx({ mockUrl: mock.url, dir });
    try {
      const status = (await get(second.url, '/api/index/rebuild/status')).body;
      assert.equal(status.state, 'idle', '新进程不伪造上次运行的状态');
      assert.equal(status.ok, null);
      const history = (await get(second.url, '/api/index/rebuild/history')).body;
      assert.equal(history.total, 1, '历史跨进程保留');
    } finally {
      await second.close();
      await mock.close();
    }
  });

  it('E7 历史写失败（rename EIO）→ POST 仍 200、status succeeded、history 带 warning', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const clock = fakeTimers();
    const ctx = await startCtx({
      mockUrl: mock.url,
      rebuildMonitor: { fs: faultyFs({ rename: { errno: 'EIO' } }), timers: clock },
    });
    try {
      const rebuilt = await post(ctx.url, '/api/index/rebuild');
      assert.equal(rebuilt.status, 200, rebuilt.text);
      assert.equal(rebuilt.body.ok, true, '历史写失败不得影响重建结果');
      assert.equal((await get(ctx.url, '/api/index/rebuild/status')).body.state, 'succeeded');
      const history = (await get(ctx.url, '/api/index/rebuild/history')).body;
      assert.equal(history.storage.exists, false);
      assert.match(history.warnings.join(' | '), /历史写入失败：EIO/);
    } finally {
      await ctx.close();
      await mock.close();
    }
  });

  it('E8 未重建：history storage.exists:false + status idle（不造假）', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await startCtx({ mockUrl: mock.url });
    try {
      const history = (await get(ctx.url, '/api/index/rebuild/history')).body;
      assert.deepEqual(history.items, []);
      assert.equal(history.total, 0);
      assert.equal(history.storage.exists, false);
      assert.deepEqual(history.warnings, []);
      const status = (await get(ctx.url, '/api/index/rebuild/status')).body;
      assert.equal(status.state, 'idle');
      assert.equal(status.sourceCount, 0);
    } finally {
      await ctx.close();
      await mock.close();
    }
  });
});

describe('P3 服务装配：页面可达与关闭释放', () => {
  it('E9 GET /settings 仍 200（S5 前不假设新区块），只读路由无需 CSRF', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await startCtx({ mockUrl: mock.url });
    try {
      const page = await fetch(`${ctx.url}/settings`);
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /data-page="settings"/);
      for (const pathname of ['/api/index/rebuild/status', '/api/index/rebuild/history']) {
        const res = await get(ctx.url, pathname);
        assert.equal(res.status, 200, `${pathname} 只读不需要 CSRF 头`);
      }
    } finally {
      await ctx.close();
      await mock.close();
    }
  });

  it('E10 close() 释放端口；ServiceHandle.rebuildMonitor 可直接读', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await startCtx({ mockUrl: mock.url });
    const port = ctx.service.port;
    try {
      assert.equal(ctx.service.rebuildMonitor.status().state, 'idle');
      assert.equal(ctx.service.rebuildMonitor.history().total, 0);
      assert.equal(ctx.service.server.listening, true);
    } finally {
      await ctx.close();
    }
    assert.equal(ctx.service.server.listening, false);
    await new Promise<void>((resolve, reject) => {
      // 端口可立即重绑 → close 确实释放。
      const server = createServer();
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => server.close(() => resolve()));
    });
    await mock.close();
  });
});
