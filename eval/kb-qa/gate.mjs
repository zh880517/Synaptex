#!/usr/bin/env node
/**
 * eval/kb-qa/gate.mjs — Synaptex 升级门禁（M1.4-T4，纯 Node ESM，零第三方依赖）。
 *
 * 用途：读 recorded run / score.mjs 的 JSON 报告，复算 4 项检索门槛；供 **DSH 升级、
 * KB 大版本、schema 迁移、发布前** 人工跑。gate 不联网、不启动产品进程，也不进
 * `npm test` / CI 必过集（CI 只跑 `npm test`）；它只判「一份已经跑出来的 run 是否
 * 不显著回退」。
 *
 * 门槛（k=5；口径来源 docs/development-plan.md §6.3 与 eval/kb-qa/README.md「通过门槛」）：
 *   1) docRecall@5(expected-only)  ≥ max(0.79, baseline − 0.02)
 *      — baseline 默认取 eval/kb-qa/reports/product-base-2026-12-04.json（存在时）；
 *        不存在则只按绝对门槛 0.79 判。
 *   2) sectionRecall@5(expected-only) ≥ 0.60（仅 section 粒度 run；doc 粒度无该指标）
 *   3) latency p95 ≤ 1200ms
 *   4) negativeFpRate ≤ 10%（仅非 degraded 负样本）
 *   degraded 只报告、不单独判；任一**指标缺失**按 FAIL 处理（exit 1）。
 *
 * 输入（三选一动作）：
 *   --report <report.json>  score.mjs 的 JSON 报告
 *   --run <run.jsonl>       内部 spawn `node eval/kb-qa/score.mjs --run <run> --json <tmp>
 *                           --out <tmp>` 现算；临时文件只落 <repo>/.tmp/gate-xxx/，用后清理
 *   --live-checklist        打印 DSH 升级 / KB 大版本 / schema 迁移的人工回归清单（不联网）
 *   --self-test             内置合成报告自检门槛逻辑与退出码（不依赖网络/文件）
 *
 * 退出码：0 全 PASS；1 任一 FAIL / 指标缺失 / 评分失败；2 参数或输入文件错误。
 * 输出：逐项 `PASS/FAIL 指标=值（门槛，差值）`；差值 = 超出门槛的余量（正=通过，负=不足）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const SCORE_PATH = path.join(SCRIPT_DIR, 'score.mjs');
const DEFAULT_BASELINE = path.join(SCRIPT_DIR, 'reports', 'product-base-2026-12-04.json');
/** 运行期临时文件根：只允许 <repo>/.tmp/**（AGENTS.md 硬规则）。 */
const TMP_ROOT = path.join(REPO_ROOT, '.tmp');

/** 门槛口径固定 @5，与 plan §6.3 / README「通过门槛」一致。 */
const GATE_K = 5;
/** 浮点比较容差（比值比较，避免 0.7908 这类边界被浮点误差误判）。 */
const EPSILON = 1e-9;

const GATES = Object.freeze({
  docRecallMin: 0.79,
  baselineTolerance: 0.02,
  sectionRecallMin: 0.6,
  p95MaxMs: 1200,
  negativeFprMax: 0.1,
});

const EXIT = Object.freeze({ PASS: 0, FAIL: 1, USAGE: 2 });

const USAGE = `用法：
  node eval/kb-qa/gate.mjs --report <report.json> [--baseline <report.json>]
  node eval/kb-qa/gate.mjs --run <run.jsonl> [--baseline <report.json>]
  node eval/kb-qa/gate.mjs --live-checklist
  node eval/kb-qa/gate.mjs --self-test
  node eval/kb-qa/gate.mjs --help

参数：
  --report         score.mjs 产出的 JSON 报告（eval/kb-qa/reports/<date>-<tag>.json）
  --run            运行结果 JSONL；内部 spawn node eval/kb-qa/score.mjs 现算（临时文件只落 <repo>/.tmp/）
  --baseline       对照报告；默认 eval/kb-qa/reports/product-base-2026-12-04.json（存在时）
  --live-checklist 打印 DSH 升级/KB 大版本/schema 迁移的人工回归清单（不联网）
  --self-test      内置合成报告自检门槛逻辑与退出码（不依赖网络/文件）
  -h, --help       显示本帮助

门槛（k=5）：
  docRecall@5（expected-only）       ≥ max(0.79, baseline−0.02)
  sectionRecall@5（expected-only）   ≥ 0.60（仅 section 粒度）
  latency p95                        ≤ 1200ms
  negativeFpRate                     ≤ 10%（仅非 degraded 负样本）
  degraded                           只报告、不单独判；指标缺失按 FAIL 处理

退出码：0 全 PASS；1 任一 FAIL/指标缺失/评分失败；2 参数或输入文件错误。
`;

class UsageError extends Error {}
class GateError extends Error {}

// ---------------------------------------------------------------------------
// 参数、路径与输入
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    report: null,
    run: null,
    baseline: null,
    liveChecklist: false,
    selfTest: false,
    help: false,
  };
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
    const takeNoValue = () => {
      if (inline !== null) throw new UsageError(`参数 ${arg} 不接受取值`);
    };
    switch (arg) {
      case '-h':
      case '--help':
        takeNoValue();
        opts.help = true;
        break;
      case '--report':
        opts.report = takeValue();
        break;
      case '--run':
        opts.run = takeValue();
        break;
      case '--baseline':
        opts.baseline = takeValue();
        break;
      case '--live-checklist':
        takeNoValue();
        opts.liveChecklist = true;
        break;
      case '--self-test':
        takeNoValue();
        opts.selfTest = true;
        break;
      default:
        throw new UsageError(`无法识别的参数：${arg}`);
    }
  }
  return opts;
}

function validateOptions(opts) {
  if (opts.report !== null && opts.run !== null) {
    throw new UsageError('--report 与 --run 只能二选一');
  }
  if (opts.liveChecklist && opts.selfTest) {
    throw new UsageError('--live-checklist 与 --self-test 只能二选一');
  }
  if ((opts.liveChecklist || opts.selfTest) && (opts.report || opts.run || opts.baseline)) {
    throw new UsageError('--live-checklist / --self-test 不能与 --report / --run / --baseline 同时使用');
  }
  if (!opts.liveChecklist && !opts.selfTest && opts.report === null && opts.run === null) {
    throw new UsageError(
      '需要指定 --report <report.json> 或 --run <run.jsonl>（或用 --live-checklist / --self-test / --help）',
    );
  }
}

function resolvePath(p) {
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}

/** 仓库内路径显示为相对路径（正斜杠），仓库外原样显示。 */
function displayPath(p) {
  const rel = path.relative(REPO_ROOT, p);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return p;
  return rel.split(path.sep).join('/');
}

function readJsonFile(filePath, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new UsageError(`${label}读取失败：${filePath}（${err.code || err.message}）`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new UsageError(`${label}不是合法 JSON：${filePath}（${err.message}）`);
  }
}

function loadBaseline(opts) {
  if (opts.baseline !== null) {
    const baselinePath = resolvePath(opts.baseline);
    return { path: baselinePath, report: readJsonFile(baselinePath, '--baseline 报告') };
  }
  // --baseline 省略时：默认 baseline 存在才用，不存在则只按绝对门槛 0.79 判。
  if (!fs.existsSync(DEFAULT_BASELINE)) return null;
  return { path: DEFAULT_BASELINE, report: readJsonFile(DEFAULT_BASELINE, '默认 baseline 报告') };
}

// ---------------------------------------------------------------------------
// 临时目录（只允许 <repo>/.tmp/**）
// ---------------------------------------------------------------------------

function assertUnderTmp(target) {
  const resolved = path.resolve(target);
  const rel = path.relative(path.resolve(TMP_ROOT), resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new GateError(`临时目录越界（必须在 ${TMP_ROOT} 之下）：${resolved}`);
  }
}

function createTmpDir() {
  try {
    fs.mkdirSync(TMP_ROOT, { recursive: true });
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'gate-'));
    assertUnderTmp(dir);
    return dir;
  } catch (err) {
    if (err instanceof GateError) throw err;
    throw new GateError(`无法创建临时目录：${TMP_ROOT}（${err.code || err.message}）`);
  }
}

function cleanupTmpDir(dir) {
  assertUnderTmp(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    process.stderr.write(`[gate] 警告：临时目录清理失败：${dir}（${err.code || err.message}）\n`);
  }
}

/**
 * --run：内部 spawn score.mjs 现算 JSON summary。
 * 临时文件只写 <repo>/.tmp/gate-xxx/（score.md + score.json），finally 清理。
 */
function runScore(runPath) {
  const tmpDir = createTmpDir();
  const jsonPath = path.join(tmpDir, 'score.json');
  const mdPath = path.join(tmpDir, 'score.md');
  try {
    const result = spawnSync(
      process.execPath,
      [SCORE_PATH, '--run', runPath, '--json', jsonPath, '--out', mdPath],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    if (result.error) {
      throw new GateError(`无法启动 score.mjs：${result.error.message}`);
    }
    if (result.status !== 0) {
      const stderr = (result.stderr || '').trim();
      throw new GateError(
        `score.mjs 退出码 ${result.status}${stderr ? `：${stderr}` : '（无 stderr）'}`,
      );
    }
    let text;
    try {
      text = fs.readFileSync(jsonPath, 'utf8');
    } catch (err) {
      throw new GateError(`score.mjs 未写出 JSON summary：${jsonPath}（${err.code || err.message}）`);
    }
    try {
      return JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new GateError(`score.mjs 输出的 JSON 无法解析：${err.message}`);
    }
  } finally {
    cleanupTmpDir(tmpDir);
  }
}

// ---------------------------------------------------------------------------
// 门槛判定（纯函数：--self-test 直接复用，不依赖文件/网络）
// ---------------------------------------------------------------------------

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const fmtRatio = (value) => Number(value).toFixed(4);
const fmtPct = (value) => `${(value * 100).toFixed(1)}%`;
const fmtMs = (value) => {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}ms` : `${rounded.toFixed(1)}ms`;
};
const signed = (value, digits, unit = '') => {
  const rounded = Number(value.toFixed(digits));
  if (Object.is(rounded, -0)) return `${(0).toFixed(digits)}${unit}`;
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(digits)}${unit}`;
};

const RATIO_FORMAT = {
  value: fmtRatio,
  threshold: fmtRatio,
  margin: (margin) => signed(margin, 4),
};
const MS_FORMAT = {
  value: fmtMs,
  threshold: fmtMs,
  margin: (margin) => signed(margin, 1, 'ms'),
};
const PCT_FORMAT = {
  value: fmtPct,
  threshold: fmtPct,
  margin: (margin) => signed(margin * 100, 1, 'pt'),
};

/**
 * 单项门槛判定。direction=min（越大越好）/ max（越小越好）；
 * 指标缺失（null/undefined/NaN）一律 FAIL（需求：缺失指标 → exit 1）。
 */
function buildGateItem({ id, label, value, threshold, direction, format, missingDetail }) {
  const symbol = direction === 'min' ? '≥' : '≤';
  const thresholdText = `${symbol}${format.threshold(threshold)}`;
  if (value === null) {
    return {
      id,
      label,
      status: 'FAIL',
      valueText: '缺失',
      thresholdText,
      diffText: '—',
      detail: missingDetail || '报告缺少该指标（缺失按 FAIL）',
    };
  }
  const margin = direction === 'min' ? value - threshold : threshold - value;
  const passed = margin >= -EPSILON;
  let detail = '';
  if (!passed) {
    detail =
      direction === 'min'
        ? `低于门槛 ${format.value(threshold - value)}`
        : `超出门槛 ${format.value(value - threshold)}`;
  }
  return {
    id,
    label,
    status: passed ? 'PASS' : 'FAIL',
    valueText: format.value(value),
    thresholdText,
    diffText: format.margin(margin),
    detail,
  };
}

/** sectionRecall 缺失时尽量解释原因（doc 粒度 run 本来就没有该指标）。 */
function explainMissingSectionRecall(report) {
  const granularity = report?.meta?.granularity?.value;
  if (granularity === 'doc') {
    return '该报告是 doc 粒度 run，没有 sectionRecall（门禁要求 section 粒度 gateway run）';
  }
  if (report?.overall?.sectionRecall === null) {
    return '报告 overall.sectionRecall 为 null（无 section 粒度行）';
  }
  return '报告缺少 overall.sectionRecall.expected（只对 section 粒度 run 计算）';
}

function explainMissingFpr(overall) {
  const negativeScored = numberOrNull(overall?.counts?.negativeScored);
  if (negativeScored === 0) {
    return '报告没有非 degraded 负样本（negativeScored=0），无法计算 FPR';
  }
  return '报告缺少 overall.negativeFpRate';
}

/** k 口径检查：门槛固定 @5，报告 k 不是 5 时不能拿 @5 门槛判分。 */
function buildKItem(report) {
  const k = numberOrNull(report?.meta?.k);
  if (k === null) {
    return {
      id: 'k',
      label: '报告口径 k',
      status: 'FAIL',
      valueText: '缺失',
      thresholdText: `=${GATE_K}`,
      diffText: '—',
      detail: '报告缺少 meta.k，无法确认 @5 门槛口径（缺失按 FAIL）',
    };
  }
  const delta = k - GATE_K;
  return {
    id: 'k',
    label: '报告口径 k',
    status: k === GATE_K ? 'PASS' : 'FAIL',
    valueText: String(k),
    thresholdText: `=${GATE_K}`,
    diffText: `${delta > 0 ? '+' : ''}${delta}`,
    detail: k === GATE_K ? '' : `报告 k=${k} 与门禁 @${GATE_K} 口径不符，请用 score.mjs 默认 k=5 重新评分`,
  };
}

function buildDegradedInfo(report) {
  const overall = report?.overall;
  const count = numberOrNull(overall?.degraded?.count);
  let rate = numberOrNull(overall?.degraded?.rate);
  const scored = numberOrNull(overall?.counts?.scored);
  if (count !== null && rate === null && scored) rate = count / scored;
  if (count === null) return { status: 'INFO', text: 'INFO degraded=缺失（只报告不判）' };
  return {
    status: 'INFO',
    text: `INFO degraded=${count}（${rate === null ? '—' : fmtPct(rate)}，只报告不判）`,
  };
}

function buildCoverageInfo(report) {
  const scored = numberOrNull(report?.overall?.counts?.scored);
  const queries = numberOrNull(report?.meta?.queryCount);
  const skipped = numberOrNull(report?.meta?.skippedQueryCount);
  if (scored === null) return null;
  const total = queries === null ? '?' : String(queries);
  const skippedText = skipped === null ? '?' : String(skipped);
  return {
    status: 'INFO',
    text: `INFO 覆盖 scored=${scored}/${total}（缺失/跳过 ${skippedText}，不单独判定）`,
  };
}

/**
 * 复算门槛（纯函数，不读文件）。baseline 为 score.mjs 报告对象或 null。
 * 返回 { kItem, gateItems, degradedInfo, coverageInfo, baselineDoc, docThreshold, exitCode }。
 */
function evaluateGate({ report, baseline = null }) {
  const baselineDoc =
    baseline === null || baseline === undefined
      ? null
      : numberOrNull(baseline?.overall?.docRecall?.expected);
  if (baseline !== null && baseline !== undefined && baselineDoc === null) {
    throw new UsageError(
      'baseline 报告缺少 overall.docRecall.expected，无法计算 docRecall@5 门槛',
    );
  }
  const docThreshold =
    baselineDoc === null
      ? GATES.docRecallMin
      : Math.max(GATES.docRecallMin, baselineDoc - GATES.baselineTolerance);

  const overall = report && typeof report === 'object' && !Array.isArray(report) ? report.overall : null;
  const docValue = numberOrNull(overall?.docRecall?.expected);
  const sectionValue = numberOrNull(overall?.sectionRecall?.expected);
  const p95Value = numberOrNull(overall?.latency?.p95);
  const fprValue = numberOrNull(overall?.negativeFpRate);

  const gateItems = [
    buildGateItem({
      id: 'docRecall',
      label: `docRecall@${GATE_K}(expected-only)`,
      value: docValue,
      threshold: docThreshold,
      direction: 'min',
      format: RATIO_FORMAT,
      missingDetail:
        baselineDoc === null
          ? '报告缺少 overall.docRecall.expected（无法与绝对门槛 0.79 比较）'
          : `报告缺少 overall.docRecall.expected（baseline 门槛 ${fmtRatio(docThreshold)}）`,
    }),
    buildGateItem({
      id: 'sectionRecall',
      label: `sectionRecall@${GATE_K}(expected-only)`,
      value: sectionValue,
      threshold: GATES.sectionRecallMin,
      direction: 'min',
      format: RATIO_FORMAT,
      missingDetail: explainMissingSectionRecall(report),
    }),
    buildGateItem({
      id: 'p95',
      label: 'latency p95',
      value: p95Value,
      threshold: GATES.p95MaxMs,
      direction: 'max',
      format: MS_FORMAT,
      missingDetail: '报告缺少 overall.latency.p95',
    }),
    buildGateItem({
      id: 'negativeFpr',
      label: 'negativeFpRate',
      value: fprValue,
      threshold: GATES.negativeFprMax,
      direction: 'max',
      format: PCT_FORMAT,
      missingDetail: explainMissingFpr(overall),
    }),
  ];

  const kItem = buildKItem(report);
  const failed = kItem.status === 'FAIL' || gateItems.some((item) => item.status === 'FAIL');
  return {
    kItem,
    gateItems,
    degradedInfo: buildDegradedInfo(report),
    coverageInfo: buildCoverageInfo(report),
    baselineDoc,
    docThreshold,
    exitCode: failed ? EXIT.FAIL : EXIT.PASS,
  };
}

// ---------------------------------------------------------------------------
// 输出渲染
// ---------------------------------------------------------------------------

function renderItem(item) {
  const detail = item.detail ? ` —— ${item.detail}` : '';
  return `${item.status} ${item.label}=${item.valueText}（${item.thresholdText}，${item.diffText}）${detail}`;
}

function describeReport(report) {
  const meta = report?.meta || {};
  const granularity = meta?.granularity?.value ?? '未知';
  const k = numberOrNull(meta?.k);
  const scored = numberOrNull(report?.overall?.counts?.scored);
  const parts = [`k=${k === null ? '?' : k}`, `粒度 ${granularity}`];
  if (scored !== null) parts.push(`scored=${scored}`);
  return parts.join('，');
}

function renderGateOutput(outcome, context) {
  const lines = [];
  lines.push('[gate] Synaptex 升级门禁（M1.4）：4 项门槛，degraded 只报告不判');
  lines.push(`[gate] 报告：${context.reportLabel}（${describeReport(context.report)}）`);
  if (context.baselineLabel !== null) {
    lines.push(
      `[gate] baseline：${context.baselineLabel}（docRecall@5=${fmtRatio(outcome.baselineDoc)} → 门槛 max(${fmtRatio(GATES.docRecallMin)}, ${fmtRatio(outcome.baselineDoc)}−${GATES.baselineTolerance})=${fmtRatio(outcome.docThreshold)}）`,
    );
  } else {
    lines.push(
      `[gate] baseline：未提供（默认 ${displayPath(DEFAULT_BASELINE)} 不存在），docRecall@5 门槛取 ${fmtRatio(GATES.docRecallMin)}`,
    );
  }
  lines.push('[gate] 差值=超出门槛的余量（正=通过，负=不足）；指标缺失按 FAIL；degraded 只报告。');
  lines.push(renderItem(outcome.kItem));
  for (const item of outcome.gateItems) lines.push(renderItem(item));
  if (outcome.coverageInfo) lines.push(outcome.coverageInfo.text);
  lines.push(outcome.degradedInfo.text);
  const passedGates = outcome.gateItems.filter((item) => item.status === 'PASS').length;
  const verdict = outcome.exitCode === EXIT.PASS ? 'PASS' : 'FAIL';
  lines.push(
    `[gate] 结论：${verdict}（门禁项 ${passedGates}/${outcome.gateItems.length} PASS；k 口径 ${outcome.kItem.status}；exit ${outcome.exitCode}）`,
  );
  return lines.join('\n');
}

function renderLiveChecklist() {
  return [
    '[gate] 升级 / 迁移人工回归清单（DSH 升级、KB 大版本、schema 迁移；不联网，不代替门禁）',
    '适用时机：DSH 或插件版本升级、KB 全量重新 ingest / 大版本切换、index schema 迁移、准备 publish 前。',
    '1. 确认改动范围与支持矩阵：记录当前 Node / DSH / OpenViking 版本，确认在支持范围内（package.json engines）。',
    '2. bump 版本：按 SemVer 改 package.json version，同步 CHANGELOG；不手工改 dist、不把构建产物入库。',
    '3. 构建与单测：npm run build → npm test（用例数只能增、0 fail）；node scripts/cli-probe.mjs --self-test 通过。',
    '4. DSH 检查：DSH 升级后运行 dsh-check（或等效 DSH 自检 / 插件加载检查），确认 CLI / HTTP / MCP / answer 工具契约仍匹配。',
    '5. 80 条检索回归：npm run build 后用 eval/kb-qa/adapters/product-gateway.mjs 生成 runs/<system>/<date>-<commit>.jsonl，再 score.mjs 出 reports/<date>-<tag>.json，最后：',
    '   node eval/kb-qa/gate.mjs --report eval/kb-qa/reports/<date>-<tag>.json --baseline eval/kb-qa/reports/product-base-2026-12-04.json',
    '   全 PASS（exit 0）才继续；任一 FAIL 按差值定位回退项。',
    '6. 答案与 citation 抽检：跑 answer-score.mjs（覆盖/精确率）与 citation-check.mjs（heuristic 必跑，strict 视成本），与上次发布基线对比，记录退化项与原因。',
    '7. 数据迁移前置：schema 迁移 / 换库前备份 index.db（复制到 <repo>/.tmp/ 或备份目录），记录迁移前 docs/sections/retrieval_log 计数。',
    '8. 迁移后核对：重跑 check / 小样本 search，核对 docs/sections 计数与检索结果；失败按备份回滚（恢复 index.db 后重启）。',
    '9. 发布 dry-run：npm pack --dry-run 检查 files 清单；干净目录安装冒烟；synaptex check 通过；内网 registry publish --dry-run。',
    '10. 发布：dry-run 全过后 npm publish；发布后在新机器按 README 安装并跑一次 synaptex check + 检索。',
    '备注：gate 只判检索门槛（脚本可复算）；答案、citation、迁移计数是人工观测项，需在本清单里记录证据路径。',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// --self-test：内置合成报告，真实断言门槛逻辑与退出码（不依赖网络/文件）
// ---------------------------------------------------------------------------

function makeSyntheticReport(overrides = {}) {
  const {
    doc = 0.86,
    section = 0.62,
    p95 = 800,
    fpr = 0,
    negativeScored = 6,
    k = GATE_K,
    degraded = 0,
  } = overrides;
  return {
    meta: {
      k,
      granularity: { value: 'section', docRows: 0, sectionRows: 80 },
      queryCount: 80,
      skippedQueryCount: 0,
    },
    overall: {
      docRecall: { expected: doc, expectedN: 74 },
      sectionRecall: { expected: section, expectedN: 74 },
      latency: { p95, n: 80 },
      negativeFpRate: fpr,
      negativeFalsePositives: fpr === null ? 0 : Math.round(fpr * negativeScored),
      counts: { scored: 80, negativeScored },
      degraded: { count: degraded, rate: degraded / 80 },
    },
  };
}

function makeSyntheticBaseline(docRecall = 0.81) {
  return { overall: { docRecall: { expected: docRecall } } };
}

function runSelfTest() {
  const failures = [];
  const statusOf = (outcome) =>
    Object.fromEntries(
      [outcome.kItem, ...outcome.gateItems].map((item) => [item.id, item.status]),
    );

  const cases = [
    {
      name: '全 PASS（baseline 0.81）',
      report: makeSyntheticReport(),
      baseline: makeSyntheticBaseline(),
      expectExit: EXIT.PASS,
      expectFails: [],
    },
    {
      name: '无 baseline，docRecall 0.789 < 0.79 FAIL',
      report: makeSyntheticReport({ doc: 0.789 }),
      baseline: null,
      expectExit: EXIT.FAIL,
      expectFails: ['docRecall'],
    },
    {
      name: '无 baseline，docRecall=0.79 边界 PASS',
      report: makeSyntheticReport({ doc: 0.79 }),
      baseline: null,
      expectExit: EXIT.PASS,
      expectFails: [],
    },
    {
      name: 'baseline 0.86 → 门槛 0.84，docRecall 0.83 FAIL',
      report: makeSyntheticReport({ doc: 0.83 }),
      baseline: makeSyntheticBaseline(0.86),
      expectExit: EXIT.FAIL,
      expectFails: ['docRecall'],
    },
    {
      name: 'baseline 0.86 → 门槛 0.84，docRecall=0.84 边界 PASS',
      report: makeSyntheticReport({ doc: 0.84 }),
      baseline: makeSyntheticBaseline(0.86),
      expectExit: EXIT.PASS,
      expectFails: [],
    },
    {
      name: 'sectionRecall 0.59 FAIL',
      report: makeSyntheticReport({ section: 0.59 }),
      baseline: null,
      expectExit: EXIT.FAIL,
      expectFails: ['sectionRecall'],
    },
    {
      name: 'sectionRecall=0.60 边界 PASS',
      report: makeSyntheticReport({ section: 0.6 }),
      baseline: null,
      expectExit: EXIT.PASS,
      expectFails: [],
    },
    {
      name: 'sectionRecall 缺失 FAIL',
      report: makeSyntheticReport({ section: null }),
      baseline: null,
      expectExit: EXIT.FAIL,
      expectFails: ['sectionRecall'],
    },
    {
      name: 'p95=1201ms FAIL',
      report: makeSyntheticReport({ p95: 1201 }),
      baseline: null,
      expectExit: EXIT.FAIL,
      expectFails: ['p95'],
    },
    {
      name: 'p95=1200ms 边界 PASS',
      report: makeSyntheticReport({ p95: 1200 }),
      baseline: null,
      expectExit: EXIT.PASS,
      expectFails: [],
    },
    {
      name: 'p95 缺失 FAIL',
      report: makeSyntheticReport({ p95: null }),
      baseline: null,
      expectExit: EXIT.FAIL,
      expectFails: ['p95'],
    },
    {
      name: 'negativeFpRate=10% 边界 PASS',
      report: makeSyntheticReport({ fpr: 0.1 }),
      baseline: null,
      expectExit: EXIT.PASS,
      expectFails: [],
    },
    {
      name: 'negativeFpRate=11% FAIL',
      report: makeSyntheticReport({ fpr: 0.11 }),
      baseline: null,
      expectExit: EXIT.FAIL,
      expectFails: ['negativeFpr'],
    },
    {
      name: '负样本缺失（negativeFpRate=null）FAIL',
      report: makeSyntheticReport({ fpr: null, negativeScored: 0 }),
      baseline: null,
      expectExit: EXIT.FAIL,
      expectFails: ['negativeFpr'],
    },
    {
      name: 'k=3 口径不符 FAIL',
      report: makeSyntheticReport({ k: 3 }),
      baseline: null,
      expectExit: EXIT.FAIL,
      expectFails: ['k'],
    },
    {
      name: 'k 缺失 FAIL',
      report: makeSyntheticReport({ k: null }),
      baseline: null,
      expectExit: EXIT.FAIL,
      expectFails: ['k'],
    },
    {
      name: 'degraded=3 只报告、仍 PASS',
      report: makeSyntheticReport({ degraded: 3 }),
      baseline: null,
      expectExit: EXIT.PASS,
      expectFails: [],
    },
    {
      name: '四项全 FAIL',
      report: makeSyntheticReport({ doc: 0.5, section: 0.4, p95: 2000, fpr: 0.5 }),
      baseline: null,
      expectExit: EXIT.FAIL,
      expectFails: ['docRecall', 'sectionRecall', 'p95', 'negativeFpr'],
    },
    {
      name: 'report 为 null → 指标/口径全缺失 FAIL',
      report: null,
      baseline: null,
      expectExit: EXIT.FAIL,
      expectFails: ['k', 'docRecall', 'sectionRecall', 'p95', 'negativeFpr'],
    },
  ];

  for (const testCase of cases) {
    let outcome;
    try {
      outcome = evaluateGate({ report: testCase.report, baseline: testCase.baseline });
    } catch (err) {
      failures.push(`${testCase.name}：evaluateGate 抛异常（${err.message}）`);
      continue;
    }
    if (outcome.exitCode !== testCase.expectExit) {
      failures.push(
        `${testCase.name}：exitCode 期望 ${testCase.expectExit}，实际 ${outcome.exitCode}`,
      );
      continue;
    }
    const statuses = statusOf(outcome);
    const actualFails = Object.keys(statuses).filter((id) => statuses[id] === 'FAIL');
    const expectedFails = [...testCase.expectFails].sort();
    const gotFails = actualFails.sort();
    if (expectedFails.join(',') !== gotFails.join(',')) {
      failures.push(
        `${testCase.name}：FAIL 项期望 [${expectedFails.join(', ')}]，实际 [${gotFails.join(', ')}]`,
      );
      continue;
    }
    // 门禁项差值符号断言：PASS 项余量 ≥0，FAIL 项余量 <0（缺失除外）。
    let marginBroken = false;
    for (const item of outcome.gateItems) {
      if (item.diffText === '—') continue;
      const margin = Number(item.diffText.replace(/[^\d.+-]/g, ''));
      if (!Number.isFinite(margin)) continue;
      if (item.status === 'PASS' && margin < -EPSILON) marginBroken = true;
      if (item.status === 'FAIL' && margin >= -EPSILON && item.valueText !== '缺失') marginBroken = true;
    }
    if (marginBroken) {
      failures.push(`${testCase.name}：PASS/FAIL 与差值符号不一致`);
      continue;
    }
    // 输出格式断言：每项必须匹配 PASS/FAIL 指标=值（门槛，差值）。
    const rendered = [outcome.kItem, ...outcome.gateItems].map(renderItem);
    for (const line of rendered) {
      if (!/^(PASS|FAIL) [^=]+=.+（[≥≤=].+，.+）( —— .+)?$/.test(line)) {
        failures.push(`${testCase.name}：输出格式不符 —— ${line}`);
        marginBroken = true;
        break;
      }
    }
    if (marginBroken) continue;
    if (testCase.expectExit === EXIT.PASS) {
      if (!outcome.degradedInfo.text.startsWith('INFO degraded=')) {
        failures.push(`${testCase.name}：缺少 degraded 只报告行`);
        continue;
      }
      if (outcome.kItem.status !== 'PASS') {
        failures.push(`${testCase.name}：k 口径应 PASS`);
        continue;
      }
    }
    // 缺指标用例必须带“缺失”与原因，便于定位。
    for (const id of testCase.expectFails) {
      const item = [outcome.kItem, ...outcome.gateItems].find((entry) => entry.id === id);
      if (item && item.valueText === '缺失' && !item.detail) {
        failures.push(`${testCase.name}：缺失指标 ${id} 没有说明原因`);
      }
    }
  }

  // baseline 指标缺失 → UsageError（exit 2 的用法错误分支）。
  try {
    evaluateGate({ report: makeSyntheticReport(), baseline: { overall: {} } });
    failures.push('baseline 缺 docRecall 指标：期望 UsageError，实际未抛错');
  } catch (err) {
    if (!(err instanceof UsageError)) {
      failures.push(`baseline 缺 docRecall 指标：期望 UsageError，实际 ${err.constructor.name}`);
    }
  }

  // 参数组合 → UsageError（main 映射为 exit 2）。
  const usageCases = [
    { name: '无动作参数', argv: [] },
    { name: '--report 与 --run 二选一', argv: ['--report', 'a.json', '--run', 'b.jsonl'] },
    { name: '--live-checklist 与 --self-test 互斥', argv: ['--live-checklist', '--self-test'] },
    { name: '--live-checklist 与 --report 互斥', argv: ['--live-checklist', '--report', 'a.json'] },
    { name: '未知参数', argv: ['--wat'] },
    { name: '--report 缺值', argv: ['--report'] },
    { name: '--help=x 不接受取值', argv: ['--help=x'] },
  ];
  for (const usageCase of usageCases) {
    let thrown = null;
    try {
      validateOptions(parseArgs(usageCase.argv));
    } catch (err) {
      thrown = err;
    }
    if (!(thrown instanceof UsageError)) {
      failures.push(`参数用例「${usageCase.name}」：期望 UsageError，实际 ${thrown ? thrown.constructor.name : '未抛错'}`);
    }
  }
  if (EXIT.USAGE !== 2) failures.push(`EXIT.USAGE 口径：期望 2，实际 ${EXIT.USAGE}`);

  const total = cases.length + 1 + usageCases.length + 1;
  for (const line of failures) process.stderr.write(`[selftest] FAIL ${line}\n`);
  // 失败信息按「组名：原因」组织，用组名去重统计真正通过的断言组数。
  const failedGroupKeys = new Set(
    failures.map((line) => {
      const sep = line.indexOf('：');
      return sep > 0 ? line.slice(0, sep) : line;
    }),
  );
  const passedGroups = Math.max(0, total - failedGroupKeys.size);
  process.stdout.write(
    `[selftest] ${failures.length === 0 ? 'PASS' : 'FAIL'} ${passedGroups}/${total} 断言组通过（失败信息 ${failures.length} 条，exit ${failures.length === 0 ? EXIT.PASS : EXIT.FAIL}）\n`,
  );
  process.stdout.write(
    `[selftest] 覆盖：pass 1 组、fail ${cases.length - 1} 组、baseline 缺失指标 1 组、参数组合 ${usageCases.length} 组；退出码 0/1/2 均有断言\n`,
  );
  return failures.length === 0 ? EXIT.PASS : EXIT.FAIL;
}

// ---------------------------------------------------------------------------
// CLI 主流程
// ---------------------------------------------------------------------------

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
    if (opts.help) {
      process.stdout.write(USAGE);
      return EXIT.PASS;
    }
    validateOptions(opts);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`[gate] 错误：${err.message}\n\n${USAGE}\n`);
      return EXIT.USAGE;
    }
    throw err;
  }

  if (opts.selfTest) return runSelfTest();
  if (opts.liveChecklist) {
    process.stdout.write(`${renderLiveChecklist()}\n`);
    return EXIT.PASS;
  }

  try {
    const reportPath = opts.run === null ? resolvePath(opts.report) : null;
    const runPath = opts.run === null ? null : resolvePath(opts.run);
    const report =
      runPath === null ? readJsonFile(reportPath, '--report 报告') : runScore(runPath);
    const baselineEntry = loadBaseline(opts);
    const outcome = evaluateGate({
      report,
      baseline: baselineEntry === null ? null : baselineEntry.report,
    });
    const output = renderGateOutput(outcome, {
      report,
      reportLabel: runPath === null ? displayPath(reportPath) : `${displayPath(runPath)}（score.mjs 现算）`,
      baselineLabel: baselineEntry === null ? null : displayPath(baselineEntry.path),
    });
    process.stdout.write(`${output}\n`);
    return outcome.exitCode;
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`[gate] 错误：${err.message}\n`);
      return EXIT.USAGE;
    }
    if (err instanceof GateError) {
      process.stderr.write(`[gate] 错误：${err.message}\n`);
      return EXIT.FAIL;
    }
    process.stderr.write(`[gate] 错误：${(err && err.stack) || err}\n`);
    return EXIT.FAIL;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath.toLowerCase() === SCRIPT_PATH.toLowerCase()) {
  process.exitCode = main(process.argv.slice(2));
}

export {
  main,
  parseArgs,
  validateOptions,
  evaluateGate,
  buildGateItem,
  renderGateOutput,
  renderItem,
  renderLiveChecklist,
  runSelfTest,
  runScore,
  createTmpDir,
  cleanupTmpDir,
  GATES,
  GATE_K,
  EXIT,
};
