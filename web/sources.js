import { state } from './state.js';
import { api } from './api.js';
import {
  byId, el, clear, setValue, formValue, request, notice, clearFieldErrors, showRequestError,
  confirmAction, renderIndexRows, renderWarnings,
} from './ui.js';
import { renderStatus } from './status.js';
import { onRebuildRow } from './rebuild.js';
import { renderWorkspaces } from './workspaces.js';
import { syncConfigSave } from './config.js';

// ---------------------------------------------------------------------------
// 知识源区块
// ---------------------------------------------------------------------------

var markdownUrl = 'local://markdown';
var singleDraft = {};

function blankSource(local) {
  return { id: '', baseUrl: local ? markdownUrl : '', kbUri: '', project: '', scope: 'project', enabled: true };
}

// 两种类型的地址草稿分开保留，避免把本地目录作为远端 kbUri 发送。
function switchType(row, local) {
  if (local === (row.baseUrl === markdownUrl)) return;
  if (local) {
    row.remoteUrl = row.baseUrl;
    row.remoteUri = row.kbUri;
    row.baseUrl = markdownUrl;
    row.kbUri = row.localRoot || '';
  } else {
    row.localRoot = row.kbUri;
    row.baseUrl = row.remoteUrl || '';
    row.kbUri = row.remoteUri || '';
  }
}

function renderSingleType() {
  var local = formValue('source-base-url') === markdownUrl;
  var type = byId('source-type');
  var address = byId('source-address');
  var label = byId('source-root-label');
  var root = byId('source-kb-uri');
  if (type) type.value = local ? 'markdown' : 'remote';
  if (address) address.hidden = local;
  if (label) label.textContent = local ? '本机目录绝对路径' : '知识库 URI（kbUri）';
  if (root) root.placeholder = local ? 'D:\\Knowledge\\docs' : 'viking://resources/mlbb/battle';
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
    if (key === 'project') renderDefaultProject();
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
  var endpoint = el('td');
  var type = el('select');
  type.setAttribute('aria-label', '知识源 ' + (index + 1) + ' 类型');
  type.append(el('option', null, 'OpenViking'), el('option', null, '本地 Markdown'));
  var local = row.baseUrl === markdownUrl;
  type.value = local ? '本地 Markdown' : 'OpenViking';
  type.addEventListener('change', function () {
    switchType(row, type.value === '本地 Markdown');
    renderRows();
  });
  endpoint.append(type);
  if (!local) {
    var address = rowField(row, 'baseUrl', 'url');
    address.setAttribute('data-field', 'sources[' + index + '].baseUrl');
    address.placeholder = 'http://127.0.0.1:1933';
    endpoint.append(address);
  }
  tr.append(endpoint);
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
  if (key === 'kbUri') input.placeholder = row.baseUrl === markdownUrl ? '本机目录绝对路径' : 'viking://resources/…';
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
  singleDraft = {};
  renderSingleType();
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
      baseUrl: formValue('source-base-url'),
      kbUri: formValue('source-kb-uri'),
      project: formValue('source-project')
    },
    expectedDigest: state.configDigest
  };
}

async function onSourcesSave() {
  clearFieldErrors();
  if (!confirmAction('保存并应用当前知识源配置？')) return;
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
    notice('warn', [row.baseUrl === markdownUrl ? '请填写本机目录绝对路径。' : '请先填写该源的 baseUrl 与 kbUri。']);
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
  var text = String(prefix || '') + (ok ? (result.baseUrl === markdownUrl ? '已找到 Markdown 文件' : '连通') : '不可用')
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
  var baseUrl = formValue('source-base-url');
  var kbUri = formValue('source-kb-uri');
  if (!baseUrl || !kbUri) {
    notice('warn', [baseUrl === markdownUrl ? '请填写本机目录绝对路径。' : '请先填写单源 baseUrl 与 kbUri。']);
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

function bindSources() {
  var type = byId('source-type');
  if (type) {
    type.addEventListener('change', function () {
      singleDraft.baseUrl = formValue('source-base-url');
      singleDraft.kbUri = formValue('source-kb-uri');
      switchType(singleDraft, type.value === 'markdown');
      setValue('source-base-url', singleDraft.baseUrl);
      setValue('source-kb-uri', singleDraft.kbUri);
      renderSingleType();
    });
  }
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
  var local = byId('sources-add-local');
  if (local) {
    local.addEventListener('click', function () {
      state.rows.push(blankSource(true));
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
}

export { reloadOverviewAndSources, renderSources, onStatusProbe, bindSources };
