/**
 * 本地部署/更新工具契约（Windows 用户级脚本）：
 * - 静态：文件齐全、UTF-8 BOM（Windows PowerShell 5.1 中文解析）、PS 5.1 语法解析零错误、无 PS7-only 语法/注册表写入；
 * - 行为（仅 Windows + PowerShell）：点源 deploy-common.ps1 后验证路径守卫、快捷方式归属、真实健康检查与退出码。
 *
 * 不调用 npm install、不触碰用户目录：所有临时文件都用 makeTempDir 落在 .tmp/tests 下。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const DEPLOY_DIR = path.join(WORKSPACE_ROOT, 'deploy');
const COMMON = path.join(DEPLOY_DIR, 'deploy-common.ps1');
const SCRIPTS = ['deploy-common.ps1', 'install.ps1', 'update.ps1', 'uninstall.ps1', 'status.ps1'];
const DEPLOY_README = path.join(DEPLOY_DIR, 'README.md');
const ROOT_README = path.join(WORKSPACE_ROOT, 'README.md');

interface Shell {
  cmd: string;
  args: string[];
}

function findPowerShell(): Shell | null {
  const candidates = process.platform === 'win32' ? ['powershell.exe', 'pwsh'] : ['pwsh', 'powershell'];
  for (const cmd of candidates) {
    const probe = spawnSync(cmd, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (probe.error === undefined && probe.status === 0) return { cmd, args: ['-NoProfile', '-NonInteractive'] };
  }
  return null;
}

function psQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/** 用给定 shell 运行一个临时 .ps1 驱动（只允许写入本测试自己的临时目录）。 */
function runPsDriver(shell: Shell, content: string, env: NodeJS.ProcessEnv = process.env): { status: number | null; stdout: string; stderr: string } {
  const dir = makeTempDir('deploy-tools-driver-');
  try {
    const driver = path.join(dir, 'driver.ps1');
    writeFileSync(driver, '\uFEFF[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n' + content, 'utf8');
    const run = spawnSync(
      shell.cmd,
      [...shell.args, '-ExecutionPolicy', 'Bypass', '-File', driver],
      { cwd: WORKSPACE_ROOT, encoding: 'utf8', timeout: 90_000, env },
    );
    return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
  } finally {
    cleanupTempDir(dir);
  }
}

function parseJsonOutput<T>(run: { status: number | null; stdout: string; stderr: string }): T {
  assert.equal(run.status, 0, `PowerShell driver exit ${String(run.status)}: ${run.stderr}\n${run.stdout}`);
  const lastLine = run.stdout.trim().split(/\r?\n/).filter((line) => line.trim().startsWith('{')).pop();
  assert.ok(lastLine, `PowerShell driver 没有 JSON 输出：stdout=${run.stdout}\nstderr=${run.stderr}`);
  return JSON.parse(lastLine) as T;
}

const shell = findPowerShell();

it('部署支持正式版 Node 26 和 24.9+，不误收其他主版本或预发布版', t => {
  if (!shell) return t.skip('PowerShell');
  const run = runPsDriver(shell, `
$ErrorActionPreference = 'Stop'
. ${psQuote(COMMON)}
$accepted = @('v24.8.9','v24.9.0','v24.24.0','v25.1.0','v26.0.0','v26.13.1','v26.1.0-rc.1','v27.0.0' |
    Where-Object { Test-SynaptexNodeVersion $_ })
@{accepted=$accepted} | ConvertTo-Json -Compress
`);
  assert.deepEqual(parseJsonOutput(run), { accepted: ['v24.9.0', 'v24.24.0', 'v26.0.0', 'v26.13.1'] });
});

it('非本地代码页的快捷方式文件名可保存、读回并验证归属', (t) => {
  if (!shell || process.platform !== 'win32') return t.skip('Windows');
  const base = makeTempDir('shortcut-unicode-');
  try {
    const vbs = path.join(base, 'entry.vbs');
    writeFileSync(vbs, 'WScript.Quit 0\n');
    const link = path.join(base, 'Synaptex 托盘 🧪.lnk');
    const result = runPsDriver(shell, `
$ErrorActionPreference = 'Stop'
. ${psQuote(COMMON)}
$shortcut = ${psQuote(link)}
$launcher = ${psQuote(vbs)}
New-SynaptexShortcut -ShortcutPath $shortcut -VbsPath $launcher -WorkingDirectory ${psQuote(base)} -Description 'test'
New-SynaptexShortcut -ShortcutPath $shortcut -VbsPath $launcher -WorkingDirectory ${psQuote(base)} -Description 'second'
@{owned=(Test-SynaptexShortcutOwned -ShortcutPath $shortcut -VbsPath $launcher)} | ConvertTo-Json -Compress
`);
    assert.deepEqual(parseJsonOutput(result), { owned: true });
    assert.equal(existsSync(link), true);
  } finally { cleanupTempDir(base); }
});

it('Windows 暂存目录遇短时文件锁可重试，已有目标不能覆盖或嵌套', (t) => {
  if (!shell || process.platform !== 'win32') return t.skip('Windows');
  const base = makeTempDir('stage-lock-');
  try {
    const run = runPsDriver(shell, `
$ErrorActionPreference = 'Stop'
. ${psQuote(COMMON)}
$root = ${psQuote(base)}
$stage = Join-Path $root '.synaptex-staging-app-12345678'
$target = Join-Path $root 'app'
[void][IO.Directory]::CreateDirectory($stage)
$stream = [IO.File]::Create((Join-Path $stage 'locked'))
$script:waits = 0
function Start-Sleep { $script:waits++; $script:stream.Dispose() }
try { Move-SynaptexStage -StageDir $stage -InstallDir $target }
finally { $stream.Dispose() }
$moved = Test-Path -LiteralPath (Join-Path $target 'locked')
[void][IO.Directory]::CreateDirectory($stage)
$refused = $false
try { Move-SynaptexStage -StageDir $stage -InstallDir $target } catch { $refused = $true }
@{moved=$moved; waits=$script:waits; refused=$refused; untouched=(Test-Path -LiteralPath $stage)} | ConvertTo-Json -Compress
`);
    assert.deepEqual(parseJsonOutput(run), { moved: true, waits: 1, refused: true, untouched: true });
  } finally { cleanupTempDir(base); }
});

it('isolated install, failed swap, retry, default uninstall and purge with injected effects', (t) => {
  if (!shell || process.platform !== 'win32') return t.skip('Windows');
  const base = makeTempDir('deploy-matrix-');
  try {
    const pkg = path.join(base, 'fixture.tgz');
    writeFileSync(pkg, 'fixture');
    const run = runPsDriver(shell, `
$root = ${psQuote(base)}
$pkg = ${psQuote(pkg)}
. ${psQuote(path.join(DEPLOY_DIR,'install.ps1'))} -Package $pkg
. ${psQuote(path.join(DEPLOY_DIR,'update.ps1'))} -Package $pkg
. ${psQuote(path.join(DEPLOY_DIR,'uninstall.ps1'))}
$app = Join-Path $root 'app space'
$env:SYNAPTEX_HOME = Join-Path $root 'data space'
$data = $env:SYNAPTEX_HOME
$links = Join-Path $root 'links'
$file = Join-Path $data 'original'
$script:stops = 0
$script:purges = 0
function Stop-SynaptexInstalledRuntime { $script:stops++; @{WasRunning=$false} }
function Find-SynaptexNodeRuntime { @{Path='mock'} }
function Find-SynaptexNpmCommand { 'mock' }
function New-SynaptexShortcut {}
function Initialize-SynaptexStage {
    param($StageDir)
    $meta = @{product='synaptex';schemaVersion=1;version=$script:fixture}
    Write-SynaptexUtf8File (Join-Path $StageDir 'synaptex-install.json') ($meta | ConvertTo-Json)
    @{PackageRoot=$StageDir;Version=$script:fixture}
}
function Test-SynaptexRuntimeHealth {
    param($DataDir)
    if ($DataDir -eq $script:data -and $script:inject) {
        [IO.File]::WriteAllText($script:file,'changed')
        throw 'injected health failure'
    }
    @{ExitCode=0}
}
function Remove-Item {
    param($LiteralPath)
    $actual = (Resolve-Path -LiteralPath $LiteralPath -ErrorAction Stop).Path
    Write-Host $actual
    if (!$actual.StartsWith($script:root + [IO.Path]::DirectorySeparatorChar, 'OrdinalIgnoreCase')) { throw 'outside fixture' }
    if ($actual -eq $script:data) { $script:purges++ }
    # Quarantine inside the same test fixture. Only cleanupTempDir removes the tree.
    Rename-Item -LiteralPath $actual -NewName ([guid]::NewGuid().ToString('N')) -ErrorAction Stop
}
$script:fixture='fixture-a'
$script:inject=$false
$out=[ordered]@{}
$out.install=Invoke-SynaptexInstallMain -Package $pkg -InstallDir $app -StartMenuDir $links
$profileDir = Join-Path $data 'dsh-profile'
[void][IO.Directory]::CreateDirectory($profileDir)
Write-SynaptexUtf8File (Join-Path $profileDir 'package.json') '{"name":"synaptex-dsh-profile"}'
Write-SynaptexUtf8File $file 'original'
$script:fixture='fixture-b'
$out.invalid=Invoke-SynaptexUpdateMain -Package $pkg -InstallDir $app -DataDir $file
$out.before=$script:stops
$script:inject=$true
$out.failed=Invoke-SynaptexUpdateMain -Package $pkg -InstallDir $app -DataDir $data
$out.restored=(Get-SynaptexInstallMarker $app).Version
$out.bytes=[IO.File]::ReadAllText($file)
$script:inject=$false
$out.retry=Invoke-SynaptexUpdateMain -Package $pkg -InstallDir $app -DataDir $data
$out.updated=(Get-SynaptexInstallMarker $app).Version
$out.keep=Invoke-SynaptexUninstallMain -InstallDir $app -DataDir $data
$out.kept=Test-Path -LiteralPath $file
$out.reinstall=Invoke-SynaptexInstallMain -Package $pkg -InstallDir $app -StartMenuDir $links
$out.clean=Invoke-SynaptexUninstallMain -InstallDir $app -DataDir $data -PurgeData
$out.purges=$script:purges
$out | ConvertTo-Json -Compress
`);
    assert.deepEqual(parseJsonOutput(run), {
      install: 0, invalid: 1, before: 0, failed: 1, restored: 'fixture-a', bytes: 'original',
      retry: 0, updated: 'fixture-b', keep: 0, kept: true, reinstall: 0, clean: 0, purges: 1,
    }, run.stdout);
  } finally { cleanupTempDir(base); }
});

it('tray rejects a web page and reloads IPv6 address and port before launch', (t) => {
  if (!shell || process.platform !== 'win32') return t.skip('Windows');
  const base = makeTempDir('tray-address-');
  try {
    writeFileSync(path.join(base,'config.json'), JSON.stringify({ server: { host: '::1', port: 5321 } }));
    const result = parseJsonOutput(runPsDriver(shell, `
. ${psQuote(path.join(WORKSPACE_ROOT,'tray-host','synaptex-tray.ps1'))}
$script:DataDir = ${psQuote(base)}
$script:ServicePort = 4318
$script:ProbeUrl = 'http://127.0.0.1:4318'
$env:SYNAPTEX_PORT = ''
function Invoke-WebRequest { param($Uri) $script:visited=$Uri; @{StatusCode=200;Content=$script:body} }
function Test-PortFree { return $false }
function Write-TrayLog {}
function Start-Process { throw 'must not start' }
$script:body='<html>unrelated</html>'
$html=Test-ServiceHealth $script:ProbeUrl 500
$script:body='{"status":"ok"}'
$other=Test-ServiceHealth $script:ProbeUrl 500
$script:body='{"status":"ok","project":"p","kbUri":"viking://kb","serverTime":"2026-01-01T00:00:00Z"}'
$valid=Test-ServiceHealth $script:ProbeUrl 500
[void](Start-ServiceChild)
@{html=$html;other=$other;valid=$valid;path=$script:visited;url=$script:ProbeUrl} | ConvertTo-Json -Compress
`));
    assert.deepEqual(result, { html: false, other: false, valid: true, path: 'http://127.0.0.1:4318/health', url: 'http://[::1]:5321' });
  } finally { cleanupTempDir(base); }
});

describe('deploy 工具静态契约', () => {
  it('五份脚本 + deploy/README.md 存在且非空', () => {
    for (const name of SCRIPTS) {
      const file = path.join(DEPLOY_DIR, name);
      assert.equal(existsSync(file), true, `缺少 deploy/${name}`);
      assert.ok(statSync(file).size > 500, `deploy/${name} 过小（疑似占位）`);
    }
    assert.ok(statSync(DEPLOY_README).size > 1000, 'deploy/README.md 过小');
  });

  it('所有 .ps1 为 UTF-8 BOM（Windows PowerShell 5.1 读取中文不依赖系统代码页）', () => {
    for (const name of SCRIPTS) {
      const bytes = readFileSync(path.join(DEPLOY_DIR, name));
      assert.deepEqual([bytes[0], bytes[1], bytes[2]], [0xef, 0xbb, 0xbf], `deploy/${name} 缺 UTF-8 BOM`);
    }
  });

  it('PowerShell 5.1 解析零错误（未找到 PowerShell 时跳过）', (t) => {
    if (shell === null) {
      t.skip('未找到 PowerShell');
      return;
    }
    const quoted = SCRIPTS.map((name) => psQuote(path.join(DEPLOY_DIR, name))).join(',');
    const command = [
      '$bad = 0;',
      `foreach ($p in @(${quoted})) {`,
      '  $e = $null; $t = $null;',
      '  [void][System.Management.Automation.Language.Parser]::ParseFile($p, [ref]$t, [ref]$e);',
      '  if ($e.Count -gt 0) { $bad = 1; Write-Output ("PARSE_FAIL " + $p); $e | Select-Object -First 3 | ForEach-Object { Write-Output ("L" + $_.Extent.StartLineNumber + ": " + $_.Message) } }',
      '}',
      'exit $bad',
    ].join(' ');
    const run = spawnSync(shell.cmd, [...shell.args, '-ExecutionPolicy', 'Bypass', '-Command', command], {
      cwd: WORKSPACE_ROOT,
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(run.status, 0, `${run.stdout ?? ''}\n${run.stderr ?? ''}`);
  });

  it('无 PS7-only 语法、无注册表写入、无按名杀进程', () => {
    for (const name of SCRIPTS) {
      const text = readFileSync(path.join(DEPLOY_DIR, name), 'utf8');
      assert.doesNotMatch(text, /\?\?/, `${name} 不得使用 ?? 运算符`);
      assert.doesNotMatch(text, /\?\./, `${name} 不得使用 ?. 空安全访问`);
      assert.doesNotMatch(text, /-Parallel\b/, `${name} 不得使用 -Parallel`);
      assert.doesNotMatch(text, /\$PSStyle\b/, `${name} 不得使用 $PSStyle`);
      for (const pattern of [/HKCU:/, /HKLM:/, /Registry::/, /New-ItemProperty/, /Set-ItemProperty/, /reg\s+add/i, /RegWrite/i]) {
        assert.doesNotMatch(text, pattern, `${name} 不得写注册表：${String(pattern)}`);
      }
      assert.doesNotMatch(text, /Stop-Process\s+-Name/i, `${name} 不得按进程名杀进程`);
      assert.doesNotMatch(text, /taskkill/i, `${name} 不得使用 taskkill`);
    }
  });

  it('部署/更新/卸载/状态入口与文档关键词齐全', () => {
    const install = readFileSync(path.join(DEPLOY_DIR, 'install.ps1'), 'utf8');
    const update = readFileSync(path.join(DEPLOY_DIR, 'update.ps1'), 'utf8');
    const common = readFileSync(COMMON, 'utf8');
    const readme = readFileSync(DEPLOY_README, 'utf8');
    const rootReadme = readFileSync(ROOT_README, 'utf8');
    for (const needle of ['-Package', '-InstallDir', 'Test-SynaptexRuntimeHealth', 'New-SynaptexShortcut', 'SynaptexMarkerName']) {
      assert.ok(install.includes(needle), `install.ps1 缺 ${needle}`);
    }
    for (const needle of ['Stop-SynaptexInstalledRuntime', 'Restore-SynaptexDataDir', '备份', '回滚', '.backups', 'Test-SynaptexRuntimeHealth']) {
      assert.ok(update.includes(needle), `update.ps1 缺 ${needle}`);
    }
    for (const needle of ['Test-SynaptexShortcutOwned', 'Remove-SynaptexOwnedInstallDir', 'synaptex-install.json', 'Test-SynaptexRuntimeHealth']) {
      assert.ok(common.includes(needle), `deploy-common.ps1 缺 ${needle}`);
    }
    for (const needle of ['install.ps1', 'update.ps1', 'uninstall.ps1', 'status.ps1', '-Autostart', '-PurgeData', '备份', '回滚', '健康检查', '首次']) {
      assert.ok(readme.includes(needle), `deploy/README.md 缺 ${needle}`);
    }
    assert.match(rootReadme, /deploy[\\/]install\.ps1/);
    assert.match(rootReadme, /deploy[\\/]update\.ps1/);
  });
});

describe('deploy 工具函数级行为（仅 Windows + PowerShell）', () => {
  it('路径守卫：绝对路径规范化、拒绝相对路径与磁盘根、快捷方式命名', (t) => {
    if (process.platform !== 'win32' || shell === null) {
      t.skip('仅 Windows PowerShell 运行');
      return;
    }
    const base = makeTempDir('deploy-tools-paths-');
    try {
      const target = path.join(base, 'install');
      const shortcutDir = path.join(base, 'shortcuts');
      const driver = [
        `$ErrorActionPreference = 'Stop'`,
        `. ${psQuote(COMMON)}`,
        '$out = [ordered]@{}',
        `$out.install = Resolve-SynaptexInstallDir -InstallDir ${psQuote(target)}`,
        `$out.startupPath = Get-SynaptexShortcutPath -Kind Startup -Dir ${psQuote(shortcutDir)}`,
        '$out.relRejected = $false',
        'try { [void](Resolve-SynaptexInstallDir -InstallDir "relative\\install"); } catch { $out.relRejected = $true }',
        '$out.rootRejected = $false',
        'try { [void](Resolve-SynaptexInstallDir -InstallDir ($env:SystemDrive + "\\")); } catch { $out.rootRejected = $true }',
        '$out | ConvertTo-Json -Compress',
      ].join('\n');
      const result = parseJsonOutput<{ install: string; startupPath: string; relRejected: boolean; rootRejected: boolean }>(
        runPsDriver(shell, driver),
      );
      assert.equal(result.install.toLowerCase(), target.toLowerCase());
      assert.equal(path.basename(result.startupPath), 'Synaptex 托盘.lnk');
      assert.equal(result.relRejected, true);
      assert.equal(result.rootRejected, true);
    } finally {
      cleanupTempDir(base);
    }
  });

  it('数据目录优先级：显式 -DataDir > SYNAPTEX_HOME，且不被其他环境覆盖', (t) => {
    if (process.platform !== 'win32' || shell === null) {
      t.skip('仅 Windows PowerShell 运行');
      return;
    }
    const base = makeTempDir('deploy-tools-data-');
    try {
      const envDir = path.join(base, 'from-env');
      const explicitDir = path.join(base, 'explicit');
      const driver = [
        `$ErrorActionPreference = 'Stop'`,
        `. ${psQuote(COMMON)}`,
        '$out = [ordered]@{}',
        '$out.envDefault = Resolve-SynaptexDataDir -DataDir ""',
        `$out.explicit = Resolve-SynaptexDataDir -DataDir ${psQuote(explicitDir)}`,
        '$out | ConvertTo-Json -Compress',
      ].join('\n');
      const result = parseJsonOutput<{ envDefault: string; explicit: string }>(
        runPsDriver(shell, driver, { ...process.env, SYNAPTEX_HOME: envDir }),
      );
      assert.equal(result.envDefault.toLowerCase(), envDir.toLowerCase());
      assert.equal(result.explicit.toLowerCase(), explicitDir.toLowerCase());
    } finally {
      cleanupTempDir(base);
    }
  });

  it('快捷方式归属：新建可读回、非本安装文件拒绝覆盖且拒绝删除', (t) => {
    if (process.platform !== 'win32' || shell === null) {
      t.skip('仅 Windows PowerShell 运行');
      return;
    }
    const base = makeTempDir('deploy-tools-shortcut-');
    try {
      const vbs = path.join(base, 'synaptex-tray.vbs');
      const good = path.join(base, 'good.lnk');
      const foreign = path.join(base, 'foreign.lnk');
      writeFileSync(vbs, "' test launcher\nWScript.Quit 0\n", 'utf8');
      const driver = [
        `$ErrorActionPreference = 'Stop'`,
        `. ${psQuote(COMMON)}`,
        `$vbs = ${psQuote(vbs)}`,
        `New-SynaptexShortcut -ShortcutPath ${psQuote(good)} -VbsPath $vbs -WorkingDirectory ${psQuote(base)} -Description 'deploy test'`,
        '$out = [ordered]@{}',
        `$out.owned = Test-SynaptexShortcutOwned -ShortcutPath ${psQuote(good)} -VbsPath $vbs`,
        `$out.details = Get-SynaptexShortcutDetails -ShortcutPath ${psQuote(good)}`,
        `$out.removed = Remove-SynaptexShortcut -ShortcutPath ${psQuote(good)} -VbsPath $vbs`,
        `$out.goodExistsAfter = Test-Path -LiteralPath ${psQuote(good)} -PathType Leaf`,
        '$w = New-Object -ComObject WScript.Shell',
        `$foreign = $w.CreateShortcut(${psQuote(foreign)})`,
        '$foreign.TargetPath = Join-Path $env:SystemRoot "System32\\notepad.exe"',
        '$foreign.Save()',
        `$out.overwriteRejected = $false`,
        `try { New-SynaptexShortcut -ShortcutPath ${psQuote(foreign)} -VbsPath $vbs -WorkingDirectory ${psQuote(base)} -Description 'should fail' } catch { $out.overwriteRejected = $true }`,
        `$out.foreignRemoved = Remove-SynaptexShortcut -ShortcutPath ${psQuote(foreign)} -VbsPath $vbs`,
        `$out.foreignExistsAfter = Test-Path -LiteralPath ${psQuote(foreign)} -PathType Leaf`,
        '$out | ConvertTo-Json -Compress -Depth 4',
      ].join('\n');
      const result = parseJsonOutput<{
        owned: boolean;
        details: { TargetPath: string; Arguments: string; WorkingDirectory: string };
        removed: boolean;
        goodExistsAfter: boolean;
        overwriteRejected: boolean;
        foreignRemoved: boolean;
        foreignExistsAfter: boolean;
      }>(runPsDriver(shell, driver));
      assert.equal(result.owned, true);
      assert.equal(path.basename(result.details.TargetPath).toLowerCase(), 'wscript.exe');
      assert.ok(result.details.Arguments.toLowerCase().includes(vbs.toLowerCase()));
      assert.equal(result.removed, true);
      assert.equal(result.goodExistsAfter, false);
      assert.equal(result.overwriteRejected, true);
      assert.equal(result.foreignRemoved, false);
      assert.equal(result.foreignExistsAfter, true);
    } finally {
      cleanupTempDir(base);
    }
  });

  it('Test-SynaptexPackageRoot 校验当前构建，健康检查真实启停且退出码 0', (t) => {
    if (process.platform !== 'win32' || shell === null) {
      t.skip('仅 Windows PowerShell 运行');
      return;
    }
    const base = makeTempDir('deploy-tools-health-');
    try {
      const healthHome = path.join(base, 'health-home');
      const missingRoot = path.join(base, 'not-a-package');
      const driver = [
        `$ErrorActionPreference = 'Stop'`,
        `. ${psQuote(COMMON)}`,
        '$out = [ordered]@{}',
        `$out.version = Test-SynaptexPackageRoot -PackageRoot ${psQuote(WORKSPACE_ROOT)}`,
        '$out.missingRejected = $false',
        `try { [void](Test-SynaptexPackageRoot -PackageRoot ${psQuote(missingRoot)}) } catch { $out.missingRejected = $true }`,
        `$health = Test-SynaptexRuntimeHealth -PackageRoot ${psQuote(WORKSPACE_ROOT)} -NodeExe ${psQuote(process.execPath)} -DataDir ${psQuote(healthHome)} -TimeoutSec 30`,
        '$out.healthExitCode = $health.ExitCode',
        '$out.healthStatus = "ok"',
        '$out | ConvertTo-Json -Compress',
      ].join('\n');
      const result = parseJsonOutput<{ version: string; missingRejected: boolean; healthExitCode: number; healthStatus: string }>(
        runPsDriver(shell, driver),
      );
      assert.equal(result.version, (JSON.parse(readFileSync(path.join(WORKSPACE_ROOT, 'package.json'), 'utf8')) as { version: string }).version);
      assert.equal(result.missingRejected, true);
      assert.equal(result.healthExitCode, 0);
      assert.equal(result.healthStatus, 'ok');
    } finally {
      cleanupTempDir(base);
    }
  });
});

it('F1 invalid data and shared lock never reach uninstall or shutdown', (t) => {
  if (!shell || process.platform !== 'win32') return t.skip('Windows');
  const base = makeTempDir('deploy-guard-');
  try {
    const file = path.join(base, 'original');
    writeFileSync(file, 'original');
    const result = parseJsonOutput(runPsDriver(shell, `
. ${psQuote(path.join(DEPLOY_DIR,'uninstall.ps1'))}
$root = ${psQuote(base)}
$app = Join-Path $root 'app'
function Get-SynaptexInstallMarker { @{Version='1'} }
function Remove-Item { throw 'unexpected delete' }
function Remove-SynaptexOwnedInstallDir { $script:calls++ }
function Request-SynaptexShutdown { $script:calls++; return 202 }
function Stop-Process { $script:calls++ }
function Get-SynaptexTrayProcesses {}
function Get-SynaptexLockInfo { @{Pid=42; Url='http://127.0.0.1:4318'} }
function Get-CimInstance { @{ProcessId=42;Name='node.exe';ParentProcessId=1;CommandLine='node dist/src/server/main.js'} }
function Get-Process {}
$script:calls=0
$refused=$false
try { [void](Stop-SynaptexInstalledRuntime $app $root) } catch { $refused=$true }
function Stop-SynaptexInstalledRuntime { $script:calls++; @{WasRunning=$false} }
foreach ($d in @($root,$app,(Join-Path $app 'data'),(Join-Path $root 'original'))) {
  [void](Invoke-SynaptexUninstallMain -InstallDir $app -DataDir $d)
}
@{calls=$script:calls;refused=$refused} | ConvertTo-Json -Compress
`));
    assert.deepEqual(result, { calls: 0, refused: true });
    assert.equal(readFileSync(file, 'utf8'), 'original');
  } finally { cleanupTempDir(base); }
});

it('F1 lock, exact process, creation time and listening PID must agree before shutdown', (t) => {
  if (!shell || process.platform !== 'win32') return t.skip('Windows');
  const base = makeTempDir('deploy-process-');
  try {
    const result = parseJsonOutput(runPsDriver(shell, `
. ${psQuote(COMMON)}
$root = ${psQuote(base)}
$entry = (Get-SynaptexInstallPaths $root).Entry
$created = [datetime]::Now
$original = @{ProcessId=42;Name='node.exe';CreationDate=$created;CommandLine=('node "'+$entry+'"')}
function Get-SynaptexTrayProcesses {}
function Get-SynaptexLockInfo { @{Pid=42;Url='http://127.0.0.1:4318';Started=[DateTimeOffset]$created} }
function Get-CimInstance { $script:original }
function Get-NetTCPConnection { @{LocalAddress='127.0.0.1'; OwningProcess=$owner} }
function Request-SynaptexShutdown { $script:calls++; return 202 }
function Stop-Process { throw 'unexpected kill' }
function Get-Process {}
$script:calls=0
$owner=41
$refused=$false
try { [void](Stop-SynaptexInstalledRuntime $root $root) } catch { $refused=$true }
$owner=42
[void](Stop-SynaptexInstalledRuntime $root $root)
$changed=$original.Clone()
$changed.CreationDate=$created.AddSeconds(-1)
$reuse=$false
try { Assert-SynaptexProcess $changed } catch { $reuse=$true }
@{calls=$script:calls;refused=$refused;reuse=$reuse} | ConvertTo-Json -Compress
`));
    assert.deepEqual(result, { calls: 1, refused: true, reuse: true });
  } finally { cleanupTempDir(base); }
});

it('deployment health uses the isolated service IPv6 lock URL', (t) => {
  if (!shell || process.platform !== 'win32') return t.skip('Windows');
  const dir = makeTempDir('health-v6-');
  try {
    writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ server: { host: '::1' } }));
    const run = runPsDriver(shell, `
$ErrorActionPreference = 'Stop'
. ${psQuote(COMMON)}
$health = Test-SynaptexRuntimeHealth -PackageRoot ${psQuote(WORKSPACE_ROOT)} -NodeExe ${psQuote(process.execPath)} -DataDir ${psQuote(dir)}
@{url=$health.Url;code=$health.ExitCode} | ConvertTo-Json -Compress
`);
    const result = parseJsonOutput<{url: string; code: number}>(run);
    assert.equal(new URL(result.url).hostname, '[::1]');
    assert.equal(result.code, 0);
  } finally { cleanupTempDir(dir); }
});
