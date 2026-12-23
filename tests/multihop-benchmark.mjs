// 手动离线评测。只读成稿与私有标注，向量推理只用本机 BGE-M3，索引留在内存中。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { IndexStore } from '../dist/src/index/store.js';
import { MarkdownClient, MARKDOWN_URL } from '../dist/src/kb/markdown.js';
import { documentVersion } from '../dist/src/kb/pointer.js';
import { defaultConfig } from '../dist/src/config.js';
import { Gateway } from '../dist/src/gateway.js';
import { parseSections, rankSections } from '../dist/src/kb/section.js';
import { chunks, hash, vectors } from './helpers/engine-data.mjs';
import { engineCases } from '../dist/tests/helpers/engine-cases.js';
import { makeTempDir, WORKSPACE_ROOT } from '../dist/tests/helpers/tmp.js';

const { values: args } = parseArgs({ options: {
  repo: { type: 'boolean' }, docs: { type: 'string' }, cases: { type: 'string', multiple: true }, topics: { type: 'string' },
  state: { type: 'string' }, cache: { type: 'string' }, prepare: { type: 'boolean' }, repeats: { type: 'string', default: '3' },
} });
const load = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const source = { id: 'external', project: 'workspace', scope: 'project' };
const client = new MarkdownClient({ ...source, baseUrl: MARKDOWN_URL, kbUri: args.repo ? WORKSPACE_ROOT : path.resolve(args.docs) },
  file => args.repo ? file === 'README.md' || (file.startsWith('docs/') &&
    !['embedded-retrieval.md', 'workspace-doc-quality.md'].includes(path.posix.basename(file))) : file !== '_INDEX.md',
  directory => !args.repo || directory === 'docs' || directory.startsWith('docs/'));
const rows = [];
const documents = new Map();
for (const { uri } of await client.listFiles()) {
  const file = decodeURIComponent(uri.slice('markdown://external/'.length));
  const content = await client.readContent(uri);
  const title = content.match(/^# (.+)$/m)?.[1] ?? '';
  const sections = parseSections(uri, content);
  documents.set(uri, { content, sections });
  for (const section of sections) rows.push({ ...section, file, title, id: rows.length });
}
const parts = chunks(rows);
const corpus = hash(JSON.stringify(parts));
console.log({ corpus, docs: documents.size, sections: rows.length, chunks: parts.length });
if (args.prepare) {
  await vectors(parts);
} else {
  assert.ok(args.repo || args.cases?.length, '需要 --cases 文件，可重复传入不同题组');
  const cases = args.repo ? [engineCases] : args.cases.map(load);
  const queries = cases.flat().map(c => c.query.trim());
  assert.equal(new Set(queries).size, queries.length, '题目重复');
  const gold = cases.flatMap((group, groupId) => group.map(({ query, kind, expected, relation }, i) => {
    const ids = expected.map(([file, heading]) => {
      const matches = rows.filter(row => row.file === file && row.heading === heading);
      assert.equal(matches.length, 1, JSON.stringify({ groupId, i, file, heading }));
      return matches[0].id;
    });
    assert.equal(new Set(ids).size, kind === 'multi' ? 2 : kind === 'absent' ? 0 : 1);
    return { groupId, i, query, kind, ids, relation, cross: new Set(expected.map(e => e[0])).size > 1 };
  }));
  const matrix = await vectors(parts, args.cache);
  const store = new IndexStore(':memory:');
  try {
    for (const [uri, { content, sections }] of documents) {
      store.syncMarkdownDocument(uri, documentVersion(content), null, Buffer.byteLength(content),
        content, sections, source.id, source.project, client.origin);
    }
    const pending = store.embedded.missing(source.id, client.origin, parts.length + 1);
    assert.equal(pending.length, parts.length);
    store.embedded.save(pending.map(({ text, ...ref }, i) => {
      assert.ok(text === parts[i].text, '向量输入与生产切片不一致');
      return { ...ref, vector: matrix.subarray(i * 1024, (i + 1) * 1024) };
    }));
    const { experiment, strategies } = await import('./helpers/multihop.mjs');
    const run = experiment(rows, parts, matrix, args.topics ? load(args.topics).topics : [], args.state ? load(args.state) : {});
    const config = defaultConfig().gateway;
    const gateway = new Gateway({ config, sections: store, defaultProject: source.project, poolWorkspaceSources: true,
      sources: [{ ...source, client }] });
    const report = await evaluate(gold, gateway, store, config, run, strategies);
    const dir = makeTempDir('multihop-report-');
    writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ corpus, node: process.version,
      questions: cases.map(group => hash(JSON.stringify(group))), ...report }, null, 2));
    console.log(dir);
  } finally { store.close(); }
}

function summary(items) {
  const pos = items.filter(s => s.expected.length);
  const multi = pos.filter(s => s.kind === 'multi');
  const count = (group, key) => group.filter(s => s[key]).length + '/' + group.length;
  const quantile = (values, q) => +values.sort((a,b) => a-b)[Math.ceil(values.length * q) - 1].toFixed(3);
  return {
    top1: count(pos, 'hit'), recall5: +(pos.reduce((sum,s) => sum+s.recall5, 0)/pos.length).toFixed(4),
    all5: count(multi, 'all5'), same: count(multi.filter(s => !s.cross), 'all5'),
    cross: count(multi.filter(s => s.cross), 'all5'),
    chain: count(multi.filter(s => s.relation === 'chain'), 'all5'),
    all15: count(multi, 'all15'), single1: count(pos.filter(s => s.kind !== 'multi'), 'hit'),
    single5: count(pos.filter(s => s.kind !== 'multi'), 'all5'),
    negativeHit: count(items.filter(s => s.kind === 'absent'), 'nonempty'),
    p50: quantile(items.flatMap(s => s.ms), .5), p95: quantile(items.flatMap(s => s.ms), .95),
  };
}

async function evaluate(gold, gateway, store, config, run, strategies) {
  const ids = new Map();
  const sections = new Map();
  for (const [uri, group] of Map.groupBy(rows, row => row.uri)) {
    const loaded = store.getSections(uri, source.id, client.origin);
    loaded.forEach((s,i) => ids.set(s, group[i].id));
    sections.set(uri, loaded);
  }
  const key = hit => {
    const section = sections.get(hit.uri).find(s => s.sectionId === hit.sectionId);
    assert.ok(section);
    return ids.get(section);
  };
  // 只在本次内存实例截取真实查询向量和排序前的候选，检索器与默认配额均不改动。
  const embedded = store.embedded;
  const search = embedded.searchSources.bind(embedded);
  let candidates, vector;
  embedded.searchSources = (sources, query, q) => {
    vector = q;
    candidates = search(sources, query, q);
    return candidates;
  };
  const repeats = Number(args.repeats);
  assert.ok(Number.isInteger(repeats) && repeats > 0);
  const samples = [];
  for (const [idx,item] of gold.entries()) {
    const { query, ids: expected, ...meta } = item;
    const start = performance.now();
    const upstream = await gateway.search(query, 15);
    const gatewayMs = performance.now() - start;
    assert.ok(vector && !upstream.degraded && !upstream.error && upstream.embeddedRetrieval[0].mode === 'hybrid');
    const raw = candidates.slice(0, config.candidateLimit).map(hit => ({ id: key(hit), score: hit.score }));
    const perCase = new Map();
    for (let n = 0; n < repeats; n++) {
      // 轮换各组运行顺序。单独计时从候选到前 15 的计算，不重复计入共享的模型与 SQLite 查询。
      for (let k = 0; k < strategies.length; k++) {
        const strategy = strategies[(idx + k + n) % strategies.length];
        const before = performance.now();
        const { cap, hits, active } = run(strategy, query, raw, vector);
        const scores = new Map(hits.map(r => [r.id, { fused: r.score }]));
        const docs = [...new Set(hits.map(r => rows[r.id].uri))].map(uri => ({ uri, sourceId: source.id }));
        const ranked = rankSections(query, docs, { ...config, maxPerDoc: cap }, 15, uri => sections.get(uri),
          new Map([[source.id, (_, section) => scores.get(ids.get(section)) ?? null]]));
        const elapsed = performance.now() - before;
        const ordered = ranked.map(key);
        if (strategy === 'base') assert.deepEqual(ordered, upstream.results.map(key), '生产基线不一致');
        if (strategy === 'P0-safe') assert.deepEqual(ordered.slice(0, 5), upstream.results.slice(0, 5).map(key));
        if (n) {
          assert.deepEqual(ordered, perCase.get(strategy).ordered);
          perCase.get(strategy).ms.push(elapsed);
          continue;
        }
        const first = ordered.slice(0,5);
        const found = expected.filter(id => first.includes(id)).length;
        perCase.set(strategy, { ...meta, strategy, active, expected, ordered, gatewayMs, ms: [elapsed],
          hit: expected.includes(first[0]), nonempty: !!first.length, recall5: found/(expected.length || 1),
          all5: found === expected.length, all15: expected.every(id => ordered.includes(id)),
          all20: expected.every(id => raw.some(hit => hit.id === id)),
          all50: expected.every(id => candidates.some(hit => key(hit) === id)),
          doc5: expected.every(id => first.some(hit => rows[hit].file === rows[id].file)),
        });
      }
    }
    assert.deepEqual(perCase.get('P0-tail').ordered.slice(0, 5), perCase.get('P0').ordered.slice(0, 5));
    const live = await gateway.search(query, 15, { workspaceSeeds: true });
    assert.equal(live.embeddedRetrieval?.[0]?.mode, 'hybrid');
    assert.deepEqual(live.results.slice(0, 5), upstream.results.slice(0, 5), '前五条内容或顺序变化');
    assert.deepEqual(live.results.map(key), perCase.get('P0-safe').ordered, '生产首轮与实验不一致，题号 ' + idx);
    samples.push(...perCase.values());
  }
  const results = {};
  for (const [label, data] of [[args.repo ? 'repo' : 'original',samples.filter(s => !s.groupId)], ['blind',samples.filter(s => s.groupId)]]) {
    if (!data.length) continue;
    results[label] = Object.fromEntries(strategies.map(strategy => [strategy, summary(data.filter(s => s.strategy === strategy))]));
    console.log(label);
    console.table(results[label]);
  }
  return { repeats, results, samples };
}
