/**
 * compact.mjs —— live 上下文的压缩（0.96.x · 照 DSH 0.3.0 的「撞窗口之前给个出口」）。
 *
 * 为什么要它：会话**跨轮**的历史有 `server\history.mjs` 管（默认只回放最近 12 000 字符）；
 * 但**同一轮里**的 `messages` 没人管 —— 一轮 200 步、每步一条回执（回执上限 8 000–12 000 字符），
 * warm 续接（审批 / 接手 / 插话）还会一直往上叠。撞到模型窗口不是变慢，是整轮 400、活断在半路。
 *
 * 三条口径（和 `core\trim.mjs` 的回执裁剪同一个思路，只有一处不同：这里换的是**语义**）：
 *   ① **不丢事实**：原始 jsonl 一行不删；摘要连同 `from/to` 区间一起落一条 `compact` 事件，人能点开看；
 *   ② **不切开工具对**：切点只能落在 `user` 或「没有 tool_calls 的 assistant」前面 ——
 *      切在 assistant(tool_calls) 与它的 tool 回执之间，网关会整段拒收（400 insufficient tool messages）；
 *   ③ **摘不出来就降级**：摘要请求失败 / 返回空，退回确定性摘录（`digestForModel`），
 *      标 `method:'digest'` —— 压缩这件事本身不能成为新的失败原因。
 *
 * 为什么摘要要另起一次请求：老的 tool 回执里「保存成功」「第 3 行填好」这类结论，截断和摘录都保不住；
 * 只有模型自己重写一遍才留得下「已经做完什么、还差什么」。用**最近一次回答的模型**（就是 config 里的那个），
 * 和 DSH `/compact` 的口径一致。
 */
import { chatCompletion } from './provider.mjs';

export const COMPACT_DEFAULTS = {
  /** 估多少 token 的窗口。用户可改（`agent.json` 的 `contextWindow` / 环境变量 `SEEACT_CONTEXT_WINDOW`）。 */
  contextWindow: 128000,
  /** 到了窗口的几成开始压。0.75 = 留四分之一给这一轮后面还要长的回执。 */
  compactAt: 0.75,
  /** 最近保留多少条消息（不参与压缩）。太少会把「刚做的三步」也摘掉，模型会重复做。 */
  keepMessages: 12,
  /** 估算不到这么多 token 就不压 —— 小会话压缩只赔钱。 */
  minTokens: 20000,
  /** 摘要正文最多多少字（写进系统提示，太长本身又成了负担）。 */
  summaryMaxChars: 3000,
  /** 一张图按多少 token 估（不按 base64 长度算 —— 那是几百 KB 的字符串，会把估算带飞）。 */
  imageTokens: 600,
};

/** 一段文字 → token 估算：CJK 一字 ≈ 1 token，拉丁/符号约 4 字符 ≈ 1 token。偏保守（宁高不低）。 */
export function estimateTokens(text) {
  const body = typeof text === 'string' ? text : '';
  if (!body) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of body) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1; // 中日韩
    else if (code >= 0xff00 && code <= 0xffef) cjk += 1; // 全角标点
    else if (code === 0x3000 || (code >= 0x3001 && code <= 0x303f)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 4);
}

/** 一条消息的 token（text 字符串 / 内容数组 / tool_calls 参数都算）。 */
export function messageTokens(message) {
  if (!message || typeof message !== 'object') return 0;
  const content = message.content;
  let n = 0;
  if (typeof content === 'string') n += estimateTokens(content);
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type === 'text') n += estimateTokens(part.text);
      else if (part?.type === 'image_url') n += COMPACT_DEFAULTS.imageTokens;
    }
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const args = call?.function?.arguments;
      if (typeof args === 'string') n += estimateTokens(args);
      else if (args) n += estimateTokens(JSON.stringify(args));
    }
  }
  return n;
}

export function messagesTokens(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let total = 0;
  for (const item of list) total += messageTokens(item);
  return total;
}

/**
 * 有效窗口 / 触发线。优先级：环境变量 > 配置 > 默认。
 * 环境变量给「临时换一条路」用（同 `SEEACT_TOOLS` / `SEEACT_WALL_CLOCK_MIN` 的用法）。
 */
export function resolveLimits(config = {}, overrides = {}) {
  const envNumber = (name) => {
    const raw = Number(process.env[name]);
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  };
  const pickNumber = (envName, value, fallback) => {
    const fromEnv = envNumber(envName);
    if (fromEnv) return fromEnv;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const window = Math.floor(pickNumber('SEEACT_CONTEXT_WINDOW', overrides.contextWindow ?? config?.contextWindow, COMPACT_DEFAULTS.contextWindow));
  const rawAt = pickNumber('SEEACT_COMPACT_AT', overrides.compactAt ?? config?.compactAt, COMPACT_DEFAULTS.compactAt);
  // 0.3 以下压太狠（一句话都留不下），0.95 以上等于没压（只剩 5% 余量）。
  const at = Math.min(Math.max(rawAt > 1 ? rawAt / 100 : rawAt, 0.3), 0.95);
  return {
    window,
    at,
    line: Math.floor(window * at),
    keepMessages: Math.floor(pickNumber('SEEACT_COMPACT_KEEP', overrides.keepMessages, COMPACT_DEFAULTS.keepMessages)),
    minTokens: Math.floor(pickNumber('SEEACT_COMPACT_MIN', overrides.minTokens, COMPACT_DEFAULTS.minTokens)),
    summaryMaxChars: Math.floor(pickNumber('SEEACT_COMPACT_MAX', overrides.summaryMaxChars, COMPACT_DEFAULTS.summaryMaxChars)),
  };
}

/** 该不该压。`usageTokens` = 上一次请求真实报的 prompt_tokens（有就用真的，比估算准）。 */
export function shouldCompact({ messages, usageTokens, limits }) {
  const estimate = messagesTokens(messages);
  const measured = Number.isFinite(Number(usageTokens)) && Number(usageTokens) > 0 ? Number(usageTokens) : 0;
  // 取大的：估算别低估（系统提示 + 工具 schema 不在 messages 里，估算天然少），真值别放过。
  const used = Math.max(estimate, measured);
  const need = Math.max(limits.minTokens, limits.line);
  return { compact: used >= need, used, estimate, measured, line: limits.line, minTokens: limits.minTokens };
}

/**
 * 能安全切开的位置：**不是 `tool`、不是 `system`** 的那一条。
 *   · 切成 `user`：最自然的一条分界；
 *   · 切成 `assistant`（**含带 tool_calls 的**）：它后面的 tool 回执会一起进尾部，
 *     工具对是完整的（切在 tool 回执上才会剩一条没有请求方的孤儿，网关整段拒收）。
 */
export function isSafeBoundary(messages, index) {
  const item = messages?.[index];
  if (!item) return false;
  return item.role !== 'tool' && item.role !== 'system';
}

/**
 * 算切点：保留末尾 `keep` 条，从目标位置往前找最近的安全边界。
 * @returns {number} 切点下标（0 = 不压；系统提示永远在 0，不会被切走）
 */
export function compactBoundary(messages, keep) {
  const list = Array.isArray(messages) ? messages : [];
  const keepCount = Math.max(1, Number(keep) || COMPACT_DEFAULTS.keepMessages);
  let target = list.length - keepCount;
  // 系统提示（可能不止一条）永不动
  while (target > 0 && list[target - 1]?.role === 'system') target -= 1;
  if (target <= 1) return 0;
  for (let i = target; i > 0; i -= 1) {
    if (isSafeBoundary(list, i)) return i;
  }
  return 0;
}

/**
 * 确定性摘录（摘不出来时的兜底，也用来给摘要请求当「素材提纲」）：
 * 每条留一行（角色 + 开头），越靠后的留得越长 —— 近的事影响下一步。
 */
export function digestForModel(messages, from = 1, to = 0, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const end = to > 0 ? Math.min(to, list.length) : list.length;
  const perLine = Math.max(60, Math.floor(Number(options.chars) || 160));
  const maxLines = Math.max(6, Math.floor(Number(options.lines) || 60));
  const rows = [];
  for (let i = Math.max(1, from); i < end; i += 1) {
    const item = list[i];
    if (!item) continue;
    const role = item.role === 'user' ? '人' : item.role === 'tool' ? '回执' : '模型';
    let text = '';
    if (typeof item.content === 'string') text = item.content;
    else if (Array.isArray(item.content)) {
      text = item.content.map((part) => (part?.type === 'text' ? part.text : part?.type === 'image_url' ? '〔图〕' : '')).join(' ');
    }
    if (Array.isArray(item.tool_calls) && item.tool_calls.length) {
      const names = item.tool_calls.map((call) => call?.function?.name || '?').join('+');
      text = `〔要调用 ${names}〕${text ? ` ${text}` : ''}`;
    }
    const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!flat) continue;
    rows.push(`${role}：${flat.length > perLine ? `${flat.slice(0, perLine)}…` : flat}`);
  }
  const kept = rows.length > maxLines ? rows.slice(rows.length - maxLines) : rows;
  const skipped = rows.length - kept.length;
  return [skipped > 0 ? `（更早的 ${skipped} 条略）` : '', ...kept].filter(Boolean).join('\n');
}

/** 摘要请求的固定要保项 —— 这四类丢了，压缩就等于把活回滚了。 */
export const SUMMARY_BRIEF = [
  '把下面这段「已经发生的对话」压成一份接续说明，给同一个模型下一步用。',
  '必须保住：',
  '① 人原话里的硬要求（数字、单号、字段、路径、口径、禁词）；',
  '② 已经做完的事（做成什么结果），以及每一步的**结论**而不是过程；',
  '③ 还没做完的事、当前卡在哪、下一步该干什么；',
  '④ 已经排除的死路（试过但不行的办法），别让下一步再试一遍。',
  '不要编造没有发生的事；不要复述完整回执；写成短句条目，不超过 {max} 字。',
].join('\n');

/** 拼摘要请求的 messages。 */
export function buildSummaryMessages({ digest, task = '', maxChars }) {
  const head = SUMMARY_BRIEF.replace('{max}', String(maxChars || COMPACT_DEFAULTS.summaryMaxChars));
  const parts = [head];
  if (task) parts.push(`【这一轮的任务】${String(task).slice(0, 600)}`);
  parts.push('【已经发生的对话（节选，从早到晚）】', digest || '（没有可摘录的内容）');
  return [{ role: 'user', content: parts.join('\n\n') }];
}

/**
 * 压一次。
 *
 * @param {{
 *   messages: Array<object>,
 *   config?: object,
 *   limits?: object,
 *   usageTokens?: number,
 *   summarize?: (input:{digest:string, task:string, maxChars:number, config:object, signal?:AbortSignal}) => Promise<string>,
 *   signal?: AbortSignal,
 *   task?: string,
 *   log?: (text:string)=>void,
 * }} input
 * @returns {Promise<{compacted:boolean, messages:Array<object>, reason?:string, from?:number, to?:number,
 *   method?:'model'|'digest', summary?:string, tokensBefore?:number, tokensAfter?:number, error?:string}>}
 */
export async function compactOnce({
  messages,
  config = {},
  limits,
  usageTokens,
  summarize,
  signal,
  task = '',
  log = () => {},
}) {
  const list = Array.isArray(messages) ? messages : [];
  const bound = limits || resolveLimits(config);
  const check = shouldCompact({ messages: list, usageTokens, limits: bound });
  if (!check.compact) return { compacted: false, messages: list, reason: 'under-line', tokensBefore: check.used };

  const from = compactBoundary(list, bound.keepMessages);
  if (from <= 0) return { compacted: false, messages: list, reason: 'no-safe-boundary', tokensBefore: check.used };

  const tokensBefore = check.used;
  const digest = digestForModel(list, 1, from, { chars: 220, lines: 80 });
  let summary = '';
  let method = 'digest';
  let error = '';
  if (typeof summarize === 'function') {
    try {
      summary = String(await summarize({ digest, task, maxChars: bound.summaryMaxChars, config, signal }) || '').trim();
      if (summary) method = 'model';
    } catch (err) {
      error = String(err?.message ?? err).slice(0, 200);
      log(`  ! 压缩摘要没写成（${error}）→ 退回确定性摘录`);
    }
  }
  if (!summary) summary = digest;
  if (!summary) return { compacted: false, messages: list, reason: 'empty-summary', tokensBefore };

  const block = [
    '〔更早的对话已压缩 —— 这是摘要，不是新的要求；原文都在会话记录里〕',
    summary,
    `（压缩了第 2–${from} 条，共 ${from - 1} 条；此后的事按原样接着看。）`,
  ].join('\n');

  // 摘要并进第一条 system：**不新增 system 消息** —— 有的网关只认第一条是 system，多一条就整段 400。
  const head = list[0];
  const rest = list.slice(from);
  const rebuilt = head?.role === 'system'
    ? [{ ...head, content: `${typeof head.content === 'string' ? head.content : ''}\n\n${block}` }, ...rest]
    : [{ role: 'system', content: block }, ...rest];
  const tokensAfter = messagesTokens(rebuilt);
  return {
    compacted: true,
    messages: rebuilt,
    from,
    to: list.length,
    method,
    summary,
    tokensBefore,
    tokensAfter,
    error: error || undefined,
  };
}

/** 默认摘要实现：用当前 config（= 最近一次回答的模型）发一次普通请求。 */
export async function summarizeWithModel({ digest, task, maxChars, config, signal }) {
  const out = await chatCompletion({
    config: { ...config, stream: false },
    messages: buildSummaryMessages({ digest, task, maxChars }),
    signal,
  });
  return String(out?.message?.content ?? '').trim();
}
