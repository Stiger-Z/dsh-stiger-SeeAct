#requires -Version 7.0
<#
  kd-click-name.ps1 —— 按控件名定位并点击金蝶里的元素（自绘页签/按钮也能用，因为它们有 Text 名字）。

  用法：
    pwsh -NoProfile -File kd-click-name.ps1 -Name '应付单列表'
    pwsh -NoProfile -File kd-click-name.ps1 -Name '前一' -Contains
    pwsh -NoProfile -File kd-click-name.ps1 -Name '应付单列表' -DryRun
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Name,
  [switch]$Contains,
  [switch]$Double,
  [switch]$DryRun,
  [int]$SettleMs = 500
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KdIn2 {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
"@

$proc = Get-Process -Name 'Kingdee.BOS.XPF.App' -ErrorAction Stop | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) { Write-Host 'NO_WINDOW'; exit 2 }
$h = $proc.MainWindowHandle

$cond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)
$win = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
  [System.Windows.Automation.TreeScope]::Children, $cond)
if ($null -eq $win) { Write-Host 'WINDOW_NOT_FOUND'; exit 2 }

# 找所有匹配元素
$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants,
  [System.Windows.Automation.Condition]::TrueCondition)
$hits = @()
foreach ($el in $all) {
  try {
    $n = $el.Current.Name
    if (-not $n) { continue }
    $ok = if ($Contains) { $n.Contains($Name) } else { $n -eq $Name }
    if (-not $ok) { continue }
    $r = $el.Current.BoundingRectangle
    if ($r.Width -le 0 -or $r.Height -le 0) { continue }
    if ($r.X -lt -10000) { continue }   # 最小化垃圾坐标
    $hits += [pscustomobject]@{ Name = $n; X = [int]$r.X; Y = [int]$r.Y; W = [int]$r.Width; H = [int]$r.Height }
  } catch { }
}

if ($hits.Count -eq 0) { Write-Host "NOT_FOUND $Name"; exit 4 }
$pick = $hits | Sort-Object Y, X | Select-Object -First 1
$cx = $pick.X + [int]($pick.W / 2)
$cy = $pick.Y + [int]($pick.H / 2)
Write-Host ("HIT '{0}' rect={1},{2},{3},{4} center={5},{6} count={7}" -f $pick.Name, $pick.X, $pick.Y, $pick.W, $pick.H, $cx, $cy, $hits.Count)
if ($DryRun) { exit 0 }

# 2026-11-20：抬前台不许改变窗口显示状态。原来这里先 IsIconic→SW_RESTORE、
# 抢不到再「最小化(6) → 还原(9)」——SW_RESTORE 对已最大化的窗口就是「还原」，
# 脚本仍打印成功，用户的最大化窗口被悄悄拉回普通大小（用户报的就是这个）。
# 现在只抬 Z 序；只有真最小化才 SW_RESTORE；原本最大化的一律补回最大化。
$zoomBefore = [KdIn2]::IsZoomed($h)
if ([KdIn2]::IsIconic($h)) { [void][KdIn2]::ShowWindow($h, 9) | Out-Null }
[void][KdIn2]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 250
if ([KdIn2]::GetForegroundWindow() -ne $h) {
  [void][KdIn2]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, 0x13)  # HWND_TOP, NOSIZE|NOMOVE|NOACTIVATE
  Start-Sleep -Milliseconds 120
  [void][KdIn2]::SetForegroundWindow($h); Start-Sleep -Milliseconds 200
}
if ($zoomBefore -and -not [KdIn2]::IsZoomed($h)) {
  [void][KdIn2]::ShowWindow($h, 3); Start-Sleep -Milliseconds 200
}
if ([KdIn2]::GetForegroundWindow() -ne $h) { Write-Host 'FOREGROUND_FAIL'; exit 3 }

[void][KdIn2]::SetCursorPos($cx, $cy)
Start-Sleep -Milliseconds 60
[KdIn2]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 40
[KdIn2]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
if ($Double) {
  Start-Sleep -Milliseconds 80
  [KdIn2]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [KdIn2]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
}
Start-Sleep -Milliseconds $SettleMs
Write-Host "CLICKED_NAME '$($pick.Name)' at $cx,$cy zoom_kept=$([KdIn2]::IsZoomed($h) -eq $zoomBefore)"
