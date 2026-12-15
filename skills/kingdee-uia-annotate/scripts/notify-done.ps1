#requires -Version 7.0
<#
  notify-done.ps1 —— 任务完成时弹托盘气泡 + 提示音（不需要切窗口）。

  用法：
    pwsh -NoProfile -File notify-done.ps1 -Message "本批 3 张已完成" [-Seconds 12]
#>
[CmdletBinding()]
param(
  [string]$Title = 'DeepSeek Harness',
  [string]$Message = '任务已完成',
  [int]$Seconds = 12
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.SystemIcons]::Information
$icon.Text = 'DSH'
$icon.Visible = $true

# 托盘气泡（Win10/11 会走系统通知，任务栏右侧可见）
$icon.ShowBalloonTip(8000, $Title, $Message, [System.Windows.Forms.ToolTipIcon]::Info)

# 提示音（两短音，明显但不刺耳）
[System.Media.SystemSounds]::Asterisk.Play()
Start-Sleep -Milliseconds 400
[System.Media.SystemSounds]::Asterisk.Play()

# 任务栏闪烁：让金蝶窗口在任务栏闪几下，视线容易扫到
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KdFlash {
  [StructLayout(LayoutKind.Sequential)] public struct FLASHWINFO {
    public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout;
  }
  [DllImport("user32.dll")] public static extern bool FlashWindowEx(ref FLASHWINFO pfwi);
}
"@
$proc = Get-Process -Name 'Kingdee.BOS.XPF.App' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($proc) {
  $fi = New-Object KdFlash+FLASHWINFO
  $fi.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf([type][KdFlash+FLASHWINFO])
  $fi.hwnd = $proc.MainWindowHandle
  $fi.dwFlags = 0x00000003 -bor 0x0000000C   # FLASHW_ALL | FLASHW_TIMERNOFG
  $fi.uCount = 6
  $fi.dwTimeout = 0
  [void][KdFlash]::FlashWindowEx([ref]$fi)
}

Start-Sleep -Seconds $Seconds
$icon.Visible = $false
$icon.Dispose()
Write-Host "NOTIFIED: $Title / $Message"
