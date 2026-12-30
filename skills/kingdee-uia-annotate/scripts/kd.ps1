# 金蝶客户端一体化操作：ensure（救回窗口）/ click（点击）/ shot（PrintWindow 截图）
# 用法：
#   pwsh -File kd.ps1 ensure
#   pwsh -File kd.ps1 click 266 770
#   pwsh -File kd.ps1 shot  C:\path\a.png
param(
  [Parameter(Mandatory=$true)][string]$Action,
  [int]$X = 0, [int]$Y = 0,
  [string]$Out = ""
)
$cs = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class KdTool {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId2(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  public struct RECT { public int L, T, R, B; }
  public const uint DOWN = 0x0002, UP = 0x0004;

  public static IntPtr Find() {
    IntPtr best = IntPtr.Zero;
    int bestArea = 0;
    EnumWindows((h, l) => {
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      string t = sb.ToString();
      if (!t.Contains("金蝶")) return true;
      RECT r; GetWindowRect(h, out r);
      int area = (r.R - r.L) * (r.B - r.T);
      if (area > bestArea) { bestArea = area; best = h; }
      return true;
    }, IntPtr.Zero);
    return best;
  }

  public static bool Ensure(IntPtr h) {
    // 只「最小化 → 还原」，绝不改显示状态（以前无条件 ShowWindow(5) + (3)，
    // 等于把人的窗口强制最大化；原来的最大化/普通状态应该原样留着）。
    bool wasZoomed = IsZoomed(h);
    if (IsIconic(h)) { ShowWindow(h, 9); System.Threading.Thread.Sleep(250); }
    System.Threading.Thread.Sleep(100);
    uint pid; uint tid = GetWindowThreadProcessId(h, out pid);
    uint cur = GetCurrentThreadId();
    AttachThreadInput(cur, tid, true);
    SetForegroundWindow(h);
    AttachThreadInput(cur, tid, false);
    System.Threading.Thread.Sleep(400);
    // 自证：进来时是最大化，走的时候还得是（万一中间被谁还原了，补回来并如实返回 false 之外的说明）
    if (wasZoomed && !IsZoomed(h)) { ShowWindow(h, 3); System.Threading.Thread.Sleep(200); }
    return IsWindowVisible(h) && GetForegroundWindow() == h;
  }
  public static string State(IntPtr h) {
    return string.Format("zoomed={0} iconic={1}", IsZoomed(h), IsIconic(h));
  }
}
'@
Add-Type -TypeDefinition $cs
[void][KdTool]::SetProcessDPIAware()
$h = [KdTool]::Find()
if ($h -eq [IntPtr]::Zero) { Write-Output "NO_WINDOW"; exit 2 }
$vis = [KdTool]::Ensure($h)
$r = New-Object KdTool+RECT
[void][KdTool]::GetWindowRect($h, [ref]$r)
Write-Output ("hwnd={0} visible={1} {2} rect={3},{4} {5}x{6}" -f $h, $vis, [KdTool]::State($h), $r.L, $r.T, ($r.R - $r.L), ($r.B - $r.T))

switch ($Action) {
  "ensure" { }
  "click" {
    [void][KdTool]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 120
    [void][KdTool]::mouse_event([KdTool]::DOWN, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 45
    [void][KdTool]::mouse_event([KdTool]::UP, 0, 0, 0, [IntPtr]::Zero)
    Write-Output ("CLICK {0},{1}" -f $X, $Y)
  }
  "shot" {
    Add-Type -AssemblyName System.Drawing
    $w = $r.R - $r.L; $ht = $r.B - $r.T
    $bmp = New-Object System.Drawing.Bitmap($w, $ht)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $g.GetHdc()
    [void][KdTool]::PrintWindow($h, $hdc, 2)
    $g.ReleaseHdc($hdc); $g.Dispose()
    if (-not $Out) { $Out = Join-Path $env:TEMP ("kd-{0}.png" -f (Get-Date -Format "HHmmss")) }
    $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Write-Output ("SHOT {0} {1}x{2}" -f $Out, $w, $ht)
  }
}
