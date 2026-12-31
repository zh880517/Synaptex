/**
 * T5 页面与静态资源（t5-plan §6.1 A1-A35）。
 *
 * 口径：真实 `startService`（port 0 + lockFile:null + 内存 SecretStore），页面来自 `web/`；
 * 穿越用例必须用原始 `node:http.request({path})`（`fetch` 会把 `..` 归一化，测不出真实行为）。
 * 临时目录只用 `makeTempDir/cleanupTempDir`（`.tmp/tests`）。
 */
import assert from 'node:assert/strict';
import { existsSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { isPathInside, readWebAsset, resolveAsset } from '../src/server/static.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';
import { readWeb, consoleModules } from './helpers/web.js';

const gateway: GatewayRunner = {
  async search(query: string): Promise<SearchResponse> {
    return { query, results: [], latencyMs: 1, degraded: false };
  },
};

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** 原始请求：路径原样发出（不做 URL 归一化），用于穿越载荷。 */
function rawRequest(port: number, requestPath: string, method = 'GET'): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

/** 页面里所有导航链接的 href（`class="syn-nav-link"` 修饰）。 */
function navLinks(html: string): string[] {
  const links: string[] = [];
  const pattern = /<a class="syn-nav-link" href="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    if (match[1] !== undefined) links.push(match[1]);
  }
  return links;
}

/** `aria-current="page"` 所在的那一个链接的 href。 */
function currentLink(html: string): string | undefined {
  const pattern = /<a class="syn-nav-link" href="([^"]+)" aria-current="page"/;
  return pattern.exec(html)?.[1];
}

function countOf(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

let service: ServiceHandle;
let dir = '';
let baseUrl = '';

describe('web 控制台页面与静态资源（T5）', () => {
  before(async () => {
    dir = makeTempDir('t5-web-pages-');
    service = await startService({
      config: defaultConfig(),
      dataDir: dir,
      port: 0,
      lockFile: null,
      secretStore: createMemorySecretStore('sk-pages-initial'),
      createGateway: () => gateway,
      createAnswer: () => undefined,
      createMemoryTools: () => [],
      log: null,
      info: () => undefined,
      error: () => undefined,
    });
    baseUrl = `http://127.0.0.1:${service.port}`;
  });

  after(async () => {
    try {
      await service.close();
    } finally {
      cleanupTempDir(dir);
    }
  });

  async function getPage(pathname: string): Promise<{ status: number; text: string; contentType: string }> {
    const res = await fetch(`${baseUrl}${pathname}`);
    const text = await res.text();
    return { status: res.status, text, contentType: res.headers.get('content-type') ?? '' };
  }

  it('A1 GET / 重定向到服务台概览', async () => {
    const res = await rawRequest(service.port, '/');
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/settings#overview');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  });

  it('A2 GET /settings 返回服务台壳（新导航，不再有旧顶部导航）', async () => {
    const page = await getPage('/settings');
    assert.equal(page.status, 200);
    assert.match(page.contentType, /^text\/html/);
    assert.match(page.text, /<main class="syn-app-shell">/);
    assert.match(page.text, /<header class="syn-topbar">/);
    assert.equal(page.text.includes('class="syn-nav"'), false, '服务台不应再有旧顶部导航');
    assert.equal(navLinks(page.text).length, 0);
    assert.equal(page.text.includes('class="syn-app-head"'), false, '服务台不再重复全局页头');
    assert.equal((page.text.match(/class="syn-app-nav-item"/g) ?? []).length, 3);
    assert.equal(page.text.includes('data-app-view="mcp"'), false, 'MCP 不再是服务视图');
  });

  it('A3 GET/HEAD /sessions 兼容跳转到服务台会话视图（旧独立页已移除）', async () => {
    const res = await rawRequest(service.port, '/sessions');
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/settings#sessions');
    assert.equal(res.body.includes('class="syn-nav"'), false);

    const head = await rawRequest(service.port, '/sessions', 'HEAD');
    assert.equal(head.status, 302);
    assert.equal(head.headers.location, '/settings#sessions');
    assert.equal(head.body, '');

    const post = await rawRequest(service.port, '/sessions', 'POST');
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, 'GET');
  });

  it('A4 GET /settings#overview 提供概览壳', async () => {
    const page = await getPage('/settings');
    assert.match(page.text, /Synaptex/);
    assert.match(page.text, /id="overview"/);
    assert.match(page.text, /id="knowledge"/);
  });

  it('A5 /settings 的概览入口是当前入口', async () => {
    const page = await getPage('/settings');
    assert.equal(countOf(page.text, 'aria-current="true"'), 1);
    assert.match(page.text, /data-app-view="overview"[^>]*aria-current="true"/);
  });

  it('A6 /settings 的新服务导航只标记概览为当前（旧 aria-current=page 清零）', async () => {
    const page = await getPage('/settings');
    assert.equal(countOf(page.text, 'aria-current="page"'), 0);
    assert.equal(countOf(page.text, 'aria-current="true"'), 1);
    assert.match(page.text, /data-app-view="overview"[^>]*aria-current="true"/);
  });

  it('A7 旧会话页文件与入口链接已移除，内容并入 #sessions 视图', () => {
    assert.equal(existsSync(path.join(WORKSPACE_ROOT, 'web', 'sessions.html')), false);
    const html = readWeb('settings.html');
    assert.match(html, /id="sessions"[^>]*data-app-view-panel="sessions"/);
    assert.equal(html.includes('href="/sessions"'), false, '服务台不应再链接旧会话页');
    assert.match(html, /只读显示最近 30 天的 DSH 会话和 AI 查询记录/);
  });

  it('A8 GET /console.css 返回 text/css 且含 .syn-nav', async () => {
    const page = await getPage('/console.css');
    assert.equal(page.status, 200);
    assert.match(page.contentType, /^text\/css/);
    assert.match(page.text, /\.syn-nav/);
  });

  it('两页共用首屏主题和本地图标，主题脚本与 SVG 能通过真实静态路由加载', async () => {
    for (const pathname of ['/', '/settings']) {
      const html = (await getPage(pathname)).text;
      assert.match(html, /<script src="\/theme\.js"><\/script>[\s\S]*?<link rel="stylesheet" href="\/console\.css"/);
      assert.match(html, /href="\/mark\.svg"/);
    }
    for (const pathname of ['/theme.js', '/mark.svg', '/icons.svg']) {
      const asset = await getPage(pathname);
      assert.equal(asset.status, 200);
      assert.match(asset.contentType, pathname.endsWith('.js') ? /^text\/javascript/ : /^image\/svg\+xml/);
    }
    assertNoDangerousApis('theme.js');
  });

  it('A9 GET /console.js 返回 text/javascript 且不用 innerHTML', async () => {
    const page = await getPage('/console.js');
    assert.equal(page.status, 200);
    assert.match(page.contentType, /^text\/javascript/);
    assert.equal(page.text.includes('innerHTML'), false);
  });

  it('管理页模块可从真实 HTTP 路由加载，所有本地依赖都可达且 MIME 正确', async () => {
    assert.match((await getPage('/settings')).text, /<script type="module" src="\/console\.js">/);
    const pending = new Set(['console.js']);
    for (const filename of pending) {
      const page = await getPage('/' + filename);
      assert.equal(page.status, 200, filename);
      assert.match(page.contentType, /^text\/javascript/);
      for (const dependency of page.text.matchAll(/from '\.\/([\w-]+\.js)'/g)) {
        pending.add(dependency[1]!);
      }
    }
    assert.deepEqual(pending, new Set(consoleModules));
  });

  it('A10 GET /settings.html 由静态白名单直接提供', async () => {
    const page = await getPage('/settings.html');
    assert.equal(page.status, 200);
    assert.match(page.contentType, /^text\/html/);
  });

  it('A11 POST /settings → 405 + allow:GET', async () => {
    const res = await fetch(`${baseUrl}/settings`, { method: 'POST' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET');
  });

  it('A12 GET /nope → 404 且保留既有 JSON 形状', async () => {
    const res = await fetch(`${baseUrl}/nope`);
    assert.equal(res.status, 404);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    assert.deepEqual(await res.json(), { error: 'not found', path: '/nope' });
  });

  it('A13 GET /nope.css → 404 且同一 JSON 形状', async () => {
    const res = await fetch(`${baseUrl}/nope.css`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'not found', path: '/nope.css' });
  });

  it('A14 穿越 /../package.json → 404', async () => {
    const res = await rawRequest(service.port, '/../package.json');
    assert.equal(res.status, 404);
    assert.equal(res.body.includes('"name": "@synaptex/cli"'), false);
  });

  it('A15 穿越 /..%2fpackage.json → 404', async () => {
    const res = await rawRequest(service.port, '/..%2fpackage.json');
    assert.equal(res.status, 404);
    assert.equal(res.body.includes('"name": "@synaptex/cli"'), false);
  });

  it('A16 穿越 /%2e%2e/package.json → 404', async () => {
    const res = await rawRequest(service.port, '/%2e%2e/package.json');
    assert.equal(res.status, 404);
    assert.equal(res.body.includes('"name": "@synaptex/cli"'), false);
  });

  it('A16b F4：双重编码 /%252e%252e/package.json → 404 且不回泄仓库文件', async () => {
    // 只解码一次：%252e%252e 解码为字面量 %2e%2e（web/ 下不存在），不会变成 ..。
    const res = await rawRequest(service.port, '/%252e%252e/package.json');
    assert.equal(res.status, 404);
    assert.equal(res.body.includes('"name": "@synaptex/cli"'), false);
    assert.equal(res.body.includes('"version"'), false);
  });

  it('A16c F4：单次编码 %2e%2e%2f 对照 → 404（解码一次后由 WEB_ROOT 前缀断言拦住）', async () => {
    const res = await rawRequest(service.port, '/%2e%2e%2fpackage.json');
    assert.equal(res.status, 404);
    assert.equal(res.body.includes('"name": "@synaptex/cli"'), false);
  });

  it('A16d R-49：真逃逸载荷 /%2e%2e%2f.tmp/tests/<dir>/probe.css → 404（只有前缀断言能拦）', async () => {
    // 编码形态有讲究（本次实测，见 t9-dev.md T9-B R-49）：
    // - 裸 `%2e%2e` 会被 WHATWG URL 解析器当 dot-segment 归一化（`/%2e%2e/.tmp/x` → `/.tmp/x`），
    //   所以 A14-A16 的 `..` 形态根本到不了 resolveAsset，404 实际由扩展名白名单兜住；
    // - `%2e%2e%2f` 里的 `%2f` 让该段不是 dot-segment → 原样进 resolveAsset，解码一次后才是真 `/../`；
    // - 落点选 web/ 之外**真实存在**的 .css（扩展名在白名单内）：缺了前缀断言就会 200 泄内容。
    const outside = makeTempDir('t9-escape-');
    const marker = 'T9-ESCAPE-MARKER-9c1f';
    const probe = path.join(outside, 'probe.css');
    writeFileSync(probe, `.probe{content:"${marker}"}\n`);
    try {
      const requestPath = `/%2e%2e%2f.tmp/tests/${path.basename(outside)}/probe.css`;
      const escapedPath = `/../.tmp/tests/${path.basename(outside)}/probe.css`;
      // 前置①：该载荷经 URL 层不被归一化，且解码一次后确实是 `..` 穿越。
      assert.equal(new URL(requestPath, 'http://localhost').pathname, requestPath, '该载荷不得被 URL 解析器归一化');
      assert.equal(decodeURIComponent(requestPath), escapedPath);
      // 前置②：落点真实存在、扩展名在白名单内；若无前缀断言，readFile 就会读到这份文件
      //        （复刻 resolveAsset 的 ④ 去前导分隔符 + ⑤ path.resolve 两步）。
      const webRoot = path.join(WORKSPACE_ROOT, 'web');
      const rel = escapedPath.replace(/^\/+/, '');
      assert.equal(existsSync(probe), true);
      assert.equal(path.extname(probe), '.css');
      assert.equal(path.resolve(webRoot, rel), probe, '若没有前缀断言，readFile 就会读到这份文件');
      assert.equal(probe.startsWith(`${webRoot}${path.sep}`), false, '前置：探针文件必须在 web/ 之外');

      // 解析器层：同一载荷必须判不存在（否则下面 404 可能只是文件缺失造成的假象）。
      assert.equal(resolveAsset(requestPath), undefined, '前缀断言必须拒绝 web/ 之外的真实 .css');

      // 服务层：真实 HTTP 请求 → 404 且不回泄探针内容。
      const res = await rawRequest(service.port, requestPath);
      assert.equal(res.status, 404);
      assert.equal(res.body.includes(marker), false, `穿越载荷泄漏了文件内容：${res.body.slice(0, 200)}`);
      assert.match(res.headers['content-type'] ?? '', /^application\/json/, '404 走统一 JSON 形状');
    } finally {
      cleanupTempDir(outside);
    }
  });

  it('A17 穿越 /a/../../package.json → 404', async () => {
    const res = await rawRequest(service.port, '/a/../../package.json');
    assert.equal(res.status, 404);
    assert.equal(res.body.includes('"name": "@synaptex/cli"'), false);
  });

  it('A18 穿越 /..\\..\\package.json → 404', async () => {
    const res = await rawRequest(service.port, '/..\\..\\package.json');
    assert.equal(res.status, 404);
    assert.equal(res.body.includes('"name": "@synaptex/cli"'), false);
  });

  it('A19 穿越 NUL /%00x.css → 404', async () => {
    const res = await rawRequest(service.port, '/%00x.css');
    assert.equal(res.status, 404);
    assert.equal(res.body.includes('"name": "@synaptex/cli"'), false);
  });

  it('A20 Windows 盘符 /C:/Windows/win.ini → 404', async () => {
    const res = await rawRequest(service.port, '/C:/Windows/win.ini');
    assert.equal(res.status, 404);
  });

  it('A21 Windows 盘符 /C:Windows/win.ini → 404', async () => {
    const res = await rawRequest(service.port, '/C:Windows/win.ini');
    assert.equal(res.status, 404);
  });

  it('A22 UNC \\\\server\\share\\x.css → 404', async () => {
    const res = await rawRequest(service.port, '/\\\\server\\share\\x.css');
    assert.equal(res.status, 404);
  });

  it('A23 非白名单扩展名 /console.ts → 404（防误服务源码）', async () => {
    const res = await fetch(`${baseUrl}/console.ts`);
    assert.equal(res.status, 404);
  });

  it('A23b F2：白名单不含 .json —— resolveAsset(/config.json) 为 undefined', () => {
    // 即便有人把 config.json 拷进 web/，也解析不出资源（防误服务配置/密钥 JSON）。
    assert.equal(resolveAsset('/config.json'), undefined);
    assert.equal(resolveAsset('/settings.json'), undefined);
    // 正例：白名单内的 .css 仍可解析（避免"把所有路径都拒了"的假绿）。
    assert.equal(resolveAsset('/console.css')?.mime, 'text/css; charset=utf-8');
  });

  it('A23c：静态资源读取拒绝指向 web/ 外部的符号链接或 junction', async () => {
    const outside = makeTempDir('web-static-outside-');
    const holder = makeTempDir('web-static-link-');
    const secret = path.join(outside, 'secret.css');
    const linkDir = path.join(holder, 'linked');
    const linked = path.join(linkDir, 'secret.css');
    writeFileSync(secret, '.secret{content:"outside"}\n', 'utf8');
    try {
      symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const physicalWebRoot = realpathSync.native(path.join(WORKSPACE_ROOT, 'web'));
      const physicalOutside = realpathSync.native(outside);
      assert.equal(isPathInside(physicalWebRoot, physicalOutside), false);
      assert.equal(await readWebAsset({ file: linked, mime: 'text/css' }), undefined);
      const normal = await readWebAsset({ file: path.join(WORKSPACE_ROOT, 'web', 'console.css'), mime: 'text/css' });
      assert.ok(normal && normal.byteLength > 0, '正常 web 资源仍应可读取');
    } finally {
      unlinkSync(linkDir);
      cleanupTempDir(holder);
      cleanupTempDir(outside);
    }
  });

  it('A24 HEAD /settings → 200 + content-length，且无 body', async () => {
    const res = await rawRequest(service.port, '/settings', 'HEAD');
    assert.equal(res.status, 200);
    assert.ok(Number(res.headers['content-length']) > 0);
    assert.equal(res.body, '');
  });

  it('A25 /settings 带 CSP 与 nosniff，根重定向不带 CSP', async () => {
    const settings = await fetch(`${baseUrl}/settings`);
    assert.match(settings.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.equal(settings.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(settings.headers.get('cache-control'), 'no-store');
    const index = await rawRequest(service.port, '/');
    assert.equal(index.headers['content-security-policy'], undefined);
    assert.equal(index.headers['x-content-type-options'], 'nosniff');
  });

  it('A26 index.html 不含危险 DOM API', () => {
    assertNoDangerousApis('index.html');
  });

  it('A27 settings.html 不含危险 DOM API', () => {
    assertNoDangerousApis('settings.html');
  });

  it('A28 旧 sessions.html 已删除（不再保留独立旧页）', () => {
    assert.equal(existsSync(path.join(WORKSPACE_ROOT, 'web', 'sessions.html')), false);
  });

  it('A29 console.js 不含危险 DOM API', () => {
    assertNoDangerousApis('console.js');
  });

  it('A30 settings.html 的 key 输入是 password 且无 value 属性', () => {
    const html = readWeb('settings.html');
    const tag = /<input[^>]*id="llm-api-key"[^>]*>/.exec(html)?.[0];
    assert.ok(tag, '找不到 id="llm-api-key" 的 input');
    assert.match(tag, /type="password"/);
    assert.match(tag, /autocomplete="new-password"/);
    assert.equal(/\bvalue=/.test(tag), false);
  });

  it('A31 console.js 不把密钥写进存储/日志/URL（协议字段只出现一次）', () => {
    const js = readWeb('console.js');
    assert.equal(/localStorage|sessionStorage/.test(js), false);
    assert.equal(/console\.(log|warn|error|info)/.test(js), false);
    const hits = js.match(/apiKey(?!Env)/g) ?? [];
    assert.equal(hits.length, 1, '密钥协议字段名只应在构造请求体处出现一次');
    const line = js.split('\n').find((item) => /apiKey(?!Env)/.test(item)) ?? '';
    assert.match(line, /KEY_FIELD/);
  });

  it('A32 web 目录不含任何形如 sk- 的密钥字面量', () => {
    for (const file of ['index.html', 'settings.html', 'console.js', 'console.css']) {
      assert.equal(/sk-/.test(readWeb(file)), false, `${file} 不应包含 sk- 字样`);
    }
  });

  it('A33 服务台入口包含知识库与会话只读视图', () => {
    const settings = readWeb('settings.html');
    assert.equal(navLinks(settings).length, 0, '服务台不再复制旧顶部导航');
    assert.match(settings, /class="syn-app-nav"/);
    assert.match(settings, /data-app-view="knowledge"/);
    assert.match(settings, /data-app-view="sessions"/);
    assert.equal(existsSync(path.join(WORKSPACE_ROOT, 'web', 'sessions.html')), false);
  });

  it('A34 会话视图包含 DSH 与 AI 历史标签', () => {
    const html = readWeb('settings.html');
    assert.equal(/fetch\(/.test(html), false);
    assert.equal(/XMLHttpRequest/.test(html), false);
    assert.match(html, /id="session-tab-dsh"/);
    assert.match(html, /id="session-tab-ai"/);
    assert.match(readWeb('sessions.js'), /\/api\/sessions/);
  });

  it('A34b 会话记录按项目过滤并显示本地可读时间', () => {
    const js = readWeb('sessions.js');
    assert.match(js, /searchParams\.get\('project'\)/);
    assert.match(js, /item\.project === projectId/);
    assert.match(js, /toLocaleString\('zh-CN'/);
    assert.match(js, /synaptex-project-change/);
    assert.match(js, /session-detail'\)\.hidden = true/);
    assert.equal(js.includes('item.createdAt || item.time'), false);
  });

  it('A35 console.css 不含裸 body 规则（只允许 body[data-page=...] 前缀）', () => {
    const css = readWeb('console.css');
    assert.equal(/^\s*body\s*\{/m.test(css), false);
  });
});

/** A26-A29 的共用静态扫描：危险 DOM/代码执行 API 一律禁止（防 XSS 回退）。 */
function assertNoDangerousApis(file: string): void {
  const text = readWeb(file);
  const banned = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'new Function'];
  for (const needle of banned) {
    assert.equal(text.includes(needle), false, `${file} 不应包含 ${needle}`);
  }
  assert.equal(/eval\s*\(/.test(text), false, `${file} 不应包含 eval(`);
}
