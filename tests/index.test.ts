import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { Gateway } from '../src/gateway.js';
import { buildIndex } from '../src/index/build.js';
import { IndexStore } from '../src/index/store.js';
import { markdownTitle, parseSections } from '../src/kb/section.js';
import type { GatewayConfig, KbClient, KbDoc, KbFileRef } from '../src/types.js';

const CONFIG: GatewayConfig = {
  topK: 5,
  candidateLimit: 20,
  maxPerDoc: 2,
  docWeight: 0.45,
  lexWeight: 0.55,
  headingBonus: 0.15,
  bodyBonus: 0.03,
  existenceCoverage: 0.8,
  minLexical: 0,
};

const DOC_A = `# A 文档

## 技能施法主链路

UI 按键进入施法流程，逻辑校验通过后执行 Cast。

## 特效 GM 指令

GM 指令下发特效。

### 子段

子段正文。
`;

const DOC_B = `# B 文档

## 对象池回收

对象池回收时禁止直接销毁正在被引用的对象。
`;

test('markdownTitle：文档列表优先使用 H1，不把首个二级章节当文档名', () => {
  assert.equal(markdownTitle('# 文档主题\n\n## 具体触发条件和结论\n正文'), '文档主题');
  assert.equal(markdownTitle('```md\n# 代码示例\n```\n\n## 章节\n正文'), undefined);
});

interface FakeOptions {
  files: KbFileRef[];
  contents: Map<string, string>;
}

function fakeClient(options: FakeOptions): KbClient & {
  findCalls: Array<{ readContent: boolean }>;
  readCalls: string[];
} {
  const state = {
    files: options.files,
    contents: options.contents,
    findCalls: [] as Array<{ readContent: boolean }>,
    readCalls: [] as string[],
  };
  return {
    get findCalls() { return state.findCalls; },
    get readCalls() { return state.readCalls; },
    async find(query, findOptions): Promise<KbDoc[]> {
      state.findCalls.push({ readContent: findOptions.readContent });
      void query;
      const docs: KbDoc[] = state.files.map((file, index) => {
        const content = state.contents.get(file.uri) ?? '';
        return findOptions.readContent
          ? { uri: file.uri, score: 0.9 - index * 0.1, content }
          : { uri: file.uri, score: 0.9 - index * 0.1 };
      });
      return docs.slice(0, findOptions.limit);
    },
    async listFiles() {
      return state.files.map((file) => ({ ...file }));
    },
    async readContent(uri: string) {
      state.readCalls.push(uri);
      const content = state.contents.get(uri);
      if (content === undefined) throw new Error(`missing ${uri}`);
      return content;
    },
  };
}

function tempDb(): { dir: string; file: string } {
  const dir = makeTempDir('synaptex-index-test-');
  return { dir, file: path.join(dir, 'index.db') };
}

test('buildIndex：全量建索引并写入 sections', async () => {
  const { dir, file } = tempDb();
  const client = fakeClient({
    files: [
      { uri: 'viking://kb/A.md', modTime: '2026-12-04T00:00:00Z', size: DOC_A.length },
      { uri: 'viking://kb/B.md', modTime: '2026-12-04T00:00:00Z', size: DOC_B.length },
    ],
    contents: new Map([
      ['viking://kb/A.md', DOC_A],
      ['viking://kb/B.md', DOC_B],
    ]),
  });
  const store = new IndexStore(file);
  try {
    const result = await buildIndex(client, store, { concurrency: 2 });
    assert.equal(result.total, 2);
    assert.equal(result.indexed, 2);
    assert.equal(result.failed.length, 0);
    assert.equal(result.documents, 2);
    assert.equal(result.sections, 4);
    // 旧单 KB 行为：默认归属 default source / 空 project。
    assert.equal(result.sourceId, 'default');
    const docA = store.getDocument('viking://kb/A.md');
    assert.equal(docA?.sourceId, 'default');
    assert.equal(docA?.project, '');
    assert.deepEqual(store.countsBySource(), [{ sourceId: 'default', documents: 2, sections: 4 }]);
    const sections = store.getSections('viking://kb/A.md');
    assert.ok(sections);
    assert.deepEqual(sections.map((s) => s.heading), ['技能施法主链路', '特效 GM 指令', '子段']);
    assert.deepEqual(
      sections.map((s) => s.heading),
      parseSections('viking://kb/A.md', DOC_A).map((s) => s.heading),
    );
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

test('buildIndex：增量跳过未变文档，更新变更文档，删除消失文档', async () => {
  const { dir, file } = tempDb();
  const files: KbFileRef[] = [
    { uri: 'viking://kb/A.md', modTime: '2026-12-04T00:00:00Z', size: DOC_A.length },
    { uri: 'viking://kb/B.md', modTime: '2026-12-04T00:00:00Z', size: DOC_B.length },
  ];
  const contents = new Map([
    ['viking://kb/A.md', DOC_A],
    ['viking://kb/B.md', DOC_B],
  ]);
  const client = fakeClient({ files, contents });
  const store = new IndexStore(file);
  try {
    const first = await buildIndex(client, store);
    assert.equal(first.indexed, 2);
    const readsAfterFirst = client.readCalls.length;

    const second = await buildIndex(fakeClient({ files, contents }), store);
    assert.equal(second.indexed, 0);
    assert.equal(second.skipped, 2);
    assert.equal(second.removed, 0);
    void readsAfterFirst;

    const changedA = `${DOC_A}\n## 新章节\n\n新增内容。\n`;
    const updatedFiles: KbFileRef[] = [
      { uri: 'viking://kb/A.md', modTime: '2026-12-04T01:00:00Z', size: changedA.length },
    ];
    const updatedContents = new Map([['viking://kb/A.md', changedA]]);
    const third = await buildIndex(fakeClient({ files: updatedFiles, contents: updatedContents }), store);
    assert.equal(third.indexed, 1);
    assert.equal(third.removed, 1);
    assert.equal(store.getDocument('viking://kb/B.md'), null);
    assert.ok(store.getSections('viking://kb/A.md')?.some((s) => s.heading === '新章节'));
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

test('Gateway 使用索引 sections 时不要求 find 返回 content', async () => {
  const { dir, file } = tempDb();
  const client = fakeClient({
    files: [
      { uri: 'viking://kb/A.md', modTime: '2026-12-04T00:00:00Z', size: DOC_A.length },
      { uri: 'viking://kb/B.md', modTime: '2026-12-04T00:00:00Z', size: DOC_B.length },
    ],
    contents: new Map([
      ['viking://kb/A.md', DOC_A],
      ['viking://kb/B.md', DOC_B],
    ]),
  });
  const store = new IndexStore(file);
  try {
    await buildIndex(client, store);
    const gateway = new Gateway({ client, config: CONFIG, sections: store });
    const response = await gateway.search('技能施法主链路', 2);
    assert.equal(response.degraded, false);
    assert.equal(response.results.length, 2);
    assert.equal(response.results[0]?.uri, 'viking://kb/A.md');
    assert.equal(response.results[0]?.heading, '技能施法主链路');
    assert.equal(client.findCalls.at(-1)?.readContent, false);
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});
