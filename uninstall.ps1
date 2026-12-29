param(
  [switch]$PurgeData
)

$ErrorActionPreference = 'Stop'

$PluginId = 'agy-powertools-mods-focus-group'
$TargetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\$PluginId"
$DataDir = Join-Path $env:USERPROFILE ".gemini\antigravity\plugin_data\$PluginId"

if (Test-Path $TargetDir) {
  Remove-Item -Recurse -Force $TargetDir
  Write-Host "Removed plugin directory: $TargetDir"
}

if ($PurgeData -and (Test-Path $DataDir)) {
  Remove-Item -Recurse -Force $DataDir
  Write-Host "Removed plugin data directory: $DataDir"
}
