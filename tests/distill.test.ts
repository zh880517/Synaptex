import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distillAnswer } from '../src/answer/distill.js';

test('distillAnswer：抽取与查询相关的关键句，带 citation，总长受限', () => {
  const answer = distillAnswer('技能施法主链路', [
    {
      uri: 'viking://kb/flow.md',
      heading: '1. 主链路叙述 [核心]',
      text: '与查询无关的废话。技能施法主链路分四段：UI 输入、逻辑校验、Cast、ISHOW 表现。每段都有独立入口。',
    },
    {
      uri: 'viking://kb/other.md',
      heading: '对象池',
      text: '对象池回收时禁止直接销毁被引用对象。',
    },
  ], { maxPoints: 3, maxChars: 300 });
  assert.ok(answer.points.length >= 1);
  assert.ok(answer.points.some((point) => point.text.includes('四段')));
  assert.ok(answer.citations.includes('viking://kb/flow.md#1. 主链路叙述 [核心]'));
  assert.ok(answer.chars <= 300);
  assert.ok(answer.tokensEstimate > 0);
});

test('distillAnswer：空输入返回空答案', () => {
  assert.deepEqual(distillAnswer('任何问题', []), { points: [], citations: [], chars: 0, tokensEstimate: 0 });
  assert.deepEqual(distillAnswer('', [{ uri: 'u', heading: 'h', text: '内容。' }]), { points: [], citations: [], chars: 0, tokensEstimate: 0 });
});

test('distillAnswer：去重相似句，限制每节最多 2 条', () => {
  const answer = distillAnswer('施法链路', [{
    uri: 'viking://kb/flow.md',
    heading: '施法链路',
    text: '施法链路从 UI 开始。施法链路从 UI 开始。施法链路经过逻辑校验。施法链路经过逻辑校验。施法链路进入 Cast。',
  }], { maxPoints: 5, maxChars: 600 });
  assert.ok(answer.points.length <= 2);
});
