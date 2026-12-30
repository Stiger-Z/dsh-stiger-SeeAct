/**
 * handover.mjs —— 「同一个动作连试 3 次还不行，就停下来说人话」（0.65.0）。
 *
 * 为什么要这一层（2026-11-18 用户原话：「我们可以设置成试错 3 次就提醒用户接管么，用户操作了你学习一下
 * 用户操作，下次改进」）：模型在那台机器上点不开一格的时候，会自己换姿势重试（id → x/y → ocr → 再 id），
 * 每次都是一个新调用、都返回一句失败；它没有任何地方能看出「我已经在同一个地方试了 5 次」，
 * 于是把时间花在第 4、5 次上，而人只要看一眼就点开了。这里把「同一个步骤的在途失败」记成一条账，
 * 到第 N 次（默认 3）就把回执换成 `STEP_HANDOVER`：**别再试了，叫人来**。
 *
 * 代码名为什么叫 `STEP_HANDOVER` 而不是复用 `HANDOVER_REQUIRED`：后者 0.29.0 起专指「密码框 / 验证码 ——
 * 工具故意不打」，处置是「人等一会儿、填完继续」。这两件事的下一步完全不同，混在一个码里模型就得靠猜。
 *
 * 三条口径：
 *   ① **按「步骤」记账，不按调用**：签名 = 动作 + 目标窗口 + 这次要动的那个东西（控件名 / id / 点 / 文字）。
 *      同一格用不同手段点，签名归一后仍算同一步 —— 这正是「换着姿势重试」该被一起数进去的原因。
 *   ② **不是失败都算**：`BUSY_QUEUED`（桌面被占，一步都没动）、`NEEDS_APPROVAL`（在等人点头）、
 *      `SEEACT_STOPPED_BY_USER`（人按了 Esc）、`ARM_NOT_HOLDER` 都不算「试错」；
 *      算的是「引擎说这一步没做成」。
 *   ③ **成功一次就清零**：同一会话里任何一步成了，账就清 —— 换了目标的那种失败不该被前一步连坐。
 *
 * 记账只在本进程内存里（10 分钟窗口）：它服务的是「这一轮活」，不是长久的经验。
 * 长久的经验走 `act({action:"learn"})` 录下来的步骤（`src\core\learn.mjs`）。
 */

/** 连续失败到这个数就交给人（设置里可调 2–10）。 */
export const DEFAULT_HANDOVER_AFTER = 3;
/** 账的有效期：10 分钟没再动过就忘了它（换个话题重新开始，别让旧账一直压着）。 */
export const HANDOVER_WINDOW_MS = 10 * 60 * 1000;

/** 这些不是「试了没成」，不该把账往前推。 */
const NOT_A_TRY = new Set([
  'BUSY_QUEUED', // 桌面被另一份见行占着：一步都没动
  'NEEDS_APPROVAL', // 在等人点头
  'HANDOVER_REQUIRED', // 已经交给人了（密码 / 验证码那种）
  'USER_TYPING', // 人在打字，这一步按规矩没动（0.95.0）——不是失败，等停手再做
  'STEP_HANDOVER', // 这一步已经交给人了
  'SEEACT_STOPPED_BY_USER', // 人按了 Esc
  'USER_STOPPED', // flow 被有意停止（不是试错）
  'INSTRUCTION_CHANGED', // 轮到一半用户改了下一句（不是试错）
  'STOPPED_BY_USER',
  'ARM_NOT_HOLDER', // 停止归属不在这条会话
  // 2.26.x：目标权限高于见行，写动作在派发前就整条停住了。处置是向用户要管理员权限并重启，
  // 不是「换个姿势再试」；若把它计入连试 3 次，第三次会被换成 STEP_HANDOVER 把人叫去手点。
  'ELEVATION_REQUIRED',
  // 2026-12-25 · P0 screenRev：画面在你看过之后变了（或核不了这版画面）→ 这一步一个键都没发，该做的是重新看，
  // 不是「换个姿势再试」；计入连试 3 次会把人叫去手点，方向就错了。
  'STALE_SCREEN',
]);

/** 归一「几次算够」：设置里给 2–10，其余一律回默认 3。 */
export function handoverAfterOf(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 2 && n <= 10 ? Math.floor(n) : DEFAULT_HANDOVER_AFTER;
}

/** 这一步要动的那个东西（控件名优先：换 id / 换坐标点同一格时签名才归一）。 */
function locatorOf(args = {}, result = null) {
  const el = result?.meta?.element ?? result?.meta?.target ?? null;
  const named = el?.name ?? el?.automationId;
  const candidates = [
    named,
    args?.name,
    args?.ocr,
    args?.query,
    args?.id,
    args?.target,
    args?.x !== undefined ? `@${args.x},${args.y}` : '',
    args?.text ? `文「${String(args.text).slice(0, 12)}」` : '',
    args?.keys ? `键 ${[].concat(args.keys).join('+')}` : '',
  ];
  for (const value of candidates) {
    const text = String(value ?? '').trim();
    if (text) return text;
  }
  return '';
}

/**
 * 步骤签名：`动作|窗口|那个东西`。窗口只认显式给的（windowId / windowTitle / pid）——
 * 靠「当前前台」的动作不写窗口，签名就是 `动作||那个东西`（同一格在不同轮次里仍是同一步）。
 */
export function stepSignature({ action = '', args = {}, result = null } = {}) {
  const win = String(args?.windowId ?? args?.windowTitle ?? (args?.pid !== undefined ? `pid:${args.pid}` : '')).trim();
  return `${String(action)}|${win}|${locatorOf(args, result)}`;
}

/** 本进程的账：signature → { count, since, lastCode, lastText, tries[] }。 */
const books = new Map();

function prune(now = Date.now()) {
  for (const [key, entry] of books) {
    if (now - entry.updatedAt > HANDOVER_WINDOW_MS) books.delete(key);
  }
}

/** 这一步现在记到第几次（不记账，只读；`act status` 之类的想报给人时用）。 */
export function handoverBook(owner = '', signature = '') {
  const key = `${owner}|${signature}`;
  const entry = books.get(key);
  if (!entry) return null;
  if (Date.now() - entry.updatedAt > HANDOVER_WINDOW_MS) {
    books.delete(key);
    return null;
  }
  return { count: entry.count, since: entry.since, lastCode: entry.lastCode };
}

/** 清掉一条会话的账（`arm` / 人接管之后重来）。不传 owner = 全清。 */
export function clearHandover({ owner = null } = {}) {
  if (owner === null) {
    const n = books.size;
    books.clear();
    return n;
  }
  let n = 0;
  for (const key of [...books.keys()]) {
    if (key.startsWith(`${owner}|`)) {
      books.delete(key);
      n += 1;
    }
  }
  return n;
}

/**
 * 记一次结果，回答「是不是该交给人了」。
 *
 * @param {object} opts
 * @param {string} [opts.owner]   调用方（会话名）；不同会话各记各的账
 * @param {string} [opts.action]  act 动作名
 * @param {object} [opts.args]    这次调用给的参数（签名用）
 * @param {object} [opts.result]  回执（`meta.ok === false` 算失败）
 * @param {any}    [opts.error]   抛出来的异常（也算失败）
 * @param {number} [opts.after]   「几次算够」（默认 3）
 * @returns {{count:number, handedOver:boolean, signature:string, lastCode:string, skipped:string, cleared:boolean}}
 */
export function noteActOutcome({ owner = '', action = '', args = {}, result = null, error = null, after = DEFAULT_HANDOVER_AFTER, now = Date.now() } = {}) {
  prune(now);
  const signature = stepSignature({ action, args, result });
  const key = `${owner}|${signature}`;
  const ok = !error && result?.meta?.ok !== false;
  const code = String(error?.code ?? result?.meta?.error ?? error?.message ?? '');

  if (ok) {
    // 成功一次就清零：换成「这一格已经点开了」，不该再被前面的失败连坐
    const cleared = books.delete(key);
    return { count: 0, handedOver: false, signature, lastCode: '', skipped: '', cleared };
  }
  if (NOT_A_TRY.has(code)) {
    const entry = books.get(key);
    return { count: entry?.count ?? 0, handedOver: false, signature, lastCode: code, skipped: code, cleared: false };
  }

  const entry = books.get(key) ?? { count: 0, since: now, tries: [] };
  entry.count += 1;
  entry.updatedAt = now;
  entry.lastCode = code;
  entry.tries.push({ at: now, code });
  if (entry.tries.length > 5) entry.tries.shift();
  books.set(key, entry);

  const limit = handoverAfterOf(after);
  return {
    count: entry.count,
    handedOver: entry.count >= limit,
    signature,
    lastCode: code,
    skipped: '',
    cleared: false,
    limit,
    tries: entry.tries.map((t) => t.code),
  };
}

/**
 * 交接给人的回执（中文，模型照着做）。
 * 关键一句是「先开录再叫人做」—— 顺序反了就学不到东西。
 */
export function handoverText({ count = DEFAULT_HANDOVER_AFTER, limit = DEFAULT_HANDOVER_AFTER, step = '', lastCode = '', detail = '', tries = [] } = {}) {
  const chain = tries.length > 1 ? `（这几次：${tries.slice(-3).join(' → ')}）` : '';
  return [
    `act ✗ STEP_HANDOVER · 「${step || '这一步'}」已经连试 ${count} 次都没做成${detail ? `（最后一次：${lastCode} · ${detail}）` : `（最后一次：${lastCode || 'FAILED'}）`}${chain}。`,
    `规矩：**别换着姿势再试第 ${count + 1} 次**（阈值 ${limit}）。这一步人看一眼就点开了，接着试只是在烧时间。`,
    '① 先调 `act({action:"learn",mode:"start"})` —— 它立刻返回、只读不点，不影响你接着说话；',
    '② 在回复里请人接手：现在请你在那个窗口里把这一步做完；',
    '③ 人做完调 `act({action:"learn",mode:"stop"})` —— 人的做法会推成步骤落盘（`learned\\*.json` + `routine.json`），下次照它做，也能写进知识包；',
    '④ 不想录也能接着干：先 `act({action:"find"})` 重新定位再来（成功一次，这本账自己清零）。',
  ].join('\n');
}

/** 只给台架用：清空所有账。 */
export function _resetHandoverForTest() {
  books.clear();
}
