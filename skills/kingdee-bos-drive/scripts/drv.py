# -*- coding: utf-8 -*-
"""BOS IDE 常驻驱动：**一次起进程，多次做动作**。

为什么要有它（2026-11-26 实测）：`run_python` 每次都是新进程，`import bos_ide` +
`find_pid()` 重扫窗口 ≈ 4.9 秒/次；一次会话里用了 55 次 = 320 秒，其中大半是重复启动。
常驻后每条命令只付 IPC 成本（毫秒级），「动一下」不再等于「起一次 Python」。

用法（见行 `run_python` 或 shell 里起一次，然后按行喂 JSON）：

    python drv.py
    {"op":"ping"}                                   → {"ok":true,"pid":33252}
    {"op":"navigate","node":"[KD]采购订单"}           → 定位→左键→截图，一轮完成
    {"op":"navigate","node":"[KD]采购订单","menu":"扩展"}  → 再右键并点「扩展」
    {"op":"navigate","node":"采购订单","dry_run":true}   → 只定位不点
    {"op":"panels"}                                 → 子窗口的 MSAA 根角色（OUTLINE 树 / TABLE 属性表）
    {"op":"tree","node":"采购订单"}                    → 只用 MSAA 找树行（不点、不 OCR）
    {"op":"prop","hwnd":264632,"label":"名称"}         → 读一个属性格的 accValue（不动界面）
    {"op":"prop_cells","hwnd":264632}                → 整张属性表 {行名: 值}
    {"op":"canvas","surf":11273724,"label":"宽度","delta":20,"before":[...]}
                                                     → 画布增量复核（before 用 sig 取）
    {"op":"sig","surf":11273724}                     → 画布控件窗口快照（改属性前先取）
    {"op":"set","hwnd":264632,"surf":11273724,"label":"宽度","value":"300"}
                                                     → 改属性 + 读回 + 画布增量复核
    {"op":"repaint","surf":11273724}                 → 只强制重绘设计面（不改数据）
    {"op":"ocr","box":[1670,100,250,460]}            → OCR 结果
    {"op":"shot","box":[0,0,800,600],"path":"D:\\x.png"}
    {"op":"click","x":1806,"y":228,"right":false}
    {"op":"paste","text":"采购订单"}                   → 写剪贴板 + Ctrl+V，回读剪贴板
    {"op":"windows"}                                 → 顶层窗口精简清单
    {"op":"quit"}

安全口径：
  · 不做「找不到就盲点」—— navigate 的节点/菜单项必须 OCR 命中才点；
  · paste 只写剪贴板并按键，不猜输入框位置（先 navigate/click 到位）；
  · 每行命令独立，异常只回 {"ok":false,"reason":"exception",...}，进程不退出。
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import bos_ide as b  # noqa: E402

_pid = None


def pid():
    global _pid
    if _pid is None:
        _pid = b.find_pid()
    return _pid


def _box(cmd):
    return tuple(int(v) for v in cmd["box"]) if cmd.get("box") else None


def handle(cmd):
    op = cmd.get("op")
    if op in ("ping", "pid"):
        return {"ok": True, "pid": pid()}
    if op == "windows":
        p = pid()
        if not p:
            return {"ok": False, "reason": "ide-not-running"}
        rows = []
        for h in b.all_windows(p):
            if b.u32.IsWindowVisible(h):
                rows.append({"h": h, "title": b.win_text(h), "box": b.win_box(h)})
        return {"ok": True, "windows": rows}
    if op == "shot":
        img = b.shot(_box(cmd))
        out = {"ok": True, "size": list(img.size), "sha": b.shot_sha(img)}
        if cmd.get("path"):
            img.save(cmd["path"])
            out["path"] = cmd["path"]
        return out
    if op == "ocr":
        return {"ok": True, "result": b.ocr(box=_box(cmd))}
    if op == "click":
        b.click(int(cmd["x"]), int(cmd["y"]),
                right=bool(cmd.get("right")), double=bool(cmd.get("double")))
        return {"ok": True, "clicked": [int(cmd["x"]), int(cmd["y"])]}
    if op == "paste":
        b.paste(cmd.get("text"))
        return {"ok": True, "clipboard": b.get_clipboard()}
    if op == "navigate":
        p = pid()
        if not p:
            return {"ok": False, "reason": "ide-not-running"}
        return b.navigate_tree(p, cmd["node"], cmd.get("menu") or None,
                               dry_run=bool(cmd.get("dry_run")),
                               save_shot=cmd.get("save_shot"))
    if op == "panels":
        p = pid()
        if not p:
            return {"ok": False, "reason": "ide-not-running"}
        rows = [{"hwnd": h, "role": role, "box": list(box), "kids": n}
                for h, role, box, n in b.msaa_panels(p)
                if role in ("OUTLINE", "TABLE", "LIST", "PAGETABLIST")]
        return {"ok": True, "panels": rows}
    if op == "tree":
        p = pid()
        if not p:
            return {"ok": False, "reason": "ide-not-running"}
        h = b.tree_panel_msaa(p) or b.find_tree_panel(p)
        if not h:
            return {"ok": False, "reason": "tree-panel-not-found",
                    "hint": "先展开左栏「项目」；或用 region= 给屏幕区域"}
        hit = b.tree_find_msaa(h, cmd["node"])
        return {"ok": bool(hit), "panel": h, **(hit or {"reason": "node-not-found"})}
    if op == "prop":
        cells = b.prop_cells_msaa(int(cmd["hwnd"]))
        hit = b.match_cell(cells, cmd.get("label") or "")
        return {"ok": bool(hit) and hit["box"][2] > 0, "label": cmd.get("label"),
                "value": (hit or {}).get("value"), "box": list((hit or {}).get("box") or ()),
                "known": list(cells)[:20]}
    if op == "prop_cells":
        cells = b.prop_cells_msaa(int(cmd["hwnd"]))
        return {"ok": bool(cells), "cells": {k: v["value"] for k, v in cells.items()}}
    if op == "sig":
        # 画布快照（改属性前取一次，改完用它比增量）
        snap = b.canvas_sig(int(cmd.get("surf") or 0))
        return {"ok": bool(snap), "count": len(snap), "sig": snap}
    if op == "canvas":
        # 画布增量复核（2026-11-26）：属性 Δ 必须原样出现在画布控件窗口上
        before = cmd.get("before")
        surf = int(cmd.get("surf") or 0)
        if before is None:
            return {"ok": False, "reason": "need-before",
                    "hint": "先 {\"op\":\"sig\",\"surf\":…} 取快照、改完再把这个快照塞进 before"}
        return b.canvas_check(before, surf, cmd["label"], int(cmd["delta"]),
                              tol=float(cmd.get("tol", 2)),
                              redraw=bool(cmd.get("redraw", True)))
    if op == "set":
        surf = int(cmd["surf"]) if cmd.get("surf") else None
        ok = b.set_prop(int(cmd["hwnd"]), cmd["label"], cmd["value"], surf=surf)
        return {"ok": ok, "label": cmd["label"], "value": cmd["value"],
                "canvas": b.last_canvas_check()}
    if op == "repaint":
        return {"ok": bool(b.repaint(int(cmd.get("surf") or 0)))}
    if op == "quit":
        return {"ok": True, "bye": True}
    return {"ok": False, "reason": "unknown-op", "op": op}


def main():
    try:
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        real_out = sys.stdout
        try:
            cmd = json.loads(line)
            # 动作里的诊断行（set_prop 的「读回不符 / 没进编辑态」）走 stderr：
            # 这个进程的 stdout 是 JSON 通道，混一行进去对面就整条解不出来。
            sys.stdout = sys.stderr
            try:
                r = handle(cmd)
            finally:
                sys.stdout = real_out
        except Exception as e:  # 单条命令失败不拖垮常驻进程
            sys.stdout = real_out
            r = {"ok": False, "reason": "exception", "error": "%s: %s" % (type(e).__name__, e)}
        sys.stdout.write(json.dumps(r, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        if r.get("bye"):
            break


if __name__ == "__main__":
    if "--offline" in sys.argv:                    # 文档里写的是 drv.py --offline，别再空跑
        print(b.selftest_offline())
    else:
        main()
