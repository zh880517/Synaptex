#Requires -Version 5.1
<#
.SYNOPSIS
  Synaptex 本地部署/更新工具的共享函数（Windows PowerShell 5.1 兼容）。

.DESCRIPTION
  由 deploy\*.ps1 和 tray-host\install.ps1 点源（dot-source）加载，测试也可直接调用函数。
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
    if (-not [System.IO.Path]::IsPathRooted($Path) -or $Path -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\?\.]+\\[^\\]+)') {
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

function Assert-SynaptexLayout {
    param([string]$InstallDir, [string]$DataDir, [switch]$RequireDataOwner)
    $install = Resolve-SynaptexInstallDir $InstallDir
    $data = Resolve-SynaptexDataDir $DataDir
    foreach ($path in @($install, $data, ($install + '.backups'))) {
        for ($p = $path; $p; $p = [IO.Path]::GetDirectoryName($p)) {
            if (Test-Path -LiteralPath $p) {
                $item = Get-Item -LiteralPath $p -Force -ErrorAction Stop
                if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    throw ('目录无效或包含重解析点：' + $p)
                }
            }
        }
    }
    foreach ($app in @($install, ($install + '.backups'))) {
        if ($data -ieq $app -or $data.StartsWith($app + '\', 'OrdinalIgnoreCase') -or
            $app.StartsWith($data + '\', 'OrdinalIgnoreCase')) { throw '数据与安装或备份目录重叠' }
    }
    if ($RequireDataOwner -and (Test-Path -LiteralPath $data)) {
        $items = @(Get-ChildItem -LiteralPath $data -Force -ErrorAction Stop)
        if ($items.Count) {
            $profile = Join-Path $data 'dsh-profile\package.json'
            if (-not (Test-Path -LiteralPath $profile -PathType Leaf) -or
                (Get-Content -LiteralPath $profile -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop).name -ne 'synaptex-dsh-profile') {
                throw ('无法确认 Synaptex 数据目录归属：' + $data)
            }
        }
    }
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

function Test-SynaptexNodeVersion {
    param([string]$Version)
    if ($Version -notmatch '^v(\d+)\.(\d+)\.(\d+)$') { return $false }
    return ($Matches[1] -eq '26' -or ($Matches[1] -eq '24' -and [int]$Matches[2] -ge 9))
}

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
        throw '找不到 Node.js。请安装 Node 26.x 或 24.x（至少 24.9.0），确保 node.exe 在 PATH 中。'
    }

    # 不要在这里接 Select-Object -First 1：PS 5.1 会提前截断原生命令管道，
    # 使 $LASTEXITCODE 偶发 -1（实测 v24.24.0 下随启动时序变化）。先收完整输出再取首行。
    $raw = & $nodePath --version 2>$null
    $code = $LASTEXITCODE
    $version = ([string]($raw | Select-Object -First 1)).Trim()
    if ($code -ne 0 -or $version -notmatch '^v(\d+)\.(\d+)\.(\d+)') {
        throw ('无法识别 Node.js 版本：' + $nodePath)
    }
    if (-not (Test-SynaptexNodeVersion $version)) {
        throw ('需要 Node.js 26.x 或 24.x（至少 24.9.0），当前 ' + $version + '，路径 ' + $nodePath + '。请检查 PATH。')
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
    throw '找不到 npm.cmd；请安装包含 npm 的 Node.js。'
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
        'tray-host\SynaptexTray.exe',
        'deploy\install.ps1',
        'deploy\update.ps1',
        'deploy\uninstall.ps1',
        'deploy\status.ps1',
        'deploy\deploy-common.ps1'
    )
    foreach ($rel in $required) {
        $full = Join-Path $root $rel
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
            if ($rel -eq 'tray-host\SynaptexTray.exe' -and
                (Test-Path -LiteralPath (Join-Path $root 'scripts\windows\TrayHost.cs') -PathType Leaf)) { continue }
            throw ('发布包内容不完整：缺少 ' + $rel + '（' + $root + '）。请用当前仓库重新 npm pack。')
        }
    }
    $pkgJson = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    $name = ''
    $version = ''
    if ($null -ne $pkgJson.PSObject.Properties['name']) { $name = [string]$pkgJson.name }
    if ($null -ne $pkgJson.PSObject.Properties['version']) { $version = [string]$pkgJson.version }
    if ($name -ne '@synaptex/cli') { throw ('发布包 package.json name 非 @synaptex/cli：' + $name) }
    if ($version -notmatch '^[0-9A-Za-z][0-9A-Za-z.+-]*$') { throw '无效的发布包版本' }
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
    if ($schemaVersion -ne 1 -or $product -ne $script:SynaptexProduct -or $version -notmatch '^[0-9A-Za-z][0-9A-Za-z.+-]*$') {
        throw ('Synaptex 安装标记内容无效：' + $markerPath)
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
    # 调用方已独占创建暂存目录。
    $packageSha = Get-SynaptexSha256 -Path $packageFull
    $packageFile = [System.IO.Path]::GetFileName($packageFull)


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

# 健康检查退出后，Windows 仍可能短暂占用暂存文件。仅重试同父目录内的原子改名。
function Move-SynaptexStage {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$StageDir,
        [Parameter(Mandatory = $true)][string]$InstallDir
    )
    $stage = Get-SynaptexNormalizedFullPath -Path $StageDir
    $target = Get-SynaptexNormalizedFullPath -Path $InstallDir
    if ([IO.Path]::GetDirectoryName($stage) -ine [IO.Path]::GetDirectoryName($target) -or
        -not [IO.Path]::GetFileName($stage).StartsWith('.synaptex-staging-', [StringComparison]::OrdinalIgnoreCase)) {
        throw ('暂存目录与安装位置不匹配：' + $stage)
    }
    for ($attempt = 0; ; $attempt++) {
        try {
            # 目标已存在时 Directory.Move 必定失败，避免把暂存目录移入别人的安装。
            [IO.Directory]::Move($stage, $target)
            return
        } catch {
            $code = $_.Exception.GetBaseException().HResult -band 65535
            if ($attempt -ge 4 -or $code -notin @(5, 32, 33) -or
                (Test-Path -LiteralPath $target) -or -not (Test-Path -LiteralPath $stage -PathType Container)) {
                throw
            }
            Start-Sleep -Milliseconds (100 * ($attempt + 1))
        }
    }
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
    param([string]$DataDir)

    $address = [System.Net.IPAddress]::Loopback
    $configFile = Join-Path $DataDir 'config.json'
    if (Test-Path -LiteralPath $configFile -PathType Leaf) {
        $config = Get-Content -LiteralPath $configFile -Encoding UTF8 -Raw | ConvertFrom-Json -ErrorAction Stop
        if ($config.PSObject.Properties['server'] -and $config.server.PSObject.Properties['host']) {
            $name = $config.server.host
            if ($name -eq '::1' -or $name -eq '[::1]') { $address = [System.Net.IPAddress]::IPv6Loopback }
            elseif ($name -eq 'localhost') { $address = [Net.Dns]::GetHostAddresses('localhost')[0] }
            elseif ($name -ne '127.0.0.1') { throw '只允许回环监听地址' }
        }
    }

    $listener = New-Object System.Net.Sockets.TcpListener -ArgumentList $address, 0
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
    $port = Get-SynaptexFreeLoopbackPort -DataDir $DataDir
    $base = $null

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
                $bound = Get-SynaptexLockInfo $DataDir
                if (!$bound -or $bound.Pid -ne $process.Id -or ([uri]$bound.Url).Port -ne $port) {
                    throw '等待子进程写入实际监听地址'
                }
                $base = $bound.Url.TrimEnd('/')
                $health = Invoke-WebRequest -MaximumRedirection 0 -UseBasicParsing -Uri ($base + '/health') -TimeoutSec 2 -ErrorAction Stop
                if ([int]$health.StatusCode -eq 200) {
                    $body = $health.Content | ConvertFrom-Json -ErrorAction Stop
                    if ($body.status -ceq 'ok' -and $body.kbUri -is [string] -and $body.project -is [string] -and $body.serverTime) { $healthy = $true; break }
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
            $confirmed = Get-SynaptexLockInfo $DataDir
            if ($process.HasExited -or !$confirmed -or $confirmed.Pid -ne $process.Id -or $confirmed.Url -ne $bound.Url) {
                throw '预检进程已变化，拒绝停服'
            }
            $shutdown = Invoke-WebRequest -MaximumRedirection 0 -UseBasicParsing -Method Post -Uri ($base + '/api/shutdown') `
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
# 快捷方式（只管理指向本安装原生托盘 EXE 的固定文件名）
# ---------------------------------------------------------------------------

function Get-SynaptexShortcutDetails {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$ShortcutPath)

    # WScript.Shell 按系统代码页处理 .lnk 文件名。非 ASCII 时用 Shell 的 Unicode 接口只读打开。
    if ($ShortcutPath -match '[^\x00-\x7F]') {
        $desktop = New-Object -ComObject Shell.Application
        try {
            $folder = $desktop.NameSpace([IO.Path]::GetDirectoryName($ShortcutPath))
            $item = $folder.ParseName([IO.Path]::GetFileName($ShortcutPath))
            $link = $item.GetLink
            return [pscustomobject]@{
                TargetPath = [string]$link.Path
                Arguments = [string]$link.Arguments
                WorkingDirectory = [string]$link.WorkingDirectory
            }
        } finally {
            try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($desktop) } catch { }
        }
    }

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
        [string]$TargetPath,
        [string]$VbsPath
    )

    $legacyWscript = [string]::IsNullOrWhiteSpace($TargetPath) -and -not [string]::IsNullOrWhiteSpace($VbsPath)
    if ($legacyWscript) { $TargetPath = $VbsPath }

    if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) { return $false }
    try { $details = Get-SynaptexShortcutDetails -ShortcutPath $ShortcutPath } catch { return $false }
    try {
        $actual = [System.IO.Path]::GetFullPath([string]$details.TargetPath)
        $expected = [System.IO.Path]::GetFullPath($TargetPath)
        if ($legacyWscript) {
            $arguments = ([string]$details.Arguments).Trim()
            if ($arguments.StartsWith('"') -and $arguments.EndsWith('"') -and $arguments.Length -ge 2) {
                $arguments = $arguments.Substring(1, $arguments.Length - 2).Trim()
            }
            return ([System.IO.Path]::GetFileName($details.TargetPath) -ieq 'wscript.exe' -and
                [System.IO.Path]::GetFullPath($arguments) -ieq $expected)
        }
        return ($actual -ieq $expected -and [string]::IsNullOrWhiteSpace([string]$details.Arguments))
    } catch {
        return $false
    }
}

function New-SynaptexShortcut {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$ShortcutPath,
        [string]$TargetPath,
        [string]$VbsPath,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [Parameter(Mandatory = $true)][string]$Description
    )

    $legacyWscript = [string]::IsNullOrWhiteSpace($TargetPath) -and -not [string]::IsNullOrWhiteSpace($VbsPath)
    if ($legacyWscript) { $TargetPath = $VbsPath }
    $targetFull = [System.IO.Path]::GetFullPath($TargetPath)
    if (-not (Test-Path -LiteralPath $targetFull -PathType Leaf)) {
        throw ('找不到托盘宿主：' + $targetFull)
    }
    $shortcutTarget = $targetFull
    $shortcutArguments = ''
    $shortcutIcon = $targetFull + ',0'
    if ($legacyWscript) {
        $shortcutTarget = Join-Path $env:SystemRoot 'System32\wscript.exe'
        $shortcutArguments = '"' + $targetFull + '"'
        $shortcutIcon = $shortcutTarget + ',0'
    }
    $existing = Test-Path -LiteralPath $ShortcutPath
    if ($existing) {
        $owned = if ($legacyWscript) {
            Test-SynaptexShortcutOwned -ShortcutPath $ShortcutPath -VbsPath $targetFull
        } else {
            Test-SynaptexShortcutOwned -ShortcutPath $ShortcutPath -TargetPath $targetFull
        }
        if (-not $owned) {
            throw ('已有同名快捷方式但不指向本安装（拒绝覆盖）：' + $ShortcutPath)
        }
    }
    $parent = [System.IO.Path]::GetDirectoryName($ShortcutPath)
    [void][System.IO.Directory]::CreateDirectory($parent)
    # COM 只写 ASCII 文件名，再用 Unicode 文件 API 移到约定的固定路径。
    $pending = Join-Path $parent ('.synaptex-' + [guid]::NewGuid().ToString('N') + '.lnk')
    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($pending)
        $shortcut.TargetPath = $shortcutTarget
        $shortcut.Arguments = $shortcutArguments
        $shortcut.WorkingDirectory = [System.IO.Path]::GetFullPath($WorkingDirectory)
        $shortcut.Description = $Description
        $shortcut.IconLocation = $shortcutIcon
        [void]$shortcut.Save()
        if ($existing) {
            $owned = if ($legacyWscript) {
                Test-SynaptexShortcutOwned -ShortcutPath $ShortcutPath -VbsPath $targetFull
            } else {
                Test-SynaptexShortcutOwned -ShortcutPath $ShortcutPath -TargetPath $targetFull
            }
            if (-not $owned) {
                throw ('快捷方式归属已改变：' + $ShortcutPath)
            }
            [IO.File]::Replace($pending, $ShortcutPath, [System.Management.Automation.Language.NullString]::Value)
        } else {
            [IO.File]::Move($pending, $ShortcutPath)
        }
    } finally {
        if ([IO.File]::Exists($pending)) { [IO.File]::Delete($pending) }
        try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } catch { }
    }
}

function Remove-SynaptexShortcut {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$ShortcutPath,
        [string]$TargetPath,
        [string]$VbsPath
    )

    $legacyWscript = [string]::IsNullOrWhiteSpace($TargetPath) -and -not [string]::IsNullOrWhiteSpace($VbsPath)
    if ($legacyWscript) { $TargetPath = $VbsPath }

    if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) { return $false }
    $owned = if ($legacyWscript) {
        Test-SynaptexShortcutOwned -ShortcutPath $ShortcutPath -VbsPath $TargetPath
    } else {
        Test-SynaptexShortcutOwned -ShortcutPath $ShortcutPath -TargetPath $TargetPath
    }
    if (-not $owned) {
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
        TrayExe = (Join-Path $packageRoot 'tray-host\SynaptexTray.exe')
    }
}

function Start-SynaptexTrayHost {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$InstallDir)

    $paths = Get-SynaptexInstallPaths -InstallDir $InstallDir
    if (-not (Test-Path -LiteralPath $paths.TrayExe -PathType Leaf)) {
        throw ('原生托盘宿主不存在：' + $paths.TrayExe)
    }
    return Start-Process -FilePath $paths.TrayExe `
        -WorkingDirectory $paths.PackageRoot -WindowStyle Hidden -PassThru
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
        if ($cmd -notmatch ('(?i)^"?' + [regex]::Escape($paths.TrayExe) + '"?\s*$')) { continue }
        if ([string]$p.Name -ine 'SynaptexTray.exe') { continue }
        $result += $p
    }
    return $result
}

function Get-SynaptexLockInfo {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$DataDir)

    $lockFile = Join-Path (Get-SynaptexNormalizedFullPath -Path $DataDir) 'synaptex.lock'
    if (-not (Test-Path -LiteralPath $lockFile)) { return $null }
    try {
        $obj = Get-Content -LiteralPath $lockFile -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        $pidValue = 0
        $urlValue = ''
        if ($null -ne $obj.PSObject.Properties['pid']) { $pidValue = [int]$obj.pid }
        if ($null -ne $obj.PSObject.Properties['url']) { $urlValue = [string]$obj.url }
        if ($pidValue -le 0 -or $urlValue -notmatch '^http://(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}/?$') { throw 'invalid lock' }
        return [pscustomobject]@{ File = $lockFile; Pid = $pidValue; Url = $urlValue; Started = [DateTimeOffset]::Parse($obj.startedAt) }
    } catch {
        throw ('无法确认服务锁归属：' + $lockFile)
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
    $entry = [regex]::Escape($paths.Entry)
    return ($cmd.Replace('/', '\') -match ('^\s*(?:"[^"]+"|\S+)\s+"?' + $entry + '"?\s*$'))
}

function Get-SynaptexServiceProcesses {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$InstallDir,
        [int[]]$TrayPids = @(),
        $LockInfo = $null
    )

    $result = @()
    $nodeProcesses = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop)
    foreach ($p in $nodeProcesses) {
        if (Test-SynaptexNodeCommandForInstall $p $InstallDir) { $result += $p }
        elseif ($TrayPids -contains [int]$p.ParentProcessId) {
            throw '托盘子进程缺少可核验的绝对服务入口，请手动退出旧托盘'
        }
    }
    return $result
}

function Assert-SynaptexProcess {
    param($Original)
    $current = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $Original.ProcessId) -ErrorAction Stop
    if ($null -eq $current -or !$Original.CreationDate -or $current.CreationDate -ne $Original.CreationDate -or
        $current.CommandLine -cne $Original.CommandLine -or $current.Name -ine $Original.Name) {
        throw '目标进程已变化，拒绝停服'
    }
}

function Assert-SynaptexListener {
    param($Original, $Lock, $DataDir)
    Assert-SynaptexProcess $Original
    $again = Get-SynaptexLockInfo $DataDir
    if (!$again -or $again.Pid -ne $Original.ProcessId -or $again.Url -ne $Lock.Url -or
        $again.Started -ne $Lock.Started -or $Lock.Started.UtcDateTime -lt $Original.CreationDate.ToUniversalTime()) {
        throw '服务锁已变化或过期，拒绝停服'
    }
    $uri = [uri]$again.Url
    $addresses = if ($uri.Host -eq 'localhost') { @('::1','127.0.0.1') } else { $uri.DnsSafeHost }
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $uri.Port -ErrorAction Stop |
        Where-Object { $addresses -contains $_.LocalAddress })
    if ($listeners.Count -ne 1 -or $listeners[0].OwningProcess -ne $Original.ProcessId) {
        throw '端口与服务 PID 不一致，拒绝停服'
    }
}

function Request-SynaptexShutdown {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$ServiceUrl)

    $uri = ([string]$ServiceUrl).TrimEnd('/') + '/api/shutdown'
    $response = Invoke-WebRequest -UseBasicParsing -Method Post -MaximumRedirection 0 -Uri $uri `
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
    if ($lockInfo -or $servicePids.Count) {
        if (!$lockInfo -or $servicePids.Count -ne 1 -or $servicePids[0] -ne $lockInfo.Pid) {
            throw '安装入口、进程与服务锁不一致，拒绝停服'
        }
        Assert-SynaptexListener $serviceProcesses[0] $lockInfo $DataDir
    }
    if (-not $result.WasRunning) { return $result }


    foreach ($p in $trayProcesses) {
        $trayPid = [int]$p.ProcessId
        Write-Host ('停止托盘宿主 PID ' + $trayPid + '（' + $p.Name + '）')
        Assert-SynaptexProcess $p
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
        Assert-SynaptexListener $serviceProcesses[0] $lockInfo $DataDir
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
            Assert-SynaptexListener $serviceProcesses[0] $lockInfo $DataDir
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
        if (-not (Test-Path -LiteralPath $full -PathType Container)) { throw '数据路径已被文件占用' }
        $failed = $full + '.failed-' + [guid]::NewGuid().ToString('N')
        Move-Item -LiteralPath $full -Destination $failed -ErrorAction Stop
        Write-Host ('失败现场保留在 ' + $failed)
    }
    Copy-Item -LiteralPath $BackupDataDir -Destination $full -Recurse -Force -ErrorAction Stop
}
