/**
 * Phase 1 验收记录的自洽性锁（T9-F 独立测试，只增不删）。
 *
 * 背景：T9 审查的 F1（Important）就是**验收记录静默丢了一条已登记风险**（R-45）+ 处置计数抄错
 * （12 D / 7 M / 63 项 → 实际 10 D / 8 M / 62 项）。文档没有门禁，这类错误只能靠人工复查发现。
 * 本文件把它变成可执行断言：`docs/development/verification/m2-phase1-acceptance.md` §2/§4 的表格行数、编号集合与
 * §4 引言里的统计行必须彼此自洽，且 62 条 R 编号不得缺项、不得重复计入。
 *
 * 只读：读 `docs/development/verification/m2-phase1-acceptance.md` 与 `CHANGELOG.md` 的文本，不写任何文件、不起服务。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

/**
 * 只读目标。`SYNAPTEX_ACCEPTANCE_DOC` 仅用于**变异自检**（把文档副本改坏后确认本用例真的会红，
 * 证明断言不是恒真）；正常门禁不设置该变量。
 */
const ACCEPTANCE_PATH = process.env.SYNAPTEX_ACCEPTANCE_DOC ?? path.join(WORKSPACE_ROOT, 'docs', 'development', 'verification', 'm2-phase1-acceptance.md');
const CHANGELOG_PATH = path.join(WORKSPACE_ROOT, 'CHANGELOG.md');

/** board §5 的完整编号集合（R-01…R-62）：62 条，一条都不能在这份公开记录里消失。 */
const ALL_IDS: readonly string[] = Array.from({ length: 62 }, (_unused, index) => `R-${String(index + 1).padStart(2, '0')}`);
/** 本次 T9 实际「补测/改写」的 7 条（P 组）。它们按设计不在 §4 残余表里，只以计数出现。 */
const P_IDS: readonly string[] = ['R-38', 'R-41', 'R-48', 'R-49', 'R-50', 'R-53', 'R-60'];

const LINES: readonly string[] = readFileSync(ACCEPTANCE_PATH, 'utf8').split(/\r?\n/);

function findIndex(pattern: RegExp, from = 0): number {
  for (let i = from; i < LINES.length; i += 1) {
    if (pattern.test(LINES[i] ?? '')) return i;
  }
  return -1;
}

/** 取 `[start, end)` 之间的行（end 为下一个小节标题所在行）；找不到边界就抛错，避免静默空切片。 */
function section(startPattern: RegExp, endPattern: RegExp): string[] {
  const start = findIndex(startPattern);
  assert.notEqual(start, -1, `找不到小节起点 ${String(startPattern)}`);
  const end = findIndex(endPattern, start + 1);
  assert.notEqual(end, -1, `找不到小节终点 ${String(endPattern)}`);
  return LINES.slice(start, end);
}

/** 表格首列形如 `| R-45 | ...` 的编号（保序）。 */
function tableIds(block: readonly string[]): string[] {
  return block
    .map((line) => /^\|\s*(R-\d{2})\s*\|/.exec(line)?.[1])
    .filter((id): id is string => id !== undefined);
}

/** 一行里出现的全部 R 编号（用于 §4.4 的 bullet 清单）。 */
function idsInLine(line: string): string[] {
  return (line.match(/R-\d{2}/g) ?? []).filter((id, index, all) => all.indexOf(id) === index);
}

function toSorted(ids: readonly string[]): string[] {
  return [...ids].sort();
}

function distinct(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

describe('Phase 1 验收记录自洽性（§2 / §4 行数与 62 条 R 编号）', () => {
  it('§2 手工表与 §4.3 手工表逐条对齐，§4 四类清单不丢项、不重复计数', () => {
    // —— §2 手工项（8 行）与 §4.3（8 行）必须是同一集合 ——
    const manualIds = tableIds(section(/^## 2\. 手工检查/, /^## 3\./));
    const mIds = tableIds(section(/^### 4\.3/, /^### 4\.4/));
    assert.equal(manualIds.length, 8, `§2 手工表应为 8 行，实际 ${manualIds.length}`);
    assert.equal(mIds.length, 8, `§4.3 待人工表应为 8 行，实际 ${mIds.length}`);
    assert.deepEqual(toSorted(manualIds), toSorted(mIds), '§2 与 §4.3 的手工项集合必须一致');

    // —— F1 回归锁：R-45 必须同时出现在两张手工表里 ——
    assert.ok(mIds.includes('R-45'), '§4.3 丢了 R-45（跨进程 SQLITE_BUSY）');
    assert.ok(manualIds.includes('R-45'), '§2 手工表丢了 R-45');

    // —— §4.1 记残余（24 条 R）与 §4.2 部分闭合/待裁决（3 条）——
    const rIds = tableIds(section(/^### 4\.1/, /^### 4\.2/));
    const xIds = tableIds(section(/^### 4\.2/, /^### 4\.3/));
    assert.equal(rIds.length, 24, `§4.1 记残余应为 24 行，实际 ${rIds.length}`);
    assert.equal(xIds.length, 3, `§4.2 部分闭合/待裁决应为 3 行，实际 ${xIds.length}`);
    assert.equal(distinct(rIds).length, 24, '§4.1 出现重复编号');

    // —— §4.4：D 9 条已回填 + 1 条未回填（R-37），C 12 条 ——
    const filledLine = LINES.find((line) => line.includes('D（已回填')) ?? '';
    const missingLine = LINES.find((line) => line.includes('D（未回填')) ?? '';
    const closedLine = LINES.find((line) => line.includes('C（已闭合')) ?? '';
    assert.notEqual(filledLine, '', '找不到「D（已回填…」清单');
    assert.notEqual(missingLine, '', '找不到「D（未回填…」清单');
    assert.notEqual(closedLine, '', '找不到「C（已闭合…」清单');
    const dFilled = idsInLine(filledLine);
    const dMissing = idsInLine(missingLine);
    const cIds = idsInLine(closedLine);
    assert.equal(dFilled.length, 9, `D 已回填应为 9 条，实际 ${dFilled.length}`);
    assert.deepEqual(dMissing, ['R-37'], `D 未回填应只有 R-37，实际 ${dMissing.join(',')}`);
    assert.equal(cIds.length, 12, `C 已闭合应为 12 条，实际 ${cIds.length}`);

    // —— 集合运算：62 条 R 必须 = 7 P + 10 D + 12 C + 24 R + 8 M + 1 X，且各归一类 ——
    const enumerated = distinct([...rIds, ...xIds, ...mIds, ...dFilled, ...dMissing, ...cIds]);
    assert.equal(enumerated.length, 55, `§4 逐条列出的编号应为 55 条（62 − 7 条 P），实际 ${enumerated.length}`);
    for (const id of enumerated) {
      assert.ok(ALL_IDS.includes(id), `出现越界/拼错编号 ${id}`);
    }
    const pFromComplement = ALL_IDS.filter((id) => !enumerated.includes(id));
    assert.deepEqual(toSorted(pFromComplement), toSorted(P_IDS), '62 条 R 的补集必须正好是 7 条 P（多一条=丢项，少一条=重复计入）');
    const xOnly = xIds.filter((id) => !cIds.includes(id));
    assert.deepEqual(toSorted(xOnly), ['R-30'], '§4.2 里唯一未并入 C 的待裁决项应为 R-30');

    // —— §4 引言的统计行必须与上面实测一致 ——
    const summaryLine = LINES.find((line) => /\d+ P \/ \d+ D \/ \d+ C \/ \d+ R \/ \d+ M \/ \d+ X = \d+ 条/.test(line)) ?? '';
    assert.notEqual(summaryLine, '', '找不到 §4 的处置统计行');
    const summary = /(\d+) P \/ (\d+) D \/ (\d+) C \/ (\d+) R \/ (\d+) M \/ (\d+) X = (\d+) 条/.exec(summaryLine);
    assert.ok(summary, `统计行格式不符：${summaryLine}`);
    const [, p, d, c, r, m, x, total] = summary;
    assert.deepEqual(
      [Number(p), Number(d), Number(c), Number(r), Number(m), Number(x), Number(total)],
      [P_IDS.length, dFilled.length + dMissing.length, cIds.length, rIds.length, mIds.length, xOnly.length, ALL_IDS.length],
      '§4 统计行的数字必须等于各表实测（7 P / 10 D / 12 C / 24 R / 8 M / 1 X = 62 条）',
    );

    // —— CHANGELOG 的「N 条手工验收项」必须与 §4.3 行数一致（F1 的另一半）——
    const changelog = readFileSync(CHANGELOG_PATH, 'utf8');
    const declared = /(\d+) 条手工验收项/.exec(changelog);
    assert.ok(declared, 'CHANGELOG 的 Known limits 段应写明手工验收项条数');
    assert.equal(Number(declared[1]), mIds.length, 'CHANGELOG 的手工验收项条数必须等于 §4.3 行数');
  });
});
