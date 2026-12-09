/**
 * P4-B：`GET|HEAD /api/settings/export?what=config` 的 HTTP 契约（16 例：A 导出 8 / B 降级 6 / E 零副作用 2）。
 *
 * 口径：假 deps（可控 `settings.snapshot()`）+ **真实** `createDiagnostics`（真实脱敏/序列化）
 * + 真实 `node:http`；E 组用真实临时 `dataDir`（`makeTempDir('p4-export-*')`）断言「导出不写盘」。
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpConsoleDeps } from '../src/server/index.js';
import { createDiagnostics } from '../src/service/diagnostics.js';
import type { DiagnosticsFs } from '../src/service/diagnostics.js';
import { createLogBuffer } from '../src/service/log-buffer.js';
import type { ConfigBackupInfo } from '../src/settings/config-store.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const gateway: GatewayRunner = {
  async search(query: string): Promise<SearchResponse> {
    return { query, results: [], latencyMs: 1, degraded: false };
  },
};

/** 一份「像真配置」的 raw：保留字段 + 必脱敏字段（canary 固定字符串便于断言）。 */
const RAW: Record<string, unknown> = {
  defaultProject: 'p1',
  llm: {
    model: 'm',
    baseUrl: 'https://llm.example/v1',
    apiKeyEnv: 'SYNAPTEX_LLM_KEY',
    apiKey: 'sk-LEAK-EXPORT',
    reasoningEffort: 'off',
  },
  openviking: { baseUrl: 'http://u:p@127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1' },
  memoryTools: [
    {
      name: 'federation',
      url: 'http://u:p@h/x',
      headers: { Authorization: 'Bearer LEAK-TOKEN' },
      env: { TOKEN: 'LEAK-ENV' },
    },
  ],
};

interface SnapshotOverride {
  exists?: boolean;
  invalid?: { path: string; message: string }[];
  /** 显式 `undefined` = 老假 deps（无 raw）。用 `noRaw` 表达，避免与「未覆盖」混淆。 */
  raw?: unknown;
  noRaw?: boolean;
}

interface Harness {
  deps: HttpConsoleDeps | undefined;
  dir: string;
}

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) cleanupTempDir(dir);
});

function makeDeps(options: {
  snapshot?: SnapshotOverride;
  withConsole?: boolean;
  withLogs?: boolean;
  /** P4-C：`settings.listBackups` 的返回值来源；缺省 = 不挂载（两条备份路由 503）。 */
  listBackups?: () => ConfigBackupInfo[];
  /** P4-C：自定义 `DiagnosticsFs`（体积/读失败用例）。 */
  fs?: DiagnosticsFs;
  /** F4：自定义 logs 门面（门面抛错 → 500 用例）。 */
  logs?: HttpConsoleDeps['logs'];
} = {}): Harness {
  const dir = makeTempDir('p4-export-');
  tempDirs.push(dir);
  const override = options.snapshot ?? {};
  const snapshot: Record<string, unknown> = {
    digest: 'digest-1',
    invalid: override.invalid ?? [],
    exists: override.exists ?? true,
  };
  if (override.noRaw !== true) snapshot.raw = override.raw === undefined ? RAW : override.raw;
  const deps: HttpConsoleDeps = {
    settings: {
      snapshot: () => snapshot as never,
      ...(options.listBackups === undefined ? {} : { listBackups: options.listBackups }),
    },
    llm: {
      view: () => ({ model: 'm', baseUrl: 'https://llm.example/v1' }),
      save: async () => ({ applied: true }),
      test: async () => ({ ok: true }),
    } as unknown as HttpConsoleDeps['llm'],
    sources: {
      view: () => ({ mode: 'single', sources: [], warnings: [] }),
      save: async () => ({ applied: true }),
      test: async () => ({ ok: true }),
      rebuild: async () => ({ ok: true }),
    } as unknown as HttpConsoleDeps['sources'],
    dataDir: dir,
    startedAt: Date.now(),
    ...(options.withLogs === false
      ? {}
      : {
        logs: options.logs ?? createDiagnostics({
          dataDir: dir,
          buffer: createLogBuffer(),
          ...(options.fs === undefined ? {} : { fs: options.fs }),
        }),
      }),
  };
  return { deps: options.withConsole === false ? undefined : deps, dir };
}

interface JsonResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  /** 原始响应字节（`body` 是 utf8 解码；字节保真用例必须看 `raw`）。 */
  raw: Buffer;
}

function send(
  port: number,
  options: { method: string; path: string },
): Promise<JsonResponse> {
  return new Promise<JsonResponse>((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: options.path, method: options.method },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: raw.toString('utf8'),
            raw,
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

describe('P4-B /api/settings/export A：导出契约', () => {
  it('A1 GET ?what=config → 200 + attachment/nosniff/no-store/content-type', async () => {
    const port = await startServer(makeDeps().deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(res.status, 200, res.body);
    assert.match(String(res.headers['content-type']), /^application\/json; charset=utf-8/);
    assert.equal(res.headers['content-disposition'], 'attachment; filename="config.json"');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['content-length'], String(Buffer.byteLength(res.body, 'utf8')));
  });

  it('A2 响应体是 JSON 且键集与输入 raw 一致（不是信封）', async () => {
    const port = await startServer(makeDeps().deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    const parsed = JSON.parse(res.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), Object.keys(RAW).sort(), '不得包 {data:…} 信封');
    assert.deepEqual(Object.keys(parsed.llm as object).sort(), Object.keys(RAW.llm as object).sort());
    assert.equal((parsed as any).defaultProject, 'p1');
  });

  it('A3 四类 canary 全部不出现（sk- / Bearer / userinfo）', async () => {
    const port = await startServer(makeDeps().deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    for (const canary of ['sk-LEAK-EXPORT', 'LEAK-TOKEN', 'LEAK-ENV', 'u:p@']) {
      assert.equal(res.body.includes(canary), false, `${canary} 不得出现在导出里`);
    }
    assert.equal(res.body.includes('"***"'), true, '敏感字段被替换为 ***');
  });

  it('A4 llm.apiKeyEnv 保留（不是敏感键）', async () => {
    const port = await startServer(makeDeps().deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal((JSON.parse(res.body) as any).llm.apiKeyEnv, 'SYNAPTEX_LLM_KEY');
  });

  it('A5 序列化口径：2 空格缩进 + 尾 \\n（与 serializeConfig 一致）', async () => {
    const port = await startServer(makeDeps().deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(res.body.endsWith('\n'), true, '尾字节必须是换行');
    assert.equal(res.body.includes('\n  "defaultProject"'), true, '2 空格缩进');
  });

  it('A6 what 缺省与 ?what=config 逐字相等', async () => {
    const port = await startServer(makeDeps().deps);
    const plain = await send(port, { method: 'GET', path: '/api/settings/export' });
    const explicit = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(plain.status, 200);
    assert.equal(plain.body, explicit.body);
    assert.equal(plain.headers['content-disposition'], explicit.headers['content-disposition']);
  });

  it('A7 非法 what（secrets/ovcli/空串）→ 400 EINVALID + fields[path=what]', async () => {
    const port = await startServer(makeDeps().deps);
    for (const what of ['secrets', 'ovcli', '']) {
      const res = await send(port, { method: 'GET', path: `/api/settings/export?what=${what}` });
      assert.equal(res.status, 400, `what=${what} → ${res.status} ${res.body}`);
      const body = JSON.parse(res.body) as { error: { code: string; fields: { path: string }[] } };
      assert.equal(body.error.code, 'EINVALID');
      assert.equal(body.error.fields[0]?.path, 'what');
    }
  });

  it('A8 HEAD → 200 + 空 body + content-length 与 GET 相等', async () => {
    const port = await startServer(makeDeps().deps);
    const get = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    const head = await send(port, { method: 'HEAD', path: '/api/settings/export?what=config' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], get.headers['content-length']);
    assert.equal(head.headers['content-disposition'], get.headers['content-disposition']);
  });
});

describe('P4-B /api/settings/export B：降级', () => {
  it('B1 老假 deps（snapshot 无 raw）→ 503 EUNAVAILABLE', async () => {
    const port = await startServer(makeDeps({ snapshot: { noRaw: true } }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(res.status, 503, res.body);
    assert.equal((JSON.parse(res.body) as any).error.code, 'EUNAVAILABLE');
  });

  it('B2 config.json 不存在（exists:false）→ 503 + 固定文案', async () => {
    const port = await startServer(makeDeps({ snapshot: { exists: false } }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(res.status, 503, res.body);
    const body = JSON.parse(res.body) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'EUNAVAILABLE');
    assert.match(body.error.message, /配置文件不存在/);
  });

  it('B3 JSON 语法错（invalid.path===""）→ 503（不导出 {} 冒充配置）', async () => {
    const port = await startServer(makeDeps({
      snapshot: { invalid: [{ path: '', message: 'Unexpected token } in JSON' }] },
    }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(res.status, 503, res.body);
    assert.match((JSON.parse(res.body) as any).error.message, /不是合法 JSON/);
  });

  it('B4 字段级 invalid（真实 path）不阻断：仍 200 导出', async () => {
    const port = await startServer(makeDeps({
      snapshot: { invalid: [{ path: 'llm.baseUrl', message: '不是合法 URL' }] },
    }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(res.status, 200, res.body);
    assert.equal(res.body.endsWith('\n'), true);
  });

  it('B5 console 未装配 → 503 EUNAVAILABLE', async () => {
    const port = await startServer(makeDeps({ withConsole: false }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(res.status, 503, res.body);
    assert.equal((JSON.parse(res.body) as any).error.code, 'EUNAVAILABLE');
  });

  it('B6 console 有但 logs（诊断门面）缺省 → 503 EUNAVAILABLE', async () => {
    const port = await startServer(makeDeps({ withLogs: false }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(res.status, 503, res.body);
    assert.equal((JSON.parse(res.body) as any).error.code, 'EUNAVAILABLE');
  });
});

describe('P4-B /api/settings/export E：零副作用', () => {
  it('E1 请求前后 dataDir 文件集合不变（不写盘、不建目录）', async () => {
    const harness = makeDeps();
    writeFileSync(path.join(harness.dir, 'config.json'), JSON.stringify(RAW, null, 2), 'utf8');
    const port = await startServer(harness.deps);
    const before = readdirSync(harness.dir).sort();
    for (const what of ['config', '']) {
      await send(port, { method: 'GET', path: `/api/settings/export?what=${what}` });
    }
    await send(port, { method: 'HEAD', path: '/api/settings/export' });
    assert.deepEqual(readdirSync(harness.dir).sort(), before, 'dataDir 文件集合必须不变');
  });

  it('E2 导出不改 config.json 的 mtime / 内容（只读）', async () => {
    const harness = makeDeps();
    const configPath = path.join(harness.dir, 'config.json');
    writeFileSync(configPath, JSON.stringify(RAW, null, 2), 'utf8');
    const mtimeBefore = statSync(configPath).mtimeMs;
    const textBefore = readFileSync(configPath, 'utf8');
    const port = await startServer(harness.deps);
    await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(statSync(configPath).mtimeMs, mtimeBefore, 'mtime 不得变化');
    assert.equal(readFileSync(configPath, 'utf8'), textBefore, '内容不得变化');
  });
});

describe('P4-B /api/settings/export A（F3/F4 补测）：重复 what / 体积 / 方法 / 500 / 非 ASCII', () => {
  it('A9 F3 重复 what（两种顺序）→ 400 + fields[path=what]', async () => {
    const port = await startServer(makeDeps().deps);
    for (const query of ['what=config&what=secrets', 'what=secrets&what=config']) {
      const res = await send(port, { method: 'GET', path: `/api/settings/export?${query}` });
      assert.equal(res.status, 400, `${query} → ${res.status} ${res.body}`);
      const body = JSON.parse(res.body) as { error: { code: string; fields: { path: string }[] } };
      assert.equal(body.error.code, 'EINVALID');
      assert.equal(body.error.fields[0]?.path, 'what');
    }
    // 单值 config 仍 200（不回归 A6/A7）
    const ok = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(ok.status, 200);
  });

  it('A10 F4 导出文本 >1MiB → 400 EINVALID（HTTP 层）', async () => {
    const port = await startServer(makeDeps({
      snapshot: { raw: { blob: 'x'.repeat(1024 * 1024) } },
    }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(res.status, 400, res.body);
    const body = JSON.parse(res.body) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'EINVALID');
    assert.match(body.error.message, /过大/);
  });

  it('A11 F4 POST/PUT → 405 + allow: GET（不改既有写守卫语义）', async () => {
    const port = await startServer(makeDeps().deps);
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await send(port, { method, path: '/api/settings/export?what=config' });
      assert.equal(res.status, 405, `${method} → ${res.status}`);
      assert.equal(res.headers.allow, 'GET');
      assert.equal((JSON.parse(res.body) as any).error.code, 'EMETHOD');
    }
  });

  it('A12 F4 门面抛普通 Error → 500 EINTERNAL 固定文案（不回显 message）', async () => {
    const port = await startServer(makeDeps({
      logs: {
        logs: () => { throw new Error('unused'); },
        fileLog: () => { throw new Error('unused'); },
        exportConfig: () => { throw new Error('boom-range-error'); },
        backups: () => [],
        backupFile: () => { throw new Error('unused'); },
      },
    }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(res.status, 500, res.body);
    const body = JSON.parse(res.body) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'EINTERNAL');
    assert.equal(body.error.message, 'internal server error');
    assert.equal(res.body.includes('boom-range-error'), false);
  });

  it('A13 F4 非 ASCII 正文：content-length 按 UTF-8 字节且 body 完整', async () => {
    const port = await startServer(makeDeps({
      snapshot: { raw: { note: '中文与 emoji 😀 混排', cn: '备份' } },
    }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/export?what=config' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-length'], String(Buffer.byteLength(res.body, 'utf8')));
    assert.ok(Buffer.byteLength(res.body, 'utf8') > res.body.length, '必须含多字节字符');
    assert.equal((JSON.parse(res.body) as any).note, '中文与 emoji 😀 混排');
    assert.equal((JSON.parse(res.body) as any).cn, '备份');
  });
});

describe('P4-C /api/settings/backups C：列表契约', () => {
  function info(name: string, size: number, mtimeMs: number): ConfigBackupInfo {
    return { path: path.join('x', name), name, size, mtimeMs };
  }

  it('C1 空列表 → 200 + 裸数组 []', async () => {
    const port = await startServer(makeDeps({ listBackups: () => [] }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/backups' });
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(JSON.parse(res.body), []);
    assert.match(String(res.headers['content-type']), /^application\/json/);
    assert.equal(res.headers['cache-control'], 'no-store');
  });

  it('C2 3 条乱序 → 倒序数组 + 每项精确 3 键（无 path/内容）', async () => {
    const port = await startServer(makeDeps({
      listBackups: () => [
        info('config.json.bak-20261209100000', 10, 1),
        info('config.json.bak-20261209120000', 20, 2),
        info('config.json.bak-20261209110000', 30, 3),
      ],
    }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/backups' });
    const body = JSON.parse(res.body) as Record<string, unknown>[];
    assert.equal(Array.isArray(body), true, '必须是裸数组');
    assert.deepEqual(body.map((item) => item.name), [
      'config.json.bak-20261209120000',
      'config.json.bak-20261209110000',
      'config.json.bak-20261209100000',
    ]);
    for (const item of body) {
      assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'name', 'size'], '不得含 path');
    }
    assert.equal(body[0]?.createdAt, '2026-12-09T12:00:00.000Z');
  });

  it('C3 同刻（同秒 -2/-3）→ 按 name 降序', async () => {
    const port = await startServer(makeDeps({
      listBackups: () => [
        info('config.json.bak-20261209120000', 1, 5),
        info('config.json.bak-20261209120000-2', 2, 4),
        info('config.json.bak-20261209120000-3', 3, 3),
      ],
    }).deps);
    const body = JSON.parse((await send(port, { method: 'GET', path: '/api/settings/backups' })).body) as any[];
    assert.deepEqual(body.map((item) => item.name), [
      'config.json.bak-20261209120000-3',
      'config.json.bak-20261209120000-2',
      'config.json.bak-20261209120000',
    ]);
    for (const item of body) assert.equal(item.createdAt, '2026-12-09T12:00:00.000Z');
  });

  it('C4 >200 条 → 只回最新 200 条', async () => {
    const list = Array.from({ length: 250 }, (_, index) => {
      const stamp = `20261209${String(index).padStart(6, '0')}`;
      return info(`config.json.bak-${stamp}`, index, index);
    });
    const port = await startServer(makeDeps({ listBackups: () => list }).deps);
    const body = JSON.parse((await send(port, { method: 'GET', path: '/api/settings/backups' })).body) as any[];
    assert.equal(body.length, 200);
    assert.equal(body[0]?.name, 'config.json.bak-20261209000249', '新的在前');
  });

  it('C5 listBackups 缺省 → 503 EUNAVAILABLE', async () => {
    const port = await startServer(makeDeps().deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/backups' });
    assert.equal(res.status, 503, res.body);
    assert.equal((JSON.parse(res.body) as any).error.code, 'EUNAVAILABLE');
  });

  it('C6 响应不含备份内容（canary 只在磁盘文件里）', async () => {
    const harness = makeDeps({
      listBackups: () => [info('config.json.bak-20261209120000', 16, 1)],
    });
    writeFileSync(path.join(harness.dir, 'config.json.bak-20261209120000'), 'CANARY-BACKUP-CONTENT', 'utf8');
    const port = await startServer(harness.deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/backups' });
    assert.equal(res.status, 200);
    assert.equal(res.body.includes('CANARY-BACKUP-CONTENT'), false, '列表不得回内容');
    assert.equal(res.body.includes(harness.dir), false, '列表不得回绝对路径');
  });
});

describe('P4-C /api/settings/backups/download D：字节保真与守卫', () => {
  function info(name: string, size: number, mtimeMs: number): ConfigBackupInfo {
    return { path: path.join('x', name), name, size, mtimeMs };
  }

  const BAK = 'config.json.bak-20261209120000';

  it('D1 合法下载 → 200 + 头 + body 与磁盘逐字节相等（含非法 UTF-8 字节）', async () => {
    const harness = makeDeps({ listBackups: () => [info(BAK, 0, 1)] });
    // 故意混入非 UTF-8 字节（0xff/0xfe/0x00）：任何 utf8 往返都会被这条断言抓住。
    const content = Buffer.concat([
      Buffer.from('{\n  "defaultProject": "p1",\n  "note": "备份原样字节"\n}\n', 'utf8'),
      Buffer.from([0xff, 0xfe, 0x00, 0x80]),
    ]);
    writeFileSync(path.join(harness.dir, BAK), content);
    const port = await startServer(harness.deps);
    const res = await send(port, { method: 'GET', path: `/api/settings/backups/download?name=${encodeURIComponent(BAK)}` });
    assert.equal(res.status, 200, res.body.slice(0, 200));
    assert.match(String(res.headers['content-type']), /^application\/json; charset=utf-8/);
    assert.equal(res.headers['content-disposition'], `attachment; filename="${BAK}"`);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(Number(res.headers['content-length']), content.byteLength);
    assert.equal(res.raw.byteLength, content.byteLength, '字节数必须等于磁盘');
    assert.equal(res.raw.equals(content), true, '必须与磁盘逐字节相等（不是文本往返）');
  });

  it('D2 name=../../config.json → 400（穿越被名单与 basename 挡住）', async () => {
    const port = await startServer(makeDeps({ listBackups: () => [] }).deps);
    const res = await send(port, { method: 'GET', path: `/api/settings/backups/download?name=${encodeURIComponent('../../config.json')}` });
    assert.equal(res.status, 400, res.body);
    assert.equal((JSON.parse(res.body) as any).error.code, 'EINVALID');
  });

  it('D3 缺 name / 空 name → 400 + fields[path=name]', async () => {
    const port = await startServer(makeDeps({ listBackups: () => [] }).deps);
    for (const query of ['', '?name=', '?name=%20%20']) {
      const res = await send(port, { method: 'GET', path: `/api/settings/backups/download${query}` });
      assert.equal(res.status, 400, `${query} → ${res.status} ${res.body}`);
      const body = JSON.parse(res.body) as { error: { fields: { path: string }[] } };
      assert.equal(body.error.fields[0]?.path, 'name');
    }
  });

  it('D4 name=config.json（非 bak / 不在名单）→ 400', async () => {
    const port = await startServer(makeDeps({ listBackups: () => [info(BAK, 1, 1)] }).deps);
    const res = await send(port, { method: 'GET', path: '/api/settings/backups/download?name=config.json' });
    assert.equal(res.status, 400, res.body);
    assert.equal((JSON.parse(res.body) as any).error.code, 'EINVALID');
  });

  it('D5 名单里有但磁盘已删 → 400（不 500）', async () => {
    const port = await startServer(makeDeps({ listBackups: () => [info(BAK, 10, 1)] }).deps);
    const res = await send(port, { method: 'GET', path: `/api/settings/backups/download?name=${encodeURIComponent(BAK)}` });
    assert.equal(res.status, 400, res.body);
    assert.match((JSON.parse(res.body) as any).error.message, /不可用/);
  });

  it('D6 >1MiB → 400 EINVALID', async () => {
    const big = 1024 * 1024 + 1;
    const fs: DiagnosticsFs = {
      readdir: () => undefined,
      lstat: () => ({ isFile: true, isDirectory: false, isSymbolicLink: false, size: big }),
      realpath: (file) => path.resolve(file),
      openTail: () => undefined,
      readFile: () => Buffer.alloc(0),
      statFile: () => ({ mtimeMs: 1, size: big }),
    };
    const port = await startServer(makeDeps({ fs, listBackups: () => [info(BAK, big, 1)] }).deps);
    const res = await send(port, { method: 'GET', path: `/api/settings/backups/download?name=${encodeURIComponent(BAK)}` });
    assert.equal(res.status, 400, res.body);
    assert.match((JSON.parse(res.body) as any).error.message, /过大/);
  });

  it('D7 读失败（readFile 抛）→ 503 EUNAVAILABLE', async () => {
    const fs: DiagnosticsFs = {
      readdir: () => undefined,
      lstat: () => ({ isFile: true, isDirectory: false, isSymbolicLink: false, size: 10 }),
      realpath: (file) => path.resolve(file),
      openTail: () => undefined,
      readFile: () => {
        throw new Error('EACCES');
      },
      statFile: () => ({ mtimeMs: 1, size: 10 }),
    };
    const port = await startServer(makeDeps({ fs, listBackups: () => [info(BAK, 10, 1)] }).deps);
    const res = await send(port, { method: 'GET', path: `/api/settings/backups/download?name=${encodeURIComponent(BAK)}` });
    assert.equal(res.status, 503, res.body);
    assert.equal((JSON.parse(res.body) as any).error.code, 'EUNAVAILABLE');
  });

  it('D8 HEAD → 200 + 空 body + content-length 与 GET 相等', async () => {
    const harness = makeDeps({ listBackups: () => [info(BAK, 0, 1)] });
    writeFileSync(path.join(harness.dir, BAK), Buffer.from('hello\n', 'utf8'));
    const port = await startServer(harness.deps);
    const pathname = `/api/settings/backups/download?name=${encodeURIComponent(BAK)}`;
    const get = await send(port, { method: 'GET', path: pathname });
    const head = await send(port, { method: 'HEAD', path: pathname });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], get.headers['content-length']);
    assert.equal(head.headers['content-disposition'], get.headers['content-disposition']);
  });

  it('D9 POST/PUT → 405 + allow: GET（两条备份路由）', async () => {
    const port = await startServer(makeDeps({ listBackups: () => [] }).deps);
    for (const pathname of ['/api/settings/backups', `/api/settings/backups/download?name=${encodeURIComponent(BAK)}`]) {
      const res = await send(port, { method: 'POST', path: pathname });
      assert.equal(res.status, 405, `${pathname} → ${res.status}`);
      assert.equal(res.headers.allow, 'GET');
    }
  });

  it('D10 0 字节备份文件 → 400（不返回空 200）', async () => {
    const harness = makeDeps({ listBackups: () => [info(BAK, 0, 1)] });
    writeFileSync(path.join(harness.dir, BAK), Buffer.alloc(0));
    const port = await startServer(harness.deps);
    const res = await send(port, { method: 'GET', path: `/api/settings/backups/download?name=${encodeURIComponent(BAK)}` });
    assert.equal(res.status, 400, res.body);
    assert.match((JSON.parse(res.body) as any).error.message, /不可用/);
  });

  it('D11 非普通文件（目录占位）→ 400', async () => {
    const harness = makeDeps({ listBackups: () => [info(BAK, 1, 1)] });
    mkdirSync(path.join(harness.dir, BAK), { recursive: true });
    const port = await startServer(harness.deps);
    const res = await send(port, { method: 'GET', path: `/api/settings/backups/download?name=${encodeURIComponent(BAK)}` });
    assert.equal(res.status, 400, res.body);
    assert.match((JSON.parse(res.body) as any).error.message, /不可用/);
  });

  it('D12 console / logs / listBackups 缺省 → 503（列表与下载两条路由都覆盖）', async () => {
    const downloadPath = `/api/settings/backups/download?name=${encodeURIComponent(BAK)}`;
    const noConsole = await startServer(makeDeps({ withConsole: false, listBackups: () => [] }).deps);
    assert.equal((await send(noConsole, { method: 'GET', path: '/api/settings/backups' })).status, 503);
    assert.equal((await send(noConsole, { method: 'GET', path: downloadPath })).status, 503, 'download 的 console 缺分支');
    const noLogs = await startServer(makeDeps({ withLogs: false, listBackups: () => [] }).deps);
    assert.equal((await send(noLogs, { method: 'GET', path: '/api/settings/backups' })).status, 503);
    assert.equal((await send(noLogs, { method: 'GET', path: downloadPath })).status, 503, 'download 的 logs 缺分支');
    const noList = await startServer(makeDeps().deps);
    for (const pathname of ['/api/settings/backups', downloadPath]) {
      const res = await send(noList, { method: 'GET', path: pathname });
      assert.equal(res.status, 503, `${pathname} → ${res.status}`);
      assert.equal((JSON.parse(res.body) as any).error.code, 'EUNAVAILABLE');
    }
  });

  it('D13 statFile 抛 → 回退 lstat 体积判定（10B 仍 200，不 500）', async () => {
    const fs: DiagnosticsFs = {
      readdir: () => undefined,
      lstat: () => ({ isFile: true, isDirectory: false, isSymbolicLink: false, size: 10 }),
      realpath: (file) => path.resolve(file),
      openTail: () => undefined,
      readFile: () => Buffer.alloc(10, 0x41),
      statFile: () => {
        throw new Error('stat EACCES');
      },
    };
    const port = await startServer(makeDeps({ fs, listBackups: () => [info(BAK, 10, 1)] }).deps);
    const res = await send(port, { method: 'GET', path: `/api/settings/backups/download?name=${encodeURIComponent(BAK)}` });
    assert.equal(res.status, 200, res.body);
    assert.equal(res.raw.byteLength, 10);
  });

  it('D14 名单 name 含引号/控制符/Unicode → 400（不是 500，header 不被打坏）', async () => {
    for (const name of [
      'config.json.bak-20261209120000"',
      'config.json.bak-2026\n1209120000',
      '备份.json.bak-20261209120000',
      'config.json.bak-20261209120000😀',
    ]) {
      const port = await startServer(makeDeps({ listBackups: () => [info(name, 1, 1)] }).deps);
      const res = await send(port, { method: 'GET', path: `/api/settings/backups/download?name=${encodeURIComponent(name)}` });
      assert.equal(res.status, 400, `${JSON.stringify(name)} → ${res.status} ${res.body}`);
      const body = JSON.parse(res.body) as { error: { code: string; message: string } };
      assert.equal(body.error.code, 'EINVALID');
      // 必须命中**字符闸门**（不是随后 lstat 缺失的兜底「不可用」），否则用例会空转。
      assert.match(body.error.message, /可打印 ASCII/);
      assert.equal(res.headers['content-disposition'], undefined, '拒绝时不得下发畸形 attachment 头');
    }
  });
});

describe('P4-C 列表补充：HEAD、createdAt 回退与 -10 排序', () => {
  function info(name: string, size: number, mtimeMs: number): ConfigBackupInfo {
    return { path: path.join('x', name), name, size, mtimeMs };
  }

  it('C7 HEAD /api/settings/backups → 200 + 空 body + content-length 与 GET 相等', async () => {
    const port = await startServer(makeDeps({
      listBackups: () => [info('config.json.bak-20261209120000', 3, 1)],
    }).deps);
    const get = await send(port, { method: 'GET', path: '/api/settings/backups' });
    const head = await send(port, { method: 'HEAD', path: '/api/settings/backups' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], get.headers['content-length']);
  });

  it('C8 createdAt 非法时间回落 mtime；同秒 `-10` 按 name 降序', async () => {
    const mtime = Date.UTC(2026, 0, 2, 3, 4, 5);
    const port = await startServer(makeDeps({
      listBackups: () => [
        info('config.json.bak-20261231229959', 1, mtime),
        info('config.json.bak-20261209120000-9', 2, 7),
        info('config.json.bak-20261209120000-10', 3, 8),
      ],
    }).deps);
    const body = JSON.parse((await send(port, { method: 'GET', path: '/api/settings/backups' })).body) as any[];
    const byName = new Map(body.map((item) => [item.name, item.createdAt]));
    assert.equal(byName.get('config.json.bak-20261231229959'), new Date(mtime).toISOString());
    assert.deepEqual(body.map((item) => item.name).slice(0, 2), [
      'config.json.bak-20261209120000-9',
      'config.json.bak-20261209120000-10',
    ]);
  });
});
