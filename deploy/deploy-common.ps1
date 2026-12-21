#Requires -Version 5.1
<#
.SYNOPSIS
  Synaptex 本地部署/更新工具的共享函数（Windows PowerShell 5.1 兼容）。

.DESCRIPTION
  只被 deploy\*.ps1 点源（dot-source）加载；测试也可点源后直接调用纯函数。
  不在这里执行安装/更新动作，也不在加载期写任何文件。

  约定：
  * 安装布局：<InstallDir>\node_modules\@synaptex\cli\... + <InstallDir>\synaptex-install.json。
  * 安装标记是「本工具管理的目录」的唯一凭据；删除前必须校验它是 schemaVersion=1/product=synaptex。
  * 临时 staging/work 目录只在安装目录的同级创建，名字固定前缀，清理前校验父目录与前缀。
  * 所有进程停止/删除快捷方式/删除目录动作都有显式路径与归属校验，绝不按名字批量操作。
#>

Set-StrictMode -Version 2.0

$script:SynaptexMarkerName = 'synaptex-install.json'
$script:SynaptexProduct = 'synaptex'
$script:SynaptexPackageName = '@synaptex/cli'

function Get-SynaptexNormalizedFullPath {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$Path)

    $full = [System.IO.Path]::GetFullPath($Path)
    $root = [System.IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) {
        $full = $full.TrimEnd([char[]]@('\', '/'))
    }
    return $full
}

function Assert-SynaptexAbsolutePath {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Label
    )

    if ([string]::IsNullOrWhiteSpace($Path)) { throw ($Label + ' 不能为空') }
    if (-not [System.IO.Path]::IsPathRooted($Path)) {
        throw ($Label + ' 必须是绝对路径：' + $Path)
    }
    return (Get-SynaptexNormalizedFullPath -Path $Path)
}

function Assert-SynaptexNotDriveRoot {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Label
    )

    $full = Get-SynaptexNormalizedFullPath -Path $Path
    $root = Get-SynaptexNormalizedFullPath -Path ([System.IO.Path]::GetPathRoot($full))
    if ($full -ieq $root) { throw ($Label + ' 不能是磁盘根目录：' + $full) }
}

function Resolve-SynaptexInstallDir {
    [CmdletBinding()]
    param([string]$InstallDir)

    if ([string]::IsNullOrWhiteSpace($InstallDir)) {
        $localAppData = [Environment]::GetFolderPath('LocalApplicationData')
        if ([string]::IsNullOrWhiteSpace($localAppData)) {
            throw '无法解析 LOCALAPPDATA，请显式传入 -InstallDir。'
        }
        $InstallDir = Join-Path $localAppData 'Programs\Synaptex'
    }
    $full = Assert-SynaptexAbsolutePath -Path $InstallDir -Label '安装目录'
    Assert-SynaptexNotDriveRoot -Path $full -Label '安装目录'
    return $full
}

function Resolve-SynaptexDataDir {
    [CmdletBinding()]
    param([string]$DataDir)

    if (-not [string]::IsNullOrWhiteSpace($DataDir)) {
        $full = Assert-SynaptexAbsolutePath -Path $DataDir -Label '数据目录'
        Assert-SynaptexNotDriveRoot -Path $full -Label '数据目录'
        return $full
    }
    $envHome = $env:SYNAPTEX_HOME
    if (-not [string]::IsNullOrWhiteSpace($envHome)) {
        $full = Assert-SynaptexAbsolutePath -Path $envHome.Trim() -Label 'SYNAPTEX_HOME'
        Assert-SynaptexNotDriveRoot -Path $full -Label 'SYNAPTEX_HOME'
        return $full
    }
    $appData = [Environment]::GetFolderPath('ApplicationData')
    if (-not [string]::IsNullOrWhiteSpace($appData)) {
        $full = Join-Path $appData 'Synaptex'
        Assert-SynaptexNotDriveRoot -Path $full -Label '数据目录'
        return (Get-SynaptexNormalizedFullPath -Path $full)
    }
    $userProfile = [Environment]::GetFolderPath('UserProfile')
    if (-not [string]::IsNullOrWhiteSpace($userProfile)) {
        $full = Join-Path $userProfile '.synaptex'
        Assert-SynaptexNotDriveRoot -Path $full -Label '数据目录'
        return (Get-SynaptexNormalizedFullPath -Path $full)
    }
    throw '无法解析数据目录（SYNAPTEX_HOME / APPDATA / 用户目录均不可用）。'
}

function Resolve-SynaptexShortcutDir {
    [CmdletBinding()]
    param(
        [string]$Path,
        [Parameter(Mandatory = $true)][ValidateSet('StartMenu', 'Desktop', 'Startup')][string]$Kind
    )

    if (-not [string]::IsNullOrWhiteSpace($Path)) {
        return (Assert-SynaptexAbsolutePath -Path $Path -Label ($Kind + ' 目录'))
    }
    $folder = 'Programs'
    if ($Kind -eq 'Desktop') { $folder = 'DesktopDirectory' }
    if ($Kind -eq 'Startup') { $folder = 'Startup' }
    $resolved = [Environment]::GetFolderPath($folder)
    if ([string]::IsNullOrWhiteSpace($resolved)) {
        throw ('无法解析 ' + $Kind + ' 目录，请显式传入对应 -' + $Kind + 'Dir。')
    }
    return (Get-SynaptexNormalizedFullPath -Path $resolved)
}

function Get-SynaptexShortcutPath {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][ValidateSet('StartMenu', 'Desktop', 'Startup')][string]$Kind,
        [Parameter(Mandatory = $true)][string]$Dir
    )

    $name = if ($Kind -eq 'Startup') { 'Synaptex 托盘.lnk' } else { 'Synaptex.lnk' }
    return (Join-Path (Get-SynaptexNormalizedFullPath -Path $Dir) $name)
}

function Get-SynaptexSha256 {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$Path)

    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
}

function Write-SynaptexUtf8File {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )

    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8)
}

function Get-SynaptexTail {
    [CmdletBinding()]
    param(
        [string]$Text,
        [int]$MaxChars = 4000
    )

    if ([string]::IsNullOrEmpty($Text)) { return '' }
    if ($Text.Length -le $MaxChars) { return $Text }
    return $Text.Substring($Text.Length - $MaxChars)
}

# ---------------------------------------------------------------------------
# 运行时定位 / 包校验
# ---------------------------------------------------------------------------

function Find-SynaptexNodeRuntime {
    [CmdletBinding()]
    param()

    $cmd = Get-Command -Name 'node.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $nodePath = $null
    if ($null -ne $cmd) {
        $nodePath = [string]$cmd.Path
    } else {
        $programFiles = [Environment]::GetFolderPath('ProgramFiles')
        if (-not [string]::IsNullOrWhiteSpace($programFiles)) {
            $candidate = Join-Path $programFiles 'nodejs\node.exe'
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { $nodePath = $candidate }
        }
    }
    if ([string]::IsNullOrWhiteSpace($nodePath) -or -not (Test-Path -LiteralPath $nodePath -PathType Leaf)) {
        throw '找不到 Node.js（需要 24.x：>=24.9.0 <25）。请安装并确保 node.exe 在 PATH 中。'
    }

    # 不要在这里接 Select-Object -First 1：PS 5.1 会提前截断原生命令管道，
    # 使 $LASTEXITCODE 偶发 -1（实测 v24.24.0 下随启动时序变化）。先收完整输出再取首行。
    $raw = & $nodePath --version 2>$null
    $code = $LASTEXITCODE
    $version = ([string]($raw | Select-Object -First 1)).Trim()
    if ($code -ne 0 -or $version -notmatch '^v(\d+)\.(\d+)\.(\d+)') {
        throw ('无法识别 Node.js 版本：' + $nodePath)
    }
    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    if ($major -ne 24 -or $minor -lt 9) {
        throw ('需要 Node.js >=24.9.0 <25（当前 ' + $version + '，路径 ' + $nodePath + '）。请把 Node 24 放到 PATH 首位后重试。')
    }
    return [pscustomobject]@{ Path = $nodePath; Version = $version }
}

function Find-SynaptexNpmCommand {
    [CmdletBinding()]
    param()

    $cmd = Get-Command -Name 'npm.cmd' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $cmd) { return [string]$cmd.Path }
    $programFiles = [Environment]::GetFolderPath('ProgramFiles')
    if (-not [string]::IsNullOrWhiteSpace($programFiles)) {
        $candidate = Join-Path $programFiles 'nodejs\npm.cmd'
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    throw '找不到 npm.cmd；请先安装 Node.js 24.x（含 npm）。'
}

function Invoke-SynaptexNativeCapture {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string[]]$ArgumentList,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory
    )

    Push-Location -LiteralPath $WorkingDirectory
    $oldPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $output = & $FilePath @ArgumentList 2>&1 | ForEach-Object { [string]$_ } | Out-String
        $code = $LASTEXITCODE
        return [pscustomobject]@{ ExitCode = $code; Output = $output }
    } finally {
        $ErrorActionPreference = $oldPreference
        Pop-Location
    }
}

function Test-SynaptexPackageRoot {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$PackageRoot)

    $root = Get-SynaptexNormalizedFullPath -Path $PackageRoot
    $required = @(
        'package.json',
        'dist\src\server\main.js',
        'dist\src\cli.js',
        'profiles\synaptex\package.json',
        'web\index.html',
        'web\settings.html',
        'tray-host\synaptex-tray.vbs',
        'tray-host\synaptex-tray.ps1',
        'tray-host\install.ps1',
        'deploy\install.ps1',
        'deploy\update.ps1',
        'deploy\uninstall.ps1',
        'deploy\status.ps1',
        'deploy\deploy-common.ps1'
    )
    foreach ($rel in $required) {
        $full = Join-Path $root $rel
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
            throw ('发布包内容不完整：缺少 ' + $rel + '（' + $root + '）。请用当前仓库重新 npm pack。')
        }
    }
    $pkgJson = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    $name = ''
    $version = ''
    if ($null -ne $pkgJson.PSObject.Properties['name']) { $name = [string]$pkgJson.name }
    if ($null -ne $pkgJson.PSObject.Properties['version']) { $version = [string]$pkgJson.version }
    if ($name -ne '@synaptex/cli') { throw ('发布包 package.json name 非 @synaptex/cli：' + $name) }
    if ([string]::IsNullOrWhiteSpace($version)) { throw '发布包 package.json 缺少 version。' }
    return $version
}

# ---------------------------------------------------------------------------
# 安装标记 / staging
# ---------------------------------------------------------------------------

function Get-SynaptexInstallMarker {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$InstallDir)

    $full = Get-SynaptexNormalizedFullPath -Path $InstallDir
    $markerPath = Join-Path $full $script:SynaptexMarkerName
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) {
        throw ('不是已安装的 Synaptex 目录（缺少 ' + $script:SynaptexMarkerName + '）：' + $full)
    }
    try {
        $obj = Get-Content -LiteralPath $markerPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    } catch {
        throw ('Synaptex 安装标记无法解析：' + $markerPath + '（' + $_.Exception.Message + '）')
    }
    $schemaVersion = 0
    $product = ''
    $version = ''
    $packageFile = ''
    $packageSha256 = ''
    $installedAt = ''
    $installedBy = ''
    try {
        if ($null -ne $obj.PSObject.Properties['schemaVersion']) { $schemaVersion = [int]$obj.schemaVersion }
        if ($null -ne $obj.PSObject.Properties['product']) { $product = [string]$obj.product }
        if ($null -ne $obj.PSObject.Properties['version']) { $version = [string]$obj.version }
        if ($null -ne $obj.PSObject.Properties['packageFile']) { $packageFile = [string]$obj.packageFile }
        if ($null -ne $obj.PSObject.Properties['packageSha256']) { $packageSha256 = [string]$obj.packageSha256 }
        if ($null -ne $obj.PSObject.Properties['installedAt']) { $installedAt = [string]$obj.installedAt }
        if ($null -ne $obj.PSObject.Properties['installedBy']) { $installedBy = [string]$obj.installedBy }
    } catch {
        throw ('Synaptex 安装标记字段无效：' + $markerPath)
    }
    if ($schemaVersion -ne 1 -or $product -ne $script:SynaptexProduct -or [string]::IsNullOrWhiteSpace($version)) {
        throw ('Synaptex 安装标记内容无效（拒绝把该目录当作本工具管理的安装）：' + $markerPath)
    }
    return [pscustomobject]@{
        MarkerPath = $markerPath
        SchemaVersion = $schemaVersion
        Product = $product
        Version = $version
        PackageFile = $packageFile
        PackageSha256 = $packageSha256
        InstalledAt = $installedAt
        InstalledBy = $installedBy
    }
}

function Initialize-SynaptexStage {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$PackagePath,
        [Parameter(Mandatory = $true)][string]$StageDir,
        [Parameter(Mandatory = $true)][string]$NpmCmd,
        [Parameter(Mandatory = $true)][string]$InstalledBy
    )

    $packageFull = Get-SynaptexNormalizedFullPath -Path $PackagePath
    if (-not (Test-Path -LiteralPath $packageFull -PathType Leaf)) {
        throw ('找不到发布包文件：' + $packageFull)
    }
    $stageFull = Get-SynaptexNormalizedFullPath -Path $StageDir
    if (Test-Path -LiteralPath $stageFull) {
        throw ('暂存目录已存在，拒绝复用：' + $stageFull)
    }
    $packageSha = Get-SynaptexSha256 -Path $packageFull
    $packageFile = [System.IO.Path]::GetFileName($packageFull)
    [void][System.IO.Directory]::CreateDirectory($stageFull)

    Write-SynaptexUtf8File -Path (Join-Path $stageFull 'package.json') -Content (@{
        name = 'synaptex-deployment'
        version = '1.0.0'
        private = $true
    } | ConvertTo-Json -Depth 4)

    $args = @('install', '--omit=dev', '--no-audit', '--no-fund', '--no-progress', '--no-save', $packageFull)
    $npm = Invoke-SynaptexNativeCapture -FilePath $NpmCmd -ArgumentList $args -WorkingDirectory $stageFull
    if ($npm.ExitCode -ne 0) {
        throw ('npm install 失败（exit ' + $npm.ExitCode + '）：' + [Environment]::NewLine + (Get-SynaptexTail -Text $npm.Output))
    }

    $packageRoot = Join-Path $stageFull 'node_modules\@synaptex\cli'
    $version = Test-SynaptexPackageRoot -PackageRoot $packageRoot
    $marker = [ordered]@{
        schemaVersion = 1
        product = $script:SynaptexProduct
        version = $version
        packageName = $script:SynaptexPackageName
        packageFile = $packageFile
        packageSha256 = $packageSha
        installedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        installedBy = $InstalledBy
    }
    Write-SynaptexUtf8File -Path (Join-Path $stageFull $script:SynaptexMarkerName) -Content ($marker | ConvertTo-Json -Depth 5)
    return [pscustomobject]@{
        StageDir = $stageFull
        PackageRoot = (Get-SynaptexNormalizedFullPath -Path $packageRoot)
        Version = $version
        PackageSha256 = $packageSha
        PackageFile = $packageFile
    }
}

function Remove-SynaptexOwnedInstallDir {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$InstallDir)

    $full = Get-SynaptexNormalizedFullPath -Path $InstallDir
    Assert-SynaptexNotDriveRoot -Path $full -Label '安装目录'
    [void](Get-SynaptexInstallMarker -InstallDir $full)
    Write-Host ('删除安装目录：' + $full)
    Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop
}

function Remove-SynaptexStagingDir {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$ExpectedParent
    )

    if (-not (Test-Path -LiteralPath $Path)) { return }
    $full = Get-SynaptexNormalizedFullPath -Path $Path
    $parent = Get-SynaptexNormalizedFullPath -Path $ExpectedParent
    $actualParent = Get-SynaptexNormalizedFullPath -Path ([System.IO.Path]::GetDirectoryName($full))
    $leaf = [System.IO.Path]::GetFileName($full)
    $allowed = $leaf.StartsWith('.synaptex-staging-', [System.StringComparison]::OrdinalIgnoreCase) -or
        $leaf.StartsWith('.synaptex-work-', [System.StringComparison]::OrdinalIgnoreCase)
    if ($actualParent -ine $parent -or -not $allowed) {
        throw ('拒绝清理非暂存目录：' + $full + '（父目录=' + $actualParent + '）')
    }
    Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop
}

# ---------------------------------------------------------------------------
# 发布包运行时健康检查（真实启动 → /health 200 → /api/shutdown 202 → 退出码 0）
# ---------------------------------------------------------------------------

function Get-SynaptexFreeLoopbackPort {
    [CmdletBinding()]
    param()

    $listener = New-Object System.Net.Sockets.TcpListener -ArgumentList ([System.Net.IPAddress]::Loopback), 0
    $listener.Start()
    try {
        return [int]$listener.LocalEndpoint.Port
    } finally {
        $listener.Stop()
    }
}

function Get-SynaptexTaskText {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)]$Task)

    try {
        if (-not $Task.Wait(5000)) { return '' }
        return [string]$Task.Result
    } catch {
        return ''
    }
}

function Test-SynaptexRuntimeHealth {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$PackageRoot,
        [Parameter(Mandatory = $true)][string]$NodeExe,
        [Parameter(Mandatory = $true)][string]$DataDir,
        [int]$TimeoutSec = 30
    )

    $root = Get-SynaptexNormalizedFullPath -Path $PackageRoot
    $entry = Join-Path $root 'dist\src\server\main.js'
    if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) {
        throw ('健康检查失败：缺少服务入口 ' + $entry)
    }
    if (-not (Test-Path -LiteralPath $DataDir -PathType Container)) {
        [void][System.IO.Directory]::CreateDirectory($DataDir)
    }
    $port = Get-SynaptexFreeLoopbackPort
    $base = 'http://127.0.0.1:' + $port

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $NodeExe
    $psi.Arguments = '"' + $entry + '"'
    $psi.WorkingDirectory = $root
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.EnvironmentVariables['SYNAPTEX_HOME'] = $DataDir
    $psi.EnvironmentVariables['SYNAPTEX_PORT'] = [string]$port

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi
    $stdoutTask = $null
    $stderrTask = $null
    try {
        if (-not $process.Start()) { throw '无法启动服务进程进行健康检查。' }
        $stdoutTask = $process.StandardOutput.ReadToEndAsync()
        $stderrTask = $process.StandardError.ReadToEndAsync()

        $healthy = $false
        $lastError = ''
        $deadline = (Get-Date).AddSeconds($TimeoutSec)
        while ((Get-Date) -lt $deadline) {
            if ($process.HasExited) { break }
            try {
                $health = Invoke-WebRequest -UseBasicParsing -Uri ($base + '/health') -TimeoutSec 2 -ErrorAction Stop
                if ([int]$health.StatusCode -eq 200) {
                    $body = $health.Content | ConvertFrom-Json -ErrorAction Stop
                    if ([string]$body.status -eq 'ok') { $healthy = $true; break }
                }
            } catch {
                $lastError = $_.Exception.Message
            }
            Start-Sleep -Milliseconds 250
        }
        if (-not $healthy) {
            if (-not $process.HasExited) {
                try { $process.Kill() } catch { }
                [void]$process.WaitForExit(5000)
            }
            $stdout = Get-SynaptexTaskText -Task $stdoutTask
            $stderr = Get-SynaptexTaskText -Task $stderrTask
            throw ('服务健康检查失败（' + $TimeoutSec + 's 内 /health 未就绪；' + $lastError + '）。' +
                [Environment]::NewLine + 'stdout: ' + (Get-SynaptexTail -Text $stdout 1200) +
                [Environment]::NewLine + 'stderr: ' + (Get-SynaptexTail -Text $stderr 1200))
        }

        $shutdownStatus = 0
        try {
            $shutdown = Invoke-WebRequest -UseBasicParsing -Method Post -Uri ($base + '/api/shutdown') `
                -Headers @{ 'X-Synaptex-Request' = '1' } -ContentType 'application/json' -Body '{}' `
                -TimeoutSec 5 -ErrorAction Stop
            $shutdownStatus = [int]$shutdown.StatusCode
        } catch {
            throw ('健康检查通过后 POST /api/shutdown 失败：' + $_.Exception.Message)
        }
        if ($shutdownStatus -ne 202) {
            throw ('健康检查通过后 /api/shutdown 返回 ' + $shutdownStatus + '（期望 202）。')
        }
        if (-not $process.WaitForExit(10000)) {
            try { $process.Kill() } catch { }
            throw '服务在 /api/shutdown 后 10s 内未退出（可能残留后台进程）。'
        }
        $exitCode = $process.ExitCode
        $stdout = Get-SynaptexTaskText -Task $stdoutTask
        $stderr = Get-SynaptexTaskText -Task $stderrTask
        if ($exitCode -ne 0) {
            throw ('服务经 /api/shutdown 的退出码为 ' + $exitCode + '（期望 0）。' + [Environment]::NewLine +
                'stdout: ' + (Get-SynaptexTail -Text $stdout 1200) + [Environment]::NewLine +
                'stderr: ' + (Get-SynaptexTail -Text $stderr 1200))
        }
        return [pscustomobject]@{ Port = $port; Url = $base; ExitCode = $exitCode; Stdout = $stdout; Stderr = $stderr }
    } finally {
        if ($null -ne $process) {
            try {
                if (-not $process.HasExited) {
                    $process.Kill()
                    [void]$process.WaitForExit(5000)
                }
            } catch { }
            $process.Dispose()
        }
    }
}

# ---------------------------------------------------------------------------
# 快捷方式（只管理指向本安装 VBS 的固定文件名）
# ---------------------------------------------------------------------------

function Get-SynaptexShortcutDetails {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$ShortcutPath)

    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($ShortcutPath)
        return [pscustomobject]@{
            TargetPath = [string]$shortcut.TargetPath
            Arguments = [string]$shortcut.Arguments
            WorkingDirectory = [string]$shortcut.WorkingDirectory
        }
    } finally {
        try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } catch { }
    }
}

function Test-SynaptexShortcutOwned {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$ShortcutPath,
        [Parameter(Mandatory = $true)][string]$VbsPath
    )

    if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) { return $false }
    try { $details = Get-SynaptexShortcutDetails -ShortcutPath $ShortcutPath } catch { return $false }
    if ([System.IO.Path]::GetFileName($details.TargetPath) -ine 'wscript.exe') { return $false }
    $arguments = ([string]$details.Arguments).Trim()
    if ($arguments.StartsWith('"') -and $arguments.EndsWith('"') -and $arguments.Length -ge 2) {
        $arguments = $arguments.Substring(1, $arguments.Length - 2).Trim()
    }
    if ([string]::IsNullOrWhiteSpace($arguments)) { return $false }
    try {
        $actual = [System.IO.Path]::GetFullPath($arguments)
        $expected = [System.IO.Path]::GetFullPath($VbsPath)
        return ($actual -ieq $expected)
    } catch {
        return $false
    }
}

function New-SynaptexShortcut {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$ShortcutPath,
        [Parameter(Mandatory = $true)][string]$VbsPath,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [Parameter(Mandatory = $true)][string]$Description
    )

    $vbsFull = [System.IO.Path]::GetFullPath($VbsPath)
    if (-not (Test-Path -LiteralPath $vbsFull -PathType Leaf)) {
        throw ('找不到托盘启动脚本：' + $vbsFull)
    }
    $wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
    if (-not (Test-Path -LiteralPath $wscript -PathType Leaf)) { throw ('找不到 wscript.exe：' + $wscript) }
    if (Test-Path -LiteralPath $ShortcutPath) {
        if (-not (Test-SynaptexShortcutOwned -ShortcutPath $ShortcutPath -VbsPath $vbsFull)) {
            throw ('已有同名快捷方式但不指向本安装（拒绝覆盖）：' + $ShortcutPath)
        }
    }
    $parent = [System.IO.Path]::GetDirectoryName($ShortcutPath)
    [void][System.IO.Directory]::CreateDirectory($parent)
    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($ShortcutPath)
        $shortcut.TargetPath = $wscript
        $shortcut.Arguments = '"' + $vbsFull + '"'
        $shortcut.WorkingDirectory = [System.IO.Path]::GetFullPath($WorkingDirectory)
        $shortcut.Description = $Description
        $shortcut.IconLocation = $wscript + ',0'
        [void]$shortcut.Save()
    } finally {
        try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } catch { }
    }
}

function Remove-SynaptexShortcut {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$ShortcutPath,
        [Parameter(Mandatory = $true)][string]$VbsPath
    )

    if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) { return $false }
    if (-not (Test-SynaptexShortcutOwned -ShortcutPath $ShortcutPath -VbsPath $VbsPath)) {
        Write-Host ('跳过快捷方式（不是指向当前安装的托盘启动器，拒绝删除）：' + $ShortcutPath) -ForegroundColor Yellow
        return $false
    }
    Remove-Item -LiteralPath $ShortcutPath -Force -ErrorAction Stop
    return $true
}

# ---------------------------------------------------------------------------
# 安装进程探测 / 停服（更新与卸载共用）
# ---------------------------------------------------------------------------

function Get-SynaptexInstallPaths {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$InstallDir)

    $full = Get-SynaptexNormalizedFullPath -Path $InstallDir
    $packageRoot = Join-Path $full 'node_modules\@synaptex\cli'
    return [pscustomobject]@{
        InstallDir = $full
        PackageRoot = $packageRoot
        Entry = (Join-Path $packageRoot 'dist\src\server\main.js')
        TrayVbs = (Join-Path $packageRoot 'tray-host\synaptex-tray.vbs')
        TrayScript = (Join-Path $packageRoot 'tray-host\synaptex-tray.ps1')
    }
}

function Get-SynaptexTrayProcesses {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$InstallDir)

    $paths = Get-SynaptexInstallPaths -InstallDir $InstallDir
    $result = @()
    $all = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)
    foreach ($p in $all) {
        $cmd = [string]$p.CommandLine
        if ([string]::IsNullOrWhiteSpace($cmd)) { continue }
        if ($cmd.IndexOf($paths.TrayScript, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
        if ([string]$p.Name -notmatch '^(powershell|pwsh|wscript)\.exe$') { continue }
        $result += $p
    }
    return $result
}

function Get-SynaptexLockInfo {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$DataDir)

    $lockFile = Join-Path (Get-SynaptexNormalizedFullPath -Path $DataDir) 'synaptex.lock'
    if (-not (Test-Path -LiteralPath $lockFile -PathType Leaf)) { return $null }
    try {
        $obj = Get-Content -LiteralPath $lockFile -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        $pidValue = 0
        $urlValue = ''
        if ($null -ne $obj.PSObject.Properties['pid']) { $pidValue = [int]$obj.pid }
        if ($null -ne $obj.PSObject.Properties['url']) { $urlValue = [string]$obj.url }
        if ($pidValue -le 0) { return $null }
        return [pscustomobject]@{ File = $lockFile; Pid = $pidValue; Url = $urlValue }
    } catch {
        return $null
    }
}

function Test-SynaptexNodeCommandForInstall {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]$ProcessInfo,
        [Parameter(Mandatory = $true)][string]$InstallDir
    )

    if ([string]$ProcessInfo.Name -ine 'node.exe') { return $false }
    $cmd = [string]$ProcessInfo.CommandLine
    if ([string]::IsNullOrWhiteSpace($cmd)) { return $false }
    $paths = Get-SynaptexInstallPaths -InstallDir $InstallDir
    if ($cmd.IndexOf($paths.Entry, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    $marker = 'dist\src\server\main.js'
    $markerForward = 'dist/src/server/main.js'
    return ($cmd.IndexOf($marker, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
        $cmd.IndexOf($markerForward, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
}

function Get-SynaptexServiceProcesses {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$InstallDir,
        [int[]]$TrayPids = @(),
        $LockInfo = $null
    )

    $paths = Get-SynaptexInstallPaths -InstallDir $InstallDir
    $result = @()
    $nodeProcesses = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop)
    foreach ($p in $nodeProcesses) {
        $cmd = [string]$p.CommandLine
        if ([string]::IsNullOrWhiteSpace($cmd)) { continue }
        $isOurs = $false
        if ($cmd.IndexOf($paths.Entry, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $isOurs = $true }
        if (-not $isOurs -and $TrayPids -contains [int]$p.ParentProcessId) {
            if ($cmd -match 'dist[\\/]src[\\/]server[\\/]main\.js') { $isOurs = $true }
        }
        if (-not $isOurs -and $null -ne $LockInfo -and [int]$p.ProcessId -eq [int]$LockInfo.Pid) {
            if ($cmd -match 'dist[\\/]src[\\/]server[\\/]main\.js') { $isOurs = $true }
        }
        if ($isOurs) { $result += $p }
    }
    return $result
}

function Request-SynaptexShutdown {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$ServiceUrl)

    $uri = ([string]$ServiceUrl).TrimEnd('/') + '/api/shutdown'
    $response = Invoke-WebRequest -UseBasicParsing -Method Post -Uri $uri `
        -Headers @{ 'X-Synaptex-Request' = '1' } -ContentType 'application/json' -Body '{}' `
        -TimeoutSec 5 -ErrorAction Stop
    return [int]$response.StatusCode
}

function Stop-SynaptexInstalledRuntime {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$InstallDir,
        [Parameter(Mandatory = $true)][string]$DataDir
    )

    $paths = Get-SynaptexInstallPaths -InstallDir $InstallDir
    $lockInfo = Get-SynaptexLockInfo -DataDir $DataDir
    $trayProcesses = @(Get-SynaptexTrayProcesses -InstallDir $InstallDir)
    $trayPids = @($trayProcesses | ForEach-Object { [int]$_.ProcessId })
    $serviceProcesses = @(Get-SynaptexServiceProcesses -InstallDir $InstallDir -TrayPids $trayPids -LockInfo $lockInfo)
    $servicePids = @($serviceProcesses | ForEach-Object { [int]$_.ProcessId })
    $result = [pscustomobject]@{
        WasRunning = ($trayPids.Count -gt 0 -or $servicePids.Count -gt 0)
        WasTrayRunning = ($trayPids.Count -gt 0)
        TrayPids = $trayPids
        ServicePids = $servicePids
        ForcedStop = $false
    }
    if (-not $result.WasRunning) { return $result }

    if ($servicePids.Count -gt 0) {
        # 停任何东西之前先确认可以定位到优雅停服地址（锁文件 + url）。
        if ($null -eq $lockInfo -or [string]::IsNullOrWhiteSpace($lockInfo.Url)) {
            throw ('检测到正在运行的 Synaptex 服务（PID ' + ($servicePids -join ',') + '），但无法从 ' + $DataDir +
                '\synaptex.lock 读取服务地址。请用 -DataDir 指定实际数据目录，或先退出托盘并手动停止服务。')
        }
    }

    foreach ($p in $trayProcesses) {
        $trayPid = [int]$p.ProcessId
        Write-Host ('停止托盘宿主 PID ' + $trayPid + '（' + $p.Name + '）')
        Stop-Process -Id $trayPid -Force -ErrorAction Stop
        $deadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $deadline) {
            if ($null -eq (Get-Process -Id $trayPid -ErrorAction SilentlyContinue)) { break }
            Start-Sleep -Milliseconds 100
        }
    }

    if ($servicePids.Count -eq 0) { return $result }

    $shutdownStatus = 0
    try {
        $shutdownStatus = Request-SynaptexShutdown -ServiceUrl $lockInfo.Url
    } catch {
        throw ('请求服务优雅停服失败（' + $lockInfo.Url + '/api/shutdown）：' + $_.Exception.Message)
    }
    if ($shutdownStatus -ne 202) {
        throw ('服务优雅停服返回 ' + $shutdownStatus + '（期望 202；' + $lockInfo.Url + '/api/shutdown）。')
    }

    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        $alive = @($servicePids | Where-Object { $null -ne (Get-Process -Id $_ -ErrorAction SilentlyContinue) })
        if ($alive.Count -eq 0) { break }
        Start-Sleep -Milliseconds 200
    }
    $alive = @($servicePids | Where-Object { $null -ne (Get-Process -Id $_ -ErrorAction SilentlyContinue) })
    if ($alive.Count -gt 0) {
        # 只允许杀经 CIM 复核仍指向本安装服务入口的旧 PID。
        $current = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)
        foreach ($pidValue in $alive) {
            $info = $current | Where-Object { [int]$_.ProcessId -eq [int]$pidValue } | Select-Object -First 1
            if ($null -eq $info) { continue }
            if (-not (Test-SynaptexNodeCommandForInstall -ProcessInfo $info -InstallDir $InstallDir)) {
                throw ('服务 PID ' + $pidValue + ' 在等待退出期间命令行为空或不再指向本安装，拒绝强杀。')
            }
            Write-Host ('服务未在 15s 内退出，强杀已核验 PID ' + $pidValue)
            Stop-Process -Id $pidValue -Force -ErrorAction Stop
            $result.ForcedStop = $true
        }
        $deadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $deadline) {
            $still = @($alive | Where-Object { $null -ne (Get-Process -Id $_ -ErrorAction SilentlyContinue) })
            if ($still.Count -eq 0) { break }
            Start-Sleep -Milliseconds 100
        }
        $still = @($alive | Where-Object { $null -ne (Get-Process -Id $_ -ErrorAction SilentlyContinue) })
        if ($still.Count -gt 0) { throw ('旧服务进程未退出：PID ' + ($still -join ',')) }
    }
    return $result
}

function Restore-SynaptexDataDir {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$DataDir,
        [Parameter(Mandatory = $true)][string]$BackupDataDir
    )

    $full = Get-SynaptexNormalizedFullPath -Path $DataDir
    Assert-SynaptexNotDriveRoot -Path $full -Label '数据目录'
    if (-not (Test-Path -LiteralPath $BackupDataDir -PathType Container)) {
        throw ('数据备份目录不存在：' + $BackupDataDir)
    }
    if (Test-Path -LiteralPath $full) {
        Write-Host ('回滚数据目录：' + $full)
        Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop
    }
    Copy-Item -LiteralPath $BackupDataDir -Destination $full -Recurse -Force -ErrorAction Stop
}
