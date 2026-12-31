import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

const SCRIPT = path.join(WORKSPACE_ROOT, 'scripts', 'update-user-install.ps1');

function source(): string {
  return readFileSync(SCRIPT, 'utf8');
}

test('user update script keeps the existing Node runtime and never installs one', () => {
  const text = source();
  assert.match(text, /node\.exe --version/);
  assert.match(text, /This script never installs or fetches Node/);
  assert.doesNotMatch(text, /nvm|fnm|volta\s+install|winget.*node|choco.*node/i);
});

test('user update script orders package validation before service replacement and restart', () => {
  const text = source();
  const validate = text.indexOf('if ($archive) { Assert-PackageArchive $archive }');
  const stop = text.indexOf('Stop-CurrentSynaptex $prefixPath');
  assert.ok(validate >= 0 && stop > validate, 'archive validation must happen before stopping the service');
  for (const fragment of [
    "Invoke-Npm @('run', 'build')",
    'npm.cmd pack --json --pack-destination',
    "Invoke-Npm @('install', '--global', '--prefix', $prefixPath, '--force', $archive)",
    '& $cli autostart enable',
    "Start-ScheduledTask -TaskName 'Synaptex'",
    'Invoke-RestMethod -Uri $Url',
    '$env:SYNAPTEX_NPM_PREFIX = $prefixPath',
    '/api/shutdown',
    'X-Synaptex-Request',
    "-ContentType 'application/json'",
    'package/dist/src/npm-shim.js',
    'dist\\src\\server\\main.js',
  ]) {
    assert.ok(text.includes(fragment), `missing update stage: ${fragment}`);
  }
});

test('user update script only targets the current Synaptex prefix and both known serve shapes', () => {
  const text = source();
  assert.match(text, /Get-CimInstance Win32_Process/);
  assert.match(text, /node_modules\\@synaptex\\cli\\dist\\src\\cli\.js/);
  assert.match(text, /synaptex\.cmd/);
  assert.match(text, /\.tmp\\deploy/);
});
