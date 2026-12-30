import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

const read = (relative: string): string => readFileSync(path.join(WORKSPACE_ROOT, relative), 'utf8');

test('旧 Windows 发布脚本和工作流已移除', () => {
  for (const relative of [
    'scripts/windows/build.ps1', 'scripts/windows/Pack.cs', 'scripts/windows/Release.cs',
    'scripts/windows/Activation.cs', 'scripts/windows/Setup.cs', 'scripts/windows/Synaptex.cs',
    'scripts/windows/UpdateHost.cs', 'scripts/windows/sign.mjs', 'scripts/windows/upgrade.ps1',
    '.github/workflows/windows-release.yml',
  ]) assert.equal(existsSync(path.join(WORKSPACE_ROOT, relative)), false, relative);
});

test('旧 Windows 服务和命名管道源码已移除', () => {
  for (const relative of ['src/service/updates.ts', 'src/server/windows-pipe.ts']) {
    assert.equal(existsSync(path.join(WORKSPACE_ROOT, relative)), false, relative);
  }
  const source = read('src/service/service.ts') + read('src/server/http.ts') + read('src/mcp-http/handler.ts');
  for (const needle of ['UpdateManager', 'attachWindowsPipe', 'SYNAPTEX_WINDOWS_EXE', '/api/updates']) {
    assert.equal(source.includes(needle), false, needle);
  }
});

test('包版本只读取 npm 元数据，不接受 EXE 宿主覆盖', () => {
  const source = read('src/package-version.ts');
  assert.match(source, /package\.json/);
  assert.doesNotMatch(source, /SYNAPTEX_WINDOWS_EXE|SYNAPTEX_RELEASE_VERSION/);
});

test('控制台不再提供在线更新页签和更新资源', () => {
  assert.equal(existsSync(path.join(WORKSPACE_ROOT, 'web/updates.js')), false);
  const shell = read('web/shell.js');
  const consoleJs = read('web/console.js');
  const settings = read('web/settings.html');
  for (const text of [shell, consoleJs, settings]) {
    assert.doesNotMatch(text, /tab-updates|api\/updates|关于与更新|updates\.js/);
  }
});

test('包面不再包含 Windows 安装器或旧更新资产', () => {
  const release = read('scripts/release.mjs');
  assert.doesNotMatch(release, /updates\.js|scripts[\\/]windows|Synaptex\.exe|ProgramData/);
  const files = read('package.json');
  assert.doesNotMatch(files, /scripts[\\/]windows|Synaptex\.exe|SynaptexService\.exe/);
});
