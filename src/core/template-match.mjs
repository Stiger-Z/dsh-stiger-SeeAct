/**
 * template-match.mjs —— 纯 JS 模板匹配（NCC 归一化互相关），`see({action:"template"})` 的正文。
 *
 * 为什么要这一档（2026-11-26 用户定）：BOS 属性面板的「小图标 + 固定区域」用字认不准（OCR 会把图标认成
 * 「日」「□」），UIA/MSAA 又只给自绘表格的行列；而这类位置的判据其实很硬 —— **图标长什么样**。
 * 所以给「图标 PNG + 区域框 → 坐标 + 分数」，阈值 0.9 当自证：**不到 0.9 就是「不是它」，不许按坐标点**。
 *
 * 三条边界（先只做粗匹配，别偷偷放宽）：
 *  1. **不做旋转 / 缩放 / 透明度**：图标要按屏幕原尺寸截（模板本身就是截图里抠出来的那张）；
 *  2. **不引模板引擎、不落原生件**：PNG 解码复用 `engine/ocr-paddle.mjs` 里那份（自写的 zlib 反滤波），
 *     匹配是自己写的 NCC —— 封条（Node SEA）里能跑，离线能跑；
 *  3. **不做全屏暴力搜**：粗搜先按区域平均降采样（k = 模板短边/6，最多 8），再在候选点附近按 1:1 细化，
 *     分数报的是**细化后**那一档。区域给得越小越快，这是「给区域框」的第二个理由。
 *
 * 口径：分数是全局最优且经过非极大值抑制；`threshold` 由调用方给（默认 0.9），这里只报数、不替人决定放宽。
 */
import { readFileSync } from 'node:fs';
import { decodePng } from '../engine/ocr-paddle.mjs';

/** PNG 文件 → 灰度图 `{ gray: Float32Array, w, h }`（0..255；按 ITU-R BT.601 亮度）。 */
export function grayFromPngFile(path) {
  const img = decodePng(readFileSync(path));
  return grayFromPng(img);
}

/** 解码好的 `{ w, h, rgb }` → 灰度图。 */
export function grayFromPng(img) {
  const { w, h, rgb } = img;
  const gray = new Float32Array(w * h);
  for (let i = 0, j = 0; i < gray.length; i++, j += 3) {
    gray[i] = rgb[j] * 0.299 + rgb[j + 1] * 0.587 + rgb[j + 2] * 0.114;
  }
  return { gray, w, h };
}

/** 裁一块（越界直接报，不补边 —— 补边会让分数虚高）。 */
export function cropGray(img, rect) {
  const x = Math.max(0, Math.round(rect.x));
  const y = Math.max(0, Math.round(rect.y));
  const w = Math.round(rect.width ?? rect.w);
  const h = Math.round(rect.height ?? rect.h);
  if (!(w > 0 && h > 0) || x + w > img.w || y + h > img.h) {
    return { ok: false, error: 'REGION_OUT_OF_IMAGE', detail: `区域 ${x},${y} ${w}×${h} 超出图 ${img.w}×${img.h}` };
  }
  const out = new Float32Array(w * h);
  for (let row = 0; row < h; row++) {
    out.set(img.gray.subarray((y + row) * img.w + x, (y + row) * img.w + x + w), row * w);
  }
  return { ok: true, image: { gray: out, w, h } };
}

/** 区域平均下采样（任意比例，箱式）：把 (w,h) 缩到 (max(1,round(w*k)), max(1,round(h*k)))。 */
export function rescaleGray(img, factor) {
  const { gray, w, h } = img;
  if (Math.abs(factor - 1) < 1e-3) return img;
  const nw = Math.max(1, Math.round(w * factor));
  const nh = Math.max(1, Math.round(h * factor));
  const out = new Float32Array(nw * nh);
  const xStep = w / nw;
  const yStep = h / nh;
  for (let ny = 0; ny < nh; ny++) {
    const y0 = Math.floor(ny * yStep);
    const y1 = Math.max(y0 + 1, Math.min(h, Math.round((ny + 1) * yStep)));
    for (let nx = 0; nx < nw; nx++) {
      const x0 = Math.floor(nx * xStep);
      const x1 = Math.max(x0 + 1, Math.min(w, Math.round((nx + 1) * xStep)));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        const base = y * w;
        for (let x = x0; x < x1; x++) {
          sum += gray[base + x];
          n++;
        }
      }
      out[ny * nw + nx] = n > 0 ? sum / n : 0;
    }
  }
  return { gray: out, w: nw, h: nh };
}

/** 均值和离差平方和（NCC 的分母；模板只算一次）。 */
function stats(gray) {
  let sum = 0;
  for (let i = 0; i < gray.length; i++) sum += gray[i];
  const mean = gray.length > 0 ? sum / gray.length : 0;
  let varSum = 0;
  for (let i = 0; i < gray.length; i++) {
    const d = gray[i] - mean;
    varSum += d * d;
  }
  return { mean, varSum };
}

/**
 * 在 haystack 里按 1:1 滑 needle，返回最优的 topN 个位置（NCC）。
 *
 * 窗口的 Σv / Σv² 走积分图（O(1) 每格），互相关那一步仍然逐格乘 —— 模板小（几十像素）时这是最快的写法，
 * 别为了「看起来更数学」换成 FFT：这里窗口小、位置也不多，FFT 的常数项反而更贵。
 */
function nccTop(hay, hw, hh, nee, nw, nh, topN) {
  const { mean: tMean, varSum: tVar } = stats(nee);
  if (tVar < 1e-6) return { ok: false, error: 'TEMPLATE_FLAT' };
  const tStd = Math.sqrt(tVar);
  const nd = new Float32Array(nee.length);
  for (let i = 0; i < nee.length; i++) nd[i] = nee[i] - tMean;

  const W1 = hw + 1;
  const s1 = new Float64Array(W1 * (hh + 1));
  const s2 = new Float64Array(W1 * (hh + 1));
  for (let y = 0; y < hh; y++) {
    let row1 = 0;
    let row2 = 0;
    for (let x = 0; x < hw; x++) {
      const v = hay[y * hw + x];
      row1 += v;
      row2 += v * v;
      s1[(y + 1) * W1 + (x + 1)] = s1[y * W1 + (x + 1)] + row1;
      s2[(y + 1) * W1 + (x + 1)] = s2[y * W1 + (x + 1)] + row2;
    }
  }
  const rectSum = (arr, x, y) =>
    arr[(y + nh) * W1 + (x + nw)] - arr[y * W1 + (x + nw)] - arr[(y + nh) * W1 + x] + arr[y * W1 + x];

  const area = nw * nh;
  const out = [];
  let worst = -Infinity;
  for (let y = 0; y + nh <= hh; y++) {
    for (let x = 0; x + nw <= hw; x++) {
      const sum = rectSum(s1, x, y);
      const sq = rectSum(s2, x, y);
      const varW = sq - (sum * sum) / area;
      if (varW <= 1e-6) continue;
      let cross = 0;
      for (let r = 0; r < nh; r++) {
        const hb = (y + r) * hw + x;
        const nb = r * nw;
        for (let c = 0; c < nw; c++) cross += hay[hb + c] * nd[nb + c];
      }
      const score = cross / (Math.sqrt(varW) * tStd);
      if (out.length < topN) {
        out.push({ x, y, score });
        if (out.length === topN) {
          out.sort((a, b) => b.score - a.score);
          worst = out[out.length - 1].score;
        }
      } else if (score > worst) {
        out[out.length - 1] = { x, y, score };
        out.sort((a, b) => b.score - a.score);
        worst = out[out.length - 1].score;
      }
    }
  }
  return { ok: true, top: out };
}

/** 同一个位置反复报（相邻 1px 抖动）就只留最高分的那条。 */
function suppress(list, nw, nh) {
  const keep = [];
  const minDist = Math.max(2, Math.min(nw, nh) / 2);
  for (const hit of [...list].sort((a, b) => b.score - a.score)) {
    if (keep.some((k) => Math.abs(k.x - hit.x) < minDist && Math.abs(k.y - hit.y) < minDist)) continue;
    keep.push(hit);
  }
  return keep;
}

/**
 * 在 `hay`（整幅栅格）的 `region`（图内像素）里找 `needle`，返回屏幕无关的图内坐标。
 *
 * @param {{hay: {gray: Float32Array, w: number, h: number}, needle: {gray: Float32Array, w: number, h: number},
 *          region: {x: number, y: number, width: number, height: number},
 *          threshold?: number, maxMatches?: number}} opts
 * @returns {{ok: true, matches: Array<{x,y,width,height,score}>, best: number, threshold: number,
 *            scanned: {w: number, h: number, coarseStep: number, coarseCandidates: number}}
 *          | {ok: false, error: string, detail?: string, best?: number}}
 */
export function matchTemplate(opts) {
  const { hay, needle, region } = opts;
  const threshold = Number.isFinite(Number(opts.threshold)) ? Number(opts.threshold) : 0.9;
  const maxMatches = Math.max(1, Math.min(20, Number(opts.maxMatches) || 3));
  const cropped = cropGray(hay, region);
  if (!cropped.ok) return cropped;
  const area = cropped.image;
  const { w: nw, h: nh } = needle;
  if (nw < 4 || nh < 4) return { ok: false, error: 'TEMPLATE_TOO_SMALL', detail: `模板 ${nw}×${nh}，至少 4×4` };
  if (nw > area.w || nh > area.h) {
    return { ok: false, error: 'TEMPLATE_TOO_BIG', detail: `模板 ${nw}×${nh} 比区域 ${area.w}×${area.h} 还大` };
  }
  // 粗搜的降采样倍数：模板短边 6px 一档起步（再小就被平均糊没了），最多 8
  const coarseStep = Math.max(1, Math.min(8, Math.floor(Math.min(nw, nh) / 6)));

  let coarse = { ok: true, top: [] };
  if (coarseStep > 1) {
    const hayC = rescaleGray(area, 1 / coarseStep);
    const neeC = rescaleGray(needle, 1 / coarseStep);
    if (neeC.w < 4 || neeC.h < 4) {
      coarse = { ok: true, top: [] };
    } else {
      coarse = nccTop(hayC.gray, hayC.w, hayC.h, neeC.gray, neeC.w, neeC.h, Math.max(8, maxMatches * 4));
    }
  }
  if (!coarse.ok) return coarse;

  // 细化：在粗命中点附近 ±(coarseStep*2) 的整数位置按 1:1 再算一遍，取最高
  const candidates = [];
  if (coarse.top.length > 0) {
    const span = coarseStep * 2;
    for (const hit of coarse.top) {
      const cx = hit.x * coarseStep;
      const cy = hit.y * coarseStep;
      const x0 = Math.max(0, cx - span);
      const y0 = Math.max(0, cy - span);
      const x1 = Math.min(area.w - nw, cx + span);
      const y1 = Math.min(area.h - nh, cy + span);
      if (x1 < x0 || y1 < y0) continue;
      const sub = cropGray(area, { x: x0, y: y0, width: x1 - x0 + nw, height: y1 - y0 + nh });
      if (!sub.ok) continue;
      const fine = nccTop(sub.image.gray, sub.image.w, sub.image.h, needle.gray, nw, nh, 1);
      if (!fine.ok || fine.top.length === 0) continue;
      candidates.push({ x: x0 + fine.top[0].x, y: y0 + fine.top[0].y, score: fine.top[0].score });
    }
  }
  // 粗搜直接 1:1（模板太小，coarseStep=1）时这里补一遍全场
  if (coarseStep === 1) {
    const fine = nccTop(area.gray, area.w, area.h, needle.gray, nw, nh, Math.max(8, maxMatches * 4));
    if (!fine.ok) return fine;
    candidates.push(...fine.top);
  }
  if (candidates.length === 0) return { ok: false, error: 'NO_CANDIDATE', detail: '区域里全是纯色块（方差 0），NCC 无定义' };

  const kept = suppress(candidates, nw, nh).filter((hit) => hit.score >= threshold).slice(0, maxMatches);
  const best = Math.max(...candidates.map((c) => c.score));
  return {
    ok: true,
    matches: kept.map((hit) => ({
      x: Math.round(region.x + hit.x),
      y: Math.round(region.y + hit.y),
      width: nw,
      height: nh,
      score: Math.round(hit.score * 1000) / 1000,
    })),
    best: Math.round(best * 1000) / 1000,
    threshold,
    scanned: { w: area.w, h: area.h, coarseStep, coarseCandidates: coarse.top.length },
  };
}
