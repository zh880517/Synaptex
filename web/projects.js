import { api, describeError } from './api.js';
import { byId, el, formValue, syncModalOpenClass, confirmAction } from './ui.js';
import { selectProjectSearch, resetSearch } from './search.js';

let projects = [];
let current;
let documents;
let renderConnection;
let showSnippet;
let revision = 0;
let reload = 0;
let poll;
let graphPoll;
let graphRevision = 0;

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
  byId('workspaces-current').hidden = !project;
  byId('source-scope').textContent = '所有工作区共用此配置。';
  ++graphRevision;
  clearTimeout(graphPoll);
  byId('docs-more').open = false;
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
  renderConnection(null, current);
  selectProjectSearch(projects, project);
  feedback('');
  if (project) {
    void loadIntegration();
    void loadGraph();
  }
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
  const status = byId('graph-state');
  status.textContent = graph.running ? '初始化中' : graph.enabled ? '已启用' : graph.canInitialize ? '未启用' : '需检查';
  status.classList.toggle('is-ok', graph.enabled);
  byId('graph-message').textContent = graph.message === '已启用' ? '可在回答中查证本项目代码' : graph.message;
  byId('graph-enable').hidden = !graph.canInitialize;
  if (graph.running) graphPoll = setTimeout(() => loadGraph(), 2500);
}

async function loadGraph(enable = false) {
  const request = ++graphRevision;
  clearTimeout(graphPoll);
  const badge = byId('graph-state');
  badge.classList.remove('is-ok');
  badge.textContent = enable ? '初始化中' : '检查中';
  byId('graph-enable').hidden = true;
  byId('graph-message').textContent = enable ? '正在建立代码索引，完成后自动更新。' : '正在检查当前项目的代码索引…';
  try {
    const graph = await post(enable ? 'graph' : 'graph-status', { id: current.id });
    if (request === graphRevision) renderGraph(graph);
  } catch (err) {
    if (request === graphRevision) renderGraph({ message: describeError(err) });
  }
}

function renderOverview(result) {
  byId('project-details').hidden = false;
  documents = result.docs;
  const sources = documents.sources ?? [];
  const configured = !!documents.include?.length || sources.length > 0;
  byId('source-scope').textContent = documents.error ? '请先检查工作区文档配置。配置无效时不会改查全局库。'
    : configured ? '当前项目 MCP 只查工作区文档，不使用全局映射。'
      : '当前项目未配置文档，可通过工作区映射指定知识源。';
  const blocked = sources.some(source => !source.authorized);
  const missing = sources.some(source => source.authorized && !source.available);
  const index = documents.index;
  const indexing = index?.state === 'indexing';
  const published = sources.filter(source => source.sync === 'publish').length;
  const mode = !published ? '自动监听' : published === sources.length ? '发布后首次查询自动同步' : '自动监听与按批发布';
  const folder = documents.folder === '.' ? current.path : documents.folder || documents.include?.join('、');
  const scope = [
    folder,
    documents.exclude?.length ? '排除 ' + documents.exclude.join('、') : '',
    sources.length ? sources.length + ' 个来源' : documents.folder === null ? '在 .synaptex/config.json 中编辑' : '',
    index?.state === 'ready' ? index.documents + ' 篇文档 · ' + index.sections + ' 个章节' : '',
    configured && !blocked && !missing ? mode : '',
    index?.lastSyncedAt ? '最近同步 ' + new Date(index.lastSyncedAt).toLocaleString('zh-CN', { hour12: false }) : '',
  ].filter(Boolean).join(' · ');
  byId('project-docs').textContent = documents.error || scope || '选好 Markdown 目录后自动生成配置并建立索引';
  const status = byId('docs-state');
  status.textContent = documents.error ? '需检查' : blocked ? '待授权' : missing ? '目录不可用' : indexing ? '索引中' : index?.state === 'pending' ? '待同步'
    : configured ? '自动同步' : '未启用';
  status.classList.toggle('is-ok', configured && !blocked && !missing && !indexing && index?.state !== 'pending');
  const edit = byId('folder-edit');
  edit.hidden = !!documents.error || documents.folder === null;
  edit.textContent = configured ? '修改文件夹' : '选择文件夹并启用';
  edit.classList.toggle('syn-btn-ghost', configured);
  edit.disabled = indexing;
  byId('docs-more').hidden = !configured;
  byId('docs-sync').disabled = indexing || blocked || missing;
  byId('source-add').hidden = !configured;
  byId('source-add').disabled = indexing;
  const list = byId('document-sources');
  list.replaceChildren();
  for (const source of sources) {
    const row = el('div', 'project-row');
    const text = el('div');
    const counts = index?.bySource?.find(item => item.sourceId === source.id);
    text.append(el('strong', null, source.name), el('p', 'syn-hint', source.root),
      el('p', 'syn-hint', [source.id, source.sync === 'publish' ? '按批发布 · 发布后首次查询自动同步' : '自动监听', source.include.join('、'),
        source.exclude.length ? '排除 ' + source.exclude.join('、') : '',
        index?.state === 'ready' ? (counts?.documents ?? 0) + ' 篇文档' : ''].filter(Boolean).join(' · ')));
    row.append(text);
    function action(label, handler) {
      const button = el('button', 'syn-btn syn-btn-ghost syn-btn-small', label);
      button.type = 'button';
      button.disabled = indexing;
      button.addEventListener('click', handler);
      row.append(button);
    }
    if (!source.authorized) action('选择目录授权', () => chooseKnowledgeFolder('authorize', source.id));
    if (source.authorized && !source.available) row.append(el('span', 'project-error', '目录不可用'));
    if (source.external && source.authorized) action('撤销授权', () => {
      if (confirmAction('撤销「' + source.name + '」的读取权限？重新授权或移除该来源前，工作区将暂停检索。')) {
        void loadIntegration('source', { digest: documents.digest, sourceId: source.id, operation: 'revoke' });
      }
    });
    action('更换文件夹', () => chooseKnowledgeFolder('replace', source.id));
    if (sources.length > 1) action('移除', () => {
      if (confirmAction('移除来源「' + source.name + '」并清理其索引？原文会保留。')) {
        void loadIntegration('source', { digest: documents.digest, sourceId: source.id, operation: 'remove' });
      }
    });
    list.append(row);
  }
  if (indexing) poll = setTimeout(() => loadIntegration(), 1500);
  renderConnection(result.integration, current);
  const agents = result.integration.agents;
  byId('client-hint').hidden = !agents.length;
  byId('project-agents-hint').hidden = !agents.some(item => item.id === 'agents');
  byId('agent-count').textContent = agents.length
    ? agents.filter(item => item.connected).length + ' / ' + agents.length + ' 已配置' : '';
  const rows = byId('project-agents');
  rows.replaceChildren();
  for (const agent of agents) {
    const row = el('div', 'project-row');
    const text = el('div');
    text.append(el('strong', null, agent.label), el('p', 'syn-hint', agent.path));
    if (agent.error) text.append(el('p', 'project-error', agent.error));
    row.append(text, el('span', 'project-badge' + (agent.connected ? ' is-ok' : ''),
      agent.error ? '需检查' : agent.connected ? '已配置' : '未接入'));
    const snippet = el('button', 'syn-btn syn-btn-ghost syn-btn-small', '查看配置');
    snippet.type = 'button';
    snippet.setAttribute('aria-label', '查看 ' + agent.label + ' 配置');
    snippet.addEventListener('click', () => showSnippet(agent, current, result.integration.server.url));
    row.append(snippet);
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
  const indexing = action === 'sync' || action === 'folder' || action === 'source';
  if (indexing) {
    byId('folder-edit').disabled = true;
    byId('source-add').disabled = true;
    byId('document-sources').querySelectorAll('button').forEach(button => { button.disabled = true; });
    byId('docs-sync').disabled = true;
    byId('docs-state').textContent = '索引中';
    byId('docs-state').classList.remove('is-ok');
    feedback(action !== 'sync' ? '正在保存本地配置并建立索引…' : '正在同步工作区文档…');
  } else {
    feedback(action === 'connect' ? '正在写入项目配置…' : '正在检查工作区…');
  }
  try {
    const result = await post(action, { id: current.id, ...body, deferGraph: true });
    if (id !== revision) return;
    renderOverview(result);
    if (indexing) {
      resetSearch();
      if (result.docs.sources?.some(source => !source.authorized)) feedback('请授权所列目录或移除未授权来源，工作区已暂停检索。');
      else feedback(action !== 'sync' ? '已保存 .synaptex/config.json，全文索引已就绪。' : '工作区索引已同步。');
    } else {
      feedback(action === 'connect' ? '项目配置已写入，请重新打开客户端。' : '');
    }
  } catch (err) {
    if (id !== revision) return;
    if (indexing) {
      const project = current;
      await loadIntegration();
      if (current === project) feedback(describeError(err), true);
      return;
    }
    details.hidden = true;
    renderConnection(null, current);
    feedback(describeError(err), true);
  }
}

let folderDraft;
let manualFolders = false;

function editProject(mode, draft) {
  folderDraft = draft;
  menu(false);
  const add = mode === 'add';
  const folder = mode === 'folder';
  const dialog = byId('project-dialog');
  dialog.dataset.mode = mode;
  const titles = { folder: '本地工作区知识库', add: '添加来源', replace: '更换文件夹', authorize: '授权文档目录' };
  byId('project-title').textContent = add ? '新增工作区' : folder ? titles[draft.operation] : '管理工作区';
  byId('project-save').textContent = folder && draft.operation === 'add' ? '添加来源'
    : folder && draft.operation === 'authorize' ? '确认授权' : '保存';
  byId('project-path').value = add ? '' : current.path;
  byId('project-path').readOnly = !add;
  byId('project-browse').hidden = !add;
  byId('project-name').placeholder = '默认使用文件夹名';
  byId('project-label').hidden = folder;
  byId('project-name').value = add ? '' : current.name;
  byId('folder-label').hidden = !folder;
  byId('project-folder').required = folder;
  const selected = folder && documents.sources?.find(source => source.id === draft.sourceId);
  byId('project-folder').value = folder ? selected?.root || (draft.operation === 'folder' ? documents.folder : '') : '';
  byId('project-remove').hidden = mode !== 'rename';
  byId('project-help').textContent = folder
    ? draft.operation === 'authorize' ? '请核对待授权的目录。确认后，仅允许当前工作区索引该来源。'
      : '工作区内可填相对路径，外部目录请粘贴本机绝对路径。确认后自动同步 Markdown 文档。'
    : add ? '请添加可信项目。添加时只登记目录，接入工具需在概览中单独启用。' : '清空名称可恢复文件夹名。';
  byId('project-error').textContent = '';
  dialog.showModal();
  syncModalOpenClass();
  byId(add ? 'project-browse' : folder ? 'project-folder' : 'project-name').focus();
  if (folder) byId('project-folder').select();
}

let choosing;

async function applyKnowledgeFolder(draft, result, dialog) {
  if (current !== draft.project || !result.path) return;
  const { operation, sourceId, digest } = draft;
  if (result.external && !confirmAction('允许「' + draft.project.name + '」索引外部目录中的 Markdown？\n' + result.path)) return;
  dialog?.close();
  if (operation === 'folder' && !result.external && !result.published) {
    await loadIntegration('folder', { folder: result.path, digest });
  } else {
    await loadIntegration('source', { token: result.token, operation, sourceId, digest,
      confirmedPath: result.external ? result.path : undefined });
  }
}

async function chooseKnowledgeFolder(operation = 'folder', sourceId) {
  const project = current;
  if (operation === 'folder' && documents.include?.length) sourceId = 'workspace';
  const draft = { project, operation, sourceId, digest: documents.digest };
  if (manualFolders) return editProject('folder', draft);
  const button = byId(operation === 'folder' ? 'folder-edit' : 'source-add');
  button.disabled = true;
  try {
    const result = await post('pick-folder', { id: project.id, source: true });
    await applyKnowledgeFolder(draft, result);
  } catch (err) {
    if (current !== project) return;
    if (err.code === 'EUNAVAILABLE') {
      manualFolders = true;
      feedback('');
      editProject('folder', draft);
    } else feedback(describeError(err), true);
  } finally {
    if (current === project && documents.index?.state !== 'indexing') button.disabled = false;
  }
}

async function browseDirectory() {
  if (choosing) return;
  const controller = new AbortController();
  choosing = controller;
  const button = byId('project-browse');
  const input = byId('project-path');
  const error = byId('project-error');
  error.textContent = '';
  input.readOnly = true;
  button.disabled = true;
  byId('project-save').disabled = true;
  const label = button.lastChild;
  label.textContent = '选择中…';
  try {
    const result = await api('POST', '/api/projects/pick-folder', {}, { signal: controller.signal });
    if (controller.signal.aborted || !result.path) return;
    input.value = result.path;
    input.scrollLeft = input.scrollWidth;
    byId('project-name').placeholder = result.path.split(/[\\/]/).pop();
    byId('project-name').focus();
  } catch (err) {
    if (!controller.signal.aborted) error.textContent = describeError(err);
  } finally {
    choosing = undefined;
    input.readOnly = false;
    button.disabled = false;
    label.textContent = '选择文件夹';
    byId('project-save').disabled = false;
  }
}

async function saveProject(mode) {
  if (choosing) return;
  const dialog = byId('project-dialog');
  const folder = mode === 'folder';
  if (mode === 'remove' && !confirmAction('移出后原 MCP 地址立即失效。项目文件、索引和接入配置将保留，再次添加需手动更新旧地址。')) return;
  const data = { name: formValue('project-name'), path: formValue('project-path') };
  const id = current?.id;
  const buttons = dialog.querySelectorAll('button');
  buttons.forEach(button => { button.disabled = true; });
  try {
    if (folder) {
      const draft = folderDraft;
      if (!draft || current !== draft.project) throw new Error('工作区已切换，请重新选择目录。');
      byId('project-error').textContent = '';
      const input = byId('project-folder');
      input.readOnly = true;
      const result = await post('prepare-folder', {
        id, operation: draft.operation, sourceId: draft.sourceId, digest: draft.digest, path: input.value.trim()
      });
      if (dialog.open && draft === folderDraft) await applyKnowledgeFolder(draft, result, dialog);
      return;
    }
    const result = await post(mode, mode === 'add' ? data : { ...data, id });
    dialog.close();
    await refreshList(mode === 'remove' ? undefined : result.id);
  } catch (err) {
    byId('project-error').textContent = describeError(err);
  } finally {
    byId('project-folder').readOnly = false;
    buttons.forEach(button => { button.disabled = false; });
  }
}

export function bindProjects(render, snippet) {
  renderConnection = render;
  showSnippet = snippet;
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
  byId('folder-edit').addEventListener('click', () => chooseKnowledgeFolder());
  byId('source-add').addEventListener('click', () => chooseKnowledgeFolder('add'));
  const more = byId('docs-more');
  document.addEventListener('click', event => {
    if (more.open && !more.contains(event.target)) more.open = false;
  });
  more.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      more.open = false;
      more.querySelector('summary').focus();
    }
  });
  byId('docs-sync').addEventListener('click', () => {
    more.open = false;
    more.querySelector('summary').focus();
    void loadIntegration('sync');
  });
  byId('graph-enable').addEventListener('click', () => loadGraph(true));
  byId('project-browse').addEventListener('click', browseDirectory);
  byId('project-path').addEventListener('input', () => { byId('project-name').placeholder = '默认使用文件夹名'; });
  byId('project-remove').addEventListener('click', () => saveProject('remove'));
  byId('project-close').addEventListener('click', () => byId('project-dialog').close());
  byId('project-dialog').addEventListener('close', () => {
    folderDraft = undefined;
    choosing?.abort();
    syncModalOpenClass();
  });
  byId('project-dialog').addEventListener('cancel', event => {
    if (!choosing && byId('project-save').disabled) event.preventDefault();
  });
  byId('project-form').addEventListener('submit', event => {
    event.preventDefault();
    void saveProject(byId('project-dialog').dataset.mode);
  });
  void refreshList(new URL(window.location.href).searchParams.get('project'));
}
