# -*- coding: utf-8 -*-
"""金蝶 BOS 集成开发平台（Kingdee.BOS.IDE.exe）驱动工具箱。

设计口径 / 实测坐标 / 踩过的坑：见同级 ../reference/BOS集成开发平台驱动口径.md
用法（run_python 里）：
    import sys; sys.path.append(r"<本目录>")
    import bos_ide as b
    pid  = b.find_pid()
    main = b.main_window(pid)
    surf = b.find_design_surface(pid)
    print(b.probe_controls(surf), b.dialogs(pid))

重要前提：本模块进程是 DPI-unaware，所以 GetWindowRect / SetCursorPos / BitBlt
全部在「虚拟 DIP 空间」，与截图坐标、点击坐标一致 —— 全模块统一用这一套坐标。
"""
import base64
import ctypes
import ctypes.wintypes as wt
import hashlib
import json
import os
import subprocess
import tempfile
import time
from ctypes import wintypes

u32 = ctypes.windll.user32
g32 = ctypes.windll.gdi32

HERE = os.path.dirname(os.path.abspath(__file__))
OCR_PS1 = os.path.join(HERE, "ocr.ps1")

# MSAA 读自绘控件（同目录 msaa_win.py，纯 ctypes）：树行 / 属性格的真字与矩形都从它来。
# 拿不到就退回 OCR（单文件被拿走用、或环境不允许 COM 时不该整块崩）。
try:
    import msaa_win as _msaa
except Exception:                                    # noqa: BLE001
    _msaa = None


# ---------------------------------------------------------------- 基础 Win32
class RECT(ctypes.Structure):
    _fields_ = [("l", ctypes.c_long), ("t", ctypes.c_long),
                ("r", ctypes.c_long), ("b", ctypes.c_long)]


class POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
                ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.c_size_t),        # ULONG_PTR
                ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD),
                ("szExeFile", wintypes.WCHAR * 260)]


TH32CS_SNAPPROCESS = 0x00000002
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

try:
    _k32 = ctypes.windll.kernel32
    _k32.CreateToolhelp32Snapshot.restype = ctypes.c_void_p
    _k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    _k32.Process32FirstW.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESSENTRY32W)]
    _k32.Process32NextW.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESSENTRY32W)]
    _k32.CloseHandle.argtypes = [ctypes.c_void_p]
except Exception:                                    # noqa: BLE001
    _k32 = None


def process_snapshot():
    """一次 Toolhelp32 快照 → [(exe 文件名, pid)]。

    0.92.0：`find_pid()` 原来每次起一个 `powershell.exe` 去问 `Get-Process`，
    实测 **1.1–1.3 s/次**（PowerShell 冷启动）—— 一段活里 83 次调用光这一步就吃掉
    约 100 s，是当时「每次 3.0 s」的大头。快照这条路是纯 ctypes，实测 **<5 ms**。
    """
    if _k32 is None:
        raise RuntimeError("kernel32 不可用")
    snap = _k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or snap == INVALID_HANDLE_VALUE:
        raise RuntimeError("CreateToolhelp32Snapshot 失败")
    out = []
    try:
        e = PROCESSENTRY32W()
        e.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        ok = _k32.Process32FirstW(snap, ctypes.byref(e))
        while ok:
            out.append((e.szExeFile, int(e.th32ProcessID)))
            ok = _k32.Process32NextW(snap, ctypes.byref(e))
    finally:
        _k32.CloseHandle(snap)
    return out


# WindowFromPoint 收结构体、返回句柄：不钉 argtypes/restype 时 ctypes 按 int 解释，
# 在 64 位下句柄会被截断（「按 box 找窗口」会随机找不到）——2026-11-26 显式钉死。
u32.WindowFromPoint.argtypes = [POINT]
u32.WindowFromPoint.restype = ctypes.c_void_p
u32.GetAncestor.argtypes = [ctypes.c_void_p, ctypes.c_uint]
u32.GetAncestor.restype = ctypes.c_void_p


WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)


def win_text(h):
    buf = ctypes.create_unicode_buffer(1024)
    u32.GetWindowTextW(h, buf, 1024)
    return buf.value.replace("\r", " ").replace("\n", " ")


def win_class(h):
    buf = ctypes.create_unicode_buffer(256)
    u32.GetClassNameW(h, buf, 256)
    return (buf.value.replace("WindowsForms10.", "")
            .replace(".app.0.9fe31_r6_ad1", ""))


def win_rect(h):
    r = RECT()
    u32.GetWindowRect(h, ctypes.byref(r))
    return (r.l, r.t, r.r, r.b)


def win_box(h):
    """(x, y, w, h) —— shot() 需要的形式。"""
    r = win_rect(h)
    return (r[0], r[1], r[2] - r[0], r[3] - r[1])


def win_center(h):
    r = win_rect(h)
    return ((r[0] + r[2]) // 2, (r[1] + r[3]) // 2)


def children(h):
    out = []

    def cb(ch, lp):
        out.append(ch)
        return True

    u32.EnumChildWindows(h, WNDENUMPROC(cb), 0)
    return [c for c in out if u32.GetParent(c) == h]


def descendants(h, max_depth=12):
    out, stack = [], [(h, 0)]
    while stack:
        cur, d = stack.pop()
        if d >= max_depth:
            continue
        for c in children(cur):
            out.append(c)
            stack.append((c, d + 1))
    return out


def all_windows(pid=None):
    out = []

    def cb(h, lp):
        p = wintypes.DWORD()
        u32.GetWindowThreadProcessId(h, ctypes.byref(p))
        if pid is None or p.value == pid:
            out.append(h)
        return True

    u32.EnumWindows(WNDENUMPROC(cb), 0)
    return out


def find_windows(pid, title_sub=""):
    return [h for h in all_windows(pid) if title_sub in win_text(h)]


def window_pid(h):
    p = wintypes.DWORD()
    u32.GetWindowThreadProcessId(h, ctypes.byref(p))
    return p.value


def find_pid(exe="Kingdee.BOS.IDE.exe", fallback_ps=True):
    """按进程名找 pid（不依赖窗口标题）。

    0.92.0：先用 Toolhelp32 快照（<5 ms）；只有快照不可用（老系统/受限环境）才退回
    起 `powershell.exe` 的老路（1.1–1.3 s）。`fallback_ps=False` 可强制只用快照
    （台架拿它量真实速度，不受兜底影响）。
    """
    name = exe if exe.lower().endswith(".exe") else exe + ".exe"
    try:
        for exe_name, pid in process_snapshot():
            if exe_name.lower() == name.lower():
                return pid
        return None                       # 快照是权威名单：名单里没有就是真没启动
    except Exception:                     # noqa: BLE001  快照不可用才走下面的老路
        if not fallback_ps:
            raise
    out = subprocess.run(
        ["powershell.exe", "-NoProfile", "-Command",
         "(Get-Process -Name '%s' -ErrorAction SilentlyContinue).Id" % name.replace(".exe", "")],
        capture_output=True, text=True)
    ids = [int(x) for x in out.stdout.split() if x.strip().isdigit()]
    return ids[0] if ids else None


def main_window(pid, exe_hint="金蝶云星空集成开发平台"):
    cands = [h for h in all_windows(pid) if u32.IsWindowVisible(h)]
    for h in cands:
        if exe_hint in win_text(h):
            return h
    return cands[0] if cands else None


def find_child_by_text(root, text):
    """在 root 的子孙里按窗口文字精确找（如左栏 "属性" 面板）。"""
    for c in descendants(root):
        if win_text(c).strip() == text:
            return c
    return None


def find_design_surface(pid, form_name=None, min_controls=10):
    """设计面：Window.8 里含控件、文字最贴合表单名的那个。

    实测窗口树（2026-11-11，采购退料单）：
        1117220 '采购退料单-_Default'  65  ← 设计器外壳（含工具条按钮）
        11273724 ''                     58  ← 画布
        4130448  '采购退料单'           58  ← ★设计面（控件计数用它）
        4064752  '基本信息'             31  ← 表头实体容器
        1381520  '其他'                 25  ← 当前页签容器
    所以规则：优先 win_text 完全等于表单名，其次"文字非空且不含 Default"里控件最多的。
    """
    main = main_window(pid) or 0
    cands = []
    for h in descendants(main):
        if not win_class(h).startswith("Window.8"):
            continue
        n = probe_controls(h)
        if n >= min_controls:
            cands.append((h, win_text(h).strip(), n))
    if form_name:
        exact = [c for c in cands if c[1] == form_name]
        if exact:
            return exact[0][0]
        pref = [c for c in cands if c[1].startswith(form_name)]
        if pref:
            return max(pref, key=lambda c: c[2])[0]
    named = [c for c in cands if c[1] and "Default" not in c[1]]
    return max(named, key=lambda c: c[2])[0] if named else None


# ---------------------------------------------------------------- 截图
def virtual_screen():
    return (u32.GetSystemMetrics(76), u32.GetSystemMetrics(77),
            u32.GetSystemMetrics(78), u32.GetSystemMetrics(79))


def shot(box=None, path=None):
    """全屏 BitBlt 后 crop。box=(x,y,w,h) 用本模块统一的 DIP 坐标。

    ⚠ 不要用 PrintWindow/单窗口截图判断"界面是否刷新"——BOS/DevExpress 会返回缓存帧。
    """
    from PIL import Image
    ssrc = u32.GetDC(0)
    vx, vy, vw, vh = virtual_screen()
    x, y, w, h = box or (vx, vy, vw, vh)
    mdc = g32.CreateCompatibleDC(ssrc)
    bmp = g32.CreateCompatibleBitmap(ssrc, w, h)
    g32.SelectObject(mdc, bmp)
    g32.BitBlt(mdc, 0, 0, w, h, ssrc, x, y, 0x00CC0020)

    class BIH(ctypes.Structure):
        _fields_ = [("biSize", wt.DWORD), ("biWidth", ctypes.c_long),
                    ("biHeight", ctypes.c_long), ("biPlanes", wt.WORD),
                    ("biBitCount", wt.WORD), ("biCompression", wt.DWORD),
                    ("biSizeImage", wt.DWORD), ("biXPelsPerMeter", ctypes.c_long),
                    ("biYPelsPerMeter", ctypes.c_long), ("biClrUsed", wt.DWORD),
                    ("biClrImportant", wt.DWORD)]

    bi = BIH()
    bi.biSize = ctypes.sizeof(BIH)
    bi.biWidth, bi.biHeight = w, -h
    bi.biPlanes, bi.biBitCount, bi.biCompression = 1, 32, 0
    buf = ctypes.create_string_buffer(w * h * 4)
    g32.GetDIBits(mdc, bmp, 0, h, buf, ctypes.byref(bi), 0)
    img = Image.frombuffer("RGBA", (w, h), buf, "raw", "BGRA", 0, 1).convert("RGB")
    g32.DeleteObject(bmp)
    g32.DeleteDC(mdc)
    u32.ReleaseDC(0, ssrc)
    if path:
        img.save(path)
    return img


def shot_sha(img):
    return hashlib.sha256(img.tobytes()).hexdigest()


def shot_fresh(box, path=None, retry=3, wait=0.35):
    """截到"与上一帧不同"为止（界面重绘有延迟时用）。"""
    prev = None
    img = None
    for _ in range(retry + 1):
        time.sleep(wait)
        img = shot(box, path)
        cur = shot_sha(img)
        if prev is None or cur != prev:
            prev = cur
        else:
            break
    return img


# ---------------------------------------------------------------- 鼠标
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010


def move(x, y):
    u32.SetCursorPos(int(x), int(y))
    time.sleep(0.08)


def click(x, y, right=False, double=False, settle=0.12):
    move(x, y)
    down = MOUSEEVENTF_RIGHTDOWN if right else MOUSEEVENTF_LEFTDOWN
    up = MOUSEEVENTF_RIGHTUP if right else MOUSEEVENTF_LEFTUP
    u32.mouse_event(down, 0, 0, 0, 0)
    time.sleep(0.06)
    u32.mouse_event(up, 0, 0, 0, 0)
    time.sleep(settle)
    if double:
        u32.mouse_event(down, 0, 0, 0, 0)
        time.sleep(0.05)
        u32.mouse_event(up, 0, 0, 0, 0)
        time.sleep(settle)


def click_hwnd(h, right=False, double=False):
    click(*win_center(h), right=right, double=double)


def drag(x1, y1, x2, y2, steps=30, pause=0.035, pre=8, hold=0.5):
    """慢速拖放模板 —— BOS 工具箱 → 设计面 DnD 只有这个时序能成。

    关键：按下后先小幅移动唤醒拖拽，再均速走完，落点停顿 hold 秒再松手。
    快拖（<15 步 / 无停顿）会静默失败；点一下再点画布也不会新增控件。
    """
    move(x1, y1)
    time.sleep(0.35)
    u32.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
    time.sleep(0.35)
    for i in range(1, pre + 1):
        u32.SetCursorPos(int(x1 + 10 * i), int(y1 + i))
        time.sleep(0.04)
    for i in range(1, steps + 1):
        u32.SetCursorPos(int(x1 + (x2 - x1) * i / steps),
                         int(y1 + (y2 - y1) * i / steps))
        time.sleep(pause)
    time.sleep(hold)
    u32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
    time.sleep(0.25)


# ---------------------------------------------------------------- 键盘 / 文本
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004
VK_RETURN, VK_ESCAPE, VK_TAB, VK_HOME = 0x0D, 0x1B, 0x09, 0x24
VK_CONTROL, VK_A, VK_V, VK_S, VK_Z, VK_C = 0x11, 0x41, 0x56, 0x53, 0x5A, 0x43


def press(vk, n=1, delay=0.08):
    for _ in range(n):
        u32.keybd_event(vk, 0, 0, 0)
        time.sleep(0.02)
        u32.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)
        time.sleep(delay)


def hotkey(mod, vk):
    u32.keybd_event(mod, 0, 0, 0)
    time.sleep(0.02)
    u32.keybd_event(vk, 0, 0, 0)
    time.sleep(0.02)
    u32.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)
    time.sleep(0.02)
    u32.keybd_event(mod, 0, KEYEVENTF_KEYUP, 0)
    time.sleep(0.1)


def type_unicode(s, delay=0.02):
    """⚠ 慎用：BOS 属性格对 KEYEVENTF_UNICODE 的中文会串码（"审核人文本"→"i8° ,"）。
    只用于纯 ASCII 短串；中文一律 paste()。
    """
    for ch in s:
        u32.keybd_event(0, ord(ch), KEYEVENTF_UNICODE, 0)
        u32.keybd_event(0, ord(ch), KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, 0)
        time.sleep(delay)


CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002

try:                                    # 剪贴板句柄在 64 位下是 8 字节：不钉 restype 会被截断
    _k32.GlobalAlloc.restype = ctypes.c_void_p
    _k32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
    _k32.GlobalLock.restype = ctypes.c_void_p
    _k32.GlobalLock.argtypes = [ctypes.c_void_p]
    _k32.GlobalUnlock.argtypes = [ctypes.c_void_p]
    _k32.GlobalFree.argtypes = [ctypes.c_void_p]
    u32.OpenClipboard.argtypes = [ctypes.c_void_p]
    u32.SetClipboardData.restype = ctypes.c_void_p
    u32.SetClipboardData.argtypes = [wintypes.UINT, ctypes.c_void_p]
    u32.GetClipboardData.restype = ctypes.c_void_p
    u32.GetClipboardData.argtypes = [wintypes.UINT]
except Exception:                        # noqa: BLE001
    pass


def _clip_open(retries=20):
    for _ in range(retries):
        if u32.OpenClipboard(None):
            return True
        time.sleep(0.01)
    return False


def _clip_set_win32(text):
    """ctypes 直写剪贴板（CF_UNICODETEXT），失败返回 False。

    0.92.0：原来每次 `set_clipboard` 都起一个 `powershell.exe`（1.1–1.3 s）。
    改成 Win32 之后是 **<2 ms**，顺带把「PowerShell 按 OEM 936 解码导致中文乱码」
    那类坑彻底移出主路（老路只留作兜底）。
    """
    data = (text + "\0").encode("utf-16-le")
    h = _k32.GlobalAlloc(GMEM_MOVEABLE, len(data))
    if not h:
        return False
    p = _k32.GlobalLock(h)
    if not p:
        _k32.GlobalFree(h)
        return False
    try:
        ctypes.memmove(p, data, len(data))
    finally:
        _k32.GlobalUnlock(h)
    if not _clip_open():
        _k32.GlobalFree(h)
        return False
    try:
        u32.EmptyClipboard()
        if not u32.SetClipboardData(CF_UNICODETEXT, h):
            _k32.GlobalFree(h)
            return False
        return True                       # 所有权已交给系统，别再 GlobalFree
    finally:
        u32.CloseClipboard()


def _clip_get_win32():
    """ctypes 直读剪贴板；不是文本或打不开就返回 None（调用方兜底）。"""
    if not u32.IsClipboardFormatAvailable(CF_UNICODETEXT):
        return None
    if not _clip_open():
        return None
    try:
        h = u32.GetClipboardData(CF_UNICODETEXT)
        if not h:
            return None
        p = _k32.GlobalLock(h)
        if not p:
            return None
        try:
            return ctypes.wstring_at(p)
        finally:
            _k32.GlobalUnlock(h)
    finally:
        u32.CloseClipboard()


def set_clipboard(text):
    """把文本写进系统剪贴板（Unicode）。先走 Win32；不行才退回 PowerShell。"""
    if _clip_set_win32(text):
        return
    # 兜底（PowerShell 老路）的两个坑，2026-11-26 实测：
    # ①**不能**用 `Set-Clipboard -Value ([Console]::In.ReadToEnd())` 加 stdin 传文本 ——
    #   run_python 给 Python 注入 PYTHONUTF8=1，subprocess 按 UTF-8 写 stdin，而 PS 5.1 的
    #   [Console]::In 在管道下按 **OEM 936** 解码 → 剪贴板乱码（「采购订单」→「閲囪喘璁㈠崟」）；
    #   所以走 base64 命令行参数，纯 ASCII，不经过编码协商。
    # ②起一个 powershell.exe 要 1.1–1.3 s，所以这条路只当兜底，不再当主路。
    b64 = base64.b64encode(text.encode("utf-8")).decode("ascii")
    subprocess.run(
        ["powershell.exe", "-NoProfile", "-Command",
         "Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('%s')))" % b64],
        capture_output=True, timeout=15)
    time.sleep(0.15)


def paste(text=None):
    if text is not None:
        set_clipboard(text)
    hotkey(VK_CONTROL, VK_V)
    time.sleep(0.15)


def get_clipboard():
    """读系统剪贴板原文（先 Win32；不行再退回 PowerShell）。"""
    got = _clip_get_win32()
    if got is not None:
        return got.rstrip("\r\n")
    r = subprocess.run(
        ["powershell.exe", "-NoProfile", "-Command",
         "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw"],
        capture_output=True, text=True, encoding="utf-8", errors="replace")
    return (r.stdout or "").rstrip("\r\n")


# ---------------------------------------------------------------- OCR
# 认字走**见行引擎**（`see ocr`，随包 PP-OCRv6 飞桨），不再走 Windows.Media.Ocr。
# 为什么换（2026-11-26）：系统 OCR 把 BOS 属性面板的「测试文本」认成「呗刂试文本」，按它点就点偏；
# 同一张图上飞桨只错个别字，还带每行 score（低于 0.6 可以不信）。
# 分工不因此改变：MSAA 是**一手**（树行 / 属性格的真字与矩形），OCR 只在它读不到时兜底。
_ENGINE_CACHE = {"hwnd": 0, "at": 0.0, "lines": []}
# 一次引擎认字 ≈ 9 s（CLI 冷启动 + 整幅飞桨）。同一扇窗 5 s 内反复取（找树面板 → 找节点 → 切窗复核）
# 只花第一次的钱；at 记的是**返回之后**的时刻，别记调用开始（否则慢的那一次自己就把窗口期吃光了）。
_ENGINE_CACHE_TTL = 5.0


def _seeact_prefix():
    """找见行 CLI 的调用前缀：`[SeeAct.exe]` 或 `[node, ...\\bin\\cli.mjs]`。

    装好的机器（根下有 `SeeAct.exe` / `bin\\cli.mjs`）和源码树（`01、程序\\bin\\cli.mjs`）都认：
    从本文件往上最多 6 层找。环境变量 `SEEACT_CLI` 优先（技能被单独拷走时指过去）。
    返回 (prefix_list, 说明) —— 找不到返回 (None, 原因)，由调用方退回系统 OCR。
    """
    env = os.environ.get("SEEACT_CLI", "").strip()
    if env:
        if env.lower().endswith(".mjs"):
            return ["node", env], "SEEACT_CLI=" + env
        return [env], "SEEACT_CLI=" + env
    here = HERE
    for _ in range(6):
        here = os.path.dirname(here)
        if not here or here == os.path.dirname(here):
            break
        exe = os.path.join(here, "SeeAct.exe")
        cli = os.path.join(here, "bin", "cli.mjs")
        if os.path.isfile(cli):
            node = os.path.join(here, "runtime", "node", "node.exe")
            return ([node, cli] if os.path.isfile(node) else ["node", cli]), cli
        if os.path.isfile(exe):
            return [exe], exe
    return None, "找不到 SeeAct（装好的根目录里应有 SeeAct.exe 或 bin\\cli.mjs；可设 SEEACT_CLI）"


def _window_of_box(box):
    """box 中心点所在的**顶层窗口**（引擎按顶层窗口抓图，子面板也在它里面）。"""
    try:
        cx = int(box[0] + box[2] / 2)
        cy = int(box[1] + box[3] / 2)
        h = int(u32.WindowFromPoint(POINT(cx, cy)) or 0)
        root = int(u32.GetAncestor(h, 2) or 0) if h else 0        # GA_ROOT
        return root or h or int(u32.GetForegroundWindow() or 0)
    except Exception:                                            # noqa: BLE001
        return int(u32.GetForegroundWindow() or 0)


def ocr_via_engine(box=None, hwnd=None, timeout=90):
    """引擎认字：抓**目标顶层窗口**整幅 → 行框换算回本模块的 DIP 坐标 → 按 box 过滤。

    为什么换算：本模块（和截图/点击）在 DPI-unaware 的虚拟空间；引擎给的是**真屏幕像素**
    （175% 缩放下差 1.75 倍）。同一扇窗口两个矩形的比值就是这一屏的缩放，别写死。
    返回 {'lines': [{'t','x','y','w','h','score'}], 'engine': {...}} 或 None（引擎不可用 / 认字失败）。
    """
    prefix, where = _seeact_prefix()
    if not prefix:
        return None
    h = hwnd or (_window_of_box(box) if box else int(u32.GetForegroundWindow() or 0))
    if not h:
        return None
    # 工作目录用见行的根（引擎的锁 / 临时目录按它算）；这里是 `…\bin\cli.mjs` 的上两级，或 exe 所在目录
    cwd = (os.path.dirname(os.path.dirname(where)) if where.lower().endswith(".mjs")
           else os.path.dirname(where))
    vb = win_box(h)                                      # 虚拟坐标 (x, y, w, h)
    now = time.time()
    hit = _ENGINE_CACHE
    if hit["hwnd"] == h and now - hit["at"] < _ENGINE_CACHE_TTL:
        raw = {"lines": hit["lines"], "bounds": hit.get("bounds")}
    else:
        cmd = prefix + ["see", "ocr", "--windowId", "uia:hwnd:%d" % h,
                        "--lines", "--maxLines", "400", "--json"]
        try:
            r = subprocess.run(cmd, capture_output=True, timeout=timeout, cwd=cwd)
            text = (r.stdout or b"").decode("utf-8", "replace").strip()
            data = json.loads(text) if text.startswith("{") else {}
        except Exception:                                # noqa: BLE001
            return None
        meta = data.get("meta") or data
        if not data.get("ok") or not isinstance(meta.get("lines"), list):
            return None
        bounds = meta.get("imageBounds") or {}
        raw = {"lines": meta["lines"], "bounds": bounds}
        _ENGINE_CACHE.update({"hwnd": h, "at": time.time(), "lines": raw["lines"],
                              "bounds": bounds})

    bounds = raw.get("bounds") or {}
    bw, bh = float(bounds.get("w") or 0), float(bounds.get("h") or 0)
    sx = (bw / vb[2]) if (bw > 0 and vb[2] > 0) else 1.0
    sy = (bh / vb[3]) if (bh > 0 and vb[3] > 0) else 1.0
    ox, oy = float(bounds.get("x") or vb[0]), float(bounds.get("y") or vb[1])
    out = []
    for line in raw["lines"]:
        b = line.get("boundingBox") or {}
        if not b:
            continue
        x = vb[0] + (float(b.get("x", 0)) - ox) / sx
        y = vb[1] + (float(b.get("y", 0)) - oy) / sy
        w = float(b.get("width", 1)) / sx
        hh = float(b.get("height", 1)) / sy
        if box is not None:
            pad = 6
            if (x + w < box[0] - pad or x > box[0] + box[2] + pad
                    or y + hh < box[1] - pad or y > box[1] + box[3] + pad):
                continue
        out.append({"t": str(line.get("text", "")), "x": x, "y": y, "w": w, "h": hh,
                    "score": float(line.get("score") or 0)})
    return {"lines": out, "engine": {"hwnd": h, "scale": sx, "bounds": bounds}}


def _ocr_windows(img_or_path=None, box=None, scale=3):
    """老的系统 OCR 路（只在引擎不可用时兜底；错字多，别当主力）。"""
    from PIL import Image
    if isinstance(img_or_path, Image.Image):
        img = img_or_path
    elif box is not None:
        img = shot(box)
    else:
        img = Image.open(img_or_path)
    if img.mode != "RGB":
        img = img.convert("RGB")
    big = img.resize((img.width * scale, img.height * scale), Image.LANCZOS)
    fd, tmp = tempfile.mkstemp(suffix=".png")
    os.close(fd)
    big.save(tmp)
    try:
        r = subprocess.run(
            ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
             "-File", OCR_PS1, "-Path", tmp],
            capture_output=True, text=True, encoding="utf-8", errors="replace")
        data = json.loads(r.stdout.strip() or "{}")
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass
    ox, oy = (box[0], box[1]) if box else (0, 0)
    out = {"lines": [], "words": [], "source": "windows"}
    for key in ("lines", "words"):
        for it in data.get(key, []) or []:
            out[key].append({
                "t": it["t"],
                "x": ox + it["x"] / scale,
                "y": oy + it["y"] / scale,
                "w": it["w"] / scale,
                "h": it["h"] / scale,
            })
    return out


def ocr(img_or_path=None, box=None, scale=3, hwnd=None):
    """认字，返回 {'lines':[{t,x,y,w,h,score?}], 'words':[...], 'source': 'paddle'|'windows'}。

    box=(x,y,w,h) 屏幕 DIP 坐标：**主路**是引擎按目标窗口整幅认、再按 box 过滤（行框已换回 DIP）。
    hwnd 给了就钉住那扇窗（不给就按 box 中心点找、再用前台兜底）—— 窗口被别的窗盖住时，
    一定要给 hwnd：按点找会认到盖在上面的那扇（2026-11-26 实测：BOS 的 box 认出了 DSH 的字）。
    引擎不可用（没装见行 / 起了报错）才退回系统 OCR —— 那条只作最后兜底，错字多。
    """
    if box is not None or img_or_path is None:
        got = ocr_via_engine(box, hwnd=hwnd)
        if got is not None:
            words = [{"t": l["t"], "x": l["x"], "y": l["y"], "w": l["w"], "h": l["h"]}
                     for l in got["lines"]]
            return {"lines": got["lines"], "words": words, "source": "paddle",
                    "engine": got["engine"]}
    return _ocr_windows(img_or_path, box, scale)


def _norm(s):
    """OCR 匹配用归一化：去空格、去下划线两侧噪声、小写。"""
    return "".join(ch for ch in s if ch.isalnum()).lower()


def find_text(result, needle, key="lines", fuzzy=0.6):
    """在 OCR 结果里找文字（归一化 + 容错匹配）。

    为什么要容错：Windows OCR 对 BOS 属性面板的字会认错个别字（"字段名"→"享段名"、
    "F_UNW_SHRWB"→"F IJNW SHRWB"），精确匹配会漏。中文逐字加空格已由 _norm 消掉。
    """
    import difflib
    n = _norm(needle)
    if not n:
        return []
    hits = [b for b in result.get(key, []) if n in _norm(b["t"])]
    if hits:
        return hits
    out = []
    for b in result.get(key, []):
        t = _norm(b["t"])
        if not t:
            continue
        best = difflib.SequenceMatcher(None, n, t).ratio()
        if len(t) > len(n):
            for i in range(len(t) - len(n) + 1):
                best = max(best, difflib.SequenceMatcher(
                    None, n, t[i:i + len(n)]).ratio())
        if best >= fuzzy:
            out.append(b)
    return out


def text_at(result, x, y, pad=6):
    for b in result.get("lines", []):
        if b["x"] - pad <= x <= b["x"] + b["w"] + pad and b["y"] - pad <= y <= b["y"] + b["h"] + pad:
            return b["t"]
    return None


# ---------------------------------------------------------------- 项目树：组合动作
# 为什么要组合（2026-11-26 实测）：一次 run_python 只做一个原子动作（左键），
# 再起一次进程去右键，再起一次去截图 —— 单会话里这样「PS 交替」了 36 轮，
# run_python 55 次共 320 秒，其中大半是重复启动 + 每次重扫窗口。
# 把「找节点 → 左键 → 右键 → 点菜单 → 截图自证」收进一个函数，一轮做完。
TREE_PANEL_HINTS = ("项目", "解决方案")


def _looks_like_tree(h):
    """看面板**内容**像不像项目树（不能只信 UIA 文字）。

    2026-11-26 实测：设计器页签条那块窄窗口的 UIA 文字也叫「项目」，但屏幕上显示的是
    「采购订 ✅ ❌」——只按窗口名匹配就会把页签条当树，后面点标题/拖动/右键全打在错的东西上。
    判据用树里才会出现的节点痕迹；OCR 失败返回 True（不因读不到而排除，交给 navigate 兜底）。
    """
    try:
        res = ocr(box=win_box(h), hwnd=h)
    except Exception:
        return True
    n = _norm(" ".join(l["t"] for l in res.get("lines", [])))
    if not n:
        return False
    return any(k in n for k in ("kd", "解决方案", "单据", "基础资料", "业务对象"))


def find_tree_panel(pid):
    """BOS 左栏「项目」面板窗口（DevExpress 自绘，只有面板标题文字读得到）。

    ⚠ 2026-11-26 实测三条：
    1. BOS 可能**同时留着两个**——右边缘一条 73px 的窄条、中间一个 271×159 的浮出真面板，
       只取第一个会命中窄条；所以按「宽高都 ≥120 里面积最大」选。
    2. 同名窄条可能是**设计器页签条**（显示「采购订 ✅ ❌」），所以选完还要 `_looks_like_tree`
       按内容复核；复核不过就看下一个候选。
    3. **先用 MSAA 认角色**（1.1.47）：项目树的 MSAA 根角色是 `OUTLINE`，一认就准，
       不用靠窗口名 + OCR 猜；认不到才走 1/2 的旧路。
    """
    h = tree_panel_msaa(pid)
    if h:
        return h
    main = main_window(pid)
    cands = [c for c in descendants(main or 0)
             if win_text(c).strip() in TREE_PANEL_HINTS]
    if not cands:
        return None

    def area(h):
        r = win_box(h)
        return r[2] * r[3] if r[2] >= 120 and r[3] >= 120 else 0

    best = max(cands, key=area)
    if area(best) and not _looks_like_tree(best):
        for c in sorted(cands, key=area, reverse=True):
            if area(c) and _looks_like_tree(c):
                return c
    return best


def _hit_center(hit):
    return int(hit["x"] + hit["w"] / 2), int(hit["y"] + hit["h"] / 2)


# ---------------------------------------------------------------- MSAA 定位（1.1.47）
# BOS 是 DevExpress 自绘：UIA 只给 `NodeN`，OCR 又常把「测试文本」认成「呗刂试文本」。
# MSAA 能报出**树行 / 属性格的真字与矩形**，探路记录在
# `00、DSH助手\reports\BOS-MSAA探路-2026-11-26.md`；引擎侧同一个能力做成 `act({action:"msaa"})`。
# 注意 MSAA 只到自己 hwnd 边界，树和属性表都在**子窗口**里，所以这里按角色认窗口。
def msaa_panels(pid=None, main=None):
    """枚举子窗口的 MSAA 根角色 → [(hwnd, 角色名, box, 子节点数)]，**按面积升序**。

    按面积升序的理由：树 / 属性表都在窄栏里，小的先试，省得把整个设计面（1684×761）读一遍。
    成本：每扇窗口 2 次跨进程调用，整棵 BOS 约 100 扇 → 0.5 s 量级。
    """
    if _msaa is None:
        return []
    main = main or main_window(pid)
    out = []
    for h in descendants(main or 0):
        b = win_box(h)
        if b[2] < 40 or b[3] < 40:
            continue
        try:
            acc = _msaa.window_acc(h)
            role, _ = _msaa.read_geom(acc)
            n = _msaa.child_count(acc)
        except OSError:
            continue
        out.append((h, _msaa.ROLE.get(role, "ROLE_%d" % role), b, n))
    out.sort(key=lambda t: t[2][2] * t[2][3])
    return out


def tree_panel_msaa(pid=None):
    """认「项目树」：MSAA 根角色 OUTLINE、有内容、高度够。认不到返回 None（调用方退回 OCR）。"""
    for h, role, box, n in msaa_panels(pid):
        if role == "OUTLINE" and n >= 2 and box[3] >= 120:
            return h
    return None


def tree_find_msaa(panel, text, *, max_nodes=300, budget_ms=3500):
    """在树里按 `accValue` 找行 → 命中行的 `centre` 可直接点，`proof` 就是行上的真字。

    返回 {"x","y","proof","source":"msaa","box"} 或 None（找不到 / 屏外）。`max_nodes=300` 够盖住
    一屏能看见的行，再往下都是屏外的（rect 全 0、字也读不到，见 msaa_win 的说明）；
    找不到时把 `_LAST_MSAA` 留给人看是不是被预算截断了 —— 截断就该**滚动/展开树再找**，别当成没有这行。
    """
    global _LAST_MSAA
    if _msaa is None or not panel:
        return None
    box = win_box(panel)
    res = _msaa.find(panel, text, roles=["OUTLINEITEM"], within=box,
                     max_nodes=max_nodes, budget_ms=budget_ms, max_results=4)
    _LAST_MSAA = {"hwnd": panel, "nodes": res.get("nodes"), "ms": res.get("ms"),
                  "truncated": res.get("truncated"), "query": text}
    hits = res.get("matched") or []
    if not hits:
        return None
    h = hits[0]
    return {"x": h["centre"][0], "y": h["centre"][1], "proof": (h["value"] or h["name"]).strip(),
            "source": "msaa", "box": h["box"]}


_LAST_MSAA = {}


def _panel_box(panel):
    """panel 既可能是 hwnd（int）也可能是 (x,y,w,h)：统一成 box。"""
    if isinstance(panel, int):
        return win_box(panel)
    return tuple(panel)


def prop_cells_msaa(panel):
    """属性面板 → {行名: {"value","box","centre"}}（MSAA `CELL`，只读，不动界面）。"""
    if _msaa is None or not isinstance(panel, int):
        return {}
    return _msaa.rows_of_table(panel, within=win_box(panel), max_nodes=400, budget_ms=6000)


def match_cell(cells, label):
    """在 {行名: cell} 里按行名取格：先完全相同，再归一化后互相包含（OCR 认错字也还能中）。"""
    if not cells or not label:
        return None
    if label in cells:
        return cells[label]
    n = _norm(label)
    if not n:
        return None
    for k, c in cells.items():
        kn = _norm(k)
        if kn and (n in kn or kn in n):
            return c
    return None


def _clamp_box(x, y, w, h):
    vx, vy, vw, vh = virtual_screen()
    x = max(vx, min(int(x), vx + vw - 40))
    y = max(vy, min(int(y), vy + vh - 40))
    w = max(40, min(int(w), vx + vw - x))
    h = max(40, min(int(h), vy + vh - y))
    return (x, y, w, h)


# ---------------------------------------------------------------- 点击前自证
# 2026-11-26 用户实测打回两次：先点了「视图」旁边的按钮，又把设计器页签条当成项目树。
# 教训不是「再试一次」，而是：**点的位置必须能用屏幕上的字当场证明**，证不出来就不许点。
def _char_px(text):
    """粗估一串文字在界面上的像素宽（中文 ~15px/字，ASCII ~8px/字）。"""
    cjk = sum(1 for ch in text if ord(ch) > 127)
    return cjk * 15 + (len(text) - cjk) * 8


def prove_point(result, x, y, expect, pad=16):
    """点前自证：这个点必须落在**包含 expect** 的 OCR 文字框里；返回那行文字，否则 None。

    有了它，「find_text 命中一整行、点整行中心」这种点偏会被当场拦下。
    """
    n = _norm(expect)
    if not n:
        return None
    for b in result.get("lines", []):
        if (b["x"] - pad <= x <= b["x"] + b["w"] + pad
                and b["y"] - pad <= y <= b["y"] + b["h"] + pad
                and n in _norm(b["t"])):
            return b["t"]
    return None


def locate_in(res, text):
    """在**已有** OCR 结果里定位并自证；定不准返回 None（调用方不许点）。

    为什么要切窗：实测 OCR 会把「文件 编辑 视图(Y) 工具 帮助」整条认成**一行**，
    find_text 命中「视图」后取整行中心 → 点到隔壁按钮。粘连行不能按字符比例猜，
    所以命中行宽度明显超过目标字宽时，把那一行按 ~40px 一格切开重扫，
    每格只含一个控件，坐标才可信（source="split"）。
    """
    hits = find_text(res, text)
    if not hits:
        return None
    need = _char_px(text)
    for h in hits:
        if h["w"] > need * 3.0 + 60:
            continue                      # 粘连行：不猜比例
        x, y = _hit_center(h)
        proof = prove_point(res, x, y, text)
        if proof:
            return {"x": x, "y": y, "proof": proof, "source": "direct"}
    row = max(hits, key=lambda h: h["w"])  # 拿最宽那条（通常是整条菜单栏）去切
    rx, ry, rw, rh = int(row["x"]), int(row["y"]), int(row["w"]), int(row["h"])
    step = 40
    for sx in range(max(0, rx - 6), rx + rw, step):
        w = min(step + 20, rx + rw - sx + 6)
        if w < 24:
            continue
        sub = ocr(box=(sx, ry - 4, w, rh + 8))
        for h in find_text(sub, text):
            if h["w"] > need * 3.0 + 60:
                continue
            x, y = _hit_center(h)
            proof = prove_point(sub, x, y, text)
            if proof:
                return {"x": x, "y": y, "proof": proof, "source": "split"}
    return None


def locate(text, box=None):
    """截图 OCR 后定位并自证；定不准返回 None。"""
    return locate_in(ocr(box=box), text)


def click_text(text, box=None, *, right=False, save_shot=None):
    """OCR 定位 → 点前自证 → 点；定不准就**一个键都不发**（不盲点）。

    返回 {"ok": True, "x", "y", "proof", "source"} 或 {"ok": False, "reason", "hint"}
    """
    loc = locate(text, box=box)
    if not loc:
        return {"ok": False, "reason": "text-not-located-or-unproven", "text": text,
                "hint": "没找到，或只找到粘连行且切窗也对不上：把 box 收窄到那一块再调，别退回盲坐标"}
    click(loc["x"], loc["y"], right=right)
    time.sleep(0.12)
    if save_shot and box:
        try:
            shot(box).save(save_shot)
        except Exception:
            pass
    return {"ok": True, **loc}


def pick_menu_hit(hits, menu_text):
    """右键菜单项只认「就是它」或「以它开头」，**多个不同项都沾边就返回 None**（不许猜）。

    2026-11-26 实测：菜单里同时有「扩展」和「调整下级扩展加载顺序」，旧逻辑按
    `find_text` 子串命中最矮的那行，点了「调整下级扩展加载顺序」，弹出「无需调整加载顺序。」——
    面板/对象一点没动，看起来像「扩展点了没反应」。菜单项比正文更要求逐字。
    """
    n = _norm(menu_text)
    if not n:
        return None
    exact = [h for h in hits if _norm(h["t"]) == n]
    if exact:
        return exact[0]
    starts = [h for h in hits if _norm(h["t"]).startswith(n)]
    if starts:
        return min(starts, key=lambda h: (h["h"], h["w"]))
    uniq = {_norm(h["t"]): h for h in hits if _norm(h["t"])}
    if len(uniq) == 1:                     # OCR 认错字时只允许唯一候选
        return list(uniq.values())[0]
    return None


def navigate_tree(pid, node_text, menu_text=None, *, panel=None, region=None, dry_run=False,
                  save_shot=None, settle=0.45, menu_wait=0.6, pad=420):
    """一次调用完成：定位树节点 → 左键选中 →（可选）右键 → 点菜单项 → 截图。

    返回 dict（可直接 print 回给模型）：
      {"ok": True, "node": {...}, "clicked": (x,y), "menu": {...}, "menu_clicked": (x,y),
       "shot": "<png 路径>", "after_node_click": [附近 OCR 行]}
    失败也是 dict：{"ok": False, "reason": "node-not-found"|"menu-not-found", ...}

    铁律：
      · 节点没找到就**不点**（返回 node-not-found），别退回盲坐标猜；
      · 只点 OCR 命中的那一行；右键菜单项同样必须 OCR 命中才点；
      · dry_run=True 只定位、不点（先把坐标和候选文字给模型看）。
    """
    if region is not None:
        # 直接给屏幕区域：项目树的窗口名不一定是「项目」（实测叫「工作区」或没文字），
        # 这时 find_tree_panel 认不出来，用屏幕区域更可靠。
        box = (int(region[0]), int(region[1]), int(region[2]), int(region[3]))
        p = None
    else:
        p = panel or find_tree_panel(pid)
        if not p:
            return {"ok": False, "reason": "tree-panel-not-found"}
        box = win_box(p)
    vx, vy, vw, vh = virtual_screen()
    # 最小化 / 在屏外：Windows 把它挪到 -32000 附近，OCR 只会拿到空行 —— 别把它当成「节点没找到」
    if (box[0] + box[2] < vx or box[1] + box[3] < vy
            or box[0] > vx + vw or box[1] > vy + vh):
        return {"ok": False, "reason": "window-minimized", "box": box,
                "hint": "主窗口最小化或在屏外：先恢复（activate）再调；别在这上面 OCR 猜"}
    if region is None and (box[2] < 80 or box[3] < 80):
        seen = [l["t"] for l in ocr(box=box, hwnd=p).get("lines", [])][:8]
        return {"ok": False, "reason": "tree-panel-collapsed", "box": box, "seen": seen,
                "hint": "宽或高 <80：BOS 同名的窄窗口多半是设计器页签条（显示「采购订 ✅ ❌」），"
                        "不是项目树；先展开左栏「项目」再调"}
    loc = tree_find_msaa(p, node_text) if p else None
    panel_ocr = None
    if not loc:
        panel_ocr = ocr(box=box, hwnd=p)
        loc = locate_in(panel_ocr, node_text)
    if not loc:
        return {"ok": False, "reason": "node-not-found",
                "msaa": _LAST_MSAA,
                "hint": "MSAA 被预算截断（msaa.truncated=true）就先滚动/展开树再找；"
                        "屏外的行 accValue 是空的，读不到不等于没有这行",
                "lines": [l["t"] for l in (panel_ocr or {}).get("lines", [])][:60]}
    x, y = loc["x"], loc["y"]
    out = {"ok": True, "node": loc["proof"], "clicked": (x, y), "source": loc["source"],
           "candidates": [h["t"] for h in find_text(panel_ocr, node_text)[:6]] if panel_ocr else []}
    if dry_run:
        out["dry_run"] = True
        return out

    click(x, y)
    time.sleep(settle)
    out["after_node_click"] = [l["t"] for l in
                               ocr(box=(box[0], box[1], box[2], min(400, box[3]))).get("lines", [])][:20]

    if menu_text:
        click(x, y, right=True)
        time.sleep(menu_wait)
        menu_box = _clamp_box(x - 40, y - 20, pad, pad)
        menu_ocr = ocr(box=menu_box)
        mhits = find_text(menu_ocr, menu_text)
        m = pick_menu_hit(mhits, menu_text) if mhits else None
        if not mhits:
            out.update({"ok": False, "reason": "menu-not-found",
                        "menu_lines": [l["t"] for l in menu_ocr.get("lines", [])][:30]})
        elif not m:
            out.update({"ok": False, "reason": "menu-ambiguous",
                        "menu_lines": [l["t"] for l in menu_ocr.get("lines", [])][:30],
                        "hint": "菜单里有多项都沾边（如「扩展」与「调整下级扩展加载顺序」）："
                                "把 menu 写成完整菜单项文字再来；别退回盲坐标"})
        else:
            mx, my = _hit_center(m)
            click(mx, my)
            time.sleep(settle)
            out.update({"menu": m, "menu_clicked": (mx, my)})

    if save_shot:
        main = main_window(pid)
        shot(win_box(main) if main else None, save_shot)
        out["shot"] = save_shot
    return out


# ---------------------------------------------------------------- 对话框
DIALOG_HINTS = ("提示", "确认", "错误", "警告", "失败", "异常")


def dialogs(pid):
    """枚举该进程所有**可见的类对话框窗口**。

    ⚠ 这次踩过的坑：BOS 的「金蝶提示」不是顶层窗口，只在 descendants 里。
    所以这里把顶层 + 递归子孙一起扫，按标题/JinDie 类名过滤。
    """
    main = main_window(pid)
    cands = set(all_windows(pid))
    if main:
        cands |= set(descendants(main))
    out = []
    for h in cands:
        if not u32.IsWindowVisible(h):
            continue
        t, cl = win_text(h), win_class(h)
        if any(k in t for k in DIALOG_HINTS) or "JinDie" in cl or "MessageForm" in cl:
            if win_class(h).startswith("Window.b"):
                continue
            out.append((h, win_rect(h), cl, t))
    return out


def read_dialog(pid):
    ds = dialogs(pid)
    return ds[0] if ds else None


def dialog_body(pid, dlg_hwnd=None):
    """把对话框区域 OCR 一遍，读正文（标题栏文字不算）。"""
    h = dlg_hwnd or (read_dialog(pid) or (None,))[0]
    if not h:
        return ""
    x, y, w, hh = win_box(h)
    r = ocr(box=(x, y + 28, w, hh - 28))
    return " | ".join(b["t"] for b in r.get("lines", []))


def click_dialog_button(pid, label="确定", dlg_hwnd=None):
    """按按钮文字点对话框按钮（DevExpress 按钮需真鼠标消息，BM_CLICK 无效）。"""
    h = dlg_hwnd or (read_dialog(pid) or (None,))[0]
    if not h:
        return False
    for c in descendants(h):
        if win_text(c).strip() == label:
            click_hwnd(c)
            return True
    # 兜底：OCR 找按钮文字
    x, y, w, hh = win_box(h)
    r = ocr(box=(x, y, w, hh))
    hits = find_text(r, label)
    if hits:
        b = hits[0]
        click(b["x"] + b["w"] / 2, b["y"] + b["h"] / 2)
        return True
    return False


# ---------------------------------------------------------------- 设计器探针
def probe_controls(surface_hwnd):
    """设计面控件数（class 以 Window.b 开头的子窗口）。

    BOS 控件"创没创建成功"最可靠的信号：这个数变了。基线在该表单首次打开时记下来。
    """
    return sum(1 for c in descendants(surface_hwnd)
               if win_class(c).startswith("Window.b"))


def wait_controls(surface_hwnd, expect, timeout=8.0):
    """等到控件数 == expect；超时返回实际值（调用方自己判定失败）。"""
    t0 = time.time()
    while time.time() - t0 < timeout:
        n = probe_controls(surface_hwnd)
        if n == expect:
            return n
        time.sleep(0.3)
    return probe_controls(surface_hwnd)


# ---------------------------------------------------------------- 属性面板
# BOS 9.1「杂项」属性组的行序（中文界面实测）
PROP_ROWS = ["(标识)", "元素类型", "名称", "标题", "字段名", "实体",
             "绑定实体属性", "编辑长度", "长度范围", "缺省值"]


def locate_prop(panel_box, label, value_x_ratio=0.60):
    """定位属性面板某行的**值格中心** → (click_x, click_y)。

    三路：① panel 传 hwnd 时先用 MSAA 的 `CELL` 矩形（1.1.47，准且不动界面）；
    ② OCR 按行名匹配（含容错）；③ 认不出（OCR 认错字/滚动了）就用「(标识) 行 y」+ 行序 × 行距 推。
    行距从 OCR 实测，不写死。
    """
    hit = match_cell(prop_cells_msaa(panel_box), label)
    if hit and hit["box"][2] > 0:
        return tuple(hit["centre"])
    x, y, w, h = _panel_box(panel_box)
    r = ocr(box=(x, y, w, h))
    lines = r.get("lines", [])
    hits = find_text(r, label)
    if hits:
        row = min(hits, key=lambda b: b["y"])
        return (x + w * value_x_ratio, row["y"] + row["h"] / 2.0)
    labels = sorted([b for b in lines if b["x"] < x + w * 0.40], key=lambda b: b["y"])
    anchor = find_text(r, "(标识)")
    if not anchor or len(labels) < 3:
        raise RuntimeError("属性面板定位失败: %s / OCR 可见: %s"
                           % (label, [b["t"] for b in lines][:12]))
    y0 = min(anchor, key=lambda b: b["y"])["y"]
    diffs = [labels[i + 1]["y"] - labels[i]["y"]
             for i in range(len(labels) - 1)
             if 8 < labels[i + 1]["y"] - labels[i]["y"] < 40]
    pitch = sorted(diffs)[len(diffs) // 2] if diffs else 18.3
    idx = 0
    for i, n in enumerate(PROP_ROWS):
        if _norm(label) == _norm(n):
            idx = i
            break
    return (x + w * value_x_ratio, y0 + idx * pitch + pitch / 2.0)


def read_prop(panel_box, label, value_x_ratio=0.60):
    """读属性格的**真值**。

    ① panel 传 hwnd 时直接读 MSAA `CELL` 的 `accValue`（1.1.47：只读、不动界面、不怕 OCR 认错字）；
    ② 拿不到才退回「双击进编辑态 → Ctrl+A → Ctrl+C → 读剪贴板 → ESC 退出」（不改值）。
    OCR 在 175% 缩放下会把「测试文本」认成「呗刂试文本」，连 ASCII 都认不稳
    （`TestText` → `§ KmO e, 0`）——**OCR 只用来定位行，不用来判值**。
    返回值的文本；点错行 / 双击没进编辑态（剪贴板还是 sentinel）返回 ""。
    """
    hit = match_cell(prop_cells_msaa(panel_box), label)
    if hit and hit["box"][2] > 0:
        return (hit["value"] or "").strip()
    cx, cy = locate_prop(panel_box, label, value_x_ratio)
    sentinel = "___SENTINEL___"
    set_clipboard(sentinel)
    click(cx, cy, double=True)
    time.sleep(0.35)
    hotkey(VK_CONTROL, VK_A)
    time.sleep(0.12)
    hotkey(VK_CONTROL, VK_C)
    time.sleep(0.35)
    press(VK_ESCAPE)
    time.sleep(0.2)
    got = get_clipboard()
    return "" if got == sentinel else got


_WM_MOUSEWHEEL = 0x020A


def wheel(hwnd, notches=1, up=False):
    """在窗口上滚一下滚轮（DevExpress 网格 / 面板都认）。只翻滚轮，不点任何东西。"""
    if not hwnd:
        return False
    x, y, w, h = win_box(hwnd)
    delta = 120 if up else -120
    wparam = (delta << 16) & 0xFFFFFFFF
    lparam = ((y + h // 2) << 16) | (x + w // 2)
    u32.SendMessageW(ctypes.c_void_p(hwnd), _WM_MOUSEWHEEL,
                     ctypes.c_void_p(wparam), ctypes.c_void_p(lparam))
    return True


def ensure_cell_visible(panel_hwnd, label, max_steps=10):
    """把属性行滚进表内再返回它（2026-11-26 实测：网格刷新后行会落到表框之外，
    `accLocation` 仍是旧值 —— 对着表外坐标点，点不到格子，编辑器就不会出现）。

    返回 `match_cell` 的命中（`box` 整格在表内）；滚不进/没这行返回 None。
    """
    if not panel_hwnd:
        return None
    for _ in range(max_steps):
        hit = match_cell(prop_cells_msaa(panel_hwnd), label)
        if not hit:
            return None
        x, y, w, h = hit["box"]
        if w <= 0 or h <= 0:
            return None
        px, py, pw, ph = win_box(panel_hwnd)
        if y >= py + 2 and y + h <= py + ph - 2:
            return hit
        wheel(panel_hwnd, 1, up=(y < py))
        time.sleep(0.3)
    return None


def cell_editor(panel_hwnd, pt, tol=60):
    """属性格点开后出现的**行内编辑框**（DevExpress 是独立 `EDIT` 子窗口）。

    2026-11-26 实测：点一下只负责「建出编辑器」，键盘焦点未必跟着进去 —— 直接 `type_unicode`
    会打到网格上（值原地不动，读回还是旧值）。所以先认这个 EDIT：认到就点它拿焦点；
    **认不到就是只读行/点偏了，一个键都别发**（「高度」就是认得到编辑器但键盘被拒的只读行）。
    """
    if not panel_hwnd:
        return None
    for c in descendants(panel_hwnd):
        if win_class(c) != "EDIT" or not u32.IsWindowVisible(c):
            continue
        x, y, w, h = win_box(c)
        if x - tol <= pt[0] <= x + w + tol and y - tol <= pt[1] <= y + h + tol:
            return c
    return None


def set_prop(panel_box, label, value, value_x_ratio=0.60, verify=True, surf=None,
             canvas_tol=2):
    """按属性**行的中文名**定位并改值，最后**复制读回**校验（不用 OCR 判值）。

    panel_box：属性面板的 (x,y,w,h)（DIP 坐标，用 win_box(panel_hwnd) 取）。
    label：行名，如 "名称" / "标题" / "绑定实体属性"（容错匹配）。
    value：新值；含中文时自动走剪贴板（KEYEVENTF_UNICODE 会串码）。
    surf：设计面 hwnd。给了它、且改的是 左/上/宽/高 时，写完会做一次**画布增量复核**
          （`canvas_check`：属性 Δ 必须原样出现在画布控件窗口上）；属性读回一致 ≠ 画布重排。
          复核结果在 `last_canvas_check()` 里；本函数返回值仍只表示**属性读回**。
    返回 True=读回与期望完全一致。
    """
    if isinstance(panel_box, int) and not ensure_cell_visible(panel_box, label):
        print("set_prop 定位失败：属性行「%s」滚不进可见区（或没有这行），一个键都没发" % label)
        return False
    cx, cy = locate_prop(panel_box, label, value_x_ratio)
    before, old = None, None
    if surf is not None and _is_geom_label(label):
        before = canvas_sig(surf)
        old = _to_int(read_prop(panel_box, label, value_x_ratio))
    click(cx, cy)
    time.sleep(0.35)
    if isinstance(panel_box, int):
        ed = cell_editor(panel_box, (cx, cy))
        if not ed:
            print("set_prop 没进编辑态：%s 的单元格点开后没有 EDIT（只读行/点偏），一个键都没发"
                  % label)
            return False
        click_hwnd(ed)                       # 第一下只建编辑器，焦点要再点一下才进去
        time.sleep(0.2)
    else:
        click(cx, cy)                        # 拿不到 panel hwnd：退回老路（双击进编辑态）
    hotkey(VK_CONTROL, VK_A)
    time.sleep(0.1)
    if any(ord(ch) > 127 for ch in value):
        paste(value)
    else:
        type_unicode(value)
    time.sleep(0.25)
    press(VK_RETURN)
    time.sleep(0.8)
    if not verify:
        return True
    got = read_prop(panel_box, label, value_x_ratio)
    if got == value:
        if before is not None:
            chk = canvas_check(before, surf, label,
                               (_to_int(value) or 0) - (old if old is not None else 0),
                               tol=canvas_tol)
            if not chk.get("ok"):
                print("set_prop 属性已写入但画布没跟：%s；见 last_canvas_check()"
                      % (chk.get("hint") or chk.get("reason")))
        return True
    print("set_prop 读回不符：label=%s 期望=%r 复制读回=%r"
          "（OCR 只定位行、不作判据；读回空 = 点错行/没进编辑态）" % (label, value, got))
    return False


# ---------------------------------------------------------------- 画布复核
# 2026-11-26 真机实测（发货通知单扩展对象，1920x1080 @175%，坐标一律 DIP）：
#   ① 属性网格的 **左 / 上 / 宽度 / 高度** 与画布控件子窗口**不是同一基准**：
#      「单据类型」属性 宽度=280，画布编辑框只有 168 —— 差 112 是标签区，是个**恒定偏移**；
#      左 6 / 上 8 也是相对容器，不是相对设计面。**绝对值永远对不上，比绝对值只会误报**。
#   ② 改属性 → 画布**按 1:1 增量**重排（同一控件实测三次）：
#        宽度 280→300：画布 168→188（Δ+20）｜左 6→16：x 95→105（Δ+10）｜上 8→28：y 93→113（Δ+20）
#   ③ 改一次属性，**控件子窗口 hwnd 会被重建**：旧 hwnd 还活着但不在原位（实测 (88,32)）。
#      所以快照只能按「矩形」对上，不能按 hwnd 认。
# 口径：几何行写完，比**增量**（属性 Δ == 画布对应维度的 Δ）；Δ 对不上才叫「画布没重排」。
# 旧口径「读回 168 但画布 45 px」也是这么来的 —— 45 px 是标签/编辑框的一半，不是同一个量。
GEOM_ROWS = ("左", "上", "宽", "高")          # 属性网格真名是 左/上/宽度/高度，容错按包含匹配
_DIM_OF_ROW = (("宽", "w"), ("高", "h"), ("左", "x"), ("上", "y"))
_LAST_CANVAS = {}
_DIM_CN = {"x": "左", "y": "上", "w": "宽", "h": "高"}


def _to_int(v):
    """属性值（可能是 '168' / '168.0'）→ int；转不了返回 None（不猜）。"""
    try:
        return int(round(float(str(v).strip())))
    except Exception:                                       # noqa: BLE001
        return None


def _is_geom_label(label):
    """是不是几何行（宽/宽度/左边距…都算；「宽度范围」这类不是，别拿它当尺寸）。"""
    n = _norm(label)
    return any(_norm(k) in n for k in GEOM_ROWS) and "范围" not in n


def _dim_of(label):
    """行名 → 画布维度 'x'/'y'/'w'/'h'；认不出返回 None。"""
    n = _norm(label)
    if "范围" in n:
        return None
    for k, d in _DIM_OF_ROW:
        if _norm(k) in n:
            return d
    return None


def control_windows(surf):
    """设计面上的控件子窗口（class `Window.b`），按 (y, x) 排序。"""
    out = [h for h in descendants(surf) if win_class(h).startswith("Window.b")]
    out.sort(key=lambda h: (win_box(h)[1], win_box(h)[0]))
    return out


def canvas_sig(surf):
    """设计面控件窗口快照：[{hwnd,x,y,w,h}]，相对设计面左上角（DIP）。

    改属性前后各取一次，比「哪个窗口按增量动了」——不认 hwnd（会被重建）、不比绝对值。
    """
    if not surf:
        return []
    s = win_box(surf)
    out = []
    for h in control_windows(surf):
        b = win_box(h)
        if b[2] <= 0 or b[3] <= 0:
            continue
        out.append({"hwnd": h, "x": b[0] - s[0], "y": b[1] - s[1], "w": b[2], "h": b[3]})
    return out


def _find_moved(before, after, dim, delta, tol=2, pos_tol=2):
    """在 before→after 里找「只有 dim 变了 delta、其余三维没动」的那一对；找不到返回 None。"""
    others = [d for d in ("x", "y", "w", "h") if d != dim]
    best = None
    for b in before:
        for a in after:
            if abs((a[dim] - b[dim]) - delta) > tol:
                continue
            score, ok = 0, True
            for d in others:
                dd = abs(a[d] - b[d])
                if dd > (tol if d in ("w", "h") else pos_tol):
                    ok = False
                    break
                score += dd
            if ok and (best is None or score < best[1]):
                best = ({"from": b, "to": a, "score": score}, score)
    return best[0] if best else None


def _nearest_delta(before, after, dim, tol=2, pos_tol=2):
    """找不到「Δ 符合」的那一对时，报最像的那个控件实际动了多少（写进 hint 用）。"""
    others = [d for d in ("x", "y", "w", "h") if d != dim]
    best = None
    for b in before:
        for a in after:
            if any(abs(a[d] - b[d]) > (tol if d in ("w", "h") else pos_tol) for d in others):
                continue
            dd = a[dim] - b[dim]
            if best is None or abs(dd) < abs(best["actual"]):
                best = {"from": b, "to": a, "actual": dd}
    return best


_RDW_INVALIDATE, _RDW_UPDATENOW, _RDW_ALLCHILDREN, _RDW_FRAME = 0x0001, 0x0100, 0x0080, 0x0400


def repaint(hwnd):
    """只**重绘**（不改数据、不点控件）：InvalidateRect + RedrawWindow(UPDATENOW|ALLCHILDREN)。"""
    if not hwnd:
        return False
    u32.InvalidateRect(hwnd, None, True)
    u32.RedrawWindow(hwnd, None, None,
                     _RDW_INVALIDATE | _RDW_UPDATENOW | _RDW_ALLCHILDREN | _RDW_FRAME)
    time.sleep(0.25)
    return True


def reselect_control(surf, hwnd):
    """「退出重进该控件的属性页」：先点另一个控件、再点回目标（只改选择，不改值）。

    ⚠ hwnd 可能已被重建：优先用 `canvas_sig(surf)` 里**当前**那个窗口的 hwnd。
    这是会动界面的动作（会改选中控件），只在调用方明确要时用。
    """
    if not surf or not hwnd or not u32.IsWindow(hwnd):
        return False
    others = [h for h in control_windows(surf) if h != hwnd]
    if not others:
        return False
    click_hwnd(others[0])
    time.sleep(0.3)
    click_hwnd(hwnd)
    time.sleep(0.35)
    return True


def canvas_check(before, surf, label, delta, tol=2, pos_tol=2, redraw=True):
    """几何属性改完之后，用**增量**证明画布真的重排了。

    before：改之前 `canvas_sig(surf)` 的快照；label：属性行名（宽度/左…）；delta：属性值的 Δ。
    判据：画布上必须存在一个控件窗口，**只有该维度变了 delta，其余三维没动**（容差 tol/pos_tol）。
    不一致时先 `repaint` 再量一次（只重绘、不改数据）；仍不一致就判 stale。
    返回 {"ok","reason","label","dim","delta","matched","actual","attempts","repaired_by","hint"}，
    并写进 `last_canvas_check()`。
    """
    dim = _dim_of(label)
    out = {"label": label, "dim": dim, "delta": delta, "sig_before": len(before or []),
           "attempts": [], "repaired_by": None}
    if dim is None:
        out.update({"ok": False, "reason": "not-a-geom-label",
                    "hint": "「%s」不是几何行（宽/高/左/上 才算）：不拿它去比画布" % label})
        return _remember_canvas(out)
    if not delta:
        out.update({"ok": True, "reason": "no-change",
                    "hint": "属性值没变（Δ=0），不要求画布跟着变"})
        return _remember_canvas(out)
    before = before or []

    def _measure(tag):
        after = canvas_sig(surf)
        m = _find_moved(before, after, dim, delta, tol, pos_tol)
        near = None if m else _nearest_delta(before, after, dim, tol, pos_tol)
        out["attempts"].append({"n": len(out["attempts"]) + 1, "after": tag,
                                "sig_after": len(after), "ok": bool(m),
                                "matched": m, "actual": (near or {}).get("actual")})
        out["sig_after"] = len(after)
        if m:
            out["matched"] = m
        else:
            out["actual"] = (near or {}).get("actual")
        return m

    m = _measure("measure")
    if not m and redraw:
        repaint(surf)
        time.sleep(0.15)
        m = _measure("redraw")
        if m:
            out["repaired_by"] = "redraw"
    if m:
        out.update({"ok": True, "reason": None})
    else:
        out.update({"ok": False, "reason": "canvas-not-updated"})
        out["hint"] = (
            "属性 %s Δ=%+d 已读回，但画布上没有控件窗口按这个增量变化（实际 Δ=%s）："
            "%s没重排/没重绘。已试%s；仍不对就 reselect_control() 退出重进该控件属性页，"
            "或保存后重开设计器复核 —— **别把 set_prop 的 True 当成画布已生效**"
            % (label, delta, out.get("actual"), _DIM_CN[dim],
               "重绘" if redraw else "只量一次"))
    return _remember_canvas(out)


def _remember_canvas(out):
    _LAST_CANVAS.clear()
    _LAST_CANVAS.update(out)
    return out


def last_canvas_check():
    """最近一次 `canvas_check` 的结果（`set_prop(surf=…)` 也会写进来）。"""
    return dict(_LAST_CANVAS)


# ---------------------------------------------------------------- 自检
def selftest(pid=None):
    pid = pid or find_pid()
    assert pid, "BOS IDE 未运行"
    main = main_window(pid)
    surf = find_design_surface(pid)
    rep = {
        "pid": pid,
        "main_hwnd": main,
        "main_rect": win_rect(main) if main else None,
        "virtual_screen": virtual_screen(),
        "design_surface": surf,
        "design_surface_rect": win_rect(surf) if surf else None,
        "controls": probe_controls(surf) if surf else None,
        "dialogs": dialogs(pid),
    }
    return rep


def selftest_offline():
    """不需要 IDE 的离线自检：归一化 / 容错匹配 / 属性行定位（含兜底）三块逻辑。"""
    fake = {"lines": [
        {"t": "属 性", "x": 1690, "y": 592, "w": 60, "h": 16},
        {"t": "杂 项", "x": 1698, "y": 673, "w": 60, "h": 16},
        {"t": "（ 标 识 ）", "x": 1714, "y": 692, "w": 90, "h": 16},
        {"t": "元 类 型", "x": 1713, "y": 711, "w": 80, "h": 16},
        {"t": "名 称", "x": 1713, "y": 728, "w": 40, "h": 16},
        {"t": "标 题", "x": 1713, "y": 746, "w": 40, "h": 16},
        {"t": "享 段 名", "x": 1713, "y": 764, "w": 60, "h": 16},
        {"t": "实 体", "x": 1713, "y": 783, "w": 40, "h": 16},
        {"t": "绑 定 实 体 属 性", "x": 1713, "y": 801, "w": 130, "h": 16},
        {"t": "编 辑 长 度", "x": 1713, "y": 819, "w": 80, "h": 16},
    ], "words": []}
    assert _norm("F_UNW_SHRWB") == "funwshrwb", _norm("F_UNW_SHRWB")
    # 容错：OCR 把"字段名"认成"享段名"、标识两边有全角括号
    assert [b["t"] for b in find_text(fake, "字段名")] == ["享 段 名"]
    assert [b["t"] for b in find_text(fake, "(标识)")] == ["（ 标 识 ）"]
    assert [b["t"] for b in find_text(fake, "绑定实体属性")] == ["绑 定 实 体 属 性"]
    hits = find_text(fake, "名称")
    assert hits and abs(hits[0]["y"] - 728) < 1
    # —— navigate_tree：假 OCR + 假 click，验「命中 → 居中 → 右键 → 点菜单」，全程不碰桌面
    tree = {"lines": [
        {"t": "[ K D ] 采 购 订 单", "x": 100, "y": 50, "w": 160, "h": 18},
        {"t": "采 购 订 单 变 更 单", "x": 100, "y": 70, "w": 180, "h": 18},
    ], "words": []}
    menu = {"lines": [
        {"t": "扩 展", "x": 130, "y": 90, "w": 50, "h": 16},
        {"t": "删 除", "x": 130, "y": 110, "w": 50, "h": 16},
    ], "words": []}
    calls, ocr_calls = [], []

    def _fake_ocr(box=None, hwnd=None):
        # 1.1.50：`ocr()` 多了 `hwnd`（引擎那条路必须显式给窗口），假件也要收
        ocr_calls.append(box)
        return tree if len(ocr_calls) <= 2 else menu

    def _fake_click(x, y, right=False, double=False, settle=0.12):
        calls.append((x, y, right))

    g = globals()
    saved = {k: g[k] for k in ("ocr", "click", "win_box", "main_window",
                               "virtual_screen", "find_tree_panel", "tree_find_msaa",
                               "win_class", "win_text", "descendants", "prop_cells_msaa",
                               "click_hwnd", "repaint", "locate_prop", "read_prop",
                               "hotkey", "press", "type_unicode", "paste", "cell_editor",
                               "wheel")}
    try:
        g["ocr"], g["click"] = _fake_ocr, _fake_click
        g["win_box"] = lambda h: (0, 0, 300, 500)
        g["main_window"] = lambda pid: 1
        g["virtual_screen"] = lambda: (0, 0, 1920, 1080)
        g["find_tree_panel"] = lambda pid: 42
        g["tree_find_msaa"] = lambda panel, text, **kw: None      # 先测 OCR 兜底那条路
        r = navigate_tree(999, "采购订单", menu_text="扩展")
        assert r["ok"] and r["node"] == "[ K D ] 采 购 订 单", r
        assert r["clicked"] == (180, 59), r["clicked"]
        assert calls[0] == (180, 59, False) and calls[1] == (180, 59, True), calls
        assert calls[2] == (155, 98, False), calls
        assert r["menu"]["t"] == "扩 展", r
        # MSAA 命中时**不再 OCR 定位**：坐标取 accLocation，proof 是行上的真字
        calls.clear()
        ocr_calls.clear()
        g["tree_find_msaa"] = lambda panel, text, **kw: {
            "x": 1773, "y": 229, "proof": "采购订单", "source": "msaa", "box": (1648, 220, 250, 18)}
        rm = navigate_tree(999, "采购订单")
        assert rm["ok"] and rm["source"] == "msaa" and rm["clicked"] == (1773, 229), rm
        assert calls == [(1773, 229, False)], calls
        calls.clear()
        ocr_calls.clear()
        g["tree_find_msaa"] = lambda panel, text, **kw: None
        calls.clear()
        ocr_calls.clear()
        d = navigate_tree(999, "采购订单", dry_run=True)
        assert d["dry_run"] is True and not calls, (d, calls)
        calls.clear()
        ocr_calls.clear()
        nf = navigate_tree(999, "不存在的节点")
        assert nf["reason"] == "node-not-found" and not calls, (nf, calls)
        # —— 右键菜单项：子串命中不算命中（实测把「扩展」点成「调整下级扩展加载顺序」）
        menu2 = {"lines": [{"t": "扩 展", "x": 130, "y": 90, "w": 50, "h": 16},
                           {"t": "调 整 下 级 扩 展 加 载 顺 序", "x": 130, "y": 110,
                            "w": 200, "h": 16}], "words": []}
        assert pick_menu_hit(find_text(menu2, "扩展"), "扩展")["t"] == "扩 展"
        menu3 = {"lines": [{"t": "调 整 下 级 扩 展 加 载 顺 序", "x": 130, "y": 110,
                            "w": 200, "h": 16},
                           {"t": "调 整 上 级 扩 展 加 载 顺 序", "x": 130, "y": 130,
                            "w": 200, "h": 16}], "words": []}
        assert pick_menu_hit(find_text(menu3, "扩展"), "扩展") is None   # 多项沾边：不猜
        seq = [tree, {"lines": [], "words": []}, menu3]

        def _fake_ocr3(box=None, hwnd=None):
            return seq.pop(0) if seq else {"lines": [], "words": []}

        g["ocr"] = _fake_ocr3
        g["click"] = _fake_click
        calls.clear()
        amb = navigate_tree(999, "采购订单", menu_text="扩展")
        assert amb["reason"] == "menu-ambiguous", amb
        assert len(calls) == 2, calls        # 只点了节点 + 右键，菜单项一个键都没发
        # —— 点击前自证：粘连行必须切窗重扫，点偏必须拒绝
        bar = {"lines": [{"t": "文 亻 牛 旧 关 方 團 视 图 (Y) 工 具 田",
                          "x": 7, "y": 30, "w": 224, "h": 13}], "words": []}
        assert prove_point(bar, 300, 37, "视图") is None      # 点已出界
        assert prove_point(bar, 119, 37, "视图")              # 行内、字对得上
        assert prove_point(bar, 119, 37, "不存在的项") is None

        def _fake_split(box=None):
            if box is None:
                return bar
            return ({"lines": [{"t": "视 图 (Y)", "x": box[0] + 2, "y": 30, "w": 36, "h": 13}],
                     "words": []}
                    if box[0] <= 87 <= box[0] + box[2] else {"lines": [], "words": []})

        g["ocr"] = _fake_split
        loc = locate("视图")
        assert loc and loc["source"] == "split" and loc["proof"] == "视 图 (Y)", loc
        assert 40 <= loc["x"] <= 105, loc
        sent = []
        g["click"] = lambda x, y, right=False, double=False, settle=0.12: sent.append((x, y))
        bad = click_text("zzzz")
        assert bad["ok"] is False and not sent, (bad, sent)
        # —— MSAA 属性格匹配（1.1.47）：先完全相同，再归一化包含；屏外格（rect 全 0）不当作命中
        cells = {"名称": {"value": "采购订单", "box": (1, 2, 30, 4), "centre": (16, 4)},
                 "（标识）": {"value": "2263ce48-…", "box": (1, 2, 30, 4), "centre": (16, 4)},
                 "标题": {"value": "旧值", "box": (0, 0, 0, 0), "centre": (0, 0)}}
        assert match_cell(cells, "名称")["value"] == "采购订单"
        assert match_cell(cells, "(标识)")["value"] == "2263ce48-…"     # 全角括号也认
        assert match_cell(cells, "不存在的行") is None
        assert match_cell({}, "名称") is None
        assert match_cell(cells, "标题")["box"][2] == 0                 # 屏外：定位方自己判 0 宽
        # —— 面板认法：MSAA 只挑 OUTLINE 根，且高度要够（窄条不算树）
        assert _msaa is None or callable(tree_panel_msaa)
        assert match_cell is not None and _panel_box((1, 2, 3, 4)) == (1, 2, 3, 4)
        # —— 画布复核（2026-11-26 真机实测）：属性网格 宽度 与画布编辑框**绝对值恒差 112**（标签区），
        #    只有**增量**可靠（宽 280→300 ⇒ 画布 168→188）。这里用假设计面 + 假控件窗口验增量判据。
        boxes = {101: (100, 100, 800, 600),                    # 设计面
                 201: (212, 232, 168, 18),                     # 控件 A：rel (112,132) 168 宽
                 202: (312, 332, 120, 18),                      # 控件 B
                 99: (0, 0, 300, 500)}                         # 属性表（hwnd 当面板用）
        g["win_box"] = lambda h: boxes[h]
        g["win_class"] = lambda h: "Window.b" if h in (201, 202) else "Window.8"
        g["descendants"] = lambda h, max_depth=12: [201, 202]
        g["click_hwnd"] = lambda h, right=False, double=False: None
        g["repaint"] = lambda h: True
        assert _is_geom_label("宽") and _is_geom_label("宽度") and _is_geom_label("左边距")
        assert not _is_geom_label("宽度范围") and not _is_geom_label("名称")
        assert _dim_of("宽度") == "w" and _dim_of("宽") == "w" and _dim_of("高度") == "h"
        assert _dim_of("左") == "x" and _dim_of("上") == "y"
        assert _dim_of("宽度范围") is None and _dim_of("名称") is None
        snap = canvas_sig(101)
        assert [(s["x"], s["y"], s["w"], s["h"]) for s in snap] == [(112, 132, 168, 18),
                                                                   (212, 232, 120, 18)], snap
        # 增量匹配：只有 A 变宽 +20 才算；Δ 对不上（+30）就认不出
        grown = [dict(snap[0], w=188), snap[1]]
        assert _find_moved(snap, grown, "w", 20)["to"]["w"] == 188
        assert _find_moved(snap, grown, "w", 30) is None
        assert _find_moved(snap, grown, "w", 20)["from"]["w"] == 168
        # 画布没动：先重绘一次 → 仍然没动 ⇒ stale（ok=False，actual=0），不许把 True 当真
        chk = canvas_check(snap, 101, "宽度", 20)
        assert chk["ok"] is False and chk["reason"] == "canvas-not-updated", chk
        assert chk["actual"] == 0 and len(chk["attempts"]) == 2, chk
        assert "画布" in (chk.get("hint") or "") and chk.get("repaired_by") is None, chk
        assert last_canvas_check()["ok"] is False
        # 重绘真的救了回来：第二次复量命中 ⇒ ok + repaired_by=redraw
        def _heal(h):
            boxes[201] = (212, 232, 188, 18)
            return True
        boxes[201] = (212, 232, 168, 18)
        g["repaint"] = _heal
        chk = canvas_check(snap, 101, "宽度", 20)
        assert chk["ok"] and chk["repaired_by"] == "redraw", chk
        assert chk["attempts"][0]["ok"] is False and chk["attempts"][1]["matched"]["to"]["w"] == 188
        assert last_canvas_check()["matched"]["to"]["w"] == 188
        # 位置：左 +10 ⇒ rel x 112→122，宽高不动也算命中
        boxes[201] = (212, 232, 168, 18)
        g["repaint"] = lambda h: True
        snap2 = canvas_sig(101)
        boxes[201] = (222, 232, 168, 18)
        assert canvas_check(snap2, 101, "左", 10)["ok"] is True
        boxes[201] = (212, 232, 168, 18)
        # Δ=0 / 非几何行：不要求画布变，也不拿「名称」去比
        assert canvas_check(canvas_sig(101), 101, "宽度", 0)["reason"] == "no-change"
        assert canvas_check(canvas_sig(101), 101, "名称", 5)["reason"] == "not-a-geom-label"
        # set_prop(surf=…) 改几何行：读旧值 → 写 → 读回 → 增量复核（Δ=300-280=+20）
        g["prop_cells_msaa"] = lambda panel: {
            "宽度": {"value": "280", "box": (10, 10, 100, 17), "centre": (1, 1)}}
        g["locate_prop"] = lambda panel, label, ratio=0.60: (5, 5)
        seq = ["280", "300"]

        def _read_prop(panel, label, ratio=0.60):
            return seq.pop(0) if seq else "300"

        g["read_prop"] = _read_prop
        g["cell_editor"] = lambda panel, pt, tol=60: 301         # 认到行内 EDIT
        g["hotkey"] = lambda mod, vk: None
        g["press"] = lambda vk, n=1, delay=0.08: None
        typed = []
        g["type_unicode"] = lambda s, delay=0.02: typed.append(s)
        g["paste"] = lambda text=None: None
        g["click"] = lambda x, y, right=False, double=False, settle=0.12: None
        boxes[201] = (212, 232, 168, 18)
        g["repaint"] = _heal
        assert set_prop(99, "宽度", "300", surf=101) is True
        chk = last_canvas_check()
        assert chk["delta"] == 20 and chk["ok"] is True and chk["matched"]["to"]["w"] == 188, chk
        assert typed == ["300"], typed
        # 没进编辑态（只读行：认不到 EDIT）就不许打字、不许当成功
        typed.clear()
        seq[:] = ["280", "300"]
        g["cell_editor"] = lambda panel, pt, tol=60: None
        assert set_prop(99, "宽度", "300", surf=101) is False
        assert not typed                                              # 一个键都没发
        # 非几何行不触发画布复核
        g["cell_editor"] = lambda panel, pt, tol=60: 301
        g["prop_cells_msaa"] = lambda panel: {
            "名称": {"value": "旧名", "box": (10, 10, 100, 17), "centre": (1, 1)}}
        keep = dict(last_canvas_check())
        g["read_prop"] = lambda panel, label, ratio=0.60: "300"
        assert set_prop(99, "名称", "300", surf=101) is True
        assert last_canvas_check() == keep
        # —— 属性行滚出表外：先滚进来再点（2026-11-26 真机：网格内容一变，行会落到表框之上，
        #    accLocation 还是表外坐标 —— 对着那儿点只会点到表头，编辑器永远不出现）
        boxes[77] = (0, 0, 300, 200)
        state = {"y": -40, "wheel": []}

        def _cells_scrolled(panel):
            return {"标题": {"value": "文本", "box": (150, state["y"], 120, 17),
                             "centre": (210, state["y"] + 8)}}

        def _wheel(hwnd, notches=1, up=False):
            state["wheel"].append((hwnd, up))
            state["y"] = 90                       # 滚一下之后行进到表内

        g["prop_cells_msaa"] = _cells_scrolled
        g["wheel"] = _wheel
        hit = ensure_cell_visible(77, "标题")
        assert hit and hit["box"][1] == 90 and state["wheel"] == [(77, True)], (hit, state)
        g["prop_cells_msaa"] = lambda panel: {}
        assert ensure_cell_visible(77, "标题") is None
    finally:
        g.update(saved)
    return "ok: 60 checks"


def selftest_perf():
    """0.92.0：**免 PowerShell** 那条主路的自检（`python bos_ide.py --perf`）。

    钉死五条不变量（都是 2026-11-27 实测过的真事）：
    1. `process_snapshot()` 一次 <100 ms 且看得到几十个进程；
    2. `find_pid()` 与 PowerShell 数出来的 pid **一致**（交叉验证，别只信自己）；
    3. `find_pid()` 单次 <50 ms（原来是 1.1–1.3 s/次）；
    4. 快照不可用时能退回老路、结果仍对（monkeypatch 抛错验证兜底，不是"猜它有"）；
    5. `find_pid` / `set_clipboard` / `get_clipboard` 在**禁掉 subprocess.run** 时照常工作
       —— 这条等于「这段主路一个 powershell.exe 都不起」；中文写读往返一致。
    """
    n = 0

    def ok(cond, msg="", *extra):
        nonlocal n
        assert cond, (msg,) + extra
        n += 1

    t = time.perf_counter()
    snap = process_snapshot()
    dt = (time.perf_counter() - t) * 1000
    ok(len(snap) > 50, "快照进程数太少", len(snap))
    ok(dt < 100, "快照太慢", round(dt, 1))
    names = {name.lower() for name, _ in snap}
    ok("explorer.exe" in names or "python.exe" in names, "快照里没有常识进程", list(names)[:5])

    # —— 快照 vs PowerShell 交叉验证（只跑一次：老路慢，别用它量速度）
    ps = subprocess.run(
        ["powershell.exe", "-NoProfile", "-Command",
         "(Get-Process -Name 'explorer' -ErrorAction SilentlyContinue).Id"],
        capture_output=True, text=True)
    want = [int(x) for x in ps.stdout.split() if x.strip().isdigit()]
    got = find_pid("explorer.exe")
    if want:
        ok(got == want[0], "find_pid 与 PowerShell 不一致", got, want[0])
    else:
        ok(got is None or got > 0, "explorer 没在跑时该给 None 或正数", got)

    t = time.perf_counter()
    again = find_pid("explorer.exe")
    dt = (time.perf_counter() - t) * 1000
    ok(again == got, "同一进程两次结果不同", again, got)
    ok(dt < 50, "find_pid 太慢（又起进程了？）", round(dt, 1))
    ok(find_pid("explorer") == got, "不带 .exe 的名字该一样认")
    ok(find_pid("nope-not-running-xyz.exe") is None, "不存在的进程该给 None")

    # —— 兜底：快照不可用时要退回 PowerShell，且结果仍然对
    saved_snap = globals()["process_snapshot"]
    try:
        def _boom():
            raise RuntimeError("模拟快照不可用")
        globals()["process_snapshot"] = _boom
        ok(find_pid("explorer.exe") == got, "快照不可用时兜底结果不对")
        try:
            find_pid("explorer.exe", fallback_ps=False)
        except RuntimeError:
            ok(True)
        else:
            ok(False, "fallback_ps=False 应该把异常抛出来")
    finally:
        globals()["process_snapshot"] = saved_snap

    # —— 零进程不变量：禁掉 subprocess.run，主路必须照常
    saved_run = subprocess.run

    def _no_run(*a, **kw):
        raise AssertionError("主路不该再起子进程：%r" % (a[:1],))

    try:
        subprocess.run = _no_run
        ok(find_pid("explorer.exe") == got, "禁掉子进程后 find_pid 失败")
        for s in ("采购订单", "KdStockMailBtn", "测试 文本 123", "审核人文本"):
            set_clipboard(s)
            ok(get_clipboard() == s, "剪贴板往返不一致", s, get_clipboard())
        t = time.perf_counter()
        for i in range(50):
            set_clipboard("采购订单%d" % i)
        dt = (time.perf_counter() - t) * 1000
        ok(dt < 200, "set_clipboard 50 次太慢", round(dt, 1))
        t = time.perf_counter()
        for _ in range(50):
            get_clipboard()
        dt = (time.perf_counter() - t) * 1000
        ok(dt < 100, "get_clipboard 50 次太慢", round(dt, 1))
    finally:
        subprocess.run = saved_run

    return "ok: %d checks (perf)" % n


if __name__ == "__main__":
    import sys as _sys
    if "--offline" in _sys.argv:
        print(selftest_offline())
    elif "--perf" in _sys.argv:
        print(selftest_perf())
    else:
        print(json.dumps(selftest(), ensure_ascii=False, indent=2, default=str))
