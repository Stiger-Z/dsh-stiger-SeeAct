/**
 * ocr-match.mjs — OCR 结果的**纯函数**匹配层（0.11.10 起从 src/index.js 拆出）。
 *
 * 拆的原因：这四个概念（归一 / 编辑距离 / 容错词窗 / 近似行）是纯粹的文字比对，不碰引擎、
 * 不碰窗口，却和三个工具定义挤在 2 200 行的 index.js 里；测试要 import 宿主入口文件才能碰到它们。
 * 现在这里没有副作用、可以单独测（`node tools\test-ocr-match.mjs`），index.js 只负责接线。
 *
 * 四路优先级固定：后端词组 → 精确词窗 → 容错词窗（编辑距离）→ 近似行（0.11.9）。
 * 后一路**只在前一路全落空时**才用，且命中要带标记（fuzzy / approx），绝不冒充精确命中。
 */

/** 文字比对前的归一：去掉所有空白（含全角空格）。 */
function squeezeText(value) {
  return String(value ?? '').replace(/[\s\u3000]+/g, '');
}

/**
 * 在**词**这一级找 needle：把一行的词拼起来（忽略空白）再定位，然后取覆盖这段的词的并集包围盒。
 *
 * 为什么不能只按行取点：Windows OCR 把「BBBB two 2222」当成**一行**，行的包围盒从行首开始，
 * 按行点就是点行首 —— 2026-11-09 这条回归第一次跑就踩到了（结果光标落在行首而不是 two 上）。
 * 精确到词才不会「看着像点对了」。
 */
function wordRunHit(line, needle) {
  const words = Array.isArray(line?.words) ? line.words : [];
  if (!words.length) return null;
  let joined = '';
  const spans = [];
  for (const word of words) {
    const text = squeezeText(word?.text);
    if (!text) continue;
    spans.push({ from: joined.length, to: joined.length + text.length, word });
    joined += text;
  }
  const at = lowerText(joined).indexOf(lowerText(needle));
  if (at < 0) return null;
  const end = at + needle.length;
  const covering = spans.filter((span) => span.to > at && span.from < end).map((span) => span.word);
  return unionOfWords(covering);
}

/** 一组词的并集包围盒（屏幕物理像素）；任何一个词缺坐标就整组作废。 */
function unionOfWords(covering) {
  if (!covering.length) return null;
  const xs = covering.map((w) => Number(w.x));
  const ys = covering.map((w) => Number(w.y));
  const x2 = covering.map((w) => Number(w.x) + Number(w.width ?? 0));
  const y2 = covering.map((w) => Number(w.y) + Number(w.height ?? 0));
  if (![...xs, ...ys, ...x2, ...y2].every(Number.isFinite)) return null;
  return {
    text: covering.map((w) => String(w.text ?? '')).join(' '),
    box: {
      x: Math.min(...xs),
      y: Math.min(...ys),
      w: Math.max(...x2) - Math.min(...xs),
      h: Math.max(...y2) - Math.min(...ys),
    },
  };
}

/** Levenshtein：OCR 认错字是「替换/漏字/多字」，用编辑距离而不是相等比较。 */
function editDistance(a, b) {
  if (a === b) return 0;
  const n = a.length;
  const m = b.length;
  if (!n) return m;
  if (!m) return n;
  let prev = new Array(m + 1);
  let cur = new Array(m + 1);
  for (let j = 0; j <= m; j += 1) prev[j] = j;
  for (let i = 1; i <= n; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= m; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return prev[m];
}

/**
 * 允许的编辑距离。**短词不容错**：两个字的「确定」认错一个字就变成「取消」，
 * 那比找不到更危险（会点到错的按钮）。所以只给 3 字以上一点余量。
 */
function ocrTolerance(needle) {
  const len = needle.length;
  if (len <= 2) return 0;
  if (len <= 4) return 1;
  return Math.min(3, Math.floor(len / 3) + 1);
}

/** 比字一律不分大小写：Windows OCR 会在同一句话上反复变大小写（实测「ZEBRA」↔「ZEBPuAl」）。 */
function lowerText(value) {
  return String(value ?? '').toLowerCase();
}

/**
 * 容错版词窗匹配：滑一段连续词，看它拼起来和 needle 的编辑距离。
 *
 * 为什么需要（2026-11-10 金蝶实测）：自绘对话框上 OCR 把「确定」认成「确 业」，
 * 全串相等 → `OCR_TEXT_NOT_FOUND`，只能退回算坐标，10 分钟事故里最难的一段就是它。
 * 但容错的边界必须窄：只接受「窗口文字 = needle 差 ≤ ocrTolerance 个字符」，
 * 差得多宁可报找不到 —— 按烂字乱点比点不到更糟。
 */
function fuzzyWordRuns(line, needle) {
  const tol = ocrTolerance(needle);
  if (tol <= 0) return [];
  const words = Array.isArray(line?.words) ? line.words : [];
  if (!words.length) return [];
  const texts = words.map((word) => squeezeText(word?.text));
  const wanted = lowerText(needle);
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    if (!texts[i]) continue;
    let text = '';
    // 窗口长度上限：needle 长度 + 容错 + 1（多出来的字只能是 OCR 拆碎的）
    for (let j = i; j < words.length && text.length <= needle.length + tol; j += 1) {
      if (!texts[j]) continue;
      text += texts[j];
      if (text.length < Math.max(1, needle.length - tol)) continue;
      const distance = editDistance(lowerText(text), wanted);
      if (distance > tol) continue;
      const union = unionOfWords(words.slice(i, j + 1));
      if (union) out.push({ text: union.text, box: union.box, distance });
    }
  }
  return out;
}

/**
 * 近似行匹配：**只在前三路（后端词组 / 精确词窗 / 容错词窗）全都失败时**才兜底。
 *
 * 为什么需要（金蝶客户端实测，2026-11-10）：自绘工具栏把「新增」认成「新 業」——
 * 两个字里错一个，而 `ocrTolerance` 对两字词故意给 0（防「确定」被认成「取消」），
 * 于是只能人工退回「单字 + ocrNth」。这里补一条**带锚的降级**，把那次人工降级自动化：
 *   ① 首字必须完全相同（意图锚点）—— 首字都认错时宁可报找不到，绝不乱点；
 *   ② 整行去空白后的长度和 query 只差 ≤1（长行里凑出来的相似字符不算）；
 *   ③ 编辑距离 0 < d ≤ min(2, ocrTolerance+1)（两字词 = 只容错一个字）。
 * 命中带 `approx:true`，输出明写「近似命中」，绝不冒充精确命中。
 */
function approxLineHit(line, needle) {
  const len = needle.length;
  if (len < 2) return null;
  const words = Array.isArray(line?.words) ? line.words : [];
  if (!words.length) return null;
  const squeezed = squeezeText(words.map((word) => squeezeText(word?.text)).join(''));
  if (!squeezed || Math.abs(squeezed.length - len) > 1) return null;
  if (lowerText(squeezed[0]) !== lowerText(needle[0])) return null;
  const tol = Math.min(2, Math.max(1, ocrTolerance(needle) + (len <= 2 ? 1 : 0)));
  const distance = editDistance(lowerText(squeezed), lowerText(needle));
  if (distance <= 0 || distance > tol) return null;
  const union = unionOfWords(words);
  if (!union) return null;
  return { text: union.text, box: union.box, distance };
}

/**
 * 把一次 OCR 的原始结果摊成「候选字框」：后端已拼好的词组 + 本端精确词窗 + 本端容错词窗。
 * 三路都要，是因为后端只回前 3 处命中、且它只做「忽略空白的包含」——容错只能在这边补。
 */
/**
 * 后端把一整行当命中交回来时（`matched[].word.text` = 行文本、包围盒 = 行框），
 * 按 query 在行文本里的字符位置把框**收窄到这段字**。
 *
 * 为什么必须收（2026-11-18 test-ocr-click 实测）：Notepad 第 3 行
 * 「CCCC three 3333」被后端整行命中，`ocrAnchor:'left'` 从行首 +8px 取点 →
 * 光标落在**第 1 列**，而 three 的词首在第 6 列。中心锚点只是碰巧落在词附近
 * （行中心 118.5 vs 词中心 123），左/右锚点会稳定点错。
 *
 * 只做**逐字等长**的字符比例映射（OCR 行文本与 query 都按原文比较），
 * 容错/近似命中不改框 —— 认错字时宁可按原框点，也不按猜出来的位置点。
 */
function narrowBoxToNeedle(text, box, needle) {
  const line = String(text ?? '');
  const wanted = String(needle ?? '');
  if (!line || !wanted || wanted.length >= line.length) return null;
  if (!box || !(Number(box.w) > 0) || !Number.isFinite(Number(box.x))) return null;
  const at = lowerText(line).indexOf(lowerText(wanted));
  if (at < 0) return null;
  const start = at / line.length;
  const share = wanted.length / line.length;
  return {
    x: Number(box.x) + Number(box.w) * start,
    y: Number(box.y),
    w: Number(box.w) * share,
    h: Number(box.h),
  };
}

function collectOcrHits(raw, needle) {
  const hits = [];
  const seen = new Set();
  const wanted = lowerText(needle);
  const push = (text, box, extra = {}) => {
    if (!box || ![box.x, box.y, box.w, box.h].every(Number.isFinite)) return;
    const key = `${box.x},${box.y},${box.w},${box.h}`;
    if (seen.has(key)) return;
    seen.add(key);
    const exact = lowerText(squeezeText(text)) === wanted;
    hits.push({ text: String(text ?? ''), exact, box, ...extra });
    // 整行命中再补一条「只覆盖 query 那段字」的候选：左/右锚点才有词首/词尾可点。
    // 它只算“局部命中”（narrowed），不算整串 exact —— 否则会压过工具栏里真正的整串同名，
    // 2026-11-23 金蝶“审核”就是这样点到筛选条的。只对原文逐字包含成立的行做，容错命中不收窄。
    if (!exact) {
      const narrow = narrowBoxToNeedle(text, box, needle);
      if (narrow) {
        const nkey = `${narrow.x},${narrow.y},${narrow.w},${narrow.h}`;
        if (!seen.has(nkey)) {
          seen.add(nkey);
          hits.push({ text: String(needle), exact: false, box: narrow, narrowed: true, ...extra });
        }
      }
    }
  };
  // ① 后端已经按「忽略空白」把命中词拼成词组：先用它给的词组包围盒
  for (const hit of Array.isArray(raw?.matched) ? raw.matched : []) {
    const box = hit?.boundingBox ?? {};
    push(hit?.word?.text ?? hit?.line ?? '', { x: box.x, y: box.y, w: box.width, h: box.height }, { control: hit?.control ?? null });
  }
  // ② 后端只回前 3 处；不够就自己在词表里再扫一遍（同一套忽略空白的口径）
  const lines = Array.isArray(raw?.lines) ? raw.lines : [];
  for (const line of lines) {
    const exact = wordRunHit(line, needle);
    if (exact) push(exact.text, exact.box);
  }
  // ③ 容错词窗：OCR 认错/漏字时才走到这里，命中会带 fuzzy + distance
  if (!hits.some((hit) => hit.exact)) {
    for (const line of lines) {
      for (const fuzzy of fuzzyWordRuns(line, needle)) {
        push(fuzzy.text, fuzzy.box, { fuzzy: true, distance: fuzzy.distance });
      }
    }
  }
  // ④ 近似行：前三路一个都没命中才走到这里（碎字「新 業」← 「新增」就是这条救回来的）
  if (!hits.length) {
    for (const line of lines) {
      const approx = approxLineHit(line, needle);
      if (approx) push(approx.text, approx.box, { approx: true, distance: approx.distance });
    }
  }
  return hits;
}

export {
  squeezeText,
  lowerText,
  editDistance,
  ocrTolerance,
  wordRunHit,
  unionOfWords,
  fuzzyWordRuns,
  approxLineHit,
  collectOcrHits,
};
