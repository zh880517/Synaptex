import { state } from './state.js';
import { describeError, api } from './api.js';
import {
  byId, el, clear, request, notice, clearNotices, clearFieldErrors, showRequestError,
  setBlockError,
} from './ui.js';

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
  path.setAttribute('aria-label', '工作区路径');
  path.type = 'text';
  path.value = row.path === undefined || row.path === null ? '' : String(row.path);
  path.placeholder = '例如 D:\\GitHub\\my-project';
  path.setAttribute('data-field', 'workspaces[' + index + '].path');
  const preview = el('code', 'syn-code syn-workspace-preview');
  function syncPreview() {
    preview.hidden = path.value.length <= 60;
    preview.textContent = preview.hidden ? '' : path.value;
  }
  syncPreview();
  path.addEventListener('input', function () {
    row.path = path.value;
    syncPreview();
    workspaceError('');
  });
  pathCell.append(path, preview);
  tr.append(pathCell);

  var groupCell = el('td');
  var select = el('select');
  select.setAttribute('aria-label', '知识库组');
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
      var cell = el('td', null, '暂无映射。可填入当前工作区或手动新增。');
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

function bindWorkspaces() {
  byId('workspaces-current').addEventListener('click', () => {
    const path = byId('project-root').textContent;
    if (!path) return;
    const key = value => /^[a-z]:[\\/]|^\\\\/i.test(value)
      ? value.replaceAll('/', '\\').toLowerCase().replace(/\\+$/, '') : value.replace(/\/+$/, '');
    let index = state.workspaceRows.findIndex(row => key(row.path.trim()) === key(path));
    if (index < 0) {
      index = state.workspaceRows.push({ ...blankWorkspace(), path }) - 1;
      renderWorkspaces();
    }
    byId('workspaces-rows').querySelectorAll('select')[index].focus();
  });
  var workspacesAdd = byId('workspaces-add');
  if (workspacesAdd) workspacesAdd.addEventListener('click', function () { onWorkspacesAdd(); });
  var workspacesSave = byId('workspaces-save');
  if (workspacesSave) workspacesSave.addEventListener('click', function () { void onWorkspacesSave(); });
  var workspacesRefresh = byId('workspaces-refresh');
  if (workspacesRefresh) workspacesRefresh.addEventListener('click', function () { void onWorkspacesRefresh(); });
}

function acceptWorkspaces(result) {
  if (result.status === 'rejected') {
    state.workspaces = null;
    state.workspaceRows = [];
    renderWorkspaces();
    workspaceError('工作区映射读取失败：' + describeError(result.reason));
    return;
  }
  state.workspaces = result.value;
  state.workspacesDigest = state.workspaces?.digest ?? '';
  state.workspaceRows = workspaceRowsFromView(state.workspaces);
  renderWorkspaces();
}

export { loadWorkspaces, renderWorkspaces, bindWorkspaces, acceptWorkspaces };
