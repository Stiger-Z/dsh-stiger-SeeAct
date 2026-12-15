# -*- coding: utf-8 -*-
"""红框复核器 v4 —— 两档判：拦「画错」的，只报「画紧」的。（2026-12-05 用户口径：「没发现这么多不合格」）

一、为什么不再用 4 px 当失败线
    全册 1212 个框，按「内缘 ≥4 px」判 971 个不合格（80%）——用户看成品说「没发现这么多」。
    抽查 17 个被判不合格的框逐张 5 倍放大（`.work\\zfix18\\sample_*.png`）：绝大多数是**框线离字 1 px**，
    字是完整的、缝是有的，成册尺寸（14.92 cm 宽 ≈ 原图 40%）下根本看不出来。
    原因不是量错，是历史口径：存量图按「墨迹外扩 4 px + 线宽 3 px」画 → 净空恒等于 1 px。
    所以 4 px 只能是**新出图的推荐值**，不能拿来判存量图有罪。

二、两档怎么分（判据在 `judge()`，判的是「框线内缘」到真实墨迹的距离）
    拦（退出码 1）：EMPTY 空框 ／ THIN 只蹭到面板线  —— 这两种是**框画错了**，任何尺寸下都看得出来。
    报（退出码 0）：TIGHT 内缘 <4 px —— 只报数 + 列前几个，供返修时挑，不判不合格。
                    `--strict` 时才计入不合格（新出图、返修当轮用它卡）。
    NOTE 白底红字说明项跳过；OK 合格。

三、量法（2026-12-05 v3 修的两个漏判，别改回去）
    a) 先把红行按**连续段**分组，上边＝第一段、下边＝最后一段，框取**外缘**，记线宽 t；
       旧版用「相邻两条红行」当上下边，3 px 线宽下框被内缩 2 px。
    b) 框内区域 = [y0+t, y1-t]，**不再内缩 PAD、也不再加回**；
       旧版先内缩 4 再 `+pad` 加回，报出的间距恒 ≥4 px，而阈值是 `<3` —— TIGHT 永远不触发（死门）。

用法：
    python scripts/check_boxes.py <目录|png> [...] [--json out.json] [--strict]
退出码：宽模式只对 空框/零星 报 1；--strict 时连 TIGHT 一起报 1。
"""
import json
import os
import sys

import numpy as np
from PIL import Image

RED = (214, 40, 40)
MIN_RUN = 40         # 横线最短长度（px），短于此的当文字笔画不认
MIN_SIDE = 18        # 框最短边（px）
INK_LUM = 200        # 低于此亮度算「文字墨迹」（黑字 0、蓝标签 ~110、灰占位 153；面板底 232+ 不算）
EDGE_MIN = 4         # 推荐净空（px）：内缘离字 ≥4，等于「外扩 = 线宽 + 4」
MAX_THICK = 6        # 线宽上限，超过当色块不认


def _red_mask(a):
    r = a[:, :, 0].astype(np.int16)
    g = a[:, :, 1].astype(np.int16)
    b = a[:, :, 2].astype(np.int16)
    return (r > 150) & (g < 120) & (b < 120)


def _runs(row_bool):
    if not row_bool.any():
        return []
    idx = np.flatnonzero(np.diff(np.r_[False, row_bool, False].astype(np.int8)))
    return list(zip(idx[0::2], idx[1::2] - 1))


def _groups(ys):
    out = []
    for y in sorted(ys):
        if out and y - out[-1][-1] == 1:
            out[-1].append(y)
        else:
            out.append([y])
    return out


def find_boxes(path):
    """返回 (图 numpy, [(x0,y0,x1,y1,t)])，坐标是框的**外缘**，t 是线宽。"""
    a = np.array(Image.open(path).convert("RGB"))
    m = _red_mask(a)
    h, w = m.shape
    hsegs = {}
    for y in range(h):
        for x0, x1 in _runs(m[y]):
            if x1 - x0 + 1 >= MIN_RUN:
                hsegs.setdefault((x0, x1), []).append(y)
    boxes = []
    for (x0, x1), ys in hsegs.items():
        gs = _groups(ys)
        if len(gs) < 2:
            continue
        for i in range(len(gs) - 1):
            top, bot = gs[i], gs[i + 1]
            t = len(top)
            if not (1 <= t <= MAX_THICK) or len(bot) > MAX_THICK:
                continue
            y0, y1 = top[0], bot[-1]
            if not (MIN_SIDE <= y1 - y0 <= 900):
                continue
            mid = slice(y0 + t, y1 - t + 1)
            if mid.stop <= mid.start:
                continue
            left = max(m[mid, min(w - 1, x0 + k)].mean() for k in range(t) if x0 + k < w)
            right = max(m[mid, max(0, x1 - k)].mean() for k in range(t))
            if left > 0.6 and right > 0.6:
                boxes.append((x0, y0, x1, y1, t))
    uniq = []
    for b in sorted(boxes, key=lambda t: (t[1], t[0], -(t[3] - t[1]))):
        if any(abs(b[0] - u[0]) <= 3 and abs(b[1] - u[1]) <= 3 and
               abs(b[2] - u[2]) <= 3 and abs(b[3] - u[3]) <= 3 for u in uniq):
            continue
        uniq.append(b)
    return a, uniq


def judge(a, box):
    """返回 (verdict, ink_ratio, darkest, edge_dist)。edge_dist 是墨迹到框线**内缘**的像素距离。"""
    x0, y0, x1, y1, t = box
    red = _red_mask(a)
    lum = a.mean(axis=2)
    inner_l = lum[y0 + t:y1 - t + 1, x0 + t:x1 - t + 1]
    inner_r = red[y0 + t:y1 - t + 1, x0 + t:x1 - t + 1]
    if inner_l.size == 0:
        return "EMPTY", 0.0, 255.0, 0
    # 说明项：框内几乎全是红字、没有黑/蓝正文
    red_ratio = float(inner_r.mean())
    ink = (inner_l < INK_LUM) & (~inner_r)
    ratio = float(ink.mean())
    darkest = float(inner_l[~inner_r].min()) if (~inner_r).any() else 255.0
    if red_ratio > 0.01 and ratio < 0.005:
        return "NOTE", ratio, darkest, 99
    if ratio < 0.005:
        return "EMPTY", ratio, darkest, 0
    ys, xs = np.where(ink)
    edge = int(min(xs.min(), ys.min(),
                   inner_l.shape[1] - 1 - xs.max(), inner_l.shape[0] - 1 - ys.max()))
    if ratio < 0.012:
        return "THIN", ratio, darkest, edge
    if edge < EDGE_MIN:
        return "TIGHT", ratio, darkest, edge
    return "OK", ratio, darkest, edge


def scan_one(path):
    a, boxes = find_boxes(path)
    out = []
    for b in boxes:
        v, ratio, darkest, edge = judge(a, b)
        out.append({"box": [int(t) for t in b[:4]], "line": int(b[4]),
                    "w": int(b[2] - b[0] + 1), "h": int(b[3] - b[1] + 1),
                    "verdict": v, "ink": round(ratio * 100, 2),
                    "darkest": round(darkest, 1), "edge": edge})
    return out


def iter_png(args):
    for p in args:
        if os.path.isdir(p):
            for name in sorted(os.listdir(p)):
                if name.lower().endswith(".png"):
                    yield os.path.join(p, name)
        elif p.lower().endswith(".png"):
            yield p


def main():
    strict = "--strict" in sys.argv
    argv = [x for x in sys.argv[1:] if not x.startswith("--")]
    out_json = None
    if "--json" in sys.argv:
        out_json = sys.argv[sys.argv.index("--json") + 1]
        argv = [x for x in argv if x != out_json]

    report, bad, tight_total, tight_lines = [], 0, 0, []
    FAIL = ("EMPTY", "THIN")
    for p in iter_png(argv):
        try:
            boxes = scan_one(p)
        except Exception as e:
            report.append({"file": p, "error": str(e)})
            bad += 1
            continue
        if not boxes:
            report.append({"file": p, "boxes": [], "note": "未找到红框（入口图或无框图）"})
            continue
        report.append({"file": p, "boxes": boxes})
        hard = [b for b in boxes if b["verdict"] in FAIL]
        tight = [b for b in boxes if b["verdict"] == "TIGHT"]
        tight_total += len(tight)
        if hard or (strict and tight):
            bad += 1
            name = os.path.basename(p)
            detail = "；".join("%s 框(%d,%d,%d,%d) 墨迹%.2f%% 边距%d" % (
                b["verdict"], b["box"][0], b["box"][1], b["box"][2], b["box"][3], b["ink"], b["edge"])
                for b in (hard + (tight if strict else [])))
            print("FAIL %-34s %s" % (name, detail))
        elif tight and len(tight_lines) < 12:
            name = os.path.basename(p)
            tight_lines.append("      %-34s 紧贴 %d 框，最窄 %d px" % (
                name, len(tight), min(b["edge"] for b in tight)))

    total_img = sum(1 for r in report if "boxes" in r)
    total_box = sum(len(r.get("boxes", [])) for r in report)
    cnt = {k: sum(1 for r in report for b in r.get("boxes", []) if b["verdict"] == k)
           for k in ("OK", "NOTE", "EMPTY", "THIN", "TIGHT")}
    if tight_lines:
        print("--- 紧贴提示（不判不合格，返修时挑） ---")
        print("\n".join(tight_lines))
        if tight_total > 12:
            print("      ……共 %d 框，全部明细见 --json" % tight_total)
    print("---")
    print("图 %d 张，框 %d 个：空框 %d、零星 %d、紧贴 %d、说明项 %d、合格 %d；不合格图 %d 张%s"
          % (total_img, total_box, cnt["EMPTY"], cnt["THIN"], cnt["TIGHT"], cnt["NOTE"], cnt["OK"], bad,
             "（--strict：紧贴也算不合格）" if strict else ""))
    if out_json:
        json.dump(report, open(out_json, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        print("明细:", out_json)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
