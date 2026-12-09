/**
 * OpenViking 记忆查询开关门面单测（Phase 2 P2，S2）。
 *
 * 断言口径（p2-plan §8.1 A 组）：真实文件读写（临时目录）、真实事务顺序、真实失败注入；
 * 不断言「没抛错」。**绝不**读写真实 `~/.openviking` / `~/.dsh`：所有路径由 `makeTempDir()`
 * 提供并显式注入（`confPath` / `home` / `dshHome`），不碰 `process.env`。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { digestOf, nodeFileOps } from '../src/settings/config-store.js';
import { SettingsError } from '../src/settings/errors.js';
import {
  QUERY_KNOBS,
  changedLeafPaths,
  createOpenVikingMemory,
  formatDisplayPath,
  resolveOvcliConfPath,
  whitelistViolations,
} from '../src/settings/index.js';
import type { FileOps } from '../src/settings/types.js';
import { fakeTimers, faultyFs } from './helpers/settings-fs.js';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';

// ---------------------------------------------------------------------------
// fixture / 工具
// ---------------------------------------------------------------------------

const AT = new Date('2026-12-09T10:45:00Z');
const STAMP = '20261209104500';
const CANARY_ACC = 'CANARY_ACC_7f3c';
const CANARY_USER = 'CANARY_USER_9a1f';
const CANARY_KEY = 'sk-CANARY-4d2e';

/** canonical 基准文本（2 空格 + 尾换行；D2 的黄金口径）。 */
const CANONICAL = `{
  "account": "${CANARY_ACC}",
  "user": "${CANARY_USER}",
  "url": "https://ov.example.test",
  "api_key": "${CANARY_KEY}",
  "plugin": {
    "enabled": true,
    "autoCapture": true,
    "dsh": {
      "enabled": true,
      "autoCapture": true
    }
  }
}
`;

const OFF_PINNED = `{
  "account": "${CANARY_ACC}",
  "user": "${CANARY_USER}",
  "url": "https://ov.example.test",
  "api_key": "${CANARY_KEY}",
  "plugin": {
    "enabled": true,
    "autoCapture": true,
    "dsh": {
      "enabled": true,
      "autoCapture": true,
      "mcpEnabled": false,
      "autoRecall": false,
      "noAutoInject": true,
      "sessionHistoryPointer": false
    }
  }
}
`;

const ON_PINNED = `{
  "account": "${CANARY_ACC}",
  "user": "${CANARY_USER}",
  "url": "https://ov.example.test",
  "api_key": "${CANARY_KEY}",
  "plugin": {
    "enabled": true,
    "autoCapture": true,
    "dsh": {
      "enabled": true,
      "autoCapture": true,
      "mcpEnabled": true,
      "autoRecall": true,
      "noAutoInject": false,
      "sessionHistoryPointer": true
    }
  }
}
`;

const OFF_VALUES: Record<string, boolean> = {
  mcpEnabled: false,
  autoRecall: false,
  noAutoInject: true,
  sessionHistoryPointer: false,
};

const CANARIES = [CANARY_ACC, CANARY_USER, CANARY_KEY];

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) cleanupTempDir(dir);
});

interface Ctx {
  dir: string;
  home: string;
  conf: string;
}

/** 建临时目录 + `<home>/.openviking/ovcli.conf`（`text` 缺省则不创建文件/目录）。 */
function setup(text?: string, options: { createDir?: boolean } = {}): Ctx {
  const dir = makeTempDir('ovm-');
  tempDirs.push(dir);
  const home = dir;
  const conf = path.join(home, '.openviking', 'ovcli.conf');
  if (options.createDir !== false && text !== undefined) {
    mkdirSync(path.dirname(conf), { recursive: true });
    writeFileSync(conf, text);
  }
  return { dir, home, conf };
}

type FacadeOptions = Parameters<typeof createOpenVikingMemory>[0];

function facadeFor(ctx: Ctx, extra: FacadeOptions = {}) {
  return createOpenVikingMemory({
    confPath: ctx.conf,
    home: ctx.home,
    env: {},
    now: () => AT,
    timers: fakeTimers(AT),
    ...extra,
  });
}

async function expectError(
  work: () => Promise<unknown>,
  code: string,
): Promise<SettingsError> {
  try {
    await work();
  } catch (err) {
    assert.ok(err instanceof SettingsError, `应为 SettingsError，实际：${String(err)}`);
    assert.equal(err.code, code, `错误码应为 ${code}，实际 ${err.code}：${err.message}`);
    return err;
  }
  assert.fail(`应抛出 ${code}`);
}

function assertNoCanary(text: string): void {
  for (const canary of CANARIES) {
    assert.equal(text.includes(canary), false, `不应出现敏感标记 ${canary}`);
  }
}

function backupsOf(ctx: Ctx): string[] {
  const dir = path.dirname(ctx.conf);
  try {
    return readdirSync(dir).filter((name) => name.includes('.bak-')).sort();
  } catch {
    return [];
  }
}

function tmpFilesOf(ctx: Ctx): string[] {
  try {
    return readdirSync(path.dirname(ctx.conf)).filter((name) => name.startsWith('.tmp-config-'));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// P：路径解析
// ---------------------------------------------------------------------------

describe('P 路径解析', () => {
  it('P1 注入 confPath 优先，pathSource=injected', () => {
    const ctx = setup(CANONICAL);
    const view = facadeFor(ctx).view();
    assert.equal(view.path, path.resolve(ctx.conf));
    assert.equal(view.pathSource, 'injected');
  });

  it('P2 OPENVIKING_CLI_CONFIG_FILE 绝对路径生效（pathSource=env）', () => {
    const ctx = setup(CANONICAL);
    const view = createOpenVikingMemory({
      home: ctx.home,
      env: { OPENVIKING_CLI_CONFIG_FILE: ctx.conf },
      now: () => AT,
    }).view();
    assert.equal(view.path, path.resolve(ctx.conf));
    assert.equal(view.pathSource, 'env');
    assert.equal(view.path, path.resolve(ctx.conf), 'env 路径不应被 home 改写');
  });

  it('P3 env 的 ~/x 按 home 归一', () => {
    const ctx = setup(undefined);
    const view = createOpenVikingMemory({
      home: ctx.home,
      env: { OPENVIKING_CLI_CONFIG_FILE: '~/.openviking/ovcli.conf' },
      now: () => AT,
    }).view();
    assert.equal(view.path, path.join(ctx.home, '.openviking', 'ovcli.conf'));
    assert.equal(view.displayPath, '~/.openviking/ovcli.conf');
    assert.equal(view.pathSource, 'env');
  });

  it('P4 未设 env → home/.openviking/ovcli.conf 且 displayPath 折叠为 ~/', () => {
    const ctx = setup(undefined);
    const view = createOpenVikingMemory({ home: ctx.home, env: {}, now: () => AT }).view();
    assert.equal(view.path, path.join(ctx.home, '.openviking', 'ovcli.conf'));
    assert.equal(view.displayPath, '~/.openviking/ovcli.conf');
    assert.equal(view.pathSource, 'default');
    assert.equal(view.reason, 'missing');
  });

  it('P5 home 之外的注入路径 displayPath === path', () => {
    const ctx = setup(CANONICAL);
    const other = makeTempDir('ovm-outside-');
    tempDirs.push(other);
    const outside = path.join(other, 'ovcli.conf');
    writeFileSync(outside, CANONICAL);
    const view = createOpenVikingMemory({ confPath: outside, home: ctx.home, env: {}, now: () => AT }).view();
    assert.equal(view.path, path.resolve(outside));
    assert.equal(view.displayPath, path.resolve(outside));
  });

  it('P6 OPENVIKING_CONFIG_FILE 只给 warning，不改路径', () => {
    const ctx = setup(undefined);
    const view = createOpenVikingMemory({
      home: ctx.home,
      env: { OPENVIKING_CONFIG_FILE: path.join(ctx.home, 'ov.conf') },
      now: () => AT,
    }).view();
    assert.equal(view.path, path.join(ctx.home, '.openviking', 'ovcli.conf'), '不得跟随 OPENVIKING_CONFIG_FILE');
    assert.equal(view.warnings.some((line) => line.includes('OPENVIKING_CONFIG_FILE')), true, view.warnings.join(' | '));
  });

  it('P7 构造门面零 fs 调用（懒解析）', () => {
    const ctx = setup(CANONICAL);
    const spy = faultyFs({});
    createOpenVikingMemory({ confPath: ctx.conf, home: ctx.home, env: {}, now: () => AT, fs: spy });
    assert.deepEqual(Object.keys(spy.calls), [], `构造期不得触碰文件系统：${JSON.stringify(spy.calls)}`);
  });

  it('P8 resolveOvcliConfPath / formatDisplayPath 纯函数口径', () => {
    const home = path.resolve('C:/home/u');
    assert.deepEqual(resolveOvcliConfPath({ home, env: {} }), {
      path: path.join(home, '.openviking', 'ovcli.conf'),
      displayPath: '~/.openviking/ovcli.conf',
      source: 'default',
    });
    assert.equal(formatDisplayPath(path.join(home, 'a', 'b'), home), '~/a/b');
    assert.equal(formatDisplayPath('C:/other/x', home), path.resolve('C:/other/x'));
  });
});

// ---------------------------------------------------------------------------
// S：读视图状态机
// ---------------------------------------------------------------------------

describe('S 读视图状态机（GET 永不 500 / 永不写）', () => {
  it('S1 文件不存在 → missing、knobs null、不创建文件', () => {
    const ctx = setup(undefined, { createDir: false });
    const view = facadeFor(ctx).view();
    assert.equal(view.available, false);
    assert.equal(view.reason, 'missing');
    assert.equal(view.knobs, null);
    assert.equal(view.readOnly, null);
    assert.equal(view.queryAccess, null);
    assert.equal(view.exists, false);
    assert.equal(existsSync(ctx.conf), false);
    assert.equal(existsSync(path.dirname(ctx.conf)), false, 'GET 不得创建目录');
  });

  it('S2 坏 JSON → invalid-json 且不抛', () => {
    const ctx = setup('{ "plugin": { "dsh": ');
    const view = facadeFor(ctx).view();
    assert.equal(view.available, false);
    assert.equal(view.reason, 'invalid-json');
    assert.equal(view.knobs, null);
    assert.match(view.warnings.join(' | '), /未做任何修改/);
  });

  it('S3 根是数组 → invalid-json', () => {
    const ctx = setup('[1,2,3]');
    const view = facadeFor(ctx).view();
    assert.equal(view.available, false);
    assert.equal(view.reason, 'invalid-json');
  });

  it('S4 plugin 非对象（字符串）→ invalid-shape', () => {
    const ctx = setup('{"plugin":"x"}');
    const view = facadeFor(ctx).view();
    assert.equal(view.available, false);
    assert.equal(view.reason, 'invalid-shape');
    assert.match(view.warnings.join(' | '), /plugin 不是对象/);
  });

  it('S5 plugin.dsh 为数组 → invalid-shape；为 null → 当缺省 + warning', () => {
    const bad = setup('{"plugin":{"dsh":[]}}');
    assert.equal(facadeFor(bad).view().reason, 'invalid-shape');
    const nil = setup('{"plugin":{"dsh":null}}');
    const view = facadeFor(nil).view();
    assert.equal(view.available, true);
    assert.equal(view.warnings.some((line) => line.includes('plugin.dsh 为 null')), true, view.warnings.join(' | '));
  });

  it('S6 无 plugin → 四键默认、source=default、queryAccess=on', () => {
    const ctx = setup('{"account":"a"}');
    const view = facadeFor(ctx).view();
    assert.equal(view.available, true);
    assert.equal(view.queryAccess, 'on');
    for (const key of QUERY_KNOBS) assert.equal(view.knobs?.[key].source, 'default');
    assert.equal(view.knobs?.mcpEnabled.value, true);
  });

  it('S7 只有共享 plugin 标量 → source=plugin', () => {
    const ctx = setup(`{"plugin":${JSON.stringify(OFF_VALUES)}}`);
    const view = facadeFor(ctx).view();
    assert.equal(view.queryAccess, 'off');
    for (const key of QUERY_KNOBS) {
      assert.equal(view.knobs?.[key].source, 'plugin', key);
      assert.equal(view.knobs?.[key].value, OFF_VALUES[key], key);
    }
  });

  it('S8 只有 plugin.dsh → source=plugin.dsh', () => {
    const ctx = setup(`{"plugin":{"dsh":${JSON.stringify(OFF_VALUES)}}}`);
    const view = facadeFor(ctx).view();
    for (const key of QUERY_KNOBS) assert.equal(view.knobs?.[key].source, 'plugin.dsh', key);
  });

  it('S9 两层都有 → plugin.dsh 赢', () => {
    const ctx = setup(`{"plugin":{"mcpEnabled":true,"autoRecall":true,"noAutoInject":false,`
      + `"sessionHistoryPointer":true,"dsh":{"mcpEnabled":false,"autoRecall":false,`
      + '"noAutoInject":true,"sessionHistoryPointer":false}}}');
    const view = facadeFor(ctx).view();
    assert.equal(view.queryAccess, 'off');
    assert.equal(view.knobs?.mcpEnabled.source, 'plugin.dsh');
    assert.equal(view.knobs?.mcpEnabled.value, false);
  });

  it('S10 字符串布尔归一；垃圾值回落默认 + warning', () => {
    const ctx = setup('{"plugin":{"dsh":{"mcpEnabled":"false","autoRecall":"maybe"}}}');
    const view = facadeFor(ctx).view();
    assert.equal(view.knobs?.mcpEnabled.value, false);
    assert.equal(view.knobs?.autoRecall.value, true, '垃圾值应回落默认 true');
    assert.equal(view.warnings.some((line) => line.includes('autoRecall') && line.includes('无法解析')), true,
      view.warnings.join(' | '));
  });

  it('S11 queryAccess 派生 on/off/mixed', () => {
    const on = setup('{"plugin":{"dsh":{"mcpEnabled":true,"autoRecall":true,"noAutoInject":false,"sessionHistoryPointer":true}}}');
    assert.equal(facadeFor(on).view().queryAccess, 'on');
    const off = setup(`{"plugin":{"dsh":${JSON.stringify(OFF_VALUES)}}}`);
    assert.equal(facadeFor(off).view().queryAccess, 'off');
    const mixed = setup('{"plugin":{"dsh":{"mcpEnabled":false}}}');
    assert.equal(facadeFor(mixed).view().queryAccess, 'mixed');
  });

  it('S12 enabled/autoCapture 只读视图正确（两层）', () => {
    const ctx = setup('{"plugin":{"enabled":false,"autoCapture":"true","dsh":{"enabled":true}}}');
    const view = facadeFor(ctx).view();
    assert.equal(view.readOnly?.enabled.value, true);
    assert.equal(view.readOnly?.enabled.source, 'plugin.dsh');
    assert.equal(view.readOnly?.autoCapture.value, true);
    assert.equal(view.readOnly?.autoCapture.source, 'plugin');
  });

  it('S13 备份列表：只认合法时间戳、按 mtime 升序、展示路径折叠 home', () => {
    const ctx = setup(CANONICAL);
    const dir = path.dirname(ctx.conf);
    writeFileSync(path.join(dir, `ovcli.conf.bak-${STAMP}`), CANONICAL);
    writeFileSync(path.join(dir, `ovcli.conf.bak-${STAMP}-2`), CANONICAL);
    writeFileSync(path.join(dir, 'ovcli.conf.bak-not-a-stamp'), CANONICAL);
    writeFileSync(path.join(dir, 'other.conf.bak-20260101000000'), CANONICAL);
    const view = facadeFor(ctx).view();
    assert.deepEqual(view.backups.map((item) => item.name), [
      `ovcli.conf.bak-${STAMP}`,
      `ovcli.conf.bak-${STAMP}-2`,
    ]);
    assert.equal(view.backups[0]?.displayPath, `~/.openviking/ovcli.conf.bak-${STAMP}`);
  });

  it('S14 视图固定带「文件层解析值」说明且不含任何凭据', () => {
    const ctx = setup(CANONICAL);
    const view = facadeFor(ctx).view();
    assert.equal(view.warnings.some((line) => line.includes('文件层解析值')), true);
    const serialized = JSON.stringify(view);
    assertNoCanary(serialized);
    assert.equal(serialized.includes('"account"'), false);
  });

  it('S15 未安装插件 → installed:false + note（只读探测）', () => {
    const ctx = setup(CANONICAL);
    const dshHome = path.join(ctx.dir, '.dsh');
    mkdirSync(path.join(dshHome, 'profiles', 'desktop'), { recursive: true });
    writeFileSync(path.join(dshHome, 'profiles', 'desktop', 'package.json'), '{ "dsh": {} }');
    const view = facadeFor(ctx, { dshHome }).view();
    assert.equal(view.plugin.installed, false);
    assert.equal(typeof view.plugin.note, 'string');
  });

  it('S16 插件探测：bundles 含插件 → installed + version 从 node_modules 读', () => {
    const ctx = setup(CANONICAL);
    const dshHome = path.join(ctx.dir, '.dsh');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      path.join(profileDir, 'package.json'),
      JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@openviking/dsh-memory-plugin'] } } }),
    );
    const pkgDir = path.join(dshHome, 'node_modules', '@openviking', 'dsh-memory-plugin');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@openviking/dsh-memory-plugin', version: '9.9.9' }));
    const view = facadeFor(ctx, { dshHome }).view();
    assert.equal(view.plugin.installed, true);
    assert.deepEqual(view.plugin.profiles, ['desktop']);
    assert.equal(view.plugin.version, '9.9.9');
  });
});

// ---------------------------------------------------------------------------
// D：changedLeafPaths 纯函数
// ---------------------------------------------------------------------------

describe('D changedLeafPaths', () => {
  it('D1 标量/加键/删键/嵌套/数组/等值 → 精确路径', () => {
    assert.deepEqual(changedLeafPaths({ a: 1 }, { a: 2 }), ['a']);
    assert.deepEqual(changedLeafPaths({ a: 1 }, { a: 1, b: 2 }), ['b']);
    assert.deepEqual(changedLeafPaths({ a: 1, b: 2 }, { a: 1 }), ['b']);
    assert.deepEqual(changedLeafPaths({ a: { b: { c: 1 } } }, { a: { b: { c: 2 } } }), ['a.b.c']);
    assert.deepEqual(changedLeafPaths({ list: [1, 2] }, { list: [2, 1] }), ['list']);
    assert.deepEqual(changedLeafPaths({ a: 1, b: { c: 'x' } }, { a: 1, b: { c: 'x' } }), []);
  });

  it('D2 plugin.dsh 从无到有 → 逐键 4 条路径（白名单可逐条核对）', () => {
    const before = { plugin: {} };
    const after = { plugin: { dsh: { ...OFF_VALUES } } };
    assert.deepEqual(changedLeafPaths(before, after), [
      'plugin.dsh.autoRecall',
      'plugin.dsh.mcpEnabled',
      'plugin.dsh.noAutoInject',
      'plugin.dsh.sessionHistoryPointer',
    ]);
  });

  it('D3 数组重排被识别（数组视为叶子）', () => {
    assert.deepEqual(changedLeafPaths({ a: [1, 2, 3] }, { a: [3, 2, 1] }), ['a']);
    assert.deepEqual(changedLeafPaths({ a: [1] }, { a: [1, 2] }), ['a']);
  });

  it('D4 深度相等返回 []（含嵌套空对象）', () => {
    assert.deepEqual(changedLeafPaths({ a: { b: [] } }, { a: { b: [] } }), []);
    assert.deepEqual(changedLeafPaths({}, {}), []);
  });

  it('D5 白名单谓词：只放行 plugin.dsh 的四键，其余一律算越界', () => {
    const before = { plugin: { enabled: true, dsh: { mcpEnabled: true } } };
    // 只改白名单内四键 → 空
    assert.deepEqual(
      whitelistViolations(before, { plugin: { enabled: true, dsh: { mcpEnabled: false, autoRecall: false, noAutoInject: true, sessionHistoryPointer: false } } }),
      [],
    );
    // dsh 里多写一个键 → 越界（即便写入路径只写四键，谓词也必须拦住）
    assert.deepEqual(
      whitelistViolations(before, { plugin: { enabled: true, dsh: { mcpEnabled: false, extra: 1 } } }),
      ['plugin.dsh.extra'],
    );
    // 采集键被改 → 越界
    assert.deepEqual(
      whitelistViolations(before, { plugin: { enabled: false, dsh: { mcpEnabled: true } } }),
      ['plugin.enabled'],
    );
    // 顶层字段变化 → 越界
    assert.deepEqual(whitelistViolations({ a: 1 }, { a: 2 }), ['a']);
  });
});

// ---------------------------------------------------------------------------
// A：apply 成功路径
// ---------------------------------------------------------------------------

describe('A apply 成功路径', () => {
  it('A1 空文件 → off：新建 plugin.dsh 四键、changed 4 条、restartRequired', async () => {
    const ctx = setup('{}\n');
    const result = await facadeFor(ctx).apply({ queryAccess: 'off' });
    assert.equal(result.applied, true);
    assert.equal(result.noop, false);
    assert.equal(result.queryAccess, 'off');
    assert.equal(result.changed.length, 4);
    assert.deepEqual(result.changed, QUERY_KNOBS.map((key) => `plugin.dsh.${key}`));
    assert.equal(result.restartRequired, true);
    assert.equal(typeof result.backupPath, 'string');
    const saved = JSON.parse(readFileSync(ctx.conf, 'utf8')) as { plugin: { dsh: Record<string, boolean> } };
    for (const key of QUERY_KNOBS) assert.equal(saved.plugin.dsh[key], OFF_VALUES[key], key);
  });

  it('A2 on → off → on 往返，最终文本等于 canonical 黄金文本', async () => {
    const ctx = setup(CANONICAL);
    const facade = facadeFor(ctx);
    await facade.apply({ queryAccess: 'off' });
    assert.equal(readFileSync(ctx.conf, 'utf8'), OFF_PINNED, 'off 后的整文件文本应逐字等于黄金文本');
    await facade.apply({ queryAccess: 'on' });
    assert.equal(readFileSync(ctx.conf, 'utf8'), ON_PINNED, 'on 后的整文件文本应逐字等于黄金文本');
  });

  it('A3 noop：连续两次 off，第二次不写盘、不备份、digest 不变', async () => {
    const ctx = setup(CANONICAL);
    const facade = facadeFor(ctx);
    const first = await facade.apply({ queryAccess: 'off' });
    const bytes = readFileSync(ctx.conf);
    const digest = digestOf(bytes.toString('utf8'));
    const backups = backupsOf(ctx);
    const mtime = statSync(ctx.conf).mtimeMs;
    const second = await facade.apply({ queryAccess: 'off' });
    assert.equal(second.noop, true);
    assert.equal(second.changed.length, 0);
    assert.equal(second.digest, digest);
    assert.equal(second.backupPath, undefined);
    assert.deepEqual(readFileSync(ctx.conf), bytes, 'noop 不得改写文件');
    assert.deepEqual(backupsOf(ctx), backups, 'noop 不得新增备份');
    assert.equal(statSync(ctx.conf).mtimeMs, mtime);
    assert.equal(first.noop, false);
  });

  it('A4 备份内容 = 写前原文，名字为 ovcli.conf.bak-<UTC14>', async () => {
    const ctx = setup(CANONICAL);
    const result = await facadeFor(ctx).apply({ queryAccess: 'off' });
    assert.ok(result.backupPath);
    assert.equal(path.basename(result.backupPath), `ovcli.conf.bak-${STAMP}`);
    assert.equal(readFileSync(result.backupPath, 'utf8'), CANONICAL);
  });

  it('A5 同秒两次备份 → -2 后缀，两份都保留', async () => {
    const ctx = setup(CANONICAL);
    const facade = facadeFor(ctx);
    const first = await facade.apply({ queryAccess: 'off' });
    const second = await facade.apply({ queryAccess: 'on' });
    assert.equal(path.basename(first.backupPath ?? ''), `ovcli.conf.bak-${STAMP}`);
    assert.equal(path.basename(second.backupPath ?? ''), `ovcli.conf.bak-${STAMP}-2`);
    assert.deepEqual(backupsOf(ctx), [`ovcli.conf.bak-${STAMP}`, `ovcli.conf.bak-${STAMP}-2`]);
    assert.equal(readFileSync(second.backupPath ?? '', 'utf8'), OFF_PINNED);
  });

  it('A6 plugin.enabled/autoCapture 与 plugin.dsh.enabled/autoCapture 写前写后不变', async () => {
    const ctx = setup(CANONICAL);
    await facadeFor(ctx).apply({ queryAccess: 'off' });
    const saved = JSON.parse(readFileSync(ctx.conf, 'utf8')) as {
      plugin: { enabled: unknown; autoCapture: unknown; dsh: Record<string, unknown> };
    };
    assert.equal(saved.plugin.enabled, true);
    assert.equal(saved.plugin.autoCapture, true);
    assert.equal(saved.plugin.dsh.enabled, true);
    assert.equal(saved.plugin.dsh.autoCapture, true);
    assert.equal(saved.plugin.dsh.mcpEnabled, false);
  });

  it('A7 未知键全保留（plugin 其它段 / 顶层连接字段）', async () => {
    const ctx = setup(`{
  "account": "${CANARY_ACC}",
  "user": "${CANARY_USER}",
  "url": "https://ov.example.test",
  "api_key": "${CANARY_KEY}",
  "plugin": {
    "recallLimit": 7,
    "opencode": { "mcpEnabled": false, "note": "keep" },
    "dsh": { "autoCapture": true }
  }
}
`);
    await facadeFor(ctx).apply({ queryAccess: 'off' });
    const saved = JSON.parse(readFileSync(ctx.conf, 'utf8')) as Record<string, any>;
    assert.equal(saved.account, CANARY_ACC);
    assert.equal(saved.user, CANARY_USER);
    assert.equal(saved.url, 'https://ov.example.test');
    assert.equal(saved.api_key, CANARY_KEY);
    assert.equal(saved.plugin.recallLimit, 7);
    assert.deepEqual(saved.plugin.opencode, { mcpEnabled: false, note: 'keep' });
    assert.equal(saved.plugin.dsh.autoCapture, true);
    assert.equal(saved.plugin.dsh.mcpEnabled, false);
  });

  it('A8 plugin.dsh 里多余键保留，写入只动四键', async () => {
    const ctx = setup(`{"plugin":{"dsh":{"custom":"x","autoRecall":true}}}`);
    const result = await facadeFor(ctx).apply({ queryAccess: 'off' });
    const saved = JSON.parse(readFileSync(ctx.conf, 'utf8')) as { plugin: { dsh: Record<string, unknown> } };
    assert.equal(saved.plugin.dsh.custom, 'x');
    assert.equal(saved.plugin.dsh.autoRecall, false);
    assert.deepEqual(result.changed.sort(), [
      'plugin.dsh.autoRecall',
      'plugin.dsh.mcpEnabled',
      'plugin.dsh.noAutoInject',
      'plugin.dsh.sessionHistoryPointer',
    ].sort());
  });

  it('A9 字符串 enabled 不被归一化重写（值/类型/层都不变）', async () => {
    const ctx = setup('{"plugin":{"enabled":"true","dsh":{"autoCapture":"0"}}}');
    await facadeFor(ctx).apply({ queryAccess: 'off' });
    const saved = JSON.parse(readFileSync(ctx.conf, 'utf8')) as { plugin: { enabled: unknown; dsh: Record<string, unknown> } };
    assert.equal(saved.plugin.enabled, 'true');
    assert.equal(typeof saved.plugin.enabled, 'string');
    assert.equal(saved.plugin.dsh.autoCapture, '0');
  });

  it('A10 共享 plugin 继承值 → 写入时 pin 到 plugin.dsh（共享层不动）', async () => {
    const ctx = setup('{"plugin":{"noAutoInject":true}}');
    const before = await facadeFor(ctx).view();
    assert.equal(before.knobs?.noAutoInject.source, 'plugin');
    await facadeFor(ctx).apply({ queryAccess: 'on' });
    const saved = JSON.parse(readFileSync(ctx.conf, 'utf8')) as {
      plugin: { noAutoInject: unknown; dsh: Record<string, unknown> };
    };
    assert.equal(saved.plugin.noAutoInject, true, '共享层不得被改写');
    assert.equal(saved.plugin.dsh.noAutoInject, false, 'dsh 层应 pin 为 on 真值');
    const after = await facadeFor(ctx).view();
    assert.equal(after.knobs?.noAutoInject.source, 'plugin.dsh');
    assert.equal(after.knobs?.noAutoInject.value, false);
  });

  it('A11 返回的 view 与再次 GET 一致', async () => {
    const ctx = setup(CANONICAL);
    const facade = facadeFor(ctx);
    const result = await facade.apply({ queryAccess: 'off' });
    assert.deepEqual(result.view, facade.view());
  });

  it('A12 输入校验：非法 queryAccess/未知键/非法 digest → EINVALID 且文件未动', async () => {    const ctx = setup(CANONICAL);
    const facade = facadeFor(ctx);
    const cases: Array<Record<string, unknown>> = [
      {},
      { queryAccess: 'ON' },
      { queryAccess: 1 },
      { queryAccess: 'off', extra: true },
      { queryAccess: 'off', expectedDigest: 'ZZZ' },
    ];
    for (const input of cases) {
      const err = await expectError(
        () => facade.apply(input as { queryAccess: unknown }),
        'EINVALID',
      );
      assert.ok(err.fields.length > 0, `应带字段级错误：${JSON.stringify(input)}`);
      assert.equal(readFileSync(ctx.conf, 'utf8'), CANONICAL, '非法输入不得写盘');
    }
    assert.deepEqual(backupsOf(ctx), [], '非法输入不得产生备份');
  });

  it('A13 plugin 为 null → 按缺省处理，apply 写成对象（白名单不误拒）', async () => {
    const ctx = setup('{"plugin":null}');
    const view = facadeFor(ctx).view();
    assert.equal(view.available, true, 'plugin:null 应视为缺省而不是形状非法');
    const result = await facadeFor(ctx).apply({ queryAccess: 'off' });
    assert.equal(result.changed.length, 4);
    const saved = JSON.parse(readFileSync(ctx.conf, 'utf8')) as { plugin: { dsh: Record<string, boolean> } };
    for (const key of QUERY_KNOBS) assert.equal(saved.plugin.dsh[key], OFF_VALUES[key], key);
  });
});

// ---------------------------------------------------------------------------
// F：失败注入
// ---------------------------------------------------------------------------

describe('F 失败路径', () => {
  it('F1 文件缺失 → EUNAVAILABLE，不创建文件/目录', async () => {
    const ctx = setup(undefined, { createDir: false });
    const err = await expectError(() => facadeFor(ctx).apply({ queryAccess: 'off' }), 'EUNAVAILABLE');
    assert.match(err.message, /不会创建/);
    assert.equal(existsSync(ctx.conf), false);
    assert.equal(existsSync(path.dirname(ctx.conf)), false);
  });

  it('F2 读失败（EACCES）→ EUNAVAILABLE，不写', async () => {
    const ctx = setup(CANONICAL);
    const facade = facadeFor(ctx, { fs: faultyFs({ readText: { errno: 'EACCES', times: 1 } }) });
    const err = await expectError(() => facade.apply({ queryAccess: 'off' }), 'EUNAVAILABLE');
    assert.match(err.message, /EACCES/);
    assert.equal(readFileSync(ctx.conf, 'utf8'), CANONICAL);
    assert.deepEqual(backupsOf(ctx), []);
  });

  it('F3 digest 不匹配 → ECONFLICT，文件与备份均未动', async () => {
    const ctx = setup(CANONICAL);
    const err = await expectError(
      () => facadeFor(ctx).apply({ queryAccess: 'off', expectedDigest: '0'.repeat(16) }),
      'ECONFLICT',
    );
    assert.match(err.message, /已被其它程序修改/);
    assert.equal(readFileSync(ctx.conf, 'utf8'), CANONICAL);
    assert.deepEqual(backupsOf(ctx), []);
  });

  it('F4 坏 JSON → ECONFLICT，文件未动', async () => {
    const ctx = setup('{ not json');
    const err = await expectError(() => facadeFor(ctx).apply({ queryAccess: 'off' }), 'ECONFLICT');
    assert.match(err.message, /未做任何修改/);
    assert.equal(readFileSync(ctx.conf, 'utf8'), '{ not json');
  });

  it('F5 备份失败（open wx EIO）→ EBACKUP，文件未动', async () => {
    const ctx = setup(CANONICAL);
    const facade = facadeFor(ctx, { fs: faultyFs({ open: { errno: 'EIO', times: 1 } }) });
    const err = await expectError(() => facade.apply({ queryAccess: 'off' }), 'EBACKUP');
    assert.match(err.message, /备份/);
    assert.equal(readFileSync(ctx.conf, 'utf8'), CANONICAL);
    assert.deepEqual(backupsOf(ctx), []);
  });

  it('F6 rename 连续 EPERM → EWRITE，目标仍是旧字节且 tmp 已清', async () => {
    const ctx = setup(CANONICAL);
    const timers = fakeTimers(AT);
    const facade = facadeFor(ctx, { fs: faultyFs({ rename: { errno: 'EPERM', times: 4 } }), timers });
    const err = await expectError(() => facade.apply({ queryAccess: 'off' }), 'EWRITE');
    assert.match(err.message, /无法原子写入/);
    assert.equal(readFileSync(ctx.conf, 'utf8'), CANONICAL);
    assert.deepEqual(tmpFilesOf(ctx), [], '临时文件必须被清理');
    assert.equal(timers.sleeps.length, 3, 'EPERM 应按 25/50/100ms 重试三次');
  });

  it('F7 写盘 ENOSPC → EWRITE，文件旧、tmp 清', async () => {
    const ctx = setup(CANONICAL);
    // 第 1 次 write 是备份，第 2 次是目标文件。
    const facade = facadeFor(ctx, { fs: faultyFs({ write: { errno: 'ENOSPC', at: 2 } }) });
    const err = await expectError(() => facade.apply({ queryAccess: 'off' }), 'EWRITE');
    assert.match(err.message, /ENOSPC/);
    assert.equal(readFileSync(ctx.conf, 'utf8'), CANONICAL);
    assert.deepEqual(tmpFilesOf(ctx), []);
    assert.equal(backupsOf(ctx).length, 1, '备份已创建（失败提示里应给备份名）');
  });

  it('F8 读回被篡改 → 回滚为原字节 + EWRITE{rolledBack:true} + backupPath', async () => {
    const ctx = setup(CANONICAL);
    let reads = 0;
    const tampered: FileOps = {
      ...nodeFileOps,
      readText: (file: string) => {
        const text = nodeFileOps.readText(file);
        if (file !== ctx.conf) return text;
        reads += 1;
        return reads === 2 ? '{"tampered":true}' : text;
      },
    };
    const facade = facadeFor(ctx, { fs: tampered });
    const err = await expectError(() => facade.apply({ queryAccess: 'off' }), 'EWRITE');
    assert.equal(err.rolledBack, true);
    assert.equal(typeof err.backupPath, 'string');
    assert.equal(readFileSync(ctx.conf, 'utf8'), CANONICAL, '必须回滚到原字节');
  });
});

// ---------------------------------------------------------------------------
// R：restore
// ---------------------------------------------------------------------------

describe('R restore', () => {
  async function primed(): Promise<{ ctx: Ctx; backupName: string; backupPath: string }> {
    const ctx = setup(CANONICAL);
    const result = await facadeFor(ctx).apply({ queryAccess: 'off' });
    const backupPath = result.backupPath ?? '';
    return { ctx, backupName: path.basename(backupPath), backupPath };
  }

  it('R1 恢复备份 → 文件字节 = 备份字节，restoredFrom 正确', async () => {
    const { ctx, backupName } = await primed();
    const result = await facadeFor(ctx).restore({ name: backupName });
    assert.equal(result.restoredFrom, backupName);
    assert.equal(readFileSync(ctx.conf, 'utf8'), CANONICAL);
    assert.equal(result.applied, true);
    assert.equal(result.restartRequired, true);
  });

  it('R2 恢复前自动备份当前状态（内容 = 恢复前原文）', async () => {
    const { ctx, backupName } = await primed();
    const beforeText = readFileSync(ctx.conf, 'utf8');
    const result = await facadeFor(ctx).restore({ name: backupName });
    assert.ok(result.backupPath);
    assert.equal(readFileSync(result.backupPath ?? '', 'utf8'), beforeText);
    assert.equal(backupsOf(ctx).length, 2, '恢复本身也应可再恢复');
  });

  it('R3 非法名（穿越/绝对/其它文件/错时间戳）→ ERESTORE，无写', async () => {
    const { ctx, backupName } = await primed();
    const bytes = readFileSync(ctx.conf);
    const badNames = [
      `../${backupName}`,
      path.resolve(path.dirname(ctx.conf), backupName),
      'other.conf.bak-20261209104500',
      'ovcli.conf.bak-2026',
      '',
    ];
    for (const name of badNames) {
      await expectError(() => facadeFor(ctx).restore({ name }), 'ERESTORE');
      assert.deepEqual(readFileSync(ctx.conf), bytes, `非法名不得写盘：${name}`);
    }
  });

  it('R4 备份不存在 → ERESTORE', async () => {
    const ctx = setup(CANONICAL);
    const err = await expectError(
      () => facadeFor(ctx).restore({ name: 'ovcli.conf.bak-20200101000000' }),
      'ERESTORE',
    );
    assert.match(err.message, /未找到备份/);
    assert.equal(readFileSync(ctx.conf, 'utf8'), CANONICAL);
  });

  it('R5 备份是坏 JSON → ERESTORE，无写', async () => {
    const ctx = setup(CANONICAL);
    const name = `ovcli.conf.bak-${STAMP}`;
    writeFileSync(path.join(path.dirname(ctx.conf), name), '{ broken');
    const err = await expectError(() => facadeFor(ctx).restore({ name }), 'ERESTORE');
    assert.match(err.message, /不是合法 JSON/);
    assert.equal(readFileSync(ctx.conf, 'utf8'), CANONICAL);
  });

  it('R6 恢复后 view.queryAccess 回到备份时点', async () => {
    const { ctx, backupName } = await primed();
    assert.equal(facadeFor(ctx).view().queryAccess, 'off');
    await facadeFor(ctx).restore({ name: backupName });
    assert.equal(facadeFor(ctx).view().queryAccess, 'on', '备份时点是默认（查询全开）');
  });

  it('R7 失败/恢复路径的 message 与 view JSON 都不含凭据', async () => {
    const ctx = setup(CANONICAL);
    const collected: string[] = [JSON.stringify(facadeFor(ctx).view())];
    for (const work of [
      () => facadeFor(ctx).apply({ queryAccess: 'off', expectedDigest: '0'.repeat(16) }),
      () => facadeFor(ctx, { fs: faultyFs({ write: { errno: 'ENOSPC', at: 2 } }) }).apply({ queryAccess: 'off' }),
      () => facadeFor(ctx).restore({ name: 'ovcli.conf.bak-20200101000000' }),
    ]) {
      try {
        await work();
      } catch (err) {
        collected.push((err as Error).message);
        collected.push(JSON.stringify((err as SettingsError).details ?? {}));
      }
    }
    const result = await facadeFor(ctx).apply({ queryAccess: 'off' });
    collected.push(JSON.stringify(result));
    const joined = collected.join('\n');
    assertNoCanary(joined);
  });

  it('R8 当前文件坏 JSON → 允许恢复备份（补救路径；先备份坏字节）', async () => {
    const ctx = setup(CANONICAL);
    const applied = await facadeFor(ctx).apply({ queryAccess: 'off' });
    const backupName = path.basename(applied.backupPath ?? '');
    // 故意把当前文件写坏（模拟用户/编辑器截断）
    writeFileSync(ctx.conf, '{ broken');
    const result = await facadeFor(ctx).restore({ name: backupName });
    assert.equal(result.restoredFrom, backupName);
    assert.equal(readFileSync(ctx.conf, 'utf8'), CANONICAL, '恢复的是备份原文（含连接字段）');
    // 恢复前那份"坏字节"也应被备份下来（可再回退）
    assert.equal(readFileSync(result.backupPath ?? '', 'utf8'), '{ broken');
  });

  it('R9 备份会改变采集键 → ERESTORE 且不写盘（采集恒定，F2）', async () => {
    const ctx = setup(`{
  "plugin": {
    "enabled": true,
    "autoCapture": true,
    "dsh": { "enabled": true, "autoCapture": true }
  }
}
`);
    const applied = await facadeFor(ctx).apply({ queryAccess: 'off' });
    const backupName = path.basename(applied.backupPath ?? '');
    // 当前文件把采集关掉（备份里仍是 true）→ 恢复会改变采集 → 拒绝。
    // 注意：采集键按 `plugin.dsh` > `plugin` > 默认 解析，所以必须改 `plugin.dsh.enabled` 才真正生效。
    const drifted = `{
  "plugin": {
    "enabled": true,
    "autoCapture": true,
    "dsh": { "enabled": false, "autoCapture": true, "mcpEnabled": false, "autoRecall": false, "noAutoInject": true, "sessionHistoryPointer": false }
  }
}
`;
    writeFileSync(ctx.conf, drifted);
    const err = await expectError(() => facadeFor(ctx).restore({ name: backupName }), 'ERESTORE');
    assert.match(err.message, /采集/);
    assert.equal(readFileSync(ctx.conf, 'utf8'), drifted, '拒绝时不得写盘');
    assert.equal(backupsOf(ctx).length, 1, '拒绝时也不得新增备份');
  });
});

// ---------------------------------------------------------------------------
// 结构性证据：提示重启但不自动重启（p2-plan §8.3-5）
// ---------------------------------------------------------------------------

describe('静态约束', () => {
  it('模块源码不含 child_process / spawn( / exec(（重启只提示）', () => {
    const source = readFileSync(path.join(WORKSPACE_ROOT, 'src', 'settings', 'openviking-memory.ts'), 'utf8');
    for (const needle of ['child_process', 'spawn(', 'exec(']) {
      assert.equal(source.includes(needle), false, `不应出现 ${needle}`);
    }
  });
});
