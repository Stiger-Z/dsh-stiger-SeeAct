/**
 * run-see.mjs —— `see` 工具的执行路径（0.19.0 抽取第一步）。
 *
 * 内容**原样搬**自 `src\index.js`（0.18.1 的 383–656 行「see」段）：一次成像 / OCR / 采集 / wait 五谓词 /
 * status / stop / config，加上它们的回执渲染。只改一处：DSH 的 `ctx` 换成 core 的 `host`
 * （core 只用它交 PNG，见 `host.mjs`）。别在这里加 DSH 宿主的东西 —— 独立端（MCP server）跑的就是这份。
 * 详见 docs\独立执行端-MCP-设计.md §2.2。
 */
import { existsSync } from 'node:fs';
import { attachPng, attachSheet } from './host.mjs';
import { desktopBusyText, ownerIdentity, ownerLine, withDesktopLease } from './desktop-lease.mjs';
import { grayFromPngFile, matchTemplate, rescaleGray } from './template-match.mjs';
import {
  blockersText,
  describeScreen,
  getEngine,
  getSee,
  probeScreenSize,
  short,
  touchIdle,
  windowTarget,
} from './exec.mjs';
import { HINTS, TEMPLATE_HINTS } from './error-hints.mjs';
import { elevationNotice } from './act-helpers.mjs';
import { QUALITIES } from './settings.mjs';
import { partialLine, partialOf } from './partial.mjs';
import { decorateObservation, probeUia, rebindScreenRev } from './screen-rev.mjs';
import {
  changeCondition,
  describeUntil,
  describeWaitFailure,
  normalizeUntil,
  normalizeWaitOptions,
  runWait,
  textCondition,
  textsCondition,
  valueCondition,
  windowCondition,
} from '../see/wait.mjs';

// ---------------------------------------------------------------------------
// see
// ---------------------------------------------------------------------------

function seeResultText(sheet, { why, seconds }) {
  if (!sheet) {
    return '没拿到画面：采集没起来（没有 ffmpeg / 不是 Windows / 刚停过）。'
      + '先 `see({action:"status"})` 看一眼，或直接改用 `act` 走 UIA。';
  }
  return sheet.text;
}

/** 一次成像的说明：范围、比例、图内坐标怎么换回屏幕坐标。 */
/**
 * 整屏截图前收起操作提示层（2026-12-02）。
 *
 * 为什么只有 `scope:"desktop"` 需要：窗口截图走 `PrintWindow`，它只画目标窗口自己那一棵，
 * 蓝框是**另一个顶层窗口**，根本不在图里 —— 见行自己早就在 `windows-uia.ps1:1094` 记过这点。
 * 但 `desktop` 抓的是屏幕像素，800~900ms 内刚做完动作的蓝框会被一起拍进去，
 * 模型就会对着自己画的框找控件。
 *
 * 为什么只收起、不重画：`act` 里是 `clearHint()` → 拍照 → `replayHint()`（动作刚发生，框该让人看见）；
 * `see` 是纯只读的一眼，重画等于给一个正在淡出的框续期，反而延长了它的寿命。它自己 1s 内会消失。
 * 2026-12-04：`clearHint()` 已是「闸门」—— 进程侧置 Suppressed 并把横幅 TTL 清零，晚到的 mark 也画不回来；
 * 所以横幅（15 s 常驻的那条）这次也一定不在图里，不再只压蓝框。
 *
 * 已知不覆盖：`window` scope 撞上 PrintWindow 截不到、退整屏那条兜底路（`occludedPossible`）。
 * 那条路要么靠回执里的 `method` 事后才知道，要么每次见行截图都多一次 IPC，都不划算。
 * （引擎侧 `screenshot()` 本身已经无条件 clearHint，所以这条路其实也被闸门盖住了。）
 */
async function hideHintForScreenShot(state, settings, scope) {
  if (scope !== 'desktop') return;
  try {
    const engine = getEngine(state, settings);
    await engine.clearHint?.();
  } catch {
    /* 装饰层失败绝不影响截图 */
  }
}

function shotText(shot) {
  const b = shot.bounds ?? {};
  const scale = Number(shot.imageScale) || 1;
  const w = b.w ? Math.round(b.w * scale) : '?';
  const h = b.h ? Math.round(b.h * scale) : '?';
  const lines = [
    `shot · ${shot.method} · 屏幕范围 (${b.x ?? '?'},${b.y ?? '?'},${b.w ?? '?'}×${b.h ?? '?'}) · 图 ${w}×${h} · 比例 ${scale}`,
    scale === 1
      ? `屏幕坐标 = 图内坐标 + (${b.x ?? 0},${b.y ?? 0})`
      : `屏幕坐标 = 图内坐标 ÷ ${scale} + (${b.x ?? 0},${b.y ?? 0})`,
    // 2026-12-05：图从工具交到模型手里还会被宿主按长边重编码一次（实测 1703 → 1512），
    // 回执里的 scale 只覆盖工具自己那次。所以 `scale === 1` 并不代表「图上量多少就是屏幕多少」，
    // 恰恰是最容易诱人直接量像素的一档。把前提和替代路径写死在回执里，别让调用方自己想起来。
    `· 上式前提：你看到的图就是 ${w}×${h}（尺寸不符 = 图被再缩过，比例作废）；有字优先 act click({ocr:"…"}) 或 find 拿 id，别把图内像素当屏幕坐标`,
  ];
  // 2.6.0 · K：放大过就明说「这一张是把小图标放大了看」，并提醒换算已经含放大（scale 变过）。
  // 不写这一行的话，模型看到 800×600 的图会以为范围就是 800×600 屏幕像素，量出来的坐标会小一半。
  const zoom = Number(shot.zoom) || 1;
  if (zoom > 1.001) {
    lines.push(`已放大 ${zoom.toFixed(2)}×（后端把这块屏幕像素放大后再给图；图内 ${Math.round(1 / (Number(scale) || 1))} px ≈ 屏幕 1 px）。上面那条换算已经含放大，直接照它算；要是倍数被 maxWidth 夹小了，就给更小的 region 再放大`);
  }
  // 0.85.1：**截的是哪扇窗**必须写在回执第一行下面。以前只报屏幕矩形，于是
  // 「截到见行自己的聊天界面」和「截到金蝶」在回执上完全一样 —— 2026-11-19 诊断包
  // 里模型拿自己的界面当金蝶，找了 10 分钟没找到销售订单。
  const win = shot.window;
  if (win && Number(win.hwnd) > 0) {
    lines.push(`窗口「${short(win.title || '(无标题)', 40)}」· pid ${win.processId} · hwnd ${win.hwnd}${win.self ? ' · ⚠ 这是见行自己' : ''}`);
  }
  if (win && win.self) {
    lines.push('⚠ 这一张截的是**见行自己**的界面，不是你要操作的那个程序。先 act({action:"listWindows"}) 看桌面上到底有哪些窗（带 self:true 的就是见行），再 see({action:"shot", windowId:"uia:hwnd:<号>"}) 或 see({action:"shot", pid:<号>}) 截目标程序 —— 别按这张图上的坐标去点。');
  }
  // 0.85.2：截到的**为什么不是这扇窗的内容**，得按真原因说 —— 0.85.1 只会写「可能被别的窗口挡住」，
  // 2026-11-19 诊断包里真实原因是「目标最小化了」和「目标权限比见行高」，两样都被这句话盖住了。
  if (win?.minimized) {
    lines.push(`⚠ 目标窗口「${short(win.title || '(无标题)', 30)}」**最小化了**（在任务栏里）：这张图里没有它的界面。先 act({action:"activate", windowId:"${win.hwnd ? `uia:hwnd:${win.hwnd}` : '…'}"}) 把它还原，再 see shot —— 别拿这张图找控件、也别按图上的坐标点`);
  }
  if (win?.elevated) {
    lines.push(`⚠ 目标进程权限比见行高（${win.integrity ?? '?'} vs 见行 ${win.selfIntegrity ?? '?'}）：Windows 的 UIPI 既不让见行截它的画面，也不让它点，**换坐标重试没用**。要操作它，停下来**向用户要管理员权限**：问用户是否同意把见行（DSH 插件里是整个 DSH）以管理员身份重启后继续；重启会走 UAC，同意后重启并复核两端权限，拒绝就结束。MCP/接口/网页端只是确实无法提权时的备选，不要先自行切换`);
  }
  if (shot.occludedPossible) lines.push('⚠ 窗口这次只能按屏幕区域截（PrintWindow 没截到窗口本身：最小化 / 被挡住 / 权限更高），看到的内容未必是目标窗口');
  // 0.85.9：DPI 虚拟化窗口（金蝶这类 96dpi 的旧程序，在 125/150/175/200% 缩放下被系统放大显示）。
  // 它的 PrintWindow 表面比屏幕矩形小 N 倍 —— 这正是「点偏 1/3、永远偏左上」的真因，
  // 100% 缩放时为 0，所以当年只在个别机器上出现。后端已把图重采样到物理像素大小，
  // 下面这段只是把事实写出来，让人一眼能判断「这张图能不能直接量坐标」。
  const cs = Number(shot.contentScale) || 1;
  const dr = Number(shot.dpiRatio) || 1;
  if (cs > 1) {
    lines.push(`· 这扇窗是 DPI 虚拟化的（内容按 1/${dr.toFixed(2)} 画、按 ${dr.toFixed(2)}× 显示），这张图已重采样到物理像素大小 —— 图内坐标 ÷ ${scale} + 原点就直接是屏幕坐标，不用再乘任何系数`);
  } else if (dr > 1) {
    lines.push(`⚠ 这扇窗是 DPI 虚拟化的（${dr.toFixed(2)}×），但这次没换成物理像素（图可能只占左上 1/${dr.toFixed(2)}）—— **别按这张图量坐标**，改用 act({action:"find"}) 按控件名拿矩形，或 click({name}) 直接点`);
  }
  if (Array.isArray(shot.modalBlockers) && shot.modalBlockers.length) {
    lines.push(`⚠ 同进程另有模态窗口挡着（它不在这个目标窗口的图里）：${blockersText(shot.modalBlockers)} —— 现在往这个窗口点/打字会被系统吞掉，先处理那个窗口`);
  }
  if (shot.windowCaptureFailed) lines.push('⚠ 目标窗口抓不到画面（最小化/隐藏？），给的是整屏');
  if (shot.targetResponsive === false) lines.push('⚠ 目标窗口对 UI Automation 没响应（可能卡住）');
  return lines.join('\n');
}

/**
 * 「一把抓」（0.63.0）的说明：几扇窗、每扇在图里的哪块、图内坐标怎么换回屏幕坐标。
 *
 * 这条的全部价值是「主窗和弹层同图可见、数得清」—— 所以**每扇窗一行**（别压成一段），
 * 抓不到画面的窗当场写明（图上那块灰不是内容，别当成「弹层是空白的」）。
 */
export function shotAllText(shot) {
  const panes = Array.isArray(shot.panes) ? shot.panes : [];
  const scale = Number(shot.imageScale) || 1;
  const lines = [
    `shot · 一把抓 · pid ${shot.processId ?? '?'} · ${panes.length} 扇窗（Z 序，最上在前）· 图 ${shot.width ?? '?'}×${shot.height ?? '?'} · 比例 ${scale}`,
  ];
  for (const pane of panes) {
    const sr = pane.screenRect ?? {};
    const pr = pane.paneRect ?? {};
    const flags = [
      pane.foreground ? '前台' : '后台',
      pane.captured ? '' : '抓不到画面（这块是灰的，不是内容）',
    ].filter(Boolean).join(' · ');
    lines.push(`#${pane.n ?? '?'} ${pane.title ?? ''}  hwnd ${pane.hwnd ?? '?'} · ${flags} · 屏幕 (${sr.x ?? '?'},${sr.y ?? '?'}) ${sr.w ?? '?'}×${sr.h ?? '?'} · 图内 (${pr.x ?? '?'},${pr.y ?? '?'}) ${pr.w ?? '?'}×${pr.h ?? '?'}`);
  }
  lines.push(scale === 1
    ? '图内 (ix,iy) → 先看哪一行 paneRect 包含它 → 屏幕坐标 = 该行 screenRect.x + (ix - paneRect.x)'
    : `图内 (ix,iy) → 先看哪一行 paneRect 包含它 → 屏幕坐标 = 该行 screenRect.x + (ix - paneRect.x) ÷ ${scale}`);
  if (Number(shot.placeholders) > 0) {
    lines.push(`⚠ 有 ${shot.placeholders} 扇窗抓不到画面（图上画的是灰块）：那几扇用 see({action:"shot", windowId:"uia:hwnd:<n>"}) 单独抓`);
  }
  if (panes.length > 1) {
    lines.push('点谁：UIA 有控件就走 act（按名字/id 点，稳）；只认像素时才按上面换算成屏幕坐标再点 —— **别拿图内坐标直接点**');
  }
  return lines.join('\n');
}

/**
 * OCR 一次最多列几行（默认 40）。抽成函数是因为**回执正文和 meta 得用同一个数**（B2）：
 * 正文说「还有 N 行」、meta 里却标「没截断」，界面就会以为这回是全量。
 */
export function ocrCap(maxLines) {
  return Number.isFinite(Number(maxLines)) && Number(maxLines) > 0 ? Math.floor(Number(maxLines)) : 40;
}

/** `see process` / `watch` 一次最多交几帧（后端按时间均匀抽，硬上限）。 */
const MAX_PROCESS_SHEETS = 8;

/**
 * 帧数少给了才说话（B2 · 2026-12-14）。
 *
 * 以前这里**一个字都不提**：要 12 帧、实际只交 4 帧，回执正文照样说「过程观察 ✓」，
 * `meta` 里躺着 `delivered:4 / total:12` 也没人翻译 —— 模型于是拿 4 个时刻的画面当「整段都看过了」。
 * 抽帧是**按时间均匀抽**的，少给的代价是「中间那些时刻没有画面」，这一点得让它知道。
 */
export function framesPartial(askedSheets, res) {
  const asked = Math.trunc(Number(askedSheets));
  if (!Number.isFinite(asked) || asked <= 0) return null;
  const want = Math.min(asked, MAX_PROCESS_SHEETS);
  const delivered = Array.isArray(res?.sheets) ? res.sheets.length : 0;
  if (delivered >= want) return null;
  return partialOf('frames', delivered, want);
}

/** OCR 结果 → 文本（自绘界面上 UIA 看不见的字，靠它拿文字和屏幕坐标）。 */
export function ocrText(result, maxLines) {
  // 之前这里写死 40 行：调用方传了 maxLines 也不生效（提示语却还说「调 maxLines」），
  // 结果屏幕下沿的信息（页脚「已选 N 行」这类）永远读不到。现在按参数来，默认 40。
  const cap = ocrCap(maxLines);
  const lines = [`ocr · ${result.source} · ${result.lineCount} 行`];
  // 同 shotText：认的是哪扇窗的字（见行自己的界面也会有一堆字，别拿它当目标程序）
  const win = result.window;
  if (win && Number(win.hwnd) > 0) {
    lines.push(`窗口「${short(win.title || '(无标题)', 40)}」· pid ${win.processId} · hwnd ${win.hwnd}${win.self ? ' · ⚠ 这是见行自己' : ''}`);
    if (win.self) lines.push('⚠ 这些字是**见行自己**界面上的，不是目标程序的：先 act({action:"listWindows"})，再按那扇窗的 windowId 重认');
  }
  for (const line of result.lines.slice(0, cap)) {
    const box = line.boundingBox ?? {};
    lines.push(`- ${short(line.text, 60)} @(${box.x ?? '?'},${box.y ?? '?'}) ${box.width ?? '?'}×${box.height ?? '?'}`);
  }
  if (result.lineCount > cap) lines.push(`…（还有 ${result.lineCount - cap} 行，调 maxLines 或缩小范围）`);
  if (result.matched?.length) {
    lines.push('匹配：');
    for (const hit of result.matched) {
      const ctl = hit.control ? ` [${hit.control.controlType || '?'}] ${short(hit.control.name ?? '', 24)}` : '';
      lines.push(`- 「${hit.word?.text ?? ''}」 @(${hit.word?.x ?? '?'},${hit.word?.y ?? '?'})${ctl}`);
    }
  }
  if (result.note) lines.push(result.note);
  if (Array.isArray(result.modalBlockers) && result.modalBlockers.length) {
    lines.push(`⚠ 同进程另有模态窗口挡着：${blockersText(result.modalBlockers)} —— 现在往这个窗口点/打字会被系统吞掉，先处理它`);
  }
  return lines.join('\n');
}

/**
 * 桌面租约门（0.52.0）：`watch` 与 `process` 要排（两者都是**持续**读屏：开着采集循环，
 * 下一秒谁在动都能看到），跟写动作混在一起会让两份见行互相吃掉对方的画面/输入；
 * 而 `shot` / `ocr` / `peek` / `wait` / `status` / `stop` 都是一次性只读，
 * 不该因为别人正在点就被挡住（尤其 `stop` —— 那是人按停止时要立刻生效的路）。
 */
async function attachBoundElevation(state, settings, args, result) {
  if (!args || typeof args !== 'object') return result;
  let target = {};
  try { target = windowTarget(args); } catch { target = {}; }
  if (!Object.keys(target).length) return result;
  let engine = null;
  try { engine = getEngine(state, settings); } catch { engine = null; }
  if (typeof engine?.targetPrivilege !== 'function') return result;
  let elevated = null;
  try {
    elevated = await engine.targetPrivilege({ target });
  } catch { elevated = null; }
  if (elevated?.elevated !== true) return result;
  const notice = elevationNotice(elevated);
  return {
    ...result,
    text: result.text ? `${result.text} · ${notice}` : notice,
    meta: { ...(result.meta || {}), elevatedTarget: elevated },
  };
}

export async function runSee(host, state, settings, args, ctx = null) {
  const action = resolveSeeAction(args);
  let out;
  if (action !== 'watch' && action !== 'process') {
    out = await attachBoundElevation(state, settings, args, await runSeeCore(host, state, settings, args, ctx));
  } else {
    try {
      const result = await withDesktopLease({
        tool: 'see',
        action,
        owner: ownerLine('见行 see', ctx),
        ownerKey: ownerIdentity(ctx),
        mode: settings?.desktopLease,
        waitMs: settings?.desktopLeaseWaitMs,
        idleMs: settings?.desktopLeaseIdleMs,
      }, () => runSeeCore(host, state, settings, args, ctx));
      out = await attachBoundElevation(state, settings, args, result);
    } catch (error) {
      if (error?.code !== 'BUSY_QUEUED') throw error;
      out = {
        text: `see ${action} ✗ BUSY_QUEUED · ${desktopBusyText(error)}`,
        meta: { ok: false, error: 'BUSY_QUEUED', holder: error.holder ?? null },
      };
    }
  }
  return decorateSeeOutcome(state, action, out);
}

/** 2026-12-25 · P0 screenRev：see 看成了一屏 → 发 rev（桌面身份，与 find/element_at 同一把尺子）。 */
const SEE_OBSERVE = new Set(['shot', 'ocr', 'template', 'peek', 'watch', 'process']);

async function decorateSeeOutcome(state, action, result) {
  try {
    if (!result || typeof result !== 'object' || !result.meta || result.meta.ok === false) return result;
    // watch/process/peek 可能压根没建引擎：不能为了探针把一个 UIA 引擎拉起来
    const engine = state.engine;
    if (!engine) return result;
    if (SEE_OBSERVE.has(action)) {
      return await decorateObservation({ state, surface: 'uia', action, result, probe: () => probeUia(engine) });
    }
    if (action === 'wait') {
      await rebindScreenRev({ state, surface: 'uia', probe: () => probeUia(engine) });
    }
    return result;
  } catch (error) {
    return result;
  }
}

/**
 * 裸 `see`（一个 action 都不给）到底做什么（0.86.0 · C5）。
 *
 * 以前默认 `watch`：开一路采集、等最多 3 秒画面变化才回话 —— 模型只是想「看一眼现在什么样」
 * 也要付这 3 秒，而且 `watch` 还要排桌面租约（别人在点时直接 BUSY_QUEUED）。
 * 现在默认 **`peek`**：把手里最近那一帧的现成文字直接给出去（几次毫秒级），
 * 回执里写清「这是最近一帧」并给下一步（要看此刻画面 → `shot`；要等变化 → `watch`）。
 * 显式写 `action:"watch"` 仍然照旧 —— 想等的时候照等。
 */
export function resolveSeeAction(args) {
  const asked = typeof args?.action === 'string' ? args.action.trim() : '';
  return asked || 'peek';
}


/**
 * `region` 归一化：只认屏幕像素的 `{x,y,width,height}`（CLI 还会给 `"x,y,w,h"` / 数组）。
 * `template` 不给就是 BAD_ARGS —— 模板匹配的「先只做粗匹配」这一档**必须**带区域框：
 * 全屏暴力搜既慢又容易在别处撞出 0.9，反而让人以为找到了。
 * `shot` / `ocr`（2.1.0 起）用它裁图，不给就整窗。
 */
export function normalizeRegion(raw) {
  let rect = null;
  if (Array.isArray(raw) && raw.length >= 4) {
    rect = { x: Number(raw[0]), y: Number(raw[1]), width: Number(raw[2]), height: Number(raw[3]) };
  } else if (typeof raw === 'string') {
    const nums = raw.split(/[,\s]+/).filter(Boolean).map(Number);
    if (nums.length >= 4) rect = { x: nums[0], y: nums[1], width: nums[2], height: nums[3] };
  } else if (raw && typeof raw === 'object') {
    rect = {
      x: Number(raw.x),
      y: Number(raw.y),
      width: Number(raw.width ?? raw.w),
      height: Number(raw.height ?? raw.h),
    };
  }
  if (!rect) {
    return { ok: false, code: 'BAD_ARGS', message: '要给 `region`（屏幕像素的 {x,y,width,height}，或 "x,y,w,h"）——本档只做「图标 + 区域框」的粗匹配' };
  }
  if (![rect.x, rect.y, rect.width, rect.height].every((n) => Number.isFinite(n))) {
    return { ok: false, code: 'BAD_ARGS', message: `region 里有非数字：${JSON.stringify(rect)}` };
  }
  if (!(rect.width > 0 && rect.height > 0)) {
    return { ok: false, code: 'BAD_ARGS', message: `region 宽高必须 > 0：${rect.width}×${rect.height}` };
  }
  return { ok: true, rect };}

/**
 * `region` 的矩形有两种键名，这里一次性转掉（2026-12-07 实测踩过）。
 *
 * `normalizeRegion` 与 `shot` 的裁图吃 `{x,y,width,height}`；而 `see.watch({within})`
 * 交给 `pickChange` 的锚点是 `{x,y,w,h}`（verify / wait 那条路的 `normalizeUntil` 也转成 w/h）。
 * 2026-12-07 实机验收：watch 直接把 `region.rect` 塞进 `within`，`pickChange` 里
 * `within.w` 是 undefined → 外扩后 `lo` 全是 NaN → 候选池恒空 → **带 region 的 watch 永远报
 * 「变化：无」**（不带 region 时同一屏能认到变化，两组对照才看出来）。
 */
export function regionToWithin(rect) {
  const x = Number(rect?.x);
  const y = Number(rect?.y);
  const w = Number(rect?.width ?? rect?.w);
  const h = Number(rect?.height ?? rect?.h);
  if (![x, y, w, h].every((n) => Number.isFinite(n))) return null;
  return { x, y, w, h };
}

function seeCancelled(action, waitedMs) {
  return {
    text: `${action} 已取消（失败码 SEEACT_CANCELLED）：宿主停止了这一轮，等待已收尾。`,
    images: [],
    meta: { ok: false, code: 'SEEACT_CANCELLED', cancelled: true, ...(Number.isFinite(waitedMs) ? { waitedMs } : {}) },
  };
}

async function runSeeCore(host, state, settings, args, ctx = null) {
  const barePeek = !(typeof args?.action === 'string' && args.action.trim());
  const action = resolveSeeAction(args);
  const signal = ctx?.signal ?? null;
  if (signal?.aborted) return seeCancelled(action);

  if (action === 'config') {
    if (typeof args.quality === 'string' && QUALITIES.includes(args.quality)) settings.quality = args.quality;
    const see = state.see;
    if (see && typeof args.quality === 'string' && QUALITIES.includes(args.quality)) see.setQuality(args.quality);
    const fps = Number(args.fps);
    return { text: `画质 ${QUALITIES.includes(args.quality) ? args.quality : settings.quality} · 帧率 ${Number.isFinite(fps) && fps > 0 ? fps : settings.fps}`, meta: { ok: true } };
  }

  // ---- 一次成像 / OCR：要看清文字、或要 UIA 看不见的自绘控件坐标时用这两个 ----

  // ---- 一把抓（0.63.0）：该 pid 的全部可见顶层窗口拼一张图 ----
  // 弹层是独立顶层窗口，单窗截图（scope:"window"）里根本没有它 —— 这是「以为没点上、连点 7 次」的总根源（记录 J-5）。
  if (action === 'shot' && args.scope === 'all') {
    const engine = getEngine(state, settings);
    const target = windowTarget(args);
    if (!target.processId && !target.nativeWindowHandle) {
      return {
        text: 'shot ✗ BAD_ARGS · scope:"all" 要一个进程：给 pid，或给一扇窗的 windowId（uia:hwnd:…）。'
          + '先 act({action:"listWindows", pid}) 看这个进程有几扇窗 —— 它和这把抓图数的是同一批。',
        meta: { ok: false, error: 'BAD_ARGS' },
      };
    }
    const maxWidth = Number(args.maxWidth);
    const allShot = await engine.screenshotAll({
      ...target,
      maxWidth: Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : undefined,
    });
    if (!allShot.ok) {
      return { text: `shot ✗ ${allShot.error} · ${HINTS[allShot.error] ?? ''}${allShot.detail ? ` · ${short(allShot.detail, 300)}` : ''}`.trim(), meta: allShot };
    }
    const images = await attachPng(host, allShot.path, `shot-all-${Date.now()}`);
    return { text: shotAllText(allShot), images, meta: { ...allShot, ok: true } };
  }

  if (action === 'shot' || action === 'ocr') {
    const engine = getEngine(state, settings);
    const target = windowTarget(args);
    const maxWidth = Number(args.maxWidth);
    // 2.1.0 局部裁切（S4）：shot / ocr 也认 `region`，只把那一块发出去。
    // 为什么不默认裁：模型得先知道「该看哪一块」（UIA 的 rect / OCR 的行框 / 上一张图里的位置），
    // 猜一个框裁出来更糟。所以默认整窗，但把「能裁」写进工具描述，让它在知道位置时主动裁。
    let crop;
    if (args.region !== undefined && args.region !== null && args.region !== '') {
      const region = normalizeRegion(args.region);
      if (!region.ok) {
        return { text: `${action} ✗ ${region.code} · ${region.message}`, meta: { ok: false, error: region.code } };
      }
      crop = region.rect;
    }
    const common = {
      ...target,
      scope: args.scope === 'desktop' ? 'desktop' : 'window',
      maxWidth: Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : undefined,
      activate: args.activate === true,
      crop,
      // 2.6.0 · K：放大（1–4×）。只在 shot 上用；ocr 有它自己的放大（后端认字前就放），别混。
      zoom: Number.isFinite(Number(args.zoom)) && Number(args.zoom) > 1 ? Math.min(4, Number(args.zoom)) : undefined,
    };
    if (action === 'shot') {
      await hideHintForScreenShot(state, settings, common.scope);
      const shot = await engine.screenshot(common);
      if (!shot.ok) return { text: `shot ✗ ${shot.error} · ${HINTS[shot.error] ?? ''}${shot.detail ? ` · ${short(shot.detail, 300)}` : ''}`.trim(), meta: shot };
      const images = await attachPng(host, shot.path, `shot-${Date.now()}`);
      return { text: shotText(shot), images, meta: { ...shot, ok: true } };
    }
    const result = await engine.ocr({ ...common, query: typeof args.query === 'string' ? args.query : '', maxLines: Number(args.maxLines) || undefined });
    if (!result.ok) return { text: `ocr ✗ ${result.error} · ${HINTS[result.error] ?? ''}${result.detail ? ` · ${short(result.detail, 300)}` : ''}`.trim(), meta: result };
    const images = args.image === true && result.image ? await attachPng(host, result.image, `ocr-${Date.now()}`) : [];
    // lines / image 已在 text 里或另作附件，meta 里不再重复（图基本身是路径，删掉免得宿主把它当 JSON 字段）
    // 唯一例外：`lines:true`（1.1.50 起，只给 CLI / 技能这种程序读的入口）—— 它们要行框做定位，
    // 而工具面的模型侧不需要这份（文字里已有坐标，重复只花 token）。
    // B2：行被 cap 掉时正文已有「还有 N 行」，但**一个字都没进 meta** —— 统一标成 partial（reason=lines）。
    const ocrShown = Math.min(Number(result.lineCount) || 0, ocrCap(args.maxLines));
    const ocrAll = Number(result.lineCount) || 0;
    const partial = ocrAll > ocrShown ? partialOf('lines', ocrShown, ocrAll) : null;
    return {
      text: ocrText(result, args.maxLines),
      images,
      meta: { ...result, partial, lines: args.lines === true ? result.lines : undefined, image: undefined },
    };
  }

  // ---- 模板匹配（1.1.50）：图标 + 区域框 → 坐标 + 分数，阈值当自证 ----
  // 为什么单独一档：BOS 属性面板的小图标 OCR 会认成「日」「□」，UIA 只给 NodeN；
  // 而「这个图标长什么样」比「这几个字念什么」稳得多。分数不到阈值就**不给坐标**，这样调用方
  // 只能照实说「没找到」，不会退化成猜坐标点一下。
  if (action === 'template') {
    const engine = getEngine(state, settings);
    const target = windowTarget(args);
    const tplPath = typeof args.template === 'string' ? args.template.trim() : '';
    if (!tplPath) {
      return {
        text: 'template ✗ BAD_ARGS · 要给 `template`（图标 PNG 的绝对路径）。'
          + '模板就从同一屏截图里抠一块，尺寸按屏幕像素，别放大缩小。',
        meta: { ok: false, error: 'BAD_ARGS' },
      };
    }
    const region = normalizeRegion(args.region);
    if (!region.ok) return { text: `template ✗ ${region.code} · ${region.message}`, meta: { ok: false, error: region.code } };
    if (!existsSync(tplPath)) {
      return { text: `template ✗ TEMPLATE_NOT_FOUND · 找不到这个文件：${tplPath}`, meta: { ok: false, error: 'TEMPLATE_NOT_FOUND' } };
    }
    const shot = await engine.screenshot({
      ...target,
      scope: args.scope === 'desktop' ? 'desktop' : 'window',
      activate: args.activate === true,
    });
    if (!shot.ok) return { text: `template ✗ ${shot.error} · ${HINTS[shot.error] ?? ''}${shot.detail ? ` · ${short(shot.detail, 300)}` : ''}`.trim(), meta: shot };
    const bounds = shot.bounds ?? { x: 0, y: 0, w: 0, h: 0 };
    const scale = Number(shot.imageScale) > 0 ? Number(shot.imageScale) : 1;
    const hay = grayFromPngFile(shot.path);
    // 模板按屏幕原尺寸截；图被缩过（maxWidth）就先按同一比例缩模板，否则尺寸对不上会必然 0 分
    const needle = rescaleGray(grayFromPngFile(tplPath), 1 / scale);
    const imgRegion = {
      x: (region.rect.x - bounds.x) / scale,
      y: (region.rect.y - bounds.y) / scale,
      width: region.rect.width / scale,
      height: region.rect.height / scale,
    };
    const threshold = Number.isFinite(Number(args.threshold)) ? Number(args.threshold) : 0.9;
    const got = matchTemplate({
      hay,
      needle,
      region: imgRegion,
      threshold,
      maxMatches: Number(args.maxMatches) || 3,
    });
    if (!got.ok) {
      const hint = TEMPLATE_HINTS[got.error] ?? '换一张按屏幕原尺寸截的图标，或把区域收到图标所在的那一小块。';
      return {
        text: `template ✗ ${got.error} · ${got.detail ?? ''}\n${hint}`.trim(),
        meta: { ok: false, error: got.error, ...got },
      };
    }
    const lineOf = (m) => `- @(${bounds.x + Math.round(m.x / scale)},${bounds.y + Math.round(m.y / scale)}) `
      + `${Math.round(m.width * scale)}×${Math.round(m.height * scale)} · ${m.score.toFixed(3)}`;
    const head = `template ${got.matches.length > 0 ? '✓' : '✗'} 最佳 ${got.best.toFixed(3)} · 阈值 ${got.threshold}`
      + ` · 区域 ${Math.round(region.rect.width)}×${Math.round(region.rect.height)}`
      + ` · 模板 ${Math.round(needle.w * scale)}×${Math.round(needle.h * scale)}`;
    if (got.matches.length === 0) {
      return {
        text: [
          head,
          `- 一个坐标都不给：没到阈值就是「不是它」（找到的最高分在 ${got.scanned.coarseCandidates > 0 ? '粗搜候选' : '固定网格'}里）`,
          '- 下一步：另截一张模板（图标必须整块在图里）、把区域收到图标附近；**别先降阈值**去凑',
        ].join('\n'),
        // ok:false 是故意的：没到阈值 = 「不是它」。回执里带着最高分（best）当证据，
        // 但**不出坐标**，这样下一步不可能顺手按它点一下 —— 点错比多跑一步贵得多。
        meta: { ok: false, error: 'TEMPLATE_NO_MATCH', matched: false, ...got, screenshot: shot.path },
      };
    }
    return {
      text: [head, ...got.matches.map(lineOf)].join('\n'),
      meta: { ok: true, matched: true, ...got, screenshot: shot.path },
    };
  }

  if (action === 'status') {
    const see = state.see;
    let st = see ? see.status() : { running: false, quality: settings.quality, fps: settings.fps, screen: null, frames: 0, uptimeMs: 0 };
    // 还没探过就现问一次后端：status 这一行是「拿什么数反算坐标」的唯一出处，不能给旧数
    if (!st.screen) {
      const probe = await probeScreenSize(state, settings);
      if (probe) st = { ...st, screen: probe };
    }
    const engine = state.engine;
    const lines = [
      `采集：${st.running ? '在跑' : '停着'} · ${st.quality} 档 · ${st.fps}fps · 已攒 ${st.frames} 帧`,
      `屏幕：${describeScreen(st.screen)}`,
      `引擎：${engine ? '已就绪' : '未启动（第一次 act 时才起）'}`,
      `设置：验证 ${settings.verifyByDefault ? '默认开' : '默认关'} · 验证窗口 ${settings.verifyMs}ms · 空闲 ${settings.idleStopSec ? `${settings.idleStopSec}s 自动停` : '不停'}`,
    ];
    return { text: lines.join('\n'), meta: { ok: true, see: st } };
  }

  if (action === 'stop') {
    if (state.see) { try { await state.see.stop(); } catch { /* 已经停了 */ } }
    if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null; }
    return { text: '采集停了。下次 watch 会重新起（约 0.3~0.6s 冷启）。', meta: { ok: true } };
  }

  const see = getSee(state, settings);

  // ---- wait（0.17.0）：在一次调用里等到条件成立，到点带回证据 ----
  if (action === 'wait') {
    const norm = normalizeUntil(args.until);
    if (!norm.ok) return { text: `wait ✗ ${norm.code} · ${norm.message}`, meta: { ok: false, error: norm.code } };
    const { until } = norm;
    const { timeoutMs, intervalMs } = normalizeWaitOptions(args);
    const target = windowTarget(args);
    const engine = getEngine(state, settings);
    const scope = args.scope === 'desktop' ? 'desktop' : 'window';

    const probe = async ({ budget }) => {
      if (until.type === 'pixel-change') {
        const seconds = Math.max(0.05, Math.min(budget, Math.max(intervalMs, 400)) / 1000);
        const sheet = await see.watch({ seconds, untilChanged: true, signal });
        if (signal?.aborted) return { hit: false };
        touchIdle(state, settings);
        if (!sheet) return { hit: false, fatal: 'SEE_UNAVAILABLE', reason: '采集没画面（ffmpeg 缺失/已停）：改用 act 的 UIA 判据，或 see status 查' };
        return { ...changeCondition(sheet, until.region), sheet };
      }
      if (until.type === 'window-appears') {
        // 标题必须作为**窗口目标**传给后端：只把字塞进 query 的话，后端会退化成
        // 「在当前前台窗口里找」（实测：等一个不存在的标题 106ms 就报了命中）——
        // 传 windowTitle 才有 WINDOW_NOT_FOUND 这个「还没出现」的信号。
        const res = await engine.find({
          ...target,
          windowTitle: until.text,
          query: '',
          maxResults: 1,
          maxNodes: 40,
          treeTimeoutMs: Math.min(2000, Math.max(500, Math.round(budget))),
        });
        return { ...windowCondition(res, until.text, until.absent), find: res };
      }
      // element-value（0.17.2）：读控件 ValuePattern，稳过 OCR 认数；控件不实现 Value 时退回 OCR 看画面
      if (until.type === 'element-value') {
        let info = null;
        if (until.id) {
          try {
            info = await engine.elementValue(until.id);
          } catch (error) {
            // id 过期重试同一个 id 永远等不到 —— 当场结束并说清换什么，别让它熬满 timeout
            if (error?.code === 'STALE_ID') {
              return { hit: false, fatal: 'STALE_ID', reason: '控件 id 过期（元素被重建）：改给 query，或重新 find 再等' };
            }
            return { hit: false, reason: `读控件值失败：${error?.message ?? error}` };
          }
        } else {
          const found = await engine.find({
            ...target,
            query: until.query,
            maxResults: 3,
            maxNodes: 60,
            treeTimeoutMs: Math.min(2000, Math.max(500, Math.round(budget))),
          });
          const items = found.items ?? [];
          if (!items.length) return { hit: false, reason: `没找到控件「${until.query}」` };
          // query 常同时命中标签/画出来的文字和输入框（记事本实测：先命中的是 TextBlock，只有 Name 没有 Value）。
          // 所以一个个试，**优先能读值的那一个**；都不行才拿第一个去走 OCR 回退。
          for (const item of items) {
            try {
              const candidate = await engine.elementValue(item.id);
              if (!info) info = candidate;
              if (candidate.hasValuePattern && candidate.value !== null) { info = candidate; break; }
            } catch { /* 读不了就试下一个 */ }
          }
          if (!info) return { hit: false, reason: `找到 ${items.length} 个「${until.query}」候选，但都读不了值` };
        }
        const cond = valueCondition(info, until.text, until.absent);
        if (cond.hit) return { ...cond, element: info };
        if ((cond.how === 'no-value-pattern' || cond.how === 'no-value') && until.text) {
          const ocr = await engine.ocr({ ...target, scope, query: until.text, maxLines: 60 });
          if (ocr.ok === false) return { hit: false, fatal: 'OCR_FAILED', reason: `OCR 失败：${ocr.error ?? '未知'}` };
          // 回退时**不拿元素 rect 当区域**：UIA 矩形与 OCR 词框实测差几十像素（记事本 2026-11-12：
          // rect x=89、OCR 框 x=155），拿它当区域会把「明明输进去了」判成「不在指定区域」。
          // 只在调用方自己给了 region 时才限区域。
          const seen = textCondition(ocr, until.text, until.region);
          // absent 的 OCR 回退也要反过来：画面上一拍读不到这行字才算等到（0.33.0）
          const hit = until.absent ? !seen.hit : seen.hit;
          const reason = until.absent
            ? (seen.hit ? `画面上还有「${until.text}」` : '画面上已经看不到这行字')
            : seen.reason;
          return { hit, how: 'ocr-fallback', value: cond.value, reason, evidence: seen.evidence, element: info, ocr };
        }
        if (cond.how === 'no-value-pattern' && until.absent && !until.text) {
          // 等「框被清空」但读不到值：OCR 也没法证明「空」—— 立刻说清，别耗满超时
          return { hit: false, fatal: 'CANNOT_VERIFY_EMPTY', reason: '这个控件读不到值，没法判断它是不是被清空了：改等画面上的具体文字（text-disappears），或给 text 等某个值消失' };
        }
        return { ...cond, element: info };
      }
      // text-appears / text-disappears：OCR 一拍读一次
      const wanted = Array.isArray(until.texts) && until.texts.length > 1 ? until.texts : null;
      // texts 任一条：不带 query 一次读全屏字，逐条比对（成功/失败横幅同时等）；
      // 单条仍按 query 命中（带词框，更快）。
      const result = await engine.ocr({ ...target, scope, query: wanted ? '' : until.text, maxLines: 60 });
      if (result.ok === false) {
        return { hit: false, fatal: 'OCR_FAILED', reason: `OCR 失败：${result.error ?? '未知'}` };
      }
      const cond = wanted ? textsCondition(result, wanted, until.region) : textCondition(result, until.text, until.region);
      if (until.type === 'text-appears') return { ...cond, ocr: result };
      // 消失：确认「找不到了」才算命中（OCR 失败在上面已被拦掉）
      return { hit: !cond.hit, evidence: cond.evidence, reason: cond.hit ? cond.reason : '这行字已经不在了', ocr: result };
    };

    const res = await runWait({ until, timeoutMs, intervalMs, probe, signal });
    if (signal?.aborted || res.aborted) return seeCancelled('wait', res.waitedMs);
    touchIdle(state, settings);
    if (!res.triggered) {
      return {
        text: `wait ✗ ${res.code} · ${describeWaitFailure(res)} · 下一步：\`see({action:"shot"})\` 看现场、或换 act 的 UIA 判据；同一个 wait 别原样重试`,
        meta: { ok: false, error: res.code, waitedMs: res.waitedMs, ticks: res.ticks, until: res.until, reason: res.last?.reason ?? null },
      };
    }
    const lines = [`wait ✓ ${(res.waitedMs / 1000).toFixed(1)}s · ${describeUntil(until)}（${res.ticks} 次探针）`];
    const ev = res.last ?? {};
    if (until.type === 'pixel-change') {
      const b = ev.bbox;
      lines.push(b ? `变化 屏幕(${b.x},${b.y},${b.w}×${b.h})` : '画面变了（后端没给变化框）');
      if (ev.sheet?.text) lines.push(ev.sheet.text.split('\n').slice(-2).join('\n'));
    } else if (until.type === 'window-appears') {
      const r = ev.windowRect;
      if (until.absent) lines.push('这个标题的窗口已经关了');
      else lines.push(r ? `窗口矩形 屏幕(${r.x},${r.y},${r.w}×${r.h})` : '窗口已出现（后端没给矩形）');
    } else if (until.type === 'text-disappears') {
      lines.push('这行字已经不在了');
    } else if (until.type === 'element-value') {
      // 读的是控件里的字符串，把「读到的值」和「怎么读的」都摊开：OCR 回退与真值命中不是一回事
      const name = ev.element?.name ? `（${short(String(ev.element.name), 24)}${ev.element.controlType ? ` [${ev.element.controlType}]` : ''}）` : '';
      const shown = ev.value === null || ev.value === undefined ? '（读不到值）' : ev.value === '' ? '（现在为空）' : `「${short(String(ev.value), 40)}」`;
      if (ev.how === 'ocr-fallback') {
        lines.push(until.absent
          ? `控件没有 ValuePattern → 退回 OCR 看画面，${short(String(until.text ?? ''), 40)} 已经看不到了${name}`
          : `控件没有 ValuePattern → 退回 OCR 看画面，命中「${short(String(ev.evidence?.text ?? until.text ?? ''), 40)}」${name}`);
      }
      else if (ev.how === 'masked') lines.push(`密码框（只比长度 ${ev.value?.length ?? '?'} 字）${name}`);
      else lines.push(`控件值${shown}${name}${until.absent ? '（已经不是原来那个了）' : ''}`);
    } else if (ev.evidence) {
      const e = ev.evidence;
      const where = Number.isFinite(e.x) && Number.isFinite(e.y)
        ? ` @(${e.x},${e.y})${Number.isFinite(e.w) && Number.isFinite(e.h) ? ` ${e.w}×${e.h}` : ''}`
        : '';
      lines.push(`命中「${short(e.text, 40)}」${where}`);
    }
    let images = [];
    if (args.image === true) {
      await hideHintForScreenShot(state, settings, scope);
      const shot = await engine.screenshot({ ...target, scope, maxWidth: Number(args.maxWidth) || undefined });
      if (shot.ok) images = await attachPng(host, shot.path, `wait-${Date.now()}`);
    }
    return { text: lines.join('\n'), images, meta: { ok: true, triggered: true, waitedMs: res.waitedMs, ticks: res.ticks, until: res.until, changeBBox: ev.bbox ?? null, windowRect: ev.windowRect ?? null, evidence: ev.evidence ?? null, which: ev.which ?? null, value: until.type === 'element-value' ? ev.value ?? null : undefined, how: until.type === 'element-value' ? ev.how ?? null : undefined } };
  }

  if (action === 'peek') {
    const sheet = await see.peek();
    touchIdle(state, settings);
    if (!sheet) {
      // 裸 `see` 落到这里时别只会说「没有」：直接把此刻的画面抓一张给他，
      // 免得模型再问一轮（一轮 = 几秒 + 一次往返）。
      if (barePeek) {
        const shot = await runSeeCore(host, state, settings, { ...args, action: 'shot' });
        return { ...shot, text: `${shot.text}\n（刚打开 / 刚交完，手里还没有现成的一帧，所以直接抓了一张。）` };
      }
      return { text: '手上没有现成画面（刚打开或刚交完，下一张还在攒）。要此刻就调 `watch`。', meta: { ok: false } };
    }
    const images = await attachSheet(host, sheet);
    // 裸 `see` 的回执要交代「这是哪一刻的画面」+ 下一步怎么要更新的
    const hint = barePeek
      ? '\n\n（这是**最近一帧**的现成文字，没有再抓屏。要看此刻的画面用 `see shot`（带图）/`see ocr`（要逐个字）；要等画面变化再回话用 `see watch`。）'
      : '';
    return { text: `${sheet.text}${hint}`, images, meta: { ok: true, peek: true, bare: barePeek } };
  }

  // process：**等满一段**再看（装软件、跑导入、长加载这类有开始有结束的过程）
  if (action === 'process') {
    const asked = Number(args.seconds);
    const seconds = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 600) : 30;
    const askedSheets = Math.trunc(Number(args.maxSheets));
    const maxSheets = Number.isFinite(askedSheets) && askedSheets > 0 ? Math.min(askedSheets, MAX_PROCESS_SHEETS) : 4;
    const res = await see.process({ seconds, maxSheets, signal });
    if (signal?.aborted) return seeCancelled('process');
    touchIdle(state, settings);
    if (!res) {
      return {
        text: '过程观察 ✗ · 采集停了，这一段什么都没看到。先 `see status`；要重开采集就 `see stop` 再 `see watch`（会重新起）。',
        meta: { ok: false, error: 'NO_CAPTURE' },
      };
    }
    const images = [];
    for (const s of res.sheets) images.push(...await attachSheet(host, s));
    // B2：帧数少给了就明说（见 framesPartial 的注释），别让「4 帧」冒充「整段」。
    const partial = framesPartial(askedSheets, res);
    const clamped = Number.isFinite(askedSheets) && askedSheets > MAX_PROCESS_SHEETS
      ? `\n（一次最多 ${MAX_PROCESS_SHEETS} 帧：要 ${askedSheets} 帧得把这段拆成几段各跑一次）`
      : '';
    return {
      text: partial ? `${res.text}\n${partialLine(partial)}${clamped}` : `${res.text}${clamped}`,
      images,
      meta: { ok: true, partial, watched: res.watched, total: res.total, delivered: res.sheets.length },
    };
  }

  // watch（默认）
  const askedSeconds = Number(args.seconds);
  /**
   * 上限 30s → 300s（2026-12-01）：看「装完一个软件 / 跑完一批导入」本来就超过 30 秒。
   * 再长就别用 watch 了 —— 用 `process`（等满一段、一次交付），轮询 watch 会漏中间的空档。
   */
  const seconds = Number.isFinite(askedSeconds) && askedSeconds >= 0 ? Math.min(askedSeconds, 300) : 3;

  /**
   * 区域订阅（2026-12-07）：`region` 用屏幕像素——只在它里面判「变没变」，
   * 别处的动画 / 时钟 / 光标不再把 watch 唤醒。交付图仍是整屏（裁图会改坐标口径，
   * 单独做；要省 token 用 `shot` 带 `region`）。
   */
  let within = null;
  if (args.region !== undefined && args.region !== null && args.region !== '') {
    const region = normalizeRegion(args.region);
    if (!region.ok) return { text: `watch ✗ ${region.code} · ${region.message}`, meta: { ok: false, error: region.code } };
    // 键名要转：pickChange 读 {x,y,w,h}，region.rect 是 {x,y,width,height}（见 regionToWithin 的注释）
    within = regionToWithin(region.rect);
  }

  /**
   * `maxSheets > 1` = 「这一段多看几帧」。watch 的语义是「一变就交、尽早返回」，
   * 与「等满一段、多帧拼一起」冲突 —— 直接按 `process` 收段（同一段代码，不另写一份）。
   */
  const askedWatchSheets = Math.trunc(Number(args.maxSheets));
  if (Number.isFinite(askedWatchSheets) && askedWatchSheets > 1) {
    const res = await see.process({ seconds: Math.min(Math.max(0.5, seconds), 600), maxSheets: Math.min(askedWatchSheets, MAX_PROCESS_SHEETS), signal });
    if (signal?.aborted) return seeCancelled('watch');
    touchIdle(state, settings);
    if (!res) {
      return {
        text: '过程观察 ✗ · 采集停了，这一段什么都没看到。先 `see status`；要重开采集就 `see stop` 再 `see watch`（会重新起）。',
        meta: { ok: false, error: 'NO_CAPTURE' },
      };
    }
    const images = [];
    for (const s of res.sheets) images.push(...await attachSheet(host, s));
    const partial = framesPartial(askedWatchSheets, res);
    return {
      text: `watch（要 ${askedWatchSheets} 帧 → 按 process 收段，等满 ${res.watched.toFixed(1)}s）\n${res.text}${partial ? `\n${partialLine(partial)}` : ''}`,
      images,
      meta: { ok: true, partial, watched: res.watched, total: res.total, delivered: res.sheets.length },
    };
  }

  const watchT0 = Date.now();
  const sheet = await see.watch({ seconds, within, signal });
  if (signal?.aborted) return seeCancelled('watch');
  const waited = (Date.now() - watchT0) / 1000;
  touchIdle(state, settings);
  if (!sheet) return { text: seeResultText(null, { seconds }), meta: { ok: false } };
  const images = await attachSheet(host, sheet);
  /*
   * 等得久（>10s）才多解释一句：模型看到「我说了 60 秒，它 3 秒就回了」会以为被截断。
   * 以前这里还带一个 `minFrames` 参数（攒够 N 帧提前收）—— 实测是错的：管线一张图要
   * 攒 ≥3 帧**且**距首帧 ≥15s 才 flush，所以「15 秒内攒够 3 帧」根本不可能，它只会
   * 静默等满超时。删掉，别给人一个不生效的旋钮。
   */
  const procHint = seconds > 10
    ? `\n（watch：只看了 ${waited.toFixed(1)}s、${sheet.frames?.length ?? 0} 帧。`
      + `要看一整段过程用 \`see process\` —— 它等满 \`seconds\` 并把多段一次交付。）`
    : '';
  const fpLine = sheet.fingerprint
    ? `\n指纹 ${sheet.fingerprint}（同一屏的指纹不变：判「还是这一屏」用它，不用再要图）`
    : '';
  return { text: `${sheet.text}${procHint}${fpLine}`, images, meta: { ok: true, seconds, waited, changed: sheet.changed, fingerprint: sheet.fingerprint ?? null } };
}
