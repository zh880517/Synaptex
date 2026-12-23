import { api, describeError } from './api.js';
import { byId, el, formValue, syncModalOpenClass, confirmAction } from './ui.js';
import { selectProjectSearch } from './search.js';

let projects = [];
let current;
let documents;
let renderSettings;
let revision = 0;
let reload = 0;
let poll;

function post(action, body) {
  return api('POST', '/api/projects/' + action, body);
}

function feedback(message, failed = false) {
  const node = byId('project-feedback');
  node.hidden = !message;
  node.classList.toggle('project-error', failed);
  node.textContent = message;
}

function renderList() {
  const query = formValue('project-filter').toLowerCase();
  const list = byId('project-list');
  list.replaceChildren();
  for (const project of projects) {
    if (!(project.name + ' ' + project.path).toLowerCase().includes(query)) continue;
    const button = el('button');
    button.type = 'button';
    button.title = project.path;
    button.setAttribute('aria-current', String(project.id === current?.id));
    const icon = el('span', 'project-icon', project.name.slice(0, 2).toUpperCase());
    icon.setAttribute('aria-hidden', 'true');
    const text = el('span');
    text.append(el('strong', null, project.name), el('small', null, '\u202a' + project.path + '\u202c'));
    button.append(icon, text);
    button.addEventListener('click', () => {
      ++reload;
      menu(false);
      selectProject(project);
      byId('project-toggle').focus();
    });
    list.append(button);
  }
  if (!list.childElementCount) list.append(el('p', 'syn-hint', query ? '未找到工作区' : '还没有工作区'));
}

function menu(open) {
  byId('project-menu').hidden = !open;
  for (const id of ['project-toggle', 'project-current']) byId(id).setAttribute('aria-expanded', String(open));
  if (open) {
    byId('project-filter').value = '';
    renderList();
    byId('project-filter').focus();
  }
}

function selectProject(project) {
  current = project;
  ++revision;
  clearTimeout(poll);
  const location = new URL(window.location.href);
  if (project) location.searchParams.set('project', project.id);
  else location.searchParams.delete('project');
  window.history.replaceState(null, '', location);
  byId('project-current').textContent = project?.name || '工作区';
  byId('project-current').title = project?.path || '选择工作区';
  byId('overview-title').textContent = project?.name || '工作区概览';
  byId('project-root').textContent = project?.path || '';
  byId('project-actions').hidden = !project;
  byId('project-empty').hidden = !!project;
  byId('project-details').hidden = true;
  renderSettings(null, current);
  selectProjectSearch(projects, project);
  feedback('');
  if (project) void loadIntegration();
}

async function refreshList(preferred) {
  const id = ++reload;
  try {
    const response = await api('GET', '/api/projects');
    if (id !== reload) return;
    projects = response.projects;
    selectProject(projects.find(entry => entry.id === preferred) || projects[0]);
  } catch (err) {
    feedback(describeError(err), true);
  }
}

function renderGraph(graph) {
  clearTimeout(poll);
  const status = byId('graph-state');
  status.textContent = graph.running ? '初始化中' : graph.enabled ? '已启用' : '未启用';
  status.classList.toggle('is-ok', graph.enabled);
  byId('graph-message').textContent = graph.message === '已启用' ? '可在回答中查证本项目代码' : graph.message;
  byId('graph-enable').hidden = graph.enabled || graph.running;
  if (graph.running) poll = setTimeout(() => loadIntegration(), 2500);
}

function renderOverview(result) {
  byId('project-details').hidden = false;
  renderGraph(result.graph);
  documents = result.docs;
  const configured = documents.include?.length;
  byId('project-docs').textContent = documents.error || (!configured ? '未设置 · 选择要索引的 Markdown 目录'
    : (documents.folder === '.' ? current.path : documents.folder || documents.include.join('、'))
      + (documents.exclude.length ? ' · 排除 ' + documents.exclude.join('、') : '')
      + (documents.folder === null ? ' · 在 .synaptex/config.json 中编辑' : ''));
  byId('folder-edit').hidden = !!documents.error || documents.folder === null;
  byId('folder-edit').textContent = configured ? '修改文件夹' : '设置文件夹';
  renderSettings(result.integration, current);
  const agents = result.integration.agents;
  byId('agent-count').textContent = agents.filter(item => item.connected).length + ' / ' + agents.length + ' 已配置';
  const rows = byId('project-agents');
  rows.replaceChildren();
  for (const agent of agents) {
    const row = el('div', 'project-row');
    const text = el('div');
    text.append(el('strong', null, agent.label), el('p', 'syn-hint', agent.path));
    if (agent.error) text.append(el('p', 'project-error', agent.error));
    row.append(text, el('span', 'project-badge' + (agent.connected ? ' is-ok' : ''),
      agent.error ? '需检查' : agent.connected ? '已配置' : '未接入'));
    if (!agent.connected && !agent.error) {
      const button = el('button', 'syn-btn syn-btn-small', '一键接入');
      button.type = 'button';
      button.dataset.agent = agent.id;
      button.addEventListener('click', async () => {
        button.disabled = true;
        button.textContent = '接入中…';
        await loadIntegration('connect', { agent: agent.id });
        button.disabled = false;
        button.textContent = '一键接入';
      });
      row.append(button);
    }
    rows.append(row);
  }
}

// 只允许当前选择的最新请求更新概览。切走不取消服务端已开始的初始化。
export async function loadIntegration(action = 'status', body = {}) {
  if (!current) return;
  const id = ++revision;
  clearTimeout(poll);
  const details = byId('project-details');
  if (action === 'graph') {
    byId('graph-enable').hidden = true;
    byId('graph-state').textContent = '初始化中';
    byId('graph-message').textContent = '正在建立代码索引，完成后自动更新。';
  } else {
    feedback(action === 'connect' ? '正在写入项目配置…' : '正在检查工作区…');
  }
  try {
    const result = await post(action, { id: current.id, ...body });
    if (id !== revision) return;
    if (action === 'graph') renderGraph(result);
    else renderOverview(result);
    feedback(action === 'connect' ? '项目配置已写入，请重新打开客户端。' : '');
  } catch (err) {
    if (id !== revision) return;
    details.hidden = true;
    renderSettings(null, current);
    feedback(describeError(err), true);
    byId('integration-status').textContent = describeError(err);
  }
}

function editProject(mode) {
  menu(false);
  const add = mode === 'add';
  const folder = mode === 'folder';
  const dialog = byId('project-dialog');
  dialog.dataset.mode = mode;
  dialog.dataset.digest = folder ? documents.digest : '';
  byId('project-title').textContent = add ? '新增工作区' : folder ? '本地知识库文件夹' : '管理工作区';
  byId('project-path').value = add ? '' : current.path;
  byId('project-path').readOnly = !add;
  byId('project-label').hidden = folder;
  byId('project-name').value = add ? '' : current.name;
  byId('folder-label').hidden = !folder;
  byId('project-folder').required = folder;
  byId('project-folder').value = folder ? documents.folder : '';
  byId('project-remove').hidden = mode !== 'rename';
  byId('project-help').textContent = folder
    ? '填写工作区内已有的目录。保存会更新 .synaptex/config.json，保留排除规则。首次检索时建立独立索引。'
    : add ? '请添加可信项目。添加时只登记目录，接入工具需在概览中单独启用。' : '清空名称可恢复文件夹名。';
  byId('project-error').textContent = '';
  dialog.showModal();
  syncModalOpenClass();
  byId(add ? 'project-path' : folder ? 'project-folder' : 'project-name').focus();
}

async function saveProject(mode) {
  const dialog = byId('project-dialog');
  const folder = mode === 'folder';
  if (mode === 'remove' && !confirmAction('移出后原 MCP 地址立即失效。项目文件、索引和接入配置将保留，再次添加需手动更新旧地址。')) return;
  const data = folder ? { folder: formValue('project-folder'), digest: dialog.dataset.digest }
    : { name: formValue('project-name'), path: formValue('project-path') };
  const id = current?.id;
  const buttons = dialog.querySelectorAll('button');
  buttons.forEach(button => { button.disabled = true; });
  try {
    const result = await post(mode, mode === 'add' ? data : { ...data, id });
    dialog.close();
    if (folder) {
      ++revision;
      renderOverview(result);
      feedback('已保存文档范围，下次检索会同步索引。');
    } else {
      await refreshList(mode === 'remove' ? undefined : result.id);
    }
  } catch (err) {
    byId('project-error').textContent = describeError(err);
  } finally {
    buttons.forEach(button => { button.disabled = false; });
  }
}

export function bindProjects(render) {
  renderSettings = render;
  for (const id of ['project-add', 'project-menu-add', 'project-start']) {
    byId(id).addEventListener('click', () => editProject('add'));
  }
  for (const id of ['project-current', 'project-toggle']) {
    byId(id).addEventListener('click', () => menu(byId('project-menu').hidden));
  }
  byId('project-filter').addEventListener('input', renderList);
  byId('project-filter').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) byId('project-list').querySelector('button')?.click();
  });
  document.addEventListener('click', event => {
    if (!byId('project-picker').contains(event.target)) menu(false);
  });
  byId('project-picker').addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      menu(false);
      byId('project-toggle').focus();
    }
  });
  byId('service-search-workspace').addEventListener('change', event => {
    const selected = projects.find(entry => entry.path === event.target.value);
    if (selected && selected.id !== current?.id) {
      ++reload;
      selectProject(selected);
    }
  });
  byId('project-edit').addEventListener('click', () => editProject('rename'));
  byId('project-refresh').addEventListener('click', () => refreshList(current?.id));
  byId('folder-edit').addEventListener('click', () => editProject('folder'));
  byId('graph-enable').addEventListener('click', () => loadIntegration('graph'));
  byId('project-remove').addEventListener('click', () => saveProject('remove'));
  byId('project-close').addEventListener('click', () => byId('project-dialog').close());
  byId('project-dialog').addEventListener('close', syncModalOpenClass);
  byId('project-dialog').addEventListener('cancel', event => {
    if (byId('project-save').disabled) event.preventDefault();
  });
  byId('project-form').addEventListener('submit', event => {
    event.preventDefault();
    void saveProject(byId('project-dialog').dataset.mode);
  });
  void refreshList(new URL(window.location.href).searchParams.get('project'));
}
