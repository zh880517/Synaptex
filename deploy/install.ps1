#Requires -Version 5.1
<#
.SYNOPSIS
  把 Synaptex 发布包（npm pack 生成的 .tgz）安装到当前用户目录。

.DESCRIPTION
  流程：校验 Node/npm 与发布包 → 在安装目录同级 staging 里 npm install（含运行依赖）→
  staging 内用隔离数据目录真实启动服务（/health 200 → /api/shutdown 202 → 退出码 0）→
  移动到安装目录并写安装标记 → 创建开始菜单快捷方式（可选桌面/开机自启）。

  不写注册表、不请求提权、只读核对已有数据目录的归属。
  退出码：0 成功；1 失败（已清理本次 staging，不留下半安装目录）。

.PARAMETER Package
  npm pack 生成的 .tgz 路径（例如 .\synaptex-cli-0.2.0.tgz）。必填。

.PARAMETER InstallDir
  安装目录（绝对路径）；缺省 %LOCALAPPDATA%\Programs\Synaptex。不能是磁盘根目录。

.PARAMETER Autostart
  额外在当前用户启动文件夹创建「Synaptex 托盘.lnk」；缺省不创建（与产品默认关闭自启一致）。

.PARAMETER DesktopShortcut
  额外在桌面创建「Synaptex.lnk」。

.PARAMETER StartMenuDir / StartupDir / DesktopDir
  仅供测试/排障注入；缺省用 [Environment]::GetFolderPath(...) 的系统目录。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Package,
    [string]$InstallDir,
    [switch]$Autostart,
    [switch]$DesktopShortcut,
    [string]$StartMenuDir,
    [string]$StartupDir,
    [string]$DesktopDir
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$deployRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $deployRoot 'deploy-common.ps1')

function Invoke-SynaptexInstallMain {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Package,
        [string]$InstallDir,
        [switch]$Autostart,
        [switch]$DesktopShortcut,
        [string]$StartMenuDir,
        [string]$StartupDir,
        [string]$DesktopDir
    )

    try {
        $packageFull = Assert-SynaptexAbsolutePath -Path $Package -Label '发布包'
        if (-not (Test-Path -LiteralPath $packageFull -PathType Leaf)) {
            throw ('找不到发布包文件：' + $packageFull)
        }
        $targetDir = Resolve-SynaptexInstallDir -InstallDir $InstallDir
        $dataDir = Resolve-SynaptexDataDir -DataDir $null
        Assert-SynaptexLayout $targetDir $dataDir -RequireDataOwner
        $node = Find-SynaptexNodeRuntime
        $npm = Find-SynaptexNpmCommand
        $startMenu = Resolve-SynaptexShortcutDir -Path $StartMenuDir -Kind StartMenu
        $startup = $null
        $desktop = $null
        if ($Autostart) { $startup = Resolve-SynaptexShortcutDir -Path $StartupDir -Kind Startup }
        if ($DesktopShortcut) { $desktop = Resolve-SynaptexShortcutDir -Path $DesktopDir -Kind Desktop }

        if (Test-Path -LiteralPath $targetDir) {
            if (Test-Path -LiteralPath (Join-Path $targetDir $script:SynaptexMarkerName) -PathType Leaf) {
                throw ('目标目录已是 Synaptex 安装：' + $targetDir + '。请使用 deploy\update.ps1 更新，或先用 uninstall.ps1 卸载。')
            }
            throw ('安装目录已存在且不是 Synaptex 安装目录，拒绝覆盖：' + $targetDir)
        }
        $parent = [System.IO.Path]::GetDirectoryName($targetDir)
        $leaf = [System.IO.Path]::GetFileName($targetDir)
        if ([string]::IsNullOrWhiteSpace($parent) -or [string]::IsNullOrWhiteSpace($leaf)) {
            throw ('无法解析安装目录的父目录/名称：' + $targetDir)
        }
        [void][System.IO.Directory]::CreateDirectory($parent)

        $stageDir = Join-Path $parent ('.synaptex-staging-' + $leaf + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
        [void](New-Item -ItemType Directory -Path $stageDir -ErrorAction Stop)
        $moved = $false
        $createdShortcuts = @()
        $vbsPath = $null
        try {
            $stage = Initialize-SynaptexStage -PackagePath $packageFull -StageDir $stageDir -NpmCmd $npm -InstalledBy 'deploy/install.ps1'
            Write-Host ('依赖已装好：@synaptex/cli ' + $stage.Version + '（staging）')

            $verifyHome = Join-Path $stageDir '.verify-home'
            [void][System.IO.Directory]::CreateDirectory($verifyHome)
            try {
                $health = Test-SynaptexRuntimeHealth -PackageRoot $stage.PackageRoot -NodeExe $node.Path -DataDir $verifyHome
                Write-Host ('健康检查通过：/health 200 / /api/shutdown 202 / 退出码 ' + $health.ExitCode + '（隔离数据目录）')
            } finally {
                if (Test-Path -LiteralPath $verifyHome) {
                    Remove-Item -LiteralPath $verifyHome -Recurse -Force -ErrorAction SilentlyContinue
                }
            }

            Move-Item -LiteralPath $stageDir -Destination $targetDir -ErrorAction Stop
            $moved = $true

            $packageRoot = Join-Path $targetDir 'node_modules\@synaptex\cli'
            $vbsPath = Join-Path $packageRoot 'tray-host\synaptex-tray.vbs'
            $shortcutSpecs = @()
            $shortcutSpecs += @{
                Path = Get-SynaptexShortcutPath -Kind StartMenu -Dir $startMenu
                Description = 'Synaptex 控制台'
            }
            if ($DesktopShortcut) {
                $shortcutSpecs += @{
                    Path = Get-SynaptexShortcutPath -Kind Desktop -Dir $desktop
                    Description = 'Synaptex 控制台'
                }
            }
            if ($Autostart) {
                $shortcutSpecs += @{
                    Path = Get-SynaptexShortcutPath -Kind Startup -Dir $startup
                    Description = 'Synaptex 托盘宿主（开机自启）'
                }
            }
            foreach ($spec in $shortcutSpecs) {
                if (Test-SynaptexShortcutOwned $spec.Path $vbsPath) { continue }
                New-SynaptexShortcut -ShortcutPath $spec.Path -VbsPath $vbsPath `
                    -WorkingDirectory $packageRoot -Description $spec.Description
                $createdShortcuts += [pscustomobject]@{ Path = $spec.Path }
                Write-Host ('快捷方式：' + $spec.Path)
            }

            Write-Host ''
            Write-Host ('Synaptex 已安装：' + $stage.Version)
            Write-Host ('  安装目录：' + $targetDir)
            Write-Host ('  数据目录：' + $dataDir + '（保留现有配置；首次启动自动使用默认值）')
            Write-Host ('  开机自启：' + $(if ($Autostart) { '已创建启动文件夹快捷方式' } else { '未启用（需要时运行已安装包的 tray-host\install.ps1 -Enable，或重新安装时加 -Autostart）' }))
            Write-Host '  首次配置：从开始菜单启动 Synaptex（托盘图标）→ 管理页 http://127.0.0.1:4318/settings'
            Write-Host '            在「状态与设置」中配置 LLM 与 OpenViking 源并保存；密钥不回显，API key 只经 DPAPI 保存。'
            Write-Host ('  更新：deploy\update.ps1 -Package <新版 .tgz> -InstallDir "' + $targetDir + '"')
            Write-Host ('  卸载：deploy\uninstall.ps1 -InstallDir "' + $targetDir + '"')
            return 0
        } catch {
            $failure = $_
            if ($createdShortcuts.Count -gt 0 -and -not [string]::IsNullOrWhiteSpace($vbsPath)) {
                foreach ($created in $createdShortcuts) {
                    try { [void](Remove-SynaptexShortcut -ShortcutPath $created.Path -VbsPath $vbsPath) } catch { }
                }
            }
            if (-not $moved -and (Test-Path -LiteralPath $stageDir)) {
                try { Remove-SynaptexStagingDir -Path $stageDir -ExpectedParent $parent } catch {
                    Write-Host ('清理 staging 失败（请手工检查 ' + $stageDir + '）：' + $_.Exception.Message) -ForegroundColor Yellow
                }
            }
            if ($moved -and (Test-Path -LiteralPath $targetDir)) {
                try { Remove-SynaptexOwnedInstallDir -InstallDir $targetDir } catch {
                    Write-Host ('清理未完成安装失败（请手工检查 ' + $targetDir + '）：' + $_.Exception.Message) -ForegroundColor Yellow
                }
            }
            throw $failure
        }
    } catch {
        Write-Host ('错误：' + $_.Exception.Message) -ForegroundColor Red
        return 1
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    exit (Invoke-SynaptexInstallMain -Package $Package -InstallDir $InstallDir -Autostart:$Autostart `
        -DesktopShortcut:$DesktopShortcut -StartMenuDir $StartMenuDir -StartupDir $StartupDir -DesktopDir $DesktopDir)
}
