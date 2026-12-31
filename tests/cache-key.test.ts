import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  answerCacheKey,
  buildAnswerCacheKey,
  buildRetrievalCacheKey,
  normalizeExactQuery,
  normalizeSearchContext,
  normalizeScopes,
  normalizeTopK,
} from '../src/cache/key.js';
import { answerCacheVersion, retrievalCacheKeyVersion } from '../src/cache/version.js';

test('cache key：exact query 只做 Unicode、首尾和连续空白归一化', () => {
  assert.equal(normalizeExactQuery('  Foo\u00a0\u00a0Bar\n'), 'Foo Bar');
  assert.equal(normalizeExactQuery('FOO +Bar -404'), 'FOO +Bar -404');
  assert.equal(normalizeExactQuery(' e\u0301 '), 'é');
  assert.notEqual(normalizeExactQuery('Foo'), normalizeExactQuery('foo'));
});

test('cache key：topK 缺省和无效值使用明确的默认值', () => {
  assert.equal(normalizeTopK(undefined), 5);
  assert.equal(normalizeTopK(null), 5);
  assert.equal(normalizeTopK(0), 5);
  assert.equal(normalizeTopK(7), 7);
  assert.equal(normalizeTopK(undefined, 11), 11);
});

test('cache key：SearchContext 全字段稳定规范化并统一缺省值', () => {
  const normalized = normalizeSearchContext({
    project: 'mltrunk',
    scopes: ['project', 'global', 'project'],
    workspaceScope: { sourceIds: ['z', 'a', 'z'], includeGlobal: true },
    federation: true,
    workspaceSeeds: true,
  });
  assert.deepEqual(normalized, {
    project: 'mltrunk',
    scopes: ['global', 'project'],
    workspaceScope: { sourceIds: ['a', 'z'], includeGlobal: true },
    federation: true,
    workspaceSeeds: true,
  });
  assert.deepEqual(normalizeSearchContext({ scopes: [] }), normalizeSearchContext());
  assert.deepEqual(normalizeScopes(['global', 'global']), ['global']);
});

test('cache key：不同 query、topK、context 和 revision 一定分开', () => {
  const base = buildRetrievalCacheKey({ query: 'Foo Bar', topK: 5 });
  assert.equal(base, buildRetrievalCacheKey({ query: ' Foo   Bar ', topK: 5 }));
  assert.notEqual(base, buildRetrievalCacheKey({ query: 'foo bar', topK: 5 }));
  assert.notEqual(base, buildRetrievalCacheKey({ query: 'Foo Bar', topK: 6 }));
  assert.notEqual(
    base,
    buildRetrievalCacheKey({ query: 'Foo Bar', topK: 5, context: { project: 'other' } }),
  );
  assert.notEqual(
    base,
    buildRetrievalCacheKey({ query: 'Foo Bar', topK: 5, knowledgeRevisionToken: 'r2' }),
  );
  assert.notEqual(
    base,
    buildRetrievalCacheKey({ query: 'Foo Bar', topK: 5, context: { federation: true } }),
  );
  assert.notEqual(
    base,
    buildRetrievalCacheKey({ query: 'Foo Bar', topK: 5, context: { workspaceSeeds: true } }),
  );
  assert.notEqual(
    base,
    buildRetrievalCacheKey({
      query: 'Foo Bar',
      topK: 5,
      context: { workspaceScope: { sourceIds: ['a'], includeGlobal: false } },
    }),
  );
  assert.ok(JSON.parse(base).includes(retrievalCacheKeyVersion));
});

test('cache key：答案键包含模式、模型、提示词、citation 和版本', () => {
  const retrieval = buildRetrievalCacheKey('same query', 5, { project: 'p' });
  const base = buildAnswerCacheKey({
    retrievalKey: retrieval,
    mode: 'fast',
    useDsh: true,
    modelId: 'model-a',
    promptVersion: 'prompt-1',
    citationCheck: 'heuristic',
  });
  assert.equal(
    base,
    answerCacheKey(retrieval, 'fast', true, 'model-a', 'prompt-1', 'heuristic'),
  );
  assert.notEqual(base, buildAnswerCacheKey({
    retrievalKey: retrieval,
    mode: 'deep',
    useDsh: true,
    modelId: 'model-a',
    promptVersion: 'prompt-1',
    citationCheck: 'heuristic',
  }));
  assert.notEqual(base, buildAnswerCacheKey({
    retrievalKey: retrieval,
    mode: 'fast',
    useDsh: true,
    modelId: 'model-b',
    promptVersion: 'prompt-1',
    citationCheck: 'heuristic',
  }));
  assert.notEqual(base, buildAnswerCacheKey({
    retrievalKey: retrieval,
    mode: 'fast',
    useDsh: true,
    modelId: 'model-a',
    promptVersion: 'prompt-2',
    citationCheck: 'heuristic',
  }));
  assert.notEqual(base, buildAnswerCacheKey({
    retrievalKey: retrieval,
    mode: 'fast',
    useDsh: true,
    modelId: 'model-a',
    promptVersion: 'prompt-1',
    citationCheck: 'strict',
    answerConfigVersion: 'answer-config-2',
  }));
  assert.ok(JSON.parse(base).includes(answerCacheVersion));
});

test('cache key：缺失稳定模型或提示词版本时拒绝伪造答案键', () => {
  const retrieval = buildRetrievalCacheKey('query');
  assert.throws(() => buildAnswerCacheKey({
    retrievalKey: retrieval,
    mode: 'auto',
    useDsh: true,
    modelId: '',
    promptVersion: 'prompt-1',
    citationCheck: 'heuristic',
  }), /modelId/);
  assert.throws(() => buildAnswerCacheKey({
    retrievalKey: retrieval,
    mode: 'auto',
    useDsh: true,
    modelId: 'model-a',
    promptVersion: ' ',
    citationCheck: 'heuristic',
  }), /promptVersion/);
});
