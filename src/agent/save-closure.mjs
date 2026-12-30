/**
 * save-closure.mjs —— 「用户要保存的录单」步骤层收口与收尾（2026-12-22 · 金蝶 P0 / P0.5）。
 *
 * 为什么要有（`00、DSH助手\reports\金蝶三任务基线-2026-12-22-r9-失败归因与优先级.md` §2 G2/§3）：
 * r9 第 3/9 次 `push-pr-draft` 在可见界面上红*必填项已经齐了，却把 40 个动作花在无红*的「申请人」和页签核对上，
 * 到最后一次动作都不是保存；提示里已经写了「红*齐备先保存」，模型照样不点 —— 光靠提示修不住。
 * 所以这里在执行层（loop）设一个**步骤级强制点**：计划要求保存、本轮还没出现过保存动作、
 * 动作预算只剩最后 25% 时，由系统插一条收口消息（不是用户新说的话），催它先补红*必填项、立刻保存，
 * 并带上「保存被业务规则打回时只改目标单被点名字段后重试」的口径。
 *
 * 口径（别写歪）：
 *   · 只催一次；出现过任何「保存」动作（含失败的保存尝试）之后不再催 —— 校验恢复了没有由模型自己判断；
 *   · 只认计划/任务里明确要保存、而且像录单/填单的活（文件另存、导出落盘不在这个强制点里）；
 *   · 任务说了「不保存 / 不要修改、保存」这类只读口径，一律不催；
 *   · 不动计划门、不放宽白名单、不加大动作预算。
 *   · 本文件只管「什么时候催、催什么操作」；保存成没成、读回算不算数，
 *     由 effect-ledger 从回执取证，口径单一真源在 gate.mjs 的 SAVE_NOT_DONE_RULE。
 *
 * P0.5 复测补的两处（`bench-2026-12-22-p0` round2）：
 *   · 保存动作已出现后，第 34 个动作首次保存被业务规则打回；第 37 个动作 `act grid` 读回不符
 *     （`GRID_VALUE_MISMATCH`），第 38 个动作仍带着没改对的字段保存；第 40 个动作点完软警告「是」，
 *     预算用尽、没读回新单号也没交最终答复。
 *   · 因此在保存动作出现后、预算进入收尾预留（含 0）时再插一次「保存收尾」，提醒读回结果、
 *     改对后重存并交最终答复；剩余 0 时仍让模型有一次纯答复机会（不能再调工具）。不阻断、不自动替它点保存。
 *
 * 2026-12-24（r15 r5 真实失败）· 通用「必填补救」：
 *   · r5 在第 78 个动作才第一次点保存（此前表头基础资料「销售员」用 setValue 写了值、没提交），
 *     保存被「字段必录提示」打回；只剩 2 个动作：截图 + 补销售员，没动作重存、读新单号。
 *   · 这不是某张单据的问题 —— 所有「计划要保存」的录单类任务共用同一套收尾：
 *     保存动作出现后、预算剩到收尾预留（`max(3, 10% 预算)` 个动作，80 步 → 剩 8 个）时进入收尾，给
 *     「看保存结果 → 补被点名字段（基础资料要确认候选 / 读回）→ 立刻重存 → 读回新单号」；
 *     预算越小越至少留 3 个。不绑定单据名 / 字段名，不改计划门、白名单与预算总数。
 *
 * 2026-12-25（r20 复验失败）· 保存硬闸收窄：
 *   · 货源安排的「建议采购日期」是表头字段（不是明细网格列），`act grid` 写它回 `COLUMN_NOT_FOUND`；
 *     旧口径把它挂账、只认同列 grid 写成功才清账 → 永远清不掉，r20 连续 8 次拦保存、白耗一个多小时。
 *     现在 `COLUMN_NOT_FOUND` 不挂账（本来就没写进任何格），真实 grid 列写失败才拦；只读 find / 点确认框
 *     「否」不再被当成保存；同一批欠账连续被拦 3 次仍无进展就停下交人，不再拖到预算耗尽。
 *
 * 2026-12-25（r25 run3）· 保存后即时读回：
 *   · r25 run3 实际保存了 CGSQ000027，最终答复写成 CGSU000027（Q→U）。
 *     既有保存收口/收尾只在预算后段触发；这一轮保存发生得早，两条都没出现。
 *   · 保存动作真正执行后立即插一条（只插一次）：先确认保存成没成；成功后从标题栏/编号控件二次读回新单号，
 *     逐字核对易混字符，再继续源单读回或最终答复。被 grid 欠账挡下的保存没有执行，不算。
 */

/** 动作预算剩最后 25% 就催（最少留 6 个动作）。40 步的基线 → 第 30 个动作之后催。 */
export const SAVE_CHECKPOINT_RATIO = 0.25;
export const SAVE_CHECKPOINT_MIN = 6;
/** 保存动作已经出现后，收尾最少留 3 个动作；大预算按 10% 预留（80 步 → 8 个动作）。 */
export const SAVE_FINISH_RESERVE = 3;
export const SAVE_FINISH_RATIO = 0.1;
/** 同一批 grid 欠账连续拦下保存这么多次、一次都没清账 → 停下交人，别再空转。 */
export const SAVE_BLOCK_STUCK_LIMIT = 3;

/** 保存收尾要预留几个动作：至少 3 个，预算的 10%（向上取整）。 */
export function saveFinishReserve(budget) {
  const total = Number(budget) || 0;
  if (total <= 0) return SAVE_FINISH_RESERVE;
  return Math.max(SAVE_FINISH_RESERVE, Math.ceil(total * SAVE_FINISH_RATIO));
}

function planText(plan, task) {
  const steps = Array.isArray(plan?.steps)
    ? plan.steps.map((step) => (typeof step === 'string' ? step : `${step?.do ?? ''}\n${step?.verify ?? ''}`))
    : [];
  const acceptance = Array.isArray(plan?.acceptance) ? plan.acceptance : [];
  return [task, plan?.goal, ...steps, ...acceptance].filter(Boolean).join('\n');
}

/**
 * 计划/任务是不是「录单后要保存」的活。
 *   · 要有「保存」；
 *   · 要有录单/单据类的线索（红*必填、申请单、订单、下推、新增、单据、录单/填单）；
 *   · 「不保存 / 不要修改、保存 / 无需保存」这类明确的只读禁令直接排除；
 *   · 引用句「不是「保存时自动生成」」不是禁令，不能当成不保存。
 * @param {object} plan  gate 里那一版计划
 * @param {string} task  本轮任务原文
 */
export function planRequiresSave(plan, task = '') {
  const text = planText(plan, task);
  if (!text) return false;
  if (/不保存|无需保存|不用保存|(?:不要|不得|不能|不准|不许|不可|不允许|禁止|严禁|切勿|请勿|不(?:修改|编辑|变更|改动|提交|审核|删除))[^。；;\n]{0,8}保存/.test(text)) return false;
  if (!/保存/.test(text)) return false;
  return /录单|填单|填表|单据|申请单|订单|新增|下推|红\s*[*＊]|必填/.test(text);
}

/** 标签是不是「保存」按钮（排除「不保存 / 放弃保存 / 取消保存 / 另存为」这类反向或文件动作）。 */
function isSaveLabel(value) {
  const label = String(value ?? '').replace(/\s+/g, '').trim();
  if (!label) return false;
  if (/不保存|放弃保存|取消保存|无需保存|另存为/.test(label)) return false;
  return label.includes('保存') || /(^|[^a-z])save([^a-z]|$)/i.test(label);
}

/** Ctrl+S 才算保存组合键；Ctrl+Shift+S 是另存，不算。 */
function isSaveKeys(keys) {
  if (typeof keys === 'string') return /^(ctrl|control)\+s$/i.test(keys.replace(/\s+/g, ''));
  if (!Array.isArray(keys)) return false;
  const set = keys.map((key) => String(key).toLowerCase().trim());
  return set.length === 2 && set.some((key) => key === 'ctrl' || key === 'control') && set.includes('s');
}

function isSaveAct(args) {
  if (!args || typeof args !== 'object') return false;
  const action = String(args.action ?? '').trim();
  if (action === 'flow') {
    return Array.isArray(args.steps) && args.steps.some((step) => isSaveAct(step));
  }
  if (action === 'click') {
    // 只看点击目标，不看 expectAt：r20 点确认框「否」的 expectAt 里也带「保存」两字。
    return isSaveLabel(args.ocr) || isSaveLabel(args.name) || isSaveLabel(args.text) || isSaveLabel(args.ocrAnchor);
  }
  if (action === 'key') return isSaveKeys(args.keys);
  return false;
}

function isSaveBrowser(args) {
  if (!args || typeof args !== 'object') return false;
  const action = String(args.action ?? '').trim();
  if (action === 'click') return isSaveLabel(args.text) || isSaveLabel(args.selector) || isSaveLabel(args.name);
  if (action === 'keys') return isSaveKeys(args.keys);
  return false;
}

/** 这一次工具调用是不是在点保存（act.flow 里的步骤也在这个 args 里）。 */
export function isSaveAction(name, args) {
  const tool = String(name ?? '');
  if (tool === 'act') return isSaveAct(args);
  if (tool === 'browser') return isSaveBrowser(args);
  return false;
}

/** 续跑用：上一轮的消息里已经出现过保存动作没有（避免确认/审批后续跑时重复催）。 */
export function saveActionInMessages(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some((item) => Array.isArray(item?.tool_calls) && item.tool_calls.some((call) => {
    const name = String(call?.function?.name ?? call?.name ?? '');
    let args = call?.function?.arguments ?? call?.args ?? {};
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        args = { raw: args };
      }
    }
    return isSaveAction(name, args);
  }));
}

/** 到点了没有：预算剩最后 25%（至少 6 个动作）才催一次。 */
export function saveCheckpointDue({ budget, toolCalls, saveSeen = false }) {
  if (saveSeen) return false;
  const total = Number(budget) || 0;
  if (total <= 0) return false;
  const reserve = Math.max(SAVE_CHECKPOINT_MIN, Math.ceil(total * SAVE_CHECKPOINT_RATIO));
  const remaining = total - (Number(toolCalls) || 0);
  return remaining > 0 && remaining <= reserve;
}

/** 插给模型的那条收口消息（系统口吻，不是用户新说的话）。 */
export function saveCheckpointText(remaining) {
  const left = Math.max(0, Number(remaining) || 0);
  return `（系统·保存收口，不是用户新说的话）计划要求「保存」，这一轮到现在还没有出现过保存动作，动作预算只剩 ${left} 个。现在先收口：
- 可见的红*必填项齐了，就立刻点「保存」；没有红*的字段不是必填（例如采购申请单的「申请人」），别为它反复试输入，也别为了核对可选页签继续花动作。
- 保存被「字段必录提示」打回：照框里列的缺项补齐再保存。
- 保存被业务规则打回（例如「到货日期必须大于等于建议采购日期」）：只在当前这张目标单内，按报错改被点名的字段（如把到货日期改到 ≥ 建议采购日期）后重试保存；源单不动，不改共享数据。
- 保存成没成、新单号算不算数，按效果台账的写后确认口径判断；保存后从单据标题栏或单据编号控件把新单号二次读回，仍被拦或保存不成，如实写清卡在哪、系统原文是什么，别把保存尝试说成已保存。
- 不提交、不审核、不删除。`;
}

/** 保存收尾到点了没有：保存动作已出现、还没催过、预算剩到收尾预留（含 0）。 */
export function saveFinishDue({ budget, toolCalls, saveSeen = false, finishSent = false }) {
  if (!saveSeen || finishSent) return false;
  const total = Number(budget) || 0;
  if (total <= 0) return false;
  const remaining = total - (Number(toolCalls) || 0);
  return remaining >= 0 && remaining <= saveFinishReserve(total);
}

/** 插给模型的那条收尾消息（系统口吻，不是用户新说的话）。 */
export function saveFinishText(remaining) {
  const left = Math.max(0, Number(remaining) || 0);
  const head = left > 0
    ? `这一轮已经出现过保存动作，动作预算只剩 ${left} 个。`
    : '这一轮已经出现过保存动作，动作预算已经用尽（不能再调工具）。';
  const next = left > 0
    ? '下一步只花在保存结果上：保存成了就立刻读回新单号并交最终答复；没成（报错 / 读回不符 / 必录打回）就按报错只改目标单被点名字段，改对后再保存、立刻重存；重存成了再读回新单号；预算用完前仍不行就如实报告。'
    : '现在直接交最终答复：根据已有回执写清保存成没成、新单号有没有读到；没读到就写没读到。';
  return `（系统·保存收尾，不是用户新说的话）${head}现在别再等新窗口、重复截图或切页签核对无红*字段：
- 保存被「字段必录提示」打回：先关提示框，只补它点名的缺项；基础资料字段按字段文本入口（输入编码/名称，完全相同按 Enter / 模糊匹配左键点候选行），**读回为所选值才算填上**；补完立刻重新保存，别把重存拖到预算见底。
- 点过保存≠保存成功，判定口径看效果台账；动作回执失败（ok=false / GRID_VALUE_MISMATCH）就不算成，别带着没改对的字段保存。
- 出现业务软警告（例如「建议采购日期不能小于当前日期！是否继续？」）：为完成本次保存可以点具名「是」，但最终答复必须原样写出这条警告和最终落盘的值。
  - ${next}别把保存尝试说成已保存。`;
}

/**
 * 保存后即时读回到点了没有：保存动作真的执行了、这条提醒还没插过。
 * 与预算后段的「保存收口 / 保存收尾」无关，保存发生在哪一步都在下一步插一次。
 */
export function saveReadbackDue({ saveSeen = false, readbackSent = false } = {}) {
  return Boolean(saveSeen) && !readbackSent;
}

/** 插给模型的那条保存后即时读回消息（系统口吻，不是用户新说的话）。 */
export function saveReadbackText() {
  return `（系统·保存读回，不是用户新说的话）刚出现了保存动作（或点了保存）。先确认这一下有没有真的保存成功：
- 保存成没成按效果台账的写后确认口径判断，读回要落在同一扇窗 / 同一进程；还停在原单、或弹出必录 / 业务提示，就按提示只改当前目标单被点名的字段，改对后再保存 / 重存。
- 保存成功后，必须从单据标题栏或单据编号控件把新单号二次读回，以控件读到的原文为准（提示条 OCR 只辅助）；逐字核对易混字符（如 CGSQ 的 Q/U、0/O、1/I），确认无误再继续。
- 之后最终答复里的单号只用这一次读回的原文；保存前的临时值、记忆里的单号不算。没保存成或没读到，就如实写没读到。
- 不要提交、审核、删除。`;
}

/**
 * 本步要插哪一条保存提醒（至多一条）。
 *
 * 优先级 finish > readback > checkpoint：
 *   · finish 文本本身已经要求读回；预算只剩 0 时若先发 readback，会把收尾指引挤掉；
 *   · finish 发过之后又执行了一次新保存，仍由 readback 单独提醒（本步没发过 finish）；
 *   · checkpoint 只在还没出现过保存动作时触发；非「计划要保存」的活一律不插。
 * 成没成的判定不在这里：本函数只选时机与操作要点，证据在 effect-ledger。
 */
export function saveClosureNotice({
  plan,
  task = '',
  budget,
  toolCalls,
  saveActionSeen = false,
  saveExecutedThisStep = false,
  readbackSent = false,
  checkpointSent = false,
  finishSent = false,
} = {}) {
  if (!plan || !planRequiresSave(plan, task)) return null;
  const remaining = Math.max(0, (Number(budget) || 0) - (Number(toolCalls) || 0));
  if (saveFinishDue({ budget, toolCalls, saveSeen: saveActionSeen, finishSent })) {
    return { kind: 'finish', text: saveFinishText(remaining), remaining };
  }
  if (saveReadbackDue({ saveSeen: saveExecutedThisStep, readbackSent })) {
    return { kind: 'readback', text: saveReadbackText(), remaining };
  }
  if (!checkpointSent
    && saveCheckpointDue({ budget, toolCalls, saveSeen: saveActionSeen })) {
    return { kind: 'checkpoint', text: saveCheckpointText(remaining), remaining };
  }
  return null;
}

/**
 * 2026-12-23 · 金蝶 r11 基线的「grid 写失败还继续保存」（r5：`grid 要货日期` 报 COLUMN_NOT_FOUND，
 * 紧接着照样点保存；r8：`act grid` 报错后仍带着没改对的字段保存）。
 * 提示里早就写了「不得带着没写对的字段点保存」，模型照样点 —— 所以放到执行层拦：
 * `act grid` 写某一列失败后，这一列还没用 `act grid` 重写成功之前，**保存动作不执行**，
 * 回一条 `SAVE_BLOCKED_GRID` 说明，把模型挡回「先改对这一列并读回」或「如实报告没保存」。
 *
 * 口径（别写歪）：
 *   · 只认 `act grid` 的**写**（带 text 参数，空串也算清空）；只读的 grid 失败不拦保存；
 *   · 失败按列名记账；同一列 `act grid` 写成功（含读回一致）才算消掉 —— 只读一眼不消，
 *     因为读到的可能不是要写的值；同名表头/换页签都按列名算同一列；
 *   · 只拦 `act` / `browser` 的保存动作（与 isSaveAction 同一口径），不拦 todo / 提问 / 最终答复；
 *   · 不动保存动作的识别口径、不改预算、不自动替模型点保存。
 */

/** 这一条工具调用是不是 `act grid` 的「写」：带 text 参数（空串也算）才算要改这一格。 */
export function isGridWrite(name, args) {
  if (String(name ?? '') !== 'act') return false;
  if (String(args?.action ?? '') !== 'grid') return false;
  if (!String(args?.column ?? '').trim()) return false;
  return Object.prototype.hasOwnProperty.call(args ?? {}, 'text');
}

/** 从失败结果/回执里取错误码（取不到就按 GRID_FAILED 记）。 */
export function gridFailureCode(result) {
  if (!result || result.ok === true) return '';
  const text = `${result.error ?? ''} ${result.text ?? result.content ?? ''}`;
  const m = /\b((?:GRID|COLUMN|ROW|CELL|SAVE|POINT|NEED|BUSY|USER|HOST|WINDOW)_[A-Z0-9_]+)\b/.exec(text);
  return m ? m[1] : 'GRID_FAILED';
}

/**
 * 这次 grid 写失败要不要挂账。
 * COLUMN_NOT_FOUND 说明这一列在当前网格里根本不存在（例如「建议采购日期」是货源安排的表头字段，
 * 不是明细列）：再拿同一列写 act grid 永远不会成功，挂上账就把保存永久锁死（r20 实测 8 次被拦）。
 * 它不是「写了但没读回一致」的格子，不该进欠账；模型要改用点击/文本入口改值并读回。
 */
export function isGridPendingFailure(code) {
  return Boolean(code) && code !== 'COLUMN_NOT_FOUND';
}

/** 续跑用：从已有消息里复原「还没改对的列」（assistant 的 grid 写调用 → 对应 tool 回执）。 */
export function gridFailuresInMessages(messages) {
  const pending = new Map();
  if (!Array.isArray(messages)) return pending;
  const calls = new Map();
  for (const item of messages) {
    if (item?.role === 'assistant' && Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) {
        if (!call?.id) continue;
        const name = String(call?.function?.name ?? call?.name ?? '');
        let args = call?.function?.arguments ?? call?.args ?? {};
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args);
          } catch {
            args = {};
          }
        }
        calls.set(String(call.id), { name, args });
      }
      continue;
    }
    if (item?.role !== 'tool') continue;
    const call = calls.get(String(item.tool_call_id ?? ''));
    if (!call || !isGridWrite(call.name, call.args)) continue;
    const column = String(call.args.column ?? '').trim();
    const text = String(item.content ?? '');
    const failed = gridFailureCode({ ok: false, text });
    if (/grid\s*✓/.test(text) && !/grid\s*✗/.test(text)) pending.delete(column);
    else if (failed && isGridPendingFailure(failed)) pending.set(column, failed);
  }
  return pending;
}

/** 被拦下的那条保存回执（喂给模型；不是用户新说的话）。 */
export function gridBlockText(pending) {
  const rows = [...(pending instanceof Map ? pending.entries() : Object.entries(pending ?? {}))]
    .map(([column, code]) => `- 「${column}」${code ? `（${code}）` : ''}`);
  return `（系统·保存被拦下，不是用户新说的话）你刚才要做的保存**没有执行**：下面这些字段的 act grid 写入失败了，还没用 act grid 重写成功并读回：
${rows.join('\n')}
保存前先把它们改对：
- 用 act grid 把这一列重写一遍、读回一致（列名要写完整；报 COLUMN_NOT_FOUND 说明它不是明细网格列，不会挂账，要改用点击日期框/字段入口 + 键盘改值并读回，例如货源安排的「建议采购日期」是表头字段）。
- 写对了再点保存。
- 同一批欠账连续被拦 ${SAVE_BLOCK_STUCK_LIMIT} 次仍没改对，本轮会停下交人：别反复点保存硬耗步数。
- 确实写不进去（字段不能填 / 一直读回不符）：不要保存，直接如实报告哪个字段没写成、系统原文是什么。
不得带着没写对的字段保存。`;
}

/** 同一批 grid 欠账连续被拦、没有清账进展时给用户的停止答复。 */
export function gridBlockStuckText(pending, count = SAVE_BLOCK_STUCK_LIMIT) {
  const rows = [...(pending instanceof Map ? pending.entries() : Object.entries(pending ?? {}))]
    .map(([column, code]) => `- 「${column}」${code ? `（${code}）` : ''}`);
  return `（系统·保存前校验连续拦下，本轮已停止）保存前校验连续 ${count} 次拦下了保存，下面这些列的 act grid 写入仍没改对：
${rows.join('\n')}
本轮没有保存成功，也没有提交、审核或删除任何单据。请人工检查这些字段是否确实属于当前明细网格、为什么写入或读回失败；处理后再重跑。`;
}
