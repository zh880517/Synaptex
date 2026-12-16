/**
 * P3 S5：管理页「重建进度 / 历史」区块 + `console.js` 轮询（16 例静态锁 + 真实页面）。
 *
 * 断言口径：静态锁（DOM id/位置、表头/空态文案、轮询 URL 与停止条件、无危险 API/凭据/存储）
 * + **纯函数执行**（`shouldStopRebuildPolling` 用 `node:vm` 真跑，锁定 F1 的「POST 在飞时终态不停止」）
 * + 真实 `createHttpServer` 的 `GET /settings` 200。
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

/** `#sources` 区块切片（从 `<section id="sources"` 到下一个 `<section`）。 */
function sourcesBlock(): string {
  const html = readWeb('settings.html');
  const start = html.indexOf('<section id="sources"');
  const end = html.indexOf('<section id="memory"');
  assert.ok(start > 0 && end > start, 'sources / memory 区块必须存在且顺序正确');
  return html.slice(start, end);
}

/** `console.js` 里两个函数之间的切片（用于「这段代码必须/不得包含什么」的静态锁）。 */
function sliceBetween(js: string, from: string, to: string): string {
  const start = js.indexOf(from);
  const end = js.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `console.js 缺少 ${from} … ${to} 区段`);
  return js.slice(start, end);
}

/**
 * 从 `console.js` 抽出若干**纯函数**（不碰 DOM、不依赖模块状态）并放进隔离上下文执行。
 *
 * 只支持「函数体内字符串字面量不含花括号」的简单函数（当前抽取的两个都满足）；
 * 抽不出来就直接失败，避免静态锁退化成「只要文本还在就算过」。
 */
function loadPureFunctions(js: string, names: readonly string[]): Record<string, (...args: any[]) => any> {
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
  return vm.runInNewContext(`(function () {\n${sources.join('\n')}\nreturn { ${names.join(', ')} };\n})()`);
}

describe('P3 S5：重建进度/历史区块（静态锁）', () => {
  it('W1 两个区块存在且都在 #sources 内（#memory 之前）', () => {
    const block = sourcesBlock();
    for (const id of ['rebuild-status', 'rebuild-history', 'rebuild-kv', 'rebuild-history-rows']) {
      assert.ok(block.includes(`id="${id}"`), `#sources 内缺少 id="${id}"`);
    }
    const html = readWeb('settings.html');
    assert.ok(html.indexOf('id="rebuild-status"') < html.indexOf('id="memory"'), '进度区块必须在记忆区块之前');
    assert.ok(html.indexOf('id="rebuild-history"') < html.indexOf('id="memory"'), '历史区块必须在记忆区块之前');
    // 原 5 个 panel + 追加的 MCP 接入 panel + 工作区 panel。
    assert.equal((html.match(/<section id="/g) ?? []).length, 7, '应有 7 个 panel（status/llm/sources/workspaces/memory/logs/mcp）');
  });

  it('W2 历史表头 6 列（含「范围」），且源码里 tbody 不含假数据行', () => {
    const block = sourcesBlock();
    const tbodyAt = block.indexOf('id="rebuild-history-rows"');
    assert.ok(tbodyAt > 0, '缺少 rebuild-history-rows');
    const tableStart = block.lastIndexOf('<table', tbodyAt);
    const table = block.slice(tableStart, tbodyAt);
    const columns = (table.match(/<th>/g) ?? []).length;
    assert.equal(columns, 6, `历史表头应为 6 列（F5 加「范围」），实际 ${columns}`);
    const head = table.slice(table.indexOf('<thead>'), table.indexOf('</thead>'));
    for (const label of ['完成时间', '耗时', '结果', '范围', '失败摘要']) {
      assert.ok(head.includes(label), `表头缺少「${label}」`);
    }
    const tbody = /<tbody id="rebuild-history-rows">([\s\S]*?)<\/tbody>/.exec(block)?.[1] ?? '';
    assert.equal(tbody.trim(), '', 'tbody 源码里必须是空的（数据全部由 JS 渲染）');
  });

  it('W3 关键文案：进度/历史标题、空态「暂无重建记录」、idle「未在重建」', () => {
    const block = sourcesBlock();
    assert.ok(block.includes('<h3>重建进度</h3>'), '缺少「重建进度」小节标题');
    assert.ok(block.includes('<h3>重建历史</h3>'), '缺少「重建历史」小节标题');
    assert.ok(block.includes('暂无重建记录'), '缺少历史空态文案');
    assert.ok(block.includes('未在重建'), '缺少 idle 状态文案');
    assert.ok(block.includes('保留最近 50 次'), '应说明历史保留上限（与 REBUILD_HISTORY_MAX_ENTRIES=50 一致）');
  });

  it('W4 console.js 引用两条只读路由，轮询间隔 1s，终态即停', () => {
    const js = readWeb('console.js');
    assert.ok(js.includes("api('GET', '/api/index/rebuild/status')"), '缺 status 读取');
    assert.ok(js.includes("'/api/index/rebuild/history?limit='"), '缺 history 读取（应带 limit）');
    const poll = Number((/var REBUILD_STATUS_POLL_MS = (\d+);/.exec(js) ?? [])[1]);
    assert.ok(Number.isFinite(poll) && poll >= 1000 && poll <= 2000, `轮询间隔应在 1–2s，实际 ${poll}`);
    assert.match(js, /function isTerminalRebuild\(state\)/, '必须有终态判定');
    assert.match(js, /state === 'succeeded' \|\| state === 'failed'/, '终态 = succeeded | failed');
    assert.match(js, /stopRebuildPolling\(\)/, '必须有停止轮询的入口');
    assert.match(js, /setTimeout\(tick, REBUILD_STATUS_POLL_MS\)/, '轮询应按间隔自调度（不重叠）');
    // 点击重建时立刻开始轮询；F1 后要求「先立 POST 在飞标志，再起轮询」。
    assert.match(js, /rebuildRequestActive = true;\s*\n\s*startRebuildPolling\(\);\s*\n\s*try \{\s*\n\s*await request\(/,
      '点击重建时应立即开始轮询（且先置 POST 在飞标志）');
  });

  it('W5 重建区块失败只落本区块（不污染全局 notice，不打断轮询）', () => {
    const js = readWeb('console.js');
    assert.match(js, /function setRebuildError\(message\)/);
    assert.match(js, /setRebuildError\('重建状态读取失败：' \+ describeError\(/);
    assert.match(js, /setRebuildError\('重建历史读取失败：' \+ describeError\(/);
    // refreshAll 里重建两路的失败不进 failures 数组
    const refresh = js.slice(js.indexOf('async function refreshAll()'), js.indexOf('function bindStaticControls()'));
    assert.equal(/failures\.push\('重建/.test(refresh), false, '重建失败不得进全局 failures');
  });

  it('W6 危险 DOM / 存储 / 控制台输出 / 执行 API 零命中', () => {
    for (const file of ['settings.html', 'console.js']) {
      const text = readWeb(file);
      for (const needle of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'new Function', 'localStorage', 'sessionStorage', 'sk-']) {
        assert.equal(text.includes(needle), false, `${file} 不应包含 ${needle}`);
      }
      assert.equal(/eval\s*\(/.test(text), false, `${file} 不应包含 eval(`);
    }
    assert.equal(/console\.(log|warn|error|info)/.test(readWeb('console.js')), false, 'console.js 不应直接写控制台');
  });

  it('W7 console.js 的密钥协议字段仍只出现一次（A31 回归）', () => {
    const hits = readWeb('console.js').match(/apiKey(?!Env)/g) ?? [];
    assert.equal(hits.length, 1, 'P3 新增代码不得引入第二个 apiKey 字面量');
  });

  it('W8 两文件都不含凭据字面量（account / user_id / api_key / sk-）', () => {
    for (const file of ['settings.html', 'console.js']) {
      const text = readWeb(file);
      for (const needle of ['account', 'user_id', 'api_key', 'sk-']) {
        assert.equal(text.includes(needle), false, `${file} 不应出现 ${needle}`);
      }
    }
  });

  it('W11 F1：POST 在飞时读到上一次终态也不停轮询（纯函数真实执行 + 时序复现）', () => {
    const js = readWeb('console.js');
    const fns = loadPureFunctions(js, ['isTerminalRebuild', 'shouldStopRebuildPolling']);
    const isTerminal = fns.isTerminalRebuild as (state: unknown) => boolean;
    const shouldStop = fns.shouldStopRebuildPolling as (state: unknown, active: unknown) => boolean;

    // 终态口径没变
    assert.equal(isTerminal('succeeded'), true);
    assert.equal(isTerminal('failed'), true);
    for (const state of ['idle', 'running', undefined, null]) {
      assert.equal(isTerminal(state), false, `非终态：${String(state)}`);
    }

    // 核心矩阵：同一个「上一次的终态」在 POST 在飞期间**不得**停止；POST 返回后才停。
    for (const state of ['succeeded', 'failed']) {
      assert.equal(shouldStop(state, true), false, `${state} + POST 在飞 → 必须继续轮询（F1）`);
      assert.equal(shouldStop(state, false), true, `${state} + POST 已返回 → 停止`);
    }
    // running / idle / 空读数一律不停
    for (const state of ['running', 'idle', undefined]) {
      assert.equal(shouldStop(state, false), false, `非终态：${String(state)}`);
    }

    // 逐 tick 复现真实时序（第二次及以后的重建）：旧终态 → running → 终态。
    const timeline: Array<{ status: string; active: boolean; stop: boolean }> = [
      { status: 'succeeded', active: true, stop: false },
      { status: 'succeeded', active: true, stop: false },
      { status: 'running', active: true, stop: false },
      { status: 'running', active: false, stop: false },
      { status: 'failed', active: false, stop: true },
    ];
    for (const step of timeline) {
      assert.equal(
        shouldStop(step.status, step.active),
        step.stop,
        `tick(${step.status}, 在飞=${String(step.active)}) 的停止判定不符`,
      );
    }
  });

  it('W12 F1 接线：runRebuild 先置标志再起轮询、poll 走该判定、finally 复位', () => {
    const js = readWeb('console.js');
    const run = sliceBetween(js, 'async function runRebuild(', 'async function onRebuild(');
    assert.match(run, /rebuildRequestActive = true;\s*\n\s*startRebuildPolling\(\);/, '标志必须在起轮询之前置位');
    const finallyAt = run.lastIndexOf('} finally {');
    assert.ok(finallyAt > 0, 'runRebuild 必须有 finally 复位标志（成功/失败/Abort 都覆盖）');
    assert.ok(
      run.slice(finallyAt).includes('rebuildRequestActive = false;'),
      'finally 里必须把重建请求标志置回 false',
    );
    const poll = sliceBetween(js, 'async function pollRebuildOnce(', 'function startRebuildPolling(');
    assert.ok(
      poll.includes('shouldStopRebuildPolling(status.state, rebuildRequestActive)'),
      'pollRebuildOnce 必须用「POST 在飞」标志参与终态判定',
    );
    assert.equal(poll.includes('isTerminalRebuild('), false, 'pollRebuildOnce 不得再直接用 isTerminalRebuild 停止');
    // 停止必须让在飞 tick 失效（代次锁），否则 stop 与续排互相打架。
    assert.match(js, /rebuildPollGeneration \+= 1;/);
    assert.match(js, /generation === rebuildPollGeneration/);
  });

  it('W13 F2：页面发现 running 自动接上轮询，并在 running 时禁用「重建索引」', () => {
    const js = readWeb('console.js');
    const render = sliceBetween(js, 'function renderRebuild(', 'function formatLocalTime(');
    assert.match(js, /function applyRebuildButtonState\(\)/);
    assert.match(js, /button\.disabled = running;/, 'running 时必须禁用重建按钮');
    assert.ok(render.includes('applyRebuildButtonState();'), 'renderRebuild 结束要应用按钮状态');
    const sync = sliceBetween(js, 'function syncBusy()', 'function noticeItem(');
    assert.ok(sync.includes('applyRebuildButtonState()'), 'syncBusy 置回可用后必须再应用一次（F2）');
    const refresh = sliceBetween(js, 'async function refreshAll()', 'function bindStaticControls()');
    assert.ok(refresh.includes("state.rebuild.state === 'running'"), 'refreshAll 必须识别 running');
    assert.ok(refresh.includes('startRebuildPolling();'), 'refreshAll 发现 running 要自动起轮询');
    assert.ok(
      refresh.includes('rebuildPollTimer === null && !rebuildPollInFlight && !rebuildRequestActive'),
      '自动起轮询不得重复启动/重置已有轮询',
    );
  });

  it('W14 F3：409 EBUSY 不按失败处理，继续轮询', () => {
    const js = readWeb('console.js');
    const run = sliceBetween(js, 'async function runRebuild(', 'async function onRebuild(');
    const busyAt = run.indexOf("err.code === 'EBUSY' || err.status === 409");
    assert.ok(busyAt > 0, 'runRebuild 必须有 EBUSY/409 分支');
    const busyBranch = run.slice(busyAt, run.indexOf('stopRebuildPolling();', busyAt));
    assert.equal(busyBranch.includes('重建失败'), false, 'EBUSY 不得写成「重建失败」');
    assert.ok(busyBranch.includes('已有重建在运行'), 'EBUSY 文案要说明已有重建在运行');
    assert.ok(busyBranch.includes('startRebuildPolling()'), 'EBUSY 后要继续轮询');
    const beforeBusy = run.slice(run.indexOf('catch (err)'), busyAt);
    assert.equal(beforeBusy.includes('stopRebuildPolling();'), false, 'EBUSY 分支之前不得先停轮询');
  });

  it('W15 F4：history.warnings 有独立容器并被渲染（坏历史/写失败不再只剩空态）', () => {
    assert.ok(sourcesBlock().includes('id="rebuild-history-warnings"'), '缺少 history warnings 容器');
    const js = readWeb('console.js');
    const render = sliceBetween(js, 'function renderRebuildHistory(', 'function setRebuildError(');
    assert.ok(
      render.includes("renderWarnings('rebuild-history-warnings', view.warnings)"),
      '必须逐条渲染 view.warnings',
    );
    assert.ok(render.includes("renderWarnings('rebuild-history-warnings', [])"), '读失败时必须清空旧 warning');
    assert.equal(
      render.includes('rebuild-status-errors'),
      false,
      '不得复用 #rebuild-status-errors（status 轮询每秒 clear 会把 warning 吞掉）',
    );
    const refresh = sliceBetween(js, 'async function refreshRebuildHistory(', 'async function pollRebuildOnce(');
    assert.ok(refresh.includes("'历史不可用：'"), '历史读失败要给可见文案');
    assert.ok(refresh.includes('renderRebuildHistory(null)'), '读失败要清空旧行（不拿旧数据冒充当前）');
  });

  it('W16 F5：历史表「范围」列 / 本地时间 / 失败摘要折叠 / 20 条提示', () => {
    const js = readWeb('console.js');
    assert.match(js, /function rebuildRangeText\(item\)/);
    assert.ok(js.includes("'全部启用源（'"), 'sourceId 为 null → 全部启用源');
    assert.ok(js.includes("'单源：'"), '单源 → 显示 sourceId');
    assert.match(js, /at\.toLocaleString\(\)/, '完成时间必须本地化');
    assert.match(js, /function rebuildErrorsCell\(errors\)/);
    assert.ok(js.includes("el('details')") && js.includes("el('summary'"), '其余错误用 details/summary 折叠');
    assert.match(js, /var REBUILD_ERROR_DISPLAY_MAX = 5;/, '折叠最多 5 条');
    assert.ok(sourcesBlock().includes('最多显示最近 20 条'), '历史表要写明最多显示 20 条');
  });
});

describe('P3 S5：真实页面与既有区块', () => {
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

  it('W9 GET /settings 200 且含两个新区块（页面确实被服务）', async () => {
    for (const pathname of ['/settings', '/settings.html']) {
      const res = await fetch(`${baseUrl}${pathname}`);
      const html = await res.text();
      assert.equal(res.status, 200, pathname);
      assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
      assert.ok(html.includes('id="rebuild-status"'), `${pathname} 缺少 #rebuild-status`);
      assert.ok(html.includes('id="rebuild-history"'), `${pathname} 缺少 #rebuild-history`);
      assert.ok(html.includes('暂无重建记录'));
    }
  });

  it('W10 既有区块顺序与导航未变（status → llm → sources → memory → logs）', () => {
    const html = readWeb('settings.html');
    let last = -1;
    for (const needle of ['id="status"', 'id="llm"', 'id="sources"', 'id="memory"', 'id="logs"']) {
      const index = html.indexOf(needle);
      assert.ok(index > last, `${needle} 的位置或存在性异常`);
      last = index;
    }
    assert.match(html, /data-app-view="overview"[^>]*aria-current="true"/, '服务台导航仍标记当前视图');
  });
});
