/**
 * vision.mjs —— 把图片真的送进模型（0.56.0）。
 *
 * 为什么要有这个文件：0.55.0 之前**整条链路只有文字** —— `see shot` 只回文件路径、`file read`
 * 见到二进制直接说读不出，模型能力再强也看不到一个像素。这里补的就是那一步：
 * 把磁盘上的图片读成 OpenAI 兼容的 `image_url` 内容块（base64 data URL），并顺着
 * `messages[].content = [{type:'text'}, {type:'image_url'}]` 发出去。
 *
 * 三条不写在别处的取舍：
 *   1. **先缩再发**：视觉模型的计价按像素算，一张 4K 截图 base64 之后能动辄 10 MB。
 *      超过 `MAX_RAW_BYTES` 就借随包 ffmpeg 缩到长边 1568、转 JPEG（视觉模型的标准尺度）。
 *      ffmpeg 找不到时**不硬发**，超大的那张记成 skipped 并在回执里说清。
 *   2. **格式要挑**：PNG / JPEG / WEBP / GIF 原样发；BMP 之类网关普遍不收，统一转 JPEG。
 *      按**文件头**判类型，不信扩展名（客户会把截图存成 .png 其实是 jpg）。
 *   3. **超预算丢最老的，不丢最新的**（0.86.0，照 DSH）：一轮下来截图几十张，全塞进去又贵又慢；
 *      以前是「满了就把刚截的扔掉」—— 模型当场瞎掉，接着瞎试。现在按「高水位 + 量子」只省略**更早**的，
 *      换成一行占位（带原图路径），最新的图永远进得来。见 `offloadPrefixCount` / `applyImageBudget`。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';

import { resolveFfmpeg } from '../see/vendor/binaries.js';

/**
 * 一次请求里最多保留几张图（0.86.0，口径照 DSH 的 `maxImagesPerRequest`）。
 *
 * 为什么不是 4：4 张是 0.56.0 拍的脑袋数，一路截屏 5 张就撞，撞了还丢最新那张 —— 长任务必然瞎。
 * 真正的边界在下面那条字节预算，张数给大只是「不人为设限」。
 */
export const DEFAULT_MAX_IMAGES = 600;
/**
 * 图片字节高水位（base64 之后）：20 MiB —— 与 DSH 内联回退的 `maxInlineRequestImageBytes` 同口径。
 *
 * 为什么不是 DSH 的 128 MiB：DSH 走 Files API 传 file-id，请求体里只有引用；我们只能 base64 内联，
 * 每步整份重发，128 MiB 的 base64（≈170 MB）任何网关都吃不下，反而把每次请求拖成几十秒。
 * 20 MiB 配 1568 长边 JPEG：实测两张真截图 data URL 长 202 227 / 425 223 字符 → 实际留 49–105 张。
 */
export const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** 张数 / 字节的移除量子（照 DSH 的 `imageOffloadCountQuantum` / `inlineImageOffloadByteQuantum`）。 */
export const IMAGE_COUNT_QUANTUM = 20;
export const IMAGE_BYTE_QUANTUM = 5 * 1024 * 1024;
/**
 * 单次工具调用最多附几张（MCP 侧 `--max-images` 是 4，这里再兜一道）：
 * 那是**一次调用**的上限，不是一轮的预算 —— 跨步不累计。
 */
export const MAX_IMAGES_PER_CALL = 4;
/** 长边上限：视觉模型编码器的工作尺度，再大只是白付 token。 */
export const MAX_EDGE = 1568;
/** 原图小于这个字节数就直接发（不折腾一次转码）。 */
export const MAX_RAW_BYTES = 700 * 1024;
/** 缩不了（没有 ffmpeg）时还愿意硬发的上限。 */
export const MAX_PASS_BYTES = 3_500 * 1024;

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff']);

/** 扩展名像不像图片 —— **只是第一道筛**，真类型看文件头（`sniffMime`）。 */
export function isImagePath(path) {
  if (!path) return false;
  return IMAGE_EXT.has(extname(String(path)).toLowerCase());
}

/**
 * 按文件头认图片类型（不信扩展名）。
 * @returns {string} `image/png` / `image/jpeg` / `image/webp` / `image/gif` / `image/bmp` / ''（认不出）
 */
export function sniffMime(buffer) {
  if (!buffer || buffer.length < 12) return '';
  const b = buffer;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  return '';
}

/** 网关（以及多数视觉模型）普遍只认这几种。 */
const OK_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** 转码缓存目录：同一张图第二轮不再缩一遍（`<状态目录>\shots\vision\`，人也能去翻）。 */
function cacheDir(statePath) {
  const dir = join(statePath || join(tmpdir(), 'seeact'), 'shots', 'vision');
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* 只读位置：退到临时目录 */
  }
  return dir;
}

const fingerprint = (path, stat) => createHash('sha1').update(`${path}|${stat.size}|${stat.mtimeMs}`).digest('hex').slice(0, 16);

/** ffmpeg 转一张：长边压到 `MAX_EDGE`、JPEG 质量 4（≈ 每天截图 200–400 KB）。 */
function shrinkWithFfmpeg({ src, out, ffmpegPath }) {
  const scale = `scale='if(gt(iw,${MAX_EDGE}),${MAX_EDGE},iw)':'if(gt(ih,${MAX_EDGE}),${MAX_EDGE},ih)':force_original_aspect_ratio=decrease`;
  const args = ['-y', '-loglevel', 'error', '-i', src, '-frames:v', '1', '-vf', scale, '-q:v', '4', out];
  return new Promise((resolve) => {
    execFile(ffmpegPath, args, { windowsHide: true, timeout: 60_000 }, (error) => {
      if (!error && existsSync(out)) resolve({ ok: true });
      else resolve({ ok: false, error: String(error?.message ?? 'ffmpeg 转码失败') });
    });
  });
}

/**
 * 把一张图变成 `image_url` 内容块。
 * @param {string} path 图片绝对路径
 * @param {{statePath?:string, ffmpegPath?:string}} [opts]
 * @returns {Promise<{ok:boolean, part?:object, info?:object, reason?:string}>}
 *   `part` 直接塞进 messages 的内容数组；`info` 是给人看的一行（哪张、多大）。
 */
export async function imagePart(path, { statePath = '', ffmpegPath = '' } = {}) {
  const src = String(path || '');
  if (!src) return { ok: false, reason: '没有路径' };
  let stat;
  try {
    stat = statSync(src);
  } catch {
    return { ok: false, reason: `文件不在了：${src}` };
  }
  if (!stat.isFile()) return { ok: false, reason: `不是文件：${src}` };
  if (!stat.size) return { ok: false, reason: `空文件：${src}` };

  let buffer;
  try {
    buffer = readFileSync(src);
  } catch (error) {
    return { ok: false, reason: `读不出来：${error?.message ?? error}` };
  }
  const mime = sniffMime(buffer);
  if (!mime) return { ok: false, reason: `不是图片（文件头认不出）：${src}` };

  const small = stat.size <= MAX_RAW_BYTES && OK_MIME.has(mime);
  if (small) {
    return {
      ok: true,
      part: { type: 'image_url', image_url: { url: `data:${mime};base64,${buffer.toString('base64')}`, detail: 'auto' } },
      info: { path: src, mime, bytes: stat.size, converted: false },
    };
  }

  // 大图 / 网关不收的格式：先借 ffmpeg 缩一次（转码结果按内容指纹缓存）。
  const name = `vision-${fingerprint(src, stat)}.jpg`;
  const out = join(cacheDir(statePath), name);
  let converted = false;
  if (!existsSync(out)) {
    const picked = ffmpegPath || resolveFfmpeg().path;
    const result = picked ? await shrinkWithFfmpeg({ src, out, ffmpegPath: picked }) : { ok: false, error: '没有 ffmpeg' };
    converted = result.ok === true;
    if (!converted) {
      // 缩不了：还愿意硬发就发，发不动就如实说（别悄悄漏掉一张图）。
      if (stat.size <= MAX_PASS_BYTES && OK_MIME.has(mime)) {
        return {
          ok: true,
          part: { type: 'image_url', image_url: { url: `data:${mime};base64,${buffer.toString('base64')}`, detail: 'auto' } },
          info: { path: src, mime, bytes: stat.size, converted: false },
        };
      }
      return { ok: false, reason: `太大又缩不了（${Math.round(stat.size / 1024)} KB，${mime}）：${result.error}` };
    }
  }
  let outBuffer;
  try {
    outBuffer = readFileSync(out);
  } catch (error) {
    return { ok: false, reason: `缩好的图读不出来：${error?.message ?? error}` };
  }
  return {
    ok: true,
    part: { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${outBuffer.toString('base64')}`, detail: 'auto' } },
    info: { path: src, mime: 'image/jpeg', bytes: outBuffer.length, converted: true, from: mime },
  };
}

/** 图块 → 它来自哪个磁盘文件（省略时占位里要写路径，模型/人都能回去再看）。 */
const partOrigin = new WeakMap();

/**
 * 一批路径 → 内容块。**不抛错**：拿不到的那张记进 `skipped`，由调用方写进回执
 * （静默吞掉一张客户的截图 = 模型凭空少看一半画面，比报错糟）。
 *
 * @param {string[]} paths
 * @param {{statePath?:string, ffmpegPath?:string, limit?:number}} [opts]
 * @returns {Promise<{parts:object[], used:object[], skipped:{path:string,reason:string}[], overflow:string[]}>}
 */
export async function buildImageParts(paths, { statePath = '', ffmpegPath = '', limit = MAX_IMAGES_PER_CALL } = {}) {
  const list = (Array.isArray(paths) ? paths : [])
    .map((path) => String(path ?? '').trim())
    .filter(Boolean);
  const parts = [];
  const used = [];
  const skipped = [];
  const overflow = [];
  for (const path of list) {
    if (parts.length >= limit) {
      overflow.push(path);
      continue;
    }
    const one = await imagePart(path, { statePath, ffmpegPath });
    if (one.ok) {
      parts.push(one.part);
      used.push(one.info);
      partOrigin.set(one.part, { path: one.info.path, bytes: one.info.bytes });
    } else {
      skipped.push({ path, reason: one.reason || '拿不到' });
    }
  }
  return { parts, used, skipped, overflow };
}

/**
 * 配置 → 一次请求的图片预算（张数 / 字节 / 两个量子）。
 * 数值本身在 config.mjs 里已经夹过一遍，这里再兜一道默认值，方便直接调 vision 的测试。
 */
export function imageBudget(config) {
  const count = Number(config?.visionImages);
  const megabytes = Number(config?.visionImageMB);
  const maxImages = Number.isFinite(count) && count > 0 ? Math.round(count) : DEFAULT_MAX_IMAGES;
  const maxBytes = Number.isFinite(megabytes) && megabytes > 0 ? Math.round(megabytes * 1024 * 1024) : DEFAULT_MAX_IMAGE_BYTES;
  return {
    maxImages,
    maxBytes,
    // 量子跟着预算走（默认 600 张 → 20 张；20 MB → 5 MB），小预算时退到 1，别把整批都删掉。
    countQuantum: Math.max(1, Math.min(IMAGE_COUNT_QUANTUM, Math.round(maxImages / 30))),
    byteQuantum: Math.max(1, Math.min(IMAGE_BYTE_QUANTUM, Math.round(maxBytes / 4))),
  };
}

/**
 * 要省略最老的几张 —— 照着 DSH `dsh-llm` 的 `offloadedImagePrefixCount` 抄的：
 * 超出多少按**整量子**向上取整再移，所以每加一张新图不会都改写一次前缀（那会毁掉 KV cache）。
 *
 * @param {number[]} lengths 每张图在请求里的字节数（base64 之后的长度），**从老到新**
 * @param {{maxImages?:number, maxBytes?:number, countQuantum?:number, byteQuantum?:number}} budget
 * @returns {number} 从最老开始要省略几张（0 = 不用动）
 */
export function offloadPrefixCount(lengths, budget = {}) {
  const list = Array.isArray(lengths) ? lengths : [];
  const total = list.reduce((sum, bytes) => sum + (Number(bytes) || 0), 0);
  const excessCount = budget.maxImages === undefined ? 0 : Math.max(0, list.length - budget.maxImages);
  const excessBytes = budget.maxBytes === undefined ? 0 : Math.max(0, total - budget.maxBytes);
  if (excessCount === 0 && excessBytes === 0) return 0;
  const countQuantum = budget.countQuantum ?? 1;
  const byteQuantum = budget.byteQuantum ?? 1;
  const removeCount = excessCount === 0 ? 0 : Math.ceil(excessCount / countQuantum) * countQuantum;
  const removeBytes = excessBytes === 0 ? 0 : Math.ceil(excessBytes / byteQuantum) * byteQuantum;
  let count = 0;
  let removedBytes = 0;
  for (const imageBytes of list) {
    const byteTargetMet = removeBytes === 0
      || (byteQuantum === 1 ? removedBytes >= removeBytes : removedBytes > removeBytes);
    if (count >= removeCount && byteTargetMet) break;
    removedBytes += Number(imageBytes) || 0;
    count += 1;
  }
  return count;
}

/** 一张图被省略后留在请求里的那行字（有原图路径就写上去，人和模型都能回去看）。 */
function offloadText(part) {
  const origin = partOrigin.get(part);
  return origin?.path ? `（更早的一张图已省略，原因：请求里的图太多；原图仍在：${origin.path}）` : '（更早的一张图已省略，原因：请求里的图太多）';
}

/**
 * 把请求里**最老**的图换成一行文字占位，直到回到预算内（0.86.0）。
 *
 * 和 0.84.1 那个「满了就不再附图」的区别只在丢谁：这里丢最老的、永远留最新的 ——
 * 模型接下来要动的是**当前**画面，历史截图只对「刚才那步发生了什么」有用，占位里留路径就够了。
 *
 * 就地改 `messages`（调用方拿的就是同一个数组，续跑接着用）；返回改了哪些、省了多少字节。
 *
 * @param {object[]} messages OpenAI 兼容的消息数组（会被就地修改）
 * @param {{maxImages?:number, maxBytes?:number, countQuantum?:number, byteQuantum?:number}} budget
 * @returns {{removed:number, bytes:number, kept:number, total:number, paths:string[]}}
 */
export function applyImageBudget(messages, budget = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const occurrences = [];
  for (const message of list) {
    if (!Array.isArray(message?.content)) continue;
    message.content.forEach((part, index) => {
      if (part?.type !== 'image_url') return;
      occurrences.push({ message, index, part, bytes: String(part?.image_url?.url ?? '').length });
    });
  }
  const removed = offloadPrefixCount(occurrences.map((item) => item.bytes), budget);
  if (!removed) return { removed: 0, bytes: 0, kept: occurrences.length, total: occurrences.length, paths: [] };

  const victims = occurrences.slice(0, removed);
  const selected = new Set(victims.map((item) => item.part));
  const touched = new Set(victims.map((item) => item.message));
  for (const message of touched) {
    message.content = message.content.map((part) => (selected.has(part) ? { type: 'text', text: offloadText(part) } : part));
  }
  const paths = victims.map((item) => partOrigin.get(item.part)?.path).filter(Boolean);
  const bytes = victims.reduce((sum, item) => sum + item.bytes, 0);
  return { removed, bytes, kept: occurrences.length - removed, total: occurrences.length, paths };
}

/** 给人看的一句话：「2 张图（1.1 MB）会一起发给模型」。 */
export function imageSummary(used, { empty = '没有图片' } = {}) {
  const list = Array.isArray(used) ? used : [];
  if (!list.length) return empty;
  const bytes = list.reduce((sum, item) => sum + (Number(item?.bytes) || 0), 0);
  const size = bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${list.length} 张图片（${size}）`;
}

/** 消息里有没有图片块 —— 回退判据用它（别拿字符串猜）。 */
export function hasImageParts(messages) {
  return (Array.isArray(messages) ? messages : []).some(
    (message) => Array.isArray(message?.content) && message.content.some((part) => part?.type === 'image_url'),
  );
}

/**
 * 去掉所有图片块，换成一行文字占位。
 * 端点不收图片时走这里：**同一轮还要接着跑**，所以不能丢消息，只能降级。
 */
export function stripImageParts(messages) {
  let dropped = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!Array.isArray(message?.content)) continue;
    const texts = message.content.filter((part) => part?.type === 'text').map((part) => String(part.text ?? ''));
    const images = message.content.filter((part) => part?.type === 'image_url');
    if (!images.length) continue;
    dropped += images.length;
    const note = `（这一轮本来有 ${images.length} 张图片，但当前模型/网关不收图片，只有文字。）`;
    const text = [...texts, note].filter(Boolean).join('\n');
    if (message.role === 'user') message.content = text;
    else message.content = text || note;
  }
  return dropped;
}

/**
 * 端点是不是「不收图片」这一类拒绝。
 * 只有在**这一轮确实带了图**的时候才问这个问题 —— 别把普通的 400 也当成图片的问题重试。
 */
export function looksLikeVisionRejection(error) {
  const status = Number(error?.status) || 0;
  if (![400, 413, 415, 422, 500].includes(status)) return false;
  const body = `${error?.body ?? ''} ${error?.message ?? ''}`.toLowerCase();
  return /image|vision|multimodal|multi-modal|content.*(array|parts)|image_url|图片|图像/.test(body);
}
