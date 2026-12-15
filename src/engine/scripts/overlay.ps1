# dsh-stiger-SeeAct · 操作提示层（跟着被操作窗口的蓝框 + 鼠标指针）
#
# 常驻进程，stdin 一行一条 JSON，stdout 回一行 JSON：
#   {"op":"mark","x":100,"y":200,"w":300,"h":24,"px":210,"py":212,"ttl":900,"hwnd":1234,"label":"click 采购订单"}
#   → 蓝框画在 **hwnd 那个顶层窗口**的矩形上（跟着点哪个窗口就走那个窗口）；hwnd 缺省/0/已关闭时退回整屏框。
#     x/y/w/h 只为兼容旧调用，指针用 px/py（物理像素）。
#   {"op":"hide"}
#   {"op":"status"}          → 带 frame（蓝框实际画在哪），可用来自证「跟没跟对窗口」
#   {"op":"quit"}
#
# 为什么用 Windows PowerShell 5.1 + System.Drawing：这台机器的 pwsh 7 里 System.Drawing/WinForms
# 依赖 PSHOME\ref 的一堆 dll（见 dsh-computer-use-win 的 windows-takeover.ps1 里那段补齐引用），
# 5.1 里这些程序集是自带的，直接可用。**本文件存 UTF-8 带 BOM**（0.11.0 起）：里面有中文注释，
# 无 BOM 时 5.1 按 GBK 解，中文字符的 GBK 尾字节可能是 { } 之类 ASCII —— 实测直接把 Add-Type 的
# C# 源码搞成「应输入 }」。中文标签本身从 stdin（UTF-8）进来。
#
# 窗口属性：WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST
#   → 画在最上层、点穿（不吃鼠标）、不进任务栏、不抢焦点。
# 坐标口径：全部物理像素（进程按 PER_MONITOR_AWARE_V2 起，系统不做 DPI 虚拟化）。

param()

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

$cs = @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Diagnostics;
using System.Windows.Forms;
using System.Runtime.InteropServices;
using System.Threading;

namespace DshOverlay
{
    internal static class Native
    {
        [StructLayout(LayoutKind.Sequential)] internal struct POINT { public int x; public int y; }
        [StructLayout(LayoutKind.Sequential)] internal struct SIZE { public int cx; public int cy; }
        [StructLayout(LayoutKind.Sequential)] internal struct BLEND { public byte op; public byte flags; public byte alpha; public byte format; }
        [StructLayout(LayoutKind.Sequential)] internal struct WNDCLASSEX
        {
            public int cbSize; public uint style; public IntPtr lpfnWndProc; public int cbClsExtra; public int cbWndExtra;
            public IntPtr hInstance; public IntPtr hIcon; public IntPtr hCursor; public IntPtr hbrBackground;
            public IntPtr lpszMenuName; public IntPtr lpszClassName; public IntPtr hIconSm;
        }
        [StructLayout(LayoutKind.Sequential)] internal struct MSG
        {
            public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam;
            public uint time; public int x; public int y; public uint lPrivate;
        }

        internal const int WS_POPUP = unchecked((int)0x80000000);
        internal const int WS_EX_LAYERED = 0x00080000;
        internal const int WS_EX_TRANSPARENT = 0x00000020;
        internal const int WS_EX_NOACTIVATE = 0x08000000;
        internal const int WS_EX_TOOLWINDOW = 0x00000080;
        internal const int WS_EX_TOPMOST = 0x00000008;
        internal const int SW_HIDE = 0;
        internal const int SW_SHOWNOACTIVATE = 4;
        internal const uint WM_APP_WAKE = 0x8000 + 17;
        internal const uint WM_TIMER = 0x0113;
        internal const uint ULW_ALPHA = 2;

        [DllImport("user32.dll", SetLastError = true)] internal static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
        [DllImport("user32.dll")] internal static extern bool SetProcessDPIAware();
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern ushort RegisterClassExW(ref WNDCLASSEX c);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern IntPtr CreateWindowExW(int ex, string cls, string name, int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
        [DllImport("user32.dll")] internal static extern bool DestroyWindow(IntPtr h);
        [DllImport("user32.dll")] internal static extern IntPtr DefWindowProcW(IntPtr h, uint m, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] internal static extern bool GetMessage(out MSG m, IntPtr h, uint min, uint max);
        [DllImport("user32.dll")] internal static extern bool TranslateMessage(ref MSG m);
        [DllImport("user32.dll")] internal static extern IntPtr DispatchMessageW(ref MSG m);
        [DllImport("user32.dll")] internal static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] internal static extern bool PostQuitMessage(int code);
        [DllImport("user32.dll", SetLastError = true)] internal static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT dst, ref SIZE size, IntPtr hdcSrc, ref POINT src, uint key, ref BLEND blend, uint flags);
        [DllImport("user32.dll")] internal static extern bool ShowWindow(IntPtr h, int cmd);
        // 2026-12-04：把提示层从屏幕捕获里排除（Win10 2004+）。人眼照常看见横幅，截屏 API 看不到。
        [DllImport("user32.dll", SetLastError = true)] internal static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
        internal const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
        [DllImport("user32.dll")] internal static extern IntPtr SetTimer(IntPtr h, IntPtr id, uint ms, IntPtr cb);
        [DllImport("user32.dll")] internal static extern bool KillTimer(IntPtr h, IntPtr id);
        [DllImport("user32.dll")] internal static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("gdi32.dll")] internal static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] internal static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
        [DllImport("gdi32.dll")] internal static extern bool DeleteObject(IntPtr o);
        [DllImport("gdi32.dll")] internal static extern bool DeleteDC(IntPtr dc);
        [DllImport("user32.dll")] internal static extern IntPtr GetDC(IntPtr h);
        [DllImport("user32.dll")] internal static extern int ReleaseDC(IntPtr h, IntPtr dc);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] internal static extern IntPtr GetModuleHandleW(string name);

        // ---- 蓝框跟着「被操作的窗口」走（0.11.0）：桌面窗口矩形 ----
        // GetWindowRect 在 Win10+ 会把一圈不可见的改变尺寸边框算进去（左/下/右各约 7px），
        // 用 DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS) 拿到肉眼看到的那个框。
        [StructLayout(LayoutKind.Sequential)] internal struct RECT { public int Left, Top, Right, Bottom; }
        [DllImport("user32.dll")] internal static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("dwmapi.dll")] internal static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
        internal const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
        [DllImport("user32.dll")] internal static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] internal static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] internal static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] internal static extern IntPtr GetAncestor(IntPtr h, uint flags);
        // 0.11.4：句柄为 0 时按动作落点反查窗口（Chromium/Electron 的内容节点 nativeWindowHandle 恒为 0）
        [DllImport("user32.dll")] internal static extern IntPtr WindowFromPoint(POINT p);
        [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] internal static extern bool EnumWindows(EnumWindowsProc cb, IntPtr param);
        internal delegate bool EnumWindowsProc(IntPtr h, IntPtr param);
        internal const uint GA_ROOT = 2;

        // ---- Esc 停止键：全局低级键盘钩子（和 dsh-computer-use-win 的 takeover 一样，不经过 DSH） ----
        [StructLayout(LayoutKind.Sequential)] internal struct KBDLLHOOKSTRUCT
        {
            public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo;
        }
        internal delegate IntPtr HookProc(int code, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll", SetLastError = true)] internal static extern IntPtr SetWindowsHookExW(int idHook, HookProc proc, IntPtr hMod, uint threadId);
        [DllImport("user32.dll")] internal static extern bool UnhookWindowsHookEx(IntPtr hook);
        [DllImport("user32.dll")] internal static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wParam, IntPtr lParam);

        internal const int WH_KEYBOARD_LL = 13;
        internal const int WM_KEYDOWN = 0x0100;
        internal const int WM_SYSKEYDOWN = 0x0104;
        internal const uint LLKHF_INJECTED = 0x10;
        internal const uint VK_ESCAPE = 0x1B;
        internal const uint WM_APP_STOPPED = 0x8000 + 18;

        // ---- 中断后抬起还按着的键鼠（0.90.0）----
        // Esc 掐掉后端时，正在拖拽的那一步没机会走自己的 cleanup：桌面会一直按着左键，
        // 人接下来的每次点击都变成拖拽。提示层进程按 Esc 就在同一台桌面上，顺手抬起。
        [DllImport("user32.dll")] internal static extern void mouse_event(uint flags, int dx, int dy, uint data, UIntPtr extra);
        [DllImport("user32.dll")] internal static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
        [DllImport("user32.dll")] internal static extern short GetAsyncKeyState(int vk);
        internal const uint MOUSEEVENTF_LEFTUP = 0x0004;
        internal const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        internal const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        internal const uint KEYEVENTF_KEYUP = 0x0002;
    }

    /// <summary>一次提示：要框住的窗口（hwnd）、指针位置、存活时长、标签文字。</summary>
    internal sealed class Spec
    {
        public int X, Y, W, H, PX, PY, Ttl;
        /// <summary>被操作的顶层窗口：蓝框跟着它的矩形走。0 = 不知道，退回整屏框。</summary>
        public IntPtr Hwnd;
        /// <summary>被操作的进程 id：句柄为 0 时用来校验「落点上反查到的窗口是不是目标那家」（0 = 不校验）。</summary>
        public int Pid;
        public string Label = "";
        public long Born;      // NowMs()
    }

    internal sealed class Ctx
    {
        public IntPtr Hwnd;
        public Spec Current;
        public int Paints;
        public bool Visible;
        public int Alpha = 255;
        public Rectangle LastRect;
        /// <summary>蓝框实际画在哪（被操作窗口的矩形；拿不到窗口时等于整屏）—— status 会带出去自证。</summary>
        public Rectangle LastFrame = Rectangle.Empty;
        /// <summary>这一帧的蓝框是不是跟着窗口画的（false = 退回整屏框）。status 带出去，用来一眼判「跟没跟对」。</summary>
        public bool LastFollowed;
        public string LastError = "";
        public bool Dirty;
        public bool Quit;
        // 整层内容缓存：每次 mark 只画一次位图，呼吸/淡出只改 UpdateLayeredWindow 的 alpha
        public long PaintedBorn = -1;
        public IntPtr LayerDc = IntPtr.Zero;
        public IntPtr LayerBmp = IntPtr.Zero;
        public IntPtr LayerOld = IntPtr.Zero;
        public Rectangle LayerBox = Rectangle.Empty;
        // ---- Esc 停止键状态 ----
        public bool EscArmed;          // 收到过 arm，且没过期：这段时间里 Esc 算「断开控制」
        public long EscArmedUntil;     // 到期时间（NowMs 口径），到点自动解除
        public bool EscPaused;         // 已经按下过 Esc（等下一次 arm 才恢复）
        public int EscStops;           // 本次进程里按过几次
        public long EscStoppedAt;      // 上次按下的时刻（unix ms，0 = 没按过）
        public string EscStopReason = "";
        public bool Draw = true;       // false = 只监听 Esc、不画蓝框（蓝框配置关掉时也守得住 Esc）
        public bool AllowInjected;     // 仅测试：让 SendInput 发的 Esc 也算（真机永远为 false）
        public long EscAnnouncePending; // 待上报的停止时刻（0 = 没有）
        // ---- 常驻横幅（0.60.0）----
        // Esc 监听期间在屏幕顶部画一条「AI见行正在操作 · Esc 随时终止」。它不跟着某个动作走，
        // 所以和 Current 分开存；每个写动作 arm 时续期，一轮结束 disarm 或者 TTL 到就收掉。
        public bool Hidden;            // 「现在立刻不画」的运行时态（Suppressed 的投影；Pump 里也看它）
        /// <summary>截图/差分期间压住整层（2026-12-04）。**Mark 不许清它**，只有 Resume 或下一个 arm 才放开 ——
        /// 原来 hide 只是一次性动作，排队中的 mark 晚到会把横幅又画回来（banner 续期 15 s，几乎每次截图都撞上）。</summary>
        public bool Suppressed;
        public string BannerTitle = "AI见行正在操作";
        public string BannerHint = "随时终止";
        public long BannerUntil;       // 横幅显示到什么时候（NowMs 口径，0 = 不显示）
        public long BannerWasUntil;    // 截图压住前的横幅到期时刻（Resume 时还来得及就恢复，见 Hide/Resume）
        public bool BannerPainted;     // 上一帧的位图里有没有横幅（状态变了要重画整层）
    }

    public static class Host
    {
        const int PAD = 9;          // 框外发光留白
        const int PTR_W = 20;       // 指针图形外框
        const int PTR_H = 30;
        const int LABEL_H = 22;
        const int LABEL_GAP = 5;

        static readonly Stopwatch clock = Stopwatch.StartNew();
        static long NowMs() { return clock.ElapsedMilliseconds; }
        static readonly object Sync = new object();
        static Ctx ctx = new Ctx();
        static Thread ui;
        static readonly ManualResetEventSlim ready = new ManualResetEventSlim(false);
        static IntPtr hook = IntPtr.Zero;
        static readonly Native.HookProc hookProc = HookCallback;
        static string latchPath = "";
        static readonly object OutSync = new object();

        /// <summary>起 UI 线程（幂等）。latchPath = 按 Esc 时落盘的中断标记（空 = 不落盘，只上报）。</summary>
        public static void Start(string latch)
        {
            lock (Sync) { if (ui != null) return; }
            latchPath = latch ?? "";
            // 进程级 DPI 感知必须在建任何窗口之前：PER_MONITOR_AWARE_V2 = -4
            try { if (!Native.SetProcessDpiAwarenessContext(new IntPtr(-4))) Native.SetProcessDPIAware(); }
            catch { try { Native.SetProcessDPIAware(); } catch { } }
            ui = new Thread(Loop) { IsBackground = true };
            ui.SetApartmentState(ApartmentState.STA);
            ui.Start();
            ready.Wait(5000);
        }

        /// <summary>
        /// 装上 Esc 监听（arm）。draw=false 时只守 Esc、不画蓝框。
        /// ttlMs 内有效，过期自动解除（Node 每个动作都会续一次）。
        /// bannerMs &gt; 0 时，在屏幕顶部画一条「Esc 随时终止」的常驻横幅（同一个 draw 开关）。
        /// </summary>
        public static void Arm(long ttlMs, bool draw, bool allowInjected, long bannerMs, string bannerTitle, string bannerHint)
        {
            lock (Sync)
            {
                ctx.EscArmed = true;
                ctx.EscArmedUntil = NowMs() + Math.Max(1000, ttlMs);
                ctx.EscPaused = false;
                ctx.Draw = draw;
                ctx.AllowInjected = allowInjected;
                // 新写动作 = 新一轮：上一次截图压住的整层到这里放开（Resume 只给 replay 用）
                ctx.Suppressed = false;
                ctx.Hidden = false;
                if (!string.IsNullOrEmpty(bannerTitle)) ctx.BannerTitle = bannerTitle;
                if (!string.IsNullOrEmpty(bannerHint)) ctx.BannerHint = bannerHint;
                ctx.BannerUntil = draw && bannerMs > 0 ? NowMs() + Math.Max(0, bannerMs) : 0;
                ctx.BannerWasUntil = 0;
                ctx.Dirty = true;
            }
            Wake();
        }

        /// <summary>解除 Esc 监听（一轮结束 / 用户消息之后）。不改变已发生的停止记录。</summary>
        public static void Disarm()
        {
            lock (Sync) { ctx.EscArmed = false; ctx.BannerUntil = 0; ctx.Dirty = true; }
            Wake();
        }

        /// <summary>清掉「按过 Esc」的挂起状态，让下一轮重新可用。</summary>
        public static void ClearStop()
        {
            lock (Sync) { ctx.EscPaused = false; }
        }

        public static void Mark(int x, int y, int w, int h, int px, int py, int ttl, string label, IntPtr hwnd, int pid)
        {
            lock (Sync)
            {
                ctx.Current = new Spec { X = x, Y = y, W = w, H = h, PX = px, PY = py, Ttl = Math.Max(120, ttl), Label = label ?? "", Hwnd = hwnd, Pid = pid, Born = NowMs() };
                // 注意：**不碰 Hidden / Suppressed**。截图前 hide 之后晚到的 mark 不许把横幅画回来 ——
                // 恢复只有两条路：Resume（replayHint）或新的 arm（下一个写动作）。
                ctx.Alpha = 255;
                ctx.Dirty = true;
            }
            Wake();
        }

        /// <summary>
        /// 蓝框要画在哪：能给到被操作的顶层窗口就画它（跟着窗口走），拿不到才退回整屏。
        /// 传进来的 hwnd 是子控件也没关系：先 GetAncestor(GA_ROOT) 归一成顶层窗口，
        /// 绝不把框画在一个小控件上（2026-11-09 用户定：框错位置比不框更误导）。
        /// 窗口最小化/不可见/已关闭/矩形为空一律退回整屏 —— 宁可框大，不可框错。
        /// </summary>
        static Rectangle FrameFor(Spec spec, Rectangle vs)
        {
            Rectangle r;
            if (WindowBounds(spec.Hwnd, out r)) return r;
            // 0.11.4：句柄为 0（或失效）时按**动作落点**反查窗口 —— Chromium/Electron 的网页内容节点
            // nativeWindowHandle 恒为 0（实测 DSH 窗口下 8 个按钮全是 0），只看句柄的话在 DSH/Edge 里点任何
            // 按钮都会画成整屏框。
            IntPtr hit = Native.GetAncestor(Native.WindowFromPoint(new Native.POINT { x = spec.PX, y = spec.PY }), Native.GA_ROOT);
            if (WindowBounds(hit, out r) && SameProcess(hit, spec.Pid)) return r;
            // 落点上压着别的程序（或 windowFromPoint 只给了子窗口）：退一步按 pid 找「包含落点、面积最小」的
            // 顶层窗口 —— 和 Node 侧 resolveElementWindow 同一口径；点被别家盖住时找不到就整屏，不乱框。
            if (spec.Pid > 0)
            {
                IntPtr best = IntPtr.Zero;
                long bestArea = long.MaxValue;
                Native.EnumWindows((h, param) =>
                {
                    if (!SameProcess(h, spec.Pid)) return true;
                    var wr = new Native.RECT();
                    if (!Native.GetWindowRect(h, out wr)) return true;
                    if (spec.PX < wr.Left || spec.PX >= wr.Right || spec.PY < wr.Top || spec.PY >= wr.Bottom) return true;
                    long area = (long)(wr.Right - wr.Left) * (wr.Bottom - wr.Top);
                    if (area > 0 && area < bestArea) { bestArea = area; best = h; }
                    return true;
                }, IntPtr.Zero);
                if (WindowBounds(best, out r)) return r;
            }
            return Rectangle.Empty;
        }

        /// <summary>这个窗口属于那个 pid 吗（pid &lt;= 0 表示不校验，一律算「是」）。</summary>
        static bool SameProcess(IntPtr h, int pid)
        {
            if (pid <= 0) return true;
            uint got;
            Native.GetWindowThreadProcessId(h, out got);
            return got == (uint)pid;
        }

        /// <summary>句柄 → 肉眼窗框；句柄空/已关/最小化/不可见/太小一律 false（调用方退回整屏）。</summary>
        static bool WindowBounds(IntPtr h, out Rectangle bounds)
        {
            bounds = Rectangle.Empty;
            if (h == IntPtr.Zero) return false;
            try
            {
                if (!Native.IsWindow(h)) return false;
                IntPtr root = Native.GetAncestor(h, Native.GA_ROOT);
                if (root != IntPtr.Zero) h = root;
                if (!Native.IsWindow(h) || Native.IsIconic(h) || !Native.IsWindowVisible(h)) return false;
                var r = new Native.RECT();
                int hr = Native.DwmGetWindowAttribute(h, Native.DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(Native.RECT)));
                if (hr != 0 || r.Right - r.Left <= 0 || r.Bottom - r.Top <= 0)
                {
                    if (!Native.GetWindowRect(h, out r)) return false;
                }
                int w = r.Right - r.Left, hh = r.Bottom - r.Top;
                if (w <= 8 || hh <= 8) return false;
                bounds = Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom);
                return true;
            }
            catch { return false; }
        }

        public static void Hide()
        {
            // 截图/差分前整层收起（2026-12-04 改成「闸门」）：
            // 旧实现只清一次 Current，排队中的 mark / arm 一到就把横幅又画回来；横幅续期 15 s，几乎每次截图都撞上。
            // 现在置 Suppressed（Mark/Arm 都不清它），并把横幅 TTL 一起清零 —— 只压「这一帧」不够，40 ms 后
            // Pump 会按旧 TTL 再画一次。放开只有两条路：Resume（replayHint）或新的 arm（下一个写动作）。
            lock (Sync)
            {
                ctx.Suppressed = true;
                ctx.Current = null;
                // 记下横幅本来还能活多久：Resume（动作后的 replay）把它按原 TTL 放回去，
                // 人的观感才是「一直在」，截图那一刻又是干净的。
                ctx.BannerWasUntil = ctx.BannerUntil;
                ctx.BannerUntil = 0;
                ctx.Hidden = true;
                ctx.Dirty = true;
            }
            Wake();
        }

        /// <summary>截图结束把整层放回来（act 的 replayHint 用：动作刚发生，框该让人看见）。</summary>
        public static void Resume()
        {
            lock (Sync)
            {
                ctx.Suppressed = false;
                ctx.Hidden = false;
                if (ctx.BannerWasUntil > NowMs()) ctx.BannerUntil = ctx.BannerWasUntil;
                ctx.BannerWasUntil = 0;
                ctx.Dirty = true;
            }
            Wake();
        }

        public static string Status()
        {
            lock (Sync)
            {
                var r = ctx.LastRect;
                var f = ctx.LastFrame;
                return string.Format("{{\"ok\":true,\"kind\":\"status\",\"visible\":{0},\"paints\":{1},\"hwnd\":{2},\"rect\":{{\"x\":{3},\"y\":{4},\"w\":{5},\"h\":{6}}},\"frame\":{{\"x\":{7},\"y\":{8},\"w\":{9},\"h\":{10}}},\"alpha\":{11}{12},\"esc\":{{\"armed\":{13},\"paused\":{14},\"stops\":{15},\"stoppedAt\":{16},\"draw\":{17},\"hooked\":{18}}},\"followed\":{19},\"suppressed\":{20}}}",
                    ctx.Visible ? "true" : "false", ctx.Paints, ctx.Hwnd.ToInt64(), r.X, r.Y, r.Width, r.Height,
                    f.X, f.Y, f.Width, f.Height, ctx.Alpha,
                    string.IsNullOrEmpty(ctx.LastError) ? "" : ",\"error\":\"" + ctx.LastError.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"",
                    ctx.EscArmed ? "true" : "false", ctx.EscPaused ? "true" : "false", ctx.EscStops, ctx.EscStoppedAt,
                    ctx.Draw ? "true" : "false", hook != IntPtr.Zero ? "true" : "false",
                    ctx.LastFollowed ? "true" : "false", ctx.Suppressed ? "true" : "false");
            }
        }

        public static void Quit()
        {
            lock (Sync) { ctx.Quit = true; ctx.Dirty = true; }
            Wake();
        }

        static void Wake()
        {
            IntPtr h;
            lock (Sync) h = ctx.Hwnd;
            if (h != IntPtr.Zero) Native.PostMessageW(h, Native.WM_APP_WAKE, IntPtr.Zero, IntPtr.Zero);
        }

        /// <summary>
        /// 低级键盘钩子回调。按下 Esc 且处于 arm 状态时：立刻吞掉这个 Esc（不让它关掉界面上的对话框），
        /// 置停止状态，把活交给 UI 线程（WM_APP_STOPPED）去收蓝框、落盘、上报 —— 钩子回调里只做最少的事。
        /// </summary>
        static IntPtr HookCallback(int code, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (code >= 0 && wParam == new IntPtr(Native.WM_KEYDOWN))
                {
                    bool armed;
                    lock (Sync) armed = ctx.EscArmed && !ctx.EscPaused;
                    if (armed)
                    {
                        var data = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.KBDLLHOOKSTRUCT));
                        bool injected = (data.flags & Native.LLKHF_INJECTED) != 0;
                        bool allowInjected;
                        lock (Sync) allowInjected = ctx.AllowInjected;
                        if (data.vkCode == Native.VK_ESCAPE && (!injected || allowInjected))
                        {
                            IntPtr h;
                            lock (Sync)
                            {
                                if (ctx.EscPaused) return Native.CallNextHookEx(hook, code, wParam, lParam);
                                ctx.EscPaused = true;
                                ctx.EscArmed = false;
                                ctx.EscStops += 1;
                                ctx.EscStoppedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                                ctx.EscStopReason = "escape";
                                ctx.EscAnnouncePending = ctx.EscStoppedAt;
                                ctx.BannerUntil = 0;     // 横幅立刻收掉（人已经按了，别再挡屏幕）
                                ctx.Current = null;      // 蓝框立刻收掉（下一帧由 UI 线程刷）
                                ctx.Dirty = true;
                                h = ctx.Hwnd;
                            }
                            if (h != IntPtr.Zero) Native.PostMessageW(h, Native.WM_APP_STOPPED, IntPtr.Zero, IntPtr.Zero);
                            return new IntPtr(1);        // 吞掉这次 Esc
                        }
                    }
                }
            }
            catch { }
            return Native.CallNextHookEx(hook, code, wParam, lParam);
        }

        /// <summary>抬起可能还按着的鼠标键与修饰键（拖拽被 Esc 掐断时最常见）。
        /// 修饰键只在 Windows 仍报「按下」时才抬，人自己按着 Shift 不会被搅。</summary>
        public static void ReleaseInput()
        {
            try
            {
                // 只在 Windows 还报「按下」时才抬：干净桌面上一条输入都不发，
                // 也就不会把后端的「你在打字」守卫误唤醒（这边发的输入后端标不上「自己的」）。
                int[] buttons = new int[] { 0x01, 0x02, 0x04 }; // LButton / RButton / MButton
                uint[] ups = new uint[] { Native.MOUSEEVENTF_LEFTUP, Native.MOUSEEVENTF_RIGHTUP, Native.MOUSEEVENTF_MIDDLEUP };
                for (int i = 0; i < buttons.Length; i++)
                {
                    if ((Native.GetAsyncKeyState(buttons[i]) & 0x8000) != 0)
                        Native.mouse_event(ups[i], 0, 0, 0, UIntPtr.Zero);
                }
                int[] modifiers = new int[] { 0x10, 0x11, 0x12, 0x5B, 0x5C }; // Shift / Ctrl / Alt / LWin / RWin
                foreach (int vk in modifiers)
                {
                    if ((Native.GetAsyncKeyState(vk) & 0x8000) != 0)
                        Native.keybd_event((byte)vk, 0, Native.KEYEVENTF_KEYUP, UIntPtr.Zero);
                }
            }
            catch { }
        }

        /// <summary>UI 线程上报「按了 Esc」：落盘中断标记 + 给 Node 打一行 stdout。</summary>
        static void AnnounceStop()
        {
            // 先抬键鼠再做别的：人按 Esc 就是为了「立刻停」，桌面别停在半个拖拽上。
            ReleaseInput();
            long at = 0;
            string reason = "escape";
            lock (Sync) { at = ctx.EscAnnouncePending; ctx.EscAnnouncePending = 0; reason = ctx.EscStopReason; ctx.Visible = false; ctx.PaintedBorn = -1; ctx.BannerPainted = false; ctx.BannerUntil = 0; }
            string path = latchPath;
            if (at > 0 && !string.IsNullOrEmpty(path))
            {
                try
                {
                    string dir = System.IO.Path.GetDirectoryName(path);
                    if (!string.IsNullOrEmpty(dir)) System.IO.Directory.CreateDirectory(dir);
                    string text = "{\"at\":" + at + ",\"reason\":\"" + reason + "\",\"pid\":" + Process.GetCurrentProcess().Id + "}\n";
                    string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
                    System.IO.File.WriteAllText(temp, text, System.Text.Encoding.UTF8);
                    System.IO.File.Copy(temp, path, true);
                    try { System.IO.File.Delete(temp); } catch { }
                }
                catch { }
            }
            if (at <= 0) return;
            try
            {
                lock (OutSync)
                {
                    Console.Out.WriteLine("{\"ok\":true,\"kind\":\"stopped\",\"reason\":\"" + reason + "\",\"at\":" + at + "}");
                    Console.Out.Flush();
                }
            }
            catch { }
        }

        /// <summary>提示层要不要对屏幕捕获隐身（默认要）。DSHEH_OVERLAY_NO_CAPTURE=0/false/off 关掉。</summary>
        static bool NoCaptureEnabled()
        {
            try
            {
                string v = Environment.GetEnvironmentVariable("DSHEH_OVERLAY_NO_CAPTURE");
                if (string.IsNullOrEmpty(v)) return true;
                return !(v == "0" || v.Equals("false", StringComparison.OrdinalIgnoreCase) || v.Equals("off", StringComparison.OrdinalIgnoreCase));
            }
            catch { return true; }
        }

        static void Loop()
        {
            var wc = new Native.WNDCLASSEX();
            wc.cbSize = Marshal.SizeOf(typeof(Native.WNDCLASSEX));
            wc.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(proc);
            wc.hInstance = Native.GetModuleHandleW(null);
            wc.lpszClassName = Marshal.StringToHGlobalUni("DshOverlayWindow");
            Native.RegisterClassExW(ref wc);
            int ex = Native.WS_EX_LAYERED | Native.WS_EX_TRANSPARENT | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW | Native.WS_EX_TOPMOST;
            IntPtr h = Native.CreateWindowExW(ex, "DshOverlayWindow", "dsh-overlay", Native.WS_POPUP, 0, 0, 10, 10, IntPtr.Zero, IntPtr.Zero, Native.GetModuleHandleW(null), IntPtr.Zero);
            lock (Sync) { ctx.Hwnd = h; }
            // 2026-12-04：把提示层从**屏幕捕获**里排除（Win10 2004+）。人眼照常看见横幅，截屏 API 看不到。
            // 为什么要它：截图前 suspend 只能保证「见行自己的截图」干净；用户手动截屏（Win+Shift+S、截图工具）
            // 仍会拍到横幅。WDA_EXCLUDEFROMCAPTURE 让所有捕获路径统一排除。
            // 已知代价：GDI BitBlt（老截图工具 / CopyFromScreen）对排除窗口拿到的是**黑块**而不是透明 ——
            // 所以它只是加冕，不能替代 suspend。DSHEH_OVERLAY_NO_CAPTURE=0 可整体关掉。
            if (NoCaptureEnabled())
            {
                try { Native.SetWindowDisplayAffinity(h, Native.WDA_EXCLUDEFROMCAPTURE); } catch { }
            }
            ready.Set();
            if (h == IntPtr.Zero) return;
            Native.SetTimer(h, new IntPtr(1), 40, IntPtr.Zero);
            // Esc 监听钩子装在 UI 线程上：低级键盘钩子的回调在装它的那个线程上跑，线程必须有消息循环（有）。
            try { hook = Native.SetWindowsHookExW(Native.WH_KEYBOARD_LL, hookProc, Native.GetModuleHandleW(null), 0); }
            catch { }
            Native.MSG m;
            while (Native.GetMessage(out m, IntPtr.Zero, 0, 0))
            {
                Native.TranslateMessage(ref m);
                Native.DispatchMessageW(ref m);
                bool quit;
                lock (Sync) quit = ctx.Quit;
                if (quit) break;
            }
            Native.DestroyWindow(h);
        }

        static readonly WndProcDelegate proc = WndProc;

        delegate IntPtr WndProcDelegate(IntPtr h, uint msg, IntPtr w, IntPtr l);

        static IntPtr WndProc(IntPtr h, uint msg, IntPtr w, IntPtr l)
        {
            try
            {
                if (msg == Native.WM_APP_WAKE) { Pump(h); return IntPtr.Zero; }
                if (msg == Native.WM_APP_STOPPED) { Pump(h); AnnounceStop(); return IntPtr.Zero; }
                if (msg == Native.WM_TIMER) { Pump(h); return IntPtr.Zero; }
            }
            catch (Exception error)
            {
                lock (Sync) { ctx.LastError = error.Message; }
            }
            return Native.DefWindowProcW(h, msg, w, l);
        }

        static void Pump(IntPtr h)
        {
            Spec spec;
            bool quit;
            bool draw;
            bool banner;
            lock (Sync)
            {
                // arm 到期自动解除：Node 每个动作续一次；过期就不再算「正在操作」
                if (ctx.EscArmed && NowMs() > ctx.EscArmedUntil) ctx.EscArmed = false;
                // 被压住（截图/差分期间）：排队中的框也直接作废，别等 Resume 之后冒出来
                if (ctx.Suppressed) ctx.Current = null;
                spec = ctx.Current; quit = ctx.Quit; draw = ctx.Draw;
                // 横幅：Esc 正在监听、且没被 hide / 截图压住，才画。它有自己的 TTL（默认 15 s，每个写动作续期），
                // 所以动作标签 900 ms 就淡掉了，人还能看见「Esc 可以停」。
                banner = draw && !ctx.Hidden && !ctx.Suppressed && ctx.EscArmed && !ctx.EscPaused && NowMs() < ctx.BannerUntil;
            }
            if (quit) { Native.PostMessageW(h, 0x0012 /* WM_QUIT */, IntPtr.Zero, IntPtr.Zero); return; }
            if (spec != null && !draw) spec = null;   // 只守 Esc、不画蓝框
            if (spec != null)
            {
                long age = NowMs() - spec.Born;
                if (age >= spec.Ttl) { lock (Sync) ctx.Current = null; spec = null; }
            }
            if (spec == null && !banner)
            {
                bool wasVisible;
                long painted;
                lock (Sync) { wasVisible = ctx.Visible; ctx.Visible = false; ctx.Dirty = false; painted = ctx.PaintedBorn; ctx.PaintedBorn = -1; ctx.BannerPainted = false; }
                if (wasVisible) Native.ShowWindow(h, 0);
                if (painted >= 0) ReleaseLayer();
                return;
            }
            int alpha;
            if (spec == null)
            {
                // 只剩横幅：用更实的不透明度，让「怎么停」一眼看见（蓝框仍然是固定的 153，不跟着变）。
                alpha = 235;
            }
            else
            {
                long remain = spec.Ttl - (NowMs() - spec.Born);
                int fade = remain < 260 ? (int)Math.Max(0, 255 * remain / 260) : 255;
                // 整层不透明度**固定 60%**（用户 2026-11-09 定：不要呼吸，也不要淡光，只要一条半透明的蓝线）。
                // 笔的 alpha 已经是 255，所以 153/255 = 60% 就是屏幕上看到的不透明度；尾巴仍然淡出。
                const int BaseAlpha = 153;
                alpha = Math.Max(0, Math.Min(fade, BaseAlpha));
            }
            long born = spec == null ? -2 : spec.Born;
            bool needBuild;
            lock (Sync) needBuild = ctx.PaintedBorn != born || ctx.BannerPainted != banner || ctx.LayerBmp == IntPtr.Zero;
            if (needBuild) BuildLayer(h, spec, banner);
            Present(h, alpha);
        }

        /// <summary>
        /// 圆角矩形路径（0.11.1 三次）：四段 90° 弧 + 四条直边，半径 r 是**中心线**的半径。
        /// 用 DrawPath 而不是 DrawRectangle —— 后者只能画直角；同一支笔描出来的线宽处处相同。
        /// </summary>
        static GraphicsPath RoundedPath(RectangleF r, float radius)
        {
            var path = new GraphicsPath();
            float w = r.Width, h = r.Height;
            float d = Math.Min(radius * 2f, Math.Min(w, h));   // 半径不能超过短边的一半
            if (d <= 1f)
            {
                path.AddRectangle(r);
                return path;
            }
            float x = r.X, y = r.Y;
            path.AddArc(x, y, d, d, 180f, 90f);                       // 左上
            path.AddArc(x + w - d, y, d, d, 270f, 90f);               // 右上
            path.AddArc(x + w - d, y + h - d, d, d, 0f, 90f);         // 右下
            path.AddArc(x, y + h - d, d, d, 90f, 90f);                // 左下
            path.CloseFigure();
            return path;
        }

        /// <summary>
        /// 画整层内容：**被操作窗口**的蓝框（拿不到窗口才退回整屏）+ 指针 + 标签 + Esc 常驻横幅。
        /// spec 为 null 时只画横幅（Esc 监听着、但没有正在进行的动作）。
        /// 画一次缓存成 GDI 位图，之后每帧只换不透明度。
        /// </summary>
        static void BuildLayer(IntPtr h, Spec spec, bool banner)
        {
            ReleaseLayer();
            Rectangle vs = SystemInformation.VirtualScreen;
            if (vs.Width <= 0 || vs.Height <= 0) vs = new Rectangle(0, 0, 1920, 1080);
            Rectangle frameRect = Rectangle.Empty;
            bool followed = false;
            bool hasLabel = false;
            Rectangle label = Rectangle.Empty;
            if (spec != null)
            {
                // 蓝框画在哪：先试被操作的窗口，退一步才整屏（0.11.0 用户要求「跟着点击窗口走」）
                Rectangle win = FrameFor(spec, vs);
                followed = win.Width > 8 && win.Height > 8;
                if (followed) frameRect = win;
                else frameRect = Rectangle.FromLTRB(vs.Left + 3, vs.Top + 3, vs.Right - 4, vs.Bottom - 4);
                hasLabel = !string.IsNullOrEmpty(spec.Label);
                Size textSize = Size.Empty;
                if (hasLabel)
                {
                    using (var probeFont = MakeFont()) textSize = TextRenderer.MeasureText(spec.Label, probeFont);
                }
                int labelH = 22;
                int labelW = Math.Max(96, textSize.Width + 18);
                int lx = spec.PX + 14;
                int ly = spec.PY - labelH - 12;
                if (lx + labelW > vs.Right - 8) lx = spec.PX - labelW - 14;
                if (ly < vs.Top + 8) ly = spec.PY + 16;
                if (lx < vs.Left + 8) lx = vs.Left + 8;
                label = new Rectangle(lx, ly, labelW, labelH);
            }

            using (var bmp = new Bitmap(vs.Width, vs.Height, PixelFormat.Format32bppArgb))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
                g.Clear(Color.Transparent);
                var offset = new Matrix();
                offset.Translate(-vs.X, -vs.Y);
                g.Transform = offset;

                if (spec != null)
                {
                    // 边框：贴着目标窗口（拿不到窗口就整屏）。**整圈同一宽度**（0.11.1）：原来四个角上另有 9px 的
                    // L 形加粗臂（臂长最多 117px），与 5px 的边身差一倍，用户反馈「有些地方粗有些地方细」。
                    // **只要蓝线本身**（0.11.1 二次）：原来外圈还有一圈 15px / alpha64 的淡光，中心落在蓝线上，
                    // 因此内外各铺 7.5px —— 用户看到「内外都有一层透明的」，实测 x=250..254 与 x=260..264 都是
                    // 那层光。现在不画光，只留一条实心蓝线，整层不透明度固定 60%（见 UI 循环里的 BaseAlpha）。
                    // **四个角是圆角**（0.11.1 三次）：半径 8px（用户 2026-11-09 二次调整：「圆角曲率小一点」，
                    // 从 12 降到 8），走 GraphicsPath 的四段 90° 弧，直线段照旧 5px、转角处同一支笔同一宽度
                    // （不要再退回 DrawRectangle —— 那是直角）。
                    var frame = new RectangleF(frameRect.X + 2f, frameRect.Y + 2f, frameRect.Width - 4f, frameRect.Height - 4f);
                    using (var pen = new Pen(Color.FromArgb(255, 47, 128, 237), 5f))
                    using (var path = RoundedPath(frame, 8f))
                    {
                        g.DrawPath(pen, path);
                    }

                    // 鼠标样式：两圈水波 + 经典箭头（白填充、深色描边）
                    using (var ring = new Pen(Color.FromArgb(130, 47, 128, 237), 1.8f)) g.DrawEllipse(ring, spec.PX - 12, spec.PY - 12, 24, 24);
                    using (var ring2 = new Pen(Color.FromArgb(60, 47, 128, 237), 1.2f)) g.DrawEllipse(ring2, spec.PX - 19, spec.PY - 19, 38, 38);
                    var arrow = new PointF[]
                    {
                        new PointF(spec.PX, spec.PY),
                        new PointF(spec.PX, spec.PY + 15),
                        new PointF(spec.PX + 4.2f, spec.PY + 11.2f),
                        new PointF(spec.PX + 6.8f, spec.PY + 17.5f),
                        new PointF(spec.PX + 9.8f, spec.PY + 16.2f),
                        new PointF(spec.PX + 7.2f, spec.PY + 10.1f),
                        new PointF(spec.PX + 11.6f, spec.PY + 9.8f),
                    };
                    using (var white = new SolidBrush(Color.FromArgb(245, 255, 255, 255)))
                    using (var outline = new Pen(Color.FromArgb(235, 20, 26, 38), 1.4f))
                    {
                        g.FillPolygon(white, arrow);
                        g.DrawPolygon(outline, arrow);
                    }
                    if (hasLabel)
                    {
                        using (var path = Rounded(new RectangleF(label.X + 0.5f, label.Y + 0.5f, label.Width - 1f, label.Height - 1f), 5f))
                        using (var bg = new SolidBrush(Color.FromArgb(242, 23, 105, 210)))
                        using (var font = MakeFont())
                        using (var fg = new SolidBrush(Color.FromArgb(255, 255, 255, 255)))
                        using (var fmt = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                        {
                            g.FillPath(bg, path);
                            g.DrawString(spec.Label, font, fg, new RectangleF(label.X, label.Y, label.Width, label.Height), fmt);
                        }
                    }
                }
                if (banner) DrawBanner(g, vs);

                IntPtr screenDc = Native.GetDC(IntPtr.Zero);
                IntPtr memDc = Native.CreateCompatibleDC(screenDc);
                IntPtr hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
                IntPtr previous = Native.SelectObject(memDc, hBitmap);
                Native.ReleaseDC(IntPtr.Zero, screenDc);
                lock (Sync)
                {
                    ctx.LayerDc = memDc;
                    ctx.LayerBmp = hBitmap;
                    ctx.LayerOld = previous;
                    ctx.LayerBox = vs;
                    ctx.LastFrame = frameRect;
                    ctx.LastFollowed = followed;
                    ctx.PaintedBorn = spec == null ? -2 : spec.Born;   // -2 = 这一层是「只有横幅」
                    ctx.BannerPainted = banner;
                    ctx.Dirty = false;
                }
            }
        }

        /// <summary>把缓存的整层按当前不透明度贴到屏幕上（每帧只做这一步）。</summary>
        static void Present(IntPtr h, int alpha)
        {
            IntPtr dc;
            Rectangle box;
            lock (Sync) { dc = ctx.LayerDc; box = ctx.LayerBox; }
            if (dc == IntPtr.Zero || box.Width <= 0 || box.Height <= 0) return;
            var size = new Native.SIZE { cx = box.Width, cy = box.Height };
            var dst = new Native.POINT { x = box.X, y = box.Y };
            var src = new Native.POINT { x = 0, y = 0 };
            var blend = new Native.BLEND { op = 0, flags = 0, alpha = (byte)Math.Max(0, Math.Min(255, alpha)), format = 1 };
            bool shown;
            lock (Sync) shown = ctx.Visible;
            if (!shown)
            {
                Native.SetWindowPos(h, new IntPtr(-1), box.X, box.Y, box.Width, box.Height, 0x0010 /* SWP_NOACTIVATE */);
                Native.ShowWindow(h, Native.SW_SHOWNOACTIVATE);
            }
            if (!Native.UpdateLayeredWindow(h, IntPtr.Zero, ref dst, ref size, dc, ref src, 0, ref blend, Native.ULW_ALPHA))
            {
                lock (Sync) ctx.LastError = "UpdateLayeredWindow failed: " + Marshal.GetLastWin32Error();
                return;
            }
            lock (Sync) { ctx.Paints++; ctx.Visible = true; ctx.LastRect = box; ctx.Alpha = Math.Max(0, Math.Min(255, alpha)); }
        }

        static void ReleaseLayer()
        {
            IntPtr dc, hb, old;
            lock (Sync) { dc = ctx.LayerDc; hb = ctx.LayerBmp; old = ctx.LayerOld; ctx.LayerDc = IntPtr.Zero; ctx.LayerBmp = IntPtr.Zero; ctx.LayerOld = IntPtr.Zero; }
            try
            {
                if (dc != IntPtr.Zero)
                {
                    if (old != IntPtr.Zero) Native.SelectObject(dc, old);
                    Native.DeleteDC(dc);
                }
                if (hb != IntPtr.Zero) Native.DeleteObject(hb);
            }
            catch { }
        }

        static Font MakeFont()
        {
            try { return new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point); }
            catch { return new Font(FontFamily.GenericSansSerif, 9.5f, FontStyle.Regular, GraphicsUnit.Point); }
        }

        static Font BannerFont()
        {
            try { return new Font("Microsoft YaHei UI", 10.5f, FontStyle.Bold, GraphicsUnit.Point); }
            catch { return new Font(FontFamily.GenericSansSerif, 10.5f, FontStyle.Bold, GraphicsUnit.Point); }
        }

        /// <summary>
        /// 顶部常驻横幅（0.60.0）：告诉人「现在是我在操作，按 Esc 随时能停」。
        /// 深色条 + 白字 + 一颗 Esc 键帽，固定在**鼠标所在那块屏**的最上沿居中（2026-11-23 用户定：
        /// 贴边，原来留 12px 悬浮）；窗口本来就点击穿透，不挡操作。
        /// 多屏时虚拟屏的几何中心常常落在两台显示器的缝里，所以按鼠标位置挑屏，挑不到再退回整块虚拟屏。
        /// </summary>
        static void DrawBanner(Graphics g, Rectangle vs)
        {
            string title = string.IsNullOrEmpty(ctx.BannerTitle) ? "AI见行正在操作" : ctx.BannerTitle;
            string hint = string.IsNullOrEmpty(ctx.BannerHint) ? "随时终止" : ctx.BannerHint;
            if (title.Length > 40) title = title.Substring(0, 40);
            if (hint.Length > 40) hint = hint.Substring(0, 40);
            Rectangle area = vs;
            try
            {
                Rectangle screen = Screen.FromPoint(Cursor.Position).Bounds;
                if (screen.Width > 100 && screen.Height > 80) area = screen;
            }
            catch { }
            using (var font = BannerFont())
            {
                Size t1 = TextRenderer.MeasureText(title, font);
                Size t2 = TextRenderer.MeasureText(hint, font);
                const int keyW = 38, keyH = 24, gap = 9, padX = 15, barH = 40;
                int w = padX * 2 + t1.Width + gap + keyW + gap + t2.Width;
                int maxW = Math.Max(220, area.Width - 24);
                if (w > maxW) w = maxW;
                int x = area.Left + Math.Max(12, (area.Width - w) / 2);
                // 2026-11-23 用户定：贴到屏幕最上沿（原来是 +12 悬浮，看起来像压在标签栏上）；
                // 顶部两角跟着屏幕边裁平 —— 圆角只留下面两个，贴边才像「贴在边上的条」。
                int y = area.Top;
                using (var fmt = new StringFormat { LineAlignment = StringAlignment.Center })
                using (var fg = new SolidBrush(Color.FromArgb(255, 255, 255, 255)))
                using (var bg = new SolidBrush(Color.FromArgb(235, 20, 26, 38)))
                using (var path = RoundedBottom(new RectangleF(x, y, w, barH), 10f))
                {
                    g.FillPath(bg, path);
                    using (var edge = new Pen(Color.FromArgb(70, 255, 255, 255), 1f)) g.DrawPath(edge, path);
                    g.DrawString(title, font, fg, new RectangleF(x + padX, y, t1.Width, barH), fmt);

                    var key = new RectangleF(x + padX + t1.Width + gap, y + (barH - keyH) / 2f, keyW, keyH);
                    using (var kbg = new SolidBrush(Color.FromArgb(245, 255, 255, 255)))
                    using (var kpath = Rounded(key, 5f))
                    {
                        g.FillPath(kbg, kpath);
                        using (var kedge = new Pen(Color.FromArgb(220, 20, 26, 38), 1f)) g.DrawPath(kedge, kpath);
                    }
                    using (var kfg = new SolidBrush(Color.FromArgb(255, 20, 26, 38)))
                    using (var kfmt = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                    {
                        g.DrawString("Esc", font, kfg, key, kfmt);
                    }
                    g.DrawString(hint, font, fg, new RectangleF(x + padX + t1.Width + gap + keyW + gap, y, t2.Width, barH), fmt);
                }
            }
        }

        static GraphicsPath Rounded(RectangleF r, float radius)
        {
            var path = new GraphicsPath();
            float d = radius * 2;
            if (r.Width <= d || r.Height <= d) { path.AddRectangle(r); return path; }
            path.AddArc(r.X, r.Y, d, d, 180, 90);
            path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        /// <summary>
        /// 只有下面两个角是圆的（顶部贴屏幕边，必须平）：贴边横幅用它，别用四角圆 ——
        /// 贴到 y=0 还留上圆角，左上/右上会露出桌面背景，看起来像「没贴住」。
        /// </summary>
        static GraphicsPath RoundedBottom(RectangleF r, float radius)
        {
            var path = new GraphicsPath();
            float d = radius * 2;
            if (r.Width <= d || r.Height <= d) { path.AddRectangle(r); return path; }
            path.AddLine(r.X, r.Y, r.Right, r.Y);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }
}
'@

Add-Type -TypeDefinition $cs -ReferencedAssemblies System.Drawing, System.Windows.Forms

$latchPath = ''
if ($env:DSHEH_OVERLAY_LATCH) { $latchPath = [string]$env:DSHEH_OVERLAY_LATCH }
[DshOverlay.Host]::Start($latchPath)

function Reply([string]$json) {
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

Reply '{"ok":true,"kind":"ready"}'

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }
  try {
    $req = $line | ConvertFrom-Json
    switch ($req.op) {
      'mark' {
        $label = ''
        if ($null -ne $req.label) { $label = [string]$req.label }
        # hwnd = 被操作的顶层窗口：蓝框跟着它的矩形走；缺省/0 时退回整屏框
        $frameHwnd = [IntPtr]::Zero
        if ($null -ne $req.hwnd) { $n = [int64]$req.hwnd; if ($n -gt 0) { $frameHwnd = [IntPtr]$n } }
        $framePid = 0
        if ($null -ne $req.pid) { $framePid = [int]$req.pid }
        [DshOverlay.Host]::Mark([int]$req.x, [int]$req.y, [int]$req.w, [int]$req.h, [int]$req.px, [int]$req.py, [int]$req.ttl, $label, $frameHwnd, $framePid)
        $st = [DshOverlay.Host]::Status()
        Reply ($st.Replace('"kind":"status"', '"kind":"mark"'))
      }
      'hide' {
        [DshOverlay.Host]::Hide()
        Start-Sleep -Milliseconds 60
        $st = [DshOverlay.Host]::Status()
        Reply ($st.Replace('"kind":"status"', '"kind":"hide"'))
      }
      'suspend' {
        # 截图/差分前压住整层（语义同 hide，Node 侧截图入口统一发这个）：横幅连 TTL 一起清掉，
        # 之后晚到的 mark 也不会让它复活，直到 resume 或下一个 arm。
        [DshOverlay.Host]::Hide()
        Start-Sleep -Milliseconds 60
        $st = [DshOverlay.Host]::Status()
        Reply ($st.Replace('"kind":"status"', '"kind":"suspend"'))
      }
      'resume' {
        [DshOverlay.Host]::Resume()
        $st = [DshOverlay.Host]::Status()
        Reply ($st.Replace('"kind":"status"', '"kind":"resume"'))
      }
      'status' { Reply ([DshOverlay.Host]::Status()) }
      'release' {
        # Node 侧收尾/重连时补一次：后端进程可能已经被掐掉，提示层还活着。
        [DshOverlay.Host]::ReleaseInput()
        Reply '{"ok":true,"kind":"release"}'
      }
      'arm' {
        # Node 在每个「会碰屏幕」的动作前发一次：ttl 内按 Esc 算断开控制；draw=false 时只守 Esc 不画框；
        # injected=true 只给测试用（SendInput 发的 Esc 也认），真机永远 false。
        $ttl = 45000
        if ($null -ne $req.ttl) { $ttl = [int]$req.ttl }
        $draw = $true
        if ($null -ne $req.draw) { $draw = [bool]$req.draw }
        $injected = $false
        if ($null -ne $req.injected) { $injected = [bool]$req.injected }
        # 常驻横幅（0.60.0）：每次写动作续期一次，默认 15 s；文案可由 Node 覆盖（独立端/本地化）。
        $bannerMs = 15000
        if ($null -ne $req.bannerMs) { $bannerMs = [int]$req.bannerMs }
        $bannerTitle = ''
        if ($null -ne $req.bannerTitle) { $bannerTitle = [string]$req.bannerTitle }
        $bannerHint = ''
        if ($null -ne $req.bannerHint) { $bannerHint = [string]$req.bannerHint }
        [DshOverlay.Host]::Arm([long]$ttl, $draw, $injected, [long]$bannerMs, $bannerTitle, $bannerHint)
        $st = [DshOverlay.Host]::Status()
        Reply ($st.Replace('"kind":"status"', '"kind":"arm"'))
      }
      'disarm' {
        [DshOverlay.Host]::Disarm()
        $st = [DshOverlay.Host]::Status()
        Reply ($st.Replace('"kind":"status"', '"kind":"disarm"'))
      }
      'clear-stop' {
        [DshOverlay.Host]::ClearStop()
        $st = [DshOverlay.Host]::Status()
        Reply ($st.Replace('"kind":"status"', '"kind":"clear-stop"'))
      }
      'quit' { [DshOverlay.Host]::Quit(); Reply '{"ok":true,"kind":"quit"}'; break }
      default { Reply ('{"ok":false,"error":"unknown op","kind":"error"}') }
    }
  } catch {
    $msg = $_.Exception.Message.Replace('\\', '\\\\').Replace('"', '\"')
    Reply ('{"ok":false,"kind":"error","error":"' + $msg + '"}')
  }
}
