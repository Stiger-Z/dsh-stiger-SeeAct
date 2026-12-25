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
