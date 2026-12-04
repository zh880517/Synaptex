import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildGraph } from '../src/graph/build.js';
import { GraphSignals } from '../src/graph/signals.js';
import { GraphStore } from '../src/graph/store.js';
import type { UnitRecord } from '../src/units/types.js';

function unit(id: string, overrides: Partial<UnitRecord> = {}): UnitRecord {
  return {
    id,
    project: 'mltrunk',
    scope: 'project',
    type: 'fact',
    triggerWhen: '查询技能施法链路时',
    anchors: [],
    spikeSummary: '技能施法链路说明',
    detail: 'UI 输入进入逻辑校验，然后 Cast。',
    verificationState: 'unverified',
    source: { uri: 'viking://kb/A.md', heading: `章节 ${id}` },
    sourceHash: 'hash',
    extractor: 'llm-v1',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

test('buildGraph：anchor/source/lexical 边与扩散激活', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'synaptex-graph-test-'));
  const store = new GraphStore(path.join(dir, 'units.db'));
  try {
    const units = [
      unit('u1', { anchors: [{ kind: 'file', value: 'A.cs:10' }] }),
      unit('u2', { anchors: [{ kind: 'file', value: 'A.cs:10' }], source: { uri: 'viking://kb/B.md', heading: 'B 章节' } }),
      unit('u3', { source: { uri: 'viking://kb/A.md', heading: 'A 另一节' }, triggerWhen: '对象池回收约束', spikeSummary: '禁止销毁被引用对象', detail: 'PoolManager 回收。' }),
    ];
    const result = buildGraph(units, store);
    assert.equal(result.units, 3);
    assert.ok(result.byKind.anchor > 0);
    assert.ok(result.byKind.source > 0);
    assert.ok(result.byKind.lexical > 0);

    const signals = GraphSignals.load(units, store, 0.5);
    const boosts = signals.computeBoosts('技能施法链路');
    assert.ok(boosts.size > 0);
    assert.ok([...boosts.values()].some((value) => value > 0));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
