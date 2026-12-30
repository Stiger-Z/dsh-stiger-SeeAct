/**
 * wait.mjs — `see({action:"wait"})` 的谓词与循环（0.17.0，纯函数 + 注入时钟）。
 *
 * 为什么要有它：0.16.0 之前「等一个状态」只能反复 `see`，一次调用是一整个模型往返
 * （3–8 s + 一份 token）。等待本身不该花 token —— 把循环放进一次工具调用里，
 * 条件成立立刻返回，到点返回**带证据的超时**（最后一帧 + 在等什么），模型拿到就能换通道。
 *
 * 边界（刻意不做的事）：
 *  - 不改成 60 Hz 闭环：这里一拍 200–5000 ms，是「秒级判断」的档位；实时控制律属于独立脚本。
 *  - 不做常驻哨兵：工具调用是同步的，常驻监视器要么污染提示词、要么在模型不在场时无人收事件。
 *  - 超时是**软的**：最后一拍可能多花一次采集/OCR（引擎调用有自己的硬超时），结果里如实标 `soft`。
 *
 * 纯逻辑都在这里（`tools/selftest.mjs` 用假时钟 + 假探针驱动），index.js 只负责接引擎。
 */

/** 支持的谓词。第五种 `element-value`（0.17.2）读控件 ValuePattern，不是看像素。 */
export const WAIT_TYPES = Object.freeze(['pixel-change', 'text-appears', 'text-disappears', 'window-appears', 'element-value']);

/**
 * 哪些谓词收 `absent:true`（0.33.0）—— 「等它不成立」，也就是等它消失。
 *
 * 只有单一判据的两种：`window-appears`（等窗口关掉）、`element-value`（等控件值不再含某串 / 变空）。
 * 文字那两种**本来就成对**（appears / disappears），再叠 absent 只会让人写反；
 * `pixel-change` 是「变了就算」，否定它等于等画面静止，那是另一件事（要用 watch 比对，不是这里）。
 */
export const WAIT_NEGATABLE = Object.freeze(['window-appears', 'element-value']);

/** 默认与硬上限（`timeoutMs` 上限 60 s：一次工具调用不该把会话卡更久）。 */
export const WAIT_DEFAULTS = Object.freeze({
  timeoutMs: 20_000,
  maxTimeoutMs: 60_000,
  minTimeoutMs: 200,
  intervalMs: 600,
  minIntervalMs: 200,
  maxIntervalMs: 5_000,
});

const TEXT_TYPES = new Set(['text-appears', 'text-disappears']);

/**
 * 规整 `until` 参数。
 * 接受**字符串简写**（`until:"过账成功"` = 等这行字出现），或对象
 * `{type, text, region:{x,y,w,h}}`；`element-value` 另要 `id` 或 `query`（0.17.2）。
 * `text-appears` 也可用 `texts:[…]` 等任一条出现；`{"text-appears":"保存"}` 这种键名写法归一成 `text`（0.97.0）。
 * 非法值立刻回 BAD_ARGS —— 不猜。
 *
 * @param {unknown} raw
 * @returns {{ok:true, until:{type:string,text:string|null,texts?:string[],region:object|null,id:string|null,query:string|null,absent:boolean}}|{ok:false,code:string,message:string}}
 */
export function normalizeUntil(raw) {
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { ok: false, code: 'BAD_ARGS', message: 'until 是空字符串：要么写要等的字，要么传 {type,text} 对象' };
    return { ok: true, until: { type: 'text-appears', text, region: null, id: null, query: null, absent: false } };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'BAD_ARGS',
      message: `until 要给对象（或用字符串简写）：{type:"${WAIT_TYPES.join('"|"')}", text?, region?, id?, query?, absent?}`,
    };
  }
  const type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
  if (!WAIT_TYPES.includes(type)) {
    return { ok: false, code: 'BAD_ARGS', message: `until.type 不认识 "${raw.type ?? ''}"（可选 ${WAIT_TYPES.join(' / ')}）` };
  }
  // 兼容模型实测写法 {"text-appears":"保存","type":"text-appears"}：键名当 text。
  let text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text && TEXT_TYPES.has(type) && typeof raw[type] === 'string') text = raw[type].trim();
  // texts（只配 text-appears）：等任一条出现。成功/失败两条一起等，别拆成两次 wait 空等。
  let texts = null;
  if (raw.texts !== undefined) {
    if (!Array.isArray(raw.texts)) {
      return { ok: false, code: 'BAD_ARGS', message: 'until.texts 要给字符串数组（任一条出现）' };
    }
    const list = raw.texts.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
    if (list.length < 2) {
      return { ok: false, code: 'BAD_ARGS', message: 'until.texts 至少给两条字（只给一条就用 text）' };
    }
    if (type !== 'text-appears') {
      return { ok: false, code: 'BAD_ARGS', message: 'until.texts 只配 text-appears（等消失是全部消失，不是任一条）' };
    }
    texts = list;
    text = list[0];
  }
  if (TEXT_TYPES.has(type) && !text) {
    return { ok: false, code: 'BAD_ARGS', message: `until.type=${type} 必须给 text（要等的那些字；也可用 until.texts 任一条出现）` };
  }
  if (type === 'window-appears' && !text) {
    return { ok: false, code: 'BAD_ARGS', message: 'until.type=window-appears 必须给 text（窗口标题里的一段字）' };
  }
  let absent = false;
  if (raw.absent !== undefined) {
    if (typeof raw.absent !== 'boolean') {
      return { ok: false, code: 'BAD_ARGS', message: 'until.absent 只收 true / false（不是字符串）' };
    }
    absent = raw.absent;
  }
  if (absent && !WAIT_NEGATABLE.includes(type)) {
    const hint = type === 'text-appears'
      ? '要等这行字消失，就用 type:"text-disappears"'
      : type === 'text-disappears'
        ? '要等这行字出现，就用 type:"text-appears"'
        : 'pixel-change 没有否定形式：等具体文字/控件消失，或先用 watch 判断画面是否静止';
    return { ok: false, code: 'BAD_ARGS', message: `until.absent 不能和 type=${type} 一起用（${hint}）` };
  }
  let region = null;
  if (raw.region != null) {
    const r = normalizeRect(raw.region);
    if (!r) {
      return { ok: false, code: 'BAD_ARGS', message: 'until.region 要四个数 {x,y,w,h}（屏幕像素；w/h 必须 > 0）' };
    }
    region = r;
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
  const query = typeof raw.query === 'string' && raw.query.trim() ? raw.query.trim() : null;
  if (type === 'element-value' && !id && !query) {
    return {
      ok: false,
      code: 'BAD_ARGS',
      message: 'until.type=element-value 要给 id（`act find` 拿的）或 query（控件名/文字）—— 空 text = 等这个控件有内容',
    };
  }
  const until = { type, text: text || null, region, id, query, absent };
  if (texts) until.texts = texts;
  return { ok: true, until };
}

/** `{x,y,w,h}` 全为有限数且 w/h > 0 → 规整成整数；否则 null。 */
export function normalizeRect(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const w = Number(raw.w ?? raw.width);
  const h = Number(raw.h ?? raw.height);
  if (![x, y, w, h].every((v) => Number.isFinite(v))) return null;
  if (w <= 0 || h <= 0) return null;
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

/**
 * 规整两个时间参数。
 * @returns {{timeoutMs:number, intervalMs:number}}
 */
export function normalizeWaitOptions(args = {}) {
  const rawTimeout = Number(args.timeoutMs);
  const rawInterval = Number(args.intervalMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? clamp(Math.round(rawTimeout), WAIT_DEFAULTS.minTimeoutMs, WAIT_DEFAULTS.maxTimeoutMs)
    : WAIT_DEFAULTS.timeoutMs;
  const intervalMs = Number.isFinite(rawInterval) && rawInterval > 0
    ? clamp(Math.round(rawInterval), WAIT_DEFAULTS.minIntervalMs, WAIT_DEFAULTS.maxIntervalMs)
    : WAIT_DEFAULTS.intervalMs;
  return { timeoutMs, intervalMs };
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/** 一句人话描述在等什么（回执、超时证据、状态行都用它）。 */
export function describeUntil(until) {
  if (!until) return '？';
  const region = until.region ? ` @区域(${until.region.x},${until.region.y},${until.region.w}×${until.region.h})` : '';
  switch (until.type) {
    case 'pixel-change': return `画面变化${region}`;
    case 'text-appears':
      return until.texts?.length
        ? `文字「${until.texts.join('」或「')}」任一条出现${region}`
        : `文字「${until.text}」出现${region}`;
    case 'text-disappears': return `文字「${until.text}」消失${region}`;
    case 'window-appears':
      return until.absent ? `标题含「${until.text}」的窗口关掉` : `窗口标题含「${until.text}」`;
    case 'element-value': {
      const who = until.query ? `控件「${until.query}」` : `控件 ${until.id}`;
      if (!until.absent) return until.text ? `${who}的值出现「${until.text}」` : `${who}有内容（值非空）`;
      return until.text ? `${who}的值不再含「${until.text}」` : `${who}变空（值清掉）`;
    }
    default: return `${until.type}${region}`;
  }
}

/** 点是否落在矩形内（含边界）。 */
export function rectContains(rect, x, y) {
  if (!rect) return true;
  return x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;
}

/** 两个矩形是否相交（任一为空 = 不限 → true）。 */
export function rectsOverlap(a, b) {
  if (!a || !b) return true;
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * 一张采集结果里「有没有变」，可选只看某个区域。
 * @param {{changed?:boolean, changeBBox?:object|null}|null} sheet
 * @param {object|null} region
 * @returns {{hit:boolean, bbox:object|null, reason:string}}
 */
export function changeCondition(sheet, region = null) {
  if (!sheet) return { hit: false, bbox: null, reason: '没拿到画面' };
  const bbox = sheet.changeBBox ?? null;
  if (!sheet.changed) return { hit: false, bbox: null, reason: '画面没变' };
  if (region && bbox && !rectsOverlap(bbox, region)) {
    return { hit: false, bbox, reason: `变化在 (${bbox.x},${bbox.y},${bbox.w}×${bbox.h})，不在指定区域` };
  }
  return { hit: true, bbox, reason: '画面变了' };
}

/**
 * OCR 结果里字在不在。
 * `result.matched` 优先（后端按 query 命中，带词框），没有就退回逐行包含判断。
 * @param {{matched?:Array, lines?:Array}|null} result
 * @param {string} text
 * @param {object|null} region
 */
export function textCondition(result, text, region = null) {
  const needle = String(text ?? '').trim().toLowerCase();
  if (!needle) return { hit: false, evidence: null, reason: '没有要等的字' };
  if (!result) return { hit: false, evidence: null, reason: 'OCR 没返回' };
  if (result.ok === false) return { hit: false, evidence: null, reason: `OCR 失败：${result.error ?? '未知'}` };
  const words = [];
  for (const hit of Array.isArray(result.matched) ? result.matched : []) {
    const word = hit?.word;
    if (!word || typeof word.text !== 'string') continue;
    if (!word.text.toLowerCase().includes(needle)) continue;
    words.push({ text: word.text, x: Number(word.x), y: Number(word.y), w: Number(word.width ?? word.w), h: Number(word.height ?? word.h) });
  }
  if (!words.length) {
    for (const line of Array.isArray(result.lines) ? result.lines : []) {
      const t = typeof line?.text === 'string' ? line.text : '';
      if (!t.toLowerCase().includes(needle)) continue;
      const b = line.boundingBox ?? {};
      words.push({ text: t, x: Number(b.x), y: Number(b.y), w: Number(b.width ?? b.w), h: Number(b.height ?? b.h) });
    }
  }
  const inRegion = region ? words.filter((w) => rectContains(region, Number.isFinite(w.x) ? w.x : region.x, Number.isFinite(w.y) ? w.y : region.y)) : words;
  if (inRegion.length) return { hit: true, evidence: inRegion[0], reason: `命中「${inRegion[0].text}」` };
  if (words.length && region) return { hit: false, evidence: words[0], reason: '命中了，但不在指定区域' };
  return { hit: false, evidence: null, reason: '这行字还没出现' };
}

/**
 * `texts` 的任一条命中（0.97.0）：成功横幅和失败横幅一起等，别拆成两次 wait 空等。
 * 命中时带回 `which`，回执能说清是哪一条先出现。
 * @param {{matched?:Array, lines?:Array}|null} result
 * @param {string[]} texts
 * @param {object|null} region
 */
export function textsCondition(result, texts, region = null) {
  const list = (Array.isArray(texts) ? texts : []).map((text) => String(text ?? '').trim()).filter(Boolean);
  if (list.length < 2) return { hit: false, evidence: null, reason: 'texts 少于两条，用 text' };
  if (result?.ok === false) return textCondition(result, list[0], region);
  let last = null;
  for (const text of list) {
    const cond = textCondition(result, text, region);
    if (cond.hit) return { ...cond, which: text };
    last = cond;
  }
  return { hit: false, evidence: last?.evidence ?? null, reason: `这些字都还没出现（${list.join(' / ')}）` };
}

/**
 * UIA 查询结果里窗口在不在（`find` 带 windowTitle 时：窗口不存在 → WINDOW_NOT_FOUND）。
 * @param {{items?:Array, error?:string, windowRect?:object|null}|null} result
 */
export function windowCondition(result, title, absent = false) {
  const needle = String(title ?? '').trim();
  if (!needle) return { hit: false, windowRect: null, reason: '没有要等的窗口标题' };
  if (!result) return { hit: false, windowRect: null, reason: 'UIA 没返回' };
  if (result.error === 'WINDOW_NOT_FOUND') {
    // absent：这个标题的窗口已经没了，才算等到（0.33.0，等「保存」对话框关掉这类）
    if (absent) return { hit: true, windowRect: null, reason: `标题含「${needle}」的窗口已经关了` };
    return { hit: false, windowRect: null, reason: `没有标题含「${needle}」的窗口` };
  }
  if (result.error) return { hit: false, windowRect: null, reason: `UIA 失败：${result.error}` };
  if (absent) return { hit: false, windowRect: result.windowRect ?? null, reason: `标题含「${needle}」的窗口还在` };
  return { hit: true, windowRect: result.windowRect ?? null, reason: `窗口标题含「${needle}」` };
}

/**
 * 控件当前值够不够格（0.17.2 的 `element-value`）。
 *
 * 为什么单独一条：OCR 看的是**画面上的字**，金额/数量/折扣这类框会把小数点、千分位认花；
 * UIA 的 ValuePattern 读的是**控件里的字符串**，稳得多。代价是很多自绘控件没实现 ValuePattern ——
 * 那时不能装成功，也不能装失败：返回 `how:'no-value-pattern'`，由接线层（index.js）退回 OCR 看画面。
 *
 * @param {{value?:string|null, hasValuePattern?:boolean, masked?:boolean, name?:string}|null} info
 * @param {string|null} text 期望值片段；空/null = 只要「有内容」
 * @param {boolean} [absent] true = 反过来：等值里**不再**含这段字（text 省略 = 等框被清空）
 * @returns {{hit:boolean, value:string|null, how:string, reason:string}}
 */
export function valueCondition(info, text, absent = false) {
  const want = String(text ?? '').trim();
  if (!info) return { hit: false, value: null, how: 'missing', reason: '还没读到这个控件' };
  if (info.hasValuePattern === false) {
    return { hit: false, value: null, how: 'no-value-pattern', reason: '这个控件没有 ValuePattern（自绘界面常见）' };
  }
  const value = typeof info.value === 'string' ? info.value : null;
  if (value === null) return { hit: false, value: null, how: 'no-value', reason: '控件没给值（不是输入框，或还没渲染）' };
  const masked = info.masked === true || (/^[•*·●○]+$/.test(value) && value.length > 0);
  if (masked) {
    // 密码框只比长度：值本身读不出来，也不该读出来。
    if (absent) {
      const hit = want ? value.length !== want.length : value.length === 0;
      return { hit, value, how: 'masked', reason: hit ? '密码框长度已经不是原来那个了' : `密码框长度仍是 ${value.length}` };
    }
    const hit = want ? value.length === want.length : value.length > 0;
    return { hit, value, how: 'masked', reason: hit ? '密码框长度对上了' : `密码框长度 ${value.length} 还没对上` };
  }
  if (absent) {
    // 0.33.0：等它「不成立」—— 不写 text = 等这个框被清空（保存后金额框归零/清掉那种）
    if (!want) {
      const hit = value.trim() === '';
      return { hit, value, how: 'value', reason: hit ? '控件已经空了' : `控件里还有「${value}」` };
    }
    const hit = !value.includes(want);
    return { hit, value, how: 'value', reason: hit ? `值里已经没有「${want}」了（现在「${value}」）` : `值还是「${value}」` };
  }
  if (!want) {
    return { hit: value.trim() !== '', value, how: 'value', reason: value.trim() ? '控件已经有内容' : '控件还是空的' };
  }
  const hit = value.includes(want);
  return { hit, value, how: 'value', reason: hit ? `值是「${value}」` : `现在值是「${value}」` };
}

/**
 * 等待主循环。
 *
 * 探针由调用方注入（`probe({budget, tick})`）：返回
 * `{hit, reason, fatal?, ...}`；`fatal` 是「等下去也没用」的错误码（如引擎挂了），立刻结束。
 * 时钟与 sleep 也注入 —— 自检用假时钟，300 行的循环才能 1 ms 跑完。
 *
 * @param {{
 *   until:{type:string,text:string|null,region:object|null},
 *   timeoutMs:number,
 *   intervalMs:number,
 *   probe:(info:{budget:number, tick:number, elapsed:number}) => Promise<{hit:boolean, reason?:string, fatal?:string}>,
 *   now?:() => number,
 *   sleep?:(ms:number) => Promise<void>,
 * }} req
 */
export async function runWait({ until, timeoutMs, intervalMs, probe, now = Date.now, sleep = defaultSleep, signal = null }) {
  const t0 = now();
  const seen = [];
  let ticks = 0;
  let last = null;
  const cancelled = () => ({
    ok: false,
    aborted: true,
    code: 'CANCELLED',
    message: '调用方取消了等待',
    waitedMs: now() - t0,
    ticks,
    until,
    last,
    trail: seen,
  });
  for (;;) {
    if (signal?.aborted) return cancelled();
    const elapsed = now() - t0;
    if (elapsed >= timeoutMs) break;
    const budget = Math.max(1, timeoutMs - elapsed);
    ticks += 1;
    let res;
    try {
      res = await probe({ budget, tick: ticks, elapsed });
    } catch (error) {
      if (signal?.aborted) return cancelled();
      return {
        ok: false,
        code: 'WAIT_PROBE_FAILED',
        message: `第 ${ticks} 拍探针抛错：${error?.message ?? error}`,
        waitedMs: now() - t0,
        ticks,
        until,
        last,
      };
    }
    if (signal?.aborted) return cancelled();
    last = res ?? null;
    if (res?.reason) {
      seen.push(String(res.reason));
      if (seen.length > 5) seen.shift();
    }
    if (res?.hit) {
      return { ok: true, triggered: true, waitedMs: now() - t0, ticks, until, last: res, trail: seen };
    }
    if (res?.fatal) {
      return { ok: false, code: res.fatal, message: res.reason ?? res.fatal, waitedMs: now() - t0, ticks, until, last: res, trail: seen };
    }
    const remain = timeoutMs - (now() - t0);
    if (remain <= 0) break;
    await sleep(Math.min(intervalMs, remain), signal);
  }
  if (signal?.aborted) return cancelled();
  return { ok: true, triggered: false, code: 'WAIT_TIMEOUT', waitedMs: now() - t0, ticks, until, last, trail: seen };
}

function defaultSleep(ms, signal = null) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/**
 * 超时/失败时的回执正文：说清「在等什么、等多久、最后一拍看到什么」。
 * 报文字数受控（截断 80 字），别为了报错再灌一大段。
 */
export function describeWaitFailure(result) {
  const waited = (Number(result?.waitedMs) || 0) / 1000;
  const what = describeUntil(result?.until);
  const trail = (Array.isArray(result?.trail) ? result.trail : []).slice(-2).join('；');
  const tail = trail ? ` · 最后一拍：${short(trail, 80)}` : '';
  return `等了 ${waited.toFixed(1)}s 没等到 ${what}（试了 ${result?.ticks ?? 0} 次）${tail}`;
}

function short(text, limit) {
  const s = String(text ?? '');
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}
