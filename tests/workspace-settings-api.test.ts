/**
 * T1 · `/api/settings/workspaces` 真实 HTTP 契约（plan.md §2.6 / 测试清单 T1）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { digestOf } from '../src/settings/config-store.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpConsoleDeps, HttpServerOptions } from '../src/server/index.js';
import type { AppConfig, GatewayRunner, SearchResponse } from '../src/types.js';
import { createWorkspacesSettings, type WorkspacesSettings } from '../src/workspace/settings.js';
import { WorkspacesStore } from '../src/workspace/store.js';
import { nodeFileOps } from '../src/settings/config-store.js';
import type { FileOps } from '../src/settings/types.js';
import { startService } from '../src/service/index.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const gateway: GatewayRunner = {
  async search(query): Promise<SearchResponse> {
    return { query, results: [], latencyMs: 1, degraded: false };
  },
};

function configWithSources(ids: readonly string[]): AppConfig {
  const base = defaultConfig();
  return {
    ...base,
    sources: ids.map((id) => ({
      id,
      baseUrl: `http://127.0.0.1:1/${id}`,
      kbUri: `viking://kb/${id}`,
      project: 'p',
      scope: 'project' as const,
      enabled: true,
    })),
  };
}

interface Started {
  server: http.Server;
  url: string;
  dir: string;
  file: string;
}

async function start(options: {
  console?: boolean;
  withWorkspaces?: boolean;
  config?: AppConfig;
  dir?: string;
  workspaces?: WorkspacesSettings;
} = {}): Promise<Started> {
  const dir = options.dir ?? makeTempDir('ws-api-');
  const config = options.config ?? configWithSources(['mlbb', 'global']);
  const file = path.join(dir, 'workspaces.json');
  const workspacesFacade = options.workspaces ?? createWorkspacesSettings({
    settings: { config: () => config },
    file,
    platform: process.platform,
  });
  const logs = {
    logs: () => ({ lines: [], total: 0, truncated: false, maxEntries: 500, maxBytes: 256 * 1024 }),
    fileLog: () => ({ file: 'service.log', exists: false, lines: [], truncated: false }),
    exportConfig: () => ({ name: 'config.json', text: '{"version":1}\n' }),
    backups: () => [],
    backupFile: () => ({ name: 'none', bytes: Buffer.from('') }),
  };
  const consoleDeps = {
    settings: {
      snapshot: () => ({ digest: '0123456789abcdef', invalid: [], exists: true, raw: {} }),
      listBackups: () => [],
    },
    llm: {} as HttpConsoleDeps['llm'],
    sources: {} as HttpConsoleDeps['sources'],
    ...(options.withWorkspaces === false ? {} : { workspaces: workspacesFacade }),
    dataDir: dir,
    startedAt: 1,
    logs,
    log: () => undefined,
  } as unknown as HttpConsoleDeps;
  const serverOptions: HttpServerOptions = {
    gateway,
    config,
    log: null,
    ...(options.console === false ? {} : { console: consoleDeps }),
  };
  const server = createHttpServer(serverOptions);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, url, dir, file };
}

async function stop(started: Started): Promise<void> {
  await new Promise<void>((resolve) => started.server.close(() => resolve()));
  cleanupTempDir(started.dir);
}

const CSRF = { 'content-type': 'application/json', 'x-synaptex-request': '1' };

async function getJson(url: string, method = 'GET'): Promise<{ status: number; body: any; headers: Headers }> {
  const response = await fetch(url, { method });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text), headers: response.headers };
}

async function putJson(url: string, body: unknown, headers: Record<string, string> = CSRF): Promise<{ status: number; body: any }> {
  const response = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}

describe('T1 /api/settings/workspaces：读取/写入', () => {
  it('GET/HEAD 200 视图形状；GET/HEAD 不落盘（目录无 workspaces.json）', async () => {
    const started = await start();
    try {
      for (const method of ['GET', 'HEAD']) {
        const response = await fetch(`${started.url}/api/settings/workspaces`, { method });
        assert.equal(response.status, 200);
        if (method === 'GET') {
          const body = await response.json() as { version: number; workspaces: unknown[]; digest: string };
          assert.deepEqual(body, { version: 1, workspaces: [], digest: digestOf('') });
        } else {
          assert.equal(await response.text(), '');
        }
      }
      assert.equal(existsSync(started.file), false, 'GET/HEAD 不得写盘');
      assert.deepEqual(readdirSync(started.dir), []);
    } finally {
      await stop(started);
    }
  });

  it('PUT 成功 → 200 最新视图；磁盘内容与 GET 回读一致；不写 config.json', async () => {
    const started = await start();
    try {
      const workspacePath = path.join(started.dir, 'repo');
      const put = await putJson(`${started.url}/api/settings/workspaces`, {
        workspaces: [{ path: `${workspacePath}${path.sep}`, group: 'mlbb' }],
        expectedDigest: digestOf(''),
      });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      const diskText = readFileSync(started.file, 'utf8');
      assert.deepEqual(put.body, {
        version: 1,
        workspaces: [{ path: path.resolve(workspacePath), group: 'mlbb' }],
        digest: digestOf(diskText),
      });
      assert.equal(diskText, `${JSON.stringify({
        version: 1,
        workspaces: [{ path: path.resolve(workspacePath), group: 'mlbb' }],
      }, null, 2)}\n`);
      const get = await getJson(`${started.url}/api/settings/workspaces`);
      assert.deepEqual(get.body, put.body);
      assert.equal(existsSync(path.join(started.dir, 'config.json')), false, '不得写 config.json');
    } finally {
      await stop(started);
    }
  });

  it('PUT 400：缺/非法 digest、缺 workspaces、未知顶层键、条目字段错、未知/重复 group/path', async () => {
    const started = await start();
    try {
      const workspacePath = path.resolve(started.dir, 'repo');
      const cases: Array<{ body: unknown; expectedPath: string }> = [
        { body: { workspaces: [] }, expectedPath: 'expectedDigest' },
        { body: { workspaces: [], expectedDigest: 'XYZ' }, expectedPath: 'expectedDigest' },
        { body: { expectedDigest: digestOf('') }, expectedPath: 'workspaces' },
        { body: { workspaces: [], expectedDigest: digestOf(''), nope: 1 }, expectedPath: 'nope' },
        { body: { workspaces: 'x', expectedDigest: digestOf('') }, expectedPath: 'workspaces' },
        { body: { workspaces: [{ path: workspacePath }], expectedDigest: digestOf('') }, expectedPath: 'workspaces[0].group' },
        { body: { workspaces: [{ path: 'relative', group: 'mlbb' }], expectedDigest: digestOf('') }, expectedPath: 'workspaces[0].path' },
        { body: { workspaces: [{ path: '', group: 'mlbb' }], expectedDigest: digestOf('') }, expectedPath: 'workspaces[0].path' },
        { body: { workspaces: [{ path: workspacePath, group: 'nope' }], expectedDigest: digestOf('') }, expectedPath: 'workspaces[0].group' },
        { body: { workspaces: [{ path: workspacePath, group: 'mlbb' }, { path: `${workspacePath}${path.sep}`, group: 'mlbb' }], expectedDigest: digestOf('') }, expectedPath: 'workspaces[1].path' },
        { body: { workspaces: [{ path: workspacePath, group: 'mlbb', extra: 1 }], expectedDigest: digestOf('') }, expectedPath: 'workspaces[0].extra' },
      ];
      for (const item of cases) {
        const response = await putJson(`${started.url}/api/settings/workspaces`, item.body);
        assert.equal(response.status, 400, `${JSON.stringify(item.body)} → ${JSON.stringify(response.body)}`);
        assert.equal(response.body.error?.code, 'EINVALID');
        assert.ok(
          (response.body.error?.fields ?? []).some((field: { path?: string }) => field.path === item.expectedPath),
          `缺少字段 ${item.expectedPath}：${JSON.stringify(response.body.error?.fields)}`,
        );
      }
      assert.equal(existsSync(started.file), false, '400 不得写盘');
    } finally {
      await stop(started);
    }
  });

  it('PUT 409：错误 digest → ECONFLICT，文件不变', async () => {
    const started = await start();
    try {
      const first = await putJson(`${started.url}/api/settings/workspaces`, {
        workspaces: [{ path: path.resolve(started.dir, 'a'), group: 'mlbb' }],
        expectedDigest: digestOf(''),
      });
      assert.equal(first.status, 200);
      const before = readFileSync(started.file, 'utf8');
      const conflict = await putJson(`${started.url}/api/settings/workspaces`, {
        workspaces: [{ path: path.resolve(started.dir, 'b'), group: 'mlbb' }],
        expectedDigest: digestOf('stale'),
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error?.code, 'ECONFLICT');
      assert.equal(readFileSync(started.file, 'utf8'), before);
    } finally {
      await stop(started);
    }
  });

  it('PUT 403：缺 CSRF 头 / 非 JSON / 跨源 Origin → EFORBIDDEN 且不读 body', async () => {
    const started = await start();
    try {
      const payload = JSON.stringify({
        workspaces: [{ path: path.resolve(started.dir, 'a'), group: 'mlbb' }],
        expectedDigest: digestOf(''),
      });
      const cases: Array<Record<string, string>> = [
        { 'content-type': 'application/json' },
        { 'x-synaptex-request': '1' },
      ];
      for (const headers of cases) {
        const response = await fetch(`${started.url}/api/settings/workspaces`, {
          method: 'PUT',
          headers,
          body: payload,
        });
        assert.equal(response.status, 403, JSON.stringify(headers));
        const body = await response.json() as { error?: { code?: string } };
        assert.equal(body.error?.code, 'EFORBIDDEN');
      }
      const origin = await fetch(`${started.url}/api/settings/workspaces`, {
        method: 'PUT',
        headers: { ...CSRF, origin: 'http://evil.example' },
        body: payload,
      });
      assert.equal(origin.status, 403);

      assert.equal(existsSync(started.file), false);
    } finally {
      await stop(started);
    }
  });

  it('PUT 503：无 console / console 无 workspaces；405：POST/DELETE', async () => {
    const noConsole = await start({ console: false });
    try {
      const get = await fetch(`${noConsole.url}/api/settings/workspaces`);
      assert.equal(get.status, 503);
      assert.equal(((await get.json()) as { error?: { code?: string } }).error?.code, 'EUNAVAILABLE');
      const put = await putJson(`${noConsole.url}/api/settings/workspaces`, { workspaces: [], expectedDigest: digestOf('') });
      assert.equal(put.status, 503);
    } finally {
      await stop(noConsole);
    }

    const noFacade = await start({ withWorkspaces: false });
    try {
      const get = await fetch(`${noFacade.url}/api/settings/workspaces`);
      assert.equal(get.status, 503);
      const put = await putJson(`${noFacade.url}/api/settings/workspaces`, { workspaces: [], expectedDigest: digestOf('') });
      assert.equal(put.status, 503);
    } finally {
      await stop(noFacade);
    }

    const normal = await start();
    try {
      for (const method of ['POST', 'DELETE', 'PATCH']) {
        const response = await fetch(`${normal.url}/api/settings/workspaces`, { method });
        assert.equal(response.status, 405, method);
        assert.equal(response.headers.get('allow'), 'GET, PUT');
        assert.equal(((await response.json()) as { error?: { code?: string } }).error?.code, 'EMETHOD');
      }
    } finally {
      await stop(normal);
    }
  });

  it('配置导出/备份不含 workspaces；config.json 未变', async () => {
    const dir = makeTempDir('ws-api-export-');
    const started = await start({ dir });
    try {
      const put = await putJson(`${started.url}/api/settings/workspaces`, {
        workspaces: [{ path: path.resolve(dir, 'repo'), group: 'mlbb' }],
        expectedDigest: digestOf(''),
      });
      assert.equal(put.status, 200);
      const exportResp = await fetch(`${started.url}/api/settings/export?what=config`);
      assert.equal(exportResp.status, 200);
      const exportText = await exportResp.text();
      assert.equal(exportText.includes('workspaces'), false, '导出不得包含工作区映射');
      const backups = await getJson(`${started.url}/api/settings/backups`);
      assert.equal(backups.status, 200);
      assert.deepEqual(backups.body, []);
      assert.equal(existsSync(path.join(dir, 'config.json')), false);
      assert.deepEqual(readdirSync(dir), ['workspaces.json']);
      // 自测：工作区映射文件确非 config.json。
      const store = new WorkspacesStore({ file: path.join(dir, 'workspaces.json') });
      assert.equal(store.view().workspaces.length, 1);
    } finally {
      await stop(started);
    }
  });

  it('R6：workspaces.json 不可读（非 ENOENT）→ 真实装配下 GET/HEAD/PUT 503 EUNAVAILABLE', async () => {
    const dir = makeTempDir('ws-api-unreadable-');
    const file = path.join(dir, 'workspaces.json');
    writeFileSync(file, `${JSON.stringify({ version: 1, workspaces: [] }, null, 2)}\n`, 'utf8');
    const failingFs: FileOps = {
      ...nodeFileOps,
      readText: (target) => {
        if (path.basename(target) === 'workspaces.json') {
          const error = new Error('EACCES: permission denied');
          (error as NodeJS.ErrnoException).code = 'EACCES';
          throw error;
        }
        return nodeFileOps.readText(target);
      },
    };
    let service: Awaited<ReturnType<typeof startService>> | undefined;
    try {
      service = await startService({
        config: configWithSources(['mlbb', 'global']),
        dataDir: dir,
        port: 0,
        lockFile: null,
        workspaceRuntime: { fs: failingFs },
        createGateway: () => gateway,
        createAnswer: () => undefined,
        createMemoryTools: () => [],
        log: null,
        info: () => undefined,
        error: () => undefined,
      });
      const base = `${service.url}/api/settings/workspaces`;
      const get = await fetch(base);
      assert.equal(get.status, 503, await get.clone().text());
      const getBody = await get.json() as { error?: { code?: string; message?: string } };
      assert.equal(getBody.error?.code, 'EUNAVAILABLE');
      assert.match(String(getBody.error?.message), /工作区映射读取失败/);

      const head = await fetch(base, { method: 'HEAD' });
      assert.equal(head.status, 503);

      const put = await fetch(base, {
        method: 'PUT',
        headers: CSRF,
        body: JSON.stringify({ workspaces: [], expectedDigest: digestOf('') }),
      });
      assert.equal(put.status, 503, await put.clone().text());
      assert.equal(((await put.json()) as { error?: { code?: string } }).error?.code, 'EUNAVAILABLE');
    } finally {
      if (service !== undefined) await service.close();
      cleanupTempDir(dir);
    }
  });
});
