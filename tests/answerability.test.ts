import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_ANSWERABILITY_MIN_LEXICAL,
  DEFAULT_ANSWERABILITY_MIN_SCORE,
  assessAnswerability,
} from '../src/answer/answerability.js';
import type { SearchHit } from '../src/types.js';

function hit(rank: number, lexical: number, score: number): SearchHit {
  return {
    uri: `viking://kb/A.md#${rank}`,
    heading: `标题${rank}`,
    rank,
    score,
    lexical,
    snippet: '...',
  };
}

test('answerability：默认阈值常量与校准结果一致', () => {
  assert.equal(DEFAULT_ANSWERABILITY_MIN_LEXICAL, 0.045);
  assert.equal(DEFAULT_ANSWERABILITY_MIN_SCORE, 0.355);
});

test('answerability：空结果判 no-results，best 值为 0', () => {
  assert.deepEqual(assessAnswerability([]), {
    answerable: false,
    reason: 'no-results',
    bestLexical: 0,
    bestScore: 0,
  });
});

test('answerability：top1 lexical 低于下限判 low-lexical（即使 score 很高）', () => {
  const result = assessAnswerability([hit(1, 0.02, 0.9)]);
  assert.equal(result.answerable, false);
  assert.equal(result.reason, 'low-lexical');
  assert.equal(result.bestLexical, 0.02);
  assert.equal(result.bestScore, 0.9);
});

test('answerability：top1 score 低于下限判 low-score（即使 lexical 达标）', () => {
  const result = assessAnswerability([hit(1, 0.3, 0.3)]);
  assert.equal(result.answerable, false);
  assert.equal(result.reason, 'low-score');
  assert.equal(result.bestLexical, 0.3);
  assert.equal(result.bestScore, 0.3);
});

test('answerability：lexical 与 score 都低时先报 low-lexical', () => {
  const result = assessAnswerability([hit(1, 0.01, 0.2)]);
  assert.equal(result.answerable, false);
  assert.equal(result.reason, 'low-lexical');
});

test('answerability：健康的 top1 判可回答，无 reason', () => {
  const result = assessAnswerability([hit(1, 0.2, 0.8)]);
  assert.equal(result.answerable, true);
  assert.equal(result.reason, undefined);
  assert.equal(result.bestLexical, 0.2);
  assert.equal(result.bestScore, 0.8);
});

test('answerability：边界值——恰好等于下限视为可回答（严格小于才弃权）', () => {
  const result = assessAnswerability([
    hit(1, DEFAULT_ANSWERABILITY_MIN_LEXICAL, DEFAULT_ANSWERABILITY_MIN_SCORE),
  ]);
  assert.equal(result.answerable, true);
  assert.equal(result.reason, undefined);
});

test('answerability：略低于边界（浮点差值）仍弃权', () => {
  const lexical = assessAnswerability([hit(1, DEFAULT_ANSWERABILITY_MIN_LEXICAL - 1e-9, 0.9)]);
  assert.equal(lexical.answerable, false);
  assert.equal(lexical.reason, 'low-lexical');

  const score = assessAnswerability([hit(1, 0.9, DEFAULT_ANSWERABILITY_MIN_SCORE - 1e-9)]);
  assert.equal(score.answerable, false);
  assert.equal(score.reason, 'low-score');
});

test('answerability：多个结果只看 top1，后续高分不能救回', () => {
  const results = [hit(1, 0.02, 0.3), hit(2, 0.9, 0.99), hit(3, 0.8, 0.95)];
  const result = assessAnswerability(results);
  assert.equal(result.answerable, false);
  assert.equal(result.reason, 'low-lexical');
  assert.equal(result.bestLexical, 0.02);
  assert.equal(result.bestScore, 0.3);
});

test('answerability：top1 健康时后续低分不影响判定', () => {
  const results = [hit(1, 0.2, 0.8), hit(2, 0.01, 0.2)];
  const result = assessAnswerability(results);
  assert.equal(result.answerable, true);
  assert.equal(result.bestLexical, 0.2);
  assert.equal(result.bestScore, 0.8);
});

test('answerability：支持自定义阈值', () => {
  const strict = assessAnswerability([hit(1, 0.1, 0.5)], { minLexical: 0.2, minScore: 0.6 });
  assert.equal(strict.answerable, false);
  assert.equal(strict.reason, 'low-lexical');

  const relaxed = assessAnswerability([hit(1, 0.03, 0.31)], { minLexical: 0.02, minScore: 0.3 });
  assert.equal(relaxed.answerable, true);
});
