import { tokenize } from '../kb/section.js';

// 与精排共享中文 bigram、Segmenter 和 ASCII 词，再保留文件名、限定名和单个数字。
// FTS5 的 unicode61 默认把下划线等拆开，导致诸如 node_id 和 node.id 混淆。
export const FTS_TOKENIZER = `"unicode61 tokenchars '_+.#:-'"`;

export function indexTerms(text: string): string[] {
  const words = tokenize(text);
  for (const [word] of text.matchAll(/[a-z0-9_]+(?:[.:-]+[a-z0-9_]+)*(?:\+\+|#)?/gi)) {
    if (word.length > 1 || /\d/.test(word)) words.add(word.toLowerCase());
  }
  return [...words];
}

/** 只把预分词后的字面量交给 MATCH，限制大查询的表达式开销。 */
export function matchExpression(query: string): string {
  return indexTerms(query.slice(0, 2048)).slice(0, 64)
    .map(word => '"' + word.replaceAll('"', '""') + '"').join(' OR ');
}
