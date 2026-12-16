# window-front.ps1 — 把浏览器窗口提到前台并复核（见行 0.67.0）
#
# 为什么单开一份：`overlay.ps1` / `windows-uia.ps1` 都常驻在提示层那条链上，浏览器通道不该为了「抬窗口」
# 去抢那条进程；这里只做一件事：找到浏览器主窗口 → 需要时还原 → SetForegroundWindow → 用 GetForegroundWindow
# 复核。复核不过就如实回 ok:false，绝不假装抬上来了（引擎据此拒绝对不可见的窗口动手）。
#
# 协议：常驻进程，stdin 每行一条 JSON（{"id":1,"op":"front","pid":1234}），stdout 每行一条 JSON 回执。
#   op=front      {pid?, title?, profile?, anyWindow?, guard?, waitMs?, quietMs?, force?} → 抬到前台并复核
#   op=find       {pid?, title?, anyWindow?}  → 只找 hwnd，不动窗口（诊断用）
#   op=alive      {pid}                    → 这个 pid 还在吗（resume 时校验 pid 文件没陈旧）
#   op=pidOf      {profile}               → 按 --user-data-dir 找 Edge/Chrome 进程（接管场景兜底）
#   op=foreground {}                       → 当前前台窗口（谁、哪个 pid、标题）
#   op=quit       {}                       → 退出
#
# `anyWindow:true`（0.95.0）= 不限浏览器窗口类名，按标题 / pid 抬任意顶层窗口（台架与排障用；
# 浏览器通道自己从不传它 —— 它只该抬浏览器）。`guard/force` 是打字守卫，见下面 'front' 里那段。
#
# 存盘必须是 UTF-8 带 BOM：powershell.exe 5.1 读不带 BOM 的文件会按 ANSI 解，注释里的中文就成乱码。
param([switch]$Persistent)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

$script = @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class SeeActFront {
  delegate bool EnumProc(IntPtr h, IntPtr l);

  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr h, bool altTab);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int val, int size);

  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("kernel32.dll")] static extern uint GetTickCount();

  /** 最后一次键鼠输入的系统 tick（0 = 取不到）。 */
  public static uint LastInputTick() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    info.dwTime = 0;
    if (!GetLastInputInfo(ref info)) return 0;
    return info.dwTime;
  }

  /** 人已经多久没碰键鼠了；-1 = 取不到（别据此拦人）。 */
  public static long UserIdleMs() {
    uint last = LastInputTick();
    if (last == 0) return -1;
    return (long)(uint)(GetTickCount() - last);
  }

  const uint GW_OWNER = 4;

  public static string Title(IntPtr h) {
    if (h == IntPtr.Zero) return "";
    int n = GetWindowTextLength(h);
    if (n <= 0) return "";
    StringBuilder sb = new StringBuilder(n + 2);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }

  public static string ClassName(IntPtr h) {
    if (h == IntPtr.Zero) return "";
    StringBuilder sb = new StringBuilder(256);
    GetClassName(h, sb, sb.Capacity);
    return sb.ToString();
  }

  public static uint PidOf(IntPtr h) {
    uint p = 0;
    if (h == IntPtr.Zero) return 0;
    GetWindowThreadProcessId(h, out p);
    return p;
  }

  public static IntPtr Foreground() {
    return GetForegroundWindow();
  }

  /** 在别的虚拟桌面上（cloaked）的窗口「可见」但人看不到，如实报出来。 */
  public static bool Cloaked(IntPtr h) {
    try {
      int v = 0;
      if (DwmGetWindowAttribute(h, 14, out v, sizeof(int)) != 0) return false;
      return v != 0;
    } catch (Exception) {
      return false;
    }
  }

  static bool IsMainWindow(IntPtr h, bool any) {
    if (!IsWindowVisible(h)) return false;
    if (GetWindow(h, GW_OWNER) != IntPtr.Zero) return false; // 只认顶层、无主的窗口
    if (GetWindowTextLength(h) < 1) return false;
    if (any) return true; // 0.95.0：排障/台架用 —— 不限浏览器类名（默认仍只认 Edge/Chrome/Firefox）
    string cls = ClassName(h);
    if (cls.IndexOf("Chrome_WidgetWin", StringComparison.Ordinal) >= 0) return true;
    if (cls.IndexOf("MozillaWindowClass", StringComparison.Ordinal) >= 0) return true;
    return false;
  }

  public static IntPtr FindByPid(uint pid) {
    return FindByPid(pid, false);
  }

  public static IntPtr FindByPid(uint pid, bool any) {
    IntPtr best = IntPtr.Zero;
    int bestLen = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (PidOf(h) != pid) return true;
      if (!IsMainWindow(h, any)) return true;
      int len = GetWindowTextLength(h);
      if (len > bestLen) { bestLen = len; best = h; }
      return true;
    }, IntPtr.Zero);
    return best;
  }

  public static IntPtr FindByTitle(string needle) {
    return FindByTitle(needle, false);
  }

  public static IntPtr FindByTitle(string needle, bool any) {
    if (needle == null || needle.Length == 0) return IntPtr.Zero;
    string want = needle.Trim().ToLowerInvariant();
    IntPtr hit = IntPtr.Zero;
    int hitLen = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!IsMainWindow(h, any)) return true;
      string t = Title(h);
      if (t.Length == 0) return true;
      if (t.ToLowerInvariant().IndexOf(want, StringComparison.Ordinal) < 0) return true;
      // 标题短的那个更像主窗口（「页面标题 - Microsoft Edge」），长的可能是「…和另外 2 个页面」
      if (hit == IntPtr.Zero || t.Length < hitLen) { hit = h; hitLen = t.Length; }
      return true;
    }, IntPtr.Zero);
    return hit;
  }

  /** 0 = 没这个窗口；1 = 刚抬上来；2 = 本来就在前台；-1 = 抬了但复核仍不是前台。 */
  public static int Raise(IntPtr h, out bool restored) {
    restored = false;
    if (h == IntPtr.Zero || !IsWindow(h)) return 0;
    IntPtr fg = GetForegroundWindow();
    if (fg == h) return 2;
    if (IsIconic(h)) {
      ShowWindow(h, 9); // SW_RESTORE
      restored = true;
      System.Threading.Thread.Sleep(80);
    }
    if (SetForegroundWindow(h)) {
      System.Threading.Thread.Sleep(60);
      if (GetForegroundWindow() == h) return 1;
    }
    // 前台锁：Windows 只让「前台进程 / 刚收过输入的进程」抢前台。退路两条 ——
    // SwitchToThisWindow（任务栏那套），再不行就 AttachThreadInput 挂到当前前台线程上 + 按一下 Alt 骗过判定。
    try { SwitchToThisWindow(h, false); } catch (Exception) { }
    System.Threading.Thread.Sleep(60);
    if (GetForegroundWindow() == h) return 1;

    IntPtr top = GetForegroundWindow();
    uint topThread = top == IntPtr.Zero ? 0 : GetWindowThreadProcessId(top, IntPtr.Zero);
    uint me = GetCurrentThreadId();
    bool attached = false;
    try {
      if (topThread != 0 && topThread != me) attached = AttachThreadInput(me, topThread, true);
      keybd_event(0x12, 0, 0, UIntPtr.Zero); // Alt down
      keybd_event(0x12, 0, 2, UIntPtr.Zero); // Alt up
      BringWindowToTop(h);
      SetForegroundWindow(h);
    } finally {
      if (attached) { AttachThreadInput(me, topThread, false); }
    }
    System.Threading.Thread.Sleep(80);
    return GetForegroundWindow() == h ? 1 : -1;
  }
}
'@

if (-not ('SeeActFront' -as [type])) {
  Add-Type -TypeDefinition $script -Language CSharp
}

function Reply($payload) {
  $text = $payload | ConvertTo-Json -Compress -Depth 6
  [Console]::Out.WriteLine($text)
  [Console]::Out.Flush()
}

function Get-ProcessNameOf($procId) {
  if (-not $procId) { return '' }
  try {
    $p = [System.Diagnostics.Process]::GetProcessById([int]$procId)
    return $p.ProcessName
  } catch {
    return ''
  }
}

function Get-PidByProfile([string]$profile) {
  if (-not $profile) { return 0 }
  try {
    $procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" -ErrorAction Stop
  } catch {
    return 0
  }
  $want = $profile.TrimEnd('\')
  foreach ($p in $procs) {
    $cmd = [string]$p.CommandLine
    if (-not $cmd) { continue }
    if ($cmd.IndexOf($want, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
      return [int64]$p.ProcessId
    }
  }
  return 0
}

function Find-BrowserWindow($procId, $title, [switch]$Any) {
  if ($procId -and [int64]$procId -gt 0) {
    $h = [SeeActFront]::FindByPid([uint32]$procId, $Any.IsPresent)
    if ($h -ne [IntPtr]::Zero) { return $h }
  }
  if ($title) {
    $h = [SeeActFront]::FindByTitle([string]$title, $Any.IsPresent)
    if ($h -ne [IntPtr]::Zero) { return $h }
  }
  return [IntPtr]::Zero
}

function Explain-Miss($procId, $title) {
  if ($procId -and [int64]$procId -gt 0) {
    $alive = $false
    try { $alive = $null -ne [System.Diagnostics.Process]::GetProcessById([int]$procId) } catch { $alive = $false }
    if (-not $alive) { return "pid $procId 已经不在了（浏览器被关过？）" }
    return "pid $procId 没有可见的浏览器主窗口（被最小化到托盘 / 窗口被隐藏 / 只剩后台进程）"
  }
  if ($title) { return "没找到标题含「$title」的浏览器窗口（页面可能还停在别的标签，或浏览器最小化了）" }
  return '拿不到浏览器 pid，也没有可匹配的页面标题'
}

function Invoke-Op($req) {
  $id = $req.id
  $op = [string]$req.op
  switch ($op) {
    'front' {
      $procId = $req.pid
      $title = $req.title
      $any = [bool]$req.anyWindow
      if ((-not $procId) -and $req.profile) { $procId = Get-PidByProfile([string]$req.profile) }
      $h = Find-BrowserWindow $procId $title -Any:$any
      if ($h -eq [IntPtr]::Zero) {
        Reply @{ id = $id; ok = $false; hwnd = 0; pid = [int64]($procId); error = (Explain-Miss $procId $title); profile = [string]$req.profile }
        return $true
      }
      # 打字守卫（0.95.0）：人正在输入时不抬窗。已经在前台就不过守卫 —— 抬窗本来就是空操作，
      # 而 Raise 的 Alt 技巧会写一次自己的输入 tick，连续动作的第二次不能被它误判成「人在打字」。
      $already = ([SeeActFront]::Foreground() -eq $h)
      if (-not $already -and [bool]$req.guard -and -not [bool]$req.force) {
        $quiet = [int]$req.quietMs
        if ($quiet -lt 200) { $quiet = 200 }
        $wait = [int]$req.waitMs
        if ($wait -lt 0) { $wait = 0 }
        $idle = [SeeActFront]::UserIdleMs()
        if ($idle -ge 0 -and $idle -lt $quiet) {
          $deadline = [DateTime]::UtcNow.AddMilliseconds($wait)
          while ($true) {
            Start-Sleep -Milliseconds 100
            $idle = [SeeActFront]::UserIdleMs()
            if ($idle -lt 0 -or $idle -ge $quiet) { break }
            if ([DateTime]::UtcNow -ge $deadline) {
              Reply @{
                id = $id
                ok = $false
                hwnd = [int64]$h
                pid = [int64]([SeeActFront]::PidOf($h))
                title = [SeeActFront]::Title($h)
                code = 'USER_TYPING'
                error = ("USER_TYPING: 你正在输入（最后一次键鼠在 {0} ms 前）—— 浏览器这一步**没有抬窗、也没有点任何东西**。停手约 1 秒再试；确实要现在抬，加 force:true。" -f $idle)
              }
              return $true
            }
          }
        }
      }
      $restored = $false
      $code = [SeeActFront]::Raise($h, [ref]$restored)
      $ok = ($code -eq 1) -or ($code -eq 2)
      $hint = ''
      if (-not $ok) { $hint = '窗口找到了但没抢到前台（可能被锁屏 / 前台锁 / 别的进程一直占着焦点）：解锁屏幕、把浏览器点一下，或重试一次' }
      $reply = @{
        id = $id
        ok = $ok
        hwnd = [int64]$h
        pid = [int64]([SeeActFront]::PidOf($h))
        title = [SeeActFront]::Title($h)
        already = ($code -eq 2)
        restored = $restored
        cloaked = [SeeActFront]::Cloaked($h)
        error = $(if ($ok) { '' } else { $hint })
      }
      Reply $reply
    }
    'find' {
      $h = Find-BrowserWindow $req.pid $req.title -Any:([bool]$req.anyWindow)
      Reply @{
        id = $id
        ok = ($h -ne [IntPtr]::Zero)
        hwnd = [int64]$h
        pid = [int64]([SeeActFront]::PidOf($h))
        title = [SeeActFront]::Title($h)
      }
    }
    'alive' {
      $alive = $false
      try { $alive = $null -ne [System.Diagnostics.Process]::GetProcessById([int]$req.pid) } catch { $alive = $false }
      Reply @{ id = $id; ok = $true; alive = $alive; pid = [int64]$req.pid }
    }
    'pidOf' {
      $found = Get-PidByProfile([string]$req.profile)
      Reply @{ id = $id; ok = ($found -gt 0); pid = [int64]$found; profile = [string]$req.profile }
    }
    'foreground' {
      $h = [SeeActFront]::Foreground()
      Reply @{
        id = $id
        ok = ($h -ne [IntPtr]::Zero)
        hwnd = [int64]$h
        pid = [int64]([SeeActFront]::PidOf($h))
        title = [SeeActFront]::Title($h)
        process = (Get-ProcessNameOf ([SeeActFront]::PidOf($h)))
      }
    }
    'quit' {
      Reply @{ id = $id; ok = $true }
      return $false
    }
    default {
      Reply @{ id = $id; ok = $false; error = "不认识的操作：$op" }
    }
  }
  return $true
}

# 说明：Invoke-Op 必须**显式** return $true —— 函数没有返回值时 $keep 是 $null，
# 主循环会把它当成 quit 直接收掉进程（真机上踩过：一次「没找到窗口」之后桥就退了）。

# 单发：`powershell -File window-front.ps1 -Persistent` 之外的用法（手工诊断一条就走）。
if (-not $Persistent) {
  $line = [Console]::In.ReadLine()
  if ($line) {
    $req = ConvertFrom-Json $line
    Invoke-Op $req | Out-Null
  }
  exit 0
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }
  $req = $null
  try {
    $req = ConvertFrom-Json $line
  } catch {
    Reply @{ id = 0; ok = $false; error = '请求不是合法 JSON' }
    continue
  }
  try {
    $keep = Invoke-Op $req
    if (-not $keep) { break }
  } catch {
    Reply @{ id = $req.id; ok = $false; error = $_.Exception.Message }
  }
}
