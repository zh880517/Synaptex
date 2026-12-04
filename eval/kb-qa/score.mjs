#!/usr/bin/env node
/**
 * eval/kb-qa/score.mjs — KB QA 探针集评分脚本（零第三方依赖，Node >= 18）。
 *
 * 口径来源：
 *   - docs/kb-qa-probe-design.md §6（指标定义）/ §7（目录与运行契约）
 *   - eval/kb-qa/systems.json runContract
 *
 * v2 口径（审计修正，替换旧版 3 个可绕过/不可比口径）：
 *   1) 粒度对称：run 每行必须声明 granularity=doc|section。doc 按 uri 文档级匹配
 *      （heading 忽略）；section 按 uri+heading 精确匹配，kb 结果缺非空 heading 不算
 *      命中并告警。docRecall@k 对所有粒度都可算（baseline doc vs gateway section 的
 *      公平对比口径），sectionRecall@k 只对 section 粒度 run 有意义。
 *   2) precision@k 只统计 KB 指针：命中 KB 指针 / 返回 KB 指针，unit/tool 不进分母。
 *   3) 负样本排除 degraded：只有非 degraded 负样本参与 FP 率；degraded 计入
 *      negativeUnscored，不算正确弃权。
 *   4) acceptable 不再按满额 recall：区分 expected-only / acceptable-inclusive /
 *      weighted（每 query 取命中项最大权重：expected=1.0，acceptable=0.5/0.6/0.8，
 *      上限 1.0）。
 *
 * 输入：
 *   --queries  查询集 JSONL（默认脚本同目录 queries.jsonl）
 *   --run      某系统运行结果 JSONL（必填；每行一个 query 的返回）
 *   --k        截断条数（默认 5）
 *   --out      markdown 报告路径（默认 eval/kb-qa/reports/<date>-<runTag>.md；传 - 只打 stdout）
 *   --json     JSON summary 路径（默认与 --out 同名 .json；传 - 打 stdout）
 *
 * 输出：markdown 报告（stdout + 文件）、JSON summary（文件）、stderr 警告。
 * 退出码：0 成功（有 warning 也是 0）；1 参数/读取错误。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);

const DEFAULT_K = 5;
const MAX_WARNINGS = 100;
/** acceptable 标注缺失/非法 weight 时的兜底权重（标注规范推荐 0.5/0.6/0.8）。 */
const ACCEPTABLE_DEFAULT_WEIGHT = 0.5;
const GRANULARITIES = ['doc', 'section'];

const USAGE = `用法：node eval/kb-qa/score.mjs --run <run.jsonl> [--queries <queries.jsonl>] [--k 5] [--out <report.md>] [--json <summary.json>]

  --run      必填，系统运行结果 JSONL（每行一个 {id, granularity, results, latency_ms, tokens, source_calls, degraded}）
  --queries  查询集 JSONL，默认 eval/kb-qa/queries.jsonl（脚本同目录）
  --k        截断条数，默认 5
  --out      markdown 报告路径，默认 eval/kb-qa/reports/<date>-<runTag>.md；传 - 只打 stdout
  --json     JSON summary 路径，默认与 --out 同目录同名 .json；传 - 打 stdout
  -h, --help 显示本帮助

  granularity：每行必须为 doc 或 section。doc 按 uri 匹配（heading 忽略）；
  section 按 uri+heading 匹配，kb 结果缺 heading 不算命中。旧 run 缺该字段时按
  kb 结果是否带 heading 推断并告警（兼容 baseline），新 run 必须显式声明。
`;

/** 指标口径（同时写进 markdown 与 JSON，避免报告脱离脚本被误读）。 */
const DEFINITIONS = {
  granularity:
    'run 每行必须声明 granularity=doc|section。doc：kb 结果按 uri 文档级匹配、heading 忽略；section：kb 结果必须带非空 heading，按 uri+heading 精确匹配，缺 heading 的结果不算命中并告警。未声明时按 kb 结果是否带 heading 推断并告警（仅兼容旧 run）。',
  docRecall:
    '文档级 recall@k（忽略 heading，所有粒度 run 均可算）：expected-only=top-k 命中至少一个 expected 记 1；expected+acceptable=命中 expected 或 acceptable 记 1；weighted=命中标签的最大权重（expected=1.0，acceptable 取 0.5/0.6/0.8，上限 1.0）。baseline(doc) vs gateway(section) 只可用这一组对比。',
  sectionRecall:
    '章节级 recall@k（仅 section 粒度 run）：匹配要求 uri+heading 精确相等；expected-only 与 acceptable-inclusive 判定同 docRecall，但只在 section 粒度 run 内计算。doc 粒度 run（如 baseline）不适用。',
  weighted:
    'weighted recall：每个 query 取命中的 expected/acceptable 标签的最大权重（expected 固定 1.0，acceptable 取标注 0.5/0.6/0.8，缺失默认 0.5），上限 1.0；无命中记 0。acceptable 只提供部分分，不再按满额 recall 计。',
  mrr: '第一个 expected 命中结果的倒数排名均值；无 expected 命中时取第一个 acceptable（兜底）；都未命中记 0；负样本/无标签不计。',
  precision:
    'precision@k = 命中 KB 指针数 / 返回 KB 指针数（仅 kind=kb；unit/tool 不计入分母；负样本不参与，由 negativeFpRate 考察）；无 KB 指针返回时该 query 记不适用（—）。',
  negativeFp:
    '仅统计 degraded=false 的负样本：results 非空=FP，空=正确弃权；degraded 的负样本计入 negativeUnscored、不进分母，不算正确弃权。FP 率 = FP / 非 degraded 负样本数。',
  efficiency:
    '延迟 p50/p95/mean/max（nearest-rank 百分位）、tokens 与 source_calls 求和/均值、degraded 计数；对参与打分的全部 run 行统计。',
  coverage:
    'run 中缺失结果行或行无效的 query 跳过并告警，不计入指标；报告 meta/overall.counts 给出覆盖数。',
};

class UsageError extends Error {}

/** 有上限的告警收集器：立即打到 stderr，同时随 summary 输出。 */
class Warnings {
  constructor(limit = MAX_WARNINGS) {
    this.limit = limit;
    this.total = 0;
    this.truncated = false;
    this.items = [];
  }

  add(scope, message) {
    this.total += 1;
    if (this.items.length < this.limit) {
      this.items.push({ scope, message });
    } else {
      this.truncated = true;
    }
    process.stderr.write(`[warn] ${scope}: ${message}\n`);
  }

  toJSON() {
    return { total: this.total, truncated: this.truncated, items: this.items };
  }
}

// ---------------------------------------------------------------------------
// 参数与文件读取
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { queries: null, run: null, k: null, out: null, json: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    let arg = argv[i];
    if (!arg.startsWith('-')) throw new UsageError(`无法识别的参数：${arg}`);
    let inline = null;
    const eq = arg.indexOf('=');
    if (eq >= 0) {
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const takeValue = () => {
      if (inline !== null) return inline;
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`参数 ${arg} 缺少取值`);
      i += 1;
      return next;
    };
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--queries':
        opts.queries = takeValue();
        break;
      case '--run':
        opts.run = takeValue();
        break;
      case '--k':
        opts.k = takeValue();
        break;
      case '--out':
        opts.out = takeValue();
        break;
      case '--json':
        opts.json = takeValue();
        break;
      default:
        throw new UsageError(`无法识别的参数：${arg}`);
    }
  }
  return opts;
}

function resolvePath(p) {
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}

function readText(filePath, label) {
  try {
    return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    throw new UsageError(`${label}读取失败：${filePath}（${err.code || err.message}）`);
  }
}

function writeFileEnsured(filePath, text) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, text, 'utf8');
  } catch (err) {
    throw new UsageError(`写入失败：${filePath}（${err.code || err.message}）`);
  }
}

function normalizeK(raw) {
  if (raw === null || raw === undefined) return DEFAULT_K;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new UsageError(`--k 必须是正整数，收到：${raw}`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// JSONL 解析与归一化
// ---------------------------------------------------------------------------

/**
 * 逐行解析 JSONL；坏行只告警并跳过，绝不抛异常（契约要求“不要崩”）。
 * @returns {{value: unknown, line: number}[]}
 */
function parseJsonl(text, scope, warnings) {
  const records = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw) continue;
    try {
      records.push({ value: JSON.parse(raw), line: i + 1 });
    } catch (err) {
      warnings.add(scope, `第 ${i + 1} 行 JSON 解析失败：${err.message}`);
    }
  }
  return records;
}

function finiteNumberOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function normalizeLabelList(value, queryId, field, warnings) {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.add('queries', `${queryId} 的 ${field} 不是数组，按空处理`);
    return [];
  }
  const labels = [];
  value.forEach((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      warnings.add('queries', `${queryId}.${field}[${idx}] 不是对象，已忽略`);
      return;
    }
    const uri = typeof item.uri === 'string' ? item.uri.trim() : '';
    if (!uri) {
      warnings.add('queries', `${queryId}.${field}[${idx}] 缺少 uri，已忽略`);
      return;
    }
    const heading =
      typeof item.heading === 'string' && item.heading.trim() ? item.heading.trim() : null;
    labels.push({
      uri,
      heading,
      weight: finiteNumberOrNull(item.weight),
      tier: field,
    });
  });
  return labels;
}

function buildQueries(records, warnings) {
  const map = new Map();
  for (const { value: obj, line } of records) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      warnings.add('queries', `第 ${line} 行不是对象，已跳过`);
      continue;
    }
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!id) {
      warnings.add('queries', `第 ${line} 行缺少 id，已跳过`);
      continue;
    }
    if (map.has(id)) {
      warnings.add('queries', `第 ${line} 行 id 重复：${id}（保留首条）`);
      continue;
    }
    const expected = normalizeLabelList(obj.expected, id, 'expected', warnings);
    const acceptable = normalizeLabelList(obj.acceptable, id, 'acceptable', warnings);
    for (const label of expected) {
      if (label.weight !== null && Math.abs(label.weight - 1) > 1e-9) {
        warnings.add('queries', `${id} 的 expected 标签 weight=${label.weight} 忽略，按 1.0 计`);
      }
    }
    for (const label of acceptable) {
      if (label.weight === null) {
        warnings.add(
          'queries',
          `${id} 的 acceptable 标签缺少有效 weight，weighted recall 按默认 ${ACCEPTABLE_DEFAULT_WEIGHT}`,
        );
      }
    }
    const negative = obj.negative === true;
    if (negative && (expected.length > 0 || acceptable.length > 0)) {
      warnings.add(
        'queries',
        `${id} 标记 negative=true 但同时带 expected/acceptable，按负样本处理（标签不参与召回）`,
      );
    }
    map.set(id, {
      id,
      project: typeof obj.project === 'string' ? obj.project : null,
      type: typeof obj.type === 'string' && obj.type.trim() ? obj.type.trim() : 'unknown',
      difficulty: typeof obj.difficulty === 'string' ? obj.difficulty : null,
      question: typeof obj.question === 'string' ? obj.question : '',
      expected,
      acceptable,
      negative,
      line,
    });
  }
  return map;
}

function normalizeGranularityValue(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return GRANULARITIES.includes(value) ? value : null;
}

/**
 * 旧 run 兼容：没写 granularity 时按 kb 结果是否带 heading 推断。
 * section 粒度下没 heading 的结果本来就不算命中，因此推断不会放水。
 */
function inferGranularityFromResults(results) {
  return results.some((result) => result.kind === 'kb' && result.heading) ? 'section' : 'doc';
}

function normalizeResults(rawResults, runId, warnings) {
  const results = [];
  rawResults.forEach((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      warnings.add('run', `${runId}.results[${idx}] 不是对象，已忽略`);
      return;
    }
    const rank = Number.isFinite(item.rank) && item.rank >= 1 ? item.rank : idx + 1;
    results.push({
      kind: typeof item.kind === 'string' && item.kind.trim() ? item.kind.trim() : 'unknown',
      uri: typeof item.uri === 'string' ? item.uri.trim() : null,
      heading:
        typeof item.heading === 'string' && item.heading.trim() ? item.heading.trim() : null,
      id: typeof item.id === 'string' ? item.id : null,
      toolId: typeof item.toolId === 'string' ? item.toolId : null,
      rank,
      order: idx,
      score: finiteNumberOrNull(item.score),
    });
  });
  // 契约里有 rank，就按 rank 排；无 rank 时 rank 已回落为出现顺序，排序稳定。
  results.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return results;
}

function buildRunRecords(records, warnings) {
  const map = new Map();
  let missingGranularity = 0;
  let inferredDoc = 0;
  let inferredSection = 0;
  for (const { value: obj, line } of records) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      warnings.add('run', `第 ${line} 行不是对象，已跳过`);
      continue;
    }
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!id) {
      warnings.add('run', `第 ${line} 行缺少 id，已跳过`);
      continue;
    }
    if (!Array.isArray(obj.results)) {
      warnings.add('run', `${id} 缺少 results 数组，已跳过该行`);
      continue;
    }
    if (map.has(id)) {
      warnings.add('run', `第 ${line} 行 id 重复：${id}（保留首条）`);
      continue;
    }
    const results = normalizeResults(obj.results, id, warnings);
    const explicitGranularity = normalizeGranularityValue(obj.granularity);
    let granularity = explicitGranularity;
    if (!granularity) {
      granularity = inferGranularityFromResults(results);
      if (granularity === 'doc') inferredDoc += 1;
      else inferredSection += 1;
      if (obj.granularity === undefined || obj.granularity === null) {
        missingGranularity += 1;
      } else {
        warnings.add(
          'run',
          `${id} 的 granularity=${JSON.stringify(obj.granularity)} 非法（应为 doc|section），已按结果推断为 ${granularity}`,
        );
      }
    }
    map.set(id, {
      id,
      granularity,
      granularityExplicit: explicitGranularity !== null,
      results,
      latency_ms: finiteNumberOrNull(obj.latency_ms),
      tokens: finiteNumberOrNull(obj.tokens),
      source_calls: finiteNumberOrNull(obj.source_calls),
      degraded: obj.degraded === true,
      line,
    });
  }
  if (missingGranularity > 0) {
    warnings.add(
      'run',
      `${missingGranularity} 行未声明 granularity（契约要求每行写明 doc|section），已按 kb 结果是否带 heading 推断：doc ${inferredDoc} / section ${inferredSection}；新 run 请显式声明。`,
    );
  }
  return map;
}

/** run 级粒度描述：doc / section / mixed（混用会告警）。 */
function describeGranularity(runMap, warnings) {
  const counts = { doc: 0, section: 0 };
  let explicitRows = 0;
  let inferredRows = 0;
  for (const run of runMap.values()) {
    counts[run.granularity] += 1;
    if (run.granularityExplicit) explicitRows += 1;
    else inferredRows += 1;
  }
  const used = Object.keys(counts).filter((granularity) => counts[granularity] > 0);
  const value = used.length === 0 ? null : used.length === 1 ? used[0] : 'mixed';
  if (value === 'mixed') {
    warnings.add(
      'run',
      `run 内混用粒度（doc ${counts.doc} 行 / section ${counts.section} 行）：docRecall 汇总全部行，sectionRecall 只覆盖 section 行；跨粒度指标不可直接比较，建议生成端统一 granularity。`,
    );
  }
  return {
    value,
    docRows: counts.doc,
    sectionRows: counts.section,
    explicitRows,
    inferredRows,
  };
}

// ---------------------------------------------------------------------------
// 匹配与指标
// ---------------------------------------------------------------------------

/** doc 粒度：按 uri 文档级匹配，heading 忽略。 */
function matchAtDoc(label, result) {
  return Boolean(result) && result.kind === 'kb' && Boolean(result.uri) && result.uri === label.uri;
}

/** section 粒度：kb 结果必须带非空 heading，按 uri+heading 精确匹配。 */
function matchAtSection(label, result) {
  if (!result || result.kind !== 'kb' || !result.uri || !result.heading) return false;
  if (!label.heading) return false;
  return result.uri === label.uri && result.heading === label.heading;
}

function matchLabelAtGranularity(label, result, granularity) {
  return granularity === 'doc' ? matchAtDoc(label, result) : matchAtSection(label, result);
}

function countMatchedLabels(labels, results, granularity) {
  let count = 0;
  for (const label of labels) {
    if (results.some((result) => matchLabelAtGranularity(label, result, granularity))) count += 1;
  }
  return count;
}

function firstMatchRank(results, labels, granularity) {
  let best = null;
  for (const result of results) {
    if (labels.some((label) => matchLabelAtGranularity(label, result, granularity))) {
      if (best === null || result.rank < best) best = result.rank;
    }
  }
  return best;
}

/** expected 固定 1.0；acceptable 用标注 weight（上限 1），缺失按默认 0.5。 */
function labelWeight(label) {
  if (label.tier === 'expected') return 1;
  if (Number.isFinite(label.weight)) return Math.min(1, Math.max(0, label.weight));
  return ACCEPTABLE_DEFAULT_WEIGHT;
}

/**
 * 在指定粒度下算一组 recall 口径：
 *   expectedHits / acceptableHits / mrrRank（expected 优先、acceptable 兜底）
 *   expectedRecall（至少命中一个 expected）/ inclusiveRecall（expected+acceptable 命中即 1）
 *   weighted（命中标签最大权重，上限 1.0）
 * docRecall 必须始终用 'doc' 调（公平对比），sectionRecall 只用 'section' 调。
 */
function recallStats(expectedLabels, acceptableLabels, topk, granularity, labeled) {
  const expectedHits = countMatchedLabels(expectedLabels, topk, granularity);
  const acceptableHits = countMatchedLabels(acceptableLabels, topk, granularity);
  const expectedRank = firstMatchRank(topk, expectedLabels, granularity);
  const acceptableRank = firstMatchRank(topk, acceptableLabels, granularity);
  const mrrRank = expectedRank !== null ? expectedRank : acceptableRank;
  let weighted = null;
  if (labeled) {
    let maxWeight = 0;
    for (const label of [...expectedLabels, ...acceptableLabels]) {
      if (topk.some((result) => matchLabelAtGranularity(label, result, granularity))) {
        maxWeight = Math.max(maxWeight, labelWeight(label));
      }
    }
    weighted = Math.min(1, maxWeight);
  }
  const expectedRecall =
    labeled && expectedLabels.length > 0 ? (expectedHits > 0 ? 1 : 0) : null;
  const inclusiveRecall = labeled ? (expectedHits + acceptableHits > 0 ? 1 : 0) : null;
  return {
    expectedHits,
    acceptableHits,
    mrrRank,
    expectedRecall,
    inclusiveRecall,
    weighted,
  };
}

function mean(values) {
  const nums = values.filter((value) => Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return null;
  if (sortedAsc.length === 1) return sortedAsc[0];
  const idx = Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1);
  return sortedAsc[Math.min(idx, sortedAsc.length - 1)];
}

function numStats(values) {
  const nums = values.filter((value) => Number.isFinite(value));
  if (!nums.length) {
    return { n: 0, sum: null, mean: null, min: null, max: null, p50: null, p95: null };
  }
  const sorted = [...nums].sort((a, b) => a - b);
  const sum = nums.reduce((acc, value) => acc + value, 0);
  return {
    n: nums.length,
    sum,
    mean: sum / nums.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
  };
}

function summarize(rows) {
  const labeledRows = rows.filter((row) => row.labeled);
  const expectedRows = labeledRows.filter((row) => row.docRecall.expected !== null);
  const precisionRows = labeledRows.filter((row) => row.precision !== null);
  const negativeRows = rows.filter((row) => row.negative);
  const negativeScoredRows = negativeRows.filter((row) => row.negativeScored);
  const negativeUnscoredRows = negativeRows.filter((row) => row.negativeUnscored);
  const fpRows = negativeScoredRows.filter((row) => row.falsePositive);
  const sectionRows = rows.filter((row) => row.granularity === 'section');
  const sectionLabeledRows = sectionRows.filter((row) => row.labeled);
  const sectionExpectedRows = sectionLabeledRows.filter(
    (row) => row.sectionRecall && row.sectionRecall.expected !== null,
  );
  const degradedRows = rows.filter((row) => row.degraded);
  const sectionRecall =
    sectionLabeledRows.length > 0
      ? {
          expected: mean(sectionExpectedRows.map((row) => row.sectionRecall.expected)),
          expectedN: sectionExpectedRows.length,
          inclusive: mean(sectionLabeledRows.map((row) => row.sectionRecall.inclusive)),
          inclusiveN: sectionLabeledRows.length,
        }
      : null;
  return {
    counts: {
      scored: rows.length,
      labeled: labeledRows.length,
      expectedLabeled: expectedRows.length,
      negative: negativeRows.length,
      negativeScored: negativeScoredRows.length,
      negativeUnscored: negativeUnscoredRows.length,
      unlabeled: rows.filter((row) => !row.labeled && !row.negative).length,
      docRows: rows.length - sectionRows.length,
      sectionRows: sectionRows.length,
      // precision 只对 labeled 行生效，这里的分子分母同步限定 labeled 行，避免与 precision 对不上。
      kbReturned: labeledRows.reduce((sum, row) => sum + row.kbReturned, 0),
      kbHits: labeledRows.reduce((sum, row) => sum + row.kbHitCount, 0),
    },
    docRecall: {
      expected: mean(expectedRows.map((row) => row.docRecall.expected)),
      expectedN: expectedRows.length,
      inclusive: mean(labeledRows.map((row) => row.docRecall.inclusive)),
      inclusiveN: labeledRows.length,
      weighted: mean(labeledRows.map((row) => row.docRecall.weighted)),
      weightedN: labeledRows.length,
    },
    sectionRecall,
    mrr: mean(labeledRows.map((row) => row.mrr)),
    mrrN: labeledRows.length,
    precision: mean(precisionRows.map((row) => row.precision)),
    precisionN: precisionRows.length,
    negativeFalsePositives: fpRows.length,
    negativeFpRate: negativeScoredRows.length
      ? fpRows.length / negativeScoredRows.length
      : null,
    latency: numStats(rows.map((row) => row.latency_ms)),
    tokens: numStats(rows.map((row) => row.tokens)),
    sourceCalls: numStats(rows.map((row) => row.source_calls)),
    degraded: {
      count: degradedRows.length,
      rate: rows.length ? degradedRows.length / rows.length : null,
    },
  };
}

/**
 * 对每个 query 计算 v2 口径指标：
 *   - docRecall 永远按 doc 粒度匹配（uri，忽略 heading），所以任何 run 都能算，
 *     用于 baseline(doc) vs gateway(section) 的公平对比；
 *   - sectionRecall 只在 section 行上按 uri+heading 匹配（缺 heading 不算命中）；
 *   - MRR / precision 按 run 自身粒度（section run 用 uri+heading）；
 *   - precision 只统计 KB 指针；负样本排除 degraded。
 * 缺失 run 行的 query 跳过并告警（覆盖数在 meta/counts 里显式给出）。
 */
function evaluate({ queryMap, runMap, k, warnings }) {
  for (const id of runMap.keys()) {
    if (!queryMap.has(id)) {
      warnings.add('run', `run 中存在 queries 未定义的 id：${id}（忽略）`);
    }
  }

  const perQuery = [];
  for (const query of queryMap.values()) {
    const run = runMap.get(query.id);
    if (!run) {
      warnings.add('run', `缺少结果行：${query.id}（该 query 不计入指标）`);
      continue;
    }

    const granularity = run.granularity;
    const isNegative = query.negative === true;
    const topk = run.results.slice(0, k);
    const expectedLabels = isNegative ? [] : query.expected;
    const acceptableLabels = isNegative ? [] : query.acceptable;
    const labels = [...expectedLabels, ...acceptableLabels];

    if (granularity === 'section') {
      const missingHeading = run.results.filter((result) => result.kind === 'kb' && !result.heading);
      if (missingHeading.length > 0) {
        const missingInTopk = topk.filter((result) => result.kind === 'kb' && !result.heading).length;
        warnings.add(
          'run',
          `${query.id}: section 粒度下 ${missingHeading.length} 条 kb 结果缺少 heading（top-${k} 内 ${missingInTopk} 条不计命中）`,
        );
      }
      const labelsMissingHeading = labels.filter((label) => !label.heading);
      if (labelsMissingHeading.length > 0) {
        warnings.add(
          'queries',
          `${query.id}: ${labelsMissingHeading.length} 个标注缺少 heading，section 粒度下无法命中`,
        );
      }
    }

    const labeled = !isNegative && labels.length > 0;
    // docRecall 永远用 doc 粒度（忽略 heading），保证 baseline(doc) 与 gateway(section) 同口径可比。
    const docStats = recallStats(expectedLabels, acceptableLabels, topk, 'doc', labeled);
    // sectionRecall 只在 section 粒度行上计算（kb 结果必须带 heading，按 uri+heading 匹配）。
    const sectionStats =
      granularity === 'section'
        ? recallStats(expectedLabels, acceptableLabels, topk, 'section', labeled)
        : null;
    // MRR / precision 按 run 自身粒度（section run 必须 uri+heading 命中）。
    const runStats = sectionStats || docStats;

    const kbPointers = topk.filter((result) => result.kind === 'kb');
    const kbHitCount = kbPointers.filter((result) =>
      labels.some((label) => matchLabelAtGranularity(label, result, granularity)),
    ).length;
    const precision = labeled && kbPointers.length > 0 ? kbHitCount / kbPointers.length : null;
    const mrr = labeled ? (runStats.mrrRank !== null ? 1 / runStats.mrrRank : 0) : null;
    const negativeScored = isNegative && !run.degraded;
    const negativeUnscored = isNegative && run.degraded;
    const falsePositive = isNegative
      ? run.degraded
        ? null
        : run.results.length > 0
      : null;

    perQuery.push({
      id: query.id,
      type: query.type,
      project: query.project,
      difficulty: query.difficulty,
      question: query.question,
      granularity,
      granularityExplicit: run.granularityExplicit,
      negative: isNegative,
      labeled,
      expectedCount: expectedLabels.length,
      acceptableCount: acceptableLabels.length,
      returned: run.results.length,
      topkCount: topk.length,
      kbReturned: kbPointers.length,
      kbHitCount,
      expectedHits: runStats.expectedHits,
      acceptableHits: runStats.acceptableHits,
      docExpectedHits: docStats.expectedHits,
      docAcceptableHits: docStats.acceptableHits,
      sectionExpectedHits: sectionStats ? sectionStats.expectedHits : null,
      sectionAcceptableHits: sectionStats ? sectionStats.acceptableHits : null,
      docRecall: {
        expected: docStats.expectedRecall,
        inclusive: docStats.inclusiveRecall,
        weighted: docStats.weighted,
      },
      sectionRecall: sectionStats
        ? {
            expected: sectionStats.expectedRecall,
            inclusive: sectionStats.inclusiveRecall,
          }
        : null,
      rank: runStats.mrrRank,
      mrr,
      precision,
      falsePositive,
      negativeScored,
      negativeUnscored,
      latency_ms: run.latency_ms,
      tokens: run.tokens,
      source_calls: run.source_calls,
      degraded: run.degraded,
    });
  }

  const groups = new Map();
  for (const row of perQuery) {
    if (!groups.has(row.type)) groups.set(row.type, []);
    groups.get(row.type).push(row);
  }
  const byType = {};
  for (const [type, rows] of groups) byType[type] = summarize(rows);

  return { perQuery, byType };
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------

const fmt = (value, digits = 3) =>
  value === null || value === undefined || Number.isNaN(value) ? '—' : Number(value).toFixed(digits);
const fmtPct = (value, digits = 1) =>
  value === null || value === undefined ? '—' : `${(value * 100).toFixed(digits)}%`;
const fmtInt = (value) =>
  value === null || value === undefined ? '—' : Math.round(value).toLocaleString('en-US');
const fmtMs = (value) => (value === null || value === undefined ? '—' : fmt(value, 1));

function renderMarkdown(summary) {
  const { meta, overall, byType, perQuery, warnings } = summary;
  const k = meta.k;
  const granularity = meta.granularity;
  const sectionApplicable = granularity.sectionRows > 0;
  const lines = [];

  lines.push(`# KB QA 评分报告（${meta.runTag}）`, '');
  lines.push(`- 生成时间：${meta.generatedAt}`);
  lines.push(`- 查询集：\`${meta.queriesPath}\`（${meta.queryCount} 条）`);
  lines.push(`- 运行结果：\`${meta.runPath}\`（${meta.runRowCount} 行）`);
  lines.push(`- 截断：k = ${k}`);
  lines.push(
    `- 参与打分：${overall.counts.scored} 条（labeled ${overall.counts.labeled}，negative ${overall.counts.negative}，unlabeled ${overall.counts.unlabeled}；缺失/无效 ${meta.skippedQueryCount} 条，见 §4 警告）`,
  );
  if (meta.extraRunRows > 0) {
    lines.push(`- run 中 queries 未定义的行：${meta.extraRunRows} 条（已忽略）`);
  }
  lines.push('');

  // ---- §0 粒度与可比性（审计修正的关键：先声明口径，再谈数字） ----
  lines.push('## 0. 粒度与可比性', '');
  const granularityLabel =
    granularity.value === 'doc'
      ? 'doc（文档级）'
      : granularity.value === 'section'
        ? 'section（章节级）'
        : granularity.value === 'mixed'
          ? 'mixed（混合粒度）'
          : '未知（无有效行）';
  lines.push(
    `- **本 run 粒度**：${granularityLabel}；doc 行 ${granularity.docRows}，section 行 ${granularity.sectionRows}；显式声明 ${granularity.explicitRows} 行，推断 ${granularity.inferredRows} 行${granularity.inferredRows > 0 ? '（缺 granularity，见 §4 警告）' : ''}。`,
  );
  lines.push(
    '- **匹配口径**：doc 按 `uri` 匹配、heading 忽略；section 按 `uri + heading` 精确匹配，kb 结果缺非空 heading 不算命中并告警。',
  );
  if (granularity.value === 'doc') {
    lines.push(
      `- **可比性**：doc 粒度 run（baseline 口径）只提供 \`docRecall@${k}\`；\`sectionRecall@${k}\` **不适用**（下表记 —）。与 gateway(section) 对比必须用 \`docRecall@${k}\`（文档级）。`,
    );
    lines.push(
      `- **门槛判定**：§0.2 的 \`section recall@${k}\` 门槛只对 section 粒度 run 生效；doc 粒度 run 不能用宽松 uri 匹配冒充章节级指标。`,
    );
  } else if (granularity.value === 'section') {
    lines.push(
      `- **可比性**：section 粒度 run（gateway 口径）同时给出 \`sectionRecall@${k}\`（主指标）与 \`docRecall@${k}\`（与 baseline 文档级结果对齐用）；与 baseline 对比只看 \`docRecall@${k}\`。`,
    );
    lines.push(
      `- **门槛判定**：§0.2 的 \`section recall@${k}\`、\`pointer precision@${k}\`、\`negative FP\`、\`p95\` 门槛按本 run 自身粒度判定；跨粒度比较只在 docRecall 上进行。`,
    );
  } else {
    lines.push(
      `- **可比性**：本 run 混合文档级与章节级结果，\`docRecall@${k}\` 汇总全部行；\`sectionRecall@${k}\` 只覆盖 section 行，不能当作整份 run 的章节召回；建议生成端统一 granularity。`,
    );
  }
  if (granularity.inferredRows > 0) {
    lines.push(
      '- **兼容说明**：缺 `granularity` 的旧 run 按 kb 结果是否带 heading 推断 doc/section；新 run 必须显式声明。',
    );
  }
  lines.push('');

  lines.push('## 1. 总体指标', '');
  lines.push('| 指标 | 值 | n |');
  lines.push('| :--- | ---: | ---: |');
  lines.push(
    `| **docRecall@${k}**（expected-only，文档级） | ${fmt(overall.docRecall.expected)} | ${overall.docRecall.expectedN} |`,
  );
  lines.push(
    `| **docRecall@${k}**（expected+acceptable，文档级） | ${fmt(overall.docRecall.inclusive)} | ${overall.docRecall.inclusiveN} |`,
  );
  lines.push(
    `| **docRecall@${k}**（weighted，文档级） | ${fmt(overall.docRecall.weighted)} | ${overall.docRecall.weightedN} |`,
  );
  if (overall.sectionRecall) {
    const sectionNote = granularity.value === 'mixed' ? '（仅 section 行）' : '';
    lines.push(
      `| **sectionRecall@${k}**（expected-only，章节级）${sectionNote} | ${fmt(overall.sectionRecall.expected)} | ${overall.sectionRecall.expectedN} |`,
    );
    lines.push(
      `| **sectionRecall@${k}**（acceptable-inclusive，章节级）${sectionNote} | ${fmt(overall.sectionRecall.inclusive)} | ${overall.sectionRecall.inclusiveN} |`,
    );
  } else if (sectionApplicable) {
    lines.push(`| **sectionRecall@${k}**（expected-only，章节级） | —（section 行无 labeled 样本） | 0 |`);
    lines.push(`| **sectionRecall@${k}**（acceptable-inclusive，章节级） | —（section 行无 labeled 样本） | 0 |`);
  } else {
    lines.push(`| **sectionRecall@${k}**（expected-only，章节级） | —（不适用：doc 粒度 run） | 0 |`);
    lines.push(`| **sectionRecall@${k}**（acceptable-inclusive，章节级） | —（不适用：doc 粒度 run） | 0 |`);
  }
  lines.push(`| MRR（expected 优先，acceptable 兜底） | ${fmt(overall.mrr)} | ${overall.mrrN} |`);
  lines.push(
    `| precision@${k}（命中 KB 指针 / 返回 KB 指针） | ${fmt(overall.precision)} | ${overall.precisionN} |`,
  );
  lines.push(
    `| 负样本 FP 率（仅非 degraded） | ${fmtPct(overall.negativeFpRate)}（FP ${overall.negativeFalsePositives}） | ${overall.counts.negativeScored} |`,
  );
  lines.push(
    `| 负样本 degraded 未计分 | ${overall.counts.negativeUnscored} | ${overall.counts.negative} |`,
  );
  lines.push(
    `| 延迟 p50 / p95 (ms) | ${fmtMs(overall.latency.p50)} / ${fmtMs(overall.latency.p95)} | ${overall.latency.n} |`,
  );
  lines.push(
    `| 延迟 mean / max (ms) | ${fmtMs(overall.latency.mean)} / ${fmtMs(overall.latency.max)} | ${overall.latency.n} |`,
  );
  lines.push(
    `| tokens 总和 / 均值 | ${fmtInt(overall.tokens.sum)} / ${fmt(overall.tokens.mean, 1)} | ${overall.tokens.n} |`,
  );
  lines.push(
    `| source_calls 总和 / 均值 | ${fmtInt(overall.sourceCalls.sum)} / ${fmt(overall.sourceCalls.mean, 1)} | ${overall.sourceCalls.n} |`,
  );
  lines.push(
    `| degraded 次数 | ${overall.degraded.count}（${fmtPct(overall.degraded.rate)}） | ${overall.counts.scored} |`,
  );
  lines.push(
    `| KB 指针命中 / 返回（labeled 行，precision 分子分母） | ${fmtInt(overall.counts.kbHits)} / ${fmtInt(overall.counts.kbReturned)} | ${overall.counts.labeled} |`,
  );
  lines.push('');

  lines.push('## 2. 按 type 分组', '');
  lines.push(
    `| type | 条数 | docR exp | docR incl | docR w | secR exp | secR incl | MRR | precision@${k} | 负FP率 | p50 ms | p95 ms | tokens 总和 |`,
  );
  lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [type, stats] of Object.entries(byType)) {
    lines.push(
      `| ${type} | ${stats.counts.scored} | ${fmt(stats.docRecall.expected)} | ${fmt(stats.docRecall.inclusive)} | ${fmt(stats.docRecall.weighted)} | ${stats.sectionRecall ? fmt(stats.sectionRecall.expected) : '—'} | ${stats.sectionRecall ? fmt(stats.sectionRecall.inclusive) : '—'} | ${fmt(stats.mrr)} | ${fmt(stats.precision)} | ${fmtPct(stats.negativeFpRate)} | ${fmtMs(stats.latency.p50)} | ${fmtMs(stats.latency.p95)} | ${fmtInt(stats.tokens.sum)} |`,
    );
  }
  if (perQuery.length === 0) {
    lines.push('| — | 0 | — | — | — | — | — | — | — | — | — | — | — |');
  }
  lines.push('');

  lines.push('## 3. 每 query 明细', '');
  lines.push(
    `| id | type | 粒度 | 判定 | rank | docR exp/incl/w | secR exp/incl | precision@${k} | KB命中/返回 | top-${k}/返回 | latency_ms | tokens | source_calls | degraded |`,
  );
  lines.push('| :--- | :--- | :--- | :--- | ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |');
  for (const row of perQuery) {
    let outcome;
    if (row.negative) outcome = row.degraded ? 'unscored' : row.falsePositive ? 'FP' : 'ok';
    else if (row.labeled) {
      const hit = row.sectionRecall ? row.sectionRecall.inclusive : row.docRecall.inclusive;
      outcome = hit ? 'hit' : 'miss';
    } else outcome = 'n/a';
    const docRecallCell = row.labeled
      ? `${fmt(row.docRecall.expected)} / ${fmt(row.docRecall.inclusive)} / ${fmt(row.docRecall.weighted)}`
      : '—';
    const sectionRecallCell = row.sectionRecall
      ? `${fmt(row.sectionRecall.expected)} / ${fmt(row.sectionRecall.inclusive)}`
      : '—';
    lines.push(
      `| ${row.id} | ${row.type} | ${row.granularity} | ${outcome} | ${row.rank === null ? '—' : row.rank} | ${docRecallCell} | ${sectionRecallCell} | ${row.negative ? '—' : fmt(row.precision)} | ${row.kbHitCount}/${row.kbReturned} | ${row.topkCount}/${row.returned} | ${fmtMs(row.latency_ms)} | ${fmtInt(row.tokens)} | ${fmtInt(row.source_calls)} | ${row.degraded ? 'yes' : 'no'} |`,
    );
  }
  if (perQuery.length === 0) {
    lines.push('| — | — | — | — | — | — | — | — | — | — | — | — | — | — |');
  }
  lines.push('');

  lines.push('## 4. 警告', '');
  if (warnings.total === 0) {
    lines.push('无。');
  } else {
    lines.push(
      `共 ${warnings.total} 条${warnings.truncated ? `（仅列前 ${warnings.items.length} 条）` : ''}：`,
      '',
    );
    for (const item of warnings.items) lines.push(`- \`${item.scope}\` ${item.message}`);
    if (warnings.truncated) {
      lines.push(`- …其余 ${warnings.total - warnings.items.length} 条已省略`);
    }
  }
  lines.push('');

  lines.push('## 5. 口径', '');
  for (const [name, text] of Object.entries(DEFINITIONS)) lines.push(`- **${name}**：${text}`);
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI 主流程
// ---------------------------------------------------------------------------

function sanitizeTag(value) {
  return (
    String(value)
      .replace(/[^\w.-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'run'
  );
}

function deriveRunTag(runPath) {
  const resolved = path.resolve(runPath);
  const base = path.basename(resolved).replace(/\.(jsonl|json)$/i, '');
  const segments = resolved.split(path.sep);
  const runsIdx = segments.lastIndexOf('runs');
  const system = runsIdx >= 0 && runsIdx < segments.length - 2 ? segments[segments.length - 2] : null;
  if (!system) return sanitizeTag(base);
  // 规范布局 runs/<system>/<date>-<commit>.jsonl：报告名 <date>-<system>-<commit>.md 即可追溯。
  const suffix = base.replace(/^\d{4}-\d{2}-\d{2}[-_]?/, '') || base;
  return sanitizeTag(`${system}-${suffix}`);
}

function localDate(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function defaultJsonPathFor(outPath) {
  return /\.md$/i.test(outPath) ? `${outPath.slice(0, -3)}.json` : `${outPath}.json`;
}

function run(opts) {
  const k = normalizeK(opts.k);
  const queriesPath = resolvePath(opts.queries === null ? path.join(SCRIPT_DIR, 'queries.jsonl') : opts.queries);
  if (!opts.run) throw new UsageError('--run 必填（系统运行结果 JSONL 路径）');
  const runPath = resolvePath(opts.run);

  const warnings = new Warnings();
  const queryRecords = parseJsonl(readText(queriesPath, '查询集'), 'queries', warnings);
  const runRecords = parseJsonl(readText(runPath, '运行结果'), 'run', warnings);
  const queryMap = buildQueries(queryRecords, warnings);
  const runMap = buildRunRecords(runRecords, warnings);
  const granularity = describeGranularity(runMap, warnings);

  const extraRunRows = [...runMap.keys()].filter((id) => !queryMap.has(id)).length;
  const { perQuery, byType } = evaluate({ queryMap, runMap, k, warnings });

  const runTag = deriveRunTag(runPath);
  const generatedAt = new Date().toISOString();
  const overall = summarize(perQuery);
  overall.counts = {
    ...overall.counts,
    queriesInFile: queryMap.size,
    runRows: runMap.size,
    skipped: queryMap.size - perQuery.length,
  };

  const meta = {
    generatedAt,
    runTag,
    queriesPath,
    runPath,
    k,
    queryCount: queryMap.size,
    runRowCount: runMap.size,
    scoredCount: perQuery.length,
    skippedQueryCount: queryMap.size - perQuery.length,
    extraRunRows,
    granularity,
    sectionMetricsApplicable: granularity.sectionRows > 0,
  };

  const summary = {
    meta,
    overall,
    byType,
    perQuery,
    warnings: warnings.toJSON(),
    definitions: DEFINITIONS,
  };

  // `-` 是“只打 stdout”的哨兵，必须在 resolvePath 之前识别，否则会被解析成名为 - 的文件。
  const outPath =
    opts.out === null
      ? path.join(SCRIPT_DIR, 'reports', `${localDate()}-${runTag}.md`)
      : opts.out === '-'
        ? '-'
        : resolvePath(opts.out);
  let jsonPath;
  if (opts.json !== null) jsonPath = opts.json === '-' ? '-' : resolvePath(opts.json);
  else if (outPath === '-') jsonPath = null; // 只打 stdout 时不默认落盘
  else jsonPath = defaultJsonPathFor(outPath);
  // --out - 只打 stdout、不落盘；--json 显式给路径时仍按用户要求落盘。

  const markdown = renderMarkdown(summary);
  if (outPath !== '-') writeFileEnsured(outPath, markdown);
  process.stdout.write(markdown.endsWith('\n') ? markdown : `${markdown}\n`);

  if (jsonPath !== null) {
    const json = `${JSON.stringify(summary, null, 2)}\n`;
    if (jsonPath === '-') process.stdout.write(json);
    else writeFileEnsured(jsonPath, json);
  }

  process.stderr.write(`[score] markdown：${outPath === '-' ? 'stdout' : outPath}\n`);
  if (jsonPath !== null) {
    process.stderr.write(`[score] json：${jsonPath === '-' ? 'stdout' : jsonPath}\n`);
  }
  return 0;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`${err.message}\n\n${USAGE}\n`);
      return 1;
    }
    throw err;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    return run(opts);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`错误：${err.message}\n`);
      return 1;
    }
    process.stderr.write(`错误：${(err && err.stack) || err}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath.toLowerCase() === SCRIPT_PATH.toLowerCase()) {
  process.exitCode = main(process.argv.slice(2));
}

export {
  main,
  evaluate,
  summarize,
  renderMarkdown,
  matchAtDoc,
  matchAtSection,
  matchLabelAtGranularity,
  labelWeight,
  normalizeGranularityValue,
  inferGranularityFromResults,
  parseJsonl,
  buildQueries,
  buildRunRecords,
  describeGranularity,
};
