# Upgrade an existing Synaptex Windows service in place. Keep its identity and data ACLs.
[CmdletBinding()]
param(
    [string]$Exe,
    [string]$Sha256
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ([string]::IsNullOrWhiteSpace($Exe)) { $Exe = Join-Path $PSScriptRoot '..\..\.tmp\windows\Synaptex.exe' }
$Exe = [IO.Path]::GetFullPath($Exe)

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    $forward = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'), '-Exe', ('"' + $Exe + '"'))
    if (-not [string]::IsNullOrWhiteSpace($Sha256)) { $forward += @('-Sha256', ('"' + $Sha256 + '"')) }
    $elevated = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList $forward
    exit $elevated.ExitCode
}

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
$sourceHash = (Get-FileHash -LiteralPath $source).Hash
if ([string]::IsNullOrWhiteSpace($Sha256)) { $Sha256 = $sourceHash }
if ($source.StartsWith($install + '\', [StringComparison]::OrdinalIgnoreCase) -or $sourceHash -ine $Sha256) {throw 'Check input package'}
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
try {
    Stop-Service -Name Synaptex
    (Get-Service -Name Synaptex).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(60))
    Copy-Item -LiteralPath $source -Destination $target
    if ((Get-FileHash -LiteralPath $target).Hash -ne $Sha256) {throw 'Installed hash mismatch'}
    Set-SynaptexBinary $target
    Start-SynaptexChecked
    Write-Host "Ready $target"
} catch {
    if ((Get-Service -Name Synaptex).Status -eq 'Stopped') {Start-SynaptexChecked}
    throw
}
