#requires -Version 7.0
<#
  shot-window.ps1 - capture a top-level window to PNG on Windows.

  Why: DSH has no built-in desktop screenshot tool; this uses user32 + System.Drawing
  so an agent can "look at" a native app (e.g. Kingdee XPF client).

  Usage:
    pwsh -NoProfile -File shot-window.ps1 -ProcessName Kingdee.BOS.XPF.App
    pwsh -NoProfile -File shot-window.ps1 -TitlePattern '金蝶云星空'
    pwsh -NoProfile -File shot-window.ps1 -ProcessName Kingdee.BOS.XPF.App -FullScreen

  Default output: <script dir>\..\deliverables\screenshots\<window>-<timestamp>.png
  Exit codes: 0 ok, 2 window not found, 3 capture failed.
#>
[CmdletBinding()]
param(
  [string]$ProcessName,
  [string]$TitlePattern,
  [string]$OutFile,
  [switch]$FullScreen,
  [int]$TimeoutSec = 5
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

$sig = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class W32 {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }

  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

  public static string Title(IntPtr h) {
    var sb = new StringBuilder(512);
    GetWindowText(h, sb, 512);
    return sb.ToString();
  }

  // Visible (DWM) bounds, falling back to GetWindowRect.
  public static RECT Bounds(IntPtr h) {
    RECT r;
    const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
    if (DwmGetWindowAttribute(h, DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(RECT))) == 0
        && r.Right - r.Left > 0 && r.Bottom - r.Top > 0) return r;
    GetWindowRect(h, out r);
    return r;
  }
}
'@
if (-not ('W32' -as [type])) { Add-Type -TypeDefinition $sig -ReferencedAssemblies System.Drawing }

try { [W32]::SetProcessDPIAware() | Out-Null } catch { }

function Get-ScreenBounds {
  $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
  return [pscustomobject]@{ Left = $b.Left; Top = $b.Top; Right = $b.Right; Bottom = $b.Bottom }
}

function New-Shot([int]$x, [int]$y, [int]$w, [int]$h) {
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try { $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size $w, $h), [System.Drawing.CopyPixelOperation]::SourceCopy) }
  finally { $g.Dispose() }
  return $bmp
}

function Measure-NonBlank($bmp) {
  # sample a grid; return fraction of pixels that are not pure black
  $total = 0; $lit = 0
  $stepX = [Math]::Max(1, [int]($bmp.Width / 60)); $stepY = [Math]::Max(1, [int]($bmp.Height / 40))
  for ($px = 0; $px -lt $bmp.Width; $px += $stepX) {
    for ($py = 0; $py -lt $bmp.Height; $py += $stepY) {
      $c = $bmp.GetPixel($px, $py); $total++
      if ($c.R -gt 8 -or $c.G -gt 8 -or $c.B -gt 8) { $lit++ }
    }
  }
  if ($total -eq 0) { return 0 }
  return [double]$lit / $total
}

# --- locate the window -------------------------------------------------------
$deadline = (Get-Date).AddSeconds($TimeoutSec)
$target = [IntPtr]::Zero; $targetTitle = $null
do {
  $procs = @{}
  Get-Process | ForEach-Object { $procs[[uint32]$_.Id] = $_.ProcessName }
  $hits = New-Object System.Collections.ArrayList
  $cb = [W32+EnumWindowsProc]{
    param($h, $l)
    if (-not [W32]::IsWindowVisible($h)) { return $true }
    $sb = New-Object System.Text.StringBuilder 512
    [void][W32]::GetWindowText($h, $sb, 512)
    $t = $sb.ToString()
    if ([string]::IsNullOrWhiteSpace($t)) { return $true }
    $procId = [uint32]0
    [void][W32]::GetWindowThreadProcessId($h, [ref]$procId)
    $name = $procs[$procId]
    $okName = (-not $ProcessName) -or ($name -eq $ProcessName)
    $okTitle = (-not $TitlePattern) -or ($t -match $TitlePattern)
    if ($okName -and $okTitle) { [void]$hits.Add([pscustomobject]@{ Handle = $h; Title = $t; Process = $name }) }
    return $true
  }
  [void][W32]::EnumWindows($cb, [IntPtr]::Zero)
  if ($hits.Count -gt 0) { $target = $hits[0].Handle; $targetTitle = $hits[0].Title; break }
  Start-Sleep -Milliseconds 300
} while ((Get-Date) -lt $deadline)

if ($target -eq [IntPtr]::Zero) {
  Write-Host "WINDOW_NOT_FOUND process=$ProcessName title=$TitlePattern" -ForegroundColor Red
  exit 2
}

# --- activate ---------------------------------------------------------------
# 2026-11-20：截图不改显示状态。原来无条件 SW_RESTORE(9) + SW_SHOW(5)：对**已最大化**的窗口
# 那次 SW_RESTORE 就是「还原成普通大小」，截完图人的窗口就小了（用户报的就是这个）。
# 现在只对真最小化的还原，原本最大化的一律补回最大化，普通窗口原样留着。
$wasZoomed = [W32]::IsZoomed($target)
if ([W32]::IsIconic($target)) { [void][W32]::ShowWindow($target, 9) }  # SW_RESTORE：只救命，不改状态
[void][W32]::SetForegroundWindow($target)
Start-Sleep -Milliseconds 500
if ($wasZoomed -and -not [W32]::IsZoomed($target)) { [void][W32]::ShowWindow($target, 3); Start-Sleep -Milliseconds 200 }

if (-not $OutFile) {
  $dir = Join-Path (Split-Path -Parent $PSScriptRoot) 'deliverables\screenshots'
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $safe = ($ProcessName + '-' + $stamp) -replace '[^\w\-\.]', '_'
  $OutFile = Join-Path $dir "$safe.png"
} else {
  $OutFile = [System.IO.Path]::GetFullPath($OutFile)
  $parent = Split-Path -Parent $OutFile
  if ($parent -and -not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
}

$info = [ordered]@{
  window = $targetTitle
  process = $ProcessName
  hwnd = ('0x{0:X}' -f $target.ToInt64())
  mode = 'PrintWindow'
  file = $OutFile
}

# 截图原点是窗口原点（maximized 时常为 -8,-8），UIA 屏幕坐标要减它才是图像坐标
$wp = New-Object 'W32+RECT'
[void][W32]::GetWindowRect($target, [ref]$wp)
$info.origin = "$($wp.Left),$($wp.Top)"

if ($FullScreen) {
  $sb = Get-ScreenBounds
  $bmp = New-Shot $sb.Left $sb.Top ($sb.Right - $sb.Left) ($sb.Bottom - $sb.Top)
  $info.mode = 'FullScreen'
  $info.width = $bmp.Width; $info.height = $bmp.Height
} else {
  $r = [W32]::Bounds($target)
  $w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
  if ($w -le 0 -or $h -le 0) { Write-Host 'BAD_WINDOW_RECT' -ForegroundColor Red; exit 3 }

  # 1st try: PrintWindow(PW_RENDERFULLCONTENT) - works even if partly covered
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  $okPrint = [W32]::PrintWindow($target, $hdc, 2)
  $g.ReleaseHdc($hdc); $g.Dispose()

  $ratio = 0
  try { $ratio = Measure-NonBlank $bmp } catch { $ratio = 0 }
  if ((-not $okPrint) -or $ratio -lt 0.02) {
    # 2nd try: blit the screen region (window is foregrounded above)
    if ($bmp) { $bmp.Dispose() }
    Start-Sleep -Milliseconds 250
    $bmp = New-Shot $r.Left $r.Top $w $h
    $info.mode = 'CopyFromScreen'
  }
  $info.width = $w; $info.height = $h
}

$bmp.Save($OutFile, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

$info | ConvertTo-Json -Compress
Write-Host "SAVED $OutFile"
exit 0
