/**
 * T4 H 系列：源配置热应用集成（真实 `startService` + 真实 T2 事务引擎）。
 *
 * 断言口径（对齐验收 5）：保存后**新请求**用新 sources（用注入的 `createGateway` 捕获实际装配的 scope，
 * 断言 baseUrl/kbUri 对应的 source id 顺序与 defaultProject）、`index.db` **未被修改**、
 * 失败回滚保留旧句柄。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { SettingsError } from '../src/settings/index.js';
import type { GatewayScope } from '../src/service/index.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle, StartServiceOptions } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { startOpenVikingMock } from './helpers/openviking-mock.js';

interface FakeGateway extends GatewayRunner {
  calls: number;
}

interface Started {
  service: ServiceHandle;
  dir: string;
  logs: string[];
  scopes: GatewayScope[];
  gateways: FakeGateway[];
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...defaultConfig(),
    openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/legacy', project: 'legacy' },
    ...overrides,
  };
}

async function startForTest(options: Partial<StartServiceOptions> = {}): Promise<Started> {
  const dir = options.dataDir ?? makeTempDir('t4-sources-hot-');
  const logs: string[] = [];
  const scopes: GatewayScope[] = [];
  const gateways: FakeGateway[] = [];
  const service = await startService({
    config: makeConfig(),
    dataDir: dir,
    port: 0,
    lockFile: null,
    createGateway: (input) => {
      scopes.push(input.scope);
      const gateway: FakeGateway = {
        calls: 0,
        async search(query: string): Promise<SearchResponse> {
          gateway.calls += 1;
          return { query, results: [], latencyMs: 1, degraded: false };
        },
      };
      gateways.push(gateway);
      return gateway;
    },
    createAnswer: () => undefined,
    createMemoryTools: () => [],
    log: null,
    info: (message) => logs.push(message),
    error: (message) => logs.push(message),
    ...options,
  });
  return { service, dir, logs, scopes, gateways };
}

async function stop(started: Started): Promise<void> {
  try {
    await started.service.close();
  } finally {
    cleanupTempDir(started.dir);
  }
}

describe('热应用：视图与保存', () => {
  it('H1 启动后 view.mode 与配置一致（旧单源配置 → single，派生 default 源）', async () => {
    const started = await startForTest();
    try {
      const view = started.service.sources.view();
      assert.equal(view.mode, 'single');
      assert.deepEqual(view.sources.map((entry) => entry.id), ['default']);
      assert.equal(view.sources[0]?.kbUri, 'viking://kb/legacy');
      assert.equal(view.defaultProject, 'legacy');
      assert.equal(view.index.built, false);
      // 视图与 GET /api/config 的 openviking 段一致。
      const configResponse = await (await fetch(`${started.service.url}/api/config`)).json() as {
        openviking?: { kbUri?: string };
      };
      assert.equal(configResponse.openviking?.kbUri, 'viking://kb/legacy');
    } finally {
      await stop(started);
    }
  });

  it('H2 PUT 多源 → 新 gateway 的 source id 顺序与配置一致（热应用生效）', async () => {
    const started = await startForTest();
    try {
      assert.equal(started.scopes.length, 1, '启动装配一次');
      assert.equal(started.scopes[0]?.sources[0]?.id, 'default');

      const result = await started.service.sources.save({
        mode: 'multi',
        sources: [
          { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          { id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2', scope: 'global', enabled: true },
        ],
        defaultProject: 'p1',
      });
      assert.equal(result.noop, false);
      assert.equal(started.scopes.length, 2, '保存必须用新 sources 重建 gateway');
      const scope = started.scopes[1];
      assert.deepEqual(scope?.sources.map((entry) => entry.id), ['sa', 'sb']);
      assert.deepEqual(scope?.sources.map((entry) => entry.project), ['p1', 'p2']);
      assert.deepEqual(scope?.sources.map((entry) => entry.scope), ['project', 'global']);
      // 每个 source 的 client 必须真的指向新 baseUrl/kbUri（热应用不能只换 id）。
      const clients = (scope?.sources ?? []).map((entry) => entry.client as unknown as {
        baseUrl: string;
        kbUri: string;
      });
      assert.deepEqual(clients.map((client) => [client.baseUrl, client.kbUri]), [
        ['http://127.0.0.1:1933', 'viking://kb/a'],
        ['http://127.0.0.1:1934', 'viking://kb/b'],
      ]);
      assert.equal(result.view.mode, 'multi');
      assert.equal(result.view.sources[0]?.kbUri, 'viking://kb/a');
    } finally {
      await stop(started);
    }
  });

  it('H3 PUT 多源不改 index.db（仍 built:false，目录无 index.db）', async () => {
    const started = await startForTest();
    try {
      assert.equal(existsSync(path.join(started.dir, 'index.db')), false);
      await started.service.sources.save({
        mode: 'multi',
        sources: [
          { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
        ],
      });
      assert.equal(existsSync(path.join(started.dir, 'index.db')), false, '保存不得创建索引库');
      const status = await (await fetch(`${started.service.url}/api/index/status`)).json() as {
        built?: boolean;
        documents?: number;
      };
      assert.equal(status.built, false);
      assert.equal(status.documents, 0);
      assert.equal(started.service.sources.view().index.built, false);
    } finally {
      await stop(started);
    }
  });

  it('H4 requiresIndexRebuild:true；同值再来一次 → noop:true 且 false', async () => {
    const started = await startForTest();
    try {
      const payload = {
        mode: 'multi' as const,
        sources: [
          { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project' as const, enabled: true },
        ],
        defaultProject: 'p1',
      };
      const first = await started.service.sources.save(payload);
      assert.equal(first.requiresIndexRebuild, true);
      const second = await started.service.sources.save(payload);
      assert.equal(second.noop, true);
      assert.equal(second.requiresIndexRebuild, false);
      assert.equal(started.scopes.length, 2, 'noop 不得重建 gateway');
    } finally {
      await stop(started);
    }
  });

  it('H5 热应用后 defaultProject 生效（scope.defaultProject）', async () => {
    const started = await startForTest();
    try {
      await started.service.sources.save({
        mode: 'multi',
        sources: [
          { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          { id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: true },
        ],
        defaultProject: 'p2',
      });
      assert.equal(started.scopes[1]?.defaultProject, 'p2');
      // 只改 defaultProject 也会重建 gateway（配置变了），且不需要重建索引。
      const result = await started.service.sources.save({
        mode: 'multi',
        sources: [
          { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          { id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: true },
        ],
        defaultProject: 'p1',
      });
      assert.equal(result.requiresIndexRebuild, false);
      assert.equal(started.scopes[started.scopes.length - 1]?.defaultProject, 'p1');
    } finally {
      await stop(started);
    }
  });
});

describe('热应用：真实 gateway 命中新 sources（端到端）', () => {
  it('PUT 多源后 /api/search 真的查两个新 KB（mock 收到 find，结果带各自 source/project）', async () => {
    const mockA = await startOpenVikingMock({
      docs: [{ uri: 'viking://kb/a/A.md', content: '# A\n\n技能施法主链路 A\n' }],
    });
    const mockB = await startOpenVikingMock({
      docs: [{ uri: 'viking://kb/b/B.md', content: '# B\n\n技能施法主链路 B\n' }],
    });
    const dir = makeTempDir('t4-sources-hot-e2e-');
    const service = await startService({
      config: makeConfig({ openviking: { baseUrl: mockA.url, kbUri: 'viking://kb/a', project: 'p1' } }),
      dataDir: dir,
      port: 0,
      lockFile: null,
      createAnswer: () => undefined,
      createMemoryTools: () => [],
      log: null,
      info: () => undefined,
      error: () => undefined,
    });
    try {
      const first = await (await fetch(`${service.url}/api/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '技能施法主链路' }),
      })).json() as { results?: Array<{ uri: string; source?: string; project?: string }> };
      assert.equal(first.results?.[0]?.source, undefined, '单源（派生 default）不产出 source 字段');
      assert.equal(mockA.hits.some((hit) => hit.startsWith('POST /api/v1/search/find')), true);
      assert.equal(mockB.hits.length, 0, '还没配置的源不得被调用');

      const saved = await service.sources.save({
        mode: 'multi',
        sources: [
          { id: 'sa', baseUrl: mockA.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          // global 源跨项目可见：与 defaultProject=p1 的 project 源一起被 fanout 命中。
          { id: 'sb', baseUrl: mockB.url, kbUri: 'viking://kb/b', project: 'p2', scope: 'global', enabled: true },
        ],
        defaultProject: 'p1',
      });
      assert.equal(saved.requiresIndexRebuild, true);

      const response = await (await fetch(`${service.url}/api/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '技能施法主链路' }),
      })).json() as { results?: Array<{ uri: string; source?: string; project?: string }>; degraded?: boolean };
      assert.equal(response.degraded, false);
      const sources = new Set((response.results ?? []).map((hit) => hit.source));
      assert.deepEqual([...sources].sort(), ['sa', 'sb'], `结果应来自两个新源：${JSON.stringify(response.results)}`);
      assert.equal(mockB.hits.some((hit) => hit.startsWith('POST /api/v1/search/find')), true, '新源必须真的被调用');
      const projects = new Set((response.results ?? []).map((hit) => hit.project));
      assert.deepEqual([...projects].sort(), ['p1', 'p2']);
      // 热应用不改索引库。
      assert.equal(existsSync(path.join(dir, 'index.db')), false);
    } finally {
      await service.close();
      cleanupTempDir(dir);
      await mockA.close();
      await mockB.close();
    }
  });
});

describe('热应用：重建后索引状态可见', () => {
  it('H7 重建新建 index.db 后 /api/index/status 立即 built:true（快照失效键含 store 身份）', async () => {
    const mock = await startOpenVikingMock({
      docs: [{ uri: 'viking://kb/a/A.md', content: '# A\n\n技能施法主链路\n' }],
    });
    const dir = makeTempDir('t4-sources-hot-status-');
    const service = await startService({
      config: makeConfig({ openviking: { baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1' } }),
      dataDir: dir,
      port: 0,
      lockFile: null,
      createAnswer: () => undefined,
      createMemoryTools: () => [],
      log: null,
      info: () => undefined,
      error: () => undefined,
    });
    try {
      const before = await (await fetch(`${service.url}/api/index/status`)).json() as {
        built?: boolean;
        documents?: number;
      };
      assert.equal(before.built, false);
      assert.equal(existsSync(path.join(dir, 'index.db')), false);

      const result = await service.sources.rebuild();
      assert.equal(result.ok, true);
      assert.equal(result.created, true);

      const after = await (await fetch(`${service.url}/api/index/status`)).json() as {
        built?: boolean;
        documents?: number;
        sections?: number;
      };
      assert.equal(after.built, true, '重建后 /api/index/status 必须立刻看到新库');
      assert.equal(after.documents, 1);
      assert.equal(after.sections, 1);
    } finally {
      await service.close();
      cleanupTempDir(dir);
      await mock.close();
    }
  });
});

describe('热应用：失败回滚', () => {
  it('H6 保存失败（非法 sources）→ 旧 scope 不变、文件未改、EINVALID 可读', async () => {
    const started = await startForTest();
    try {
      // 先落一份合法配置作为对照。
      await started.service.sources.save({
        mode: 'multi',
        sources: [
          { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
        ],
        defaultProject: 'p1',
      });
      const before = readFileSync(path.join(started.dir, 'config.json'), 'utf8');
      const scopeCount = started.scopes.length;

      let caught: unknown;
      try {
        await started.service.sources.save({
          mode: 'multi',
          sources: [
            { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
            { id: 'sa', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: true },
          ],
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof SettingsError, `应抛 SettingsError：${String(caught)}`);
      assert.equal((caught as SettingsError).code, 'EINVALID');
      assert.ok((caught as SettingsError).fields.some((field) => field.path === 'sources[1].id'));
      assert.equal(readFileSync(path.join(started.dir, 'config.json'), 'utf8'), before, 'config.json 必须字节不变');
      assert.equal(started.scopes.length, scopeCount, '失败不得重建 gateway');
      assert.deepEqual(started.service.sources.view().sources.map((entry) => entry.id), ['sa']);
      // 服务仍然健康。
      assert.equal((await fetch(`${started.service.url}/health`)).status, 200);
    } finally {
      await stop(started);
    }
  });

  it('构建失败 → EBUILD，磁盘与旧 scope 都不变', async () => {
    const scopes: GatewayScope[] = [];
    const dir = makeTempDir('t4-sources-hot-boom-');
    let failNext = false;
    const service = await startService({
      config: makeConfig(),
      dataDir: dir,
      port: 0,
      lockFile: null,
      createGateway: (input) => {
        if (failNext && input.config.sources !== undefined && input.config.sources.length > 0) {
          throw new Error('gateway boom');
        }
        scopes.push(input.scope);
        const gateway: FakeGateway = {
          calls: 0,
          async search(query: string): Promise<SearchResponse> {
            return { query, results: [], latencyMs: 1, degraded: false };
          },
        };
        return gateway;
      },
      createAnswer: () => undefined,
      createMemoryTools: () => [],
      log: null,
      info: () => undefined,
      error: () => undefined,
    });
    try {
      const before = existsSync(path.join(dir, 'config.json')) ? readFileSync(path.join(dir, 'config.json'), 'utf8') : '';
      failNext = true;
      let caught: unknown;
      try {
        await service.sources.save({
          mode: 'multi',
          sources: [
            { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          ],
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof SettingsError, `应抛 SettingsError：${String(caught)}`);
      assert.equal((caught as SettingsError).code, 'EBUILD');
      const after = existsSync(path.join(dir, 'config.json')) ? readFileSync(path.join(dir, 'config.json'), 'utf8') : '';
      assert.equal(after, before, '构建失败不得落盘');
      assert.equal(scopes.length, 1, '只有启动那次装配');
      assert.equal(service.sources.view().mode, 'single', '旧配置仍是单源');
    } finally {
      await service.close();
      cleanupTempDir(dir);
    }
  });
});
