import { state } from './state.js';
import { byId, el, clear, syncModalOpenClass, copyText } from './ui.js';
import { bindProjects, loadIntegration } from './projects.js';

function renderAppDetails() {
  bindProjects(renderIntegration);
}

function renderIntegration(view, project) {
  state.integration = view;
  const url = view?.server.url;
  byId('integration-project').textContent = project ? project.name + ' · ' + project.path : '请先在概览选择工作区。';
  byId('mcp-endpoint').textContent = url || '暂无可用地址';
  byId('mcp-snippet').textContent = url ? 'transport: streamable-http\nurl: ' + url + '\nserverName: synaptex' : '暂无配置';
  byId('integration-manual-prompt').textContent = view?.manual.prompt || '请选择可用的工作区';
  byId('integration-manual-copy').hidden = !url;
  const list = byId('integration-agents');
  clear(list);
  byId('integration-config-title').hidden = !view?.agents.length;
  list.hidden = !view?.agents.length;
  byId('integration-status').textContent = view?.agents.length ? '配置仅适用于当前项目。' : '';
  for (const agent of view?.agents || []) {
    const card = el('div', 'syn-agent-card');
    const button = el('button', 'syn-btn syn-btn-ghost syn-btn-small', '查看配置片段');
    button.type = 'button';
    button.addEventListener('click', () => openAgentDialog({
      label: agent.label, path: project.name, configPath: agent.path,
      connected: agent.connected,
      instructions: agent.error || '仅合并到当前项目中，保留其他配置。',
      snippet: agent.id === 'codex' ? '[mcp_servers.synaptex]\nurl = "' + url + '"'
        : JSON.stringify({ mcpServers: { synaptex: { type: 'http', url } } }, null, 2),
    }));
    card.append(el('h3', null, agent.label), el('p', 'syn-agent-path', agent.path), button);
    list.append(card);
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
  if (sub) sub.textContent = (agent.connected ? '已配置：' : '未接入：') + String(agent.path || '');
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
