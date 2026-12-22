import { state } from './state.js';
import { describeError, api } from './api.js';
import {
  byId, el, clear, request, appendKv, appendKvCode, renderWarnings, setBlockError,
  formatLocalTime,
} from './ui.js';

/** 区块 4：日志/诊断 —— 路径 + 环形缓冲尾部 + 托盘文件 + 导出 + 备份（P4-D）。 */
function renderLogs(view) {
  var dl = byId('logs-kv');
  if (!dl) return;
  clear(dl);
  if (!view || !view.paths) {
    appendKv(dl, '状态', '未加载');
    return;
  }
  appendKvCode(dl, '日志目录', view.paths.logs, { copy: true });
  appendKvCode(dl, '配置文件', view.paths.config, { copy: true });
  appendKvCode(dl, '索引库', view.paths.index, { copy: true });
  appendKvCode(dl, 'DSH profile', view.paths.dshProfile, { copy: true });
}

// ---------------------------------------------------------------------------
// 日志面板（P4-D）：环形缓冲尾部 / 托盘文件 / 配置导出 / 备份
// ---------------------------------------------------------------------------

/** 日志区块与备份区块的**独立**错误状态（F1：一路成功不得清掉另一路的失败）。 */
var logsError = '';
var backupsError = '';

/**
 * 合并一次「某一路只读请求」的结果到该路错误状态（纯函数，供 `node:vm` 单测）：
 * - `ok === null`：本次没刷新这一路 → 保持原值（关键：另一路的成功不得把它清空）；
 * - `ok === true`：只清**自己**；
 * - `ok === false`：写入自己的错误，不触碰另一路。
 */
function mergeBlockError(previous, ok, message) {
  if (ok === null) return typeof previous === 'string' ? previous : '';
  return ok === true ? '' : String(message);
}

/** 空态只在「本次成功且确实 0 条」时显示（失败时绝不能出现「暂无…」，F1）。 */
function shouldShowEmpty(ok, count) {
  return ok === true && count === 0;
}

/** 字节数可读化（F2）：非法/负数 → `—`；`0` → `0 B`；KB/MB 保留 1 位（向下取整，1MiB-1 = 1023.9 KB）。 */
function formatBytes(value) {
  if (typeof value !== 'number' || !isFinite(value) || value < 0) return '—';
  var size = value;
  if (size === 0) return '0 B';
  if (size < 1024) return String(size) + ' B';
  if (size < 1024 * 1024) return (Math.floor((size / 1024) * 10) / 10).toFixed(1) + ' KB';
  return (Math.floor((size / (1024 * 1024)) * 10) / 10).toFixed(1) + ' MB';
}

/** 环形缓冲视图：逐条 textContent（`at` / `level` 通道 / `message`），外加空态/截断/告警。 */
function renderLogPanel(view) {
  var lines = byId('logs-lines');
  var meta = byId('logs-meta');
  var empty = byId('logs-empty');
  if (lines) clear(lines);
  var current = view || state.logs;
  if (!current) {
    if (meta) meta.textContent = '未加载。';
    if (empty) empty.hidden = true;
    // F1：失败/未加载时必须清旧告警，不能与错误提示并存。
    renderWarnings('logs-warnings', []);
    return;
  }
  var items = Array.isArray(current.lines) ? current.lines : [];
  if (lines) {
    for (var i = 0; i < items.length; i += 1) {
      var entry = items[i] || {};
      var li = el('li', 'syn-log-line');
      li.append(el('span', 'syn-log-time', formatLocalTime(entry.at)));
      li.append(el('span', 'syn-log-level syn-log-level-' + String(entry.level === 'error' ? 'error' : 'info'), String(entry.level)));
      li.append(el('span', 'syn-log-text', String(entry.message)));
      lines.append(li);
    }
  }
  if (empty) empty.hidden = items.length > 0;
  if (meta) {
    var parts = ['共 ' + String(current.total === undefined ? 0 : current.total) + ' 条'];
    if (current.dropped > 0) parts.push('已丢弃更早 ' + String(current.dropped) + ' 条');
    if (current.truncated) parts.push('已截断（只显示最近 ' + String(current.limit) + ' 条）');
    parts.push('日志目录：' + (Array.isArray(current.files) && current.files.length > 0 ? '已探测' : '未知'));
    meta.textContent = parts.join(' · ');
  }
  renderWarnings('logs-warnings', current.warnings);
}

/** 托盘文件表：不存在的文件禁用「查看尾部」按钮。 */
function renderLogFileRows(view) {
  var tbody = byId('logs-file-rows');
  if (!tbody) return;
  clear(tbody);
  var current = view || state.logs;
  var files = current && Array.isArray(current.files) ? current.files : [];
  if (files.length === 0) {
    var emptyRow = el('tr');
    var emptyCell = el('td', null, '未加载或未探测到日志目录');
    emptyCell.colSpan = 4;
    emptyRow.append(emptyCell);
    tbody.append(emptyRow);
    return;
  }
  for (var i = 0; i < files.length; i += 1) {
    var file = files[i] || {};
    var tr = el('tr');
    tr.append(el('td', null, String(file.name)));
    tr.append(el('td', null, file.exists ? '存在' : '不存在'));
    tr.append(el('td', null, file.exists ? formatBytes(file.sizeBytes) : '-'));
    var action = el('td');
    var button = el('button', 'syn-btn syn-btn-ghost syn-btn-small', '查看尾部');
    button.type = 'button';
    button.disabled = !file.exists;
    button.addEventListener('click', function (name) {
      return function () {
        void onFileTail(name);
      };
    }(String(file.name)));
    action.append(button);
    tr.append(action);
    tbody.append(tr);
  }
}

/** 文件尾部视图：逐行 textContent（后端已清洗/截断）；`null` = 清空并**隐藏**（不与错误态并存）。 */
function renderLogTail(view) {
  var host = byId('logs-file-tail');
  if (!host) return;
  clear(host);
  if (!view) {
    // F5：列表读取失败/未加载时，陈旧尾部不能与错误提示并存。
    host.hidden = true;
    return;
  }
  host.hidden = false;
  var lines = Array.isArray(view.lines) ? view.lines : [];
  for (var i = 0; i < lines.length; i += 1) host.append(el('li', 'syn-log-line', String(lines[i])));
  if (lines.length === 0) {
    host.append(el('li', 'syn-hint', view.exists === false ? '文件不存在。' : '（没有可显示的尾部行）'));
  }
  if (view.truncated) host.append(el('li', 'syn-hint', '仅显示最后 64KB / 最多 200 行。'));
  if (Array.isArray(view.warnings)) {
    for (var j = 0; j < view.warnings.length; j += 1) {
      host.append(el('li', 'syn-warn', String(view.warnings[j])));
    }
  }
}

/**
 * 备份表：时间本地化 + 可读大小 + `<a download>` 直连（不 fetch、不拼 HTML）。
 * `list === null` 表示**本次读取失败**：清空旧行且**不显示空态**（F1：空态只属于「成功且 0 条」）。
 */
function renderBackupRows(list) {
  var tbody = byId('logs-backup-rows');
  var empty = byId('logs-backups-empty');
  if (!tbody) return;
  clear(tbody);
  if (list === null) {
    if (empty) empty.hidden = true;
    return;
  }
  var current = list === undefined ? state.backups : list;
  var items = Array.isArray(current) ? current : [];
  for (var i = 0; i < items.length; i += 1) {
    var item = items[i] || {};
    var name = String(item.name);
    var tr = el('tr');
    tr.append(el('td', null, name));
    tr.append(el('td', null, formatLocalTime(item.createdAt)));
    tr.append(el('td', null, formatBytes(item.size)));
    var action = el('td');
    var link = el('a', 'syn-btn syn-btn-ghost syn-btn-small', '下载');
    link.setAttribute('href', '/api/settings/backups/download?name=' + encodeURIComponent(name));
    link.setAttribute('download', name);
    action.append(link);
    tr.append(action);
    tbody.append(tr);
  }
  if (empty) empty.hidden = !shouldShowEmpty(true, items.length);
}

/** 两个只读字节：失败只落**自己的**区块错误，不污染全局提示、也不覆盖另一路。 */
async function reloadLogs() {
  try {
    state.logs = await api('GET', '/api/logs?limit=200');
    logsError = mergeBlockError(logsError, true, '');
    setBlockError('logs-error', logsError);
    renderLogPanel(state.logs);
    renderLogFileRows(state.logs);
    return true;
  } catch (err) {
    // 失败：清掉旧行/告警/元信息/已查看的文件尾部（不拿旧数据冒充当前），错误只写自己的容器。
    logsError = mergeBlockError(logsError, false, '日志读取失败：' + describeError(err));
    state.logs = null;
    renderLogPanel(null);
    renderLogFileRows(null);
    // F5：列表都读不到时，之前点开的托盘文件尾部同样是陈旧数据，一并清空并隐藏。
    state.logTail = null;
    renderLogTail(null);
    setBlockError('logs-error', logsError);
    return false;
  }
}

async function reloadBackups() {
  try {
    state.backups = await api('GET', '/api/settings/backups');
    backupsError = mergeBlockError(backupsError, true, '');
    setBlockError('logs-backups-error', backupsError);
    renderBackupRows(state.backups);
    return true;
  } catch (err) {
    backupsError = mergeBlockError(backupsError, false, '备份列表读取失败：' + describeError(err));
    state.backups = [];
    renderBackupRows(null);
    setBlockError('logs-backups-error', backupsError);
    return false;
  }
}

/** 刷新按钮：两个请求并发（`request` 只包一次，`syncBusy` 才正确）；两路结果各自独立落状态。 */
async function onLogsRefresh() {
  await request(async function () {
    await Promise.all([reloadLogs(), reloadBackups()]);
  });
}

/** 读某个托盘文件的尾部（`name` 走 encodeURIComponent，白名单由后端保证）。 */
async function onFileTail(name) {
  await request(async function () {
    try {
      var view = await api('GET', '/api/logs?source=file&name=' + encodeURIComponent(name) + '&limit=200');
      state.logTail = view;
      renderLogTail(view);
      logsError = mergeBlockError(logsError, true, '');
      setBlockError('logs-error', logsError);
    } catch (err) {
      logsError = mergeBlockError(logsError, false, '日志文件读取失败：' + describeError(err));
      state.logTail = null;
      renderLogTail(null);
      setBlockError('logs-error', logsError);
    }
  });
}

function bindLogs() {
  var logsRefresh = byId('logs-refresh');
  if (logsRefresh) logsRefresh.addEventListener('click', function () { void onLogsRefresh(); });
}

export { renderLogs, reloadBackups, reloadLogs, bindLogs };
