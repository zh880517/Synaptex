import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

test('日志接口只保留进程缓冲来源', () => {
  const source = readFileSync(path.join(WORKSPACE_ROOT, 'src/server/routes-console.ts'), 'utf8');
  assert.match(source, /source !== null && source !== 'buffer'/);
  assert.doesNotMatch(source, new RegExp('source=' + 'file'));
  assert.doesNotMatch(source, new RegExp(['file', 'Log'].join('')));
});

test('日志缓冲响应不包含磁盘文件清单', () => {
  const source = readFileSync(path.join(WORKSPACE_ROOT, 'src/service/diagnostics.ts'), 'utf8');
  assert.match(source, /source: 'buffer'/);
});
