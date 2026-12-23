// 按题号和随机顺序解盲。仅在阅卷结束后运行，不读取模型密钥、不提交正文。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const [directory, ...groups] = process.argv.slice(2);
assert.ok(directory && groups.length, '需要评测目录和各组文件名前缀');
const pairs = [];
for (const group of groups) {
  const read = suffix => JSON.parse(readFileSync(path.join(directory, group + '-' + suffix + '.json'), 'utf8'));
  const answers = read('blind');
  const order = read('key');
  const grades = read('grades');
  assert.equal(answers.length, order.length);
  assert.equal(grades.length, order.length);
  for (const [index, calls] of order.entries()) {
    const { i, texts } = answers[index];
    assert.equal(texts.length, 2);
    const scores = grades.filter(g => g.i === i);
    assert.equal(scores.length, 1);
    assert.equal(scores[0].grades.length, 2);
    assert.deepEqual(calls.map(c => c.baseline).sort(), [false, true]);
    const pair = { group, i };
    for (const [j, call] of calls.entries()) {
      const { facts, error, abstain, cited } = scores[0].grades[j];
      assert.equal(call.i, i);
      assert.equal(call.ok, !!texts[j]);
      assert.ok([error, abstain, cited, ...facts].every(v => typeof v === 'boolean'));
      const correct = call.ok && !error && (facts.length ? facts.every(Boolean) : abstain);
      pair[call.baseline ? 'base' : 'p0'] = { ...call, facts, correct, error, cited, abstain };
    }
    assert.equal(pair.base.facts.length, pair.p0.facts.length);
    assert.deepEqual(pair.base.seeds?.slice(0, 5), pair.p0.seeds?.slice(0, 5));
    pairs.push(pair);
  }
}
function summarize(name) {
  const rows = pairs.map(p => p[name]);
  const pos = rows.filter(r => r.facts.length);
  const facts = pos.flatMap(r => r.facts);
  const elapsed = rows.map(r => r.ms).sort((a,b) => a-b);
  const count = group => [group.filter(r => r.correct).length, group.length];
  return {
    all: count(rows), positive: count(pos), multi: count(pos.filter(r => r.facts.length === 2)),
    single: count(pos.filter(r => r.facts.length === 1)), refusal: count(rows.filter(r => !r.facts.length)),
    facts: [facts.filter(Boolean).length, facts.length], supported: [pos.filter(r => r.correct && r.cited).length, pos.length],
    errors: rows.filter(r => r.error).length, failures: rows.filter(r => !r.ok).length,
    usedTools: rows.filter(r => r.searches || r.expands).length,
    p50: elapsed[Math.ceil(.5 * rows.length)-1], p95: elapsed[Math.ceil(.95 * rows.length)-1],
  };
}
function delta(rows) {
  return { gains: rows.filter(p => !p.base.correct && p.p0.correct).length,
    losses: rows.filter(p => p.base.correct && !p.p0.correct).length, total: rows.length };
}
const same = p => JSON.stringify(p.base.seeds) === JSON.stringify(p.p0.seeds);
console.log(JSON.stringify({
  base: summarize('base'), p0: summarize('p0'), paired: delta(pairs),
  unchangedSeeds: delta(pairs.filter(same)), changedSeeds: delta(pairs.filter(p => !same(p))),
}, null, 2));
