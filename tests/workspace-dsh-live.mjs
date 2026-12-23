// 手动真实模型 A/B。在命令中显式指定已配置服务的 origin；问题和文档片段会发给它。
// 不加载全局知识源、记忆、代码或评测答案。每次请求独立 DSH 会话，复用同一份本机向量索引。
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomInt } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { dataDir, loadConfig } from '../dist/src/config.js';
import { Gateway } from '../dist/src/gateway.js';
import { IndexStore } from '../dist/src/index/store.js';
import { MarkdownClient, MARKDOWN_URL } from '../dist/src/kb/markdown.js';
import { documentVersion } from '../dist/src/kb/pointer.js';
import { parseSections } from '../dist/src/kb/section.js';
import { buildAnswerService } from '../dist/src/service/assemble.js';
import { prepareDshRuntime } from '../dist/src/settings/llm-profile.js';
import { createDpapiSecretStore } from '../dist/src/settings/llm-secret-store.js';
import { createLlmKeyManager } from '../dist/src/settings/llm-key.js';
import { makeTempDir, cleanupTempDir } from '../dist/tests/helpers/tmp.js';
import { chunks, hash, vectors } from './helpers/engine-data.mjs';

const { values: args } = parseArgs({ options: {
  docs: { type: 'string' }, cases: { type: 'string', multiple: true }, cache: { type: 'string' },
  origin: { type: 'string' }, only: { type: 'string' }, limit: { type: 'string' }, jobs: { type: 'string', default: '2' },
} });
const config = loadConfig();
assert.ok(config.llm && args.origin && new URL(config.llm.baseUrl).origin === args.origin, '请核对回答服务 origin');
assert.ok(args.cases?.length && args.docs && args.cache);
const jobs = Number(args.jobs);
assert.ok(Number.isInteger(jobs) && jobs >= 1 && jobs <= 4);
const inputs = args.cases.flatMap((file, group) => JSON.parse(readFileSync(file, 'utf8'))
  .map(({ query }, i) => ({ group, i, query })));
const limit = Number(args.limit ?? inputs.length);
assert.ok(Number.isInteger(limit) && limit > 0 && limit <= inputs.length);
const queue = inputs.slice(0, limit).filter(q => !args.only || args.only.split(',').includes(q.group + '.' + q.i));
const total = queue.length;
assert.ok(total > 0);
const output = makeTempDir('dsh-eval-');
const runtime = makeTempDir('dsh-work-');
const context = new AsyncLocalStorage();
const keys = createLlmKeyManager({ secret: createDpapiSecretStore({ dataDir: dataDir() }), log() {} });
const store = new IndexStore(':memory:');
let service;
try {
  const id = 'battle';
  const client = new MarkdownClient({ id, baseUrl: MARKDOWN_URL, kbUri: path.resolve(args.docs) },
    name => name !== '_INDEX.md');
  const rows = [];
  for (const { uri } of await client.listFiles()) {
    const file = decodeURIComponent(uri.slice(('markdown://' + id + '/').length));
    const text = await client.readContent(uri);
    const sections = parseSections(uri, text);
    store.syncMarkdownDocument(uri, documentVersion(text), null, Buffer.byteLength(text), text, sections, id, 'workspace', client.origin);
    const title = text.match(/^# (.+)$/m)?.[1] ?? '';
    for (const s of sections) rows.push({ ...s, title, file, id: rows.length });
  }
  const parts = chunks(rows);
  const matrix = await vectors(parts, args.cache);
  const pending = store.embedded.missing(id, client.origin, parts.length + 1);
  assert.equal(parts.length, pending.length);
  store.embedded.save(pending.map(({ text, ...ref }, i) => {
    assert.ok(text === parts[i].text);
    return { ...ref, vector: matrix.subarray(i * 1024, (i + 1) * 1024) };
  }));
  const kb = new Gateway({ sections: store, config: config.gateway, defaultProject: 'workspace',
    sources: [{ id, client, scope: 'project', project: 'workspace' }], poolWorkspaceSources: true, requireDsh: true });
  const realSearch = kb.search.bind(kb);
  kb.search = async (query, k, scope) => {
    const record = context.getStore();
    assert.deepEqual(scope?.workspaceScope, { sourceIds: [id], includeGlobal: false });
    const result = await realSearch(query, k, record.baseline ? { ...scope, workspaceSeeds: false } : scope);
    assert.equal(result.embeddedRetrieval?.[0]?.mode, 'hybrid');
    if (scope.workspaceSeeds) record.seeds = result.results.map(r => [r.uri, r.heading]);
    else record.searches++;
    return result;
  };
  const profile = await prepareDshRuntime({ config, dataDir: runtime, llm: config.llm });
  assert.notEqual(await keys.sync(config.llm), 'none');
  const workspace = { knowledge: { resolve: async () => kb }, store: { resolve: () => assert.fail('unexpected mapping') },
    detector: { ensureFresh: async () => ({ available: false }) } };
  const log = line => {
    const record = context.getStore();
    if (record && line.includes('knowledge_expand(')) record.expands++;
    if (record && /DSH answer failed|timeout|DSH returned empty/i.test(line)) {
      record.failure = /timeout/i.test(line) ? 'timeout' : 'model';
    }
  };
  service = buildAnswerService(config, undefined, { search: () => assert.fail('global scope') },
    log, profile.llm.dshHome, profile.llm, workspace);
  assert.ok(service, '未配置回答模型');
  const meta = { model: config.llm.model, corpus: hash(JSON.stringify(parts)), queries: hash(JSON.stringify(queue)), jobs, total };
  writeFileSync(path.join(output, 'meta.json'), JSON.stringify(meta));
  console.log({ output, ...meta });
  const review = new Map();
  let done = 0, failures = 0;
  async function pair({ group, i, query }) {
    const order = randomInt(2) ? [true, false] : [false, true];
    const texts = [], calls = [];
    for (const baseline of order) {
      const record = { group, i, baseline, searches: 0, expands: 0 };
      const start = performance.now();
      let answer = '';
      try {
        const result = await context.run(record, () =>
          service.answerWorkspace({ workspace: runtime, source: id, projectBound: true, query, topK: 15 }));
        if (result.answered && record.seeds) answer = result.text;
      } catch { record.failure ??= 'unavailable'; }
      record.ms = Math.round(performance.now() - start);
      record.ok = !!answer;
      if (!answer) failures++;
      texts.push(answer);
      calls.push(record);
      appendFileSync(path.join(output, 'runs.jsonl'), JSON.stringify(record) + '\n');
    }
    appendFileSync(path.join(output, 'answers-' + group + '.jsonl'), JSON.stringify({ i, query, texts }) + '\n');
    if (!review.has(group)) review.set(group, []);
    review.get(group).push({ calls, blind: { i, query, texts } });
    console.log('pairs', ++done, 'of', total, 'failures', failures);
  }
  await pair(queue.shift());
  assert.ok(failures < 2, '首题两组均不可用，停止本次运行');
  await Promise.all(Array.from({ length: jobs }, async () => {
    while (queue.length && failures < 6) await pair(queue.shift());
  }));
  assert.equal(done, total, '模型不可用次数过多');
  // 每组按原题号对齐。盲评时只提供 blind 文件与独立标准，key 和运行记录用于解盲。
  for (const [group, pairs] of review) {
    pairs.sort((a,b) => a.blind.i - b.blind.i);
    writeFileSync(path.join(output, group + '-blind.json'), JSON.stringify(pairs.map(p => p.blind), null, 2));
    writeFileSync(path.join(output, group + '-key.json'), JSON.stringify(pairs.map(p => p.calls), null, 2));
  }
} finally {
  await service?.dispose();
  keys.clear();
  store.close();
  cleanupTempDir(runtime);
}
