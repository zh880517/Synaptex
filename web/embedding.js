import { state } from './state.js';
import { api } from './api.js';
import { byId, el, formValue, setValue, notice, clearNotices, request, showRequestError, clearFieldErrors, confirmAction } from './ui.js';
import { syncConfigSave } from './config.js';

const endpoint = '/api/settings/embedding';
const defaults = {
  ollama: { baseUrl: 'http://127.0.0.1:11434', model: 'bge-m3' },
  openai: { baseUrl: 'http://127.0.0.1:1234/v1', model: '' }
};
let drafts = {};
let provider;

function draft() {
  return { provider, baseUrl: formValue('embedding-url'), model: formValue('embedding-model') };
}

function showProvider(value) {
  provider = value;
  const fields = drafts[value] || defaults[value];
  setValue('embedding-provider', value);
  setValue('embedding-url', fields.baseUrl);
  setValue('embedding-model', fields.model);
  byId('embedding-endpoint').textContent = '限本机免密接口。自动追加 ' +
    (value === 'ollama' ? '/api/embed' : '/embeddings，请保留地址中的 /v1') + '。';
  byId('embedding-result').textContent = '';
}

function showStatus(view) {
  const { config, coverage } = view;
  const hybrid = config.mode === 'hybrid';
  const status = view.paused ? '索引切换失败，已暂停' : hybrid ? '混合检索' : '仅全文检索';
  const recent = view.lastRequest;
  const health = !hybrid || view.paused ? '已暂停向量请求' : !recent ? '暂无运行记录'
    : (recent.ok ? '最近请求成功 ' : '最近请求失败，已回退全文 ') + new Date(recent.at).toLocaleTimeString();
  byId('embedding-current').textContent = [config.model, config.dimensions + ' 维', status, health].join(' · ');
  byId('retrieval-current').textContent = '当前策略为' + status + '，向量模型为 ' + config.model + '。';
  byId('embedding-rebuild').hidden = !hybrid;
  const rows = byId('embedding-coverage');
  rows.replaceChildren();
  if (!coverage.length) rows.append(el('p', 'syn-hint', '暂无已激活的本地索引。'));
  for (const item of coverage) {
    const row = el('div', 'coverage-row');
    const label = (item.workspace || '共享知识库') + ' · ' + item.sourceId;
    const percent = item.total ? Math.floor(100 * item.indexed / item.total) : 0;
    const text = item.total ? item.indexed + ' / ' + item.total + ' · ' + percent + '%' : '暂无片段';
    row.append(el('span', null, label), el('span', null, text));
    if (item.total) {
      const progress = el('progress');
      progress.max = item.total;
      progress.value = item.indexed;
      progress.setAttribute('aria-label', label);
      row.append(progress);
    }
    rows.append(row);
  }
}

export function renderEmbedding() {
  const { config } = state.embedding;
  drafts = { [config.provider]: config };
  showProvider(config.provider);
  for (const radio of document.getElementsByName('retrieval-mode')) radio.checked = radio.value === config.mode;
  showStatus(state.embedding);
}

async function refresh() {
  const digest = state.configDigest;
  const view = await api('GET', endpoint);
  if (digest !== state.configDigest) return;
  if (state.configDigest !== view.digest) {
    notice('warn', ['配置已变更，请刷新页面后再保存。']);
    return;
  }
  state.embedding = view;
  showStatus(view);
}

function run(action) {
  clearNotices();
  clearFieldErrors();
  return request(async () => {
    try { await action(); } catch (error) { showRequestError(error); }
  });
}

async function save(fields, question) {
  if (!confirmAction(question)) return;
  await run(async () => {
    const result = await api('PUT', endpoint, { ...fields, expectedDigest: state.configDigest });
    await syncConfigSave(result);
    await refresh();
    const pending = result.rebuilding && state.embedding.config.mode === 'fulltext';
    notice('ok', [pending ? '向量设置已保存，启用混合检索后补齐向量。'
      : result.rebuilding ? '正在后台重建向量，期间可使用全文检索。' : '设置已应用。']);
  });
}

export function bindEmbedding() {
  // 只在向量面板可见时刷新索引进度，不发模型请求，也不重置草稿。
  let timer;
  const panel = byId('embedding');
  const dialog = byId('settings-dialog');
  async function observe() {
    clearTimeout(timer);
    if (!dialog.open || panel.hidden) return;
    if (state.initialized && state.embedding && !byId('embedding-save').disabled) {
      try { await refresh(); } catch { byId('embedding-current').textContent = '暂时无法获取向量状态。'; }
    }
    clearTimeout(timer);
    if (dialog.open && !panel.hidden) timer = setTimeout(observe, 5000);
  }
  const observer = new MutationObserver(observe);
  observer.observe(dialog, { attributes: true, attributeFilter: ['open'] });
  observer.observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  byId('embedding-provider').addEventListener('change', event => {
    drafts[provider] = draft();
    showProvider(event.target.value);
  });
  byId('embedding-form').addEventListener('input', () => { byId('embedding-result').textContent = ''; });
  byId('embedding-test').addEventListener('click', () => {
    if (!byId('embedding-form').reportValidity()) return;
    const fields = draft();
    const label = byId('embedding-result');
    label.textContent = '';
    void run(async () => {
      const result = await api('POST', endpoint + '/test', fields);
      if (JSON.stringify(fields) !== JSON.stringify(draft())) return;
      label.textContent = '连接正常 · ' + result.dimensions + ' 维 · ' + result.latencyMs + ' ms';
    });
  });
  byId('embedding-form').addEventListener('submit', event => {
    event.preventDefault();
    void save(draft(), '检测并保存本机向量服务？地址、模型或维度变化时，将为所有本地知识库重新生成向量。');
  });
  byId('embedding-refresh').addEventListener('click', () => { void run(refresh); });
  byId('embedding-rebuild').addEventListener('click', () => {
    void save({ rebuild: true }, '用已保存的模型重新生成所有本地向量？全文索引会保留，未保存的表单不会生效。');
  });
  byId('retrieval-form').addEventListener('submit', event => {
    event.preventDefault();
    void save({ mode: new FormData(event.target).get('retrieval-mode') }, '将所选检索策略应用到所有本地知识库？');
  });
}
