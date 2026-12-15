/**
 * permission.mjs —— 会话级操作权限三档的**判定**（2026-12-03）。
 *
 * 它在调用链里的位置：`tools.mjs` 的 `run()` 里排在「授权闸 / 人侧总闸」之后、
 * 「两道门（ask / plan）」之前 —— 权限比「还有问题没答」更根本：这档根本不许做的事，
 * 连追问都不该发生。判定只读不写；拒绝时回一堆结构化字段（`code` / `permission`），
 * 界面与模型看到的是同一段中文说明。
 *
 * 与既有三层的关系（别让它们互相抢活）：
 *   · `core\policy.mjs` 五类风险 —— 「这一步危不危险」，是**审批卡**的判据；
 *   · `agent\gate.mjs` 两道门 —— 「人问过没有 / 计划交了没有」；
 *   · `settings.approvals` 审批层 —— 「这一步要不要先问人」；
 *   · 本文件 —— 「**这条会话允许到哪一档**」。它只会更严：过了这一层，后面该拦的照拦。
 *
 * 三档（2026-12-03 定稿）：`read` 只让看；`full` 现状；`auto` 全放开但每个会改东西的调用先审一次。
 * **没有「工作区内修改」**：见行没有 OS 沙箱，要那一档就得让人先选「工作目录」—— 那是开发者的概念，
 * 目标用户（操作金蝶 / 办公软件的人）不该为此多学一个词。少给一档，不做假安全。
 */
import { PERMISSION_LABEL, normalizePermissionMode } from '../core/permission-modes.mjs';
import { classifyCall } from './gate.mjs';

/** 读一眼这一调用到底会不会改东西（`classifyCall` 认不出的「存技能」在这里补上）。 */
export function isMutatingCall(call) {
  const tool = String(call?.tool || '').toLowerCase();
  const action = String(call?.action || '').toLowerCase();
  // `skill({action:'draft'})` 会往场景技能目录写一份草稿 —— gate 里没管它（不进模型上下文），
  // 但它确实是写盘，权限层必须拦。
  if (tool === 'skill' && action === 'draft') return true;
  return classifyCall({ tool, action, args: call?.args || {} }).mutating === true;
}

/** 一句话说清这一步是什么（回执里用，别让模型猜「哪个动作被拦了」）。 */
function callLabel(call) {
  const tool = String(call?.tool || '').trim();
  const action = String(call?.action || '').trim();
  if (!action) return tool;
  return `${tool} ${action}`;
}

/** 统一拒绝文案：一行说清「现在哪档 / 哪一步被拦 / 切哪档能过」，不做「临时放行一次」。 */
function deniedText(mode, call, hint) {
  const label = PERMISSION_LABEL[mode] || mode;
  return [
    `PERMISSION_DENIED · 这条会话的「操作权限」是「${label}」，所以这一步没有做：${callLabel(call)} 没有执行（没写盘、没点、没打字、没调接口）。`,
    hint,
    '换档：输入框右边那颗权限胶囊（只换这条会话，下一步立即生效）；或 设置 → 运行参数 → 操作权限（改的是新会话的默认）。',
  ].filter(Boolean).join('\n');
}

function deny(mode, call, hint) {
  return {
    ok: false,
    code: 'PERMISSION_DENIED',
    mode,
    label: PERMISSION_LABEL[mode] || mode,
    text: deniedText(mode, call, hint),
  };
}

/**
 * 判一次调用放不放行。
 *
 * @param {string} mode 三档之一（认不出的按 full 处理 —— 与 config 的归一一致，别让一个坏值把工具全憋死）
 * @param {{tool:string, action?:string, args?:object}} call
 * @returns {{ok:true}|{ok:false, code:'PERMISSION_DENIED', mode:string, label:string, text:string}}
 */
export function checkPermission(mode, call) {
  const chosen = normalizePermissionMode(mode) || 'full';
  // 完全权限 / 自动审查：这一层不额外拦（自动审查的「先审」在 tools.mjs 里另有一道）
  if (chosen === 'full' || chosen === 'auto') return { ok: true };

  const tool = String(call?.tool || '').toLowerCase();
  const action = String(call?.action || '').toLowerCase();
  if (!isMutatingCall({ tool, action, args: call?.args || {} })) return { ok: true };

  // 仅可查看：会改东西的一律拒（写文件 / 点界面 / 跑命令 / MCP 写 / 存技能草稿）
  return deny(chosen, { tool, action }, '这一档只让看和读：要写文件、点界面或跑命令，切到「完全权限」。');
}
