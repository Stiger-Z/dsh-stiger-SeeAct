/**
 * app-probe.mjs —— 「换一个没见过的程序，先探一次选路」（1.1.49）。
 *
 * 为什么要有这条：**能不能看见，跟着程序走，不跟着我们走**。同一台机器上实测（2026-11-26）：
 *   · 金蝶 BOS 设计器（DevExpress）  UIA 只给壳名（树是 `Node0`，按名字 0 条）· MSAA 755 个节点、字在 accValue
 *   · 金蝶云星空客户端（XPF）        UIA 有名字（见 skill kingdee-uia-annotate）
 *   · 浏览器页面                    两边都只有壳，内容只在 CDP（驾驶手册 §2 实测）
 * 所以每接一个新程序（客户现场最常发生），第一件事是**量一次它属于哪一档**，而不是先上手点、
 * 点偏了再换方案。量完把结论记一行台账（`00、DSH助手\reports\程序选路台账.md`），下次同类直接查。
 *
 * 只读：不激活窗口、不点、不打字、不动前台 —— 和 `doctor` 同口径，客户机上也能直接跑。
 *
 * 档位定义（顺序就是「越靠前越便宜、越靠前越该先用」）：
 *   ① MSAA   毫秒级，像素级坐标 + 语义（DevExpress / Qt / 老 WinForms 的救命档）
 *   ② UIA    毫秒级，控件树（WPF / WinUI / Electron / 多数国产客户端）
 *   ③ 键盘   Tab 序 / Alt 字母 / 快捷键 —— 无树的 DirectUI 最能救，**本工具测不了**，只提醒人去试一次
 *   ④ OCR    0.1–0.3 s，只剩像素可读时（框级精度低于 ①②，且认错字无法自证）
 *   ⑤ 像素   截图 + 变化检测：只能取证，定位靠人
 *   ⑥ 叫人   连 ①②④ 都空时，比让模型猜一次便宜
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { createState, getEngine } from './core/exec.mjs';
import { defaultSettings } from './core/settings.mjs';

/** 档位编号（对外就是「档 ①」这种说法，别改数字）。 */
export const TIERS = [
  { no: 1, key: 'msaa', name: 'MSAA', cost: '毫秒' },
  { no: 2, key: 'uia', name: 'UIA 控件树', cost: '毫秒' },
  { no: 3, key: 'keyboard', name: '键盘（Tab / Alt 字母 / 快捷键）', cost: '毫秒' },
  { no: 4, key: 'ocr', name: 'OCR 认字', cost: '0.1–0.3 s' },
  { no: 5, key: 'pixel', name: '截图 + 变化检测', cost: '~1 s' },
  { no: 6, key: 'human', name: '交给人', cost: '一分钟' },
];

/** ①–⑥ 的圈号（别在输出里手写，序号和 mark 对不上过一次）。 */
const MARKS = ['①', '②', '③', '④', '⑤', '⑥'];

/**
 * 每档的硬上限：探的是一个**没见过的程序**，它可能卡死（模态框、主线程忙、无响应窗口）。
 * 探路工具自己绝不能被目标程序拖住 —— 超时按「该档未通过」算，并 interrupt 掉在跑的后端调用。
 */
const LIMITS = {
  warm: 15000,
  windows: 15000,
  msaa: 25000,
  uia: 20000,
  ocr: 30000,
};

/** UIA 里这些类型是「壳」：有名字但不代表内容可定位（标题栏、菜单栏、滚动条…）。 */
const SHELL_TYPES = new Set(['TitleBar', 'MenuBar', 'ScrollBar', 'StatusBar', 'ToolTip']);

function clamp(text, max = 40) {
  const s = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** 窗口一行话。两种形状都认：引擎的 `windows()` 给 `nativeWindowHandle/processId`，
 *  我们自己拼的展示对象给 `hwnd/pid` —— 以前只认一种，输出里出现过 `hwnd undefined`。 */
function windowLabel(win) {
  const rect = win.rect ?? {};
  const size = Number(rect.w) > 0 && Number(rect.h) > 0 ? `${rect.w}×${rect.h}@(${rect.x},${rect.y})` : '尺寸未知';
  const handle = win.hwnd ?? win.nativeWindowHandle;
  const proc = win.pid ?? win.processId;
  return `${clamp(win.name, 48) || '(无标题)'} · hwnd ${handle} · pid ${proc} · ${size}`;
}

/** 按 title / pid / hwnd 挑一扇窗口；挑不到就把候选列出来（「我说了标题但没匹配上」必须能当场看懂）。 */
export function pickWindow(windows, { title, pid, hwnd } = {}) {
  const all = Array.isArray(windows) ? windows : [];
  const wantTitle = typeof title === 'string' ? title.trim().toLowerCase() : '';
  const wantPid = Number(pid) > 0 ? Math.trunc(Number(pid)) : 0;
  const wantHwnd = Number(hwnd) > 0 ? Math.trunc(Number(hwnd)) : 0;
  const hit = all.filter((win) => {
    if (wantHwnd && win.nativeWindowHandle !== wantHwnd) return false;
    if (wantPid && win.processId !== wantPid) return false;
    if (wantTitle && !String(win.name ?? '').toLowerCase().includes(wantTitle)) return false;
    return true;
  });
  // 同一 pid 常常有好几扇（主窗 + 弹层 + 隐藏面板）：取面积最大的那扇，弹层让它自己去 listWindows 数。
  hit.sort((a, b) => (Number(b.rect?.w) * Number(b.rect?.h)) - (Number(a.rect?.w) * Number(a.rect?.h)));
  return { hit: hit[0] ?? null, candidates: hit.length, all };
}

/**
 * 带硬超时的一步。超时 = 该档未通过（不是工具失败），并 interrupt 在跑的后端调用（ps1 那条路会被掐）。
 */
async function timed(fn, limitMs, onTimeout) {
  const started = Date.now();
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ __timeout: true }), limitMs);
  });
  try {
    const raced = await Promise.race([fn().then((value) => ({ value })).catch((err) => ({ error: err })), timeout]);
    if (raced && raced.__timeout) {
      try { await onTimeout?.(); } catch { /* 掐不掉就等它自己结束，结论已经定了 */ }
      return { ok: false, ms: Date.now() - started, timeout: true, error: `超过 ${limitMs} ms 没回来（该档按未通过算）` };
    }
    if (raced.error) return { ok: false, ms: Date.now() - started, error: String(raced.error?.message ?? raced.error) };
    return { ok: true, ms: Date.now() - started, value: raced.value };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 跑一次探路。返回 `{code, payload}`；`write` 是输出钩子（台架拿它抓文本，别直接 process.stdout）。
 *
 * `code`：0 = 探完（结论可能是「只能看像素」）/ 1 = 引擎起不来 / 2 = 参数或窗口找不到。
 */
export async function runAppProbe({
  root,
  version,
  title = '',
  pid = 0,
  hwnd = 0,
  json = false,
  skipOcr = false,
  out = '',
  write = (text) => process.stdout.write(text),
} = {}) {
  const line = (text = '') => write(`${text}\n`);
  const banner = () => line(`见行（SeeAct）探路 · ${version ?? ''}`.trim());
  const state = createState();
  // 探路不要蓝框、不要 Esc 钩子：这两个都会另起进程，而探路本身一个写动作都没有。
  const settings = defaultSettings({ overlay: false, esc: false });
  let engine;
  try {
    engine = getEngine(state, settings);
  } catch (err) {
    banner();
    line(`✗ 引擎起不来：${String(err?.message ?? err)}`);
    line('  下一步：先跑 `doctor`（桌面探针那一节），引擎不通谈不到选档。');
    return { code: 1, payload: { ok: false, error: 'ENGINE_DOWN', detail: String(err?.message ?? err) } };
  }
  const abort = async () => { try { engine.interrupt('probe-timeout'); } catch { /* 进程可能已经没了 */ } };

  const tiers = TIERS.map((tier) => ({ ...tier, ok: false, ms: 0, detail: '', sample: [] }));
  const byKey = Object.fromEntries(tiers.map((tier) => [tier.key, tier]));
  byKey.keyboard.detail = '未自动测（Tab 序 / Alt 字母 / 快捷键要人试一次）';
  const payload = { ok: false, version: version ?? '', target: null, tiers, verdict: null };

  try {
    // 预热单独限时：真机上它起的是常驻 PowerShell（冷启 ~2.5 s），卡住就意味着后面全要等。
    const warm = await timed(() => engine.warm(), LIMITS.warm, abort);
    if (!warm.ok) {
      banner();
      line(`✗ 引擎预热失败：${warm.error}`);
      line('  下一步：`doctor` 看桌面 UIA / 缩放那节（引擎锁、PowerShell、DPI 三样）。');
      return { code: 1, payload: { ...payload, error: 'ENGINE_NOT_READY', detail: warm.error } };
    }

    const scan = await timed(() => engine.windows(), LIMITS.windows, abort);
    if (!scan.ok) {
      banner();
      line(`✗ 列不出顶层窗口：${scan.error}`);
      return { code: 1, payload: { ...payload, error: 'LIST_WINDOWS_FAILED', detail: scan.error } };
    }
    const { hit, candidates, all } = pickWindow(scan.value, { title, pid, hwnd });
    payload.windowsScanned = all.length;
    if (!hit) {
      banner();
      line(`未找到目标窗口（title="${title}" pid=${pid || '?'} hwnd=${hwnd || '?'}）· 共 ${all.length} 扇可见顶层窗口`);
      for (const win of all.slice(0, 12)) line(`   · ${windowLabel(win)}`);
      if (all.length > 12) line(`   … 还有 ${all.length - 12} 扇；用 act listWindows 看全`);
      line('  改法：`--title 一部分标题` / `--pid <进程号>` / `--hwnd <句柄>` 三者给一个即可。');
      return { code: 2, payload: { ...payload, error: 'WINDOW_NOT_FOUND' } };
    }
    const target = { windowTitle: hit.name, processId: hit.processId, nativeWindowHandle: hit.nativeWindowHandle };
    payload.target = { title: hit.name, pid: hit.processId, hwnd: hit.nativeWindowHandle, rect: hit.rect ?? null, sameProcessWindows: candidates };

    // ── ① MSAA：一次拿文字 + accLocation 矩形。childWindows 必开 —— DevExpress 的面板各在自己的子 hwnd 里，
    //     只看主窗口等于只看壳（1.1.47 实测：主窗 0 节点、开子窗口后 755 节点）。
    const msaa = await timed(() => engine.msaaFind({
      ...target,
      query: '',
      maxResults: 5,
      maxNodes: 4000,
      maxDepth: 24,
      childWindows: true,
      budgetMs: 8000,
    }), LIMITS.msaa, abort);
    const msaaValue = msaa.ok ? msaa.value : null;
    byKey.msaa.ms = msaa.ms;
    byKey.msaa.ok = Boolean(msaaValue?.ok) && msaaTexts(msaaValue).length > 0;
    byKey.msaa.detail = msaa.ok
      ? (msaaValue?.ok
        ? `${msaaValue.nodes} 个节点 / ${msaaValue.windows} 扇子窗口 / 带字 ${msaaTexts(msaaValue).length}${msaaValue.truncated ? '（只扫到命中数，树还更大）' : ''}`
        : `后端拒绝：${msaaValue?.error ?? '?'} ${clamp(msaaValue?.message, 60)}`)
      : msaa.error;
    byKey.msaa.sample = msaaTexts(msaaValue).slice(0, 3);

    // ── ② UIA：数「带名字、且不是壳」的元素（find 会把标题栏/菜单栏也回一堆，壳对定位没用）。
    const uia = await timed(() => engine.find({
      ...target,
      query: '',
      maxResults: 60,
      maxNodes: 1500,
      maxDepth: 8,
    }), LIMITS.uia, abort);
    const uiaItems = uia.ok && Array.isArray(uia.value?.items) ? uia.value.items : [];
    const named = uiaItems.filter((item) => clamp(item.name, 60).length > 0 && !SHELL_TYPES.has(String(item.controlType ?? '')));
    const types = {};
    for (const item of named) {
      const key = String(item.controlType || '(未知类型)');
      types[key] = (types[key] ?? 0) + 1;
    }
    const typeText = Object.entries(types).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([key, count]) => `${key}×${count}`).join(' · ');
    byKey.uia.ms = uia.ms;
    byKey.uia.ok = named.length >= 3;
    byKey.uia.detail = uia.ok
      ? `${uiaItems.length} 个元素 / 能定位的 ${named.length}${typeText ? `（${typeText}）` : ''}${uia.value?.truncated ? '（截断）' : ''}`
      : uia.error;
    byKey.uia.sample = named.slice(0, 3).map((item) => `${item.controlType}「${clamp(item.name, 24)}」`);

    // ── ④ OCR：前两档都读不到字时才知道「只剩像素」；能读到也算一条底线证据。
    if (skipOcr) {
      byKey.ocr.detail = '跳过（--skip-ocr）';
    } else {
      const ocr = await timed(() => engine.ocr({ ...target, maxLines: 3, maxWidth: 1600 }), LIMITS.ocr, abort);
      const value = ocr.ok ? ocr.value : null;
      byKey.ocr.ms = ocr.ms;
      byKey.ocr.ok = Boolean(value?.ok) && Number(value?.lineCount) > 0;
      byKey.ocr.detail = ocr.ok
        ? (value?.ok
          ? `${value.ocrEngine === 'paddle' ? 'PP-OCRv6' : '系统 OCR'} 读出 ${value.lineCount} 行${value.note ? `（${clamp(value.note, 40)}）` : ''}`
          : `后端拒绝：${value?.error ?? '?'}`)
        : ocr.error;
      byKey.ocr.sample = (value?.lines ?? []).slice(0, 3).map((row) => `「${clamp(row.text, 24)}」`);
    }

    // ── 结论：第一个通过的档就是「这个程序的档」；更便宜但没通过的，原因已经留在上面几行。
    const winner = [byKey.msaa, byKey.uia, byKey.ocr].find((tier) => tier.ok) ?? null;
    const verdict = winner
      ? {
        tier: winner.no,
        key: winner.key,
        name: winner.name,
        text: `档 ${MARKS[winner.no - 1]} ${winner.name}`,
        next: winner.key === 'msaa'
          ? 'act({action:"msaa", windowTitle:"…", query:"…", controlType:"…"})（坐标取 center，来自 accLocation）'
          : winner.key === 'uia'
            ? 'act({action:"find", windowTitle:"…", query:"…"}) → 用元素 id/name 点，别用坐标'
            : 'click({ocr:"画面上的字"}) / see({action:"ocr"})（框级精度低于 ①②，认错字要自证）',
      }
      : {
        tier: 5,
        key: 'pixel',
        name: '截图 + 变化检测',
        text: '档 ⑤ 只剩像素（①②④ 全空）',
        next: 'see({action:"shot"}) 取证 → 坐标按比例换算 → 点完用 expectAt / 回读值自证；先试一次键盘（Tab / Alt 字母）再谈坐标',
      };
    payload.ok = Boolean(winner);
    payload.verdict = verdict;
    payload.tiers = tiers;
  } catch (err) {
    banner();
    line(`✗ 探路中断：${String(err?.message ?? err)}`);
    return { code: 1, payload: { ...payload, error: 'PROBE_FAILED', detail: String(err?.message ?? err) } };
  } finally {
    // 每条早退（引擎不答 / 窗口找不到 / 探路中断）也必须掐掉常驻 PowerShell：不掐的话它的管道还开着，
    // node 进程会一直挂着不退出（1.1.49 实测：标题不匹配那条挂了 4 分钟，看着像「探路很慢」）。
    try { await engine.dispose(); } catch { /* 进程可能已经没了 */ }
  }

  if (out) {
    try {
      const file = /\.json$/i.test(out) ? out : join(out, `probe-${Date.now()}.json`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      payload.written = file;
    } catch (err) {
      payload.written = '';
      payload.writeError = String(err?.message ?? err);
    }
  }

  if (json) {
    line(JSON.stringify(payload, null, 2));
    return { code: 0, payload };
  }

  banner();
  line(`目标窗口：${windowLabel({ name: payload.target.title, hwnd: payload.target.hwnd, pid: payload.target.pid, rect: payload.target.rect ?? {} })}`);
  if (payload.target.sameProcessWindows > 1) line(`   同一进程还有 ${payload.target.sameProcessWindows - 1} 扇窗口；弹层请用 act listWindows 单独探`);
  line(`扫到可见顶层窗口：${payload.windowsScanned} 扇`);
  line('');
  for (const tier of payload.tiers.filter((item) => item.no <= 4)) {
    const mark = tier.no === 3 ? '·' : tier.ok ? '✓' : '✗';
    const ms = tier.ms > 0 ? `${(tier.ms / 1000).toFixed(1)} s · ` : '';
    line(`${MARKS[tier.no - 1]} ${tier.name.padEnd(24, ' ')} ${mark} ${ms}${tier.detail}`);
    for (const sample of tier.sample) line(`     · ${sample}`);
  }
  line(`${MARKS[4]} 截图取证 / ${MARKS[5]} 交给人 · 只在 ①②④ 全空时才用（定位靠人，不靠猜）`);
  line('');
  line(`结论：${payload.verdict.text}`);
  line(`  下一步：${payload.verdict.next}`);
  if (payload.verdict.tier >= 4) {
    line(`  别忘了 ${MARKS[2]}：先试 Tab 序 / Alt 字母 / 程序自己的快捷键 —— 无控件树时它比图像定位稳一个数量级。`);
  }
  line('  记一行台账：00、DSH助手\\reports\\程序选路台账.md（程序名 / 版本 / 档位 / 证据），下次同类先查它。');
  if (payload.written) line(`  JSON：${payload.written}`);
  if (payload.writeError) line(`  ! JSON 没写成：${payload.writeError}`);
  return { code: 0, payload };
}

/** MSAA 回执里「真有字」的那几条（value 优先：DevExpress 的树行文本在 accValue，名字常常是空的）。 */
function msaaTexts(value) {
  const items = Array.isArray(value?.items) ? value.items : [];
  return items
    .filter((item) => clamp(item.value || item.name, 80).length > 0)
    .map((item) => `${item.role}「${clamp(item.value || item.name, 24)}」@${item.center?.x},${item.center?.y}`);
}
