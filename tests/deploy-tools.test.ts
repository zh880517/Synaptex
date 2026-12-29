import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

const deployFiles = ['deploy-common.ps1', 'install.ps1', 'update.ps1', 'status.ps1', 'uninstall.ps1'];

test('部署脚本仍提供五个服务部署入口', () => {
  for (const file of deployFiles) {
    const source = readFileSync(path.join(WORKSPACE_ROOT, 'deploy', file), 'utf8');
    assert.ok(source.length > 200, file);
  }
});

test('部署脚本仍包含服务布局和运行态校验', () => {
  for (const file of deployFiles) {
    const source = readFileSync(path.join(WORKSPACE_ROOT, 'deploy', file), 'utf8');
    assert.match(source, /Synaptex|InstallDir/);
  }
});
