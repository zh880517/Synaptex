import { buildIndex, rebuildIndexForSources } from '../src/index/build.js';
import { AnswerService } from '../src/answer/service.js';
import { parseSections } from '../src/kb/section.js';
import { CitationVerifier } from '../src/answer/citation-verifier.js';
import { createGrepBackend } from '../src/workspace/grep.js';
import { writeFileSync } from 'node:fs';
import { createHttpServer } from '../src/server/index.js';
import { Gateway } from '../src/gateway.js';
import { defaultConfig } from '../src/config.js';
import { lookup, pointer } from '../src/kb/pointer.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, cleanupTempDir } from './helpers/tmp.js';
import { OpenVikingClient } from '../src/kb/openviking.js';
import { IndexStore } from '../src/index/store.js';

const row = { uri: 'viking://kb/a.md', size: 2 };
const page = (result: unknown[], has_more = false) => ({ status: 'ok', result, has_more });
for (const [label, payload] of Object.entries({
  invalid: {}, error: { ...page([]), status: 'error' }, malformed: page([{}]),
  empty: page([], true), repeated: page([row], true), badFlag: { ...page([]), has_more: 1 },
  overflow: null,
})) {
  test('incomplete listing preserves previous index: ' + label, async () => {
    const dir = makeTempDir('manifest-');
    const store = new IndexStore(path.join(dir, 'index.db'));
    try {
      store.upsertDocument('old', 'old', null, 3, 'old', []);
      let offset = 0;
      const client = new OpenVikingClient({ baseUrl: 'http://mock', kbUri: 'viking://kb',
        fetchImpl: async () => Response.json(payload ?? page(
          Array.from({ length: 100 }, () => ({ uri: 'viking://kb/' + offset++ + '.txt' })), offset < 5001)),
      });
      await assert.rejects(buildIndex(client, store), /清单不完整/);
      assert.ok(store.getDocument('old'));
      const empty = new OpenVikingClient({ baseUrl: 'http://mock', kbUri: 'viking://kb',
        fetchImpl: async () => Response.json(page([])) });
      assert.equal((await buildIndex(empty, store)).removed, 1);
    } finally { store.close(); cleanupTempDir(dir); }
  });
}

test('two sources with identical metadata keep both bodies in either order', async () => {
  const dir = makeTempDir('source-key-');
  const store = new IndexStore(path.join(dir, 'index.db'));
  try {
    for (const sourceId of ['a','b','b','a']) {
      await buildIndex({ find: async () => [], listFiles: async () => [{ ...row, modTime: 'same' }],
        readContent: async () => sourceId }, store, { sourceId });
    }
    assert.equal(store.counts().documents, 2);
    assert.equal(store.getDocument(row.uri), null);
    store.deleteMissing(new Set(), 'b');
    assert.equal(store.getDocument(row.uri)?.content, 'a');
  } finally { store.close(); cleanupTempDir(dir); }
});

test('scope, endpoint, repeated titles and changed document version bind exact evidence', async () => {
  const dir = makeTempDir('section-scope-');
  const store = new IndexStore(path.join(dir, 'index.db'));
  try {
    const client = { find: async () => [{ uri: row.uri, score: 1 }],
      listFiles: async () => [{ ...row, modTime: null }], readContent: async () => '## same\nfirst\n## same\nsecond' };
    const sources = ['a','b'].map(id => ({ id, project: id, scope: 'project' as const, origin: id, client }));
    for (const s of sources) await buildIndex(client, store, { sourceId: s.id, origin: s.origin });
    const gateway = new Gateway({ sections: store, sources, config: { ...defaultConfig().gateway, maxPerDoc: 2 }, defaultProject: 'a' });
    const reader = gateway.sectionsFor({ workspaceScope: { sourceIds: ['a'], includeGlobal: true } });
    const hits = (await gateway.search('same')).results;
    assert.deepEqual(hits.map(hit => lookup(reader, hit.uri, pointer(hit))?.text), ['first','second']);
    assert.equal(lookup(reader, row.uri, 'same'), undefined);
    assert.equal(lookup(reader, row.uri, pointer(store.getSections(row.uri,'b')![0]!)), undefined);
    assert.equal(store.getSections(row.uri,'a','changed'), null);
    await buildIndex({ ...client, readContent: async () => '## same\nchanged' }, store, { sourceId: 'a', origin: 'a' });
    assert.equal(lookup(reader, row.uri, pointer(hits[0]!)), undefined);
    assert.equal(lookup(reader, row.uri, 'same')?.text, 'changed');
  } finally { store.close(); cleanupTempDir(dir); }
});

test('preface, fenced headings and nested fences', () => {
  const rows = parseSections('doc', '# title\nintro\n~~~~ts\n## example\n~~~\n# hidden\n~~~~\n## real\ntext');
  assert.deepEqual(rows.map(s => s.heading), ['title', 'real']);
  assert.match(rows[0]!.text, /intro[\s\S]*## example/);
});

test('strict verification considers every cited section regardless of order', async () => {
  const verifier = new CitationVerifier({ apiKey: 'mock', baseUrl: 'http://mock', model: 'mock',
    fetchImpl: async (_, init) => Response.json({ choices: [{ message: { content:
      JSON.stringify({ supported: String(init?.body).includes('evidence') ? [1] : [] }) } }] }) });
  for (const citations of [['a#one','b#two'], ['b#two','a#one']]) {
    const result = await verifier.verify({ points: [{ text: 'claim', citations }], citations, chars: 5, tokensEstimate: 3 },
      { getSections: uri => [{ uri, heading: uri === 'a' ? 'one' : 'two', level: 1, text: uri === 'a' ? 'unrelated' : 'evidence' }] });
    assert.equal(result.points.length, 1);
  }
});

test('OpenViking and verifier deadlines include reading the response body', async () => {
  let aborts = 0;
  const slow: typeof fetch = async (_, init) => new Response(new ReadableStream({
    start(controller) {
      const timer = setTimeout(() => controller.close(), 200);
      init!.signal!.addEventListener('abort', () => {
        aborts++;
        clearTimeout(timer);
        controller.error(init!.signal!.reason);
      });
    },
  }));
  const options = { baseUrl: 'http://mock', timeoutMs: 20, fetchImpl: slow };
  const client = new OpenVikingClient({ ...options, kbUri: 'viking://kb' });
  const verifier = new CitationVerifier({ ...options, apiKey: 'mock', model: 'mock' });
  const citations = ['a#one'];
  await assert.rejects(client.readContent('a'), /timeout/);
  await assert.rejects(verifier.verify({ points: [{ text: 'claim', citations }], citations, chars: 5, tokensEstimate: 3 },
    { getSections: uri => [{ uri, heading: 'one', level: 1, text: 'content' }] }), /timeout/);
  assert.equal(aborts, 2);
});

test('backfill limits concurrency and distinguishes partial, failed, empty', async () => {
  let active = 0, peak = 0, count = 12, successful = 1;
  const gateway = new Gateway({ config: defaultConfig().gateway, sections: { getSections: () => null },
    client: { find: async () => Array.from({ length: count }, (_, i) => ({ uri: String(i), score: 1 })),
      async readContent(uri) {
        peak = Math.max(peak, ++active);
        await new Promise(done => setTimeout(done, 5));
        active--;
        if (Number(uri) >= successful) throw new Error('offline');
        return '## text\ntext';
      } } });
  const partial = await gateway.search('text');
  assert.equal(partial.partial, true);
  assert.ok(peak > 1 && peak <= 4);
  successful = 0;
  assert.equal((await gateway.search('text')).degraded, true);
  count = 0;
  assert.equal((await gateway.search('text')).degraded, false);
});

test('builtin scan yields to health requests and stops at deadline', async () => {
  const dir = makeTempDir('grep-budget-');
  const server = createHttpServer({ config: defaultConfig(), gateway: { search: async () => { throw Error(); } } });
  try {
    const data = 'many lines\n'.repeat(45000);
    for (let n = 0; n < 36; n++) writeFileSync(path.join(dir, n + '.txt'), data);
    await new Promise<void>(resolve => server.listen(0,'127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const backend = createGrepBackend({ env: {}, timeoutMs: 75 });
    let finished = false;
    const pending = backend.grep(dir, { pattern: 'missing' }).finally(() => { finished = true; });
    const response = await fetch('http://127.0.0.1:' + addr.port + '/health');
    assert.equal(response.status, 200);
    assert.equal(finished, false);
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.message, /超时/);
  } finally { await new Promise<void>(done => server.close(() => done())); cleanupTempDir(dir); }
});

test('backfill aborts outstanding reads and does not start remaining documents', async () => {
  let started = 0, aborted = 0;
  const gateway = new Gateway({ config: { ...defaultConfig().gateway, sourceTimeoutMs: 30 },
    sections: { getSections: () => null }, client: {
      find: async () => Array.from({ length: 10 }, (_, i) => ({ uri: String(i), score: 1 })),
      readContent: async (_uri, signal) => new Promise<string>((_resolve, reject) => {
        started++;
        signal!.addEventListener('abort', () => { aborted++; reject(signal!.reason); });
      }),
    } });
  assert.equal((await gateway.search('text')).degraded, true);
  assert.equal(started, 4);
  assert.equal(aborted, started);
});

test('mixed live and indexed sources cannot substitute the other body for a citation', async () => {
  const dir = makeTempDir('mixed-');
  const store = new IndexStore(path.join(dir, 'index.db'));
  try {
    const uri = row.uri;
    store.upsertDocument(uri, 'a', null, 1, 'indexed', parseSections(uri, '## same\nindexed'), 'a');
    const sources = ['a','b','other'].map(id => ({
      id, project: id === 'other' ? 'outside' : 'p', scope: 'project' as const,
      client: { find: async () => [{ uri, score: 1 }], readContent: async () => '## same\nlive' },
    }));
    const gateway = new Gateway({ sources, defaultProject: 'p', config: defaultConfig().gateway, sections: store });
    const bodies: string[] = [];
    const answer = new AnswerService({ gateway, sections: store, answerability: 'off', citationCheck: 'off',
      fastAnswerer: { async answer(_query, sections) {
        bodies.push(...sections.map(s => s.text));
        throw Error('force deep');
      } },
      deepAnswerer: { async answer(query, _sections, context) {
        const {results} = await gateway.search(query, 3, context);
        const citations = results.map(hit => hit.uri + '#' + pointer(hit));
        return { points: [{ text: 'both', citations }], citations, chars: 4, tokensEstimate: 1 };
      } },
    });
    const result = await answer.answer('same');
    assert.deepEqual(bodies.sort(), ['indexed','live']);
    assert.equal(result.mode, 'deep');
    assert.equal(new Set(result.answer.citations).size, 2);
  } finally { store.close(); cleanupTempDir(dir); }
});

test('a failed source prevents missing-file removal from another successful source', async () => {
  const dir = makeTempDir('source-failure-');
  const store = new IndexStore(path.join(dir, 'index.db'));
  try {
    store.upsertDocument(row.uri, 'old', null, 3, 'old', [], 'good');
    const sources = ['good', 'bad'].map(id => ({
      id, baseUrl: 'http://mock', kbUri: 'viking://kb', project: 'p', scope: 'project' as const, enabled: true,
    }));
    const result = await rebuildIndexForSources({ sources, store, clientFor: source => ({
      find: async () => [], readContent: async () => '',
      listFiles: async () => { if (source.id === 'bad') throw Error('incomplete'); return []; },
    }) });
    assert.equal(result.ok, false);
    assert.equal(result.totals.removed, 0);
    assert.equal(store.getDocument(row.uri, 'good')?.content, 'old');
  } finally { store.close(); cleanupTempDir(dir); }
});

test('strict verification batches long inputs without dropping late evidence', async () => {
  let batches = 0;
  const verifier = new CitationVerifier({
    apiKey: 'mock', baseUrl: 'http://mock', model: 'mock',
    fetchImpl: async (_, init) => {
      batches++;
      const prompt = JSON.parse(String(init?.body)).messages[1].content as string;
      assert.ok(prompt.length <= 12000);
      return Response.json({ choices: [{ message: { content:
        JSON.stringify({ supported: prompt.includes('last-evidence') ? [1] : [] }) } }] });
    },
  });
  const citations = Array.from({ length: 12 }, (_, i) => String(i).padStart(2,'0') + '#heading');
  const result = await verifier.verify({ points: [{ text: 'claim', citations }], citations, chars: 5, tokensEstimate: 3 },
    { getSections: uri => [{ uri, heading: 'heading', level: 1, text: uri === '11' ? 'last-evidence' : 'x'.repeat(1600) }] });
  assert.ok(batches > 1);
  assert.equal(result.points.length, 1);
});
