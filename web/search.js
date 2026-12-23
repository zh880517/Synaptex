import { api, describeError } from './api.js';
import { byId, el, clear, formatMs, request } from './ui.js';

// 目录列表与内容请求各自排序。切换工作区时中止旧请求，迟到的回包也不能更新界面。
let listing = 0;
let registered = [];
let recent = [];
let pending;
let returnTo;
let resultSummary = '';

function selectProjectSearch(projects, active) {
  registered = projects;
  setChoices(recent, active?.path || '');
  resetSearch();
  showScope();
}

function option(value, label) {
  const node = el('option', null, label);
  node.value = value;
  return node;
}

function setChoices(paths, selected) {
  const select = byId('service-search-workspace');
  const choices = new Set([...registered.map(item => item.path), ...paths]);
  if (selected && selected !== 'manual') choices.add(selected);
  select.replaceChildren(option('', '全局知识库'));
  for (const path of choices) {
    const item = registered.find(entry => entry.path === path);
    select.append(option(path, item ? item.name + ' · ' + path : path));
  }
  select.append(option('manual', '输入其他工作区路径…'));
  select.value = selected;
}

async function refreshSearchWorkspaces() {
  const id = ++listing;
  const select = byId('service-search-workspace');
  const info = byId('service-workspace-info');
  info.hidden = false;
  info.textContent = '正在刷新工作区…';
  try {
    const { workspaces } = await api('GET', '/api/workspace-docs');
    if (id !== listing) return;
    recent = workspaces;
    setChoices(recent, select.value);
    info.hidden = true;
  } catch (err) {
    if (id === listing) info.textContent = '读取工作区失败：' + describeError(err);
  }
}

function showScope() {
  const value = byId('service-search-workspace').value;
  const manual = value === 'manual';
  byId('service-workspace-manual').hidden = !manual;
  byId('service-workspace-path').disabled = !manual;
  byId('service-workspace-path').required = manual;
  byId('service-search-global').hidden = value !== '';
}

function closeDocument() {
  byId('service-document').hidden = true;
  clear(byId('service-document-body'));
  byId('service-document-path').textContent = '';
  byId('service-search-results').hidden = false;
  byId('service-search-status').hidden = false;
}

function resetSearch() {
  pending?.abort();
  returnTo = undefined;
  closeDocument();
  clear(byId('service-search-results'));
  byId('service-search-status').textContent = '输入关键词开始检索。';
}

// 仅接收渲染树的语义标签。文字原样展示，不透传文档属性或外部资源。
const tags = new Set('p h1 h2 h3 h4 h5 h6 hr br blockquote ol ul li code pre strong em s table thead tbody tr th td span'.split(' '));

function renderDocument(parent, nodes) {
  for (const node of nodes) {
    if (typeof node === 'string') {
      parent.append(document.createTextNode(node));
      continue;
    }
    if (!node || !tags.has(node.tag) || !Array.isArray(node.children)) continue;
    const item = el(node.tag);
    if (node.tag === 'ol' && Number.isSafeInteger(node.start)) item.start = node.start;
    renderDocument(item, node.children);
    parent.append(item);
  }
}

async function openDocument(workspace, hit, trigger) {
  pending?.abort();
  pending = new AbortController();
  const { signal } = pending;
  const status = byId('service-search-status');
  status.textContent = '正在读取文档…';
  try {
    const result = await api('POST', '/api/workspace-docs/preview', {
      workspace, uri: hit.uri, sectionId: hit.sectionId,
    }, { signal });
    if (signal.aborted) return;
    const body = byId('service-document-body');
    clear(body);
    renderDocument(body, result.nodes);
    byId('service-document-path').textContent = result.path;
    byId('service-document').hidden = false;
    byId('service-search-results').hidden = true;
    status.hidden = true;
    status.textContent = resultSummary;
    returnTo = trigger;
    byId('service-document-back').focus();
    byId('service-document').scrollIntoView({ block: 'start' });
  } catch (err) {
    if (!signal.aborted) status.textContent = '预览失败：' + describeError(err);
  }
}

function renderServiceSearch(result, workspace) {
  const list = byId('service-search-results');
  const status = byId('service-search-status');
  const hits = result.results;
  status.textContent = hits.length ? '命中 ' + hits.length + ' 条（' + formatMs(result.latencyMs) + '）。' : '没有命中。';
  if (result.error) status.textContent += ' ' + result.error;
  resultSummary = status.textContent;
  for (const hit of hits) {
    const li = el('li', 'syn-search-result');
    const title = el('h3');
    const label = hit.heading || hit.uri || '未命名章节';
    let path = hit.uri;
    if (workspace) {
      const trigger = el('button', 'syn-document-link', label);
      trigger.type = 'button';
      trigger.addEventListener('click', () => openDocument(workspace, hit, trigger));
      title.append(trigger);
      path = path.replace(/^markdown:\/\/[^/]+\//, '');
      try { path = decodeURIComponent(path); } catch { /* 保留原路径 */ }
    } else {
      title.textContent = label;
    }
    li.append(title);
    if (path) li.append(el('p', 'syn-hint', path));
    if (hit.snippet) li.append(el('p', null, hit.snippet));
    if (!workspace && hit.sectionId && hit.indexed !== false) {
      const link = el('a', null, '查看章节原文');
      link.href = '/api/section?' + new URLSearchParams({ uri: hit.uri, heading: hit.heading, sectionId: hit.sectionId });
      link.target = '_blank';
      li.append(link);
    }
    list.append(li);
  }
}

async function onServiceSearch(event) {
  event.preventDefault();
  resetSearch();
  const status = byId('service-search-status');
  const query = byId('service-search-query').value.trim();
  const select = byId('service-search-workspace');
  const manual = select.value === 'manual';
  const workspace = manual ? byId('service-workspace-path').value.trim() : select.value;
  if (manual && !workspace) {
    status.textContent = '请输入工作区绝对路径。';
    return;
  }
  if (!query) {
    status.textContent = '请输入查询内容。';
    return;
  }
  status.textContent = workspace ? '正在同步并检索工作区…' : '检索中…';
  pending = new AbortController();
  const { signal } = pending;
  await request(async function () {
    try {
      const result = workspace
        ? await api('POST', '/api/workspace-docs/search', { workspace, query }, { signal })
        : await api('POST', '/api/search', { query, topK: 5 }, { signal });
      if (signal.aborted) return;
      if (manual) {
        setChoices(Array.from(select.options, item => item.value).filter(path => path && path !== 'manual'), workspace);
        showScope();
      }
      renderServiceSearch(result, workspace);
    } catch (err) {
      if (!signal.aborted) status.textContent = '检索失败：' + describeError(err);
    }
  });
}

function bindSearch() {
  byId('service-search-form').addEventListener('submit', onServiceSearch);
  byId('service-search-workspace').addEventListener('change', () => {
    resetSearch();
    showScope();
    if (!byId('service-workspace-path').disabled) byId('service-workspace-path').focus();
  });
  byId('service-workspace-path').addEventListener('input', resetSearch);
  byId('service-workspace-refresh').addEventListener('click', refreshSearchWorkspaces);
  byId('service-document-back').addEventListener('click', () => {
    closeDocument();
    returnTo?.focus();
  });
  showScope();
}

export { bindSearch, refreshSearchWorkspaces, selectProjectSearch };
