// 独立开发实验。先构建项目，再传入隔离安装 sqlite-vec@0.1.9、usearch@2.26.5 的目录。
// 合成向量只测索引引入的损失，不衡量语义检索效果。无模型、网络、用户数据或服务依赖。
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cleanupTempDir, makeTempDir } from '../dist/tests/helpers/tmp.js';

assert(process.argv[2], 'node tests/engine-vector.mjs <隔离依赖目录>');
const require = createRequire(path.resolve(process.argv[2], 'package.json'));
const vec = require('sqlite-vec');
const { Index, MetricKind, ScalarKind, exactSearch } = require('usearch');
const dimensions = 512, count = 10_000, k = 10, warmup = 20, queries = 200;
const seed = 0x5a17;
let state = seed;
function random() {
  state = (Math.imul(1664525, state) + 1013904223) >>> 0;
  return state / 2 ** 32;
}

// 每次独立采样单位向量。查询来自相同主题中心，一半混合两个主题，噪声均重新采样。
const centers = Array.from({ length: 128 }, () => Float32Array.from({ length: dimensions }, () => random() - 0.5));
function sample(mixed) {
  const a = centers[Math.floor(random() * centers.length)];
  const b = mixed ? centers[Math.floor(random() * centers.length)] : a;
  const v = new Float32Array(dimensions);
  let norm = 0;
  for (let i = 0; i < dimensions; i++) {
    v[i] = (a[i] + b[i]) / 2 + random() - 0.5;
    norm += v[i] * v[i];
  }
  norm = Math.sqrt(norm);
  for (let i = 0; i < dimensions; i++) v[i] /= norm;
  return v;
}
const data = new Float32Array(count * dimensions);
for (let i = 0; i < count; i++) data.set(sample(false), i * dimensions);
const inputs = Array.from({ length: warmup + queries }, (_, i) => sample(i % 2 === 1));
const ids = BigUint64Array.from({ length: count }, (_, i) => BigInt(i));

function sqlite(db) {
  const start = performance.now();
  db.exec(`PRAGMA temp_store=MEMORY; BEGIN;
    CREATE VIRTUAL TABLE vectors USING vec0(v float[${dimensions}] distance_metric=l2)`);
  const insert = db.prepare('INSERT INTO vectors(rowid,v) VALUES (?,?)');
  for (let i = 0; i < count; i++) insert.run(ids[i], data.subarray(i * dimensions, (i + 1) * dimensions));
  db.exec('COMMIT');
  const buildMs = performance.now() - start;
  const bytes = db.prepare('SELECT page_count * page_size AS n FROM pragma_page_count, pragma_page_size').get().n;
  const find = db.prepare('SELECT rowid FROM vectors WHERE v MATCH ? AND k=?');
  return { name: 'sqlite-vec exact', buildMs, bytes, search: q => find.all(q, k).map(x => x.rowid) };
}

function hnsw(ef, folder) {
  const start = performance.now();
  const index = new Index({
    dimensions, metric: MetricKind.L2sq, quantization: ScalarKind.F32,
    connectivity: 16, expansion_add: 128, expansion_search: ef,
  });
  index.add(ids, data, 1);
  assert.equal(Number(index.size()), count);
  const buildMs = performance.now() - start;
  const file = path.join(folder, 'index-' + ef + '.usearch');
  index.save(file);
  return {
    name: 'USearch HNSW ef=' + ef, buildMs, bytes: statSync(file).size,
    search: q => Array.from(index.search(q, k, 1).keys, Number),
  };
}

function compare(engines) {
  const timings = engines.map(() => []);
  const hits = engines.map(() => 0);
  for (const [i, query] of inputs.entries()) {
    const results = [];
    for (let j = 0; j < engines.length; j++) {
      const slot = (i + j) % engines.length;
      const start = performance.now();
      const keys = engines[slot].search(query);
      const elapsed = performance.now() - start;
      assert.equal(new Set(keys).size, k);
      assert(keys.every(id => Number.isInteger(id) && id >= 0 && id < count));
      results[slot] = keys;
      if (i >= warmup) timings[slot].push(elapsed);
    }
    if (i < warmup) continue;
    const truth = new Set(results[0]);
    results.forEach((keys, j) => { hits[j] += keys.filter(id => truth.has(id)).length; });
  }
  return engines.map(({ name, buildMs, bytes }, j) => {
    const sorted = timings[j].sort((a, b) => a - b);
    const percentile = p => Number(sorted[Math.ceil(p * queries) - 1].toFixed(4));
    return {
      name, buildMs: Math.round(buildMs), bytes, p50Ms: percentile(0.50), p95Ms: percentile(0.95),
      recall10: hits[j] / (queries * k),
    };
  });
}

const folder = makeTempDir('engine-vector-');
try {
  const db = new DatabaseSync(':memory:', { allowExtension: true });
  try {
    vec.load(db);
    db.enableLoadExtension(false);
    console.log({ node: process.version, platform: process.platform, arch: process.arch,
      sqliteVec: db.prepare('SELECT vec_version() AS v').get().v, seed, dimensions, count, k, warmup, queries });
    // SQLite L2 和 USearch 平方 L2 排序等价。原矩阵无建索引耗时，HNSW 序列化时间不计入建库。
    console.table(compare([
      sqlite(db),
      { name: 'USearch exact', buildMs: 0, bytes: data.byteLength,
        search: q => Array.from(exactSearch(data, q, dimensions, k, MetricKind.L2sq, 1).keys, Number) },
      hnsw(16, folder), hnsw(128, folder),
    ]));
  } finally {
    db.close();
  }
} finally {
  console.log('清理本轮向量索引', folder);
  cleanupTempDir(folder);
}
