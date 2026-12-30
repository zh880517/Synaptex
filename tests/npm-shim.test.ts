import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

const SHIM = path.join(WORKSPACE_ROOT, 'src', 'npm-shim.ts');

test('npm shim forwards stdio to the CLI with windowsHide enabled', () => {
  const source = readFileSync(SHIM, 'utf8');
  assert.match(source, /spawnSync\(process\.execPath/);
  assert.match(source, /stdio:\s*['"]inherit['"]/);
  assert.match(source, /windowsHide:\s*true/);
  assert.match(source, /new URL\('\.\/cli\.js', import\.meta\.url\)/);
});
