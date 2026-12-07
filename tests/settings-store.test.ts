/**
 * settings/config-store 真实文件行为测试：原子写、备份、清扫、列表、序列化。
 *
 * 断言口径：直接读写磁盘字节（不是「没抛错」）；失败注入走可注入 FileOps，
 * 不依赖「只读目录」（Windows 上 chmod 目录仍可写）。临时目录只用 makeTempDir（<repo>/.tmp/tests）。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  SettingsError,
  backupConfigFile,
  backupName,
  digestOf,
  listConfigBackups,
  nodeFileOps,
  readConfigDocument,
  serializeConfig,
  sweepStaleTempFiles,
  utcStamp,
  writeConfigAtomic,
} from '../src/settings/index.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { fakeTimers, faultyFs } from './helpers/settings-fs.js';

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function listDir(dir: string): string[] {
  return readdirSync(dir).sort();
}

test('writeConfigAtomic：首次写自动建目录、内容为 canonical JSON、目录内无残留临时文件', () => {
  const root = tempDir('settings-store-first-');
  try {
    const file = path.join(root, 'nested', 'config.json');
    const text = serializeConfig({ hello: 'world', n: 1 });
    writeConfigAtomic(file, text);
    assert.equal(existsSync(file), true, '目标文件应存在');
    assert.equal(readFileSync(file, 'utf8'), text, '写入内容应与传入文本逐字一致');
    const entries = listDir(path.dirname(file));
    assert.deepEqual(entries, ['config.json'], `目录内只应有目标文件，实际: ${entries.join(',')}`);
  } finally {
    cleanupTempDir(root);
  }
});

test('writeConfigAtomic：覆盖写替换旧内容且不留旧字节（除备份）', () => {
  const dir = tempDir('settings-store-overwrite-');
  try {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"v":1}\n', 'utf8');
    writeConfigAtomic(file, '{"v":2}\n');
    assert.equal(readFileSync(file, 'utf8'), '{"v":2}\n');
    assert.deepEqual(listDir(dir), ['config.json']);
  } finally {
    cleanupTempDir(dir);
  }
});

test('backupConfigFile：命名为 <file>.bak-<UTC yyyyMMddHHmmss>', () => {
  const dir = tempDir('settings-store-backup-name-');
  try {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"a":1}\n', 'utf8');
    const backup = backupConfigFile(file, '{"a":1}\n', {
      now: () => new Date('2026-12-07T17:21:00Z'),
    });
    assert.equal(path.basename(backup), 'config.json.bak-20261207172100');
    assert.equal(utcStamp(new Date('2026-12-07T17:21:00Z')), '20261207172100');
    assert.equal(backupName(file, new Date('2026-12-07T17:21:00Z'), 0), backup);
  } finally {
    cleanupTempDir(dir);
  }
});

test('backupConfigFile：同秒 3 次写得到 base/-2/-3，且各自字节等于各自旧版本', () => {
  const dir = tempDir('settings-store-backup-same-second-');
  try {
    const file = path.join(dir, 'config.json');
    const now = () => new Date('2026-12-07T17:21:00Z');
    const versions = ['{"v":1}\n', '{"v":2}\n', '{"v":3}\n'];
    const backups: string[] = [];
    for (const text of versions) {
      writeFileSync(file, text, 'utf8');
      backups.push(backupConfigFile(file, text, { now }));
    }
    assert.deepEqual(
      backups.map((item) => path.basename(item)),
      [
        'config.json.bak-20261207172100',
        'config.json.bak-20261207172100-2',
        'config.json.bak-20261207172100-3',
      ],
    );
    for (let index = 0; index < backups.length; index += 1) {
      assert.equal(readFileSync(backups[index] ?? '', 'utf8'), versions[index], `备份 ${index} 字节应等于写前内容`);
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('backupConfigFile：同秒冲突 100 次后第 101 次 EBACKUP，主文件不变、备份仍为 100 个', () => {
  const dir = tempDir('settings-store-backup-exhaust-');
  try {
    const file = path.join(dir, 'config.json');
    const now = () => new Date('2026-12-07T17:21:00Z');
    writeFileSync(file, '{"stable":true}\n', 'utf8');
    for (let index = 0; index < 100; index += 1) {
      backupConfigFile(file, `{"n":${index}}\n`, { now });
    }
    assert.equal(listConfigBackups(file).length, 100);
    assert.throws(
      () => backupConfigFile(file, '{"n":"overflow"}\n', { now }),
      (err: unknown) => {
        assert.equal(err instanceof SettingsError, true);
        assert.equal((err as SettingsError).code, 'EBACKUP');
        return true;
      },
    );
    assert.equal(readFileSync(file, 'utf8'), '{"stable":true}\n', '主文件不得被备份逻辑改写');
    assert.equal(listConfigBackups(file).length, 100, '失败的第 101 次不得产生备份');
  } finally {
    cleanupTempDir(dir);
  }
});

test('backupConfigFile：备份是写前原始字节（保留 4 空格缩进与无尾换行）', () => {
  const dir = tempDir('settings-store-backup-bytes-');
  try {
    const file = path.join(dir, 'config.json');
    const original = '{\n    "a": 1\n}';
    writeFileSync(file, original, 'utf8');
    const backup = backupConfigFile(file, original);
    assert.equal(readFileSync(backup, 'utf8'), original, '备份不得被 canonical 化');
    assert.equal(readFileSync(backup, 'utf8').endsWith('\n'), false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('writeConfigAtomic：rename 第 1 次 EPERM 后重试成功，无 tmp 残留、rename 调用 2 次', () => {
  const dir = tempDir('settings-store-rename-retry-');
  try {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"old":true}\n', 'utf8');
    const timers = fakeTimers();
    const fs = faultyFs({ rename: { errno: 'EPERM', at: 1 } });
    writeConfigAtomic(file, '{"new":true}\n', { fs, timers });
    assert.equal(readFileSync(file, 'utf8'), '{"new":true}\n');
    assert.equal(fs.callCount('rename'), 2, '应重试一次后成功');
    assert.deepEqual(timers.sleeps, [25], '应按首个重试间隔等待');
    assert.deepEqual(listDir(dir), ['config.json'], '不得残留临时文件');
    assert.deepEqual(listConfigBackups(file), [], '原子写本身不创建备份（备份属 service 层）');
  } finally {
    cleanupTempDir(dir);
  }
});

test('writeConfigAtomic：rename 恒失败 → EWRITE、主文件为旧字节、无 tmp、备份=旧字节、消息含已重试', () => {
  const dir = tempDir('settings-store-rename-fail-');
  try {
    const file = path.join(dir, 'config.json');
    const oldText = '{"old":true}\n';
    writeFileSync(file, oldText, 'utf8');
    const backup = backupConfigFile(file, oldText, { now: () => new Date('2026-12-07T17:21:00Z') });
    const timers = fakeTimers();
    const fs = faultyFs({ rename: { errno: 'EPERM' } });
    let caught: SettingsError | undefined;
    try {
      writeConfigAtomic(file, '{"new":true}\n', { fs, timers });
    } catch (err) {
      caught = err as SettingsError;
    }
    assert.equal(caught instanceof SettingsError, true);
    assert.equal(caught?.code, 'EWRITE');
    assert.match(caught?.message ?? '', /已重试 3 次/);
    assert.equal(fs.callCount('rename'), 4, '原始 1 次 + 3 次重试');
    assert.equal(readFileSync(file, 'utf8'), oldText, '主文件必须是旧内容（不得部分写）');
    assert.equal(readFileSync(backup, 'utf8'), oldText, '备份仍是旧内容');
    assert.deepEqual(listDir(dir), ['config.json', path.basename(backup)], '不得残留临时文件');
  } finally {
    cleanupTempDir(dir);
  }
});

test('writeConfigAtomic：write 阶段 ENOSPC → EWRITE、主文件不变、tmp 清理', () => {
  const dir = tempDir('settings-store-write-fail-');
  try {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"old":true}\n', 'utf8');
    const fs = faultyFs({ write: { errno: 'ENOSPC' } });
    assert.throws(
      () => writeConfigAtomic(file, '{"new":true}\n', { fs }),
      (err: unknown) => (err as SettingsError).code === 'EWRITE',
    );
    assert.equal(readFileSync(file, 'utf8'), '{"old":true}\n');
    assert.deepEqual(listDir(dir), ['config.json'], '失败后不得残留 .tmp-config-*');
    assert.deepEqual(listConfigBackups(file), [], '写失败不得产生备份（备份只在写前由 service 创建）');
  } finally {
    cleanupTempDir(dir);
  }
});

test('writeConfigAtomic：fsync 阶段 EIO → EWRITE、主文件不变、tmp 清理', () => {
  const dir = tempDir('settings-store-fsync-fail-');
  try {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"old":true}\n', 'utf8');
    const fs = faultyFs({ fsync: { errno: 'EIO' } });
    assert.throws(
      () => writeConfigAtomic(file, '{"new":true}\n', { fs }),
      (err: unknown) => (err as SettingsError).code === 'EWRITE',
    );
    assert.equal(readFileSync(file, 'utf8'), '{"old":true}\n');
    assert.deepEqual(listDir(dir), ['config.json']);
  } finally {
    cleanupTempDir(dir);
  }
});

test('readConfigDocument / writeConfigAtomic：文件不存在时 exists=false，写入后创建（无备份语义）', () => {
  const dir = tempDir('settings-store-missing-');
  try {
    const file = path.join(dir, 'config.json');
    const missing = readConfigDocument(file);
    assert.equal(missing.exists, false);
    assert.equal(missing.text, '');
    assert.deepEqual(missing.raw, {});
    assert.equal(missing.mtimeMs, null);
    assert.equal(digestOf(''), missing.digest, '不存在文件的摘要 = 空文本摘要');
    writeConfigAtomic(file, '{"created":true}\n');
    const present = readConfigDocument(file);
    assert.equal(present.exists, true);
    assert.equal(present.text, '{"created":true}\n');
    assert.deepEqual(present.raw, { created: true });
    assert.equal(typeof present.mtimeMs, 'number');
    assert.equal(present.sizeBytes, Buffer.byteLength('{"created":true}\n', 'utf8'));
    assert.deepEqual(listConfigBackups(file), [], '首次创建不产生备份');
  } finally {
    cleanupTempDir(dir);
  }
});

test('sweepStaleTempFiles：只删本前缀 + 死 pid，保留本进程/其它文件/子目录', () => {
  const dir = tempDir('settings-store-sweep-');
  try {
    const file = path.join(dir, 'config.json');
    const deadPid = 987_654;
    const dead = path.join(dir, `.tmp-config-${deadPid}-a1b2c3d4`);
    const mine = path.join(dir, `.tmp-config-${process.pid}-deadbeef`);
    const unrelated = path.join(dir, 'other.tmp');
    const backup = path.join(dir, 'config.json.bak-20261207172100');
    const subdir = path.join(dir, '.tmp-config-424242-subdir');
    for (const target of [file, dead, mine, unrelated, backup]) writeFileSync(target, 'x', 'utf8');
    mkdirSync(subdir);

    const removed = sweepStaleTempFiles(file, { isAlive: (pid) => pid === process.pid });
    assert.deepEqual(removed, [dead], `只应删除死 pid 的残留，实际: ${removed.join(',')}`);
    assert.equal(existsSync(dead), false);
    for (const kept of [file, mine, unrelated, backup, subdir]) {
      assert.equal(existsSync(kept), true, `不得删除: ${kept}`);
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('listConfigBackups：识别 config.json.bak-*、按 mtime 升序、忽略无关文件', () => {
  const dir = tempDir('settings-store-list-backups-');
  try {
    const file = path.join(dir, 'config.json');
    const first = path.join(dir, 'config.json.bak-20261207170000');
    const second = path.join(dir, 'config.json.bak-20261207171000');
    for (const target of [file, first, second, path.join(dir, 'config.json.tmp'), path.join(dir, 'x.bak-1')]) {
      writeFileSync(target, target, 'utf8');
    }
    utimesSync(first, new Date('2026-12-07T17:00:00Z'), new Date('2026-12-07T17:00:00Z'));
    utimesSync(second, new Date('2026-12-07T17:10:00Z'), new Date('2026-12-07T17:10:00Z'));
    const backups = listConfigBackups(file);
    assert.deepEqual(backups.map((item) => item.name), [
      'config.json.bak-20261207170000',
      'config.json.bak-20261207171000',
    ]);
    assert.equal(backups[0]?.path, first);
    assert.equal(typeof backups[0]?.size, 'number');
    assert.equal(typeof backups[0]?.mtimeMs, 'number');
  } finally {
    cleanupTempDir(dir);
  }
});

test('writeConfigAtomic：只在目标目录写，父目录不出现新文件', () => {
  const parent = tempDir('settings-store-scope-');
  try {
    const dir = path.join(parent, 'data');
    const file = path.join(dir, 'config.json');
    writeConfigAtomic(file, '{"a":1}\n');
    assert.deepEqual(listDir(parent), ['data'], '父目录只应有 data');
    assert.deepEqual(listDir(dir), ['config.json']);
  } finally {
    cleanupTempDir(parent);
  }
});

test('writeConfigAtomic：POSIX 上目标文件权限为 0o600（Windows 跳过）', { skip: process.platform === 'win32' }, () => {
  const dir = tempDir('settings-store-mode-');
  try {
    const file = path.join(dir, 'config.json');
    writeConfigAtomic(file, '{"a":1}\n');
    const mode = statSync(file).mode & 0o777;
    assert.equal(mode, 0o600, `权限应为 0o600，实际 0o${mode.toString(8)}`);
  } finally {
    cleanupTempDir(dir);
  }
});

test('serializeConfig / digestOf：2 空格缩进 + 尾换行；同文本摘要稳定且 16 hex', () => {
  const raw = { b: 2, a: { y: true, x: 1 } };
  const text = serializeConfig(raw);
  assert.equal(text, '{\n  "b": 2,\n  "a": {\n    "y": true,\n    "x": 1\n  }\n}\n');
  assert.deepEqual(Object.keys(JSON.parse(text) as Record<string, unknown>), ['b', 'a'], '保留键序');
  const digest = digestOf(text);
  assert.match(digest, /^[0-9a-f]{16}$/);
  assert.equal(digestOf(text), digest, '同文本摘要稳定');
  assert.notEqual(digestOf(`${text} `), digest, '不同文本摘要不同');
  assert.equal(digestOf(''), digestOf(''), '空文本摘要稳定');
});

test('errno 透传：备份 open 失败为 EBACKUP 且 message 含路径', () => {
  const dir = tempDir('settings-store-backup-open-fail-');
  try {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"a":1}\n', 'utf8');
    const fs = faultyFs({ open: { errno: 'EACCES', when: (target) => target.includes('.bak-') } });
    assert.throws(
      () => backupConfigFile(file, '{"a":1}\n', { fs }),
      (err: unknown) => {
        assert.equal((err as SettingsError).code, 'EBACKUP');
        assert.match((err as SettingsError).message, /\.bak-/);
        return true;
      },
    );
    assert.deepEqual(listDir(dir), ['config.json'], '备份失败不得影响主文件');
  } finally {
    cleanupTempDir(dir);
  }
});

test('readConfigDocument：JSON 语法错误给 parseError 且 raw 为空，不抛', () => {
  const dir = tempDir('settings-store-parse-error-');
  try {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{ not json', 'utf8');
    const document = readConfigDocument(file);
    assert.equal(document.exists, true);
    assert.match(document.parseError ?? '', /不是合法 JSON/);
    assert.deepEqual(document.raw, {});
    assert.equal(document.text, '{ not json');
  } finally {
    cleanupTempDir(dir);
  }
});

test('backupConfigFile：读回字节不一致 → EBACKUP，删除本次备份、主文件不变', () => {
  const dir = tempDir('settings-store-backup-readback-');
  try {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"a":1}\n', 'utf8');
    const fs = faultyFs({}, {
      ...nodeFileOps,
      // 模拟写入/落盘异常导致读回内容与写前原始字节不一致。
      readBytes: () => Buffer.from('{"tampered":true}\n', 'utf8'),
    });
    assert.throws(
      () => backupConfigFile(file, '{"a":1}\n', { fs }),
      (err: unknown) => {
        assert.equal(err instanceof SettingsError, true);
        assert.equal((err as SettingsError).code, 'EBACKUP');
        assert.match((err as SettingsError).message, /备份读回校验不一致/);
        return true;
      },
    );
    assert.equal(readFileSync(file, 'utf8'), '{"a":1}\n', '主文件不得被改动');
    assert.deepEqual(listDir(dir), ['config.json'], '不一致的本次备份必须被删除，不留半成品');
  } finally {
    cleanupTempDir(dir);
  }
});
