import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readWeb } from './helpers/web.js';

class Element {
  value = '';
  textContent = '';
  hidden = false;
  disabled = false;
  readonly children: Element[] = [];
  private readonly listeners = new Map<string, (event: unknown) => unknown>();
  constructor(readonly tag: string, text?: string) { this.textContent = text ?? ''; }
  append(...items: Element[]) { this.children.push(...items); }
  replaceChildren(...items: Element[]) { this.children.splice(0, this.children.length, ...items); }
  addEventListener(name: string, fn: (event: unknown) => unknown) { this.listeners.set(name, fn); }
  async fire(name: string) { await this.listeners.get(name)?.({ preventDefault() {} }); }
}

function page(initial: unknown[] = []) {
  const ids = new Map<string, Element>();
  for (const [, id] of readWeb('settings.html').matchAll(/id="(knowledge-[\w-]+|knowledge-status)"/g)) ids.set(id!, new Element(id!));
  const byId = (id: string) => ids.get(id)!;
  const calls: Array<{ method: string; path: string }> = [];
  const responses: unknown[] = [...initial];
  const script = readWeb('knowledge.js').replace(/^(import|export) .*$/gm, '');
  vm.runInNewContext(script + '\nbindKnowledge();', {
    URLSearchParams,
    byId,
    el: (tag: string, _css: string, text: string) => new Element(tag, text),
    clear: (node: Element) => node.replaceChildren(),
    describeError: (err: Error) => err.message,
    api: async (method: string, path: string) => {
      calls.push({ method, path });
      const result = responses.shift();
      if (result instanceof Error) throw result;
      return result;
    },
  });
  return { byId, calls, responses };
}

test('知识库页面读取来源和文档清单，并按来源筛选', async () => {
  const p = page([{ sources: [{ id: 'docs', project: 'p', scope: 'project' }], documents: [{ uri: 'markdown://docs/a.md', source: 'docs', title: '设计', sections: 2 }] }]);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(p.calls[0]?.path, '/api/knowledge');
  assert.equal(p.byId('knowledge-documents').children.length, 1);
  assert.equal(p.byId('knowledge-source').children[1]?.value, 'docs');
});

test('知识库文档展示只读原文和章节', async () => {
  const p = page([
    { sources: [{ id: 'docs', project: 'p', scope: 'project' }], documents: [{ uri: 'markdown://docs/a.md', source: 'docs', title: '设计', sections: 1 }] },
    { content: '# 原文', sections: [{ heading: '设计', text: '正文' }] },
  ]);
  await new Promise(resolve => setTimeout(resolve, 0));
  await p.byId('knowledge-documents').children[0]!.children[0]!.fire('click');
  await new Promise(resolve => setTimeout(resolve, 0));
  const detail = p.byId('knowledge-document').children.map(child => child.textContent).join('\n');
  assert.match(detail, /markdown:\/\/docs\/a\.md/);
  assert.match(detail, /# 原文/);
});

test('知识库读取失败只显示错误，不提供写入或问答入口', async () => {
  const p = page([new Error('索引不可用')]);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(p.byId('knowledge-status').textContent, /索引不可用/);
  assert.equal(readWeb('knowledge.js').includes("api('POST'"), false);
});
