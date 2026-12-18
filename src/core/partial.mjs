/**
 * 「部分结果」的统一口径（B2 · 2026-12-14 · 照 DSH 0.3.0：读不全要明说不完整）。
 *
 * 为什么单独一个模块：截断说明其实早就到处都有了 —— find 写「还有更多已截断」、ocr 写「还有 N 行」、
 * grid 写「共 N，只列前 M」。问题是这些句子都是**各处顺手拼的中文**：机器读不出来，于是
 *   ① 界面标不了「这一次只是半份数据」；
 *   ② 断点 / 复盘分不清「这条结论是全量看来的」还是「只看了前 10 条就下结论」；
 *   ③ 想统一措辞得改五个文件，改完也没人保证新加的地方会写。
 *
 * 所以这里只做三件事（**纯函数、没有 IO**，谁都能测）：
 *   · `partialOf(reason, shown, total)` —— 规整成一个对象，字段名固定（`reason / shown / total`）；
 *   · `partialLine(p)` —— 一句中文，只讲事实（怎么补救由调用点自己说，各家语气不同）；
 *   · `hasPartial(x)` —— 判「这条回执是不是部分的」，认 `{partial:{…}}` 也认裸对象。
 *
 * 口径：**只在真的少给了东西时才标**。全量给齐了（或者本来就没有上限）不标 —— 标多了就等于没标，
 * 模型会学会忽略它（跟「狼来了」一个道理）。
 */

/** 少给东西的五种来路。加新的就加在这里，别在调用点自己编字符串。 */
export const PARTIAL_REASONS = Object.freeze([
  'truncated', // 命中/元素太多，只给了前 N 个
  'lines', // 逐行文本（OCR）只给了前 N 行
  'frames', // 过程观察要 N 帧，实际只交得出 M 帧
  'capped', // 撞到硬上限（返回行数 / 节点数 / 结果条数）
  'skipped', // 中间跳过了 N 项没读
]);

const REASON_SET = new Set(PARTIAL_REASONS);

/** 干净的非负整数，别的一律当「不知道」。 */
function count(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 规整成 `{reason, shown, total?}`；`shown` 说不清就返回 `null`（宁可不说，也别报个假数）。
 *
 * @param {string} reason 见 `PARTIAL_REASONS`；不认识的按 `truncated` 收（老调用点会传各种词）
 * @param {number} shown  实际给了多少（条 / 行 / 帧）
 * @param {number} [total] 本来有多少；不知道就不传（**别填 0 冒充**）
 * @returns {{reason: string, shown: number, total?: number} | null}
 */
export function partialOf(reason, shown, total) {
  const got = count(shown);
  if (got === null) return null;
  const key = String(reason ?? '').trim();
  const out = { reason: REASON_SET.has(key) ? key : 'truncated', shown: got };
  const all = count(total);
  // total 小于等于 shown 时不算「少给了」（调用点常把「本来就这些」也传进来）
  if (all !== null && all > got) out.total = all;
  return out;
}

/**
 * 一句中文事实。只讲「给了多少 / 本来多少」，**不给补救建议** ——
 * 建议各家自己写（find 要「换 query」，ocr 要「调 maxLines」，语气本来就不一样）。
 *
 * @param {{reason: string, shown: number, total?: number}|null|undefined} partial
 * @returns {string} 没有 partial 就回空串（拼句子时可以无脑 `${partialLine(p)}`）
 */
export function partialLine(partial) {
  if (!partial || count(partial.shown) === null) return '';
  const shown = count(partial.shown);
  const total = count(partial.total);
  const of = total !== null ? `（共 ${total}）` : '';
  switch (partial.reason) {
    case 'lines':
      return `只给了前 ${shown} 行${of} —— 后面的行还没看`;
    case 'frames':
      return `要 ${total ?? '?'} 帧、只交得出 ${shown} 帧 —— 中间那段没看`;
    case 'capped':
      return `到上限 ${shown}${of} —— 可能还有更多`;
    case 'skipped':
      return `跳过了 ${shown} 项没读`;
    case 'truncated':
    default:
      return `只给了前 ${shown} 个${of} —— 还有没给的，**别当全量**`;
  }
}

/**
 * 这条回执是不是「部分结果」。认两种形状：`{partial:{…}}`（meta）与裸 `{reason,shown}`。
 * 给出口（`tools.mjs`）、事件（`loop.mjs`）、界面共用一句判据，省得各写各的。
 */
export function hasPartial(value) {
  if (!value || typeof value !== 'object') return false;
  const inner = value.partial && typeof value.partial === 'object' ? value.partial : value;
  return count(inner.shown) !== null && typeof inner.reason === 'string';
}
