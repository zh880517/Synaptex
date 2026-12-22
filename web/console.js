/*
 * Synaptex Web 控制台共享脚本（T5，零依赖、无构建链）。
 *
 * 安全硬规则（t5-plan §5.4，代码评审逐条对照）：
 * 1. 只用 textContent / createElement / replaceChildren 组装 DOM；不拼 HTML 字符串，
 *    不使用任何「把字符串当 HTML 写进节点」的 API（静态扫描锁定）。
 * 2. API Key 仅存在于密码输入框的当前值与本次请求体里：不回填、不上屏、不写任何 Web Storage、
 *    不进 URL、不打印日志；请求结束立即清空输入框。
 * 3. 所有服务端字符串（模型名、告警、source id、错误文案）一律经 textContent。
 * 4. 请求在飞时全部按钮 disabled + aria-busy；失败必须给可读文案（message + fields）。
 * 5. 409 → 提示「配置已被其它页面或进程修改」并给刷新入口。
 */
(function () {
  'use strict';

  /** 写接口自定义头（与 src/server/csrf.ts 同名）。 */
  var REQUEST_HEADER = 'X-Synaptex-Request';
  /** `PUT /api/settings/llm` 的密钥字段名（协议契约，只在此处出现一次）。 */
  var KEY_FIELD = 'apiKey';
  /** 重建索引的页面等待上限（服务端 requestTimeout=300s；180s 留余量）。 */
  var REBUILD_TIMEOUT_MS = 180000;
  /** P3：重建进度轮询间隔（ms）与最大轮询次数（≈ 240s 上限，防挂死）。 */
  var REBUILD_STATUS_POLL_MS = 1000;
  var REBUILD_POLL_MAX_ATTEMPTS = 240;
  /** P3：历史列表请求的 limit（服务端钳位 1..50，缺省 20）。 */
  var REBUILD_HISTORY_LIMIT = 20;
  /** P3：失败摘要最多展开的条数（与 `REBUILD_ERROR_MAX = 5` 一致）。 */
  var REBUILD_ERROR_DISPLAY_MAX = 5;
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
    { label: 'OpenViking 源', hint: '设置 · 知识库', run: function () { openSettingsDialog('sources'); } },
    { label: '工作区', hint: '设置 · 工作区映射', run: function () { openSettingsDialog('workspaces'); } },
    { label: '记忆查询', hint: '设置 · 插件开关', run: function () { openSettingsDialog('memory'); } },
    { label: '日志 / 诊断', hint: '设置 · 日志', run: function () { openSettingsDialog('logs'); } },
    { label: 'MCP 接入', hint: '设置 · Agent 工具', run: function () { openSettingsDialog('mcp'); } },
    { label: '打开完整检索页', hint: '/', run: function () { window.location.href = '/'; } }
  ];
  var commandMatches = [];
  var commandActive = 0;

  var state = {
    configDigest: '',
    defaultProject: '',
    mode: 'single',
    llm: null,
    sources: null,
    workspaces: null,
    workspacesDigest: '',
    workspaceRows: [],
    memory: null,
    rebuild: null,
    rebuildHistory: null,
    overview: null,
    logs: null,
    backups: null,
    logTail: null,
    integration: null,
    agentSnippet: '',
    rows: []
  };
  /** MCP 分区首次打开 / 重新检测时的并发去重（同一时刻只发一次检测请求）。 */
  var integrationLoading = false;

  // ---------------------------------------------------------------------------
  // 网络出口（唯一）：自动加 JSON 头与 CSRF 头，解析 `{error:{code,message,fields?}}`
  // ---------------------------------------------------------------------------

  function requestFailure(message, status, code, fields) {
    var err = new Error(message);
    err.status = status;
    err.code = code;
    err.fields = fields;
    return err;
  }

  function describeError(err) {
    if (err && typeof err.message === 'string' && err.message !== '') return err.message;
    return String(err);
  }

  async function api(method, path, body, options) {
    var opts = options || {};
    var init = { method: method, headers: { accept: 'application/json' } };
    init.headers[REQUEST_HEADER] = '1';
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (opts.signal !== undefined) init.signal = opts.signal;

    var response;
    try {
      response = await fetch(path, init);
    } catch (err) {
      // 中止（AbortController 超时）必须保留原名，供调用方走专用提示（F1）；其余包成可读错误。
      if (err && err.name === 'AbortError') throw err;
      throw requestFailure('请求失败：' + describeError(err), 0, '', []);
    }
    var text = '';
    try {
      text = await response.text();
    } catch (err) {
      text = '';
    }
    var payload = null;
    if (text !== '') {
      try {
        payload = JSON.parse(text);
      } catch (err) {
        payload = null;
      }
    }
    if (response.ok === false) {
      var bodyError = payload !== null && typeof payload === 'object' && payload.error !== null
        && typeof payload.error === 'object' ? payload.error : {};
      var fields = Array.isArray(bodyError.fields) ? bodyError.fields : [];
      var message = typeof bodyError.message === 'string' && bodyError.message !== ''
        ? bodyError.message
        : '请求失败：HTTP ' + response.status;
      throw requestFailure(message, response.status, typeof bodyError.code === 'string' ? bodyError.code : '', fields);
    }
    return payload;
  }

  async function request(task) {
    inFlight += 1;
    syncBusy();
    try {
      return await task();
    } finally {
      inFlight -= 1;
      syncBusy();
    }
  }

  // ---------------------------------------------------------------------------
  // DOM 原语（只 textContent / createElement）
  // ---------------------------------------------------------------------------

  function byId(id) {
    return document.getElementById(id);
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    if (node) node.replaceChildren();
  }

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
    if (target === 'workspaces' && state.workspaces === null) void loadWorkspaces();
    if (opts.updateHash === true) {
      var hash = '#' + target;
      if (window.location.hash !== hash && window.history
        && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', hash);
      }
    }
  }

  function syncSettingsTabFromLocation() {
    var name = settingsTabName(window.location.hash);
    if (name !== '') openSettingsDialog(name);
  }

  function bindSettingsTabs() {
    var list = byId('settings-tabs');
    if (!list) return;
    var tabs = list.querySelectorAll('[role="tab"]');
    for (var i = 0; i < tabs.length; i += 1) {
      tabs[i].addEventListener('click', function () {
        var name = String(this.getAttribute('data-tab') || '');
        activateSettingsTab(name);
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
        activateSettingsTab(SETTINGS_TABS[next], { focus: true });
      });
    }
    window.addEventListener('hashchange', syncSettingsTabFromLocation);
    syncSettingsTabFromLocation();
  }

  /** 任一弹框仍打开时保持滚动锁；关闭内层接入弹框不能解除外层设置弹框的锁。 */
  function syncModalOpenClass() {
    var settings = byId('settings-dialog');
    var agent = byId('agent-dialog');
    var open = (settings && settings.open === true) || (agent && agent.open === true);
    if (open) document.body.classList.add('syn-modal-open');
    else document.body.classList.remove('syn-modal-open');
  }

  /** 打开“状态与设置”非全屏弹框；可选直接切到某个设置分区。 */
  function openSettingsDialog(tab) {
    var dialog = byId('settings-dialog');
    if (!dialog) return;
    closeCommand();
    if (tab !== undefined && tab !== null && tab !== '') activateSettingsTab(String(tab));
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }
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
  }

  function bindSettingsDialog() {
    var dialog = byId('settings-dialog');
    var trigger = byId('settings-open');
    var close = byId('settings-close');
    if (trigger) trigger.addEventListener('click', function () { openSettingsDialog(); });
    if (close) close.addEventListener('click', function () { closeSettingsDialog(); });
    if (dialog) {
      dialog.addEventListener('click', function (event) {
        if (event.target === dialog) closeSettingsDialog();
      });
      dialog.addEventListener('close', function () {
        syncModalOpenClass();
        var open = byId('settings-open');
        if (open) open.setAttribute('aria-expanded', 'false');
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
        toggle.textContent = collapsed ? '▥' : '▤';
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

  function renderAppDetails() {
    var endpoint = window.location.origin + '/mcp';
    var code = byId('mcp-endpoint');
    if (code) code.textContent = endpoint;
    var snippet = byId('mcp-snippet');
    if (snippet) {
      snippet.textContent = 'transport: streamable-http\nurl: ' + endpoint + '\nserverName: synaptex';
    }
  }

  function renderIntegration(view) {
    var manual = byId('integration-manual-prompt');
    var status = byId('integration-status');
    var list = byId('integration-agents');
    if (manual) {
      manual.textContent = view && view.manual && typeof view.manual.prompt === 'string'
        ? view.manual.prompt
        : '接入信息不可用。';
    }
    if (!list) return;
    clear(list);
    if (!view || !Array.isArray(view.agents)) {
      if (status) status.textContent = '未获取到本机 Agent 检测结果。';
      return;
    }
    var detected = view.agents.filter(function (agent) { return agent.detected === true; }).length;
    if (status) {
      status.textContent = '检测完成：' + detected + '/' + view.agents.length
        + ' 个工具可用；未检测到目录的工具不显示接入按钮。';
    }
    for (var i = 0; i < view.agents.length; i += 1) {
      (function (agent) {
        var card = el('div', 'syn-agent-card');
        var head = el('div', 'syn-agent-head');
        head.append(el('h3', null, String(agent.label)));
        head.append(el(
          'span',
          agent.detected === true ? 'syn-agent-status syn-agent-status-ok' : 'syn-agent-status syn-agent-status-missing',
          agent.detected === true ? '已检测到' : '未检测到',
        ));
        card.append(head);
        card.append(el('p', 'syn-hint', '目录：' + String(agent.path || '-')));
        if (agent.configPath) card.append(el('p', 'syn-agent-path', '配置：' + String(agent.configPath)));
        if (agent.detected === true) {
          var actions = el('div', 'syn-actions');
          var button = el('button', 'syn-btn syn-btn-small', '接入');
          button.type = 'button';
          button.addEventListener('click', function () { openAgentDialog(agent); });
          actions.append(button);
          card.append(actions);
        } else {
          card.append(el('p', 'syn-hint', '未检测到目录，接入按钮已隐藏。'));
        }
        list.append(card);
      })(view.agents[i]);
    }
  }

  async function loadIntegration() {
    if (integrationLoading) return;
    integrationLoading = true;
    var status = byId('integration-status');
    if (status) status.textContent = '正在检测本机 Agent 目录…';
    try {
      await request(async function () {
        try {
          state.integration = await api('GET', '/api/integration/agents');
          renderIntegration(state.integration);
        } catch (err) {
          state.integration = null;
          renderIntegration(null);
          if (status) status.textContent = '检测失败：' + describeError(err);
        }
      });
    } finally {
      integrationLoading = false;
    }
  }

  function openAgentDialog(agent) {
    var dialog = byId('agent-dialog');
    if (!dialog || !agent) return;
    var title = byId('agent-dialog-title');
    var sub = byId('agent-dialog-sub');
    var instructions = byId('agent-dialog-instructions');
    var target = byId('agent-dialog-path');
    var snippet = byId('agent-dialog-snippet');
    if (title) title.textContent = String(agent.label) + ' 接入';
    if (sub) sub.textContent = (agent.detected === true ? '已检测到：' : '未检测到：') + String(agent.path || '');
    if (instructions) instructions.textContent = String(agent.instructions || '');
    if (target) target.textContent = '配置目标：' + String(agent.configPath || '');
    if (snippet) snippet.textContent = String(agent.snippet || '');
    state.agentSnippet = typeof agent.snippet === 'string' ? agent.snippet : '';
    var hint = byId('flash-agent');
    if (hint) {
      clear(hint);
      hint.hidden = true;
    }
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }
    syncModalOpenClass();
  }

  function closeAgentDialog() {
    var dialog = byId('agent-dialog');
    if (dialog && dialog.open) {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    }
    syncModalOpenClass();
  }

  function bindIntegration() {
    var refresh = byId('integration-refresh');
    if (refresh) refresh.addEventListener('click', function () { void loadIntegration(); });
    var manualCopy = byId('integration-manual-copy');
    if (manualCopy) {
      manualCopy.addEventListener('click', function () {
        var prompt = byId('integration-manual-prompt');
        if (prompt) copyText(String(prompt.textContent || ''));
      });
    }
    var dialog = byId('agent-dialog');
    var close = byId('agent-dialog-close');
    if (close) close.addEventListener('click', function () { closeAgentDialog(); });
    var copy = byId('agent-dialog-copy');
    if (copy) copy.addEventListener('click', function () { copyText(state.agentSnippet); });
    if (dialog) {
      dialog.addEventListener('click', function (event) {
        if (event.target === dialog) closeAgentDialog();
      });
      dialog.addEventListener('close', function () {
        syncModalOpenClass();
        state.agentSnippet = '';
      });
    }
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

  function setValue(id, value) {
    var node = byId(id);
    if (!node) return;
    var text = value === undefined || value === null ? '' : String(value);
    if (node.tagName === 'SELECT') {
      ensureOption(node, text);
      node.value = text;
      return;
    }
    node.value = text;
  }

  function ensureOption(select, value) {
    if (value === '') return;
    for (var i = 0; i < select.options.length; i += 1) {
      if (select.options[i].value === value) return;
    }
    select.append(el('option', null, value));
  }

  function formatDuration(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '-';
    var totalSeconds = Math.floor(ms / 1000);
    if (totalSeconds < 60) return totalSeconds + ' 秒';
    var minutes = Math.floor(totalSeconds / 60);
    if (minutes < 60) return minutes + ' 分 ' + (totalSeconds % 60) + ' 秒';
    var hours = Math.floor(minutes / 60);
    return hours + ' 时 ' + (minutes % 60) + ' 分';
  }

  function formatMs(value) {
    return typeof value === 'number' && isFinite(value) ? value + ' ms' : '-';
  }

  // ---------------------------------------------------------------------------
  // 提示 / 字段级错误 / 忙碌状态
  // ---------------------------------------------------------------------------

  var inFlight = 0;

  function syncBusy() {
    var busy = inFlight > 0;
    var buttons = document.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].disabled = busy;
      if (busy) buttons[i].setAttribute('aria-busy', 'true');
      else buttons[i].removeAttribute('aria-busy');
    }
    // 请求结束后这里会把全部按钮置回可用：重建进行中要再按状态禁用一次（F2）。
    if (!busy) applyRebuildButtonState();
  }

  function noticeHosts() {
    var ids = ['flash', 'flash-dialog', 'flash-agent'];
    var hosts = [];
    for (var i = 0; i < ids.length; i += 1) {
      var host = byId(ids[i]);
      if (host) hosts.push(host);
    }
    return hosts;
  }

  function noticeItem(kind, text) {
    var hosts = noticeHosts();
    var items = [];
    for (var i = 0; i < hosts.length; i += 1) {
      var li = el('li', 'syn-' + kind, text);
      hosts[i].append(li);
      hosts[i].hidden = false;
      items.push(li);
    }
    return items;
  }

  function notice(kind, lines) {
    clearNotices();
    var items = Array.isArray(lines) ? lines : [lines];
    for (var i = 0; i < items.length; i += 1) {
      if (items[i] === undefined || items[i] === null || items[i] === '') continue;
      noticeItem(kind, String(items[i]));
    }
  }

  function noticeAction(kind, lines, label, action) {
    clearNotices();
    var items = Array.isArray(lines) ? lines : [lines];
    for (var i = 0; i < items.length; i += 1) {
      if (items[i] === undefined || items[i] === null || items[i] === '') continue;
      noticeItem(kind, String(items[i]));
    }
    var hosts = noticeHosts();
    for (var h = 0; h < hosts.length; h += 1) {
      var last = hosts[h].lastElementChild;
      if (!last) continue;
      var button = el('button', 'syn-btn syn-btn-ghost syn-btn-small', label);
      button.type = 'button';
      button.addEventListener('click', function () {
        action();
      });
      last.append(' ');
      last.append(button);
    }
  }

  function clearNotices() {
    var hosts = noticeHosts();
    for (var i = 0; i < hosts.length; i += 1) {
      clear(hosts[i]);
      hosts[i].hidden = true;
    }
  }

  function clearFieldErrors() {
    var errors = document.querySelectorAll('.syn-field-error');
    for (var i = 0; i < errors.length; i += 1) errors[i].remove();
    var invalid = document.querySelectorAll('[aria-invalid="true"]');
    for (var j = 0; j < invalid.length; j += 1) invalid[j].removeAttribute('aria-invalid');
  }

  /**
   * 字段级错误：先对 `[data-field]` 建一次 `path → element`（null 原型，避免 `__proto__` 等键命中
   * Object 原型），再按 `field.path` 精确取值 —— **不**把服务端字符串拼进选择器（F7：
   * `a"b` 这类未知键会让 `querySelector` 抛 SyntaxError，整段错误提示失效）。
   */
  function fieldErrors(fields) {
    clearFieldErrors();
    if (!Array.isArray(fields)) return;
    var nodes = document.querySelectorAll('[data-field]');
    var targets = Object.create(null);
    for (var t = 0; t < nodes.length; t += 1) {
      var key = nodes[t].getAttribute('data-field');
      if (typeof key === 'string' && key !== '') targets[key] = nodes[t];
    }
    for (var i = 0; i < fields.length; i += 1) {
      var field = fields[i];
      if (!field || typeof field.path !== 'string') continue;
      var target = targets[field.path];
      if (!target || typeof target.setAttribute !== 'function') continue;
      target.setAttribute('aria-invalid', 'true');
      var message = el('p', 'syn-field-error', field.message);
      target.insertAdjacentElement('afterend', message);
    }
  }

  function showRequestError(err) {
    var lines = [err && err.message ? err.message : '请求失败'];
    if (err && Array.isArray(err.fields) && err.fields.length > 0) {
      for (var i = 0; i < err.fields.length; i += 1) {
        var field = err.fields[i] || {};
        var path = typeof field.path === 'string' && field.path !== '' ? field.path + '：' : '';
        lines.push('· ' + path + String(field.message === undefined ? '' : field.message));
      }
      fieldErrors(err.fields);
    }
    if (err && err.status === 409) {
      // 409 EBUSY（已有重建在跑）不是「配置被改」，不给误导性的「刷新后重试」（P3 F3）。
      if (err.code !== 'EBUSY') lines.push('配置已被其它页面或进程修改，请刷新后重试。');
      noticeAction('warn', lines, '刷新', function () {
        void refreshAll();
      });
      return;
    }
    notice('error', lines);
  }

  function confirmAction(text) {
    return window.confirm(text);
  }

  function keyStateText(configured, source) {
    var where = source === 'dpapi' ? '本地加密存储（DPAPI）' : source === 'env' ? '环境变量' : '无';
    return (configured ? '已配置' : '未配置') + ' · 来源：' + where;
  }

  // ---------------------------------------------------------------------------
  // 服务状态区块
  // ---------------------------------------------------------------------------

  function appendKv(dl, label, value) {
    dl.append(el('dt', null, label));
    dl.append(el('dd', null, value === undefined || value === null || value === '' ? '-' : String(value)));
  }

  function codeNode(text) {
    return el('code', 'syn-code', text === undefined || text === null || text === '' ? '-' : String(text));
  }

  function appendKvCode(dl, label, value, options) {
    var dd = el('dd');
    dd.append(codeNode(value));
    if (options && options.copy && value) {
      var button = el('button', 'syn-btn syn-btn-ghost syn-btn-small', '复制');
      button.type = 'button';
      button.addEventListener('click', function () {
        copyText(String(value));
      });
      dd.append(' ', button);
    }
    dl.append(el('dt', null, label));
    dl.append(dd);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        notice('ok', ['已复制。']);
      }, function () {
        /* 剪贴板失败静默（不打扰用户） */
      });
    }
  }

  function renderIndexRows(tbodyId, bySource) {
    var tbody = byId(tbodyId);
    if (!tbody) return;
    clear(tbody);
    var rows = Array.isArray(bySource) ? bySource : [];
    if (rows.length === 0) {
      var empty = el('tr');
      var cell = el('td', null, '暂无索引数据');
      cell.colSpan = 5;
      empty.append(cell);
      tbody.append(empty);
      return;
    }
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i] || {};
      var tr = el('tr');
      tr.append(el('td', null, row.id));
      var configured = el('td', null, row.configured === false ? '待清理' : (row.enabled === false ? '已停用' : '已配置'));
      if (row.configured === false) configured.append(' ', el('span', 'syn-badge', '孤儿'));
      tr.append(configured);
      tr.append(el('td', null, row.indexed ? '已索引' : '未索引'));
      tr.append(el('td', null, String(row.documents === undefined ? 0 : row.documents)));
      tr.append(el('td', null, String(row.sections === undefined ? 0 : row.sections)));
      tbody.append(tr);
    }
  }

  function renderWarnings(listId, warnings) {
    var host = byId(listId);
    if (!host) return;
    clear(host);
    var items = Array.isArray(warnings) ? warnings : [];
    for (var i = 0; i < items.length; i += 1) {
      host.append(el('li', 'syn-warn', String(items[i])));
    }
    host.hidden = items.length === 0;
  }

  function renderStatus() {
    var view = state.overview;
    var dl = byId('status-kv');
    if (!dl) return;
    clear(dl);
    if (!view) {
      appendKv(dl, '状态', '未加载');
      return;
    }
    appendKv(dl, '版本', view.version);
    appendKv(dl, '运行时长', formatDuration(view.uptimeMs));
    if (view.server) appendKvCode(dl, '服务地址', view.server.url, { copy: true });
    appendKvCode(dl, '数据目录', view.dataDir, { copy: true });
    if (view.paths) {
      appendKvCode(dl, '配置', view.paths.config, { copy: true });
      appendKvCode(dl, '索引库', view.paths.index, { copy: true });
      appendKvCode(dl, 'DSH profile', view.paths.dshProfile, { copy: true });
      appendKvCode(dl, '日志目录', view.paths.logs, { copy: true });
    }
    var llm = view.llm || {};
    appendKv(
      dl,
      'LLM',
      String(llm.model || '-') + ' · effort=' + String(llm.reasoningEffort || 'auto')
        + ' · key=' + keyStateText(llm.keyConfigured === true, llm.keySource)
        + ' · /api/answer ' + (llm.answerAvailable ? '可用' : '不可用（需要 LLM key）')
    );
    var ov = view.openviking || {};
    appendKv(
      dl,
      'OpenViking',
      String(ov.mode || '-') + ' · ' + String(ov.baseUrl || '-') + ' · kbUri=' + String(ov.kbUri || '-')
        + ' · project=' + String(ov.project || '-')
        + ' · sources ' + String(ov.enabledCount === undefined ? 0 : ov.enabledCount)
        + '/' + String(ov.sourceCount === undefined ? 0 : ov.sourceCount)
        + (ov.defaultProject === undefined ? '' : ' · defaultProject=' + String(ov.defaultProject))
    );
    appendKv(
      dl,
      '索引',
      view.index && view.index.built
        ? String(view.index.documents) + ' docs / ' + String(view.index.sections) + ' sections'
        : '未构建（检索走实时 OpenViking）'
    );
    var stats = view.stats || {};
    var retrieval = stats.retrieval || {};
    var feedback = stats.feedback || {};
    appendKv(
      dl,
      '统计',
      '检索 ' + String(retrieval.count === undefined ? 0 : retrieval.count)
        + '（降级 ' + String(retrieval.degraded === undefined ? 0 : retrieval.degraded) + '）'
        + ' · p50 ' + formatMs(retrieval.p50) + ' · p95 ' + formatMs(retrieval.p95)
        + ' · 反馈 ' + String(feedback.count === undefined ? 0 : feedback.count)
        + '（negative ' + String(feedback.negative === undefined ? 0 : feedback.negative) + '）'
    );
    if (view.sessions) appendKv(dl, '会话页', '未实现：' + String(view.sessions.reason || ''));
    if (view.tray) appendKv(dl, '托盘', '不可探测：' + String(view.tray.reason || ''));

    var invalid = byId('status-invalid');
    var configOk = byId('status-config-ok');
    if (invalid && configOk) {
      clear(invalid);
      var fields = view.config && Array.isArray(view.config.invalid) ? view.config.invalid : [];
      for (var i = 0; i < fields.length; i += 1) {
        var field = fields[i] || {};
        invalid.append(el('li', 'syn-error', String(field.path || '<config>') + '：' + String(field.message || '')));
      }
      invalid.hidden = fields.length === 0;
      configOk.hidden = fields.length !== 0;
    }
    if (view.index) renderIndexRows('status-index-rows', view.index.bySource);
    if (view.openviking) renderWarnings('status-warnings', view.openviking.warnings);
    renderLogs(view);
  }

  /** 区块 4：日志/诊断 —— 路径 + 环形缓冲尾部 + 托盘文件 + 导出 + 备份（P4-D）。 */
  function renderLogs(view) {
    var dl = byId('logs-kv');
    if (!dl) return;
    clear(dl);
    if (!view || !view.paths) {
      appendKv(dl, '状态', '未加载');
      return;
    }
    appendKvCode(dl, '日志目录', view.paths.logs, { copy: true });
    appendKvCode(dl, '配置文件', view.paths.config, { copy: true });
    appendKvCode(dl, '索引库', view.paths.index, { copy: true });
    appendKvCode(dl, 'DSH profile', view.paths.dshProfile, { copy: true });
  }

  // ---------------------------------------------------------------------------
  // 日志面板（P4-D）：环形缓冲尾部 / 托盘文件 / 配置导出 / 备份
  // ---------------------------------------------------------------------------

  /** 日志区块与备份区块的**独立**错误状态（F1：一路成功不得清掉另一路的失败）。 */
  var logsError = '';
  var backupsError = '';

  /**
   * 合并一次「某一路只读请求」的结果到该路错误状态（纯函数，供 `node:vm` 单测）：
   * - `ok === null`：本次没刷新这一路 → 保持原值（关键：另一路的成功不得把它清空）；
   * - `ok === true`：只清**自己**；
   * - `ok === false`：写入自己的错误，不触碰另一路。
   */
  function mergeBlockError(previous, ok, message) {
    if (ok === null) return typeof previous === 'string' ? previous : '';
    return ok === true ? '' : String(message);
  }

  /** 空态只在「本次成功且确实 0 条」时显示（失败时绝不能出现「暂无…」，F1）。 */
  function shouldShowEmpty(ok, count) {
    return ok === true && count === 0;
  }

  /** 字节数可读化（F2）：非法/负数 → `—`；`0` → `0 B`；KB/MB 保留 1 位（向下取整，1MiB-1 = 1023.9 KB）。 */
  function formatBytes(value) {
    if (typeof value !== 'number' || !isFinite(value) || value < 0) return '—';
    var size = value;
    if (size === 0) return '0 B';
    if (size < 1024) return String(size) + ' B';
    if (size < 1024 * 1024) return (Math.floor((size / 1024) * 10) / 10).toFixed(1) + ' KB';
    return (Math.floor((size / (1024 * 1024)) * 10) / 10).toFixed(1) + ' MB';
  }

  /** 往指定错误容器写文案（`''` = 清空并隐藏）。日志/备份各用各的容器。 */
  function setBlockError(id, message) {
    var host = byId(id);
    if (!host) return;
    if (message === '') {
      host.textContent = '';
      host.hidden = true;
      return;
    }
    host.textContent = String(message);
    host.hidden = false;
  }

  /** 环形缓冲视图：逐条 textContent（`at` / `level` 通道 / `message`），外加空态/截断/告警。 */
  function renderLogPanel(view) {
    var lines = byId('logs-lines');
    var meta = byId('logs-meta');
    var empty = byId('logs-empty');
    if (lines) clear(lines);
    var current = view || state.logs;
    if (!current) {
      if (meta) meta.textContent = '未加载。';
      if (empty) empty.hidden = true;
      // F1：失败/未加载时必须清旧告警，不能与错误提示并存。
      renderWarnings('logs-warnings', []);
      return;
    }
    var items = Array.isArray(current.lines) ? current.lines : [];
    if (lines) {
      for (var i = 0; i < items.length; i += 1) {
        var entry = items[i] || {};
        var li = el('li', 'syn-log-line');
        li.append(el('span', 'syn-log-time', formatLocalTime(entry.at)));
        li.append(el('span', 'syn-log-level syn-log-level-' + String(entry.level === 'error' ? 'error' : 'info'), String(entry.level)));
        li.append(el('span', 'syn-log-text', String(entry.message)));
        lines.append(li);
      }
    }
    if (empty) empty.hidden = items.length > 0;
    if (meta) {
      var parts = ['共 ' + String(current.total === undefined ? 0 : current.total) + ' 条'];
      if (current.dropped > 0) parts.push('已丢弃更早 ' + String(current.dropped) + ' 条');
      if (current.truncated) parts.push('已截断（只显示最近 ' + String(current.limit) + ' 条）');
      parts.push('日志目录：' + (Array.isArray(current.files) && current.files.length > 0 ? '已探测' : '未知'));
      meta.textContent = parts.join(' · ');
    }
    renderWarnings('logs-warnings', current.warnings);
  }

  /** 托盘文件表：不存在的文件禁用「查看尾部」按钮。 */
  function renderLogFileRows(view) {
    var tbody = byId('logs-file-rows');
    if (!tbody) return;
    clear(tbody);
    var current = view || state.logs;
    var files = current && Array.isArray(current.files) ? current.files : [];
    if (files.length === 0) {
      var emptyRow = el('tr');
      var emptyCell = el('td', null, '未加载或未探测到日志目录');
      emptyCell.colSpan = 4;
      emptyRow.append(emptyCell);
      tbody.append(emptyRow);
      return;
    }
    for (var i = 0; i < files.length; i += 1) {
      var file = files[i] || {};
      var tr = el('tr');
      tr.append(el('td', null, String(file.name)));
      tr.append(el('td', null, file.exists ? '存在' : '不存在'));
      tr.append(el('td', null, file.exists ? formatBytes(file.sizeBytes) : '-'));
      var action = el('td');
      var button = el('button', 'syn-btn syn-btn-ghost syn-btn-small', '查看尾部');
      button.type = 'button';
      button.disabled = !file.exists;
      button.addEventListener('click', function (name) {
        return function () {
          void onFileTail(name);
        };
      }(String(file.name)));
      action.append(button);
      tr.append(action);
      tbody.append(tr);
    }
  }

  /** 文件尾部视图：逐行 textContent（后端已清洗/截断）；`null` = 清空并**隐藏**（不与错误态并存）。 */
  function renderLogTail(view) {
    var host = byId('logs-file-tail');
    if (!host) return;
    clear(host);
    if (!view) {
      // F5：列表读取失败/未加载时，陈旧尾部不能与错误提示并存。
      host.hidden = true;
      return;
    }
    host.hidden = false;
    var lines = Array.isArray(view.lines) ? view.lines : [];
    for (var i = 0; i < lines.length; i += 1) host.append(el('li', 'syn-log-line', String(lines[i])));
    if (lines.length === 0) {
      host.append(el('li', 'syn-hint', view.exists === false ? '文件不存在。' : '（没有可显示的尾部行）'));
    }
    if (view.truncated) host.append(el('li', 'syn-hint', '仅显示最后 64KB / 最多 200 行。'));
    if (Array.isArray(view.warnings)) {
      for (var j = 0; j < view.warnings.length; j += 1) {
        host.append(el('li', 'syn-warn', String(view.warnings[j])));
      }
    }
  }

  /**
   * 备份表：时间本地化 + 可读大小 + `<a download>` 直连（不 fetch、不拼 HTML）。
   * `list === null` 表示**本次读取失败**：清空旧行且**不显示空态**（F1：空态只属于「成功且 0 条」）。
   */
  function renderBackupRows(list) {
    var tbody = byId('logs-backup-rows');
    var empty = byId('logs-backups-empty');
    if (!tbody) return;
    clear(tbody);
    if (list === null) {
      if (empty) empty.hidden = true;
      return;
    }
    var current = list === undefined ? state.backups : list;
    var items = Array.isArray(current) ? current : [];
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i] || {};
      var name = String(item.name);
      var tr = el('tr');
      tr.append(el('td', null, name));
      tr.append(el('td', null, formatLocalTime(item.createdAt)));
      tr.append(el('td', null, formatBytes(item.size)));
      var action = el('td');
      var link = el('a', 'syn-btn syn-btn-ghost syn-btn-small', '下载');
      link.setAttribute('href', '/api/settings/backups/download?name=' + encodeURIComponent(name));
      link.setAttribute('download', name);
      action.append(link);
      tr.append(action);
      tbody.append(tr);
    }
    if (empty) empty.hidden = !shouldShowEmpty(true, items.length);
  }

  /** 两个只读字节：失败只落**自己的**区块错误，不污染全局提示、也不覆盖另一路。 */
  async function reloadLogs() {
    try {
      state.logs = await api('GET', '/api/logs?limit=200');
      logsError = mergeBlockError(logsError, true, '');
      setBlockError('logs-error', logsError);
      renderLogPanel(state.logs);
      renderLogFileRows(state.logs);
      return true;
    } catch (err) {
      // 失败：清掉旧行/告警/元信息/已查看的文件尾部（不拿旧数据冒充当前），错误只写自己的容器。
      logsError = mergeBlockError(logsError, false, '日志读取失败：' + describeError(err));
      state.logs = null;
      renderLogPanel(null);
      renderLogFileRows(null);
      // F5：列表都读不到时，之前点开的托盘文件尾部同样是陈旧数据，一并清空并隐藏。
      state.logTail = null;
      renderLogTail(null);
      setBlockError('logs-error', logsError);
      return false;
    }
  }

  async function reloadBackups() {
    try {
      state.backups = await api('GET', '/api/settings/backups');
      backupsError = mergeBlockError(backupsError, true, '');
      setBlockError('logs-backups-error', backupsError);
      renderBackupRows(state.backups);
      return true;
    } catch (err) {
      backupsError = mergeBlockError(backupsError, false, '备份列表读取失败：' + describeError(err));
      state.backups = [];
      renderBackupRows(null);
      setBlockError('logs-backups-error', backupsError);
      return false;
    }
  }

  /** 刷新按钮：两个请求并发（`request` 只包一次，`syncBusy` 才正确）；两路结果各自独立落状态。 */
  async function onLogsRefresh() {
    await request(async function () {
      await Promise.all([reloadLogs(), reloadBackups()]);
    });
  }

  /** 读某个托盘文件的尾部（`name` 走 encodeURIComponent，白名单由后端保证）。 */
  async function onFileTail(name) {
    await request(async function () {
      try {
        var view = await api('GET', '/api/logs?source=file&name=' + encodeURIComponent(name) + '&limit=200');
        state.logTail = view;
        renderLogTail(view);
        logsError = mergeBlockError(logsError, true, '');
        setBlockError('logs-error', logsError);
      } catch (err) {
        logsError = mergeBlockError(logsError, false, '日志文件读取失败：' + describeError(err));
        state.logTail = null;
        renderLogTail(null);
        setBlockError('logs-error', logsError);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // LLM 区块
  // ---------------------------------------------------------------------------

  function effortOptions(view) {
    var efforts = ['auto'];
    var available = Array.isArray(view.availableReasoningEfforts) ? view.availableReasoningEfforts : [];
    for (var i = 0; i < available.length; i += 1) {
      if (efforts.indexOf(available[i]) < 0) efforts.push(available[i]);
    }
    if (view.reasoningEffort && efforts.indexOf(view.reasoningEffort) < 0) efforts.push(view.reasoningEffort);
    return efforts;
  }

  function renderLlm() {
    var view = state.llm;
    if (!view) return;
    setValue('llm-base-url', view.baseUrl);
    setValue('llm-model', view.model);
    var select = byId('llm-effort');
    if (select) {
      clear(select);
      var efforts = effortOptions(view);
      for (var i = 0; i < efforts.length; i += 1) select.append(el('option', null, efforts[i]));
      select.value = view.reasoningEffort || 'auto';
    }
    var note = byId('llm-effort-note');
    if (note) note.hidden = view.availableReasoningEffortsSource !== 'fallback';
    setValue('llm-api-key-env', view.apiKeyEnv);
    setValue('llm-api-key', '');
    var keyState = byId('llm-key-state');
    if (keyState) keyState.textContent = '密钥：' + keyStateText(view.keyConfigured === true, view.keySource);
    var answer = view.answer || {};
    setValue('llm-answer-mode', answer.mode);
    setValue('llm-answer-topk', answer.candidateTopK);
    setValue('llm-answer-timeout', answer.timeoutMs);
    setValue('llm-answer-citation', answer.citationCheck);
    renderLlmTest(view);
  }

  function renderLlmTest(view) {
    var lastTest = byId('llm-last-test');
    if (lastTest) {
      if (view.lastTest) {
        var suffix = view.lastTest.detail ? '（' + String(view.lastTest.detail) + '）' : '';
        lastTest.textContent = '最近测试：' + (view.lastTest.ok ? '成功' : '失败')
          + ' · ' + String(view.lastTest.at || '') + suffix;
        lastTest.hidden = false;
      } else {
        lastTest.textContent = '';
        lastTest.hidden = true;
      }
    }
  }

  function llmFormValue(id) {
    var node = byId(id);
    return node && typeof node.value === 'string' ? node.value.trim() : '';
  }

  function llmTestBody() {
    var body = {
      baseUrl: llmFormValue('llm-base-url'),
      model: llmFormValue('llm-model'),
      apiKeyEnv: llmFormValue('llm-api-key-env'),
      reasoningEffort: llmFormValue('llm-effort')
    };
    var secret = byId('llm-api-key') ? byId('llm-api-key').value : '';
    if (secret !== '') body[KEY_FIELD] = secret;
    return body;
  }

  function llmSaveBody() {
    var secret = byId('llm-api-key') ? byId('llm-api-key').value : '';
    var body = {
      baseUrl: llmFormValue('llm-base-url'),
      api: 'chat-completions',
      model: llmFormValue('llm-model'),
      reasoningEffort: llmFormValue('llm-effort'),
      apiKeyEnv: llmFormValue('llm-api-key-env'),
      answer: {
        mode: llmFormValue('llm-answer-mode'),
        citationCheck: llmFormValue('llm-answer-citation')
      },
      expectedDigest: state.configDigest
    };
    // 数字项留空 = 不修改（不要用 Number('') 的 0 去触发服务端校验错误）。
    var topK = llmFormValue('llm-answer-topk');
    if (topK !== '') body.answer.candidateTopK = Number(topK);
    var timeout = llmFormValue('llm-answer-timeout');
    if (timeout !== '') body.answer.timeoutMs = Number(timeout);
    if (secret !== '') body[KEY_FIELD] = secret;
    return body;
  }

  function clearKeyInput() {
    var input = byId('llm-api-key');
    if (input) input.value = '';
  }

  async function onLlmTest() {
    clearFieldErrors();
    await request(async function () {
      try {
        var result = await api('POST', '/api/settings/llm/test', llmTestBody());
        var detail = result && result.detail ? '（' + String(result.detail) + '）' : '';
        notice(result && result.ok ? 'ok' : 'warn', [
          '测试连接' + (result && result.ok ? '成功' : '失败')
            + ' · ' + String(result && result.latencyMs !== undefined ? result.latencyMs : '-') + ' ms' + detail
        ]);
        renderLlmTest({ lastTest: Object.assign({ at: new Date().toLocaleString() }, result) });
      } catch (err) {
        // F8：请求结束（含失败）先清空密钥输入，避免明文留在 DOM 里。
        renderLlmTest({ lastTest: { ok: false, at: new Date().toLocaleString() } });
        showRequestError(err);
      } finally {
        clearKeyInput();
        var last = byId('llm-last-test');
        if (last) last.textContent += ' · 已清空密钥输入，保存新密钥前请重新填写。';
      }
    });
  }

  async function syncConfigSave(result) {
    if (!result) return;
    if (typeof result.digest === 'string') state.configDigest = result.digest;
    // 只在 config.json 产生备份时刷新列表，保留其他表单的草稿。
    if (result.backupPath) await reloadBackups();
  }

  async function onLlmSave(event) {
    if (event) event.preventDefault();
    clearFieldErrors();
    if (!confirmAction('保存并立即应用 LLM 设置？')) return;
    await request(async function () {
      try {
        var result = await api('PUT', '/api/settings/llm', llmSaveBody());
        clearKeyInput();
        await syncConfigSave(result);
        var changed = result && Array.isArray(result.changed) ? result.changed : [];
        notice('ok', [
          result && result.noop ? '设置未变化（noop）。' : 'LLM 设置已保存并热应用。',
          changed.length > 0 ? '变更项：' + changed.join(', ') : '无配置项变更。'
        ]);
        await reloadLlmAndOverview();
      } catch (err) {
        clearKeyInput();
        showRequestError(err);
      }
    });
  }

  async function onLlmClear() {
    clearFieldErrors();
    var view = state.llm;
    if (!view) return;
    if (!confirmAction('清除本地保存的 API Key？之后只有环境变量方式可用。')) return;
    await request(async function () {
      try {
        var body = {
          baseUrl: view.baseUrl,
          api: 'chat-completions',
          model: view.model,
          reasoningEffort: view.reasoningEffort,
          apiKeyEnv: view.apiKeyEnv,
          clearKey: true,
          expectedDigest: state.configDigest
        };
        var result = await api('PUT', '/api/settings/llm', body);
        clearKeyInput();
        await syncConfigSave(result);
        notice('ok', ['API Key 已清除（密钥来源：' + String(result && result.keySource ? result.keySource : '-') + '）。']);
        await reloadLlmAndOverview();
      } catch (err) {
        showRequestError(err);
      }
    });
  }

  async function reloadLlmAndOverview() {
    try {
      state.llm = await api('GET', '/api/settings/llm');
      renderLlm();
    } catch (err) {
      showRequestError(err);
    }
    try {
      state.overview = await api('GET', '/api/settings/overview');
      renderStatus();
    } catch (err) {
      showRequestError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // OpenViking 源区块
  // ---------------------------------------------------------------------------

  function blankSource() {
    return { id: '', baseUrl: '', kbUri: '', project: '', scope: 'project', enabled: true };
  }

  function toggleSourcesMode() {
    var single = byId('sources-single');
    var multi = byId('sources-multi');
    if (single) single.hidden = state.mode !== 'single';
    if (multi) multi.hidden = state.mode !== 'multi';
    var singleRadio = byId('sources-mode-single');
    var multiRadio = byId('sources-mode-multi');
    if (singleRadio) singleRadio.checked = state.mode === 'single';
    if (multiRadio) multiRadio.checked = state.mode === 'multi';
  }

  function rowField(row, key, type) {
    var input = el('input');
    input.type = type || 'text';
    input.value = row[key] === undefined || row[key] === null ? '' : String(row[key]);
    input.addEventListener('input', function () {
      row[key] = input.value;
    });
    return input;
  }

  function renderRows() {
    var tbody = byId('sources-rows');
    if (tbody) {
      clear(tbody);
      for (var i = 0; i < state.rows.length; i += 1) {
        tbody.append(sourceRow(state.rows[i], i));
      }
    }
    renderDefaultProject();
  }

  function sourceRow(row, index) {
    var tr = el('tr');
    tr.append(cellInput(row, index, 'id'));
    tr.append(cellInput(row, index, 'baseUrl'));
    tr.append(cellInput(row, index, 'kbUri'));
    tr.append(cellInput(row, index, 'project'));

    var scopeCell = el('td');
    var scope = el('select');
    scope.append(el('option', null, 'project'));
    scope.append(el('option', null, 'global'));
    scope.value = row.scope === 'global' ? 'global' : 'project';
    scope.addEventListener('change', function () {
      row.scope = scope.value;
      renderDefaultProject();
    });
    scopeCell.append(scope);
    tr.append(scopeCell);

    var enabledCell = el('td');
    var enabled = el('input');
    enabled.type = 'checkbox';
    enabled.checked = row.enabled !== false;
    enabled.addEventListener('change', function () {
      row.enabled = enabled.checked;
      renderDefaultProject();
    });
    enabledCell.append(enabled);
    tr.append(enabledCell);

    var actions = el('td');
    var test = el('button', 'syn-btn syn-btn-ghost syn-btn-small', '测试');
    test.type = 'button';
    test.addEventListener('click', function () {
      void testRow(row);
    });
    var rebuild = el('button', 'syn-btn syn-btn-ghost syn-btn-small', '重建此源');
    rebuild.type = 'button';
    rebuild.addEventListener('click', function () {
      void onRebuildRow(row);
    });
    var remove = el('button', 'syn-btn syn-btn-danger syn-btn-small', '删除');
    remove.type = 'button';
    remove.addEventListener('click', function () {
      if (!confirmAction('删除源 ' + (row.id || '(未命名)') + '？保存后才会生效；索引中的旧数据在重建时清理。')) return;
      state.rows.splice(index, 1);
      if (state.rows.length === 0) state.rows.push(blankSource());
      renderRows();
    });
    actions.append(test, ' ', rebuild, ' ', remove);
    tr.append(actions);
    return tr;
  }

  function cellInput(row, index, key) {
    var td = el('td');
    var input = rowField(row, key, 'text');
    input.setAttribute('data-field', 'sources[' + index + '].' + key);
    td.append(input);
    return td;
  }

  function projectChoices() {
    var choices = [];
    for (var i = 0; i < state.rows.length; i += 1) {
      var row = state.rows[i];
      if (row.enabled === false || row.scope === 'global') continue;
      var project = (row.project || '').trim();
      if (project !== '' && choices.indexOf(project) < 0) choices.push(project);
    }
    return choices;
  }

  function renderDefaultProject() {
    var select = byId('sources-default-project');
    if (!select) return;
    var previous = select.value;
    clear(select);
    select.append(el('option', null, ''));
    var choices = projectChoices();
    for (var i = 0; i < choices.length; i += 1) select.append(el('option', null, choices[i]));
    var want = previous !== '' ? previous : state.defaultProject;
    if (want && choices.indexOf(want) >= 0) select.value = want;
    else select.value = '';
    state.defaultProject = select.value;
  }

  function renderSources() {
    var view = state.sources;
    if (!view) return;
    state.mode = view.mode === 'multi' ? 'multi' : 'single';
    toggleSourcesMode();
    setValue('source-base-url', view.openviking && view.openviking.baseUrl);
    setValue('source-kb-uri', view.openviking && view.openviking.kbUri);
    setValue('source-project', view.openviking && view.openviking.project);
    state.rows = Array.isArray(view.sources)
      ? view.sources.map(function (source) {
        return {
          id: source.id,
          baseUrl: source.baseUrl,
          kbUri: source.kbUri,
          project: source.project,
          scope: source.scope === 'global' ? 'global' : 'project',
          enabled: source.enabled !== false
        };
      })
      : [];
    if (state.rows.length === 0) state.rows.push(blankSource());
    state.defaultProject = typeof view.defaultProject === 'string' ? view.defaultProject : '';
    renderRows();
    renderIndexRows('sources-index-rows', view.index ? view.index.bySource : []);
    renderWarnings('sources-warnings', view.warnings);

    var masked = isMasked(view.openviking && view.openviking.baseUrl)
      || state.rows.some(function (row) { return isMasked(row.baseUrl); });
    if (masked) {
      notice('warn', ['当前配置含脱敏值（***）：请重新填写 baseUrl 后再保存，原样回传会被拒绝。']);
    }
    renderWorkspaces();
  }

  function isMasked(value) {
    return typeof value === 'string' && value.indexOf('***') >= 0;
  }

  function sourcesSaveBody() {
    if (state.mode === 'multi') {
      return {
        mode: 'multi',
        sources: state.rows.map(function (row) {
          return {
            id: row.id.trim(),
            baseUrl: row.baseUrl.trim(),
            kbUri: row.kbUri.trim(),
            project: row.project.trim(),
            scope: row.scope,
            enabled: row.enabled !== false
          };
        }),
        defaultProject: state.defaultProject === '' ? null : state.defaultProject,
        expectedDigest: state.configDigest
      };
    }
    return {
      mode: 'single',
      openviking: {
        baseUrl: llmFormValue('source-base-url'),
        kbUri: llmFormValue('source-kb-uri'),
        project: llmFormValue('source-project')
      },
      expectedDigest: state.configDigest
    };
  }

  async function onSourcesSave() {
    clearFieldErrors();
    if (!confirmAction('保存并热应用 OpenViking 源配置？')) return;
    await request(async function () {
      try {
        var result = await api('PUT', '/api/settings/sources', sourcesSaveBody());
        await syncConfigSave(result);
        if (result && result.view) state.sources = result.view;
        renderSources();
        state.overview = await api('GET', '/api/settings/overview');
        renderStatus();
        var lines = [result && result.noop ? '源配置未变化（noop）。' : '源配置已保存并热应用。'];
        if (result && result.requiresIndexRebuild) {
          lines.push('生效形态已改变：建议点击“重建索引”让检索与新配置一致。');
        }
        notice('ok', lines);
      } catch (err) {
        showRequestError(err);
      }
    });
  }

  async function testRow(row) {
    clearFieldErrors();
    if (!row.baseUrl || !row.kbUri) {
      notice('warn', ['请先填写该源的 baseUrl 与 kbUri。']);
      return;
    }
    await request(async function () {
      try {
        var result = await api('POST', '/api/settings/sources/test', {
          source: { baseUrl: row.baseUrl.trim(), kbUri: row.kbUri.trim() }
        });
        showProbeResult(result, (row.id || row.baseUrl) + '：');
      } catch (err) {
        showRequestError(err);
      }
    });
  }

  function showProbeResult(result, prefix) {
    var ok = result && result.ok === true;
    var text = String(prefix || '') + (ok ? '连通' : '不可用')
      + ' · ' + String(result && result.latencyMs !== undefined ? result.latencyMs : '-') + ' ms'
      + (result && result.baseUrl ? ' · ' + String(result.baseUrl) : '')
      + (result && result.error ? ' · ' + String(result.error) : '');
    var inline = byId('status-probe-result');
    if (inline) inline.textContent = text;
    notice(ok ? 'ok' : 'warn', [text]);
  }

  async function onSourcesTest() {
    clearFieldErrors();
    if (state.mode === 'multi') {
      var row = state.rows.filter(function (item) { return item.enabled !== false; })[0] || state.rows[0];
      if (!row) {
        notice('warn', ['没有可测试的源。']);
        return;
      }
      await testRow(row);
      return;
    }
    var baseUrl = llmFormValue('source-base-url');
    var kbUri = llmFormValue('source-kb-uri');
    if (!baseUrl || !kbUri) {
      notice('warn', ['请先填写单源 baseUrl 与 kbUri。']);
      return;
    }
    await request(async function () {
      try {
        var result = await api('POST', '/api/settings/sources/test', { source: { baseUrl: baseUrl, kbUri: kbUri } });
        showProbeResult(result, '单源：');
      } catch (err) {
        showRequestError(err);
      }
    });
  }

  async function onStatusProbe() {
    var overview = state.overview;
    var enabled = state.sources && Array.isArray(state.sources.sources)
      ? state.sources.sources.filter(function (source) { return source.enabled !== false; })
      : [];
    var body;
    if (enabled.length > 0) {
      body = { sourceId: enabled[0].id };
    } else if (overview && overview.openviking) {
      body = { source: { baseUrl: overview.openviking.baseUrl, kbUri: overview.openviking.kbUri } };
    } else {
      notice('warn', ['尚未加载配置，请先刷新。']);
      return;
    }
    await request(async function () {
      try {
        showProbeResult(await api('POST', '/api/settings/sources/test', body), '');
      } catch (err) {
        showRequestError(err);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 重建进度 / 历史区块（P3 S5）：1s 轮询 + 只读历史
  // ---------------------------------------------------------------------------

  var rebuildPollTimer = null;
  var rebuildPollAttempts = 0;
  var rebuildPollInFlight = false;
  /**
   * 轮询代次：`stopRebuildPolling()` 每调用一次就 +1。在飞 tick 回来时若代次已变，绝不再自调度
   * ——否则「停止」与「在飞 tick 的续排」会互相打架（F3 的竞态）。
   */
  var rebuildPollGeneration = 0;
  /**
   * `POST /api/index/rebuild` 是否仍在飞（F1）。在飞期间读到的 `succeeded/failed` 只可能是**上一次**
   * 运行的终态，不得据此停止轮询，否则点击后首个 tick 就会把本次重建的进度关掉。
   */
  var rebuildRequestActive = false;

  function isTerminalRebuild(state) {
    return state === 'succeeded' || state === 'failed';
  }

  /**
   * 终态是否应立即停止轮询（F1）：POST 在飞时（`requestActive === true`）读到终态也不停，
   * 继续轮询以捕获随后的 `running`；POST 返回后同一状态才视为本次结束。
   */
  function shouldStopRebuildPolling(currentState, requestActive) {
    return requestActive !== true && isTerminalRebuild(currentState);
  }

  function stopRebuildPolling() {
    rebuildPollGeneration += 1;
    if (rebuildPollTimer !== null) {
      clearTimeout(rebuildPollTimer);
      rebuildPollTimer = null;
    }
  }

  /** running 时禁用「重建索引」按钮（plan §8.3-7）；`syncBusy()` 结束后会再应用一次（F2）。 */
  function applyRebuildButtonState() {
    var button = byId('sources-rebuild');
    if (!button) return;
    var running = !!(state.rebuild && state.rebuild.state === 'running');
    button.disabled = running;
  }

  function rebuildPhaseText(phase) {
    var labels = {
      idle: '空闲',
      starting: '启动中',
      building: '构建中',
      pruning: '清理未配置 source',
      finished: '已完成',
      failed: '失败'
    };
    return labels[phase] || String(phase === undefined || phase === null ? '未知' : phase);
  }

  function renderRebuild(status) {
    var kv = byId('rebuild-kv');
    if (kv) clear(kv);
    var text = byId('rebuild-status-text');
    var errorsHost = byId('rebuild-status-errors');
    if (!status) return;
    var totals = status.totals || {};
    if (kv) {
      appendKv(kv, '状态', String(status.state) + '（' + rebuildPhaseText(status.phase) + '）');
      appendKv(kv, '当前 source', status.currentSource === null || status.currentSource === undefined ? '-' : String(status.currentSource));
      appendKv(kv, '进度', status.progress === null || status.progress === undefined
        ? '-'
        : String(status.progress.done) + ' / ' + String(status.progress.total));
      appendKv(kv, '文档', 'total ' + String(totals.total === undefined ? 0 : totals.total)
        + ' / indexed ' + String(totals.indexed === undefined ? 0 : totals.indexed)
        + ' / skipped ' + String(totals.skipped === undefined ? 0 : totals.skipped)
        + ' / failed ' + String(totals.failed === undefined ? 0 : totals.failed));
      appendKv(kv, '耗时', status.elapsedMs === null || status.elapsedMs === undefined
        ? '-'
        : String(status.elapsedMs) + ' ms');
    }
    if (text) {
      if (status.state === 'running') {
        text.textContent = '重建进行中：' + rebuildPhaseText(status.phase)
          + (status.currentSource ? '（' + String(status.currentSource) + '）' : '') + '…';
      } else if (status.state === 'succeeded') {
        text.textContent = '上次重建成功 · ' + String(status.elapsedMs === undefined ? '-' : status.elapsedMs) + ' ms';
      } else if (status.state === 'failed') {
        text.textContent = '上次重建存在失败项（ok=' + String(status.ok === true ? 'true' : status.ok === false ? 'false' : 'null') + '）。';
      } else {
        text.textContent = '未在重建。';
      }
    }
    if (errorsHost) {
      clear(errorsHost);
      var errors = Array.isArray(status.errors) ? status.errors : [];
      for (var i = 0; i < errors.length; i += 1) errorsHost.append(el('li', 'syn-warn', String(errors[i])));
      errorsHost.hidden = errors.length === 0;
    }
    applyRebuildButtonState();
  }

  /** 完成时间本地化（`finishedAt` 是 ISO 串；解析失败就原样显示，不吞信息）。 */
  function formatLocalTime(value) {
    if (value === undefined || value === null || value === '') return '-';
    var at = new Date(String(value));
    if (isNaN(at.getTime())) return String(value);
    try {
      return at.toLocaleString();
    } catch (err) {
      return String(value);
    }
  }

  /** 历史行的「范围」列：`sourceId === null` = 全部启用源（`sourceCount` 个），否则单源。 */
  function rebuildRangeText(item) {
    if (item.sourceId === null || item.sourceId === undefined) {
      return '全部启用源（' + String(item.sourceCount === undefined ? 0 : item.sourceCount) + '）';
    }
    return '单源：' + String(item.sourceId);
  }

  /** 失败摘要：首条常显 + 其余条数（≤ `REBUILD_ERROR_DISPLAY_MAX`）用 `<details>` 折叠。 */
  function rebuildErrorsCell(errors) {
    var td = el('td');
    if (errors.length === 0) {
      td.textContent = '-';
      return td;
    }
    td.textContent = String(errors[0]);
    if (errors.length > 1) {
      var shown = Math.min(errors.length, REBUILD_ERROR_DISPLAY_MAX);
      var details = el('details');
      details.append(el('summary', 'syn-hint', '其余 ' + String(shown - 1) + ' 条'));
      var list = el('ul', 'syn-flash');
      for (var i = 1; i < shown; i += 1) list.append(el('li', 'syn-warn', String(errors[i])));
      details.append(list);
      td.append(' ', details);
    }
    return td;
  }

  function renderRebuildHistory(view) {
    var tbody = byId('rebuild-history-rows');
    var empty = byId('rebuild-history-empty');
    if (tbody) clear(tbody);
    if (!view) {
      // 读失败：清空旧行（不拿旧数据冒充当前），警告由调用方写进 `#rebuild-history-warnings`。
      if (empty) empty.hidden = true;
      renderWarnings('rebuild-history-warnings', []);
      return;
    }
    var items = Array.isArray(view.items) ? view.items : [];
    if (tbody) {
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i] || {};
        var totals = item.totals || {};
        var tr = el('tr');
        tr.append(el('td', null, formatLocalTime(item.finishedAt)));
        tr.append(el('td', null, String(item.elapsedMs === undefined ? 0 : item.elapsedMs) + ' ms'));
        tr.append(el('td', null, item.outcome === 'ok' ? '成功' : item.outcome === 'partial' ? '部分失败' : '失败'));
        tr.append(el('td', null, rebuildRangeText(item)));
        tr.append(el('td', null, String(totals.total === undefined ? 0 : totals.total)
          + ' / ' + String(totals.indexed === undefined ? 0 : totals.indexed)
          + ' / ' + String(totals.skipped === undefined ? 0 : totals.skipped)
          + ' / ' + String(totals.failed === undefined ? 0 : totals.failed)));
        tr.append(rebuildErrorsCell(Array.isArray(item.errors) ? item.errors : []));
        tbody.append(tr);
      }
    }
    if (empty) empty.hidden = items.length > 0;
    // F4：坏历史/跳过条目/上次写失败都以 warning 显示（design §4.6 的承诺）。
    renderWarnings('rebuild-history-warnings', view.warnings);
  }

  function setRebuildError(message) {
    var text = byId('rebuild-status-text');
    if (text) text.textContent = String(message);
  }

  async function refreshRebuildStatus() {
    try {
      var status = await api('GET', '/api/index/rebuild/status');
      state.rebuild = status;
      renderRebuild(status);
      return status;
    } catch (err) {
      setRebuildError('重建状态读取失败：' + describeError(err));
      return null;
    }
  }

  async function refreshRebuildHistory() {
    try {
      var view = await api('GET', '/api/index/rebuild/history?limit=' + String(REBUILD_HISTORY_LIMIT));
      renderRebuildHistory(view);
    } catch (err) {
      renderRebuildHistory(null);
      renderWarnings('rebuild-history-warnings', ['历史不可用：' + describeError(err)]);
      setRebuildError('重建历史读取失败：' + describeError(err));
    }
  }

  /** 一次轮询：返回 true = 继续；终态（且 POST 已返回）/读失败到上限/超上限 → false。 */
  async function pollRebuildOnce() {
    if (rebuildPollInFlight) return true;
    rebuildPollInFlight = true;
    try {
      rebuildPollAttempts += 1;
      var status = await refreshRebuildStatus();
      if (status !== null && shouldStopRebuildPolling(status.state, rebuildRequestActive)) {
        stopRebuildPolling();
        await refreshRebuildHistory();
        return false;
      }
      if (status === null) {
        // 读失败：本区块已给文案；连续失败到上限就停（不无限打扰）。
        if (rebuildPollAttempts >= REBUILD_POLL_MAX_ATTEMPTS) {
          stopRebuildPolling();
          return false;
        }
        return true;
      }
      if (rebuildPollAttempts >= REBUILD_POLL_MAX_ATTEMPTS) {
        stopRebuildPolling();
        return false;
      }
      return true;
    } finally {
      rebuildPollInFlight = false;
    }
  }

  /** 点击重建后开始轮询（1s）：首个 tick 立刻读一次，是否停由 `shouldStopRebuildPolling` 判。 */
  function startRebuildPolling() {
    stopRebuildPolling();
    rebuildPollAttempts = 0;
    var generation = rebuildPollGeneration;
    var tick = function () {
      rebuildPollTimer = null;
      void pollRebuildOnce().then(function (keepGoing) {
        if (keepGoing && rebuildPollTimer === null && generation === rebuildPollGeneration) {
          rebuildPollTimer = setTimeout(tick, REBUILD_STATUS_POLL_MS);
        }
      });
    };
    tick();
  }

  async function runRebuild(body, label) {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = null;
    if (controller) {
      timer = setTimeout(function () {
        controller.abort();
      }, REBUILD_TIMEOUT_MS);
    }
    var inline = byId('sources-result');
    if (inline) {
      inline.textContent = '重建中（' + label + '）…';
      inline.hidden = false;
    }
    // F1：先立「POST 在飞」标志，再立即开始 1s 轮询——否则首个 tick 会读到上一次的终态并停掉本轮进度。
    rebuildRequestActive = true;
    startRebuildPolling();
    try {
      await request(async function () {
        try {
          var result = await api('POST', '/api/index/rebuild', body, controller ? { signal: controller.signal } : {});
          var lines = [];
          lines.push(result && result.ok ? '索引重建完成（' + label + '）。' : '索引重建结束（' + label + '，存在失败项）。');
          var totals = result && result.totals ? result.totals : {};
          lines.push(
            'totals：total ' + String(totals.total === undefined ? 0 : totals.total)
              + ' / indexed ' + String(totals.indexed === undefined ? 0 : totals.indexed)
              + ' / skipped ' + String(totals.skipped === undefined ? 0 : totals.skipped)
              + ' / removed ' + String(totals.removed === undefined ? 0 : totals.removed)
              + ' / failed ' + String(totals.failed === undefined ? 0 : totals.failed)
              + ' · prune=' + String(result && result.prune ? result.prune : '-')
              + ' · ' + String(result && result.elapsedMs !== undefined ? result.elapsedMs : '-') + ' ms'
          );
          var sources = result && Array.isArray(result.sources) ? result.sources : [];
          for (var i = 0; i < sources.length; i += 1) {
            var source = sources[i] || {};
            lines.push(
              '· ' + String(source.id) + '：indexed ' + String(source.indexed === undefined ? 0 : source.indexed)
                + ' / removed ' + String(source.removed === undefined ? 0 : source.removed)
                + ' / failed ' + String(Array.isArray(source.failed) ? source.failed.length : 0)
                + ' / ' + String(source.documents === undefined ? 0 : source.documents) + ' docs'
                + ' / ' + String(source.sections === undefined ? 0 : source.sections) + ' sections'
                + (source.error ? ' · 错误：' + String(source.error) : '')
            );
          }
          var errors = result && Array.isArray(result.errors) ? result.errors : [];
          for (var j = 0; j < errors.length; j += 1) lines.push('错误：' + String(errors[j]));
          if (result && result.created && result.sectionsVisible === false) {
            lines.push('索引已写入：章节富化将在下次保存配置或重启后生效。');
          }
          if (inline) {
            inline.textContent = '重建结果（' + label + '）：ok=' + (result && result.ok ? 'true' : 'false')
              + ' · ' + String(result && result.elapsedMs !== undefined ? result.elapsedMs : '-') + ' ms'
              + ' · prune=' + String(result && result.prune ? result.prune : '-');
            inline.hidden = false;
          }
          notice(result && result.ok ? 'ok' : 'warn', lines);
          await reloadOverviewAndSources();
          // POST 已返回：补一次终态 + 历史（轮询若已停，这里保证区块不落后）。
          await refreshRebuildStatus();
          await refreshRebuildHistory();
        } catch (err) {
          // 超时/中止走专用提示（F1）：不能先写成「重建失败：请求失败：…」再被覆盖。
          if (err && err.name === 'AbortError') {
            if (inline) {
              inline.textContent = '重建超时（' + label + '）：服务端可能仍在执行。';
              inline.hidden = false;
            }
            notice('error', ['重建索引超时（180s）：服务端可能仍在执行，请稍后用索引状态确认。']);
            // 超时后服务端可能仍在跑：继续轮询直到终态（最长 240 次）。
            startRebuildPolling();
            return;
          }
          // F3：409 EBUSY = 已有重建在运行，是并发提示而不是本次失败 —— 不清轮询、继续等它结束。
          if (err && (err.code === 'EBUSY' || err.status === 409)) {
            if (inline) {
              inline.textContent = '重建进行中（' + label + '）：已有重建在运行，等待完成…';
              inline.hidden = false;
            }
            showRequestError(err);
            if (rebuildPollTimer === null && !rebuildPollInFlight) startRebuildPolling();
            return;
          }
          stopRebuildPolling();
          // 先把状态刷成服务端的真实终态（不是上一次的），再给失败文案。
          await refreshRebuildStatus();
          await refreshRebuildHistory();
          if (inline) {
            inline.textContent = '重建失败（' + label + '）：' + describeError(err);
            inline.hidden = false;
          }
          showRequestError(err);
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
      });
    } finally {
      // POST 已返回（成功/失败/中止）：此后读到的终态就是本次的终态，轮询可以正常收束。
      rebuildRequestActive = false;
    }
  }

  async function onRebuild() {
    clearFieldErrors();
    if (!confirmAction('重建全部启用源的索引？首次可能需要 1–2 分钟，期间页面等待上限 180s。')) return;
    await runRebuild({}, '全部源');
  }

  /** 行内「仅重建此源」：不 prune 其它源（`{sourceId}`）。 */
  async function onRebuildRow(row) {
    clearFieldErrors();
    var id = (row.id || '').trim();
    if (id === '') {
      notice('warn', ['该行还没有 id：请先填写 id 并保存，再按源重建。']);
      return;
    }
    if (!confirmAction('只重建源 ' + id + '？不会清理其它源的数据。')) return;
    await runRebuild({ sourceId: id }, '源 ' + id);
  }

  async function reloadOverviewAndSources() {
    try {
      state.overview = await api('GET', '/api/settings/overview');
      renderStatus();
    } catch (err) {
      showRequestError(err);
    }
    try {
      state.sources = await api('GET', '/api/settings/sources');
      renderSources();
    } catch (err) {
      showRequestError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // 工作区 → 知识库组映射区块（T2）：表格列路径/组；组下拉来自 sources 视图；
  // 写接口 PUT {workspaces, expectedDigest}（api() 自动带 CSRF 头）；DOM 只用安全 API。
  // ---------------------------------------------------------------------------

  function workspaceError(text) {
    setBlockError('workspaces-error', text === undefined || text === null ? '' : String(text));
  }

  function workspaceSourceIds() {
    var list = state.sources && Array.isArray(state.sources.sources) ? state.sources.sources : [];
    var ids = [];
    for (var i = 0; i < list.length; i += 1) {
      var id = list[i] && typeof list[i].id === 'string' ? list[i].id : '';
      if (id !== '' && ids.indexOf(id) < 0) ids.push(id);
    }
    return ids;
  }

  function workspaceRowsFromView(view) {
    if (!view || !Array.isArray(view.workspaces)) return [];
    return view.workspaces.map(function (item) {
      return { path: item && item.path ? String(item.path) : '', group: item && item.group ? String(item.group) : '' };
    });
  }

  function blankWorkspace() {
    var ids = workspaceSourceIds();
    return { path: '', group: ids.length > 0 ? ids[0] : '' };
  }

  function workspaceRow(row, index, sourceIds) {
    // data-field: workspaces[i].path / workspaces[i].group（服务端 400 fields[].path 定位用）
    var tr = el('tr');

    var pathCell = el('td');
    var path = el('input');
    path.className = 'syn-workspace-path';
    path.type = 'text';
    path.value = row.path === undefined || row.path === null ? '' : String(row.path);
    path.placeholder = '例如 D:\\GitHub\\my-project';
    path.setAttribute('data-field', 'workspaces[' + index + '].path');
    path.addEventListener('input', function () {
      row.path = path.value;
      workspaceError('');
    });
    pathCell.append(path);
    tr.append(pathCell);

    var groupCell = el('td');
    var select = el('select');
    select.setAttribute('data-field', 'workspaces[' + index + '].group');
    var placeholder = el('option', null, '请选择组');
    placeholder.value = '';
    select.append(placeholder);
    var choices = sourceIds.slice();
    var current = row.group === undefined || row.group === null ? '' : String(row.group);
    if (current !== '' && choices.indexOf(current) < 0) {
      var missing = el('option', null, current + '（源不存在）');
      missing.value = current;
      select.append(missing);
    }
    for (var i = 0; i < choices.length; i += 1) {
      var option = el('option', null, choices[i]);
      option.value = choices[i];
      select.append(option);
    }
    select.value = current;
    select.addEventListener('change', function () {
      row.group = select.value;
      workspaceError('');
    });
    groupCell.append(select);
    tr.append(groupCell);

    var actions = el('td');
    var remove = el('button', 'syn-btn syn-btn-danger syn-btn-small', '删除');
    remove.type = 'button';
    remove.setAttribute('data-action', 'workspaces-remove');
    remove.addEventListener('click', function () {
      state.workspaceRows.splice(index, 1);
      workspaceError('');
      renderWorkspaces();
    });
    actions.append(remove);
    tr.append(actions);
    return tr;
  }

  function renderWorkspaceRows() {
    var tbody = byId('workspaces-rows');
    if (tbody) {
      clear(tbody);
      var sourceIds = workspaceSourceIds();
      if (state.workspaceRows.length === 0) {
        var emptyRow = el('tr');
        var cell = el('td', null, '暂无工作区映射：点击“新增工作区”添加。');
        cell.colSpan = 3;
        emptyRow.append(cell);
        tbody.append(emptyRow);
      } else {
        for (var i = 0; i < state.workspaceRows.length; i += 1) {
          tbody.append(workspaceRow(state.workspaceRows[i], i, sourceIds));
        }
      }
    }
  }

  function renderWorkspaces() {
    workspaceError('');
    renderWorkspaceRows();
    var save = byId('workspaces-save');
    if (save) save.disabled = state.workspaces === null;
  }

  function onWorkspacesAdd() {
    clearFieldErrors();
    workspaceError('');
    state.workspaceRows.push(blankWorkspace());
    renderWorkspaces();
  }

  async function loadWorkspaces() {
    workspaceError('');
    await request(async function () {
      try {
        var sourcesTask = state.sources
          ? Promise.resolve(state.sources)
          : api('GET', '/api/settings/sources');
        var results = await Promise.all([api('GET', '/api/settings/workspaces'), sourcesTask]);
        state.workspaces = results[0];
        state.workspacesDigest = state.workspaces && typeof state.workspaces.digest === 'string'
          ? state.workspaces.digest
          : '';
        state.sources = results[1];
        if (!state.configDigest && state.sources) state.configDigest = state.sources.digest;
        state.workspaceRows = workspaceRowsFromView(state.workspaces);
        renderWorkspaces();
        workspaceError('');
      } catch (err) {
        workspaceError('工作区映射读取失败：' + describeError(err));
      }
    });
  }

  function workspacesSaveBody() {
    return {
      workspaces: state.workspaceRows.map(function (row) {
        return {
          path: String(row.path === undefined || row.path === null ? '' : row.path).trim(),
          group: String(row.group === undefined || row.group === null ? '' : row.group)
        };
      }),
      expectedDigest: state.workspacesDigest
    };
  }

  async function onWorkspacesSave() {
    clearNotices();
    clearFieldErrors();
    workspaceError('');
    var view = state.workspaces;
    if (!view) {
      workspaceError('工作区映射尚未加载：请先刷新。');
      return;
    }
    await request(async function () {
      try {
        var result = await api('PUT', '/api/settings/workspaces', workspacesSaveBody());
        clearFieldErrors();
        state.workspaces = result;
        state.workspacesDigest = result && typeof result.digest === 'string' ? result.digest : '';
        state.workspaceRows = workspaceRowsFromView(result);
        renderWorkspaces();
        notice('ok', ['工作区映射已保存。']);
      } catch (err) {
        workspaceError(describeError(err));
        showRequestError(err);
        if (err && err.status === 409) {
          workspaceError('工作区映射已被其它页面或进程修改，已刷新为最新内容，请核对后重试。');
          await loadWorkspaces();
          workspaceError('工作区映射已被其它页面或进程修改，已刷新为最新内容，请核对后重试。');
        }
      }
    });
  }

  async function onWorkspacesRefresh() {
    await loadWorkspaces();
  }

  // ---------------------------------------------------------------------------
  // 记忆查询开关区块（P2 S5）：只读文件层解析值；写入/恢复都先备份
  // ---------------------------------------------------------------------------

  /** 四键固定顺序（与 `src/settings/openviking-memory.ts` 的 QUERY_KNOBS 一致）。 */
  var MEMORY_KNOBS = ['mcpEnabled', 'autoRecall', 'noAutoInject', 'sessionHistoryPointer'];
  /** 只展示、永不写的采集键（顺序与 READONLY_KNOBS 一致）。 */
  var MEMORY_READONLY = ['enabled', 'autoCapture'];

  var MEMORY_KNOB_LABELS = {
    mcpEnabled: 'mcpEnabled（MCP 查询工具 + skills）',
    autoRecall: 'autoRecall（自动召回）',
    noAutoInject: 'noAutoInject（禁用 profile 注入）',
    sessionHistoryPointer: 'sessionHistoryPointer（会话历史指针）',
    enabled: 'enabled（采集开关）',
    autoCapture: 'autoCapture（自动采集）'
  };

  var MEMORY_SOURCE_LABELS = {
    'plugin.dsh': 'plugin.dsh（本文件，DSH 专用）',
    'plugin': 'plugin（共享层）',
    'default': '插件默认值'
  };

  var MEMORY_REASON_LABELS = {
    missing: '配置文件不存在：请先完成 OpenViking 连接配置（本页不会创建该文件）',
    unreadable: '配置文件不可读：请检查文件权限',
    'invalid-json': '配置文件不是合法 JSON：为避免覆盖，未做任何修改',
    'invalid-shape': '配置文件结构异常（plugin / plugin.dsh 不是对象）：未做任何修改'
  };

  function memoryError(text) {
    var node = byId('memory-error');
    if (!node) return;
    node.textContent = text === undefined || text === null ? '' : String(text);
    node.hidden = node.textContent === '';
  }

  function memoryRow(tbody, key, entry) {
    var value = entry || {};
    var tr = el('tr');
    tr.append(el('td', null, MEMORY_KNOB_LABELS[key] || key));
    tr.append(el('td', null, value.value === true ? '开' : value.value === false ? '关' : '未知'));
    tr.append(el('td', null, MEMORY_SOURCE_LABELS[value.source] || String(value.source === undefined ? '-' : value.source)));
    tbody.append(tr);
  }

  function memoryQueryText(queryAccess) {
    if (queryAccess === 'on') return '开（on）';
    if (queryAccess === 'off') return '关（off）';
    if (queryAccess === 'mixed') return '混合（mixed：四键不一致）';
    return '未知（不可用）';
  }

  function memoryPluginText(plugin) {
    var info = plugin || {};
    if (info.installed === true) {
      var profiles = Array.isArray(info.profiles) ? info.profiles.join(' / ') : '';
      var version = info.version ? ' · 版本 ' + String(info.version) : '';
      return '已安装（profile：' + (profiles === '' ? '-' : profiles) + version + '）';
    }
    return '未检测到（本开关在没有该插件的机器上不会生效）';
  }

  /**
   * 「只能从备份恢复」的不可用状态：文件**存在但不可解析**（坏 JSON / 形状非法）。
   * 这两种状态 apply 会 409（不覆盖用户数据），恢复是唯一补救路径；缺文件/不可读则仍全禁用（无备份可恢复）。
   */
  function memoryRestorable(view) {
    if (view === null || view === undefined) return false;
    if (view.available === true) return true;
    return view.reason === 'invalid-json' || view.reason === 'invalid-shape';
  }

  function syncMemoryControls(view) {
    var available = view !== null && view !== undefined && view.available === true;
    var restorable = memoryRestorable(view);
    // 应用与开关只在可读时启用；恢复在「可读」或「存在但不可解析」时启用。
    var applyIds = ['memory-apply', 'memory-query-on', 'memory-query-off'];
    for (var i = 0; i < applyIds.length; i += 1) {
      var node = byId(applyIds[i]);
      if (node) node.disabled = !available;
    }
    var restore = byId('memory-restore');
    if (restore) restore.disabled = !restorable;
  }

  function renderMemory() {
    var view = state.memory;
    var kv = byId('memory-kv');
    if (kv) clear(kv);
    var knobsBody = byId('memory-knobs');
    if (knobsBody) clear(knobsBody);
    var readonlyBody = byId('memory-readonly');
    if (readonlyBody) clear(readonlyBody);
    var select = byId('memory-backups');
    if (select) clear(select);

    if (!view) return;

    if (kv) {
      appendKv(kv, '插件', memoryPluginText(view.plugin));
      appendKvCode(kv, '配置文件', view.displayPath, { copy: true });
      appendKv(kv, '文件状态', view.available === true
        ? '可读（' + String(view.sizeBytes === undefined ? 0 : view.sizeBytes) + ' B）'
        : (MEMORY_REASON_LABELS[view.reason] || String(view.reason === null ? '不可用' : view.reason)));
      appendKv(kv, '当前查询开关', memoryQueryText(view.queryAccess));
    }

    var available = view.available === true;
    if (knobsBody) {
      var knobs = available && view.knobs ? view.knobs : {};
      for (var i = 0; i < MEMORY_KNOBS.length; i += 1) memoryRow(knobsBody, MEMORY_KNOBS[i], knobs[MEMORY_KNOBS[i]]);
    }
    if (readonlyBody) {
      var readonly = available && view.readOnly ? view.readOnly : {};
      for (var j = 0; j < MEMORY_READONLY.length; j += 1) {
        memoryRow(readonlyBody, MEMORY_READONLY[j], readonly[MEMORY_READONLY[j]]);
      }
    }

    var onRadio = byId('memory-query-on');
    var offRadio = byId('memory-query-off');
    if (onRadio) onRadio.checked = view.queryAccess === 'on';
    if (offRadio) offRadio.checked = view.queryAccess === 'off';

    if (select) {
      var backups = Array.isArray(view.backups) ? view.backups : [];
      if (backups.length === 0) {
        var empty = el('option', null, '（暂无备份）');
        empty.value = '';
        select.append(empty);
      }
      // 最新在前：备份列表在服务端按 mtime 升序，这里倒序展示。
      for (var k = backups.length - 1; k >= 0; k -= 1) {
        var backup = backups[k] || {};
        var option = el('option', null, String(backup.name) + ' · ' + String(backup.sizeBytes === undefined ? 0 : backup.sizeBytes) + ' B');
        option.value = String(backup.name);
        select.append(option);
      }
    }

    renderWarnings('memory-warnings', view.warnings);
    syncMemoryControls(view);
    if (available) {
      memoryError('');
    } else if (memoryRestorable(view)) {
      memoryError('配置文件不可解析：只能从备份恢复（应用与开关已禁用）。');
    }
  }

  function memoryFailureLines(err) {
    var lines = [err && err.message ? err.message : '请求失败'];
    if (err && Array.isArray(err.fields)) {
      for (var i = 0; i < err.fields.length; i += 1) {
        var field = err.fields[i] || {};
        var path = typeof field.path === 'string' && field.path !== '' ? field.path + '：' : '';
        lines.push('· ' + path + String(field.message === undefined ? '' : field.message));
      }
    }
    return lines;
  }

  async function onMemoryApply() {
    clearNotices();
    memoryError('');
    var view = state.memory;
    if (!view || view.available !== true) {
      memoryError('记忆查询设置当前不可用：请先完成 OpenViking 连接配置。');
      return;
    }
    var onRadio = byId('memory-query-on');
    var target = onRadio && onRadio.checked ? 'on' : 'off';
    var label = target === 'on' ? '开' : '关';
    if (!confirmAction('将把 OpenViking 记忆查询切换为「' + label + '」，并写入 ' + String(view.displayPath)
      + '（会先备份）。重启 DSH 后生效。继续？')) return;
    await request(async function () {
      try {
        var result = await api('POST', '/api/settings/openviking-memory', {
          queryAccess: target,
          expectedDigest: view.digest
        });
        if (result && result.view) state.memory = result.view;
        renderMemory();
        var lines = ['已写入记忆查询开关：' + label + '（4 个键）。'];
        if (result && result.backupPath) {
          var parts = String(result.backupPath).split(/[\\/]/);
          lines.push('备份：' + String(parts[parts.length - 1]));
        }
        if (result && result.noop === true) lines.push('（与当前值一致，未改写文件）');
        lines.push('重启 DSH 后生效（本工具不会自动重启）。');
        notice('ok', lines);
        var hint = byId('memory-restart-hint');
        if (hint) hint.hidden = false;
        await reloadOverviewAndSources();
      } catch (err) {
        var message = describeError(err);
        if (err && err.status === 409) {
          memoryError('未写入：配置文件已被其它程序修改（409）。请刷新后重试。');
          noticeAction('warn', memoryFailureLines(err), '刷新', function () { void refreshAll(); });
          return;
        }
        if (err && err.status === 503) {
          memoryError('不可用（503）：' + message);
          notice('error', ['记忆查询设置不可用：请先完成 OpenViking 连接配置。']);
          return;
        }
        memoryError(message);
        showRequestError(err);
      }
    });
  }

  async function onMemoryRestore() {
    clearNotices();
    memoryError('');
    var view = state.memory;
    // F9：坏 JSON/形状非法时仍允许恢复（唯一补救路径）；缺文件/不可读才拒绝。
    if (!view || !memoryRestorable(view)) {
      memoryError('记忆查询设置当前不可用：请先完成 OpenViking 连接配置。');
      return;
    }
    var select = byId('memory-backups');
    var name = select ? String(select.value || '') : '';
    if (name === '') {
      notice('warn', ['没有可恢复的备份：应用一次后会生成备份。']);
      return;
    }
    if (!confirmAction('把 ' + String(view.displayPath) + ' 整份恢复到备份 ' + name
      + '（同时恢复连接字段，如有）？恢复前会先备份当前状态；若该备份会改变采集开关（enabled/autoCapture）将被拒绝。')) return;
    await request(async function () {
      try {
        var result = await api('POST', '/api/settings/openviking-memory/restore', {
          name: name,
          expectedDigest: view.digest
        });
        if (result && result.view) state.memory = result.view;
        renderMemory();
        var lines = ['已从备份恢复：' + String(result && result.restoredFrom ? result.restoredFrom : name) + '。'];
        if (result && result.backupPath) {
          var parts = String(result.backupPath).split(/[\\/]/);
          lines.push('恢复前状态已备份：' + String(parts[parts.length - 1]));
        }
        lines.push('重启 DSH 后生效（本工具不会自动重启）。');
        notice('ok', lines);
        var hint = byId('memory-restart-hint');
        if (hint) hint.hidden = false;
        await reloadOverviewAndSources();
      } catch (err) {
        var message = describeError(err);
        if (err && err.status === 409) {
          memoryError('未恢复：配置文件已被其它程序修改（409）。请刷新后重试。');
          noticeAction('warn', memoryFailureLines(err), '刷新', function () { void refreshAll(); });
          return;
        }
        memoryError(message);
        showRequestError(err);
      }
    });
  }

  async function onMemoryRefresh() {
    memoryError('');
    await request(async function () {
      try {
        state.memory = await api('GET', '/api/settings/openviking-memory');
        renderMemory();
      } catch (err) {
        memoryError(describeError(err));
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 装配与事件绑定
  // ---------------------------------------------------------------------------

  async function refreshAll() {
    clearNotices();
    clearFieldErrors();
    await request(async function () {
      var overviewTask = api('GET', '/api/settings/overview');
      var llmTask = api('GET', '/api/settings/llm');
      var sourcesTask = api('GET', '/api/settings/sources');
      var memoryTask = api('GET', '/api/settings/openviking-memory');
      var rebuildTask = api('GET', '/api/index/rebuild/status');
      var rebuildHistoryTask = api('GET', '/api/index/rebuild/history?limit=' + String(REBUILD_HISTORY_LIMIT));
      var logsTask = api('GET', '/api/logs?limit=200');
      var backupsTask = api('GET', '/api/settings/backups');
      var workspacesTask = api('GET', '/api/settings/workspaces');
      var results = await Promise.all([
        overviewTask.then(function (value) { return { value: value }; }, function (err) { return { error: err }; }),
        llmTask.then(function (value) { return { value: value }; }, function (err) { return { error: err }; }),
        sourcesTask.then(function (value) { return { value: value }; }, function (err) { return { error: err }; }),
        memoryTask.then(function (value) { return { value: value }; }, function (err) { return { error: err }; }),
        rebuildTask.then(function (value) { return { value: value }; }, function (err) { return { error: err }; }),
        rebuildHistoryTask.then(function (value) { return { value: value }; }, function (err) { return { error: err }; }),
        logsTask.then(function (value) { return { value: value }; }, function (err) { return { error: err }; }),
        backupsTask.then(function (value) { return { value: value }; }, function (err) { return { error: err }; }),
        workspacesTask.then(function (value) { return { value: value }; }, function (err) { return { error: err }; })
      ]);
      var failures = [];
      if (results[0].error) failures.push('服务状态：' + describeError(results[0].error));
      else {
        state.overview = results[0].value;
        state.configDigest = state.overview && state.overview.config
          ? String(state.overview.config.digest || '')
          : '';
        renderStatus();
      }
      if (results[1].error) failures.push('LLM 设置：' + describeError(results[1].error));
      else {
        state.llm = results[1].value;
        if (!state.configDigest) state.configDigest = state.llm.digest;
        if (state.llm.digest && state.llm.digest !== state.configDigest) {
          failures.push('加载期间配置已变更，请刷新后再保存。');
          state.configDigest = 'conflict';
        }
        renderLlm();
      }
      if (results[2].error) failures.push('OpenViking 源：' + describeError(results[2].error));
      else {
        state.sources = results[2].value;
        if (!state.configDigest && state.sources) state.configDigest = state.sources.digest;
        if (state.sources && state.sources.digest !== state.configDigest) {
          failures.push('加载期间配置已变更，请刷新后再保存。');
          state.configDigest = 'conflict';
        }
        renderSources();
      }
      // 记忆查询区块失败只在本区块显示，不把整页刷成错误（plan §7.2-1）。
      if (results[3].error) {
        memoryError('记忆查询设置：' + describeError(results[3].error));
      } else {
        state.memory = results[3].value;
        renderMemory();
      }
      // 重建区块：失败只落本区块（不污染全局提示），也不打断进行中的轮询。
      if (results[4].error) setRebuildError('重建状态读取失败：' + describeError(results[4].error));
      else {
        state.rebuild = results[4].value;
        renderRebuild(state.rebuild);
        // F2：页面加载/刷新时服务端仍在重建（另一标签页、或本页刷新前未结束）→ 自动接上轮询。
        if (state.rebuild && state.rebuild.state === 'running'
          && rebuildPollTimer === null && !rebuildPollInFlight && !rebuildRequestActive) {
          startRebuildPolling();
        }
      }
      if (results[5].error) {
        // F4：读失败时清空旧行 + 显示 warning（不拿旧数据冒充当前）。
        renderRebuildHistory(null);
        renderWarnings('rebuild-history-warnings', ['历史不可用：' + describeError(results[5].error)]);
        setRebuildError('重建历史读取失败：' + describeError(results[5].error));
      } else {
        state.rebuildHistory = results[5].value;
        renderRebuildHistory(state.rebuildHistory);
      }
      // P4-D：日志与备份同样「逐块失败隔离」——两路各用**自己的**错误状态，
      // 一路成功不得清掉另一路的失败（F1）；失败时清旧行/告警，且不显示空态。
      if (results[6].error) {
        logsError = mergeBlockError(logsError, false, '日志读取失败：' + describeError(results[6].error));
        state.logs = null;
        renderLogPanel(null);
        renderLogFileRows(null);
        state.logTail = null;
        renderLogTail(null);
        setBlockError('logs-error', logsError);
      } else {
        state.logs = results[6].value;
        logsError = mergeBlockError(logsError, true, '');
        setBlockError('logs-error', logsError);
        renderLogPanel(state.logs);
        renderLogFileRows(state.logs);
      }
      if (results[7].error) {
        backupsError = mergeBlockError(backupsError, false, '备份列表读取失败：' + describeError(results[7].error));
        state.backups = [];
        renderBackupRows(null);
        setBlockError('logs-backups-error', backupsError);
      } else {
        state.backups = results[7].value;
        backupsError = mergeBlockError(backupsError, true, '');
        setBlockError('logs-backups-error', backupsError);
        renderBackupRows(state.backups);
      }
      // 工作区映射同样逐块失败隔离：失败只在本区块显示，不把整页刷成错误。
      if (results[8].error) {
        state.workspaces = null;
        state.workspaceRows = [];
        renderWorkspaces();
        workspaceError('工作区映射读取失败：' + describeError(results[8].error));
      } else {
        state.workspaces = results[8].value;
        state.workspacesDigest = state.workspaces && typeof state.workspaces.digest === 'string'
          ? state.workspaces.digest
          : '';
        state.workspaceRows = workspaceRowsFromView(state.workspaces);
        workspaceError('');
        renderWorkspaces();
      }
      if (failures.length > 0) notice('error', failures);
    });
  }

  function bindStaticControls() {
    var refresh = byId('status-refresh');
    if (refresh) refresh.addEventListener('click', function () { void refreshAll(); });
    var probe = byId('status-probe');
    if (probe) probe.addEventListener('click', function () { void onStatusProbe(); });

    var searchForm = byId('service-search-form');
    if (searchForm) {
      searchForm.addEventListener('submit', function (event) { void onServiceSearch(event); });
    }

    var form = byId('llm-form');
    if (form) form.addEventListener('submit', function (event) { void onLlmSave(event); });
    var test = byId('llm-test');
    if (test) test.addEventListener('click', function () { void onLlmTest(); });
    var clearKey = byId('llm-clear');
    if (clearKey) clearKey.addEventListener('click', function () { void onLlmClear(); });

    var singleRadio = byId('sources-mode-single');
    if (singleRadio) {
      singleRadio.addEventListener('change', function () {
        state.mode = 'single';
        toggleSourcesMode();
      });
    }
    var multiRadio = byId('sources-mode-multi');
    if (multiRadio) {
      multiRadio.addEventListener('change', function () {
        state.mode = 'multi';
        toggleSourcesMode();
        renderRows();
      });
    }
    var add = byId('sources-add');
    if (add) {
      add.addEventListener('click', function () {
        state.rows.push(blankSource());
        renderRows();
      });
    }
    var defaultProject = byId('sources-default-project');
    if (defaultProject) {
      defaultProject.addEventListener('change', function () {
        state.defaultProject = defaultProject.value;
      });
    }
    var sourcesTest = byId('sources-test');
    if (sourcesTest) sourcesTest.addEventListener('click', function () { void onSourcesTest(); });
    var sourcesSave = byId('sources-save');
    if (sourcesSave) sourcesSave.addEventListener('click', function () { void onSourcesSave(); });
    var rebuild = byId('sources-rebuild');
    if (rebuild) rebuild.addEventListener('click', function () { void onRebuild(); });

    var memoryApply = byId('memory-apply');
    if (memoryApply) memoryApply.addEventListener('click', function () { void onMemoryApply(); });
    var memoryRestore = byId('memory-restore');
    if (memoryRestore) memoryRestore.addEventListener('click', function () { void onMemoryRestore(); });
    var memoryRefresh = byId('memory-refresh');
    if (memoryRefresh) memoryRefresh.addEventListener('click', function () { void onMemoryRefresh(); });

    var workspacesAdd = byId('workspaces-add');
    if (workspacesAdd) workspacesAdd.addEventListener('click', function () { onWorkspacesAdd(); });
    var workspacesSave = byId('workspaces-save');
    if (workspacesSave) workspacesSave.addEventListener('click', function () { void onWorkspacesSave(); });
    var workspacesRefresh = byId('workspaces-refresh');
    if (workspacesRefresh) workspacesRefresh.addEventListener('click', function () { void onWorkspacesRefresh(); });

    var logsRefresh = byId('logs-refresh');
    if (logsRefresh) logsRefresh.addEventListener('click', function () { void onLogsRefresh(); });
  }

  async function bootSettings() {
    bindStaticControls();
    bindSettingsTabs();
    bindSettingsDialog();
    bindAppShell();
    bindTopbar();
    bindIntegration();
    renderAppDetails();
    await refreshAll();
  }

  // 唯一对外的命名空间（调试/宿主可选使用；页面自身不依赖）。
  window.Synaptex = {
    api: api,
    refresh: refreshAll,
    state: state
  };

  var page = document.body.getAttribute('data-page');
  if (page === 'settings') void bootSettings();
})();
