import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_CITATION_KEEP_SUPPORT,
  DEFAULT_CITATION_MIN_SUPPORT,
  checkPointSupport,
  filterSupportedPoints,
} from '../src/answer/citation-check.js';
import type { KbSection } from '../src/types.js';

const URI = 'viking://kb/A.md';
const CITATION = `${URI}#施法主链路`;

const MAIN: KbSection = {
  uri: URI,
  heading: '施法主链路',
  level: 2,
  text: 'UI 输入后进入逻辑校验，然后由 CastSkill.cs 的 Cast 方法通知表现层。技能 177 的缩放特效在 ShowSkillButtonScaleTween 中处理。',
};

const POOL: KbSection = {
  uri: URI,
  heading: '对象池',
  level: 2,
  text: '对象池复用与销毁规则：禁止直接销毁，复用前必须重置。',
};

test('citation-check：词面一致的答案点被支持，score=1', () => {
  const result = checkPointSupport({ text: 'UI 输入后进入逻辑校验', citations: [CITATION] }, [MAIN]);
  assert.equal(result.supported, true);
  assert.equal(result.score, 1);
  assert.equal(result.reason, undefined);
});

test('citation-check：无关内容判不支持（low-coverage）', () => {
  const result = checkPointSupport(
    { text: '服务器部署使用 Kubernetes 集群', citations: [CITATION] },
    [MAIN],
  );
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'low-coverage');
});

test('citation-check：citation 指向不存在的 section 判 missing-section', () => {
  const result = checkPointSupport({ text: '任意结论', citations: [`${URI}#不存在的标题`] }, [MAIN]);
  assert.equal(result.supported, false);
  assert.equal(result.score, 0);
  assert.equal(result.reason, 'missing-section');
});

test('citation-check：文件锚点缺失直接判不支持，锚点存在则正常', () => {
  const missing = checkPointSupport(
    { text: 'BuffManager.cs 负责通知表现层', citations: [CITATION] },
    [MAIN],
  );
  assert.equal(missing.supported, false);
  assert.equal(missing.reason, 'anchor-missing');

  const present = checkPointSupport(
    { text: 'CastSkill.cs 的 Cast 方法通知表现层', citations: [CITATION] },
    [MAIN],
  );
  assert.equal(present.supported, true);
});

test('citation-check：数字不一致只降权（score*0.5），不直接判死', () => {
  const result = checkPointSupport({ text: '技能 999 的缩放特效', citations: [CITATION] }, [MAIN]);
  assert.equal(result.supported, true);
  assert.equal(result.score, 0.5);
  assert.equal(result.reason, 'number-mismatch');

  const strict = checkPointSupport(
    { text: '技能 999 的缩放特效', citations: [CITATION] },
    [MAIN],
    { minSupport: 0.6 },
  );
  assert.equal(strict.supported, false);
  assert.equal(strict.reason, 'number-mismatch');
});

test('citation-check：多个 citation 取最高分，任一支持即支持', () => {
  const result = checkPointSupport(
    { text: 'UI 输入后进入逻辑校验', citations: [`${URI}#对象池`, CITATION] },
    [MAIN, POOL],
  );
  assert.equal(result.supported, true);
  assert.equal(result.score, 1);
});

test('citation-check：纯停用词短句视为支持，避免误杀', () => {
  const result = checkPointSupport({ text: '可以', citations: [CITATION] }, [MAIN]);
  assert.equal(result.supported, true);
  assert.equal(result.score, 1);
});

test('citation-check：停用词只降噪，不把有内容的点误杀', () => {
  const result = checkPointSupport(
    { text: '我们需要使用对象池的复用与销毁方法', citations: [`${URI}#对象池`] },
    [MAIN, POOL],
  );
  assert.equal(result.supported, true);
  assert.ok(result.score >= DEFAULT_CITATION_MIN_SUPPORT);
});

test('citation-check：filterSupportedPoints 丢弃不支持点并重算 digest', () => {
  const supported = { text: 'UI 输入后进入逻辑校验', citations: [CITATION] };
  const unsupported = { text: '服务器部署使用 Kubernetes 集群', citations: [`${URI}#对象池`] };
  const answer = {
    points: [supported, unsupported],
    citations: [CITATION, `${URI}#对象池`],
    chars: supported.text.length + unsupported.text.length,
    tokensEstimate: 20,
  };
  const sections = new Map([
    ['施法主链路', MAIN],
    ['对象池', POOL],
  ]);
  const filtered = filterSupportedPoints(answer, (citation) => {
    const hash = citation.indexOf('#');
    return sections.get(citation.slice(hash + 1)) ?? null;
  });
  assert.equal(filtered.checked, 2);
  assert.equal(filtered.dropped, 1);
  assert.deepEqual(filtered.answer.points, [supported]);
  assert.deepEqual(filtered.answer.citations, [CITATION]);
  assert.equal(filtered.answer.chars, supported.text.length);
  assert.equal(filtered.answer.tokensEstimate, Math.ceil(supported.text.length / 2));
});

test('citation-check：全部支持时 filterSupportedPoints 返回原对象', () => {
  const answer = {
    points: [{ text: 'UI 输入后进入逻辑校验', citations: [CITATION] }],
    citations: [CITATION],
    chars: 12,
    tokensEstimate: 6,
  };
  const filtered = filterSupportedPoints(answer, (citation) => (citation === CITATION ? MAIN : null));
  assert.equal(filtered.dropped, 0);
  assert.equal(filtered.answer, answer);
});

test('citation-check：默认阈值常量与设计一致', () => {
  assert.equal(DEFAULT_CITATION_MIN_SUPPORT, 0.45);
  assert.equal(DEFAULT_CITATION_KEEP_SUPPORT, 0.8);
});
