#Requires -Version 5.1
<#
.SYNOPSIS
  把 Synaptex 发布包（npm pack 生成的 .tgz）安装到当前用户目录。

.DESCRIPTION
  流程：校验 Node/npm 与发布包 → 在安装目录同级 staging 里 npm install（含运行依赖）→
  staging 内用隔离数据目录真实启动服务（/health 200 → /api/shutdown 202 → 退出码 0）→
  移动到安装目录并写安装标记。

  不写注册表、不请求提权、只读核对已有数据目录的归属。
  退出码：0 成功；1 失败（已清理本次 staging，不留下半安装目录）。

.PARAMETER Package
  npm pack 生成的 .tgz 路径（例如 .\synaptex-cli-0.2.0.tgz）。必填。

.PARAMETER InstallDir
  安装目录（绝对路径）；缺省 %LOCALAPPDATA%\Programs\Synaptex。不能是磁盘根目录。

#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Package,
    [string]$InstallDir
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$deployRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $deployRoot 'deploy-common.ps1')

function Invoke-SynaptexInstallMain {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Package,
        [string]$InstallDir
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

            Move-SynaptexStage -StageDir $stageDir -InstallDir $targetDir
            $moved = $true

            Write-Host ''
            Write-Host ('Synaptex 已安装：' + $stage.Version)
            Write-Host ('  安装目录：' + $targetDir)
            Write-Host ('  数据目录：' + $dataDir + '（保留现有配置；首次启动自动使用默认值）')
            Write-Host '  首次配置：运行服务后打开管理页 http://127.0.0.1:4318/settings'
            Write-Host '            在「状态与设置」中配置 LLM 与 OpenViking 源并保存；密钥不回显，API key 只经 DPAPI 保存。'
            Write-Host ('  更新：deploy\update.ps1 -Package <新版 .tgz> -InstallDir "' + $targetDir + '"')
            Write-Host ('  卸载：deploy\uninstall.ps1 -InstallDir "' + $targetDir + '"')
            return 0
        } catch {
            $failure = $_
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
    exit (Invoke-SynaptexInstallMain -Package $Package -InstallDir $InstallDir)
}
