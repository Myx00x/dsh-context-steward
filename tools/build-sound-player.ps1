# Rebuild DhcSoundPlayer.exe with the .NET Framework 4.x csc compiler.
# Usage: pwsh -NoProfile -File tools/build-sound-player.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'assets\sound-player\DhcSoundPlayer.cs'
$outDir = Join-Path $root 'assets\bin'
$out = Join-Path $outDir 'DhcSoundPlayer.exe'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) { throw "csc not found: $csc" }
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
& $csc /nologo /target:exe /platform:x64 /optimize+ /codepage:65001 "/out:$out" /reference:System.dll $src
if ($LASTEXITCODE -ne 0) { throw "csc failed exit=$LASTEXITCODE" }
Get-Item -LiteralPath $out | Select-Object FullName,Length,LastWriteTime
