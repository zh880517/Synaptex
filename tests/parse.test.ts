import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyAnswer, parseAnswerContent } from '../src/answer/parse.js';
import type { AnswerSection } from '../src/answer/distill.js';

const SECTIONS: readonly AnswerSection[] = [
  { uri: 'viking://kb/A.md', heading: '施法主链路', text: 'UI 输入后进入逻辑校验，然后 Cast。' },
];
const CITATION = 'viking://kb/A.md#施法主链路';

function answerJson(points: Array<{ text: string; citations?: unknown[] }>): string {
  return JSON.stringify({
    answerable: true,
    points: points.map((point) => ({ text: point.text, citations: point.citations ?? ['S1'] })),
  });
}

test('parseAnswerContent：2 参数旧调用等价于默认 5/240/600', () => {
  const content = answerJson([
    { text: '甲'.repeat(300) },
    { text: '乙'.repeat(300) },
    { text: '丙'.repeat(300) },
    { text: '丁' },
  ]);
  const legacy = parseAnswerContent(content, SECTIONS);
  const explicit = parseAnswerContent(content, SECTIONS, {
    maxPoints: 5,
    maxPointChars: 240,
    maxTotalChars: 600,
  });
  assert.deepEqual(legacy, explicit);
  // 240 + 240 + 剩余 120 → 3 点，第三点按总预算截断。
  assert.deepEqual(legacy.points.map((point) => point.text.length), [240, 240, 120]);
  assert.equal(legacy.chars, 600);
  assert.equal(legacy.tokensEstimate, 300);
  assert.deepEqual(legacy.citations, [CITATION]);
});

test('parseAnswerContent：默认最多保留 5 条关键点', () => {
  const content = answerJson(Array.from({ length: 8 }, (_, index) => ({ text: `关键点${index}` })));
  const answer = parseAnswerContent(content, SECTIONS);
  assert.equal(answer.points.length, 5);
  assert.deepEqual(answer.points.map((point) => point.text), [
    '关键点0', '关键点1', '关键点2', '关键点3', '关键点4',
  ]);
});

test('parseAnswerContent：maxPoints 可覆盖点数上限', () => {
  const content = answerJson(Array.from({ length: 4 }, (_, index) => ({ text: `关键点${index}` })));
  const answer = parseAnswerContent(content, SECTIONS, { maxPoints: 2 });
  assert.deepEqual(answer.points.map((point) => point.text), ['关键点0', '关键点1']);
});

test('parseAnswerContent：maxPointChars 截断单条要点', () => {
  const answer = parseAnswerContent(answerJson([{ text: '一二三四五六七八九十' }]), SECTIONS, {
    maxPointChars: 5,
  });
  assert.equal(answer.points[0]?.text, '一二三四五');
  assert.equal(answer.chars, 5);
});

test('parseAnswerContent：超总预算时最后一条点按剩余预算截断而不是跳过', () => {
  const content = answerJson([
    { text: '甲'.repeat(200) },
    { text: '乙'.repeat(200) },
    { text: '丙'.repeat(200) },
  ]);
  const answer = parseAnswerContent(content, SECTIONS, { maxTotalChars: 300 });
  // 旧行为会在第二点超预算时 continue 跳过，这里应保留并截断到剩余 100。
  assert.deepEqual(answer.points.map((point) => point.text.length), [200, 100]);
  assert.equal(answer.points[1]?.text, '乙'.repeat(100));
  assert.equal(answer.chars, 300);
  // 第三点已无剩余预算，直接停止追加。
  assert.equal(answer.points.length, 2);
});

test('parseAnswerContent：总预算不足时优先保留有效 citation 的点，坏点不占预算', () => {
  const content = JSON.stringify({
    answerable: true,
    points: [
      { text: '无引用点', citations: [] },
      { text: '数字引用', citations: [42] },
      { text: '有效点', citations: ['S1'] },
    ],
  });
  const answer = parseAnswerContent(content, SECTIONS);
  assert.deepEqual(answer.points, [{ text: '有效点', citations: [CITATION] }]);
  assert.equal(answer.chars, 3);
});

test('parseAnswerContent：answerable=false 返回空答案', () => {
  assert.deepEqual(
    parseAnswerContent('{"answerable":false,"points":[{"text":"不该出现","citations":["S1"]}]}', SECTIONS),
    emptyAnswer(),
  );
});

test('parseAnswerContent：空 points / 总预算为 0 返回空答案', () => {
  assert.deepEqual(parseAnswerContent('{"answerable":true,"points":[]}', SECTIONS), emptyAnswer());
  assert.deepEqual(
    parseAnswerContent(answerJson([{ text: '关键点' }]), SECTIONS, { maxTotalChars: 0 }),
    emptyAnswer(),
  );
});

test('parseAnswerContent：支持 ```json 代码块并忽略非对象点', () => {
  const content = `\`\`\`json\n${JSON.stringify({
    answerable: true,
    points: [null, 'not-an-object', { text: '  有效点  ', citations: ['S1'] }],
  })}\n\`\`\``;
  const answer = parseAnswerContent(content, SECTIONS);
  assert.deepEqual(answer.points, [{ text: '有效点', citations: [CITATION] }]);
});

test('parseAnswerContent：非法 JSON 直接抛错', () => {
  assert.throws(() => parseAnswerContent('not json', SECTIONS), /JSON/);
});
