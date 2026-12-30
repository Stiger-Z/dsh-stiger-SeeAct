/**
 * routine.mjs —— 0.29.0 · E：**教一次 → 存成技能草稿 → 可回放**。
 *
 * 三件东西、一个对象模型（别再开第二套存储）：
 *   · 草稿（`skill draft`）从一次会话的事件流里抄出「哪一步、点/打了什么」；
 *   · 技能 = `routine.json`（可执行）+ `SKILL.md`（人看的说明），同一个目录；
 *   · 回放（`routine run`）先验前置条件，再逐步执行，每步可带 `expect` 验证。
 *
 * 口径（跟 trace 的隐私规矩一致）：
 *   · **不留旧 id**：元素 id 一次会话就失效，回放按 `name`/`ocr` 现场找；草稿里出现 id 只当证据留着，执行前扔掉；
 *   · **不留密码**：`secret` 只留名字；识别出是密码框/验证码的步骤标 `manual:true`，回放**停下来交给人**，不硬闯；
 *   · 没坐标自动回放：`x`/`y` 不抄（换分辨率就错），要靠 `name`/`ocr`。
 *
 * 参数化（0.37.0 · v2）：`routine.json` 顶层 `params[]` 声明，步骤里写 `{{名字}}`；回放前一次性
 * 解析成值再派发（**只替换值**：args / target / expect / 前置 / 后置），缺必填就一步不动（phase:'params'）。
 * 秘密不进参数表 —— 密码/验证码仍走步骤里的 `secret:"名字"`（凭据库），理由见 validateRoutine。
 *
 * 纯函数 + 一个执行器：执行器不自己建引擎，`runAct` 从外面传（CLI / 界面 / 台架共用同一份）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { classifyAction } from '../core/policy.mjs';
import { parseWindowId } from '../core/window-id.mjs';
import { stateDir } from '../license/license.mjs';

export const ROUTINE_VERSION = 1;

/** 回放允许的动作：只做机械动作，不做判断（flow 可以，但它内部也是机械串联）。 */
const ACT_ACTIONS = new Set(['click', 'type', 'grid', 'key', 'scroll', 'drag', 'activate', 'launch', 'close', 'wait', 'flow']);

/**
 * 「取数」动作：走通了却什么都没拿到，按失败算（D2），除非步骤写了 `allowEmpty`。
 * 桌面通道只有 `grid` 是取数（`find`/`msaa`/`ocr` 这些只读动作**不进例程** —— 例程只做机械动作，
 * 要看屏幕再决定下一步那是模型的活）；网页通道是 read/query/snapshot 那一批。
 */
const READ_ACTIONS = Object.freeze({
  act: new Set(['grid']),
  browser: new Set(['read', 'query', 'snapshot', 'tabs', 'network', 'console', 'extract']),
});

/**
 * 「这一步发出去就收不回来」的样子（D3）：存草稿 / 教一次时按落点文字自动标 `outward`。
 * 只是猜，允许人/模型改；猜错的代价是「多要一次点头」，不是「少拦一次」。
 */
const OUTWARD_LABEL_RE = /保存|提交|审核|发送|确认|付款|支付|缴款|扣款|删除|下推|申报|报送|上传|盖章|签章|签收/;

/** 这一步的文字像不像「向外发」的动作（草稿/教时用）。 */
export function looksOutward(...texts) {
  return texts.some((text) => typeof text === 'string' && OUTWARD_LABEL_RE.test(text));
}

/**
 * 回放里 `open` 的 URL 只许 http/https（ec 的 `WEB_ONLY`）。
 *
 * 为什么保存时拦、回放时再拦一次：`javascript:` 交给 CDP 等于**在页面里跑任意代码**，
 * 它不经过任何审批门（审批按动作文字判，按不到一段地址里）；而 `file://` 能读本机文件。
 * 例程文件是明文 JSON、人能改，所以保存时的校验挡不住「存完再改」——回放前必须自己再看一眼。
 *
 * @param {unknown} url
 * @returns {boolean} true = 是 http/https 地址
 */
export function isWebUrl(url) {
  const text = String(url ?? '').trim();
  return /^https?:\/\/[^\s]+$/i.test(text);
}


/** 抄录时**不带走**的坐标类参数：换分辨率/挪窗口就错，宁可让回放现场按名字找。 */
const DROP_ARGS = ['id', 'x', 'y', 'toX', 'toY', 'pointCheckMs', 'allowForeignWindow', 'force', 'dispatch'];

/** 两条通道：act 吃 UIA/OCR（桌面），browser 吃 DOM 选择器（网页）—— 定位口径不通，别混着抄。 */
export const ROUTINE_CHANNELS = Object.freeze(['act', 'browser']);
/** browser 通道能录/放的页面动作（不在这里的：launch/attach/close/shutdown/eval/shot 都不进例程）。 */
const BROWSER_ACTIONS = new Set(['open', 'click', 'type', 'keys', 'wait', 'read', 'query', 'hover', 'use', 'tabs', 'extract']);
/** 这些是 act 专用的参数，出现在 browser 例程里一定是抄错通道了。 */
const ACT_ONLY_KEYS = ['id', 'name', 'ocr', 'windowTitle', 'x', 'y', 'toX', 'toY', 'pointCheckMs'];
const NAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const channelOf = (routine) => (routine?.channel === 'browser' ? 'browser' : 'act');

/** 参数名（`{{}}` 里写的就是它）：字母 / 数字 / 中文开头，可带 `. _ -`，≤64。 */
const PARAM_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,63}$/u;
/** 占位符：`{{ 名字 }}`，两侧空格随意；名字里不许再出现花括号。 */
const PLACEHOLDER_RE = /\{\{\s*([^{}]+?)\s*\}\}/gu;

function cloneStepArgs(args = {}) {
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    if (DROP_ARGS.includes(key)) continue;
    if (value === undefined || value === null || value === '') continue;
    out[key] = value;
  }
  return out;
}

/** 从回执文本里认「这一步是不是要人手」（密码框 / 验证码）。 */
function looksManual(resultText = '') {
  return /密码框|验证码|HANDOVER_REQUIRED|manual/i.test(String(resultText ?? ''));
}

/**
 * 录制时的窗口标题可能被 launch 回执截成前缀（short(…, 40) 带 `…`），也可能来自 listWindows 的完整标题。
 * 这里只做两件事：去掉截断省略号、丢掉 `(无标题)` / `无标题` 这种不能当定位的标题。
 */
function cleanRecordedWindowTitle(raw) {
  let title = String(raw ?? '').trim();
  if (!title || /^[（(]?无标题[）)]?$/.test(title)) return '';
  title = title.replace(/\s*(?:…|\.{3})\s*$/u, '').trim();
  return title;
}

/**
 * 从本次会话的工具回执里收「pid → 稳定窗口标题」。能收的有两种回执：
 *   · launch：`窗口「Temp」uia:hwnd:…:pid:25408`
 *   · listWindows：`7. uia:hwnd:… · Temp - 文件资源管理器 · CabinetWClass · … · pid 25408 · 后台`
 * 返回带事件下标的时间线：某一步只能用「它发起之前已经看到」的标题。不能拿后来的标题去给
 * 前面的步骤做定位 —— 标题可能在录制中途变了（例如保存后从「无标题」变成文件名），那样回放
 * 前置条件会在第一屏就不成立。同一 pid 多条的先后由调用方按 at 取最后一条。
 */
function recordedWindowTitles(events = []) {
  const log = [];
  for (let at = 0; at < (events?.length ?? 0); at += 1) {
    const row = events[at];
    const text = String(row?.text ?? '');
    if (!text) continue;
    for (const match of text.matchAll(/窗口「([^」]+)」[^\n]*?\bpid\s*[: ]\s*(\d+)/g)) {
      const title = cleanRecordedWindowTitle(match[1]);
      const pid = Number(match[2]);
      if (title && Number.isFinite(pid)) log.push({ at, pid, title });
    }
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*\d+\.\s+uia:hwnd:\d+\s+·\s+(.*?)\s+·\s+[^·]*\s+·\s+[^·]*\s+·\s+pid\s*[: ]\s*(\d+)\b/.exec(line);
      if (!match) continue;
      const title = cleanRecordedWindowTitle(match[1]);
      const pid = Number(match[2]);
      if (title && Number.isFinite(pid)) log.push({ at, pid, title });
    }
  }
  return log;
}

/** 只取在 `before` 之前已经出现的标题；同一 pid 后出现的覆盖先出现的。 */
function windowTitlesBefore(log, before) {
  const titles = new Map();
  for (const item of log) {
    if (item.at >= before) break; // log 按事件下标递增
    titles.set(item.pid, item.title);
  }
  return titles;
}

/**
 * 把录制参数里的会话级定位（pid / windowId）换成可移植的 windowTitle。
 * 返回 null 表示没有会话级定位；返回对象表示「拿不到稳定标题，必须人先核对」。
 * 无论哪种情况都不把 pid / windowId 留在可执行参数里 —— 它们换一次会话就失效，还可能认错窗。
 */
function portableWindowTarget(safe, args, titles) {
  const windowId = String(args.windowId ?? '').trim();
  if (args.pid === undefined && !windowId) return null;
  const pid = Number(args.pid) || parseWindowId(windowId)?.pid || null;
  if (safe.windowTitle) {
    delete safe.pid;
    delete safe.windowId;
    return null;
  }
  if (pid && titles.has(pid)) {
    safe.windowTitle = titles.get(pid);
    delete safe.pid;
    delete safe.windowId;
    return null;
  }
  delete safe.pid;
  delete safe.windowId;
  const label = pid ? `pid ${pid}` : `会话窗口号 ${windowId}`;
  return {
    needsCheck: true,
    note: `录制时只按 ${label} 定位；这个号换一次会话就会变，回放前把 windowTitle 补上（没补上一步都不动）`,
  };
}

/**
 * 参数表 → 表单字段。顺序照 `routine.json` 里的声明；非法项由 `validateRoutine` 报，这里只做归一。
 * @returns {Array<{name: string, label: string, default: string, required: boolean, description: string}>}
 */
export function paramFields(routine) {
  const out = [];
  for (const item of Array.isArray(routine?.params) ? routine.params : []) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name ?? '').trim();
    if (!name) continue;
    const hasDefault = item.default !== undefined && item.default !== null && String(item.default) !== '';
    out.push({
      name,
      label: String(item.label ?? name),
      default: hasDefault ? String(item.default) : '',
      // 「必须有值」：给了默认值就算有值，人可以在表单里改；required:false 才允许留空（替换成空串）。
      required: item.required !== false,
      description: String(item.description ?? ''),
    });
  }
  return out;
}

/**
 * 把「人给的值」和参数表合成一份有效值。
 * 缺必填、多传（多半是名字打错）都算不齐 —— 回放前必须解决，否则等于拿没填的模板去点屏幕。
 *
 * @param {object} routine
 * @param {Record<string, unknown>} [supplied]
 * @returns {{ok: boolean, values: Record<string, string>, missing: string[], unknown: string[], fields: Array<object>}}
 */
export function resolveParams(routine, supplied = {}) {
  const fields = paramFields(routine);
  const given = supplied && typeof supplied === 'object' ? supplied : {};
  const declared = new Set(fields.map((field) => field.name));
  const unknown = Object.keys(given).filter((key) => !declared.has(key));
  const values = {};
  const missing = [];
  for (const field of fields) {
    const raw = given[field.name];
    const has = raw !== undefined && raw !== null && String(raw) !== '';
    if (has) values[field.name] = String(raw);
    else if (field.default !== '') values[field.name] = field.default;
    else if (field.required) missing.push(field.name);
    else values[field.name] = '';
  }
  return { ok: missing.length === 0 && unknown.length === 0, values, missing, unknown, fields };
}

/** 深拷贝并把字符串里的 `{{参数}}` 换成值（没给值的占位符原样留着 —— 那种情况校验会先挡掉）。 */
export function applyParams(value, values = {}) {
  if (typeof value === 'string') {
    if (!value.includes('{{')) return value;
    return value.replace(PLACEHOLDER_RE, (whole, rawName) => {
      const name = String(rawName).trim();
      return Object.prototype.hasOwnProperty.call(values ?? {}, name) ? String(values[name]) : whole;
    });
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => applyParams(item, values));
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = applyParams(item, values);
  return out;
}

/** 收集一段配置里用到的参数名（校验「用了没声明」「声明了没用」）。 */
export function collectParamNames(value, out = new Set()) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(PLACEHOLDER_RE)) out.add(String(match[1]).trim());
    return out;
  }
  if (value === null || typeof value !== 'object') return out;
  for (const item of Object.values(value)) collectParamNames(item, out);
  return out;
}

/**
 * 把一次会话的事件流折成草稿。
 *
 * @param {Array<object>} events 会话 jsonl 的行（`tool_call` / `tool_result` / `approval` …）
 * @param {{name?: string, title?: string, session?: string}} [options]
 * @returns {{routine: object, markdown: string}}
 */
export function draftFromEvents(events, { name = 'routine', title = '', session = '', channel = 'act' } = {}) {
  const want = channel === 'browser' ? 'browser' : 'act';
  const actions = want === 'browser' ? BROWSER_ACTIONS : ACT_ACTIONS;
  const titleLog = recordedWindowTitles(events);
  const steps = [];
  const calls = new Map(); // 按出现顺序配对：tool_call 后面紧跟同名 tool_result
  let pending = null;
  let pendingAt = 0;
  for (let at = 0; at < (events?.length ?? 0); at += 1) {
    const row = events[at];
    if (row?.type === 'tool_call') {
      pending = row;
      pendingAt = at;
      continue;
    }
    if (row?.type !== 'tool_result' || !pending) continue;
    if (row.name && pending.name && row.name !== pending.name) continue;
    const call = pending;
    pending = null;
    if (call.name !== want) continue;           // 只抄同一通道的动作：桌面动作和页面动作混在一份例程里定位不通
    const args = call.args && typeof call.args === 'object' ? call.args : {};
    const action = String(args.action || '').trim();
    if (!actions.has(action)) continue;
    const titles = windowTitlesBefore(titleLog, pendingAt);
    if (row.ok === false) continue;             // 失败那一步不抄：技能里只留真跑通的路径
    if (looksManual(row.text)) {
      const safeManual = cloneStepArgs(args);
      if (args.secret) {
        safeManual.secret = String(args.secret);
        delete safeManual.text;
      }
      // 网页密码框：回执说「密码框（内容已打码）」，但 value 是明文 —— 一个字节都不留
      if (want === 'browser') delete safeManual.value;
      // 人做的步骤已经会停下来，但录制里的 pid / 窗口号一律不留；能补成标题就补。
      portableWindowTarget(safeManual, args, titles);
      steps.push({
        n: steps.length + 1,
        tool: want,
        action,
        manual: true,
        ...(want === 'browser'
          ? { target: { selector: args.selector || undefined, text: args.text || undefined } }
          : { target: { name: args.name || args.ocr || undefined } }),
        args: safeManual,
        note: '录制时这一步交给了人（密码框 / 验证码）；回放会停下来等你',
      });
      continue;
    }
    const safe = cloneStepArgs(args);
    // 密码框的明文一个都不留：有 secret 用 secret；没有就只留目标，标 manual。
    if (args.secret) {
      safe.secret = String(args.secret);
      delete safe.text;
    }
    if (want === 'browser') {
      // 页面动作只留「可复现」的定位：选择器 / 可见文字 / 键 / 等待条件；坐标与 tabId 不留
      for (const key of ['id', 'x', 'y', 'dx', 'dy', 'tabId', 'limit']) delete safe[key];
      const pageStep = {
        n: steps.length + 1,
        tool: want,
        action,
        args: safe,
      };
      if (args.expect) pageStep.expect = args.expect;
      steps.push(pageStep);
      continue;
    }
    const portability = portableWindowTarget(safe, args, titles);
    const target = {
      name: args.name ? String(args.name) : undefined,
      ocr: args.ocr ? String(args.ocr) : undefined,
      windowTitle: safe.windowTitle ? String(safe.windowTitle) : undefined,
    };
    for (const key of Object.keys(target)) if (!target[key]) delete target[key];
    const step = {
      n: steps.length + 1,
      tool: 'act',
      action,
      args: safe,
    };
    if (Object.keys(target).length) step.target = target;
    if (args.expect) step.expect = args.expect;
    if (portability?.needsCheck) {
      step.needsCheck = true;
      step.note = portability.note;
    }
    steps.push(step);
  }

  // 前置条件：第一条动作里带了窗口名就要求那个窗口在；录制里没有就空着（回放时现场找）
  const preconditions = [];
  const firstWindow = steps.map((s) => s.target?.windowTitle).find(Boolean);
  if (firstWindow) preconditions.push({ type: 'window', titleContains: firstWindow });

  const routine = {
    version: ROUTINE_VERSION,
    ...(want === 'browser' ? { channel: 'browser' } : {}),
    name,
    title: title || name,
    createdAt: new Date().toISOString(),
    source: { kind: 'session', session: session || undefined, steps: steps.length },
    preconditions,
    steps,
    postconditions: [],
  };
  return { routine, markdown: renderSkillMarkdown(routine) };
}

/** 非界面工具的名字 → 人话（只用于「没得抄」那句说明，不进 routine.json）。 */
const NON_GUI_LABEL = {
  shell: '命令行',
  pwsh: '命令行',
  powershell: '命令行',
  run_python: '脚本',
  python: '脚本',
  node: '脚本',
  file: '文件',
  import: '导入',
  save: '保存',
  teach: '教学',
};
/** 这些不算「干活的动」：看 / 问 / 排队 / 规划。数进去只会把「为什么没得抄」写糊。 */
const NON_GUI_SKIP = new Set([
  'act', 'browser', 'flow', 'learn', 'see', 'gui', 'arm', 'status',
  'wait', 'job_output', 'job_list', 'todo', 'todo_write', 'think', 'plan',
  'read', 'list', 'glob', 'grep', 'search', 'skill', 'ask_user_question',
]);

/** `mcp__kd-01__query_bill` → `MCP kd-01/query_bill`；空串＝这不是「干活的动」。 */
function nonGuiLabel(name = '') {
  const raw = String(name || '').trim();
  if (!raw || NON_GUI_SKIP.has(raw)) return '';
  if (raw.startsWith('mcp__')) {
    const [, server = '', tool = ''] = raw.split('__');
    return tool ? `MCP ${server}/${tool}` : `MCP ${server}`;
  }
  return NON_GUI_LABEL[raw] || raw;
}

/**
 * 会话里「做成了、但抄不成场景技能」的那一路 —— MCP / 命令行 / 文件 / 脚本。
 *
 * 场景技能只抄 act / browser（2026-11-24 用户的会话：查数走 kd-01、写表走 file / run_python，
 * 一个点按都没有 → 「存成技能」报「先把流程做一遍、看着它做成」，可活明明刚做完）。
 * 这里只做**计数与归类**，让服务端能说清「为什么没得抄」，并把人引到定时任务那一路。
 *
 * @param {Array<object>} events 会话 jsonl 的行
 * @returns {{total: number, labels: string[], summary: string}} total 只数跑通的
 */
export function describeNonGuiWork(events = []) {
  const counts = new Map();
  let pending = null;
  for (const row of events) {
    if (row?.type === 'tool_call') {
      pending = row;
      continue;
    }
    if (row?.type !== 'tool_result' || !pending) continue;
    if (row.name && pending.name && row.name !== pending.name) continue;
    const call = pending;
    pending = null;
    if (row.ok === false) continue;            // 只数跑通的：失败的动作不是「这条会话做成了」的证据
    const label = nonGuiLabel(call.name);
    if (!label) continue;
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  const summary = [...counts].map(([label, n]) => (n > 1 ? `${label} ×${n}` : label)).join('、');
  return { total, labels: [...counts.keys()], summary };
}

/** 人看的 SKILL.md 草稿：回放前先读它一眼，别直接信机器。 */
export function renderSkillMarkdown(routine) {
  const lines = [];
  const channel = channelOf(routine);
  lines.push(`# ${routine.title || routine.name}`);
  lines.push('');
  lines.push('> 自动生成的技能草稿（0.29.0）。**回放前请人核对一遍**：目标名对不对、顺序对不对、该不该加确认。');
  lines.push(`> 通道：${channel === 'browser' ? 'browser（网页 DOM：选择器 / 可见文字 / 等待条件）' : 'act（桌面：UIA 名字 / OCR）'}`);
  lines.push(`> 可执行文件是同目录的 \`routine.json\`；回放：\`seeact routine run <这里>\`。`);
  const checkSteps = (routine.steps ?? []).filter((step) => step?.needsCheck === true);
  if (checkSteps.length) {
    lines.push(`> **⚠ 回放前需人工核对**：第 ${checkSteps.map((step) => step.n).join('、')} 步没有可移植的窗口标题，回放会一步都不动；补上 \`windowTitle\` 再跑。`);
  }
  lines.push('');
  lines.push('## 何时用');
  lines.push('');
  lines.push(`当一个任务和录制时一样（${routine.steps?.length ?? 0} 个动作）时用它，别让模型每次重新摸索。`);
  lines.push('');
  if (routine.params?.length) {
    lines.push('## 参数（回放前填，缺了不会动一步）');
    lines.push('');
    lines.push('| 名字 | 说明 | 默认 | 必须填 |');
    lines.push('| --- | --- | --- | --- |');
    for (const field of paramFields(routine)) {
      const label = field.label && field.label !== field.name ? `${field.name}（${field.label}）` : field.name;
      lines.push(`| \`${label}\` | ${field.description || '—'} | ${field.default ? `\`${field.default}\`` : '—'} | ${field.required ? '是' : '否'} |`);
    }
    lines.push('');
    lines.push('传值：`seeact routine run <这里> --set 名字=值 --set 名字2=值2`；坐在这台机器前也可以直接回放，');
    lines.push('缺的必填项会在终端里逐项问（回车沿用默认值）。定时任务必须在 `schedule add` 时用 `--set` 定死。');
    lines.push('');
  }
  lines.push('## 前置条件');
  lines.push('');
  if (!routine.preconditions?.length) lines.push('- 无（录制里没带窗口名；回放时现场找目标，找不到就停）。');
  for (const pre of routine.preconditions ?? []) {
    if (pre.type === 'window') lines.push(`- 窗口标题含「${pre.titleContains}」`);
    else if (pre.type === 'file') lines.push(`- 文件存在：${pre.path}`);
    else lines.push(`- ${pre.type}`);
  }
  lines.push('');
  lines.push('## 步骤（照录制抄的）');
  lines.push('');
  for (const step of routine.steps ?? []) {
    const anchorsShown = describeAnchors(step.target?.anchors ?? step.anchors);
    const where = step.target?.name || step.target?.ocr
      || step.target?.selector || step.target?.text
      || step.args?.selector || step.args?.text || step.args?.target
      || (step.action === 'open' ? step.args?.url : '')
      || (anchorsShown ? `锚点 ${anchorsShown}` : '')
      || '';
    let line = `${step.n}. \`${channel} ${step.action}\``;
    if (where) line += ` → 「${where}」`;
    // 锚点链：回放时按写的顺序试，第一枚中了就点它 —— 回执里会报 by（第几枚 / 哪种），
    // 所以人看一次就知道哪条路还活着、哪条早该删。
    if (anchorsShown && step.target?.selector === undefined && step.target?.text === undefined) {
      line += ` · 锚点链 ${step.target?.anchors?.length ?? step.anchors?.length ?? 0} 枚（按序试，回执报 by）`;
    }
    if (typeof step.args?.text === 'string' && step.args.text.includes('{{')) line += ` · 文本模板 ${step.args.text}`;
    if (typeof step.args?.value === 'string' && step.args.value.includes('{{')) line += ` · 输入模板 ${step.args.value}`;
    if (step.args?.secret) line += `（凭据 ${step.args.secret}，值不落盘）`;
    if (step.manual) line += ' **—— 这一步要人做**';
    if (step.needsCheck) {
      line += ' **—— 回放前需人工核对**';
      if (step.note) line += `（${step.note}）`;
    }
    if (step.expect) line += ` · 验证 ${JSON.stringify(step.expect)}`;
    lines.push(line);
  }
  lines.push('');
  lines.push('## 验证 / 收尾');
  lines.push('');
  lines.push(channel === 'browser'
    ? '- 每步回执 `ok` 才算过；`read` 步骤带 `expect` 时核对页面正文里有没有那句话。'
    : '- 每步回执 `ok` 才算过；带 `expect` 的步骤会读回控件值再判。');
  lines.push('- 任何一步失败就停在现场（不继续点后面的），把回执原文交给人看。');
  lines.push('');
  return lines.join('\n');
}

/**
 * 校验一份 routine.json。返回**所有**问题，不挑第一个 —— 人一次就能改完。
 * @param {object} routine
 * @returns {{ok: boolean, errors: string[], warnings: string[]}}
 */
export function validateRoutine(routine) {
  const errors = [];
  const warnings = [];
  if (!routine || typeof routine !== 'object') return { ok: false, errors: ['不是一个对象'], warnings };
  if (routine.version !== ROUTINE_VERSION) errors.push(`version 必须是 ${ROUTINE_VERSION}（读到 ${JSON.stringify(routine.version)}）`);
  if (!NAME_RE.test(String(routine.name ?? ''))) errors.push('name 要是小写字母/数字/点/下划线，且以字母开头（例：erp-login）');
  if (!Array.isArray(routine.steps) || !routine.steps.length) errors.push('steps 不能为空');
  const channel = channelOf(routine);
  let outwardSteps = 0;
  let receiptSteps = 0;
  if (routine.channel !== undefined && !ROUTINE_CHANNELS.includes(String(routine.channel))) {
    errors.push(`channel 只支持 ${ROUTINE_CHANNELS.join(' / ')}（读到 ${JSON.stringify(routine.channel)}）`);
  }
  // 参数表（0.37.0）：要么不写，写了就逐个校验 —— 名字、重复、默认值、required；
  // 参数表**不收密码**：明文会进命令行 / routine.json / 计划任务 XML，密码请留在步骤的 secret:"名字"。
  const paramNames = new Set();
  if (routine.params !== undefined) {
    if (!Array.isArray(routine.params)) {
      errors.push('params 要是数组：[{name, label, default, required, description}]');
    } else {
      for (const [i, item] of routine.params.entries()) {
        const at = `参数 ${i + 1}`;
        if (!item || typeof item !== 'object') { errors.push(`${at}：不是对象`); continue; }
        const name = String(item.name ?? '').trim();
        if (!PARAM_NAME_RE.test(name)) {
          errors.push(`${at}：name=${JSON.stringify(item.name)} 不合法（字母/数字/中文开头，≤64，可带 . _ -）`);
        } else if (paramNames.has(name)) {
          errors.push(`${at}：参数名 ${name} 重复（回放时该用哪个值说不清）`);
        } else {
          paramNames.add(name);
        }
        if (item.required !== undefined && typeof item.required !== 'boolean') errors.push(`${at}：required 只收 true / false`);
        if (item.secret === true) errors.push(`${at}：参数表不收密码 —— 密码/验证码用步骤里的 secret:"名字"（凭据库，值不落盘）`);
        if (item.default !== undefined && typeof item.default !== 'string' && typeof item.default !== 'number') {
          errors.push(`${at}：default 只收字符串或数字`);
        }
        if (item.label !== undefined && typeof item.label !== 'string') errors.push(`${at}：label 只收字符串`);
        if (item.description !== undefined && typeof item.description !== 'string') errors.push(`${at}：description 只收字符串`);
      }
    }
  }
  const allowActions = channel === 'browser' ? BROWSER_ACTIONS : ACT_ACTIONS;
  const seen = new Set();
  for (const [i, step] of (routine.steps ?? []).entries()) {
    const at = `第 ${i + 1} 步`;
    if (!step || typeof step !== 'object') { errors.push(`${at}：不是对象`); continue; }
    if (step.outward !== undefined && typeof step.outward !== 'boolean') errors.push(`${at}：outward 只收 true / false`);
    if (step.allowEmpty !== undefined && typeof step.allowEmpty !== 'boolean') errors.push(`${at}：allowEmpty 只收 true / false`);
    if (step.tool && step.tool !== channel) errors.push(`${at}：tool=${step.tool} 和例程通道 ${channel} 不一致（两套定位口径不能混）`);
    if (!allowActions.has(String(step.action ?? ''))) {
      errors.push(`${at}：action=${JSON.stringify(step.action)} 不在 ${channel} 通道里（${[...allowActions].join(' / ')}）`);
      continue;
    }
    if (channel === 'browser') {
      const stray = ACT_ONLY_KEYS.filter((key) => step.args?.[key] !== undefined || step[key] !== undefined);
      if (stray.length) errors.push(`${at}：browser 步骤里混进了 act 专用参数 ${stray.join(' / ')}（DOM 按 selector/text 定位，不吃这些）`);
      const args = step.args ?? {};
      const sel = args.selector || step.target?.selector;
      const txt = args.text || step.target?.text;
      const anchors = step.target?.anchors ?? step.anchors;
      const needSelector = ['click', 'type', 'read', 'hover', 'query'].includes(step.action);
      if (needSelector && !sel && !txt && !(Array.isArray(anchors) && anchors.length)) {
        errors.push(`${at}：${step.action} 要 selector / text（可见文字）/ target.anchors 之一`);
      }
      if (step.action === 'open' && !args.url) errors.push(`${at}：open 要 url`);
      // E（WEB_ONLY）：地址只许 http/https —— `javascript:` 等于在页面里跑任意代码（且不经过任何审批门），
      // `file:`/`data:`/`blob:`/`vbscript:` 同理不该出现在自动化里。
      // 带 `{{参数}}` 的地址这里核不了（值在运行时才定），跳过；值定下来之后由回放再核一次（runRoutine 里那道）。
      if (step.action === 'open' && args.url && !String(args.url).includes('{{') && !isWebUrl(args.url)) {
        errors.push(`${at}：open 的 url 只许 http/https（读到 ${JSON.stringify(String(args.url).slice(0, 60))}）—— javascript: / file: / data: 这类地址不在允许范围`);
      }
      if (step.action === 'type' && typeof args.value !== 'string') errors.push(`${at}：type 要 value（字符串）`);
      if (step.action === 'keys' && !Array.isArray(args.keys)) errors.push(`${at}：keys 要 keys 数组`);
      // A（2.5.0）：锚点链。web 上认一个元素的方式不止一种（class / 文字 / role+name / 第几个），
      // 改版通常只坏其中一种 —— 只写一种就是在赌它永不变，而最坏的不是报错、是点到别处还回 ok。
      // 这里只核形状：至少一枚、每枚只写一种定位、nth 必须带 within、种类不重名。
      if (anchors !== undefined) {
        if (!Array.isArray(anchors) || anchors.length === 0) {
          errors.push(`${at}：target.anchors 要是非空数组（按顺序试，第一枚命中就用它）`);
        } else if (anchors.length > 6) {
          errors.push(`${at}：target.anchors 最多 6 枚 —— 再多就不叫「按序试」了`);
        } else {
          const kinds = new Set();
          for (const [k, a] of anchors.entries()) {
            const which = `target.anchors[${k + 1}]`;
            if (!a || typeof a !== 'object' || Array.isArray(a)) { errors.push(`${at}：${which} 不是对象`); continue; }
            const filled = ['css', 'text', 'role', 'nth'].filter((key) => a[key] !== undefined && a[key] !== '');
            if (filled.length !== 1) {
              errors.push(`${at}：${which} 要正好写一种定位：css / text / role+name / nth+within（读到 ${filled.join(' / ') || '空'}）`);
              continue;
            }
            const kind = filled[0];
            if (kinds.has(kind)) warnings.push(`${at}：${which} 与前面某枚同为 ${kind} —— 前面那枚早试过同样的路，这枚基本没用`);
            kinds.add(kind);
            for (const key of ['css', 'text', 'within']) {
              if (a[key] !== undefined && typeof a[key] !== 'string') errors.push(`${at}：${which}.${key} 要是字符串`);
            }
            if (kind === 'role') {
              if (!String(a.name ?? '').trim()) errors.push(`${at}：${which} 写了 role 还得写 name（只看 role 等于「整页按钮都算命中」）`);
            }
            if (kind === 'nth') {
              if (!String(a.within ?? '').trim()) errors.push(`${at}：${which} 的 nth 必须带 within（在哪个选择器选出的一批里数）`);
              if (!(Number(a.nth) >= 1)) errors.push(`${at}：${which} 的 nth 从 1 数起（读到 ${JSON.stringify(a.nth)}）`);
            }
            if (a.exact !== undefined && typeof a.exact !== 'boolean') errors.push(`${at}：${which}.exact 只收 true / false`);
            const unknown = Object.keys(a).filter((key) => !['css', 'text', 'role', 'name', 'nth', 'within', 'exact'].includes(key));
            if (unknown.length) warnings.push(`${at}：${which} 里的 ${unknown.join(' / ')} 不认识（会被忽略）`);
          }
          if (step.action === 'open' || step.action === 'wait') warnings.push(`${at}：${step.action} 这一步不定位元素，target.anchors 用不上`);
        }
      }
      if (step.action === 'wait' && !sel && !txt && !args.urlContains && !args.expression) {
        errors.push(`${at}：wait 要 selector / text / urlContains / expression 之一`);
      }
      if (step.action === 'wait' && args.absent !== undefined && typeof args.absent !== 'boolean') {
        errors.push(`${at}：wait 的 absent 只收 true / false（true = 等它消失）`);
      }
      if (step.expect !== undefined && step.action !== 'read') warnings.push(`${at}：browser 的 expect 只在 read 步骤上核对（这条会被忽略）`);
      if (step.manual && !step.target?.selector && !step.target?.text && !args.selector && !args.text) {
        warnings.push(`${at}：标了 manual 但没给 selector/text，人得自己找到那个框`);
      }
      // 取数步（D4 · extract）：行怎么认、字段怎么取必须写清，否则回放时是抓空气。
      if (step.action === 'extract') {
        const spec = step.extract ?? {};
        if (!String(spec.rowSelector ?? '').trim()) {
          errors.push(`${at}：extract 要给 rowSelector（行怎么认：tbody tr / [role=row] / .body-row）`);
        }
        if (spec.fields !== undefined && (typeof spec.fields !== 'object' || spec.fields === null || Array.isArray(spec.fields))) {
          errors.push(`${at}：extract.fields 要是对象 —— 值写 css 选择器（取文字），或 {sel, attr}（取属性）；不想逐字段取就整行取，别写 fields`);
        } else if (spec.fields) {
          // C：字段值两种写法都收 —— 老写法是 css 字符串（取文字），新写法 {sel, attr} 取 href / data-* / title。
          // 少写一个 key 就是少一列数据、回执照样 ok，所以这里逐字段查，不挑第一个。
          for (const [key, val] of Object.entries(spec.fields)) {
            if (typeof val === 'string') continue; // 老写法；空串 = 整行文字
            if (!val || typeof val !== 'object' || Array.isArray(val)) {
              errors.push(`${at}：fields.${key} 要么写 css 字符串，要么写 {sel, attr}（读到 ${JSON.stringify(val)}）`);
              continue;
            }
            const unknown = Object.keys(val).filter((k) => k !== 'sel' && k !== 'attr');
            if (unknown.length) warnings.push(`${at}：fields.${key} 里的 ${unknown.join(' / ')} 不认识（只认 sel / attr，会被忽略）`);
            if (val.sel !== undefined && typeof val.sel !== 'string') errors.push(`${at}：fields.${key}.sel 要是字符串（css 选择器）`);
            if (val.attr !== undefined && (typeof val.attr !== 'string' || !val.attr.trim())) {
              errors.push(`${at}：fields.${key}.attr 要是字符串（例：href / data-id / title）`);
            }
            if (!val.sel && !val.attr) errors.push(`${at}：fields.${key} 是空对象 —— 要么写 sel（在哪取）、要么写 attr（取哪个属性），两个都写也行`);
          }
        }
        if (spec.virtualScroll === true) {
          errors.push(`${at}：虚拟滚动一次抓不全（只渲染看得见的那几行）—— 拆成多步：先 scroll 翻页，再一步 extract（每步带 limit），别指望一步抓完`);
        }
        // 表头指纹（2026-12-01 真页面实测加的口径）：按列序号取数是静默失败 —— 列表前面插一列，
        // 所有 td:nth-child(N) 一起错位，回执照样 ok、拿回来的是别列的字。记下列名，回放时逐个比。
        if (spec.expectHeaders !== undefined) {
          const heads = spec.expectHeaders;
          if (!Array.isArray(heads) || !heads.length || heads.some((x) => typeof x !== 'string') || !heads.some((x) => x.trim())) {
            errors.push(`${at}：extract.expectHeaders 要是**字符串数组**（按表头顺序抄列名，例：["","单据编号","单据类型"]；勾选框那列写空串当通配）`);
          } else if (heads.length > 200) {
            errors.push(`${at}：extract.expectHeaders 最多 200 列`);
          }
        } else if (spec.fields && JSON.stringify(spec.fields).includes('nth-child(')) {
          warnings.push(`${at}：按 td:nth-child(N) 取列却没写 expectHeaders —— 列表多一列就会静默取错列；把列名抄进 expectHeaders，列一变当场报错`);
        }
        if (!String(spec.selector ?? '').trim()) {
          warnings.push(`${at}：extract 没写 selector（取数范围）—— 整页找行会捞到页面别处的表；回执会报「root 之外还有多少行」，先跑一次看数`);
        }
        if (spec.headerSelector !== undefined && (typeof spec.headerSelector !== 'string' || !spec.headerSelector.trim())) {
          errors.push(`${at}：extract.headerSelector 要是字符串（表头单元格的 css，例：".k-grid-header th"）；不写就按 Kendo 的 .k-grid-header / 表内 thead 自己找`);
        }
      }
      continue;
    }
    // 锚点链（A）这一版只做了 web。桌面上「按名字找不到 → 回落 OCR」已经在回放里（uia 失败后降一次 ocr），
    // 桌面锚点要另一种探针（UIA find 候选 / OCR 定位），没做之前别让人以为写上就生效。
    if (step.target?.anchors !== undefined || step.anchors !== undefined) {
      errors.push(`${at}：桌面通道还不吃 target.anchors（锚点目前只做了网页：css / text / role+name / nth+within）—— 用 target.name / target.ocr；回放里已有 uia→OCR 回落一次`);
    }
    // D（ec 的 isOpenTooSoon）：launch 之后紧接着输入/按键 —— 程序窗口常还没接住键盘，
    // 回放里这几个字/键会**静默丢掉**（现场看不出是「丢了」还是「本来就没生效」）。保存时就提醒。
    if (step.action === 'launch') {
      const allSteps = routine.steps ?? [];
      let j = i + 1;
      while (j < allSteps.length && allSteps[j]?.action === 'launch') j += 1; // 连着启动几个只算最后那个
      const next = allSteps[j];
      if (next && (next.action === 'type' || next.action === 'keys')) {
        warnings.push(`${at}：launch 之后紧接着第 ${next.n ?? j + 1} 步就${next.action === 'type' ? '输入' : '按键'} —— 窗口常常还没接住键盘，回放里这几个字/键会静默丢掉；中间加一步 wait（等窗口标题或某个控件出现）`);
      }
    }
    if (step.args?.id) warnings.push(`${at}：带了 id（${step.args.id}），元素 id 一次会话就失效 —— 回放会忽略它按 name/ocr 找`);
    if (step.args?.pid !== undefined) {
      warnings.push(`${at}：按 pid 定位（pid ${step.args.pid}）换一次会话就会变，可能找不到或认错窗 —— 回放前改成 windowTitle（或 name/ocr）`);
    }
    if (String(step.args?.windowId ?? '').trim()) {
      warnings.push(`${at}：按会话窗口号 windowId（${step.args.windowId}）定位换一次会话就会失效 —— 回放前改成 windowTitle（或 name/ocr）`);
    }
    if (step.needsCheck) {
      warnings.push(`${at}：录制时只按 pid / 会话窗口号定位，回放前需人工核对目标窗口 —— 补 windowTitle（或 name/ocr）后再跑；没补会一步都不动`);
    }
    // 像素步骤（D5）：坐标必须能自证。口径已定（2026-12-01）：保存时就得有 expect 或窗口标题，
    // 否则回放时既核不了落点、也没法在窗口移动后确认点对了地方 —— 直接拒绝保存，别留到回放时才崩。
    if (step.point !== undefined) {
      const point = step.point && typeof step.point === 'object' ? step.point : null;
      if (!point) errors.push(`${at}：point 要是对象 {x,y}（窗口截图坐标）`);
      else {
        if (typeof point.x !== 'number' || typeof point.y !== 'number') errors.push(`${at}：point 要 x/y 数字（窗口截图坐标，长边约 1280）`);
        // 换算靠「保存时那张图多大」：没有它，回放时不知道按什么比例还原。
        const shot = step.shot;
        if (!shot || !(Number(shot.width) > 0) || !(Number(shot.height) > 0)) {
          errors.push(`${at}：点坐标要带上 shot:{width,height}（保存时那张截图多大）—— 回放按这个比例换算，否则不知道点在哪`);
        }
        const selfProof = step.expect !== undefined || step.target?.windowTitle || step.args?.windowTitle;
        if (!selfProof) {
          errors.push(`${at}：点坐标必须能自证 —— 给 expect（那一点附近的字）或 target.windowTitle，否则不许保存（回放时没法核落点）`);
        }
        if (!step.target?.windowTitle && !step.args?.windowTitle) {
          errors.push(`${at}：点坐标要知道是哪扇窗（target.windowTitle）—— 坐标是相对窗口记的，回放前要核一次这扇窗还在不在`);
        }
      }
    }
    // D2 的「回执」口径（A13）：outward 步之后要有一步读回执；`receipt:true` 必须落在取数类动作上，
    // 而且那道回执的执行结果要能拿 `expect` 与提交前比对（expect 机制见 replay）。
    if (step.receipt !== undefined && typeof step.receipt !== 'boolean') {
      errors.push(`${at}：receipt 只能是 true / false（标记这一步是「取回执」）`);
    }
    if (step.receipt === true && !READ_ACTIONS[channel]?.has(step.action)) {
      errors.push(`${at}：receipt:true 只能给取数类动作（桌面 grid / 网页 read|query|snapshot|extract）—— 点一下不会带回收执`);
    }
    if (step.args?.secret && !NAME_RE.test(String(step.args.secret))) errors.push(`${at}：secret 名不合法`);
    if (step.manual && !step.target?.name && !step.target?.ocr) warnings.push(`${at}：标了 manual 但没有目标标签，人得自己找到那个框`);
    if (step.outward === true) outwardSteps += 1;
    if (step.receipt === true) receiptSteps += 1;
    if (!step.manual && !step.needsCheck) {
      // 窗口级步骤（activate / wait）的落点是**窗口标题**，不是控件名：0.41.0 演示录制器会产出这种步骤
      const hasTarget = step.target?.name || step.target?.ocr || step.args?.target
        || step.target?.windowTitle || step.args?.windowTitle
        || step.target?.selector || step.extract?.rowSelector
        || step.action === 'key' || step.action === 'launch';
      if (!hasTarget) warnings.push(`${at}：没有 name/ocr/target，回放时可能找不到落点`);
    }
    // 重复判定要把窗口带上：同一个「wait」在两个不同窗口上是两件不同的事
    const key = `${step.action}|${step.target?.name ?? step.target?.ocr ?? step.target?.selector ?? step.target?.text ?? step.args?.selector ?? step.args?.text ?? ''}|${step.target?.windowTitle ?? step.args?.windowTitle ?? ''}`;
    if (seen.has(key)) warnings.push(`${at}：和前面某步完全一样（${key}）—— 确认不是重复抄了`);
    seen.add(key);
  }
  // 占位符：用到的一定要声明（否则回放时没有值可填，等于拿没填的模板去点屏幕）；
  // 声明了没用到只提醒 —— 可能是留给人看/留给别的通道的。
  const used = new Set();
  for (const step of routine.steps ?? []) {
    collectParamNames(step.args, used);
    collectParamNames(step.target, used);
    collectParamNames(step.expect, used);
  }
  collectParamNames(routine.preconditions, used);
  collectParamNames(routine.postconditions, used);
  for (const name of used) {
    if (!PARAM_NAME_RE.test(name)) errors.push(`占位符 {{${name}}} 的名字不合法（字母/数字/中文开头，≤64，可带 . _ -）`);
    else if (!paramNames.has(name)) errors.push(`步骤里用了 {{${name}}}，但 params 里没声明 —— 回放时没有值可填`);
  }
  for (const field of paramFields(routine)) {
    if (!used.has(field.name)) warnings.push(`参数 ${field.name} 声明了但步骤里没用到`);
    else if (field.required === false && !field.default) warnings.push(`参数 ${field.name} 设了 required:false 且没默认值 —— 留空会替换成空串`);
  }
  for (const pre of routine.preconditions ?? []) {
    if (!pre || !['window', 'file'].includes(pre.type)) errors.push(`前置条件类型不支持：${JSON.stringify(pre?.type)}（只支持 window / file）`);
    else if (channel === 'browser' && pre.type === 'window') warnings.push('browser 例程里的 window 前置按 Windows 窗口标题核（浏览器窗口标题可能随页面变）；要等页面就用 wait 步骤');
  }
  // A13：发出了却没有回执步 —— 保存时提醒（不拦，旧例程还能存），跑完时按「没取到回执」判。
  if (outwardSteps > 0 && receiptSteps === 0) {
    warnings.push('这份例程有向外发的步骤（outward）却没有「取回执」的步骤 —— 发出去成没成，回放自己证不了；建议在 outward 之后加一步取数（grid / read）并标 receipt:true');
  }
  return { ok: errors.length === 0, errors, warnings };
}

/**
 * 前置条件：不满足就**一步都不动**。
 * @returns {Promise<{ok: boolean, failures: Array<{type: string, detail: string}>}>}
 */
export async function checkPreconditions(preconditions, { engine } = {}) {
  const failures = [];
  for (const pre of preconditions ?? []) {
    if (pre.type === 'file') {
      if (!existsSync(String(pre.path ?? ''))) failures.push({ type: 'file', detail: `文件不存在：${pre.path}` });
      continue;
    }
    if (pre.type === 'window') {
      const want = String(pre.titleContains ?? '').toLowerCase();
      if (!engine?.windows) {
        // 演练 / 没有引擎（例如只做静态检查）：窗口条件当场核不了 ≠ 不满足，别拿它拒跑
        failures.push({ type: 'window', detail: `没有引擎，窗口条件「${pre.titleContains}」当场核不了（演练跳过）`, unknown: true });
        continue;
      }
      let titles = [];
      try {
        const wins = engine?.windows ? await engine.windows() : [];
        titles = (wins ?? []).map((w) => String(w?.name ?? w?.title ?? '')).filter(Boolean);
      } catch (error) {
        failures.push({ type: 'window', detail: `拿不到窗口列表：${error?.message ?? error}` });
        continue;
      }
      if (!titles.some((t) => t.toLowerCase().includes(want))) {
        failures.push({
          type: 'window',
          detail: `没看到标题含「${pre.titleContains}」的窗口（可见：${titles.slice(0, 6).join(' / ') || '无'}）`,
        });
      }
    }
  }
  return { ok: failures.every((f) => f.unknown), failures };
}

/**
 * 回放：前置条件 → 逐步执行 → （可选）后置检查。
 *
 * @param {object} routine
 * @param {object} ctx
 * @param {(state: object, settings: object, args: object) => Promise<object>} ctx.runAct
 * @param {object} ctx.state    runAct 需要的状态（引擎/浏览器/中断标记）
 * @param {object} ctx.settings 设置
 * @param {object} [ctx.engine] 只用于前置/后置检查（窗口列表、OCR）
 * @param {(line: string) => void} [ctx.log]
 * @param {boolean} [ctx.dryRun]
 * @param {boolean} [ctx.allowOcrFallback]
 * @param {Record<string, unknown>} [ctx.params] 参数值（`{{名字}}` 用它们替换；缺必填就 phase:'params'）
 */
/**
 * 像素步骤的坐标换算（D5）。
 *
 * 保存时记的是「那张图里的相对位置」（`point` + `shot.width/height`），回放时按**当前**窗口矩形换算，
 * 窗口被挪过、被拉大拉小都还对得上；这也是「回放前核一次窗口」的落点：窗口不在 / 最小化了就一步都不点。
 *
 * 口径（2026-12-01 用户已定）：回放中**不再逐步核**这一点上是什么字（那就等于模型在跑，白省 token）——
 * 自证在保存时做过，这里只保证「点的是同一扇窗的同一个相对位置」。
 *
 * @returns {Promise<{ok: boolean, x?: number, y?: number, windowTitle?: string, trace?: object, text?: string}>}
 */
export async function mapStepPoint(step, { engine } = {}) {
  const at = `第 ${step?.n ?? '?'} 步`;
  const point = step?.point ?? {};
  const shot = step?.shot ?? {};
  const sw = Number(shot.width);
  const sh = Number(shot.height);
  const px = Number(point.x);
  const py = Number(point.y);
  if (!(sw > 0) || !(sh > 0)) return { ok: false, text: `${at}：点坐标缺 shot.width/height（保存时那张图多大），没法换算` };
  if (!Number.isFinite(px) || !Number.isFinite(py)) return { ok: false, text: `${at}：point.x / point.y 不是数字` };
  const title = String(step?.target?.windowTitle ?? step?.args?.windowTitle ?? '').trim();
  if (!title) return { ok: false, text: `${at}：点坐标的步骤必须有窗口标题 —— 回放前要核一次窗口` };
  if (typeof engine?.windows !== 'function') return { ok: false, text: `${at}：没有引擎可用，核不了窗口，所以不点` };
  const wins = await engine.windows();
  const needle = title.toLowerCase();
  const win = (wins ?? []).find((item) => String(item?.title ?? item?.name ?? '').toLowerCase().includes(needle));
  if (!win) return { ok: false, text: `${at}：窗口「${title}」现在不在桌面上 —— 点坐标没法换算（先把它打开，别拿旧坐标点）` };
  if (win.minimized) return { ok: false, text: `${at}：窗口「${title}」最小化了 —— 这时候换算出来的坐标是错的` };
  const rect = win.rect ?? win.bounds ?? null;
  if (!rect || !(Number(rect.w) > 0) || !(Number(rect.h) > 0)) return { ok: false, text: `${at}：窗口「${title}」的矩形读不出来，不敢按坐标点` };
  const x = Math.round(Number(rect.x) + (px / sw) * Number(rect.w));
  const y = Math.round(Number(rect.y) + (py / sh) * Number(rect.h));
  return {
    ok: true,
    x,
    y,
    windowTitle: title,
    trace: {
      shot: { x: px, y: py, width: sw, height: sh },
      window: { title, rect: { x: rect.x, y: rect.y, w: rect.w, h: rect.h } },
      screen: { x, y },
    },
  };
}

/**
 * 「取数」（D4 · extract）要抓的字段 → 一段能在页面里跑的表达式。
 *
 * 形状（步骤里写）：
 * ```json
 * { "action": "extract",
 *   "extract": { "selector": "#grid", "rowSelector": "tbody tr",
 *                "fields": { "单号": "td:nth-child(1)", "金额": "td:nth-child(4)",
 *                            "详情链接": { "sel": "a", "attr": "href" },
 *                            "内码": { "attr": "data-id" } },
 *                "limit": 500 },
 *   "target": { "selector": "#grid" } }
 * ```
 * 字段值两种写法（2.4.2）：
 *   · **css 字符串** → 取该元素的文字（老写法，已有例程不用改）；
 *   · **`{sel, attr}`** → 取属性（`href` / `src` / `data-id` / `title` …）。`href`/`src` 给**绝对地址**
 *     （相对地址在回执里没法用）；`sel` 不写 = 在行节点自己身上取（行里 `<tr data-id>` 这种情况）。
 *     属性取不到就是 `null`（不是空串）—— 回执里能一眼看出「这行没这个属性」。收据里列成 `字段=第N列「列名」@href`。
 * 三条适配（对应设计稿 §2.4）：
 *   · **自绘表格**（div 当行、没有 `<table>`）：行用任意 css（`[role=row]` / `.body-row`），字段也用 css；
 *   · **iframe**：`frameSelector` 指到 iframe，同源能进（跨域明确报 `CROSS_ORIGIN`，不假装抓到）；
 *   · **虚拟滚动**：只渲染可见行 —— 一次抓不全，靠「滚动/翻页 + 再抓一次」多步做（校验里已挡掉 `virtualScroll`）。
 *
 * 返回对象里 `count` 是**真正抓到的行数**，`truncated` 表示页面上还有更多没抓（limit 截断）。
 *
 * 两条 2026-12-01 真页面实测加上的口径（见 `reports\D4-真页面实测-2026-12-01.md`）：
 *   · **表头指纹**（`expectHeaders`）：按 `td:nth-child(N)` 取数是静默失败 —— 列表前面插一列、字段就整体错位，
 *     回执照样 ok。所以允许把表头列名记进步骤，回放时逐个比对，不一致直接 `HEADERS_CHANGED` 报错；
 *     不写 `expectHeaders` 也照样把认到的表头带回来（回执里给「字段 = 第几列「列名」」对照，抄一次就能写死）。
 *   · **root 外的行**：整页跑 `tbody tr` 常把页面别处的表也算进来（金蝶列表页实测：206 行里 6 行是别处的表）。
 *     `outside` 回报「root 之外还有多少行命中同一个行选择器」，回执会提醒收窄 root，而不是把脏行混进结果。
 */
export function buildExtractExpression(spec = {}) {
  const cfg = {
    root: spec.selector ? String(spec.selector) : null,
    frame: spec.frameSelector ? String(spec.frameSelector) : null,
    row: String(spec.rowSelector || ''),
    fields: spec.fields && typeof spec.fields === 'object' ? spec.fields : null,
    limit: Number(spec.limit) > 0 ? Math.min(Math.floor(Number(spec.limit)), 5000) : 1000,
    headerSelector: spec.headerSelector ? String(spec.headerSelector) : null,
    expectHeaders: Array.isArray(spec.expectHeaders) && spec.expectHeaders.length
      ? spec.expectHeaders.map((x) => String(x ?? '')).slice(0, 200)
      : null,
  };
  return `(() => {
  const spec = ${JSON.stringify(cfg)};
  const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();
  // 表头列名：金蝶（Kendo）每个 th 里除了列名还塞了「设置」列菜单和筛选图标，
  // 直接取 textContent 会得到「设置单据编号」这种脏名字（2026-12-01 真页面实测）。
  // 所以先认 Kendo 自带的 data-title / title，都没有才清掉那几颗图标再取文字。
  const headerName = (cell) => {
    const dt = cell.getAttribute ? cell.getAttribute('data-title') : null;
    if (dt && norm(dt)) return norm(dt);
    const ti = cell.getAttribute ? cell.getAttribute('title') : null;
    if (ti && norm(ti)) return norm(ti);
    let copy = cell;
    try { copy = cell.cloneNode(true); } catch (e) { return norm(cell.textContent); }
    const junk = copy.querySelectorAll('.k-header-column-menu, .k-grid-filter, .k-i-arrowhead-s, .k-i-filter, button, a');
    for (const n of junk) { try { n.remove(); } catch (e) {} }
    return norm(copy.textContent);
  };
  let doc = document;
  if (spec.frame) {
    const f = document.querySelector(spec.frame);
    if (!f) return { ok: false, error: 'FRAME_NOT_FOUND', frame: spec.frame };
    try { doc = f.contentDocument; } catch (e) { doc = null; }
    if (!doc) return { ok: false, error: 'CROSS_ORIGIN', frame: spec.frame };
  }
  const scope = spec.root ? doc.querySelector(spec.root) : doc;
  if (!scope) return { ok: false, error: 'ROOT_NOT_FOUND', selector: spec.root };
  // 表头：显式选择器 → Kendo 的 .k-grid-header（表头在另一张表里）→ root 内 thead/th。
  // $ 是跟 root 同一个网格里的表头；金蝶实测表头与正文是两张表，不能从 root 内部找。
  let headerEls = [];
  let headerSource = null;
  if (spec.headerSelector) {
    headerEls = Array.from(doc.querySelectorAll(spec.headerSelector));
    headerSource = 'selector';
  }
  if (!headerEls.length && scope.closest) {
    const grid = scope.closest('.k-grid');
    if (grid) { headerEls = Array.from(grid.querySelectorAll('.k-grid-header th')); headerSource = 'k-grid-header'; }
  }
  if (!headerEls.length) {
    const local = scope.querySelectorAll('thead th, table th');
    if (local.length) { headerEls = Array.from(local); headerSource = 'thead'; }
  }
  const headers = headerEls.map((cell) => norm(headerName(cell)));
  const headerFields = headerEls.map((cell) => norm(cell.getAttribute ? cell.getAttribute('data-field') : ''));
  // 表头指纹：给了 expectHeaders 就逐个比 —— 列变了比取错列更该当场失败。
  let headerChecked = false;
  if (spec.expectHeaders) {
    if (!headers.length) {
      // 找不到表头就算了：没法核，但不假装核过（回执里写清 headerChecked:false）。
    } else if (headers.length !== spec.expectHeaders.length) {
      return { ok: false, error: 'HEADERS_CHANGED', detail: '表头 ' + headers.length + ' 列，记的是 ' + spec.expectHeaders.length + ' 列',
        expected: spec.expectHeaders, headers, headerSource };
    } else {
      const diff = [];
      for (let i = 0; i < headers.length; i += 1) {
        // 空串 = 这一列没列名（金蝶第一列是勾选框，data-title 是空格），当通配、不核。
        if (!spec.expectHeaders[i]) continue;
        if (headers[i] !== spec.expectHeaders[i]) diff.push('第 ' + (i + 1) + ' 列：记的是「' + spec.expectHeaders[i] + '」，现在是「' + headers[i] + '」');
      }
      if (diff.length) return { ok: false, error: 'HEADERS_CHANGED', detail: diff.slice(0, 5).join('；'), diff,
        expected: spec.expectHeaders, headers, headerSource };
      headerChecked = true;
    }
  }
  const nodes = Array.from(scope.querySelectorAll(spec.row));
  // C：字段两种写法 —— 字符串（取该元素的文字），或 {sel, attr}（取属性：href / data-* / title）。
  // href / src 走 DOM 属性拿**绝对地址**：相对地址在回执里等于没用（不拼当前 URL 不知道指哪）。
  const fieldSpec = (f) => {
    if (f === null || f === undefined) return { sel: null, attr: null };
    if (typeof f === 'string') return { sel: f, attr: null };
    if (typeof f === 'object') return { sel: f.sel ? String(f.sel) : null, attr: f.attr ? String(f.attr) : null };
    return { sel: null, attr: null };
  };
  const attrOf = (el, attr) => {
    if (!el) return null;
    if (attr === 'href' || attr === 'src') {
      const abs = el[attr];
      if (typeof abs === 'string' && abs) return abs;
    }
    const v = el.getAttribute ? el.getAttribute(attr) : null;
    return v === null || v === undefined ? null : String(v);
  };
  const rows = [];
  for (const node of nodes.slice(0, spec.limit)) {
    const rec = {};
    if (spec.fields) {
      for (const key of Object.keys(spec.fields)) {
        const f = fieldSpec(spec.fields[key]);
        if (!f.sel) { rec[key] = f.attr ? attrOf(node, f.attr) : norm(node.textContent); continue; }
        const el = node.querySelector(f.sel);
        rec[key] = el ? (f.attr ? attrOf(el, f.attr) : norm(el.textContent)) : null;
      }
    } else {
      rec.text = norm(node.textContent);
    }
    rows.push(rec);
  }
  // root 之外还命中同一行选择器的行数：整页取数时这群就是「别处的表」，别混进结果。
  let outside = 0;
  if (spec.root) {
    try { outside = Math.max(0, doc.querySelectorAll(spec.row).length - nodes.length); } catch (e) { outside = 0; }
  }
  const first = nodes[0];
  const cells = first && first.children ? first.children.length : 0;
  return { ok: true, count: rows.length, matched: nodes.length, truncated: nodes.length > rows.length, rows,
    headers, headerFields, headerSource, headerChecked, headerCols: headers.length, cells, outside };
})()`;
}

/**
 * extract 回执里那几行「人能核对」的话（不参与判断，只影响回执正文）：
 *   · 字段 → 第几列「列名」的对照（按 `td:nth-child(N)` 反查表头，抄一次就能写死 expectHeaders）；
 *   · 表头核没核成（`headerChecked`）；
 *   · 表头列数与行里单元格数对不上（冻结列 / 分组表头会让 `nth-child` 的 N 和表头序号不是一个东西）；
 *   · root 之外还命中多少行（整页取数捞到别处的表）。
 *
 * @param {object} data `buildExtractExpression` 跑出来的结果
 * @param {object} spec 这一步的 extract 配置
 * @returns {string} 以换行开头的一段话（没有可说的就是空串）
 */
export function describeExtract(data, spec) {
  const lines = [];
  const fields = spec?.fields && typeof spec.fields === 'object' ? spec.fields : null;
  const headers = Array.isArray(data?.headers) ? data.headers : [];
  if (fields && headers.length) {
    const pairs = [];
    for (const [key, raw] of Object.entries(fields)) {
      const f = typeof raw === 'string'
        ? { sel: raw, attr: null }
        : (raw && typeof raw === 'object' ? { sel: raw.sel ?? null, attr: raw.attr ?? null } : { sel: null, attr: null });
      const at = f.attr ? `@${f.attr}` : '';
      const m = /nth-child\((\d+)\)/.exec(String(f.sel ?? ''));
      if (!m) {
        // 非按列取数（整行文字 / 某个子元素的属性）：也列出来 —— 回执里能一眼看出每字段指向哪
        if (f.sel || f.attr) pairs.push(`${key}=${f.sel ? String(f.sel) : '整行'}${at}`);
        continue;
      }
      const n = Number(m[1]);
      const known = n - 1 < headers.length;
      const name = known ? headers[n - 1] : null;
      pairs.push(`${key}=第${n}列${name ? `「${name}」` : (known ? '（无列名）' : '（表头里没这一列，取到的是 null）')}${at}`);
    }
    if (pairs.length) lines.push(`\n字段对照：${pairs.join(' · ')}`);
  }
  if (headers.length) {
    const tail = data?.headerChecked === true
      ? '，与示例里记的列名一致'
      : (spec?.expectHeaders
        ? '，没核成（没找到表头）'
        : '；建议把列名写进 expectHeaders —— 不然列表多一列、取错列也不报');
    lines.push(`\n表头 ${headers.length} 列（${data?.headerSource ?? '?'}）${tail}`);
    const cells = Number(data?.cells) || 0;
    if (cells > 0 && cells !== headers.length) {
      lines.push(`\n⚠ 表头 ${headers.length} 列、行里 ${cells} 个单元格 —— 对不上（可能有冻结列/分组表头）：td:nth-child(N) 的 N 按**行里**数，别按表头数`);
    }
  } else if (spec?.expectHeaders) {
    lines.push('\n⚠ 没找到表头，expectHeaders 这次核不了 —— 列名对不对得人看一眼');
  }
  const outside = Number(data?.outside) || 0;
  if (outside > 0) {
    lines.push(`\n⚠ root 之外还有 ${outside} 行命中同一个行选择器（多半是页面别处的表）—— 把 selector 收窄到这张网格`);
  }
  return lines.join('');
}

/**
 * 把锚点链写成一行人话（技能草稿、回执、日志共用一句话）：`css .k-grid … → role=button「审核」@tr[...] `。
 * 人要一眼看出「这一步靠哪几种办法认它」，才知道改版后该补哪一枚。
 */
export function describeAnchors(anchors) {
  if (!Array.isArray(anchors) || !anchors.length) return '';
  return anchors.map((a) => {
    if (!a || typeof a !== 'object') return '?';
    if (a.css) return `css ${a.css}`;
    if (a.role) return `role=${a.role}${a.name ? `「${a.name}」` : ''}${a.within ? ` @${a.within}` : ''}`;
    if (a.text) return `text「${a.text}」${a.exact ? '（整词）' : ''}${a.within ? ` @${a.within}` : ''}`;
    if (a.nth) return `第 ${a.nth} 个 @${a.within ?? ''}`;
    return '?';
  }).join(' → ');
}

/**
 * 「锚点链」（A 段 · `target.anchors`）的**只读探针**：按顺序试每一枚锚点，回报**第一枚命中的**是哪个元素。
 *
 * 为什么要有这一步：网页上的定位器不止一种（`css` / 文字 / `role+name` / 第几个），
 * 改版通常只坏其中一种 —— 只写一种就是在赌它永远不变；**而坏掉时最坏的情况不是报错，是「点到了别的东西、回执照样 ok」**。
 * 所以先只读地试（探针只调 `querySelectorAll` / `getBoundingClientRect`，不点不写），试中哪一枚，
 * 再把这一步改成按「那一枚」算出来的唯一路径去发 —— 试的时候用一套、点的时候用另一套，就不叫锚点了。
 *
 * 锚点形状（每枚只写一种；`within` 可以套在任意一枚外面收窄范围）：
 * ```json
 * { "css": "#grid .k-button.k-primary" }
 * { "text": "审核", "exact": true }
 * { "role": "button", "name": "审核", "within": "tr[data-id='SO2024003']" }
 * { "nth": 2, "within": "#toolbar button" }
 * ```
 * 返回：`{ok:true, index, kind, value, count, path, tag, text, rect}` 或 `{ok:false, misses:[…]}`。
 * `path` 是算出来的唯一 CSS 路径（有 id 就用 id，否则 `tag.class:nth-of-type(n)` 链到 `body`）。
 */
export function buildAnchorProbeExpression(anchors = []) {
  const list = (Array.isArray(anchors) ? anchors : []).slice(0, 6).map((a) => ({ ...(a ?? {}) }));
  return `(() => {
  const anchors = ${JSON.stringify(list)};
  const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();
  const vis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0) || !(r.height > 0)) return false;
    const st = el.ownerDocument.defaultView.getComputedStyle(el);
    if (!st) return false;
    if (st.visibility === 'hidden' || st.display === 'none') return false;
    return !(Number(st.opacity) === 0);
  };
  const textOf = (el) => norm(el.textContent);
  // 可及名字（role 锚点用）：aria-label → title → value → 文字。金蝶/ExtJS 的图标按钮常只有 aria-label 或 title。
  const accName = (el) => {
    const al = el.getAttribute ? el.getAttribute('aria-label') : null;
    if (al && norm(al)) return norm(al);
    const ti = el.getAttribute ? el.getAttribute('title') : null;
    if (ti && norm(ti)) return norm(ti);
    if (typeof el.value === 'string' && norm(el.value)) return norm(el.value);
    return textOf(el);
  };
  const ROLE_TAGS = {
    button: 'button,[role=button],input[type=button],input[type=submit],input[type=reset]',
    link: 'a[href],[role=link]',
    tab: '[role=tab]',
    menuitem: '[role=menuitem]',
    checkbox: 'input[type=checkbox],[role=checkbox]',
    textbox: 'input[type=text],textarea,[role=textbox]',
    gridcell: 'td,[role=gridcell]',
    row: 'tr,[role=row]'
  };
  const esc = (s) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : String(s).replace(/[^\\w-]/g, '\\\\$&'));
  // 唯一路径：宁可长一点，也不能「差不多」—— 长路径点错和短路径点错一样糟，但长路径至少可复核。
  const pathOf = (el) => {
    const doc = el.ownerDocument;
    if (el.id && /^[A-Za-z_][\\w-]*$/.test(el.id)) {
      try { if (doc.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + el.id; } catch (e) {}
    }
    const bits = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== doc.body) {
      let part = node.tagName.toLowerCase();
      const cls = String(node.className ?? '').trim().split(/\\s+/).filter(Boolean).slice(0, 2);
      if (cls.length) part += '.' + cls.map(esc).join('.');
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      bits.unshift(part);
      if (node.parentElement === doc.body) break;
      node = node.parentElement;
    }
    return bits.length ? 'body > ' + bits.join(' > ') : '';
  };
  const scopeOf = (a) => {
    if (!a.within) return { scope: document };
    try {
      const box = document.querySelector(String(a.within));
      if (!box) return { miss: 'within 里一个元素都没有（' + String(a.within) + '）' };
      return { scope: box };
    } catch (e) {
      return { miss: 'within 选择器非法' };
    }
  };
  const pickNth = (els, a) => {
    const n = Number(a.nth) > 0 ? Number(a.nth) - 1 : 0;
    return n < els.length ? els[n] : null;
  };
  const onlyLeaf = (els, hit) => {
    const leaf = els.filter((el) => !Array.from(el.children).some((c) => hit(c)));
    return leaf.length ? leaf : els;
  };
  const resolveOne = (a) => {
    // nth 的 within 不是「容器」而是「候选集」：在 within 选出的一批里数第几个（1 起）。
    if (a.nth) {
      let all = [];
      try { all = Array.from(document.querySelectorAll(String(a.within ?? ''))); } catch (e) { return { miss: 'within 选择器非法' }; }
      if (!all.length) return { miss: 'within 里一个元素都没有（' + String(a.within ?? '') + '）' };
      return { els: all.filter(vis), kind: 'nth', value: String(a.within) };
    }
    const sc = scopeOf(a);
    if (sc.miss) return { miss: sc.miss };
    const scope = sc.scope;
    if (a.css) {
      let els = [];
      try { els = Array.from(scope.querySelectorAll(String(a.css))); } catch (e) { return { miss: 'css 选择器非法' }; }
      return { els: els.filter(vis), kind: 'css', value: String(a.css) };
    }
    if (a.text) {
      const want = norm(a.text);
      const hitText = (el) => {
        if (!vis(el)) return false;
        const t = textOf(el);
        return a.exact === true ? t === want : t.indexOf(want) >= 0;
      };
      const all = Array.from(scope.querySelectorAll('a,button,input,select,textarea,td,th,label,span,div,li,p,[role]')).filter(hitText);
      return { els: onlyLeaf(all, hitText), kind: 'text', value: want };
    }
    if (a.role) {
      const key = String(a.role).toLowerCase();
      const sel = ROLE_TAGS[key] || ('[role=' + JSON.stringify(String(a.role)) + ']');
      const want = norm(a.name);
      const all = Array.from(scope.querySelectorAll(sel)).filter((el) => {
        if (!vis(el)) return false;
        if (!want) return true;
        const n = accName(el);
        return a.exact === true ? n === want : n.indexOf(want) >= 0;
      });
      return { els: all, kind: 'role', value: String(a.role) + (want ? ':' + want : '') };
    }
    return { miss: '空锚点' };
  };
  const misses = [];
  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i] || {};
    const got = resolveOne(a);
    if (got.miss) { misses.push({ index: i, kind: a.css ? 'css' : a.text ? 'text' : a.role ? 'role' : a.nth ? 'nth' : '?', reason: got.miss }); continue; }
    const el = pickNth(got.els, a);
    if (!el) {
      misses.push({ index: i, kind: got.kind, value: got.value, reason: '没有可见匹配（共 ' + got.els.length + ' 个）' });
      continue;
    }
    const r = el.getBoundingClientRect();
    return {
      ok: true,
      index: i,
      kind: got.kind,
      value: got.value,
      count: got.els.length,
      path: pathOf(el),
      tag: el.tagName.toLowerCase(),
      text: textOf(el).slice(0, 80),
      name: accName(el).slice(0, 80),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
    };
  }
  return { ok: false, misses };
})()`;
}

/** 文件名用的时间戳：`20261201-195812`（能排序、不带冒号）。 */
export function runStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

/** 例程名 → 能当文件名的样子（Windows 禁的那几个字符换掉，过长截断）。 */
export function safeFileName(text, fallback = 'routine') {
  const cleaned = String(text ?? '').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 60);
  return cleaned || fallback;
}

/**
 * 取数结果落盘（设计 §2.4）：`<状态目录>\runs\<时间>-<例程名>.json`。
 * 大结果不进上下文 —— 回执只贴前 20 行 + 这个路径，人按路径核；盘上这份才算凭据。
 * 写不进去**不打断这次运行**，回 `{ok:false,error}` 让回执说清「结果没留底」。
 *
 * @returns {{ok: true, file: string}|{ok: false, error: string}|null} 没有取数结果时回 null
 */
export function writeRunsFile({ routineName, channel, startedAt = new Date(), result = {}, extracts = [], runDir = null } = {}) {
  if (!Array.isArray(extracts) || !extracts.length) return null;
  const dir = runDir || join(stateDir(), 'runs');
  const base = `${runStamp(startedAt)}-${safeFileName(routineName)}`;
  try {
    mkdirSync(dir, { recursive: true });
    let file = join(dir, `${base}.json`);
    // 同一秒跑两次同名例程：别互相覆盖（`-2`、`-3`…）。
    for (let i = 2; existsSync(file) && i < 100; i += 1) file = join(dir, `${base}-${i}.json`);
    const body = {
      routine: routineName ?? '',
      channel: channel ?? '',
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      ok: result?.ok === true,
      phase: result?.phase ?? null,
      ...(result?.step === undefined ? {} : { step: result.step }),
      extracts,
    };
    writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
    return { ok: true, file };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

export async function runRoutine(routine, { runAct, runBrowser, host, state, settings, engine, log = () => {}, dryRun = false, allowOcrFallback = true, startAt = 0, params = {}, unattended = false, runDir = null } = {}) {
  const check = validateRoutine(routine);
  if (!check.ok) return { ok: false, phase: 'validate', errors: check.errors, steps: [] };
  const channel = channelOf(routine);
  if (channel === 'browser' && typeof runBrowser !== 'function') {
    return { ok: false, phase: 'validate', errors: ['这份例程走 browser 通道，但当前环境没有 browser（缺 runBrowser 实现）'], steps: [] };
  }

  // 参数（0.37.0）：先凑齐值再动 —— 缺必填 / 多传都和「前置不满足」同一个待遇：一步不动。
  const resolved = resolveParams(routine, params);
  if (!resolved.ok) {
    const parts = [];
    if (resolved.missing.length) parts.push(`缺必填参数：${resolved.missing.join(' / ')}`);
    if (resolved.unknown.length) parts.push(`例程里没有这些参数：${resolved.unknown.join(' / ')}`);
    log(`参数不齐，拒绝执行（一步都没动）：${parts.join('；')}`);
    return {
      ok: false,
      phase: 'params',
      missing: resolved.missing,
      unknown: resolved.unknown,
      fields: resolved.fields,
      errors: parts,
      steps: [],
    };
  }
  const values = resolved.values;
  const pre = await checkPreconditions(applyParams(routine.preconditions ?? [], values), { engine });
  if (!pre.ok) {
    log(`前置条件不满足，拒绝执行（一步都没动）：${pre.failures.map((f) => f.detail).join('；')}`);
    return { ok: false, phase: 'preconditions', failures: pre.failures, steps: [] };
  }
  for (const f of pre.failures) if (f.unknown) log(f.detail);

  const from = Math.max(0, Number(startAt) || 0);
  if (from > 1) log(`从第 ${from} 步续跑（前面 ${from - 1} 步上一拍已经做过）。`);

  const trail = [];
  // D3：只要有一个「向外发」的步成功过，这次运行就进入「已发出」状态 —— 之后失败不许退旧版（见 routine-versions）。
  let outwardDone = false;
  // A13：例程里声明了「取回执」的步骤就有这一条；跑到且拿到非空回执才算取到。
  const receiptSteps = (routine.steps ?? []).filter((one) => one.receipt === true).length;
  let receiptDone = false;
  // D4：取数步抓到的行（每步一份），最后一起交出去 —— 后面的回执比对 / 人看结果都靠它。
  const captured = [];
  // 落盘用的那一份：完整行（captured 只留 200 行，且回执会 trim —— 两份用途不同，别合并）。
  const extracts = [];
  const startedAt = new Date();
  // 回执/失败都要把「取数全文落盘到哪」带上；没取数结果时 finish 原样返回。
  const finish = (payload) => {
    const flushed = writeRunsFile({ routineName: routine?.name, channel: channelOf(routine), startedAt, result: payload, extracts, runDir });
    if (!flushed) return { ...payload, captured };
    if (flushed.ok) {
      log(`取数结果落盘：${flushed.file}`);
      return { ...payload, captured, runsFile: flushed.file };
    }
    log(`取数结果没能落盘（${flushed.error}）—— 回执里只有前 20 行，结果没留底`);
    return { ...payload, captured, runsError: flushed.error };
  };
  // pid / 窗口号已经按会话解析过：解析不出来的步骤，回放前必须有人补 windowTitle。
  // 放在循环之前是故意的 —— 不能先跑前几步再停在中途，那样会把前面的动作真的做掉。
  const checkStep = (routine.steps ?? []).find((one) => one?.needsCheck === true
    && !(from > 1 && Number(one.n) < from));
  if (checkStep) {
    const detail = `第 ${checkStep.n} 步回放前需人工核对：${checkStep.note || '录制时只按 pid / 会话窗口号定位，补上 windowTitle 再跑'}；这次一步都没动。`;
    log(detail);
    return finish({ ok: false, phase: 'needs-human', step: checkStep.n, detail, steps: [] });
  }
  const bounded = Number.isFinite(Number(routine.maxSteps)) && Number(routine.maxSteps) > 0 ? Number(routine.maxSteps) : 200;
  for (const step of routine.steps) {
    if (trail.length >= bounded) return finish({ ok: false, phase: 'step', step: step.n, text: `步数超过上限 ${bounded}`, steps: trail });
    if (from > 1 && Number(step.n) < from) {
      trail.push({ n: step.n, action: step.action, skipped: 'resumed' });
      continue;
    }
    if (step.manual) {
      log(`第 ${step.n} 步要人做（${step.note || '密码框 / 验证码'}），停下来等你 —— 不硬闯。`);
      return finish({ ok: false, phase: 'needs-human', step: step.n, detail: step.note || '这一步只有人能做', steps: trail });
    }
    // D3：无人值守（定时任务）里不替人「发出去」—— 申报 / 提交 / 付款这类步一律停在现场，等人点。
    if (unattended && step.outward === true) {
      const where = step.target?.name ?? step.target?.ocr ?? step.action;
      log(`第 ${step.n} 步会把结果发出去（${where}），无人值守时不替你发 —— 停在现场。`);
      return finish({
        ok: false,
        phase: 'needs-human',
        step: step.n,
        detail: `这一步会把结果发出去（${where}），无人值守时不替你发 —— 资料已备好，等人点`,
        outwardDone,
        steps: trail,
      });
    }
    // 参数替换只在这里做一次：args / target / expect 都换成值再派发（不改盘上那份 routine.json）。
    const stepArgs = applyParams(step.args ?? {}, values);
    const stepTarget = applyParams(step.target ?? {}, values);
    const stepExpect = applyParams(step.expect, values);
    // 回放也要过问人链路（0.30.0）：保存/提交/删除/付款这类步骤开着审批时必须人点头；
    // 定时任务里没人点头 ⇒ 停下记 needs-human，不替你按下去。
    if (settings?.approvals && !dryRun) {
      const policy = classifyAction({
        action: step.action,
        args: { ...stepArgs, name: stepTarget?.name ?? stepArgs?.name, ocr: stepTarget?.ocr ?? stepArgs?.ocr },
      });
      if (policy.needsApproval) {
        log(`第 ${step.n} 步会${policy.label}（${policy.reason}），开着审批要人点头 —— 停下，不替你做。`);
        return finish({ ok: false, phase: 'needs-human', step: step.n, detail: `要人点头：${policy.label}（${policy.reason}）`, approval: policy, steps: trail });
      }
    }
    const baseArgs = { ...stepArgs, action: step.action };
    // A（2.5.0）：锚点链「先只读地试、试中再发」。命中哪一枚都要写进回执（by），不然出了错没法复核是哪条路。
    let resolvedBy = null;
    if (channel === 'browser') {
      // 页面步骤：target 里写的 selector/text 也认（手写例程两种写法都行）
      if (!baseArgs.selector && stepTarget?.selector) baseArgs.selector = stepTarget.selector;
      if (!baseArgs.text && stepTarget?.text) baseArgs.text = stepTarget.text;
      if (stepExpect !== undefined && baseArgs.expect === undefined) baseArgs.expect = stepExpect;
      // E（WEB_ONLY）：open 的地址只许 http/https —— 保存时挡过一次，回放这里再挡一次。
      // routine.json 是明文、人能改；`javascript:` 交给 CDP 等于在页面里跑任意代码，而且绕过所有审批门
      // （审批按动作文字判，判不到一段地址里）。这一步【一个页面都不开】，原地停下说清楚。
      if (step.action === 'open' && !isWebUrl(baseArgs.url)) {
        const shown = String(baseArgs.url ?? '').slice(0, 80);
        log(`第 ${step.n} 步 open 的地址不是 http/https（${shown}）—— 不打开。`);
        return finish({
          ok: false,
          phase: 'precondition',
          step: step.n,
          code: 'WEB_ONLY',
          text: `open ✗ 地址只许 http/https（读到 ${JSON.stringify(shown)}）—— 这一步一个页面都没开`,
          outwardDone,
          steps: trail,
        });
      }
      // 锚点链：探针只读（querySelectorAll / rect），不点不写；一枚都不中 ⇒ 这一步**当场失败**，
      // 绝不让后面的 click/type 落到「上一次动过的元素」或者 DOM 里随便一个匹配上。
      const anchors = stepTarget?.anchors ?? step.anchors;
      if (Array.isArray(anchors) && anchors.length) {
        const probe = await runBrowser(host, state, settings, { action: 'eval', expression: buildAnchorProbeExpression(anchors) });
        const hit = probe?.meta?.value ?? null;
        if (!hit?.ok) {
          const misses = (hit?.misses ?? [])
            .map((m) => `${Number(m.index) + 1}) ${m.kind}${m.value ? `「${m.value}」` : ''}：${m.reason}`)
            .join('；');
          const text = `第 ${step.n} 步找不到落点 —— ${anchors.length} 枚锚点按序试完都没中${misses ? `：${misses}` : ''}`
            + '。页面大概改版了：亲手做一遍看清现在怎么认它，补一枚锚点后用原名存新版（别在原例程上猜着改）';
          log(text.slice(0, 300));
          return finish({ ok: false, phase: 'step', step: step.n, code: 'ANCHORS_MISSED', text, outwardDone, steps: trail });
        }
        resolvedBy = {
          n: Number(hit.index) + 1,
          kind: hit.kind,
          value: hit.value,
          count: hit.count,
          path: hit.path,
          tag: hit.tag,
          text: hit.text,
        };
        // 按「算出来的唯一路径」发这一步：试的时候用锚点、点的时候用同一枚锚点算出的元素，不换一套定位。
        delete baseArgs.text;
        baseArgs.selector = hit.path;
        log(`第 ${step.n} 步锚点第 ${resolvedBy.n} 枚命中（${hit.kind}${hit.value ? `「${hit.value}」` : ''}）：<${hit.tag}>「${String(hit.text ?? '').slice(0, 30)}」`);
      }
    } else {
      delete baseArgs.id; // 旧 id 一定失效，别拿它去骗引擎
      if (stepExpect !== undefined && !baseArgs.expect) baseArgs.expect = stepExpect;
    }
    // D5 像素步骤（桌面）：图内相对位置 → 当前窗口的屏幕像素；换算不了就一步都不点。
    let pixel = null;
    if (channel === 'act' && step.point) {
      const mapped = await mapStepPoint(step, { engine });
      if (!mapped.ok) {
        log(`第 ${step.n} 步点坐标换算不了：${mapped.text}`);
        return { ok: false, phase: 'precondition', step: step.n, text: mapped.text, outwardDone, steps: trail };
      }
      pixel = mapped;
      Object.assign(baseArgs, { x: mapped.x, y: mapped.y, allowBlindPoint: true });
      delete baseArgs.name;
      delete baseArgs.ocr;
      if (mapped.windowTitle) baseArgs.windowTitle = mapped.windowTitle;
      log(`第 ${step.n} 步按坐标：图内 (${mapped.trace.shot.x},${mapped.trace.shot.y}) → 屏幕 (${mapped.x},${mapped.y})（窗口「${mapped.windowTitle}」）`);
    }
    if (dryRun) {
      trail.push({ n: step.n, action: step.action, args: baseArgs, dryRun: true, ...(resolvedBy ? { by: resolvedBy } : {}) });
      log(`第 ${step.n}/${routine.steps.length} 步（演练）：${channel} ${step.action} ${stepTarget?.name ?? stepTarget?.ocr ?? stepTarget?.selector ?? stepTarget?.text ?? baseArgs.selector ?? baseArgs.text ?? ''}`);
      continue;
    }
    // browser 的签名是 (host, state, settings, args)，act 是 (state, settings, args) —— 别串了
    let result;
    let data = null;
    if (channel === 'browser' && step.action === 'extract') {
      // D4：取数走「页面里跑一段只读表达式」，结果按行交回来；字段口径见 buildExtractExpression。
      const spec = applyParams(step.extract ?? step.args?.extract ?? {}, values);
      const expression = buildExtractExpression(spec);
      result = await runBrowser(host, state, settings, { action: 'eval', expression });
      data = result?.meta?.value ?? null;
      if (data?.ok === false) {
        const why = [data.error, data.detail].filter(Boolean).join('：');
        result = {
          ...result,
          text: `extract ✗ ${why}${data.selector ? `（${data.selector}）` : ''}`
            + (data.error === 'HEADERS_CHANGED' ? ' —— 表头变了，按列序号取数会静默取错列，这一步按失败算；确认新表头后用原名存新版' : ''),
          meta: { ...(result?.meta ?? {}), ok: false, code: data.error },
        };
      } else if (data?.ok === true) {
        const head = data.truncated ? `，页面上还有更多（limit ${spec.limit ?? ''} 截断）` : '';
        const rows = data.rows ?? [];
        const shown = rows.slice(0, 20);
        result = {
          ...result,
          text: `extract ✓ ${data.count} 行${head}${describeExtract(data, spec)}`
            + `\n前 ${shown.length} 行：${JSON.stringify(shown)}`
            + (rows.length > shown.length ? `\n（还有 ${rows.length - shown.length} 行不贴在这里 —— 全文落盘，路径见回执末尾）` : ''),
          meta: { ...(result?.meta ?? {}), ok: true },
        };
      }
      if (data?.ok === true) {
        captured.push({ n: step.n, count: Number(data.count) || 0, truncated: data.truncated === true, rows: (data.rows ?? []).slice(0, 200) });
        extracts.push({
          n: step.n,
          count: Number(data.count) || 0,
          truncated: data.truncated === true,
          headers: data.headers ?? null,
          headerFields: data.headerFields ?? null,
          headerSource: data.headerSource ?? null,
          headerChecked: data.headerChecked === true,
          headerCols: data.headerCols ?? null,
          cells: data.cells ?? null,
          outside: data.outside ?? null,
          rows: data.rows ?? [],
        });
        log(`第 ${step.n} 步取数：${data.count} 行${data.truncated ? '（还有更多，被 limit 截断）' : ''}`);
      }
    } else {
      result = channel === 'browser'
        ? await runBrowser(host, state, settings, baseArgs)
        : await runAct(state, settings, baseArgs);
    }
    let via = channel === 'browser' ? 'dom' : 'uia';
    const attempts = [{ channel: via, ok: result?.meta?.ok !== false, text: result?.text, code: result?.meta?.code }];
    // 桌面通道：换分辨率 / 挪窗口 / 换主题导致按名字找不到 → 降级 OCR 重定位一次（只做一次，别把回放变成瞎点）。
    // 网页没有这一说：DOM 选择器找不到就是找不到，换 OCR 只会点到画面上别的字。
    if (channel === 'act' && result?.meta?.ok === false && allowOcrFallback && !baseArgs.ocr) {
      const label = stepTarget?.name || baseArgs.name;
      if (label) {
        const ocrArgs = { ...baseArgs, ocr: String(label) };
        delete ocrArgs.name;
        via = 'ocr';
        result = await runAct(state, settings, ocrArgs);
        attempts.push({ channel: via, ok: result?.meta?.ok !== false, text: result?.text, code: result?.meta?.code });
      }
    }
    const ok = result?.meta?.ok !== false;
    let expectFailed = false;
    const verified = result?.meta?.verification?.expect;
    if (verified && verified.found === false) expectFailed = true;
    if (channel === 'browser' && stepExpect !== undefined) {
      // 页面上的「值验证」= read 回来的正文里有没有那句话（浏览器回执没有 ValuePattern）
      const want = typeof stepExpect === 'string' ? stepExpect : JSON.stringify(stepExpect);
      const hay = String(result?.meta?.text ?? '');
      expectFailed = !hay.includes(want);
      if (expectFailed) attempts[0].expect = { wanted: want, found: false };
    }
    trail.push({ n: step.n, action: step.action, channel: via, ok: ok && !expectFailed, text: result?.text, attempts, ...(pixel ? { point: pixel.trace } : {}), ...(resolvedBy ? { by: resolvedBy } : {}) });
    if (!ok || expectFailed) {
      let why = expectFailed ? `expect 没满足（期望 ${JSON.stringify(stepExpect)}，页面正文里没有）` : (result?.text ?? '没有回执');
      // D3：这一步本身就是「向外发」，或者**前面已经发过**——失败不等于没发出去（可能已经点了，只是回执没读到）。
      if (step.outward === true || outwardDone) {
        why = `${why}。⚠ 这次运行已经把东西发出去了，失败不代表没发出去 —— 别重试、也别整条重跑，先去看现场（有没有回执 / 单据是不是已经生成）`;
      }
      log(`第 ${step.n}/${routine.steps.length} 步失败（${via}）：${String(why).slice(0, 300)}`);
      return finish({
        ok: false,
        phase: 'step',
        step: step.n,
        channel: via,
        attempts,
        text: String(why),
        outwardDone: outwardDone || step.outward === true,
        steps: trail,
      });
    }
    // D2：取数步走通了却什么都没拿到 —— 按失败算（否则坏工具会被读成「没有新东西」）。
    const emptyNow = step.action === 'extract' ? !(Number(data?.count) > 0) : !String(result?.text ?? '').trim();
    if (!step.allowEmpty && READ_ACTIONS[channel]?.has(step.action) && emptyNow) {
      const text = `第 ${step.n} 步走通了，但什么都没拿到（${step.action}）—— 按失败算，不当作「没有新东西」。`
        + '先确认落点对不对；这一步确实可能为空（比如本来就没有待办）就给它写 allowEmpty:true';
      log(text.slice(0, 300));
      return finish({ ok: false, phase: 'step', step: step.n, channel: via, attempts, empty: true, text, outwardDone, steps: trail });
    }
    // 成功了才记「已发出」：失败那步在上面的分支已经按「可能已发出」报过了。
    if (step.outward === true) outwardDone = true;
    if (step.receipt === true) receiptDone = true;
    log(`第 ${step.n}/${routine.steps.length} 步 ✓（${via}）${channel} ${step.action} ${stepTarget?.name ?? stepTarget?.ocr ?? stepTarget?.selector ?? stepTarget?.text ?? baseArgs.selector ?? baseArgs.text ?? ''}`);
  }

  // 后置：只在给了 engine 且写了 postconditions 时查（查不到时「看不清」≠「不满足」，说清楚）
  const post = [];
  for (const checkSpec of applyParams(routine.postconditions ?? [], values)) {
    if (checkSpec.type === 'text' && engine?.ocr) {
      try {
        const hit = await engine.ocr({ query: String(checkSpec.contains ?? '') });
        const found = hit?.items ? hit.items.length > 0 : hit?.ok !== false;
        post.push({ type: 'text', contains: checkSpec.contains, found });
        if (!found) {
          return finish({ ok: false, phase: 'postcondition', failures: post, steps: trail });
        }
      } catch (error) {
        post.push({ type: 'text', contains: checkSpec.contains, found: null, detail: String(error?.message ?? error) });
      }
    }
  }
  // A13（口径：提交后必须取到回执，没取到一律不算成功）：例程声明了 receipt 步、却一步都没跑到 →
  // 这次不报成功。**不重试、也不退旧版**：东西可能已经发出去了，得人去看现场。
  if (receiptSteps > 0 && !receiptDone) {
    const text = '这份例程声明了「取回执」的步骤，但这次跑完也没取到回执 —— 按约定不算成功。'
      + '东西可能已经发出去了：别重跑（重跑会再发一次），先去看现场（单据 / 页面 / 邮件回执）到底成没成。';
    log(text.slice(0, 300));
    return finish({ ok: false, phase: 'needs-human', receiptMissing: true, outwardDone, text, steps: trail });
  }
  // 发出去了、但这份例程压根没有回执步：不拦（旧例程照跑），但回执里必须说清「成没成没证据」。
  const receiptMissing = outwardDone && receiptSteps === 0;
  if (receiptMissing) {
    log('发出去了，但例程里没有「取回执」的步骤 —— 成没成得人核');
  }
  return finish({
    ok: true,
    phase: 'done',
    steps: trail,
    postconditions: post,
    fromStep: from > 1 ? from : 1,
    paramsUsed: Object.keys(values),
    outwardDone,
    ...(receiptMissing ? { receiptMissing: true, text: '发出去了，但这份例程没有「取回执」的步骤 —— 成没成没有证据，得人去看现场' } : {}),
  });
}

/**
 * 把草稿写盘：`<dir>\routine.json` + `<dir>\SKILL.md`（同一个目录，一起拷走就能用）。
 *
 * 2026-12-15：CLI 的 `SKILL.md` 以前是纯正文，放进 `skills\<name>\` 也扫不到（`readSkills` 要 name + description）。
 * 这里只给 CLI 写盘的那份补 frontmatter；`renderSkillMarkdown()` 还被 scene.md 共用，保持原样，别把场景污染成双头。
 * 说明只取 name / title / 步数 / 通道，压成单行；描述不是新真源，真正的可执行内容仍在 routine.json。
 * @returns {{dir: string, routineFile: string, skillFile: string}}
 */
export function writeRoutine(routine, markdown, dir) {
  mkdirSync(dir, { recursive: true });
  const routineFile = join(dir, 'routine.json');
  const skillFile = join(dir, 'SKILL.md');
  writeFileSync(routineFile, `${JSON.stringify(routine, null, 2)}\n`, 'utf8');
  writeFileSync(skillFile, `${skillDraftFrontmatter(routine)}${markdown}`, 'utf8');
  return { dir, routineFile, skillFile };
}

/** frontmatter 的单行清洗：引号/反斜杠换掉，省得别的客户端用 YAML 解析时被标题里的字符带偏。 */
function skillFrontmatterText(value, max = 200) {
  const text = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\\/g, '/')
    .replace(/"/g, '”')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 只给 `writeRoutine` 用：让 CLI 草稿能被同一个 `readSkills()` 认出（name + description）。 */
function skillDraftFrontmatter(routine) {
  const name = skillFrontmatterText(routine?.name, 64);
  if (!name) return '';
  const title = skillFrontmatterText(routine?.title, 120) || name;
  const steps = Array.isArray(routine?.steps) ? routine.steps.length : 0;
  const description = skillFrontmatterText(
    `录制好的 ${steps} 步例程：${title}（${channelOf(routine)} 通道）。回放前先核对步骤。`,
    200,
  );
  return `---\nname: "${name}"\ndescription: "${description}"\n---\n\n`;
}

/** 读一份 routine.json（给人错信息，不把 JSON 解析异常原样甩出去）。 */
export function readRoutineFile(file) {
  if (!existsSync(file)) return { ok: false, error: `找不到文件：${file}` };
  try {
    const routine = JSON.parse(readFileSync(file, 'utf8'));
    return { ok: true, routine };
  } catch (error) {
    return { ok: false, error: `不是合法 JSON：${error?.message ?? error}` };
  }
}
