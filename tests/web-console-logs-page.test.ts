import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

function readWeb(file: string): string {
  return readFileSync(path.join(WORKSPACE_ROOT, 'web', file), 'utf8');
}

test('运行日志页面保留缓冲、配置导出和备份入口', () => {
  const html = readWeb('settings.html');
  const js = readWeb('logs.js');
  for (const id of ['logs-lines', 'logs-export', 'logs-backup-rows']) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(js, /\/api\/logs\?limit=/);
  assert.match(js, /\/api\/settings\/backups/);
});

test('运行日志页面保留独立刷新按钮', () => {
  assert.match(readWeb('settings.html'), /id="logs-refresh"/);
});
