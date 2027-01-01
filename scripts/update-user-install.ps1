[CmdletBinding()]
param(
  # Optional local package archive. When omitted, the current repository is
  # built and packed into .tmp/deploy before the user install is replaced.
  [string]$PackagePath,
  # Defaults to npm's configured global prefix. Pass -Prefix only for an
  # intentional custom installation.
  [string]$Prefix,
  [string]$HealthUrl,
  [int]$HealthTimeoutSeconds = 30,
  [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

function Stop-IfFailed {
  param([string]$Step)
  if ($LASTEXITCODE -ne 0) {
    throw "$Step failed with exit code $LASTEXITCODE"
  }
}

function Invoke-Npm {
  param([string[]]$Arguments)
  & npm.cmd @Arguments
  Stop-IfFailed "npm $($Arguments -join ' ')"
}

# npm 11 blocks dependency lifecycle scripts unless the package names are
# explicitly allowlisted. These are the native/runtime packages declared by the
# current lockfile that need their install hooks for a complete user install.
$allowedInstallScripts = '@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs'

function Get-StandardNpmPrefix {
  $raw = (& npm.cmd config get prefix 2>&1 | Out-String).Trim()
  Stop-IfFailed 'reading the npm global prefix'
  if ([string]::IsNullOrWhiteSpace($raw) -or $raw -match '\r?\n') {
    throw "npm returned an invalid global prefix: $raw"
  }
  return Resolve-CheckedPath $raw
}

function Get-ExistingNodeVersion {
  $raw = (& node.exe --version 2>&1 | Out-String).Trim()
  Stop-IfFailed 'reading the existing Node version'
  if ($raw -notmatch '^v(\d+)\.(\d+)\.(\d+)$') {
    throw "Cannot parse the existing Node version: $raw"
  }
  return [version]::new([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
}

function Assert-NodeVersion {
  $package = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\package.json') -Raw | ConvertFrom-Json
  $expected = '>=24.9.0 <25 || >=26.0.0 <27'
  if ([string]$package.engines.node -ne $expected) {
    throw "This script expects the current project engine constraint, got: $($package.engines.node)"
  }
  $version = Get-ExistingNodeVersion
  $supported = (($version.Major -eq 24 -and $version -ge [version]'24.9.0' -and $version -lt [version]'25.0.0') -or
    ($version.Major -eq 26 -and $version -ge [version]'26.0.0' -and $version -lt [version]'27.0.0'))
  if (-not $supported) {
    throw "Existing Node $version does not satisfy $expected. This script never installs or fetches Node."
  }
  Write-Host "Using existing Node $version. No Node version will be installed or fetched."
}

function Resolve-CheckedPath {
  param([string]$Value, [switch]$MustExist)
  $resolved = [IO.Path]::GetFullPath($Value)
  if ($MustExist -and -not (Test-Path -LiteralPath $resolved -PathType Leaf)) {
    throw "File does not exist: $resolved"
  }
  return $resolved
}

function Assert-PackageArchive {
  param([string]$ArchivePath)
  $metadata = (& tar.exe -xOf $ArchivePath 'package/package.json' 2>&1 | Out-String).Trim()
  Stop-IfFailed 'reading the package manifest from the archive'
  try {
    $package = $metadata | ConvertFrom-Json
  } catch {
    throw "The package archive has an invalid package.json: $ArchivePath"
  }
  if ($package.name -ne '@synaptex/cli' -or $package.bin.synaptex -ne 'npm-shim.js') {
    throw "The package archive is not a current Synaptex CLI package with its bin entry: $ArchivePath"
  }
  $entries = @(& tar.exe -tf $ArchivePath 2>&1 | ForEach-Object { ([string]$_).Trim() })
  Stop-IfFailed 'listing the package archive'
  foreach ($required in @(
      'package/npm-shim.js',
      'package/dist/src/npm-shim.js',
      'package/dist/src/cli.js',
      'package/dist/src/server/main.js',
      'package/web/index.html'
    )) {
    if ($entries -notcontains $required) {
      throw "The package archive is missing ${required}: $ArchivePath"
    }
  }
}

function Resolve-HealthUrl {
  param([string]$ConfiguredUrl)
  if (-not [string]::IsNullOrWhiteSpace($ConfiguredUrl)) { return $ConfiguredUrl }

  $dataHome = $env:SYNAPTEX_HOME
  if ([string]::IsNullOrWhiteSpace($dataHome)) {
    $dataHome = Join-Path $env:APPDATA 'Synaptex'
  }
  $configPath = Join-Path ([IO.Path]::GetFullPath($dataHome)) 'config.json'
  $healthHost = '127.0.0.1'
  $port = 4318
  if (Test-Path -LiteralPath $configPath -PathType Leaf) {
    try {
      $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
      if ($config.server.host) { $healthHost = [string]$config.server.host }
      if ($config.server.port) { $port = [int]$config.server.port }
    } catch {
      Write-Warning "Could not read server settings from $configPath. Using $healthHost`:$port."
    }
  }
  if ($healthHost -notin @('127.0.0.1', 'localhost', '::1', '[::1]')) {
    throw "Configured server.host must be a loopback address, got: $healthHost"
  }
  if ($healthHost.Contains(':') -and -not $healthHost.StartsWith('[')) {
    $urlHost = "[$healthHost]"
  } else {
    $urlHost = $healthHost
  }
  return "http://$urlHost`:$port/health"
}

function Get-SynaptexServeProcesses {
  param([string]$InstallPrefix)
  $cliPath = [IO.Path]::GetFullPath((Join-Path $InstallPrefix 'node_modules\@synaptex\cli\dist\src\cli.js'))
  $mainPath = [IO.Path]::GetFullPath((Join-Path $InstallPrefix 'node_modules\@synaptex\cli\dist\src\server\main.js'))
  $shimPath = [IO.Path]::GetFullPath((Join-Path $InstallPrefix 'synaptex.cmd'))
  $cliPattern = [regex]::Escape($cliPath)
  $mainPattern = [regex]::Escape($mainPath)
  $shimPattern = [regex]::Escape($shimPath)
  # Match any Synaptex npm installation as well as the target prefix. This lets
  # a standard npm install migrate a service previously installed with the old
  # LOCALAPPDATA\Synaptex\npm prefix without leaving the old listener alive.
  $anyCliPattern = '\\node_modules\\@synaptex\\cli\\dist\\src\\cli\.js'
  $anyMainPattern = '\\node_modules\\@synaptex\\cli\\dist\\src\\server\\main\.js'
  return @(Get-CimInstance Win32_Process |
    Where-Object {
      if (-not $_.CommandLine) { return $false }
      $line = $_.CommandLine -replace '\\+', '\'
      (($line -match "$cliPattern.*\bserve\b") -or
       ($line -match "$mainPattern") -or
       ($line -match "$shimPattern.*\bserve\b") -or
       ($line -match "$anyCliPattern.*\bserve\b") -or
       ($line -match $anyMainPattern))
    })
}

function Stop-CurrentSynaptex {
  param([string]$InstallPrefix, [string]$ServiceHealthUrl)
  $processes = @(Get-SynaptexServeProcesses $InstallPrefix)
  if ($processes.Count -eq 0) { return }

  # 优先走服务已有的优雅关闭接口，超时后再强制结束，避免升级时直接中断 SQLite 写入。
  $shutdownUrl = $ServiceHealthUrl.Replace('/health/', '/api/shutdown').Replace('/health', '/api/shutdown')
  try {
    Invoke-RestMethod -Uri $shutdownUrl -Method Post -ContentType 'application/json' -Headers @{ 'X-Synaptex-Request' = '1' } -Body '{}' -TimeoutSec 3 | Out-Null
  } catch {
    # 旧版本可能没有关闭接口，继续等待并在超时后强制结束匹配进程。
    $null = $null
  }
  foreach ($process in $processes) {
    Write-Host "Stopping Synaptex process PID $($process.ProcessId) gracefully"
  }
  $deadline = (Get-Date).AddSeconds(10)
  do {
    $remaining = @(Get-SynaptexServeProcesses $InstallPrefix)
    if ($remaining.Count -eq 0) { return }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  foreach ($process in @(Get-SynaptexServeProcesses $InstallPrefix)) {
    Write-Host "Force stopping Synaptex process PID $($process.ProcessId)"
    Stop-Process -Id $process.ProcessId -Force
  }
  $deadline = (Get-Date).AddSeconds(5)
  do {
    $remaining = @(Get-SynaptexServeProcesses $InstallPrefix)
    if ($remaining.Count -eq 0) { return }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  throw 'The old Synaptex service process did not exit after graceful and forced shutdown'
}

function Wait-Health {
  param([string]$Url, [int]$TimeoutSeconds)
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    try {
      $body = Invoke-RestMethod -Uri $Url -Method Get -TimeoutSec 3
      if ($body.status -eq 'ok') {
        Write-Host "Health check passed: $Url"
        return
      }
    } catch {
      # The new process may still be binding its port.
    }
    Start-Sleep -Seconds 1
  } while ((Get-Date) -lt $deadline)
  throw "Health check timed out: $Url"
}

Assert-NodeVersion
$repo = Resolve-CheckedPath (Join-Path $PSScriptRoot '..')
$customPrefix = -not [string]::IsNullOrWhiteSpace($Prefix)
$prefixPath = if ($customPrefix) {
  Resolve-CheckedPath $Prefix
} else {
  Get-StandardNpmPrefix
}
$resolvedHealthUrl = Resolve-HealthUrl $HealthUrl
$deployRoot = Resolve-CheckedPath (Join-Path $repo '.tmp\deploy')
$archive = $null

if ($PackagePath) {
  $archive = Resolve-CheckedPath $PackagePath -MustExist
} else {
  if ($WhatIf) {
    Write-Host 'WhatIf: build and pack the repository, then update the user prefix.'
  } else {
    Push-Location $repo
    try {
      Invoke-Npm @('run', 'build')
      New-Item -ItemType Directory -Force -Path $deployRoot | Out-Null
      $packJson = (& npm.cmd pack --json --pack-destination $deployRoot | ConvertFrom-Json)
      Stop-IfFailed 'npm pack'
      $archive = Resolve-CheckedPath (Join-Path $deployRoot $packJson[0].filename) -MustExist
    } finally {
      Pop-Location
    }
  }
}

if ($archive) { Assert-PackageArchive $archive }

if ($WhatIf) {
  $mode = if ($customPrefix) { 'custom npm prefix' } else { 'npm global prefix' }
  Write-Host "WhatIf: use $mode $prefixPath, stop Synaptex serve, install $archive, enable the logon task, and check $resolvedHealthUrl."
  exit 0
}

Stop-CurrentSynaptex $prefixPath $resolvedHealthUrl
New-Item -ItemType Directory -Force -Path $prefixPath | Out-Null
$installArgs = @('install', '--global', "--allow-scripts=$allowedInstallScripts", $archive)
if ($customPrefix) {
  $installArgs = @('install', '--global', '--prefix', $prefixPath, "--allow-scripts=$allowedInstallScripts", $archive)
}
Invoke-Npm $installArgs

$cli = Resolve-CheckedPath (Join-Path $prefixPath 'synaptex.cmd') -MustExist
${previousNpmPrefix} = $env:SYNAPTEX_NPM_PREFIX
try {
  # Keep an explicitly requested custom prefix in sync with the generated task.
  # The standard install uses npm's default prefix and lets autostart derive it.
  if ($customPrefix) {
    $env:SYNAPTEX_NPM_PREFIX = $prefixPath
  } else {
    Remove-Item Env:SYNAPTEX_NPM_PREFIX -ErrorAction SilentlyContinue
  }
  & $cli autostart enable
  Stop-IfFailed 'enabling the Synaptex logon task'
} finally {
  if ($null -eq ${previousNpmPrefix}) {
    Remove-Item Env:SYNAPTEX_NPM_PREFIX -ErrorAction SilentlyContinue
  } else {
    $env:SYNAPTEX_NPM_PREFIX = ${previousNpmPrefix}
  }
}
Start-ScheduledTask -TaskName 'Synaptex'
Wait-Health $resolvedHealthUrl $HealthTimeoutSeconds

Write-Host 'Synaptex user-directory update completed.'
