import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_MAX_ANSWER_CHARS,
  DEFAULT_PROMPT_CHAR_LIMIT,
  DEFAULT_SECTION_TEXT_LIMIT,
  buildPrompt,
  buildSystemPrompt,
} from '../src/answer/dsh-answerer.js';
import { defaultConfig, loadConfig } from '../src/config.js';
import type { AnswerBudget } from '../src/types.js';
import type { AnswerSection } from '../src/answer/distill.js';

const BUDGET: AnswerBudget = { maxToolCalls: 6, maxSearchCalls: 4, maxExpandCalls: 2 };
const QUERY = '从 UI 输入到 Cast 完整链路经过哪些环节？';

function section(uri: string, heading: string, text: string): AnswerSection {
  return { uri, heading, text };
}

/** 同 buildPrompt 默认 system 段，用于把 prompt 切成 system 与正文两部分。 */
function fastSystem(multiHopPrompt: boolean): string {
  return buildSystemPrompt(false, { multiHopPrompt });
}

test('buildPrompt：E2 实验后缺省输入预算常量为 2400/40000/900', () => {
  assert.equal(DEFAULT_SECTION_TEXT_LIMIT, 2_400);
  assert.equal(DEFAULT_PROMPT_CHAR_LIMIT, 40_000);
  assert.equal(DEFAULT_MAX_ANSWER_CHARS, 900);
});

test('buildPrompt：缺省使用 2400/40000 且 system 写 900 字', () => {
  const sections = Array.from({ length: 18 }, (_, index) =>
    section(`viking://kb/${index + 1}.md`, `标题${index + 1}`, '字'.repeat(3000)));
  const prompt = buildPrompt({
    query: QUERY,
    sections,
    useTools: false,
    budget: BUDGET,
  });
  const system = buildSystemPrompt(false, {});
  assert.ok(prompt.startsWith(system));
  assert.ok(system.includes('总长不超过 900 字'));
  assert.ok(system.includes('如果问题包含多个子问题'));
  const body = prompt.slice(system.length);
  // 缺省 promptCharLimit=40000：18×(2400+headers) 超出，尾部队列被护栏裁掉。
  assert.ok(body.length <= 40_000, `body=${body.length} 超出缺省护栏 40000`);
  assert.equal(body.includes('[S18]'), false);
  const included = (body.match(/\[S\d+\] /g) ?? []).length;
  assert.ok(included >= 15 && included < 18, `included=${included}`);
  // 缺省 sectionTextLimit=2400：S1 正文保留 2400 字，第 2401 起截断。
  assert.ok(body.includes(`[S1] viking://kb/1.md#标题1\n${'字'.repeat(2400)}`));
  assert.equal(body.includes('字'.repeat(2401)), false);
});

test('buildPrompt：sectionTextLimit 逐 section 截断正文', () => {
  const sections = [
    section('viking://kb/1.md', '一', '甲'.repeat(1200)),
    section('viking://kb/2.md', '二', '乙'.repeat(1200)),
  ];
  const prompt = buildPrompt({
    query: QUERY,
    sections,
    useTools: false,
    budget: BUDGET,
    multiHopPrompt: false,
    sectionTextLimit: 100,
  });
  assert.ok(prompt.includes(`[S1] viking://kb/1.md#一\n${'甲'.repeat(100)}`));
  assert.ok(prompt.includes(`[S2] viking://kb/2.md#二\n${'乙'.repeat(100)}`));
  // 第 101 个字起被截掉。
  assert.equal(prompt.includes('甲'.repeat(101)), false);
  assert.equal(prompt.includes('乙'.repeat(101)), false);
});

test('buildPrompt：promptCharLimit 是含 headers 的正文总护栏，剩余不足时截断或停止追加', () => {
  const sections = Array.from({ length: 15 }, (_, index) =>
    section(`viking://kb/${index + 1}.md`, `标题${index + 1}`, '汉'.repeat(2400)));
  const promptCharLimit = 2000;
  const prompt = buildPrompt({
    query: QUERY,
    sections,
    useTools: false,
    budget: BUDGET,
    multiHopPrompt: false,
    sectionTextLimit: 2400,
    promptCharLimit,
  });
  const system = fastSystem(false);
  assert.ok(prompt.startsWith(system));
  const body = prompt.slice(system.length);
  assert.ok(body.length <= promptCharLimit, `body=${body.length} 超出护栏 ${promptCharLimit}`);
  // 预算只够 S1（且正文被剩余预算截断），后续 section 停止追加。
  assert.ok(body.includes('[S1] viking://kb/1.md#标题1\n'));
  assert.equal(body.includes('[S2]'), false);
  assert.equal(body.includes('[S15]'), false);
});

test('buildPrompt：多 section 时按预算顺序追加并截断最后一个 section', () => {
  const sections = Array.from({ length: 15 }, (_, index) =>
    section(`viking://kb/${index + 1}.md`, `标题${index + 1}`, '典'.repeat(200)));
  const promptCharLimit = 1200;
  const prompt = buildPrompt({
    query: QUERY,
    sections,
    useTools: false,
    budget: BUDGET,
    multiHopPrompt: false,
    sectionTextLimit: 200,
    promptCharLimit,
  });
  const body = prompt.slice(fastSystem(false).length);
  assert.ok(body.length <= promptCharLimit);
  // 早期 section 完整保留，末尾 section 不出现；不是 15×200 无上限。
  assert.ok(body.includes(`[S1] viking://kb/1.md#标题1\n${'典'.repeat(200)}`));
  assert.equal(body.includes('[S15]'), false);
  assert.ok(body.length > 800);
});

test('buildPrompt：promptCharLimit=0 时不追加任何 section，回退工具搜索提示', () => {
  const prompt = buildPrompt({
    query: QUERY,
    sections: [section('viking://kb/1.md', '一', '甲'.repeat(500))],
    useTools: true,
    budget: BUDGET,
    multiHopPrompt: false,
    promptCharLimit: 0,
  });
  assert.equal(prompt.includes('[S1]'), false);
  assert.ok(prompt.includes('（无，先用 knowledge_search 搜索）'));
});

test('buildPrompt：multiHopPrompt=true 在 fast/deep system prompt 追加自条件化多跳段', () => {
  const sections = [section('viking://kb/1.md', '一', '甲')];
  const fast = buildPrompt({ query: QUERY, sections, useTools: false, budget: BUDGET, multiHopPrompt: true });
  assert.ok(fast.includes('如果问题包含多个子问题'));
  assert.ok(fast.includes('先在心中拆成 2~4 个'));
  assert.ok(fast.includes('按原问句顺序组织'));
  assert.ok(fast.includes('每条只引用一个 section'));
  assert.ok(fast.includes('机制/条件/数字/锚点'));

  const deep = buildPrompt({ query: QUERY, sections, useTools: true, budget: BUDGET, multiHopPrompt: true });
  assert.ok(deep.includes('如果问题包含多个子问题'));
  assert.ok(deep.includes('工具预算：最多 6 次调用'));
});

test('buildPrompt：multiHopPrompt=false 时多跳段消失（fast/deep 都不出现）', () => {
  const sections = [section('viking://kb/1.md', '一', '甲')];
  const fast = buildPrompt({ query: QUERY, sections, useTools: false, budget: BUDGET, multiHopPrompt: false });
  assert.equal(fast.includes('如果问题包含多个子问题'), false);
  assert.equal(fast.includes('先在心中拆成 2~4 个'), false);

  const deep = buildPrompt({ query: QUERY, sections, useTools: true, budget: BUDGET, multiHopPrompt: false });
  assert.equal(deep.includes('如果问题包含多个子问题'), false);
});

test('buildPrompt：缺省 multiHopPrompt=true 且答案字数用 900', () => {
  const prompt = buildPrompt({
    query: QUERY,
    sections: [section('viking://kb/1.md', '一', '甲')],
    useTools: false,
    budget: BUDGET,
  });
  assert.ok(prompt.includes('如果问题包含多个子问题'));
  assert.ok(prompt.includes('总长不超过 900 字'));
});

test('buildPrompt：maxAnswerChars 写入 system prompt 字数预算', () => {
  const prompt = buildPrompt({
    query: QUERY,
    sections: [section('viking://kb/1.md', '一', '甲')],
    useTools: false,
    budget: BUDGET,
    maxAnswerChars: 800,
  });
  assert.ok(prompt.includes('总长不超过 800 字'));
  assert.equal(prompt.includes('总长不超过 900 字'), false);
});

test('buildSystemPrompt：多跳开关与答案字数预算可独立控制', () => {
  const plain = buildSystemPrompt(false, { multiHopPrompt: false });
  assert.ok(plain.includes('总长不超过 900 字'));
  assert.equal(plain.includes('如果问题包含多个子问题'), false);

  const multiHop = buildSystemPrompt(true, { multiHopPrompt: true, maxAnswerChars: 700 });
  assert.ok(multiHop.includes('总长不超过 700 字'));
  assert.ok(multiHop.includes('如果问题包含多个子问题'));
});

test('config：M1.1b E2 输入/输出预算默认值与 merge 覆盖', () => {
  const defaults = defaultConfig().answer;
  assert.equal(defaults?.sectionTextLimit, 2_400);
  assert.equal(defaults?.promptCharLimit, 40_000);
  assert.equal(defaults?.maxAnswerChars, 900);
  assert.equal(defaults?.multiHopPrompt, true);

  const dir = mkdtempSync(join(tmpdir(), 'synaptex-m11b-config-'));
  try {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ answer: { sectionTextLimit: 3000, multiHopPrompt: false } }), 'utf8');
    const merged = loadConfig(file);
    assert.equal(merged.answer?.sectionTextLimit, 3000);
    assert.equal(merged.answer?.multiHopPrompt, false);
    // 未显式覆盖的字段保留默认值。
    assert.equal(merged.answer?.promptCharLimit, 40_000);
    assert.equal(merged.answer?.maxAnswerChars, 900);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
