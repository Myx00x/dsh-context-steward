<#
  dsh-context-steward installer helper (Windows PowerShell 5.1 compatible)

  Only creates Junctions and prints next steps. It never deletes or edits your
  profile package.json. Run after cloning the repository:

    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1 `
      -PluginDir "D:\tools\dsh-context-steward" `
      -DshHome "$env:USERPROFILE\.dsh" -Profile desktop

  Prerequisite: plugin dependencies must be obtainable. If
  <DshHome>\profiles\node_modules\@deepseek-ai does not exist (all-in-asar DSH),
  first run: node tools\extract-asar-deps.mjs --asar <path-to-app.asar>
#>
[CmdletBinding()]
param(
  [string]$PluginDir = '',
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh'),
  [string]$Profile = 'desktop'
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
if ([string]::IsNullOrEmpty($PluginDir)) {
  $PluginDir = Split-Path -Parent $PSScriptRoot
}
function Say($m) { Write-Host $m }
function Ok($m) { Write-Host $m -ForegroundColor Green }
function Warn($m) { Write-Host $m -ForegroundColor Yellow }

Say '== dsh-context-steward install helper =='
Say ('PluginDir : ' + $PluginDir)
Say ('DSH_HOME  : ' + $DshHome)
Say ('Profile   : ' + $Profile)

if (-not (Test-Path -LiteralPath (Join-Path $PluginDir 'package.json'))) { throw "package.json not found in PluginDir: $PluginDir" }
if (-not (Test-Path -LiteralPath (Join-Path $PluginDir 'lib\index.js'))) { throw "lib\index.js not found in PluginDir: $PluginDir" }
$profileDir = Join-Path $DshHome ('profiles\' + $Profile)
if (-not (Test-Path -LiteralPath $profileDir)) { throw "Profile directory not found: $profileDir" }

$profilesNodeModules = Join-Path $DshHome 'profiles\node_modules'
New-Item -ItemType Directory -Force -Path $profilesNodeModules | Out-Null
$pluginNodeModules = Join-Path $PluginDir 'node_modules'
New-Item -ItemType Directory -Force -Path $pluginNodeModules | Out-Null

function Link-IfMissing([string]$LinkPath, [string]$Target, [string]$Label) {
  if (Test-Path -LiteralPath $LinkPath) {
    Warn ("Exists, untouched [$Label]: $LinkPath")
    return
  }
  New-Item -ItemType Junction -Path $LinkPath -Target $Target | Out-Null
  Ok ("Linked [$Label]: $LinkPath -> $Target")
}

Link-IfMissing (Join-Path $profilesNodeModules 'dsh-context-steward') $PluginDir 'package'
Link-IfMissing (Join-Path $profilesNodeModules 'dsh-hard-constraints') $PluginDir 'legacy package alias'

$scopeSource = Join-Path $profilesNodeModules '@deepseek-ai'
$scopeLink = Join-Path $pluginNodeModules '@deepseek-ai'
if (-not (Test-Path -LiteralPath $scopeSource)) {
  Warn "Missing dependency source: $scopeSource"
  Warn 'If this DSH stores dependencies inside app.asar, extract them first:'
  Warn ('  node "' + (Join-Path $PluginDir 'tools\extract-asar-deps.mjs') + '" --asar "<path-to-app.asar>"')
} else {
  Link-IfMissing $scopeLink $scopeSource '@deepseek-ai'
}

Say ''
Say 'Next steps:'
Say ('  1) Edit ' + (Join-Path $profileDir 'package.json') + ':')
Say '     - dependencies: "dsh-context-steward": "link:<PluginDir with forward slashes>"'
Say '     - dsh.profile.bundles: append "dsh-context-steward"'
Say '  2) Review ' + (Join-Path $PluginDir 'cordis.patch.yml') + ' (archiveRoots / contextFold / unifiedPrompt).'
Say '  3) Restart DSH completely.'
Say 'See docs/INSTALL.md for details.'
