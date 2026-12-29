$ErrorActionPreference = 'Stop'

$PluginId = 'agy-powertools-mods-focus-group'
$SrcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$TargetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\$PluginId"

if (Test-Path $TargetDir) {
  Remove-Item -Recurse -Force $TargetDir
}
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

foreach ($item in @('plugin.json', 'package.json', 'LICENSE', 'README.md', 'install.sh', 'uninstall.sh', 'install.ps1', 'uninstall.ps1')) {
  $src = Join-Path $SrcDir $item
  if (Test-Path $src) {
    Copy-Item -Path $src -Destination (Join-Path $TargetDir $item) -Force
  }
}

Copy-Item -Recurse -Force -Path (Join-Path $SrcDir 'lib') -Destination (Join-Path $TargetDir 'lib')
Copy-Item -Recurse -Force -Path (Join-Path $SrcDir 'sidecars') -Destination (Join-Path $TargetDir 'sidecars')

Write-Host "Installed $PluginId to $TargetDir"
