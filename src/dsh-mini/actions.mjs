// DSH 执行小窗：哪些工具动作该弹小窗、弹出来写什么、从谁那里来。
// 纯函数，不碰窗口也不碰会话，方便单测；口径对齐独立版 src/web/index.html.mjs 的 isScreenAction。

/** 只看不算做的动作（独立版静默集合 + 我们自己的宿主联动）。 */
const QUIET = {
  see: new Set(['status', 'stop', 'config']),
  act: new Set(['status', 'arm', 'hidehost', 'restorehost']),
  browser: new Set(['status', 'close', 'shutdown']),
};

export const MINI_TOOLS = ['see', 'act', 'browser'];

/** 动作中文短标签（独立版 ACTION_LABELS 同源；补上几个 see/act 常用动作）。 */
export const ACTION_LABELS = {
  'see.shot': '看一眼屏幕',
  'see.ocr': '认屏幕上的字',
  'see.watch': '等屏幕变化',
  'see.wait': '等条件',
  'see.peek': '看上一张图',
  'see.find': '在屏幕上找',
  'see.process': '看一段屏幕',
  'see.template': '找图标',
  'see.element_at': '看屏幕元素',
  'see.msaa': '读屏幕控件',
  'act.click': '点一下',
  'act.type': '打字',
  'act.key': '按键',
  'act.drag': '拖一下',
  'act.scroll': '滚动',
  'act.flow': '连做几步',
  'act.launch': '打开窗口',
  'act.find': '找控件',
  'act.activate': '切到前台',
  'act.wait': '等条件',
  'act.grid': '读表格',
  'act.pick': '选候选行',
  'act.close': '关窗口',
  'act.show': '亮出窗口',
  'act.resize': '调窗口',
  'act.listWindows': '看窗口',
  'act.element_at': '看控件',
  'act.msaa': '读控件',
  'act.elementValue': '读值',
  'act.listActions': '看可用动作',
  'act.performAction': '做动作',
  'act.selectText': '选文字',
  'act.clipboardRead': '读剪贴板',
  'act.clipboardWrite': '写剪贴板',
  'act.processes': '看进程',
  'act.learn': '学一手',
  'act.status': '看状态',
  'act.arm': '复位',
  'browser.open': '打开网页',
  'browser.click': '点网页',
  'browser.type': '填表单',
  'browser.keys': '按键',
  'browser.hover': '悬停',
  'browser.read': '读网页',
  'browser.snapshot': '看页面',
  'browser.query': '找页面元素',
  'browser.shot': '看一眼网页',
};

const ACTION_ALIASES = {
  'see.elementAt': 'see.element_at',
  'act.elementAt': 'act.element_at',
  'browser.list': 'browser.snapshot',
};

/** 动作名统一成小写；null/undefined 当空串。 */
export function normalizeAction(args) {
  return String(args?.action ?? '').trim();
}

function labelKey(tool, args) {
  const action = normalizeAction(args);
  const raw = `${tool}.${action}`;
  const alias = ACTION_ALIASES[raw];
  if (alias && ACTION_LABELS[alias]) return alias;
  const lower = `${tool}.${action.toLowerCase()}`;
  if (ACTION_LABELS[lower]) return lower;
  return raw;
}

/**
 * 独立版 isScreenAction 的同义判据：
 * see 除 status/stop/config 外都算；act 除 status/arm 外都算；
 * browser 除 status/close/shutdown 外都算。另加 hideHost/restoreHost 不触发
 * （那是小窗自己的宿主联动，弹出来会递归）。
 */
export function isMiniAction(tool, args) {
  const name = String(tool ?? '');
  const quiet = QUIET[name];
  if (!quiet) return false;
  return !quiet.has(normalizeAction(args).toLowerCase());
}

const DETAIL_FIELDS = {
  'act.click': ['name', 'query', 'ocr', 'title', 'windowTitle'],
  'act.type': ['name', 'query', 'ocr', 'title', 'windowTitle'],
  'act.find': ['name', 'query', 'ocr', 'title'],
  'act.activate': ['title', 'name', 'windowTitle'],
  'act.close': ['title', 'name', 'windowTitle'],
  'act.show': ['title', 'name', 'windowTitle'],
  'act.launch': ['target', 'title', 'name'],
  'act.key': ['keys'],
  'act.selectText': ['text'],
  'act.pick': ['text', 'returnText', 'windowTitle'],
  'browser.open': ['url'],
  'browser.click': ['text', 'name', 'selector'],
  'browser.hover': ['text', 'name', 'selector'],
  'browser.type': ['name', 'selector', 'label'],
  'browser.keys': ['keys'],
  'browser.query': ['text', 'name', 'selector'],
  'browser.read': ['name', 'selector'],
  'see.ocr': ['query'],
};

function detailText(tool, args) {
  const key = labelKey(tool, args);
  const fields = DETAIL_FIELDS[key];
  if (!fields) return '';
  for (const field of fields) {
    const value = args?.[field];
    if (value == null) continue;
    const text = Array.isArray(value) ? value.filter((item) => item != null).join('+') : String(value);
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    return clean.length > 28 ? `${clean.slice(0, 27)}…` : clean;
  }
  return '';
}

/**
 * 给页面看的动作摘要。**绝不包含键入/发送的文本**：act.type / browser.type
 * 只显示目标（控件名/选择器），不读 args.text。
 */
export function summarizeAction(tool, args) {
  const key = labelKey(tool, args);
  const label = ACTION_LABELS[key] ?? (normalizeAction(args) || String(tool ?? ''));
  const detail = detailText(tool, args);
  return detail ? `${label}「${detail}」` : label;
}

/**
 * 从 exec 取顶层会话 id；子代理或手工调用返回 null。
 * `exec.agent` 缺省 = 手工调用/CLI，没有会话身份，不弹窗。
 */
export function sessionIdOf(exec) {
  const agent = exec?.agent;
  if (!agent) return null;
  const session = agent.session;
  const origin = session?.header?.origin ?? session?.origin ?? agent.origin;
  if (origin === 'subagent') return null;
  const depth = Number(agent.delegationDepth ?? session?.delegationDepth ?? 0);
  if (Number.isFinite(depth) && depth > 0) return null;
  const id = agent.id ?? session?.id;
  return typeof id === 'string' && id ? id : null;
}

/** 从一条 session/event 的 assistant/message 中提取纯文本。 */
export function assistantTextFromEvent(event) {
  if (!event || event.type !== 'assistant/message') return '';
  const content = event?.data?.message?.content ?? event?.message?.content;
  if (!Array.isArray(content)) return '';
  const text = content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
  return text;
}

/** events() 返回的记录里，找最近一条有文字的助手消息。 */
export function lastAssistantText(records) {
  if (!Array.isArray(records)) return '';
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    const event = record?.event ?? record;
    const text = assistantTextFromEvent(event);
    if (text) return text;
  }
  return '';
}

/** 归一化一句话用于小窗展示：压空白、限长，不留给页面注入的 HTML。 */
export function normalizeAssistantText(text, max = 400) {
  const clean = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** 工具回执是不是「需要人审批」；宿主与引擎两种口径都认。 */
export function isApprovalNeeded(output) {
  const meta = output?.meta;
  return meta?.error === 'NEEDS_APPROVAL' || meta?.code === 'NEEDS_APPROVAL';
}
