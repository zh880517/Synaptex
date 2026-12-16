/**
 * P4 独立测试（测试角色自建场景，9 例）：不采信开发自报，用**自己的**场景验证
 * 「日志尾部 / 配置导出 / 备份列表与下载 / 页面 #logs / 兼容 / 只读安全」。
 *
 * 口径：真实 `startService`（真实监听端口、真实临时 `dataDir`、真实 `config.json`/`.bak-*`/日志文件）
 * + 真实 HTTP + `node:vm` 真跑 `web/console.js` 的纯函数（函数体从源码逐字抽取）。
 *
 * 覆盖现有 183 例的**缺口**（不重复其断言）：
 * 1. 真实 `service.err.log` > 64KB 的文件尾部边界（既有 S6 只有 8 行，B2/B8 只测门面）；
 * 2. 真实 service 缓冲模式的 64KB 视图预算 + 四类凭据 canary 的**响应全文**扫描 + `level` 通道；
 * 3. 只读端点不写 dataDir（含 `logs/` 不存在仍不存在、`readdirSync` 集合与 mtime 不变）；
 * 4. **真实坏 `config.json` 的 503 端到端**（既有 B2/B3 用假 deps）；
 * 5. 真实 `config.json` 深层层级脱敏的键集/字段级断言（既有 S8 只扫 canary）；
 * 6. 真实磁盘上的 0 字节 / >1MiB / 目录占位备份 + 非法 UTF-8 字节保真 + HEAD；
 * 7. 页面错误/空态互斥纯函数 + `renderBackupRows` 的 `<a download>` **行为**（既有 W 只静态锁）；
 * 8. 页面 DOM/CSP/危险 API 的独立交叉复核；
 * 9. 兼容面：`POST /api/index/rebuild` 11 键 + `/nope` 404 形状（独立于既有 S12）。
 *
 * 安全边界：所有 `dataDir` 来自 `makeTempDir()`（严格 `<repo>/.tmp/tests`）；只删自己刚写的临时文件；
 * 不读真实 home/tmp；不改任何产品代码/文档/既有测试。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import vm from 'node:vm';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import { createDiagnostics } from '../src/service/diagnostics.js';
import { createLogBuffer } from '../src/service/log-buffer.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle, StartServiceOptions } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, SearchResponse } from '../src/types.js';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) cleanupTempDir(dir);
});

function newTempDir(): string {
  const dir = makeTempDir('p4-ind-');
  tempDirs.push(dir);
  return dir;
}

interface Ctx {
  dir: string;
  service: ServiceHandle;
  url: string;
  info: string[];
  error: string[];
  close(): Promise<void>;
}

async function startCtx(options: {
  dir?: string;
  config?: AppConfig;
  diagnostics?: StartServiceOptions['diagnostics'];
} = {}): Promise<Ctx> {
  const dir = options.dir ?? newTempDir();
  const info: string[] = [];
  const error: string[] = [];
  const service = await startService({
    config: options.config ?? defaultConfig(),
    dataDir: dir,
    port: 0,
    lockFile: null,
    secretStore: createMemorySecretStore('sk-p4-independent'),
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

interface Res {
  status: number;
  headers: Record<string, string>;
  body: string;
  raw: Buffer;
}

async function request(
  baseUrl: string,
  method: string,
  pathname: string,
  headers: Record<string, string> = {},
): Promise<Res> {
  const res = await fetch(`${baseUrl}${pathname}`, { method, headers });
  const raw = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    body: raw.toString('utf8'),
    raw,
  };
}

const get = (baseUrl: string, pathname: string): Promise<Res> => request(baseUrl, 'GET', pathname);

/** 取一个「刚被释放、确定没人监听」的端口（用于让重建确定性地失败，不碰本机真实 OpenViking）。 */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
}

function json(res: Res): any {
  return res.body === '' ? undefined : JSON.parse(res.body);
}

const LOG_VIEW_KEYS = ['dropped', 'files', 'limit', 'lines', 'source', 'total', 'truncated', 'warnings'];
const LOG_FILE_KEYS = ['exists', 'limit', 'lines', 'name', 'sizeBytes', 'source', 'truncated', 'warnings'];
const POST_REBUILD_KEYS = [
  'created', 'elapsedMs', 'enabledCount', 'errors', 'multi', 'ok',
  'prune', 'prunedDocuments', 'sectionsVisible', 'sources', 'totals',
];

// ---------------------------------------------------------------------------
// 页面：从 `web/console.js` 逐字抽取函数 → 在 vm 里真跑（可注入极小桩）
// ---------------------------------------------------------------------------

function readWeb(name: string): string {
  return readFileSync(path.join(WORKSPACE_ROOT, 'web', name), 'utf8');
}

/** 抽出函数原文（含 `async` 前缀）；抽不出直接失败（避免静态锁退化成「文本还在就算过」）。 */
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

/** 把抽取出的函数放进隔离上下文，按需注入同名桩（只用于 DOM/格式化等外部依赖）。 */
function loadWithStubs(
  js: string,
  names: readonly string[],
  stubs: Record<string, unknown> = {},
  mutate?: (sources: string) => string,
): Record<string, any> {
  const extracted = names.map((name) => extractFunction(js, name)).join('\n');
  // 变异自检用：只改内存里的函数原文，绝不碰仓库文件。
  const sources = mutate === undefined ? extracted : mutate(extracted);
  const stubKeys = Object.keys(stubs);
  const script = `(function (stubs) {
    ${stubKeys.map((key) => `var ${key} = stubs[${JSON.stringify(key)}];`).join('\n    ')}
    ${sources}
    return { ${names.join(', ')} };
  })`;
  const factory = vm.runInNewContext(script, {}) as (bag: Record<string, unknown>) => Record<string, any>;
  return factory(stubs);
}

function fakeElement(tag: string, className: string | null, text?: string): any {
  return {
    tag,
    className,
    text,
    children: [] as any[],
    attrs: {} as Record<string, string>,
    append(...nodes: any[]): void {
      this.children.push(...nodes);
    },
    setAttribute(key: string, value: string): void {
      this.attrs[key] = value;
    },
  };
}

// ---------------------------------------------------------------------------
// I1：真实 service.err.log 的 64KB / 200 行 / 300 字符边界
// ---------------------------------------------------------------------------

describe('P4 独立测试：日志文件尾部（真实服务 + 真实 >64KB 文件）', () => {
  it('I1 真实 service.err.log（>64KB）→ 200 + 尾部行 + ≤200 行 / JSON≤64KB / 单行≤300 / 头部被截掉', async () => {
    const ctx = await startCtx();
    try {
      const logsDir = path.join(ctx.dir, 'logs');
      mkdirSync(logsDir, { recursive: true });
      const bodyLines = Array.from({ length: 300 }, (_, index) => `err-${index}-${'x'.repeat(400)}`);
      const content = `HEAD-CANARY-START\n${bodyLines.join('\n')}\nTAIL-CANARY-END\n`;
      writeFileSync(path.join(logsDir, 'service.err.log'), content, 'utf8');
      assert.ok(Buffer.byteLength(content, 'utf8') > 64 * 1024, '前置条件：真实文件必须 > 64KB');

      const res = await get(ctx.url, '/api/logs?source=file&name=service.err.log&limit=200');
      assert.equal(res.status, 200, res.body);
      const body = json(res);
      assert.deepEqual(Object.keys(body).sort(), LOG_FILE_KEYS, '文件模式必须是这 8 个键');
      assert.equal(body.source, 'file');
      assert.equal(body.name, 'service.err.log');
      assert.equal(body.exists, true);
      assert.equal(body.sizeBytes, Buffer.byteLength(content, 'utf8'), 'sizeBytes 是完整文件大小');
      assert.equal(body.limit, 200);
      assert.ok(body.lines.length > 0 && body.lines.length <= 200, `行数应 ≤200，实际 ${body.lines.length}`);
      assert.ok(
        Buffer.byteLength(JSON.stringify(body.lines), 'utf8') <= 64 * 1024,
        `lines 的 JSON 必须 ≤64KB，实际 ${Buffer.byteLength(JSON.stringify(body.lines), 'utf8')}`,
      );
      for (const line of body.lines as string[]) {
        assert.ok(line.length <= 300, `单行必须 ≤300 字符，实际 ${line.length}`);
        assert.equal(line.includes('\r'), false);
      }
      assert.equal(body.truncated, true, '只读了尾部 → 必须标记截断');
      // 头部 canary 必须被 64KB 尾部窗口切掉（真的只读尾部，不是整个文件）。
      assert.equal(res.body.includes('HEAD-CANARY-START'), false, '不得返回文件头');
      assert.equal((body.lines as string[]).at(-1), 'TAIL-CANARY-END', '最后一行必须是文件尾');
      // 半行丢弃：第一行不能是半截行（必须能被 `err-<n>-` 前缀匹配）。
      assert.match(String((body.lines as string[])[0]), /^err-\d+-x+…?$/, '第一行必须是完整行（半行已丢弃）');

      const one = json(await get(ctx.url, '/api/logs?source=file&name=service.err.log&limit=1'));
      assert.equal(one.limit, 1);
      assert.deepEqual(one.lines, ['TAIL-CANARY-END'], 'limit=1 只回最后一行');
      assert.equal(one.truncated, true);

      const head = await request(ctx.url, 'HEAD', '/api/logs?source=file&name=service.err.log&limit=200');
      assert.equal(head.status, 200);
      assert.equal(head.body, '');
      assert.equal(head.headers['content-length'], String(Buffer.byteLength(res.body, 'utf8')));

      // 合法名但文件不存在：200 + exists:false，且**不创建**文件。
      const missing = await get(ctx.url, '/api/logs?source=file&name=service.out.log');
      assert.equal(missing.status, 200);
      assert.equal(json(missing).exists, false);
      assert.equal(existsSync(path.join(logsDir, 'service.out.log')), false, '只读接口不得创建日志文件');

      // 白名单是精确成员：大小写不同 / 目录前缀 / 白名单外一律 400 + fields[path=name]。
      for (const badName of ['Tray.log', 'logs/tray.log', 'service.out.log.bak', '../tray.log']) {
        const bad = await get(ctx.url, `/api/logs?source=file&name=${encodeURIComponent(badName)}`);
        assert.equal(bad.status, 400, `${badName} → ${bad.status} ${bad.body}`);
        assert.equal(json(bad).error.code, 'EINVALID');
        assert.equal(json(bad).error.fields[0].path, 'name');
      }
      // 前后空白会被 trim 后按白名单放行（不把合法名误杀）。
      const padded = await get(ctx.url, `/api/logs?source=file&name=${encodeURIComponent(' tray.log ')}`);
      assert.equal(padded.status, 200, padded.body);
      assert.equal(json(padded).name, 'tray.log');
      // 文件模式的 limit 上限同样钳到 200。
      assert.equal(json(await get(ctx.url, '/api/logs?source=file&name=service.err.log&limit=999')).limit, 200);
    } finally {
      await ctx.close();
    }
  });
});

// ---------------------------------------------------------------------------
// I2：缓冲模式 8 键 / limit 钳位 / 64KB 视图 / 四类 canary / level 通道
// ---------------------------------------------------------------------------

describe('P4 独立测试：日志缓冲（真实服务 + 真实写入行）', () => {
  it('I2 缓冲模式：8 键 + limit 钳位 + 64KB 视图预算 + 响应全文无凭据 + level=通道', async () => {
    const ctx = await startCtx();
    try {
      // 先写 220 条长行（触发 200 行 / 64KB 视图预算），再写 canary 行（最新的行必须可见）。
      for (let index = 0; index < 220; index += 1) {
        ctx.service.logs.info(`bulk-${index}-${'y'.repeat(280)}`);
      }
      ctx.service.logs.info('Authorization: Bearer sk-CANARY-abcdef123456');
      ctx.service.logs.error('api_key=CANARY-KEY call //alice:secret@h/x');
      ctx.service.logs.info('plain-info-line');

      const res = await get(ctx.url, '/api/logs');
      assert.equal(res.status, 200, res.body);
      const body = json(res);
      assert.deepEqual(Object.keys(body).sort(), LOG_VIEW_KEYS, '缓冲模式必须是这 8 个键');
      assert.equal(body.source, 'buffer');
      assert.equal(body.limit, 200, '缺省 limit 必须是 200');
      assert.ok(body.lines.length <= 200, `行数 ≤200，实际 ${body.lines.length}`);
      assert.ok(
        Buffer.byteLength(JSON.stringify(body.lines), 'utf8') <= 64 * 1024,
        `lines 的 JSON 必须 ≤64KB，实际 ${Buffer.byteLength(JSON.stringify(body.lines), 'utf8')}`,
      );
      assert.equal(body.truncated, true, '超过视图预算必须标记截断');
      assert.equal(Array.isArray(body.files) && body.files.length, 3, 'files 恒为 3 个白名单文件');
      for (const file of body.files) assert.deepEqual(Object.keys(file).sort(), ['exists', 'name', 'sizeBytes']);

      // 最新的 canary 行必须在视图里，且已脱敏。
      const lines = body.lines as Array<{ at: string; level: string; message: string }>;
      const authLine = lines.find((line) => line.message.startsWith('Authorization'));
      assert.ok(authLine !== undefined, '最新的 Authorization 行必须在视图里');
      assert.equal(authLine?.level, 'info', 'level = info 通道');
      assert.equal(authLine?.message.includes('sk-CANARY'), false);
      assert.equal(authLine?.message.includes('abcdef123456'), false);
      assert.match(String(authLine?.message), /Authorization: \*\*\*/);
      const keyLine = lines.find((line) => line.message.startsWith('api_key'));
      assert.ok(keyLine !== undefined);
      assert.equal(keyLine?.level, 'error', 'level = error 通道（不是严重度）');
      assert.equal(keyLine?.message.includes('CANARY-KEY'), false);
      assert.equal(keyLine?.message.includes('alice:secret'), false);
      assert.match(String(keyLine?.message), /api_key=\*\*\*/);
      assert.match(String(keyLine?.message), /\/\/\*\*\*@/);
      assert.ok(lines.some((line) => line.message === 'plain-info-line' && line.level === 'info'));
      // 响应全文扫描（含任何未被视图裁掉的行）：四类 canary 的值都不得出现。
      for (const canary of ['sk-CANARY-abcdef123456', 'CANARY-KEY', 'alice:secret', 'Bearer sk-']) {
        assert.equal(res.body.includes(canary), false, `响应全文不得含 ${canary}`);
      }

      // limit 钳位（真实 HTTP）：0/999/abc → 200；1 → 1。
      for (const [query, expected] of [
        ['?limit=0', 200],
        ['?limit=999', 200],
        ['?limit=abc', 200],
        ['?limit=1', 1],
      ] as ReadonlyArray<[string, number]>) {
        const clamped = json(await get(ctx.url, `/api/logs${query}`));
        assert.equal(clamped.limit, expected, `${query} 的 limit 应为 ${expected}`);
        assert.ok(clamped.lines.length <= expected);
      }

      const head = await request(ctx.url, 'HEAD', '/api/logs');
      assert.equal(head.status, 200);
      assert.equal(head.body, '');
      assert.equal(head.headers['content-length'], String(Buffer.byteLength(res.body, 'utf8')));

      // 方法守卫：POST 一轮 → 405 + allow: GET（只读，不进写守卫）。
      const post = await request(ctx.url, 'POST', '/api/logs');
      assert.equal(post.status, 405);
      assert.equal(post.headers.allow, 'GET');
    } finally {
      await ctx.close();
    }
  });

  it('I2b 空缓冲（真的一条日志都没有）→ 真实路由仍 200 + lines:[] + 三文件 exists:false', async () => {
    const dir = newTempDir();
    // 真实 `createHttpServer` + 真实 `createDiagnostics` + **真实空 ring**（不经过 startService，避免启动行）。
    const server = createHttpServer({
      gateway: {
        async search(query: string): Promise<SearchResponse> {
          return { query, results: [], latencyMs: 1, degraded: false };
        },
      },
      config: defaultConfig(),
      log: null,
      console: {
        settings: undefined as never,
        logs: createDiagnostics({ dataDir: dir, buffer: createLogBuffer() }),
        dataDir: dir,
        startedAt: Date.now(),
      } as never,
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/logs`);
      const raw = Buffer.from(await res.arrayBuffer());
      assert.equal(res.status, 200, raw.toString('utf8'));
      const body = JSON.parse(raw.toString('utf8')) as any;
      assert.deepEqual(Object.keys(body).sort(), LOG_VIEW_KEYS);
      assert.deepEqual(body.lines, [], '没有任何日志 → lines 必须是空数组（不是 null/占位行）');
      assert.equal(body.total, 0);
      assert.equal(body.truncated, false);
      assert.equal(body.warnings.length, 0, 'logs/ 不存在是正常态（serve 模式），不得刷假告警');
      assert.deepEqual(body.files.map((file: any) => file.exists), [false, false, false]);
      assert.equal(existsSync(path.join(dir, 'logs')), false, '只读接口不得创建 logs/');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});

// ---------------------------------------------------------------------------
// I3：只读端点零写（dataDir 集合 / mtime / logs 目录不创建）
// ---------------------------------------------------------------------------

describe('P4 独立测试：只读端点不写 dataDir', () => {
  it('I3 五个只读请求前后：文件集合相等、config.json mtime/内容不变、logs/ 不存在仍不存在', async () => {
    const ctx = await startCtx();
    try {
      const configPath = path.join(ctx.dir, 'config.json');
      writeFileSync(configPath, '{\n  "defaultProject": "p1",\n  "marker": "READONLY"\n}\n', 'utf8');
      const logsDir = path.join(ctx.dir, 'logs');
      assert.equal(existsSync(logsDir), false, '前置条件：logs/ 不存在');
      const before = readdirSync(ctx.dir).sort();
      const mtimeBefore = statSync(configPath).mtimeMs;
      const bytesBefore = readFileSync(configPath);

      assert.equal((await get(ctx.url, '/api/logs')).status, 200);
      assert.equal((await get(ctx.url, '/api/logs?source=file&name=tray.log')).status, 200);
      assert.equal((await get(ctx.url, '/api/settings/export?what=config')).status, 200);
      assert.equal((await get(ctx.url, '/api/settings/backups')).status, 200);
      assert.equal((await get(ctx.url, '/api/settings/backups/download?name=nope.bak-20260101000000')).status, 400);
      // 兼容：未知路径仍是 router 原 404 形状（逐字两键）。
      const notFound = await get(ctx.url, '/nope');
      assert.equal(notFound.status, 404);
      assert.deepEqual(Object.keys(json(notFound)).sort(), ['error', 'path']);
      assert.deepEqual(json(notFound), { error: 'not found', path: '/nope' });

      assert.deepEqual(readdirSync(ctx.dir).sort(), before, '只读请求不得改变 dataDir 文件集合');
      assert.equal(existsSync(logsDir), false, '日志目录不得被创建');
      assert.equal(statSync(configPath).mtimeMs, mtimeBefore, 'config.json mtime 不得变化');
      assert.equal(readFileSync(configPath).equals(bytesBefore), true, 'config.json 内容不得变化');

      // logs/ 存在时只读取元信息：三个真实文件的 sizeBytes 与磁盘一致，内容/mtime 不变。
      mkdirSync(logsDir, { recursive: true });
      const outPath = path.join(logsDir, 'service.out.log');
      const errPath = path.join(logsDir, 'service.err.log');
      writeFileSync(outPath, 'line-1\nline-2\n', 'utf8');
      writeFileSync(errPath, 'err-1\n', 'utf8');
      const outMtime = statSync(outPath).mtimeMs;
      const errMtime = statSync(errPath).mtimeMs;
      const dirBefore = readdirSync(ctx.dir).sort();
      const logsBefore = readdirSync(logsDir).sort();

      const listed = json(await get(ctx.url, '/api/logs'));
      const byName = new Map<string, { exists: boolean; sizeBytes: number }>(
        (listed.files as Array<{ name: string; exists: boolean; sizeBytes: number }>).map((file) => [file.name, file]),
      );
      assert.equal(byName.get('service.out.log')?.exists, true);
      assert.equal(byName.get('service.out.log')?.sizeBytes, Buffer.byteLength('line-1\nline-2\n', 'utf8'));
      assert.equal(byName.get('service.err.log')?.exists, true);
      assert.equal(byName.get('service.err.log')?.sizeBytes, Buffer.byteLength('err-1\n', 'utf8'));
      assert.equal(byName.get('tray.log')?.exists, false);
      assert.equal(json(await get(ctx.url, '/api/logs?source=file&name=service.out.log')).lines.join('|'), 'line-1|line-2');

      assert.deepEqual(readdirSync(ctx.dir).sort(), dirBefore);
      assert.deepEqual(readdirSync(logsDir).sort(), logsBefore);
      assert.equal(statSync(outPath).mtimeMs, outMtime);
      assert.equal(statSync(errPath).mtimeMs, errMtime);
    } finally {
      await ctx.close();
    }
  });
});

// ---------------------------------------------------------------------------
// I4：真实坏 config.json → 导出 503 端到端
// ---------------------------------------------------------------------------

describe('P4 独立测试：真实 config.json 坏掉后的导出降级', () => {
  it('I4 坏 JSON / 文件不存在 → 503 EUNAVAILABLE（固定文案、不回显内容）；修好后 200', async () => {
    const ctx = await startCtx();
    try {
      const configPath = path.join(ctx.dir, 'config.json');
      writeFileSync(configPath, '{\n  "defaultProject": "p1",\n  "marker": "KEEP-MARKER"\n}\n', 'utf8');

      const ok = await get(ctx.url, '/api/settings/export?what=config');
      assert.equal(ok.status, 200, ok.body);
      assert.match(String(ok.headers['content-type']), /^application\/json; charset=utf-8/);
      assert.equal(ok.headers['content-disposition'], 'attachment; filename="config.json"');
      assert.equal(ok.headers['x-content-type-options'], 'nosniff');
      assert.match(String(ok.headers['cache-control']), /no-store/);
      assert.equal(Number(ok.headers['content-length']), Buffer.byteLength(ok.body, 'utf8'));
      assert.equal(ok.body.includes('KEEP-MARKER'), true);
      assert.equal(ok.body.endsWith('\n'), true, '导出文本以尾换行结束（serializeConfig 口径）');

      const mtime = statSync(configPath).mtimeMs;
      await get(ctx.url, '/api/settings/export?what=config');
      assert.equal(statSync(configPath).mtimeMs, mtime, '导出不得改 config.json mtime');

      // ① 运行中把真实 config.json 写成坏 JSON → 快照解析失败 → 503（不是 200 空配置、不是 500）。
      writeFileSync(configPath, '{ "defaultProject": "p1", ', 'utf8');
      const broken = await get(ctx.url, '/api/settings/export?what=config');
      assert.equal(broken.status, 503, broken.body);
      assert.equal(json(broken).error.code, 'EUNAVAILABLE');
      assert.match(String(json(broken).error.message), /不是合法 JSON/);
      assert.equal(broken.body.includes('KEEP-MARKER'), false, '503 不得回显配置内容');
      assert.equal(broken.body.includes('"defaultProject"'), false);

      // ② 文件不存在 → 503（不是 404，也不导出 {}）。
      rmSync(configPath);
      const missing = await get(ctx.url, '/api/settings/export?what=config');
      assert.equal(missing.status, 503, missing.body);
      assert.equal(json(missing).error.code, 'EUNAVAILABLE');
      assert.match(String(json(missing).error.message), /不存在/);
      assert.equal(missing.body.includes('{}'), false);

      // ③ 修好 → 立刻恢复 200（无缓存/无粘滞）。
      writeFileSync(configPath, '{\n  "defaultProject": "p1",\n  "marker": "RESTORED"\n}\n', 'utf8');
      const restored = await get(ctx.url, '/api/settings/export?what=config');
      assert.equal(restored.status, 200, restored.body);
      assert.equal(restored.body.includes('RESTORED'), true);
    } finally {
      await ctx.close();
    }
  });
});

// ---------------------------------------------------------------------------
// I5：真实 config.json 的深层脱敏端到端（键集 + 字段级 + 多字节 content-length）
// ---------------------------------------------------------------------------

describe('P4 独立测试：真实 config.json 导出脱敏（字段级）', () => {
  it('I5 键集不增不减、apiKeyEnv 保留、headers/env 整块 ***、userinfo 脱敏、CJK 字节长度正确', async () => {
    const ctx = await startCtx();
    try {
      const rawConfig = {
        defaultProject: 'p1',
        llm: { model: 'm', baseUrl: 'https://llm.example/v1', apiKeyEnv: 'SYNAPTEX_LLM_KEY', apiKey: 'sk-LEAK-INDEP' },
        openviking: { baseUrl: 'http://alice:s3cr3t@127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1' },
        memoryTools: [
          {
            name: 'fed',
            url: 'http://bob:hunter2@h/x',
            headers: { Authorization: 'Bearer LEAK-AUTH', 'X-Trace': 'keep-me' },
            env: { TOKEN: 'LEAK-ENV' },
          },
        ],
        sources: [{ id: 'sa', baseUrl: 'http://127.0.0.1:1933', enabled: true }],
        note: '中文备注 · 多字节',
      };
      writeFileSync(path.join(ctx.dir, 'config.json'), `${JSON.stringify(rawConfig, null, 2)}\n`, 'utf8');

      const res = await get(ctx.url, '/api/settings/export?what=config');
      assert.equal(res.status, 200, res.body);
      assert.equal(Number(res.headers['content-length']), Buffer.byteLength(res.body, 'utf8'), 'content-length 按 UTF-8 字节');
      const parsed = JSON.parse(res.body) as any;

      assert.deepEqual(Object.keys(parsed).sort(), Object.keys(rawConfig).sort(), '顶层键集必须一致（不增不减）');
      assert.deepEqual(Object.keys(parsed.llm).sort(), Object.keys(rawConfig.llm).sort(), '嵌套键集必须一致');
      assert.deepEqual(Object.keys(parsed.memoryTools[0]).sort(), ['env', 'headers', 'name', 'url']);

      // 保留字段（不是敏感键）。
      assert.equal(parsed.llm.apiKeyEnv, 'SYNAPTEX_LLM_KEY');
      assert.equal(parsed.llm.baseUrl, 'https://llm.example/v1');
      assert.equal(parsed.openviking.kbUri, 'viking://kb/a');
      assert.equal(parsed.sources[0].baseUrl, 'http://127.0.0.1:1933');
      assert.equal(parsed.note, '中文备注 · 多字节');
      // 敏感字段：容器级整块 *** / 键级 *** / URL userinfo 脱敏。
      assert.equal(parsed.llm.apiKey, '***');
      assert.equal(parsed.memoryTools[0].headers, '***', 'headers 整块（含非敏感 X-Trace）都必须 ***');
      assert.equal(parsed.memoryTools[0].env, '***');
      assert.equal(parsed.memoryTools[0].url, 'http://***@h/x');
      assert.equal(parsed.openviking.baseUrl, 'http://***@127.0.0.1:1933/');

      for (const canary of ['sk-LEAK-INDEP', 's3cr3t', 'hunter2', 'LEAK-AUTH', 'LEAK-ENV', 'keep-me']) {
        assert.equal(res.body.includes(canary), false, `脱敏后不得出现 ${canary}`);
      }

      const head = await request(ctx.url, 'HEAD', '/api/settings/export?what=config');
      assert.equal(head.status, 200);
      assert.equal(head.body, '');
      assert.equal(head.headers['content-length'], res.headers['content-length']);
      assert.equal(head.headers['content-disposition'], res.headers['content-disposition']);

      // what 的守卫：未知/重复/空 → 400（重复两种顺序都 400）。
      for (const query of ['?what=secrets', '?what=ovcli', '?what=', '?what=config&what=bogus', '?what=bogus&what=config']) {
        const bad = await get(ctx.url, `/api/settings/export${query}`);
        assert.equal(bad.status, 400, `${query} → ${bad.status} ${bad.body}`);
        assert.equal(json(bad).error.code, 'EINVALID');
        assert.equal(json(bad).error.fields[0].path, 'what');
      }
    } finally {
      await ctx.close();
    }
  });
});

// ---------------------------------------------------------------------------
// I6：真实磁盘备份 —— 列表 / 字节保真 / 0 字节 / >1MiB / 目录占位
// ---------------------------------------------------------------------------

describe('P4 独立测试：真实备份列表与下载', () => {
  it('I6 真实 0 字节 / >1MiB / 目录占位 / 非法 UTF-8 → 列表 3 键倒序；下载逐字节相等；非法一律 400', async () => {
    const ctx = await startCtx();
    try {
      const validName = 'config.json.bak-20261209100000';
      const binaryName = 'config.json.bak-20261209120000';
      const emptyName = 'config.json.bak-20261209130000';
      const hugeName = 'config.json.bak-20261209140000';
      const dirName = 'config.json.bak-20261209150000';
      const validBytes = Buffer.from('{\n  "defaultProject": "p1"\n}\n', 'utf8');
      // 非法 UTF-8 字节：任何 utf8 往返都会被逐字节相等抓住。
      const binaryBytes = Buffer.concat([Buffer.from('{"note":"二进制"}\n', 'utf8'), Buffer.from([0xff, 0xfe, 0x00, 0x80])]);
      const hugeBytes = Buffer.alloc(1024 * 1024 + 1, 0x41);
      writeFileSync(path.join(ctx.dir, validName), validBytes);
      writeFileSync(path.join(ctx.dir, binaryName), binaryBytes);
      writeFileSync(path.join(ctx.dir, emptyName), Buffer.alloc(0));
      writeFileSync(path.join(ctx.dir, hugeName), hugeBytes);
      mkdirSync(path.join(ctx.dir, dirName));
      const dirBefore = readdirSync(ctx.dir).sort();

      const listRes = await get(ctx.url, '/api/settings/backups');
      assert.equal(listRes.status, 200, listRes.body);
      const list = json(listRes);
      assert.equal(Array.isArray(list), true, '必须是裸数组（不是信封）');
      assert.deepEqual(Object.keys(listRes.headers).includes('content-type'), true);
      assert.match(String(listRes.headers['content-type']), /^application\/json/);
      // 目录占位也会被 listConfigBackups 列出（stat 可 stat 目录）；下载时才 400。
      assert.deepEqual(
        list.map((item: any) => item.name),
        [dirName, hugeName, emptyName, binaryName, validName],
        'createdAt 降序（文件名 UTC 戳），目录项也在列表里',
      );
      for (const item of list) {
        assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'name', 'size'], '每项恰好 3 键、无 path/内容');
        assert.equal(Number.isNaN(Date.parse(item.createdAt)), false, 'createdAt 必须可解析');
      }
      assert.equal(list.find((item: any) => item.name === emptyName).size, 0);
      assert.equal(list.find((item: any) => item.name === hugeName).size, hugeBytes.byteLength);

      // 字节保真（非法 UTF-8）。
      const dl = await get(ctx.url, `/api/settings/backups/download?name=${encodeURIComponent(binaryName)}`);
      assert.equal(dl.status, 200, dl.body);
      assert.equal(dl.headers['content-disposition'], `attachment; filename="${binaryName}"`);
      assert.equal(dl.headers['x-content-type-options'], 'nosniff');
      assert.match(String(dl.headers['cache-control']), /no-store/);
      assert.equal(Number(dl.headers['content-length']), binaryBytes.byteLength);
      assert.equal(dl.raw.equals(binaryBytes), true, '必须与磁盘逐字节相等（含非法 UTF-8）');
      assert.equal(dl.raw.byteLength, binaryBytes.byteLength);

      const dlHead = await request(ctx.url, 'HEAD', `/api/settings/backups/download?name=${encodeURIComponent(binaryName)}`);
      assert.equal(dlHead.status, 200);
      assert.equal(dlHead.body, '');
      assert.equal(dlHead.headers['content-length'], dl.headers['content-length']);
      assert.equal(dlHead.headers['content-disposition'], dl.headers['content-disposition']);

      const dlValid = await get(ctx.url, `/api/settings/backups/download?name=${encodeURIComponent(validName)}`);
      assert.equal(dlValid.raw.equals(validBytes), true);

      // 非法/不可用一律 400（不是 500、不是空 200）。
      const rejected: ReadonlyArray<[string, RegExp]> = [
        [emptyName, /不可用/],
        [hugeName, /过大/],
        [dirName, /不可用/],
      ];
      for (const [name, pattern] of rejected) {
        const res = await get(ctx.url, `/api/settings/backups/download?name=${encodeURIComponent(name)}`);
        assert.equal(res.status, 400, `${name} → ${res.status} ${res.body}`);
        assert.equal(json(res).error.code, 'EINVALID');
        assert.match(String(json(res).error.message), pattern);
        assert.equal(res.body.includes('AAAA'), false, '拒绝时不得回显文件内容');
      }
      for (const query of [
        `?name=${encodeURIComponent('../../config.json')}`,
        '?name=config.json',
        '?name=',
        `?name=${encodeURIComponent('config.json.bak-20261209119999')}`,
      ]) {
        const res = await get(ctx.url, `/api/settings/backups/download${query}`);
        assert.equal(res.status, 400, `${query} → ${res.status} ${res.body}`);
        assert.equal(json(res).error.code, 'EINVALID');
      }
      const listHead = await request(ctx.url, 'HEAD', '/api/settings/backups');
      assert.equal(listHead.status, 200);
      assert.equal(listHead.body, '');
      assert.equal(listHead.headers['content-length'], String(Buffer.byteLength(listRes.body, 'utf8')));
      const listPost = await request(ctx.url, 'POST', '/api/settings/backups');
      assert.equal(listPost.status, 405);
      assert.equal(listPost.headers.allow, 'GET');

      assert.deepEqual(readdirSync(ctx.dir).sort(), dirBefore, '列表/下载不得改变 dataDir 文件集合');
      assert.equal(readFileSync(path.join(ctx.dir, binaryName)).equals(binaryBytes), true);
    } finally {
      await ctx.close();
    }
  });
});

// ---------------------------------------------------------------------------
// I7：页面纯函数与渲染行为（独立矩阵，不复用 W11–W13 的输入）
// ---------------------------------------------------------------------------

describe('P4 独立测试：页面错误/空态互斥与下载链接（vm 真跑）', () => {
  it('I7 mergeBlockError/shouldShowEmpty/formatBytes 独立矩阵 + renderBackupRows 清空/空态/编码', () => {
    const js = readWeb('console.js');
    const fns = loadWithStubs(js, ['mergeBlockError', 'shouldShowEmpty', 'formatBytes']);
    const merge = fns.mergeBlockError as (previous: unknown, ok: unknown, message: unknown) => string;
    const showEmpty = fns.shouldShowEmpty as (ok: unknown, count: unknown) => boolean;
    const bytes = fns.formatBytes as (value: unknown) => string;

    // 两路独立：null（本路未刷新）保留原值；成功只清自己；失败只写自己。
    assert.equal(merge('旧错误A', null, 'ignored'), '旧错误A');
    assert.equal(merge('旧错误A', true, 'ignored'), '');
    assert.equal(merge('旧错误A', false, '新错误A'), '新错误A');
    let a = merge('', false, 'A失败');
    let b = merge('', false, 'B失败');
    b = merge(b, true, '');
    assert.deepEqual([a, b], ['A失败', ''], 'B 成功不得清 A');
    a = merge(a, true, '');
    assert.deepEqual([a, b], ['', ''], 'A 成功只清 A');
    // 空态只在「本次成功且 0 条」。
    assert.deepEqual(
      [[true, 0], [true, 2], [false, 0], [null, 0]].map(([ok, count]) => showEmpty(ok, count)),
      [true, false, false, false],
    );
    // 字节可读化（独立于 W13 的取值）。
    assert.deepEqual(
      [0, 1, 1023, 1024, 1536, 1024 * 1024 - 1, 1024 * 1024, 3 * 1024 * 1024, -1, Number.NaN, null, undefined, '1024']
        .map((value) => bytes(value)),
      ['0 B', '1 B', '1023 B', '1.0 KB', '1.5 KB', '1023.9 KB', '1.0 MB', '3.0 MB', '—', '—', '—', '—', '—'],
    );

    // renderBackupRows：失败（null）清空且不显示空态；成功 0 条才显示空态；成功行生成 `<a download>` 且 name 编码。
    const tbody = fakeElement('tbody', null);
    const empty = fakeElement('p', 'syn-hint');
    empty.hidden = true;
    const render = loadWithStubs(js, ['shouldShowEmpty', 'renderBackupRows'], {
      byId: (id: string) => (id === 'logs-backup-rows' ? tbody : id === 'logs-backups-empty' ? empty : null),
      clear: (node: any) => {
        if (node !== null && node !== undefined) node.children = [];
      },
      el: (tag: string, className: string | null, text?: string) => fakeElement(tag, className, text),
      formatLocalTime: (value: unknown) => `T:${String(value)}`,
      formatBytes: (value: unknown) => `B:${String(value)}`,
    }).renderBackupRows as (list: unknown) => void;

    tbody.children = [fakeElement('tr', null)];
    empty.hidden = false;
    render(null);
    assert.equal(tbody.children.length, 0, '失败时必须清空旧行');
    assert.equal(empty.hidden, true, '失败时绝不能显示「暂无备份」空态');

    render([]);
    assert.equal(tbody.children.length, 0);
    assert.equal(empty.hidden, false, '成功且 0 条 → 显示空态');

    const trickyName = 'config.json.bak-20261209120000+a&b';
    render([{ name: trickyName, createdAt: '2026-12-09T12:00:00.000Z', size: 12 }]);
    assert.equal(tbody.children.length, 1);
    const row = tbody.children[0];
    assert.equal(row.children.length, 4, '表格 4 列：文件/时间/大小/下载');
    assert.equal(row.children[0].text, trickyName);
    assert.equal(row.children[1].text, 'T:2026-12-09T12:00:00.000Z');
    assert.equal(row.children[2].text, 'B:12');
    const link = row.children[3].children[0];
    assert.equal(link.tag, 'a');
    assert.equal(
      link.attrs.href,
      `/api/settings/backups/download?name=${encodeURIComponent(trickyName)}`,
      'href 必须 encodeURIComponent（`+`/`&` 不得裸拼）',
    );
    assert.equal(link.attrs.download, trickyName, '必须有 download 属性（同源直连）');
    assert.equal(empty.hidden, true, '成功有数据 → 隐藏空态');
  });
});

// ---------------------------------------------------------------------------
// I8：页面 DOM / CSP / 危险 API 独立交叉复核
// ---------------------------------------------------------------------------

describe('P4 独立测试：页面 DOM 与静态安全', () => {
  it('I8 #logs 的 id 与 console.js 引用双向齐全；#status 入口；无危险 API；CSP 不变', async () => {
    const html = readWeb('settings.html');
    const js = readWeb('console.js');

    const htmlIds = new Set<string>();
    for (const match of html.matchAll(/id="(logs-[a-z-]+)"/g)) htmlIds.add(match[1] as string);
    assert.ok(htmlIds.size >= 14, `#logs 面板应有 ≥14 个 id，实际 ${htmlIds.size}`);
    const referenced = new Set<string>();
    for (const match of js.matchAll(/byId\('(logs-[a-z-]+)'\)/g)) referenced.add(match[1] as string);
    for (const match of js.matchAll(/setBlockError\('(logs-[a-z-]+)'/g)) referenced.add(match[1] as string);
    assert.ok(referenced.size >= 10, `console.js 应引用 ≥10 个 logs-* id，实际 ${referenced.size}`);
    for (const id of referenced) assert.ok(htmlIds.has(id), `console.js 引用的 #${id} 在 HTML 里不存在`);
    for (const required of ['logs-lines', 'logs-file-tail', 'logs-export', 'logs-backup-rows', 'logs-error', 'logs-backups-error']) {
      assert.ok(htmlIds.has(required), `缺少必需 id #${required}`);
    }
    // 原 5 个 panel 后追加 MCP 接入与工作区；#logs 仍在 #memory 之后。
    assert.equal((html.match(/<section id="/g) ?? []).length, 7, '应有 7 个 panel');
    assert.ok(html.indexOf('id="logs"') > html.indexOf('id="memory"'), '#logs 应在 #memory 之后');
    // #status 的入口链接。
    const statusBlock = html.slice(html.indexOf('<section id="status"'), html.indexOf('<section id="llm"'));
    assert.match(statusBlock, /<a href="#logs">/, '#status 必须有指向 #logs 的入口链接');
    // 导出是静态 `<a download>`；不 fetch/不 Blob。
    assert.match(html, /<a[^>]+id="logs-export"[^>]*href="\/api\/settings\/export\?what=config"[^>]*download/);
    // 危险 API / 存储 / 控制台输出 / 凭据字面量全零命中。
    for (const file of ['settings.html', 'console.js']) {
      const text = readWeb(file);
      for (const needle of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'new Function', 'localStorage', 'sessionStorage', 'Blob', 'createObjectURL', 'api_key', 'sk-']) {
        assert.equal(text.includes(needle), false, `${file} 不应包含 ${needle}`);
      }
      assert.equal(/eval\s*\(/.test(text), false, `${file} 不应包含 eval(`);
    }
    assert.equal(/console\.(log|warn|error|info)/.test(js), false, 'console.js 不应直接写控制台');
    // 旧承诺已删（页面不再说“不提供日志在线查看/导出”）。
    assert.equal(/不提供[^<]*日志/.test(html), false, '旧的「不提供日志」承诺必须已删');

    // 真实页面：200 + 仍带既定 CSP（`<a download>` 同源不触发违规）。
    const ctx = await startCtx();
    try {
      const page = await get(ctx.url, '/settings');
      assert.equal(page.status, 200);
      assert.match(String(page.headers['content-type']), /^text\/html/);
      assert.equal(
        page.headers['content-security-policy'],
        "default-src 'self'; base-uri 'none'; form-action 'self'",
        'CSP 必须仍是既定策略',
      );
      for (const id of htmlIds) assert.ok(page.body.includes(`id="${id}"`), `真实页面缺少 #${id}`);
      const script = await get(ctx.url, '/console.js');
      assert.equal(script.status, 200);
      assert.match(String(script.headers['content-type']), /^text\/javascript/);
    } finally {
      await ctx.close();
    }
  });
});

// ---------------------------------------------------------------------------
// I9：兼容面（POST rebuild 11 键 / 既有只读路由）
// ---------------------------------------------------------------------------


describe('P4 独立测试：既有接口零回归', () => {
  it('I9 POST /api/index/rebuild → 200 + 11 键；overview/status/sessions 键集与 P3 基线一致', async () => {
    // 明确指向「刚释放的端口」：不碰本机真实 OpenViking（否则结果依赖环境、还可能读到用户数据）。
    const deadPort = await closedPort();
    const config: AppConfig = {
      ...defaultConfig(),
      defaultProject: 'p1',
      sources: [
        { id: 'sa', baseUrl: `http://127.0.0.1:${deadPort}`, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
      ],
    };
    const ctx = await startCtx({ config });
    try {
      const rebuilt = await request(ctx.url, 'POST', '/api/index/rebuild', {
        'content-type': 'application/json',
        'x-synaptex-request': '1',
      });
      assert.equal(rebuilt.status, 200, rebuilt.body);
      assert.deepEqual(Object.keys(json(rebuilt)).sort(), POST_REBUILD_KEYS, 'POST 响应键集不得变化');
      // 默认配置指向未监听的 OpenViking：如实 ok:false，不抛。
      assert.equal(json(rebuilt).ok, false);

      const overview = json(await get(ctx.url, '/api/settings/overview'));
      assert.deepEqual(Object.keys(overview).sort(), [
        'config', 'dataDir', 'index', 'llm', 'openviking', 'paths', 'server', 'sessions', 'stats', 'tray', 'uptimeMs', 'version',
      ]);
      assert.equal(overview.paths.logs, path.join(ctx.dir, 'logs'));
      const status = json(await get(ctx.url, '/api/index/rebuild/status'));
      assert.deepEqual(Object.keys(status).sort(), [
        'currentSource', 'elapsedMs', 'errors', 'finishedAt', 'ok', 'phase', 'progress',
        'sourceCount', 'sourceId', 'startedAt', 'state', 'totals',
      ]);
      assert.equal(status.state, 'failed', '重建失败必须如实进状态机（ok:false → failed）');
      const sessions = json(await get(ctx.url, '/api/sessions'));
      assert.deepEqual(Object.keys(sessions).sort(), ['items', 'reason', 'supported']);
      assert.equal(sessions.supported, false);
      // 新增路由不抢既有路径。
      assert.equal((await get(ctx.url, '/api/logs')).status, 200);
      assert.equal((await get(ctx.url, '/api/settings/llm')).status, 200);
      assert.equal((await get(ctx.url, '/api/settings/sources')).status, 200);
    } finally {
      await ctx.close();
    }
  });
});

// ---------------------------------------------------------------------------
// I10：变异自检（证明 I7/I8 的断言不是永真）
// ---------------------------------------------------------------------------

describe('P4 独立测试：变异自检', () => {
  it('I10 去掉「null 保留 / ok 守卫 / encodeURIComponent」后 I7 的对应判定确实翻转', () => {
    const js = readWeb('console.js');

    // 变异 1：`mergeBlockError` 退回「null 也清空」→ I7 的「本路未刷新时保留原值」必红。
    const mutantMerge = loadWithStubs(js, ['mergeBlockError'], {}, (sources) => sources.replace(
      "if (ok === null) return typeof previous === 'string' ? previous : '';",
      "if (ok === null) return '';",
    )).mergeBlockError as (previous: unknown, ok: unknown, message: unknown) => string;
    assert.equal(mutantMerge('旧错误A', null, ''), '', '变异体（null 清空）→ 反证 I7 的保留语义是承重的');

    // 变异 2：`shouldShowEmpty` 忽略 `ok` → I7 的「失败不得显示空态」必红。
    const mutantEmpty = loadWithStubs(js, ['shouldShowEmpty'], {}, (sources) => sources.replace(
      'return ok === true && count === 0;',
      'return count === 0;',
    )).shouldShowEmpty as (ok: unknown, count: unknown) => boolean;
    assert.equal(mutantEmpty(false, 0), true, '变异体（忽略 ok）→ 反证 I7 的成功守卫是承重的');

    // 变异 3：下载链接不编码 → I7 的 `%2B`/`%26` 断言必红。
    const tbody = fakeElement('tbody', null);
    const empty = fakeElement('p', 'syn-hint');
    const mutantRender = loadWithStubs(js, ['shouldShowEmpty', 'renderBackupRows'], {
      byId: (id: string) => (id === 'logs-backup-rows' ? tbody : id === 'logs-backups-empty' ? empty : null),
      clear: (node: any) => {
        if (node !== null && node !== undefined) node.children = [];
      },
      el: (tag: string, className: string | null, text?: string) => fakeElement(tag, className, text),
      formatLocalTime: (value: unknown) => `T:${String(value)}`,
      formatBytes: (value: unknown) => `B:${String(value)}`,
    }, (sources) => sources.replace('encodeURIComponent(name)', 'name')).renderBackupRows as (list: unknown) => void;
    const trickyName = 'config.json.bak-20261209120000+a&b';
    mutantRender([{ name: trickyName, createdAt: 'x', size: 1 }]);
    const mutantHref = tbody.children[0].children[3].children[0].attrs.href as string;
    assert.equal(mutantHref.includes('%2B'), false, '变异体（不编码）→ 反证 I7 的编码断言是承重的');
    assert.equal(mutantHref.includes('+'), true);
  });
});
