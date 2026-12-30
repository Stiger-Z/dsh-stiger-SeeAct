r"""读 Windows 自绘控件（MSAA / IAccessible）—— 只用标准库 ctypes。

为什么需要它：金蝶 BOS 设计器是 DevExpress WinForms，UIA 一个子项都不给（`act find` 只看到 `Node0`），
但 MSAA 能报出树行 / 属性格的真实文字与矩形。探路与产品化见
`00、DSH助手\reports\BOS-MSAA探路-2026-11-26.md`。

⚠ 三条实测踩坑（别走回头路）：
1. **必须先 `CoInitialize`**。不调它 `AccessibleObjectFromWindow` 也能返回 S_OK，但拿到的是**窗口默认对象**
   （只有滚动条的 CLIENT/WINDOW），树/表格的自定义 IAccessible 根本不出来 —— 2026-11-26 排查了半天，
   现象就是「PowerShell 读得到、Python 读不到」，同一个 hwnd 同一个调用。
2. **不要用 `IAccessible` 方法逐个取子节点**：本机 Python（3.14 / ctypes）把 24 字节的 VARIANT 按值传进去时
   `lVal` 会丢，`get_accChild(1)`/`get_accName(child=1)` 一律 `E_INVALIDARG`（0x80070057），而 `VT_EMPTY`
   （取对象自身）却是好的。改用 **`oleacc.AccessibleChildren` 一次拿走所有子 VARIANT**（不走输入 VARIANT），
   返回 `VT_DISPATCH`（子对象，可直接读）或 `VT_I4`（简单子项，读不到属性 → 跳过）。
3. **MSAA 只到自己 hwnd 边界**：一个窗口读出来往往只有几个节点，树/表在**子 hwnd** 里。
   所以 `walk()` 支持 `hwnds=[…]` 多窗口，`bos_ide.py` 负责枚举子窗口并挑面板。
"""

import ctypes
from ctypes import wintypes as wt
import time

user32 = ctypes.windll.user32
oleacc = ctypes.oledll.oleacc
ole32 = ctypes.windll.ole32

# COM 必须先初始化（见头部坑 1）；已经在 STA 里跑过的进程再调只是回 S_FALSE，无害。
try:
    ole32.CoInitialize(None)
except OSError:
    pass

OBJID_CLIENT = -4
VT_EMPTY, VT_I4, VT_DISPATCH = 0, 3, 9

ROLE = {
    9: "WINDOW", 10: "CLIENT", 12: "MENUITEM", 15: "SCROLLBAR", 16: "PANE", 20: "GROUPING",
    22: "TOOLBAR", 23: "STATUSBAR", 24: "TABLE", 25: "COLUMNHEADER", 26: "ROWHEADER",
    28: "ROW", 29: "CELL", 30: "LINK", 33: "LIST", 34: "LISTITEM", 35: "OUTLINE",
    36: "OUTLINEITEM", 37: "PAGETAB", 38: "PROPERTYPAGE", 41: "STATICTEXT", 42: "TEXT",
    43: "PUSHBUTTON", 44: "CHECKBUTTON", 45: "RADIOBUTTON", 46: "COMBOBOX", 47: "DROPLIST",
}
ROLE_BY_NAME = {v: k for k, v in ROLE.items()}


class GUID(ctypes.Structure):
    _fields_ = [("Data1", ctypes.c_ulong), ("Data2", ctypes.c_ushort),
                ("Data3", ctypes.c_ushort), ("Data4", ctypes.c_ubyte * 8)]


class VARIANT(ctypes.Structure):
    """x64 VARIANT = 24 B：8 B 头 + 8 B 值 + 8 B 保留。只读不解；输入只发 VT_EMPTY。"""
    _fields_ = [("vt", ctypes.c_ushort), ("r1", ctypes.c_ushort),
                ("r2", ctypes.c_ushort), ("r3", ctypes.c_ushort),
                ("value", ctypes.c_void_p), ("extra", ctypes.c_void_p)]


def _guid(text):
    g = GUID()
    if ole32.CLSIDFromString(ctypes.c_wchar_p(text), ctypes.byref(g)) != 0:
        raise OSError("CLSIDFromString failed: " + text)
    return g


IID_IA = _guid("{618736e0-3c3d-11cf-810c-00aa00389b71}")

_access_children = oleacc.AccessibleChildren
_access_children.restype = ctypes.c_long
_access_children.argtypes = [ctypes.c_void_p, ctypes.c_long, ctypes.c_long,
                             ctypes.POINTER(VARIANT), ctypes.POINTER(ctypes.c_long)]


def _vtable(acc, index, *argtypes):
    vtbl = ctypes.cast(acc, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    proto = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, *argtypes)
    return proto(vtbl[index])


def _empty():
    v = VARIANT()
    v.vt = VT_EMPTY
    return v


def _bstr(ptr):
    try:
        return ctypes.wstring_at(ptr) if ptr else ""
    finally:
        if ptr:
            ctypes.windll.oleaut32.SysFreeString(ctypes.c_void_p(ptr))


def window_acc(hwnd):
    """hwnd → IAccessible 指针（失败抛 OSError）。调用方用完不必 Release（进程短命且对象由 oleacc 缓存）。"""
    acc = ctypes.c_void_p()
    hr = oleacc.AccessibleObjectFromWindow(wt.HWND(hwnd), OBJID_CLIENT,
                                           ctypes.byref(IID_IA), ctypes.byref(acc))
    if hr != 0 or not acc.value:
        raise OSError("AccessibleObjectFromWindow(hwnd=%s) hr=%#x" % (hex(hwnd), hr & 0xFFFFFFFF))
    return acc


def child_count(acc):
    n = ctypes.c_long()
    if _vtable(acc, 8, ctypes.POINTER(ctypes.c_long))(acc, ctypes.byref(n)) != 0:
        return 0
    return max(0, n.value)


def children(acc):
    """→ [(vt, value)]；`vt==9` 时 value 是子对象的 IAccessible 指针。"""
    n = child_count(acc)
    if n <= 0:
        return []
    n = min(n, 4096)
    buf = (VARIANT * n)()
    got = ctypes.c_long()
    hr = _access_children(acc, 0, n, buf, ctypes.byref(got))
    if hr != 0:
        return []
    return [(buf[i].vt, buf[i].value) for i in range(got.value)]


def _attr(acc, idx):
    p = ctypes.c_void_p()
    if _vtable(acc, idx, VARIANT, ctypes.POINTER(ctypes.c_void_p))(acc, _empty(), ctypes.byref(p)) == 0:
        return _bstr(p.value)
    return ""


def read_text(acc):
    """只要文字（2 次跨进程调用）：自绘控件把字放在 value 里，`name` 往往是 `NodeN` 这种通用名。

    扫一棵 700 多行的树时，先花 2 次调用判断「这行有没有字」，命中/列清单时再补 role+rect —— 实测比
    一次读全（4 次调用）快一倍多。
    """
    return _attr(acc, 10), _attr(acc, 11)


def read_geom(acc):
    """只要 role 与矩形（2 次调用）。"""
    empty = _empty()
    var = VARIANT()
    role = -1
    if _vtable(acc, 13, VARIANT, ctypes.POINTER(VARIANT))(acc, empty, ctypes.byref(var)) == 0 \
            and var.vt == VT_I4:
        role = int(var.value or 0)
    x, y, w, h = (ctypes.c_long() for _ in range(4))
    hr = _vtable(acc, 22, ctypes.POINTER(ctypes.c_long), ctypes.POINTER(ctypes.c_long),
                 ctypes.POINTER(ctypes.c_long), ctypes.POINTER(ctypes.c_long), VARIANT)(
        acc, ctypes.byref(x), ctypes.byref(y), ctypes.byref(w), ctypes.byref(h), empty)
    box = (x.value, y.value, w.value, h.value) if hr == 0 else (0, 0, 0, 0)
    return role, box


def read_self(acc, with_action=False):
    """读这个对象的自身属性：role / name / value / box（`action` 只在真命中时才取，省一次跨进程调用）。"""
    empty = _empty()
    out = {"role": -1, "name": "", "value": "", "action": "", "box": (0, 0, 0, 0)}
    var = VARIANT()
    if _vtable(acc, 13, VARIANT, ctypes.POINTER(VARIANT))(acc, empty, ctypes.byref(var)) == 0 \
            and var.vt == VT_I4:
        out["role"] = int(var.value or 0)
    for key, idx in (("name", 10), ("value", 11)) + ((("action", 20),) if with_action else ()):
        p = ctypes.c_void_p()
        if _vtable(acc, idx, VARIANT, ctypes.POINTER(ctypes.c_void_p))(acc, empty, ctypes.byref(p)) == 0:
            out[key] = _bstr(p.value)
    x, y, w, h = (ctypes.c_long() for _ in range(4))
    hr = _vtable(acc, 22, ctypes.POINTER(ctypes.c_long), ctypes.POINTER(ctypes.c_long),
                 ctypes.POINTER(ctypes.c_long), ctypes.POINTER(ctypes.c_long), VARIANT)(
        acc, ctypes.byref(x), ctypes.byref(y), ctypes.byref(w), ctypes.byref(h), empty)
    if hr == 0:
        out["box"] = (x.value, y.value, w.value, h.value)
    out["role_name"] = ROLE.get(out["role"], "ROLE_%d" % out["role"])
    return out


def _centre(box):
    x, y, w, h = box
    return (int(x + w / 2.0), int(y + h / 2.0))


def _visible(box, within=None):
    x, y, w, h = box
    if w * h <= 0:
        return False
    if within:
        wx, wy, ww, wh = within
        return not (x + w <= wx or y + h <= wy or x >= wx + ww or y >= wy + wh)
    return True


def walk(hwnd, *, query=None, roles=None, within=None, max_nodes=3000, max_depth=10,
         max_results=60, budget_ms=6000):
    """从一个窗口读出可见节点（字在 `value` 里的那些才是自绘控件）。

    roles：角色名列表（`OUTLINEITEM` / `CELL` / `ROW`…），None = 全要。
    within：(x,y,w,h) 只要与这块矩形相交的节点。
    query：在 name / value 里做子串匹配（中文，不分大小写）。
    返回 dict：{"nodes": n, "matched": [...]}；matched 每条带 `x/y/w/h` 与 `centre`。

    省时间的两个取舍（实测 790 节点的树 6 s → 1 s 量级）：
    ① 树行（OUTLINEITEM）下只挂一个 CELL，不需要 CELL 时不往里钻，节点数直接砍半；
    ② `action` 只给真命中的节点补读。
    """
    t0 = time.time()
    want = {ROLE_BY_NAME[r.upper()] for r in roles if r.upper() in ROLE_BY_NAME} if roles else None
    needle = (query or "").strip().lower()
    matched = []
    nodes = 0

    def budget_out():
        return (time.time() - t0) * 1000.0 > budget_ms or len(matched) >= max_results

    try:
        root = window_acc(hwnd)
    except OSError:
        return {"nodes": 0, "matched": [], "hwnd": hwnd, "ms": 0, "error": "no-accessible"}

    stack = [(root, 0, "0")]
    while stack and nodes < max_nodes and not budget_out():
        acc, depth, path = stack.pop()
        if depth >= max_depth:
            continue
        # 顺序入栈 → 出栈是**倒着的**，但 DevExpress 的树本来就是从下往上给子项，倒过来正好等于
        # 「屏幕上从上往下」；两种顺序都别依赖，真实顺序在调用方按 y 排（`find` 已经排了）。
        for i, (vt, val) in enumerate(children(acc), 1):
            if vt != VT_DISPATCH or not val:
                continue                      # 简单子项读不到属性（见模块头部的坑）
            child = ctypes.c_void_p(val)
            nodes += 1
            role, box = read_geom(child)       # 先要矩形：屏外的行 rect 是 (0,0,0,0)，字也一定是空的
            on_screen = box[2] > 0 and box[3] > 0
            if on_screen:
                name, value = read_text(child)
                hits_text = (not needle) or needle in (value or name).lower()
            else:
                name = value = ""
                hits_text = not needle
            if hits_text:
                if _visible(box, within) and (want is None or role in want):
                    info = read_self(child, with_action=bool(needle))
                    info["box"] = box
                    info["role"] = role
                    info["role_name"] = ROLE.get(role, "ROLE_%d" % role)
                    matched.append(dict(info, name=info["name"] or name,
                                        value=info["value"] or value,
                                        path="%s.%d" % (path, i), centre=_centre(box)))
                if role == 36 and (want is None or 29 not in want):
                    continue                  # 树行下只挂一个 CELL，不要 CELL 就别往下钻
            if nodes >= max_nodes or budget_out():
                break
            if child_count(child):
                stack.append((child, depth + 1, "%s.%d" % (path, i)))
    return {"nodes": nodes, "matched": matched, "hwnd": hwnd,
            "ms": int((time.time() - t0) * 1000),
            "truncated": bool(stack) or nodes >= max_nodes}


def find(hwnd, text, *, roles=None, within=None, max_results=8, exact_first=True, **kw):
    """按文字找可点节点；`exact_first` 先试完全相等，没有再退回包含匹配。"""
    t = (text or "").strip()
    res = walk(hwnd, query=t, roles=roles, within=within, max_results=max_results * 4, **kw)
    hits = res.get("matched", [])
    if exact_first:
        exact = [h for h in hits if (h["value"] or "").strip() == t]
        if exact:
            hits = exact
    hits.sort(key=lambda h: (0 if (h["value"] or "").strip() == t else 1, h["box"][1], h["box"][0]))
    res["matched"] = hits[:max_results]
    return res


def rows_of_table(hwnd, *, within=None, max_nodes=3000, budget_ms=6000):
    """属性表格：`ROW` 下挂 `CELL`，CELL 的 name=属性名、value=值 → {属性名: {value, box, centre}}。"""
    res = walk(hwnd, roles=["CELL"], within=within, max_nodes=max_nodes, budget_ms=budget_ms,
               max_results=1000)
    cells = {}
    for c in res.get("matched", []) + res.get("other", []):
        label = (c["name"] or "").strip()
        if label and c["box"][2] > 0:
            cells.setdefault(label, c)
    return cells


if __name__ == "__main__":
    import json
    import sys
    hwnd = int(sys.argv[1], 0) if len(sys.argv) > 1 else 0
    text = sys.argv[2] if len(sys.argv) > 2 else None
    roles = sys.argv[3].split(",") if len(sys.argv) > 3 else ["OUTLINEITEM", "CELL", "ROW"]
    r = find(hwnd, text, roles=roles) if text else walk(hwnd, roles=roles)
    r["matched"] = r.get("matched", [])[:10]
    r.pop("other", None)
    print(json.dumps(r, ensure_ascii=False, default=str)[:4000])
