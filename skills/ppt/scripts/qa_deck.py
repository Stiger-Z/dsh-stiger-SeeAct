#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Structural + visual QA for a rendered /ppt deck.

Usage:
    python qa_deck.py out.pptx out.render.json [--preview preview] [--out qa.json]

Exit code 0 = pass; 1 = fail (do not deliver).
"""
from __future__ import annotations

import argparse
import json
import sys
import warnings
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE

warnings.filterwarnings("ignore", category=DeprecationWarning)

BODY_TYPES = {"statement", "bullets", "cards", "metrics", "comparison", "table", "steps", "image"}
CHROME_TYPES = {"cover", "section", "quote", "end"}
# 视觉页型：算「有图谱」，用于「8 页以上至少 3 类视觉」
VISUAL_TYPES = {"cards", "metrics", "comparison", "table", "steps", "image", "chart"}
# 空白分节页：真正吃页数的过渡页。statement / quote 承载论点，不计入
TRANSITION_TYPES = {"section"}


def _hex(c) -> str | None:
    try:
        return str(c)
    except Exception:
        return None


def pptx_facts(path: str) -> dict:
    prs = Presentation(path)
    pages = []
    all_sizes: set[float] = set()
    all_fills: set[str] = set()
    for i, slide in enumerate(prs.slides, 1):
        chars = 0
        fills: set[str] = set()
        pics = 0
        tables = 0
        charts = 0
        sizes: set[float] = set()
        size_chars: dict[float, int] = {}
        for sh in slide.shapes:
            if sh.shape_type == MSO_SHAPE_TYPE.PICTURE:
                pics += 1
            if getattr(sh, "has_chart", False):
                charts += 1
            if getattr(sh, "has_table", False):
                tables += 1
                fills.add("table")
                for row in sh.table.rows:
                    for cell in row.cells:
                        chars += len(cell.text)
                        for p in cell.text_frame.paragraphs:
                            for r in p.runs:
                                if r.font.size:
                                    sizes.add(round(float(r.font.size.pt), 1))
            elif sh.has_text_frame:
                chars += len(sh.text_frame.text)
                for p in sh.text_frame.paragraphs:
                    for r in p.runs:
                        if r.font.size:
                            pt = round(float(r.font.size.pt), 1)
                            sizes.add(pt)
                            size_chars[pt] = size_chars.get(pt, 0) + len(r.text)
            try:
                if sh.fill.type == 1:
                    h = _hex(sh.fill.fore_color.rgb)
                    if h:
                        fills.add(h)
            except Exception:
                pass
        try:
            if slide.background.fill.type == 1:
                h = _hex(slide.background.fill.fore_color.rgb)
                if h:
                    fills.add(h)
        except Exception:
            pass
        all_sizes |= sizes
        all_fills |= {f for f in fills if f != "table"}
        pages.append(
            {
                "index": i,
                "chars": chars,
                "fills": len(fills),
                "pics": pics,
                "tables": tables,
                "charts": charts,
                "sizes": sorted(sizes),
                "size_chars": [[k, v] for k, v in sorted(size_chars.items())],
            }
        )
    return {"pages": pages, "sizes": sorted(all_sizes), "fills": sorted(all_fills)}


def preview_facts(preview_dir: str) -> list[dict]:
    files = sorted(Path(preview_dir).glob("*.png"))
    out = []
    for i, f in enumerate(files, 1):
        try:
            im = Image.open(f).convert("RGB")
        except Exception:
            continue
        im.thumbnail((480, 270))
        px = list(im.getdata())
        from collections import Counter

        common = Counter(px).most_common(1)[0][0]
        bg_dist = sum(1 for p in px if sum(abs(p[k] - common[k]) for k in range(3)) < 24)
        ink_ratio = 1 - bg_dist / max(1, len(px))
        quant = im.quantize(colors=12).convert("RGB")
        colors = len(set(quant.getdata()))
        out.append({"index": i, "file": f.name, "ink_ratio": round(ink_ratio, 4), "colors": colors})
    return out


def contact_sheet(preview_dir: str, out_path: Path) -> str | None:
    files = sorted(Path(preview_dir).glob("*.png"))
    if not files:
        return None
    cols = 3
    rows = (len(files) + cols - 1) // cols
    tw, th, pad, label_h = 560, 315, 14, 26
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
        left = (im.width - tw) // 2
        top = (im.height - th) // 2
        im = im.crop((left, top, left + tw, top + th))
        r, c = divmod(i, cols)
        x = pad + c * (tw + pad)
        y = pad + r * (th + label_h + pad)
        canvas.paste(im, (x, y))
        d.rectangle([x - 1, y - 1, x + tw, y + th], outline="#2A3542", width=1)
        d.text((x, y + th + 4), f"{i + 1:02d}", font=font, fill="#9AA6B2")
    canvas.save(out_path)
    return str(out_path)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("pptx")
    ap.add_argument("render_json")
    ap.add_argument("--preview", default=None)
    ap.add_argument("--out", default=None)
    ap.add_argument("--allow-no-preview", action="store_true",
                    help="只在没有 PowerPoint/WPS 时显式降级；会在 QA 里标未验版面")
    args = ap.parse_args(argv)

    errors: list[str] = []
    checks: list[dict] = []

    def check(name: str, ok: bool, detail: str) -> None:
        checks.append({"name": name, "ok": bool(ok), "detail": detail})
        if not ok:
            errors.append(f"{name}: {detail}")

    facts = pptx_facts(args.pptx)
    report = json.loads(Path(args.render_json).read_text(encoding="utf-8-sig"))
    rpages = report.get("pages", [])
    types = [p.get("type", "?") for p in rpages]
    n = len(facts["pages"])

    check("页数", 6 <= n <= 20, f"{n} 页（要求 6-20）")
    check("溢出", not any(p.get("overflow") for p in rpages), f"{sum(1 for p in rpages if p.get('overflow'))} 页溢出")
    check("版式种类", len(set(types)) >= 3, f"{len(set(types))} 种：{', '.join(sorted(set(types)))}")
    top_share = max((types.count(t) for t in set(types)), default=0) / max(1, n)
    check("版式不单一", top_share <= 0.60, f"最高一种占 {top_share:.0%}（上限 60%）")

    body = [p for p in facts["pages"] if i_type(rpages, p["index"]) in BODY_TYPES]
    body_chars = [p["chars"] for p in body]
    avg_chars = sum(body_chars) / max(1, len(body_chars))
    check("平均内容密度", avg_chars >= 70, f"{avg_chars:.0f} 字/页（下限 70）")
    check("最空正文页", (min(body_chars) if body_chars else 0) >= 40, f"{min(body_chars) if body_chars else 0} 字（下限 40）")
    check("最挤正文页", (max(body_chars) if body_chars else 0) <= 700, f"{max(body_chars) if body_chars else 0} 字（上限 700）")

    filled_body = sum(1 for p in body if p["fills"] >= 2 or p["tables"] >= 1 or p["pics"] >= 1 or p["charts"] >= 1)
    check("正文有视觉结构", filled_body >= max(2, len(body) // 2), f"{filled_body}/{len(body)} 页有背景/填充/表格/图片")

    sizes = facts["sizes"]
    check("字号层级", 5 <= len(sizes) <= 10, f"{len(sizes)} 档：{', '.join(str(s) for s in sizes)}")
    ratio = (max(sizes) / min(sizes)) if sizes and min(sizes) > 0 else 0
    check("字号跨度", ratio >= 2.5, f"{ratio:.1f}x（下限 2.5x）")

    fills = facts["fills"]
    check("色板数量", 4 <= len(fills) <= 7, f"{len(fills)} 种填充色：{', '.join(fills)}")

    if rpages:
        check("封面", rpages[0].get("type") == "cover", "第一页必须是 cover")
        cover = facts["pages"][0]
        check("封面有视觉", cover["pics"] >= 1 or cover["fills"] >= 2, f"图片 {cover['pics']}，填充 {cover['fills']}")
        cover_title = str(rpages[0].get("title", "")).strip()
        check("封面有标题", len(cover_title) >= 4, f"{cover_title!r}")

    # --- 审美铁律四条（借 dsh-ppt 的 SLOP-15，按我们的页型口径校准）---
    # 为什么不是「过渡页 ≤20%」：我们的 statement / quote 是承载论点的正文页，
    # 四份样板实测 10–33%，照抄会误杀样板。真正吃页数的是空白 section。
    n_section = sum(1 for t in types if t in TRANSITION_TYPES)
    section_cap = max(1, round(n / 5))
    check("分节页不超量", n_section <= section_cap,
          f"{n_section} 页（上限 {section_cap}；空白分节页会把 10 页稿吃成 6 页干货）")

    visual_kinds = sorted({t for t in types if t in VISUAL_TYPES})
    if n >= 8:
        check("视觉图谱种类", len(visual_kinds) >= 3,
              f"{len(visual_kinds)} 类：{', '.join(visual_kinds) or '无'}（8 页以上要求 ≥3 类）")

    longest_bullets = 0
    run_len = 0
    for t in types:
        run_len = run_len + 1 if t == "bullets" else 0
        longest_bullets = max(longest_bullets, run_len)
    check("不连排纯文字页", longest_bullets <= 2,
          f"最长连续 {longest_bullets} 页 bullets（上限 2）")

    # 字号：dsh-ppt 是「正文最小 13.5pt」；我们的样板本就 10.5pt 正文字（154–234 字/页），
    # 照抄会误杀，所以换成同意图的可测口径：小字只能当注释，不能靠缩字塞内容。
    # 线画在 9.5 而不是 10.5：10.0–10.4 与 10.5 是同一档正文字号（见 render_deck 的 body_size、
    # 2026-11-27 用三版方向稿回测时，10.0pt 的卡片正文被 10.5 的线误算成注释：B 47%→37%、C 54%→42%）。
    small = sum(v for p in body for pt, v in p.get("size_chars", []) if pt < 9.5)
    body_total = sum(p["chars"] for p in body)
    small_share = small / body_total if body_total else 0
    check("不靠缩字塞内容", small_share <= 0.50,
          f"{small_share:.0%} 的正文用 <9.5pt（上限 50%；字号是拆页的信号，不是填充料）")

    for p in rpages:
        typ = p.get("type")
        if typ in BODY_TYPES and not str(p.get("title", "")).strip():
            check(f"第 {p.get('index')} 页标题", False, "正文页没有标题")
        page = facts["pages"][p.get("index", 1) - 1] if p.get("index") else None
        if typ == "image" and page and page["pics"] < 1:
            check(f"第 {p.get('index')} 页图片", False, "image 页没有图片")
        if typ == "chart" and page and page["charts"] < 1:
            check(f"第 {p.get('index')} 页图表", False, "chart 页没有图表")
        if typ == "table" and page and page["tables"] < 1:
            check(f"第 {p.get('index')} 页表格", False, "table 页没有表格")

    preview = []
    contact = None
    if args.preview:
        preview = preview_facts(args.preview)
        if preview:
            faint = [p for p in preview if p["ink_ratio"] < 0.015]
            check("预览不空白", not faint, f"{len(faint)} 页近乎空白")
            flat = [p for p in preview if p["colors"] < 3]
            check("预览有层次", not flat, f"{len(flat)} 页颜色过少")
            contact = contact_sheet(args.preview, Path(args.preview).parent / "contact.png")

        layout_path = Path(args.preview) / "layout.json"
        if not layout_path.exists():
            check("版面文字检查", False, "缺少 layout.json；请用最新 preview.ps1 重跑预览")
        else:
            layout = json.loads(layout_path.read_text(encoding="utf-8-sig"))
            issues = layout.get("issues", [])
            if not layout.get("available", False):
                check("版面文字检查", False, "PowerPoint 文本边界接口不可用，无法确认换行与遮挡")
            else:
                line_issues = [i for i in issues if i.get("kind") == "text_overflow"]
                overlap = [i for i in issues if i.get("kind") == "text_overlap"]
                outside = [i for i in issues if i.get("kind") == "out_of_slide"]
                api = [i for i in issues if i.get("kind") == "text_api"]
                check("文字未被裁切", not line_issues,
                      f"{len(line_issues)} 处；" + "；".join(
                          f"第 {i.get('page')} 页 {i.get('text','')[:18]!r} {i.get('detail','')}"
                          for i in line_issues[:3]))
                check("文字不互相遮挡", not overlap,
                      f"{len(overlap)} 处；" + "；".join(
                          f"第 {i.get('page')} 页 {i.get('detail','')} {i.get('text','')[:24]!r}"
                          for i in overlap[:3]))
                check("文字不出页面", not outside,
                      f"{len(outside)} 处；" + "；".join(
                          f"第 {i.get('page')} 页 {i.get('text','')[:18]!r}"
                          for i in outside[:3]))
                check("文本边界可读", not api, f"{len(api)} 页接口失败")
            # 动画（2026-12-07）：render.json 声明几条，PowerPoint/WPS 就该读出几条。
            # 引擎读不到时间轴（-1）不算失败——那说明这版引擎不支持读数，不是文件坏了。
            declared = {int(p.get("index", 0)): int(p.get("animations", 0) or 0)
                        for p in report.get("pages", [])}
            actual = {}
            unsupported = False
            for s in layout.get("slides", []):
                n = s.get("animations", -1)
                if n == -1:
                    unsupported = True
                actual[int(s.get("page", 0))] = int(n)
            if unsupported:
                check("动画条数", True, "引擎读不到时间轴：只按 deck.json 声明")
            else:
                bad = [f"第 {idx} 页 声明 {n} 条 / 实测 {actual.get(idx, 0)} 条"
                       for idx, n in declared.items() if n and n != actual.get(idx, 0)]
                check("动画条数一致", not bad, "；".join(bad[:4]))
    elif args.allow_no_preview:
        check("版面文字检查", True, "显式跳过（--allow-no-preview）：未验版面")
    else:
        check("版面文字检查", False, "缺少 --preview；必须先跑 preview.ps1 拿真实文本边界")

    ok = not errors
    score = max(0, min(100, 100 - 8 * len(errors)))
    result = {
        "ok": ok,
        "score": score,
        "checks": checks,
        "errors": errors,
        "pages": facts["pages"],
        "preview": preview,
        "contact": contact,
    }
    out = Path(args.out) if args.out else Path(args.pptx).with_suffix(".qa.json")
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"QA {'PASS' if ok else 'FAIL'} · score {score}")
    for c in checks:
        print(f"  [{'x' if c['ok'] else ' '}] {c['name']}: {c['detail']}")
    if contact:
        print(f"contact: {contact}")
    print(f"report: {out}")
    return 0 if ok else 1


def i_type(rpages: list, index: int) -> str:
    for p in rpages:
        if p.get("index") == index:
            return p.get("type", "")
    return ""


if __name__ == "__main__":
    raise SystemExit(main())
