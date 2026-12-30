// 会话归档 → 自动沉淀一份技能草稿（2026-11-26 用户要求：「加一个会话归档时自动沉淀」）。
//
// 为什么把触发点放在**归档**上，而不是「会话结束」：
//   会话结束不等于做完 —— 中途放弃、试三次没成、只是聊两句，都会「结束」；归档是人主动给的
//   「这段活我认了」的信号。只有这一刻抽出来的东西才值得当技能草稿。
//
// 只写**草稿**（`draft` + `origin:'auto'`），三个保证：
//   1. 不改任何已有技能正文 —— 落盘走 `runSkillDraftWrite`，同名 / 触发词重叠一律拒绝（`SKILL_DRAFT_EXISTS`）；
//   2. 写多了也不堆 —— 草稿按「到期天数」自动清（默认 5 天，设置项 `draftTtlDays`）；
//   3. 命中了才转正 —— 下次真用到自动升 `active`。
//
// 成本与节奏：一次**流式**调用（≤900 token、25 秒空闲超时），由调用方串行排队。
// 为什么是流式：免费池里的 WorkBuddy 网关不收非流式（HTTP 400 `{"code":11101,"Non-stream chat request is
// currently not supported"}`，2026-11-27 实测），而免费池被钉在一个型号上时往往只剩它一家可跑 ——
// 走非流式等于这条自动沉淀在免费池下必然失败。字不往界面上推（空 onDelta），只是让 provider 走 SSE。
// 拿不到模型 / 超时 / 回的不合格式 → 一律安静跳过：归档这件正事已经成了，不能因为沉淀失败弹红字。
import { chatCompletion } from './provider.mjs';

export const SINK_SYSTEM = [
  '你在给「见行」这个桌面助手做经验沉淀。输入是**一段刚刚被归档的会话**：人说过什么、实际做过哪些动作。',
  '你的任务只有一个：判断这段活是不是**以后还会重复做**的流程；是，就写一份技能草稿。',
  '',
  '只输出一行 JSON，不要代码块、不要解释。两种形状：',
  '1) 不值得留：{"skip":true}',
  '2) 值得留：{"name":"...","title":"...","description":"...","triggers":["..."],"markdown":"..."}',
  '',
  '怎么判断（宁缺勿滥）：',
  '- 动作里出现了「保存 / 提交 / 审核 / 下推 / 导出 / 导入」这类**可复现的落点**，且步骤 >= 3 → 值得留。',
  '- 只是看、只是查、只做了一步、只是问答聊天 → 不留。',
  '- 半路放弃 / 报错没解决 → 不留（写进去只会让人下次照着错）。',
  '- 出过错但**最后找到了修法** → 值得留，把修法写进 markdown 的「坑」里。',
  '',
  '各字段怎么写：',
  '- name：3–6 个英文小写词，用横线连（例：kingdee-order-entry）。',
  '- title：不超过 20 个汉字，动宾结构（例：录一张销售订单）。',
  '- description：不超过 100 字，一句话说清「在哪个系统做什么、结果放在哪」，让人只看这句能判断要不要用。',
  '- triggers：2–6 个**人会怎么说这件事的原话**（宁可具体，别写「做个单」这种太泛的）。',
  '- markdown：Markdown 正文，三小节：「## 目标」「## 步骤」一步一个动作（动词 + 控件名/入口名）「## 坑」。',
  '  **不许写这次的单号、日期、金额、人名等一次性细节** —— 下次的数是别的。',
].join('\n');

/** 会话里能当材料的东西：人说过的话 + 每一轮真做过的动作 + 最后它怎么交代的。 */
export function digestSession(session, { maxUsers = 6, maxTools = 30, maxChars = 6000 } = {}) {
  const events = Array.isArray(session?.events) ? session.events : [];
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const clip = (text, max) => {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };
  const said = messages
    .filter((m) => m?.role === 'user' && String(m.content || '').trim())
    .slice(0, maxUsers)
    .map((m) => `- ${clip(m.content, 220)}`);
  // 动作：一轮一轮记（`summary` 里带 tools 汇总；老会话没有就退回逐条 tool_call）。
  const did = [];
  for (const e of events) {
    if (e?.type === 'summary' && Array.isArray(e.tools)) {
      for (const item of e.tools) {
        const label = String(item?.action || item?.name || '').trim();
        if (label) did.push(`${item.name || 'tool'}${label ? ` ${label}` : ''} ×${Number(item.n) || 1}`);
      }
    } else if (e?.type === 'tool_call' && e.name) {
      const a = e.args || {};
      const label = a.name || a.text || (Array.isArray(a.keys) ? a.keys.join('+') : '') || a.url || a.action || '';
      did.push(label ? `${e.name} ${clip(label, 24)}` : String(e.name));
    }
  }
  const tail = messages
    .filter((m) => m?.role === 'assistant' && String(m.content || '').trim())
    .slice(-2)
    .map((m) => `- ${clip(m.content, 300)}`);
  const parts = [
    said.length ? `人说过的话：\n${said.join('\n')}` : '（这段会话人没怎么说话）',
    '',
    `实际做过的动作（按顺序，共 ${did.length} 条，只列前 ${maxTools}）：`,
    did.length ? did.slice(0, maxTools).map((line, i) => `${i + 1}. ${line}`).join('\n') : '（没抄到动作）',
    tail.length ? `\n它最后是怎么交代的：\n${tail.join('\n')}` : '',
  ];
  const text = parts.filter((p) => p !== '').join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/** 解析模型回的那行 JSON：要么 `{skip:true}`，要么一份完整草稿；格式不对回 null。 */
export function parseSinkDraft(text = '') {
  const raw = String(text || '').replace(/```json/gi, '').replace(/```/g, '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data;
  try {
    data = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (data?.skip === true) return { skip: true };
  const deQuote = (v) => String(v || '').trim().replace(/^[「『"'《]+/, '').replace(/[」』"'》]+$/, '').replace(/[。；;]+$/, '').trim();
  const name = String(data?.name || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  const title = deQuote(data?.title).slice(0, 24);
  const markdown = String(data?.markdown || '').trim();
  if (!name || !title || !markdown) return null;
  const triggers = (Array.isArray(data?.triggers) ? data.triggers : [])
    .map((one) => String(one || '').trim())
    .filter(Boolean)
    .slice(0, 6);
  return {
    name,
    title,
    description: deQuote(data?.description).slice(0, 120) || title,
    triggers,
    markdown,
  };
}

/**
 * 跑一次「归档 → 沉淀」。调用方负责串行与容错；这里怎么失败都只回 `{ok:false, reason}`。
 *
 * @param {object} opts
 * @param {object} opts.session    `loadSession(id)` 的结构（要 events / messages）
 * @param {object} opts.config     模型配置（`readConfig()`）
 * @param {Function} [opts.chat]   注入用：默认 `chatCompletion`
 * @param {Function} [opts.save]   注入用：默认动态 import 的 `runSkillDraftWrite`
 */
export async function sinkArchivedSession({ session, config, chat = chatCompletion, save } = {}) {
  const events = Array.isArray(session?.events) ? session.events : [];
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const hasMaterial = messages.some((m) => m?.role === 'user' && String(m.content || '').trim())
    || events.some((e) => e?.type === 'tool_call')
    || events.some((e) => e?.type === 'summary' && Array.isArray(e.tools) && e.tools.length);
  if (!hasMaterial) return { ok: false, reason: 'nothing-to-digest' };
  const digest = digestSession(session);
  let reply;
  try {
    const out = await chat({
      config: { ...config, temperature: 0, maxTokens: 900, timeoutMs: 25_000 },
      messages: [
        { role: 'system', content: SINK_SYSTEM },
        { role: 'user', content: digest },
      ],
      // 空 onDelta：只为让 provider 选「流式」（免费池的 WorkBuddy 不做非流式）。
      onDelta: () => {},
    });
    reply = out?.message?.content;
  } catch (error) {
    return { ok: false, reason: `chat:${String(error?.message || error).slice(0, 120)}` };
  }
  const draft = parseSinkDraft(reply);
  if (!draft) return { ok: false, reason: 'bad-format' };
  if (draft.skip) return { ok: true, skipped: true };
  const write = save ?? (await import('./tools.mjs')).runSkillDraftWrite;
  const saved = write({
    name: draft.name,
    title: draft.title,
    description: draft.description,
    triggers: draft.triggers,
    markdown: draft.markdown,
  });
  // `runSkillDraftWrite` 的形状是 `{ text, meta:{ ok, code } }`（工具回执那一套）；
  // 注入的假 save 则可能直接回 `{ ok }` —— 两种都认，往外统一成扁平结构。
  const meta = saved?.meta || {};
  return {
    ok: meta.ok === true || saved?.ok === true,
    code: meta.code || saved?.code,
    draft: draft.name,
    title: draft.title,
    text: saved?.text,
  };
}
