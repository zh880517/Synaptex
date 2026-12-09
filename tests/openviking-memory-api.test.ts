/**
 * `/api/settings/openviking-memory*` HTTP 契约（P2 S3）。
 *
 * 断言口径：真实 `node:http` 请求 + 真实路由 + **假门面**（不碰文件系统）。
 * 覆盖 plan §6 的全部响应形状、CSRF 三条件、405/400/409/413/500/503 映射，
 * 以及「被拒请求不得触达门面」（副作用为零）。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { SettingsError } from '../src/settings/errors.js';
import type {
  OpenVikingMemory,
  OpenVikingMemoryApplyInput,
  OpenVikingMemoryApplyResult,
  OpenVikingMemoryRestoreInput,
  OpenVikingMemoryRestoreResult,
  OpenVikingMemoryView,
} from '../src/settings/openviking-memory.js';
import type { HttpConsoleDeps } from '../src/server/console-types.js';
import { createHttpServer } from '../src/server/index.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';

const CANARY = 'CANARY_MEMORY_5e7d';

const gateway: GatewayRunner = {
  async search(query: string): Promise<SearchResponse> {
    return { query, results: [], latencyMs: 1, degraded: false };
  },
};

/** plan §6.1 的响应键集（多/少一个都算契约漂移）。 */
const VIEW_KEYS = [
  'available',
  'backups',
  'digest',
  'displayPath',
  'exists',
  'knobs',
  'mtimeMs',
  'path',
  'pathSource',
  'plugin',
  'queryAccess',
  'readOnly',
  'reason',
  'sizeBytes',
  'warnings',
].sort();

function makeView(overrides: Partial<OpenVikingMemoryView> = {}): OpenVikingMemoryView {
  return {
    path: 'C:\\temp\\ovm\\ovcli.conf',
    displayPath: '~/.openviking/ovcli.conf',
    pathSource: 'injected',
    available: true,
    reason: null,
    exists: true,
    digest: '0123456789abcdef',
    sizeBytes: 47,
    mtimeMs: 1765248000000,
    plugin: { installed: true, profiles: ['desktop'], version: '1.0.1' },
    knobs: {
      mcpEnabled: { value: true, source: 'plugin.dsh' },
      autoRecall: { value: true, source: 'plugin.dsh' },
      noAutoInject: { value: false, source: 'plugin.dsh' },
      sessionHistoryPointer: { value: true, source: 'plugin.dsh' },
    },
    readOnly: {
      enabled: { value: true, source: 'default' },
      autoCapture: { value: true, source: 'default' },
    },
    queryAccess: 'on',
    backups: [{ name: 'ovcli.conf.bak-20261209104500', displayPath: '~/.openviking/ovcli.conf.bak-20261209104500', sizeBytes: 47, mtimeMs: 1765248000000 }],
    warnings: ['状态为 ovcli.conf 的文件层解析值'],
    ...overrides,
  };
}

interface Calls {
  view: number;
  apply: OpenVikingMemoryApplyInput[];
  restore: OpenVikingMemoryRestoreInput[];
}

interface FakeMemory {
  memory: OpenVikingMemory;
  calls: Calls;
}

function makeMemory(options: {
  view?: () => OpenVikingMemoryView;
  apply?: (input: OpenVikingMemoryApplyInput) => Promise<OpenVikingMemoryApplyResult>;
  restore?: (input: OpenVikingMemoryRestoreInput) => Promise<OpenVikingMemoryRestoreResult>;
} = {}): FakeMemory {
  const calls: Calls = { view: 0, apply: [], restore: [] };
  const sampleView = makeView();
  const memory: OpenVikingMemory = {
    view() {
      calls.view += 1;
      return options.view === undefined ? sampleView : options.view();
    },
    async apply(input) {
      calls.apply.push(input);
      if (options.apply !== undefined) return options.apply(input);
      return {
        applied: true,
        noop: false,
        queryAccess: input.queryAccess as 'on' | 'off',
        changed: ['plugin.dsh.mcpEnabled', 'plugin.dsh.autoRecall', 'plugin.dsh.noAutoInject', 'plugin.dsh.sessionHistoryPointer'],
        backupPath: 'C:\\temp\\ovm\\ovcli.conf.bak-20261209104500',
        digest: 'fedcba9876543210',
        restartRequired: true,
        view: makeView({ queryAccess: input.queryAccess as 'on' | 'off' }),
      };
    },
    async restore(input) {
      calls.restore.push(input);
      if (options.restore !== undefined) return options.restore(input);
      return {
        applied: true,
        noop: false,
        restoredFrom: String(input.name),
        backupPath: 'C:\\temp\\ovm\\ovcli.conf.bak-20261209100000',
        digest: 'aaaaaaaabbbbbbbb',
        restartRequired: true,
        view: makeView(),
      };
    },
  };
  return { memory, calls };
}

function makeDeps(memory: OpenVikingMemory | undefined): HttpConsoleDeps {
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
      rebuild: async () => ({ ok: true }),
    } as unknown as HttpConsoleDeps['sources'],
    dataDir: 'C:\\temp\\ovm',
    startedAt: Date.now(),
  };
  return memory === undefined ? deps : { ...deps, openvikingMemory: memory };
}

interface JsonResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  json(): any;
}

function send(
  port: number,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<JsonResponse> {
  return new Promise<JsonResponse>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: options.path,
        method: options.method,
        headers: options.headers ?? {},
      },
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

function writeHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'content-type': 'application/json', 'x-synaptex-request': '1', ...extra };
}

interface Started {
  server: http.Server;
  port: number;
  origin: string;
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
  const port = (server.address() as AddressInfo).port;
  return { server, port, origin: `http://127.0.0.1:${port}` };
}

after(async () => {
  for (const server of servers) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

describe('P2 记忆查询 API：GET 契约', () => {
  let started: Started;
  let fake: FakeMemory;

  before(async () => {
    fake = makeMemory();
    started = await startServer(makeDeps(fake.memory));
  });

  it('H1 GET 200：响应键集精确等于 §6.1，且视图字段原样透传', async () => {
    const res = await send(started.port, { method: 'GET', path: '/api/settings/openviking-memory' });
    assert.equal(res.status, 200, res.body);
    const body = res.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), VIEW_KEYS, '响应键集不得漂移');
    assert.equal(body.displayPath, '~/.openviking/ovcli.conf');
    assert.equal(body.queryAccess, 'on');
    assert.equal((body.plugin as { installed: boolean }).installed, true);
    assert.equal(Array.isArray(body.backups), true);
    assert.equal(fake.calls.view, 1);
  });

  it('H2 HEAD 200：无 body、保留 content-length 与 GET 一致', async () => {
    const head = await send(started.port, { method: 'HEAD', path: '/api/settings/openviking-memory' });
    const get = await send(started.port, { method: 'GET', path: '/api/settings/openviking-memory' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '', 'HEAD 不得写 body');
    assert.equal(head.headers['content-length'], get.headers['content-length'], 'HEAD 与 GET 的 content-length 应一致');
  });

  it('H3 方法不对（PUT/DELETE）→ 405 + allow: GET, POST', async () => {
    for (const method of ['PUT', 'DELETE']) {
      const res = await send(started.port, { method, path: '/api/settings/openviking-memory' });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.allow, 'GET, POST', method);
    }
  });

  it('H4 GET 视图 available:false 也 200（GET 永不 500）', async () => {
    const broken = makeMemory({ view: () => makeView({ available: false, reason: 'missing', knobs: null, readOnly: null, queryAccess: null }) });
    const other = await startServer(makeDeps(broken.memory));
    const res = await send(other.port, { method: 'GET', path: '/api/settings/openviking-memory' });
    assert.equal(res.status, 200);
    const body = res.json() as { available: boolean; reason: string };
    assert.equal(body.available, false);
    assert.equal(body.reason, 'missing');
  });
});

describe('P2 记忆查询 API：依赖未装配', () => {
  it('H5 console 未装配 → 503 EUNAVAILABLE；门面不存在也不抛', async () => {
    const bare = await startServer(undefined);
    const res = await send(bare.port, { method: 'GET', path: '/api/settings/openviking-memory' });
    assert.equal(res.status, 503);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EUNAVAILABLE');
  });

  it('H6 console 有、openvikingMemory 缺省 → GET/POST/restore 全 503', async () => {
    const noMemory = await startServer(makeDeps(undefined));
    for (const [method, path] of [
      ['GET', '/api/settings/openviking-memory'],
      ['POST', '/api/settings/openviking-memory'],
      ['POST', '/api/settings/openviking-memory/restore'],
    ] as const) {
      const res = await send(noMemory.port, {
        method,
        path,
        headers: writeHeaders({ origin: noMemory.origin }),
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(res.status, 503, `${method} ${path}`);
      assert.equal((res.json() as { error: { code: string } }).error.code, 'EUNAVAILABLE');
    }
  });
});

describe('P2 记忆查询 API：POST 成功与透传', () => {
  it('H7 POST 200：门面收到 {queryAccess:"off"}，响应透传 changed/backupPath/view', async () => {
    const fake = makeMemory();
    const started = await startServer(makeDeps(fake.memory));
    const res = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory',
      headers: writeHeaders({ origin: started.origin }),
      body: JSON.stringify({ queryAccess: 'off', expectedDigest: '0123456789abcdef' }),
    });
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(fake.calls.apply, [{ queryAccess: 'off', expectedDigest: '0123456789abcdef' }]);
    const body = res.json() as Record<string, any>;
    assert.equal(body.applied, true);
    assert.equal(body.queryAccess, 'off');
    assert.equal(body.restartRequired, true);
    assert.equal(body.changed.length, 4);
    assert.equal(typeof body.backupPath, 'string');
    assert.deepEqual(Object.keys(body.view).sort(), VIEW_KEYS, '内嵌 view 与 GET 同形状');
  });

  it('H8 同源 Origin 放行（不带头也能写；带同端口 Origin 也放行）', async () => {
    const fake = makeMemory();
    const started = await startServer(makeDeps(fake.memory));
    const noOrigin = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory',
      headers: writeHeaders(),
      body: JSON.stringify({ queryAccess: 'on' }),
    });
    const sameOrigin = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory',
      headers: writeHeaders({ origin: started.origin }),
      body: JSON.stringify({ queryAccess: 'on' }),
    });
    assert.equal(noOrigin.status, 200);
    assert.equal(sameOrigin.status, 200);
    assert.equal(fake.calls.apply.length, 2);
  });
});

describe('P2 记忆查询 API：CSRF 三条件（不过 403 且门面零调用）', () => {
  async function expectForbidden(
    headers: Record<string, string>,
    body = JSON.stringify({ queryAccess: 'off' }),
  ): Promise<void> {
    const fake = makeMemory();
    const started = await startServer(makeDeps(fake.memory));
    const res = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory',
      headers,
      body,
    });
    assert.equal(res.status, 403, res.body);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EFORBIDDEN');
    assert.equal(fake.calls.apply.length, 0, '被拒请求不得触达门面');
  }

  it('H9 缺 X-Synaptex-Request → 403', async () => {
    await expectForbidden({ 'content-type': 'application/json' });
  });

  it('H10 Content-Type: text/plain → 403', async () => {
    await expectForbidden({ 'content-type': 'text/plain', 'x-synaptex-request': '1' });
  });

  it('H11 外域 Origin → 403（不读 body、不触达门面）', async () => {
    const fake = makeMemory();
    const started = await startServer(makeDeps(fake.memory));
    const res = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory',
      headers: writeHeaders({ origin: 'http://evil.example' }),
      body: JSON.stringify({ queryAccess: 'off' }),
    });
    assert.equal(res.status, 403);
    assert.equal(fake.calls.apply.length, 0);
  });
});

describe('P2 记忆查询 API：请求体校验', () => {
  let started: Started;
  let fake: FakeMemory;

  before(async () => {
    fake = makeMemory();
    started = await startServer(makeDeps(fake.memory));
  });

  async function post(body: unknown): Promise<JsonResponse> {
    return send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory',
      headers: writeHeaders({ origin: started.origin }),
      body: JSON.stringify(body),
    });
  }

  it('H12 缺 queryAccess → 400 EINVALID + fields[0].path=queryAccess', async () => {
    const res = await post({});
    assert.equal(res.status, 400);
    const body = res.json() as { error: { code: string; fields: Array<{ path: string }> } };
    assert.equal(body.error.code, 'EINVALID');
    assert.equal(body.error.fields[0]?.path, 'queryAccess');
    assert.equal(fake.calls.apply.length, 0, '非法体不得触达门面');
  });

  it('H13 queryAccess:"ON"（大小写不宽容）→ 400', async () => {
    const res = await post({ queryAccess: 'ON' });
    assert.equal(res.status, 400);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EINVALID');
  });

  it('H14 未知顶层键 → 400 且 fields 指向该键', async () => {
    const res = await post({ queryAccess: 'off', mcpEnabled: true });
    assert.equal(res.status, 400);
    const body = res.json() as { error: { code: string; fields: Array<{ path: string }> } };
    assert.equal(body.error.fields[0]?.path, 'mcpEnabled');
    assert.equal(fake.calls.apply.length, 0);
  });

  it('H15 expectedDigest 形状不对 → 400', async () => {
    const res = await post({ queryAccess: 'off', expectedDigest: 'XYZ' });
    assert.equal(res.status, 400);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EINVALID');
  });

  it('H16 数组体 → 400 EINVALID（readOptionalJsonObject 兜底）', async () => {
    const res = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory',
      headers: writeHeaders({ origin: started.origin }),
      body: '[1,2,3]',
    });
    assert.equal(res.status, 400);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EINVALID');
  });

  it('H17 超大 body（300KB）→ 413 ETOOLARGE 且门面零调用', async () => {
    const res = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory',
      headers: writeHeaders({ origin: started.origin }),
      body: JSON.stringify({ queryAccess: 'off', pad: 'y'.repeat(300 * 1024) }),
    });
    assert.equal(res.status, 413);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'ETOOLARGE');
    assert.equal(fake.calls.apply.length, 0);
  });
});

describe('P2 记忆查询 API：门面错误映射', () => {
  async function withApplyError(rejection: unknown): Promise<JsonResponse> {
    const fake = makeMemory({
      apply: async () => {
        throw rejection;
      },
    });
    const started = await startServer(makeDeps(fake.memory));
    return send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory',
      headers: writeHeaders({ origin: started.origin }),
      body: JSON.stringify({ queryAccess: 'off' }),
    });
  }

  it('H18 ECONFLICT → 409 + 原 message；EWRITE → 500 + 原 message', async () => {
    const conflict = await withApplyError(new SettingsError('文件已被其它程序修改，请刷新', { code: 'ECONFLICT' }));
    assert.equal(conflict.status, 409);
    assert.equal((conflict.json() as { error: { code: string } }).error.code, 'ECONFLICT');

    const write = await withApplyError(new SettingsError('无法原子写入', { code: 'EWRITE', backupPath: 'x' }));
    assert.equal(write.status, 500);
    assert.equal((write.json() as { error: { code: string } }).error.code, 'EWRITE');
    assert.equal((write.json() as { error: { message: string } }).error.message, '无法原子写入');
  });

  it('H19 EUNAVAILABLE → 503；EBACKUP → 500', async () => {
    const unavailable = await withApplyError(new SettingsError('未找到 ovcli.conf', { code: 'EUNAVAILABLE' }));
    assert.equal(unavailable.status, 503);
    assert.equal((unavailable.json() as { error: { code: string } }).error.code, 'EUNAVAILABLE');

    const backup = await withApplyError(new SettingsError('无法创建备份', { code: 'EBACKUP' }));
    assert.equal(backup.status, 500);
    assert.equal((backup.json() as { error: { code: string } }).error.code, 'EBACKUP');
  });

  it('H20 未知异常 → 500 EINTERNAL + 固定文案（不回显 canary/路径）', async () => {
    const res = await withApplyError(new Error(`boom ${CANARY} C:\\secret\\config.json`));
    assert.equal(res.status, 500);
    const body = res.json() as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'EINTERNAL');
    assert.equal(body.error.message, 'internal server error');
    assert.equal(res.body.includes(CANARY), false);
    assert.equal(res.body.includes('secret'), false);
  });
});

describe('P2 记忆查询 API：restore', () => {
  let started: Started;
  let fake: FakeMemory;

  before(async () => {
    fake = makeMemory();
    started = await startServer(makeDeps(fake.memory));
  });

  it('H21 POST restore 200：门面收到 {name} 并透传 restoredFrom', async () => {
    const name = 'ovcli.conf.bak-20261209104500';
    const res = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory/restore',
      headers: writeHeaders({ origin: started.origin }),
      body: JSON.stringify({ name }),
    });
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(fake.calls.restore, [{ name }]);
    const body = res.json() as Record<string, any>;
    assert.equal(body.restoredFrom, name);
    assert.equal(body.restartRequired, true);
    assert.deepEqual(Object.keys(body.view).sort(), VIEW_KEYS);
  });

  it('H22 backup 是同义别名（Lead 派单口径）→ 归一成 name 传给门面', async () => {
    const backup = 'ovcli.conf.bak-20261209100000';
    const res = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory/restore',
      headers: writeHeaders({ origin: started.origin }),
      body: JSON.stringify({ backup }),
    });
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(fake.calls.restore.at(-1), { name: backup });
  });

  it('H23 name 与 backup 同时给 → 400（不猜）', async () => {
    const res = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory/restore',
      headers: writeHeaders({ origin: started.origin }),
      body: JSON.stringify({ name: 'a.bak-20261209104500', backup: 'b.bak-20261209104500' }),
    });
    assert.equal(res.status, 400);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EINVALID');
  });

  it('H24 缺 name/backup → 400；未知键 → 400', async () => {
    const missing = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory/restore',
      headers: writeHeaders({ origin: started.origin }),
      body: '{}',
    });
    assert.equal(missing.status, 400);
    const unknown = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory/restore',
      headers: writeHeaders({ origin: started.origin }),
      body: JSON.stringify({ name: 'ovcli.conf.bak-20261209104500', extra: 1 }),
    });
    assert.equal(unknown.status, 400);
    const body = unknown.json() as { error: { fields: Array<{ path: string }> } };
    assert.equal(body.error.fields[0]?.path, 'extra');
    assert.equal(fake.calls.restore.length, 2, '两次非法请求都不得触达门面');
  });

  it('H25 门面抛 ERESTORE → 400 ERESTORE（备份名非法/不存在/坏 JSON）', async () => {
    const reject = makeMemory({
      restore: async () => {
        throw new SettingsError('未找到备份', { code: 'ERESTORE' });
      },
    });
    const other = await startServer(makeDeps(reject.memory));
    const res = await send(other.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory/restore',
      headers: writeHeaders({ origin: other.origin }),
      body: JSON.stringify({ name: 'ovcli.conf.bak-20200101000000' }),
    });
    assert.equal(res.status, 400);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'ERESTORE');
  });

  it('H26 restore 只接受 POST（GET/PUT → 405 + allow: POST）', async () => {
    for (const method of ['GET', 'PUT']) {
      const res = await send(started.port, { method, path: '/api/settings/openviking-memory/restore' });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.allow, 'POST', method);
    }
  });

  it('H27 restore 也受 CSRF 保护（缺头 → 403 且门面零调用）', async () => {
    const fake2 = makeMemory();
    const other = await startServer(makeDeps(fake2.memory));
    const res = await send(other.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory/restore',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ovcli.conf.bak-20261209104500' }),
    });
    assert.equal(res.status, 403);
    assert.equal(fake2.calls.restore.length, 0);
  });
});

describe('P2 记忆查询 API：回归与不泄漏', () => {
  it('H28 既有 /api/settings/llm 与 /api/settings/sources 不受影响', async () => {
    const fake = makeMemory();
    const started = await startServer(makeDeps(fake.memory));
    const llm = await send(started.port, { method: 'GET', path: '/api/settings/llm' });
    const sources = await send(started.port, { method: 'GET', path: '/api/settings/sources' });
    assert.equal(llm.status, 200);
    assert.equal((llm.json() as { model: string }).model, 'marker-llm');
    assert.equal(sources.status, 200);
    assert.equal((sources.json() as { mode: string }).mode, 'single');
    assert.equal(fake.calls.view, 0, '其它路由不得触碰记忆门面');
  });

  it('H29 所有写响应都不含 details/stack/canary', async () => {
    const fake = makeMemory();
    const started = await startServer(makeDeps(fake.memory));
    const apply = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory',
      headers: writeHeaders({ origin: started.origin }),
      body: JSON.stringify({ queryAccess: 'off' }),
    });
    const restore = await send(started.port, {
      method: 'POST',
      path: '/api/settings/openviking-memory/restore',
      headers: writeHeaders({ origin: started.origin }),
      body: JSON.stringify({ name: 'ovcli.conf.bak-20261209104500' }),
    });
    for (const text of [apply.body, restore.body]) {
      assert.equal(text.includes('"details"'), false);
      assert.equal(text.includes('"stack"'), false);
      assert.equal(text.includes(CANARY), false);
      assert.equal(text.includes('sk-'), false);
    }
  });
});
