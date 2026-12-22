import { state } from './state.js';
import { describeError, api } from './api.js';
import {
  byId, el, clear, applyRebuildButtonState, request, notice, clearFieldErrors,
  showRequestError, confirmAction, appendKv, renderWarnings, formatLocalTime,
} from './ui.js';

/** 重建索引的页面等待上限（服务端 requestTimeout=300s；180s 留余量）。 */
var REBUILD_TIMEOUT_MS = 180000;
/** P3：重建进度轮询间隔（ms）与最大轮询次数（≈ 240s 上限，防挂死）。 */
var REBUILD_STATUS_POLL_MS = 1000;
var REBUILD_POLL_MAX_ATTEMPTS = 240;
/** P3：历史列表请求的 limit（服务端钳位 1..50，缺省 20）。 */
var REBUILD_HISTORY_LIMIT = 20;
/** P3：失败摘要最多展开的条数（与 `REBUILD_ERROR_MAX = 5` 一致）。 */
var REBUILD_ERROR_DISPLAY_MAX = 5;

// ---------------------------------------------------------------------------
// 重建进度 / 历史区块（P3 S5）：1s 轮询 + 只读历史
// ---------------------------------------------------------------------------

var rebuildPollTimer = null;
var rebuildPollAttempts = 0;
var rebuildPollInFlight = false;
/**
 * 轮询代次：`stopRebuildPolling()` 每调用一次就 +1。在飞 tick 回来时若代次已变，绝不再自调度
 * ——否则「停止」与「在飞 tick 的续排」会互相打架（F3 的竞态）。
 */
var rebuildPollGeneration = 0;
/**
 * `POST /api/index/rebuild` 是否仍在飞（F1）。在飞期间读到的 `succeeded/failed` 只可能是**上一次**
 * 运行的终态，不得据此停止轮询，否则点击后首个 tick 就会把本次重建的进度关掉。
 */
var rebuildRequestActive = false;

function isTerminalRebuild(state) {
  return state === 'succeeded' || state === 'failed';
}

/**
 * 终态是否应立即停止轮询（F1）：POST 在飞时（`requestActive === true`）读到终态也不停，
 * 继续轮询以捕获随后的 `running`；POST 返回后同一状态才视为本次结束。
 */
function shouldStopRebuildPolling(currentState, requestActive) {
  return requestActive !== true && isTerminalRebuild(currentState);
}

function stopRebuildPolling() {
  rebuildPollGeneration += 1;
  if (rebuildPollTimer !== null) {
    clearTimeout(rebuildPollTimer);
    rebuildPollTimer = null;
  }
}

function rebuildPhaseText(phase) {
  var labels = {
    idle: '空闲',
    starting: '启动中',
    building: '构建中',
    pruning: '清理未配置 source',
    finished: '已完成',
    failed: '失败'
  };
  return labels[phase] || String(phase === undefined || phase === null ? '未知' : phase);
}

function renderRebuild(status) {
  var kv = byId('rebuild-kv');
  if (kv) clear(kv);
  var text = byId('rebuild-status-text');
  var errorsHost = byId('rebuild-status-errors');
  if (!status) return;
  var totals = status.totals || {};
  if (kv) {
    appendKv(kv, '状态', String(status.state) + '（' + rebuildPhaseText(status.phase) + '）');
    appendKv(kv, '当前 source', status.currentSource === null || status.currentSource === undefined ? '-' : String(status.currentSource));
    appendKv(kv, '进度', status.progress === null || status.progress === undefined
      ? '-'
      : String(status.progress.done) + ' / ' + String(status.progress.total));
    appendKv(kv, '文档', 'total ' + String(totals.total === undefined ? 0 : totals.total)
      + ' / indexed ' + String(totals.indexed === undefined ? 0 : totals.indexed)
      + ' / skipped ' + String(totals.skipped === undefined ? 0 : totals.skipped)
      + ' / failed ' + String(totals.failed === undefined ? 0 : totals.failed));
    appendKv(kv, '耗时', status.elapsedMs === null || status.elapsedMs === undefined
      ? '-'
      : String(status.elapsedMs) + ' ms');
  }
  if (text) {
    if (status.state === 'running') {
      text.textContent = '重建进行中：' + rebuildPhaseText(status.phase)
        + (status.currentSource ? '（' + String(status.currentSource) + '）' : '') + '…';
    } else if (status.state === 'succeeded') {
      text.textContent = '上次重建成功 · ' + String(status.elapsedMs === undefined ? '-' : status.elapsedMs) + ' ms';
    } else if (status.state === 'failed') {
      text.textContent = '上次重建存在失败项（ok=' + String(status.ok === true ? 'true' : status.ok === false ? 'false' : 'null') + '）。';
    } else {
      text.textContent = '未在重建。';
    }
  }
  if (errorsHost) {
    clear(errorsHost);
    var errors = Array.isArray(status.errors) ? status.errors : [];
    for (var i = 0; i < errors.length; i += 1) errorsHost.append(el('li', 'syn-warn', String(errors[i])));
    errorsHost.hidden = errors.length === 0;
  }
  applyRebuildButtonState();
}

/** 历史行的「范围」列：`sourceId === null` = 全部启用源（`sourceCount` 个），否则单源。 */
function rebuildRangeText(item) {
  if (item.sourceId === null || item.sourceId === undefined) {
    return '全部启用源（' + String(item.sourceCount === undefined ? 0 : item.sourceCount) + '）';
  }
  return '单源：' + String(item.sourceId);
}

/** 失败摘要：首条常显 + 其余条数（≤ `REBUILD_ERROR_DISPLAY_MAX`）用 `<details>` 折叠。 */
function rebuildErrorsCell(errors) {
  var td = el('td');
  if (errors.length === 0) {
    td.textContent = '-';
    return td;
  }
  td.textContent = String(errors[0]);
  if (errors.length > 1) {
    var shown = Math.min(errors.length, REBUILD_ERROR_DISPLAY_MAX);
    var details = el('details');
    details.append(el('summary', 'syn-hint', '其余 ' + String(shown - 1) + ' 条'));
    var list = el('ul', 'syn-flash');
    for (var i = 1; i < shown; i += 1) list.append(el('li', 'syn-warn', String(errors[i])));
    details.append(list);
    td.append(' ', details);
  }
  return td;
}

function renderRebuildHistory(view) {
  var tbody = byId('rebuild-history-rows');
  var empty = byId('rebuild-history-empty');
  if (tbody) clear(tbody);
  if (!view) {
    // 读失败：清空旧行（不拿旧数据冒充当前），警告由调用方写进 `#rebuild-history-warnings`。
    if (empty) empty.hidden = true;
    renderWarnings('rebuild-history-warnings', []);
    return;
  }
  var items = Array.isArray(view.items) ? view.items : [];
  if (tbody) {
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i] || {};
      var totals = item.totals || {};
      var tr = el('tr');
      tr.append(el('td', null, formatLocalTime(item.finishedAt)));
      tr.append(el('td', null, String(item.elapsedMs === undefined ? 0 : item.elapsedMs) + ' ms'));
      tr.append(el('td', null, item.outcome === 'ok' ? '成功' : item.outcome === 'partial' ? '部分失败' : '失败'));
      tr.append(el('td', null, rebuildRangeText(item)));
      tr.append(el('td', null, String(totals.total === undefined ? 0 : totals.total)
        + ' / ' + String(totals.indexed === undefined ? 0 : totals.indexed)
        + ' / ' + String(totals.skipped === undefined ? 0 : totals.skipped)
        + ' / ' + String(totals.failed === undefined ? 0 : totals.failed)));
      tr.append(rebuildErrorsCell(Array.isArray(item.errors) ? item.errors : []));
      tbody.append(tr);
    }
  }
  if (empty) empty.hidden = items.length > 0;
  // F4：坏历史/跳过条目/上次写失败都以 warning 显示（design §4.6 的承诺）。
  renderWarnings('rebuild-history-warnings', view.warnings);
}

function setRebuildError(message) {
  var text = byId('rebuild-status-text');
  if (text) text.textContent = String(message);
}

async function refreshRebuildStatus() {
  try {
    var status = await api('GET', '/api/index/rebuild/status');
    state.rebuild = status;
    renderRebuild(status);
    return status;
  } catch (err) {
    setRebuildError('重建状态读取失败：' + describeError(err));
    return null;
  }
}

async function refreshRebuildHistory() {
  try {
    var view = await api('GET', '/api/index/rebuild/history?limit=' + String(REBUILD_HISTORY_LIMIT));
    state.rebuildHistory = view;
    renderRebuildHistory(view);
  } catch (err) {
    state.rebuildHistory = null;
    renderRebuildHistory(null);
    renderWarnings('rebuild-history-warnings', ['历史不可用：' + describeError(err)]);
    setRebuildError('重建历史读取失败：' + describeError(err));
  }
}

/** 一次轮询：返回 true = 继续；终态（且 POST 已返回）/读失败到上限/超上限 → false。 */
async function pollRebuildOnce() {
  if (rebuildPollInFlight) return true;
  rebuildPollInFlight = true;
  try {
    rebuildPollAttempts += 1;
    var status = await refreshRebuildStatus();
    if (status !== null && shouldStopRebuildPolling(status.state, rebuildRequestActive)) {
      stopRebuildPolling();
      await refreshRebuildHistory();
      return false;
    }
    if (status === null) {
      // 读失败：本区块已给文案；连续失败到上限就停（不无限打扰）。
      if (rebuildPollAttempts >= REBUILD_POLL_MAX_ATTEMPTS) {
        stopRebuildPolling();
        return false;
      }
      return true;
    }
    if (rebuildPollAttempts >= REBUILD_POLL_MAX_ATTEMPTS) {
      stopRebuildPolling();
      return false;
    }
    return true;
  } finally {
    rebuildPollInFlight = false;
  }
}

/** 点击重建后开始轮询（1s）：首个 tick 立刻读一次，是否停由 `shouldStopRebuildPolling` 判。 */
function startRebuildPolling() {
  stopRebuildPolling();
  rebuildPollAttempts = 0;
  var generation = rebuildPollGeneration;
  var tick = function () {
    rebuildPollTimer = null;
    void pollRebuildOnce().then(function (keepGoing) {
      if (keepGoing && rebuildPollTimer === null && generation === rebuildPollGeneration) {
        rebuildPollTimer = setTimeout(tick, REBUILD_STATUS_POLL_MS);
      }
    });
  };
  tick();
}

async function runRebuild(body, label) {
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  var timer = null;
  if (controller) {
    timer = setTimeout(function () {
      controller.abort();
    }, REBUILD_TIMEOUT_MS);
  }
  var inline = byId('sources-result');
  if (inline) {
    inline.textContent = '重建中（' + label + '）…';
    inline.hidden = false;
  }
  // F1：先立「POST 在飞」标志，再立即开始 1s 轮询——否则首个 tick 会读到上一次的终态并停掉本轮进度。
  rebuildRequestActive = true;
  startRebuildPolling();
  try {
    await request(async function () {
      try {
        var result = await api('POST', '/api/index/rebuild', body, controller ? { signal: controller.signal } : {});
        var lines = [];
        lines.push(result && result.ok ? '索引重建完成（' + label + '）。' : '索引重建结束（' + label + '，存在失败项）。');
        var totals = result && result.totals ? result.totals : {};
        lines.push(
          'totals：total ' + String(totals.total === undefined ? 0 : totals.total)
            + ' / indexed ' + String(totals.indexed === undefined ? 0 : totals.indexed)
            + ' / skipped ' + String(totals.skipped === undefined ? 0 : totals.skipped)
            + ' / removed ' + String(totals.removed === undefined ? 0 : totals.removed)
            + ' / failed ' + String(totals.failed === undefined ? 0 : totals.failed)
            + ' · prune=' + String(result && result.prune ? result.prune : '-')
            + ' · ' + String(result && result.elapsedMs !== undefined ? result.elapsedMs : '-') + ' ms'
        );
        var sources = result && Array.isArray(result.sources) ? result.sources : [];
        for (var i = 0; i < sources.length; i += 1) {
          var source = sources[i] || {};
          lines.push(
            '· ' + String(source.id) + '：indexed ' + String(source.indexed === undefined ? 0 : source.indexed)
              + ' / removed ' + String(source.removed === undefined ? 0 : source.removed)
              + ' / failed ' + String(Array.isArray(source.failed) ? source.failed.length : 0)
              + ' / ' + String(source.documents === undefined ? 0 : source.documents) + ' docs'
              + ' / ' + String(source.sections === undefined ? 0 : source.sections) + ' sections'
              + (source.retrievalMode === 'hybrid' ? ' · 全文与向量' : '')
              + (source.retrievalMode === 'fulltext' && source.sections ? ' · 仅全文。确认本机 Ollama 已安装 bge-m3 后再次重建可补齐向量。' : '')
              + (source.error ? ' · 错误：' + String(source.error) : '')
          );
        }
        var errors = result && Array.isArray(result.errors) ? result.errors : [];
        for (var j = 0; j < errors.length; j += 1) lines.push('错误：' + String(errors[j]));
        if (result && result.created && result.sectionsVisible === false) {
          lines.push('索引已写入：章节富化将在下次保存配置或重启后生效。');
        }
        if (inline) {
          inline.textContent = '重建结果（' + label + '）：ok=' + (result && result.ok ? 'true' : 'false')
            + ' · ' + String(result && result.elapsedMs !== undefined ? result.elapsedMs : '-') + ' ms'
            + ' · prune=' + String(result && result.prune ? result.prune : '-');
          inline.hidden = false;
        }
        notice(result && result.ok ? 'ok' : 'warn', lines);
        await reloadAfterRebuild();
        // POST 已返回：补一次终态 + 历史（轮询若已停，这里保证区块不落后）。
        await refreshRebuildStatus();
        await refreshRebuildHistory();
      } catch (err) {
        // 超时/中止走专用提示（F1）：不能先写成「重建失败：请求失败：…」再被覆盖。
        if (err && err.name === 'AbortError') {
          if (inline) {
            inline.textContent = '重建超时（' + label + '）：服务端可能仍在执行。';
            inline.hidden = false;
          }
          notice('error', ['重建索引超时（180s）：服务端可能仍在执行，请稍后用索引状态确认。']);
          // 超时后服务端可能仍在跑：继续轮询直到终态（最长 240 次）。
          startRebuildPolling();
          return;
        }
        // F3：409 EBUSY = 已有重建在运行，是并发提示而不是本次失败 —— 不清轮询、继续等它结束。
        if (err && (err.code === 'EBUSY' || err.status === 409)) {
          if (inline) {
            inline.textContent = '重建进行中（' + label + '）：已有重建在运行，等待完成…';
            inline.hidden = false;
          }
          showRequestError(err);
          if (rebuildPollTimer === null && !rebuildPollInFlight) startRebuildPolling();
          return;
        }
        stopRebuildPolling();
        // 先把状态刷成服务端的真实终态（不是上一次的），再给失败文案。
        await refreshRebuildStatus();
        await refreshRebuildHistory();
        if (inline) {
          inline.textContent = '重建失败（' + label + '）：' + describeError(err);
          inline.hidden = false;
        }
        showRequestError(err);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    });
  } finally {
    // POST 已返回（成功/失败/中止）：此后读到的终态就是本次的终态，轮询可以正常收束。
    rebuildRequestActive = false;
  }
}

async function onRebuild() {
  clearFieldErrors();
  if (!confirmAction('重建全部启用源的索引？首次可能需要 1–2 分钟，期间页面等待上限 180s。')) return;
  await runRebuild({}, '全部源');
}

/** 行内「仅重建此源」：不 prune 其它源（`{sourceId}`）。 */
async function onRebuildRow(row) {
  clearFieldErrors();
  var id = (row.id || '').trim();
  if (id === '') {
    notice('warn', ['该行还没有 id：请先填写 id 并保存，再按源重建。']);
    return;
  }
  if (!confirmAction('只重建源 ' + id + '？不会清理其它源的数据。')) return;
  await runRebuild({ sourceId: id }, '源 ' + id);
}

let reloadAfterRebuild;
function bindRebuild(reload) {
  reloadAfterRebuild = reload;
  var rebuild = byId('sources-rebuild');
  if (rebuild) rebuild.addEventListener('click', function () { void onRebuild(); });
}

async function refreshRebuild() {
  await Promise.all([refreshRebuildStatus(), refreshRebuildHistory()]);
  // 页面刷新遇到进行中的构建时接续轮询，不能重新发起重建。
  if (state.rebuild && state.rebuild.state === 'running'
    && rebuildPollTimer === null && !rebuildPollInFlight && !rebuildRequestActive) {
    startRebuildPolling();
  }
}

export { onRebuildRow, bindRebuild, refreshRebuild };
