/**
 * T4「OpenViking 源配置」独立测试复核（测试角色，一次性；**不复用**开发用例的断言口径）。
 *
 * 覆盖：
 * - 审查 finding 的真实复现：F1（畸形 userinfo URL 四条路径）、F2（prune 失败真实原因）、F3（未知字段）；
 * - 验收 3-9 的独立复现：单源兼容/多源落盘与视图一致/非法与重复逐条拒绝/测试连接/热应用与重建/CLI 三态；
 * - 审查 F7/F8 的低成本覆盖缺口补测（探针脱敏真实路径、enabled 非布尔、defaultProject 非字符串、
 *   timeoutMs 越界、服务层空 id、读取路径宽松）。
 *
 * 纪律：临时目录只用 `tests/helpers/tmp.ts`（落 `<repo>/.tmp/tests`）；不写用户目录、不改 src。
 * CLI 用例用**真实 spawn**（mock OpenViking 在本进程监听 `127.0.0.1:0`，spawnSync 会阻塞事件循环）。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { defaultConfig, loadConfig, parseConfig, resolveSources } from '../src/config.js';
import { rebuildIndexForSources } from '../src/index/build.js';
import { IndexStore } from '../src/index/store.js';
import { probeOpenVikingSource } from '../src/kb/openviking.js';
import { redactUrlUserinfo } from '../src/settings/diff.js';
import { SettingsError, SourcesRebuildError } from '../src/settings/index.js';
import { startService } from '../src/service/index.js';
import { createIndexHandle } from '../src/service/index-store.js';
import type { GatewayScope } from '../src/service/index.js';
import type { AppConfig, KbClient, KbSourceConfig, SearchResponse } from '../src/types.js';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { startOpenVikingMock } from './helpers/openviking-mock.js';
import { createSourcesHarness } from './helpers/sources-harness.js';

const CLI_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'cli.js');
const CANARY = 's3cr3t-canary-9f1c';
const LEGACY = { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/legacy', project: 'legacy' };

const DOC_A = '# A 标题\n\n正文 A\n\n## A-1\n\n子节 A1\n\n## A-2\n\n子节 A2\n'; // 3 sections including preface
const DOC_B = '# B 标题\n\n正文 B\n'; // 无 ## 标题 → 退化为 1 个 section

interface FakeDoc {
  uri: string;
  content: string;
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

interface FakeClientOptions {
  failList?: Error;
}

function fakeClient(docs: readonly FakeDoc[], options: FakeClientOptions = {}): KbClient {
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
      const doc = docs.find((entry) => entry.uri === uri);
      if (doc === undefined) throw new Error(`missing ${uri}`);
      return doc.content;
    },
  };
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

function assertNoCanary(text: string, label: string): void {
  assert.equal(text.includes(CANARY), false, `${label} 不得回显凭据：${text}`);
}

/** 门面的顶层 message 是固定的汇总文案；字段级细节在 `fields[].message`，断言必须看这里。 */
function fieldText(error: SettingsError): string {
  return `${error.message}\n${error.fields.map((field) => `${field.path}: ${field.message}`).join('\n')}`;
}

/** 断言被 SettingsError{EINVALID} 拒绝，且 fields 命中期望路径；返回错误供进一步断言。 */
async function expectInvalid(promise: Promise<unknown>, expectedPath: string): Promise<SettingsError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof SettingsError, `应抛 SettingsError，实际：${String(err)}`);
    assert.equal(err.code, 'EINVALID', err.message);
    assert.ok(
      err.fields.some((field) => field.path === expectedPath),
      `fields 应含 ${expectedPath}，实际：${JSON.stringify(err.fields)}`,
    );
    return err;
  }
  assert.fail(`应拒绝（期望字段 ${expectedPath}），实际却成功`);
}

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: readonly string[], home: string): Promise<CliRun> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: WORKSPACE_ROOT,
      env: { ...process.env, SYNAPTEX_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      resolve({ code: -1, stdout, stderr: `${stderr}${String(err)}` });
    });
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

/** 归一化：CRLF → LF、数据目录 → `<HOME>`、去掉结尾换行。 */
function normalize(text: string, home: string): string {
  return text.replace(/\r\n/g, '\n').split(home).join('<HOME>').replace(/\n$/, '');
}

// ---------------------------------------------------------------------------
// F1：畸形 userinfo URL —— 写入 / 加载 / 视图 / diff 四条路径
// ---------------------------------------------------------------------------

describe('T4-F1 畸形 userinfo URL：写入/加载/视图/diff 都不回显凭据', () => {
  const MALFORMED = `http://alice:${CANARY}@`;

  it('F1-W 写路径：不可解析的 userinfo baseUrl → EINVALID(sources[0].baseUrl)，磁盘不变、错误与日志无凭据', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const before = harness.read();
      const failure = await expectInvalid(
        harness.sources.save({
          mode: 'multi',
          sources: [{ ...source(), baseUrl: MALFORMED }],
          defaultProject: 'p1',
        }),
        'sources[0].baseUrl',
      );
      assertNoCanary(failure.message, '错误消息');
      assertNoCanary(JSON.stringify(failure.fields), 'fields');
      assertNoCanary(harness.logs.join('\n'), '日志');
      assertNoCanary(harness.errors.join('\n'), '错误日志');
      assert.match(fieldText(failure), /合法 URL|URL 凭据|\*\*\*@/);
      assert.equal(harness.read(), before, '拒绝时 config.json 必须字节不变');

      // 单源（旧兼容路径）的 openviking.baseUrl 走同一校验、同样不落盘。
      const singleFailure = await expectInvalid(
        harness.sources.save({ mode: 'single', openviking: { ...LEGACY, baseUrl: MALFORMED } }),
        'openviking.baseUrl',
      );
      assertNoCanary(fieldText(singleFailure), '单源字段错误');
      assert.equal(harness.read(), before, '单源拒绝时磁盘同样不变');
    } finally {
      await harness.dispose();
    }
  });

  it('F1-L 加载路径：loadConfig 对两种 userinfo 形态都 fail fast（path 字段级、消息无凭据）', () => {
    const dir = makeTempDir('t4-ind-f1-load-');
    try {
      const cases = [
        { label: '不可解析（无 host）', baseUrl: MALFORMED },
        { label: '可解析（有 host）', baseUrl: `http://alice:${CANARY}@127.0.0.1:1933` },
      ];
      for (const [index, item] of cases.entries()) {
        const file = path.join(dir, `config-${index}.json`);
        writeFileSync(file, JSON.stringify({
          openviking: LEGACY,
          sources: [{
            id: 'leaky',
            baseUrl: item.baseUrl,
            kbUri: 'viking://kb/a',
            project: 'p1',
            scope: 'project',
            enabled: true,
          }],
        }), 'utf8');
        assert.throws(() => loadConfig(file), (err: unknown) => {
          assert.ok(err instanceof Error, item.label);
          assert.equal((err as { path?: string }).path, 'sources[0].baseUrl', item.label);
          assertNoCanary(err.message, `${item.label} 错误消息`);
          assert.match(err.message, /\*\*\*@/, item.label);
          return true;
        }, item.label);
      }
      // 旧单源 openviking.baseUrl 走同一 fail fast。
      const legacyFile = path.join(dir, 'config-legacy.json');
      writeFileSync(legacyFile, JSON.stringify({ openviking: { ...LEGACY, baseUrl: MALFORMED } }), 'utf8');
      assert.throws(() => loadConfig(legacyFile), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as { path?: string }).path, 'openviking.baseUrl');
        assertNoCanary(err.message, '旧单源错误消息');
        assert.match(err.message, /\*\*\*@/);
        return true;
      });
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('F1-V 视图：宿主注入的畸形 URL → view.sources[0].baseUrl 已脱敏，整个 view 无凭据', async () => {
    const injected: AppConfig = {
      ...defaultConfig(),
      sources: [{
        id: 'leaky',
        baseUrl: MALFORMED,
        kbUri: 'viking://kb/a',
        project: 'p1',
        scope: 'project',
        enabled: true,
      }],
    };
    const harness = createSourcesHarness({ initialConfig: injected });
    try {
      const view = harness.sources.view();
      assert.equal(view.mode, 'multi');
      assert.equal(view.sources[0]?.baseUrl, 'http://***@');
      assertNoCanary(JSON.stringify(view), '视图 JSON');
      assertNoCanary(view.warnings.join('\n'), '视图 warnings');
      assert.equal(view.warnings.length > 0, true, '非法配置必须在 warnings 里可见');
    } finally {
      await harness.dispose();
    }

    // 旧单源 `openviking.baseUrl` 同一函数脱敏（view.openviking 与派生源两个出口）。
    const legacyInjected: AppConfig = {
      ...defaultConfig(),
      openviking: { baseUrl: MALFORMED, kbUri: 'viking://kb/a', project: 'p1' },
      sources: [],
    };
    const legacyHarness = createSourcesHarness({ initialConfig: legacyInjected });
    try {
      const view = legacyHarness.sources.view();
      assert.equal(view.mode, 'single');
      assert.equal(view.openviking.baseUrl, 'http://***@');
      assert.equal(view.sources[0]?.baseUrl, 'http://***@');
      assertNoCanary(JSON.stringify(view), '旧单源视图 JSON');
    } finally {
      await legacyHarness.dispose();
    }
  });

  it('F1-D diff：磁盘旧值含畸形 userinfo 时，PUT 响应的 diff/view 只给脱敏值', async () => {
    const initialConfig: AppConfig = { ...defaultConfig(), openviking: { ...LEGACY } };
    const harness = createSourcesHarness({
      raw: {
        openviking: LEGACY,
        sources: [{
          id: 'leaky',
          baseUrl: MALFORMED,
          kbUri: 'viking://kb/old',
          project: 'p-old',
          scope: 'project',
          enabled: true,
        }],
      },
      initialConfig,
    });
    try {
      const result = await harness.sources.save({
        mode: 'multi',
        sources: [source()],
        defaultProject: 'p1',
      });
      const entry = result.diff.changed.find((item) => item.path === 'sources[0].baseUrl');
      assert.ok(entry !== undefined, `diff 应包含 sources[0].baseUrl：${JSON.stringify(result.diff)}`);
      assertNoCanary(JSON.stringify(result.diff), 'diff');
      assertNoCanary(JSON.stringify(result.view), 'view');
      assertNoCanary(JSON.stringify(result.changed), 'changed');
      assert.match(JSON.stringify(entry), /\*\*\*@/);
      // 脱敏后的旧值仍可用于诊断 host（不是整段丢弃）。
      assert.doesNotMatch(JSON.stringify(entry), /alice/);
    } finally {
      await harness.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// F2：prune 失败 → CLI/服务层必须给真实原因，不误报 source 失败
// ---------------------------------------------------------------------------

describe('T4-F2 prune 失败：真实原因不被吞、不误报 source 失败', () => {
  it('F2-U rebuildIndexForSources：prune 抛错 → pruneError 保留原因、ok:false、孤儿行未被删', async () => {
    const dir = makeTempDir('t4-ind-f2-unit-');
    const store = new IndexStore(path.join(dir, 'index.db'));
    try {
      store.upsertDocument('viking://kb/gone/G.md', 'h-gone', null, 6, '# gone', [], 'gone', 'p0');
      let pruneCalls = 0;
      store.deleteSourcesNotIn = () => {
        pruneCalls += 1;
        throw new Error('SQLITE_BUSY: database is locked (injected)');
      };
      const result = await rebuildIndexForSources({
        sources: [source()],
        store,
        clientFor: () => fakeClient([{ uri: 'viking://kb/a/A.md', content: DOC_A }]),
      });
      assert.equal(pruneCalls, 1, '成功构建后必须尝试 prune');
      assert.equal(result.ok, false);
      assert.equal(result.prune, 'skipped-failures');
      assert.match(result.pruneError ?? '', /SQLITE_BUSY/);
      assert.ok(
        result.errors.some((line) => line.includes('SQLITE_BUSY')),
        `errors 应保留真实原因：${JSON.stringify(result.errors)}`,
      );
      assert.equal(store.counts().documents, 2, 'prune 失败时孤儿行必须保留');
    } finally {
      store.close();
      cleanupTempDir(dir);
    }
  });

  it('F2-C CLI：真实 prune 失败 → stderr 给真实原因、不误报「有 source 索引失败」，exit 1 且未 prune', async () => {
    const mock = await startOpenVikingMock({ docs: [{ uri: 'viking://kb/a/A.md', content: DOC_A }] });
    const home = makeTempDir('t4-ind-f2-cli-');
    try {
      writeFileSync(
        path.join(home, 'config.json'),
        `${JSON.stringify({ openviking: { baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'mltrunk' } }, null, 2)}\n`,
        'utf8',
      );
      const first = await runCli(['index'], home);
      assert.equal(first.code, 0, first.stderr);

      // 制造「只有 prune 会失败」的真实场景：孤儿行 + BEFORE DELETE 触发器（构建阶段全部 skip、无删除）。
      const db = new DatabaseSync(path.join(home, 'index.db'));
      try {
        db.exec(`
          INSERT INTO documents(uri, content_hash, mod_time, size, content, fetched_at, source_id, project)
          VALUES('viking://kb/gone/G.md', 'h-gone', NULL, 6, '# gone', 0, 'gone', 'p0')
        `);
        db.exec(`
          CREATE TRIGGER t4_f2_block_delete BEFORE DELETE ON documents
          WHEN OLD.source_id = 'gone'
          BEGIN SELECT RAISE(ABORT, 'T4-F2 prune blocked'); END
        `);
      } finally {
        db.close();
      }

      const second = await runCli(['index'], home);
      const stdout = normalize(second.stdout, home);
      const stderr = normalize(second.stderr, home);
      assert.equal(second.code, 1, `prune 失败必须 exit 1（stderr=${stderr}）`);
      assert.deepEqual(stderr.split('\n'), [
        '清理未配置 source 失败: T4-F2 prune blocked',
        '清理未配置 source 失败，索引重建未完成',
      ], `CLI 必须给出 prune 的真实原因且不误报 source 失败：${stderr}`);
      assert.equal(stderr.includes('有 source 索引失败'), false, 'prune 失败不得报成 source 失败');
      assert.equal(stdout.includes('清理未配置 source: 删除'), false, 'prune 失败不得声称已清理');
      assert.match(stdout, /^\[1\/1\] skip viking:\/\/kb\/a\/A\.md$/m, '构建阶段应全部 skip');

      const after = new DatabaseSync(path.join(home, 'index.db'));
      try {
        const row = after.prepare("SELECT count(*) AS n FROM documents WHERE source_id = 'gone'").get() as { n: number };
        assert.equal(Number(row.n), 1, 'prune 失败时孤儿行必须仍在磁盘上');
      } finally {
        after.close();
      }
    } finally {
      cleanupTempDir(home);
      await mock.close();
    }
  });
});

// ---------------------------------------------------------------------------
// F3：sources[i] 未知字段 —— 写路径拒绝、读路径兼容
// ---------------------------------------------------------------------------

describe('T4-F3 未知字段：写路径拒绝且磁盘不变，读路径保持兼容', () => {
  it('F3-W sources[i] 未知字段（enabledd 拼写）→ EINVALID 字段级，磁盘字节不变', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const before = harness.read();
      const failure = await expectInvalid(
        harness.sources.save({
          mode: 'multi',
          sources: [{ ...source(), enabledd: true } as unknown as KbSourceConfig],
          defaultProject: 'p1',
        }),
        'sources[0].enabledd',
      );
      assert.match(fieldText(failure), /未知字段/);
      assert.equal(harness.read(), before);
    } finally {
      await harness.dispose();
    }
  });

  it('F3-T 顶层 / openviking / test 未知字段同样字段级拒绝（逐条给断言值）', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const before = harness.read();
      const top = await expectInvalid(
        harness.sources.save({ mode: 'multi', sources: [source()], bogus: 1 } as unknown as { mode: 'multi' }),
        'bogus',
      );
      assert.match(fieldText(top), /未知字段 bogus/);
      const nested = await expectInvalid(
        harness.sources.save({
          mode: 'multi',
          sources: [source()],
          openviking: { ...LEGACY, extra: 1 },
        } as unknown as { mode: 'multi' }),
        'openviking.extra',
      );
      assert.match(fieldText(nested), /未知字段/);
      const probe = await expectInvalid(
        harness.sources.test({
          source: { baseUrl: LEGACY.baseUrl, kbUri: LEGACY.kbUri },
          extra: 1,
        } as unknown as { source: { baseUrl: string; kbUri: string } }),
        'extra',
      );
      assert.match(fieldText(probe), /未知字段 extra/);
      assert.equal(harness.read(), before, '三次拒绝后磁盘仍字节不变');
    } finally {
      await harness.dispose();
    }
  });

  it('F3-R 读路径宽松（E3 兼容）：旧 config.json 的附加字段照常加载，归一化时丢弃', () => {
    const dir = makeTempDir('t4-ind-f3-read-');
    try {
      const file = path.join(dir, 'config.json');
      writeFileSync(file, JSON.stringify({
        openviking: LEGACY,
        customLegacySection: { keep: true },
        sources: [{
          id: 'sa',
          baseUrl: 'http://127.0.0.1:1933',
          kbUri: 'viking://kb/a',
          project: 'p1',
          scope: 'project',
          enabled: true,
          note: 'legacy-extra-field',
        }],
      }), 'utf8');
      const loaded = loadConfig(file);
      const rawEntry = loaded.sources?.[0] as unknown as Record<string, unknown>;
      assert.equal(rawEntry.note, 'legacy-extra-field', '原始数组元素保持原样（不因附加字段失败）');
      const resolved = resolveSources(loaded);
      assert.deepEqual(resolved, [{
        id: 'sa',
        baseUrl: 'http://127.0.0.1:1933',
        kbUri: 'viking://kb/a',
        project: 'p1',
        scope: 'project',
        enabled: true,
      }], '归一化只保留契约字段');
    } finally {
      cleanupTempDir(dir);
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 3/4：单源兼容落盘、多源落盘与视图/真实库一致
// ---------------------------------------------------------------------------

describe('验收 3/4：单源兼容与多源落盘/视图一致', () => {
  it('旧 config.json（只有 openviking.*）→ mode=single + 派生 default 源；单源 PUT 后磁盘无 sources/defaultProject', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const view = harness.sources.view();
      assert.equal(view.mode, 'single');
      assert.equal(view.defaultProject, 'legacy');
      assert.equal(view.index.built, false);
      assert.deepEqual(view.sources, [{
        id: 'default',
        baseUrl: LEGACY.baseUrl,
        kbUri: LEGACY.kbUri,
        project: LEGACY.project,
        scope: 'project',
        enabled: true,
      }]);

      const saved = await harness.sources.save({
        mode: 'single',
        openviking: { ...LEGACY, kbUri: 'viking://kb/next' },
      });
      assert.equal(saved.noop, false);
      assert.equal(saved.requiresIndexRebuild, true, 'kbUri 变化必须提示重建');
      const disk = readJson(harness.file);
      assert.equal('sources' in disk, false, '单源不得写 sources 键');
      assert.equal('defaultProject' in disk, false, '单源不得写 defaultProject 键');
      assert.deepEqual(disk.openviking, { ...LEGACY, kbUri: 'viking://kb/next' });
      // 落盘后仍能被唯一校验入口加载（不是「写得进、读不出」）。
      const loaded = loadConfig(harness.file);
      assert.equal(loaded.openviking.kbUri, 'viking://kb/next');
    } finally {
      await harness.dispose();
    }
  });

  it('多源 PUT 写 sources[]+defaultProject 并保留 openviking；视图 bySource 与重开的真实 index.db 一致', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const sb = source({ id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2' });
      const saved = await harness.sources.save({
        mode: 'multi',
        sources: [source(), sb],
        defaultProject: 'p2',
      });
      assert.equal(saved.noop, false);
      const disk = readJson(harness.file);
      assert.equal(Array.isArray(disk.sources), true);
      assert.equal((disk.sources as unknown[]).length, 2);
      assert.equal(disk.defaultProject, 'p2');
      assert.deepEqual(disk.openviking, LEGACY, 'multi 必须保留 openviking 原值');

      const store = harness.index.ensure();
      const rebuild = await rebuildIndexForSources({
        sources: [source(), sb],
        store,
        clientFor: (entry) => fakeClient([
          { uri: entry.id === 'sa' ? 'viking://kb/a/A.md' : 'viking://kb/b/B.md', content: entry.id === 'sa' ? DOC_A : DOC_B },
        ]),
      });
      assert.equal(rebuild.ok, true);
      assert.equal(rebuild.prune, 'done');

      const view = harness.sources.view();
      assert.equal(view.mode, 'multi');
      assert.equal(view.index.built, true);
      assert.equal(view.index.total.documents, 2);
      assert.equal(view.index.total.sections, 4);

      // 独立取证：关掉句柄，用新连接重开同一个 index.db 读计数。
      harness.index.close();
      const reopened = new IndexStore(harness.index.file);
      let rows: Array<[string, number, number]>;
      try {
        rows = reopened.countsBySource().map((row) => [row.sourceId, row.documents, row.sections]);
      } finally {
        reopened.close();
      }
      assert.deepEqual(
        view.index.bySource.map((entry) => [entry.id, entry.documents, entry.sections]),
        rows,
        '视图 bySource 必须与磁盘上的真实计数一致',
      );
      assert.deepEqual(rows, [['sa', 1, 3], ['sb', 1, 1]]);
    } finally {
      await harness.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 5：非法/重复逐条拒绝且磁盘零变化
// ---------------------------------------------------------------------------

describe('验收 5：非法/重复配置逐条拒绝且磁盘零变化', () => {
  it('9 类非法输入 → EINVALID + 精确字段路径 + config.json 字节不变', async () => {
    const cases: Array<{ label: string; body: Record<string, unknown>; field: string }> = [
      { label: 'id 为空', body: { mode: 'multi', sources: [{ ...source(), id: '   ' }], defaultProject: 'p1' }, field: 'sources[0].id' },
      { label: 'id 重复', body: { mode: 'multi', sources: [source(), source({ kbUri: 'viking://kb/a2' })], defaultProject: 'p1' }, field: 'sources[1].id' },
      { label: 'baseUrl 非法', body: { mode: 'multi', sources: [{ ...source(), baseUrl: 'definitely-not-a-url' }], defaultProject: 'p1' }, field: 'sources[0].baseUrl' },
      { label: 'baseUrl 含 userinfo', body: { mode: 'multi', sources: [{ ...source(), baseUrl: `http://bob:${CANARY}@127.0.0.1:1933` }], defaultProject: 'p1' }, field: 'sources[0].baseUrl' },
      { label: 'kbUri 为空', body: { mode: 'multi', sources: [{ ...source(), kbUri: '  ' }], defaultProject: 'p1' }, field: 'sources[0].kbUri' },
      { label: 'project 为空', body: { mode: 'multi', sources: [{ ...source(), project: '' }], defaultProject: 'p1' }, field: 'sources[0].project' },
      { label: 'scope 非枚举', body: { mode: 'multi', sources: [{ ...source(), scope: 'org' }], defaultProject: 'p1' }, field: 'sources[0].scope' },
      { label: '(baseUrl,kbUri) 重复（尾斜杠归一）', body: { mode: 'multi', sources: [source(), source({ id: 'sb', baseUrl: 'http://127.0.0.1:1933/' })], defaultProject: 'p1' }, field: 'sources[1].baseUrl' },
      { label: 'defaultProject 不匹配 enabled project source', body: { mode: 'multi', sources: [source()], defaultProject: 'nope' }, field: 'defaultProject' },
    ];
    for (const item of cases) {
      const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
      try {
        const before = harness.read();
        const failure = await expectInvalid(
          harness.sources.save(item.body as unknown as { mode: 'multi' }),
          item.field,
        );
        assertNoCanary(`${failure.message}\n${JSON.stringify(failure.fields)}`, item.label);
        if (item.label === 'baseUrl 非法') {
          assert.equal(failure.message.includes('definitely-not-a-url'), false, '解析失败不得回显原值');
        }
        assert.equal(harness.read(), before, `${item.label}：磁盘必须零变化`);
      } finally {
        await harness.dispose();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 6：测试连接 —— 形状 / 超时 / 非 2xx / 脱敏 / 不落盘
// ---------------------------------------------------------------------------

describe('验收 6：测试连接（mock 成功/超时/非 2xx）', () => {
  it('成功：{ok,latencyMs,baseUrl,kbUri,kbReachable,health}，不落盘', async () => {
    const mock = await startOpenVikingMock({ docs: [{ uri: 'viking://kb/a/A.md', content: DOC_A }] });
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const before = harness.read();
      const filesBefore = readdirSync(harness.dir).sort();
      const result = await harness.sources.test({
        source: { baseUrl: mock.url, kbUri: 'viking://kb/a' },
      });
      assert.equal(result.ok, true);
      assert.equal(typeof result.latencyMs, 'number');
      assert.equal(Number.isFinite(result.latencyMs), true);
      assert.equal(result.latencyMs >= 0, true);
      assert.equal(result.baseUrl, mock.url, 'baseUrl 必须规范化为 origin');
      assert.equal(result.kbUri, 'viking://kb/a');
      assert.equal(result.kbReachable, true);
      assert.equal(result.health, 'ok');
      assert.equal('documents' in result, false, '不提供分页无法诚实统计的 documents');
      assert.equal(harness.read(), before, '测试连接不得改配置');
      assert.deepEqual(readdirSync(harness.dir).sort(), filesBefore, '测试连接不得写盘');
    } finally {
      await harness.dispose();
      await mock.close();
    }
  });

  it('超时：hang mock + timeoutMs=150 → ok:false + 超时文案 + 数字 latencyMs，不落盘', async () => {
    const mock = await startOpenVikingMock({ hang: true });
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const before = harness.read();
      const started = Date.now();
      const result = await harness.sources.test({
        source: { baseUrl: mock.url, kbUri: 'viking://kb/a' },
        timeoutMs: 150,
      });
      const wall = Date.now() - started;
      assert.equal(result.ok, false);
      assert.equal(result.kbReachable, false);
      assert.match(result.error ?? '', /超时/);
      assert.equal(typeof result.latencyMs, 'number');
      assert.equal(wall < 5000, true, `超时必须快速返回（实际 ${wall}ms）`);
      assert.equal(result.baseUrl, mock.url);
      assert.equal(harness.read(), before);
    } finally {
      await harness.dispose();
      await mock.close();
    }
  });

  it('非 2xx：health 500 → ok:false + HTTP 500 + origin；错误体里的凭据不外泄', async () => {
    const mock = await startOpenVikingMock({
      health: { status: 500 },
      errorBody: `boom http://alice:${CANARY}@h/x`,
    });
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const before = harness.read();
      const result = await harness.sources.test({ source: { baseUrl: mock.url, kbUri: 'viking://kb/a' } });
      assert.equal(result.ok, false);
      assert.equal(result.kbReachable, false);
      assert.match(result.error ?? '', /HTTP 500/);
      assert.match(result.error ?? '', new RegExp(mock.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assertNoCanary(result.error ?? '', 'probe error');
      assertNoCanary(harness.logs.join('\n'), 'probe log');
      assert.equal(harness.read(), before);
    } finally {
      await harness.dispose();
      await mock.close();
    }
  });

  it('F7 补测：探针错误消息的脱敏与 200 字符截断真实生效（注入超长带凭据异常）', async () => {
    const result = await probeOpenVikingSource({
      baseUrl: 'http://127.0.0.1:1933',
      kbUri: 'viking://kb/a',
      fetchImpl: (async () => {
        throw new Error(`boom http://alice:${CANARY}@h/x ${'x'.repeat(4000)}`);
      }) as unknown as typeof fetch,
    });
    assert.equal(result.ok, false);
    const message = result.error ?? '';
    assert.equal(message.length <= 200, true, `错误必须 ≤200 字符，实际 ${message.length}`);
    assertNoCanary(message, '探针错误');
    assert.match(message, /\/\/\*\*\*@/, 'userinfo 必须被替换为 ***');
    assert.match(message, /请求失败/);
  });
});

// ---------------------------------------------------------------------------
// 验收 7：热应用（真实 startService + 注入 createGateway）与 requiresIndexRebuild 真值表
// ---------------------------------------------------------------------------

describe('验收 7：热应用与 requiresIndexRebuild', () => {
  it('保存后 Gateway 用新 sources（fake client 断言实际 baseUrl/kbUri），index.db mtime/size 不变', async () => {
    const dir = makeTempDir('t4-ind-hot-');
    const indexFile = path.join(dir, 'index.db');
    const seed = new IndexStore(indexFile);
    seed.upsertDocument('viking://kb/legacy/L.md', 'h-legacy', 't', 5, '# L\n', [], 'default', 'legacy');
    seed.close();
    const beforeStat = statSync(indexFile);

    const scopes: GatewayScope[] = [];
    const service = await startService({
      config: { ...defaultConfig(), openviking: { ...LEGACY } },
      dataDir: dir,
      port: 0,
      lockFile: null,
      createGateway: (input) => {
        scopes.push(input.scope);
        const gateway = {
          async search(query: string): Promise<SearchResponse> {
            return { query, results: [], latencyMs: 1, degraded: false };
          },
        };
        return gateway;
      },
      createAnswer: () => undefined,
      createMemoryTools: () => [],
      log: null,
      info: () => undefined,
      error: () => undefined,
    });
    try {
      assert.equal(scopes.length, 1, '启动装配一次');
      assert.deepEqual(scopes[0]?.sources.map((entry) => entry.id), ['default']);
      const sb = source({ id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2' });
      const saved = await service.sources.save({
        mode: 'multi',
        sources: [source(), sb],
        defaultProject: 'p1',
      });
      assert.equal(saved.noop, false);
      assert.equal(saved.requiresIndexRebuild, true);
      assert.equal(scopes.length, 2, '保存必须用新 sources 重建 gateway');
      const clients = (scopes[1]?.sources ?? []).map((entry) => entry.client as unknown as {
        baseUrl: string;
        kbUri: string;
      });
      assert.deepEqual(clients.map((client) => [client.baseUrl, client.kbUri]), [
        ['http://127.0.0.1:1933', 'viking://kb/a'],
        ['http://127.0.0.1:1934', 'viking://kb/b'],
      ]);
      const afterStat = statSync(indexFile);
      assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, '保存不得改 index.db mtime');
      assert.equal(afterStat.size, beforeStat.size, '保存不得改 index.db size');
    } finally {
      await service.close();
      cleanupTempDir(dir);
    }
  });

  it('requiresIndexRebuild 真值表 9 例（新增/删除/改 kbUri/baseUrl/project/scope/启停/defaultProject/noop）', async () => {
    const sa = source();
    const sb = source({ id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2' });
    const cases: Array<{
      label: string;
      initial: KbSourceConfig[];
      next: KbSourceConfig[];
      defaultProject?: string;
      expected: boolean;
      expectNoop?: boolean;
    }> = [
      { label: '新增 source', initial: [sa], next: [sa, sb], defaultProject: 'p1', expected: true },
      { label: '删除 source', initial: [sa, sb], next: [sa], defaultProject: 'p1', expected: true },
      { label: '改 kbUri', initial: [sa], next: [{ ...sa, kbUri: 'viking://kb/a2' }], defaultProject: 'p1', expected: true },
      { label: '改 baseUrl（去尾斜杠等价）', initial: [sa], next: [{ ...sa, baseUrl: 'http://127.0.0.1:1933/' }], defaultProject: 'p1', expected: false },
      { label: '改 baseUrl（真变化）', initial: [sa], next: [{ ...sa, baseUrl: 'http://127.0.0.1:1999' }], defaultProject: 'p1', expected: true },
      { label: '改 project', initial: [sa], next: [{ ...sa, project: 'p9' }], defaultProject: 'p9', expected: true },
      { label: '只改 scope', initial: [sa], next: [{ ...sa, scope: 'global' }], expected: false },
      { label: 'enabled true→false', initial: [sa], next: [{ ...sa, enabled: false }], expected: false },
      { label: '只改 defaultProject', initial: [sa, sb], next: [sa, sb], defaultProject: 'p2', expected: false },
    ];
    for (const item of cases) {
      const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: item.initial } });
      try {
        const saved = await harness.sources.save({
          mode: 'multi',
          sources: item.next,
          ...(item.defaultProject === undefined ? {} : { defaultProject: item.defaultProject }),
        });
        assert.equal(saved.requiresIndexRebuild, item.expected, `${item.label}：requiresIndexRebuild`);
      } finally {
        await harness.dispose();
      }
    }
    // noop：完全相同的多源 + defaultProject 再来一次（初始磁盘已含同一 defaultProject）。
    const harness = createSourcesHarness({
      raw: { openviking: LEGACY, sources: [sa, sb], defaultProject: 'p1' },
    });
    try {
      const saved = await harness.sources.save({ mode: 'multi', sources: [sa, sb], defaultProject: 'p1' });
      assert.equal(saved.noop, true);
      assert.equal(saved.requiresIndexRebuild, false);
    } finally {
      await harness.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 8：重建 —— only 过滤、失败不 prune、并发 EBUSY、真实写入
// ---------------------------------------------------------------------------

describe('验收 8：按 source 重建（only/失败不 prune/EBUSY/真实写入）', () => {
  it('only 过滤：只构建指定 source、prune 跳过、其它 source 行不变（真实 index.db）', async () => {
    const dir = makeTempDir('t4-ind-only-');
    const store = new IndexStore(path.join(dir, 'index.db'));
    const sa = source();
    const sb = source({ id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2' });
    try {
      const first = await rebuildIndexForSources({
        sources: [sa, sb],
        store,
        clientFor: (entry) => fakeClient([
          { uri: entry.id === 'sa' ? 'viking://kb/a/A.md' : 'viking://kb/b/B.md', content: entry.id === 'sa' ? DOC_A : DOC_B },
        ]),
      });
      assert.equal(first.ok, true);
      assert.equal(first.prune, 'done');

      const second = await rebuildIndexForSources({
        sources: [sa, sb],
        store,
        only: ['sb'],
        prune: false,
        clientFor: () => fakeClient([{ uri: 'viking://kb/b/B2.md', content: '# B2 标题\n\n## B2-1\n\n正文 B2\n' }]),
      });
      assert.deepEqual(second.sources.map((entry) => entry.id), ['sb']);
      assert.equal(second.prune, 'skipped-requested', '局部重建不得 prune');
      assert.equal(second.enabledCount, 1);
      assert.deepEqual(
        store.countsBySource().map((row) => [row.sourceId, row.documents]),
        [['sa', 1], ['sb', 1]],
        'sa 必须完全未被触碰；sb 只保留新文档',
      );
    } finally {
      store.close();
      cleanupTempDir(dir);
    }
  });

  it('source 构建失败 → ok:false、prune=skipped-failures、孤儿行保留', async () => {
    const dir = makeTempDir('t4-ind-fail-');
    const store = new IndexStore(path.join(dir, 'index.db'));
    try {
      store.upsertDocument('viking://kb/gone/G.md', 'h-gone', null, 6, '# gone', [], 'gone', 'p0');
      const result = await rebuildIndexForSources({
        sources: [source(), source({ id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2' })],
        store,
        clientFor: (entry) => (entry.id === 'sa'
          ? fakeClient([{ uri: 'viking://kb/a/A.md', content: DOC_A }])
          : fakeClient([], { failList: new Error('mock boom') })),
      });
      assert.equal(result.ok, false);
      assert.equal(result.prune, 'skipped-failures');
      assert.equal(result.errors.length, 1);
      assert.match(result.errors[0] ?? '', /sb: mock boom/);
      assert.equal(store.counts().documents, 2, '失败时孤儿行 + sa 成功行都保留');
    } finally {
      store.close();
      cleanupTempDir(dir);
    }
  });

  it('并发第二次 rebuild → EBUSY（进程内互斥，不排队）', async () => {
    const mock = await startOpenVikingMock({ hang: true });
    const harness = createSourcesHarness({
      raw: { openviking: { baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1' } },
    });
    try {
      const first = harness.sources.rebuild();
      const second = harness.sources.rebuild();
      await assert.rejects(second, (err: unknown) => {
        assert.ok(err instanceof SourcesRebuildError, `应抛 SourcesRebuildError：${String(err)}`);
        assert.equal(err.code, 'EBUSY');
        return true;
      });
      await mock.close(); // 断开挂起的第一个重建请求
      const result = await first;
      assert.equal(result.ok, false, '连接被断开后第一个重建应如实失败');
      assert.equal(result.prune, 'skipped-failures');
    } finally {
      await harness.dispose();
      await mock.close().catch(() => undefined);
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 9：CLI commandIndex 三态输出（真实 spawn + mock）
// ---------------------------------------------------------------------------

describe('验收 9：CLI commandIndex 单源/多源/失败三态输出', () => {
  it('单源成功、单源失败、多源成功三态输出逐行正确', async () => {
    const mock = await startOpenVikingMock({
      docs: [
        { uri: 'viking://kb/a/A.md', content: DOC_A },
        { uri: 'viking://kb/b/B.md', content: DOC_B },
      ],
      failLs: (root) => (root === 'viking://kb/missing' ? 500 : undefined),
      errorBody: 'boom',
    });
    const homeSingle = makeTempDir('t4-ind-cli-single-');
    const homeFail = makeTempDir('t4-ind-cli-fail-');
    const homeMulti = makeTempDir('t4-ind-cli-multi-');
    try {
      writeFileSync(
        path.join(homeSingle, 'config.json'),
        `${JSON.stringify({ openviking: { baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'mltrunk' } }, null, 2)}\n`,
        'utf8',
      );
      const single = await runCli(['index'], homeSingle);
      assert.equal(single.code, 0, single.stderr);
      assert.deepEqual(normalize(single.stdout, homeSingle).split('\n'), [
        `索引文件: <HOME>${path.sep}index.db`,
        'KB: viking://kb/a',
        '[1/1] indexed viking://kb/a/A.md',
        '索引完成: total=1 indexed=1 skipped=0 removed=0 failed=0 documents=1 sections=3',
      ]);
      assert.equal(normalize(single.stderr, homeSingle), '');
      writeFileSync(
        path.join(homeFail, 'config.json'),
        `${JSON.stringify({ openviking: { baseUrl: mock.url, kbUri: 'viking://kb/missing', project: 'mltrunk' } }, null, 2)}\n`,
        'utf8',
      );
      const failed = await runCli(['index'], homeFail);
      assert.equal(failed.code, 1);
      assert.deepEqual(normalize(failed.stdout, homeFail).split('\n'), [
        `索引文件: <HOME>${path.sep}index.db`,
        'KB: viking://kb/missing',
      ]);
      assert.deepEqual(normalize(failed.stderr, homeFail).split('\n'), ['fatal: OpenViking HTTP 500: boom']);

      writeFileSync(
        path.join(homeMulti, 'config.json'),
        `${JSON.stringify({
          openviking: { baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'mltrunk' },
          sources: [
            { id: 'sa', baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
            { id: 'sb', baseUrl: mock.url, kbUri: 'viking://kb/b', project: 'p2', scope: 'global', enabled: true },
          ],
        }, null, 2)}\n`,
        'utf8',
      );
      const multi = await runCli(['index'], homeMulti);
      assert.equal(multi.code, 0, multi.stderr);
      assert.deepEqual(normalize(multi.stdout, homeMulti).split('\n'), [
        `索引文件: <HOME>${path.sep}index.db`,
        'sources: sa(viking://kb/a, project=p1, scope=project) | sb(viking://kb/b, project=p2, scope=global)',
        `[sa] 开始: ${mock.url} kbUri=viking://kb/a project=p1 scope=project`,
        '[sa] [1/1] indexed viking://kb/a/A.md',
        '[sa] 索引完成: total=1 indexed=1 skipped=0 removed=0 failed=0 documents=1 sections=3',
        `[sb] 开始: ${mock.url} kbUri=viking://kb/b project=p2 scope=global`,
        '[sb] [1/1] indexed viking://kb/b/B.md',
        '[sb] 索引完成: total=1 indexed=1 skipped=0 removed=0 failed=0 documents=1 sections=1',
        '清理未配置 source: 删除 0 文档',
      ]);
      assert.equal(normalize(multi.stderr, homeMulti), '');
    } finally {
      cleanupTempDir(homeSingle);
      cleanupTempDir(homeFail);
      cleanupTempDir(homeMulti);
      await mock.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 审查 F8：实现有分支、原用例没走到的低成本缺口
// ---------------------------------------------------------------------------

describe('审查 F8 覆盖缺口补测', () => {
  it('checkBaseUrl 解析失败（非 userinfo）→ EINVALID 且不回显原值', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const raw = 'http://host with spaces/%zz';
      const failure = await expectInvalid(
        harness.sources.save({ mode: 'multi', sources: [{ ...source(), baseUrl: raw }], defaultProject: 'p1' }),
        'sources[0].baseUrl',
      );
      assert.equal(failure.message.includes(raw), false, '解析失败的输入不得回显');
      assert.match(fieldText(failure), /合法 URL/);
    } finally {
      await harness.dispose();
    }
  });

  it('enabled 非布尔 → EINVALID(sources[0].enabled)', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const before = harness.read();
      await expectInvalid(
        harness.sources.save({
          mode: 'multi',
          sources: [{ ...source(), enabled: 'false' } as unknown as KbSourceConfig],
          defaultProject: 'p1',
        }),
        'sources[0].enabled',
      );
      assert.equal(harness.read(), before);
    } finally {
      await harness.dispose();
    }
  });

  it('defaultProject 非字符串 → EINVALID(defaultProject)，磁盘不变', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const before = harness.read();
      await expectInvalid(
        harness.sources.save({
          mode: 'multi',
          sources: [source()],
          defaultProject: 42 as unknown as string,
        }),
        'defaultProject',
      );
      assert.equal(harness.read(), before);
    } finally {
      await harness.dispose();
    }
  });

  it('test() 的 timeoutMs 越界/非整数 → EINVALID(timeoutMs)，且不发请求', async () => {
    const mock = await startOpenVikingMock({ docs: [] });
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      for (const timeoutMs of [99, 60_001, 1.5]) {
        await expectInvalid(
          harness.sources.test({ source: { baseUrl: mock.url, kbUri: 'viking://kb/a' }, timeoutMs }),
          'timeoutMs',
        );
      }
      assert.equal(mock.hits.length, 0, '参数非法时不得发探测请求');
    } finally {
      await harness.dispose();
      await mock.close();
    }
  });

  it('服务层预检的 sources[i].id 空值 → EINVALID(sources[0].id)（不只 config 层）', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      await expectInvalid(
        harness.sources.save({ mode: 'multi', sources: [{ ...source(), id: '' }], defaultProject: 'p1' }),
        'sources[0].id',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('indexShapeChanged 的 invalid 分支：宿主注入不可解析 sources → 保守提示重建（true）', async () => {
    const injected = {
      ...defaultConfig(),
      sources: 'bogus' as unknown as KbSourceConfig[],
    };
    const harness = createSourcesHarness({ raw: { openviking: LEGACY }, initialConfig: injected });
    try {
      const saved = await harness.sources.save({
        mode: 'single',
        openviking: { ...LEGACY, kbUri: 'viking://kb/next' },
      });
      assert.equal(saved.noop, false);
      assert.equal(saved.requiresIndexRebuild, true, '解析不了旧 sources 时必须保守提示重建');
    } finally {
      await harness.dispose();
    }
  });
});

describe('F4/F5 回归（Lead 收口）', () => {
  it('F5：索引句柄 close() 后 current() 返回 undefined、ensure() 抛可见错误（不静默重开）', () => {
    const dir = makeTempDir('t4-f5-handle-');
    try {
      const store = new IndexStore(path.join(dir, 'index.db'));
      store.close();
      const handle = createIndexHandle(dir);
      // 先建库再关闭：close 之后不得重开。
      const first = handle.ensure();
      assert.equal(typeof first.counts().documents, 'number');
      handle.close();
      assert.equal(handle.current(), undefined, 'close 后 current() 不得重开');
      assert.throws(() => handle.ensure(), /索引句柄已关闭/, String(handle.ensure));
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('F4：损坏的 index.db → view() 降级为 warning 不抛；rebuild() 映射 EINDEX', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      // 制造损坏库：写入非 SQLite 内容。
      writeFileSync(path.join(harness.dir, 'index.db'), 'not a database', 'utf8');
      const view = harness.sources.view();
      assert.equal(view.index.built, false, '损坏库不得报告 built:true');
      assert.ok(
        view.warnings.some((line) => line.includes('索引状态不可读')),
        `warnings 应提示不可读：${JSON.stringify(view.warnings)}`,
      );
      let caught: unknown;
      try {
        await harness.sources.rebuild();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof SourcesRebuildError, `应抛 SourcesRebuildError：${String(caught)}`);
      assert.equal((caught as SourcesRebuildError).code, 'EINDEX');
    } finally {
      await harness.dispose();
    }
  });
});
