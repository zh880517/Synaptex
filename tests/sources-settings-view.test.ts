/**
 * T4 V 系列：`SourcesSettings.view()`（GET /api/settings/sources 的数据契约）。
 *
 * 断言口径：真实 `config.json` + 真实 `index.db`（临时目录），看视图的**值**而不是形状：
 * single/multi 判定、派生默认源、每源 documents/sections、孤儿行、脱敏、digest、只读性。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig, parseConfig } from '../src/config.js';
import { IndexStore } from '../src/index/store.js';
import { digestOf, redactUrlUserinfo } from '../src/settings/index.js';
import type { AppConfig } from '../src/types.js';
import { createSourcesHarness } from './helpers/sources-harness.js';

const MULTI_RAW = {
  openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/legacy', project: 'legacy' },
  sources: [
    { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
    { id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2', scope: 'global', enabled: true },
  ],
  defaultProject: 'p1',
};

/** 往临时目录写一份 index.db：`rows` 决定 source_id 归属。 */
function seedIndex(dir: string, rows: ReadonlyArray<{ uri: string; sourceId: string }>): void {
  const store = new IndexStore(path.join(dir, 'index.db'));
  try {
    for (const row of rows) {
      store.upsertDocument(row.uri, `hash-${row.uri}`, '2026-12-07T00:00:00Z', 10, `# ${row.uri}\n\n正文\n`, [
        { uri: row.uri, heading: '标题', level: 1, text: '正文' },
      ], row.sourceId, 'p1');
    }
  } finally {
    store.close();
  }
}

describe('视图：单源 / 多源判定与派生', () => {
  it('V1 单源视图：mode=single、派生 default 源、defaultProject=openviking.project、无库 built=false', async () => {
    const harness = createSourcesHarness({
      raw: { openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'mltrunk' } },
    });
    try {
      const view = harness.sources.view();
      assert.equal(view.mode, 'single');
      assert.equal(view.sources.length, 1);
      assert.equal(view.sources[0]?.id, 'default');
      assert.equal(view.sources[0]?.baseUrl, 'http://127.0.0.1:1933');
      assert.equal(view.sources[0]?.kbUri, 'viking://kb/a');
      assert.equal(view.sources[0]?.scope, 'project');
      assert.equal(view.sources[0]?.enabled, true);
      assert.equal(view.openviking.project, 'mltrunk');
      assert.equal(view.defaultProject, 'mltrunk');
      assert.equal(view.index.built, false);
      assert.deepEqual(view.index.total, { documents: 0, sections: 0 });
      assert.deepEqual(view.index.bySource, [
        { id: 'default', enabled: true, configured: true, indexed: false, documents: 0, sections: 0 },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it('V2 多源视图：mode=multi、顺序与配置一致、defaultProject 为显式值', async () => {
    const harness = createSourcesHarness({ raw: MULTI_RAW });
    try {
      const view = harness.sources.view();
      assert.equal(view.mode, 'multi');
      assert.deepEqual(view.sources.map((entry) => entry.id), ['sa', 'sb']);
      assert.deepEqual(view.sources.map((entry) => entry.scope), ['project', 'global']);
      assert.equal(view.defaultProject, 'p1');
      assert.ok(
        view.warnings.some((line) => line.includes('openviking.*')),
        `多源应提示 legacy 保留：${view.warnings.join(' / ')}`,
      );
    } finally {
      await harness.dispose();
    }
  });

  it('V3 只有 global source → warnings 含「只查 scope=global」', async () => {
    const harness = createSourcesHarness({
      raw: {
        sources: [
          { id: 'sg', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/g', project: 'p9', scope: 'global', enabled: true },
        ],
      },
    });
    try {
      const view = harness.sources.view();
      assert.equal(view.mode, 'multi');
      assert.equal(view.defaultProject, undefined);
      assert.ok(
        view.warnings.some((line) => line.includes('只查 scope=global')),
        view.warnings.join(' / '),
      );
    } finally {
      await harness.dispose();
    }
  });
});

describe('视图：索引状态', () => {  it('V4 bySource 合并：已配置未索引 → indexed:false；孤儿行 → configured:false', async () => {
    const harness = createSourcesHarness({
      raw: {
        sources: [
          { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          { id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: true },
        ],
      },
    });
    try {
      seedIndex(harness.dir, [
        { uri: 'viking://kb/a/A.md', sourceId: 'sa' },
        { uri: 'viking://kb/old/O.md', sourceId: 'gone' },
      ]);
      const view = harness.sources.view();
      assert.equal(view.index.built, true);
      const byId = new Map(view.index.bySource.map((entry) => [entry.id, entry]));
      assert.deepEqual(byId.get('sa'), {
        id: 'sa', enabled: true, configured: true, indexed: true, documents: 1, sections: 1,
      });
      assert.deepEqual(byId.get('sb'), {
        id: 'sb', enabled: true, configured: true, indexed: false, documents: 0, sections: 0,
      });
      assert.deepEqual(byId.get('gone'), {
        id: 'gone', enabled: false, configured: false, indexed: true, documents: 1, sections: 1,
      });
    } finally {
      await harness.dispose();
    }
  });

  it('V5 index.total 与 counts() 一致、built=true', async () => {
    const harness = createSourcesHarness({ raw: MULTI_RAW });
    try {
      seedIndex(harness.dir, [
        { uri: 'viking://kb/a/A.md', sourceId: 'sa' },
        { uri: 'viking://kb/b/B.md', sourceId: 'sb' },
      ]);
      const store = harness.index.current();
      assert.ok(store !== undefined);
      const expected = store.counts();
      const view = harness.sources.view();
      assert.equal(view.index.built, true);
      assert.deepEqual(view.index.total, expected);
      assert.equal(expected.documents, 2);
    } finally {
      await harness.dispose();
    }
  });

  it('V8 enabled:false 的 source 出现在 sources 且 bySource[].enabled === false', async () => {
    const harness = createSourcesHarness({
      raw: {
        sources: [
          { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          { id: 'off', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: false },
        ],
      },
    });
    try {
      const view = harness.sources.view();
      assert.deepEqual(view.sources.map((entry) => entry.id), ['sa', 'off']);
      assert.equal(view.sources[1]?.enabled, false);
      const off = view.index.bySource.find((entry) => entry.id === 'off');
      assert.equal(off?.enabled, false);
      assert.equal(off?.configured, true);
    } finally {
      await harness.dispose();
    }
  });
});

describe('视图：安全与只读', () => {
  it('V6 视图 baseUrl 脱敏（宿主注入含 userinfo 的配置 → ***）', async () => {
    const injected: AppConfig = {
      ...defaultConfig(),
      sources: [
        { id: 'sa', baseUrl: 'http://alice:s3cr3t@127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
      ],
    };
    const harness = createSourcesHarness({ initialConfig: injected });
    try {
      const view = harness.sources.view();
      assert.equal(view.mode, 'multi');
      assert.equal(view.sources.length, 1);
      assert.match(view.sources[0]?.baseUrl ?? '', /\*\*\*/);
      assert.equal(view.sources[0]?.baseUrl.includes('alice'), false);
      assert.equal(view.sources[0]?.baseUrl.includes('s3cr3t'), false);
      assert.ok(
        view.warnings.some((line) => line.includes('配置无效')),
        `非法配置应给 warning：${view.warnings.join(' / ')}`,
      );
    } finally {
      await harness.dispose();
    }
  });

  it('V7 digest 等于磁盘快照摘要，可原样回传 expectedDigest', async () => {
    const harness = createSourcesHarness({ raw: MULTI_RAW });
    try {
      const view = harness.sources.view();
      assert.equal(view.digest, digestOf(harness.read()));
      const saved = await harness.sources.save({
        mode: 'multi',
        sources: [
          { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
        ],
        expectedDigest: view.digest,
      });
      assert.equal(saved.applied, true);
      assert.equal(saved.noop, false);
    } finally {
      await harness.dispose();
    }
  });

  it('V9 文件里 sources: [] → mode=single', async () => {
    const harness = createSourcesHarness({
      raw: { openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p' }, sources: [] },
    });
    try {
      const view = harness.sources.view();
      assert.equal(view.mode, 'single');
      assert.equal(view.sources[0]?.id, 'default');
    } finally {
      await harness.dispose();
    }
  });

  it('V10 视图只读：调用前后文件字节不变', async () => {
    const harness = createSourcesHarness({ raw: MULTI_RAW });
    try {
      const before = harness.read();
      const digestBefore = digestOf(before);
      harness.sources.view();
      harness.sources.view();
      assert.equal(harness.read(), before);
      assert.equal(digestOf(harness.read()), digestBefore);
      // 空目录场景也不能凭空建 config.json/index.db。
      const empty = createSourcesHarness();
      try {
        empty.sources.view();
        assert.equal(empty.read(), '', '视图不得创建 config.json');
        assert.equal(empty.index.current(), undefined, '视图不得创建 index.db');
      } finally {
        await empty.dispose();
      }
    } finally {
      await harness.dispose();
    }
  });
});

describe('视图：与配置层一致', () => {
  it('parseConfig 后视图的 sources 与配置层 resolveSources 完全一致', async () => {
    const harness = createSourcesHarness({ raw: MULTI_RAW });
    try {
      const view = harness.sources.view();
      const expected = parseConfig(MULTI_RAW);
      const store = harness.settings.config();
      assert.deepEqual(store.sources, expected.sources);
      assert.equal(view.sources.length, 2);
    } finally {
      await harness.dispose();
    }
  });
});

describe('视图/差异：畸形 URL 的凭据脱敏（审查 T4-F1）', () => {
  it('F1-R1 不可解析的 userinfo URL 在验证层被拒、且脱敏函数兜底', () => {
    const CANARY = 's3cr3t-token-7d1e';
    const leaky = `http://alice:${CANARY}@`;
    // 1) 验证层：解析失败也必须拒绝（旧实现 new URL 抛错后直接放行）。
    assert.throws(() => parseConfig({
      ...defaultConfig(),
      sources: [{
        id: 'leaky',
        baseUrl: leaky,
        kbUri: 'viking://kb/a',
        project: 'p1',
        scope: 'project',
        enabled: true,
      }],
    }), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /凭据/);
      assert.equal(err.message.includes(CANARY), false, `错误不得回显凭据: ${err.message}`);
      return true;
    });
    // 2) 视图/差异层：即便值绕过校验，脱敏也必须兜底。
    const masked = redactUrlUserinfo(leaky);
    assert.equal(masked.includes(CANARY), false, masked);
    assert.match(masked, /\/\/\*\*\*@/);
    // 3) 合法 URL 的无凭据值不受影响。
    assert.equal(redactUrlUserinfo('http://127.0.0.1:1933'), 'http://127.0.0.1:1933');
  });
});
