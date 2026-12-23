#Requires -RunAsAdministrator
# Upgrade an existing Synaptex Windows service. Keep its identity, data ACLs and previous binaries.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Exe, [Parameter(Mandatory)][string]$Sha256)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$install = 'C:\Program Files\Synaptex'
$target = Join-Path $install 'Synaptex.exe'
$sc = Join-Path $env:SystemRoot 'System32\sc.exe'
$service = Get-CimInstance Win32_Service -Filter "Name='Synaptex'"
$previous = $service.PathName.Trim('"')
if ($previous -notin @($target, (Join-Path $install 'SynaptexService.exe')) -or $service.StartName -ne 'NT SERVICE\Synaptex') {
    throw 'Unexpected service path or identity'
}
if ((Resolve-Path -LiteralPath $install).Path -ne $install -or (Get-Item -LiteralPath $install).LinkType) {throw 'Invalid install directory'}
$source = (Resolve-Path -LiteralPath $Exe).Path
if ($source.StartsWith($install + '\', [StringComparison]::OrdinalIgnoreCase) -or (Get-FileHash -LiteralPath $source).Hash -ne $Sha256) {throw 'Check input package'}
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = $install + '.backup-' + $stamp
$failed = $install + '.failed-' + $stamp
if ((Test-Path -LiteralPath $backup) -or (Test-Path -LiteralPath $failed)) {throw 'Backup already exists'}
function Set-SynaptexBinary([string]$Path) {
    & $sc config Synaptex binPath= ('"' + $Path + '"')
    if ($LASTEXITCODE) {throw 'Could not configure service'}
    $saved = (Get-CimInstance Win32_Service -Filter "Name='Synaptex'").PathName
    if ($saved -ne ('"' + $Path + '"')) {throw 'Service image verification failed'}
}
function Start-SynaptexChecked {
    & $sc start Synaptex
    if ($LASTEXITCODE) {throw 'Cannot start Synaptex'}
    (Get-Service -Name Synaptex).WaitForStatus('Running', [TimeSpan]::FromMinutes(3))
    $endpoint = Get-Content -LiteralPath 'C:\ProgramData\Synaptex\synaptex.lock' -Raw | ConvertFrom-Json
    $url = [Uri]$endpoint.url
    if (!$url.IsLoopback -or $url.Scheme -ne 'http') {throw 'Invalid local endpoint'}
    $health = Invoke-RestMethod -Uri ($url.GetLeftPart('Authority') + '/health') -TimeoutSec 10 -MaximumRedirection 0
    if ($health.status -ne 'ok') {throw 'Health check failed'}
}
$moved = $false
try {
    Stop-Service -Name Synaptex
    (Get-Service -Name Synaptex).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(60))
    Write-Host "Preserving $install as $backup"
    Rename-Item -LiteralPath $install -NewName (Split-Path -Leaf $backup)
    $moved = $true
    [void][IO.Directory]::CreateDirectory($install)
    Copy-Item -LiteralPath $source -Destination $target
    if ((Get-FileHash -LiteralPath $target).Hash -ne $Sha256) {throw 'Installed hash mismatch'}
    Set-SynaptexBinary $target
    Start-SynaptexChecked
    Write-Host "Ready $target"
} catch {
    if ($moved) {
        Stop-Service -Name Synaptex
        if (Test-Path -LiteralPath $install) {
            if ((Resolve-Path -LiteralPath $install).Path -ne $install -or (Get-Item -LiteralPath $install).LinkType) {throw 'Unexpected target'}
            Rename-Item -LiteralPath $install -NewName (Split-Path -Leaf $failed)
        }
        if ((Resolve-Path -LiteralPath $backup).Path -ne $backup -or (Get-Item -LiteralPath $backup).LinkType) {throw 'Unexpected backup'}
        Rename-Item -LiteralPath $backup -NewName 'Synaptex'
        Set-SynaptexBinary $previous
    }
    if ((Get-Service -Name Synaptex).Status -eq 'Stopped') {Start-SynaptexChecked}
    throw
}
