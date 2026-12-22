import MarkdownIt, { type Token } from 'markdown-it';

export type MdNode = string | { tag: string; children: MdNode[]; start?: number };

const parser = new MarkdownIt({ html: false, linkify: false, maxNesting: 24 });
const containers = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ol', 'ul', 'li',
  'strong', 'em', 's', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
]);

/** 只传文本和结构。原始 HTML 始终是文本，不向浏览器传递链接、图片地址或任意属性。 */
export function markdownPreview(text: string): MdNode[] {
  if (Buffer.byteLength(text) > 1024 * 1024) throw new RangeError('文档超过 1 MiB，无法预览');
  const result: MdNode[] = [];
  const stack = [result];
  let remaining = 30_000;
  function node<T extends MdNode>(value: T): T {
    if (--remaining < 0) throw new RangeError('文档预览超过 30000 个节点');
    return value;
  }

  function visit(tokens: Token[], depth = 0) {
    if (depth > 24) throw new RangeError('文档预览嵌套过深');
    for (const token of tokens) {
      if (token.hidden) continue; // 紧凑列表的段落包装
      const children = stack.at(-1)!;
      if (token.nesting === 1) {
        if (stack.length > 64) throw new RangeError('文档预览嵌套过深');
        const tag = containers.has(token.tag) ? token.tag : 'span';
        const element: MdNode = { tag, children: [] };
        if (tag === 'ol') {
          const start = token.attrGet('start');
          if (start !== null && Number.isSafeInteger(Number(start))) element.start = Number(start);
        }
        children.push(node(element));
        stack.push(element.children);
      } else if (token.nesting === -1) {
        stack.pop();
      } else if (token.type === 'inline' || token.type === 'image') {
        visit(token.children ?? [], depth + 1);
      } else if (token.type === 'fence' || token.type === 'code_block' || token.type === 'code_inline') {
        const code = node({ tag: 'code', children: [node(token.content)] });
        children.push(token.type === 'code_inline' ? code : node({ tag: 'pre', children: [code] }));
      } else if (token.type === 'hr' || token.type === 'hardbreak') {
        children.push(node({ tag: token.type === 'hr' ? 'hr' : 'br', children: [] }));
      } else if (token.type === 'softbreak') {
        children.push(node('\n'));
      } else if (token.content) {
        children.push(node(token.content));
      }
    }
  }

  visit(parser.parse(text, {}));
  return result;
}
