# 重编 DHC 进程防节流器（只用 Windows 自带 .NET Framework 4.x csc，不联网、不需 SDK）。
# 用法：pwsh -NoProfile -File tools/build-process-keeper.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'assets\process-keeper\DhcProcessKeeper.cs'
$outDir = Join-Path $root 'assets\bin'
$out = Join-Path $outDir 'DhcProcessKeeper.exe'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) { throw "找不到 $csc" }
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
& $csc /nologo /target:exe /platform:x64 /optimize+ /codepage:65001 "/out:$out" /reference:System.dll /reference:System.Core.dll $src
if ($LASTEXITCODE -ne 0) { throw "csc 失败 exit=$LASTEXITCODE" }
Get-Item -LiteralPath $out | Select-Object FullName,Length,LastWriteTime
