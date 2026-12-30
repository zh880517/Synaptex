import { api, describeError } from './api.js';
import { byId, el, clear } from './ui.js';

let kind = 'dsh';
let items = [];

function currentProjectId() {
  if (typeof window === 'undefined' || !window.location) return '';
  return new URL(window.location.href).searchParams.get('project') || '';
}

function sessionTimestamp(item) {
  return item?.createdAt ?? item?.time;
}

function formatSessionTime(value) {
  if (value === undefined || value === null || value === '') return '';
  const numeric = typeof value === 'number' ? value : (/^\d+$/.test(String(value)) ? Number(value) : NaN);
  const date = Number.isFinite(numeric) ? new Date(numeric) : new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
}

function displayValue(value) {
  if (Array.isArray(value)) return value.length ? JSON.stringify(value) : '无';
  if (value === undefined || value === null || value === '') return '无';
  return String(value);
}

function appendDetail(detail, item) {
  const fields = [
    ['问题', item.query],
    ['回答', item.answer],
    ['检索摘要', item.summary],
    ['引用', item.citations],
    ['来源', item.sources],
    ['耗时', item.latencyMs === undefined ? undefined : String(item.latencyMs) + ' ms'],
    ['状态', item.status],
    ['项目', item.project],
    ['创建时间', formatSessionTime(sessionTimestamp(item))],
  ];
  const list = el('dl', 'syn-kv');
  for (const [label, value] of fields) {
    if (value === undefined || value === null || value === '') continue;
    list.append(el('dt', null, label), el('dd', null, displayValue(value)));
  }
  detail.append(list);
}

function renderSessions() {
  const list = byId('session-list');
  clear(list);
  const projectId = currentProjectId();
  const visible = items.filter(item => (item.kind || item.type || 'dsh') === kind)
    .filter(item => !projectId || item.project === projectId);
  if (!visible.length) {
    list.append(el('li', 'syn-placeholder', projectId ? '当前工作区最近 30 天没有记录。' : '最近 30 天没有记录。'));
    byId('session-detail').hidden = true;
    return;
  }
  for (const item of visible) {
    const button = el('button', 'syn-document-link', item.title || item.query || item.sessionId || '未命名记录');
    button.type = 'button';
    button.addEventListener('click', () => {
      const detail = byId('session-detail'); clear(detail); detail.hidden = false;
      detail.append(el('h3', null, item.title || item.query || '记录详情'));
      appendDetail(detail, item);
    });
    const row = el('li', 'syn-list-item');
    row.append(button, el('p', 'syn-hint', formatSessionTime(sessionTimestamp(item))));
    list.append(row);
  }
}

async function refreshSessions() {
  const status = byId('sessions-status'); status.textContent = '正在读取历史…';
  try {
    const result = await api('GET', '/api/sessions');
    items = Array.isArray(result.items) ? result.items : [];
    renderSessions(); status.textContent = result.supported === false ? '历史库尚未装配。' : '仅显示最近 30 天记录。';
  } catch (error) { status.textContent = '读取历史失败：' + describeError(error); }
}

function bindSessions() {
  byId('session-tab-dsh').addEventListener('click', () => { kind = 'dsh'; byId('session-tab-dsh').setAttribute('aria-selected', 'true'); byId('session-tab-ai').setAttribute('aria-selected', 'false'); renderSessions(); });
  byId('session-tab-ai').addEventListener('click', () => { kind = 'ai'; byId('session-tab-dsh').setAttribute('aria-selected', 'false'); byId('session-tab-ai').setAttribute('aria-selected', 'true'); renderSessions(); });
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('synaptex-project-change', () => {
      byId('session-detail').hidden = true;
      renderSessions();
    });
  }
  void refreshSessions();
}

export { bindSessions, refreshSessions, formatSessionTime };
