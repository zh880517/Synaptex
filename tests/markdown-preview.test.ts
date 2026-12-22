import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markdownPreview, type MdNode } from '../src/workspace/markdown-preview.js';

const el = (tag: string, ...children: MdNode[]) => ({ tag, children });

test('预览保留标题、引用、起始序号、紧凑列表和行内格式', () => {
  const text = '# 标题\n\n> **强调** *斜体* ~~删除~~  \n> 下一行\n\n3. 三\n4. 四\n   - 子项\n\n---';
  assert.deepEqual(markdownPreview(text), [
    el('h1', '标题'),
    el('blockquote', el('p', el('strong', '强调'), ' ', el('em', '斜体'), ' ', el('s', '删除'), el('br'), '下一行')),
    { ...el('ol', el('li', '三'), el('li', '四', el('ul', el('li', '子项')))), start: 3 },
    el('hr'),
  ]);
});

test('预览保留表格和代码原文，不透传对齐样式或围栏属性', () => {
  const text = '| A | B |\n|:-|--:|\n| x | `y` |\n\n```html custom\n<img src="data">\n```';
  assert.deepEqual(markdownPreview(text), [
    el('table',
      el('thead', el('tr', el('th', 'A'), el('th', 'B'))),
      el('tbody', el('tr', el('td', 'x'), el('td', el('code', 'y'))))),
    el('pre', el('code', '<img src="data">\n')),
  ]);
});

test('预览中的 HTML 只作文本，图片和链接仅传标签内容', () => {
  const raw = '<script>alert(1)</script><img src=x onerror=alert(1)>';
  assert.deepEqual(markdownPreview(raw), [el('p', raw)]);
  assert.deepEqual(markdownPreview('[**说明**](https://example.com "标题") ![图例](./path.png)'), [
    el('p', el('span', el('strong', '说明')), ' ', '图例'),
  ]);
  assert.deepEqual(markdownPreview('![外层 ![内层](https://example.com/1)](https://example.com/2)'), [
    el('p', '外层 ', '内层'),
  ]);
});

test('预览按 UTF-8 字节和节点数分别设限，拒绝后不影响后续文档', () => {
  assert.throws(() => markdownPreview('文'.repeat(350_000)), /1 MiB/);
  assert.throws(() => markdownPreview('- n\n'.repeat(15_000)), /30000/);
  assert.deepEqual(markdownPreview(''), []);
  assert.deepEqual(markdownPreview('正常\n继续'), [el('p', '正常', '\n', '继续')]);
});
