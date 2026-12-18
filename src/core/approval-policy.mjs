/**
 * approval-policy.mjs —— 非交互（没有人在键盘前）时的审批处置（0.62.1）。
 *
 * 为什么单独一份：这是「fail-open 变 fail-closed」那条修复的唯一判据。放 cli.mjs 里测不到，
 * 而它恰恰是最不该靠人肉复盘的一段 —— 所以做成纯函数，台架直接钉；界面 / 插件以后要用同一份口径。
 *
 * 三态：
 *   · `deny`（默认）  —— 一律拒绝，写操作一次都不做。要的就是「没人看着就别改东西」。
 *   · `allow`         —— 一律放行（给「我就是要让脚本自己跑完」的批处理）。
 *   · `allow:<kind,…>` —— 只放行这几类。
 *
 * kind 的取值来自两处（别自己另编一套）：
 *   · `src\core\policy.mjs` 的 APPROVAL_KINDS：payment / delete / security / submit / exit
 *   · `src\agent\tools.mjs` 的 approvalGuard：shell / process / file-write（+ MCP 写的 erp-write）
 *
 * 历史（改之前先读）：0.62.1 之前非 TTY 时 CLI **连审批层都不装** —— 人明明写了 `--ask`，
 * 代码却静默降级成全放行。实测 `$null | SeeAct.exe run --ask --file 任务.txt` 把 shell 命令执行了。
 * fail-open 比 fail-closed 危险得多：人以为有闸门，其实闸门根本没装。
 */

/** 全部可白名单的 kind（顺序 = 从重到轻，也用于帮助文本与报错文案）。 */
export const APPROVE_KINDS = Object.freeze([
  'payment', 'delete', 'security', 'submit', 'exit',
  'shell', 'process', 'file-write', 'erp-write',
]);

const SEPARATOR = /[,\s;，；]+/;

/**
 * 解析 `--approve-policy` 的取值。
 *
 * @param {unknown} raw 命令行原值（字符串；`--approve-policy` 不带值时是 `true`）
 * @returns {{mode:'deny'|'allow'|'allow-list', kinds:Set<string>|null, text:string, invalid?:string}}
 */
export function resolveApprovePolicy(raw) {
  const text = typeof raw === 'string' ? raw.trim() : raw === true ? 'allow' : '';
  if (!text) return { mode: 'deny', kinds: new Set(), text: 'deny' };
  if (/^deny$/i.test(text)) return { mode: 'deny', kinds: new Set(), text: 'deny' };
  if (/^allow$/i.test(text)) return { mode: 'allow', kinds: null, text: 'allow' };
  const match = /^allow\s*:\s*(.+)$/i.exec(text);
  if (!match) {
    // 认不出的口径不许悄悄退回 deny —— 那会让人以为自己配了白名单。调用方负责把它说出来。
    return { mode: 'deny', kinds: new Set(), text: 'deny', invalid: text };
  }
  const kinds = new Set(match[1].split(SEPARATOR).map((item) => item.trim().toLowerCase()).filter(Boolean));
  if (!kinds.size) return { mode: 'deny', kinds: new Set(), text: 'deny', invalid: text };
  return { mode: 'allow-list', kinds, text: `allow:${[...kinds].join(',')}` };
}

/**
 * 一个要审批的动作在非交互时的处置。
 *
 * @param {ReturnType<typeof resolveApprovePolicy>} policy
 * @param {{name?:string, approval?:{kind?:string, label?:string, reason?:string}}} pending runAgent 交回来的那一笔
 * @returns {{allowed:boolean, why:string}}
 */
export function decideApproval(policy, pending) {
  const approval = pending?.approval ?? {};
  const kind = String(approval.kind ?? '').toLowerCase();
  const label = approval.label || kind || pending?.name || '写操作';
  if (policy?.mode === 'allow') {
    return { allowed: true, why: `没有人放行，按 --approve-policy allow 自动执行（${label}）` };
  }
  if (!policy || policy.mode !== 'allow-list') {
    return { allowed: false, why: `没有人放行，按默认策略 deny 拒绝（${label}）` };
  }
  const tool = String(pending?.name ?? '').toLowerCase();
  const hit = policy.kinds.has(kind) || policy.kinds.has(tool);
  return {
    allowed: hit,
    why: hit
      ? `没有人放行，按 --approve-policy ${policy.text} 自动执行（${label} · kind=${kind || '?'}）`
      : `没有人放行，--approve-policy ${policy.text} 里没有 ${kind || '?'} 这一类，拒绝（${label}）`,
  };
}

/** 拒绝时回给模型的那句话（一处口径，别在 CLI 里另拼）。 */
export function denyReceipt(why) {
  return `这一步没有人放行（这一轮没有人在键盘前，按策略拒绝了），**没有执行**。别重试同一个调用：换一条不需要写操作的路，或者把要做的事说清楚、让人自己来点。拒绝口径：${why}`;
}
