import { checkPointSupport } from '../../src/answer/citation-check.js';
import { CitationVerifier } from '../../src/answer/citation-verifier.js';
import { AnswerService } from '../../src/answer/service.js';
import type { AnswerSection } from '../../src/answer/distill.js';
import { tokenCoverage, tokenize } from '../../src/kb/section.js';
import type { KbSection } from '../../src/types.js';
import type { GrepMatch } from '../../src/workspace/grep.js';

// 离线实验，不能访问题目标签。仅对可明确拆分的复合问题试验，保留原检索范围和工具预算。
function splitQuestion(query: string) {
  return query.split(/[，,；;]|和/u).map(part => part.replace(/[？?]$/, '').trim()).filter(Boolean);
}

function bestEvidence(part: string, sections: readonly AnswerSection[]) {
  const tokens = tokenize(part);
  return sections.map(section => ({
    section, score: tokenCoverage(tokens, tokenize(section.text)),
  })).sort((a, b) => b.score - a.score)[0];
}

export function missingQuestions(query: string, sections: readonly AnswerSection[]) {
  const parts = splitQuestion(query);
  if (parts.length < 2) return [];
  // 没有任何正文词命中才允许补搜。命中了相似词但答非所问的情形单列为局限。
  return parts.filter(part => tokenize(part).size && !bestEvidence(part, sections)?.score);
}

export function organizeContext(query: string, sections: readonly AnswerSection[]) {
  const parts = splitQuestion(query);
  if (parts.length < 2) return sections;
  const selected = new Set<AnswerSection>();
  for (const part of parts) {
    const best = bestEvidence(part, sections);
    if (!best?.score) return sections;
    selected.add(best.section);
  }
  return [...new Set([...selected, ...sections])];
}

/** 仅核对离线替身实际收到的行，既不拦截线上输出，也不将两次不连续命中间的行视为已读。 */
export function auditCode(reads: GrepMatch[], text: string) {
  const files = new Map<string, Set<number>>();
  for (const read of reads) {
    const lines = files.get(read.file) ?? new Set<number>();
    lines.add(read.line);
    for (const context of read.context) lines.add(context.line);
    files.set(read.file, lines);
  }
  const cited = new Set<string>();
  let wrongFile = 0;
  let wrongRange = 0;
  let correct = 0;
  for (const match of text.matchAll(/([\w./-]+\.\w+):(\d+)(?:-(\d+))?/g)) {
    const file = match[1]!;
    const lines = files.get(file);
    const from = Number(match[2]);
    const to = Number(match[3] ?? match[2]);
    if (!lines) wrongFile++;
    else if (from < 1 || to < from || [...lines].filter(line => line >= from && line <= to).length !== to - from + 1) wrongRange++;
    else {
      cited.add(file);
      correct++;
    }
  }
  return { unreferenced: files.size - cited.size, wrongFile, wrongRange, correct };
}

// 固定证据，独立比较词面启发式、strict 的三档分流（中间档用逐字替身）及候选约束。
// 输入不来自检索排行，不计入 80 题的成功率。多引用样本必须由同一条原文独立支持。
const controls: Array<[string, string, string[], boolean]> = [
  ['negation', '隔夜投递支持自取。', ['隔夜投递不支持自取。'], false],
  ['negation', '回单导出不会扣费。', ['回单导出会扣费。'], false],
  ['negation', '回单导出免费。', ['回单导出不会扣费。'], true],
  ['negation', '隔夜投递不支持自取。', ['隔夜投递不支持自取。'], true],
  ['number', '冷库温度上限为 9 度。', ['冷库温度上限为 8 度。'], false],
  ['number', '冷库温度下限为 12 度。', ['冷库温度下限为 -12 度。'], false],
  ['number', '运输批次上限是 125 件。', ['运输批次上限是 120 件。'], false],
  ['number', '冷库温度下限为 -12 度。', ['冷库温度下限为 -12 度。'], true],
  ['symbol', '集货扫描入口是 scan_alt()。', ['集货扫描入口是 scan_all()。'], false],
  ['symbol', '集货扫描入口是 Scan_all()。', ['集货扫描入口是 scan_all()。'], false],
  ['symbol', '集货扫描入口是 scan_all()。', ['集货扫描入口是 scan_all()。'], true],
  ['symbol', '集货扫描数量按 count + 2 计算。', ['集货扫描数量按 count * 2 计算。'], false],
  ['multiple', '集货扫描入口是 scan_all()。', ['集货扫描入口是 scan_alt()。', '集货扫描入口是 scan_all()。'], true],
  ['multiple', '集货扫描入口是 scan_all()。', ['集货扫描入口是 scan_all()。', '集货扫描入口是 scan_alt()。'], true],
  ['multiple', '集货扫描入口 scan_all() 禁用。', ['集货扫描入口 scan_all() 启用。', '集货扫描入口 scan_alt() 禁用。'], false],
];

function compatible(claim: string, evidence: string) {
  const negative = /不|禁止|禁用|未|无|拒绝/;
  if (negative.test(claim) !== negative.test(evidence)) return false;
  const anchors = /[a-zA-Z_][\w.]*|[+-]?\d+(?:\.\d+)?|[+*/-]/g;
  const available = new Set(evidence.match(anchors));
  return (claim.match(anchors) ?? []).every(anchor => available.has(anchor));
}

export function literalVerifier(onCall?: (input: string, output: string) => void) {
  return new CitationVerifier({
    model: 'literal', baseUrl: 'https://verifier.invalid', apiKey: 'synthetic',
    async fetchImpl(_url, init) {
      const user = JSON.parse(String(init?.body)).messages[1].content as string;
      const supported = [...user.matchAll(/\[(\d+)\] 结论：([^\n]+)\n引用：[^\n]+\n原文：\n([^\n]+)/g)]
        .filter(match => match[3]!.includes(match[2]!)).map(match => Number(match[1]));
      const content = JSON.stringify({ supported });
      onCall?.(user, content);
      return Response.json({ choices: [{ message: { content } }] });
    },
  });
}

export async function citationControls() {
  const results = [];
  for (const [kind, claim, texts, expected] of controls) {
    const sections: KbSection[] = texts.map((text, index) => ({ uri: 'doc', heading: String(index), level: 2, text }));
    const point = { text: claim, citations: sections.map(s => 'doc#' + s.heading) };
    const heuristic = checkPointSupport(point, sections).supported;
    const answerer = { async answer() {
      return { points: [point], citations: point.citations, chars: claim.length, tokensEstimate: Math.ceil(claim.length / 2) };
    } };
    const service = new AnswerService({
      gateway: { async search(query) {
        return {
          query, latencyMs: 0, degraded: false,
          results: sections.map((s, i) => ({ ...s, rank: i + 1, snippet: s.text, score: 1, lexical: 1 })),
        };
      } },
      fastAnswerer: answerer, deepAnswerer: answerer, sections: { getSections: () => sections },
      citationCheck: 'strict', verifier: literalVerifier(), log: () => {},
    });
    const result = await service.answer(claim, undefined, 'fast');
    const strict = !result.degraded && result.answer.points.some(p => p.text === claim);
    const constrained = sections.some(s => checkPointSupport(point, [s]).supported && compatible(claim, s.text));
    results.push({ kind, claim, texts, expected, heuristic, strict, constrained });
  }
  return results;
}
