#!/usr/bin/env python3
"""把 deck.json 渲成单文件 HTML 预览。

**它不是第二套设计源。** 它让 `render_deck.py` 进入录制模式（`_REC`），
所有坐标、字号、换行位置、配色都还是 render_deck 自己算的 —— HTML 只是把这些
已经算好的数按英寸/磅原样摆出来。所以预览看到的就是 pptx 会得到的东西，
不存在「HTML 好看、导出来变样」。

为什么要有它：拍板用的样张以前要开 PowerPoint 渲 PNG（16 页约 2–3 分钟）。
现在毫秒级出 HTML，浏览器里几秒看完，还能现场改 CSS 试感觉。

用法：
    python html_preview.py deck.json out.html                # 一套，按 deck 自己的 meta
    python html_preview.py deck.json out.html --designs      # 四套设计各 4 页并排
    python html_preview.py deck.json out.html --designs --palette proposal
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import render_deck as R  # noqa: E402

PREVIEW_TYPES = ("cover", "section", "bullets", "cards")  # --designs 时每套取这几种页


# ---------- 假的 python-pptx 对象：只为让 page_* 函数能跑完 ----------


def _hex(c) -> str | None:
    if c is None:
        return None
    if isinstance(c, str):
        return c.lstrip("#").upper()
    try:
        return str(c).lstrip("#").upper()
    except Exception:
        return None


class _Any:
    """兜底：没被录制模式拦下的属性访问/调用，全部吞掉。"""

    def __getattr__(self, k):
        return _Any()

    def __setattr__(self, k, v):
        pass

    def __call__(self, *a, **kw):
        return _Any()

    def __getitem__(self, k):
        return _Any()

    def __len__(self):
        return 0

    def __iter__(self):
        return iter(())


class _Fore:
    def __init__(self, cb):
        object.__setattr__(self, "_cb", cb)

    def __setattr__(self, k, v):
        if k == "_cb":
            object.__setattr__(self, k, v)
        elif k == "rgb":
            self._cb(v)


class _Fill:
    def __init__(self, cb):
        object.__setattr__(self, "_fore", _Fore(cb))

    def solid(self):
        return self

    def background(self):
        return self

    def pattern(self):
        return self

    @property
    def fore_color(self):
        return self._fore

    @property
    def back_color(self):
        return self._fore

    def __getattr__(self, k):
        return lambda *a, **kw: self


class _Background:
    def __init__(self, cb):
        object.__setattr__(self, "_fill", _Fill(cb))

    @property
    def fill(self):
        return self._fill


class RecSlide:
    def __init__(self, idx: int):
        self.index = idx
        self.bg = None
        self.background = _Background(self._set_bg)
        self.shapes = _Any()
        self.notes_slide = _Any()

    def _set_bg(self, v):
        self.bg = _hex(v)


class FakeSlides:
    def __init__(self):
        self.count = 0
        self.current: RecSlide | None = None

    def add_slide(self, layout=None):
        self.current = RecSlide(self.count)
        self.count += 1
        return self.current


class FakePrs:
    def __init__(self):
        self.slides = FakeSlides()
        self.slide_layouts = [None] * 7
        self.slide_width = None
        self.slide_height = None
        self.core_properties = _Any()


# ---------- 采集 ----------


def collect(deck: dict, types: tuple = ()) -> dict:
    """跑一遍 render_deck 的排版逻辑，把每页的绘图调用录下来。"""
    meta = deck.get("meta") or {}
    st = R.resolve_style(meta)
    pages_in = [p for p in deck["pages"] if not types or p["type"] in types]
    prs = FakePrs()
    out_pages = []
    total = len(pages_in)
    R._REC = []
    try:
        for n, p in enumerate(pages_in, 1):
            R._REC = []
            R.PAGES[p["type"]](prs, p, st, "")
            if p["type"] not in ("cover", "section", "quote", "end"):
                R.add_footer(prs.slides.current, n, total, meta.get("footer", ""), st)
            slide = prs.slides.current
            out_pages.append(
                {
                    "type": p["type"],
                    "layout": p.get("layout"),
                    "title": p.get("title") or p.get("quote") or "",
                    "bg": slide.bg or st.get("bg") or "FFFFFF",
                    "ops": list(R._REC),
                }
            )
    finally:
        R._REC = None
    return {
        "w": R.W,
        "h": R.H,
        "design": st.get("design"),
        "kind": st.get("kind"),
        "vibe": st.get("vibe"),
        "palette": meta.get("palette"),
        "palette_colors": {k: st.get(k) for k in ("accent", "accent2", "deep", "bg", "panel", "ink")},
        "pages": out_pages,
    }


# ---------- 渲染 HTML ----------

# 注意：这些字符串会塞进 style="..." 属性里，字体名必须用单引号 ——
# 用双引号会在第一个字体名处截断整个 style 属性（字号/颜色/行高一起丢）。
_FONT_STACK = {
    "Noto Sans SC": "'Noto Sans SC','Source Han Sans SC','Microsoft YaHei',sans-serif",
    "Noto Serif SC": "'Noto Serif SC','Source Han Serif SC','SimSun',serif",
    "Consolas": "Consolas,'Cascadia Mono',monospace",
}


def _esc(t: str) -> str:
    return (
        str(t)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def _rgba(c: str | None, alpha) -> str:
    if not c:
        return "transparent"
    c = c.lstrip("#")
    if alpha is None:
        return f"#{c}"
    r, g, b = int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)
    return f"rgba({r},{g},{b},{max(0.0, min(1.0, float(alpha))):.3f})"


def _op_html(op: dict) -> str:
    k = op["op"]
    if k == "rect":
        border = (
            f"outline:{op['line_w'] / 72:.4f}in solid #{op['line'].lstrip('#')};outline-offset:-{op['line_w'] / 144:.4f}in;"
            if op.get("line")
            else ""
        )
        return (
            f'<div class="el" style="left:{op["x"]:.3f}in;top:{op["y"]:.3f}in;'
            f'width:{op["w"]:.3f}in;height:{op["h"]:.3f}in;'
            f'background:{_rgba(op["fill"], op.get("alpha"))};{border}"></div>'
        )
    if k == "grad":
        return (
            f'<div class="el" style="left:{op["x"]:.3f}in;top:{op["y"]:.3f}in;'
            f'width:{op["w"]:.3f}in;height:{op["h"]:.3f}in;'
            f'background:linear-gradient(180deg,#{op["c1"].lstrip("#")},#{op["c2"].lstrip("#")})"></div>'
        )
    if k == "text":
        fam = _FONT_STACK.get(op["font"], _FONT_STACK["Noto Sans SC"])
        anchor = op.get("anchor", "t")
        flex = "display:flex;flex-direction:column;justify-content:"
        flex += {"m": "center", "b": "flex-end"}.get(anchor, "flex-start")
        weight = "700" if op.get("bold") else "400"
        ws = "pre" if not op.get("wrap") else "pre-wrap"
        align = {"l": "left", "c": "center", "r": "right"}.get(op.get("align"), "left")
        return (
            f'<div class="el tx" style="left:{op["x"]:.3f}in;top:{op["y"]:.3f}in;'
            f'width:{op["w"]:.3f}in;height:{op["h"]:.3f}in;{flex};'
            f'font-family:{fam};font-size:{op["size"]:g}pt;font-weight:{weight};'
            f'line-height:{op["line"]:g};color:#{op["color"].lstrip("#")};'
            f'text-align:{align};white-space:{ws}">{_esc(op["text"])}</div>'
        )
    if k == "line":
        return ""  # 线条统一进 SVG 层
    if k == "table":
        st = op["st"]
        data = [op["columns"]] + op["rows"]
        nrows, ncols = len(data), len(op["columns"])
        row_h = op["h"] / nrows
        cw = op["w"] / ncols
        cells = []
        for r, row in enumerate(data):
            for c, val in enumerate(row):
                if r == 0:
                    bg, ink, bold = st["deep"], st["on_deep"], True
                else:
                    bg = (st["surface"], st["panel"] if not st["dark"] else st["card"])[(r - 1) % 2]
                    ink, bold = st["ink"], (c == 0)
                cells.append(
                    f'<div class="el" style="left:{op["x"] + c * cw:.3f}in;top:{op["y"] + r * row_h:.3f}in;'
                    f'width:{cw:.3f}in;height:{row_h:.3f}in;background:#{_hex(bg)};'
                    f'display:flex;align-items:center;padding:0 .05in 0 .07in;box-sizing:border-box;'
                    f'font-size:{10.5 if nrows <= 7 else 8.5:g}pt;font-weight:{"700" if bold else "400"};'
                    f'color:#{_hex(ink)};font-family:{_FONT_STACK["Noto Sans SC"]};'
                    f'white-space:pre-wrap;overflow:hidden">{_esc(val)}</div>'
                )
        return "".join(cells)
    if k == "pic":
        return (
            f'<div class="el ph" style="left:{op["x"]:.3f}in;top:{op["y"]:.3f}in;'
            f'width:{op["w"]:.3f}in;height:{op["h"]:.3f}in">图片 {_esc(Path(op["path"]).name)}</div>'
        )
    return ""


def page_html(pg: dict) -> str:
    lines = [
        f'<line x1="{o["x1"]:.3f}" y1="{o["y1"]:.3f}" x2="{o["x2"]:.3f}" y2="{o["y2"]:.3f}" '
        f'stroke="#{o["color"].lstrip("#")}" stroke-width="{o["width"] / 72:.5f}"/>'
        for o in pg["ops"]
        if o["op"] == "line"
    ]
    svg = (
        f'<svg class="el" style="left:0;top:0;width:{R.W}in;height:{R.H}in;overflow:visible" '
        f'viewBox="0 0 {R.W} {R.H}" preserveAspectRatio="none">{"".join(lines)}</svg>'
        if lines
        else ""
    )
    body = "".join(_op_html(o) for o in pg["ops"]) + svg
    return (
        f'<figure class="page"><div class="slide" style="background:#{pg["bg"].lstrip("#")}">{body}</div>'
        f'<figcaption><b>{pg["type"]}</b>'
        + (f' · {_esc(pg["layout"])}' if pg.get("layout") else "")
        + (f' · {_esc(pg["title"])}' if pg.get("title") else "")
        + "</figcaption></figure>"
    )


def section_html(title: str, sub: str, spec: dict, note: str = "") -> str:
    head = (
        f'<section class="deck"><header><h2>{_esc(title)}</h2>'
        f'<p>{_esc(sub)}</p>'
        + (f'<p class="note">{_esc(note)}</p>' if note else "")
        + "</header>"
    )
    return head + "".join(page_html(pg) for pg in spec["pages"]) + "</section>"


CSS = """
:root{--gap:18px}
*{box-sizing:border-box}
body{margin:0;padding:24px 28px 60px;background:#14161a;color:#e9ecf1;
  font:14px/1.5 "Noto Sans SC","Microsoft YaHei",sans-serif}
h1{font-size:19px;margin:0 0 4px;font-weight:700}
.top{position:sticky;top:0;z-index:9;background:#14161a;padding:0 0 12px;
  border-bottom:1px solid #262b33;margin-bottom:18px}
.top p{margin:2px 0;color:#8d97a6;font-size:13px}
.top .meta{display:flex;gap:10px;flex-wrap:wrap;margin-top:8px}
.chip{background:#1e232b;border:1px solid #2c333d;border-radius:999px;
  padding:2px 10px;font-size:12px;color:#aab4c3}
.chip b{color:#fff;font-weight:600}
.deck{margin:0 0 34px}
.deck header{margin:0 0 12px}
.deck h2{font-size:16px;margin:0 0 2px}
.deck header p{margin:0;color:#8d97a6;font-size:12.5px}
.deck .note{color:#6d7684}
.grid{display:grid;gap:var(--gap);grid-template-columns:repeat(var(--cols,1),minmax(0,1fr))}
.page{margin:0}
.slide{position:relative;width:13.333in;height:7.5in;overflow:hidden;
  transform-origin:top left;border-radius:4px}
.el{position:absolute}
.tx{overflow:visible}
.ph{display:flex;align-items:center;justify-content:center;background:#d9dde3;
  color:#5b636e;font-size:11pt;border:1px dashed #9aa2ad}
figcaption{margin:6px 2px 0;font-size:12px;color:#7f8996}
figcaption b{color:#c9d2df;font-weight:600}
@media (max-width:1500px){:root{--gap:12px}}
"""

JS = """
(function(){
  const slides=[...document.querySelectorAll('.slide')];
  function fit(){
    const cols=getComputedStyle(document.documentElement).getPropertyValue('--cols').trim()||'1';
    const n=Math.max(1,parseInt(cols,10));
    const gap=parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--gap'))||18;
    const avail=(document.querySelector('.deck')?.clientWidth||window.innerWidth-56);
    const per=(avail-(n-1)*gap)/n;
    const s=per/(13.333*96);
    slides.forEach(el=>{el.style.transform='scale('+s+')';el.style.height=(7.5*96*s)+'px';});
  }
  window.setCols=function(n){document.documentElement.style.setProperty('--cols',n);
    document.querySelectorAll('.grid').forEach(g=>g.style.gridTemplateColumns='repeat('+n+',minmax(0,1fr))');
    fit();};
  window.addEventListener('resize',fit);
  document.documentElement.style.setProperty('--cols', window.__COLS__||1);
  fit();
})();
"""


def build_html(sections: list[str], head_meta: dict, cols: int = 1) -> str:
    chips = "".join(f'<span class="chip">{k} <b>{_esc(v)}</b></span>' for k, v in head_meta.items() if v)
    return f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>deck 预览 · HTML 版</title>
<style>{CSS}</style></head><body>
<div class="top">
  <h1>deck 预览（与 pptx 同一份排版计算）</h1>
  <p>坐标、字号、换行位置都是 render_deck.py 算的，HTML 只是换个后端显示 —— 不是另画一套。</p>
  <div class="meta">{chips}</div>
</div>
{"".join(sections)}
<script>window.__COLS__={cols};</script>
<script>{JS}</script>
</body></html>
"""


# ---------- 变体：清掉 meta 的样式字段，只留 design ----------


def _variant(deck: dict, design: str, palette: str | None) -> dict:
    d = json.loads(json.dumps(deck))
    meta = d.setdefault("meta", {})
    for k in ("kind", "vibe", "palette", "design"):
        meta.pop(k, None)
    meta["design"] = design
    if palette:
        meta["palette"] = palette
    for p in d.get("pages", []):
        p.pop("layout", None)
    return d


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="deck.json -> 单文件 HTML 预览（与 pptx 同源）")
    ap.add_argument("deck", help="deck.json")
    ap.add_argument("out", help="输出 .html")
    ap.add_argument("--designs", action="store_true", help="四套设计各取代表页并排")
    ap.add_argument("--palette", default=None, help="换配色（取 kind 名：report/proposal/launch/training/data）")
    ap.add_argument("--cols", type=int, default=1, help="每行放几页，默认 1")
    args = ap.parse_args(argv)

    deck = json.loads(Path(args.deck).read_text(encoding="utf-8-sig"))
    sections, meta_chips = [], {}

    if args.designs:
        picks = [k for k in R.DESIGN_KEYS]
        for key in picks:
            d = _variant(deck, key, args.palette)
            spec = collect(d, PREVIEW_TYPES)
            label = R.DESIGNS[key]["label"]
            sub = (
                f'design={key} · kind={spec["kind"]} · vibe={spec["vibe"]}'
                f' · accent=#{spec["palette_colors"]["accent"]}'
                + (f' · palette={args.palette}' if args.palette else " · palette=自带")
            )
            sections.append(section_html(f'{label}（{key}）', sub, spec, R.DESIGNS[key]["blurb"]))
        meta_chips = {"套数": f"{len(picks)} 套", "每套": "封面/章节/要点/卡片"}
    else:
        spec = collect(deck)
        sections.append(
            section_html(
                f'deck · {spec.get("design") or spec.get("kind")}',
                f'kind={spec["kind"]} · vibe={spec["vibe"]} · design={spec.get("design") or "-"}',
                spec,
            )
        )
        meta_chips = {"页数": len(spec["pages"]), "kind": spec["kind"], "vibe": spec["vibe"]}

    if args.palette:
        meta_chips["palette"] = args.palette

    html = build_html(sections, meta_chips, max(1, min(4, args.cols)))
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8")
    print(f"HTML 预览 -> {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
