/**
 * see.mjs — dsh-stiger-SeeAct 的「看」层薄 facade（模块 B）。
 *
 * ## 这层是什么
 *
 * `vendor/` 里是 `dsh-see-now@0.2.0`（本机 P1 坐标补丁版）的核心模块**原样拷贝**：
 * 抓屏（capture）、判帧/拼图（pipeline、pack、tiers、cuts、sheet、png、layout、
 * tokens、scale）、ffmpeg 查找（binaries）、屏幕分辨率探针 + 坐标反算（display）。
 *
 * 这一层只做四件事，**不重写任何算法**：
 *   ① 生命周期：start / stop（起停 ffmpeg、确认进程归零）、setQuality（换档重开）；
 *   ② 取图语义：watch（阻塞取一张，`untilChanged` 提前返回）/ peek（有就立刻给）；
 *   ③ 结构转换：把 pipeline 的内部 sheet 转成 CONTRACT.md §4 规定的 Sheet
 *      （`cells[].sx/sy`、`frames[].tier/changed/bbox`、`changeBBox`、`screen`）；
 *   ④ 交付文本：坐标那两行**直接调 vendor/display.js 的 `coordHeader()` / `frameCoord()`**
 *      —— 与 P1 补丁逐字一致，绝不在这里另拼一套格式。
 *
 * ## 刻意不做的事
 *
 * - **不 import `index.js`**：那个文件 82 KB，捆着声音、陪看、悬浮窗、offload。
 * - **不往宿主挂附件**：`Sheet.png` 是 Buffer，由调用方（工具层）决定怎么交付。
 * - **不猜屏幕尺寸**：`display.js` 探不到就是 `screen: null`、每格 `sx/sy: null`，
 *   文本里少一行坐标系说明 —— 宁可少一行，也不给一个错的换算系数。
 *
 * ## 对 vendor 的最小补丁
 *
 * 见 `vendor/PATCHES.md`。七处：
 *   1. `pipeline.js` 的 `sheet.frames[]` 多带 `score` / `gridBox`（变化 bbox 的来源）；
 *   2. `pipeline.js` 的 `flushNow()` 注入帧也带 `score` / `mcRect`（“变化”那一刻的 bbox）；
 *   3. `pipeline.js` 留 `onKeep` 钩子（判帧层一留下带差分框的帧就通知交付层）；
 *   4. `pipeline.js` 加 `lastFrame` 只读快照（`untilChanged` 靠它的瞬时差分框判“刚变过”）；
 *   5. `capture.js` 的 `spawnFrames()` 暴露 `pid`（stop 要轮询确认进程归零）。
 *   6. `pipeline.js::seqOf()` 单帧批次强制 1 档（满幅）—— 否则密度档位让单帧只占半张画布；
 *   7. 本文件（不是 vendor）自带 160×90 指纹差分：判帧层的绝对分门槛（`cutAbs: 12`）
 *      对“打一行字”这种局部小变化失明，必须有一条**独立、确定性**的细粒度变化通道。
 *
 * ## 为什么变化检测有两条通道（2026-11-09）
 *
 * 判帧层（cuts.js）是为「视频换镜头」标定的：`cutAbs: 12` 是整屏 HSV 平均差的门槛，
 * 一行文字只有 0.5~2 分，永远过不了；而它的 `mcRect` 只在变化那一两帧非 null，
 * **动作完成之后再调 `watch` 就已经看不到了**（`type()` 是同步返回的，变化早就落屏）。
 *
 * 所以这里再挂一条**确定性指纹比较**：每帧把画面重采样成 160×90 的 RGB 指纹，
 * 与上一帧逐格比；单格任一通道差 ≥ `cellDiff` 记一格，≥ `minCells` 格就是一次
 * 「可见变化」，并给出屏幕像素 bbox。它同时解决两件事：
 *   ① 小变化（文字、勾选、图标）也算变化；
 *   ② 变化发生在 `watch` 之前（动作后验证的常态）也能在 `recallMs` 内被认领。
 * 静止桌面指纹差恒为 0，所以 `cellDiff` 可以压到 12 而不是靠放大噪声；
 * 闪烁光标这类 1~2 格的抖动由 `minCells: 4` 挡掉。取舍见 README「差分灵敏度实测」。
 *
 * 纯 ESM、无第三方依赖、Node ≥ 22（用到 `import.meta.dirname`）。
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { installRoot } from '../core/paths.mjs';

import { createPipeline } from './vendor/pipeline.js';
import { spawnFrames, pickScreenEngine } from './vendor/capture.js';
import { resolveFfmpeg } from './vendor/binaries.js';
import { SCAN_H, SCAN_W } from './vendor/cuts.js';
import { coordHeader, ensureScreenSize, frameCoord, screenSizeSync, setScreenSize } from './vendor/display.js';

/* ------------------------------------------------------------------ 常量 */

/**
 * 四档画布尺寸（画布像素，**不含**底部音轨条 —— 本层永远不画音轨条，见 `launch()`）。
 *
 * 数字抄自 see-now 的 `runner.js::SIZES`，宽度都对 42 对齐过（798 而不是 800），
 * 换档时的 token 口径由 `vendor/tokens.js` 决定，这里不重复算。
 *
 * 注意：这里就是**单帧满幅**时 sheet 的精确尺寸。2026-11-09 之前上游会在底部
 * 留一条 30px 的「音轨条」再拼上，而本插件根本不录音 —— 那 30px 是纯黑/废格，
 * 既浪费 token 又误导模型，已去掉（pipeline 传 `audioStrip: false`）。
 */
export const SIZES = Object.freeze({
  low: [798, 450],
  standard: [1050, 600],
  high: [1260, 720],
  ultra: [1596, 900],
});

export const DEFAULT_QUALITY = 'low';

/**
 * 指纹网格（用于本地细粒度变化检测）：
 * 160×90 格 = 1080p 下每格 12×12 屏幕像素。1920/160=12、1080/90=12，换算干净。
 *
 * 为什么不是 64×36（判帧层那个网格）：一行 20 号字在 64×36 里只占 1~2 行格子，
 * 平均到整格后差异被稀释；而 160×90 的一格约等于一个字的高度，文字出现时
 * 若干格的平均色会明显变化（白底 → 灰），逐格阈值才稳。
 */
const FP_W = 160;
const FP_H = 90;
/** 每格采样 4×4 个点求平均（细笔画也能进平均值，不是碰运气取 4 个点）。 */
const FP_SS = 4;

/**
 * 细粒度变化检测的默认参数（`createSee({ detect })` 可覆盖；`detect:false` 关闭）。
 *
 * - `cellDiff`：单格任一通道的平均值差 ≥ 它才算「这格变了」。静止桌面重采样后
 *   差恒为 0（采集近无损），所以 12 足够低；再低会开始把压缩噪声算进来。
 * - `minCells`：至少这么多格同时变才算一次「可见变化」。闪烁光标/悬停高亮只有
 *   1~2 格，打在 4 能挡住；一行文字约 30~60 格，稳稳过线。
 * - `recallMs`：变化发生在 `watch` **开始之前**多久以内仍然算「刚变过」。
 *   `act` 的动作是同步返回的，等调用方再 `watch` 时变化早已落屏 —— 没有这个
 *   回看窗口，插件最核心的「动作 + 变化证明」永远报 changed:0（实测缺陷 1）。
 */
const DETECT_DEFAULTS = Object.freeze({ cellDiff: 12, minCells: 4, recallMs: 2000 });

/** 安装根（源码 = 插件根；SEA 单文件 = exe 所在目录）—— 别用 `import.meta.dirname`：CJS 打包后是空的。 */
const ROOT = installRoot();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 可协作取消的停顿：abort 后立即醒来，由调用循环检查取消并收尾。 */
const pause = (ms, signal = null) => {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
};

/**
 * 从数组里按时间**均匀抽** k 个（首尾一定保留）。
 * `process` 交付时用：收 10 段只给 4 张时，抽「开头 / 结尾 / 中间均匀」——
 * 直接 slice(0,4) 会只看见过程的前半截，用户最想知道的结尾（成功还是报错）反而没了。
 */
function pickEvenly(list, k) {
  const n = list.length;
  if (n <= k) return list.slice();
  if (k === 1) return [list[0]];
  const out = [];
  for (let i = 0; i < k; i += 1) {
    const idx = Math.round((i * (n - 1)) / (k - 1));
    if (!out.includes(list[idx])) out.push(list[idx]);
  }
  return out;
}

/* -------------------------------------------------------- ffmpeg 路径查找 */

/**
 * 找 ffmpeg。优先级（本机事实：ffmpeg **不在 PATH**，装在 `~/.dsh/tools/ffmpeg/bin`）：
 *
 *   1. `opts.ffmpegPath`（调用方显式给）
 *   2. 环境变量 `DSH_FFMPEG_PATH` / `FFMPEG_PATH` / `DSH_FFMPEG_DIR`（`binaries.js` 认）
 *   3. `$DSH_HOME/tools/ffmpeg/bin/ffmpeg(.exe)` → `$DSH_HOME/bin/ffmpeg`
 *   4. PATH 里真的有
 *   5. 插件包内 `binaries/ffmpeg(.exe)`（本插件目前不带二进制，留一格给以后）
 *
 * 都没有时返回裸名字，让 ffmpeg 自己报 ENOENT —— 错误信息原样保留，不吞。
 *
 * @returns {{path:string, source:string}}
 */
function findFfmpeg(explicit) {
  if (explicit) return { path: explicit, source: 'options.ffmpegPath' };
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  // 2/3：resolveFfmpeg 已经覆盖环境变量 + DSH_HOME 的两条候选
  const r = resolveFfmpeg();
  if (r.source !== 'PATH') return r;
  // 4：PATH
  const dirs = String(process.env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const p = join(dir, name);
    if (existsSync(p)) return { path: p, source: 'PATH' };
  }
  // 5：包内 binaries
  const bundled = join(ROOT, 'binaries', name);
  if (existsSync(bundled)) return { path: bundled, source: 'bundled' };
  return { path: name, source: 'PATH' };
}

/* ------------------------------------------------------------ 坐标换算 */

/**
 * 64×36 差分网格的一个格子矩形 → 屏幕物理像素矩形。
 *
 * `gridBox` 是 `cuts.js::mcStats()` 给的**含端点**网格坐标（0..63 / 0..35），
 * `gridRgb()` 把整帧（整屏）重采样成这个网格，所以一格 = 屏宽/64 × 屏高/36。
 * 取整后用 `Math.round`（半格误差 ≤ 1px，比 floor 更接近中心）。
 *
 * @param {{x0:number,y0:number,x1:number,y1:number}|null} box
 * @param {{w:number,h:number}|null} screen
 * @returns {{x:number,y:number,w:number,h:number}|null} null = 没有变化信息（**绝不编**）
 */
function gridBoxToScreen(box, screen) {
  if (!box || !screen) return null;
  const cellW = screen.w / SCAN_W;
  const cellH = screen.h / SCAN_H;
  const gx0 = Math.max(0, Math.min(SCAN_W - 1, Math.floor(box.x0)));
  const gy0 = Math.max(0, Math.min(SCAN_H - 1, Math.floor(box.y0)));
  const gx1 = Math.max(gx0, Math.min(SCAN_W - 1, Math.floor(box.x1)));
  const gy1 = Math.max(gy0, Math.min(SCAN_H - 1, Math.floor(box.y1)));
  const x = Math.round(gx0 * cellW);
  const y = Math.round(gy0 * cellH);
  // 边缘按屏宽夹住：右/下最后一格可能算到 1920+，交付层要的是屏幕内的矩形
  const w = Math.max(1, Math.min(screen.w - x, Math.round((gx1 - gx0 + 1) * cellW)));
  const h = Math.max(1, Math.min(screen.h - y, Math.round((gy1 - gy0 + 1) * cellH)));
  return { x, y, w, h };
}

/** 两个矩形是否挨着（间隔 ≤ pad 像素）或相交。 */
function rectNear(a, b, pad) {
  if (!a || !b) return false;
  return a.x - pad < b.x + b.w && b.x - pad < a.x + a.w
    && a.y - pad < b.y + b.h && b.y - pad < a.y + a.h;
}

/** 多个矩形取并集；全空 → null。 */
function unionRect(rects) {
  const list = (rects ?? []).filter(Boolean);
  if (!list.length) return null;
  const x0 = Math.min(...list.map((r) => r.x));
  const y0 = Math.min(...list.map((r) => r.y));
  const x1 = Math.max(...list.map((r) => r.x + r.w));
  const y1 = Math.max(...list.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/* -------------------------------------------------- 指纹差分（细粒度变化） */

/**
 * 预计算每个格子的采样坐标（画布尺寸变了才重建一次）。
 *
 * 帧来自 ffmpeg 的 `scale=w:h`，所以「画布格 → 帧像素」是线性的、**不含**黑边；
 * 乘回屏幕时用同样的映射（`screen.w / FP_W`），不需要再管宽高比。
 */
function makeFpPlan(width, height) {
  const xs = new Int32Array(FP_W * FP_SS);
  const ys = new Int32Array(FP_H * FP_SS);
  const cw = width / FP_W;
  const ch = height / FP_H;
  for (let g = 0; g < FP_W; g += 1) {
    for (let s = 0; s < FP_SS; s += 1) {
      xs[g * FP_SS + s] = Math.min(width - 1, Math.floor((g + (s + 0.5) / FP_SS) * cw));
    }
  }
  for (let g = 0; g < FP_H; g += 1) {
    for (let s = 0; s < FP_SS; s += 1) {
      ys[g * FP_SS + s] = Math.min(height - 1, Math.floor((g + (s + 0.5) / FP_SS) * ch));
    }
  }
  return { width, height, xs, ys };
}

/** 把一帧 RGB24 重采样成 `FP_W×FP_H×3` 的每格平均色（Uint8）。 */
function fingerprintInto(buf, plan, out) {
  const { width, xs, ys } = plan;
  const stride = width * 3;
  let k = 0;
  for (let gy = 0; gy < FP_H; gy += 1) {
    const rowBase = gy * FP_SS;
    for (let gx = 0; gx < FP_W; gx += 1) {
      const colBase = gx * FP_SS;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < FP_SS; sy += 1) {
        const row = ys[rowBase + sy] * stride;
        for (let sx = 0; sx < FP_SS; sx += 1) {
          const p = row + xs[colBase + sx] * 3;
          r += buf[p];
          g += buf[p + 1];
          b += buf[p + 2];
        }
      }
      const n = FP_SS * FP_SS;
      out[k] = (r / n) | 0;
      out[k + 1] = (g / n) | 0;
      out[k + 2] = (b / n) | 0;
      k += 3;
    }
  }
  return out;
}

/**
 * 两张指纹逐格比，返回**主变化簇**（格坐标，含端点）或 null（= 没达到门槛）。
 *
 * 单格判据是「任一通道平均差 ≥ cellDiff」而不是欧氏距离：文字/图标是**亮暗**变化，
 * 单通道最大差最直接，也不容易被色相加权抹平。
 *
 * **为什么要按行分簇**：一次输入会同时改动两处（文本区 + 状态栏的字符计数），
 * 同一帧里两边都变。若把一帧所有变化格压成一个包围盒，一行字会变成一个
 * 「文本区 ∪ 状态栏」的高瘦大框，“变在哪块”就失去意义。所以这里先按行聚合，
 * 行之间允许 2 格空隙（字形的上下边缘行可能稀疏），再取**格数最多的那一簇**。
 * 分簇之后 `cells` 是这一簇的格数，`minCells` 也按它判。
 */
function fpDiff(prev, cur, cellDiff) {
  // 每行的变化格数 / 左右端点 / 峰值差（一次扫描就够，别为分簇再扫一遍）
  const rx0 = new Int32Array(FP_H).fill(FP_W);
  const rx1 = new Int32Array(FP_H).fill(-1);
  const rn = new Int32Array(FP_H);
  const rpeak = new Int32Array(FP_H);
  for (let gy = 0; gy < FP_H; gy += 1) {
    const row = gy * FP_W;
    for (let gx = 0; gx < FP_W; gx += 1) {
      const p = (row + gx) * 3;
      let d = Math.abs(cur[p] - prev[p]);
      const dg = Math.abs(cur[p + 1] - prev[p + 1]);
      if (dg > d) d = dg;
      const db = Math.abs(cur[p + 2] - prev[p + 2]);
      if (db > d) d = db;
      if (d < cellDiff) continue;
      rn[gy] += 1;
      if (gx < rx0[gy]) rx0[gy] = gx;
      if (gx > rx1[gy]) rx1[gy] = gx;
      if (d > rpeak[gy]) rpeak[gy] = d;
    }
  }
  // 行分组：连续非空行，允许 ≤2 行空隙
  let best = null;
  for (let i = 0; i < FP_H; i += 1) {
    if (!rn[i]) continue;
    let y1 = i;
    let gap = 0;
    let j = i + 1;
    while (j < FP_H) {
      if (rn[j]) { y1 = j; gap = 0; j += 1; continue; }
      gap += 1;
      if (gap > 2) break;
      j += 1;
    }
    let cells = 0;
    let peak = 0;
    let gx0 = FP_W;
    let gx1 = -1;
    for (let gy = i; gy <= y1; gy += 1) {
      if (!rn[gy]) continue;
      cells += rn[gy];
      if (rx0[gy] < gx0) gx0 = rx0[gy];
      if (rx1[gy] > gx1) gx1 = rx1[gy];
      if (rpeak[gy] > peak) peak = rpeak[gy];
    }
    if (!best || cells > best.cells) {
      best = { cells, peak, x0: gx0, y0: i, x1: gx1, y1 };
    }
    i = j;
  }
  return best;
}

/** 指纹格矩形（含端点）→ 屏幕物理像素矩形。一格 = 屏宽/160 × 屏高/90。 */
function fpBoxToScreen(box, screen) {
  if (!box || !screen) return null;
  const cellW = screen.w / FP_W;
  const cellH = screen.h / FP_H;
  const x = Math.round(box.x0 * cellW);
  const y = Math.round(box.y0 * cellH);
  const w = Math.max(1, Math.min(screen.w - x, Math.round((box.x1 - box.x0 + 1) * cellW)));
  const h = Math.max(1, Math.min(screen.h - y, Math.round((box.y1 - box.y0 + 1) * cellH)));
  return { x, y, w, h };
}

/* ---------------------------------------------------------------- facade */

/**
 * 创建一个「看」实例。
 *
 * @param {{
 *   quality?: 'low'|'standard'|'high'|'ultra',  // 默认 low
 *   fps?: number,                                // 默认 12
 *   ffmpegPath?: string,
 *   maxWaitSec?: number,                         // 单张图最多攒多久，默认 8
 *   detect?: false|{ cellDiff?:number, minCells?:number, recallMs?:number },
 * }} [o]
 */
export function createSee(o = {}) {
  const cfg = {
    quality: SIZES[o.quality] ? o.quality : DEFAULT_QUALITY,
    fps: Number(o.fps) > 0 ? Number(o.fps) : 12,
    ffmpegPath: o.ffmpegPath || null,
    /**
     * 屏幕物理分辨率的优先探测（0.11.9）：`() => Promise<{w,h,via?}|null>`。
     * UIA 后端能跨 DPI 虚拟化算真物理像素，比 ffmpeg gdigrab 自报的逻辑尺寸准；
     * 没给 / 探不到就退回 ffmpeg（下面 ensureScreenSize）。
     */
    screenProbe: typeof o.screenProbe === 'function' ? o.screenProbe : null,
    maxWaitSec: Number(o.maxWaitSec) > 0 ? Number(o.maxWaitSec) : 8,
    /**
     * 细粒度变化检测。`detect:false` / `detect:{enabled:false}` 关掉整条通道
     * （只剩判帧层的大变化，行为退回 2026-11-09 之前）；对象则覆盖单项阈值。
     */
    detect: (() => {
      if (o.detect === false || o.detect?.enabled === false) return null;
      const src = o.detect && typeof o.detect === 'object' ? o.detect : {};
      const pick = (k) => (Number.isFinite(Number(src[k])) && Number(src[k]) >= 0
        ? Number(src[k]) : DETECT_DEFAULTS[k]);
      const d = {
        cellDiff: pick('cellDiff'),
        minCells: Math.max(1, Math.trunc(pick('minCells'))),
        recallMs: pick('recallMs'),
      };
      return d;
    })(),
  };

  /* ---------------- 状态 ---------------- */
  let quality = cfg.quality;
  let pipeline = null;
  let run = null;
  let running = false;
  let startedOnce = false;
  let startedAt = 0;
  let frames = 0;
  let engine = null;
  let ffmpeg = null;
  let lastError = null;
  let lastKeep = null;      // { t, via, tier, score, gridBox }
  let lastKeepAt = 0;       // 这一帧被留下的墙上时间（ms）
  let needRestart = false;  // setQuality 之后要重开管线
  let initPromise = null;
  /** 代次：stop() 会 +1，作废“正在 init 的 start()”，避免停完又冒出一根 ffmpeg。 */
  let gen = 0;
  let lastStop = null;
  /** 正在进行的重启链（两个并发 watch 只重启一次，后来者复用同一个 Promise）。 */
  let restartPromise = null;

  /* ------- 指纹差分状态（细粒度变化通道） ------- */
  let fpPlan = null;          // 按画布尺寸缓存
  let fpPrev = null;          // 上一帧指纹（Uint8Array）
  let fpCur = null;           // 复用缓冲
  let lastChange = null;      // 最近一条变化事件 { wall, t, cells, peak, bbox }
  let recent = [];            // 最近一段时间的全部变化事件（交付时按簇挑选）
  let changeEvents = 0;       // 检测到的可见变化次数（含未交付；诊断用）
  let deliveredWall = 0;      // 最近一次已经交付给调用方的时刻（防重复认领）

  /* ---------------- 帧回调 ---------------- */

  /**
   * 细粒度变化检测：每帧算一次 160×90 指纹，与上一帧逐格比。
   *
   * **为什么放在 `pipeline.push()` 之前**：同一帧必须在两边都按时间顺序处理，
   * 且 `watch` 轮询时 `pipeline.lastFrame` 已经是最新帧（否则会拿上一帧的图去
   * 配这一帧的 bbox）。
   *
   * 屏幕尺寸探不到（`screenSizeSync()` 为 null）时仍然记事件，只是 bbox 为 null ——
   * 契约要求“拿不到就 null，不要编”。
   */
  function detectOnFrame(f) {
    if (!cfg.detect || !f?.buf) return;
    const p = pipeline;
    if (!p) return;
    const { width, height } = p.constants ?? {};
    if (!(width > 0 && height > 0)) return;
    const need = width * height * 3;
    if (f.buf.length < need) return;
    if (!fpPlan || fpPlan.width !== width || fpPlan.height !== height) {
      fpPlan = makeFpPlan(width, height);
      fpPrev = null;
    }
    const n3 = FP_W * FP_H * 3;
    if (!fpCur || fpCur.length !== n3) fpCur = new Uint8Array(n3);
    fingerprintInto(f.buf, fpPlan, fpCur);
    if (!fpPrev) {
      fpPrev = Uint8Array.from(fpCur);
      return;
    }
    const hit = fpDiff(fpPrev, fpCur, cfg.detect.cellDiff);
    if (hit && hit.cells >= cfg.detect.minCells) recordChange(f, hit);
    fpPrev.set(fpCur);
  }

  /**
   * 记一次「可见变化」事件。
   *
   * 每条事件是**一帧**里变了的那些格子 → 一个屏幕矩形。不在这里合并：
   * 合并发生在 `pickChange()`，且只合并**挨着**的（见那里的注释）。
   */
  function recordChange(f, hit) {
    const scr = screenSizeSync();
    const bbox = scr ? fpBoxToScreen(hit, scr) : null;
    const ev = { wall: Date.now(), t: f.t, cells: hit.cells, peak: hit.peak, bbox };
    recent.push(ev);
    // 只留 recallMs + 1s 内的事件：够交付回看，又不会无限长
    const keepFrom = ev.wall - cfg.detect.recallMs - 1000;
    while (recent.length > 1 && recent[0].wall < keepFrom) recent.shift();
    if (recent.length > 256) recent.splice(0, recent.length - 256);
    lastChange = ev;
    changeEvents += 1;
  }

  function onFrame(f) {
    frames += 1;
    // 一帧解码就抛 = 整条管线停摆，这里必须兜住：宁可少一帧，不能让采集线程炸掉
    try { detectOnFrame(f); } catch (e) { lastError = `detect: ${e?.message ?? e}`; }
    try { pipeline?.push(f); } catch (e) { lastError = `pipeline: ${e?.message ?? e}`; }
  }

  function onKeep(info) {
    lastKeep = info;
    lastKeepAt = Date.now();
  }

  /**
   * 从最近的事件里挑一条「还没交付过、且够新」的变化。
   *
   * 两段窗口都算：
   *   - `wall >= t0`：watch 期间发生的变化（正常 untilChanged）；
   *   - `wall >= t0 - recallMs`：**watch 之前刚发生**的变化（`act` 的动作是同步的，
   *     调用方再来 watch 时变化已经落屏；这是产品核心路径，不是兜底）。
   *
   * **怎么挑**：同一动作常常连带两处变化（打字 = 文本区 + 状态栏字符计数）。
   * 若把所有变化挤成一个并集矩形，一行字会变成「文本区 ∪ 状态栏」的大框，
   * 模型拿到的“变在哪块”就没用了。所以：
   *   1. 主变化 = 格数最多的那条事件（同分取最新）；
   *   2. 只把与主变化**挨着（1 格以内）**的其它事件并进来 —— 同一块界面的分帧重绘；
   *   3. 隔得远的变化（状态栏、时钟、另一扇窗）不并进来。
   * 交付时 `consumeChange()` 把投递那一刻之前的事件全部作废，免得同一次动作
   * 在紧接着的下一次 watch 里被再报一遍。
   */
  function pickChange(t0, within = null) {
    if (!cfg.detect) return null;
    const from = Math.max(t0 - cfg.detect.recallMs, deliveredWall + 1);
    const cands = recent.filter((e) => e.wall > deliveredWall && e.wall >= from && e.bbox);
    if (!cands.length) return null;
    /**
     * 优先在 `within`（目标窗口矩形）里挑主变化（0.27.3，2026-11-14）。
     *
     * 为什么：屏幕别的角落永远在动（托盘图标闪、时钟跳、桌面重绘），而这里按「格数最多」
     * 挑主变化 —— 撞上就可能把无关的一小块抬成主变化，把窗口内真正的输入变化挤掉。
     * 实测（P1-2 偶发红，20 次里 7 次）：type HELLO 之后主变化被挑成托盘 (1654,1400,34×40)，
     * expect 因此报 outside-change / found。
     *
     * 口径：**给了 `within` 就只在窗口内挑**；窗口内一个候选都没有时返回 null
     * （= 「窗口里还没动」，让调用方继续等），而不是把窗外的动静冒充成这次的变化。
     * 窗外的变化由调用方在**窗口内等不到**时另行披露（`verifyChange` 的 outside）。
     */
    let pool = cands;
    if (within) {
      // 键名容错：调用方可能给 {x,y,width,height}（region 的写法）—— 2026-12-07 就是这么漏的
      if (within.w === undefined && within.width !== undefined) {
        within = { x: within.x, y: within.y, w: within.width, h: within.height };
      }
      /**
       * `within` 是**锚点**（目标元素矩形），判定时外扩一小圈。
       *
       * 为什么要外扩：一次输入连带的变化不止在输入框里 —— 标题栏的「*」未保存标记、
       * 状态栏字符计数、窗口边框重绘，坐标在元素之外但属于同一窗口。
       * 为什么只外扩 **24px**（0.27.3，2026-11-14 实测）：外扩 80px 时编辑区底边
       * 1328+80=1408 会把屏幕底部任务栏（y=1360）也圈进来，托盘闪动于是被当成
       * 窗口内变化 —— P1-2 仍偶发红。24px 够到标题栏/状态栏的一两行，圈不到任务栏。
       * 与 `verify.mjs` 的 `withinPad()` 必须同口径，否则两处判定会打架。
       */
      const anchorPad = 24;
      const lo = { x: within.x - anchorPad, y: within.y - anchorPad, w: within.w + anchorPad * 2, h: within.h + anchorPad * 2 };
      pool = cands.filter((e) => e.bbox.x < lo.x + lo.w && lo.x < e.bbox.x + e.bbox.w
        && e.bbox.y < lo.y + lo.h && lo.y < e.bbox.y + e.bbox.h);
      if (!pool.length) return null;
    }
    let best = pool[0];
    for (const e of pool) if (e.cells >= best.cells) best = e;
    const scr = screenSizeSync();
    const pad = scr ? Math.max(2, Math.round(Math.min(scr.w / FP_W, scr.h / FP_H))) : 4;
    let box = { ...best.bbox };
    for (const e of pool) {
      if (e === best) continue;
      /**
       * 同一行带（y 有重叠）的也算同一簇：一次输入常被拆成几帧重绘
       * （先擦后画、光标跟随），每帧的差异只是那一行的一段。按行带合并，
       * 才不会只框住“半行字”。状态栏在不同的行带上，仍然不会被并进来。
       */
      const sameBand = e.bbox.y < box.y + box.h && box.y < e.bbox.y + e.bbox.h;
      if (sameBand || rectNear(box, e.bbox, pad)) box = unionRect([box, e.bbox]);
    }
    return { wall: best.wall, t: best.t, cells: best.cells, peak: best.peak, bbox: box };
  }

  function consumeChange() {
    // 用「投递时刻」而不是事件时刻：一次动作连带的多条事件一起作废
    deliveredWall = Date.now();
  }

  /**
   * 等画面「落定」再截图。
   *
   * 一次动作在屏幕上往往分几帧完成（WinForms 先擦后画、浏览器逐帧合成）。
   * 认到第一个变化就立刻 `flushNow`，很可能截到**画到一半**的那帧：框只盖住半行字，
   * 交付的图也不是最终样子。所以认到变化后等最后一条事件静默 `quietMs`（或最多 `maxMs`），
   * 再 `pickChange` 一次拿合并后的簇。
   *
   * 代价：untilChanged 的返回晚 ~80–120ms（实测 ⑧a 从 147ms → 约 250ms），仍远低于 1s。
   */
  async function waitSettled(quietMs = 80, maxMs = 260) {
    const end = Date.now() + maxMs;
    let last = lastChange?.wall ?? 0;
    while (Date.now() < end && Date.now() - last < quietMs) {
      await sleep(35);
      const w = lastChange?.wall ?? 0;
      if (w > last) last = w;
    }
  }

  /* ---------------- 起 / 停 ---------------- */

  /**
   * 起采集（幂等）。
   *
   * 顺序刻意是「先探屏 → 再探引擎 → 最后起采集」，因为**同时只允许一个 ffmpeg 抓屏**：
   * 探屏（gdigrab 抓 1 帧读尺寸）和引擎探测（ddagrab 抓 64×36）都是一次性短命进程，
   * 必须在常驻采集之前跑完。两次探测都有进程内缓存，第二次 start 是零成本。
   */
  async function start() {
    startedOnce = true;
    if (running) return;
    if (initPromise) return initPromise;
    const my = ++gen;
    initPromise = (async () => {
      if (!ffmpeg) ffmpeg = findFfmpeg(cfg.ffmpegPath);
      // ① 屏幕物理分辨率：先问 UIA 后端（真物理像素），问不到才用 ffmpeg 自报尺寸
      if (!screenSizeSync() && cfg.screenProbe) {
        try {
          const p = await cfg.screenProbe();
          if (p && p.w > 0 && p.h > 0) setScreenSize({ w: p.w, h: p.h, via: p.via || 'uia-dpi' });
        } catch { /* 后端没起不是错误：继续走 ffmpeg */ }
      }
      if (!screenSizeSync()) await ensureScreenSize(ffmpeg.path);
      if (my !== gen) return;
      // ② 抓屏引擎（ddagrab / gdigrab），结果进程级缓存
      let eng = 'auto';
      try {
        eng = await pickScreenEngine({ ffmpegPath: ffmpeg.path });
      } catch (e) {
        lastError = `engine-probe: ${e?.message ?? e}`;
        eng = 'auto';
      }
      if (my !== gen) return;
      launch(eng, true);
    })();
    try {
      await initPromise;
    } finally {
      initPromise = null;
    }
  }

  /**
   * 起一根管线 + 一根 ffmpeg。`oneShot` = 留下第一帧就立刻出图
   * （冷启动 / 换档时用：那一下用户的预期是“快给我看一眼”，不是“攒满一张”）。
   */
  function launch(eng, oneShot) {
    const [w, h] = SIZES[quality] ?? SIZES[DEFAULT_QUALITY];
    const p = createPipeline({
      width: w,
      height: h,
      fps: cfg.fps,
      maxWaitSec: cfg.maxWaitSec,
      oneShot,
      onKeep,
      /**
       * **不画音轨条**（2026-11-09 缺陷 3）：本插件没有音频链路，`audioStrip` 默认
       * 会往画布底部留一条 30px 的条（只有切点刻度、没有响度），既白占高度、
       * 又让交付文本写「音轨条 30px」误导模型。关掉之后画布 = `SIZES` 的原尺寸，
       * 单帧满幅时利用率恒为 100%。
       */
      audioStrip: false,
    });
    pipeline = p;
    engine = eng;
    startedAt = Date.now();
    frames = 0;
    lastError = null;
    needRestart = false;
    lastKeep = null;
    // 指纹：换管线 = 换画布尺寸/缩放，旧指纹不能跨管线比较
    fpPlan = null;
    fpPrev = null;
    fpCur = null;
    // 冷启动 / 换档重开：上一次会话的变化记录不再有意义
    lastChange = null;
    recent = [];
    deliveredWall = 0;
    const handle = spawnFrames({
      source: { kind: 'screen' },
      width: w,
      height: h,
      fps: cfg.fps,
      ffmpegPath: ffmpeg.path,
      engine: eng,
      onFrame,
    });
    run = handle;
    running = true;
    const thisRun = handle;
    /**
     * 采集自己退出了（屏幕锁屏 / 换独占全屏 / ffmpeg 崩）：
     * 把状态收干净，`watch` 之后返回 null —— 不自动重启，重启由调用方显式 `start()`。
     * `run !== thisRun` 说明是我们自己 stop 的，那不是错误，别写 lastError。
     */
    handle.done.then((r) => {
      if (run !== thisRun) return;
      running = false;
      run = null;
      pipeline = null;
      lastError ??= `ffmpeg 自己退出了（${r?.frames ?? 0} 帧 / ${Math.round((r?.ms ?? 0) / 1000)}s，code ${r?.code ?? '?'}）`;
    }).catch((e) => {
      if (run !== thisRun) return;
      running = false;
      run = null;
      pipeline = null;
      lastError = `ffmpeg: ${e?.message ?? e}`;
    });
  }

  /** pid 还活着吗（Windows 上 `process.kill(pid, 0)` 是存在性测试）。 */
  function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      // EPERM = 进程在、但没权限（不可能是我们自己的 ffmpeg），一律当活着
      return e?.code === 'EPERM';
    }
  }

  /** 杀进程树（Windows：`taskkill /T /F`；其它平台对 pid 直接 SIGKILL）。 */
  function killTree(pid) {
    return new Promise((resolve) => {
      if (!Number.isInteger(pid) || pid <= 0) { resolve(false); return; }
      if (process.platform !== 'win32') {
        try { process.kill(pid, 'SIGKILL'); resolve(true); } catch { resolve(false); }
        return;
      }
      try {
        const p = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore', windowsHide: true,
        });
        p.on('error', () => resolve(false));
        p.on('close', () => resolve(true));
      } catch {
        resolve(false);
      }
    });
  }

  /**
   * 停采集，并**确认进程归零**。
   *
   * 三步（契约「stop 后 ffmpeg 进程数 = 0」靠它保证）：
   *   1. `SIGKILL` 直接子进程；
   *   2. **每 20ms 轮询 pid 存活，最多 200ms** —— 这就是“200ms 内可复现的确认方式”；
   *   3. 200ms 还没死 → `taskkill /PID <pid> /T /F` 杀整棵进程树，再轮询最多 1s。
   *
   * @returns {Promise<{pid:number|null, ms:number, forced:boolean, reason:string}>}
   */
  async function stopCapture(reason) {
    gen += 1;                 // 作废还在 init 的 start()
    const r = run;
    run = null;
    running = false;
    pipeline = null;
    needRestart = false;
    lastKeep = null;
    const pid = r && Number.isInteger(r.pid) ? r.pid : null;
    const t0 = Date.now();
    if (!r) {
      lastStop = { pid: null, ms: 0, forced: false, reason };
      return lastStop;
    }
    try { r.stop(); } catch { /* 已经没了 */ }

    let forced = false;
    // ① 200ms / 每 20ms：常规情况 ffmpeg 收到 SIGKILL 后几十毫秒内就没了
    while (Date.now() - t0 < 200) {
      if (pid === null || !pidAlive(pid)) break;
      await sleep(20);
    }
    // ② 还在 → 杀进程树，再确认
    if (pid !== null && pidAlive(pid)) {
      forced = true;
      await killTree(pid);
      const t1 = Date.now();
      while (Date.now() - t1 < 1000 && pidAlive(pid)) await sleep(20);
    }
    // ③ 收尾：等 `close`（stdout/stderr 释放），但不为它无限等
    await Promise.race([
      r.done.then(() => true).catch(() => true),
      sleep(1000),
    ]);
    lastStop = { pid, ms: Date.now() - t0, forced, reason };
    return lastStop;
  }

  /* ---------------- 结构转换 ---------------- */

  /**
   * pipeline 内部 sheet → CONTRACT §4 的 Sheet。
   *
   * 注意三件事：
   *  - `cells[].sx/sy` 用**未舍入**的比值（`screen.w / cell.pw`）。P1 的文本里按
   *    两位小数量（`4.81px`），但结构里保留精度，否则 `pw * sx` 会因为四舍五入偏出
   *    几个像素（798 格上 1920/798=2.406 → 2.41，乘回去差 3.2px）。
   *  - `frames[].bbox` 先由 `gridBox`（64×36 差分网格）换算；没有 gridBox 时，
   *    如果本张图最近有一次指纹级「可见变化」，把它的 bbox 挂到**最后一帧**上
   *    （`bboxSource:'fingerprint'`）。这是缺陷 1 的修复通道：判帧层看不到的小变化
   *   也要在交付里报出来，且 bbox 是屏幕物理像素。
   *  - 没有变化信息就是 `null` + `changed:false`，不拿整屏或上一张的框去凑。
   *
   * @param {object} src      pipeline sheet
   * @param {object|null} change 刚认领的指纹变化（`pickChange()` 的返回）
   */
  /**
   * 160×90 指纹的短摘要（8 位 hex，FNV-1a）。
   *
   * 调用方拿它判「还是同一屏」不用再要一张图（一张图 ≈222 token）；
   * 指纹只在检测帧上更新（`detectOnFrame`），`stop()` 之后重置为 null。
   */
  function fingerprintHash() {
    if (!fpCur) return null;
    let h = 0x811c9dc5;
    for (let i = 0; i < fpCur.length; i += 1) {
      h = Math.imul(h ^ fpCur[i], 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  function toSheet(src, change = null) {
    if (!src) return null;
    const scr = screenSizeSync();
    const screen = scr ? { w: scr.w, h: scr.h } : null;
    const rawFrames = Array.isArray(src.frames) ? src.frames : [];
    const rawCells = Array.isArray(src.cells) ? src.cells : [];
    const lastIdx = rawFrames.length - 1;

    const frames = rawFrames.map((f, i) => {
      let bbox = gridBoxToScreen(f.gridBox, screen);
      let bboxSource = bbox ? 'diff-grid' : null;
      // 指纹变化只挂最后一帧：它才是「此刻」的图，前面的历史帧照实报
      if (!bbox && change?.bbox && i === lastIdx) {
        bbox = { ...change.bbox };
        bboxSource = 'fingerprint';
      }
      return {
        t: f.t,
        tier: f.tier,
        changed: Boolean(bbox),
        bbox,
        bboxSource,
      };
    });

    const cells = rawCells.map((c, i) => {
      const pw = Number(c.pw) || 0;
      const ph = Number(c.ph) || 0;
      const cell = { px: c.px, py: c.py, pw, ph, tier: c.tier, sx: null, sy: null };
      if (screen && pw > 0 && ph > 0) {
        cell.sx = screen.w / pw;
        cell.sy = screen.h / ph;
      } else if (src.region === true) {
        // region 路径：帧像素 === 屏幕像素（P1 的约定）
        cell.sx = 1;
        cell.sy = 1;
      }
      return cell;
    });

    const changeBBox = unionRect(frames.map((f) => f.bbox));
    const changed = frames.filter((f) => f.changed).length;

    return {
      w: src.w,
      h: src.h,
      png: src.png,
      /** 这一张覆盖的时间窗（管线相对秒，0 = 采集启动）。`process` 靠它算段间空白。 */
      from: src.from,
      to: src.to,
      text: buildText(src, { screen, cells, frames, changeBBox, changed }),
      cells,
      screen,
      frames,
      changeBBox,
      changed,
      /**
       * 附加诊断（不属于 CONTRACT §4 的硬字段）：本张图有没有用指纹通道认出变化。
       * 工具层可以忽略；测试用它确认“不是靠放宽判帧阈值蒙到的”。
       */
      /** 160×90 指纹摘要（8 位 hex）：判「还是这一屏」用它，不必再要图。 */
      fingerprint: fingerprintHash(),
      detect: change?.bbox
        ? {
          source: 'fingerprint',
          cells: change.cells ?? null,
          peak: change.peak ?? null,
          grid: [FP_W, FP_H],
        }
        : null,
    };
  }

  /**
   * 交付文本。**坐标部分全部由 vendor/display.js 生成**（P1 补丁的原话）：
   *
   *     屏幕 1920×1080（物理像素）· 屏幕坐标 = @原点 + 图内坐标 × 每图素
   *       1. 0.0s · 399×225 · @(0,0) 每图素 4.81px · 1 档
   *       2. 0.0s · 399×225 · @(399,0) 每图素 4.81px · 变化 (320,180,640,360) · 1 档
   *     变化：1/2 帧有变化 · 并集 屏幕(320,180,640,360)
   *
   * 2026-11-09 起不再输出「音轨条 30px」：本插件不录音，那条 30px 是废格。
   */
  function buildText(src, view) {
    const lines = [];
    const head = coordHeader();
    if (head) lines.push(head);
    lines.push(`画面 ${fmtSec(src.from)}–${fmtSec(src.to)}s · ${src.w}×${src.h}`
      + ` · ${view.frames.length} 帧`);
    view.frames.forEach((f, i) => {
      const c = view.cells[i];
      const coord = frameCoord(src, i);
      const bits = [
        `  ${i + 1}. ${fmtSec(f.t)}s`,
        c ? `${c.pw}×${c.ph}` : '?×?',
      ];
      if (coord?.text) bits.push(coord.text);
      if (f.bbox) {
        bits.push(`变化 (${f.bbox.x},${f.bbox.y},${f.bbox.w},${f.bbox.h})`
          + (f.bboxSource === 'fingerprint' ? '·细差' : ''));
      }
      bits.push(`${f.tier} 档`);
      lines.push(bits.join(' · '));
    });
    if (view.changed && view.changeBBox) {
      const b = view.changeBBox;
      lines.push(`变化：${view.changed}/${view.frames.length} 帧有变化 · 并集 屏幕(${b.x},${b.y},${b.w},${b.h})`);
    } else if (view.changed) {
      // 理论上不会出现（changed 就是由 bbox 推的），留一行保证“有变化必有数字”
      lines.push(`变化：${view.changed}/${view.frames.length} 帧有变化`);
    } else {
      lines.push('变化：无');
    }
    return lines.join('\n');
  }

  function fmtSec(v) {
    return Number.isFinite(v) ? v.toFixed(1) : '?';
  }

  /** 立刻截断出图（“此刻”那一帧，不判变化、不排队）。 */
  function flushOnce(why) {
    try {
      return pipeline?.flushNow?.(null, why) ?? null;
    } catch (e) {
      lastError = `flushNow: ${e?.message ?? e}`;
      return null;
    }
  }

  /* ---------------- 公开 API ---------------- */

  /**
   * 重启采集/管线（换档、或发现尺寸不符时）。
   *
   * **代次语义**（2026-11-09 缺陷 B）：`stop()` 可能正好落在重启链中间 ——
   * 如果不管它就继续 `start()`，会冒出一根没人收的 ffmpeg（e2e 收尾实测残留 1 个）。
   * 所以这里要核两道代次：
   *   1. 进门前：调用方（watch）拿到 `myGen` 之后若已经有人 `stop()`，直接放弃；
   *   2. `stopCapture()` 之后：若这段时间里又变了代，也放弃 `start()`。
   * 两个并发 watch 共用同一个 Promise，避免两根管线互相踩。
   *
   * @param {number} myGen 调用方看到 `running` 那一刻的代次
   */
  function ensurePipeline(myGen) {
    if (restartPromise) return restartPromise;
    restartPromise = (async () => {
      if (gen !== myGen) return false;     // 排队期间有人 stop() 过：不要再起采集
      const my = gen;
      await stopCapture('restart');
      if (gen !== my + 1) return false;    // 期间被 stop() 作废 → 不重启
      try {
        await start();
      } catch (e) {
        lastError = `restart: ${e?.message ?? e}`;
        return false;
      }
      return running;
    })().finally(() => { restartPromise = null; });
    return restartPromise;
  }

  /**
   * 指纹认到变化后的统一交付：等落定 → 拿合并簇 → 截「此刻」那张。
   *
   * @param {number} t0 本次 watch 的起点（回看窗口基准）
   * @param {object} rec `pickChange()` 认到的变化（合并失败时兜底用它）
   * @returns {Promise<object|null>}
   */
  async function deliverChange(t0, rec, within = null) {
    await waitSettled();
    const merged = pickChange(t0, within) ?? rec;
    const now = flushOnce('change');
    if (!now) return null;
    consumeChange();
    return toSheet(now, merged);
  }

  /**
   * 取一张图。
   *
   * 语义（CONTRACT §4）：
   *  - 有现成的（采集侧攒好的）就取最老那张，一张都没有就**等**到 `seconds`；
   *  - 到点还没有成图 → 把“此刻那一帧”截出来交出去 —— **无变化也一定在 seconds 内返回一张**；
   *  - `untilChanged: true` → **画面第一次动就立刻**截断返回；变化有两条通道，
   *    小变化/动作刚做完的回看走指纹通道（见文件头），大变化仍走判帧层；
   *  - 采集已经停了 → 返回 `null`，**不抛**（重启由调用方显式 `start()`）。
   *
   * @param {{seconds?:number, untilChanged?:boolean}} [req]
   * @returns {Promise<object|null>}
   */
  async function watch({ seconds = 3, untilChanged = false, within = null, signal = null } = {}) {
    const capSec = Math.max(0.05, Number(seconds) || 0);
    if (signal?.aborted) return null;

    if (!startedOnce) {
      try { await start(); } catch (e) { lastError = `start: ${e?.message ?? e}`; return null; }
    }
    if (signal?.aborted) return null;
    if (!running) return null;
    // 这一代采集还在跑的快照：重启链要拿它核对“期间有没有被 stop()”
    const myGen = gen;

    // 换档 / 换尺寸：管线参数是建的时候定死的，只能重开
    const want = SIZES[quality] ?? SIZES[DEFAULT_QUALITY];
    if (needRestart || !pipeline
      || pipeline.constants.width !== want[0] || pipeline.constants.height !== want[1]) {
      const ok = await ensurePipeline(myGen);
      // `stop()` 在重启链中间插进来时这里拿到 false —— 直接交 null，**不要**再起采集
      if (!ok || !running) return null;
      if (signal?.aborted) return null;
    }

    const t0 = Date.now();
    const deadline = t0 + capSec * 1000;

    /**
     * 进入 watch 先看「刚变过没有」。
     *
     * `act` 的动作是同步返回的：等调用方走到 `watch`，画面早就变了（`type()` 的
     * clipboard-paste 只花一次调用）。没有这段回看，验证永远报 changed:0。
     */
    if (untilChanged) {
      const recalled = pickChange(t0, within);
      if (recalled) {
        const sheet = await deliverChange(t0, recalled, within);
        if (sheet) return sheet;
      }
    }

    // 判帧层“第一次变化”的旧基准：进入 watch 时最近那一帧的时间戳。
    const startT = pipeline?.lastFrame?.t ?? -Infinity;
    while (Date.now() < deadline && !signal?.aborted) {
      const got = pipeline?.take?.() ?? null;
      if (got) {
        const boxed = (got.frames ?? []).some((f) => f.gridBox);
        const extra = boxed ? null : pickChange(t0, within);
        if (!untilChanged || boxed || extra) {
          /**
           * `untilChanged` + 指纹变化 + 队列里那张没有差分框：队列那张可能是**变化之前**
           * 截的（冷启动 `oneShot` 留下的图、或旧档位余量），拿它出门就是“bbox 指着
           * 新窗口、图里却没有新窗口”。改为丢队列、交此刻那一帧。
           */
          if (untilChanged && extra) {
            const sheet = await deliverChange(t0, extra, within);
            if (sheet) return sheet;
          }
          if (extra) consumeChange();
          return toSheet(got, extra);
        }
        // 帧数不够 / 不含变化：放回队首继续等（queueDepth=1，取出后队列必空，restore 会成功）
        pipeline?.restore?.(got);
      }

      if (untilChanged) {
        // ① 指纹细差：小变化，或 watch 开始前 recallMs 内刚发生的变化（缺陷 1 的修复通道）
        const rec = pickChange(t0, within);
        if (rec) {
          const sheet = await deliverChange(t0, rec, within);
          if (sheet) return sheet;
        }
        // ② 判帧层刚留下一帧且带差分框（`onKeep` 钩子）；
        // ③ **最近这一帧的瞬时差分框非 null** —— 判帧层把“前景停住”压掉时不会 keep，
        //    但画面确实变过，用这条兜住，才叫“第一次变化就返回”。
        const lf = pipeline?.lastFrame ?? null;
        const moving = lf && lf.mcRect && (lf.wall ?? 0) >= t0 && lf.t > startT;
        const kept = lastKeep?.gridBox && lastKeepAt >= t0;
        if (moving || kept) {
          const now = flushOnce('change');
          if (now) return toSheet(now);
        }
      }
      await pause(50, signal);
    }
    if (signal?.aborted) return null;

    // 到点：没有变化也要给一张（契约的硬语义）；但这段里刚变过就带上
    const now = flushOnce('timeout');
    if (!now) return null;
    const trailing = pickChange(t0, within);
    if (trailing) consumeChange();
    return toSheet(now, trailing);
  }

  /**
   * 看一段过程：**等满 `seconds`**，把管线这段时间里交出的每一张都收下来，
   * 最后按时间均匀抽 `maxSheets` 张交付。
   *
   * 与 `watch` 的分工（2026-12-01）：
   *  - `watch` 回答「现在什么样」：够帧数 / 一变就交，尽早返回；
   *  - `process` 回答「这一段都发生了什么」：装软件、批量导入、长加载这类**有开始有结束**
   *    的过程用这个看全程，不要拿 watch 一轮一轮地轮询。
   *
   * 为什么不能改为用 watch 轮询：
   *  1. watch 手里一有图就交卷 —— 变化快的开头几秒就返回，后面的报错还没出现；
   *  2. 两轮 watch 之间的空档**没人看**，一闪而过的弹窗正好漏在那；
   *  3. 每轮都是一次工具调用 + 一轮模型，60 秒的过程要 2–4 轮。
   *
   * 为什么不能把 watch 改成「一定等满」：`verify.mjs` 的动作后验证依赖 watch 的
   * 早返回语义，改掉会让每次点按验证都白等一个 timeout。
   *
   * @param {{seconds?:number, maxSheets?:number}} [req]
   * @returns {Promise<{watched:number, total:number, quiet:number, text:string, sheets:object[]}|null>}
   */
  async function process({ seconds = 30, maxSheets = 4, signal = null } = {}) {
    const capSec = Math.max(0.5, Number(seconds) || 0);
    const capSheets = Math.max(1, Math.trunc(Number(maxSheets)) || 4);
    if (signal?.aborted) return null;

    if (!startedOnce) {
      try { await start(); } catch (e) { lastError = `start: ${e?.message ?? e}`; return null; }
    }
    if (signal?.aborted) return null;
    if (!running) return null;
    const myGen = gen;
    const want = SIZES[quality] ?? SIZES[DEFAULT_QUALITY];
    if (needRestart || !pipeline
      || pipeline.constants.width !== want[0] || pipeline.constants.height !== want[1]) {
      const ok = await ensurePipeline(myGen);
      if (!ok || !running) return null;
      if (signal?.aborted) return null;
    }

    const t0 = Date.now();
    const deadline = t0 + capSec * 1000;
    const collected = [];   // { sheet, at }
    let lastT = -Infinity;  // 已收的最后一帧的管线时刻（收尾补张时去重）

    /*
     * 丢掉进入 process 之前管线里已攒好的图。
     *
     * 那张属于**上一次调用**（`watch` 取剩下的、或冷启动的 oneShot），不是这一段过程里的东西。
     * 不清的话它会被当成「第 1 段」，时间戳是 0.0s、单帧、无变化 —— 白占一张图 + 222 token，
     * 还让「收到几段」这个数字虚高（实测 demo 的首段就是它）。
     */
    while (pipeline?.take?.()) { /* drop */ }

    while (Date.now() < deadline && !signal?.aborted) {
      const got = pipeline?.take?.() ?? null;
      if (got) {
        const sheet = toSheet(got, null);
        if (sheet?.frames?.length) {
          /*
           * 冷启动的 oneShot 是**晚到**的：`start()` 回来时 ffmpeg 才刚起，第一帧要几百 ms
           * 后才落进队列 —— 上面那次清空已经跑过去了，于是它以「画面 0.0–0.0s · 1 帧」的样子
           * 冒头，白占一张图（实测工具层调 process 15s，段 1 就是它）。
           * 时间轴起点的单帧只可能是这个残留：正常成段要么 to > 0（过程里攒的），要么 ≥2 帧。
           */
          const isColdOneShot = sheet.frames.length === 1 && Number(sheet.to) <= 0.001;
          if (!isColdOneShot) {
            collected.push({ sheet, at: (Date.now() - t0) / 1000 });
            lastT = Math.max(lastT, Number.isFinite(sheet.to) ? sheet.to : -Infinity);
          }
        }
      }
      await pause(120, signal);
    }
    if (signal?.aborted) return null;

    // 收尾：最后一段可能还没攒满，补一张「此刻」；与已收内容重叠就丢（免得同一帧交两遍）
    const tail = flushOnce('process');
    if (tail) {
      const sheet = toSheet(tail, null);
      if (sheet?.frames?.length && !(Number(sheet.to) <= lastT + 1e-6)) {
        collected.push({ sheet, at: (Date.now() - t0) / 1000 });
      }
    }

    const watched = (Date.now() - t0) / 1000;
    if (!collected.length) {
      return {
        watched,
        total: 0,
        text: `过程：看了 ${fmtSec(watched)}s，没攒出任何一段`
          + `（一张图要 ≥3 帧、且距本张首帧 ≥15s 才成段；这段时间画面太静或太短）。`,
        sheets: [],
      };
    }

    /*
     * 段与段之间为什么留空 = 管线在这段时间**没攒够帧**（不是"画面没动"）。
     * 一开始这里报了「段间空白合计 Xs（画面没动）」，实测 demo 里画面每 2.5s 都在变，
     * 空白照样是 9s —— 因为一张图要攒 ≥3 帧且距首帧 ≥15s 才 flush。把"没落帧"说成
     * "没动"是错的判断，宁可不说：每段自己带着「画面 a–b s · N 帧」，模型按它自己算。
     */
    const picked = pickEvenly(collected, capSheets);
    const head = `过程：看了 ${fmtSec(watched)}s · 收到 ${collected.length} 段 → 交付 ${picked.length} 段`
      + (picked.length < collected.length ? '（按时间均匀抽；没抽中的段也发生过）' : '')
      + '\n（每段一张图，段内是这一段时间的多帧拼图；各段的时间是同一条轴。）';
    const body = picked.map((it, i) => {
      // 坐标口径只交代一次 —— 四段各贴一遍同样的头（「屏幕 1920×1080…」）纯属浪费
      const t = i === 0 ? it.sheet.text : String(it.sheet.text).replace(/^屏幕[^\n]*\n/, '');
      return `\n[段 ${i + 1}/${picked.length}] ${t}`;
    }).join('');
    return { watched, total: collected.length, text: `${head}${body}`, sheets: picked.map((it) => it.sheet) };
  }

  /**
   * 有现成的就立刻给，不等。没有就 `null`（不为了“非空”去截一张新图）。
   * @returns {Promise<object|null>}
   */
  async function peek() {
    if (!running || !pipeline || needRestart) return null;
    const got = pipeline.take() ?? null;
    if (!got) return null;
    const extra = pickChange(Date.now());
    if (extra) consumeChange();
    return toSheet(got, extra);
  }

  /**
   * 停采集 + 确认 ffmpeg 归零。之后 `watch` / `peek` 都返回 null。
   *
   * **代次作废 + 收尾循环**（缺陷 B）：先 `gen += 1` 把所有排队中的重启/启动作废，
   * 再反复确认 “没有 run 且没有在飞的 init”。重启链在 `ensurePipeline()` 里核对
   * 代次，所以 stop 之后不会再冒出一根 ffmpeg —— 这是 e2e 残留 1 个的根因。
   */
  async function stop() {
    startedOnce = true;
    gen += 1;                       // ① 先作废“已经排队的重启”
    for (let i = 0; i < 3; i += 1) {
      await stopCapture('stop');    // ② 再杀当前那根（它也会作废在飞的 start）
      // ③ 等可能在飞的 start() 收尾（它会自己看到 gen 变了而退出）
      if (initPromise) { try { await initPromise; } catch { /* 已经报过 */ } }
      if (!run) break;              // ④ 进程归零才算完
    }
    if (run) await stopCapture('stop');
    fpPlan = null;
    fpPrev = null;
    fpCur = null;
    recent = [];
    lastChange = null;
  }

  /**
   * 换清晰度（**下一次 watch 生效**：会重开采集，因为画布尺寸是建管线时定死的）。
   * @param {'low'|'standard'|'high'|'ultra'} q
   */
  function setQuality(q) {
    if (!SIZES[q]) throw new Error(`unknown quality: ${q}（可选 ${Object.keys(SIZES).join(' / ')}）`);
    if (q === quality) return;
    quality = q;
    needRestart = true;
    // 旧档位排队里的图已经没意义了，取掉 —— 免得 peek 交出一张旧尺寸的图
    if (pipeline) { let g = pipeline.take(); while (g) g = pipeline.take(); }
  }

  function status() {
    const scr = screenSizeSync();
    return {
      // —— 契约要求的六项 ——
      running,
      fps: cfg.fps,
      quality,
      screen: scr ? { w: scr.w, h: scr.h, via: scr.via ?? null } : null,
      frames,
      uptimeMs: running ? Date.now() - startedAt : 0,
      // —— 附加（排查用，不属于交付图）——
      engine,
      ffmpeg: ffmpeg ? ffmpeg.path : null,
      ffmpegSource: ffmpeg ? ffmpeg.source : null,
      pending: pipeline?.pending ?? 0,
      error: lastError,
      lastStop: lastStop ? { ...lastStop } : null,
      /**
       * 指纹差分自检：测试/报告靠它确认“细差通道真的在工作”，
       * 而不是把判帧阈值放宽后“看起来变了”。事件计数自上次 `start()` 起累计。
       */
      detect: cfg.detect
        ? {
          enabled: true,
          grid: [FP_W, FP_H],
          cellDiff: cfg.detect.cellDiff,
          minCells: cfg.detect.minCells,
          recallMs: cfg.detect.recallMs,
          events: changeEvents,
          deliveredWall: deliveredWall || null,
          recent: recent.length,
          last: lastChange
            ? { at: lastChange.wall, t: lastChange.t, cells: lastChange.cells, peak: lastChange.peak, bbox: lastChange.bbox }
            : null,
        }
        : { enabled: false },
      /** 判帧层最近一帧的即时状态（`mcRect` = 瞬时差分框，排查“为什么没报变化”）。 */
      lastFrame: pipeline?.lastFrame ?? null,
    };
  }

  return { start, watch, process, peek, stop, status, setQuality };
}
