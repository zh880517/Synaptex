// 离线策略只接收问题、当前来源的原文/元数据和检索候选，不接收题型与标注。
import path from 'node:path';
import { indexTerms } from '../../dist/src/index/fts-terms.js';

const overview = /^(?:0[.、]?\s*)?(?:30\s*秒)?(?:概述|概览|摘要|简介|速览)/;
const clauses = query => query.split(/[，,；;？?。]|以及|并且|同时|然后|接着|又要|又是|再由/)
  .map(s => s.trim()).filter(s => s.length >= 4);
const order = (a, b) => b.score - a.score || a.id - b.id;

function links(rows, groups, topics, state) {
  const symbol = new Map(), adjacent = rows.map(() => new Map()), related = new Map();
  const count = { symbolPairs: 0, docLinks: 0 };
  function connect(file, target, weight) {
    if (file === target || !groups.has(file) || !groups.has(target)) return;
    if (!related.has(file)) related.set(file, new Map());
    const other = related.get(file);
    if (!other.has(target)) count.docLinks++;
    other.set(target, Math.max(other.get(target) ?? 0, weight));
  }
  for (const { file, id, heading, text } of rows) {
    for (const [, name] of text.matchAll(/\]\(([^)#]+\.md)(?:#[^)]*)?\)/g)) {
      connect(file, path.posix.join(path.posix.dirname(file), name), 1);
    }
    for (const token of new Set((heading + ' ' + text).match(/\b[A-Za-z_][\w.]{6,}\b/g))) {
      if (!/[a-z][A-Z]|[_.]/.test(token)) continue;
      if (!symbol.has(token)) symbol.set(token, []);
      symbol.get(token).push(id);
    }
  }
  for (const ids of symbol.values()) {
    if (ids.length < 2 || ids.length > 8) continue;
    for (const i of ids) for (const j of ids) {
      if (rows[i].file === rows[j].file) continue;
      const neighbors = adjacent[i];
      if (!neighbors.has(j)) count.symbolPairs++;
      neighbors.set(j, (neighbors.get(j) ?? 0) + 1 / ids.length);
    }
  }
  const owners = new Map();
  for (const [id, mod] of Object.entries(state.modules ?? {})) {
    for (const name of mod.file_list ?? []) owners.set(name, id + '.md');
  }
  for (const topic of topics) {
    const file = 'topics/' + topic.id + '.md';
    const dependencies = new Map();
    for (const name of state.topics?.[topic.id]?.read_files ?? []) {
      const owner = owners.get(name);
      if (owner) dependencies.set(owner, 1 + (dependencies.get(owner) ?? 0));
    }
    for (const id of topic.depends_on ?? []) connect(file, 'topics/' + id + '.md', 0.6);
    for (const id of topic.modules ?? []) connect(file, id + '.md', 0.35);
    for (const [target, n] of dependencies) {
      const weight = Math.min(1, Math.log2(n + 1) / 4);
      connect(file, target, weight);
      connect(target, file, weight);
    }
  }
  return { count, adjacent, related };
}

export const strategies = ['base', 'cap4', 'cap6', 'down', 'P0', 'P1', 'P2-symbol', 'P2', 'P0-6', 'P0-tail', 'P0-graph', 'P0-safe'];
export function experiment(rows, parts, matrix, topics, state) {
  const started = performance.now();
  const groups = Map.groupBy(rows, row => row.file);
  const chunks = rows.map(() => []);
  parts.forEach(({ id }, i) => chunks[id].push(matrix.subarray(1024 * i, 1024 * (i + 1))));
  const df = new Map();
  const terms = rows.map(row => {
    const title = new Set(indexTerms(row.heading)), all = new Set([...title, ...indexTerms(row.text)]);
    for (const term of all) df.set(term, (df.get(term) ?? 0) + 1);
    return { title, all };
  });
  const graphStart = performance.now();
  const { adjacent, related, count } = links(rows, groups, topics, state);
  console.log({ ...count, termsMs: graphStart - started, graphMs: performance.now() - graphStart });

  return (strategy, query, raw, vector) => {
    const facets = clauses(query);
    const active = facets.length > 1 || /分别|各自|区别|流转|调用链|链路/.test(query);
    if (strategy === 'base' || !active) return { cap: 2, hits: raw, active };
    const cap = strategy === 'down' ? 2 : ['cap6', 'P0-6', 'P0-tail', 'P0-safe'].includes(strategy) ? 6 : 4;
    if (strategy.startsWith('cap')) return { cap, hits: raw, active };
    const first = raw.map(({ id, score }) => ({
      id, score: score * (overview.test(rows[id].heading) ? 0.65 : 1),
    })).sort(order);
    if (['down', 'P0', 'P0-6'].includes(strategy)) return { cap, hits: first, active };

    // 补充消融：保留 P0 的前五，后续放宽到六条，或者只在 P0 候选上加跨篇图权重。
    if (strategy === 'P0-tail' || strategy === 'P0-safe') {
      const protect = strategy === 'P0-safe';
      const counts = new Map();
      const head = [];
      // 保守组锁定当前策略前五，仅放宽 DSH 后十个位置。原始分数相同时沿用生产排序。
      const priority = protect ? [...raw].sort((a,b) => {
        const x = rows[a.id], y = rows[b.id];
        const cmp = (l,r) => l < r ? -1 : l > r ? 1 : 0;
        return Math.round(b.score * 1e6) - Math.round(a.score * 1e6)
          || cmp(x.uri,y.uri) || cmp(x.heading,y.heading);
      }) : first;
      for (const hit of priority) {
        const file = rows[hit.id].file;
        const n = counts.get(file) ?? 0;
        if (head.length === 5) break;
        if (n >= (protect ? 2 : 4)) continue;
        head.push(hit);
        counts.set(file, n + 1);
      }
      const rest = first.filter(hit => !head.some(h => h.id === hit.id));
      // 分数只编码次序，所有方案使用相同的 rankSections 存在性门禁与去重。
      return { cap, active, hits: [...head, ...rest].map((hit, i) => ({ id: hit.id, score: 1 - i / 100 })) };
    }
    if (strategy === 'P0-graph') {
      const hits = first.map(({ id, score }) => {
        let weight = 0;
        for (const [k, seed] of first.slice(0, 5).entries()) {
          weight += ((adjacent[seed.id].get(id) ?? 0)
            + 0.5 * (related.get(rows[seed.id].file)?.get(rows[id].file) ?? 0)) / (k + 1);
        }
        return { id, score: score + 0.12 * Math.min(1, weight) };
      });
      return { cap, active, hits };
    }

    // P1：只复用原问题向量。按标点分段计算词面覆盖，避免单个高频子句独占结果。
    const weights = (facets.length ? facets : [query]).map(s => indexTerms(s)
      .filter(t => df.has(t)).map(t => [t, Math.log((rows.length + 1) / df.get(t))]));
    const features = new Map();
    function feature(id) {
      if (features.has(id)) return features.get(id);
      const { title, all } = terms[id];
      let best = 0;
      for (const words of weights) {
        let matched = 0, total = 0;
        for (const [term, w] of words) {
          total += w;
          if (all.has(term)) matched += w * (title.has(term) ? 1.6 : 1);
        }
        best = Math.max(best, total ? matched / total : 0);
      }
      let semantic = 0;
      for (const part of chunks[id]) {
        let dot = 0;
        for (let j = 0; j < part.length; j++) dot += part[j] * vector[j];
        semantic = Math.max(semantic, dot);
      }
      const result = { best, semantic };
      features.set(id, result);
      return result;
    }
    const initial = new Map(first.map(r => [r.id, r.score]));
    const pool = new Set(initial.keys());
    const files = [...new Set(first.map(hit => rows[hit.id].file))].slice(0, 4);
    for (const file of files) for (const row of groups.get(file)) pool.add(row.id);
    function score(id) {
      const { best, semantic } = feature(id);
      const penalty = overview.test(rows[id].heading) ? 0.65 : 1;
      return 0.55 * (initial.get(id) ?? 0.37 * penalty) + penalty * (0.36 * best + 0.35 * semantic);
    }
    const ranked = [...pool].map(id => ({ id, score: score(id) })).sort(order);
    if (strategy === 'P1') return { cap, hits: ranked.slice(0, 20), active };

    // P2：只沿前五个章节扩展一跳。文档级边只提名相关章节，不能直接把整篇塞进结果。
    const support = new Map();
    function add(id, value) { support.set(id, (support.get(id) ?? 0) + value); }
    for (const [k, hit] of ranked.slice(0, 5).entries()) {
      const factor = 1 / (1 + k);
      for (const [id, w] of adjacent[hit.id]) add(id, w * factor);
      if (strategy === 'P2') {
        for (const [file, w] of related.get(rows[hit.id].file) ?? []) {
          for (const { id } of groups.get(file)) add(id, w * factor * 0.5);
        }
      }
    }
    const candidates = [...support].map(([id, weight]) => ({
      id, score: score(id) + 0.12 * Math.min(1, weight),
    })).sort(order).slice(0, 15);
    const scores = new Map(ranked.map(r => [r.id, r.score]));
    for (const { id, score } of candidates) scores.set(id, score);
    return { cap, hits: [...scores].map(([id, score]) => ({ id, score })).sort(order).slice(0, 20), active };
  };
}
