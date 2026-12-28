/**
 * policy.mjs —— 审批层（0.23.0 · B）：把三条硬禁从「提示词里的口径」变成「会拦人的代码」。
 *
 * 为什么要它：现在「单据别乱动、退出框不按 Enter」全靠模型自觉 —— 模型看错一次，单据就过去了。
 * 这一层在**动作真正派发之前**判风险：命中就先不执行，回 `NEEDS_APPROVAL` + 一句话说明，
 * 由宿主（DSH 的对话确认 / 独立版界面的卡片）问过人再放行。
 *
 * 默认只拦 5 类**不可逆或很难收拾**的动作（别的照旧放行，不给用户找麻烦）：
 *   付款/转账 · 删除/清空 · 改权限/安全设置 · 保存/提交业务单据 · 退出/关闭系统。
 *
 * 设计约束（别改坏）：
 *   · **纯函数**：不碰引擎、不读设置、不做 IO —— 所以能单测，也才能被 core / agent / 插件三处共用。
 *   · **只看「点哪里、按什么键」，不看「打了什么字」**：在搜索框里打「保存」两个字不是保存动作，
 *     拿 `args.text` 判会把正常输入全拦下来。
 *   · **不自己问人**：core 只回 `NEEDS_APPROVAL` 与 `approval` 字段；问话是宿主的事（DSH / 界面）。
 *   · 判据宁可窄：误拦一次正常动作 = 用户学会关掉这个开关，那比不装还糟。
 */

const KEY_SAVE = /^(save)$/i;
const KEY_SUBMIT = /^(enter|return)$/i;

/** 风险类目：顺序即优先级（付款 > 删除 > 安全 > 保存提交 > 退出）。 */
export const APPROVAL_KINDS = Object.freeze({
  payment: { label: '付款/转账', irreversible: true, patterns: [/付款|支付|转账|打款|放款|退款|结算|收款/i, /\b(?:pay|payment|transfer|refund|payout|settle)\b/i] },
  delete: { label: '删除/清空', irreversible: true, patterns: [/删除|移除|清空|作废|销毁|清除全部/i, /\b(?:delete|remove|erase|purge|clear\s+all)\b/i] },
  security: { label: '改权限/安全设置', irreversible: true, patterns: [/权限|授权管理|安全设置|安全策略|管理员密码|修改密码|角色分配/i, /\b(?:permission|security|admin\s+password)\b/i] },
  submit: { label: '保存/提交业务单据', irreversible: false, patterns: [/保存|提交|审核|过账|记账|发布|确认入库|确认出库|保存并/i, /\b(?:save|submit|commit|post|publish)\b/i] },
  exit: { label: '退出/关闭系统', irreversible: false, patterns: [/退出系统|退出登录|退出程序|关闭系统|注销/i, /\b(?:exit|quit|log\s*out|shut\s*down)\b/i] },
});

/**
 * 只有这些动作可能触发审批（读动作、等待、切前台都不碰数据）。
 * 2026-12-14 加 `performaction`：按名字执行一个 element pattern（invoke / toggle / select）
 * 与点它效果相同 —— 叫「保存」的按钮不会因为它走的是 InvokePattern 就不算保存。
 * 它的目标名字由 core 按 id 读出来补进 `args.name` 再判；`listActions` 只读，不在名单里。
 */
const MUTATING_ACTIONS = new Set(['click', 'grid', 'pick', 'key', 'close', 'drag', 'type', 'launch', 'performaction']);

const LABEL_FIELDS = ['name', 'ocr', 'query', 'title', 'windowTitle', 'target', 'returnText'];

/** 收集「这次要点的东西叫什么」——只取目标标签字段，不含 text/value。 */
function labelsOf(args) {
  const parts = [];
  for (const field of LABEL_FIELDS) {
    const value = args?.[field];
    if (typeof value === 'string' && value.trim()) parts.push(value.trim());
    if (typeof value === 'number') parts.push(String(value));
  }
  return parts;
}

/** 按键组合 → 语义（ctrl+s 保存、ctrl+enter 提交、alt+f4 关闭）。 */
function keysOf(args) {
  const keys = Array.isArray(args?.keys) ? args.keys.map((k) => String(k).toLowerCase()) : [];
  if (!keys.length) return { save: false, submit: false, close: false };
  const has = (k) => keys.includes(k);
  const ctrl = has('ctrl') || has('control');
  return {
    save: ctrl && keys.some((k) => k === 's' || KEY_SAVE.test(k)),
    submit: ctrl && keys.some((k) => KEY_SUBMIT.test(k)),
    close: has('alt') && has('f4'),
  };
}

/**
 * 判一次动作的风险。
 *
 * @param {{action?: string, args?: object}} input
 * @returns {{needsApproval: boolean, kind: string|null, label: string, reason: string, irreversible: boolean, evidences: string[]}}
 */
export function classifyAction({ action, args } = {}) {
  const act = String(action ?? '').toLowerCase();
  const safe = { needsApproval: false, kind: null, label: '', reason: '', irreversible: false, evidences: [] };
  if (!MUTATING_ACTIONS.has(act)) return safe;

  const labels = labelsOf(args ?? {});
  const haystack = labels.join(' ');
  const keys = keysOf(args ?? {});

  // 按键直通：ctrl+s / ctrl+enter / alt+f4 是最常见的「没点按钮也把单据存了」
  if (keys.save) return { ...safe, needsApproval: true, kind: 'submit', label: APPROVAL_KINDS.submit.label, irreversible: false, reason: '按了 Ctrl+S（保存）', evidences: ['keys=ctrl+s'] };
  if (keys.submit) return { ...safe, needsApproval: true, kind: 'submit', label: APPROVAL_KINDS.submit.label, irreversible: false, reason: '按了 Ctrl+Enter（提交）', evidences: ['keys=ctrl+enter'] };
  if (keys.close) return { ...safe, needsApproval: true, kind: 'exit', label: APPROVAL_KINDS.exit.label, irreversible: false, reason: '按了 Alt+F4（关窗口，可能有未保存内容）', evidences: ['keys=alt+f4'] };

  if (!haystack) return safe;
  for (const [kind, spec] of Object.entries(APPROVAL_KINDS)) {
    for (const pattern of spec.patterns) {
      const match = pattern.exec(haystack);
      if (!match) continue;
      return {
        needsApproval: true,
        kind,
        label: spec.label,
        irreversible: spec.irreversible,
        reason: `目标里出现「${match[0]}」——这类动作${spec.irreversible ? '不可逆' : '会改业务数据'}`,
        evidences: labels.filter((label) => pattern.test(label)).slice(0, 2),
      };
    }
  }
  return safe;
}

/** 命中审批时给模型的回执：说清「没执行、为什么、下一步该找谁」。 */
export function approvalText(policy) {
  return [
    `NEEDS_APPROVAL · 审批层拦下了一个「${policy.label}」动作，**没有执行**（屏幕一点没动）。`,
    `原因：${policy.reason}${policy.irreversible ? ' · 不可逆' : ''}`,
    '下一步：把这句话原样转给用户，等他明确说「做」再重试同一个动作；不要自己找别的路子绕过去（改坐标、换通道、用 flow 拼）——那正是这层要防的。',
    '（用户若已在设置里关掉 approvals，重试即可直接执行。）',
  ].join('\n');
}

/* --------------------------------------------------------- browser 通道 */

/**
 * 网页通道的等价判据（0.24.0）：在网页上点「保存」「删除」「付款」和桌面里点同一个按钮是一回事。
 *
 * 与 `classifyAction` 的两处差别，都不是放宽，是**换标签来源**：
 *   · `click` / `hover` 的目标是**可见文字**（`args.text`）或 CSS（`args.selector`）—— 映射成 `name` / `query`；
 *   · `type` 的 `args.text` 是**要打进去的内容**，不是「点哪儿」—— 所以刻意不映射（在搜索框里打「保存」不是保存）。
 * `keys`（Ctrl+S / Ctrl+Enter / Alt+F4）沿用按键直通，网页表单里同样会把单子存掉。
 * `eval` 不看：它是读 DOM 的通道，写动作仍应走 click / type / keys（要拦就把套跑死了）。
 */
const BROWSER_LABEL_ACTIONS = new Set(['click', 'hover']);
const BROWSER_MUTATING_ACTIONS = new Set(['click', 'hover', 'type', 'keys', 'close']);

export function classifyBrowserAction({ action, args } = {}) {
  const act = String(action ?? '').toLowerCase();
  const safe = { needsApproval: false, kind: null, label: '', reason: '', irreversible: false, evidences: [] };
  if (!BROWSER_MUTATING_ACTIONS.has(act)) return safe;

  const mapped = { ...(args ?? {}) };
  if (BROWSER_LABEL_ACTIONS.has(act)) {
    if (!mapped.name && typeof mapped.text === 'string') mapped.name = mapped.text;
    if (!mapped.query && typeof mapped.selector === 'string') mapped.query = mapped.selector;
  }
  const policy = classifyAction({ action: act === 'keys' ? 'key' : act, args: mapped });
  if (policy.needsApproval && BROWSER_LABEL_ACTIONS.has(act)) {
    policy.reason = `${policy.reason}（网页上点的）`;
  }
  return policy;
}

/* --------------------------------------------------------- MCP / ERP 工具 */

/**
 * MCP 工具名的「读 / 写」判定（0.23.0 · D，ERP 接入用）。
 *
 * 为什么按名字判：MCP 协议没有「这个工具会不会改数据」的字段，只能从名字与描述推断。
 * 判错两个方向的代价不对称 —— **把写判成读** = 单据被悄悄改了；**把读判成写** = 只少用一个工具。
 * 所以：认得出是读的才算读，**其余一律按写**（写工具在只读 server 上直接被滤掉，模型看不到）。
 */
const MCP_READ_RE = /^(query|count|view|list|get|describe|search|metadata|help|schema|read|export|download|report|stat|calc|lookup)/i;
const MCP_WRITE_RE = /(save|submit|audit|unaudit|delete|remove|update|insert|push|execute|operate|cancel|disable|enable|approve|forbid|modify|create|import|upload|write|assign|close|reject|revoke|reset)/i;

/** MCP 工具 → `{kind:'read'|'write', needsApproval, label, reason}`。纯函数。 */
export function classifyMcpTool({ server, tool, readOnlyHint } = {}) {
  const name = String(tool ?? '');
  // 0.76.0：server 自己声明了只读（MCP `annotations.readOnlyHint`）就照它 —— 自定义连接器的操作名是人起的，
  // 按名字正则猜会把 `price_lookup` 当写、把 `get_or_create` 当读，猜错两边都危险。
  const hinted = typeof readOnlyHint === 'boolean' ? readOnlyHint : null;
  const kind = hinted === true
    ? 'read'
    : hinted === false
      ? 'write'
      : MCP_WRITE_RE.test(name) ? 'write' : MCP_READ_RE.test(name) ? 'read' : 'write';
  return {
    kind,
    needsApproval: kind === 'write',
    server: String(server ?? ''),
    tool: name,
    label: kind === 'write' ? 'ERP 写操作' : 'ERP 查询',
    reason: kind === 'write' ? `工具 ${server ?? ''}/${name} 按写操作对待（会改 ERP 数据）` : `工具 ${server ?? ''}/${name} 是查询`,
  };
}

/* ------------------------------------------------------- 只读判定（唯一真源）
   gate 的 classifyCall（这一步会不会改东西）与 effect-ledger 的 detectRead
   （这条回执算不算读回）共用这一份表与判定。以前两边各写一份、靠注释同步，
   改一处就漂一处（正向设计复审 F2 · 只读表并表）。
   ------------------------------------------------------- */

/** act 里只读的动作（其余按会改算 —— 新增动作默认被拦，宁可有人来补这张表）。 */
export const ACT_READ_ACTIONS = new Set([
  'find', 'elementvalue', 'element_value', 'element_at', 'elementat', 'listactions', 'list_actions',
  'msaa', 'status', 'listwindows', 'list_windows', 'wait', 'arm', 'learn', 'scroll',
]);

/** browser 里只读的动作（eval 按 policy 的口径也算读：写动作该走 click / type / keys）。 */
export const BROWSER_READ_ACTIONS = new Set(['query', 'snapshot', 'read', 'wait', 'shot', 'eval', 'tabs', 'use', 'status', 'network', 'console', 'open', 'attach']);

/** file 里只读的动作。 */
export const FILE_READ_ACTIONS = new Set(['read', 'list', 'open', 'glob', 'grep']);

/** 联网读：是读，但通常不能证明 ERP 对象状态（effect-ledger 只记、不确认）。 */
export const WEB_READ_TOOLS = new Set(['web_fetch', 'web_search']);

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

/**
 * 一次工具调用的只读性质（纯函数）：mutating 供 gate 判「会不会改」，
 * read/kind/confirmable 供 effect-ledger 判「算不算读回」；why 只进日志与测试。
 */
export function classifyToolRead(call = {}) {
  const tool = String(call.tool ?? '').toLowerCase();
  const action = String(call.action ?? '').toLowerCase();
  const args = call.args && typeof call.args === 'object' ? call.args : {};
  const out = (mutating, read, kind, why, confirmable = true) => ({ mutating, read, kind, confirmable, why });

  // MCP / ERP：和审批层同一套名字判据（认得出是查询才算读，其余按写）。
  if (tool.startsWith('mcp__')) {
    const rest = tool.slice(5);
    const sep = rest.indexOf('__');
    const parsed = sep < 0 ? { server: '', tool: rest } : { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
    const read = classifyMcpTool(parsed).kind === 'read';
    return out(!read, read, 'mcp', `${parsed.server}/${parsed.tool}：${read ? '查询' : '写操作'}`);
  }

  if (tool === 'see') return out(false, true, 'see', '看屏');
  if (tool === 'act' || tool === 'browser' || tool === 'file') {
    const table = tool === 'act' ? ACT_READ_ACTIONS : tool === 'browser' ? BROWSER_READ_ACTIONS : FILE_READ_ACTIONS;
    // act.grid 不带 text 是读表格；带 text 才是写字段。
    const read = table.has(action) || (tool === 'act' && action === 'grid' && !Object.prototype.hasOwnProperty.call(args, 'text'));
    const doing = tool === 'browser' ? '会动页面' : tool === 'file' ? '会写盘' : '会点/打字';
    return out(!read, read, tool, `${tool}.${action || '(没给 action)'} ${read ? '只读' : doing}`);
  }
  if (tool === 'shell') {
    const read = looksReadOnlyCommand(args.command ?? args.cmd);
    return out(!read, read, 'shell', read ? '命令按只读对待' : '命令会改这台机器（或认不出是不是只读）');
  }
  // 联网读是读，但通常不能证明 ERP 对象状态（只记、不确认）。
  if (WEB_READ_TOOLS.has(tool)) return out(false, true, 'web', `${tool} 联网只读`, false);
  // 代码能写盘、能起进程 —— 没有可判的依据，按会改算（方案里「纯算 Python 放行」不可判定）。
  if (tool === 'run_python') return out(true, false, 'other', 'Python 能读写本机，按会改对待');
  if (tool === 'schedule') {
    const read = action === 'list' || action === '';
    return out(!read, false, 'other', read ? 'schedule.list 只读' : `schedule.${action} 会留下按时间自动跑的活`);
  }
  // 例程（D6）：run 是照着录好的路径点屏幕（空跑除外）；note 会写 scene.md；list 只读。
  if (tool === 'routine') {
    const read = action === 'list' || args.dryRun === true;
    return out(!read, false, 'other', read ? `routine.${action || '(没给 action)'} 不动桌面` : `routine.${action} 会照着录好的路径动桌面`);
  }
  // 提问、计划、清单、取技能正文等：都不碰这台机器。
  return out(false, false, 'other', `${tool || '(空工具)'} 不碰数据`);
}

/* ------------------------------------------------- 本机工具的审批危险分类
   shell / run_python / file edit / schedule 的「要不要先问人」以前写在
   `agent\tools.mjs` 的 `approvalGuard`；与 act/browser 的 policy 判据两份维护。
   现在都归这里：宿主派发前（approval-gate）与工具层（tools.mjs）都读这一份。
   ------------------------------------------------- */

/** 压成一行并截断（审批卡面 / 摘要共用；工具层的 `oneLine` 也从这里取）。 */
export const oneLine = (text, limit = 160) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
};

/**
 * 命令里「点名要删东西」的样子（2.8.0）。
 *
 * 只做**文字点名**，不做拦截：拦下来会让「清一下临时目录」这种正常活也走不通；
 * 人看见「要删东西」自己决定点不点。判据宁可多报一句，不可漏报。
 */
const SHELL_DESTRUCTIVE = [
  { re: /\b(remove-item|rmdir|rd|del|erase)\b/i, what: '删文件或目录' },
  { re: /(^|[\s;&|])rm\s/i, what: '删文件' },
  { re: /\bgit\s+clean\b/i, what: 'git clean：删掉未跟踪的文件' },
  { re: /\bgit\s+reset\s+--hard\b/i, what: 'git reset --hard：丢掉没提交的改动' },
  { re: /\bgit\s+checkout\s+--\s/i, what: 'git checkout --：用上一版覆盖工作区' },
  { re: /\bgit\s+(branch\s+-D|push\s+.*--force|push\s+-f)\b/i, what: '强推 / 强删分支：远端历史会被改写' },
  { re: /\bstop-process\b|\btaskkill\b/i, what: '结束进程' },
  { re: /\bdrop\s+(table|database)\b/i, what: '删数据库对象' },
  { re: /\bformat-volume\b|\bformat\s+[a-z]:/i, what: '格式化磁盘' },
];

/** 命令命中了哪几条「删东西」的样子（返回 [what] 列表）。 */
export function shellDestructiveHits(command) {
  const text = String(command || '');
  if (!text) return [];
  return SHELL_DESTRUCTIVE.filter((item) => item.re.test(text)).map((item) => item.what);
}

/**
 * 本机工具的审批卡判据（0.61.0 起在 tools.mjs，F2 起归 policy）。
 *
 * 返回 null 表示不用问；返回的对象直接喂 `approvalText()` 与 needsApproval。
 * act / browser 走 classifyAction / classifyBrowserAction，MCP 写走 classifyMcpTool。
 *
 * @param {string} tool  shell / run_python / file / schedule
 * @param {string} action
 * @param {object} args
 */
export function classifyLocalToolApproval(tool, action, args = {}) {
  if (tool === 'shell') {
    const hits = shellDestructiveHits(args.command ?? args.cmd);
    if (hits.length) {
      return {
        kind: 'shell',
        label: '跑本机命令（要删东西）',
        reason: `这条命令里有「${hits.join('」「')}」：跑下去那部分内容就没了 —— 删掉的文件不在回收站，也没有留底。`
          + '先看清命令里的路径是哪一个，再决定点不点。',
        irreversible: true,
        args: { command: oneLine(args.command ?? args.cmd, 200), cwd: oneLine(args.cwd, 100) },
      };
    }
    return {
      kind: 'shell',
      label: '跑本机命令',
      reason: '这条命令会在这台电脑上执行，可能改文件、改设置或启动别的程序。',
      irreversible: false,
      args: { command: oneLine(args.command ?? args.cmd, 200), cwd: oneLine(args.cwd, 100) },
    };
  }
  if (tool === 'run_python') {
    return {
      kind: 'process',
      label: '跑 Python 代码',
      reason: '这段代码会在这台电脑上执行，可能读写文件或调用别的程序。',
      irreversible: false,
      args: { code: oneLine(args.code ?? args.script, 200), cwd: oneLine(args.cwd, 100) },
    };
  }
  if (tool === 'file' && action === 'edit') {
    return {
      kind: 'file-write',
      label: '改文件',
      reason: `会直接改「${oneLine(args.path, 120)}」里的一段内容。改之前这个文件会先留一份底（file restore 能退回来）。`,
      irreversible: false,
      args: { path: oneLine(args.path, 120), old_string: '（原文）', new_string: '（新文）' },
    };
  }
  // 定时任务（0.71.0）：建 / 删 / 立刻补跑都会在这台机器上留下按时间自动动手的活 —— 比跑一条命令更该先让人点头。
  if (tool === 'schedule' && ['add', 'remove', 'run'].includes(action)) {
    const when = oneLine(args.daily ?? (args.every ? `每 ${args.every}` : '(没给节奏)'), 24);
    const what = oneLine(args.task || args.routine, 80);
    return {
      kind: 'process',
      label: action === 'add' ? '建定时任务' : action === 'remove' ? '删定时任务' : '立刻补跑定时任务',
      reason: action === 'add'
        ? `会在 Windows 计划任务里加一条：${when} 跑「${what}」—— 以后到点它自己动手，不用你在旁边。`
        : action === 'remove'
          ? `会删掉定时任务「${oneLine(args.name, 60)}」的计划任务、登记和续跑进度（不可撤回）。`
          : `会立刻起一次定时任务「${oneLine(args.name, 60)}」：后台真跑，会动桌面（不等它跑完）。`,
      irreversible: action === 'remove',
      args: { action, name: oneLine(args.name, 60), cadence: when, task: what },
    };
  }
  return null;
}

const SAFE_APPROVAL = Object.freeze({ needsApproval: false, kind: null, label: '', reason: '', irreversible: false, evidences: [] });

/**
 * 一次工具调用在「人点头之前」的统一危险判据（approval-gate 的 classifyForTool 与
 * tools.mjs 的审批卡共用）。act / browser / MCP / 本机工具都从这里出；读动作返回 safe。
 *
 * @param {{tool?:string, action?:string, args?:object}} call
 */
export function classifyToolApproval({ tool, action, args } = {}) {
  const name = String(tool ?? '').toLowerCase();
  const act = String(action ?? '').toLowerCase();
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'act') return classifyAction({ action: act, args: a });
  if (name === 'browser') return classifyBrowserAction({ action: act, args: a });
  if (name.startsWith('mcp__')) {
    const rest = name.slice(5);
    const sep = rest.indexOf('__');
    const parsed = sep < 0 ? { server: '', tool: rest } : { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
    const cls = classifyMcpTool(parsed);
    if (!cls.needsApproval) return SAFE_APPROVAL;
    return {
      ...SAFE_APPROVAL,
      needsApproval: true,
      kind: 'erp-write',
      label: '改 ERP 数据',
      reason: cls.reason || `${parsed.server} 的 ${parsed.tool} 会写数据`,
      evidences: [`mcp:${parsed.server}/${parsed.tool}`],
    };
  }
  const guard = classifyLocalToolApproval(name, act, a);
  if (!guard) return SAFE_APPROVAL;
  return {
    ...SAFE_APPROVAL,
    needsApproval: true,
    kind: guard.kind,
    label: guard.label,
    reason: guard.reason,
    irreversible: guard.irreversible === true,
    args: guard.args,
  };
}

/**
 * 模型给的参数里不许出现 `approved` —— 否则它自己写个 approved:true 就把审批层绕过去了。
 * agent 层在交给 core 之前调它删掉（宿主要放行时走的是另一条路：直接调 core 并带 approved）。
 */
export function stripModelApproval(args) {
  if (!args || typeof args !== 'object') return args;
  if (!('approved' in args) && !('approval' in args)) return args;
  const copy = { ...args };
  delete copy.approved;
  delete copy.approval;
  return copy;
}
