#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deterministic PPTX renderer for the /ppt skill.

The model writes deck.json (content structure only). This file owns every
coordinate, font size, fill, card, table and image crop. If a layout is
missing, add it here -- never in SKILL.md.

Usage:
    python render_deck.py deck.json out.pptx [--dump-text out.txt]
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import tempfile
from functools import lru_cache
from pathlib import Path

from lxml import etree
from PIL import Image, ImageFont
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_CONNECTOR, MSO_SHAPE, MSO_SHAPE_TYPE
from pptx.enum.chart import XL_CHART_TYPE, XL_LABEL_POSITION, XL_LEGEND_POSITION
from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
from pptx.oxml.ns import qn
from pptx.util import Inches, Pt

W, H = 13.333, 7.5
M = 0.72
CW = W - 2 * M
FONT = "Noto Sans SC"
FONT_SERIF = "Noto Serif SC"
FONT_LIGHT = FONT
FONT_MONO = "Consolas"

FONT_PATHS = {
    FONT: r"C:\Windows\Fonts\NotoSansSC-VF.ttf",
    FONT_SERIF: r"C:\Windows\Fonts\NotoSerifSC-VF.ttf",
    FONT_MONO: r"C:\Windows\Fonts\consola.ttf",
}

# One shared scale, nine steps at most. fit_text snaps to this ladder so a
# deck never grows the 15-20 arbitrary sizes that make a slide look generated.
SIZE_SCALE = (8.5, 10.5, 13.0, 16.0, 20.0, 30.0, 36.0, 54.0, 120.0)

BASE_LIGHT = {
    "dark": False,
    "bg": "F6F5F1",
    "surface": "FFFFFF",
    "card": "FFFFFF",
    "panel": "ECE9E2",
    "ink": "151515",
    "muted": "62605A",
    "rule": "D8D4CB",
    "deep": "101112",
    "on_deep": "F6F5F1",
    "on_deep_muted": "BDB7AC",
}

BASE_DARK = {
    "dark": True,
    "bg": "0D0E10",
    "surface": "15171A",
    "card": "181A1D",
    "panel": "1E2125",
    "ink": "F2F1EC",
    "muted": "A6A39B",
    "rule": "2A2D31",
    "deep": "07080A",
    "on_deep": "F2F1EC",
    "on_deep_muted": "A6A39B",
}

# Scenario is a grammar, not a skin: it changes density, type size, cover /
# section composition and the role of the accent. The grid and type scale stay
# shared, so five decks still look like one studio rather than five templates.
SCENARIOS = {
    "report": {
        "accent": "B8442A",
        "accent2": "2F5D50",
        "bg": "F5F1E8",
        "panel": "EAE3D5",
        "deep": "12100D",
        "title_size": 30,
        "body_size": 13,
        "cover_title_size": 54,
        "section_title_size": 36,
        "section_style": "split",
    },
    "proposal": {
        "accent": "2449D8",
        "accent2": "C8452D",
        "bg": "F3F4F1",
        "panel": "E7EAF2",
        "deep": "0B1020",
        "title_size": 32,
        "body_size": 14,
        "cover_title_size": 54,
        "section_title_size": 38,
        "section_style": "split",
    },
    "launch": {
        "accent": "D7FF3E",
        "accent2": "FF5A36",
        "bg": "0A0A0A",
        "panel": "1D1D1D",
        "deep": "050505",
        "title_size": 38,
        "body_size": 14,
        "cover_title_size": 54,
        "section_title_size": 48,
        "section_style": "poster",
    },
    "training": {
        "accent": "2F6B5A",
        "accent2": "C98A2E",
        "bg": "F7F4EC",
        "panel": "E6EEE6",
        "deep": "122019",
        "title_size": 30,
        "body_size": 15,
        "cover_title_size": 48,
        "section_title_size": 36,
        "section_style": "light",
    },
    "data": {
        "accent": "24507A",
        "accent2": "B5651D",
        "bg": "F6F7F4",
        "panel": "E9EEF3",
        "deep": "0D1822",
        "title_size": 28,
        "body_size": 12,
        "cover_title_size": 48,
        "section_title_size": 32,
        "section_style": "light",
    },
    "mono": {
        # 极简黑白高对比：几乎不用彩色，靠字号跨度和 0.75pt 细线建层次。
        # accent 只在一处点睛（结论前的短条、章程序号），不当色块用。
        "accent": "B8442A",
        "accent2": "8C8880",
        "bg": "FAFAF7",
        "panel": "E6E1D7",
        "deep": "0A0A0A",
        "title_size": 54,
        "body_size": 13,
        "cover_title_size": 54,
        "section_title_size": 54,
        "section_style": "swiss",
    },
}

KINDS = tuple(SCENARIOS)

# 视觉档：每档只比上一档多一层，语义可预测，选哪档看场合而不是看口味。
# plain → band → card → hero，文字一律不动，加的只是色带/色块/卡片/色柱。
VIBES = {
    "plain": "素：只有字和线，最像咨询报告",
    "band": "带：页眉通栏色带 + 编号色块",
    "card": "卡：再加白底卡片，商务汇报的标准密度",
    "hero": "伟：渐变封面 + 满版色柱章节，年会/发布会那种"
}
BAND_VIBES = ("band", "card", "hero")
CARD_VIBES = ("card", "hero")

# 四套设计语言：不是同一个骨架加装饰，而是封面构图 / 章节构图 / 正文密度 / 配色都不同。
# 用户先挑一套（`meta.design`），想换色时再给 `meta.palette`——两个维度互不绑死。
#   cover/section 是这套设计的默认构图；页面自己写了 layout 就以页面为准。
DESIGNS = {
    "consult": {
        "label": "咨询报告",
        "blurb": "米白纸 + 左右分栏 + 180pt 大年份，只有字和线",
        "kind": "report", "vibe": "plain",
        "cover": "big-year", "section": "light",
    },
    "pitch": {
        "label": "商务提案",
        "blurb": "左侧满版色块封面 + 白底卡片，提案标准密度",
        "kind": "proposal", "vibe": "card",
        "cover": "split", "section": "split",
    },
    "keynote": {
        "label": "发布会",
        "blurb": "深底满版渐变 + 居中大字 + 色柱大编号章节",
        "kind": "launch", "vibe": "hero",
        "cover": "center", "section": "poster",
    },
    "ledger": {
        "label": "数据报告",
        "blurb": "报头式纯字封面 + 页眉通栏带，密度最高",
        "kind": "data", "vibe": "band",
        "cover": "masthead", "section": "word",
    },
}
DESIGNS["mono"] = {
    "label": "极简黑白",
    "blurb": "瑞士网格 + 报刊感：54pt 大标题 / 54pt 数字 / 16pt 正文 / 8.5pt 标注，四级字号，只有线和一个砖红",
    "kind": "mono",
    "vibe": "plain",
    "cover": "swiss",
    "section": "swiss",
}

DESIGN_KEYS = tuple(DESIGNS)
# palette 只换强调色与深色，不动 bg/panel —— 底色明暗由 kind 的 mood 定，
# 这样「发布会的深底版式 + 提案的靛蓝强调」这种跨深浅组合才成立。
PALETTE_KEYS = ("accent", "accent2", "deep")


def resolve_style(meta: dict) -> dict:
    design = meta.get("design")
    if design and design not in DESIGNS:
        raise ValueError(f"meta.design must be one of {', '.join(DESIGN_KEYS)}, got {design!r}")
    d = DESIGNS.get(design) or {}
    kind = meta.get("kind") or d.get("kind") or "report"
    if kind not in SCENARIOS:
        raise ValueError(f"meta.kind must be one of {', '.join(KINDS)}, got {kind!r}")
    mood = meta.get("mood") or "light"
    if kind == "launch":
        mood = "dark"
    elif mood not in ("light", "dark"):
        raise ValueError(f"meta.mood must be light or dark, got {mood!r}")

    st = dict(BASE_DARK if mood == "dark" else BASE_LIGHT)
    sc = SCENARIOS[kind]
    # palette 只覆盖颜色，字号/密度/页序仍按 kind 走——所以「方案 A 的版式 + 方案 B 的配色」成立。
    palette = meta.get("palette")
    if palette:
        if palette not in SCENARIOS:
            raise ValueError(f"meta.palette must be one of {', '.join(KINDS)}, got {palette!r}")
        if palette != kind:
            pal = SCENARIOS[palette]
            sc = dict(sc)
            sc.update({k: pal[k] for k in PALETTE_KEYS})
    st.update({"accent": sc["accent"], "accent2": sc["accent2"], "deep": sc["deep"]})
    if mood == "light":
        st.update({"bg": sc["bg"], "panel": sc["panel"]})
    # vibe 决定「视觉层加到哪一层」：四档只差装饰，文字与骨架不动。
    vibe = meta.get("vibe") or d.get("vibe") or "card"
    if vibe not in VIBES:
        raise ValueError(f"meta.vibe must be one of {', '.join(VIBES)}, got {vibe!r}")
    st.update({"vibe": vibe, "card": "FFFFFF" if mood == "light" else "171B1F"})
    # 装饰用的浅调主色。hero 的色带/大编号必须跟 accent 同源——accent2 是「第二强调色」，
    # 与 accent 不保证和谐（report 是砖红 + 橄榄绿），拿它铺渐变底边会撞。
    st["accent_soft"] = _lift(sc["accent"], 0.55)
    st.update(
        {
            "name": f"{kind}-{mood}",
            "kind": kind,
            "mood": mood,
            "design": design,
            "design_cover": d.get("cover"),
            "design_section": d.get("section"),
            "title_size": sc["title_size"],
            "body_size": sc["body_size"],
            "cover_title_size": sc["cover_title_size"],
            "section_title_size": sc["section_title_size"],
            "section_style": sc["section_style"],
        }
    )
    return st


def rgb(h: str) -> RGBColor:
    h = h.lstrip("#")
    return RGBColor.from_string(h)


def _lift(h: str, k: float) -> str:
    """把颜色往白里提 k（0-1）。hero 的渐变从 deep 提到稍亮，白字始终压得住。"""
    h = h.lstrip("#")
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    r, g, b = (int(v + (255 - v) * k) for v in (r, g, b))
    return f"{r:02X}{g:02X}{b:02X}"


def _pil_font(size: int, font_name: str) -> ImageFont.FreeTypeFont:
    path = FONT_PATHS.get(font_name, FONT_PATHS[FONT])
    return ImageFont.truetype(path, size)


# PowerPoint 排出来的宽度比 PIL 的 getlength 更宽（中文与西文/数字交界处有自动间距，
# 字距也略有不同）。2026-11-27 用 10 页年度稿实测 8 条被版面检查判为「文字宽 > 框宽」的行：
# PowerPoint 实际宽 / PIL 估宽 = 1.033–1.059，中位 1.053。按 PIL 宽度贴着框断行，正文最后一行
# 会探出右边距约 5%（密排页肉眼可见）。所以断行时按 1/PP_WIDTH_RATIO 收窄，留出这段差。
PP_WIDTH_RATIO = 1.06


def measure(text: str, size: int, font_name: str = FONT) -> float:
    return _pil_font(int(size), font_name).getlength(text)


_TOKEN_RE = re.compile(r"[A-Za-z0-9%.,:/+\-]+|.", re.S)
_CLOSING = set("，。、；：！？）》」』】”’")
_OPENING = set("（《「『【“‘")


def wrap_text(text: str, size: int, max_w_in: float, font_name: str = FONT) -> list[str]:
    """Wrap by token; CJK breaks per char, Latin words stay together.

    Closing punctuation never starts a line; opening punctuation never ends
    one. A closing mark may overflow by one character, then fit_text rejects
    that size and tries the next one down.
    """
    max_w = max_w_in * 72.0 / PP_WIDTH_RATIO
    out: list[str] = []
    for para in str(text).split("\n"):
        if not para:
            out.append("")
            continue
        line = ""
        for token in _TOKEN_RE.findall(para):
            if token in _CLOSING and not line and out:
                out[-1] += token
                continue
            candidate = line + token
            if measure(candidate, size, font_name) <= max_w or not line:
                line = candidate
                continue
            if token in _CLOSING:
                line = candidate
                continue
            if line[-1] in _OPENING and len(line) > 1:
                moved = line[-1]
                line = line[:-1]
                out.append(line)
                line = moved + token
                continue
            out.append(line)
            line = token
        out.append(line)
    return out


def fit_text(
    text: str,
    w: float,
    h: float,
    size: int,
    min_size: int = 8,
    line: float = 1.35,
    font_name: str = FONT,
) -> tuple[int, list[str], bool]:
    """Shrink until the wrapped text fits; return (size, lines, overflow).

    The chosen size is snapped to SIZE_SCALE, so every deck uses the same
    typographic ladder instead of accumulating arbitrary half-point sizes.
    """
    max_w = w * 72.0
    candidates = sorted((s for s in SIZE_SCALE if s <= size and s >= min_size), reverse=True)
    if not candidates:
        candidates = [min_size]
    for s in candidates:
        lines = wrap_text(text, s, w, font_name)
        if any(measure(row, s, font_name) > max_w * 1.02 for row in lines):
            continue
        need = len(lines) * s * line / 72.0
        if need <= h:
            return s, lines, False
    s = candidates[-1]
    return s, wrap_text(text, s, w, font_name), True


def balanced_lines(text: str, size: int, max_w_in: float, font_name: str = FONT) -> list[str]:
    """Balance a short title into the same number of lines, avoiding a 1-2 char tail."""
    if not text or "\n" in text:
        return wrap_text(text, size, max_w_in, font_name)
    greedy = wrap_text(text, size, max_w_in, font_name)
    n = len(greedy)
    if n <= 1 or n > 4:
        return greedy
    max_w = max_w_in * 72
    max_w_fit = max_w / PP_WIDTH_RATIO
    # Prefer a natural pause (comma / semicolon / colon / period) when both
    # sides fit and the two lines are not wildly different in length.
    best_pause = None
    for idx, ch in enumerate(text):
        if ch not in "，；：。":
            continue
        a, b = text[: idx + 1], text[idx + 1 :]
        if not a or not b:
            continue
        wa, wb = measure(a, size, font_name), measure(b, size, font_name)
        if wa > max_w_fit or wb > max_w_fit:
            continue
        ratio = min(wa, wb) / max(wa, wb)
        if ratio < 0.35:
            continue
        score = max(wa, wb)
        if best_pause is None or score < best_pause[0]:
            best_pause = (score, [a, b])
    if best_pause:
        return best_pause[1]
    chars = list(text)
    if len(chars) < n * 2:
        return greedy
    best = None
    import itertools

    for cuts in itertools.combinations(range(1, len(chars)), n - 1):
        if any(
            chars[c - 1].isascii()
            and chars[c - 1].isalnum()
            and chars[c].isascii()
            and chars[c].isalnum()
            for c in cuts
        ):
            continue
        lines: list[str] = []
        prev = 0
        for c in cuts + (len(chars),):
            lines.append("".join(chars[prev:c]))
            prev = c
        widths = [measure(line, size, font_name) for line in lines]
        if any(line and line[0] in _CLOSING for line in lines):
            continue
        if any(line and line[-1] in _OPENING for line in lines):
            continue
        if max(widths) <= max_w_fit:
            score = max(widths) + 0.35 * (max(widths) - min(widths))
            if best is None or score < best[0]:
                best = (score, lines)
    return best[1] if best else greedy


def _set_font(run, name: str, size: float, color: str, bold: bool = False) -> None:
    run.font.name = name
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = rgb(color)
    rPr = run._r.get_or_add_rPr()
    for tag in ("a:ea", "a:cs"):
        el = rPr.find(qn(tag))
        if el is None:
            el = rPr.makeelement(qn(tag), {})
            rPr.append(el)
        el.set("typeface", name)


# 录制模式（给 HTML 预览用）：非 None 时，各绘图原语只把参数记进这个列表、
# 不进 python-pptx。这样 HTML 预览和 pptx 共用同一份排版计算——坐标、字号、
# 换行位置全部来自 render_deck 自己，HTML 只是另一个显示后端，不另开设计真源。
_REC: list | None = None


def add_text(
    slide,
    x: float,
    y: float,
    w: float,
    h: float,
    text: str,
    size: float = 14,
    color: str = "101820",
    font_name: str = FONT,
    bold: bool = False,
    align=PP_ALIGN.LEFT,
    anchor=MSO_ANCHOR.TOP,
    line: float = 1.25,
    space_after: float = 0,
    fit: bool = False,
    min_size: int = 8,
    margins=(0, 0, 0, 0),
    wrap: bool | None = None,
):
    tb = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
    tf = tb.text_frame
    if wrap is None:
        wrap = not fit
    tf.word_wrap = bool(wrap)
    tf.vertical_anchor = anchor
    tf.auto_size = None
    tf.margin_left, tf.margin_right = Inches(margins[0]), Inches(margins[1])
    tf.margin_top, tf.margin_bottom = Inches(margins[2]), Inches(margins[3])

    overflow = False
    if fit:
        size, lines, overflow = fit_text(text, w, h, int(size), min_size, line, font_name)
        text = "\n".join(lines)

    if _REC is not None:
        _REC.append(
            {
                "op": "text", "x": x, "y": y, "w": w, "h": h, "text": str(text),
                "size": size, "color": color, "font": font_name, "bold": bool(bold),
                "align": "c" if align == PP_ALIGN.CENTER else ("r" if align == PP_ALIGN.RIGHT else "l"),
                "line": line, "wrap": bool(not fit if wrap is None else wrap),
                "anchor": "m" if anchor == MSO_ANCHOR.MIDDLE else ("b" if anchor == MSO_ANCHOR.BOTTOM else "t"),
            }
        )
        return None, overflow

    for i, para in enumerate(str(text).split("\n")):
        p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
        p.alignment = align
        p.line_spacing = line
        p.space_after = Pt(space_after)
        r = p.add_run()
        r.text = para
        _set_font(r, font_name, size, color, bold)
    if not wrap:
        # Store the intended line count, size and leading so preview.ps1 can
        # catch a font fallback that re-wraps a pre-broken line on the user's
        # machine. PowerPoint may substitute a wider font even when the
        # original render looked fine.
        tb._element.nvSpPr.cNvPr.set(
            "descr", f"layout-lines:{len(tf.paragraphs)};size:{size:g};line:{line:g}"
        )
    return tb, overflow


def add_rect(
    slide,
    x: float,
    y: float,
    w: float,
    h: float,
    fill: str,
    line: str | None = None,
    line_w: float = 0.75,
    alpha: float | None = None,
):
    if _REC is not None:
        _REC.append({"op": "rect", "x": x, "y": y, "w": w, "h": h, "fill": fill,
                     "alpha": alpha, "line": line, "line_w": line_w})
        return None
    sh = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(x), Inches(y), Inches(w), Inches(h))
    sh.shadow.inherit = False
    sh.fill.solid()
    sh.fill.fore_color.rgb = rgb(fill)
    if line:
        sh.line.color.rgb = rgb(line)
        sh.line.width = Pt(line_w)
    else:
        sh.line.fill.background()
    if alpha is not None:
        solid = sh._element.spPr.find(qn("a:solidFill"))
        srgb = solid.find(qn("a:srgbClr")) if solid is not None else None
        if srgb is not None:
            a = etree.SubElement(srgb, qn("a:alpha"))
            a.set("val", str(int(max(0.0, min(1.0, alpha)) * 100000)))
    return sh


def add_line(
    slide,
    x1: float,
    y1: float,
    x2: float,
    y2: float,
    color: str = "DCE3EB",
    width: float = 0.75,
):
    if _REC is not None:
        _REC.append({"op": "line", "x1": x1, "y1": y1, "x2": x2, "y2": y2,
                     "color": color, "width": width})
        return None
    ln = slide.shapes.add_connector(
        MSO_CONNECTOR.STRAIGHT, Inches(x1), Inches(y1), Inches(x2), Inches(y2)
    )
    ln.line.color.rgb = rgb(color)
    ln.line.width = Pt(width)
    return ln


def add_pic(slide, path: str, x: float, y: float, w: float, h: float):
    if not path or not os.path.exists(path):
        raise FileNotFoundError(f"image not found: {path}")
    if _REC is not None:
        _REC.append({"op": "pic", "path": path, "x": x, "y": y, "w": w, "h": h})
        return None
    pic = slide.shapes.add_picture(path, Inches(x), Inches(y), Inches(w), Inches(h))
    try:
        iw, ih = Image.open(path).size
        target, src = w / h, iw / ih
        if src > target:
            excess = (1 - target / src) / 2
            pic.crop_left = excess
            pic.crop_right = excess
        elif src < target:
            excess = (1 - src / target) / 2
            pic.crop_top = excess
            pic.crop_bottom = excess
    except Exception:
        pass
    return pic


def add_table(
    slide,
    columns: list,
    rows: list,
    x: float,
    y: float,
    w: float,
    h: float,
    st: dict,
):
    data = [columns] + rows
    nrows, ncols = len(data), len(columns)
    if _REC is not None:
        _REC.append({"op": "table", "x": x, "y": y, "w": w, "h": h,
                     "columns": list(columns), "rows": [list(r) for r in rows],
                     "st": {k: st.get(k) for k in ("ink", "deep", "on_deep", "surface", "panel", "card", "dark")}})
        return None
    shape = slide.shapes.add_table(nrows, ncols, Inches(x), Inches(y), Inches(w), Inches(h))
    table = shape.table
    table.first_row = True
    table.horz_banding = False

    # no-style table: we paint every cell ourselves
    tblPr = table._tbl.tblPr
    for el in tblPr.findall(qn("a:tableStyleId")):
        tblPr.remove(el)
    style_el = etree.SubElement(tblPr, qn("a:tableStyleId"))
    style_el.text = "{2D5ABB26-0587-4C30-8999-92F81FD0307C}"

    header_fill = st["deep"]
    header_ink = st["on_deep"]
    body_fills = (st["surface"], st["panel"] if not st["dark"] else st["card"])
    font_size = 10.5 if nrows <= 7 else 8.5
    row_h = h / nrows
    for r in range(nrows):
        table.rows[r].height = Inches(row_h)
        for c in range(ncols):
            cell = table.cell(r, c)
            cell.margin_left = Inches(0.07)
            cell.margin_right = Inches(0.05)
            cell.margin_top = Inches(0.02)
            cell.margin_bottom = Inches(0.02)
            cell.vertical_anchor = MSO_ANCHOR.MIDDLE
            cell.fill.solid()
            if r == 0:
                cell.fill.fore_color.rgb = rgb(header_fill)
                color, bold = header_ink, True
            else:
                cell.fill.fore_color.rgb = rgb(body_fills[(r - 1) % 2])
                color, bold = st["ink"], c == 0
            tf = cell.text_frame
            tf.word_wrap = True
            p = tf.paragraphs[0]
            p.text = ""
            run = p.add_run()
            run.text = str(data[r][c])
            _set_font(run, FONT, font_size, color, bold)
    return shape


def add_footer(slide, n: int, total: int, note: str, st: dict) -> None:
    add_text(slide, M, H - 0.46, 9.2, 0.22, note or "", 8.5, st["muted"], font_name=FONT)
    # 带页眉时页码落在深底色带里，浅灰看不见，得换成色带上的字色。
    num_color = st["on_deep_muted"] if (st.get("vibe") in BAND_VIBES and st["mood"] == "light") else st["muted"]
    add_text(
        slide,
        W - M - 1.4,
        0.42,
        1.4,
        0.22,
        f"{n:02d} / {total:02d}",
        8.5,
        num_color,
        font_name=FONT_MONO,
        align=PP_ALIGN.RIGHT,
    )


def add_callout(slide, text: str, st: dict, y: float = 6.18, size: float = 13.0) -> None:
    add_line(slide, M, y, M + CW, y, st["rule"], 0.75)
    add_rect(slide, M, y + 0.12, 0.05, 0.38, st["accent"])
    add_text(
        slide,
        M + 0.20,
        y + 0.06,
        CW - 0.24,
        0.42,
        str(text),
        size,
        st["ink"],
        font_name=FONT,
        fit=True,
        min_size=10.5,
    )


def add_head(slide, p: dict, st: dict, title_size: int | None = None) -> bool:
    kicker = p.get("kicker", "")
    title = p.get("title", "")
    if st.get("vibe") in BAND_VIBES and st["mood"] == "light":
        # 通栏页眉：深底色带压住整条上边，标题反白。正文起点仍是 1.95，色带下留 0.6 呼吸。
        band_h = 1.42 if st["vibe"] == "hero" else 1.30
        add_rect(slide, 0, 0, W, band_h, st["deep"])
        add_rect(slide, 0, band_h, W, 0.05, st["accent_soft"])
        if kicker:
            add_text(slide, M, 0.20, CW - 1.6, 0.22, kicker, 10.5, st["on_deep_muted"], font_name=FONT)
        size, lines, overflow = fit_text(
            title, CW, band_h - 0.64, title_size or st["title_size"] + 2, 20, 1.10, FONT
        )
        lines = balanced_lines(title, size, CW, FONT)
        add_text(
            slide, M, 0.50, CW, 0.78, "\n".join(lines), size, st["on_deep"],
            font_name=FONT, bold=True, line=1.10, wrap=False,
        )
        return overflow
    if kicker:
        add_text(slide, M, 0.42, CW - 1.6, 0.24, kicker, 10.5, st["accent"], font_name=FONT)
    title = p.get("title", "")
    size, lines, overflow = fit_text(
        title, CW, 0.95, title_size or st["title_size"], 20, 1.10, FONT
    )
    lines = balanced_lines(title, size, CW, FONT)
    add_text(slide, M, 0.70, CW, 0.95, "\n".join(lines), size, st["ink"], font_name=FONT, line=1.10, wrap=False)
    add_line(slide, M, 1.62, M + CW, 1.62, st["rule"], 0.75)
    add_rect(slide, M, 1.58, 0.08, 0.08, st["accent"])
    return overflow


def slide_stats(slide) -> tuple[int, int, int, int]:
    chars = 0
    fills: set[str] = set()
    pics = 0
    tables = 0
    for sh in slide.shapes:
        if sh.shape_type == MSO_SHAPE_TYPE.PICTURE:
            pics += 1
        if getattr(sh, "has_table", False):
            tables += 1
            fills.add("table")
            for row in sh.table.rows:
                for cell in row.cells:
                    chars += len(cell.text)
        elif sh.has_text_frame:
            chars += len(sh.text_frame.text)
        try:
            if sh.fill.type == 1:
                fills.add(str(sh.fill.fore_color.rgb))
        except Exception:
            pass
    return chars, len(fills), pics, tables


# ---------------------------------------------------------------- pages


def _year_str(p: dict) -> str:
    m = re.search(
        r"(?:19|20)\d{2}",
        " ".join(str(p.get(k, "")) for k in ("kicker", "meta_top", "meta")),
    )
    return m.group(0) if m else ""


def _on_accent(st: dict) -> str:
    """压在强调色块上的字色：色块亮就用深色字，色块深就用浅色字。"""
    c = st["accent"]
    r, g, b = int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)
    return st["deep"] if (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.55 else st["on_deep"]


def _cover_stack(s, p: dict, st: dict, year: str) -> bool:
    """上下对半：上半深底压大标题，下半满版强调色放副题与署名。横向切割，跟左右分栏没关系。"""
    add_rect(s, 0, 3.72, W, H - 3.72, st["accent"])
    on_acc = _on_accent(st)
    if p.get("kicker"):
        add_text(s, M, 0.55, 6.0, 0.24, p["kicker"], 10.5, st["on_deep_muted"], font_name=FONT)
    if year:
        add_text(
            s, W - M - 3.2, 0.46, 3.2, 0.80, year, 44, st["on_deep_muted"],
            font_name=FONT_SERIF, align=PP_ALIGN.RIGHT, line=1.0, wrap=False,
        )
    title = p.get("title", "")
    size, lines, overflow = fit_text(title, CW, 2.05, st["cover_title_size"], 34, 1.06, FONT)
    lines = balanced_lines(title, size, CW, FONT)
    add_text(s, M, 1.26, CW, 2.15, "\n".join(lines), size, st["on_deep"], font_name=FONT, line=1.06, wrap=False)
    if p.get("subtitle"):
        _, ov = add_text(
            s, M, 3.98, 9.2, 1.60, p["subtitle"], 16, on_acc,
            font_name=FONT, line=1.5, fit=True, min_size=14,
        )
        overflow = overflow or ov
    if p.get("meta"):
        add_text(s, M, H - 0.62, 7.6, 0.28, p["meta"], 10.5, on_acc, font_name=FONT_MONO)
    if p.get("brand"):
        add_text(
            s, W - M - 2.4, H - 0.62, 2.4, 0.24, p["brand"], 8.5, on_acc,
            font_name=FONT, align=PP_ALIGN.RIGHT,
        )
    return overflow


def _cover_masthead(s, p: dict, st: dict, year: str) -> bool:
    """报头式：不放大色块，用通栏巨标题和上下两条细线立骨架。灰度下只剩字和两条线。"""
    if p.get("kicker"):
        add_text(s, M, 0.46, 6.4, 0.24, p["kicker"], 10.5, st["on_deep_muted"], font_name=FONT)
    if year:
        add_text(
            s, W - M - 2.4, 0.46, 2.4, 0.24, year, 10.5, st["on_deep_muted"],
            font_name=FONT_MONO, align=PP_ALIGN.RIGHT,
        )
    add_line(s, M, 0.88, M + CW, 0.88, st["rule"], 0.75)
    title = p.get("title", "")
    size, lines, overflow = fit_text(title, CW, 2.55, st["cover_title_size"] + 6, 34, 1.05, FONT)
    lines = balanced_lines(title, size, CW, FONT)
    add_text(s, M, 1.12, CW, 2.65, "\n".join(lines), size, st["on_deep"], font_name=FONT, line=1.05, wrap=False)
    # 报头式的「栏目色标」：全页只有字和线时，QA 会判封面视觉元素不足，这条也给版面一个重点。
    add_rect(s, M, 3.94, 1.70, 0.10, st["accent"])
    if p.get("subtitle"):
        _, ov = add_text(
            s, M, 4.30, 8.8, 1.30, p["subtitle"], 16, st["on_deep_muted"],
            font_name=FONT, line=1.5, fit=True, min_size=13,
        )
        overflow = overflow or ov
    add_line(s, M, 6.38, M + CW, 6.38, st["rule"], 0.75)
    if p.get("meta"):
        add_text(s, M, 6.58, 8.0, 0.28, p["meta"], 10.5, st["on_deep_muted"], font_name=FONT_MONO)
    if p.get("brand"):
        add_text(
            s, W - M - 2.4, 6.58, 2.4, 0.24, p["brand"], 8.5, st["on_deep_muted"],
            font_name=FONT, align=PP_ALIGN.RIGHT,
        )
    return overflow


def _cover_bigyear(s, p: dict, st: dict, year: str) -> bool:
    """年份当主视觉：180pt 数字占左半，一条竖线切开，标题压右半边。"""
    if year:
        add_text(
            s, 0.18, 2.60, 6.9, 2.6, year, 180, st["on_deep_muted"],
            font_name=FONT_SERIF, line=0.86, wrap=False,
        )
    add_line(s, 7.02, 1.10, 7.02, 6.40, st["accent"], 3.0)
    # 年份脚下一条短粗色标：big-year 全页只有字和一条竖线，QA 要求封面至少两个视觉元素。
    add_rect(s, 0.20, 5.62, 2.40, 0.10, st["accent"])
    if p.get("kicker"):
        add_text(s, 7.30, 0.55, 4.6, 0.24, p["kicker"], 10.5, st["on_deep_muted"], font_name=FONT)
    title = p.get("title", "")
    size, lines, overflow = fit_text(title, 5.30, 2.30, 40, 26, 1.10, FONT)
    lines = balanced_lines(title, size, 5.30, FONT)
    add_text(s, 7.30, 2.05, 5.30, 2.35, "\n".join(lines), size, st["on_deep"], font_name=FONT, line=1.10, wrap=False)
    if p.get("subtitle"):
        _, ov = add_text(
            s, 7.30, 4.32, 5.10, 1.15, p["subtitle"], 15, st["on_deep_muted"],
            font_name=FONT, line=1.5, fit=True, min_size=13,
        )
        overflow = overflow or ov
    if p.get("meta"):
        add_text(s, 7.30, 6.10, 5.10, 0.28, p["meta"], 10.5, st["on_deep_muted"], font_name=FONT_MONO)
    if p.get("brand"):
        add_text(
            s, W - M - 2.4, 6.10, 2.4, 0.24, p["brand"], 8.5, st["on_deep_muted"],
            font_name=FONT, align=PP_ALIGN.RIGHT,
        )
    return overflow


def add_grad_rect(slide, x: float, y: float, w: float, h: float, c1: str, c2: str, angle: float = 90):
    """两站线性渐变。用在 hero 档的封面/章节，替代一整块死平色。"""
    if _REC is not None:
        _REC.append({"op": "grad", "x": x, "y": y, "w": w, "h": h, "c1": c1, "c2": c2, "angle": angle})
        return None
    sh = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(x), Inches(y), Inches(w), Inches(h))
    sh.shadow.inherit = False
    sh.line.fill.background()
    fill = sh.fill
    fill.gradient()
    fill.gradient_angle = angle
    stops = fill.gradient_stops
    stops[0].color.rgb = rgb(c1)
    stops[0].position = 0.0
    stops[1].color.rgb = rgb(c2)
    stops[1].position = 1.0
    return sh


# ---------- mono：极简黑白高对比 ----------
# 建立层次的是字号跨度（54 / 30 / 20 / 16 / 10.5 / 8.5），不是色块和卡片。
# 装饰只有 0.75pt 细线和一个砖红点——每个元素都是 PPT 原生文本框/线条，双击就能改。
# 这条路线故意不做渐变、阴影、圆角：那些在 pptx 里要么做不到、要么一转就变形。


def _mono_slide(prs, st):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["bg"])
    add_rect(s, 0, 0.02, W, 0.012, st["deep"])
    return s


def _mono_head(s, p, st, pageno=""):
    kick = str(p.get("kicker") or p.get("section") or "")
    if kick:
        add_text(s, M, 0.44, 7.6, 0.22, kick, 8.5, st["muted"], font_name=FONT)
    if pageno:
        add_text(s, W - M - 2.4, 0.44, 2.4, 0.22, pageno, 8.5, st["muted"],
                 font_name=FONT_MONO, align=PP_ALIGN.RIGHT)


def _mono_hrule(s, st, y, x0=None, x1=None):
    add_line(s, M if x0 is None else x0, y, (W - M) if x1 is None else x1, y, st["rule"], 0.75)


def _mono_cover(prs, p, st, assets=""):
    # 极简封面靠「上下两条线 + 底部信息带」把中间的大留白夹住；
    # 否则标题浮在上面、下面 2/3 空着，只会显得没做完。
    s = _mono_slide(prs, st)
    kick = str(p.get("kicker") or "")
    if kick:
        add_text(s, M, 0.44, 7.6, 0.22, kick, 8.5, st["muted"], font_name=FONT)
    add_text(s, W - M - 2.6, 0.40, 2.6, 0.60, _year_str(p), 30, st["panel"],
             font_name=FONT_SERIF, align=PP_ALIGN.RIGHT, line=1.0)

    add_text(s, M, 1.62, 10.2, 2.20, str(p.get("title") or ""), 54, st["ink"],
             font_name=FONT_SERIF, line=1.10, fit=True, min_size=36)
    _mono_hrule(s, st, 3.92)

    sub = str(p.get("subtitle") or p.get("lead") or "")
    if sub:
        add_text(s, M, 4.18, 7.8, 0.90, sub, 16, st["muted"], font_name=FONT,
                 line=1.60, fit=True, min_size=13)

    # 底部信息带：三列同基线，右端收一条细线，把留白封口
    add_text(s, M, 6.16, 4.6, 0.28, str(p.get("meta") or ""), 10.5, st["ink"], font_name=FONT)
    add_text(s, M + 4.90, 6.16, 3.2, 0.28, str(p.get("brand") or ""), 10.5, st["muted"], font_name=FONT)
    add_line(s, M, 6.58, W - M, 6.58, st["rule"], 0.75)
    return False


def _mono_section(prs, p, st, assets=""):
    s = _mono_slide(prs, st)
    _mono_head(s, p, st)
    num = str(p.get("number") or "")
    title = str(p.get("title") or "")
    if num:
        add_text(s, M, 1.62, 3.4, 2.70, num, 120, st["panel"], font_name=FONT_SERIF, line=1.0)
    add_line(s, M + 3.70, 2.06, M + 4.60, 2.06, st["accent"], 2.0)
    add_text(s, M + 3.70, 2.32, 7.4, 1.60, title, 54, st["ink"], font_name=FONT_SERIF,
             line=1.10, fit=True, min_size=36)
    lead = str(p.get("lead") or "")
    if lead:
        add_text(s, M + 3.70, 4.06, 7.0, 0.85, lead, 16, st["muted"], font_name=FONT,
                 line=1.60, fit=True, min_size=13)
    items = [str(i) for i in (p.get("items") or [])][:4]
    for i, it in enumerate(items):
        y = 5.12 + i * 0.42
        add_text(s, M + 3.70, y, 0.52, 0.26, f"{i+1:02d}", 8.5, st["accent"], font_name=FONT_MONO)
        add_text(s, M + 4.32, y - 0.02, 6.9, 0.30, it, 13, st["ink"], font_name=FONT,
                 fit=True, min_size=10.5)
        add_line(s, M + 3.70, y + 0.34, W - M, y + 0.34, st["rule"], 0.5)
    return False


def _mono_statement(prs, p, st, assets=""):
    s = _mono_slide(prs, st)
    _mono_head(s, p, st)
    title = str(p.get("title") or "")
    add_text(s, M, 1.10, 11.3, 2.00, title, 54, st["ink"], font_name=FONT_SERIF,
             line=1.10, fit=True, min_size=36)
    _mono_hrule(s, st, 3.58)
    lead = str(p.get("lead") or "")
    if lead:
        add_text(s, M, 3.82, 7.2, 0.80, lead, 16, st["muted"], font_name=FONT,
                 line=1.60, fit=True, min_size=13)
    metrics = (p.get("metrics") or [])[:4]
    if metrics:
        n = len(metrics)
        gap = 0.30
        cw = (CW - gap * (n - 1)) / n
        y = 4.86 if lead else 4.24
        for i, m in enumerate(metrics):
            x = M + i * (cw + gap)
            if i:
                add_line(s, x - gap / 2, y + 0.06, x - gap / 2, y + 1.34, st["rule"], 0.75)
            add_text(s, x, y, cw, 0.76, str(m.get("value", "")), 54, st["ink"],
                     font_name=FONT_SERIF, line=0.95, fit=True, min_size=30)
            tail = "  ".join(v for v in (str(m.get("unit") or ""), str(m.get("label") or "")) if v)
            add_text(s, x, y + 0.82, cw, 0.28, tail, 10.5, st["muted"], font_name=FONT,
                     fit=True, min_size=8.5)
            if m.get("note"):
                add_text(s, x, y + 1.12, cw, 0.34, str(m["note"]), 8.5, st["muted"],
                         font_name=FONT, line=1.40, fit=True, min_size=8.5)
    if p.get("callout"):
        add_rect(s, M, 6.38, 0.045, 0.42, st["accent"])
        add_text(s, M + 0.24, 6.32, 7.6, 0.54, str(p["callout"]), 16, st["ink"],
                 font_name=FONT, line=1.50, fit=True, min_size=13)
    return False


def _mono_cards(prs, p, st, assets=""):
    s = _mono_slide(prs, st)
    _mono_head(s, p, st)
    title = str(p.get("title") or "")
    add_text(s, M, 0.92, 11.3, 0.74, title, 30, st["ink"], font_name=FONT_SERIF,
             line=1.15, fit=True, min_size=20)
    _mono_hrule(s, st, 1.80)
    cards = (p.get("cards") or [])[:5]
    if not cards:
        return False
    top, bottom = 2.04, 6.86
    step = (bottom - top) / len(cards)
    for i, c in enumerate(cards):
        y = top + i * step
        add_text(s, M, y + 0.04, 0.60, 0.24, f"{i+1:02d}", 10.5, st["accent"], font_name=FONT_MONO)
        add_text(s, M + 0.68, y - 0.02, 3.85, 0.34, str(c.get("title") or ""), 20,
                 st["ink"], font_name=FONT, fit=True, min_size=16)
        body = str(c.get("body") or "")
        if body:
            add_text(s, M + 4.70, y - 0.04, CW - 4.70, step - 0.16, body, 13, st["muted"],
                     font_name=FONT, line=1.45, fit=True, min_size=10.5)
        if i < len(cards) - 1:
            add_line(s, M, y + step - 0.10, W - M, y + step - 0.10, st["rule"], 0.5)
    return False


def page_cover(prs, p: dict, st: dict, assets: str):
    if st.get("design") == "mono":
        return _mono_cover(prs, p, st, assets)
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["deep"])

    layout = p.get("layout") or st.get("design_cover") or "year"
    image = p.get("image")
    year = _year_str(p)
    centered = layout == "center"
    # hero 档：封面用渐变底 + 底部色带，让「一块死平色」有层次。带图时不动（图已经是层次）。
    if st.get("vibe") == "hero" and not image and layout in ("year", "center"):
        # 渐变亮端：浅底场景直接用 accent（砖红/靛蓝这类中调压得住）；深底场景（launch）的
        # accent 是荧光绿，铺满整页会变成「青蛙皮」，改用 deep 提亮——同色系、稳。
        if st["mood"] == "dark":
            # 深底场景：渐变只做很弱的一层（黑→深灰），霓虹色留在底部细线上，
            # 别整页铺 accent——launch 的 accent 是荧光绿，铺开会像青蛙皮。
            top, edge, edge_h = _lift(st["deep"], 0.20), st["accent"], 0.16
        else:
            top, edge, edge_h = st["accent"], _lift(st["accent"], 0.12), 0.30
        add_grad_rect(s, 0, 0, W, H, top, st["deep"], angle=90)
        add_rect(s, 0, H - edge_h, W, edge_h, edge)
    if image:
        add_pic(s, image, 0, 0, W, H)
        add_rect(s, 0, 0, W, H, st["deep"], alpha=0.58)
    elif layout == "stack":
        return _cover_stack(s, p, st, year)
    elif layout == "masthead":
        return _cover_masthead(s, p, st, year)
    elif layout == "big-year":
        return _cover_bigyear(s, p, st, year)
    elif centered:
        # 居中：底部通栏色带压住重心；深底加少字会被判「近乎空白」，靠色带撑视觉重量。
        # hero 档自己已经画了渐变和细压边，这里不再铺垫底色带（会变成两条带）。
        # 深底场景的 accent 是荧光绿，整条 0.52" 的绿带太抢，改 deep 提亮。
        if st.get("vibe") != "hero":
            band = _lift(st["deep"], 0.58) if st["mood"] == "dark" else st["accent"]
            add_rect(s, 0, H - 0.58, W, 0.06, "000000", alpha=0.22)
            add_rect(s, 0, H - 0.52, W, 0.52, band)
    elif layout == "split":
        # 块左文右：左侧满版强调色放年份，标题搬到右栏（与默认构图的左右互换）。
        add_rect(s, 0, 0, 4.62, H, st["accent"])
        if year:
            add_text(
                s, 0.30, 2.30, 4.02, 1.85, year, 120,
                st["deep"], font_name=FONT_SERIF, align=PP_ALIGN.CENTER, line=0.9,
                wrap=False,
            )
    else:
        # 默认（year）：静场 + 一条强调色边 + 大号年份。
        # 视觉档在这里也要走一层：带 = 底边细带，卡 = 右侧年份区变实色块（年份反白），
        # 伟 = 满版渐变（上面已画）。三档同构、逐层加东西，别让四档共用一个封面。
        if st.get("vibe") == "card":
            add_rect(s, 9.10, 0, W - 9.10, H, st["accent"])
            add_line(s, 9.10, 0, 9.10, H, _lift(st["accent"], 0.12), 2.0)
            year_color = _on_accent(st)
        else:
            add_rect(s, 9.10, 0, W - 9.10, H, "000000", alpha=0.16)
            add_line(s, 9.10, 0, 9.10, H, st["accent"], 2.0)
            year_color = st["on_deep_muted"]
        if st.get("vibe") in BAND_VIBES and not image and st.get("vibe") != "hero":
            add_rect(s, 0, H - 0.22, W, 0.22, st["accent"])
        if year:
            add_text(
                s, 9.28, 0.62, W - 9.40, 1.85, year, 120,
                year_color, font_name=FONT_SERIF, align=PP_ALIGN.RIGHT, line=0.9,
                wrap=False,
            )

    if p.get("kicker"):
        add_text(
            s, M, 0.55, 6.0, 0.24, p["kicker"], 10.5,
            st["on_deep"] if layout == "split" else st["on_deep_muted"], font_name=FONT,
        )
    if p.get("meta_top"):
        add_text(
            s, W - M - 2.4, 0.55, 2.4, 0.24, p["meta_top"], 10.5,
            _on_accent(st) if st.get("vibe") == "card" else st["on_deep_muted"],
            font_name=FONT_MONO, align=PP_ALIGN.RIGHT,
        )

    title = p.get("title", "")
    if centered:
        size, lines, overflow = fit_text(title, CW, 2.3, st["cover_title_size"], 36, 1.06, FONT)
        lines = balanced_lines(title, size, CW, FONT)
        add_text(
            s, M, 2.30, CW, 2.30, "\n".join(lines), size, st["on_deep"],
            font_name=FONT, line=1.06, wrap=False, align=PP_ALIGN.CENTER,
        )
        add_rect(s, (W - 0.9) / 2, 4.92, 0.9, 0.04, st["accent"])
        if p.get("subtitle"):
            add_text(
                s, M, 5.18, CW, 0.9, p["subtitle"], 16, st["on_deep_muted"],
                font_name=FONT, line=1.45, align=PP_ALIGN.CENTER,
            )
    else:
        title_w = 7.2 if layout == "split" else 9.05
        title_x = 5.32 if layout == "split" else M
        size, lines, overflow = fit_text(title, title_w, 2.3, st["cover_title_size"], 36, 1.06, FONT)
        lines = balanced_lines(title, size, title_w, FONT)
        add_text(s, title_x, 2.0, title_w, 2.35, "\n".join(lines), size, st["on_deep"], font_name=FONT, line=1.06, wrap=False)
        add_line(s, title_x, 4.55, title_x + 0.9, 4.55, st["accent"], 2.0)
        if p.get("subtitle"):
            add_text(
                s, title_x, 4.82, 6.9 if layout == "split" else 7.4, 0.9, p["subtitle"], 16,
                st["on_deep_muted"], font_name=FONT, line=1.45,
            )

    if p.get("meta"):
        if centered:
            add_text(s, M, H - 1.06, CW, 0.28, p["meta"], 10.5, st["on_deep_muted"],
                     font_name=FONT_MONO, align=PP_ALIGN.CENTER)
        else:
            add_text(
                s, 5.32 if layout == "split" else M, H - 0.88,
                7.2 if layout == "split" else 7.6, 0.28, p["meta"], 10.5,
                st["on_deep_muted"], font_name=FONT_MONO,
            )

    if centered:
        if p.get("brand"):
            add_text(s, M, H - 0.40, 4.0, 0.22, p["brand"], 8.5, st["deep"], font_name=FONT)
        if year:
            add_text(
                s, W - M - 2.4, H - 0.40, 2.4, 0.22, year, 13, st["deep"],
                font_name=FONT_MONO, align=PP_ALIGN.RIGHT,
            )
    else:
        add_text(
            s, W - M - 2.4, H - 0.88, 2.4, 0.24, p.get("brand", ""), 8.5, st["on_deep_muted"],
            font_name=FONT, align=PP_ALIGN.RIGHT,
        )
    return overflow


def _section_items(s, items: list[str], st: dict) -> None:
    add_line(s, 7.15, 1.25, 12.35, 1.25, st["rule"], 0.75)
    add_text(s, 7.15, 1.42, 4.6, 0.24, "本章内容", 10.5, st["accent"], font_name=FONT)
    step = min(1.55, (6.55 - 2.05) / max(len(items[:4]), 3))
    for i, item in enumerate(items[:4]):
        row_y = 2.05 + i * step
        add_text(s, 7.15, row_y, 0.55, 0.30, f"0{i + 1}", 10.5, st["accent"], font_name=FONT_MONO)
        add_text(s, 7.78, row_y - 0.03, 4.5, 0.72, item, 16, st["ink"], font_name=FONT, fit=True, min_size=13, line=1.3)
        add_line(s, 7.15, row_y + 0.82, 12.35, row_y + 0.82, st["rule"], 0.5)


def _section_column(s, p: dict, st: dict, items: list, lead: str) -> bool:
    """hero 档章节：左侧满版色柱压大编号，右侧标题与条目。柱子给出整块色，页不再扁平。"""
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["bg"])
    add_grad_rect(s, 0, 0, 5.12, H, _lift(st["deep"], 0.22), st["deep"], angle=90)
    num = str(p.get("number", ""))
    if num:
        add_text(s, 0.70, 0.86, 4.2, 2.7, num, 168, st["accent_soft"], font_name=FONT_SERIF, line=0.86, wrap=False)
    kicker = str(p.get("kicker") or (f"PART {num}" if num else ""))
    if kicker:
        add_text(s, 0.72, 4.34, 3.9, 0.26, kicker, 11, st["on_deep_muted"], font_name=FONT)
    title = str(p.get("title", ""))
    add_text(
        s, 0.72, 4.70, 3.95, 1.35, title, 26, st["on_deep"],
        font_name=FONT, bold=True, fit=True, min_size=20, line=1.15,
    )

    x = 6.30
    if p.get("subtitle"):
        add_text(s, x, 1.26, 6.2, 0.26, str(p["subtitle"]), 11, st["accent_soft"], font_name=FONT)
    add_text(
        s, x, 1.64, 6.25, 1.10, title, 30, st["ink"],
        font_name=FONT, bold=True, fit=True, min_size=22, line=1.18,
    )
    add_line(s, x, 2.98, x + 1.20, 2.98, st["accent_soft"], 2.0)
    if lead:
        add_text(s, x, 3.26, 6.00, 1.10, lead, 13, st["muted"], font_name=FONT, line=1.5, fit=True, min_size=10.5)
    if items:
        top = 4.46
        cols = 2 if len(items) >= 3 else 1
        rows = (len(items) + cols - 1) // cols
        step = min(0.62, (6.90 - top) / max(1, rows))
        for i, it in enumerate(items):
            r, c = divmod(i, cols)
            x = 6.30 + c * 3.20
            y = top + r * step
            add_rect(s, x, y + 0.02, 0.34, 0.34, st["accent"])
            add_text(
                s, x, y + 0.02, 0.34, 0.34, f"{i + 1:02d}", 10.5, st["on_deep"],
                font_name=FONT_MONO, align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE,
            )
            add_text(s, x + 0.50, y - 0.03, 2.60, step, it, 13, st["ink"], font_name=FONT, fit=True, min_size=10.5)
    return False


def page_section(prs, p: dict, st: dict, assets: str):
    if st.get("design") == "mono":
        return _mono_section(prs, p, st, assets)
    s = prs.slides.add_slide(prs.slide_layouts[6])
    style = p.get("layout") or st.get("design_section") or st["section_style"]
    items = [str(i) for i in (p.get("items") or [])][:4]
    lead = p.get("lead", "")

    if st.get("vibe") == "hero" and not p.get("layout") and not st.get("design_section"):
        return _section_column(s, p, st, items, lead)

    if style == "word":
        # 无巨号数字：浅底 + 大标题 + 右侧章节列表。给培训/数据这类正文场景用。
        s.background.fill.solid()
        s.background.fill.fore_color.rgb = rgb(st["bg"])
        add_text(
            s, M, 1.55, 6.9, 1.6, p.get("title", ""), st["section_title_size"], st["ink"],
            font_name=FONT, fit=True, min_size=30, line=1.1,
        )
        add_line(s, M, 3.35, M + 0.9, 3.35, st["accent"], 2.0)
        if lead:
            add_text(s, M, 3.62, 6.6, 1.45, lead, 16, st["muted"], font_name=FONT, line=1.5, fit=True, min_size=13)
        if items:
            _section_items(s, items, st)
    elif style == "banner":
        # 横带章节：顶部通栏色带放编号与导语，下方大标题加三列条目。上下结构，横竖都切割。
        s.background.fill.solid()
        s.background.fill.fore_color.rgb = rgb(st["deep"])
        add_rect(s, 0, 0, W, 1.62, st["accent"])
        on_acc = _on_accent(st)
        num = str(p.get("number", ""))
        if num:
            add_text(s, M, 0.24, 3.4, 1.15, num, 64, on_acc, font_name=FONT_SERIF, line=0.95, wrap=False)
        if lead:
            add_text(
                s, W - M - 6.2, 0.46, 6.2, 0.80, lead, 12.5, on_acc,
                font_name=FONT, line=1.4, align=PP_ALIGN.RIGHT, fit=True, min_size=10.5,
            )
        add_text(
            s, M, 2.10, 10.4, 1.55, p.get("title", ""), st["section_title_size"], st["on_deep"],
            font_name=FONT, fit=True, min_size=30, line=1.08,
        )
        if items:
            n = min(len(items), 4)
            gap = 0.42
            cw = (CW - gap * (n - 1)) / n
            for i, it in enumerate(items[:n]):
                x = M + i * (cw + gap)
                add_line(s, x, 4.52, x + cw, 4.52, st["accent"], 1.5)
                add_text(
                    s, x, 4.70, cw, 0.78, it, 12.5, st["on_deep_muted"],
                    font_name=FONT, line=1.45, fit=True, min_size=10.5,
                )
    elif style == "split":
        s.background.fill.solid()
        s.background.fill.fore_color.rgb = rgb(st["deep"])
        add_rect(s, 8.45, 0, W - 8.45, H, st["accent"])
        add_text(s, M, 0.62, 4.0, 0.24, f"PART {p.get('number', '')}", 10.5, st["on_deep_muted"], font_name=FONT)
        add_text(
            s, M, 1.75, 7.1, 1.35, p.get("title", ""), st["section_title_size"], st["on_deep"],
            font_name=FONT, fit=True, min_size=30, line=1.1,
        )
        if lead:
            add_text(s, M, 3.38, 6.9, 1.25, lead, 16, st["on_deep_muted"], font_name=FONT, line=1.5, fit=True, min_size=13)
        if items:
            add_text(s, M, 5.95, 7.2, 0.45, "   ·   ".join(items), 10.5, st["on_deep_muted"], font_name=FONT)
        add_text(
            s, 8.78, 1.0, W - 9.1, 4.9, p.get("number", ""), 120, st["deep"],
            font_name=FONT_SERIF, align=PP_ALIGN.RIGHT, line=0.85,
        )
    elif style == "light":
        s.background.fill.solid()
        s.background.fill.fore_color.rgb = rgb(st["bg"])
        add_text(s, M, 1.05, 2.8, 1.8, p.get("number", ""), 120, st["accent"], font_name=FONT_SERIF, line=0.9)
        add_text(
            s, M, 3.05, 5.7, 1.35, p.get("title", ""), st["section_title_size"], st["ink"],
            font_name=FONT, fit=True, min_size=30, line=1.1,
        )
        add_line(s, M, 4.52, M + 0.9, 4.52, st["accent"], 2.0)
        if lead:
            add_text(s, M, 4.78, 5.7, 1.25, lead, 16, st["muted"], font_name=FONT, line=1.5, fit=True, min_size=13)
        if items:
            _section_items(s, items, st)
    else:
        s.background.fill.solid()
        s.background.fill.fore_color.rgb = rgb(st["deep"])
        add_text(s, M, 0.95, 4.0, 2.5, p.get("number", ""), 120, st["accent"], font_name=FONT_SERIF, line=0.9)
        add_text(
            s, M, 3.55, 11.2, 1.0, p.get("title", ""), st["section_title_size"], st["on_deep"],
            font_name=FONT, fit=True, min_size=36, line=1.05,
        )
        add_line(s, M, 4.95, M + 1.0, 4.95, st["accent"], 2.0)
        if lead:
            add_text(s, M, 5.22, 9.6, 0.9, lead, 16, st["on_deep_muted"], font_name=FONT, line=1.5)
        if items:
            add_text(s, M, 6.35, CW, 0.4, "   ·   ".join(items), 10.5, st["on_deep_muted"], font_name=FONT)
    return False


def page_statement(prs, p: dict, st: dict, assets: str):
    if st.get("design") == "mono":
        return _mono_statement(prs, p, st, assets)
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["bg"])
    overflow = add_head(s, p, st)

    lead = p.get("lead", "")
    if lead:
        _, ov = add_text(s, M, 1.95, 8.8, 1.55, lead, 16, st["muted"], font_name=FONT, line=1.5, fit=True, min_size=13)
        overflow = overflow or ov

    metrics = p.get("metrics") or []
    metrics_y = 3.62 if lead else 3.05
    if metrics:
        y = metrics_y
        n = len(metrics)
        gap = 0.32
        cw = (CW - gap * (n - 1)) / n
        for i, m in enumerate(metrics[:4]):
            x = M + i * (cw + gap)
            add_line(s, x, y, x + cw, y, st["rule"], 0.75)
            add_text(s, x, y + 0.18, cw, 0.78, str(m.get("value", "")), 54, st["accent"], font_name=FONT_SERIF, fit=True, min_size=30, line=1.0)
            add_text(s, x, y + 1.02, cw, 0.26, str(m.get("unit", "")), 13, st["muted"], font_name=FONT)
            add_text(s, x, y + 1.30, cw, 0.34, str(m.get("label", "")), 13, st["ink"], font_name=FONT, fit=True, min_size=10.5)
            if m.get("note"):
                add_text(s, x, y + 1.72, cw, 0.40, str(m["note"]), 10.5, st["muted"], font_name=FONT, line=1.4, fit=True, min_size=8.5)
    if p.get("callout"):
        callout_y = (metrics_y + 2.30) if metrics else (3.55 if lead else 3.05)
        add_callout(s, p["callout"], st, y=callout_y, size=13)
    return overflow


def add_bullets(
    slide,
    bullets: list[str],
    x: float,
    y: float,
    w: float,
    h: float,
    size: float,
    st: dict,
    marker_color: str | None = None,
    start: int = 1,
) -> bool:
    overflow = False
    available = h
    heights = []
    text_w = w - 0.60
    for b in bullets:
        s2, lines, ov = fit_text(b, text_w, 9.0, size, 8.5, 1.40, FONT)
        overflow = overflow or ov
        heights.append(max(0.40, len(lines) * s2 * 1.40 / 72 + 0.14))
    total = sum(heights) + 0.08 * max(0, len(bullets) - 1)
    if total > available and size > 10.5:
        return add_bullets(slide, bullets, x, y, w, h, max(10.5, size - 2.5), st, marker_color, start)
    if total > available:
        overflow = True
    gap = 0.08
    if len(bullets) > 1 and total < available:
        gap += min(0.26, (available - total) / (len(bullets) - 1))
    cy = y
    for i, (b, hh) in enumerate(zip(bullets, heights), start):
        if st.get("vibe") in CARD_VIBES:
            # 每条一个浅底容器 + 左侧色条，要点页也从「线稿」变成「列表卡」。
            add_rect(slide, x - 0.16, cy - 0.04, w + 0.16, hh + 0.08, st["card"])
            add_rect(slide, x - 0.16, cy - 0.04, 0.06, hh + 0.08, st["accent"])
        if st.get("vibe") in BAND_VIBES:
            add_rect(slide, x, cy + 0.03, 0.40, 0.30, marker_color or st["accent"])
            add_text(
                slide, x, cy + 0.03, 0.40, 0.30, f"{i:02d}", 10.5, st["on_deep"],
                font_name=FONT_MONO, align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE,
            )
        else:
            add_text(slide, x, cy + 0.02, 0.42, 0.24, f"{i:02d}", 10.5, marker_color or st["accent"], font_name=FONT_MONO)
        add_text(slide, x + 0.55, cy, text_w, hh, b, size, st["ink"], font_name=FONT, line=1.40, fit=True, min_size=8.5)
        cy += hh + gap
    return overflow


def page_bullets(prs, p: dict, st: dict, assets: str):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["bg"])
    overflow = add_head(s, p, st)
    bullets = [str(b) for b in (p.get("bullets") or [])][:6]
    aside = None if p.get("layout") in ("two-col", "timeline") else p.get("aside")
    body_size = st["body_size"]
    left_w = 7.25 if aside else CW

    if aside:
        add_line(s, M + 7.55, 1.95, M + 7.55, 5.55, st["accent"], 3.0)
        add_text(s, M + 7.80, 2.16, 3.75, 0.28, str(aside.get("title", "")), 10.5, st["accent"], font_name=FONT)
        add_text(s, M + 7.80, 2.58, 3.70, 2.85, str(aside.get("body", "")), 12, st["ink"], font_name=FONT, line=1.55, fit=True, min_size=10.5)

    if p.get("layout") == "timeline":
        # 时间轴：左侧一条竖线串起每项，没有编号列。靠线和小方块立骨架。
        n = max(1, len(bullets))
        top, bottom = 1.95, 5.85
        step = (bottom - top) / n
        add_line(s, M + 0.34, top + 0.12, M + 0.34, top + step * (n - 1) + 0.12, st["rule"], 1.4)
        for i, b in enumerate(bullets):
            y = top + i * step
            add_rect(s, M + 0.26, y + 0.06, 0.16, 0.16, st["accent"])
            _, ov = add_text(
                s, M + 0.78, y, CW - 0.78, step, b, body_size, st["ink"],
                font_name=FONT, line=1.5, fit=True, min_size=max(8.5, body_size - 3),
            )
            overflow = overflow or ov
    elif p.get("layout") == "two-col" or (len(bullets) >= 5 and not aside):
        half = (len(bullets) + 1) // 2
        col_size = max(10.5, body_size - 1)
        overflow = add_bullets(s, bullets[:half], M, 1.95, 5.55, 4.10, col_size, st, start=1) or overflow
        overflow = add_bullets(s, bullets[half:], M + 5.95, 1.95, 5.55, 4.10, col_size, st, start=half + 1) or overflow
    else:
        overflow = add_bullets(s, bullets, M, 1.95, left_w, 4.10, body_size, st) or overflow

    if p.get("callout"):
        add_callout(s, p["callout"], st)
    return overflow


def page_cards(prs, p: dict, st: dict, assets: str):
    if st.get("design") == "mono":
        return _mono_cards(prs, p, st, assets)
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["bg"])
    overflow = add_head(s, p, st)
    cards = (p.get("cards") or [])[:5]
    n = len(cards)

    if p.get("layout") == "stagger":
        # 左右错位：单数项靠左、双数项靠右，锯齿状排，不共一列。
        top, bottom = 1.95, 6.05
        h = (bottom - top) / max(1, n)
        cw = 7.35
        for i, c in enumerate(cards):
            y = top + i * h
            x = M if i % 2 == 0 else M + CW - cw
            add_line(s, x, y, x + cw, y, st["rule"], 0.75)
            add_text(s, x, y + 0.12, cw, 0.24, str(c.get("label", "")), 10.5, st["accent"], font_name=FONT)
            _, ov = add_text(s, x, y + 0.38, cw * 0.52, 0.60, str(c.get("title", "")), 16, st["ink"], font_name=FONT, fit=True, min_size=13)
            overflow = overflow or ov
            _, ov = add_text(
                s, x + cw * 0.55, y + 0.42, cw * 0.45, h - 0.52, str(c.get("body", "")),
                max(10, st["body_size"] - 1), st["muted"], font_name=FONT, line=1.45, fit=True, min_size=8.5,
            )
            overflow = overflow or ov
    elif p.get("layout") == "grid":
        # 两列网格：标题横排、正文竖排，适合 4 张并列项。
        cols, gap = 2, 0.45
        cw = (CW - gap) / 2
        rows = max(1, (n + 1) // 2)
        top, bottom = 1.95, 6.05
        rh = (bottom - top) / rows
        for i, c in enumerate(cards):
            r, col = divmod(i, cols)
            x = M + col * (cw + gap)
            y = top + r * rh
            if st.get("vibe") in CARD_VIBES:
                # 白底卡片 + 顶部色条，内容整体内缩 0.30。
                add_rect(s, x, y + 0.10, cw, rh - 0.30, st["card"])
                add_rect(s, x, y + 0.10, cw, 0.06, st["accent"])
                add_text(s, x + 0.32, y + 0.36, cw - 0.6, 0.24, str(c.get("label", "")), 10.5, st["accent"], font_name=FONT)
                _, ov = add_text(s, x + 0.32, y + 0.62, cw - 0.64, 0.56, str(c.get("title", "")), 18, st["ink"], font_name=FONT, fit=True, min_size=13)
                overflow = overflow or ov
                _, ov = add_text(
                    s, x + 0.32, y + 1.24, cw - 0.64, rh - 1.54, str(c.get("body", "")),
                    max(10.5, st["body_size"] - 1), st["muted"], font_name=FONT, line=1.5, fit=True, min_size=8.5,
                )
                overflow = overflow or ov
                continue
            add_line(s, x, y, x + cw, y, st["rule"], 0.75)
            add_text(s, x, y + 0.14, cw, 0.24, str(c.get("label", "")), 10.5, st["accent"], font_name=FONT)
            _, ov = add_text(s, x, y + 0.42, cw, 0.62, str(c.get("title", "")), 18, st["ink"], font_name=FONT, fit=True, min_size=13)
            overflow = overflow or ov
            _, ov = add_text(s, x, y + 1.10, cw, rh - 1.20, str(c.get("body", "")), max(10.5, st["body_size"] - 1), st["muted"], font_name=FONT, line=1.5, fit=True, min_size=8.5)
            overflow = overflow or ov
        if st.get("vibe") not in CARD_VIBES:
            add_line(s, M, bottom, M + CW, bottom, st["rule"], 0.75)
    else:
        top = 1.95
        bottom = 5.92
        row_h = min(2.35, (bottom - top) / max(1, n))
        for i, c in enumerate(cards):
            y = top + i * row_h
            if st.get("vibe") in CARD_VIBES:
                # 横排卡片：整行白底 + 左侧色条，标题左、正文右。
                # 卡高要吃掉行高的大部分，且内容得比卡边再收进去——row_h 只有 1.0" 时
                # 20pt 标题 + 两行正文才都落在卡内（原来 0.58 起会压到卡底边）。
                pad = 0.10
                add_rect(s, M, y + pad, CW, row_h - pad * 1.8, st["card"])
                add_rect(s, M, y + pad, 0.07, row_h - pad * 1.8, st["accent"])
                add_text(s, M + 0.34, y + 0.22, 3.35, 0.22, str(c.get("label", "")), 10.5, st["accent"], font_name=FONT)
                _, ov = add_text(
                    s, M + 0.34, y + 0.46, 3.55, row_h - 0.58, str(c.get("title", "")),
                    19, st["ink"], font_name=FONT, fit=True, min_size=13, line=1.15,
                )
                overflow = overflow or ov
                _, ov = add_text(
                    s, M + 4.05, y + 0.24, CW - 4.25, row_h - 0.52, str(c.get("body", "")),
                    max(10.5, st["body_size"] - 1), st["muted"], font_name=FONT, line=1.45, fit=True, min_size=8.5,
                )
                overflow = overflow or ov
                continue
            add_line(s, M, y, M + CW, y, st["rule"], 0.75)
            add_text(s, M, y + 0.16, 3.55, 0.24, str(c.get("label", "")), 10.5, st["accent"], font_name=FONT)
            _, ov = add_text(s, M, y + 0.42, 3.80, 0.48, str(c.get("title", "")), 20, st["ink"], font_name=FONT, fit=True, min_size=13)
            overflow = overflow or ov
            _, ov = add_text(s, M + 4.15, y + 0.38, CW - 4.15, row_h - 0.48, str(c.get("body", "")), max(10.5, st["body_size"] - 1), st["muted"], font_name=FONT, line=1.5, fit=True, min_size=8.5)
            overflow = overflow or ov
        if st.get("vibe") not in CARD_VIBES:
            add_line(s, M, top + n * row_h, M + CW, top + n * row_h, st["rule"], 0.75)

    if p.get("callout"):
        add_callout(s, p["callout"], st)
    return overflow


def page_metrics(prs, p: dict, st: dict, assets: str):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["bg"])
    overflow = add_head(s, p, st)
    metrics = (p.get("metrics") or [])[:4]
    n = len(metrics)

    if n == 1:
        m = metrics[0]
        add_line(s, M, 2.00, M + CW, 2.00, st["rule"], 0.75)
        add_text(s, M, 2.18, CW, 1.55, str(m.get("value", "")), 120, st["accent"], font_name=FONT_SERIF, line=0.95)
        add_text(s, M, 3.86, CW, 0.34, str(m.get("unit", "")), 20, st["muted"], font_name=FONT)
        add_text(s, M, 4.30, CW, 0.44, str(m.get("label", "")), 20, st["ink"], font_name=FONT, fit=True, min_size=13)
        if m.get("note"):
            add_text(s, M, 4.92, CW, 0.55, str(m["note"]), 10.5, st["muted"], font_name=FONT, line=1.4, fit=True, min_size=8.5)
    else:
        gap = 0.32
        cw = (CW - gap * (n - 1)) / n
        value_size = 120 if n <= 3 else 54
        for i, m in enumerate(metrics):
            x = M + i * (cw + gap)
            add_line(s, x, 2.00, x + cw, 2.00, st["rule"], 0.75)
            add_text(s, x, 2.16, cw, 1.75 if n <= 3 else 0.76, str(m.get("value", "")), value_size, st["accent"], font_name=FONT_SERIF, fit=True, min_size=30, line=1.0)
            add_text(s, x, 4.02 if n <= 3 else 3.00, cw, 0.26, str(m.get("unit", "")), 10.5, st["muted"], font_name=FONT)
            add_text(s, x, 4.32 if n <= 3 else 3.32, cw, 0.58, str(m.get("label", "")), 13, st["ink"], font_name=FONT, fit=True, min_size=10.5, line=1.35)
            if m.get("note"):
                add_text(s, x, 4.98 if n <= 3 else 4.02, cw, 0.72, str(m["note"]), 10.5, st["muted"], font_name=FONT, line=1.4, fit=True, min_size=8.5)
    if p.get("callout"):
        add_callout(s, p["callout"], st, y=5.92 if n <= 3 and n > 1 else (5.50 if n > 1 else 5.35), size=13)
    if p.get("note"):
        add_text(s, M, 6.60, CW, 0.28, p["note"], 8.5, st["muted"], font_name=FONT)
    return overflow


def page_comparison(prs, p: dict, st: dict, assets: str):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["bg"])
    overflow = add_head(s, p, st)
    left = p.get("left") or {}
    right = p.get("right") or {}
    gap = 0.45
    cw = (CW - 2 * gap) / 2
    mid = M + cw + gap
    add_line(s, mid, 1.95, mid, 5.72, st["rule"], 0.75)

    for x, side, default_label in ((M, left, "现在"), (mid + gap, right, "目标")):
        label = side.get("label", default_label)
        add_text(s, x, 1.95, cw, 0.24, label, 10.5, st["accent"], font_name=FONT)
        add_text(s, x, 2.26, cw, 0.44, str(side.get("head", "")), 20, st["ink"], font_name=FONT, fit=True, min_size=16)
        items = [str(it) for it in (side.get("items") or [])][:4]
        n = max(1, len(items))
        row_h = min(1.05, (5.55 - 2.95) / n)
        y = 2.95
        for i, it in enumerate(items, 1):
            add_line(s, x, y - 0.10, x + cw, y - 0.10, st["rule"], 0.5)
            add_text(s, x, y, 0.36, 0.22, f"{i:02d}", 10.5, st["accent"], font_name=FONT_MONO)
            _, ov = add_text(s, x + 0.44, y - 0.04, cw - 0.44, 0.72, it, st["body_size"], st["ink"], font_name=FONT, line=1.45, fit=True, min_size=10.5)
            overflow = overflow or ov
            y += row_h

    if p.get("callout"):
        add_callout(s, p["callout"], st, y=6.05, size=12)
    return overflow


def page_table(prs, p: dict, st: dict, assets: str):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["bg"])
    overflow = add_head(s, p, st)
    columns = [str(c) for c in (p.get("columns") or [])]
    rows = [[str(c) for c in row] for row in (p.get("rows") or [])]
    if not columns or not rows:
        raise ValueError("table page needs columns and rows")
    add_table(s, columns, rows, M, 1.95, CW, 4.15, st)
    if p.get("note"):
        add_text(s, M, 6.35, CW, 0.4, p["note"], 10.5, st["muted"], font_name=FONT)
    return overflow


def page_steps(prs, p: dict, st: dict, assets: str):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["bg"])
    overflow = add_head(s, p, st)
    steps = (p.get("steps") or [])[:5]
    n = len(steps)
    top = 2.0
    bottom = 6.05
    row_h = max(0.78, min(1.25, (bottom - top) / max(1, n)))
    line_x = M + 0.82
    add_line(s, line_x, top + 0.12, line_x, top + n * row_h - 0.12, st["rule"], 1.0)
    for i, step in enumerate(steps):
        y = top + i * row_h
        add_text(s, M, y + 0.02, 0.62, 0.40, f"{i+1:02d}", 30, st["accent"], font_name=FONT_SERIF, line=0.9)
        add_rect(s, line_x - 0.045, y + 0.17, 0.09, 0.09, st["accent"])
        _, ov = add_text(s, M + 1.05, y + 0.02, CW - 1.10, 0.36, str(step.get("title", "")), 16, st["ink"], font_name=FONT, fit=True, min_size=13)
        overflow = overflow or ov
        _, ov = add_text(s, M + 1.05, y + 0.43, CW - 1.10, row_h - 0.50, str(step.get("body", "")), max(10.5, st["body_size"] - 1.5), st["muted"], font_name=FONT, line=1.45, fit=True, min_size=8.5)
        overflow = overflow or ov
        if i < n - 1:
            add_line(s, M + 1.05, y + row_h - 0.08, M + CW, y + row_h - 0.08, st["rule"], 0.5)
    if p.get("note"):
        add_text(s, M, 6.22, CW, 0.40, p["note"], 10.5, st["muted"], font_name=FONT)
    return overflow


def page_image(prs, p: dict, st: dict, assets: str):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["bg"])
    overflow = add_head(s, p, st)
    bullets = [str(b) for b in (p.get("bullets") or [])][:4]
    img_w = 7.25 if bullets else CW
    img_h = 4.05
    add_pic(s, p.get("image", ""), M, 1.95, img_w, img_h)
    if p.get("caption"):
        add_text(s, M, 6.08, img_w, 0.26, p["caption"], 8.5, st["muted"], font_name=FONT)
    if bullets:
        overflow = add_bullets(s, bullets, M + 7.45, 1.95, 4.2, 3.9, max(10.5, st["body_size"] - 1.5), st) or overflow
    return overflow


def page_quote(prs, p: dict, st: dict, assets: str):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["deep"])
    add_rect(s, M, 1.55, 0.06, 3.55, st["accent"])
    quote = p.get("quote", p.get("title", ""))
    size, lines, overflow = fit_text(quote, 9.8, 3.1, 36, 20, 1.45, FONT_SERIF)
    add_text(s, M + 0.45, 1.45, 10.0, 3.2, "\n".join(lines), size, st["on_deep"], font_name=FONT_SERIF, line=1.45, wrap=False)
    if p.get("source"):
        add_text(s, M + 0.45, 5.35, 9.8, 0.3, p["source"], 13, st["on_deep_muted"], font_name=FONT)
    return overflow


def page_end(prs, p: dict, st: dict, assets: str):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["deep"])
    title = p.get("title", "")

    if p.get("layout") == "center":
        # 与封面居中版呼应：标题居中、底部通栏色带收尾。
        add_rect(s, 0, H - 0.58, W, 0.06, "000000", alpha=0.22)
        add_rect(s, 0, H - 0.52, W, 0.52, st["accent"])
        size, lines, overflow = fit_text(title, CW, 2.3, st["cover_title_size"], 30, 1.08, FONT)
        lines = balanced_lines(title, size, CW, FONT)
        add_text(
            s, M, 2.30, CW, 2.30, "\n".join(lines), size, st["on_deep"],
            font_name=FONT, line=1.08, wrap=False, align=PP_ALIGN.CENTER,
        )
        add_rect(s, (W - 0.9) / 2, 4.92, 0.9, 0.04, st["accent"])
        if p.get("meta"):
            add_text(
                s, M, 5.18, CW, 0.9, p["meta"], 13, st["on_deep_muted"],
                font_name=FONT, line=1.55, align=PP_ALIGN.CENTER,
            )
        add_text(s, M, H - 0.40, 4.0, 0.22, p.get("brand", "END"), 8.5, st["deep"], font_name=FONT)
        return overflow

    add_rect(s, 9.10, 0, W - 9.10, H, "000000", alpha=0.16)
    add_line(s, 9.10, 0, 9.10, H, st["accent"], 2.0)
    size, lines, overflow = fit_text(title, 8.0, 1.8, st["cover_title_size"], 30, 1.08, FONT)
    lines = balanced_lines(title, size, 8.0, FONT)
    add_text(s, M, 2.25, 8.0, 1.9, "\n".join(lines), size, st["on_deep"], font_name=FONT, line=1.08, wrap=False)
    add_line(s, M, 4.40, M + 1.0, 4.40, st["accent"], 2.0)
    if p.get("meta"):
        add_text(s, M, 4.68, 8.0, 1.0, p["meta"], 13, st["on_deep_muted"], font_name=FONT, line=1.55)
    add_text(s, 9.38, H - 0.88, W - 9.64, 0.24, "END", 8.5, st["on_deep_muted"], font_name=FONT_MONO, align=PP_ALIGN.RIGHT)
    return overflow


CHART_KINDS = ("bar", "line", "pie")


def page_chart(prs, p: dict, st: dict, assets: str):
    """原生图表页（2026-12-07）：数据来自 deck.json —— 数字要有出处，样式归渲染器。

    为什么是原生图表而不是贴图：贴一张从 PDF / 报表截下来的图表，字小、糊、和整页
    字色对不上；模型手画「文字 + 线条」拼出来的更像 PPT 模板。python-pptx 的 chart
    出的是真图表对象 —— PowerPoint 里双击就能改数据、改样式，字体颜色走本套 token。
    """
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = rgb(st["bg"])
    overflow = add_head(s, p, st)
    categories = [str(c) for c in (p.get("categories") or [])]
    series_specs = p.get("series") or []
    kind = str(p.get("chart") or "bar")
    if kind not in CHART_KINDS:
        raise ValueError(f"chart page: chart must be one of {', '.join(CHART_KINDS)}, got {kind!r}")
    if kind == "pie" and len(series_specs) != 1:
        raise ValueError("chart page: pie takes exactly one series")

    data = CategoryChartData()
    data.categories = categories
    for item in series_specs:
        data.add_series(str(item.get("name", "")), [float(v) for v in (item.get("values") or [])])

    xl_type = {
        "bar": XL_CHART_TYPE.COLUMN_CLUSTERED,
        "line": XL_CHART_TYPE.LINE_MARKERS,
        "pie": XL_CHART_TYPE.PIE,
    }[kind]
    frame = s.shapes.add_chart(xl_type, Inches(M), Inches(1.92), Inches(CW), Inches(4.18), data)
    chart = frame.chart
    chart.font.name = FONT
    chart.font.size = Pt(12)
    chart.font.color.rgb = rgb(st["ink"])
    palette = [st["accent"], st["accent2"], st["deep"], st["muted"]]

    if len(series_specs) > 1:
        chart.has_legend = True
        chart.legend.position = XL_LEGEND_POSITION.BOTTOM
        chart.legend.include_in_layout = False
        chart.legend.font.size = Pt(12)
        chart.legend.font.name = FONT
        chart.legend.font.color.rgb = rgb(st["muted"])
    else:
        chart.has_legend = False

    plot = chart.plots[0]
    if kind == "bar":
        plot.gap_width = 90

    def style_labels(with_number_format: str) -> None:
        labels = plot.data_labels
        labels.font.size = Pt(12)
        labels.font.name = FONT
        labels.font.color.rgb = rgb(st["ink"])
        labels.number_format = with_number_format
        labels.number_format_is_linked = False

    if kind == "pie":
        # 饼图只标「类目 + 百分比」：数值本身是份数，读者要的是占比。
        plot.has_data_labels = True
        style_labels("0%")
        labels = plot.data_labels
        labels.show_category_name = True
        labels.show_percentage = True
        labels.show_value = False
        labels.position = XL_LABEL_POSITION.OUTSIDE_END
        points = plot.series[0].points
        for i, point in enumerate(points):
            point.format.fill.solid()
            point.format.fill.fore_color.rgb = rgb(palette[i % len(palette)])
        plot.series[0].format.line.color.rgb = rgb(st["bg"])
    else:
        # 折线图两条以上不标数：标签会压在线和点上（2026-12-07 样张实拍就是这个毛病）。
        plot.has_data_labels = len(series_specs) == 1
        if plot.has_data_labels:
            style_labels("General")
            plot.data_labels.position = (
                XL_LABEL_POSITION.ABOVE if kind == "line" else XL_LABEL_POSITION.OUTSIDE_END
            )
        for i, ser in enumerate(plot.series):
            color = palette[i % len(palette)]
            if kind == "line":
                ser.smooth = False
                ser.format.line.color.rgb = rgb(color)
                ser.format.line.width = Pt(2.5)
            else:
                ser.format.fill.solid()
                ser.format.fill.fore_color.rgb = rgb(color)
                ser.format.line.fill.background()
        axis = chart.value_axis
        axis.has_major_gridlines = True
        axis.major_gridlines.format.line.color.rgb = rgb(st["rule"])
        axis.format.line.fill.background()
        axis.tick_labels.font.size = Pt(10.5)
        axis.tick_labels.font.name = FONT
        axis.tick_labels.font.color.rgb = rgb(st["muted"])
        category_axis = chart.category_axis
        category_axis.tick_labels.font.size = Pt(12)
        category_axis.tick_labels.font.name = FONT
        category_axis.tick_labels.font.color.rgb = rgb(st["ink"])
        category_axis.format.line.color.rgb = rgb(st["rule"])

    if p.get("unit"):
        add_text(s, M, 6.12, CW, 0.26, str(p["unit"]), 10.5, st["muted"], font_name=FONT)
    if p.get("note"):
        add_text(s, M, 6.38, CW, 0.40, p["note"], 10.5, st["muted"], font_name=FONT)
    return overflow


PAGES = {
    "cover": page_cover,
    "section": page_section,
    "statement": page_statement,
    "bullets": page_bullets,
    "cards": page_cards,
    "metrics": page_metrics,
    "comparison": page_comparison,
    "table": page_table,
    "steps": page_steps,
    "image": page_image,
    "chart": page_chart,
    "quote": page_quote,
    "end": page_end,
}

REQUIRED = {
    "cover": ("title",),
    "section": ("number", "title"),
    "statement": ("title",),
    "bullets": ("title", "bullets"),
    "cards": ("title", "cards"),
    "metrics": ("title", "metrics", "callout"),
    "comparison": ("title", "left", "right"),
    "table": ("title", "columns", "rows"),
    "steps": ("title", "steps"),
    "image": ("title", "image"),
    "chart": ("title", "categories", "series"),
    "quote": ("quote",),
    "end": ("title",),
}


# 同页型的第二种构图（2026-12-08）。不写 layout 就沿用当前默认构图，
# 老 deck.json 一个字节都不用改。只登记真的换构图的，不登记换色的。
LAYOUTS = {
    "cover": ("center", "split", "stack", "masthead", "big-year"),
    "section": ("split", "light", "poster", "word", "banner"),
    "bullets": ("two-col", "timeline"),
    "cards": ("grid", "stagger"),
    "end": ("center",),
}


def _require_count(p: dict, key: str, lo: int, hi: int) -> None:
    value = p.get(key)
    if not isinstance(value, list) or not (lo <= len(value) <= hi):
        got = len(value) if isinstance(value, list) else "?"
        raise ValueError(f"{p.get('type')} page: {key} must contain {lo}-{hi} items, got {got}")


def validate(deck: dict, min_pages: int = 6) -> None:
    if not isinstance(deck, dict) or "pages" not in deck:
        raise ValueError("deck.json must be an object with meta and pages")
    pages = deck["pages"]
    if not isinstance(pages, list) or not (min_pages <= len(pages) <= 20):
        raise ValueError(f"pages must contain {min_pages}-20 pages, got {len(pages) if isinstance(pages, list) else '?'}")
    for i, p in enumerate(pages, 1):
        typ = p.get("type")
        if typ not in PAGES:
            raise ValueError(f"page {i}: unknown type {typ!r}; allowed: {', '.join(PAGES)}")
        for key in REQUIRED[typ]:
            if key not in p or p[key] in (None, "", [], {}):
                raise ValueError(f"page {i} ({typ}): missing {key!r}")
        layout = p.get("layout")
        if layout is not None and layout not in LAYOUTS.get(typ, ()):
            allowed = ", ".join(LAYOUTS.get(typ, ())) or "none"
            raise ValueError(f"page {i} ({typ}): layout must be one of {allowed}, got {layout!r}")
        if typ == "cards":
            _require_count(p, "cards", 2, 5)
        elif typ == "metrics":
            _require_count(p, "metrics", 1, 4)
        elif typ == "bullets":
            _require_count(p, "bullets", 3, 6)
        elif typ == "steps":
            _require_count(p, "steps", 3, 5)
        elif typ == "table":
            columns = p["columns"]
            rows = p["rows"]
            if not (3 <= len(columns) <= 6):
                raise ValueError(f"page {i} (table): columns must be 3-6, got {len(columns)}")
            if not (4 <= len(rows) <= 8):
                raise ValueError(f"page {i} (table): rows must be 4-8, got {len(rows)}")
            for r, row in enumerate(rows, 1):
                if len(row) != len(columns):
                    raise ValueError(f"page {i} (table): row {r} has {len(row)} cells, expected {len(columns)}")
        elif typ == "chart":
            _require_count(p, "categories", 2, 8)
            series = p["series"]
            if not isinstance(series, list) or not (1 <= len(series) <= 3):
                raise ValueError(f"page {i} (chart): series must contain 1-3 items")
            for j, item in enumerate(series, 1):
                if not isinstance(item, dict) or not str(item.get("name") or "").strip():
                    raise ValueError(f"page {i} (chart): series {j} needs a name")
                values = item.get("values")
                if not isinstance(values, list) or len(values) != len(p["categories"]):
                    raise ValueError(
                        f"page {i} (chart): series {j} values must match categories ({len(p['categories'])})"
                    )
                for v in values:
                    if isinstance(v, bool) or not isinstance(v, (int, float)):
                        raise ValueError(f"page {i} (chart): series {j} has a non-numeric value {v!r}")
            if str(p.get("chart") or "bar") not in CHART_KINDS:
                raise ValueError(f"page {i} (chart): chart must be one of {', '.join(CHART_KINDS)}")
            if str(p.get("chart") or "bar") == "pie" and len(series) != 1:
                raise ValueError(f"page {i} (chart): pie takes exactly one series")
        elif typ == "comparison":
            for side in ("left", "right"):
                side_obj = p[side]
                if not isinstance(side_obj, dict) or not side_obj.get("head"):
                    raise ValueError(f"page {i} (comparison): {side}.head is required")
                _require_count(side_obj, "items", 2, 4)
        anim = p.get("animations")
        if anim is not None:
            if not isinstance(anim, dict) or not ({"enter", "exit"} & set(anim)):
                raise ValueError(
                    f"page {i} ({typ}): animations must be an object with 'enter' and/or 'exit'"
                )
            for kind in ("enter", "exit"):
                sub = anim.get(kind)
                if sub is None:
                    continue
                if not isinstance(sub, dict):
                    raise ValueError(f"page {i} ({typ}): animations.{kind} must be an object")
                duration = sub.get("duration", 500)
                delay = sub.get("delay", 0)
                stagger = sub.get("stagger", 150)
                if not isinstance(duration, int) or not 100 <= duration <= 5000:
                    raise ValueError(f"page {i} ({typ}): animations.{kind}.duration must be 100-5000 ms")
                if not isinstance(delay, int) or not 0 <= delay <= 10000:
                    raise ValueError(f"page {i} ({typ}): animations.{kind}.delay must be 0-10000 ms")
                if not isinstance(stagger, int) or not 0 <= stagger <= 2000:
                    raise ValueError(f"page {i} ({typ}): animations.{kind}.stagger must be 0-2000 ms")
                targets = sub.get("targets", "all")
                if not (targets == "all" or targets == "text" or isinstance(targets, list)):
                    raise ValueError(
                        f"page {i} ({typ}): animations.{kind}.targets must be 'all', 'text' or a list"
                    )
    meta = deck.setdefault("meta", {})
    if not meta.get("title"):
        raise ValueError("meta.title is required")
    resolve_style(meta)


def dump_text(deck: dict) -> str:
    """Export visible prose, including kickers, leads, callouts and notes.

    The prose checker must see every sentence a reader sees, not just titles
    and body blocks; otherwise banned words hide in small type.
    """
    lines: list[str] = []

    def add(value) -> None:
        if value is None:
            return
        text = str(value).strip()
        if text:
            lines.append(text)

    for p in deck["pages"]:
        typ = p.get("type")
        for key in ("kicker", "title", "quote", "subtitle", "caption"):
            add(p.get(key))
        add(p.get("lead"))
        if typ == "cover":
            add(p.get("meta"))
            add(p.get("brand"))
        elif typ == "section":
            for item in p.get("items", []):
                add(item)
        elif typ == "bullets":
            aside = p.get("aside") or {}
            add(aside.get("title"))
            add(aside.get("body"))
            for b in p.get("bullets", []):
                add(b)
        elif typ == "cards":
            for c in p.get("cards", []):
                add(c.get("label"))
                add(c.get("title"))
                add(c.get("body"))
        elif typ == "metrics":
            for m in p.get("metrics", []):
                add(f"{m.get('value', '')}{m.get('unit', '')} {m.get('label', '')}")
                add(m.get("note"))
        elif typ == "comparison":
            for side in ("left", "right"):
                block = p.get(side) or {}
                add(block.get("label"))
                add(block.get("head"))
                for item in block.get("items", []):
                    add(item)
        elif typ == "table":
            add(" / ".join(str(c) for c in p.get("columns", [])))
            for row in p.get("rows", []):
                add(" / ".join(str(c) for c in row))
            add(p.get("note"))
        elif typ == "steps":
            for step in p.get("steps", []):
                add(step.get("title"))
                add(step.get("body"))
            add(p.get("note"))
        elif typ == "image":
            for b in p.get("bullets", []):
                add(b)
        elif typ == "chart":
            # 图表里的类目与系列名也是读者看得见、查禁词要看得到的文字。
            for name in p.get("categories", []):
                add(name)
            for item in p.get("series", []):
                add(item.get("name"))
            add(p.get("unit"))
            add(p.get("note"))
        elif typ == "quote":
            add(p.get("source"))
        elif typ == "end":
            add(p.get("meta"))
        add(p.get("callout"))
        lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------- animations
# 动画（2026-12-07 · P2）。页面块可带：
#   "animations": {"enter": {"duration": 500, "delay": 0, "stagger": 150, "targets": "all"},
#                  "exit":  {"duration": 400, "delay": 0, "stagger": 100, "targets": "text"}}
# 只做「淡入 / 淡出」两族（presetID 10 + animEffect filter="fade"）；强调（放大、变色）与路径动画
# 交给 PowerPoint 自己加 —— 这条边界是故意的：宁可少一个效果，也不生成 PowerPoint 要修复的文件。
# targets: "all"（全部形状）| "text"（只带文字的）| [形状序号 1..N]（按 slide.shapes 顺序，含页脚）。
_ANIM_PRESET_ID = 10
_ANIM_FILTER = "fade"
_ANIM_NS = (
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
)


def anim_targets(slide, spec: dict, page_no: int) -> list:
    """把 targets 变成 shape id 列表。序号按 slide.shapes 的顺序（含页脚，1-based）。"""
    shapes = list(slide.shapes)
    targets = spec.get("targets", "all")
    if targets == "text":
        picked = []
        for s in shapes:
            if not s.has_text_frame or not s.text_frame.text.strip():
                continue
            # 页脚带（顶端 ≥ 6.95 英寸）跟着页脚一起淡入没有意义，也会把页码算成一条动画。
            if (s.top or 0) / 914400 >= 6.95:
                continue
            picked.append(s)
    elif isinstance(targets, list):
        picked = []
        for idx in targets:
            if not isinstance(idx, int) or not 1 <= idx <= len(shapes):
                raise ValueError(
                    f"page {page_no} (animations): targets {idx!r} out of range 1..{len(shapes)}"
                )
            picked.append(shapes[idx - 1])
    elif targets == "all":
        picked = list(shapes)
    else:
        raise ValueError(
            f"page {page_no} (animations): targets must be 'all', 'text' or a list of shape numbers"
        )
    return [int(s.shape_id) for s in picked if getattr(s, "shape_id", None) is not None]


def apply_animations(slide, spec: dict, page_no: int) -> int:
    """把 animations 写进 <p:timing>。返回写进去的效果条数（0 = 本页没写）。"""
    ids = [3]  # cTn id：1=tmRoot，2=mainSeq，其余从这里递增

    def nid() -> int:
        value = ids[0]
        ids[0] += 1
        return value

    inner: list[str] = []
    builds: list[str] = []
    count = 0
    for kind in ("enter", "exit"):
        sub = spec.get(kind)
        if not sub:
            continue
        if not isinstance(sub, dict):
            raise ValueError(f"page {page_no} (animations): {kind} must be an object")
        duration = int(sub.get("duration", 500))
        delay = int(sub.get("delay", 0))
        stagger = int(sub.get("stagger", 150))
        if not 100 <= duration <= 5000:
            raise ValueError(f"page {page_no} (animations): {kind}.duration must be 100-5000 ms")
        if not 0 <= delay <= 10000:
            raise ValueError(f"page {page_no} (animations): {kind}.delay must be 0-10000 ms")
        if not 0 <= stagger <= 2000:
            raise ValueError(f"page {page_no} (animations): {kind}.stagger must be 0-2000 ms")
        spids = anim_targets(slide, sub, page_no)
        cls = "entr" if kind == "enter" else "exit"
        direction = "in" if kind == "enter" else "out"
        to_val = "visible" if kind == "enter" else "hidden"
        for i, spid in enumerate(spids):
            # 第一条是「点一下开始」，其余是「上一个之后自动」——所以 stagger 累加的是 delay。
            node_type = "clickEffect" if count == 0 else "afterEffect"
            when = delay + i * stagger
            par_id, eff_id = nid(), nid()
            set_id, anim_id = nid(), nid()
            sp = f'<p:spTgt spid="{spid}"/>'
            set_node = (
                f'<p:set><p:cBhvr><p:cTn id="{set_id}" dur="1" fill="hold">'
                '<p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn>'
                f'<p:tgtEl>{sp}</p:tgtEl>'
                "<p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst>"
                f'</p:cBhvr><p:to><p:strVal val="{to_val}"/></p:to></p:set>'
            )
            anim_node = (
                f'<p:animEffect transition="{direction}" filter="{_ANIM_FILTER}">'
                f'<p:cBhvr><p:cTn id="{anim_id}" dur="{duration}"/><p:tgtEl>{sp}</p:tgtEl></p:cBhvr>'
                "</p:animEffect>"
            )
            body = anim_node + set_node if kind == "enter" else set_node + anim_node
            inner.append(
                f'<p:par><p:cTn id="{par_id}" fill="hold">'
                '<p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>'
                f'<p:par><p:cTn id="{eff_id}" presetID="{_ANIM_PRESET_ID}" presetClass="{cls}"'
                ' presetSubtype="0" fill="hold" grpId="0"'
                f' nodeType="{node_type}">'
                f'<p:stCondLst><p:cond delay="{when}"/></p:stCondLst>'
                f"<p:childTnLst>{body}</p:childTnLst>"
                "</p:cTn></p:par></p:childTnLst></p:cTn></p:par>"
            )
            builds.append(f'<p:bldP spid="{spid}" grpId="0"/>')
            count += 1
    if not count:
        return 0
    xml = (
        f"<p:timing {_ANIM_NS}><p:tnLst><p:par>"
        '<p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>'
        '<p:seq concurrent="1" nextAc="seek">'
        '<p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>'
        # 外层这一层是「等一次点击」：delay=indefinite；里面的每条各带自己的 delay（stagger）。
        '<p:par><p:cTn id="3" fill="hold">'
        '<p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst>'
        + "".join(inner)
        + "</p:childTnLst></p:cTn></p:par>"
        "</p:childTnLst></p:cTn>"
        '<p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst>'
        '<p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst>'
        "</p:seq></p:childTnLst></p:cTn></p:par></p:tnLst>"
        "<p:bldLst>" + "".join(builds) + "</p:bldLst></p:timing>"
    )
    slide._element.append(etree.fromstring(xml.encode("utf-8")))
    return count


def render(deck: dict, out_path: str, dump_text_path: str | None = None, min_pages: int = 6) -> dict:
    validate(deck, min_pages)
    meta = deck["meta"]
    st = resolve_style(meta)
    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(W), Inches(H)
    assets = tempfile.mkdtemp(prefix="ppt-assets-")
    pages_meta = []

    try:
        for i, p in enumerate(deck["pages"], 1):
            typ = p["type"]
            overflow = bool(PAGES[typ](prs, p, st, assets))
            slide = prs.slides[-1]
            chars, fills, pics, tables = slide_stats(slide)
            if typ not in ("cover", "section", "quote", "end"):
                add_footer(slide, i, len(deck["pages"]), meta.get("footer", ""), st)
            anim_count = 0
            if isinstance(p.get("animations"), dict):
                anim_count = apply_animations(slide, p["animations"], i)
            pages_meta.append(
                {
                    "index": i,
                    "type": typ,
                    "layout": p.get("layout"),
                    "title": p.get("title") or p.get("quote") or "",
                    "chars": chars,
                    "fills": fills,
                    "pics": pics,
                    "tables": tables,
                    "overflow": overflow,
                    "animations": anim_count,
                }
            )
        prs.save(out_path)
    finally:
        shutil.rmtree(assets, ignore_errors=True)

    report = {
        "ok": not any(p["overflow"] for p in pages_meta),
        "style": st["name"],
        "kind": st["kind"],
        "mood": st["mood"],
        "pages": pages_meta,
        "warnings": [f"page {p['index']} ({p['type']}) overflow" for p in pages_meta if p["overflow"]],
    }
    render_json = str(Path(out_path).with_suffix(".render.json"))
    Path(render_json).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    if dump_text_path:
        Path(dump_text_path).write_text(dump_text(deck), encoding="utf-8")

    return report


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Render deck.json to a designed .pptx")
    ap.add_argument("deck", help="deck.json")
    ap.add_argument("out", help="output .pptx")
    ap.add_argument("--dump-text", default=None, help="write text dump for check_prose.py")
    args = ap.parse_args(argv)

    try:
        deck_path = Path(args.deck).resolve()
        deck = json.loads(deck_path.read_text(encoding="utf-8-sig"))
        base = deck_path.parent
        for page in deck.get("pages", []):
            image = page.get("image")
            if image and not os.path.isabs(image):
                page["image"] = str((base / image).resolve())
        report = render(deck, args.out, args.dump_text)
    except Exception as e:
        print(f"RENDER FAILED: {e}", file=sys.stderr)
        return 1

    print(f"rendered {len(report['pages'])} pages -> {args.out}")
    print(f"style: {report['style']}; overflow: {len(report['warnings'])}")
    if report["warnings"]:
        for w in report["warnings"]:
            print("  " + w)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
