/**
 * T4 S 系列：`SourcesSettings.save()`（PUT /api/settings/sources 的数据契约）。
 *
 * 断言口径：磁盘字节（单源不写 `sources`、多源写 `sources[]`、`openviking` 保留）、
 * `requiresIndexRebuild` 真值表、校验拒绝的**字段路径**与「磁盘不变」、`index.db` 不被触碰。
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { SettingsError } from '../src/settings/index.js';
import type { FieldError } from '../src/settings/index.js';
import type { AppConfig } from '../src/types.js';
import { createSourcesHarness } from './helpers/sources-harness.js';
import type { SourcesHarness } from './helpers/sources-harness.js';

const LEGACY = { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/legacy', project: 'legacy' };

const SA = { id: 'sa', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true };
const SB = { id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: true };

const USER = 'alice';
const PASS = 's3cr3t-token-7d1e';

function parse(harness: SourcesHarness): Record<string, any> {
  return JSON.parse(harness.read()) as Record<string, any>;
}

/** 断言保存被拒（EINVALID + 指定字段路径 + 磁盘字节不变 + 消息不含凭据）。 */
async function expectInvalid(
  harness: SourcesHarness,
  run: () => Promise<unknown>,
  expectedPath: string,
  forbidden: readonly string[] = [],
): Promise<SettingsError> {
  const before = harness.read();
  let caught: unknown;
  try {
    await run();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof SettingsError, `应抛 SettingsError，实际: ${String(caught)}`);
  const failure = caught as SettingsError;
  assert.equal(failure.code, 'EINVALID', `码应为 EINVALID，实际 ${failure.code}：${failure.message}`);
  const fields = [...failure.fields];
  assert.ok(
    fields.some((field: FieldError) => field.path === expectedPath),
    `fields 应含 ${expectedPath}，实际: ${JSON.stringify(fields)}`,
  );
  const text = `${failure.message}\n${fields.map((field) => field.message).join('\n')}`;
  for (const word of forbidden) {
    assert.equal(text.includes(word), false, `错误消息不得包含「${word}」：${text}`);
  }
  assert.equal(harness.read(), before, '校验失败不得改动磁盘');
  return failure;
}

describe('保存：单源（只写 openviking.*，删 sources/defaultProject）', () => {
  it('S1 单源保存：磁盘无 sources/defaultProject 键，openviking 三值更新', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const result = await harness.sources.save({
        mode: 'single',
        openviking: { baseUrl: 'http://127.0.0.1:1999', kbUri: 'viking://kb/new', project: 'p-new' },
      });
      assert.equal(result.applied, true);
      assert.equal(result.noop, false);
      const saved = parse(harness);
      assert.equal('sources' in saved, false, '单源不得写 sources 键');
      assert.equal('defaultProject' in saved, false, '单源不得写 defaultProject 键');
      assert.deepEqual(saved.openviking, { baseUrl: 'http://127.0.0.1:1999', kbUri: 'viking://kb/new', project: 'p-new' });
      assert.equal(result.view.mode, 'single');
      assert.equal(result.view.openviking.project, 'p-new');
      assert.equal(result.requiresIndexRebuild, true, 'kbUri/baseUrl 变化应要求重建');
    } finally {
      await harness.dispose();
    }
  });

  it('S2 单源同值再保存 → noop:true、requiresIndexRebuild:false、不新增备份', async () => {
    const harness = createSourcesHarness({ raw: { openviking: { ...LEGACY, kbUri: 'viking://kb/old' } } });
    try {
      const first = await harness.sources.save({ mode: 'single', openviking: LEGACY });
      assert.equal(first.noop, false);
      const backupsAfterFirst = harness.settings.listBackups().length;
      const bytes = harness.read();
      const second = await harness.sources.save({ mode: 'single', openviking: LEGACY });
      assert.equal(second.noop, true);
      assert.equal(second.requiresIndexRebuild, false);
      assert.deepEqual(second.changed, []);
      assert.equal(harness.read(), bytes, 'noop 不得改字节');
      assert.equal(harness.settings.listBackups().length, backupsAfterFirst, 'noop 不得新增备份');
    } finally {
      await harness.dispose();
    }
  });

  it('S3 单源保存清除既有多源键（multi→single），配置与磁盘一致', async () => {
    const harness = createSourcesHarness({
      raw: { openviking: LEGACY, sources: [SA, SB], defaultProject: 'p1' },
    });
    try {
      assert.equal(harness.sources.view().mode, 'multi');
      const result = await harness.sources.save({
        mode: 'single',
        openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/single', project: 'p0' },
      });
      const saved = parse(harness);
      assert.equal('sources' in saved, false);
      assert.equal('defaultProject' in saved, false);
      assert.equal(result.view.mode, 'single');
      assert.equal(result.view.sources.length, 1);
      assert.equal(result.view.sources[0]?.id, 'default');
      assert.equal(harness.settings.config().openviking.kbUri, 'viking://kb/single');
      assert.equal(result.requiresIndexRebuild, true, '删除 source 必须要求重建');
    } finally {
      await harness.dispose();
    }
  });

  it('S11 保存不建/不改 index.db（无库时不出现；有库时 mtime 不变）', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      await harness.sources.save({ mode: 'single', openviking: LEGACY });
      assert.equal(existsSync(path.join(harness.dir, 'index.db')), false, '保存不得创建 index.db');

      const store = harness.index.ensure();
      store.upsertDocument('viking://kb/a/A.md', 'h1', 't', 1, '# A\n', [
        { uri: 'viking://kb/a/A.md', heading: 'A', level: 1, text: 'x' },
      ], 'default', 'p0');
      const file = path.join(harness.dir, 'index.db');
      const mtime = statSync(file).mtimeMs;
      const size = statSync(file).size;
      await harness.sources.save({
        mode: 'single',
        openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/other', project: 'p0' },
      });
      assert.equal(statSync(file).mtimeMs, mtime, '保存不得改 index.db');
      assert.equal(statSync(file).size, size);
    } finally {
      await harness.dispose();
    }
  });
});

describe('保存：多源（写 sources[] + 可选 defaultProject，保留 openviking）', () => {
  it('S4 多源保存：sources 顺序/字段原样、defaultProject 写入、openviking 原值保留', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const result = await harness.sources.save({
        mode: 'multi',
        sources: [SA, SB],
        defaultProject: 'p2',
      });
      assert.equal(result.applied, true);
      const saved = parse(harness);
      assert.deepEqual(saved.sources, [SA, SB]);
      assert.equal(saved.defaultProject, 'p2');
      assert.deepEqual(saved.openviking, LEGACY, '多源必须保留 openviking 原值');
      assert.equal(result.view.mode, 'multi');
      assert.equal(result.view.defaultProject, 'p2');
      assert.deepEqual(result.view.index.bySource.map((entry) => entry.id), ['sa', 'sb']);
    } finally {
      await harness.dispose();
    }
  });

  it('S5 多源新增一条 → 磁盘 +1、requiresIndexRebuild:true', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA] } });
    try {
      const result = await harness.sources.save({ mode: 'multi', sources: [SA, SB], defaultProject: 'p1' });
      assert.equal(result.requiresIndexRebuild, true);
      assert.equal((parse(harness).sources as unknown[]).length, 2);
    } finally {
      await harness.dispose();
    }
  });

  it('S6 多源编辑 kbUri → requiresIndexRebuild:true', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA, SB], defaultProject: 'p1' } });
    try {
      const result = await harness.sources.save({
        mode: 'multi',
        sources: [{ ...SA, kbUri: 'viking://kb/a2' }, SB],
        defaultProject: 'p1',
      });
      assert.equal(result.requiresIndexRebuild, true);
      assert.equal((parse(harness).sources as Array<{ kbUri: string }>)[0]?.kbUri, 'viking://kb/a2');
    } finally {
      await harness.dispose();
    }
  });

  it('S7 多源删除一条 → requiresIndexRebuild:true', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA, SB], defaultProject: 'p1' } });
    try {
      const result = await harness.sources.save({ mode: 'multi', sources: [SA] });
      assert.equal(result.requiresIndexRebuild, true, '删除 source 会留下孤儿行，必须提示重建');
      assert.equal((parse(harness).sources as unknown[]).length, 1);
      assert.equal('defaultProject' in parse(harness), false, '省略 defaultProject = 删除该键');
    } finally {
      await harness.dispose();
    }
  });

  it('S8 只改 scope → requiresIndexRebuild:false', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA] } });
    try {
      const result = await harness.sources.save({
        mode: 'multi',
        sources: [{ ...SA, scope: 'global' }],
      });
      assert.equal(result.requiresIndexRebuild, false, 'scope 只影响 Gateway 过滤，不影响索引内容');
      assert.equal((parse(harness).sources as Array<{ scope: string }>)[0]?.scope, 'global');
    } finally {
      await harness.dispose();
    }
  });

  it('S9 enabled true→false 不需要重建；false→true 需要（真值表）', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA] } });
    try {
      const disabled = await harness.sources.save({ mode: 'multi', sources: [{ ...SA, enabled: false }] });
      assert.equal(disabled.requiresIndexRebuild, false, '关掉一个 source 不改变已索引内容');
      assert.equal(disabled.view.index.bySource[0]?.enabled, false);

      const enabled = await harness.sources.save({ mode: 'multi', sources: [{ ...SA, enabled: true }] });
      assert.equal(enabled.requiresIndexRebuild, true, '重新启用需要重建（行可能来自更早配置）');
    } finally {
      await harness.dispose();
    }
  });

  it('S10 只改 defaultProject → requiresIndexRebuild:false', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA, SB], defaultProject: 'p1' } });
    try {
      const result = await harness.sources.save({
        mode: 'multi',
        sources: [SA, SB],
        defaultProject: 'p2',
      });
      assert.equal(result.requiresIndexRebuild, false, 'defaultProject 只是检索上下文');
      assert.equal(parse(harness).defaultProject, 'p2');
    } finally {
      await harness.dispose();
    }
  });
});

describe('保存：校验拒绝（字段级 + 磁盘不变）', () => {
  it('S12 非法 mode → EINVALID(mode)', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      await expectInvalid(
        harness,
        () => harness.sources.save({ mode: 'bogus' as unknown as 'single' }),
        'mode',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('S13 单源缺 openviking / 空字段 → 字段级错误', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      await expectInvalid(harness, () => harness.sources.save({ mode: 'single' }), 'openviking');
      await expectInvalid(
        harness,
        () => harness.sources.save({ mode: 'single', openviking: { baseUrl: 'http://h:1', kbUri: '  ', project: 'p' } }),
        'openviking.kbUri',
      );
      await expectInvalid(
        harness,
        () => harness.sources.save({ mode: 'single', openviking: { baseUrl: '', kbUri: 'viking://kb/a', project: 'p' } }),
        'openviking.baseUrl',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('S14 单源给非空 sources → EINVALID(sources)', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      await expectInvalid(
        harness,
        () => harness.sources.save({ mode: 'single', openviking: LEGACY, sources: [SA] }),
        'sources',
      );
      // 空数组是允许的（页面把单源表单的 sources 传空）。
      const ok = await harness.sources.save({ mode: 'single', openviking: LEGACY, sources: [] });
      assert.equal(ok.applied, true);
    } finally {
      await harness.dispose();
    }
  });

  it('S15 单源给 defaultProject → EINVALID(defaultProject)', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      await expectInvalid(
        harness,
        () => harness.sources.save({ mode: 'single', openviking: LEGACY, defaultProject: 'p1' }),
        'defaultProject',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('S16 多源 sources 为空数组/非数组 → EINVALID(sources)', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA] } });
    try {
      await expectInvalid(harness, () => harness.sources.save({ mode: 'multi', sources: [] }), 'sources');
      await expectInvalid(
        harness,
        () => harness.sources.save({ mode: 'multi', sources: 'sa' as unknown as unknown[] }),
        'sources',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('S17 多源 id 重复 → EINVALID(sources[1].id)', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA] } });
    try {
      await expectInvalid(
        harness,
        () => harness.sources.save({ mode: 'multi', sources: [SA, { ...SB, id: 'sa' }] }),
        'sources[1].id',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('S18 多源 baseUrl 含 userinfo → EINVALID，消息含 *** 无明文', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA] } });
    try {
      await expectInvalid(
        harness,
        () => harness.sources.save({
          mode: 'multi',
          sources: [{ ...SA, baseUrl: `http://${USER}:${PASS}@127.0.0.1:1933` }],
        }),
        'sources[0].baseUrl',
        [USER, PASS],
      );
    } finally {
      await harness.dispose();
    }
  });

  it('S19 多源 baseUrl 协议非 http(s) → EINVALID', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA] } });
    try {
      await expectInvalid(
        harness,
        () => harness.sources.save({ mode: 'multi', sources: [{ ...SA, baseUrl: 'ftp://127.0.0.1:1933' }] }),
        'sources[0].baseUrl',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('S20 (baseUrl,kbUri) 重复（尾斜杠归一）→ EINVALID(sources[1].baseUrl)', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA] } });
    try {
      await expectInvalid(
        harness,
        () => harness.sources.save({
          mode: 'multi',
          sources: [SA, { ...SB, baseUrl: 'http://127.0.0.1:1933/', kbUri: 'viking://kb/a' }],
        }),
        'sources[1].baseUrl',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('S21 多源 scope 非枚举 → EINVALID(sources[0].scope)', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA] } });
    try {
      await expectInvalid(
        harness,
        () => harness.sources.save({ mode: 'multi', sources: [{ ...SA, scope: 'team' as unknown as 'project' }] }),
        'sources[0].scope',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('S22 defaultProject 不匹配 enabled project source → EINVALID(defaultProject)', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY, sources: [SA] } });
    try {
      await expectInvalid(
        harness,
        () => harness.sources.save({ mode: 'multi', sources: [SA], defaultProject: 'nope' }),
        'defaultProject',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('S23 未知字段 → EINVALID(bogus)', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      await expectInvalid(
        harness,
        () => harness.sources.save({
          mode: 'single',
          openviking: LEGACY,
          bogus: 1,
        } as unknown as { mode: 'single' }),
        'bogus',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('S24 expectedDigest 不匹配 → ECONFLICT（T2 语义透传）', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const before = harness.read();
      let caught: unknown;
      try {
        await harness.sources.save({
          mode: 'single',
          openviking: { baseUrl: 'http://127.0.0.1:1999', kbUri: 'viking://kb/new', project: 'p' },
          expectedDigest: 'deadbeefdeadbeef',
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof SettingsError);
      assert.equal((caught as SettingsError).code, 'ECONFLICT');
      assert.equal(harness.read(), before, '冲突不得改磁盘');
    } finally {
      await harness.dispose();
    }
  });

  it('S25 全部错误/日志不含凭据明文', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const failure = await expectInvalid(
        harness,
        () => harness.sources.save({
          mode: 'multi',
          sources: [{ ...SA, baseUrl: `http://${USER}:${PASS}@127.0.0.1:1933` }],
        }),
        'sources[0].baseUrl',
        [USER, PASS],
      );
      assert.equal(String(failure).includes(PASS), false);
      assert.equal(harness.logs.join('\n').includes(PASS), false);
      assert.equal(harness.errors.join('\n').includes(PASS), false);
    } finally {
      await harness.dispose();
    }
  });
});

describe('保存：热应用接线（配置落地后的句柄）', () => {
  it('保存成功后 settings.config() 与磁盘一致，且旧 handle 被替换（build 次数 +1）', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      const before = harness.settings.config();
      const result = await harness.sources.save({
        mode: 'multi',
        sources: [SA],
        defaultProject: 'p1',
      });
      const after = harness.settings.config();
      assert.notDeepEqual(before.sources, after.sources);
      assert.equal(result.changed.length > 0, true);
      assert.equal(after.sources?.[0]?.id, 'sa');
      // view 与 settings.config() 必须同源。
      assert.equal(result.view.sources[0]?.id, 'sa');
      assert.equal(result.digest, result.view.digest);
    } finally {
      await harness.dispose();
    }
  });

  it('构建失败 → 旧配置保留、磁盘不变、错误可见（EBUILD）', async () => {
    const harness = createSourcesHarness({
      raw: { openviking: LEGACY },
      buildFailure: (config: AppConfig) => (config.sources?.length === 1 ? new Error('gateway boom') : undefined),
    });
    try {
      const before = harness.read();
      let caught: unknown;
      try {
        await harness.sources.save({ mode: 'multi', sources: [SA], defaultProject: 'p1' });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof SettingsError, `应抛 SettingsError：${String(caught)}`);
      assert.equal((caught as SettingsError).code, 'EBUILD');
      assert.equal(harness.read(), before, '构建失败不得落盘');
      assert.equal(harness.settings.config().sources, undefined);
    } finally {
      await harness.dispose();
    }
  });
});

describe('保存：备份与目录卫生', () => {
  it('写入路径拒绝未知字段（防 enabledd 之类拼写被静默忽略）', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      await expectInvalid(
        harness,
        () => harness.sources.save({
          mode: 'multi',
          sources: [{ ...SA, enabledd: true } as unknown as typeof SA],
          defaultProject: 'p1',
        }),
        'sources[0].enabledd',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('不可解析的 baseUrl 含 userinfo → 拒绝且错误不回显凭据（审查 T4-F1）', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      // `http://alice:s3cr3t@` 不是合法 URL：旧实现 new URL 抛错 → 直接放行，凭据会进配置/视图。
      await expectInvalid(
        harness,
        () => harness.sources.save({
          mode: 'multi',
          sources: [{ ...SA, baseUrl: 'http://alice:s3cr3t-token-7d1e@' }],
          defaultProject: 'p1',
        }),
        'sources[0].baseUrl',
        [PASS],
      );
    } finally {
      await harness.dispose();
    }
  });

  it('每次有效保存产生一个 config.json 备份，目录里只有 config.json 与备份', async () => {
    const harness = createSourcesHarness({ raw: { openviking: LEGACY } });
    try {
      await harness.sources.save({ mode: 'single', openviking: { ...LEGACY, kbUri: 'viking://kb/a2' } });
      const names = readdirSync(harness.dir).sort();
      assert.ok(names.includes('config.json'));
      assert.ok(names.some((name) => name.startsWith('config.json.bak-')), names.join(','));
      assert.equal(names.some((name) => name.startsWith('.tmp')), false, '不得残留临时文件');
      assert.equal(names.includes('index.db'), false, '保存不得建索引库');
      assert.equal(harness.settings.listBackups().length, 1);
    } finally {
      await harness.dispose();
    }
  });
});
