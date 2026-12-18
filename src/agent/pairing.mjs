/**
 * 发送前自检（0.84.4）—— 把「assistant 声明了 tool_calls、回执却对不上」的历史就地修一遍。
 *
 * 为什么需要：OpenAI / DeepSeek 这一套协议要求**每个 tool_call 后面紧跟一条同 `tool_call_id` 的
 * tool 消息**。只要历史里有一处对不上，整段请求在模型还没开始想之前就被网关 400 打回：
 *
 *   An assistant message with 'tool_calls' must be followed by tool messages responding to each
 *   'tool_call_id'. (insufficient tool messages following tool_calls message)
 *
 * 2026-11-19 真机撞到过两次：一次是「一个 assistant 消息里两个 tool_calls、截图那条插在中间」
 * （已由 `loop.mjs` 的 0.84.1 改法从源头修掉），另一次是历史被裁剪 / 一轮被打断之后留下的残缺。
 * 源头修完之后仍然会从别的路漏进来（续跑、裁剪、中转改历史），所以再加一道**发送前**的闸门：
 * 补占位、丢孤儿，让请求永远是合法的，而不是等网关报一句客户看不懂的英文。
 *
 * 规矩：
 *   · 缺的回执 → 补一条 `role:'tool'` 占位，写明「这一步没拿到结果，别重复同一个调用」；
 *   · 没有归属的 tool 消息（前面没有对应的 tool_calls）→ 丢掉；
 *   · 调用本身没 id（少数渠道会漏）→ 合成一个，回执那头用同一个；
 *   · 正常的历史**一个字都不动**（对象引用也不换），别在热路径上白拷贝。
 */

const MAX_NOTE = 3;

/** 占位回执的正文：让模型把它当「这一步失败了」，而不是当成功接着往下编。 */
export function missingReceiptText(name = '') {
  const what = name ? `「${name}」` : '';
  return `（发送前自检补的回执：这一步${what}调用没有拿到结果 —— 上一次它被打断、失败，或者历史被裁剪过。`
    + '当作它没做成：别重复同一个调用，换个办法，或者先说明卡在哪。）';
}

/**
 * @param {Array<object>} messages
 * @returns {{messages:Array<object>, added:number, dropped:number, fixed:number, notes:string[]}}
 *   `fixed > 0` = 这份历史本来会被网关拒；`messages` 是修好的新数组（没修时与入参同一个引用）。
 */
export function repairToolPairing(messages = []) {
  const queue = Array.isArray(messages) ? messages : [];
  const out = [];
  const notes = [];
  let added = 0;
  let dropped = 0;

  let i = 0;
  while (i < queue.length) {
    const raw = queue[i];

    // 没有归属的 tool 消息：前面没有带 tool_calls 的 assistant。留着一样会被拒。
    if (raw?.role === 'tool') {
      dropped += 1;
      notes.push(`丢掉一条没有调用的回执（${raw.tool_call_id ?? '无 id'}）`);
      i += 1;
      continue;
    }

    let message = raw;
    let calls = Array.isArray(raw?.tool_calls) ? raw.tool_calls : [];
    if (raw?.role === 'assistant' && calls.length && calls.some((call) => !call?.id)) {
      // 调用没 id：合成一个（而且是浅拷贝，别改调用方手里那份对象）。
      calls = calls.map((call, k) => ({ ...call, id: call?.id || `call_fix_${i}_${k}` }));
      message = { ...raw, tool_calls: calls };
      notes.push(`给 ${calls.length} 个调用补了 id`);
    }

    out.push(message);

    if (message?.role !== 'assistant' || !calls.length) {
      i += 1;
      continue;
    }

    const ids = calls.map((call) => String(call.id));
    const answered = new Set();
    let j = i + 1;
    // 只收「紧跟着、认得出、还没收过」的回执；碰到别的（图消息、下一条 user、孤儿回执）就停。
    while (j < queue.length && queue[j]?.role === 'tool') {
      const id = String(queue[j].tool_call_id ?? '');
      if (!ids.includes(id) || answered.has(id)) break;
      answered.add(id);
      out.push(queue[j]);
      j += 1;
    }

    for (const call of calls) {
      const id = String(call.id);
      if (answered.has(id)) continue;
      out.push({ role: 'tool', tool_call_id: id, content: missingReceiptText(call?.function?.name) });
      added += 1;
      notes.push(`补了一条回执占位：${call?.function?.name ?? id}`);
    }

    i = j;
  }

  const fixed = added + dropped;
  return {
    messages: fixed ? out : queue,
    added,
    dropped,
    fixed,
    notes: notes.slice(0, MAX_NOTE),
  };
}

/** 一句话说清这次修了什么（给界面 / 日志用）。 */
export function pairingSummary(result) {
  if (!result?.fixed) return '';
  const parts = [];
  if (result.added) parts.push(`补了 ${result.added} 条回执占位`);
  if (result.dropped) parts.push(`丢了 ${result.dropped} 条孤儿回执`);
  return parts.join('、');
}
