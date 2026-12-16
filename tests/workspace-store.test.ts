/**
 * T1 · 工作区映射存储/门面（plan.md §3.1 / 测试清单 T1 workspace-store）。
 * 全部离线：临时目录只用 tests/helpers/tmp.ts 的 makeTempDir/cleanupTempDir。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { SettingsError } from '../src/settings/errors.js';
import { digestOf, nodeFileOps, systemTimers } from '../src/settings/config-store.js';
import type { AppConfig } from '../src/types.js';
import { createWorkspacesSettings } from '../src/workspace/settings.js';
import {
  WorkspaceInputError,
  WorkspacesStore,
  WORKSPACES_VERSION,
  matchWorkspaceMapping,
  normalizeWorkspacePath,
  validateWorkspaceInput,
  type WorkspaceEntry,
} from '../src/workspace/store.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

function workspaceFile(dir: string): string {
  return path.join(dir, 'workspaces.json');
}

function withTemp<T>(prefix: string, run: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = makeTempDir(prefix);
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => cleanupTempDir(dir));
}

function configWithSources(ids: readonly string[]): AppConfig {
  const base = defaultConfig();
  return {
    ...base,
    sources: ids.map((id) => ({
      id,
      baseUrl: `http://127.0.0.1:1/${id}`,
      kbUri: `viking://kb/${id}`,
      project: id === 'global' ? 'p' : id,
      scope: id === 'global' ? 'global' as const : 'project' as const,
      enabled: true,
    })),
  };
}

describe('T1 workspace store：读取/视图', () => {
  it('缺失文件 → 空视图 + digestOf(\'\')，不写盘/不建目录', async () => {
    await withTemp('ws-store-missing-', (dir) => {
      const file = workspaceFile(dir);
      const store = new WorkspacesStore({ file });
      assert.deepEqual(store.view(), { version: WORKSPACES_VERSION, workspaces: [], digest: digestOf('') });
      assert.equal(existsSync(file), false, 'view 不得写盘');
      const nested = path.join(dir, 'missing-dir', 'workspaces.json');
      const nestedStore = new WorkspacesStore({ file: nested });
      assert.deepEqual(nestedStore.view().workspaces, []);
      assert.equal(existsSync(path.dirname(nested)), false, 'view 不得建目录');
    });
  });

  it('正常读取：digest = 原文摘要，条目 path 规范化展示', async () => {
    await withTemp('ws-store-read-', (dir) => {
      const file = workspaceFile(dir);
      const text = `${JSON.stringify({
        version: 1,
        workspaces: [
          { path: 'D:\\GitHub\\mlbb\\', group: 'mlbb' },
          { path: 'D:\\GitHub\\mlbb\\sub\\..\\x', group: 'sub' },
        ],
      }, null, 2)}\n`;
      writeFileSync(file, text, 'utf8');
      const logs: string[] = [];
      const store = new WorkspacesStore({ file, platform: 'win32', log: (line) => logs.push(line) });
      const view = store.view();
      assert.equal(view.version, 1);
      assert.equal(view.digest, digestOf(text));
      assert.deepEqual(view.workspaces, [
        { path: 'D:\\GitHub\\mlbb', group: 'mlbb' },
        { path: 'D:\\GitHub\\mlbb\\x', group: 'sub' },
      ]);
      assert.deepEqual(logs, []);
    });
  });

  it('坏 JSON / 非对象 / version≠1 / workspaces 非数组 → 空列表 + 警告（digest 仍对原文）', async () => {
    await withTemp('ws-store-corrupt-', (dir) => {
      const file = workspaceFile(dir);
      const texts = ['{not json', '[]', JSON.stringify({ version: 2, workspaces: [] }), JSON.stringify({ version: 1, workspaces: {} })];
      for (const text of texts) {
        writeFileSync(file, text, 'utf8');
        const logs: string[] = [];
        const store = new WorkspacesStore({ file, platform: 'linux', log: (line) => logs.push(line) });
        const view = store.view();
        assert.deepEqual(view.workspaces, []);
        assert.equal(view.version, 1);
        assert.equal(view.digest, digestOf(text), 'digest 必须按文件原文计算');
        assert.ok(logs.length >= 1, `应记录警告：${text}`);
      }
    });
  });

  it('非法条目/重复条目读取时忽略并警告（含 win32 大小写重复）', async () => {
    await withTemp('ws-store-invalid-entries-', (dir) => {
      const file = workspaceFile(dir);
      const text = JSON.stringify({
        version: 1,
        workspaces: [
          { path: 'C:\\Repo\\A', group: 'mlbb' },
          { path: 'c:\\repo\\a\\', group: 'dup' },
          { path: 'relative\\path', group: 'mlbb' },
          { path: '', group: 'mlbb' },
          { path: 'C:\\Repo\\B', group: '' },
          'bad',
          { path: 'C:\\Repo\\C', group: 'g', extra: true },
        ],
      });
      writeFileSync(file, text, 'utf8');
      const logs: string[] = [];
      const store = new WorkspacesStore({ file, platform: 'win32', log: (line) => logs.push(line) });
      const view = store.view();
      assert.deepEqual(view.workspaces, [
        { path: 'C:\\Repo\\A', group: 'mlbb' },
        { path: 'C:\\Repo\\C', group: 'g' },
      ]);
      assert.ok(logs.length >= 4, `每条非法/重复条目都应警告，实际 ${logs.length}`);
    });
  });

  it('读取失败（非 ENOENT）→ SettingsError{EUNAVAILABLE}', async () => {
    await withTemp('ws-store-unreadable-', (dir) => {
      const file = workspaceFile(dir);
      writeFileSync(file, '{"version":1,"workspaces":[]}\n', 'utf8');
      const failing = {
        ...nodeFileOps,
        readText: () => {
          const error = new Error('permission denied') as NodeJS.ErrnoException;
          error.code = 'EACCES';
          throw error;
        },
      };
      const store = new WorkspacesStore({ file, fs: failing });
      assert.throws(
        () => store.view(),
        (error: unknown) => error instanceof SettingsError && error.code === 'EUNAVAILABLE',
      );
    });
  });
});

describe('T1 workspace store：路径与匹配', () => {
  it('normalizeWorkspacePath：尾分隔符、..、根路径（平台可注入）', () => {
    assert.equal(normalizeWorkspacePath('D:\\GitHub\\mlbb\\', 'win32'), 'D:\\GitHub\\mlbb');
    assert.equal(normalizeWorkspacePath('  D:\\GitHub\\mlbb\\sub\\..\\  ', 'win32'), 'D:\\GitHub\\mlbb');
    assert.equal(normalizeWorkspacePath('D:\\', 'win32'), 'D:\\');
    assert.equal(normalizeWorkspacePath('/repo/mlbb/', 'linux'), '/repo/mlbb');
    assert.equal(normalizeWorkspacePath('/repo/a/../b', 'linux'), '/repo/b');
    assert.equal(normalizeWorkspacePath('/', 'linux'), '/');
    assert.throws(() => normalizeWorkspacePath('relative/path', 'linux'), WorkspaceInputError);
  });

  it('validateWorkspaceInput：空/相对/不存在/非目录 的固定文案', async () => {
    await withTemp('ws-validate-', (dir) => {
      assert.deepEqual(validateWorkspaceInput('', 'linux'), { ok: false, message: 'workspace 必须是非空绝对路径' });
      assert.deepEqual(validateWorkspaceInput(123, 'linux'), { ok: false, message: 'workspace 必须是非空绝对路径' });
      assert.deepEqual(validateWorkspaceInput('relative/path', 'linux'), { ok: false, message: 'workspace 必须是绝对路径' });
      assert.deepEqual(
        validateWorkspaceInput(path.join(dir, 'not-exists')),
        { ok: false, message: 'workspace 目录不存在或不是目录' },
      );
      const file = path.join(dir, 'a.txt');
      writeFileSync(file, 'x', 'utf8');
      assert.deepEqual(validateWorkspaceInput(file), { ok: false, message: 'workspace 目录不存在或不是目录' });
      const ok = validateWorkspaceInput(dir);
      assert.equal(ok.ok, true);
      if (ok.ok) assert.equal(ok.path, path.resolve(dir));
    });
  });

  it('最长前缀：等值 / mlbb 不匹配 mlbb2 / 前缀重叠取最长', () => {
    const mappings: WorkspaceEntry[] = [
      { path: 'D:\\GitHub\\mlbb', group: 'mlbb' },
      { path: 'D:\\GitHub\\mlbb\\sub', group: 'sub' },
      { path: 'D:\\GitHub\\mlbb2', group: 'mlbb2' },
    ];
    assert.equal(matchWorkspaceMapping(mappings, 'D:\\GitHub\\mlbb', { platform: 'win32' })?.group, 'mlbb');
    assert.equal(matchWorkspaceMapping(mappings, 'D:\\GitHub\\mlbb\\src', { platform: 'win32' })?.group, 'mlbb');
    assert.equal(matchWorkspaceMapping(mappings, 'D:\\GitHub\\mlbb\\sub\\a', { platform: 'win32' })?.group, 'sub');
    assert.equal(matchWorkspaceMapping(mappings, 'D:\\GitHub\\mlbb2', { platform: 'win32' })?.group, 'mlbb2');
    assert.equal(matchWorkspaceMapping(mappings, 'D:\\GitHub\\mlbb2\\x', { platform: 'win32' })?.group, 'mlbb2');
    assert.equal(matchWorkspaceMapping(mappings, 'D:\\GitHub\\other', { platform: 'win32' }), undefined);
  });

  it('平台语义：win32 大小写不敏感、linux 区分大小写', () => {
    const mappings: WorkspaceEntry[] = [{ path: 'C:\\Repo\\App', group: 'mlbb' }];
    assert.equal(matchWorkspaceMapping(mappings, 'c:\\repo\\app\\src', { platform: 'win32' })?.group, 'mlbb');
    const posixMappings: WorkspaceEntry[] = [{ path: '/repo/App', group: 'mlbb' }];
    assert.equal(matchWorkspaceMapping(posixMappings, '/repo/app/src', { platform: 'linux' }), undefined);
    assert.equal(matchWorkspaceMapping(posixMappings, '/repo/App/src', { platform: 'linux' })?.group, 'mlbb');
  });

  it('resolve：源删除 → undefined + 警告；disabled 仍算存在；未知组未映射', async () => {
    await withTemp('ws-store-resolve-', (dir) => {
      const file = workspaceFile(dir);
      writeFileSync(file, JSON.stringify({
        version: 1,
        workspaces: [{ path: '/repo/app', group: 'mlbb' }],
      }), 'utf8');
      const logs: string[] = [];
      const store = new WorkspacesStore({ file, platform: 'linux', log: (line) => logs.push(line) });
      assert.deepEqual(store.resolve('/repo/app/src', [{ id: 'mlbb' }]), { path: '/repo/app', group: 'mlbb' });
      assert.equal(store.resolve('/other', [{ id: 'mlbb' }]), undefined);
      assert.equal(store.resolve('/repo/app', [{ id: 'other' }]), undefined);
      assert.ok(logs.some((line) => line.includes('组不存在') && line.includes('mlbb')), '源删除必须记录警告');
    });
  });
});

describe('T1 workspace store：保存/校验/原子写', () => {
  it('保存：规范化落盘（2 空格+尾换行）、digest 回读一致、不写 config.json、不建备份', async () => {
    await withTemp('ws-store-save-', (dir) => {
      const file = workspaceFile(dir);
      const store = new WorkspacesStore({ file, platform: 'linux', timers: { ...systemTimers, sleep: () => undefined } });
      const view = store.save({
        workspaces: [
          { path: '/repo/mlbb/', group: 'mlbb' },
          { path: '/repo/mlbb/sub', group: 'mlbb' },
        ],
        expectedDigest: digestOf(''),
      }, new Set(['mlbb']));
      assert.deepEqual(view.workspaces, [
        { path: '/repo/mlbb', group: 'mlbb' },
        { path: '/repo/mlbb/sub', group: 'mlbb' },
      ]);
      const text = readFileSync(file, 'utf8');
      assert.equal(text, `${JSON.stringify({
        version: 1,
        workspaces: [
          { path: '/repo/mlbb', group: 'mlbb' },
          { path: '/repo/mlbb/sub', group: 'mlbb' },
        ],
      }, null, 2)}\n`);
      assert.equal(view.digest, digestOf(text));
      assert.equal(store.view().digest, view.digest);
      assert.equal(existsSync(path.join(dir, 'config.json')), false, '不得写 config.json');
      assert.deepEqual(readdirSync(dir), ['workspaces.json'], '不得产生备份/临时文件');
    });
  });

  it('保存校验：字段级 EINVALID + fields path（collect-all）', async () => {
    await withTemp('ws-store-invalid-save-', (dir) => {
      const file = workspaceFile(dir);
      const store = new WorkspacesStore({ file, platform: 'linux' });
      const current = digestOf('');
      const expectInvalid = (input: unknown, expectedPath: string): void => {
        try {
          store.save(input, new Set(['mlbb']));
          assert.fail(`应拒绝：${JSON.stringify(input)}`);
        } catch (error) {
          assert.ok(error instanceof SettingsError);
          assert.equal(error.code, 'EINVALID');
          assert.ok(
            error.fields.some((field) => field.path === expectedPath),
            `缺少字段 ${expectedPath}，实际 ${JSON.stringify(error.fields)}`,
          );
        }
      };
      expectInvalid({ workspaces: 'x', expectedDigest: current }, 'workspaces');
      expectInvalid({ workspaces: [], expectedDigest: current, extra: 1 }, 'extra');
      expectInvalid({ workspaces: [], expectedDigest: 'bad' }, 'expectedDigest');
      expectInvalid({ workspaces: [] }, 'expectedDigest');
      expectInvalid({ workspaces: [{ path: '', group: 'mlbb' }], expectedDigest: current }, 'workspaces[0].path');
      expectInvalid({ workspaces: [{ path: 'rel', group: 'mlbb' }], expectedDigest: current }, 'workspaces[0].path');
      expectInvalid({ workspaces: [{ path: '/a', group: '' }], expectedDigest: current }, 'workspaces[0].group');
      expectInvalid({ workspaces: [{ path: '/a', group: 'missing' }], expectedDigest: current }, 'workspaces[0].group');
      expectInvalid({
        workspaces: [{ path: '/a', group: 'mlbb' }, { path: '/a/', group: 'mlbb' }],
        expectedDigest: current,
      }, 'workspaces[1].path');
      expectInvalid({
        workspaces: [{ path: '/a', group: 'mlbb', other: 1 }],
        expectedDigest: current,
      }, 'workspaces[0].other');
      assert.equal(existsSync(file), false, '校验失败不得写盘');
    });
  });

  it('digest 冲突 → ECONFLICT，原文件字节不变', async () => {
    await withTemp('ws-store-conflict-', (dir) => {
      const file = workspaceFile(dir);
      const original = `${JSON.stringify({ version: 1, workspaces: [] }, null, 2)}\n`;
      writeFileSync(file, original, 'utf8');
      const store = new WorkspacesStore({ file, platform: 'linux' });
      assert.throws(
        () => store.save({ workspaces: [{ path: '/a', group: 'mlbb' }], expectedDigest: '0123456789abcdef' }, new Set(['mlbb'])),
        (error: unknown) => error instanceof SettingsError && error.code === 'ECONFLICT',
      );
      assert.equal(readFileSync(file, 'utf8'), original);
    });
  });

  it('原子写失败（write / rename）→ EWRITE，原文件不变，临时文件已清理', async () => {
    await withTemp('ws-store-atomic-fail-', (dir) => {
      const file = workspaceFile(dir);
      const original = `${JSON.stringify({ version: 1, workspaces: [] }, null, 2)}\n`;
      writeFileSync(file, original, 'utf8');
      const writeFailing = {
        ...nodeFileOps,
        write: () => {
          const error = new Error('disk full') as NodeJS.ErrnoException;
          error.code = 'ENOSPC';
          throw error;
        },
      };
      const store1 = new WorkspacesStore({
        file,
        fs: writeFailing,
        platform: 'linux',
        timers: { ...systemTimers, sleep: () => undefined },
      });
      assert.throws(
        () => store1.save({ workspaces: [{ path: '/a', group: 'mlbb' }], expectedDigest: digestOf(original) }, new Set(['mlbb'])),
        (error: unknown) => error instanceof SettingsError && error.code === 'EWRITE',
      );
      assert.equal(readFileSync(file, 'utf8'), original);
      assert.deepEqual(readdirSync(dir), ['workspaces.json'], '失败后临时文件必须清理');

      const renameFailing = {
        ...nodeFileOps,
        rename: () => {
          const error = new Error('file busy') as NodeJS.ErrnoException;
          error.code = 'EPERM';
          throw error;
        },
      };
      const store2 = new WorkspacesStore({
        file,
        fs: renameFailing,
        platform: 'linux',
        timers: { ...systemTimers, sleep: () => undefined },
      });
      assert.throws(
        () => store2.save({ workspaces: [{ path: '/a', group: 'mlbb' }], expectedDigest: digestOf(original) }, new Set(['mlbb'])),
        (error: unknown) => error instanceof SettingsError && error.code === 'EWRITE',
      );
      assert.equal(readFileSync(file, 'utf8'), original);
      assert.deepEqual(readdirSync(dir), ['workspaces.json']);
    });
  });

  it('门面：实时按 settings.config() 校验组；源删除后视图仍展示但 resolve 为未映射', async () => {
    await withTemp('ws-settings-facade-', (dir) => {
      const file = workspaceFile(dir);
      let config = configWithSources(['mlbb']);
      const logs: string[] = [];
      const settings = createWorkspacesSettings({
        settings: { config: () => config },
        file,
        platform: 'linux',
        log: (line) => logs.push(line),
      });
      const saved = settings.save({
        workspaces: [{ path: '/repo/app', group: 'mlbb' }],
        expectedDigest: digestOf(''),
      });
      assert.equal(saved.workspaces[0]?.group, 'mlbb');
      assert.throws(
        () => settings.save({ workspaces: [{ path: '/repo/app', group: 'nope' }], expectedDigest: saved.digest }),
        (error: unknown) => error instanceof SettingsError && error.code === 'EINVALID',
      );
      config = configWithSources(['other']);
      const view = settings.view();
      assert.equal(view.workspaces.length, 1, '视图仍可展示待用户修正');
      const store = new WorkspacesStore({ file, platform: 'linux', log: (line) => logs.push(line) });
      assert.equal(store.resolve('/repo/app', [{ id: 'mlbb' }])?.group, 'mlbb');
      assert.equal(store.resolve('/repo/app', [{ id: 'other' }]), undefined);
    });
  });
});
