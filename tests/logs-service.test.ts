/**
 * P4-D：`startService` 真实装配下的日志/导出/备份 e2e（12 例，S1–S12）。
 *
 * 口径：真实监听端口、真实 `index.db`、真实临时 `dataDir`（`makeTempDir('p4-d-*')`）、mock gateway；
 * 断言「tee 进缓冲 → HTTP 可读」「导出脱敏」「备份列表/下载字节保真」「只读（dataDir 集合不变）」
 * 「既有 overview/rebuild/sessions 键集不变」。
 *
 * 安全边界：所有 `dataDir` 严格位于 `<repo>/.tmp/tests`；不读真实 home/tmp。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle, StartServiceOptions } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) cleanupTempDir(dir);
});

function makeConfig(): AppConfig {
  return { ...defaultConfig() };
}

interface Ctx {
  dir: string;
  service: ServiceHandle;
  url: string;
  info: string[];
  error: string[];
  close(): Promise<void>;
}

async function startCtx(options: { diagnostics?: StartServiceOptions['diagnostics'] } = {}): Promise<Ctx> {
  const dir = makeTempDir('p4-d-');
  tempDirs.push(dir);
  const info: string[] = [];
  const error: string[] = [];
  const service = await startService({
    config: makeConfig(),
    dataDir: dir,
    port: 0,
    lockFile: null,
    secretStore: createMemorySecretStore('sk-p4d-e2e'),
    createGateway: (): GatewayRunner => ({
      async search(query: string): Promise<SearchResponse> {
        return { query, results: [], latencyMs: 1, degraded: false };
      },
    }),
    createAnswer: () => undefined,
    createMemoryTools: () => [],
    log: null,
    info: (line) => info.push(line),
    error: (line) => error.push(line),
    ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
  });
  let closed = false;
  return {
    dir,
    service,
    url: `http://127.0.0.1:${service.port}`,
    info,
    error,
    async close() {
      if (closed) return;
      closed = true;
      await service.close();
    },
  };
}

interface Response {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  raw: Buffer;
}

async function get(baseUrl: string, pathname: string): Promise<Response> {
  const res = await fetch(`${baseUrl}${pathname}`);
  const raw = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    body: raw.toString('utf8'),
    raw,
  };
}

function json(res: Response): any {
  return res.body === '' ? undefined : JSON.parse(res.body);
}

const LOG_KEYS = ['dropped', 'files', 'limit', 'lines', 'source', 'total', 'truncated', 'warnings'];

describe('P4-D 服务级 e2e：日志缓冲与文件尾部', () => {
  it('S1 service.logs.snapshot() 含「Synaptex 已启动」（tee 生效）', async () => {
    const ctx = await startCtx();
    try {
      const snapshot = ctx.service.logs.snapshot();
      const messages = snapshot.lines.map((line) => line.message);
      assert.ok(messages.some((line) => line.includes('Synaptex 已启动')), messages.join(' | '));
      assert.ok(snapshot.total > 0);
      assert.equal(snapshot.bytes > 0, true);
    } finally {
      await ctx.close();
    }
  });

  it('S2 GET /api/logs 200：精确 8 键且含启动行', async () => {
    const ctx = await startCtx();
    try {
      const res = await get(ctx.url, '/api/logs?limit=200');
      assert.equal(res.status, 200, res.body);
      const body = json(res);
      assert.deepEqual(Object.keys(body).sort(), LOG_KEYS);
      assert.equal(body.source, 'buffer');
      assert.equal(body.files.length, 3);
      assert.ok(
        body.lines.some((line: any) => String(line.message).includes('Synaptex 已启动')),
        JSON.stringify(body.lines.map((line: any) => line.message)),
      );
    } finally {
      await ctx.close();
    }
  });

  it('S3 info/error 双通道入列（level = 写入通道）', async () => {
    const ctx = await startCtx();
    try {
      ctx.service.logs.info('CANARY_INFO');
      ctx.service.logs.error('CANARY_ERR');
      const lines = ctx.service.logs.snapshot().lines;
      const infoLine = lines.find((line) => line.message === 'CANARY_INFO');
      const errorLine = lines.find((line) => line.message === 'CANARY_ERR');
      assert.equal(infoLine?.level, 'info');
      assert.equal(errorLine?.level, 'error');
    } finally {
      await ctx.close();
    }
  });

  it('S4 同一行同时进注入 sink 与缓冲（tee 不吞原 logger）', async () => {
    const ctx = await startCtx();
    try {
      // 启动诊断是唯一稳定可复现的「经 tee 的 info」：同一条必须两边都有。
      const startupInSink = ctx.info.some((line) => line.includes('Synaptex 已启动'));
      const startupInBuffer = ctx.service.logs
        .snapshot()
        .lines.some((line) => line.message.includes('Synaptex 已启动'));
      assert.equal(startupInSink, true, '原 info sink 必须收到启动行');
      assert.equal(startupInBuffer, true, '缓冲也必须收到启动行');
      // 反向：直接写 `ServiceHandle.logs` 只进缓冲（tee 只在 info/error 包装层，不重复进 sink）。
      const sinkCountBefore = ctx.info.length;
      ctx.service.logs.info('DIRECT-TO-BUFFER');
      assert.equal(ctx.info.length, sinkCountBefore, '直接写缓冲不得伪装成经 tee');
      assert.equal(
        ctx.service.logs.snapshot().lines.some((line) => line.message === 'DIRECT-TO-BUFFER'),
        true,
      );
    } finally {
      await ctx.close();
    }
  });

  it('S5 logBuffer.maxEntries=5 → total≤5 且 dropped>0', async () => {
    const ctx = await startCtx({ diagnostics: { logBuffer: { maxEntries: 5 } } });
    try {
      for (let index = 0; index < 20; index += 1) ctx.service.logs.info(`fill-${index}`);
      const snapshot = ctx.service.logs.snapshot();
      assert.ok(snapshot.total <= 5, `total=${snapshot.total}`);
      assert.ok(snapshot.dropped > 0, `dropped=${snapshot.dropped}`);
      assert.equal(snapshot.truncated, true);
    } finally {
      await ctx.close();
    }
  });

  it('S6 真实 logs/service.out.log（8 行）→ source=file 回 8 行', async () => {
    const ctx = await startCtx();
    try {
      const logsDir = path.join(ctx.dir, 'logs');
      mkdirSync(logsDir, { recursive: true });
      const lines = Array.from({ length: 8 }, (_, index) => `svc-line-${index}`);
      writeFileSync(path.join(logsDir, 'service.out.log'), `${lines.join('\n')}\n`, 'utf8');
      const res = await get(ctx.url, '/api/logs?source=file&name=service.out.log');
      assert.equal(res.status, 200, res.body);
      const body = json(res);
      assert.equal(body.source, 'file');
      assert.equal(body.exists, true);
      assert.deepEqual(body.lines, lines);
      assert.equal(body.truncated, false);
    } finally {
      await ctx.close();
    }
  });

  it('S7 logs/ 不存在 → 200 + 三文件 exists:false，且目录仍不存在（不创建）', async () => {
    const ctx = await startCtx();
    try {
      const logsDir = path.join(ctx.dir, 'logs');
      assert.equal(existsSync(logsDir), false);
      const res = await get(ctx.url, '/api/logs');
      const body = json(res);
      assert.deepEqual(body.files.map((file: any) => file.exists), [false, false, false]);
      assert.deepEqual(body.warnings, []);
      assert.equal(existsSync(logsDir), false, '诊断面不得创建 logs/');
    } finally {
      await ctx.close();
    }
  });
});

describe('P4-D 服务级 e2e：导出与备份（真实 config.json / .bak-*）', () => {
  it('S8 真实 config.json（headers.Authorization=CANARY）→ 导出 200 且不含 CANARY', async () => {
    const ctx = await startCtx();
    try {
      const configPath = path.join(ctx.dir, 'config.json');
      writeFileSync(configPath, JSON.stringify({
        ...makeConfig(),
        memoryTools: [
          { name: 'fed', url: 'http://u:p@h/x', headers: { Authorization: 'CANARY-AUTH' }, env: { TOKEN: 'CANARY-ENV' } },
        ],
      }, null, 2), 'utf8');
      const res = await get(ctx.url, '/api/settings/export?what=config');
      assert.equal(res.status, 200, res.body);
      assert.match(String(res.headers['content-type']), /^application\/json/);
      assert.equal(res.headers['content-disposition'], 'attachment; filename="config.json"');
      for (const canary of ['CANARY-AUTH', 'CANARY-ENV', 'u:p@']) {
        assert.equal(res.body.includes(canary), false, `${canary} 不得出现`);
      }
      assert.equal(res.body.includes('"***"'), true);
    } finally {
      await ctx.close();
    }
  });

  it('S9 真实 2 个 .bak-* → 列表 2 项（倒序）+ 下载字节相等', async () => {
    const ctx = await startCtx();
    try {
      const older = 'config.json.bak-20261209100000';
      const newer = 'config.json.bak-20261209120000';
      const olderBytes = Buffer.from('{"older":true}\n', 'utf8');
      const newerBytes = Buffer.concat([Buffer.from('{"newer":true}\n', 'utf8'), Buffer.from([0xff, 0xfe])]);
      writeFileSync(path.join(ctx.dir, older), olderBytes);
      writeFileSync(path.join(ctx.dir, newer), newerBytes);

      const list = json(await get(ctx.url, '/api/settings/backups'));
      assert.equal(Array.isArray(list), true, '裸数组');
      assert.deepEqual(list.map((item: any) => item.name), [newer, older]);
      for (const item of list) assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'name', 'size']);

      const download = await get(ctx.url, `/api/settings/backups/download?name=${encodeURIComponent(newer)}`);
      assert.equal(download.status, 200, download.body);
      assert.equal(download.headers['content-disposition'], `attachment; filename="${newer}"`);
      assert.equal(download.raw.equals(newerBytes), true, '必须与磁盘逐字节相等');
    } finally {
      await ctx.close();
    }
  });

  it('S10 ?name=../../config.json → 400 且响应不含配置内容', async () => {
    const ctx = await startCtx();
    try {
      const res = await get(ctx.url, '/api/settings/backups/download?name=..%2F..%2Fconfig.json');
      assert.equal(res.status, 400, res.body);
      assert.equal(json(res).error.code, 'EINVALID');
      assert.equal(res.body.includes('defaultProject'), false, '不得回显 config 内容');
    } finally {
      await ctx.close();
    }
  });

  it('S11 全程 dataDir 文件集合不变（只读：不写、不删、不建目录）', async () => {
    const ctx = await startCtx();
    try {
      writeFileSync(path.join(ctx.dir, 'config.json.bak-20261209120000'), Buffer.from('{}\n', 'utf8'));
      const before = readdirSync(ctx.dir).sort();
      await get(ctx.url, '/api/logs');
      await get(ctx.url, '/api/logs?source=file&name=tray.log');
      await get(ctx.url, '/api/settings/export?what=config');
      await get(ctx.url, '/api/settings/backups');
      await get(ctx.url, '/api/settings/backups/download?name=config.json.bak-20261209120000');
      assert.deepEqual(readdirSync(ctx.dir).sort(), before, 'dataDir 集合必须不变');
    } finally {
      await ctx.close();
    }
  });

  it('S12 overview / rebuild-status / sessions 键集与基线一致（零回归）', async () => {
    const ctx = await startCtx();
    try {
      const overview = json(await get(ctx.url, '/api/settings/overview'));
      assert.deepEqual(Object.keys(overview).sort(), [
        'config', 'dataDir', 'index', 'llm', 'openviking', 'paths', 'server',
        'sessions', 'stats', 'tray', 'uptimeMs', 'version',
      ]);
      assert.deepEqual(Object.keys(overview.paths).sort(), ['config', 'dshProfile', 'index', 'logs']);
      const status = json(await get(ctx.url, '/api/index/rebuild/status'));
      assert.deepEqual(Object.keys(status).sort(), [
        'currentSource', 'elapsedMs', 'errors', 'finishedAt', 'ok', 'phase', 'progress',
        'sourceCount', 'sourceId', 'startedAt', 'state', 'totals',
      ]);
      const sessions = json(await get(ctx.url, '/api/sessions'));
      assert.deepEqual(Object.keys(sessions).sort(), ['ai', 'dsh', 'items', 'supported']);
      assert.equal(sessions.supported, true);
    } finally {
      await ctx.close();
    }
  });
});
