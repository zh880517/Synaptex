/**
 * P2 补测（独立测试角色，只增不删）：三条开发用例未覆盖、但**生产路径可达**的行为。
 *
 * 缺口来源（P2 独立测试审计，见 `.tmp/m2/reports/p2-test.md` §6）：
 * 1. `restore()` 的 `expectedDigest` 乐观锁——页面 `onMemoryRestore()` 每次都带 digest，
 *    但既有 R1–R9 没有一处传 `expectedDigest`，409 分支与「正确 digest 放行」都无锁；
 * 2. `restore()` 在**当前文件缺失/不可读**时拒绝（`EUNAVAILABLE`，且不创建文件）——
 *    既有 R 组只覆盖「备份不存在」，没有覆盖「当前态不可用」；
 * 3. `apply()` 在 `plugin.dsh` 为 `null` 时写对象（白名单不得误拒）——既有 S5 只测视图，
 *    A13 只测 `plugin` 整体为 null。
 *
 * 安全边界：临时目录只经 `makeTempDir()`（`<repo>/.tmp/tests`）；路径/home/env 全部注入，
 * **不读写真实 `~/.openviking` / `~/.dsh`**。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createOpenVikingMemory } from '../src/settings/openviking-memory.js';
import type { OpenVikingMemoryDeps } from '../src/settings/openviking-memory.js';
import { SettingsError } from '../src/settings/errors.js';
import { faultyFs, fakeTimers } from './helpers/settings-fs.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const AT = new Date('2026-12-09T10:45:00Z');
const BACKUP_NAME = 'ovcli.conf.bak-20261209104500';

/** `plugin.dsh` 为 on 列：`apply({queryAccess:'off'})` 必然是真实写入（不是 noop）。 */
function fixtureText(): string {
  return JSON.stringify({
    account: 'acct-gap',
    plugin: {
      enabled: true,
      autoCapture: false,
      dsh: { mcpEnabled: true, autoRecall: true, noAutoInject: false, sessionHistoryPointer: true },
    },
  }, null, 2) + '\n';
}

function setup(text?: string): { dir: string; home: string; conf: string } {
  const dir = makeTempDir('ovm-gap-');
  const home = dir;
  const conf = path.join(home, 'ovcli.conf');
  if (text !== undefined) writeFileSync(conf, text);
  return { dir, home, conf };
}

function facadeFor(ctx: { home: string; conf: string }, extra: Partial<OpenVikingMemoryDeps> = {}) {
  return createOpenVikingMemory({
    confPath: ctx.conf,
    home: ctx.home,
    env: {},
    now: () => AT,
    timers: fakeTimers(AT),
    ...extra,
  });
}

async function expectCode(work: () => Promise<unknown>, code: string): Promise<SettingsError> {
  try {
    await work();
  } catch (err) {
    assert.ok(err instanceof SettingsError, `应为 SettingsError，实际：${String(err)}`);
    assert.equal(err.code, code, `错误码应为 ${code}，实际 ${err.code}：${err.message}`);
    return err;
  }
  assert.fail(`应抛出 ${code}`);
}

function backupsOf(conf: string): string[] {
  try {
    return readdirSync(path.dirname(conf)).filter((name) => name.includes('.bak-')).sort();
  } catch {
    return [];
  }
}

describe('P2 补测：restore 乐观锁 / 当前态不可用 / plugin.dsh=null', () => {
  it('G1 restore 的 expectedDigest：过期 → ECONFLICT 且不写盘；正确 → 逐字节恢复', async () => {
    const ctx = setup(fixtureText());
    try {
      const original = readFileSync(ctx.conf);
      const facade = facadeFor(ctx);
      const applied = await facade.apply({ queryAccess: 'off' });
      assert.equal(applied.noop, false, '前置：首次 apply 必须是真实写入');
      const backupName = path.basename(applied.backupPath ?? '');
      assert.equal(backupName, BACKUP_NAME);

      const before = readFileSync(ctx.conf);
      const backupsBefore = backupsOf(ctx.conf);
      // ① 过期 digest → 409，文件/备份都不动
      const stale = await expectCode(
        () => facade.restore({ name: backupName, expectedDigest: 'ffffffffffffffff' }),
        'ECONFLICT',
      );
      assert.match(stale.message, /digest 不一致/);
      assert.equal(readFileSync(ctx.conf).toString(), before.toString(), 'ECONFLICT 不得写盘');
      assert.deepEqual(backupsOf(ctx.conf), backupsBefore, 'ECONFLICT 不得新增备份');

      // ② 正确 digest → 成功，且字节等于写前原文
      const view = facade.view();
      assert.match(view.digest, /^[0-9a-f]{16}$/);
      const restored = await facade.restore({ name: backupName, expectedDigest: view.digest });
      assert.equal(restored.restoredFrom, backupName);
      assert.equal(readFileSync(ctx.conf).toString(), original.toString(), '恢复必须逐字节等于备份原文');
    } finally {
      cleanupTempDir(ctx.dir);
    }
  });

  it('G2 restore 当前文件缺失/不可读 → EUNAVAILABLE 且不创建文件', async () => {
    // ① 当前文件缺失（备份存在）→ 拒绝，且不创建当前文件
    const missing = setup();
    try {
      writeFileSync(path.join(missing.home, BACKUP_NAME), fixtureText());
      const facade = facadeFor(missing);
      const err = await expectCode(() => facade.restore({ name: BACKUP_NAME }), 'EUNAVAILABLE');
      assert.match(err.message, /未找到|不可用/);
      assert.equal(existsSync(missing.conf), false, 'restore 不得创建当前配置文件');
      // 正向对照：把当前文件补上后同一调用必须成功 —— 证明上面拒绝的原因是「当前态缺失」。
      // 采集键与备份一致（enabled:true / autoCapture:false），避免触发采集守卫而掩盖本用例要验的「当前态」守卫。
      writeFileSync(missing.conf,
        JSON.stringify({ plugin: { enabled: true, autoCapture: false } }, null, 2) + '\n');
      const control = await facade.restore({ name: BACKUP_NAME });
      assert.equal(control.restoredFrom, BACKUP_NAME);
      assert.equal(readFileSync(missing.conf).toString(), fixtureText(), '对照：文件存在时可恢复');
    } finally {
      cleanupTempDir(missing.dir);
    }

    // ② 当前文件存在但不可读（EACCES，只对当前路径注入）→ 拒绝，且不写盘
    const unreadable = setup(fixtureText());
    try {
      writeFileSync(path.join(unreadable.home, BACKUP_NAME), fixtureText());
      const before = readFileSync(unreadable.conf);
      const fs = faultyFs({ readText: { errno: 'EACCES', when: (file: string) => file === unreadable.conf } });
      const facade = facadeFor(unreadable, { fs });
      await expectCode(() => facade.restore({ name: BACKUP_NAME }), 'EUNAVAILABLE');
      assert.equal(readFileSync(unreadable.conf).toString(), before.toString(), '拒绝时不得写盘');
    } finally {
      cleanupTempDir(unreadable.dir);
    }
  });

  it('G3 apply 时 plugin.dsh 为 null → 写成对象，白名单不误拒，采集键与其它键不变', async () => {
    const text = JSON.stringify({
      account: 'acct-gap',
      plugin: { enabled: false, autoCapture: true, dsh: null, extra: { keep: 1 } },
      sessions: { keep: true },
    }, null, 2) + '\n';
    const ctx = setup(text);
    try {
      const facade = facadeFor(ctx);
      const view = facade.view();
      assert.equal(view.available, true, 'plugin.dsh=null 应视为缺省（可用）');
      assert.equal(view.queryAccess, 'on', '缺省四键 = on 列');

      const result = await facade.apply({ queryAccess: 'off' });
      assert.equal(result.noop, false);
      assert.deepEqual(result.changed, [
        'plugin.dsh.mcpEnabled',
        'plugin.dsh.autoRecall',
        'plugin.dsh.noAutoInject',
        'plugin.dsh.sessionHistoryPointer',
      ]);
      const saved = JSON.parse(readFileSync(ctx.conf, 'utf8'));
      assert.deepEqual(saved.plugin.dsh, {
        mcpEnabled: false, autoRecall: false, noAutoInject: true, sessionHistoryPointer: false,
      });
      assert.equal(saved.plugin.enabled, false, '采集键不得被改');
      assert.equal(saved.plugin.autoCapture, true, '采集键不得被改');
      assert.deepEqual(saved.plugin.extra, { keep: 1 }, 'plugin 其它键必须保留');
      assert.deepEqual(saved.sessions, { keep: true });
      assert.equal(saved.account, 'acct-gap');
    } finally {
      cleanupTempDir(ctx.dir);
    }
  });
});
