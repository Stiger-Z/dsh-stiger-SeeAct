# -*- coding: utf-8 -*-
"""在截图里按「词簇」量出工具栏/表单项的精确矩形，避免肉眼估坐标。

用法:
  python measure_words.py <png> <y0> <y1> [x0] [x1] [gap] [minw]

输出每个词簇的 (x0, x1) 以及该簇内的文字包围盒 (x0,y0,x1,y1)。

原理: 在指定横向条带内做「列投影」，深色像素(灰度<120)的连续列为一段；
      词与词之间的空白列宽 > gap 就断开。中文字与字之间太近，用 gap 控制。
拿到 bbox 后直接用它做红框: 框 = (x0-4, y0-3, w+8, h+6)。
"""
import sys

import numpy as np
from PIL import Image


def main():
    p = sys.argv[1]
    y0, y1 = int(sys.argv[2]), int(sys.argv[3])
    x0 = int(sys.argv[4]) if len(sys.argv) > 4 else 0
    x1 = int(sys.argv[5]) if len(sys.argv) > 5 else 1920
    gap = int(sys.argv[6]) if len(sys.argv) > 6 else 8
    minw = int(sys.argv[7]) if len(sys.argv) > 7 else 6

    a = np.array(Image.open(p).convert("L"))
    sub = a[y0:y1, x0:x1] < 120
    col = sub.any(axis=0)
    runs, s, last = [], None, None
    for i, v in enumerate(col):
        if v:
            if s is None:
                s = i
            last = i
        else:
            if s is not None and last is not None and i - last > gap:
                if last - s + 1 >= minw:
                    runs.append((x0 + s, x0 + last))
                s = None
    if s is not None:
        runs.append((x0 + s, x0 + last))

    for s, e in runs:
        seg = a[y0:y1, s:e + 1] < 120
        ys = np.where(seg.any(axis=1))[0]
        xs = np.where(seg.any(axis=0))[0]
        bx = (s + xs[0], y0 + ys[0], s + xs[-1], y0 + ys[-1])
        print("x%d-%d  bbox=%s  ->  框=[%d,%d,%d,%d]" % (
            s, e, bx, bx[0] - 4, bx[1] - 3, bx[2] - bx[0] + 8, bx[3] - bx[1] + 6))


if __name__ == "__main__":
    main()
