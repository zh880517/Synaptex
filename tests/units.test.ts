import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { RuleExtractor, ruleExtract } from '../src/units/rule-extractor.js';
import { extractSections } from '../src/units/pipeline.js';
import { UnitStore } from '../src/units/store.js';
import type { KbSection } from '../src/types.js';

function section(heading: string, text: string, uri = 'viking://kb/A.md'): KbSection {
  return { uri, heading, level: 2, text };
}

function tempStore(): { dir: string; store: UnitStore } {
  const dir = mkdtempSync(path.join(tmpdir(), 'synaptex-units-test-'));
  return { dir, store: new UnitStore(path.join(dir, 'units.db')) };
}

test('ruleExtract：类型、anchors、summary 与 unverified', () => {
  const unit = ruleExtract(section(
    '2.1 施法约束 [核心]',
    '禁止在 CheckCastCond 里产生副作用。入口见 LogicSkillComp.cs:589-620，另见 SkillDefine.cs。',
  ));
  assert.equal(unit.type, 'rule');
  assert.equal(unit.source.heading, '2.1 施法约束 [核心]');
  assert.equal(unit.verificationState, 'unverified');
  assert.ok(unit.anchors.some((a) => a.value.includes('LogicSkillComp.cs:589-620')));
  assert.ok(unit.anchors.some((a) => a.value.includes('SkillDefine.cs')));
  assert.ok(unit.spikeSummary.length <= 80);

  assert.equal(ruleExtract(section('主链路流程', 'UI → 逻辑 → 表现。')).type, 'skill');
  assert.equal(ruleExtract(section('字段含义', 'm_LockID 是锁定 ID。')).type, 'fact');
});

test('extractSections：单篇提取失败不中断整批', async () => {
  const { dir, store } = tempStore();
  try {
    const sections = [
      section('正常章节', '正常内容。'),
      section('坏章节', '坏内容。'),
    ];
    const extractor = {
      name: 'flaky-v1',
      async extract(input: KbSection) {
        if (input.heading === '坏章节') throw new Error('LLM timeout');
        return {
          type: 'fact' as const,
          triggerWhen: input.heading,
          anchors: [],
          spikeSummary: '正常',
          detail: '正常',
          verificationState: 'unverified' as const,
          source: { uri: input.uri, heading: input.heading },
        };
      },
    };
    const stats = await extractSections(sections, store, extractor, { project: 'mltrunk', scope: 'project' });
    assert.equal(stats.created, 1);
    assert.equal(stats.failed.length, 1);
    assert.equal(stats.failed[0]?.heading, '坏章节');
    assert.equal(store.counts().draft, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractSections：幂等、更新、staging 状态', async () => {
  const { dir, store } = tempStore();
  try {
    const sections = [
      section('技能施法主链路', 'UI 按键进入施法，逻辑校验后 Cast。见 LogicSkill.cs:10。'),
      section('对象池约束', '禁止直接销毁被引用对象。见 PoolManager.cs:20。'),
    ];
    const extractor = new RuleExtractor();
    const first = await extractSections(sections, store, extractor, { project: 'mltrunk', scope: 'project' });
    assert.deepEqual(
      { created: first.created, updated: first.updated, skipped: first.skipped, units: first.units },
      { created: 2, updated: 0, skipped: 0, units: 2 },
    );
    assert.deepEqual(store.counts(), { draft: 2, active: 0, rejected: 0 });

    const second = await extractSections(sections, store, extractor, { project: 'mltrunk', scope: 'project' });
    assert.equal(second.skipped, 2);
    assert.equal(second.created + second.updated, 0);

    const changed = [section('技能施法主链路', 'UI 按键进入施法，逻辑校验后 Cast，新增预测回滚。')];
    const third = await extractSections(changed, store, extractor, { project: 'mltrunk', scope: 'project' });
    assert.equal(third.updated, 1);

    const pool = store.getBySource('viking://kb/A.md', '对象池约束');
    assert.ok(pool);
    assert.equal(store.setStatus(pool.id, 'active'), true);
    assert.equal(store.list('active').length, 1);

    const fourth = await extractSections(sections, store, extractor, { project: 'mltrunk', scope: 'project' });
    assert.equal(fourth.skipped, 1); // 另一篇内容未变
    assert.equal(fourth.updated, 1); // 改过的 section 重新生成 draft
    assert.equal(store.list('active').length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
