/**
 * exec.mjs —— core 的执行支撑（0.19.0 抽取第一步）。
 *
 * 内容全部**原样搬**自 `src\index.js`（0.18.1）：运行期状态、引擎/采集的懒启动、屏幕尺寸探测、
 * 空闲自动停、窗口目标换算、共享文本（`short` / `blockersText`；`HINTS` 在 `error-hints.mjs` 再导出）。
 *
 * 为什么单独一个文件：这些函数 `see` / `act` / `browser` 三条路径共用，而 `run-see.mjs` 已经搬出去了 ——
 * 留在 `index.js` 里就得反向 import，形成环。这里只放「宿主无关」的实现：不碰 ctx、不读日志、不引 config.js。
 * 详见 docs\独立执行端-MCP-设计.md §2.2（抽取四步的第 3 步）。
 */
import { createEngine } from '../engine/uia.mjs';
import { clearLatch, escLatchPath, readLatch, STOPPED_TEXT, StopWatch } from '../engine/esc.mjs';
import { createSee } from '../see/see.mjs';
import { setScreenSize } from '../see/vendor/display.js';
import { parseWindowId } from './window-id.mjs';

/** 名字截断：find 结果里控件名可能很长（一条 URL、一段正文），全带上会撑爆一行。 */
export function short(text, max = 32) {
  const s = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!s) return '(无名)';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** 运行期状态：两个引擎都是懒起的，谁先被用到谁起。 */
export function createState() {
  return {
    engine: null,
    see: null,
    browser: null,
    idleTimer: null,
    disposed: false,
    /** 用户按 Esc 的监听：动作期间和停止信号赛跑。 */
    esc: new StopWatch(),
    /** 最近一次「用户断开控制」的信息（status 会带出去）。 */
    lastStop: null,
    /** 谁在动手（Esc 停止时记归属，arm 用它判「是不是本人」）。 */
    actingOwner: '',
    stoppedOwner: null,
  };
}

/** UIA 引擎：懒起；配置项传函数 = 活设置，插件页改完下一次动作就生效。 */
export function getEngine(state, settings) {
  state.engine ??= createEngine({
    psPath: settings.psPath || undefined,
    timeoutMs: settings.engineTimeoutMs,
    // 传函数 = 活设置：插件页里开关蓝框，下一次动作立刻生效
    overlay: () => settings.overlay,
    // 预热时要不要连提示层进程一起养：Esc 和蓝框都关了就没必要（那个进程只服务于这两件事）
    warmOverlay: () => settings.esc !== false || settings.overlay !== false,
    overlayTtlMs: () => settings.overlayTtlMs,
    // 认字引擎（0.51.0）：活设置，设置页改成 system / paddle 之后下一次 ocr 就换路
    ocrEngine: () => settings.ocrEngine,
    // 打字守卫（0.95.0）：默认开 —— 人在输入框里打字时，不抢前台、不发真实输入。
    // 传函数 = 活设置，设置页关掉下一次动作就放行；force:true 仍可单次越过。
    typingGuard: () => settings.typingGuard !== false,
    typingGuardQuietMs: () => settings.typingGuardQuietMs,
    typingGuardWaitMs: () => settings.typingGuardWaitMs,
    escLatchPath: escLatchPath(),
    // 提示层进程直接装了全局键盘钩子：Esc 一按它先知道，这里立刻掐掉在跑的动作
    onUserStop: (info) => {
      state.lastStop = info ?? { at: Date.now(), reason: 'escape' };
      // ④ Esc 归属：被停的是「当时正在动手的那条会话」；别的会话来 arm 不该把它放行。
      state.stoppedOwner = state.actingOwner ?? null;
      try { state.esc.fire(state.lastStop); } catch { /* 监听器异常不影响停止 */ }
      try { state.engine?.interrupt('escape'); } catch { /* 进程可能已经没了 */ }
    },
  });
  return state.engine;
}

/** 连续采集：懒起；`screenProbe` 让采集进程用 UIA 后端量的物理像素（见 probeScreenSize）。 */
export function getSee(state, settings) {
  state.see ??= createSee({
    quality: settings.quality,
    fps: settings.fps,
    ffmpegPath: settings.ffmpegPath || undefined,
    // 屏幕物理分辨率优先问 UIA 后端：ffmpeg gdigrab 在 DPI 虚拟化语境里只报逻辑尺寸
    screenProbe: () => probeScreenSize(state, settings),
  });
  return state.see;
}

/** `see status` 的「屏幕」一行：数值 + 出处；探不到就明说未知，绝不猜一个数。 */
export function describeScreen(screen) {
  if (!screen || !(screen.w > 0) || !(screen.h > 0)) return '未知（探不到就只能在 UIA 里用元素 id）';
  return `${screen.w}×${screen.h}（物理像素，坐标反算用它 · 来自 ${screen.via || '探测'}）`;
}

/**
 * 屏幕物理分辨率（屏幕坐标的唯一基准）。
 * 为什么不用 ffmpeg 那一行：它是 DPI 虚拟化后的逻辑尺寸（本机把 2160×1440 报成
 * 1920×1080），当物理像素用会让截图坐标整体偏 12.5%。后端 `screen_info` 给 `physical`，
 * 并在后端内部拿 UIA 桌面矩形当裁判决定要不要乘 DPI（0.27.3：后端已 DPI-aware 时
 * 再乘一次就是双重缩放，实测报成 3240×2160）；拿不到就返回 null，让上层说「未知」而不是猜一个数。
 */
export async function probeScreenSize(state, settings) {
  try {
    const engine = getEngine(state, settings);
    const info = await engine.screenInfo();
    const p = info?.physical;
    const w = Math.round(Number(p?.w));
    const h = Math.round(Number(p?.h));
    if (w > 0 && h > 0) {
      const scr = { w, h, via: String(p.via || 'uia-dpi') };
      // 同一份缓存交给 see（display.js 是模块级缓存）：截图坐标反算与 status 用同一个数
      try { setScreenSize(scr); } catch { /* 老版本没有这个导出 */ }
      return scr;
    }
  } catch { /* 后端没起 / 老后端没这个动作：退回 ffmpeg 探测 */ }
  return null;
}

/** 采集空闲自动停：每次用到采集就重置计时，省掉常驻 ffmpeg 的 CPU。 */
export function touchIdle(state, settings) {
  if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null; }
  const sec = settings.idleStopSec;
  if (!sec || state.disposed) return;
  state.idleTimer = setTimeout(() => {
    state.idleTimer = null;
    if (state.see) void state.see.stop().catch(() => {});
  }, sec * 1000);
  state.idleTimer.unref?.();
}

/** 同进程模态窗（后端 Get-ModalBlockers 的结果）→ 一句「谁挡着」。 */
export function blockersText(list) {
  return (Array.isArray(list) ? list : [])
    .map((b) => `「${short(b?.title || `hwnd ${b?.hwnd ?? '?'}`, 18)}」(${b?.x ?? '?'},${b?.y ?? '?'} ${b?.w ?? '?'}×${b?.h ?? '?'})`)
    .join(' / ');
}

/** 失败码 → 下一步建议：真源在 `error-hints.mjs`；这里再导出，保持既有 import 面不变。 */
export { HINTS } from './error-hints.mjs';

/**
 * 把「我要在哪个窗口里找」翻成后端的窗口目标。
 *
 * UIA find 默认只扫前台窗口；后端认 nativeWindowHandle / processId，windowTitle 只按真实标题匹配
 * （中文系统里记事本的标题也可能是英文 "Notepad"）。windowId 的各种形状统一在 window-id.mjs 解析。
 */
export function windowTarget(args) {
  const target = {};
  const id = parseWindowId(args.windowId);
  if (id?.hwnd > 0) target.nativeWindowHandle = id.hwnd;
  if (id?.pid > 0) target.processId = id.pid;
  if (Number.isFinite(Number(args.pid)) && Number(args.pid) > 0) target.processId = Math.trunc(Number(args.pid));
  if (typeof args.windowTitle === 'string' && args.windowTitle.length > 0) target.windowTitle = args.windowTitle;
  return target;
}

// 抽取第三步（0.19.0）：Esc 门禁文案 / 断开判定 / 工具出口从 index.js 搬来 —— runAct、runBrowser 都要用，
// 而 core 不能反向 import index.js。（pruneJson 是 plain 的零件，一起搬。）
/** Esc 标记存在时，写动作的统一回复（形状和普通失败一致，便于模型按 error 分支）。 */
export function stoppedText(latch) {
  const when = latch?.at ? new Date(latch.at).toLocaleTimeString('zh-CN', { hour12: false }) : '刚刚';
  return `${STOPPED_TEXT}\n（用户在 ${when} 按的 Esc）`;
}

/**
 * 测试专用：`SendInput`/`SendKeys` 发的 Esc 也认（真实按键才不带 LLKHF_INJECTED）。
 * 真机永远走 false —— 否则别的程序「模拟」一个 Esc 就能替你断开控制。
 */
export const escAcceptInjected = () => process.env.DSHEH_ESC_TEST === '1';

/** 当前是不是「已被用户断开控制」：标记文件存在 = 断开。 */
export function readStop(state, settings) {
  const latch = readLatch();
  if (!latch) return null;
  // 兜底：事件不可用时可以配「N 秒后自动恢复」，避免一直卡在断开状态
  const resumeSec = Number(settings.escResumeSec) || 0;
  if (resumeSec > 0 && latch.at + resumeSec * 1000 < Date.now()) {
    clearLatch();
    state.esc.reset();
    return null;
  }
  return latch;
}

/**
 * 深度删掉 `undefined`（和 NaN/Infinity），让返回的 `meta` 是 lossless JSON。
 *
 * 为什么必须做（2026-11-09 实测踩到）：宿主对工具输出做 lossless JSON 校验，
 * `{ ok: true, ...shot, path: undefined }` 这种"占位为 undefined"的写法会被直接拒绝，
 * 报 `tool "see" returned invalid output: value is not lossless JSON` —— 而且
 * 本地 node 里 `JSON.stringify` 会把 undefined 键悄悄丢掉，测试根本抓不到，只有真机才炸。
 */
export function pruneJson(value) {
  if (Array.isArray(value)) return value.map(pruneJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = pruneJson(v);
    }
    return out;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return undefined;
  return value;
}

/** 工具返回值统一出口：文本原样，meta 过一遍 pruneJson。 */
export function plain(value) {
  if (!value || typeof value !== 'object') return value;
  const out = { ...value };
  if ('meta' in out) out.meta = pruneJson(out.meta) ?? {};
  return out;
}

/** 收工：停采集、退浏览器、退引擎（幂等；独立端 CLI / MCP 收尾也走这里）。 */
export async function releaseAll(state) {
  // `SEEACT_DEBUG_EXIT=1`：三段各打一条时间戳（查「收尾卡在哪一段」用，平时零输出）。
  const debug = process.env.SEEACT_DEBUG_EXIT === '1';
  const mark = (text) => { if (debug) process.stderr.write(`[exit] ${new Date().toISOString().slice(11, 23)} releaseAll ${text}\n`); };
  if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null; }
  const see = state.see;
  const engine = state.engine;
  const browser = state.browser;
  state.see = null;
  state.engine = null;
  state.browser = null;
  if (see) { mark('see.stop 开始'); try { await see.stop(); } catch { /* 已经停了 */ } mark('see.stop 完成'); }
  if (browser) { mark('browser.dispose 开始'); try { await browser.dispose(); } catch { /* 浏览器可能已经退了 */ } mark('browser.dispose 完成'); }
  if (engine) { mark('engine.dispose 开始'); try { await engine.dispose(); } catch { /* 进程可能已经没了 */ } mark('engine.dispose 完成'); }
}
