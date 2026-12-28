import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

const HOST_SOURCE = path.join(WORKSPACE_ROOT, 'scripts', 'windows', 'Synaptex.cs');
const TRAY_SOURCE = path.join(WORKSPACE_ROOT, 'scripts', 'windows', 'TrayHost.cs');
const PACKAGE_JSON = path.join(WORKSPACE_ROOT, 'package.json');

describe('Windows 原生托盘入口', () => {
  it('在 STA 线程启动 WinForms，确保通知区域菜单事件可分发', () => {
    const source = readFileSync(HOST_SOURCE, 'utf8');
    assert.match(source, /\[STAThread\]\s*\r?\n\s*static int Main\s*\(string\[\] args\)/);
  });

  it('原生托盘宿主保留点击回调和消息循环', () => {
    const source = readFileSync(TRAY_SOURCE, 'utf8');
    assert.match(source, /Application\.Run\(context\)/);
    assert.match(source, /ContextMenuStrip/);
    assert.match(source, /打开管理页/);
    assert.match(source, /退出/);
    assert.match(source, /HttpClient/);
  });

  it('发布包只携带原生托盘，不携带托盘 PS1/VBS 运行入口', () => {
    const packageJson = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8').replace(/^\uFEFF/, '')) as { files?: string[] };
    assert.ok(packageJson.files?.includes('tray-host'));
    assert.ok(packageJson.files?.includes('!tray-host/*.ps1'));
    assert.ok(packageJson.files?.includes('!tray-host/*.vbs'));
    assert.match(readFileSync(TRAY_SOURCE, 'utf8'), /SynaptexTrayHost/);
  });
});
