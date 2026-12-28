import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WorkspaceConfigStore } from '../src/workspace/config-store.js';
import { workspacePathKey } from '../src/workspace/store.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

function grantFile(root: string): string {
  const key = workspacePathKey(root);
  return createHash('sha256').update(JSON.stringify(key)).digest('hex') + '.json';
}

describe('集中式工作区配置', () => {
  it('迁移项目登记、映射和外部目录授权到同一份文件', () => {
    const dir = makeTempDir('workspace-config-');
    const root = makeTempDir('workspace-config-root-');
    try {
      const grantsDir = path.join(dir, 'workspace-grants');
      mkdirSync(grantsDir);
      writeFileSync(path.join(dir, 'projects.json'), JSON.stringify({
        version: 1,
        projects: [{ id: '94a3368f-b4d4-40ed-a798-ad45cd143dc0', path: root, name: 'demo' }],
      }));
      writeFileSync(path.join(dir, 'workspaces.json'), JSON.stringify({
        version: 1,
        workspaces: [{ path: root, group: 'battle' }],
      }));
      writeFileSync(path.join(grantsDir, grantFile(root)), JSON.stringify(['grant-a']));

      const file = path.join(dir, 'workspace-config.json');
      const store = new WorkspaceConfigStore(file, {
        legacyProjectsFile: path.join(dir, 'projects.json'),
        legacyMappingsFile: path.join(dir, 'workspaces.json'),
        legacyGrantsDir: grantsDir,
      });
      const migrated = store.migrate();
      assert.equal(migrated.projects[0]?.path, root);
      assert.deepEqual(migrated.mappings, [{ path: workspacePathKey(root), group: 'battle' }]);
      assert.deepEqual(migrated.grants[workspacePathKey(root)], ['grant-a']);
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), migrated);

      store.update(document => ({
        ...document,
        projects: [],
        mappings: [],
        grants: { ...document.grants, [workspacePathKey(root)]: ['grant-b'] },
      }));
      const unified = store.read();
      assert.deepEqual(unified.projects, []);
      assert.deepEqual(unified.mappings, []);
      assert.deepEqual(unified.grants[workspacePathKey(root)], ['grant-b']);
    } finally {
      cleanupTempDir(root);
      cleanupTempDir(dir);
    }
  });
});
