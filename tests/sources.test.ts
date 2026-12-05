import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import {
  defaultConfig,
  loadConfig,
  resolveDefaultProject,
  resolveSources,
  validateSources,
} from '../src/config.js';
import type { AppConfig, KbSourceConfig, SourceScope } from '../src/types.js';

function configWith(patch: Partial<AppConfig>): AppConfig {
  return { ...defaultConfig(), ...patch };
}

function source(partial: Partial<KbSourceConfig> = {}): KbSourceConfig {
  return {
    id: 'a',
    baseUrl: 'http://127.0.0.1:1933',
    kbUri: 'viking://resources/mlbb/battle',
    project: 'mltrunk',
    scope: 'project',
    enabled: true,
    ...partial,
  };
}

function tempConfig(payload: unknown): { dir: string; file: string } {
  const dir = makeTempDir('synaptex-sources-');
  const file = path.join(dir, 'config.json');
  writeFileSync(file, JSON.stringify(payload), 'utf8');
  return { dir, file };
}

// ---- resolveSources：派生与校验 ----

test('resolveSources：旧配置（无 sources）派生 default source', () => {
  const config = defaultConfig();
  assert.equal(config.sources, undefined);
  assert.deepEqual(resolveSources(config), [{
    id: 'default',
    baseUrl: config.openviking.baseUrl,
    kbUri: config.openviking.kbUri,
    project: config.openviking.project,
    scope: 'project',
    enabled: true,
  }]);
});

test('resolveSources：sources=[] 仍派生 default source', () => {
  assert.deepEqual(resolveSources(configWith({ sources: [] })), resolveSources(defaultConfig()));
});

test('resolveSources：显式 sources 非空时使用并规范化空白', () => {
  const sources = resolveSources(configWith({
    sources: [source({ id: ' a ', baseUrl: ' http://127.0.0.1:1933/ ', project: ' p1 ' })],
  }));
  assert.equal(sources.length, 1);
  assert.equal(sources[0]?.id, 'a');
  assert.equal(sources[0]?.baseUrl, 'http://127.0.0.1:1933/');
  assert.equal(sources[0]?.project, 'p1');
  assert.equal(sources[0]?.scope, 'project');
  assert.equal(sources[0]?.enabled, true);
});

test('resolveSources：重复 id 抛错', () => {
  const sources = [
    source({ id: 'a', kbUri: 'viking://kb/a' }),
    source({ id: 'a', kbUri: 'viking://kb/b' }),
  ];
  assert.throws(() => resolveSources(configWith({ sources })), /重复 id: a/);
});

test('resolveSources：重复 (baseUrl,kbUri) 抛错（baseUrl 尾斜杠归一化）', () => {
  const sources = [
    source({ id: 'a', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a' }),
    source({ id: 'b', baseUrl: 'http://127.0.0.1:1933/', kbUri: 'viking://kb/a' }),
  ];
  assert.throws(() => resolveSources(configWith({ sources })), /重复 KB（baseUrl\+kbUri）/);
});

test('resolveSources：缺字段/空字段抛错', () => {
  const cases: Array<[string, KbSourceConfig]> = [
    ['id', source({ id: '  ' })],
    ['baseUrl', source({ baseUrl: '' })],
    ['kbUri', source({ kbUri: ' ' })],
    ['project', source({ project: '' })],
  ];
  for (const [field, item] of cases) {
    assert.throws(
      () => resolveSources(configWith({ sources: [item] })),
      new RegExp(`${field} 不能为空`),
      field,
    );
  }
});

test('resolveSources：scope 枚举与非对象校验', () => {
  assert.throws(
    () => resolveSources(configWith({ sources: [source({ scope: 'team' as unknown as SourceScope })] })),
    /scope 需为 project\/global/,
  );
  assert.throws(
    () => validateSources([null as unknown as KbSourceConfig]),
    /sources\[0\] 非法/,
  );
});

test('resolveSources：sources 非数组时 fail fast（不得静默忽略）', () => {
  assert.throws(
    () => resolveSources(configWith({ sources: 'not-array' as unknown as KbSourceConfig[] })),
    /sources 需为数组/,
  );
  assert.throws(
    () => resolveSources(configWith({ sources: null as unknown as KbSourceConfig[] })),
    /sources 需为数组/,
  );
  assert.throws(
    () => resolveSources(configWith({ sources: { id: 'a' } as unknown as KbSourceConfig[] })),
    /sources 需为数组/,
  );
});

test('resolveSources：enabled 缺省 true，非法值（含 null）抛错', () => {
  const withoutEnabled = { ...source() } as Partial<KbSourceConfig>;
  delete withoutEnabled.enabled;
  assert.equal(validateSources([withoutEnabled as KbSourceConfig])[0]?.enabled, true);
  for (const value of ['yes', null, 0, 1]) {
    assert.throws(
      () => resolveSources(configWith({ sources: [source({ enabled: value as unknown as boolean })] })),
      /enabled 需为布尔值/,
      String(value),
    );
  }
});

// ---- resolveDefaultProject 派生 ----

test('resolveDefaultProject：显式 defaultProject 优先', () => {
  const sources = [
    source({ id: 'a', project: 'p1' }),
    source({ id: 'b', project: 'p2', kbUri: 'viking://resources/mlbb/other' }),
  ];
  const config = configWith({ sources, defaultProject: 'p2' });
  assert.deepEqual(resolveDefaultProject(config), { project: 'p2' });
});

test('resolveDefaultProject：旧 openviking.project 匹配 enabled project source 时优先', () => {
  const sources = [
    source({ id: 'a', project: 'p1' }),
    source({ id: 'b', project: 'p2', kbUri: 'viking://resources/mlbb/other' }),
  ];
  const config = configWith({
    openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://resources/mlbb/battle', project: 'p2' },
    sources,
  });
  assert.equal(resolveDefaultProject(config).project, 'p2');
});

test('resolveDefaultProject：旧 openviking.project 不匹配时回退首个 enabled project source', () => {
  const sources = [
    source({ id: 'a', project: 'p1' }),
    source({ id: 'b', project: 'p2', kbUri: 'viking://resources/mlbb/other' }),
  ];
  const config = configWith({
    openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://resources/mlbb/battle', project: 'nope' },
    sources,
  });
  assert.equal(resolveDefaultProject(config).project, 'p1');
});

test('resolveDefaultProject：跳过 disabled project source', () => {
  const sources = [
    source({ id: 'a', project: 'p1', enabled: false }),
    source({ id: 'b', project: 'p2', kbUri: 'viking://resources/mlbb/other' }),
  ];
  const config = configWith({
    openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://resources/mlbb/battle', project: 'p1' },
    sources,
  });
  assert.equal(resolveDefaultProject(config).project, 'p2');
});

test('resolveDefaultProject：显式 defaultProject 不匹配任何 enabled project source 抛错', () => {
  const config = configWith({
    sources: [source({ id: 'a', project: 'p1' })],
    defaultProject: 'nope',
  });
  assert.throws(() => resolveDefaultProject(config), /不匹配任何 enabled project source/);
});

test('resolveDefaultProject：显式 defaultProject 只匹配 disabled project source 也抛错', () => {
  const config = configWith({
    sources: [
      source({ id: 'a', project: 'p1', enabled: false }),
      source({ id: 'b', project: 'p2', kbUri: 'viking://resources/mlbb/other' }),
    ],
    defaultProject: 'p1',
  });
  assert.throws(() => resolveDefaultProject(config), /不匹配任何 enabled project source/);
});

test('resolveDefaultProject：defaultProject 非字符串 fail fast', () => {
  for (const value of [123, null, true, { project: 'p1' }]) {
    assert.throws(
      () => resolveDefaultProject(configWith({ defaultProject: value as unknown as string })),
      /defaultProject 需为字符串/,
      String(value),
    );
  }
});

test('resolveDefaultProject：只有 global source 时 undefined + warning', () => {
  const config = configWith({
    sources: [
      source({ id: 'g1', project: 'p1', scope: 'global' }),
      source({ id: 'g2', project: 'p2', scope: 'global', kbUri: 'viking://resources/mlbb/other' }),
    ],
  });
  const resolved = resolveDefaultProject(config);
  assert.equal(resolved.project, undefined);
  assert.match(resolved.warning ?? '', /global/);
});

test('resolveDefaultProject：project source 全 disabled 时同样 undefined + warning', () => {
  const resolved = resolveDefaultProject(configWith({
    sources: [source({ id: 'a', project: 'p1', enabled: false })],
  }));
  assert.equal(resolved.project, undefined);
  assert.match(resolved.warning ?? '', /没有 enabled project source/);
});

// ---- defaultConfig / loadConfig（merge + fail fast） ----

test('defaultConfig：gateway 多 source 字段默认值', () => {
  const gateway = defaultConfig().gateway;
  assert.equal(gateway.globalWeight, 0.9);
  assert.equal(gateway.globalQuota, 2);
  assert.equal(gateway.sourceTimeoutMs, 5_000);
  assert.equal(defaultConfig().sources, undefined);
  assert.equal(defaultConfig().defaultProject, undefined);
});

test('loadConfig：sources/defaultProject 合并保留，gateway 覆盖生效', () => {
  const { dir, file } = tempConfig({
    gateway: { globalWeight: 0.8, globalQuota: 3 },
    sources: [
      { id: 'a', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
      { id: 'b', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/b', project: 'p2', scope: 'global', enabled: true },
    ],
    defaultProject: 'p1',
  });
  try {
    const config = loadConfig(file);
    assert.equal(config.gateway.globalWeight, 0.8);
    assert.equal(config.gateway.globalQuota, 3);
    assert.equal(config.gateway.sourceTimeoutMs, 5_000);
    assert.equal(config.defaultProject, 'p1');
    assert.equal(config.sources?.length, 2);
    assert.equal(resolveSources(config).length, 2);
    assert.equal(resolveDefaultProject(config).project, 'p1');
  } finally {
    cleanupTempDir(dir);
  }
});

test('loadConfig：旧配置（无 sources）派生 default source 不报错', () => {
  const { dir, file } = tempConfig({ openviking: { project: 'mltrunk' } });
  try {
    const config = loadConfig(file);
    assert.deepEqual(resolveSources(config), [{
      id: 'default',
      baseUrl: config.openviking.baseUrl,
      kbUri: config.openviking.kbUri,
      project: 'mltrunk',
      scope: 'project',
      enabled: true,
    }]);
    assert.equal(resolveDefaultProject(config).project, 'mltrunk');
  } finally {
    cleanupTempDir(dir);
  }
});

test('loadConfig：非法 sources/defaultProject fail fast', () => {
  const badScope = tempConfig({
    sources: [{ id: 'a', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'bad', enabled: true }],
  });
  const dupId = tempConfig({
    sources: [
      { id: 'a', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
      { id: 'a', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/b', project: 'p1', scope: 'project', enabled: true },
    ],
  });
  const mismatch = tempConfig({
    sources: [{ id: 'a', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true }],
    defaultProject: 'nope',
  });
  // 类型错误必须在 merge 前 fail fast（不能被 merge 静默丢弃后派生默认值）。
  const badSourcesType = tempConfig({ sources: 'not-array' });
  const nullSources = tempConfig({ sources: null });
  const badDefaultType = tempConfig({ defaultProject: 123 });
  const nullEnabled = tempConfig({
    sources: [{ id: 'a', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: null }],
  });
  try {
    assert.throws(() => loadConfig(badScope.file), /scope 需为 project\/global/);
    assert.throws(() => loadConfig(dupId.file), /重复 id: a/);
    assert.throws(() => loadConfig(mismatch.file), /不匹配任何 enabled project source/);
    assert.throws(() => loadConfig(badSourcesType.file), /sources 需为数组/);
    assert.throws(() => loadConfig(nullSources.file), /sources 需为数组/);
    assert.throws(() => loadConfig(badDefaultType.file), /defaultProject 需为字符串/);
    assert.throws(() => loadConfig(nullEnabled.file), /enabled 需为布尔值/);
  } finally {
    for (const { dir } of [badScope, dupId, mismatch, badSourcesType, nullSources, badDefaultType, nullEnabled]) {
      cleanupTempDir(dir);
    }
  }
});
