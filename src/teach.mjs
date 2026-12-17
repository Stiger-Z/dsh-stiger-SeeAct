/**
 * teach.mjs —— 0.41.0 · A：**你在里面自己操作一遍，它在旁边看**（演示录制器）。
 *
 * 与 0.40.0 的「教学模式」分工：
 *   · 教学模式（B）= 你指挥、它动手，一步一停；它知道用哪条通道、哪个控件，但没有可执行步骤；
 *   · 演示录制器（A）= 你自己动手，它只在旁边**看**（每 350 ms 采一拍焦点控件 + 鼠标 + 前台窗口），
 *     事后把看到的东西推成一份 `routine.json` 草稿 —— 能回放、能定时，但**是草稿**。
 *
 * 三条口径（写在最前面，改实现前先看这三条）：
 *   1. **只看不点**：采样走引擎的 `focused_element`，只读光标/鼠标键/前台窗口/焦点控件；
 *      录制期间它一次都不派发输入、不激活窗口。所以「录制时它自己动了鼠标」这种事故不可能发生。
 *   2. **只当草稿**：轮询漏得掉东西（悬停、快捷键、拖动、自绘控件），推出来的步骤**必须人看过再存**；
 *      所以 CLI/界面的默认行为都是先给预览（可删），存不存由人点。
 *   3. **不留密码、不留坐标、不留旧 id**：密码框只记「这一格要人来做」，值一个字不落盘；
 *      坐标与元素 id 一律不写进步骤（换分辨率就错，回放按 UIA 名字现场找）。
 *
 * 纯函数 + 一个采样循环：循环把「怎么采样」从外面传（`sample` / `hitTest`），
 * 这样台架能喂合成样本测 deriveSteps，不必真的动桌子上的鼠标。
 */

import { ROUTINE_VERSION } from './skill/routine.mjs';

/** 采样间隔：350 ms。快过人的手速太多会白烧 CPU，慢了会漏点击（配合鼠标「按下沿」一位就不漏）。 */
export const SAMPLE_MS = 350;
/** `act learn`（模型驱动的那条路）一次最长 10 分钟 —— 再长就不是「教一遍」了，是上班。
 *  0.96.1 起界面 / CLI 的「录屏教学时长」不再套这个上限（用户要求不设上限），`recordTeach` 自己也不兜这个数。 */
export const MAX_MS = 600000;
/**
 * 默认录 5 分钟（0.49.0 起；此前 60 秒）：点开单据录入页、填几行、再保存，一分钟常常不够。
 * 不是写死的 —— 设置 → 运行参数「录屏教学时长」（`agent.json` 的 `recordSeconds`，10 秒起、不设上限）
 * 才是活的默认值，这个常量只在配置读不到时兜底；CLI `--seconds` / HTTP body `seconds` 仍可临时覆盖。
 */
export const DEFAULT_MS = 300000;
/** 步骤上限：再多就不是一份能核对的草稿了。 */
export const MAX_STEPS = 60;
/** 打字停顿这么久就当成「这一段打完了」，收成一个 type 步骤。 */
export const TYPE_SETTLE_MS = 900;
/** 两次点击落在同一个控件上、间隔小于这个数 = 双击（不然会抄成两步 click）。
 *  阈值要盖住「中间隔了一拍采样」（350 × 2 = 700 ms）—— 真双击 ~200–500 ms，但 350 ms 一拍会漏掉中间那拍。 */
const DOUBLE_CLICK_MS = 800;
/** 这些窗口是「见行自己」：录到它们身上没意义，跳过（也不把它们写进前置条件）。 */
const OWN_WINDOW_RE = /见行|SeeAct|DeepSeek Harness|dsh-app:\/\//i;

/** 这个窗口是不是见行自己（或它的界面壳子）。 */
export function isOwnWindowTitle(title) {
  return OWN_WINDOW_RE.test(String(title ?? ''));
}

/** 控件能不能当「名字」用：UIA 的 Name 是非空的才算（回放走 `find({query})` 精确名匹配）。 */
function usableLabel(info) {
  const name = String(info?.name ?? '').trim();
  return name || '';
}

/**
 * 这些名字是「窗口根 / 容器」不是控件：金蝶 XPF 的自绘区被点到时，hit-test 常回窗口名本身或
 * `DataPanel` 这类容器 —— 当成步骤交出去等于教模型「点一个不存在的东西」（0.65.0 真机实拍踩到：
 * 60 步里有 10 步是 `click「金蝶云星空」` / `click「DataPanel」`）。
 */
const CONTAINER_NAME_RE = /^(datapanel|document|panel|pane|window|root|rootvisual|contentpresenter|contentcontrol|canvas|grid)$/i;

/**
 * 一步动作的「名字」：优先光标底下那个控件的，其次焦点控件。
 * 窗口名本身、容器名一律不算（要不了就说「没认到」，进 notes 让人补 —— **不猜**）。
 */
function pickLabel(info, windowTitle = '') {
  const name = usableLabel(info);
  if (!name) return '';
  if (windowTitle && name === windowTitle) return '';
  if (CONTAINER_NAME_RE.test(name)) return '';
  return name;
}

/** 一拍的窗口标题（前台窗口没了就退回焦点控件所在窗口的标题，再没有就空）。 */
function windowTitleOf(sample) {
  return String(sample?.foreground?.title ?? '').trim();
}

/** 控件身份：同一个控件在相邻两拍里要能被认出来（hwnd + automationId/name + 位置）。 */
function controlKey(sample) {
  const f = sample?.focused;
  if (!f) return '';
  const rect = f.rect ?? {};
  return [
    f.nativeWindowHandle ?? '',
    f.automationId ?? '',
    f.name ?? '',
    f.controlType ?? '',
    Math.round(Number(rect.x ?? 0)),
    Math.round(Number(rect.y ?? 0)),
  ].join('|');
}

/** 这一拍焦点是不是落在一个能打字的控件上。 */
function isTextControl(focused) {
  const type = String(focused?.controlType ?? '');
  return type === 'Edit' || type === 'Document';
}

/**
 * 采样循环：录 `ms` 毫秒，每 `everyMs` 拍一次，把每一拍原样收着（不边采边推步骤 ——
 * 推步骤是 deriveSteps 的事，纯函数，台架能单独测）。
 *
 * @param {object} opts
 * @param {() => Promise<object>} opts.sample  一拍采样（CLI/界面传 `engine.focusedElement`）
 * @param {(point:{x:number,y:number}) => Promise<object>} [opts.hitTest]
 *        真有点击时补一次「光标底下是什么控件」（`engine.elementAt`）；不给就只靠焦点控件
 * @param {(point:{x:number,y:number}) => Promise<{x:number,y:number,width:number,height:number}|null>} [opts.capture]
 *        UIA 认不出名字时，补一张窗口截图并给出「光标在图里的位置」（D5b 像素步骤）；
 *        不给就还是只记「这步没抄」到 notes
 * @param {number} [opts.ms] 录多久（默认 5 min，不设上限；到时或 shouldStop 才停）
 * @param {number} [opts.everyMs] 采样间隔（默认 350 ms）
 * @param {() => boolean} [opts.shouldStop] 外部叫停（Esc / 界面上按停）
 * @param {(tick:{elapsedMs:number, samples:number, hint:string}) => void} [opts.onTick] 每拍回调（界面显示进度）
 * @returns {Promise<{samples:object[], elapsedMs:number, stopReason:string, errors:string[]}>}
 */
export async function recordTeach({
  sample,
  hitTest = null,
  capture = null,
  ms = DEFAULT_MS,
  everyMs = SAMPLE_MS,
  shouldStop = null,
  onTick = null,
} = {}) {
  if (typeof sample !== 'function') throw new Error('recordTeach 需要 sample() —— 怎么采样要外面传');
  const total = Math.max(Number(ms) || DEFAULT_MS, 1000);
  const step = Math.min(Math.max(Number(everyMs) || SAMPLE_MS, 100), 5000);
  const startedAt = Date.now();
  const samples = [];
  const errors = [];
  let stopReason = 'time';
  let prevDown = false;

  while (true) {
    const elapsed = Date.now() - startedAt;
    if (elapsed >= total) { stopReason = 'time'; break; }
    if (typeof shouldStop === 'function' && shouldStop()) { stopReason = 'stopped'; break; }

    let snap = null;
    try {
      snap = await sample();
    } catch (error) {
      errors.push(`采样失败：${error?.message ?? error}`);
      // 连错三次就别硬撑了：多半是引擎没了，继续录只会录出一份空壳
      if (errors.length >= 3) { stopReason = 'error'; break; }
    }
    if (snap && snap.ok !== false) {
      const row = {
        at: Number(snap.at) || Date.now(),
        cursor: snap.cursor ?? null,
        mouse: snap.mouse ?? { left: false, right: false },
        foreground: snap.foreground ?? null,
        focused: snap.focused ?? null,
        hit: null,
      };
      // 「按下沿」只在真有这一位时才补 hit-test：一次 hit-test 是跨进程调用，
      // 每拍都做会把 350 ms 的节奏拖成 1 s 以上，人的操作就跟不上了。
      const edge = samples.length > 0 && (row.mouse.leftEdge === true || row.mouse.rightEdge === true);
      const downEdge = samples.length > 0 && row.mouse.left === true && prevDown === false;
      if ((edge || downEdge) && typeof hitTest === 'function' && row.cursor) {
        try { row.hit = await hitTest({ x: row.cursor.x, y: row.cursor.y }); } catch { row.hit = null; }
      }
      // 像素步骤（D5b）：控件认不出名字时补一张窗口截图，把「光标在图里的位置」记下来。
      // 只在真点下去、且 UIA 确实没名字时做（一次截图 200 ms 左右，不能每拍都截）。
      if ((edge || downEdge) && typeof capture === 'function' && row.cursor && !clickLabel(row)) {
        try {
          const pixel = await capture({ x: row.cursor.x, y: row.cursor.y });
          if (pixel && Number(pixel.width) > 0 && Number(pixel.height) > 0) row.pixel = pixel;
        } catch { row.pixel = null; }
      }
      prevDown = row.mouse.left === true;
      samples.push(row);
      if (typeof onTick === 'function') {
        onTick({
          elapsedMs: Date.now() - startedAt,
          samples: samples.length,
          hint: row.foreground?.title ? `${row.foreground.title}` : '（没有前台窗口）',
        });
      }
    }
    const spent = Date.now() - startedAt;
    const wait = Math.max(0, Math.min(step, total - spent));
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }

  return { samples, elapsedMs: Date.now() - startedAt, stopReason, errors };
}

/** 一步一步推出来的步骤里，「点一下」的标签（优先光标底下的那个控件，其次焦点控件；容器名不算）。 */
function clickLabel(row) {
  const title = windowTitleOf(row);
  const hitLabel = pickLabel(row?.hit, title);
  if (hitLabel) return hitLabel;
  return pickLabel(row?.focused, title);
}

/** 「没认到控件」时记给人看的原因：是压根没名字，还是只认到了窗口/容器。 */
function whyNoLabel(row) {
  const title = windowTitleOf(row);
  const raw = usableLabel(row?.hit) || usableLabel(row?.focused);
  if (!raw) return '那个控件 UIA 没有名字';
  if (title && raw === title) return `只认到了窗口本身（「${raw}」），没认到具体控件`;
  return `只认到了容器（「${raw}」），没认到具体控件`;
}

/**
 * 把采样序列推成步骤（纯函数：台架喂合成样本就能测，不用真的动鼠标）。
 *
 * 认得出：点一下 / 双击 / 在输入框里打一段字 / 换了窗口（先等它出现再激活）。
 * 认不出：悬停、右键菜单里的项、快捷键、拖动、自绘控件里的点击（UIA 不给名字）——
 * 这些进 `notes`，让人在存之前自己补，**不猜**。
 *
 * @param {object[]} samples recordTeach 收下的那些拍
 * @returns {{steps:object[], notes:string[], windows:string[], truncated:boolean}}
 */
export function deriveSteps(samples, { ownWindow = isOwnWindowTitle } = {}) {
  const rows = (Array.isArray(samples) ? samples : []).filter((row) => {
    const title = windowTitleOf(row);
    return !title || !ownWindow(title);
  });
  const steps = [];
  const notes = [];
  const windows = [];
  let typing = null;
  let currentWindow = '';
  let currentHwnd = 0;
  let lastClick = null;
  let lastAt = 0;

  const pushStep = (step, at) => {
    steps.push({ ...step, at: Number(at) || 0 });
    lastAt = Number(at) || lastAt;
  };

  const flushTyping = (at) => {
    if (!typing) return;
    const done = typing;
    typing = null;
    const title = done.windowTitle;
    const label = pickLabel(done.focused, title);
    if (done.isPassword) {
      pushStep({
        tool: 'act',
        action: 'type',
        manual: true,
        target: { name: label || undefined, windowTitle: title || undefined },
        args: label ? { name: label, windowTitle: title || undefined } : {},
        note: '这一格是密码/口令：只记了「要人来做」，值一个字都没落盘',
      }, at);
      notes.push('有一格是密码框：草稿里只留了「停下来交给人」，值没记');
      return;
    }
    if (!label) {
      const raw = usableLabel(done.focused);
      const why = !raw ? '那个框 UIA 没有名字' : `那个框只认到了容器（「${raw}」）`;
      notes.push(`在「${title || '某个窗口'}」里打过字，但${why} —— 这一步没抄，回放时自己补一步 type`);
      return;
    }
    const text = String(done.value ?? '');
    if (!text.trim()) return; // 打了一段又全删了：不算一步
    pushStep({
      tool: 'act',
      action: 'type',
      target: { name: label, windowTitle: title || undefined },
      args: { name: label, windowTitle: title || undefined, text },
    }, at);
  };

  const addClick = (row, button) => {
    const label = clickLabel(row);
    const title = windowTitleOf(row);
    if (!label) {
      // 像素步骤（D5b）：认不出控件、但录制时补到了截图位置 → 记成坐标步骤。
      // 自证在保存侧做（`validateRoutine` 要求点坐标必须带窗口标题），所以这里必须拿到标题。
      const pixel = row?.pixel;
      if (pixel && title && Number(pixel.width) > 0 && Number(pixel.height) > 0) {
        const step = {
          tool: 'act',
          action: 'click',
          target: { windowTitle: title },
          args: { windowTitle: title },
          point: { x: Number(pixel.x), y: Number(pixel.y) },
          shot: { width: Number(pixel.width), height: Number(pixel.height) },
          note: `UIA 认不出这个控件（${whyNoLabel(row)}），按录制时的坐标记；回放前会核一次「${title}」还在不在`,
        };
        if (button === 'right') step.args.button = 'right';
        pushStep(step, row.at);
        lastClick = null;
        return;
      }
      notes.push(`在「${title || '某个窗口'}」里点了一下（光标 ${row?.cursor?.x ?? '?'},${row?.cursor?.y ?? '?'}），${whyNoLabel(row)} —— 这一步没抄`);
      return;
    }
    // 双击：同一个控件、间隔很短 → 收成一步（不然回放会点两次，选中和打开是两回事）
    if (lastClick && lastClick.label === label && Math.abs(Number(row.at) - lastClick.at) <= DOUBLE_CLICK_MS && button === 'left') {
      const prev = steps[steps.length - 1];
      if (prev && prev.action === 'click') {
        prev.action = 'double_click';
        prev.note = '录制时这一下是双击';
        lastClick = null;
        return;
      }
    }
    const action = 'click';
    const step = {
      tool: 'act',
      action,
      target: { name: label, windowTitle: title || undefined },
      args: { name: label, windowTitle: title || undefined },
    };
    if (button === 'right') {
      step.args.button = 'right';
      step.note = '录制时这一下是右键';
    }
    pushStep(step, row.at);
    lastClick = { label, at: Number(row.at) || 0 };
  };

  for (const [index, row] of rows.entries()) {
    const title = windowTitleOf(row);
    const hwnd = Number(row?.foreground?.nativeWindowHandle ?? 0);

    // ① 换窗口：先等它出现，再把它调到前台（回放时点/打都落在前台那个窗口上）
    if (title && (hwnd !== currentHwnd || title !== currentWindow)) {
      flushTyping(row.at);
      const fresh = windows.length === 0;
      if (!windows.includes(title)) windows.push(title);
      currentWindow = title;
      currentHwnd = hwnd || currentHwnd;
      if (!fresh) {
        pushStep({ tool: 'act', action: 'wait', target: { windowTitle: title }, args: { windowTitle: title, timeoutMs: 8000 } }, row.at);
      }
      pushStep({ tool: 'act', action: 'activate', target: { windowTitle: title }, args: { windowTitle: title } }, row.at);
    }

    // ② 点击（低位 = 上次问过之后按下过，快点也漏不掉；高位 = 现在还按着，按住不放时只算一次）
    if (index > 0 && (row?.mouse?.leftEdge === true || row?.mouse?.rightEdge === true)) {
      flushTyping(row.at);
      addClick(row, row?.mouse?.rightEdge === true ? 'right' : 'left');
    }

    // ③ 打字：只看焦点控件里的值怎么变（值变长 = 在打字；停了 TYPE_SETTLE_MS 就收一段）
    const focused = row?.focused;
    if (focused && isTextControl(focused)) {
      const key = controlKey(row);
      const value = typeof focused.value === 'string' ? focused.value : null;
      if (typing && typing.key !== key) flushTyping(row.at);
      if (value !== null && focused.isPassword !== true) {
        if (!typing) {
          typing = { key, focused, windowTitle: title, value, isPassword: false, lastAt: Number(row.at) || 0 };
        } else {
          typing.focused = focused;
          typing.value = value;
          typing.lastAt = Number(row.at) || 0;
        }
      } else if (value !== null && focused.isPassword === true) {
        // 密码框：只记「有一格要人来做」，值不进内存之外的任何地方
        if (!typing) typing = { key, focused, windowTitle: title, value: '', isPassword: true, lastAt: Number(row.at) || 0 };
        typing.lastAt = Number(row.at) || 0;
      }
    } else if (typing && Number(row.at) - typing.lastAt > TYPE_SETTLE_MS) {
      flushTyping(typing.lastAt);
    }
  }
  flushTyping(lastAt || Date.now());

  // 收尾：去掉完全重复的相邻步（同一控件连点两下、窗口没真变时的重复 activate），再限 60 步
  const cleaned = [];
  for (const step of steps) {
    const prev = cleaned[cleaned.length - 1];
    const same = prev && prev.action === step.action
      && (prev.target?.name ?? prev.target?.windowTitle) === (step.target?.name ?? step.target?.windowTitle)
      && prev.manual === step.manual;
    if (same) { prev.at = step.at; continue; }
    cleaned.push(step);
  }
  const truncated = cleaned.length > MAX_STEPS;
  const kept = cleaned.slice(0, MAX_STEPS).map((step, i) => {
    const { at, ...rest } = step;
    return { n: i + 1, ...rest };
  });
  if (truncated) notes.push(`抄到的步骤超过 ${MAX_STEPS} 步，只留了前 ${MAX_STEPS} 步 —— 后面的自己补，或者分两次录`);
  if (!kept.length) notes.push('一拍有效动作都没看到：确认录的时候真的在那台机器上点了/打了字（不是在见行自己的窗口里）');

  return { steps: kept, notes, windows, truncated };
}

/**
 * 把推出来的步骤包成一份可回放的 `routine.json`（形状照 `src/skill/routine.mjs` 的契约）。
 * 前置条件只写「第一条 activate 的那个窗口」——录制里没看到窗口就空着（回放现场找）。
 */
export function buildRoutine({ name, title = '', steps = [], windows = [], createdAt = new Date().toISOString() } = {}) {
  const preconditions = [];
  const firstWindow = windows[0] || '';
  if (firstWindow) preconditions.push({ type: 'window', titleContains: firstWindow });
  return {
    version: ROUTINE_VERSION,
    name: String(name ?? '').trim(),
    title: String(title || name || '').trim(),
    createdAt,
    source: { kind: 'demo', steps: steps.length, recordedAt: createdAt },
    preconditions,
    steps,
    postconditions: [],
  };
}

/** 给人看的一句摘要（CLI 与界面共用；别写两套口吻）。 */
export function summarizeSteps({ steps = [], notes = [] } = {}) {
  const lines = [];
  const clicks = steps.filter((s) => s.action === 'click' || s.action === 'double_click').length;
  const types = steps.filter((s) => s.action === 'type' && !s.manual).length;
  const manual = steps.filter((s) => s.manual).length;
  const wins = steps.filter((s) => s.action === 'activate').length;
  lines.push(`看到 ${steps.length} 步：点 ${clicks} 次 · 打字 ${types} 段 · 换窗口 ${wins} 次${manual ? ` · 要人做 ${manual} 处` : ''}`);
  for (const note of notes) lines.push(`· ${note}`);
  return lines.join('\n');
}
