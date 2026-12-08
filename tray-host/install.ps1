#Requires -Version 5.1
<#
.SYNOPSIS
  Synaptex 托盘开机自启安装器（M2 T8）。

.DESCRIPTION
  只在**当前用户**的启动文件夹里创建/移除一个快捷方式（目标 `wscript.exe` → `tray-host\synaptex-tray.vbs`）：

    install.ps1 -Status   （默认）打印存在性、目标与参数是否指向本仓库
    install.ps1 -Enable   创建（已存在则覆盖并提示），打印快捷方式绝对路径
    install.ps1 -Disable  删除**本仓库创建的那个**快捷方式：先打印绝对路径 → 断言父目录是目标
                          Startup → 读回 .lnk 目标确认指向本仓库 vbs；任一不符**拒绝删除**、
                          退出码 1（D-T8-3）

  安全边界：不写系统注册表（HKCU/HKLM 都不写）、不请求提权、不删除其它快捷方式、不接管服务。

  `-StartupDir <path>` 仅用于测试/排障注入：把「当前用户 Startup」替换为指定目录。
  缺省（不传）时始终用 `[Environment]::GetFolderPath('Startup')`，绝不手拼 `%APPDATA%`。
#>
[CmdletBinding()]
param(
    [switch]$Enable,
    [switch]$Disable,
    [switch]$Status,
    [string]$StartupDir
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
$script:ShortcutName = 'Synaptex 托盘.lnk'
$script:VbsRel = 'synaptex-tray.vbs'
$script:ScriptDir = $PSScriptRoot
$script:RepoRoot = Split-Path -Parent $script:ScriptDir
$script:VbsPath = Join-Path $script:ScriptDir $script:VbsRel
$script:WscriptPath = Join-Path $env:SystemRoot 'System32\wscript.exe'

# ---------------------------------------------------------------------------
# 解析
# ---------------------------------------------------------------------------

<#
  目标 Startup 目录：`-StartupDir`（测试/排障注入，归一为绝对路径）→ 当前用户 Startup。
  绝不手拼 `%APPDATA%\...\Startup`；`GetFolderPath` 返回空则抛错。
#>
function Resolve-StartupDir {
    [CmdletBinding()]
    param([string]$StartupDir)

    if (-not [string]::IsNullOrWhiteSpace($StartupDir)) {
        return [System.IO.Path]::GetFullPath($StartupDir.Trim())
    }
    $current = [Environment]::GetFolderPath('Startup')
    if ([string]::IsNullOrWhiteSpace($current)) {
        throw '无法解析当前用户启动文件夹（[Environment]::GetFolderPath(''Startup'') 返回空）'
    }
    return [System.IO.Path]::GetFullPath($current)
}

# 快捷方式绝对路径（固定文件名，不接受外部路径拼接）。
function Get-ShortcutPath {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$StartupDir)

    return (Join-Path $StartupDir $script:ShortcutName)
}

<#
  通过 WScript.Shell COM 读回 `.lnk` 的 TargetPath/Arguments/WorkingDirectory。
  只读；文件不存在时得到空对象（由调用方判存在性）。
#>
function Get-ShortcutDetails {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$Path)

    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($Path)
        return [pscustomobject]@{
            TargetPath = [string]$shortcut.TargetPath
            Arguments = [string]$shortcut.Arguments
            WorkingDirectory = [string]$shortcut.WorkingDirectory
        }
    } finally {
        try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } catch { }
    }
}

<#
  判断该 `.lnk` 是否**由本仓库创建**：TargetPath 的文件名必须是 `wscript.exe`，
  且 Arguments（去引号/空白后）必须是本仓库 `tray-host\synaptex-tray.vbs` 的绝对路径。
#>
function Test-ShortcutOwned {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$VbsPath
    )

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    try {
        $details = Get-ShortcutDetails -Path $Path
    } catch {
        return $false
    }
    if (-not ([System.IO.Path]::GetFileName($details.TargetPath) -ieq 'wscript.exe')) { return $false }

    $arguments = ([string]$details.Arguments).Trim()
    if ($arguments.StartsWith('"') -and $arguments.EndsWith('"') -and $arguments.Length -ge 2) {
        $arguments = $arguments.Substring(1, $arguments.Length - 2).Trim()
    }
    if ([string]::IsNullOrWhiteSpace($arguments)) { return $false }
    try {
        $actual = [System.IO.Path]::GetFullPath($arguments)
        $expected = [System.IO.Path]::GetFullPath($VbsPath)
    } catch {
        return $false
    }
    return ($actual -ieq $expected)
}

# ---------------------------------------------------------------------------
# 安装 / 删除 / 状态
# ---------------------------------------------------------------------------

<#
  创建或覆盖自启快捷方式（仅目标 Startup 目录内、固定文件名）。
  返回 `{ Path, Existed }`；VBS 缺失或 COM 失败抛错（由 Invoke-InstallMain 转成退出码 1）。
#>
function Install-Shortcut {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$StartupDir)

    if (-not (Test-Path -LiteralPath $script:VbsPath -PathType Leaf)) {
        throw ('找不到托盘启动脚本：' + $script:VbsPath + '（tray-host 目录不完整）')
    }
    if (-not (Test-Path -LiteralPath $script:WscriptPath -PathType Leaf)) {
        throw ('找不到 wscript.exe：' + $script:WscriptPath)
    }

    [void][System.IO.Directory]::CreateDirectory($StartupDir)
    $shortcutPath = Get-ShortcutPath -StartupDir $StartupDir
    $existed = Test-Path -LiteralPath $shortcutPath -PathType Leaf

    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($shortcutPath)
        $shortcut.TargetPath = $script:WscriptPath
        $shortcut.Arguments = '"' + [System.IO.Path]::GetFullPath($script:VbsPath) + '"'
        $shortcut.WorkingDirectory = [System.IO.Path]::GetFullPath($script:RepoRoot)
        $shortcut.Description = 'Synaptex 托盘宿主'
        $shortcut.IconLocation = $script:WscriptPath + ',0'
        [void]$shortcut.Save()
    } finally {
        try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } catch { }
    }

    return [pscustomobject]@{
        Path = [System.IO.Path]::GetFullPath($shortcutPath)
        Existed = $existed
    }
}

<#
  删除**本仓库创建的**自启快捷方式（D-T8-3 三条件）：
  1) 打印绝对路径（无论后续是否删除）；
  2) 断言父目录 == 目标 Startup（归一后比较，防路径逃逸）；
  3) 读回 `.lnk` 目标/参数，确认是 wscript + 本仓库 vbs；不符 → 抛错（由调用方 exit 1）。
  不存在 → 返回 `{ Removed = $false, Reason = 'not-installed' }`（幂等，不算失败）。
#>
function Remove-OwnedShortcut {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$StartupDir)

    $shortcutPath = [System.IO.Path]::GetFullPath((Get-ShortcutPath -StartupDir $StartupDir))
    Write-Host ('快捷方式绝对路径：' + $shortcutPath)

    if (-not (Test-Path -LiteralPath $shortcutPath -PathType Leaf)) {
        return [pscustomobject]@{ Removed = $false; Path = $shortcutPath; Reason = 'not-installed' }
    }

    $parent = [System.IO.Path]::GetFullPath((Split-Path -Parent $shortcutPath))
    $startupFull = [System.IO.Path]::GetFullPath($StartupDir)
    if (-not ($parent -ieq $startupFull)) {
        throw ('拒绝删除：父目录不是目标 Startup（parent=' + $parent + '，startup=' + $startupFull + '）')
    }

    if (-not (Test-ShortcutOwned -Path $shortcutPath -VbsPath $script:VbsPath)) {
        throw ('拒绝删除：快捷方式目标/参数不指向本仓库 synaptex-tray.vbs（' + $shortcutPath + '）')
    }

    Remove-Item -LiteralPath $shortcutPath -Force
    return [pscustomobject]@{ Removed = $true; Path = $shortcutPath; Reason = 'removed' }
}

# 打印当前状态（存在性 + 是否指向本仓库 + 目标/参数），并给三条用法提示。
function Show-InstallStatus {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$StartupDir)

    $shortcutPath = [System.IO.Path]::GetFullPath((Get-ShortcutPath -StartupDir $StartupDir))
    $exists = Test-Path -LiteralPath $shortcutPath -PathType Leaf
    $state = if ($exists) { '已安装' } else { '未安装' }

    Write-Host 'Synaptex 托盘自启（当前用户启动文件夹；不写注册表）'
    Write-Host ('Startup 目录：' + [System.IO.Path]::GetFullPath($StartupDir))
    Write-Host ('快捷方式：' + $shortcutPath + '（' + $state + '）')
    if ($exists) {
        $details = Get-ShortcutDetails -Path $shortcutPath
        $owned = Test-ShortcutOwned -Path $shortcutPath -VbsPath $script:VbsPath
        $ownedText = if ($owned) { '是（wscript.exe → 本仓库 vbs）' } else { '否（不是本仓库创建的快捷方式，-Disable 会拒绝删除）' }
        Write-Host ('目标：' + $details.TargetPath)
        Write-Host ('参数：' + $details.Arguments)
        Write-Host ('工作目录：' + $details.WorkingDirectory)
        Write-Host ('指向本仓库：' + $ownedText)
    }
    Write-Host ''
    Write-Host '用法（在仓库根执行）：'
    Write-Host '  powershell.exe -NoProfile -ExecutionPolicy Bypass -File tray-host\install.ps1 -Status    # 默认'
    Write-Host '  powershell.exe -NoProfile -ExecutionPolicy Bypass -File tray-host\install.ps1 -Enable   # 开机自启'
    Write-Host '  powershell.exe -NoProfile -ExecutionPolicy Bypass -File tray-host\install.ps1 -Disable  # 关闭自启'
}

# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------

<#
  主流程：`-Enable` / `-Disable` / 缺省 `-Status`；`-Enable` 与 `-Disable` 互斥。
  退出码：0 成功/未安装，1 失败或被拒绝，2 参数冲突。
#>
function Invoke-InstallMain {
    [CmdletBinding()]
    param(
        [switch]$Enable,
        [switch]$Disable,
        [switch]$Status,
        [string]$StartupDir
    )

    if ($Enable -and $Disable) {
        Write-Host '错误：-Enable 与 -Disable 不能同时使用。' -ForegroundColor Red
        return 2
    }
    if (-not $Enable -and -not $Disable) { $Status = $true }

    try {
        $startup = Resolve-StartupDir -StartupDir $StartupDir
    } catch {
        Write-Host ('错误：' + $_.Exception.Message) -ForegroundColor Red
        return 1
    }

    if ($Enable) {
        try {
            $result = Install-Shortcut -StartupDir $startup
            Write-Host ('已创建/覆盖自启快捷方式：' + $result.Path)
            Write-Host ('目标：' + $script:WscriptPath + ' "' + [System.IO.Path]::GetFullPath($script:VbsPath) + '"')
            Write-Host ('工作目录：' + [System.IO.Path]::GetFullPath($script:RepoRoot))
            if ($result.Existed) { Write-Host '（原快捷方式已存在，已覆盖）' }
            return 0
        } catch {
            Write-Host ('错误：安装失败：' + $_.Exception.Message) -ForegroundColor Red
            return 1
        }
    }

    if ($Disable) {
        try {
            $result = Remove-OwnedShortcut -StartupDir $startup
            if ($result.Removed) {
                Write-Host ('已删除自启快捷方式：' + $result.Path)
            } else {
                Write-Host ('未安装：' + $result.Path + '（无需删除）')
            }
            return 0
        } catch {
            Write-Host ('错误：' + $_.Exception.Message) -ForegroundColor Red
            return 1
        }
    }

    try {
        Show-InstallStatus -StartupDir $startup
        return 0
    } catch {
        Write-Host ('错误：' + $_.Exception.Message) -ForegroundColor Red
        return 1
    }
}

# 只有真正执行脚本时才进 main；dot-source 只加载纯函数（测试/排障用，不写任何文件）。
if ($MyInvocation.InvocationName -ne '.') {
    exit (Invoke-InstallMain -Enable:$Enable -Disable:$Disable -Status:$Status -StartupDir $StartupDir)
}
