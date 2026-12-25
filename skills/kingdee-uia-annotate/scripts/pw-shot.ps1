# 用 PrintWindow 抓指定标题的窗口（可抓被遮挡/非前台窗口，不影响前台操作）
param(
  [string]$Title = "金蝶云星空",
  [string]$Out = "",
  [int]$MinWidth = 800
)
$cs = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class PwWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public struct RECT { public int L, T, R, B; }
  public static List<IntPtr> Find(string title, int minw) {
    var res = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      if (sb.ToString().Contains(title)) {
        RECT r; GetWindowRect(h, out r);
        if (r.R - r.L >= minw) res.Add(h);
      }
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
'@
Add-Type -TypeDefinition $cs
[void][PwWin]::SetProcessDPIAware()
Add-Type -AssemblyName System.Drawing
$hs = [PwWin]::Find($Title, $MinWidth)
Write-Output ("found {0}" -f $hs.Count)
if ($hs.Count -eq 0) { exit 2 }
$h = $hs[0]
$r = New-Object PwWin+RECT
[void][PwWin]::GetWindowRect($h, [ref]$r)
$w = $r.R - $r.L; $ht = $r.B - $r.T
$bmp = New-Object System.Drawing.Bitmap($w, $ht)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [PwWin]::PrintWindow($h, $hdc, 2)   # PW_RENDERFULLCONTENT
$g.ReleaseHdc($hdc); $g.Dispose()
if (-not $Out) { $Out = Join-Path $env:TEMP ("pw-{0}.png" -f (Get-Date -Format "HHmmss")) }
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output ("SAVED {0} {1}x{2} ok={3} hwnd={4}" -f $Out, $w, $ht, $ok, $h)
