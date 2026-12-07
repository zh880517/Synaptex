/**
 * T4 R 系列：按 source 重建索引（`rebuildIndexForSources` + `SourcesSettings.rebuild`）。
 *
 * 断言口径：真实临时 `index.db`（`<repo>/.tmp/tests/...`），断言**真实写入**（重开库读计数）、
 * prune 的真实删除效果、失败语义（不 prune、不整体回滚）；服务层用例走真实 mock HTTP。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { rebuildIndexForSources } from '../src/index/build.js';
import { IndexStore } from '../src/index/store.js';
import { SourcesRebuildError } from '../src/settings/index.js';
import { SettingsError } from '../src/settings/index.js';
import type { KbClient, KbSourceConfig } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { startOpenVikingMock } from './helpers/openviking-mock.js';
import { createSourcesHarness } from './helpers/sources-harness.js';

interface FakeDoc {
  uri: string;
  content: string;
}

const DOC_A: FakeDoc = { uri: 'viking://kb/a/A.md', content: '# A\n\n正文 A\n\n## A-1\n\n子节\n\n## A-2\n\n子节二\n' };
const DOC_B: FakeDoc = { uri: 'viking://kb/b/B.md', content: '# B\n\n正文 B\n' };

function fakeClient(
  docs: readonly FakeDoc[],
  options: { failList?: Error; failRead?: (uri: string) => Error | undefined } = {},
): KbClient {
  return {
    async find() {
      return [];
    },
    async listFiles() {
      if (options.failList !== undefined) throw options.failList;
      return docs.map((doc) => ({
        uri: doc.uri,
        modTime: '2026-12-07T00:00:00Z',
        size: Buffer.byteLength(doc.content, 'utf8'),
      }));
    },
    async readContent(uri: string) {
      const failure = options.failRead?.(uri);
      if (failure !== undefined) throw failure;
      const doc = docs.find((entry) => entry.uri === uri);
      if (doc === undefined) throw new Error(`missing ${uri}`);
      return doc.content;
    },
  };
}

function source(overrides: Partial<KbSourceConfig> = {}): KbSourceConfig {
  return {
    id: 'sa',
    baseUrl: 'http://127.0.0.1:1933',
    kbUri: 'viking://kb/a',
    project: 'p1',
    scope: 'project',
    enabled: true,
    ...overrides,
  };
}

interface StoreFixture {
  dir: string;
  file: string;
  store: IndexStore;
  reopen(): { documents: number; sections: number };
  cleanup(): void;
}

function storeFixture(): StoreFixture {
  const dir = makeTempDir('t4-rebuild-');
  const file = path.join(dir, 'index.db');
  const store = new IndexStore(file);
  return {
    dir,
    file,
    store,
    reopen() {
      store.close();
      const reopened = new IndexStore(file);
      try {
        return reopened.counts();
      } finally {
        reopened.close();
      }
    },
    cleanup() {
      try {
        store.close();
      } catch {
        // 已关闭
      }
      cleanupTempDir(dir);
    },
  };
}

describe('rebuildIndexForSources：真实写入与增量', () => {
  it('R1 单源 → 真实写入 index.db（重开库读到 documents/sections）', async () => {
    const fixture = storeFixture();
    try {
      const result = await rebuildIndexForSources({
        sources: [source()],
        store: fixture.store,
        clientFor: () => fakeClient([DOC_A]),
      });
      assert.equal(result.ok, true);
      assert.equal(result.multi, false);
      assert.deepEqual(result.totals, { total: 1, indexed: 1, skipped: 0, removed: 0, failed: 0 });
      assert.equal(result.sources[0]?.documents, 1);
      assert.equal(result.sources[0]?.sections, 2, '# A + ## A-1 两个章节');
      assert.equal(result.prune, 'done');
      assert.deepEqual(fixture.reopen(), { documents: 1, sections: 2 });
    } finally {
      fixture.cleanup();
    }
  });

  it('R2 第二遍增量 → skipped=total、indexed=0', async () => {
    const fixture = storeFixture();
    try {
      const options = { sources: [source()], store: fixture.store, clientFor: () => fakeClient([DOC_A]) };
      await rebuildIndexForSources(options);
      const second = await rebuildIndexForSources(options);
      assert.deepEqual(second.totals, { total: 1, indexed: 0, skipped: 1, removed: 0, failed: 0 });
      assert.equal(second.sources[0]?.skipped, 1);
    } finally {
      fixture.cleanup();
    }
  });

  it('R3 多源隔离 → countsBySource 两行且计数各自独立', async () => {
    const fixture = storeFixture();
    try {
      const result = await rebuildIndexForSources({
        sources: [source(), source({ id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2' })],
        store: fixture.store,
        clientFor: (entry) => (entry.id === 'sa' ? fakeClient([DOC_A]) : fakeClient([DOC_B])),
      });
      assert.equal(result.ok, true);
      assert.equal(result.multi, true);
      assert.deepEqual(result.sources.map((entry) => entry.id), ['sa', 'sb']);
      const rows = fixture.store.countsBySource();
      assert.deepEqual(
        rows.map((row) => [row.sourceId, row.documents, row.sections]),
        [['sa', 1, 2], ['sb', 1, 1]],
      );
    } finally {
      fixture.cleanup();
    }
  });
});

describe('rebuildIndexForSources：失败语义（不 prune）', () => {
  it('R4 单源顶层失败 → 缺省原样抛出（CLI fatal 语义）', async () => {
    const fixture = storeFixture();
    try {
      await assert.rejects(
        () => rebuildIndexForSources({
          sources: [source()],
          store: fixture.store,
          clientFor: () => fakeClient([DOC_A], { failList: new Error('list boom') }),
        }),
        /list boom/,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it('R5 onSingleFailure:record → ok:false、errors 一条、prune=skipped-failures、未 prune', async () => {
    const fixture = storeFixture();
    try {
      // 先放一行「未配置 source」，若误 prune 会被删。
      fixture.store.upsertDocument('viking://kb/old/O.md', 'h', 't', 1, '# O\n', [
        { uri: 'viking://kb/old/O.md', heading: 'O', level: 1, text: 'x' },
      ], 'gone', 'p0');
      const result = await rebuildIndexForSources({
        sources: [source()],
        store: fixture.store,
        clientFor: () => fakeClient([DOC_A], { failList: new Error('list boom') }),
        onSingleFailure: 'record',
      });
      assert.equal(result.ok, false);
      assert.equal(result.errors.length, 1);
      assert.match(result.errors[0] ?? '', /list boom/);
      assert.equal(result.sources[0]?.error, 'list boom');
      assert.deepEqual(result.totals, { total: 0, indexed: 0, skipped: 0, removed: 0, failed: 0 });
      assert.equal(result.prune, 'skipped-failures');
      assert.equal(result.prunedDocuments, 0);
      assert.equal(fixture.store.countsBySource().some((row) => row.sourceId === 'gone'), true, '失败不得 prune');
    } finally {
      fixture.cleanup();
    }
  });

  it('R6 多源一源失败 → 另一源照常完成、prune=skipped-failures、旧行仍在', async () => {
    const fixture = storeFixture();
    try {
      fixture.store.upsertDocument('viking://kb/old/O.md', 'h', 't', 1, '# O\n', [
        { uri: 'viking://kb/old/O.md', heading: 'O', level: 1, text: 'x' },
      ], 'gone', 'p0');
      const result = await rebuildIndexForSources({
        sources: [source(), source({ id: 'sb', kbUri: 'viking://kb/b', project: 'p2' })],
        store: fixture.store,
        clientFor: (entry) => (entry.id === 'sa'
          ? fakeClient([DOC_A], { failList: new Error('sa down') })
          : fakeClient([DOC_B])),
      });
      assert.equal(result.ok, false);
      assert.equal(result.sources[0]?.error, 'sa down');
      assert.equal(result.sources[1]?.indexed, 1);
      assert.equal(result.prune, 'skipped-failures');
      assert.equal(fixture.store.countsBySource().some((row) => row.sourceId === 'sb'), true, '成功的源必须已写入');
      assert.equal(fixture.store.countsBySource().some((row) => row.sourceId === 'gone'), true, '不得 prune');
    } finally {
      fixture.cleanup();
    }
  });

  it('R7 单篇失败（readContent 抛）→ totals.failed>0、不 prune', async () => {
    const fixture = storeFixture();
    try {
      fixture.store.upsertDocument('viking://kb/old/O.md', 'h', 't', 1, '# O\n', [
        { uri: 'viking://kb/old/O.md', heading: 'O', level: 1, text: 'x' },
      ], 'gone', 'p0');
      const result = await rebuildIndexForSources({
        sources: [source()],
        store: fixture.store,
        clientFor: () => fakeClient([DOC_A], { failRead: () => new Error('read boom') }),
      });
      assert.equal(result.ok, false);
      assert.equal(result.totals.failed, 1);
      assert.equal(result.sources[0]?.failed.length, 1);
      assert.match(result.sources[0]?.failed[0]?.error ?? '', /read boom/);
      assert.equal(result.prune, 'skipped-failures');
      assert.equal(fixture.store.countsBySource().some((row) => row.sourceId === 'gone'), true);
    } finally {
      fixture.cleanup();
    }
  });
});

describe('rebuildIndexForSources：prune 语义', () => {
  it('R8 全成功 → prune=done、未配置 source 的行被删除', async () => {
    const fixture = storeFixture();
    try {
      fixture.store.upsertDocument('viking://kb/old/O.md', 'h', 't', 1, '# O\n', [
        { uri: 'viking://kb/old/O.md', heading: 'O', level: 1, text: 'x' },
      ], 'gone', 'p0');
      const result = await rebuildIndexForSources({
        sources: [source()],
        store: fixture.store,
        clientFor: () => fakeClient([DOC_A]),
      });
      assert.equal(result.ok, true);
      assert.equal(result.prune, 'done');
      assert.equal(result.prunedDocuments, 1);
      assert.equal(fixture.store.countsBySource().some((row) => row.sourceId === 'gone'), false);
    } finally {
      fixture.cleanup();
    }
  });

  it('R9 prune:false → skipped-requested、行不变', async () => {
    const fixture = storeFixture();
    try {
      fixture.store.upsertDocument('viking://kb/old/O.md', 'h', 't', 1, '# O\n', [
        { uri: 'viking://kb/old/O.md', heading: 'O', level: 1, text: 'x' },
      ], 'gone', 'p0');
      const result = await rebuildIndexForSources({
        sources: [source()],
        store: fixture.store,
        clientFor: () => fakeClient([DOC_A]),
        prune: false,
      });
      assert.equal(result.prune, 'skipped-requested');
      assert.equal(result.prunedDocuments, 0);
      assert.equal(fixture.store.countsBySource().some((row) => row.sourceId === 'gone'), true);
    } finally {
      fixture.cleanup();
    }
  });

  it('only:[id] 只构建该 source、其余 source 不被触碰', async () => {
    const fixture = storeFixture();
    try {
      const result = await rebuildIndexForSources({
        sources: [source(), source({ id: 'sb', kbUri: 'viking://kb/b', project: 'p2' })],
        store: fixture.store,
        clientFor: (entry) => (entry.id === 'sa' ? fakeClient([DOC_A]) : fakeClient([DOC_B])),
        only: ['sb'],
        prune: false,
      });
      assert.deepEqual(result.sources.map((entry) => entry.id), ['sb']);
      assert.equal(result.enabledCount, 1);
      const rows = fixture.store.countsBySource();
      assert.deepEqual(rows.map((row) => row.sourceId), ['sb']);
    } finally {
      fixture.cleanup();
    }
  });
});

describe('SourcesSettings.rebuild：服务层（真实 mock HTTP + 真实 index.db）', () => {
  it('R10 只重建该 source → 只该 source 更新、prune=skipped-requested', async () => {
    const mock = await startOpenVikingMock({
      docs: [
        { uri: 'viking://kb/a/A.md', content: '# A\n\n正文 A\n' },
        { uri: 'viking://kb/b/B.md', content: '# B\n\n正文 B\n' },
      ],
    });
    const harness = createSourcesHarness({
      raw: {
        sources: [
          { id: 'sa', baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          { id: 'sb', baseUrl: mock.url, kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: true },
        ],
        defaultProject: 'p1',
      },
    });
    try {
      const result = await harness.sources.rebuild({ sourceId: 'sa' });
      assert.equal(result.ok, true);
      assert.equal(result.prune, 'skipped-requested');
      assert.deepEqual(result.sources.map((entry) => entry.id), ['sa']);
      const store = harness.index.current();
      assert.ok(store !== undefined, '重建必须真实建库');
      assert.deepEqual(store.countsBySource().map((row) => row.sourceId), ['sa']);
      assert.equal(result.created, true);
    } finally {
      await harness.dispose();
      await mock.close();
    }
  });

  it('R11 未知/未启用 sourceId → SettingsError EINVALID', async () => {
    const harness = createSourcesHarness({
      raw: {
        sources: [
          { id: 'sa', baseUrl: 'http://127.0.0.1:1', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          { id: 'off', baseUrl: 'http://127.0.0.1:1', kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: false },
        ],
      },
    });
    try {
      for (const sourceId of ['nope', 'off']) {
        let caught: unknown;
        try {
          await harness.sources.rebuild({ sourceId });
        } catch (err) {
          caught = err;
        }
        assert.ok(caught instanceof SettingsError, `${sourceId} 应被拒绝：${String(caught)}`);
        assert.equal((caught as SettingsError).code, 'EINVALID');
        assert.ok((caught as SettingsError).fields.some((field) => field.path === 'sourceId'));
      }
    } finally {
      await harness.dispose();
    }
  });

  it('R12 没有 enabled source → SettingsError EINVALID（可读中文）', async () => {
    const harness = createSourcesHarness({
      raw: {
        sources: [
          { id: 'off', baseUrl: 'http://127.0.0.1:1', kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: false },
        ],
      },
    });
    try {
      let caught: unknown;
      try {
        await harness.sources.rebuild();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof SettingsError);
      assert.equal((caught as SettingsError).code, 'EINVALID');
      assert.match((caught as SettingsError).message, /没有启用/);
      assert.equal(existsSync(path.join(harness.dir, 'index.db')), false, '拒绝时不得建库');
    } finally {
      await harness.dispose();
    }
  });

  it('R13 并发两次 rebuild → 第二个 EBUSY', async () => {
    const mock = await startOpenVikingMock({ docs: [{ uri: 'viking://kb/a/A.md', content: '# A\n\n正文\n' }] });
    const harness = createSourcesHarness({
      raw: {
        sources: [
          { id: 'sa', baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
        ],
      },
    });
    try {
      const first = harness.sources.rebuild();
      let caught: unknown;
      try {
        await harness.sources.rebuild();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof SourcesRebuildError, `应抛 SourcesRebuildError：${String(caught)}`);
      assert.equal((caught as SourcesRebuildError).code, 'EBUSY');
      await first;
      // 第一次结束后可再次重建（互斥是 try/finally 释放的）。
      const second = await harness.sources.rebuild();
      assert.equal(second.ok, true);
    } finally {
      await harness.dispose();
      await mock.close();
    }
  });

  it('R14 启动无库 → rebuild 后 created:true、index.db 出现、view.index.built=true', async () => {
    const mock = await startOpenVikingMock({ docs: [{ uri: 'viking://kb/a/A.md', content: '# A\n\n正文\n' }] });
    const harness = createSourcesHarness({
      raw: {
        sources: [
          { id: 'sa', baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
        ],
      },
    });
    try {
      assert.equal(harness.sources.view().index.built, false);
      const result = await harness.sources.rebuild();
      assert.equal(result.created, true);
      assert.equal(existsSync(path.join(harness.dir, 'index.db')), true);
      assert.equal(harness.sources.view().index.built, true);
      assert.equal(harness.sources.view().index.total.documents, 1);
    } finally {
      await harness.dispose();
      await mock.close();
    }
  });

  it('R15 sectionsVisible 如实反映当前句柄（启动无库 false / 已绑定 true）', async () => {
    const mock = await startOpenVikingMock({ docs: [{ uri: 'viking://kb/a/A.md', content: '# A\n\n正文\n' }] });
    const raw = {
      sources: [
        { id: 'sa', baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
      ],
    };
    const unbound = createSourcesHarness({ raw, sectionsActive: () => false });
    const bound = createSourcesHarness({ raw, sectionsActive: () => true });
    try {
      assert.equal((await unbound.sources.rebuild()).sectionsVisible, false);
      assert.equal((await bound.sources.rebuild()).sectionsVisible, true);
    } finally {
      await unbound.dispose();
      await bound.dispose();
      await mock.close();
    }
  });

  it('R16 onProgress 事件与 onSourceDone 次数', async () => {
    const mock = await startOpenVikingMock({
      docs: [
        { uri: 'viking://kb/a/A.md', content: '# A\n\n正文\n' },
        { uri: 'viking://kb/a/A2.md', content: '# A2\n\n正文\n' },
      ],
    });
    const harness = createSourcesHarness({
      raw: {
        sources: [
          { id: 'sa', baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
        ],
      },
    });
    try {
      const events: Array<{ sourceId: string; done: number; total: number; skipped: boolean }> = [];
      const result = await harness.sources.rebuild({
        onProgress: (progress) => {
          events.push({
            sourceId: progress.sourceId,
            done: progress.done,
            total: progress.total,
            skipped: progress.skipped,
          });
        },
      });
      assert.equal(result.enabledCount, 1);
      assert.equal(result.sources.length, 1, 'onSourceDone 每个 source 一次');
      assert.equal(events.length, 2, '两篇文档两次进度事件');
      assert.deepEqual(events.map((event) => event.done).sort(), [1, 2]);
      assert.equal(events.every((event) => event.total === 2), true);
      assert.equal(events.every((event) => event.sourceId === 'sa'), true);
      assert.equal(events.every((event) => event.skipped === false), true);
    } finally {
      await harness.dispose();
      await mock.close();
    }
  });

  it('R17 重建后 view.index.bySource 与库内计数一致', async () => {
    const mock = await startOpenVikingMock({
      docs: [
        { uri: 'viking://kb/a/A.md', content: '# A\n\n正文\n\n## A-1\n\n子节\n' },
        { uri: 'viking://kb/b/B.md', content: '# B\n\n正文\n' },
      ],
    });
    const harness = createSourcesHarness({
      raw: {
        sources: [
          { id: 'sa', baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          { id: 'sb', baseUrl: mock.url, kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: true },
        ],
        defaultProject: 'p1',
      },
    });
    try {
      const result = await harness.sources.rebuild();
      assert.equal(result.ok, true);
      const store = harness.index.current();
      assert.ok(store !== undefined);
      const expected = store.countsBySource();
      const view = harness.sources.view();
      for (const row of expected) {
        const entry = view.index.bySource.find((item) => item.id === row.sourceId);
        assert.deepEqual(entry, {
          id: row.sourceId,
          enabled: true,
          configured: true,
          indexed: true,
          documents: row.documents,
          sections: row.sections,
        });
      }
      assert.deepEqual(view.index.total, store.counts());
    } finally {
      await harness.dispose();
      await mock.close();
    }
  });

  it('重建失败（服务不可达）→ ok:false + prune=skipped-failures，不抛基础设施错误', async () => {
    const mock = await startOpenVikingMock({ docs: [] });
    const url = mock.url;
    await mock.close();
    const harness = createSourcesHarness({
      raw: {
        sources: [
          { id: 'sa', baseUrl: url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
        ],
      },
    });
    try {
      const result = await harness.sources.rebuild();
      assert.equal(result.ok, false);
      assert.equal(result.prune, 'skipped-failures');
      assert.equal(result.errors.length, 1);
      assert.match(result.errors[0] ?? '', /sa:/);
    } finally {
      await harness.dispose();
    }
  });
});
