<#
.SYNOPSIS
  Activates a bookmarks-bar button in a *test* Opera instance through Windows
  UI Automation (InvokePattern) - the same action as clicking it, without
  moving the mouse or changing focus - and reports where the active tab goes.

.EXAMPLE
  powershell -File test\e2e\click-bookmark-bar.ps1 -Port 9334 -Name 'OpenCode'
#>
param(
  [int]$Port = 9333,
  [Parameter(Mandatory)][string]$Name,
  [int]$WaitSeconds = 20
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

$node = (Get-Command node.exe).Source
$cdp = Join-Path $PSScriptRoot 'cdp-call.mjs'
function Cdp([string]$method, [string]$params = '{}') {
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($params))
  (& $node $cdp $Port $method $b64) | ConvertFrom-Json
}

$browserPid = [int](Cdp 'SystemInfo.getProcessInfo').processInfo.Where({ $_.type -eq 'browser' })[0].id
$tab = Cdp 'Target.createTarget' '{"url":"about:blank"}'
Cdp 'Target.activateTarget' ("{""targetId"":""$($tab.targetId)""}") | Out-Null
Start-Sleep -Milliseconds 800

$A = [System.Windows.Automation.AutomationElement]
$C = [System.Windows.Automation.Condition]
$byPid = New-Object System.Windows.Automation.PropertyCondition ($A::ProcessIdProperty), $browserPid
$window = $A::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $byPid)
if (-not $window) { throw "no UI Automation window for test Opera pid $browserPid" }
$byName = New-Object System.Windows.Automation.PropertyCondition ($A::NameProperty), $Name
$button = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $byName)
if (-not $button) { throw "no element named '$Name' in the test Opera window (is the bookmarks bar visible?)" }
$ct = $button.Current.ControlType.ProgrammaticName
$invoke = $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
$invoke.Invoke()

$deadline = (Get-Date).AddSeconds($WaitSeconds)
$seen = @()
while ((Get-Date) -lt $deadline) {
  $url = ((Cdp 'Target.getTargets').targetInfos | Where-Object { $_.targetId -eq $tab.targetId }).url
  if ($url -and ($seen.Count -eq 0 -or $seen[-1] -ne $url)) { $seen += $url }
  if ($url -match '^http://127\.0\.0\.1:\d+/$') { break }
  Start-Sleep -Milliseconds 250
}
Write-Output ("invoked {0} '{1}' in test Opera (pid {2}); tab {3}:" -f $ct, $Name, $browserPid, $tab.targetId.Substring(0, 8))
$seen | ForEach-Object { Write-Output ('    ' + ($_ -replace 'connect/[^\s"]+', 'connect/<code>')) }
