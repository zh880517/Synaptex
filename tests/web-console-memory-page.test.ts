/**
 * 管理页「记忆查询开关」区块（P2 S5）。
 *
 * 两类断言：
 * 1. **静态锁**：DOM id/位置、两句免责声明、无危险 DOM / 存储 / 密钥字面量、CSRF 与三路由引用；
 * 2. **真实页面**：`createHttpServer` 起真服务，`GET /settings` 与 `/settings.html` 都 200 且包含新区块。
 *
 * 只用仓库内 `web/` 文件与 127.0.0.1 回环请求；不写任何文件、不碰用户目录。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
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

/** 区块 id 清单（plan §7.1；区块容器按 Lead 口径是 `#memory`）。 */
const MEMORY_IDS = [
  'memory',
  'memory-kv',
  'memory-knobs',
  'memory-readonly',
  'memory-query-on',
  'memory-query-off',
  'memory-apply',
  'memory-backups',
  'memory-restore',
  'memory-restart-hint',
  'memory-warnings',
  'memory-error',
];

describe('P2 S5：管理页记忆查询开关区块（静态锁）', () => {
  it('W1 区块存在、class=syn-panel，且位于 #sources 与 #logs 之间', () => {
    const html = readWeb('settings.html');
    assert.match(html, /<section\s+id="memory"\s+class="syn-panel"/, '必须是 .syn-panel 区块');
    const sections = {
      sources: html.indexOf('id="sources"'),
      memory: html.indexOf('id="memory"'),
      logs: html.indexOf('id="logs"'),
    };
    assert.ok(sections.sources > 0 && sections.memory > 0 && sections.logs > 0, '三个区块都要存在');
    assert.ok(sections.sources < sections.memory, '记忆区块必须在 OpenViking 源之后');
    assert.ok(sections.memory < sections.logs, '记忆区块必须在日志之前');
    assert.match(html, /data-section="openviking-memory"/, '保留与 plan 一致的可发现标记');
  });

  it('W2 区块内 id 齐全（12 个）', () => {
    const html = readWeb('settings.html');
    for (const id of MEMORY_IDS) {
      assert.ok(html.includes(`id="${id}"`), `缺少 id="${id}"`);
    }
  });

  it('W3 区块与脚本都不显示凭据：无 account/user/api_key/password/sk- 字样', () => {
    const html = readWeb('settings.html');
    const start = html.indexOf('id="memory"');
    const end = html.indexOf('id="logs"');
    assert.ok(start > 0 && end > start);
    const block = html.slice(start, end);
    for (const needle of ['account', 'api_key', 'user_id', 'type="password"', 'sk-']) {
      assert.equal(block.includes(needle), false, `记忆区块不应出现 ${needle}`);
    }
    // F6：确认文案也不得出现 account/user 字面量（原先写成"含连接字段 account/user/url 等"）
    const js = readWeb('console.js');
    for (const needle of ['account', 'user_id', 'api_key', 'sk-']) {
      assert.equal(js.includes(needle), false, `console.js 不应出现 ${needle}`);
    }
    assert.equal(/\buser\b/.test(js), false, 'console.js 不应出现 user 字面量');
    assert.match(js, /同时恢复连接字段，如有/, '恢复确认文案改为不含字段名的表述');
  });

  it('W4 两句免责声明写清：文件层解析值 + off 的副作用（含停止召回）与采集不受影响', () => {
    const html = readWeb('settings.html');
    const start = html.indexOf('id="memory"');
    const end = html.indexOf('id="logs"');
    const block = html.slice(start, end);
    // ① 文件层解析值 + 两个覆盖来源
    assert.match(block, /文件层解析值/);
    assert.match(block, /环境变量/);
    assert.match(block, /\.openviking\/config\.json/);
    assert.match(block, /autoRecall/);
    // ② off 会移除 MCP 查询工具与 skills，并**停止自动召回/注入**；采集与写入不受影响
    assert.match(block, /MCP 查询工具/);
    assert.match(block, /skills/);
    assert.match(block, /停止自动召回与注入/);
    assert.match(block, /autoRecall:false/);
    assert.match(block, /noAutoInject:true/);
    assert.match(block, /采集与写入不受影响/);
    assert.match(block, /autoCapture/);
    assert.equal(block.includes('召回钩子不受影响'), false, '不得再声称召回不受影响');
    // ③ 重启提示：只提示 DSH，不提 Synaptex
    assert.match(block, /重启 DSH/);
    assert.equal(block.includes('重启 Synaptex'), false);
  });

  it('W5 console.js 引用三条路由，并带 queryAccess/expectedDigest/name 字段', () => {
    const js = readWeb('console.js');
    assert.ok(js.includes("api('GET', '/api/settings/openviking-memory')"), 'GET 视图');
    assert.ok(js.includes("api('POST', '/api/settings/openviking-memory',"), 'POST 应用');
    assert.ok(js.includes('/api/settings/openviking-memory/restore'), 'POST 恢复');
    assert.match(js, /queryAccess:\s*target/);
    assert.match(js, /expectedDigest:\s*view\.digest/);
    assert.match(js, /name:\s*name/);
    // 三处出口都必须走统一 api()（自动带 CSRF 头），不得裸 fetch。
    assert.equal(/fetch\('\/api\/settings\/openviking-memory/.test(js), false, '不得绕过 api() 直连');
  });

  it('W6 console.js 的密钥协议字段仍只出现一次（A31 不回归）', () => {
    const js = readWeb('console.js');
    const hits = js.match(/apiKey(?!Env)/g) ?? [];
    assert.equal(hits.length, 1, '新增区块不得引入第二个 apiKey 字面量');
  });

  it('W7 危险 DOM / 存储 / 控制台输出零命中', () => {
    const js = readWeb('console.js');
    for (const needle of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'new Function', 'localStorage', 'sessionStorage', 'sk-']) {
      assert.equal(js.includes(needle), false, `console.js 不应包含 ${needle}`);
    }
    assert.equal(/eval\s*\(/.test(js), false, 'console.js 不应包含 eval(');
    assert.equal(/console\.(log|warn|error|info)/.test(js), false, 'console.js 不应直接写控制台');
    const html = readWeb('settings.html');
    for (const needle of ['innerHTML', 'insertAdjacentHTML', 'document.write']) {
      assert.equal(html.includes(needle), false, `settings.html 不应包含 ${needle}`);
    }
  });

  it('W8 交互齐备：应用/刷新/恢复都有事件绑定，且都是按钮', () => {
    const js = readWeb('console.js');
    for (const id of ['memory-apply', 'memory-restore', 'memory-refresh']) {
      assert.ok(js.includes(`byId('${id}')`), `${id} 必须有绑定`);
    }
    const html = readWeb('settings.html');
    assert.match(html, /<button type="button" id="memory-apply"/);
    assert.match(html, /<button type="button" id="memory-restore"/);
    assert.match(html, /<select id="memory-backups">/);
    assert.match(html, /<input id="memory-query-on" type="radio" name="memory-query" value="on"/);
    assert.match(html, /<input id="memory-query-off" type="radio" name="memory-query" value="off"/);
  });

  it('W9 既有四区块 id 仍在且顺序未被挪动', () => {
    const html = readWeb('settings.html');
    const order = ['id="status"', 'id="llm"', 'id="sources"', 'id="memory"', 'id="logs"'];
    let last = -1;
    for (const needle of order) {
      const index = html.indexOf(needle);
      assert.ok(index > last, `${needle} 的位置或存在性异常`);
      last = index;
    }
    assert.match(html, /data-app-view="overview"[^>]*aria-current="true"/, '服务台导航仍标记当前视图');
  });

  it('W11 坏 JSON/形状非法时只启用「恢复」：应用与开关禁用，恢复可用（F9）', () => {
    const js = readWeb('console.js');
    // 判定函数：只有 invalid-json / invalid-shape 才允许恢复
    assert.match(js, /function memoryRestorable\(view\)/, '必须有可恢复判定函数');
    assert.match(js, /view\.reason === 'invalid-json' \|\| view\.reason === 'invalid-shape'/);
    // 控件分发：apply/radio 用 !available；restore 用 !restorable
    assert.match(js, /var applyIds = \['memory-apply', 'memory-query-on', 'memory-query-off'\]/);
    assert.match(js, /if \(node\) node\.disabled = !available;/);
    assert.match(js, /var restore = byId\('memory-restore'\);\s*\n\s*if \(restore\) restore\.disabled = !restorable;/);
    // 恢复入口不再要求 available:true，而是要求可恢复
    assert.match(js, /if \(!view \|\| !memoryRestorable\(view\)\)/);
    // 不可解析时给出明确文案（只能恢复）
    assert.match(js, /只能从备份恢复（应用与开关已禁用）/);
    // 应用入口仍要求 available:true（坏文件下不得尝试写入）
    assert.match(js, /if \(!view \|\| view\.available !== true\) \{[\s\S]{0,120}?记忆查询设置当前不可用/);
  });
});

describe('P2 S5：真实页面可服务', () => {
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

  it('W10 GET /settings 与 /settings.html 均 200 且含新区块与免责声明', async () => {
    for (const pathname of ['/settings', '/settings.html']) {
      const res = await fetch(`${baseUrl}${pathname}`);
      const html = await res.text();
      assert.equal(res.status, 200, `${pathname} 应 200`);
      assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
      assert.match(html, /id="memory"/, `${pathname} 应包含记忆区块`);
      assert.match(html, /文件层解析值/);
      assert.match(html, /重启 DSH/);
    }
  });
});
