/**
 * T5 Web 控制台 —— **独立**端到端验证（测试角色自建场景，不复用开发用例）。
 *
 * 口径：断言**真实行为与副作用**，而不是「没抛错」：
 * - 真实 `startService`（port 0 / lockFile 见各组 / `makeTempDir` / 内存 SecretStore）；
 * - 落盘：直接读 `<dataDir>/config.json` 全文与 JSON 对象；
 * - 热应用：`createGateway` 计数（每次重建 +1）；
 * - 关闭：轮询 `server.listening === false` + 真实 TCP 连接失败 + 锁文件消失；
 * - 安全：抓 `log/info/error` 回调全文 + 所有响应体做 canary 扫描；`web/` 静态扫描用本文件自己的断言。
 *
 * 临时目录只用 `makeTempDir/cleanupTempDir`（`<repo>/.tmp/tests`）；请求一律 `node:http.request`
 * （`fetch` 会归一化路径、也可能掩盖 405/HEAD 细节）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpConsoleDeps } from '../src/server/index.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import type {
  LlmSettings,
  LlmSettingsSaveResult,
  LlmSettingsView,
} from '../src/settings/llm.js';
import type {
  SourcesRebuildResult,
  SourcesSaveResult,
  SourcesSettings,
  SourcesTestResult,
  SourcesView,
} from '../src/settings/sources.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';
import { readWeb as readWebFile } from './helpers/web.js';

/** 一次性 canary 密钥：只允许出现在请求体里，绝不允许出现在磁盘/响应/日志/页面。 */
const CANARY = 'sk-indep-canary-9c4a7d13';
const KEY_ENV = 'SYNAPTEX_INDEP_KEY';
/** 永远不可达的本机地址（端口 9 / discard 未监听）：用于 sources 测试连接与 overview 探测。 */
const DEAD_BASE = 'http://127.0.0.1:9';

const PACKAGE_VERSION = (JSON.parse(
  readFileSync(path.join(WORKSPACE_ROOT, 'package.json'), 'utf8'),
) as { version: string }).version;

const emptyGateway: GatewayRunner = {
  async search(query: string): Promise<SearchResponse> {
    return { query, results: [], latencyMs: 1, degraded: false };
  },
};

function makeConfig(): AppConfig {
  const base = defaultConfig();
  const llm = base.llm;
  assert.ok(llm, 'defaultConfig().llm 必须存在');
  return { ...base, llm: { ...llm, apiKeyEnv: KEY_ENV } };
}

interface Res {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** 所有响应正文（安全汇总用）。 */
const seenBodies: string[] = [];
/** 任何 `access-control-*` 响应头（CORS 违规）都在请求层直接记录。 */
const corsViolations: string[] = [];

function recordCors(label: string, res: Res): void {
  for (const [name, value] of Object.entries(res.headers)) {
    if (name.toLowerCase().startsWith('access-control-')) {
      corsViolations.push(`${label} → ${name}: ${String(value)}`);
    }
  }
}

interface RequestOptions {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

function request(port: number, options: RequestOptions): Promise<Res> {
  const label = `${options.method} ${options.path.split('?')[0]}`;
  return new Promise<Res>((resolve, reject) => {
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
          const out: Res = {
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          };
          recordCors(label, out);
          seenBodies.push(out.body);
          resolve(out);
        });
      },
    );
    req.on('error', reject);
    if (options.body === undefined) req.end();
    else req.end(options.body);
  });
}

function writeHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'content-type': 'application/json', 'x-synaptex-request': '1', ...extra };
}

function asJson(res: Res): any {
  assert.match(res.headers['content-type'] ?? '', /^application\/json/, `期望 JSON，实际：${res.body}`);
  return res.body === '' ? undefined : JSON.parse(res.body);
}

/** 头值文本（同名头多值时用 `, ` 连接；缺失 → 空串）。 */
function headerText(headers: IncomingHttpHeaders, name: string): string {
  const raw = headers[name];
  return Array.isArray(raw) ? raw.join(', ') : raw ?? '';
}

/** 轮询（异步判定）：关闭/端口释放这类真实状态必须轮询断言，不能只看「没抛错」。 */
async function waitForAsync(
  predicate: () => Promise<boolean>,
  label: string,
  timeoutMs = 2000,
): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor 超时（>${timeoutMs}ms）：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 真实 TCP 连接尝试（端口是否还接受连接）。 */
function canConnect(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const done = (value: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

interface Started {
  service: ServiceHandle;
  dir: string;
  /** 每次 `createGateway` 调用 +1（热应用是否真的重建组件）。 */
  gateways: number[];
  /** `log`（HTTP 访问日志）+ `info` + `error` 全量文本。 */
  logs: string[];
}

async function startForTest(
  prefix: string,
  options: {
    config?: AppConfig;
    /** `true` = 用默认单实例锁（`<dataDir>/synaptex.lock`）；缺省关闭单实例。 */
    defaultLockFile?: boolean;
  } = {},
): Promise<Started> {
  const dir = makeTempDir(prefix);
  const gateways: number[] = [];
  const logs: string[] = [];
  const service = await startService({
    config: options.config ?? makeConfig(),
    dataDir: dir,
    port: 0,
    ...(options.defaultLockFile === true ? {} : { lockFile: null }),
    secretStore: createMemorySecretStore(),
    createGateway: () => {
      gateways.push(gateways.length + 1);
      return emptyGateway;
    },
    createAnswer: () => undefined,
    createMemoryTools: () => [],
    log: (entry) => {
      logs.push(`http ${JSON.stringify(entry)}`);
    },
    info: (message) => {
      logs.push(`info ${message}`);
    },
    error: (message) => {
      logs.push(`error ${message}`);
    },
  });
  return { service, dir, gateways, logs };
}

function navLinksOf(html: string): string[] {
  const links: string[] = [];
  const pattern = /<a class="syn-nav-link" href="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const href = match[1];
    if (href !== undefined) links.push(href);
  }
  return links;
}

function currentLinkOf(html: string): string | undefined {
  return /<a class="syn-nav-link" href="([^"]+)" aria-current="page"/.exec(html)?.[1];
}

function countOf(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

// ─────────────────────────────────────────────────────────────────────────────
// 主场景：真实 startService（页面 / 静态 / CSRF / overview / LLM / sources / 安全）
// ─────────────────────────────────────────────────────────────────────────────

describe('T5 独立端到端（真实 startService）', () => {
  let started: Started;
  let port = 0;
  let configPath = '';

  before(async () => {
    started = await startForTest('t5-indep-main-');
    port = started.service.port;
    configPath = path.join(started.dir, 'config.json');
  });

  after(async () => {
    try {
      await started.service.close();
    } finally {
      cleanupTempDir(started.dir);
    }
  });

  describe('P 页面与静态资源', () => {
    it('P1 检索/服务台 200 + text/html + no-store + nosniff；旧 /sessions 302', async () => {
      const pages: Array<[string, string]> = [
        ['/', 'id="query"'],
        ['/settings', 'data-page="settings"'],
      ];
      for (const [pathname, marker] of pages) {
        const res = await request(port, { method: 'GET', path: pathname });
        assert.equal(res.status, 200, `${pathname} 状态`);
        assert.match(res.headers['content-type'] ?? '', /^text\/html/, `${pathname} content-type`);
        assert.equal(res.headers['cache-control'], 'no-store', `${pathname} cache-control`);
        assert.equal(res.headers['x-content-type-options'], 'nosniff', `${pathname} nosniff`);
        assert.equal(res.body.includes(marker), true, `${pathname} 应含标记 ${marker}`);
      }

      const index = await request(port, { method: 'GET', path: '/' });
      assert.equal(index.body.includes('class="syn-nav"'), true, '检索页保留旧顶部导航');
      const settings = await request(port, { method: 'GET', path: '/settings' });
      assert.equal(settings.body.includes('class="syn-nav"'), false, '服务台不应有旧顶部导航');
      assert.match(settings.body, /class="syn-app-shell"/);

      const legacy = await request(port, { method: 'GET', path: '/sessions' });
      assert.equal(legacy.status, 302);
      assert.equal(legacy.headers.location, '/settings#sessions');
      assert.equal(legacy.headers['cache-control'], 'no-store');
      assert.equal(legacy.headers['x-content-type-options'], 'nosniff');
    });

    it('P2 检索页旧导航指向新会话视图；服务台使用独立服务导航', async () => {
      const index = await request(port, { method: 'GET', path: '/' });
      const expected = ['/', '/settings', '/settings#sessions'].sort();
      assert.deepEqual(navLinksOf(index.body).sort(), expected, '检索页导航链接');
      assert.equal(countOf(index.body, 'aria-current="page"'), 1, '检索页 aria-current 数量');
      assert.equal(currentLinkOf(index.body), '/', '检索页 aria-current 指向');

      const settings = await request(port, { method: 'GET', path: '/settings' });
      assert.equal(settings.body.includes('class="syn-nav"'), false);
      assert.equal((settings.body.match(/class="syn-app-nav-item"/g) ?? []).length, 3);
      assert.equal(settings.body.includes('class="syn-app-head"'), false);
      assert.equal(countOf(settings.body, 'aria-current="true"'), 1, '服务台当前视图数量');
      assert.match(settings.body, /data-app-view="overview"[^>]*aria-current="true"/);

      const legacy = await request(port, { method: 'GET', path: '/sessions' });
      assert.equal(legacy.status, 302, '/sessions 必须跳到服务台会话视图');
    });

    it('P3 检索页仍是原页面（id="query" + /api/search 字面量）', async () => {
      const res = await request(port, { method: 'GET', path: '/' });
      assert.equal(res.body.includes('id="query"'), true);
      assert.equal(res.body.includes('/api/search'), true);
    });

    it('P4 未知路径 404 形状逐字 {error:"not found",path}', async () => {
      const nope = await request(port, { method: 'GET', path: '/nope' });
      assert.equal(nope.status, 404);
      assert.deepEqual(asJson(nope), { error: 'not found', path: '/nope' });
      const missingAsset = await request(port, { method: 'GET', path: '/nope.css' });
      assert.equal(missingAsset.status, 404);
      assert.deepEqual(asJson(missingAsset), { error: 'not found', path: '/nope.css' });
    });

    it('P5 POST /settings → 405 + allow:GET（对象体 EMETHOD）', async () => {
      const res = await request(port, { method: 'POST', path: '/settings' });
      assert.equal(res.status, 405);
      assert.equal(res.headers.allow, 'GET');
      assert.equal(asJson(res).error.code, 'EMETHOD');
    });

    it('P6 HEAD /settings → 200 + content-length>0 且空 body', async () => {
      const res = await request(port, { method: 'HEAD', path: '/settings' });
      assert.equal(res.status, 200);
      assert.ok(Number(res.headers['content-length']) > 0, 'content-length 必须 >0');
      assert.equal(res.body, '');
    });

    it('P7 CSP 只在 /settings，/ 没有，旧 /sessions 只有兼容跳转', async () => {
      const settings = await request(port, { method: 'GET', path: '/settings' });
      const csp = headerText(settings.headers, 'content-security-policy');
      assert.match(csp, /default-src 'self'/, '/settings CSP');
      assert.match(csp, /form-action 'self'/, '/settings CSP form-action');
      const index = await request(port, { method: 'GET', path: '/' });
      assert.equal(index.headers['content-security-policy'], undefined, '/ 不应有 CSP');
      const legacy = await request(port, { method: 'GET', path: '/sessions' });
      assert.equal(legacy.status, 302);
      assert.equal(legacy.headers['content-security-policy'], undefined, '跳转响应不需要 CSP');
    });

    it('P8 静态资源 MIME：css / js / 直达 html', async () => {
      const css = await request(port, { method: 'GET', path: '/console.css' });
      assert.equal(css.status, 200);
      assert.match(css.headers['content-type'] ?? '', /^text\/css/);
      assert.equal(css.headers['x-content-type-options'], 'nosniff');

      const js = await request(port, { method: 'GET', path: '/console.js' });
      assert.equal(js.status, 200);
      assert.match(js.headers['content-type'] ?? '', /^text\/javascript/);
      assert.equal(js.body.includes('innerHTML'), false, 'console.js 不得用 innerHTML');

      const html = await request(port, { method: 'GET', path: '/settings.html' });
      assert.equal(html.status, 200);
      assert.match(html.headers['content-type'] ?? '', /^text\/html/);
    });

    it('P9 白名单外扩展名/仓库文件一律 404（含 /config.json —— F2 端到端）', async () => {
      for (const pathname of ['/console.ts', '/config.json', '/package.json']) {
        const res = await request(port, { method: 'GET', path: pathname });
        assert.equal(res.status, 404, `${pathname} 应 404`);
        assert.deepEqual(asJson(res), { error: 'not found', path: pathname }, `${pathname} 404 形状`);
        assert.equal(res.body.includes('"name": "@synaptex/cli"'), false, `${pathname} 不得回泄 package.json`);
        assert.equal(res.body.includes('"version"'), false, `${pathname} 不得回泄仓库文件内容`);
      }
    });

    it('P10 防穿越双重编码 /%252e%252e/package.json → 404 且不回泄', async () => {
      const res = await request(port, { method: 'GET', path: '/%252e%252e/package.json' });
      assert.equal(res.status, 404);
      assert.equal(res.body.includes('"name": "@synaptex/cli"'), false);
    });
  });

  describe('C CSRF / Origin（真实服务，写接口）', () => {
    const noopBody = JSON.stringify({
      baseUrl: 'https://llm.moontontech.net/v1',
      model: 'deepseek-flash',
      apiKeyEnv: KEY_ENV,
      reasoningEffort: 'auto',
    });

    it('C1 三条件齐（Origin 同端口 127.0.0.1）→ 200 且请求真的到达门面', async () => {
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/llm',
        headers: writeHeaders({ origin: `http://127.0.0.1:${port}` }),
        body: noopBody,
      });
      assert.equal(res.status, 200, res.body);
      const body = asJson(res);
      assert.equal(body.applied, true, `未到达门面：${res.body}`);
      assert.equal(typeof body.digest, 'string');
      assert.equal(res.body.includes('EFORBIDDEN'), false);
    });

    it('C2 合法 Origin 三写法（127.0.0.1 / localhost / [::1]）都 → 200', async () => {
      for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]) {
        const res = await request(port, {
          method: 'PUT',
          path: '/api/settings/llm',
          headers: writeHeaders({ origin }),
          body: noopBody,
        });
        assert.equal(res.status, 200, `${origin} 应放行（响应：${res.body}）`);
      }
    });

    it('C3 Origin 缺省放行、Content-Type 带 charset 也放行', async () => {
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/llm',
        headers: { 'content-type': 'application/json; charset=utf-8', 'x-synaptex-request': '1' },
        body: noopBody,
      });
      assert.equal(res.status, 200, res.body);
    });

    it('C4 缺 Content-Type / 缺自定义头 / 非 JSON CT 一律 403 EFORBIDDEN（无 fields）', async () => {
      const cases: Array<[string, Record<string, string>]> = [
        ['缺 Content-Type', { 'x-synaptex-request': '1' }],
        ['缺 X-Synaptex-Request', { 'content-type': 'application/json' }],
        ['CT=text/plain', { 'content-type': 'text/plain', 'x-synaptex-request': '1' }],
        ['X-Synaptex-Request=0', { 'content-type': 'application/json', 'x-synaptex-request': '0' }],
      ];
      for (const [label, headers] of cases) {
        const res = await request(port, { method: 'PUT', path: '/api/settings/llm', headers, body: noopBody });
        assert.equal(res.status, 403, label);
        const body = asJson(res);
        assert.equal(body.error.code, 'EFORBIDDEN', label);
        assert.equal('fields' in body.error, false, `${label} 不应带 fields`);
      }
    });

    it('C5 Origin 七种非法形态一律 403 且门面/密钥/磁盘未受影响', async () => {
      assert.equal(started.service.llm.view().keyConfigured, false, '前置：初始无密钥');
      const fileBefore = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
      const origins: Array<[string, string]> = [
        ['null', 'null'],
        ['其它端口', `http://127.0.0.1:${port + 1}`],
        ['https 同端口', `https://127.0.0.1:${port}`],
        ['外域', 'http://evil.example'],
        ['端口段混域名', `http://127.0.0.1:${port}.evil.com`],
        ['userinfo', `http://u:p@127.0.0.1:${port}`],
        ['file scheme', 'file:///etc/passwd'],
      ];
      for (const [label, origin] of origins) {
        // body 里带 canary：若守卫失败把请求读进来并落盘，后面 keyConfigured 会变 true。
        const attack = JSON.stringify({
          baseUrl: 'https://llm.moontontech.net/v1',
          model: 'deepseek-flash',
          apiKeyEnv: KEY_ENV,
          reasoningEffort: 'auto',
          apiKey: CANARY,
        });
        const res = await request(port, {
          method: 'PUT',
          path: '/api/settings/llm',
          headers: writeHeaders({ origin }),
          body: attack,
        });
        assert.equal(res.status, 403, `${label} 应 403`);
        assert.equal(asJson(res).error.code, 'EFORBIDDEN', label);
        assert.equal(res.body.includes(CANARY), false, `${label} 响应不得回显请求体`);
      }
      assert.equal(started.service.llm.view().keyConfigured, false, '403 攻击不得写入密钥');
      const fileAfter = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
      assert.equal(fileAfter, fileBefore, '403 攻击不得改动 config.json');
    });

    it('C6 既有 3 个 POST 不带任何新头：行为与原来一致（不被 CSRF 波及）', async () => {
      const search = await request(port, {
        method: 'POST',
        path: '/api/search',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '章节' }),
      });
      assert.equal(search.status, 200, search.body);

      const answer = await request(port, {
        method: 'POST',
        path: '/api/answer',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '章节' }),
      });
      // 本场景 createAnswer 返回 undefined → 既有 503 **字符串体**（说明请求真的进了旧处理器，没被 CSRF 拦）。
      assert.equal(answer.status, 503, answer.body);
      assert.deepEqual(asJson(answer), { error: 'LLM answer is not configured' });

      const feedback = await request(port, {
        method: 'POST',
        path: '/api/feedback',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ usedIds: [] }),
      });
      // 数据目录里没有 index.db → 既有 503 字符串体（同上：旧路由自己的语义，不是 EFORBIDDEN）。
      assert.equal(feedback.status, 503, feedback.body);
      assert.deepEqual(asJson(feedback), { error: 'index is not built; feedback unavailable' });
    });

    it('C7 OPTIONS 写接口 → 405 + allow，且无 CORS 头', async () => {
      const res = await request(port, {
        method: 'OPTIONS',
        path: '/api/settings/llm',
        headers: { origin: `http://127.0.0.1:${port}`, 'access-control-request-method': 'PUT' },
      });
      assert.equal(res.status, 405);
      assert.equal(res.headers.allow, 'GET, PUT');
      assert.equal(res.headers['access-control-allow-origin'], undefined);
    });
  });

  describe('O overview（真实端口 / 路径 / 与 view 一致 / 探测失败）', () => {
    it('O1 overview 的端口、路径、llm/openviking/index 与实时 view 逐项一致', async () => {
      const res = await request(port, { method: 'GET', path: '/api/settings/overview' });
      assert.equal(res.status, 200, res.body);
      const body = asJson(res);
      const llmView = started.service.llm.view();
      const sourcesView = started.service.sources.view();

      assert.equal(body.server.port, started.service.port);
      assert.equal(body.server.host, '127.0.0.1');
      assert.equal(body.server.url, `http://127.0.0.1:${port}`);
      assert.equal(body.dataDir, started.service.dataDir);
      assert.equal(body.version, PACKAGE_VERSION);
      assert.ok(typeof body.uptimeMs === 'number' && body.uptimeMs >= 0, 'uptimeMs 必须是非负数');

      assert.deepEqual(body.paths, {
        config: path.join(started.dir, 'config.json'),
        index: path.join(started.dir, 'index.db'),
        dshProfile: path.join(started.dir, 'dsh-profile'),
        logs: path.join(started.dir, 'logs'),
      });

      assert.equal(body.config.digest, started.service.settings.snapshot().digest);
      assert.equal(typeof body.config.valid, 'boolean');
      assert.deepEqual(body.config.invalid, []);

      assert.equal(body.llm.model, llmView.model);
      assert.equal(body.llm.baseUrl, llmView.baseUrl);
      assert.equal(body.llm.reasoningEffort, llmView.reasoningEffort);
      assert.equal(body.llm.keyConfigured, llmView.keyConfigured);
      assert.equal(body.llm.keySource, llmView.keySource);
      assert.equal(body.llm.answerAvailable, false, '本场景 answer 关闭');
      assert.deepEqual(body.llm.availableReasoningEfforts, [...llmView.availableReasoningEfforts]);
      assert.equal(body.llm.availableReasoningEffortsSource, llmView.availableReasoningEffortsSource);

      assert.equal(body.openviking.mode, sourcesView.mode);
      assert.equal(body.openviking.baseUrl, sourcesView.openviking.baseUrl);
      assert.equal(body.openviking.kbUri, sourcesView.openviking.kbUri);
      assert.equal(body.openviking.project, sourcesView.openviking.project);
      assert.equal(body.openviking.sourceCount, sourcesView.sources.length);
      assert.equal(
        body.openviking.enabledCount,
        sourcesView.sources.filter((source) => source.enabled).length,
      );
      assert.equal('defaultProject' in body.openviking, sourcesView.defaultProject !== undefined);
      assert.deepEqual(body.openviking.warnings, [...sourcesView.warnings]);

      // index 段必须来自 sources.view()（D6），不是 HTTP 层自己数出来的。
      assert.deepEqual(body.index, {
        built: sourcesView.index.built,
        documents: sourcesView.index.total.documents,
        sections: sourcesView.index.total.sections,
        bySource: sourcesView.index.bySource,
      });

      assert.deepEqual(body.sessions, { supported: false, reason: 'coming in Phase 3' });
      assert.equal(body.tray.supported, false);
      assert.equal(typeof body.tray.reason, 'string');
      assert.equal('connectivity' in body.openviking, false, '默认不得探测/伪造连通性');
      assert.equal(body.stats.retrieval.count, 0);
      assert.deepEqual(Object.keys(body.stats.feedback).sort(), ['count', 'negative', 'withQuery']);
    });

    it('O2 POST /api/settings/overview → 405 + allow:GET', async () => {
      const res = await request(port, { method: 'POST', path: '/api/settings/overview' });
      assert.equal(res.status, 405);
      assert.equal(res.headers.allow, 'GET');
    });
  });

  describe('L LLM 设置（真实落盘 + 热应用 + 失败不改文件）', () => {
    let digest = '';

    async function currentDigest(): Promise<string> {
      const res = await request(port, { method: 'GET', path: '/api/settings/overview' });
      return asJson(res).config.digest as string;
    }

    it('L1 GET 视图无密钥字段、无 sk- 字面量，初始 keyConfigured=false', async () => {
      const res = await request(port, { method: 'GET', path: '/api/settings/llm' });
      assert.equal(res.status, 200);
      const view = asJson(res);
      assert.equal('apiKey' in view, false, '视图不得有 apiKey 字段');
      assert.equal(res.body.includes('sk-'), false);
      assert.equal(view.keyConfigured, false);
      assert.equal(typeof view.availableReasoningEffortsSource, 'string');
    });

    it('L2 PUT 真实落盘 + 视图反映 + 热应用重建组件（gateways +1）', async () => {
      const beforeGateways = started.gateways.length;
      const beforeDigest = await currentDigest();
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/llm',
        headers: writeHeaders(),
        body: JSON.stringify({
          baseUrl: 'https://llm.example.com/indep',
          api: 'chat-completions',
          model: 'deepseek-chat-indep',
          reasoningEffort: 'high',
          apiKeyEnv: KEY_ENV,
          expectedDigest: beforeDigest,
        }),
      });
      assert.equal(res.status, 200, res.body);
      const saved = asJson(res);
      assert.equal(saved.applied, true);
      assert.equal(saved.noop, false);
      assert.equal(saved.changed.includes('llm.model'), true, `changed=${saved.changed}`);
      assert.equal(saved.changed.includes('llm.reasoningEffort'), true, `changed=${saved.changed}`);
      assert.equal(started.gateways.length, beforeGateways + 1, '热应用必须重建 gateway');

      const disk = readFileSync(configPath, 'utf8');
      assert.match(disk, /"model"\s*:\s*"deepseek-chat-indep"/, 'config.json 必须落盘新 model');
      assert.match(disk, /"reasoningEffort"\s*:\s*"high"/, 'config.json 必须落盘新档位');
      assert.match(disk, /"baseUrl"\s*:\s*"https:\/\/llm\.example\.com\/indep"/, 'config.json 必须落盘新 baseUrl');

      const view = started.service.llm.view();
      assert.equal(view.baseUrl, 'https://llm.example.com/indep');
      assert.equal(view.model, 'deepseek-chat-indep');
      assert.equal(view.reasoningEffort, 'high');
      digest = saved.digest as string;
      assert.equal(digest, await currentDigest(), '返回的 digest 必须等于下一次读到的乐观锁值');
    });

    it('L3 PUT 带 apiKey canary：落盘文件/响应/视图都不含明文', async () => {
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/llm',
        headers: writeHeaders(),
        body: JSON.stringify({
          baseUrl: 'https://llm.example.com/indep',
          model: 'deepseek-chat-indep',
          reasoningEffort: 'high',
          apiKeyEnv: KEY_ENV,
          apiKey: CANARY,
          expectedDigest: digest,
        }),
      });
      assert.equal(res.status, 200, res.body);
      assert.equal(res.body.includes(CANARY), false, '响应不得回显密钥');

      const disk = readFileSync(configPath, 'utf8');
      assert.equal(disk.includes(CANARY), false, 'config.json 不得含明文密钥');
      assert.match(disk, /"apiKeyEnv"\s*:\s*"SYNAPTEX_INDEP_KEY"/, '只应落盘 env 名');

      const view = started.service.llm.view();
      assert.equal(view.keyConfigured, true, '密钥应真实写入（内存 SecretStore）');
      digest = asJson(res).digest as string;

      const get = await request(port, { method: 'GET', path: '/api/settings/llm' });
      assert.equal(get.body.includes(CANARY), false);
      assert.equal('apiKey' in asJson(get), false);
    });

    it('L3b PUT clearKey:true 并进保存路径 → 视图 keyConfigured 回到 false', async () => {
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/llm',
        headers: writeHeaders(),
        body: JSON.stringify({
          baseUrl: 'https://llm.example.com/indep',
          model: 'deepseek-chat-indep',
          reasoningEffort: 'high',
          apiKeyEnv: KEY_ENV,
          clearKey: true,
          expectedDigest: digest,
        }),
      });
      assert.equal(res.status, 200, res.body);
      assert.equal(started.service.llm.view().keyConfigured, false, 'clearKey 必须真的清除密钥');
      assert.equal(res.body.includes(CANARY), false);
      digest = asJson(res).digest as string;
      // 清完再存回去，供后续「文件不变」用例保持「已配置」这一无关变量稳定。
      const restore = await request(port, {
        method: 'PUT',
        path: '/api/settings/llm',
        headers: writeHeaders(),
        body: JSON.stringify({
          baseUrl: 'https://llm.example.com/indep',
          model: 'deepseek-chat-indep',
          reasoningEffort: 'high',
          apiKeyEnv: KEY_ENV,
          expectedDigest: digest,
        }),
      });
      assert.equal(restore.status, 200, restore.body);
      digest = asJson(restore).digest as string;
    });

    it('L4 非法档位 → 400 + fields[0].path=llm.reasoningEffort，文件逐字不变', async () => {
      const before = readFileSync(configPath, 'utf8');
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/llm',
        headers: writeHeaders(),
        body: JSON.stringify({
          baseUrl: 'https://llm.example.com/indep',
          model: 'deepseek-chat-indep',
          reasoningEffort: 'ultra',
          apiKeyEnv: KEY_ENV,
          expectedDigest: digest,
        }),
      });
      assert.equal(res.status, 400, res.body);
      const body = asJson(res);
      assert.equal(body.error.code, 'EINVALID');
      assert.equal(body.error.fields[0].path, 'llm.reasoningEffort');
      assert.equal(readFileSync(configPath, 'utf8'), before, '400 之后 config.json 必须逐字不变');
    });

    it('L5 过期 expectedDigest → 409 ECONFLICT，文件逐字不变', async () => {
      const before = readFileSync(configPath, 'utf8');
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/llm',
        headers: writeHeaders(),
        body: JSON.stringify({
          baseUrl: 'https://llm.example.com/stale',
          model: 'deepseek-flash',
          reasoningEffort: 'low',
          apiKeyEnv: KEY_ENV,
          expectedDigest: 'stale-digest-not-current',
        }),
      });
      assert.equal(res.status, 409, res.body);
      assert.equal(asJson(res).error.code, 'ECONFLICT');
      assert.equal(readFileSync(configPath, 'utf8'), before);
    });

    it('L6 未知字段 → 400 且门面未被应用（文件与组件都不变）', async () => {
      const beforeFile = readFileSync(configPath, 'utf8');
      const beforeGateways = started.gateways.length;
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/llm',
        headers: writeHeaders(),
        body: JSON.stringify({ nope: 1 }),
      });
      assert.equal(res.status, 400, res.body);
      const body = asJson(res);
      assert.equal(body.error.fields[0].path, 'nope');
      assert.equal(readFileSync(configPath, 'utf8'), beforeFile);
      assert.equal(started.gateways.length, beforeGateways);
    });

    it('L7 test 未知字段 → 400 且文件不变（门面零调用见 Z2）', async () => {
      const before = readFileSync(configPath, 'utf8');
      const res = await request(port, {
        method: 'POST',
        path: '/api/settings/llm/test',
        headers: writeHeaders(),
        body: JSON.stringify({ foo: 1 }),
      });
      assert.equal(res.status, 400, res.body);
      assert.equal(asJson(res).error.fields[0].path, 'foo');
      assert.equal(readFileSync(configPath, 'utf8'), before);
    });
  });

  describe('S OpenViking 源设置（单源/多源落盘形状 + 不可达测试 + 未知源重建）', () => {
    it('S1 PUT 单源 → 落盘 openviking、删掉 sources/defaultProject、requiresIndexRebuild=true', async () => {
      const view = asJson(await request(port, { method: 'GET', path: '/api/settings/sources' }));
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/sources',
        headers: writeHeaders(),
        body: JSON.stringify({
          mode: 'single',
          openviking: { baseUrl: DEAD_BASE, kbUri: 'viking://resources/indep', project: 'indep-proj' },
          expectedDigest: view.digest,
        }),
      });
      assert.equal(res.status, 200, res.body);
      const saved = asJson(res);
      assert.equal(saved.requiresIndexRebuild, true, 'project 变更必须要求重建索引');

      const disk = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      assert.deepEqual(disk.openviking, {
        baseUrl: DEAD_BASE,
        kbUri: 'viking://resources/indep',
        project: 'indep-proj',
      });
      assert.equal('sources' in disk, false, 'single 模式必须删掉 sources');
      assert.equal('defaultProject' in disk, false, 'single 模式必须删掉 defaultProject');
      assert.equal(started.service.sources.view().mode, 'single');
    });

    it('S2 PUT 多源 → 落盘 2 条（保留 openviking）、requiresIndexRebuild=true、索引行未索引', async () => {
      const view = asJson(await request(port, { method: 'GET', path: '/api/settings/sources' }));
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/sources',
        headers: writeHeaders(),
        body: JSON.stringify({
          mode: 'multi',
          sources: [
            {
              id: 'indep-a',
              baseUrl: DEAD_BASE,
              kbUri: 'viking://resources/indep-a',
              project: 'proj-indep-a',
              scope: 'project',
              enabled: true,
            },
            {
              id: 'indep-b',
              baseUrl: DEAD_BASE,
              kbUri: 'viking://resources/indep-b',
              project: 'proj-indep-b',
              scope: 'global',
              enabled: false,
            },
          ],
          defaultProject: 'proj-indep-a',
          expectedDigest: view.digest,
        }),
      });
      assert.equal(res.status, 200, res.body);
      assert.equal(asJson(res).requiresIndexRebuild, true);

      const disk = JSON.parse(readFileSync(configPath, 'utf8')) as {
        openviking?: unknown;
        sources?: Array<{ id: string; enabled: boolean }>;
        defaultProject?: string;
      };
      assert.equal(Array.isArray(disk.sources), true);
      assert.equal(disk.sources?.length, 2);
      assert.deepEqual(disk.sources?.map((source) => [source.id, source.enabled]), [
        ['indep-a', true],
        ['indep-b', false],
      ]);
      // multi 模式保留 legacy openviking（仅兼容保留，不参与检索）。
      assert.deepEqual(disk.openviking, {
        baseUrl: DEAD_BASE,
        kbUri: 'viking://resources/indep',
        project: 'indep-proj',
      });
      assert.equal(disk.defaultProject, 'proj-indep-a');

      const viewAfter = started.service.sources.view();
      assert.equal(viewAfter.mode, 'multi');
      assert.equal(viewAfter.index.built, false, '未重建前索引不应有数据');
      assert.equal(viewAfter.index.bySource.length, 2);
      for (const row of viewAfter.index.bySource) {
        assert.equal(row.configured, true, `${row.id} 应在配置里`);
        assert.equal(row.indexed, false, `${row.id} 不应有索引行`);
      }
      assert.equal(
        viewAfter.warnings.some((line) => line.includes('多源模式已启用')),
        true,
        '多源模式必须有兼容告警',
      );
    });

    it('S2b PUT sources 非法 mode → 400 EINVALID + fields[0].path=mode，文件不变', async () => {
      const before = readFileSync(configPath, 'utf8');
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/sources',
        headers: writeHeaders(),
        body: JSON.stringify({ mode: 'bogus' }),
      });
      assert.equal(res.status, 400, res.body);
      const body = asJson(res);
      assert.equal(body.error.code, 'EINVALID');
      assert.equal(body.error.fields[0].path, 'mode');
      assert.equal(readFileSync(configPath, 'utf8'), before);
    });

    it('S3 POST sources/test 对不可达 baseUrl → 200 + ok:false + error（不发外网）', async () => {
      const res = await request(port, {
        method: 'POST',
        path: '/api/settings/sources/test',
        headers: writeHeaders(),
        body: JSON.stringify({ source: { baseUrl: DEAD_BASE, kbUri: 'viking://resources/indep-a' }, timeoutMs: 2000 }),
      });
      assert.equal(res.status, 200, res.body);
      const body = asJson(res);
      assert.equal(body.ok, false, '不可达必须 ok:false');
      assert.equal(typeof body.error, 'string');
      assert.ok(body.error.length > 0, 'error 必须给出可读原因');
      assert.equal(body.baseUrl, DEAD_BASE, 'baseUrl 已脱敏且不含 userinfo/path');
      assert.equal(body.kbReachable, false);
      assert.ok(typeof body.latencyMs === 'number' && body.latencyMs >= 0);
    });

    it('S4 POST /api/index/rebuild 未知 sourceId → 400 且没有发生重建', async () => {
      const res = await request(port, {
        method: 'POST',
        path: '/api/index/rebuild',
        headers: writeHeaders(),
        body: JSON.stringify({ sourceId: 'indep-unknown' }),
      });
      assert.equal(res.status, 400, res.body);
      const body = asJson(res);
      assert.equal(body.error.code, 'EINVALID');
      assert.equal(body.error.fields[0].path, 'sourceId');
      assert.equal(started.service.sources.view().index.built, false, '400 之后索引仍应未建');
    });

    it('S5 PUT sources 过期 digest → 409 且文件逐字不变', async () => {
      const before = readFileSync(configPath, 'utf8');
      const res = await request(port, {
        method: 'PUT',
        path: '/api/settings/sources',
        headers: writeHeaders(),
        body: JSON.stringify({ mode: 'single', openviking: { baseUrl: DEAD_BASE, kbUri: 'viking://x', project: 'p' }, expectedDigest: 'stale' }),
      });
      assert.equal(res.status, 409, res.body);
      assert.equal(asJson(res).error.code, 'ECONFLICT');
      assert.equal(readFileSync(configPath, 'utf8'), before);
    });

    it('S6 overview?probe=1 探测失败仍 200，且不回显临时目录/异常原文', async () => {
      const res = await request(port, { method: 'GET', path: '/api/settings/overview?probe=1' });
      assert.equal(res.status, 200, res.body);
      const body = asJson(res);
      const connectivity = body.openviking.connectivity as { ok: boolean; latencyMs: number; kbReachable: boolean; error?: string };
      assert.equal(connectivity.ok, false, '不可达源必须 ok:false');
      assert.equal(connectivity.kbReachable, false);
      assert.equal(typeof connectivity.error, 'string');
      // 概览明确提供 dataDir 和 paths，其他字段（包括探测异常）不能携带这些路径。
      const { dataDir, paths, ...diagnostics } = body;
      assert.equal(dataDir, started.dir);
      assert.equal(paths.config, path.join(started.dir, 'config.json'));
      const output = JSON.stringify(diagnostics);
      assert.equal(output.includes(JSON.stringify(started.dir).slice(1, -1)), false, '诊断信息不得含 dataDir');
      assert.equal(output.includes('\\n    at '), false, '诊断信息不得含堆栈');
    });
  });

  describe('X 安全汇总（canary / 危险 API / CORS）', () => {
    it('X1 config.json 全文无 canary、无明文 apiKey 字段', () => {
      const text = readFileSync(configPath, 'utf8');
      assert.equal(text.includes(CANARY), false);
      assert.equal(/"apiKey"\s*:/.test(text), false, 'config.json 不得有 apiKey 键（只允许 apiKeyEnv）');
    });

    it('X2 服务日志全量（access log + info + error）无 canary / 无 sk-', () => {
      const text = started.logs.join('\n');
      assert.ok(text.length > 0, '应至少抓到启动日志（否则本断言是空转）');
      assert.equal(text.includes(CANARY), false, `日志泄漏 canary：\n${text}`);
      assert.equal(text.includes('sk-'), false, `日志出现 sk- 前缀：\n${text}`);
    });

    it('X3 本次所有响应体无 canary', () => {
      assert.ok(seenBodies.length > 30, `响应样本太少（${seenBodies.length}），断言可能是空转`);
      for (const body of seenBodies) {
        assert.equal(body.includes(CANARY), false, '任何响应都不得含 canary');
      }
    });

    it('X4 web/ 静态扫描：无危险 DOM/执行 API、无存储、无 sk- 字面量', () => {
      const banned = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'new Function'];
      for (const file of ['index.html', 'settings.html', 'console.js', 'console.css']) {
        const text = readWebFile(file);
        for (const needle of banned) {
          assert.equal(text.includes(needle), false, `${file} 不应含 ${needle}`);
        }
        assert.equal(/eval\s*\(/.test(text), false, `${file} 不应含 eval(`);
        assert.equal(/localStorage|sessionStorage/.test(text), false, `${file} 不应含浏览器存储`);
        assert.equal(/console\.(log|warn|error|info)/.test(text), false, `${file} 不应直接写控制台`);
        assert.equal(/sk-/.test(text), false, `${file} 不应含密钥字面量`);
      }
    });

    it('X5 所有响应都不带 access-control-* 头', () => {
      assert.deepEqual(corsViolations, []);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 索引不可读的降级口径（D6）：overview 的 index 段与 warnings 必须原样来自 `sources.view()`。
//
// 现状（T9 更新）：R-48 修复后，**真实运行期损坏 index.db 不再崩溃**——`startService` 的
// `readIndexStore()` 把 `index.current()` 的异常降级成「无索引」（一条日志），`src/server/http.ts`
// 的 `currentOptions()` 再加一层回归护栏，所以请求不会把 `ERR_SQLITE_ERROR` 抛成未捕获异常。
// 那条真实链路由 `tests/service-corrupt-index.test.ts`（C1-C9）端到端覆盖；
// 本组仍只覆盖 HTTP 层这一段：「视图怎么报，overview 就怎么透传」（用 fake 门面注入降级视图）。
// ─────────────────────────────────────────────────────────────────────────────

describe('T5 独立端到端：视图降级时 overview 如实透传（不 500、不造假）', () => {
  const calls = { shutdown: 0 };
  const logs: string[] = [];
  const servers: http.Server[] = [];
  let port = 0;
  let viewOverride: SourcesView | undefined;

  function degradedView(): SourcesView {
    return {
      ...SOURCES_VIEW,
      index: { built: false, total: { documents: 0, sections: 0 }, bySource: [] },
      warnings: ['索引状态不可读：file is not a database'],
    };
  }

  const fakeSources: SourcesSettings = {
    view: () => viewOverride ?? SOURCES_VIEW,
    async save() {
      return SOURCES_SAVE_RESULT;
    },
    async test() {
      return SOURCES_TEST_RESULT;
    },
    async rebuild() {
      return REBUILD_RESULT;
    },
  };

  const deps: HttpConsoleDeps = {
    settings: { snapshot: () => ({ digest: 'digest-degraded', invalid: [], exists: true }) },
    llm: {
      view: () => LLM_VIEW,
      async save() {
        return SAVE_RESULT;
      },
      async clearKey() {
        return SAVE_RESULT;
      },
      async test() {
        return { ok: false, latencyMs: 1, model: 'deepseek-flash' };
      },
    },
    sources: fakeSources,
    dataDir: path.join(WORKSPACE_ROOT, '.tmp', 'tests', 't5-indep-degraded-data'),
    startedAt: Date.now(),
    shutdown: () => {
      calls.shutdown += 1;
    },
    log: (line) => {
      logs.push(line);
    },
  };

  before(async () => {
    const server = createHttpServer({ gateway: emptyGateway, config: makeConfig(), console: deps });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    for (const server of servers) {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    }
  });

  it('R1 视图 built=false + 告警 → overview 200，index 段与 warnings 原样透传', async () => {
    viewOverride = degradedView();
    try {
      const res = await request(port, { method: 'GET', path: '/api/settings/overview' });
      assert.equal(res.status, 200, res.body);
      const body = asJson(res);
      assert.deepEqual(body.index, {
        built: false,
        documents: 0,
        sections: 0,
        bySource: [],
      });
      assert.deepEqual(body.openviking.warnings, ['索引状态不可读：file is not a database']);
      assert.equal(body.stats.retrieval.count, 0);
      assert.equal(body.stats.retrieval.p50, null);
      assert.equal(body.stats.feedback.count, 0);
    } finally {
      viewOverride = undefined;
    }
  });

  it('R2 同一服务下 GET sources 200 且告警逐字保留（视图不吞自己的 warning）', async () => {
    viewOverride = degradedView();
    try {
      const res = await request(port, { method: 'GET', path: '/api/settings/sources' });
      assert.equal(res.status, 200, res.body);
      assert.deepEqual(asJson(res).warnings, ['索引状态不可读：file is not a database']);
    } finally {
      viewOverride = undefined;
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// shutdown：真实锁文件 + 真实端口释放
// ─────────────────────────────────────────────────────────────────────────────

describe('T5 独立端到端：POST /api/shutdown（真实关闭）', () => {
  let started: Started;
  let port = 0;
  let lockPath = '';

  before(async () => {
    // 默认 lockFile（`<dataDir>/synaptex.lock`）——要断言关闭后锁文件真的被释放。
    started = await startForTest('t5-indep-shutdown-', { defaultLockFile: true });
    port = started.service.port;
    lockPath = path.join(started.dir, 'synaptex.lock');
  });

  after(async () => {
    try {
      await started.service.close();
    } finally {
      cleanupTempDir(started.dir);
    }
  });

  it('D1 启动即持锁；缺 CSRF 头 → 403 且服务仍在', async () => {
    assert.equal(existsSync(lockPath), true, '启动后应持有单实例锁');
    const res = await request(port, {
      method: 'POST',
      path: '/api/shutdown',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 403);
    assert.equal(asJson(res).error.code, 'EFORBIDDEN');

    const alive = await request(port, { method: 'GET', path: '/api/settings/overview' });
    assert.equal(alive.status, 200, '403 之后服务必须仍在');
    assert.equal(await canConnect(port), true, '403 之后端口必须仍可连');
  });

  it('D2 三条件齐 → 202；2s 内端口不可连且锁文件消失', async () => {
    const res = await request(port, {
      method: 'POST',
      path: '/api/shutdown',
      headers: writeHeaders(),
      body: '{}',
    });
    assert.equal(res.status, 202, res.body);
    assert.deepEqual(asJson(res), { ok: true, closing: true });

    await waitForAsync(
      async () => (await canConnect(port)) === false && !existsSync(lockPath),
      '端口不可连 + 锁文件消失',
    );
    assert.equal(await canConnect(port), false, '关闭后端口必须拒绝连接');
    assert.equal(existsSync(lockPath), false, '关闭后锁文件必须消失');
    assert.equal(started.service.server.listening, false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 记录式门面：白名单 400 的「门面零调用」与探测异常脱敏（D5 / F5）
// ─────────────────────────────────────────────────────────────────────────────

const LLM_VIEW: LlmSettingsView = {
  baseUrl: 'https://llm.example.com/v1',
  api: 'chat-completions',
  model: 'deepseek-flash',
  reasoningEffort: 'auto',
  apiKeyEnv: 'SYNAPTEX_FAKE_KEY',
  keyConfigured: false,
  keySource: 'none',
  availableReasoningEfforts: ['off', 'low', 'medium', 'high'],
  availableReasoningEffortsSource: 'catalog',
  answer: { mode: 'auto', candidateTopK: 15, timeoutMs: 30000, citationCheck: 'heuristic' },
};

const SAVE_RESULT: LlmSettingsSaveResult = {
  applied: true,
  noop: false,
  changed: ['llm.model'],
  diff: { changed: [], truncated: false },
  digest: 'digest-fake-next',
  disposeTimedOut: false,
  keySource: 'none',
  availableReasoningEfforts: ['off', 'low', 'medium', 'high'],
};

const SOURCES_VIEW: SourcesView = {
  mode: 'single',
  openviking: { baseUrl: DEAD_BASE, kbUri: 'viking://resources/fake', project: 'fake-proj' },
  sources: [
    {
      id: 'default',
      baseUrl: DEAD_BASE,
      kbUri: 'viking://resources/fake',
      project: 'fake-proj',
      scope: 'project',
      enabled: true,
    },
  ],
  defaultProject: 'fake-proj',
  index: { built: false, total: { documents: 0, sections: 0 }, bySource: [] },
  digest: 'digest-fake-sources',
  warnings: [],
};

const SOURCES_SAVE_RESULT: SourcesSaveResult = {
  applied: true,
  noop: false,
  changed: ['openviking'],
  diff: { changed: [], truncated: false },
  digest: 'digest-fake-sources-next',
  disposeTimedOut: false,
  requiresIndexRebuild: false,
  view: SOURCES_VIEW,
};

const SOURCES_TEST_RESULT: SourcesTestResult = {
  ok: false,
  latencyMs: 2,
  baseUrl: DEAD_BASE,
  kbUri: 'viking://resources/fake',
  kbReachable: false,
  error: '连接被拒绝',
};

const REBUILD_RESULT: SourcesRebuildResult = {
  ok: true,
  multi: false,
  enabledCount: 1,
  sources: [],
  totals: { total: 0, indexed: 0, skipped: 0, removed: 0, failed: 0 },
  prune: 'done',
  prunedDocuments: 0,
  errors: [],
  created: false,
  elapsedMs: 1,
  sectionsVisible: true,
};

describe('T5 独立端到端：记录式门面（门面零调用 / 探测脱敏 / 503 / 405）', () => {
  const calls = {
    llmSave: 0,
    llmTest: 0,
    sourcesSave: 0,
    sourcesTest: 0,
    rebuild: 0,
    shutdown: 0,
  };
  const logs: string[] = [];
  let throwOnProbe = false;

  const fakeLlm: LlmSettings = {
    view: () => LLM_VIEW,
    async save() {
      calls.llmSave += 1;
      return SAVE_RESULT;
    },
    async clearKey() {
      calls.llmSave += 1;
      return SAVE_RESULT;
    },
    async test() {
      calls.llmTest += 1;
      return { ok: false, latencyMs: 1, model: 'deepseek-flash', detail: '假门面：连接失败' };
    },
  };

  const fakeSources: SourcesSettings = {
    view: () => SOURCES_VIEW,
    async save() {
      calls.sourcesSave += 1;
      return SOURCES_SAVE_RESULT;
    },
    async test() {
      calls.sourcesTest += 1;
      if (throwOnProbe) throw new Error('boom D:\\secret\\indep\\config.json');
      return SOURCES_TEST_RESULT;
    },
    async rebuild() {
      calls.rebuild += 1;
      return REBUILD_RESULT;
    },
  };

  function makeDeps(): HttpConsoleDeps {
    return {
      settings: { snapshot: () => ({ digest: 'digest-fake-config', invalid: [], exists: true }) },
      llm: fakeLlm,
      sources: fakeSources,
      // 只用于展示：本组不落盘，也不会创建这个目录。
      dataDir: path.join(WORKSPACE_ROOT, '.tmp', 'tests', 't5-indep-fake-data'),
      startedAt: Date.now() - 1000,
      shutdown: () => {
        calls.shutdown += 1;
      },
      log: (line) => {
        logs.push(line);
      },
    };
  }

  const servers: http.Server[] = [];
  let port = 0;
  let portNoConsole = 0;

  async function listen(server: http.Server): Promise<number> {
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    return (server.address() as AddressInfo).port;
  }

  before(async () => {
    const config = makeConfig();
    port = await listen(createHttpServer({ gateway: emptyGateway, config, console: makeDeps() }));
    portNoConsole = await listen(createHttpServer({ gateway: emptyGateway, config }));
  });

  after(async () => {
    for (const server of servers) {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    }
  });

  it('Z1 PUT llm 未知字段 → 400 且 save 零调用', async () => {
    const res = await request(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders(),
      body: JSON.stringify({ nope: 1 }),
    });
    assert.equal(res.status, 400, res.body);
    assert.equal(calls.llmSave, 0);
  });

  it('Z2 POST llm/test 未知字段 → 400 且 test 零调用', async () => {
    const res = await request(port, {
      method: 'POST',
      path: '/api/settings/llm/test',
      headers: writeHeaders(),
      body: JSON.stringify({ answer: {} }),
    });
    assert.equal(res.status, 400, res.body);
    assert.equal(asJson(res).error.fields[0].path, 'answer');
    assert.equal(calls.llmTest, 0);
  });

  it('Z3 POST rebuild 未知字段 → 400 且 rebuild 零调用', async () => {
    const res = await request(port, {
      method: 'POST',
      path: '/api/index/rebuild',
      headers: writeHeaders(),
      body: JSON.stringify({ sourceId: 'default', extra: true }),
    });
    assert.equal(res.status, 400, res.body);
    assert.equal(calls.rebuild, 0);
  });

  it('Z4 POST shutdown 缺自定义头 → 403 且 shutdown 零调用', async () => {
    const res = await request(port, {
      method: 'POST',
      path: '/api/shutdown',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 403);
    assert.equal(calls.shutdown, 0);
  });

  it('Z5 tests 失败仍 200（门面返回 ok:false）', async () => {
    const res = await request(port, {
      method: 'POST',
      path: '/api/settings/llm/test',
      headers: writeHeaders(),
      body: '{}',
    });
    assert.equal(res.status, 200, res.body);
    assert.equal(asJson(res).ok, false);
    assert.equal(calls.llmTest, 1);
  });

  it('Z6 overview?probe=1 探测抛异常 → 200 + 固定文案，不回显原文，日志留诊断', async () => {
    throwOnProbe = true;
    try {
      const res = await request(port, { method: 'GET', path: '/api/settings/overview?probe=1' });
      assert.equal(res.status, 200, res.body);
      const body = asJson(res);
      assert.equal(body.openviking.connectivity.ok, false);
      assert.equal(body.openviking.connectivity.error, '探测失败（详情见服务日志）');
      assert.equal(res.body.includes('boom'), false);
      assert.equal(res.body.includes('secret'), false);
      assert.equal(logs.some((line) => line.includes('overview probe failed')), true);
    } finally {
      throwOnProbe = false;
    }
  });

  it('Z7 OPTIONS /api/index/rebuild → 405 + allow:POST', async () => {
    const res = await request(port, { method: 'OPTIONS', path: '/api/index/rebuild' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'POST');
    assert.equal(asJson(res).error.code, 'EMETHOD');
  });

  it('Z8 未装配 console → settings/overview/shutdown 全部 503 EUNAVAILABLE', async () => {
    for (const [method, pathname] of [
      ['GET', '/api/settings/llm'],
      ['GET', '/api/settings/bogus'],
      ['GET', '/api/settings/overview'],
    ] as Array<[string, string]>) {
      const res = await request(portNoConsole, { method, path: pathname });
      if (pathname === '/api/settings/bogus') {
        // 未装配 + 未命中：仍是 404 形状（不是 503）——路由白名单优先。
        assert.equal(res.status, 404, res.body);
      } else {
        assert.equal(res.status, 503, `${pathname} ${res.body}`);
        assert.equal(asJson(res).error.code, 'EUNAVAILABLE');
      }
    }
    const shutdown = await request(portNoConsole, {
      method: 'POST',
      path: '/api/shutdown',
      headers: writeHeaders(),
      body: '{}',
    });
    assert.equal(shutdown.status, 503, shutdown.body);
    assert.equal(asJson(shutdown).error.code, 'EUNAVAILABLE');
  });
});
