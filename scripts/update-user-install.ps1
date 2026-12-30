[CmdletBinding()]
param(
  # Optional local package archive. When omitted, the current repository is
  # built and packed into .tmp/deploy before the user install is replaced.
  [string]$PackagePath,
  [string]$Prefix = (Join-Path $env:LOCALAPPDATA 'Synaptex\npm'),
  [string]$HealthUrl = 'http://127.0.0.1:4318/health',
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
}

function Get-SynaptexServeProcesses {
  param([string]$InstallPrefix)
  $cliPath = [IO.Path]::GetFullPath((Join-Path $InstallPrefix 'node_modules\@synaptex\cli\dist\src\cli.js'))
  $shimPath = [IO.Path]::GetFullPath((Join-Path $InstallPrefix 'synaptex.cmd'))
  $cliPattern = [regex]::Escape($cliPath)
  $shimPattern = [regex]::Escape($shimPath)
  return @(Get-CimInstance Win32_Process |
    Where-Object {
      if (-not $_.CommandLine) { return $false }
      $line = $_.CommandLine -replace '\\+', '\'
      (($line -match "$cliPattern.*\bserve\b") -or ($line -match "$shimPattern.*\bserve\b"))
    })
}

function Stop-CurrentSynaptex {
  param([string]$InstallPrefix)
  $processes = @(Get-SynaptexServeProcesses $InstallPrefix)
  foreach ($process in $processes) {
    Write-Host "Stopping Synaptex process PID $($process.ProcessId)"
    Stop-Process -Id $process.ProcessId -Force
  }
  $deadline = (Get-Date).AddSeconds(10)
  do {
    $remaining = @(Get-SynaptexServeProcesses $InstallPrefix)
    if ($remaining.Count -eq 0) { return }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  throw 'The old Synaptex service process did not exit within 10 seconds'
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
$prefixPath = Resolve-CheckedPath $Prefix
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
  Write-Host "WhatIf: stop Synaptex serve under $prefixPath, install $archive, enable the logon task, and check $HealthUrl."
  exit 0
}

Stop-CurrentSynaptex $prefixPath
New-Item -ItemType Directory -Force -Path $prefixPath | Out-Null
Invoke-Npm @('install', '--global', '--prefix', $prefixPath, '--force', $archive)

$cli = Resolve-CheckedPath (Join-Path $prefixPath 'synaptex.cmd') -MustExist
& $cli autostart enable
Stop-IfFailed 'enabling the Synaptex logon task'
Start-ScheduledTask -TaskName 'Synaptex'
Wait-Health $HealthUrl $HealthTimeoutSeconds

Write-Host 'Synaptex user-directory update completed.'
