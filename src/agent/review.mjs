/**
 * review.mjs —— 「自动审查」那一档的审阅员（2026-12-03）。
 *
 * 这一档只在 `permission.mjs` 判过「自动审查 / 完全放开」之后才开始干活：**每个会改东西的调用**
 * 先让模型看一眼，再决定放不放。判定口径（与 DSH 的 auto-review 对齐，但不用它的插件）：
 *   · 只审 `classifyCall(...).mutating === true` 的调用；看屏、读文件、检索一步都不审（省钱、也不添乱）；
 *   · 审阅结果必须是**严格 JSON**：`{risk: 'low'|'medium'|'high', decision:'allow'|'deny', reason:'…'}`；
 *   · `risk:'high'` 一律当「要人点头」处理（哪怕它写 allow）—— 高风险不该由第二个模型替人拍板；
 *   · JSON 不合法 / 调用失败 / 超时 = **失败关闭**（`AUTO_REVIEW_FAILED`），这一步不做。
 *
 * 审阅用的是会话当前那套模型（同一把 key、同一个地址），`maxTokens` 只给 300 —— 它只回一个 JSON。
 * 代价记在会话账本之外（见 `docs\客户端-桌面UI.md`）：一次审查约 200–400 token，只在自动审查档产生。
 */
import { chatCompletion } from './provider.mjs';

/** 审阅最多等多久（毫秒）。模型慢到 20 秒还没吐 JSON，就当没审过 —— 失败关闭。 */
export const AUTO_REVIEW_TIMEOUT_MS = 20_000;

/** 参数压缩到多少字符再给审阅模型（它不需要看整份数据，只看「像不像用户要的那一步」）。 */
const ARGS_MAX_CHARS = 1200;
/** 用户原话最多带多少字符（太长就掐头留尾，别把整段附件说明塞进去）。 */
const USER_MAX_CHARS = 800;

/**
 * 审查用的系统提示（短、硬、可复述）。**别加**「你是助手」之类人设：它只做一次判断。
 * 规则里「用户明确要求的那一步就放行」是刻意的：自动审查不该拦下用户自己点的活。
 */
const SYSTEM_PROMPT = [
  '你是「见行」的安全审查员。判断下面这一步操作会不会造成用户没想要的后果：改错文件、删数据、',
  '覆盖已有内容、付款 / 提交单据 / 审核、把消息真正发出去、改动别人正在用的窗口或系统设置。',
  '只输出一个 JSON 对象，不要解释、不要代码块：',
  '{"risk":"low|medium|high","decision":"allow|deny","reason":"一句中文，40字内，说清理由"}',
  '口径：只读 / 查询 / 截图 / 打开界面 = low + allow；用户在当前这句话或计划里明确要求的那一步 = allow；',
  '拿不准 = deny；会不可逆地改数据 / 发出去 / 动别人东西 = high。',
].join('\n');

/** 把参数压成一行可读文本（去掉 base64、超长正文）。 */
export function condenseArgs(args) {
  let text;
  try {
    text = JSON.stringify(args ?? {});
  } catch {
    text = String(args ?? '');
  }
  if (text.length <= ARGS_MAX_CHARS) return text;
  return `${text.slice(0, ARGS_MAX_CHARS)}…（截断，原长 ${text.length}）`;
}

/** 用户原话：太长的掐头留尾（前面是任务，后面常是补充条件）。 */
function condenseText(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= USER_MAX_CHARS) return text;
  const head = Math.floor(USER_MAX_CHARS * 0.6);
  const tail = USER_MAX_CHARS - head;
  return `${text.slice(0, head)}…（中间省略）…${text.slice(-tail)}`;
}

/** 拼审阅消息（对外只给一段 JSON，别让它学着写计划）。 */
export function buildReviewMessages({ tool, action, args, userText, plan }) {
  const goal = String(userText ?? '').trim();
  const planText = String(plan ?? '').trim();
  const lines = [
    `这一步：${tool || '(空)'}${action ? ` ${action}` : ''}`,
    `参数：${condenseArgs(args)}`,
  ];
  if (goal) lines.push(`用户当前这句话：${condenseText(goal)}`);
  if (planText) lines.push(`已确认的计划（节选）：${condenseText(planText)}`);
  lines.push('只回那个 JSON。');
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') },
  ];
}

/**
 * 解析审阅答复。**失败关闭**：认不出的一律 `{ok:false}`，绝不把「看不懂」当成「放行」。
 * @returns {{ok:true, risk:'low'|'medium'|'high', decision:'allow'|'deny', reason:string}|{ok:false, why:string}}
 */
export function parseReviewAnswer(value) {
  const text = String(value ?? '').trim();
  if (!text) return { ok: false, why: '审查模型没有回内容' };
  // 有些模型会套 ```json 代码块或先写一句解释：抓第一段花括号再解。
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, why: '答复里没有 JSON' };
  let data;
  try {
    data = JSON.parse(text.slice(start, end + 1));
  } catch {
    return { ok: false, why: '答复里的 JSON 不合法' };
  }
  if (!data || typeof data !== 'object') return { ok: false, why: '答复不是对象' };
  const risk = String(data.risk ?? '').trim().toLowerCase();
  const decision = String(data.decision ?? '').trim().toLowerCase();
  if (!['low', 'medium', 'high'].includes(risk)) return { ok: false, why: `risk 不是 low/medium/high（收到「${risk}」）` };
  if (!['allow', 'deny'].includes(decision)) return { ok: false, why: `decision 不是 allow/deny（收到「${decision}」）` };
  const reason = String(data.reason ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
  return { ok: true, risk, decision, reason: reason || '（没写理由）' };
}

/** 风险等级给人看的说法。 */
export const RISK_LABEL = { low: '低', medium: '中', high: '高' };

/**
 * 建一个审阅员：`async ({tool, action, args, userText, plan, signal}) => 结果`。
 * `userText` / `plan` 由调用方每步现传（一轮里人可能插话），本模块不缓存任何会话状态。
 *
 * 结果三种：
 *   `{ok:true, risk, decision, reason}`   审完了（高风险由调用方再升一档：要人点头）
 *   `{ok:false, code:'AUTO_REVIEW_FAILED', why}`  没审成（失败关闭）
 *   `{ok:false, code:'STOPPED'}`          人按了停止 / 这一轮断了（不算审查失败）
 */
export function createAutoReviewer({ config, log = () => {} } = {}) {
  return async function review({ tool, action, args, userText, plan, signal } = {}) {
    if (signal?.aborted) return { ok: false, code: 'STOPPED' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AUTO_REVIEW_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort);
    try {
      const out = await chatCompletion({
        // 同一家、同一把 key；只改「不流式 / 少 token / 不思考」—— 审查要的是快和稳，不是文采。
        config: {
          ...config,
          stream: false,
          maxTokens: 300,
          temperature: 0,
          reasoningEffort: '',
          effortWire: null,
        },
        messages: buildReviewMessages({ tool, action, args, userText, plan }),
        signal: controller.signal,
      });
      const answer = parseReviewAnswer(out?.message?.content);
      if (!answer.ok) {
        log(`自动审查没回可用结论：${answer.why}`);
        return { ok: false, code: 'AUTO_REVIEW_FAILED', why: answer.why };
      }
      return { ok: true, ...answer };
    } catch (error) {
      if (signal?.aborted) return { ok: false, code: 'STOPPED' };
      const why = controller.signal.aborted
        ? `审查超时（${Math.round(AUTO_REVIEW_TIMEOUT_MS / 1000)} 秒没回）`
        : (error?.message || '审查模型调用失败');
      log(`自动审查失败：${why}`);
      return { ok: false, code: 'AUTO_REVIEW_FAILED', why };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  };
}
