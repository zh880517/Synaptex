import { state } from './state.js';

// ---------------------------------------------------------------------------
// DOM 原语（只 textContent / createElement）
// ---------------------------------------------------------------------------

function byId(id) {
  return document.getElementById(id);
}

function el(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clear(node) {
  if (node) node.replaceChildren();
}

function setValue(id, value) {
  var node = byId(id);
  if (!node) return;
  var text = value === undefined || value === null ? '' : String(value);
  if (node.tagName === 'SELECT') {
    ensureOption(node, text);
    node.value = text;
    return;
  }
  node.value = text;
}

function ensureOption(select, value) {
  if (value === '') return;
  for (var i = 0; i < select.options.length; i += 1) {
    if (select.options[i].value === value) return;
  }
  select.append(el('option', null, value));
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '-';
  var totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return totalSeconds + ' 秒';
  var minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return minutes + ' 分 ' + (totalSeconds % 60) + ' 秒';
  var hours = Math.floor(minutes / 60);
  return hours + ' 时 ' + (minutes % 60) + ' 分';
}

function formatMs(value) {
  return typeof value === 'number' && isFinite(value) ? value + ' ms' : '-';
}

function formValue(id) {
  var node = byId(id);
  return node && typeof node.value === 'string' ? node.value.trim() : '';
}

/** 任一弹框仍打开时保持滚动锁；关闭内层接入弹框不能解除外层设置弹框的锁。 */
function syncModalOpenClass() {
  var settings = byId('settings-dialog');
  var agent = byId('agent-dialog');
  var project = byId('project-dialog');
  var open = byId('status-dialog')?.open || project?.open || (settings && settings.open === true) || (agent && agent.open === true);
  if (open) document.body.classList.add('syn-modal-open');
  else document.body.classList.remove('syn-modal-open');
}

// ---------------------------------------------------------------------------
// 提示 / 字段级错误 / 忙碌状态
// ---------------------------------------------------------------------------

var inFlight = 0;

function syncBusy() {
  var busy = inFlight > 0;
  var buttons = document.querySelectorAll('button');
  for (var i = 0; i < buttons.length; i += 1) {
    var button = buttons[i];
    // 仅恢复本次请求临时禁用的按钮。不存在的日志文件等控件保持原有状态。
    if (busy && !button.disabled) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
    } else if (!busy && button.hasAttribute('aria-busy')) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
  // 总体忙碌状态解除后，各分区仍需按自身加载结果控制写入按钮。
  if (!busy) {
    applyRebuildButtonState();
    syncMemoryControls(state.memory);
    for (const [id, view] of [
      ['workspaces-save', state.workspaces], ['sources-save', state.sources],
      ['embedding-save', state.embedding], ['embedding-test', state.embedding],
      ['embedding-rebuild', state.embedding], ['retrieval-save', state.embedding],
      ['llm-save', state.llm], ['llm-clear', state.llm],
    ]) {
      const button = byId(id);
      if (button) button.disabled = !view;
    }
  }
}

/** running 时禁用「重建索引」按钮（plan §8.3-7）；`syncBusy()` 结束后会再应用一次（F2）。 */
function applyRebuildButtonState() {
  var button = byId('sources-rebuild');
  if (!button) return;
  var running = inFlight > 0 || !!(state.rebuild && state.rebuild.state === 'running');
  button.disabled = running;
  byId('sources-index-rows')?.querySelectorAll('button').forEach(item => { item.disabled = running; });
}

async function request(task) {
  inFlight += 1;
  syncBusy();
  try {
    return await task();
  } finally {
    inFlight -= 1;
    syncBusy();
  }
}

function noticeHosts() {
  if (byId('status-dialog')?.open) return [byId('flash-status')];
  if (byId('agent-dialog')?.open) return [byId('flash-agent')];
  if (byId('settings-dialog')?.open) return [byId('flash-dialog')];
  if (!byId('overview').hidden) {
    if (document.querySelector('#shared-library .overview-editor:not([hidden])')) return [byId('flash-knowledge')];
    if (!byId('project-mcp').hidden && !byId('mcp').hidden) return [byId('flash-mcp')];
  }
  return [byId('flash')];
}

function noticeItem(kind, text) {
  var hosts = noticeHosts();
  var items = [];
  for (var i = 0; i < hosts.length; i += 1) {
    var li = el('li', 'syn-' + kind, text);
    hosts[i].append(li);
    hosts[i].hidden = false;
    if (hosts[i].id === 'flash-knowledge' || hosts[i].id === 'flash-mcp') {
      hosts[i].scrollIntoView({ block: 'nearest' });
    }
    items.push(li);
  }
  return items;
}

function notice(kind, lines) {
  clearNotices();
  var items = Array.isArray(lines) ? lines : [lines];
  for (var i = 0; i < items.length; i += 1) {
    if (items[i] === undefined || items[i] === null || items[i] === '') continue;
    noticeItem(kind, String(items[i]));
  }
}

function noticeAction(kind, lines, label, action) {
  clearNotices();
  var items = Array.isArray(lines) ? lines : [lines];
  for (var i = 0; i < items.length; i += 1) {
    if (items[i] === undefined || items[i] === null || items[i] === '') continue;
    noticeItem(kind, String(items[i]));
  }
  var hosts = noticeHosts();
  for (var h = 0; h < hosts.length; h += 1) {
    var last = hosts[h].lastElementChild;
    if (!last) continue;
    var button = el('button', 'syn-btn syn-btn-ghost syn-btn-small', label);
    button.type = 'button';
    button.addEventListener('click', function () {
      action();
    });
    last.append(' ');
    last.append(button);
  }
}

function clearNotices() {
  var hosts = noticeHosts();
  for (var i = 0; i < hosts.length; i += 1) {
    clear(hosts[i]);
    hosts[i].hidden = true;
  }
}

function clearFieldErrors() {
  var errors = document.querySelectorAll('.syn-field-error');
  for (var i = 0; i < errors.length; i += 1) errors[i].remove();
  var invalid = document.querySelectorAll('[aria-invalid="true"]');
  for (var j = 0; j < invalid.length; j += 1) invalid[j].removeAttribute('aria-invalid');
}

/**
 * 字段级错误：先对 `[data-field]` 建一次 `path → element`（null 原型，避免 `__proto__` 等键命中
 * Object 原型），再按 `field.path` 精确取值 —— **不**把服务端字符串拼进选择器（F7：
 * `a"b` 这类未知键会让 `querySelector` 抛 SyntaxError，整段错误提示失效）。
 */
function fieldErrors(fields) {
  clearFieldErrors();
  if (!Array.isArray(fields)) return;
  var nodes = document.querySelectorAll('[data-field]');
  var targets = Object.create(null);
  for (var t = 0; t < nodes.length; t += 1) {
    var key = nodes[t].getAttribute('data-field');
    if (typeof key === 'string' && key !== '') targets[key] = nodes[t];
  }
  for (var i = 0; i < fields.length; i += 1) {
    var field = fields[i];
    if (!field || typeof field.path !== 'string') continue;
    var target = targets[field.path];
    if (!target || typeof target.setAttribute !== 'function') continue;
    const details = target.closest?.('details');
    if (details) details.open = true;
    target.setAttribute('aria-invalid', 'true');
    var message = el('p', 'syn-field-error', field.message);
    target.insertAdjacentElement('afterend', message);
  }
}

let requestRefresh;
function bindRefresh(refresh) {
  requestRefresh = refresh;
}

function showRequestError(err) {
  var lines = [err && err.message ? err.message : '请求失败'];
  if (err && Array.isArray(err.fields) && err.fields.length > 0) {
    for (var i = 0; i < err.fields.length; i += 1) {
      var field = err.fields[i] || {};
      var path = typeof field.path === 'string' && field.path !== '' ? field.path + '：' : '';
      lines.push('· ' + path + String(field.message === undefined ? '' : field.message));
    }
    fieldErrors(err.fields);
  }
  if (err && err.status === 409) {
    // 409 EBUSY（已有重建在跑）不是「配置被改」，不给误导性的「刷新后重试」（P3 F3）。
    if (err.code !== 'EBUSY') lines.push('配置已被其它页面或进程修改，请刷新后重试。');
    noticeAction('warn', lines, '刷新', function () {
      void requestRefresh();
    });
    return;
  }
  notice('error', lines);
}

function confirmAction(text) {
  return window.confirm(text);
}

function keyStateText(configured, source) {
  var where = source === 'dpapi' ? '本地加密存储（DPAPI）' : source === 'env' ? '环境变量' : '无';
  return (configured ? '已配置' : '未配置') + ' · 来源：' + where;
}

function appendKv(dl, label, value) {
  dl.append(el('dt', null, label));
  dl.append(el('dd', null, value === undefined || value === null || value === '' ? '-' : String(value)));
}

function codeNode(text) {
  return el('code', 'syn-code', text === undefined || text === null || text === '' ? '-' : String(text));
}

function appendKvCode(dl, label, value, options) {
  var dd = el('dd');
  dd.append(codeNode(value));
  if (options && options.copy && value) {
    var button = el('button', 'syn-btn syn-btn-ghost syn-btn-small', '复制');
    button.type = 'button';
    button.addEventListener('click', function () {
      copyText(String(value));
    });
    dd.append(' ', button);
  }
  dl.append(el('dt', null, label));
  dl.append(dd);
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function () {
      notice('ok', ['已复制。']);
    }, function () {
      notice('warn', ['无法访问剪贴板，请手动复制。']);
    });
  }
}

function renderIndexRows(tbodyId, bySource) {
  var tbody = byId(tbodyId);
  if (!tbody) return;
  clear(tbody);
  var rows = Array.isArray(bySource) ? bySource : [];
  if (rows.length === 0) {
    var empty = el('tr');
    var cell = el('td', null, '暂无索引数据');
    cell.colSpan = 5;
    empty.append(cell);
    tbody.append(empty);
    return;
  }
  for (var i = 0; i < rows.length; i += 1) {
    var row = rows[i] || {};
    var tr = el('tr');
    tr.append(el('td', null, row.id));
    var configured = el('td', null, row.configured === false ? '待清理' : (row.enabled === false ? '已停用' : '已配置'));
    if (row.configured === false) configured.append(' ', el('span', 'syn-badge', '孤儿'));
    tr.append(configured);
    tr.append(el('td', null, row.indexed ? '已索引' : '未索引'));
    tr.append(el('td', null, String(row.documents === undefined ? 0 : row.documents)));
    tr.append(el('td', null, String(row.sections === undefined ? 0 : row.sections)));
    tbody.append(tr);
  }
}

function renderWarnings(listId, warnings) {
  var host = byId(listId);
  if (!host) return;
  clear(host);
  var items = Array.isArray(warnings) ? warnings : [];
  for (var i = 0; i < items.length; i += 1) {
    host.append(el('li', 'syn-warn', String(items[i])));
  }
  host.hidden = items.length === 0;
}

/** 往指定错误容器写文案（`''` = 清空并隐藏）。日志/备份各用各的容器。 */
function setBlockError(id, message) {
  var host = byId(id);
  if (!host) return;
  if (message === '') {
    host.textContent = '';
    host.hidden = true;
    return;
  }
  host.textContent = String(message);
  host.hidden = false;
}

/** 完成时间本地化（`finishedAt` 是 ISO 串；解析失败就原样显示，不吞信息）。 */
function formatLocalTime(value) {
  if (value === undefined || value === null || value === '') return '-';
  var at = new Date(String(value));
  if (isNaN(at.getTime())) return String(value);
  try {
    return at.toLocaleString();
  } catch (err) {
    return String(value);
  }
}

/**
 * 「只能从备份恢复」的不可用状态：文件**存在但不可解析**（坏 JSON / 形状非法）。
 * 这两种状态 apply 会 409（不覆盖用户数据），恢复是唯一补救路径；缺文件/不可读则仍全禁用（无备份可恢复）。
 */
function memoryRestorable(view) {
  if (view === null || view === undefined) return false;
  if (view.available === true) return true;
  return view.reason === 'invalid-json' || view.reason === 'invalid-shape';
}

function syncMemoryControls(view) {
  var available = view !== null && view !== undefined && view.available === true;
  var restorable = memoryRestorable(view);
  // 应用与开关只在可读时启用；恢复在「可读」或「存在但不可解析」时启用。
  var applyIds = ['memory-apply', 'memory-query-on', 'memory-query-off'];
  for (var i = 0; i < applyIds.length; i += 1) {
    var node = byId(applyIds[i]);
    if (node) node.disabled = !available;
  }
  var restore = byId('memory-restore');
  if (restore) restore.disabled = !restorable;
}

export {
  byId, el, clear, formatMs, syncModalOpenClass, request, copyText, formatDuration,
  keyStateText, appendKv, appendKvCode, renderIndexRows, renderWarnings, setBlockError,
  formatLocalTime, setValue, formValue, notice, clearFieldErrors, showRequestError,
  confirmAction, applyRebuildButtonState, clearNotices, noticeAction, requestRefresh,
  memoryRestorable, syncMemoryControls, bindRefresh,
};
