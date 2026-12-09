/**
 * P4-A：`GET|HEAD /api/logs` 的 HTTP 契约（24 例，假 deps + 真实 `node:http`）。
 *
 * 覆盖：键集/钳位/方法/依赖缺失/文件模式与名字守卫/错误映射与只读/既有路由零回归。
 * `logs` 门面用真实的 `createDiagnostics` + 假 `DiagnosticsFs`（不碰磁盘），
 * 只有 E1 用抛错替身验证 500 映射。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpConsoleDeps } from '../src/server/index.js';
import { createDiagnostics, LOGS_DIR_NAME } from '../src/service/diagnostics.js';
import type { DiagnosticsFs } from '../src/service/diagnostics.js';
import { createLogBuffer } from '../src/service/log-buffer.js';
import type { LogBuffer, LogBufferOptions } from '../src/service/log-buffer.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';

const gateway: GatewayRunner = {
  async search(query: string): Promise<SearchResponse> {
    return { query, results: [], latencyMs: 1, degraded: false };
  },
};

const DATA_DIR = 'C:\\p4\\logs-api';

const BUFFER_KEYS = ['dropped', 'files', 'limit', 'lines', 'source', 'total', 'truncated', 'warnings'];
const LINE_KEYS = ['at', 'level', 'message'];
const FILE_KEYS = ['exists', 'name', 'sizeBytes'];
const FILE_VIEW_KEYS = ['exists', 'limit', 'lines', 'name', 'sizeBytes', 'source', 'truncated', 'warnings'];

/** 固定时钟（每写一条前进 1ms，`at` 稳定可断言）。 */
function clock(): () => Date {
  let current = Date.UTC(2026, 11, 9, 8, 0, 0);
  return () => {
    const value = new Date(current);
    current += 1;
    return value;
  };
}

interface FakeFsSpec {
  files?: { name: string; content?: string; isFile?: boolean; openable?: boolean }[];
  dirExists?: boolean;
  /** `<dataDir>/logs` 是符号链接（F1：不可用）。 */
  dirIsSymlink?: boolean;
}

/** 极窄假 fs（按 basename 匹配，忽略真实路径），并记录调用顺序供只读断言。 */
function fakeFs(spec: FakeFsSpec, calls: string[]): DiagnosticsFs {
  const files = spec.files ?? [];
  return {
    readdir(dir: string): string[] | undefined {
      calls.push('readdir');
      if (spec.dirExists === false) return undefined;
      assert.equal(path.basename(dir), LOGS_DIR_NAME);
      return files.map((file) => file.name);
    },
    lstat(file: string) {
      calls.push('lstat');
      const base = path.basename(file);
      if (spec.dirExists === false) return undefined;
      if (base === LOGS_DIR_NAME) {
        return {
          isFile: false,
          isDirectory: spec.dirIsSymlink !== true,
          isSymbolicLink: spec.dirIsSymlink === true,
          size: 0,
        };
      }
      const found = files.find((item) => item.name === base);
      if (found === undefined) return undefined;
      return {
        isFile: found.isFile ?? true,
        isDirectory: false,
        isSymbolicLink: false,
        size: Buffer.byteLength(found.content ?? '', 'utf8'),
      };
    },
    realpath(file: string): string | undefined {
      calls.push('realpath');
      return path.resolve(file);
    },
    openTail(file: string) {
      calls.push('openTail');
      const base = path.basename(file);
      const found = files.find((item) => item.name === base);
      if (found === undefined || found.openable === false) return undefined;
      const content = Buffer.from(found.content ?? '', 'utf8');
      return {
        size: content.byteLength,
        read(from: number, length: number): Buffer {
          calls.push('read');
          return content.subarray(from, from + length);
        },
        close(): void {
          calls.push('close');
        },
      };
    },
    readFile(file: string): Buffer {
      calls.push('readFile');
      const base = path.basename(file);
      const found = files.find((item) => item.name === base);
      if (found === undefined) throw new Error('ENOENT');
      return Buffer.from(found.content ?? '', 'utf8');
    },
    statFile(file: string): { mtimeMs: number; size: number } {
      calls.push('statFile');
      const base = path.basename(file);
      const found = files.find((item) => item.name === base);
      if (found === undefined) throw new Error('ENOENT');
      return { mtimeMs: 1_700_000_000_000, size: Buffer.byteLength(found.content ?? '', 'utf8') };
    },
  };
}

interface Harness {
  deps: HttpConsoleDeps | undefined;
  buffer: LogBuffer;
  calls: string[];
}

const TRAY_LOG = 'tray line one\ntray line two\n';

function makeHarness(options: {
  withConsole?: boolean;
  withLogs?: boolean;
  logs?: HttpConsoleDeps['logs'];
  fsSpec?: FakeFsSpec;
  bufferOptions?: LogBufferOptions;
  bufferLines?: string[];
} = {}): Harness {
  const calls: string[] = [];
  const buffer = createLogBuffer({ now: clock(), ...(options.bufferOptions ?? {}) });
  for (const line of options.bufferLines ?? ['boot-1', 'boot-2']) buffer.info(line);
  const fs = fakeFs(options.fsSpec ?? { files: [{ name: 'tray.log', content: TRAY_LOG }] }, calls);
  const diagnostics = createDiagnostics({ dataDir: DATA_DIR, buffer, fs });
  const deps: HttpConsoleDeps = {
    settings: { snapshot: () => ({ digest: 'digest-1', invalid: [], exists: true }) },
    llm: {
      view: () => ({
        model: 'marker-llm',
        baseUrl: 'https://llm.example/v1',
        reasoningEffort: 'off',
        keyConfigured: false,
        keySource: 'none',
        availableReasoningEfforts: ['off'],
        availableReasoningEffortsSource: 'catalog',
      }),
      save: async () => ({ applied: true }),
      test: async () => ({ ok: true }),
    } as unknown as HttpConsoleDeps['llm'],
    sources: {
      view: () => ({
        mode: 'single',
        openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1' },
        sources: [],
        defaultProject: 'p1',
        warnings: [],
        index: { built: false, total: { documents: 0, sections: 0 }, bySource: [] },
      }),
      save: async () => ({ applied: true }),
      test: async () => ({ ok: true }),
      rebuild: async () => ({ ok: true }),
    } as unknown as HttpConsoleDeps['sources'],
    rebuildMonitor: {
      status: () => ({ state: 'idle' }),
      history: () => ({ items: [], total: 0, limit: 20, warnings: [], storage: {} }),
    } as unknown as HttpConsoleDeps['rebuildMonitor'],
    dataDir: DATA_DIR,
    startedAt: Date.now(),
    ...(options.withLogs === false ? {} : { logs: options.logs ?? diagnostics }),
  };
  return {
    deps: options.withConsole === false ? undefined : deps,
    buffer,
    calls,
  };
}

interface JsonResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  json(): any;
}

function send(
  port: number,
  options: { method: string; path: string; headers?: Record<string, string> },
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
    req.end();
  });
}

const servers: http.Server[] = [];

async function startServer(deps: HttpConsoleDeps | undefined): Promise<number> {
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
  return (server.address() as AddressInfo).port;
}

after(async () => {
  for (const server of servers) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

describe('P4-A /api/logs A：缓冲契约', () => {
  it('A1 GET /api/logs 200：8 键 + source=buffer + lines/files 精确子键', async () => {
    const port = await startServer(makeHarness().deps);
    const res = await send(port, { method: 'GET', path: '/api/logs' });
    assert.equal(res.status, 200, res.body);
    assert.match(res.headers['content-type'] ?? '', /^application\/json/);
    assert.equal(res.headers['cache-control'], 'no-store');
    const body = res.json() as Record<string, any>;
    assert.deepEqual(Object.keys(body).sort(), BUFFER_KEYS, '缓冲视图键集不得漂移');
    assert.equal(body.source, 'buffer');
    assert.equal(body.lines.length, 2);
    for (const line of body.lines) assert.deepEqual(Object.keys(line).sort(), LINE_KEYS);
    assert.deepEqual(body.lines.map((line: any) => line.level), ['info', 'info']);
    assert.equal(body.files.length, 3, '固定 3 个候选文件');
    assert.deepEqual(body.files.map((file: any) => file.name), ['tray.log', 'service.out.log', 'service.err.log']);
    for (const file of body.files) assert.deepEqual(Object.keys(file).sort(), FILE_KEYS);
    assert.deepEqual(body.warnings, []);
  });

  it('A2 limit=1 → 只回最新 1 条', async () => {
    const port = await startServer(makeHarness({ bufferLines: ['old', 'mid', 'new'] }).deps);
    const body = (await send(port, { method: 'GET', path: '/api/logs?limit=1' })).json() as Record<string, any>;
    assert.equal(body.limit, 1);
    assert.equal(body.total, 3);
    assert.deepEqual(body.lines.map((line: any) => line.message), ['new']);
  });

  it('A3 limit=0 / 999 / abc → limit 恒 200 且都是 200 响应', async () => {
    const port = await startServer(makeHarness().deps);
    for (const raw of ['0', '999', 'abc', '']) {
      const res = await send(port, { method: 'GET', path: `/api/logs?limit=${raw}` });
      assert.equal(res.status, 200, `limit=${raw} 不应 4xx`);
      assert.equal((res.json() as Record<string, any>).limit, 200, `limit=${raw} 应钳到 200`);
    }
  });

  it('A4 total/dropped/truncated 透传（环满被挤）', async () => {
    const port = await startServer(makeHarness({
      bufferOptions: { maxEntries: 2 },
      bufferLines: ['a', 'b', 'c'],
    }).deps);
    const body = (await send(port, { method: 'GET', path: '/api/logs' })).json() as Record<string, any>;
    assert.equal(body.total, 2);
    assert.equal(body.dropped, 1);
    assert.equal(body.truncated, true);
    assert.deepEqual(body.lines.map((line: any) => line.message), ['b', 'c']);
  });

  it('A5 ?source=buffer 与缺省响应逐字相等', async () => {
    const port = await startServer(makeHarness().deps);
    const plain = await send(port, { method: 'GET', path: '/api/logs' });
    const explicit = await send(port, { method: 'GET', path: '/api/logs?source=buffer' });
    assert.equal(explicit.status, 200);
    assert.equal(explicit.body, plain.body, '显式 source=buffer 必须与缺省同形');
  });

  it('A6 未知 query 参数忽略（?x=1 仍 200）', async () => {
    const port = await startServer(makeHarness().deps);
    const res = await send(port, { method: 'GET', path: '/api/logs?x=1&y=2' });
    assert.equal(res.status, 200);
    assert.equal((res.json() as Record<string, any>).source, 'buffer');
  });
});

describe('P4-A /api/logs B：方法与 HEAD', () => {
  it('B1 HEAD → 200 + 空 body + content-length 与 GET 相等', async () => {
    const port = await startServer(makeHarness().deps);
    const get = await send(port, { method: 'GET', path: '/api/logs?limit=2' });
    const head = await send(port, { method: 'HEAD', path: '/api/logs?limit=2' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], get.headers['content-length']);
  });

  it('B2 POST → 405 + allow:GET + EMETHOD', async () => {
    const port = await startServer(makeHarness().deps);
    const res = await send(port, { method: 'POST', path: '/api/logs' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'GET');
    const body = res.json() as Record<string, any>;
    assert.equal(body.error.code, 'EMETHOD');
    assert.match(String(body.error.message), /method not allowed; use GET/);
  });

  it('B3 PUT → 405（文件模式同样只读）', async () => {
    const port = await startServer(makeHarness().deps);
    const res = await send(port, { method: 'PUT', path: '/api/logs?source=file&name=tray.log' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'GET');
  });
});

describe('P4-A /api/logs C：依赖缺失', () => {
  it('C1 console 未装配 → 503 EUNAVAILABLE', async () => {
    const port = await startServer(undefined);
    const res = await send(port, { method: 'GET', path: '/api/logs' });
    assert.equal(res.status, 503);
    assert.equal((res.json() as Record<string, any>).error.code, 'EUNAVAILABLE');
  });

  it('C2 console 有但 logs 缺省 → 503（既有假 deps 走这条，不改测试也编译）', async () => {
    const port = await startServer(makeHarness({ withLogs: false }).deps);
    const res = await send(port, { method: 'GET', path: '/api/logs' });
    assert.equal(res.status, 503);
    assert.equal((res.json() as Record<string, any>).error.code, 'EUNAVAILABLE');
  });
});

describe('P4-A /api/logs D：文件模式', () => {
  it('D1 ?source=file&name=tray.log → 200 + 8 键 + 尾部行', async () => {
    const port = await startServer(makeHarness().deps);
    const res = await send(port, { method: 'GET', path: '/api/logs?source=file&name=tray.log' });
    assert.equal(res.status, 200, res.body);
    const body = res.json() as Record<string, any>;
    assert.deepEqual(Object.keys(body).sort(), FILE_VIEW_KEYS);
    assert.equal(body.source, 'file');
    assert.equal(body.name, 'tray.log');
    assert.equal(body.exists, true);
    assert.deepEqual(body.lines, ['tray line one', 'tray line two']);
    assert.equal(body.truncated, false);
  });

  it('D2 缺 name → 400 EINVALID + fields[0].path=name', async () => {
    const port = await startServer(makeHarness().deps);
    const res = await send(port, { method: 'GET', path: '/api/logs?source=file' });
    assert.equal(res.status, 400, res.body);
    const body = res.json() as Record<string, any>;
    assert.equal(body.error.code, 'EINVALID');
    assert.equal(body.error.fields[0].path, 'name');
  });

  it('D3 name=../../config.json → 400（穿越被白名单挡掉）', async () => {
    const port = await startServer(makeHarness().deps);
    const res = await send(port, {
      method: 'GET',
      path: `/api/logs?source=file&name=${encodeURIComponent('../../config.json')}`,
    });
    assert.equal(res.status, 400, res.body);
    assert.equal((res.json() as Record<string, any>).error.code, 'EINVALID');
  });

  it('D4 name=nope（不在白名单）→ 400', async () => {
    const port = await startServer(makeHarness().deps);
    const res = await send(port, { method: 'GET', path: '/api/logs?source=file&name=nope' });
    assert.equal(res.status, 400, res.body);
    assert.equal((res.json() as Record<string, any>).error.code, 'EINVALID');
  });

  it('D5 ?source=weird → 400 + fields[0].path=source', async () => {
    const port = await startServer(makeHarness().deps);
    const res = await send(port, { method: 'GET', path: '/api/logs?source=weird' });
    assert.equal(res.status, 400, res.body);
    const body = res.json() as Record<string, any>;
    assert.equal(body.error.code, 'EINVALID');
    assert.equal(body.error.fields[0].path, 'source');
  });

  it('D6 文件不存在 → 200 + exists:false（不报错、不创建）', async () => {
    const port = await startServer(makeHarness({ fsSpec: { files: [] } }).deps);
    const res = await send(port, { method: 'GET', path: '/api/logs?source=file&name=tray.log' });
    assert.equal(res.status, 200, res.body);
    const body = res.json() as Record<string, any>;
    assert.equal(body.exists, false);
    assert.deepEqual(body.lines, []);
    assert.deepEqual(body.warnings, []);
  });

  it('D7 文件模式 HEAD → 200 + 空 body + content-length 与 GET 相等', async () => {
    const port = await startServer(makeHarness().deps);
    const pathname = '/api/logs?source=file&name=tray.log';
    const get = await send(port, { method: 'GET', path: pathname });
    const head = await send(port, { method: 'HEAD', path: pathname });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], get.headers['content-length']);
  });

  it('D8 打不开（openTail 失败）→ 200 + exists:true + warning（F3）', async () => {
    const port = await startServer(makeHarness({
      fsSpec: { files: [{ name: 'tray.log', content: 'hello\n', openable: false }] },
    }).deps);
    const res = await send(port, { method: 'GET', path: '/api/logs?source=file&name=tray.log' });
    assert.equal(res.status, 200, res.body);
    const body = res.json() as Record<string, any>;
    assert.equal(body.exists, true, '不再谎报「不存在」');
    assert.equal(body.sizeBytes, 6);
    assert.deepEqual(body.lines, []);
    assert.match(String(body.warnings.join(' | ')), /打开失败/);
  });

  it('D9 logs/ 是符号链接 → 200 + 三文件 exists:false + warning（F1，不读目标目录）', async () => {
    const port = await startServer(makeHarness({ fsSpec: { dirIsSymlink: true } }).deps);
    const bufferRes = await send(port, { method: 'GET', path: '/api/logs' });
    assert.equal(bufferRes.status, 200);
    const bufferBody = bufferRes.json() as Record<string, any>;
    assert.deepEqual(bufferBody.files.map((file: any) => file.exists), [false, false, false]);
    assert.match(String(bufferBody.warnings.join(' | ')), /日志目录不可用/);

    const fileRes = await send(port, { method: 'GET', path: '/api/logs?source=file&name=tray.log' });
    assert.equal(fileRes.status, 200);
    const fileBody = fileRes.json() as Record<string, any>;
    assert.equal(fileBody.exists, false);
    assert.match(String(fileBody.warnings.join(' | ')), /日志目录不可用/);
  });
});

describe('P4-A /api/logs E：错误映射与只读', () => {
  it('E1 门面抛错 → 500 EINTERNAL 固定文案（不回显 message）', async () => {
    const port = await startServer(makeHarness({
      logs: {
        logs: () => {
          throw new Error('boom-secret-detail');
        },
        fileLog: () => {
          throw new Error('boom-secret-detail');
        },
        exportConfig: () => {
          throw new Error('boom-secret-detail');
        },
        backups: () => {
          throw new Error('boom-secret-detail');
        },
        backupFile: () => {
          throw new Error('boom-secret-detail');
        },
      },
    }).deps);
    const res = await send(port, { method: 'GET', path: '/api/logs' });
    assert.equal(res.status, 500, res.body);
    const body = res.json() as Record<string, any>;
    assert.equal(body.error.code, 'EINTERNAL');
    assert.equal(body.error.message, 'internal server error');
    assert.equal(res.body.includes('boom-secret-detail'), false, '不得回显内部 message');
  });

  it('E2 只读：请求只触发读原语（0 次写/建/删）', async () => {
    const harness = makeHarness();
    const port = await startServer(harness.deps);
    await send(port, { method: 'GET', path: '/api/logs' });
    await send(port, { method: 'GET', path: '/api/logs?source=file&name=tray.log' });
    const writeLike = harness.calls.filter((call) =>
      ['write', 'writeFile', 'mkdir', 'unlink', 'rename', 'rm', 'truncate', 'appendFile'].includes(call));
    assert.deepEqual(writeLike, [], `不得出现写原语，实际调用：${harness.calls.join(',')}`);
    for (const call of harness.calls) {
      assert.equal(
        ['readdir', 'lstat', 'realpath', 'openTail', 'read', 'close'].includes(call),
        true,
        `意外调用 ${call}`,
      );
    }
  });
});

describe('P4-A /api/logs F：回归面', () => {
  it('F1 未知路径仍是 router 原 404 形状', async () => {
    const port = await startServer(makeHarness().deps);
    const res = await send(port, { method: 'GET', path: '/nope' });
    assert.equal(res.status, 404);
    assert.deepEqual(res.json(), { error: 'not found', path: '/nope' });
  });

  it('F2 既有控制台/设置路由仍 200（新增分支不抢路径）', async () => {
    const port = await startServer(makeHarness().deps);
    for (const pathname of [
      '/api/settings/llm',
      '/api/settings/sources',
      '/api/index/rebuild/status',
      '/api/settings/overview',
      '/api/sessions',
    ]) {
      const res = await send(port, { method: 'GET', path: pathname });
      assert.equal(res.status, 200, `${pathname} → ${res.status} ${res.body}`);
    }
  });
});
