#requires -Version 7.0
<#
  kd-click.ps1 —— 把金蝶窗口抬到前台并在屏幕坐标处点击（可选双击/右键）。
  三重抢前台：SetForegroundWindow → AttachThreadInput → 抬 Z 序（不改变窗口显示状态）。
  注意：金蝶常同时有多个进程，必须挑「有标题」的客户端窗口。

  用法：
    pwsh -NoProfile -File kd-click.ps1 -X 899 -Y 58
    pwsh -NoProfile -File kd-click.ps1 -X 700 -Y 391 -Double
    pwsh -NoProfile -File kd-click.ps1 -X 108 -Y 58 -Right
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][int]$X,
  [Parameter(Mandatory = $true)][int]$Y,
  [switch]$Double,
  [switch]$Right,
  [int]$SettleMs = 500
)

$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KdInput {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetActiveWindow(IntPtr h);
}
"@

function Force-Foreground([IntPtr]$hwnd) {
  # 显示状态是用户的，不是脚本的：进来先记下来，走的时候保证一样。
  # 2026-11-20 修（用户报「把最大化的客户端给还原了」）：第 3 档原来是
  # `ShowWindow(6)` 最小化 → `ShowWindow(9)` 还原，而 SW_RESTORE 对**已最大化**的窗口
  # 就是「还原到普通大小」—— 脚本还照样打印 fg_ok=1，用户的最大化被悄悄拉没了。
  # 现在：只有**真最小化**才 SW_RESTORE；最大化一律不碰，只抬 Z 序抢前台。
  $wasIconic = [KdInput]::IsIconic($hwnd)
  $wasZoomed = [KdInput]::IsZoomed($hwnd)

  [void][KdInput]::SetForegroundWindow($hwnd)
  Start-Sleep -Milliseconds 200
  if ([KdInput]::GetForegroundWindow() -eq $hwnd) { return $true }

  $fg = [KdInput]::GetForegroundWindow()
  $pidFg = [uint32]0
  $tidFg = [KdInput]::GetWindowThreadProcessId($fg, [ref]$pidFg)
  $tidMe = [KdInput]::GetCurrentThreadId()
  if ($tidFg -ne 0) {
    [void][KdInput]::AttachThreadInput($tidMe, $tidFg, $true)
    [void][KdInput]::BringWindowToTop($hwnd)
    [void][KdInput]::SetActiveWindow($hwnd)
    [void][KdInput]::SetForegroundWindow($hwnd)
    Start-Sleep -Milliseconds 200
    [void][KdInput]::AttachThreadInput($tidMe, $tidFg, $false)
    if ([KdInput]::GetForegroundWindow() -eq $hwnd) { return $true }
  }

  # 第 3 档：只抬 Z 序（HWND_TOP）+ 重试，不改变显示状态。
  # SWP_NOSIZE(0x1) | SWP_NOMOVE(0x2) | SWP_NOACTIVATE(0x10) = 0x13
  [void][KdInput]::SetWindowPos($hwnd, [IntPtr]::Zero, 0, 0, 0, 0, 0x13)
  Start-Sleep -Milliseconds 120
  if ($wasIconic) {
    [void][KdInput]::ShowWindow($hwnd, 9)   # 只对最小化：还原（这不是「改变状态」，是把它变回可见）
    Start-Sleep -Milliseconds 250
  }
  if ($wasZoomed -and -not [KdInput]::IsZoomed($hwnd)) {
    [void][KdInput]::ShowWindow($hwnd, 3)   # SW_MAXIMIZE：万一上面哪步把它还原了，立刻补回来
    Start-Sleep -Milliseconds 200
  }
  [void][KdInput]::SetForegroundWindow($hwnd)
  Start-Sleep -Milliseconds 250
  return ([KdInput]::GetForegroundWindow() -eq $hwnd)
}

$proc = Get-Process -Name 'Kingdee.BOS.XPF.App' -ErrorAction Stop |
  Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' } |
  Select-Object -First 1
if (-not $proc) {
  $proc = Get-Process -Name 'Kingdee.BOS.XPF.App' -ErrorAction Stop |
    Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
}
if (-not $proc) { Write-Host 'NO_WINDOW'; exit 2 }
$h = $proc.MainWindowHandle
Write-Host "target pid=$($proc.Id) hwnd=$h title='$($proc.MainWindowTitle)'"

# 显示状态由 Force-Foreground 统一记录/恢复（原来这里直接 ShowWindow(9)，
# 对「最大化后最小化」的窗口那次还原就把最大化丢了）。这里只记基线，供最后自证。
$zoomBefore = [KdInput]::IsZoomed($h)
[void](Force-Foreground $h)
if ([KdInput]::GetForegroundWindow() -ne $h) {
  [KdInput]::keybd_event(0x12, 0, 0, [IntPtr]::Zero)
  [KdInput]::keybd_event(0x12, 0, 2, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 120
  [void](Force-Foreground $h)
}
# 自证：进来时是最大化，走的时候必须还是最大化（否则回执要如实说，不能装没发生）
$zoomAfter = [KdInput]::IsZoomed($h)
if ($zoomBefore -and -not $zoomAfter) {
  [void][KdInput]::ShowWindow($h, 3)
  Start-Sleep -Milliseconds 200
  $zoomAfter = [KdInput]::IsZoomed($h)
}
$fg = [KdInput]::GetForegroundWindow()
if ($fg -ne $h) { Write-Host "FOREGROUND_FAIL fg=$fg want=$h"; exit 3 }

[void][KdInput]::SetCursorPos($X, $Y)
Start-Sleep -Milliseconds 60
if ($Right) {
  [KdInput]::mouse_event(0x0008, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [KdInput]::mouse_event(0x0010, 0, 0, 0, [IntPtr]::Zero)
} else {
  [KdInput]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [KdInput]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
  if ($Double) {
    Start-Sleep -Milliseconds 70
    [KdInput]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [KdInput]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
  }
}
Start-Sleep -Milliseconds $SettleMs
Write-Host "CLICKED $X,$Y double=$($Double.IsPresent) right=$($Right.IsPresent) fg_ok=1 zoom_kept=$($zoomAfter -eq $zoomBefore)"
