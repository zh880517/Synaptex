import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gateway } from '../src/gateway.js';
import { parseSections } from '../src/kb/section.js';
import { qualityCases, qualityCode, qualityDocs, qualitySources } from './helpers/quality-corpus.js';
import { auditCode, citationControls, missingQuestions, organizeContext } from './helpers/quality-experiments.js';
import { breakdown, summarize } from './helpers/quality-report.js';
import { runQuality } from './helpers/quality-run.js';

test('评测语料的证据定位到允许源的确切章节和代码行，留验题按场景隔离', () => {
  assert.equal(new Set(qualityCases.map(item => item.query)).size, 80);
  assert.equal(new Set(qualityCases.map(item => item.id)).size, 80);
  assert.equal(new Set(qualityDocs.map(doc => doc.sourceId + doc.uri)).size, qualityDocs.length);
  for (const scene of ['single', 'multi', 'absent', 'workspace']) {
    const items = qualityCases.filter(item => item.scene === scene);
    assert.equal(items.length, 20);
    assert.equal(items.filter(item => item.holdout).length, 4);
    for (const item of items) {
      assert.equal(item.shouldAbstain, scene === 'absent');
      assert.equal(item.expected.length, scene === 'multi' ? 2 : scene === 'single' ? 1 : 0);
      assert.deepEqual([...item.allowed, ...item.forbidden].sort(), qualitySources.map(s => s.id).sort());
      assert.ok(item.forbidden.includes('retired'));
      if (scene === 'workspace') {
        const code = item.code!;
        assert.equal(qualityCode[code.line - 1], 'export const ' + code.symbol + ' = ' + code.value + ';');
      }
      for (const target of item.expected) {
        assert.ok(item.allowed.includes(target.sourceId));
        const doc = qualityDocs.find(d => d.uri === target.uri && d.sourceId === target.sourceId)!;
        assert.equal(parseSections(doc.uri, doc.content)[target.ordinal]?.text, target.text);
      }
    }
  }
});

test('80 题离线回归经过实际网关、证据读取器和工作区扫描，未映射请求不触达知识源', async () => {
  const rows = await runQuality({ modes: ['auto', 'workspace'] });
  const summary = breakdown(rows);
  assert.equal(rows.length, 80);
  for (const row of rows) {
    assert.equal(row.failed, false, JSON.stringify(row));
    assert.equal(row.forbidden + row.missingCitations + row.invalidCitations + row.invalidGenerated, 0, row.id);
    if (row.scene === 'workspace') {
      assert.equal(row.coverage, 1);
      assert.equal(auditCode(row.reads, row.codeAnswer).correct, 1);
    }
  }
  assert.equal(summary['auto/holdout']!.n, 12);
  assert.equal(summary['auto/single']!.coverage, 1);
  assert.ok(summary.auto!.recall5! >= 0.875);
  assert.ok(summary['auto/multi']!.coverage! >= 0.55);
  assert.ok(summary.auto!.falseAnswerRate! <= 0.35);
  assert.equal(summary.workspace!.recall5, null);
  assert.equal(summary.workspace!.abstainRate, null);
});

test('故障与工具超时不能被计为成功、正确弃权或从分母剔除', async () => {
  const cases = qualityCases.slice(0, 1);
  const rows = [];
  for (const fault of ['offline', 'timeout', 'invalid-citation', 'empty-json'] as const) {
    const [row] = await runQuality({ modes: ['deep'], cases, fault });
    assert.ok(row && row.failed && row.degraded && !row.abstained && !row.answered, fault);
    assert.equal(row.timeout, fault === 'timeout');
    assert.equal(row.fallback, fault !== 'offline');
    if (fault === 'invalid-citation') {
      assert.ok(row.invalidGenerated > 0);
      assert.match(row.misses[0]!, /citation/);
    }
    rows.push(row);
  }
  const [ok] = await runQuality({ modes: ['deep'], cases });
  const summary = summarize([...rows, ok!]);
  assert.equal(summary.failures, 4);
  assert.equal(summary.timeoutRate, 0.2);
  assert.equal(summary.answeredRate, 0.2);
  assert.equal(summary.coverage, 0.2);
  const [workspace] = await runQuality({ modes: ['workspace'], cases: qualityCases.slice(3, 4), fault: 'grep-error' });
  assert.ok(workspace && workspace.failed && workspace.fallback && !workspace.answered);
  assert.equal(workspace.reads.length, 0);
});

test('跨组污染即使没有影响第一名也触发禁止来源指标', async () => {
  class Leaky extends Gateway {
    override async search(...args: Parameters<Gateway['search']>) {
      const result = await super.search(...args);
      result.results.push({ ...result.results[0]!, source: 'retired' });
      return result;
    }
  }
  const [row] = await runQuality({ modes: ['auto'], cases: qualityCases.slice(0, 1), gateway: o => new Leaky(o) });
  assert.ok(row && row.forbidden > 0);
});

test('补搜只针对正文无命中的子问题，重排不新增检索，两者不改变初始候选与普通题预算', async () => {
  const sections = [{ uri: 'u', heading: '温度', text: '冷库温度上限为 8 度。' }];
  assert.deepEqual(missingQuestions('冷库温度，超温处置？', sections), ['超温处置']);
  assert.deepEqual(missingQuestions('超温处置？', sections), []);
  assert.equal(organizeContext('冷库温度，超温处置？', sections), sections);
  const cases = qualityCases.filter(c => ['single-1', 'multi-1', 'multi-4', 'absent-1'].includes(c.id));
  const modes = ['auto' as const];
  const baseline = await runQuality({ cases, modes });
  const supplemented = await runQuality({ cases, modes, strategy: 'supplement' });
  const organized = await runQuality({ cases, modes, strategy: 'organize' });
  for (const [i, original] of baseline.entries()) {
    const extra = supplemented[i]!;
    const ordered = organized[i]!;
    assert.equal(extra.recall5, original.recall5);
    assert.equal(ordered.recall5, original.recall5);
    assert.equal(extra.extraSearches, original.id === 'multi-4' ? 1 : 0);
    assert.ok(extra.toolCalls <= 6);
    assert.equal(ordered.toolCalls, original.toolCalls);
    assert.equal(ordered.forbidden + extra.forbidden, 0);
  }
  assert.ok(summarize(supplemented).coverage! > summarize(baseline).coverage!);
  assert.ok(summarize(organized).coverage! > summarize(baseline).coverage!);
});

test('引用冲突候选拒绝错符号、数字、否定和拼接引用，暴露同义句误杀', async () => {
  const controls = await citationControls();
  assert.equal(controls.filter(c => !c.expected && c.constrained).length, 0);
  assert.equal(controls.filter(c => c.expected && !c.constrained).length, 1);
  const bothOrders = controls.filter(c => c.kind === 'multiple' && c.expected);
  assert.equal(bothOrders.length, 2);
  assert.ok(bothOrders.every(c => c.heuristic && c.strict && c.constrained));
});

test('代码引用只认可实际返回的行，区分跨文件、错行及成功读取而无引用', () => {
  const read = { file: 'src/worker.ts', line: 10, text: 'run()', context: [{ line: 9, text: 'init()' }] };
  const reads = [read, { ...read, line: 12, context: [] }, { ...read, file: 'unused.ts' }];
  const answer = 'src/worker.ts:9-10，src/worker.ts:10-12，src/worker.ts:12-10，unknown.ts:9';
  assert.deepEqual(auditCode(reads, answer), { correct: 1, wrongRange: 2, wrongFile: 1, unreferenced: 1 });
  assert.equal(auditCode([], 'src/worker.ts:10').wrongFile, 1);
});
