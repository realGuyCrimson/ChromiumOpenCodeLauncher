<#
.SYNOPSIS
  Types text into the address bar of a *test* Opera instance.

.DESCRIPTION
  Keystrokes are posted (PostMessage) straight to the top-level window of the
  Opera process behind the given DevTools port: no focus change, and nothing
  can reach any other window or application. DevTools is used only to find
  that process; the characters go through Opera's real address bar. Follow
  with pick-address-bar-suggestion.mjs to open the default suggestion.
#>
param(
  [int]$Port = 9333,
  [string]$Text = 'open.code'
)
$ErrorActionPreference = 'Stop'

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Win {
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint type);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  public static IntPtr MainWindow(uint pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h) && GetWindowTextLength(h) > 0) { found = h; return false; } return true; }, IntPtr.Zero);
    return found;
  }
  static IntPtr KeyLParam(uint vk, bool up) {
    uint scan = MapVirtualKey(vk, 0);
    uint l = 1u | (scan << 16) | (up ? (3u << 30) : 0u);
    return (IntPtr)unchecked((int)l);
  }
  public static void Key(IntPtr h, uint vk) {
    PostMessage(h, 0x0100, (IntPtr)vk, KeyLParam(vk, false)); // WM_KEYDOWN
    PostMessage(h, 0x0101, (IntPtr)vk, KeyLParam(vk, true));  // WM_KEYUP
  }
  public static void Chars(IntPtr h, string s) {
    foreach (char c in s) PostMessage(h, 0x0102, (IntPtr)c, (IntPtr)1); // WM_CHAR
  }
}
'@

$node = (Get-Command node.exe).Source
$cdp = Join-Path $PSScriptRoot 'cdp-call.mjs'
function Cdp([string]$method, [string]$params = '{}') {
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($params))
  (& $node $cdp $Port $method $b64) | ConvertFrom-Json
}

$browserPid = [int](Cdp 'SystemInfo.getProcessInfo').processInfo.Where({ $_.type -eq 'browser' })[0].id
$tab = Cdp 'Target.createTarget' '{"url":"about:blank"}'
Cdp 'Target.activateTarget' ("{""targetId"":""$($tab.targetId)""}") | Out-Null
Start-Sleep -Milliseconds 500

$hwnd = [Win]::MainWindow([uint32]$browserPid)
if ($hwnd -eq [IntPtr]::Zero) { throw "no visible window for test Opera pid $browserPid" }
$owner = [uint32]0
[void][Win]::GetWindowThreadProcessId($hwnd, [ref]$owner)
if ($owner -ne $browserPid) { throw 'window/process mismatch; aborting' }

[Win]::Key($hwnd, 0x75)        # F6: focus the address bar
Start-Sleep -Milliseconds 400
[Win]::Chars($hwnd, $Text)
Start-Sleep -Milliseconds 800
# A posted Enter (WM_KEYDOWN or WM_CHAR) is not acted on while the window is
# inactive, so "pressing Enter" is done by pick-address-bar-suggestion.mjs,
# which opens the dropdown's default suggestion - the match Enter would open.
Write-Output ("typed '{0}' into the address bar of test Opera (pid {1}); now run:" -f $Text, $browserPid)
Write-Output "    node test/e2e/pick-address-bar-suggestion.mjs $Port"
