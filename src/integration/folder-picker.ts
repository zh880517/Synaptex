import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { SettingsError } from '../settings/errors.js';

// PowerShell 7 使用现代资源管理器对话框。仅安装系统 PowerShell 的机器使用 WinForms 自带选择器。
// 命令只含固定脚本，目录经环境变量传递。取消时 stdout 为空。
const script = String.raw`
$ErrorActionPreference = 'Stop'
if (![Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { exit 2 }
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$owner = [Windows.Forms.Form]::new()
$dialog = [Windows.Forms.FolderBrowserDialog]::new()
try {
    $owner.ShowInTaskbar = $false
    $owner.Opacity = 0
    $owner.TopMost = $true
    $owner.StartPosition = 'CenterScreen'
    $owner.Show()
    $owner.Activate()
    $dialog.ShowNewFolderButton = $false
    if ($env:SYNAPTEX_PICK_ROOT) {
        $dialog.Description = 'Synaptex · 选择文档文件夹'
        $dialog.SelectedPath = $env:SYNAPTEX_PICK_ROOT
    } else {
        $dialog.Description = 'Synaptex · 选择工作区根目录'
    }
    if ($dialog.PSObject.Properties['UseDescriptionForTitle']) {
        $dialog.UseDescriptionForTitle = $true
    }
    if ($dialog.ShowDialog($owner) -eq [Windows.Forms.DialogResult]::OK) {
        [Console]::Out.Write($dialog.SelectedPath)
    }
} finally {
    $dialog.Dispose()
    $owner.Dispose()
}
`;

export type FolderPicker = (root?: string, signal?: AbortSignal) => Promise<string | null>;

// 用户 Node 进程通过网页选择框工作，不依赖桌面会话。同一进程不重复启动 PowerShell。
let noDesktop = process.platform !== 'win32';

export const pickFolder: FolderPicker = async (root, signal) => {
  if (noDesktop) {
    throw new SettingsError('当前服务无法打开系统选择器，请粘贴目录路径。', { code: 'EUNAVAILABLE' });
  }
  const modernRoot = process.env.ProgramFiles?.trim();
  const modern = modernRoot ? path.join(modernRoot, 'PowerShell', '7', 'pwsh.exe') : 'pwsh.exe';
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', script];
  return new Promise((resolve, reject) => {
    execFile(existsSync(modern) ? modern : system, args, {
      windowsHide: true, timeout: 300_000, signal, encoding: 'utf8',
      env: { ...process.env, SYNAPTEX_PICK_ROOT: root ?? '' },
    }, (error, output) => {
      if (error?.code === 2) noDesktop = true;
      if (error) reject(new SettingsError('系统文件夹选择器无法打开或已超时，请重试或粘贴目录路径。', { code: 'EUNAVAILABLE' }));
      else resolve(output || null);
    });
  });
};
