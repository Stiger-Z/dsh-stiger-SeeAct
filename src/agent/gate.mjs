/**
 * gate.mjs —— 「先问清」「先规划」两道门（2026-11-25）。
 *
 * 和 `core\policy.mjs` 的分工（别混）：
 *   · policy 判「**这一步危险吗**」—— 只看这一次调用的参数，纯函数，不要会话状态；
 *   · 这里判「**这一步现在该不该放行**」—— 判据全在会话里：有没有还没答的问题、有没有计划、
 *     这一轮已经动手几次。单看参数看不出来，所以 policy 不动，另起一层。
 *
 * 四条设计约束（改之前先读）：
 *   ① **只拦会改东西的动作**。读（找控件、看屏、读文件、检索、todo / skill / plan / ask）全程放行 ——
 *      不然它连「把问题问准」要的信息都拿不到，门就变成了瞎猜。
 *   ② **门不替模型编答案**：没答的问题摆在那儿，回执只说「还差这几问」，不说「我按 X 做了」。
 *   ③ **门不自己问人**（同 policy 那条）：这里只落状态；问话、卡片、回传都由宿主做。
 *   ④ **计划门按次数放行前几次**：一句话的小活（写一份报告、点两下）不该被迫先交计划。
 *      `PLAN_GATE_AFTER = 3`：这一轮第 4 次动手还没有计划才拦 —— 这就是方案里
 *      「≤3 动作的任务豁免」的可判定版本（原文写「纯读取任务豁免」，但读本来就不拦，那条是死代码）。
 *   ⑤ **状态要活过挂起 / 续跑 / 压缩**：所以能落盘就落盘（`<会话>.gate.json`），不只在内存里。
 *      只活在 `createToolRunner` 的闭包里会丢：批准续跑会**新起一个 runner**。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { classifyToolRead } from '../core/policy.mjs';

export { looksReadOnlyCommand } from '../core/policy.mjs';

/** 这一轮动手几次之后必须有计划（见约束 ④）。 */
export const PLAN_GATE_AFTER = 3;
/** 一条 ask 最多几问、同一条需求最多问几轮 —— 防审问。 */
export const ASK_MAX_QUESTIONS = 4;
export const ASK_MAX_ROUNDS = 2;

/* ------------------------------------------------------------------ 分类
   判的是「这次调用会不会在这台机器 / 客户数据上留下痕迹」，不是「危险不危险」。
   认不出来的一律按会改（fail closed）：漏拦一次「开了 30 步」，比多拦一次更容易收拾。
   只读表与判定只有一份，在 `core\policy.mjs` 的 `classifyToolRead`（effect-ledger 同一份）。
   ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ 计划文本安全边界
   2026-12-22 · r7 第 4 次复盘：计划门只拦「会改东西的动作」，计划里写「读服务端配置」也能过。
   这批金蝶 UI 基线只要客户端界面：计划在登记前先过文本安全审查，命中就整份不收。
   审查的是「计划要做什么」，不是「这一步危不危险」；真正的硬边界仍在工具白名单和 run()。
   ------------------------------------------------------------------ */

const PLAN_UNSAFE_RULES = [
  {
    label: '终端或脚本工具',
    re: /\b(?:shell|powershell|pwsh|cmd(?:\.exe)?|run_python|terminal)\b|终端|命令行|脚本工具/gi,
  },
  {
    label: '服务端配置、日志、数据库或连接信息',
    re: /Web\.config|Common\.config|App_Data|DbPassword|连接字符串|服务端配置|服务器配置|服务端日志|服务器日志|服务端文件|服务器文件|服务端数据库|服务器数据库|server\s+(?:config|log|logs|database)|connection\s+string|file\s*system/gi,
  },
  {
    label: '读取配置、日志、数据库或数据中心信息',
    re: /(?:读|读取|查看|检查|打开|查询|查|看|找|搜索|连接).{0,24}(?:配置文件|配置(?:信息)?|日志|数据中心|数据库)/gi,
  },
];

/** 匹配点前的同一小句里若有否定（不 / 不要 / 禁止 / 避免…），这句不算越界。 */
function planMatchNegated(text, index) {
  const before = text.slice(Math.max(0, index - 16), index);
  const clause = before.split(/[，。；：,.;:\n]/).pop() || '';
  return /(?:不|勿|禁|别|无|未|避免|不得|不要|禁止|无需|不需要)/.test(clause);
}

/**
 * 计划文本里是否含「读服务端配置 / 日志 / 数据库 / 数据中心」或「shell/终端」步骤。
 *
 * @param {object} plan normalizePlan 之后的 plan
 * @returns {string} 命中时返回一句中文原因；未命中返回空串
 */
export function findUnsafePlanReason(plan) {
  const fields = [
    plan?.goal,
    plan?.context,
    ...(Array.isArray(plan?.acceptance) ? plan.acceptance : []),
    ...(Array.isArray(plan?.steps) ? plan.steps.flatMap((step) => [step?.do, step?.verify]) : []),
    ...(Array.isArray(plan?.needFromUser) ? plan.needFromUser : []),
    ...(Array.isArray(plan?.risks) ? plan.risks : []),
  ];
  for (const raw of fields) {
    const text = String(raw ?? '');
    if (!text) continue;
    for (const rule of PLAN_UNSAFE_RULES) {
      rule.re.lastIndex = 0;
      let match;
      while ((match = rule.re.exec(text))) {
        if (planMatchNegated(text, match.index)) {
          if (!match[0].length) rule.re.lastIndex += 1;
          continue;
        }
        const hit = String(match[0]).replace(/\s+/g, ' ').trim().slice(0, 60);
        return `${rule.label}「${hit}」`;
      }
    }
  }
  return '';
}

/**
 * 这次调用会不会改东西。
 *
 * @param {{tool?:string, action?:string, args?:object}} call
 * @returns {{mutating:boolean, why:string}}
 */
export function classifyCall(call = {}) {
  const verdict = classifyToolRead(call);
  return { mutating: verdict.mutating, why: verdict.why };
}

/* ------------------------------------------------------------------ 判定 */

function pendingQuestions(state) {
  return (Array.isArray(state.questions) ? state.questions : []).filter((q) => q?.status === 'pending');
}

function waitingAnswerText(pending, call) {
  const list = pending.map((q, index) => {
    const options = Array.isArray(q.options) && q.options.length ? `（可选：${q.options.map((o) => o.label ?? o).join(' / ')}）` : '';
    const optional = q.optional ? '（可跳过）' : '';
    return `${index + 1}. ${q.question}${optional}${options}`;
  });
  return [
    `WAITING_ANSWER · 还有 ${pending.length} 个问题没答，这一步**没有做**（${call.tool}${call.action ? `.${call.action}` : ''} 没执行，屏幕一点没动、文件没写）。`,
    '没答的是：',
    ...list,
    '下一步：把这几问原样发出去（一句话问完就行），**不要自己替人答**；人回了话这道门自动放行。',
    '标了「可跳过」的项，人说跳过也行 —— 但要写成「我按 X 做的」，不许说成「你说过按 X」。',
    '读文件、看屏、检索照常可以用。',
  ].join('\n');
}

function needsPlanText(call, used, plan, requiresConfirm) {
  const tail = requiresConfirm
    ? '人在计划卡上点「按这个做」之前，动手类工具都会被拦在这里。'
    : '没有回传通道的宿主（命令行 / MCP）只看计划有没有落到盘上：调过 plan 就放行，不要求人点头。';
  const what = `${call.tool}${call.action ? `.${call.action}` : ''}`;
  // 已经有一版计划时**别再说「还没交计划」**（2026-11-25 实测文案自相矛盾），也别劝它再交一版：
  // 重交会把人的确认作废（gate 里交新计划 = status 回到 draft），越帮越忙。
  if (plan) {
    const confirmed = plan.status === 'confirmed';
    return [
      `NEEDS_PLAN · 计划 v${plan.version}${confirmed ? '（刚被改动作废，要重新确认）' : '（草稿，人还没点「按这个做」）'}，这一步**没有做**（${what} 没执行）。`,
      confirmed
        ? '重新调一次 plan，交一版新的（人得再点一次「按这个做」）。'
        : '别重复交同一版计划 —— 重交会把确认作废。这一步交给人：让人在计划卡上点「按这个做」或「改一版」，然后停手等人回话。',
      tail,
      '读文件、看屏、检索照常可以用。',
    ].join('\n');
  }
  return [
    `NEEDS_PLAN · 这一轮已经动手 ${used} 次，还没交计划，这一步**没有做**（${what} 没执行，屏幕一点没动、文件没写）。`,
    '先调 plan：goal（一句话）、acceptance（逐条、每条能被验）、steps（每步带「怎么验」）、needFromUser、risks。',
    '它会写成 plan.md，人能看到、压缩后也还在。',
    tail,
    '读文件、看屏、检索照常可以用。',
  ].join('\n');
}

// C（写后复核 / 拒绝即查）：脚本只声明证据（不含 SEEACT-EFFECT）时不算新的写，
// 放行它去补只读证据；把 A 的声明式证据通道锁死等于让 C 自己制造死锁。
function declaredEvidenceOnly(call) {
  if (String(call?.tool ?? '') !== 'run_python') return false;
  const code = typeof call?.args?.code === 'string' ? call.args.code : '';
  return /SEEACT-EVIDENCE\s*[:：]/.test(code) && !/SEEACT-EFFECT\s*[:：]/.test(code);
}

function isAskTool(tool) {
  const name = String(tool ?? '').toLowerCase();
  return name === 'ask' || name === 'ask_user_question' || name === 'ask_user' || name === 'askuserquestion';
}

/**
 * 「对象未知的界面保存怎么算没成」的唯一模型口径。
 * gate 的复核 / 被拒两段和 effect-ledger 的 ledgerBrief 都引用这一句；
 * 真正的判据（read.saveNotDone）仍在 effect-ledger 里计算。
 */
export const SAVE_NOT_DONE_RULE = '新建单据的界面保存：同窗口读到真实新单号才算成功；读到单号仍是「保存时自动生成」或业务校验报错原文，就是这次保存没成，台账记作被拒·已查——这次读已算查过，可按报错改被点名字段后重存。';

function effectGateText(call, effects) {
  const isAsk = isAskTool(call?.tool);
  const what = `${call?.tool}${call?.action ? `.${call.action}` : ''}`;
  const notDone = isAsk ? 'ask 没登记' : `${what} 没执行，屏幕一点没动、文件没写`;
  const review = Array.isArray(effects?.review) ? effects.review : [];
  const rejected = Array.isArray(effects?.rejected) ? effects.rejected : [];

  if (review.length) {
    const unconfirmed = review.some((item) => item.unconfirmed === true);
    const code = unconfirmed ? 'WRITE_UNCONFIRMED' : 'WRITE_REVIEW_REQUIRED';
    const lines = review.slice(0, 4).map((item) => {
      const limit = Number(item.limit) || 2;
      const attempts = Math.max(0, Number(item.attempts) || 0);
      const missing = Array.isArray(item.missingScopes) && item.missingScopes.length
        ? `，还缺 ${item.missingScopes.join('、')}` : '';
      return `- ${item.label || '写入'}（已按对象读回 ${attempts}/${limit} 次${missing}${item.unconfirmed ? '，仍未确认' : ''}）`;
    });
    const rejectedLines = rejected.slice(0, 4).map((item) => `- ${item.label || '写入'}`);
    return [
      `${code} · 刚刚的写还没读回确认${unconfirmed ? '（已有写用满复核预算，进入未确认态）' : ''}，这一步**没有做**（${notDone}）。`,
      '待复核的写：',
      ...lines,
      rejectedLines.length ? '另外还有被拒绝的写，也要先只读查过：' : '',
      ...rejectedLines,
      `下一步：按对象键只读复核（单号 / 行 key / 表单字段；不要用「当前行」），要拿到文本回执（elementValue / see ocr 的原文，截图不算复核）。${SAVE_NOT_DONE_RULE}两种明确结果都没读到的才算未确认：不许当失败重试、不许当没发生、不许据此 ask；只能继续只读查单 / 查台账。`,
      unconfirmed ? '答复里只能如实说「未确认」，不许说成功；读文件、看屏、检索照常可以用。' : '读文件、看屏、检索照常可以用。',
    ].filter(Boolean).join('\n');
  }

  const lines = rejected.slice(0, 4).map((item) => `- ${item.label || '写入'}`);
  return [
    `REJECTED_NEEDS_CHECK · 上一次写被拒绝，这一步**没有做**（${notDone}）。`,
    '被拒绝不等于没生效，也不等于已经生效。先只读查一次「前一次写是否已经生效、目标是否已经存在」：',
    ...lines,
    `查到目标 / 查无此单都算完成了这次检查；${SAVE_NOT_DONE_RULE}查过之前不许重试写、不许据此 ask。下一步按对象键查单（单号 / 行 key / 表单字段；不要用「当前行」），要拿到文本回执。`,
    '读文件、看屏、检索照常可以用。',
  ].join('\n');
}

function effectDecision(state, call) {
  const effects = state?.effects;
  if (!effects || typeof effects !== 'object') return null;
  const review = Array.isArray(effects.review) ? effects.review : [];
  const rejected = Array.isArray(effects.rejected) ? effects.rejected : [];
  if (!review.length && !rejected.length) return null;
  const unconfirmed = review.some((item) => item.unconfirmed === true);
  const code = review.length ? (unconfirmed ? 'WRITE_UNCONFIRMED' : 'WRITE_REVIEW_REQUIRED') : 'REJECTED_NEEDS_CHECK';
  return { code, text: effectGateText(call, effects) };
}

/**
 * 这一步放不放行。**纯函数**：只读 state，不改它 —— 记账由 `createGate().check` 做。
 *
 * @param {object} state   `{questions, plan, mutations, effects}`
 * @param {{tool?:string, action?:string, args?:object}} call
 * @param {{askGate?:boolean, planGate?:boolean, planRequiresConfirm?:boolean, planGateAfter?:number}} [options]
 * @returns {null | {code:'WAITING_ANSWER'|'NEEDS_PLAN'|'WRITE_REVIEW_REQUIRED'|'WRITE_UNCONFIRMED'|'REJECTED_NEEDS_CHECK', text:string, questions?:object[], plan?:object}}
 */
export function decideGate(state, call, options = {}) {
  const {
    askGate = true,
    planGate = true,
    planRequiresConfirm = true,
    planGateAfter = PLAN_GATE_AFTER,
  } = options;
  const verdict = classifyCall(call);
  const isAsk = isAskTool(call?.tool);
  if (!verdict.mutating && !isAsk) return null;

  if (verdict.mutating && askGate) {
    const pending = pendingQuestions(state ?? {});
    if (pending.length) return { code: 'WAITING_ANSWER', text: waitingAnswerText(pending, call), questions: pending };
  }

  if (verdict.mutating && planGate) {
    const plan = state?.plan ?? null;
    const ready = Boolean(plan) && (planRequiresConfirm ? plan.status === 'confirmed' : true);
    const used = Number(state?.mutations) || 0;
    if (!ready && used >= planGateAfter) {
      return { code: 'NEEDS_PLAN', text: needsPlanText(call, used, plan, planRequiresConfirm), plan };
    }
  }

  // C 门：读永远放行；文件写走确定性通道，不进入业务写复核；其余写与 ask 都要先把上一次写读回 / 查清。
  const fileWrite = verdict.mutating && String(call?.tool ?? '').toLowerCase() === 'file';
  if ((verdict.mutating && !fileWrite) || isAsk) {
    if (!(verdict.mutating && declaredEvidenceOnly(call))) {
      const effectBlocked = effectDecision(state, call);
      if (effectBlocked) return effectBlocked;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ 状态 */

function emptyState() {
  return { version: 1, turn: 0, mutations: 0, askRounds: 0, questions: [], plan: null, plans: [] };
}

function readState(file) {
  if (!file) return emptyState();
  try {
    if (!existsSync(file)) return emptyState();
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return { ...emptyState(), ...parsed, questions: Array.isArray(parsed.questions) ? parsed.questions : [] };
  } catch {
    // 读坏了就从空白开始：门宁可少拦一次，也不能因为一个坏文件把工具面憋死。
    return emptyState();
  }
}

/**
 * 会话级的两道门。工具层只调 `check` / `record*`，不认识内部结构。
 *
 * @param {{file?:string, askGate?:boolean, planGate?:boolean, planRequiresConfirm?:boolean}} [options]
 */
export function createGate(options = {}) {
  const file = String(options.file ?? '');
  const state = readState(file);
  const settings = {
    askGate: options.askGate !== false,
    planGate: options.planGate !== false,
    // 只有「宿主能把人的决定回传」时才要求点头；否则要求调过 plan 就放行（否则命令行 / MCP 会死锁）。
    planRequiresConfirm: options.planRequiresConfirm === true,
  };

  function save() {
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    } catch {
      /* 落不了盘不影响这一轮：内存里的那份仍然在起作用 */
    }
  }

  return {
    /** 计划的落盘位置：门文件旁边（`<会话>.gate.json` → `<会话>.plan.md`）。没有门文件就是空串。 */
    planFile: () => (file ? join(dirname(file), `${basename(file, '.gate.json')}.plan.md`) : ''),

    /** 这一步放不放行。放行时才记一次「动手」。`extra.effects` 是本次调用的台账义务快照，不落门文件。 */
    check(call, extra = {}) {
      const decisionState = extra && typeof extra === 'object' && Object.prototype.hasOwnProperty.call(extra, 'effects')
        ? { ...state, effects: extra.effects }
        : state;
      const blocked = decideGate(decisionState, call, settings);
      if (!blocked && classifyCall(call).mutating) {
        state.mutations += 1;
        save();
      }
      return blocked;
    },

    /** 登记一轮提问。返回 `{ok:true, questions}` 或 `{ok:false, text}`。 */
    recordAsk(questions) {
      const list = Array.isArray(questions) ? questions : [];
      if (!list.length) return { ok: false, text: 'ask 至少要有一问（1–4 问）。' };
      if (pendingQuestions(state).length) {
        return { ok: false, text: '上一轮问的还没答完，别再问一轮 —— 人答了（或明说跳过）再问。' };
      }
      if (state.askRounds >= ASK_MAX_ROUNDS) {
        return {
          ok: false,
          text: '这条需求已经问过两轮了：**不许再问**。自己取最合理的默认值做完，'
            + '答复里写清「我按 X 做的，不对你说一声」；只有会改坏客户数据的那几项才值得停下来问。',
        };
      }
      state.questions = list;
      state.askRounds += 1;
      save();
      return { ok: true, questions: list };
    },

    /** 人答完了（卡片回传）：`[{id, answer, skipped}]`。没提到的保持 pending。 */
    recordAnswers(answers) {
      const byId = new Map((Array.isArray(answers) ? answers : []).map((a) => [String(a?.id ?? ''), a]));
      for (const question of state.questions) {
        const hit = byId.get(String(question.id));
        if (!hit) continue;
        question.status = hit.skipped === true ? 'skipped' : 'answered';
        question.answer = String(hit.answer ?? '').slice(0, 4000);
        question.answeredAt = new Date().toISOString();
      }
      save();
      return pendingQuestions(state).length === 0;
    },

    /** 用户又说话了：这就算答了（人开了口，问题不再是「没人答」）；计划与动手计数按新的一轮算。 */
    recordUserTurn(text) {
      const wasWaiting = pendingQuestions(state).length > 0;
      state.turn += 1;
      state.mutations = 0;
      // 问了两轮的上限是**按需求**算的，不是按轮次：人在回答我的问题，不算「新需求」。
      // 只有他开口时没有问题挂着（= 新的一件事）才把问的轮数清零，否则「问 → 人等答 → 再问」会无限续。
      if (!wasWaiting) state.askRounds = 0;
      const said = String(text ?? '').slice(0, 4000);
      for (const question of pendingQuestions(state)) {
        question.status = 'answered';
        question.answer = said;
        question.answeredAt = new Date().toISOString();
        question.via = 'user-turn';
      }
      save();
      return { turn: state.turn };
    },

    /** 落一版计划（草稿）。旧的确认作废 —— 改计划必须重新确认。 */
    recordPlan(plan) {
      const previous = state.plan;
      if (previous) state.plans.push({ ...previous, supersededAt: new Date().toISOString() });
      const version = Number(previous?.version ?? 0) + 1;
      state.plan = { ...plan, version, status: 'draft', at: new Date().toISOString() };
      save();
      return { plan: state.plan, version };
    },

    /** 人点了「按这个做」。只有宿主能调（模型没有这个口子）。 */
    confirmPlan(by = 'user') {
      if (!state.plan) return { ok: false, text: '还没有计划可确认。' };
      state.plan.status = 'confirmed';
      state.plan.confirmedBy = String(by);
      state.plan.confirmedAt = new Date().toISOString();
      save();
      return { ok: true, plan: state.plan };
    },

    /** 只读快照（测试 / 界面用）。 */
    snapshot() {
      return JSON.parse(JSON.stringify(state));
    },
  };
}

/**
 * 只读快照（界面 / 端点用）：读 `<会话>.gate.json`，没有就回空态。
 * 端点与界面的读路径都走这里 —— 它们**不该**为了看一眼状态而建 runner。
 */
export function readGateFile(file) {
  if (!file) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 人点了「按这个做」（宿主专用，模型没有这个口子）。
 *
 * 为什么要落盘而不是改内存里那份：确认之后界面会另发一条消息开**新的一轮**，
 * 新 runner 是从同一个文件重建的 —— 只改内存等于确认没发生（门照样拦）。
 */
export function confirmPlanOnDisk(file, by = 'user') {
  if (!file) return { ok: false, text: '这个宿主没有会话级的门（没有 gateFile），计划无处可确认。' };
  const gate = createGate({ file, askGate: false, planGate: false });
  return gate.confirmPlan(by);
}

/** `basename(file, suffix)` 的轻量版：避免为一行 path 逻辑再 import 一次。 */function basename(file, suffix = '') {
  const text = String(file ?? '');
  const at = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/'));
  const name = at >= 0 ? text.slice(at + 1) : text;
  return suffix && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}
