/**
 * 管理页应用壳与设置弹框（静态锁 + 纯函数真跑）。
 *
 * 口径：
 * - 主区左侧是服务入口（概览 / 知识库 / 会话），可收起；
 * - 服务状态与设置由顶部栏两个按钮分别打开独立的 `<dialog>`；
 * - 设置弹框有 5 个设置分区，服务状态独立。
 * 断言直接读 `web/` 源文件，不启动服务、不写临时目录。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { WORKSPACE_ROOT } from './helpers/tmp.js';
import { readWeb } from './helpers/web.js';

const TABS = ['llm', 'embedding', 'retrieval', 'logs', 'backups'] as const;
const APP_VIEWS = ['overview', 'knowledge', 'sessions'] as const;

/** 从 console.js 抽出单个函数源码（与 rebuild-monitor-page 的纯函数抽取同款）。 */
function extractFunctionSource(js: string, name: string): string {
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
}

describe('管理页应用壳与设置弹框', () => {
  it('T1 顶部栏 + 左侧服务入口：品牌/折叠/搜索/状态/设置 + 三个服务', () => {
    const html = readWeb('settings.html');
    assert.match(html, /<main class="syn-app-shell">/);
    assert.match(html, /<header class="syn-topbar">/);
    assert.match(html, /class="syn-topbar-brand"[^>]*aria-label="Synaptex 服务台"/);
    assert.match(html, /<aside id="app-sidebar" class="syn-app-sidebar" aria-label="服务导航">/);
    assert.match(html, /id="settings-open"[^>]*aria-haspopup="dialog"[^>]*aria-controls="settings-dialog"[^>]*aria-expanded="false"/);
    assert.match(html, /id="app-sidebar-toggle"[^>]*aria-expanded="true"[^>]*aria-controls="app-sidebar"/);
    assert.match(html, /id="app-search-jump"[^>]*aria-expanded="false"[^>]*aria-controls="app-command"/);
    const topbar = /<header class="syn-topbar">([\s\S]*?)<\/header>/.exec(html)?.[1] ?? '';
    assert.equal((topbar.match(/aria-controls="settings-dialog"/g) ?? []).length, 1);
    assert.match(topbar, /id="app-status"[^>]*aria-controls="status-dialog"/);
    assert.match(readWeb('console.js'), /label: '服务状态'.*run: openStatusDialog/);

    const nav = /<nav class="syn-app-nav"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? '';
    assert.equal((nav.match(/class="syn-app-nav-item"/g) ?? []).length, 3, '左侧应有 3 个服务入口');
    assert.match(nav, /data-app-view="overview"[^>]*aria-current="true"/);
    assert.match(nav, /data-app-view="knowledge"/);
    assert.match(nav, /data-app-view="sessions"/);
    assert.doesNotMatch(nav, /data-app-view="mcp"/, 'MCP 已收进项目概览，不再是服务入口');
    assert.match(nav, /aria-label="知识库"[^>]*title="知识库"/);
    assert.match(nav, /aria-label="会话"[^>]*title="会话"/);
  });

  it('T2 服务状态独立，设置弹框包含五个分区', () => {
    const html = readWeb('settings.html');
    assert.match(html, /<dialog id="settings-dialog" class="syn-settings-dialog" aria-labelledby="settings-dialog-title">/);
    assert.match(html, /id="settings-close"/);
    assert.match(html, /id="settings-tabs"[^>]*role="tablist"[^>]*aria-orientation="horizontal"/);
    assert.match(html, /id="flash-dialog"/);

    const tabs = [...html.matchAll(/<button[^>]*data-tab="([a-z]+)"[^>]*>/g)].map((match) => match[1]);
    assert.deepEqual(tabs, [...TABS], '弹框内部是 5 个设置分区');
    const panels = [...html.matchAll(/<section id="([a-z]+)" class="syn-panel"[^>]*data-tabpanel="([a-z]+)"/g)];
    assert.deepEqual(panels.map((match) => match[1]), [...TABS], '设置 panel 数量/顺序不变');
    for (const match of panels) assert.equal(match[2], match[1], 'data-tabpanel 必须与 section id 一致');

    const settingsDialog = /<dialog id="settings-dialog"[\s\S]*?<\/dialog>/.exec(html)?.[0] ?? '';
    const selected = [...settingsDialog.matchAll(/<button[^>]*aria-selected="true"[^>]*>/g)];
    assert.equal(selected.length, 1);
    assert.match(selected[0]?.[0] ?? '', /id="tab-llm"/);
    const status = /<dialog id="status-dialog"[\s\S]*?<\/dialog>/.exec(html)?.[0] ?? '';
    assert.match(status, /id="status-close"/);
    assert.match(status, /id="status-refresh"/);
    assert.match(status, /id="status-kv"/);
    assert.doesNotMatch(html, /id="tab-status"/);
    const hidden = [...html.matchAll(/<section id="([a-z]+)" class="syn-panel"[^>]*\bhidden\b[^>]*>/g)].map((match) => match[1]);
    assert.deepEqual(hidden, ['embedding', 'retrieval', 'logs', 'backups']);
  });

  it('T3 弹框 ARIA、panel 顺序与 #status 的 #logs 入口保持', () => {
    const html = readWeb('settings.html');
    for (const id of TABS) {
      assert.match(html, new RegExp(`id="tab-${id}"[^>]*aria-controls="${id}"`), `缺少 ${id} tab → panel 关联`);
      assert.match(html, new RegExp(`<section id="${id}" class="syn-panel"[^>]*aria-labelledby="tab-${id}"`), `缺少 ${id} panel → tab 关联`);
    }
    assert.match(html, /<a href="#logs">/, '#status 的日志入口必须保留');
    assert.equal((html.match(/role="tabpanel"/g) ?? []).length, 5);
    assert.equal((html.match(/class="overview-editor"/g) ?? []).length, 4);
    const positions = TABS.map((id) => html.indexOf(`<section id="${id}"`));
    for (let index = 1; index < positions.length; index += 1) {
      assert.ok(positions[index - 1]! < positions[index]!, '5 个 panel 的源码顺序不能变');
    }
  });

  it('T4 主壳/弹框脚本齐全：服务视图切换、弹框开关、侧栏收起、hash 同步', () => {
    const js = readWeb('console.js');
    for (const name of ['openSettingsDialog', 'closeSettingsDialog', 'bindSettingsDialog', 'syncModalOpenClass', 'showAppView', 'syncAppViewFromLocation', 'bindAppShell', 'bindTopbar', 'renderAppDetails', 'goAppView', 'openCommand', 'closeCommand', 'toggleCommand', 'renderCommandList', 'setCommandActive', 'runCommand', 'renderServiceSearch', 'onServiceSearch', 'loadIntegration', 'renderIntegration', 'openAgentDialog', 'bindIntegration']) {
      assert.match(js, new RegExp(`function ${name}\\(`), `console.js 缺少 ${name}`);
    }
    assert.match(js, /var APP_VIEWS = \['overview', 'knowledge', 'sessions'\];/);
    assert.match(js, /var COMMANDS = \[/);
    assert.match(js, /dialog\.showModal\(\)/);
    assert.match(js, /document\.body\.classList\.add\('syn-modal-open'\)/);
    assert.match(js, /syn-app-sidebar--collapsed/);
    assert.match(js, /window\.history\.replaceState/);
    assert.match(js, /addEventListener\('hashchange', syncAppViewFromLocation\)/);
    assert.match(js, /renderAppDetails\(\);\s*\n\s*await refreshAll\(\)/, 'boot 时必须先装配服务壳再加载数据');
    const refresh = js.slice(js.indexOf('async function refreshAll()'), js.indexOf('function bindStaticControls()'));
    assert.match(js, /async function refreshEmbeddingInBackground\(\)/, '向量状态应有独立后台加载');
    const core = refresh.slice(0, refresh.indexOf('// 向量覆盖率'));
    assert.equal(core.includes("api('GET', '/api/settings/embedding')"), false, '慢向量状态请求不得阻塞 refreshAll');
    assert.match(refresh, /void refreshEmbeddingInBackground\(\)/, '基础状态加载后应启动向量状态后台加载');
    assert.equal(core.includes('refreshRebuild()'), false, '重建状态不得阻塞 refreshAll');
    assert.equal(core.includes('reloadLogs()'), false, '日志读取不得阻塞 refreshAll');
    assert.equal(core.includes('reloadBackups()'), false, '备份读取不得阻塞 refreshAll');
    assert.match(js, /void refreshRebuild\(\);\s*\n\s*void reloadLogs\(\);\s*\n\s*void reloadBackups\(\);/,
      '慢状态区块应在基础状态完成后独立刷新');
    const controls = js.slice(js.indexOf('function bindStaticControls()'), js.indexOf('async function bootSettings()'));
    assert.equal(controls.includes('bindKnowledge()'), false, '知识库首次扫描不得阻塞服务台初始化');
    assert.match(js, /state\.initialized = true;\s*\n\s*\/\/ 工作区知识库首次扫描可能很慢[\s\S]*?bindKnowledge\(\);/,
      '服务台恢复交互后才启动知识库首次加载');

    for (const needle of [
      'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'new Function',
      'localStorage', 'sessionStorage', 'Blob', 'createObjectURL',
    ]) {
      assert.equal(js.includes(needle), false, `console.js 不应包含 ${needle}`);
    }
    assert.equal(/eval\s*\(/.test(js), false, 'console.js 不应包含 eval(');
  });

  it('T5 settingsTabName 支持 panel 与 panel 内锚点（vm 真跑）', () => {
    const js = readWeb('console.js');
    const source = extractFunctionSource(js, 'settingsTabName');
    const documentStub = {
      getElementById(id: string) {
        if (id === 'logs-kv') return { closest: () => ({ getAttribute: () => 'logs' }) };
        if (id === 'rebuild-status') return { closest: () => ({ getAttribute: () => 'sources' }) };
        return null;
      },
    };
    const fn = vm.runInNewContext(
      `(function () {\n${source}\nreturn settingsTabName;\n})()`,
      { SETTINGS_TABS: [...TABS], document: documentStub },
    ) as (value: string) => string;

    assert.equal(fn('#status'), '', '独立状态弹框不属于设置页签');
    assert.equal(fn('llm'), 'llm');
    assert.equal(fn('#logs-kv'), 'logs', 'panel 内锚点应归到所在分区');
    assert.equal(fn('#mcp'), '', '项目接入由概览处理');
    assert.equal(fn('#rebuild-status'), '', '重建锚点由概览处理');
    assert.equal(fn('#nope'), '', '未知 hash 不切分区');
    assert.equal(fn(''), '', '空 hash 保持默认分区');
  });

  it('T6 CSS：可收起服务侧栏、非全屏弹框、弹框内部水平页签、窄屏适配', () => {
    const css = readWeb('console.css');
    assert.match(css, /\.syn-app-shell\s*\{[\s\S]*?grid-template-columns:\s*auto minmax\(0, 1fr\);/);
    assert.match(css, /\.syn-topbar\s*\{[\s\S]*?position:\s*sticky;/);
    assert.match(css, /\.syn-topbar\s*\{[\s\S]*?grid-column:\s*1 \/ -1;/);
    assert.match(css, /\.syn-app-sidebar\s*\{[\s\S]*?width:\s*232px;/);
    assert.match(css, /\.syn-app-sidebar--collapsed\s*\{[\s\S]*?width:\s*64px;/);
    assert.match(css, /\.syn-command\s*\{[\s\S]*?position:\s*absolute;/);
    assert.match(css, /\.form-grid\s*\{[\s\S]*?grid-template-columns:/);
    assert.match(css, /\.syn-agent-dialog\s*\{[\s\S]*?width:\s*min\(760px, calc\(100vw - 40px\)\);/);
    assert.match(css, /\.syn-settings-dialog\s*\{[\s\S]*?width:\s*min\(1080px, calc\(100vw - 48px\)\);/);
    assert.match(css, /\.syn-settings-dialog\s*\{[\s\S]*?height:\s*min\(86vh, 820px\);/);
    assert.match(css, /\.syn-settings-dialog::backdrop\s*\{/);
    assert.match(css, /\.syn-tab\[aria-selected="true"\]\s*\{/);
    assert.match(css, /\.syn-tabpanel\[hidden\]\s*\{[\s\S]*?display:\s*none;/);
    assert.match(css, /@media \(max-width: 860px\)\s*\{[\s\S]*?\.syn-app-shell\s*\{[\s\S]*?grid-template-columns:\s*1fr;/);
  });

  it('T7 三个服务视图有独立容器，默认只显示概览；检索视图可发真实查询', () => {
    const html = readWeb('settings.html');
    for (const name of APP_VIEWS) {
      assert.match(html, new RegExp(`id="${name}" class="syn-view"[^>]*data-app-view-panel="${name}"`));
    }
    for (const name of ['knowledge', 'sessions']) {
      assert.match(html, new RegExp(`id="${name}"[^>]*\\bhidden\\b`), `${name} 视图默认隐藏`);
    }
    assert.doesNotMatch(html, /id="overview"[^>]*\bhidden\b/, '概览默认可见');
    assert.match(html, /id="knowledge-source"/);
    assert.match(html, /id="knowledge-documents"/);
    assert.match(html, /id="knowledge-document"/);
    assert.match(html, /id="session-tab-dsh"/);
    assert.match(html, /id="session-tab-ai"/);
    assert.match(html, /id="mcp-endpoint"/);
    assert.match(html, /id="mcp-snippet"/);
    assert.match(html, /id="integration-manual-prompt"/);
    assert.match(html, /id="integration-manual-copy"/);
    assert.match(html, /id="project-agents"/);
    assert.match(html, /id="agent-count"/);
    assert.match(html, /id="agent-dialog"/);
    assert.match(html, /id="agent-dialog-copy"/);
    assert.match(html, /synaptex_answer/);
    assert.doesNotMatch(html, /synaptex_search|synaptex_read/);
    assert.equal(html.includes('synaptex_expand'), false, 'MCP 工具表不再列出 synaptex_expand');
    assert.match(readWeb('integration.js'), /streamable-http/);
    assert.match(html, /id="app-command"/);
    assert.match(html, /id="app-command-input"/);
    assert.match(html, /id="app-command-list"/);
  });

  it('T8 会话视图不再残留旧独立页入口与旧顶部导航', () => {
    const html = readWeb('settings.html');
    assert.equal(html.includes('class="syn-nav"'), false, '服务台不应再带旧顶部导航');
    assert.equal(html.includes('href="/sessions"'), false, '不应再链接旧会话页');
    assert.equal(html.includes('打开会话占位页'), false, '会话视图不应再有跳旧页的按钮');
    assert.match(html, /只读显示最近 30 天的 DSH 会话和 AI 查询记录/);

    const css = readWeb('console.css');
    assert.equal(css.includes('body[data-page="sessions"]'), false, '旧会话页样式应已清理');
    assert.equal(existsSync(path.join(WORKSPACE_ROOT, 'web', 'sessions.html')), false, '旧会话页文件应已删除');
  });

  it('T9 项目接入、来源、映射和索引在概览中各有唯一的展开入口', () => {
    const html = readWeb('settings.html');
    assert.equal(html.includes('class="syn-app-head"'), false);
    const overview = html.slice(html.indexOf('id="overview"'), html.indexOf('id="knowledge"'));
    const dialog = /<dialog id="settings-dialog"[\s\S]*?<\/dialog>/.exec(html)?.[0] ?? '';
    for (const id of ['sources', 'workspaces', 'index', 'mcp']) {
      assert.match(overview, new RegExp('id="open-' + id + '".*aria-controls="' + id + '".*aria-expanded="false"'));
      assert.match(overview, new RegExp('id="' + id + '" class="overview-editor" aria-labelledby="open-' + id + '" hidden'));
      assert.equal(dialog.includes('id="' + id + '"'), false);
      assert.equal(html.split('id="' + id + '"').length, 2);
    }
    assert.match(overview, /id="integration-manual-prompt"/);
    assert.match(overview, /id="mcp-endpoint"/);
    assert.match(readWeb('shell.js'), /openEditor\(editor.id, raw\)/);
  });

  it('兼容设置折叠在配置与备份内，未展开时不主动读取插件配置', () => {
    const html = readWeb('settings.html');
    assert.match(html, /id="backups"[^>]+data-tabpanel="backups"[\s\S]*?<details id="memory" class="syn-details" data-section="openviking-memory">/);
    assert.doesNotMatch(html, /id="tab-memory"/);
    assert.match(readWeb('memory.js'), /event.target.open && !state.memory/);
  });

  it('T10 弹框叠加：关闭内层接入弹框后外层设置弹框仍保持滚动锁', () => {
    const js = readWeb('console.js');
    const source = extractFunctionSource(js, 'syncModalOpenClass');

    function locked(settingsOpen: boolean, agentOpen: boolean, statusOpen = false): boolean {
      const classes = new Set<string>();
      const doc = {
        body: {
          classList: {
            add(name: string): void { classes.add(name); },
            remove(name: string): void { classes.delete(name); },
          },
        },
        getElementById(id: string): { open: boolean } | null {
          if (id === 'settings-dialog') return { open: settingsOpen };
          if (id === 'status-dialog') return { open: statusOpen };
          if (id === 'agent-dialog') return { open: agentOpen };
          return null;
        },
      };
      const fn = vm.runInNewContext(
        `(function () {\n${source}\nreturn syncModalOpenClass;\n})()`,
        { byId: (id: string) => doc.getElementById(id), document: doc },
      ) as () => void;
      fn();
      return classes.has('syn-modal-open');
    }

    assert.equal(locked(false, false, true), true, '单独打开服务状态时保持滚动锁');
    assert.equal(locked(true, true), true, '双弹框：保持滚动锁');
    assert.equal(locked(true, false), true, '关闭内层接入弹框：外层设置弹框仍锁');
    assert.equal(locked(false, true), true, '仅内层打开：保持滚动锁');
    assert.equal(locked(false, false), false, '全部关闭：解除滚动锁');
  });
});
