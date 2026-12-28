/**
 * browser.mjs — 浏览器通道（Chrome DevTools Protocol）。
 *
 * 为什么另起一条通道：浏览器页面里的元素有 DOM，位置是布局算出来的，可以**按元素**精确点击/读值，
 * 不必 OCR 认字再猜坐标（26px 宽的小词靠认字点一定会偏）。桌面自绘界面没有 DOM，仍然走 UIA。
 *
 * 依赖：Node ≥22 的内置 WebSocket，不装任何 npm 包。浏览器一侧只要求能以调试端口启动
 * （Chromium ≥136 不允许在默认用户目录上开调试端口 → 这里用一个插件自己的 profile 目录）。
 *
 * 会话模型：每个标签页一条 WebSocket 直连（/devtools/page/<id>），不建 sessionId 映射 ——
 * 少一层中转，标签页关了就是连接断了，错误更好归因。
 *
 * 0.67.0（用户 2026-11-18 定，插件与独立版一致）：**浏览器一律带可见窗口跑，无头/后台撤掉**；
 * 会改页面的动作（launch / open / eval / hover / click / type / keys）动手之前，先用 `front.mjs`
 * 把窗口抬到前台并复核 GetForegroundWindow —— 抬不上来就报 WINDOW_BEHIND 拒动，不在看不见的地方点。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WindowFront } from './front.mjs';

export class BrowserError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = 'BrowserError';
    this.code = code;
    this.detail = detail;
  }
}

const EDGE_PATHS = [
  path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
  path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
];
const CHROME_PATHS = [
  path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
  path.join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
];

/** 浏览器可执行文件：显式配置 > Edge > Chrome。 */
export function resolveBrowserPath(explicit) {
  if (explicit) return existsSync(explicit) ? explicit : null;
  for (const candidate of [...EDGE_PATHS, ...CHROME_PATHS]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

/** 插件自己的浏览器 profile（登录一次，后续会话复用；不要用系统默认 profile，Chromium 不许它开调试端口）。 */
export function defaultProfileDir() {
  const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'dsh-seeact-browser');
}

function shotDir() {
  return path.join(os.tmpdir(), 'seeact-browser');
}

/**
 * 上一次是被 taskkill 强杀的浏览器，下次启动会弹「Microsoft Edge 意外关闭 · 还原页面」——
 * 这个气泡浮在用户桌面上，看着像我们又开了个浏览器。启动前把 profile 里的退出标记改回正常。
 */
function markCleanExit(profile) {
  const file = path.join(profile, 'Default', 'Preferences');
  try {
    const prefs = JSON.parse(readFileSync(file, 'utf8'));
    prefs.profile = { ...(prefs.profile ?? {}), exit_type: 'Normal', exited_cleanly: true };
    writeFileSync(file, JSON.stringify(prefs));
    return true;
  } catch {
    return false; // 拿不到偏好文件就靠启动参数兜底
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    // 这里故意用 node:net 的裸 server 而不是 http：只要一个空闲端口，拿到就关。
    import('node:net').then(({ default: net }) => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address();
        srv.close(() => resolve(port));
      });
    }, reject);
  });
}

async function httpJson(port, route, options = {}) {
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: options.method ?? 'GET',
      signal: AbortSignal.timeout(options.timeoutMs ?? 4000),
    });
  } catch {
    throw new BrowserError('BROWSER_DOWN', `浏览器调试端口 ${port} 没响应`);
  }
  if (!res.ok) throw new BrowserError('CDP_ERROR', `${route} → HTTP ${res.status}`);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------------------
// CDP 连接（一条 WebSocket = 一个标签页）
// ---------------------------------------------------------------------------

class Cdp {
  constructor(url, timeoutMs = 30_000) {
    this.url = url;
    this.timeoutMs = timeoutMs;
    this.seq = 0;
    this.pending = new Map();
    this.waiters = new Map();
    // 0.44.0：持续监听的 CDP 事件（网络 / 控制台证据走这条）。waiters 是一次性等待，
    // 这两个不能混：一条 loadingFinished 事件来了要把缓冲更新掉，不是「等到了就删」。
    this.listeners = new Map();
    this.ws = null;
    this.closed = false;
  }

  /** 订阅一条 CDP 事件（可多条）。返回取消订阅函数；连接断了不自动退订，调用方按 cdp 对象生命周期跟着换。 */
  on(method, handler) {
    const list = this.listeners.get(method) ?? [];
    list.push(handler);
    this.listeners.set(method, list);
    return () => {
      const left = (this.listeners.get(method) ?? []).filter((fn) => fn !== handler);
      if (left.length) this.listeners.set(method, left);
      else this.listeners.delete(method);
    };
  }

  async connect() {
    if (typeof WebSocket !== 'function') {
      throw new BrowserError('NODE_TOO_OLD', '当前 Node 没有内置 WebSocket（需要 Node 22+）');
    }
    const ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new BrowserError('TIMEOUT', '连调试端口超时', this.url)), 8000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new BrowserError('CDP_ERROR', `连不上 ${this.url}`)); };
    });
    this.ws = ws;
    ws.onmessage = (event) => this._onMessage(typeof event.data === 'string' ? event.data : String(event.data));
    ws.onclose = () => {
      this.closed = true;
      this._failAll(new BrowserError('BROWSER_DOWN', '标签页连接已断（标签页被关或浏览器退出）'));
    };
    await this.send('Runtime.enable').catch(() => {});
    await this.send('Page.enable').catch(() => {});
    return this;
  }

  _failAll(error) {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    for (const list of this.waiters.values()) for (const resolve of list) resolve(null);
    this.waiters.clear();
  }

  _onMessage(data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const waiter = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new BrowserError('CDP_ERROR', msg.error.message ?? 'CDP 返回错误', msg.error));
      else waiter.resolve(msg.result ?? {});
      return;
    }
    if (msg.method && this.waiters.has(msg.method)) {
      const list = this.waiters.get(msg.method);
      this.waiters.delete(msg.method);
      for (const resolve of list) resolve(msg.params ?? {});
    }
    if (msg.method && this.listeners.has(msg.method)) {
      for (const handler of [...(this.listeners.get(msg.method) ?? [])]) {
        try { handler(msg.params ?? {}); } catch { /* 一条坏事件不该弄断连接 */ }
      }
    }
  }

  send(method, params = {}, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.ws || this.ws.readyState !== 1) {
        reject(new BrowserError('BROWSER_DOWN', '标签页连接没建立或已断'));
        return;
      }
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserError('TIMEOUT', `${method} 超时 ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** 等一个 CDP 事件（例如页面加载完）；超时返回 null 而不是抛，调用方自己决定算不算失败。 */
  waitEvent(method, timeoutMs = 15_000) {
    return new Promise((resolve) => {
      const list = this.waiters.get(method) ?? [];
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const left = (this.waiters.get(method) ?? []).filter((fn) => fn !== finish);
        if (left.length) this.waiters.set(method, left);
        else this.waiters.delete(method);
        resolve(value);
      };
      list.push(finish);
      this.waiters.set(method, list);
      const timer = setTimeout(() => finish(null), timeoutMs);
    });
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch { /* 已关 */ }
    this._failAll(new BrowserError('BROWSER_DOWN', '连接已关闭'));
  }
}

// ---------------------------------------------------------------------------
// 页面里的取元素脚本（在页面上下文执行，返回可序列化描述）
// ---------------------------------------------------------------------------

const RESOLVE_FN = String.raw`(function (target) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const cssSafe = (s) => { try { return String(s); } catch (e) { return ''; } };
  const deepAll = (root, selector) => {
    const out = [];
    try { for (const el of root.querySelectorAll(selector)) out.push(el); } catch (e) { return out; }
    const walk = (node) => {
      for (const el of node.querySelectorAll('*')) {
        if (el.shadowRoot) { try { for (const inner of el.shadowRoot.querySelectorAll(selector)) out.push(inner); } catch (e) {} walk(el.shadowRoot); }
      }
    };
    walk(root);
    return out;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  };
  const describe = (el) => ({
    tag: el.tagName ? el.tagName.toLowerCase() : '',
    id: el.id || '',
    cls: cssSafe(typeof el.className === 'string' ? el.className : '').slice(0, 80),
    name: el.getAttribute ? (el.getAttribute('name') || '') : '',
    type: el.getAttribute ? (el.getAttribute('type') || '') : '',
    role: el.getAttribute ? (el.getAttribute('role') || '') : '',
    aria: el.getAttribute ? (el.getAttribute('aria-label') || '') : '',
    text: norm(el.innerText != null ? el.innerText : el.textContent).slice(0, 120),
    value: el.value != null && typeof el.value === 'string' ? el.value.slice(0, 200) : null,
    checked: typeof el.checked === 'boolean' ? el.checked : null,
    href: el.href ? String(el.href).slice(0, 300) : null,
    disabled: el.disabled === true || (el.getAttribute && el.getAttribute('aria-disabled') === 'true'),
  });
  let list = [];
  let matchedBy = '';
  const selector = target.selector ? String(target.selector) : '';
  const text = norm(target.text);
  if (selector) list = deepAll(document, selector);
  if (text) {
    const pool = selector ? list : Array.from(document.querySelectorAll('body *'));
    const textOf = (el) => norm(el.innerText != null ? el.innerText : el.textContent);
    const all = pool.filter((el) => {
      const t = textOf(el);
      if (!t) return false;
      return target.exactText ? t === text : t.indexOf(text) >= 0;
    });
    // 2026-11-09 金蝶实测：子串匹配把「库存管理」点成了「启用库存管理」（危险误点）。
    // 口径改成：先找「整条文字就等于它」的；找不到才退回子串，而子串命中多于一个就拒绝，
    // 把候选交回调用方去精确指定（exactText/selector/nth），绝不自己挑一个。
    const exact = target.exactText ? all : all.filter((el) => textOf(el) === text);
    const wantSubstring = target.match === 'substring';
    if (target.exactText || (exact.length > 0 && !wantSubstring)) {
      list = exact;
      matchedBy = 'exact';
    } else if (wantSubstring || Number(target.nth) > 0 || all.length <= 1) {
      list = all;
      matchedBy = all.length === 1 && !wantSubstring ? 'substring-single' : 'substring';
    } else {
      return {
        found: false,
        ambiguous: true,
        total: all.length,
        url: location.href,
        title: document.title,
        candidates: all.slice(0, 8).map((el) => describe(el)),
      };
    }
    if (target.exactText) {
      // 完全相等时优先选「刚好就是这个文字」的那一层，而不是它的祖先
      list.sort((a, b) => norm(a.innerText != null ? a.innerText : a.textContent).length - norm(b.innerText != null ? b.innerText : b.textContent).length);
    } else {
      // 包含匹配时选面积最小的（最具体）那个：祖先也包含同一段文字
      const area = (el) => { const r = el.getBoundingClientRect(); return r.width * r.height; };
      list.sort((a, b) => area(a) - area(b));
    }
  }
  if (target.visibleOnly !== false) list = list.filter(visible);
  const wantAll = target.all === true;
  if (wantAll) {
    const max = Math.min(target.limit > 0 ? target.limit : 20, 60);
    return {
      found: list.length > 0,
      total: list.length,
      matchedBy: matchedBy,
      url: location.href,
      title: document.title,
      items: list.slice(0, max).map((el) => {
        const r = el.getBoundingClientRect();
        return { desc: describe(el), rect: { x: r.x, y: r.y, w: r.width, h: r.height } };
      }),
      truncated: list.length > max,
    };
  }
  const nth = target.nth > 0 ? target.nth - 1 : 0;
  const el = list.length > nth ? list[nth] : null;
  if (!el) {
    return { found: false, total: list.length, matchedBy: matchedBy, url: location.href, title: document.title };
  }
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
  const r = el.getBoundingClientRect();
  // 落点就在这一趟算出来，顺便问一句「这个点现在归谁」——点击前的自证要有依据，
  // 而不是等点了以后再看屏幕有没有变化。relation 的四种值决定了 click 该不该拒：
  //   self       点到的就是它本身
  //   descendant 覆盖者是它自己的子节点（<a> 里的 <span>、<button> 里的文字层）→ 点它等于点目标，自动放行
  //   ancestor   覆盖者是它的祖先（浮层/面板把目标整个包住）→ 点下去落到祖先上，仍然拒（要的是目标本身）
  //   other      不相干的东西盖在上面 → 拒
  const dx = Number(target.dx || 0);
  const dy = Number(target.dy || 0);
  const pt = { x: r.x + r.width / 2 + dx, y: r.y + r.height / 2 + dy };
  let hit = null;
  let relation = 'none';
  try {
    const h = document.elementFromPoint(pt.x, pt.y);
    if (h) {
      hit = describe(h);
      relation = h === el ? 'self' : (el.contains(h) ? 'descendant' : (h.contains(el) ? 'ancestor' : 'other'));
    }
  } catch (e) {}
  return {
    found: true,
    total: list.length,
    matchedBy: matchedBy,
    url: location.href,
    title: document.title,
    desc: describe(el),
    rect: { x: r.x, y: r.y, w: r.width, h: r.height },
    point: pt,
    hit,
    relation,
    inViewport: r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  };
})`;

/**
 * 页面指纹：用来回答「点了之后到底有没有反应」。
 *
 * 2026-11-09 金蝶实测：`click #btnLogin` 返回 ok，页面既不跳转也不报错（前端把提示画在画布上），
 * 上层只能靠 wait 顶到超时，白等 113 秒。所以 click 之后自己数一遍：URL / 标题 / 节点数 /
 * 文本 / 勾选与展开状态 / 对话框数——一个都没动，就说明这次点击很可能没生效（NO_EFFECT）。
 */
const FINGERPRINT_FN = String.raw`(function () {
  const body = document.body;
  const text = body ? (body.innerText || '') : '';
  let h = 0;
  // 全文逐字哈希：抽样（i += 5）会漏掉「1 次 → 2 次」这种等长单字变化，实测假阴性
  for (let i = 0; i < text.length; i += 1) h = (h * 33 + text.charCodeAt(i)) | 0;
  const stateSel = ':checked,[aria-selected="true"],[aria-expanded="true"],[aria-checked="true"],[aria-pressed="true"]';
  return {
    url: location.href,
    title: document.title,
    nodes: document.querySelectorAll('*').length,
    len: text.length,
    hash: h,
    states: document.querySelectorAll(stateSel).length,
    dialogs: document.querySelectorAll('[role="dialog"],.k-window,.modal,.layui-layer,.ant-modal').length,
  };
})`;

const FINGERPRINT_KEYS = ['url', 'title', 'nodes', 'len', 'hash', 'states', 'dialogs'];

/** 两份指纹哪里不一样；空串 = 完全一样。 */
function fingerprintDiff(a, b) {
  if (!a || !b) return '';
  return FINGERPRINT_KEYS.filter((k) => String(a[k]) !== String(b[k])).join(',');
}

/**
 * 失焦提交（commit）：金蝶/K3Cloud、ExtJS、Kendo 这类框架的字段是「写进输入框 ≠ 写进模型」——
 * 模型只在 change/blur 时收值。真实用户点一下别处就触发了，脚本如果只 insertText 就直接点保存，
 * 会被必录校验打回（2026-11-09 金蝶仓库实测：名称明明显示着，却报「[名称] 是必填项」）。
 * 所以 type 之后默认自己 blur 一次，并把失焦后的值读回来当自证。
 */
const COMMIT_FN = String.raw`(function () {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  const editable = tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable === true;
  const read = () => {
    if (el.value != null) return String(el.value).slice(0, 200);
    if (el.isContentEditable) return String(el.innerText != null ? el.innerText : el.textContent || '').slice(0, 200);
    return null;
  };
  const before = read();
  let blurred = false;
  if (editable) { try { el.blur(); blurred = true; } catch (e) {} }
  return {
    tag,
    editable,
    before,
    after: read(),
    blurred,
    stillFocused: document.activeElement === el,
    activeAfter: document.activeElement ? (document.activeElement.id || document.activeElement.tagName.toLowerCase()) : null,
  };
})`;

const FOCUS_FN = String.raw`(function () {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  return {
    tag: el.tagName ? el.tagName.toLowerCase() : '',
    id: el.id || '',
    name: el.getAttribute ? (el.getAttribute('name') || '') : '',
    text: String(el.innerText != null ? el.innerText : el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
    value: el.value != null && typeof el.value === 'string' ? el.value.slice(0, 200) : null,
  };
})`;

/**
 * 编号元素快照（0.44.0）：「页面上有什么可点的」一次性交回，每个可交互元素一个 `e1..eN`。
 *
 * 为什么：让模型写 CSS 选择器 / 猜可见文字，一直是最容易错的一步（多匹配就拒、祖先文字串味）。
 * 社区那套「纯文本大纲 + 编号表」把这一步变成「说编号」，而且编号和 `act` 的 `id` 是同一套语言，
 * 模型不用换脑子。编号**只在本次快照内有效**：下一次 snapshot、页面跳转、节点被删都会失效（见 REF_RESOLVE_FN）。
 *
 * 元素引用存在 `window.__seeactRefs`（Map: eN → Element）。不往 DOM 里写属性 —— 写了会被框架重渲染冲掉，
 * 而闭包里拿着 Element 引用，`isConnected` 一查就知道还在不在。
 */
const SNAPSHOT_FN = String.raw`(function (opts) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const SEL = 'a[href],button,input,select,textarea,summary,label,[role="button"],[role="link"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="tab"],[role="checkbox"],[role="radio"],[role="switch"],[role="textbox"],[role="combobox"],[role="option"],[role="slider"],[role="searchbox"],[role="spinbutton"],[contenteditable=""],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"])';
  const deepAll = (root, out) => {
    try { for (const el of root.querySelectorAll(SEL)) out.push(el); } catch (e) {}
    let star = [];
    try { star = root.querySelectorAll('*'); } catch (e) { return; }
    for (const el of star) {
      if (!el.shadowRoot) continue;
      try { for (const inner of el.shadowRoot.querySelectorAll(SEL)) out.push(inner); } catch (e) {}
      deepAll(el.shadowRoot, out);
    }
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  };
  const desc = (el) => {
    const r = el.getBoundingClientRect();
    const label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '';
    return {
      tag: el.tagName ? el.tagName.toLowerCase() : '',
      id: el.id || '',
      name: el.getAttribute ? (el.getAttribute('name') || '') : '',
      type: el.getAttribute ? (el.getAttribute('type') || '') : '',
      role: el.getAttribute ? (el.getAttribute('role') || '') : '',
      label: norm(label).slice(0, 80),
      text: norm(el.innerText != null ? el.innerText : el.textContent).slice(0, 60),
      value: el.value != null && typeof el.value === 'string' ? el.value.slice(0, 80) : null,
      checked: typeof el.checked === 'boolean' ? el.checked : null,
      disabled: el.disabled === true,
      rect: { x: r.x, y: r.y, w: r.width, h: r.height },
    };
  };
  const all = [];
  deepAll(document, all);
  const picked = [];
  const refs = new Map();
  const max = Math.max(1, Math.min(Number(opts.max) || 120, 300));
  for (const el of all) {
    if (!visible(el)) continue;
    // 嵌套只留最外层：<button><span>提交</span></button> 不该占两个编号（点外层就是同一件事）
    let nested = false;
    for (const other of picked) { if (other.contains(el)) { nested = true; break; } }
    if (nested) continue;
    if (picked.length >= max) { picked.more = true; break; }
    picked.push(el);
  }
  const items = picked.map((el, i) => {
    const id = 'e' + (i + 1);
    refs.set(id, el);
    const d = desc(el);
    // 编号放最后：desc() 自己也有个 id（DOM 上的 id），别让它盖掉 eN
    return { ...d, domId: d.id, id };
  });
  window.__seeactRefs = refs;
  window.__seeactGen = (Number(window.__seeactGen) || 0) + 1;
  const text = String((document.body && document.body.innerText) || '').replace(/\n{3,}/g, '\n\n');
  // 页面上下文预算（2026-12-07）：正文收多少字。默认 8000（原来 3000，长文页只够开头一段）。
  const budget = Math.max(200, Math.min(Number(opts.budget ?? opts.limit) || 8000, 20000));
  return {
    ok: true,
    url: location.href,
    title: document.title,
    viewport: { w: window.innerWidth, h: window.innerHeight, scrollX: window.scrollX, scrollY: window.scrollY },
    count: items.length,
    gen: window.__seeactGen,
    truncated: Boolean(picked.more),
    items,
    text: text.slice(0, budget),
    textTruncated: text.length > budget,
    textLength: text.length,
  };
})`;

/**
 * 画圈批注（2026-12-07 · P1）：往页面上叠一层红框 + 编号 + 标签，再 `shot` 截图交付。
 * 覆盖层 `pointer-events:none`（不挡点击）、`position:fixed`（坐标 = 视口坐标，与 snapshot/query 的 rect 同口径）。
 */
const ANNOTATE_FN = String.raw`(function (opts) {
  const ID = '__seeact_annot';
  let layer = document.getElementById(ID);
  if (!layer) {
    layer = document.createElement('div');
    layer.id = ID;
    layer.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647;';
    (document.body || document.documentElement).appendChild(layer);
  }
  layer.textContent = '';
  const regions = Array.isArray(opts.regions) ? opts.regions : [];
  regions.forEach((r, i) => {
    const frame = document.createElement('div');
    frame.style.cssText = 'all:initial;position:fixed;box-sizing:border-box;pointer-events:none;'
      + 'border:2px solid #e5484d;border-radius:4px;box-shadow:0 0 0 2px rgba(255,255,255,.85);'
      + 'left:' + r.x + 'px;top:' + r.y + 'px;width:' + r.w + 'px;height:' + r.h + 'px;';
    const tag = document.createElement('div');
    tag.textContent = (i + 1) + ' ' + r.label;
    // 框贴着视口顶端时标签放不进上方（会被裁掉），改成压在框内顶部
    const tagTop = r.y < 28 ? 2 : -24;
    tag.style.cssText = 'all:initial;position:absolute;left:0;top:' + tagTop + 'px;background:#fff;color:#e5484d;'
      + 'border:1.5px solid #e5484d;border-radius:3px;padding:1px 6px;font:600 12px/18px system-ui,"Microsoft YaHei",sans-serif;'
      + 'white-space:nowrap;max-width:280px;overflow:hidden;text-overflow:ellipsis;';
    frame.appendChild(tag);
    layer.appendChild(frame);
  });
  return { ok: true, drawn: regions.length, url: location.href };
})`;

const ANNOTATE_CLEAR_FN = String.raw`(function () {
  const layer = document.getElementById('__seeact_annot');
  if (layer) layer.remove();
  return { ok: true, url: location.href };
})`;

/**
 * 按快照编号找元素。返回形状与 RESOLVE_FN 的单条结果一致（desc / rect / point / hit / relation），
 * 让 click / type / hover / read 不必各写一套。**找不到就返回 stale，绝不猜** —— 静默点错元素比报错糟得多。
 */
const REF_RESOLVE_FN = String.raw`(function (target) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const refs = window.__seeactRefs;
  const id = String(target.id || '');
  if (target.gen != null && Number(target.gen) !== Number(window.__seeactGen)) return { found: false, stale: true, url: location.href, title: document.title };
  if (!refs || !refs.has(id)) return { found: false, stale: true, url: location.href, title: document.title };
  const el = refs.get(id);
  if (!el || !el.isConnected) return { found: false, stale: true, url: location.href, title: document.title };
  const visible = (node) => {
    const r = node.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(node);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  if (!visible(el)) {
    return { found: true, invisible: true, url: location.href, title: document.title, id };
  }
  const before = el.getBoundingClientRect();
  let scrolled = false;
  const inside = before.y >= 0 && before.y + before.height <= window.innerHeight
    && before.x >= 0 && before.x + before.width <= window.innerWidth;
  if (!inside) {
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); scrolled = true; } catch (e) {}
  }
  const r = el.getBoundingClientRect();
  const desc = (node) => {
    const nr = node.getBoundingClientRect();
    return {
      tag: node.tagName ? node.tagName.toLowerCase() : '',
      id: node.id || '',
      cls: typeof node.className === 'string' ? node.className.slice(0, 80) : '',
      name: node.getAttribute ? (node.getAttribute('name') || '') : '',
      type: node.getAttribute ? (node.getAttribute('type') || '') : '',
      role: node.getAttribute ? (node.getAttribute('role') || '') : '',
      aria: node.getAttribute ? (node.getAttribute('aria-label') || '') : '',
      text: norm(node.innerText != null ? node.innerText : node.textContent).slice(0, 120),
      value: node.value != null && typeof node.value === 'string' ? node.value.slice(0, 200) : null,
      checked: typeof node.checked === 'boolean' ? node.checked : null,
      disabled: node.disabled === true,
      rect: { x: nr.x, y: nr.y, w: nr.width, h: nr.height },
    };
  };
  const dx = Number(target.dx) || 0;
  const dy = Number(target.dy) || 0;
  const point = { x: r.x + r.width / 2 + dx, y: r.y + r.height / 2 + dy };
  const hitEl = document.elementFromPoint(point.x, point.y);
  let relation = 'none';
  if (hitEl === el) relation = 'self';
  else if (hitEl && el.contains(hitEl)) relation = 'descendant';
  else if (hitEl && hitEl.contains(el)) relation = 'ancestor';
  else if (hitEl) relation = 'other';
  return {
    found: true,
    id,
    desc: desc(el),
    rect: { x: r.x, y: r.y, w: r.width, h: r.height },
    point,
    hit: hitEl && hitEl !== el ? desc(hitEl) : null,
    relation,
    scrolled,
    focused: document.activeElement === el,
    url: location.href,
    title: document.title,
  };
})`;

/** 按快照编号读文字 / HTML / 值（read 用；不依赖元素还在视口里）。 */
const REF_TEXT_FN = String.raw`(function (target) {
  const refs = window.__seeactRefs;
  if (target.gen != null && Number(target.gen) !== Number(window.__seeactGen)) return { found: false, stale: true, url: location.href };
  const el = refs && refs.get(String(target.id || ''));
  if (!el || !el.isConnected) return { found: false, stale: true, url: location.href };
  return {
    found: true,
    text: String(el.innerText != null ? el.innerText : el.textContent || ''),
    html: el.outerHTML ? String(el.outerHTML) : null,
    value: el.value != null ? String(el.value) : null,
    url: location.href,
    title: document.title,
  };
})`;

// ---------------------------------------------------------------------------
// createBrowser
// ---------------------------------------------------------------------------

export function createBrowser(options = {}) {
  const state = {
    exe: null,
    proc: null,
    pid: null,
    port: 0,
    profile: '',
    attached: false,
    resumed: false,
    version: null,
    tabId: null,
    cdp: null,
    lastError: null,
    lastShot: null,
    // 0.44.0：最近一次编号快照（只留标签/时间，元素引用在页面里）。approval 文案、status 要用。
    snapshot: null,
    // 0.44.0：网络 / 控制台证据。默认关 —— 开了会多两类 CDP 事件和一次响应体读取，不给每个会话默认加负担。
    capture: { enabled: false, network: [], console: [] },
  };
  const timeoutMs = () => options.timeoutMs?.() ?? 30_000;
  const profileDir = () => options.profile?.() || defaultProfileDir();
  const exePath = () => resolveBrowserPath(options.browserPath?.() || '');
  // 0.67.0：前台可见的复核桥（常驻 PS，Add-Type 一次；首条约 1.7 s，之后每条几毫秒）。
  const front = new WindowFront({ timeoutMs: Math.min(timeoutMs(), 15_000), log: options.log ?? (() => {}) });
  // 打字守卫（0.95.0）：人在输入框里打字时不抬浏览器窗口（force:true 越过）。和 UIA 侧同一口径。
  const guardFor = (force) => {
    const value = options.typingGuard;
    const on = (typeof value === "function" ? value() : value) !== false;
    if (!on) return null;
    const waitRaw = typeof options.typingGuardWaitMs === "function" ? options.typingGuardWaitMs() : options.typingGuardWaitMs;
    const quietRaw = typeof options.typingGuardQuietMs === "function" ? options.typingGuardQuietMs() : options.typingGuardQuietMs;
    return {
      on: true,
      waitMs: Number.isFinite(Number(waitRaw)) ? Number(waitRaw) : 2500,
      quietMs: Number.isFinite(Number(quietRaw)) ? Number(quietRaw) : 1200,
      force: force === true,
    };
  };
  let lastFront = null;
  let resolvedPid = 0;

  /** 无头/后台一律拒绝（0.67.0）：参数还在老客户端里传过来时要明确说，不许悄悄忽略。 */
  function refuseHeadless(params) {
    if (params?.headless === true) {
      throw new BrowserError(
        'BAD_ARGS',
        '浏览器通道一律带可见窗口跑：无头/后台模式已撤掉（0.67.0）。首次登录、验证码、核对页面都要看得见窗口；删掉 headless 再调一次。',
      );
    }
  }

  /** 记下浏览器主进程 pid（下次会话/插件重启凭它把窗口抬回前台）。 */
  function rememberPid(profile, pid) {
    if (!profile || !(Number(pid) > 0)) return;
    try { writeFileSync(path.join(profile, 'seeact-pid'), String(pid)); } catch { /* 记号丢了只是要按标题/配置找窗口 */ }
  }

  function readRememberedPid(profile) {
    try {
      const file = path.join(profile || profileDir(), 'seeact-pid');
      if (!existsSync(file)) return 0;
      const pid = Number(String(readFileSync(file, 'utf8')).trim());
      return Number.isInteger(pid) && pid > 0 ? pid : 0;
    } catch {
      return 0;
    }
  }

  /**
   * 浏览器主进程 pid：自己起的有 state.pid；接管 / 续跑的先读 profile 里的记号，再按 --user-data-dir 反查。
   * 都拿不到就回 0 —— 这时 ensureFront 改用页面标题匹配窗口。
   */
  async function browserPid() {
    if (state.pid) return state.pid;
    if (resolvedPid) return resolvedPid;
    const remembered = readRememberedPid(state.profile);
    if (remembered > 0 && (await front.alive(remembered))) {
      resolvedPid = remembered;
      return remembered;
    }
    const byProfile = state.profile ? await front.pidOf(state.profile) : 0;
    if (byProfile > 0) {
      resolvedPid = byProfile;
      return byProfile;
    }
    return 0;
  }

  async function currentTitle() {
    try {
      const pages = await listTargets();
      const active = pages.find((t) => t.id === state.tabId) ?? pages[0];
      return String(active?.title ?? '');
    } catch {
      return '';
    }
  }

  /**
   * 0.67.0（用户定）：动手之前必须**前台可见**。找窗口 → 还原（最小化的话）→ 抬前台 → 用
   * GetForegroundWindow 复核；复核不过就抛 WINDOW_BEHIND，一个输入事件都不派发。
   *
   * 重试 4 秒：浏览器刚启动时窗口可能还没建好，或系统正在切桌面 —— 但「重试」不等于「放宽」，
   * 到点仍不是前台就拒。
   */
  async function ensureFront(why, force = false) {
    if (process.platform !== 'win32') return { ok: true, skipped: 'non-win32' };
    if (!state.port) throw new BrowserError('BROWSER_DOWN', '浏览器还没起（先 browser({action:"launch"})）');
    const guard = guardFor(force);
    const deadline = Date.now() + 4000;
    let attempts = 0;
    let reply = null;
    while (Date.now() < deadline) {
      attempts += 1;
      const pid = await browserPid();
      const title = pid > 0 ? '' : await currentTitle();
      reply = await front.raise({ pid, title, profile: pid > 0 ? '' : (state.profile || profileDir()) }, guard);
      if (reply.ok) {
        lastFront = {
          ok: true,
          at: Date.now(),
          hwnd: reply.hwnd ?? null,
          pid: reply.pid ?? pid ?? null,
          title: reply.title ?? '',
          already: reply.already === true,
          restored: reply.restored === true,
          cloaked: reply.cloaked === true,
          why,
          attempts,
        };
        return lastFront;
      }
      if (reply.code === 'USER_TYPING') {
        // 不是抬不上来，是「人在打字，按规矩没抬」：不重试（重试只会再等一轮、还是不动）。
        state.lastError = 'USER_TYPING';
        lastFront = { ok: false, at: Date.now(), code: 'USER_TYPING', error: reply.error ?? '用户在打字', why, attempts };
        throw new BrowserError('USER_TYPING', String(reply.error ?? '你正在输入：浏览器这一步没抬窗、也没点任何东西。停手约 1 秒再试；确实要现在抬，加 force:true。'), { attempts });
      }
      await sleep(300);
    }
    state.lastError = 'WINDOW_BEHIND';
    lastFront = { ok: false, at: Date.now(), error: reply?.error ?? '抬不到前台', why, attempts };
    throw new BrowserError(
      'WINDOW_BEHIND',
      `浏览器窗口没能提到前台，所以「${why}」没有执行：${reply?.error ?? '未知原因'}。` +
        '见行不在用户看不见的窗口里动手 —— 确认屏幕没锁、浏览器没被最小化到托盘、没在别的虚拟桌面，把浏览器点一下再重试。',
      { attempts, lastError: reply?.error ?? null },
    );
  }

  /** ensureFront 的「不抛」版本：launch / attach 要把复核结果如实带回回执，而不是整条失败。 */
  async function frontInfo(why) {
    try {
      return await ensureFront(why);
    } catch (error) {
      return { ok: false, code: error?.code ?? 'WINDOW_BEHIND', error: error?.message ?? String(error) };
    }
  }

  async function probe(port) {
    try {
      return await httpJson(port, '/json/version', { timeoutMs: 1500 });
    } catch {
      return null;
    }
  }

  async function listTargets() {
    const list = await httpJson(state.port, '/json/list');
    return (Array.isArray(list) ? list : []).filter((t) => t.type === 'page');
  }

  async function findTab(predicate) {
    const pages = await listTargets();
    return pages.find(predicate) ?? null;
  }

  /**
   * 从 profile 里的 `DevToolsActivePort` 读上次的调试端口（Chromium 自己写的文件：第一行端口、第二行路径）。
   * 用途：插件重启 / 换会话之后，把上一条会话留下的浏览器接回来，而不是再起一个（profile 锁着，再起必失败）。
   * 自己起的浏览器用固定端口（Chromium 只在 `--remote-debugging-port=0` 时写 DevToolsActivePort），
   * 所以落一个 `seeact-port` 记号，attach 不带端口时也能找到它。
   */
  function readActivePort(profile) {
    const base = profile || profileDir();
    const pick = (file) => {
      try {
        if (!existsSync(file)) return 0;
        const first = String(readFileSync(file, 'utf8')).split(/\r?\n/)[0].trim();
        const port = Number(first);
        return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
      } catch {
        return 0;
      }
    };
    return pick(path.join(base, 'DevToolsActivePort')) || pick(path.join(base, 'seeact-port'));
  }

  const CAP_NET = 120;
  const CAP_CON = 120;
  const CAP_BODY = 2048;
  const CAP_TEXT = 600;

  const clipText = (value, limit = CAP_TEXT) => {
    const text = String(value ?? '');
    return text.length > limit ? { text: text.slice(0, limit), truncated: true } : { text, truncated: false };
  };

  function pushNet(entry) {
    state.capture.network.push(entry);
    if (state.capture.network.length > CAP_NET) state.capture.network.splice(0, state.capture.network.length - CAP_NET);
  }

  function pushConsole(entry) {
    state.capture.console.push(entry);
    if (state.capture.console.length > CAP_CON) state.capture.console.splice(0, state.capture.console.length - CAP_CON);
  }

  /**
   * 把证据抓取挂到一条 CDP 连接上（0.44.0）。只在 `capture.enabled` 时做：
   * Network.enable 会让浏览器多吐两类事件，Runtime 的 console/exception 事件一直有（Runtime 本来就开着），
   * 但只有开了才记 —— 默认零开销。
   */
  function armCapture(cdp, tabId) {
    if (!state.capture.enabled || !cdp) return;
    const byRequest = new Map();
    cdp.on('Network.requestWillBeSent', (p) => {
      const entry = {
        id: p.requestId,
        at: Date.now(),
        tabId: tabId ?? null,
        method: String(p.request?.method ?? ''),
        url: String(p.request?.url ?? ''),
        type: String(p.type ?? ''),
        status: null,
        mime: null,
        size: null,
        body: null,
        bodyTruncated: false,
        failed: null,
      };
      byRequest.set(p.requestId, entry);
      pushNet(entry);
    });
    cdp.on('Network.responseReceived', (p) => {
      const entry = byRequest.get(p.requestId);
      if (!entry) return;
      entry.status = p.response?.status ?? null;
      entry.mime = p.response?.mimeType ?? null;
      entry.size = Number(p.response?.encodedDataLength ?? 0) || entry.size;
    });
    cdp.on('Network.loadingFinished', (p) => {
      const entry = byRequest.get(p.requestId);
      if (!entry) return;
      entry.size = Number(p.encodedDataLength ?? 0) || entry.size;
      // 响应体按需才读（只读小的文本类；二进制/大包读回来也是浪费）
      const mime = String(entry.mime ?? '');
      const small = !entry.size || entry.size <= 512_000;
      if (!small || (mime && !/json|text|xml|javascript|html|csv/i.test(mime))) return;
      cdp.send('Network.getResponseBody', { requestId: p.requestId }, 4000).then((res) => {
        if (!res || typeof res.body !== 'string') return;
        let text = res.body;
        if (res.base64Encoded) {
          try { text = Buffer.from(text, 'base64').toString('utf8'); } catch { text = ''; }
        }
        const clipped = clipText(text.replace(/\u0000/g, ''), CAP_BODY);
        entry.body = clipped.text;
        entry.bodyTruncated = clipped.truncated;
      }).catch(() => { /* 拿不到体（已释放/跨域）就算了，请求行本身仍有价值 */ });
    });
    cdp.on('Network.loadingFailed', (p) => {
      const entry = byRequest.get(p.requestId);
      if (entry) entry.failed = String(p.errorText ?? (p.canceled ? 'canceled' : 'failed'));
    });
    cdp.on('Runtime.consoleAPICalled', (p) => {
      const text = (Array.isArray(p.args) ? p.args : [])
        .map((arg) => (arg?.value !== undefined ? String(arg.value) : String(arg?.description ?? arg?.type ?? '')))
        .join(' ');
      const clipped = clipText(text);
      pushConsole({ at: Date.now(), tabId: tabId ?? null, level: String(p.type ?? 'log'), text: clipped.text, truncated: clipped.truncated });
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      const details = p.exceptionDetails ?? {};
      const text = String(details.exception?.description ?? details.text ?? '未捕获异常');
      const clipped = clipText(text);
      pushConsole({ at: Date.now(), tabId: tabId ?? null, level: 'exception', text: clipped.text, truncated: clipped.truncated });
    });
    cdp.send('Network.enable', {}, 5000).catch(() => {});
  }

  async function openCdp(webSocketDebuggerUrl) {
    if (state.cdp && !state.cdp.closed && state.cdp.url === webSocketDebuggerUrl) return state.cdp;
    state.cdp?.close();
    const cdp = new Cdp(webSocketDebuggerUrl, timeoutMs());
    await cdp.connect();
    state.cdp = cdp;
    armCapture(cdp, state.tabId);
    return cdp;
  }

  async function page() {
    if (!state.port) throw new BrowserError('BROWSER_DOWN', '浏览器还没起（先 browser({action:"launch"})）');
    if (state.cdp && !state.cdp.closed) return state.cdp;
    let target = null;
    if (state.tabId) target = await findTab((t) => t.id === state.tabId);
    if (!target) {
      const pages = await listTargets();
      target = pages[0] ?? null;
    }
    if (!target) throw new BrowserError('NO_TAB', '没有可用的标签页（browser({action:"open"}) 开一个）');
    state.tabId = target.id;
    return openCdp(target.webSocketDebuggerUrl);
  }

  async function evaluate(expression, extra = {}) {
    const cdp = await page();
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: extra.userGesture === true,
    });
    if (result.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '页面报错';
      throw new BrowserError('PAGE_ERROR', String(text).slice(0, 400));
    }
    return result.result?.value ?? null;
  }

  async function evaluateFn(fnSource, arg) {
    const cdp = await page();
    const result = await cdp.send('Runtime.evaluate', {
      expression: `(${fnSource})(${JSON.stringify(arg ?? null)})`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '页面报错';
      throw new BrowserError('PAGE_ERROR', String(text).slice(0, 400));
    }
    return result.result?.value ?? null;
  }

  async function settle(ms = 250) {
    await sleep(ms);
    try {
      return await evaluate('({ url: location.href, title: document.title, ready: document.readyState })');
    } catch {
      return null;
    }
  }

  async function status() {
    const out = {
      running: Boolean(state.proc) || Boolean(state.port),
      attached: state.attached,
      port: state.port || null,
      pid: state.pid ?? null,
      profile: state.profile || profileDir(),
      // 0.67.0：无 headless 可言。最近一次「抬到前台」的复核结果放这里，status 是只读动作，不抢前台。
      front: lastFront ? { ...lastFront } : null,
      version: state.version?.Browser ?? null,
      tabId: state.tabId ?? null,
      url: null,
      title: null,
      lastError: state.lastError,
      lastShot: state.lastShot,
      snapshot: state.snapshot ? { at: state.snapshot.at, url: state.snapshot.url, count: state.snapshot.count } : null,
      capture: { enabled: state.capture.enabled, network: state.capture.network.length, console: state.capture.console.length },
    };
    if (state.port) {
      try {
        const pages = await listTargets();
        out.tabs = pages.map((t) => ({ id: t.id, url: t.url, title: t.title }));
        const active = pages.find((t) => t.id === state.tabId) ?? pages[0];
        if (active) { out.url = active.url; out.title = active.title; }
        if (!state.tabId && active) state.tabId = active.id;
      } catch {
        out.running = false;
      }
    }
    return out;
  }

  /**
   * 起一个带调试端口的浏览器（或用已经起好的那个）。
   * 先探测端口：插件自己 profile 的浏览器如果还在跑，直接接管，不要起第二个。
   */
  async function launch(params = {}) {
    refuseHeadless(params);
    const requestedPort = Number(options.port?.() ?? 0) || 0;
    const port = Number(params.port ?? 0) || requestedPort;
    if (port > 0) {
      const existing = await probe(port);
      if (existing) {
        state.port = port;
        state.version = existing;
        state.profile = state.profile || profileDir();
        return { reused: true, port, version: existing.Browser ?? null, tabs: (await listTargets()).length, front: await frontInfo('launch') };
      }
    }
    if (state.port) {
      const existing = await probe(state.port);
      if (existing) return { reused: true, port: state.port, version: existing.Browser ?? null, front: await frontInfo('launch') };
    }
    // 插件重启 / 换会话之后：profile 里记着上次的调试端口，接回来继续用。
    // 这里必须放在 spawn 之前 —— profile 被活着的浏览器锁着时，再起一个只会得到 BROWSER_START_FAILED。
    const active = readActivePort(profileDir());
    if (active > 0) {
      const existing = await probe(active);
      if (existing) {
        state.port = active;
        state.version = existing;
        state.profile = profileDir();
        state.attached = false;
        state.proc = null;
        state.pid = null;
        state.resumed = true;
        const pages = await listTargets().catch(() => []);
        return { reused: true, resumed: true, port: active, version: existing.Browser ?? null, profile: state.profile, tabs: pages.length, front: await frontInfo('launch') };
      }
    }

    const exe = exePath();
    if (!exe) {
      throw new BrowserError('NO_BROWSER', '找不到 Edge / Chrome（配置 browserPath 指定可执行文件）');
    }
    const usePort = port > 0 ? port : await freePort();
    const profile = params.profile || profileDir();
    await mkdir(profile, { recursive: true });

    const args = [
      `--remote-debugging-port=${usePort}`,
      `--remote-allow-origins=*`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=msEdgeSidebarV2,msImplicitSignin',
      '--hide-crash-restore-bubble',
      '--disable-session-crashed-bubble',
      '--window-size=1280,900',
    ];
    const startUrl = params.url || 'about:blank';
    args.push(startUrl);

    markCleanExit(profile);

    // 0.67.0：**windowsHide 必须是 false** —— 传 true 等于让 Windows 用 SW_HIDE 起这个进程，
    // Chromium 的浏览器窗口就会以「隐藏」样式创建（IsWindowVisible=false），既违反「一律可见」，
    // 也让前台复核永远找不到窗口（实测：窗口是前台、但 visible=false，抬不动）。stdio 照旧 ignore。
    const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: false });
    proc.unref?.();
    let exited = null;
    proc.once('exit', (code, signal) => { exited = { code, signal }; });
    state.proc = proc;
    state.pid = proc.pid ?? null;
    state.port = usePort;
    state.profile = profile;
    state.attached = false;
    state.resumed = false;
    state.exe = exe;
    // 0.67.0：pid 记进 profile，插件重启 / 换会话之后凭它把窗口抬回前台（接管的外部浏览器没有这记号，改用标题匹配）
    rememberPid(profile, state.pid);
    resolvedPid = state.pid ?? 0;

    for (let i = 0; i < 80; i += 1) {
      const info = await probe(usePort);
      if (info) {
        state.version = info;
        state.tabId = null;
        // 给自己留个记号：下一次 launch/attach（换会话、插件重启）能凭它接回来，不必再猜端口
        try { writeFileSync(path.join(profile, 'seeact-port'), String(usePort)); } catch { /* 记号丢了只是要重开浏览器 */ }
        const pages = await listTargets().catch(() => []);
        return { reused: false, port: usePort, version: info.Browser ?? null, profile, pid: state.pid, tabs: pages.length, front: await frontInfo('launch') };
      }
      if (exited) {
        state.lastError = 'BROWSER_START_FAILED';
        throw new BrowserError('BROWSER_START_FAILED', `浏览器起来就退了（code ${exited.code}）；profile 可能被占用：${profile}`);
      }
      await sleep(250);
    }
    state.lastError = 'BROWSER_START_FAILED';
    throw new BrowserError('BROWSER_START_FAILED', `20 秒内没等到调试端口 ${usePort}`);
  }

  /**
   * 接管一个已经带调试端口启动的浏览器（你自己开的也行）。
   * 0.44.0：`port` 可以不传 —— 依次试「配置的端口 → 现在用的端口 → profile 里的 DevToolsActivePort →
   * 9222/9223/9224/9333」，第一个连得上的就是你桌面上那个浏览器，不用再去翻命令行历史。
   */
  async function attach(params = {}) {
    refuseHeadless(params);
    const explicit = Number(params.port ?? 0);
    const candidates = [];
    if (explicit > 0) candidates.push(explicit);
    else {
      const configured = Number(options.port?.() ?? 0) || 0;
      if (configured > 0) candidates.push(configured);
      if (state.port) candidates.push(state.port);
      const fromProfile = readActivePort(params.profile || profileDir());
      if (fromProfile > 0) candidates.push(fromProfile);
      for (const port of [9222, 9223, 9224, 9333]) candidates.push(port);
    }
    const tried = [];
    for (const port of candidates) {
      if (tried.includes(port)) continue;
      tried.push(port);
      const info = await probe(port);
      if (!info) continue;
      state.port = port;
      state.version = info;
      state.attached = true;
      state.proc = null;
      state.pid = null;
      state.resumed = false;
      state.tabId = null;
      state.profile = params.profile || profileDir();
      const pages = await listTargets().catch(() => []);
      return { reused: true, attached: true, port, version: info.Browser ?? null, tabs: pages.length, tried, profile: state.profile, front: await frontInfo('attach') };
    }
    throw new BrowserError(
      'BROWSER_DOWN',
      explicit > 0
        ? `端口 ${explicit} 上没有调试接口`
        : `没找到在跑的调试端口（试过 ${tried.join(' / ')}）。自己开浏览器要带 --remote-debugging-port=9222 --user-data-dir=<单独目录>；Chromium ≥136 不许在系统默认 profile 上开调试端口，所以拿 Edge 的默认窗口是接不进来的。`,
      { tried },
    );
  }

  async function tabs() {
    if (!state.port) throw new BrowserError('BROWSER_DOWN', '浏览器还没起');
    const pages = await listTargets();
    return pages.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.id === state.tabId }));
  }

  async function useTab(params = {}) {
    if (!state.port) throw new BrowserError('BROWSER_DOWN', '浏览器还没起');
    const pages = await listTargets();
    if (!pages.length) throw new BrowserError('NO_TAB', '没有标签页');
    let target = null;
    if (params.tabId) target = pages.find((t) => t.id === params.tabId) ?? null;
    else if (params.index !== undefined) target = pages[Number(params.index)] ?? null;
    else if (params.urlContains) target = pages.find((t) => String(t.url).includes(String(params.urlContains))) ?? null;
    if (!target) throw new BrowserError('NO_TAB', '没找到这个标签页（先 browser({action:"tabs"})）');
    state.tabId = target.id;
    state.cdp?.close();
    state.cdp = null;
    await openCdp(target.webSocketDebuggerUrl);
    return { id: target.id, url: target.url, title: target.title };
  }

  async function open(params = {}) {
    refuseHeadless(params);
    // 浏览器还没起：先起一个空白实例，再按 url 导航 —— 别在启动参数里塞 url，那样会加载两次。
    if (!state.port) await launch();
    const url = String(params.url ?? '');
    if (!url) throw new BrowserError('BAD_ARGS', 'open 需要 url');
    // 0.67.0：导航之前窗口必须在前台可见（新标签页也算 —— 标签页开在后台窗口里，人一样看不见）
    await ensureFront('open', params.force === true);
    if (params.newTab) {
      const created = await httpJson(state.port, `/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
      if (!created?.id) throw new BrowserError('CDP_ERROR', '新标签页没创建成功');
      state.tabId = created.id;
      state.cdp?.close();
      state.cdp = null;
      await openCdp(created.webSocketDebuggerUrl);
    } else {
      const cdp = await page();
      await cdp.send('Page.navigate', { url });
      state.tabId = state.tabId ?? (await findTab(() => true))?.id ?? null;
    }
    const started = Date.now();
    const limit = Number(params.timeoutMs ?? 0) || 15_000;
    let ready = null;
    while (Date.now() - started < limit) {
      try {
        ready = await evaluate("({ state: document.readyState, url: location.href, title: document.title })");
        if (ready && ready.state === 'complete') break;
      } catch {
        ready = null;
      }
      await sleep(150);
    }
    await sleep(120);
    const now = await settle(0).catch(() => null);
    return {
      url: now?.url ?? ready?.url ?? url,
      title: now?.title ?? ready?.title ?? '',
      readyState: now?.ready ?? ready?.state ?? null,
      elapsedMs: Date.now() - started,
      tabId: state.tabId,
    };
  }

  /** 取一次页面指纹；页面正处在导航中会失败，那就当「不知道」（返回 null）。 */
  async function fingerprint() {
    try {
      // 必须走 evaluateFn：FINGERPRINT_FN 是函数表达式，直接 evaluate 只会得到一个不可序列化的函数对象
      return await evaluateFn(FINGERPRINT_FN, null);
    } catch {
      return null;
    }
  }

  /**
   * 等「点了以后有反应」。返回 { effect: true|false|'unknown', waitedMs, changed:[字段] }。
   * 只在 click 之后用；`unknown` 表示页面在导航中转不动，不能当成没变化。
   */
  async function waitForEffect(before, ms = 1200, poll = 150) {
    if (!before) return { effect: 'unknown', waitedMs: 0, changed: [] };
    const started = Date.now();
    let last = null;
    while (Date.now() - started < ms) {
      const now = await fingerprint();
      const diff = fingerprintDiff(before, now);
      if (diff) return { effect: true, waitedMs: Date.now() - started, changed: diff.split(',') };
      last = now;
      await sleep(poll);
    }
    const diff = fingerprintDiff(before, last ?? before);
    return { effect: false, waitedMs: Date.now() - started, changed: diff ? diff.split(',') : [] };
  }

  async function query(params = {}) {
    if (params.id) {
      const info = await resolveById(params);
      return {
        found: true,
        matchedBy: 'snapshot',
        total: 1,
        url: info.url,
        title: info.title,
        id: info.id,
        desc: info.desc,
        rect: info.rect,
        point: info.point,
        hit: info.hit,
        relation: info.relation,
      };
    }
    const payload = {
      selector: params.selector ?? '',
      text: params.text ?? '',
      exactText: params.exactText === true,
      match: params.match === 'substring' ? 'substring' : '',
      nth: Number(params.nth ?? 0),
      limit: Number(params.limit ?? 20),
      all: params.all === true,
      visibleOnly: params.visible !== false,
      dx: Number(params.dx ?? 0) || 0,
      dy: Number(params.dy ?? 0) || 0,
    };
    if (!payload.selector && !payload.text) throw new BrowserError('BAD_ARGS', 'query 需要 selector 或 text');
    return evaluateFn(RESOLVE_FN, payload);
  }

  /** 按快照编号取元素（0.44.0）。找不到就回 STALE_SNAPSHOT —— 绝不退回「猜一个」。 */
  async function resolveById(params = {}) {
    const id = String(params.id ?? '').trim();
    if (!/^e\d{1,4}$/i.test(id)) throw new BrowserError('BAD_ARGS', `id 只接受快照编号（e1、e2…），收到「${id}」`);
    if (!state.snapshot) {
      throw new BrowserError('STALE_SNAPSHOT', `还没有编号快照：先 browser({action:"snapshot"}) 看一眼页面，再用 id:"${id}"`);
    }
    const info = await evaluateFn(REF_RESOLVE_FN, { id, gen: state.snapshot.gen, dx: Number(params.dx) || 0, dy: Number(params.dy) || 0 });
    if (info?.stale || !info?.found) {
      throw new BrowserError('STALE_SNAPSHOT', `快照编号 ${id} 已失效（页面跳转过，或之后又 snapshot 过）——重新 snapshot 再点，别猜`, {
        snapshotAt: state.snapshot.at,
        snapshotUrl: state.snapshot.url,
        url: info?.url,
      });
    }
    if (info.invisible) {
      throw new BrowserError('NOT_VISIBLE', `快照编号 ${id} 的元素现在不可见（折叠 / 隐藏 / 被盖住），重新 snapshot 或换 selector`, { id, url: info.url });
    }
    return { ...info, matchedBy: 'snapshot' };
  }

  async function resolveOne(params = {}) {
    if (params.id) return resolveById(params);
    const info = await query({ ...params, all: false });
    if (info?.ambiguous) {
      // 子串命中不止一个：把候选交回去，绝不自己挑一个（金蝶「库存管理」→「启用库存管理」那次误点）
      const names = (info.candidates ?? []).map((c) => `「${c.text || c.tag || '?'}」`).join('、');
      throw new BrowserError(
        'AMBIGUOUS_TEXT',
        `文字「${params.text}」没有整条相等的元素，子串命中 ${info.total} 个：${names}。` +
        '要哪一个就精确指定——exactText:true（整条相等）/ selector / nth（第几个），或先用 query({all:true}) 看候选',
        { total: info.total, candidates: info.candidates ?? [], url: info.url, matchedBy: 'substring-multiple' },
      );
    }
    if (!info?.found) {
      throw new BrowserError('NOT_FOUND', `页面上没找到 ${params.selector ? `selector ${params.selector}` : `文字「${params.text}」`}`, { total: info?.total ?? 0, url: info?.url, matchedBy: info?.matchedBy ?? '' });
    }
    return info;
  }

  /**
   * 编号元素快照（0.44.0）：一行一个可交互元素，附 `e1..eN` 和正文大纲。
   * 编号只在本次快照内有效 —— 页面一跳、或者再 snapshot 一次，旧编号就回 STALE_SNAPSHOT。
   */
  async function snapshot(params = {}) {
    const data = await evaluateFn(SNAPSHOT_FN, {
      max: Number(params.max) || 120,
      // 页面上下文预算（2026-12-07）：正文收多少字，默认 8000；老调用的 `limit` 仍认。
      budget: Math.max(200, Math.min(Number(params.budget ?? params.limit ?? 0) || 8000, 20_000)),
    });
    if (!data?.ok) throw new BrowserError('PAGE_ERROR', 'snapshot 没拿到页面结构（页面可能还在导航，等一下再试）');
    const labels = {};
    for (const item of data.items ?? []) {
      labels[item.id] = String(item.label || item.text || item.name || item.tag || '').slice(0, 40);
    }
    state.snapshot = { at: Date.now(), gen: data.gen, url: data.url, title: data.title, count: data.count ?? 0, labels };
    return data;
  }

  /**
   * 页面上下文（2026-12-07 · P1「@ 引用当前页」的数据面）。
   *
   * 把当前页压成一段能直接贴进对话的东西：标题 / 地址 / 正文（预算内）/ 可交互元素摘要 / 两个指纹。
   *
   * 两个指纹（2026-12-07 实测：原来只有一个全文 hash，页面里有个每 400ms 跳的计数器就把指纹跳花了）：
   * - `identity` = 地址 + 标题 + 元素 id/tag 序列 —— 判「还是不是这一页」，结构没变就不变；
   * - `content`  = 正文 + 元素文字的 hash —— 判「内容改没改」，随 budget 走（同 budget 之间才可比）。
   * `fingerprint` 保留 = `identity`，老调用按「同一页」理解它，语义不变。
   */
  async function context(params = {}) {
    const budget = Math.max(200, Math.min(Number(params.budget) || 8000, 20_000));
    const data = await snapshot({ budget, max: Math.min(Number(params.max) || 60, 120) });
    const items = data.items ?? [];
    const identity = fnv1a(`${data.url}|${data.title}|${items.map((i) => `${i.tag}:${i.id}:${i.domId}`).join('|')}`);
    const content = fnv1a(`${data.textLength}|${data.text}|${items.map((i) => `${i.id}:${i.text}:${i.label}`).join('|')}`);
    return {
      ok: true,
      url: data.url,
      title: data.title,
      viewport: data.viewport,
      budget,
      fingerprint: identity,
      identity,
      content,
      text: data.text,
      textLength: data.textLength,
      textTruncated: data.textTruncated,
      elements: items.slice(0, 40).map((i) => ({ id: i.id, tag: i.tag, text: i.text, label: i.label })),
      elementCount: items.length,
      gen: data.gen,
    };
  }

  /** 页面指纹：FNV-1a 32 位 → 8 位十六进制。同一页不变，改字/换页就变。 */
  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  /**
   * 画圈批注（2026-12-07 · P1）：页面叠红框 + 编号 + 标签，随后 `shot` 截图给模型看。
   * 坐标 = 视口坐标（与 snapshot/query 的 rect 同一口径）；`clear:true` 擦掉。
   */
  async function annotate(params = {}) {
    if (params.clear === true) {
      const gone = await evaluateFn(ANNOTATE_CLEAR_FN, {}).catch(() => null);
      return { ok: true, cleared: true, url: gone?.url ?? null };
    }
    const raw = Array.isArray(params.regions) ? params.regions : [];
    if (!raw.length) {
      throw new BrowserError('BAD_ARGS', 'annotate 要 regions: [{x,y,w,h,label}]（视口坐标，和 snapshot/query 的 rect 一样），或 clear:true');
    }
    const regions = raw.slice(0, 20).map((r, i) => ({
      x: Math.round(Number(r.x) || 0),
      y: Math.round(Number(r.y) || 0),
      w: Math.round(Number(r.w ?? r.width) || 0),
      h: Math.round(Number(r.h ?? r.height) || 0),
      label: String(r.label ?? r.text ?? '').slice(0, 60) || `#${i + 1}`,
    })).filter((r) => r.w > 0 && r.h > 0);
    if (!regions.length) throw new BrowserError('BAD_ARGS', 'regions 里没有有效的 w/h（都 ≤0）');
    const data = await evaluateFn(ANNOTATE_FN, { regions });
    return { ok: true, drawn: data?.drawn ?? regions.length, url: data?.url ?? null, regions };
  }

  /** 网络证据（0.44.0）：默认不抓；`enable` 打开后按环形缓冲记，`clear` 清空，其余情况返回最近几条。 */
  async function network(params = {}) {
    const caps = state.capture;
    if (params.enable === true) {
      if (!caps.enabled) {
        caps.enabled = true;
        caps.network = [];
        caps.console = [];
        if (state.cdp && !state.cdp.closed) armCapture(state.cdp, state.tabId);
      }
      return { enabled: true, entries: [], total: 0 };
    }
    if (params.enable === false) {
      caps.enabled = false;
      return { enabled: false, entries: [], total: 0 };
    }
    if (params.clear === true) caps.network = [];
    const filter = String(params.filter ?? '').trim();
    const list = caps.network.filter((e) => !filter || String(e.url).includes(filter));
    const limit = Math.min(Number(params.limit ?? 0) || 20, CAP_NET);
    const entries = list.slice(-limit);
    return { enabled: caps.enabled, entries, total: list.length, cleared: params.clear === true };
  }

  async function consoleLog(params = {}) {
    const caps = state.capture;
    if (params.enable === true) {
      if (!caps.enabled) {
        caps.enabled = true;
        caps.network = [];
        caps.console = [];
        if (state.cdp && !state.cdp.closed) armCapture(state.cdp, state.tabId);
      }
      return { enabled: true, entries: [], total: 0 };
    }
    if (params.enable === false) {
      caps.enabled = false;
      return { enabled: false, entries: [], total: 0 };
    }
    if (params.clear === true) caps.console = [];
    const level = String(params.level ?? '').trim().toLowerCase();
    const list = caps.console.filter((e) => !level || String(e.level).toLowerCase() === level);
    const limit = Math.min(Number(params.limit ?? 0) || 20, CAP_CON);
    const entries = list.slice(-limit);
    return { enabled: caps.enabled, entries, total: list.length, cleared: params.clear === true };
  }

  async function hover(params = {}) {
    await ensureFront('hover', params.force === true);
    const target = await resolveOne({ ...params, dx: Number(params.dx) || 0, dy: Number(params.dy) || 0 });
    const cdp = await page();
    const x = target.point ? target.point.x : target.rect.x + target.rect.w / 2 + (Number(params.dx) || 0);
    const y = target.point ? target.point.y : target.rect.y + target.rect.h / 2 + (Number(params.dy) || 0);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0, pointerType: 'mouse' });
    return { ok: true, point: { x, y }, desc: target.desc, rect: target.rect, relation: target.relation ?? 'none', coveredBy: target.hit ?? null };
  }

  async function click(params = {}) {
    // 0.67.0：先把窗口抬到前台并复核 —— 点之前就要看得见，不能点完才说窗口不在前面
    await ensureFront('click', params.force === true);
    const target = await resolveOne(params);
    const cdp = await page();
    const before = await evaluate('location.href');
    // 点之前的指纹：用来判「点了有没有反应」，而不是等上层 wait 到超时
    const fpBefore = await fingerprint();
    const point = target.point
      ? { x: target.point.x + 0, y: target.point.y + 0 }
      : {
        x: target.rect.x + target.rect.w / 2 + (Number(params.dx) || 0),
        y: target.rect.y + target.rect.h / 2 + (Number(params.dy) || 0),
      };
    const hit = target.hit ?? null;
    const relation = target.relation ?? 'none';
    const wantsCovered = params.force === true;
    let autoForced = null;
    // 只有 self（或点不到东西：元素在视口外/零尺寸）才认为「点下去就是它」。
    if (!wantsCovered && relation !== 'none' && relation !== 'self') {
      // 覆盖者是目标自己的子节点：<a> 里的 <span>、<button> 里的文字层，点它就是点目标 → 自动放行。
      if (relation === 'descendant') {
        autoForced = 'descendant';
      } else {
        // 老口径保留：id 相同或（无 id 且）文字以目标开头，视为同一目标。
        const same = target.desc.id ? hit?.id === target.desc.id : String(hit?.text ?? '').startsWith(String(target.desc.text ?? '').slice(0, 20));
        if (same) autoForced = 'same-target';
        else {
          return {
            ok: false,
            error: 'POINT_COVERED',
            point,
            desc: target.desc,
            rect: target.rect,
            coveredBy: hit,
            relation,
            note: relation === 'ancestor'
              ? '盖住它的是它的祖先容器（多半是浮层/面板把整块包住了）：点下去只会落到祖先上，先关浮层；确要点同一个点就传 force:true'
              : '要点的元素被别的元素盖住了；先关掉浮层，或传 force:true 硬点',
          };
        }
      }
    }
    const button = params.button === 'right' ? 'right' : params.button === 'middle' ? 'middle' : 'left';
    const count = Number(params.clickCount ?? 1) >= 2 ? 2 : 1;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, buttons: 0, pointerType: 'mouse' });
    for (let i = 1; i <= count; i += 1) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: point.x, y: point.y, button, buttons: button === 'left' ? 1 : button === 'right' ? 2 : 4, clickCount: i, pointerType: 'mouse',
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: point.x, y: point.y, button, buttons: 0, clickCount: i, pointerType: 'mouse',
      });
      if (i < count) await sleep(40);
    }
    const after = await settle(Number(params.settleMs ?? 260));
    // 点完必须自证：这一步替代了「上层 wait 到超时才发觉得没生效」
    const effect = await waitForEffect(fpBefore, Number(params.effectMs ?? 1200));
    const focus = await evaluateFn(FOCUS_FN, null).catch(() => null);
    const echo = await evaluateFn(
      String.raw`(function (sel) {
        if (!sel) return null;
        const el = document.querySelector(sel);
        if (!el) return null;
        return { value: el.value != null ? String(el.value).slice(0, 200) : null, checked: typeof el.checked === 'boolean' ? el.checked : null };
      })`,
      params.selector ?? '',
    ).catch(() => null);
    // 按钮/链接/菜单项点下去必须有反应；点输入框只是聚焦、点容器只是选中，不算「没生效」
    const tag = String(target.desc?.tag ?? '');
    const role = String(target.desc?.role ?? '');
    const type = String(target.desc?.type ?? '');
    const mustReact = ['a', 'button', 'summary'].includes(tag) || /button|link|menuitem|tab|option/i.test(role) || /^(submit|button|reset)$/i.test(type);
    // 链接指回当前地址（比如又点了一次同一个锚点）：本来就不会有任何变化，别当成没生效
    const inertAnchor = Boolean(target.desc?.href) && String(target.desc.href) === String(before ?? '');
    const noEffect = effect.effect === false && params.expectEffect !== false;
    const result = {
      ok: true,
      point,
      desc: target.desc,
      rect: target.rect,
      total: target.total,
      matchedBy: target.matchedBy ?? '',
      relation,
      coveredBy: hit,
      autoForced,
      urlBefore: before,
      url: after?.url ?? null,
      title: after?.title ?? '',
      navigated: Boolean(after?.url && before && after.url !== before),
      effect: effect.effect,
      effectChanged: effect.changed,
      effectWaitedMs: effect.waitedMs,
      mustReact,
      focus,
      echo,
    };
    if (noEffect && mustReact && !inertAnchor) {
      // 该有反应的控件点了没反应：明确报 NO_EFFECT，别让调用方再耗一个 30 秒的 wait
      return {
        ...result,
        ok: false,
        error: 'NO_EFFECT',
        note: `点了 ${target.desc?.tag ?? ''}「${String(target.desc?.text ?? '').slice(0, 24)}」，但 ${effect.waitedMs}ms 内 URL/标题/节点数/文本/勾选状态/对话框数一个都没变。` +
          '多半是：① 点在浮层或遮罩上；② 按钮其实没绑定（表单校验没过时它只闪一下）；③ 需要先提交失焦（type 的 commit）或先关弹窗。' +
          '下一步：see 一次（shot 或无变化就 query 看 DOM），别接着 wait。',
      };
    }
    if (noEffect) result.warn = 'NO_EFFECT';
    return result;
  }

  async function type(params = {}) {
    const text = String(params.text ?? '');
    if (!text) throw new BrowserError('BAD_ARGS', 'type 需要 text');
    await ensureFront('type', params.force === true);
    const cdp = await page();
    let target = null;
    if (params.id) {
      target = await resolveById({ id: params.id });
    } else if (params.selector || params.text2) {
      target = await resolveOne({ selector: params.selector, text: params.text2 });
    }
    if (target) {
      await evaluateFn(
        String.raw`(function (pt) {
          const el = document.elementFromPoint(pt.x, pt.y);
          if (!el) return false;
          el.focus();
          if (el.select) { try { el.select(); } catch (e) {} }
          else { try { document.execCommand('selectAll'); } catch (e) {} }
          return document.activeElement === el || (el.contains && el.contains(document.activeElement));
        })`,
        { x: target.rect.x + target.rect.w / 2, y: target.rect.y + target.rect.h / 2 },
      );
    }
    if (params.clear !== false) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] }).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }).catch(() => {});
    }
    if (text === '\\b') {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, commands: ['deleteBackward'] });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    } else {
      await cdp.send('Input.insertText', { text });
    }
    // 默认失焦提交：只写进输入框、不进模型的话，点保存会被必录校验打回（框架只认 change/blur）。
    const commit = params.commit !== false;
    const committed = commit ? await evaluateFn(COMMIT_FN, null).catch((error) => {
      if (process.env.SEEACT_DEBUG) console.error('[seeact] COMMIT_FN 失败：', error?.code, error?.message);
      return null;
    }) : null;
    const after = await settle(Number(params.settleMs ?? 150));
    const focus = await evaluateFn(FOCUS_FN, null).catch(() => null);
    const value = committed ? committed.after : (focus?.value ?? null);
    const wantBackspace = text === '\\b';
    // 密码框打码（0.11.8）：type 的结果会原样进会话日志，password 的明文不该出现在任何输出里。
    // 长度保持真实（「写入 N 字」还要有意义），只把内容换掉。
    const sensitive = String(target?.desc?.type ?? '').toLowerCase() === 'password';
    const mask = (s) => (sensitive && typeof s === 'string' ? '*'.repeat(Math.min(s.length, 64)) : s);
    return {
      ok: true,
      typed: mask(text),
      secret: sensitive || undefined,
      desc: sensitive && target?.desc ? { ...target.desc, value: undefined } : (target?.desc ?? null),
      committed: commit,
      commitInfo: committed,
      focus,
      verified: wantBackspace || value == null ? null : value === text,
      value: mask(value),
      url: after?.url ?? null,
    };
  }

  const KEY_MAP = {
    enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
    tab: { key: 'Tab', code: 'Tab', vk: 9 },
    escape: { key: 'Escape', code: 'Escape', vk: 27 },
    esc: { key: 'Escape', code: 'Escape', vk: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', vk: 8, commands: ['deleteBackward'] },
    delete: { key: 'Delete', code: 'Delete', vk: 46, commands: ['deleteForward'] },
    space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
    up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    home: { key: 'Home', code: 'Home', vk: 36 },
    end: { key: 'End', code: 'End', vk: 35 },
    pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
    pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  };
  const COMMANDS = {
    'ctrl+a': 'selectAll',
    'ctrl+c': 'copy',
    'ctrl+v': 'paste',
    'ctrl+x': 'cut',
    'ctrl+z': 'undo',
    'ctrl+y': 'redo',
  };

  async function keys(params = {}) {
    const chord = Array.isArray(params.keys) ? params.keys.map((k) => String(k).toLowerCase()) : [];
    if (!chord.length) throw new BrowserError('BAD_ARGS', 'keys 需要 keys，例如 ["ctrl","a"]');
    await ensureFront('keys', params.force === true);
    const cdp = await page();
    const mods = new Set(chord.filter((k) => ['ctrl', 'control', 'shift', 'alt', 'meta', 'win'].includes(k)));
    const main = chord.find((k) => !['ctrl', 'control', 'shift', 'alt', 'meta', 'win'].includes(k)) ?? '';
    let modifiers = 0;
    if (mods.has('alt')) modifiers |= 1;
    if (mods.has('ctrl') || mods.has('control')) modifiers |= 2;
    if (mods.has('meta') || mods.has('win')) modifiers |= 4;
    if (mods.has('shift')) modifiers |= 8;
    const named = KEY_MAP[main];
    const command = COMMANDS[`${[...mods].sort().join('+')}+${main}`.replace('control', 'ctrl')];
    const def = named ?? {
      key: main.length === 1 ? main : main,
      code: main.length === 1 && /[a-z]/i.test(main) ? `Key${main.toUpperCase()}` : main.length === 1 && /[0-9]/.test(main) ? `Digit${main}` : main,
      vk: main.length === 1 ? main.toUpperCase().charCodeAt(0) : 0,
    };
    const down = { type: 'rawKeyDown', key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, modifiers };
    if (def.text && !modifiers) down.text = def.text;
    if (command) down.commands = [command];
    if (def.commands && !command) down.commands = def.commands;
    await cdp.send('Input.dispatchKeyEvent', down);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, modifiers });
    const after = await settle(Number(params.settleMs ?? 200));
    const focus = await evaluateFn(FOCUS_FN, null).catch(() => null);
    return { ok: true, chord, url: after?.url ?? null, title: after?.title ?? '', focus };
  }

  async function read(params = {}) {
    // budget = 页面上下文预算（2026-12-07）：默认 8000 字，上限 20000；老调用的 `limit` 仍认。
    const limit = Math.min(Number(params.budget ?? params.limit ?? 0) || 8000, 20_000);
    if (params.id) {
      const id = String(params.id).trim();
      if (!/^e\d{1,4}$/i.test(id)) throw new BrowserError('BAD_ARGS', `id 只接受快照编号（e1、e2…），收到「${id}」`);
      const data = await evaluateFn(REF_TEXT_FN, { id, gen: state.snapshot?.gen });
      if (!data?.found) {
        throw new BrowserError('STALE_SNAPSHOT', `快照编号 ${id} 已失效（页面跳转过，或之后又 snapshot 过）——重新 snapshot 再读`, { url: data?.url });
      }
      const body = params.html ? data.html : data.text;
      return {
        text: String(body ?? '').slice(0, limit),
        truncated: String(body ?? '').length > limit,
        desc: { id },
        value: data.value ?? null,
        url: data.url ?? null,
        title: data.title ?? '',
      };
    }
    if (params.selector || params.text) {
      let info = null;
      if (params.selector) {
        info = await resolveOne({ ...params, all: false });
        const text = await evaluateFn(
          String.raw`(function (t) {
            const el = document.querySelector(t.selector);
            if (!el) return null;
            return { text: String(el.innerText != null ? el.innerText : el.textContent || ''), html: el.outerHTML ? String(el.outerHTML) : null, value: el.value != null ? String(el.value) : null };
          })`,
          { selector: params.selector },
        );
        const body = params.html ? text?.html : text?.text;
        return {
          selector: params.selector,
          desc: info.desc,
          text: String(body ?? '').slice(0, limit),
          truncated: String(body ?? '').length > limit,
          value: text?.value ?? null,
        };
      }
      // 按文字找的那种：元素已经定位到了，读它自己的文字（elementFromPoint 拿的就是它）
      info = await resolveOne({ ...params, all: false });
      const point = { x: info.rect.x + info.rect.w / 2, y: info.rect.y + info.rect.h / 2 };
      const text = await evaluateFn(
        String.raw`(function (pt) {
          const el = document.elementFromPoint(pt.x, pt.y);
          if (!el) return null;
          return { text: String(el.innerText != null ? el.innerText : el.textContent || ''), html: el.outerHTML ? String(el.outerHTML) : null, value: el.value != null ? String(el.value) : null };
        })`,
        point,
      );
      const body = params.html ? text?.html : text?.text;
      return {
        text: String(body ?? '').slice(0, limit),
        truncated: String(body ?? '').length > limit,
        desc: info.desc,
        value: text?.value ?? null,
      };
    }
    const body = await evaluate('({ text: document.body ? document.body.innerText : "", title: document.title, url: location.href })');
    const raw = String(body?.text ?? '').replace(/\n{3,}/g, '\n\n');
    return { url: body?.url ?? null, title: body?.title ?? '', text: raw.slice(0, limit), truncated: raw.length > limit };
  }

  /**
   * 带硬上限的页面侧等待。
   *
   * 2026-11-09 金蝶实测：等待期间页面一导航，CDP 目标被销毁，evaluateFn 的 Promise 永远不 settle，
   * 外层只能干等到工具调用超时（最长挂过 4 分钟）。等待本身必须有上限，超了就报 TIMEOUT。
   */
  async function waitEval(fn, arg, capMs) {
    const hinted = Number(arg && arg.timeoutMs) > 0 ? Number(arg.timeoutMs) + 5000 : 15000;
    const cap = Math.max(1000, Number(capMs) || hinted);
    let timer = null;
    const expired = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __expired: true }), cap);
    });
    try {
      const got = await Promise.race([evaluateFn(fn, arg), expired]);
      if (got && got.__expired) {
        throw new BrowserError('TIMEOUT', `等待超过 ${cap}ms 没返回（页面多半在等待期间导航了，CDP 目标被销毁）；换判据：先 browser({action:"open"}) 回到页面，再用短超时重试`, { waitedCap: cap });
      }
      return got;
    } finally {
      try { clearTimeout(timer); } catch { /* ignore */ }
    }
  }

  async function waitFor(params = {}) {
    const limit = Number(params.timeoutMs ?? 0) || 10_000;
    const started = Date.now();
    // 0.33.0：absent = 等它**消失**（提示条自己收掉、loading 转圈结束、登录后离开某页）。
    // 判据全部在页面侧倒过来判断：命中即返回，超时即「它还在」。
    const absent = params.absent === true;
    if (params.selector) {
      // 页面侧自己轮询：跨进程来回更少，也不会因为一次慢查询就废掉整个等待
      const found = await waitEval(
        String.raw`(async function (t) {
          const deadline = Date.now() + t.timeoutMs;
          while (Date.now() < deadline) {
            const el = document.querySelector(t.selector);
            const present = Boolean(el && el.getBoundingClientRect().width > 0);
            if (t.absent ? !present : present) return { ok: true, waited: t.timeoutMs - (deadline - Date.now()) };
            await new Promise((r) => setTimeout(r, 100));
          }
          return { ok: false };
        })`,
        { selector: params.selector, timeoutMs: Math.min(limit, 60_000), absent },
      );
      return { ok: Boolean(found?.ok), waitedMs: Date.now() - started, selector: params.selector, absent };
    }
    if (params.text) {
      const needle = JSON.stringify(String(params.text));
      const found = await waitEval(
        String.raw`(async function (t) {
          const deadline = Date.now() + t.timeoutMs;
          while (Date.now() < deadline) {
            const has = Boolean(document.body && (document.body.innerText || '').indexOf(t.needle) >= 0);
            if (t.absent ? !has : has) return { ok: true };
            await new Promise((r) => setTimeout(r, 100));
          }
          return { ok: false };
        })`,
        { needle: String(params.text), timeoutMs: Math.min(limit, 60_000), absent },
      );
      return { ok: Boolean(found?.ok), waitedMs: Date.now() - started, text: needle, absent };
    }
    if (params.expression) {
      const found = await waitEval(
        String.raw`(async function (t) {
          const deadline = Date.now() + t.timeoutMs;
          while (Date.now() < deadline) {
            let truthy = false;
            try { truthy = Boolean(eval(t.expression)); } catch (e) {}
            if (t.absent ? !truthy : truthy) return { ok: true };
            await new Promise((r) => setTimeout(r, 100));
          }
          return { ok: false };
        })`,
        { expression: String(params.expression), timeoutMs: Math.min(limit, 60_000), absent },
      );
      return { ok: Boolean(found?.ok), waitedMs: Date.now() - started, expression: params.expression, absent };
    }
    if (params.urlContains) {
      // 登录/跳转后的判据：URL 里出现这串字就算到了。已经满足就立刻返回（配合 :not 用表达式更细）。
      const needle = String(params.urlContains);
      const found = await waitEval(
        String.raw`(async function (t) {
          const deadline = Date.now() + t.timeoutMs;
          while (Date.now() < deadline) {
            const has = location.href.indexOf(t.needle) >= 0;
            if (t.absent ? !has : has) return { ok: true, url: location.href };
            await new Promise((r) => setTimeout(r, 100));
          }
          return { ok: false, url: location.href };
        })`,
        { needle, timeoutMs: Math.min(limit, 60_000), absent },
      );
      return { ok: Boolean(found?.ok), waitedMs: Date.now() - started, urlContains: needle, url: found?.url ?? null, absent };
    }
    throw new BrowserError('BAD_ARGS', 'wait 需要 selector / text / expression / urlContains 之一');
  }

  async function shot(params = {}) {
    const cdp = await page();
    let clip = null;
    let desc = null;
    if (params.selector || params.text || params.id) {
      const target = await resolveOne(params);
      clip = { x: target.rect.x, y: target.rect.y, width: target.rect.w, height: target.rect.h, scale: 1 };
      desc = target.desc;
    }
    // MCP 档的图片上限（--image-width，默认 1280）：用 CDP clip.scale 直接按目标宽抓，不二次编解码。
    // 目标宽按「CSS 宽 × devicePixelRatio」算（元素取 rect.w，整屏取视口宽）；DSH 侧 imageWidth=0
    // 不注入 maxWidth，走原路径（原生像素）。任何情况下都不主动放大。
    const maxWidth = Number(params.maxWidth) > 0 ? Math.round(Number(params.maxWidth)) : 0;
    let metrics = null;
    if (maxWidth > 0) {
      const m = await cdp.send('Runtime.evaluate', {
        expression: '({ w: window.innerWidth, h: window.innerHeight, x: window.scrollX, y: window.scrollY, dpr: window.devicePixelRatio || 1 })',
        returnByValue: true,
      });
      metrics = m?.result?.value ?? null;
    }
    const dpr = Number(metrics?.dpr) > 0 ? Number(metrics.dpr) : 1;
    const args = { format: 'png' };
    if (clip) {
      if (maxWidth > 0 && clip.width * dpr > maxWidth) clip.scale = maxWidth / (clip.width * dpr);
      args.clip = clip;
    }
    else if (params.fullPage === true) args.captureBeyondViewport = true;
    else if (maxWidth > 0 && metrics) {
      const w = Number(metrics.w) || 0;
      const h = Number(metrics.h) || 0;
      if (w > 0 && h > 0 && w * dpr > maxWidth) {
        args.clip = { x: Number(metrics.x) || 0, y: Number(metrics.y) || 0, width: w, height: h, scale: maxWidth / (w * dpr) };
      }
    }
    const result = await cdp.send('Page.captureScreenshot', args, 20_000);
    if (!result?.data) throw new BrowserError('CDP_ERROR', '截图没拿到数据');
    const dir = shotDir();
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `browser-${Date.now()}.png`);
    const buffer = Buffer.from(result.data, 'base64');
    await writeFile(file, buffer);
    state.lastShot = file;
    return { file, bytes: buffer.length, clip, desc };
  }

  async function evaluateExpression(params = {}) {
    const expression = String(params.expression ?? '');
    if (!expression) throw new BrowserError('BAD_ARGS', 'eval 需要 expression');
    // eval 里改状态和点一下没区别（location.href=…、form.submit()）→ 同样要前台可见
    await ensureFront('eval', params.force === true);
    const cdp = await page();
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: params.userGesture === true,
    });
    if (result.exceptionDetails) {
      throw new BrowserError('PAGE_ERROR', String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '页面报错').slice(0, 600));
    }
    // 小结果按原类型返回（数字就是数字、对象就是对象）：模型读起来不用再解一层 JSON 字符串。
    let value = result.result?.value ?? null;
    if (value === undefined) value = null;
    if (typeof value === 'string') {
      return value.length > 4000 ? { value: value.slice(0, 4000), truncated: true } : { value, truncated: false };
    }
    if (value !== null && typeof value === 'object') {
      const json = JSON.stringify(value);
      if (json && json.length > 4000) return { value: json.slice(0, 4000), truncated: true };
    }
    return { value, truncated: false };
  }

  async function closeTab(params = {}) {
    if (!state.port) throw new BrowserError('BROWSER_DOWN', '浏览器还没起');
    const cdp = await page();
    const id = state.tabId;
    await cdp.send('Page.close', {}, 5000).catch(() => {});
    cdp.close();
    state.cdp = null;
    state.tabId = null;
    return { ok: true, closed: id };
  }

  /** 杀掉自己起的浏览器进程树（Windows 上必须靠 taskkill /T，进程自己不会带走子进程）。 */
  async function killTree(pid) {
    await new Promise((resolve) => {
      const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      child.on('exit', () => resolve());
      child.on('error', () => resolve());
    });
  }

  /**
   * 先请浏览器自己退（CDP Browser.close），实在不走在 killTree。
   * 光 taskkill /F 会让 Edge 认为上次是崩溃，下次启动就弹「意外关闭 · 还原页面」气泡 —— 那是用户桌面上的东西，
   * 用户看到的就是「你又开了一堆浏览器」（2026-11-09 连报两次）。
   */
  async function gracefulClose(port) {
    if (!port || typeof WebSocket !== 'function') return false;
    try {
      const info = await httpJson(port, '/json/version', { timeoutMs: 1200 });
      const url = info?.webSocketDebuggerUrl;
      if (!url) return false;
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          try { ws.close(); } catch { /* ignore */ }
          resolve();
        };
        const ws = new WebSocket(url);
        const timer = setTimeout(done, 1500);
        ws.addEventListener('open', () => {
          try { ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); } catch { /* ignore */ }
        });
        ws.addEventListener('message', () => { clearTimeout(timer); done(); });
        ws.addEventListener('error', () => { clearTimeout(timer); done(); });
        ws.addEventListener('close', () => { clearTimeout(timer); done(); });
      });
      for (let i = 0; i < 14; i += 1) {
        if (!(await probe(port))) return true;
        await sleep(150);
      }
      return false;
    } catch {
      return false;
    }
  }

  async function shutdown(params = {}) {
    const pid = state.pid;
    const proc = state.proc;
    const attached = state.attached;
    const resumed = state.resumed === true;
    const port = state.port;
    state.cdp?.close();
    state.cdp = null;
    state.tabId = null;
    state.port = 0;
    state.version = null;
    state.attached = false;
    state.resumed = false;
    state.proc = null;
    state.pid = null;
    state.snapshot = null;
    state.capture.network = [];
    state.capture.console = [];
    let closed = false;
    let graceful = false;
    if (!attached && pid && params.keep !== true) {
      graceful = await gracefulClose(port);
      // 正常退出后进程要几秒才散；还活着（或刚才没走成）才强杀，免得留下半死实例
      const alive = () => {
        if (!proc) return true;
        return proc.exitCode === null && proc.signalCode === null;
      };
      for (let i = 0; i < 20 && graceful && alive(); i += 1) await sleep(150);
      if (!graceful || alive()) await killTree(pid);
      closed = true;
      // taskkill 是异步的：等端口真的关掉再回话，否则调用方紧接着 launch 会撞上半死的实例
      for (let i = 0; i < 24; i += 1) {
        if (!port) break;
        if (!(await probe(port))) break;
        await sleep(150);
      }
    } else if (!attached && !pid && resumed && port && params.keep !== true) {
      // 上一条会话留下的浏览器（我们手里没有进程句柄）：只能走 CDP 请它自己退，退不掉也别硬杀
      graceful = await gracefulClose(port);
      closed = graceful;
    }
    if (closed || params.keep !== true) {
      // 端口记号一起删掉：留着会让下一次 attach 去连一个已经关掉的端口
      try { rmSync(path.join(state.profile || profileDir(), 'seeact-port'), { force: true }); } catch { /* 没有就算了 */ }
      // 0.67.0：pid 记号同样清掉 —— 浏览器已经关了，留着会拿一个死 pid 去抬窗口
      try { rmSync(path.join(state.profile || profileDir(), 'seeact-pid'), { force: true }); } catch { /* 没有就算了 */ }
      resolvedPid = 0;
    }
    return { ok: true, closed, pid: pid ?? null, port: port || null, graceful };
  }

  return {
    status,
    launch,
    attach,
    tabs,
    useTab,
    open,
    snapshot,
    query,
    // 2026-12-25 · P0 screenRev：画面版本探针（URL/标题/节点数/文本哈希/勾选/对话框）。失败回 null。
    fingerprint,
    resolveOne,
    hover,
    click,
    type,
    keys,
    read,
    // 2026-12-07 · P1：页面上下文（@ 引用当前页的数据面）+ 画圈批注
    context,
    annotate,
    waitFor,
    shot,
    evaluate: evaluateExpression,
    network,
    console: consoleLog,
    closeTab,
    shutdown,
    // 0.67.0：台架 / 诊断用 —— 手动复核一次「窗口在不在前台」，或看最近一次的复核结果
    ensureFront,
    get frontInfo() { return lastFront; },
    async dispose() {
      await shutdown({ keep: false }).catch(() => {});
      await front.dispose().catch(() => {});
    },
    get pid() { return state.pid; },
    get port() { return state.port; },
    get snapshotInfo() { return state.snapshot; },
    get captureInfo() { return { enabled: state.capture.enabled, network: state.capture.network.length, console: state.capture.console.length }; },
  };
}

export default createBrowser;
