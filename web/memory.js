import { state } from './state.js';
import { describeError, api } from './api.js';
import {
  byId, el, clear, request, notice, noticeAction, clearNotices, requestRefresh,
  showRequestError, confirmAction, appendKv, appendKvCode, renderWarnings, memoryRestorable,
  syncMemoryControls,
} from './ui.js';
import { reloadOverviewAndSources } from './sources.js';

// ---------------------------------------------------------------------------
// 记忆查询开关区块（P2 S5）：只读文件层解析值；写入/恢复都先备份
// ---------------------------------------------------------------------------

/** 四键固定顺序（与 `src/settings/openviking-memory.ts` 的 QUERY_KNOBS 一致）。 */
var MEMORY_KNOBS = ['mcpEnabled', 'autoRecall', 'noAutoInject', 'sessionHistoryPointer'];
/** 只展示、永不写的采集键（顺序与 READONLY_KNOBS 一致）。 */
var MEMORY_READONLY = ['enabled', 'autoCapture'];

var MEMORY_KNOB_LABELS = {
  mcpEnabled: 'mcpEnabled（MCP 查询工具 + skills）',
  autoRecall: 'autoRecall（自动召回）',
  noAutoInject: 'noAutoInject（禁用 profile 注入）',
  sessionHistoryPointer: 'sessionHistoryPointer（会话历史指针）',
  enabled: 'enabled（采集开关）',
  autoCapture: 'autoCapture（自动采集）'
};

var MEMORY_SOURCE_LABELS = {
  'plugin.dsh': 'plugin.dsh（本文件，DSH 专用）',
  'plugin': 'plugin（共享层）',
  'default': '插件默认值'
};

var MEMORY_REASON_LABELS = {
  missing: '配置文件不存在：请先完成 OpenViking 连接配置（本页不会创建该文件）',
  unreadable: '配置文件不可读：请检查文件权限',
  'invalid-json': '配置文件不是合法 JSON：为避免覆盖，未做任何修改',
  'invalid-shape': '配置文件结构异常（plugin / plugin.dsh 不是对象）：未做任何修改'
};

function memoryError(text) {
  var node = byId('memory-error');
  if (!node) return;
  node.textContent = text === undefined || text === null ? '' : String(text);
  node.hidden = node.textContent === '';
}

function memoryRow(tbody, key, entry) {
  var value = entry || {};
  var tr = el('tr');
  tr.append(el('td', null, MEMORY_KNOB_LABELS[key] || key));
  tr.append(el('td', null, value.value === true ? '开' : value.value === false ? '关' : '未知'));
  tr.append(el('td', null, MEMORY_SOURCE_LABELS[value.source] || String(value.source === undefined ? '-' : value.source)));
  tbody.append(tr);
}

function memoryQueryText(queryAccess) {
  if (queryAccess === 'on') return '开（on）';
  if (queryAccess === 'off') return '关（off）';
  if (queryAccess === 'mixed') return '混合（mixed：四键不一致）';
  return '未知（不可用）';
}

function memoryPluginText(plugin) {
  var info = plugin || {};
  if (info.installed === true) {
    var profiles = Array.isArray(info.profiles) ? info.profiles.join(' / ') : '';
    var version = info.version ? ' · 版本 ' + String(info.version) : '';
    return '已安装（profile：' + (profiles === '' ? '-' : profiles) + version + '）';
  }
  return '未检测到（本开关在没有该插件的机器上不会生效）';
}

function renderMemory() {
  var view = state.memory;
  var kv = byId('memory-kv');
  if (kv) clear(kv);
  var knobsBody = byId('memory-knobs');
  if (knobsBody) clear(knobsBody);
  var readonlyBody = byId('memory-readonly');
  if (readonlyBody) clear(readonlyBody);
  var select = byId('memory-backups');
  if (select) clear(select);

  byId('memory-controls').hidden = !view?.available;
  byId('memory-recovery').hidden = !memoryRestorable(view);
  if (!view) return;

  if (kv) {
    appendKv(kv, '插件', memoryPluginText(view.plugin));
    appendKvCode(kv, '配置文件', view.displayPath, { copy: true });
    appendKv(kv, '文件状态', view.available === true
      ? '可读（' + String(view.sizeBytes === undefined ? 0 : view.sizeBytes) + ' B）'
      : (MEMORY_REASON_LABELS[view.reason] || String(view.reason === null ? '不可用' : view.reason)));
    appendKv(kv, '当前查询开关', memoryQueryText(view.queryAccess));
  }

  var available = view.available === true;
  if (knobsBody) {
    var knobs = available && view.knobs ? view.knobs : {};
    for (var i = 0; i < MEMORY_KNOBS.length; i += 1) memoryRow(knobsBody, MEMORY_KNOBS[i], knobs[MEMORY_KNOBS[i]]);
  }
  if (readonlyBody) {
    var readonly = available && view.readOnly ? view.readOnly : {};
    for (var j = 0; j < MEMORY_READONLY.length; j += 1) {
      memoryRow(readonlyBody, MEMORY_READONLY[j], readonly[MEMORY_READONLY[j]]);
    }
  }

  var onRadio = byId('memory-query-on');
  var offRadio = byId('memory-query-off');
  if (onRadio) onRadio.checked = view.queryAccess === 'on';
  if (offRadio) offRadio.checked = view.queryAccess === 'off';

  if (select) {
    var backups = Array.isArray(view.backups) ? view.backups : [];
    if (backups.length === 0) {
      var empty = el('option', null, '（暂无备份）');
      empty.value = '';
      select.append(empty);
    }
    // 最新在前：备份列表在服务端按 mtime 升序，这里倒序展示。
    for (var k = backups.length - 1; k >= 0; k -= 1) {
      var backup = backups[k] || {};
      var option = el('option', null, String(backup.name) + ' · ' + String(backup.sizeBytes === undefined ? 0 : backup.sizeBytes) + ' B');
      option.value = String(backup.name);
      select.append(option);
    }
  }

  renderWarnings('memory-warnings', view.warnings);
  syncMemoryControls(view);
  if (available) {
    memoryError('');
  } else if (memoryRestorable(view)) {
    memoryError('配置文件不可解析：只能从备份恢复（应用与开关已禁用）。');
  }
}

function memoryFailureLines(err) {
  var lines = [err && err.message ? err.message : '请求失败'];
  if (err && Array.isArray(err.fields)) {
    for (var i = 0; i < err.fields.length; i += 1) {
      var field = err.fields[i] || {};
      var path = typeof field.path === 'string' && field.path !== '' ? field.path + '：' : '';
      lines.push('· ' + path + String(field.message === undefined ? '' : field.message));
    }
  }
  return lines;
}

async function onMemoryApply() {
  clearNotices();
  memoryError('');
  var view = state.memory;
  if (!view || view.available !== true) {
    memoryError('记忆查询设置当前不可用：请先完成 OpenViking 连接配置。');
    return;
  }
  var onRadio = byId('memory-query-on');
  var target = onRadio && onRadio.checked ? 'on' : 'off';
  var label = target === 'on' ? '开' : '关';
  if (!confirmAction('将把 OpenViking 记忆查询切换为「' + label + '」，并写入 ' + String(view.displayPath)
    + '（会先备份）。重启 DSH 后生效。继续？')) return;
  await request(async function () {
    try {
      var result = await api('POST', '/api/settings/openviking-memory', {
        queryAccess: target,
        expectedDigest: view.digest
      });
      if (result && result.view) state.memory = result.view;
      renderMemory();
      var lines = ['已写入记忆查询开关：' + label + '（4 个键）。'];
      if (result && result.backupPath) {
        var parts = String(result.backupPath).split(/[\\/]/);
        lines.push('备份：' + String(parts[parts.length - 1]));
      }
      if (result && result.noop === true) lines.push('（与当前值一致，未改写文件）');
      lines.push('重启 DSH 后生效（本工具不会自动重启）。');
      notice('ok', lines);
      var hint = byId('memory-restart-hint');
      if (hint) hint.hidden = false;
      await reloadOverviewAndSources();
    } catch (err) {
      var message = describeError(err);
      if (err && err.status === 409) {
        memoryError('未写入：配置文件已被其它程序修改（409）。请刷新后重试。');
        noticeAction('warn', memoryFailureLines(err), '刷新', function () { void requestRefresh(); });
        return;
      }
      if (err && err.status === 503) {
        memoryError('不可用（503）：' + message);
        notice('error', ['记忆查询设置不可用：请先完成 OpenViking 连接配置。']);
        return;
      }
      memoryError(message);
      showRequestError(err);
    }
  });
}

async function onMemoryRestore() {
  clearNotices();
  memoryError('');
  var view = state.memory;
  // F9：坏 JSON/形状非法时仍允许恢复（唯一补救路径）；缺文件/不可读才拒绝。
  if (!view || !memoryRestorable(view)) {
    memoryError('记忆查询设置当前不可用：请先完成 OpenViking 连接配置。');
    return;
  }
  var select = byId('memory-backups');
  var name = select ? String(select.value || '') : '';
  if (name === '') {
    notice('warn', ['没有可恢复的备份：应用一次后会生成备份。']);
    return;
  }
  if (!confirmAction('把 ' + String(view.displayPath) + ' 整份恢复到备份 ' + name
    + '（同时恢复连接字段，如有）？恢复前会先备份当前状态；若该备份会改变采集开关（enabled/autoCapture）将被拒绝。')) return;
  await request(async function () {
    try {
      var result = await api('POST', '/api/settings/openviking-memory/restore', {
        name: name,
        expectedDigest: view.digest
      });
      if (result && result.view) state.memory = result.view;
      renderMemory();
      var lines = ['已从备份恢复：' + String(result && result.restoredFrom ? result.restoredFrom : name) + '。'];
      if (result && result.backupPath) {
        var parts = String(result.backupPath).split(/[\\/]/);
        lines.push('恢复前状态已备份：' + String(parts[parts.length - 1]));
      }
      lines.push('重启 DSH 后生效（本工具不会自动重启）。');
      notice('ok', lines);
      var hint = byId('memory-restart-hint');
      if (hint) hint.hidden = false;
      await reloadOverviewAndSources();
    } catch (err) {
      var message = describeError(err);
      if (err && err.status === 409) {
        memoryError('未恢复：配置文件已被其它程序修改（409）。请刷新后重试。');
        noticeAction('warn', memoryFailureLines(err), '刷新', function () { void requestRefresh(); });
        return;
      }
      memoryError(message);
      showRequestError(err);
    }
  });
}

async function onMemoryRefresh() {
  memoryError('');
  await request(async function () {
    try {
      state.memory = await api('GET', '/api/settings/openviking-memory');
      renderMemory();
    } catch (err) {
      memoryError(describeError(err));
    }
  });
}

function bindMemory() {
  byId('memory').addEventListener('toggle', event => {
    if (event.target.open && !state.memory) void onMemoryRefresh();
  });
  var memoryApply = byId('memory-apply');
  if (memoryApply) memoryApply.addEventListener('click', function () { void onMemoryApply(); });
  var memoryRestore = byId('memory-restore');
  if (memoryRestore) memoryRestore.addEventListener('click', function () { void onMemoryRestore(); });
  var memoryRefresh = byId('memory-refresh');
  if (memoryRefresh) memoryRefresh.addEventListener('click', function () { void onMemoryRefresh(); });
}

export { onMemoryRefresh, bindMemory };
