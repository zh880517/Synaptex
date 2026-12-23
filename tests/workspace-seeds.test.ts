import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { rankSections } from '../src/kb/section.js';
import type { KbSection } from '../src/types.js';

const query = '如何定位问题，哪些位置需要查证？';
const config = defaultConfig().gateway;
const documents = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map(uri => ({ uri, score: 0, sourceId: 'local' }));
// A 的标题次序刻意与原文相反。A2 是概述，A3～A7 同分。
function sections(uri: string) {
  return Array.from({ length: uri === 'a' ? 8 : 2 }, (_, i) => ({
    uri, sectionId: uri + i, level: 2, heading: uri === 'a' && i === 2 ? '0. 30 秒概述' : '正文' + (10 - i),
    text: '如何定位问题',
  }));
}
function scores(uri: string, section: KbSection) {
  const i = Number(section.sectionId!.slice(1));
  const fused = uri === 'a' ? [1, .99, .98, .97, .97, .97, .97, .97][i]! :
    .9 - .03 * (uri.charCodeAt(0) - 98) - .01 * i;
  return { fused };
}
function rank(seeds: boolean, topK = 15, question = query, cap = 2, n = documents.length) {
  return rankSections(question, documents.slice(0, n), { ...config, maxPerDoc: cap }, topK, sections,
    new Map([['local', scores]]), seeds);
}

test('DSH 多问句保留前五和分值，后续降低概述权重，同分按正文顺序补到每篇六节', () => {
  const first = rank(false);
  const changed = rank(true);
  assert.deepEqual(changed.slice(0, 5), first.slice(0, 5));
  assert.deepEqual(changed.slice(5, 9).map(row => row.sectionId), ['a3', 'a4', 'a5', 'a6']);
  assert.equal(changed.filter(row => row.uri === 'a').length, 6);
  assert.equal(changed.length, 15);
  assert.equal(changed[5]!.score, .97);
  assert.equal(new Set(changed.map(row => row.sectionId)).size, 15);
  assert.deepEqual(changed.map(row => row.rank), Array.from({ length: 15 }, (_, i) => i + 1));
  assert.deepEqual(rank(true, 7), changed.slice(0, 7));
  assert.deepEqual(rank(true, 16).slice(0, 15), changed);
  assert.equal(new Set(rank(true, 16).map(row => row.sectionId)).size, 16);
});

test('短查询、前五、显式自定义配额与候选不足均保持原结果', () => {
  assert.deepEqual(rank(true, 15, '普通查询'), rank(false, 15, '普通查询'));
  for (const k of [1, 5]) assert.deepEqual(rank(true, k), rank(false, k));
  for (const max of [1, 3, 7]) assert.deepEqual(rank(true, 15, query, max), rank(false, 15, query, max));
  assert.deepEqual(rank(true, 15, query, 2, 2), rank(false, 15, query, 2, 2));
  assert.deepEqual(rank(true, 15, 'A和B的区别').map(row => row.sectionId), rank(true).map(row => row.sectionId));
});
