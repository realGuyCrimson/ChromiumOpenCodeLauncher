<#
.SYNOPSIS
  Undoes install.ps1: removes this folder's native messaging registrations
  (only those pointing at this folder's manifest) and the files install.ps1
  generated. The folder itself, OpenCode, its configuration and its service
  are not touched.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [string]$RegistryBase = 'HKCU:\Software'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$HostName = 'local.chromium_opencode_launcher'
$Root = Split-Path -Parent $PSScriptRoot
$hostManifestPath = Join-Path $Root "$HostName.json"
$statePath = Join-Path $Root 'install-state.json'

$subKeys = 'Google\Chrome', 'Chromium', 'Microsoft\Edge', 'BraveSoftware\Brave-Browser'
$keys = @($subKeys | ForEach-Object { Join-Path $RegistryBase "$_\NativeMessagingHosts\$HostName" })
if (Test-Path -LiteralPath $statePath) {
  $state = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
  $keys = @(@($state.registry_keys) + $keys | Select-Object -Unique)
}

foreach ($key in $keys) {
  if ($key -notlike "*\NativeMessagingHosts\$HostName") { Write-Warning "skipping unexpected key $key"; continue }
  if (-not (Test-Path -LiteralPath $key)) { continue }
  $value = (Get-Item -LiteralPath $key).GetValue('')
  # Only remove registrations that point at our own manifest.
  if ($value -and ($value -ne $hostManifestPath)) {
    Write-Warning "leaving $key alone: it points to $value, not to this folder"
    continue
  }
  if ($PSCmdlet.ShouldProcess($key, 'Remove registry key')) {
    Remove-Item -LiteralPath $key -Recurse -Force
    Write-Host "removed $key"
  }
}

foreach ($rel in "$HostName.json", 'node-path.txt', 'install-state.json', 'config.json', 'logs', 'state') {
  $p = Join-Path $Root $rel
  if ((Test-Path -LiteralPath $p) -and $PSCmdlet.ShouldProcess($p, 'Delete')) {
    Remove-Item -LiteralPath $p -Recurse -Force
    Write-Host "removed $p"
  }
}

Write-Host ''
Write-Host 'Remaining manual steps:'
Write-Host '  - Browser: open the extensions page -> OpenCode Launcher (open.code) -> Remove.'
Write-Host '  - Delete the open.code bookmark if you created one.'
Write-Host "  - Delete this folder ($Root) if you no longer want it."
Write-Host '  - The OpenCode background service was not touched. To stop it: opencode service stop'
