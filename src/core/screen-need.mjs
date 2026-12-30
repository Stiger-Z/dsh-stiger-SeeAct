/**
 * src\core\screen-need.mjs —— 「这条任务要不要屏幕、要不要解锁」，只由**真跑过的工具**判定（0.99.1）。
 *
 * 为什么不猜自然语言：同一句「把应收流水导出来」可能只走 MCP 查数，也可能要开客户端点界面；
 * 语义猜不准，但**跑一遍看它调了哪些工具**是确定的 —— 这就是「试跑一次」的价值。
 *
 * 判据：这一轮出现过 act / browser / see（含 MCP 包装名，如 `mcp__kingdee__act`）就算要屏幕。
 * 屏幕锁着时这些工具拿不到可交互桌面（`see` 拍到的是锁屏、`act` 的点击被系统拒绝），
 * 所以在这份口径里「要屏幕」= 「要解锁」，不再分两档。
 */

/** 名字（去掉 MCP 前缀后）命中这些 = 这一轮动过界面。 */
export const SCREEN_TOOL_NAMES = ['act', 'browser', 'see', 'screenshot', 'screen'];

/**
 * MCP 包装名取最后一段：`mcp__kingdee__act` → `act`；`kingdee.see` → `see`；`act` → `act`。
 * 认不出来就原样返回（宁可判成「不匹配」也不乱猜）。
 */
function bareToolName(name) {
  const text = String(name ?? '').trim().toLowerCase();
  if (!text) return '';
  const parts = text.split(/__|[/.]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : text;
}

/**
 * @param {string[]} names 这一轮调用过的工具名（按出现顺序，可重复）
 * @returns {true|false|null} true=要解锁，false=不需要，null=一个动作都没做（判不了）
 */
export function judgeScreenNeed(names = []) {
  const list = Array.isArray(names) ? names : [];
  let seen = 0;
  for (const raw of list) {
    const bare = bareToolName(raw);
    if (!bare) continue;
    seen += 1;
    if (SCREEN_TOOL_NAMES.some((tool) => bare === tool || bare.startsWith(`${tool}_`))) return true;
  }
  return seen > 0 ? false : null;
}

/** 一句话说清这个判定（界面、运行记录、CLI 共用）。 */
export function describeScreenNeed(value) {
  if (value === true) return '需要解锁（这一轮动过界面）';
  if (value === false) return '不需要解锁（这一轮只走数据与文件）';
  return '还没试过';
}

/** 试跑按钮旁边必须写清的那句话：它会真的跑一遍，可能动数据。 */
export const PROBE_DATA_WARNING = '试跑会真的跑一遍，可能生成或改动数据。';
