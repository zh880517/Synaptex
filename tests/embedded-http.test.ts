import assert from 'node:assert/strict';
import { renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startService } from '../src/service/index.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import type { SourcesRebuildResult, SourcesSaveResult, SourcesTestResult, SourcesView } from '../src/settings/sources.js';
import type { KbSection, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

test('本地 Markdown HTTP 全文模式：保存、探测、重建、重启、更新与移除后章节指针失效', async t => {
  const dir = makeTempDir('embedded-http-');
  t.after(() => cleanupTempDir(dir));
  const kbUri = makeTempDir('books-', dir);
  const file = path.join(kbUri, '手册 #1.md');
  const heading = 'Refresh_User';
  const original = '刷新用户信息。';
  const changed = '刷新用户信息后重新下载头像。';
  writeFileSync(file, '## ' + heading + '\n' + original);
  const source = {
    id: 'manual', baseUrl: 'local://markdown', kbUri, scope: 'project', project: 'demo', enabled: true,
  };

  // 不依赖开发机是否运行了 Ollama。其余请求仍经过真实 HTTP、CSRF 校验和服务装配。
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    const url = args[0] instanceof Request ? args[0].url : String(args[0]);
    if (url === 'http://127.0.0.1:11434/api/embed') throw new Error('offline');
    return request(...args);
  });
  const start = () => startService({
    dataDir: dir, host: '127.0.0.1', port: 0, lockFile: null,
    secretStore: createMemorySecretStore(), createAnswer: () => undefined, createMemoryTools: () => [],
    log: null, info: () => {}, error: () => {},
  });
  let service = await start();
  async function json<T>(pathname: string, method = 'GET', payload?: unknown, status = 200): Promise<T> {
    const response = await fetch(service.url + pathname, {
      method, headers: { 'content-type': 'application/json', 'x-synaptex-request': '1' },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    assert.equal(response.status, status, pathname + ' ' + text);
    return JSON.parse(text) as T;
  }
  async function rebuild() {
    const result = await json<SourcesRebuildResult>('/api/index/rebuild', 'POST', {});
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.sectionsVisible, true);
    return result.totals;
  }
  const search = () => json<SearchResponse>('/api/search', 'POST', { query: heading });
  async function expand(expected: string) {
    const found = await search();
    assert.equal(found.results.length, 1, JSON.stringify(found));
    const hit = found.results[0]!;
    assert.equal(hit.heading, heading);
    assert.equal(hit.uri, 'markdown://manual/' + encodeURIComponent(path.basename(file)));
    assert.ok(hit.sectionId);
    const lookup = '/api/section?' + new URLSearchParams({ uri: hit.uri, heading, sectionId: hit.sectionId });
    const section = await json<KbSection>(lookup);
    assert.equal(section.sourceId, source.id);
    assert.equal(section.text, expected);
    return lookup;
  }

  try {
    const settings = '/api/settings/sources';
    const before = await json<SourcesView>(settings);
    const saved = await json<SourcesSaveResult>(settings, 'PUT', {
      mode: 'multi', sources: [source], defaultProject: source.project, expectedDigest: before.digest,
    });
    assert.deepEqual(saved.view.sources, [source]);
    assert.equal(saved.requiresIndexRebuild, true);
    const probe = await json<SourcesTestResult>(settings + '/test', 'POST', { sourceId: source.id });
    assert.equal(probe.ok, true, probe.error);
    assert.equal(probe.kbReachable, true);
    assert.equal(probe.baseUrl, source.baseUrl);
    assert.equal((await rebuild()).indexed, 1);
    const first = await expand(original);

    await service.close();
    service = await start();
    assert.deepEqual((await json<SourcesView>(settings)).sources, [source]);
    assert.equal(await expand(original), first);
    assert.equal((await rebuild()).skipped, 1);
    writeFileSync(file, '## ' + heading + '\n' + changed);
    assert.equal((await rebuild()).indexed, 1);
    const second = await expand(changed);
    assert.notEqual(second, first);
    await json(first, 'GET', undefined, 404);

    renameSync(file, path.join(kbUri, '手册.txt'));
    assert.equal((await rebuild()).removed, 1);
    assert.deepEqual((await search()).results, []);
    await json(second, 'GET', undefined, 404);
  } finally {
    await service.close();
  }
});
