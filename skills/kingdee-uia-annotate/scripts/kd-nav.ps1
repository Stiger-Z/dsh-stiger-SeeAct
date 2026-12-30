# 一次性完成「救回窗口 → 连续点击 → 截图」，避免每次 pws​h 调用都做 ensure 把浮层/菜单关掉
# 用法: pwsh -File kd-nav.ps1 -Click "82,71;637,641" -Wait 4000 -Out shot.png
param(
  [string]$Click = "",
  [int]$Wait = 3000,
  [string]$Out = "",
  [int]$PreWait = 1200
)
$cs = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class NavTool {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public struct RECT { public int L, T, R, B; }
  public static IntPtr Find() {
    IntPtr best = IntPtr.Zero; int bestArea = 0;
    EnumWindows((h, l) => {
      var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
      if (!sb.ToString().Contains("金蝶")) return true;
      RECT r; GetWindowRect(h, out r);
      int a = (r.R - r.L) * (r.B - r.T);
      if (a > bestArea) { bestArea = a; best = h; }
      return true;
    }, IntPtr.Zero);
    return best;
  }
  public static void Ensure(IntPtr h) {
    // 2026-11-20：原来无条件 ShowWindow(5)+(3) = 把人的窗口强制最大化；现在只「最小化→还原」，
    // 原本最大化的一律补回最大化，普通窗口原样留着。
    bool wasZoomed = IsZoomed(h);
    if (IsIconic(h)) { ShowWindow(h, 9); System.Threading.Thread.Sleep(250); }
    SetForegroundWindow(h); System.Threading.Thread.Sleep(350);
    if (wasZoomed && !IsZoomed(h)) { ShowWindow(h, 3); System.Threading.Thread.Sleep(200); }
  }
  public static void Click(int x, int y) {
    SetCursorPos(x, y); System.Threading.Thread.Sleep(120);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero); System.Threading.Thread.Sleep(45);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
  }
}
'@
Add-Type -TypeDefinition $cs
[void][NavTool]::SetProcessDPIAware()
$h = [NavTool]::Find()
if ($h -eq [IntPtr]::Zero) { Write-Output "NO_WINDOW"; exit 2 }
[NavTool]::Ensure($h)
Write-Output ("fg=" + ([NavTool]::GetForegroundWindow() -eq $h))
$i = 0
foreach ($pair in ($Click -split ';')) {
  if (-not $pair.Trim()) { continue }
  $xy = $pair -split ','
  if ($xy.Count -ne 2) { continue }
  $x = [int]$xy[0]; $y = [int]$xy[1]
  [NavTool]::Click($x, $y)
  Write-Output ("CLICK[{0}] {1},{2}" -f $i, $x, $y)
  $i++
  Start-Sleep -Milliseconds $PreWait
}
Start-Sleep -Milliseconds $Wait
if ($Out) {
  Add-Type -AssemblyName System.Drawing
  $r = New-Object NavTool+RECT
  [void][NavTool]::GetWindowRect($h, [ref]$r)
  $w = $r.R - $r.L; $ht = $r.B - $r.T
  $bmp = New-Object System.Drawing.Bitmap($w, $ht)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc(); [void][NavTool]::PrintWindow($h, $hdc, 2); $g.ReleaseHdc($hdc); $g.Dispose()
  $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
  Write-Output ("SHOT {0} {1}x{2}" -f $Out, $w, $ht)
}
