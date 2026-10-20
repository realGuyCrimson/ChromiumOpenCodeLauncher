<#
.SYNOPSIS
  Per-user, in-place install of the OpenCode launcher native messaging host for
  Chromium-based browsers (Opera, Chrome, Edge, Brave, Vivaldi, Chromium, ...).

.DESCRIPTION
  Run this from the launcher folder wherever it lives (the README recommends
  %LOCALAPPDATA%\ChromiumOpenCodeLauncher). Nothing is copied: the script
  generates a few files inside the folder (host manifest, node-path.txt,
  config.json, install-state.json), registers the host under HKEY_CURRENT_USER,
  verifies the registration and runs a smoke test. No administrator rights.

  Loading the extension into the browser is a manual step (browsers have no
  supported way to install an unpacked extension from a script); the script
  prints how.

.PARAMETER NodePath
  node.exe to run the host with. Default: the first node.exe on PATH.

.PARAMETER ExtensionId
  Override the extension ID. Default: derived from the "key" in
  extension\manifest.json, which pins the ID to gbcbaeookeochkfbglkclhclgcachemi.

.PARAMETER LaunchTest
  Also run a real launch through the host (starts the OpenCode service if it is
  stopped). The browser is not opened.

.PARAMETER RegistryBase
  Registry root that the NativeMessagingHosts keys are created under. Only
  change this for testing; browsers read the default.
#>
[CmdletBinding()]
param(
  [string]$NodePath,
  [ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
  [switch]$LaunchTest,
  [switch]$SkipSmokeTest,
  [string]$RegistryBase = 'HKCU:\Software'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$HostName = 'local.chromium_opencode_launcher'
$Root = Split-Path -Parent $PSScriptRoot   # the launcher folder
# Opera, Vivaldi and most other Chromium browsers read Chrome's key (checked
# for Opera 137: its binary contains no other key). Edge and Brave have their
# own; Chromium has its own. Extra keys are harmless.
$BrowserKeys = [ordered]@{
  'Chrome / Opera / Vivaldi / others' = 'Google\Chrome\NativeMessagingHosts'
  'Chromium'                          = 'Chromium\NativeMessagingHosts'
  'Microsoft Edge'                    = 'Microsoft\Edge\NativeMessagingHosts'
  'Brave'                             = 'BraveSoftware\Brave-Browser\NativeMessagingHosts'
}
$Utf8NoBom = New-Object System.Text.UTF8Encoding $false

function Step([string]$m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Ok([string]$m) { Write-Host "    ok    $m" -ForegroundColor Green }
function Warn([string]$m) { Write-Host "    warn  $m" -ForegroundColor Yellow }
function Fail([string]$m) { Write-Host "    FAIL  $m" -ForegroundColor Red; exit 1 }
function Write-Utf8([string]$path, [string]$text) { [IO.File]::WriteAllText($path, $text, $Utf8NoBom) }

function Get-ExtensionIdFromKey([string]$base64Key) {
  $der = [Convert]::FromBase64String($base64Key)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $hash = $sha.ComputeHash($der) } finally { $sha.Dispose() }
  $chars = foreach ($b in $hash[0..15]) { [char](97 + ($b -shr 4)); [char](97 + ($b -band 15)) }
  return -join $chars
}

# --- 1. Runtime --------------------------------------------------------------
Step 'Checking Node.js'
if (-not $NodePath) {
  $cmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $cmd) { Fail 'node.exe not found on PATH. Install Node.js 18 or newer, or pass -NodePath.' }
  $NodePath = $cmd.Source
}
if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { Fail "NodePath does not exist: $NodePath" }
$NodePath = (Resolve-Path -LiteralPath $NodePath).ProviderPath
$nodeVersion = (& $NodePath -p 'process.versions.node').Trim()
if ([version]$nodeVersion -lt [version]'18.0.0') { Fail "Node.js $nodeVersion is too old; 18 or newer is required." }
Ok "$NodePath (v$nodeVersion)"

# --- 2. Extension ID -----------------------------------------------------------
Step 'Determining the extension ID'
$extDir = Join-Path $Root 'extension'
$extManifestPath = Join-Path $extDir 'manifest.json'
if (-not (Test-Path -LiteralPath $extManifestPath)) { Fail "extension\manifest.json not found under $Root" }
$extManifest = Get-Content -Raw -LiteralPath $extManifestPath | ConvertFrom-Json
$keyId = $null
if ($extManifest.PSObject.Properties.Name -contains 'key') { $keyId = Get-ExtensionIdFromKey $extManifest.key }
if (-not $ExtensionId) {
  if (-not $keyId) { Fail 'manifest.json has no "key". Load the extension in the browser, copy its ID and pass -ExtensionId.' }
  $ExtensionId = $keyId
} elseif ($keyId -and $keyId -ne $ExtensionId) {
  Warn "-ExtensionId $ExtensionId differs from the ID pinned by manifest.json ($keyId)."
}
$Origin = "chrome-extension://$ExtensionId/"
Ok $ExtensionId

# --- 3. Generated files (all git-ignored) -------------------------------------------
Step "Preparing $Root"
$configPath = Join-Path $Root 'config.json'
if (Test-Path -LiteralPath $configPath) {
  Ok 'kept existing config.json'
} else {
  Copy-Item -LiteralPath (Join-Path $Root 'native-host\config.example.json') -Destination $configPath
  Ok 'created config.json from native-host\config.example.json'
}

# opencode_launcher_host.cmd (checked in) reads this; without it, it uses
# whatever "node" is on PATH.
[IO.File]::WriteAllText((Join-Path $Root 'node-path.txt'), $NodePath + "`r`n", [Text.Encoding]::ASCII)
Ok "node-path.txt -> $NodePath"

$wrapperPath = Join-Path $Root 'opencode_launcher_host.cmd'
if (-not (Test-Path -LiteralPath $wrapperPath)) { Fail 'opencode_launcher_host.cmd is missing from the launcher folder.' }

# "path" is relative to this manifest's directory, which Chromium supports on
# Windows, so the folder can live anywhere and be moved (re-run this script
# after moving it, because the registry stores the manifest's location).
$hostManifestPath = Join-Path $Root "$HostName.json"
$hostManifest = [ordered]@{
  name            = $HostName
  description     = 'Starts OpenCode and returns its local web UI URL to the OpenCode Launcher extension.'
  path            = 'opencode_launcher_host.cmd'
  type            = 'stdio'
  allowed_origins = @($Origin)
}
Write-Utf8 $hostManifestPath (($hostManifest | ConvertTo-Json -Depth 4) + "`n")
Ok "host manifest $hostManifestPath"

# --- 4. Registry -----------------------------------------------------------------
Step 'Registering the native messaging host (HKCU)'
$createdKeys = @()
foreach ($label in $BrowserKeys.Keys) {
  $key = Join-Path $RegistryBase ($BrowserKeys[$label] + '\' + $HostName)
  if (Test-Path -LiteralPath $key) {
    $existing = (Get-Item -LiteralPath $key).GetValue('')
    if ($existing -and $existing -ne $hostManifestPath) { Warn "replacing $key (was $existing)" }
  }
  New-Item -Path $key -Force | Out-Null
  Set-Item -LiteralPath $key -Value $hostManifestPath
  $createdKeys += $key
  Ok "$label`: $key"
}

$state = [ordered]@{
  installed_at  = (Get-Date).ToString('o')
  root          = $Root
  extension_id  = $ExtensionId
  node_path     = $NodePath
  registry_keys = $createdKeys
}
Write-Utf8 (Join-Path $Root 'install-state.json') (($state | ConvertTo-Json -Depth 4) + "`n")

# --- 5. Verify -------------------------------------------------------------------
Step 'Verifying registration'
foreach ($key in $createdKeys) {
  $value = (Get-Item -LiteralPath $key).GetValue('')
  if ($value -ne $hostManifestPath) { Fail "$key points to '$value'" }
}
$check = Get-Content -Raw -LiteralPath $hostManifestPath | ConvertFrom-Json
if ($check.name -ne $HostName) { Fail 'host manifest name mismatch' }
$resolvedHost = Join-Path (Split-Path -Parent $hostManifestPath) $check.path
if (-not (Test-Path -LiteralPath $resolvedHost -PathType Leaf)) { Fail "host manifest path does not resolve: $resolvedHost" }
if (@($check.allowed_origins) -notcontains $Origin) { Fail 'allowed_origins does not contain the extension origin' }
Ok "registry -> manifest -> wrapper chain is consistent; allowed_origins = $Origin"

# --- 6. OpenCode ---------------------------------------------------------------------
Step 'Checking OpenCode (read-only)'
$diagJson = & $NodePath (Join-Path $Root 'native-host\src\host.js') --diagnose
$diag = ($diagJson -join "`n") | ConvertFrom-Json
foreach ($w in @($diag.warnings)) { if ($w) { Warn "config: $w" } }
if ($diag.PSObject.Properties.Name -contains 'error') {
  Fail "$($diag.error.code): $($diag.error.message) $($diag.error.hint)"
}
Ok "opencode: $($diag.opencode.path) (found via $($diag.opencode.source))"
if ($diag.service.running) { Ok "service running at $($diag.service.url)" } else { Ok 'service is stopped (it will be started on first launch)' }

# --- 7. Smoke test ----------------------------------------------------------------------
if (-not $SkipSmokeTest) {
  Step 'Smoke test through the registry, as the browser would launch the host'
  $smokeArgs = @((Join-Path $Root 'scripts\smoke.mjs'), '--registry-base', ($RegistryBase -replace '^HKCU:\\', 'HKCU\'))
  if ($LaunchTest) { $smokeArgs += '--launch' }
  & $NodePath @smokeArgs
  if ($LASTEXITCODE -ne 0) { Fail 'smoke test failed' }
}

# --- 8. Manual steps ------------------------------------------------------------------------
Write-Host ''
Write-Host 'Native host installed. Finish in your browser:' -ForegroundColor Cyan
Write-Host "  1. Open the extensions page (opera://extensions, chrome://extensions, edge://extensions,"
Write-Host "     brave://extensions, vivaldi://extensions) and turn on 'Developer mode'."
Write-Host "  2. Click 'Load unpacked' and choose:  $extDir"
Write-Host "  3. Check the card shows ID $ExtensionId."
Write-Host "  4. Create a bookmark with URL  open.code  (saved as http://open.code/)."
Write-Host "  5. Type  open.code  in the address bar and press Enter."
Write-Host ''
