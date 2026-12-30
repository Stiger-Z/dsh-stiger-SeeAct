# 找到「金蝶云星空」顶层窗口 → 还原 + 最大化 + 置前（不依赖 MainWindowTitle）
$cs = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class KdWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public struct RECT { public int L, T, R, B; }
  public static List<IntPtr> Find(string title) {
    var res = new List<IntPtr>();
    EnumWindows((h, l) => {
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      if (sb.ToString().Contains(title)) res.Add(h);
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
'@
Add-Type -TypeDefinition $cs
[void][KdWin]::SetProcessDPIAware()
$hs = [KdWin]::Find("金蝶云星空")
Write-Output ("found {0} windows" -f $hs.Count)
foreach ($h in $hs) {
  $r = New-Object KdWin+RECT
  [void][KdWin]::GetWindowRect($h, [ref]$r)
  $w = $r.R - $r.L; $ht = $r.B - $r.T
  if ($w -lt 800 -or $ht -lt 500) { continue }
  [void][KdWin]::ShowWindow($h, 9)    # SW_RESTORE
  Start-Sleep -Milliseconds 250
  [void][KdWin]::ShowWindow($h, 3)    # SW_MAXIMIZE
  Start-Sleep -Milliseconds 300
  [void][KdWin]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 300
  [void][KdWin]::GetWindowRect($h, [ref]$r)
  Write-Output ("ACTIVE hwnd={0} rect={1},{2} {3}x{4}" -f $h, $r.L, $r.T, ($r.R - $r.L), ($r.B - $r.T))
  break
}
