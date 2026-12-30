#requires -Version 7.0
# 关闭金蝶「列表过滤」对话框：EnumWindows 找窗口 → 切前台 → 校验前台 → 发 ESC。
# 不点任何坐标，避免误点。
param([string]$TitlePattern = '列表过滤', [string]$ProcessName = 'Kingdee.BOS.XPF.App')

$ErrorActionPreference = 'Stop'

$sig = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class KDW {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public static string Title(IntPtr h) { var sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
  public static void Esc() { keybd_event(0x1B, 0, 0, UIntPtr.Zero); System.Threading.Thread.Sleep(40); keybd_event(0x1B, 0, 2, UIntPtr.Zero); }
}
'@
if (-not ('KDW' -as [type])) { Add-Type -TypeDefinition $sig }

$proc = Get-Process -Name $ProcessName | Select-Object -First 1
$found = New-Object System.Collections.ArrayList
$cb = [KDW+EnumProc]{
  param($h, $l)
  if (-not [KDW]::IsWindowVisible($h)) { return $true }
  $wp = [uint32]0
  [void][KDW]::GetWindowThreadProcessId($h, [ref]$wp)
  if ($wp -ne $proc.Id) { return $true }
  $t = [KDW]::Title($h)
  if ($t) { [void]$found.Add([pscustomobject]@{ Handle = $h; Title = $t }) }
  return $true
}
[void][KDW]::EnumWindows($cb, [IntPtr]::Zero)

$out = [ordered]@{ windows = $found.Count }
if ($found.Count -gt 0) { $out.titles = ($found | ForEach-Object { $_.Title }) -join ' | ' }

$dlg = $found | Where-Object { $_.Title -match $TitlePattern } | Select-Object -First 1
if (-not $dlg) { $out.result = 'NO_DIALOG'; $out | ConvertTo-Json -Compress; exit 0 }

$out.title = $dlg.Title
$out.hwnd = ('0x{0:X}' -f $dlg.Handle.ToInt64())
[void][KDW]::SetForegroundWindow($dlg.Handle)
Start-Sleep -Milliseconds 250
$fg = [KDW]::GetForegroundWindow()
$out.foreground_ok = ($fg -eq $dlg.Handle)
if ($fg -ne $dlg.Handle) { $out.result = 'ABORT_NOT_FOREGROUND'; $out | ConvertTo-Json -Compress; exit 4 }

[KDW]::Esc()
Start-Sleep -Milliseconds 500
$out.result = 'ESC_SENT'
$out | ConvertTo-Json -Compress
