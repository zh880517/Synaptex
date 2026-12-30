import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

test('Windows 服务升级入口统一处理 EXE、哈希、提权和健康检查', () => {
  const source = readFileSync(path.join(WORKSPACE_ROOT, 'scripts/windows/upgrade.ps1'), 'utf8');
  assert.match(source, /if \(\[string\]::IsNullOrWhiteSpace\(\$Exe\)\)/);
  assert.match(source, /\.tmp\\windows\\Synaptex\.exe/);
  assert.match(source, /Start-Process -FilePath 'powershell\.exe' -Verb RunAs/);
  assert.match(source, /Get-FileHash -LiteralPath \$source/);
  assert.match(source, /Start-SynaptexChecked/);
  assert.match(source, /WaitForStatus\('Running'/);
  assert.doesNotMatch(source, /#Requires -RunAsAdministrator/);
});
