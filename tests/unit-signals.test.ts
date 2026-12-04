import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sectionKey } from '../src/kb/section.js';
import { computeUnitBoosts } from '../src/units/signals.js';
import type { UnitRecord } from '../src/units/types.js';
import type { GatewayConfig } from '../src/types.js';

const CONFIG: GatewayConfig = {
  topK: 5,
  candidateLimit: 20,
  maxPerDoc: 2,
  docWeight: 0.45,
  lexWeight: 0.55,
  headingBonus: 0.15,
  bodyBonus: 0.03,
  existenceCoverage: 0.8,
  minLexical: 0,
  unitWeight: 0.5,
};

function unit(overrides: Partial<UnitRecord> = {}): UnitRecord {
  return {
    id: 'unit_1',
    project: 'mltrunk',
    scope: 'project',
    type: 'fact',
    triggerWhen: '查询 ELO/MMR 匹配算法时',
    anchors: [{ kind: 'file', value: 'Match.cs:10' }],
    spikeSummary: 'KB 没有 ELO/MMR 算法，只有排位模式',
    detail: '无匹配算法实现。',
    verificationState: 'unverified',
    source: { uri: 'viking://kb/B.md', heading: 'ELO 算法' },
    sourceHash: 'hash',
    extractor: 'llm-v1',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

test('computeUnitBoosts：query 命中 trigger/summary 时给 source section 加分', () => {
  const boosts = computeUnitBoosts('ELO/MMR 算法', [unit()], 0.5);
  const key = sectionKey('viking://kb/B.md', 'ELO 算法');
  assert.ok((boosts.get(key) ?? 0) > 0);
});

test('computeUnitBoosts：anchor 出现在 query 中时产生额外信号', () => {
  const boosts = computeUnitBoosts('Match.cs', [unit()], 0.5);
  const key = sectionKey('viking://kb/B.md', 'ELO 算法');
  assert.ok((boosts.get(key) ?? 0) > 0);
});

test('active unit 可把一个原本不突出的 section 提到前面', async () => {
  const { rankSections } = await import('../src/kb/section.js');
  const docs = [
    {
      uri: 'viking://kb/A.md',
      score: 0.8,
      content: '## 其他\n\n普通说明。\n',
    },
    {
      uri: 'viking://kb/B.md',
      score: 0.8,
      content: '## ELO 算法\n\n排位说明。\n',
    },
  ];
  const plain = rankSections('ELO/MMR 算法', docs, CONFIG);
  const boosts = computeUnitBoosts('ELO/MMR 算法', [unit()], CONFIG.unitWeight ?? 0.15);
  const boosted = rankSections('ELO/MMR 算法', docs, CONFIG, 5, undefined, boosts);
  assert.ok(plain.length >= 1 && boosted.length >= 1);
  assert.equal(boosted[0]?.uri, 'viking://kb/B.md');
  assert.equal(boosted[0]?.heading, 'ELO 算法');
});
