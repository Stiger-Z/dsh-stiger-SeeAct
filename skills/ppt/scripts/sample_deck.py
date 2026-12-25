#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""出样张：把封面 / 章节 / 正文页的版式变体各渲一页，拼成一张图给人拍板。

用法:
    python sample_deck.py deck.json 输出目录

产物:
    输出目录\\样张.pptx    各变体各一页
    输出目录\\样张.png     拼图，标了每格是哪种变体

为什么单独一个脚本: 全量渲染十来页再让人看，太重；样张只回答「封面长这样行不行」，
看完把选中的 layout 写回 deck.json，再跑 deliver_check 出正片。
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageOps

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import render_deck  # noqa: E402

COVER_VARIANTS = [
    (None, "封面·大年份右"),
    ("center", "封面·居中"),
    ("split", "封面·左色块"),
    ("stack", "封面·上下对半"),
    ("masthead", "封面·报头式"),
    ("big-year", "封面·巨年份主视觉"),
]
SECTION_VARIANTS = [(None, "章节·默认"), ("word", "章节·纯字"), ("banner", "章节·横带")]
# 只列真有第二种构图的正文页型；别的页型出样张没有意义。
BODY_LAYOUTS = {
    "bullets": [("two-col", "要点·两栏"), ("timeline", "要点·时间轴")],
    "cards": [("grid", "卡片·网格"), ("stagger", "卡片·错位")],
}

# 视觉档对照：不是让人挑口味，是让人按场合挑。每档只比上一档多一层装饰。
VIBE_SHEET = [
    ("plain", "素", "咨询报告：只有字和线"),
    ("band", "带", "工作汇报：页眉色带 + 编号块"),
    ("card", "卡", "商务提案/汇报：白底卡片"),
    ("hero", "伟", "年会/发布会：渐变 + 色柱大编号"),
]

TYPO_CN = {"cover": "封面", "section": "章节", "bullets": "要点", "cards": "卡片"}

# 四套设计语言：封面构图 / 章节构图 / 正文密度 / 配色全都不同，不是同一骨架换皮。
# 挑一套当底，再要换色就给 meta.palette（只换颜色，不动版式）。
DESIGN_SHEET = [
    ("consult", "① 咨询报告", "米白+砖红 · 巨年份封面 · 浅底章节 · 裸编号"),
    ("pitch", "② 商务提案", "白+靛蓝 · 左色块封面 · 色块章节 · 白卡网格"),
    ("keynote", "③ 发布会", "深黑+荧光绿 · 居中封面 · 海报章节 · 满版渐变"),
    ("ledger", "④ 数据报告", "深蓝+棕 · 报头封面 · 通栏带 · 双栏密排"),
]


def design_sheet(deck: dict, out_dir: Path, palette: str | None = None) -> int:
    """四套设计语言各渲同一组代表页，拼成「设计 × 页型」的对照图。

    与 vibe_sheet 的区别：vibe 只差装饰层，design 连封面构图、章节构图、配色一起换。
    给了 palette 就四套统一换成那套配色——用来看「A 版式 + B 配色」的组合效果。
    """
    pages = deck.get("pages") or []
    picks = [(typ, _variant_page(src, None)) for typ in TYPO_CN
             for src in [next((p for p in pages if p.get("type") == typ), None)] if src]
    if len(picks) < 2:
        print("这份 deck 里没有可出设计对照的页（封面 / 章节 / 要点 / 卡片）", file=sys.stderr)
        return 1
    files: list[Path] = []
    labels: list[str] = []
    for key, cn, _desc in DESIGN_SHEET:
        sub = out_dir / f"design-{key}" / (palette or "own")
        sub.mkdir(parents=True, exist_ok=True)
        meta = dict(deck.get("meta") or {})
        # 清掉旧的 kind/vibe，否则它们会盖住 design 预设。
        for k in ("kind", "vibe", "palette"):
            meta.pop(k, None)
        meta["design"] = key
        if palette:
            meta["palette"] = palette
        sample = {"meta": meta, "pages": [p for _, p in picks]}
        pptx = sub / "x.pptx"
        render_deck.render(sample, str(pptx), min_pages=1)
        shot_dir = sub / "shots"
        if not _preview(pptx, shot_dir):
            return 1
        for i, f in enumerate(sorted(shot_dir.glob("*.png"))):
            files.append(f)
            labels.append(f"{cn} · {TYPO_CN.get(picks[i][0], picks[i][0])}")
    tag = f"-配色{palette}" if palette else ""
    out_png = out_dir / f"设计四套{tag}.png"
    grid_contact(labels, files, cols=len(picks), out_png=out_png)
    print(f"设计对照 {len(DESIGN_SHEET)} 套 × {len(picks)} 页 -> {out_png}")
    for key, cn, desc in DESIGN_SHEET:
        print(f"  {cn}（design={key}）：{desc}")
    return 0


# 四套设计语言：封面构图 / 章节构图 / 正文密度 / 配色全都不同，不是同一骨架换皮。
# 挑一套当底，再要换色就给 meta.palette（只换颜色，不动版式）。
DESIGN_SHEET = [
    ("consult", "① 咨询报告", "米白+砖红 · 巨年份封面 · 浅底章节 · 裸编号"),
    ("pitch", "② 商务提案", "白+靛蓝 · 左色块封面 · 色块章节 · 白卡网格"),
    ("keynote", "③ 发布会", "深黑+荧光绿 · 居中封面 · 海报章节 · 满版渐变"),
    ("ledger", "④ 数据报告", "深蓝+棕 · 报头封面 · 通栏带 · 双栏密排"),
]


def _variant_page(page: dict, layout: str | None) -> dict:
    page = dict(page)
    if layout is None:
        page.pop("layout", None)
    else:
        page["layout"] = layout
    return page


def contact(labels: list[str], shot_dir: Path, out_png: Path, gray: bool = False) -> Path | None:
    files = sorted(shot_dir.glob("*.png"))
    if not files:
        return None
    files = files[: len(labels)]
    cols = 3
    tw, th, pad, label_h = 560, 315, 14, 30
    rows = (len(files) + cols - 1) // cols
    W = cols * tw + (cols + 1) * pad
    H = rows * (th + label_h) + (rows + 1) * pad
    canvas = Image.new("RGB", (W, H), "#111820")
    d = ImageDraw.Draw(canvas)
    try:
        font = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 18)
    except Exception:
        font = ImageFont.load_default()
    for i, f in enumerate(files):
        im = Image.open(f).convert("RGB")
        if gray:
            # 骨架图：去掉颜色和饱和度，只留明暗块，专门用来看版式轮廓有没有变。
            im = ImageOps.autocontrast(im.convert("L")).convert("RGB")
        s = max(tw / im.width, th / im.height)
        im = im.resize((int(im.width * s), int(im.height * s)), Image.LANCZOS)
        left = (im.width - tw) // 2
        top = (im.height - th) // 2
        im = im.crop((left, top, left + tw, top + th))
        r, c = divmod(i, cols)
        x = pad + c * (tw + pad)
        y = pad + r * (th + label_h + pad)
        canvas.paste(im, (x, y))
        d.rectangle([x - 1, y - 1, x + tw, y + th], outline="#2A3542", width=1)
        d.text((x, y + th + 6), labels[i] if i < len(labels) else f"{i + 1:02d}",
               font=font, fill="#C8D2DC")
    canvas.save(out_png)
    return out_png


def _preview(pptx: Path, shot_dir: Path) -> bool:
    if shot_dir.exists():
        shutil.rmtree(shot_dir)
    shot_dir.mkdir(parents=True)
    pwsh = shutil.which("pwsh") or shutil.which("powershell")
    if not pwsh:
        print("找不到 pwsh，无法把样张导成图片", file=sys.stderr)
        return False
    rc = subprocess.run(
        [pwsh, "-NoProfile", "-File", str(ROOT / "preview.ps1"),
         "-Pptx", str(pptx), "-Out", str(shot_dir)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    if rc.returncode != 0:
        print("样张导出失败：", file=sys.stderr)
        print((rc.stdout or "") + (rc.stderr or ""), file=sys.stderr)
        return False
    return True


def grid_contact(labels: list[str], files: list[Path], cols: int, out_png: Path) -> Path:
    tw, th, pad, label_h = 520, 293, 12, 28
    n = len(files)
    rows = (n + cols - 1) // cols
    W = cols * tw + (cols + 1) * pad
    H = rows * (th + label_h) + (rows + 1) * pad
    canvas = Image.new("RGB", (W, H), "#111820")
    d = ImageDraw.Draw(canvas)
    try:
        font = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 16)
    except Exception:
        font = ImageFont.load_default()
    for i, f in enumerate(files):
        im = Image.open(f).convert("RGB")
        s = max(tw / im.width, th / im.height)
        im = im.resize((int(im.width * s), int(im.height * s)), Image.LANCZOS)
        left, top = (im.width - tw) // 2, (im.height - th) // 2
        im = im.crop((left, top, left + tw, top + th))
        r, c = divmod(i, cols)
        x, y = pad + c * (tw + pad), pad + r * (th + label_h + pad)
        canvas.paste(im, (x, y))
        d.rectangle([x - 1, y - 1, x + tw, y + th], outline="#2A3542", width=1)
        d.text((x, y + th + 5), labels[i] if i < len(labels) else f"{i + 1:02d}",
               font=font, fill="#C8D2DC")
    canvas.save(out_png)
    return out_png


def vibe_sheet(deck: dict, out_dir: Path) -> int:
    """四档视觉各渲同一组代表页，拼成「档 × 页」的对照图。

    这是选档用的：文字一字不动，只有装饰层不同，所以差异全部来自 vibe。
    """
    pages = deck.get("pages") or []
    picks = [(typ, _variant_page(src, None)) for typ in TYPO_CN
             for src in [next((p for p in pages if p.get("type") == typ), None)] if src]
    if len(picks) < 2:
        print("这份 deck 里没有可出档位对照的页（封面 / 章节 / 要点 / 卡片）", file=sys.stderr)
        return 1
    files: list[Path] = []
    labels: list[str] = []
    for vibe, cn, _desc in VIBE_SHEET:
        sub = out_dir / f"vibe-{vibe}"
        sub.mkdir(parents=True, exist_ok=True)
        meta = dict(deck.get("meta") or {})
        meta["vibe"] = vibe
        sample = {"meta": meta, "pages": [p for _, p in picks]}
        pptx = sub / "x.pptx"
        render_deck.render(sample, str(pptx), min_pages=1)
        shot_dir = sub / "shots"
        if not _preview(pptx, shot_dir):
            return 1
        for i, f in enumerate(sorted(shot_dir.glob("*.png"))):
            files.append(f)
            labels.append(f"{cn} · {TYPO_CN.get(picks[i][0], picks[i][0])}")
    out_png = out_dir / "档位对照.png"
    grid_contact(labels, files, cols=len(picks), out_png=out_png)
    print(f"档位对照 {len(VIBE_SHEET)} 档 × {len(picks)} 页 -> {out_png}")
    for vibe, cn, desc in VIBE_SHEET:
        print(f"  {cn}（vibe={vibe}）：{desc}")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="出封面 / 章节 / 正文的版式变体样张")
    ap.add_argument("deck", help="deck.json")
    ap.add_argument("out_dir", help="样张输出目录")
    ap.add_argument("--vibes", action="store_true",
                    help="出「四档视觉」对照图（素/带/卡/伟），而不是版式变体")
    ap.add_argument("--designs", action="store_true",
                    help="出「四套设计语言」对照图（咨询/提案/发布会/数据），版式与配色都不同")
    ap.add_argument("--palette", help="配合 --designs：四套统一换成这套配色（report/proposal/training/data）")
    args = ap.parse_args(argv)

    deck_path = Path(args.deck).resolve()
    deck = json.loads(deck_path.read_text(encoding="utf-8-sig"))
    base = deck_path.parent
    for page in deck.get("pages", []):
        image = page.get("image")
        if image and not os.path.isabs(image):
            page["image"] = str((base / image).resolve())

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    if args.vibes:
        return vibe_sheet(deck, out_dir)
    if args.designs:
        return design_sheet(deck, out_dir, args.palette)

    pages = deck.get("pages") or []
    candidates: list[tuple[str, dict]] = []

    cover = next((p for p in pages if p.get("type") == "cover"), None)
    if cover:
        for layout, label in COVER_VARIANTS:
            candidates.append((label, _variant_page(cover, layout)))

    section = next((p for p in pages if p.get("type") == "section"), None)
    if section:
        for layout, label in SECTION_VARIANTS:
            candidates.append((label, _variant_page(section, layout)))

    for typ, variants in BODY_LAYOUTS.items():
        src = next((p for p in pages if p.get("type") == typ), None)
        if src is None:
            continue
        candidates.append((f"{typ}·默认", _variant_page(src, None)))
        for layout, label in variants:
            candidates.append((label, _variant_page(src, layout)))

    if not candidates:
        print("这份 deck 里没有可出变体的页（封面 / 章节 / 要点 / 卡片）", file=sys.stderr)
        return 1

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    sample = {"meta": dict(deck.get("meta") or {}), "pages": [p for _, p in candidates]}
    pptx = out_dir / "样张.pptx"
    render_deck.render(sample, str(pptx), min_pages=1)

    shot_dir = out_dir / "shots"
    if not _preview(pptx, shot_dir):
        return 1

    labels = [label for label, _ in candidates]
    png = contact(labels, shot_dir, out_dir / "样张.png")
    gray = contact(labels, shot_dir, out_dir / "样张-骨架.png", gray=True)
    print(f"样张 {len(candidates)} 格 -> {png}")
    print(f"骨架图（去色，只看版式轮廓）-> {gray}")
    for i, (label, _) in enumerate(candidates, 1):
        print(f"  {i:02d} {label}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
