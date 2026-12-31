import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolState, searchCacheKey } from '../src/answer/tool-state.js';

test('ToolState：search/expand/total 预算与 section 缓存', () => {
  const state = new ToolState({ maxToolCalls: 2, maxSearchCalls: 1, maxExpandCalls: 1 });
  assert.deepEqual(state.allowSearch(), { ok: true });
  assert.equal(state.cachedSection('u', 'h'), undefined);
  state.cacheSection('u', 'h', '正文');
  assert.equal(state.cachedSection('u', 'h'), '正文');
  assert.equal(state.allowSearch().ok, false);
  assert.equal(state.allowExpand().ok, false);
  assert.deepEqual(state.snapshot(), {
    toolCalls: 2,
    searchCalls: 1,
    expandCalls: 0,
    searchCacheHits: 0,
  });
});

test('ToolState：search 缓存 key 保留精确 query 并包含 topK', () => {
  assert.equal(searchCacheKey('  Foo   Bar ', 8), 'Foo Bar\u00008');
  assert.equal(searchCacheKey('FOO\n\tbar', 8), 'FOO bar\u00008');
  assert.equal(searchCacheKey('知识库   检索', 10), '知识库 检索\u000010');
  assert.equal(searchCacheKey('   ', 1), '\u00001');
});

test('ToolState：search 缓存命中计数、命中不消耗 search 预算', () => {
  const state = new ToolState({ maxToolCalls: 3, maxSearchCalls: 1, maxExpandCalls: 1 });
  assert.equal(state.cachedSearch('Foo Bar', 8), undefined);
  state.cacheSearch('  Foo   Bar ', 8, '{"degraded":false,"results":[{"uri":"viking://x#h"}]}');
  // 大小写保持精确语义，连续空白仍归一化。
  assert.equal(state.cachedSearch('  Foo   Bar  ', 8), '{"degraded":false,"results":[{"uri":"viking://x#h"}]}');
  assert.equal(state.cachedSearch('foo BAR', 8), undefined);
  // 不同 topK 不复用同一缓存项。
  assert.equal(state.cachedSearch('Foo bar', 10), undefined);
  // 未命中的 key 不增加计数。
  assert.equal(state.cachedSearch('other query', 8), undefined);
  assert.deepEqual(state.snapshot(), {
    toolCalls: 0,
    searchCalls: 0,
    expandCalls: 0,
    searchCacheHits: 1,
  });
  // 命中不占预算：缓存后仍能消耗唯一一次 search 预算，之后才被拦。
  assert.deepEqual(state.allowSearch(), { ok: true });
  assert.equal(state.allowSearch().ok, false);
  assert.deepEqual(state.snapshot(), {
    toolCalls: 2,
    searchCalls: 1,
    expandCalls: 0,
    searchCacheHits: 1,
  });
});

test('ToolState：不传 extras 时 snapshot 形状逐字不变（无 codegraph/codeGrep 字段）', () => {
  const state = new ToolState({ maxToolCalls: 2, maxSearchCalls: 1, maxExpandCalls: 1 });
  assert.deepEqual(Object.keys(state.snapshot()).sort(), ['expandCalls', 'searchCacheHits', 'searchCalls', 'toolCalls']);
});

test('ToolState extras：codegraphSearch/codegraphRead/codeGrep 计数与单项上限（总数仍受 maxToolCalls）', () => {
  const state = new ToolState(
    { maxToolCalls: 3, maxSearchCalls: 1, maxExpandCalls: 1 },
    { codegraphSearch: 1, codegraphRead: 1, codeGrep: 1 },
  );
  assert.deepEqual(state.allowCodegraphSearch(), { ok: true });
  assert.equal(state.allowCodegraphSearch().ok, false, 'codegraph_search 单项上限 1');
  assert.deepEqual(state.allowCodeGrep(), { ok: true });
  assert.equal(state.allowCodegraphRead().ok, false, '总调用上限 3 已耗尽');
  assert.deepEqual(state.snapshot(), {
    toolCalls: 3,
    searchCalls: 0,
    expandCalls: 0,
    searchCacheHits: 0,
    codegraphSearchCalls: 1,
    codegraphReadCalls: 0,
    codeGrepCalls: 1,
  });
});
