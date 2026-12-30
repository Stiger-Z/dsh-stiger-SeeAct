# -*- coding: utf-8 -*-
"""自检：把 spec 的每条 box 与截图里真实“输入框”矩形比对，只在可信匹配时判定。

判定规则：
- 候选必须 IoU >= 0.35 且宽高差 <= 60/40，否则视为 no-match（不算失败）；
- 匹配上后 |dx|、|dy| > 3 记为 OFF（说明 origin 或坐标有问题）。

用法：python snap_check.py <spec.json> [--apply]
"""
import json
import sys
from collections import deque

from PIL import Image

FILL = (232, 235, 240)
TOL = 6


def is_fill(c):
    return all(abs(c[i] - FILL[i]) <= TOL for i in range(3))


def detect_rects(im, min_w=40, min_h=15, max_h=60):
    W, H = im.size
    px = im.load()
    seen = bytearray(W * H)
    rects = []
    for y in range(90, min(H, 700)):
        for x in range(0, W):
            idx = y * W + x
            if seen[idx] or not is_fill(px[x, y]):
                continue
            q = deque([(x, y)])
            seen[idx] = 1
            x0 = x1 = x
            y0 = y1 = y
            n = 0
            while q:
                cx, cy = q.popleft()
                n += 1
                if cx < x0:
                    x0 = cx
                if cx > x1:
                    x1 = cx
                if cy < y0:
                    y0 = cy
                if cy > y1:
                    y1 = cy
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = cx + dx, cy + dy
                    if 0 <= nx < W and 90 <= ny < min(H, 700):
                        ni = ny * W + nx
                        if not seen[ni] and is_fill(px[nx, ny]):
                            seen[ni] = 1
                            q.append((nx, ny))
            w = x1 - x0 + 1
            h = y1 - y0 + 1
            if w >= min_w and min_h <= h <= max_h and n > 400:
                rects.append((x0, y0, w, h))
    merged = []
    for r in sorted(rects, key=lambda r: (r[1], r[0])):
        placed = False
        for i, m in enumerate(merged):
            if abs(m[1] - r[1]) <= 4 and r[0] <= m[0] + m[2] + 6 and r[0] + r[2] >= m[0] - 6:
                nx0 = min(m[0], r[0])
                ny0 = min(m[1], r[1])
                nx1 = max(m[0] + m[2], r[0] + r[2])
                ny1 = max(m[1] + m[3], r[1] + r[3])
                merged[i] = (nx0, ny0, nx1 - nx0, ny1 - ny0)
                placed = True
                break
        if not placed:
            merged.append(r)
    return merged


def iou(a, b):
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    x0 = max(ax, bx)
    y0 = max(ay, by)
    x1 = min(ax + aw, bx + bw)
    y1 = min(ay + ah, by + bh)
    if x1 <= x0 or y1 <= y0:
        return 0.0
    inter = (x1 - x0) * (y1 - y0)
    return inter / float(aw * ah + bw * bh - inter)


def main():
    path = sys.argv[1]
    spec = json.load(open(path, encoding="utf-8"))
    im = Image.open(spec["src"]).convert("RGB")
    ox, oy = spec.get("origin", [0, 0])
    rects = detect_rects(im)
    print("image", im.size, "origin", (ox, oy), "detected", len(rects), "input rects")
    bad = 0
    matched = 0
    for b in spec.get("boxes", []):
        r = b["rect"]
        img_r = (r[0] - ox, r[1] - oy, r[2], r[3])
        cands = [(iou(img_r, c), c) for c in rects]
        cands.sort(reverse=True)
        sc, best = cands[0]
        if sc < 0.35 or abs(best[2] - r[2]) > 60 or abs(best[3] - r[3]) > 40:
            print(f"box {b['num']}: no-match (best iou={sc:.2f}) img_rect={img_r}")
            continue
        matched += 1
        dx = best[0] - img_r[0]
        dy = best[1] - img_r[1]
        ok = abs(dx) <= 3 and abs(dy) <= 3
        if not ok:
            bad += 1
        print(f"box {b['num']}: img={img_r} found={best} iou={sc:.2f} d=({dx},{dy}) {'OK' if ok else 'OFF'}")
    print(f"MATCHED {matched} OFF {bad}")
    sys.exit(0 if bad == 0 else 2)


if __name__ == "__main__":
    main()
