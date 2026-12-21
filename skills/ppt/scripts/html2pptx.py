"""把一页设计好的 HTML 编译成 .pptx —— 所见即所得，不做「重新实现」。

用法:
    python html2pptx.py page.html out.pptx
    python html2pptx.py page.html out.pptx --keep-json   # 留一份抽取结果好排查

为什么这样能成：HTML 里每个元素的位置和字号都是写死的（1280×720、px、绝对定位），
浏览器已经把换行算完了。我们只做单位换算：px / 96 = inch，px × 0.75 = pt。
所以这不是「猜」HTML 长什么样，是把它已经算好的结果抄进 pptx。

限制（故意不做的）：
  - 阴影 / 模糊 / 径向渐变 / clip-path / transform / 伪元素：pptx 里没有对应物，抄过去只会变形
  - 自动布局（flex / grid）：位置交给浏览器算完再抄，所以嵌套结构最终都是绝对坐标
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
from pptx.util import Emu, Pt

SCRIPT_DIR = Path(__file__).resolve().parent
EXTRACT_JS = SCRIPT_DIR / "html2pptx_extract.js"

EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
]

FONT_SANS = "Noto Sans SC"
FONT_SERIF = "Noto Serif SC"

PX_PER_IN = 96.0
PT_PER_PX = 0.75


def rgb(h: str) -> RGBColor:
    h = h.lstrip("#")
    return RGBColor(int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))


def inch(px: float) -> Emu:
    return Emu(int(round(px / PX_PER_IN * 914400)))


def pt(px: float) -> Pt:
    return Pt(round(px * PT_PER_PX, 2))


def find_browser() -> str:
    for c in EDGE_CANDIDATES:
        if Path(c).exists():
            return c
    raise SystemExit("找不到 Edge / Chrome，无法抽取 HTML 布局")


def extract(html_path: Path) -> dict:
    """在无头浏览器里跑一遍页面，把所有元素的位置和样式抽成 JSON。"""
    html = html_path.read_text(encoding="utf-8")
    js = EXTRACT_JS.read_text(encoding="utf-8")
    # 等字体真正加载完再量，否则量到的是 fallback 字体的行高
    wrapped = (
        "<script>document.fonts.ready.then(function(){setTimeout(function(){\n"
        + js
        + "\n}, 150);});</script>"
    )
    if "</body>" not in html:
        raise SystemExit(f"{html_path} 里没有 </body>，不像一整页 HTML")
    probe = html.replace("</body>", wrapped + "\n</body>", 1)

    tmpdir = Path(tempfile.mkdtemp(prefix="h2p-"))
    probe_path = tmpdir / "probe.html"
    probe_path.write_text(probe, encoding="utf-8")

    browser = find_browser()
    url = "file:///" + probe_path.as_posix().lstrip("/")
    last = ""
    for mode in ("--headless=new", "--headless"):
        proc = subprocess.run(
            [
                browser, mode, "--disable-gpu", "--hide-scrollbars",
                "--no-sandbox", "--virtual-time-budget=8000",
                f"--user-data-dir={tmpdir / 'ud'}",
                "--dump-dom", url,
            ],
            capture_output=True,
            timeout=120,
        )
        out = proc.stdout.decode("utf-8", "replace")
        m = re.search(r"BEGIN_JSON(.*?)END_JSON", out, re.S)
        if m:
            return json.loads(m.group(1))
        last = (proc.stderr.decode("utf-8", "replace") or out)[-600:]
    raise SystemExit(f"没能抽取到布局数据。浏览器输出尾部：\n{last}")


def add_rect(slide, x, y, w, h, fill, radius=0.0):
    shape_type = MSO_SHAPE.ROUNDED_RECTANGLE if radius > 0 else MSO_SHAPE.RECTANGLE
    shp = slide.shapes.add_shape(shape_type, inch(x), inch(y), inch(w), inch(h))
    if radius > 0:
        # 圆角半径 / 短边 = adjustment（ppt 的圆角按短边比例算）
        try:
            shp.adjustments[0] = min(0.5, radius / max(1.0, min(w, h)))
        except Exception:
            pass
    shp.fill.solid()
    shp.fill.fore_color.rgb = rgb(fill)
    shp.line.fill.background()
    shp.shadow.inherit = False
    return shp


def add_grad(slide, x, y, w, h, stops, angle, radius=0.0):
    shp = add_rect(slide, x, y, w, h, stops[0], radius)
    shp.fill.gradient()
    shp.fill.gradient_angle = angle
    st = shp.fill.gradient_stops
    st[0].color.rgb = rgb(stops[0])
    st[0].position = 0.0
    st[1].color.rgb = rgb(stops[1])
    st[1].position = 1.0
    return shp


def add_text(slide, item):
    box = slide.shapes.add_textbox(inch(item["x"]), inch(item["y"]), inch(item["w"]), inch(item["h"]))
    tf = box.text_frame
    tf.word_wrap = bool(item.get("wrap", True))
    tf.margin_left = tf.margin_right = tf.margin_top = tf.margin_bottom = 0
    tf.vertical_anchor = MSO_ANCHOR.TOP
    para = tf.paragraphs[0]
    align = item.get("align", "left")
    para.alignment = {"center": PP_ALIGN.CENTER, "right": PP_ALIGN.RIGHT}.get(align, PP_ALIGN.LEFT)
    if item.get("lh"):
        # CSS 的 line-height 是行盒高度，ppt 的 line_spacing 用固定值最接近
        para.line_spacing = pt(item["lh"])

    for run in item["runs"]:
        if run.get("br"):
            para = tf.add_paragraph()
            para.alignment = {"center": PP_ALIGN.CENTER, "right": PP_ALIGN.RIGHT}.get(align, PP_ALIGN.LEFT)
            if item.get("lh"):
                para.line_spacing = pt(item["lh"])
            continue
        r = para.add_run()
        r.text = run["t"]
        r.font.size = pt(run["size"])
        r.font.name = FONT_SERIF if run.get("font") == "serif" else FONT_SANS
        r.font.bold = bool(run.get("bold"))
        r.font.color.rgb = rgb(run.get("color", "000000"))
        spc = run.get("spc") or 0
        if spc:
            # OOXML 的字符间距单位是 1/100 pt
            r.font._rPr.set("spc", str(int(round(spc * PT_PER_PX * 100))))
    return box


def audit(pages) -> list:
    """编译前自查三个会让成品翻车的点，命中就报出来（不改，改由人改 HTML）。"""
    issues = []
    for pi, page in enumerate(pages, 1):
        pw, ph = page.get("w", 0), page.get("h", 0)
        for it in page.get("items", []):
            k = it.get("k")
            x, y = it.get("x", 0), it.get("y", 0)
            w, h = it.get("w", 0), it.get("h", 0)
            if x < -0.5 or y < -0.5 or x + w > pw + 0.5 or y + h > ph + 0.5:
                issues.append(
                    f"第{pi}页 {k} 出画布：({x:.0f},{y:.0f}) {w:.0f}x{h:.0f}，画布 {pw:.0f}x{ph:.0f}"
                )
            if k != "text":
                continue
            lh = float(it.get("lh") or 0)
            seen = set()
            for r in it.get("runs", []):
                if r.get("br"):
                    continue
                fs = float(r.get("size") or 0)
                if not fs or fs in seen:
                    continue
                seen.add(fs)
                if fs < 12:
                    issues.append(f"第{pi}页 字号 {fs:.1f}px（≈{fs * 0.75:.1f}pt）太小，投影看不清")
                if lh and lh < fs * 1.2 - 0.5:
                    issues.append(
                        f"第{pi}页 行高 {lh:.1f}px < 字号 {fs:.1f}px×1.2，转 pptx 会纵向错位"
                    )
    return issues


def build(html_path: Path, out_path: Path, keep_json: bool = False) -> dict:
    data = extract(html_path)
    pages = data.get("pages") or []
    if not pages:
        raise SystemExit("页面上没有 .slide，抽不到任何东西")
    if keep_json:
        out_path.with_suffix(".layout.json").write_text(
            json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    prs = Presentation()
    prs.slide_width = inch(pages[0]["w"])
    prs.slide_height = inch(pages[0]["h"])

    counts = {"slides": 0, "rect": 0, "grad": 0, "line": 0, "text": 0, "runs": 0}
    for page in pages:
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        counts["slides"] += 1
        for item in page["items"]:
            k = item["k"]
            if k == "text":
                add_text(slide, item)
                counts["text"] += 1
                counts["runs"] += len([r for r in item["runs"] if not r.get("br")])
            elif k == "rect":
                add_rect(slide, item["x"], item["y"], item["w"], item["h"], item["fill"], item.get("radius", 0))
                counts["rect"] += 1
            elif k == "line":
                add_rect(slide, item["x"], item["y"], item["w"], item["h"], item["fill"])
                counts["line"] += 1
            elif k == "grad":
                add_grad(slide, item["x"], item["y"], item["w"], item["h"],
                         item["stops"], item.get("angle", 180), item.get("radius", 0))
                counts["grad"] += 1

    prs.save(str(out_path))
    counts["file_kb"] = round(out_path.stat().st_size / 1024, 1)

    issues = audit(pages)
    counts["warnings"] = len(issues)
    for line in issues:
        print("  ! " + line, file=sys.stderr)
    return counts


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    keep = "--keep-json" in sys.argv
    if len(args) < 2:
        raise SystemExit(__doc__)
    src, dst = Path(args[0]).resolve(), Path(args[1]).resolve()
    stats = build(src, dst, keep)
    print(json.dumps(stats, ensure_ascii=False))
    if stats.get("warnings"):
        sys.exit(2)


if __name__ == "__main__":
    main()
