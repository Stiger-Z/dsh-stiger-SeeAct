# -*- coding: utf-8 -*-
"""给金蝶客户端截图打红框 + 箭头 + 说明（V2.0 F4.3，2026-11-30 按用户口径升级）。

用户口径（逐字）：
  「红字尽量不要遮挡原来的文字，描述尽量箭头指向明确字段并圈红。」
  「非新增圈选重点字段，需要说明的再加说明项。」

所以现在的画法：
  1) 红框只圈**字段值本身**（不是整行、不是整块），一图不超过 3–4 个；
  2) 文字标签一律放在**空白处**，用箭头指到红框，绝不压在被说明的字上；
  3) 标签带白底，压到浅色底也读得清；更长的话写成 note（说明项）。
  4) 新增字段/新增单据才做整块圈选，其余只圈重点。

用法（run_python 里 import，或命令行）：
    python scripts/annotate_shot.py spec.json
spec 形如：
    {"src": "...png", "dst": "...png",
     "marks": [
       {"box": [x, y, w, h], "label": "单据状态", "label_at": [x, y], "arrow": 1},
       {"note": "模板没配全时不出凭证", "at": [x, y], "arrow_to": [x, y]},
       {"box": [x, y, w, h]},                      # 只圈不标
     ]}
坐标一律是**图片坐标**（不是屏幕坐标）。label 省略 label_at 时写在红框上方；
arrow=1 时从标签画箭头到红框最近边。

编号样式（2026-12-05 定稿，替代箭头标注；表单页与表格页同一套字/号/框）：
    {"src": "...png", "dst": "...png", "style": "numbered",
     "marks": [{"box": [x, y, w, h], "text": "物料属性：自制或外购"}],
     "legend_at": [340, 760],     # 说明块左上角；不给则放 (10,10) 并打 WARN
     "single": false}             # true = 并列字段单行连写（表格页）
角标是红底白字圆（r=12、数字 18 px），框内右端有空白就放框内，没有就放**框外上方**；
说明块白底红边、22 px 粗体、行高 30、逐条 ①②③，**不用引线**。
"""
import json
import math
import os
import sys

from PIL import Image, ImageDraw, ImageFont

RED = (214, 40, 40)
WHITE = (255, 255, 255)
FONT_CANDIDATES = [
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\simhei.ttf",
]


def _font(size):
    for p in FONT_CANDIDATES:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def _label(d, xy, text, font, pad=4):
    """白底 + 红字标签，返回**白底外框** (l, t, r, b)。

    返白底框而不是文字墨迹框：箭头要按白底框外缘起线，
    否则线尾会压在字上（2026-12-05 用户指出「箭头尾部的线穿过文字」）。
    """
    l, t, r, b = d.textbbox((0, 0), text, font=font)
    w, h = r - l, b - t
    x, y = int(xy[0]), int(xy[1])
    box = (x - pad, y - pad, x + w + pad, y + h + pad + 2)
    d.rectangle(list(box), fill=WHITE)
    d.text((x - l, y - t), text, font=font, fill=RED)
    return box


def _exit_point(rect, target, gap=6):
    """矩形（标签白底框）朝 target 方向与边框的交点，再沿方向外扩 gap px。

    起线点由此保证落在标签框**外面**，直线段不再穿过标签文字。
    """
    l, t, r, b = rect
    cx, cy = (l + r) / 2.0, (t + b) / 2.0
    dx, dy = target[0] - cx, target[1] - cy
    if dx == 0 and dy == 0:
        return (int(cx), int(b + gap))
    halfw, halfh = (r - l) / 2.0, (b - t) / 2.0
    sx = halfw / abs(dx) if dx else float("inf")
    sy = halfh / abs(dy) if dy else float("inf")
    s = min(sx, sy)
    px, py = cx + dx * s, cy + dy * s
    n = math.hypot(dx, dy)
    return (int(round(px + dx / n * gap)), int(round(py + dy / n * gap)))


def _snap_tip(pt, boxes, tol=26):
    """箭头尖离某个红框边 <= tol 时吸到框线上，避免「差一点没指到框」。"""
    best = None
    for b in boxes:
        q = _nearest_on_box(b, pt)
        dist = math.hypot(q[0] - pt[0], q[1] - pt[1])
        if dist <= tol and (best is None or dist < best[0]):
            best = (dist, q)
    return best[1] if best else pt


def _seg_hits_rect(rect, p0, p1, skip_u=0.05):
    l, t, r, b = rect
    for i in range(41):
        u = i / 40.0
        if u < skip_u:
            continue
        px = p0[0] + (p1[0] - p0[0]) * u
        py = p0[1] + (p1[1] - p0[1]) * u
        if l < px < r and t < py < b:
            return True
    return False


def _pick_anchor(box, rect, gap=6):
    """在红框边上挑一个「线从标签框外走、不回头穿字」的落点。

    标签有时会被放在红框边上（甚至压住一条边框），此时最近点正好在标签背后，
    线就会拐回去穿过文字。所以沿整条边框采样，取「连线干净 + 离标签最近」的那个点。
    """
    l, t, r, b = rect
    cx, cy = (l + r) / 2.0, (t + b) / 2.0
    x, y, w, h = [int(v) for v in box]
    cands = []
    for xx in range(x, x + w + 1, 2):
        cands.append((xx, y))
        cands.append((xx, y + h))
    for yy in range(y, y + h + 1, 2):
        cands.append((x, yy))
        cands.append((x + w, yy))
    best = None
    for c in cands:
        st = _exit_point(rect, c, gap)
        if _seg_hits_rect(rect, st, c):
            continue
        d = math.hypot(c[0] - cx, c[1] - cy)
        if best is None or d < best[0]:
            best = (d, c, st)
    if best is None:
        c = _nearest_on_box(box, (cx, cy))
        return c, _exit_point(rect, c, gap)
    return best[1], best[2]


def _arrow(d, p0, p1, color=RED, width=3, head=11):
    """从 p0 画到 p1，末端带箭头。"""
    x0, y0 = p0
    x1, y1 = p1
    ang = math.atan2(y1 - y0, x1 - x0)
    # 线尾留出箭头长度，避免线条捅出箭头尖
    bx, by = x1 - head * 0.8 * math.cos(ang), y1 - head * 0.8 * math.sin(ang)
    d.line([(x0, y0), (bx, by)], fill=color, width=width)
    pts = [
        (x1, y1),
        (x1 - head * math.cos(ang - 0.42), y1 - head * math.sin(ang - 0.42)),
        (x1 - head * math.cos(ang + 0.42), y1 - head * math.sin(ang + 0.42)),
    ]
    d.polygon(pts, fill=color)


def _nearest_on_box(box, from_pt):
    """求矩形边框上离 from_pt 最近的点，箭头尖落在框线上。"""
    x, y, w, h = box
    cx = min(max(from_pt[0], x), x + w)
    cy = min(max(from_pt[1], y), y + h)
    # 贴哪条边：取距离最小的边，然后把另一维夹进去
    d_edge = {
        "l": abs(cx - x), "r": abs(cx - (x + w)),
        "t": abs(cy - y), "b": abs(cy - (y + h)),
    }
    side = min(d_edge, key=d_edge.get)
    if side == "l":
        return (x, cy)
    if side == "r":
        return (x + w, cy)
    if side == "t":
        return (cx, y)
    return (cx, y + h)


BADGES = "①②③④⑤⑥⑦⑧⑨"


def _ink_bbox(im, box, thr=200):
    """框内墨迹包围盒（图片坐标）；框里没字返回 None。"""
    x, y, w, h = [int(v) for v in box]
    g = im.crop((x, y, x + w, y + h)).convert("L")
    mask = g.point(lambda p: 255 if p < thr else 0)
    bb = mask.getbbox()
    if not bb:
        return None
    return (x + bb[0], y + bb[1], x + bb[2], y + bb[3])


def _badge_pos(im, box, r=12, at=None):
    """角标中心：框内右端够空就放框内，否则框外上方居中；marks 里给了 badge_at 则照它放。"""
    if at:
        return (int(at[0]), int(at[1]))
    x, y, w, h = [int(v) for v in box]
    ink = _ink_bbox(im, box)
    if ink and (x + w) - ink[2] >= 2 * r + 6:
        return (x + w - r - 4, y + h // 2)
    return (x + w // 2, y - r - 3)


def _badge(d, cx, cy, num, r=12, fs=18):
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=RED, outline=WHITE, width=2)
    f = _font(fs)
    t = BADGES[num % len(BADGES)]
    l, t_, rr, bb = d.textbbox((0, 0), t, font=f)
    d.text((cx - (l + rr) / 2, cy - (t_ + bb) / 2), t, font=f, fill=WHITE)


def _legend(d, at, lines, font_size=22, lh=30, pad=14, single=False):
    """白底红边说明块，逐条 ①②③；single=True 时并成一行。返回外框。"""
    f = _font(font_size)
    if single:
        texts = [" ".join("%s%s" % (BADGES[i % len(BADGES)], s) for i, s in enumerate(lines))]
    else:
        texts = ["%s%s" % (BADGES[i % len(BADGES)], s) for i, s in enumerate(lines)]
    wmax = max(int(d.textbbox((0, 0), t, font=f)[2]) for t in texts)
    W, H = wmax + pad * 2, lh * len(texts) + 8
    x, y = int(at[0]), int(at[1])
    d.rectangle([x, y, x + W, y + H], fill=WHITE, outline=RED, width=2)
    for i, t in enumerate(texts):
        d.text((x + pad, y + 4 + i * lh), t, font=f, fill=RED)
    return (x, y, x + W, y + H)


def annotate_numbered(src, dst, marks, legend_at=None, thickness=3,
                      font_size=22, single=False):
    """编号样式：每框一个角标，说明块逐条编号，不画引线。"""
    im = Image.open(src).convert("RGB")
    d = ImageDraw.Draw(im)
    texts = []
    for m in marks:
        x, y, w, h = [int(v) for v in m["box"]]
        # 先量角标位置、再画框：本框的红线一旦落进 crop 就被 _ink_bbox 当成墨迹，
        # 「框内右端够空」永远不成立，角标只能退到框外上方去压表头。
        cx, cy = _badge_pos(im, (x, y, w, h), at=m.get("badge_at"))
        d.rectangle([x, y, x + w, y + h], outline=RED, width=thickness)
        _badge(d, cx, cy, len(texts))
        texts.append(m.get("text", ""))
    if texts:
        at = legend_at or (10, 10)
        if legend_at is None:
            print("WARN 未给 legend_at，说明块放在 (10,10)")
        _legend(d, at, texts, font_size=font_size, single=single)
    im.save(dst)
    return im.size


def annotate(src, dst, marks, thickness=3, font_size=22):
    im = Image.open(src).convert("RGB")
    d = ImageDraw.Draw(im)
    font = _font(font_size)
    all_boxes = [m["box"] for m in marks if m.get("box")]
    issues = []

    for m in marks:
        box = m.get("box")
        if box:
            x, y, w, h = [int(v) for v in box]
            d.rectangle([x, y, x + w, y + h], outline=RED, width=thickness)

        text = m.get("label")
        if text:
            lx, ly = m.get("label_at", [box[0], max(0, box[1] - font_size - 8)])
            lb = _label(d, (lx, ly), text, font)
            if m.get("arrow") and box:
                tgt, start = _pick_anchor(box, lb, gap=6)
                _arrow(d, start, tgt)
                issues += _check_tail(lb, start, tgt, text)

        note = m.get("note")
        if note:
            at = m.get("at", [10, 10])
            nb = _label(d, (at[0], at[1]), note, font)
            if m.get("arrow_to"):
                tgt = _snap_tip(tuple(m["arrow_to"]), all_boxes)
                start = _exit_point(nb, tgt, gap=8)
                _arrow(d, start, tgt)
                issues += _check_tail(nb, start, tgt, note)
    im.save(dst)
    if issues:
        print("WARN 线尾贴字:", "; ".join(issues))
    return im.size


def _check_tail(rect, start, end, text):
    """自检：起线点不在标签框内，且线段不穿过标签框。"""
    out = []
    l, t, r, b = rect
    if l <= start[0] <= r and t <= start[1] <= b:
        out.append("%r 起线在标签框内 %r" % (text[:8], start))
    x0, y0 = start
    x1, y1 = end
    hits = 0
    for i in range(41):
        u = i / 40.0
        if u < 0.05:
            continue          # 起线点本身贴着框，允许
        px = x0 + (x1 - x0) * u
        py = y0 + (y1 - y0) * u
        if l < px < r and t < py < b:
            hits += 1
    if hits:
        out.append("%r 线穿字 %d 点 (%r->%r)" % (text[:8], hits, start, end))
    return out


def strips(src, dst, regs, gap=10, border=(150, 150, 150), same_width=None):
    """把一张图的若干区域按顺序**竖着拼**成一张（单据头左右分幅用）。

    regs = [(x, y, w, h), ...]，按给的顺序自上而下排；宽度不一致时按最宽的对齐左缘。
    用途：单据页单据头横跨 1400 px，整幅插图到 14.92 cm 宽时正文字只有约 4 pt（读者看不清是哪张单）；
    拆成「左半（单据编号/业务日期/单据状态/供应商/金额）＋右半（立账类型/备注）」再竖拼，
    宽度减半、字放大一倍，单据编号一眼可辨。
    """
    im = Image.open(src).convert("RGB")
    parts = [im.crop((int(x), int(y), int(x + w), int(y + h))) for x, y, w, h in regs]
    W = max(p.width for p in parts)
    H = sum(p.height for p in parts) + gap * (len(parts) - 1)
    canvas = Image.new("RGB", (W, H), (255, 255, 255))
    y = 0
    for p in parts:
        canvas.paste(p, (0, y))
        d = ImageDraw.Draw(canvas)
        d.rectangle([0, y, p.width - 1, y + p.height - 1], outline=border, width=1)
        y += p.height + gap
    canvas.save(dst)
    return canvas.size


def main():
    spec = json.load(open(sys.argv[1], encoding="utf-8"))
    if spec.get("strips"):
        print("strips ok", *strips(spec["src"], spec["dst"], spec["strips"],
                                   spec.get("gap", 10)))
        return
    if spec.get("style") == "numbered":
        w, h = annotate_numbered(spec["src"], spec["dst"], spec["marks"],
                                 spec.get("legend_at"), spec.get("thickness", 3),
                                 spec.get("font_size", 22), spec.get("single", False))
        print("ok numbered", spec["dst"], w, h)
        return
    w, h = annotate(spec["src"], spec["dst"], spec["marks"],
                    spec.get("thickness", 3), spec.get("font_size", 22))
    print("ok", spec["dst"], w, h)


if __name__ == "__main__":
    main()
