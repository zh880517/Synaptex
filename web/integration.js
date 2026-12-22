import { state } from './state.js';
import { describeError, api } from './api.js';
import { byId, el, clear, syncModalOpenClass, request, copyText } from './ui.js';

/** MCP 分区首次打开 / 重新检测时的并发去重（同一时刻只发一次检测请求）。 */
var integrationLoading = false;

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

export { loadIntegration, renderAppDetails, bindIntegration };
