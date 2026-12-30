/**
 * windowId 解析唯一真源（F3-windowid，2026-12-28）。
 *
 * 认这些形状（exec.windowTarget / uia.targetArgs / pickWindow / pickRetarget / pick 共用，别再各写一套正则）：
 *   uia:hwnd:<hwnd>:pid:<pid> → { hwnd, pid }
 *   uia:hwnd:<hwnd>           → { hwnd }
 *   uia:rt:42-<hwnd>[-…]      → { hwnd }（顶层 RuntimeId = {42, hwnd}；子元素第二段仍属该窗）
 *   <两位以上纯数字>          → { hwnd }（2026-12-23 r2 真机：模型照抄回执丢了 `uia:hwnd:` 前缀）
 *   hwnd:<n> / pid:<n>（也认 `=`）→ { hwnd } / { pid }
 *
 * 返回 `{ hwnd, pid }`，认不出的字段为 0；全认不出回 null。裸数字**永远按 hwnd**，进程口径只走 `pid` 字段/参数。
 */
export function parseWindowId(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  const pick = (hwnd = 0, pid = 0) => (hwnd > 0 || pid > 0 ? { hwnd, pid } : null);
  let m = /^uia:hwnd:(\d+):pid:(\d+)$/.exec(text);
  if (m) return pick(Number(m[1]), Number(m[2]));
  m = /^uia:hwnd:(\d+)$/.exec(text);
  if (m) return pick(Number(m[1]));
  m = /^uia:rt:42-(\d+)(?:-|$)/.exec(text);
  if (m) return pick(Number(m[1]));
  if (/^\d{2,}$/.test(text)) return pick(Number(text));
  m = /^(hwnd|pid)\s*[:=]\s*(\d+)$/i.exec(text);
  if (m) return pick(...(m[1].toLowerCase() === 'hwnd' ? [Number(m[2])] : [0, Number(m[2])]));
  return null;
}
