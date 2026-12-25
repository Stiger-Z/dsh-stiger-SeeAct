# -*- coding: utf-8 -*-
"""给一份 HTML 主线的 deck 装配「PPT 页选区」审阅面。

它做五件事，都在 `<deck>\\_review\\` 里（最后一件在登记簿里）：
  1. 抄一份页面模板（`assets\\page-select.html`）；
  2. 写 `manifest.json` —— 页面靠它知道用哪份 layout、图在哪、画布多大；
  3. 写 `review-surface.json` —— 审阅面契约（宿主只认这份）；
  4. 预留 `feedback.json` / `draft.json` 的落点（宿主写，脚本不碰）；
  5. 把这份审阅面登记进见行的登记簿 —— 装过见行插件的人，输入框下方那颗
     「审阅 PPT」按钮就能看到它，点开就能指着一句话改。

    python make_review.py "<deck 目录>" [--title "…"] [--no-write]
    python make_review.py "<deck 目录>" --single-file   # 另存一份能单独发出去的审阅页（内嵌清单/版式/预览图；自动压到旧宿主也能上传）
    python make_review.py "<deck 目录>" --check   # 交付门：五件套 / 页数 / 预览图 / 登记，缺一即 exit 1

登记到哪里：`%LOCALAPPDATA%\\AiSeeAct\\review-decks\\<id>.json`（宿主半侧
`src\\review\\decks.mjs` 读同一处；`SEEACT_REVIEW_REGISTRY` 可改写，自测用）。
"""
import argparse
import base64
import hashlib
import io
import json
import os
import shutil
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
SKILL = HERE.parent
TEMPLATE = SKILL / "assets" / "page-select.html"
REVIEW_DIR = "_review"
SINGLE_FILE_NAME = "单文件审阅页.html"
BRIDGE_SLOT = "{{REVIEW_BRIDGE}}"

# 单文件版没有宿主时用的本地桥：优先读内嵌的 manifest / layout / 预览图；
# 提交时把意见存进 localStorage 并下载 feedback.json，人把这个文件发回去就行。
# 有宿主桥（从「选择文件…」传进来）时包一层：数据仍读内嵌的，写/唤醒仍走宿主。
SINGLE_SHIM = r"""
(function () {
  'use strict';
  var D = window.__REVIEW_SINGLE__ || {};
  var manifest = D.manifest || {};
  var layout = D.layout || {};
  var assets = D.assets || {};
  var manifestText = JSON.stringify(manifest);
  var layoutText = JSON.stringify(layout);
  var layoutKey = String(manifest.layout || '').replace(/\\/g, '/');
  var host = window.ReviewBridge || null;
  window.__REVIEW_LOCAL__ = host === null;
  function has(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }
  function norm(rel) { return String(rel == null ? '' : rel).replace(/\\/g, '/'); }
  function readText(rel) {
    var key = norm(rel);
    if (key === '_review/manifest.json') return Promise.resolve(manifestText);
    if (layoutKey !== '' && key === layoutKey) return Promise.resolve(layoutText);
    if (host && typeof host.readText === 'function') return host.readText(rel);
    return Promise.reject(new Error('单文件审阅页里没有这个文件：' + key));
  }
  function asset(rel, opts) {
    var key = norm(rel);
    if (has(assets, key)) return Promise.resolve(assets[key]);
    if (host && typeof host.asset === 'function') return Promise.resolve(host.asset(rel, opts));
    return Promise.resolve('');
  }
  function read(rel) {
    var key = norm(rel);
    if (has(assets, key)) {
      return fetch(assets[key]).then(function (res) { return res.arrayBuffer(); });
    }
    if (host && typeof host.read === 'function') return host.read(rel);
    return Promise.reject(new Error('单文件审阅页里没有这个文件：' + key));
  }
  function download(name, text) {
    try {
      var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    } catch (error) {
      /* 浏览器不让下载时，意见还留在 localStorage，别丢 */
    }
  }
  function writeLocal(payload) {
    var out = {};
    var key;
    for (key in payload || {}) {
      if (has(payload, key)) out[key] = payload[key];
    }
    out.sourceAbs = manifest.sourceAbs || '';
    out.deck = D.deck || '';
    out.receivedAt = new Date().toISOString();
    var text = JSON.stringify(out, null, 2) + '\n';
    try { window.localStorage.setItem('seeact-review-feedback', text); } catch (error) { /* 忽略 */ }
    download('feedback.json', text);
    return Promise.resolve({ ok: true, state: 'local', path: 'feedback.json', bytes: text.length });
  }
  var bridge = {
    VERSION: 'single-file',
    deckId: 'single-file:' + String(manifest.title || 'deck'),
    connect: function () { return Promise.resolve(bridge); },
    readText: readText,
    read: read,
    asset: asset,
    write: function (payload) {
      if (host && typeof host.write === 'function') return host.write(payload);
      return writeLocal(payload);
    },
    draft: function (payload) {
      if (host && typeof host.draft === 'function') return host.draft(payload);
      try { window.localStorage.setItem('seeact-review-draft', JSON.stringify(payload || {})); } catch (error) { /* 忽略 */ }
      return Promise.resolve({ ok: true });
    },
    wake: function (opts) {
      if (host && typeof host.wake === 'function') return host.wake(opts);
      return Promise.resolve({ ok: true, state: 'file-only' });
    },
    command: function () {
      if (host && typeof host.command === 'function') return host.command();
      return Promise.reject(new Error('单文件审阅页不接受外部命令'));
    },
    upload: function () {
      if (host && typeof host.upload === 'function') return host.upload();
      return Promise.reject(new Error('单文件审阅页不接受上传'));
    },
    on: function () {
      if (host && typeof host.on === 'function') return host.on.apply(host, arguments);
      return function () {};
    },
  };
  window.ReviewBridge = bridge;
})();
"""

# 本地桥落盘在浏览器里时，提示语不能再说「回到对话里说一声」（对方可能没有 DSH）。
LOCAL_WAKE_HINT_OLD = "if (st === 'file-only') return '已落盘，回到对话里说一声「按意见改」';"
LOCAL_WAKE_HINT_NEW = (
    "if (st === 'file-only') return window.__REVIEW_LOCAL__ "
    "? '已存好 feedback.json，请把这个文件发回给改稿的人' "
    ": '已落盘，回到对话里说一声「按意见改」';"
)

MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}

# 「选择文件…」收的是 JSON `{name, html}`。还没重启的旧宿主实例仍按 1 MiB 判请求体；
# 直接内嵌原图时几十页的 deck 有 5 MB+，会被拒。这里以旧上限为目标，逐档压预览图（WebP）。
SINGLE_UPLOAD_BODY_LIMIT = 1024 * 1024
SINGLE_BODY_MARGIN = 8 * 1024
SINGLE_IMAGE_LADDER = (
    (1280, 80), (1280, 70), (1280, 60), (1200, 60), (1152, 60),
    (1024, 65), (1024, 55), (1024, 50), (1024, 45),
    (960, 50), (960, 45), (900, 45), (900, 40),
    (800, 45), (800, 40), (720, 45), (720, 40),
    (640, 45), (640, 40), (560, 40),
)

IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp"}
# 页号图的名字：01.png / 1.png / slide-1.png / page-1.png
IMAGE_DIRS = ("预览", "preview", "shots", "shots-spec", "shots-free")


def registry_dir() -> Path:
    """与 `src\\review\\decks.mjs` 的 registryDir() 同一口径。"""
    override = os.environ.get("SEEACT_REVIEW_REGISTRY", "").strip()
    if override:
        return Path(override).resolve()
    local = os.environ.get("LOCALAPPDATA", "").strip()
    if local:
        return Path(local) / "AiSeeAct" / "review-decks"
    home = os.environ.get("USERPROFILE") or os.environ.get("HOME") or "."
    return Path(home) / "AppData" / "Local" / "AiSeeAct" / "review-decks"


def deck_id(surface: Path) -> str:
    """稳定 id：路径（统一反斜杠、小写）的 sha1 前 16 位 —— 与宿主的 deckId() 一致。"""
    text = str(surface).replace("\\", "/").lower()
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:16]


def register(surface: Path, deck: Path, title: str, pages: int) -> Path:
    """把这份审阅面写进登记簿；返回登记文件路径（写不进去会抛，由调用方说清）。"""
    target = registry_dir()
    target.mkdir(parents=True, exist_ok=True)
    entry = {
        "surface": str(surface),
        "deck": str(deck),
        "title": title,
        "pages": pages,
        "at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    file = target / (deck_id(surface) + ".json")
    file.write_text(json.dumps(entry, ensure_ascii=False, indent=2), encoding="utf-8")
    return file


def pick_layout(deck: Path):
    """优先 html2pptx 写的 `<名>.layout.json`（单位 CSS px），其次 预览\\layout.json。"""
    cands = [p for p in deck.glob("*.layout.json") if p.is_file()]
    if cands:
        cands.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        return cands[0], "html2pptx"
    for name in ("预览", "preview"):
        p = deck / name / "layout.json"
        if p.is_file():
            return p, "preview"
    return None, None


def canvas_of(layout_path: Path, fmt: str):
    """画布尺寸：html2pptx 的 layout 自带 w/h；预览那份按 PowerPoint 16:9 = 960×540 pt。"""
    try:
        data = json.loads(layout_path.read_text(encoding="utf-8"))
    except Exception:
        return (1280, 720), None
    if fmt == "html2pptx":
        pages = data.get("pages") or []
        if pages:
            return (int(pages[0].get("w") or 1280), int(pages[0].get("h") or 720)), len(pages)
        return (1280, 720), 0
    slides = data.get("slides") or []
    return (960, 540), len(slides)


def deck_title(deck: Path) -> str:
    """清单里显示的名字：优先取 deck 里那份 .pptx 的文件名（人看得懂），没有才用目录名。"""
    hits = sorted(deck.glob("*.pptx")) if deck.is_dir() else []
    return hits[0].stem if hits else deck.name


def find_images(deck: Path, count: int):
    """每页一张图：先找 `preview\\01.png` / `预览\\01.png` / `shots-*\\01.png`，再往下找一层
    （真稿常见 `preview\\wps\\01.png`、`preview\\shots\\deck\\01.png`），最后找目录根。"""
    found = {}
    dirs = []
    for name in IMAGE_DIRS:
        d = deck / name
        if d.is_dir():
            dirs.append(d)
    # shots-* 这类带后缀的目录也收
    for child in sorted(deck.iterdir()) if deck.is_dir() else []:
        if child.is_dir() and child.name.lower().startswith("shots"):
            if child not in dirs:
                dirs.append(child)
    # 再往下收一层：`preview\wps` / `preview\shots\deck` 这种才是真出图的地方（2026-12-09 实测：
    # 只收顶层时 ppt-agent-intro 的 8 张图一张都没找到，页面渲染出来是空的）。
    for base in list(dirs):
        for child in sorted(base.iterdir()):
            if child.is_dir() and child not in dirs and not child.name.startswith("."):
                dirs.append(child)
    dirs.append(deck)
    for page in range(1, count + 1):
        for d in dirs:
            hit = None
            for pattern in (f"{page:02d}", f"{page}", f"slide-{page}", f"page-{page}", f"{page:03d}"):
                for ext in IMAGE_EXT:
                    cand = d / (pattern + ext)
                    if cand.is_file():
                        hit = cand
                        break
                if hit:
                    break
            if hit:
                found[page] = hit.relative_to(deck).as_posix()
                break
    return found


def find_source(deck: Path, layout_path: Path):
    """源稿：跟 layout 同名的 .html；否则目录里唯一那份 html；再不行给空。"""
    stem = layout_path.name[: -len(".layout.json")] if layout_path.name.endswith(".layout.json") else layout_path.stem
    same = deck / (stem + ".html")
    if same.is_file():
        return same.relative_to(deck).as_posix()
    htmls = sorted(p for p in deck.glob("*.html") if p.is_file() and not p.name.startswith("_"))
    if len(htmls) == 1:
        return htmls[0].relative_to(deck).as_posix()
    return htmls[0].relative_to(deck).as_posix() if htmls else ""


def build_review(deck, title: str = "", register_surface: bool = True, dry_run: bool = False) -> dict:
    """写审阅面（模板 + manifest + 契约 + 空 feedback/draft）并登记；返回摘要。

    不读 sys.argv —— html2pptx.py --review 与命令行都调这一份，口径不会分叉。
    """
    deck = Path(deck).resolve()
    if not deck.is_dir():
        raise RuntimeError(f"不是目录：{deck}")
    layout_path, fmt = pick_layout(deck)
    if not layout_path:
        raise RuntimeError(f"{deck} 里找不到 *.layout.json（先跑 html2pptx.py --keep-json）")

    (width, height), count = canvas_of(layout_path, fmt)
    images = find_images(deck, count or 0)
    if not count:
        count = len(images)

    review = deck / REVIEW_DIR
    title = title or deck_title(deck)
    source_rel = find_source(deck, layout_path)
    manifest = {
        "title": title,
        "source": source_rel,
        # 绝对路径给模型看（页面上的清单要写清"改哪个文件"），相对路径给它自己读
        "sourceAbs": str(deck / source_rel) if source_rel else "",
        "layout": layout_path.relative_to(deck).as_posix(),
        "layoutAbs": str(layout_path),
        "format": fmt,
        "width": width,
        "height": height,
        "stamp": int(layout_path.stat().st_mtime),
        "pages": [{"page": i, "image": images.get(i, "")} for i in range(1, count + 1)],
    }

    surface = {
        "contract_version": "review-surface/2.0.0",
        "id": "ppt/page-select",
        "title": f"PPT 页选区 · {title}",
        "description": "在页面上点一个框，写下要改成什么；提交后模型只改这几处。",
        "project_root": "..",
        "dir": "..",
        # entry 相对 dir；dir 是 deck 目录，页面放在 _review\ 里，才能直接读 deck.layout.json 和预览图。
        # feedback / draft / watch 都相对 **surface 文件自己**（就在 _review\ 里），所以不再带 `_review\` 前缀 ——
        # 带了会落成 `_review\_review\feedback.json`（契约里 dir 与 feedback 的基准不是同一个）。
        "entry": f"{REVIEW_DIR}/index.html",
        "feedback": "feedback.json",
        "draft": "draft.json",
        "wake": {
            "mode": "steer",
            "text": (
                "【PPT 页选区】人点了「提交」，清单在 "
                f"{REVIEW_DIR}\\feedback.json（提交时已落盘，读这个文件就行）。"
                "只改清单上这几处，其余不动；改完重新编译，并用 diff_layout.py 证明只有这几处变了。"
            ),
        },
        "watch": ["manifest.json"],
        "capabilities": ["draft"],
    }

    summary = {
        "deck": str(deck),
        "review_dir": str(review),
        "layout": manifest["layout"],
        "format": fmt,
        "canvas": f"{width}x{height}",
        "pages": count,
        "images": sum(1 for i in range(1, count + 1) if images.get(i)),
        "source": manifest["source"],
        "surface": str(review / "review-surface.json"),
    }

    if dry_run:
        return summary

    if not TEMPLATE.is_file():
        raise RuntimeError(f"模板不在了：{TEMPLATE}")
    review.mkdir(exist_ok=True)
    shutil.copyfile(TEMPLATE, review / "index.html")
    (review / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    (review / "review-surface.json").write_text(json.dumps(surface, ensure_ascii=False, indent=2), encoding="utf-8")
    for name in ("feedback.json", "draft.json"):
        target = review / name
        if not target.exists():
            target.write_text("{}", encoding="utf-8")
    if register_surface:
        try:
            summary["registered"] = str(register(review / "review-surface.json", deck, title, count))
        except Exception as error:  # noqa: BLE001 —— 登记失败要说清，但不能把审阅面判成没写成
            summary["registered"] = None
            summary["register_error"] = f"{type(error).__name__}: {error}"
            print(f"警告：审阅面写好了，但登记进「审阅 PPT」清单失败：{summary['register_error']}", file=sys.stderr)
    summary["wrote_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    return summary


def check_review(deck) -> dict:
    """交付门：审阅面五件套在不在、页数对不对、登记登记了没有。返回 {ok, problems, ...}。"""
    deck = Path(deck).resolve()
    problems = []
    review = deck / REVIEW_DIR
    if not deck.is_dir():
        return {"ok": False, "deck": str(deck), "problems": [f"不是目录：{deck}"]}
    for name in ("index.html", "manifest.json", "review-surface.json", "feedback.json", "draft.json"):
        if not (review / name).is_file():
            problems.append(f"缺 {REVIEW_DIR}/{name}")
    layout_path, fmt = pick_layout(deck)
    if not layout_path:
        problems.append("找不到 *.layout.json（没有 layout 就做不了审阅面）")
        count = 0
    else:
        _, count = canvas_of(layout_path, fmt)
    manifest = None
    try:
        manifest = json.loads((review / "manifest.json").read_text(encoding="utf-8"))
    except Exception:
        if (review / "manifest.json").is_file():
            problems.append("manifest.json 读不出来")
    if isinstance(manifest, dict):
        pages = manifest.get("pages") or []
        if count and len(pages) != count:
            problems.append(f"manifest 有 {len(pages)} 页，layout 有 {count} 页（审阅面过期，重跑 make_review.py）")
        missing = [p.get("page") for p in pages if isinstance(p, dict) and not p.get("image")]
        if missing:
            problems.append(f"有 {len(missing)} 页没有预览图（先导出 预览\\01.png…，再重跑 make_review.py）")
    surface_file = review / "review-surface.json"
    surface = None
    try:
        surface = json.loads(surface_file.read_text(encoding="utf-8"))
    except Exception:
        if surface_file.is_file():
            problems.append("review-surface.json 读不出来")
    if isinstance(surface, dict):
        title = str(surface.get("title") or "")
        if not title.startswith("PPT 页选区"):
            problems.append(f"surface 标题不像审阅面：{title}")
        reg = registry_dir() / (deck_id(surface_file) + ".json")
        if not reg.is_file():
            problems.append(f"没登记进「审阅 PPT」清单（缺 {reg}）")
    return {"ok": not problems, "deck": str(deck), "problems": problems, "pages": count, "surface": str(surface_file)}


def inline_json(value) -> str:
    """一段能直接塞进 <script> 的 JSON：转义 < > & 与行分隔符，防止提前闭合脚本。"""
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    for char, escape in (("<", "\\u003c"), (">", "\\u003e"), ("&", "\\u0026"), ("\u2028", "\\u2028"), ("\u2029", "\\u2029")):
        text = text.replace(char, escape)
    return text


def trim_layout(layout):
    """只留审阅页真正会读的字段：每页的文本框文字 + 坐标尺寸。

    页面模板（assets\\page-select.html 的 pageBoxes）只读这些；ppt 预览版 layout 里的
    expected_lines / shape_* 之类字段对选区没用，却占了大部分字节。
    """
    if isinstance(layout, dict) and isinstance(layout.get("slides"), list):
        slides = []
        for slide in layout["slides"]:
            if not isinstance(slide, dict):
                continue
            boxes = []
            for box in slide.get("boxes") or []:
                if not isinstance(box, dict):
                    continue
                boxes.append({
                    "text": str(box.get("text") or ""),
                    "left": box.get("left", 0),
                    "top": box.get("top", 0),
                    "width": box.get("width", 0),
                    "height": box.get("height", 0),
                })
            slides.append({"page": slide.get("page"), "boxes": boxes})
        return {"slides": slides}
    if isinstance(layout, dict) and isinstance(layout.get("pages"), list):
        pages = []
        for page in layout["pages"]:
            items = []
            for item in (page.get("items") if isinstance(page, dict) else None) or []:
                if not isinstance(item, dict) or item.get("k") != "text":
                    continue
                parts = []
                for run in item.get("runs") if isinstance(item.get("runs"), list) else []:
                    if isinstance(run, dict):
                        parts.append("\n" if run.get("br") else str(run.get("t") or ""))
                text = " ".join("".join(parts).split())
                if not text:
                    continue
                items.append({
                    "k": "text",
                    "x": item.get("x", 0),
                    "y": item.get("y", 0),
                    "w": item.get("w", 0),
                    "h": item.get("h", 0),
                    "runs": [{"t": text}],
                })
            pages.append({"items": items})
        return {"pages": pages}
    return layout


def pack_preview_image(path: Path, width, quality):
    """按给定档位压一张预览图，返回 (bytes, mime)。width=None 用原图；Pillow 不可用 / 压失败也退回原图。"""
    raw = path.read_bytes()
    mime = MIME.get(path.suffix.lower(), "application/octet-stream")
    if width is None:
        return raw, mime
    try:
        from PIL import Image
        with Image.open(path) as image:
            frame = image.convert("RGB")
            if frame.width > width:
                frame = frame.resize((width, max(1, round(frame.height * width / frame.width))), Image.LANCZOS)
            buffer = io.BytesIO()
            frame.save(buffer, "WEBP", quality=quality, method=4)
            return buffer.getvalue(), "image/webp"
    except Exception:
        return raw, mime


def export_single_file(deck, title: str = "") -> dict:
    """把刚写好的审阅面打成一份单独的 HTML：manifest / layout / 每页预览图全部内嵌。

    不依赖宿主文件服务器：别人用浏览器双击就能看、能点框写意见、提交后下载 feedback.json；
    在见行里用「选择文件…」选它时，宿主注入的桥会被本地桥包一层，提交仍落在上传目录的 feedback.json。
    整份「请求体」尽量压到旧宿主 1 MiB 上限内：layout 去掉页面不读的字段，预览图按档位转 WebP。
    """
    deck = Path(deck).resolve()
    review = deck / REVIEW_DIR
    manifest_file = review / "manifest.json"
    if not manifest_file.is_file():
        raise RuntimeError(f"没有审阅面可打包：{manifest_file}（先跑 make_review.py）")
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    layout_rel = str(manifest.get("layout") or "")
    layout_path = deck / layout_rel if layout_rel else None
    if layout_path is None or not layout_path.is_file():
        raise RuntimeError(f"manifest 里的 layout 不存在：{layout_rel}")
    layout = json.loads(layout_path.read_text(encoding="utf-8"))
    layout = trim_layout(layout)
    pages = manifest.get("pages") or []
    sources = []
    for page in pages:
        rel = page.get("image") if isinstance(page, dict) else ""
        if not rel:
            continue
        path = deck / rel
        if not path.is_file():
            continue
        sources.append((rel, path))
    template = TEMPLATE.read_text(encoding="utf-8")
    if BRIDGE_SLOT not in template:
        raise RuntimeError("页面模板缺注入点 {{REVIEW_BRIDGE}}，没法生成单文件版")
    budget = SINGLE_UPLOAD_BODY_LIMIT - SINGLE_BODY_MARGIN

    def build(width, quality):
        assets = {}
        for rel, path in sources:
            raw, mime = pack_preview_image(path, width, quality)
            assets[rel] = "data:" + mime + ";base64," + base64.b64encode(raw).decode("ascii")
        data = {"manifest": manifest, "layout": layout, "assets": assets, "deck": str(deck)}
        block = (
            "<script>\nwindow.__REVIEW_SINGLE__ = " + inline_json(data) + ";\n</script>\n"
            "<script>\n" + SINGLE_SHIM + "\n</script>"
        )
        html = template.replace(BRIDGE_SLOT, block).replace(LOCAL_WAKE_HINT_OLD, LOCAL_WAKE_HINT_NEW)
        # 宿主看到的是 JSON.stringify({ name, html }) 之后的请求体；按它的真实字节数判上限。
        body = json.dumps({"name": SINGLE_FILE_NAME, "html": html}, ensure_ascii=False, separators=(",", ":"))
        return html, len(body.encode("utf-8"))

    # 从中间档起步：装得下就往更清晰的档位试，装不下就往更小的档位走。
    # 档位按体积从大到小排（原图 → 大图高质 → 小图低质），通常试 2–3 档就停。
    ladder = [(None, None)] + list(SINGLE_IMAGE_LADDER)
    start = ladder.index((1024, 55))
    chosen = None
    first_html, first_bytes = build(*ladder[start])
    chosen = (first_html, first_bytes, *ladder[start])
    if first_bytes <= budget:
        for index in range(start - 1, -1, -1):
            html, body_bytes = build(*ladder[index])
            if body_bytes > budget:
                break
            chosen = (html, body_bytes, *ladder[index])
    else:
        for index in range(start + 1, len(ladder)):
            html, body_bytes = build(*ladder[index])
            chosen = (html, body_bytes, *ladder[index])
            if body_bytes <= budget:
                break
    html, body_bytes, width, quality = chosen
    target = review / SINGLE_FILE_NAME
    target.write_text(html, encoding="utf-8")
    return {
        "single_file": str(target),
        "bytes": target.stat().st_size,
        "request_bytes": body_bytes,
        "request_limit": SINGLE_UPLOAD_BODY_LIMIT,
        "fits_old_host": body_bytes <= SINGLE_UPLOAD_BODY_LIMIT,
        "pages": len(pages),
        "images": len(sources),
        "image": "原图" if width is None else f"WebP {width}px q{quality}",
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("deck", help="deck 目录（含 *.layout.json）")
    ap.add_argument("--title", default="", help="面名里显示的项目名，默认用目录名")
    ap.add_argument("--no-write", action="store_true", help="只看会写什么，不落盘")
    ap.add_argument("--no-register", action="store_true", help="只写审阅面，不登记进「审阅 PPT」清单")
    ap.add_argument("--single-file", action="store_true", help="另存一份单文件审阅页（内嵌清单/版式/预览图，可单独发给别人）")
    ap.add_argument("--check", action="store_true", help="只检查审阅面与登记在不在（交付门），不写盘")
    args = ap.parse_args()

    if args.check:
        result = check_review(args.deck)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        if not result["ok"]:
            sys.exit(1)
        return

    try:
        summary = build_review(args.deck, args.title, not args.no_register, args.no_write)
        if args.single_file and not args.no_write:
            summary.update(export_single_file(args.deck, args.title))
    except RuntimeError as error:
        sys.exit(str(error))
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
