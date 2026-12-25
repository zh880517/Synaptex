import { refreshStatus } from './status.js';
import { state } from './state.js';
import { refreshSearchWorkspaces } from './search.js';
import { byId, el, clear, syncModalOpenClass } from './ui.js';
import { loadWorkspaces } from './workspaces.js';

var SETTINGS_TABS = ['llm', 'embedding', 'retrieval', 'logs', 'backups', 'updates'];
const EDITORS = ['sources', 'workspaces', 'index', 'mcp'];
/** 主区的功能视图（左侧服务导航里的页内入口）。 */
var APP_VIEWS = ['overview', 'knowledge', 'sessions'];
/** 顶部栏搜索（功能跳转）的条目。 */
var COMMANDS = [
  { label: '概览', hint: '服务入口', run: function () { goAppView('overview'); } },
  { label: '知识库', hint: '来源 · 文档 · 章节 · 原文', run: function () { goAppView('knowledge'); } },
  { label: '会话', hint: '会话记录', run: function () { goAppView('sessions'); } },
  { label: '服务状态', hint: '配置校验 · 连通性 · 索引', run: openStatusDialog },
  { label: '回答模型', hint: '设置 · LLM / 密钥', run: () => openSettingsDialog('llm') },
  { label: '向量模型', hint: '设置 · Ollama / Embeddings', run: () => openSettingsDialog('embedding') },
  { label: '检索策略', hint: '设置 · 混合 / 仅全文', run: () => openSettingsDialog('retrieval') },
  { label: '知识源', hint: '概览 · 本地 Markdown / OpenViking', run: () => openEditor('sources') },
  { label: '工作区映射', hint: '概览 · 知识源映射', run: () => openEditor('workspaces') },
  { label: '索引管理', hint: '概览 · 全局索引重建 / 历史', run: () => openEditor('index') },
  { label: '运行日志', hint: '设置 · 诊断', run: () => openSettingsDialog('logs') },
  { label: '配置与备份', hint: '设置 · 导出 / 下载', run: () => openSettingsDialog('backups') },
  { label: '关于与更新', hint: '设置 · 版本 / 回退', run: () => openSettingsDialog('updates') },
  { label: '记忆查询', hint: '兼容设置 · OpenViking', run: () => openSettingsDialog('backups', true) },
  { label: 'MCP 接入', hint: '概览 · 客户端配置', run: () => openEditor('mcp') },
  { label: '打开完整检索页', hint: '/', run: function () { window.location.href = '/'; } }
];
var commandMatches = [];
var commandActive = 0;

/**
 * 管理页分区：hash → 分区名。支持直接命中 panel（#logs）以及 panel 内的锚点
 * （如 #logs-kv / #memory）；未知 hash 返回空串，保持当前分区。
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
  var target = SETTINGS_TABS.indexOf(name) >= 0 ? name : SETTINGS_TABS[0];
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
  byId('settings-dialog').querySelector('.syn-panels').scrollTop = 0;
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

function showDialog(dialog, trigger) {
  closeCommand();
  if (!dialog.open) dialog.showModal();
  byId(trigger).setAttribute('aria-expanded', 'true');
  syncModalOpenClass();
}

function openStatusDialog() {
  const dialog = byId('status-dialog');
  if (dialog.open) return;
  byId('settings-dialog').close();
  window.history.replaceState(null, '', '#status');
  showDialog(dialog, 'app-status');
  dialog.querySelector('.syn-panels').scrollTop = 0;
  if (state.initialized) void refreshStatus();
}

function openSettingsDialog(tab, memory = false) {
  byId('status-dialog').close();
  const target = tab || document.querySelector('#settings-tabs [aria-selected="true"]')?.dataset.tab;
  activateSettingsTab(target, { updateHash: settingsTabName(window.location.hash) !== target });
  showDialog(byId('settings-dialog'), 'settings-open');
  revealSelectedTab();
  if (memory) {
    byId('memory').open = true;
    window.history.replaceState(null, '', '#memory');
    byId('memory').querySelector('summary').focus();
    byId('memory').scrollIntoView({ block: 'start' });
  }
}

// close 事件可能晚于另一个弹框打开。仅在锚点仍属于本弹框时恢复主视图。
function restoreAppHash(dialog) {
  const hash = window.location.hash;
  const ownHash = dialog.id === 'status-dialog' ? hash === '#status'
    : hash === '#settings' || settingsTabName(hash) !== '';
  if (!ownHash) return;
  const current = document.querySelector('.syn-app-nav-item[aria-current="true"]');
  const view = current?.dataset.appView || 'overview';
  const editor = EDITORS.find(id => !byId(id).hidden);
  window.history.replaceState(null, '', '#' + (view === 'overview' && editor ? editor : view));
}

function closeSettingsDialog(dialog) {
  dialog.close();
  restoreAppHash(dialog);
}

function bindSettingsDialog() {
  for (const [id, trigger, open] of [
    ['status', 'app-status', openStatusDialog],
    ['settings', 'settings-open', openSettingsDialog],
  ]) {
    const dialog = byId(id + '-dialog');
    byId(trigger).addEventListener('click', () => open());
    byId(id + '-close').addEventListener('click', () => closeSettingsDialog(dialog));
    dialog.addEventListener('cancel', () => restoreAppHash(dialog));
    dialog.addEventListener('click', event => {
      if (event.target === dialog) closeSettingsDialog(dialog);
    });
    dialog.addEventListener('close', () => {
      syncModalOpenClass();
      if (dialog.open) return;
      byId(trigger).setAttribute('aria-expanded', 'false');
      restoreAppHash(dialog);
    });
  }
}

/** 主区功能视图：概览 / 检索 / 会话。 */
function showAppView(name) {
  var target = APP_VIEWS.indexOf(name) >= 0 ? name : 'overview';
  if (target === 'search') void refreshSearchWorkspaces();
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

function showEditor(target) {
  for (const id of ['flash-knowledge', 'flash-mcp']) {
    byId(id).hidden = true;
    clear(byId(id));
  }
  for (const id of EDITORS) {
    byId(id).hidden = target !== id;
    byId('open-' + id).setAttribute('aria-expanded', String(target === id));
  }
  if (state.initialized && target === 'workspaces' && state.workspaces === null) void loadWorkspaces();
}

function openEditor(target, anchor = target) {
  byId('settings-dialog').close();
  byId('status-dialog').close();
  closeCommand();
  showAppView('overview');
  showEditor(target);
  window.history.replaceState(null, '', '#' + anchor);
  const trigger = byId('open-' + target);
  const focus = () => {
    if (byId(target).hidden) return;
    trigger.focus({ preventScroll: true });
    const node = anchor === target ? trigger.closest('.project-panel') : byId(anchor);
    node.scrollIntoView({ block: 'start' });
  };
  requestAnimationFrame(focus);
}

function goAppView(name) {
  showEditor('');
  showAppView(name);
  closeCommand();
  if (window.history && typeof window.history.replaceState === 'function') {
    window.history.replaceState(null, '', '#' + name);
  }
}

function syncAppViewFromLocation() {
  var raw = String(window.location.hash || '').replace(/^#/, '');
  if (raw === 'status') {
    openStatusDialog();
    return;
  }
  if (raw === 'settings') {
    openSettingsDialog();
    return;
  }
  const node = byId(raw);
  const editor = node?.closest('.overview-editor');
  if (editor && EDITORS.includes(editor.id)) {
    openEditor(editor.id, raw);
    return;
  }
  if (settingsTabName(window.location.hash) !== '') {
    openSettingsDialog(settingsTabName(window.location.hash), !!node?.closest('#memory'));
    const details = node?.closest('details');
    if (details) details.open = true;
    if (node && !node.matches('[data-tabpanel]')) node.scrollIntoView({ block: 'start' });
    return;
  }
  if (APP_VIEWS.indexOf(raw) >= 0) {
    byId('settings-dialog').close();
    byId('status-dialog').close();
    showEditor('');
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
  for (const id of EDITORS) {
    byId('open-' + id).addEventListener('click', () => {
      if (byId(id).hidden) openEditor(id);
      else goAppView('overview');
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
  var manage = byId('workspace-manage');
  if (manage) manage.addEventListener('click', function () { openEditor('mcp'); });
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

export { bindSettingsTabs, bindSettingsDialog, bindAppShell, bindTopbar };
