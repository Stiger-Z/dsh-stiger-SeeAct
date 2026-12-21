#requires -Version 7.0
<#
  kd-closetabs.ps1 —— 关闭金蝶页签（点中页签 → 点它右侧的 ×）。

  用法：
    pwsh -NoProfile -File kd-closetabs.ps1 -Names '收款单列表,凭证查询'
    pwsh -NoProfile -File kd-closetabs.ps1 -Names '收款单列表' -DryRun
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Names,
  [switch]$DryRun,
  [int]$SettleMs = 450
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KdClose2 {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@

$proc = Get-Process -Name 'Kingdee.BOS.XPF.App' | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$h = $proc.MainWindowHandle
[void][KdClose2]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 250
if ([KdClose2]::GetForegroundWindow() -ne $h) { Write-Host 'FOREGROUND_FAIL'; exit 3 }

$cond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)
$wins = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
  [System.Windows.Automation.TreeScope]::Children, $cond)

function Click($x, $y) {
  [void][KdClose2]::SetCursorPos($x, $y)
  Start-Sleep -Milliseconds 60
  [KdClose2]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [KdClose2]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds $SettleMs
}

$wanted = $Names -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }
foreach ($w in $wanted) {
  $hit = $null
  foreach ($win in $wins) {
    if ($hit) { break }
    try {
      $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.Condition]::TrueCondition)
    } catch { continue }
    foreach ($el in $all) {
      try {
        if ($el.Current.Name -ne $w) { continue }
        $r = $el.Current.BoundingRectangle
        if ($r.Y -lt 40 -or $r.Y -gt 80) { continue }   # 页签条
        if ($r.X -lt 0) { continue }
        $hit = $r
        break
      } catch { }
    }
  }
  if (-not $hit) { Write-Host "TAB_NOT_FOUND $w"; continue }
  $tx = [int]($hit.X + $hit.Width / 2)
  $ty = [int]($hit.Y + $hit.Height / 2)
  $cx = [int]($hit.X + $hit.Width + 14)
  Write-Host ("CLOSE '{0}' tab=({1},{2}) cross=({3},{2})" -f $w, $tx, $ty, $cx)
  if ($DryRun) { continue }
  Click $tx $ty        # 先激活页签（× 才会出现）
  Click $cx $ty        # 再点 ×
}
Write-Host 'DONE'
