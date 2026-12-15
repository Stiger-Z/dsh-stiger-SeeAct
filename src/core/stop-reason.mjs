/**
 * stop-reason.mjs —— 「这一轮为什么停了」的唯一口径（0.81.2）。
 *
 * 为什么要单独收一份：停止有两条来路，落盘的回执以前**一模一样** ——
 *   ① 人在界面上按了「停止」（`POST /api/stop`）；
 *   ② 浏览器页面连接断了（关窗 / 刷新 / WebView 重载 → `res.on('close')` → abort，见 `server\ui-server.mjs`）。
 * 两条都 abort 同一个 AbortSignal，可回执全写「你点了「停止」」：事后翻会话文件只能猜，
 * 用户 2026-11-19 拿着「我没点停止，怎么就停了」来问，就是这么来的。
 *
 * 现在理由跟着 AbortSignal 走（`abort.abort(reason)` → `signal.reason`）：
 *   · 界面按停 → `STOP_USER`；
 *   · 页面断了 → `STOP_CLIENT`；
 *   · 别的入口（CLI Ctrl+C、MCP/DSH 那侧掐）不传理由 → 沿用老口径「人点了「停止」」；
 *     0.81.2 之前落盘的会话文件里没有 `by` 字段，读回来也走这条。
 *
 * 只放判据与文案，不 import 任何东西 —— tools / shell / loop / 服务端 / 会话读回都能用。
 */

/** 人在界面上按的停止。 */
export const STOP_USER = 'user';
/** 页面连接断了（不是人按的）。 */
export const STOP_CLIENT = 'client';

/**
 * `signal.reason` → `'user' | 'client' | ''`。
 * 空串只用于「没在停」；真 abort 了却认不出来路时按「人自己停的」算（CLI Ctrl+C 那类，老的写法）。
 * @param {AbortSignal | null | undefined} signal
 */
export function stopByOf(signal) {
  if (!signal?.aborted) return '';
  return signal.reason === STOP_CLIENT ? STOP_CLIENT : STOP_USER;
}

/**
 * 回执里那半句「为什么停的」。
 * `by` 空（老会话文件 / 老入口）时给 0.81.2 之前那句话，别把历史记录改写。
 * @param {'user'|'client'|''|undefined} by
 */
export function stopClause(by) {
  if (by === STOP_CLIENT) return '页面连接断了';
  if (by === STOP_USER) return '你点了「停止」';
  return '人点了「停止」';
}
