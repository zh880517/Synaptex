import { api } from './api.js';
import { state } from './state.js';
import {
  byId, el, clear, request, showRequestError, formatDuration, formatMs, keyStateText, appendKv, appendKvCode,
  renderIndexRows, renderWarnings,
} from './ui.js';
import { renderLogs } from './logs.js';

// 状态刷新只读服务快照，避免重绘设置页导致未保存的草稿丢失。
async function refreshStatus() {
  clear(byId('flash-status'));
  byId('flash-status').hidden = true;
  byId('status-probe-result').textContent = '';
  await request(async () => {
    try {
      state.overview = await api('GET', '/api/settings/overview');
      renderStatus();
    } catch (err) {
      showRequestError(err);
    }
  });
}

function renderStatus() {
  var view = state.overview;
  var dl = byId('status-kv');
  if (!dl) return;
  clear(dl);
  if (!view) {
    appendKv(dl, '状态', '未加载');
    return;
  }
  appendKv(dl, '版本', view.version);
  appendKv(dl, '运行时长', formatDuration(view.uptimeMs));
  if (view.server) appendKvCode(dl, '服务地址', view.server.url, { copy: true });
  appendKvCode(dl, '数据目录', view.dataDir, { copy: true });
  if (view.paths) {
    appendKvCode(dl, '配置', view.paths.config, { copy: true });
    appendKvCode(dl, '索引库', view.paths.index, { copy: true });
    appendKvCode(dl, 'DSH profile', view.paths.dshProfile, { copy: true });
    appendKvCode(dl, '日志目录', view.paths.logs, { copy: true });
  }
  var llm = view.llm || {};
  appendKv(
    dl,
    'LLM',
    String(llm.model || '-') + ' · effort=' + String(llm.reasoningEffort || 'auto')
      + ' · key=' + keyStateText(llm.keyConfigured === true, llm.keySource)
      + ' · /api/answer ' + answerStatusText(llm, view.index)
  );
  var ov = view.openviking || {};
  appendKv(
    dl,
    '全局知识源',
    (ov.mode === 'multi' ? '多源' : (ov.baseUrl === 'local://markdown' ? '本地 Markdown' : String(ov.baseUrl || '-'))
      + ' · ' + String(ov.kbUri || '-') + ' · project=' + String(ov.project || '-'))
      + ' · sources ' + String(ov.enabledCount === undefined ? 0 : ov.enabledCount)
      + '/' + String(ov.sourceCount === undefined ? 0 : ov.sourceCount)
      + (ov.defaultProject === undefined ? '' : ' · defaultProject=' + String(ov.defaultProject))
  );
  appendKv(
    dl,
    '全局索引',
    view.index && view.index.built
      ? String(view.index.documents) + ' docs / ' + String(view.index.sections) + ' sections'
      : '未构建（本地 Markdown 需要先重建索引）'
  );
  var stats = view.stats || {};
  var retrieval = stats.retrieval || {};
  var feedback = stats.feedback || {};
  appendKv(
    dl,
    '统计',
    '检索 ' + String(retrieval.count === undefined ? 0 : retrieval.count)
      + '（降级 ' + String(retrieval.degraded === undefined ? 0 : retrieval.degraded) + '）'
      + ' · p50 ' + formatMs(retrieval.p50) + ' · p95 ' + formatMs(retrieval.p95)
      + ' · 反馈 ' + String(feedback.count === undefined ? 0 : feedback.count)
      + '（negative ' + String(feedback.negative === undefined ? 0 : feedback.negative) + '）'
  );
  if (view.sessions) appendKv(dl, '会话页', '未实现：' + String(view.sessions.reason || ''));
  if (view.tray) appendKv(dl, '托盘', '不可探测：' + String(view.tray.reason || ''));

  var invalid = byId('status-invalid');
  var configOk = byId('status-config-ok');
  if (invalid && configOk) {
    clear(invalid);
    var fields = view.config && Array.isArray(view.config.invalid) ? view.config.invalid : [];
    for (var i = 0; i < fields.length; i += 1) {
      var field = fields[i] || {};
      invalid.append(el('li', 'syn-error', String(field.path || '<config>') + '：' + String(field.message || '')));
    }
    invalid.hidden = fields.length === 0;
    configOk.hidden = fields.length !== 0;
  }
  if (view.index) renderIndexRows('status-index-rows', view.index.bySource);
  if (view.openviking) renderWarnings('status-warnings', view.openviking.warnings);
  renderLogs(view);
}

function answerStatusText(llm, index) {
  if (llm.answerAvailable) return '可用';
  if (!llm.keyConfigured) return '不可用（需要 LLM key）';
  if (!index?.built) return '不可用（请先重建索引）';
  return '不可用（请查看运行日志诊断信息）';
}

export { renderStatus, refreshStatus };
