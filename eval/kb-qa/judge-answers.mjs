#!/usr/bin/env node
/**
 * LLM-as-judge：评估最小答案是否覆盖期望关键点、返回点是否相关。
 * 输入 queries.jsonl + 含 answer.points 的 run；输出 markdown/json。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_QUERIES = path.join(HERE, 'queries.jsonl');

const SYSTEM_PROMPT = `你是 KB 答案评审。给你一个问题、参考关键点列表、候选答案点列表。
只输出 JSON：{"covered": 覆盖的参考点数, "total": 参考点总数, "related": 候选中有用的点数, "returned": 候选点总数}
判定标准：
- covered：候选答案在语义上覆盖了参考点（不要求逐字相同；同义、具体化可算覆盖）。
- related：候选点是否直接回答问题；背景、无关细节不算。
- 不评价格式；只按语义。`;

/** --details 口径：让 judge 逐个参考点返回是否覆盖（序号从 1 开始）。 */
const SYSTEM_PROMPT_DETAILS = `你是 KB 答案评审。给你一个问题、参考关键点列表（从 1 编号）、候选答案点列表。
只输出 JSON：{"coveredIds": [被覆盖的参考点序号], "related": 候选中有用的点数, "returned": 候选点总数}
判定标准：
- coveredIds：逐个判断每个参考点是否被候选答案在语义上覆盖（不要求逐字相同；同义、具体化可算覆盖），只列出被覆盖参考点的序号（1..N，去重、升序；一个都没覆盖给空数组）。
- related：候选点是否直接回答问题；背景、无关细节不算。
- 不评价格式；只按语义。`;

function parseDetailsFlag(value) {
  return !/^(?:false|0|no|off)$/i.test(String(value ?? '').trim());
}

function parseArgs(argv) {
  const opts = {
    queries: DEFAULT_QUERIES,
    run: null,
    out: null,
    details: false,
    model: 'deepseek-flash',
    baseUrl: 'https://llm.moontontech.net/v1',
    apiKeyEnv: 'LITLLM_API_KEY',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--details') { opts.details = true; continue; }
    if (arg.startsWith('--details=')) { opts.details = parseDetailsFlag(arg.slice('--details='.length)); continue; }
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (eq === -1) { value = argv[i + 1]; i += 1; }
    if (name === 'queries') opts.queries = path.resolve(value);
    else if (name === 'run') opts.run = path.resolve(value);
    else if (name === 'out') opts.out = path.resolve(value);
    else if (name === 'model') opts.model = value;
    else if (name === 'base-url') opts.baseUrl = value.replace(/\/+$/, '');
    else if (name === 'api-key-env') opts.apiKeyEnv = value;
    else throw new Error(`未知参数: --${name}`);
  }
  if (!opts.run) throw new Error('必须传 --run');
  const apiKey = process.env[opts.apiKeyEnv]?.trim();
  if (!apiKey) throw new Error(`环境变量 ${opts.apiKeyEnv} 未设置`);
  opts.apiKey = apiKey;
  opts.out ??= opts.run.replace(/\.jsonl$/, '.judge.md');
  return opts;
}

async function judge(opts, query, expected, returned) {
  const user = [
    `问题：${query}`,
    '参考关键点：',
    ...expected.map((point, index) => `${index + 1}. ${point}`),
    '候选答案点：',
    ...returned.map((point, index) => `${index + 1}. ${point}`),
  ].join('\n');
  const response = await fetch(`${opts.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({
      model: opts.model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: opts.details ? SYSTEM_PROMPT_DETAILS : SYSTEM_PROMPT },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`judge HTTP ${response.status}: ${text.slice(0, 200)}`);
  const payload = JSON.parse(text);
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('judge 返回空 content');
  const json = JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  const total = expected.length;
  const returnedCount = Math.max(0, Number(json.returned) || returned.length);
  const related = Math.max(0, Math.min(returnedCount, Number(json.related) || 0));
  if (!opts.details) {
    const covered = Math.max(0, Math.min(total, Number(json.covered) || 0));
    return { covered, total, related, returned: returnedCount };
  }
  // --details：优先用逐点 coveredIds；模型没给合法数组时回退到整数 covered。
  const coveredIds = Array.isArray(json.coveredIds)
    ? [...new Set(json.coveredIds
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value >= 1 && value <= total))]
      .sort((a, b) => a - b)
    : null;
  const covered = coveredIds
    ? coveredIds.length
    : Math.max(0, Math.min(total, Number(json.covered) || 0));
  return { covered, total, related, returned: returnedCount, coveredIds };
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function round(value) {
  return value === null ? null : Math.round(value * 1000) / 1000;
}

/** markdown 表格单元：去换行、转义竖线、截断。 */
function cellText(value, maxLength = 80) {
  const text = String(value ?? '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const queries = readFileSync(opts.queries, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const rows = readFileSync(opts.run, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const records = [];
  for (const [index, query] of queries.entries()) {
    if (query.negative || !Array.isArray(query.answer_points) || query.answer_points.length === 0) continue;
    const row = byId.get(query.id);
    const returned = Array.isArray(row?.answer?.points) ? row.answer.points.map((point) => point.text) : [];
    const result = await judge(opts, query.question, query.answer_points, returned);
    const record = {
      id: query.id,
      type: query.type,
      expected: result.total,
      covered: result.covered,
      coverage: result.total ? result.covered / result.total : null,
      related: result.related,
      returned: result.returned,
      precision: result.returned ? result.related / result.returned : null,
      answerChars: row?.answer?.chars ?? 0,
      answerTokens: row?.answer?.tokensEstimate ?? 0,
    };
    if (opts.details) {
      // 逐参考点覆盖：coveredIds 为 null 表示模型未返回合法逐点结果（此时 covered 为整数回退口径）。
      record.coveredIds = result.coveredIds ?? null;
      record.pointCovered = result.coveredIds
        ? Array.from({ length: result.total }, (_, index) => result.coveredIds.includes(index + 1))
        : null;
      record.expectedPoints = query.answer_points;
    }
    records.push(record);
    if ((index + 1) % 10 === 0) console.error(`[${index + 1}/${queries.length}]`);
  }
  const summary = {
    queries: records.length,
    avgCoverage: round(mean(records.map((row) => row.coverage).filter((value) => value !== null))),
    avgPrecision: round(mean(records.map((row) => row.precision).filter((value) => value !== null))),
    coveredPoints: records.reduce((sum, row) => sum + row.covered, 0),
    expectedPoints: records.reduce((sum, row) => sum + row.expected, 0),
    avgAnswerChars: round(mean(records.map((row) => row.answerChars))),
    avgAnswerTokens: round(mean(records.map((row) => row.answerTokens))),
  };
  const detailsColumn = opts.details ? ' coveredIds |' : '';
  const detailsAlign = opts.details ? ' :--- |' : '';
  const lines = [
    '# 最小答案 LLM 评审',
    '',
    `- run：\`${opts.run}\``,
    '- 语义覆盖：候选答案覆盖参考点的比例',
    '- 精确率：候选点中直接回答问题的比例',
    ...(opts.details ? ['- 逐参考点：`--details` 模式（judge 返回 coveredIds；未返回合法数组时 coveredIds 为 null）'] : []),
    '',
    '| 指标 | 值 |',
    '| :--- | ---: |',
    `| queries | ${summary.queries} |`,
    `| 关键点覆盖 | ${summary.coveredPoints}/${summary.expectedPoints}（${summary.avgCoverage ?? '—'}） |`,
    `| 返回点精确率 | ${summary.avgPrecision ?? '—'} |`,
    `| 平均 answer 字符 | ${summary.avgAnswerChars ?? '—'} |`,
    `| 平均 answer token 估算 | ${summary.avgAnswerTokens ?? '—'} |`,
    '',
    `| id | type | 覆盖 | 精确率 | answer chars |${detailsColumn}`,
    `| :--- | :--- | ---: | ---: | ---: |${detailsAlign}`,
  ];
  for (const row of records) {
    const detailsCell = opts.details
      ? ` ${row.coveredIds ? (row.coveredIds.join(',') || '—') : '—'} |`
      : '';
    lines.push(`| ${row.id} | ${row.type} | ${row.covered}/${row.expected} | ${row.precision?.toFixed(2) ?? '—'} | ${row.answerChars} |${detailsCell}`);
  }
  if (opts.details) {
    const unknown = records.filter((row) => row.coveredIds === null).length;
    lines.push('', '## 逐参考点覆盖', '');
    lines.push('口径：`coveredIds` 为被判为已覆盖的参考点序号（从 1 开始，对应下方「参考点」列）；未列出的参考点视为未覆盖。');
    if (unknown > 0) lines.push('', `警告：${unknown} 条 query 的 judge 未返回合法 coveredIds（该 query 的逐点覆盖显示 —，summary 仍用整数 covered 回退）。`);
    lines.push('', '| id | # | 覆盖 | 参考点 |', '| :--- | ---: | :--- | :--- |');
    for (const row of records) {
      for (const [index, point] of (row.expectedPoints ?? []).entries()) {
        const covered = row.pointCovered ? (row.pointCovered[index] ? 'yes' : 'no') : '—';
        lines.push(`| ${row.id} | ${index + 1} | ${covered} | ${cellText(point)} |`);
      }
    }
  }
  writeFileSync(opts.out, `${lines.join('\n')}\n`, 'utf8');
  writeFileSync(opts.out.replace(/\.md$/, '.json'), `${JSON.stringify({ summary, records }, null, 2)}\n`, 'utf8');
  console.log(`wrote ${opts.out}`);
  console.log(JSON.stringify(summary));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
