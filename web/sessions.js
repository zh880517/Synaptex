import { api, describeError } from './api.js';
import { byId, el, clear } from './ui.js';

let kind = 'dsh';
let items = [];

function renderSessions() {
  const list = byId('session-list');
  clear(list);
  const visible = items.filter(item => (item.kind || item.type || 'dsh') === kind);
  if (!visible.length) { list.append(el('li', 'syn-placeholder', '最近 30 天没有记录。')); byId('session-detail').hidden = true; return; }
  for (const item of visible) {
    const button = el('button', 'syn-document-link', item.title || item.query || item.sessionId || '未命名记录');
    button.type = 'button';
    button.addEventListener('click', () => {
      const detail = byId('session-detail'); clear(detail); detail.hidden = false;
      detail.append(el('h3', null, item.title || item.query || '记录详情'));
      detail.append(el('p', 'syn-hint', item.createdAt || item.time || ''));
      detail.append(el('pre', 'syn-code-block', JSON.stringify(item, null, 2)));
    });
    const row = el('li', 'syn-list-item'); row.append(button, el('p', 'syn-hint', item.createdAt || item.time || '')); list.append(row);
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
  void refreshSessions();
}

export { bindSessions, refreshSessions };
