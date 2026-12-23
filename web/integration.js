import { state } from './state.js';
import { byId, clear, syncModalOpenClass, copyText } from './ui.js';
import { bindProjects } from './projects.js';

function renderAppDetails() {
  bindProjects(renderIntegration, showAgentSnippet);
}

function configSnippet(server, codex, http = false) {
  const entry = http ? { url: server.url } : server.stdio;
  if (codex) return '[mcp_servers.synaptex]\n' + Object.entries(entry)
    .map(([key, value]) => key + ' = ' + JSON.stringify(value)).join('\n');
  return JSON.stringify({ mcpServers: { synaptex: { type: http ? 'http' : 'stdio', ...entry } } }, null, 2);
}

function renderIntegration(view, project) {
  const available = !!view?.server.stdio;
  const url = view?.server.url;
  byId('mcp-http-section').hidden = !url;
  byId('integration-project').textContent = project ? project.name + ' · ' + project.path : '请先在概览选择工作区。';
  byId('mcp-endpoint').textContent = url || '暂无可用地址';
  byId('mcp-snippet').textContent = available ? configSnippet(view.server, true) : '';
  byId('mcp-json').textContent = available ? configSnippet(view.server, false) : '';
  byId('integration-manual-prompt').textContent = view?.manual.prompt || '请选择可用的工作区';
  byId('integration-manual-copy').hidden = !available;
  byId('project-mcp').hidden = !available;
  if (available && !byId('mcp').hidden && window.location.hash === '#mcp') {
    byId('project-mcp').scrollIntoView({ block: 'nearest' });
  }
}

function showAgentSnippet(agent, project, server) {
  openAgentDialog({
    label: agent.label, path: project.name, configPath: agent.path,
    connected: agent.connected,
    instructions: agent.error || '仅合并到当前项目中，保留其他配置。',
    snippet: configSnippet(server, agent.id === 'codex', !!server.url && agent.transport === 'streamable-http'),
  });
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
  for (const id of ['mcp-snippet', 'mcp-json']) {
    byId(id + '-copy').addEventListener('click', () => copyText(byId(id).textContent));
  }
  byId('endpoint-copy').addEventListener('click', () => copyText(byId('mcp-endpoint').textContent));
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

export { renderAppDetails, bindIntegration };
