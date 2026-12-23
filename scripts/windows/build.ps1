# Build a self-contained Windows x64 service and stdio client. All staging stays in .tmp.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$CodeGraph,
    [string]$Dependencies,
    [switch]$ReuseRuntime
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
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
[void][IO.Directory]::CreateDirectory($stage)
Push-Location $root
try {
    & npm.cmd run build
    if ($LASTEXITCODE) {throw 'Build failed'}
    $env:TEMP = $env:TMP = $stage
    $runtime = Join-Path $stage 'runtime.zip'
    $app = Join-Path $stage 'app.zip'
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
        & $tar -acf $runtime --exclude='*.map' --exclude='*.d.ts' --exclude='.bin' -C (Split-Path $node) node.exe -C $deps node_modules -C (Split-Path $graph) codegraph
        if ($LASTEXITCODE) {throw 'Runtime archive failed'}
    }
    & $tar -acf $app --exclude='*.map' dist/src web profiles package.json LICENSE NOTICE
    if ($LASTEXITCODE) {throw 'Application archive failed'}
    $runtimeId = (Get-FileHash -LiteralPath $runtime).Hash.Substring(0,20)
    $appId = (Get-FileHash -LiteralPath $app).Hash.Substring(0,20)
    $ids = Join-Path $stage 'BuildIds.cs'
    Set-Content -LiteralPath $ids -Encoding ASCII -Value ('static class BuildIds { public const string Runtime="' + $runtimeId + '", App="' + $appId + '"; }')
    & $csc /nologo /optimize+ /target:exe /platform:x64 /r:System.ServiceProcess.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll "/out:$out" "/resource:$runtime,runtime" "/resource:$app,app" $ids "$PSScriptRoot\Synaptex.cs"
    if ($LASTEXITCODE) {throw 'EXE compilation failed'}
    Get-FileHash -LiteralPath $out
} finally { Pop-Location }
