#Requires -Version 5.1
<#
.SYNOPSIS
  Synaptex 原生 Windows 托盘宿主（M2 T8）。

.DESCRIPTION
  本脚本只守护一个 `node dist/src/server/main.js` 服务进程：
  解析数据目录/端口/URL → 单实例 Mutex（`Global\SynaptexTray`）→（外部已在运行则只读 attach）启动子进程 →
  NotifyIcon + 1s 状态机（Starting/Running/Attached/Restarting/Quitting/Failed）→ 退出/重启/崩溃恢复。

  口径（Lead 裁决）：
  - 单实例只认 `Global\SynaptexTray`：创建失败报错退出，**不降级** `Local\`；已存在则打开管理页后退出 0。
  - 服务已由外部启动（`/health` 200 且不是本进程子进程）→ **attach 只读托管**：不接管/不 kill/不重启，退出只关托盘。
  - 退出：`POST /api/shutdown`（JSON + `X-Synaptex-Request: 1`、**不带 Origin**，异步发）→ 轮询子进程 ≤10s →
    超时先 CIM 校验命令行指向本仓库 `dist/src/server/main.js` 才 `Kill()`，5s 未退 → `Stop-Process -Id` 兜底。
  - 崩溃：tick 发现 `HasExited` → 退避重启（1/2/5s，窗口 60s、最多 3 次），连续失败气泡提示后停止。
  - 日志：托盘 `<dataDir>/logs/tray.log`（事件/字段白名单、脱敏）；子进程 `service.{out,err}.log`。三份都不含密钥/请求头/body。

  可测试性：所有函数为 `$script:` 作用域；文件末守卫保证 dot-source 只加载函数，**不**启动 UI/子进程。
#>
[CmdletBinding()] param()

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http
# 实测默认 True：对 POST 会多一次往返；托盘只有 /api/shutdown 一个 POST。
[System.Net.ServicePointManager]::Expect100Continue = $false

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
$script:ScriptDir = $PSScriptRoot
$script:RepoRoot = Split-Path -Parent $script:ScriptDir
$script:MutexName = 'Global\SynaptexTray'
$script:EntryRel = 'dist/src/server/main.js'
$script:ServiceMarker = 'dist/src/server/main.js'
$script:LogDirName = 'logs'
$script:LogFileName = 'tray.log'
$script:ServiceOutName = 'service.out.log'
$script:ServiceErrName = 'service.err.log'
$script:DefaultPort = 4318
$script:HealthTimeoutSec = 30
$script:HealthPollMs = 500
$script:HealthProbeTimeoutMs = 2000
$script:ShutdownTimeoutSec = 10
$script:ShutdownRequestTimeoutSec = 5
$script:ForceKillTimeoutSec = 5
$script:ForceKillPollMs = 200
$script:TickIntervalMs = 1000
$script:AttachedHealthFailLimit = 3
# 崩溃自动重启：最多 3 次（退避 1s/2s/5s；60s 窗口内）。
$script:RestartBackoffSec = @(1, 2, 5)
$script:MaxRestarts = 3
$script:RestartWindowSec = 60

# 事件白名单（plan §7）：未知事件归一为 unlisted-event，原始名以 raw= 字段保留。
# `tray-notice` 是气泡/提示类事件（S1 起占位，S2 起同时发气泡与日志）。
$script:LogEvents = @{
    'tray-start'            = $true
    'tray-attach-existing'  = $true
    'tray-exit'             = $true
    'data-dir'              = $true
    'service-start'         = $true
    'service-ready'         = $true
    'service-exit'          = $true
    'service-exit-unexpected' = $true
    'service-restart'       = $true
    'shutdown-request'      = $true
    'service-killed'        = $true
    'health-fail'           = $true
    'mutex-fail'            = $true
    'log-fail'              = $true
    'tray-notice'           = $true
    'unlisted-event'        = $true
}

$script:LogEncoding = New-Object System.Text.UTF8Encoding($false)

# ---------------------------------------------------------------------------
# 状态（StrictMode 2.0 要求先初始化）
# ---------------------------------------------------------------------------
$script:State = 'Init'
$script:Child = $null
$script:ChildPid = $null
$script:OwnChild = $false
$script:Mutex = $null
$script:MutexOwned = $false
$script:DataDir = $null
$script:ServiceUrl = $null
$script:ProbeUrl = $null
$script:ServicePort = $null
$script:StartDeadline = $null
$script:QuitDeadline = $null
$script:RestartAt = $null
$script:RestartPhase = ''
$script:RestartCount = 0
$script:FirstFailureAt = $null
$script:QuitPhase = ''
$script:HealthFailStreak = 0
$script:StartupNotified = $false
$script:ShutdownClient = $null
$script:ShutdownRequest = $null
$script:ShutdownTask = $null
$script:ShutdownStatus = $null
$script:LastStartFailureKind = $null
$script:LastStartFailureHint = $null
$script:LogPath = $null
$script:LogDir = $null
$script:Notify = $null
$script:TrayArtwork = $null
$script:Menu = $null
$script:MenuItems = @{}
$script:AttachedHealthProbe = $null
$script:Watchdog = $null

# ---------------------------------------------------------------------------
# 日志
# ---------------------------------------------------------------------------

# 把任意文本压成单行、去 URL userinfo、截断 200 字符（日志值统一走这里）。
function ConvertTo-TrayLogText {
    [CmdletBinding()]
    param([AllowNull()][AllowEmptyString()][string]$Text)

    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $value = $Text -replace '[\r\n\t]+', ' '
    $value = $value -replace '//[^/@\s]+@', '//<redacted>@'
    if ($value.Length -gt 200) { $value = $value.Substring(0, 200) + '...' }
    return $value
}

<#
  追加 `<dataDir>/logs/tray.log` 一行：`yyyy-MM-dd HH:mm:ss.fff [LEVEL] event k=v …`。
  - 只接受白名单事件（未知 → `unlisted-event`）与合法字段名；敏感字段名直接丢弃；
  - 字段值经 ConvertTo-TrayLogText（单行、去 userinfo、≤200 字符）；
  - 写失败不抛：尝试写 stderr，再记一条 `log-fail`（内存不阻断托盘）。
#>
function Write-TrayLog {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][ValidateSet('INFO', 'WARN', 'ERROR')][string]$Level,
        [Parameter(Mandatory = $true)][string]$Event,
        [hashtable]$Data
    )

    if ([string]::IsNullOrWhiteSpace($script:LogPath)) { return }

    $eventName = $Event
    if (-not $script:LogEvents.ContainsKey($eventName)) { $eventName = 'unlisted-event' }

    $builder = New-Object System.Text.StringBuilder
    [void]$builder.Append((Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff'))
    [void]$builder.Append(' [').Append($Level).Append('] ').Append($eventName)
    if ($eventName -ne $Event) {
        [void]$builder.Append(' raw=').Append((ConvertTo-TrayLogText $Event))
    }
    if ($null -ne $Data) {
        $skipped = 0
        foreach ($key in ($Data.Keys | Sort-Object)) {
            $name = [string]$key
            # 字段名白名单：小写短横线；含 key/token/secret/password/env/header/body 的一律丢弃。
            if ($name -notmatch '^[a-z][a-z0-9-]{0,23}$' -or $name -match 'key|token|secret|password|env|header|body') {
                $skipped += 1
                continue
            }
            [void]$builder.Append(' ').Append($name).Append('=')
            [void]$builder.Append((ConvertTo-TrayLogText ([string]$Data[$key])))
        }
        if ($skipped -gt 0) { [void]$builder.Append(' skipped-fields=').Append($skipped) }
    }
    $line = $builder.ToString() + [Environment]::NewLine

    try {
        [System.IO.File]::AppendAllText($script:LogPath, $line, $script:LogEncoding)
    } catch {
        $reason = $_.Exception.GetType().Name
        try { [Console]::Error.WriteLine(('tray.log write failed: {0}' -f $reason)) } catch { }
        if ($eventName -ne 'log-fail') {
            try {
                $failed = New-Object System.Text.StringBuilder
                [void]$failed.Append((Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff'))
                [void]$failed.Append(' [ERROR] log-fail reason=').Append($reason)
                [void][System.IO.File]::AppendAllText($script:LogPath, $failed.ToString() + [Environment]::NewLine, $script:LogEncoding)
            } catch { }
        }
    }
}

# ---------------------------------------------------------------------------
# 解析（与 src/config.ts / src/server/main.ts 同源）
# ---------------------------------------------------------------------------

<#
  `SYNAPTEX_HOME`（trim 后非空）→ `%APPDATA%\Synaptex` → `~/.synaptex`；
  幂等创建目录；全不可用则抛错（由 Invoke-TrayMain 捕获并给出可见失败）。
#>
function Resolve-DataDir {
    [CmdletBinding()] param()

    $raw = $env:SYNAPTEX_HOME
    if (-not [string]::IsNullOrWhiteSpace($raw)) {
        $candidate = $raw.Trim()
    } elseif (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
        $candidate = Join-Path $env:APPDATA 'Synaptex'
    } elseif (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        $candidate = Join-Path $env:USERPROFILE '.synaptex'
    } else {
        throw '无法解析数据目录：SYNAPTEX_HOME 未设置且 APPDATA/USERPROFILE 均不可用'
    }

    $full = [System.IO.Path]::GetFullPath($candidate)
    [void][System.IO.Directory]::CreateDirectory($full)
    return $full
}

# 读 `<dataDir>/config.json`；缺失/非法一律 `$null`（不抛），由调用方回落默认值。
function Read-TrayConfig {
    [CmdletBinding()]
    param([string]$DataDir)

    if ([string]::IsNullOrWhiteSpace($DataDir)) { $DataDir = Resolve-DataDir }
    $path = Join-Path $DataDir 'config.json'
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    try {
        $text = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
        if ([string]::IsNullOrWhiteSpace($text)) { return $null }
        return ($text | ConvertFrom-Json)
    } catch {
        Write-TrayLog -Level WARN -Event 'data-dir' -Data @{
            source = 'config.json'
            status = 'unreadable'
            reason = $_.Exception.GetType().Name
        }
        return $null
    }
}

<#
  端口解析：`SYNAPTEX_PORT`（1..65535）→ `<dataDir>/config.json#server.port` → 4318。
  非法 env/配置只记 WARN，随后回落（服务侧自己会报错，托盘不抢先失败）。
#>
function Resolve-ServicePort {
    [CmdletBinding()]
    param([string]$DataDir)

    $envPortRaw = $env:SYNAPTEX_PORT
    if (-not [string]::IsNullOrWhiteSpace($envPortRaw)) {
        $envPort = 0
        if (($envPortRaw.Trim() -match '^\d+$') -and
            [int]::TryParse($envPortRaw.Trim(), [ref]$envPort) -and
            $envPort -ge 1 -and $envPort -le 65535) {
            return $envPort
        }
        Write-TrayLog -Level WARN -Event 'data-dir' -Data @{ source = 'SYNAPTEX_PORT'; status = 'invalid' }
    }

    if ([string]::IsNullOrWhiteSpace($DataDir)) { $DataDir = Resolve-DataDir }
    $config = Read-TrayConfig -DataDir $DataDir
    if ($null -ne $config) {
        $serverProperty = $config.PSObject.Properties['server']
        if ($null -ne $serverProperty -and $null -ne $serverProperty.Value) {
            $portProperty = $serverProperty.Value.PSObject.Properties['port']
            if ($null -ne $portProperty) {
                $configPort = 0
                $configPortRaw = [string]$portProperty.Value
                if ($configPortRaw -match '^\d+$' -and
                    [int]::TryParse($configPortRaw, [ref]$configPort) -and
                    $configPort -ge 1 -and $configPort -le 65535) {
                    return $configPort
                }
            }
        }
        Write-TrayLog -Level WARN -Event 'data-dir' -Data @{ source = 'config.json#server.port'; status = 'invalid' }
    }

    return $script:DefaultPort
}

# 读 `<dataDir>/synaptex.lock`（listen 后由服务写入）；任何异常 → `$null`。
function Read-ServiceLock {
    [CmdletBinding()]
    param([string]$DataDir)

    if ([string]::IsNullOrWhiteSpace($DataDir)) { $DataDir = Resolve-DataDir }
    $path = Join-Path $DataDir 'synaptex.lock'
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    try {
        $text = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
        if ([string]::IsNullOrWhiteSpace($text)) { return $null }
        return ($text | ConvertFrom-Json)
    } catch {
        return $null
    }
}

<#
  权威 URL：锁文件 `url` 优先（服务 listen 后的实际端点）→ `config.json#server.host` 或 127.0.0.1 + 端口。
  host 含 `:`（IPv6）时补方括号。结果缓存到 `$script:ServiceUrl`。
#>
function Resolve-ServiceUrl {
    [CmdletBinding()]
    param([string]$DataDir, [int]$Port)

    if ([string]::IsNullOrWhiteSpace($DataDir)) { $DataDir = Resolve-DataDir }
    if ($Port -le 0) { $Port = Resolve-ServicePort -DataDir $DataDir }

    $lock = Read-ServiceLock -DataDir $DataDir
    if ($null -ne $lock) {
        $urlProperty = $lock.PSObject.Properties['url']
        if ($null -ne $urlProperty -and -not [string]::IsNullOrWhiteSpace([string]$urlProperty.Value)) {
            $script:ServiceUrl = ([string]$urlProperty.Value).Trim()
            return $script:ServiceUrl
        }
    }

    $hostName = '127.0.0.1'
    $config = Read-TrayConfig -DataDir $DataDir
    if ($null -ne $config) {
        $serverProperty = $config.PSObject.Properties['server']
        if ($null -ne $serverProperty -and $null -ne $serverProperty.Value) {
            $hostProperty = $serverProperty.Value.PSObject.Properties['host']
            if ($null -ne $hostProperty -and -not [string]::IsNullOrWhiteSpace([string]$hostProperty.Value)) {
                $hostName = ([string]$hostProperty.Value).Trim()
            }
        }
    }
    if ($hostName -match ':' -and $hostName -notmatch '^\[') { $hostName = "[$hostName]" }

    $script:ServiceUrl = "http://${hostName}:$Port"
    return $script:ServiceUrl
}

<#
  「探测 URL」：只用 env/config 派生的 host+port，**不读** `synaptex.lock`。
  `Starting` 阶段的 `/health` 轮询与 attach 判定必须用它——旧锁可能指向崩溃前的旧端口，
  否则会把刚起好的子进程判成未就绪并强杀（F3）。就绪后 `Resolve-ServiceUrl` 才把锁 `url` 作为权威。
#>
function Resolve-ProbeUrl {
    [CmdletBinding()]
    param([string]$DataDir, [int]$Port)

    if ([string]::IsNullOrWhiteSpace($DataDir)) { $DataDir = Resolve-DataDir }
    if ($Port -le 0) { $Port = Resolve-ServicePort -DataDir $DataDir }

    $hostName = '127.0.0.1'
    $config = Read-TrayConfig -DataDir $DataDir
    if ($null -ne $config) {
        $serverProperty = $config.PSObject.Properties['server']
        if ($null -ne $serverProperty -and $null -ne $serverProperty.Value) {
            $hostProperty = $serverProperty.Value.PSObject.Properties['host']
            if ($null -ne $hostProperty -and -not [string]::IsNullOrWhiteSpace([string]$hostProperty.Value)) {
                $hostName = ([string]$hostProperty.Value).Trim()
            }
        }
    }
    if ($hostName -match ':' -and $hostName -notmatch '^\[') { $hostName = "[$hostName]" }

    $script:ProbeUrl = "http://${hostName}:$Port"
    return $script:ProbeUrl
}

# `node` 定位：PATH（Application 类型）→ `%ProgramFiles%\nodejs\node.exe` → `$null`。
function Find-NodeExe {
    [CmdletBinding()] param()

    $command = Get-Command -Name 'node' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $command -and -not [string]::IsNullOrWhiteSpace([string]$command.Source)) {
        return [string]$command.Source
    }
    if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) {
        $fallback = Join-Path $env:ProgramFiles 'nodejs\node.exe'
        if (Test-Path -LiteralPath $fallback -PathType Leaf) { return $fallback }
    }
    return $null
}

# 端口是否空闲（无监听）。cmdlet 缺失/异常 → `$true`（不阻断启动）。
function Test-PortFree {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][int]$Port)

    if ($null -eq (Get-Command -Name 'Get-NetTCPConnection' -ErrorAction SilentlyContinue)) { return $true }
    try {
        $listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
        $address = ([uri]$script:ProbeUrl).DnsSafeHost
        $addresses = if ($address -eq 'localhost') { @('127.0.0.1','::1','0.0.0.0','::') }
            elseif ($address -eq '::1') { @('::1','::') } else { @('127.0.0.1','0.0.0.0','::') }
        return (@($listeners | Where-Object { $addresses -contains $_.LocalAddress }).Count -eq 0)
    } catch {
        return $true
    }
}

# `GET <Url>`：200 且（能解析出 JSON 时）`status === 'ok'`。超时/异常 → `$false`（不抛）。
function Test-ServiceHealth {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][int]$TimeoutMs
    )

    $timeoutSec = [int][Math]::Ceiling($TimeoutMs / 1000.0)
    if ($timeoutSec -lt 1) { $timeoutSec = 1 }
    try {
        if ($Url -notmatch '^http://(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}/?$') { return $false }
        $response = Invoke-WebRequest -Uri ($Url.TrimEnd('/') + '/health') -UseBasicParsing -MaximumRedirection 0 -TimeoutSec $timeoutSec -ErrorAction Stop
        if ([int]$response.StatusCode -ne 200) { return $false }
        $payload = $response.Content | ConvertFrom-Json -ErrorAction Stop
        return ($payload.status -ceq 'ok' -and $payload.project -is [string] -and
            $payload.kbUri -is [string] -and $payload.serverTime -is [string] -and
            $payload.serverTime -match '^\d{4}-\d{2}-\d{2}T')
    } catch {
        return $false
    }
}

# 附着外部服务时不要在 WinForms UI 线程同步等待网络超时。
function Start-ServiceHealthProbe {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][int]$TimeoutMs
    )

    if ($Url -notmatch '^http://(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}/?$') {
        return [pscustomobject]@{ Client = $null; Task = $null; Failed = $true }
    }
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromMilliseconds([Math]::Max(100, $TimeoutMs))
    try {
        $task = $client.GetAsync($Url.TrimEnd('/') + '/health')
        return [pscustomobject]@{ Client = $client; Task = $task; Failed = $false }
    } catch {
        try { $client.Dispose() } catch { }
        return [pscustomobject]@{ Client = $null; Task = $null; Failed = $true }
    }
}

# 返回 `$null` 表示请求仍在进行，避免阻塞菜单消息循环。
function Complete-ServiceHealthProbe {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)]$Probe)

    if ($Probe.Failed -or $null -eq $Probe.Task) { return $false }
    if (-not $Probe.Task.IsCompleted) { return $null }
    $response = $null
    try {
        if ($Probe.Task.IsCanceled -or $Probe.Task.IsFaulted) { return $false }
        $response = $Probe.Task.GetAwaiter().GetResult()
        if ([int]$response.StatusCode -ne 200) { return $false }
        $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $payload = $body | ConvertFrom-Json -ErrorAction Stop
        return ($payload.status -ceq 'ok' -and $payload.project -is [string] -and
            $payload.kbUri -is [string] -and $payload.serverTime -is [string] -and
            $payload.serverTime -match '^\d{4}-\d{2}-\d{2}T')
    } catch {
        return $false
    } finally {
        if ($null -ne $response) { try { $response.Dispose() } catch { } }
        if ($null -ne $Probe.Client) { try { $Probe.Client.Dispose() } catch { } }
    }
}

# 子进程是否仍活着（只认本托盘 `Start-Process -PassThru` 的句柄；PID 复用不会让 HasExited 变假）。
function Test-ChildAlive {
    [CmdletBinding()] param()

    if ($null -eq $script:Child) { return $false }
    try {
        $script:Child.Refresh()
        return (-not $script:Child.HasExited)
    } catch {
        return $false
    }
}

# `service.err.log` 最后一条非空行（≤200 字符）——崩溃原因提示用。
function Get-ChildExitHint {
    [CmdletBinding()] param()

    if ([string]::IsNullOrWhiteSpace($script:LogDir)) { return '' }
    $path = Join-Path $script:LogDir $script:ServiceErrName
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return '' }
    try {
        $lines = [System.IO.File]::ReadAllLines($path, [System.Text.Encoding]::UTF8)
    } catch {
        return ''
    }
    for ($index = $lines.Length - 1; $index -ge 0; $index -= 1) {
        $line = [string]$lines[$index]
        if (-not [string]::IsNullOrWhiteSpace($line)) { return (ConvertTo-TrayLogText $line) }
    }
    return ''
}

# ---------------------------------------------------------------------------
# UI：气泡 / 菜单 / 图标 / 菜单状态
# ---------------------------------------------------------------------------

<#
  气泡提示：先写 `tray-notice` 日志（任何情况下可观测），UI 就绪时再发 WinForms 气泡。
  气泡不是关键路径：任何异常只记日志，不影响状态机。
#>
function Show-Balloon {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Title,
        [Parameter(Mandatory = $true)][string]$Text,
        [string]$Icon = 'Info'
    )

    Write-TrayLog -Level INFO -Event 'tray-notice' -Data @{
        icon = $Icon
        title = (ConvertTo-TrayLogText $Title)
        text = (ConvertTo-TrayLogText $Text)
    }
    if ($null -eq $script:Notify) { return }
    try {
        $tipIcon = [System.Windows.Forms.ToolTipIcon]::Info
        switch ($Icon) {
            'Warning' { $tipIcon = [System.Windows.Forms.ToolTipIcon]::Warning }
            'Error' { $tipIcon = [System.Windows.Forms.ToolTipIcon]::Error }
        }
        $script:Notify.ShowBalloonTip(5000, $Title, $Text, $tipIcon)
    } catch {
        Write-TrayLog -Level WARN -Event 'tray-notice' -Data @{
            status = 'balloon-failed'
            reason = $_.Exception.GetType().Name
        }
    }
}

# 启动前（尚无 NotifyIcon）的失败提示：只写日志；致命错误另由 Invoke-TrayMain 弹 MessageBox。
function Show-TrayNotice {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Title,
        [Parameter(Mandatory = $true)][string]$Text,
        [string]$Icon = 'Info'
    )

    Write-TrayLog -Level WARN -Event 'tray-notice' -Data @{
        icon = $Icon
        title = (ConvertTo-TrayLogText $Title)
        text = (ConvertTo-TrayLogText $Text)
    }
}

# 默认浏览器打开 URL；失败只提示，不抛。
function Open-Url {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$Url)

    try {
        Start-Process -FilePath $Url -ErrorAction Stop
    } catch {
        Write-TrayLog -Level WARN -Event 'tray-notice' -Data @{
            status = 'open-url-failed'
            url = $Url
            reason = $_.Exception.GetType().Name
        }
        Show-Balloon -Title 'Synaptex' -Text '无法打开浏览器' -Icon 'Warning'
    }
}

# 复制服务地址到剪贴板（失败静默 + 日志 + 气泡）。
function Copy-ServiceUrl {
    [CmdletBinding()] param()

    if ([string]::IsNullOrWhiteSpace($script:ServiceUrl)) { return }
    try {
        Set-Clipboard -Value $script:ServiceUrl -ErrorAction Stop
        Show-Balloon -Title 'Synaptex' -Text '已复制服务地址' -Icon 'Info'
    } catch {
        Write-TrayLog -Level WARN -Event 'tray-notice' -Data @{
            status = 'clipboard-failed'
            reason = $_.Exception.GetType().Name
        }
        Show-Balloon -Title 'Synaptex' -Text '复制服务地址失败' -Icon 'Warning'
    }
}

# 退出请求：只置状态 + 气泡；真正的停服务/清理交给 1s tick（事件回调不阻塞消息泵）。
function Request-Quit {
    [CmdletBinding()] param()

    if ($script:State -eq 'Quitting') { return }
    $script:State = 'Quitting'
    $script:QuitPhase = 'Requested'
    $script:QuitDeadline = (Get-Date).AddSeconds($script:ShutdownTimeoutSec)
    Write-TrayLog -Level INFO -Event 'tray-exit' -Data @{ status = 'requested' }
    Show-Balloon -Title 'Synaptex' -Text '正在退出…' -Icon 'Info'
}

<#
  五项右键菜单：管理页 / 会话页 / 复制服务地址 / 重启服务 / 退出（+ 分隔符）。
  菜单回调只做「打开/复制这类 O(1) 动作」或「置状态 + 气泡」，耗时的退出/重启交给 tick。
#>
function New-TrayMenu {
    [CmdletBinding()] param()

    $menu = New-Object System.Windows.Forms.ContextMenuStrip
    $items = @{}
    $specs = @(
        @{ key = 'settings'; text = '打开管理页' },
        @{ key = 'sessions'; text = '打开会话页' },
        @{ key = 'copy'; text = '复制服务地址' },
        @{ key = 'restart'; text = '重启服务' },
        @{ key = 'quit'; text = '退出' }
    )
    foreach ($spec in $specs) {
        $item = New-Object System.Windows.Forms.ToolStripMenuItem($spec['text'])
        switch ($spec['key']) {
            'settings' { $item.add_Click({ Open-Url -Url ("$($script:ServiceUrl)/settings") }) }
            'sessions' { $item.add_Click({ Open-Url -Url ("$($script:ServiceUrl)/settings#sessions") }) }
            'copy' { $item.add_Click({ Copy-ServiceUrl }) }
            'restart' { $item.add_Click({ Restart-Service }) }
            'quit' { $item.add_Click({ Request-Quit }) }
        }
        [void]$menu.Items.Add($item)
        $items[$spec['key']] = $item
    }
    if ($items.ContainsKey('quit')) {
        $separator = New-Object System.Windows.Forms.ToolStripSeparator
        [void]$menu.Items.Insert([Math]::Max(0, $menu.Items.Count - 1), $separator)
    }
    $script:Menu = $menu
    $script:MenuItems = $items
    return $menu
}

# 使用系统通知区域的小图标尺寸。文件损坏或缺失时仍允许托盘启动。
function Get-TrayArtwork {
    [CmdletBinding()] param()
    try {
        $size = [System.Windows.Forms.SystemInformation]::SmallIconSize
        return [System.Drawing.Icon]::new((Join-Path $script:ScriptDir 'synaptex.ico'), $size)
    } catch {
        return [System.Drawing.SystemIcons]::Application.Clone()
    }
}

function New-TrayIcon {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][System.Windows.Forms.ContextMenuStrip]$Menu)

    $icon = New-Object System.Windows.Forms.NotifyIcon
    $script:TrayArtwork = Get-TrayArtwork
    $icon.Icon = $script:TrayArtwork
    $icon.Text = 'Synaptex'
    $icon.ContextMenuStrip = $Menu
    $icon.add_MouseClick({
        param($sender, $eventArgs)
        if ($eventArgs.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
            Open-Url -Url ("$($script:ServiceUrl)/settings")
        }
    })
    $icon.Visible = $true
    $script:Notify = $icon
    return $icon
}

<#
  按当前状态启用/禁用菜单项：
  - `Attached`：外部托管 → 「重启服务」禁用并给出原因；
  - `Failed`：「重启服务」= 重新启动；
  - `Quitting`：全部不可点（避免重入）。
  只触碰 `Enabled`/`ToolTipText`（测试可用 fake 菜单对象）。
#>
function Update-MenuState {
    [CmdletBinding()] param()

    if ($null -eq $script:MenuItems) { return }
    $hasUrl = -not [string]::IsNullOrWhiteSpace($script:ServiceUrl)
    foreach ($key in @('settings', 'sessions', 'copy')) {
        if ($script:MenuItems.ContainsKey($key)) {
            $resource = $script:MenuItems[$key]
            $resource.Enabled = ($hasUrl -and $script:State -ne 'Quitting')
        }
    }
    if (-not $script:MenuItems.ContainsKey('restart')) { return }
    $restart = $script:MenuItems['restart']
    switch ($script:State) {
        'Attached' {
            $restart.Enabled = $false
            $restart.ToolTipText = '服务由外部启动（如 npm run serve），托盘不托管'
        }
        'Failed' {
            $restart.Enabled = $true
            $restart.ToolTipText = '重新启动服务'
        }
        'Quitting' {
            $restart.Enabled = $false
            $restart.ToolTipText = '正在退出'
        }
        default {
            $restart.Enabled = $true
            $restart.ToolTipText = '重启服务（先优雅停止再启动）'
        }
    }
}

# ---------------------------------------------------------------------------
# 服务进程：启动 / 停机 / 强制 / 重启
# ---------------------------------------------------------------------------

<#
  启动唯一服务子进程：preflight（node 存在、入口存在、端口空闲）→ 截断 service.{out,err}.log →
  `Start-Process node dist/src/server/main.js`（cwd=仓库根，环境继承，隐藏窗口，重定向两份日志）。
  任何前置失败只记 ERROR 并返回 `$false`（由调用方给出可见失败）。
#>
function Start-ServiceChild {
    [CmdletBinding()] param()

    $nodeExe = Find-NodeExe
    if ($null -eq $nodeExe) {
        $script:LastStartFailureKind = 'no-node'
        $script:LastStartFailureHint = '未找到 Node（需 Node 26.x 或 24.x 且至少 24.9.0，见 tray.log）'
        Write-TrayLog -Level ERROR -Event 'service-start' -Data @{
            status = 'preflight-failed'
            check = 'node'
            hint = $script:LastStartFailureHint
        }
        return $false
    }

    $entryPath = Join-Path $script:RepoRoot $script:EntryRel
    if (-not (Test-Path -LiteralPath $entryPath -PathType Leaf)) {
        $script:LastStartFailureKind = 'no-entry'
        $script:LastStartFailureHint = '未构建：缺少 dist/src/server/main.js，请先 npm run build（见 tray.log）'
        Write-TrayLog -Level ERROR -Event 'service-start' -Data @{
            status = 'preflight-failed'
            check = 'entry'
            hint = $script:LastStartFailureHint
        }
        return $false
    }

    $script:ServicePort = Resolve-ServicePort -DataDir $script:DataDir
    $script:ProbeUrl = Resolve-ProbeUrl -DataDir $script:DataDir -Port $script:ServicePort
    if (-not (Test-PortFree -Port $script:ServicePort)) {
        $script:LastStartFailureKind = 'port-busy'
        $script:LastStartFailureHint = ('端口 {0} 已被占用：改 config.json#server.port 或 SYNAPTEX_PORT（见 tray.log）' -f $script:ServicePort)
        Write-TrayLog -Level ERROR -Event 'service-start' -Data @{
            status = 'preflight-failed'
            check = 'port'
            port = $script:ServicePort
            hint = $script:LastStartFailureHint
        }
        return $false
    }

    if ([string]::IsNullOrWhiteSpace($script:LogDir)) {
        $script:LastStartFailureKind = 'no-logdir'
        $script:LastStartFailureHint = '日志目录不可用（见 tray.log）'
        Write-TrayLog -Level ERROR -Event 'service-start' -Data @{
            status = 'preflight-failed'
            check = 'logdir'
            hint = $script:LastStartFailureHint
        }
        return $false
    }
    $outLogPath = Join-Path $script:LogDir $script:ServiceOutName
    $errLogPath = Join-Path $script:LogDir $script:ServiceErrName

    try {
        # 每次托盘启动/重启截断子进程日志（plan §7：把单会话增长限制在一次运行内）。
        [System.IO.File]::WriteAllText($outLogPath, '', $script:LogEncoding)
        [System.IO.File]::WriteAllText($errLogPath, '', $script:LogEncoding)
        $script:Child = Start-Process -FilePath $nodeExe `
            -ArgumentList @(('"' + $entryPath + '"')) `
            -WorkingDirectory $script:RepoRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput $outLogPath `
            -RedirectStandardError $errLogPath `
            -PassThru
        $script:OwnChild = $true
        $script:ChildPid = $script:Child.Id
        # 新子进程就绪前的探测 URL 回到「配置派生」而非上一轮的锁 URL（F3）。
        if (-not [string]::IsNullOrWhiteSpace($script:ProbeUrl)) { $script:ServiceUrl = $script:ProbeUrl }
        $script:LastStartFailureKind = $null
        $script:LastStartFailureHint = $null
        Write-TrayLog -Level INFO -Event 'service-start' -Data @{
            pid = $script:ChildPid
            port = $script:ServicePort
        }
        return $true
    } catch {
        Write-TrayLog -Level ERROR -Event 'service-start' -Data @{
            status = 'failed'
            reason = $_.Exception.GetType().Name
        }
        return $false
    }
}

<#
  异步发出 `POST /api/shutdown`（JSON + `X-Synaptex-Request: 1`，**不带 Origin**）。
  用 HttpClient.SendAsync 拿 Task，由 tick 轮询完成 → 不阻塞消息泵。
  返回 `$true` = 请求已发出；`$false` = 发送失败（调用方直接进兜底 kill）。
#>
function Request-ServiceShutdown {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$Url)

    if ($null -ne $script:ShutdownTask) { return $true }
    $script:ShutdownStatus = $null
    try {
        $lock = Read-ServiceLock -DataDir $script:DataDir
        if (!$script:OwnChild -or !(Test-ChildAlive) -or !$lock -or $lock.pid -ne $script:Child.Id -or
            $lock.url -ne $Url -or $Url -notmatch '^http://(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$') {
            throw '服务归属已变化，拒绝发送停服请求'
        }
        $handler = New-Object System.Net.Http.HttpClientHandler
        $handler.AllowAutoRedirect = $false
        $client = New-Object System.Net.Http.HttpClient -ArgumentList $handler
        $client.Timeout = [TimeSpan]::FromSeconds($script:ShutdownRequestTimeoutSec)
        $request = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, "$Url/api/shutdown")
        $request.Content = New-Object System.Net.Http.StringContent('{}', [System.Text.Encoding]::UTF8, 'application/json')
        [void]$request.Headers.Add('X-Synaptex-Request', '1')
        $script:ShutdownClient = $client
        $script:ShutdownRequest = $request
        $script:ShutdownTask = $client.SendAsync($request)
        Write-TrayLog -Level INFO -Event 'shutdown-request' -Data @{ status = 'sent' }
        return $true
    } catch {
        Write-TrayLog -Level WARN -Event 'shutdown-request' -Data @{
            status = 'failed'
            reason = $_.Exception.GetType().Name
        }
        $script:ShutdownStatus = 'failed'
        return $false
    }
}

<#
  推进 shutdown 请求：未完成返回 'pending'；完成则记录状态码（只记数字/异常类型，不记响应体）并清理。
  返回 'none' / 'pending' / 'done'。
#>
function Complete-ShutdownRequest {
    [CmdletBinding()] param()

    if ($null -eq $script:ShutdownTask) { return 'none' }
    if (-not $script:ShutdownTask.IsCompleted) { return 'pending' }
    try {
        $response = $script:ShutdownTask.GetAwaiter().GetResult()
        $script:ShutdownStatus = [int]$response.StatusCode
        if ($script:ShutdownStatus -eq 202) {
            Write-TrayLog -Level INFO -Event 'shutdown-request' -Data @{ status = 202 }
        } else {
            Write-TrayLog -Level WARN -Event 'shutdown-request' -Data @{ status = $script:ShutdownStatus }
        }
        try { $response.Dispose() } catch { }
    } catch {
        $script:ShutdownStatus = 0
        Write-TrayLog -Level WARN -Event 'shutdown-request' -Data @{
            status = 'error'
            reason = $_.Exception.GetType().Name
        }
    }
    try { $script:ShutdownTask.Dispose() } catch { }
    $script:ShutdownTask = $null
    if ($null -ne $script:ShutdownRequest) {
        try { $script:ShutdownRequest.Dispose() } catch { }
        $script:ShutdownRequest = $null
    }
    if ($null -ne $script:ShutdownClient) {
        try { $script:ShutdownClient.Dispose() } catch { }
        $script:ShutdownClient = $null
    }
    return 'done'
}

<#
  强杀兜底（退出超时 / 启动超时）：**先断言再杀**。
  - 只认 `Start-Process -PassThru` 的句柄（PID 复用不会让 HasExited 变假）；
  - 再查 CIM `Win32_Process.CommandLine` 必须含 `dist/src/server/main.js`，不符 → 拒绝并记 ERROR；
  - CIM 不可用 → 退化到「句柄仍未退出」判定 + WARN；
  - `Kill()` 后等 `ForceKillTimeoutSec`，仍未退 → `Stop-Process -Id <pid> -Force`。
#>
function Stop-ServiceChildForced {
    [CmdletBinding()] param()

    if ($null -eq $script:Child) { return }
    try { $script:Child.Refresh() } catch { }
    if ($script:Child.HasExited) { return }

    $childPid = [int]$script:Child.Id
    $allowed = $false
    try {
        $process = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $childPid) -ErrorAction Stop
        if ($null -eq $process) {
            $allowed = $false
        } else {
            $commandLine = [string]$process.CommandLine
            $expected = [IO.Path]::GetFullPath((Join-Path $script:RepoRoot $script:EntryRel))
            $allowed = $commandLine.Replace('/', '\') -match ('^\s*(?:"[^"]+"|\S+)\s+"?' + [regex]::Escape($expected) + '"?\s*$')
        }
    } catch {
        $allowed = $false
        Write-TrayLog -Level WARN -Event 'service-killed' -Data @{
            pid = $childPid
            status = 'cim-unavailable'
            reason = $_.Exception.GetType().Name
        }
    }

    if (-not $allowed) {
        Write-TrayLog -Level ERROR -Event 'service-killed' -Data @{
            pid = $childPid
            status = 'refused'
            reason = 'commandline-mismatch'
        }
        return
    }

    try {
        $script:Child.Kill()
        Write-TrayLog -Level WARN -Event 'service-killed' -Data @{ pid = $childPid; status = 'kill-sent' }
    } catch {
        Write-TrayLog -Level WARN -Event 'service-killed' -Data @{
            pid = $childPid
            status = 'kill-failed'
            reason = $_.Exception.GetType().Name
        }
    }

    $deadline = (Get-Date).AddSeconds($script:ForceKillTimeoutSec)
    while ((Get-Date) -lt $deadline) {
        if (-not (Test-ChildAlive)) { return }
        Start-Sleep -Milliseconds $script:ForceKillPollMs
    }

    try {
        $current = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $childPid) -ErrorAction Stop
        if (!$current -or $current.CreationDate -ne $process.CreationDate -or $current.CommandLine -cne $commandLine) { return }
        Stop-Process -Id $childPid -Force -ErrorAction Stop
        Write-TrayLog -Level WARN -Event 'service-killed' -Data @{ pid = $childPid; status = 'force-stopped' }
    } catch {
        Write-TrayLog -Level ERROR -Event 'service-killed' -Data @{
            pid = $childPid
            status = 'force-failed'
            reason = $_.Exception.GetType().Name
        }
    }
}

<#
  丢弃上一轮 shutdown 请求的状态（未完成的 Task 直接释放、不等待）：
  每次用户重启/新一轮优雅停前调用，保证 `Restarting` 的 Stop 相位会**重新**发 `POST /api/shutdown`，
  而不是因上一轮残留的 `ShutdownStatus/QuitDeadline` 被判定「已发过」而直接强杀（F1）。
#>
function Reset-ShutdownRequest {
    [CmdletBinding()] param()

    if ($null -ne $script:ShutdownTask) {
        try {
            if ($script:ShutdownTask.IsCompleted) { [void](Complete-ShutdownRequest) }
        } catch { }
        try { $script:ShutdownTask.Dispose() } catch { }
        $script:ShutdownTask = $null
    }
    if ($null -ne $script:ShutdownRequest) {
        try { $script:ShutdownRequest.Dispose() } catch { }
        $script:ShutdownRequest = $null
    }
    if ($null -ne $script:ShutdownClient) {
        try { $script:ShutdownClient.Dispose() } catch { }
        $script:ShutdownClient = $null
    }
    $script:ShutdownStatus = $null
    $script:QuitDeadline = $null
}

<#
  用户点「重启服务」/ `Failed` 后重试：只置状态（不计入崩溃计数），tick 串行执行「先优雅停 → 再起」。
  `Attached` 下拒绝（外部托管的服务不归本托盘）。
#>
function Restart-Service {
    [CmdletBinding()] param()

    if ($script:State -eq 'Attached') {
        Show-Balloon -Title 'Synaptex' -Text '服务由外部启动，托盘不托管，无法重启' -Icon 'Warning'
        return
    }
    if ($script:State -eq 'Quitting') { return }

    # F1：新一轮重启必须重新走优雅停——清掉上一轮的 shutdown 状态与截止时间。
    Reset-ShutdownRequest
    $script:RestartCount = 0
    $script:FirstFailureAt = $null
    $script:RestartAt = (Get-Date)
    if (Test-ChildAlive) { $script:RestartPhase = 'Stop' } else { $script:RestartPhase = 'Start' }
    $script:State = 'Restarting'
    Write-TrayLog -Level INFO -Event 'service-restart' -Data @{
        status = 'requested'
        phase = $script:RestartPhase
    }
    Show-Balloon -Title 'Synaptex' -Text '正在重启服务…' -Icon 'Info'
}

# ---------------------------------------------------------------------------
# 1s 状态机
# ---------------------------------------------------------------------------

<#
  状态迁移（plan §6.1）：
  Starting → Running（health ok）/ Failed（子进程退出或 30s 超时，超时先强杀）；
  Running → Restarting（子进程退出，退避重启，超限/超窗 → Failed）；
  Attached → 连续 3 次 health 失败只 WARN + 一次气泡（不重启、不退出服务）；
  Restarting → Starting（先优雅停再起）；Quitting → 清理并退出；
  Failed → 等用户「重启服务」。
  每次 tick 都 try/catch；只做「轮询 + 置状态」，不 WaitForExit 长阻塞。
#>
function Invoke-WatchdogTick {
    [CmdletBinding()] param()

    try {
        switch ($script:State) {
            'Starting' {
                if (-not (Test-ChildAlive)) {
                    $hint = Get-ChildExitHint
                    if ([string]::IsNullOrWhiteSpace($hint)) { $hint = '服务启动后退出（详见 logs/tray.log）' }
                    Write-TrayLog -Level ERROR -Event 'service-exit' -Data @{
                        pid = $script:ChildPid
                        status = 'during-start'
                        hint = $hint
                    }
                    $script:State = 'Failed'
                    Show-Balloon -Title 'Synaptex 启动失败' -Text $hint -Icon 'Error'
                    break
                }
                if (Test-ServiceHealth -Url $script:ProbeUrl -TimeoutMs $script:HealthProbeTimeoutMs) {
                    $script:ServiceUrl = Resolve-ServiceUrl -DataDir $script:DataDir -Port $script:ServicePort
                    $script:State = 'Running'
                    Write-TrayLog -Level INFO -Event 'service-ready' -Data @{ url = $script:ServiceUrl; pid = $script:ChildPid }
                    if (-not $script:StartupNotified) {
                        $script:StartupNotified = $true
                        Show-Balloon -Title 'Synaptex' -Text '服务已启动' -Icon 'Info'
                    }
                    break
                }
                if ((Get-Date) -gt $script:StartDeadline) {
                    Write-TrayLog -Level ERROR -Event 'health-fail' -Data @{
                        status = 'start-timeout'
                        'timeout-sec' = $script:HealthTimeoutSec
                        hint = (Get-ChildExitHint)
                        url = $script:ProbeUrl
                    }
                    Stop-ServiceChildForced
                    $script:State = 'Failed'
                    Show-Balloon -Title 'Synaptex 启动失败' -Text '服务未能就绪（已停止子进程，详见 logs）' -Icon 'Error'
                }
                break
            }
            'Running' {
                if (-not (Test-ChildAlive)) {
                    $hint = Get-ChildExitHint
                    Write-TrayLog -Level ERROR -Event 'service-exit-unexpected' -Data @{
                        pid = $script:ChildPid
                        hint = $hint
                    }
                    if ($null -eq $script:FirstFailureAt) { $script:FirstFailureAt = Get-Date }
                    $script:RestartCount += 1
                    $elapsed = ((Get-Date) - $script:FirstFailureAt).TotalSeconds
                    if ($script:RestartCount -gt $script:MaxRestarts -or $elapsed -gt $script:RestartWindowSec) {
                        Write-TrayLog -Level ERROR -Event 'service-restart' -Data @{
                            status = 'giving-up'
                            count = $script:RestartCount
                        }
                        $script:State = 'Failed'
                        Show-Balloon -Title 'Synaptex' -Text '服务连续退出，已停止自动重启（查看 logs）' -Icon 'Error'
                        break
                    }
                    $index = [Math]::Min($script:RestartCount - 1, $script:RestartBackoffSec.Count - 1)
                    $delaySec = $script:RestartBackoffSec[$index]
                    $script:RestartAt = (Get-Date).AddSeconds($delaySec)
                    $script:RestartPhase = 'Start'
                    $script:State = 'Restarting'
                    Write-TrayLog -Level WARN -Event 'service-restart' -Data @{
                        status = 'scheduled'
                        count = $script:RestartCount
                        'delay-sec' = $delaySec
                    }
                    Show-Balloon -Title 'Synaptex' -Text '服务已退出，正在自动重启…' -Icon 'Warning'
                }
                break
            }
            'Attached' {
                $healthy = $null
                if ($null -eq $script:Notify) {
                    # dot-source 行为探针保留同步 fake，真实 UI 走异步请求。
                    $healthy = Test-ServiceHealth -Url $script:ServiceUrl -TimeoutMs $script:HealthProbeTimeoutMs
                } elseif ($null -eq $script:AttachedHealthProbe) {
                    $script:AttachedHealthProbe = Start-ServiceHealthProbe -Url $script:ServiceUrl -TimeoutMs $script:HealthProbeTimeoutMs
                    break
                } else {
                    $healthy = Complete-ServiceHealthProbe -Probe $script:AttachedHealthProbe
                    if ($null -eq $healthy) { break }
                    $script:AttachedHealthProbe = $null
                }
                if ($healthy) {
                    $script:HealthFailStreak = 0
                } else {
                    $script:HealthFailStreak += 1
                    if ($script:HealthFailStreak -eq $script:AttachedHealthFailLimit) {
                        Write-TrayLog -Level WARN -Event 'health-fail' -Data @{
                            status = 'attached-unreachable'
                            count = $script:HealthFailStreak
                            url = $script:ServiceUrl
                        }
                        Show-Balloon -Title 'Synaptex' -Text '外部托管的服务已不可达（托盘不重启它）' -Icon 'Warning'
                    }
                }
                break
            }
            'Restarting' {
                if ($script:RestartPhase -eq 'Stop') {
                    if (-not (Test-ChildAlive)) {
                        $script:RestartPhase = 'Start'
                        Write-TrayLog -Level INFO -Event 'service-restart' -Data @{ status = 'stopped' }
                        break
                    }
                    if ($null -eq $script:ShutdownTask -and $null -eq $script:ShutdownStatus) {
                        [void](Request-ServiceShutdown -Url $script:ServiceUrl)
                        $script:QuitDeadline = (Get-Date).AddSeconds($script:ShutdownTimeoutSec)
                        break
                    }
                    [void](Complete-ShutdownRequest)
                    if (-not (Test-ChildAlive)) {
                        $script:RestartPhase = 'Start'
                        Write-TrayLog -Level INFO -Event 'service-restart' -Data @{ status = 'stopped' }
                        break
                    }
                    if ((Get-Date) -gt $script:QuitDeadline) {
                        Stop-ServiceChildForced
                        $script:RestartPhase = 'Start'
                    }
                    break
                }
                if ((Get-Date) -lt $script:RestartAt) { break }
                if ($script:RestartCount -gt $script:MaxRestarts) {
                    $script:State = 'Failed'
                    Show-Balloon -Title 'Synaptex' -Text '重启次数超限，已停止自动重启' -Icon 'Error'
                    break
                }
                if (Start-ServiceChild) {
                    $script:State = 'Starting'
                    $script:StartDeadline = (Get-Date).AddSeconds($script:HealthTimeoutSec)
                    Write-TrayLog -Level INFO -Event 'service-restart' -Data @{
                        status = 'started'
                        pid = $script:ChildPid
                    }
                } else {
                    $script:State = 'Failed'
                    $hint = $script:LastStartFailureHint
                    if ([string]::IsNullOrWhiteSpace($hint)) { $hint = '重启失败（详见 logs/tray.log）' }
                    Show-Balloon -Title 'Synaptex' -Text $hint -Icon 'Error'
                }
                break
            }
            'Quitting' {
                switch ($script:QuitPhase) {
                    'Requested' {
                        if ($script:OwnChild -and (Test-ChildAlive)) {
                            [void](Request-ServiceShutdown -Url $script:ServiceUrl)
                            $script:QuitDeadline = (Get-Date).AddSeconds($script:ShutdownTimeoutSec)
                            $script:QuitPhase = 'Waiting'
                        } else {
                            $script:QuitPhase = 'Cleanup'
                        }
                        break
                    }
                    'Waiting' {
                        [void](Complete-ShutdownRequest)
                        if (-not (Test-ChildAlive)) {
                            $script:QuitPhase = 'Cleanup'
                            break
                        }
                        if ((Get-Date) -gt $script:QuitDeadline) {
                            Stop-ServiceChildForced
                            $script:QuitPhase = 'Cleanup'
                        }
                        break
                    }
                    'Cleanup' {
                        Exit-Tray -Reason 'user'
                        break
                    }
                }
                break
            }
            default {
                break
            }
        }
        Update-MenuState
    } catch {
        Write-TrayLog -Level ERROR -Event 'tray-notice' -Data @{
            status = 'tick-failed'
            reason = $_.Exception.GetType().Name
        }
    }
}

# 关闭 UI（预检致命失败 / 全局异常 / 正常退出共用）：停 tick、隐藏并释放图标与菜单。
function Stop-TrayUi {
    [CmdletBinding()] param()

    try {
        if ($null -ne $script:Watchdog) { $script:Watchdog.Stop(); $script:Watchdog.Dispose() }
    } catch { }
    $script:Watchdog = $null
    try {
        if ($null -ne $script:Notify) { $script:Notify.Visible = $false; $script:Notify.Dispose() }
    } catch { }
    $script:Notify = $null
    if ($null -ne $script:AttachedHealthProbe) {
        if ($null -ne $script:AttachedHealthProbe.Client) { try { $script:AttachedHealthProbe.Client.Dispose() } catch { } }
        $script:AttachedHealthProbe = $null
    }
    if ($null -ne $script:TrayArtwork) { $script:TrayArtwork.Dispose(); $script:TrayArtwork = $null }
    try {
        if ($null -ne $script:Menu) { $script:Menu.Dispose() }
    } catch { }
    $script:Menu = $null
}

# 清理：停 tick → 隐藏/释放图标与菜单 → 释放 Mutex（仅自己持有）→ 日志 → 结束消息循环。
function Exit-Tray {
    [CmdletBinding()]
    param([string]$Reason = 'user')

    if ($null -ne $script:ShutdownTask) { [void](Complete-ShutdownRequest) }
    Stop-TrayUi
    if ($script:MutexOwned -and $null -ne $script:Mutex) {
        try { [void]$script:Mutex.ReleaseMutex() } catch { }
        try { $script:Mutex.Dispose() } catch { }
        $script:MutexOwned = $false
    }
    Write-TrayLog -Level INFO -Event 'tray-exit' -Data @{ reason = $Reason; pid = $PID }
    [System.Windows.Forms.Application]::Exit()
}

# 致命错误的可见提示（UI 尚未建立时唯一的可见通道）；不抛。
function Show-FatalNotice {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Title,
        [Parameter(Mandatory = $true)][string]$Text
    )

    Show-TrayNotice -Title $Title -Text $Text -Icon 'Error'
    try {
        [void][System.Windows.Forms.MessageBox]::Show($Text, $Title, [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error)
    } catch { }
}

<#
  托盘入口：解析 dataDir/端口/URL → 单实例 Mutex → 建图标/菜单/tick →（attach 或启动子进程）→
  `Application::Run()` 消息循环（所有状态迁移在 tick 内）→ 返回退出码。
  只认 `Global\SynaptexTray`：创建失败报错退出，**不降级** `Local\`（D-T8-4）。
#>
function Invoke-TrayMain {
    [CmdletBinding()] param()

    try {
        try {
            $dataDir = Resolve-DataDir
            $script:DataDir = $dataDir
            $script:LogDir = Join-Path $dataDir $script:LogDirName
            [void][System.IO.Directory]::CreateDirectory($script:LogDir)
            $script:LogPath = Join-Path $script:LogDir $script:LogFileName

            Write-TrayLog -Level INFO -Event 'tray-start' -Data @{ pid = $PID; mutex = $script:MutexName }
            Write-TrayLog -Level INFO -Event 'data-dir' -Data @{ path = $dataDir }
            $script:ServicePort = Resolve-ServicePort -DataDir $dataDir
            # 就绪前一律用「探测 URL」（env/config 派生）；锁 url 只在就绪/attach 后权威（F3）。
            $script:ProbeUrl = Resolve-ProbeUrl -DataDir $dataDir -Port $script:ServicePort
            $script:ServiceUrl = $script:ProbeUrl
            Write-TrayLog -Level INFO -Event 'data-dir' -Data @{
                source = 'resolved'
                port = $script:ServicePort
                url = $script:ProbeUrl
            }
        } catch {
            Write-TrayLog -Level ERROR -Event 'mutex-fail' -Data @{ status = 'init-failed'; reason = $_.Exception.GetType().Name }
            Show-FatalNotice -Title 'Synaptex 启动失败' -Text '初始化失败：无法解析数据目录或端口（详见 tray.log）'
            return 1
        }

        $created = $false
        try {
            $script:Mutex = New-Object System.Threading.Mutex($true, $script:MutexName, [ref]$created)
        } catch {
            Write-TrayLog -Level ERROR -Event 'mutex-fail' -Data @{
                name = $script:MutexName
                reason = $_.Exception.GetType().Name
            }
            Show-FatalNotice -Title 'Synaptex 启动失败' -Text '无法创建全局单实例锁（Global\SynaptexTray）；请检查权限后重试'
            return 1
        }
        if (-not $created) {
            # 已有托盘实例：只打开管理页（锁 URL 可达则用它，否则回落探测 URL），不接管、不杀进程。
            Write-TrayLog -Level INFO -Event 'tray-start' -Data @{ status = 'already-running'; url = $script:ProbeUrl }
            $openUrl = $script:ProbeUrl
            $lockUrl = Resolve-ServiceUrl -DataDir $script:DataDir -Port $script:ServicePort
            if (-not [string]::IsNullOrWhiteSpace($lockUrl) -and (Test-ServiceHealth -Url $lockUrl -TimeoutMs 500)) {
                $openUrl = $lockUrl
            }
            if (-not [string]::IsNullOrWhiteSpace($openUrl)) {
                try { Start-Process -FilePath "$($openUrl)/settings" -ErrorAction Stop } catch { }
            }
            return 0
        }
        $script:MutexOwned = $true

        # --- UI（WinForms 需 STA；VBS 启动的 powershell.exe 默认 STA） ---
        [System.Windows.Forms.Application]::EnableVisualStyles()
        $menu = New-TrayMenu
        [void](New-TrayIcon -Menu $menu)
        $script:Watchdog = New-Object System.Windows.Forms.Timer
        $script:Watchdog.Interval = $script:TickIntervalMs
        $script:Watchdog.add_Tick({ Invoke-WatchdogTick })
        $script:Watchdog.Start()

        # --- 全局异常处理（F5/plan §3.4）：写 tray.log（只记类型，不含堆栈/敏感值）+ 气泡 + 安全退出 ---
        [System.Windows.Forms.Application]::add_ThreadException({
            param($sender, $eventArgs)
            $errorType = 'unknown'
            try { if ($null -ne $eventArgs -and $null -ne $eventArgs.Exception) { $errorType = $eventArgs.Exception.GetType().Name } } catch { }
            Write-TrayLog -Level ERROR -Event 'tray-notice' -Data @{ status = 'thread-exception'; 'error-class' = $errorType }
            try { Show-Balloon -Title 'Synaptex' -Text '托盘发生未处理异常（详见 logs/tray.log）' -Icon 'Error' } catch { }
        })
        [System.AppDomain]::CurrentDomain.add_UnhandledException({
            param($sender, $eventArgs)
            $errorType = 'unknown'
            try { if ($null -ne $eventArgs -and $null -ne $eventArgs.ExceptionObject) { $errorType = $eventArgs.ExceptionObject.GetType().Name } } catch { }
            Write-TrayLog -Level ERROR -Event 'tray-notice' -Data @{ status = 'unhandled-exception'; 'error-class' = $errorType }
            try { Stop-TrayUi } catch { }
            try { [System.Windows.Forms.Application]::Exit() } catch { }
        })

        # --- attach 判定（D-T8-2）：用**探测 URL**（不读旧锁，F3）；服务已在运行 → 只读托管 ---
        if (Test-ServiceHealth -Url $script:ProbeUrl -TimeoutMs $script:HealthProbeTimeoutMs) {
            # 就绪后才把锁 url 当权威（页面/复制地址/第二实例）。
            $script:ServiceUrl = Resolve-ServiceUrl -DataDir $script:DataDir -Port $script:ServicePort
            $script:State = 'Attached'
            Write-TrayLog -Level INFO -Event 'tray-attach-existing' -Data @{ url = $script:ServiceUrl }
            Show-Balloon -Title 'Synaptex' -Text '已接管到外部已启动的服务（只读托管）' -Icon 'Info'
        } else {
            $script:State = 'Init'
            if (Start-ServiceChild) {
                $script:StartDeadline = (Get-Date).AddSeconds($script:HealthTimeoutSec)
                $script:State = 'Starting'
                Write-TrayLog -Level INFO -Event 'service-start' -Data @{
                    status = 'supervised'
                    pid = $script:ChildPid
                }
            } else {
                $script:State = 'Failed'
                # F2：气泡给**具体原因**（预检失败时 service.err.log 可能不存在，不指向它）。
                $hint = $script:LastStartFailureHint
                if ([string]::IsNullOrWhiteSpace($hint)) { $hint = '服务未能启动（详见 logs/tray.log）' }
                Show-Balloon -Title 'Synaptex 启动失败' -Text $hint -Icon 'Error'
                Write-TrayLog -Level ERROR -Event 'service-start' -Data @{
                    status = 'start-failed'
                    kind = $script:LastStartFailureKind
                    hint = $hint
                }
                # 缺 Node / 缺构建产物属不可恢复前置条件：给 2s 让气泡可见，然后清理 UI 并 exit 1
                # （plan §4.1/M13：不留后台图标、不进入消息循环）。
                if ($script:LastStartFailureKind -eq 'no-node' -or $script:LastStartFailureKind -eq 'no-entry') {
                    Start-Sleep -Milliseconds 2000
                    Stop-TrayUi
                    return 1
                }
            }
        }
        Update-MenuState

        # --- 消息循环：所有状态迁移由 1s tick 驱动；退出由 Exit-Tray → Application::Exit ---
        [System.Windows.Forms.Application]::Run()
        return 0
    } catch {
        try {
            Write-TrayLog -Level ERROR -Event 'tray-notice' -Data @{
                status = 'fatal'
                reason = $_.Exception.GetType().Name
            }
        } catch { }
        Show-FatalNotice -Title 'Synaptex 启动失败' -Text '托盘发生未预期异常（详见 tray.log）'
        return 1
    } finally {
        # Exit-Tray 通常已释放；这里兜底（幂等：MutexOwned 会置 false）。
        if ($script:MutexOwned -and $null -ne $script:Mutex) {
            try { [void]$script:Mutex.ReleaseMutex() } catch { }
            try { $script:Mutex.Dispose() } catch { }
            $script:MutexOwned = $false
        }
    }
}

# ---------------------------------------------------------------------------
# 入口：只有真正执行脚本时才进 main；dot-source 只加载纯函数（测试用，不启动任何进程/UI）。
# ---------------------------------------------------------------------------
if ($MyInvocation.InvocationName -ne '.') {
    exit (Invoke-TrayMain)
}
