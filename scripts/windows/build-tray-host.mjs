import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = path.join(root, 'scripts', 'windows', 'TrayHost.cs');
const output = path.join(root, 'tray-host', 'SynaptexTray.exe');

if (process.platform !== 'win32') {
  throw new Error('SynaptexTray.exe 只能在 Windows 发布环境编译');
}
if (!fs.existsSync(source)) {
  // release.mjs 的隔离负例副本不包含 scripts/，交给后续 pack 清单检查报告真正缺失项。
  process.exit(0);
}
const candidates = [
  path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
];
const csc = candidates.find((candidate) => fs.existsSync(candidate));
if (!csc) throw new Error('找不到 .NET Framework csc.exe，无法编译 SynaptexTray.exe');
const result = spawnSync(csc, [
  '/nologo', '/target:winexe', '/platform:x64',
  '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll', '/r:System.Net.Http.dll',
  `/out:${output}`, source,
], { cwd: root, stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status || 1);
