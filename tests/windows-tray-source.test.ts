import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

const HOST_SOURCE = path.join(WORKSPACE_ROOT, 'scripts', 'windows', 'Synaptex.cs');
const TRAY_SOURCE = path.join(WORKSPACE_ROOT, 'scripts', 'windows', 'Tray.cs');

describe('Windows 原生托盘入口', () => {
  it('在 STA 线程启动 WinForms，确保通知区域菜单事件可分发', () => {
    const source = readFileSync(HOST_SOURCE, 'utf8');
    assert.match(source, /\[STAThread\]\s*\r?\n\s*static int Main\s*\(string\[\] args\)/);
  });

  it('为托盘菜单保留点击回调和消息循环', () => {
    const source = readFileSync(TRAY_SOURCE, 'utf8');
    assert.match(source, /Application\.Run\(context\)/);
    assert.match(source, /ContextMenuStrip\s*=\s*menu/);
    assert.match(source, /Open management page/);
    assert.match(source, /Exit tray/);
  });
});
