import { api, describeError } from './api.js';
import { byId, el, clear } from './ui.js';

let payload = { sources: [], documents: [] };

function currentProjectId() {
  if (typeof window === 'undefined' || !window.location) return '';
  return new URL(window.location.href).searchParams.get('project') || '';
}

function renderSources() {
  const select = byId('knowledge-source');
  const current = select.value;
  const all = el('option', null, '全部来源');
  all.value = '';
  select.replaceChildren(all);
  for (const source of payload.sources) {
    const option = el('option', null, source.label || source.id);
    option.value = source.id;
    select.append(option);
  }
  select.value = payload.sources.some(source => source.id === current) ? current : '';
}

function renderDocuments() {
  const list = byId('knowledge-documents');
  clear(list);
  const source = byId('knowledge-source').value;
  const filter = (byId('knowledge-document-filter').value || '').trim().toLowerCase();
  const documents = payload.documents.filter(item => {
    if (source && item.source !== source) return false;
    if (!filter) return true;
    return [item.title, item.uri, item.path, item.displaySource]
      .filter(value => typeof value === 'string')
      .some(value => value.toLowerCase().includes(filter));
  });
  if (!documents.length) {
    list.append(el('li', 'syn-placeholder', '当前范围没有可浏览文档。'));
    return;
  }
  for (const document of documents) {
    const item = el('li', 'syn-list-item');
    const button = el('button', 'syn-document-link', document.title || document.uri);
    button.type = 'button';
    button.addEventListener('click', () => void openDocument(document));
    item.append(button, el('p', 'syn-hint', (document.displaySource || document.source) + ' · ' + document.sections + ' 个章节'));
    list.append(item);
  }
}

function appendPreviewNode(parent, node) {
  if (typeof node === 'string') {
    parent.append(document.createTextNode(node));
    return;
  }
  if (!node || typeof node !== 'object') return;
  const element = document.createElement(typeof node.tag === 'string' ? node.tag : 'span');
  if (node.start !== undefined) element.setAttribute('start', String(node.start));
  for (const child of Array.isArray(node.children) ? node.children : []) appendPreviewNode(element, child);
  parent.append(element);
}

async function openDocument(document) {
  const status = byId('knowledge-status');
  status.textContent = '正在读取原文…';
  try {
    const result = document.kind === 'workspace'
      ? await api('POST', '/api/workspace-docs/preview', { workspace: document.workspace, uri: document.uri })
      : await api('GET', '/api/knowledge/document?'
        + new URLSearchParams({ uri: document.uri, source: document.source }).toString());
    const article = byId('knowledge-document');
    clear(article);
    article.hidden = false;
    if (document.kind !== 'workspace') article.append(el('h3', null, document.title || document.uri));
    article.append(el('p', 'syn-hint', (document.path || document.uri) + ' · ' + (document.displaySource || document.source)));
    if (document.kind === 'workspace' && Array.isArray(result.nodes)) {
      for (const node of result.nodes) appendPreviewNode(article, node);
    } else {
      article.append(el('pre', 'syn-code-block', result.content || ''));
      if (Array.isArray(result.sections)) {
        article.append(el('h4', null, '章节'));
        for (const section of result.sections) article.append(el('p', null, section.heading + '\n' + section.text));
      }
    }
    status.textContent = '已显示只读原文。';
  } catch (error) { status.textContent = '读取文档失败：' + describeError(error); }
}

async function loadWorkspaceDocuments() {
  const id = currentProjectId();
  if (!id) return { sources: [], documents: [] };
  const projects = await api('GET', '/api/projects');
  const project = Array.isArray(projects?.projects) ? projects.projects.find(item => item.id === id) : undefined;
  if (!project || typeof project.path !== 'string') return { sources: [], documents: [] };
  const response = await api('GET', '/api/workspace-docs?'
    + new URLSearchParams({ workspace: project.path }).toString());
  const sourceIds = [...new Set((response.documents || []).map(item => String(item.source || 'workspace')) )];
  const sources = sourceIds.map(source => ({
    id: 'workspace:' + source,
    label: '工作区 · ' + source,
    project: project.name || project.path,
    scope: 'project',
  }));
  const documents = (response.documents || []).map(item => ({
    ...item,
    source: 'workspace:' + String(item.source || 'workspace'),
    displaySource: '工作区 · ' + String(item.source || 'workspace'),
    kind: 'workspace',
    workspace: project.path,
  }));
  return { sources, documents };
}

async function refreshKnowledge() {
  const status = byId('knowledge-status');
  status.textContent = '正在读取知识库…';
  try {
    const global = await api('GET', '/api/knowledge');
    let workspace = { sources: [], documents: [] };
    let workspaceError;
    try { workspace = await loadWorkspaceDocuments(); }
    catch (error) { workspaceError = error; }
    payload = {
      sources: [...(global.sources || []), ...workspace.sources],
      documents: [...(global.documents || []), ...workspace.documents],
    };
    renderSources(); renderDocuments();
    status.textContent = workspaceError
      ? '全局来源已加载，工作区文档暂不可用：' + describeError(workspaceError)
      : '来源 ' + payload.sources.length + ' 个，文档 ' + payload.documents.length + ' 个。';
  } catch (error) { status.textContent = '读取知识库失败：' + describeError(error); }
}

function bindKnowledge() {
  byId('knowledge-refresh').addEventListener('click', () => void refreshKnowledge());
  byId('knowledge-source').addEventListener('change', renderDocuments);
  byId('knowledge-document-filter').addEventListener('input', renderDocuments);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('synaptex-project-change', () => void refreshKnowledge());
  }
  void refreshKnowledge();
}

export { bindKnowledge, refreshKnowledge };
