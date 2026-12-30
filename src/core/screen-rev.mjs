/**
 * screen-rev.mjs —— 画面版本（screenRev，2.29.x · P0）：把「看过之后画面变了就别动手」做成一条可核对的凭据。
 *
 * 为什么不是 point-gate / STALE_ID / STALE_SNAPSHOT 的又一个别名：
 *   · STALE_ID 管的是「元素 id 在 UIA 树里还在不在」——窗口标题改了、焦点换了它照样放行；
 *   · STALE_SNAPSHOT 管的是「浏览器编号快照」——只覆盖 DOM 快照，桌面 UIA 没这一说；
 *   · point-gate 管的是「这一点上是不是我要点的那个字」——只看落点那一格。
 *   screenRev 管的是「**你上次看的那一屏现在还是不是那一屏**」：前台窗 + 焦点控件（桌面）/ 页面指纹（网页）。
 *   写动作派发前比对：对不上就一个键都不发，回 STALE_SCREEN。
 *
 * 设计口径（2026-12-25）：
 *   1. 校验以**身份哈希**为准，不要求 rev 是最新一次观测 —— 连看两版、画面没变，第一版的 rev 照样能用
 *      （跨会话/并发观察不误伤）。
 *   2. 探针不可用（引擎没有 focusedElement / 老后端 / 浏览器拿不到指纹）时：**不发 rev**，写动作照旧
 *      放行（老行为）；但调用方**显式**带了 rev 又核不了 → fail-closed，回 STALE_SCREEN。
 *   3. 观察回执自动把 rev 挂进 meta.screenRev 并在文本末尾写一行；写动作成功后自动重采、重绑 fence，
 *      所以「这一步自己把界面改了」不会被下一步误报。
 *   4. 桌面身份不含 cursor/mouse —— 鼠标挪动不算画面变了；网页身份用引擎 fingerprint（URL/标题/节点数/文本哈希/状态/对话框）。
 */
import { createHash } from 'node:crypto';
import { STALE_SCREEN_HINT } from './error-hints.mjs';
export { STALE_SCREEN_HINT };

export const STALE_SCREEN = 'STALE_SCREEN';
export const SCREEN_REV_PREFIX = 'sr1';

const TOKEN_RE = /^sr1\.(uia|web)\.([0-9a-f]{8})$/;


/** 稳定的序列化（键排序）：同一身份对象无论键序都得到同一哈希。 */
export function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/** 身份 → 8 位十六进制摘要（sha1 前 8 位）。 */
export function hash8(identity) {
  return createHash('sha1').update(stableStringify(identity)).digest('hex').slice(0, 8);
}

const strOrNull = (v) => (v === undefined || v === null ? null : String(v));
const numOrNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** 归一矩形：后端给 {x,y,w,h} 或 {x,y,width,height} 都认；一个数都没有回 null。 */
function rectOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = numOrNull(raw.x ?? raw.X);
  const y = numOrNull(raw.y ?? raw.Y);
  const w = numOrNull(raw.w ?? raw.width ?? raw.Width);
  const h = numOrNull(raw.h ?? raw.height ?? raw.Height);
  if (x === null && y === null && w === null && h === null) return null;
  return { x, y, w, h };
}

/**
 * 桌面画面身份：前台窗（句柄/进程/标题）+ 焦点控件（类型/automationId/名字/值/矩形）。
 * **不含 cursor / mouse / at** —— 鼠标挪一下不算画面变了。
 * sample 形状来自 engine.focusedElement() 的返回值（{ok,foreground:{…},focused:{…}}）。
 */
export function uiaIdentity(sample) {
  if (!sample || typeof sample !== 'object') return null;
  const fg = sample.foreground && typeof sample.foreground === 'object' ? sample.foreground : null;
  const fo = sample.focused && typeof sample.focused === 'object' ? sample.focused : null;
  if (!fg && !fo) return null;
  return {
    v: 1,
    foreground: fg
      ? {
        hwnd: numOrNull(fg.nativeWindowHandle),
        pid: numOrNull(fg.processId),
        title: strOrNull(fg.title),
      }
      : null,
    focused: fo
      ? {
        hwnd: numOrNull(fo.nativeWindowHandle ?? fg?.nativeWindowHandle),
        controlType: strOrNull(fo.controlType),
        automationId: strOrNull(fo.automationId),
        name: strOrNull(fo.name),
        value: strOrNull(fo.value),
        rect: rectOf(fo.rect),
      }
      : null,
  };
}

/**
 * 网页画面身份：浏览器 fingerprint（URL/标题/节点数/文本哈希/状态/对话框）。
 * 只用这几个字段 —— 计时、游标、视口滚动像素之类每帧都变的东西不能进身份，否则 rev 永远对不上。
 */
export function webIdentity(fp) {
  if (!fp || typeof fp !== 'object') return null;
  if (!('url' in fp) && !('title' in fp) && !('hash' in fp)) return null;
  return {
    v: 1,
    url: strOrNull(fp.url),
    title: strOrNull(fp.title),
    nodes: numOrNull(fp.nodes),
    len: numOrNull(fp.len),
    hash: strOrNull(fp.hash),
    states: fp.states === undefined ? null : fp.states,
    dialogs: numOrNull(fp.dialogs),
  };
}

/** 解析版 token；形状不对回 null。 */
export function parseRev(rev) {
  if (typeof rev !== 'string') return null;
  const raw = rev.trim();
  const m = TOKEN_RE.exec(raw);
  if (!m) return null;
  return { surface: m[1], hash: m[2], raw };
}

/** 一个状态上一本（懒挂 state.screenRev，不改 createState 的字段）。 */
export function createScreenRevBook() {
  const fences = { uia: null, web: null };
  return {
    /** 发一版：同一身份得到同一 token；同时把它记成该通道的 fence。 */
    issue(surface, identity) {
      const hash = hash8(identity);
      const rev = `${SCREEN_REV_PREFIX}.${surface}.${hash}`;
      fences[surface] = { rev, hash, at: Date.now() };
      return rev;
    },
    fence(surface) {
      return fences[surface] ?? null;
    },
    clear() {
      fences.uia = null;
      fences.web = null;
    },
  };
}

/** 取/懒建状态上的画面版本账本。 */
export function screenRevBook(state) {
  if (!state || typeof state !== 'object') return createScreenRevBook();
  if (!state.screenRev || typeof state.screenRev.issue !== 'function') state.screenRev = createScreenRevBook();
  return state.screenRev;
}

/** 桌面探针：引擎拿不到/抛错/样本没有前台与焦点 → 不可用（不拦写动作）。 */
export async function probeUia(engine) {
  if (!engine || typeof engine.focusedElement !== 'function') return { available: false };
  let sample;
  try {
    sample = await engine.focusedElement();
  } catch {
    return { available: false };
  }
  const identity = uiaIdentity(sample);
  if (!identity) return { available: false };
  return { available: true, identity };
}

/** 网页探针：浏览器没有 fingerprint / 返回 null / 抛错 → 不可用。 */
export async function probeWeb(browser) {
  if (!browser || typeof browser.fingerprint !== 'function') return { available: false };
  let fp;
  try {
    fp = await browser.fingerprint();
  } catch {
    return { available: false };
  }
  const identity = webIdentity(fp);
  if (!identity) return { available: false };
  return { available: true, identity };
}

/** 给回执文本追加一行 rev（放在末尾，模型读到那一行就知道可以拿它当 screenRev 用）。 */
export function appendRevText(text, rev) {
  const base = typeof text === 'string' ? text : String(text ?? '');
  return `${base}\n画面版本 rev=${rev}`;
}

const SURFACE_NAME = { uia: '桌面', web: '网页' };

function staleDetail({ surface, reason }) {
  const name = SURFACE_NAME[surface] ?? surface;
  if (reason === 'bad-format') return `传来的 screenRev 不是画面版本号（形状应是 sr1.uia.<8位十六进制> 或 sr1.web.<8位十六进制>）`;
  if (reason === 'wrong-surface') return `这是另一条通道的画面版本，不能拿来核对${name}`;
  if (reason === 'probe-unavailable') return `这一刻读不到${name}的前台/焦点或页面指纹，无法核对这一版画面`;
  return `${name}画面在你看过之后变了`;
}

/** 统一的 STALE_SCREEN 回执（零键鼠）。 */
export function staleScreenResult({ action, surface, expected = null, actual = null, reason = 'changed' }) {
  const detail = staleDetail({ surface, reason });
  const label = String(action ?? '').trim();
  return {
    text: `${label ? `${label} ✗ ` : ''}STALE_SCREEN · ${detail}\n${STALE_SCREEN_HINT}`,
    meta: {
      ok: false,
      error: STALE_SCREEN,
      detail,
      screenRev: {
        surface,
        expected: expected ?? null,
        actual: actual ?? null,
        reason,
      },
    },
  };
}

/**
 * 写动作派发前的核对（两种来源）：
 *   · 调用方显式给了 screenRev：必须能解析、通道对得上、探针可用且身份哈希一致（不看它是不是最新观测）；
 *   · 没给：只核对该通道上一次观察绑的 fence（有 fence 才核，探针不可用就不拦）；
 *     `autoFence:false` 时不核 fence —— 给那些**不依赖当前画面**的动作用（launch / close / activate：
 *     目标是窗口或程序本身，画面换了也照样该发；它们带了显式 rev 时仍照核）。
 * 返回 null = 放行；返回回执 = 拒（零键鼠）。
 */
export async function checkWriteScreenRev({ state, surface, action, rev, probe, autoFence = true }) {
  const explicit = rev !== undefined && rev !== null && rev !== '';
  const book = screenRevBook(state);
  if (explicit) {
    const parsed = parseRev(rev);
    if (!parsed) {
      return staleScreenResult({ action, surface, expected: String(rev), reason: 'bad-format' });
    }
    if (parsed.surface !== surface) {
      return staleScreenResult({ action, surface, expected: parsed.raw, reason: 'wrong-surface' });
    }
    const p = await probe();
    if (!p.available) {
      return staleScreenResult({ action, surface, expected: parsed.raw, reason: 'probe-unavailable' });
    }
    const actual = `${SCREEN_REV_PREFIX}.${surface}.${hash8(p.identity)}`;
    if (actual !== parsed.raw) {
      return staleScreenResult({ action, surface, expected: parsed.raw, actual, reason: 'changed' });
    }
    return null;
  }
  if (!autoFence) return null;
  const fence = book.fence(surface);
  if (!fence) return null;
  const p = await probe();
  if (!p.available) return null; // 老后端 / 假引擎：没有观测支持就保持旧行为
  const actual = `${SCREEN_REV_PREFIX}.${surface}.${hash8(p.identity)}`;
  if (actual !== fence.rev) {
    return staleScreenResult({ action, surface, expected: fence.rev, actual, reason: 'changed' });
  }
  return null;
}

/**
 * 观察成功后的记账：探针可用 → 发一版并挂到回执（meta.screenRev + 文本一行）；不可用 → 原样返回。
 * 不改回执的 ok/error —— 观察本身的成败由原来的逻辑决定。
 */
export async function decorateObservation({ state, surface, action, result, probe }) {
  if (!result || typeof result !== 'object') return result;
  const p = await probe();
  if (!p.available) return result;
  const rev = screenRevBook(state).issue(surface, p.identity);
  if (!result.meta || typeof result.meta !== 'object') result.meta = {};
  result.meta.screenRev = rev;
  return { ...result, text: appendRevText(result.text, rev) };
}

/** 写动作成功 / wait 成功后：重采并重绑 fence（不发 rev，回执形状不变）。 */
export async function rebindScreenRev({ state, surface, probe }) {
  const p = await probe();
  if (!p.available) return null;
  return screenRevBook(state).issue(surface, p.identity);
}
