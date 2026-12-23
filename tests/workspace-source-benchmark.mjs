// 手动验收：只读外部成稿，在隔离工作区走实际 SQLite、Ollama、HTTP MCP 与预览。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { defaultConfig } from '../dist/src/config.js';
import { startService } from '../dist/src/service/index.js';
import { createMemorySecretStore } from '../dist/src/settings/llm-secret-store.js';
import { cleanupTempDir, makeTempDir } from '../dist/tests/helpers/tmp.js';
import { registerProjectMcp } from '../dist/tests/helpers/project-mcp.js';

const [folder, file, extra] = process.argv.slice(2);
const cases = JSON.parse(readFileSync(file, 'utf8'));
const source = { id: 'external', name: '验收', root: realpathSync.native(folder), include: ['**/*.md'], exclude: ['_INDEX.md'] };
const dir = makeTempDir('workspace-source-eval-');
const root = path.join(dir, 'checkout');
const local = path.join(root, '.synaptex');
const client = new Client({ name: 'source-eval', version: '1' });
let service;
try {
  mkdirSync(local, { recursive: true });
  const sources = [source];
  if (existsSync(path.join(source.root, '.synaptex-revision'))) source.sync = 'publish';
  if (extra) sources.push({ ...source, sync: 'watch', id: 'additional', root: realpathSync.native(extra) });
  writeFileSync(path.join(local, 'config.json'), JSON.stringify({ version: 2, sources }));
  service = await startService({
    dataDir: path.join(dir, 'service'), config: defaultConfig(), port: 0, lockFile: null,
    secretStore: createMemorySecretStore(), createAnswer: () => undefined, info() {},
  });
  const knowledge = service.workspaceRuntime.knowledge;
  const endpoint = await registerProjectMcp(service.url, root);
  await client.connect(new StreamableHTTPClientTransport(endpoint));
  await assert.rejects(knowledge.synchronize(root), /授权/);
  for (const item of sources) knowledge.grants.update(root, sources, item);
  const start = performance.now();
  const stats = await knowledge.synchronize(root);
  assert.ok(stats.documents > 0);
  const db = new DatabaseSync(path.join(local, 'index.db'), { readOnly: true });
  try {
    for (const { uri, content, source_id } of db.prepare('SELECT uri,content,source_id FROM documents').iterate()) {
      const name = decodeURIComponent(uri.slice(('markdown://' + source_id + '/').length));
      const dir = sources.find(item => item.id === source_id).root;
      assert.ok(content === readFileSync(path.join(dir, name), 'utf8').replace(/^\uFEFF/, ''), '正文不符');
    }
    const missing = db.prepare('SELECT 1 FROM embedded_parts WHERE vector IS NULL LIMIT 1');
    while (missing.get()) {
      assert.ok(performance.now() - start < 240000, '等待本机向量超时');
      await delay(250);
    }
    console.log({ ...stats, parts: db.prepare('SELECT count(*) AS n FROM embedded_parts').get().n,
      buildMs: Math.round(performance.now() - start) });
  } finally { db.close(); }

  const kb = await knowledge.resolve(root, defaultConfig().gateway);
  const modes = (await kb.search(cases[0].query, 5)).embeddedRetrieval;
  assert.equal(modes.length, sources.length);
  assert.ok(modes.every(row => row.mode === 'hybrid'));
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), ['synaptex_answer']);
  const result = await client.callTool({ name: 'synaptex_answer', arguments: { query: cases[0].query, source: source.id } });
  assert.ok(result.isError, '未配置 DSH，来源限定请求不能返回原文');
  // 单测检索层，不把私有原文发给远程模型。工具调用及回答流程由独立服务测试验证。
  for (const filter of extra ? [undefined, source.id] : [undefined]) {
    const times = [];
    let top1 = 0, recall = 0, positive = 0, multi = 0, complete = 0, absentHits = 0, previews = 0;
    for (const { query, expected, kind } of cases) {
      const before = performance.now();
      const { results, degraded, partial } = await kb.search(query, 5, filter
        ? { workspaceScope: { sourceIds: [filter], includeGlobal: false } } : undefined);
      times.push(performance.now() - before);
      assert.ok(!degraded && !partial);
      if (kind === 'absent') { absentHits += Number(!!results.length); continue; }
      positive++;
      const positions = expected.map(([name, title]) => results.findIndex(r => decodeURIComponent(r.uri) === 'markdown://external/' + name && r.heading === title));
      top1 += Number(positions.includes(0));
      recall += positions.filter(n => n >= 0).length / positions.length;
      if (kind === 'multi') { multi++; complete += Number(!positions.includes(-1)); }
      if (!results.length) continue;
      const { uri, sectionId, heading } = results[0];
      assert.ok(heading && sectionId);
      const response = await fetch(new URL('/api/workspace-docs/preview', service.url), {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-synaptex-request': '1' },
        body: JSON.stringify({ workspace: root, uri, sectionId }),
      });
      assert.ok(response.ok && (await response.json()).nodes.length);
      previews++;
    }
    times.sort((a,b) => a-b);
    console.log({ filter, positive, top1, recall5: recall / positive, complete, multi, absentHits, previews,
      p95: times[Math.ceil(times.length * .95) - 1] });
  }
} finally {
  await client.close();
  await service?.close();
  cleanupTempDir(dir);
}
