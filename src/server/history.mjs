/**
 * 会话历史回放（0.85.8）—— 「见行里每句话都像我们第一次说话」的修法。
 *
 * 以前：`/api/chat` 每收到一句话，就组一份 **系统提示 + 这一句** 交给模型；会话 jsonl 只给界面回放，
 * 从来没回过模型。于是第二轮说「刚才那个数是多少」它答「这是我们对话的第一条消息」，
 * 界面上说「A」它也接不住（上一轮问的是 A/B/C）。
 *
 * 现在：把这一会话**已经说过的话 + 做过的动作**压成几条 `user` / `assistant` 消息，接在系统提示后面。
 *   ① 工具动作**不还原成 tool_calls**（那要连 id 一起还原，还可能撞上端点的严格校验），
 *      压成一句 `〔这一轮动手记录：act(click「保存」) → 成：…〕` —— 它只用来「别重复做一遍 / 记得做过」；
 *   ② 预算按**字符**算（默认 12000，见 `agent.json` 的 `historyBudget`）：从最近一轮往前走，
 *      超了就停在整轮边界上，绝不切半句话给模型；
 *   ③ 最后那条 `user` 事件是「这一轮刚要发的话」，由 `loop` 当新消息放进去 —— 历史里再放一次就重复了，
 *      所以默认砍掉它（`dropTrailingTurn:false` 可关掉这个行为，给测试和别的调用方用）。
 *
 * 为什么放在这里而不是 `loop.mjs`：这是**会话层**的知识（事件长什么样、哪条算一轮），
 * 而 `loop` 只管「messages 数组里接在系统提示后」。上层算清楚交下去，`loop` 只加一个 `history` 口子。
 */

/** 预算默认值（字符）。12000 字符 ≈ 6–8k token，跟系统提示（15k token）加起来仍在 32k 窗口内。 */
export const HISTORY_DEFAULTS = {
  budget: 12000,
  /** 最多带多少轮（轮 = 一句人话 + 它的答复），再多也没人记得住。 */
  maxTurns: 24,
  /** 一轮里最多摘几条动作。 */
  maxActions: 6,
  /** 每条动作的参数/回执各截多少字。 */
  actionChars: 110,
  /** 单轮里「人说的话」「模型的答复」各截多少字（超了写「已截断」）。 */
  userChars: 1200,
  answerChars: 2400,
};

const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

const cut = (text, max) => {
  const value = flat(text);
  if (!max || value.length <= max) return value;
  return `${value.slice(0, max)}…`;
};

const nameList = (attachments) => {
  if (!Array.isArray(attachments)) return '';
  const names = attachments
    .map((item) => flat(item?.name || (item?.path ? String(item.path).split(/[\\/]/).pop() : '')))
    .filter(Boolean)
    .slice(0, 8);
  return names.join('、');
};

/** `act{"action":"click","ocr":"保存"}` → `act({"action":"click","ocr":"保存"})`，太长就截。 */
function callLine(event, max) {
  const name = flat(event?.name || '工具');
  const args = flat(event?.summary);
  if (!args) return name;
  return cut(`${name}(${args})`, max);
}

/** 回执压成一句：「成：已点「保存」· 变化：有」/「败：找不到控件」。 */
function receiptLine(event, max) {
  const ok = event?.ok === true ? '成' : event?.ok === false ? '败' : '回';
  const text = cut(event?.text, max);
  return text ? `${ok}：${text}` : ok;
}

/**
 * 把会话事件拼成可以交给模型的历史消息。
 *
 * @param {Array<object>} events `sessions\<id>.jsonl` 读出来的事件
 * @param {{budget?:number, maxTurns?:number, dropTrailingTurn?:boolean}} [opts]
 * @returns {Array<{role:'user'|'assistant', content:string}>}
 */
export function buildChatHistory(events, opts = {}) {
  const list = Array.isArray(events) ? events : [];
  const budget = Number(opts.budget) > 0 ? Number(opts.budget) : HISTORY_DEFAULTS.budget;
  const maxTurns = Number(opts.maxTurns) > 0 ? Math.min(Number(opts.maxTurns), 200) : HISTORY_DEFAULTS.maxTurns;
  const dropTrailing = opts.dropTrailingTurn !== false;

  // 砍掉「这一轮刚要发的那句」及它后面的一切（正常只有它一条）。
  let end = list.length;
  if (dropTrailing) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]?.type === 'user') {
        end = i;
        break;
      }
    }
  }

  // 压缩（0.96.x）：有 `compact` 事件就从它的摘要接起 —— 之前那几轮的原文已经被摘要替代过，
  // 再回放一遍等于把压缩白做（同一段话付两次钱，还可能撞窗口）。取**最后一条**：再压一次就是新起点。
  let summary = '';
  let start = 0;
  for (let i = end - 1; i >= 0; i -= 1) {
    const ev = list[i];
    if (ev?.type === 'compact' && String(ev.summary ?? '').trim()) {
      summary = String(ev.summary).slice(0, 4000);
      start = i + 1;
      break;
    }
  }

  /** @type {Array<{user:string, files:string, actions:Array<{call:string, result:string}>, answer:string, stopped:boolean, error:string}>} */
  const turns = [];
  let cur = null;
  for (let i = start; i < end; i += 1) {
    const ev = list[i];
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'user') {
      cur = {
        user: cut(ev.content, HISTORY_DEFAULTS.userChars),
        files: nameList(ev.attachments),
        actions: [],
        answer: '',
        stopped: false,
        error: '',
      };
      turns.push(cur);
      continue;
    }
    if (!cur) continue; // 第一条人话之前的事件（title / usage）不属于任何一轮
    if (ev.type === 'tool_call') {
      if (cur.actions.length < 16) cur.actions.push({ call: callLine(ev, HISTORY_DEFAULTS.actionChars), result: '' });
      continue;
    }
    if (ev.type === 'tool_result') {
      const last = cur.actions[cur.actions.length - 1];
      const line = receiptLine(ev, HISTORY_DEFAULTS.actionChars);
      if (last && !last.result) last.result = line;
      else if (cur.actions.length < 16) cur.actions.push({ call: flat(ev.name || '工具'), result: line });
      continue;
    }
    if (ev.type === 'assistant') {
      cur.answer = cut(ev.content, HISTORY_DEFAULTS.answerChars);
      continue;
    }
    if (ev.type === 'stopped') {
      cur.stopped = true;
      continue;
    }
    if (ev.type === 'error') {
      cur.error = cut(ev.message, 160);
    }
  }

  const out = [];
  const summaryLine = summary ? `〔更早的对话已压缩，这是摘要、不是新的要求〕\n${summary}` : '';
  let used = summaryLine.length;
  let kept = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    const actions = turn.actions.filter((item) => item.call).slice(-HISTORY_DEFAULTS.maxActions);
    const trace = actions
      .map((item) => (item.result ? `${item.call} → ${item.result}` : item.call))
      .join('；');
    const note = turn.stopped ? '（这一轮被停下来了，没做完）' : turn.error ? `（这一轮报错：${turn.error}）` : '';
    let answer = turn.answer;
    if (!answer) answer = note;
    else if (note) answer = `${answer}\n${note}`;
    if (trace) answer = answer ? `〔这一轮动手记录：${trace}〕\n\n${answer}` : `〔这一轮动手记录：${trace}〕`;

    const user = turn.user || '（只发了文件，没有文字）';
    const withFiles = turn.files ? `${user}\n（随这条消息附了文件：${turn.files}）` : user;
    if (!withFiles && !answer) continue;

    let cost = withFiles.length + answer.length;
    if (!kept && cost > budget) {
      // 最近这一轮就超预算：截答复（人话不截 —— 那是需求本身）
      const room = Math.max(200, budget - withFiles.length);
      answer = `${answer.slice(0, room)}\n…（太长，已截断）`;
      cost = withFiles.length + answer.length;
    }
    if (kept && used + cost > budget) break;
    used += cost;
    kept += 1;
    if (answer) out.unshift({ role: 'assistant', content: answer });
    out.unshift({ role: 'user', content: withFiles });
    if (kept >= maxTurns) break;
  }

  if (summaryLine) out.unshift({ role: 'user', content: summaryLine });

  return mergeAdjacent(out);
}

/**
 * 相邻同角色的消息并成一条：模型端点（尤其严格实现）看到两条连着 user 容易挑刺；
 * 合并后语义不变（= 人连着说了两句）。
 */
function mergeAdjacent(messages) {
  const out = [];
  for (const message of messages) {
    const last = out[out.length - 1];
    if (last && last.role === message.role) {
      last.content = `${last.content}\n\n${message.content}`;
      continue;
    }
    out.push({ ...message });
  }
  return out;
}
