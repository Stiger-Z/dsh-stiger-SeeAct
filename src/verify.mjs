/**
 * verify.mjs — 「动完看一眼」的那一步。
 *
 * 为什么单独一层：`act` 的每个写动作都要回答同一个问题 ——「屏幕到底变了没有、变在哪块」。
 * 这里只做两件事：让采集**在动作之前**就在跑（否则第一帧已经包含了变化，差分为空 → 假阴性），
 * 动作之后按 `untilChanged` 等一小会儿，把变化区域换算成屏幕物理像素。
 */

/** 把 Rect 写成 `(x,y,w,h)`；空值写 `-`。 */
export function formatRect(rect) {
  if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.w)) return '-';
  return `(${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.w)},${Math.round(rect.h)})`;
}

/**
 * 让采集先跑起来（幂等）。动作**之前**调用，这样差分才捕得到这次动作引起的变化。
 *
 * 失败不抛：验证是附加信息，不能因为它把动作结果吞掉。
 * @param {{ start?: () => Promise<void> }} see - 看层。
 * @returns {Promise<boolean>} 采集是否在跑。
 */
export async function prewarm(see) {
  try {
    if (typeof see?.start !== 'function') return false;
    await see.start();
    return true;
  } catch {
    return false;
  }
}

/** 两个变化区并起来（有一个空就取另一个）。 */
function unionRect(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.w, b.x + b.w);
  const bottom = Math.max(a.y + a.h, b.y + b.h);
  return { x, y, w: right - x, h: bottom - y };
}

/**
 * 两个矩形是否相交（或贴得很近）。
 *
 * 为什么要有（2026-11-14 P1-2 偶发）：屏幕上永远有别人在动 —— 托盘图标闪、时钟跳、
 * 后台窗口重绘。`pickChange()` 只按「变了的格子最多」挑主变化，所以一次 type 完全可能
 * 撞上托盘那一小块闪动被判成「主变化」，而真正的文字变化被当成「隔得远、不并进来」。
 * 结果就是 expect 报 outside-change，P1-2 偶发红（实测 6 次里 2 次）。
 */
function boxesTouch(a, b, pad = 0) {
  if (!a || !b) return false;
  return a.x - pad < b.x + b.w && b.x - pad < a.x + a.w
    && a.y - pad < b.y + b.h && b.y - pad < a.y + a.h;
}

/**
 * `within` 的外扩量：**24px**，与 `see` 的 `pickChange` 同口径。
 *
 * 为什么锚点用窗口矩形：一次输入连带的变化不止在输入框里 —— 标题栏的「*」未保存标记、
 * 状态栏字符计数、边框重绘，全在窗口矩形内。用元素矩形当锚点就必须外扩很多才能盖住
 * 标题栏，而外扩 80px 会把屏幕底部的任务栏也圈进来（编辑区底边 1328 + 80 = 1408，
 * 托盘在 y=1360）—— 托盘闪动被当成窗口内变化，P1-2 仍偶发红（实测 3/20）。
 * 锚点换成窗口矩形之后，24px 只是容忍边框阴影，圈不圈得到任务栏取决于窗口本身的位置。
 */
function withinPad(within) {
  if (!within) return 0;
  return 24;
}

/**
 * 动作后的变化验证。
 *
 * @param {{ watch?: Function }} see - 看层。
 * @param {{ ms?: number, background?: boolean, within?: {x:number,y:number,w:number,h:number}|null }} [options]
 *   `ms` 最多等多久（默认 700）；
 *   `background` = 这个动作是**投递给后台窗口**的（WM_* / EM_* 之类），屏幕本身不会因为投递而改变；
 *   `within` = 目标窗口的屏幕矩形。给了它就把「落在窗口内的变化」当主变化，
 *     屏幕别处的小动作（托盘闪动/时钟）只在窗口内啥都没变时才拿出来披露。
 * @returns {Promise<{ changed: boolean, bbox: object|null, frames: number, note: string, outside?: object|null }>}
 *   永远返回对象；采集不可用时 `changed:false` + `note:'采集不可用'`（**别**说成"没变化"）。
 */
export async function verifyChange(see, { ms = 700, background = false, within = null } = {}) {
  if (typeof see?.watch !== 'function') {
    return { changed: false, bbox: null, frames: 0, note: '采集不可用' };
  }
  try {
    /**
     * 窗口内没等到就继续等（0.27.3）。
     *
     * 为什么不能只 watch 一次：`pickChange` 现在给了 `within` 就只认窗口内的变化，
     * 而动作落到屏幕上有先后（先擦后画、输入法上屏、光标跟随）。第一段 700ms 里
     * 窗口还没动、别处先闪了一下是很常见的（实测 20 次里 7 次）。所以：
     *   ① 先按 `ms` 等窗口内的变化；
     *   ② 等不到就把窗外的变化留作 `outside` 披露，再守一小段（`graceMs`）等窗口内；
     *   ③ 仍然没有才判「窗口内没变」。
     */
    const graceMs = within ? Math.max(300, Math.min(900, Math.round(ms * 0.8))) : 0;
    let sheet = await see.watch({ seconds: Math.max(0.2, ms / 1000), untilChanged: true, within });
    if (!sheet) return { changed: false, bbox: null, frames: 0, note: '采集不可用' };
    let bbox = sheet.changeBBox ?? null;
    /**
     * 给了 `within` 时，「变没变」只认**窗口内那个框**，不认 `sheet.changed` 计数。
     *
     * 为什么（0.27.3，2026-11-14）：`sheet.changed` 是判帧层的「整屏画面动了几帧」，
     * 托盘闪一下它也会 >0；而 `within` 已经把窗外框滤掉了。跟着计数走会得到
     * 「变了但没有框」，expect 退化成 found（实测 20 次里仍有几次）。
     * 没给 `within` 时维持原口径（调用方没要求限定范围）。
     */
    let changed = within ? Boolean(bbox) : (Boolean(bbox) || Number(sheet.changed) > 0);
    let frames = Array.isArray(sheet.frames) ? sheet.frames.length : 0;
    // 窗口内有变化：再把后续 0.25s 的窗口内变化并进来（人眼看的就是「落定后那一整块」）
    if (changed) {
      try {
        const more = await see.watch({ seconds: 0.25, untilChanged: true, within });
        if (more?.changeBBox) {
          bbox = unionRect(bbox, more.changeBBox);
          changed = true;
        }
        if (Array.isArray(more?.frames)) frames += more.frames.length;
      } catch { /* 第二段收不到就算了，第一段的变化仍然有效 */ }
    }
    // 变化区不在目标窗口里 = 这次动作（多半）没能在屏幕上体现，报出去的那块是别人的动静。
    // 不丢：作为 `outside` 披露，让上层能说清「变的是别处」，而不是硬当成这次的变化。
    // 判定带外扩：与 `pickChange` 的口径保持一致（标题栏/状态栏这类邻近重绘算窗口内）。
    let outside = null;
    if (within && bbox && !boxesTouch(bbox, within, withinPad(within))) {
      outside = bbox;
      bbox = null;
      changed = false;
    }
    // 窗口内还啥都没变、窗外倒先动了：再守一小段等窗口内的那一下（graceMs）
    if (within && !changed && graceMs > 0) {
      try {
        const late = await see.watch({ seconds: graceMs / 1000, untilChanged: true, within });
        const lateBox = late?.changeBBox ?? null;
        /**
         * 只有**拿到窗口内的框**才算这次的变化。
         *
         * 不能因为 `late.changed > 0` 就置 changed：那个计数来自判帧层（整屏「画面动了几帧」），
         * 托盘闪一下它也会 >0，而 `within` 已经让 pickChange 把窗外框滤掉了 ——
         * 这时置 changed 只会得到「变了但没有框」，expect 于是退化成 found
         * （实测 P1-2 仍有 1/20 红就是这个分支）。
         */
        if (lateBox) {
          bbox = lateBox;
          changed = true;
          if (Array.isArray(late.frames)) frames += late.frames.length;
        }
      } catch { /* 守不到就算了，下面按「窗口内没变」如实披露 */ }
    }
    // 后台投递 + 屏幕没变：不是"什么都没发生"，是"这个动作本来就不改屏幕"，两者不能混说
    const notes = [
      !changed && background ? '动作投递给后台窗口，屏幕本身不会变；要看变化先让窗口到前台' : '',
      outside ? `屏幕 ${formatRect(outside)} 也变了，但不在目标窗口 ${formatRect(within)} 内，与这次动作无关` : '',
    ].filter(Boolean);
    // 屏幕尺寸一起回：变化区是按它反算出来的，调用方（尤其回归）要能用**同一个基准**验坐标
    const screen = sheet.screen && Number(sheet.screen.w) > 0
      ? { w: Number(sheet.screen.w), h: Number(sheet.screen.h) }
      : null;
    return { changed, bbox, frames, note: notes.join('；'), outside, screen };
  } catch (error) {
    return { changed: false, bbox: null, frames: 0, note: `采集出错：${error?.message ?? error}` };
  }
}

/**
 * 把验证结果拼成一句给人/给模型看的话。
 * 三种状态要分清：**变了** / **没变** / **没法判断**（后者不能说成没变）。
 * @param {{ changed: boolean, bbox: object|null, note: string }} result
 * @returns {string}
 */
export function verifyText(result) {
  if (result.note) return `变化：无法判断（${result.note}）`;
  if (result.changed) return `变化：有 · 屏幕${formatRect(result.bbox)}`;
  return '变化：无';
}
