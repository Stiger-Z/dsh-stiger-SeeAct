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

import { classifyMcpTool } from '../core/policy.mjs';

/** 这一轮动手几次之后必须有计划（见约束 ④）。 */
export const PLAN_GATE_AFTER = 3;
/** 一条 ask 最多几问、同一条需求最多问几轮 —— 防审问。 */
export const ASK_MAX_QUESTIONS = 4;
export const ASK_MAX_ROUNDS = 2;

/* ------------------------------------------------------------------ 分类
   判的是「这次调用会不会在这台机器 / 客户数据上留下痕迹」，不是「危险不危险」。
   认不出来的一律按会改（fail closed）：漏拦一次「开了 30 步」，比多拦一次更容易收拾。
   ------------------------------------------------------------------ */

/** act 里只读的动作（其余按会改算 —— 新增动作默认被拦，宁可有人来补这张表）。 */
const ACT_READ = new Set(['find', 'element_at', 'elementat', 'status', 'listwindows', 'wait', 'arm', 'learn', 'scroll']);

/** browser 里只读的动作（eval 按 policy 的口径也算读：写动作该走 click / type / keys）。 */
const BROWSER_READ = new Set(['query', 'snapshot', 'read', 'wait', 'shot', 'eval', 'tabs', 'use', 'status', 'network', 'console', 'open', 'attach']);

/** file 里只读的动作。 */
const FILE_READ = new Set(['read', 'list', 'open', 'glob', 'grep']);

/**
 * shell 的命令「是不是只读」。
 *
 * 为什么要判：读进程、看目录、查端口全靠 shell，要是每条都当「动手」，门就没法开。
 * 判法保守 —— **认得出才放行**：
 *   · 有重定向（`>` / `<`）一律当写；
 *   · 按 `|` `;` `&&` `||` 切开，**每一段**的第一个词都得在只读表里；
 *   · 表里没有的（含 `node` / `python` / `git` 这类能干活的）一律当写。
 * 误判代价不对称：把读判成写 = 多一次 plan（人能关开关）；把写判成读 = 门形同虚设。
 */
const SHELL_READ_VERBS = new Set([
  'get-process', 'get-childitem', 'get-content', 'get-item', 'get-itemproperty', 'get-command',
  'get-help', 'get-service', 'get-date', 'get-location', 'get-member', 'get-module', 'get-history',
  'select-object', 'where-object', 'select-string', 'measure-object', 'sort-object', 'group-object',
  'format-table', 'format-list', 'format-wide', 'out-string', 'out-host', 'write-output', 'write-host',
  'test-path', 'test-connection', 'test-netconnection', 'resolve-path', 'split-path', 'join-path',
  'convertto-json', 'convertfrom-json', 'compare-object', 'foreach-object',
  'dir', 'ls', 'cat', 'type', 'where', 'where.exe', 'whoami', 'hostname', 'ipconfig', 'netstat',
  'ping', 'tasklist', 'ver', 'echo', 'pwd', 'cd', 'dirs', 'tree',
]);

export function looksReadOnlyCommand(command) {
  const text = String(command ?? '').trim();
  if (!text) return false;
  if (/[<>]/.test(text)) return false;
  const segments = text.split(/\s*(?:\||;|&&|\|\|)\s*/).filter(Boolean);
  if (!segments.length) return false;
  return segments.every((segment) => {
    const first = segment.trim().split(/\s+/)[0].toLowerCase().replace(/^['"]+|['"]+$/g, '');
    return SHELL_READ_VERBS.has(first);
  });
}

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
  const tool = String(call.tool ?? '').toLowerCase();
  const action = String(call.action ?? '').toLowerCase();
  const args = call.args && typeof call.args === 'object' ? call.args : {};

  // MCP / ERP：和审批层同一套名字判据（认得出是查询才算读，其余按写）。
  const mcp = /^mcp__([\w-]+)__(.+)$/.exec(tool);
  if (mcp) {
    const verdict = classifyMcpTool({ server: mcp[1], tool: mcp[2] });
    return { mutating: verdict.kind !== 'read', why: `${mcp[1]}/${mcp[2]}：${verdict.kind === 'read' ? '查询' : '写操作'}` };
  }

  if (tool === 'see') return { mutating: false, why: '看屏' };
  if (tool === 'act') {
    const read = ACT_READ.has(action);
    return { mutating: !read, why: read ? `act.${action} 只读` : `act.${action || '(没给 action)'} 会点/打字` };
  }
  if (tool === 'browser') {
    const read = BROWSER_READ.has(action);
    return { mutating: !read, why: read ? `browser.${action} 只读` : `browser.${action || '(没给 action)'} 会动页面` };
  }
  if (tool === 'file') {
    const read = FILE_READ.has(action);
    return { mutating: !read, why: read ? `file.${action} 只读` : `file.${action || '(没给 action)'} 会写盘` };
  }
  if (tool === 'shell') {
    const read = looksReadOnlyCommand(args.command ?? args.cmd);
    return { mutating: !read, why: read ? '命令按只读对待' : '命令会改这台机器（或认不出是不是只读）' };
  }
  // 代码能写盘、能起进程 —— 没有可判的依据，按会改算（方案里「纯算 Python 放行」不可判定）。
  if (tool === 'run_python') return { mutating: true, why: 'Python 能读写本机，按会改对待' };
  if (tool === 'schedule') {
    const read = action === 'list' || action === '';
    return { mutating: !read, why: read ? 'schedule.list 只读' : `schedule.${action} 会留下按时间自动跑的活` };
  }
  // 例程（D6）：run 是照着录好的路径点屏幕（空跑除外）；note 会写 scene.md；list 只读。
  if (tool === 'routine') {
    const read = action === 'list';
    const dry = args.dryRun === true;
    return {
      mutating: !read && !dry,
      why: read ? 'routine.list 只读' : dry ? `routine.${action} 空跑，不碰屏幕` : `routine.${action || '(没给 action)'} 会照着录好的路径动桌面`,
    };
  }
  // 提问、计划、清单、取技能正文、联网读：都不碰这台机器。
  return { mutating: false, why: `${tool || '(空工具)'} 不碰数据` };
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

/**
 * 这一步放不放行。**纯函数**：只读 state，不改它 —— 记账由 `createGate().check` 做。
 *
 * @param {object} state   `{questions, plan, mutations}`
 * @param {{tool?:string, action?:string, args?:object}} call
 * @param {{askGate?:boolean, planGate?:boolean, planRequiresConfirm?:boolean, planGateAfter?:number}} [options]
 * @returns {null | {code:'WAITING_ANSWER'|'NEEDS_PLAN', text:string, questions?:object[], plan?:object}}
 */
export function decideGate(state, call, options = {}) {
  const {
    askGate = true,
    planGate = true,
    planRequiresConfirm = true,
    planGateAfter = PLAN_GATE_AFTER,
  } = options;
  const verdict = classifyCall(call);
  if (!verdict.mutating) return null;

  if (askGate) {
    const pending = pendingQuestions(state ?? {});
    if (pending.length) return { code: 'WAITING_ANSWER', text: waitingAnswerText(pending, call), questions: pending };
  }

  if (planGate) {
    const plan = state?.plan ?? null;
    const ready = Boolean(plan) && (planRequiresConfirm ? plan.status === 'confirmed' : true);
    const used = Number(state?.mutations) || 0;
    if (!ready && used >= planGateAfter) {
      return { code: 'NEEDS_PLAN', text: needsPlanText(call, used, plan, planRequiresConfirm), plan };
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

    /** 这一步放不放行。放行时才记一次「动手」。 */
    check(call) {
      const blocked = decideGate(state, call, settings);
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
