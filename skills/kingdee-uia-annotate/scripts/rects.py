# -*- coding: utf-8 -*-
"""列出截图中所有“输入框”矩形（底色 232,235,240），按 y 再 x 排序。

用法：python rects.py <图片路径> [--region y0,y1]
"""
import sys
from collections import deque

from PIL import Image

FILL = (232, 235, 240)
TOL = 6


def is_fill(c):
    return all(abs(c[i] - FILL[i]) <= TOL for i in range(3))


def detect(im, y0=90, y1=760, min_w=40, min_h=15, max_h=60):
    W, H = im.size
    y1 = min(y1, H)
    px = im.load()
    seen = bytearray(W * H)
    rects = []
    for y in range(y0, y1):
        for x in range(0, W):
            idx = y * W + x
            if seen[idx] or not is_fill(px[x, y]):
                continue
            q = deque([(x, y)])
            seen[idx] = 1
            x0 = x1 = x
            yy0 = yy1 = y
            n = 0
            while q:
                cx, cy = q.popleft()
                n += 1
                if cx < x0:
                    x0 = cx
                if cx > x1:
                    x1 = cx
                if cy < yy0:
                    yy0 = cy
                if cy > yy1:
                    yy1 = cy
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = cx + dx, cy + dy
                    if 0 <= nx < W and y0 <= ny < y1:
                        ni = ny * W + nx
                        if not seen[ni] and is_fill(px[nx, ny]):
                            seen[ni] = 1
                            q.append((nx, ny))
            w = x1 - x0 + 1
            h = yy1 - yy0 + 1
            if w >= min_w and min_h <= h <= max_h and n > 400:
                rects.append((x0, yy0, w, h))
    # 合并同行的相邻碎片
    merged = []
    for r in sorted(rects, key=lambda r: (r[1], r[0])):
        placed = False
        for i, m in enumerate(merged):
            if abs(m[1] - r[1]) <= 4 and r[0] <= m[0] + m[2] + 8 and r[0] + r[2] >= m[0] - 8:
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


def main():
    path = sys.argv[1]
    y0, y1 = 90, 760
    for a in sys.argv[2:]:
        if a.startswith("--region"):
            y0, y1 = [int(v) for v in a.split("=")[1].split(",")]
    im = Image.open(path).convert("RGB")
    rects = detect(im, y0, y1)
    print(f"{path} {im.size} rects={len(rects)}")
    for i, r in enumerate(rects, 1):
        print(f"#{i:02d} x={r[0]:4d} y={r[1]:4d} w={r[2]:4d} h={r[3]:3d}")


if __name__ == "__main__":
    main()
