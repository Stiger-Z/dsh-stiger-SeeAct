/**
 * PPT 页选区 / 缩略图 / 原生选文件（2026-12-28 从 `src\server\ui-server.mjs` 拆出，行为逐字不变）。
 * 全部只读：这些路由只会把 deck 里的固定文件读给页面看，没有写接口。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { json, readJson } from './http.mjs';

/* ---------------- PPT 页选区与动画时间轴（2026-12-07 · P2，只读） ----------------
 * `/ppt` 技能把一版 PPT 写成 `<项目>\deck.json`，`render_deck.py` 再产出 `.pptx` + `.render.json`，
 * `preview.ps1` 产出 `预览\NN.png` + `预览\layout.json`。界面这边只做「指着说」：
 * 列出页缩略图、按行列出这一页的文字、把每一族的动画画成时间轴。
 *
 * 边界（这三条路由都会把本地文件读给页面看）：
 *   · 目录先 realpath，再拒绝 `..`、盘符根目录与系统目录；读的永远是固定文件名；
 *   · deck / render / layout 都限大小，坏 JSON 只降级成一句原因，不把原始异常抛给人；
 *   · 图片只发 `<项目>\预览\` 里按页号命中的那一张，后缀白名单，`no-store` 不进缓存。
 * 这里**没有写接口**：要改动画由人提一句，agent 改 deck.json 再重跑 render（2026-12-07 用户定）。
 */
const PPT_JSON_MAX = 8 * 1024 * 1024;
const PPT_BOX_MAX = 60;
const PPT_IMAGE_RE = /\.(png|jpe?g|webp)$/i;

function pptSystemRoots() {
  const raw = [
    process.env.SystemRoot,
    process.env.windir,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramData,
    'C:\\$Recycle.Bin',
    'C:\\System Volume Information',
    'C:\\Recovery',
    'C:\\PerfLogs',
  ].filter(Boolean);
  const roots = [];
  for (const item of raw) {
    let real;
    try { real = resolve(item).toLowerCase().replace(/[\\/]+$/, ''); } catch { continue; }
    // 盘符根不能整条拉黑（否则 C: 上的项目全读不了）；盘符根由 pptLooksRoot 单独拦。
    if (/^[a-z]:$/.test(real)) continue;
    if (!roots.includes(real)) roots.push(real);
  }
  return roots;
}

function pptLooksRoot(real) {
  return /^[a-zA-Z]:[\\/]?$/.test(String(real || ''));
}

function pptResolveDir(raw, opts) {
  const allowRoot = Boolean(opts && opts.allowRoot);
  const dir = String(raw == null ? '' : raw).trim().replace(/^"(.*)"$/, '$1');
  if (!dir) return { ok: false, code: 'NO_DIR', error: '先选一个 PPT 项目目录（含 deck.json 或 .layout.json）' };
  if (!isAbsolute(dir)) return { ok: false, code: 'RELATIVE', error: '要填绝对路径，例如 D:\\资料\\某项目' };
  if (/(^|[\\/])\.\.([\\/]|$)/.test(dir)) return { ok: false, code: 'DOTDOT', error: '路径里不能有 ..' };
  let real;
  try { real = realpathSync(dir); } catch { return { ok: false, code: 'NOT_FOUND', error: '这个目录不存在，检查路径' }; }
  let stat;
  try { stat = statSync(real); } catch { return { ok: false, code: 'NOT_FOUND', error: '这个目录读不到（权限或已移除）' }; }
  if (!stat.isDirectory()) return { ok: false, code: 'NOT_DIR', error: '这个路径不是目录' };
  if (!allowRoot && pptLooksRoot(real)) return { ok: false, code: 'ROOT', error: '别选盘符根目录，选放 deck.json / .layout.json 的那一层' };
  const lower = real.toLowerCase().replace(/[\\/]+$/, '');
  for (const root of pptSystemRoots()) {
    if (lower === root || lower.startsWith(root + sep)) {
      return { ok: false, code: 'SYSTEM', error: '系统目录不读，选项目目录' };
    }
  }
  return { ok: true, dir: real };
}

/** 从 dir 往上找第一层带 deck.json 或 *.layout.json 的目录（最多 5 层）；找不到返回 null。 */
function pptWalkToDeck(dir) {
  let cur = dir;
  for (let i = 0; i < 5; i += 1) {
    try {
      if (statSync(join(cur, 'deck.json')).isFile()) return cur;
    } catch {
      return null;
    }
    if (pptFindHtmlLayout(cur)) return cur;
    const up = dirname(cur);
    if (!up || up === cur) return null;
    cur = up;
  }
  return null;
}

/** HTML 路线的项目目录里，`html2pptx.py --keep-json` 会写一份 `<名>.layout.json`（单位 CSS px）。
 *  有两份以上时取 mtime 最新的那一份 —— 跟「最近改过的那份 HTML」是同一轮。 */
function pptFindHtmlLayout(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  const found = [];
  for (const name of names) {
    if (!/\.layout\.json$/i.test(name)) continue;
    const full = join(dir, name);
    try { if (statSync(full).isFile()) found.push(full); } catch { /* 跳过读不到的 */ }
  }
  if (!found.length) return null;
  found.sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
  });
  return found[0];
}
function pptSubdir(dir, names) {
  let entries;
  try { entries = readdirSync(dir); } catch { return null; }
  for (const want of names) {
    const hit = entries.find((name) => name.toLowerCase() === want.toLowerCase());
    if (!hit) continue;
    const full = join(dir, hit);
    try { if (statSync(full).isDirectory()) return full; } catch { /* 换下一个候选 */ }
  }
  return null;
}

function pptPreviewDir(dir) {
  // `shots` 是 HTML 主线出样品时的目录名。带后缀的（shots-spec / shots-free）故意不认 ——
  // 一个 deck 有两个方向时，按名字猜不出哪一份配它，会配错图。要面板认，就导出到 `预览\`（见 SKILL.md §3.7）。
  return (
    pptSubdir(dir, ['预览', 'preview', 'shots']) ||
    pptSubdir(join(dir, 'out'), ['预览', 'preview', 'shots'])
  );
}

function pptFindRender(dir) {
  const found = [];
  for (const sub of ['', 'out']) {
    const where = sub ? join(dir, sub) : dir;
    let names;
    try { names = readdirSync(where); } catch { continue; }
    for (const name of names) {
      if (!/\.render\.json$/i.test(name) && !/^render\.json$/i.test(name)) continue;
      const full = join(where, name);
      try { if (statSync(full).isFile()) found.push(full); } catch { /* 跳过读不到的那份 */ }
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
  });
  return found[0];
}

/** 读一份 JSON，限大小；失败只回一句原因，不把 Node 的原始异常扔给人。 */
function pptReadJson(file) {
  if (!file) return { ok: false, error: '没有这个文件' };
  let size = 0;
  try { size = statSync(file).size; } catch { return { ok: false, error: '这个文件不在了' }; }
  if (size > PPT_JSON_MAX) {
    return { ok: false, error: `文件太大（${Math.round(size / 1024)} KB），只读 8 MB 以内的` };
  }
  let text;
  try {
    const buf = readFileSync(file);
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) text = buf.toString('utf16le').replace(/^\uFEFF/, '');
    else if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
      const swapped = Buffer.from(buf);
      swapped.swap16();
      text = swapped.toString('utf16le').replace(/^\uFEFF/, '');
    } else text = buf.toString('utf8').replace(/^\uFEFF/, '');
  } catch { return { ok: false, error: '这个文件读不到（权限或已移除）' }; }
  try { return { ok: true, data: JSON.parse(text) }; } catch { return { ok: false, error: '不是合法 JSON，先修好再打开' }; }
}

/** 预览图的页号 → 文件名。兼容 `01.png` / `1.png` / `slide-1.png` / `page-1.png`。 */
function pptImageMap(previewDir) {
  const map = new Map();
  if (!previewDir) return map;
  let names;
  try { names = readdirSync(previewDir); } catch { return map; }
  const patterns = [
    /^slide[-_ ]?0*(\d+)\.(png|jpe?g|webp)$/i,
    /^page[-_ ]?0*(\d+)\.(png|jpe?g|webp)$/i,
    /^0*(\d+)\.(png|jpe?g|webp)$/i,
  ];
  for (const name of names) {
    if (!PPT_IMAGE_RE.test(name)) continue;
    let page = 0;
    for (const re of patterns) {
      const m = re.exec(name);
      if (m) { page = Number(m[1]); break; }
    }
    if (!Number.isInteger(page) || page < 1) continue;
    const cur = map.get(page);
    if (!cur || (/\.png$/i.test(name) && !/\.png$/i.test(cur))) map.set(page, name);
  }
  return map;
}

const PPT_FIELD_LABELS = {
  kicker: '眉题', meta_top: '页顶', number: '编号', title: '标题', subtitle: '副题',
  lead: '导语', brand: '品牌', meta: '页脚', callout: '提示条', note: '备注',
  quote: '引文', source: '出处', caption: '图注', label: '标签', value: '数值', unit: '单位',
};

/** deck.json 的一页 → 按行拆开的可引用段。render.json 没有元素坐标，这是默认退路。 */
function pptPageBlocks(page) {
  const out = [];
  const push = (label, value) => {
    const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (!text) return;
    out.push({ label, text: text.length > 220 ? `${text.slice(0, 217)}…` : text });
  };
  if (!page || typeof page !== 'object') return out;
  for (const key of ['kicker', 'meta_top', 'number', 'title', 'subtitle', 'lead']) {
    push(PPT_FIELD_LABELS[key], page[key]);
  }
  if (Array.isArray(page.bullets)) page.bullets.forEach((v) => push('要点', v));
  if (Array.isArray(page.items)) page.items.forEach((v) => push('条目', v));
  if (Array.isArray(page.cards)) {
    page.cards.forEach((card) => {
      if (!card || typeof card !== 'object') { push('卡片', card); return; }
      const head = [card.label, card.title].filter(Boolean).join(' · ');
      push('卡片', card.body ? `${head}：${card.body}` : (head || card.body));
    });
  }
  if (Array.isArray(page.metrics)) {
    page.metrics.forEach((m) => {
      if (!m || typeof m !== 'object') { push('数字', m); return; }
      push('数字', [`${m.value == null ? '' : m.value}${m.unit == null ? '' : m.unit}`, m.label, m.note]
        .filter(Boolean).join(' · '));
    });
  }
  if (Array.isArray(page.steps)) {
    page.steps.forEach((s) => {
      if (!s || typeof s !== 'object') { push('步骤', s); return; }
      push('步骤', s.body ? `${s.title}：${s.body}` : s.title);
    });
  }
  if (Array.isArray(page.columns) && Array.isArray(page.rows)) {
    page.rows.forEach((row) => push('表格', (Array.isArray(row) ? row : [row]).filter(Boolean).join(' · ')));
  }
  for (const side of ['left', 'right']) {
    const obj = page[side];
    if (!obj || typeof obj !== 'object') continue;
    const head = obj.head || (side === 'left' ? '左栏' : '右栏');
    const items = Array.isArray(obj.items) ? obj.items.filter(Boolean) : [];
    push('对比', items.length ? `${head}：${items.join(' / ')}` : head);
  }
  if (page.quote || page.source) push('引文', [page.quote, page.source].filter(Boolean).join(' —— '));
  push('图注', page.caption);
  push('提示条', page.callout);
  push('备注', page.note);
  push('品牌', page.brand);
  push('页脚', page.meta);
  const seen = new Set();
  return out.filter((item) => {
    const key = item.label + '\u0000' + item.text;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function pptAnimSpec(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  const targets = Array.isArray(spec.targets)
    ? spec.targets.filter((n) => Number.isInteger(n))
    : (spec.targets === 'text' ? 'text' : 'all');
  return {
    duration: num(spec.duration, 500),
    delay: num(spec.delay, 0),
    stagger: num(spec.stagger, 150),
    targets,
  };
}

function pptDeckPayload(data) {
  const meta = data && typeof data.meta === 'object' && data.meta ? data.meta : {};
  const pages = data && Array.isArray(data.pages) ? data.pages : [];
  return {
    title: String(meta.title || ''),
    pageCount: pages.length,
    pages: pages.map((page, i) => {
      const anim = page && typeof page.animations === 'object' && page.animations ? page.animations : null;
      return {
        index: i + 1,
        type: String((page && page.type) || ''),
        title: String((page && (page.title || page.quote)) || ''),
        blocks: pptPageBlocks(page),
        animations: anim ? { enter: pptAnimSpec(anim.enter), exit: pptAnimSpec(anim.exit) } : null,
      };
    }),
  };
}

function pptRenderPayload(data) {
  if (!data || typeof data !== 'object') return null;
  const pages = Array.isArray(data.pages) ? data.pages : [];
  return {
    style: String(data.style || ''),
    ok: data.ok !== false,
    pages: pages.map((page, i) => ({
      index: Number(page && page.index) || i + 1,
      type: String((page && page.type) || ''),
      title: String((page && page.title) || ''),
      animations: Number.isFinite(Number(page && page.animations)) ? Number(page.animations) : -1,
      overflow: Boolean(page && page.overflow),
    })),
  };
}

function pptLayoutPayload(data) {
  if (!data || typeof data !== 'object') return null;
  const slides = Array.isArray(data.slides) ? data.slides : [];
  return {
    engine: String(data.engine || ''),
    available: data.available !== false,
    issues: (Array.isArray(data.issues) ? data.issues : []).slice(0, 20).map((issue) => ({
      page: Number(issue && issue.page) || 0,
      kind: String((issue && issue.kind) || ''),
      text: String((issue && issue.text) || '').slice(0, 120),
      detail: String((issue && issue.detail) || '').slice(0, 200),
    })),
    slides: slides.map((slide) => {
      const boxes = Array.isArray(slide && slide.boxes) ? slide.boxes : [];
      return {
        page: Number(slide && slide.page) || 0,
        animations: Number.isFinite(Number(slide && slide.animations)) ? Number(slide.animations) : -1,
        boxes: boxes
          .filter((box) => box && String(box.text || '').trim())
          .slice(0, PPT_BOX_MAX)
          .map((box) => ({
            text: String(box.text || '').replace(/\s+/g, ' ').trim().slice(0, 160),
            left: Number(box.shape_left) || 0,
            top: Number(box.shape_top) || 0,
            width: Number(box.shape_width) || 0,
            height: Number(box.shape_height) || 0,
          })),
      };
    }),
  };
}

/** html2pptx 的 layout.json（`{pages:[{w,h,items:[{k,x,y,w,h,runs,lh}]}]}`，单位 CSS px）
 *  → 面板用的 `{deck, layout}`。
 *
 *  为什么要转：页面按 **960×540 pt** 贴框（`b.left / 960 * 100`），而 html2pptx 画布是 1280×720 px。
 *  1pt = 1.333px ⇒ 1280 × 0.75 = 960、720 × 0.75 = 540，所以这里只做 px → pt，前端一行都不用改。
 *  `items` 里只取 `k === 'text'`：矩形和线没有文字，点它也没法「指着说改这句」。 */
function pptHtmlLayoutPayload(data) {
  if (!data || typeof data !== 'object') return null;
  const pages = Array.isArray(data.pages) ? data.pages : [];
  if (!pages.length) return null;
  const toPt = (v) => Number(v || 0) * 0.75;
  const textOf = (item) => {
    const runs = Array.isArray(item && item.runs) ? item.runs : [];
    return runs.map((r) => (r && r.br ? '\n' : String((r && r.t) || ''))).join('').replace(/\s+/g, ' ').trim();
  };
  const sizeOf = (item) => {
    const runs = Array.isArray(item && item.runs) ? item.runs : [];
    return runs.reduce((max, r) => Math.max(max, Number((r && r.size) || 0)), 0);
  };
  const slides = pages.map((page, i) => {
    const items = (Array.isArray(page && page.items) ? page.items : []).filter((item) => item && item.k === 'text' && textOf(item));
    return { page: i + 1, animations: -1, texts: items };
  });
  return {
    layout: {
      engine: 'html2pptx',
      available: true,
      issues: [],
      slides: slides.map((slide) => ({
        page: slide.page,
        animations: -1,
        boxes: slide.texts.slice(0, PPT_BOX_MAX).map((item) => ({
          text: textOf(item).slice(0, 160),
          left: toPt(item.x),
          top: toPt(item.y),
          width: toPt(item.w),
          height: toPt(item.h),
        })),
      })),
    },
    deck: {
      title: '',
      pageCount: pages.length,
      pages: slides.map((slide) => {
        // 这一页字号最大的那段当标题：跟人扫一眼图时先看到的那个东西一致
        const head = slide.texts.slice().sort((a, b) => sizeOf(b) - sizeOf(a))[0];
        return {
          index: slide.page,
          type: 'html',
          title: head ? textOf(head).slice(0, 60) : `第 ${slide.page} 页`,
          blocks: slide.texts.slice(0, 12).map((item) => ({ label: '文字', text: textOf(item).slice(0, 220) })),
          animations: null,
        };
      }),
    },
  };
}

export function handlePptProject(req, res, url) {
  const got = pptResolveDir(url.searchParams.get('dir'));
  if (!got.ok) return json(res, 400, { ok: false, code: got.code, error: got.error });
  const dir = got.dir;
  const deckPath = join(dir, 'deck.json');
  const htmlLayoutFile = pptFindHtmlLayout(dir);
  const previewDir = pptPreviewDir(dir);
  const layoutPath = previewDir ? join(previewDir, 'layout.json') : '';
  const hasDeck = existsSync(deckPath);
  const hasHtml = Boolean(htmlLayoutFile);
  const hasLayout = Boolean(layoutPath) && existsSync(layoutPath);
  if (!hasDeck && !hasHtml && !hasLayout) {
    return json(res, 400, {
      ok: false,
      code: 'NO_PROJECT',
      error: '这个目录里没有 deck.json，也没有 *.layout.json 或 预览\\layout.json',
    });
  }
  const warnings = [];
  let deck = null;
  let render = null;
  let layout = null;
  if (hasDeck) {
    const read = pptReadJson(deckPath);
    if (read.ok) deck = pptDeckPayload(read.data);
    else warnings.push(`deck.json 没读进来：${read.error}`);
  } else if (hasHtml) {
    // 路线 A（HTML 主线）：一份 layout.json 同时给出页数和每段的框，deck 由它合成
    const read = pptReadJson(htmlLayoutFile);
    if (read.ok) {
      const conv = pptHtmlLayoutPayload(read.data);
      if (conv) { deck = conv.deck; layout = conv.layout; }
      else warnings.push('layout.json 里没有页（.slide 一个都没抽到？）');
    } else warnings.push(`layout.json 没读进来：${read.error}`);
  }
  const renderPath = pptFindRender(dir);
  if (renderPath && hasDeck) {
    const read = pptReadJson(renderPath);
    if (read.ok) render = pptRenderPayload(read.data);
    else warnings.push(`render.json 没读进来：${read.error}`);
  }
  if (hasLayout && !layout) {
    const read = pptReadJson(layoutPath);
    if (read.ok) layout = pptLayoutPayload(read.data);
    else warnings.push(`layout.json 没读进来：${read.error}`);
  }
  const images = [];
  for (const [page, name] of [...pptImageMap(previewDir).entries()].sort((a, b) => a[0] - b[0])) {
    images.push({ page, name });
  }
  const pageCount = (deck && deck.pageCount) || (layout && layout.slides.length) || images.length;
  if (!deck && !layout && !images.length) {
    return json(res, 400, { ok: false, code: 'EMPTY', error: '这个目录里没有能读的页数据' });
  }
  return json(res, 200, {
    ok: true,
    dir,
    // 'deck' = 老路线（deck.json + render_deck.py）；'html' = HTML 主线（<名>.layout.json）；'layout' = 只有预览版 layout.json
    source: hasDeck ? 'deck' : (hasHtml ? 'html' : 'layout'),
    deckPath: hasDeck ? deckPath : null,
    htmlLayoutPath: hasHtml ? htmlLayoutFile : null,
    renderPath: renderPath && hasDeck ? renderPath : null,
    layoutPath: hasLayout ? layoutPath : null,
    previewDir: previewDir || null,
    pageCount,
    deck,
    render,
    layout,
    images,
    warnings,
  });
}

export function handlePptShot(req, res, url) {
  const got = pptResolveDir(url.searchParams.get('dir'));
  if (!got.ok) return json(res, 400, { ok: false, code: got.code, error: got.error });
  const page = Number(url.searchParams.get('page'));
  if (!Number.isInteger(page) || page < 1 || page > 999) {
    return json(res, 400, { ok: false, error: '页号要 1 到 999 的整数' });
  }
  const previewDir = pptPreviewDir(got.dir);
  if (!previewDir) return json(res, 404, { ok: false, error: '这个项目还没有预览目录，先跑 preview.ps1' });
  const name = pptImageMap(previewDir).get(page);
  if (!name) return json(res, 404, { ok: false, error: `第 ${page} 页没有预览图` });
  let root;
  let real;
  try {
    root = realpathSync(previewDir);
    real = realpathSync(join(previewDir, name));
  } catch {
    return json(res, 404, { ok: false, error: '预览图不在了' });
  }
  if (!real.startsWith(root + sep)) {
    return json(res, 403, { ok: false, error: '只允许看这个项目 预览 目录里的图' });
  }
  if (!PPT_IMAGE_RE.test(real)) return json(res, 415, { ok: false, error: '只发图片' });
  const data = readFileSync(real);
  const lower = real.toLowerCase();
  res.writeHead(200, {
    'content-type': lower.endsWith('.png') ? 'image/png' : (lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg'),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': data.length,
  });
  res.end(data);
}

/* ---------------- 选目录：走 Windows 原生选择框（2026-12-08） ----------------
 * 用户原话：「文件地址框做成类似截图3这种选择式的。」
 * 所以页面不再自绘目录树，改为点一下由服务端弹 **IFileOpenDialog + FOS_PICKFOLDERS**（截图3 那个框）。
 *
 * 三条边界：
 *   · 一次只开一个框（连点两下不会叠两层，第二个请求回 409）；等超过 5 分钟就掐掉，别把请求永远挂着；
 *   · 脚本内嵌在这个文件里（不打外部 .ps1）：分发版是单 exe，多一个文件就多一处装不全的风险；
 *     结果写进临时文件而不是接管道 —— 中文路径不经过代码页，怎么都不会乱码；
 *   · 选回来的路径**照样过 pptResolveDir**：原生框里能选盘符根和系统目录，这里仍然拒。
 *
 * 2.9.4：**从「选文件夹」改成「选 deck.json」**。用户对着文件夹选择框问「这个能打开什么文件？
 * 怎么什么都看不到？」—— 文件夹框按设计只列目录，落在一个只有文件的目录里就是一片空白，
 * 而且它要的不是随便一个目录，是**放 deck.json 的那一层**。改成文件框 + 过滤器 = 看得见文件、
 * 点文件名就知道选的是什么，目录取它所在的上一层。
 */
const PPT_PICK_TIMEOUT_MS = 300000;

/** PowerShell 端：编译一段 C# 调 IFileOpenDialog（选 deck.json），把文件全路径写进 __OUT__。 */
const PPT_PICK_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$out = '__OUT__'
$initial = '__INITIAL__'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace SeeActPick
{
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    internal class FileOpenDialogRcw { }

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IFileDialog
    {
        [PreserveSig] int Show(IntPtr hwndOwner);
        void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
        void SetFileTypeIndex(uint iFileType);
        void GetFileTypeIndex(out uint piFileType);
        void Advise(IntPtr pfde, out uint pdwCookie);
        void Unadvise(uint dwCookie);
        void SetOptions(uint fos);
        void GetOptions(out uint pfos);
        void SetDefaultFolder(IShellItem psi);
        void SetFolder(IShellItem psi);
        void GetFolder(out IShellItem ppsi);
        void GetCurrentSelection(out IShellItem ppsi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        void GetResult(out IShellItem ppsi);
        void AddPlace(IShellItem psi, int fdap);
        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
        void Close([MarshalAs(UnmanagedType.Error)] int hr);
        void SetClientGuid(ref Guid guid);
        void ClearClientData();
        void SetFilter(IntPtr pFilter);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IShellItem
    {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetParent(out IShellItem ppsi);
        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
        void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
        void Compare(IShellItem psi, uint hint, out int piOrder);
    }

    public static class FolderPicker
    {
        private const uint FOS_NOCHANGEDIR = 0x00000008;
        private const uint FOS_FILEMUSTEXIST = 0x00001000;
        private const uint FOS_FORCEFILESYSTEM = 0x00000040;
        private const uint FOS_PATHMUSTEXIST = 0x00000800;
        private const uint SIGDN_FILESYSPATH = 0x80058000;
        private const int HR_CANCELLED = unchecked((int)0x800704C7);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct COMDLG_FILTERSPEC
        {
            public string pszName;
            public string pszSpec;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        private static extern IShellItem SHCreateItemFromParsingName(
            [MarshalAs(UnmanagedType.LPWStr)] string pszPath, IntPtr pbc,
            [MarshalAs(UnmanagedType.LPStruct)] Guid riid);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        /* 2.9.8：人手上的「源稿」通常就是他看到的那份 .pptx，所以框里也列它 —— 选 .pptx 就找同目录的 deck.json
           （面板预览读的是 deck.json，.pptx 只是渲染结果）。 */
        private static void ApplyFilters(IFileDialog dialog)
        {
            COMDLG_FILTERSPEC[] specs = new COMDLG_FILTERSPEC[3];
            specs[0].pszName = "PPT 源稿（deck.json / *.pptx）";
            specs[0].pszSpec = "deck.json;*.pptx";
            specs[1].pszName = "PPT 文件（*.pptx）";
            specs[1].pszSpec = "*.pptx";
            specs[2].pszName = "JSON 文件（*.json）";
            specs[2].pszSpec = "*.json";
            int one = Marshal.SizeOf(typeof(COMDLG_FILTERSPEC));
            IntPtr block = Marshal.AllocCoTaskMem(one * specs.Length);
            try
            {
                for (int i = 0; i < specs.Length; i++)
                {
                    Marshal.StructureToPtr(specs[i], (IntPtr)(block.ToInt64() + i * one), false);
                }
                dialog.SetFileTypes((uint)specs.Length, block);
                dialog.SetFileTypeIndex(1);
            }
            finally
            {
                Marshal.FreeCoTaskMem(block);
            }
        }

        public static string Show(string title, string initial)
        {
            IFileDialog dialog = (IFileDialog)new FileOpenDialogRcw();
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions((options | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR | FOS_FILEMUSTEXIST) & ~0x00000020u);
            if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);
            dialog.SetOkButtonLabel("用这个目录");
            ApplyFilters(dialog);
            if (!string.IsNullOrEmpty(initial))
            {
                try
                {
                    IShellItem start = SHCreateItemFromParsingName(initial, IntPtr.Zero, typeof(IShellItem).GUID);
                    if (start != null) dialog.SetFolder(start);
                }
                catch { }
            }
            int hr = dialog.Show(GetForegroundWindow());
            if (hr == HR_CANCELLED) return string.Empty;
            if (hr != 0) Marshal.ThrowExceptionForHR(hr);
            IShellItem picked;
            dialog.GetResult(out picked);
            string path;
            picked.GetDisplayName(SIGDN_FILESYSPATH, out path);
            return path ?? string.Empty;
        }
    }
}
'@
  $picked = [SeeActPick.FolderPicker]::Show('选择 PPT 源稿（项目里的 deck.json；选 .pptx 也会找到同项目的 deck.json）', $initial)
  [IO.File]::WriteAllText($out, $picked, (New-Object System.Text.UTF8Encoding $false))
} catch {
  [IO.File]::WriteAllText($out, 'ERR:' + $_.Exception.Message, (New-Object System.Text.UTF8Encoding $false))
}
`;

let pptPickBusy = false;

function windowsPowershell() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const full = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell.exe';
}

/** 弹一次原生选择框，等人选完（或取消 / 超时）。返回 {ok,path} / {ok:false,cancelled:true} / {ok:false,code,error}。 */
function pptPickNativeFile(initialDir) {
  return new Promise((done) => {
    const outFile = join(tmpdir(), `seeact-ppt-pick-${process.pid}-${Date.now()}.txt`);
    const quote = (text) => String(text || '').replace(/'/g, "''");
    const script = PPT_PICK_SCRIPT
      .replace('__OUT__', () => quote(outFile))
      .replace('__INITIAL__', () => quote(initialDir));
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    let child = null;
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      try { rmSync(outFile, { force: true }); } catch { /* 删不掉就留着，反正是临时目录 */ }
      done(payload);
    };
    try {
      child = spawn(windowsPowershell(),
        ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      finish({ ok: false, code: 'PICK_FAILED', error: `起不了系统选择框：${String(error?.message ?? error).slice(0, 120)}` });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已经退了 */ }
      finish({ ok: false, code: 'PICK_TIMEOUT', error: '选择框开着超过 5 分钟，已经收掉，再点一次' });
    }, PPT_PICK_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      finish({ ok: false, code: 'PICK_FAILED', error: `起不了系统选择框：${String(error?.message ?? error).slice(0, 120)}` });
    });
    child.on('exit', () => {
      clearTimeout(timer);
      let text = '';
      try { text = readFileSync(outFile, 'utf8'); } catch { text = ''; }
      const picked = text.replace(/^\uFEFF/, '').trim();
      if (picked.startsWith('ERR:')) {
        return finish({ ok: false, code: 'PICK_FAILED', error: `系统选择框没弹出来：${picked.slice(4, 200)}` });
      }
      if (!picked) return finish({ ok: false, cancelled: true });
      finish({ ok: true, path: picked });
    });
  });
}

export async function handlePptPick(req, res) {
  const body = await readJson(req);
  if (pptPickBusy) {
    return json(res, 409, { ok: false, code: 'PICK_BUSY', error: '选择框已经开着，先在里面选完（或按 Esc 取消）' });
  }
  // 上次选过的目录当起点；不合法就让它从默认位置开始，不报错。
  // 2.9.4：起点自己没 deck.json 就往上找几层 —— 用户上次可能停在 assets\ 这种子目录里，
  // 一打开又对着空文件夹（他原话「怎么什么都看不到」）。
  const been = String(body?.dir || '').trim();
  let initial = '';
  if (been) {
    const got = pptResolveDir(been, { allowRoot: true });
    if (got.ok) initial = pptWalkToDeck(got.dir) || got.dir;
  }
  pptPickBusy = true;
  let picked;
  try {
    picked = await pptPickNativeFile(initial);
  } finally {
    pptPickBusy = false;
  }
  if (picked.cancelled) return json(res, 200, { ok: false, cancelled: true });
  if (!picked.ok) return json(res, 500, { ok: false, code: picked.code || 'PICK_FAILED', error: picked.error || '选择框没弹出来' });
  // 选的是文件 → 项目目录就是它所在的上一层；万一系统回了目录，就当目录用。
  let dir = picked.path;
  let viaPptx = false;
  try {
    if (statSync(picked.path).isFile()) dir = dirname(picked.path);
  } catch {
    return json(res, 400, { ok: false, code: 'NOT_FOUND', error: '选中的那个文件不在了，再选一次' });
  }
  /* 2.9.8：人手上的「源稿」常常是 .pptx（渲染结果）。面板预览读 deck.json，所以选 .pptx 时找同项目的 deck.json ——
     有就照常打开（并告诉人这层关系），没有就明说那份 pptx 是渲染件，别让人对着空页面猜。 */
  if (/\.pptx$/i.test(picked.path)) {
    const deck = join(dir, 'deck.json');
    const hasDeck = (() => { try { return statSync(deck).isFile(); } catch { return false; } })();
    if (!hasDeck) {
      return json(res, 400, {
        ok: false,
        code: 'NEED_DECK',
        path: picked.path,
        error: `「${basename(picked.path)}」是渲染出来的 PPT；面板改的是同项目的 deck.json，而这个文件夹里没有。`
          + '把这份 pptx 交给见行说一句「按这份做一版可改的源稿」—— 我生成 deck.json 后直接打开预览给你看。',
      });
    }
    viaPptx = true;
  }
  const got = pptResolveDir(dir);
  if (!got.ok) return json(res, 400, { ok: false, code: got.code, error: got.error });
  // 选错层级在原生框里太容易发生（挑了 assets\ 里的某个 json 也行），当场说清楚，别让人对着空页面猜。
  try {
    if (!statSync(join(got.dir, 'deck.json')).isFile()) {
      return json(res, 400, {
        ok: false,
        code: 'NO_DECK',
        error: `这个目录里没有 deck.json：${got.dir}（选放 deck.json 的那一层）`,
      });
    }
  } catch {
    return json(res, 400, {
      ok: false,
      code: 'NO_DECK',
      error: `这个目录里没有 deck.json：${got.dir}（选放 deck.json 的那一层）`,
    });
  }
  return json(res, 200, { ok: true, viaPptx, dir: got.dir, file: picked.path });
}
