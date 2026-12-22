import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { readWeb } from './helpers/web.js';

class Element {
  value = '';
  textContent = '';
  hidden = false;
  disabled = false;
  start?: number;
  href?: string;
  focused = false;
  readonly children: Element[] = [];
  private readonly listeners = new Map<string, (event: unknown) => unknown>();
  constructor(readonly tag: string, text?: string) { this.textContent = text ?? ''; }
  append(...items: Element[]) { this.children.push(...items); }
  replaceChildren(...items: Element[]) { this.children.splice(0, this.children.length, ...items); }
  get options() { return this.children; }
  focus() { this.focused = true; }
  scrollIntoView() {}
  addEventListener(name: string, fn: (event: unknown) => unknown) { this.listeners.set(name, fn); }
  async fire(name: string) { await this.listeners.get(name)!({ preventDefault() {} }); }
}

function page() {
  const ids = new Map<string, Element>();
  for (const [, id] of readWeb('settings.html').matchAll(/id="(service-[\w-]+)"/g)) {
    ids.set(id!, new Element(id!));
  }
  const byId = (id: string) => ids.get(id)!;
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const responses: unknown[] = [];
  const script = readWeb('search.js').replace(/^(import|export) .*$/gm, '');
  vm.runInNewContext(script + '\nbindSearch();', {
    AbortController, URLSearchParams, decodeURIComponent,
    document: { createTextNode: (text: string) => new Element('#text', text) },
    byId, el: (tag: string, _css: string, text: string) => new Element(tag, text),
    clear: (node: Element) => node.replaceChildren(),
    formatMs: String, describeError: (err: Error) => err.message,
    request: (task: () => unknown) => task(),
    api: async (method: string, path: string, body: unknown) => {
      calls.push({ method, path, body });
      const result = responses.shift();
      if (result instanceof Error) throw result;
      return result;
    },
  });
  const select = byId('service-search-workspace');
  byId('service-search-query').value = '  设计  ';
  return {
    calls, responses, byId, select,
    change: async (path: string) => { select.value = path; await select.fire('change'); },
    refresh: () => byId('service-workspace-refresh').fire('click'),
    submit: () => byId('service-search-form').fire('submit'),
    result: () => byId('service-search-results').children[0]!,
  };
}

const hit = { uri: 'markdown://workspace/docs/a.md', heading: '设计', sectionId: 's.0', snippet: '概要' };

test('后台默认保留全局检索、原文链接，手动路径不能为空，失败不回退全局', async () => {
  const p = page();
  p.responses.push({ results: [hit] });
  await p.submit();
  assert.equal(p.calls[0]?.path, '/api/search');
  assert.equal(JSON.stringify(p.calls[0]?.body), '{"query":"设计","topK":5}');
  assert.match(p.result().children.at(-1)!.href!, /^\/api\/section\?/);
  await p.change('manual');
  assert.equal(p.byId('service-search-global').hidden, true);
  assert.equal(p.byId('service-workspace-path').focused, true);
  p.byId('service-workspace-path').value = '  ';
  await p.submit();
  assert.equal(p.calls.length, 1);
  p.byId('service-workspace-path').value = '/missing';
  p.responses.push(new Error('缺少配置'));
  await p.submit();
  assert.match(p.byId('service-search-status').textContent, /缺少配置/);
  assert.equal(p.calls.length, 2);
  assert.equal(p.select.value, 'manual');
});

test('工作区检索后展示完整渲染树，剔除危险节点和属性，返回保留结果', async () => {
  const p = page();
  p.responses.push({ workspaces: ['/main'] }, { results: [hit] });
  await p.refresh();
  assert.equal(p.calls[0]?.path, '/api/workspace-docs');
  assert.equal(p.select.options[1]!.value, '/main');
  await p.change('manual');
  p.byId('service-workspace-path').value = ' /release ';
  await p.submit();
  assert.equal(p.calls[1]?.path, '/api/workspace-docs/search');
  assert.equal(JSON.stringify(p.calls[1]?.body), '{"workspace":"/release","query":"设计"}');
  assert.equal(p.select.value, '/release');
  assert.equal(p.result().children[1]?.textContent, 'docs/a.md');
  const trigger = p.result().children[0]!.children[0]!;
  p.responses.push(new Error('文档已变更'));
  await trigger.fire('click');
  assert.match(p.byId('service-search-status').textContent, /文档已变更/);
  assert.equal(p.byId('service-search-results').hidden, false);
  p.responses.push({
    path: 'docs/a.md', nodes: [
      { tag: 'h1', children: ['设计'] },
      { tag: 'script', children: ['bad'] },
      { tag: 'ol', start: 3, children: [{ tag: 'li', children: ['第三条'] }] },
      { tag: 'p', onclick: 'bad', children: ['<img src="x">', { tag: 'strong', children: ['重点'] }] },
    ],
  });
  await trigger.fire('click');
  assert.equal(p.calls[2]?.path, '/api/workspace-docs/preview');
  assert.equal(JSON.stringify(p.calls[2]?.body), JSON.stringify({ workspace: '/release', uri: hit.uri, sectionId: 's.0' }));
  const nodes = p.byId('service-document-body').children;
  assert.deepEqual(nodes.map(n => n.tag), ['h1', 'ol', 'p']);
  assert.equal(nodes[1]?.start, 3);
  assert.equal('onclick' in nodes[2]!, false);
  assert.equal(nodes[2]?.children[0]?.textContent, '<img src="x">');
  assert.equal(nodes[2]?.children[1]?.tag, 'strong');
  assert.equal(p.byId('service-search-results').hidden, true);
  await p.byId('service-document-back').fire('click');
  assert.match(p.byId('service-search-status').textContent, /命中 1 条/);
  assert.equal(trigger.focused, true);
  assert.equal(p.byId('service-search-results').hidden, false);
  assert.equal(nodes.length, 0);
});

test('检索或预览期间切换工作区时，旧结果和错误均不覆盖当前请求', async () => {
  const p = page();
  await p.change('/main');
  let resolve!: (value: unknown) => void;
  p.responses.push(new Promise(done => { resolve = done; }), { results: [hit] });
  const first = p.submit();
  await p.change('/release');
  await p.submit();
  resolve({ results: [] });
  await first;
  assert.equal(p.byId('service-search-results').children.length, 1);
  let reject!: (error: Error) => void;
  p.responses.push(new Promise((_, fail) => { reject = fail; }));
  const preview = p.result().children[0]!.children[0]!.fire('click');
  await p.change('/main');
  reject(new Error('迟到的错误'));
  await preview;
  assert.equal(p.byId('service-document').hidden, true);
  assert.equal(p.byId('service-search-results').children.length, 0);
  assert.doesNotMatch(p.byId('service-search-status').textContent, /迟到/);
});
