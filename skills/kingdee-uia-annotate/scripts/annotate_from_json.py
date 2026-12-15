# -*- coding: utf-8 -*-
"""通用标注渲染：读 spec.json，按 UIA 矩形画红框 + 序号徽标 + 底部图例。

spec.json:
{
  "src":  "截图路径",
  "out":  "输出路径",
  "legend": ["① ...", "② ..."],
  "boxes": [ {"num": 1, "rect": [x,y,w,h], "badge": "tl"}, ... ]
}
badge: tl / tr / bl / br（徽标放在框的哪个角）
"""
import json
import os
import sys

from PIL import Image, ImageDraw, ImageFont

RED = (228, 0, 43)
WHITE = (255, 255, 255)


def font(size, bold=False):
    paths = ([r"C:\Windows\Fonts\msyhbd.ttc", r"C:\Windows\Fonts\msyh.ttc"] if bold
             else [r"C:\Windows\Fonts\msyh.ttc", r"C:\Windows\Fonts\msyhbd.ttc"])
    for p in paths:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()


def badge(d, cx, cy, num, r=11):
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=WHITE, outline=RED, width=2)
    f = font(14, True)
    t = str(num)
    tw = d.textlength(t, font=f)
    d.text((cx - tw / 2, cy - 8), t, fill=RED, font=f)


def render(spec):
    im = Image.open(spec["src"]).convert("RGB")
    d = ImageDraw.Draw(im)
    # UIA 给的是屏幕坐标；截图原点可能不是 (0,0)（窗口 maximized 时是 -8,-8）。
    # 用 origin 换算：image = uia - origin
    ox, oy = spec.get("origin", [0, 0])

    for b in spec.get("boxes", []):
        x, y, w, h = b["rect"]
        x -= ox
        y -= oy
        d.rounded_rectangle([x, y, x + w, y + h], radius=6, outline=RED, width=3)
        pos = b.get("badge", "tl")
        off = 6  # 徽标往框外挪 6px，尽量不压住控件里的文字
        if pos == "tl":
            cx, cy = x - off, y - off
        elif pos == "tr":
            cx, cy = x + w + off, y - off
        elif pos == "bl":
            cx, cy = x - off, y + h + off
        else:
            cx, cy = x + w + off, y + h + off
        if b.get("num") is not None:
            badge(d, cx, cy, b["num"])

    legend = spec.get("legend") or []
    if legend:
        lf = font(19)
        lh = 30
        strip = lh * len(legend) + 16
        canvas = Image.new("RGB", (im.width, im.height + strip), WHITE)
        canvas.paste(im, (0, 0))
        dd = ImageDraw.Draw(canvas)
        dd.line([(0, im.height), (im.width, im.height)], fill=(200, 200, 200), width=1)
        for i, line in enumerate(legend):
            dd.text((12, im.height + 8 + i * lh), line, fill=RED, font=lf)
        im = canvas

    out = spec["out"]
    os.makedirs(os.path.dirname(out), exist_ok=True)
    im.save(out)
    print("->", out, im.size)


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8") as f:
        render(json.load(f))
