/**
 * 「把用户没说过的话当成他说的」检查（2026-11-24）。
 *
 * 为什么要有这一层：2026-11-24 17:53，用户只发了一句「我要做个PPT」，见行却答复
 * 「结构按你上一句「你定」的授权搭的」—— 用户从没说过「你定」。根因是技能里那句
 * 「只有原话『你定』才代搭结构，并在回执第一句写『结构按你授权搭的』」：模型把
 * 「授权」这件事自己填成了事实。提示词能改，但改不了模型一定照做，所以再加一道
 * 会失败的检查 —— 答复里声称「你说过 X」而 X 不在本会话用户原文里，就推回去重写。
 *
 * 判据（保守，宁可漏、不误伤）：
 *   ① 答复里有「按你上一句 / 按你说的 / 你说过 / 你授权」这类**声称用户说过什么**的字眼；
 *   ② 同一句里紧跟着一个引号片段（「」『』“”""）；
 *   ③ 该片段在本会话**用户消息原文**里找不到（去空白、去尾部标点后比对）。
 * 三条都成立才算编的。推回去的系统消息（「（系统：…」）不算用户说的话。
 *
 * 纯函数、只读；`tools\test-claim-guard.mjs` 钉住正反样本。
 */

const CLAIM = /(按你(上一?句|说的|原话)|你说过|你说的是|你原话|你授权)/;
const QUOTE = /[「“『"]([^」”』"]{1,80})[」”』"]/;
const INJECTED = /^（系统：/;

const norm = (text) => String(text ?? '').replace(/[\s　]+/gu, '').replace(/[。！？，、；：…]+$/u, '');

/** 用户消息可能是纯文本，也可能是 [{type:'text'}] 的内容数组（带图那轮）—— 只取文字部分。 */
function textOf(item) {
  if (typeof item === 'string') return item;
  const content = item?.content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part === 'object' ? String(part.text ?? '') : String(part ?? ''))).join('\n');
  }
  return String(content ?? '');
}

/**
 * @param {string} answer 模型这一轮的最终答复
 * @param {Array<string|{content?:string}>} userTexts 本会话用户消息（按顺序；系统推回的消息自动跳过）
 * @returns {{quote:string, claim:string}|null} 编的原话；没编返回 null
 */
export function findFabricatedQuote(answer, userTexts) {
  const text = String(answer ?? '');
  if (!text) return null;
  const corpus = (userTexts || [])
    .map(textOf)
    .filter((item) => item.trim() && !INJECTED.test(item.trim()))
    .map((item) => norm(item))
    .filter(Boolean);
  for (const match of text.matchAll(new RegExp(CLAIM.source, 'gu'))) {
    const rest = text.slice((match.index ?? 0) + match[0].length, (match.index ?? 0) + 200);
    const quoted = QUOTE.exec(rest);
    if (!quoted) continue;
    // 引号不在同一句里（中间有句号换行），就不算「引用他说的」—— 那是两件事。
    if (/[。！？\n]/u.test(rest.slice(0, quoted.index))) continue;
    const quote = norm(quoted[1]);
    if (!quote) continue;
    if (corpus.some((said) => said.includes(quote))) continue;
    return { quote: quoted[1].trim(), claim: match[0] };
  }
  return null;
}

/**
 * 推回去重写时说的话：不重复那句编的话，避免模型照抄。
 */
export function rewriteNudge() {
  return '（系统：你上面那句把用户**没说过的话**写成了「他说的」。本会话根本没有这句 —— '
    + '删掉那半句重说：不许把用户没说过的话放进引号，也不许写「按你授权」；'
    + '没授权就直说「这是我按默认搭的，不对你说一声」。改完直接给答复，不要再调工具。）';
}

/**
 * 推回去一次还改不掉时，附在答复末尾的自检（宁可见丑，也不让人以为自己说过）。
 */
export function correctionNote(quote) {
  return `（自检：上面写成你说过的「${quote}」，其实你没说过 —— 这句是我编的，以你的原话为准。）`;
}
