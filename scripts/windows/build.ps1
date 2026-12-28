# Build a self-contained Windows x64 service and stdio client. All staging stays in .tmp.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$CodeGraph,
    [string]$Dependencies,
    [switch]$ReuseRuntime,
    [switch]$LocalTest,
    [string]$Version,
    [ValidateSet('stable','preview')][string]$Channel='stable',
    [long]$Sequence=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds(),
    [string]$Feed='https://github.com/zh880517/Synaptex'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
$stage = Join-Path $root '.tmp\windows'
$out = Join-Path $stage 'Synaptex.exe'
$node = (Get-Command node.exe).Source
$graph = (Resolve-Path -LiteralPath $CodeGraph).Path
if ((Split-Path -Leaf $graph) -ne 'codegraph' -or !(Test-Path -LiteralPath "$graph\npm-shim.js")) { throw 'Expected a codegraph package directory' }
if (!(Test-Path -LiteralPath "$graph\node_modules\@colbymchenry\codegraph-win32-x64\node.exe")) {throw 'Missing bundled CodeGraph runtime'}
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
[void][IO.Directory]::CreateDirectory($stage)
Push-Location $root
try {
    if (!$Version) { $Version=(Get-Content -Raw -LiteralPath package.json | ConvertFrom-Json).version }
    if ($LocalTest) {
        if ($env:SYNAPTEX_SIGNING_KEY) { throw 'Do not supply a release key in local test mode' }
        $Feed = 'disabled'
        $env:SYNAPTEX_SIGNING_KEY = (& $node -p "require('node:crypto').generateKeyPairSync('rsa',{modulusLength:3072}).privateKey.export({type:'pkcs8',format:'pem'})") -join "\n"
        if ($LASTEXITCODE) { throw 'Test key generation failed' }
    }
    if (!$env:SYNAPTEX_SIGNING_KEY) { throw 'SYNAPTEX_SIGNING_KEY must contain a release signing key' }
    $signingKey=$env:SYNAPTEX_SIGNING_KEY
    $env:SYNAPTEX_SIGNING_KEY=$null
    & npm.cmd run build
    if ($LASTEXITCODE) {throw 'Build failed'}
    $env:TEMP = $env:TMP = $stage
    $runtime = Join-Path $stage 'runtime.zip'
    $app = Join-Path $stage 'app.zip'
    $pack = Join-Path $stage 'pack.exe'
    & $csc /nologo /optimize+ /target:exe /platform:x64 /r:System.IO.Compression.dll "/out:$pack" "$PSScriptRoot\Pack.cs"
    if ($LASTEXITCODE) { throw 'Package writer compilation failed' }
    if (!$ReuseRuntime) {
        if (!$Dependencies) {
            $Dependencies = Join-Path $stage ('deps-' + [guid]::NewGuid().ToString('N'))
            [void][IO.Directory]::CreateDirectory($Dependencies)
            Copy-Item -LiteralPath 'package.json','package-lock.json' -Destination $Dependencies
            & npm.cmd ci --prefix $Dependencies --omit=dev --no-audit --no-fund --cache "$stage\npm-cache"
            if ($LASTEXITCODE) {throw 'Production dependencies failed'}
        }
        $deps = (Resolve-Path -LiteralPath $Dependencies).Path
        if (!(Test-Path -LiteralPath "$deps\node_modules\@deepseek-ai\dsh-app-boot\package.json")) { throw 'Missing DSH' }
        & $pack $runtime $node node.exe "$deps\node_modules" node_modules $graph codegraph
        if ($LASTEXITCODE) {throw 'Runtime archive failed'}
    }
    & $pack $app dist/src dist/src web web profiles profiles package.json package.json LICENSE LICENSE NOTICE NOTICE
    if ($LASTEXITCODE) {throw 'Application archive failed'}
    $worker = Join-Path $stage 'host.exe'
    & $csc /nologo /optimize+ /target:exe /platform:x64 /r:System.Web.Extensions.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll "/out:$worker" "$PSScriptRoot\Release.cs" "$PSScriptRoot\UpdateHost.cs"
    if ($LASTEXITCODE) { throw 'Update host compilation failed' }
    try {
        $env:SYNAPTEX_SIGNING_KEY=$signingKey
        & $node "$PSScriptRoot\sign.mjs" $stage $Version $Channel $Feed $Sequence
        if ($LASTEXITCODE) { throw 'Signing failed' }
    } finally { $env:SYNAPTEX_SIGNING_KEY=$null }
    $ids = Join-Path $stage 'BuildIds.cs'
    & $csc /nologo /utf8output /codepage:65001 /optimize+ /target:exe /platform:x64 /r:System.ServiceProcess.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:System.Web.Extensions.dll "/out:$out" "/resource:$runtime,runtime" "/resource:$app,app" "/resource:$worker,host" "/resource:$stage\manifest.json,manifest" "/resource:$stage\manifest.sig,signature" $ids "$PSScriptRoot\Synaptex.cs" "$PSScriptRoot\Release.cs" "$PSScriptRoot\Activation.cs" "$PSScriptRoot\Setup.cs" "$PSScriptRoot\Tray.cs"
    if ($LASTEXITCODE) {throw 'EXE compilation failed'}
    Copy-Item -LiteralPath $out -Destination "$stage\Synaptex-Setup.exe" -Force
    Get-FileHash -LiteralPath $out
} finally { Pop-Location }
