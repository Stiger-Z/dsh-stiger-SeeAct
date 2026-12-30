/**
 * ocr-paddle.mjs —— 认字的第二条路：PP-OCRv6_small（ONNX Runtime）+ 自己写的预处理与解码。
 *
 * 为什么要它（实测数字见 `00、DSH助手\reports\OCR中文乱码-放大2倍-2026-11-16.md`）：
 *   · 系统 OCR（`Windows.Media.Ocr`，`vendor\scripts\windows-uia.ps1` 里的 `Invoke-Ocr`）在见行自己的窗口上
 *     同一批界面词 **35/47**（帧 1：8/22 → 放大 2× 才 16/22；帧 2：19/25）；Tesseract 34/47（更差，别换）；
 *   · 飞桨的 PP-OCRv6_small 同样两帧 **47/47**，1:1 也有 46/47。
 *
 * 三条硬约束（决定了这一份代码长什么样）：
 *   1. **封条（Node SEA）打包不了原生 addon** —— 所以 JS 进 blob、`onnxruntime-node` 与模型**随包落磁盘**，
 *      用 `createRequire(<绝对路径>)` 从 `vendor\paddle-ocr\runtime` 取（已实测：SEA 里加载 + 推理 PASS）。
 *   2. **不做首跑下载**（用户 2026-11-16 拍板「离线模型一律随包」）—— 缺文件就明确说缺哪个、跑哪个脚本。
 *   3. **不吃 `@napi-rs/canvas`**（26 MB 原生件，只为解一张 PNG 不值）—— 下面自己解 PNG（zlib.inflateSync + 反滤波）。
 *
 * 这里是**飞桨导出的 ONNX 模型**跑在 ONNX Runtime 上，不是 paddlepaddle 引擎本体（本机没有 cp314 轮子，
 * 见报告 §11）。前处理/后处理参数照 `rapidocr` 的站点配置抄，逐条写在常量旁边，改之前先看报告。
 *
 * 输出约定：`recognizePng()` 回的是**图片像素坐标**的行框；折回屏幕坐标是 `uia.mjs` 的事。
 */
import { createRequire } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { EngineError } from './ps-bridge.mjs';
import { installRoot } from '../core/paths.mjs';

// ---------------------------------------------------------------- 参数（照 rapidocr 的 config.yaml）

const DET_LIMIT = 736; // det.limit_side_len + limit_type: min —— 短边缩到 736（不放大超过它也缩）
const DET_THRESH = 0.3; // det.thresh
const BOX_THRESH = 0.5; // det.box_thresh（框内平均概率）
const UNCLIP_RATIO = 1.6; // det.unclip_ratio（框外扩，按面积/周长算）
const REC_H = 48; // rec.rec_img_shape 的高
const REC_MAX_W = 1600; // 宽度按 48 × 宽高比现算；上限只防超长行把内存拉爆
const OCR_SCALE = 2; // 认字前放大倍数（1:1 时 11–13 px 的中文两套引擎都掉字）
const MAX_UPSCALED_PIXELS = 12_000_000; // 与 PS 侧 Expand-ImageForOcr 同一封顶（≈36 MB 位图）
const CHANNELS = [2, 1, 0]; // RGB → BGR：飞桨按 OpenCV 的 BGR 训练；喂错通道会得到「很自信的乱码」

// ---------------------------------------------------------------- 随包目录

/** 随包根：`vendor\paddle-ocr\`（源码树、插件包、封条包三种布局都由 installRoot() 统一）。 */
export function paddleVendorDir() {
  return join(installRoot(), 'vendor', 'paddle-ocr');
}

const RUNTIME_DIR = () => join(paddleVendorDir(), 'runtime');
const MODEL_FILES = () => ({
  det: join(paddleVendorDir(), 'models', 'PP-OCRv6_det_small.onnx'),
  rec: join(paddleVendorDir(), 'models', 'PP-OCRv6_rec_small.onnx'),
  dict: join(paddleVendorDir(), 'models', 'ppocrv6_dict.txt'),
});

/**
 * 随包件齐不齐 —— `doctor`、`ocr()` 选路、报错文案都用这一份判断，别在别处再拼一套路径。
 * 不抛错：缺什么就列在 `missing` 里，让调用方决定是退系统 OCR 还是直接报。
 */
export function paddleStatus() {
  const dir = paddleVendorDir();
  const models = MODEL_FILES();
  const runtime = join(RUNTIME_DIR(), 'node_modules', 'onnxruntime-node');
  const missing = [];
  if (!existsSync(join(runtime, 'package.json'))) missing.push('runtime\\node_modules\\onnxruntime-node');
  if (!existsSync(join(runtime, 'bin', 'napi-v6', 'win32', 'x64', 'onnxruntime_binding.node'))) {
    missing.push('runtime\\node_modules\\onnxruntime-node\\bin\\napi-v6\\win32\\x64');
  }
  for (const [key, file] of Object.entries(models)) {
    if (!existsSync(file)) missing.push(`models\\${file.split('\\').pop()}`);
  }
  let bytes = 0;
  if (missing.length === 0) {
    for (const file of Object.values(models)) {
      try { bytes += statSync(file).size; } catch { /* 查不到就当没体积 */ }
    }
  }
  return {
    ok: missing.length === 0,
    dir,
    runtime,
    models,
    missing,
    modelBytes: bytes,
    // 装回包要跑的那条命令（报错文案里带上，别让人去翻文档）
    installHint: 'powershell -NoProfile -ExecutionPolicy Bypass -File tools\\install-paddle-ocr.ps1 -From <另一台机器的 vendor\\paddle-ocr>',
  };
}

// ---------------------------------------------------------------- PNG 解码

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * 解一张 PNG 成 `{ w, h, rgb: Uint8Array(3*w*h) }`。
 *
 * 只支持截图真会出现的那几种：8/16 位、非隔行、灰度 / 灰度+α / RGB / RGBA / 调色板。
 * 隔行（Adam7）与 1/2/4 位直接报清楚 —— GDI+ 与 PrintWindow 存出来的都不是那些，猜着解只会更难查。
 */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new EngineError('ENGINE_DOWN', 'ocr-paddle: 不是 PNG 文件（截图应该是 PNG）');
  }
  let pos = 8;
  let ihdr = null;
  let palette = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      ihdr = {
        w: data.readUInt32BE(0),
        h: data.readUInt32BE(4),
        depth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!ihdr) throw new EngineError('ENGINE_DOWN', 'ocr-paddle: PNG 里没有 IHDR');
  const { w, h, depth, colorType, interlace } = ihdr;
  if (!w || !h) throw new EngineError('ENGINE_DOWN', `ocr-paddle: PNG 尺寸不合法 ${w}x${h}`);
  if (interlace !== 0) throw new EngineError('ENGINE_DOWN', 'ocr-paddle: 隔行 PNG 不支持（截图不会有）');
  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) throw new EngineError('ENGINE_DOWN', `ocr-paddle: PNG 颜色类型 ${colorType} 不支持`);
  if (depth !== 8 && depth !== 16) {
    throw new EngineError('ENGINE_DOWN', `ocr-paddle: PNG 位深 ${depth} 不支持（只认 8/16）`);
  }
  if (idat.length === 0) throw new EngineError('ENGINE_DOWN', 'ocr-paddle: PNG 没有 IDAT');
  const raw = inflateSync(Buffer.concat(idat));

  const bytesPerSample = depth / 8;
  const bpp = channels * bytesPerSample; // 每像素字节（反滤波要按这个算左邻）
  const stride = w * bpp;
  if (raw.length < (stride + 1) * h) {
    throw new EngineError('ENGINE_DOWN', `ocr-paddle: PNG 数据不完整（${raw.length} < ${(stride + 1) * h}）`);
  }
  const pixels = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? pixels[dst + i - bpp] : 0;
      const b = y > 0 ? pixels[up + i] : 0;
      const c = y > 0 && i >= bpp ? pixels[up + i - bpp] : 0;
      let v;
      switch (filter) {
        case 0: v = x; break; // None
        case 1: v = x + a; break; // Sub
        case 2: v = x + b; break; // Up
        case 3: v = x + ((a + b) >> 1); break; // Average
        case 4: { // Paeth
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          throw new EngineError('ENGINE_DOWN', `ocr-paddle: PNG 第 ${y} 行滤波器 ${filter} 不认识`);
      }
      pixels[dst + i] = v & 0xff;
    }
  }

  // 统一成 RGB 三通道（16 位取高字节 —— 截图是 8 位，16 位只是不炸）
  const rgb = new Uint8Array(w * h * 3);
  const step = bytesPerSample; // 8 位 1、16 位 2（取第一个字节 = 高字节）
  for (let i = 0, p = 0; i < w * h; i++, p += step) {
    const o = i * bpp;
    let r;
    let g;
    let b;
    if (colorType === 0 || colorType === 4) {
      r = g = b = pixels[o];
    } else if (colorType === 3) {
      const idx = pixels[o] * 3;
      r = palette ? palette[idx] : 0;
      g = palette ? palette[idx + 1] : 0;
      b = palette ? palette[idx + 2] : 0;
    } else {
      r = pixels[o];
      g = pixels[o + step];
      b = pixels[o + 2 * step];
    }
    rgb[i * 3] = r;
    rgb[i * 3 + 1] = g;
    rgb[i * 3 + 2] = b;
  }
  return { w, h, rgb };
}

/** 双线性放大（整数倍最干净；非整数倍也能用）。放大是为了让 rec 看到更多像素，算法挑哪个实测都 47/47。 */
export function upscaleBilinear(img, factor) {
  const f = Number(factor);
  if (!(f > 1)) return img;
  const nw = Math.max(1, Math.round(img.w * f));
  const nh = Math.max(1, Math.round(img.h * f));
  const out = new Uint8Array(nw * nh * 3);
  const xr = img.w / nw;
  const yr = img.h / nh;
  for (let y = 0; y < nh; y++) {
    const sy = (y + 0.5) * yr - 0.5;
    let y0 = Math.floor(sy);
    if (y0 < 0) { y0 = 0; }
    let y1 = y0 + 1;
    if (y1 > img.h - 1) y1 = img.h - 1;
    // 边缘夹住权重（不夹会用负权重外插，边上一列像素发黑/发亮）
    const wy = y0 === y1 ? 0 : Math.min(1, Math.max(0, sy - y0));
    const row0 = y0 * img.w;
    const row1 = y1 * img.w;
    for (let x = 0; x < nw; x++) {
      const sx = (x + 0.5) * xr - 0.5;
      let x0 = Math.floor(sx);
      if (x0 < 0) { x0 = 0; }
      let x1 = x0 + 1;
      if (x1 > img.w - 1) x1 = img.w - 1;
      const wx = x0 === x1 ? 0 : Math.min(1, Math.max(0, sx - x0));
      const i00 = (row0 + x0) * 3;
      const i01 = (row0 + x1) * 3;
      const i10 = (row1 + x0) * 3;
      const i11 = (row1 + x1) * 3;
      const o = (y * nw + x) * 3;
      for (let c = 0; c < 3; c++) {
        const top = img.rgb[i00 + c] + (img.rgb[i01 + c] - img.rgb[i00 + c]) * wx;
        const bot = img.rgb[i10 + c] + (img.rgb[i11 + c] - img.rgb[i10 + c]) * wx;
        out[o + c] = Math.round(top + (bot - top) * wy);
      }
    }
  }
  return { w: nw, h: nh, rgb: out };
}

// ---------------------------------------------------------------- 前处理 / 后处理

const norm = (v) => v / 127.5 - 1; // (v/255 - 0.5) / 0.5

/** det 输出张量：短边缩到 736，边长取 32 的整数倍（与 rapidocr 的 `resize` 一致）。 */
function detPreprocess(img) {
  const ratio = DET_LIMIT / Math.max(img.w, img.h);
  const rw = Math.max(32, Math.floor((img.w * ratio) / 32) * 32);
  const rh = Math.max(32, Math.floor((img.h * ratio) / 32) * 32);
  const n = rw * rh;
  const tensor = new Float32Array(3 * n);
  const xr = img.w / rw;
  const yr = img.h / rh;
  for (let y = 0; y < rh; y++) {
    const sy = (y + 0.5) * yr - 0.5;
    let y0 = Math.floor(sy);
    if (y0 < 0) { y0 = 0; }
    let y1 = y0 + 1;
    if (y1 > img.h - 1) y1 = img.h - 1;
    const wy = y0 === y1 ? 0 : Math.min(1, Math.max(0, sy - y0));
    const row0 = y0 * img.w;
    const row1 = y1 * img.w;
    for (let x = 0; x < rw; x++) {
      const sx = (x + 0.5) * xr - 0.5;
      let x0 = Math.floor(sx);
      if (x0 < 0) { x0 = 0; }
      let x1 = x0 + 1;
      if (x1 > img.w - 1) x1 = img.w - 1;
      const wx = x0 === x1 ? 0 : Math.min(1, Math.max(0, sx - x0));
      const i00 = (row0 + x0) * 3;
      const i01 = (row0 + x1) * 3;
      const i10 = (row1 + x0) * 3;
      const i11 = (row1 + x1) * 3;
      const idx = y * rw + x;
      for (let c = 0; c < 3; c++) {
        const cc = CHANNELS[c];
        const top = img.rgb[i00 + cc] + (img.rgb[i01 + cc] - img.rgb[i00 + cc]) * wx;
        const bot = img.rgb[i10 + cc] + (img.rgb[i11 + cc] - img.rgb[i10 + cc]) * wx;
        tensor[c * n + idx] = norm(top + (bot - top) * wy);
      }
    }
  }
  return { tensor, rw, rh, scaleX: img.w / rw, scaleY: img.h / rh };
}

/** 2×2 膨胀（rapidocr `use_dilation: true`）：把挨着的字粘成一行，别一个字一个框。 */
function dilate2x2(mask, w, h) {
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      out[i] = 1;
      if (x + 1 < w) out[i + 1] = 1;
      if (y + 1 < h) {
        out[i + w] = 1;
        if (x + 1 < w) out[i + w + 1] = 1;
      }
    }
  }
  return out;
}

/** 8 连通连通域 → 轴对齐外接框。桌面 UI 文字都是横排，够用且比 minAreaRect+pyclipper 少一层依赖。 */
function components(mask, w, h) {
  const seen = new Uint8Array(mask.length);
  const stack = new Int32Array(mask.length + 1);
  const boxes = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const start = y * w + x;
      if (!mask[start] || seen[start]) continue;
      let sp = 0;
      stack[sp++] = start;
      seen[start] = 1;
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      while (sp > 0) {
        const i = stack[--sp];
        const cy = (i / w) | 0;
        const cx = i - cy * w;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx;
            if (nx < 0 || nx >= w) continue;
            const ni = ny * w + nx;
            if (mask[ni] && !seen[ni]) {
              seen[ni] = 1;
              stack[sp++] = ni;
            }
          }
        }
      }
      boxes.push({ x1: minX, y1: minY, x2: maxX + 1, y2: maxY + 1 });
    }
  }
  return boxes;
}

/** det 概率图 → 原图坐标的文本框（阈值 / 平均分 / unclip，最后按行再按 x 排）。 */
function detPostprocess(prob, pw, ph, scaleX, scaleY, imgW, imgH) {
  let maxV = 0;
  for (let i = 0; i < prob.length; i++) if (prob[i] > maxV) maxV = prob[i];
  // 导出的图可能是 logits（少数版本），概率图就跳过 —— 光看最大值决定要不要 sigmoid
  if (maxV > 1.0001 || maxV < 0) {
    for (let i = 0; i < prob.length; i++) prob[i] = 1 / (1 + Math.exp(-prob[i]));
  }
  const mask = new Uint8Array(pw * ph);
  for (let i = 0; i < prob.length; i++) mask[i] = prob[i] > DET_THRESH ? 1 : 0;

  const out = [];
  for (const b of components(dilate2x2(mask, pw, ph), pw, ph)) {
    const bw = b.x2 - b.x1;
    const bh = b.y2 - b.y1;
    if (bw < 3 || bh < 3) continue;
    let sum = 0;
    for (let y = b.y1; y < b.y2; y++) {
      for (let x = b.x1; x < b.x2; x++) sum += prob[y * pw + x];
    }
    const score = sum / (bw * bh);
    if (score < BOX_THRESH) continue;
    const d = (bw * bh * UNCLIP_RATIO) / (2 * (bw + bh));
    const x1 = Math.max(0, Math.round((b.x1 - d) * scaleX));
    const y1 = Math.max(0, Math.round((b.y1 - d) * scaleY));
    const x2 = Math.min(imgW, Math.round((b.x2 + d) * scaleX));
    const y2 = Math.min(imgH, Math.round((b.y2 + d) * scaleY));
    if (x2 - x1 < 4 || y2 - y1 < 4) continue;
    out.push({ x1, y1, x2, y2, score });
  }
  out.sort((a, b) => (Math.abs(a.y1 - b.y1) <= 8 ? a.x1 - b.x1 : a.y1 - b.y1));
  return out;
}

/** 裁一块 → 高 48、宽按宽高比现算（夹到 REC_MAX_W）→ NCHW 归一化。 */
function recCrop(img, box) {
  const cw = box.x2 - box.x1;
  const ch = box.y2 - box.y1;
  const tw = Math.min(REC_MAX_W, Math.max(8, Math.round((cw / ch) * REC_H)));
  const n = tw * REC_H;
  const tensor = new Float32Array(3 * n);
  const xr = cw / tw;
  const yr = ch / REC_H;
  for (let y = 0; y < REC_H; y++) {
    const sy = box.y1 + (y + 0.5) * yr - 0.5;
    let y0 = Math.floor(sy);
    if (y0 < box.y1) y0 = box.y1;
    let y1 = y0 + 1;
    if (y1 > box.y2 - 1) y1 = box.y2 - 1;
    const wy = y0 === y1 ? 0 : Math.min(1, Math.max(0, sy - y0));
    for (let x = 0; x < tw; x++) {
      const sx = box.x1 + (x + 0.5) * xr - 0.5;
      let x0 = Math.floor(sx);
      if (x0 < box.x1) x0 = box.x1;
      let x1 = x0 + 1;
      if (x1 > box.x2 - 1) x1 = box.x2 - 1;
      const wx = x0 === x1 ? 0 : Math.min(1, Math.max(0, sx - x0));
      const i00 = (y0 * img.w + x0) * 3;
      const i01 = (y0 * img.w + x1) * 3;
      const i10 = (y1 * img.w + x0) * 3;
      const i11 = (y1 * img.w + x1) * 3;
      const idx = y * tw + x;
      for (let c = 0; c < 3; c++) {
        const cc = CHANNELS[c];
        const top = img.rgb[i00 + cc] + (img.rgb[i01 + cc] - img.rgb[i00 + cc]) * wx;
        const bot = img.rgb[i10 + cc] + (img.rgb[i11 + cc] - img.rgb[i10 + cc]) * wx;
        tensor[c * n + idx] = norm(top + (bot - top) * wy);
      }
    }
  }
  return { tensor, tw };
}

// ---------------------------------------------------------------- 字典 / 会话

/** 字典：`blank` 在 0、每字一行、末尾补空格（CTC 的 `character_list` 顺序）。 */
export function loadDict(dictPath) {
  const chars = readFileSync(dictPath, 'utf8').split(/\r?\n/);
  while (chars.length > 0 && chars[chars.length - 1] === '') chars.pop();
  return ['blank', ...chars, ' '];
}

let ortPromise = null;
function loadOrt() {
  // 绝对路径 require：封条里不能按包名解析（blob 里没有 node_modules）
  if (!ortPromise) {
    ortPromise = import('node:module').then(({ createRequire: req }) => {
      const pkg = join(RUNTIME_DIR(), 'node_modules', 'onnxruntime-node', 'package.json');
      return req(pkg)('onnxruntime-node');
    });
  }
  return ortPromise;
}

let instancePromise = null;

/**
 * 拿（并缓存）一个识别器。第一次调用要建两个 session（实测 det 192 ms + rec 114 ms）。
 * @param {{vendorDir?:string}} [options]
 */
export function getPaddleOcr(options = {}) {
  if (options.vendorDir) return createPaddleOcr(options);
  instancePromise ??= createPaddleOcr(options).catch((err) => {
    instancePromise = null; // 失败别把坏状态钉死，下次还能重试
    throw err;
  });
  return instancePromise;
}

/** 真建一份（台架用；主路径走 `getPaddleOcr()` 的缓存）。 */
export async function createPaddleOcr(options = {}) {
  const dir = options.vendorDir ?? paddleVendorDir();
  const models = options.vendorDir
    ? {
      det: join(dir, 'models', 'PP-OCRv6_det_small.onnx'),
      rec: join(dir, 'models', 'PP-OCRv6_rec_small.onnx'),
      dict: join(dir, 'models', 'ppocrv6_dict.txt'),
    }
    : MODEL_FILES();
  const missing = Object.entries(models).filter(([, file]) => !existsSync(file)).map(([key]) => key);
  if (missing.length > 0) {
    throw new EngineError('ENGINE_DOWN', `ocr-paddle: 随包模型缺 ${missing.join('/')}（${dir}）`, {
      installHint: paddleStatus().installHint,
    });
  }
  const ort = await loadOrt();
  const dict = loadDict(models.dict);
  const [det, rec] = await Promise.all([
    ort.InferenceSession.create(models.det, { executionProviders: ['cpu'] }),
    ort.InferenceSession.create(models.rec, { executionProviders: ['cpu'] }),
  ]);

  /**
   * 认一张图（RGB 布局，坐标就是这张图的像素）。
   * @returns {Promise<Array<{text:string, score:number, box:{x1:number,y1:number,x2:number,y2:number}}>>}
   */
  async function recognize(img) {
    const pre = detPreprocess(img);
    const detOut = await det.run({
      [det.inputNames[0]]: new ort.Tensor('float32', pre.tensor, [1, 3, pre.rh, pre.rw]),
    });
    const map = detOut[det.outputNames[0]];
    const pw = map.dims[map.dims.length - 1];
    const ph = map.dims[map.dims.length - 2];
    const boxes = detPostprocess(
      Float32Array.from(map.data), pw, ph, pre.scaleX, pre.scaleY, img.w, img.h,
    );

    const items = [];
    for (const box of boxes) {
      const crop = recCrop(img, box);
      const out = await rec.run({
        [rec.inputNames[0]]: new ort.Tensor('float32', crop.tensor, [1, 3, REC_H, crop.tw]),
      });
      const result = out[rec.outputNames[0]];
      const steps = result.dims[1];
      const classes = result.dims[2];
      const data = result.data;
      let text = '';
      let prev = -1;
      let psum = 0;
      let pcnt = 0;
      for (let t = 0; t < steps; t++) {
        let best = -Infinity;
        let bestI = 0;
        const base = t * classes;
        for (let k = 0; k < classes; k++) {
          const v = data[base + k];
          if (v > best) {
            best = v;
            bestI = k;
          }
        }
        if (bestI !== 0 && bestI !== prev) {
          text += dict[bestI] ?? '';
          psum += best;
          pcnt++;
        }
        prev = bestI;
      }
      if (text.trim() === '') continue;
      items.push({ text, score: pcnt > 0 ? psum / pcnt : 0, box });
    }
    return items;
  }

  return { recognize, dict };
}

// ---------------------------------------------------------------- 对外：一张 PNG → 行

/**
 * 认一张 PNG（放大 → det/rec），返回**图片像素坐标**的行。
 * @param {string} pngPath
 * @param {{scale?:number, vendorDir?:string}} [options]
 * @returns {Promise<{text:string, lines:Array, factor:number, ms:number}>}
 */
export async function recognizePng(pngPath, options = {}) {
  const started = Date.now();
  const img = decodePng(readFileSync(pngPath));
  // 放大：小字认不准（1:1 时两套引擎都掉字），但整屏 OCR 有像素封顶，别把内存打爆
  let factor = Number(options.scale ?? OCR_SCALE);
  if (!(factor > 1)) factor = 1;
  if (img.w * img.h * factor * factor > MAX_UPSCALED_PIXELS) {
    factor = Math.max(1, Math.sqrt(MAX_UPSCALED_PIXELS / (img.w * img.h)));
  }
  const scaled = factor > 1.001 ? upscaleBilinear(img, factor) : img;
  const ocr = await getPaddleOcr(options.vendorDir ? { vendorDir: options.vendorDir } : {});
  const items = await ocr.recognize(scaled);
  const rows = items.map((item) => {
    const x1 = Math.floor(item.box.x1 / factor);
    const y1 = Math.floor(item.box.y1 / factor);
    const x2 = Math.ceil(item.box.x2 / factor);
    const y2 = Math.ceil(item.box.y2 / factor);
    return {
      text: item.text,
      score: item.score,
      x: Math.max(0, x1),
      y: Math.max(0, y1),
      width: Math.max(1, x2 - x1),
      height: Math.max(1, y2 - y1),
    };
  });
  return {
    text: rows.map((row) => row.text).join('\n'),
    lines: rows,
    factor: Math.round(factor * 1000) / 1000,
    ms: Date.now() - started,
  };
}
