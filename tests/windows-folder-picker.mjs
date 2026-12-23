// 仅手动在有桌面的 Windows 上运行。只操作本次子进程的系统选择框，不发送全局按键。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pickFolder } from '../dist/src/integration/folder-picker.js';
import { makeTempDir, cleanupTempDir } from '../dist/tests/helpers/tmp.js';
import path from 'node:path';
import { mkdirSync } from 'node:fs';

assert.equal(process.platform, 'win32');
const driver = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition 'using System;
using System.Runtime.InteropServices;
public static class PickerTest {
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr handle, uint message, IntPtr w, IntPtr l);
}'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [Windows.Automation.AutomationElement]::RootElement
$end = (Get-Date).AddSeconds(5)
while ((Get-Date) -lt $end) {
    $children = @(Get-CimInstance Win32_Process -Filter ('ParentProcessId=' + $env:TEST_PARENT) |
        Where-Object { $_.Name -in @('pwsh.exe','powershell.exe') -and $_.ProcessId -ne $PID -and $_.CommandLine.Contains('SYNAPTEX_PICK_ROOT') })
    foreach ($child in $children) {
        $pidFilter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$child.ProcessId)
        $windows = $root.FindAll([Windows.Automation.TreeScope]::Children, $pidFilter)
        foreach ($window in $windows) {
            $classFilter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ClassNameProperty, 'Button')
            $buttons = $window.FindAll([Windows.Automation.TreeScope]::Descendants, $classFilter)
            foreach ($button in $buttons) {
                if ($button.Current.AutomationId -ne $env:TEST_BUTTON -or !$button.Current.IsEnabled) { continue }
                if ($button.Current.ProcessId -ne $child.ProcessId -or !$button.Current.NativeWindowHandle) { continue }
                if (![PickerTest]::PostMessage([IntPtr]$button.Current.NativeWindowHandle, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Click failed' }
                exit 0
            }
        }
    }
    Start-Sleep -Milliseconds 150
}
throw 'No picker button found'
`;
const dir = makeTempDir('picker-native-');
try {
  const docs = path.join(dir, '中文 文档');
  mkdirSync(docs);
  for (const [button, expected] of [['2', null], ['1', docs]]) {
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15000)]);
    const [picked] = await Promise.all([
      pickFolder(button === '1' ? docs : undefined, signal),
      promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(driver, 'utf16le').toString('base64')], {
        windowsHide: true, signal, env: { ...process.env, TEMP: dir, TMP: dir, TEST_PARENT: String(process.pid), TEST_BUTTON: button },
      }),
    ]).finally(() => stop.abort());
    assert.equal(picked, expected);
    console.log('PASS', expected ? 'Select Unicode directory' : 'Cancel');
  }
} finally {
  cleanupTempDir(dir);
}
