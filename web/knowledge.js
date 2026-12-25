import { api, describeError } from './api.js';
import { byId, el, clear } from './ui.js';

let payload = { sources: [], documents: [] };

function renderSources() {
  const select = byId('knowledge-source');
  const current = select.value;
  select.replaceChildren(el('option', null, '全部来源'));
  for (const source of payload.sources) {
    const option = el('option', null, source.id + ' · ' + (source.project || source.scope || ''));
    option.value = source.id;
    select.append(option);
  }
  select.value = payload.sources.some(source => source.id === current) ? current : '';
}

function renderDocuments() {
  const list = byId('knowledge-documents');
  clear(list);
  const source = byId('knowledge-source').value;
  const documents = source ? payload.documents.filter(item => item.source === source) : payload.documents;
  if (!documents.length) {
    list.append(el('li', 'syn-placeholder', '当前范围没有可浏览文档。'));
    return;
  }
  for (const document of documents) {
    const item = el('li', 'syn-list-item');
    const button = el('button', 'syn-document-link', document.title || document.uri);
    button.type = 'button';
    button.addEventListener('click', () => void openDocument(document));
    item.append(button, el('p', 'syn-hint', document.source + ' · ' + document.sections + ' 个章节'));
    list.append(item);
  }
}

async function openDocument(document) {
  const status = byId('knowledge-status');
  status.textContent = '正在读取原文…';
  try {
    const result = await api('GET', '/api/knowledge/document?'
      + new URLSearchParams({ uri: document.uri, source: document.source }).toString());
    const article = byId('knowledge-document');
    clear(article);
    article.hidden = false;
    article.append(el('h3', null, document.title || document.uri));
    article.append(el('p', 'syn-hint', document.uri + ' · ' + document.source));
    article.append(el('pre', 'syn-code-block', result.content || ''));
    if (Array.isArray(result.sections)) {
      article.append(el('h4', null, '章节'));
      for (const section of result.sections) article.append(el('p', null, section.heading + '\n' + section.text));
    }
    status.textContent = '已显示只读原文。';
  } catch (error) { status.textContent = '读取文档失败：' + describeError(error); }
}

async function refreshKnowledge() {
  const status = byId('knowledge-status');
  status.textContent = '正在读取知识库…';
  try {
    payload = await api('GET', '/api/knowledge');
    renderSources(); renderDocuments();
    status.textContent = '来源 ' + payload.sources.length + ' 个，文档 ' + payload.documents.length + ' 个。';
  } catch (error) { status.textContent = '读取知识库失败：' + describeError(error); }
}

function bindKnowledge() {
  byId('knowledge-refresh').addEventListener('click', () => void refreshKnowledge());
  byId('knowledge-source').addEventListener('change', renderDocuments);
  void refreshKnowledge();
}

export { bindKnowledge, refreshKnowledge };
