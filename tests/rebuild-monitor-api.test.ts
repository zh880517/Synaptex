/**
 * P3 S3：两条**只读**重建可观测路由的 HTTP 契约（20 例）。
 *
 * 口径：真实 `node:http` 请求 + 真实路由 + **假 monitor**（不碰文件系统）。
 * 锁定：响应键集精确、limit 钳位、503/405/404/500 映射、只读无副作用（不触发 rebuild）、既有路由零回归。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpConsoleDeps } from '../src/server/console-types.js';
import type { RebuildHistoryView, RebuildStatusView } from '../src/settings/rebuild-monitor.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';

const CANARY = 'CANARY_P3_ROUTE_4b1e';

const gateway: GatewayRunner = {
  async search(query: string): Promise<SearchResponse> {
    return { query, results: [], latencyMs: 1, degraded: false };
  },
};

/** plan §7.1 的响应键集（多/少一键即失败）。 */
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
].sort();

const TOTALS_KEYS = ['failed', 'indexed', 'removed', 'skipped', 'total'].sort();

/** plan §7.2 的响应键集。 */
const HISTORY_KEYS = ['items', 'limit', 'storage', 'total', 'warnings'].sort();
const STORAGE_KEYS = ['exists', 'maxEntries', 'path'].sort();
const ITEM_KEYS = [
  'elapsedMs',
  'errors',
  'finishedAt',
  'outcome',
  'prune',
  'prunedDocuments',
  'sourceCount',
  'sourceId',
  'startedAt',
  'totals',
].sort();

function idleView(overrides: Partial<RebuildStatusView> = {}): RebuildStatusView {
  return {
    state: 'idle',
    phase: 'idle',
    ok: null,
    startedAt: null,
    finishedAt: null,
    elapsedMs: null,
    sourceId: null,
    sourceCount: 0,
    currentSource: null,
    progress: null,
    totals: { total: 0, indexed: 0, skipped: 0, removed: 0, failed: 0 },
    errors: [],
    ...overrides,
  };
}

function runningView(): RebuildStatusView {
  return {
    state: 'running',
    phase: 'building',
    ok: null,
    startedAt: '2026-12-09T05:12:03.123Z',
    finishedAt: null,
    elapsedMs: 4210,
    sourceId: null,
    sourceCount: 2,
    currentSource: 'sa',
    progress: { done: 12, total: 40, uri: 'viking://kb/a/A.md' },
    totals: { total: 40, indexed: 10, skipped: 2, removed: 0, failed: 0 },
    errors: [],
  };
}

function historyView(overrides: Partial<RebuildHistoryView> = {}): RebuildHistoryView {
  return {
    items: [
      {
        startedAt: '2026-12-09T05:12:03.123Z',
        finishedAt: '2026-12-09T05:12:09.456Z',
        elapsedMs: 6333,
        outcome: 'ok',
        sourceId: null,
        sourceCount: 2,
        totals: { total: 40, indexed: 0, skipped: 40, removed: 0, failed: 0 },
        prune: 'done',
        prunedDocuments: 0,
        errors: [],
      },
    ],
    total: 1,
    limit: 20,
    warnings: [],
    storage: { path: 'C:\\temp\\p3\\index-history.json', maxEntries: 50, exists: true },
    ...overrides,
  };
}

interface MonitorSpy {
  monitor: HttpConsoleDeps['rebuildMonitor'];
  statusCalls: number;
  historyCalls: Array<{ limit?: unknown }>;
}

function makeMonitor(options: {
  status?: () => RebuildStatusView;
  history?: (opts?: { limit?: unknown }) => RebuildHistoryView;
} = {}): MonitorSpy {
  const spy: MonitorSpy = {
    monitor: {
      status() {
        spy.statusCalls += 1;
        return options.status === undefined ? idleView() : options.status();
      },
      history(opts) {
        spy.historyCalls.push(opts === undefined ? {} : { ...opts });
        return options.history === undefined ? historyView() : options.history(opts);
      },
    },
    statusCalls: 0,
    historyCalls: [],
  };
  return spy;
}

interface RestSpy {
  rebuildCalls: number;
}

function makeDeps(input: {
  monitor?: HttpConsoleDeps['rebuildMonitor'];
  withConsole?: boolean;
  sources?: Partial<HttpConsoleDeps['sources']>;
}): { deps: HttpConsoleDeps | undefined; rest: RestSpy } {
  const rest: RestSpy = { rebuildCalls: 0 };
  const deps: HttpConsoleDeps = {
    settings: { snapshot: () => ({ digest: 'digest-1', invalid: [], exists: true }) },
    llm: {
      view: () => ({ model: 'marker-llm', baseUrl: 'https://llm.example/v1' }),
      save: async () => ({ applied: true }),
      test: async () => ({ ok: true }),
    } as unknown as HttpConsoleDeps['llm'],
    sources: {
      view: () => ({ mode: 'single', sources: [], warnings: [] }),
      save: async () => ({ applied: true }),
      test: async () => ({ ok: true }),
      rebuild: async () => {
        rest.rebuildCalls += 1;
        return { ok: true, marker: 'rebuild' };
      },
      ...(input.sources ?? {}),
    } as unknown as HttpConsoleDeps['sources'],
    dataDir: 'C:\\temp\\p3',
    startedAt: Date.now(),
    ...(input.monitor === undefined ? {} : { rebuildMonitor: input.monitor }),
  };
  return { deps: input.withConsole === false ? undefined : deps, rest };
}

interface JsonResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  json(): any;
}

function send(
  port: number,
  options: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<JsonResponse> {
  return new Promise<JsonResponse>((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: options.path, method: options.method, headers: options.headers ?? {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json: () => (body === '' ? undefined : JSON.parse(body)),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

interface Started {
  server: http.Server;
  port: number;
}

const servers: http.Server[] = [];

async function startServer(deps: HttpConsoleDeps | undefined): Promise<Started> {
  const server = createHttpServer({
    gateway,
    config: defaultConfig(),
    log: null,
    ...(deps === undefined ? {} : { console: deps }),
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  servers.push(server);
  return { server, port: (server.address() as AddressInfo).port };
}

after(async () => {
  for (const server of servers) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

describe('P3 重建路由：status 契约', () => {
  it('A1 GET /status 200：键集精确等于 §7.1（totals 也是 5 键）', async () => {
    const spy = makeMonitor();
    const { deps } = makeDeps({ monitor: spy.monitor });
    const started = await startServer(deps);
    const res = await send(started.port, { method: 'GET', path: '/api/index/rebuild/status' });
    assert.equal(res.status, 200, res.body);
    const body = res.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), STATUS_KEYS, 'status 键集不得漂移');
    assert.deepEqual(Object.keys(body.totals as object).sort(), TOTALS_KEYS);
    assert.equal(body.state, 'idle');
    assert.equal(body.ok, null);
    assert.equal(spy.statusCalls, 1);
  });

  it('A2 idle 视图原样透传（null 保持 null，不补零）', async () => {
    const spy = makeMonitor();
    const { deps } = makeDeps({ monitor: spy.monitor });
    const started = await startServer(deps);
    const body = (await send(started.port, { method: 'GET', path: '/api/index/rebuild/status' })).json();
    assert.equal(body.startedAt, null);
    assert.equal(body.finishedAt, null);
    assert.equal(body.elapsedMs, null);
    assert.equal(body.sourceId, null);
    assert.equal(body.progress, null);
    assert.deepEqual(body.errors, []);
  });

  it('A3 running 视图原样透传（currentSource/progress/elapsedMs）', async () => {
    const spy = makeMonitor({ status: runningView });
    const { deps } = makeDeps({ monitor: spy.monitor });
    const started = await startServer(deps);
    const body = (await send(started.port, { method: 'GET', path: '/api/index/rebuild/status' })).json();
    assert.equal(body.state, 'running');
    assert.equal(body.phase, 'building');
    assert.equal(body.currentSource, 'sa');
    assert.deepEqual(body.progress, { done: 12, total: 40, uri: 'viking://kb/a/A.md' });
    assert.equal(body.elapsedMs, 4210);
    assert.equal(body.sourceCount, 2);
  });

  it('A4 终态透传：succeeded(ok:true) 与 failed(ok:false) 都不加工', async () => {
    const okSpy = makeMonitor({ status: () => idleView({ state: 'succeeded', phase: 'finished', ok: true, elapsedMs: 6 }) });
    const okServer = await startServer(makeDeps({ monitor: okSpy.monitor }).deps);
    const okBody = (await send(okServer.port, { method: 'GET', path: '/api/index/rebuild/status' })).json();
    assert.equal(okBody.state, 'succeeded');
    assert.equal(okBody.ok, true);

    const badSpy = makeMonitor({
      status: () => idleView({ state: 'failed', phase: 'finished', ok: false, errors: ['sa: boom'] }),
    });
    const badServer = await startServer(makeDeps({ monitor: badSpy.monitor }).deps);
    const badBody = (await send(badServer.port, { method: 'GET', path: '/api/index/rebuild/status' })).json();
    assert.equal(badBody.state, 'failed');
    assert.equal(badBody.ok, false);
    assert.deepEqual(badBody.errors, ['sa: boom']);
  });

  it('A5 HEAD /status 200：无 body 且 content-length 与 GET 一致', async () => {
    const spy = makeMonitor();
    const { deps } = makeDeps({ monitor: spy.monitor });
    const started = await startServer(deps);
    const head = await send(started.port, { method: 'HEAD', path: '/api/index/rebuild/status' });
    const get = await send(started.port, { method: 'GET', path: '/api/index/rebuild/status' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], get.headers['content-length']);
  });

  it('A6 非 GET/HEAD → 405 + allow: GET（EMETHOD）', async () => {
    const spy = makeMonitor();
    const started = await startServer(makeDeps({ monitor: spy.monitor }).deps);
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await send(started.port, { method, path: '/api/index/rebuild/status' });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.allow, 'GET', method);
      assert.equal((res.json() as { error: { code: string } }).error.code, 'EMETHOD', method);
    }
    assert.equal(spy.statusCalls, 0, '405 不得触达 monitor');
  });
});

describe('P3 重建路由：依赖未装配', () => {
  it('A7 console 未装配 → status/history 均 503 EUNAVAILABLE', async () => {
    const started = await startServer(undefined);
    for (const pathname of ['/api/index/rebuild/status', '/api/index/rebuild/history']) {
      const res = await send(started.port, { method: 'GET', path: pathname });
      assert.equal(res.status, 503, pathname);
      assert.equal((res.json() as { error: { code: string } }).error.code, 'EUNAVAILABLE');
    }
  });

  it('A8 console 有、rebuildMonitor 缺省 → 两条路由 503', async () => {
    const started = await startServer(makeDeps({}).deps);
    for (const pathname of ['/api/index/rebuild/status', '/api/index/rebuild/history']) {
      const res = await send(started.port, { method: 'GET', path: pathname });
      assert.equal(res.status, 503, pathname);
      assert.equal((res.json() as { error: { code: string } }).error.code, 'EUNAVAILABLE');
    }
  });
});

describe('P3 重建路由：history 契约', () => {
  it('A9 GET /history 200：键集精确（view/storage/item 三层）', async () => {
    const spy = makeMonitor();
    const started = await startServer(makeDeps({ monitor: spy.monitor }).deps);
    const res = await send(started.port, { method: 'GET', path: '/api/index/rebuild/history' });
    assert.equal(res.status, 200, res.body);
    const body = res.json() as Record<string, any>;
    assert.deepEqual(Object.keys(body).sort(), HISTORY_KEYS);
    assert.deepEqual(Object.keys(body.storage).sort(), STORAGE_KEYS);
    assert.deepEqual(Object.keys(body.items[0]).sort(), ITEM_KEYS);
    assert.equal(body.total, 1);
    assert.equal(body.limit, 20);
    assert.equal(body.storage.exists, true);
    assert.equal(res.body.includes('"stack"'), false);
    assert.equal(res.body.includes('"details"'), false);
  });

  it('A10 limit 钳位并透传：缺省/5/0/-1/abc/999/7 → undefined/5/20/20/20/50/7', async () => {
    const spy = makeMonitor();
    const started = await startServer(makeDeps({ monitor: spy.monitor }).deps);
    const expectations: Array<[string, unknown]> = [
      ['', undefined],
      ['?limit=5', 5],
      ['?limit=0', 20],
      ['?limit=-1', 20],
      ['?limit=abc', 20],
      ['?limit=999', 50],
      ['?limit=7', 7],
    ];
    for (const [query, expected] of expectations) {
      const res = await send(started.port, { method: 'GET', path: `/api/index/rebuild/history${query}` });
      assert.equal(res.status, 200, `${query} 不得 400`);
      const sent = spy.historyCalls.at(-1)?.limit;
      assert.equal(sent, expected, `limit=${query || '(缺省)'} 应钳位为 ${String(expected)}，实际 ${String(sent)}`);
    }
    assert.equal(spy.historyCalls.length, expectations.length);
  });

  it('A11 坏历史/上次写失败 → 仍 200，只体现在 warnings', async () => {
    const spy = makeMonitor({
      history: () => historyView({ items: [], total: 0, warnings: ['历史文件不是合法 JSON，已忽略（重建结果不受影响）'] }),
    });
    const started = await startServer(makeDeps({ monitor: spy.monitor }).deps);
    const res = await send(started.port, { method: 'GET', path: '/api/index/rebuild/history' });
    assert.equal(res.status, 200);
    const body = res.json() as { items: unknown[]; warnings: string[]; storage: { exists: boolean } };
    assert.deepEqual(body.items, []);
    assert.equal(body.warnings.length, 1);
    assert.equal(body.storage.exists, true);
  });

  it('A12 HEAD /history 200：无 body 且 content-length 与 GET 一致', async () => {
    const spy = makeMonitor();
    const started = await startServer(makeDeps({ monitor: spy.monitor }).deps);
    const head = await send(started.port, { method: 'HEAD', path: '/api/index/rebuild/history' });
    const get = await send(started.port, { method: 'GET', path: '/api/index/rebuild/history' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], get.headers['content-length']);
  });

  it('A13 非 GET/HEAD → 405 + allow: GET，且不触达 monitor', async () => {
    const spy = makeMonitor();
    const started = await startServer(makeDeps({ monitor: spy.monitor }).deps);
    for (const method of ['POST', 'PUT']) {
      const res = await send(started.port, { method, path: '/api/index/rebuild/history' });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.allow, 'GET', method);
    }
    assert.equal(spy.historyCalls.length, 0);
  });
});

describe('P3 重建路由：异常与边界', () => {
  it('A14 monitor.status() 抛错 → 500 EINTERNAL 固定文案（不回显 message/canary）', async () => {
    const spy = makeMonitor({
      status: () => {
        throw new Error(`boom ${CANARY} C:\\secret\\index.db`);
      },
    });
    const started = await startServer(makeDeps({ monitor: spy.monitor }).deps);
    const res = await send(started.port, { method: 'GET', path: '/api/index/rebuild/status' });
    assert.equal(res.status, 500);
    const body = res.json() as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'EINTERNAL');
    assert.equal(body.error.message, 'internal server error');
    assert.equal(res.body.includes(CANARY), false);
    assert.equal(res.body.includes('secret'), false);
  });

  it('A15 monitor.history() 抛错 → 500 EINTERNAL', async () => {
    const spy = makeMonitor({
      history: () => {
        throw new Error(`history boom ${CANARY}`);
      },
    });
    const started = await startServer(makeDeps({ monitor: spy.monitor }).deps);
    const res = await send(started.port, { method: 'GET', path: '/api/index/rebuild/history' });
    assert.equal(res.status, 500);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EINTERNAL');
    assert.equal(res.body.includes(CANARY), false);
  });

  it('A16 只读端点不需要 CSRF 头（无 X-Synaptex-Request / JSON 头也 200）', async () => {
    const spy = makeMonitor();
    const started = await startServer(makeDeps({ monitor: spy.monitor }).deps);
    for (const pathname of ['/api/index/rebuild/status', '/api/index/rebuild/history']) {
      const res = await send(started.port, { method: 'GET', path: pathname });
      assert.equal(res.status, 200, pathname);
    }
  });

  it('A17 响应头：cache-control 含 no-store，且无 CORS 头', async () => {
    const spy = makeMonitor();
    const started = await startServer(makeDeps({ monitor: spy.monitor }).deps);
    for (const pathname of ['/api/index/rebuild/status', '/api/index/rebuild/history']) {
      const res = await send(started.port, { method: 'GET', path: pathname });
      assert.match(String(res.headers['cache-control'] ?? ''), /no-store/, pathname);
      assert.equal(res.headers['access-control-allow-origin'], undefined, pathname);
    }
  });

  it('A18 尾斜杠 /status/ 未命中 → 404 + router 原形状 {error,path}', async () => {
    const spy = makeMonitor();
    const started = await startServer(makeDeps({ monitor: spy.monitor }).deps);
    const res = await send(started.port, { method: 'GET', path: '/api/index/rebuild/status/' });
    assert.equal(res.status, 404);
    const body = res.json() as { error: string; path: string };
    assert.equal(body.error, 'not found');
    assert.equal(body.path, '/api/index/rebuild/status/');
    assert.equal(spy.statusCalls, 0);
  });

  it('A19 只读无副作用：每个请求只调一次对应方法，从不触发 sources.rebuild', async () => {
    const spy = makeMonitor();
    const { deps, rest } = makeDeps({ monitor: spy.monitor });
    const started = await startServer(deps);
    await send(started.port, { method: 'GET', path: '/api/index/rebuild/status' });
    await send(started.port, { method: 'GET', path: '/api/index/rebuild/history' });
    assert.equal(spy.statusCalls, 1);
    assert.equal(spy.historyCalls.length, 1);
    assert.equal(rest.rebuildCalls, 0, '只读端点不得触发重建');
  });

  it('A20 既有路由零回归：/api/settings/llm 与 POST /api/index/rebuild 仍正常', async () => {
    const spy = makeMonitor();
    const { deps, rest } = makeDeps({ monitor: spy.monitor });
    const started = await startServer(deps);
    const llm = await send(started.port, { method: 'GET', path: '/api/settings/llm' });
    assert.equal(llm.status, 200);
    assert.equal((llm.json() as { model: string }).model, 'marker-llm');

    const rebuild = await send(started.port, {
      method: 'POST',
      path: '/api/index/rebuild',
      headers: { 'content-type': 'application/json', 'x-synaptex-request': '1' },
      body: '{}',
    });
    assert.equal(rebuild.status, 200, rebuild.body);
    assert.equal((rebuild.json() as { marker: string }).marker, 'rebuild');
    assert.equal(rest.rebuildCalls, 1);
    assert.equal(spy.statusCalls, 0, '重建路由不得顺手读 monitor');
  });
});
