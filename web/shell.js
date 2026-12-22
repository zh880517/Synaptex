import { state } from './state.js';
import { describeError, api } from './api.js';
import { byId, el, clear, formatMs, syncModalOpenClass, request } from './ui.js';
import { loadIntegration } from './integration.js';
import { loadWorkspaces } from './workspaces.js';

/** 管理页左侧分区（顺序与 HTML 的 7 个 panel 一致）。 */
var SETTINGS_TABS = ['status', 'llm', 'sources', 'workspaces', 'memory', 'logs', 'mcp'];
/** 主区的功能视图（左侧服务导航里的页内入口）。 */
var APP_VIEWS = ['overview', 'search', 'sessions'];
/** 顶部栏搜索（功能跳转）的条目。 */
var COMMANDS = [
  { label: '概览', hint: '服务入口', run: function () { goAppView('overview'); } },
  { label: '检索', hint: '快速检索', run: function () { goAppView('search'); } },
  { label: '会话', hint: '会话记录', run: function () { goAppView('sessions'); } },
  { label: '服务状态', hint: '设置 · 状态', run: function () { openSettingsDialog('status'); } },
  { label: 'LLM 设置', hint: '设置 · 模型 / 密钥', run: function () { openSettingsDialog('llm'); } },
  { label: '知识源', hint: '设置 · 本地 Markdown / OpenViking', run: function () { openSettingsDialog('sources'); } },
  { label: '工作区', hint: '设置 · 工作区映射', run: function () { openSettingsDialog('workspaces'); } },
  { label: '记忆查询', hint: '设置 · 插件开关', run: function () { openSettingsDialog('memory'); } },
  { label: '日志 / 诊断', hint: '设置 · 日志', run: function () { openSettingsDialog('logs'); } },
  { label: 'MCP 接入', hint: '设置 · Agent 工具', run: function () { openSettingsDialog('mcp'); } },
  { label: '打开完整检索页', hint: '/', run: function () { window.location.href = '/'; } }
];
var commandMatches = [];
var commandActive = 0;

/**
 * 管理页分区：hash → 分区名。支持直接命中 panel（#logs）以及 panel 内的锚点
 * （如 #logs-kv / #rebuild-status）；未知 hash 返回空串，保持当前分区。
 */
function settingsTabName(value) {
  var raw = String(value || '').replace(/^#/, '');
  if (raw === '') return '';
  if (SETTINGS_TABS.indexOf(raw) >= 0) return raw;
  var node = document.getElementById(raw);
  var panel = node && typeof node.closest === 'function'
    ? node.closest('[data-tabpanel]')
    : null;
  var name = panel ? String(panel.getAttribute('data-tabpanel') || '') : '';
  return SETTINGS_TABS.indexOf(name) >= 0 ? name : '';
}

/** 激活一个分区：同步 aria-selected / tabIndex / hidden；可选更新 URL hash。 */
function activateSettingsTab(name, options) {
  var opts = options || {};
  var target = SETTINGS_TABS.indexOf(name) >= 0 ? name : 'status';
  for (var i = 0; i < SETTINGS_TABS.length; i += 1) {
    var id = SETTINGS_TABS[i];
    var tab = byId('tab-' + id);
    var panel = byId(id);
    var selected = id === target;
    if (tab) {
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.tabIndex = selected ? 0 : -1;
      if (selected && opts.focus === true) tab.focus();
    }
    if (panel) panel.hidden = !selected;
  }
  if (target === 'mcp' && state.integration === null) void loadIntegration();
  // 首次直达 #workspaces 的数据由 refreshAll 负责，避免同时发起两轮读取。
  if (state.initialized) {
    if (target === 'workspaces' && state.workspaces === null) void loadWorkspaces();
  }
  if (opts.updateHash === true) {
    var hash = '#' + target;
    if (window.location.hash !== hash && window.history
      && typeof window.history.replaceState === 'function') {
      window.history.replaceState(null, '', hash);
    }
  }
  revealSelectedTab();
}

function revealSelectedTab() {
  const tab = document.querySelector('#settings-tabs [aria-selected="true"]');
  if (tab && byId('settings-dialog').open) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function bindSettingsTabs() {
  var list = byId('settings-tabs');
  if (!list) return;
  window.addEventListener('resize', revealSelectedTab);
  var tabs = list.querySelectorAll('[role="tab"]');
  for (var i = 0; i < tabs.length; i += 1) {
    tabs[i].addEventListener('click', function () {
      var name = String(this.getAttribute('data-tab') || '');
      activateSettingsTab(name, { updateHash: true });
    });
    tabs[i].addEventListener('keydown', function (event) {
      var key = event.key;
      var current = SETTINGS_TABS.indexOf(String(this.getAttribute('data-tab') || ''));
      if (current < 0) return;
      var next = -1;
      if (key === 'ArrowDown' || key === 'ArrowRight') {
        next = (current + 1) % SETTINGS_TABS.length;
      } else if (key === 'ArrowUp' || key === 'ArrowLeft') {
        next = (current - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
      } else if (key === 'Home') {
        next = 0;
      } else if (key === 'End') {
        next = SETTINGS_TABS.length - 1;
      } else {
        return;
      }
      event.preventDefault();
      activateSettingsTab(SETTINGS_TABS[next], { focus: true, updateHash: true });
    });
  }
}

/** 打开“状态与设置”非全屏弹框；可选直接切到某个设置分区。 */
function openSettingsDialog(tab) {
  var dialog = byId('settings-dialog');
  if (!dialog) return;
  closeCommand();
  const target = tab || document.querySelector('#settings-tabs [aria-selected="true"]')?.dataset.tab;
  if (target) activateSettingsTab(String(target), {
    updateHash: settingsTabName(window.location.hash) !== target,
  });
  if (!dialog.open) {
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }
  revealSelectedTab();
  syncModalOpenClass();
  var trigger = byId('settings-open');
  if (trigger) trigger.setAttribute('aria-expanded', 'true');
}

function closeSettingsDialog() {
  var dialog = byId('settings-dialog');
  if (dialog && dialog.open) {
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  }
  syncModalOpenClass();
  var trigger = byId('settings-open');
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
  restoreAppHash();
}

function restoreAppHash() {
  if (!settingsTabName(window.location.hash) && window.location.hash !== '#settings') return;
  var current = document.querySelector('.syn-app-nav-item[aria-current="true"]');
  goAppView(current ? current.getAttribute('data-app-view') : 'overview');
}

function bindSettingsDialog() {
  var dialog = byId('settings-dialog');
  var trigger = byId('settings-open');
  var close = byId('settings-close');
  if (trigger) trigger.addEventListener('click', function () { openSettingsDialog(); });
  var overviewSettings = byId('overview-settings');
  if (overviewSettings) overviewSettings.addEventListener('click', function () { openSettingsDialog(); });
  if (close) close.addEventListener('click', function () { closeSettingsDialog(); });
  if (dialog) {
    // 原生 close 事件异步分发。Esc 后紧接刷新时，需提前清掉旧分区的锚点。
    dialog.addEventListener('cancel', restoreAppHash);
    dialog.addEventListener('click', function (event) {
      if (event.target === dialog) closeSettingsDialog();
    });
    dialog.addEventListener('close', function () {
      syncModalOpenClass();
      var open = byId('settings-open');
      if (open) open.setAttribute('aria-expanded', 'false');
      if (!dialog.open) restoreAppHash();
    });
  }
}

/** 主区功能视图：概览 / 检索 / 会话。 */
function showAppView(name) {
  var target = APP_VIEWS.indexOf(name) >= 0 ? name : 'overview';
  var panels = document.querySelectorAll('[data-app-view-panel]');
  for (var i = 0; i < panels.length; i += 1) {
    panels[i].hidden = panels[i].getAttribute('data-app-view-panel') !== target;
  }
  var links = document.querySelectorAll('.syn-app-nav-item[data-app-view]');
  for (var j = 0; j < links.length; j += 1) {
    if (links[j].getAttribute('data-app-view') === target) links[j].setAttribute('aria-current', 'true');
    else links[j].removeAttribute('aria-current');
  }
}

function goAppView(name) {
  showAppView(name);
  closeCommand();
  if (window.history && typeof window.history.replaceState === 'function') {
    window.history.replaceState(null, '', '#' + name);
  }
}

function syncAppViewFromLocation() {
  var raw = String(window.location.hash || '').replace(/^#/, '');
  if (raw === 'settings') {
    openSettingsDialog();
    return;
  }
  if (settingsTabName(window.location.hash) !== '') {
    openSettingsDialog(settingsTabName(window.location.hash));
    return;
  }
  if (APP_VIEWS.indexOf(raw) >= 0) {
    showAppView(raw);
    return;
  }
  showAppView('overview');
}

function bindAppShell() {
  var sidebar = byId('app-sidebar');
  var toggle = byId('app-sidebar-toggle');
  if (sidebar && toggle) {
    toggle.addEventListener('click', function () {
      var collapsed = sidebar.classList.toggle('syn-app-sidebar--collapsed');
      toggle.setAttribute('aria-expanded', String(!collapsed));
      toggle.setAttribute('aria-label', collapsed ? '展开导航' : '收起导航');
      toggle.title = collapsed ? '展开导航' : '收起导航';
    });
  }
  var links = document.querySelectorAll('[data-app-view]');
  for (var i = 0; i < links.length; i += 1) {
    links[i].addEventListener('click', function (event) {
      var name = String(this.getAttribute('data-app-view') || '');
      if (APP_VIEWS.indexOf(name) < 0) return;
      event.preventDefault();
      goAppView(name);
    });
  }
  window.addEventListener('hashchange', syncAppViewFromLocation);
  syncAppViewFromLocation();
}

function renderCommandList(query) {
  var list = byId('app-command-list');
  if (!list) return;
  var needle = String(query || '').trim().toLowerCase();
  commandMatches = COMMANDS.filter(function (item) {
    var text = (item.label + ' ' + item.hint).toLowerCase();
    return needle === '' || text.indexOf(needle) >= 0;
  });
  commandActive = 0;
  clear(list);
  if (commandMatches.length === 0) {
    list.append(el('li', 'syn-command-empty', '没有匹配的功能。'));
    return;
  }
  for (var i = 0; i < commandMatches.length; i += 1) {
    (function (index) {
      var item = commandMatches[index];
      var li = el('li');
      var button = el('button', 'syn-command-item');
      button.type = 'button';
      button.setAttribute('aria-selected', index === 0 ? 'true' : 'false');
      button.append(el('span', null, item.label));
      button.append(el('span', 'syn-command-hint', item.hint));
      button.addEventListener('click', function () { runCommand(index); });
      li.append(button);
      list.append(li);
    })(i);
  }
}

function setCommandActive(index) {
  var list = byId('app-command-list');
  if (!list) return;
  var buttons = list.querySelectorAll('.syn-command-item');
  if (buttons.length === 0) return;
  commandActive = (index + buttons.length) % buttons.length;
  for (var i = 0; i < buttons.length; i += 1) {
    buttons[i].setAttribute('aria-selected', i === commandActive ? 'true' : 'false');
  }
}

function runCommand(index) {
  var item = commandMatches[index];
  if (!item) return;
  closeCommand();
  item.run();
}

function openCommand() {
  var panel = byId('app-command');
  var trigger = byId('app-search-jump');
  var input = byId('app-command-input');
  if (!panel) return;
  panel.hidden = false;
  if (trigger) trigger.setAttribute('aria-expanded', 'true');
  if (input) {
    input.value = '';
    renderCommandList('');
    input.focus();
  } else {
    renderCommandList('');
  }
}

function closeCommand() {
  var panel = byId('app-command');
  var trigger = byId('app-search-jump');
  if (panel) panel.hidden = true;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
}

function toggleCommand() {
  var panel = byId('app-command');
  if (!panel) return;
  if (panel.hidden) openCommand();
  else closeCommand();
}

function bindTopbar() {
  var status = byId('app-status');
  if (status) status.addEventListener('click', function () { openSettingsDialog('status'); });
  var search = byId('app-search-jump');
  if (search) search.addEventListener('click', function () { toggleCommand(); });
  var input = byId('app-command-input');
  if (input) {
    input.addEventListener('input', function () { renderCommandList(this.value); });
    input.addEventListener('keydown', function (event) {
      var key = event.key;
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault();
        var delta = key === 'ArrowDown' ? 1 : -1;
        setCommandActive(commandActive + delta);
        return;
      }
      if (key === 'Enter') {
        event.preventDefault();
        runCommand(commandActive);
        return;
      }
      if (key === 'Escape') {
        event.preventDefault();
        closeCommand();
      }
    });
  }
  document.addEventListener('click', function (event) {
    var panel = byId('app-command');
    var trigger = byId('app-search-jump');
    if (!panel || panel.hidden) return;
    if (panel.contains(event.target) || (trigger && trigger.contains(event.target))) return;
    closeCommand();
  });
}

function renderServiceSearch(result) {
  var list = byId('service-search-results');
  var status = byId('service-search-status');
  if (!list) return;
  clear(list);
  var hits = result && Array.isArray(result.results) ? result.results : [];
  if (status) {
    status.textContent = hits.length === 0
      ? '没有命中。'
      : '命中 ' + hits.length + ' 条（' + formatMs(result.latencyMs) + '）。';
  }
  for (var i = 0; i < hits.length; i += 1) {
    var hit = hits[i] || {};
    var li = el('li', 'syn-search-result');
    li.append(el('h3', null, String(hit.heading || hit.uri || '未命名章节')));
    if (hit.uri) li.append(el('p', 'syn-hint', String(hit.uri)));
    if (hit.snippet) li.append(el('p', null, String(hit.snippet)));
    if (hit.sectionId && hit.indexed !== false) {
      var link = el('a', null, '查看章节原文');
      link.href = '/api/section?' + new URLSearchParams({ uri: hit.uri, heading: hit.heading, sectionId: hit.sectionId });
      link.target = '_blank';
      li.append(link);
    }
    list.append(li);
  }
}

async function onServiceSearch(event) {
  if (event) event.preventDefault();
  var input = byId('service-search-query');
  var query = input ? String(input.value || '').trim() : '';
  var status = byId('service-search-status');
  var list = byId('service-search-results');
  if (query === '') {
    if (status) status.textContent = '请输入查询内容。';
    return;
  }
  if (status) status.textContent = '检索中…';
  clear(list);
  await request(async function () {
    try {
      var result = await api('POST', '/api/search', { query: query, topK: 5 });
      renderServiceSearch(result);
    } catch (err) {
      if (status) status.textContent = '检索失败：' + describeError(err);
    }
  });
}

function bindSearch() {
  var searchForm = byId('service-search-form');
  if (searchForm) {
    searchForm.addEventListener('submit', function (event) { void onServiceSearch(event); });
  }
}

export { bindSettingsTabs, bindSettingsDialog, bindAppShell, bindTopbar, bindSearch };
