/**
 * M2 T8「原生 Windows 托盘宿主」**独立验收**（测试角色）。
 *
 * 目的：不照抄 `tests/tray-host.test.ts` 的常量/断言顺序，用自建静态检查 + **双引擎 dot-source 行为探针**
 * 复核 board §9.4 A–D 与 spec §10.2 的验收面：
 * - 四件套、PowerShell 5.1/pwsh 双引擎解析、UTF-8 BOM、VBS 纯 ASCII 与隐藏启动；
 * - 安全：只 Global Mutex、唯一服务入口、无注册表/按名杀/递归删除、shutdown 三条件、CIM 先断言后 Kill；
 * - 行为（dot-source + 注入 fake，不启动托盘/不建 Mutex/不写真实 Startup）：
 *   F1 二次重启重新优雅停、F2 三种预检失败 hint、F3 探测 URL 与权威 URL 分离；
 *   Starting→Running、崩溃→Restarting 退避、Attached 连续失败、Quitting 两阶段；
 *   `install.ps1` 临时 `-StartupDir` 的 Status/Enable/Status/Disable/拒绝删除/互斥；
 * - 日志脱敏（敏感字段名丢弃、userinfo 打码、单行、截断、未知事件归一）；
 * - 服务侧退出契约：真实 `main.js` → `/health`/`/settings`/`POST /mcp/<id>` → 403（缺头）/202（三条件）→ 端口释放。
 *
 * 全程只写 `makeTempDir` 的 `<repo>/.tmp/tests/**`；不启动托盘、不创建 Mutex、不写真实用户 Startup。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { registerProjectMcp } from './helpers/project-mcp.js';

const TRAY_DIR = path.join(WORKSPACE_ROOT, 'tray-host');
const TRAY_PS1 = path.join(TRAY_DIR, 'synaptex-tray.ps1');
const TRAY_VBS = path.join(TRAY_DIR, 'synaptex-tray.vbs');
const INSTALL_PS1 = path.join(TRAY_DIR, 'install.ps1');
const TRAY_README = path.join(TRAY_DIR, 'README.md');
const ROOT_README = path.join(WORKSPACE_ROOT, 'README.md');
const ARCHITECTURE = path.join(WORKSPACE_ROOT, 'docs', 'architecture.md');
const MAIN_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'server', 'main.js');

function readText(file: string): string {
  return readFileSync(file, 'utf8');
}

function readBytes(file: string): Buffer {
  return readFileSync(file);
}

/** 本机可用的 PowerShell 引擎（Windows 优先 5.1；Linux CI 只有 pwsh）。 */
function findEngines(): string[] {
  const candidates = process.platform === 'win32' ? ['powershell.exe', 'pwsh'] : ['pwsh', 'powershell'];
  const engines: string[] = [];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (probe.error === undefined && probe.status === 0) engines.push(candidate);
  }
  return engines;
}

/** 用指定引擎解析脚本，返回错误文本（空 = 0 错误）。 */
function parseErrors(engine: string, scriptPath: string): string {
  const literal = scriptPath.replace(/'/g, "''");
  const command = [
    '$errors = $null; $tokens = $null;',
    `[void][System.Management.Automation.Language.Parser]::ParseFile('${literal}', [ref]$tokens, [ref]$errors);`,
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { $_.Message }; exit 1 };',
    'exit 0',
  ].join(' ');
  const run = spawnSync(engine, ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(run.error, undefined, `无法执行 ${engine}: ${String(run.error)}`);
  return run.status === 0 ? '' : `${run.stdout ?? ''}${run.stderr ?? ''}`;
}

// ---------------------------------------------------------------------------
// dot-source 行为探针（临时目录 + 注入 fake；不启动 UI/子进程/Mutex）
// ---------------------------------------------------------------------------

const PROBE_SCRIPT = String.raw`param([string]$HomeDir, [string]$RepoRoot)
$ErrorActionPreference = 'Stop'
$script:Result = [ordered]@{}
trap {
    $file = [IO.Path]::GetFileName($_.InvocationInfo.ScriptName)
    Write-Output ('T8FAIL:' + $file + ':' + $_.InvocationInfo.ScriptLineNumber + ':' + $_.Exception.GetType().Name)
    exit 1
}

# 无桌面的 runner 可能没有 Startup 文件夹。有桌面时也不能假定原先没有快捷方式。
function Get-StartupSnapshot {
    $startup = [Environment]::GetFolderPath('Startup')
    if ([string]::IsNullOrWhiteSpace($startup)) { return 'no-folder' }
    $link = Join-Path $startup 'Synaptex 托盘.lnk'
    if (-not [IO.File]::Exists($link)) { return 'no-link' }
    return [IO.File]::GetLastWriteTimeUtc($link).Ticks
}
$startupBefore = Get-StartupSnapshot

. (Join-Path $RepoRoot 'tray-host\synaptex-tray.ps1')
. (Join-Path $RepoRoot 'tray-host\install.ps1')
$script:RepoRoot = $RepoRoot
$script:DataDir = $HomeDir
$script:LogDir = Join-Path $HomeDir 'logs'
[void][System.IO.Directory]::CreateDirectory($script:LogDir)
$script:LogPath = Join-Path $script:LogDir 'tray.log'
$script:ServicePort = 4322
$script:ProbeUrl = 'http://127.0.0.1:4322'
$script:ServiceUrl = 'http://127.0.0.1:4318'
$script:HealthUrl = ''
$script:FakeAlive = $true
$script:ExitCount = 0
$script:ShutdownCount = 0
$script:StartCount = 0

# --- F2：三种预检失败 -------------------------------------------------------
function Find-NodeExe { return $null }
$r = Start-ServiceChild
$script:Result.f2_no_node = [ordered]@{ ok = [bool]$r; kind = $script:LastStartFailureKind; hintLen = ([string]$script:LastStartFailureHint).Length }

function Find-NodeExe { return 'C:\Program Files\nodejs\node.exe' }
$savedRepo = $script:RepoRoot
$script:RepoRoot = (Join-Path $HomeDir 'empty-repo')
$r = Start-ServiceChild
$script:Result.f2_no_entry = [ordered]@{ ok = [bool]$r; kind = $script:LastStartFailureKind; hintLen = ([string]$script:LastStartFailureHint).Length }
$script:RepoRoot = $savedRepo

function Test-PortFree { param([Parameter(Mandatory = $true)][int]$Port) return $false }
$r = Start-ServiceChild
$script:Result.f2_port_busy = [ordered]@{ ok = [bool]$r; kind = $script:LastStartFailureKind; hintLen = ([string]$script:LastStartFailureHint).Length }

# --- F1：两次用户重启都必须重新走优雅停 --------------------------------------
function Test-ChildAlive { return [bool]$script:FakeAlive }
function Request-ServiceShutdown {
    param([Parameter(Mandatory = $true)][string]$Url)
    $script:ShutdownCount += 1
    $script:ShutdownTask = [pscustomobject]@{ IsCompleted = $false }
    $script:ShutdownStatus = $null
    return $true
}
function Complete-ShutdownRequest { return 'pending' }
$script:State = 'Running'
$script:ShutdownStatus = 202
$script:QuitDeadline = (Get-Date).AddSeconds(-1)
$script:RestartCount = 0
$script:FirstFailureAt = $null
Restart-Service
$script:Result.f1_after_restart = [ordered]@{
    statusNull = ($null -eq $script:ShutdownStatus)
    deadlineNull = ($null -eq $script:QuitDeadline)
    phase = $script:RestartPhase
}
Invoke-WatchdogTick
$script:Result.f1_tick1 = [ordered]@{
    count = $script:ShutdownCount
    deadlineFuture = ($script:QuitDeadline -gt (Get-Date))
    phase = $script:RestartPhase
}
$script:FakeAlive = $false
Invoke-WatchdogTick
$script:Result.f1_stopped = [ordered]@{ phase = $script:RestartPhase }
$script:State = 'Running'
$script:FakeAlive = $true
Restart-Service
Invoke-WatchdogTick
$script:Result.f1_tick2 = [ordered]@{
    count = $script:ShutdownCount
    statusNull = ($null -eq $script:ShutdownStatus)
    phase = $script:RestartPhase
}

# --- F3：探测 URL 与权威 URL 分离 --------------------------------------------
$cfgDir = Join-Path $HomeDir 'cfg'
[void][System.IO.Directory]::CreateDirectory($cfgDir)
[System.IO.File]::WriteAllText((Join-Path $cfgDir 'config.json'), '{"server":{"host":"127.0.0.1","port":4322}}')
[System.IO.File]::WriteAllText((Join-Path $cfgDir 'synaptex.lock'), '{"url":"http://127.0.0.1:4318","pid":1}')
$probeUrl = Resolve-ProbeUrl -DataDir $cfgDir -Port 4322
$authUrl = Resolve-ServiceUrl -DataDir $cfgDir -Port 4322
$script:Result.f3 = [ordered]@{
    probeIsNew = ($probeUrl -eq 'http://127.0.0.1:4322')
    authorityIsLock = ($authUrl -eq 'http://127.0.0.1:4318')
}

function Test-ServiceHealth {
    param([Parameter(Mandatory = $true)][string]$Url, [Parameter(Mandatory = $true)][int]$TimeoutMs)
    $script:HealthUrl = $Url
    return $true
}
$script:DataDir = $cfgDir
$script:State = 'Starting'
$script:ChildPid = 1
$script:ProbeUrl = 'http://127.0.0.1:4322'
$script:ServiceUrl = 'http://127.0.0.1:4318'
$script:StartDeadline = (Get-Date).AddSeconds(30)
$script:FakeAlive = $true
Invoke-WatchdogTick
$script:Result.f3_tick = [ordered]@{
    state = $script:State
    healthUrl = $script:HealthUrl
    serviceUrl = $script:ServiceUrl
}

# --- 状态机 ----------------------------------------------------------------
$script:State = 'Starting'
$script:FakeAlive = $false
$script:StartDeadline = (Get-Date).AddSeconds(30)
Invoke-WatchdogTick
$script:Result.sm_start_dead = [ordered]@{ state = $script:State }

$script:State = 'Running'
$script:FakeAlive = $false
$script:RestartCount = 0
$script:FirstFailureAt = $null
$script:RestartAt = $null
Invoke-WatchdogTick
$script:Result.sm_crash = [ordered]@{
    state = $script:State
    count = $script:RestartCount
    phase = $script:RestartPhase
    delayFuture = ($script:RestartAt -gt (Get-Date))
}

function Start-ServiceChild { $script:StartCount += 1; $script:ChildPid = 1; return $true }
$script:RestartAt = (Get-Date).AddSeconds(-1)
Invoke-WatchdogTick
$script:Result.sm_restart_start = [ordered]@{ state = $script:State; startCount = $script:StartCount }

function Test-ServiceHealth {
    param([Parameter(Mandatory = $true)][string]$Url, [Parameter(Mandatory = $true)][int]$TimeoutMs)
    return $false
}
$script:State = 'Attached'
$script:HealthFailStreak = 0
for ($i = 0; $i -lt 3; $i++) { Invoke-WatchdogTick }
$script:Result.sm_attached = [ordered]@{ state = $script:State; streak = $script:HealthFailStreak }

$prevShutdown = $script:ShutdownCount
$script:FakeAlive = $true
Restart-Service
$script:Result.sm_attach_restart = [ordered]@{
    state = $script:State
    added = ($script:ShutdownCount - $prevShutdown)
}

function Exit-Tray { param([string]$Reason = 'user') $script:ExitCount += 1 }
$script:State = 'Quitting'
$script:QuitPhase = 'Requested'
$script:OwnChild = $false
$script:FakeAlive = $false
Invoke-WatchdogTick
Invoke-WatchdogTick
$script:Result.sm_quit_no_child = [ordered]@{ exitCount = $script:ExitCount; phase = $script:QuitPhase }

$script:State = 'Quitting'
$script:QuitPhase = 'Requested'
$script:OwnChild = $true
$script:FakeAlive = $true
$script:ShutdownCount = 0
$script:ShutdownTask = $null
$script:ShutdownStatus = $null
Invoke-WatchdogTick
$script:Result.sm_quit_own = [ordered]@{
    phase = $script:QuitPhase
    count = $script:ShutdownCount
    deadlineFuture = ($script:QuitDeadline -gt (Get-Date))
}

# --- dataDir / 端口优先级（只测 SYNAPTEX_HOME 分支，不触碰 APPDATA） ----------
$env:SYNAPTEX_HOME = $HomeDir
$resolvedData = Resolve-DataDir
$script:Result.data_dir = [ordered]@{
    homeWins = ($resolvedData -ieq [System.IO.Path]::GetFullPath($HomeDir))
}
$env:SYNAPTEX_PORT = '4323'
$portEnv = Resolve-ServicePort -DataDir $cfgDir
Remove-Item Env:\SYNAPTEX_PORT
$portCfg = Resolve-ServicePort -DataDir $cfgDir
$portDefault = Resolve-ServicePort -DataDir (Join-Path $HomeDir 'empty-repo')
$script:Result.port = [ordered]@{
    env = $portEnv
    config = $portCfg
    default = $portDefault
    envWins = ($portEnv -eq 4323)
    cfgUsed = ($portCfg -eq 4322)
}

# --- 日志脱敏 --------------------------------------------------------------
$noteValue = 'http://user:pass@host/a' + [char]10 + 'next'
Write-TrayLog -Level INFO -Event 'evil-event' -Data @{
    'api-key' = 'SECRET-VALUE'
    'token' = 'SECRET2'
    'note' = $noteValue
    'long' = ('x' * 300)
    'ok' = 'yes'
}
$logText = [System.IO.File]::ReadAllText($script:LogPath)
$script:Result.log_guard = [ordered]@{
    unlisted = $logText.Contains('unlisted-event')
    rawName = $logText.Contains('raw=evil-event')
    noSecret = ((-not $logText.Contains('SECRET-VALUE')) -and (-not $logText.Contains('SECRET2')))
    redactedUserinfo = $logText.Contains('http://<redacted>@host/a')
    newlineFlattened = (( -not $logText.Contains('host/a' + [char]13)) -and (-not $logText.Contains('host/a' + [char]10)))
    truncated = $logText.Contains(('x' * 200) + '...')
    keptFields = ($logText.Contains('note=') -and $logText.Contains('ok=yes'))
    skipped = $logText.Contains('skipped-fields=2')
}

# --- install.ps1：临时 StartupDir -------------------------------------------
$startupDir = Join-Path $HomeDir 'startup'
$script:Result.install = [ordered]@{}
$script:Result.install.statusEmpty = (Invoke-InstallMain -Status -StartupDir $startupDir)
$script:Result.install.enable = (Invoke-InstallMain -Enable -StartupDir $startupDir)
$lnk = Join-Path $startupDir 'Synaptex 托盘.lnk'
$script:Result.install.lnkExists = (Test-Path -LiteralPath $lnk -PathType Leaf)
$details = Get-ShortcutDetails -Path $lnk
$script:Result.install.targetIsWscript = ([System.IO.Path]::GetFileName([string]$details.TargetPath) -ieq 'wscript.exe')
$script:Result.install.argsHasVbs = (([string]$details.Arguments).Contains('synaptex-tray.vbs'))
$script:Result.install.owned = (Test-ShortcutOwned -Path $lnk -VbsPath (Join-Path $RepoRoot 'tray-host\synaptex-tray.vbs'))
$script:Result.install.statusInstalled = (Invoke-InstallMain -Status -StartupDir $startupDir)
$script:Result.install.disable = (Invoke-InstallMain -Disable -StartupDir $startupDir)
$script:Result.install.lnkGone = (-not (Test-Path -LiteralPath $lnk -PathType Leaf))
$script:Result.install.disableAgain = (Invoke-InstallMain -Disable -StartupDir $startupDir)

$shell = New-Object -ComObject WScript.Shell
try {
    $foreignPath = Join-Path $startupDir 'foreign.lnk'
    $foreign = $shell.CreateShortcut($foreignPath)
    $foreign.TargetPath = 'C:\Windows\System32\notepad.exe'
    $foreign.Save()
    [IO.File]::Move($foreignPath, $lnk)
} finally {
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } catch { }
}
$script:Result.install.refuse = (Invoke-InstallMain -Disable -StartupDir $startupDir)
$script:Result.install.refusedKept = (Test-Path -LiteralPath $lnk -PathType Leaf)
# 留下被拒绝删除的外部快捷方式，最终由 cleanupTempDir 统一清理。
$script:Result.install.mutual = (Invoke-InstallMain -Enable -Disable -StartupDir $startupDir)

# --- 真实用户 Startup：只读（不写/不删） ------------------------------------
$script:Result.startupUnchanged = ($startupBefore -eq (Get-StartupSnapshot))

$json = $script:Result | ConvertTo-Json -Depth 8 -Compress
Write-Output ('T8PROBE:' + $json)
`;

interface ProbePayload {
  [key: string]: any;
}

function runDotSourceProbe(engine: string): ProbePayload {
  const home = makeTempDir('t8-probe-');
  try {
    mkdirSync(path.join(home, 'empty-repo'), { recursive: true });
    mkdirSync(path.join(home, 'startup'), { recursive: true });
    const probePath = path.join(home, 'probe.ps1');
    writeFileSync(probePath, `\uFEFF${PROBE_SCRIPT}`, 'utf8');
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'psmodulepath') delete env[key];
    }
    const run = spawnSync(
      engine,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', probePath, home, WORKSPACE_ROOT],
      { encoding: 'utf8', timeout: 120_000, env },
    );
    assert.equal(run.error, undefined, `无法执行 ${engine}: ${String(run.error)}`);
    const failure = /^T8FAIL:([\w.-]+:\d+:\w+)\r?$/m.exec(run.stdout ?? '');
    if (failure) throw Object.assign(new Error(`${engine} ${failure[1]}`), { code: failure[1] });
    assert.equal(run.status, 0, `${engine} 探针失败：${run.stderr}`);
    const marker = (run.stdout ?? '').split(/\r?\n/).find((line) => line.startsWith('T8PROBE:'));
    assert.ok(marker, `${engine} 探针未输出 T8PROBE：${run.stdout}\n${run.stderr}`);
    return JSON.parse(marker.slice('T8PROBE:'.length)) as ProbePayload;
  } finally {
    cleanupTempDir(home);
  }
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

describe('T8 独立验收：四件套 / 双引擎解析 / 编码', () => {
  it('四件套齐全且非占位；两个 .ps1 UTF-8 BOM；VBS 纯 ASCII 且隐藏启动', (t) => {
    for (const file of [TRAY_PS1, TRAY_VBS, INSTALL_PS1, TRAY_README]) {
      assert.equal(existsSync(file), true, `缺少 ${path.relative(WORKSPACE_ROOT, file)}`);
    }
    // 非占位：脚本与说明都应是实际规模。
    assert.ok(readBytes(TRAY_PS1).length > 40_000, 'synaptex-tray.ps1 过小（疑似占位）');
    assert.ok(readBytes(INSTALL_PS1).length > 8_000, 'install.ps1 过小（疑似占位）');
    assert.ok(readBytes(TRAY_VBS).length > 500, 'vbs 过小（疑似占位）');
    assert.ok(readBytes(TRAY_README).length > 4_000, 'tray-host/README.md 过小（疑似占位）');

    for (const file of [TRAY_PS1, INSTALL_PS1]) {
      const bytes = readBytes(file);
      assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${path.basename(file)} 必须是 UTF-8 BOM`);
    }

    const vbs = readText(TRAY_VBS);
    const vbsBytes = readBytes(TRAY_VBS);
    assert.equal(vbsBytes.some((byte) => byte > 0x7f), false, 'VBS 必须纯 ASCII（WSH 按 ANSI 解码）');
    assert.equal((vbs.match(/"/g) ?? []).length % 2, 0, 'VBS 引号必须成对');
    for (const needle of ['WScript.Shell', 'sh.Run cmd, 0, False', 'synaptex-tray.ps1', 'powershell.exe',
      '-ExecutionPolicy Bypass', '-NonInteractive', 'WScript.Quit 1', 'MsgBox', 'CurrentDirectory']) {
      assert.ok(vbs.includes(needle), `VBS 缺少 ${needle}`);
    }
    assert.doesNotMatch(vbs, /DeleteFile|RegWrite|Shell\.Application|WScript\.Network/i, 'VBS 不得做文件/注册表/网络操作');

    const engines = findEngines();
    if (engines.length === 0) {
      t.skip('未找到 PowerShell 引擎（不在 Windows 且无 pwsh），跳过解析用例');
      return;
    }
    for (const engine of engines) {
      for (const file of [TRAY_PS1, INSTALL_PS1]) {
        assert.equal(parseErrors(engine, file), '', `${engine} 解析 ${path.basename(file)} 报错`);
      }
    }
    // 至少能验证一个引擎；Windows 上应有 5.1 + pwsh 两个。
    if (process.platform === 'win32') {
      assert.ok(engines.includes('powershell.exe'), 'Windows 上应可用 Windows PowerShell 5.1');
    }
  });

  it('无 PS7-only 语法（5.1 兼容底线）', () => {
    for (const file of [TRAY_PS1, INSTALL_PS1]) {
      const text = readText(file);
      assert.doesNotMatch(text, /\?\?/, `${path.basename(file)} 不得用 ??`);
      assert.doesNotMatch(text, /\?\./, `${path.basename(file)} 不得用 ?.`);
      assert.doesNotMatch(text, /-Parallel\b/, `${path.basename(file)} 不得用 -Parallel`);
      assert.doesNotMatch(text, /\$PSStyle\b/, `${path.basename(file)} 不得用 $PSStyle`);
    }
  });
});

describe('T8 独立验收：安全与进程模型（静态）', () => {
  it('单实例只 Global；唯一服务入口；无第二套启动', () => {
    const tray = readText(TRAY_PS1);
    assert.ok(tray.includes("'Global\\SynaptexTray'"), '必须使用 Global\\SynaptexTray');
    assert.equal(tray.includes('Local\\SynaptexTray'), false, '不得降级 Local\\');
    assert.equal(readText(INSTALL_PS1).includes('Global\\SynaptexTray'), false, '安装器不参与单实例');

    // 所有 Start-Process 只允许：服务入口（$nodeExe）或打开页面（$Url/$openUrl）；注释/说明行不计。
    const startProcessLines = tray
      .split(/\r?\n/)
      .filter((line) => line.includes('Start-Process') && line.includes('-FilePath'));
    assert.ok(startProcessLines.length >= 3, '应含服务启动 + 两处打开页面');
    for (const line of startProcessLines) {
      assert.match(
        line,
        /-FilePath\s+(\$nodeExe|\$Url|"\$\(\$openUrl\)\/settings")/,
        `意外的 Start-Process 目标：${line.trim()}`,
      );
    }
    assert.match(tray, /Start-Process -FilePath \$nodeExe/, '服务入口必须经 $nodeExe 启动');
    assert.ok(tray.includes('dist/src/server/main.js'), '服务入口路径固定');
    assert.doesNotMatch(tray, /Start-Job/, '不得使用 Start-Job');
    assert.doesNotMatch(tray, /Start-Process[^\n]*(?:powershell|npm|cmd|wscript)/i, '不得经其它程序启动服务');
  });

  it('无注册表写入；无按名杀；CIM 断言先于 Kill；无递归删除', () => {
    const scripts = [readText(TRAY_PS1), readText(INSTALL_PS1), readText(TRAY_VBS)];
    for (const text of scripts) {
      assert.doesNotMatch(text, /HKCU:|HKLM:|Registry::|New-ItemProperty|Set-ItemProperty|reg\s+add|RegWrite/i);
    }
    const tray = readText(TRAY_PS1);
    assert.doesNotMatch(tray, /Stop-Process\s+-Name|taskkill|\/IM\s/i, '不得按名杀进程');
    const cimIndex = tray.indexOf('Get-CimInstance Win32_Process');
    const killIndex = tray.indexOf('$script:Child.Kill()');
    const forceIndex = tray.indexOf('Stop-Process -Id $childPid');
    assert.ok(cimIndex > 0, '强杀前必须有 CIM 查询');
    assert.ok(killIndex > 0, '必须有 Child.Kill');
    assert.ok(forceIndex > 0, '必须有 Stop-Process -Id 兜底');
    assert.ok(cimIndex < killIndex, 'CIM 命令行断言必须先于 Kill');
    assert.ok(killIndex < forceIndex, 'Kill 失败兜底才用 Stop-Process -Id');
    assert.ok(tray.includes('CommandLine'), 'CIM 必须校验 CommandLine');
    assert.doesNotMatch(tray, /Remove-Item/, '托盘脚本不得直接删除文件');
    const install = readText(INSTALL_PS1);
    assert.equal((install.match(/Remove-Item/g) ?? []).length, 1, '安装器只允许一处删除');
    assert.match(install, /Remove-Item\s+-LiteralPath/, '删除必须用 -LiteralPath');
    assert.doesNotMatch(install, /Remove-Item[^\n]*-Recurse/, '不得递归删除');
  });

  it('shutdown 三条件：JSON + X-Synaptex-Request + 不带 Origin；断言 202；≤10s + 5s 兜底', () => {
    const tray = readText(TRAY_PS1);
    assert.match(tray, /api\/shutdown/);
    assert.match(tray, /StringContent\('\[\]\{\}'|StringContent\('\{\}'/, 'body 必须是 JSON 空对象');
    assert.match(tray, /'application\/json'/, 'Content-Type 必须是 application/json');
    assert.match(tray, /Headers\.Add\('X-Synaptex-Request', '1'\)/, '必须带自定义请求头');
    assert.match(tray, /HttpMethod\]::Post/, '必须是 POST');
    assert.match(tray, /\$script:ShutdownStatus -eq 202/, '必须断言 202');
    assert.match(tray, /ShutdownTimeoutSec = 10/, '优雅停上限 10s');
    assert.match(tray, /ForceKillTimeoutSec = 5/, '强杀兜底 5s');
    // 不得设置任何 Origin 请求头（注释可讲「不带 Origin」）。
    for (const pattern of [
      /Headers\.Add\s*\(\s*['"]Origin['"]/i,
      /Headers\.TryAddWithoutValidation\s*\(\s*['"]Origin['"]/i,
      /Headers\s*\[\s*['"]Origin['"]\s*\]/i,
      /-Headers[^\n]*Origin/i,
    ]) {
      assert.doesNotMatch(tray, pattern, `不得设置 Origin 头：${String(pattern)}`);
    }
  });
});

describe('T8 独立验收：常量 / 状态 / 日志 / 文档（静态）', () => {
  it('退避 1/2/5 与最多 3 次；各产品文件无 1/2/5/10 残留', () => {
    const tray = readText(TRAY_PS1);
    assert.match(tray, /RestartBackoffSec = @\(1, 2, 5\)/, '退避必须是 1/2/5');
    assert.match(tray, /MaxRestarts = 3/, '最多 3 次重启');
    assert.match(tray, /RestartWindowSec = 60/, '60s 崩溃窗口');
    const docs = [tray, readText(TRAY_README), readText(ROOT_README), readText(ARCHITECTURE)];
    for (const text of docs) {
      assert.doesNotMatch(text, /1\/2\/5\/10|1s\/2s\/5s\/10s/, '文档不得再写 10s 档');
    }
  });

  it('日志事件/字段白名单与 dataDir 三优先级同源', () => {
    const tray = readText(TRAY_PS1);
    for (const event of ['tray-start', 'tray-attach-existing', 'tray-exit', 'data-dir', 'service-start',
      'service-ready', 'service-exit', 'service-restart', 'shutdown-request', 'service-killed',
      'health-fail', 'mutex-fail', 'log-fail', 'tray-notice', 'unlisted-event', 'service-exit-unexpected']) {
      assert.ok(tray.includes(`'${event}'`), `事件白名单缺少 ${event}`);
    }
    assert.match(tray, /\^\[a-z\]\[a-z0-9-\]\{0,23\}\$/, '字段名白名单正则缺失');
    assert.match(tray, /key\|token\|secret\|password\|env\|header\|body/, '敏感字段名过滤缺失');
    assert.match(tray, /ConvertTo-TrayLogText/, '日志值净化函数缺失');
    assert.match(tray, /substring\(0, 200\)|Substring\(0, 200\)/i, '日志值应截断 200');
    // dataDir 优先级顺序：SYNAPTEX_HOME → APPDATA → USERPROFILE/.synaptex。
    const home = tray.indexOf('SYNAPTEX_HOME');
    const appdata = tray.indexOf('APPDATA');
    const profile = tray.indexOf('USERPROFILE');
    assert.ok(home > 0 && appdata > 0 && profile > 0, 'dataDir 三优先级标记缺失');
    assert.ok(home < appdata && appdata < profile, 'dataDir 优先级顺序必须是 HOME → APPDATA → USERPROFILE');
    assert.ok(tray.includes("'.synaptex'"), '缺少 ~/.synaptex 回落');
  });

  it('菜单五项 / attach 拒重启 / 全局异常处理 / F1-F3 关键函数', () => {
    const tray = readText(TRAY_PS1);
    for (const label of ['打开管理页', '打开会话页', '复制服务地址', '重启服务', '退出']) {
      assert.ok(tray.includes(`'${label}'`), `菜单缺少「${label}」`);
    }
    assert.match(tray, /\/settings/, '单击应打开 /settings');
    assert.match(tray, /\/settings#sessions/, '会话菜单应指向服务台的会话视图');
    // Attached 下拒绝重启（不接管外部服务）。
    assert.match(tray, /State -eq 'Attached'[\s\S]{0,400}无法重启/, 'Attached 必须拒绝重启');
    // 全局异常处理器只记类型。
    assert.match(tray, /add_ThreadException/);
    assert.match(tray, /add_UnhandledException/);
    assert.match(tray, /'error-class'/);
    // F1 / F2 / F3 关键结构。
    assert.match(tray, /function Reset-ShutdownRequest/);
    assert.match(tray, /Reset-ShutdownRequest\s*\n\s*\$script:RestartCount = 0/, 'Restart-Service 必须重置 shutdown 状态');
    for (const kind of ['no-node', 'no-entry', 'port-busy']) assert.ok(tray.includes(`'${kind}'`), `缺少预检 kind ${kind}`);
    assert.match(tray, /Start-Sleep -Milliseconds 2000/, 'no-node/no-entry 必须留 2s 给气泡可见');
    assert.match(tray, /function Resolve-ProbeUrl/);
    assert.match(tray, /Test-ServiceHealth -Url \$script:ProbeUrl/, 'Starting/attach 必须用探测 URL');
    assert.match(tray, /function Stop-TrayUi/);
    assert.match(tray, /Menu\.Dispose\(\)/, '菜单必须释放');
  });

  it('install.ps1：三条件删除守卫顺序 + 默认 -Status + 退出码', () => {
    const install = readText(INSTALL_PS1);
    assert.match(install, /GetFolderPath\('Startup'\)/, '默认必须用当前用户 Startup');
    assert.match(install, /\$StartupDir/, '必须支持 -StartupDir 注入');
    assert.match(install, /deploy\\deploy-common\.ps1/);
    assert.match(install, /New-SynaptexShortcut -ShortcutPath/);
    const common = readText(path.join(WORKSPACE_ROOT, 'deploy', 'deploy-common.ps1'));
    assert.match(common, /WScript\.Shell/);
    assert.match(common, /CreateShortcut/);
    assert.match(install, /wscript\.exe/i, '快捷方式目标必须是 wscript.exe');
    assert.match(install, /Test-ShortcutOwned/);
    // 三条件顺序：打印绝对路径 → 父目录断言 → 目标断言 → 删除。
    const printIndex = install.indexOf('快捷方式绝对路径');
    const parentIndex = install.indexOf('父目录不是目标 Startup');
    const ownedIndex = install.indexOf('拒绝删除：快捷方式目标/参数不指向本仓库');
    const removeIndex = install.indexOf('Remove-Item -LiteralPath');
    assert.ok(printIndex > 0 && parentIndex > 0 && ownedIndex > 0, '删除三条件缺少');
    assert.ok(printIndex < parentIndex && parentIndex < ownedIndex && ownedIndex < removeIndex, '三条件顺序必须打印→父目录→目标→删除');
    assert.match(install, /if \(-not \$Enable -and -not \$Disable\) \{ \$Status = \$true \}/, '缺省必须 -Status');
    assert.match(install, /\$Enable -and \$Disable[\s\S]{0,200}return 2/, '-Enable/-Disable 互斥 exit 2');
    assert.match(install, /return 1/);
  });

  it('文档一致性：根 README 托盘入口、tray README 章节、architecture §20', () => {
    const root = readText(ROOT_README);
    for (const needle of ['tray-host/synaptex-tray.vbs', '无控制台', 'tray.log', 'install.ps1', '/settings', '托盘']) {
      assert.ok(root.includes(needle), `根 README 缺少 ${needle}`);
    }
    const trayReadme = readText(TRAY_README);
    for (const section of ['## 前置条件', '## 启动', '## 托盘交互', '## 退出 / 重启 / 崩溃', '## 日志与数据目录',
      '## 开机自启（可选，默认关闭）', '## 排障', '## 安全边界', '## 已知限制']) {
      assert.ok(trayReadme.includes(section), `tray README 缺少章节 ${section}`);
    }
    for (const needle of ['Global\\SynaptexTray', '1s/2s/5s', '不写系统注册表', '拒绝删除']) {
      assert.ok(trayReadme.includes(needle), `tray README 缺少 ${needle}`);
    }
    const arch = readText(ARCHITECTURE);
    for (const section of ['## 20. M2 T8 原生 Windows 托盘宿主', '### 20.1 文件与职责', '### 20.2 启动、健康与单实例',
      '### 20.3 attach、退出、重启与崩溃', '### 20.4 日志与安全边界', '### 20.5 已知限制']) {
      assert.ok(arch.includes(section), `architecture 缺少 ${section}`);
    }
  });
});

describe('T8 独立验收：dot-source 行为探针（不启动托盘）', () => {
  it('F1/F2/F3 + 状态机 + 日志脱敏 + install 临时目录（PS5.1 与 pwsh 结果一致）', (t) => {
    if (process.platform !== 'win32') return t.skip('需要 Windows Forms 和 WScript.Shell COM，脚本解析另行验证');
    const engines = findEngines();
    if (engines.length === 0) {
      t.skip('未找到 PowerShell 引擎，跳过 dot-source 行为探针');
      return;
    }
    const results = engines.map((engine) => ({ engine, payload: runDotSourceProbe(engine) }));

    for (const { engine, payload } of results) {
      const ctx = `${engine}`;
      // F2：三种预检失败都返回 false + 具体 kind。
      assert.equal(payload.f2_no_node?.ok, false, `${ctx} no-node ok`);
      assert.equal(payload.f2_no_node?.kind, 'no-node', `${ctx} no-node kind`);
      assert.ok(payload.f2_no_node?.hintLen > 0, `${ctx} no-node hint 不能为空`);
      assert.equal(payload.f2_no_entry?.ok, false, `${ctx} no-entry ok`);
      assert.equal(payload.f2_no_entry?.kind, 'no-entry', `${ctx} no-entry kind`);
      assert.equal(payload.f2_port_busy?.ok, false, `${ctx} port-busy ok`);
      assert.equal(payload.f2_port_busy?.kind, 'port-busy', `${ctx} port-busy kind`);

      // F1：第二次重启也重新发 shutdown（count 1 → 2），不直接强杀。
      assert.equal(payload.f1_after_restart?.statusNull, true, `${ctx} 重启应清 ShutdownStatus`);
      assert.equal(payload.f1_after_restart?.deadlineNull, true, `${ctx} 重启应清 QuitDeadline`);
      assert.equal(payload.f1_after_restart?.phase, 'Stop', `${ctx} 有子进程时先 Stop`);
      assert.equal(payload.f1_tick1?.count, 1, `${ctx} 第一次重启应发 shutdown`);
      assert.equal(payload.f1_tick1?.deadlineFuture, true, `${ctx} 应设新 deadline`);
      assert.equal(payload.f1_stopped?.phase, 'Start', `${ctx} 子进程退出后转 Start`);
      assert.equal(payload.f1_tick2?.count, 2, `${ctx} 第二次重启必须再发 shutdown`);
      assert.equal(payload.f1_tick2?.statusNull, true, `${ctx} 第二轮 status 应重置`);

      // F3：探测用新端口、权威锁 URL；Starting tick 先探测、健康后才用锁 URL。
      assert.equal(payload.f3?.probeIsNew, true, `${ctx} 探测 URL 应使用 config 新端口`);
      assert.equal(payload.f3?.authorityIsLock, true, `${ctx} 权威 URL 应取锁文件`);
      assert.equal(payload.f3_tick?.state, 'Running', `${ctx} health ok 应转 Running`);
      assert.equal(payload.f3_tick?.healthUrl, 'http://127.0.0.1:4322', `${ctx} Starting 必须探新端口`);
      assert.equal(payload.f3_tick?.serviceUrl, 'http://127.0.0.1:4318', `${ctx} 就绪后权威 URL 才取锁值`);

      // 状态机。
      assert.equal(payload.sm_start_dead?.state, 'Failed', `${ctx} Starting 子进程死 → Failed`);
      assert.equal(payload.sm_crash?.state, 'Restarting', `${ctx} Running 崩溃 → Restarting`);
      assert.equal(payload.sm_crash?.count, 1, `${ctx} 崩溃计数 1`);
      assert.equal(payload.sm_crash?.delayFuture, true, `${ctx} 退避时间在未来`);
      assert.equal(payload.sm_restart_start?.state, 'Starting', `${ctx} 到点重启 → Starting`);
      assert.equal(payload.sm_restart_start?.startCount, 1, `${ctx} 只启动一次`);
      assert.equal(payload.sm_attached?.state, 'Attached', `${ctx} Attached 不迁移`);
      assert.equal(payload.sm_attached?.streak, 3, `${ctx} 连续 3 次失败计数`);
      assert.equal(payload.sm_attach_restart?.state, 'Attached', `${ctx} Attached 拒绝重启`);
      assert.equal(payload.sm_attach_restart?.added, 0, `${ctx} Attached 不得发 shutdown`);
      assert.equal(payload.sm_quit_no_child?.exitCount, 1, `${ctx} 无子进程退出只 Exit 一次`);
      assert.equal(payload.sm_quit_own?.phase, 'Waiting', `${ctx} 有子进程先 Waiting`);
      assert.equal(payload.sm_quit_own?.count, 1, `${ctx} 有子进程必须发 shutdown`);
      assert.equal(payload.sm_quit_own?.deadlineFuture, true, `${ctx} 退出 deadline 在未来`);

      // dataDir/端口优先级（只测 SYNAPTEX_HOME 分支，未触碰真实 APPDATA）。
      assert.equal(payload.data_dir?.homeWins, true, `${ctx} SYNAPTEX_HOME 优先`);
      assert.equal(payload.port?.env, 4323, `${ctx} env 端口优先`);
      assert.equal(payload.port?.config, 4322, `${ctx} 无 env 时读 config`);
      assert.equal(payload.port?.default, 4318, `${ctx} 回落 4318`);

      // 日志脱敏：未知事件归一、敏感字段名丢弃、userinfo 打码、单行、截断。
      assert.equal(payload.log_guard?.unlisted, true, `${ctx} 未知事件应归一 unlisted-event`);
      assert.equal(payload.log_guard?.rawName, true, `${ctx} 原始事件名应保留 raw=`);
      assert.equal(payload.log_guard?.noSecret, true, `${ctx} 敏感字段值不得入日志`);
      assert.equal(payload.log_guard?.redactedUserinfo, true, `${ctx} URL userinfo 必须打码`);
      assert.equal(payload.log_guard?.newlineFlattened, true, `${ctx} 日志值必须单行`);
      assert.equal(payload.log_guard?.truncated, true, `${ctx} 超长值必须截断`);
      assert.equal(payload.log_guard?.keptFields, true, `${ctx} 普通字段应保留`);
      assert.equal(payload.log_guard?.skipped, true, `${ctx} 应记录 skipped-fields=2`);

      // install.ps1 临时目录：启用/状态/删除/拒绝/互斥。
      assert.equal(payload.install?.statusEmpty, 0, `${ctx} 空目录 -Status 应 0`);
      assert.equal(payload.install?.enable, 0, `${ctx} -Enable 应 0`);
      assert.equal(payload.install?.lnkExists, true, `${ctx} -Enable 应创建 .lnk`);
      assert.equal(payload.install?.targetIsWscript, true, `${ctx} 目标应为 wscript.exe`);
      assert.equal(payload.install?.argsHasVbs, true, `${ctx} 参数应指向本仓库 vbs`);
      assert.equal(payload.install?.owned, true, `${ctx} 应识别为本仓库快捷方式`);
      assert.equal(payload.install?.statusInstalled, 0, `${ctx} 已安装 -Status 应 0`);
      assert.equal(payload.install?.disable, 0, `${ctx} -Disable 应 0`);
      assert.equal(payload.install?.lnkGone, true, `${ctx} -Disable 应删除`);
      assert.equal(payload.install?.disableAgain, 0, `${ctx} 再删应幂等 0`);
      assert.equal(payload.install?.refuse, 1, `${ctx} 非本仓库 .lnk 必须拒绝（exit 1）`);
      assert.equal(payload.install?.refusedKept, true, `${ctx} 拒绝后文件必须保留`);
      assert.equal(payload.install?.mutual, 2, `${ctx} -Enable/-Disable 互斥 exit 2`);

      assert.equal(payload.startupUnchanged, true, `${ctx} 测试不得改变真实 Startup 快捷方式`);
    }

    // 双引擎行为一致（有多个引擎时逐字段比较）。
    if (results.length > 1) {
      assert.deepEqual(results[0]?.payload, results[1]?.payload, 'PS5.1 与 pwsh 行为应一致');
    }
  });
});

describe('T8 独立验收：服务侧退出契约（真实 main.js）', () => {
  it('/health、/settings、POST /mcp/<id> 可用；缺 CSRF 头 403、三条件 202；退出后端口释放', async (t) => {
    const dir = makeTempDir('t8-service-');
    const reserved = await reservePort();
    const port = reserved.port;
    await reserved.release();
    writeFileSync(
      path.join(dir, 'config.json'),
      `${JSON.stringify({ server: { host: '127.0.0.1', port } }, null, 2)}\n`,
      'utf8',
    );
    const { SYNAPTEX_PORT: _omittedPort, ...envWithoutPort } = process.env;
    const child = spawn(process.execPath, [MAIN_PATH], {
      cwd: WORKSPACE_ROOT,
      env: { ...envWithoutPort, SYNAPTEX_HOME: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => stdout.push(chunk));
    child.stderr.on('data', (chunk: string) => stderr.push(chunk));
    try {
      await waitForCondition(
        () => stdout.join('').includes('按 Ctrl+C 停止'),
        20_000,
        () => `stdout=${stdout.join('')}\nstderr=${stderr.join('')}`,
      );
      assert.match(stdout.join(''), new RegExp(`Synaptex 已启动: http://127\\.0\\.0\\.1:${port}`));

      const health = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(health.status, 200);
      assert.equal(((await health.json()) as { status?: string }).status, 'ok');

      const settings = await fetch(`http://127.0.0.1:${port}/settings`);
      assert.equal(settings.status, 200);
      assert.match(settings.headers.get('content-security-policy') ?? '', /default-src 'self'/);

      const endpoint = await registerProjectMcp(`http://127.0.0.1:${port}`, dir);
      const mcp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 't8-independent', version: '0.0.0' },
          },
        }),
      });
      assert.equal(mcp.status, 200);
      assert.equal(mcp.headers.get('mcp-session-id'), null);
      const mcpBody = (await mcp.json()) as { result?: { serverInfo?: { name?: string } } };
      assert.equal(mcpBody.result?.serverInfo?.name, 'synaptex');

      // 托盘退出契约：缺 X-Synaptex-Request → 403（不得静默接受）。
      const denied = await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(denied.status, 403);
      const deniedBody = (await denied.json()) as { error?: { code?: string } };
      assert.equal(deniedBody.error?.code, 'EFORBIDDEN');

      // 三条件齐（JSON + 自定义头 + 不带 Origin）→ 202，随后进程退出、端口释放。
      const shutdown = await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-synaptex-request': '1' },
        body: '{}',
      });
      assert.equal(shutdown.status, 202);
      assert.deepEqual(await shutdown.json(), { ok: true, closing: true });

      const exited = await waitForExit(child, 15_000);
      assert.equal(exited, true, `服务未在 15s 内退出：stdout=${stdout.join('')}\nstderr=${stderr.join('')}`);
      await rebindPort(port);
      t.diagnostic(`main.js 经 /api/shutdown 退出：exitCode=${String(child.exitCode)} signal=${String(child.signalCode)}`);
      // 2026-12-21 修复：/api/shutdown 现在会解除入口的顶层 await，必须正常退出码 0。
      assert.equal(child.exitCode, 0, `经 /api/shutdown 应优雅退出 0；stderr=${stderr.join('')}`);
      assert.doesNotMatch(stderr.join(''), /unsettled top-level await/i);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await waitForExit(child, 5_000);
      cleanupTempDir(dir);
    }
  });
});

// ---------------------------------------------------------------------------
// 子进程 / 端口小工具（本文件自建）
// ---------------------------------------------------------------------------

async function reservePort(): Promise<{ port: number; release: () => Promise<void> }> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    release: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function rebindPort(port: number, attempts = 10): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let remaining = attempts;
    const tryBind = (): void => {
      const server = createNetServer();
      server.once('error', (err: NodeJS.ErrnoException) => {
        remaining -= 1;
        if (remaining > 0 && err.code === 'EADDRINUSE') {
          setTimeout(tryBind, 100);
          return;
        }
        reject(err);
      });
      server.listen(port, '127.0.0.1', () => {
        server.close(() => resolve());
      });
    };
    tryBind();
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  detail: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`等待超时：${detail()}`);
}
