import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distillAnswer } from '../src/answer/distill.js';

for (const [source, expected] of [
  ['集货扫描入口是 scan_all()。', '集货扫描入口是 scan_all()。'],
  ['- 集货扫描标记为 GLASS_ONLY。', '集货扫描标记为 GLASS_ONLY。'],
  ['-12.5 度时停止集货扫描。', '-12.5 度时停止集货扫描。'],
  ['24 小时内完成集货扫描。', '24 小时内完成集货扫描。'],
  ['1. 集货扫描上限按 count * 2 计算。', '集货扫描上限按 count * 2 计算。'],
] as const) {
  test('抽取保留数字和代码符号 ' + source, () => {
    const answer = distillAnswer('集货扫描', [{ uri: 'manual', heading: '规则', text: source }]);
    assert.equal(answer.points[0]?.text, expected);
  });
}
