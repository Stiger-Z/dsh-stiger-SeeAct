param(
  [Parameter(Mandatory = $false)]
  [string]$Action,
  [switch]$Persistent
)

$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$script:BackendStartupWatch = [System.Diagnostics.Stopwatch]::StartNew()
$script:BackendStage = 'start'
function Write-BackendStage {
  param([string]$Stage)
  $script:BackendStage = $Stage
  if ([string]$env:WCU_BACKEND_TRACE -eq '1') {
    [Console]::Error.WriteLine(('stage={0} elapsedMs={1}' -f $Stage, $script:BackendStartupWatch.ElapsedMilliseconds))
  }
}

# ============================================================================
# Win Computer Use — Windows desktop engine for the dsh-computer-use-win MCP server
#
# Modes:
#   -One-shot:  windows-uia.ps1 -Action <name>        (args: JSON on stdin)
#   -Persistent: windows-uia.ps1 -Persistent          (args: JSON lines on stdin,
#                one JSON line response per line on stdout; keeps the process
#                alive so repeated actions skip PowerShell startup, assembly
#                loading and C# compilation)
# ============================================================================

function Write-JsonLine {
  param([object]$Value)
  $Value | ConvertTo-Json -Depth 50 -Compress
}

function Get-InputObject {
  $raw = [Console]::In.ReadToEnd()
  if ([string]::IsNullOrWhiteSpace($raw)) {
    return [pscustomobject]@{}
  }
  return $raw | ConvertFrom-Json
}

function Get-Prop {
  param([object]$Object, [string]$Name, [object]$Default = $null)
  if ($null -eq $Object) { return $Default }
  if ($Object -is [System.Collections.IDictionary]) {
    if ($Object.Contains($Name) -and $null -ne $Object[$Name]) { return $Object[$Name] }
    return $Default
  }
  $prop = $Object.PSObject.Properties[$Name]
  if ($null -eq $prop) { return $Default }
  if ($null -eq $prop.Value) { return $Default }
  return $prop.Value
}

function Get-ViewMode {
  param([object]$InputObject, [string]$Default = "control")
  $mode = ("" + (Get-Prop $InputObject "viewMode" $Default)).Trim().ToLowerInvariant()
  switch ($mode) {
      "raw" { return "raw" }
      "control" { return "control" }
      "content" { return "content" }
      default { throw "viewMode must be one of: raw, control, content." }
  }
}

function Get-DetailLevel {
  param([object]$InputObject, [string]$Default = "compact")
  $level = ("" + (Get-Prop $InputObject "detailLevel" $Default)).Trim().ToLowerInvariant()
  switch ($level) {
      "compact" { return "compact" }
      "full" { return "full" }
      default { throw "detailLevel must be one of: compact, full." }
  }
}

function Get-ViewCondition {
  param([string]$ViewMode = "control", [bool]$IncludeOffscreen = $false)
  $condition = switch ($ViewMode) {
      "raw" { [System.Windows.Automation.Automation]::RawViewCondition }
      "content" { [System.Windows.Automation.Automation]::ContentViewCondition }
      default { [System.Windows.Automation.Automation]::ControlViewCondition }
  }
  if ($null -eq $condition) {
    $condition = [System.Windows.Automation.Condition]::TrueCondition
  }
  if (-not $IncludeOffscreen) {
    $visible = New-Object System.Windows.Automation.PropertyCondition -ArgumentList ([System.Windows.Automation.AutomationElement]::IsOffscreenProperty), $false
    $condition = New-Object System.Windows.Automation.AndCondition -ArgumentList $condition, $visible
  }
  return $condition
}

# ----------------------------------------------------------------------------
# Native P/Invoke surface. Compiled once to a cached DLL (keyed by a hash of
# this source) so restarted processes skip the ~hundreds-of-ms C# compile.
# ----------------------------------------------------------------------------
$script:WcuCs = @'
using System;
using System.Runtime.InteropServices;

public static class WindowsComputerUseNative {
  private static System.Threading.EventWaitHandle cancellation;
  private static System.Diagnostics.Process stopListener;
  public static void SetStopListener(int processId) {
    if (processId <= 0) return;
    if (stopListener == null || stopListener.Id != processId) {
      if (stopListener != null) stopListener.Dispose();
      stopListener = System.Diagnostics.Process.GetProcessById(processId);
    }
  }
  public static void ThrowIfCancelled() {
    string name = Environment.GetEnvironmentVariable("WCU_CANCEL_EVENT");
    if (String.IsNullOrEmpty(name)) return;
    if (stopListener != null && stopListener.HasExited) throw new OperationCanceledException("COMPUTER_USE_STOP_LISTENER_UNAVAILABLE");
    if (cancellation == null) {
      try { cancellation = System.Threading.EventWaitHandle.OpenExisting(name); }
      catch (System.Threading.WaitHandleCannotBeOpenedException) { throw new OperationCanceledException("COMPUTER_USE_STOP_LISTENER_UNAVAILABLE"); }
    }
    if (cancellation.WaitOne(0)) throw new OperationCanceledException("COMPUTER_USE_STOPPED_BY_USER");
  }
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  public static extern bool SetCursorPos(int X, int Y);

  public const int MOUSEEVENTF_MOVE = 0x0001;
  public const int MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const int MOUSEEVENTF_LEFTUP = 0x0004;
  public const int MOUSEEVENTF_RIGHTDOWN = 0x0008;
  public const int MOUSEEVENTF_RIGHTUP = 0x0010;
  public const int MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  public const int MOUSEEVENTF_MIDDLEUP = 0x0040;
  public const int MOUSEEVENTF_WHEEL = 0x0800;
  public const int MOUSEEVENTF_HWHEEL = 0x01000;

  // SM_XVIRTUALSCREEN / SM_YVIRTUALSCREEN / SM_CXVIRTUALSCREEN / SM_CYVIRTUALSCREEN
  [DllImport("user32.dll")]
  public static extern int GetSystemMetrics(int nIndex);

  // The backend host (powershell.exe 5.1) is DPI-UNAWARE, so GetSystemMetrics and
  // SystemInformation.VirtualScreen report VIRTUALIZED pixels: on this machine a
  // 2160x1440 screen at 112.5% scaling is reported as 1920x1080, and using that as
  // "physical" scales every screenshot coordinate by 12.5% wrongly. UIA element
  // rects and SetCursorPos stay in real pixels, so the reported size must too.
  // GetDpiForSystem (Win10 1607+) returns the real system DPI in ANY awareness
  // context; physical = virtualized metric * dpi / 96.
  [DllImport("user32.dll")]
  public static extern uint GetDpiForSystem();
  // 目标窗口所在的 DPI（Win10 1607+）：窗口可能被拖到另一块不同缩放的显示器上，
  // 这时 GetDpiForSystem 给的是「主屏」的 DPI，按它换算会把窗口算大/算小一整圈。
  [DllImport("user32.dll")]
  public static extern uint GetDpiForWindow(IntPtr hWnd);

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public INPUTUNION U;
  }
  [DllImport("user32.dll")]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  // Every event we synthesize carries this tag in dwExtraInfo. The low-level
  // input hook (SeeActInputWatch) reads it back and treats a tagged event as
  // OURS, never as the human's -- the typing guard needs that to stop counting
  // its own clicks as "someone is typing". A magic value, not 0: some apps use 0
  // as their own tag, and the low-level hook reports dwExtraInfo verbatim.
  public const long InjectedTag = 0x53454143; // 'SEAC'
  public static readonly IntPtr InjectedTagPtr = new IntPtr(InjectedTag);

  // keybd_event with our tag (same purpose as InjectedTagPtr for SendInput).
  public static void SendTaggedKey(byte vk, uint flags) {
    keybd_event(vk, 0, flags, new UIntPtr(unchecked((uint)InjectedTag)));
  }

  // Send a button or wheel event at the CURRENT pointer position. Movement is
  // done with SetCursorPos (raw screen coords, matching the UIA/screenshot
  // space), not with MOUSEEVENTF_ABSOLUTE: on multi-monitor / high-DPI setups
  // the ABSOLUTE 0..65535 normalization against SM_CXVIRTUALSCREEN silently
  // mis-maps (observed: X exactly halved), so we never position via SendInput.
  public static uint SendMouseEvent(int x, int y, uint flags, int data) {
    MOUSEINPUT mi = new MOUSEINPUT();
    mi.dx = 0; mi.dy = 0; mi.mouseData = (uint)data;
    mi.dwFlags = flags; // button/wheel only; caller positioned via SetCursorPos
    mi.time = 0; mi.dwExtraInfo = InjectedTagPtr;
    INPUT[] inputs = new INPUT[1];
    inputs[0].type = 0; // INPUT_MOUSE
    inputs[0].U.mi = mi;
    return SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public const uint KEYEVENTF_UNICODE = 0x0004;

  // Synthesize the text as Unicode key events (KEYEVENTF_UNICODE). No clipboard
  // is touched, so this also works on password fields and other controls that
  // reject paste. The target control must be foreground + focused. Returns
  // false if any input event was dropped (queue full).
  //
  // One character at a time with a ~2 ms gap: modern input stacks (WinUI 3 /
  // XAML islands, some Electron shells) coalesce a batch of KEYEVENTF_UNICODE
  // events and silently keep only the first one or two. Measured on Windows 11
  // Notepad (WinUI 3): "abcdef" in one batch -> "ab"; 13 mixed chars -> "发".
  // Per-character SendInput calls with this gap land all of them.
  public static bool SendUnicodeText(string text) {
    if (string.IsNullOrEmpty(text)) return true;
    int size = Marshal.SizeOf(typeof(INPUT));
    foreach (char ch in text) {
      var pair = new INPUT[2];
      // press
      pair[0].type = 1; // INPUT_KEYBOARD
      pair[0].U.ki.wVk = 0;
      pair[0].U.ki.wScan = ch;
      pair[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
      pair[0].U.ki.time = 0;
      pair[0].U.ki.dwExtraInfo = InjectedTagPtr;
      // release
      pair[1].type = 1;
      pair[1].U.ki.wVk = 0;
      pair[1].U.ki.wScan = 0;
      pair[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
      pair[1].U.ki.time = 0;
      pair[1].U.ki.dwExtraInfo = InjectedTagPtr;
      ThrowIfCancelled();
      if (SendInput(2, pair, size) != 2) return false;
      System.Threading.Thread.Sleep(2);
    }
    return true;
  }

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

  [DllImport("user32.dll")]
  public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

  [DllImport("user32.dll")]
  public static extern bool ReleaseCapture();


  public delegate bool EnumWindowsCallback(IntPtr hwnd, IntPtr data);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsCallback callback, IntPtr data);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder text, int count);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder text, int count);
  public static IntPtr[] TopLevelWindows() {
    var result = new System.Collections.Generic.List<IntPtr>();
    EnumWindows(delegate(IntPtr hwnd, IntPtr data) { result.Add(hwnd); return true; }, IntPtr.Zero);
    return result.ToArray();
  }

  // Desktop identity (2026-12-23): which desktop is receiving input right now vs.
  // the desktop this process runs on. They differ while the workstation is locked,
  // a UAC/secure prompt is up, or this console session is not the active one --
  // that is the only condition under which GetForegroundWindow() is NULL and both
  // SetForegroundWindow paths fail while the target window is still responsive.
  [DllImport("user32.dll", SetLastError=true)]
  public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern IntPtr GetThreadDesktop(uint dwThreadId);
  [DllImport("user32.dll", SetLastError=true)]
  public static extern bool CloseDesktop(IntPtr hDesktop);
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, System.Text.StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
  public static string DesktopNameOf(IntPtr hDesktop) {
    if (hDesktop == IntPtr.Zero) return "";
    var sb = new System.Text.StringBuilder(256);
    uint needed = 0;
    if (!GetUserObjectInformation(hDesktop, 2, sb, 512, out needed)) return "";
    return sb.ToString();
  }
  public static string InputDesktopName() {
    IntPtr h = OpenInputDesktop(0, false, 0x0001);
    if (h == IntPtr.Zero) return "!" + Marshal.GetLastWin32Error();
    string n = DesktopNameOf(h);
    CloseDesktop(h);
    return n;
  }
  public static string ThreadDesktopName() {
    return DesktopNameOf(GetThreadDesktop(GetCurrentThreadId()));
  }

  // Chromium hosts (Electron, Chrome/Edge, CEF, WebView2) draw each page in a
  // Chrome_RenderWidgetHostHWND child window, possibly owned by another process.
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsCallback callback, IntPtr data);
  public static IntPtr[] ChromiumRenderers(IntPtr window, int max) {
    var result = new System.Collections.Generic.List<IntPtr>();
    var name = new System.Text.StringBuilder(64);
    EnumChildWindows(window, delegate(IntPtr hwnd, IntPtr data) {
      name.Length = 0;
      GetClassName(hwnd, name, name.Capacity);
      if (name.ToString() == "Chrome_RenderWidgetHostHWND" && IsWindowVisible(hwnd)) result.Add(hwnd);
      return result.Count < max;
    }, IntPtr.Zero);
    return result.ToArray();
  }

  [DllImport("user32.dll", SetLastError=true)]
  public static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, UIntPtr wParam,
    IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
  public static bool IsResponsive(IntPtr hwnd) {
    UIntPtr result;
    // WM_NULL, SMTO_BLOCK | SMTO_ABORTIFHUNG. Never enter the UIA provider here.
    return IsWindow(hwnd) && SendMessageTimeout(hwnd, 0, UIntPtr.Zero,
      IntPtr.Zero, 3, 200, out result) != IntPtr.Zero;
  }

  public const byte VK_MENU = 0x12;
  public const uint KEYEVENTF_KEYUP = 0x0002;

  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();

  [DllImport("user32.dll")]
  public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int left; public int top; public int right; public int bottom; }

  // DWMWA_EXTENDED_FRAME_BOUNDS = 9: the real window rect without the invisible
  // drop-shadow margin DWM adds to GetWindowRect.
  [DllImport("dwmapi.dll")]
  public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT value, int size);

  // PW_RENDERFULLCONTENT = 2: asks DirectComposition-backed windows to render.
  [DllImport("user32.dll")]
  public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint nFlags);

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int x; public int y; }
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  // 2026-12-02：后台投递要能落到「点下那个子控件」。顶层窗口的 WndProc 通常**不替子控件转发**
  // 鼠标消息 —— user32 只在真实鼠标消息进来时做命中分发，PostMessage 绕过那一步，于是父窗口收到了
  // 却什么也不做（老 WinForms / 对话框「点了没反应」就是这个）。参数是 **client 坐标**，
  // flags 用 CWP_SKIPINVISIBLE(0x1) | CWP_SKIPDISABLED(0x2)，与独立输入插件的 ChildAt 同口径。
  [DllImport("user32.dll")] public static extern IntPtr ChildWindowFromPointEx(IntPtr hWnd, POINT pt, uint flags);
  [DllImport("user32.dll")]
  public static extern bool GetCursorPos(out POINT p);

  // 0.41.0 录制器：只看不点。GetAsyncKeyState 高位 = 现在还按着，低位 = 上次问过之后按下过。
  // 用它抓人的点击瞬间，比「焦点变了就当点过」准（按钮/菜单项常常不抢键盘焦点）。
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);

  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  // 取/放窗口的「放置」（含还原矩形与 showCmd）：show 的还原回退与最小化窗口的尺寸判定要用它；
  // 只记 GetWindowRect 不够：最大化/最小化的窗口在还原态与当前矩形是两回事。
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);
  [DllImport("user32.dll")] public static extern bool SetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);
  [StructLayout(LayoutKind.Sequential)]
  public struct WINDOWPLACEMENT {
    public uint length;
    public uint flags;
    public uint showCmd;
    public POINT ptMinPosition;
    public POINT ptMaxPosition;
    public RECT rcNormalPosition;
  }
  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOZORDER = 0x0004;
  public const uint SWP_NOACTIVATE = 0x0010;
  public const uint SWP_NOSENDCHANGING = 0x0400;

  // ---- background (message-queue) input path ----
  // PostMessage delivers to the target window's message queue WITHOUT touching
  // the system input queue: the user's foreground stays untouched. Classic
  // Win32/Edit controls honor these; Chromium/Electron/UWP content often drops
  // them (that is the documented 'background_unavailable' case).
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);

  [DllImport("user32.dll")]
  public static extern short VkKeyScanW(char ch);

  // WM_* message ids
  public const uint WM_MOUSEMOVE = 0x0200;
  public const uint WM_LBUTTONDOWN = 0x0201;
  public const uint WM_LBUTTONUP = 0x0202;
  public const uint WM_LBUTTONDBLCLK = 0x0203;
  public const uint WM_RBUTTONDOWN = 0x0204;
  public const uint WM_RBUTTONUP = 0x0205;
  public const uint WM_MBUTTONDOWN = 0x0207;
  public const uint WM_MBUTTONUP = 0x0208;
  public const uint WM_CHAR = 0x0102;
  public const uint WM_KEYDOWN = 0x0100;
  public const uint WM_KEYUP = 0x0101;
  public const uint WM_CLOSE = 0x0010;
  // MK_* mouse key state words (wParam for mouse messages)
  public const int MK_LBUTTON = 0x0001;
  public const int MK_RBUTTON = 0x0002;
  public const int MK_MBUTTON = 0x0010;

  // Pack client-area x/y into the LPARAM for mouse messages.
  public static IntPtr MakeLParam(int x, int y) {
    return new IntPtr((y & 0xFFFF) << 16 | (x & 0xFFFF));
  }

  // ---- less takeover: give the foreground and the pointer back ----
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);
  [StructLayout(LayoutKind.Sequential)]
  public struct GUITHREADINFO { public int cbSize; public uint flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret; }
  [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO info);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg, IntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
  public const uint BM_CLICK = 0x00F5, EM_SETSEL = 0x00B1, EM_REPLACESEL = 0x00C2;
  public const uint WM_GETTEXTLENGTH = 0x000E, WM_HSCROLL = 0x0114, WM_VSCROLL = 0x0115;

  // The window with the keyboard focus in hwnd's thread. Each thread keeps its
  // own focus, also while its windows are in the background (zero when none).
  public static IntPtr FocusedWindow(IntPtr hwnd) {
    uint pid; uint thread = GetWindowThreadProcessId(hwnd, out pid);
    if (thread == 0) return IntPtr.Zero;
    var info = new GUITHREADINFO(); info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
    return GetGUIThreadInfo(thread, ref info) ? info.hwndFocus : IntPtr.Zero;
  }

  // A menu, a system menu or a popup menu is open in the window's thread
  // (GUI_INMENUMODE | GUI_SYSTEMMENUMODE | GUI_POPUPMENUMODE).
  public static bool InMenuMode(IntPtr hwnd) {
    uint pid; uint thread = GetWindowThreadProcessId(hwnd, out pid);
    if (thread == 0) return false;
    var info = new GUITHREADINFO(); info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
    return GetGUIThreadInfo(thread, ref info) && (info.flags & 0x1C) != 0;
  }

  // Hand the foreground to a window without pressing a key: this thread joins
  // the input of the thread in front, which may then pass the foreground on.
  public static bool GiveForeground(IntPtr hwnd) {
    IntPtr front = GetForegroundWindow();
    if (front == hwnd) return true;
    uint pid; uint frontThread = front == IntPtr.Zero ? 0 : GetWindowThreadProcessId(front, out pid);
    uint own = GetCurrentThreadId();
    bool attached = frontThread != 0 && frontThread != own && AttachThreadInput(own, frontThread, true);
    try { BringWindowToTop(hwnd); SetForegroundWindow(hwnd); }
    finally { if (attached) AttachThreadInput(own, frontThread, false); }
    return GetForegroundWindow() == hwnd;
  }

  // ---- typing guard: how long the human has been away from keyboard/mouse ----
  // GetLastInputInfo is the only OS-level answer to "is the user typing right
  // now?". It reports the tick of the last keyboard OR mouse event (it cannot
  // separate the two), including events this process injected itself -- hence
  // the own-input mark in the PowerShell layer.
  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")]
  public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("kernel32.dll")] public static extern uint GetTickCount();

  public static uint LastInputTick() {
    var info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref info)) return 0;
    return info.dwTime;
  }

  // Milliseconds since the last real input; -1 when the OS call fails.
  // uint subtraction wraps correctly across the 49.7-day tick rollover.
  public static long UserIdleMs() {
    uint last = LastInputTick();
    if (last == 0) return -1;
    return (long)(uint)(GetTickCount() - last);
  }

  // Visible top-level popup windows (WS_POPUP) of a process: a drop-down list,
  // a menu, a dialog. One that appears during an action was opened by it.
  public static long[] VisiblePopups(uint processId) {
    var result = new System.Collections.Generic.List<long>();
    EnumWindows(delegate(IntPtr hwnd, IntPtr data) {
      uint pid; GetWindowThreadProcessId(hwnd, out pid);
      if (pid == processId && IsWindowVisible(hwnd) && (GetWindowLong(hwnd, -16) & unchecked((int)0x80000000)) != 0) result.Add(hwnd.ToInt64());
      return true;
    }, IntPtr.Zero);
    return result.ToArray();
  }
}
// ---------------------------------------------------------------------------
// WinEvent hook (2026-11-10, event-driven waits).
//
// Waiting used to be Start-Sleep + a full poll (window enumeration, FindAll or
// OCR) every 250-700 ms: every transition paid the poll latency and the poll
// cost. This class installs one WINEVENT_OUTOFCONTEXT hook on the calling
// thread and records events in a small ring buffer; the caller pumps with
// Pump(ms) and then re-checks its condition immediately when anything moved.
//
// The callback is plain C#: a PowerShell scriptblock delegate would run on a
// thread without a runspace and blow up. Out-of-context events are delivered
// only while the installing thread pumps its message queue, so Pump() must be
// the wait primitive (never a bare Start-Sleep).
// ---------------------------------------------------------------------------
public class WcuWinEventInfo {
  public long Seq;
  public uint EventType;
  public long Hwnd;
  public int IdObject;
  public int IdChild;
  public string Title;
}

public static class WcuWinEvents {
  public delegate void WinEventProc(IntPtr hHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint idThread, uint dwmsEventTime);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventProc lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);
  [DllImport("user32.dll")]
  private static extern bool UnhookWinEvent(IntPtr hWinEventHook);
  [DllImport("user32.dll")]
  private static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);
  [DllImport("user32.dll")]
  private static extern bool TranslateMessage(ref MSG lpMsg);
  [DllImport("user32.dll")]
  private static extern IntPtr DispatchMessage(ref MSG lpMsg);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);
  [DllImport("kernel32.dll")]
  private static extern uint GetTickCount();

  [StructLayout(LayoutKind.Sequential)]
  public struct MSG {
    public IntPtr hwnd;
    public uint message;
    public IntPtr wParam;
    public IntPtr lParam;
    public uint time;
    public int ptX;
    public int ptY;
  }

  private const uint WINEVENT_OUTOFCONTEXT = 0x0000;
  private const uint WINEVENT_SKIPOWNPROCESS = 0x0002;
  private const uint PM_REMOVE = 0x0001;
  private const int MaxEvents = 256;

  private static WinEventProc proc;
  private static IntPtr hook = IntPtr.Zero;
  private static readonly object gate = new object();
  private static readonly WcuWinEventInfo[] ring = new WcuWinEventInfo[MaxEvents];
  private static int ringCount;
  private static long seq;
  private static uint filterPid;

  public static long Seq { get { lock (gate) { return seq; } } }
  public static bool Running { get { return hook != IntPtr.Zero; } }
  public static uint FilterPid { get { return filterPid; } }

  public static bool Start(uint processId) {
    Stop();
    proc = OnEvent;
    filterPid = processId;
    // EVENT_SYSTEM_FOREGROUND (0x0003) .. EVENT_OBJECT_NAMECHANGE (0x800C) in
    // one range: covers window create/destroy/show/hide/reorder/foreground,
    // object state/location/name/value changes. Narrower than EVENT_MIN..MAX
    // (that range floods on every caret/menu event).
    hook = SetWinEventHook(0x0003, 0x800C, IntPtr.Zero, proc, processId, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
    return hook != IntPtr.Zero;
  }

  public static void Stop() {
    if (hook != IntPtr.Zero) { try { UnhookWinEvent(hook); } catch { } hook = IntPtr.Zero; }
    proc = null;
  }

  private static void OnEvent(IntPtr hHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint idThread, uint dwmsEventTime) {
    try {
      long h = hwnd.ToInt64();
      string title = null;
      // Window-level events carry the top-level hwnd (OBJID_WINDOW); only those
      // can change which window matches a title target.
      if (idObject == 0 && hwnd != IntPtr.Zero) {
        System.Text.StringBuilder sb = new System.Text.StringBuilder(512);
        GetWindowText(hwnd, sb, sb.Capacity);
        title = sb.ToString();
      }
      WcuWinEventInfo info = new WcuWinEventInfo();
      info.EventType = eventType;
      info.Hwnd = h;
      info.IdObject = idObject;
      info.IdChild = idChild;
      info.Title = title;
      lock (gate) {
        seq++;
        info.Seq = seq;
        ring[ringCount % MaxEvents] = info;
        ringCount++;
      }
    } catch { }
  }

  // Pump this thread's message queue for up to ms milliseconds. Out-of-context
  // WinEvent callbacks run inside this call, so waiting without it misses
  // everything. Returns the number of window messages dispatched.
  public static int Pump(int ms) {
    int processed = 0;
    uint start = GetTickCount();
    do {
      MSG msg;
      while (PeekMessage(out msg, IntPtr.Zero, 0, 0, PM_REMOVE)) {
        if (msg.message == 0x0012) { continue; }  // WM_QUIT: never kill the backend thread
        TranslateMessage(ref msg);
        DispatchMessage(ref msg);
        processed++;
      }
      if (processed > 0) { break; }
      if (ms <= 0) { break; }
      System.Threading.Thread.Sleep(3);
    } while (GetTickCount() - start < (uint)ms);
    return processed;
  }

  public static WcuWinEventInfo[] Since(long fromSeq, int max) {
    System.Collections.Generic.List<WcuWinEventInfo> outList = new System.Collections.Generic.List<WcuWinEventInfo>();
    lock (gate) {
      long first = Math.Max(fromSeq + 1, seq - MaxEvents + 1);
      for (long s = first; s <= seq && outList.Count < max; s++) {
        WcuWinEventInfo info = ring[(int)((s - 1) % MaxEvents)];
        if (info != null && info.Seq == s) { outList.Add(info); }
      }
    }
    return outList.ToArray();
  }
}

// ---------------------------------------------------------------------------
// Input watch: a low-level keyboard/mouse hook that answers "who sent that --
// the human, or software?".
//
// WHY: GetLastInputInfo only says WHEN the last event was; it cannot tell a
// human keypress from a synthesized one. The typing guard needs that. After we
// click, the OS still counts our click as "input" (hence the own-input mark),
// and on the other side a macro pad, a remote-desktop session or an
// accessibility tool injects events that ARE the human's intent. So the hook
// records every event with LLKHF_INJECTED / LLMHF_INJECTED plus the
// dwExtraInfo tag we stamp on our own injections:
//   * own      -> dwExtraInfo == InjectedTag. Never the human.
//   * injected -> the flag says software sent it, but not us. Could be the
//                 human's own tool, so it still counts as human (fail-safe:
//                 waiting costs a second, eating a keystroke costs a sentence).
//   * the rest -> real hardware. The human.
//
// The callback must stay trivial: Windows silently removes a low-level hook
// whose callback exceeds LowLevelHooksTimeout (default 300 ms) and every
// millisecond spent here delays ALL system input. So it only appends to a fixed
// ring and returns -- no allocation-heavy work, no PowerShell.
//
// The hook lives on its own thread with its own message loop (the persistent
// backend installs it once at startup). Every reader is best-effort: if the
// install fails (UIPI, another product's hook, session switch) Available stays
// false and the caller falls back to GetLastInputInfo.
// ---------------------------------------------------------------------------
public static class SeeActInputWatch {
  private const int WH_KEYBOARD_LL = 13;
  private const int WH_MOUSE_LL = 14;
  private const int LLKHF_INJECTED = 0x10;
  private const int LLMHF_INJECTED = 0x01;
  private const int Capacity = 256;

  [StructLayout(LayoutKind.Sequential)]
  private struct KBDLLHOOKSTRUCT {
    public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct MSLLHOOKSTRUCT {
    public int ptX; public int ptY; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct WatchMSG {
    public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam;
    public uint time; public int ptX; public int ptY;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }

  private delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint dwThreadId);
  [DllImport("user32.dll")]
  private static extern bool UnhookWindowsHookEx(IntPtr hhk);
  [DllImport("user32.dll")]
  private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")]
  private static extern int GetMessage(out WatchMSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
  [DllImport("user32.dll")]
  private static extern bool TranslateMessage(ref WatchMSG lpMsg);
  [DllImport("user32.dll")]
  private static extern IntPtr DispatchMessage(ref WatchMSG lpMsg);
  [DllImport("user32.dll")]
  private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("kernel32.dll")]
  private static extern IntPtr GetModuleHandle(string lpModuleName);
  [DllImport("kernel32.dll")]
  private static extern uint GetTickCount();

  private static readonly object gate = new object();
  private static readonly uint[] ticks = new uint[Capacity];
  private static readonly byte[] kinds = new byte[Capacity];   // 0 key, 1 mouse
  private static readonly byte[] marks = new byte[Capacity];   // bit0 injected, bit1 own
  private static int head = 0;
  private static int filled = 0;
  private static uint lastHumanTick = 0;
  private static byte lastHumanKind = 0;
  private static uint lastOwnTick = 0;
  private static uint lastInjectedOtherTick = 0;
  private static volatile int started = 0;   // 0 off, 1 starting, 2 on, -1 failed
  private static volatile string failure = "";
  private static HookProc kbdProc;
  private static HookProc mouseProc;
  private static IntPtr kbdHook = IntPtr.Zero;
  private static IntPtr mouseHook = IntPtr.Zero;
  private static System.Threading.Thread thread;

  public static bool Available { get { return started == 2; } }
  public static string Failure { get { return failure; } }

  // Install the hook on a fresh thread and wait briefly for it to report.
  // Calling it twice is harmless (the second call returns immediately).
  public static void Start() {
    if (started != 0) return;
    started = 1;
    thread = new System.Threading.Thread(Loop);
    thread.IsBackground = true;
    thread.Name = "seeact-input-watch";
    thread.Start();
    for (int i = 0; i < 200 && started == 1; i++) System.Threading.Thread.Sleep(5);
  }

  private static void Loop() {
    try {
      kbdProc = new HookProc(KeyboardProc);
      mouseProc = new HookProc(MouseProc);
      IntPtr module = GetModuleHandle(null);
      kbdHook = SetWindowsHookEx(WH_KEYBOARD_LL, kbdProc, module, 0);
      mouseHook = SetWindowsHookEx(WH_MOUSE_LL, mouseProc, module, 0);
      if (kbdHook == IntPtr.Zero && mouseHook == IntPtr.Zero) {
        failure = "SetWindowsHookEx failed (" + Marshal.GetLastWin32Error() + ")";
        started = -1;
        return;
      }
      // The OS's own "last input" is the only baseline available: it may be ours
      // or another program's, but counting it as human only makes the guard wait.
      LASTINPUTINFO lii = new LASTINPUTINFO();
      lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
      if (GetLastInputInfo(ref lii) && lii.dwTime != 0) { lastHumanTick = lii.dwTime; }
      started = 2;
      WatchMSG msg;
      while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
        TranslateMessage(ref msg);
        DispatchMessage(ref msg);
      }
    } catch (Exception ex) {
      failure = ex.GetType().Name + ": " + ex.Message;
      started = -1;
    }
  }

  private static IntPtr KeyboardProc(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0) {
      try {
        KBDLLHOOKSTRUCT k = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
        Record(0, (k.flags & LLKHF_INJECTED) != 0, k.dwExtraInfo);
      } catch { }
    }
    return CallNextHookEx(kbdHook, nCode, wParam, lParam);
  }

  private static IntPtr MouseProc(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0) {
      try {
        MSLLHOOKSTRUCT m = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
        Record(1, (m.flags & LLMHF_INJECTED) != 0, m.dwExtraInfo);
      } catch { }
    }
    return CallNextHookEx(mouseHook, nCode, wParam, lParam);
  }

  private static void Record(byte kind, bool injected, IntPtr extra) {
    bool own = extra.ToInt64() == WindowsComputerUseNative.InjectedTag;
    uint now = GetTickCount();
    lock (gate) {
      ticks[head] = now;
      kinds[head] = kind;
      marks[head] = (byte)((injected ? 1 : 0) | (own ? 2 : 0));
      head = (head + 1) % Capacity;
      if (filled < Capacity) filled++;
      if (own) {
        lastOwnTick = now;
      } else {
        lastHumanTick = now;
        lastHumanKind = kind;
        if (injected) lastInjectedOtherTick = now;
      }
    }
  }

  private static long AgeMs(uint tick) {
    if (tick == 0) return -1;
    return (long)unchecked(GetTickCount() - tick);
  }

  // -1 = nothing seen yet (the caller falls back to GetLastInputInfo).
  public static long HumanIdleMs() { lock (gate) { return AgeMs(lastHumanTick); } }
  public static long OwnIdleMs() { lock (gate) { return AgeMs(lastOwnTick); } }
  public static long InjectedOtherIdleMs() { lock (gate) { return AgeMs(lastInjectedOtherTick); } }
  public static bool LastHumanWasKey() { lock (gate) { return lastHumanTick != 0 && lastHumanKind == 0; } }
  public static int EventCount() { lock (gate) { return filled; } }

  // Human (non-own) events inside the last windowMs: mode 0 any, 1 keys, 2 mouse.
  public static int HumanEvents(int windowMs, int mode) {
    uint now = GetTickCount();
    uint window = windowMs > 0 ? (uint)windowMs : 0;
    int n = 0;
    lock (gate) {
      for (int i = 0; i < filled; i++) {
        int idx = ((head - 1 - i) % Capacity + Capacity) % Capacity;
        if (unchecked(now - ticks[idx]) > window) { break; }  // ring is newest -> oldest
        if ((marks[idx] & 2) != 0) continue;                  // ours
        if (mode == 1 && kinds[idx] != 0) continue;
        if (mode == 2 && kinds[idx] != 1) continue;
        n++;
      }
    }
    return n;
  }
}
'@

function Get-CsHash {
  param([string]$Source)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $bytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Source))
  return ([BitConverter]::ToString($bytes).Replace("-", "").Substring(0, 16)).ToLowerInvariant()
}

# Load a helper compiled into %TEMP%, compiling it first when no cached copy
# exists. The bytes are read rather than passed to Assembly.LoadFrom: .NET
# Framework refuses LoadFrom for an unsigned DLL it treats as coming from a
# remote or internet location (0x80131515), which left every tool failing with
# "Backend process exited" on some machines (#54). The compiler writes a
# file of its own and only a complete one is moved into place, because another
# backend may be reading the cache at the same time.
function Import-HelperAssembly {
  param([string]$Path, [scriptblock]$Compile)
  if (-not (Test-Path -LiteralPath $Path)) {
    $partial = $Path -replace '\.dll$', (".$PID." + [Guid]::NewGuid().ToString('N') + '.dll')
    try {
      & $Compile $partial
      try { [System.IO.File]::Move($partial, $Path) }
      catch { if (-not (Test-Path -LiteralPath $Path)) { throw } }
      if (Test-Path -LiteralPath $partial) {
        [void][System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($partial))
        return
      }
    } finally {
      if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue }
    }
  }
  [void][System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($Path))
}

function Load-Assemblies {
  # DPI awareness MUST be set before any GDI+/WinForms assembly is loaded:
  # loading System.Windows.Forms/System.Drawing initializes GDI, which locks
  # the process DPI context (and GetSystemMetrics then returns virtualized
  # 150%-scaled values like 3414x960 instead of physical 5120x1440).
  if (-not ("WindowsComputerUseNative" -as [type])) {
    Write-BackendStage 'native-load-start'
    # Add-Type targets the current runtime. A Core-built helper cannot be used
    # by Windows PowerShell 5.1 even when its C# source is identical.
    $runtimeKey = $PSVersionTable.PSEdition.ToLowerInvariant() + '-clr' + [Environment]::Version.Major
    $dll = Join-Path $env:TEMP ("wcu-native-" + $runtimeKey + '-' + (Get-CsHash -Source $script:WcuCs) + ".dll")
    Import-HelperAssembly -Path $dll -Compile { param($out) Add-Type -TypeDefinition $script:WcuCs -OutputAssembly $out }
  }
  Write-BackendStage 'native-load-complete'
  Set-DpiAware
  Write-BackendStage 'uia-assemblies-start'

  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  # Standard Win32 controls need the client-side providers. Without these,
  # controls can silently appear as unnamed Pane nodes with no Value pattern.
  Add-Type -AssemblyName UIAutomationClientsideProviders
  # Register the exported table directly: .NET 10 assembly-name casing breaks proxy type lookup.
  Write-BackendStage 'uia-providers-start'
  $providers = [UIAutomationClientsideProviders.UIAutomationClientSideProviders]::ClientSideProviderDescriptionTable
  try {
    [System.Windows.Automation.ClientSettings]::RegisterClientSideProviders($providers)
  } catch {
    # .NET Framework's first registration can initialize its proxy table and
    # throw NullReferenceException. A single second registration completes it.
    if ($_.Exception.InnerException -isnot [NullReferenceException]) { throw }
    [System.Windows.Automation.ClientSettings]::RegisterClientSideProviders($providers)
  }
  Write-BackendStage 'uia-providers-complete'
  Add-Type -AssemblyName WindowsBase
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  Write-BackendStage 'assemblies-complete'
}

function Set-DpiAware {
  # Per-Monitor V2 (context value -4); fall back to system-aware. Must run
  # before any screen/UIA work so coordinates and pixels are physical.
  #
  # 2026-11-20 修：这里原来是 `if ($ok -ne [IntPtr]::Zero) { SetProcessDPIAware() }` ——
  # 判据写反了（成功时反而去调 fallback，失败时什么都不做）。Win10 1703+ 上 PMv2 必然成功、
  # 而 SetProcessDPIAware 对已感知的进程是 no-op，所以一直没炸；但只要 PMv2 失败一次，
  # 进程就退化成 **DPI-unaware**：UIA 矩形变逻辑值、截图坐标错 1.5 倍，整条坐标链静默全错。
  # 正确口径：成功就什么都不用做；**失败才**退 system-aware（至少保证物理像素）。
  $ok = [WindowsComputerUseNative]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
  if ($ok -eq [IntPtr]::Zero) {
    [void][WindowsComputerUseNative]::SetProcessDPIAware()
  }
}

function Invoke-Safe {
  param([scriptblock]$Block, [object]$Default = $null)
  try {
    return & $Block
  } catch {
    return $Default
  }
}

# 注意（0.10.2）：树转换每个节点要读十几个属性，**绝不能**用 Invoke-Safe 这种脚本块包装 ——
# PowerShell 5.1 下一次 `& $block` 约 0.17 ms，一个节点 15 次就是 2.5 ms；实测换成内联 try/catch
# 后同样的读法从 1.86 ms/节点降到 0.02 ms/节点（Chromium 窗口 120 节点实测，见 README §性能）。
function Get-ControlTypeName {
  param([object]$ControlType)
  if ($null -eq $ControlType) { return $null }
  $name = $null
  try { $name = $ControlType.ProgrammaticName } catch { $name = $null }
  if ($null -eq $name) { return $null }
  return ($name -replace "^ControlType\.", "")
}

function Convert-Rect {
  param([object]$Rect)
  if ($null -eq $Rect) { return $null }
  $empty = $true
  try { $empty = $Rect.IsEmpty } catch { $empty = $true }
  if ($empty) { return $null }
  $x = [int][Math]::Round($Rect.X)
  $y = [int][Math]::Round($Rect.Y)
  $width = [int][Math]::Round($Rect.Width)
  $height = [int][Math]::Round($Rect.Height)
  return [ordered]@{
    x = $x
    y = $y
    width = $width
    height = $height
    centerX = [int]($x + ($width / 2))
    centerY = [int]($y + ($height / 2))
  }
}

function Get-Patterns {
  param([object]$Element)
  $items = New-Object System.Collections.Generic.List[string]
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern) } $false) { $items.Add("Invoke") }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) } $false) { $items.Add("Value") }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern) } $false) { $items.Add("Toggle") }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern) } $false) { $items.Add("SelectionItem") }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern) } $false) { $items.Add("ExpandCollapse") }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$pattern) } $false) { $items.Add("ScrollItem") }
  return ,([string[]]$items.ToArray())
}

function Get-ValueText {
  param([object]$Element)
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) } $false) {
    return Invoke-Safe { $pattern.Current.Value } $null
  }
  return $null
}

function New-ElementCacheRequest {
  param([string]$DetailLevel = "compact")
  $cache = New-Object System.Windows.Automation.CacheRequest
  $cache.TreeScope = [System.Windows.Automation.TreeScope]::Element
  $cache.TreeFilter = [System.Windows.Automation.Automation]::RawViewCondition
  # Full keeps a live reference for navigation/actions; all observation reads
  # below use Cached, including RuntimeId. Never fetch an entire subtree.
  $cache.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::Full
  foreach ($name in @('Name','AutomationId','ClassName','ControlType','BoundingRectangle',
      'IsEnabled','IsOffscreen','HasKeyboardFocus','ProcessId','NativeWindowHandle','RuntimeId','FrameworkId')) {
    $cache.Add([System.Windows.Automation.AutomationElement]::("${name}Property"))
  }
  if ($DetailLevel -eq "full") {
    $cache.Add([System.Windows.Automation.AutomationElement]::LocalizedControlTypeProperty)
    $cache.Add([System.Windows.Automation.ValuePattern]::ValueProperty)
    # 2.20.0：密码框的值**不能读回来就往外报**。WinForms 的 UseSystemPasswordChar 框上
    # UIA 的 Value 是本地化的「已拒绝访问」而不是掩码字符，只有 IsPassword 才是可靠的判据
    # （2026-12-14 实测：aid=SecretBox isPassword=True value=[已拒绝访问]）。
    $cache.Add([System.Windows.Automation.AutomationElement]::IsPasswordProperty)
    foreach ($pattern in @([System.Windows.Automation.InvokePattern]::Pattern,
        [System.Windows.Automation.ValuePattern]::Pattern, [System.Windows.Automation.TogglePattern]::Pattern,
        [System.Windows.Automation.SelectionItemPattern]::Pattern,
        [System.Windows.Automation.ExpandCollapsePattern]::Pattern, [System.Windows.Automation.ScrollItemPattern]::Pattern)) {
      $cache.Add($pattern)
    }
  }
  return $cache
}

$script:ElementRegistry = @{}
$script:ObservationOwner = $null
$script:NativeOwners = @{}
function Convert-ElementInfo {
  param(
    [System.Windows.Automation.AutomationElement]$Element,
    [string]$Id = $null,
    [int]$Depth = 0,
    [string]$DetailLevel = "full",
    [switch]$UseCache
  )
  if (-not $UseCache) {
    $Element = $Element.GetUpdatedCache((New-ElementCacheRequest $DetailLevel))
  }
  # 一次拿到 Cached 视图，然后**逐个内联 try/catch** —— 见 Get-ControlTypeName 上方那段说明：
  # 这里每个节点读 10+ 个属性，用脚本块包装会把 0.02 ms/节点 变成 1.9 ms/节点。
  $cached = $null
  try { $cached = $Element.Cached } catch { $cached = $null }
  $rectRaw = $null
  if ($null -ne $cached) { try { $rectRaw = $cached.BoundingRectangle } catch { $rectRaw = $null } }
  $rect = Convert-Rect $rectRaw
  $rtArr = $null
  try { $rtArr = @($Element.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::RuntimeIdProperty)) } catch { $rtArr = $null }
  $rtStr = $null
  if ($null -ne $rtArr -and $rtArr.Count -ge 2) { $rtStr = ($rtArr | ForEach-Object { [int]$_ }) -join "-" }
  $nameValue = ""
  $automationIdValue = ""
  $classNameValue = ""
  $controlTypeValue = $null
  $isEnabledValue = $null
  $isOffscreenValue = $null
  $hasFocusValue = $null
  if ($null -ne $cached) {
    try { $nameValue = $cached.Name } catch { $nameValue = "" }
    try { $automationIdValue = $cached.AutomationId } catch { $automationIdValue = "" }
    try { $classNameValue = $cached.ClassName } catch { $classNameValue = "" }
    try { $controlTypeValue = $cached.ControlType } catch { $controlTypeValue = $null }
    try { $isEnabledValue = $cached.IsEnabled } catch { $isEnabledValue = $null }
    try { $isOffscreenValue = $cached.IsOffscreen } catch { $isOffscreenValue = $null }
    try { $hasFocusValue = $cached.HasKeyboardFocus } catch { $hasFocusValue = $null }
  }
  $info = [ordered]@{
    id = if ($null -ne $rtStr) { "uia:rt:$rtStr" } else { $Id }
    depth = $Depth
    name = $nameValue
    automationId = $automationIdValue
    className = $classNameValue
    controlType = Get-ControlTypeName $controlTypeValue
    boundingBox = $rect
    isEnabled = $isEnabledValue
    isOffscreen = $isOffscreenValue
    hasKeyboardFocus = $hasFocusValue
  }
  if ($null -ne $rtStr -and $null -ne $script:ObservationOwner) {
    if ($null -eq $script:ElementRegistry) { $script:ElementRegistry = @{} }
    if ($script:ElementRegistry.Count -ge 6000) { $script:ElementRegistry.Clear() }
    $script:ElementRegistry["uia:rt:$rtStr"] = @{element=$Element;hwnd=$script:ObservationOwner.nativeWindowHandle;processId=$script:ObservationOwner.processId;ts=[DateTimeOffset]::Now.ToUnixTimeMilliseconds()}
  }
  if ($DetailLevel -eq "full") {
    $valuePattern = $null
    try { $valuePattern = $Element.GetCachedPattern([System.Windows.Automation.ValuePattern]::Pattern) } catch { $valuePattern = $null }
    $patterns = New-Object System.Collections.Generic.List[string]
    # 每个 pattern 一次 GetCachedPattern：走缓存，不碰 UI 线程；六个加起来约 0.85 ms/节点，
    # 是这里唯一剩下的大头（UIA 托管层没有"一次取全部 pattern"的缓存 API）。
    foreach ($patternName in @('Invoke','Value','Toggle','SelectionItem','ExpandCollapse','ScrollItem')) {
      $patternType = "System.Windows.Automation.${patternName}Pattern" -as [type]
      if ($null -eq $patternType) { continue }
      $probe = $null
      try { $probe = $Element.GetCachedPattern($patternType::Pattern) } catch { $probe = $null }
      if ($null -ne $probe) { $patterns.Add($patternName) }
    }
    $localizedType = ""
    $processValue = $null
    $nativeHandleValue = $null
    if ($null -ne $cached) {
      try { $localizedType = $cached.LocalizedControlType } catch { $localizedType = "" }
      try { $processValue = $cached.ProcessId } catch { $processValue = $null }
      try { $nativeHandleValue = $cached.NativeWindowHandle } catch { $nativeHandleValue = $null }
    }
    $valueText = $null
    if ($null -ne $valuePattern) { try { $valueText = $valuePattern.Cached.Value } catch { $valueText = $null } }
    # 2.20.0：密码框的值一律不外报（provider 可能直接给明文，也可能给「已拒绝访问」这种废话）；
    # 只留一个 `isPassword` 标记，读值的那几条路（element_info / elementValue / find withValues）自己决定怎么说。
    $isPasswordValue = $false
    if ($null -ne $cached) { try { $isPasswordValue = [bool]$cached.IsPassword } catch { $isPasswordValue = $false } }
    if ($isPasswordValue) { $valueText = $null }
    $info["isPassword"] = $isPasswordValue
    # P1-6（2026-11-10 17:0x）：第 ④ 路定位信号 —— LegacyIAccessible 名称。
    # 只在这一档（单个元素的 element_info）取：每节点一次跨进程属性读，批量 find 付不起。
    # 用途：WPF 混合控件上 Current.Name 为空、但老式 MSAA 桥还有名字（金蝶部分下拉/表格就是这个形态）。
    $legacyNameValue = ""
    try { $legacyNameValue = [string]$Element.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::LegacyIAccessibleNameProperty) } catch { $legacyNameValue = "" }
    if ($legacyNameValue -eq "$null" -or $legacyNameValue -eq $nameValue) { $legacyNameValue = "" }
    $info["legacyName"] = $legacyNameValue
    $info["localizedControlType"] = $localizedType
    $info["processId"] = $processValue
    $info["nativeWindowHandle"] = $nativeHandleValue
    $info["runtimeId"] = $rtStr
    $info["value"] = $valueText
    $info["patterns"] = [string[]]$patterns.ToArray()
  } else {
    if ($Depth -le 1) {
      $processValue = $null
      if ($null -ne $cached) { try { $processValue = $cached.ProcessId } catch { $processValue = $null } }
      $info["processId"] = $processValue
    }
    $nativeHwnd = 0
    if ($null -ne $cached) { try { $nativeHwnd = $cached.NativeWindowHandle } catch { $nativeHwnd = 0 } }
    if ($nativeHwnd) { $info["nativeWindowHandle"] = $nativeHwnd }
  }
  return $info
}

# ============================================================================
# Window targeting
# ============================================================================

function Has-WindowTarget {
  param([object]$InputObject)
  if ($null -eq $InputObject) { return $false }
  $title = [string](Get-Prop $InputObject "windowTitle" "")
  $processId = Get-Prop $InputObject "processId" $null
  $hwnd = Get-Prop $InputObject "nativeWindowHandle" $null
  return (-not [string]::IsNullOrWhiteSpace($title)) -or ($null -ne $processId) -or ($null -ne $hwnd)
}

function Test-TargetMatch {
  param([object]$Info, [object]$InputObject)
  $title = [string](Get-Prop $InputObject "windowTitle" "")
  $processId = Get-Prop $InputObject "processId" $null
  $hwnd = Get-Prop $InputObject "nativeWindowHandle" $null

  if (-not [string]::IsNullOrWhiteSpace($title)) {
    $name = "" + $Info.name
    if ($name.IndexOf($title, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { return $false }
  }
  # windowTitleNot: match a title while excluding another (e.g. the Kingdee
  # login window is "金蝶云星空 登录" and the main window is "金蝶云星空";
  # waiting for the main window means "contains 金蝶云星空, not 登录").
  $titleNot = [string](Get-Prop $InputObject "windowTitleNot" "")
  if (-not [string]::IsNullOrWhiteSpace($titleNot)) {
    $name = "" + $Info.name
    if ($name.IndexOf($titleNot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $false }
  }
  if ($null -ne $processId -and [int]$Info.processId -ne [int]$processId) { return $false }
  if ($null -ne $hwnd -and [int64]$Info.nativeWindowHandle -ne [int64]$hwnd) { return $false }
  return $true
}

# 前台切不动时，回执必须说清「为什么切不动」——2026-12-23 基线 r9 的教训：
# 只有一句「foreground lock」，分不出是锁屏/安全桌面、会话断开，还是前台属于别的程序。
function Get-ForegroundDiagnostic {
  $fgPtr = [WindowsComputerUseNative]::GetForegroundWindow()
  $fg = [int64]$fgPtr.ToInt64()
  $diag = [ordered]@{
    hwnd = $fg
    isNull = ($fg -eq 0)
    processId = 0
    title = ''
    className = ''
    visible = $false
    minimized = $false
    enabled = $false
    inputDesktop = ''
    threadDesktop = ''
    locked = $false
    note = ''
  }
  if ($fg -gt 0) {
    try {
      $diag.processId = [int](Get-WindowProcessId $fg)
      $tb = New-Object System.Text.StringBuilder 512
      [void][WindowsComputerUseNative]::GetWindowText([IntPtr]$fg, $tb, 512)
      $diag.title = $tb.ToString()
      $cb = New-Object System.Text.StringBuilder 256
      [void][WindowsComputerUseNative]::GetClassName([IntPtr]$fg, $cb, 256)
      $diag.className = $cb.ToString()
      $diag.visible = [bool][WindowsComputerUseNative]::IsWindowVisible([IntPtr]$fg)
      $diag.minimized = [bool][WindowsComputerUseNative]::IsIconic([IntPtr]$fg)
      $diag.enabled = [bool][WindowsComputerUseNative]::IsWindowEnabled([IntPtr]$fg)
    } catch { }
  }
  try { $diag.inputDesktop = [WindowsComputerUseNative]::InputDesktopName() } catch { }
  try { $diag.threadDesktop = [WindowsComputerUseNative]::ThreadDesktopName() } catch { }
  if ($diag.isNull) {
    $diag.locked = $true
    $diag.note = 'no foreground window (the workstation is locked, a UAC/secure desktop is up, or this session is not the active one)'
  } elseif ($diag.inputDesktop -and $diag.threadDesktop -and -not $diag.inputDesktop.StartsWith('!') -and $diag.inputDesktop -ne $diag.threadDesktop) {
    $diag.locked = $true
    $diag.note = "the input desktop ('$($diag.inputDesktop)') is not this process's desktop ('$($diag.threadDesktop)')"
  }
  return $diag
}

function Format-ForegroundDiagnostic {
  param([object]$Diagnostic)
  if ($null -eq $Diagnostic) { return '' }
  if ($Diagnostic.isNull) {
    $txt = "no foreground window"
    if ($Diagnostic.inputDesktop -or $Diagnostic.threadDesktop) {
      $txt += " (input desktop '$($Diagnostic.inputDesktop)', process desktop '$($Diagnostic.threadDesktop)')"
    }
    return $txt
  }
  $parts = @("foreground hwnd $($Diagnostic.hwnd)")
  if ($Diagnostic.processId) { $parts += "pid $($Diagnostic.processId)" }
  if ($Diagnostic.title) { $parts += "title '$($Diagnostic.title)'" }
  if ($Diagnostic.className) { $parts += "class '$($Diagnostic.className)'" }
  $parts += "visible=$($Diagnostic.visible) minimized=$($Diagnostic.minimized)"
  if ($Diagnostic.locked) { $parts += 'locked/secure desktop' }
  if ($Diagnostic.inputDesktop) { $parts += "inputDesktop='$($Diagnostic.inputDesktop)'" }
  return ($parts -join ' ')
}

function Set-WindowForeground {
  param([object]$Element)
  $hwnd = if (Get-Prop $Element 'nativeWindowHandle' 0) { [int64]$Element.nativeWindowHandle } else { Invoke-Safe { $Element.Current.NativeWindowHandle } 0 }
  if (-not ($hwnd -and $hwnd -ne 0)) { return $false }
  $ptr = [IntPtr]([int64]$hwnd)
  if ([WindowsComputerUseNative]::GetForegroundWindow() -eq $ptr) { $script:LastForegroundDiag = $null; return $true }
  # Typing guard: a foreground switch is exactly what eats the user's keystrokes.
  Wait-UserQuiet -Why '把窗口切到前台 '

  # SW_RESTORE is not a no-op on maximized/snapped windows: it un-maximizes
  # them. Only restore windows that are actually minimized.
  if ([WindowsComputerUseNative]::IsIconic($ptr)) {
    if ($env:WCU_CANCEL_EVENT) { [WindowsComputerUseNative]::ThrowIfCancelled() }
    [WindowsComputerUseNative]::ShowWindow($ptr, 9) | Out-Null
    Start-Sleep -Milliseconds 80
  }
  # First without a key press: joining the input of the thread in front lets
  # SetForegroundWindow pass the foreground on (it worked every time on local
  # fixtures). A lone Alt, below, can move focus to an app's menu bar.
  if ($env:WCU_CANCEL_EVENT) { [WindowsComputerUseNative]::ThrowIfCancelled() }
  if ([WindowsComputerUseNative]::GiveForeground($ptr)) { Start-Sleep -Milliseconds 60; $script:LastForegroundDiag = $null; return $true }

  # Beat the Windows foreground lock: a background process is normally
  # silently refused by SetForegroundWindow. Attaching our input thread to
  # the current foreground window's thread and tapping the Alt key releases
  # the lock long enough to switch (classic AutoHotkey trick).
  $fgPtr = [WindowsComputerUseNative]::GetForegroundWindow()
  $fgThread = [uint32]0
  $tgtThread = [uint32]0
  [void][WindowsComputerUseNative]::GetWindowThreadProcessId($fgPtr, [ref]$fgThread)
  [void][WindowsComputerUseNative]::GetWindowThreadProcessId($ptr, [ref]$tgtThread)
  $attached = $false
  if ($fgThread -ne $tgtThread -and $fgThread -ne 0) {
    $attached = [WindowsComputerUseNative]::AttachThreadInput($tgtThread, $fgThread, $true)
  }
  try {
    if ($env:WCU_CANCEL_EVENT) { [WindowsComputerUseNative]::ThrowIfCancelled() }
    $altBefore = [WindowsComputerUseNative]::LastInputTick()
    [WindowsComputerUseNative]::SendTaggedKey([WindowsComputerUseNative]::VK_MENU, 0)
    [WindowsComputerUseNative]::SendTaggedKey([WindowsComputerUseNative]::VK_MENU, [WindowsComputerUseNative]::KEYEVENTF_KEYUP)
    Set-OwnInputMark -Before $altBefore
    if ($env:WCU_CANCEL_EVENT) { [WindowsComputerUseNative]::ThrowIfCancelled() }
    [WindowsComputerUseNative]::SetForegroundWindow($ptr) | Out-Null
    Start-Sleep -Milliseconds 120
  } finally {
    if ($attached) { [void][WindowsComputerUseNative]::AttachThreadInput($tgtThread, $fgThread, $false) }
  }

  # Verify the switch actually happened; report it so callers can react.
  $nowFg = [WindowsComputerUseNative]::GetForegroundWindow()
  if ($nowFg -eq $ptr) { $script:LastForegroundDiag = $null; return $true }
  $script:LastForegroundDiag = Get-ForegroundDiagnostic
  return $false
}

function Activate-TargetIfRequested {
  param([object]$InputObject)
  if ((Has-WindowTarget $InputObject) -and [bool](Get-Prop $InputObject "activate" $false)) {
    $target = Get-ObservationWindow $InputObject
    $ok = Set-WindowForeground $target
    if (-not $ok) {
      $title = [string](Get-Prop $InputObject "windowTitle" "")
      $fgText = Format-ForegroundDiagnostic $script:LastForegroundDiag
      throw "Failed to bring the target window ('$title') to the foreground (Windows foreground lock). Input was NOT sent. $fgText. Try again, or pass a different window target."
    }
  }
}

function Assert-InFront {
  # Fail-closed guard right before keystrokes go out: they reach the window in
  # front, which must still be the one this input is for (or a window of its
  # process, such as its dialog). The user may have clicked elsewhere meanwhile.
  param([hashtable]$State)
  if (-not $State.target) { return }
  $front = [WindowsComputerUseNative]::GetForegroundWindow().ToInt64()
  if ($front -ne $State.target -and (Get-WindowProcessId $front) -ne $State.procId) {
    throw 'The target window is no longer in front (another window took the foreground), so no input was sent. Try again.'
  }
}

# ============================================================================
# Less takeover. Each action uses the least intrusive way that works:
# 1. Background element actions: window messages (BM_CLICK, EM_REPLACESEL) or
#    UIA patterns, with no pointer, keyboard or clipboard. Some UIA providers
#    bring their window forward or move the pointer on their own (managed
#    Win32 proxies call SetForegroundWindow; a list view item's Invoke clicks
#    with the real pointer); both are given back at once.
# 2. Real input, only when nothing else works: the target comes forward for
#    the action, then the pointer goes back where the user left it and the
#    window the user had in front gets the foreground back. The target stays
#    in front while a menu, a drop-down or a dialog the action opened shows,
#    when the user switched windows meanwhile, and with activate:true.
# Input without a window target goes to the window DSH gave input to last in
# this operation series, never into the window the user got back.
# ============================================================================
$script:InputWindow = @{ series = $null; hwnd = [int64]0; at = 0 }
$script:LastForegroundDiag = $null
$script:WcuSeries = $null
$script:WcuQuiet = $false

function Get-WindowProcessId {
  param([long]$Hwnd)
  $procId = [uint32]0
  if ($Hwnd) { [void][WindowsComputerUseNative]::GetWindowThreadProcessId([IntPtr]$Hwnd, [ref]$procId) }
  return $procId
}

function Get-RootWindow {
  param([long]$Hwnd)
  if (-not $Hwnd) { return [int64]0 }
  return [WindowsComputerUseNative]::GetAncestor([IntPtr]$Hwnd, 2).ToInt64()
}

function Get-RootWindowAt {
  param([int]$X, [int]$Y)
  $point = New-Object WindowsComputerUseNative+POINT
  $point.x = $X; $point.y = $Y
  return (Get-RootWindow ([WindowsComputerUseNative]::WindowFromPoint($point).ToInt64()))
}

# The top-level window of a UIA element: most elements have no window handle
# of their own, so the nearest ancestor that has one decides.
function Get-ElementWindow {
  param([object]$Element)
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  $node = $Element
  for ($depth = 0; $null -ne $node -and $depth -lt 40; $depth++) {
    $hwnd = Invoke-Safe { [int64]$node.Current.NativeWindowHandle } 0
    if ($hwnd) { return (Get-RootWindow $hwnd) }
    $node = Invoke-Safe { $walker.GetParent($node) } $null
  }
  return [int64]0
}

# The window DSH works in: the window it gave input to last in this series
# (within two minutes when no series is known), while that window is still
# open; else the window in front. After the foreground went back to the user,
# input and observations without a window target keep to DSH's window.
function Get-WorkWindow {
  $last = $script:InputWindow
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  $same = if ($null -ne $script:WcuSeries) { $last.series -eq $script:WcuSeries } else { $null -eq $last.series -and ($now - [int64]$last.at) -lt 120000 }
  if ($same -and $last.hwnd -and [WindowsComputerUseNative]::IsWindow([IntPtr]$last.hwnd) -and [WindowsComputerUseNative]::IsWindowVisible([IntPtr]$last.hwnd)) { return [int64]$last.hwnd }
  return [WindowsComputerUseNative]::GetForegroundWindow().ToInt64()
}

# The window that input for this call goes to: the requested target, else the
# window DSH works in.
function Resolve-InputWindow {
  param([object]$InputObject)
  if (Has-WindowTarget $InputObject) {
    $target = Get-ObservationWindow $InputObject
    if ($null -eq $target) { throw 'No native target window found.' }
    return [int64]$target.nativeWindowHandle
  }
  return (Get-WorkWindow)
}

# Before real input: note the window in front and the pointer, then bring the
# target (a top-level window, or 0 for whatever is in front) forward. With
# -NoActivate the input itself brings it forward (a click on an uncovered
# point, a UIA SetFocus); it is given back all the same.
# ---- 同进程模态窗探针（P0-1，2026-11-10）------------------------------------
# 为什么要它：WinForms/WPF 弹**模态**对话框时会给 owner 窗口加 WS_DISABLED，于是
# IsWindowEnabled(owner) == False，系统把发给它的输入**静默吞掉** —— 点击没反应、打字进不去，
# 而调用方只看得到「动作已发出」。2026-11-10 金蝶 BOS 实战里，「金蝶提示：保存操作结束。」
# 这个同进程顶层窗挡了约 10 分钟：截图看不见它（PrintWindow 只画目标窗口自己），
# act 也没有任何信号。判定只要一次 syscall，比「看图猜有没有弹框」可靠 ——
# 模态框可能画在屏幕别处、甚至被别的窗口盖住。
function Get-ModalBlockers {
  param([long]$Hwnd, [uint32]$ProcessId = 0)
  if (-not $Hwnd -or $Hwnd -eq 0) { return @() }
  $handle = [IntPtr]$Hwnd
  if (-not [WindowsComputerUseNative]::IsWindow($handle)) { return @() }
  # 目标自己还能收输入 → 没有模态窗挡着。常态在这里一次 syscall 返回。
  if ([WindowsComputerUseNative]::IsWindowEnabled($handle)) { return @() }
  if (-not $ProcessId) { $ProcessId = [uint32](Get-WindowProcessId $Hwnd) }
  $out = @()
  foreach ($candidate in [WindowsComputerUseNative]::TopLevelWindows()) {
    $ch = $candidate.ToInt64()
    if ($ch -eq $Hwnd) { continue }
    if (-not [WindowsComputerUseNative]::IsWindowVisible($candidate)) { continue }
    if (-not [WindowsComputerUseNative]::IsWindowEnabled($candidate)) { continue }
    if ([uint32](Get-WindowProcessId $ch) -ne $ProcessId) { continue }
    $title = New-Object System.Text.StringBuilder 256
    [void][WindowsComputerUseNative]::GetWindowText($candidate, $title, 256)
    $rect = New-Object WindowsComputerUseNative+RECT
    [void][WindowsComputerUseNative]::GetWindowRect($candidate, [ref]$rect)
    $out += [ordered]@{
      hwnd = $ch
      title = $title.ToString()
      x = $rect.left; y = $rect.top
      w = ($rect.right - $rect.left); h = ($rect.bottom - $rect.top)
    }
  }
  return $out
}

# ============================================================================
# Typing guard (0.95.0)
#
# The complaint this exists for: the human is typing in the DSH composer while
# an action raises a window / sends real input, and the focus jump eats the
# keystrokes. GetLastInputInfo tells us how long the last keyboard/mouse event
# was ago; if it is recent, the user is working, so an action that would take
# the foreground or inject input waits briefly for quiet, and if the user keeps
# typing it does NOTHING and says so (USER_TYPING). Background actions (UIA
# invoke / PostMessage) never come through here and keep working.
#
# Own input: the guard must not mistake our own clicks/keys for the user's. The
# injection sites record the input tick they produce (Set-OwnInputMark) and the
# check treats a last-input tick equal to that mark as quiet. force:true is the
# explicit "do it now anyway" escape hatch.
# ============================================================================
$script:WcuTypingGuard = $false
$script:WcuTypingGuardQuietMs = 1200
$script:WcuTypingGuardWaitMs = 2500
# 近 600 ms 内真人事件到这个数 = 还在连续操作（不是偶发一次点击），照「没安静」处理。
$script:WcuTypingGuardBurst = 4
$script:OwnInputTick = [uint32]0
$script:InputWatchReady = $false

# Install the low-level input hook once per backend process. Only meaningful in
# persistent mode (the hook has to outlive a single action); a failure here is
# never fatal -- every reader falls back to GetLastInputInfo.
# SEEACT_INPUT_WATCH=off turns it off for a machine where a global hook is
# unwelcome (very old hardware, a security agent that fights hook installs).
function Start-InputWatch {
  if ($script:InputWatchReady) { return $true }
  if ([string]$env:SEEACT_INPUT_WATCH -match '^(off|0|false|no)$') { return $false }
  try { [SeeActInputWatch]::Start() } catch { }
  $script:InputWatchReady = [bool]([SeeActInputWatch]::Available)
  return $script:InputWatchReady
}

function Get-InputWatchHumanIdleMs {
  try {
    if (-not [SeeActInputWatch]::Available) { return [int64]-1 }
    return [int64]([SeeActInputWatch]::HumanIdleMs())
  } catch { return [int64]-1 }
}

# Human (non-own) key/mouse events in the last windowMs; 0 when the hook is off.
function Get-InputBurstCount {
  param([int]$WindowMs = 600, [int]$Mode = 0)
  try {
    if (-not [SeeActInputWatch]::Available) { return 0 }
    return [int]([SeeActInputWatch]::HumanEvents($WindowMs, $Mode))
  } catch { return 0 }
}

# Everything the guard and `act status` need, in one read.
function Get-InputSnapshot {
  $snap = @{
    available = $false; humanIdleMs = [int64]-1; ownIdleMs = [int64]-1; injectedOtherIdleMs = [int64]-1
    humanBurst = 0; keyBurst = 0; mouseBurst = 0; lastHumanKey = $false; events = 0; failure = ''
  }
  try {
    $snap['available'] = [bool]([SeeActInputWatch]::Available)
    if (-not $snap['available']) { $snap['failure'] = [string]([SeeActInputWatch]::Failure); return $snap }
    $snap['humanIdleMs'] = [int64]([SeeActInputWatch]::HumanIdleMs())
    $snap['ownIdleMs'] = [int64]([SeeActInputWatch]::OwnIdleMs())
    $snap['injectedOtherIdleMs'] = [int64]([SeeActInputWatch]::InjectedOtherIdleMs())
    $snap['humanBurst'] = [int]([SeeActInputWatch]::HumanEvents(600, 0))
    $snap['keyBurst'] = [int]([SeeActInputWatch]::HumanEvents(600, 1))
    $snap['mouseBurst'] = [int]([SeeActInputWatch]::HumanEvents(600, 2))
    $snap['lastHumanKey'] = [bool]([SeeActInputWatch]::LastHumanWasKey())
    $snap['events'] = [int]([SeeActInputWatch]::EventCount())
  } catch {
    $snap['available'] = $false
    $snap['failure'] = $_.Exception.Message
  }
  return $snap
}

# Record the input event just injected ($Before = LastInputTick captured right
# before the injection). If the tick did not move (input was swallowed), clear
# the mark: a real user input must not be ignored.
function Set-OwnInputMark {
  param([uint32]$Before = 0)
  $now = [WindowsComputerUseNative]::LastInputTick()
  if ($now -ne 0 -and $Before -ne 0 -and $now -ne $Before) {
    $script:OwnInputTick = $now
  } else {
    $script:OwnInputTick = [uint32]0
  }
}

# How long the human has been idle; [int64]::MaxValue means "unknown, but the
# last input was ours". -1 means the OS call failed (fail open: never block on
# unknown).
#
# Two sources, and they answer different questions:
#   * GetLastInputInfo: WHEN the last event was, but it counts our own
#     injections as input (hence the own-input mark, which is also wrong when
#     two actions overlap).
#   * the input watch: WHEN the last HUMAN event was, with our own tagged
#     events removed. When it has an answer, it wins -- it is the ground truth.
#     If the last input was ours it also covers the case where the user has not
#     touched anything for a while (the mark only knows "the last one was ours").
function Get-UserInputIdleMs {
  $idle = [WindowsComputerUseNative]::UserIdleMs()
  if ($idle -lt 0) { return [int64]-1 }
  $watch = Get-InputWatchHumanIdleMs
  $ours = ($script:OwnInputTick -ne 0 -and [WindowsComputerUseNative]::LastInputTick() -eq $script:OwnInputTick)
  if ($ours) {
    if ($watch -ge 0) { return [int64]$watch }
    return [int64]::MaxValue
  }
  # Not ours (or the mark is stale): take the more recent of the two answers.
  if ($watch -ge 0 -and $watch -lt $idle) { return [int64]$watch }
  return [int64]$idle
}

function Wait-UserQuiet {
  param([string]$Why = '这一步')
  if (-not $script:WcuTypingGuard) { return }
  if ($script:WcuForce) { return }
  $quiet = [int]$script:WcuTypingGuardQuietMs
  if ($quiet -lt 200) { $quiet = 200 }
  $wait = [int]$script:WcuTypingGuardWaitMs
  if ($wait -lt 0) { $wait = 0 }
  $burstMin = [int]$script:WcuTypingGuardBurst
  if ($burstMin -lt 1) { $burstMin = 1 }
  $idle = Get-UserInputIdleMs
  if ($idle -lt 0) { return }
  if ($idle -ge $quiet -and (Get-InputBurstCount 600) -lt $burstMin) { return }
  $deadline = [DateTime]::UtcNow.AddMilliseconds($wait)
  $burst = 0
  while ($true) {
    if ($env:WCU_CANCEL_EVENT) { [WindowsComputerUseNative]::ThrowIfCancelled() }
    Start-Sleep -Milliseconds 100
    $idle = Get-UserInputIdleMs
    if ($idle -lt 0) { return }
    $burst = Get-InputBurstCount 600
    if ($idle -ge $quiet -and $burst -lt $burstMin) { return }
    if ([DateTime]::UtcNow -ge $deadline) { break }
  }
  $shown = if ($idle -eq [int64]::MaxValue) { 0 } else { $idle }
  # Say WHICH signal fired: "kept clicking" needs a different reaction (finish
  # what you are doing) than "typed a second ago" (wait a moment).
  $detail = if ($burst -ge $burstMin) {
    '近 0.6 秒里你按了/点了 {0} 次（最后一次在 {1} ms 前），还在连续操作' -f $burst, $shown
  } else {
    '最后一次键鼠在 {0} ms 前，还没安静到 {1} ms' -f $shown, $quiet
  }
  throw ("USER_TYPING: 你正在输入（{0}）—— {1}**没有切前台、也没有发任何输入**，屏幕和输入框都还是你离开时的样子。等你停手约 1 秒我再动，或者你直接说要现在切、我就加 force:true 再试。别原样重试。" -f $detail, $Why)
}

function Start-Input {
  param([object]$InputObject, [long]$Hwnd, [switch]$NoActivate)
  Assert-TargetHwndPrivilegeAllowed -Hwnd $Hwnd -What 'This real input'
  # 拟人轨迹开关（2026-12-07 · P2）：每个输入动作现读，默认关；Move-ToPoint 看这个全局。
  $script:Humanize = [bool](Get-Prop $InputObject 'humanize' $false)
  Wait-UserQuiet -Why '这次真实输入 '
  $cursor = New-Object WindowsComputerUseNative+POINT
  [void][WindowsComputerUseNative]::GetCursorPos([ref]$cursor)
  $state = @{ user = [WindowsComputerUseNative]::GetForegroundWindow().ToInt64(); target = [int64]$Hwnd; keep = [bool](Get-Prop $InputObject 'activate' $false)
    cursor = $cursor; moved = $null; borrowed = $false; procId = (Get-WindowProcessId $Hwnd); popups = @() }

  # P0-1：目标窗口被同进程模态窗禁用时，真实输入会被系统吞掉 —— 宁可拒绝，并说清是谁挡着。
  # force:true 越过（用于确认「就是要发给这个被禁用的窗口」的极少数场合）。
  $modal = @(Get-ModalBlockers -Hwnd $Hwnd -ProcessId $state.procId)
  if ($modal.Count -gt 0) {
    $script:LastModalBlockers = $modal
    if (-not [bool](Get-Prop $InputObject 'force' $false)) {
      $who = (@($modal | ForEach-Object {
        $label = if ($_.title) { $_.title } else { "hwnd $($_.hwnd)" }
        "$label ($($_.x),$($_.y) $($_.w)x$($_.h))"
      }) -join ' / ')
      throw "TARGET_DISABLED: blocked by a modal dialog of the same process: $who — the target window (HWND $Hwnd) is disabled, so its input would be swallowed and nothing was sent. Handle that dialog first (act click ocr:确定, or click its button), then repeat this action; pass force:true to send anyway."
    }
  }
  $script:LastModalBlockers = @()
  if ($state.target -and $state.user -ne $state.target) {
    $state.popups = @([WindowsComputerUseNative]::VisiblePopups([uint32]$state.procId))
    if (-not $NoActivate -and -not (Set-WindowForeground ([pscustomobject]@{ nativeWindowHandle = $state.target }))) {
      $fgDiag = $script:LastForegroundDiag
      $fgWhy = if ($fgDiag -and $fgDiag.isNull) { 'no foreground window' } else { 'Windows foreground lock' }
      $fgText = Format-ForegroundDiagnostic $fgDiag
      throw "The target window could not be brought to the foreground ($fgWhy), so no input was sent. $fgText. Try again, or call activate_window first."
    }
    $state.borrowed = $true
  }
  return $state
}

# Real input lands on whatever shows at the point. With the target in front,
# the point must show the target or a window of its process (its menu, list or
# dialog); otherwise nothing is sent. WindowFromPoint skips the DSH indicator,
# which is layered and click-through.
function Assert-PointOnTarget {
  param([int]$X, [int]$Y, [long]$Target)
  if (-not $Target) { return }
  $hit = Get-RootWindowAt $X $Y
  if ($hit -eq $Target -or ((Get-WindowProcessId $hit) -eq (Get-WindowProcessId $Target))) { return }
  # 这个点压根不在目标窗口上（给了窗口外的坐标）→ WINDOW_MISMATCH，处置是「activate 或换一个
  # 目标窗口内的点」；点在目标矩形内、但被别的窗口盖在上头 → 才是 POINT_COVERED。
  # 为什么值得分开（2026-11-19 实测）：点窗口外 (12,1072) 时是否报 WINDOW_MISMATCH 取决于
  # element_info 有没有及时答上来 —— 后台忙（闸门里连跑几十组）它超时了，就退到这里统一报
  # POINT_COVERED，回执从「换点/切前台」变成了「把挡住的窗口挪开」，同一个动作两种说法。
  $targetRect = New-Object WindowsComputerUseNative+RECT
  if ([WindowsComputerUseNative]::GetWindowRect([IntPtr]$Target, [ref]$targetRect)) {
    $inside = ($X -ge $targetRect.left -and $X -lt $targetRect.right -and $Y -ge $targetRect.top -and $Y -lt $targetRect.bottom)
    if (-not $inside) {
      throw "WINDOW_MISMATCH: ($X,$Y) is outside the target window (HWND $Target, $($targetRect.left),$($targetRect.top) $($targetRect.right - $targetRect.left)x$($targetRect.bottom - $targetRect.top)): the point belongs to whatever window covers that spot, so no input was sent. Call activate first (bring the target forward and pick a point inside it), or pass allowForeignWindow:true to click there anyway."
    }
  }
  $title = New-Object System.Text.StringBuilder 256
  [void][WindowsComputerUseNative]::GetWindowText([IntPtr]$hit, $title, 256)
  $class = New-Object System.Text.StringBuilder 128
  [void][WindowsComputerUseNative]::GetClassName([IntPtr]$hit, $class, 128)
  throw "POINT_COVERED: ($X,$Y) shows another window ('$($title.ToString())', class $($class.ToString()), HWND $hit) above the target, so no input was sent. Move or close that window, or pick a point of the target that is not covered."
}

# After real input: put the pointer back if it is still where DSH left it, and
# give the foreground back (see the section note). Adds pointer/foreground to
# the result, saying what was done.
function Complete-Input {
  param([hashtable]$State, [System.Collections.IDictionary]$Result)
  $target = if ($State.target) { $State.target } else { [WindowsComputerUseNative]::GetForegroundWindow().ToInt64() }
  if ($target) { $script:InputWindow = @{ series = $script:WcuSeries; hwnd = [int64]$target; at = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() } }
  if ($null -ne $State.moved) {
    $now = New-Object WindowsComputerUseNative+POINT
    [void][WindowsComputerUseNative]::GetCursorPos([ref]$now)
    if ($now.x -eq $State.moved.x -and $now.y -eq $State.moved.y) {
      [void][WindowsComputerUseNative]::SetCursorPos($State.cursor.x, $State.cursor.y)
      $Result['pointer'] = 'returned'
    } else { $Result['pointer'] = 'left where the user moved it' }
  }
  if (-not $State.borrowed) { return }
  if ($State.keep) { $Result['foreground'] = 'kept in front (activate:true)'; return }
  # Let the target handle the input before deciding.
  $ignored = [UIntPtr]::Zero
  for ($i = 0; $i -lt 2; $i++) { [void][WindowsComputerUseNative]::SendMessageTimeout([IntPtr]$State.target, 0, [UIntPtr]::Zero, [IntPtr]::Zero, 2, 1000, [ref]$ignored) }
  $front = [WindowsComputerUseNative]::GetForegroundWindow().ToInt64()
  if ((Get-WindowProcessId $front) -ne $State.procId) { $Result['foreground'] = 'left: another window is in front now'; return }
  $opened = @([WindowsComputerUseNative]::VisiblePopups([uint32]$State.procId) | Where-Object { $State.popups -notcontains $_ })
  if ([WindowsComputerUseNative]::InMenuMode([IntPtr]$State.target) -or $opened.Count) { $Result['foreground'] = 'kept in front: a menu, list or dialog it opened is showing'; return }
  if (-not ([WindowsComputerUseNative]::IsWindow([IntPtr]$State.user) -and [WindowsComputerUseNative]::IsWindowVisible([IntPtr]$State.user))) { $Result['foreground'] = 'kept in front: the window that was in front is gone'; return }
  # A minimized window CAN be made foreground (fixture T12, 2026-12-23), but handing the
  # foreground back to one leaves the desktop with no usable active window -- don't.
  if ([WindowsComputerUseNative]::IsIconic([IntPtr]$State.user)) { $Result['foreground'] = 'kept in front: the window that was in front is minimized now'; return }
  $Result['foreground'] = if ([WindowsComputerUseNative]::GiveForeground([IntPtr]$State.user)) { 'returned' } else { 'kept in front: Windows refused to switch back' }
}

# Raise whatever this session may still be holding down.
#
# Why it exists: an interrupted drag leaves the desktop with a mouse button down.
# Every later click the user makes then becomes part of that drag, and the next
# action lands somewhere else. An Esc stop kills this backend mid-action, so the
# action's own cleanup never runs; this is the idempotent cleanup instead. It is
# called on warm-up, on re-arm and right before the backend exits — at most one
# key-up per button Windows still reports down, no foreground switch, no guard
# (it must work after a stop too).
# Modifiers are only released when Windows still reports them down, so a human
# holding Shift for their own reasons is not disturbed; same for the buttons.
function Invoke-ReleaseInput {
  $released = New-Object System.Collections.Generic.List[string]
  $injectBefore = [WindowsComputerUseNative]::LastInputTick()
  # Only lift a button Windows still reports down: a clean desktop gets no synthetic
  # input at all, so this never wakes the "someone is typing" guard on a quiet machine.
  foreach ($pair in @(
    @{ name = 'left'; vk = [byte]0x01; flag = [WindowsComputerUseNative]::MOUSEEVENTF_LEFTUP },
    @{ name = 'right'; vk = [byte]0x02; flag = [WindowsComputerUseNative]::MOUSEEVENTF_RIGHTUP },
    @{ name = 'middle'; vk = [byte]0x04; flag = [WindowsComputerUseNative]::MOUSEEVENTF_MIDDLEUP }
  )) {
    if (([WindowsComputerUseNative]::GetAsyncKeyState([int]$pair.vk) -band 0x8000) -eq 0) { continue }
    if ([WindowsComputerUseNative]::SendMouseEvent(0, 0, [uint32]$pair.flag, 0) -eq 1) { $released.Add($pair.name) }
  }
  foreach ($pair in @(
    @{ name = 'shift'; vk = [byte]0x10 }, @{ name = 'ctrl'; vk = [byte]0x11 },
    @{ name = 'alt'; vk = [byte]0x12 }, @{ name = 'win'; vk = [byte]0x5B }
  )) {
    if (([WindowsComputerUseNative]::GetAsyncKeyState([int]$pair.vk) -band 0x8000) -ne 0) {
      [WindowsComputerUseNative]::SendTaggedKey($pair.vk, [WindowsComputerUseNative]::KEYEVENTF_KEYUP)
      $released.Add($pair.name)
    }
  }
  # A mouse capture left open turns the whole desktop into a drag as well.
  [void][WindowsComputerUseNative]::ReleaseCapture()
  # These key-ups are ours, not the human's: without this mark the next action would be
  # refused as USER_TYPING for a second after every warm-up / re-arm.
  if ($released.Count -gt 0) { Set-OwnInputMark -Before $injectBefore }
  return ([ordered]@{ ok = $true; action = "release_input"; released = @($released.ToArray()) })
}

# A background element action whose UIA provider may take the foreground or
# the pointer on its own: whatever it took is given back, except while a menu
# or list the call opened is showing. The report goes to $script:BackgroundReport.
function Invoke-Guarded {
  param([scriptblock]$Call, [object]$Element, [int]$SettleMs = 0)
  $front = [WindowsComputerUseNative]::GetForegroundWindow().ToInt64()
  $cursor = New-Object WindowsComputerUseNative+POINT
  [void][WindowsComputerUseNative]::GetCursorPos([ref]$cursor)
  $procId = [uint32](Invoke-Safe { $Element.Current.ProcessId } 0)
  $popups = @([WindowsComputerUseNative]::VisiblePopups($procId))
  $script:BackgroundReport = [ordered]@{}
  try { return (& $Call) }
  finally {
    $now = New-Object WindowsComputerUseNative+POINT
    [void][WindowsComputerUseNative]::GetCursorPos([ref]$now)
    if ($now.x -ne $cursor.x -or $now.y -ne $cursor.y) {
      $box = Convert-Rect (Invoke-Safe { $Element.Current.BoundingRectangle } $null)
      if ($null -ne $box -and $now.x -ge $box.x - 2 -and $now.y -ge $box.y - 2 -and $now.x -le $box.x + $box.width + 2 -and $now.y -le $box.y + $box.height + 2) {
        [void][WindowsComputerUseNative]::SetCursorPos($cursor.x, $cursor.y)
        $script:BackgroundReport['pointer'] = 'returned (the app moved it)'
      }
    }
    # WinForms 的 UIA pattern（实测 select 与 toggle）会把窗口抬到前台，而且有时是
    # 在 UIA 调用返回之后才由它的消息循环处理（实测约 116–144ms）。只查一次会漏掉，
    # 紧接着的动作又会把「已经被抬上来的它」当成原来的前台，就再也还不回去了。
    # 需要保障的动作多观察一个短窗口：看到它抬上来就当场还回去，直到观察窗结束。
    $after = [WindowsComputerUseNative]::GetForegroundWindow().ToInt64()
    $watchUntil = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(0, $SettleMs))
    while ($true) {
      if ($after -ne $front -and $procId -and (Get-WindowProcessId $after) -eq $procId -and $front -and [WindowsComputerUseNative]::IsWindow([IntPtr]$front)) {
        $opened = @([WindowsComputerUseNative]::VisiblePopups($procId) | Where-Object { $popups -notcontains $_ })
        if ([WindowsComputerUseNative]::InMenuMode([IntPtr]$after) -or $opened.Count) {
          $script:BackgroundReport['foreground'] = 'kept: the app came forward and a menu, list or dialog it opened is showing'
          break
        }
        $script:BackgroundReport['foreground'] = if ([WindowsComputerUseNative]::GiveForeground([IntPtr]$front)) { 'returned (the app had come forward)' }
          else { 'kept: the app came forward and Windows refused to switch back' }
      }
      if ($SettleMs -le 0 -or [DateTime]::UtcNow -ge $watchUntil) { break }
      Start-Sleep -Milliseconds 15
      $after = [WindowsComputerUseNative]::GetForegroundWindow().ToInt64()
    }
  }
}

# A Win32 or WinForms push button, check box or radio button takes BM_CLICK in
# its own message queue: no pointer, no foreground (measured on WinForms; the
# managed UIA proxy's Invoke calls SetForegroundWindow instead). Posted, so a
# dialog the click opens cannot hold the call; WM_NULL then waits until the
# button has handled it. $null when the element is no such button.
function Invoke-NativeButton {
  param([object]$Element)
  $hwnd = Invoke-Safe { [int64]$Element.Current.NativeWindowHandle } 0
  if (-not $hwnd) { return $null }
  $class = New-Object System.Text.StringBuilder 128
  [void][WindowsComputerUseNative]::GetClassName([IntPtr]$hwnd, $class, 128)
  if ($class.ToString() -notmatch '^(Button|WindowsForms10\.BUTTON\..*)$') { return $null }
  # BS_GROUPBOX (7) frames other controls and takes no click.
  if (([WindowsComputerUseNative]::GetWindowLong([IntPtr]$hwnd, -16) -band 0xF) -eq 7) { return $null }
  if (-not [WindowsComputerUseNative]::IsWindowEnabled([IntPtr]$hwnd)) { throw 'ELEMENT_DISABLED: the button is disabled; it does not respond to clicks.' }
  [void](Test-Failsafe)
  if (-not [WindowsComputerUseNative]::PostMessageW([IntPtr]$hwnd, [WindowsComputerUseNative]::BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)) { return $null }
  $ignored = [UIntPtr]::Zero
  [void][WindowsComputerUseNative]::SendMessageTimeout([IntPtr]$hwnd, 0, [UIntPtr]::Zero, [IntPtr]::Zero, 2, 2000, [ref]$ignored)
  return 'BM_CLICK'
}

$script:NativeEditClass = '^(Edit|RichEdit\w*|WindowsForms10\.EDIT\..*|WindowsForms10\.RichEdit\w*\..*)$'

# A Win32 edit or rich edit takes its text through EM_SETSEL + EM_REPLACESEL,
# as typing would (the change notifications fire), with no focus, foreground
# or clipboard. $null when the element is no such control.
function Set-NativeEditText {
  param([object]$Element, [string]$Value)
  $hwnd = Invoke-Safe { [int64]$Element.Current.NativeWindowHandle } 0
  if (-not $hwnd) { return $null }
  $class = New-Object System.Text.StringBuilder 128
  [void][WindowsComputerUseNative]::GetClassName([IntPtr]$hwnd, $class, 128)
  if ($class.ToString() -notmatch $script:NativeEditClass) { return $null }
  # ES_READONLY (0x0800)
  if (([WindowsComputerUseNative]::GetWindowLong([IntPtr]$hwnd, -16) -band 0x0800) -ne 0) { throw 'ELEMENT_READ_ONLY: the field is read-only; it takes no value.' }
  if (-not [WindowsComputerUseNative]::IsWindowEnabled([IntPtr]$hwnd)) { throw 'ELEMENT_DISABLED: the field is disabled; it takes no value.' }
  [void](Test-Failsafe)
  $ignored = [UIntPtr]::Zero
  if ([WindowsComputerUseNative]::SendMessageTimeout([IntPtr]$hwnd, [WindowsComputerUseNative]::EM_SETSEL, [UIntPtr]::Zero, [IntPtr](-1), 2, 2000, [ref]$ignored) -eq [IntPtr]::Zero) { return $null }
  if ([WindowsComputerUseNative]::SendMessageTimeoutW([IntPtr]$hwnd, [WindowsComputerUseNative]::EM_REPLACESEL, [IntPtr]1, $Value, 2, 2000, [ref]$ignored) -eq [IntPtr]::Zero) { return $null }
  return 'EM_REPLACESEL'
}

# Typing without the keyboard: when the control with the focus in the window
# the text goes to is a Win32 edit, EM_REPLACESEL puts the text at its caret
# (in place of the selection), as typing or a paste would, with no pointer,
# keyboard, clipboard or foreground. Text with line breaks is left to real
# input, since a single-line edit handles Enter on its own. $null when this
# does not apply; else the edit and how much its length grew.
function Set-FocusedEditText {
  param([long]$Hwnd, [string]$Text, [bool]$Clear = $false)
  Assert-TargetHwndPrivilegeAllowed -Hwnd $Hwnd -What 'Typing into this control'
  if (-not $Hwnd -or $Text -match "[`r`n]") { return $null }
  $focus = [WindowsComputerUseNative]::FocusedWindow([IntPtr]$Hwnd).ToInt64()
  if (-not $focus -or (Get-RootWindow $focus) -ne $Hwnd) { return $null }
  $class = New-Object System.Text.StringBuilder 128
  [void][WindowsComputerUseNative]::GetClassName([IntPtr]$focus, $class, 128)
  if ($class.ToString() -notmatch $script:NativeEditClass) { return $null }
  # ES_READONLY (0x0800)
  if (([WindowsComputerUseNative]::GetWindowLong([IntPtr]$focus, -16) -band 0x0800) -ne 0 -or -not [WindowsComputerUseNative]::IsWindowEnabled([IntPtr]$focus)) { return $null }
  [void](Test-Failsafe)
  $reply = [UIntPtr]::Zero
  if ([WindowsComputerUseNative]::SendMessageTimeout([IntPtr]$focus, [WindowsComputerUseNative]::WM_GETTEXTLENGTH, [UIntPtr]::Zero, [IntPtr]::Zero, 2, 2000, [ref]$reply) -eq [IntPtr]::Zero) { return $null }
  $before = [double]$reply.ToUInt64()
  $ignored = [UIntPtr]::Zero
  # 整串替换（clear:true 的语义）：EM_SETSEL(0,-1) 全选，再 EM_REPLACESEL 盖掉。
  # 2026-11-21：以前这一步全靠调用方先发的 ctrl+a —— 那是**另一次**前台按键，丢了或落到别的
  # 窗口上时，EM_REPLACESEL 会把新值叠在旧值后面（值尾多字符 / 「新值叠旧值」都归这一类）。
  # 全选放进同一次后台调用里，就没有「两次调用之间丢了」这段缝；clear:false（追加）保持原样。
  if ($Clear) {
    if ([WindowsComputerUseNative]::SendMessageTimeout([IntPtr]$focus, [WindowsComputerUseNative]::EM_SETSEL, [UIntPtr]::Zero, [IntPtr](-1), 2, 2000, [ref]$ignored) -eq [IntPtr]::Zero) { return $null }
  }
  if ([WindowsComputerUseNative]::SendMessageTimeoutW([IntPtr]$focus, [WindowsComputerUseNative]::EM_REPLACESEL, [IntPtr]1, $Text, 2, 2000, [ref]$ignored) -eq [IntPtr]::Zero) { return $null }
  [void][WindowsComputerUseNative]::SendMessageTimeout([IntPtr]$focus, [WindowsComputerUseNative]::WM_GETTEXTLENGTH, [UIntPtr]::Zero, [IntPtr]::Zero, 2, 2000, [ref]$reply)
  return @{ hwnd = $focus; grew = [int]([double]$reply.ToUInt64() - $before) }
}

function Get-CredentialGuard {
  # 0.29.0 · D 凭据防线：这一下打字是不是在「只有人能填」的框里。
  #   密码框（UIA IsPassword）和验证码 / 动态码类输入框 —— 密码不该经过模型，
  #   验证码是「证明人在场」的那一步，AI 自己输就把这道防线废掉了。
  # 返回 $null（不是敏感框）或 @{ reason = 'password' | 'verification-code'; label; detail }。
  param([System.Windows.Automation.AutomationElement]$Control)
  if ($null -eq $Control) { return $null }
  $isPassword = [bool](Invoke-Safe { [bool]$Control.Current.IsPassword } $false)
  $label = ''
  foreach ($prop in @('Name', 'AutomationId', 'HelpText', 'ItemStatus')) {
    $value = Invoke-Safe { [string]$Control.Current.$prop } ''
    if (-not [string]::IsNullOrWhiteSpace($value)) { $label = ($label + ' ' + $value).Trim() }
  }
  if ($isPassword) {
    return @{ reason = 'password'; label = $label; detail = '目标框是密码框（UIA 报 IsPassword）' }
  }
  if ($label -match '(?i)验证码|校验码|动态码|短信码|图形码|captcha|verification\s*code|one[\s-]?time\s*code|\botp\b') {
    return @{ reason = 'verification-code'; label = $label; detail = "目标框像是验证码 / 动态码输入（标签：$label）" }
  }
  return $null
}

function Get-BestTextControl {
  # Pick the most likely text-input control inside a window: the largest
  # (by bounding-box area) enabled Edit or Document control.
  param([System.Windows.Automation.AutomationElement]$Window)
  $cands = New-Object System.Collections.Generic.List[object]
  try {
    $cond1 = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::ControlTypeProperty), ([System.Windows.Automation.ControlType]::Edit)
    $cond2 = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::ControlTypeProperty), ([System.Windows.Automation.ControlType]::Document)
    $orCond = New-Object System.Windows.Automation.OrCondition ($cond1, $cond2)
    $enabledCond = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::IsEnabledProperty), $true
    $cond = New-Object System.Windows.Automation.AndCondition ($orCond, $enabledCond)
    $coll = $Window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    for ($i = 0; $i -lt $coll.Count; $i++) {
      $el = $coll.Item($i)
      $rect = Convert-Rect (Invoke-Safe { $el.Current.BoundingRectangle } $null)
      $area = 0
      if ($null -ne $rect) { $area = [int64]$rect.width * [int64]$rect.height }
      $cands.Add([pscustomobject]@{ el = $el; area = $area })
    }
  } catch {
    return $null
  }
  if ($cands.Count -eq 0) { return $null }
  return ($cands | Sort-Object area -Descending | Select-Object -First 1).el
}

function Get-FocusedTextControlInWindow {
  # The text control that currently holds keyboard focus **inside this window**
  # (or $null). Used to read back what was just typed when the caller did not
  # name an element: the type went to the focused control, so reading any other
  # control would answer a different question.
  param([System.Windows.Automation.AutomationElement]$Window)
  $el = Invoke-Safe { [System.Windows.Automation.AutomationElement]::FocusedElement } $null
  if ($null -eq $el) { return $null }
  $type = Invoke-Safe { $el.Current.ControlType } $null
  if ($null -eq $type) { return $null }
  # ControlType.Id numbers: 50004 = Edit, 50030 = Document. Compare ids, not
  # objects: -eq on two AutomationIdentifier instances is not guaranteed.
  $typeId = Invoke-Safe { [int]$type.Id } 0
  if ($typeId -ne 50004 -and $typeId -ne 50030) { return $null }
  # Same process is enough to call it "the window we typed into": the focused
  # control lives in that window's process, and a cross-process false positive
  # would need another app's text box to hold focus at the same moment.
  $elPid = Invoke-Safe { [int]$el.Current.ProcessId } 0
  $winPid = Invoke-Safe { [int]$Window.Current.ProcessId } 0
  if ($elPid -ne 0 -and $winPid -ne 0 -and $elPid -ne $winPid) { return $null }
  return $el
}

function Focus-TextControl {
  # Set keyboard focus on the window's main text control. Returns the
  # control type name when focus was set, else $null.
  param([System.Windows.Automation.AutomationElement]$Window)
  $el = Get-BestTextControl $Window
  if ($null -eq $el) { return $null }
  [void](Test-Failsafe)
  $ok = Invoke-Safe { $el.SetFocus(); $true } $false
  if (-not $ok) { return $null }
  Start-Sleep -Milliseconds 80
  $focused = Invoke-Safe { [bool]$el.Current.HasKeyboardFocus } $false
  if (-not $focused) { return $null }
  return (Get-ControlTypeName (Invoke-Safe { $el.Current.ControlType } $null))
}

# ============================================================================
# Homing: remember window rects when observed, compensate coordinates when
# the window moved between observation and action (desktop-touch-mcp Tier 1).
# ============================================================================

$script:WindowCache = @{}   # hwnd -> @{ x=..; y=..; ts=.. }
$script:OcrAwait = $null    # WinRT AsTask helper (filled lazily by Get-OcrEngine)

# ============================================================================
# Target-window resolution cache (2026-11-10, P0 #2)
#
# Every find/click/activate resolves "title/pid -> hwnd". The old path called
# Get-NativeWindowList twice per call (Get-ObservationWindow and again inside
# Resolve-TargetWindow): ~300 top-level windows x 6 native calls each, measured
# 200-500 ms - half of a window-scoped find's 1.0 s and most of a click's 0.35 s.
# Cache the resolution for 2 s under the selector, and validate identity on every
# hit (IsWindow + pid + title re-read) so a recycled hwnd or a title change
# (Kingdee "金蝶云星空 登录" -> "金蝶云星空") re-resolves instead of acting on
# the wrong window. Geometry/visibility are re-read from the hwnd on every hit
# (GetWindowRect is microseconds), so a click never uses a stale rectangle.
# ============================================================================
$script:TargetWindowCache = @{}          # key -> @{ hwnd=; pid=; ts=; kind=; }
$script:TargetWindowCacheTtlMs = 2000
$script:TargetWindowCacheHits = 0
$script:TargetWindowCacheMisses = 0
# hwnd -> @{ element=AutomationElement; ts= } ：省掉每次动作一次的 FromHandle（0.3–0.5 s）
$script:RootElementCache = @{}

function Get-TargetCacheKey {
  param([object]$InputObject, [string]$Kind = 'target')
  $title = ([string](Get-Prop $InputObject 'windowTitle' '')).Trim().ToLowerInvariant()
  $titleNot = ([string](Get-Prop $InputObject 'windowTitleNot' '')).Trim().ToLowerInvariant()
  $procId = Get-Prop $InputObject 'processId' $null
  $hwnd = Get-Prop $InputObject 'nativeWindowHandle' $null
  return "$Kind|t:$title|n:$titleNot|p:$procId|h:$hwnd"
}

function Get-TargetCacheTtl {
  param([object]$InputObject)
  $raw = if ($null -ne $InputObject) { Get-Prop $InputObject 'targetCacheMs' $null } else { $null }
  if ($null -ne $raw) {
    $ms = [int]$raw
    if ($ms -le 0) { return 0 }
    return [Math]::Min($ms, 60000)
  }
  return $script:TargetWindowCacheTtlMs
}

function Get-WindowInfoFromHwnd {
  # One top-level window in the same shape Get-NativeWindowList returns.
  # Used for cache-hit refresh and for event candidates (cheap: no enumeration).
  param([long]$Hwnd, [switch]$RecordObservation)
  $ptr = [IntPtr]$Hwnd
  if (-not [WindowsComputerUseNative]::IsWindow($ptr)) { return $null }
  $ownerId = [uint32]0
  [void][WindowsComputerUseNative]::GetWindowThreadProcessId($ptr, [ref]$ownerId)
  if (-not $ownerId) { return $null }
  $title = New-Object System.Text.StringBuilder 2048
  [void][WindowsComputerUseNative]::GetWindowText($ptr, $title, $title.Capacity)
  $class = New-Object System.Text.StringBuilder 256
  [void][WindowsComputerUseNative]::GetClassName($ptr, $class, $class.Capacity)
  $rect = New-Object WindowsComputerUseNative+RECT
  if (-not [WindowsComputerUseNative]::GetWindowRect($ptr, [ref]$rect)) { return $null }
  $visible = [WindowsComputerUseNative]::IsWindowVisible($ptr)
  $foreground = [WindowsComputerUseNative]::GetForegroundWindow()
  $box = [ordered]@{ x=$rect.left; y=$rect.top; width=$rect.right-$rect.left; height=$rect.bottom-$rect.top; centerX=($rect.left+$rect.right)/2; centerY=($rect.top+$rect.bottom)/2 }
  if ($RecordObservation) {
    $script:WindowCache[[string]$Hwnd] = @{ x=$rect.left; y=$rect.top; ts=[DateTimeOffset]::Now.ToUnixTimeMilliseconds() }
  }
  return [ordered]@{
    id="uia:hwnd:${Hwnd}:pid:${ownerId}"; depth=1; name=$title.ToString(); className=$class.ToString(); controlType='Window'
    processId=$ownerId; nativeWindowHandle=$Hwnd; boundingBox=$box
    isEnabled=[WindowsComputerUseNative]::IsWindowEnabled($ptr)
    isOffscreen=(-not $visible -or [WindowsComputerUseNative]::IsIconic($ptr))
    hasKeyboardFocus=($foreground -eq $ptr); source='win32'
  }
}

function Get-CachedTargetWindow {
  param([object]$InputObject, [string]$Kind = 'target')
  $ttl = Get-TargetCacheTtl $InputObject
  if ($ttl -le 0) { return $null }
  $key = Get-TargetCacheKey $InputObject $Kind
  $entry = $script:TargetWindowCache[$key]
  if ($null -eq $entry) { return $null }
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  if (($now - [int64]$entry.ts) -gt $ttl) { [void]$script:TargetWindowCache.Remove($key); return $null }
  $ptr = [IntPtr]([int64]$entry.hwnd)
  if (-not [WindowsComputerUseNative]::IsWindow($ptr)) { [void]$script:TargetWindowCache.Remove($key); return $null }
  $owner = [uint32]0
  [void][WindowsComputerUseNative]::GetWindowThreadProcessId($ptr, [ref]$owner)
  if ([int]$owner -ne [int]$entry.pid) { [void]$script:TargetWindowCache.Remove($key); return $null }
  # 'foreground'/'work' are not selector targets: the hwnd itself is the identity.
  if ($Kind -eq 'foreground' -and [WindowsComputerUseNative]::GetForegroundWindow().ToInt64() -ne [int64]$entry.hwnd) { [void]$script:TargetWindowCache.Remove($key); return $null }
  if ($Kind -eq 'work' -and (Get-WorkWindow) -ne [int64]$entry.hwnd) { [void]$script:TargetWindowCache.Remove($key); return $null }
  $info = Get-WindowInfoFromHwnd -Hwnd ([int64]$entry.hwnd)
  if ($null -eq $info) { [void]$script:TargetWindowCache.Remove($key); return $null }
  if ($Kind -eq 'target' -and -not (Test-TargetMatch -Info $info -InputObject $InputObject)) { [void]$script:TargetWindowCache.Remove($key); return $null }
  $script:TargetWindowCacheHits++
  return $info
}

function Set-CachedTargetWindow {
  param([object]$InputObject, [object]$Info, [string]$Kind = 'target')
  if ($null -eq $Info) { return }
  $ttl = Get-TargetCacheTtl $InputObject
  if ($ttl -le 0) { return }
  $key = Get-TargetCacheKey $InputObject $Kind
  $script:TargetWindowCache[$key] = @{
    hwnd = [int64]$Info.nativeWindowHandle; pid = [int]$Info.processId
    ts = [DateTimeOffset]::Now.ToUnixTimeMilliseconds(); kind = $Kind
  }
  if ($script:TargetWindowCache.Count -gt 64) {
    $old = $script:TargetWindowCache.GetEnumerator() | Sort-Object { [int64]$_.Value.ts } | Select-Object -First 16
    foreach ($pair in $old) { [void]$script:TargetWindowCache.Remove($pair.Key) }
  }
}

# ============================================================================
# Event-driven waiting (2026-11-10, P0 #1)
#
# WinEvent hook lives in WcuWinEvents (C#, see $script:WcuCs). The callback must
# be C#: a PowerShell delegate would fire on a thread without a runspace.
# Out-of-context events are only delivered while the installing thread pumps,
# so every wait below is Pump()-based, never a bare Start-Sleep.
# ============================================================================
$script:LastWaitStats = $null
$script:WinEventPid = 0   # process filter of the running capture (0 = whole desktop)

function Start-WinEventCapture {
  param([object]$InputObject = $null)
  # Process filter: explicit processId > target window's pid > every process (0).
  $procId = 0
  if ($null -ne $InputObject) {
    $procId = [int](Get-Prop $InputObject 'processId' 0)
    if (-not $procId -and (Has-WindowTarget $InputObject)) {
      $hwnd = Get-Prop $InputObject 'nativeWindowHandle' $null
      if ($hwnd) { $procId = [int](Get-WindowProcessId ([int64]$hwnd)) }
    }
    if (-not $procId -and (Has-WindowTarget $InputObject)) {
      try { $info = Get-ObservationWindow $InputObject; if ($null -ne $info) { $procId = [int]$info.processId } } catch { }
    }
  }
  $script:WinEventPid = $procId
  try { return [WcuWinEvents]::Start([uint32]$procId) } catch { return $false }
}

function Get-UsefulWinEvents {
  # A whole-desktop capture sees every app's caret/menu animation; counting those
  # would make an "idle" wait never settle. Without a process filter only
  # window-level events (idObject=0) count as UI activity.
  param([long]$FromSeq, [int]$Max = 256)
  $all = [WcuWinEvents]::Since($FromSeq, $Max)
  if ($script:WinEventPid -ne 0) { return ,$all }
  $out = New-Object System.Collections.Generic.List[object]
  foreach ($evt in $all) { if ([int]$evt.IdObject -eq 0) { $out.Add($evt) } }
  return ,$out
}

function Stop-WinEventCapture {
  try { [WcuWinEvents]::Stop() } catch { }
}

function Get-WinEventWindowCandidates {
  # Top-level windows touched by events since FromSeq (idObject=0). Read each
  # hwnd directly: cheaper than enumerating all windows and misses nothing that
  # the event reported.
  param([long]$FromSeq, [long[]]$KnownHwnds = @())
  $cands = New-Object System.Collections.Generic.List[object]
  $seen = @{}
  foreach ($evt in [WcuWinEvents]::Since($FromSeq, 64)) {
    if ([int]$evt.IdObject -ne 0) { continue }
    $h = [int64]$evt.Hwnd
    if ($h -eq 0) { continue }
    if ($KnownHwnds -contains $h) { continue }
    if ($seen.ContainsKey($h)) { continue }
    $seen[$h] = $true
    $info = Get-WindowInfoFromHwnd -Hwnd $h
    if ($null -ne $info) { $cands.Add($info) }
  }
  return ,$cands
}

function Wait-TargetWindow {
  param([object]$InputObject, [int]$TimeoutMs = 5000, [bool]$Appear = $true, [int]$IntervalMs = 250)
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $events = 0
  $polls = 0
  # One full resolution first: settles "already here / already gone" with no latency.
  # A titled target already resolved within the cache TTL is used as-is (the cache
  # entry is re-validated against the hwnd, so the geometry is current).
  $current = Get-CachedTargetWindow $InputObject 'target'
  if ($null -eq $current) {
    $polls++
    foreach ($info in (Get-NativeWindowList -IncludeInvisible $true -MaxWindows 4096)) {
      if (Test-TargetMatch -Info $info -InputObject $InputObject) { $current = $info; break }
    }
  }
  if ($Appear -and $null -ne $current) { return @{hit=$true; window=$current; waitedMs=0; events=0; polls=1; eventDriven=$false} }
  if (-not $Appear -and $null -eq $current) { return @{hit=$true; window=$null; waitedMs=0; events=0; polls=1; eventDriven=$false} }
  $capture = Start-WinEventCapture $InputObject
  try {
    $lastFull = 0
    $seqMark = if ($capture) { [long][WcuWinEvents]::Seq } else { [long]0 }
    $lastPollMs = 0
    while ($true) {
      $now = [int]$watch.ElapsedMilliseconds
      $remaining = $TimeoutMs - $now
      if ($remaining -le 0) { break }
      $cands = New-Object System.Collections.Generic.List[object]
      if ($capture) {
        $from = $seqMark
        $seqMark = [long][WcuWinEvents]::Seq
        foreach ($info in (Get-WinEventWindowCandidates $from)) { $events++; $cands.Add($info) }
        # Events may not cover every transition (window existed before the hook,
        # provider skipped a notification): full fallback poll every ~450 ms.
        $sincePoll = $now - $lastPollMs
        if (($cands.Count -eq 0 -and $sincePoll -ge 450) -or ($cands.Count -gt 0 -and $sincePoll -ge 1500)) {
          $lastPollMs = $now
          $polls++
          foreach ($info in (Get-NativeWindowList -IncludeInvisible $true -MaxWindows 4096)) { $cands.Add($info) }
        }
      } else {
        $polls++
        foreach ($info in (Get-NativeWindowList -IncludeInvisible $true -MaxWindows 4096)) { $cands.Add($info) }
      }
      $found = $null
      foreach ($info in $cands) {
        if (Test-TargetMatch -Info $info -InputObject $InputObject) { $found = $info; break }
      }
      if ($null -ne $found) { $current = $found }
      if ($Appear -and $null -ne $current) {
        return @{hit=$true; window=$current; waitedMs=[int]$watch.ElapsedMilliseconds; events=$events; polls=$polls; eventDriven=$capture}
      }
      if (-not $Appear) {
        # Absence cannot be proven from events: require a full enumeration that
        # sees no match (and do not re-use the pre-wait snapshot when re-checking
        # after a change).
        $stillThere = $false
        $polls++
        foreach ($info in (Get-NativeWindowList -IncludeInvisible $true -MaxWindows 4096)) {
          if (Test-TargetMatch -Info $info -InputObject $InputObject) { $stillThere = $true; break }
        }
        if (-not $stillThere) {
          return @{hit=$true; window=$null; waitedMs=[int]$watch.ElapsedMilliseconds; events=$events; polls=$polls; eventDriven=$capture}
        }
        $lastPollMs = [int]$watch.ElapsedMilliseconds
        if ($capture) { [void][WcuWinEvents]::Pump([Math]::Min([Math]::Max(20, $IntervalMs), [Math]::Max(1, $remaining))) }
        else { Start-Sleep -Milliseconds ([Math]::Min([Math]::Max(20, $IntervalMs), [Math]::Max(1, $remaining))) }
        continue
      }
      # Short pump slice: the wait re-checks as soon as an event arrives, so slice
      # length is the reaction latency (25 ms here; a 120 ms slice added ~100 ms
      # to every observed window change).
      if ($capture) { [void][WcuWinEvents]::Pump([Math]::Min(25, [Math]::Max(5, $remaining))) }
      else { Start-Sleep -Milliseconds ([Math]::Min([Math]::Max(20, $IntervalMs), [Math]::Max(1, $remaining))) }
    }
    return @{hit=$false; window=$current; waitedMs=[int]$watch.ElapsedMilliseconds; events=$events; polls=$polls; eventDriven=$capture}
  } finally {
    if ($capture) { Stop-WinEventCapture }
  }
}

function Wait-UiIdle {
  param([object]$InputObject = $null, [int]$QuietMs = 120, [int]$TimeoutMs = 3000, [int]$MinMs = 0)
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $capture = Start-WinEventCapture $InputObject
  $events = 0
  try {
    $mark = if ($capture) { [long][WcuWinEvents]::Seq } else { [long]0 }
    $quietStart = 0
    while ($true) {
      $now = [int]$watch.ElapsedMilliseconds
      $remaining = $TimeoutMs - $now
      if ($remaining -le 0) { break }
      $slice = [Math]::Min([Math]::Max(10, $QuietMs), $remaining)
      if ($capture) { [void][WcuWinEvents]::Pump($slice) } else { Start-Sleep -Milliseconds $slice }
      $seqNow = if ($capture) { [long][WcuWinEvents]::Seq } else { [long]0 }
      if ($capture -and $seqNow -ne $mark) {
        $useful = Get-UsefulWinEvents $mark 256
        $mark = $seqNow
        if ($useful.Count -gt 0) {
          $events += $useful.Count
          $quietStart = [int]$watch.ElapsedMilliseconds
        }
      }
      $now2 = [int]$watch.ElapsedMilliseconds
      if (($now2 - $quietStart) -ge $QuietMs -and $now2 -ge $MinMs) {
        return @{settled=$true; timedOut=$false; waitedMs=$now2; quietMs=($now2 - $quietStart); events=$events; eventDriven=$capture}
      }
    }
    return @{settled=$false; timedOut=$true; waitedMs=[int]$watch.ElapsedMilliseconds; quietMs=0; events=$events; eventDriven=$capture}
  } finally {
    if ($capture) { Stop-WinEventCapture }
  }
}

function Wait-ForChange {
  # Pump events for up to Ms; return early once events have been quiet for 60 ms
  # (a re-check right after a change is worth more than an exact poll cadence).
  param([int]$Ms, [long]$SinceSeq = 0)
  if ($Ms -le 0) { return @{sawEvent=$false; waitedMs=0} }
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $seq = $SinceSeq
  $saw = $false
  $lastEventAt = 0
  while ($true) {
    $elapsed = [int]$watch.ElapsedMilliseconds
    if ($elapsed -ge $Ms) { break }
    [void][WcuWinEvents]::Pump([Math]::Max(1, [Math]::Min(25, $Ms - $elapsed)))
    $now = [long][WcuWinEvents]::Seq
    if ($now -ne $seq) {
      if ((Get-UsefulWinEvents $seq 128).Count -gt 0) { $saw = $true; $lastEventAt = [int]$watch.ElapsedMilliseconds }
      $seq = $now
    }
    if ($saw -and ([int]$watch.ElapsedMilliseconds - $lastEventAt) -ge 60) { break }
  }
  return @{sawEvent=$saw; waitedMs=[int]$watch.ElapsedMilliseconds}
}

function Get-FreshWindowRect {
  param([object]$Element)
  if (Get-Prop $Element 'nativeWindowHandle' 0) { return $Element.boundingBox }
  $hwnd = Invoke-Safe { [int64]$Element.Current.NativeWindowHandle } 0
  if ($hwnd) {
    $nativeRect = New-Object WindowsComputerUseNative+RECT
    if ([WindowsComputerUseNative]::GetWindowRect([IntPtr]$hwnd, [ref]$nativeRect)) {
      return [ordered]@{x=$nativeRect.left;y=$nativeRect.top;width=$nativeRect.right-$nativeRect.left;height=$nativeRect.bottom-$nativeRect.top}
    }
  }
  return Convert-Rect (Invoke-Safe { $Element.Current.BoundingRectangle } $null)
}

function Update-WindowCache {
  param([object]$Element)
  $hwnd = if (Get-Prop $Element 'nativeWindowHandle' 0) { [int64]$Element.nativeWindowHandle } else { Invoke-Safe { [int64]$Element.Current.NativeWindowHandle } 0 }
  if (-not ($hwnd -and $hwnd -ne 0)) { return }
  $rect = Get-FreshWindowRect $Element
  if ($null -eq $rect) { return }
  $script:WindowCache[[string]$hwnd] = @{ x = $rect.x; y = $rect.y; ts = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() }
}

function Home-Point {
  # If the target window was observed before and has since moved, shift the
  # given screen point by (dx, dy). Returns @{ x=..; y=..; homed=$null or @{dx=..;dy=..} }.
  param([int]$X, [int]$Y, [object]$Target)
  $result = [ordered]@{ x = $X; y = $Y; homed = $null }
  $hwnd = if (Get-Prop $Target 'nativeWindowHandle' 0) { [int64]$Target.nativeWindowHandle } else { Invoke-Safe { [int64]$Target.Current.NativeWindowHandle } 0 }
  if (-not ($hwnd -and $hwnd -ne 0)) { return $result }
  $key = [string]$hwnd
  $cached = $script:WindowCache[$key]
  if ($null -eq $cached) { return $result }
  $now = Get-FreshWindowRect $Target
  if ($null -eq $now) { return $result }
  $dx = $now.x - [int]$cached.x
  $dy = $now.y - [int]$cached.y
  if ($dx -ne 0 -or $dy -ne 0) {
    $result.x = $X + $dx
    $result.y = $Y + $dy
    $result.homed = [ordered]@{ dx = $dx; dy = $dy }
  }
  return $result
}

# ----------------------------------------------------------------------------
# Window identity guard: when the caller targets a window BY TITLE, remember
# which HWND/PID that title referred to at observation time. If the title now
# resolves to a different HWND/PID (app restarted, window recreated), acting
# on the new window with stale coordinates/focus would be a silent miss or —
# worse — a hit on the wrong app. Fail closed with an identity_changed error.
# ----------------------------------------------------------------------------
$script:WindowIdentity = @{}   # lowercased title -> @{ hwnd=; pid=; ts= }

function Update-WindowIdentity {
  param([object]$InputObject, [object]$Target)
  $title = [string](Get-Prop $InputObject "windowTitle" "")
  if ([string]::IsNullOrWhiteSpace($title) -or $null -eq $Target) { return }
  $hwnd = if (Get-Prop $Target 'nativeWindowHandle' 0) { [int64]$Target.nativeWindowHandle } else { Invoke-Safe { [int64]$Target.Current.NativeWindowHandle } 0 }
  $procId = if (Get-Prop $Target 'processId' 0) { [int]$Target.processId } else { Invoke-Safe { [int]$Target.Current.ProcessId } 0 }
  $script:WindowIdentity[$title.Trim().ToLowerInvariant()] = @{ hwnd = $hwnd; pid = $procId; ts = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() }
}

function Assert-WindowIdentity {
  param([object]$InputObject, [object]$Target)
  $title = [string](Get-Prop $InputObject "windowTitle" "")
  if ([string]::IsNullOrWhiteSpace($title) -or $null -eq $Target) { return }
  $key = $title.Trim().ToLowerInvariant()
  $hwnd = if (Get-Prop $Target 'nativeWindowHandle' 0) { [int64]$Target.nativeWindowHandle } else { Invoke-Safe { [int64]$Target.Current.NativeWindowHandle } 0 }
  $procId = if (Get-Prop $Target 'processId' 0) { [int]$Target.processId } else { Invoke-Safe { [int]$Target.Current.ProcessId } 0 }
  $cached = $script:WindowIdentity[$key]
  if ($null -eq $cached) {
    # First sighting of this title: baseline it, no check.
    $script:WindowIdentity[$key] = @{ hwnd = $hwnd; pid = $procId; ts = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() }
    return
  }
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  if (($now - [int64]$cached.ts) -gt 300000) {
    # Stale baseline (older than 5 min): silently re-baseline rather than
    # failing on a long-ago observation.
    $script:WindowIdentity[$key] = @{ hwnd = $hwnd; pid = $procId; ts = $now }
    return
  }
  if ($hwnd -ne [int64]$cached.hwnd -or $procId -ne [int]$cached.pid) {
    throw "identity_changed: the window titled '$title' is a different window than when last observed (HWND $([int64]$cached.hwnd) -> $hwnd, PID $([int]$cached.pid) -> $procId). The app may have restarted or the window was recreated. Re-observe with snapshot before acting."
  }
  $script:WindowIdentity[$key] = @{ hwnd = $hwnd; pid = $procId; ts = $now }
}

# ============================================================================
# Emergency-stop failsafe: parking the physical cursor in the top-left corner
# of the virtual screen for ~500ms refuses further input actions (the user's
# panic brake). Config: WCU_FAILSAFE=0 disables; WCU_FAILSAFE_CORNER="x,y"
# moves the corner; WCU_FAILSAFE_RADIUS (default 12) and WCU_FAILSAFE_HOLD_MS
# (default 500) tune it.
# ============================================================================

$script:FailsafeFirstSeen = 0

function Test-Failsafe {
  # Quiet actions are cancelled by the host's request/series state. They do not
  # arm the global stop listener; requiring its event here rejects the very
  # first background UIA/BM_CLICK/EM_REPLACESEL call in a real DSH session.
  # Assert-InputAllowed refuses physical input until the host upgrades the lease.
  if ($env:WCU_CANCEL_EVENT -and -not $script:WcuQuiet) { [WindowsComputerUseNative]::ThrowIfCancelled() }
  # Returns $true when an input action is ALLOWED. Throws when the failsafe
  # is engaged (cursor parked in the corner beyond the hold time).
  if ([string]$env:WCU_FAILSAFE -eq '0' -or $script:WcuCornerFailsafe -eq $false) { return $true }
  $radius = 12
  if ("$env:WCU_FAILSAFE_RADIUS" -match '^\d+$') { $radius = [int]$env:WCU_FAILSAFE_RADIUS }
  $holdMs = 500
  if ("$env:WCU_FAILSAFE_HOLD_MS" -match '^\d+$') { $holdMs = [int]$env:WCU_FAILSAFE_HOLD_MS }

  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $cx = $vs.Left
  $cy = $vs.Top
  if ("$env:WCU_FAILSAFE_CORNER" -match '^(-?\d+)\s*,\s*(-?\d+)$') { $cx = [int]$Matches[1]; $cy = [int]$Matches[2] }

  $p = New-Object WindowsComputerUseNative+POINT
  [void][WindowsComputerUseNative]::GetCursorPos([ref]$p)
  $inCorner = [Math]::Abs($p.x - $cx) -le $radius -and [Math]::Abs($p.y - $cy) -le $radius
  if (-not $inCorner) { $script:FailsafeFirstSeen = 0; return $true }
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  if ($script:FailsafeFirstSeen -eq 0) { $script:FailsafeFirstSeen = $now; return $true }
  if (($now - $script:FailsafeFirstSeen) -ge $holdMs) {
    throw "EMERGENCY STOP: the mouse is parked in the failsafe corner ($cx,$cy) and input is refused. Move the mouse away to resume."
  }
  return $true
}

# ============================================================================
# Background (PostMessage) input: no system input queue, no foreground steal.
# ============================================================================

function Resolve-TargetHwnd {
  param([object]$InputObject)
  $target = Get-ObservationWindow $InputObject
  if ($null -eq $target) { throw 'No native target window found.' }
  return [int64]$target.nativeWindowHandle
}

function Resolve-BackgroundHwnd {
  # 后台投递到底投给谁（2026-12-02）。三级：
  #   ① UIA 元素自己的 NativeWindowHandle —— 最准，收消息的就是那个控件；
  #   ② 纯坐标时用 ChildWindowFromPointEx 往点下**下沉一层**；
  #   ③ 都不成，退回窗口级（Resolve-TargetHwnd）。
  # 为什么补 ②：以前「纯坐标 + dispatch:'background'」一律投顶层窗口，而顶层多半不替子控件转发
  # 鼠标消息 —— 老 WinForms / Win32 对话框于是「投了没反应」。只下沉一层（与独立输入插件的
  # ChildAt 同口径）：再深要递归，收益小而容易判到程序的内部实现。
  param($Point, $InputObject)
  if ($null -ne $Point.element) {
    $own = Invoke-Safe { [int64]$Point.element.Current.NativeWindowHandle } 0
    if ($own -and $own -ne 0) { return $own }
  }
  $root = Invoke-Safe { [int64](Resolve-TargetHwnd $InputObject) } 0
  if (-not ($root -and $root -ne 0)) { return 0 }
  $child = Invoke-Safe {
    $cp = New-Object WindowsComputerUseNative+POINT
    $cp.x = [int]$Point.x
    $cp.y = [int]$Point.y
    if (-not [WindowsComputerUseNative]::ScreenToClient([IntPtr]$root, [ref]$cp)) { return [int64]0 }
    [int64][WindowsComputerUseNative]::ChildWindowFromPointEx([IntPtr]$root, $cp, 0x0001 -bor 0x0002).ToInt64()
  } 0
  if ($child -and $child -ne 0 -and $child -ne $root) { return $child }
  return $root
}

function Resolve-BackgroundTextHwnd {
  # 后台打字到底投给谁（2026-12-02）：目标窗口那个线程的**焦点子控件**优先，其次窗口级。
  # 为什么不能像点击那样按坐标下沉：打字打给「谁现在是输入焦点」，跟点在哪儿没关系。
  # 为什么必须下沉：WM_CHAR 只有编辑类控件（Edit / RichEdit）会处理，顶层窗口收到就丢了 ——
  # 老 WinForms / Win32 表单的后台打字「说成功了、字没进去」就是这个。
  param($InputObject)
  $root = Invoke-Safe { [int64](Resolve-TargetHwnd $InputObject) } 0
  if (-not ($root -and $root -ne 0)) { return 0 }
  $focus = Invoke-Safe { [int64][WindowsComputerUseNative]::FocusedWindow([IntPtr]$root).ToInt64() } 0
  if ($focus -and $focus -ne 0 -and $focus -ne $root) { return $focus }
  return $root
}

function Post-BackgroundClick {
  # Post a button press/release at screen coords into the target window's
  # message queue (converted to client coords). Returns $true when the
  # messages were queued. The app may still ignore them (Chromium/Electron/
  # UWP) — callers must label the result as unverified.
  param([long]$Hwnd, [int]$X, [int]$Y, [string]$Button, [int]$Count)
  Assert-TargetHwndPrivilegeAllowed -Hwnd $Hwnd -What 'This background click'
  $ptr = [IntPtr]$Hwnd
  $pt = New-Object WindowsComputerUseNative+POINT
  $pt.x = $X
  $pt.y = $Y
  if (-not [WindowsComputerUseNative]::ScreenToClient($ptr, [ref]$pt)) { return $false }
  $dbl = [uint32]0
  switch ($Button) {
      "right" { $down = [WindowsComputerUseNative]::WM_RBUTTONDOWN; $up = [WindowsComputerUseNative]::WM_RBUTTONUP; $mk = [WindowsComputerUseNative]::MK_RBUTTON }
      "middle" { $down = [WindowsComputerUseNative]::WM_MBUTTONDOWN; $up = [WindowsComputerUseNative]::WM_MBUTTONUP; $mk = [WindowsComputerUseNative]::MK_MBUTTON }
      default {
        $down = [WindowsComputerUseNative]::WM_LBUTTONDOWN
        $up = [WindowsComputerUseNative]::WM_LBUTTONUP
        $mk = [WindowsComputerUseNative]::MK_LBUTTON
        $dbl = [WindowsComputerUseNative]::WM_LBUTTONDBLCLK
      }
  }
  $lp = [WindowsComputerUseNative]::MakeLParam($pt.x, $pt.y)
  [void](Test-Failsafe)
  $ok = [WindowsComputerUseNative]::PostMessageW($ptr, $down, [IntPtr]$mk, $lp)
  Start-Sleep -Milliseconds 30
  $ok = [WindowsComputerUseNative]::PostMessageW($ptr, $up, [IntPtr]0, $lp) -and $ok
  if ($Count -ge 2 -and $dbl -ne 0) {
    # A real double-click: the double-click message carries the click, so a
    # second up completes it.
    Start-Sleep -Milliseconds 30
    [void](Test-Failsafe)
    $ok = [WindowsComputerUseNative]::PostMessageW($ptr, $dbl, [IntPtr]$mk, $lp) -and $ok
    Start-Sleep -Milliseconds 30
    $ok = [WindowsComputerUseNative]::PostMessageW($ptr, $up, [IntPtr]0, $lp) -and $ok
  }
  Start-Sleep -Milliseconds 40
  return $ok
}

function Post-BackgroundText {
  # Post WM_CHAR per UTF-16 code unit into the target window. No clipboard,
  # no foreground, no system input queue. Works on controls that accept char
  # input (Edit, RichEdit, most Win32 dialogs).
  param([long]$Hwnd, [string]$Text)
  Assert-TargetHwndPrivilegeAllowed -Hwnd $Hwnd -What 'This background text'
  $ptr = [IntPtr]$Hwnd
  $allOk = $true
  foreach ($ch in $Text.ToCharArray()) {
    [void](Test-Failsafe)
    $ok = [WindowsComputerUseNative]::PostMessageW($ptr, [WindowsComputerUseNative]::WM_CHAR, [IntPtr][int][char]$ch, [IntPtr]1)
    if (-not $ok) { $allOk = $false }
    Start-Sleep -Milliseconds 5
  }
  return $allOk
}

# ============================================================================
# OCR (Windows.Media.Ocr via a compiled C# WinRT helper): the fallback for
# UIA-blind apps (games, self-drawn Tk/Qt, RDP, canvases). Word boxes come
# back in the image's pixel coords; the caller maps them to screen coords.
#
# PowerShell 5.1 cannot resolve WinRT type literals reliably on recent
# builds, so the WinRT calls live in a small C# helper compiled against
# Windows.winmd and cached in TEMP (same pattern as the main native DLL).
# ============================================================================

$script:WcuOcrCs = @'
using System;
using System.Text;
using System.Threading.Tasks;
using Windows.Media.Ocr;
using Windows.Storage;
using Windows.Graphics.Imaging;
using Windows.Foundation;

public static class WindowsComputerUseOcr {
  private static T WaitOp<T>(IAsyncOperation<T> op) {
    var tcs = new TaskCompletionSource<T>();
    op.Completed = (o, s) => {
      try {
        if (s == AsyncStatus.Completed) tcs.SetResult(o.GetResults());
        else if (s == AsyncStatus.Canceled) tcs.SetCanceled();
        else tcs.SetException(new Exception("OCR async operation failed (status: " + s + ")."));
      } catch (Exception ex) { tcs.TrySetException(ex); }
    };
    return tcs.Task.GetAwaiter().GetResult();
  }

  // Returns tab-separated lines:
  //   LANG\t<language tag>
  //   TEXT\t<full text, newlines as \n>
  //   LINE\t<line text>\t<word>@x,y,w,h;<word>@x,y,w,h;...
  public static string Recognize(string pngPath) {
    try {
      StorageFile file = WaitOp(StorageFile.GetFileFromPathAsync(pngPath));
      var stream = WaitOp(file.OpenAsync(FileAccessMode.Read));
      var decoder = WaitOp(BitmapDecoder.CreateAsync(stream));
      var bitmap = WaitOp(decoder.GetSoftwareBitmapAsync());
      OcrEngine engine = OcrEngine.TryCreateFromUserProfileLanguages();
      if (engine == null) throw new Exception("No OCR engine available (no OCR language installed for this system).");
      OcrResult result = WaitOp(engine.RecognizeAsync(bitmap));
      var sb = new StringBuilder();
      sb.Append("TEXT\t").AppendLine(result.Text.Replace("\r", "").Replace("\n", "\\n"));
      foreach (OcrLine line in result.Lines) {
        var ws = new StringBuilder();
        foreach (OcrWord word in line.Words) {
          var r = word.BoundingRect;
          ws.Append(word.Text.Replace("\t", " ")).Append('@')
            .Append((int)Math.Round(r.Left)).Append(',')
            .Append((int)Math.Round(r.Top)).Append(',')
            .Append((int)Math.Round(r.Width)).Append(',')
            .Append((int)Math.Round(r.Height)).Append(';');
        }
        sb.Append("LINE\t").Append(line.Text.Replace("\r", "").Replace("\n", "\\n")).Append('\t').AppendLine(ws.ToString());
      }
      return sb.ToString();
    } catch (Exception ex) {
      throw new Exception("OCR failed: " + ex.Message, ex);
    }
  }
}
'@

function Get-OcrHelper {
  # Compile (once, cached) and load the C# WinRT OCR helper.
  if ("WindowsComputerUseOcr" -as [type]) { return }
  $dll = Join-Path $env:TEMP ("wcu-ocr-" + (Get-CsHash -Source $script:WcuOcrCs) + ".dll")
  Import-HelperAssembly -Path $dll -Compile {
    param($target)
    $wd = "C:\Windows\System32\WinMetadata"
    # Only the winmds the C# code touches (plus the framework facades csc
    # needs for WinRT binding). Keeping the set small also keeps the command
    # line short.
    $need = @("Windows.Media.winmd", "Windows.Storage.winmd", "Windows.Graphics.winmd", "Windows.Foundation.winmd")
    $winmdRefs = @()
    foreach ($n in $need) {
      $p = Join-Path $wd $n
      if (-not (Test-Path $p)) {
        throw "OCR unavailable: $n not found in $wd (requires Windows 10+)."
      }
      $winmdRefs += $p
    }
    # Add-Type pre-validates references with Assembly.Load, which cannot load
    # winmd files — so invoke csc.exe directly.
    $fw = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319"
    if (-not (Test-Path $fw)) { $fw = "C:\Windows\Microsoft.NET\Framework\v4.0.30319" }
    $csc = Join-Path $fw "csc.exe"
    if (-not (Test-Path $csc)) { throw "OCR unavailable: csc.exe not found at $fw." }
    $src = "$target.cs"
    [System.IO.File]::WriteAllText($src, $script:WcuOcrCs)
    # Each /r must be its own argument (PowerShell would otherwise hand the
    # whole joined string to csc as one file name).
    $refArgs = ($winmdRefs + @((Join-Path $fw "System.Runtime.dll"), (Join-Path $fw "System.dll"), (Join-Path $fw "System.Runtime.WindowsRuntime.dll"))) | ForEach-Object { "/r:$_" }
    $cscArgList = @("/nologo", "/target:library", "/out:$target") + $refArgs + @($src)
    $out = & $csc @cscArgList 2>&1
    Remove-Item -LiteralPath $src -Force -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -ne 0) {
      $msg = (($out | Out-String).Trim())
      throw "OCR helper compile failed: " + $msg.Substring(0, [Math]::Min(300, $msg.Length))
    }
  }
}

function Invoke-Ocr {
  # OCR a PNG file; word boxes come back in the image's pixel coordinates.
  param([string]$PngPath)
  Get-OcrHelper
  $raw = [WindowsComputerUseOcr]::Recognize($PngPath)
  $linesOut = @()
  $fullText = ""
  $lang = ""
  foreach ($line in ($raw -split "`r?`n")) {
    if ($line -match '^LANG\t(.*)$') { $lang = $Matches[1]; continue }
    if ($line -match '^TEXT\t(.*)$') { $fullText = $Matches[1]; continue }
    if ($line -match '^LINE\t(.*)\t(.*)$') {
      $lineText = $Matches[1]
      $words = @()
      foreach ($w in ($Matches[2] -split ';')) {
        if ($w -eq '') { continue }
        $at = $w.LastIndexOf('@')
        if ($at -lt 0) { continue }
        $wtext = $w.Substring(0, $at)
        $coords = $w.Substring($at + 1) -split ','
        if ($coords.Count -lt 4) { continue }
        $words += [ordered]@{ text = $wtext; x = [int]$coords[0]; y = [int]$coords[1]; width = [int]$coords[2]; height = [int]$coords[3] }
      }
      $linesOut += [ordered]@{ text = $lineText; words = $words }
    }
  }
  return [ordered]@{ text = $fullText.Replace("\\n", "`n"); lines = $linesOut; language = $lang }
}

function Expand-ImageForOcr {
  # 认字前先把小字放大：Windows.Media.Ocr 对 11–13 px 的中文几乎读不准。
  # 实测（2026-11-16，见行自己的窗口 1164×781）同一帧 1:1 时把标题栏
  # 「模型 deepseek-v4-flash · 试用剩余 30 天」认成「型 … 嘰 试 牛 余 30 天」，
  # 「AI见行 AiSeeAct」认成「A 》 见 行 AiSeeAc」；HighQualityBicubic 放大 2 倍后
  # 「AI 见行 AiSeeAct」「deepseek-v4-flash · 试用剩余 30 天」都认对（22 个界面词
  # 8 → 17 个读对）。放大后坐标由调用方按 factor 折回屏幕坐标。
  # factor = 1.0 表示没放大（图本来就够大，或放大失败）。
  param([string]$Path, [double]$MaxFactor = 2.0, [double]$MaxPixels = 12000000)
  $noExpand = [ordered]@{ path = $Path; factor = 1.0; temp = $false }
  try { $img = [System.Drawing.Image]::FromFile($Path) } catch { return $noExpand }
  try {
    $w = [int]$img.Width
    $h = [int]$img.Height
    if ($w -le 0 -or $h -le 0) { return $noExpand }
    $f = $MaxFactor
    # 大图（整屏 OCR）按总像素封顶：12 M 像素 ≈ 48 MB 位图，再大只换 OCR 时间不换准确率
    if (($w * $h * $f * $f) -gt $MaxPixels) { $f = [Math]::Sqrt($MaxPixels / [double]($w * $h)) }
    if ($f -lt 1.25) { return $noExpand }
    $nw = [int][Math]::Round($w * $f)
    $nh = [int][Math]::Round($h * $f)
    $dst = New-Object System.Drawing.Bitmap $nw, $nh
    $g = [System.Drawing.Graphics]::FromImage($dst)
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $g.DrawImage($img, 0, 0, $nw, $nh)
    } finally { $g.Dispose() }
    $out = Join-Path ([System.IO.Path]::GetDirectoryName($Path)) ("windows-computer-use-ocr-" + [Guid]::NewGuid().ToString("N") + ".png")
    $dst.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
    $dst.Dispose()
    return [ordered]@{ path = $out; factor = [Math]::Round($nw / [double]$w, 6); temp = $true }
  } catch {
    return $noExpand
  } finally { $img.Dispose() }
}

function Get-OcrWordBounds {
  # Union of word boxes, in the same coordinate space as the supplied words.
  param([object[]]$Words)
  $bounds = $null
  foreach ($word in $Words) {
    if ($word.width -le 0 -or $word.height -le 0) { continue }
    $left = [int]$word.x
    $top = [int]$word.y
    $right = $left + [int]$word.width
    $bottom = $top + [int]$word.height
    if ($null -eq $bounds) {
      $bounds = @{left=$left;top=$top;right=$right;bottom=$bottom}
    } else {
      $bounds.left = [Math]::Min($bounds.left, $left)
      $bounds.top = [Math]::Min($bounds.top, $top)
      $bounds.right = [Math]::Max($bounds.right, $right)
      $bounds.bottom = [Math]::Max($bounds.bottom, $bottom)
    }
  }
  if ($null -eq $bounds) { return $null }
  return [ordered]@{x=$bounds.left;y=$bounds.top;width=($bounds.right-$bounds.left);height=($bounds.bottom-$bounds.top)}
}

function Find-OcrWordRun {
  # Keep normalized offsets tied to actual words, rather than assuming that
  # OCR line text inserts exactly one separator between adjacent words.
  param([object[]]$Words, [string]$Query)
  $normalizedQuery = [regex]::Replace($Query, '\s+', '')
  if ($normalizedQuery.Length -eq 0) { return $null }
  $parts = @($Words | ForEach-Object { [regex]::Replace([string]$_.text, '\s+', '') })
  $text = $parts -join ''
  $start = $text.IndexOf($normalizedQuery, [System.StringComparison]::OrdinalIgnoreCase)
  if ($start -lt 0) { return $null }
  $end = $start + $normalizedQuery.Length
  $offset = 0
  $hitWords = @()
  for ($index = 0; $index -lt $Words.Count; $index++) {
    $length = $parts[$index].Length
    if ($length -gt 0 -and $offset -lt $end -and ($offset + $length) -gt $start) {
      $hitWords += $Words[$index]
    }
    $offset += $length
  }
  $bounds = Get-OcrWordBounds -Words $hitWords
  if ($null -eq $bounds) { return $null }
  return [ordered]@{text=($hitWords.text -join ' ');boundingBox=$bounds}
}

# ============================================================================
# WGC window capture (Windows.Graphics.Capture): the fallback for surfaces
# that PrintWindow renders pitch black (UWP / WinUI / DirectComposition).
# Compiled to a cached DLL like the OCR helper; runs a short-lived STA pump
# thread to receive the WinRT FrameArrived event, grabs one frame, saves a PNG.
# ============================================================================
$script:WgcCs = @'
using System;
using System.Threading;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Drawing.Imaging;
using Windows.Foundation;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;

public static class WgcCapture {
  const uint QS_ALLINPUT = 0x04FF;
  const uint WM_DESTROY = 0x0002;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct WNDCLASSEX {
    public uint cbSize; public uint style; public IntPtr lpfnWndProc;
    public int cbClsExtra; public int cbWndExtra; public IntPtr hInstance;
    public IntPtr hIcon; public IntPtr hCursor; public IntPtr hbrBackground;
    public String lpszMenuName; public String lpszClassName; public IntPtr hIconSm;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int ptX; public int ptY; }

  [DllImport("user32.dll")] static extern bool RegisterClassEx(ref WNDCLASSEX wc);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowEx(uint ex, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr hInst, IntPtr param);
  [DllImport("user32.dll")] static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern int MsgWaitForMultipleObjects(int count, WaitHandle[] handles, bool wake, uint ms, uint flags);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hwnd, uint min, uint max);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG msg);
  [DllImport("user32.dll")] static extern void PostQuitMessage(int code);

  delegate IntPtr WindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
  static IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam) {
    if (msg == WM_DESTROY) { PostQuitMessage(0); return IntPtr.Zero; }
    return DefWindowProc(hwnd, msg, wParam, lParam);
  }

  // Capture one frame of the window to a PNG. Returns the PNG path on success,
  // null on timeout / no frame, throws on setup failure.
  public static string CaptureWindow(uint hwnd, int width, int height, string outPng, int timeoutMs) {
    ManualResetEvent done = new ManualResetEvent(false);
    Exception[] error = new Exception[1];
    bool[] got = new bool[1];

    Thread pump = new Thread(delegate () {
      try {
        WNDCLASSEX wc = new WNDCLASSEX();
        wc.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
        wc.lpfnWndProc = new WindowProc(WndProc);
        wc.lpszClassName = "WgcCapturePump" + Guid.NewGuid().ToString("N");
        RegisterClassEx(ref wc);
        CreateWindowEx(0, wc.lpszClassName, "wgc", 0, -32000, -32000, 1, 1, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);

        GraphicsCaptureItem item = GraphicsCaptureItem.CreateFromWindowId(hwnd);
        SizeInt32 size;
        item.TryGetClosestSize((uint)width, out size);

        IDirect3DDevice device = null;
        Direct3D11FeatureLevel fl;
        Direct3D11CreateDevice(IntPtr.Zero, Direct3D11DriverType.Hardware, null, out device, out fl);

        GraphicsCaptureSession session = GraphicsCaptureSession.CreateAsync(item).GetAwaiter().GetResult();
        Direct3D11CaptureFramePool pool = Direct3D11CaptureFramePool.Create(device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, size);
        session.IsBorderRequired = false;
        try { session.IsCursorCaptureEnabled = true; } catch { }
        session.StartCapture(pool);

        pool.FrameArrived += delegate (Direct3D11CaptureFramePool sender, object args) {
          Direct3D11CaptureFrame frame = null;
          pool.TryGetNextFrame(out frame);
          try {
            if (frame != null) {
              IDirect3DSurface surface = frame.Surface;
              SoftwareBitmap bitmap = surface.AsSoftwareBitmap();
              int w = (int)bitmap.PixelWidth;
              int h = (int)bitmap.PixelHeight;
              int len = w * h * 4;
              PixelDataProvider provider = new PixelDataProvider();
              IntPtr head;
              bitmap.GetPixelData((uint)len, provider, out head);
              byte[] data = new byte[len];
              Marshal.Copy(head, data, 0, len);
              Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
              BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
              Marshal.Copy(data, 0, bd.Scan0, len);
              bmp.UnlockBits(bd);
              bmp.Save(outPng, ImageFormat.Png);
              got[0] = true;
            }
          } catch (Exception ex) {
            error[0] = ex;
          } finally {
            done.Set();
            PostQuitMessage(got[0] ? 0 : 1);
          }
        };

        // Pump until the frame event or the timeout.
        bool finished = false;
        while (!finished) {
          int wait = MsgWaitForMultipleObjects(1, new WaitHandle[] { done }, false, 400, QS_ALLINPUT);
          if (wait == 0) { finished = true; break; }          // frame event
          if (wait == 0x102) { finished = true; break; }        // timeout slice
          MSG msg;
          while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { TranslateMessage(ref msg); DispatchMessage(ref msg); }
        }
        try { session.Dispose(); pool.Dispose(); device.Dispose(); } catch { }
      } catch (Exception ex) {
        error[0] = ex;
        done.Set();
      }
    });
    pump.IsBackground = true;
    pump.SetApartmentState(ApartmentState.STA);
    pump.Start();

    if (!done.WaitOne(timeoutMs)) {
      return null; // timeout: no frame arrived
    }
    if (error[0] != null) throw new Exception("WGC capture failed: " + error[0].Message, error[0]);
    return got[0] ? outPng : null;
  }
}


'@

function Get-WgcHelper {
  if ("WgcCapture" -as [type]) { return }
  if ($script:WgcCompileFailed) { throw "WGC helper previously failed to compile (missing .NET Core reference pack); WGC capture is disabled on this machine." }
  $dll = Join-Path $env:TEMP ("wcu-wgc-" + (Get-CsHash -Source $script:WgcCs) + ".dll")
  Import-HelperAssembly -Path $dll -Compile {
    param($target)
    $wd = "C:\Windows\System32\WinMetadata"
    # Reference whichever graphics winmds exist: older Windows ships separate
    # Windows.Graphics.{DirectX,Direct3D11,Imaging,Capture}.winmd; Windows 11
    # 24H2+ consolidates them into Windows.Graphics.winmd.
    $cands = @("Windows.Graphics.Capture.winmd","Windows.Graphics.DirectX.Direct3D11.winmd","Windows.Graphics.DirectX.winmd","Windows.Graphics.Imaging.winmd","Windows.Graphics.winmd","Windows.Foundation.winmd")
    $need = @()
    foreach ($c in $cands) { if (Test-Path (Join-Path $wd $c)) { $need += (Join-Path $wd $c) } }
    if ($need.Count -lt 2) { throw "WGC unavailable: not enough WinRT graphics winmd found in $wd (requires Windows 10 1903+)." }
    $fw = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319"
    $csc = Join-Path $fw "csc.exe"
    if (-not (Test-Path $csc)) { throw "WGC unavailable: csc.exe not found." }
    $src = "$target.cs"
    [System.IO.File]::WriteAllText($src, $script:WgcCs)
    $refArgs = $need | ForEach-Object { "/r:" + $_ }
    $refArgs += @("/r:System.dll", "/r:System.Drawing.dll", "/r:System.Runtime.WindowsRuntime.dll")
    # The consolidated WinRT winmds reference the .NET Core System.Runtime
    # facade (4.0.0.0, token b03f5f7f11d50a3f); the .NET Framework csc needs a
    # matching reference from the .NET Core REFERENCE pack (the shared runtime's
    # implementation assemblies pull in the non-referenceable
    # System.Private.CoreLib, so only the Microsoft.NETCore.App.Ref pack works).
    # If the ref pack is absent the compile fails and the capture chain degrades
    # to the screen-region fallback (handled by the caller's Invoke-Safe).
    $refPack = "C:\Program Files\dotnet\packs\Microsoft.NETCore.App.Ref"
    if (Test-Path $refPack) {
      $coreRef = Get-ChildItem $refPack -Recurse -Filter "System.Runtime.dll" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
      if ($coreRef) { $refArgs += ("/r:" + $coreRef) }
    }
    $cscArgs = @("/nologo", "/target:library", "/out:$target") + $refArgs + @($src)
    $out = & $csc $cscArgs 2>&1
    Remove-Item -LiteralPath $src -Force -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -ne 0) {
      $msg = (($out | Out-String).Trim())
      $script:WgcCompileFailed = $true
      throw "WGC helper compile failed: " + $msg.Substring(0, [Math]::Min(300, $msg.Length))
    }
  }
}

function Invoke-WgcCapture {
  # Capture one frame of the window via Windows.Graphics.Capture. Returns the
  # PNG path on success, $null on timeout / no frame, throws on setup failure.
  param([long]$Hwnd, [int]$Width, [int]$Height, [string]$OutPng, [int]$TimeoutMs = 4000)
  Get-WgcHelper
  return [WgcCapture]::CaptureWindow([uint32]$Hwnd, [int]$Width, [int]$Height, $OutPng, [int]$TimeoutMs)
}


function Get-NativeWindowList {
  # IncludeMinimized（2026-12-14）：只放过「最小化到任务栏」的窗口，**不放过真隐藏的**。
  # `act show` 要从任务栏把一扇窗捞回来，那种窗口 IsIconic=true、IncludeInvisible=false 时会被整条跳过，
  # 于是认窗永远落空；但它并不是「不可见」，不该跟真隐藏的窗一起放行。
  param([bool]$IncludeInvisible = $false, [int]$MaxWindows = 50, [switch]$RecordObservation, [switch]$IncludeMinimized)
  $items = New-Object System.Collections.Generic.List[object]
  $foreground = [WindowsComputerUseNative]::GetForegroundWindow()
  foreach ($handle in [WindowsComputerUseNative]::TopLevelWindows()) {
    $visible = [WindowsComputerUseNative]::IsWindowVisible($handle)
    $skipIconic = -not ($IncludeInvisible -or $IncludeMinimized)
    if (-not $IncludeInvisible -and (-not $visible -or ($skipIconic -and [WindowsComputerUseNative]::IsIconic($handle)))) { continue }
    $title = New-Object System.Text.StringBuilder 2048
    [void][WindowsComputerUseNative]::GetWindowText($handle, $title, $title.Capacity)
    $class = New-Object System.Text.StringBuilder 256
    [void][WindowsComputerUseNative]::GetClassName($handle, $class, $class.Capacity)
    $rect = New-Object WindowsComputerUseNative+RECT
    if (-not [WindowsComputerUseNative]::GetWindowRect($handle, [ref]$rect)) { continue }
    $ownerId = [uint32]0
    [void][WindowsComputerUseNative]::GetWindowThreadProcessId($handle, [ref]$ownerId)
    if (-not $ownerId) { continue }
    $hwnd = $handle.ToInt64()
    $box = [ordered]@{ x=$rect.left; y=$rect.top; width=$rect.right-$rect.left; height=$rect.bottom-$rect.top; centerX=($rect.left+$rect.right)/2; centerY=($rect.top+$rect.bottom)/2 }
    $items.Add([ordered]@{id="uia:hwnd:${hwnd}:pid:${ownerId}"; depth=1; name=$title.ToString(); className=$class.ToString(); controlType='Window'; processId=$ownerId; nativeWindowHandle=$hwnd; boundingBox=$box; isEnabled=[WindowsComputerUseNative]::IsWindowEnabled($handle); isOffscreen=(-not $visible -or [WindowsComputerUseNative]::IsIconic($handle)); hasKeyboardFocus=($foreground -eq $handle); source='win32'})
    # Target lookup must not replace the coordinates used by Home-Point.
    # Only explicit observations establish a new coordinate baseline.
    if ($RecordObservation) {
      $script:WindowCache[[string]$hwnd] = @{ x=$rect.left; y=$rect.top; ts=[DateTimeOffset]::Now.ToUnixTimeMilliseconds() }
    }
    if ($items.Count -ge $MaxWindows) { break }
  }
  return ,$items
}

# ============================================================================
# 宿主窗口（0.62.0）：把「我自己待着的那扇窗」收起来 / 放回去。
#
# 为什么需要：金蝶云星空客户端在**宿主窗口最小化之前**，单据体是不可编辑的（2026-11-17 现场实测：
# 宿主最大化时单据体的「到货日期」单元格填不进值；宿主收到任务栏之后同样的点击就能填）。
# 模型要替人改单据，就得先把自己这扇窗收起来，改完再还回去 —— 否则只能让人手动去点任务栏。
#
# 三条硬要求（都是「不许把人害了」）：
#   ① 收了必须能还：每个后端请求都续期，TTL 到点**自动还原**；dispose 前也还原。
#      注意：收起来 = 最小化到**任务栏**（SW_MINIMIZE），不是 SW_HIDE —— 人点一下就回来，
#      不会变成一扇找不着的窗口。
#   ② 还回去要自证：可见、矩形与收起前逐像素相同、前台回到前台。
#   ③ 进程被打死也不能留着：收起时写 %TEMP%\seeact\host-hidden.json；后端下次启动先按它复位。
#
# 认宿主的顺序（不许猜）：显式 windowId / pid → 环境变量 SEEACT_HOST_PID → 祖先进程链（≤5 层，
# 只认这条链上的窗口）→ 认不出 / 认不唯一就报 HOST_AMBIGUOUS 并列出候选。
# ============================================================================
$script:HostHidden = $null
$script:HostRecovered = $null
$script:HostHideTtlDefaultMs = 300000

function Get-HostMarkerPath {
  return (Join-Path (Join-Path ([System.IO.Path]::GetTempPath()) 'seeact') 'host-hidden.json')
}

function Save-HostMarker {
  try {
    $path = Get-HostMarkerPath
    $dir = [System.IO.Path]::GetDirectoryName($path)
    if (-not [System.IO.Directory]::Exists($dir)) { [void][System.IO.Directory]::CreateDirectory($dir) }
    $state = $script:HostHidden
    if ($null -eq $state) {
      if ([System.IO.File]::Exists($path)) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
      return
    }
    $json = $state | ConvertTo-Json -Depth 8 -Compress
    [System.IO.File]::WriteAllText($path, $json, (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
}

function Read-HostMarker {
  try {
    $path = Get-HostMarkerPath
    if (-not [System.IO.File]::Exists($path)) { return $null }
    return (Get-Content -LiteralPath $path -Raw -ErrorAction Stop | ConvertFrom-Json)
  } catch { return $null }
}

function Get-HostWindowInfo {
  param([int64]$Hwnd)
  if (-not $Hwnd -or $Hwnd -eq 0) { return $null }
  $ptr = [IntPtr]$Hwnd
  if (-not [WindowsComputerUseNative]::IsWindow($ptr)) { return $null }
  $title = New-Object System.Text.StringBuilder 2048
  [void][WindowsComputerUseNative]::GetWindowText($ptr, $title, $title.Capacity)
  $rect = New-Object WindowsComputerUseNative+RECT
  $box = $null
  if ([WindowsComputerUseNative]::GetWindowRect($ptr, [ref]$rect)) {
    $box = [ordered]@{ x=$rect.left; y=$rect.top; width=$rect.right-$rect.left; height=$rect.bottom-$rect.top }
  }
  $procId = [uint32]0
  [void][WindowsComputerUseNative]::GetWindowThreadProcessId($ptr, [ref]$procId)
  return [ordered]@{
    hwnd = $Hwnd
    title = $title.ToString()
    rect = $box
    processId = [int]$procId
    visible = [WindowsComputerUseNative]::IsWindowVisible($ptr)
    minimized = [WindowsComputerUseNative]::IsIconic($ptr)
    maximized = (([WindowsComputerUseNative]::GetWindowLong($ptr, -16) -band 0x01000000) -ne 0)
  }
}

function Get-ProcessTable {
  # pid → @{ppid; name}。整张进程表**一次查、缓存 10 s**。
  #
  # 为什么必须缓存：这条机器上有 545 个进程，`Get-CimInstance Win32_Process` 一次 ~1.8–4 s。
  # 识别「哪些窗是见行自己的」要同时用祖先链和子进程，各查一次就是 4–8 s —— 2026-11-19 实测
  # `act listWindows`（全桌面）因此 15.9 s 全超时（动作自己的超时是 12 s）。一次查询、两处共用。
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  if ($null -ne $script:ProcessTable -and ($now - [int64]$script:ProcessTableAt) -lt 10000) { return $script:ProcessTable }
  $table = @{}
  try {
    $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name -ErrorAction Stop)
    foreach ($p in $all) {
      $table[[int]$p.ProcessId] = @{ ppid = [int]$p.ParentProcessId; name = ([string]$p.Name).ToLowerInvariant() }
    }
  } catch {
    # 查不到就当空表：调用方会退化成「认不出自己人」，绝不因为这一点让动作失败
    $table = @{}
  }
  $script:ProcessTable = $table
  $script:ProcessTableAt = $now
  return $table
}

$script:HostStopNames = @('explorer.exe', 'dwm.exe', 'winlogon.exe', 'userinit.exe', 'services.exe', 'svchost.exe', 'openconsole.exe', 'conhost.exe', 'taskhostw.exe')

function Get-HostAncestorPids {
  # 后端 ← node(见行) ← … ← 宿主 GUI。只往回走 5 层，遇到系统壳子就停：
  # 再往上（explorer / winlogon）不是宿主，把它们的窗口当宿主收起来是事故。
  param([int]$Depth = 5)
  $pids = New-Object System.Collections.Generic.List[int]
  $byId = Get-ProcessTable
  if ($byId.Count -eq 0) { return ,$pids }
  $current = $PID
  for ($i = 0; $i -lt $Depth; $i++) {
    $me = $byId[$current]
    if ($null -eq $me) { break }
    $parentId = [int]$me.ppid
    if ($parentId -le 4) { break }
    $parent = $byId[$parentId]
    if ($null -eq $parent) { break }
    if ($script:HostStopNames -contains [string]$parent.name) { break }
    $pids.Add($parentId)
    $current = $parentId
  }
  return ,$pids
}

function Format-HostCandidates {
  param([object[]]$Items)
  $lines = @()
  foreach ($item in ($Items | Select-Object -First 5)) {
    $w = [int]$item.boundingBox.width
    $h = [int]$item.boundingBox.height
    $lines += ('{0} hwnd={1} pid={2} {3}x{4}' -f ([string]$item.name), $item.nativeWindowHandle, $item.processId, $w, $h)
  }
  return ($lines -join ' / ')
}

function Resolve-HostWindow {
  param([object]$InputObject)
  $explicit = Get-Prop $InputObject 'nativeWindowHandle' $null
  if ($null -ne $explicit -and [int64]$explicit -gt 0) {
    $info = Get-HostWindowInfo -Hwnd ([int64]$explicit)
    if ($null -eq $info) { throw ('HOST_NOT_FOUND: hwnd={0} 现在不是一扇窗口（关掉了，或那个程序已经退出）。' -f $explicit) }
    $info['resolvedBy'] = 'windowId'
    return $info
  }

  $pidList = New-Object System.Collections.Generic.List[int]
  $source = 'ancestor'
  $pidArg = Get-Prop $InputObject 'processId' $null
  $envPid = 0
  [void][int]::TryParse([string]$env:SEEACT_HOST_PID, [ref]$envPid)
  if ($null -ne $pidArg -and [int64]$pidArg -gt 0) {
    $source = 'pid'
    $pidList.Add([int]$pidArg)
  } elseif ($envPid -gt 0) {
    $source = 'env'
    $pidList.Add($envPid)
  } else {
    foreach ($p in (Get-HostAncestorPids)) { $pidList.Add([int]$p) }
  }
  if ($pidList.Count -eq 0) {
    throw 'HOST_NOT_FOUND: 认不出宿主进程（祖先链上没有一个活的父进程）。给 windowId 或 pid 指认它：act find scope:desktop controlType:Window。'
  }

  $title = [string](Get-Prop $InputObject 'windowTitle' '')
  $candidates = New-Object System.Collections.Generic.List[object]
  $seen = @{}
  $collect = {
    param([object[]]$Pids)
    foreach ($p in $Pids) {
      foreach ($w in (Get-NativeWindowList -MaxWindows 400 -IncludeMinimized)) {
        if ([int]$w.processId -ne [int]$p) { continue }
        if ($seen.ContainsKey([string]$w.nativeWindowHandle)) { continue }
        # 只认「像一扇主窗」的：200x200 以下的多半是提示气泡 / 输入法窗口，收它没有意义还有害。
        # 2026-12-14：**最小化**的窗口 GetWindowRect 给的是任务栏那个 160×28 小方块，直接比尺寸会把它判成
        # 「不是主窗」—— `act show` 最主要的场景恰好就是「从任务栏把这扇窗捞回来」，于是那条路永远认不出它。
        # 所以尺寸要按 WINDOWPLACEMENT.rcNormalPosition（还原后）判。
        $winW = [int]$w.boundingBox.width
        $winH = [int]$w.boundingBox.height
        if ($winW -lt 200 -or $winH -lt 200) {
          $placement = New-Object WindowsComputerUseNative+WINDOWPLACEMENT
          $placement.length = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf([Type][WindowsComputerUseNative+WINDOWPLACEMENT])
          if ([WindowsComputerUseNative]::GetWindowPlacement([IntPtr][int64]$w.nativeWindowHandle, [ref]$placement)) {
            $winW = [int]($placement.rcNormalPosition.right - $placement.rcNormalPosition.left)
            $winH = [int]($placement.rcNormalPosition.bottom - $placement.rcNormalPosition.top)
          }
          if ($winW -lt 200 -or $winH -lt 200) { continue }
        }
        if ($title -and ([string]$w.name).IndexOf($title, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
        $seen[[string]$w.nativeWindowHandle] = $true
        $candidates.Add($w)
      }
    }
  }
  & $collect $pidList.ToArray()
  if ($candidates.Count -eq 0 -and $source -ne 'ancestor') {
    # 显式 pid / SEEACT_HOST_PID 那一扇不见了（壳子重启过、pid 换人）：退回祖先链再找一遍，
    # 别让调用方拿一个过期的 pid 反复 HOST_NOT_FOUND。
    # 2026-12-14：Get-HostAncestorPids 返回的是 List[int]（`return ,$pids`），`@(...)` 只把它包成**一个**
    # 元素 —— $collect 的 [int]$p 当场抛「List[Int32] 转 Int32」。必须先把元素摊平（上面 for 那处是真枚举，
    # 所以只有这条兜底路会炸，而且只在「显式 pid 那扇窗认不出」时才走到）。
    & $collect ([int[]](Get-HostAncestorPids))
    if ($candidates.Count -gt 0) { $source = "$source+ancestor" }
  }
  if ($candidates.Count -eq 0) {
    throw ('HOST_NOT_FOUND: 认不出宿主窗口（找过：{0}，没有一扇 200x200 以上的可见窗口）。给 windowId 或 pid 指认它：act({action:"listWindows"}) 看桌面上有哪些窗。' -f $source)
  }
  $sorted = @($candidates | Sort-Object -Property @{ Expression = { [int64]$_.boundingBox.width * [int64]$_.boundingBox.height } } -Descending)
  $top = $sorted[0]
  $topArea = [int64]$top.boundingBox.width * [int64]$top.boundingBox.height
  if ($source -eq 'ancestor' -and $sorted.Count -gt 1) {
    $second = $sorted[1]
    $secondArea = [int64]$second.boundingBox.width * [int64]$second.boundingBox.height
    # 两个不同进程的窗口一样大：这不是「谁大谁就是宿主」，是不认识 —— 交给人指认，别猜
    if ([int]$second.processId -ne [int]$top.processId -and $secondArea -ge ($topArea * 0.6)) {
      throw ('HOST_AMBIGUOUS: 宿主窗口认不唯一（{0}）。候选：{1}。给 windowId 或 pid 指认。' -f $source, (Format-HostCandidates $sorted))
    }
  }
  $info = Get-HostWindowInfo -Hwnd ([int64]$top.nativeWindowHandle)
  if ($null -eq $info) { throw 'HOST_NOT_FOUND: 宿主窗口刚消失（枚举到之后关掉了）。' }
  $info['resolvedBy'] = $source
  return $info
}

function Get-HostHideTtl {
  param([object]$InputObject)
  $ttl = 0
  $argTtl = [int64](Get-Prop $InputObject 'ttlMs' 0)
  $envTtl = 0
  [void][int]::TryParse([string]$env:SEEACT_HOST_HIDE_TTL, [ref]$envTtl)
  if ($argTtl -gt 0) { $ttl = $argTtl }
  elseif ($envTtl -gt 0) { $ttl = [int64]$envTtl }
  else { $ttl = [int64]$script:HostHideTtlDefaultMs }
  if ($ttl -lt 1000) { $ttl = 1000 }
  if ($ttl -gt 3600000) { $ttl = 3600000 }
  return [int64]$ttl
}

function Invoke-HostHide {
  param([object]$InputObject)
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  $ttl = Get-HostHideTtl $InputObject

  # 重复调用是**成功的**空操作（「已经收着」），不是失败：flow 里连写两次不该把整串打断
  if ($null -ne $script:HostHidden) {
    $cur = Get-HostWindowInfo -Hwnd ([int64]$script:HostHidden.hwnd)
    if ($null -ne $cur -and $cur.minimized) {
      $script:HostHidden['lastSeenAt'] = $now
      $script:HostHidden['ttlMs'] = $ttl
      Save-HostMarker
      return [ordered]@{
        ok = $true; action = 'host_window'; op = 'hide'; noop = $true; alreadyHidden = $true
        hwnd = [int64]$script:HostHidden.hwnd; title = [string]$script:HostHidden.title
        hiddenForMs = ($now - [int64]$script:HostHidden.hiddenAt); ttlMs = $ttl
        note = '宿主窗口本来就收着，什么都没做（TTL 续期）。'
      }
    }
    # 记着的那个窗口没了 / 被还原了：状态作废，重新收
    $script:HostHidden = $null
    Save-HostMarker
  }

  $targetHost = Resolve-HostWindow $InputObject
  $hwnd = [int64]$targetHost.hwnd
  $ptr = [IntPtr]$hwnd

  $fgInfo = $null
  try { $fgInfo = Get-HostWindowInfo -Hwnd ([WindowsComputerUseNative]::GetForegroundWindow().ToInt64()) } catch { $fgInfo = $null }

  if (-not $targetHost.minimized) {
    [WindowsComputerUseNative]::ShowWindow($ptr, 6) | Out-Null
    Start-Sleep -Milliseconds 150
  }
  $after = Get-HostWindowInfo -Hwnd $hwnd
  if ($null -ne $after -and -not $after.minimized) {
    throw ('HOST_HIDE_FAILED: 调了 ShowWindow(SW_MINIMIZE) 之后 hwnd={0} 还可见（系统拒绝了？）。宿主没被收起来，什么都没改。' -f $hwnd)
  }

  $fgHwnd = [int64]0
  $fgTitle = ''
  if ($null -ne $fgInfo -and [int64]$fgInfo.hwnd -ne $hwnd) {
    $fgHwnd = [int64]$fgInfo.hwnd
    $fgTitle = [string]$fgInfo.title
  }
  $script:HostHidden = [ordered]@{
    mode = 'hide'
    hwnd = $hwnd
    title = [string]$targetHost.title
    rect = $targetHost.rect
    maximized = ($targetHost.maximized -eq $true)
    processId = [int]$targetHost.processId
    foregroundHwnd = $fgHwnd
    foregroundTitle = $fgTitle
    hiddenAt = $now
    lastSeenAt = $now
    ttlMs = $ttl
    resolvedBy = [string]$targetHost.resolvedBy
  }
  Save-HostMarker

  return [ordered]@{
    ok = $true; action = 'host_window'; op = 'hide'; noop = $false
    hwnd = $hwnd; title = [string]$targetHost.title; processId = [int]$targetHost.processId
    rect = $targetHost.rect; maximized = ($targetHost.maximized -eq $true); resolvedBy = [string]$targetHost.resolvedBy
    hiddenAt = $now; ttlMs = $ttl; autoRestoreAt = ($now + $ttl)
    foregroundHwnd = $fgHwnd; foregroundTitle = $fgTitle
    note = '宿主窗口已最小化到任务栏（不是隐藏，人点一下就回来）。改完用 restoreHost 还回去；TTL 到点也会自动还。'
  }
}

function Invoke-HostRenew {
  # 「收着」的续租：**只续 TTL，绝不重新收窗、绝不抢前台**。
  #
  # 为什么要有这一条单独的动作：续租以前复用 hide，而 hide 在「记着收着、但窗口已经被
  # 人自己还原」时会再调一次 ShowWindow(SW_MINIMIZE) 把主窗重新收走。用户点任务栏叫回
  # 主窗后最多 60 秒又被收掉，字于是进了别处（2.26.x 的 DSH 执行小窗报障）。
  # 这里看到窗口已经可见且没最小化，就把账清掉并如实回 released —— 人已经自己还原，
  # 我们不再替人决定这扇窗该收着。
  param([object]$InputObject)
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  $ttl = Get-HostHideTtl $InputObject
  if ($null -eq $script:HostHidden) {
    return [ordered]@{
      ok = $true; action = 'host_window'; op = 'renew'; noop = $true; released = $true; alreadyRestored = $true
      note = '没有「收着」的记录（或已经被清掉），不需要续租。'
    }
  }
  $hwnd = [int64]$script:HostHidden.hwnd
  $hiddenAt = [int64]$script:HostHidden.hiddenAt
  $title = [string]$script:HostHidden.title
  $info = Get-HostWindowInfo -Hwnd $hwnd
  if ($null -eq $info) {
    $script:HostHidden = $null
    Save-HostMarker
    return [ordered]@{
      ok = $true; action = 'host_window'; op = 'renew'; noop = $true; released = $true; gone = $true
      hwnd = $hwnd; title = $title; hiddenForMs = ($now - $hiddenAt)
      note = '收起来的那个窗口已经不见了（程序关了）：清掉记录，不再续租。'
    }
  }
  if (-not $info.minimized) {
    $pendingFg = ((Get-Prop $script:HostHidden 'pendingForeground' $false) -eq $true)
    if ($pendingFg -and $info.visible) {
      # 主窗已经还原、只是前台还没补上：这笔账还没结完。不能当成「用户自己还原」清掉，
      # 更不能重新收窗；保持记录，等还主窗的调用或 TTL 到期再把前台补上。
      $script:HostHidden['lastSeenAt'] = $now
      $script:HostHidden['ttlMs'] = $ttl
      Save-HostMarker
      return [ordered]@{
        ok = $true; action = 'host_window'; op = 'renew'; noop = $true; pendingForeground = $true
        hwnd = $hwnd; title = $title
        hiddenForMs = ($now - $hiddenAt); ttlMs = $ttl; autoRestoreAt = ($now + $ttl)
        note = '主窗已还原、前台还没补上：保持待还记录，不重新收窗，也不当成用户已还原。'
      }
    }
    $script:HostHidden = $null
    Save-HostMarker
    $wasVisible = ($info.visible -eq $true)
    $note = '宿主窗口已经不在收起的那个状态了（程序自己把它藏起来了）：清掉记录，不再续租。'
    if ($wasVisible) { $note = '宿主窗口已经被用户自己还原了：清掉收起记录，不再续租、不再收起、不抢前台。' }
    return [ordered]@{
      ok = $true; action = 'host_window'; op = 'renew'; noop = $true; released = $true; alreadyRestored = $wasVisible; userRestored = $wasVisible
      hwnd = $hwnd; title = $title; hiddenForMs = ($now - $hiddenAt)
      note = $note
    }
  }
  $script:HostHidden['lastSeenAt'] = $now
  $script:HostHidden['ttlMs'] = $ttl
  Save-HostMarker
  return [ordered]@{
    ok = $true; action = 'host_window'; op = 'renew'; noop = $true; alreadyHidden = $true
    hwnd = $hwnd; title = $title
    hiddenForMs = ($now - $hiddenAt); ttlMs = $ttl; autoRestoreAt = ($now + $ttl)
    note = '宿主窗口还收着：TTL 已续，没有重新收窗。'
  }
}

function Invoke-HostRestore {
  param([object]$InputObject, [bool]$Auto = $false)
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  if ($null -eq $script:HostHidden) {
    return [ordered]@{
      ok = $true; action = 'host_window'; op = 'restore'; noop = $true; alreadyRestored = $true; autoRestored = $Auto
      note = '本来就没收着宿主窗口，什么都没做。'
    }
  }
  $hwnd = [int64]$script:HostHidden.hwnd
  $hiddenAt = [int64]$script:HostHidden.hiddenAt
  $rectBefore = $script:HostHidden.rect
  $title = [string]$script:HostHidden.title
  $info = Get-HostWindowInfo -Hwnd $hwnd
  if ($null -eq $info) {
    $script:HostHidden = $null
    Save-HostMarker
    return [ordered]@{
      ok = $false; action = 'host_window'; op = 'restore'; error = 'HOST_GONE'; hwnd = $hwnd; title = $title
      hiddenForMs = ($now - $hiddenAt); autoRestored = $Auto
      detail = '收起来的那个窗口已经不存在了（程序关了），没有可还原的东西。'
    }
  }
  # 人已经自己把主窗还原了（点任务栏 / 托盘点开）：这不是「还回去」，是账已经作废。
  # 只清记录，**不调 Set-WindowForeground** —— 人正在那扇窗里打字，再去抢一次前台只会
  # 把字送进别的窗口。旧行为在这里照样会抢一次前台。
  $pendingForeground = ((Get-Prop $script:HostHidden 'pendingForeground' $false) -eq $true)
  if ($info.visible -and -not $info.minimized -and -not $pendingForeground) {
    $script:HostHidden = $null
    Save-HostMarker
    return [ordered]@{
      ok = $true; action = 'host_window'; op = 'restore'; noop = $true; alreadyRestored = $true; userRestored = $true
      autoRestored = $Auto; hwnd = $hwnd; title = $title; visible = $true; minimized = $false
      hiddenForMs = ($now - $hiddenAt)
      note = '宿主窗口已经被用户自己还原了：只清掉收起记录，不抬前台（不打断人正在打的字）。'
    }
  }
  $ptr = [IntPtr]$hwnd
  if ($info.minimized) {
    [WindowsComputerUseNative]::ShowWindow($ptr, 9) | Out-Null
    Start-Sleep -Milliseconds 200
  } elseif (-not $info.visible) {
    [WindowsComputerUseNative]::ShowWindow($ptr, 5) | Out-Null
    Start-Sleep -Milliseconds 200
  }
  $after = Get-HostWindowInfo -Hwnd $hwnd
  $rectMatches = $false
  if ($null -ne $after -and $null -ne $after.rect -and $null -ne $rectBefore) {
    $rectMatches = ([int]$after.rect.x -eq [int]$rectBefore.x -and [int]$after.rect.y -eq [int]$rectBefore.y -and [int]$after.rect.width -eq [int]$rectBefore.width -and [int]$after.rect.height -eq [int]$rectBefore.height)
  }
  $visibleNow = ($null -ne $after -and $after.visible -eq $true)
  if (-not $visibleNow) {
    # 窗口还是不可见（系统没还原出来）：保留收起记录，让桥稍后重试，TTL 到期后端也会再试。
    return [ordered]@{
      ok = $false; action = 'host_window'; op = 'restore'; error = 'HOST_RESTORE_FAILED'
      hwnd = $hwnd; title = $title; visible = $false
      hiddenForMs = ($now - $hiddenAt); autoRestored = $Auto
      note = '宿主窗口没能还原出来（还是不可见）：保留收起记录，稍后再试。'
    }
  }
  $frontOk = $false
  $frontError = ''
  try { $frontOk = [bool](Set-WindowForeground ([pscustomobject]@{ nativeWindowHandle = $hwnd })) } catch {
    $frontOk = $false
    $frontError = [string]$_.Exception.Message
  }
  $fgNow = [int64]([WindowsComputerUseNative]::GetForegroundWindow().ToInt64())
  if (-not $frontOk) {
    # 窗口可见了但前台没拿到（多半人在打字 / 系统前台锁）：不能把记录一清了之 ——
    # 清了之后重试只会回 alreadyRestored，再也抬不回前台。保留记录并计次，重试补前台。
    $tries = 0
    try { $tries = [int](Get-Prop $script:HostHidden 'pendingForegroundTries' 0) } catch { $tries = 0 }
    $tries += 1
    if ($tries -lt 3) {
      $script:HostHidden['pendingForeground'] = $true
      $script:HostHidden['pendingForegroundTries'] = $tries
      $script:HostHidden['lastSeenAt'] = $now
      Save-HostMarker
      $frontNote = '窗口已还原，但还没拿到前台，稍后再试。'
      if ($frontError) { $frontNote = ('窗口已还原，但还没拿到前台（{0}），稍后再试。' -f $frontError) }
      return [ordered]@{
        ok = $true; action = 'host_window'; op = 'restore'; noop = $false
        hwnd = $hwnd; title = $title; visible = $true
        rectMatches = $rectMatches
        rect = $(if ($null -ne $after) { $after.rect } else { $null })
        rectBefore = $rectBefore
        foreground = $false; foregroundHwnd = $fgNow; foregroundPending = $true; foregroundTries = $tries
        hiddenForMs = ($now - $hiddenAt); autoRestored = $Auto
        note = $frontNote
      }
    }
    $script:HostHidden = $null
    Save-HostMarker
    return [ordered]@{
      ok = $true; action = 'host_window'; op = 'restore'; noop = $false
      hwnd = $hwnd; title = $title; visible = $true
      rectMatches = $rectMatches
      rect = $(if ($null -ne $after) { $after.rect } else { $null })
      rectBefore = $rectBefore
      foreground = $false; foregroundHwnd = $fgNow; foregroundGaveUp = $true; foregroundTries = $tries
      hiddenForMs = ($now - $hiddenAt); autoRestored = $Auto
      note = '窗口已还原，但多次都没拿到前台（多半人在打字 / 系统前台锁）：不再抢前台。'
    }
  }
  $script:HostHidden = $null
  Save-HostMarker
  return [ordered]@{
    ok = $true; action = 'host_window'; op = 'restore'; noop = $false
    hwnd = $hwnd; title = $title
    visible = ($null -ne $after -and $after.visible -eq $true)
    rectMatches = $rectMatches
    rect = $(if ($null -ne $after) { $after.rect } else { $null })
    rectBefore = $rectBefore
    foreground = $frontOk; foregroundHwnd = $fgNow
    hiddenForMs = ($now - $hiddenAt); autoRestored = $Auto
  }
}

function Get-HostExpiredRestore {
  # 每个后端请求先过一遍：TTL 续期；过期就**当场还原**，把结果挂到这次回执上（autoRestored:true）。
  if ($null -eq $script:HostHidden) { return $null }
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  # 窗口已经可见且没最小化 = 人自己把主窗还原了：这笔账当场作废（只清记录，不抬前台、
  # 不重新收起）。不做这一步的话，每个请求都还在替一笔过期的账续 TTL，到点还拿
  # Invoke-HostRestore 去抢一次前台。
  try {
    $cur = Get-HostWindowInfo -Hwnd ([int64]$script:HostHidden.hwnd)
    $pendingFg = ((Get-Prop $script:HostHidden 'pendingForeground' $false) -eq $true)
    if ($null -ne $cur -and $cur.visible -and -not $cur.minimized -and -not $pendingFg) {
      $script:HostHidden = $null
      Save-HostMarker
      return $null
    }
  } catch { /* 查不到就按原路径走 */ }
  $deadline = [int64]$script:HostHidden.lastSeenAt + [int64]$script:HostHidden.ttlMs
  if ($now -lt $deadline) {
    $script:HostHidden['lastSeenAt'] = $now
    Save-HostMarker
    return $null
  }
  try { return (Invoke-HostRestore $null $true) } catch {
    return [ordered]@{ ok = $false; op = 'restore'; error = 'HOST_RESTORE_FAILED'; detail = $_.Exception.Message; autoRestored = $true }
  }
}

function Restore-HostFromMarker {
  # 后端启动时先看上次留下的标记：进程被打死时屏幕还停留在「宿主收着」，这里把它还回去。
  $marker = Read-HostMarker
  if ($null -eq $marker) { return $null }
  $hwnd = [int64](Get-Prop $marker 'hwnd' 0)
  $note = $null
  if ($hwnd -gt 0) {
    $info = Get-HostWindowInfo -Hwnd $hwnd
    if ($null -ne $info -and $info.minimized) {
      [WindowsComputerUseNative]::ShowWindow([IntPtr]$hwnd, 9) | Out-Null
      Start-Sleep -Milliseconds 150
      $note = [ordered]@{
        hwnd = $hwnd; title = [string](Get-Prop $marker 'title' ''); restored = $true; source = 'marker'
        at = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
      }
    }
  }
  try { Remove-Item -LiteralPath (Get-HostMarkerPath) -Force -ErrorAction SilentlyContinue } catch { }
  return $note
}

function Invoke-HostShow {
  # 2026-12-14：**不抢焦点**地把一扇窗口亮出来 —— 还原最小化 / 抬 z 序 / 可选置顶。
  #
  # 为什么单独一条：见行以前只有 activate（要前台）与 hideHost / restoreHost（管自己那扇窗）两条路，
  # 中间那段「我想让人看见这扇窗，但人正在别的窗口里打字，别把他的前台换掉」没有原语可用 ——
  # 模型只能去 shell 里调 ShowWindow / SetWindowPos，那正是「把用户的窗口顺序打乱」的来源。
  #
  # 三条硬口径：
  #   ① 任意一扇窗口（别人的也算）：只动「可见性 + z 序」，不碰前台、一个键一个鼠标都不发；
  #   ② 还原用 SW_SHOWNOACTIVATE(4)，**绝不用 SW_RESTORE(9)** —— 后者会顺带激活目标窗；
  #   ③ 回执给量出来的真值：前台 hwnd 前后各取一次，`foregroundUnchanged` 不是承诺而是自证。
  param([object]$InputObject)
  $hwnd = [int64](Get-Prop $InputObject 'nativeWindowHandle' 0)
  $resolvedBy = 'windowId'
  if ($hwnd -le 0) {
    $pidHint = [int64](Get-Prop $InputObject 'processId' 0)
    $titleHint = ("" + (Get-Prop $InputObject 'windowTitle' '')).Trim()
    if ($pidHint -le 0 -and $titleHint -eq '') {
      throw 'BAD_ARGS: show 要指定窗口：windowId（uia:hwnd:<hwnd>…）/ pid / windowTitle。不猜窗口 —— 猜错就是把人正在用的窗亮到前面。'
    }
    # 显式 hwnd 是主路径（windowId 就解析成它）；只有给了 pid / 标题才走后端解析
    $target = Resolve-HostWindow $InputObject
    $hwnd = [int64]$target.hwnd
    $resolvedBy = [string]$target.resolvedBy
  }
  $info = Get-HostWindowInfo -Hwnd $hwnd
  if ($null -eq $info) {
    throw ('WINDOW_NOT_FOUND: hwnd={0} 现在不是一扇存在的窗口（程序关了 / 窗口重建过）。先用 act listWindows 拿新的 windowId。' -f $hwnd)
  }
  $ptr = [IntPtr]$hwnd
  $wasMinimized = [bool]$info.minimized
  $wasVisible = [bool]$info.visible
  $fgBefore = [int64]([WindowsComputerUseNative]::GetForegroundWindow().ToInt64())

  $route = 'already-visible'
  $restored = $false
  if ($wasMinimized -or -not $wasVisible) {
    # SW_SHOWNOACTIVATE = 4：按「最近的大小与位置」显示，**不激活**（SW_SHOWNORMAL=1 / SW_RESTORE=9 都会激活）
    [void][WindowsComputerUseNative]::ShowWindow($ptr, 4)
    Start-Sleep -Milliseconds 140
    $route = 'show-noactivate'
    $probe = Get-HostWindowInfo -Hwnd $hwnd
    if ($null -eq $probe -or $probe.minimized -or -not $probe.visible) {
      # 少数壳子不认 SW_SHOWNOACTIVATE（还原了却还挂着最小化态）：退回 window placement，showCmd 同样用 4
      $pl = New-Object WindowsComputerUseNative+WINDOWPLACEMENT
      $pl.length = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf([Type][WindowsComputerUseNative+WINDOWPLACEMENT])
      if ([WindowsComputerUseNative]::GetWindowPlacement($ptr, [ref]$pl)) {
        $pl.showCmd = [uint32]4
        [void][WindowsComputerUseNative]::SetWindowPlacement($ptr, [ref]$pl)
        Start-Sleep -Milliseconds 160
        $route = 'placement-noactivate'
        $probe = Get-HostWindowInfo -Hwnd $hwnd
      }
    }
    if ($null -ne $probe) { $info = $probe }
    $restored = [bool]($info.visible -eq $true -and $info.minimized -ne $true)
  }

  # z 序：默认只抬到**非置顶**那层的最上面（HWND_TOP = 0）；topmost:true 才真置顶，topmost:false 当场撤掉置顶。
  # 全部带 SWP_NOACTIVATE —— 这条动作的全部意义就是「抬上来但不拿前台」。
  $topmostWanted = $null
  $rawTop = Get-Prop $InputObject 'topmost' $null
  if ($null -ne $rawTop) { $topmostWanted = [bool]$rawTop }
  $insertAfter = [IntPtr]::Zero
  if ($topmostWanted -eq $true) { $insertAfter = [WindowsComputerUseNative]::HWND_TOPMOST }
  elseif ($topmostWanted -eq $false) { $insertAfter = [WindowsComputerUseNative]::HWND_NOTOPMOST }
  $flags = [uint32]([WindowsComputerUseNative]::SWP_NOMOVE -bor [WindowsComputerUseNative]::SWP_NOSIZE -bor [WindowsComputerUseNative]::SWP_NOACTIVATE)
  $zOk = [bool][WindowsComputerUseNative]::SetWindowPos($ptr, $insertAfter, 0, 0, 0, 0, $flags)
  Start-Sleep -Milliseconds 80

  $after = Get-HostWindowInfo -Hwnd $hwnd
  if ($null -eq $after) {
    throw ('WINDOW_NOT_FOUND: hwnd={0} 在这一步里消失了（窗口刚被程序关掉）。' -f $hwnd)
  }
  $exStyle = 0
  try { $exStyle = [int][WindowsComputerUseNative]::GetWindowLong($ptr, -20) } catch { $exStyle = 0 }
  $topmostNow = (($exStyle -band 0x8) -ne 0)
  $fgAfter = [int64]([WindowsComputerUseNative]::GetForegroundWindow().ToInt64())

  # 还原最小化窗口时，**目标程序自己**有时会把前台抢走（WinForms 改 WindowState、Electron 隐藏再显示，常在
  # 自己的消息循环里 Activate）。上面两条还原路都不激活，但一旦被它抢了，人在别处正在打的字就断了 ——
  # 所以当场验一次：抢了就用 GiveForeground（AttachThreadInput，不发键）把前台还回**原来那扇**，结果如实写进回执。
  $targetActivatedItself = [bool]($fgAfter -eq $hwnd -and $fgBefore -ne $hwnd -and $fgBefore -ne 0)
  $fgRestored = $false
  if ($targetActivatedItself) {
    try { [void][WindowsComputerUseNative]::GiveForeground([IntPtr]$fgBefore) } catch { }
    Start-Sleep -Milliseconds 140
    $fgAfter = [int64]([WindowsComputerUseNative]::GetForegroundWindow().ToInt64())
    $fgRestored = [bool]($fgAfter -eq $fgBefore)
  }
  $fgUnchanged = ($fgAfter -eq $fgBefore)

  # 状态账必须与现实对齐：这扇窗如果正被记成「收着」（hide），它现在亮回来了 —— 标记当场作废，
  # 否则下一次 `act status` / `restoreHost` 会照旧按「它还收着」去改一台已经亮着的窗口。
  $markersCleared = @()
  if ($null -ne $script:HostHidden -and [int64]$script:HostHidden.hwnd -eq $hwnd) {
    $script:HostHidden = $null
    Save-HostMarker
    $markersCleared += 'hide'
  }

  $result = [ordered]@{
    ok = $true; action = 'host_window'; op = 'show'
    hwnd = $hwnd; title = [string]$after.title; processId = [int]$after.processId; resolvedBy = $resolvedBy
    rect = $after.rect
    wasVisible = $wasVisible; wasMinimized = $wasMinimized
    visible = [bool]$after.visible; minimized = [bool]$after.minimized
    restored = $restored; route = $route
    topmostRequested = $topmostWanted; topmostNow = $topmostNow; zOrderOk = $zOk
    foregroundBefore = $fgBefore; foregroundAfter = $fgAfter
    foregroundUnchanged = $fgUnchanged; focusedNow = ($fgAfter -eq $hwnd)
    targetActivatedItself = $targetActivatedItself; foregroundRestored = $fgRestored
    note = '窗口亮出来了，前台没动（SW_SHOWNOACTIVATE + SWP_NOACTIVATE）。要它拿键盘焦点用 activate；要它收起/还回宿主窗用 hideHost / restoreHost。'
  }
  if ($targetActivatedItself) {
    # 不许含糊：这扇窗自己抢了前台，回执必须写清「抢了」以及「还回去了没有」——
    # 不写就等于把「前台没动」这句人话钉在一个已经不成立的事实上。
    if ($fgRestored) {
      $result['note'] = '窗口亮出来了。还原时这扇窗自己把前台抢了过去（它自己的程序在还原时 Activate），已当场把前台还回原来那扇 —— 人正在打的字没被打断。要它拿键盘焦点用 activate；要它收起/还回宿主窗用 hideHost / restoreHost。'
    } else {
      $result['note'] = '窗口亮出来了，但还原时这扇窗自己把前台抢了过去，还回原来那扇没成功（系统前台锁）。人如果在别处打字，焦点可能已经换了 —— 必要时请人点回去；只想让它亮着就用 topmost，别反复 show。'
    }
  }
  if ($markersCleared.Count -gt 0) { $result['stateCleared'] = ($markersCleared -join ',') }
  if ($wasMinimized -and -not $restored) {
    # 如实报失败：两条不激活的还原路都没成，别把「还挂着最小化」说成成功（后面等着看屏幕的人会被骗）
    $result['ok'] = $false
    $result['error'] = 'SHOW_FAILED'
    $result['detail'] = 'ShowWindow(SW_SHOWNOACTIVATE) 与 SetWindowPlacement 之后它还在最小化/不可见 —— 这个程序拒绝了不激活的还原。要它回来只能 activate（会抢前台），或者请人在任务栏点一下。'
  }
  return $result
}

function Invoke-HostWindowAction {
  param([object]$InputObject)
  $op = ("" + (Get-Prop $InputObject 'op' 'status')).Trim().ToLowerInvariant()
  switch ($op) {
    'hide' { return (Invoke-HostHide $InputObject) }
    'renew' { return (Invoke-HostRenew $InputObject) }
    'show' { return (Invoke-HostShow $InputObject) }
    'restore' {
      $auto = [bool](Get-Prop $InputObject 'auto' $false)
      return (Invoke-HostRestore $InputObject $auto)
    }
    'status' {
      $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
      $result = [ordered]@{
        ok = $true; action = 'host_window'; op = 'status'
        hidden = ($null -ne $script:HostHidden)
      }
      # 人手空闲（B2）：`act status` 本来就要为这一行跑一次往返，顺手把「最后一次真实键鼠是多少 ms 前」
      # 带回去 —— 不为它单开一次调用。口径与打字守卫完全同源（同一个 GetLastInputInfo）：
      #   · userIdleMs ≥ 0   = 最后一次键鼠距今多少 ms（**含见行自己发的那一下**，见下一行）
      #   · lastInputOurs    = 那一下是见行自己发的（Set-OwnInputMark 记的 tick 等于当前 tick）
      #                        → 之后人没碰过；数字仍从我们那一下算起，念的时候要说明
      #   · userIdleMs = -1  = GetLastInputInfo 失败（量不到，别当成空闲）
      # 为什么不在 Node 侧自己量：core\idle.mjs 的探针每次都要 Add-Type 编译 C#（冷 2–5 s），
      # 而后端进程**早就编译好**了同一个 P/Invoke（WindowsComputerUseNative::UserIdleMs）。
      try {
        $result['userIdleMs'] = [int64]([WindowsComputerUseNative]::UserIdleMs())
        $lastTick = [WindowsComputerUseNative]::LastInputTick()
        $result['lastInputOurs'] = [bool]($script:OwnInputTick -ne 0 -and $lastTick -ne 0 -and $lastTick -eq $script:OwnInputTick)
      } catch {
        $result['userIdleMs'] = [int64]-1
        $result['lastInputOurs'] = $false
      }
      # 低层钩子（1.x）：把「人手」从「任何输入」里刨出来 —— 上面两个数字都会把见行自己发的那一下
      # 算进去，钩子用 dwExtraInfo 标记认得出哪些是我们的。
      #   · humanIdleMs  = 最后一次**真人**键鼠距今多少 ms（-1 = 钩子没挂或还没见过事件）
      #   · humanBurst   = 近 600 ms 真人事件数（键/鼠分开给）：≥4 就是「还在连续操作」
      #   · injectedOtherIdleMs = 最后一次**别的程序**注入的事件（宏键盘 / 远程桌面 / 辅助工具），
      #                            按人口径算，只在这里留一个观察值
      # 钩子没挂（Available=false）时 Node 侧退回 userIdleMs，语义不变。
      try {
        $snap = Get-InputSnapshot
        $result['inputWatch'] = [ordered]@{
          available = [bool]$snap['available']
          humanIdleMs = [int64]$snap['humanIdleMs']
          ownIdleMs = [int64]$snap['ownIdleMs']
          injectedOtherIdleMs = [int64]$snap['injectedOtherIdleMs']
          humanBurst = [int]$snap['humanBurst']
          keyBurst = [int]$snap['keyBurst']
          mouseBurst = [int]$snap['mouseBurst']
          lastHumanKey = [bool]$snap['lastHumanKey']
          events = [int]$snap['events']
          failure = [string]$snap['failure']
        }
      } catch { }
      if ($null -ne $script:HostHidden) {
        $deadline = [int64]$script:HostHidden.lastSeenAt + [int64]$script:HostHidden.ttlMs
        $result['hwnd'] = [int64]$script:HostHidden.hwnd
        $result['title'] = [string]$script:HostHidden.title
        $result['hiddenForMs'] = ($now - [int64]$script:HostHidden.hiddenAt)
        $result['ttlMs'] = [int64]$script:HostHidden.ttlMs
        $result['remainingMs'] = [Math]::Max([int64]0, ($deadline - $now))
      }
      if ($null -ne $script:HostRecovered) { $result['startupRestored'] = $script:HostRecovered }
      return $result
    }
    default { throw ('HOST_BAD_OP: op 只能是 hide / renew / restore / show / status（收到 {0}）。' -f $op) }
  }
}

# ============================================================================
# 顶层窗口枚举（0.63.0）：act listWindows
#
# 为什么需要（记录 J-5）：金蝶的「选择单据」这类弹层是**独立顶层窗口**，PrintWindow 只画主窗口那一棵，
# 主窗口截图里一个都看不见 —— 于是「点了没反应」的真相是「连点了 7 次、叠了 7 个弹层」。
# 这条动作的全部价值：一眼数得清这个进程现在到底有几扇可见顶层窗口、谁在前台、谁和谁完全重合。
#
# 口径复用 Get-NativeWindowList（同一套 TopLevelWindows = EnumWindows，**Z 序，最上层在前**），
# 这里只做「按 pid 过滤 + 标前台/最小化 + 找位置重合 + 裁字段」，不另写一套 EnumWindows。
# ============================================================================
$script:HostFamily = $null
$script:HostFamilyAt = 0

function Get-HostFamilyPids {
  # 「见行自己这一家」的进程 = 后端自己 + 祖先链 + `$env:SEEACT_HOST_PID`（独立端的窗口壳子）。
  #
  # 为什么**只往上走 + 一个明确的壳子 pid**，不把子进程全算进来：
  #   · 祖先链 = 宿主的聊天界面（独立端是 `SeeActShell.exe` 的祖辈 node 服务；插件身份是 DSH 客户端）
  #   · 独立端的壳子是 node 服务**派出来的子进程**，只往上走看不见它 —— 2026-11-19 诊断包里
  #     `act hideHost` 报 `HOST_NOT_FOUND: 找过：ancestor` 就是这个原因。所以 `src\server\shell.mjs`
  #     起壳子后把 pid 写进 `SEEACT_HOST_PID`，这里认这个变量。
  #   · **不能**把「祖先的所有子进程」都算自己人：`act launch` 起的记事本/金蝶正是后端的子进程，
  #     算进来就会把**用户要操作的程序**标成「见行自己」，比不标更危险（2026-11-19 台架实测：
  #     探针窗被标 self=true 就是这一条）。
  #
  # 用途只有两处：① `act listWindows` / `see shot` 标出「这扇窗是见行自己」，让调用方别拿自己的
  # 聊天界面当目标程序看；② hideHost / restoreHost 找宿主。家族集不单独缓存（纯内存遍历 ~1 ms，缓存反而有滞后）；
  # 进程表由 Get-ProcessTable 缓存 10 s。
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  $set = New-Object 'System.Collections.Generic.HashSet[int]'
  [void]$set.Add([int]$PID)
  # 独立端的窗口壳子（见 src\server\shell.mjs 设的这个变量）
  $hostPid = 0
  [void][int]::TryParse([string]$env:SEEACT_HOST_PID, [ref]$hostPid)
  if ($hostPid -gt 0) {
    [void]$set.Add($hostPid)
    # 壳子自己的子进程（WebView2 的 msedgewebview2.exe 之类）也可能有顶层窗 —— 只加一层
    $table0 = Get-ProcessTable
    foreach ($id in $table0.Keys) {
      $info0 = $table0[$id]
      if ($null -ne $info0 -and [int]$info0.ppid -eq $hostPid) { [void]$set.Add([int]$id) }
    }
  }
  $ancestors = New-Object System.Collections.Generic.List[int]
  # 注意：Get-HostAncestorPids 是 `return ,$pids`（把整份 List 当一个对象返回），
  # 所以这里拿到的第一层是 List 本身 —— 直接 `foreach ($p in @($list))` 会把 List 当 int 转，
  # 报 "Cannot convert ... List`1[System.Int32] ... to type System.Int32"，家族集当场退化成「只有自己」，
  # 于是所有窗都是 self=false（2026-11-19 实测踩到）。这里拆一层。
  try {
    foreach ($item in (Get-HostAncestorPids)) {
      if ($item -is [int]) { $ancestors.Add([int]$item) }
      else { foreach ($one in $item) { $ancestors.Add([int]$one) } }
    }
  } catch { }
  foreach ($p in $ancestors) { [void]$set.Add([int]$p) }
  $script:HostFamily = $set
  $script:HostFamilyAt = $now
  return $set
}

function Test-HostProcessId {
  param([int]$ProcessId)
  if (-not $ProcessId) { return $false }
  try { return (Get-HostFamilyPids).Contains([int]$ProcessId) } catch { return $false }
}

function Get-TargetWindowMeta {
  # 回执里「这次看/截的是哪扇窗」——`see shot` 只报屏幕矩形时，调用方没法发现
  # 「截到的是见行自己的聊天界面」（2026-11-19 诊断包：三次 find/shot 全落在自己身上，
  # 回执只说矩形，模型拿它当金蝶继续操作）。
  param([object]$Window)
  if ($null -eq $Window) { return $null }
  $h = [int64](Get-Prop $Window 'nativeWindowHandle' 0)
  $p = [int](Get-Prop $Window 'processId' 0)
  # 0.85.2：这扇窗**最小化了** / 目标进程**权限比见行高**，都是「截不到也点不动」的真原因 ——
  # 不写出来，回执只能说「可能被别的窗口挡住」，人往遮挡上找（2026-11-19 诊断包）。
  $minimized = $false
  $visible = $false
  if ($h -gt 0) {
    try { $minimized = [WindowsComputerUseNative]::IsIconic([IntPtr]$h) } catch { }
    try { $visible = [WindowsComputerUseNative]::IsWindowVisible([IntPtr]$h) } catch { }
  }
  $meta = [ordered]@{
    hwnd = $h
    processId = $p
    title = [string](Get-Prop $Window 'name' '')
    self = (Test-HostProcessId $p)
    minimized = $minimized
    visible = $visible
  }
  $privilege = Get-TargetPrivilegeInfo -ProcessId $p
  if ($null -ne $privilege) {
    $meta.elevated = $true
    $meta.integrity = $privilege.integrity
    $meta.selfIntegrity = $privilege.selfIntegrity
  }
  return $meta
}

function Get-VisibleTopWindowRows {
  # 按 pid 数可见顶层窗口（Z 序，最上在前）。`act listWindows` 与 `see shot{scope:"all"}` 共用这一份
  # —— 「能数的窗」和「能截的窗」必须是同一批，两份口径各写一遍迟早漂开。
  #
  # 0.85.1：`$ProcessId = 0` = **全桌面**。以前这条动作非要 pid 不可，而调用方手里往往
  # 一个 pid 都没有（NEED_TARGET 死胡同，2026-11-19 诊断包连撞三次后直接把人叫来接手）。
  #
  # 返回 `List[object]`（**带前导逗号**：不带的话 PowerShell 会把 List 摊成 object[]，只有一扇窗时
  # 调用方拿到的就是那个 hashtable 本身，`.Count` 变成键数 —— 实测踩过）。
  param([int]$ProcessId, [bool]$IncludeMinimized = $false, [bool]$CheckResponsive = $true)
  $foreground = [WindowsComputerUseNative]::GetForegroundWindow()
  $rows = New-Object System.Collections.Generic.List[object]
  $z = 0
  foreach ($handle in [WindowsComputerUseNative]::TopLevelWindows()) {
    $owner = [uint32]0
    [void][WindowsComputerUseNative]::GetWindowThreadProcessId($handle, [ref]$owner)
    if ($ProcessId -gt 0 -and [int]$owner -ne $ProcessId) { continue }
    $visible = [WindowsComputerUseNative]::IsWindowVisible($handle)
    $iconic = [WindowsComputerUseNative]::IsIconic($handle)
    # 完全看不见（连同最小化都算不上）的不要；最小化的要人开口才收（默认只数「此刻真在屏幕上的」）
    if (-not $visible -and -not $iconic) { continue }
    if ($iconic -and -not $IncludeMinimized) { continue }
    $title = New-Object System.Text.StringBuilder 2048
    [void][WindowsComputerUseNative]::GetWindowText($handle, $title, $title.Capacity)
    $class = New-Object System.Text.StringBuilder 256
    [void][WindowsComputerUseNative]::GetClassName($handle, $class, $class.Capacity)
    $rect = New-Object WindowsComputerUseNative+RECT
    if (-not [WindowsComputerUseNative]::GetWindowRect($handle, [ref]$rect)) { continue }
    $hwnd = $handle.ToInt64()
    $rows.Add([ordered]@{
      z = $z
      uiaId = "uia:hwnd:${hwnd}:pid:${owner}"
      hwnd = $hwnd
      title = $title.ToString()
      className = $class.ToString()
      processId = [int]$owner
      rect = [ordered]@{ x = $rect.left; y = $rect.top; width = ($rect.right - $rect.left); height = ($rect.bottom - $rect.top) }
      foreground = ($foreground -eq $handle)
      minimized = $iconic
      visible = $visible
      self = (Test-HostProcessId ([int]$owner))
      # IsResponsive 是 SendMessageTimeout：**一扇挂死的窗口就要等满超时**。按 pid 数窗（几扇）值得付，
      # 数整个桌面（几十扇、里面常有一两个挂死的自绘客户端）会把整条动作拖过 12 s 超时
      # —— 2026-11-19 实测：全桌面 15.9 s 超时、按 pid 不到 1 s。全桌面时这一列留空（$null =「没测」），
      # 别写成 false 冒充「它不响应」。
      responsive = $(if ($CheckResponsive) { [WindowsComputerUseNative]::IsResponsive($handle) } else { $null })
    })
    $z += 1
  }
  return ,$rows
}

function Invoke-WindowListAction {
  param([object]$InputObject)
  $pidFilter = [int](Get-Prop $InputObject 'processId' 0)
  $hwndFilter = [int64](Get-Prop $InputObject 'nativeWindowHandle' 0)
  $includeMinimized = [bool](Get-Prop $InputObject 'includeMinimized' $false)
  if (-not $pidFilter -and $hwndFilter -gt 0) {
    $ownerOfTarget = [uint32]0
    [void][WindowsComputerUseNative]::GetWindowThreadProcessId([IntPtr]$hwndFilter, [ref]$ownerOfTarget)
    $pidFilter = [int]$ownerOfTarget
  }
  $foreground = [WindowsComputerUseNative]::GetForegroundWindow()
  # 0.85.1：没给 pid = 数**整个桌面**。这条动作最常见的用法是「我手里一个 pid 都没有，
  # 帮我看看屏幕上现在有哪些窗口、哪扇是目标程序」—— 以前这时候回 NEED_TARGET，
  # 而它建议的下一步（`act find{controlType:"Window"}`）查的是当前前台窗口，等于原地打转。
  $scopeAll = (-not $pidFilter)
  # 全桌面不测「响不响应」（见 Get-VisibleTopWindowRows 里的注释：挂死的窗口会把整条拖过超时）
  $rows = Get-VisibleTopWindowRows -ProcessId $pidFilter -IncludeMinimized $includeMinimized -CheckResponsive (-not $scopeAll)
  if ($rows.Count -eq 0) {
    if ($scopeAll) {
      return ([ordered]@{
        ok = $false; action = 'window_list'; error = 'NO_VISIBLE_WINDOWS'; count = 0
        windows = @()
        foreground = (Get-ForegroundDiagnostic)
        foregroundHwnd = [int64]$foreground
        detail = '桌面上此刻没有可见的顶层窗口（都最小化了？传 includeMinimized:true 再看）。'
      })
    }
    return ([ordered]@{
      ok = $false; action = 'window_list'; error = 'NO_VISIBLE_WINDOWS'; processId = $pidFilter; count = 0
      windows = @()
      foreground = (Get-ForegroundDiagnostic)
      foregroundHwnd = [int64]$foreground
      detail = ('pid {0} 没有可见的顶层窗口（进程已退出？只剩隐藏的宿主窗？）。传 includeMinimized:true 看看最小化的那些。' -f $pidFilter)
    })
  }
  # 位置完全重合 = 典型「同一个弹层被连点出来 N 个」：这是「以为没点上」最常见的现场，必须直接说破。
  $duplicates = New-Object System.Collections.Generic.List[object]
  foreach ($group in ($rows | Group-Object { '{0},{1},{2},{3}' -f $_.rect.x, $_.rect.y, $_.rect.width, $_.rect.height })) {
    if ($group.Count -lt 2) { continue }
    $hwndList = New-Object System.Collections.Generic.List[object]
    $titleList = New-Object System.Collections.Generic.List[object]
    foreach ($item in $group.Group) { $hwndList.Add($item.hwnd); $titleList.Add($item.title) }
    $duplicates.Add([ordered]@{ rect = $group.Group[0].rect; hwnds = $hwndList.ToArray(); titles = $titleList.ToArray() })
  }
  $result = [ordered]@{}
  $result['ok'] = $true
  $result['action'] = 'window_list'
  if ($scopeAll) { $result['scope'] = 'desktop' } else { $result['processId'] = $pidFilter }
  $result['count'] = $rows.Count
  $result['includeMinimized'] = $includeMinimized
  $result['foregroundHwnd'] = [int64]$foreground
  # 前台真身（2026-12-23）：foregroundHwnd 为 0 或不在 windows[] 里时，必须能直接看出是
  # 「没有前台窗（锁屏/安全桌面/会话非活动）」还是「一扇隐藏/最小化的窗在前台」。
  $result['foreground'] = Get-ForegroundDiagnostic
  # 注意：这里别写 `@($rows)` —— PS 5.1 的 PSToObjectArrayBinder 在「List[object] + try/catch」下会抛
  # System.ArgumentException: 参数类型不匹配（实测，栈里是 Expression.Condition）；`.ToArray()` 稳。
  $result['windows'] = $rows.ToArray()
  $result['duplicates'] = $duplicates.ToArray()
  return $result
}

# ---------------------------------------------------------------------------
# 剪贴板 / 进程（2026-12-03）
#
# 为什么要这两条（2026-12-03 对标 dsh-windows-mcp 后定的）：
#   · 剪贴板是**数据搬运**的入口：把导出的表搬进录单界面、把算好的结果交给用户直接粘。
#     以前只有 `act type` 内部的粘贴通道（会还原、会排除历史），模型自己读不到、也写不了。
#   · 进程是**开工前确认**的入口：客户现场「金蝶客户端开没开、是哪个 pid」现在只能靠 shell 的
#     Get-Process 绕一圈（提示词里就是这么教的），慢一步且回执不统一。
#
# 两条都不动键鼠、不动前台：不进 MUTATING、不需要 Esc 闸门。剪贴板可能被剪贴板管理器 /
# 密码管理器短暂占着（OpenClipboard 失败），所以都重试三次再报 CLIPBOARD_BUSY ——
# 只留一句英文异常的话，模型只会原样重试。
# ---------------------------------------------------------------------------

function Invoke-ClipboardRead {
  param([object]$InputObject)
  $text = ''
  $hasFiles = $false
  $lastError = $null
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    try {
      $text = ''
      if ([System.Windows.Forms.Clipboard]::ContainsText()) {
        $text = [string][System.Windows.Forms.Clipboard]::GetText()
      }
      # 文件也算一种内容：只报「有没有」和「几个」，不把路径摊开（路径可能带客户名）
      $hasFiles = [bool][System.Windows.Forms.Clipboard]::ContainsFileDropList()
      $lastError = $null
      break
    } catch {
      $lastError = $_.Exception.Message
      Start-Sleep -Milliseconds 120
    }
  }
  if ($null -ne $lastError) {
    return ([ordered]@{
      ok = $false
      action = 'clipboard_read'
      error = 'CLIPBOARD_BUSY'
      detail = ('剪贴板被别的程序占着（{0}）—— 稍后再试，或者让人自己复制一次再读。' -f $lastError)
    })
  }
  return ([ordered]@{
    ok = $true
    action = 'clipboard_read'
    text = $text
    chars = $text.Length
    hasFiles = $hasFiles
  })
}

function Invoke-ClipboardWrite {
  param([object]$InputObject)
  $text = [string](Get-Prop $InputObject 'text' '')
  # 空串不写：要清空剪贴板是人的决定，不该成为模型顺手的一下。
  if ([string]::IsNullOrEmpty($text)) {
    return ([ordered]@{
      ok = $false
      action = 'clipboard_write'
      error = 'BAD_ARGS'
      detail = 'clipboardWrite 要有 text（空串不写 —— 要清空剪贴板请人自己按）。'
    })
  }
  $lastError = $null
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    try {
      [System.Windows.Forms.Clipboard]::SetText($text)
      $lastError = $null
      break
    } catch {
      $lastError = $_.Exception.Message
      Start-Sleep -Milliseconds 120
    }
  }
  if ($null -ne $lastError) {
    return ([ordered]@{
      ok = $false
      action = 'clipboard_write'
      error = 'CLIPBOARD_BUSY'
      detail = ('剪贴板被别的程序占着（{0}）—— 稍后再试。' -f $lastError)
    })
  }
  # 写回自证：SetText 不抛也可能被剪贴板管理器抢先改写，读一次再报（和动作层「做了不等于做对」口径一致）。
  # 2026-12-03 实测：紧接着读会撞上「管理器正握着剪贴板」的窗口，ContainsText 抛/回空（readbackChars=0），
  # 于是报 verified:false —— 人其实写成功了，是自证太急。所以读回带退避重试，读到一致就停。
  $readback = ''
  $verified = $false
  for ($i = 0; $i -lt 4; $i++) {
    if ($i -gt 0) { Start-Sleep -Milliseconds (80 * $i) }
    try {
      if ([System.Windows.Forms.Clipboard]::ContainsText()) { $readback = [string][System.Windows.Forms.Clipboard]::GetText() }
    } catch {
      $readback = ''
    }
    if ($readback -eq $text) { $verified = $true; break }
  }
  $verified = ($readback -eq $text)
  return ([ordered]@{
    ok = $true
    action = 'clipboard_write'
    chars = $text.Length
    verified = $verified
    readbackChars = $readback.Length
    note = $(if ($verified) { '' } else { '写进去了但立刻读回不一致（剪贴板管理器可能改写过）—— 用 clipboardRead 再拿一次确认。' })
  })
}

function Invoke-ProcessList {
  param([object]$InputObject)
  $nameFilter = [string](Get-Prop $InputObject 'name' '')
  $pidFilter = [int](Get-Prop $InputObject 'pid' 0)
  $limit = [int](Get-Prop $InputObject 'limit' 50)
  $allowEmpty = [bool](Get-Prop $InputObject 'allowEmpty' $false)
  if ($limit -le 0) { $limit = 50 }
  if ($limit -gt 500) { $limit = 500 }
  $rows = New-Object System.Collections.Generic.List[object]
  $total = 0
  foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
    if ($pidFilter -gt 0 -and $p.Id -ne $pidFilter) { continue }
    if ($nameFilter -and ($p.ProcessName -notlike ('*' + $nameFilter + '*'))) { continue }
    $total++
    if ($rows.Count -ge $limit) { continue }
    $title = ''
    try { $title = [string]$p.MainWindowTitle } catch { $title = '' }
    $started = ''
    try { $started = $p.StartTime.ToString('yyyy-MM-dd HH:mm:ss') } catch { $started = '' }
    $memoryMb = 0
    try { $memoryMb = [math]::Round($p.WorkingSet64 / 1MB, 1) } catch { $memoryMb = 0 }
    # 不读 $p.Responding：它给每扇窗发 WM_NULL，挂死的进程会把整条拖住（和 window_list 全桌面档同一个坑）
    $rows.Add([ordered]@{
      pid = $p.Id
      name = $p.ProcessName
      title = $title
      memoryMB = $memoryMb
      startedAt = $started
    })
  }
  if ($rows.Count -eq 0) {
    if ($allowEmpty) {
      return ([ordered]@{
        ok = $true; action = 'process_list'; count = 0; total = 0; processes = @()
        filter = [ordered]@{ name = $nameFilter; pid = $pidFilter }
      })
    }
    $needle = $(if ($nameFilter) { "名字含「$nameFilter」的" } else { '指定的' })
    return ([ordered]@{
      ok = $false
      action = 'process_list'
      error = 'NO_MATCHING_PROCESS'
      detail = ("没有{0}进程在跑（pid {1}）。要列表不报错就传 allowEmpty:true；客户现场先确认客户端是不是还没起。" -f $needle, $pidFilter)
    })
  }
  return ([ordered]@{
    ok = $true
    action = 'process_list'
    count = $rows.Count
    total = $total
    truncated = ($total -gt $rows.Count)
    filter = [ordered]@{ name = $nameFilter; pid = $pidFilter }
    processes = $rows.ToArray()
  })
}

function Get-RootElementForHwnd {
  # 0.11.8：`AutomationElement::FromHandle` 是每次 find/click 都要付的固定开销
  # （实测 0.3–0.5 s，跨进程 UIA 握手）。同一个窗口在几十秒内不会换 provider，
  # 所以按 hwnd 缓存句柄，命中就只付一次 IsWindow（微秒级）。
  # 失效：IsWindow 为假、或快路径抛异常时整表清空（宁可多付一次 FromHandle，不能拿死元素干活）。
  param([long]$Hwnd, [int]$TtlMs = 60000)
  if ($Hwnd -eq 0) { return $null }
  $ptr = [IntPtr]$Hwnd
  if (-not [WindowsComputerUseNative]::IsWindow($ptr)) {
    [void]$script:RootElementCache.Remove([string]$Hwnd)
    return $null
  }
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  $entry = $script:RootElementCache[[string]$Hwnd]
  if ($null -ne $entry -and ($now - [int64]$entry.ts) -le $TtlMs) {
    # 缓存命中还要验「这个元素还是这扇窗」：hwnd 会被系统回收（关掉记事本、几毫秒内新记事本拿到同一个号），
    # 而 IsWindow 只证明「这个号现在有窗」，不证明「缓存里那个元素还活着」。实测后果很难查：
    # OCR 一直返回 0 行、imageBounds 是旧窗口的位置，看起来像「OCR 坏了 / 窗口没画出来」。
    $alive = $false
    try { $alive = ([int64]$entry.element.Current.NativeWindowHandle -eq $Hwnd) } catch { $alive = $false }
    if ($alive) { return $entry.element }
    [void]$script:RootElementCache.Remove([string]$Hwnd)
  }
  $element = Invoke-Safe { [System.Windows.Automation.AutomationElement]::FromHandle($ptr) } $null
  if ($null -eq $element) { return $null }
  $script:RootElementCache[[string]$Hwnd] = @{ element = $element; ts = $now }
  return $element
}

function Resolve-TargetWindow {
  param([object]$InputObject)
  if (-not (Has-WindowTarget $InputObject)) { return $null }

  $hwnd = Get-Prop $InputObject "nativeWindowHandle" $null
  if ($null -ne $hwnd) {
    $element = Get-RootElementForHwnd ([int64]$hwnd)
    if ($null -eq $element) { throw ("WINDOW_NOT_MATCHED: hwnd=$hwnd 已经不是一个可用的 UIA 窗口（多半已关闭或被重建）。" + (Format-WindowMissCandidates $InputObject)) }
    return $element
  }

  # This used to enumerate every top-level window a second time (the first
  # enumeration already happened in Get-ObservationWindow): that duplicate is
  # ~200-500 ms of every find. Resolve through Get-ObservationWindow instead so
  # a cache hit costs a FromHandle.
  $info = Get-ObservationWindow $InputObject "active_window"
  if ($null -eq $info) { throw (Format-WindowMissCandidates $InputObject) }
  $element = Get-RootElementForHwnd ([int64]$info.nativeWindowHandle)
  if ($null -eq $element) { throw ("WINDOW_NOT_MATCHED: 匹配到的窗口 hwnd=$($info.nativeWindowHandle) 取不到 UIA 根元素。" + (Format-WindowMissCandidates $InputObject)) }
  return $element
}

function Get-ScopeRoot {
  param([string]$Scope, [object]$InputObject = $null)
  if ($Scope -eq "desktop") {
    return [System.Windows.Automation.AutomationElement]::RootElement
  }

  $target = Resolve-TargetWindow $InputObject
  if ($null -ne $target) {
    if ([bool](Get-Prop $InputObject "activate" $false)) {
      [void](Set-WindowForeground $target)
    }
    return $target
  }

  $hwnd = [IntPtr](Get-WorkWindow)
  if ($hwnd -ne [IntPtr]::Zero) {
    $element = Get-RootElementForHwnd ([int64]$hwnd)
    if ($null -ne $element) { return $element }
  }
  return [System.Windows.Automation.AutomationElement]::RootElement
}

# ============================================================================
# Tree + element resolution
# ============================================================================

function Get-Children {
  param(
    [System.Windows.Automation.AutomationElement]$Element,
    [string]$ViewMode = "control", [bool]$IncludeOffscreen = $false,
    [int]$MaxChildren = 4096
  )
  # Match the filtered TreeWalker projection used by trees (including nodes
  # promoted through non-control containers), so legacy path ids stay resolvable.
  $items = New-Object "System.Collections.Generic.List[System.Windows.Automation.AutomationElement]"
  try {
    $cache = New-ElementCacheRequest "compact"
    $walker = New-Object System.Windows.Automation.TreeWalker -ArgumentList (Get-ViewCondition $ViewMode $IncludeOffscreen)
    $child = $walker.GetFirstChild($Element, $cache)
    while ($null -ne $child -and $items.Count -lt $MaxChildren) {
      $items.Add($child)
      if ($items.Count -ge $MaxChildren) { break }
      $child = $walker.GetNextSibling($child, $cache)
    }
  } catch { }
  return ,$items
}

function Test-TreeBudget {
  param([object]$Traversal)
  if ($Traversal.watch.ElapsedMilliseconds -ge $Traversal.budgetMs) {
    $Traversal.reason = "timeBudget"
    return $false
  }
  return $true
}

function Convert-Tree {
  param(
    [System.Windows.Automation.AutomationElement]$Element,
    [string]$Path, [int]$Depth, [int]$MaxDepth, [ref]$Count, [int]$MaxNodes,
    [string]$ViewMode = "control", [bool]$IncludeOffscreen = $false,
    [string]$DetailLevel = "compact", [object]$Traversal, [object]$Owner = $null,
    [int]$Level = -1
  )
  if ($Count.Value -ge $MaxNodes) { $Traversal.reason = "maxNodes"; return $null }
  if (-not (Test-TreeBudget $Traversal)) { return $null }
  if ($Level -lt 0) { $Level = $Depth }
  $previousOwner = $script:ObservationOwner
  if ($null -eq $Owner -and $null -ne $script:NativeOwners) {
    $nativeHwnd = 0
    try { $nativeHwnd = [int64]$Element.Cached.NativeWindowHandle } catch { $nativeHwnd = 0 }
    $Owner = $script:NativeOwners[[string]$nativeHwnd]
  }
  $script:ObservationOwner = $Owner
  $info = Convert-ElementInfo -Element $Element -Id "uia:$Path" -Depth $Depth -DetailLevel $DetailLevel -UseCache
  $Count.Value++
  # Chromium nests a page six or more levels down, under unnamed layout panes
  # (NonClientView, ClientView, View...), and Firefox-family browsers put it
  # under three unnamed Gecko panes (#56). In window-scoped trees those panes do
  # not use up maxDepth, so the default depths reach the page; 16 extra levels
  # bound the recursion. Desktop trees stay an overview of every window.
  $childLevel = $Level + 1
  if ($Traversal.browserLayout -and $info.controlType -eq 'Pane' -and [string]::IsNullOrEmpty($info.name)) {
    $frameworkId = ''
    try { $frameworkId = $Element.Cached.FrameworkId } catch { $frameworkId = '' }
    if ($frameworkId -in @('Chrome', 'Gecko')) { $childLevel = $Level }
  }
  $childrenOut = New-Object System.Collections.Generic.List[object]
  if ($childLevel -le $MaxDepth -and $Depth -lt $MaxDepth + 16 -and $Count.Value -lt $MaxNodes -and (Test-TreeBudget $Traversal)) {
    try {
      $child = $Traversal.walker.GetFirstChild($Element, $Traversal.cache)
      $i = 0
      while ($null -ne $child) {
        if ($Count.Value -ge $MaxNodes -or -not (Test-TreeBudget $Traversal)) { break }
        $childOut = Convert-Tree -Element $child -Path "$Path.$i" -Depth ($Depth + 1) -MaxDepth $MaxDepth -Count $Count -MaxNodes $MaxNodes -ViewMode $ViewMode -IncludeOffscreen $IncludeOffscreen -DetailLevel $DetailLevel -Traversal $Traversal -Owner $Owner -Level $childLevel
        if ($null -ne $childOut) { $childrenOut.Add($childOut) }
        if ($Count.Value -ge $MaxNodes -or $null -ne $Traversal.reason -or -not (Test-TreeBudget $Traversal)) { break }
        $child = $Traversal.walker.GetNextSibling($child, $Traversal.cache)
        $i++
      }
    } catch {
      $Traversal.reason = "providerError"
      $Traversal.error = $_.Exception.Message
    }
  }
  if ($Count.Value -ge $MaxNodes -and $null -eq $Traversal.reason) { $Traversal.reason = "maxNodes" }
  $info["children"] = @($childrenOut.ToArray())
  $script:ObservationOwner = $previousOwner
  return $info
}

function Resolve-Element {
  param([string]$ElementId, [object]$InputObject = $null)
  if ([string]::IsNullOrWhiteSpace($ElementId)) {
    throw "elementId is required."
  }


  if ($ElementId -match '^uia:hwnd:(\d+):pid:(\d+)$') {
    $handle = [IntPtr]([int64]$Matches[1])
    $expectedOwner = [uint32]$Matches[2]
    $null = Get-ViewMode $InputObject "control"
    $ownerId = [uint32]0
    [void][WindowsComputerUseNative]::GetWindowThreadProcessId($handle, [ref]$ownerId)
    if (-not [WindowsComputerUseNative]::IsWindow($handle) -or $ownerId -ne $expectedOwner) { throw 'Window identity changed; refresh the window list.' }
    if (Has-WindowTarget $InputObject) {
      $requested = Get-ObservationWindow $InputObject
      if ([int64]$requested.nativeWindowHandle -ne $handle.ToInt64()) { throw 'Element belongs to a different target window; re-observe before acting.' }
    }
    return [System.Windows.Automation.AutomationElement]::FromHandle($handle)
  }

  # Preferred form: uia:rt:<n>-<n>-... resolved by RuntimeId (stable for the
  # life of the owning process, immune to UI re-layouts).
  if ($ElementId -match '^uia:rt:(.+)$') {
    $runtimeText = $Matches[1]
    if ($runtimeText -notmatch '^-?\d+(?:--?\d+)+$') { throw "Malformed runtime element id '$ElementId'." }
    # RuntimeId lookup bypasses view traversal, but the declared view filters
    # must still be validated here — an illegal viewMode has to fail exactly
    # like it does on the legacy path instead of being silently ignored.
    $null = Get-ViewMode $InputObject "control"
    $entry = $script:ElementRegistry[$ElementId]
    if ($null -eq $entry -or ([DateTimeOffset]::Now.ToUnixTimeMilliseconds() - [int64]$entry.ts) -gt 300000) {
      throw "Element '$ElementId' is stale or was not observed by this backend. Re-run snapshot/tree/find for fresh ids."
    }
    $owner = [uint32]0
    [void][WindowsComputerUseNative]::GetWindowThreadProcessId([IntPtr]([int64]$entry.hwnd), [ref]$owner)
    if (-not [WindowsComputerUseNative]::IsWindow([IntPtr]([int64]$entry.hwnd)) -or $owner -ne [uint32]$entry.processId) { throw 'Element owner changed; re-observe before acting.' }
    if (Has-WindowTarget $InputObject) {
      $target = Get-ObservationWindow $InputObject
      if ([int64]$target.nativeWindowHandle -ne [int64]$entry.hwnd) { throw 'Element belongs to a different target window; re-observe before acting.' }
    }
    $actualId = Invoke-Safe { @($entry.element.GetRuntimeId()) -join '-' } $null
    if ($actualId -ne $runtimeText) { throw 'Element no longer exists; re-observe before acting.' }
    return $entry.element
  }

  # Legacy form: uia:<active|root>.<index>.<index>... resolved by tree path.
  if ($ElementId -match '^uia:(active|root)(\.\d+)*$') {
    $path = $ElementId.Substring(4)
    $parts = $path.Split(".")
    $scopeName = $parts[0]
    $viewMode = Get-ViewMode $InputObject "control"
    $includeOffscreen = [bool](Get-Prop $InputObject "includeOffscreen" $false)
    $element = if ($scopeName -eq "root") {
      [System.Windows.Automation.AutomationElement]::RootElement
    } else {
      Get-ScopeRoot "active_window" $InputObject
    }
    for ($i = 1; $i -lt $parts.Length; $i++) {
      $index = [int]$parts[$i]
      $children = Get-Children -Element $element -ViewMode $viewMode -IncludeOffscreen $includeOffscreen -MaxChildren ($index + 1)
      if ($null -eq $children -or $index -lt 0 -or $index -ge $children.Count) {
        throw "Element path '$ElementId' is stale or out of range at segment $i."
      }
      $element = $children.Item($index)
    }
    return $element
  }

  throw "Unsupported element id '$ElementId'. Use an id from windows_computer_use_snapshot or windows_computer_use_accessibility_tree."
}

function Get-PointFromArgs {
  param([object]$InputObject)
  $elementId = Get-Prop $InputObject "elementId" $null
  if ($null -ne $elementId) {
    $el = Resolve-Element $elementId $InputObject
    $rect = Convert-Rect (Invoke-Safe { $el.Current.BoundingRectangle } $null)
    if ($null -eq $rect) { throw "Element '$elementId' has no clickable bounding box." }
    return [ordered]@{ x = $rect.centerX; y = $rect.centerY; element = $el; elementId = $elementId }
  }

  $x = Get-Prop $InputObject "x" $null
  $y = Get-Prop $InputObject "y" $null
  if ($null -eq $x -or $null -eq $y) {
    throw "Provide either elementId or x and y."
  }
  return [ordered]@{ x = [int]$x; y = [int]$y; element = $null; elementId = $null }
}

# ============================================================================
# Search
# ============================================================================

function Element-Matches {
  param([object]$Info, [string]$Query, [string]$ControlType)
  if (-not [string]::IsNullOrWhiteSpace($ControlType)) {
    if (($Info.controlType + "") -notlike "*$ControlType*") { return $false }
  }
  if ([string]::IsNullOrWhiteSpace($Query)) { return $true }
  $haystack = @(
    $Info.name,
    $Info.automationId,
    $Info.className,
    $Info.controlType,
    $Info.localizedControlType,
    $Info.value
  ) -join "`n"
  return $haystack.IndexOf($Query, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
}

function Search-Tree {
  param([object]$Node, [string]$Query, [string]$ControlType, [int]$MaxResults, [System.Collections.Generic.List[object]]$Results)
  if ($null -eq $Node -or $Results.Count -ge $MaxResults) { return }
  if (Element-Matches -Info $Node -Query $Query -ControlType $ControlType) {
    $copy = [ordered]@{}
    foreach ($prop in $Node.Keys) {
      if ($prop -ne "children") { $copy[$prop] = $Node[$prop] }
    }
    $Results.Add($copy)
  }
  foreach ($child in @($Node.children)) {
    if ($Results.Count -ge $MaxResults) { break }
    Search-Tree -Node $child -Query $Query -ControlType $ControlType -MaxResults $MaxResults -Results $Results
  }
}

# ============================================================================
# Input (modern SendInput path)
# ============================================================================

function Get-ButtonFlags {
  param([string]$Button)
  switch ($Button) {
      "right" { return @([uint32]0x0008, [uint32]0x0010) }
      "middle" { return @([uint32]0x0020, [uint32]0x0040) }
      default { return @([uint32]0x0002, [uint32]0x0004) }
  }
}

function Click-At {
  param([int]$X, [int]$Y, [string]$Button = "left", [int]$Count = 1)
  $flags = Get-ButtonFlags $Button
  Move-ToPoint -X $X -Y $Y -Humanize:$script:Humanize
  Start-Sleep -Milliseconds 40
  $injectBefore = [WindowsComputerUseNative]::LastInputTick()
  for ($i = 0; $i -lt $Count; $i++) {
    [void](Test-Failsafe)
    if ([WindowsComputerUseNative]::SendMouseEvent(0, 0, [uint32]$flags[0], 0) -ne 1) { throw 'COMPUTER_USE_INPUT_UNAVAILABLE: Windows rejected mouse input.' }
    try { Start-Sleep -Milliseconds 30 }
    finally {
      if ([WindowsComputerUseNative]::SendMouseEvent(0, 0, [uint32]$flags[1], 0) -ne 1) { throw 'COMPUTER_USE_INPUT_UNAVAILABLE: Windows rejected mouse release.' }
    }
    Start-Sleep -Milliseconds 60
  }
  Set-OwnInputMark -Before $injectBefore
}

function Initialize-Privilege {
  # 进程完整性级别（UIPI）探测只 Add-Type 一次：输入被拦的提示、截图元的「截不到也点不动」、
  # 启动时的「它比见行权限高」都用这一份。
  if (([System.Management.Automation.PSTypeName]'SeeActPrivilege').Type) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SeeActPrivilege {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr proc, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int len, out int needed);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [StructLayout(LayoutKind.Sequential)] struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
  static int HandleLevel(uint pid) {
    IntPtr p = OpenProcess(0x1000, false, pid);
    if (p == IntPtr.Zero) return -1;
    IntPtr tok;
    if (!OpenProcessToken(p, 0x0008, out tok)) { CloseHandle(p); return -1; }
    int needed;
    GetTokenInformation(tok, 25, IntPtr.Zero, 0, out needed);
    IntPtr buf = Marshal.AllocHGlobal(needed);
    int level = -1;
    if (GetTokenInformation(tok, 25, buf, needed, out needed)) {
      var sa = (SID_AND_ATTRIBUTES)Marshal.PtrToStructure(buf, typeof(SID_AND_ATTRIBUTES));
      byte[] sid = new byte[68];
      Marshal.Copy(sa.Sid, sid, 0, 68);
      int n = sid[1];
      level = (int)BitConverter.ToUInt32(sid, 8 + 4 * (n - 1));
    }
    Marshal.FreeHGlobal(buf); CloseHandle(tok); CloseHandle(p);
    return level;
  }
  public static int LevelOf(uint pid) { return HandleLevel(pid); }
  public static int SelfLevel() { return HandleLevel((uint)System.Diagnostics.Process.GetCurrentProcess().Id); }
  public static string Hint() {
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return "";
    uint fgPid; GetWindowThreadProcessId(fg, out fgPid);
    int fgLevel = HandleLevel(fgPid);
    int selfLevel = HandleLevel((uint)System.Diagnostics.Process.GetCurrentProcess().Id);
    if (fgLevel < 0 || selfLevel < 0) return "";
    if (fgLevel <= selfLevel) return "";
    string name = "pid " + fgPid;
    try { name = System.Diagnostics.Process.GetProcessById((int)fgPid).ProcessName + " (pid " + fgPid + ")"; } catch {}
    return " HINT: the foreground window belongs to a higher-integrity process " + name +
      " (integrity 0x" + fgLevel.ToString("X") + ", this process 0x" + selfLevel.ToString("X") +
      "). Windows UIPI blocks cursor and keyboard injection across integrity levels, and UI Automation" +
      " may answer Access denied. Stop and ask the user for administrator permission to restart SeeAct" +
      " (the whole DSH when it runs as a DSH plugin) as administrator. The restart goes through UAC;" +
      " after consent, restart and re-check both levels. If the user declines, stop. Do not retry," +
      " change coordinates, or switch channels. Do not run as administrator by default.";
  }
}
'@ | Out-Null
}

function Get-TargetPrivilegeInfo {
  # 目标进程是不是比见行权限高：金蝶桌面客户端从「以管理员身份运行」的快捷方式/壳子启动后是
  # 0x3000，见行 0x2000 —— UIPI 会拒掉见行发给它的鼠标/键盘，UIA 也读不到它的控件树。
  # 只读进程令牌（<1 ms），返回 $null = 同级或更低（和「探测不到」一样处理：不猜）。
  param([int]$ProcessId)
  try {
    if ($ProcessId -le 0) { return $null }
    Initialize-Privilege
    $self = [SeeActPrivilege]::SelfLevel()
    $level = [SeeActPrivilege]::LevelOf([uint32]$ProcessId)
    if ($self -lt 0 -or $level -le $self) { return $null }
    $name = ''
    try { $name = [System.Diagnostics.Process]::GetProcessById($ProcessId).ProcessName } catch { }
    return [ordered]@{
      elevated = $true
      pid = $ProcessId
      process = $name
      integrity = ('0x' + $level.ToString('X'))
      selfIntegrity = ('0x' + $self.ToString('X'))
    }
  } catch { return $null }
}

function Assert-TargetPrivilegeAllowed {
  # 2.26.x（未发版）：目标进程权限比见行高时，任何输入动作都**在发出去之前**整条停住。
  # $ProcessId<=0 或 Get-TargetPrivilegeInfo 返回 $null（同级 / 探测不到）一律放行：
  # 宁可少拦一次，也绝不误拦正常目标。
  param([int]$ProcessId, [string]$What = 'This input')
  if ($ProcessId -le 0) { return }
  $info = Get-TargetPrivilegeInfo -ProcessId $ProcessId
  if ($null -eq $info) { return }
  $who = if ($info.process) { "$($info.process) (pid $($info.pid))" } else { "pid $($info.pid)" }
  throw "ELEVATION_REQUIRED: $What targets a higher-integrity process $who (integrity $($info.integrity), this process $($info.selfIntegrity)). Windows UIPI blocks input across integrity levels, so nothing was clicked, no key was pressed, and no input was sent. 不要重试、不要换坐标或换通道。停下来向用户要管理员权限，问用户「我需要管理员权限，是否同意我将见行（DSH 插件里是整个 DSH）以管理员身份重启后继续？」重启会走 UAC，同意后重启并复核两端权限，拒绝就结束。不要默认以管理员身份运行。Web/API/MCP 只是确实无法提权时的备选，不是首选。"
}

function Assert-TargetHwndPrivilegeAllowed {
  param([long]$Hwnd, [string]$What = 'This input')
  if (-not $Hwnd -or $Hwnd -eq 0) { return }
  $procId = 0
  try { $procId = [int](Get-WindowProcessId $Hwnd) } catch { $procId = 0 }
  if ($procId -gt 0) { Assert-TargetPrivilegeAllowed -ProcessId $procId -What $What }
}

function Assert-ElementPrivilegeAllowed {
  param([object]$Element, [string]$What = 'This element action')
  if ($null -eq $Element) { return }
  $hwnd = 0
  try { $hwnd = [int64](Get-ElementWindow $Element) } catch { $hwnd = 0 }
  if (-not $hwnd -or $hwnd -eq 0) {
    try { $hwnd = [int64]$Element.Current.NativeWindowHandle } catch { $hwnd = 0 }
  }
  if ($hwnd -and $hwnd -ne 0) { Assert-TargetHwndPrivilegeAllowed -Hwnd $hwnd -What $What }
}

function Get-ForegroundPrivilegeHint {
  try {
    Initialize-Privilege
    return [SeeActPrivilege]::Hint()
  } catch { return "" }
}

function Move-ToPoint {
  param([int]$X, [int]$Y, [bool]$Humanize = $false)
  [void](Test-Failsafe)
  $injectBefore = [WindowsComputerUseNative]::LastInputTick()
  # 拟人轨迹（2026-12-07 · P2，默认关）：`humanize:true` 时从当前光标走一条二次贝塞尔过去 ——
  # 8–20 个中间点、每点 6–20ms（整段约 120–400ms），缓入缓出；落点仍精确到像素（最后再硬设一次）。
  # 只改「怎么过去」，不改「落到哪」：所以它不参与自证口径，也不改变 POINT_COVERED 的判据。
  # 只有 Click-At 会传 Humanize；drag 的路径点自己已采样，再插值会变成双重慢动作。
  if ($Humanize) {
    $cur = New-Object WindowsComputerUseNative+POINT
    if ([WindowsComputerUseNative]::GetCursorPos([ref]$cur)) {
      $dx = $X - $cur.x
      $dy = $Y - $cur.y
      $dist = [Math]::Sqrt(($dx * $dx) + ($dy * $dy))
      if ($dist -ge 4) {
        $steps = [int][Math]::Max(8, [Math]::Min(20, [Math]::Round($dist / 40)))
        # 控制点偏离连线 10%–18%，方向随机一次 —— 同一段路不会每次走同一条弧
        $offset = $dist * ((Get-Random -Minimum 100 -Maximum 180) / 1000.0)
        $sign = if ((Get-Random -Minimum 0 -Maximum 2) -eq 0) { -1 } else { 1 }
        $nx = -$dy / $dist
        $ny = $dx / $dist
        $cx = [double]($cur.x + ($dx / 2) + ($nx * $offset * $sign))
        $cy = [double]($cur.y + ($dy / 2) + ($ny * $offset * $sign))
        $perStep = [int][Math]::Max(6, [Math]::Min(20, [Math]::Round(260.0 / $steps)))
        for ($i = 1; $i -le $steps; $i++) {
          [void](Test-Failsafe)
          $t = $i / [double]$steps
          $e = if ($t -lt 0.5) { 2 * $t * $t } else { 1 - ([Math]::Pow((2 * $t) - 2, 2) / 2) }
          $px = [int][Math]::Round(([Math]::Pow(1 - $e, 2) * $cur.x) + (2 * (1 - $e) * $e * $cx) + ([Math]::Pow($e, 2) * $X))
          $py = [int][Math]::Round(([Math]::Pow(1 - $e, 2) * $cur.y) + (2 * (1 - $e) * $e * $cy) + ([Math]::Pow($e, 2) * $Y))
          [void][WindowsComputerUseNative]::SetCursorPos($px, $py)
          Start-Sleep -Milliseconds $perStep
        }
      }
    }
  }
  if (-not [WindowsComputerUseNative]::SetCursorPos($X, $Y)) { throw ('COMPUTER_USE_INPUT_UNAVAILABLE: Windows rejected cursor positioning. Restore the interactive desktop before retrying.' + (Get-ForegroundPrivilegeHint)) }
  Set-OwnInputMark -Before $injectBefore
}

function Type-Text {
  param([string]$Text, [bool]$RestoreClipboard = $true)
  # Check the input desktop without repositioning the shared pointer. The user
  # may have moved it since GetCursorPos returned; pasting needs no mouse move.
  $position = New-Object WindowsComputerUseNative+POINT
  if (-not [WindowsComputerUseNative]::GetCursorPos([ref]$position)) { throw 'COMPUTER_USE_INPUT_UNAVAILABLE: Windows input desktop is unavailable.' }
  $oldData = $null
  # Fail before replacing the clipboard if its contents cannot be preserved.
  if ($RestoreClipboard) { $rawData = [System.Windows.Forms.Clipboard]::GetDataObject()
    if ($null -ne $rawData) {
      $oldData = New-Object System.Windows.Forms.DataObject
      foreach ($format in $rawData.GetFormats($false)) {
        $oldData.SetData($format, $false, $rawData.GetData($format, $false))
      }
    } }
  try {
    # The pasted text stays out of the user's clipboard history (Win+V) and
    # cloud clipboard: Windows skips content carrying these formats.
    $data = New-Object System.Windows.Forms.DataObject
    $data.SetData('UnicodeText', $false, $Text)
    $data.SetData('ExcludeClipboardContentFromMonitorProcessing', $false, (New-Object System.IO.MemoryStream (,[byte[]](0, 0, 0, 0))))
    $data.SetData('CanIncludeInClipboardHistory', $false, (New-Object System.IO.MemoryStream (,[byte[]](0, 0, 0, 0))))
    $data.SetData('CanUploadToCloudClipboard', $false, (New-Object System.IO.MemoryStream (,[byte[]](0, 0, 0, 0))))
    [System.Windows.Forms.Clipboard]::SetDataObject($data, $true)
    Start-Sleep -Milliseconds 50
    [void](Test-Failsafe)
    $pasteBefore = [WindowsComputerUseNative]::LastInputTick()
    [System.Windows.Forms.SendKeys]::SendWait('^v')
    Set-OwnInputMark -Before $pasteBefore
    Start-Sleep -Milliseconds 80
  } finally {
    if ($RestoreClipboard) {
      if ($null -ne $oldData) { [System.Windows.Forms.Clipboard]::SetDataObject($oldData, $true) }
      else { [System.Windows.Forms.Clipboard]::Clear() }
    }
  }
}

function Convert-KeyChord {
  param([object[]]$Keys)
  # `ctrl+a`（一个元素里用 + 连起来的组合）先拆成 ctrl / a 两段再认。模型和 CLI 都很自然会这么写；
  # 不拆的话它会被当成一个**叫 CTRL+A 的键**，SendKeys 直接抛「关键字"CTRL+A"无效」（2026-12-01 实测，
  # 同一轮里 `["ctrl","a"]` 与 `--keys ctrl --keys a` 都正常，只有 `ctrl+a` 单串报错）。
  # 注意 shift 的正规写法是字面名 `shift`（下面是它的分支），`+` 只是 SendKeys 的前缀，别指望用户写 `+`。
  $flat = @()
  foreach ($keyRaw in $Keys) {
    foreach ($piece in (("" + $keyRaw).Trim() -split '\+')) {
      $p = $piece.Trim()
      if ($p) { $flat += $p }
    }
  }
  $mod = ""
  $main = $null
  foreach ($keyRaw in $flat) {
    $key = ("" + $keyRaw).Trim()
    switch -Regex ($key.ToLowerInvariant()) {
        "^(ctrl|control)$" { $mod += "^"; continue }
        "^(alt|option)$" { $mod += "%"; continue }
        "^shift$" { $mod += "+"; continue }
        "^(cmd|meta|win|windows)$" { throw "The Windows key is blocked by design (it would open system dialogs such as Win+R / Win+L). Use a different key combination." }
        default { $main = $key }
    }
  }
  if ([string]::IsNullOrWhiteSpace($main)) { throw "A non-modifier key is required." }
  $special = @{
    "enter" = "{ENTER}"; "return" = "{ENTER}"; "tab" = "{TAB}"; "esc" = "{ESC}"; "escape" = "{ESC}"
    "backspace" = "{BACKSPACE}"; "delete" = "{DELETE}"; "del" = "{DELETE}"; "home" = "{HOME}"
    "end" = "{END}"; "pageup" = "{PGUP}"; "pagedown" = "{PGDN}"; "up" = "{UP}"; "down" = "{DOWN}"
    "left" = "{LEFT}"; "right" = "{RIGHT}"; "space" = " "; "insert" = "{INSERT}"
    "f1" = "{F1}"; "f2" = "{F2}"; "f3" = "{F3}"; "f4" = "{F4}"; "f5" = "{F5}"; "f6" = "{F6}"
    "f7" = "{F7}"; "f8" = "{F8}"; "f9" = "{F9}"; "f10" = "{F10}"; "f11" = "{F11}"; "f12" = "{F12}"
  }
  $lower = $main.ToLowerInvariant()
  $encoded = if ($special.ContainsKey($lower)) {
    $special[$lower]
  } elseif ($main.Length -eq 1) {
    if ($main -match '^[+^%~(){}\[\]]$') { '{' + $main + '}' } else { $main.ToLowerInvariant() }
  } else {
    "{" + $main.ToUpperInvariant() + "}"
  }
  return $mod + $encoded
}

function Invoke-ElementPattern {
  param([object]$Element)
  Assert-ElementPrivilegeAllowed -Element $Element -What 'This element invocation'
  $script:BackgroundReport = $null
  $native = Invoke-NativeButton $Element
  if ($null -ne $native) { return $native }
  return (Invoke-Guarded { Invoke-UiaPattern $Element } $Element)
}

function Invoke-UiaPattern {
  param([object]$Element)
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern) } $false) {
    [void](Test-Failsafe)
    $pattern.Invoke()
    return "Invoke"
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern) } $false) {
    [void](Test-Failsafe)
    $pattern.Toggle()
    return "Toggle"
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern) } $false) {
    [void](Test-Failsafe)
    $pattern.Select()
    return "SelectionItem"
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern) } $false) {
    $state = Invoke-Safe { $pattern.Current.ExpandCollapseState } $null
    [void](Test-Failsafe)
    if ($state -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) {
      $pattern.Expand()
    } else {
      $pattern.Collapse()
    }
    return "ExpandCollapse"
  }
  return $null
}

function Set-ElementValue {
  param([System.Windows.Automation.AutomationElement]$Element, [string]$Value)
  Assert-ElementPrivilegeAllowed -Element $Element -What 'This value write'
  $script:BackgroundReport = $null
  $native = Set-NativeEditText $Element $Value
  if ($null -ne $native) { return $native }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) } $false) {
    [void](Test-Failsafe)
    return (Invoke-Guarded { $pattern.SetValue($Value); 'ValuePattern' } $Element)
  }
  return $null
}

# invoke action:'expand' | 'collapse' | 'scroll_into_view': the element's own
# ExpandCollapse or ScrollItem pattern, under the UIA guard. An element already
# in the requested state is left as it is.
function Invoke-ElementAction {
  param([object]$Element, [string]$Kind)
  Assert-ElementPrivilegeAllowed -Element $Element -What "This element action ($Kind)"
  $script:BackgroundReport = $null
  $type = if ($Kind -eq 'scroll_into_view') { [System.Windows.Automation.ScrollItemPattern]::Pattern } else { [System.Windows.Automation.ExpandCollapsePattern]::Pattern }
  $pattern = $null
  if (-not (Invoke-Safe { $Element.TryGetCurrentPattern($type, [ref]$pattern) } $false)) {
    throw "ELEMENT_ACTION_UNSUPPORTED: this element has no $(if ($Kind -eq 'scroll_into_view') { 'ScrollItemPattern' } else { 'ExpandCollapsePattern' }), so it cannot $($Kind -replace '_', ' '). Use the default invoke, click it, or scroll its container."
  }
  if ($Kind -ne 'scroll_into_view') {
    $state = Invoke-Safe { $pattern.Current.ExpandCollapseState } $null
    if (($Kind -eq 'expand' -and $state -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) -or ($Kind -eq 'collapse' -and $state -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed)) {
      return $(if ($Kind -eq 'expand') { 'ExpandCollapse (already expanded)' } else { 'ExpandCollapse (already collapsed)' })
    }
    if ($state -eq [System.Windows.Automation.ExpandCollapseState]::LeafNode) { throw "ELEMENT_ACTION_UNSUPPORTED: this element is a leaf; it has nothing to $Kind." }
  }
  [void](Test-Failsafe)
  return (Invoke-Guarded {
    switch ($Kind) {
      'expand' { $pattern.Expand(); 'ExpandCollapse.Expand' }
      'collapse' { $pattern.Collapse(); 'ExpandCollapse.Collapse' }
      default { $pattern.ScrollIntoView(); 'ScrollItem.ScrollIntoView' }
    }
  } $Element 220)
}

# Read-only pattern states of an element (check box on/off, node expanded or
# not, row selected, field read-only, current value). A pattern the element
# does not carry simply leaves its key out — nothing is invoked here.
function Get-ElementPatternState {
  param([object]$Element)
  $out = [ordered]@{}
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern) } $false) {
    $out['toggleState'] = [string](Invoke-Safe { $pattern.Current.ToggleState } '')
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern) } $false) {
    $out['expandCollapseState'] = [string](Invoke-Safe { $pattern.Current.ExpandCollapseState } '')
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern) } $false) {
    $out['isSelected'] = [bool](Invoke-Safe { $pattern.Current.IsSelected } $false)
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) } $false) {
    $out['isReadOnly'] = [bool](Invoke-Safe { $pattern.Current.IsReadOnly } $false)
    $out['value'] = Invoke-Safe { $pattern.Current.Value } $null
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern) } $false) {
    # 选区本身：给 selectText 的 before/after 与「真的选中了吗」当判据。
    # GetText(-1) 由 UIA 自己截到 8000 字符，这里只报长度与开头一段。
    $out['hasTextSelection'] = $true
    $out['selection'] = ''
    $out['selectionLength'] = 0
    $ranges = Invoke-Safe { $pattern.GetSelection() } $null
    if ($null -ne $ranges -and $ranges.Length -gt 0) {
      $out['selection'] = [string](Invoke-Safe { $ranges[0].GetText(120) } '')
      $out['selectionLength'] = [int](Invoke-Safe { $ranges[0].GetText(-1).Length } 0)
    }
  }
  return $out
}

# What this element can actually do right now (2026-12-14).
#
# Why it exists: clicking an element runs a fixed chain (Invoke -> Toggle ->
# SelectionItem -> ExpandCollapse) and the caller only learns afterwards which
# one fired, so a check box or a tree node was clicked blind and the model went
# back to guessing coordinates. Reading the supported patterns first turns
# "click it and see" into "this one toggles, it is off, toggle it".
#
# Read-only: nothing is invoked, no pointer, focus or foreground is touched.
function Get-ElementActionReport {
  param([object]$Element, [string]$ElementId)
  $info = Convert-ElementInfo -Element $Element -Id $ElementId -Depth 0 -DetailLevel "compact"
  $state = Get-ElementPatternState $Element
  $actions = New-Object System.Collections.Generic.List[object]
  $has = @{}
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern) } $false) {
    $actions.Add([ordered]@{ name = 'invoke'; pattern = 'InvokePattern' }); $has['invoke'] = $true
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern) } $false) {
    $actions.Add([ordered]@{ name = 'toggle'; pattern = 'TogglePattern'; state = $state['toggleState'] }); $has['toggle'] = $true
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern) } $false) {
    $actions.Add([ordered]@{ name = 'select'; pattern = 'SelectionItemPattern'; state = $state['isSelected'] }); $has['select'] = $true
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern) } $false) {
    $expandState = [string]$state['expandCollapseState']
    # A leaf has nothing to expand: offering both actions would be a lie the
    # caller only discovers by failing.
    if ($expandState -ne 'LeafNode') {
      $actions.Add([ordered]@{ name = 'expand'; pattern = 'ExpandCollapsePattern'; state = $expandState }); $has['expand'] = $true
      $actions.Add([ordered]@{ name = 'collapse'; pattern = 'ExpandCollapsePattern'; state = $expandState }); $has['collapse'] = $true
    }
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$pattern) } $false) {
    $actions.Add([ordered]@{ name = 'scrollIntoView'; pattern = 'ScrollItemPattern' }); $has['scrollIntoView'] = $true
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) } $false) {
    $stateText = if ($state['isReadOnly'] -eq $true) { 'read-only' } else { 'writable' }
    $actions.Add([ordered]@{ name = 'setValue'; pattern = 'ValuePattern'; state = $stateText }); $has['setValue'] = $true
  }
  $pattern = $null
  if (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern) } $false) {
    # 文本可寻址：能按字面内容选区（不改内容）。有没有现成选区写在 state 里。
    $selState = if ([string]$state['selection']) { "selected: $([string]$state['selection'])" } else { 'no-selection' }
    $actions.Add([ordered]@{ name = 'selectText'; pattern = 'TextPattern'; state = $selState }); $has['selectText'] = $true
  }
  # What a plain click would pick, in the same order Invoke-UiaPattern runs.
  $recommended = $null
  if ($has['invoke']) { $recommended = 'invoke' }
  elseif ($has['toggle']) { $recommended = 'toggle' }
  elseif ($has['select']) { $recommended = 'select' }
  elseif ($has['expand']) { if ([string]$state['expandCollapseState'] -eq 'Collapsed') { $recommended = 'expand' } else { $recommended = 'collapse' } }
  return [ordered]@{
    ok = $true
    action = 'element_actions'
    elementId = [string]$info.id
    name = [string]$info.name
    automationId = [string]$info.automationId
    controlType = [string]$info.controlType
    className = [string]$info.className
    isEnabled = $info.isEnabled
    isOffscreen = $info.isOffscreen
    hasKeyboardFocus = $info.hasKeyboardFocus
    actions = @($actions.ToArray())
    states = $state
    recommended = $recommended
  }
}

# The live pattern object behind a named action, or $null when the element does
# not carry it. Named actions only: no falling back to another pattern and no
# falling back to a click — that is what performAction promises.
function Get-LivePattern {
  param([object]$Element, [string]$PatternName)
  $type = "System.Windows.Automation.${PatternName}Pattern" -as [type]
  if ($null -eq $type) { return $null }
  $pattern = $null
  if (-not (Invoke-Safe { $Element.TryGetCurrentPattern($type::Pattern, [ref]$pattern) } $false)) { return $null }
  return $pattern
}

# Run ONE named pattern action on an element, in the background (2026-12-14).
#
# Unlike click, nothing is guessed: only the named pattern is tried, there is no
# click fallback, and the pointer, focus and foreground are left alone
# (Invoke-Guarded gives back whatever the app takes). The state the action
# moves is read again afterwards, so "it was sent" is never reported as "it
# worked": changed says whether the check box, selection, node or value moved.
function Invoke-ElementNamedAction {
  param([object]$Element, [string]$Kind, [string]$Value = '', [bool]$Force = $false, [string]$Prefix = '', [string]$Suffix = '')
  Assert-ElementPrivilegeAllowed -Element $Element -What "This element action ($Kind)"
  $names = @{
    invoke = 'Invoke'; toggle = 'Toggle'; select = 'SelectionItem'; expand = 'ExpandCollapse'
    collapse = 'ExpandCollapse'; scrollIntoView = 'ScrollItem'; setValue = 'Value'
    selectText = 'Text'
  }
  if (-not $names.ContainsKey($Kind)) {
    throw "BAD_ARGS: unknown action '$Kind'. Use invoke / toggle / select / expand / collapse / scrollIntoView / setValue / selectText."
  }
  $enabled = Invoke-Safe { $Element.Current.IsEnabled } $true
  if ($enabled -eq $false -and -not $Force) {
    throw "TARGET_DISABLED: the element is disabled, so '$Kind' would do nothing. Enable it first, or pass force:true to try anyway."
  }
  $before = Get-ElementPatternState $Element
  $method = $null
  [void](Test-Failsafe)
  switch ($Kind) {
    'setValue' {
      $method = Set-ElementValue $Element -Value $Value
      if ($null -eq $method) {
        throw "ELEMENT_ACTION_UNSUPPORTED: this element has no ValuePattern, so it takes no value. It was not typed into — performAction never falls back to the keyboard."
      }
    }
    'selectText' { $method = Invoke-ElementTextSelection -Element $Element -Text $Value -Prefix $Prefix -Suffix $Suffix }
    'scrollIntoView' { $method = Invoke-ElementAction $Element 'scroll_into_view' }
    'expand' { $method = Invoke-ElementAction $Element 'expand' }
    'collapse' { $method = Invoke-ElementAction $Element 'collapse' }
    default {
      $pattern = Get-LivePattern $Element $names[$Kind]
      if ($null -eq $pattern) {
        $report = Get-ElementActionReport $Element $null
        $supported = @($report.actions | ForEach-Object { $_.name })
        $list = if ($supported.Count) { $supported -join ', ' } else { 'none' }
        throw "ELEMENT_ACTION_UNSUPPORTED: this element has no $($names[$Kind])Pattern, so it cannot '$Kind'. It supports: $list. Use one of those, or click it / its container — a pattern is never guessed."
      }
      $settle = 220
      $method = Invoke-Guarded {
        switch ($Kind) {
          'invoke' { $pattern.Invoke(); 'InvokePattern.Invoke' }
          'toggle' { $pattern.Toggle(); 'TogglePattern.Toggle' }
          default { $pattern.Select(); 'SelectionItemPattern.Select' }
        }
      } $Element $settle
    }
  }
  $after = Get-ElementPatternState $Element
  $key = switch ($Kind) {
    'toggle' { 'toggleState' }
    'select' { 'isSelected' }
    'expand' { 'expandCollapseState' }
    'collapse' { 'expandCollapseState' }
    'setValue' { 'value' }
    'selectText' { 'selection' }
    default { $null }
  }
  $changed = $null
  if ($null -ne $key) {
    if ($before.Contains($key) -and $after.Contains($key)) { $changed = ("$($before[$key])" -ne "$($after[$key])") }
    else { $changed = $false }
  }
  # selectText 另判「选中的就是要求的那段」：changed 只说动没动，选中同一段第二次
  # 也还是选中了（changed=false），所以这两件事分开报。
  $selected = $null
  $requested = $null
  if ($Kind -eq 'selectText') {
    $requested = $Value
    $flatten = { param($text) ([string]$text) -replace "`r`n", "`n" }
    $selected = if ($after.Contains('selection')) { ((& $flatten $after['selection']) -eq (& $flatten $Value)) } else { $false }
  }
  return [ordered]@{
    ok = $true
    action = 'element_action'
    pattern = $Kind
    elementName = [string](Invoke-Safe { $Element.Current.Name } '')
    controlType = Get-ControlTypeName (Invoke-Safe { $Element.Current.ControlType } $null)
    method = $method
    before = $before
    after = $after
    changed = $changed
    stateKey = $key
    requestedText = $requested
    selected = $selected
  }
}

# Select one literal run of text inside an element's TextPattern (2026-12-14).
#
# Why: rewriting one sentence in a long body used to mean select-all and retype
# the whole thing. FindText is a literal (not regex) search; Prefix / Suffix are
# the characters expected right before / after the hit, which is what tells two
# copies of the same word apart. Only the text range moves: no keyboard, pointer
# or foreground is touched, and the selection is read back by the caller.
function Invoke-ElementTextSelection {
  param([object]$Element, [string]$Text, [string]$Prefix = '', [string]$Suffix = '')
  $script:BackgroundReport = $null
  if (-not $Text -or -not $Text.Trim()) {
    throw 'BAD_ARGS: selectText needs text — the literal run to select. It is matched literally (not a regular expression), and case-sensitively.'
  }
  $pattern = $null
  if (-not (Invoke-Safe { $Element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern) } $false)) {
    throw "ELEMENT_ACTION_UNSUPPORTED: this element has no TextPattern, so its text cannot be addressed by content. Click into it and use the keyboard — performAction never falls back to that."
  }
  $document = Invoke-Safe { $pattern.DocumentRange } $null
  if ($null -eq $document) {
    throw 'ELEMENT_ACTION_UNSUPPORTED: this element reports a TextPattern but no document range, so there is nothing to search.'
  }
  # 这两个枚举的真实命名空间是 System.Windows.Automation.Text（不是 System.Windows.Automation），
  # 名字写错时 Invoke-Safe 会把 "Unable to find type" 吞掉，动作就变成静默失败或「参数类型不匹配」。
  # 所以直接从运行期对象的方法签名取类型，不写死类型名。
  $rangeMethods = Invoke-Safe { @($document.GetType().GetMethods()) } @()
  $endpointType = Invoke-Safe { ($rangeMethods | Where-Object { $_.Name -eq 'MoveEndpointByRange' } | Select-Object -First 1).GetParameters()[0].ParameterType } $null
  $unitType = Invoke-Safe { ($rangeMethods | Where-Object { $_.Name -eq 'MoveEndpointByUnit' } | Select-Object -First 1).GetParameters()[1].ParameterType } $null
  if ($null -eq $endpointType -or $null -eq $unitType) {
    throw 'ELEMENT_ACTION_FAILED: this UIA client cannot resolve the TextPatternRange endpoints, so text cannot be addressed by content here. Click into the text and use the keyboard.'
  }
  $start = [Enum]::Parse($endpointType, 'Start')
  $end = [Enum]::Parse($endpointType, 'End')
  $character = [Enum]::Parse($unitType, 'Character')
  # 撑开 / 塌缩都要走一次真实调用：失败就如实报，别拿「看起来没问题」的区间去 Select。
  $extendEnd = { param($range, [int]$count) $range.MoveEndpointByUnit($end, $character, $count) }
  # 前文探针要把 Start 往**前**挪：区间已经塌成零宽（Start = End = 命中起点）时，
  # 再让 End 往回走会撞上 Start、被 provider 判成「没动」，取回来就是空串。
  $extendStart = { param($range, [int]$count) $range.MoveEndpointByUnit($start, $character, $count) }
  $collapseToStart = { param($range, $anchor) $range.MoveEndpointByRange($end, $anchor, $start) }
  $collapseToEnd = { param($range, $anchor) $range.MoveEndpointByRange($start, $anchor, $end) }
  $hits = New-Object System.Collections.Generic.List[object]
  $cursor = $document
  for ($i = 0; $i -lt 400; $i++) {
    $found = Invoke-Safe { $cursor.FindText($Text, $false, $false) } $null
    if ($null -eq $found) { break }
    # 有的 provider 回报零宽区间（这里的 .NET 8 WinForms 回报的是真长度），先按字面长度撑开。
    $hit = $found.Clone()
    $hitLength = [string](Invoke-Safe { $hit.GetText(-1) } '').Length
    if ($hitLength -lt $Text.Length) {
      & $extendEnd $hit ($Text.Length - $hitLength)
    }
    $hits.Add($hit)
    # 下一轮从这一处的尾巴往后找：把「文档末尾」那份区间的 Start 挪到命中区间的 End。
    # （FindText 是在**给定区间内**找的，游标不往后收同一处会被数到 400 次。）
    $next = $document.Clone()
    & $collapseToEnd $next $hit
    $remaining = [string](Invoke-Safe { $next.GetText(-1) } '').Length
    $before = [string](Invoke-Safe { $cursor.GetText(-1) } '').Length
    if ($remaining -ge $before) { break }  # 没有前进就别再转
    $cursor = $next
  }
  if ($hits.Count -eq 0) {
    throw "TEXT_NOT_FOUND: '$Text' does not appear in this element (matched literally, case-sensitively). Read the element's text first (its exact characters), or click into it and use the keyboard."
  }
  # 有前后文就逐处比对：把锚点区间塌到命中点的两侧再取字，正好等于锚点才留。
  $chosen = New-Object System.Collections.Generic.List[object]
  if ($Prefix -or $Suffix) {
    # 一处都没对上时，把每处**实际**看到的前后文带回去（调用方不必猜是自己打错了还是换行不同）。
    $seen = New-Object System.Collections.Generic.List[string]
    foreach ($hit in $hits) {
      $keep = $true
      $seenPrefix = ''
      $seenSuffix = ''
      if ($Prefix) {
        $probe = Invoke-Safe { $hit.Clone() } $null
        & $collapseToStart $probe $hit
        & $extendStart $probe (-($Prefix.Length))
        $seenPrefix = [string](Invoke-Safe { $probe.GetText(-1) } '')
        if ($seenPrefix -ne $Prefix) { $keep = $false }
      }
      if ($keep -and $Suffix) {
        $probe = Invoke-Safe { $hit.Clone() } $null
        & $collapseToEnd $probe $hit
        & $extendEnd $probe $Suffix.Length
        $seenSuffix = [string](Invoke-Safe { $probe.GetText(-1) } '')
        if ($seenSuffix -ne $Suffix) { $keep = $false }
      }
      if ($keep) { $chosen.Add($hit) }
      elseif ($seen.Count -lt 3) { $seen.Add("'$seenPrefix' … '$seenSuffix'") }
    }
    if ($chosen.Count -eq 0) {
      $hint = @()
      if ($Prefix) { $hint += "preceded by '$Prefix'" }
      if ($Suffix) { $hint += "followed by '$Suffix'" }
      $saw = if ($seen.Count) { " What each hit actually shows (before … after): $($seen -join ' | ')." } else { '' }
      throw "TEXT_NOT_FOUND: '$Text' appears $($hits.Count) time(s) here, but none is $(($hint -join ' and ')). The anchors are compared character for character — watch spaces and line breaks.$saw"
    }
  } else {
    foreach ($hit in $hits) { $chosen.Add($hit) }
    if ($chosen.Count -gt 1) {
      throw "TEXT_NOT_UNIQUE: '$Text' appears $($chosen.Count) times here. Add prefix and/or suffix (the text right before / after the one you mean), or pass a longer text. Nothing was selected."
    }
  }
  $target = $chosen[0]
  [void](Test-Failsafe)
  # Select() 走的是 provider 自己的实现：失败时把它原话带回去（哪一型、什么话），
  # 别让调用方只看到 ACTION_FAILED 又去猜坐标。
  return (Invoke-Guarded {
      try {
        $target.Select()
      } catch {
        throw ("ELEMENT_ACTION_FAILED: TextPatternRange.Select failed: " + $_.Exception.GetType().Name + ': ' + $_.Exception.Message)
      }
      'TextPatternRange.Select'
    } $Element)
}

# Scrolling an element without the pointer. The element, or its nearest
# ancestor that scrolls in that direction (ScrollPattern), scrolls by window
# messages when it is a Win32 control with its own scroll bar (WM_VSCROLL /
# WM_HSCROLL: no foreground), else through its ScrollPattern under the UIA
# guard. One wheel notch (120) scrolls the lines set for the wheel in Windows,
# or a page when the wheel is set to a screen at a time. $null when nothing
# scrolls; else the method and the scroll positions before and after.
function Invoke-ElementScroll {
  param([object]$Element, [int]$DeltaX, [int]$DeltaY)
  Assert-ElementPrivilegeAllowed -Element $Element -What 'This element scroll'
  $script:BackgroundReport = $null
  $lines = [System.Windows.Forms.SystemInformation]::MouseWheelScrollLines
  $byPage = $lines -lt 0
  $steps = { param([int]$Delta) if ($Delta -eq 0) { 0 } elseif ($byPage) { [int][math]::Max(1, [math]::Round([math]::Abs($Delta) / 120)) } else { [int][math]::Min(100, [math]::Max(1, [math]::Round([math]::Abs($Delta) * $lines / 120))) } }
  $countY = & $steps $DeltaY
  $countX = & $steps $DeltaX
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  $node = $Element; $scroller = $null; $pattern = $null
  for ($depth = 0; $null -ne $node -and $depth -lt 12; $depth++) {
    $candidate = $null
    if (Invoke-Safe { $node.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$candidate) } $false) {
      $vertical = [bool](Invoke-Safe { $candidate.Current.VerticallyScrollable } $false)
      $horizontal = [bool](Invoke-Safe { $candidate.Current.HorizontallyScrollable } $false)
      if (($countY -eq 0 -or $vertical) -and ($countX -eq 0 -or $horizontal)) { $scroller = $node; $pattern = $candidate; break }
    }
    $node = Invoke-Safe { $walker.GetParent($node) } $null
  }
  $hwnd = if ($null -ne $scroller) { Invoke-Safe { [int64]$scroller.Current.NativeWindowHandle } 0 } else { Invoke-Safe { [int64]$Element.Current.NativeWindowHandle } 0 }
  $style = if ($hwnd) { [WindowsComputerUseNative]::GetWindowLong([IntPtr]$hwnd, -16) } else { 0 }
  # WS_VSCROLL (0x00200000), WS_HSCROLL (0x00100000)
  $native = $hwnd -and ($countY -eq 0 -or ($style -band 0x00200000) -ne 0) -and ($countX -eq 0 -or ($style -band 0x00100000) -ne 0)
  if (-not $native -and $null -eq $pattern) { return $null }
  $position = { if ($null -ne $pattern) { @([math]::Round([double](Invoke-Safe { $pattern.Current.HorizontalScrollPercent } -1), 1), [math]::Round([double](Invoke-Safe { $pattern.Current.VerticalScrollPercent } -1), 1)) } else { $null } }
  $before = & $position
  [void](Test-Failsafe)
  if ($native) {
    # SB_LINEUP 0 / SB_LINEDOWN 1 / SB_PAGEUP 2 / SB_PAGEDOWN 3, then SB_ENDSCROLL 8.
    $reply = [UIntPtr]::Zero
    foreach ($axis in @(@{ count = $countY; delta = $DeltaY; msg = [WindowsComputerUseNative]::WM_VSCROLL }, @{ count = $countX; delta = $DeltaX; msg = [WindowsComputerUseNative]::WM_HSCROLL })) {
      if ($axis.count -eq 0) { continue }
      $code = if ($axis.delta -gt 0) { 1 } else { 0 }
      if ($byPage) { $code += 2 }
      for ($i = 0; $i -lt $axis.count; $i++) {
        if ([WindowsComputerUseNative]::SendMessageTimeout([IntPtr]$hwnd, $axis.msg, [UIntPtr][uint32]$code, [IntPtr]::Zero, 2, 1000, [ref]$reply) -eq [IntPtr]::Zero) { return $null }
      }
      [void][WindowsComputerUseNative]::SendMessageTimeout([IntPtr]$hwnd, $axis.msg, [UIntPtr][uint32]8, [IntPtr]::Zero, 2, 1000, [ref]$reply)
    }
    $method = if ($countY) { 'WM_VSCROLL' } else { 'WM_HSCROLL' }
  } else {
    $method = Invoke-Guarded {
      $amount = [System.Windows.Automation.ScrollAmount]
      $none = $amount::NoAmount
      $amountY = if ($DeltaY -gt 0) { if ($byPage) { $amount::LargeIncrement } else { $amount::SmallIncrement } } else { if ($byPage) { $amount::LargeDecrement } else { $amount::SmallDecrement } }
      $amountX = if ($DeltaX -gt 0) { if ($byPage) { $amount::LargeIncrement } else { $amount::SmallIncrement } } else { if ($byPage) { $amount::LargeDecrement } else { $amount::SmallDecrement } }
      for ($i = 0; $i -lt $countY; $i++) { $pattern.Scroll($none, $amountY) }
      for ($i = 0; $i -lt $countX; $i++) { $pattern.Scroll($amountX, $none) }
      'ScrollPattern'
    } $Element
  }
  $result = [ordered]@{ method = "background:$method" }
  if ($null -ne $before) {
    $after = & $position
    $result['scrollPercent'] = [ordered]@{ before = $before; after = $after }
    if ($before[0] -eq $after[0] -and $before[1] -eq $after[1]) { $result['note'] = 'The scroll position did not change: the content may already be at its end in that direction.' }
  }
  return $result
}

# Real input is the last resort: a call that would need it while it runs in the
# background (no indicator, no Esc stop) asks the server to run it again with
# both, before anything is sent.
function Assert-InputAllowed {
  param([string]$What)
  if ($script:WcuQuiet) { throw "WCU_NEEDS_INPUT: $What needs the real pointer or keyboard." }
}

# Adds what a background element action gave back to the result.
function Add-BackgroundReport {
  param([System.Collections.IDictionary]$Result)
  if ($null -eq $script:BackgroundReport) { return }
  foreach ($key in $script:BackgroundReport.Keys) { $Result[$key] = $script:BackgroundReport[$key] }
}

# ============================================================================
# Screenshot: unobstructed foreground screen crop, otherwise window capture.
# ============================================================================

function Get-ExtendedFrameBounds {
  param([long]$Hwnd)
  if (-not ($Hwnd -and $Hwnd -ne 0)) { return $null }
  $r = New-Object WindowsComputerUseNative+RECT
  $hr = Invoke-Safe { [WindowsComputerUseNative]::DwmGetWindowAttribute([IntPtr]$Hwnd, 9, [ref]$r, 16) } 0
  if ($hr -ne 0) { return $null }
  $w = $r.right - $r.left
  $h = $r.bottom - $r.top
  if ($w -le 0 -or $h -le 0) { return $null }
  return [ordered]@{ x = $r.left; y = $r.top; width = $w; height = $h }
}

function Test-WindowScreenCapture {
  param([long]$Hwnd, [object]$Bounds, [object]$VirtualScreen)
  # EnumWindows is in Z order. Be conservative about overlays, including
  # same-process popups: a screen crop is usable only with no overlap above it.
  if ($null -eq $Bounds -or $Bounds.width -le 0 -or $Bounds.height -le 0) { return $false }
  if ([WindowsComputerUseNative]::GetForegroundWindow().ToInt64() -ne $Hwnd) { return $false }
  if ($Bounds.x -lt $VirtualScreen.Left -or $Bounds.y -lt $VirtualScreen.Top -or
      $Bounds.x + $Bounds.width -gt $VirtualScreen.Right -or
      $Bounds.y + $Bounds.height -gt $VirtualScreen.Bottom) { return $false }
  foreach ($handle in [WindowsComputerUseNative]::TopLevelWindows()) {
    if ($handle.ToInt64() -eq $Hwnd) {
      return ([WindowsComputerUseNative]::IsWindowVisible($handle) -and -not [WindowsComputerUseNative]::IsIconic($handle))
    }
    if (-not [WindowsComputerUseNative]::IsWindowVisible($handle) -or [WindowsComputerUseNative]::IsIconic($handle)) { continue }
    $other = New-Object WindowsComputerUseNative+RECT
    # Unknown geometry must not be treated as proof that the crop is clear.
    if (-not [WindowsComputerUseNative]::GetWindowRect($handle, [ref]$other)) { return $false }
    if ($other.right -gt $Bounds.x -and $other.left -lt $Bounds.x + $Bounds.width -and
        $other.bottom -gt $Bounds.y -and $other.top -lt $Bounds.y + $Bounds.height) { return $false }
  }
  return $false
}

function Try-PrintWindowCapture {
  # PrintWindow renders the window's own surface even when it is not the
  # foreground window. DirectComposition-backed surfaces (UWP/WinUI) can come
  # back pitch black — detect that and report failure so the caller falls
  # back to a screen-region capture.
  #
  # 2026-12-07：还要判「半成品」。Chromium/CEF 合成窗口会 PrintWindow 返回成功、
  # 但只画了一部分（其余像素保持新建位图的全 0），而窗口被遮挡时调用方正好走这条路。
  # 判据 = 采样点里「被画出来」的占比：低于 15% 当不可用，返回 $null 让调用方走
  # WGC（DWM 合成帧，遮挡也能拍全）。深色主题窗口可能被误判，代价只是多跑一次
  # WGC（0.3–1 s）；反过来把半张图交给模型是「看错界面」，代价大得多。
  param([long]$Hwnd, [int]$Width, [int]$Height)
  if ($Width -le 0 -or $Height -le 0) { return $null }
  $bmp = New-Object System.Drawing.Bitmap $Width, $Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $accepted = $false
  try {
    $hdc = $g.GetHdc()
    try {
      $ok = [WindowsComputerUseNative]::PrintWindow([IntPtr]$Hwnd, $hdc, 2)
    } finally {
      $g.ReleaseHdc($hdc)
    }
    if (-not $ok) { return $null }
    # 采样走 LockBits 一次拷出来再按索引判，别用 GetPixel：PS 5.1 里逐点 GetPixel
    # 一万次要按秒算，会把这个判断变成截图的主成本。
    $rect = New-Object System.Drawing.Rectangle 0, 0, $Width, $Height
    $locked = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $total = 0
    $drawn = 0
    try {
      $stride = $locked.Stride
      $bytes = New-Object byte[] ($stride * $Height)
      [System.Runtime.InteropServices.Marshal]::Copy($locked.Scan0, $bytes, 0, $bytes.Length)
      $step = 8
      for ($j = 0; $j -lt $Height; $j += $step) {
        $row = $j * $stride
        for ($i = 0; $i -lt $Width; $i += $step) {
          $o = $row + ($i * 4)
          $total += 1
          # BGRA：PrintWindow 画过的像素三通道至少有一个不接近 0
          if ($bytes[$o] -gt 10 -or $bytes[$o + 1] -gt 10 -or $bytes[$o + 2] -gt 10) { $drawn += 1 }
        }
      }
    } finally {
      $bmp.UnlockBits($locked)
    }
    if ($total -le 0 -or (($drawn * 100) / $total) -lt 15) { return $null }
    $accepted = $true
    return $bmp
  } finally {
    $g.Dispose()
    if (-not $accepted) { $bmp.Dispose() }
  }
}

function Get-WindowDpiRatio {
  # 「这个窗口的内容被系统按多大倍数放大显示」—— 不看这台机器是不是 150%，每次现算。
  #
  # 一个 **DPI-unaware** 的进程（金蝶 XPF 就是：GetDpiForWindow=96，而系统 144）按 96dpi
  # 画自己的窗口，DWM 再把那块表面按 系统DPI/窗口DPI 放大贴到屏幕上。于是：
  #   · 屏幕上的物理窗口矩形 = 逻辑尺寸 × ratio（GetWindowRect 给的就是物理值）
  #   · PrintWindow 渲染出来的位图仍是**逻辑尺寸**（比物理窗口小 ratio 倍）
  # 100% / 125% / 175% / 200% / 双屏各算各的，`GetDpiForWindow` 天然按窗口所在显示器给值，
  # 所以这里没有任何魔数，也不许加「如果是 2160×1440 就 …」这种分支。
  param([long]$Hwnd)
  $winDpi = 0; $sysDpi = 0
  try { $winDpi = [int][WindowsComputerUseNative]::GetDpiForWindow([IntPtr]$Hwnd) } catch { $winDpi = 0 }
  try { $sysDpi = [int][WindowsComputerUseNative]::GetDpiForSystem() } catch { $sysDpi = 0 }
  # 取不到、或者窗口本来就 DPI-aware（ratio=1）与缩放到 100% 是同一件事：不换算。
  if ($winDpi -le 0 -or $sysDpi -le 0) { return 1.0 }
  if ($sysDpi -le $winDpi) { return 1.0 }
  return ([double]$sysDpi / [double]$winDpi)
}

function Test-PixelUndrawn {
  # 新 Bitmap 是「全 0 透明黑」，PrintWindow 只画它自己那块内容 —— 内容之外应当原样留着。
  # 用这个当**量出来的证据**：如果内容之外也被画过（说明 PrintWindow 其实按物理像素渲染了），
  # 那就不能用 DPI 比值去放大，宁可退回不换算（照旧，但至少不会凭空错一倍）。
  param([object]$Bmp, [int]$X, [int]$Y)
  if ($null -eq $Bmp) { return $false }
  if ($X -lt 0 -or $Y -lt 0 -or $X -ge $Bmp.Width -or $Y -ge $Bmp.Height) { return $true }
  $p = $Bmp.GetPixel($X, $Y)
  return ($p.A -eq 0 -and $p.R -eq 0 -and $p.G -eq 0 -and $p.B -eq 0)
}

function Capture-Screenshot {
  param([object]$WindowElement = $null, [int]$MaxWidth = 1600, [object]$Crop = $null, [double]$Zoom = 1.0)
  # GC: drop our own screenshot PNGs older than 30 minutes.
  $cutoff = [DateTimeOffset]::Now.AddMinutes(-30).UtcDateTime
  Get-ChildItem -Path $env:TEMP -Filter "windows-computer-use-*.png" -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt $cutoff } |
    Remove-Item -Force -ErrorAction SilentlyContinue
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = $null
  $method = "screen"
  $occludedPossible = $false
  $windowCaptureFailed = $false
  # 图内像素与物理像素之间还差多少倍（DPI 虚拟化窗口被重采样过时 >1；已换算后恒等于 1）
  $contentScale = 1.0
  # 这扇窗被系统放大了多少倍（1.0 = 它自己就是 DPI-aware，或者缩放 100%）
  $dpiRatio = 1.0
  $bx = $vs.Left; $by = $vs.Top; $bw = $vs.Width; $bh = $vs.Height

  if ($null -ne $WindowElement) {
    $hwnd = if (Get-Prop $WindowElement 'nativeWindowHandle' 0) { [int64]$WindowElement.nativeWindowHandle } else { Invoke-Safe { [int64]$WindowElement.Current.NativeWindowHandle } 0 }
    $rect = $null
    if ($hwnd -and $hwnd -ne 0) { $rect = Get-ExtendedFrameBounds -Hwnd $hwnd }
    if ($null -eq $rect) { $rect = Convert-Rect (Invoke-Safe { $WindowElement.Current.BoundingRectangle } $null) }

    if ($null -ne $rect -and $hwnd -and $hwnd -ne 0) {
      $dpiRatio = Get-WindowDpiRatio -Hwnd $hwnd
      # PrintWindow may return success with a partial Chromium/CEF surface.
      # For an unobstructed foreground window, read the actual desktop pixels.
      # Recheck Z order, focus and geometry after the copy before accepting it.
      if (Invoke-Safe { Test-WindowScreenCapture -Hwnd $hwnd -Bounds $rect -VirtualScreen $vs } $false) {
        $screen = $null
        try {
          $screen = New-Object System.Drawing.Bitmap $rect.width, $rect.height
          $sg = [System.Drawing.Graphics]::FromImage($screen)
          try { $sg.CopyFromScreen($rect.x, $rect.y, 0, 0, $screen.Size) } finally { $sg.Dispose() }
          $after = Get-ExtendedFrameBounds -Hwnd $hwnd
          if ($null -ne $after -and $after.x -eq $rect.x -and $after.y -eq $rect.y -and
              $after.width -eq $rect.width -and $after.height -eq $rect.height -and
              (Test-WindowScreenCapture -Hwnd $hwnd -Bounds $rect -VirtualScreen $vs)) {
            $bmp = $screen; $screen = $null; $method = "screen-region"
          }
        } catch {
          # The native window capture chain remains available after a race or
          # an unavailable desktop surface; no focus change is requested here.
        } finally {
          if ($null -ne $screen) { $screen.Dispose() }
        }
      }
      # 返回 null 有两种：真的失败/全黑，或者「画得太少」的半成品（2026-12-07 加的判据）。
      # 两种都交给下面 WGC 分支 —— 它读 DWM 合成帧，窗口被遮挡也能拍全。
      if ($null -eq $bmp) { $bmp = Invoke-Safe { Try-PrintWindowCapture -Hwnd $hwnd -Width $rect.width -Height $rect.height } $null }
      if ($null -ne $bmp) {
        if ($method -ne "screen-region") { $method = "printwindow" }
        $bx = $rect.x; $by = $rect.y; $bw = $rect.width; $bh = $rect.height
      } else {
        # PrintWindow came back black/failed (UWP/WinUI/DirectComposition).
        # Try Windows.Graphics.Capture: it reads the window's composited
        # frame from DWM, so it works even when the window is occluded.
        $wgcPng = Join-Path $env:TEMP ("wcu-wgc-" + [Guid]::NewGuid().ToString("N") + ".png")
        $wgc = Invoke-Safe { Invoke-WgcCapture -Hwnd $hwnd -Width $rect.width -Height $rect.height -OutPng $wgcPng -TimeoutMs 4000 } $null
        if ($null -ne $wgc -and (Test-Path $wgcPng)) {
          try {
            $src = New-Object System.Drawing.Bitmap($wgcPng)
            $dst = New-Object System.Drawing.Bitmap($src.Width, $src.Height)
            $g = [System.Drawing.Graphics]::FromImage($dst)
            try { $g.DrawImage($src, 0, 0) } finally { $g.Dispose() }
            $src.Dispose()
            $bmp = $dst
            $method = "wgc"
            $bx = $rect.x; $by = $rect.y; $bw = $rect.width; $bh = $rect.height
          } catch {
            $bmp = $null
          }
          Remove-Item $wgcPng -Force -ErrorAction SilentlyContinue
        }
        if ($null -eq $bmp) {
          # Last resort: the on-screen part of the window rect. This may show
          # whatever is covering the window — flagged, not hidden.
          $cx = [Math]::Max($rect.x, $vs.Left); $cy = [Math]::Max($rect.y, $vs.Top)
          $cx2 = [Math]::Min($rect.x + $rect.width, $vs.Left + $vs.Width)
          $cy2 = [Math]::Min($rect.y + $rect.height, $vs.Top + $vs.Height)
          if ($cx2 -gt $cx -and $cy2 -gt $cy) {
            $tmp = New-Object System.Drawing.Bitmap ($cx2 - $cx), ($cy2 - $cy)
            $g = [System.Drawing.Graphics]::FromImage($tmp)
            try { $g.CopyFromScreen($cx, $cy, 0, 0, $tmp.Size) } finally { $g.Dispose() }
            $bmp = $tmp
            $method = "screen-region"
            $occludedPossible = $true
            $bx = $cx; $by = $cy; $bw = $cx2 - $cx; $bh = $cy2 - $cy
          } else {
            $windowCaptureFailed = $true
          }
        }
      }
    } else {
      $windowCaptureFailed = $true
    }

    # ---------------------------------------------------------------- DPI 虚拟化换算
    # 2026-11-20 现场实测（用户报「点不准」，见行-vs-DSH 同题对比 11:10 那场）：
    # 金蝶 GetDpiForWindow=96、系统 144，PrintWindow 只画出 1456×928 的逻辑表面，
    # 却被当成 2160×1380 的窗口矩形回报，于是模型按 `屏幕 = bounds + 图内/scale` 一算，
    # 得到的是真实坐标的 2/3，误差 1/3 永远偏左上。100% 缩放时为 0，所以这个问题
    # 「只在这台机器上」出现 —— 修法也因此不能写死 1.5。
    #
    # 做法：把逻辑尺寸的内容重采样到**窗口矩形（物理像素）**，并把 bounds 报成该矩形。
    # 这样对下游只有一个不变式：图内像素 = bounds 内的物理像素（再乘 imageScale），
    # shotText / OCR 词框回算 / mapPanePoint / click({ocr}) 四处不用各改一遍。
    if ($method -eq "printwindow" -and $null -ne $bmp -and $hwnd) {
      $ratio = $dpiRatio
      if ($ratio -gt 1.0) {
        $wr = New-Object WindowsComputerUseNative+RECT
        if ([WindowsComputerUseNative]::GetWindowRect([IntPtr]$hwnd, [ref]$wr)) {
          $wrW = $wr.right - $wr.left
          $wrH = $wr.bottom - $wr.top
          # 内容在 PrintWindow 位图里的实际尺寸 = 窗口矩形 / ratio（这就是「比例」的定义）
          $cw = [int][Math]::Round($wrW / $ratio)
          $ch = [int][Math]::Round($wrH / $ratio)
          if ($cw -gt 16 -and $ch -gt 16 -and $cw -le $bmp.Width + 2 -and $ch -le $bmp.Height + 2) {
            # 量一遍：内容之外必须是没被画过的像素；画过了就说明 PrintWindow 按物理像素渲染，别换算。
            $undrawn = (Test-PixelUndrawn $bmp ([Math]::Min($cw + 2, $bmp.Width - 1)) ([Math]::Min($ch + 2, $bmp.Height - 1)))
            if ($undrawn) {
              # 源区域 = 扩展边框（真正看得见的那块）在内容位图里的位置
              $sx = [int][Math]::Round(($rect.x - $wr.left) / $ratio)
              $sy = [int][Math]::Round(($rect.y - $wr.top) / $ratio)
              $sw = [int][Math]::Round($rect.width / $ratio)
              $sh = [int][Math]::Round($rect.height / $ratio)
              if ($sx -lt 0) { $sx = 0 }
              if ($sy -lt 0) { $sy = 0 }
              if ($sx + $sw -gt $bmp.Width) { $sw = $bmp.Width - $sx }
              if ($sy + $sh -gt $bmp.Height) { $sh = $bmp.Height - $sy }
              if ($sw -gt 16 -and $sh -gt 16) {
                $dst = New-Object System.Drawing.Bitmap $rect.width, $rect.height
                $g3 = [System.Drawing.Graphics]::FromImage($dst)
                try {
                  $g3.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                  $g3.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
                  $srcRect = New-Object System.Drawing.Rectangle $sx, $sy, $sw, $sh
                  $dstRect = New-Object System.Drawing.Rectangle 0, 0, $dst.Width, $dst.Height
                  $g3.DrawImage($bmp, $dstRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
                } finally { $g3.Dispose() }
                $bmp.Dispose()
                $bmp = $dst
                $method = "printwindow-scaled"
                $contentScale = $ratio
                $bx = $rect.x; $by = $rect.y; $bw = $rect.width; $bh = $rect.height
              }
            }
          }
        }
      }
    }
  }

  if ($null -eq $bmp) {
    if ($windowCaptureFailed) {
      # Target window has no capturable surface (minimized/hidden): capture
      # the whole screen but say so explicitly instead of pretending.
      $windowCaptureFailed = $true
    }
    $bmp = New-Object System.Drawing.Bitmap $bw, $bh
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try { $g.CopyFromScreen($bx, $by, 0, 0, $bmp.Size) } finally { $g.Dispose() }
  }

  # ---------------------------------------------------------------- 局部裁切（2.1.0）
  # `see shot/ocr` 带了 `region` 就只把那一块发出去。为什么：整窗 PNG 常有 200–700 KB（1925×1353
  # 的金蝶主窗实测 675 824 B），而模型真正要看的常常只是一格字段或一排按钮（400×160 ≈ 10 KB）。
  # 裁的框是**屏幕像素**：先与这次抓到的屏幕矩形求交（框到窗外不报错，只缩到重叠部分），再按
  # 「位图像素 / 屏幕像素」的比值折成源矩形。正常情况这个比值恒等于 1；不等于 1 只会出现在
  # DPI 虚拟化窗口未被重采样那条老路上，那时硬裁会让坐标全错 —— 宁可不裁并写明，不猜。
  $cropNote = $null
  $cropApplied = $false
  if ($null -ne $Crop -and $bw -gt 0 -and $bh -gt 0) {
    $cx = [int](Get-Prop $Crop 'x' 0)
    $cy = [int](Get-Prop $Crop 'y' 0)
    $cw = [int](Get-Prop $Crop 'width' (Get-Prop $Crop 'w' 0))
    $ch = [int](Get-Prop $Crop 'height' (Get-Prop $Crop 'h' 0))
    if ($cw -le 0 -or $ch -le 0) {
      $cropNote = "crop ignored: width/height must be > 0 (got ${cw}x${ch})"
    } else {
      $k = [double]$bmp.Width / [double]$bw
      if ([Math]::Abs($k - 1.0) -gt 0.02) {
        $cropNote = "crop skipped: this capture's bitmap is " + [Math]::Round($k, 3) + "x the screen rect (DPI-unaware window without resample); cropping would misplace coordinates"
      } else {
        $x1 = [Math]::Max($cx, $bx); $y1 = [Math]::Max($cy, $by)
        $x2 = [Math]::Min($cx + $cw, $bx + $bw); $y2 = [Math]::Min($cy + $ch, $by + $bh)
        if (($x2 - $x1) -lt 8 -or ($y2 - $y1) -lt 8) {
          $cropNote = "crop ignored: the box does not overlap this capture (bounds " + $bx + "," + $by + " " + $bw + "x" + $bh + ")"
        } else {
          $srcRect = New-Object System.Drawing.Rectangle ($x1 - $bx), ($y1 - $by), ($x2 - $x1), ($y2 - $y1)
          $cut = New-Object System.Drawing.Bitmap $srcRect.Width, $srcRect.Height
          $gc = [System.Drawing.Graphics]::FromImage($cut)
          try {
            $dstRect = New-Object System.Drawing.Rectangle 0, 0, $srcRect.Width, $srcRect.Height
            $gc.DrawImage($bmp, $dstRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
          } finally { $gc.Dispose() }
          $bmp.Dispose()
          $bmp = $cut
          $bx = $x1; $by = $y1; $bw = $x2 - $x1; $bh = $y2 - $y1
          $cropApplied = $true
        }
      }
    }
  }

  $scale = 1.0
  if ($MaxWidth -gt 0 -and $bmp.Width -gt $MaxWidth) {
    $scale = [double]$MaxWidth / [double]$bmp.Width
    $nw = [int]$MaxWidth
    $nh = [int]($bmp.Height * $scale)
    if ($nh -lt 1) { $nh = 1 }
    $small = New-Object System.Drawing.Bitmap $nw, $nh
    $g2 = [System.Drawing.Graphics]::FromImage($small)
    try {
      $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g2.DrawImage($bmp, 0, 0, $nw, $nh)
    } finally { $g2.Dispose() }
    $bmp.Dispose()
    $bmp = $small
  }

  # 2.6.0 · K：局部放大（默认关，最多 4×，放大后仍不超过 MaxWidth 那条边）。
  # 为什么在这儿做而不是让调用方自己缩：**图内像素与屏幕像素的比值只有这里知道** —— 就在下面
  # 这个 $scale 上。放大后 $scale 跟着变大（图内 2 px = 屏幕 1 px → scale=2），下游那条
  # 「屏幕 = 图内 ÷ scale + bounds」一个字都不用改，坐标照样准。
  # 要真把 16×16 的图标 / 8 号字看清楚，先给 region 把范围缩小，再给 zoom —— 不然被 MaxWidth 夹住。
  $zoomApplied = 1.0
  if ($Zoom -gt 1.0 -and $bmp.Width -gt 0) {
    $z = [Math]::Min([double]$Zoom, 4.0)
    $capW = if ($MaxWidth -gt 0) { $MaxWidth } else { 2400 }
    if (($bmp.Width * $z) -gt $capW) { $z = [double]$capW / [double]$bmp.Width }
    if ($z -gt 1.001) {
      $zw = [int][Math]::Round($bmp.Width * $z)
      $zh = [int][Math]::Round($bmp.Height * $z)
      if ($zw -lt 1) { $zw = 1 }
      if ($zh -lt 1) { $zh = 1 }
      $big = New-Object System.Drawing.Bitmap $zw, $zh
      $g4 = [System.Drawing.Graphics]::FromImage($big)
      try {
        $g4.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g4.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g4.DrawImage($bmp, 0, 0, $zw, $zh)
      } finally { $g4.Dispose() }
      $zoomApplied = [Math]::Round(([double]$zw / [double]$bmp.Width), 4)
      $scale = $scale * ([double]$zw / [double]$bmp.Width)
      $bmp.Dispose()
      $bmp = $big
    }
  }

  $file = Join-Path $env:TEMP ("windows-computer-use-" + [Guid]::NewGuid().ToString("N") + ".png")
  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  $bytes = [System.IO.File]::ReadAllBytes($file)

  $meta = [ordered]@{
    path = $file
    mimeType = "image/png"
    bytes = $bytes.Length
    method = $method
    bounds = [ordered]@{ x = $bx; y = $by; width = $bw; height = $bh }
    imageScale = [Math]::Round($scale, 4)
  }
  if ($zoomApplied -gt 1.0) { $meta["zoom"] = $zoomApplied }
  if ($method -eq "screen-region") { $meta["occludedPossible"] = $occludedPossible }
  # 裁切的结果必须回报：applied=false 时上方 note 说明为什么没裁（框到窗外 / 比例对不上），
  # 调用方据此知道「这张图还是整窗」，别以为已经裁过。
  if ($null -ne $Crop) {
    $meta["crop"] = [ordered]@{
      applied = $cropApplied
      bounds = [ordered]@{ x = $bx; y = $by; width = $bw; height = $bh }
    }
    if ($null -ne $cropNote) { $meta["crop"]["note"] = $cropNote }
  }
  if ($windowCaptureFailed) { $meta["windowCaptureFailed"] = $true }
  # DPI 虚拟化换算的证据：下游看 method 就知道这张图是不是被重采样过，contentScale 恒等于 1 时不再写。
  if ($dpiRatio -gt 1.0) {
    $meta["dpiRatio"] = [Math]::Round($dpiRatio, 4)
  }
  if ($method -eq "printwindow-scaled") {
    $meta["contentScale"] = [Math]::Round($dpiRatio, 4)
    $meta["note"] = "this window is DPI-unaware: its own surface was " + [Math]::Round($dpiRatio, 2) + "x smaller than the screen rect and has been resampled to match - image pixels now line up with bounds"
  }
  if ($scale -ne 1.0) {
    $meta["imageScale"] = [Math]::Round($scale, 4)
    $meta["origin"] = [ordered]@{ x = $bx; y = $by }
  }
  $meta["base64"] = [Convert]::ToBase64String($bytes)
  return $meta
}

function Try-CaptureWindowBitmap {
  # 单窗抓图：PrintWindow 优先；黑了再走 Windows.Graphics.Capture（读 DWM 合成的帧，
  # GPU 合成的 XPF / WinUI 往往只有它能出图）。两样都不行就返回 $null ——
  # 调用方画灰块并写明，**不许拿「整屏那一块」冒充这个窗口**（那正是遮挡造成的错觉来源）。
  param([long]$Hwnd, [int]$Width, [int]$Height)
  if ($Width -le 0 -or $Height -le 0) { return $null }
  $bmp = Invoke-Safe { Try-PrintWindowCapture -Hwnd $Hwnd -Width $Width -Height $Height } $null
  if ($null -ne $bmp) { return $bmp }
  $png = Join-Path $env:TEMP ("wcu-all-" + [Guid]::NewGuid().ToString("N") + ".png")
  try {
    $wgc = Invoke-Safe { Invoke-WgcCapture -Hwnd $Hwnd -Width $Width -Height $Height -OutPng $png -TimeoutMs 4000 } $null
    if ($null -eq $wgc -or -not (Test-Path $png)) { return $null }
    $src = New-Object System.Drawing.Bitmap($png)
    $dst = New-Object System.Drawing.Bitmap($src.Width, $src.Height)
    $g = [System.Drawing.Graphics]::FromImage($dst)
    try { $g.DrawImage($src, 0, 0) } finally { $g.Dispose() }
    $src.Dispose()
    return $dst
  } catch {
    return $null
  } finally {
    Remove-Item $png -Force -ErrorAction SilentlyContinue
  }
}

function Capture-ScreenshotAll {
  # 「一把抓」(0.63.0)：该 pid 的**全部可见顶层窗口**竖向拼成一张图，每扇窗上方一条标题条
  # （`#n 标题 hwnd (x,y) w×h`），间距 8 px。某窗抓不到画面就画灰块并写「抓不到画面」。
  #
  # 为什么非要有这条：金蝶的「选择单据」这类弹层是**独立顶层窗口**，PrintWindow 只画主窗口那一棵，
  # 截图上根本没有它 —— 于是「我点了确定怎么没反应」被连点 7 次（记录 J-5）。
  # `panes` 每项给 `screenRect`（真屏幕像素）+ `paneRect`（画布坐标），换算由 JS 的 mapPanePoint 统一做。
  param([int]$ProcessId, [int]$MaxWidth = 1600)
  $rows = Get-VisibleTopWindowRows -ProcessId $ProcessId -IncludeMinimized $false
  $count = if ($null -eq $rows) { 0 } else { $rows.Count }
  if ($count -eq 0) {
    return ([ordered]@{
      ok = $false; action = 'screenshot_all'; error = 'NO_VISIBLE_WINDOWS'; processId = $ProcessId
      detail = ('pid {0} 没有可见的顶层窗口 —— 拼不出图。先 act listWindows 确认它在哪、还剩几扇窗。' -f $ProcessId)
    })
  }
  $gap = 8
  $bar = 22
  $canvasW = 0
  $canvasH = 0
  foreach ($row in $rows) {
    if ($row.rect.width -gt $canvasW) { $canvasW = [int]$row.rect.width }
    $canvasH += $bar + [int]$row.rect.height
  }
  if ($canvasW -lt 200) { $canvasW = 200 }
  $canvasH += $gap * ($count - 1)
  $canvas = New-Object System.Drawing.Bitmap $canvasW, $canvasH
  $g = [System.Drawing.Graphics]::FromImage($canvas)
  $panes = New-Object System.Collections.Generic.List[object]
  $placeholders = 0
  $font = $null
  try {
    $g.Clear([System.Drawing.Color]::FromArgb(0xF0, 0xF0, 0xF0))
    try { $font = New-Object System.Drawing.Font('Microsoft YaHei', 9) } catch { $font = [System.Drawing.SystemFonts]::DefaultFont }
    $barBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(0x33, 0x33, 0x33))
    $barText = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
    $gapBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(0xC8, 0xC8, 0xC8))
    $gapText = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(0x50, 0x50, 0x50))
    try {
      $y = 0
      $n = 1
      foreach ($row in $rows) {
        $w = [int]$row.rect.width
        $h = [int]$row.rect.height
        $g.FillRectangle($barBrush, 0, $y, $canvasW, $bar)
        $label = '#{0} {1}  hwnd {2}  ({3},{4}) {5}x{6}' -f $n, $row.title, $row.hwnd, $row.rect.x, $row.rect.y, $w, $h
        $g.DrawString($label, $font, $barText, 6, ($y + 4))
        $y += $bar
        $bmp = Try-CaptureWindowBitmap -Hwnd $row.hwnd -Width $w -Height $h
        $captured = $false
        if ($null -ne $bmp) {
          try { $g.DrawImage($bmp, 0, $y, $w, $h); $captured = $true } finally { $bmp.Dispose() }
        }
        if (-not $captured) {
          $g.FillRectangle($gapBrush, 0, $y, $w, $h)
          $g.DrawString('抓不到画面 -> 用 see({windowId}) 单独抓这一扇', $font, $gapText, 8, ($y + 6))
          $placeholders += 1
        }
        $panes.Add([ordered]@{
          n = $n
          hwnd = $row.hwnd
          uiaId = $row.uiaId
          title = $row.title
          className = $row.className
          foreground = $row.foreground
          captured = $captured
          screenRect = [ordered]@{ x = [int]$row.rect.x; y = [int]$row.rect.y; width = $w; height = $h }
          paneRect = [ordered]@{ x = 0; y = $y; width = $w; height = $h }
        })
        $y += $h
        if ($n -lt $count) { $y += $gap }
        $n += 1
      }
    } finally {
      $barBrush.Dispose(); $barText.Dispose(); $gapBrush.Dispose(); $gapText.Dispose()
    }
  } finally {
    $g.Dispose()
    if ($null -ne $font) { $font.Dispose() }
  }
  if ($placeholders -ge $count) {
    $canvas.Dispose()
    return ([ordered]@{
      ok = $false; action = 'screenshot_all'; error = 'CAPTURE_ALL_BLACK'; processId = $ProcessId; count = $count
      detail = ('pid {0} 的 {1} 扇窗一扇都抓不到画面（PrintWindow 与 WGC 都黑）。改用 see{{action:"shot", windowId:"uia:hwnd:<n>"}} 单独抓，或 scope:"desktop"。' -f $ProcessId, $count)
    })
  }
  $scale = 1.0
  if ($MaxWidth -gt 0 -and $canvas.Width -gt $MaxWidth) {
    $scale = [double]$MaxWidth / [double]$canvas.Width
    $nw = [int]$MaxWidth
    $nh = [int]($canvas.Height * $scale)
    if ($nh -lt 1) { $nh = 1 }
    $small = New-Object System.Drawing.Bitmap $nw, $nh
    $g2 = [System.Drawing.Graphics]::FromImage($small)
    try {
      $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g2.DrawImage($canvas, 0, 0, $nw, $nh)
    } finally { $g2.Dispose() }
    $canvas.Dispose()
    $canvas = $small
  }
  $file = Join-Path $env:TEMP ("windows-computer-use-all-" + [Guid]::NewGuid().ToString("N") + ".png")
  $canvas.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $imgW = $canvas.Width
  $imgH = $canvas.Height
  $canvas.Dispose()
  $bytes = [System.IO.File]::ReadAllBytes($file)
  $meta = [ordered]@{
    path = $file
    mimeType = "image/png"
    bytes = $bytes.Length
    method = $(if ($placeholders -gt 0) { 'all-with-placeholders' } else { 'all' })
    bounds = [ordered]@{ x = 0; y = 0; width = $imgW; height = $imgH }
    imageScale = [Math]::Round($scale, 4)
    width = $imgW
    height = $imgH
    base64 = [Convert]::ToBase64String($bytes)
  }
  $result = [ordered]@{}
  $result['ok'] = $true
  $result['action'] = 'screenshot_all'
  $result['processId'] = $ProcessId
  $result['count'] = $count
  $result['placeholders'] = $placeholders
  $result['panes'] = $panes.ToArray()
  $result['screenshot'] = $meta
  return $result
}

function Format-WindowMissCandidates {
  # 「一扇窗都没匹配上」时说清楚**你给的是哪个条件**、**当前前台是谁**、**画面上都有哪些窗**
  # （2026-11-11：以前只说一句 No top-level window matched —— 打错一个字和真没有窗长得一模一样，
  #  而这条信息枚举窗口时本来就有，只是被折叠掉了）。
  param([object]$InputObject)
  $cond = @()
  $title = ([string](Get-Prop $InputObject 'windowTitle' '')).Trim()
  if ($title) { $cond += "windowTitle 含「$title」" }
  $titleNot = ([string](Get-Prop $InputObject 'windowTitleNot' '')).Trim()
  if ($titleNot) { $cond += "且不含「$titleNot」" }
  $procId = Get-Prop $InputObject 'processId' $null
  if ($null -ne $procId) { $cond += "pid=$procId" }
  $hwnd = Get-Prop $InputObject 'nativeWindowHandle' $null
  if ($null -ne $hwnd) { $cond += "hwnd=$hwnd" }
  $asked = if ($cond.Count) { $cond -join ' ' } else { '（没给窗口条件）' }

  $fgText = '未知'
  try {
    $fgHwnd = [WindowsComputerUseNative]::GetForegroundWindow().ToInt64()
    if ($fgHwnd) {
      $fg = Get-WindowInfoFromHwnd -Hwnd $fgHwnd
      if ($null -ne $fg) { $fgText = "'$($fg.name)' (pid $($fg.processId))" }
    }
  } catch { }

  $seen = New-Object System.Collections.Generic.List[string]
  try {
    foreach ($w in (Get-NativeWindowList -IncludeInvisible $false -MaxWindows 512)) {
      if ($seen.Count -ge 6) { break }
      $name = [string]$w.name
      if ([string]::IsNullOrWhiteSpace($name)) { continue }
      $seen.Add("'$name' (pid $([int]$w.processId))")
    }
  } catch { }
  $list = if ($seen.Count) { $seen -join '; ' } else { '（枚举不到可见窗口）' }
  return "WINDOW_NOT_MATCHED: 没有窗口匹配 $asked。当前前台：$fgText。可见窗口：$list"
}

function Get-ObservationWindow {
  # Without a window target: the window DSH works in (see Get-WorkWindow), or
  # with -Foreground the window actually in front.
  param([object]$InputObject, [string]$Scope = "active_window", [switch]$Foreground)
  if ($Scope -eq "desktop") { return $null }
  if (Has-WindowTarget $InputObject) {
    $cached = Get-CachedTargetWindow -InputObject $InputObject
    if ($null -ne $cached) { return $cached }
    $script:TargetWindowCacheMisses++
    $fallback = $null
    $fallbackScore = -1.0
    foreach ($info in (Get-NativeWindowList -IncludeInvisible $true -MaxWindows 4096)) {
      if (-not (Test-TargetMatch $info $InputObject)) { continue }
      $area = [double]$info.boundingBox.width * [double]$info.boundingBox.height
      $hasTitle = -not [string]::IsNullOrWhiteSpace([string]$info.name)
      # 可见的**真窗口**直接取第一扇（Z 序在前 = 用户眼前那扇，模态框优先，这一点不能动）。
      # 但「可见」不等于「是真窗口」：金蝶（2026-11-19 实测）有一扇 136×39 的无名辅助窗，
      # 主窗最小化之后它就是唯一 isOffscreen=false 的候选 —— 以前整张图截的是它，回执却写
      # 「可能被别的窗口挡住」。无名且小于 140×140（20000 物理像素²，150% 缩放约合
      # 93×93 逻辑像素）的先当辅助窗跳过，交给下面的打分（有标题 > 最小化 > 面积）挑主窗；
      # 一扇都挑不出来时仍会退回它，不会比原来更差。
      if (-not $info.isOffscreen -and ($hasTitle -or $area -ge 20000)) {
        Set-CachedTargetWindow -InputObject $InputObject -Info $info
        return $info
      }
      # 目标最小化 / 隐藏时，候选**全是 isOffscreen**：以前取第一个，2026-11-19 实测按 pid 截金蝶时
      # 挑中一扇 136×39 的无名隐藏辅助窗，回一张 122×32 的空图，还写着「可能被别的窗口挡住」。
      # 按「有标题 > 最小化（是真窗口，不是辅助窗）> 面积」挑最像主窗的那一扇。
      $score = $area
      if ($hasTitle) { $score += 1e9 }
      try {
        if ([WindowsComputerUseNative]::IsIconic([IntPtr]([int64]$info.nativeWindowHandle))) { $score += 1e7 }
      } catch { }
      if ($score -gt $fallbackScore) { $fallbackScore = $score; $fallback = $info }
    }
    if ($null -eq $fallback) { throw (Format-WindowMissCandidates $InputObject) }
    Set-CachedTargetWindow -InputObject $InputObject -Info $fallback
    return $fallback
  }
  $kind = if ($Foreground) { 'foreground' } else { 'work' }
  $keyObj = [pscustomobject]@{ windowTitle = ''; processId = $null; nativeWindowHandle = $null; targetCacheMs = $null }
  $cached = Get-CachedTargetWindow -InputObject $keyObj -Kind $kind
  if ($null -ne $cached) { return $cached }
  $script:TargetWindowCacheMisses++
  $hwnd = if ($Foreground) { [WindowsComputerUseNative]::GetForegroundWindow().ToInt64() } else { Get-WorkWindow }
  if (-not $hwnd) { return $null }
  $info = Get-WindowInfoFromHwnd -Hwnd ([int64]$hwnd)
  if ($null -ne $info) { Set-CachedTargetWindow -InputObject $keyObj -Info $info -Kind $kind }
  return $info
}

function Get-WindowResponsive {
  param([object]$Window)
  if ($null -eq $Window) { return $null }
  return [WindowsComputerUseNative]::IsResponsive([IntPtr]([int64]$Window.nativeWindowHandle))
}

# ----------------------------------------------------------------------------
# Chromium page content (issue #50). Electron, Chrome/Edge, CEF and WebView2
# build a page's accessibility tree only after a UIA client reads a property of
# the page root, the first child of the Chrome_RenderWidgetHostHWND window.
# The control view skips that empty root, so tree walks alone can leave a
# window at its frame and layout panes. Before a window-scoped observation,
# read the root of each visible renderer and wait briefly for the page tree.
# An empty renderer is retried by later observations for 30 seconds; a single
# call waits at most 1.5 seconds and half of its traversal budget.
# ----------------------------------------------------------------------------
$script:ChromiumPages = @{}   # renderer hwnd -> @{ processId; firstSeen; ready }

function Test-ChromiumPage {
  param([IntPtr]$Renderer)
  # Resolve the renderer on every probe: enabling the page tree replaces the
  # root, and navigation from an element obtained earlier stays empty.
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  $root = $walker.GetFirstChild([System.Windows.Automation.AutomationElement]::FromHandle($Renderer))
  if ($null -eq $root) { return $false }
  [void]$root.Current.ControlType
  return ($null -ne $walker.GetFirstChild($root))
}

function Initialize-ChromiumPages {
  param([object]$Window, [object]$Traversal)
  if ($null -eq $Window) { return $null }
  $renderers = @([WindowsComputerUseNative]::ChromiumRenderers([IntPtr]([int64]$Window.nativeWindowHandle), 8))
  if ($renderers.Count -eq 0) { return $null }
  foreach ($key in @($script:ChromiumPages.Keys)) {
    if (-not [WindowsComputerUseNative]::IsWindow([IntPtr]([int64]$key))) { $script:ChromiumPages.Remove($key) }
  }
  $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  $status = [ordered]@{ renderers = $renderers.Count; ready = 0; waitedMs = 0; state = 'ready' }
  $pending = New-Object System.Collections.Generic.List[object]
  foreach ($renderer in $renderers) {
    $owner = [uint32]0
    [void][WindowsComputerUseNative]::GetWindowThreadProcessId($renderer, [ref]$owner)
    $key = [string]$renderer.ToInt64()
    $page = $script:ChromiumPages[$key]
    if ($null -eq $page -or $page.processId -ne $owner) {
      $page = @{ processId = $owner; firstSeen = $now; ready = $false }
      $script:ChromiumPages[$key] = $page
    }
    # WebView2 and CEF renderers can belong to a process other than the window's.
    if (-not [WindowsComputerUseNative]::IsResponsive($renderer)) {
      $status["unresponsive"] = 1 + [int]$status["unresponsive"]
      continue
    }
    # A provider that refuses the read (an elevated app behind UIPI, a closing
    # page) gains nothing from waiting; the next observation probes it again.
    try { $ready = Test-ChromiumPage $renderer } catch { continue }
    if ($ready) { $page.ready = $true; $status.ready++; continue }
    # A page tree that disappeared (Chromium turned accessibility off again)
    # starts a new warm-up period.
    if ($page.ready) { $page.ready = $false; $page.firstSeen = $now }
    $pending.Add(@{ renderer = $renderer; page = $page })
  }
  # Measured on Electron 44: the page tree arrives 50-450 ms after the read.
  $start = $Traversal.watch.ElapsedMilliseconds
  $limit = [Math]::Min(1500, [int]($Traversal.budgetMs / 2))
  while ($true) {
    $waiting = @($pending | Where-Object { -not $_.page.ready -and ($now - $_.page.firstSeen) -lt 30000 })
    if ($waiting.Count -eq 0 -or ($Traversal.watch.ElapsedMilliseconds - $start) -ge $limit) { break }
    Start-Sleep -Milliseconds 50
    foreach ($item in $waiting) {
      if (Invoke-Safe { Test-ChromiumPage $item.renderer } $false) { $item.page.ready = $true; $status.ready++ }
    }
  }
  $status.waitedMs = [int]($Traversal.watch.ElapsedMilliseconds - $start)
  if ($status.ready -lt $renderers.Count) {
    $starting = @($pending | Where-Object { -not $_.page.ready -and ($now - $_.page.firstSeen) -lt 30000 }).Count
    $status.state = if ($status.ready -gt 0) { 'partial' } elseif ($starting -gt 0) { 'starting' } else { 'unavailable' }
  }
  return $status
}

function Get-TreeResult {
  param([string]$Scope, [int]$MaxDepth, [int]$MaxNodes, [object]$InputObject = $null)
  $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
  $viewMode = Get-ViewMode $InputObject "control"
  $includeOffscreen = [bool](Get-Prop $InputObject "includeOffscreen" $false)
  $detailLevel = Get-DetailLevel $InputObject "compact"
  $budgetMs = [int](Get-Prop $InputObject "treeTimeoutMs" 5000)
  if ($budgetMs -lt 100 -or $budgetMs -gt 30000) { throw "treeTimeoutMs must be between 100 and 30000." }
  $window = Get-ObservationWindow $InputObject $Scope
  $script:ObservationOwner = $window
  $script:NativeOwners = @{}
  if ($Scope -eq 'desktop') {
    foreach ($native in (Get-NativeWindowList -IncludeInvisible $true -MaxWindows 4096)) { $script:NativeOwners[[string]$native.nativeWindowHandle] = $native }
  }
  $responsive = Get-WindowResponsive $window
  $cache = New-ElementCacheRequest $detailLevel
  $walker = New-Object System.Windows.Automation.TreeWalker -ArgumentList (Get-ViewCondition $viewMode $includeOffscreen)
  $traversal = @{watch=$stopwatch; budgetMs=$budgetMs; cache=$cache; walker=$walker; reason=$null; error=$null; browserLayout=($Scope -ne 'desktop')}
  $tree = $null
  $count = 0
  $pages = $null
  if ($null -ne $responsive -and -not $responsive) {
    $traversal.reason = "targetUnresponsive"
  } else {
    $root = Get-ScopeRoot $Scope $InputObject
    Update-WindowCache $root
    Update-WindowIdentity $InputObject $root
    if ($Scope -ne 'desktop') { $pages = Initialize-ChromiumPages $window $traversal }
    try {
      if (Test-TreeBudget $traversal) {
        $root = $root.GetUpdatedCache($cache)
        $prefix = if ($Scope -eq "desktop") { "root" } else { "active" }
        $tree = Convert-Tree -Element $root -Path $prefix -Depth 0 -MaxDepth $MaxDepth -Count ([ref]$count) -MaxNodes $MaxNodes -ViewMode $viewMode -IncludeOffscreen $includeOffscreen -DetailLevel $detailLevel -Traversal $traversal -Owner $window
      }
    } catch {
      $traversal.reason = "providerError"
      $traversal.error = $_.Exception.Message
    }
  }
  if ($null -ne $traversal.reason -and $traversal.reason -ne "targetUnresponsive") { $responsive = Get-WindowResponsive $window }
  $stopwatch.Stop()
  $script:ObservationOwner = $null
  $result = [ordered]@{
    ok = $true; scope = $Scope; viewMode = $viewMode; includeOffscreen = $includeOffscreen
    detailLevel = $detailLevel; nodeCount = $count; truncated = ($null -ne $traversal.reason)
    durationMs = [int]$stopwatch.ElapsedMilliseconds; tree = $tree
    treeTimeoutMs = $budgetMs; targetResponsive = $responsive
  }
  if ($null -ne $pages) { $result["webContent"] = $pages }
  if ($null -ne $traversal.reason) {
    $result["truncationReason"] = $traversal.reason
    if ($traversal.reason -ne "maxNodes") {
      $result["warning"] = "UIA traversal stopped ($($traversal.reason)). Avoid repeated tree calls; check the target window and use screenshot/ocr when appropriate. A single synchronous provider call can exceed treeTimeoutMs."
    }
    if ($null -ne $traversal.error) { $result["providerError"] = $traversal.error }
  }
  return $result
}

# ============================================================================
# find 快路径（2026-11-10）
#
# 旧路径 = 用 TreeWalker 把整棵子树建成 JSON（默认上限 1200 节点），再在
# PowerShell 里过滤。开销 ≈ 节点数 × 每节点跨进程属性读取：本机金蝶 WPF 实测
# 2.4–3.7 s/次，是脚本里 80% 的时间。
#
# 快路径 = 把条件交给 UIA provider 过滤（FindAll(scope, condition)），属性用
# CacheRequest 一次取回（官方口径：UIA 属性读取是跨进程调用，批量缓存才不亏）。
# 本机实测：同窗口 FindAll(Descendants, ControlType=Button) 命中 11 个 ≈0.3 s；
# 1041 节点的窗口 FindAll 全量 ≈0.29 s，FindFirst ≈0.06 s。
#
# 坑（本机实测，别踩）：CacheRequest.TreeScope 必须是 Element。写成
# Descendants/Subtree 再 FindAll(Descendants) 会慢 7–12×（5.1–7.2 s）。
#
# 返回 $null = 这条路没跑成（未知控件类型 / provider 抛错），调用方退回旧路径。
# ============================================================================
function Find-ByCondition {
  param(
    [object]$InputObject, [string]$Scope, [string]$ControlType, [string]$Query,
    [int]$MaxResults = 25, [string]$ViewMode = "control", [bool]$IncludeOffscreen = $false,
    # 2026-12-14：`find` 也可以带值回来。只在**命中的那几个**（≤ MaxResults）上多付一次
    # full 档缓存 —— 扫描阶段仍是 compact，否则每个被扫过的节点都要跨进程探 6 个 pattern
    # （实测 0.85 ms/节点，1000 节点的窗口就多 0.85 s）。
    [bool]$WithValues = $false
  )
  $script:FindFastError = $null
  $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
  $resolveWatch = [System.Diagnostics.Stopwatch]::StartNew()
  $hitsBefore = $script:TargetWindowCacheHits
  $missBefore = $script:TargetWindowCacheMisses
  $isDesktop = ($Scope -eq 'desktop')
  $flags = ([System.Reflection.BindingFlags]::Public -bor [System.Reflection.BindingFlags]::Static)
  $condition = [System.Windows.Automation.Condition]::TrueCondition
  $tryExactFirst = $false
  if (-not [string]::IsNullOrWhiteSpace($ControlType)) {
    # 名字 → ControlType 静态成员（Button/Edit/Window/DataItem…）。UIAutomationClient 里它们是
    # public static **字段**，不是属性（GetProperty 永远拿不到）。
    $member = [System.Windows.Automation.ControlType].GetField($ControlType, $flags)
    if ($null -eq $member) { $member = [System.Windows.Automation.ControlType].GetProperty($ControlType, $flags) }
    if ($null -eq $member) { $script:FindFastError = "unknown controlType '$ControlType'"; return $null }
    $condition = New-Object System.Windows.Automation.PropertyCondition -ArgumentList `
      ([System.Windows.Automation.AutomationElement]::ControlTypeProperty), ($member.GetValue($null))
  } elseif (-not [string]::IsNullOrWhiteSpace($Query)) {
    # 只给 query：先按「名字完全相等」让 provider 命中（FindFirst，命中即返回），
    # 没命中再退回全量扫描做子串匹配 —— 语义不变，常见情形便宜一个数量级。
    $condition = New-Object System.Windows.Automation.PropertyCondition -ArgumentList `
      ([System.Windows.Automation.AutomationElement]::NameProperty), $Query
    $tryExactFirst = $true
  }
  $window = $null
  $windowMs = 0
  $rootMs = 0
  # 桌面 scope 没有「被操作的窗口」，Get-ObservationWindow 会返回 $null；直接用 RootElement，
  # 并给注册表一个占位 owner（下面按每个窗口元素的 nativeWindowHandle 逐个改回来）。
  if (-not $isDesktop) {
    $tWindow = [int]$stopwatch.ElapsedMilliseconds
    try { $window = Get-ObservationWindow $InputObject $Scope } catch { $script:FindFastError = "window: $($_.Exception.Message)"; return $null }
    if ($null -eq $window) { $script:FindFastError = "no window for scope '$Scope'"; return $null }
    $windowMs = [int]$stopwatch.ElapsedMilliseconds - $tWindow
  }
  $previousOwner = $script:ObservationOwner
  $script:ObservationOwner = if ($isDesktop) { @{ nativeWindowHandle = 0; processId = 0 } } else { $window }
  try {
    # Get-ScopeRoot 才是 AutomationElement；Get-ObservationWindow 给的是窗口元数据
    $tRoot = [int]$stopwatch.ElapsedMilliseconds
    $root = Get-ScopeRoot $Scope $InputObject
    $rootMs = [int]$stopwatch.ElapsedMilliseconds - $tRoot
    # 桌面只扫顶层子窗口（对 RootElement 搜 Descendants 会把整台机器的所有元素都拉出来）；窗口内搜整棵子树。
    $uiaScope = if ($isDesktop) { [System.Windows.Automation.TreeScope]::Children } else { [System.Windows.Automation.TreeScope]::Descendants }
    $viewCond = Get-ViewCondition $ViewMode $IncludeOffscreen
    # 托管 UIA 客户端只有 FindAll(TreeScope, Condition)，没有 FindAllBuildCache；
    # 缓存靠每命中元素一次 GetUpdatedCache(TreeScope=Element)，实测 1.68 ms/元素。
    $cache = New-ElementCacheRequest "compact"
    # withValues 时的第二趟缓存：只用在真正留下来的那几个命中上（见 New-ElementCacheRequest "full"）。
    $valueCache = if ($WithValues) { New-ElementCacheRequest "full" } else { $null }
    $prepMs = [int]$stopwatch.ElapsedMilliseconds
    $resolveMs = [int]$resolveWatch.ElapsedMilliseconds
    $results = New-Object System.Collections.Generic.List[object]
    $matched = 0
    $total = 0
    $script:FindFastMode = "find_all"
    # 命中项换 full 档重读一次：值、patterns、localizedControlType 都在这一档里。
    # 注意这只碰「留下的那几个」，扫描阶段一个节点都没多读。
    $withValue = {
      param($element, $info)
      if (-not $WithValues -or $null -eq $element) { return $info }
      try {
        return (& $fixOwner (Convert-ElementInfo -Element ($element.GetUpdatedCache($valueCache)) -Id $null -Depth 0 -DetailLevel "full" -UseCache))
      } catch {
        # 值读不出来不该让整次 find 失败：把上一次的 info 原样交出去，value 缺席即「没读到」。
        return $info
      }
    }
    # 桌面枚举时每个窗口元素属于不同进程：把注册表里的 owner 改回元素自己的 hwnd/pid，
    # 否则后面按 id 点窗口会被窗口身份校验判成 WINDOW_MISMATCH。
    $fixOwner = {
      param($info)
      if ($isDesktop -and $info -and $info.id -and $script:ElementRegistry.ContainsKey($info.id)) {
        $script:ElementRegistry[$info.id]["hwnd"] = [int]$info.nativeWindowHandle
        $script:ElementRegistry[$info.id]["processId"] = [int]$info.processId
      }
      $info
    }
    $hit = $null
    if ($tryExactFirst) {
      $hit = $root.FindFirst($uiaScope, (New-Object System.Windows.Automation.AndCondition -ArgumentList $condition, $viewCond))
    }
    if ($null -ne $hit) {
      $info = & $fixOwner (Convert-ElementInfo -Element ($hit.GetUpdatedCache($cache)) -Id $null -Depth 0 -DetailLevel "compact" -UseCache)
      if (Element-Matches -Info $info -Query $Query -ControlType $ControlType) {
        $info = & $withValue $hit $info
        $results.Add($info)
        $matched = 1
        $total = 1
        $script:FindFastMode = "find_first"
      }
    }
    if ($matched -eq 0) {
      # 退全量扫描时**不能**再拿「名字完全相等」那个条件去 FindAll：$condition 是 NameProperty 精确比，
      # 它会把「只有子串命中」的元素全挡在外面，Element-Matches 的子串匹配根本没机会跑。
      # 0.50.0 实测：状态栏「行 1， 列 1」用 query "行" 永远 0 条（find 退回的语义本该是子串）。
      $scanCond = if ($tryExactFirst) { [System.Windows.Automation.Condition]::TrueCondition } else { $condition }
      if ($tryExactFirst) { $script:FindFastMode = "find_all_scan" }
      $filter = New-Object System.Windows.Automation.AndCondition -ArgumentList $scanCond, $viewCond
      $collection = $root.FindAll($uiaScope, $filter)
      $total = $collection.Count
      for ($i = 0; $i -lt $total; $i++) {
        $info = & $fixOwner (Convert-ElementInfo -Element ($collection.Item($i).GetUpdatedCache($cache)) -Id $null -Depth 0 -DetailLevel "compact" -UseCache)
        if (-not (Element-Matches -Info $info -Query $Query -ControlType $ControlType)) { continue }
        $matched++
        # 只把前 MaxResults 个转成对象；但匹配数要数全，调用方靠它判 truncated
        if ($results.Count -lt $MaxResults) {
          if ($WithValues) { $info = & $withValue ($collection.Item($i)) $info }
          $results.Add($info)
        }
      }
    }
  } catch {
    $script:ObservationOwner = $previousOwner
    $script:FindFastError = "findall: $($_.Exception.Message)"
    # 缓存里的 root 可能是死元素（provider 重启/窗口重建之后）：整表作废，下一次重新 FromHandle
    $script:RootElementCache.Clear()
    return $null
  }
  $script:ObservationOwner = $previousOwner
  $stopwatch.Stop()
  # 0.11.8：把窗口的**真实**矩形（GetWindowRect）一起回报。WinUI / XAML 应用（Win11 记事本实测）
  # 的 UIA BoundingRectangle 与窗口像素不在同一套坐标里（Document 报 312,373 560×544，
  # 窗口其实在 26,26 572×657）—— 调用端拿它一比就能判定「按元素 rect 算的坐标会落空」，
  # 不用等点了三次之后才怀疑坐标。成本一次 GetWindowRect（微秒级）。
  $winBox = $null
  if (-not $isDesktop) {
    try {
      $wh = [int64]$root.Current.NativeWindowHandle
      if ($wh -ne 0) {
        $wi = Get-WindowInfoFromHwnd $wh
        if ($wi) { $winBox = $wi.boundingBox }
      }
    } catch { }
  }
  return [ordered]@{
    ok = $true; query = $Query; results = @($results.ToArray())
    scannedNodes = [int]$total; matchedNodes = [int]$matched
    truncated = ($matched -gt $results.Count)
    durationMs = [int]$stopwatch.ElapsedMilliseconds
    prepMs = $prepMs
    resolveMs = $resolveMs
    windowMs = $windowMs
    rootMs = $rootMs
    rootCacheSize = $script:RootElementCache.Count
    cacheHits = [int]($script:TargetWindowCacheHits - $hitsBefore)
    cacheMisses = [int]($script:TargetWindowCacheMisses - $missBefore)
    mode = $script:FindFastMode
    windowRect = $winBox
  }
}

# ============================================================================
# Action dispatch (shared by one-shot and persistent modes)
# ============================================================================

function Resolve-LaunchTarget {
  param([string]$Target)
  $targetValue = [Environment]::ExpandEnvironmentVariables($Target.Trim())
  if ([string]::IsNullOrWhiteSpace($targetValue) -or $targetValue -match '[\x00-\x1f]') { throw 'LAUNCH_INVALID_TARGET: supply an executable, shortcut, installed app name or AppUserModelID.' }
  # Resolve files and application commands without interpreting shell syntax.
  $file = $null
  if ([IO.Path]::IsPathRooted($targetValue)) {
    if ($targetValue -notmatch '^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$))') { throw 'LAUNCH_INVALID_TARGET: supply a fully qualified absolute path, not a drive-relative or root-relative path.' }
    if (-not (Test-Path -LiteralPath $targetValue -PathType Leaf)) { throw "LAUNCH_NOT_FOUND: $targetValue" }
    $file = (Get-Item -LiteralPath $targetValue).FullName
  } elseif ($targetValue -notmatch '[/\\:]') {
    $command = Get-Command -Name $targetValue -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Name -ieq $targetValue -or $_.Name -ieq ($targetValue + '.exe') } | Select-Object -First 1
    if ($command) { $file = $command.Source }
    if (-not $file) {
      $exeName = if ($targetValue.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) { $targetValue } else { $targetValue + '.exe' }
      foreach ($hive in @('HKCU:', 'HKLM:')) {
        $key = Get-Item -LiteralPath ($hive + '\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\' + $exeName) -ErrorAction SilentlyContinue
        if ($key) {
          $candidate = [Environment]::ExpandEnvironmentVariables(([string]$key.GetValue('')).Trim('"'))
          if (Test-Path -LiteralPath $candidate -PathType Leaf) { $file = (Get-Item -LiteralPath $candidate).FullName; break }
        }
      }
    }
  }
  if ($file) {
    if ([IO.Path]::GetExtension($file) -notin @('.exe', '.com', '.lnk')) { throw 'LAUNCH_INVALID_TARGET: only .exe, .com and .lnk files are supported.' }
    return @{ target=$file; kind='file' }
  }
  # Exact matching prevents an ambiguous display name from launching the wrong app.
  $apps = @(Get-StartApps -ErrorAction Stop | Where-Object { $_.AppID -ieq $targetValue -or $_.Name -ieq $targetValue })
  if ($apps.Count -eq 0) { throw "LAUNCH_NOT_FOUND: '$targetValue'. Supply a full executable path or an installed AppUserModelID." }
  if ($apps.Count -ne 1) { throw "LAUNCH_AMBIGUOUS: '$targetValue' matches several installed apps; use its AppUserModelID or full executable path." }
  return @{ target=('shell:AppsFolder\' + $apps[0].AppID); kind='installed-app' }
}

function Get-LaunchPrivilegeInfo {
  # 启动之后马上看一眼：新窗口的进程权限是不是比见行高。金蝶 DeskClient 的清单里是
  # highestAvailable，从普通权限的见行启动它会升到 0x3000 —— 之后见行永远点不动它，
  # UIA 也读不到控件树。花一次 OpenProcessToken（<1 ms）把「启动成功 → 之后每一下都失败」
  # 变成启动那一下就说清楚（2026-11-19 诊断包）。
  param([object[]]$Windows)
  foreach ($w in @($Windows)) {
    $info = Get-TargetPrivilegeInfo -ProcessId ([int](Get-Prop $w 'processId' 0))
    if ($null -ne $info) { return $info }
  }
  return $null
}

function Invoke-LaunchApp {
  param([object]$InputObject)
  $resolved = Resolve-LaunchTarget ([string](Get-Prop $InputObject 'target' ''))
  $arguments = [string](Get-Prop $InputObject 'arguments' '')
  $directory = [string](Get-Prop $InputObject 'workingDirectory' '')
  if ($arguments -match '[\x00\r\n]' -or $directory -match '[\x00-\x1f]') { throw 'LAUNCH_INVALID_ARGUMENTS: arguments and workingDirectory must be single-line strings.' }
  if ($directory) {
    $directory = [Environment]::ExpandEnvironmentVariables($directory)
    if ($directory -notmatch '^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$))' -or -not (Test-Path -LiteralPath $directory -PathType Container)) { throw 'LAUNCH_INVALID_DIRECTORY: supply an existing fully qualified absolute directory.' }
    $directory = (Get-Item -LiteralPath $directory).FullName
  }
  if ($resolved.kind -eq 'installed-app' -and ($arguments -or $directory)) { throw 'LAUNCH_INVALID_ARGUMENTS: AppUserModelID launches do not accept arguments or workingDirectory.' }
  # Command interpreters and script hosts run whatever their arguments say, so
  # with arguments launch_app would be a command channel the user never sees.
  # They start only without arguments; commands belong to DSH's own shell tool.
  # A shortcut is judged by the program it starts.
  if ($resolved.kind -eq 'file' -and $arguments.Trim()) {
    $program = $resolved.target
    if ([IO.Path]::GetExtension($program) -ieq '.lnk') {
      $shell = $null; $link = $null
      try { $shell = New-Object -ComObject WScript.Shell; $link = $shell.CreateShortcut($program); $program = [string]$link.TargetPath }
      finally { foreach ($com in @($link, $shell)) { if ($null -ne $com) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($com) } } }
    }
    $commandHosts = @('cmd', 'powershell', 'pwsh', 'wt', 'wsl', 'bash', 'conhost', 'wscript', 'cscript', 'mshta', 'rundll32', 'regsvr32', 'msiexec', 'forfiles', 'schtasks')
    $name = [IO.Path]::GetFileNameWithoutExtension($program)
    if ($name -in $commandHosts) { throw "LAUNCH_COMMAND_REFUSED: $name runs the commands in its arguments. launch_app starts command interpreters and script hosts only without arguments; run commands with DSH's own shell tool." }
  }
  $waitMs = [int](Get-Prop $InputObject 'waitMs' 1500)
  if ($waitMs -lt 0 -or $waitMs -gt 10000) { throw 'LAUNCH_INVALID_ARGUMENTS: waitMs must be 0-10000.' }
  # Get-NativeWindowList returns its List as one object (`return ,$items`), so the
  # pipeline unwrap to items is required before reading nativeWindowHandle.
  $before = @(Get-NativeWindowList -MaxWindows 1000 | ForEach-Object { $_.ToArray() } | ForEach-Object { [int64]$_.nativeWindowHandle })
  # Event capture starts before ShellExecute so a window that appears while the
  # process boots is caught. Without it launch always paid the full 1500 ms.
  $launchEvents = $false
  if ($waitMs) { try { $launchEvents = [WcuWinEvents]::Start([uint32]0) } catch { $launchEvents = $false } }
  $shellWindows = $null; $desktop = $null; $document = $null; $application = $null
  try {
    # The desktop folder view belongs to Explorer. Its ShellExecute starts the
    # application with the desktop environment/lifetime, outside the short-lived
    # tool's kill-on-close Job (#55). No elevation or breakaway flag is requested.
    $shellWindows = [Activator]::CreateInstance([Type]::GetTypeFromCLSID([Guid]'9BA05972-F6A8-11CF-A442-00A0C90A8F39'))
    $location = 0; $root = $null; $desktopHwnd = 0
    $desktop = $shellWindows.FindWindowSW([ref]$location, [ref]$root, 8, [ref]$desktopHwnd, 1)
    if ($null -eq $desktop) { throw 'The interactive Explorer desktop is unavailable.' }
    $document = $desktop.Document
    $application = $document.Application
    [void](Test-Failsafe)
    # activate:true makes the launched app come forward itself; while the user
    # is typing that is the same focus theft, so it waits/refuses like the rest.
    if ([bool](Get-Prop $InputObject 'activate' $false)) { Wait-UserQuiet -Why '启动程序并切到前台 ' }
    $show = if ([bool](Get-Prop $InputObject 'activate' $false)) { 1 } else { 4 }
    $application.ShellExecute($resolved.target, $arguments, $directory, 'open', $show)
  } catch {
    throw ('LAUNCH_SHELL_FAILED: ' + $_.Exception.Message + ' An interactive Explorer desktop is required; the request is not retried as a tool child process.')
  } finally {
    foreach ($com in @($application, $document, $desktop, $shellWindows)) {
      if ($null -ne $com -and [Runtime.InteropServices.Marshal]::IsComObject($com)) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($com) }
    }
  }
  $observed = @()
  if ($waitMs) {
    $launchWatch = [Diagnostics.Stopwatch]::StartNew()
    $mark = if ($launchEvents) { [long][WcuWinEvents]::Seq } else { [long]0 }
    $lastPoll = 0
    $seenHwnd = @{}
    try {
      while ($true) {
        $elapsed = [int]$launchWatch.ElapsedMilliseconds
        if ($elapsed -ge $waitMs) { break }
        $cands = New-Object System.Collections.Generic.List[object]
        if ($launchEvents) {
          [void][WcuWinEvents]::Pump([Math]::Min(40, $waitMs - $elapsed))
          foreach ($evt in [WcuWinEvents]::Since($mark, 96)) {
            $mark = [long]$evt.Seq
            if ([int]$evt.IdObject -ne 0) { continue }
            $h = [int64]$evt.Hwnd
            if ($h -eq 0 -or $before -contains $h -or $seenHwnd.ContainsKey($h)) { continue }
            $seenHwnd[$h] = $true
            $info = Get-WindowInfoFromHwnd -Hwnd $h
            if ($null -ne $info -and -not $info.isOffscreen) { $cands.Add($info) }
          }
        }
        if ($cands.Count -eq 0 -and ($elapsed - $lastPoll) -ge 200) {
          $lastPoll = $elapsed
          foreach ($info in (Get-NativeWindowList -MaxWindows 1000)) {
            if ($before -contains [int64]$info.nativeWindowHandle) { continue }
            $cands.Add($info)
          }
        }
        foreach ($info in $cands) { $observed += $info }
        if ($observed.Count -gt 0) { break }
      }
    } finally {
      if ($launchEvents) { Stop-WinEventCapture }
    }
  }
  if ($observed.Count -eq 0) {
    $observed = @(Get-NativeWindowList -MaxWindows 1000 | ForEach-Object { $_.ToArray() } | Where-Object { $before -notcontains $_.nativeWindowHandle })
  }
  return [ordered]@{
    ok=$true; action='launch_app'; target=$resolved.target; launchMethod='explorer-shell'; verification='dispatched'
    observedNewWindows=$observed
    # 0.85.2：启动出来的程序比见行权限高时当场说明（$null = 同级/更低，不输出这个键）
    targetPrivilege=(Get-LaunchPrivilegeInfo $observed)
    # 谁在启动后拿到了前台：新窗口里可能混进别人的窗口（实测：微信输入法的候选窗）。
    # 调用方按这个句柄把「用户真正看到的那一个」排到第一个。
    foregroundHwnd=[WindowsComputerUseNative]::GetForegroundWindow().ToInt64()
    note='The shell accepted the request. New windows are observations, not confirmed matches; an app may reuse an existing window or show none. Verify with list_windows/wait_for. activate=false requests no activation, but applications may activate themselves.'
  }
}

# ============================================================ MSAA：自绘界面的文字与矩形（1.1.47）
# 为什么要有这条动作（2026-11-26 金蝶 BOS 实测）：DevExpress 的 TreeList / 属性表格在 UIA 里只剩
# "Node0" 这种壳名，真正显示的文字在 MSAA 的 accValue 里；UIA 按名字找「采购订单」一律 0 条，
# 于是只能 OCR 猜坐标（一次 1–3 s，还会认错行）。直接走 oleacc 读 IAccessible 能一次拿到
# 「文字 + 精确矩形 + 展开/激活状态」：树行只有 18 px 高也点得准（实测 accValue=采购订单、
# 矩形 (1648,202,250,18)），属性表格的 accName=属性名、accValue=属性值（元素类型/单据、名称/采购订单）。
$script:SeeActMsaaSource = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using Accessibility;

public sealed class SeeActMsaaNode
{
    public int Depth;
    public int Role;
    public string RoleName;
    public int X, Y, W, H;
    public string Name;
    public string Value;
    public string Action;
    public int Kids;
    public string Path;
    public long Hwnd;
}

public struct SeeActMsaaRect
{
    public int Left, Top, Right, Bottom;
}

public static class SeeActMsaa
{
    [DllImport("oleacc.dll")]
    private static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint dwId, ref Guid riid,
        [MarshalAs(UnmanagedType.Interface)] out object ppvObject);

    private static readonly Guid IID_IAccessible = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71");

    public static bool TryGet(IntPtr hwnd, out object acc)
    {
        acc = null;
        Guid g = IID_IAccessible;
        object o;
        int hr = AccessibleObjectFromWindow(hwnd, 0xFFFFFFFC, ref g, out o);
        if (hr != 0 || o == null) return false;
        acc = o;
        return true;
    }

    static string RoleName(int role)
    {
        switch (role)
        {
            case 9: return "WINDOW";
            case 10: return "CLIENT";
            case 12: return "MENUITEM";
            case 16: return "PANE";
            case 20: return "GROUPING";
            case 22: return "TOOLBAR";
            case 23: return "STATUSBAR";
            case 24: return "TABLE";
            case 25: return "COLUMNHEADER";
            case 26: return "ROWHEADER";
            case 28: return "ROW";
            case 29: return "CELL";
            case 30: return "LINK";
            case 33: return "LIST";
            case 34: return "LISTITEM";
            case 35: return "OUTLINE";
            case 36: return "OUTLINEITEM";
            case 37: return "PAGETAB";
            case 38: return "PROPERTYPAGE";
            case 41: return "STATICTEXT";
            case 42: return "TEXT";
            case 43: return "PUSHBUTTON";
            case 44: return "CHECKBUTTON";
            case 45: return "RADIOBUTTON";
            case 46: return "COMBOBOX";
            case 47: return "DROPLIST";
            case 48: return "PROGRESSBAR";
            case 49: return "DIALOG";
            case 50: return "TOOLTIP";
            case 51: return "SCROLLBAR";
            case 52: return "SLIDER";
            case 56: return "GRAPHIC";
            case 57: return "STATIC";
            case 60: return "PAGETABLIST";
            case 62: return "SECTION";
            case 64: return "DOCUMENT";
            default: return "R" + role;
        }
    }

    static string Str(IAccessible a, object c, int which)
    {
        try
        {
            string s = null;
            if (which == 0) s = a.get_accName(c);
            else if (which == 1) s = a.get_accValue(c);
            else s = a.get_accDefaultAction(c);
            return s == null ? "" : s;
        }
        catch { return ""; }
    }

    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out SeeActMsaaRect rect);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder text, int count);
    private delegate bool EnumProc(IntPtr hwnd, IntPtr data);

    // 一层窗口的 MSAA 树只到自己的 hwnd 边界为止：DevExpress 的树/属性表格各自是独立子 hwnd，
    // 从主窗口读只能看到 12 个节点（实测）。所以按 query 搜索时要顺着子 hwnd 逐个读。
    public static IntPtr[] ChildWindows(IntPtr parent, int max)
    {
        List<IntPtr> list = new List<IntPtr>();
        EnumChildWindows(parent, delegate(IntPtr h, IntPtr d)
        {
            if (list.Count < max && IsWindowVisible(h)) list.Add(h);
            return list.Count < max;
        }, IntPtr.Zero);
        return list.ToArray();
    }

    public static string ClassOf(IntPtr hwnd)
    {
        StringBuilder sb = new StringBuilder(128);
        GetClassName(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static int[] RectOf(IntPtr hwnd)
    {
        SeeActMsaaRect r;
        if (!GetWindowRect(hwnd, out r)) return new int[0];
        return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
    }

    public static SeeActMsaaResult Walk(IntPtr hwnd, int cap, int maxDepth, string query, int maxResults, string rolesCsv)
    {
        SeeActMsaaResult result = new SeeActMsaaResult();
        WalkInto(result, hwnd, cap, maxDepth, query, maxResults, rolesCsv);
        return result;
    }

    // 读一扇窗口的 MSAA 子树，命中追加进 result（多扇窗口共用一份结果）；凑够 maxResults 就标 truncated 早退。
    // rolesCsv 非空时只算这些角色（逗号分隔、不分大小写），用来把「树行 / 属性格」和同名的页签、面板标题分开。
    public static void WalkInto(SeeActMsaaResult result, IntPtr hwnd, int cap, int maxDepth, string query, int maxResults, string rolesCsv)
    {
        object rootObj;
        if (!TryGet(hwnd, out rootObj)) return;
        result.Windows++;
        string needle = query == null ? "" : query.Trim();
        string roles = rolesCsv == null ? "" : rolesCsv.Trim();
        if (roles.Length > 0) { roles = roles.Replace(" ", ""); if (!roles.StartsWith(",")) roles = "," + roles; if (!roles.EndsWith(",")) roles = roles + ","; }
        IAccessible root = (IAccessible)rootObj;
        Stack<object[]> stack = new Stack<object[]>();
        stack.Push(new object[] { root, null, 0, "0" });
        int walked = 0;
        while (stack.Count > 0)
        {
            if (result.Items.Count >= maxResults) { result.Truncated = true; return; }
            if (walked >= cap) { result.Truncated = true; return; }
            object[] it = stack.Pop();
            IAccessible acc = (IAccessible)it[0];
            object child = it[1];
            int depth = (int)it[2];
            string path = (string)it[3];
            int role = -1, x = 0, y = 0, w = 0, h = 0, kids = 0;
            try { object r = acc.get_accRole(child); if (r != null) role = Convert.ToInt32(r); } catch { }
            try { acc.accLocation(out x, out y, out w, out h, child); } catch { }
            if (child == null) { try { kids = acc.accChildCount; } catch { } }
            SeeActMsaaNode n = new SeeActMsaaNode();
            n.Depth = depth; n.Role = role; n.RoleName = RoleName(role);
            n.X = x; n.Y = y; n.W = w; n.H = h;
            n.Name = Str(acc, child, 0); n.Value = Str(acc, child, 1); n.Action = Str(acc, child, 2);
            n.Kids = kids; n.Path = path; n.Hwnd = hwnd.ToInt64();
            result.Nodes++;
            walked++;
            bool hit = (roles.Length == 0 || roles.IndexOf("," + n.RoleName + ",", StringComparison.OrdinalIgnoreCase) >= 0)
                && (needle.Length == 0
                    || n.Name.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0
                    || n.Value.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0);
            if (hit)
            {
                result.Matched++;
                result.Items.Add(n);
            }
            if (child == null && kids > 0 && depth < maxDepth)
            {
                for (int i = kids; i >= 1; i--)
                {
                    object c = null;
                    try { c = acc.get_accChild(i); } catch { }
                    if (c != null) stack.Push(new object[] { c, null, depth + 1, path + "." + i });
                    else stack.Push(new object[] { acc, i, depth + 1, path + "." + i });
                }
            }
        }
    }
}

public sealed class SeeActMsaaResult
{
    public List<SeeActMsaaNode> Items = new List<SeeActMsaaNode>();
    public int Matched;
    public int Nodes;
    public int Windows;
    public bool Truncated;
}
'@

function Initialize-SeeActMsaa {
  if ($script:SeeActMsaaReady) { return }
  Add-Type -AssemblyName Accessibility | Out-Null
  Add-Type -TypeDefinition $script:SeeActMsaaSource -ReferencedAssemblies 'Accessibility' -ErrorAction Stop
  $script:SeeActMsaaReady = $true
}

# 读一扇窗口的 MSAA 子树，按 query 过滤（name / value 都算命中，忽略大小写），回文字 + 矩形。
# 只读：不点、不激活、不发键。返回的 id 形如 msaa:hwnd:<hwnd>:<path>，仅作去重/排查用；
# 点它用回执里的 center（坐标就是 accLocation 给的，不是估出来的）。
function Invoke-MsaaFind {
  param([object]$InputObject)
  Initialize-SeeActMsaa
  $started = [DateTime]::UtcNow
  $hwnd = [long](Get-Prop $InputObject 'nativeWindowHandle' 0)
  $windowTitle = ''
  if ($hwnd -le 0) {
    # Get-ObservationWindow 回的是窗口元数据（nativeWindowHandle / processId / title…），不是 AutomationElement
    $winInfo = Get-ObservationWindow $InputObject 'active_window'
    if ($null -eq $winInfo) {
      return ([ordered]@{ ok = $false; error = 'NO_WINDOW'; message = 'no target window: give windowTitle / processId / nativeWindowHandle' })
    }
    $hwnd = [long]$winInfo.nativeWindowHandle
    if (-not [string]::IsNullOrEmpty([string]$winInfo.title)) { $windowTitle = [string]$winInfo.title }
    elseif (-not [string]::IsNullOrEmpty([string]$winInfo.name)) { $windowTitle = [string]$winInfo.name }
  }
  if ($hwnd -le 0) {
    return ([ordered]@{ ok = $false; error = 'NO_HWND'; message = 'target window has no native window handle' })
  }
  if ([string]::IsNullOrEmpty($windowTitle)) {
    $sbTitle = New-Object System.Text.StringBuilder 256
    [void][WindowsComputerUseNative]::GetWindowText([IntPtr]$hwnd, $sbTitle, $sbTitle.Capacity)
    $windowTitle = $sbTitle.ToString()
  }
  $cap = [int](Get-Prop $InputObject 'maxNodes' 3000)
  $maxDepth = [int](Get-Prop $InputObject 'maxDepth' 16)
  $query = [string](Get-Prop $InputObject 'query' '')
  $maxResults = [int](Get-Prop $InputObject 'maxResults' 30)
  $budgetMs = [int](Get-Prop $InputObject 'budgetMs' 6000)
  $maxChildWindows = [int](Get-Prop $InputObject 'maxChildWindows' 120)
  $sweep = [bool](Get-Prop $InputObject 'childWindows' $false)
  # 角色过滤：只报 OUTLINEITEM / CELL 这类「真带着字的那一层」，把同名的页签、面板标题挡掉。
  # controlType 是 act 里原有的那个参数名（find 用它筛控件类型），这里复用，省得模型学两套。
  $roles = [string](Get-Prop $InputObject 'roles' (Get-Prop $InputObject 'controlType' ''))
  # 命中与提前收工都在 C# 里做：只要凑够 maxResults 条就停 —— 1521 个节点的树不必全走完（实测 11 s → 3 s）。
  $walkWatch = [Diagnostics.Stopwatch]::StartNew()
  $walk = [SeeActMsaa]::Walk([IntPtr]$hwnd, $cap, $maxDepth, $query.Trim(), $maxResults, $roles)
  $panels = New-Object System.Collections.Generic.List[object]
  # 一扇窗口的 MSAA 树只到自己的 hwnd 边界为止：DevExpress 的树 / 属性表格各在子 hwnd 里，
  # 从主窗口读只有 12 个节点、看不到树（171 个子 hwnd 全叫 WindowsForms10.Window.8…，按类名分不出来）。
  # 所以默认**不**扫子窗口（一扇大网格能吃掉整份预算），要扫得明说 childWindows:true，
  # 且用 within 把范围缩到那块面板上；候选按面积从小到大排，先读便宜的小面板。
  if ($sweep -and $walk.Items.Count -lt $maxResults -and $walkWatch.ElapsedMilliseconds -lt $budgetMs) {
    $within = Get-Prop $InputObject 'within' $null
    $wx = 0; $wy = 0; $ww = 0; $wh = 0
    if ($null -ne $within) {
      $wx = [int](Get-Prop $within 'x' 0); $wy = [int](Get-Prop $within 'y' 0)
      $ww = [int](Get-Prop $within 'w' 0); $wh = [int](Get-Prop $within 'h' 0)
    }
    $candidates = New-Object System.Collections.Generic.List[object]
    foreach ($kidHwnd in [SeeActMsaa]::ChildWindows([IntPtr]$hwnd, $maxChildWindows)) {
      $r = [SeeActMsaa]::RectOf([IntPtr]$kidHwnd)
      if ($r.Length -lt 4) { continue }
      if ($r[2] -lt 12 -or $r[3] -lt 12) { continue }
      if ($ww -gt 0 -and $wh -gt 0) {
        $overlap = ($r[0] -lt $wx + $ww) -and ($wx -lt $r[0] + $r[2]) -and ($r[1] -lt $wy + $wh) -and ($wy -lt $r[1] + $r[3])
        if (-not $overlap) { continue }
      }
      $candidates.Add([pscustomobject]@{ hwnd = [long]$kidHwnd; area = [long]$r[2] * [long]$r[3]; rect = $r })
    }
    $sweepCap = [int][Math]::Max(60, [Math]::Min($cap, 400))
    foreach ($cand in ($candidates | Sort-Object area)) {
      if ($walk.Items.Count -ge $maxResults) { $walk.Truncated = $true; break }
      if ($walkWatch.ElapsedMilliseconds -ge $budgetMs) { $walk.Truncated = $true; break }
      $nodesBefore = $walk.Nodes
      $matchedBefore = $walk.Matched
      [SeeActMsaa]::WalkInto($walk, [IntPtr]$cand.hwnd, $sweepCap, $maxDepth, $query.Trim(), $maxResults, $roles)
      # 一扇「长得像面板」的子窗口（读到了节点）就记下来：没命中时把这份清单回给模型，下回直接钉 hwnd。
      if ($walk.Nodes -gt $nodesBefore) {
        $panels.Add([ordered]@{
          hwnd = $cand.hwnd
          box = [ordered]@{ x = $cand.rect[0]; y = $cand.rect[1]; w = $cand.rect[2]; h = $cand.rect[3] }
          nodes = $walk.Nodes - $nodesBefore
          matched = $walk.Matched - $matchedBefore
        })
      }
    }
  }
  $items = New-Object System.Collections.Generic.List[object]
  foreach ($n in $walk.Items) {
    $items.Add([ordered]@{
      id = 'msaa:hwnd:' + $n.Hwnd + ':' + $n.Path
      depth = $n.Depth
      role = $n.RoleName
      name = $n.Name
      value = $n.Value
      action = $n.Action
      kids = $n.Kids
      box = [ordered]@{ x = $n.X; y = $n.Y; w = $n.W; h = $n.H }
      center = [ordered]@{ x = [int]($n.X + [math]::Floor($n.W / 2)); y = [int]($n.Y + [math]::Floor($n.H / 2)) }
    })
  }
  return ([ordered]@{
    ok = $true
    query = $query
    windowTitle = $windowTitle
    nativeWindowHandle = $hwnd
    nodes = $walk.Nodes
    matched = $walk.Matched
    windows = $walk.Windows
    panels = @($panels.ToArray())
    truncated = $walk.Truncated
    durationMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds
    items = @($items.ToArray())
  })
}

# Last rung for a refused wheel: focus the target, then send PageDown / PageUp.
#
# Why: Chromium/Electron page content has no ScrollPattern and no WM_VSCROLL, so
# Invoke-ElementScroll returns nothing and the wheel is the only rung left. When
# Windows refuses that wheel (UIPI, input left the desktop, a security agent
# blocking synthesized wheel events) the page keys still move the view — at the
# price of taking the foreground, which the caller must say in its receipt.
# Returns the number of pages sent (0 = horizontal only, nothing sent).
function Invoke-PageKeyScroll {
  param([int64]$Hwnd, [int]$DeltaY)
  if ($DeltaY -eq 0) { return 0 }
  $pages = [int][Math]::Min(10, [Math]::Max(1, [Math]::Ceiling([Math]::Abs($DeltaY) / 120.0)))
  # deltaY > 0 means "down" (the wheel convention itself is the opposite).
  $vk = if ($DeltaY -gt 0) { [byte]0x22 } else { [byte]0x21 }   # VK_NEXT / VK_PRIOR
  if ($Hwnd -and $Hwnd -ne 0) {
    if (-not (Set-WindowForeground ([pscustomobject]@{ nativeWindowHandle = $Hwnd }))) {
      throw 'COMPUTER_USE_INPUT_UNAVAILABLE: Windows rejected the wheel and the target window could not be brought to the foreground, so no PageDown/PageUp was sent.'
    }
    Start-Sleep -Milliseconds 120
  }
  for ($i = 0; $i -lt $pages; $i++) {
    if ($env:WCU_CANCEL_EVENT) { [WindowsComputerUseNative]::ThrowIfCancelled() }
    [WindowsComputerUseNative]::SendTaggedKey($vk, 0)
    [WindowsComputerUseNative]::SendTaggedKey($vk, [WindowsComputerUseNative]::KEYEVENTF_KEYUP)
    Start-Sleep -Milliseconds 40
  }
  return $pages
}

function Invoke-Action {
  param([string]$Action, [object]$inputObject = $null)

  $script:WcuCornerFailsafe = [bool](Get-Prop $inputObject '_wcuCornerFailsafe' $true)
  # Set by the server: a background attempt (no indicator, no Esc stop) and the
  # operation series (host turn) this call belongs to.
  $script:WcuQuiet = [bool](Get-Prop $inputObject '_wcuQuiet' $false)
  $script:WcuSeries = Get-Prop $inputObject '_wcuSeries' $null
  # Typing guard (0.95.0): the node side sends these on every call; the defaults
  # keep a raw backend invocation unguarded. force:true is the explicit bypass.
  $script:WcuTypingGuard = [bool](Get-Prop $inputObject '_wcuTypingGuard' $false)
  $script:WcuTypingGuardQuietMs = [int](Get-Prop $inputObject '_wcuTypingGuardQuietMs' 1200)
  $script:WcuTypingGuardWaitMs = [int](Get-Prop $inputObject '_wcuTypingGuardWaitMs' 2500)
  $script:WcuForce = [bool](Get-Prop $inputObject 'force' $false)
  if ($Action -in @('launch_app','click','double_click','move','drag','scroll','type_text','keypress','focus','invoke','set_value','activate_window','close_window','move_window') -or (Get-Prop $inputObject 'activate' $false)) {
    if ($env:WCU_CANCEL_EVENT) { [WindowsComputerUseNative]::SetStopListener([int](Get-Prop $inputObject '_wcuTakeoverPid' 0)) }
    [void](Test-Failsafe)
  }

  switch ($Action) {
    # Release stuck input: no guard, no foreground switch — it only raises keys.
    "release_input" { return (Invoke-ReleaseInput) }
    "launch_app" { return (Invoke-LaunchApp $inputObject) }
    "target_privilege" {
      # 0.96.2：按 pid 单量一次「它比见行权限高吗」。
      # 为什么要单独一条动作（2026-11-23 诊断包）：launch 的后端只观察 2.2 s，冷启动慢的应用、
      # 或者起来时弹了 UAC 确认（金蝶 DeskClient 清单是 highestAvailable，本机实测走了一次 UAC），
      # 窗口会在**后端收工之后**才出现 —— 那几扇窗是引擎自己补列的，从来没有被量过权限，
      # 于是启动回执只报「窗口已开」，下一步 see shot 才喊「它是管理员权限」，中间白点一次再被拦。
      # 这里让引擎在任何时刻都能补量一次（只读令牌，<1 ms）。
      $pidValue = [int](Get-Prop $inputObject 'processId' 0)
      if ($pidValue -le 0) { throw 'TARGET_PRIVILEGE_NO_PID: needs processId (>0).' }
      Initialize-Privilege
      $level = [SeeActPrivilege]::LevelOf([uint32]$pidValue)
      $self = [SeeActPrivilege]::SelfLevel()
      $name = ''
      try { $name = [System.Diagnostics.Process]::GetProcessById($pidValue).ProcessName } catch { }
      return [ordered]@{
        ok = $true
        processId = $pidValue
        process = $name
        measured = ($level -ge 0 -and $self -ge 0)
        integrity = $(if ($level -ge 0) { '0x' + $level.ToString('X') } else { '' })
        selfIntegrity = $(if ($self -ge 0) { '0x' + $self.ToString('X') } else { '' })
        elevated = ($level -ge 0 -and $self -ge 0 -and $level -gt $self)
      }
    }
    "health" {
      $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
      # Health checks backend availability independently of any application's
      # UIA provider. Reading the foreground provider here can wedge a health
      # request even though native enumeration/capture remain available.
      Write-BackendStage 'health-native-window-start'
      $active = Get-ObservationWindow ([pscustomobject]@{}) -Foreground
      Update-WindowCache $active
      Write-BackendStage 'health-native-window-complete'
      return ([ordered]@{
        ok = $true
        platform = "Windows"
        powershell = $PSVersionTable.PSVersion.ToString()
        mode = if ($Persistent) { "persistent" } else { "oneshot" }
        uiAutomation = $true
        treeObservation = @{cached=$true; defaultTreeTimeoutMs=5000; providerCallInterruptible=$false; chromiumHint="Use a scoped control tree; if traversal truncates or times out, check responsiveness before retrying and prefer screenshot/ocr."}
        screenshot = $true
        sendInput = $true
        postmessage = $true
        ocr = "lazy"
        homing = $true
        failsafe = ([string]$env:WCU_FAILSAFE -ne '0')
        activeWindow = $active
        uiAutomationProviderChecked = $false
        targetResponsive = Get-WindowResponsive $active
        virtualScreen = [ordered]@{ x = $screen.Left; y = $screen.Top; width = $screen.Width; height = $screen.Height }
      })
    }
    "snapshot" {
      $scope = Get-Prop $inputObject "scope" "active_window"
      $includeScreenshot = [bool](Get-Prop $inputObject "includeScreenshot" $true)
      $captureWindow = [bool](Get-Prop $inputObject "captureWindow" $false)
      $maxWidth = [int](Get-Prop $inputObject "maxWidth" 1600)
      $maxDepth = [int](Get-Prop $inputObject "maxDepth" 5)
      $maxNodes = [int](Get-Prop $inputObject "maxNodes" 250)
      $treeResult = Get-TreeResult -Scope $scope -MaxDepth $maxDepth -MaxNodes $maxNodes -InputObject $inputObject
      if ($includeScreenshot) {
        $winEl = $null
        # The window DSH works in may be behind the user's window: then the
        # screen shows the user's window, so capture DSH's window itself.
        $behind = $scope -ne 'desktop' -and -not (Has-WindowTarget $inputObject) -and (Get-WorkWindow) -ne [WindowsComputerUseNative]::GetForegroundWindow().ToInt64()
        if (($captureWindow -or $behind) -and $treeResult.targetResponsive -ne $false) {
          $winEl = Get-ObservationWindow $inputObject $scope
        }
        $treeResult.screenshot = Capture-Screenshot -WindowElement $winEl -MaxWidth $maxWidth
        if ($treeResult.screenshot.occludedPossible) {
          $treeResult["warning"] = (([string]$treeResult.warning + " The window capture may include an occluding window; inspect screenshot.occludedPossible.").Trim())
        }
      }
      return $treeResult
    }
    "tree" {
      $scope = Get-Prop $inputObject "scope" "active_window"
      $maxDepth = [int](Get-Prop $inputObject "maxDepth" 6)
      $maxNodes = [int](Get-Prop $inputObject "maxNodes" 500)
      return (Get-TreeResult -Scope $scope -MaxDepth $maxDepth -MaxNodes $maxNodes -InputObject $inputObject)
    }
    "list_windows" {
      $includeInvisible = [bool](Get-Prop $inputObject "includeInvisible" $false)
      $maxWindows = [int](Get-Prop $inputObject "maxWindows" 50)
      $windows = Get-NativeWindowList -IncludeInvisible $includeInvisible -MaxWindows $maxWindows -RecordObservation
      return ([ordered]@{ ok = $true; windows = @($windows.ToArray()) })
    }
    "find" {
      $query = Get-Prop $inputObject "query" ""
      $scope = Get-Prop $inputObject "scope" "active_window"
      $controlType = Get-Prop $inputObject "controlType" ""
      $maxDepth = [int](Get-Prop $inputObject "maxDepth" 8)
      $maxNodes = [int](Get-Prop $inputObject "maxNodes" 1200)
      $maxResults = [int](Get-Prop $inputObject "maxResults" 25)
      $findInput = [pscustomobject]@{
        viewMode = Get-ViewMode $inputObject "control"
        includeOffscreen = [bool](Get-Prop $inputObject "includeOffscreen" $false)
        detailLevel = "full"
        treeTimeoutMs = Get-Prop $inputObject "treeTimeoutMs" 5000
        windowTitle = Get-Prop $inputObject "windowTitle" $null
        processId = Get-Prop $inputObject "processId" $null
        nativeWindowHandle = Get-Prop $inputObject "nativeWindowHandle" $null
        activate = [bool](Get-Prop $inputObject "activate" $false)
        targetCacheMs = Get-Prop $inputObject "targetCacheMs" $null
      }
      # 快路径：条件交给 provider 过滤 + 一次缓存，不建整棵树（实测 2.4–3.7 s → 0.1–0.4 s）
      $script:FindFastError = $null
      $fast = Find-ByCondition -InputObject $findInput -Scope $scope -ControlType $controlType `
        -Query $query -MaxResults $maxResults -ViewMode $findInput.viewMode -IncludeOffscreen $findInput.includeOffscreen `
        -WithValues ([bool](Get-Prop $inputObject "withValues" $false))
      if ($null -ne $fast) { return $fast }
      $treeResult = Get-TreeResult -Scope $scope -MaxDepth $maxDepth -MaxNodes $maxNodes -InputObject $findInput
      $results = New-Object System.Collections.Generic.List[object]
      Search-Tree -Node $treeResult.tree -Query $query -ControlType $controlType -MaxResults $maxResults -Results $results
      $out = [ordered]@{ ok = $true; query = $query; results = @($results.ToArray()); scannedNodes = $treeResult.nodeCount; truncated = $treeResult.truncated }
      foreach ($key in @('durationMs','treeTimeoutMs','targetResponsive','truncationReason','warning','providerError','webContent')) {
        if ($treeResult.Contains($key)) { $out[$key] = $treeResult[$key] }
      }
      if ($results.Count -eq 0 -and $treeResult.nodeCount -lt 10) {
        $out["hint"] = "UIA tree is sparse (fewer than 10 nodes): this app may not expose an accessibility tree (game / self-drawn Tk / Qt / canvas / RDP). Use the ocr tool to locate text by pixels."
      }
      # 快路径没跑成时把原因带出来（诊断用；正常情况不发）
      if (-not [string]::IsNullOrWhiteSpace($script:FindFastError)) { $out["fastPathError"] = $script:FindFastError }
      return $out
    }
    "msaa_find" { return (Invoke-MsaaFind $inputObject) }
    "focused_info" {
      # 键盘焦点此刻落在哪个元素上（可带 processId 过滤，别把别的程序的前台输入框当成自己的）。
      # 给「先点后打」的动作做硬证据用：点有没有点到这一格，唯一靠得住的是「焦点真的进了这一格」；
      # 只看点击回执 ok 不成立 —— 2026-11-23 实测那一下点击「选中」了格子却没给键盘焦点，
      # 紧跟的 type 打进了上一个焦点所在的表头「备注」，把客户名改掉了。
      $focusEl = Invoke-Safe { [System.Windows.Automation.AutomationElement]::FocusedElement } $null
      if ($null -eq $focusEl) { return ([ordered]@{ ok = $true; element = $null; reason = "no-focus" }) }
      $focusPid = Invoke-Safe { [int]$focusEl.Current.ProcessId } 0
      $wantedPid = [int](Get-Prop $inputObject "processId" 0)
      if ($wantedPid -gt 0 -and $focusPid -gt 0 -and $focusPid -ne $wantedPid) {
        return ([ordered]@{ ok = $true; element = $null; reason = "other-process"; processId = $focusPid })
      }
      $focusDetail = Get-DetailLevel $inputObject "compact"
      return ([ordered]@{ ok = $true; element = (Convert-ElementInfo -Element $focusEl -Id $null -Depth 0 -DetailLevel $focusDetail) })
    }
    "element_info" {
      $detailLevel = Get-DetailLevel $inputObject "compact"
      $elementId = Get-Prop $inputObject "elementId" $null
      if ($null -ne $elementId) {
        $el = Resolve-Element $elementId $inputObject
        return ([ordered]@{ ok = $true; element = (Convert-ElementInfo -Element $el -Id $elementId -Depth 0 -DetailLevel $detailLevel) })
      } else {
        $x = [int](Get-Prop $inputObject "x" 0)
        $y = [int](Get-Prop $inputObject "y" 0)
        Activate-TargetIfRequested $inputObject
        $point = New-Object System.Windows.Point($x, $y)
        $nativePoint = New-Object WindowsComputerUseNative+POINT
        $nativePoint.x = $x; $nativePoint.y = $y
        $pointHwnd = [WindowsComputerUseNative]::GetAncestor([WindowsComputerUseNative]::WindowFromPoint($nativePoint), 2).ToInt64()
        $ownerWindow = $null
        foreach ($native in (Get-NativeWindowList -IncludeInvisible $true -MaxWindows 4096)) {
          if ([int64]$native.nativeWindowHandle -eq $pointHwnd) { $ownerWindow = $native; break }
        }
        if (Has-WindowTarget $inputObject) {
          $requested = Get-ObservationWindow $inputObject
          if ($pointHwnd -ne [int64]$requested.nativeWindowHandle) { throw 'Point is outside or occluded by another target window.' }
        }
        # A cold Chromium page answers hit tests with its layout pane.
        $pages = Initialize-ChromiumPages $ownerWindow @{ watch = [Diagnostics.Stopwatch]::StartNew(); budgetMs = 2000 }
        $el = [System.Windows.Automation.AutomationElement]::FromPoint($point)
        $script:ObservationOwner = $ownerWindow
        try {
          $result = [ordered]@{ ok = $true; point = [ordered]@{ x = $x; y = $y }; element = (Convert-ElementInfo -Element $el -Id $null -Depth 0 -DetailLevel $detailLevel) }
          # 2026-12-28：坐标点的**父级归属**（按需、默认关）。金蝶顶栏搜索与消息只隔十几 px：
          # FromPoint 只给最深的那层（常是**无名 Image**），有名字的控件在父级（「消息（0）」MenuItem）——
          # 点前核对得靠这条链才看得出「盲点落在一颗有名字的按钮上」。只走 ControlView 父链、最多 8 层、
          # 到 Window 止；请求里不带 ancestors 时输出与以前逐字一样。
          if ([bool](Get-Prop $inputObject "ancestors" $false) -and $null -ne $el -and $null -ne $result["element"]) {
            $chain = New-Object System.Collections.Generic.List[object]
            try {
              $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
              $node = $null
              try { $node = $walker.GetParent($el) } catch { $node = $null }
              for ($depth = 0; $depth -lt 8 -and $null -ne $node; $depth++) {
                $typeName = Get-ControlTypeName (Invoke-Safe { $node.Current.ControlType } $null)
                $nameText = ""
                try { $nameText = [string]$node.Current.Name } catch { $nameText = "" }
                $chain.Add([ordered]@{ name = $nameText; controlType = $typeName }) | Out-Null
                if ($typeName -eq "Window") { break }
                try { $node = $walker.GetParent($node) } catch { $node = $null }
              }
            } catch { }
            if ($chain.Count -gt 0) { $result["element"]["ancestors"] = $chain.ToArray() }
          }
          # 0.86.0 · D6：这个点**落在哪扇顶层窗口**（WindowFromPoint → GetAncestor(GA_ROOT)）——
          # 坐标点击的回执要能说「这一下点在了 X 窗口」，而不是只给一个 pid。
          # 不另起一次枚举：$ownerWindow 就是上面归属检查用过的那一行。
          if ($null -ne $ownerWindow) {
            # 行里的标题字段叫 name（Get-NativeWindowList 的字段名），不是 title。
            $ownerTitle = [string](Get-Prop $ownerWindow "name" "")
            $result["owner"] = [ordered]@{
              nativeWindowHandle = [int64]$ownerWindow.nativeWindowHandle
              title = $ownerTitle
              className = [string](Get-Prop $ownerWindow "className" "")
              processId = [int64]$ownerWindow.processId
            }
          }
          if ($null -ne $pages) { $result["webContent"] = $pages }
          return $result
        } finally { $script:ObservationOwner = $null }
      }
    }
    "click" {
      [void](Test-Failsafe)
      $point = Get-PointFromArgs $inputObject
      $button = Get-Prop $inputObject "button" "left"
      $dispatch = [string](Get-Prop $inputObject "dispatch" "auto")
      $result = [ordered]@{ ok = $true; action = "click"; x = $point.x; y = $point.y; button = $button; elementId = $point.elementId }

      # Homing: if this window was observed before and moved, compensate.
      if ((Has-WindowTarget $inputObject) -and ($null -eq $point.elementId)) {
        $target = Get-ObservationWindow $inputObject
        Assert-WindowIdentity $inputObject $target
        $homed = Home-Point -X $point.x -Y $point.y -Target $target
        $point.x = $homed.x
        $point.y = $homed.y
        if ($null -ne $homed.homed) { $result["homed"] = $homed.homed }
      }

      # Dispatch layering (cua-style): a left click on an element tries the
      # element itself first (BM_CLICK or a UIA pattern, in the background);
      # raw coordinates and other buttons need the system input queue
      # (foreground SendInput) unless the caller explicitly asks for
      # background PostMessage. A pattern stands for a left click only.
      $useBackground = ($dispatch -eq "background") -or (($dispatch -eq "auto") -and ($null -ne $point.elementId) -and $button -eq 'left' -and -not [bool](Get-Prop $inputObject 'activate' $false))
      if ($useBackground) {
        if ($null -ne $point.elementId -and $button -eq 'left') {
          $patternMethod = Invoke-ElementPattern $point.element
          if ($null -ne $patternMethod) {
            $result["method"] = "background:$patternMethod"
            # 明确要「后台投递」时仍然先试了元素自身（2026-12-02 · 清单 B1）：
            # 「调用返回了」不等于「界面响应了」，而这一步没有读回 —— 得让回执说清走的是哪条路、
            # 以及纯消息投递怎么做（给坐标、不给 elementId）。auto 的默认点击不加这句，免得每次点击都念一遍。
            if ($dispatch -eq "background") {
              $result["verified"] = $false
              $result["note"] = "这一步把点击直接发给了元素自己（$patternMethod）—— 不是往坐标投消息；界面没动就改用坐标 + dispatch:'background'（不给 elementId 就只发 PostMessage）"
            }
            Add-BackgroundReport $result
            return $result
          }
        }
        $hwnd = Resolve-BackgroundHwnd -Point $point -InputObject $inputObject
        if (-not ($hwnd -and $hwnd -ne 0)) {
          throw "background_unavailable: no window handle to post to. Retry with dispatch:'foreground'."
        }
        if (-not (Post-BackgroundClick -Hwnd $hwnd -X $point.x -Y $point.y -Button $button -Count 1)) {
          throw "background_unavailable: PostMessage was refused. Retry with dispatch:'foreground'."
        }
        $result["hwnd"] = [int64]$hwnd
        $result["method"] = "postmessage"
        $result["verified"] = $false
        $result["note"] = "Background click queued, delivery unverified. Chromium/Electron/UWP content may ignore PostMessage; if nothing happened, retry with dispatch:'foreground'."
        return $result
      }

      Assert-InputAllowed 'This click'
      # Real input: a target comes forward for the click and the point must
      # show it; without a target the click goes to the window at the point,
      # which it brings forward itself. Pointer and foreground are given back.
      $targeted = (Has-WindowTarget $inputObject) -or ($null -ne $point.element)
      $hwnd = if (Has-WindowTarget $inputObject) { [int64](Get-ObservationWindow $inputObject).nativeWindowHandle } elseif ($null -ne $point.element) { Get-ElementWindow $point.element } else { Get-RootWindowAt $point.x $point.y }
      $state = Start-Input -InputObject $inputObject -Hwnd $hwnd -NoActivate:(-not $targeted)
      try {
        if ($targeted) { Assert-PointOnTarget $point.x $point.y $hwnd }
        $state.moved = @{ x = $point.x; y = $point.y }
        Click-At -X $point.x -Y $point.y -Button $button -Count 1
        $result["method"] = "sendinput"
      } finally { Complete-Input $state $result }
      return $result
    }
    "double_click" {
      [void](Test-Failsafe)
      $point = Get-PointFromArgs $inputObject
      $button = Get-Prop $inputObject "button" "left"
      $dispatch = [string](Get-Prop $inputObject "dispatch" "auto")
      $result = [ordered]@{ ok = $true; action = "double_click"; x = $point.x; y = $point.y; button = $button; elementId = $point.elementId }
      if ((Has-WindowTarget $inputObject) -and ($null -eq $point.elementId)) {
        $target = Get-ObservationWindow $inputObject
        Assert-WindowIdentity $inputObject $target
        $homed = Home-Point -X $point.x -Y $point.y -Target $target
        $point.x = $homed.x
        $point.y = $homed.y
        if ($null -ne $homed.homed) { $result["homed"] = $homed.homed }
      }
      if ($dispatch -eq "background") {
        $hwnd = Resolve-BackgroundHwnd -Point $point -InputObject $inputObject
        if (-not ($hwnd -and $hwnd -ne 0)) {
          throw "background_unavailable: no window handle to post to. Retry with dispatch:'foreground'."
        }
        if (-not (Post-BackgroundClick -Hwnd $hwnd -X $point.x -Y $point.y -Button $button -Count 2)) {
          throw "background_unavailable: PostMessage was refused. Retry with dispatch:'foreground'."
        }
        $result["hwnd"] = [int64]$hwnd
        $result["method"] = "postmessage"
        $result["verified"] = $false
        $result["note"] = "Background double-click queued, delivery unverified (WM_LBUTTONDBLCLK). Retry with dispatch:'foreground' if nothing happened."
        return $result
      }
      $targeted = (Has-WindowTarget $inputObject) -or ($null -ne $point.element)
      $hwnd = if (Has-WindowTarget $inputObject) { [int64](Get-ObservationWindow $inputObject).nativeWindowHandle } elseif ($null -ne $point.element) { Get-ElementWindow $point.element } else { Get-RootWindowAt $point.x $point.y }
      $state = Start-Input -InputObject $inputObject -Hwnd $hwnd -NoActivate:(-not $targeted)
      try {
        if ($targeted) { Assert-PointOnTarget $point.x $point.y $hwnd }
        $state.moved = @{ x = $point.x; y = $point.y }
        Click-At -X $point.x -Y $point.y -Button $button -Count 2
        $result["method"] = "sendinput"
      } finally { Complete-Input $state $result }
      return $result
    }
    "move" {
      [void](Test-Failsafe)
      $point = Get-PointFromArgs $inputObject
      $result = [ordered]@{ ok = $true; action = "move"; x = $point.x; y = $point.y; elementId = $point.elementId }
      Activate-TargetIfRequested $inputObject
      if ((Has-WindowTarget $inputObject) -and ($null -eq $point.elementId)) {
        $target = Get-ObservationWindow $inputObject
        Assert-WindowIdentity $inputObject $target
        $homed = Home-Point -X $point.x -Y $point.y -Target $target
        $point.x = $homed.x
        $point.y = $homed.y
        if ($null -ne $homed.homed) { $result["homed"] = $homed.homed }
      }
      Move-ToPoint -X $point.x -Y $point.y -Humanize:([bool](Get-Prop $inputObject 'humanize' $false))
      return $result
    }
    "drag" {
      [void](Test-Failsafe)
      $path = @(Get-Prop $inputObject "path" @())
      if ($path.Count -lt 2) { throw "path must contain at least two points." }
      $button = Get-Prop $inputObject "button" "left"
      $flags = Get-ButtonFlags $button
      # Homing: shift the whole path if the target window moved since the
      # coordinates were observed.
      if (Has-WindowTarget $inputObject) {
        $target = Get-ObservationWindow $inputObject
        Assert-WindowIdentity $inputObject $target
        $homed = Home-Point -X ([int]$path[0].x) -Y ([int]$path[0].y) -Target $target
        if ($null -ne $homed.homed) {
          $dx = $homed.homed.dx
          $dy = $homed.homed.dy
          $shifted = @()
          foreach ($pt in $path) { $shifted += [pscustomobject]@{ x = [int]$pt.x + $dx; y = [int]$pt.y + $dy } }
          $path = $shifted
        }
      }
      $first = $path[0]
      $last = $path[$path.Count - 1]
      $targeted = Has-WindowTarget $inputObject
      $hwnd = if ($targeted) { [int64](Get-ObservationWindow $inputObject).nativeWindowHandle } else { Get-RootWindowAt ([int]$first.x) ([int]$first.y) }
      $result = [ordered]@{ ok = $true; action = "drag"; points = $path.Count; button = $button; homed = if ($null -ne $homed) { $homed.homed } else { $null } }
      $state = Start-Input -InputObject $inputObject -Hwnd $hwnd -NoActivate:(-not $targeted)
      try {
        if ($targeted) { Assert-PointOnTarget ([int]$first.x) ([int]$first.y) $hwnd }
        Move-ToPoint -X ([int]$first.x) -Y ([int]$first.y)
        Start-Sleep -Milliseconds 50
        $injectBefore = [WindowsComputerUseNative]::LastInputTick()
        try {
          if ([WindowsComputerUseNative]::SendMouseEvent(0, 0, [uint32]$flags[0], 0) -ne 1) { throw 'COMPUTER_USE_INPUT_UNAVAILABLE: Windows rejected mouse input.' }
          foreach ($pt in $path) {
            [void](Test-Failsafe)
            Move-ToPoint -X ([int]$pt.x) -Y ([int]$pt.y)
            Start-Sleep -Milliseconds 25
          }
          $state.moved = @{ x = [int]$last.x; y = [int]$last.y }
        } finally {
          if ([WindowsComputerUseNative]::SendMouseEvent(0, 0, [uint32]$flags[1], 0) -ne 1) { throw 'COMPUTER_USE_INPUT_UNAVAILABLE: Windows rejected mouse release.' }
        }
        Set-OwnInputMark -Before $injectBefore
      } finally { Complete-Input $state $result }
      return $result
    }
    "scroll" {
      [void](Test-Failsafe)
      $point = Get-PointFromArgs $inputObject
      $deltaY = [int](Get-Prop $inputObject "deltaY" 480)
      $deltaX = [int](Get-Prop $inputObject "deltaX" 0)
      if ((Has-WindowTarget $inputObject) -and ($null -eq $point.elementId)) {
        $target = Get-ObservationWindow $inputObject
        Assert-WindowIdentity $inputObject $target
        $homed = Home-Point -X $point.x -Y $point.y -Target $target
        $point.x = $homed.x
        $point.y = $homed.y
      }
      $result = [ordered]@{ ok = $true; action = "scroll"; x = $point.x; y = $point.y; deltaX = $deltaX; deltaY = $deltaY; elementId = $point.elementId; homed = if ($null -ne $homed) { $homed.homed } else { $null } }
      # An element scrolls in the background first (Invoke-ElementScroll); the
      # wheel at its center, with real input, is the fallback.
      if (($deltaY -ne 0 -or $deltaX -ne 0) -and $null -ne $point.element -and -not [bool](Get-Prop $inputObject 'activate' $false)) {
        $scrolled = Invoke-ElementScroll $point.element $deltaX $deltaY
        if ($null -ne $scrolled) {
          foreach ($key in $scrolled.Keys) { $result[$key] = $scrolled[$key] }
          Add-BackgroundReport $result
          return $result
        }
        Assert-InputAllowed 'Scrolling this element'
      }
      if ($deltaY -ne 0 -or $deltaX -ne 0) {
        $targeted = (Has-WindowTarget $inputObject) -or ($null -ne $point.element)
        $hwnd = if (Has-WindowTarget $inputObject) { [int64](Get-ObservationWindow $inputObject).nativeWindowHandle } elseif ($null -ne $point.element) { Get-ElementWindow $point.element } else { Get-RootWindowAt $point.x $point.y }
        $state = Start-Input -InputObject $inputObject -Hwnd $hwnd -NoActivate:(-not $targeted)
        try {
          if ($targeted) { Assert-PointOnTarget $point.x $point.y $hwnd }
          $state.moved = @{ x = $point.x; y = $point.y }
          Move-ToPoint -X $point.x -Y $point.y
          Start-Sleep -Milliseconds 30
          [void](Test-Failsafe)
          $injectBefore = [WindowsComputerUseNative]::LastInputTick()
          $wheelOk = $true
          if ([bool](Get-Prop $inputObject 'pageKeys' $false)) {
            $wheelOk = $false
          } elseif ($deltaY -ne 0) {
            if ([WindowsComputerUseNative]::SendMouseEvent(0, 0, [uint32][WindowsComputerUseNative]::MOUSEEVENTF_WHEEL, (-1 * $deltaY)) -ne 1) { $wheelOk = $false }
          }
          if ($wheelOk -and $deltaX -ne 0) {
            if ([WindowsComputerUseNative]::SendMouseEvent(0, 0, [uint32][WindowsComputerUseNative]::MOUSEEVENTF_HWHEEL, $deltaX) -ne 1) { $wheelOk = $false }
          }
          if ($wheelOk) {
            $result['method'] = 'wheel'
          } elseif ($deltaY -ne 0) {
            # The wheel was refused (or page keys were asked for): a Chromium page
            # still honors the page keys, at the cost of the foreground. Say both.
            $pages = Invoke-PageKeyScroll -Hwnd $hwnd -DeltaY $deltaY
            $result['method'] = 'pagekeys'
            $result['pages'] = $pages
            $result['note'] = "Windows did not take the wheel: target focused, $pages PageDown/PageUp sent instead (foreground taken; check with see before scrolling again)."
          } else {
            throw 'COMPUTER_USE_INPUT_UNAVAILABLE: Windows rejected scroll input.'
          }
          Set-OwnInputMark -Before $injectBefore
          # Give the window a moment to paint the new position.
          Start-Sleep -Milliseconds 60
        } finally { Complete-Input $state $result }
      }
      return $result
    }
    "type_text" {
      [void](Test-Failsafe)
      $method = [string](Get-Prop $inputObject "method" "auto")
      $text = [string](Get-Prop $inputObject "text" "")
      if ([string]::IsNullOrWhiteSpace($text)) { throw "text is required." }

      # 0.29.0 · D 凭据防线：先看「要打进去的那个框」是不是只有人能填（密码框 / 验证码）。
      #   · 模型给的是明文（没有 allowPassword）：一律**不打**，回 HANDOVER_REQUIRED 让人接手 ——
      #     密码进过模型提示词 / 回执 / 日志的那一刻就已经泄露了，不能再补。
      #   · 宿主从本机凭据库取到值（allowPassword:true）才允许往密码框里打；打的也不是模型给的明文。
      #   这里用「窗口里的焦点控件」判断：engine.type 在调后端之前已经把目标元素 SetFocus 过，
      #   所以焦点控件就是那个框（windowId 目标时是用户正在用的框，判断同样成立）。
      $allowPassword = [bool](Get-Prop $inputObject "allowPassword" $false)
      $secretName = [string](Get-Prop $inputObject "secretName" "")
      $guard = $null
      if (Has-WindowTarget $inputObject) {
        # Get-FocusedTextControlInWindow 要的是 UIA 元素（AutomationElement），不是窗口描述对象 ——
        # 这里必须走 Resolve-TargetWindow（返回元素）；拿错了会报「参数 Window 无法转换」。
        try {
          $guardWindow = Resolve-TargetWindow $inputObject
          $guard = Get-CredentialGuard (Get-FocusedTextControlInWindow $guardWindow)
        } catch {
          $guard = $null # 窗口这层解析不出来时，守卫不误伤（后面的动作会自己报窗口错）
        }
      }
      $passwordField = ($null -ne $guard -and $guard.reason -eq 'password')
      if ($null -ne $guard -and -not ($allowPassword -and $passwordField)) {
        $msg = if ($passwordField) {
          "HANDOVER_REQUIRED: 目标框是密码框（" + $guard.detail + "）。密码不该经过模型 —— 交给人填，或改用 secret"
        } else {
          "HANDOVER_REQUIRED: " + $guard.detail + "，这一步要人来做"
        }
        return ([ordered]@{
          ok = $false
          code = "HANDOVER_REQUIRED"
          reason = $guard.reason
          error = $msg
          detail = $guard.detail
          control = $guard.label
          secretName = $secretName
        })
      }

      # auto (default): a Win32 edit with the focus in the window the text goes
      # to takes it in the background (Set-FocusedEditText); any other control
      # gets a clipboard paste, with that window borrowed for it.
      if ($method -eq 'auto') {
        # activate:true asks for the window in front, which real input gives.
        if ((Get-Prop $inputObject 'focusMode' 'preserve') -ne 'main' -and -not [bool](Get-Prop $inputObject 'activate' $false)) {
          if (Has-WindowTarget $inputObject) { Assert-WindowIdentity $inputObject (Get-ObservationWindow $inputObject) }
          $window = Resolve-InputWindow $inputObject
          $typed = Set-FocusedEditText $window $text -Clear ([bool](Get-Prop $inputObject 'clear' $false))
          if ($null -ne $typed) {
            $script:InputWindow = @{ series = $script:WcuSeries; hwnd = [int64]$window; at = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() }
            # Typed when the field grew by the text, or (in place of a selection)
            # now holds it. exact = 框里**只有**这一串（替换语义下这才是「写对了」）。
            $value = Get-ValueText (Invoke-Safe { [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$typed.hwnd) } $null)
            $exact = ($null -ne $value -and $value -eq $text)
            $verified = $exact -or $typed.grew -eq $text.Length -or ($null -ne $value -and $value.Contains($text))
            $result = [ordered]@{ ok = $true; action = "type_text"; length = $text.Length; method = "background:EM_REPLACESEL"; verified = $verified; exact = $exact }
            if ($passwordField) { $result["passwordField"] = $true }
            if ($null -ne $value) { $result["verifyValue"] = if ($value.Length -gt 200) { $value.Substring(0, 200) + "..." } else { $value } }
            if (-not $verified) { $result["note"] = "The field's length changed by $($typed.grew), not by the length of the text: it may limit its length or drop some characters. Check the field." }
            return $result
          }
        }
        Assert-InputAllowed 'Typing into this control'
        $method = 'clipboard'
      }

      # Background path: post WM_CHAR straight into the target window's
      # message queue — no clipboard, no foreground, no system input queue.
      if ($method -eq "background") {
        if (-not (Has-WindowTarget $inputObject)) {
          throw "method:'background' requires a window target (windowTitle / processId / nativeWindowHandle)."
        }
        $hwnd = Resolve-BackgroundTextHwnd -InputObject $inputObject
        $ok = Post-BackgroundText -Hwnd $hwnd -Text $text
        if (-not $ok) { throw "background_unavailable: some WM_CHAR messages were refused. Retry with method:'clipboard'." }
        return ([ordered]@{ ok = $true; action = "type_text"; length = $text.Length; method = "postmessage-wmchar"; hwnd = [int64]$hwnd; verified = $false; note = "Background text queued, delivery unverified; controls that reject WM_CHAR (some custom UIs) need method:'clipboard'." })
      }

      # Foreground path (clipboard or sendinput): the target must be
      # foreground + focused. sendinput synthesizes Unicode key events
      # (KEYEVENTF_UNICODE) — no clipboard touched, so it also types into
      # password fields and other controls that reject paste. The window the
      # text goes to comes forward for it and gives the foreground back after.
      $focusedControl = $null
      $target = $null
      if (Has-WindowTarget $inputObject) {
        $target = Get-ObservationWindow $inputObject
        Assert-WindowIdentity $inputObject $target
      }
      $result = [ordered]@{ ok = $true; action = "type_text"; length = $text.Length; focusedControl = $null }
      if ($passwordField) { $result["passwordField"] = $true }
      $state = Start-Input -InputObject $inputObject -Hwnd (Resolve-InputWindow $inputObject)
      try {
        if ($null -ne $target -and (Get-Prop $inputObject 'focusMode' 'preserve') -eq 'main') {
          $uiaTarget = Resolve-TargetWindow $inputObject
          $focusedControl = Focus-TextControl $uiaTarget
          if ($null -eq $focusedControl) { throw 'Could not focus the requested main text control; no text sent.' }
          $result["focusedControl"] = $focusedControl
        }
        Assert-InFront $state
        if ($method -eq "sendinput") {
          $injectBefore = [WindowsComputerUseNative]::LastInputTick()
          $ok = [bool][WindowsComputerUseNative]::SendUnicodeText($text)
          if (-not $ok) { throw "method:'sendinput' dropped some key events (input queue full). Retry, or use method:'clipboard'." }
          Set-OwnInputMark -Before $injectBefore
          $result["method"] = "sendinput-unicode"
          $result["note"] = "Synthesized Unicode key events; target was foreground + focused. Works on password fields (no paste)."
        } else {
          $restore = [bool](Get-Prop $inputObject "restoreClipboard" $true)
          Type-Text -Text $text -RestoreClipboard $restore
          $result["restoreClipboard"] = $restore
          $result["method"] = "clipboard-paste"
        }
        # Closed-loop verification: read back the value of the control we typed
        # into, so the model gets evidence instead of a blind "ok". It has to run
        # BEFORE Complete-Input hands the foreground back, otherwise the focused
        # control belongs to the other app. Password fields hide their value, so
        # only they are exempt; without this a sendinput run that silently
        # dropped characters looks like a success (measured 2026-11-12: WinUI
        # Notepad kept 2 of 6 characters).
        if ($null -ne $target) {
          $verifyWindow = if ($null -ne $uiaTarget) { $uiaTarget } else { Resolve-TargetWindow $inputObject }
          $verify = if ($null -ne $focusedControl) { Get-BestTextControl $verifyWindow } else { Get-FocusedTextControlInWindow $verifyWindow }
          if ($null -ne $verify) {
            $isPassword = Invoke-Safe { [bool]$verify.Current.IsPassword } $false
            if ($isPassword) {
              $prevNote = if ($result.Contains("note") -and $result["note"]) { [string]$result["note"] + " " } else { "" }
              $result["note"] = $prevNote + "Readback skipped: the control reports IsPassword, so its value is not exposed."
            } else {
              $val = Get-ValueText $verify
              if ($null -ne $val) { $result["verifyValue"] = if ($val.Length -gt 200) { $val.Substring(0, 200) + "..." } else { $val } }
            }
          }
        }
      } finally { Complete-Input $state $result }
      return $result
    }
    "keypress" {
      [void](Test-Failsafe)
      $dispatch = [string](Get-Prop $inputObject "dispatch" "foreground")
      $keys = @(Get-Prop $inputObject "keys" @())
      if (Has-WindowTarget $inputObject) {
        $ktarget = Get-ObservationWindow $inputObject
        Assert-WindowIdentity $inputObject $ktarget
      }
      if ($dispatch -eq "background") {
        # Only a single printable character can be posted as WM_CHAR. Chords
        # and functional keys need the system input queue — say so honestly
        # instead of pretending (cua's background_unavailable pattern).
        if ($keys.Count -ne 1) {
          throw "background_unavailable: key chords and functional keys need the system input queue. Use dispatch:'foreground'."
        }
        $ch = [string]$keys[0]
        if ($ch.Length -ne 1) {
          throw "background_unavailable: only a single character can be posted in background. Use dispatch:'foreground' for functional keys."
        }
        if (-not (Has-WindowTarget $inputObject)) {
          throw "background dispatch requires a window target (windowTitle / processId / nativeWindowHandle)."
        }
        $hwnd = Resolve-TargetHwnd $inputObject
        if (-not ($hwnd -and $hwnd -ne 0)) { throw "No window handle found for the target." }
        Assert-TargetHwndPrivilegeAllowed -Hwnd $hwnd -What 'This key'
        $ok = [WindowsComputerUseNative]::PostMessageW([IntPtr]$hwnd, [WindowsComputerUseNative]::WM_CHAR, [IntPtr][int][char]$ch, [IntPtr]1)
        if (-not $ok) { throw "background_unavailable: WM_CHAR was refused. Use dispatch:'foreground'." }
        return ([ordered]@{ ok = $true; action = "keypress"; keys = $keys; method = "postmessage-wmchar"; verified = $false; note = "Background key queued, delivery unverified." })
      }
      $chord = Convert-KeyChord -Keys $keys
      $result = [ordered]@{ ok = $true; action = "keypress"; keys = $keys; sendKeys = $chord; method = "sendkeys" }
      $state = Start-Input -InputObject $inputObject -Hwnd (Resolve-InputWindow $inputObject)
      try {
        [void](Test-Failsafe)
        Assert-InFront $state
        $injectBefore = [WindowsComputerUseNative]::LastInputTick()
        [System.Windows.Forms.SendKeys]::SendWait($chord)
        Set-OwnInputMark -Before $injectBefore
      } finally { Complete-Input $state $result }
      return $result
    }
    "focus" {
      $elementId = [string](Get-Prop $inputObject "elementId" "")
      $el = Resolve-Element $elementId $inputObject
      [void](Test-Failsafe)
      # Keyboard focus brings the element's window forward; it is given back,
      # and typing without a target goes to this window again.
      $result = [ordered]@{ ok = $true; action = "focus"; elementId = $elementId }
      $state = Start-Input -InputObject $inputObject -Hwnd (Get-ElementWindow $el) -NoActivate
      try { $el.SetFocus() } finally { Complete-Input $state $result }
      return $result
    }
    "invoke" {
      $elementId = [string](Get-Prop $inputObject "elementId" "")
      $fallback = [bool](Get-Prop $inputObject "fallbackClick" $true)
      $kind = [string](Get-Prop $inputObject "action" "default")
      $el = Resolve-Element $elementId $inputObject
      if ($kind -ne 'default') {
        $result = [ordered]@{ ok = $true; action = "invoke"; elementId = $elementId; elementAction = $kind; method = (Invoke-ElementAction $el $kind) }
        Add-BackgroundReport $result
        return $result
      }
      $method = Invoke-ElementPattern $el
      $result = [ordered]@{ ok = $true; action = "invoke"; elementId = $elementId; method = $method }
      Add-BackgroundReport $result
      if ($null -eq $method -and $fallback) {
        $rect = Convert-Rect (Invoke-Safe { $el.Current.BoundingRectangle } $null)
        if ($null -eq $rect) { throw "Element has no invokable pattern and no bounding box for fallback click." }
        Assert-InputAllowed 'This element has no invokable pattern; its fallback click'
        $hwnd = Get-ElementWindow $el
        $state = Start-Input -InputObject $inputObject -Hwnd $hwnd
        try {
          Assert-PointOnTarget $rect.centerX $rect.centerY $hwnd
          $state.moved = @{ x = $rect.centerX; y = $rect.centerY }
          Click-At -X $rect.centerX -Y $rect.centerY -Button "left" -Count 1
          $result["method"] = "ClickFallback"
        } finally { Complete-Input $state $result }
        return $result
      }
      if ($null -eq $method) { throw "Element has no supported invokable pattern." }
      return $result
    }
    "set_value" {
      $elementId = [string](Get-Prop $inputObject "elementId" "")
      $value = [string](Get-Prop $inputObject "value" "")
      $fallback = [bool](Get-Prop $inputObject "fallbackType" $true)
      $restore = [bool](Get-Prop $inputObject "restoreClipboard" $true)
      $el = Resolve-Element $elementId $inputObject
      $method = Set-ElementValue $el -Value $value
      $result = [ordered]@{ ok = $true; action = "set_value"; elementId = $elementId; method = $method; length = $value.Length }
      Add-BackgroundReport $result
      if ($null -eq $method -and $fallback) {
        Assert-InputAllowed 'This element has no ValuePattern; typing into it'
        [void](Test-Failsafe)
        $hwnd = Get-ElementWindow $el
        $state = Start-Input -InputObject $inputObject -Hwnd $hwnd
        try {
          $el.SetFocus()
          # Keys go to the window in front: never send them elsewhere.
          $front = [WindowsComputerUseNative]::GetForegroundWindow().ToInt64()
          if ($hwnd -and (Get-WindowProcessId $front) -ne (Get-WindowProcessId $hwnd)) { throw "The element's window is not in front after focusing it, so no text was sent." }
          $injectBefore = [WindowsComputerUseNative]::LastInputTick()
          [System.Windows.Forms.SendKeys]::SendWait("^a")
          Set-OwnInputMark -Before $injectBefore
          Type-Text -Text $value -RestoreClipboard $restore
          $result["method"] = "FocusSelectAllTypeFallback"
        } finally { Complete-Input $state $result }
        return $result
      }
      if ($null -eq $method) { throw "Element has no ValuePattern and fallbackType is false." }
      return $result
    }
    # 2026-12-14：元素动作清单。只读地问「这个控件能做什么、现在什么状态」——
    # 让调用方在动手之前就知道该用 invoke 还是 toggle/select/expand/setValue，
    # 而不是先点一下看看（复选框被点掉、树节点被收起来才发现）。
    "element_actions" {
      $elementId = [string](Get-Prop $inputObject "elementId" "")
      if (-not $elementId) { throw 'BAD_ARGS: element_actions needs elementId (find / element_at / msaa return one). It never guesses an element.' }
      $el = Resolve-Element $elementId $inputObject
      $report = Get-ElementActionReport $el $elementId
      Add-BackgroundReport $report
      return $report
    }
    # 2026-12-14：按名字执行一个 pattern 动作。只试指定的那一个 —— 不按优先级猜、
    # 不退回点击、不打字；做完把状态读回来，changed 说「真的动了没有」。
    "element_action" {
      $elementId = [string](Get-Prop $inputObject "elementId" "")
      if (-not $elementId) { throw 'BAD_ARGS: element_action needs elementId (find / element_at / msaa return one).' }
      $kind = ([string](Get-Prop $inputObject "pattern" "")).Trim()
      if (-not $kind) { throw 'BAD_ARGS: element_action needs pattern = invoke / toggle / select / expand / collapse / scrollIntoView / setValue / selectText.' }
      $value = [string](Get-Prop $inputObject "value" "")
      $force = [bool](Get-Prop $inputObject "force" $false)
      $prefix = [string](Get-Prop $inputObject "prefix" "")
      $suffix = [string](Get-Prop $inputObject "suffix" "")
      $el = Resolve-Element $elementId $inputObject
      $result = Invoke-ElementNamedAction -Element $el -Kind $kind -Value $value -Force $force -Prefix $prefix -Suffix $suffix
      $result['elementId'] = $elementId
      Add-BackgroundReport $result
      return $result
    }
    "activate_window" {
      if (-not (Has-WindowTarget $inputObject)) { throw "Provide windowTitle, processId, or nativeWindowHandle." }
      $window = Get-ObservationWindow $inputObject
      $responsive = Get-WindowResponsive $window
      $result = [ordered]@{ok=$true; action="activate_window"; activated=$false; window=$window; targetResponsive=$responsive}
      if (-not $responsive) {
        $result["warning"] = "The target window is unresponsive; activation was skipped. Do not retry tree or input calls until the target recovers."
        return $result
      }
      $result.activated = [bool](Set-WindowForeground $window)
      Update-WindowCache $window
      Update-WindowIdentity $inputObject $window
      # Kept in front by request; typing without a target goes here too.
      if ($result.activated) { $script:InputWindow = @{ series = $script:WcuSeries; hwnd = [int64]$window.nativeWindowHandle; at = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() } }
      if (-not $result.activated) {
        $result["targetResponsive"] = Get-WindowResponsive $window
        $fgDiag = $script:LastForegroundDiag
        if ($fgDiag) { $result["foreground"] = $fgDiag }
        $fgWhy = if ($fgDiag -and $fgDiag.isNull) { 'no foreground window' } else { 'Windows foreground lock' }
        $fgText = Format-ForegroundDiagnostic $fgDiag
        $result["warning"] = if ($result.targetResponsive) { "The window could not be brought to the foreground ($fgWhy). $fgText" } else { "The target window became unresponsive; avoid repeated activation, tree or input calls." }
      }
      return $result
    }
    "focused_element" {
      # 0.41.0 演示录制器：一拍「现在人的手在哪儿」。**纯只读** —— 不点、不激活、不动前台，
      # 每 350 ms 调一次也不会搅乱人正在做的事。
      #
      # 为什么不能只看 FocusedElement：按钮 / 菜单 / 列表项**大多数不抢键盘焦点**，
      # 人点它们时焦点还停在上一个输入框 —— 只读焦点会把这类点击全漏掉。
      # 所以鼠标的两个位一起给回去：
      #   高位（0x8000）= 现在还按着（拖拽、按住不放）；
      #   低位（0x0001）= **上次问过之后**按下过（350 ms 一拍会漏掉 100 ms 的快点，靠它兜住）。
      # 低位读一次就清零（语义本身是「自上次调用以来」），所以别在别处重复调这两个键。
      #
      # hit-test 不在这里做：每个采样点都 FromPoint + 序列化太贵，由调用方在「真有点击」时
      # 用 element_info(x,y) 补一次名字。
      $cursor = New-Object WindowsComputerUseNative+POINT
      [void][WindowsComputerUseNative]::GetCursorPos([ref]$cursor)
      $leftRaw = [WindowsComputerUseNative]::GetAsyncKeyState(0x01)
      $rightRaw = [WindowsComputerUseNative]::GetAsyncKeyState(0x02)
      $out = [ordered]@{
        ok = $true
        at = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
        cursor = [ordered]@{ x = $cursor.x; y = $cursor.y }
        mouse = [ordered]@{
          left = (($leftRaw -band 0x8000) -ne 0)
          right = (($rightRaw -band 0x8000) -ne 0)
          leftEdge = (($leftRaw -band 0x0001) -ne 0)
          rightEdge = (($rightRaw -band 0x0001) -ne 0)
        }
        foreground = $null
        focused = $null
      }

      $fg = [WindowsComputerUseNative]::GetForegroundWindow().ToInt64()
      if ($fg) {
        $fgInfo = Invoke-Safe { Get-WindowInfoFromHwnd $fg } $null
        if ($null -ne $fgInfo) {
          $out["foreground"] = [ordered]@{
            nativeWindowHandle = $fg
            title = [string]$fgInfo.name
            processId = $fgInfo.processId
            className = [string]$fgInfo.className
          }
        }
      }

      $el = Invoke-Safe { [System.Windows.Automation.AutomationElement]::FocusedElement } $null
      if ($null -ne $el) {
        $controlType = Invoke-Safe { $el.Current.ControlType } $null
        # 密码框：ValuePattern.IsPassword（UIA 的正式口径）。读不到就当不是 —— 假阴性代价小，
        # 假阳性会把普通输入框也当成密码停下来问人，那才烦。
        $isPassword = $false
        $value = $null
        try {
          $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
          if ($null -ne $vp) {
            $isPassword = [bool]$vp.Current.IsPassword
            if (-not $isPassword) { $value = [string]$vp.Current.Value }
          }
        } catch { $value = $null }
        $out["focused"] = [ordered]@{
          name = [string](Invoke-Safe { $el.Current.Name } "")
          controlType = Get-ControlTypeName $controlType
          controlTypeId = (Invoke-Safe { [int]$controlType.Id } 0)
          automationId = [string](Invoke-Safe { $el.Current.AutomationId } "")
          className = [string](Invoke-Safe { $el.Current.ClassName } "")
          value = $value
          isPassword = $isPassword
          rect = (Convert-Rect (Invoke-Safe { $el.Current.BoundingRectangle } $null))
          nativeWindowHandle = (Invoke-Safe { Get-ElementWindow $el } 0)
        }
      }
      return $out
    }
    "cursor_pos" {
      $p = New-Object WindowsComputerUseNative+POINT
      [void][WindowsComputerUseNative]::GetCursorPos([ref]$p)
      return ([ordered]@{ ok = $true; x = $p.x; y = $p.y })
    }
    "screen_info" {
      # 坐标基准的唯一真源：**物理像素**。
      #
      # ⚠ 0.27.3 修：**只有「指标被虚拟化」时才乘 scale**（2026-11-14 实测的双重缩放）。
      # 旧写法无条件 physical = GetSystemMetrics * dpi/96，前提是「本进程 DPI-unaware」。
      # 但 Load-Assemblies 在载 Any GDI 之前就调了 Set-DpiAware（Per-Monitor V2），
      # 所以 GetSystemMetrics 给的**已经是物理像素**；再乘一次 1.5 就报出 3240x2160，
      # 而同一份回报里 desktopRect / gdiVirtualScreen / metrics 都是 2160x1440 —— 自己打自己。
      # 后果实测（2026-11-14，P1-2 首跑偶发 outside-change）：see 的坐标系被放大 1.5 倍，
      # 变化区算成窗口 864x992 的 1.5 倍 (81,72,1296,1488)；一旦挑中的是屏幕右下角托盘
      # 那块互不相关的小变化，就放大成 (2430,2100)，落在真实屏幕之外 → 命中框永不相交。
      #
      # 判据：拿 UIA 桌面矩形（RootElement.BoundingRectangle，**永远物理像素**）当裁判 ——
      #   指标 ≈ desktopRect → 指标已是物理像素，直接用（dpi 只作披露）；
      #   指标 ≈ desktopRect / scale → 真被虚拟化了，才乘回去；
      #   两者都没有（锁屏/无桌面）→ 退回旧口径并 disclosure。
      $p = New-Object WindowsComputerUseNative+POINT
      [void][WindowsComputerUseNative]::GetCursorPos([ref]$p)
      $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
      $dpi = 96
      try { $dpi = [int][WindowsComputerUseNative]::GetDpiForSystem() } catch { $dpi = 96 }
      if ($dpi -le 0) { $dpi = 96 }
      $scale = [double]$dpi / 96.0
      $cx = [WindowsComputerUseNative]::GetSystemMetrics(78)
      $cy = [WindowsComputerUseNative]::GetSystemMetrics(79)
      $desktop = $null
      try {
        # 桌面根元素在 PowerShell 里是 AutomationElement.RootElement（Automation 那个静态类只造条件）
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        if ($null -ne $root) {
          $rb = $root.Current.BoundingRectangle
          if (-not $rb.IsEmpty) {
            $desktop = [ordered]@{ x = [int]$rb.X; y = [int]$rb.Y; w = [int]$rb.Width; h = [int]$rb.Height }
          }
        }
      } catch { $desktop = $null }
      # 指标 → 物理像素：只在「指标确实被虚拟化」时才乘 scale（见上面 0.27.3 那段为什么）
      $pw = $cx
      $ph = $cy
      $via = 'uia-dpi'
      if ($null -ne $desktop -and $desktop.w -gt 0 -and $desktop.h -gt 0) {
        $tol = [Math]::Max(8, [Math]::Round($desktop.w * 0.02))
        $dh = [Math]::Abs($desktop.h - $cy)
        if ([Math]::Abs($desktop.w - $cx) -le $tol -and $dh -le $tol) {
          # 指标已是物理像素（本进程 DPI-aware）→ 直接用，别再乘
          $pw = $cx
          $ph = $cy
        } else {
          $scaledW = [int][Math]::Round($cx * $scale)
          $scaledH = [int][Math]::Round($cy * $scale)
          if ([Math]::Abs($desktop.w - $scaledW) -le $tol -and [Math]::Abs($desktop.h - $scaledH) -le $tol) {
            # 指标被虚拟化了 → 乘回物理像素（旧口径，这次是对的）
            $pw = $scaledW
            $ph = $scaledH
            $via = 'uia-dpi-virtualized'
          } else {
            # 两个都对不上：不猜，报指标本身并 disclose
            $pw = $cx
            $ph = $cy
            $via = 'uia-metrics-unverified'
          }
        }
      } elseif ($scale -ne 1.0) {
        # 没有 UIA 桌面矩形可当裁判（锁屏 / 无桌面）：退回旧口径并披露是猜的
        $pw = [int][Math]::Round($cx * $scale)
        $ph = [int][Math]::Round($cy * $scale)
        $via = 'uia-dpi-scaled-no-desktop'
      }
      return ([ordered]@{
        ok = $true
        physical = [ordered]@{ w = $pw; h = $ph; dpi = $dpi; scale = [Math]::Round($scale, 3); via = $via }
        metrics = [ordered]@{
          xVirtualScreen = [WindowsComputerUseNative]::GetSystemMetrics(76)
          yVirtualScreen = [WindowsComputerUseNative]::GetSystemMetrics(77)
          cxVirtualScreen = $cx
          cyVirtualScreen = $cy
          primary = [ordered]@{ w = [WindowsComputerUseNative]::GetSystemMetrics(0); h = [WindowsComputerUseNative]::GetSystemMetrics(1) }
        }
        gdiVirtualScreen = [ordered]@{ x = $vs.Left; y = $vs.Top; width = $vs.Width; height = $vs.Height }
        desktopRect = $desktop
        cursor = [ordered]@{ x = $p.x; y = $p.y }
      })
    }
    "wait_for" {
      $condition = [string](Get-Prop $inputObject 'condition' 'window')
      $query = [string](Get-Prop $inputObject 'query' '')
      if ($condition -eq 'window' -and -not (Has-WindowTarget $inputObject)) { throw 'Window wait requires a window target.' }
      if ($condition -in @('text', 'element') -and [string]::IsNullOrWhiteSpace($query)) { throw 'Text/element wait requires query.' }
      $appear = [bool](Get-Prop $inputObject 'appear' $true)
      $timeoutMs = [int](Get-Prop $inputObject 'timeoutMs' 5000)
      $intervalMs = [int](Get-Prop $inputObject 'intervalMs' 250)

      if ($condition -eq 'window') {
        # Event-driven: a window SHOW/NAMECHANGE wakes the wait within ~1 frame;
        # a 450 ms full enumeration is the fallback for missed notifications.
        $r = Wait-TargetWindow -InputObject $inputObject -TimeoutMs $timeoutMs -Appear $appear
        return ([ordered]@{
          ok=$true; action='wait_for'; condition=$condition; found=([bool]($null -ne $r.window))
          conclusive=$true; timedOut=(-not $r.hit); waitedMs=[int]$r.waitedMs
          window=$r.window; events=[int]$r.events; pollCount=[int]$r.polls; eventDriven=[bool]$r.eventDriven
          verification=if ($r.hit) {'observed'} else {'unconfirmed'}
        })
      }

      if ($condition -eq 'idle') {
        # Wait until the target's UI stops changing: replaces the fixed
        # Start-Sleep(700) style waits that both overshoot and undershoot.
        $quietMs = [int](Get-Prop $inputObject 'quietMs' 120)
        if ($quietMs -lt 16) { $quietMs = 16 }
        $r = Wait-UiIdle -InputObject $inputObject -QuietMs $quietMs -TimeoutMs $timeoutMs
        return ([ordered]@{
          ok=$true; action='wait_for'; condition='idle'; found=[bool]$r.settled
          conclusive=[bool]$r.settled; timedOut=[bool]$r.timedOut; waitedMs=[int]$r.waitedMs
          quietMs=$quietMs; events=[int]$r.events; eventDriven=[bool]$r.eventDriven
          verification=if ($r.settled) {'settled'} else {'unconfirmed'}
        })
      }

      # text / element: the judgement is still OCR / FindAll. Events only decide
      # when another check is worth its cost, so a quiet UI stops burning OCR
      # passes and a change is re-checked within ~60 ms.
      $watch = [Diagnostics.Stopwatch]::StartNew()
      $capture = Start-WinEventCapture $inputObject
      $checks = 0
      try {
        $mark = if ($capture) { [long][WcuWinEvents]::Seq } else { [long]0 }
        while ($true) {
          $found = $false
          $conclusive = $true
          if ($condition -eq 'text') {
            $observationArgs = [pscustomobject]@{scope=(Get-Prop $inputObject 'scope' 'active_window');windowTitle=(Get-Prop $inputObject 'windowTitle' $null);processId=(Get-Prop $inputObject 'processId' $null);nativeWindowHandle=(Get-Prop $inputObject 'nativeWindowHandle' $null);query=$query;resolveControl=$false;activate=$false;_wcuSeries=$script:WcuSeries}
            $observation = Invoke-Action 'ocr' $observationArgs
            $found = $observation.matched.Count -gt 0
            $conclusive = -not [bool]$observation.occludedPossible
          } else {
            $budget = [Math]::Max(100, [Math]::Min([int](Get-Prop $inputObject 'treeTimeoutMs' 1000), $timeoutMs - [int]$watch.ElapsedMilliseconds))
            $observationArgs = [pscustomobject]@{scope=(Get-Prop $inputObject 'scope' 'active_window');windowTitle=(Get-Prop $inputObject 'windowTitle' $null);processId=(Get-Prop $inputObject 'processId' $null);nativeWindowHandle=(Get-Prop $inputObject 'nativeWindowHandle' $null);query=$query;controlType=(Get-Prop $inputObject 'controlType' '');viewMode=(Get-Prop $inputObject 'viewMode' 'control');includeOffscreen=(Get-Prop $inputObject 'includeOffscreen' $false);treeTimeoutMs=$budget;maxDepth=(Get-Prop $inputObject 'maxDepth' 8);maxNodes=(Get-Prop $inputObject 'maxNodes' 1200);maxResults=1;_wcuSeries=$script:WcuSeries}
            $observation = Invoke-Action 'find' $observationArgs
            $found = $observation.results.Count -gt 0
            $conclusive = -not $observation.truncated
          }
          $checks++
          $hit = if ($appear) { $found -and ($condition -ne 'text' -or $conclusive) } else { -not $found -and $conclusive }
          if ($hit -or $watch.ElapsedMilliseconds -ge $timeoutMs) {
            return ([ordered]@{ok=$true;action='wait_for';condition=$condition;found=$found;conclusive=$conclusive;timedOut=(-not $hit);waitedMs=[int]$watch.ElapsedMilliseconds;checks=$checks;eventDriven=$capture;verification=if ($hit) {'observed'} else {'unconfirmed'}})
          }
          $remaining = $timeoutMs - [int]$watch.ElapsedMilliseconds
          if ($remaining -le 0) { continue }
          $pause = [Math]::Min($intervalMs, [Math]::Max(1, $remaining))
          if ($capture) {
            [void](Wait-ForChange -Ms $pause -SinceSeq $mark)
            $mark = [long][WcuWinEvents]::Seq
          } else {
            Start-Sleep -Milliseconds $pause
          }
        }
      } finally {
        if ($capture) { Stop-WinEventCapture }
      }
    }
    "win_event_probe" {
      # Diagnostics for the event-driven waits: install the hook, pump for
      # durationMs, report every distinct (type, hwnd, idObject) event.
      $ms = [int](Get-Prop $inputObject 'durationMs' 800)
      $procId = [int](Get-Prop $inputObject 'processId' 0)
      if (-not $procId -and (Has-WindowTarget $inputObject)) {
        try { $info = Get-ObservationWindow $inputObject; if ($null -ne $info) { $procId = [int]$info.processId } } catch { }
      }
      $ok = $false
      try { $ok = [WcuWinEvents]::Start([uint32]$procId) } catch { $ok = $false }
      $watch = [Diagnostics.Stopwatch]::StartNew()
      $list = New-Object System.Collections.Generic.List[object]
      $seen = @{}
      try {
        $mark = [long][WcuWinEvents]::Seq
        while ($watch.ElapsedMilliseconds -lt $ms) {
          [void][WcuWinEvents]::Pump([Math]::Min(25, $ms - [int]$watch.ElapsedMilliseconds))
          foreach ($evt in [WcuWinEvents]::Since($mark, 256)) {
            $mark = [long]$evt.Seq
            $key = "$($evt.EventType)|$($evt.Hwnd)|$($evt.IdObject)"
            if (-not $seen.ContainsKey($key)) {
              $seen[$key] = $true
              $list.Add([ordered]@{eventType=[uint32]$evt.EventType; hwnd=[int64]$evt.Hwnd; idObject=[int]$evt.IdObject; idChild=[int]$evt.IdChild; title=$evt.Title})
            }
          }
        }
      } finally { Stop-WinEventCapture }
      return ([ordered]@{ok=$true; started=$ok; durationMs=[int]$watch.ElapsedMilliseconds; processId=$procId; eventCount=$list.Count; events=@($list.ToArray())})
    }
    "close_window" {
      # Graceful close: post WM_CLOSE (the app can veto it with a save dialog),
      # unlike killing the process.
      if (-not (Has-WindowTarget $inputObject)) { throw "Provide windowTitle, processId, or nativeWindowHandle." }
      $hwnd = Resolve-TargetHwnd $inputObject
      if (-not ($hwnd -and $hwnd -ne 0)) { throw "No window handle found for the target." }
      [void](Test-Failsafe)
      $posted = [WindowsComputerUseNative]::PostMessageW([IntPtr]$hwnd, [WindowsComputerUseNative]::WM_CLOSE, [IntPtr]0, [IntPtr]0)
      return ([ordered]@{ ok = $true; action = "close_window"; posted = [bool]$posted })
    }
    "move_window" {
      # Move (not resize) the target window. Default is SWP_NOACTIVATE (no
      # focus steal); activate:true hands the foreground to the moved window.
      # Note: maximized windows are not moved by Windows.
      if (-not (Has-WindowTarget $inputObject)) { throw "Provide windowTitle, processId, or nativeWindowHandle." }
      $x = Get-Prop $inputObject "x" $null
      $y = Get-Prop $inputObject "y" $null
      if ($null -eq $x -or $null -eq $y) { throw "x and y are required for move_window." }
      $el = Get-ObservationWindow $inputObject
      $hwnd = [int64]$el.nativeWindowHandle
      if (-not ($hwnd -and $hwnd -ne 0)) { throw "No window handle found for the target." }
      $flags = [uint32]([WindowsComputerUseNative]::SWP_NOSIZE -bor [WindowsComputerUseNative]::SWP_NOZORDER)
      if (-not [bool](Get-Prop $inputObject "activate" $false)) {
        $flags = [uint32]($flags -bor [WindowsComputerUseNative]::SWP_NOACTIVATE)
      }
      [void](Test-Failsafe)
      $ok = [WindowsComputerUseNative]::SetWindowPos([IntPtr]$hwnd, [IntPtr]::Zero, [int]$x, [int]$y, 0, 0, $flags)
      $result = [ordered]@{ ok = $true; action = "move_window"; moved = [bool]$ok; x = [int]$x; y = [int]$y; note = if ($ok) { $null } else { "SetWindowPos refused (window may be maximized)." } }
      if ([bool](Get-Prop $inputObject "activate" $false)) {
        # SetWindowPos's implicit activation is silently refused by the
        # Windows foreground lock for background callers, so enforce the
        # switch with the AttachThreadInput helper and report the outcome.
        $activated = Set-WindowForeground $el
        $result["activated"] = [bool]$activated
        if (-not $activated) {
          $result["warning"] = "activate:true was requested but the window could not be brought to the foreground (Windows foreground lock); the window was moved but is not foreground. " + (Format-ForegroundDiagnostic $script:LastForegroundDiag)
        }
      }
      return $result
    }
    "screenshot" {
      $scope = Get-Prop $inputObject 'scope' 'active_window'
      $window = Get-ObservationWindow $inputObject $scope
      if ($null -ne $window) {
        if ([bool](Get-Prop $inputObject 'activate' $false) -and -not (Set-WindowForeground $window)) { throw 'Target activation refused; screenshot not taken.' }
        Update-WindowCache $window
        Update-WindowIdentity $inputObject $window
      }
      $responsive = Get-WindowResponsive $window
      $shot = Capture-Screenshot -WindowElement $(if ($responsive -eq $false) { $null } else { $window }) -MaxWidth ([int](Get-Prop $inputObject 'maxWidth' 1600)) -Crop (Get-Prop $inputObject 'crop' $null) -Zoom ([double](Get-Prop $inputObject 'zoom' 1))
      # P0-1：同进程模态窗不会出现在 PrintWindow 画出的目标窗口图里 —— 明说「你看到的不是全部」，
      # 否则「截图上什么都有，怎么点都没反应」只能靠人猜。
      $modal = @()
      if ($null -ne $window) { $modal = @(Get-ModalBlockers -Hwnd ([int64](Get-Prop $window 'nativeWindowHandle' 0))) }
      # 0.85.1：**这次截的是哪扇窗**必须回执里带着。没有它，「截到了见行自己的聊天界面」和
      # 「截到了金蝶」在回执上长得一模一样（都只是屏幕矩形），模型只能靠猜（2026-11-19 诊断包）。
      $shot['window'] = Get-TargetWindowMeta $window
      return ([ordered]@{ok=$true;action='screenshot';source='win32';targetResponsive=$responsive;screenshot=$shot;degraded=($responsive -eq $false);modalBlockers=$modal})
    }
    "screenshot_all" {
      # 「一把抓」：按 pid 把**全部可见顶层窗口**拼成一张图（0.63.0）。
      # 为什么不是「截主窗口再让模型想象弹层」：弹层是独立顶层窗口，主窗 PrintWindow 里没有它，
      # 于是「我点了确定没反应」被连点 7 次（记录 J-5）。这条的验收标准就是「主窗 + 弹层同图可见」。
      $pidAll = [int](Get-Prop $inputObject 'processId' 0)
      $hwndAll = [int64](Get-Prop $inputObject 'nativeWindowHandle' 0)
      if (-not $pidAll -and $hwndAll -gt 0) {
        $ownerAll = [uint32]0
        [void][WindowsComputerUseNative]::GetWindowThreadProcessId([IntPtr]$hwndAll, [ref]$ownerAll)
        $pidAll = [int]$ownerAll
      }
      if (-not $pidAll) {
        return ([ordered]@{
          ok = $false; action = 'screenshot_all'; error = 'NEED_TARGET'
          detail = 'scope:"all" 要先知道是哪个进程：给 pid，或给一个 uia:hwnd:… 当 windowId。先 act listWindows 拿 pid 也行。'
        })
      }
      return (Capture-ScreenshotAll -ProcessId $pidAll -MaxWidth ([int](Get-Prop $inputObject 'maxWidth' 1600)))
    }
    "ocr" {
      # OCR the target window (or the whole desktop) — the fallback for
      # UIA-blind apps (games, self-drawn Tk/Qt, RDP, canvases). Word boxes
      # come back in SCREEN coordinates. With `query`, matched words are also
      # upgraded to the underlying UIA control (FromPoint), so the model can
      # then invoke/click the real control instead of the glyph.
      $scope = Get-Prop $inputObject "scope" "active_window"
      $maxWidth = [int](Get-Prop $inputObject "maxWidth" 1920)
      $query = [string](Get-Prop $inputObject "query" "")
      $winEl = $null
      $activationRefused = $false
      if (Has-WindowTarget $inputObject) {
        $winEl = Get-ObservationWindow $inputObject $scope
        # Capture happens on screen pixels: an occluded window would OCR the
        # overlapping content, so honour activate:true before capturing. A
        # refused activation degrades the capture but is not fatal — warn.
        if ([bool](Get-Prop $inputObject "activate" $false) -and -not (Set-WindowForeground $winEl)) {
          $activationRefused = $true
        }
      } elseif ($scope -ne "desktop") {
        $winEl = Get-ObservationWindow $inputObject $scope
      }
      if ($null -ne $winEl) {
        if ((Get-WindowResponsive $winEl) -eq $false) { throw 'Target is unresponsive; skip OCR and inspect a desktop screenshot.' }
        Update-WindowCache $winEl
        Update-WindowIdentity $inputObject $winEl
      }
      $shot = Capture-Screenshot -WindowElement $winEl -MaxWidth $maxWidth
      if ($shot.windowCaptureFailed) { throw "OCR target has no capturable surface (minimized/hidden?). Restore the window and retry." }
      $origX = [int]$shot.bounds.x
      $origY = [int]$shot.bounds.y
      $scale = 1.0
      if ($null -ne $shot.imageScale) { $scale = [double]$shot.imageScale }
      # 小字先放大再交给 OCR（0.49.x：11–13 px 中文在 1:1 时被认成乱码）；$px = 屏幕像素 / OCR 像素
      $expand = Expand-ImageForOcr -Path $shot.path
      try {
        $ocr = Invoke-Ocr -PngPath $expand.path
      } finally {
        if ($expand.temp) { Remove-Item -LiteralPath $expand.path -Force -ErrorAction SilentlyContinue }
      }
      $px = $scale * [double]$expand.factor
      if ($px -le 0) { $px = 1.0 }
      $lines = @()
      foreach ($line in $ocr.lines) {
        $words = @()
        foreach ($w in $line.words) {
          $words += [ordered]@{
            text = $w.text
            x = [int]($origX + ($w.x / $px))
            y = [int]($origY + ($w.y / $px))
            width = [int]($w.width / $px)
            height = [int]($w.height / $px)
          }
        }
        $lines += [ordered]@{ text = $line.text; words = $words; boundingBox = (Get-OcrWordBounds -Words $words) }
      }
      # OCR -> control upgrade: ignore OCR whitespace when matching, then
      # hit-test the center of the matching word run's union box with UIA.
      $matched = @()
      if ($query.Length -gt 0 -and $lines.Count -gt 0) {
        if ([bool](Get-Prop $inputObject 'resolveControl' $false) -and $null -ne $winEl) {
          [void](Initialize-ChromiumPages $winEl @{ watch = [Diagnostics.Stopwatch]::StartNew(); budgetMs = 2000 })
        }
        foreach ($line in $lines) {
          if ($matched.Count -ge 3) { break }
          $lineText = [string]$line.text
          $hit = Find-OcrWordRun -Words @($line.words) -Query $query
          if ($null -eq $hit) { continue }
          $wx = [int]($hit.boundingBox.x + [int]($hit.boundingBox.width / 2))
          $wy = [int]($hit.boundingBox.y + [int]($hit.boundingBox.height / 2))
          $ctl = $null
          $el = $null
          if ([bool](Get-Prop $inputObject 'resolveControl' $false)) { $el = Invoke-Safe { [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($wx, $wy))) } $null }
          if ($null -ne $el) {
            $ctl = [ordered]@{
              controlType = Get-ControlTypeName (Invoke-Safe { $el.Current.ControlType } $null)
              name = Invoke-Safe { $el.Current.Name } ""
              automationId = Invoke-Safe { $el.Current.AutomationId } ""
              className = Invoke-Safe { $el.Current.ClassName } ""
              boundingBox = Convert-Rect (Invoke-Safe { $el.Current.BoundingRectangle } $null)
            }
          }
          $matched += [ordered]@{ source = "ocr"; line = $lineText; word = [ordered]@{ text = $hit.text; x = $wx; y = $wy }; boundingBox = $hit.boundingBox; control = $ctl }
        }
      }
      $result = [ordered]@{
        ok = $true
        action = "ocr"
        text = $ocr.text
        lines = $lines
        image = $shot.path
        imageBounds = $shot.bounds
        source = if ($winEl -ne $null) { "window" } else { "desktop" }
      }
      $result['coordinateSpace'] = 'screen'
      $result['imageScale'] = $scale
      # ocrImageScale：OCR 那张图相对屏幕的放大比（>imageScale 说明认字前放大了），排乱码时先看这个
      $result['ocrImageScale'] = [Math]::Round($px, 4)
      $result['captureMethod'] = $shot.method
      $result['occludedPossible'] = $shot.occludedPossible
      if ([bool](Get-Prop $inputObject 'includeScreenshot' $false)) { $result['screenshot'] = $shot }
      if ($query.Length -gt 0) {
        $result["query"] = $query
        $result["matched"] = $matched
        if ($matched.Count -eq 0) { $result["note"] = "No OCR word sequence matched the query (case-insensitive, ignoring whitespace). Inspect 'lines' for the recognized text and word boxes." }
      }
      if ($activationRefused) {
        $result["warning"] = "activate:true was requested but the window could not be brought to the foreground (Windows foreground lock); the capture may show overlapping content. " + (Format-ForegroundDiagnostic $script:LastForegroundDiag)
      }
      # P0-1：同进程模态窗不影响 OCR 的字（PrintWindow 只画目标窗口），但它是「点了没反应」的真因。
      $modal = @()
      if ($null -ne $winEl) { $modal = @(Get-ModalBlockers -Hwnd ([int64](Get-Prop $winEl 'nativeWindowHandle' 0))) }
      $result['modalBlockers'] = $modal
      # 0.85.1：认的是哪扇窗的字（同 screenshot —— 不写清就分不出「金蝶」和「见行自己」）
      $result['window'] = Get-TargetWindowMeta $winEl
      return $result
    }
    "host_window" { return (Invoke-HostWindowAction $inputObject) }
    "window_list" { return (Invoke-WindowListAction $inputObject) }
    # 2026-12-03：剪贴板（数据搬运）+ 进程（开工前确认）。都不动键鼠，走不到 Test-Failsafe。
    "clipboard_read" { return (Invoke-ClipboardRead $inputObject) }
    "clipboard_write" { return (Invoke-ClipboardWrite $inputObject) }
    "process_list" { return (Invoke-ProcessList $inputObject) }
    "wait" {
      $milliseconds = [int](Get-Prop $inputObject "milliseconds" 500)
      Start-Sleep -Milliseconds $milliseconds
      return ([ordered]@{ ok = $true; action = "wait"; milliseconds = $milliseconds })
    }
    default {
      return $null
    }
  }
}

# ============================================================================
# Entry points
# ============================================================================

try {
  # Resolve the built-in JSON/Add-Type commands from this PowerShell installation,
  # without searching inherited third-party module paths on the first request.
  Write-BackendStage 'utility-import-start'
  Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop
  Write-BackendStage 'utility-import-complete'
  Load-Assemblies
  Set-DpiAware
} catch {
  # One line the server can quote. Otherwise a startup failure reached the
  # model only as "Backend process exited" (#54).
  $inner = $_.Exception
  while ($inner.InnerException) { $inner = $inner.InnerException }
  $hresult = if ($inner.HResult) { ' (HRESULT 0x{0:X8})' -f $inner.HResult } else { '' }
  [Console]::Error.WriteLine(('WCU_BACKEND_STARTUP_FAILED stage={0}: {1}{2}' -f $script:BackendStage, ($_.Exception.Message -replace '\s+', ' ').Trim(), $hresult))
  exit 3
}
Write-BackendStage 'backend-ready'

# Low-level input hook: only worth installing in a process that outlives a single
# action, and only for telling the human's input from ours (typing guard +
# `act status`). A failure is silent by design -- the guard keeps working off
# GetLastInputInfo, just without the "is this really the human" refinement.
if ($Persistent) {
  Write-BackendStage 'input-watch-start'
  try { [void](Start-InputWatch) } catch { }
  $script:InputWatchReady = [bool]([SeeActInputWatch]::Available)
}

# 上次进程死掉时留下的「宿主还收着」：先还原，再开始服务（0.62.0）。
try { $script:HostRecovered = Restore-HostFromMarker } catch { $script:HostRecovered = $null }

if ($Persistent) {
  # Persistent mode: one JSON request per stdin line, one JSON response per
  # stdout line. Stays alive between actions so repeated calls skip process
  # startup, assembly loading and native-DLL resolution entirely.
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $req = $null
    Write-BackendStage 'request-parse-start'
    try { $req = $line | ConvertFrom-Json } catch { continue }
    Write-BackendStage 'request-parse-complete'
    $id = Get-Prop $req "id" 0
    $name = [string](Get-Prop $req "action" "")
    $result = $null
    $hostAuto = $null
    # 宿主收着的话：TTL 续期；过期就当场还原（结果挂在这次回执的 hostAutoRestored 上）
    try { $hostAuto = Get-HostExpiredRestore } catch { $hostAuto = $null }
    try {
      $result = Invoke-Action -Action $name -InputObject (Get-Prop $req "args" $null)
      if ($null -eq $result) { throw "Unknown action '$name'." }
    } catch {
      $result = [ordered]@{
        ok = $false
        action = $name
        error = $_.Exception.Message
        category = $_.CategoryInfo.Category.ToString()
        scriptStackTrace = $_.ScriptStackTrace
      }
    }
    if ($null -ne $hostAuto) { try { $result['hostAutoRestored'] = $hostAuto } catch { } }
    $result["id"] = $id
    Write-BackendStage 'response-serialize-start'
    Write-Host ($result | ConvertTo-Json -Depth 50 -Compress)
    [Console]::Out.Flush()
  }
  exit 0
} else {
  if ([string]::IsNullOrWhiteSpace($Action)) {
    Write-Host ([ordered]@{ ok = $false; error = "No action given. Pass -Action <name>, or run with -Persistent for the line protocol." } | ConvertTo-Json -Depth 50 -Compress)
    exit 1
  }
  $inputObject = Get-InputObject
  $result = $null
  $hostAuto = $null
  try { $hostAuto = Get-HostExpiredRestore } catch { $hostAuto = $null }
  try {
    $result = Invoke-Action -Action $Action -InputObject $inputObject
    if ($null -eq $result) { throw "Unknown action '$Action'." }
  } catch {
    $result = [ordered]@{
      ok = $false
      action = $Action
      error = $_.Exception.Message
      category = $_.CategoryInfo.Category.ToString()
      scriptStackTrace = $_.ScriptStackTrace
    }
  }
  if ($null -ne $hostAuto) { try { $result['hostAutoRestored'] = $hostAuto } catch { } }
  Write-Host ($result | ConvertTo-Json -Depth 50 -Compress)
  if (-not $result.ok) { exit 1 }
  exit 0
}
