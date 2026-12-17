/**
 * 屏幕物理分辨率 + 每格坐标反算（本地补丁 P1，2026-11-09 由 DSH 侧追加）。
 *
 * ## 为什么需要它
 * see-now 原本只交付「图」、不交付「图 ↔ 屏幕」的换算关系：
 *  - 每格在画布上的原点 `(px,py)` 算出来了，却只留在 `sheet.cells` 里，**没进交付文本**；
 *  - 屏幕物理分辨率**整条全屏链路从来没记录过** —— ffmpeg 只知道目标尺寸 798×450。
 * 缺这两样，模型从图上量到的坐标**无法反推回屏幕**，只能猜屏幕分辨率：
 * 猜成 2560×1600 偏 412px、3840×2160 偏 **1101px**（实测）。
 *
 * ## 换算公式
 * 全屏路径：屏幕 → `scale=W:H` → 帧(W×H) → `coverIntoAt` 缩进格(pw×ph)，于是
 *   屏幕x = 格原点px + 图内x × (screenW / pw)
 *   屏幕y = 格原点py + 图内y × (screenH / ph)
 * **X/Y 必须分开算**：非 16:9 的屏幕被 `scale=W:H` 各向异性拉伸过，
 * 16:9 屏上两者只差 0.1%（1920/798=2.406 vs 1080/450=2.400），合成一个数看不出问题。
 *
 * region 路径：ffmpeg 已按区域 1:1 抓到屏幕像素，帧像素 === 屏幕像素，
 * 所以这里每图素恒为 1，屏幕坐标 = 区域原点 + 图内坐标（原点见「区域」那一行）。
 *
 * ## 为什么用 ffmpeg 探而不是读 Win32
 * 只有 ffmpeg 是必装依赖：它自己会打印 `Capturing whole desktop as 1920x1080x32 at (0,0)`。
 * 实测这条路 309ms（一次性、缓存），而新起 `powershell.exe` 查
 * `[System.Windows.Forms.Screen]` 冷启动要 1300ms —— 首图延迟不能被它拖掉一倍。
 * 探测失败一律返回 `null`，**绝不猜**：交付文本里宁可少一行，也不能给一个错的换算系数。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 缓存：`{w, h, via}`。屏幕分辨率中途不变（改分辨率要重开采集），进程内缓存足够。 */
let cached = null;
/** 正在探的那一次（并发调用共用，不重复起进程）。 */
let pending = null;

/** 探不到的时刻（用于 30 秒冷处理，避免每次 watch 都白等超时）。 */
let failedAt = 0;

/** 环境变量直给：`SEE_NOW_SCREEN=1920x1080`。给"探不到"的机器留一条明路。 */
function fromEnv() {
  const m = /^(\d{2,5})\s*[xX*]\s*(\d{2,5})$/.exec(String(process.env.SEE_NOW_SCREEN ?? '').trim());
  return m ? { w: Number(m[1]), h: Number(m[2]), via: 'env' } : null;
}

/** 按「插件实际装在哪」猜 ffmpeg：本机是 `~/.dsh/tools/ffmpeg/bin`，其余退化到 PATH。 */
function guessFfmpeg() {
  const explicit = String(process.env.SEE_NOW_FFMPEG ?? '').trim();
  if (explicit) return explicit;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const local = join(homedir(), '.dsh', 'tools', 'ffmpeg', 'bin', exe);
  return existsSync(local) ? local : 'ffmpeg';
}

/** 从 ffmpeg 的 stderr 里抠桌面尺寸。gdigrab 自己会写一行，最可靠。 */
function parseSize(stderr) {
  const s = String(stderr ?? '');
  const own = /capturing whole desktop as (\d{3,5})x(\d{2,5})x\d+/i.exec(s);
  if (own) return { w: Number(own[1]), h: Number(own[2]) };
  // 兜底：输入流那一行（`Video: bmp, bgra, 1920x1080, ...`）
  const stream = /Stream #0:0: Video: [^\n]*?(\d{3,5})x(\d{2,5})/.exec(s);
  if (stream) return { w: Number(stream[1]), h: Number(stream[2]) };
  return null;
}

/**
 * 探一次屏幕物理分辨率。**幂等、并发安全、可安全忽略返回值**。
 * 非 Windows 直接返回 null（macOS/Linux 的抓屏不经过 gdigrab，本补丁不覆盖）。
 */
export function ensureScreenSize(ffmpegPath = null) {
  if (cached) return Promise.resolve(cached);
  if (pending) return pending;
  // 失败过就冷处理 30 秒：探不到时每次 watch 都重试会白等 4 秒超时
  if (failedAt && Date.now() - failedAt < 30_000) return Promise.resolve(null);
  const env = fromEnv();
  if (env) {
    cached = env;
    return Promise.resolve(cached);
  }
  if (process.platform !== 'win32') return Promise.resolve(null);

  /**
   * 调用方可能传字符串路径，也可能直接传 `binaries.resolveFfmpeg()` 的**返回对象**
   * （`{path, source, ...}`）—— 后者喂给 `spawn` 会直接抛，实测就是这么丢掉整个系数的。
   */
  const ff = typeof ffmpegPath === 'string' && ffmpegPath
    ? ffmpegPath
    : (typeof ffmpegPath?.path === 'string' && ffmpegPath.path ? ffmpegPath.path : guessFfmpeg());
  pending = new Promise((resolve) => {
    const args = [
      '-hide_banner', '-loglevel', 'info',
      '-f', 'gdigrab', '-framerate', '12', '-i', 'desktop',
      '-frames:v', '1', '-f', 'null', '-',
    ];
    let stderr = '';
    let settled = false;
    let child;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill('SIGKILL'); } catch { /* 已经退出了 */ }
      if (value) cached = { ...value, via: 'gdigrab' };
      else failedAt = Date.now();
      pending = null;
      resolve(cached);
    };
    const timer = setTimeout(() => done(null), 4000);
    try {
      child = spawn(ff, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch {
      done(null);
      return;
    }
    child.stderr.on('data', (d) => {
      stderr = (stderr + d.toString()).slice(-8000);
      const hit = parseSize(stderr);
      if (hit) done(hit);
    });
    child.on('error', () => done(null));
    child.on('close', () => done(parseSize(stderr)));
  });
  return pending;
}

/**
 * 注入屏幕物理分辨率（0.11.9：优先用 UIA 后端算出的真物理像素）。
 *
 * 为什么需要注入：gdigrab 在 DPI 虚拟化的进程里自报的是**逻辑**尺寸
 * （本机 2160×1440 的屏被它报成 1920×1080），如果把这行当「物理像素」去反算，
 * 图内坐标换回屏幕坐标会整体偏 12.5%（右边缘差 270px）。后端用 GetDpiForSystem
 * 把 SystemMetrics 乘回物理像素，这里接住并缓存；ffmpeg 探测降为兜底。
 * 非法尺寸（≤0 / NaN）一律忽略并返回 null —— 宁可没有系数，也不能给错的系数。
 */
export function setScreenSize(scr) {
  const w = Math.round(Number(scr?.w));
  const h = Math.round(Number(scr?.h));
  if (!(w > 0 && h > 0)) return null;
  cached = { w, h, via: String(scr?.via || 'injected') };
  failedAt = 0;
  return cached;
}

/** 已经探到的屏幕尺寸；还没探到就是 null（**不要在这里现探**，交付路径不能阻塞）。 */
export function screenSizeSync() {
  return cached;
}

/**
 * 一格的反算参数。
 *
 * @param {object} sheet `flush()` 产出的 sheet（带 `cells` / `srcW` / `srcH` / `w` / `h`）
 * @param {number} i 第几帧
 * @returns {{px:number,py:number,sw:number,sh:number,sx:number,sy:number,text:string}|null}
 *          `sx/sy` = 每个图素对应多少屏幕像素（x/y 分开）；`text` 是给模型的紧凑片段。
 */
export function frameCoord(sheet, i) {
  if (!sheet) return null;
  const cell = sheet.cells?.[i];
  if (!cell || !cell.pw || !cell.ph) return null;
  const display = cached;
  // region 路径：ffmpeg 已按 1:1 抓到屏幕像素，帧像素就是屏幕像素，系数恒为 1
  // （原点不在这里 —— 它是采集时的那块区域左上角，由调用方从「区域」那行加）
  const isRegion = sheet.region === true;
  if (isRegion) {
    return {
      px: cell.px, py: cell.py, sw: sheet.srcW ?? null, sh: sheet.srcH ?? null, sx: 1, sy: 1,
      text: `@(${cell.px},${cell.py}) 每图素 1px`,
    };
  }
  if (!display) {
    // 没有屏幕尺寸就算不出来 —— 只报格子原点，不报系数（绝不猜）
    return {
      px: cell.px, py: cell.py, sw: sheet.srcW ?? null, sh: sheet.srcH ?? null, sx: null, sy: null,
      text: `@(${cell.px},${cell.py})`,
    };
  }
  /**
   * 关键：分母是**这一格的宽高**，不是帧宽。
   * 多帧拼图时一格只代表整屏的一部分（2 帧并排时一格 399 宽装的是整个 798 宽的帧），
   * 所以「1 个图素 = 多少屏幕像素」= 屏幕宽 / 格宽。用帧宽会小看一半（实测踩过）。
   */
  const rawX = display.w / cell.pw;
  const rawY = display.h / cell.ph;
  const sx = Number(rawX.toFixed(2));
  const sy = Number(rawY.toFixed(2));
  // 各向异性（非 16:9 屏被 scale=W:H 拉伸过）时两个轴必须分开给，否则 Y 会系统性偏
  const asymmetric = Math.abs(rawX - rawY) / Math.max(rawX, rawY) > 0.01;
  return {
    px: cell.px, py: cell.py, sw: sheet.srcW ?? null, sh: sheet.srcH ?? null, sx, sy,
    text: asymmetric
      ? `@(${cell.px},${cell.py}) 每图素 x${sx}px y${sy}px`
      : `@(${cell.px},${cell.py}) 每图素 ${sx}px`,
  };
}

/** 一行换算说明（只在真的知道屏幕尺寸时出现）。 */
export function coordHeader() {
  const d = cached;
  if (!d) return '';
  return `屏幕 ${d.w}×${d.h}（物理像素）· 屏幕坐标 = @原点 + 图内坐标 × 每图素`;
}
