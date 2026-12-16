/**
 * P4-D：`/settings` 的 `#logs` 面板（日志尾部 / 托盘文件 / 配置导出 / 备份列表）静态锁 + 真实页面。
 *
 * 14 例：W1–W9 静态锁（DOM id、入口链接、危险 API、路由字符串、`encodeURIComponent`、
 * 无 `innerHTML`/Storage、`<a download>`、limit 常量）+ P1–P5 真实 HTTP（页面/脚本/样式 200、旧文案已删、CSP 不变）。
 *
 * 不写任何文件；只用仓库内 `web/` 与 127.0.0.1 回环请求。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import vm from 'node:vm';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

const gateway: GatewayRunner = {
  async search(query: string): Promise<SearchResponse> {
    return { query, results: [], latencyMs: 1, degraded: false };
  },
};

function readWeb(file: string): string {
  return readFileSync(path.join(WORKSPACE_ROOT, 'web', file), 'utf8');
}

/** `#logs` 区块切片（从 `<section id="logs"` 到 `</main>`）。 */
function logsBlock(): string {
  const html = readWeb('settings.html');
  const start = html.indexOf('<section id="logs"');
  const end = html.indexOf('</main>', start);
  assert.ok(start > 0 && end > start, '#logs 区块必须存在');
  return html.slice(start, end);
}

const LOG_IDS = [
  'logs-kv',
  'logs-source-hint',
  'logs-refresh',
  'logs-meta',
  'logs-lines',
  'logs-empty',
  'logs-error',
  'logs-file-rows',
  'logs-file-tail',
  'logs-file-note',
  'logs-export',
  'logs-backup-rows',
  'logs-backups-error',
  'logs-backups-empty',
  'logs-warnings',
];

/** 从 `console.js` 抽出若干纯函数并在隔离上下文执行（与 P3 W11 同款；只支持简单函数体）。 */
function loadPureFunctions(js: string, names: readonly string[]): Record<string, (...args: any[]) => any> {
  return loadFunctionsWithStubs(js, names, {});
}

/** 同上，但可注入依赖桩（例如 `byId`/`clear`/`el`），用于验证会碰 DOM 的渲染函数。 */
function loadFunctionsWithStubs(
  js: string,
  names: readonly string[],
  stubs: Record<string, unknown>,
): Record<string, (...args: any[]) => any> {
  const sources = names.map((name) => {
    const start = js.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `console.js 缺少 ${name}`);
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
  });
  return vm.runInNewContext(
    `(function () {\n${sources.join('\n')}\nreturn { ${names.join(', ')} };\n})()`,
    { ...stubs, Array },
  );
}

describe('P4-D 页面静态锁：日志面板', () => {
  it('W1 #logs 内新 id 齐全（含保留的 #logs-kv）', () => {
    const block = logsBlock();
    for (const id of LOG_IDS) {
      assert.ok(block.includes(`id="${id}"`), `#logs 缺少 id="${id}"`);
    }
    // 原 5 个 panel + 追加的 MCP 接入 panel + 工作区 panel。
    assert.equal((readWeb('settings.html').match(/<section id="/g) ?? []).length, 7);
  });

  it('W2 #status 有指向 #logs 的入口链接', () => {
    const html = readWeb('settings.html');
    const statusStart = html.indexOf('<section id="status"');
    const statusEnd = html.indexOf('<section id="llm"', statusStart);
    const status = html.slice(statusStart, statusEnd);
    assert.match(status, /<a href="#logs">/, '#status 必须含 <a href="#logs"> 入口');
  });

  it('W3 危险 DOM / 存储 / 执行 API / 控制台输出零命中', () => {
    for (const file of ['settings.html', 'console.js']) {
      const text = readWeb(file);
      for (const needle of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'new Function', 'localStorage', 'sessionStorage', 'sk-']) {
        assert.equal(text.includes(needle), false, `${file} 不应包含 ${needle}`);
      }
      assert.equal(/eval\s*\(/.test(text), false, `${file} 不应包含 eval(`);
    }
    assert.equal(/console\.(log|warn|error|info)/.test(readWeb('console.js')), false, 'console.js 不应直接写控制台');
  });

  it('W4 四条路由都被页面消费：JS 三条 + 静态 `<a>` 的导出直连', () => {
    const js = readWeb('console.js');
    for (const needle of [
      "'/api/logs?limit=",
      "'/api/logs?source=file&name='",
      "'/api/settings/backups'",
      "'/api/settings/backups/download?name='",
    ]) {
      assert.ok(js.includes(needle), `console.js 缺少 ${needle}`);
    }
    // 导出是**静态直连**（`<a download>`），不经过 JS 拼 URL —— 在 HTML 里锁。
    assert.ok(
      readWeb('settings.html').includes('href="/api/settings/export?what=config"'),
      'settings.html 缺少导出直连 href',
    );
  });

  it('W5 文件名走 encodeURIComponent（trash 名不拼裸串）', () => {
    const js = readWeb('console.js');
    assert.match(js, /encodeURIComponent\(name\)/);
    assert.match(js, /'\/api\/settings\/backups\/download\?name='\s*\+\s*encodeURIComponent\(name\)/);
  });

  it('W6 console.js 不含 innerHTML（逐条 textContent）', () => {
    assert.equal(readWeb('console.js').includes('innerHTML'), false);
  });

  it('W7 无 Web Storage（密钥/日志都不落浏览器存储）', () => {
    const js = readWeb('console.js');
    assert.equal(js.includes('localStorage'), false);
    assert.equal(js.includes('sessionStorage'), false);
  });

  it('W8 导出是 <a id="logs-export" … download> 直连（不 fetch、不拼 Blob）', () => {
    const block = logsBlock();
    assert.match(block, /<a[^>]+id="logs-export"[^>]*href="\/api\/settings\/export\?what=config"[^>]*download/);
    const js = readWeb('console.js');
    assert.equal(js.includes('Blob'), false, '不得用 fetch+Blob 下载');
    assert.equal(js.includes('URL.createObjectURL'), false);
  });

  it('W9 页面/脚本使用与后端一致的 limit=200', () => {
    assert.ok(readWeb('console.js').includes('/api/logs?limit=200'), '缓冲读取应显式 limit=200');
    assert.ok(readWeb('console.js').includes('&limit=200'), '文件尾部读取也应 limit=200');
  });

  it('W10 F3 console.js 里 byId 的动态 id 与 HTML 交叉锁（含两个错误容器）', () => {
    const js = readWeb('console.js');
    const html = readWeb('settings.html');
    const ids = new Set<string>();
    const pattern = /byId\('(logs-[a-z-]+)'\)/g;
    let match = pattern.exec(js);
    while (match !== null) {
      ids.add(match[1] as string);
      match = pattern.exec(js);
    }
    assert.ok(ids.size >= 9, `应至少引用 9 个 logs-* id（byId 形式），实际 ${ids.size}`);
    for (const id of ids) {
      assert.ok(html.includes(`id="${id}"`), `HTML 缺少 console.js 引用的 #${id}`);
    }
    // 错误容器走 `setBlockError('<id>', …)` 的字符串参数，单独交叉锁。
    for (const id of ['logs-error', 'logs-backups-error']) {
      assert.ok(js.includes(`'${id}'`), `console.js 未引用错误容器 #${id}`);
      assert.ok(html.includes(`id="${id}"`), `HTML 缺少 #${id}`);
    }
    // 反向：HTML 里的 logs-* id 都在 LOG_IDS 清单内（防新增未登记）
    const htmlIds = new Set<string>();
    const htmlPattern = /id="(logs-[a-z-]+)"/g;
    let htmlMatch = htmlPattern.exec(html);
    while (htmlMatch !== null) {
      htmlIds.add(htmlMatch[1] as string);
      htmlMatch = htmlPattern.exec(html);
    }
    for (const id of htmlIds) assert.ok(LOG_IDS.includes(id), `#${id} 未登记在 LOG_IDS`);
  });

  it('W11 F1 两路错误状态互不清除（纯函数 vm 真跑）', () => {
    const js = readWeb('console.js');
    const fns = loadPureFunctions(js, ['mergeBlockError']);
    const merge = fns.mergeBlockError as (previous: unknown, ok: unknown, message: unknown) => string;

    // A 成功、B 失败 → B 的错误保留（关键回归：旧实现会被 A 的成功清掉）
    assert.equal(merge('', true, ''), '', '成功清自己');
    assert.equal(merge('B 失败', null, ''), 'B 失败', '没刷新该路时保持原值');
    // 完整时序：先两路失败 → A 成功（只清 A）→ B 仍失败
    let logsError = merge('', false, '日志读取失败');
    let backupsError = merge('', false, '备份读取失败');
    assert.deepEqual([logsError, backupsError], ['日志读取失败', '备份读取失败'], '两路都失败都可见');
    logsError = merge(logsError, true, '');
    assert.deepEqual([logsError, backupsError], ['', '备份读取失败'], 'A 成功不得清掉 B');
    backupsError = merge(backupsError, true, '');
    assert.deepEqual([logsError, backupsError], ['', ''], 'B 成功只清自己');
    // 反向：B 先成功也不得清 A
    logsError = merge('', false, 'A 失败');
    backupsError = merge(backupsError, true, '');
    assert.deepEqual([logsError, backupsError], ['A 失败', ''], 'B 成功不得清掉 A');
  });

  it('W12 F1 空态只属于「成功且 0 条」（纯函数 vm 真跑）', () => {
    const js = readWeb('console.js');
    const fns = loadPureFunctions(js, ['shouldShowEmpty']);
    const show = fns.shouldShowEmpty as (ok: unknown, count: unknown) => boolean;
    assert.equal(show(true, 0), true, '成功 0 条 → 显示空态');
    assert.equal(show(true, 3), false, '成功有数据 → 不显示空态');
    assert.equal(show(false, 0), false, '失败时绝不显示「暂无」空态');
    assert.equal(show(null, 0), false, '未刷新 → 不显示空态');
  });

  it('W13 F2 formatBytes 边界（纯函数 vm 真跑）', () => {
    const js = readWeb('console.js');
    const fns = loadPureFunctions(js, ['formatBytes']);
    const format = fns.formatBytes as (value: unknown) => string;
    assert.equal(format(0), '0 B');
    assert.equal(format(1023), '1023 B');
    assert.equal(format(1024), '1.0 KB');
    assert.equal(format(1024 * 1024 - 1), '1023.9 KB', '1MiB-1 向下取整到 1023.9 KB');
    assert.equal(format(1024 * 1024), '1.0 MB');
    assert.equal(format(-1), '—', '负数 → 占位符');
    assert.equal(format(-1024), '—');
    assert.equal(format(Number.NaN), '—');
    assert.equal(format(Number.POSITIVE_INFINITY), '—');
    assert.equal(format(undefined), '—');
    assert.equal(format('1024'), '—', '非数字不猜');
  });

  it('W15 F5 日志列表失败清空并隐藏文件尾部（行为 + 失败分支静态锁）', () => {
    const js = readWeb('console.js');
    // ① 行为：抽出 `renderLogTail`，注入最小 DOM 桩真跑。
    const host: { hidden: boolean; children: unknown[]; append(node: unknown): void } = {
      hidden: false,
      children: [],
      append(node: unknown): void {
        this.children.push(node);
      },
    };
    const stubs = {
      byId: (id: string) => (id === 'logs-file-tail' ? host : null),
      clear: (node: { children: unknown[] } | null) => {
        if (node) node.children = [];
      },
      el: (tag: string, className: string | null, text?: string) => ({ tag, className, text }),
    };
    const fns = loadFunctionsWithStubs(js, ['renderLogTail'], stubs);
    const render = fns.renderLogTail as (view: unknown) => void;
    // 先渲染一次真实尾部（hidden=false、有行）
    render({ exists: true, lines: ['第一行', '第二行'], truncated: false, warnings: [] });
    assert.equal(host.hidden, false);
    assert.equal(host.children.length, 2);
    // 再以 null 渲染（失败/未加载）：必须清空且隐藏，不让旧尾部与错误并存
    render(null);
    assert.equal(host.children.length, 0, '必须清空 #logs-file-tail');
    assert.equal(host.hidden, true, '必须隐藏 #logs-file-tail');
    // ② 接线：`reloadLogs` 的失败分支必须同时复位 state 与渲染（否则页面仍会显示旧尾部）
    const reload = js.slice(js.indexOf('async function reloadLogs('), js.indexOf('async function reloadBackups('));
    const catchAt = reload.indexOf('} catch (err) {');
    assert.ok(catchAt > 0, 'reloadLogs 必须有 catch 分支');
    const catchBody = reload.slice(catchAt);
    assert.ok(catchBody.includes('state.logTail = null;'), '失败分支必须清 state.logTail');
    assert.ok(catchBody.includes('renderLogTail(null);'), '失败分支必须清空/隐藏尾部容器');
  });

  it('W14 表格 tbody 源码为空（数据全部由 JS 渲染）', () => {
    const block = logsBlock();
    for (const id of ['logs-file-rows', 'logs-backup-rows', 'logs-lines']) {
      if (id === 'logs-lines') {
        const ul = new RegExp(`<ul id="${id}"[^>]*>([\\s\\S]*?)</ul>`).exec(block)?.[1] ?? '';
        assert.equal(ul.trim(), '', `#${id} 源码里必须是空的`);
        continue;
      }
      const tbody = new RegExp(`<tbody id="${id}">([\\s\\S]*?)</tbody>`).exec(block)?.[1] ?? '';
      assert.equal(tbody.trim(), '', `#${id} 源码里必须是空的`);
    }
  });
});

describe('P4-D 真实页面与静态资源', () => {
  let server: http.Server;
  let baseUrl = '';

  before(async () => {
    server = createHttpServer({ gateway, config: defaultConfig(), log: null });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('P1 GET /settings 200 且含 #logs-lines', async () => {
    const res = await fetch(`${baseUrl}/settings`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes('id="logs-lines"'));
    assert.ok(html.includes('id="logs-backup-rows"'));
  });

  it('P2 GET /console.js 200 且 content-type 是 text/javascript', async () => {
    const res = await fetch(`${baseUrl}/console.js`);
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get('content-type')), /^text\/javascript/);
    assert.ok(text.includes('renderLogPanel'));
  });

  it('P3 GET /console.css 200 且含日志面板样式', async () => {
    const res = await fetch(`${baseUrl}/console.css`);
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get('content-type')), /^text\/css/);
    assert.ok(text.includes('.syn-log-list'));
    assert.ok(text.includes('.syn-log-tail'));
    assert.ok(text.includes('.syn-log-level-error'));
  });

  it('P4 页面不再含旧的「本版本不提供日志在线查看/导出」承诺（已兑现）', () => {
    const html = readWeb('settings.html');
    assert.equal(html.includes('本版本不提供日志在线查看/导出'), false);
    assert.equal(html.includes('本版本不提供'), false);
  });

  it('P5 /settings 的 CSP 头仍为既定策略（`<a download>` 同源不触发违规）', async () => {
    const res = await fetch(`${baseUrl}/settings`);
    await res.text();
    assert.equal(
      res.headers.get('content-security-policy'),
      "default-src 'self'; base-uri 'none'; form-action 'self'",
    );
  });
});
