#!/usr/bin/env node
/**
 * Engram 图 + embedding 验证（评测用）：
 * active units → embedding → semantic kNN 边 → query embedding seed → 2 跳扩散
 * → 给 source section boost → 复用产品 Gateway 检索并输出 run。
 *
 * 用法：node eval/kb-qa/adapters/graph-embedding.mjs --home <SYNAPTEX_HOME> \
 *   --weights 0.02,0.05 --out-dir eval/kb-qa/runs/product-graph-embedding
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVAL_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(EVAL_DIR, '..', '..');
const DIST = path.join(REPO_ROOT, 'dist', 'src');
const DEFAULT_QUERIES = path.join(EVAL_DIR, 'queries.jsonl');

const { IndexStore } = await import(pathToFileURL(path.join(DIST, 'index', 'store.js')).href);
const { OpenVikingClient } = await import(pathToFileURL(path.join(DIST, 'kb', 'openviking.js')).href);
const { Gateway } = await import(pathToFileURL(path.join(DIST, 'gateway.js')).href);

function parseArgs(argv) {
  const opts = {
    queries: DEFAULT_QUERIES,
    home: null,
    outDir: path.join(EVAL_DIR, 'runs', 'product-graph-embedding'),
    weights: [0.02, 0.05],
    topK: 5,
    candidateLimit: 20,
    neighbors: 6,
    edgeThreshold: 0.72,
    apiKeyEnv: 'LITLLM_API_KEY',
    baseUrl: 'https://llm.moontontech.net/v1',
    model: 'text-embedding-3-small',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (eq === -1) { value = argv[i + 1]; i += 1; }
    if (name === 'queries') opts.queries = path.resolve(value);
    else if (name === 'home') opts.home = path.resolve(value);
    else if (name === 'out-dir') opts.outDir = path.resolve(value);
    else if (name === 'weights') opts.weights = value.split(',').map(Number).filter((n) => Number.isFinite(n) && n >= 0);
    else if (name === 'top-k') opts.topK = Number.parseInt(value, 10);
    else if (name === 'candidate-limit') opts.candidateLimit = Number.parseInt(value, 10);
    else if (name === 'neighbors') opts.neighbors = Number.parseInt(value, 10);
    else if (name === 'edge-threshold') opts.edgeThreshold = Number(value);
    else if (name === 'api-key-env') opts.apiKeyEnv = value;
    else if (name === 'base-url') opts.baseUrl = value.replace(/\/+$/, '');
    else if (name === 'model') opts.model = value;
    else throw new Error(`未知参数: --${name}`);
  }
  if (!opts.home) throw new Error('必须传 --home');
  const apiKey = process.env[opts.apiKeyEnv]?.trim();
  if (!apiKey) throw new Error(`环境变量 ${opts.apiKeyEnv} 未设置`);
  opts.apiKey = apiKey;
  return opts;
}

async function embed(opts, texts) {
  const vectors = [];
  for (let i = 0; i < texts.length; i += 32) {
    const batch = texts.slice(i, i + 32);
    const response = await fetch(`${opts.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({ model: opts.model, input: batch }),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`embedding HTTP ${response.status}: ${text.slice(0, 200)}`);
    const payload = JSON.parse(text);
    const data = Array.isArray(payload.data) ? payload.data : [];
    for (const item of data) vectors.push(Float32Array.from(item.embedding));
  }
  if (vectors.length !== texts.length) throw new Error(`embedding 数量不匹配: ${vectors.length}/${texts.length}`);
  return vectors;
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

function loadUnits(home) {
  const db = new DatabaseSync(path.join(home, 'units.db'));
  const rows = db.prepare("SELECT id, trigger_when, spike_summary, detail, source_uri, source_heading FROM units WHERE status='active'").all();
  db.close();
  return rows.map((row) => ({
    id: String(row.id),
    text: `${row.trigger_when}\n${row.spike_summary}\n${String(row.detail).slice(0, 600)}`,
    sourceUri: String(row.source_uri),
    sourceHeading: String(row.source_heading),
  }));
}

function buildNeighbors(units, vectors, opts) {
  const neighbors = new Map();
  for (let i = 0; i < units.length; i += 1) {
    const scores = [];
    for (let j = 0; j < units.length; j += 1) {
      if (i === j) continue;
      const similarity = cosine(vectors[i], vectors[j]);
      if (similarity >= opts.edgeThreshold) scores.push({ j, score: similarity });
    }
    scores.sort((a, b) => b.score - a.score);
    neighbors.set(units[i].id, scores.slice(0, opts.neighbors).map((item) => ({
      id: units[item.j].id,
      weight: Math.min(0.9, 0.45 + 0.55 * ((item.score - opts.edgeThreshold) / (1 - opts.edgeThreshold))),
    })));
  }
  return neighbors;
}

function queryBoosts(units, vectors, neighbors, queryVector, weight) {
  const seeds = units.map((unit, index) => ({ id: unit.id, score: cosine(queryVector, vectors[index]) }))
    .filter((seed) => seed.score >= 0.35)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
  const activation = new Map(seeds.map((seed) => [seed.id, seed.score]));
  for (const decay of [0.5, 0.3]) {
    const next = new Map(activation);
    for (const [id, value] of activation) {
      for (const neighbor of neighbors.get(id) ?? []) {
        const spread = value * neighbor.weight * decay;
        if (spread > (next.get(neighbor.id) ?? 0)) next.set(neighbor.id, spread);
      }
    }
    activation.clear();
    for (const [id, value] of next) activation.set(id, value);
  }
  const max = Math.max(0, ...activation.values());
  const boosts = new Map();
  if (max <= 0) return boosts;
  const byId = new Map(units.map((unit) => [unit.id, unit]));
  for (const [id, value] of activation) {
    const unit = byId.get(id);
    if (!unit) continue;
    const key = `${unit.sourceUri}\u0000${unit.sourceHeading}`;
    boosts.set(key, Math.max(boosts.get(key) ?? 0, weight * (value / max)));
  }
  return boosts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const queries = readFileSync(opts.queries, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const units = loadUnits(opts.home);
  console.log(`embedding ${units.length} units...`);
  const unitVectors = await embed(opts, units.map((unit) => unit.text));
  console.log(`embedding ${queries.length} queries...`);
  const queryVectors = await embed(opts, queries.map((query) => query.question));
  const neighbors = buildNeighbors(units, unitVectors, opts);
  const index = new IndexStore(path.join(opts.home, 'index.db'));
  const client = new OpenVikingClient({ baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://resources/mlbb/battle' });
  mkdirSync(opts.outDir, { recursive: true });
  try {
    for (const weight of opts.weights) {
      const boostsByQuery = new Map();
      for (let i = 0; i < queries.length; i += 1) {
        boostsByQuery.set(queries[i].question, queryBoosts(units, unitVectors, neighbors, queryVectors[i], weight));
      }
      const gateway = new Gateway({
        client,
        config: {
          topK: opts.topK,
          candidateLimit: opts.candidateLimit,
          maxPerDoc: 2,
          docWeight: 0.45,
          lexWeight: 0.55,
          headingBonus: 0.15,
          bodyBonus: 0.03,
          existenceCoverage: 0.8,
          minLexical: 0,
          unitWeight: 0,
          graphWeight: 0,
        },
        sections: index,
        graph: { computeBoosts: (query) => boostsByQuery.get(query) ?? new Map() },
      });
      const lines = [];
      for (const query of queries) {
        const response = await gateway.search(query.question);
        lines.push(JSON.stringify({
          id: query.id,
          granularity: 'section',
          results: response.results,
          latency_ms: response.latencyMs,
          tokens: 0,
          source_calls: 1,
          degraded: response.degraded,
          ...(response.error ? { error: response.error } : {}),
        }));
      }
      const tag = String(weight).replace('.', '');
      const out = path.join(opts.outDir, `2026-12-04-5de72c4-w${tag}.jsonl`);
      writeFileSync(out, `${lines.join('\n')}\n`, 'utf8');
      console.log(`wrote ${out}`);
    }
  } finally {
    index.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
