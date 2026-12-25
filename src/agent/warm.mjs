/**
 * warm.mjs —— 一轮结束后「这份 live 上下文能不能留给下一轮接着用」的判定（2026-11-26）。
 *
 * 为什么独立成一份：
 *   · 这段判定以前散在 `ui-server.mjs` 的两个闭包里（`cleanForWarm` / `warmSeedFor`），
 *     纯逻辑却测不到 —— 「计划收住后开新轮」那条路就是这么漏掉的（见下）；
 *   · 这里只有判定与拼装，不碰内存、不碰磁盘，`tools\test-warm.mjs` / `tools\test-plan-warm.mjs` 直接喂样本。
 *
 * 口径：
 *   · **记住**（`canWarm`）：一轮干净收尾才记。挂起 / 停止 / 出错的 messages 末尾可能是
 *     `assistant(tool_calls)` 没有回执，接下一句会被端点拒。
 *   · **接续**（`seedFromWarm`）：把上一轮的 messages 原样接上，末尾补一条新的 user 消息。
 *     系统提示沿用上一轮的（任务与命中场景没变时切前缀缓存会全断）。
 *
 * 两种情况要区分清楚，别混成一条「ok 才算干净」：
 *   · 计划收住（`waiting:'plan'`）与提问收住（`waiting:'ask'`）是 `ok:false`，但都是**主动停**：
 *     `loop.mjs` 收住时特意把 plan / ask 的 tool 回执推进了 messages（注释：「下一轮若从这份上下文接续，
 *     不会留一个悬空的 tool_calls」），所以这份上下文是可以接的。
 *   · 被人按停止、出错、挂起审批：末尾可能悬空，不接。
 *
 * 漏掉计划收住那一条的代价（2026-11-26 实测）：人点「按这个做」后新一轮从零开始，
 * 模型不知道 plan.md 在哪，先去 `D:\Program Files` 下 glob 找（扫到 5000 条目上限没找到），
 * 再重做一遍上一轮已做过的勘察 —— 白花约 6 分钟、20 多步。
 */

/**
 * messages 里文字部分的总字符数（图片块不算，它另有 20 MB 预算，不在这里重复算）。
 * @param {Array} messages
 * @returns {number}
 */
export function messagesTextChars(messages) {
  let chars = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (typeof message?.content === 'string') chars += message.content.length;
    else if (Array.isArray(message?.content)) {
      for (const part of message.content) if (part?.type === 'text') chars += String(part.text ?? '').length;
    }
  }
  return chars;
}

/**
 * 末尾是不是一个「可以接下一句」的位置。
 *
 * 能接的只有两种：
 *   · `assistant` 且不带 `tool_calls`（正常说完一句）；
 *   · `tool` 回执，且往前能找到发出它的那条 `assistant(tool_calls)`（计划收住就是这样）。
 *
 * `assistant(tool_calls)` 结尾 = 悬空调用，接新 user 会被端点拒。
 * @param {Array} messages
 * @returns {boolean}
 */
export function tailIsComplete(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const tail = list[list.length - 1];
  if (!tail) return false;
  if (tail.role === 'assistant') return !tail.tool_calls;
  if (tail.role === 'tool') {
    const wanted = String(tail.tool_call_id ?? '');
    if (!wanted) return false;
    for (let i = list.length - 2; i >= 0; i -= 1) {
      const message = list[i];
      if (message?.role !== 'assistant') continue;
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      return calls.some((call) => String(call?.id ?? '') === wanted);
    }
    return false;
  }
  return false;
}

/**
 * 这一轮的 messages 能不能留到下一轮接着用。
 * @param {object|null} result  `runAgent` 的返回值
 * @param {{aborted?:boolean}} [options]
 * @returns {boolean}
 */
export function canWarm(result, { aborted = false } = {}) {
  if (!result) return false;
  // 计划收住（`waiting:'plan'`）/ 提问收住（`waiting:'ask'`）都是主动停：ok 是 false，但 loop 已经把
  // 对应的 tool 回执推进了 messages（见 loop.mjs），所以可以像正常收尾一样接。其它 ok:false（被停 / 出错 / 挂起）不接。
  const halt = (result.waiting === 'plan' || result.waiting === 'ask') && result.ok !== true;
  if (result.ok !== true && !halt) return false;
  if (result.stopped === true || result.pendingApproval || result.pendingHandover || aborted) return false;
  return tailIsComplete(result.messages);
}

/**
 * 上一轮留下的上下文 → 这一轮要喂给模型的 seed；不满足条件返回 null（调用方回退历史回放）。
 *
 * @param {object|null} last  `{messages, teach}`
 * @param {object} options
 * @param {boolean} options.teach        这一轮是不是「教学」模式（两种模式的系统提示不同，不能串）
 * @param {string}  options.task         人这一轮说的话
 * @param {boolean} [options.historyOff] 配置里关掉了历史
 * @param {number}  [options.textMax]    文字总字符上限
 * @param {number}  [options.taskMax]    人这一轮说的话长度上限（太长多半是新任务，别沿用旧上下文）
 * @param {(messages:Array)=>Array} [options.prepare] 接续前的整理（如看图关掉时剥掉图片块）
 * @returns {Array|null}
 */
export function seedFromWarm(last, { teach = false, task = '', historyOff = false, textMax = 180_000, taskMax = 600, prepare } = {}) {
  const messages = last?.messages;
  if (historyOff || !Array.isArray(messages) || messages.length < 2) return null;
  if (last.teach !== (teach === true)) return null;
  if (!tailIsComplete(messages)) return null;
  if (messagesTextChars(messages) > textMax) return null;
  if (String(task ?? '').length > taskMax) return null;
  const base = typeof prepare === 'function' ? prepare(messages) : messages;
  return [...base, { role: 'user', content: String(task ?? '') }];
}
