import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolState } from '../src/answer/tool-state.js';

test('ToolState：search/expand/total 预算与 section 缓存', () => {
  const state = new ToolState({ maxToolCalls: 2, maxSearchCalls: 1, maxExpandCalls: 1 });
  assert.deepEqual(state.allowSearch(), { ok: true });
  assert.equal(state.cachedSection('u', 'h'), undefined);
  state.cacheSection('u', 'h', '正文');
  assert.equal(state.cachedSection('u', 'h'), '正文');
  assert.equal(state.allowSearch().ok, false);
  assert.equal(state.allowExpand().ok, false);
  assert.deepEqual(state.snapshot(), { toolCalls: 2, searchCalls: 1, expandCalls: 0 });
});
