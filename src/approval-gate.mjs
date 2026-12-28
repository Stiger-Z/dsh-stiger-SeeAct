/**
 * approval-gate.mjs — 一次工具调用在「人点头之前不许派发」的那层皮（0.36.0）。
 *
 * 两处接住：
 *   · **派发前**（插件自己判）：插件设置里 `approvals` 开着 + `core\policy.mjs` 说这步不可逆 → 先弹卡，
 *     批了才带着 `approved:true` 去派发（引擎那边就不会再拦第二次）。这一条兜住「引擎是别处起的、
 *     它自己没开审批」那种情形 —— 引擎在谁进程里、开没开审批，不该由用户去记。
 *   · **派发后**（引擎自己判）：引擎回的 `NEEDS_APPROVAL` 也接住，用它给的 `approval` 元数据弹卡；
 *     批了才**重放同一个调用**（带 `approved:true`）。这一条兜住「引擎开着审批、插件没开」的情形。
 *
 * 安全那条线（别改坏）：**模型传进来的 `approved` / `approval` 一律剥掉**（`core\policy.mjs:stripModelApproval`）。
 * 模型看得见自己的参数 —— 只要它能自己写 `approved:true`，这张卡就形同虚设：**只有人能批**。
 *
 * 结局五种，回执各不相同（模型要能照着走，不猜）：
 *   allow      → 照常执行（派发前批的）／重放一次（派发后批的）；
 *   deny       → `APPROVAL_DENIED`：没执行，**别换姿势重试**；
 *   timeout    → `APPROVAL_TIMEOUT`：卡弹了没人点，没执行；重试会再弹一次卡；
 *   cancelled  → `APPROVAL_CANCELLED`：等卡时插件停了，没执行；
 *   no-client  → 界面没开：**派发前**拒单 `APPROVAL_UNAVAILABLE`（没人能接卡就不许动，不让共享引擎替人放行）；
 *                **派发后**（引擎已经拦下）原样把引擎的话交回，不挂人、不重放。
 */
import { classifyToolApproval, stripModelApproval } from './core/policy.mjs';

/**
 * 按工具选分类器（F2 起委托 `core\policy.mjs` 的统一判据：act / browser / MCP / 本机工具一份表）。
 *
 * @param {string} tool  act / browser / see / shell / run_python / file / schedule / mcp__…
 * @param {object} args  已经剥过 `approved` 的参数
 */
export function classifyForTool(tool, args) {
  const action = String(args?.action ?? '').toLowerCase();
  return classifyToolApproval({ tool, action, args });
}

/** 取「这步要动的东西叫什么」——只认目标字段，不认 `type` 的打字内容。 */
function targetOf(tool, args) {
  const source = args !== null && typeof args === 'object' ? args : {};
  const fields = tool === 'browser' ? ['text', 'selector', 'name'] : ['name', 'query', 'ocr', 'title', 'windowTitle'];
  for (const field of fields) {
    const value = source[field];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 60);
    if (typeof value === 'number') return String(value);
  }
  return '';
}

/** 卡片标题：一句话说清「要动哪儿」，别让人读参数。 */
export function describeTitle(tool, action, args) {
  const target = targetOf(tool, args);
  const quoted = target ? `「${target}」` : '';
  switch (String(action ?? '').toLowerCase()) {
    case 'click':
    case 'hover':
      return `${String(action).toLowerCase() === 'hover' ? '悬停' : '点击'}${quoted}`;
    case 'type':
      return quoted ? `在${quoted}里打字` : '往输入框里打字';
    case 'key': {
      const keys = Array.isArray(args?.keys) ? args.keys.map((k) => String(k)).join('+') : '';
      return keys ? `按 ${keys}` : '按键';
    }
    case 'close':
      return quoted ? `关掉窗口${quoted}` : '关掉窗口';
    case 'drag':
      return quoted ? `把${quoted}拖到别处` : '拖拽';
    case 'launch':
      return `启动 ${String(args?.target ?? '').trim() || '程序'}`;
    case 'steps':
      return '连着做几步动作';
    case 'flow':
      return '连着做几步动作';
    default:
      return quoted ? `${tool} · ${quoted}` : `${tool}${action ? ` · ${action}` : ''}`;
  }
}

/** 卡片正文：目标 / 风险 / 原因（人扫一眼就能决定）。 */
export function describeLines(tool, action, args, policy) {
  const lines = [`动作：${tool}${action ? `.${action}` : ''}`];
  const target = targetOf(tool, args);
  if (target) lines.push(`目标：${target}`);
  if (policy?.label) lines.push(`风险：${policy.label}${policy.irreversible ? '（不可逆）' : ''}`);
  if (policy?.reason) lines.push(`原因：${policy.reason}`);
  return lines;
}

/** 引擎拦下时带回的 `approval` 元数据 → 同一种 policy 形态。 */
function policyFromOutput(output) {
  const meta = output !== null && typeof output === 'object' ? output?.meta : null;
  if (!meta || typeof meta !== 'object') return null;
  if (meta.error !== 'NEEDS_APPROVAL' && meta.code !== 'NEEDS_APPROVAL') return null;
  const approval = meta.approval !== null && typeof meta.approval === 'object' ? meta.approval : {};
  return {
    needsApproval: true,
    kind: typeof approval.kind === 'string' ? approval.kind : null,
    label: typeof approval.label === 'string' && approval.label ? approval.label : '不可逆动作',
    reason: typeof approval.reason === 'string' ? approval.reason : '',
    irreversible: approval.irreversible === true,
    evidences: Array.isArray(approval.evidences) ? approval.evidences : [],
    text: typeof output?.text === 'string' ? output.text : '',
  };
}

function deniedOutput(policy) {
  return {
    text: [
      `APPROVAL_DENIED · 人在卡片上点了「拒绝」，这一步**没有执行**（屏幕一点没动）。`,
      `被拦下的是「${policy.label}」动作${policy.reason ? `：${policy.reason}` : ''}`,
      '别换路子重试（改坐标 / 换通道 / 用 flow 拼 / 改控件名绕判据）——那正是这张卡在防的。要么问人要不要换个做法，要么就停在这儿。',
    ].join('\n'),
    meta: { ok: false, code: 'APPROVAL_DENIED', approval: { kind: policy.kind, label: policy.label, irreversible: policy.irreversible } },
  };
}

function timeoutOutput(policy, waitSec) {
  return {
    text: [
      `APPROVAL_TIMEOUT · 审批卡弹出来了，但 ${waitSec} 秒内没人点，这一步**没有执行**（屏幕一点没动）。`,
      `等着被批的是「${policy.label}」动作${policy.reason ? `：${policy.reason}` : ''}`,
      '下一步：告诉用户「这步在等你点允许」。重试同一个调用会**再弹一次卡**；他要是嫌每次都要点，可以让他在插件设置里把「审批层」关掉。不要自己绕过去。',
    ].join('\n'),
    meta: { ok: false, code: 'APPROVAL_TIMEOUT', approval: { kind: policy.kind, label: policy.label, irreversible: policy.irreversible } },
  };
}

function cancelledOutput(policy) {
  return {
    text: [
      `APPROVAL_CANCELLED · 插件在等人点头的时候停了（会话关闭 / 插件禁用），这一步**没有执行**。`,
      `被挂住的是「${policy.label}」动作${policy.reason ? `：${policy.reason}` : ''}`,
      '要接着做就重新调一次这个动作（会再弹卡）。',
    ].join('\n'),
    meta: { ok: false, code: 'APPROVAL_CANCELLED', approval: { kind: policy.kind, label: policy.label, irreversible: policy.irreversible } },
  };
}

function unavailableOutput(policy) {
  return {
    text: [
      `APPROVAL_UNAVAILABLE · 审批层开着，但此刻没有界面能接这张卡（DSH 页面没连上 / 没开），这一步**没有执行**（屏幕一点没动）。`,
      `被拦下的是「${policy.label}」动作${policy.reason ? `：${policy.reason}` : ''}`,
      '下一步：告诉用户「这步在等审批界面」——请打开或刷新 DSH 页面，或在插件设置里关掉审批层；重试同一个调用会再试着弹卡。不要自己绕过去。',
    ].join('\n'),
    meta: { ok: false, code: 'APPROVAL_UNAVAILABLE', approval: { kind: policy.kind, label: policy.label, irreversible: policy.irreversible } },
  };
}

/**
 * 把一条工具定义包上「审批卡」。
 *
 * 没有 desk（宿主没有 webServer / 台架直测）时原样返回 —— 行为与 0.35.x 完全一致。
 *
 * @param {object} definition  `{ name, execute, ... }`（`buildClientToolDefinitions` 那一份）
 * @param {object} options
 * @param {object} [options.desk]      `createApprovalDesk()` 的产物
 * @param {object} [options.settings]  core 设置（每次执行时读 `approvals`，所以设置页改完即时生效）
 * @param {(line: string) => void} [options.log]
 */
export function withApprovalCard(definition, { desk = null, settings = {}, log = () => {} } = {}) {
  if (!definition || typeof definition.execute !== 'function') return definition;
  if (!desk || typeof desk.ask !== 'function') return definition;

  const tool = String(definition.name ?? '');
  const original = definition.execute;
  /** 等人点卡的耐心（毫秒）→ 回执里的秒数，与数据面同一个数。 */
  const waitSec = Math.round((Number(desk.waitMs) || 0) / 1000) || 40;

  /** 弹一张卡并等结局。 */
  function ask({ args, action, policy, source }) {
    const asked = desk.ask({
      tool,
      action,
      title: describeTitle(tool, action, args),
      lines: describeLines(tool, action, args, policy),
      kind: policy.kind,
      reason: policy.reason,
      irreversible: policy.irreversible,
      source,
    });
    return asked.outcome;
  }

  return {
    ...definition,
    async execute(args, exec) {
      // 先剥模型的 approved（永远），再决定要不要问人。**必须拷一份**：下面要往上写 approved:true。
      const clean = stripModelApproval({ ...(args !== null && typeof args === 'object' ? args : {}) });
      const action = String(clean.action ?? '').toLowerCase();

      // ① 派发前：插件设置开着就自己判（引擎开没开都算）
      if (settings?.approvals === true) {
        const policy = classifyForTool(tool, clean);
        if (policy.needsApproval) {
          const outcome = await ask({ args: clean, action, policy, source: 'host' });
          if (outcome === 'deny') return deniedOutput(policy);
          if (outcome === 'timeout') return timeoutOutput(policy, waitSec);
          if (outcome === 'cancelled') return cancelledOutput(policy);
          if (outcome === 'allow') clean.approved = true;
          // 'no-client'：界面没开 → **不许往下走**。共享引擎可能没开审批，放下去就等于没人批直接执行。
          if (outcome === 'no-client') return unavailableOutput(policy);
        }
      }

      const output = await original.call(definition, clean, exec);

      // ② 派发后：引擎自己拦下了
      const policy = policyFromOutput(output);
      if (!policy) return output;

      const outcome = await ask({ args: clean, action, policy, source: 'engine' });
      if (outcome === 'allow') {
        clean.approved = true;
        log(`审批卡：人点了「允许」—— 重放 ${tool}${action ? `.${action}` : ''}`);
        return original.call(definition, clean, exec);
      }
      if (outcome === 'deny') return deniedOutput(policy);
      if (outcome === 'timeout') return timeoutOutput(policy, waitSec);
      if (outcome === 'cancelled') return cancelledOutput(policy);
      // 'no-client'：引擎已经拦下、动作没执行，把原话交回（模型照旧在对话里问人）
      return output;
    },
  };
}
