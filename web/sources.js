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
  if (label) label.textContent = local ? '本机目录绝对路径' : '知识库 URI';
  if (root) root.placeholder = local ? 'D:\\Knowledge\\docs' : 'viking://resources/mlbb/battle';
}

function toggleSourcesMode() {
  byId('sources-test').hidden = state.mode === 'multi';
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
  const group = el('fieldset', 'source-entry');
  group.append(el('legend', null, '来源 ' + (index + 1)));
  const fields = el('div', 'form-grid');
  function field(key, label, control = rowField(row, key)) {
    const wrapper = el('div', 'syn-field');
    const caption = el('label', null, label);
    control.id = 'source-' + index + '-' + key;
    caption.htmlFor = control.id;
    control.setAttribute('data-field', 'sources[' + index + '].' + key);
    wrapper.append(caption, control);
    fields.append(wrapper);
    return control;
  }
  function choice(values, current) {
    const select = el('select');
    for (const [value, text] of values) {
      const option = el('option', null, text);
      option.value = value;
      select.append(option);
    }
    select.value = current;
    return select;
  }
  const local = row.baseUrl === markdownUrl;
  const type = field('type', '类型', choice([['markdown', '本地 Markdown'], ['remote', 'OpenViking']], local ? 'markdown' : 'remote'));
  type.addEventListener('change', () => {
    switchType(row, type.value === 'markdown');
    renderRows();
    byId(type.id).focus();
  });
  field('id', '来源 ID');
  if (!local) field('baseUrl', '服务地址', rowField(row, 'baseUrl', 'url')).placeholder = 'http://127.0.0.1:1933';
  field('kbUri', local ? '本机目录绝对路径' : '知识库 URI').placeholder = local ? 'D:\\Knowledge\\docs' : 'viking://resources/…';
  field('project', '项目名');
  const scope = field('scope', '检索范围', choice([['project', '指定项目'], ['global', '跨项目共享']], row.scope));
  scope.addEventListener('change', () => {
    row.scope = scope.value;
    renderDefaultProject();
  });
  const actions = el('div', 'syn-actions');
  const enabled = el('input');
  enabled.type = 'checkbox';
  enabled.checked = row.enabled !== false;
  enabled.addEventListener('change', () => {
    row.enabled = enabled.checked;
    renderDefaultProject();
  });
  const label = el('label', 'syn-inline');
  label.append(enabled, '启用');
  const test = el('button', 'syn-btn syn-btn-ghost syn-btn-small', '测试连接');
  test.type = 'button';
  test.addEventListener('click', () => testRow(row));
  const remove = el('button', 'syn-btn syn-btn-danger syn-btn-small', '删除');
  remove.type = 'button';
  remove.addEventListener('click', () => {
    if (!confirmAction('删除源 ' + (row.id || '(未命名)') + '？保存后生效，旧数据在重建时清理。')) return;
    state.rows.splice(index, 1);
    if (state.rows.length === 0) state.rows.push(blankSource());
    renderRows();
  });
  actions.append(label, test, remove);
  group.append(fields, actions);
  return group;
}

function renderSourceIndex(view) {
  const index = view.index;
  const count = view.sources.filter(source => source.enabled !== false).length;
  const totals = index?.built ? index.total.documents + ' 篇文档 · ' + index.total.sections + ' 个章节' : '尚未建库';
  byId('source-summary').textContent = count + ' 个启用来源 · ' + totals + (view.warnings?.length ? ' · 有告警' : '');
  const rows = index?.bySource || [];
  renderIndexRows('sources-index-rows', rows);
  renderWarnings('sources-warnings', view.warnings);
  const multi = view.mode === 'multi';
  byId('source-actions').hidden = !multi;
  if (!multi) return;
  const body = byId('sources-index-rows');
  if (!rows.length) body.firstChild.firstChild.colSpan = 6;
  rows.forEach((row, i) => {
    const cell = el('td');
    if (row.enabled && row.configured) {
      const button = el('button', 'syn-btn syn-btn-ghost syn-btn-small', '重建此源');
      button.type = 'button';
      button.disabled = state.rebuild?.state === 'running';
      button.addEventListener('click', () => onRebuildRow(row));
      cell.append(button);
    }
    body.rows[i].append(cell);
  });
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
  if (!view) {
    byId('source-summary').textContent = '全局知识源读取失败，请刷新页面重试。';
    return;
  }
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
  renderSourceIndex(view);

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
  if (!confirmAction('替换全局知识源配置？这会影响所有使用全局库的检索，不修改工作区文档。')) return;
  await request(async function () {
    try {
      var result = await api('PUT', '/api/settings/sources', sourcesSaveBody());
      await syncConfigSave(result);
      if (result && result.view) state.sources = result.view;
      renderSources();
      state.overview = await api('GET', '/api/settings/overview');
      renderStatus();
      var lines = [result && result.noop ? '全局来源未变更。' : '已保存全局来源。'];
      if (result && result.requiresIndexRebuild) {
        lines.push('请到「索引管理」重建全局索引。');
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
    notice('warn', [row.baseUrl === markdownUrl ? '请填写本机目录绝对路径。' : '请填写服务地址和知识库 URI。']);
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

function onSourcesTest() {
  return testRow({ id: '单源', baseUrl: formValue('source-base-url'), kbUri: formValue('source-kb-uri') });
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
    // 重建只更新已保存的索引快照，保留正在编辑的来源和映射。
    const view = await api('GET', '/api/settings/sources');
    renderSourceIndex(view);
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
      byId('source-' + (state.rows.length - 1) + '-id').focus();
    });
  }
  var local = byId('sources-add-local');
  if (local) {
    local.addEventListener('click', function () {
      state.rows.push(blankSource(true));
      renderRows();
      byId('source-' + (state.rows.length - 1) + '-id').focus();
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
