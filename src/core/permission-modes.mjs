/**
 * permission-modes.mjs —— 操作权限三档的「形状」（2026-12-03）。
 *
 * 为什么单列一份：`agent\permission.mjs`（执行时判）与 `agent\config.mjs`（读配置时归一）、
 * `server\ui-server.mjs`（接口与界面）都要这份 id 表；放在 core 里谁都能引，又不反向依赖 agent。
 *
 * 三档语义：
 *   read   仅可查看    读文件 / 看屏 / 检索 / 联网读；写盘、点界面、跑命令、MCP 写全拒。
 *   full   完全权限    现状：policy 五类风险 + 审批层照旧（默认档）。
 *   auto   自动审查    全放开，但每个会改东西的调用先让模型审一次（高风险 → 弹卡 / 拒绝）。
 *
 * **没有「工作区内修改」那一档**（2026-12-03 用户否掉）：见行没有 OS 沙箱，要给出那一档就得让人
 * 先选一个「工作目录」——那是 DSH / 开发者的概念，见行的用户在操作金蝶和办公软件，不该为此多学一个词。
 * 少给一档，不做假安全。
 *
 * 默认 `full`：存量行为不变；老会话（没有 permission 事件）也按 full 算。
 */

/** 三档 id（顺序 = 界面下拉 / 菜单里的顺序）。 */
export const PERMISSION_IDS = ['read', 'full', 'auto'];

/** 默认档：完全权限（2026-12-03 用户拍板「默认完全权限」）。 */
export const DEFAULT_PERMISSION = 'full';

/** 给模型 / 回执看的短名与一句话（界面另有一份更长的说明，别混）。 */
export const PERMISSION_LABEL = {
  read: '仅可查看',
  full: '完全权限',
  auto: '自动审查',
};

/** 认不出的值 → 空串（由调用方决定回默认还是报错；别在归一里偷偷改成 full）。 */
export function normalizePermissionMode(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return PERMISSION_IDS.includes(text) ? text : '';
}

/** 归一后给默认值（读配置、建会话用）。 */
export function permissionModeOr(value, fallback = DEFAULT_PERMISSION) {
  return normalizePermissionMode(value) || fallback;
}
