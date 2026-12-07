#!/usr/bin/env node
/**
 * M1.3 记忆工具联邦延迟评测（mock 口径，零第三方依赖）。
 *
 * 目的（plan §4.6 / §5.5，task-18）：
 * - 在 **mock 记忆源** 下测「联邦关闭 vs 开启」对检索延迟的增量，门禁 **p95 增量 ≤300ms**；
 * - 同时验证联邦隔离契约：`results`（及 KB 其它字段）与关闭态逐字一致；
 * - 用独立超时用例（工具超时 50ms + 服务端延迟 1000ms）制造可观测的超时率，证明「单源超时只降级联邦」。
 *
 * 方法（为什么这样测）：
 * - 真实 OpenViking 记忆检索延迟由远端 embedding 决定（实测 438~528ms，冷启可 >800ms），不适合作为
 *   可复跑的自动门禁；mock 把「联邦自身引入的开销」与「上游服务延迟」解耦。
 * - fake Gateway（默认 0ms 延迟 + 固定 20 条 section）模拟 KB；真实 `HttpMemorySource`（dist）指向
 *   本进程内 mock `node:http` 记忆服务（默认固定 200ms 延迟），从而走真实适配器/联邦代码路径。
 * - 每轮 off（裸 fake gateway）/on（FederatedGateway + 请求级 federation=true）各测一次，
 *   用 `performance.now()` 计时，nearest-rank 计算 p50/p95；`p95DeltaMs = p95(on) - p95(off)`。
 *
 * 用法（仓库根目录，先 `npm run build`）：
 *   node eval/kb-qa/adapters/federation-latency.mjs
 *   node eval/kb-qa/adapters/federation-latency.mjs --count 30 --mock-delay 200
 *   node eval/kb-qa/adapters/federation-latency.mjs --live --count 20
 *
 * 输出：默认写 `eval/kb-qa/reports/federation-latency-<date>.md` 与同名 `.json`；
 *       `--out` / `--json` 可覆盖。mock 模式 FAIL 时 exit 1；`--live` 只观测、不设自动门禁，exit 0。
 *
 * 安全：只读；不写用户目录/配置/DB；mock server 只监听 `127.0.0.1:0`；报告只落仓库 `eval/kb-qa/reports/`。
 */

import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVAL_DIR = path.resolve(ADAPTER_DIR, '..');
const REPO_ROOT = path.resolve(EVAL_DIR, '..', '..');
const DIST_SRC = path.join(REPO_ROOT, 'dist', 'src');
const REPORTS_DIR = path.join(EVAL_DIR, 'reports');
const DEFAULT_QUERIES = path.join(EVAL_DIR, 'queries.jsonl');

/** 门禁常量（与 plan §5.5 / task-18 一致）。 */
const GATE = {
  p95DeltaMaxMs: 300,
  requireResultsIdentical: true,
  requireKbFieldsIdentical: true,
  requireRefsNonEmpty: 1,
  requireTimeoutsRecorded: 1,
};

function parseArgs(argv) {
  const opts = {
    count: 30,
    mockDelay: 200,
    mockTimeoutDelay: 1000,
    failEvery: 5,
    timeoutCount: 10,
    timeoutMs: 50,
    kbDelay: 0,
    topK: 5,
    latencyTimeoutMs: 800,
    live: false,
    memoryUrl: 'http://127.0.0.1:1933',
    memoryTargetUri: 'viking://user/default/memories',
    liveTimeoutMs: 800,
    out: undefined,
    json: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--live') {
      opts.live = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (eq === -1) {
      if (i + 1 >= argv.length) throw new Error(`--${name} 缺少取值`);
      value = argv[i + 1];
      i += 1;
    }
    switch (name) {
      case 'count':
        opts.count = intInRange(value, name, 1, 1000);
        break;
      case 'mock-delay':
        opts.mockDelay = intInRange(value, name, 0, 60_000);
        break;
      case 'mock-timeout-delay':
        opts.mockTimeoutDelay = intInRange(value, name, 1, 60_000);
        break;
      case 'fail-every':
        opts.failEvery = intInRange(value, name, 0, 1000);
        break;
      case 'timeout-count':
        opts.timeoutCount = intInRange(value, name, 1, 1000);
        break;
      case 'timeout-ms':
        opts.timeoutMs = intInRange(value, name, 10, 10_000);
        break;
      case 'kb-delay':
        opts.kbDelay = intInRange(value, name, 0, 60_000);
        break;
      case 'top-k':
        opts.topK = intInRange(value, name, 1, 50);
        break;
      case 'latency-timeout':
        opts.latencyTimeoutMs = intInRange(value, name, 50, 10_000);
        break;
      case 'memory-url':
        opts.memoryUrl = value;
        break;
      case 'memory-target-uri':
        opts.memoryTargetUri = value;
        break;
      case 'live-timeout':
        opts.liveTimeoutMs = intInRange(value, name, 50, 10_000);
        break;
      case 'out':
        opts.out = path.resolve(process.cwd(), value);
        break;
      case 'json':
        opts.json = path.resolve(process.cwd(), value);
        break;
      default:
        throw new Error(`未知参数: --${name}`);
    }
  }
  return opts;
}

function intInRange(raw, name, min, max) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`--${name} 需为 ${min}..${max} 的整数，实际: ${String(raw)}`);
  }
  return value;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function defaultPaths() {
  const date = today();
  return {
    out: path.join(REPORTS_DIR, `federation-latency-${date}.md`),
    json: path.join(REPORTS_DIR, `federation-latency-${date}.json`),
  };
}

/** 从评测集读取真实查询（只读）；不足时循环补后缀，保证 count 条且可复现。 */
function loadQueries(count) {
  let questions = [];
  try {
    questions = readFileSync(DEFAULT_QUERIES, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .map((item) => (typeof item.question === 'string' ? item.question.trim() : ''))
      .filter(Boolean);
  } catch {
    /* 评测集缺失时用生成查询，脚本仍可独立运行 */
  }
  const queries = [];
  for (let i = 0; i < count; i += 1) {
    const base = questions.length > 0 ? questions[i % questions.length] : `mock federation query ${i + 1}`;
    queries.push(questions.length > 0 && i >= questions.length ? `${base} #${i + 1}` : base);
  }
  return queries;
}

/** fake KB gateway：固定延迟 + 固定 20 条 section；用于隔离「KB 主路径」与「联邦额外开销」。 */
function makeFakeGateway({ kbDelayMs, topK }) {
  return {
    async search(query, requestedTopK) {
      if (kbDelayMs > 0) await sleep(kbDelayMs);
      const size = Math.max(topK, requestedTopK ?? topK, 20);
      const results = Array.from({ length: size }, (_, index) => ({
        uri: `viking://mock/kb/${String(index + 1).padStart(2, '0')}.md`,
        heading: `mock section ${index + 1}`,
        rank: index + 1,
        score: round3(0.9 - index * 0.02),
        snippet: `mock kb snippet ${index + 1} for query: ${query}`,
      }));
      return { query, results, latencyMs: kbDelayMs, degraded: false };
    },
  };
}

/** 进程内 mock 记忆服务：固定延迟；`failEvery` 的倍数请求返回 500（快速失败，不污染 p95 上界）。 */
async function startMockMemoryServer({ delayMs, failEvery }) {
  const state = { requests: 0, failures: 0 };
  const server = createServer((req, res) => {
    res.on('error', () => {});
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      state.requests += 1;
      const seq = state.requests;
      const shouldFail = failEvery > 0 && seq % failEvery === 0;
      const delay = shouldFail ? 0 : delayMs;
      const timer = setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        if (shouldFail) {
          state.failures += 1;
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'error', error: `injected failure #${seq}` }));
          return;
        }
        const memories = Array.from({ length: 3 }, (_, index) => ({
          uri: `viking://mock/memories/${seq}-${index + 1}.md`,
          score: round3(0.91 - index * 0.03),
          abstract: `# mock memory ${seq}-${index + 1}\n联邦评测用 mock 记忆摘要，不含正文。`,
          level: 'case',
          context_type: 'memory',
          tags: [],
        }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', result: { memories } }));
      }, delay);
      timer.unref();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    state,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/** 加载 dist 产物（必须先 `npm run build`）。 */
async function loadDistModules() {
  const federationPath = path.join(DIST_SRC, 'federation.js');
  const httpMemoryPath = path.join(DIST_SRC, 'sources', 'http-memory.js');
  let federation;
  let httpMemory;
  try {
    federation = await import(pathToFileURL(federationPath).href);
    httpMemory = await import(pathToFileURL(httpMemoryPath).href);
  } catch (error) {
    throw new Error(
      `无法加载 dist 产物（先运行 npm run build）：${String(error?.message ?? error)}；期望 ${federationPath}`,
    );
  }
  if (typeof federation.FederatedGateway !== 'function') {
    throw new Error('dist/src/federation.js 未导出 FederatedGateway');
  }
  if (typeof httpMemory.HttpMemorySource !== 'function') {
    throw new Error('dist/src/sources/http-memory.js 未导出 HttpMemorySource');
  }
  return { FederatedGateway: federation.FederatedGateway, HttpMemorySource: httpMemory.HttpMemorySource };
}

/** 把适配器实例包成 FederationTool（薄转发，不 spread class 实例以免丢原型方法）。 */
function wrapTool(source, { id, targetUri, timeoutMs, scopeMap }) {
  return {
    id,
    ...(targetUri === undefined ? {} : { targetUri }),
    ...(scopeMap === undefined ? {} : { scopeMap }),
    timeoutMs,
    search: (query, options) => source.search(query, options),
    close: () => source.close?.(),
  };
}

function buildWrapper({ FederatedGateway, kbGateway, tools, timeoutMs }) {
  return new FederatedGateway({
    gateway: kbGateway,
    tools,
    enabled: true,
    maxRefs: 3,
    perToolLimit: 3,
    timeoutMs,
    defaultProject: 'mltrunk',
  });
}

/** 去掉 wrapper 追加字段与总耗时，得到可与关闭态逐字比较的 KB 投影。 */
function kbProjection(response) {
  const { latencyMs, toolRefs, federation, ...rest } = response;
  void latencyMs;
  void toolRefs;
  void federation;
  return rest;
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: round1(percentile(sorted, 50)),
    p95: round1(percentile(sorted, 95)),
    mean: round1(sorted.reduce((sum, value) => sum + value, 0) / Math.max(sorted.length, 1)),
    max: round1(sorted[sorted.length - 1] ?? 0),
  };
}

/** nearest-rank percentile。 */
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

/** 逐条跑 off/on 对比，返回原始日志行与聚合指标。 */
async function measurePair({ kbGateway, wrapper, queries, topK }) {
  const rows = [];
  for (const query of queries) {
    const offStart = performance.now();
    const off = await kbGateway.search(query, topK, { project: 'mltrunk' });
    const offMs = performance.now() - offStart;

    const onStart = performance.now();
    const on = await wrapper.search(query, topK, { project: 'mltrunk', federation: true });
    const onMs = performance.now() - onStart;

    const federation = on.federation;
    const refs = Array.isArray(on.toolRefs) ? on.toolRefs : [];
    const errors = Array.isArray(federation?.errors) ? federation.errors : [];
    rows.push({
      query,
      offMs: round1(offMs),
      onMs: round1(onMs),
      resultsIdentical: isDeepStrictEqual(off.results, on.results),
      kbFieldsIdentical: isDeepStrictEqual(kbProjection(off), kbProjection(on)),
      refs: refs.length,
      degraded: federation?.degraded === true,
      tried: Array.isArray(federation?.tried) ? federation.tried : [],
      errors: errors.map((item) => String(item).slice(0, 200)),
      timedOut: errors.some((item) => /timeout/i.test(String(item))),
    });
  }
  const offLatencies = rows.map((row) => row.offMs);
  const onLatencies = rows.map((row) => row.onMs);
  const off = summarize(offLatencies);
  const on = summarize(onLatencies);
  return {
    rows,
    off,
    on,
    p95DeltaMs: round1(on.p95 - off.p95),
    p50DeltaMs: round1(on.p50 - off.p50),
    meanDeltaMs: round1(on.mean - off.mean),
    resultsIdentical: rows.every((row) => row.resultsIdentical),
    kbFieldsIdentical: rows.every((row) => row.kbFieldsIdentical),
    refsNonEmpty: rows.filter((row) => row.refs > 0).length,
    degradedCount: rows.filter((row) => row.degraded).length,
    timeoutCount: rows.filter((row) => row.timedOut).length,
  };
}

/** 超时用例：工具超时 50ms + 服务端延迟 1000ms → 每条都超时；断言只降级联邦、KB 不变、尽快返回。 */
async function runTimeoutCase({ kbGateway, timeoutWrapper, queries, topK }) {
  const rows = [];
  for (const query of queries.slice(0, Math.max(1, Math.ceil(queries.length / 3)))) {
    const offStart = performance.now();
    const off = await kbGateway.search(query, topK, { project: 'mltrunk' });
    const offMs = performance.now() - offStart;

    const onStart = performance.now();
    const on = await timeoutWrapper.search(query, topK, { project: 'mltrunk', federation: true });
    const onMs = performance.now() - onStart;

    const federation = on.federation;
    const errors = Array.isArray(federation?.errors) ? federation.errors : [];
    rows.push({
      query,
      offMs: round1(offMs),
      onMs: round1(onMs),
      degraded: federation?.degraded === true,
      timedOut: errors.some((item) => /timeout/i.test(String(item))),
      resultsIdentical: isDeepStrictEqual(off.results, on.results),
      kbFieldsIdentical: isDeepStrictEqual(kbProjection(off), kbProjection(on)),
      errors: errors.map((item) => String(item).slice(0, 200)),
    });
  }
  const onLatencies = rows.map((row) => row.onMs);
  const timeoutsRecorded = rows.filter((row) => row.timedOut).length;
  return {
    count: rows.length,
    timeoutsRecorded,
    timeoutRate: round3(timeoutsRecorded / Math.max(rows.length, 1)),
    degradedRate: round3(rows.filter((row) => row.degraded).length / Math.max(rows.length, 1)),
    resultsIdentical: rows.every((row) => row.resultsIdentical),
    kbFieldsIdentical: rows.every((row) => row.kbFieldsIdentical),
    latency: summarize(onLatencies),
    rows,
  };
}

function evaluateGate(report) {
  const checks = [
    {
      id: 'p95DeltaMs',
      threshold: `<= ${GATE.p95DeltaMaxMs}`,
      actual: report.latency.p95DeltaMs,
      pass: report.latency.p95DeltaMs <= GATE.p95DeltaMaxMs,
    },
    {
      id: 'resultsIdentical',
      threshold: 'true',
      actual: report.latency.resultsIdentical,
      pass: report.latency.resultsIdentical === GATE.requireResultsIdentical,
    },
    {
      id: 'kbFieldsIdentical',
      threshold: 'true',
      actual: report.latency.kbFieldsIdentical,
      pass: report.latency.kbFieldsIdentical === GATE.requireKbFieldsIdentical,
    },
    {
      id: 'refsNonEmpty',
      threshold: `>= ${GATE.requireRefsNonEmpty}`,
      actual: report.latency.refsNonEmpty,
      pass: report.latency.refsNonEmpty >= GATE.requireRefsNonEmpty,
    },
    {
      id: 'timeoutsRecorded',
      threshold: `>= ${GATE.requireTimeoutsRecorded}`,
      actual: report.timeoutCase.timeoutsRecorded,
      pass: report.timeoutCase.timeoutsRecorded >= GATE.requireTimeoutsRecorded,
    },
  ];
  return { pass: checks.every((check) => check.pass), p95DeltaMaxMs: GATE.p95DeltaMaxMs, checks };
}

function renderMarkdown(report) {
  const modeLabel = report.live ? 'live（真实 OpenViking，手工观测，不设自动门禁）' : 'mock（本进程 mock 记忆 HTTP 服务）';
  const lines = [];
  lines.push('# M1.3 记忆工具联邦延迟评测');
  lines.push('');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- 模式：${modeLabel}`);
  lines.push(`- Node：${report.environment.node}（${report.environment.platform}）`);
  lines.push(`- 被测代码：\`dist/src/federation.js\`（FederatedGateway）+ \`dist/src/sources/http-memory.js\`（HttpMemorySource）`);
  lines.push(`- 查询数：${report.args.count}；查询集：eval/kb-qa/queries.jsonl 前 N 条`);
  lines.push('');
  lines.push('## 运行命令');
  lines.push('');
  lines.push('```powershell');
  lines.push(report.command);
  lines.push('```');
  lines.push('');
  lines.push('## 参数');
  lines.push('');
  lines.push('| 参数 | 值 | 说明 |');
  lines.push('| :--- | :--- | :--- |');
  if (report.live) {
    lines.push(`| \`--live\` | 是 | 真实 OpenViking 记忆源（手工观测，不设自动门禁） |`);
    lines.push(`| \`--count\` | ${report.args.count} | 每侧测量轮数 |`);
    lines.push(`| \`--memory-url\` | ${report.args.memoryUrl} | 真实 OpenViking base URL |`);
    lines.push(`| \`--memory-target-uri\` | ${report.args.memoryTargetUri} | 记忆搜索 \`target_uri\` |`);
    lines.push(`| \`--live-timeout\` | ${report.args.liveTimeoutMs}ms | 单源超时 |`);
  } else {
    lines.push(`| \`--count\` | ${report.args.count} | 每侧测量轮数 |`);
    lines.push(`| \`--kb-delay\` | ${report.args.kbDelay}ms | fake KB gateway 固定延迟（默认 0） |`);
    lines.push(`| \`--mock-delay\` | ${report.args.mockDelay}ms | mock 记忆服务正常响应固定延迟 |`);
    lines.push(`| \`--fail-every\` | ${report.args.failEvery} | 每 N 条注入一次 HTTP 500（0=不注入） |`);
    lines.push(`| \`--latency-timeout\` | ${report.args.latencyTimeoutMs}ms | 延迟对比用的单源超时 |`);
    lines.push(`| \`--timeout-ms\` | ${report.args.timeoutMs}ms | 超时用例的单源超时（配 \`--mock-timeout-delay\` ${report.args.mockTimeoutDelay}ms） |`);
  }
  lines.push('');
  lines.push('## off / on 延迟（ms）');
  lines.push('');
  lines.push('| 口径 | p50 | p95 | mean | max |');
  lines.push('| :--- | ---: | ---: | ---: | ---: |');
  lines.push(`| off（裸 fake gateway） | ${report.latency.off.p50} | ${report.latency.off.p95} | ${report.latency.off.mean} | ${report.latency.off.max} |`);
  lines.push(`| on（FederatedGateway，请求级 federation=true） | ${report.latency.on.p50} | ${report.latency.on.p95} | ${report.latency.on.mean} | ${report.latency.on.max} |`);
  lines.push(`| **增量（on - off）** | ${report.latency.p50DeltaMs} | **${report.latency.p95DeltaMs}** | ${report.latency.meanDeltaMs} | — |`);
  lines.push('');
  lines.push(
    report.live
      ? '> live 只观测：绝对值受真实记忆检索延迟影响，**不设自动门禁**（p95 增量仅记录）。'
      : '> 门禁只判 **p95 增量 ≤300ms**；mock 下的绝对延迟不代表真实环境（真实记忆 find 实测 438~528ms，冷启可 >800ms）。',
  );
  lines.push('');
  lines.push('## 一致性与联邦观测');
  lines.push('');
  lines.push('| 指标 | 值 |');
  lines.push('| :--- | :--- |');
  lines.push(`| \`resultsIdentical\`（on/off 的 \`results\` 深度相等） | **${report.latency.resultsIdentical}** |`);
  lines.push(`| KB 其它字段不变（去掉 \`toolRefs/federation/latencyMs\` 后逐字相等） | **${report.latency.kbFieldsIdentical}** |`);
  lines.push(`| \`toolRefs\` 非空次数 | ${report.latency.refsNonEmpty} / ${report.args.count} |`);
  lines.push(`| 联邦 degraded 次数（${report.live ? '真实源失败/超时' : 'HTTP 500 注入'}） | ${report.latency.degradedCount} / ${report.args.count} |`);
  lines.push(`| 主测量中的超时次数 | ${report.latency.timeoutCount} / ${report.args.count} |`);
  lines.push('');
  if (!report.live && report.timeoutCase) {
  lines.push('## 超时用例（独立子轮，50ms 超时 vs 1000ms 延迟）');
  lines.push('');
  lines.push('| 指标 | 值 |');
  lines.push('| :--- | :--- |');
  lines.push(`| 轮数 | ${report.timeoutCase.count} |`);
  lines.push(`| \`timeoutsRecorded\`（errors 含 timeout） | **${report.timeoutCase.timeoutsRecorded}** |`);
  lines.push(`| 超时率 | ${report.timeoutCase.timeoutRate} |`);
  lines.push(`| degraded 率 | ${report.timeoutCase.degradedRate} |`);
  lines.push(`| KB \`results\` 不变 | **${report.timeoutCase.resultsIdentical}** |`);
  lines.push(`| KB 其它字段不变 | **${report.timeoutCase.kbFieldsIdentical}** |`);
  lines.push(`| on 耗时 p50/p95/max | ${report.timeoutCase.latency.p50} / ${report.timeoutCase.latency.p95} / ${report.timeoutCase.latency.max} ms |`);
  lines.push('');
  lines.push('> 超时只体现在响应 \`federation.degraded/errors\`，KB 的 \`results/degraded/partial/error\` 与 HTTP 状态码不变。');
  lines.push('');
  }
  if (report.live) {
    lines.push('## 判定');
    lines.push('');
    lines.push('`--live` 为手工观测：真实 OpenViking 延迟受远端 embedding/限流影响，**不设自动门禁**；只记录数字，供发布前人工判断。');
  } else {
    lines.push('## 门禁判定');
    lines.push('');
    lines.push('| 检查项 | 阈值 | 实测 | 判定 |');
    lines.push('| :--- | :--- | :--- | :--- |');
    for (const check of report.gate.checks) {
      lines.push(`| ${check.id} | ${check.threshold} | ${String(check.actual)} | ${check.pass ? 'PASS' : 'FAIL'} |`);
    }
    lines.push('');
    lines.push(`**总判定：${report.gate.pass ? 'PASS' : 'FAIL'}**（mock 口径：p95 增量 ≤${report.gate.p95DeltaMaxMs}ms、resultsIdentical=true、timeoutsRecorded≥1）`);
  }
  lines.push('');
  lines.push('## 方法与边界');
  lines.push('');
  lines.push(
    report.live
      ? '* off = 直接调用 fake KB gateway；on = 真实 `FederatedGateway`（配置级 enabled=true + 请求级 `federation=true`），其记忆源是真实 `HttpMemorySource` 指向 `--memory-url` 的 OpenViking 记忆搜索；KB 用 fake gateway 以隔离记忆源延迟。'
      : '* off = 直接调用 fake KB gateway；on = 真实 `FederatedGateway`（配置级 enabled=true + 请求级 `federation=true`），其记忆源是真实 `HttpMemorySource` 指向本进程 mock `node:http` 服务。',
  );
  lines.push('* 计时口径：单查询整段 `await search(...)`；`latencyMs` 由 wrapper 覆盖为总耗时。nearest-rank p95。');
  if (!report.live) {
    lines.push('* 每 `--fail-every` 条注入一次 HTTP 500（立即返回，不抬高 p95 上界），用于验证「记忆源失败只降级联邦」。');
    lines.push('* **不覆盖**：真实 OpenViking embedding 延迟/限流/冷启、MCP transport、跨 peer 串味。真实环境数字用 `--live` 手工补（见 README「M1.3 联邦延迟（mock）门禁」）。');
    lines.push('* mock 只验证「联邦自身开销」：串行调用记忆工具，故增量约等于 mock 固定延迟 + 少量调度开销。');
  } else {
    lines.push('* 真实延迟由远端记忆检索决定（含 embedding/限流/冷启抖动），**不设自动门禁**；mock 门禁见 README「M1.3 联邦延迟（mock）门禁」。');
    lines.push('* 不覆盖：MCP transport、跨 peer 串味、跨项目条目级过滤。');
  }
  lines.push('');
  lines.push('## 复跑');
  lines.push('');
  lines.push('```powershell');
  lines.push('npm run build');
  lines.push('node eval/kb-qa/adapters/federation-latency.mjs --count 30 --mock-delay 200');
  lines.push('node eval/kb-qa/adapters/federation-latency.mjs --live --count 20   # 手工，需真实 OpenViking，不设门禁');
  lines.push('```');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function reportEnvironment() {
  return {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
  };
}

async function main() {
  const startedAt = new Date();
  const opts = parseArgs(process.argv.slice(2));
  const defaults = defaultPaths();
  const outPath = opts.out ?? defaults.out;
  const jsonPath = opts.json ?? (outPath.endsWith('.md') ? outPath.replace(/\.md$/, '.json') : `${outPath}.json`);
  const { FederatedGateway, HttpMemorySource } = await loadDistModules();
  const queries = loadQueries(opts.count);

  const report = {
    generatedAt: startedAt.toISOString(),
    mode: opts.live ? 'live' : 'mock',
    live: opts.live,
    command: buildCommand(opts),
    environment: reportEnvironment(),
    args: {
      count: opts.count,
      kbDelay: opts.kbDelay,
      mockDelay: opts.mockDelay,
      mockTimeoutDelay: opts.mockTimeoutDelay,
      failEvery: opts.failEvery,
      timeoutCount: opts.timeoutCount,
      timeoutMs: opts.timeoutMs,
      latencyTimeoutMs: opts.latencyTimeoutMs,
      topK: opts.topK,
      ...(opts.live ? { memoryUrl: opts.memoryUrl, memoryTargetUri: opts.memoryTargetUri, liveTimeoutMs: opts.liveTimeoutMs } : {}),
    },
    queries,
  };

  const servers = [];
  let source;
  try {
    const kbGateway = makeFakeGateway({ kbDelayMs: opts.kbDelay, topK: opts.topK });
    if (opts.live) {
      source = new HttpMemorySource({
        id: 'live-ovmem',
        url: opts.memoryUrl,
        targetUri: opts.memoryTargetUri,
        timeoutMs: opts.liveTimeoutMs,
      });
    } else {
      const server = await startMockMemoryServer({ delayMs: opts.mockDelay, failEvery: opts.failEvery });
      servers.push(server);
      source = new HttpMemorySource({
        id: 'mockmem',
        url: server.url,
        targetUri: 'viking://mock/memories',
        timeoutMs: opts.latencyTimeoutMs,
      });
    }

    const tool = wrapTool(source, {
      id: opts.live ? 'live-ovmem' : 'mockmem',
      targetUri: opts.live ? opts.memoryTargetUri : 'viking://mock/memories',
      timeoutMs: opts.live ? opts.liveTimeoutMs : opts.latencyTimeoutMs,
    });
    const wrapper = buildWrapper({
      FederatedGateway,
      kbGateway,
      tools: [tool],
      timeoutMs: opts.live ? opts.liveTimeoutMs : opts.latencyTimeoutMs,
    });

    const latency = await measurePair({ kbGateway, wrapper, queries, topK: opts.topK });
    report.latency = latency;

    if (opts.live) {
      report.timeoutCase = null;
      report.gate = { pass: true, applied: false, reason: '--live 手工观测，不设自动门禁' };
    } else {
      const timeoutServer = await startMockMemoryServer({ delayMs: opts.mockTimeoutDelay, failEvery: 0 });
      servers.push(timeoutServer);
      const timeoutSource = new HttpMemorySource({
        id: 'mockmem-timeout',
        url: timeoutServer.url,
        targetUri: 'viking://mock/memories',
        timeoutMs: opts.timeoutMs,
      });
      const timeoutTool = wrapTool(timeoutSource, {
        id: 'mockmem-timeout',
        targetUri: 'viking://mock/memories',
        timeoutMs: opts.timeoutMs,
      });
      const timeoutWrapper = buildWrapper({
        FederatedGateway,
        kbGateway,
        tools: [timeoutTool],
        timeoutMs: opts.timeoutMs,
      });
      const timeoutCase = await runTimeoutCase({
        kbGateway,
        timeoutWrapper,
        queries,
        topK: opts.topK,
      });
      timeoutCase.mockServer = { requests: timeoutServer.state.requests };
      report.timeoutCase = timeoutCase;
      report.gate = evaluateGate(report);
      if (servers[0] !== undefined) {
        report.mockServer = { requests: servers[0].state.requests, failures: servers[0].state.failures };
      }
    }
  } finally {
    for (const server of servers.reverse()) {
      try {
        await server.close();
      } catch {
        /* 关闭失败不掩盖主结果 */
      }
    }
  }

  mkdirSync(path.dirname(outPath), { recursive: true });
  mkdirSync(path.dirname(jsonPath), { recursive: true });
  const json = JSON.stringify(report, null, 2);
  writeFileSync(jsonPath, `${json}\n`, 'utf8');
  writeFileSync(outPath, renderMarkdown(report), 'utf8');

  console.log(`federation-latency: mode=${report.mode} count=${opts.count}`);
  console.log(
    `off  p50/p95/mean = ${report.latency.off.p50}/${report.latency.off.p95}/${report.latency.off.mean} ms; ` +
      `on = ${report.latency.on.p50}/${report.latency.on.p95}/${report.latency.on.mean} ms; ` +
      `p95Delta = ${report.latency.p95DeltaMs} ms`,
  );
  console.log(
    `resultsIdentical=${report.latency.resultsIdentical} kbFieldsIdentical=${report.latency.kbFieldsIdentical} ` +
      `refsNonEmpty=${report.latency.refsNonEmpty}/${opts.count} degraded=${report.latency.degradedCount}`,
  );
  if (report.timeoutCase !== null && report.timeoutCase !== undefined) {
    console.log(
      `timeoutCase: timeoutsRecorded=${report.timeoutCase.timeoutsRecorded}/${report.timeoutCase.count} ` +
        `timeoutRate=${report.timeoutCase.timeoutRate} degradedRate=${report.timeoutCase.degradedRate} ` +
        `resultsIdentical=${report.timeoutCase.resultsIdentical}`,
    );
    const verdict = report.gate.pass ? 'PASS' : 'FAIL';
    console.log(`gate: ${verdict} (p95Delta ${report.latency.p95DeltaMs}ms <= ${GATE.p95DeltaMaxMs}ms)`);
    console.log(`wrote ${outPath}`);
    console.log(`wrote ${jsonPath}`);
    if (!report.gate.pass) process.exitCode = 1;
  } else {
    console.log('live: 手工观测，不设自动门禁');
    console.log(`wrote ${outPath}`);
    console.log(`wrote ${jsonPath}`);
  }
}

function buildCommand(opts) {
  const parts = ['node eval/kb-qa/adapters/federation-latency.mjs'];
  if (opts.live) {
    parts.push('--live', `--count ${opts.count}`, `--memory-url ${opts.memoryUrl}`, `--memory-target-uri ${opts.memoryTargetUri}`);
  } else {
    parts.push(`--count ${opts.count}`, `--mock-delay ${opts.mockDelay}`, `--fail-every ${opts.failEvery}`);
  }
  return parts.join(' ');
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

await main();
