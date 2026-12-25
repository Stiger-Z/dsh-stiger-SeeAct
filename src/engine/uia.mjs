/**
 * dsh-stiger-SeeAct · 模块 A · 动作引擎（契约见 docs/CONTRACT.md §3）
 *
 *   import { createEngine } from "./src/engine/uia.mjs";
 *   const engine = createEngine();          // 默认后端：dsh-computer-use-win 的 windows-uia.ps1
 *
 * 设计要点（都是踩过坑换来的，改之前先读）：
 *
 * 1) 后端是**常驻** PowerShell 5.1（`windows-uia.ps1 -Persistent`）。每次动作只写一行 JSON、
 *    读一行 JSON，省掉 ~550ms 的进程启动 + Add-Type + 程序集加载；热调用 12~50ms，find 1.4s，
 *    type 1.5s，launch 4.2s（本机 1920×1080 实测）。
 *
 * 2) **元素 id 原样透传**（`uia:rt:<runtimeId>` / `uia:hwnd:<hwnd>:pid:<pid>`），引擎自己不做缓存、
 *    不做失效判断：后端说 stale 就返回 `STALE_ID`，调用方重新 find 即可。
 *
 * 3) **type 是唯一有"打错窗口"风险的动作**：PS 的 `type_text` 只认窗口目标，不认 `elementId`，
 *    没有窗口目标就打给当前前台窗口（可能把字打进用户正在用的 DSH / 浏览器）。
 *    所以 `type({id})` 一律先把元素解析成它所在的**顶层窗口**，再显式带
 *    `nativeWindowHandle + processId`。绝不允许 `type` 落到前台窗口这条路上。
 *
 * 4) 后端进程崩溃/被杀 → 自动重启一次并重试该调用；超时（默认 8s）→ 直接杀掉重来，
 *    不自动重试（重试只会把等待时间翻倍）。
 *
 * 5) 所有方法永不抛：内部异常 → `{ok:false, error: <CODE>}`；`find` → `{items:[], truncated:false, error}`；
 *    `wait` → `{ok:false, elapsedMs, error}`。CODE ∈ STALE_ID / NOT_FOUND / POINT_COVERED / TIMEOUT /
 *    ENGINE_DOWN / BAD_ARGS。
 */

import { EngineError, PsBridge, clampInt } from "./ps-bridge.mjs";
// `act grid` 的纯逻辑：列名 → 单元格、读回判定（见 core\grid.mjs 顶部注释里的实测结构）
import { cellValueEquals, cellsOfRow, describeColumns, findCellMagnifier, headerCandidates, judgeGridValue, locateColumn, normalizeGridDateInput, parseCellName, rowsOf, summarizeRow } from "../core/grid.mjs";
import { createOverlay } from "./overlay.mjs";
import { paddleStatus, recognizePng } from "./ocr-paddle.mjs";

export { EngineError } from "./ps-bridge.mjs";

const WINDOW_ID_RE = /^uia:hwnd:(\d+):pid:(\d+)$/;
const VIEW_MODES = new Set(["control", "content", "raw"]);
const BUTTONS = new Set(["left", "right", "middle"]);

// 后端错误文本 → 契约失败码。顺序有意义：POINT_COVERED / stale 必须早于模糊规则命中。
const STALE_PATTERNS = [
  /stale/i,
  /was not observed by this backend/i,
  /no longer exists/i,
  /owner changed/i,
  /identity_changed/i,
  /re-observe/i,
  /Malformed runtime element id/i,
  /belongs to a different target/i,
  /Unsupported element id/i,
  /could not be resolved/i,
];
const NOT_FOUND_RULES = [
  /No top-level window matched/i,
  /No UI Automation window/i,
  /No native target window/i,
  /LAUNCH_NOT_FOUND/i,
  /\bnot found\b/i,
  /no element/i,
  /Nothing was found/i,
  /target window is gone/i,
];
const BAD_ARGS_RULES = [
  /is required/i,
  /requires (a|an|either)/i,
  /must be /i,
  /must contain/i,
  /Invalid /i,
  /invalid /i,
  /Provide (either|a )/i,
  /cannot be blank/i,
  /Unknown action/i,
  /Unknown (scope|viewMode|detailLevel|button)/i,
];

/**
 * 2026-11-09 修正：以前「认不出的报错」一律归 ENGINE_DOWN，于是 activate 卡死之后那次 click
 * 被标成「引擎起不来，检查是否装了 dsh-computer-use-win」，把人引到安装上去查。
 * 现在只有真正像「后端进程死/起不来」的话才归 ENGINE_DOWN，其余给 ACTION_FAILED；超时单独给 TIMEOUT。
 */
const ENGINE_DOWN_RULES = [
  /spawn /i,
  /backend process/i,
  /pipe (error|closed)/i,
  /exited|exit code/i,
  /not (ready|running|started)/i,
  /handshake/i,
  /no result for/i,
  /dsh-computer-use/i,
];
const TIMEOUT_RULES = [/timed out/i, /\btimeout\b/i, /超时/];

export function classifyBackendError(message) {
  const text = String(message ?? "");
  if (!text) return "ENGINE_DOWN";
  // 2.26.x（未发版）：目标进程权限比见行高时，后端/前置检查会在发任何输入之前拦下。
  // 这不是「动作失败」，是「这一步根本没执行」——调用方据此停下来向用户要管理员权限，别重试。
  if (/ELEVATION_REQUIRED/i.test(text)) return "ELEVATION_REQUIRED";
  // 切不到前台（2026-12-23）：先分两种，处置完全不同 ——
  //   · 根本没有前台窗口（锁屏 / UAC 安全桌面 / 会话不是活动会话）：桌面被占着，
  //     换后台投递没有意义（r9 就是这么把点击悄悄降级成 PostMessage 的），必须先把桌面恢复；
  //   · 有前台窗口但系统拒绝切（前台锁）：可以安全换到后台投递（只对坐标点击），别同一通道重试。
  if (/no foreground window/i.test(text)) return "NO_FOREGROUND";
  if (/foreground lock|could not be brought to the foreground/i.test(text)) return "FOREGROUND_LOCKED";
  // 0.29.0 · D：后端在真打字之前拦下的「这个框只有人能填」（密码框 / 验证码）——
  // 它是**正常的分支**，不是失败：调用方据此停下来交给人，别当 ACTION_FAILED 去重试。
  if (/COMPUTER_USE_INPUT_UNAVAILABLE/i.test(text)) {
    // 0.85.2：输入被 Windows 拦下。两种现场要分开报，处置完全不同：
    //   ① 目标程序权限比见行高（UIPI）—— 金蝶桌面客户端从「以管理员身份运行」的快捷方式/壳子启动后是 0x3000，
    //      见行 0x2000。SetCursorPos 被拒、SendInput 被静默吞掉、UIA 也读不到控件树。**换坐标重试没用**。
    //   ② 桌面不可交互（锁屏 / UAC 安全桌面 / 远程会话断开）—— 先把桌面恢复。
    // 以前两种都落进 ACTION_FAILED，回执只剩「后端报错了」，模型只能原样重试（2026-11-19 实测三次）。
    return /higher-integrity process/i.test(text) ? "INPUT_BLOCKED" : "INPUT_UNAVAILABLE";
  }
  if (/HANDOVER_REQUIRED/i.test(text)) return "HANDOVER_REQUIRED";
  // 0.95.0 打字守卫：不是动作失败，是「人在打字，这一步按规矩没动」。单独一个码，
  // 调用方据此停手等人（不要原样重试、也不要算进接管账）。
  if (/USER_TYPING/i.test(text)) return "USER_TYPING";
  // 0.62.0 宿主窗口（收起来 / 还回去）：认不出宿主、或认不唯一，都是「参数不对」不是「引擎坏了」，
  // 而且下一步很明确（给 windowId / pid 指认）—— 分开报，别落进万能的 ACTION_FAILED。
  if (/HOST_NOT_FOUND/i.test(text)) return "HOST_NOT_FOUND";
  if (/HOST_AMBIGUOUS/i.test(text)) return "HOST_AMBIGUOUS";
  if (/HOST_HIDE_FAILED/i.test(text)) return "HOST_HIDE_FAILED";
  if (/HOST_GONE/i.test(text)) return "HOST_GONE";
  if (/HOST_BAD_OP/i.test(text)) return "BAD_ARGS";
  // 0.63.0 窗口枚举（act listWindows）：没给目标 / 这个 pid 真没有可见窗口，都是「下一步很明确」的分支，
  // 别落进万能的 ACTION_FAILED（模型会去重试同一个参数）。
  if (/NEED_TARGET/i.test(text)) return "NEED_TARGET";
  if (/NO_VISIBLE_WINDOWS/i.test(text)) return "NO_VISIBLE_WINDOWS";
  // 2026-12-03 剪贴板 / 进程查询：都是「下一步很明确」的分支（等一会儿再来 / 那个程序根本没起），
  // 落进 ACTION_FAILED 的话模型只会原样重试同一句。
  if (/CLIPBOARD_BUSY/i.test(text)) return "CLIPBOARD_BUSY";
  if (/NO_MATCHING_PROCESS/i.test(text)) return "NO_MATCHING_PROCESS";
  // 后端把失败码原样放在 error 里（如 clipboard_write 的空串）时，别让它落进 ACTION_FAILED：
  // 这一档的下一步是「改参数」，不是「看原文猜」。
  if (/^BAD_ARGS\b/i.test(text)) return "BAD_ARGS";
  // 后端在真实输入前拦下的模态挡路（见 windows-uia.ps1 的 Get-ModalBlockers / Start-Input）
  if (/TARGET_DISABLED/i.test(text)) return "TARGET_DISABLED";
  // 2026-12-14 元素动作（performAction）：不支持 / 只读 / 禁用各有各的下一步（换一个动作、
  // 换个元素、先让它可用），落进 ACTION_FAILED 的话模型只会原样重试同一个 pattern。
  if (/ELEMENT_ACTION_UNSUPPORTED/i.test(text)) return "ELEMENT_ACTION_UNSUPPORTED";
  if (/ELEMENT_READ_ONLY/i.test(text)) return "ELEMENT_READ_ONLY";
  if (/ELEMENT_DISABLED/i.test(text)) return "TARGET_DISABLED";
  // 2026-12-14 文本选区（performAction selectText）：找不到 / 找到多处，下一步都是「改 text 或补前后文」。
  // 必须排在 NOT_FOUND 那几条之前 —— `TEXT_NOT_FOUND` 里就写着 NOT_FOUND，落进 NOT_FOUND 会被当成
  // 「元素没了」，模型转头去重新 find，而真正要改的是那段字。
  if (/TEXT_NOT_UNIQUE/i.test(text)) return "TEXT_NOT_UNIQUE";
  if (/TEXT_NOT_FOUND/i.test(text)) return "TEXT_NOT_FOUND";
  if (/POINT_COVERED/i.test(text)) return "POINT_COVERED";
  // element_info 在带窗口目标的坐标上做归属检查：点不在目标窗口上时后端只说这句话
  if (/occluded by another target window/i.test(text) || /Point is outside or occluded/i.test(text)) return "POINT_COVERED";
  if (STALE_PATTERNS.some((re) => re.test(text))) return "STALE_ID";
  // 「窗口这一层就没对上」和「窗口对上了、里面没这个元素」要分开：前者改 windowTitle/pid 就能好，
  // 后者要改 query 或换通道 —— 两者给同一句提示等于让人乱试（2026-11-11 加）。
  // 2026-12-14：后端有些地方直接把失败码写在句子开头（`WINDOW_NOT_FOUND: hwnd=… 现在不是一扇存在的窗口`），
  // 以前只认 `WINDOW_NOT_MATCHED` 这个内部写法，于是这类报错全落进 ACTION_FAILED —— 模型看不出「改 windowId」
  // 就能好，只会原样重试。两个写法归同一个码，提示也归同一档。
  if (/WINDOW_NOT_MATCHED/i.test(text) || /^WINDOW_NOT_FOUND\b/i.test(text)) return "WINDOW_NOT_FOUND";
  if (NOT_FOUND_RULES.some((re) => re.test(text))) return "NOT_FOUND";
  if (BAD_ARGS_RULES.some((re) => re.test(text))) return "BAD_ARGS";
  if (TIMEOUT_RULES.some((re) => re.test(text))) return "TIMEOUT";
  if (ENGINE_DOWN_RULES.some((re) => re.test(text))) return "ENGINE_DOWN";
  return "ACTION_FAILED";
}

/**
 * click 的通道别名（2026-12-22 · P1）。
 * 历史上 act 只认 `dispatch`，模型却常按 type 的习惯写 `method`；`dispatch:"foreground"` 又被
 * 旧实现一律折成 auto。这里统一成后端能懂的 auto/background/foreground：
 *   · method: sendinput 视作 foreground（和 type 的语义一致）；
 *   · clipboard 只属于 type，click 明确拒绝，且一格键都不发；
 *   · 显式 dispatch 优先，冲突要留痕，不能悄悄换通道。
 */
function resolveClickDispatch(params = {}) {
  const methodAliases = { auto: "auto", background: "background", foreground: "foreground", sendinput: "foreground" };
  let method = "";
  let methodDispatch = "";
  if (params.method !== undefined) {
    method = String(params.method).trim().toLowerCase();
    methodDispatch = methodAliases[method] ?? "";
    if (!methodDispatch) {
      throw new EngineError(
        "BAD_ARGS",
        `click method '${params.method}' is not supported: use auto / background / foreground / sendinput (clipboard is a type method, not a click method)`,
      );
    }
  }
  let dispatch = "";
  if (params.dispatch !== undefined) {
    dispatch = String(params.dispatch).trim().toLowerCase();
    if (!["auto", "background", "foreground"].includes(dispatch)) {
      throw new EngineError("BAD_ARGS", `click dispatch '${params.dispatch}' must be auto, background or foreground`);
    }
  }
  if (dispatch && methodDispatch && dispatch !== methodDispatch) {
    return {
      dispatch,
      note: `click dispatch '${dispatch}' took precedence over method '${method}'`,
    };
  }
  return { dispatch: dispatch || methodDispatch || "auto", note: "" };
}

/** 后端只在「没有发送输入」时才会说这几句；认得出才允许换通道再试一次。 */
function isBackgroundUnavailable(err) {
  return /background_unavailable|Retry with dispatch:\s*['"]?foreground/i.test(String(err?.message ?? ""));
}

function saysNoInputWasSent(err) {
  return /no input was sent|nothing was clicked|no input sent/i.test(String(err?.message ?? ""));
}

/** 后端量到的权限信息统一成回执用的形状；不是「比见行高」就返回 null（不编）。 */
function normalizePrivilege(info) {
  if (!info || info.elevated !== true) return null;
  const pid = Number(info.pid ?? info.processId);
  return {
    elevated: true,
    pid: Number.isFinite(pid) && pid > 0 ? pid : undefined,
    process: info.process ? String(info.process) : undefined,
    integrity: String(info.integrity ?? ""),
    selfIntegrity: String(info.selfIntegrity ?? ""),
  };
}

/**
 * 0.96.2：launch 回执里「它比见行权限高」那条警告的**生产端**。
 *
 * 为什么不能只信后端的 targetPrivilege（2026-11-23 诊断包，金蝶桌面端）：后端只观察 2.2 s，
 * 冷启动慢、或起来时弹了 UAC 确认的应用，窗口是在**后端收工之后**才出现的 —— 那几扇窗是
 * 引擎自己的 `waitWindowMs` 轮询补进来的（本文件 launch 里那段），从来没被量过权限。
 * 结果：launch 回执只说「窗口「金蝶云星空 客户端门户」uia:hwnd:…:pid:33324」，下一步 see shot
 * 才喊 0x3000，中间白点一次、被 UIPI 拦一次（12:34:41 → 12:34:48 实测就是这么走的）。
 *
 * 所以：后端自己没观察到窗口时（== 后面那批窗是引擎补的），补量一次
 * `probe(pid)` —— 真实现是后端的 `target_privilege` 动作，台架里注入假的。纯函数、可测。
 *
 * @param {object|null} raw 后端原始回执（看 targetPrivilege / observedNewWindows）
 * @param {Array<{processId?: number}>} windows 最终交给调用方的窗口
 * @param {(pid:number)=>Promise<object|null>} [probe]
 */
export async function detectElevatedTarget(raw, windows, probe) {
  const direct = normalizePrivilege(raw?.targetPrivilege);
  if (direct) return direct;
  if (typeof probe !== "function") return null;
  const list = Array.isArray(windows) ? windows : [];
  if (!list.length) return null;
  // 后端自己就观察到了窗口 → 它已经量过（没报警 = 同级或更低），不必再问一次
  if ((raw?.observedNewWindows?.length ?? 0) > 0) return null;
  const pids = [...new Set(list
    .map((w) => Number(w?.processId ?? 0))
    .filter((p) => Number.isFinite(p) && p > 0))].slice(0, 4);
  for (const pid of pids) {
    let info = null;
    try {
      info = await probe(pid);
    } catch {
      continue; // 量不到（进程刚退 / 权限不足）就当不知道，别把 launch 搞失败
    }
    const found = normalizePrivilege({ ...(info ?? {}), pid: Number(info?.pid ?? info?.processId ?? pid) });
    if (found) return found;
  }
  return null;
}

function asInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function toElement(raw) {
  if (!raw || typeof raw !== "object" || !raw.id) return null;
  const box = raw.boundingBox || {};
  const x = asInt(box.x, 0);
  const y = asInt(box.y, 0);
  const w = asInt(box.width, 0);
  const h = asInt(box.height, 0);
  const element = {
    id: String(raw.id),
    name: typeof raw.name === "string" ? raw.name : "",
    rect: { x, y, w, h },
    center: {
      x: asInt(box.centerX, x + Math.trunc(w / 2)),
      y: asInt(box.centerY, y + Math.trunc(h / 2)),
    },
    enabled: raw.isEnabled === true,
    offscreen: raw.isOffscreen === true,
  };
  if (raw.automationId) element.automationId = String(raw.automationId);
  // P1-6 第 ④ 路信号：LegacyIAccessible 名称（只有 element_info 的 full 档会带）
  if (raw.legacyName) element.legacyName = String(raw.legacyName);
  if (raw.controlType) element.controlType = String(raw.controlType);
  if (raw.className) element.className = String(raw.className);
  if (Number.isFinite(Number(raw.processId))) element.processId = Number(raw.processId);
  // 附加信息（契约之外的增量字段，方便模块 C 判可点性与二次动作）
  if (Number.isFinite(Number(raw.nativeWindowHandle)) && Number(raw.nativeWindowHandle) !== 0) {
    element.nativeWindowHandle = Number(raw.nativeWindowHandle);
  }
  if (typeof raw.value === "string") element.value = raw.value;
  // 2.20.0：密码框（WinForms 的 UseSystemPasswordChar 等）—— 值已经在后端被压成 null，
  // 这里只把标记带出来，让 elementValue / find withValues 说「掩码」而不是「空」。
  if (raw.isPassword === true) element.isPassword = true;
  if (Array.isArray(raw.patterns)) element.patterns = raw.patterns.map(String);
  if (raw.hasKeyboardFocus === true) element.focused = true;
  if (Number.isFinite(Number(raw.depth))) element.depth = Number(raw.depth);
  return element;
}

function normalizeRect(rect) {
  if (!rect || typeof rect !== "object") return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const w = Number(rect.w ?? rect.width);
  const h = Number(rect.h ?? rect.height);
  if (![x, y, w, h].every((n) => Number.isFinite(n))) return null;
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

function overlaps(a, b) {
  if (!a || !b) return false;
  if (a.w <= 0 || a.h <= 0 || b.w <= 0 || b.h <= 0) return false;
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function pointInRect(px, py, rect) {
  return px >= rect.x && px <= rect.x + rect.w && py >= rect.y && py <= rect.y + rect.h;
}

function rectText(rect) {
  if (!rect || !Number.isFinite(rect.x)) return '-';
  return `(${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.w)}×${Math.round(rect.h)})`;
}

/**
 * 输入法候选/提示窗：**永远不是**「launch 出来的那个主窗」。
 *
 * 为什么要有（2026-11-17 闸门实测，fixes 与 p0 同一轮同时红）：launch 回执的 windows[0] 是
 * `WeType Candidate Shadow and Emoji` / `WeType Native Candidate`（微信输入法的候选窗，pid 属于输入法自己），
 * 调用方拿它 find「编辑区」回 0 个元素，表现成「启动成功但看不见界面」。这两条筛子都漏它：
 * 它**有名字**（躲过「无名只能兜底」）、面积也不小（躲过「≥ 200×150」）。所以必须按窗口名/类名认出输入法本身。
 *
 * 判据只认窗口名 + 类名（UIA 顶层窗口一定带 className）；输入法换实现，也跑不开这几个词。
 * 注意 IME 不能用裸 `\bIME\b`：`/i` 下 `Time` 里的 `ime` 也算词尾，会把正常窗口误判成输入法。
 */
const IME_WINDOW_PATTERNS = [
  /WeType/i,
  /ChsIME/i,
  /MSCTFIME/i,
  /(?:^|[^A-Za-z])IME(?:[^A-Za-z]|$)/, // 系统输入法：名字/类名就是「IME」「Default IME」「IME UI」
  /Candidate/i,
  /候选/,
  /输入法/,
  /Sogou|搜狗/i,
  /QQPinyin|QQ拼音/i,
  /BaiduPinyin|百度输入法/i,
];
function isInputMethodWindow(el) {
  if (!el) return false;
  const text = `${el.name ?? ""} ${el.className ?? ""}`;
  return IME_WINDOW_PATTERNS.some((re) => re.test(text));
}

/**
 * 元素矩形和窗口真实矩形对不上 = 这个应用的 UIA 坐标不可信。
 *
 * 为什么要有（0.11.8，Win11 记事本实测）：Document 报 `(312,373) 560×544`，窗口其实在
 * `(26,26) 572×657` —— 元素框横向越出窗口 278px。WinUI/XAML 应用常这么干（它报的是另一套
 * 布局坐标），而 `click` 按 id 点时后端用元素**当前矩形**算点、`drag` 用调用方算的像素，
 * 两者都会落空，症状是「点了完全没反应」，很容易被误判成权限/遮挡。
 *
 * 判据只认一条：元素框越出窗口边界超过 max(8px, 元素长边 15%)。正常子元素被窗口裁剪，不会越界。
 */
function rectMismatch(items, windowRect) {  if (!windowRect || !Array.isArray(items) || !items.length) return null;
  const slack = 4;
  const box = { x: windowRect.x + slack, y: windowRect.y + slack, w: windowRect.w - slack * 2, h: windowRect.h - slack * 2 };
  if (box.w <= 0 || box.h <= 0) return null;
  const offenders = [];
  for (const item of items) {
    const r = item?.rect;
    if (!r || ![r.x, r.y, r.w, r.h].every(Number.isFinite)) continue;
    const overX = Math.max(0, box.x - r.x, r.x + r.w - (box.x + box.w));
    const overY = Math.max(0, box.y - r.y, r.y + r.h - (box.y + box.h));
    const over = Math.max(overX, overY);
    if (over > Math.max(8, 0.15 * Math.max(r.w, r.h))) offenders.push({ item, over });
  }
  if (!offenders.length) return null;
  offenders.sort((a, b) => b.over - a.over);
  const worst = offenders[0].item;
  return {
    count: offenders.length,
    total: items.length,
    worst: {
      name: typeof worst.name === "string" ? worst.name : "",
      controlType: worst.controlType ?? null,
      rect: worst.rect,
      overflow: Math.round(offenders[0].over),
    },
    windowRect,
    note: `元素 ${rectText(worst.rect)} 越出窗口 ${rectText(windowRect)} ${Math.round(offenders[0].over)}px`
      + "：这个应用（WinUI/XAML 常见）的 UIA 坐标与屏幕像素不是一套，按 rect 算的点击/拖拽会落空；"
      + "改用 see({action:\"shot\"}) 量像素，或 click({ocr:\"画面上的字\"}) 拿 ocrMatch.box",
  };
}

function rectArea(rect) {
  return Math.max(0, rect.w) * Math.max(0, rect.h);
}

function distance2(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

function failOf(err) {
  const code = err instanceof EngineError ? err.code : "ENGINE_DOWN";
  const result = { ok: false, error: code };
  if (err?.detail) result.detail = String(err.detail);
  else if (err?.message) result.detail = String(err.message);
  if (err?.fallback === true) {
    result.fallback = true;
    if (err.fallbackTo) result.fallbackTo = String(err.fallbackTo);
  }
  return result;
}

function notesOf(...parts) {
  const kept = parts.filter((part) => typeof part === "string" && part.length > 0);
  return kept.length > 0 ? kept.join("; ") : undefined;
}

/** 后端返回里的副作用披露（前台/指针被借用、后台投递未验证）拢成一句 note。 */
function sideEffectNote(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const parts = [];
  if (raw.verified === false) parts.push("background delivery unverified");
  if (raw.foreground === "returned") parts.push("foreground returned");
  else if (typeof raw.foreground === "string" && raw.foreground.startsWith("kept")) parts.push(`foreground ${raw.foreground}`);
  if (typeof raw.pointer === "string" && raw.pointer.length > 0) parts.push(`pointer ${raw.pointer}`);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/**
 * 真实输入的前置开关：`force` = 目标被同进程模态窗禁用时仍然要发（后端 Start-Input 读它）。
 * 放在每个输入方法的 args 上，而不是窗口目标里 —— 目标描述的是「发给谁」，这个描述的是「还发不发」。
 */
function withForce(args, params = {}) {
  if (params.force === true) args.force = true;
  return args;
}

function targetArgs(params = {}) {
  const args = {};
  if (typeof params.windowTitle === "string" && params.windowTitle.length > 0) args.windowTitle = params.windowTitle;
  const pid = Number(params.processId ?? params.pid);
  if (Number.isFinite(pid) && pid > 0) args.processId = Math.trunc(pid);
  const explicit = Boolean(args.windowTitle) || Boolean(args.processId) || Number(params.nativeWindowHandle) > 0;
  let hwnd = Number(params.nativeWindowHandle);
  if (!(hwnd > 0) && typeof params.windowId === "string") {
    const id = params.windowId.trim();
    const byHwnd = /^uia:hwnd:(\d+):pid:(\d+)$/.exec(id);
    if (byHwnd) {
      hwnd = Number(byHwnd[1]);
      if (!args.processId) args.processId = Number(byHwnd[2]);
    } else if (/^uia:hwnd:(\d+)$/.test(id)) {
      // 0.63.0：`act listWindows` 的每行只写 `uia:hwnd:<hwnd>`（标题 + hwnd 才是人眼要的），
      // 那个形状也必须能直接当 windowId 用 —— 否则「照抄回执里的 id」必报 WINDOW_UNRESOLVED。
      hwnd = Number(/^uia:hwnd:(\d+)$/.exec(id)[1]);
    } else {
      // 顶层窗口的 UIA RuntimeId 就是 {42, hwnd}，所以 launch / desktop find 返回的窗口 id
      // 形如 `uia:rt:42-<hwnd>`，子元素是 `uia:rt:42-<hwnd>-…` —— 第二段仍是它所属的窗口。
      // 以前这里不认这种 id，目标被**静默丢掉**，动作落到「当前前台窗口」上：
      // 2026-11-10 实测把 launch 给的 windowId 传进 find，返回的是 DSH 自己的控件树（不是记事本）。
      const byRt = /^uia:rt:42-(\d+)(?:-|$)/.exec(id);
      if (byRt) hwnd = Number(byRt[1]);
      // 2.28.1：裸数字当 **hwnd**（同 core\exec.mjs windowTarget 里的口径，两边别各认一套）。
      // 0.85.1 起按 pid 认，结果 2026-12-23 r2 真机：模型照抄 listWindows 的 `uia:hwnd:6095726`
      // 时丢了前缀写了 `6095726`，被当成 pid 去找窗口 → WINDOW_NOT_FOUND，后面的 pick / shot 全废。
      // hwnd 有前缀可写，但回执里只有一行 `uia:hwnd:<n>`，丢前缀是常态；pid 另有 `pid` 字段，
      // 所以把 windowId 的裸数字还给「窗口句柄」，进程口径走 `pid`。
      else if (/^\d{2,}$/.test(id) && !(hwnd > 0)) hwnd = Number(id);
    }
  }
  if (Number.isFinite(hwnd) && hwnd > 0) args.nativeWindowHandle = Math.trunc(hwnd);
  // 给了 windowId 却解析不出任何窗口目标：以前是静默退化成「前台窗口」，这属于「看着对、其实打错窗口」，
  // 一律当成参数错误报出去，让调用方改用 pid / windowTitle / uia:hwnd:<hwnd>:pid:<pid>。
  if (!explicit && !(Number(args.processId) > 0) && typeof params.windowId === "string" && params.windowId.trim() && !(hwnd > 0)) {
    throw new EngineError(
      "WINDOW_UNRESOLVED",
      `windowId "${params.windowId}" 解析不出窗口：认 uia:hwnd:<hwnd>:pid:<pid>、uia:hwnd:<hwnd>、uia:rt:42-<hwnd>… 三种形状，或干脆给 pid / windowTitle（windowId 写纯数字也认，当 hwnd；要把 pid 当 windowId 得写 pid 字段）。`,
    );
  }
  return args;
}

function normalizeLaunchArgs(value) {
  const quote = (item) => {
    const text = String(item);
    return /\s/.test(text) && !/^".*"$/.test(text) ? `"${text}"` : text;
  };
  if (Array.isArray(value)) return value.map(quote).join(" ");
  return String(value);
}

/**
 * 拖拽方向 → 四个状态（2026-12-02，判据来自独立输入插件的 1.6 倍比例）。
 *
 * 为什么不用 atan：只需要「差不多水平 / 差不多垂直 / 两个斜向」这四档。
 * 1.6 倍比例（≈ tan 58° / tan 32°）就是「算不算偏过去」的分界，
 * 斜向用 dx*dy 的符号分（同号 ↘ / 异号 ↙），一次乘法就够。
 *
 * 用在哪两处：回执的 `direction`（例程/回放要能说「往右下拖」这种话），
 * 以及提示层标签 —— 人盯屏幕 900 ms，读「往右下斜拖 320×90」比读两串坐标快。
 * 只描述手势，不参与任何判据：拖到哪里由 from/to 决定，方向只是说法。
 */
export function dragDirection(dx, dy) {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax > ay * 1.6) return "horz";
  if (ay > ax * 1.6) return "vert";
  if (dx * dy > 0) return "dgn1";
  if (dx * dy < 0) return "dgn2";
  return "move";
}

/** 方向的中文读法（提示层标签用）：horz 横 / vert 竖 / dgn 斜。 */
export function dragDirectionText(dx, dy) {
  const which = dragDirection(dx, dy);
  if (which === "horz") return `往${dx > 0 ? "右" : "左"}横拖`;
  if (which === "vert") return `往${dy > 0 ? "下" : "上"}竖拖`;
  // dgn1 = 同号（dx、dy 同正同负）→ 右下 / 左上；dgn2 = 异号 → 左下 / 右上
  if (which === "dgn1") return `往${dy > 0 ? "右下" : "左上"}斜拖`;
  if (which === "dgn2") return `往${dy > 0 ? "左下" : "右上"}斜拖`;
  return "拖";
}

/**
 * 创建动作引擎。
 * @param {{psPath?:string, timeoutMs?:number, powershellPath?:string, readyTimeoutMs?:number,
 *          onStderr?:(chunk:string)=>void, debug?:boolean,
 *          overlay?:boolean, overlayTtlMs?:number, overlayPowershellPath?:string}} [options]
 */
export function createEngine(options = {}) {
  // options.bridge 只给台架注入假后端；真实入口永远走 PsBridge。
  const bridge = options.bridge ?? new PsBridge({
    psPath: options.psPath,
    powershellPath: options.powershellPath,
    timeoutMs: options.timeoutMs,
    readyTimeoutMs: options.readyTimeoutMs,
    onStderr: options.onStderr,
    debug: options.debug,
  });
  const baseTimeout = clampInt(options.timeoutMs ?? 8000, 100, 300000, 8000);
  // 操作提示层：给「人」看的蓝框 + 指针。它永远是可选的装饰，任何异常都不能影响动作本身。
  // 开关/时长允许传函数：插件页改完立刻生效，不用重启引擎、也不用重新 spawn。
  const overlay = createOverlay({
    enabled: true,
    ttlMs: typeof options.overlayTtlMs === "function" ? undefined : options.overlayTtlMs,
    powershellPath: options.overlayPowershellPath,
    onStderr: options.onStderr,
    // 提示层进程直接装了全局键盘钩子：用户按 Esc 时它先知道，立刻回调出去（不用等 DSH 空闲）
    onStop: options.onUserStop,
    latchPath: options.escLatchPath,
  });

  function overlayOn() {
    const value = options.overlay;
    const resolved = typeof value === "function" ? value() : value;
    return resolved !== false;
  }

  function overlayTtl() {
    const value = options.overlayTtlMs;
    const resolved = typeof value === "function" ? value() : value;
    return clampInt(resolved ?? 900, 200, 5000, 900);
  }

  /**
   * 打字守卫（0.95.0）：人在输入时，不许抢前台、不许发真实输入。
   *
   * 传函数 = 活设置（和 overlay 一个口径）。默认 **开**：用户在输入框里打字时，
   * 见行一旦把别的窗口抬到前面，正在打的字就丢了 —— 这条默认值是用户定的。
   * 后台路（UIA invoke / PostMessage）不经过守卫，照常干活。
   */
  function typingGuardOn() {
    const value = options.typingGuard;
    const resolved = typeof value === "function" ? value() : value;
    return resolved !== false;
  }

  function typingGuardQuietMs() {
    const value = options.typingGuardQuietMs;
    const resolved = typeof value === "function" ? value() : value;
    return clampInt(resolved ?? 1200, 200, 10000, 1200);
  }

  function typingGuardWaitMs() {
    const value = options.typingGuardWaitMs;
    const resolved = typeof value === "function" ? value() : value;
    // 0 是合法值（= 不等待，正在打字就立刻回 USER_TYPING，测试与「我就是要立刻知道」用）
    return clampInt(resolved ?? 2500, 0, 60000, 2500);
  }

  /** 统一入口：补默认 ttl，顺便保证「关了就一次也不画」。 */
  async function markOverlay(payload) {
    if (!overlayOn()) return { ok: false, error: "overlay disabled" };
    lastHintPayload = payload;
    const result = await overlay.mark({ ...payload, ttlMs: payload?.ttlMs ?? overlayTtl() });
    // 记下这一次蓝框到底画在哪（act status 会再问进程要最新的：mark 的返回是画之前拍的快照）
    lastFrame = result?.ok && result.frame && Number(result.frame.w) > 0
      ? { frame: result.frame, followed: result.followed === true, frameHwnd: Number(payload?.frameHwnd) > 0 ? Number(payload.frameHwnd) : null }
      : null;
    return result;
  }

  /** 问提示层进程「现在蓝框画在哪、跟没跟窗口」——`act status` 用这个，别用 mark 返回的旧快照。 */
  async function overlayStatus() {
    if (!overlay.status().running) return null;
    try {
      const response = await overlay.requestStatus();
      return response?.ok ? response : null;
    } catch {
      return null;
    }
  }

  /** 发一条后端动作；`{ok:false}` 直接抛 EngineError（带契约失败码）。 */
  async function invoke(action, args = {}, callOptions = {}) {
    // 每一条调用都带打字守卫参数：后端在**真正切前台/发输入之前**再判一次，
    // 这里判会漏掉「动作内部自己抬窗」的那些路（element_info/screenshot 的 activate）。
    const guarded = { ...args };
    if (typingGuardOn()) {
      guarded._wcuTypingGuard = true;
      guarded._wcuTypingGuardQuietMs = typingGuardQuietMs();
      guarded._wcuTypingGuardWaitMs = typingGuardWaitMs();
    }
    const raw = await bridge.call(action, guarded, callOptions);
    if (raw && raw.ok === false) {
      const message = String(raw.error ?? raw.category ?? `${action} failed`);
      throw new EngineError(classifyBackendError(message), message, { raw, action });
    }
    if (!raw || typeof raw !== "object") {
      throw new EngineError("ENGINE_DOWN", `backend returned no result for '${action}'`);
    }
    return raw;
  }

  /** 当前桌面所有顶层窗口（模块 A 内部用来把元素定位到它所在的窗口）。 */
  async function listTopWindows() {
    const raw = await invoke("list_windows", { maxWindows: 500, includeInvisible: false }, {
      timeoutMs: Math.max(baseTimeout, 10000),
    });
    return (raw.windows || []).map(toElement).filter(Boolean);
  }

  /**
   * 元素 → 它所在的顶层窗口。
   * 先看元素自带的 nativeWindowHandle 是不是顶层窗口；不是（子控件句柄）就按
   * pid + 元素中心点落在哪个顶层窗口矩形里找（多窗口同 pid 时取面积最小的那个）。
   */
  async function resolveElementWindow(element) {
    const windows = await listTopWindows();
    const pid = element.processId;
    const sameProcess = pid == null ? windows : windows.filter((win) => win.processId === pid);
    const hwnd = element.nativeWindowHandle;
    if (hwnd) {
      const exact = windows.find((win) => win.nativeWindowHandle === hwnd);
      if (exact) return rememberWindow(exact);
    }
    const hit = sameProcess
      .filter((win) => pointInRect(element.center.x, element.center.y, win.rect))
      .sort((a, b) => rectArea(a.rect) - rectArea(b.rect))[0];
    if (hit) return rememberWindow(hit);
    if (sameProcess.length === 1) return rememberWindow(sameProcess[0]);
    throw new EngineError(
      "NOT_FOUND",
      `no top-level window found for element '${element.id}' (processId=${pid ?? "?"})`,
    );
  }

  async function elementById(id) {
    const raw = await invoke("element_info", { elementId: String(id), detailLevel: "compact" });
    const element = toElement(raw.element);
    if (!element) throw new EngineError("STALE_ID", `element '${id}' could not be resolved`);
    return element;
  }

  /** 元素 + 它的 Value/focus（`element_info` 的 full 档；读回内容、判焦点用）。 */
  async function describeElement(id) {
    const raw = await invoke("element_info", { elementId: String(id), detailLevel: "full" });
    const element = toElement(raw.element);
    if (!element) throw new EngineError("STALE_ID", `element '${id}' could not be resolved`);
    const patterns = Array.isArray(element.patterns) ? element.patterns : [];
    element.hasValuePattern = patterns.includes("Value");
    return element;
  }

  /**
   * 读一个控件当前的**值**（0.17.2 给 `see wait until:"element-value"` 用）。
   * 和 type 的读回同一条路（ValuePattern），但这里只读不写：
   * `value === null` = 控件没给值或还没渲染；`hasValuePattern === false` = 它根本不实现 Value，
   * 调用方（index.js）据此**退回 OCR 看画面字**，而不是硬等一个永远不来的值。
   */
  async function elementValue(id) {
    const element = await describeElement(id);
    const raw = typeof element.value === "string" ? element.value : null;
    // 2.20.0：两档掩码都只外报「这是掩码」，内容一个字都不带 —— 后端的值是密码框时已经被压成 null，
    // 这行是为了那些「provider 给的就是掩码字符」的控件（部分 WPF / 浏览器密码框）。
    const isPassword = element.isPassword === true;
    const maskedByChars = raw !== null && raw.length > 0 && /^[•*·●○]+$/.test(raw);
    const masked = isPassword || maskedByChars;
    const value = masked ? null : raw;
    return {
      id: element.id,
      name: element.name ?? "",
      controlType: element.controlType ?? "",
      rect: element.rect ?? null,
      value,
      hasValuePattern: element.hasValuePattern === true,
      masked,
      ...(masked ? { valueLength: maskedByChars ? raw.length : null } : {}),
    };
  }

  /**
   * 这个元素能做哪些动作、现在什么状态（2026-12-14）。
   *
   * 为什么值得一条只读原语：`click` 按 elementId 时走的是固定链（Invoke → Toggle →
   * SelectionItem → ExpandCollapse），调用方只有**事后**才从 `via background:BM_CLICK`
   * 知道走的是哪一条；复选框就这么被点掉了、树节点被收起来了，然后模型回去猜坐标。
   * 先问一句「它能 toggle，现在是 Off」，这一下就从「点一下看看」变成「toggle 它」。
   *
   * 后端 `element_actions` 回：`actions`（name / pattern / state）、`states`
   * （toggleState / expandCollapseState / isSelected / isReadOnly / value）、
   * `recommended`（= 那条固定链会选中的动作，对不上时就是「click 为什么没按你想的来」的答案）。
   * 只读：不发键鼠、不抬前台、不改状态。
   */
  async function listActions(params = {}) {
    try {
      const id = String(params?.id ?? params?.elementId ?? "");
      if (!id) {
        throw new EngineError(
          "BAD_ARGS",
          "listActions needs an element id (find / element_at / msaa return one) — it never guesses an element",
        );
      }
      const raw = await invoke("element_actions", { elementId: id }, { timeoutMs: Math.max(baseTimeout, 8000) });
      return raw;
    } catch (err) {
      return failOf(err);
    }
  }

  /**
   * 按名字执行元素的一个 pattern 动作（2026-12-14）：invoke / toggle / select /
   * expand / collapse / scrollIntoView / setValue / selectText。
   *
   * 与 `click` 的关键差别：**只试指定的那一个**。不支持就回
   * ELEMENT_ACTION_UNSUPPORTED（并说清它支持哪些），**不退回点击、不退回键盘** ——
   * 「猜一个动作发出去、界面没动、再换个办法猜」正是这条要终结的返工。
   * 后台执行：不抬前台、不抢键盘焦点（`Invoke-Guarded` 管住应用自己抢走的那些）。
   *
   * 做完把状态**读回来**：`before` / `after` / `changed`。`changed:false` 就是
   * 「发出去没生效」——不是「成功了」，别再原样重试，换个动作或先 scrollIntoView。
   *
   * `selectText`（2026-12-14，TextPattern）：按字面文字选中一段，`prefix` / `suffix`
   * 是紧挨着它的前后文（同一个词出现多次时靠它消歧）。只动选区、不改内容：接下来
   * `type` 就只替换这一段。找不到回 TEXT_NOT_FOUND、有多处又没给锚点回 TEXT_NOT_UNIQUE。
   */
  async function performAction(params = {}) {
    try {
      const id = String(params?.id ?? params?.elementId ?? "");
      const pattern = String(params?.pattern ?? "").trim();
      if (!id) {
        throw new EngineError(
          "BAD_ARGS",
          "performAction needs an element id (find / element_at / msaa return one)",
        );
      }
      if (!pattern) {
        throw new EngineError(
          "BAD_ARGS",
          "performAction needs pattern = invoke / toggle / select / expand / collapse / scrollIntoView / setValue / selectText",
        );
      }
      const args = { elementId: id, pattern };
      const kind = pattern.toLowerCase();
      // setValue 的值、selectText 要选中的那段都走 `value`；别的动作不带，免得后端把字当成别的东西。
      // `text` 是同一件事的别名：工具面露出来的参数就叫 text，直接调引擎的调用方几乎都会传它。
      if (kind === "setvalue" || kind === "selecttext") {
        const value = typeof params?.value === "string" ? params.value : params?.text;
        if (typeof value === "string") args.value = value;
      }
      // 前后文锚点只有 selectText 认（别的动作带上它们没有意义，后端也会当垃圾参数）。
      if (kind === "selecttext") {
        for (const key of ["prefix", "suffix"]) {
          const anchor = params?.[key];
          if (typeof anchor === "string" && anchor.length) args[key] = anchor;
        }
      }
      if (params?.force === true) args.force = true;
      const raw = await invoke("element_action", args, { timeoutMs: Math.max(baseTimeout, 15000) });
      return raw;
    } catch (err) {
      return failOf(err);
    }
  }

  // ---------------------------------------------------------------- 窗口跟随
  //
  // 2026-11-09 金蝶实测暴露的缺口：坐标点击把动作投给了**另一个程序的窗口**
  // （云桌面窗口盖在前台），而 `act` 全程不知道「我正在操作哪个窗口」。
  // 所以引擎自己记一份 `trackedWindow`：凡是带窗口目标的 find / 解析出窗口的
  // click·type·key·close / launch 新窗口 / activate，都把那个顶层窗口记下来；
  // 之后**裸坐标点击**与**无目标按键**都拿它做安全基准。
  let trackedWindow = null;

  function rememberWindow(win) {
    if (!win || !win.nativeWindowHandle) return trackedWindow;
    const hwnd = Number(win.nativeWindowHandle);
    const pid = Number(win.processId);
    // 同一个 hwnd 再报一次却少了 processId（例如只带 hwnd 的 windowId 或某个只读视角），
    // 不要把已经知道的 pid 丢掉 —— 否则点击护栏会静默失去窗口级证明（2026-12-23 r9 复核发现）。
    const keepPid = !(pid > 0) && trackedWindow && trackedWindow.nativeWindowHandle === hwnd
      && Number(trackedWindow.processId) > 0 ? Number(trackedWindow.processId) : null;
    const finalPid = pid > 0 ? pid : keepPid;
    trackedWindow = {
      id: String(win.id ?? `uia:hwnd:${hwnd}:pid:${finalPid ?? 0}`),
      nativeWindowHandle: hwnd,
      processId: finalPid,
      name: typeof win.name === "string" && win.name ? win.name
        : (keepPid && trackedWindow && trackedWindow.name ? trackedWindow.name : ""),
    };
    return trackedWindow;
  }

  /** 把「调用方给的窗口目标」记成 trackedWindow（不额外枚举窗口，省一次 list_windows）。 */
  function rememberTarget(target) {
    if (!target) return trackedWindow;
    const hwnd = Number(target.nativeWindowHandle);
    const pid = Number(target.processId);
    if (!(hwnd > 0)) {
      if (pid > 0) {
        trackedWindow = { id: `pid:${pid}`, nativeWindowHandle: 0, processId: pid, name: "" };
      }
      return trackedWindow;
    }
    if (trackedWindow && trackedWindow.nativeWindowHandle === hwnd) {
      // 同一个 hwnd：补 pid / 补名字，绝不把已知的 pid 换成 null。
      const knownPid = pid > 0 ? pid : (Number(trackedWindow.processId) > 0 ? Number(trackedWindow.processId) : null);
      if (knownPid !== trackedWindow.processId || pid > 0) {
        trackedWindow = { ...trackedWindow, processId: knownPid, id: `uia:hwnd:${hwnd}:pid:${knownPid ?? 0}` };
      }
      return trackedWindow;
    }
    trackedWindow = {
      id: `uia:hwnd:${hwnd}:pid:${pid > 0 ? pid : 0}`,
      nativeWindowHandle: hwnd,
      processId: pid > 0 ? pid : null,
      name: "",
    };
    return trackedWindow;
  }

  /**
   * 这次动作该落到哪个窗口：显式目标优先，其次本次会话跟踪到的窗口。
   * @returns {{ target: object|null, window: object|null }} target 是后端参数，window 是跟踪记录。
   */
  function expectedWindow(params = {}) {
    const target = targetArgs(params);
    if (Object.keys(target).length > 0) {
      const win = rememberTarget(target);
      // 只带 hwnd 的 windowId 也能借用已跟踪到的 pid：点击护栏的窗口级证明靠它。
      if (!target.processId && target.nativeWindowHandle && Number(win?.processId) > 0) target.processId = Number(win.processId);
      return { target, window: win };
    }
    if (trackedWindow && trackedWindow.nativeWindowHandle) {
      return {
        target: { nativeWindowHandle: trackedWindow.nativeWindowHandle, processId: trackedWindow.processId },
        window: trackedWindow,
      };
    }
    return { target: null, window: trackedWindow };
  }

  /** 屏幕点上现在是谁的窗口（`element_info` 不带目标：它自带 WindowFromPoint 归属）。 */
  async function pointOwner(x, y) {
    try {
      const raw = await invoke("element_info", { x, y, detailLevel: "compact" }, {
        timeoutMs: Math.max(baseTimeout, 8000),
      });
      const el = raw.element;
      // 0.86.0 · D6：后端从 0.86.0 起会带 `owner`（WindowFromPoint → 顶层窗口那一行），
      // 有它就报**窗口标题**，没有才退回元素自己的 hwnd —— 回执要能说「这一下点在了 X 窗口」。
      const owner = raw.owner && typeof raw.owner === "object" ? raw.owner : null;
      if (!el && !owner) return null;
      const ownerHandle = Number(owner?.nativeWindowHandle) > 0 ? Number(owner.nativeWindowHandle) : null;
      const elementHandle = Number(el?.nativeWindowHandle) > 0 ? Number(el.nativeWindowHandle) : null;
      return {
        processId: Number(owner?.processId) > 0 ? Number(owner.processId) : (Number(el?.processId) > 0 ? Number(el.processId) : null),
        nativeWindowHandle: ownerHandle ?? elementHandle,
        windowTitle: typeof owner?.title === "string" ? owner.title : "",
        name: typeof el?.name === "string" ? el.name : "",
        controlType: typeof el?.controlType === "string" ? el.controlType : "",
      };
    } catch {
      return null;
    }
  }

  /**
   * 给「点击前的归属检查」加个上界。
   *
   * 为什么要它（2026-11-10 实测）：坐标点击前要先问一句「这个点现在属于谁」（`element_info` → UIA `FromPoint`），
   * 这是防「点到盖在前面的别的程序」的安全网。但金蝶这种自绘客户端**主线程忙的时候 `FromPoint` 会阻塞**，
   * 后端 8 s 超时、`act` 硬 deadline 15 s 就报 `ACT_TIMEOUT` —— 而点击本身 1.4 s 就落地了，
   * 白等的那 8–15 s 全在这句检查上。所以检查给 1.5 s 上界：超时就**当作没查到**继续点，
   * 并在结果里 disclose（`pointCheck:"timeout"`），把「没自证」写在明面上，而不是默默等死。
   */
  async function pointOwnerBounded(x, y, timeoutMs) {
    if (!(timeoutMs > 0)) return { owner: null, state: "skipped" };
    let timer;
    const guard = new Promise((resolve) => { timer = setTimeout(() => resolve("__timeout__"), timeoutMs); });
    try {
      const raced = await Promise.race([pointOwner(x, y), guard]);
      if (raced === "__timeout__") return { owner: null, state: "timeout" };
      return { owner: raced, state: "checked" };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 只给了 `windowTitle` 的窗口目标 → 具体窗口（**只读**：枚举一次顶层窗口，不激活、不多点一下）。
   *
   * 为什么要有（2026-11-17 实测）：坐标点击前那句「这个点现在归谁」只比 `processId`，
   * 而只给 windowTitle 时 `expectedWindow()` 里根本没有 pid（title 由后端自己匹配）——
   * 于是那句检查**静默跳过**。实测：`act click --window-title ClickProbe --x 500 --y 190`
   * 那个点其实落在一个浏览器 Document 上（`127.0.0.1`），回执照样 `ok` 并写「落在「127.0.0.1」[Document]」：
   * **点进了别的程序的窗口，护栏没接线**。而模型最常用的正是 `windowTitle`（10:23 金蝶三次裸坐标就是），
   * 所以这里补一次解析，把 pid/hwnd 填进 expected，让检查真的生效。
   *
   * 解析不出来（没有 / 多个同名）一律回 null —— 不猜；调用方保持原行为并在回执里自证。
   */
  async function resolveWindowByTitle(title) {
    const want = String(title ?? "").trim();
    if (!want) return null;
    let windows;
    try {
      windows = await listTopWindows();
    } catch {
      return null;
    }
    const named = (windows ?? []).filter((w) => typeof w?.name === "string" && w.name.trim().length > 0);
    const one = (list) => (list.length === 1 ? list[0] : null); // 多个同名不猜
    const exact = named.filter((w) => w.name.trim() === want);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return null;
    // 精确名一个都没命中时才用「包含」：同标题的子窗口（如「… - 消息中心」）不该抢主窗
    const lower = want.toLowerCase();
    return one(named.filter((w) => w.name.toLowerCase().includes(lower)));
  }

  async function resolvePrivilegeTargetPid(query = {}) {
    const target = query && typeof query.target === "object" && query.target ? query.target : {};
    const pidOf = (value) => {
      const p = Number(value?.processId ?? value?.pid);
      return Number.isFinite(p) && p > 0 ? Math.trunc(p) : 0;
    };
    const hasX = Number.isFinite(Number(query.x));
    const hasY = Number.isFinite(Number(query.y));
    const named = Boolean(target.processId || target.nativeWindowHandle || target.windowTitle)
      || (typeof query.id === "string" && query.id.trim() !== "")
      || (hasX && hasY)
      || query.anyWindow === true;
    let pid = pidOf(target);
    if (!pid && Number(target.nativeWindowHandle) > 0) {
      const hwnd = Number(target.nativeWindowHandle);
      const wins = await listTopWindows();
      pid = pidOf((wins ?? []).find((w) => Number(w.nativeWindowHandle) === hwnd));
    }
    if (!pid && typeof target.windowTitle === "string" && target.windowTitle.trim()) {
      pid = pidOf(await resolveWindowByTitle(target.windowTitle));
    }
    if (!pid && typeof query.id === "string" && query.id.trim()) {
      try {
        pid = pidOf(await elementById(query.id));
      } catch {
        pid = 0;
      }
    }
    if (!pid && hasX && hasY) {
      const pointed = await pointOwnerBounded(Number(query.x), Number(query.y), 1200);
      pid = pidOf(pointed?.owner);
    }
    if (!pid && query.anyWindow === true) {
      pid = pidOf(await focusedInfo());
    }
    // 只给「没点名目标」的动作才退回跟踪窗口；点名了却认不出来 = 探测不到，放行。
    if (!pid && !named) pid = pidOf(trackedWindow);
    return pid;
  }

  /**
   * 给重启后复核用的详细回执：非高权限也明确回 elevated:false，
   * 只有认不出 pid / 后端失败才回 ok:false。第一纵切的 targetPrivilege 仍保持
   * 「不是高权限就 null」的放行语义，不改变它的调用方。
   */
  async function targetPrivilegeDetail(query = {}) {
    try {
      const pid = await resolvePrivilegeTargetPid(query);
      if (!pid) return { ok: false, code: "TARGET_NOT_FOUND", error: "认不出目标进程" };
      const raw = await invoke("target_privilege", { processId: pid }, {
        timeoutMs: Math.max(baseTimeout, 4000),
      });
      if (!raw || raw.ok === false) {
        return { ok: false, code: "PROBE_FAILED", error: String(raw?.error ?? "target_privilege 没有回执") };
      }
      const rawPid = Number(raw.pid ?? raw.processId);
      return {
        ok: true,
        elevated: raw.elevated === true,
        pid: Number.isFinite(rawPid) && rawPid > 0 ? Math.trunc(rawPid) : pid,
        ...(raw.process ? { process: String(raw.process) } : {}),
        integrity: String(raw.integrity ?? ""),
        selfIntegrity: String(raw.selfIntegrity ?? ""),
      };
    } catch (error) {
      return { ok: false, code: "PROBE_FAILED", error: String(error?.message ?? error) };
    }
  }

  /**
   * 2.26.x（未发版）：写动作派发前只读探查「目标进程权限是不是比见行高」。
   *
   * 只读：按 windowId/pid → 坐标归属 → 焦点 → 跟踪窗口的顺序认 pid，再调后端
   * `target_privilege`（量进程令牌，<1 ms）。任何一步认不出 / 后端失败都返回 null
   * —— **探测不到一律当同级放行**，宁可少拦一次，也绝不误拦正常目标。
   */
  async function targetPrivilege(query = {}) {
    const detail = await targetPrivilegeDetail(query);
    if (!detail.ok || detail.elevated !== true) return null;
    return {
      elevated: true,
      pid: detail.pid,
      process: detail.process,
      integrity: detail.integrity,
      selfIntegrity: detail.selfIntegrity,
    };
  }

  function windowLabel(win) {
    if (!win) return "?";
    const title = win.name ? `「${win.name.length > 28 ? `${win.name.slice(0, 27)}…` : win.name}」` : "";
    return `${title}hwnd ${win.nativeWindowHandle}${win.processId ? ` (pid ${win.processId})` : ""}`;
  }

  /** 静默 find：只为「等不到时复核一次」，不抛、不写日志。 */
  /**
   * 「名字被截断」的容错查找（2026-11-10 实测，test-engine 12）。
   *
   * Win11 记事本把正文元素的 Name 截到 ~35 字再拼一句「已修改。」：
   *   query = "dsh-stiger-SeeAct engine e2e mwah0y64 你好 2026-11-09"
   *   name  = "dsh-stiger-SeeAct engine e2e mwah0y. 已修改。"
   * 于是 `wait({query: 全文})` 永远等不到 —— 但正文其实是写进去了（type 的读回是 verified）。
   * 这里用**前缀**再找一次：命中且名字确实是 query 的前缀 → 当它存在，并在结果里标
   * `match: "truncated"` + note，让人知道「这是截断名字匹配，不是全文匹配」。
   */
  async function peekTruncated(text, target, params = {}) {
    const norm = (s) => String(s ?? "").replace(/\s+/g, "").toLowerCase();
    // 名字形如 "…mwah0y. 已修改。"：先砍掉「已修改」那段状态后缀，再砍句末标点，
    // 剩下的才是真正的正文前缀。
    const core = (name) => norm(name)
      .replace(/[。.．]?\s*已修改.*$/u, "")
      .split(/[。．]/u)[0]
      .replace(/[.!,，！]+$/u, "");
    const want = norm(text);
    if (want.length < 8) return null;
    // 注意：`find({query})` 是**精确名**匹配（UIA PropertyCondition(NameProperty, query)），
    // 拿前缀去 find 一律 0 条 —— 所以这里只能空 query 拉一屏（~0.7 s）自己比名字，
    // 反正只在「已等超时」这条冷路径上跑一次。
    const all = await find({
      query: "",
      maxResults: 400,
      viewMode: "content",
      ...(target ?? {}),
      windowTitle: params.windowTitle,
      processId: params.processId,
      nativeWindowHandle: params.nativeWindowHandle,
    });
    for (const item of all.items ?? []) {
      const got = core(item.name);
      if (got.length < 6) continue;
      // 名字是 query 的前缀（截断），或 query 是名字的前缀（打成了两行）都算写进去了
      if (want.startsWith(got) || got.startsWith(want)) return { element: item, matchedBy: "truncated" };
    }
    return null;
  }

  async function peekQuietly(query, target, params = {}) {
    try {
      const found = await find({
        query,
        maxResults: 1,
        viewMode: "content",
        ...(target ?? {}),
        windowTitle: params.windowTitle,
        processId: params.processId,
        nativeWindowHandle: params.nativeWindowHandle,
      });
      return found.items?.[0] ?? null;
    } catch {
      return null;
    }
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // ============================================================ 操作提示层（蓝框 + 指针）

  /** 最近一次提示的结果（`status()` 会带出去，方便排查「蓝框怎么没出来」）。 */
  let lastHint = null;
  /** 最近一次提示内容：验证拍完照要把它画回去。 */
  let lastHintPayload = null;
  /** 最近一次蓝框实际画在哪、跟没跟窗口（0.11.4：`act status` 自证用）。 */
  let lastFrame = null;

  /** 标签截断：屏幕上放不下长名字。 */
  function shortLabel(text, limit = 16) {
    const value = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!value) return "";
    return value.length > limit ? `${value.slice(0, limit)}…` : value;
  }

  /**
   * 画一个提示：框住元素矩形、指针落在动作点上。
   *
   * 三条设计约束：
   *   1. **不阻塞**：提示是给人的装饰，动作不该等它 → 只有 `mark` 之后的排队是异步的，
   *      真正画上去的过程中动作已经返回了；
   *   2. **不抛**：失败只写 `lastHint`，绝不把动作判成失败；
   *   3. **不污染验证**：截图/OCR 前先 `clearHint()` 收起来，否则蓝框会进到差分里。
   */
  function queueHint(factory) {
    if (!overlayOn() || typeof factory !== "function") return;
    Promise.resolve()
      .then(factory)
      .then((result) => {
        lastHint = result?.ok ? { ok: true, ms: result.ms ?? null } : { ok: false, error: result?.error ?? "no rect" };
      })
      .catch((error) => {
        lastHint = { ok: false, error: String(error?.message ?? error) };
      });
  }

  /**
   * 蓝框该跟着哪个窗口走（0.11.0）。
   * 顺序：本次动作显式指定/已跟踪到的顶层窗口 → 元素自带的 nativeWindowHandle（可能是子控件，
   * 提示层会用 GetAncestor(GA_ROOT) 归一成顶层窗口）→ 都没有就不框窗口，退回整屏框。
   */
  function frameHwndFor(element) {
    if (trackedWindow?.nativeWindowHandle) return trackedWindow.nativeWindowHandle;
    const hwnd = Number(element?.nativeWindowHandle);
    return hwnd > 0 ? hwnd : 0;
  }

  /**
   * 蓝框该跟哪个**进程**的窗口（0.11.4）。
   * 为什么需要它：Chromium/Electron 的网页内容节点 `nativeWindowHandle` 恒为 0（实测 DSH 窗口下 8 个按钮
   * 全是 0），只给提示层一个 0 就退回整屏框。给了 pid，提示层能用 WindowFromPoint + 该 pid 的顶层窗口
   * 反查「落点属于谁」，据此把框画到窗口上；pid 同时用来校验落点没被别的程序盖住。
   */
  function framePidFor(element) {
    const pid = Number(trackedWindow?.processId ?? element?.processId);
    return pid > 0 ? pid : 0;
  }

  /** 用一个元素矩形画提示（元素已经拿到时用这个，省一次 element_info）。 */
  function hintElement(element, label, point) {
    if (!element?.rect || element.rect.w <= 0 || element.rect.h <= 0) return;
    const center = point ?? element.center ?? {
      x: element.rect.x + Math.trunc(element.rect.w / 2),
      y: element.rect.y + Math.trunc(element.rect.h / 2),
    };
    const frameHwnd = frameHwndFor(element);
    queueHint(() => markOverlay({ rect: element.rect, point: center, label, frameHwnd, framePid: framePidFor(element) }));
  }

  /** 用一个矩形画提示（窗口矩形 / 坐标点周围的方块）。`frameHwnd` 给了就用它当蓝框窗口。 */
  function hintRect(rect, label, point, frameHwnd, framePid) {
    if (!rect || rect.w <= 0 || rect.h <= 0) return;
    const hwnd = Number(frameHwnd) > 0 ? Number(frameHwnd) : frameHwndFor(null);
    queueHint(() => markOverlay({ rect, point, label, frameHwnd: hwnd, framePid: Number(framePid) > 0 ? Number(framePid) : framePidFor(null) }));
  }

  /**
   * 截图/OCR 前压住提示层：蓝框和横幅都不能进到 prewarm/verifyChange 的差分里。
   *
   * 2026-12-04：`hide()` 现在是「闸门」而不是一次性动作 —— 进程侧置 Suppressed 并清掉横幅 TTL，
   * 之后**晚到的 mark / arm 都不会把它画回来**（以前会，横幅 15 s 常驻，于是截图老带着横幅）。
   * 恢复只有 `replayHint()` 的 `resume()` 或下一个写动作的 `arm()`。
   */
  async function clearHint() {
    if (!overlay.status().running) return; // 没起过就不用为此 spawn 一个进程
    try {
      await overlay.hide();
    } catch {
      /* 装饰层失败不影响截图 */
    }
  }

  /** 验证拍完照，把刚才那个提示画回去（人还是要看见「动了哪块」）。 */
  async function replayHint() {
    if (!lastHintPayload || !overlayOn()) return;
    try {
      // 先解除截图期间的压住，这一帧才画得出来；否则 mark 只会更新一个不显示的老 payload。
      await overlay.resume();
      await markOverlay({ ...lastHintPayload, ttlMs: overlayTtl() });
    } catch {
      /* 装饰层失败不影响动作结论 */
    }
  }

  // ---------------------------------------------------------------- Esc 断开控制

  /**
   * 装上/续期 Esc 监听（每个会碰屏幕的动作前调一次，ttl 内有效）。
   * 蓝框配置关掉时用 `draw:false` —— 蓝框不画，但 Esc 照样能断开控制。
   */
  async function armEsc(params = {}) {
    try {
      return await overlay.arm({
        ttlMs: params.ttlMs ?? 45000,
        draw: params.draw === undefined ? overlayOn() : params.draw !== false,
        injected: params.injected === true,
        // 屏幕顶部横幅：说清「按 Esc 能停」。0 = 只守 Esc、不画横幅（用户把提示层关了也尊重）。
        bannerTtlMs: params.bannerTtlMs,
        bannerTitle: params.bannerTitle,
        bannerHint: params.bannerHint,
      });
    } catch (error) {
      // 监听装不上不能把动作挡掉；但要把原因留在 status 里
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  /** 解除 Esc 监听（一轮结束 / 用户消息之后）。 */
  async function disarmEsc() {
    try {
      return await overlay.disarm();
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  /** 清掉提示层里「按过 Esc」的挂起状态（重新连上控制时调）。 */
  async function clearEscStop() {
    try {
      return await overlay.clearStop();
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  /**
   * 用户中断：当场杀掉后端进程（正在跑的动作立刻断掉，排队的不再执行），
   * 并让 ps-bridge 知道这不是崩溃、**不要重试**。
   */
  function interrupt(reason = 'user-stop') {
    const result = bridge.interrupt(reason);
    // 后端口是当场杀掉的，让它自己抬手来不及；提示层进程还活着（按 Esc 的就是它），让它抬。
    try { if (overlay.status().running) void overlay.releaseInput(); } catch { /* 提示层不在也正常 */ }
    try {
      lastHintPayload = null;
      lastFrame = null;
    } catch {
      /* 忽略 */
    }
    return result;
  }

  /**
   * 抬起可能还按着的键鼠（0.90.0）。
   *
   * Esc 掐掉后端时，正在拖拽的那一步没机会走自己的 cleanup：桌面会停在「左键按着」，
   * 人接下来的每次点击都变成拖拽。后端还活着就让它抬（`release_input`）；已经死了就让
   * 提示层进程抬（它和这里在同一台桌面）。释放是兜底，失败不抛 —— 它不该成为新的失败点。
   */
  async function releaseInput() {
    const out = { ok: true };
    if (bridge.status().ready) {
      try {
        const raw = await invoke("release_input", {}, { timeoutMs: 4000 });
        out.backend = raw.released ?? [];
      } catch (error) {
        out.backendError = error?.message ?? String(error);
      }
    }
    try {
      if (overlay.status().running) {
        const released = await overlay.releaseInput();
        out.overlay = released?.ok === true;
      }
    } catch {
      /* 提示层不在也正常 */
    }
    return out;
  }

  /** 单次调用超时：调用方可用 params.timeoutMs 覆盖默认值。 */
  function callTimeout(params, fallback) {
    if (Number.isFinite(Number(params?.timeoutMs))) return clampInt(params.timeoutMs, 50, 300000, fallback);
    return fallback;
  }

  // ============================================================ ready / dispose / status

  async function ready() {
    await bridge.ready();
    // 0.90.0：新起的后端先抬起上一代可能还按着的键鼠 —— 上一代可能是被 Esc 掐掉的，
    // 那一刻正在拖拽的步骤没机会走自己的 cleanup。
    try {
      await invoke("release_input", {}, { timeoutMs: 3000 });
    } catch {
      /* 抬不起来不挡着开工 */
    }
    return undefined;
  }

  async function dispose() {
    // 收工前先抬手：拖拽被打断时桌面会一直按着左键，退出后没人再补这一下。
    try {
      if (bridge.status().ready) await invoke("release_input", {}, { timeoutMs: 4000 });
    } catch {
      /* 释放是兜底，失败也照常退出 */
    }
    try {
      // 0.62.0：引擎退出前把收起来的宿主窗口还回去 —— 别把人的屏幕留在「宿主不见了」的样子。
      // 后端进程被打死的情形由它自己的启动复位（%TEMP%\seeact\host-hidden.json）兜底。
      // 后端没起过（什么都没做就 dispose）就别为这一下把 PowerShell 拉起来。
      if (bridge.status().ready) await invoke("host_window", { op: "restore" }, { timeoutMs: 8000 });
    } catch {
      /* 还不了也不能挡着退出：窗口还在任务栏上，人点一下就回来 */
    }
    try {
      await overlay.dispose();
    } catch {
      /* 提示层是装饰：收不掉也不能挡着引擎退出 */
    }
    await bridge.dispose();
  }

  function status() {
    return { ...bridge.status(), overlay: overlay.status(), lastHint, lastFrame };
  }
  // ============================================================ find / elementAt

  async function find(params = {}) {
    try {
      const maxResults = clampInt(params.maxResults ?? 25, 1, 500, 25);
      const within = normalizeRect(params.within);
      const viewMode = VIEW_MODES.has(params.viewMode) ? params.viewMode : "control";
      const args = {
        query: typeof params.query === "string" ? params.query : "",
        scope: params.scope === "desktop" ? "desktop" : "active_window",
        maxResults: within ? Math.min(400, Math.max(60, maxResults * 10)) : maxResults,
        viewMode,
        maxDepth: clampInt(params.maxDepth ?? 8, 0, 12, 8),
        maxNodes: clampInt(params.maxNodes ?? 1200, 1, 5000, 1200),
        includeOffscreen: params.includeOffscreen === true,
      };
      if (typeof params.controlType === "string" && params.controlType.length > 0) args.controlType = params.controlType;
      // 2.20.0：批量读值。取的是「命中项」的值（UIA ValuePattern），不是整棵树 ——
      // 后端只在留下的那几个上换 full 档重读一次，扫描阶段不变。
      if (params.withValues === true) args.withValues = true;
      Object.assign(args, targetArgs(params));
      if (Object.keys(targetArgs(params)).length > 0) rememberTarget(targetArgs(params));
      const treeTimeoutMs = clampInt(params.treeTimeoutMs ?? 5000, 100, 30000, 5000);
      args.treeTimeoutMs = treeTimeoutMs;

      const raw = await invoke("find", args, {
        timeoutMs: callTimeout(params, Math.max(baseTimeout, treeTimeoutMs + 3000)),
      });
      let items = (raw.results || []).map(toElement).filter(Boolean);
      let truncated = raw.truncated === true;

      if (within) {
        const target = { x: within.x + Math.trunc(within.w / 2), y: within.y + Math.trunc(within.h / 2) };
        items = items.filter((item) => overlaps(item.rect, within));
        items.sort((a, b) => distance2(a.center, target) - distance2(b.center, target));
        if (items.length > maxResults) {
          items = items.slice(0, maxResults);
          truncated = true;
        }
      }

      // withValues 时给每一项补 `value` / `hasValuePattern` / `masked`：
      // 回执里要能直接说「这个框里现在是 X」，而不是「再调一次 elementValue」。
      if (params.withValues === true) {
        items = items.map((item) => {
          const raw = typeof item.value === "string" ? item.value : null;
          const patterns = Array.isArray(item.patterns) ? item.patterns : [];
          // 2.20.0：密码框（后端 isPassword）与「provider 直接给掩码字符」两档都不外报内容，
          // 只留 masked 标记 —— find withValue 的回执写「掩码」，内容不进上下文。
          const maskedByChars = raw !== null && raw.length > 0 && /^[•*·●○]+$/.test(raw);
          const masked = item.isPassword === true || maskedByChars;
          return {
            ...item,
            value: masked ? null : raw,
            hasValuePattern: patterns.includes("Value"),
            masked,
          };
        });
      }
      const result = { items, truncated };
      if (raw.hint) result.hint = raw.hint;
      if (raw.warning) result.warning = raw.warning;
      if (raw.windowRect) {
        result.windowRect = normalizeRect(raw.windowRect);
        const suspect = rectMismatch(items, result.windowRect);
        if (suspect) result.rectSuspect = suspect;
      }
      if (Number.isFinite(Number(raw.scannedNodes))) result.scannedNodes = Number(raw.scannedNodes);
      // 分项耗时：prepMs = 窗口解析 + 准备到发起查找，windowMs = 窗口解析，rootMs = 取 AutomationElement 根
      // （0.11.8 起 root 按 hwnd 缓存，rootMs 应在 0–5 ms；若又涨回几百 ms 就是缓存没命中）
      for (const key of ["prepMs", "windowMs", "rootMs"]) {
        if (Number.isFinite(Number(raw[key]))) result[key] = Number(raw[key]);
      }
      if (Number.isFinite(Number(raw.durationMs))) result.durationMs = Number(raw.durationMs);
      if (raw.truncationReason) result.truncationReason = raw.truncationReason;
      if (raw.webContent) result.webContent = raw.webContent;
      return result;
    } catch (err) {
      return { items: [], truncated: false, ...failOf(err) };
    }
  }

  /**
   * MSAA 读字（1.1.47）：自绘界面在 UIA 里只剩壳名（金蝶 BOS 的树是 `Node0`，按名字一律 0 条），
   * 真正显示的文字在 MSAA 的 accValue 里。这条直接读 IAccessible：一次拿到文字 + 精确矩形。
   * 只读，不点不激活。返回 items[].center 可以直接当 click 的 x/y 用（坐标来自 accLocation，不是估的）。
   */
  async function msaaFind(params = {}) {
    try {
      const args = {
        query: typeof params.query === "string" ? params.query : "",
        maxResults: clampInt(params.maxResults ?? 30, 1, 500, 30),
        maxNodes: clampInt(params.maxNodes ?? 1200, 1, 20000, 1200),
        maxDepth: clampInt(params.maxDepth ?? 16, 1, 32, 16),
        // 角色过滤（roles 或 act 里原有的 controlType）：DevExpress 的页签名和树行文本会重名，
        // 只留 OUTLINEITEM / CELL 这类真正带字的一层，才不至于先报一堆页签。
        roles: typeof params.roles === "string" ? params.roles : (typeof params.controlType === "string" ? params.controlType : ""),
        // 扫子窗口（默认关）：一扇窗口的 MSAA 只到自己 hwnd 边界，DevExpress 的面板各在子 hwnd 里。
        childWindows: params.childWindows === true,
        within: params.within && typeof params.within === "object" ? params.within : undefined,
        budgetMs: clampInt(params.budgetMs ?? 6000, 500, 30000, 6000),
      };
      Object.assign(args, targetArgs(params));
      const raw = await invoke("msaa_find", args, { timeoutMs: callTimeout(params, Math.max(baseTimeout, 30000)) });
      if (raw.ok === false) return { ok: false, items: [], error: String(raw.error ?? "MSAA_FAILED"), message: raw.message };
      const items = (Array.isArray(raw.items) ? raw.items : []).map((it) => ({
        id: String(it.id ?? ""),
        role: String(it.role ?? ""),
        name: String(it.name ?? ""),
        value: String(it.value ?? ""),
        action: String(it.action ?? ""),
        depth: Number(it.depth) || 0,
        rect: normalizeRect(it.box),
        center: { x: Math.trunc(Number(it.center?.x) || 0), y: Math.trunc(Number(it.center?.y) || 0) },
      }));
      return {
        ok: true,
        items,
        matched: Number(raw.matched) || items.length,
        nodes: Number(raw.nodes) || 0,
        windows: Number(raw.windows) || 0,
        panels: (Array.isArray(raw.panels) ? raw.panels : []).map((p) => ({
          hwnd: Number(p.hwnd) || 0,
          rect: normalizeRect(p.box),
          nodes: Number(p.nodes) || 0,
          matched: Number(p.matched) || 0,
        })),
        truncated: raw.truncated === true,
        durationMs: Number(raw.durationMs) || 0,
        windowTitle: String(raw.windowTitle ?? ""),
        nativeWindowHandle: Number(raw.nativeWindowHandle) || 0,
      };
    } catch (err) {
      return { ok: false, items: [], ...failOf(err) };
    }
  }

  /**
   * 键盘焦点现在在谁身上（后端 `focused_info`）。
   * 为什么要它（2026-11-23 真机）：坐标点击「点中」了格子，UIA 只把格子置为选中、*不给键盘焦点*，
   * 紧跟的 `type` 就落到了上一个焦点所在的控件 —— 那次把客户名「备注」改成了 TEST01。
   * 所以「点进去」要的不是点击回执 ok，而是「焦点真的在这一格里」，只有这个接口能回答。
   */
  async function focusedInfo(params = {}) {
    try {
      const pid = Number(params.processId) || 0;
      const raw = await invoke("focused_info", pid > 0
        ? { processId: pid, detailLevel: "compact" }
        : { detailLevel: "compact" });
      return {
        element: raw?.element ? toElement(raw.element) : null,
        reason: typeof raw?.reason === "string" ? raw.reason : null,
        processId: Number(raw?.processId) || null,
      };
    } catch (err) {
      const failed = failOf(err);
      return { element: null, reason: failed.error ?? "FOCUS_QUERY_FAILED", detail: failed.detail ?? "" };
    }
  }

  async function elementAt(params = {}) {
    const x = params.x;
    const y = params.y;
    if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) {
      return { element: null, ...failOf(new EngineError("BAD_ARGS", "elementAt needs numeric x and y")) };
    }
    const point = { x: Math.round(Number(x)), y: Math.round(Number(y)) };
    try {
      const raw = await invoke("element_info", { x: point.x, y: point.y, detailLevel: "compact" });
      const element = toElement(raw.element);
      const result = { element, point };
      // 0.86.0 · D6：这个点落在哪扇顶层窗口（后端 0.86.0 起 element_info 带 owner）。
      if (raw.owner && typeof raw.owner === "object") {
        result.owner = {
          nativeWindowHandle: Number(raw.owner.nativeWindowHandle) > 0 ? Number(raw.owner.nativeWindowHandle) : null,
          title: typeof raw.owner.title === "string" ? raw.owner.title : "",
          className: typeof raw.owner.className === "string" ? raw.owner.className : "",
          processId: Number(raw.owner.processId) > 0 ? Number(raw.owner.processId) : null,
        };
      }
      if (raw.note) result.note = raw.note;
      return result;
    } catch (err) {
      // 点在桌面空白处 / 后端拒绝该点：返回 null 元素，附失败码便于调用方判断
      return { element: null, point, ...failOf(err) };
    }
  }

  // ============================================================ click

  /**
   * 点击。
   *
   * **坐标点击的安全前提**（2026-11-09 金蝶实测的教训）：点必须还落在「正在操作的那个窗口」上。
   * 前台被别的程序抢走时，裸坐标点击会打进那个程序，而 result 照旧 `ok:true` —— 实测就是
   * 这样点到了盖在前面的云桌面窗口。所以这里先问 `element_info`「这个点现在是谁的」：
   *   - 归属进程 ≠ 目标窗口进程 → `WINDOW_MISMATCH`（默认拒绝；`allowForeignWindow:true` 放行并披露）；
   *   - 归属进程相同但不是同一个顶层窗口（同进程弹出的菜单/对话框）→ 照点，结果里带 `pointOn`；
   *   - 完全不知道目标窗口（既没传窗口目标、本次会话也没跟踪到）→ 照点，但把 `pointOn` 报出去。
   */
  async function click(params = {}) {
    try {
      const button = BUTTONS.has(params.button) ? params.button : "left";
      const clickCount = clampInt(params.clickCount ?? 1, 1, 3, 1);
      const action = clickCount >= 2 ? "double_click" : "click";
      // dispatch:'background' 让**坐标点击**也走 PostMessage 投递（不抢前台、不等前台移交）。
      // 用途：金蝶这种主线程忙的自绘窗口，真实输入要先 AttachThreadInput 抢前台，
      // 忙的时候会挂到 act 的硬超时（2026-11-10 实测：点击 1.4 s 已落地，调用却等了 15 s）。
      const requested = resolveClickDispatch(params);
      const args = { button, dispatch: requested.dispatch };
      const callOptions = { timeoutMs: Math.max(baseTimeout, 12000) };
      let expected = null;
      let pointOn = null;
      let pointCheck = "n/a";
      let mismatch = false;
      let titleResolved = false;

      if (params.id) {
        args.elementId = String(params.id);
        expected = expectedWindow(params);
        if (expected.target) Object.assign(args, expected.target);
      } else if (Number.isFinite(Number(params.x)) && Number.isFinite(Number(params.y))) {
        args.x = Math.round(Number(params.x));
        args.y = Math.round(Number(params.y));
        expected = expectedWindow(params);
        const bounded = await pointOwnerBounded(args.x, args.y, clampInt(params.pointCheckMs ?? 1500, 0, 8000, 1500));
        pointOn = bounded.owner;
        pointCheck = bounded.state;
        // 只给 windowTitle 时上面那句检查没有 pid 可比（见 resolveWindowByTitle 的注释）——
        // 先只读补一次解析，让「这个点归谁」真的有人比。解析不出来就照旧，不猜。
        if (pointOn && !expected?.window?.processId
          && typeof params.windowTitle === "string" && params.windowTitle.trim()) {
          const byTitle = await resolveWindowByTitle(params.windowTitle);
          if (byTitle) {
            expected = { window: byTitle, target: expected?.target ?? { windowTitle: params.windowTitle } };
            titleResolved = true;
          }
        }
        if (pointOn && expected?.window?.processId && pointOn.processId) {
          mismatch = pointOn.processId !== expected.window.processId;
          if (mismatch && params.allowForeignWindow !== true) {
            throw new EngineError(
              "WINDOW_MISMATCH",
              `the point (${args.x},${args.y}) now belongs to another program's window (processId ${pointOn.processId}, "${pointOn.name}"), not to ${windowLabel(expected.window)}: the target window is covered or no longer in front. Retry with activate:true (bring it forward and click in one call), or pass allowForeignWindow:true to click anyway`,
            );
          }
        }
        if (expected.target) Object.assign(args, expected.target);
      } else {
        throw new EngineError("BAD_ARGS", "click needs an element 'id' or numeric 'x'/'y'");
      }
      if (params.activate === true) args.activate = true;
      // 拟人轨迹（2026-12-07 · P2，默认关）：click 的移动交给后端走贝塞尔；drag 的弯曲在下面自己采样。
      if (params.humanize === true) args.humanize = true;
      withForce(args, params);

      let raw;
      let fallback = false;
      let fallbackTo = "";
      let fallbackReason = "";
      try {
        raw = await invoke(action, args, callOptions);
      } catch (err) {
        // 权限前置拦截绝不换通道：目标进程权限高于见行时，换 background/foreground 只会再撞一次。
        if (err.code === "ELEVATION_REQUIRED") throw err;
        // 只在这几种「后端明确说没有发出输入」的失败上换通道，且只换一次：
        //   · 同进程弹窗/菜单盖住目标矩形（POINT_COVERED）—— 去掉窗口目标再来；
        //   · 前台锁（FOREGROUND_LOCKED）—— 换 background（PostMessage）；
        //   · 后台投递不可用（background_unavailable）—— 换 foreground；
        //   · 其他明确写「no input was sent」的错误 —— 从 background 换到 foreground。
        // 输入可能已经发出去（ACTION_FAILED 泛化）、权限不够、元素失效等，一律不重试，
        // 否则一次超时或一次“已经点了”会变成两次真实点击。
        let retryDispatch = "";
        if (err.code === "POINT_COVERED" && pointOn?.processId
          && expected?.window?.processId === pointOn.processId) {
          // 同进程的弹窗/菜单：点不在目标窗口矩形里（后端只认窗口矩形），但确实是这个程序 —— 去掉窗口目标再来
          delete args.nativeWindowHandle;
          delete args.processId;
          delete args.windowTitle;
          retryDispatch = "foreground";
          fallbackReason = "same-program popup covered the target window";
        } else if (err.code === "FOREGROUND_LOCKED" && args.dispatch !== "background") {
          retryDispatch = "background";
          fallbackReason = "foreground lock, no input was sent";
        } else if (isBackgroundUnavailable(err) && args.dispatch !== "foreground") {
          retryDispatch = "foreground";
          fallbackReason = "background dispatch unavailable, no input was sent";
        } else if (err.code === "ACTION_FAILED" && args.dispatch === "background" && saysNoInputWasSent(err)) {
          retryDispatch = "foreground";
          fallbackReason = "background dispatch reported no input was sent";
        }
        if (!retryDispatch) throw err;
        try {
          raw = await invoke(action, { ...args, dispatch: retryDispatch }, callOptions);
        } catch (secondErr) {
          secondErr.fallback = true;
          secondErr.fallbackTo = retryDispatch;
          if (secondErr.message && !secondErr.message.includes("after fallback")) {
            secondErr.message = `${secondErr.message} (after fallback to dispatch:${retryDispatch})`;
          }
          throw secondErr;
        }
        fallback = true;
        fallbackTo = retryDispatch;
      }

      const result = { ok: true, button };
      // 后台投递到底投给了谁（2026-12-02）：ps1 的 Resolve-BackgroundHwnd 选中的 hwnd 会报回来。
      // 下沉到子控件时它与目标窗口不是同一个 —— 这是「投递目标正确」唯一能自证的字段。
      if (Number(raw.hwnd) > 0) result.hwnd = Number(raw.hwnd);
      if (raw.method) result.method = String(raw.method);
      // 「投递没验」要能从回执本身读出来，不只藏在 note 文字里（2026-12-02 · 清单 B1）：
      // ps1 在 PostMessage / 把点击发给元素自己这两条路上都回 verified=false，
      // 以前 Node 侧只把它折进 note（`background delivery unverified`），而 note 不出现在成功回执里。
      if (raw.verified === false) result.verified = false;
      if (Number.isFinite(Number(raw.x))) result.point = { x: asInt(raw.x, 0), y: asInt(raw.y, 0) };
      else if (args.x !== undefined) result.point = { x: args.x, y: args.y };
      if (pointOn) {
        result.pointOn = pointOn;
        // 0.86.0 · D6：点落的那扇顶层窗口 ≠ 本来要操作的那扇 → 带上名字，回执里直说「不是这个窗口」。
        // 同进程的菜单 / 弹窗也走这句（那正是最容易被当成「点成功了」的情形）。
        const expectedName = typeof expected?.window?.name === "string" ? expected.window.name.trim() : "";
        if (expectedName && pointOn.windowTitle && pointOn.windowTitle.trim() && pointOn.windowTitle.trim() !== expectedName) {
          pointOn.differsFrom = expectedName;
        }
      }
      if (pointCheck === "timeout" || pointCheck === "skipped") result.pointCheck = pointCheck;
      if (fallback) {
        result.fallback = true;
        result.fallbackFrom = requested.dispatch;
        result.fallbackTo = fallbackTo;
      }
      const note = notesOf(
        requested.note,
        fallback ? `switched click dispatch to ${fallbackTo} (${fallbackReason})` : "",
        pointCheck === "timeout"
          ? "点击前的归属检查超时（窗口主线程忙，UIA FromPoint 卡住）：已按窗口目标直接点击，但「这个点有没有被别的程序盖住」这次没有自证"
          : "",
        mismatch ? "clicked another program's window (allowForeignWindow)" : "",
        pointOn?.nativeWindowHandle && expected?.window?.nativeWindowHandle
          && pointOn.nativeWindowHandle !== expected.window.nativeWindowHandle
          ? `the point belongs to window hwnd ${pointOn.nativeWindowHandle}, not ${expected.window.nativeWindowHandle} (same program: menu/dialog)`
          : "",
        pointOn && !expected?.window?.processId
          ? "the point could only be attributed to a process: no processId was known for the click's window target (a uia:hwnd:<hwnd> windowId without :pid:, or a windowTitle that did not resolve to exactly one window), so this click has no window-level proof (pass pid or uia:hwnd:<hwnd>:pid:<pid> to get one)"
          : "",
        pointOn && !expected?.window
          ? "this click had no window target (none was given and none was tracked): it hit whatever was under that point — the 「落在…」 above is what it hit, not what you meant"
          : "",
        !pointOn && args.x !== undefined && !expected?.window
          ? "no window was tracked for this click: the point's owner could not be checked"
          : "",
        sideEffectNote(raw),
        raw.note,
      );
      if (note) result.note = note;
      // 提示层：框住刚点的窗口（跟着窗口走），指针落在真实落点
      if (params.id) {
        queueHint(async () => {
          const element = await elementById(params.id);
          if (!element) return { ok: false, error: "element not resolvable for the hint" };
          const box = { x: element.rect.x, y: element.rect.y, w: element.rect.w, h: element.rect.h };
          if (box.w <= 0 || box.h <= 0) return { ok: false, error: "element has no rect" };
          return markOverlay({
            rect: box,
            point: result.point ?? element.center,
            label: `点击 ${shortLabel(element.name)}`,
            frameHwnd: frameHwndFor(element),
            framePid: framePidFor(element),
          });
        });
      } else if (result.point) {
        hintRect(
          { x: result.point.x - 14, y: result.point.y - 14, w: 28, h: 28 },
          `点击 (${result.point.x},${result.point.y})`,
          result.point,
          pointOn?.nativeWindowHandle,
          pointOn?.processId,
        );
      }
      return result;
    } catch (err) {
      return failOf(err);
    }
  }

  // ============================================================ type

  /**
   * 把键盘焦点真正放到某个元素上。
   *
   * 为什么需要它（2026-11-09 金蝶实测）：后端的 `type_text` 只认窗口、不认元素，
   * 走剪贴板粘贴时粘给**该窗口里当前有焦点的控件**。Chromium 的 Edit 又常常不认
   * UIA 的 `SetFocus` —— 结果密码粘进了上一个控件（用户名框），还报 `ok:true`。
   *
   * 所以按「便宜到贵」三级来：UIA `SetFocus` → 确认；不行就把窗口提到前台再确认
   * （后台窗口在 Windows 里本来就不持有键盘焦点，`hasKeyboardFocus` 必然是 false，
   * 直接判失败会误报）；还不行就在元素中心真点一下（前台派发，点一下就激活）再确认。
   * 返回的 `focused:false` 会让上层把「可能打错框」说出来，而不是假装成功。
   */
  async function focusElement(id, element) {
    let how = "none";
    const probe = async () => {
      try { return (await describeElement(id)).focused === true; } catch { return false; }
    };
    try {
      await invoke("focus", { elementId: String(id) }, { timeoutMs: Math.max(baseTimeout, 8000) });
      how = "uia:SetFocus";
    } catch (error) {
      // 2.26.x：权限不够时绝不换通道再试 —— 下面的 activate / 中心点击都可能在探测后变成真输入。
      if (error?.code === "ELEVATION_REQUIRED") throw error;
      /* 后端解析不了这个元素也别放弃：下面还有两条路 */
    }
    if (await probe()) return { how, focused: true };

    // 第二级：先把元素所在的窗口提到前台（后台窗口的 hasKeyboardFocus 恒为 false）
    const center = element?.center;
    const hasCenter = Number.isFinite(center?.x) && Number.isFinite(center?.y) && center.x > 0;
    if (hasCenter) {
      try {
        const win = await resolveElementWindow(element);
        await invoke("activate_window", {
          nativeWindowHandle: win.nativeWindowHandle,
          processId: win.processId,
        }, { timeoutMs: Math.max(baseTimeout, 10000) });
        await sleep(120);
        if (await probe()) return { how: `${how}+activate`, focused: true };
      } catch (error) {
        if (error?.code === "ELEVATION_REQUIRED") throw error;
        /* 前台被拒就继续点 */
      }
    }

    // 第三级：在元素中心真点一下（前台派发，点击本身会激活窗口）
    if (!hasCenter) return { how, focused: false };
    try {
      const win = await resolveElementWindow(element);
      await invoke("click", {
        x: center.x,
        y: center.y,
        button: "left",
        dispatch: "foreground",
        nativeWindowHandle: win.nativeWindowHandle,
        processId: win.processId,
      }, { timeoutMs: Math.max(baseTimeout, 12000) });
      // 点到别的程序上时上面这次点击会激活错窗口；归属校验在 click() 里，这里补一个复核
      await sleep(120);
      how = `${how}+center-click`;
    } catch (error) {
      if (error?.code === "ELEVATION_REQUIRED") throw error;
      /* 点不上就直说：读回内容时会暴露 */
    }
    return { how, focused: await probe() };
  }

  /** 读回元素当前内容（ValuePattern）；密码框只比长度。读不到返回 null。 */
  async function readBackElement(id, text) {
    try {
      const el = await describeElement(id);
      const value = typeof el.value === "string" ? el.value : null;
      if (value === null) return { value: null, match: null, masked: false };
      const masked = value.length > 0 && /^[•*·●○]+$/.test(value);
      const match = value === text || (masked && value.length === text.length) || value.includes(text);
      // exact = 框里**只有**要写的那串字。它才是「替换成功」的判据：
      // match 允许 includes()（有些控件会留前后缀），那恰好会把「新值叠在旧值后面」当成通过。
      return { value, match, masked, exact: value === text };
    } catch {
      return null;
    }
  }

  async function type(params = {}) {
    try {
      const text = params.text;
      if (typeof text !== "string" || text.length === 0) {
        throw new EngineError("BAD_ARGS", "type needs a non-empty string 'text'");
      }
      const args = { text, method: params.method ?? "auto", focusMode: params.focusMode ?? "preserve" };
      // clear 的**意图**也交给后端（2026-11-21）：后台 EM_REPLACESEL 那条路以前只靠上面那次
      // ctrl+a 把整串选中，键一旦丢了就变成「叠在旧值后面」。现在后端凭这个开关在同一次调用里
      // 自己 EM_SETSEL(0,-1) 全选；clear:false 的追加语义不受影响。
      args.clear = params.clear !== false;
      if (params.restoreClipboard === false) args.restoreClipboard = false;
      // 0.29.0 · D 凭据防线：只有宿主从**本机凭据库**取到值时才允许往密码框里打（模型拿不到这个开关）；
      // secretName 只是给后端在 HANDOVER 回执里点名用的，不含值。
      if (params.allowPassword === true) args.allowPassword = true;
      if (typeof params.secretName === "string" && params.secretName) args.secretName = params.secretName;

      let note;
      let focus = null;
      let target = null;
      if (params.id) {
        // 关键安全步骤：把元素解析成它所在的顶层窗口，绝不落到"前台窗口"这条路上
        const element = await elementById(params.id);
        const win = await resolveElementWindow(element);
        target = win;
        args.nativeWindowHandle = win.nativeWindowHandle;
        args.processId = win.processId;
        note = `typed into window ${win.nativeWindowHandle} (processId ${win.processId}) after focusing the element itself`;
        // 先把焦点落到这个元素上（Chromium 不认窗口级粘贴，见 focusElement 的注释）
        focus = await focusElement(params.id, element);
      } else {
        const opened = expectedWindow(params);
        if (!opened.target) {
          // 没有目标就只写前台窗口 —— 对用户的 DSH / 浏览器是危险的，直接拒绝
          throw new EngineError(
            "BAD_ARGS",
            "type needs an element 'id' or an explicit window target (windowTitle/processId/nativeWindowHandle); typing into the foreground window is refused",
          );
        }
        Object.assign(args, opened.target);
        target = opened.window;
        note = `typed into the focused control of ${windowLabel(opened.window)} without a specific element`;
      }

      // clear（P0-3，2026-11-10 金蝶实测）：type 只写不擦 —— 旧值还在，新值叠在后面，成了
      // 「文审核人文本」。默认先 ctrl+a 全选（对空框无害），后端的写入路径（EM_REPLACESEL /
      // 剪贴板 / SendInput）都是「替换选区」，于是整体换掉；clear:false 保留追加语义。
      let cleared = false;
      if (params.clear !== false) {
        try {
          await invoke("keypress", withForce({
            keys: ["ctrl", "a"],
            dispatch: "foreground",
            nativeWindowHandle: args.nativeWindowHandle,
            processId: args.processId,
          }, params), { timeoutMs: Math.max(baseTimeout, 10000) });
          cleared = true;
        } catch (error) {
          // 权限不够时不能接着发 type_text：后面的输入同样会撞 UIPI，而且已经换了通道。
          if (error?.code === "ELEVATION_REQUIRED") throw error;
          // 全选失败不阻断填写：读回校验会暴露「叠加」这件事，但不要假装清空了
          note = notesOf(note, "select-all before typing failed, so the text may have been appended to the old value");
        }
      }

      const raw = await invoke("type_text", withForce(args, params), { timeoutMs: Math.max(baseTimeout, 12000) });
      const result = { ok: true };
      // 后台打字投给了谁（2026-12-02）：WM_CHAR 兜底路径会报回选中的焦点控件。
      if (Number(raw.hwnd) > 0) result.hwnd = Number(raw.hwnd);
      if (cleared) result.cleared = true;
      if (raw.method) result.method = String(raw.method);
      if (raw.focusedControl) result.focusedControl = raw.focusedControl;
      // 0.29.0 · D：这一下是往密码框里打的（值来自本机凭据库，模型没看到）——
      // 回执与 trace 据此说明「目标是密码框」，也提醒人「别把读回当验收」（读回本来就被跳过）。
      if (raw.passwordField === true) result.passwordField = true;
      if (focus) {
        result.focusVia = focus.how;
        result.targetFocused = focus.focused === true;
        if (!focus.focused) {
          note = notesOf(note, "the target element never reported keyboard focus (Chromium often refuses UIA SetFocus): the text may have gone to another control — check the readback");
        }
      }

      // 读回：回答「填的是不是这个框、内容对不对」——「屏幕变了」不等于「填对了」
      // verify:false 是给「确定要填、且马上有别的判据（例如保存回执）」的机械动作用的：
      // 一次读回要再查一次 UIA（实测 0.5~1.5s），批量填表时这项占总耗时的一半以上。
      if (params.verify !== false && params.id) {
        // 读回要重试：WinUI/WPF 的输入是先排队再落值，刚打完立刻读会读到半截
        // （2026-11-10 记事本实测：写 "NEW" 读到长度 2 → 误报「不一致」，白让调用方重打一次）。
        let after = await readBackElement(params.id, text);
        let readbackTries = 1;
        while (after && after.match === false && readbackTries < 3) {
          await new Promise((resolve) => setTimeout(resolve, 140));
          after = await readBackElement(params.id, text);
          readbackTries += 1;
        }
        if (after) {
          result.verifiedBy = "value-readback";
          if (readbackTries > 1) result.readbackTries = readbackTries;
          // 不回显内容（可能是密码）：只说长度和是否一致
          if (after.value !== null) result.valueLength = after.value.length;
          result.verified = after.match;
          if (after.value !== null) result.exact = after.exact === true;
          if (after.match === false) {
            note = notesOf(
              note,
              `readback mismatch: the field holds ${after.value?.length ?? 0} characters instead of ${text.length}${after.masked ? " (masked value)" : ""} — the text may have gone to another control`,
            );
          }
        } else {
          result.verifiedBy = "value-readback-unavailable";
          note = notesOf(note, "the element exposes no readable value, so the text could not be verified");
        }
      } else if (params.verify !== false && typeof raw.verifyValue === "string") {
        // 没有元素 id、只给了 windowId / 窗口标题时，后端已经读过「刚才输入的那个控件」的值
        // （type_text 的闭环校验，2026-11-12 起对 sendinput 也生效）。用它回答「填进去了吗」，
        // 否则 WinUI 这类会悄悄吞字的控件能一路绿灯走完。
        // 判据跟着 clear 走：替换语义（默认）是「整串相等」，追加语义（clear:false）旧值还在，
        // 只可能「以这段字结尾」——2026-11-12 探针回归实测：追加时按整串相等判会误报 mismatch。
        const appended = params.clear === false;
        const truncated = raw.verifyValue.endsWith("...");
        const probe = truncated ? raw.verifyValue.slice(0, -3) : raw.verifyValue;
        const match = appended ? (truncated ? null : probe.endsWith(text)) : truncated ? text.startsWith(probe) : probe === text;
        result.verifiedBy = "focused-value-readback";
        if (match === null) {
          note = notesOf(note, "readback is truncated at 200 characters and the text was appended (clear:false), so its tail could not be confirmed");
        } else {
          result.verified = match;
          if (!truncated) result.valueLength = probe.length;
          if (!match) {
            note = notesOf(
              note,
              `readback mismatch: the field holds ${truncated ? `more than ${probe.length}` : probe.length} characters instead of ${text.length} — it may limit its length, drop characters, or send the text to another control`,
            );
          }
        }
      }

      const merged = notesOf(note, sideEffectNote(raw), raw.note);
      if (merged) result.note = merged;
      // 提示层：输入是「看不见的」动作，蓝框落在那个箱子上最有信息量。
      // 这里还要再解析一次元素（又一次 UIA 查询），verify:false 时一并省掉。
      if (params.verify !== false && params.id) {
        queueHint(async () => {
          const element = await elementById(params.id);
          if (!element) return { ok: false, error: "element not resolvable for the hint" };
          if (element.rect.w <= 0 || element.rect.h <= 0) return { ok: false, error: "element has no rect" };
          return markOverlay({ rect: element.rect, point: element.center, label: `输入 ${text.length} 字`, frameHwnd: frameHwndFor(element), framePid: framePidFor(element) });
        });
      } else if (target?.rect) {
        hintRect(target.rect, `输入 ${text.length} 字`);
      }
      return result;
    } catch (err) {
      // 0.29.0 · D：密码框 / 验证码框的「交给人」不是失败 —— 把结构化原因带上去，
      // 上层据此停下来等人接手（别退化成 ACTION_FAILED 让模型换着姿势重试）。
      if (err instanceof EngineError && err.code === "HANDOVER_REQUIRED") {
        const raw = err.raw ?? {};
        const out = { ok: false, error: "HANDOVER_REQUIRED", code: "HANDOVER_REQUIRED" };
        if (raw.reason) out.reason = String(raw.reason);
        if (raw.detail) out.detail = String(raw.detail);
        if (raw.control) out.control = String(raw.control);
        if (raw.secretName) out.secretName = String(raw.secretName);
        return out;
      }
      return failOf(err);
    }
  }

  // ============================================================ grid

  /**
   * `act grid`：一格一格填明细网格（金蝶那种「Row r, Column c: 值」的 Custom 单元格）。
   *
   * 为什么值得做成一个动作（2026-11-20 真机五趟的账）：明细行原来是这样填的 ——
   * 截图 → 估列位置 → 点（差 30–60 px 就是点到隔壁列）→ 点进编辑态 → 打字 → Tab →
   * 再截图看填进去没有。**一格 4–6 个动作、还常填错列**。这里把整条链收成一个动作，
   * 并且「填进去没有」用**读回单元格名字**证明（不是截图肉眼看）。
   *
   * 定位口径（见 core\grid.mjs 的注释）：列名找表头 `Text`，取与它横向重叠最多的那个单元格。
   * **不用坐标**：调用方只给「第几行 + 列名」，屏幕分辨率/缩放/列宽变了都不影响。
   */
  async function grid(params = {}) {
    const started = Date.now();
    let rowNumber = clampInt(params.row ?? 1, 1, 100000, 1);
    const column = typeof params.column === "string" ? params.column.trim() : "";
    const requestedText = typeof params.text === "string" ? params.text : typeof params.value === "string" ? params.value : "";
    const scope = targetArgs(params);
    const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let rowLabel = `第 ${rowNumber} 行`;
    const writing = requestedText !== "";

    // 2026-12-25：读多列 / 整行 / 按条件找行（且修「第 2 行起表头被上一行的值文字抢走」）。
    // 口径仍是「不猜」：where 按完整列名 + 文本逐字相等（trim 后），columns 按完整列名读，写只认一格。
    if (params.columns !== undefined && params.columns !== null && !Array.isArray(params.columns)) {
      return { ok: false, error: "BAD_ARGS", detail: 'columns 要写成列名数组，例如 ["单据编号","物料编码"]' };
    }
    if ((params.columns ?? []).some((name) => typeof name !== "string")) {
      return { ok: false, error: "BAD_ARGS", detail: "columns 里每一项都要是列名（字符串）" };
    }
    const readColumns = [...new Set((params.columns ?? []).map((name) => name.trim()).filter(Boolean))];
    if (writing && readColumns.length > 0) {
      return { ok: false, error: "BAD_ARGS", detail: "写一格用 column + text；columns 只能用来读（不写字）" };
    }
    const wherePairs = [];
    if (params.where !== undefined && params.where !== null) {
      if (typeof params.where !== "object" || Array.isArray(params.where)) {
        return { ok: false, error: "BAD_ARGS", detail: 'where 要写成对象：{"要货日期":"2026/12/24 21:06:17"}（有中文表头的完整列名 → 该格里要等于的文字；「单据编号」没有中文表头）' };
      }
      for (const [key, value] of Object.entries(params.where)) {
        const name = String(key).trim();
        const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
        if (!name || !text) {
          return { ok: false, error: "BAD_ARGS", detail: 'where 要写成 {"完整列名":"要找的文字"}：列名不能空、值不能空（也不能是对象/数组）' };
        }
        wherePairs.push([name, text]);
      }
      if (wherePairs.length === 0) {
        return { ok: false, error: "BAD_ARGS", detail: 'where 是空的：给 {"要货日期":"2026/12/24 21:06:17"}，或者不传 where、只传 row' };
      }
    }
    const matchedBy = wherePairs.length > 0 ? Object.fromEntries(wherePairs) : null;
    const matchedText = wherePairs.map(([name, text]) => `${name}=${text}`).join("、");
    const wantColumns = [...new Set([column, ...readColumns].filter(Boolean))];
    if (matchedBy) rowLabel = `第 ${rowNumber} 行（${matchedText}）`;

    /** 取这一行的单元格；金蝶之外的网格控件类型不一定叫 Custom，认不出就退回不带类型过滤。 */
    const readRow = async (row = rowNumber, offscreen = false, readScope = scope) => {
      const query = `Row ${row - 1},`;
      let raw = await find({ ...readScope, query, controlType: "Custom", includeOffscreen: offscreen, maxResults: 200, maxNodes: 4000 });
      let cells = cellsOfRow(raw.items, row);
      if (cells.length === 0) {
        raw = await find({ ...readScope, query, includeOffscreen: offscreen, maxResults: 200, maxNodes: 4000 });
        cells = cellsOfRow(raw.items, row);
      }
      return cells;
    };

    // 2026-12-22 真机：第 1 行明明在屏幕上，普通 find 却返回 0 个单元格
    // （同一个 Row 0 用 includeOffscreen:true 能读到 18 个格）。所以普通读取为空时，
    // 必须拿宽读取的结果继续，不能直接判 ROW_NOT_FOUND —— 否则调用方会以为行没新增。
    const readRowAny = async (row = rowNumber, readScope = scope) => {
      const visible = await readRow(row, false, readScope);
      if (visible.length > 0) return { cells: visible, offscreen: false };
      const wide = await readRow(row, true, readScope);
      return { cells: wide, offscreen: wide.length > 0 };
    };

    const readHeaders = async (offscreen = false) => {
      const raw = await find({ ...scope, query: "", controlType: "Text", includeOffscreen: offscreen, maxResults: 400, maxNodes: 6000 });
      return raw.items ?? [];
    };

    /** 所有行的单元格一次读出（`Row ` 一次取全），可见 / 宽（includeOffscreen）两种。 */
    let cellsTruncated = false;
    const readCells = async (offscreen = false) => {
      const limit = offscreen ? 2000 : 800;
      const nodes = offscreen ? 20000 : 12000;
      let raw = await find({ ...scope, query: "Row ", controlType: "Custom", includeOffscreen: offscreen, maxResults: limit, maxNodes: nodes });
      cellsTruncated = raw.truncated === true;
      let items = (raw.items ?? []).filter((item) => parseCellName(item.name));
      if (items.length === 0) {
        raw = await find({ ...scope, query: "Row ", includeOffscreen: offscreen, maxResults: limit, maxNodes: nodes });
        cellsTruncated = raw.truncated === true;
        items = (raw.items ?? []).filter((item) => parseCellName(item.name));
      }
      return items;
    };
    const rectUsable = (item) => {
      const r = item?.rect;
      return Boolean(r) && Number(r.w) > 0 && Number(r.h) > 0
        && [r.x, r.y, r.w, r.h].every((v) => Number.isFinite(Number(v)));
    };
    const rectsOfCells = (items) => (items ?? [])
      .filter((item) => parseCellName(item.name))
      .map((item) => item.rect)
      .filter((r) => r && Number(r.w) > 0 && Number(r.h) > 0);
    const makeHeaderSet = (textItems, refCells, rects) => {
      if (!refCells || refCells.length === 0) return null;
      const strict = headerCandidates(textItems, refCells, { cellRects: rects });
      const loose = headerCandidates(textItems, refCells, { maxGap: 220, cellRects: rects });
      return { refCells, strict, loose };
    };
    /**
     * 表头属于**这张表**，不属于「目标行」：取同一张表最上面那行可见数据的表头。
     * 2026-12-25 r2 真机（销售订单列表）：第 2 行起，上一行日期格的值文字溢出格框、比真表头更近，
     * 被当成唯一表头 → row:2 读「关联采购/生产数量」连续 COLUMN_NOT_FOUND。第 1 行上方没填过值所以正常。
     * 判「同一张表」：与目标行共享列号、且 x 坐标相差 ≤12 px（一个窗口里可能同时有两个网格）。
     */
    const refCellsFor = (items, targetCells) => {
      const usableTarget = (targetCells ?? []).filter(rectUsable);
      const targetX = new Map(usableTarget.map((c) => [c.cell.column, Number(c.rect.x)]));
      for (const row0 of rowsOf(items)) {
        const rowCells = cellsOfRow(items, row0 + 1);
        if (!rowCells.some(rectUsable)) continue;
        if (targetX.size > 0) {
          let shared = 0;
          let sameGrid = true;
          for (const c of rowCells) {
            if (!rectUsable(c) || !targetX.has(c.cell.column)) continue;
            shared += 1;
            if (Math.abs(Number(c.rect.x) - targetX.get(c.cell.column)) > 12) { sameGrid = false; break; }
          }
          if (!sameGrid || shared === 0) continue;
        }
        return rowCells;
      }
      return null;
    };

    try {
      const visibleCells = await readCells(false);
      let cells = cellsOfRow(visibleCells, rowNumber);
      let cellsVisibleOnly = cells.length > 0;
      const visibleText = await readHeaders(false);
      const visibleRects = rectsOfCells(visibleCells);
      let headersVisible = null;
      const visibleRef = refCellsFor(visibleCells, cells);
      if (visibleRef) headersVisible = makeHeaderSet(visibleText, visibleRef, visibleRects);

      // 宽读取只在需要时懒加载（where / 整行 / 列不在可见区 / 可见读取为空），不让普通单列读多付时间。
      let wideCells = null;
      const getWide = async () => {
        if (wideCells === null) {
          let wide = await readCells(true);
          if (cellsTruncated) {
            // UIA 的 find 最多回 500 个结果：被截断时，接着按 `Row n,` 一行一行问到空行为止，
            // 别让 where 因为「行没扫到」误报 ROW_NOT_FOUND。
            const seen = new Set(wide.map((item) => item.name));
            const last0 = rowsOf(wide).at(-1);
            for (let row0 = Number.isFinite(last0) ? last0 : 0; row0 < 500; row0 += 1) {
              const rowItems = await readRow(row0 + 1, true);
              if (rowItems.length === 0) break;
              for (const item of rowItems) {
                if (seen.has(item.name)) continue;
                seen.add(item.name);
                wide = [...wide, item];
              }
            }
          }
          wideCells = wide;
        }
        return wideCells;
      };
      let textWideItems = null;
      let headersWide = null;
      let wideHeadersLoaded = false;
      const ensureWideHeaders = async () => {
        if (wideHeadersLoaded) return headersWide;
        wideHeadersLoaded = true;
        const wide = await getWide();
        textWideItems = await readHeaders(true);
        const rects = rectsOfCells(wide);
        // 可见表头已经命中过：把同一条表头带（y ±20）在宽读取里横向接上 → 拿到横向滚出屏幕的列名。
        // 这样参考行始终是「上方没填过值」的那一行，不会把屏幕外上面几行的值文字当表头。
        if (headersVisible) {
          const seed = headersVisible.strict.length > 0 ? headersVisible.strict : headersVisible.loose;
          const seedRow0 = headersVisible.refCells[0]?.cell?.row;
          const refWide = Number.isFinite(seedRow0) ? cellsOfRow(wide, seedRow0 + 1) : [];
          if (seed.length > 0 && refWide.length > 0) {
            const headerY = Math.max(...seed.map((h) => Number(h.header.rect.y)));
            const bandTexts = textWideItems.filter((item) => {
              const r = item?.rect;
              return r && Number.isFinite(Number(r.y)) && Math.abs(Number(r.y) - headerY) <= 20;
            });
            const set = makeHeaderSet(bandTexts, refWide, rects);
            if (set && (set.strict.length > 0 || set.loose.length > 0)) {
              headersWide = set;
              return headersWide;
            }
          }
        }
        // 没有可见表头带可接（可见区一个格都没有）：按候选参考行各试一遍。
        const candidates = [];
        const seenRows = new Set();
        const pushRow = (row0) => {
          if (!Number.isFinite(row0) || seenRows.has(row0)) return;
          seenRows.add(row0);
          const rowCells = cellsOfRow(wide, row0 + 1);
          if (rowCells.length > 0) candidates.push(rowCells);
        };
        pushRow(headersVisible?.refCells?.[0]?.cell?.row);
        pushRow(rowsOf(visibleCells)[0]);
        pushRow(cells[0]?.cell?.row);
        pushRow(rowsOf(wide)[0]);
        for (const ref of candidates) {
          const set = makeHeaderSet(textWideItems, ref, rects);
          if (set && (set.strict.length > 0 || set.loose.length > 0)) {
            headersWide = set;
            break;
          }
        }
        return headersWide;
      };
      const primaryHeaders = () => {
        if (headersWide?.strict?.length) return headersWide.strict;
        if (headersVisible?.strict?.length) return headersVisible.strict;
        if (headersVisible?.loose?.length) return headersVisible.loose;
        return headersWide?.loose ?? [];
      };
      /**
       * 列名 → 参考行里的那一格（列号用它）。先可见严格、可见宽松，再宽严格、宽宽松；
       * 都不中时把「宽表头（若有）的列名清单 + 相近列名」带回去，别猜。
       */
      const resolveColumn = async (name, { allowWide = true } = {}) => {
        const trySet = (set, source) => {
          if (!set) return null;
          for (const list of [set.strict, set.loose]) {
            if (!list || list.length === 0) continue;
            const found = locateColumn(list, set.refCells, name);
            if (!found.error) return { ...found, source };
          }
          return null;
        };
        const missOf = (set) => {
          if (!set) return null;
          const list = set.strict?.length ? set.strict : set.loose?.length ? set.loose : null;
          if (!list) return { error: "COLUMN_NOT_FOUND", columns: [], near: [] };
          return locateColumn(list, set.refCells, name);
        };
        let visibleMiss = null;
        if (headersVisible) {
          const found = trySet(headersVisible, "visible");
          if (found) return found;
          visibleMiss = missOf(headersVisible);
        }
        if (allowWide) {
          const wideSet = await ensureWideHeaders();
          if (wideSet) {
            const found = trySet(wideSet, "wide");
            if (found) return found;
            const wideMiss = missOf(wideSet);
            if (wideMiss) return wideMiss;
          }
        }
        return visibleMiss ?? { error: "COLUMN_NOT_FOUND", columns: [], near: [] };
      };
      const columnFailure = (hit, name, verb) => {
        const near = Array.isArray(hit.near) ? hit.near : [];
        const list = Array.isArray(hit.columns) ? hit.columns : [];
        return {
          ok: false,
          error: hit.error,
          row: rowNumber,
          ...(matchedBy ? { matchedBy } : {}),
          column: name,
          columns: list,
          near,
          detail: hit.error === "COLUMN_REQUIRED"
            ? `要${verb}哪一列？这一行的列名是：${list.join(" · ") || "（没读到表头）"}`
            : `没有「${name}」这一列（列名要精确命中，不能用简称）。这一行的列名是：${list.join(" · ") || "（没读到表头）"}`,
        };
      };

      if (matchedBy) {
        // where 先把行定到**唯一一行**：读全量 `Row ` 单元格（含屏幕外），按完整列名 + 文本逐字相等匹配。
        const wide = await getWide();
        const wanted = [];
        for (const [name, text] of wherePairs) {
          const found = await resolveColumn(name, { allowWide: true });
          if (found.error) {
            const missed = columnFailure(found, name, "找");
            missed.detail = `where 里「${name}」匹配不上现有列名（列名要精确命中）。这一行的列名是：${(found.columns ?? []).join(" · ") || "（没读到表头）"}`;
            return missed;
          }
          wanted.push({ name, text, columnIndex: found.cell.cell.column });
        }
        const rows0 = rowsOf(wide);
        const matches = [];
        for (const row0 of rows0) {
          const rowCells = cellsOfRow(wide, row0 + 1);
          const allMatch = wanted.every(({ text, columnIndex }) => {
            const found = rowCells.find((c) => c.cell.column === columnIndex);
            return found?.cell?.hasValue === true && cellValueEquals(found.cell.value, text);
          });
          if (allMatch) matches.push(row0 + 1);
        }
        if (matches.length === 0) {
          return {
            ok: false,
            error: "ROW_NOT_FOUND",
            ...(matchedBy ? { matchedBy } : {}),
            rows: rows0.map((r) => r + 1),
            detail: rows0.length > 0
              ? `按 ${matchedText} 没找到行（文本要逐字相等，不做包含/数值近似）：这个网格现在有 ${rows0.length} 行（第 ${rows0[0] + 1}–${rows0[rows0.length - 1] + 1} 行）`
              : `按 ${matchedText} 没找到行：没读到任何 \`Row n, Column m\` 单元格 —— 先把明细网格点开/滚到可见处`,
          };
        }
        if (matches.length > 1) {
          return {
            ok: false,
            error: "ROW_NOT_UNIQUE",
            ...(matchedBy ? { matchedBy } : {}),
            rows: matches,
            detail: `按 ${matchedText} 匹配到 ${matches.length} 行（第 ${matches.join(" / ")} 行）：where 要能唯一确定一行，把条件写全`,
          };
        }
        rowNumber = matches[0];
        rowLabel = `第 ${rowNumber} 行（${matchedText}）`;
        cells = cellsOfRow(wide, rowNumber);
        cellsVisibleOnly = false;
      } else if (cells.length === 0) {
        // 可见区读不到这一行（屏幕外 / 2026-12-22 那种普通 find 返回 0 的抖动）：用宽读取继续。
        const wide = await getWide();
        cells = cellsOfRow(wide, rowNumber);
        cellsVisibleOnly = false;
        if (cells.length === 0) {
          const rows0 = rowsOf(wide);
          return {
            ok: false,
            error: "ROW_NOT_FOUND",
            row: rowNumber,
            detail: rows0.length > 0
              ? `没找到${rowLabel}：这个网格现在有 ${rows0.length} 行（第 ${rows0[0] + 1}–${rows0[rows0.length - 1] + 1} 行），要新行先点「新增行」`
              : `没找到${rowLabel}：没读到任何 \`Row n, Column m\` 单元格 —— 先把明细网格点开/滚到可见处，或先点「新增行」`,
            rows: rows0.map((r) => r + 1),
          };
        }
      }

      let headers = [];
      let hit = null;
      let cell = null;
      let columnIndex = -1;
      let before = "";
      let base = null;
      if (writing) {
        // 写：与读同一套表头（参考行）；列名精确命中。目标格只在宽读取里（横向滚出去了）→ 说清楚，不点。
        hit = await resolveColumn(column, { allowWide: true });
        if (hit.error) return columnFailure(hit, column, "填");
        columnIndex = hit.cell.cell.column;
        cell = cells.find((c) => c.cell.column === columnIndex) ?? null;
        if (!cell) {
          const wide = await getWide();
          const wideRows = cellsOfRow(wide, rowNumber);
          const wideCell = wideRows.find((c) => c.cell.column === columnIndex) ?? null;
          if (wideCell && cellsVisibleOnly) {
            return {
              ok: false,
              error: "COLUMN_OFFSCREEN",
              row: rowNumber,
              ...(matchedBy ? { matchedBy } : {}),
              columns: describeColumns(primaryHeaders()),
              detail: `「${column}」这一列在可视区外：先横向滚动让它在屏幕上，再 grid`,
            };
          }
          if (!wideCell) {
            return {
              ok: false,
              error: "COLUMN_NOT_FOUND",
              row: rowNumber,
              ...(matchedBy ? { matchedBy } : {}),
              columns: describeColumns(primaryHeaders()),
              near: [],
              detail: `第 ${rowNumber} 行里没找到「${column}」这一格（表头找到了，格不在）—— 先看一眼网格是不是还没渲染出这一列`,
            };
          }
          cell = wideCell;
          cells = wideRows;
          cellsVisibleOnly = false;
        }
        before = cell.cell.hasValue ? cell.cell.value : "";
        base = {
          row: rowNumber,
          column: hit.header.header.name,
          columnIndex,
          cellId: cell.id,
          before,
          ...(matchedBy ? { matchedBy } : {}),
        };
        headers = primaryHeaders();
      } else if (wantColumns.length === 1) {
        const name = wantColumns[0];
        const found = await resolveColumn(name, { allowWide: true });
        if (found.error) return columnFailure(found, name, "读");
        const index = found.cell.cell.column;
        if (found.source === "wide" || !cells.some((c) => c.cell.column === index)) {
          cells = cellsOfRow(await getWide(), rowNumber);
          cellsVisibleOnly = false;
        }
        const foundCell = cells.find((c) => c.cell.column === index);
        const value = foundCell?.cell?.hasValue ? foundCell.cell.value : "";
        return {
          ok: true,
          row: rowNumber,
          ...(matchedBy ? { matchedBy } : {}),
          column: found.header.header.name,
          columnIndex: index,
          cellId: foundCell?.id ?? null,
          before: value,
          value,
          columns: describeColumns(primaryHeaders()),
          rowSummary: summarizeRow(cells),
          ms: Date.now() - started,
        };
      } else if (wantColumns.length > 1) {
        const resolved = [];
        for (const name of wantColumns) {
          const found = await resolveColumn(name, { allowWide: true });
          if (found.error) return columnFailure(found, name, "读");
          resolved.push(found);
        }
        if (resolved.some((found) => found.source === "wide"
          || !cells.some((c) => c.cell.column === found.cell.cell.column))) {
          cells = cellsOfRow(await getWide(), rowNumber);
          cellsVisibleOnly = false;
        }
        const values = {};
        for (const found of resolved) {
          const index = found.cell.cell.column;
          const foundCell = cells.find((c) => c.cell.column === index);
          values[found.header.header.name] = foundCell?.cell?.hasValue ? foundCell.cell.value : "";
        }
        return {
          ok: true,
          row: rowNumber,
          ...(matchedBy ? { matchedBy } : {}),
          values,
          columns: describeColumns(primaryHeaders()),
          rowSummary: summarizeRow(cells),
          ms: Date.now() - started,
        };
      } else {
        // 整行读：按表头名 → 值。宽读取拿到屏幕外的列，表头优先用宽表头（更全）。
        await ensureWideHeaders();
        if (wideCells !== null) {
          cells = cellsOfRow(wideCells, rowNumber);
          cellsVisibleOnly = false;
        }
        const values = {};
        let mapped = 0;
        for (const set of [headersWide, headersVisible].filter(Boolean)) {
          const list = set.strict.length > 0 ? set.strict : set.loose;
          for (const item of list) {
            const name = String(item?.header?.name ?? "").trim();
            if (!name || Object.prototype.hasOwnProperty.call(values, name)) continue;
            const found = locateColumn(list, set.refCells, name);
            if (found.error) continue;
            mapped += 1;
            const foundCell = cells.find((c) => c.cell.column === found.cell.cell.column);
            values[name] = foundCell?.cell?.hasValue ? foundCell.cell.value : "";
          }
        }
        if (mapped === 0) {
          return {
            ok: false,
            error: "HEADERS_NOT_READ",
            row: rowNumber,
            ...(matchedBy ? { matchedBy } : {}),
            columns: [],
            rowSummary: summarizeRow(cells),
            detail: `读到了第 ${rowNumber} 行，但没读到表头（列名）—— 先用 find query:"Row ${rowNumber - 1}" 或 see 看一眼这屏的列名，再按列名读`,
          };
        }
        return {
          ok: true,
          row: rowNumber,
          ...(matchedBy ? { matchedBy } : {}),
          values,
          columns: describeColumns(primaryHeaders()),
          rowSummary: summarizeRow(cells),
          ms: Date.now() - started,
        };
      }

      // 2026-12-22 真机：日期列打 `2026/12/22` 会被控件读成 `2026/12/12 22:00:00`；
      // 打紧凑的 `20261229` 才正确。只对日期/时间列（或原来就是日期值的格）把可识别的
      // 日期时间串压成紧凑数字，非日期列、普通文本一律原样发送。
      const dateInput = normalizeGridDateInput(requestedText, { column: hit.header.header.name, before });
      const text = dateInput.text;

      // 打字和按键都要落到**这扇窗**上：单元格的编辑框不是一个 Edit 元素，只能按窗口投递。
      let win = null;
      try {
        win = await resolveElementWindow(cell);
      } catch {
        win = null;
      }
      if (!win) {
        const pid = Number(scope.processId ?? params.pid ?? 0);
        const windows = (await listTopWindows().catch(() => [])) ?? [];
        win = windows
          .filter((w) => !pid || Number(w.processId) === pid)
          .sort((a, b) => rectArea(b.rect) - rectArea(a.rect))[0] ?? null;
      }
      const target = win && Number(win.nativeWindowHandle) > 0
        ? { nativeWindowHandle: Number(win.nativeWindowHandle), processId: Number(win.processId) }
        : {};
      if (Object.keys(target).length === 0) {
        return {
          ok: false,
          error: "NEED_TARGET",
          ...base,
          detail: `认不出这个单元格在哪扇窗里：给 pid / windowId / windowTitle 再试（或先 act activate 那扇窗）`,
        };
      }
      // 打完字后，同进程的「快捷候选窗」会抢走「活动窗口」——按 processId 的 find 会读到候选窗自己
      // （只有编码/名称两列，5 个 Button），读回就变成空、放大镜也找不到（2026-12-23 r13 真机实测）。
      // 所以打字之后的读取一律钉在主窗上。
      const formScope = { nativeWindowHandle: Number(target.nativeWindowHandle), processId: Number(target.processId) };
      const afterOf = async () => {
        const fresh = (await readRowAny(rowNumber, formScope)).cells;
        const found = fresh.find((c) => c.cell.column === columnIndex) ?? cell;
        return found.cell.hasValue ? found.cell.value : "";
      };

      const trace = [];
      // 1) 点进这一格，**而且点之前先确认「这一点真的是这一格」**。
      //    2026-11-23 真机实测（销售订单-新增，明细）：click({id}) 走的是 UIA SelectionItem ——
      //    只「选中」不给键盘焦点，紧跟的 type 会打到上一个焦点所在的控件上；那次「TEST01」实际打进了
      //    表头的「备注」字段，格子还是空的。所以按 id 点不成立，只能点像素；而像素点又不准（见下）。
      if (params.activate !== false) {
        await activate({ ...target }).catch(() => null);
        await sleepMs(150);
      }
      // 1) 点进这一格。**不能直接信 UIA 树的矩形**：金蝶这边「树里的矩形」与「点上去到底是谁」经常对不上。
      //    2026-11-23 真机实测（销售订单-新增 第 2 行）：树里第 6 列是 576..649，格心 (613,546) 点下去
      //    却是第 7 列「计价单位」，当场弹出计量单位选择框 —— 这正是「一直点错、尤其明细行」的机制：
      //    行列越靠右/越靠下，树里矩形与真实渲染的偏差越大，于是点中心落到邻格。
      //    所以：**先用系统自己的命中测试（elementAt）把点校准到这一格** —— 回报的名字必须是
      //    `Row r, Column c`（或已经是这一格的编辑框）。不是就拿「它自报的矩形 − 树里那一格的矩形」当偏移把点挪过去，
      //    最多挪 3 次；再不行就在格子里试几个落点。**校准不了就停手，一个字都不打。**
      const wantRow = rowNumber - 1;
      const hitName = (el) => String(el?.name ?? "");
      const parseRowCol = (name) => {
        const m = /^Row\s+(\d+)\s*,\s*Column\s+(\d+)/.exec(name);
        return m ? { row: Number(m[1]), column: Number(m[2]) } : null;
      };
      const isEditor = (el) => Boolean(el) && el.controlType === "Edit";
      const aligned = (el) => {
        const got = parseRowCol(hitName(el));
        return Boolean(got) && got.row === wantRow && got.column === columnIndex;
      };
      const probeAt = async (x, y) => {
        try {
          const at = await elementAt({ ...target, x, y });
          const el = at?.element ?? null;
          trace.push(`${x},${y} → ${hitName(el) || (el ? el.controlType : "（读不到元素）")}`);
          return el;
        } catch {
          trace.push(`${x},${y} → 读不到`);
          return null;
        }
      };
      const center = {
        x: Math.round(cell.rect.x + cell.rect.w / 2),
        y: Math.round(cell.rect.y + cell.rect.h / 2),
      };
      const clickable = cell.rect.w > 0 && cell.rect.h > 0;
      trace.push(`格 rect ${cell.rect.x},${cell.rect.y} ${cell.rect.w}×${cell.rect.h}（中心 ${center.x},${center.y}）`);
      // 一个矩形是不是就在这一格的框里（±12 px 容差）。命中回来的常驻编辑控件（KDPopupCalcEdit 之类）
      // 自己不带行列名，但只要它的框在这个格子里，就说明这一格（而不是隔壁）被指到了。
      const inCellBox = (rect) => Boolean(rect) && Number(rect.w) > 0 && Number(rect.h) > 0
        && rect.x >= cell.rect.x - 12 && rect.y >= cell.rect.y - 12
        && rect.x + rect.w <= cell.rect.x + cell.rect.w + 12
        && rect.y + rect.h <= cell.rect.y + cell.rect.h + 12;
      const locatedAt = (el) => aligned(el) || (isEditor(el) && inCellBox(el.rect));
      let point = clickable ? { ...center } : null;
      let here = point ? await probeAt(point.x, point.y) : null;
      for (let i = 0; i < 3 && point && !locatedAt(here); i += 1) {
        const got = parseRowCol(hitName(here));
        if (!got || got.row !== wantRow) break;
        const treeRect = cells.find((c) => c.cell.column === got.column)?.rect;
        if (!treeRect || !here?.rect) break;
        const dx = Number(here.rect.x) - treeRect.x;
        const dy = Number(here.rect.y) - treeRect.y;
        if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) break;
        point = { x: Math.round(center.x + dx), y: Math.round(center.y + dy) };
        here = await probeAt(point.x, point.y);
      }
      if (clickable && !locatedAt(here)) {
        // 偏移推断不出来（命中的不是同一行的格子）：在格子内部试几个落点，逐个问「这一点是谁」
        const fracs = [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.12, 0.5], [0.88, 0.5], [0.5, 0.3], [0.5, 0.7]];
        for (const [fx, fy] of fracs) {
          const p = {
            x: Math.round(cell.rect.x + cell.rect.w * fx),
            y: Math.round(cell.rect.y + cell.rect.h * fy),
          };
          const el = await probeAt(p.x, p.y);
          if (locatedAt(el)) {
            point = p;
            here = el;
            break;
          }
        }
      }
      if (!point || !locatedAt(here)) {
        const where = here
          ? `点 (${point?.x ?? center.x},${point?.y ?? center.y}) 上其实是「${hitName(here) || here.controlType}」`
          : "这些点上读不到任何元素（网格可能被弹窗/提示挡住，或这一行还没渲染出来）";
        return {
          ok: false,
          error: "CELL_NOT_LOCATED",
          ...base,
          trace,
          detail: `${rowLabel}「${base.column}」这一格点不准：${where}，不是 Row ${wantRow}, Column ${columnIndex}。**已停手，一个字都没打** —— 先用 see 看一眼网格，或把这一行滚到可见处再试`,
        };
      }

      // 无论命中回来的是格子还是它里面那个常驻编辑控件，**都真点一下**：
      // 2026-11-23 实测，把「命中是 Edit」当成「已经在编辑态」而跳过一次点击，结果焦点还留在表头
      // 「备注」上，字直接打进了备注（把客户名换成了 5）。点一下不会弄坏什么，跳过才会。
      trace.push(`点 (${point.x},${point.y})`);
      // 前台不在金蝶时先抬窗：坐标点击不会自己把窗口带到前台，焦点就留在别人窗口里。
      // 2026-11-23 实测：用户在别的窗口（切出去看别的东西）时跑 grid，点下去了但焦点回
      // other-process，验证直接失败 —— 不是点错，是没有前台。
      await activate({ ...target }).catch(() => null);
      await sleepMs(60);
      const pointed = await click({ ...target, x: point.x, y: point.y, verify: false });
      if (pointed?.ok === false) {
        return { ok: false, error: pointed.error ?? "CLICK_FAILED", ...base, trace, detail: pointed.detail ?? "" };
      }

      // 1b) **焦点证明**：点下去之后，键盘焦点必须落进这一格 —— 问系统的 `focused_info`，
      //     焦点的矩形要盖住这个点。这是唯一能证明「接下来打的字会进这一格」的东西；
      //     之前用「这一点上是不是 Edit」当证据，结果是字打进了备注。
      const coversPoint = (rect, pad = 6) => Boolean(rect) && Number(rect.w) > 0 && Number(rect.h) > 0
        && point.x >= rect.x - pad && point.x <= rect.x + rect.w + pad
        && point.y >= rect.y - pad && point.y <= rect.y + rect.h + pad;
      const focusInCell = async (ms) => {
        const deadline = Date.now() + ms;
        let el = null;
        let reason = null;
        let otherPid = 0;
        for (;;) {
          const f = await focusedInfo({ processId: Number(target.processId) || 0 });
          el = f.element ?? null;
          reason = f.reason ?? null;
          otherPid = Number(f.processId) || otherPid;
          // 编辑框不一定铺满整格：数字列的编辑框只有文字那么宽（2026-11-23 实测焦点是
          // PART_Editor TextBox @587,477 11×21，点落在格心 576 上，按「盖住这个点」判就误判成没进格）。
          // 判据改成两条之一：焦点矩形盖住落点 **或** 焦点矩形就在这一格的框里。
          if (el && (coversPoint(el.rect) || inCellBox(el.rect))) return { ok: true, el };
          if (Date.now() >= deadline) return { ok: false, el, reason, otherPid };
          await sleepMs(120);
        }
      };
      let focus = await focusInCell(1000);
      if (!focus.ok && (!focus.el || /Custom|Pane|DataGrid|Table|ToolBar/.test(String(focus.el.controlType ?? "")))) {
        // 数字/文本列常常要先 Enter 才把编辑框建出来并接住焦点；读不到焦点（null）也按一次
        trace.push(`焦点还没进格（${focus.el ? focus.el.controlType : focus.reason ?? "读不到"}），按一次 Enter`);
        await key({ keys: ["enter"], ...target });
        focus = await focusInCell(1400);
      }
      if (!focus.ok && focus.el && !/Custom|Pane|DataGrid|Table|ToolBar/.test(String(focus.el.controlType ?? ""))) {
        // 焦点落在**另一个格子**的编辑框上（上一个格还开着编辑态，单击只提交它、没给新格建编辑框）。
        // 2026-11-23 实测：物料编码测完接着点销售数量，焦点还在物料编码那个 Edit 里 → 拒绝打字。
        // 这一格再点一下通常就进编辑态了；不行再按 Enter。
        trace.push(`焦点在别的格（${hitName(focus.el) || focus.el.controlType}），再点一次`);
        await click({ ...target, x: point.x, y: point.y, verify: false }).catch(() => null);
        focus = await focusInCell(1200);
        if (!focus.ok) {
          trace.push("再点一次还是没进 → 按一次 Enter");
          await key({ keys: ["enter"], ...target });
          focus = await focusInCell(1400);
        }
      }
      if (!focus.ok) {
        let where = focus.el ? (hitName(focus.el) || focus.el.controlType) : (focus.reason ?? "未知");
        if (!focus.el && focus.reason === "other-process" && Number(focus.otherPid) > 0) {
          const tops = (await listTopWindows().catch(() => [])) ?? [];
          const foreign = tops.find((w) => Number(w.processId) === Number(focus.otherPid));
          where = `别的程序「${foreign?.title || `pid ${focus.otherPid}`}」`;
        }
        return {
          ok: false,
          error: "CELL_NOT_FOCUSED",
          ...base,
          trace,
          detail: `${rowLabel}「${base.column}」点下去了，但键盘焦点没进这一格（现在在「${where}」）。**已停手，一个字都没打** —— 焦点不明时打字会打进别的字段（2026-11-23 那次就把字打进了表头「备注」）`,
        };
      }
      trace.push(`焦点在「${hitName(focus.el) || focus.el.controlType}」`);

      // 2) 打字之前先拍顶层窗口快照（2026-12-23 r13 真机）：基础资料列（物料编码/客户…）一打字
      //    就弹出「快捷候选窗」（同进程、760×523、无标题），它在打字那 1.5 s 里就出现了。
      //    快照若拍在打字之后，它永远是「旧窗」→ 候选窗分支整个错过 → 只剩 Tab 空提交。
      const beforeHwnds = new Set(((await listTopWindows().catch(() => [])) ?? []).map((w) => Number(w.nativeWindowHandle)));
      const wantPid = Number(target.processId ?? 0);
      // 3) 打字（单元格的编辑框在 UIA 里不是一个 Edit，只能按窗口投递）
      const typed = await type({
        text,
        clear: params.clear !== false,
        method: typeof params.method === "string" ? params.method : "sendinput",
        ...target,
      });
      if (typed?.ok === false) {
        return { ok: false, error: typed.error ?? "TYPE_FAILED", ...base, trace, detail: typed.detail ?? "" };
      }
      trace.push(dateInput.changed
        ? `打字「${text}」（原输入「${requestedText}」按日期列规范为紧凑格式）`
        : `打字「${requestedText}」`);

      // 4) 等系统反应，再提交。**这是原来那个假失败的根**：
      //    旧代码打完字 100 ms 就按 Tab 并 180 ms 后读回；而金蝶的基础资料列要先弹候选窗
      //    （真机实测 0.2–0.9 s），弹窗还没出来就按 Tab 等于空提交 → 读回空 → 报 GRID_VALUE_MISMATCH，
      //    模型于是反复重点重打（同一次会话里撞了 6 次 STEP_HANDOVER）。
      //    现在的口径：轮询有没有新弹窗（同一进程的顶层新窗口），有就 Enter 选第一条（=「选择下拉框的值」）；
      //    没有（普通文本/数字列）才 Tab 提交。
      const autoLookup = params.lookup !== false;
      const mayHaveLookup = autoLookup && (params.lookup === true
        || /物料|料号|客户|供应商|组织|销售员|部门|仓库|职员|商品|单位|币别|税率|结算|银行|账号|编码|名称|规格/i.test(String(base.column)));
      const isListWindow = (w) => /列表/.test(String(w?.name ?? w?.title ?? ""));
      const freshWindows = async () => {
        const windows = (await listTopWindows().catch(() => [])) ?? [];
        return windows.filter((w) => Number(w.nativeWindowHandle) > 0
          && !beforeHwnds.has(Number(w.nativeWindowHandle))
          && (!wantPid || Number(w.processId) === wantPid)
          && Number(w.rect?.w ?? 0) >= 80
          && Number(w.rect?.h ?? 0) >= 60);
      };
      const findCellMagnifierNow = async () => {
        if (!mayHaveLookup) return null;
        const found = await find({
          ...formScope,
          controlType: "Button",
          maxResults: 400,
          maxNodes: 8000,
          includeOffscreen: false,
        }).catch(() => null);
        return findCellMagnifier(found?.items ?? [], cell.rect);
      };
      // 在候选窗里找「这一行就是这次打的字」：金蝶的基础资料选择窗把每格画成
      // `Row r, Column c: <值>`，所以直接按名字里的文本匹配，拿它的中心点去双击。
      const pickPopupRow = async (popupTarget, wanted) => {
        const needle = String(wanted || "").trim().toLowerCase();
        if (!needle) return null;
        const found = await find({ ...popupTarget, query: "Row ", maxResults: 40, treeTimeoutMs: 2500 }).catch(() => null);
        const rows = (found?.items ?? []).filter((it) => it.rect && Number(it.rect.w) > 0 && it.center);
        const hit = rows.find((it) => String(it.name || "").toLowerCase().includes(needle));
        return hit ? { name: hit.name, center: hit.center } : null;
      };
      const settleMs = clampInt(params.settleMs ?? 1200, 200, 8000, 1200);
      // 只有**基础资料列**才会弹候选窗。数字/文本列的格子里常驻的是 KDPopupCalcEdit / KDPopupEdit，
      // 它们不会弹窗，干等满 settleMs 纯属白等（2026-11-23 用户实测抱怨「中间等的时间太长」，
      // 每个数字格白等 1.2 s）。认得出是这两种就只留 250 ms 给「万一」，认不出照旧等满。
      const hitClass = String(here?.className ?? "");
      const waitPopupMs = /KDPopupCalcEdit|KDPopupEdit/i.test(hitClass) ? Math.min(250, settleMs) : settleMs;
      let popup = null;
      let firstPopup = null;
      let firstPopupAt = 0;
      let magnifier = null;
      const settleDeadline = Date.now() + waitPopupMs;
      while (Date.now() < settleDeadline) {
        await sleepMs(120);
        const fresh = await freshWindows();
        const list = fresh.find(isListWindow);
        if (list) { popup = list; break; }
        if (fresh.length > 0) {
          if (!firstPopup) { firstPopup = fresh[0]; firstPopupAt = Date.now(); }
          // 金蝶的列表窗常先以「(无标题)」出现，再改名成「物料列表 / 客户列表」。
          // 给它 600 ms 改好名；等不到就按原来的候选窗处理，不把无名窗误当列表。
          if (Date.now() - firstPopupAt >= 600) { popup = firstPopup; break; }
        }
        if (!firstPopup && mayHaveLookup) {
          magnifier = await findCellMagnifierNow();
          if (magnifier) break;
        }
      }
      if (!popup) popup = firstPopup;
      if (!popup && magnifier) {
        trace.push(`格内放大镜（${String(magnifier.name ?? "").trim() || "无名"}）@${magnifier.center.x},${magnifier.center.y}`);
        let clicked;
        try {
          clicked = await click({ id: magnifier.id, activate: false, verify: false });
        } catch (err) {
          return {
            ok: false,
            error: err?.code ?? "CLICK_FAILED",
            ...base,
            trace,
            detail: `格内放大镜点了没反应：${err?.message ?? String(err)}`,
          };
        }
        if (clicked?.ok === false) {
          return {
            ok: false,
            error: clicked.error ?? "CLICK_FAILED",
            ...base,
            trace,
            detail: `格内放大镜点了没反应：${clicked.detail ?? clicked.error ?? "点击失败"}`,
          };
        }
        const listDeadline = Date.now() + clampInt(params.listWaitMs ?? 4000, 500, 15000, 4000);
        while (Date.now() < listDeadline) {
          await sleepMs(150);
          popup = (await freshWindows()).find(isListWindow) ?? null;
          if (popup) break;
        }
        if (!popup) {
          return {
            ok: false,
            error: "GRID_PICK_FAILED",
            ...base,
            trace,
            detail: `点了格内放大镜，但 ${clampInt(params.listWaitMs ?? 4000, 500, 15000, 4000)}ms 内没等到标题含「列表」的窗口；没有选到任何值`,
          };
        }
      }
      trace.push(popup
        ? `候选窗「${String(popup.name ?? popup.title ?? "").trim() || "(无标题)"}」`
        : (mayHaveLookup ? "没有候选窗（回车提交）" : "没有候选窗（Tab 提交）"));
      let viaLookup = false;
      let viaPick = false;
      let viaF7 = false;
      let pickedInfo = null;
      if (popup) {
        const popupTarget = { nativeWindowHandle: Number(popup.nativeWindowHandle), processId: Number(popup.processId) };
        if (isListWindow(popup)) {
          await activate(popupTarget).catch(() => null);
          await sleepMs(100);
          const picked = await pick({
            nativeWindowHandle: Number(popup.nativeWindowHandle),
            processId: Number(popup.processId),
            text,
            ...(typeof params.returnText === "string" ? { returnText: params.returnText } : {}),
            waitMs: 4000,
          });
          if (!picked?.ok) {
            return {
              ok: false,
              error: "GRID_PICK_FAILED",
              ...base,
              trace,
              detail: `「${String(popup.name ?? popup.title ?? "").trim() || "候选窗"}」已打开，但 pick 没把「${text}」带回：${picked?.error ?? "UNKNOWN"}${picked?.detail ? ` —— ${picked.detail}` : ""}`,
            };
          }
          trace.push(`pick 选了第 ${picked.row} 行「${picked.matched}」${picked.filtered ? "（过滤后）" : ""}，列表已关闭`);
          pickedInfo = {
            row: picked.row,
            matched: picked.matched,
            filtered: picked.filtered,
            filterMethod: picked.filterMethod ?? null,
            checked: picked.checked,
            returnText: picked.returnText ?? null,
            closed: picked.closed,
            note: picked.note ?? null,
          };
          viaLookup = true;
          viaPick = true;
        } else {
          // 无标题的「快捷候选窗」（基础资料列一打字就弹）：键盘焦点仍在表单那一格的编辑框里。
          // 先在候选窗里找「行里就写着这次打的字」的那一格双击；找不到就**把回车发给主窗** ——
          // 真机 2026-12-23 r13：回车发给主窗能把 TEST01 提交并回填名称；而把焦点挪到候选窗
          // （activate / 给它发键）反而可能丢焦点，点到别处时更会把默认高亮行带回表单。
          const picked = await pickPopupRow(popupTarget, text);
          if (picked) {
            trace.push(`候选窗里选「${picked.name}」`);
            await click({ x: picked.center.x, y: picked.center.y, clickCount: 2, verify: false, ...popupTarget })
              .catch(() => click({ x: picked.center.x, y: picked.center.y, clickCount: 2, verify: false }).catch(() => null));
          } else {
            await key({ keys: ["enter"], ...target });
          }
        }
      } else {
        if (mayHaveLookup) {
          // 用户路径 A（2026-12-23 r13 真机）：基础资料列打完字直接回车就把编码提交并回填名称。
          await key({ keys: ["enter"], ...target });
        } else {
          // 普通文本/数字列照旧 Tab 提交
          await key({ keys: ["tab"], ...target });
        }
      }

      // 4) 读回轮询：提交后系统还要回填名称/单位/单价（真机 0.3–1.5 s）。
      // 2026-12-22 真机：候选窗已经点「返回数据」并关窗，表单却还短暂显示旧值（3R01AM）——
      // 只读到「非空」就收，会把还没回填的旧值当成最终结果（GRID_VALUE_MISMATCH）。所以只有读到
      // 目标值（replaced）才收；空值 / 旧值 / 其它值都继续轮询到 readbackMs，再走下面的兜底。
      const readbackMs = clampInt(params.readbackMs ?? 2000, 300, 15000, 2000);
      let after = "";
      let verdict = "empty";
      const readDeadline = Date.now() + readbackMs;
      for (;;) {
        after = await afterOf();
        verdict = judgeGridValue(after, text);
        if (verdict === "replaced" || Date.now() >= readDeadline) break;
        await sleepMs(200);
      }
      if (verdict === "empty") {
        // 兜底：值还在编辑框里没提交（Tab 被打断、候选窗自己关了）→ 再按一次 Enter 并再等一会儿
        await key({ keys: ["enter"], ...target });
        for (let i = 0; i < 8; i += 1) {
          await sleepMs(200);
          after = await afterOf();
          verdict = judgeGridValue(after, text);
          if (verdict !== "empty") break;
        }
      }
      const viaPopup = Boolean(popup);

      // 4) 直接打字没成，而这一列是基础资料（物料编码/供应商/组织这种）：走 F7 放大镜 ——
      //    点进去、F7 弹选择窗、在搜索框里打编码回车。
      //    **默认不开，要调用方明确 lookup:true 才试**（2026-11-20 15:3x 真机实测的口径）：
      //    采购申请单-新增的明细里，直接打字 + Tab 之后按 F7 没有任何窗弹出来（桌面顶层窗口数不变），
      //    白花十来秒还可能把焦点留在别的格子上；等哪天真机把 F7 这条路验通了再改默认。
      if (verdict !== "replaced" && params.lookup === true) {
        const beforeHwnds = new Set(((await listTopWindows().catch(() => [])) ?? []).map((w) => Number(w.nativeWindowHandle)));
        await click({ id: cell.id, activate: false, verify: false });
        await sleepMs(100);
        await key({ keys: ["f7"], ...target });
        let popup = null;
        for (let i = 0; i < 10 && !popup; i += 1) {
          await sleepMs(250);
          const windows = (await listTopWindows().catch(() => [])) ?? [];
          popup = windows.find((w) => Number(w.nativeWindowHandle) > 0
            && !beforeHwnds.has(Number(w.nativeWindowHandle))
            && Number(w.processId) === Number(target.processId ?? w.processId)) ?? null;
        }
        if (popup) {
          const popupTarget = { nativeWindowHandle: Number(popup.nativeWindowHandle), processId: Number(popup.processId) };
          await sleepMs(200);
          await type({ text, clear: true, method: "sendinput", ...popupTarget });
          await sleepMs(150);
          await key({ keys: ["enter"], ...popupTarget });
          await sleepMs(450);
          after = await afterOf();
          verdict = judgeGridValue(after, text);
          viaLookup = true;
          viaF7 = true;
        }
      }

      trace.push(`读回「${after}」`);
      const freshCells = await readRow(rowNumber, false, formScope);
      const out = {
        ok: verdict === "replaced",
        ...base,
        trace: trace.slice(-14),
        after,
        verdict,
        viaLookup,
        viaPopup,
        viaPick,
        viaF7,
        ...(pickedInfo ? { pick: pickedInfo } : {}),
        columns: describeColumns(headers),
        rowSummary: summarizeRow(freshCells.length > 0 ? freshCells : cells),
        ms: Date.now() - started,
      };
      if (verdict !== "replaced") {
        out.error = "GRID_VALUE_MISMATCH";
        const popupHow = viaPick
          ? "、列表也走了 pick 并点了返回"
          : popup ? "、候选窗也弹了并选了第一条" : "（没等到候选窗）";
        out.detail = verdict === "empty"
          ? `${rowLabel}「${out.column}」进了编辑态、字也打了${popupHow}，但读回仍是空的${viaF7 ? "（F7 选择窗也没填上）" : ""}：先用 see 看一眼这一格现在是不是「编辑态还亮着光标」（值没提交）—— 还亮着就 act key ["enter"] 再 grid；也可能是这一格只读 / 被必录校验挡住 / 编码在基础资料里不存在（这时候选窗第一条是「过滤条件」之类，Enter 选到的是空项）`
          : verdict === "appended"
            ? `${rowLabel}「${out.column}」旧值没清掉就叠上去了：读回「${after}」，要的是「${requestedText}」—— 再 grid 一次（clear 默认就清）或先手动清空这一格`
            : `${rowLabel}「${out.column}」读回的是「${after}」，不是要写的「${requestedText}」—— 有可能写进隔壁列了，先用 find query:"Row ${rowNumber - 1}" 看一眼`;
        out.note = out.rowSummary;
      }
      return out;
    } catch (err) {
      return failOf(err);
    }
  }

  // ============================================================ pick

  /**
   * 在候选窗（客户/物料/销售员列表）里选中一行并点「返回数据」。
   *
   * 这取代了「双击候选行」的旧口径：金蝶列表窗口的双击经常撞前台锁，物料行还必须先勾选
   * （UIA 的 Toggle 写不进去，只能真实坐标点复选框）。一行只做一次选择：
   *   找到行 → 需要时用快捷过滤 + 蓝放大镜 → 勾选/点行 → 点返回文字 → 确认列表关闭。
   * 任何一步没有把握就停手报出来，不会去点「返回」把错行带回表单。
   */
  async function pickWindow(params, deadline) {
    // 只给 pid 是「在这家客户端里找候选窗」，不是把主表单钉成目标。
    // 2026-12-22 真机：客户候选窗是无标题 760×523 小窗，按 pid 被当成显式指定后
    // 又被「标题含列表」过滤掉，最后回退成主表单，报出主表单上的「保存」按钮。
    const pinned = Boolean(params.windowId) || Number(params.nativeWindowHandle) > 0
      || Boolean(params.windowTitle);
    const rawWindowId = String(params.windowId ?? "").trim();
    const wantedHwnd = Number(params.nativeWindowHandle) > 0
      ? Number(params.nativeWindowHandle)
      : (Number(/^uia:hwnd:(\d+)/.exec(rawWindowId)?.[1] ?? 0)
        // 2.28.1：裸数字按 hwnd 认（与 targetArgs / core windowTarget 同一口径）。
        || (/^\d{2,}$/.test(rawWindowId) ? Number(rawWindowId) : 0));
    const wantedPid = Number(params.pid ?? params.processId) || 0;
    for (;;) {
      let windows = [];
      try { windows = await listTopWindows(); } catch { windows = []; }
      let candidates = windows.filter((w) => w && Number(w.nativeWindowHandle) > 0);
      if (pinned) {
        if (wantedHwnd > 0) candidates = candidates.filter((w) => Number(w.nativeWindowHandle) === wantedHwnd);
        if (wantedPid > 0) candidates = candidates.filter((w) => Number(w.processId) === wantedPid);
        if (typeof params.windowTitle === "string" && params.windowTitle.trim()) {
          candidates = candidates.filter((w) => String(w.name ?? w.title ?? "").includes(params.windowTitle.trim()));
        }
      } else {
        const pid = wantedPid || Number(trackedWindow?.processId) || 0;
        const sameProcess = pid > 0 ? candidates.filter((w) => Number(w.processId) === pid) : candidates;
        const largest = [...sameProcess].sort((a, b) => rectArea(b.rect) - rectArea(a.rect))[0] ?? null;
        // 2.28.1（2026-12-23 r2/r8 真机复现）：这里曾经把 trackedWindow 也当「主窗」排除。
        // 但上一步的 find / pick 读的往往**正是列表窗自己**（find 会 rememberTarget），
        // 于是下一次 `pick({pid})` 把在眼前、标题就叫「客户列表」的那扇窗排除掉，
        // 等满 4 s 报 "no lookup list window found" —— 列表窗明明开着（r8 01:11:51 原样复现）。
        // 只排除同进程面积最大的那扇（主表单）；列表窗靠下面的名字 / 尺寸判据自己通过。
        const mainHwnds = new Set();
        if (largest) mainHwnds.add(Number(largest.nativeWindowHandle));
        const mainArea = largest ? rectArea(largest.rect) : 0;
        candidates = sameProcess.filter((w) => {
          const name = String(w.name ?? w.title ?? "");
          if (mainHwnds.has(Number(w.nativeWindowHandle))) return false;
          if (Number(w.rect?.w ?? 0) < 300 || Number(w.rect?.h ?? 0) < 200) return false;
          if (/列表/.test(name)) return true;
          // 无标题（或 UIA 报「(无标题)」）的同进程小窗是金蝶的快捷选择/下拉候选窗。
          if (name.trim() === "" || name.trim() === "(无标题)") {
            return mainArea === 0 || rectArea(w.rect) < mainArea * 0.6;
          }
          return false;
        });
      }
      // 显式窗口也优先等它变成真正的列表（刚打开时会短暂是空标题）。
      if (candidates.length > 0) {
        const listWindow = candidates.find((w) => /列表/.test(String(w.name ?? w.title ?? "")))
          ?? [...candidates].sort((a, b) => rectArea(b.rect) - rectArea(a.rect))[0];
        return { window: listWindow, explicit: pinned };
      }
      if (Date.now() >= deadline) return null;
      await sleep(120);
    }
  }

  function pickRowOf(items) {
    const groups = new Map();
    for (const item of items ?? []) {
      const parsed = parseCellName(item?.name);
      if (!parsed) continue;
      if (!groups.has(parsed.row)) groups.set(parsed.row, []);
      const cells = groups.get(parsed.row);
      if (!cells.some((cell) => cell.cell.column === parsed.column)) {
        cells.push({ ...item, cell: parsed });
      }
    }
    return [...groups.entries()]
      .map(([row, cells]) => ({
        row,
        cells: cells.sort((a, b) => a.cell.column - b.cell.column),
      }))
      .sort((a, b) => a.row - b.row);
  }

  async function pickRowsOf(window) {
    const found = await find({
      query: "Row ",
      maxResults: 400,
      windowId: window.id,
      pid: window.processId,
      includeOffscreen: false,
    });
    if (found?.error) return { error: found.error, detail: found.detail ?? "", groups: [] };
    return { groups: pickRowOf(found?.items ?? []), truncated: found?.truncated === true };
  }

  function pickMatch(groups, text) {
    const norm = (value) => String(value ?? "").replace(/\s+/g, "").toLowerCase();
    const wanted = norm(text);
    let best = null;
    for (const group of groups) {
      for (const cell of group.cells) {
        const value = norm(cell.cell.value);
        if (!value || !value.includes(wanted)) continue;
        const isBool = /^(true|false)$/i.test(String(cell.cell.value).trim());
        if (isBool && wanted !== "true" && wanted !== "false") continue;
        const score = { exact: value === wanted ? 1 : 0, length: value.length, row: group.row };
        if (!best || score.exact > best.score.exact
          || (score.exact === best.score.exact && score.length < best.score.length)
          || (score.exact === best.score.exact && score.length === best.score.length && score.row < best.score.row)) {
          best = { group, cell, score };
        }
      }
    }
    return best;
  }

  function pickWaitMatch(ms, window, text, stopOnRows = false) {
    const deadline = Date.now() + Math.max(0, ms);
    return (async () => {
      let last = { groups: [] };
      for (;;) {
        last = await pickRowsOf(window);
        if (last.error) return last;
        const match = pickMatch(last.groups, text);
        if (match) return { ...last, match };
        // 行已经出来了但不匹配，说明要过滤；别把整段等待耗在「等匹配」上。
        if (stopOnRows && last.groups.length > 0) return last;
        if (Date.now() >= deadline) return last;
        await sleep(150);
      }
    })();
  }

  function pickAvailable(groups) {
    return groups.slice(0, 20).map((group) => ({
      row: group.row + 1,
      values: group.cells.map((cell) => String(cell.cell.value ?? "").trim()).filter(Boolean).slice(0, 8),
    }));
  }

  async function pickFilterEdit(window) {
    const found = await find({ controlType: "Edit", maxResults: 40, windowId: window.id, pid: window.processId });
    const items = (found?.items ?? []).filter((item) => Number(item.rect?.w ?? 0) >= 40
      && Number(item.rect?.h ?? 0) >= 12);
    const buttonFound = await find({ controlType: "Button", maxResults: 120, windowId: window.id, pid: window.processId });
    const buttons = buttonFound?.items ?? [];
    const pool = items.filter((item) => {
      if (Number(item.rect?.w ?? 0) < 80) return false;
      const rowLimit = Math.max(28, Number(item.rect?.h ?? 0));
      // 表头下的列过滤行旁边是具名「查询」按钮（真机物料列表：ButtonEdit 597,509 / 查询 815,509）。
      // 那不是快捷过滤框；往里打字再按 Enter 会选走默认行。
      const columnFilter = buttons.some((b) => {
        const name = String(b.name ?? "").trim();
        const r = b.rect;
        return /查询|搜索|过滤|查找/.test(name) && r
          && Math.abs(b.center.y - item.center.y) <= rowLimit
          && b.center.x > item.center.x;
      });
      return !columnFilter;
    });
    const ranked = pool.map((item) => ({
      item,
      hasButton: pickFilterButtonsFor(buttons, item).length > 0,
      named: /过滤|搜索|查询|查找|filter|search/i.test(String(item.name ?? "")),
    }));
    const usable = ranked.filter((entry) => entry.hasButton);
    usable.sort((a, b) => Number(b.hasButton) - Number(a.hasButton)
      || a.item.rect.y - b.item.rect.y
      || b.item.rect.w - a.item.rect.w
      || Number(b.named) - Number(a.named));
    return usable[0]?.item ?? null;
  }

  // 2026-12-22 真机：UIA 报的快捷过滤框是 1047..1357，蓝放大镜在 1254（框内），
  // 右侧还有 1304 的齿轮和 1432 的 24px 按钮。旧代码只认「在 edit 右边界右侧 4–80px」的按钮，
  // 于是把真正的放大镜排除了。改用同一行、匿名、20–72px、离 edit 中心最近的按钮。
  function pickFilterButtonsFor(buttons, edit) {
    const rowLimit = Math.max(28, Number(edit.rect?.h ?? 0));
    return (buttons ?? []).filter((item) => {
      const name = String(item.name ?? "").trim();
      if (/查询|搜索|过滤|查找|确定|返回|保存/i.test(name)) return false;
      const r = item.rect;
      return r && r.w >= 20 && r.w <= 72 && r.h >= 20 && r.h <= 72
        && Math.abs(item.center.y - edit.center.y) <= rowLimit;
    }).sort((a, b) => Math.abs(a.center.x - edit.center.x) - Math.abs(b.center.x - edit.center.x)
      || Math.abs(a.center.y - edit.center.y) - Math.abs(b.center.y - edit.center.y));
  }

  async function pickFilterButton(window, edit) {
    const found = await find({ controlType: "Button", maxResults: 120, windowId: window.id, pid: window.processId });
    return pickFilterButtonsFor(found?.items ?? [], edit)[0] ?? null;
  }

  // 物料列表真机（2026-12-22）：快捷过滤输入框不在 UIA 树里，但放大镜与齿轮是无名 42×42 按钮，
  // 放大镜在左、齿轮在右，输入框在放大镜左侧约 314px 宽。以放大镜为锚点，点它左边 140px 落进输入框。
  function pickQuickFilterPair(buttons) {
    const anonymous = (buttons ?? []).filter((item) => {
      const name = String(item.name ?? "").trim();
      const r = item.rect;
      return !name && r && r.w >= 28 && r.w <= 64 && r.h >= 28 && r.h <= 64;
    });
    const pairs = [];
    for (const a of anonymous) {
      for (const b of anonymous) {
        if (a === b) continue;
        const dx = b.center.x - a.center.x;
        const dy = Math.abs(b.center.y - a.center.y);
        if (dx < 18 || dx > 80 || dy > 12) continue;
        pairs.push({ a, b });
      }
    }
    pairs.sort((p, q) => p.a.center.y - q.a.center.y || p.a.center.x - q.a.center.x);
    const pair = pairs[0];
    if (!pair) return null;
    return {
      button: pair.a,
      // 真机物料列表：放大镜在 1233，输入框 907..1221；放大镜左 140px（约 1093）稳落在输入框中部。
      anchor: { x: pair.a.rect.x - 140, y: pair.a.center.y },
    };
  }

  async function pickQuickFilter(window) {
    const found = await find({ controlType: "Button", maxResults: 120, windowId: window.id, pid: window.processId });
    return pickQuickFilterPair(found?.items ?? []);
  }

  async function pickClickAt(window, x, y) {
    const result = await click({
      x: Math.round(x),
      y: Math.round(y),
      dispatch: "foreground",
      windowId: window.id,
      pid: window.processId,
      verify: false,
    });
    if (result?.ok === false) {
      throw new EngineError(result.error ?? "ACTION_FAILED", result.detail ?? result.error ?? "pick click failed");
    }
    return result;
  }

  function pickWindowUntitled(window) {
    const name = String(window?.name ?? window?.title ?? "").trim();
    return name === "" || name === "(无标题)";
  }

  /**
   * 候选窗打开后，表单字段通常还握着键盘焦点（真机客户字段 KDPopupBaseEdit 就没有
   * nativeWindowHandle）。它不是候选窗里的控件 —— 记下它和它所属的主窗，后面确认时
   * Enter 必须发给主窗，最后也必须从这个字段读回值。
   */
  async function pickFocusedField(listWindow) {
    try {
      const focused = await focusedInfo({ processId: Number(listWindow?.processId) || 0 });
      let element = focused?.element;
      if (!element) return null;
      const type = String(element.controlType ?? "");
      const hasValue = Array.isArray(element.patterns) && element.patterns.includes("Value");
      if (!hasValue && !/^(Edit|ComboBox|TextBox)$/i.test(type)) return null;
      let full;
      try {
        full = await describeElement(element.id);
      } catch {
        // focused_info 只报焦点控件，不一定把它的 id 登记进后端的观测仓库（2026-12-22
        // 真机 KDPopupBaseEdit 的 PART_Editor 就是 stale）。在该点重新问一次 element_info，
        // 既登记了控件，也确认这个点还属于表单而不是候选窗。
        const at = await elementAt({ x: element.center.x, y: element.center.y });
        if (!at?.element) return null;
        element = at.element;
        full = await describeElement(element.id);
      }
      const owner = await resolveElementWindow(element);
      if (Number(owner.nativeWindowHandle) === Number(listWindow.nativeWindowHandle)) return null;
      if (Number(listWindow.processId) > 0 && Number(owner.processId) !== Number(listWindow.processId)) return null;
      return {
        id: element.id,
        name: String(full.name ?? element.name ?? ""),
        controlType: String(full.controlType ?? type),
        before: String(full.value ?? ""),
        owner,
      };
    } catch {
      return null;
    }
  }

  async function pickAwaitField(field, rowValues, ms) {
    const deadline = Date.now() + Math.max(0, ms);
    const wanted = rowValues.map((value) => String(value ?? "").trim()).filter(Boolean);
    let value = "";
    for (;;) {
      try {
        const read = await elementValue(field.id);
        value = String(read?.value ?? "");
      } catch {
        value = "";
      }
      if (value.trim() && (wanted.length === 0
        || wanted.some((item) => value === item || value.includes(item) || item.includes(value)))) {
        return value;
      }
      if (Date.now() >= deadline) return value;
      await sleep(150);
    }
  }

  async function pickCheckboxRow(window, match) {
    const found = await find({ controlType: "CheckBox", maxResults: 100, windowId: window.id, pid: window.processId });
    const boxes = found?.items ?? [];
    const rowTop = Math.min(...match.group.cells.map((cell) => cell.rect.y));
    const rowBottom = Math.max(...match.group.cells.map((cell) => cell.rect.y + cell.rect.h));
    const box = boxes
      .map((item) => ({ item, d: Math.abs(item.center.y - (rowTop + rowBottom) / 2) }))
      .filter(({ item }) => item.center.y >= rowTop - 12 && item.center.y <= rowBottom + 12)
      .sort((a, b) => a.d - b.d)[0]?.item;
    const column0 = match.group.cells.find((cell) => cell.cell.column === 0);
    if (box) {
      return {
        point: {
          x: box.rect.x - Math.round(box.rect.w * 0.25),
          y: box.rect.y + Math.round(box.rect.h * 0.25),
        },
        alt: { x: box.rect.x + 2, y: box.rect.y + 2 },
        box,
      };
    }
    if (column0) {
      return {
        point: {
          x: column0.rect.x + Math.round(column0.rect.w * 0.15),
          y: column0.center.y,
        },
        alt: { x: column0.rect.x + 2, y: column0.center.y },
        box: null,
      };
    }
    return null;
  }

  async function pickChecked(window, row) {
    const rows = await pickRowsOf(window);
    const group = rows.groups.find((item) => item.row === row);
    const column0 = group?.cells.find((cell) => cell.cell.column === 0);
    return /^true$/i.test(String(column0?.cell.value ?? "").trim());
  }

  async function pickReturnItem(window, returnText, excludeIds = new Set()) {
    const found = await find({ query: returnText, maxResults: 40, windowId: window.id, pid: window.processId });
    const items = (found?.items ?? []).filter((item) => String(item.name ?? "").includes(returnText)
      && !excludeIds.has(item.id));
    items.sort((a, b) => {
      const interactive = (item) => /button|menuitem|hyperlink/i.test(String(item.controlType ?? "")) ? 0 : 1;
      return interactive(a) - interactive(b);
    });
    return items[0] ?? null;
  }

  function pickReturnPoint(item) {
    return {
      x: item.rect.x + Math.min(30, Math.max(4, Math.round(item.rect.w * 0.25))),
      y: item.rect.y + Math.round(item.rect.h / 2),
    };
  }

  function pickWindowOpen(windows, window) {
    return (windows ?? []).some((w) => Number(w.nativeWindowHandle) === Number(window.nativeWindowHandle));
  }

  async function pickListClosed(window, ms) {
    const deadline = Date.now() + Math.max(0, ms);
    for (;;) {
      const windows = (await listTopWindows().catch(() => [])) ?? [];
      if (!pickWindowOpen(windows, window)) return true;
      if (Date.now() >= deadline) return false;
      await sleep(120);
    }
  }

  async function pickClickReturn(window, returnText, owner) {
    const excludeIds = new Set();
    const before = (await listTopWindows().catch(() => [])) ?? [];
    const beforeHwnds = new Set(before.map((w) => Number(w.nativeWindowHandle)));
    let item = await pickReturnItem(window, returnText, excludeIds);
    if (!item) {
      await sleep(180);
      item = await pickReturnItem(window, returnText, excludeIds);
    }
    if (!item) {
      const available = await find({ query: "", maxResults: 250, windowId: window.id, pid: window.processId });
      const hint = (available?.items ?? []).map((x) => String(x.name ?? "")).filter((name) => /返回|确定|选择|保存/.test(name)).slice(0, 8);
      // 2026-12-22 真机：客户快捷候选窗是无标题小窗，没有「返回数据」按钮；
      // 人工路径是选中行后按 Enter 确认。只有确实看不到任何具名确认控件时才这样收尾。
      if (hint.length === 0) {
        // 向候选窗自己按 Enter 只会把窗关掉、表单字段变空（真机已复现的假成功）。
        // 真机正确路径是把 Enter 发给表单主窗。主窗认不出来时宁可失败，也不猜。
        if (!owner || Number(owner.nativeWindowHandle) === Number(window.nativeWindowHandle)
          || (Number(window.processId) > 0 && Number(owner.processId) !== Number(window.processId))) {
          throw new EngineError(
            "ACTION_FAILED",
            "pick found no return control and could not identify the form window that owns the focused field; refusing to press Enter in the lookup list",
          );
        }
        await key({ keys: ["enter"], windowId: owner.id, pid: owner.processId, dispatch: "foreground" });
        await sleep(180);
        if (await pickListClosed(window, 900)) return { method: "enter", owner };
        throw new EngineError(
          "ACTION_FAILED",
          `pick pressed Enter in the form window (hwnd ${owner.nativeWindowHandle}) but the lookup window is still open; no value was returned to the form`,
        );
      }
      throw new EngineError(
        "NOT_FOUND",
        `pick could not find the return control '${returnText}' in the list window${hint.length ? ` (saw: ${hint.join(", ")})` : ""}; nothing was returned`,
      );
    }
    excludeIds.add(item.id);
    await pickClickAt(window, pickReturnPoint(item).x, pickReturnPoint(item).y);
    await sleep(180);
    if (await pickListClosed(window, 700)) return { method: "return" };

    // 销售员这类「返回」是带下拉的 MenuItem：第一次点只展开一个小菜单。
    // 只点刚出现的新窗口/新菜单项，绝不回头再点一次原按钮。
    const after = (await listTopWindows().catch(() => [])) ?? [];
    const freshWindows = after.filter((w) => !beforeHwnds.has(Number(w.nativeWindowHandle))
      && Number(w.processId) === Number(window.processId)
      && Number(w.nativeWindowHandle) !== Number(window.nativeWindowHandle));
    const targets = [...freshWindows, window];
    for (const target of targets) {
      const next = await pickReturnItem(target, returnText, excludeIds);
      if (!next) continue;
      excludeIds.add(next.id);
      const point = pickReturnPoint(next);
      await pickClickAt(target, point.x, point.y);
      await sleep(220);
      if (await pickListClosed(window, 900)) return { method: "return" };
    }
    throw new EngineError(
      "ACTION_FAILED",
      "pick clicked the return control but the lookup list is still open; no value was returned to the form",
    );
  }

  async function pick(params = {}) {
    try {
      const text = String(params.text ?? "").trim();
      if (!text) throw new EngineError("BAD_ARGS", "pick needs a non-empty string 'text'");
      const returnText = String(params.returnText ?? "返回数据").trim() || "返回数据";
      const waitMs = clampInt(params.waitMs ?? 4000, 1, 15000, 4000);
      const deadline = Date.now() + waitMs;
      const foundWindow = await pickWindow(params, deadline);
      if (!foundWindow) {
        let seen = [];
        try { seen = (await listTopWindows()) ?? []; } catch { seen = []; }
        const pidWanted = Number(params.pid ?? params.processId)
          || Number(/^uia:hwnd:\d+:pid:(\d+)$/.exec(String(params.windowId ?? "").trim())?.[1] ?? 0);
        const seenRows = seen
          .filter((w) => !(pidWanted > 0) || Number(w.processId) === pidWanted)
          .slice(0, 8)
          .map((w) => `'${String(w.name ?? w.title ?? "(无标题)")}' hwnd ${w.nativeWindowHandle}`);
        const pinHint = String(params.windowId ?? "").trim()
          ? `windowId=${params.windowId}`
          : "pass windowId/pid to pin it";
        throw new EngineError(
          "NOT_FOUND",
          `no lookup list window found within ${waitMs}ms (looked for a same-process window titled …列表; ${pinHint})`
            + (seenRows.length ? `; visible windows${pidWanted > 0 ? ` of pid ${pidWanted}` : ""}: ${seenRows.join(", ")}` : ""),
        );
      }
      const window = foundWindow.window;

      // 真机列表窗打开后行是异步加载的：实测 700ms 还没出来，再等一会儿才有。
      // 行一旦出现（哪怕不匹配）就立刻转入过滤，不为等待匹配白耗时间。
      let read = await pickWaitMatch(Math.min(1800, Math.max(0, deadline - Date.now())), window, text, true);
      if (read.error) throw new EngineError(read.error, read.detail || read.error);
      if (!read.match && read.groups.length === 0) {
        // 2.28.1（2026-12-23 r8 真机）：列表窗已经出现在窗口列表里，但 UIA 子树还没建好 ——
        // 行一条都读不到、过滤框也读不到，于是 3 s 就报「has no visible filter」，而 4 s 后截图里
        // 行和过滤框都在。行/过滤框**完全为空**时再给一段宽限，别把「还没加载出来」当「没有过滤框」。
        read = await pickWaitMatch(2500, window, text, true);
        if (read.error) throw new EngineError(read.error, read.detail || read.error);
      }
      let filtered = false;
      let filterMethod = null;
      if (!read.match) {
        const edit = await pickFilterEdit(window);
        if (edit) {
          const button = await pickFilterButton(window, edit);
          if (!button) {
            throw new EngineError("NOT_FOUND", `pick did not find '${text}' and the filter edit has no magnifier button`);
          }
          // 先打字再点放大镜：不要用 Enter 应用过滤。真机上 Enter 在焦点不对时会把列表关闭，
          // 并把默认第 0 行（3R01AM）带回表单——即使 pick 随后报告 NOT_FOUND，表单也已经被改脏
          // （2026-12-22 复现）。只有放大镜/查询按钮才是可靠的「应用过滤」。
          await type({ id: edit.id, text, clear: true, method: "auto", verify: false });
          await pickClickAt(window, button.center.x, button.center.y);
          filtered = true;
          filterMethod = "button";
          read = await pickWaitMatch(1800, window, text);
          if (read.error) throw new EngineError(read.error, read.detail || read.error);
        } else {
          const quick = await pickQuickFilter(window);
          if (!quick) {
            throw new EngineError("NOT_FOUND", `pick did not find '${text}' and this list window has no visible filter`);
          }
          // 快捷过滤输入框可能完全不在 UIA 树里（真机物料列表）；从放大镜左侧点进输入框，
          // 窗口级打字，再点放大镜应用。仍绝不按 Enter——候选窗的 Enter 可能是「确认默认行」。
          await pickClickAt(window, quick.anchor.x, quick.anchor.y);
          await sleep(120);
          await type({
            text,
            clear: true,
            method: "auto",
            verify: false,
            nativeWindowHandle: window.nativeWindowHandle,
            processId: window.processId,
          });
          await sleep(120);
          await pickClickAt(window, quick.button.center.x, quick.button.center.y);
          filtered = true;
          filterMethod = "magnifier";
          read = await pickWaitMatch(1800, window, text);
          if (read.error) throw new EngineError(read.error, read.detail || read.error);
        }
      }
      if (!read.match) {
        throw new EngineError(
          "NOT_FOUND",
          `pick did not find '${text}' in the list window after filtering; available rows: ${JSON.stringify(pickAvailable(read.groups))}`,
        );
      }

      const match = read.match;
      const matched = String(match.cell.cell.value ?? "").trim();
      const untitled = pickWindowUntitled(window);
      const formField = await pickFocusedField(window);
      if (untitled && !formField) {
        throw new EngineError(
          "ACTION_FAILED",
          `pick matched '${text}' in an untitled lookup window, but could not read a focused form field in another window of process ${window.processId}; refusing to confirm without a field read-back`,
        );
      }
      const isCheckboxRow = match.group.cells.some((cell) => cell.cell.column === 0
        && /^(true|false)$/i.test(String(cell.cell.value ?? "").trim()));
      let checked = false;
      let closeMethod = null;
      let closeOwner = null;
      let selection = isCheckboxRow ? "checkbox" : null;
      if (isCheckboxRow) {
        const target = await pickCheckboxRow(window, match);
        if (!target) {
          throw new EngineError("NOT_FOUND", `pick found '${text}' but could not locate the checkbox in that row`);
        }
        await pickClickAt(window, target.point.x, target.point.y);
        checked = await pickChecked(window, match.group.row);
        for (let i = 0; i < 6 && !checked; i += 1) {
          await sleep(150);
          checked = await pickChecked(window, match.group.row);
        }
        if (!checked && target.alt) {
          await pickClickAt(window, target.alt.x, target.alt.y);
          for (let i = 0; i < 6 && !checked; i += 1) {
            await sleep(150);
            checked = await pickChecked(window, match.group.row);
          }
        }
        if (!checked) {
          throw new EngineError(
            "ACTION_FAILED",
            `pick clicked the checkbox for '${text}' but the row still reads False; did not click return`,
          );
        }
      } else {
        let clickCell = match.cell;
        if (/^(true|false)$/i.test(String(clickCell.cell.value ?? "").trim())) {
          clickCell = match.group.cells.find((cell) => String(cell.cell.value ?? "").trim()
            && !/^(true|false)$/i.test(String(cell.cell.value ?? "").trim())) ?? clickCell;
        }
        // 先走元素自己的 UIA 选中（真机单元格返回 background:SelectionItem）。
        // 只有没走成 SelectionItem 时才退回老的前台坐标点击，保住具名列表的旧路径。
        const picked = await click({
          id: clickCell.id,
          windowId: window.id,
          pid: window.processId,
          verify: false,
        });
        if (picked?.ok !== false && /SelectionItem/i.test(String(picked?.method ?? ""))) {
          selection = "SelectionItem";
        } else if (picked?.ok === false && new Set([
          "ELEVATION_REQUIRED", "INPUT_BLOCKED", "USER_TYPING", "BUSY_QUEUED",
          "USER_LOCKED", "SEEACT_STOPPED_BY_USER", "WINDOW_MISMATCH", "WINDOW_UNRESOLVED",
        ]).has(String(picked.error ?? ""))) {
          throw new EngineError(String(picked.error), picked.detail ?? picked.error ?? "pick could not select the row");
        } else {
          await pickClickAt(window, clickCell.center.x, clickCell.center.y);
        }
        await sleep(160);
        if (!(await pickListClosed(window, 500))) {
          const closedBy = await pickClickReturn(window, returnText, formField?.owner);
          closeMethod = closedBy?.method ?? closeMethod;
          closeOwner = closedBy?.owner ?? closeOwner;
        }
      }

      // 勾选行不会自己关窗，必须点「返回数据」。点之前先确认列表还在，避免重复点击。
      if (await pickWindowOpen((await listTopWindows().catch(() => [])) ?? [], window)) {
        const closedBy = await pickClickReturn(window, returnText, formField?.owner);
        closeMethod = closedBy?.method ?? closeMethod;
        closeOwner = closedBy?.owner ?? closeOwner;
      }
      const closed = await pickListClosed(window, 400);
      if (!closed) {
        throw new EngineError(
          "ACTION_FAILED",
          "pick finished its clicks but the lookup list is still open; no value was returned to the form",
        );
      }
      await sleep(300);
      // 无标题候选窗 / 向主窗按 Enter 收尾的路径，不能只看「窗关了」：
      // 必须把这个表单字段读回来，和选中行的各个 cell 值比对。读不到或对不上都是假成功。
      let fieldAfter = null;
      let fieldMatched = false;
      const fieldVerified = Boolean(formField) && (untitled || closeMethod === "enter");
      if (fieldVerified) {
        const rowValues = match.group.cells
          .map((cell) => String(cell.cell.value ?? "").trim())
          .filter(Boolean);
        fieldAfter = await pickAwaitField(formField, rowValues, 1500);
        fieldMatched = Boolean(fieldAfter.trim()) && rowValues.some((value) => fieldAfter === value
          || fieldAfter.includes(value) || value.includes(fieldAfter));
        if (!fieldMatched) {
          throw new EngineError(
            "ACTION_FAILED",
            `pick selected row ${match.group.row + 1} (${matched}) and the lookup window closed, but the form field '${formField.name || formField.id}' reads '${fieldAfter}' instead of the selected row's value (${rowValues.join(" / ") || "none"}); nothing was returned to the form`,
          );
        }
      }
      const fieldEvidence = fieldVerified ? {
        id: formField.id,
        name: formField.name,
        before: formField.before,
        after: fieldAfter,
        ownerHwnd: Number(formField.owner?.nativeWindowHandle) || null,
        matched: fieldMatched,
      } : null;
      const closeAction = closeMethod === "enter"
        ? `confirmed the selection with Enter in the form window${closeOwner ? ` (hwnd ${closeOwner.nativeWindowHandle})` : ""}`
        : closeMethod === "return"
          ? `clicked '${returnText}'`
          : "selected the row";
      const fieldNote = fieldEvidence
        ? `; form field '${formField.name || formField.id}' read back '${fieldEvidence.after}'`
        : "";
      return {
        ok: true,
        matched,
        value: String(match.cell.cell.value ?? ""),
        row: match.group.row + 1,
        rowIndex: match.group.row,
        column: match.cell.cell.column,
        checked: isCheckboxRow ? checked : false,
        filtered,
        filterMethod,
        selection,
        closed,
        window: {
          id: window.id,
          name: String(window.name ?? window.title ?? ""),
          nativeWindowHandle: Number(window.nativeWindowHandle),
          processId: Number(window.processId),
        },
        returnText,
        ...(fieldEvidence ? { formField: fieldEvidence } : {}),
        note: `selected row ${match.group.row + 1} (${matched}) and ${closeAction}; the list window closed${fieldNote}`,
      };
    } catch (err) {
      return failOf(err);
    }
  }

  // ============================================================ key

  async function key(params = {}) {
    try {
      const rawKeys = Array.isArray(params.keys) ? params.keys : typeof params.keys === "string" ? [params.keys] : null;
      if (!rawKeys || rawKeys.length === 0) throw new EngineError("BAD_ARGS", "key needs a non-empty 'keys' array");
      const args = { keys: rawKeys.map((item) => String(item)), dispatch: params.dispatch === "background" ? "background" : "foreground" };

      let note;
      let keyWin = null;
      let keyElement = null;
      if (params.id) {
        const element = await elementById(params.id);
        keyElement = element;
        const win = await resolveElementWindow(element);
        keyWin = win;
        args.nativeWindowHandle = win.nativeWindowHandle;
        args.processId = win.processId;
        note = `keys sent to window ${win.nativeWindowHandle} (processId ${win.processId})`;
      } else {
        const opened = expectedWindow(params);
        keyWin = opened.window;
        if (opened.target) {
          Object.assign(args, opened.target);
          note = `keys sent to ${windowLabel(opened.window)}`;
        } else if (params.anyWindow === true) {
          note = "no window target: the keys go to whatever window is in front";
        } else {
          // 不发到「碰巧在前台」的窗口：那可能是用户的 DSH / 浏览器
          throw new EngineError(
            "BAD_ARGS",
            "key needs an element 'id' or a window target (windowId/pid/windowTitle) — there is no window tracked yet; pass anyWindow:true to send to whatever window is in front",
          );
        }
      }

      if (params.activate === true) args.activate = true;
      withForce(args, params);

      const raw = await invoke("keypress", args, { timeoutMs: Math.max(baseTimeout, 12000) });
      const result = { ok: true, method: String(raw.method ?? "sendinput"), keys: args.keys };
      if (raw.verified === false) result.verified = false;
      const merged = notesOf(note, sideEffectNote(raw), raw.note);
      if (merged) result.note = merged;
      // 提示层：按键没有落点，就框住收键的那个元素/窗口
      const keyLabel = `按键 ${args.keys.join("+")}`;
      if (keyElement?.rect) hintElement(keyElement, keyLabel);
      else if (keyWin?.rect) hintRect(keyWin.rect, keyLabel, undefined, keyWin.nativeWindowHandle, keyWin.processId);
      return result;
    } catch (err) {
      return failOf(err);
    }
  }

  // ============================================================ scroll

  async function scroll(params = {}) {
    try {
      const deltaY = asInt(params.deltaY ?? 0, 0);
      const deltaX = asInt(params.deltaX ?? 0, 0);
      if (deltaY === 0 && deltaX === 0) {
        throw new EngineError("BAD_ARGS", "scroll needs a non-zero deltaY or deltaX");
      }
      const args = { deltaY, deltaX };
      const expected = expectedWindow(params);
      let pointOn = null;
      if (params.id) {
        args.elementId = String(params.id);
      } else if (Number.isFinite(Number(params.x)) && Number.isFinite(Number(params.y))) {
        args.x = Math.round(Number(params.x));
        args.y = Math.round(Number(params.y));
        // 滚轮走指针位置：和坐标点击同一套归属检查（滚错窗口会改到别的程序里）
        pointOn = await pointOwner(args.x, args.y);
        if (pointOn?.processId && expected.window?.processId
          && pointOn.processId !== expected.window.processId && params.allowForeignWindow !== true) {
          throw new EngineError(
            "WINDOW_MISMATCH",
            `the point (${args.x},${args.y}) belongs to another program's window (processId ${pointOn.processId}), not to ${windowLabel(expected.window)}; activate it first or pass allowForeignWindow:true`,
          );
        }
      } else if (!expected.target) {
        throw new EngineError("BAD_ARGS", "scroll needs an element 'id', numeric 'x'/'y', or a window target");
      } else {
        // 只给窗口目标：原生侧只认 elementId 或 x/y（Windows 滚轮投放要一个点），
        // 这里落在窗口中心 —— 比直接 BAD_ARGS 有用（2026-11-12 P3 台架发现：schema 写支持窗口目标，实际拒收）。
        const wantedHwnd = Number(expected.window?.nativeWindowHandle);
        const wantedPid = Number(expected.window?.processId);
        const windows = await listTopWindows();
        const hit = windows.find((win) => (wantedHwnd > 0
          ? win.nativeWindowHandle === wantedHwnd
          : win.processId === wantedPid));
        if (!hit) {
          throw new EngineError(
            "WINDOW_NOT_FOUND",
            `scroll 的窗口目标找不到了（hwnd=${wantedHwnd || "?"} pid=${wantedPid || "?"}）：先 activate 拿到窗口 id，或直接给 id / x,y`,
          );
        }
        args.x = Math.round(hit.rect.x + hit.rect.w / 2);
        args.y = Math.round(hit.rect.y + hit.rect.h / 2);
        pointOn = await pointOwner(args.x, args.y);
      }
      if (expected.target) Object.assign(args, expected.target);
      if (params.activate === true) args.activate = true;
      // 内部/台架用：跳过滚轮，直接走「聚焦 + PageDown/PageUp」那条兜底梯级。
      if (params.pageKeys === true) args.pageKeys = true;

      const raw = await invoke("scroll", withForce(args, params), { timeoutMs: Math.max(baseTimeout, 12000) });
      const result = { ok: true, deltaX, deltaY };
      if (raw.method) result.method = String(raw.method);
      if (Number.isFinite(Number(raw.pages))) result.pages = asInt(raw.pages, 0);
      if (raw.verified === false) result.verified = false;
      if (Number.isFinite(Number(raw.x))) result.point = { x: asInt(raw.x, 0), y: asInt(raw.y, 0) };
      else if (args.x !== undefined) result.point = { x: args.x, y: args.y };
      if (pointOn) result.pointOn = pointOn;
      const merged = notesOf(sideEffectNote(raw), raw.note);
      if (merged) result.note = merged;
      // 提示层：滚轮也没有落点，就框住滚的那个元素/窗口
      const scrollLabel = `滚动 ${deltaY || deltaX}`;
      if (params.id) {
        queueHint(async () => {
          const element = await elementById(params.id);
          if (!element || element.rect.w <= 0) return { ok: false, error: "element has no rect" };
          return markOverlay({ rect: element.rect, point: element.center, label: scrollLabel, frameHwnd: frameHwndFor(element), framePid: framePidFor(element) });
        });
      } else if (result.point) {
        hintRect({ x: result.point.x - 14, y: result.point.y - 14, w: 28, h: 28 }, scrollLabel, result.point, pointOn?.nativeWindowHandle, pointOn?.processId);
      } else if (expected.window?.rect) {
        hintRect(expected.window.rect, scrollLabel, undefined, expected.window.nativeWindowHandle, expected.window.processId);
      }
      return result;
    } catch (err) {
      return failOf(err);
    }
  }

  // ============================================================ drag

  /**
   * 按住 → 沿线移动 → 松开。
   *
   * 为什么要有它（2026-11-10 金蝶 BOS 实测）：UIA 里**没有「拖」**这个模式。自绘界面（BOS 的
   * 项目树 → 表单画布的控件面板、DevExpress 布局器、流程/甘特设计器）只能靠真鼠标轨迹；
   * 而且「先移动到终点再按下」不触发拖拽 —— 必须在按下之后经过若干个中间点，应用才进拖拽态。
   * 轨迹由后端的 `drag` 动作按 `path`（屏幕坐标点数组）发；这里只造轨迹并做归属校验。
   */
  async function drag(params = {}) {
    try {
      const from = { x: Math.round(Number(params.x)), y: Math.round(Number(params.y)) };
      const to = { x: Math.round(Number(params.toX)), y: Math.round(Number(params.toY)) };
      if (![from.x, from.y, to.x, to.y].every((v) => Number.isFinite(v))) {
        throw new EngineError("BAD_ARGS", "drag needs numeric x, y, toX, toY (screen pixels)");
      }
      if (from.x === to.x && from.y === to.y) {
        throw new EngineError("BAD_ARGS", "drag needs a different end point (x,y and toX,toY are the same)");
      }
      const button = BUTTONS.has(params.button) ? params.button : "left";
      const steps = clampInt(params.steps ?? 18, 2, 60, 18);
      const expected = expectedWindow(params);

      // 起终点都必须落在要操作的那个程序上：拖错窗口会在别的程序里改东西（和坐标点击同一套判断）
      const ends = [await pointOwner(from.x, from.y), await pointOwner(to.x, to.y)];
      for (const owner of ends) {
        if (owner?.processId && expected.window?.processId
          && owner.processId !== expected.window.processId && params.allowForeignWindow !== true) {
          throw new EngineError(
            "WINDOW_MISMATCH",
            `a drag end point belongs to another program's window (processId ${owner.processId}, "${owner.name}"), not to ${windowLabel(expected.window)}; activate it first or pass allowForeignWindow:true`,
          );
        }
      }

      const path = [];
      if (params.humanize === true) {
        // 拟人轨迹（2026-12-07 · P2，默认关）：二次贝塞尔 + 缓入缓出采样 —— 控制点垂直偏移 8%–15%，
        // 14–24 个点、间隔不匀；与「直线等距 18 点」的机械感区分开。起终点不变。
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const dist = Math.hypot(dx, dy);
        const offset = dist * (0.08 + Math.random() * 0.07);
        const sign = Math.random() < 0.5 ? -1 : 1;
        const cx = from.x + dx / 2 + (-dy / dist) * offset * sign;
        const cy = from.y + dy / 2 + (dx / dist) * offset * sign;
        const n = Math.min(24, Math.max(14, Math.round(dist / 25)));
        for (let i = 0; i <= n; i += 1) {
          const t = i / n;
          const e = t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
          path.push({
            x: Math.round((1 - e) * (1 - e) * from.x + 2 * (1 - e) * e * cx + e * e * to.x),
            y: Math.round((1 - e) * (1 - e) * from.y + 2 * (1 - e) * e * cy + e * e * to.y),
          });
        }
      } else {
        for (let i = 0; i <= steps; i++) {
          const t = i / steps;
          path.push({ x: Math.round(from.x + (to.x - from.x) * t), y: Math.round(from.y + (to.y - from.y) * t) });
        }
      }
      const args = { path, button };
      if (expected.target) Object.assign(args, expected.target);
      if (params.activate === true) args.activate = true;

      const raw = await invoke("drag", withForce(args, params), { timeoutMs: Math.max(baseTimeout, 20000) });
      // 手势方向（2026-12-02）：只描述「往哪边拖」，不改判据 —— 起点终点照旧由 from/to 说清。
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const result = {
        ok: true,
        from,
        to,
        direction: dragDirection(dx, dy),
        // 中文读法单独给一份：回执文本是给人/模型读的，`dgn1` 不如「往右下斜拖」直接。
        directionText: dragDirectionText(dx, dy),
        points: Number.isFinite(Number(raw.points)) ? Number(raw.points) : path.length,
        button,
      };
      if (raw.homed) result.homed = raw.homed;
      if (raw.verified === false) result.verified = false;
      const merged = notesOf(sideEffectNote(raw), raw.note);
      if (merged) result.note = merged;
      hintRect({ x: Math.min(from.x, to.x) - 6, y: Math.min(from.y, to.y) - 6, w: Math.abs(to.x - from.x) + 12, h: Math.abs(to.y - from.y) + 12 },
        `${dragDirectionText(dx, dy)} ${Math.abs(dx)}×${Math.abs(dy)}（${from.x},${from.y} → ${to.x},${to.y}）`,
        to, expected.window?.nativeWindowHandle, expected.window?.processId);
      return result;
    } catch (err) {
      return failOf(err);
    }
  }

  // ============================================================ wait

  async function wait(params = {}, options = {}) {
    const started = Date.now();
    const timeoutMs = clampInt(params.timeoutMs ?? 5000, 50, 60000, 5000);
    const signal = options?.signal ?? null;
    let listeningAbort = false;
    // 后端 wait_for 不能只靠外层 Promise.race：这里用定向中断让桥立刻拒绝自己的 waiter 并杀掉本次后端，
    // 等实际 invoke 收尾后才返回 CANCELLED（与其他调用共享后端，所以这仍是一次全局中断）。
    const cancelBackendWait = () => {
      try { interrupt("caller-cancelled"); } catch { /* 已停 */ }
    };
    try {
      if (signal?.aborted) return { ok: false, elapsedMs: 0, error: "CANCELLED", cancelled: true };
      // 等窗口出现/消失：事件驱动（后端 WinEvent 一有 SHOW/NAMECHANGE 就复查），
      // 比「整桌枚举轮询」快一个数量级，也不受枚举超时影响。
      const windowTarget = targetArgs(params);
      const wantsWindowWait = params.idle !== true && (params.appear !== undefined
        || typeof params.windowTitleNot === "string"
        || (typeof params.windowTitle === "string" && !params.query && !params.text && !params.id));
      if (wantsWindowWait) {
        if (Object.keys(windowTarget).length === 0) {
          throw new EngineError("BAD_ARGS", "a window wait needs windowTitle, windowId or processId");
        }
        const appear = params.appear !== false;
        const args = { condition: "window", appear, timeoutMs };
        Object.assign(args, windowTarget);
        if (typeof params.windowTitleNot === "string" && params.windowTitleNot.length > 0) {
          args.windowTitleNot = params.windowTitleNot;
        }
        const raw = await invoke("wait_for", args, { timeoutMs: Math.max(baseTimeout, timeoutMs + 6000) });
        const window = raw.window ? toElement(raw.window) : null;
        const ok = raw.timedOut !== true && (appear ? raw.found === true : raw.found !== true);
        if (window) rememberWindow(window);
        const result = {
          ok,
          appear,
          elapsedMs: Number.isFinite(Number(raw.waitedMs)) ? Number(raw.waitedMs) : Date.now() - started,
        };
        if (window) {
          result.window = {
            id: window.id,
            name: window.name ?? "",
            nativeWindowHandle: window.nativeWindowHandle,
            processId: window.processId ?? null,
            rect: window.rect,
          };
        }
        if (Number.isFinite(Number(raw.events))) result.events = Number(raw.events);
        if (!ok) {
          const what = params.windowTitle || params.windowTitleNot || windowTarget.processId || "the window";
          result.error = "TIMEOUT";
          result.note = notesOf(
            appear
              ? `no window matching ${typeof what === "string" ? `"${what}"` : what} appeared within ${Math.round(result.elapsedMs)}ms — check what is in front with see`
              : `${typeof what === "string" ? `"${what}"` : what} was still there after ${Math.round(result.elapsedMs)}ms`,
          );
        }
        return result;
      }

      // 纯睡眠：`wait({ms})`。以前只认 id/query/text/窗口/idle，于是「照工具文档写
      // `{"action":"wait","ms":600}`」（flow 的示例就是这么写的）会直接 BAD_ARGS ——
      // 2026-11-20 同题对比里见行与 DSH 两个身份都踩到（见行 10:56:33 / DSH 10:49:14）。
      // 文档给了的用法就得能用：这条分支只睡觉、不猜别的东西。
      if (params.ms !== undefined) {
        const ms = clampInt(params.ms, 0, 60000, 0);
        if (ms > 0 && signal) {
          await new Promise((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = setTimeout(finish, ms);
            signal.addEventListener("abort", finish, { once: true });
          });
        } else if (ms > 0) {
          await sleep(ms);
        }
        if (signal?.aborted) return { ok: false, elapsedMs: Date.now() - started, error: "CANCELLED", cancelled: true };
        return { ok: true, elapsedMs: Date.now() - started, waitedMs: ms };
      }

      if (signal) {
        signal.addEventListener("abort", cancelBackendWait, { once: true });
        listeningAbort = true;
        if (signal.aborted) cancelBackendWait();
      }

      // 等界面静下来：后端按目标进程的 WinEvent 判断「最后一条事件之后安静了 quietMs」，
      // 用来替代固定 Start-Sleep（既不会短到判早了，也不会长到白等）。
      if (params.idle === true) {
        const quietMs = clampInt(params.quietMs ?? 120, 16, 10000, 120);
        const args = { condition: "idle", quietMs, timeoutMs };
        const opened = expectedWindow(params);
        if (opened.target) Object.assign(args, opened.target);
        const raw = await invoke("wait_for", args, { timeoutMs: Math.max(baseTimeout, timeoutMs + 4000) });
        const settled = raw.found === true;
        const result = {
          ok: settled,
          settled,
          elapsedMs: Number.isFinite(Number(raw.waitedMs)) ? Number(raw.waitedMs) : Date.now() - started,
          quietMs,
        };
        if (Number.isFinite(Number(raw.events))) result.events = Number(raw.events);
        if (!settled) {
          result.error = "TIMEOUT";
          result.note = notesOf(
            `the UI was still changing after ${Math.round(result.elapsedMs)}ms`,
            "something is still repainting — check the screen before typing or reading the result",
          );
        }
        return result;
      }

      if (params.id) {
        const deadline = started + timeoutMs;
        for (;;) {
          try {
            const element = await elementById(params.id);
            return { ok: true, elapsedMs: Date.now() - started, element };
          } catch (err) {
            if (err.code === "BAD_ARGS") throw err;
            // STALE_ID / NOT_FOUND：元素还没出现（或已经消失），继续轮询到超时
          }
          if (Date.now() >= deadline) {
            return { ok: false, elapsedMs: Date.now() - started, error: "TIMEOUT", target: String(params.id) };
          }
          await sleep(Math.min(200, Math.max(0, deadline - Date.now())));
        }
      }

      if (typeof params.query === "string" && params.query.length > 0) {
        const args = { condition: "element", query: params.query, timeoutMs, intervalMs: 250 };
        const opened = expectedWindow(params);
        if (opened.target) Object.assign(args, opened.target);
        const raw = await invoke("wait_for", args, { timeoutMs: Math.max(baseTimeout, timeoutMs + 6000) });
        const elapsedMs = Number.isFinite(Number(raw.waitedMs)) ? Number(raw.waitedMs) : Date.now() - started;
        if (raw.found !== true) {
          // 等不到 ≠ 不存在：再用 find 复核一次，把「UIA 没枚举到」和「真没有」分开说
          const seen = await peekQuietly(params.query, opened.target, params);
          const truncated = seen ? null : await peekTruncated(params.query, opened.target, params);
          const hit = seen ?? truncated?.element;
          const result = { ok: Boolean(hit), elapsedMs, query: params.query };
          if (truncated) {
            result.match = "truncated";
            result.element = truncated.element;
            result.note = `element names are truncated by the app: found "${truncated.element.name}" which is a prefix of "${params.query}" — treat it as written, do not retype`;
          } else if (seen) {
            result.element = seen;
            result.note = `wait_for did not report the element, but find still sees "${params.query}" in ${windowLabel(opened.window)} (${seen.controlType ?? "?"}) — treat it as present`;
          } else {
            result.error = "TIMEOUT";
            result.note = notesOf(
              raw.conclusive === false ? "the app did not answer in time; the result is inconclusive" : "",
              `no element matched "${params.query}" after ${Math.round(elapsedMs)}ms; self-drawn UIs (Chromium/CEF, Kingdee) often expose no such element — verify with see instead`,
            );
          }
          return result;
        }
        const followUp = await find({
          query: params.query,
          maxResults: 1,
          viewMode: "control",
          windowTitle: params.windowTitle,
          processId: params.processId,
          nativeWindowHandle: params.nativeWindowHandle,
        });
        const result = { ok: true, elapsedMs, query: params.query };
        if (followUp.items[0]) result.element = followUp.items[0];
        if (raw.conclusive === false) result.note = "the app did not answer in time; the result is inconclusive";
        return result;
      }

      if (typeof params.text === "string" && params.text.length > 0) {
        const args = { condition: "text", query: params.text, timeoutMs, intervalMs: 250 };
        const opened = expectedWindow(params);
        if (opened.target) Object.assign(args, opened.target);
        const raw = await invoke("wait_for", args, { timeoutMs: Math.max(baseTimeout, timeoutMs + 8000) });
        const elapsedMs = Number.isFinite(Number(raw.waitedMs)) ? Number(raw.waitedMs) : Date.now() - started;
        if (raw.found !== true) {
          // 2026-11-09 实测：登录成功、界面已经变了，但 `wait(text)` 照旧报超时 ——
          // 这段话在 Document 里，后端按「可见文本」没枚举到。别直接说"没等到"，
          // 再用 find 复核一遍，把结论说准。
          const seen = await peekQuietly(params.text, opened.target, params);
          const result = { ok: Boolean(seen), elapsedMs, text: params.text };
          if (seen) {
            result.element = seen;
            result.note = `wait_for did not report the text, but find still sees "${params.text}" in ${windowLabel(opened.window)} (${seen.controlType ?? "?"}) — treat it as present`;
          } else {
            result.error = "TIMEOUT";
            result.note = notesOf(
              raw.conclusive === false ? "the app did not answer in time; the result is inconclusive" : "",
              `the text was not found by UI Automation after ${Math.round(elapsedMs)}ms; a self-drawn UI (Chromium/CEF, Kingdee) can show it while exposing no element — verify with see instead of waiting on text`,
            );
          }
          return result;
        }
        const result = { ok: true, elapsedMs, text: params.text };
        if (raw.conclusive === false) result.note = "the app did not answer in time; the result is inconclusive";
        return result;
      }

      throw new EngineError("BAD_ARGS", "wait needs 'ms' (plain sleep), 'id', 'query', 'text', a window target (windowTitle/windowId with optional appear:false), or idle:true");
    } catch (err) {
      if (signal?.aborted) return { ok: false, elapsedMs: Date.now() - started, error: "CANCELLED", cancelled: true };
      return { ok: false, elapsedMs: Date.now() - started, ...failOf(err) };
    } finally {
      if (listeningAbort) signal.removeEventListener("abort", cancelBackendWait);
    }
  }

  // ============================================================ activate

  /**
   * 把窗口弄到前台，并**核实**它真的在前台。
   *
   * 为什么值得单独一个动作（2026-11-09 金蝶实测）：中途被别的程序抢了前台，
   * 之后所有坐标动作都会打进那个程序，而调用方完全不知道。后端 `activate_window`
   * 会走 GiveForeground + AttachThreadInput + Alt 键绕过前台锁；还被拒时这里再补一刀：
   * 点一下标题栏（真实点击是唯一稳的抢前台手段），然后复查 `hasKeyboardFocus`。
   */
  async function activate(params = {}) {
    try {
      let target = targetArgs(params);
      let known = null;
      if (Object.keys(target).length === 0 && params.id) {
        const element = await elementById(params.id);
        known = await resolveElementWindow(element);
        target = { nativeWindowHandle: known.nativeWindowHandle, processId: known.processId };
      }
      if (Object.keys(target).length === 0) {
        throw new EngineError("BAD_ARGS", "activate needs a window target (windowId/pid/windowTitle) or an element 'id' inside the window");
      }

      const callOptions = { timeoutMs: Math.max(baseTimeout, 12000) };
      let raw = await invoke("activate_window", withForce({ ...target }, params), callOptions);
      let route = "activate_window";
      let window = raw.window ? toElement(raw.window) : known;
      if (window) rememberWindow(window);

      if (raw.activated === false && window) {
        // 前台锁拒绝：真实点一下标题栏再试（点标题栏不会改变窗口内容）
        const box = window.rect;
        if (box && box.w > 120) {
          try {
            await invoke("click", {
              x: box.x + Math.min(80, Math.round(box.w / 4)),
              y: box.y + 12,
              button: "left",
              dispatch: "foreground",
              ...(params.force === true ? { force: true } : {}),
            }, callOptions);
            raw = await invoke("activate_window", target, callOptions);
            if (raw.window) window = toElement(raw.window) ?? window;
            route = "titlebar-click";
          } catch { /* 点不上就照原结论返回 */ }
        }
      }

      const activated = raw.activated !== false;
      const result = { ok: activated, activated, via: route };
      if (window) {
        result.window = {
          id: window.id,
          name: window.name ?? "",
          nativeWindowHandle: window.nativeWindowHandle,
          processId: window.processId ?? null,
          rect: window.rect,
        };
        result.focusedNow = window.focused === true;
      }
      if (!activated) {
        // 0.86.0 · D4：错误码从「REFUSED」改成「LOCKED」—— 这是 Windows 的前台锁（不是参数错、
        // 也不是权限不够），回执要给出「再试 / 请人点一下 / 改后台读」三条路；别让模型自己去
        // ShowWindow / SetWindowPos 硬抢（会把用户的窗口顺序打乱，抢来也不是真前台）。
        // 2026-12-23：没有再分「有没有前台窗口」——前者是桌面被锁/安全桌面/会话非活动，
        // 换后台也不行，必须先把桌面恢复；后者才是前台锁。顺带把真实前台诊断带回去。
        const fg = raw.foreground && typeof raw.foreground === "object" ? raw.foreground : null;
        const noForeground = !!(fg && fg.isNull === true);
        result.error = noForeground ? "NO_FOREGROUND" : "FOREGROUND_LOCKED";
        result.locked = true;
        if (fg) result.foreground = fg;
        result.note = notesOf(
          noForeground
            ? `${fg.note || "no foreground window"}; restore the desktop first (unlock, dismiss the UAC/secure prompt, bring this console session back), then retry`
            : "Windows refused to bring the window to the foreground (foreground lock). Real input may still land in the window in front — check with see before clicking by coordinates",
          raw.note,
        );
      } else if (result.focusedNow === false) {
        // 提到了前台但 UIA 说没有键盘焦点：前台焦点可能还在别的程序手里（前台锁的半成品状态）
        result.note = notesOf(
          "the window was activated but UI Automation still reports no keyboard focus; keystrokes may land elsewhere — click inside the window once, then retry",
          raw.warning,
        );
      } else if (raw.warning) {
        result.note = String(raw.warning);
      }
      if (activated && window?.rect) hintRect(window.rect, `激活 ${shortLabel(window.name)}`, undefined, window.nativeWindowHandle, window.processId);
      return result;
    } catch (err) {
      return failOf(err);
    }
  }

  // ============================================================ screenshot / ocr

  /** 一次成像（按窗口矩形裁剪，1:1 像素或等比缩到 maxWidth）。给「要看清楚」用。 */
  async function screenshot(params = {}) {
    try {
      // 蓝框先收起来：否则它会出现在图里，并且污染随后 verifyChange 的差分
      await clearHint();
      const args = {
        scope: params.scope === "desktop" ? "desktop" : "active_window",
        maxWidth: clampInt(params.maxWidth ?? 1920, 0, 4096, 1920),
      };
      // 2.1.0 局部裁切：给了 crop（屏幕像素）就让后端只回这一块 —— 整窗 200–700 KB，
      // 一格字段 400×160 约 10 KB。后端裁完会把 bounds 改成裁剩的那块屏幕矩形，
      // 所以下游「屏幕 = bounds + 图内/scale」这个换算公式不用改。
      const crop = normalizeRect(params.crop);
      if (crop) args.crop = crop;
      // 2.6.0 · K：局部放大（1–4×，交给后端做，因为「图内像素 ↔ 屏幕像素」的比值只在那儿算得准）。
      // 给 region 才有意义：整窗放大到 4× 会被 maxWidth 夹回去，只有先把范围缩下来才是真放大。
      const zoom = Number(params.zoom);
      if (Number.isFinite(zoom) && zoom > 1) args.zoom = Math.min(4, zoom);
      const target = targetArgs(params);
      if (Object.keys(target).length > 0) {
        Object.assign(args, target);
        rememberTarget(target);
      }
      if (params.activate === true) args.activate = true;
      if (params.force === true) args.force = true;
      const raw = await invoke("screenshot", args, { timeoutMs: Math.max(baseTimeout, 20000) });
      const shot = raw.screenshot ?? raw;
      if (!shot || !shot.path) throw new EngineError("ENGINE_DOWN", "screenshot returned no image path");
      const bounds = normalizeRect(shot.bounds);
      const scale = Number(shot.imageScale);
      return {
        ok: true,
        path: String(shot.path),
        mimeType: typeof shot.mimeType === "string" ? shot.mimeType : "image/png",
        bytes: Number.isFinite(Number(shot.bytes)) ? Number(shot.bytes) : null,
        method: shot.method ? String(shot.method) : "unknown",
        bounds,
        // 图内 (ix,iy) → 屏幕 (bounds.x + ix/scale, bounds.y + iy/scale)
        imageScale: Number.isFinite(scale) && scale > 0 ? scale : 1,
        // 2.6.0 · K：这一张实际放大了几倍（后端夹过 MaxWidth，所以问 4× 可能只给 1.2×）
        zoom: Number(shot.zoom) > 1 ? Number(shot.zoom) : 1,
        // 0.85.9：DPI 虚拟化窗口（金蝶：窗口 96dpi、系统 144）自己那块表面比屏幕矩形小 ratio 倍，
        // 后端已把它重采样到物理像素（method=printwindow-scaled）—— 换算公式因此不变。
        // dpiRatio 只是「这扇窗被放大了几倍」的事实，contentScale 是「这次真的换算过」的证据。
        contentScale: Number(shot.contentScale) > 1 ? Number(shot.contentScale) : 1,
        dpiRatio: Number(shot.dpiRatio) > 1 ? Number(shot.dpiRatio) : 1,
        note: typeof shot.note === "string" ? shot.note : "",
        width: bounds && scale > 0 ? Math.round(bounds.w * scale) : bounds?.w ?? null,
        occludedPossible: shot.occludedPossible === true,
        windowCaptureFailed: shot.windowCaptureFailed === true,
        targetResponsive: raw.targetResponsive !== false,
        // 同进程模态窗（后端 Get-ModalBlockers）：PrintWindow 只画目标窗口自己，挡路的东西不在图上
        modalBlockers: Array.isArray(raw.modalBlockers) ? raw.modalBlockers : [],
        // 2.1.0：crop 回执原样带上（applied / note）——「以为裁了其实是整窗」必须能被看出来。
        crop: shot.crop ?? null,
        // 0.85.1：**这一张截的是哪扇窗**（含 self = 是不是见行自己）。以前只报屏幕矩形，
        // 「截到见行自己的聊天界面」和「截到金蝶」在回执上长得一模一样（2026-11-19 诊断包）。
        window: shot.window ?? null,
      };
    } catch (err) {
      return failOf(err);
    }
  }

  /**
   * 0.63.0「一把抓」：这个 pid 的**全部可见顶层窗口**竖向拼成一张图（`see shot{scope:"all"}`）。
   *
   * 为什么要有：金蝶「选择单据」这类弹层是独立顶层窗口，`PrintWindow` 只画主窗口那一棵 ——
   * 主窗截图里一个弹层都看不见，于是「没点上」被连点 7 次、叠了 7 个弹层（记录 J-5）。
   *
   * 坐标口径：`panes[].screenRect` 是**真屏幕像素**，`panes[].paneRect` 已折成**图内像素**
   * （后端给的是缩放前的画布坐标，这里按 `imageScale` 折过来，跟「图内 (ix,iy)」同一把尺）。
   * 换算只走 `mapPanePoint`，别在调用点各算一遍 —— 拼图没有单一原点，自己算必错。
   */
  async function screenshotAll(params = {}) {
    try {
      // 蓝框先收起来：否则它画在各窗上面，进图就是「假内容」
      await clearHint();
      const args = {
        maxWidth: clampInt(params.maxWidth ?? 1600, 0, 4096, 1600),
        ...targetArgs(params),
      };
      const raw = await invoke("screenshot_all", args, { timeoutMs: Math.max(baseTimeout, 30000) });
      const body = raw?.screenshot_all ?? raw;
      const shot = body?.screenshot ?? body;
      if (!shot || !shot.path) throw new EngineError("ENGINE_DOWN", "screenshot_all returned no image path");
      const scale = Number(shot.imageScale);
      const imageScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
      const panes = (Array.isArray(body?.panes) ? body.panes : []).map((pane) => {
        const rawPane = normalizeRect(pane?.paneRect);
        const paneRect = rawPane && imageScale !== 1
          ? {
            x: Math.round(rawPane.x * imageScale),
            y: Math.round(rawPane.y * imageScale),
            w: Math.round(rawPane.w * imageScale),
            h: Math.round(rawPane.h * imageScale),
          }
          : rawPane;
        return {
          n: Number(pane?.n) || 0,
          hwnd: Number(pane?.hwnd) || 0,
          uiaId: typeof pane?.uiaId === "string" ? pane.uiaId : null,
          title: typeof pane?.title === "string" ? pane.title : "",
          className: typeof pane?.className === "string" ? pane.className : "",
          foreground: pane?.foreground === true,
          captured: pane?.captured === true,
          screenRect: normalizeRect(pane?.screenRect),
          paneRect,
        };
      });
      return {
        ok: true,
        action: "screenshot_all",
        path: String(shot.path),
        mimeType: typeof shot.mimeType === "string" ? shot.mimeType : "image/png",
        bytes: Number.isFinite(Number(shot.bytes)) ? Number(shot.bytes) : null,
        method: shot.method ? String(shot.method) : "all",
        processId: Number(body?.processId) || null,
        count: Number(body?.count) || panes.length,
        placeholders: Number(body?.placeholders) || 0,
        width: Number(shot.width) || null,
        height: Number(shot.height) || null,
        imageScale,
        panes,
      };
    } catch (err) {
      return failOf(err);
    }
  }

  /**
   * 两条认字路的**同一个出口**：后端（系统 OCR）与飞桨回的都是 `{text, lines, matched, image…}`，
   * 这里统一成工具面的形状（`lineCount`、截断、note 合并）。改返回字段只改这一处。
   */
  function finishOcr(raw, params = {}, fallbackNote = "") {
    const lines = Array.isArray(raw.lines) ? raw.lines : [];
    // 两处 note 合并：后端自己的提示（query 没命中） + 这次为什么没用飞桨
    const notes = [typeof raw.note === "string" ? raw.note : "", fallbackNote].filter(Boolean);
    return {
      ok: true,
      source: raw.source ? String(raw.source) : "window",
      text: typeof raw.text === "string" ? raw.text : lines.map((line) => line.text).join("\n"),
      lines: lines.slice(0, Number.isFinite(Number(params.maxLines)) ? Number(params.maxLines) : 80),
      lineCount: lines.length,
      matched: Array.isArray(raw.matched) ? raw.matched : [],
      image: raw.image ? String(raw.image) : null,
      imageBounds: normalizeRect(raw.imageBounds),
      imageScale: Number.isFinite(Number(raw.imageScale)) && Number(raw.imageScale) > 0 ? Number(raw.imageScale) : 1,
      // OCR 那张图相对屏幕的放大比（后端认字前把小字放大；>imageScale 说明放大了）。
      // 排「中文认成乱码」时先看这个：=1 说明没放大，别从别处猜。
      ocrImageScale: Number.isFinite(Number(raw.ocrImageScale)) && Number(raw.ocrImageScale) > 0 ? Number(raw.ocrImageScale) : null,
      occludedPossible: raw.occludedPossible === true,
      // 同进程模态窗：它不出现在 PrintWindow 的图上，却是「点了没反应」的真因
      modalBlockers: Array.isArray(raw.modalBlockers) ? raw.modalBlockers : [],
      // 这一张是谁认的：paddle = 随包 PP-OCRv6；system = Windows.Media.Ocr（0.51.0）
      ocrEngine: raw.ocrEngine === "paddle" ? "paddle" : "system",
      // 0.85.1：认的是哪扇窗的字（self = 见行自己）。同 screenshot。
      window: raw.window ?? null,
      note: notes.length > 0 ? notes.join(" · ") : undefined,
    };
  }

  /** 认字引擎的选择：`auto`（默认，随包件齐就用飞桨）/ `paddle` / `system`。允许传函数 = 活设置。 */
  function ocrEngineMode() {
    const raw = typeof options.ocrEngine === "function" ? options.ocrEngine() : options.ocrEngine;
    const value = String(raw ?? "auto").trim().toLowerCase();
    return value === "paddle" || value === "system" ? value : "auto";
  }

  /**
   * 第二条认字路：抓一张图 → JS 侧 PP-OCR（`ocr-paddle.mjs`）→ 折回屏幕坐标。
   *
   * 为什么把「抓图」交给后端、把「认字」留在 Node：抓图那一格已经处理掉了收提示层 / 目标窗口 / 激活 /
   * 模态窗探测 / maxWidth 缩放（`screenshot`），重写一遍只会两边不一致。认字这一格才是要换的东西。
   */
  async function ocrViaPaddle(params = {}) {
    const shot = await screenshot(params);
    if (shot.ok === false) {
      // screenshot 失败带的是 failOf 的形状（`{ok:false, error:码, detail:话}`），不是 `code`/`error`
      throw new EngineError(shot.error ?? "ENGINE_DOWN", shot.detail ?? "ocr 抓图失败");
    }
    if (shot.windowCaptureFailed === true) {
      throw new EngineError("ACTION_FAILED", "OCR 目标窗口抓不到画面（最小化/隐藏？）恢复窗口后重试");
    }
    // ocrScale：认字前放大倍数。默认 2（1:1 时 11–13 px 的中文两套引擎都掉字）；
    // 只在「只要大概意思、不拿它点像素」的场合才传 1 省钱（实测全窗 2× ≈ 6 s，1× 明显更快）。
    const rec = await recognizePng(shot.path, Number(params.ocrScale) > 0 ? { scale: Number(params.ocrScale) } : {});
    const scale = Number(shot.imageScale) > 0 ? Number(shot.imageScale) : 1;
    const bounds = shot.bounds ?? { x: 0, y: 0, w: 0, h: 0 };
    // 图内像素 → 屏幕像素：先除本图缩放（maxWidth 那一档），再加窗口原点
    const lines = rec.lines.map((row) => {
      const x = Math.round(bounds.x + row.x / scale);
      const y = Math.round(bounds.y + row.y / scale);
      const width = Math.max(1, Math.round(row.width / scale));
      const height = Math.max(1, Math.round(row.height / scale));
      const word = { text: row.text, x, y, width, height };
      return {
        text: row.text,
        // PP-OCR 给的是**行**框，不切词：一行当一个 word 报出去（query 命中与点中心照样对，
        // 只是精度到行）。系统 OCR 那条是逐词框，两者粒度不同，别拿词框数量对比。
        words: [word],
        boundingBox: { x, y, width, height },
        score: Math.round(row.score * 100) / 100,
      };
    });

    const query = typeof params.query === "string" ? params.query.trim() : "";
    const matched = [];
    if (query.length > 0) {
      const needle = query.replace(/\s+/g, "").toLowerCase();
      for (const line of lines) {
        if (matched.length >= 3) break;
        if (!line.text.replace(/\s+/g, "").toLowerCase().includes(needle)) continue;
        const box = line.boundingBox;
        const wx = Math.round(box.x + box.width / 2);
        const wy = Math.round(box.y + box.height / 2);
        let control = null;
        if (params.resolveControl === true) {
          try {
            const info = await invoke("element_info", { x: wx, y: wy, detailLevel: "compact" });
            const el = toElement(info.element);
            if (el) {
              control = {
                controlType: el.controlType ?? "",
                name: el.name ?? "",
                automationId: el.automationId ?? "",
                className: el.className ?? "",
                boundingBox: { x: el.rect.x, y: el.rect.y, width: el.rect.w, height: el.rect.h },
              };
            }
          } catch {
            /* 解析不到控件不算失败：词框照样能点 */
          }
        }
        matched.push({ source: "ocr", line: line.text, word: { text: line.text, x: wx, y: wy }, boundingBox: box, control });
      }
    }

    return {
      ok: true,
      source: params.scope === "desktop" ? "desktop" : "window",
      text: rec.text,
      lines,
      matched,
      image: shot.path,
      imageBounds: shot.bounds,
      imageScale: scale,
      // 认字那张图相对屏幕的放大比（= 截图缩放 × JS 侧放大），排字认错时第一眼看这个
      ocrImageScale: Math.round(scale * rec.factor * 10000) / 10000,
      occludedPossible: shot.occludedPossible === true,
      modalBlockers: Array.isArray(shot.modalBlockers) ? shot.modalBlockers : [],
      ocrEngine: "paddle",
      note: query.length > 0 && matched.length === 0
        ? "No OCR word sequence matched the query (case-insensitive, ignoring whitespace). Inspect 'lines' for the recognized text and word boxes."
        : undefined,
    };
  }

  /**
   * OCR 一次（UIA 看不见的自绘界面靠它拿文字 + 屏幕坐标）。
   *
   * 外面这层 catch 是**必须**的：`see ocr` 的契约是「失败也回一个带 error 码的结果」，不是抛异常。
   * 飞桨那条路找不到窗口时抛 EngineError，抛出去就变成工具层的「see 出错」——码丢了，P1-5 那条
   * 「窗口打错要回 WINDOW_NOT_FOUND」当场破（0.51.0 接飞桨时踩到，p1 台架抓出来的）。
   */
  async function ocr(params = {}) {
    try {
      return await ocrOnce(params);
    } catch (err) {
      return failOf(err);
    }
  }

  async function ocrOnce(params = {}) {
    const mode = ocrEngineMode();
    let fallbackNote = "";
    if (mode !== "system") {
      const status = paddleStatus();
      if (status.ok) {
        try {
          return finishOcr(await ocrViaPaddle(params), params, "");
        } catch (err) {
          // 找错窗口 / 参数不对这类**两条路会一样失败**的错，别退回系统 OCR（白跑一遍还会把原因说歪）
          const targeting = err?.code === "WINDOW_NOT_FOUND" || err?.code === "POINT_COVERED" || err?.code === "BAD_ARGS";
          if (mode === "paddle" || targeting) throw err;
          // auto：随包件在、这一张认不出来 —— 退回系统 OCR，但**把原因说出来**（别静默降级）
          fallbackNote = `飞桨这条路这次没成（${err?.code ?? "ERROR"}: ${err?.message ?? err}），已用系统 OCR`;
        }
      } else if (mode === "paddle") {
        throw new EngineError(
          "ENGINE_DOWN",
          `ocrEngine=paddle 但随包件不齐：缺 ${status.missing.join("、")}。装回：${status.installHint}`,
        );
      } else {
        fallbackNote = `随包认字件不齐（缺 ${status.missing.join("、")}），已用系统 OCR`;
      }
    }
    try {
      await clearHint();
      const args = {
        scope: params.scope === "desktop" ? "desktop" : "active_window",
        maxWidth: clampInt(params.maxWidth ?? 1920, 0, 4096, 1920),
        resolveControl: params.resolveControl === true,
      };
      if (typeof params.query === "string" && params.query.length > 0) args.query = params.query;
      const target = targetArgs(params);
      if (Object.keys(target).length > 0) {
        Object.assign(args, target);
        rememberTarget(target);
      }
      if (params.activate === true) args.activate = true;
      if (params.force === true) args.force = true;
      const raw = await invoke("ocr", args, { timeoutMs: Math.max(baseTimeout, 30000) });
      return finishOcr(raw, params, fallbackNote);
    } catch (err) {
      return failOf(err);
    }
  }

  // ============================================================ launch

  async function launch(params = {}) {
    try {
      const target = typeof params.target === "string" ? params.target.trim() : "";
      if (!target) throw new EngineError("BAD_ARGS", "launch needs 'target' (exe / shortcut / app name)");
      const args = {
        target,
        waitMs: clampInt(params.waitMs ?? 2200, 0, 10000, 2200),
        activate: params.activate === true,
      };
      if (params.args != null) args.arguments = normalizeLaunchArgs(params.args);
      if (params.force === true) args.force = true;
      if (typeof params.workingDirectory === "string" && params.workingDirectory.length > 0) {
        args.workingDirectory = params.workingDirectory;
      }
      // 0.18.0（P0-3）：冷启动慢的应用（记事本实测 8–9 s）在后端观察窗（默认 2.2 s）内根本还没窗口，
      // launch 就回了「没观察到新窗口」，调用方只能自己拿 see wait 找 —— 那一步本来该这里做。
      // 做法：启动**前**记一份顶层窗口 hwnd 清单（list_windows 快路径 0.25–0.3 s），启动后若一个都没看到，
      // 每 400 ms 重列一次，把「清单里没有、有标题、面积 ≥ 200×150」的窗口补进来，最多等 waitWindowMs（默认 8 s）。
      // 只在启动这一下多付 0.3 s，换来「launch 回来就带着窗口 id」——这比调用方再猜一轮便宜得多。
      const waitWindowMs = clampInt(params.waitWindowMs ?? 8000, 0, 15000, 8000);
      let baselineHwnds = null;
      if (waitWindowMs > 0) {
        try {
          const tops = (await find({ scope: "desktop", controlType: "Window", query: "", maxResults: 200 })).items ?? [];
          baselineHwnds = new Set(tops.map((top) => top.nativeWindowHandle).filter((hwnd) => Number.isFinite(hwnd) && hwnd > 0));
        } catch {
          baselineHwnds = null; // 列不出来就退回老行为（不猜新窗口，免得把别人的窗口报成启动结果）
        }
      }
      // 冷启动实测 ~4.2s（Start-Menu 查询 + 应用启动 + 窗口枚举），给足余量
      const raw = await invoke("launch_app", args, { timeoutMs: Math.max(baseTimeout, 15000) });
      // 同一个进程启动时可能同时冒出一个「壳 / 启动页」窗口和一个真主窗（记事本实测：壳窗口
      // hwnd 与真窗口不同、树是空的）；observedNewWindows 里还可能混进**别的程序**的新窗口
      // （实测：微信输入法的候选窗）。按后端的观察顺序取第一个，windowId 就可能落在错的窗口上 ——
      // 后面拿它 find 回来 0 个元素，表现成「看不见界面」。所以：启动后拿到前台的窗口优先，
      // 其余按面积排，让 windows[0] 是用户真正看到的那一个（2026-11-10，test-fixes「find 找到编辑区」）。
      const foreground = Number(raw.foregroundHwnd);
      const score = (el) => (Number.isFinite(foreground) && foreground > 0 && el.nativeWindowHandle === foreground ? 1e18 : 0)
        + (el.name && String(el.name).trim() ? 1e16 : 0)
        + (el.offscreen ? 0 : 1e15)
        + (el.rect?.w ?? 0) * (el.rect?.h ?? 0);
      let windows = (raw.observedNewWindows || [])
        .map(toElement)
        .filter(Boolean)
        // 后端是「启动后新冒出来的顶层窗口」全收，Explorer 的任务栏带（名字「运行中的应用程序」/
        // Running applications）会跟着任务栏按钮的重建被算成新窗口，抢占 windows[0] 之后
        // 调用方拿它 find 回来 0 个元素，表现成「启动成功但看不见界面」（2026-11-16 实测）。
        // 这类壳窗口永远不是要操作的对象，直接剔掉；真主窗由后面的补列/回填逻辑补进来。
        .filter((el) => !/^(运行中的应用程序|Running applications|Program Manager|任务栏|Taskbar|通知中心|Notification Center)$/iu
          .test(String(el.name ?? '').trim()));
      // 输入法候选窗（2026-11-17 实测微信输入法 `WeType Candidate Shadow and Emoji` / `WeType Native Candidate`）
      // 同时**有名字**、面积也不小 —— 下面「有标题」「≥200×150」两把筛子都筛不掉它，它就会当上 windows[0]，
      // 后面 find「编辑区」回 0 个元素（闸门 fixes / p0 同一轮红在这里）。它永远不是启动出来的主窗，先拎出去。
      const imeWindows = windows.filter((el) => isInputMethodWindow(el));
      windows = windows.filter((el) => !isInputMethodWindow(el));
      // 无名窗口只能当兜底：真主窗在标题栏写入之前也是无名，但 Explorer 的任务栏带、输入法候选窗
      // 这类壳窗口同样无名 —— 拿它当 windows[0] 会让调用方 find 回来 0 个元素（2026-11-16 实测 p0）。
      // 所以先把有名字的当候选，一个都没有时**先等**（下面那段按 hwnd 差集补列），等不到再把无名窗口还回去。
      const unnamedFallback = windows.filter((el) => !String(el.name ?? '').trim());
      windows = windows.filter((el) => Boolean(String(el.name ?? '').trim()));
      // 后端没看到窗口（冷启动慢 / 壳窗口被过滤）：按启动前的 hwnd 清单差集，最多再等 waitWindowMs。
      // 只看「清单里没有 + 有标题 + 面积 ≥ 200×150」—— 宁可漏报真主窗，也别把微信输入法候选窗、别人的窗口报成启动结果。
      let waitedForWindow = 0;
      if (!windows.length && raw.ok !== false && baselineHwnds && waitWindowMs > 0) {
        const started = Date.now();
        while (!windows.length && Date.now() - started < waitWindowMs) {
          await sleep(400);
          try {
            const tops = (await find({ scope: "desktop", controlType: "Window", query: "", maxResults: 200 })).items ?? [];
            for (const top of tops) {
              if (baselineHwnds.has(top.nativeWindowHandle)) continue;
              if (isInputMethodWindow(top)) continue;
              const area = (top.rect?.w ?? 0) * (top.rect?.h ?? 0);
              if (!top.name || !String(top.name).trim() || area < 200 * 150) continue;
              windows.push(top);
            }
          } catch { /* 列不出来就继续等，超时由循环条件兜 */ }
        }
        waitedForWindow = Date.now() - started;
      }
      // 后端的「新窗口」列表既可能漏掉真主窗、又可能混进别人的窗口（实测：记事本只报了两个
      // 840×50 的壳窗、里面没有主窗；同时还混进微信输入法的候选窗）。这批里一个带标题的窗口都
      // 没有时，按它们的 pid 列一次顶层窗口把真主窗补进来（list_windows 快路径 0.25–0.3 s，
      // 只在需要时多花这一笔），再按「前台 > 有标题 > 看得见 > 面积」排序，
      // 让 windows[0] 是用户真正看到的那一个（2026-11-10）。
      // 2026-11-10 16:5x（test-engine 05 挂了的根因）：后端观察到的「新窗口」名字是**窗口刚创建那一刻**的
      // UIA Name —— 记事本主窗那时还叫「记事本」，等标题栏写进「无标题 - Notepad」时名字早就采完了。
      // 于是调用方拿到的是个**旧名字**：按标题匹配「无标题」找不到，按 "记事本" 也找不到（真实名字是
      // "无标题 - Notepad"），表现成「启动成功但没有可操作的窗口」。
      // 修法：列一次顶层窗口（快路径 0.25–0.3 s），按 hwnd 把**当前**名字/矩形回填到同一声明的窗口上；
      // 顺便补齐后端漏报的真主窗（只补「有名字且面积不小于 200×150」的，别把壳窗/输入法候选窗塞进来）。
      // 名字要么是「刚创建那一刻」的旧名（"记事本"），要么还在被标题栏改写（"无标题 - Notepad"
      // 是 0.2–0.5 s 后才写进去的）。所以最多刷 3 轮：一旦看到像真标题的名字（带 " - " 或
      // 无标题/Untitled）就停，否则隔 250 ms 再刷。实测 2 轮足够，第 3 轮是兜底。
      if (windows.length) {
        const pids = new Set(windows.map((el) => el.processId).filter((p) => Number.isFinite(p)));
        const looksTitled = () => windows.some((el) => /\s-\s|无标题|Untitled|Probe|dsh-/i.test(String(el.name ?? "")));
        for (let round = 0; round < 3; round += 1) {
          try {
            const tops = (await find({ scope: "desktop", controlType: "Window", query: "", maxResults: 200 })).items ?? [];
            const byHwnd = new Map(tops.map((top) => [top.nativeWindowHandle, top]));
            const known = new Set(windows.map((el) => el.nativeWindowHandle));
            for (const el of windows) {
              const top = byHwnd.get(el.nativeWindowHandle);
              if (!top) continue;
              if (top.name && String(top.name).trim()) el.name = top.name; // 名字以「当前」为准
              if (top.rect?.w > 0 && top.rect?.h > 0) el.rect = top.rect;
              if (Number.isFinite(top.processId)) el.processId = top.processId;
            }
            for (const top of tops) {
              if (!pids.has(top.processId) || known.has(top.nativeWindowHandle)) continue;
              if (isInputMethodWindow(top)) continue;
              const area = (top.rect?.w ?? 0) * (top.rect?.h ?? 0);
              if (!top.name || !String(top.name).trim() || area < 200 * 150) continue;
              windows.push(top);
            }
          } catch { /* 刷不到就按原样返回：launch 本身已成功，不该因为刷名字失败而报错 */ }
          if (looksTitled()) break;
          await sleep(250);
        }
      }

      // 无名兜底窗口还回去：等过一轮还是没有像样的主窗，就把启动时观察到的无名窗口交给调用方
      // （总比「没观察到新窗口」强 —— 至少窗口 id 是对的，activate/close 还能用）。
      if (!windows.length && unnamedFallback.length) windows = unnamedFallback;
      // 最后一道兜底：一个正经窗口都没等到，而**只有输入法窗口**冒出来（真去启动「输入法设置」这类程序时
      // 也会这样）。别回「没观察到新窗口」——交回去，但回执里写明，免得调用方以为那是应用主窗。
      let imeOnly = false;
      if (!windows.length && imeWindows.length) {
        windows = imeWindows;
        imeOnly = true;
      }

      // 窗口 id 统一成 `uia:hwnd:<hwnd>:pid:<pid>`：运行时 id 会随后端重启失效，
      // 而 launch 出来的窗口是**长期句柄**，调用方后面还要拿它 close/activate/find
      // （2026-11-10 test-engine 20：后端重启后拿到的是 uia:rt 形态，close 直接 STALE）。
      for (const el of windows) {
        if (el.nativeWindowHandle > 0) el.id = `uia:hwnd:${el.nativeWindowHandle}:pid:${el.processId ?? 0}`;
      }
      windows.sort((a, b) => score(b) - score(a));
      const result = { ok: raw.ok !== false, windows, target };
      // 0.85.2：启动出来的程序权限比见行高（金蝶 DeskClient 是 highestAvailable）→ 之后点它必然
      // INPUT_BLOCKED。0.96.2：后端观察窗只有 2.2 s，窗口晚到时是引擎自己补的 —— 那种情况下
      // 后端根本没量过权限（见 detectElevatedTarget 的注释），这里补量一次再喊。
      const elevatedTarget = await detectElevatedTarget(raw, windows, (pid) => invoke(
        "target_privilege",
        { processId: pid },
        { timeoutMs: Math.min(baseTimeout, 5000) },
      ));
      if (elevatedTarget) result.elevatedTarget = elevatedTarget;
      if (waitedForWindow > 0) result.waitedForWindow = waitedForWindow;
      if (raw.launchMethod) result.launchMethod = String(raw.launchMethod);
      if (raw.verification) result.verification = String(raw.verification);
      if (raw.note) result.note = String(raw.note);
      if (imeOnly) {
        const why = `只观察到输入法窗口（${shortLabel(windows[0]?.name ?? "")}），没等到应用主窗 —— 拿它当操作对象会找不到界面`;
        result.note = result.note ? `${result.note}；${why}` : why;
      }
      const opened = windows[0];
      if (opened?.rect) hintRect(opened.rect, `启动 ${shortLabel(opened.name ?? target)}`, undefined, opened.nativeWindowHandle, opened.processId);
      return result;
    } catch (err) {
      return { ok: false, windows: [], ...failOf(err) };
    }
  }

  // ============================================================ close

  async function close(params = {}) {
    try {
      let args;
      // 0.86.1：`windowId` 等价于 `id`。模型天天照着 see/find 的回执写 `{"action":"close","windowId":…}`
      // （回执里那扇窗就叫 windowId），以前只认 id/pid → 白吃一条 BAD_ARGS（2026-11-20 14:25 实测）。
      const target = params.id || params.windowId;
      if (target) {
        const id = String(target);
        const windowMatch = WINDOW_ID_RE.exec(id);
        if (windowMatch) {
          args = { nativeWindowHandle: Number(windowMatch[1]), processId: Number(windowMatch[2]) };
        } else {
          // 运行时 id 形如 `uia:rt:42-<hwnd>` / `uia:rt:42-<hwnd>-…`：第二段就是窗口 hwnd。
          // 后端重启过之后这些 id 全部 STALE（元素注册表随进程没了），但**窗口 hwnd 没变**，
          // 所以失效时不该直接失败 —— 按 id 里的 hwnd 关（2026-11-10 test-engine 20 实测）。
          const byRt = /^uia:rt:\d+-(\d+)(?:-|$)/.exec(id);
          try {
            const element = await elementById(id);
            const win = await resolveElementWindow(element);
            args = { nativeWindowHandle: win.nativeWindowHandle, processId: win.processId };
          } catch (err) {
            if (!byRt) throw err;
            args = { nativeWindowHandle: Number(byRt[1]) };
            if (Number.isFinite(Number(params.pid)) && Number(params.pid) > 0) args.processId = Math.trunc(Number(params.pid));
          }
        }
      } else if (Number.isFinite(Number(params.pid)) && Number(params.pid) > 0) {
        args = { processId: Math.trunc(Number(params.pid)) };
      } else {
        throw new EngineError("BAD_ARGS", "close needs 'id' or 'windowId' or 'pid'");
      }

      const raw = await invoke("close_window", args, { timeoutMs: Math.max(baseTimeout, 10000) });
      const posted = raw.posted === true;
      if (!posted) {
        return {
          ok: false,
          error: "NOT_FOUND",
          detail: `close_window posted nothing for ${JSON.stringify(args)}`,
        };
      }
      return {
        ok: true,
        method: "WM_CLOSE",
        note: "WM_CLOSE posted: the window closes asynchronously, and an app with unsaved changes may open a save dialog instead",
      };
    } catch (err) {
      return failOf(err);
    }
  }

  /** 
   * 宿主窗口（0.62.0）：把「见行自己待着的那扇窗」收起来 / 放回去。
   *
   * 为什么需要（2026-11-17 金蝶现场）：客户端在主窗口最小化之前，单据体是**不可编辑**的 ——
   * 宿主最大化时怎么点都填不进值，宿主收到任务栏之后同样的点击就能填。所以模型要改单据，
   * 就得先把自己这扇窗收起来（最小化到任务栏，不是隐藏），改完再还回去。
   *
   * 这里的薄壳只做参数整形；收/还是后端的 `host_window`，TTL 自动还原也在后端（每个请求续期）。
   */
  async function hideHost(params = {}) {
    const args = { op: "hide", ...targetArgs(params) };
    const ttl = Number(params.ttlMs);
    if (Number.isFinite(ttl) && ttl > 0) args.ttlMs = Math.trunc(ttl);
    return invoke("host_window", args, { timeoutMs: Math.max(baseTimeout, 15000) });
  }

  /** 还原宿主窗口：可见、矩形与收起前逐像素相同、前台回到前台（后端自证）。 */
  async function restoreHost(params = {}) {
    const args = { op: "restore", ...targetArgs(params) };
    return invoke("host_window", args, { timeoutMs: Math.max(baseTimeout, 15000) });
  }

  /**
   * 续租「宿主窗口收着」这件事（2.26.x）：只续 TTL，**不再调 hide**。
   *
   * 为什么不再拿 hideHost 续租：后端 Invoke-HostHide 看到「记着收着、但窗口已经被人自己
   * 还原」时会重新 ShowWindow(SW_MINIMIZE)。DSH 执行小窗每 60 秒续一次租，用户点任务栏
   * 叫回来的主窗最多一分钟又被收走，字打进了小窗。op=renew 发现人已还原只清记录、回
   * released，不重新收、也不抢前台。
   */
  async function renewHost(params = {}) {
    const args = { op: "renew", ...targetArgs(params) };
    const ttl = Number(params.ttlMs);
    if (Number.isFinite(ttl) && ttl > 0) args.ttlMs = Math.trunc(ttl);
    return invoke("host_window", args, { timeoutMs: Math.max(baseTimeout, 15000) });
  }

  /**
   * 不抢焦点地把一扇窗口亮出来（2026-12-14，对标原生 CUA 的「显示窗口但不激活」）。
   *
   * 为什么值得一条原语：见行以前只有 activate（**要**前台）与 hideHost / restoreHost（管自己那扇窗），
   * 中间那段「我想让人看见这扇窗，但人正在别的窗口里打字，别把他的前台换掉」没有出口 ——
   * 模型只能去 pwsh 里调 ShowWindow / SetWindowPos 硬来，那正是「把人的窗口顺序打乱」的来源。
   *
   * 后端口径（`host_window` op=show）：最小化/不可见的用 SW_SHOWNOACTIVATE(4) 还原（**不用 SW_RESTORE**，
   * 那个会激活），再 SetWindowPos(HWND_TOP | HWND_TOPMOST | HWND_NOTOPMOST) + SWP_NOACTIVATE 抬 z 序；
   * 回执里的 `foregroundUnchanged` 是**前后各取一次 GetForegroundWindow 量出来的**，不是承诺。
   *
   * 不给窗口目标就报 BAD_ARGS —— 不猜窗口：猜错就是把人在用的那扇窗亮到最前面。
   */
  async function show(params = {}) {
    try {
      const target = targetArgs(params);
      if (Object.keys(target).length === 0) {
        throw new EngineError(
          "BAD_ARGS",
          'show needs a window target: windowId (uia:hwnd:<hwnd>[:pid:<pid>]) / pid / windowTitle — it never guesses a window',
        );
      }
      const args = { op: "show", ...target };
      if (typeof params.topmost === "boolean") args.topmost = params.topmost;
      const raw = await invoke("host_window", args, { timeoutMs: Math.max(baseTimeout, 12000) });
      rememberTarget(target);
      return raw;
    } catch (err) {
      return failOf(err);
    }
  }

  /**
   * 宿主窗口现在收没收着（只读：不续期也不还原；`act status` 用它）。
   *
   * 顺带把「人手空闲」捎回来（B2）：同一次往返里 `userIdleMs` / `lastInputOurs` 由后端
   * 现成的 `WindowsComputerUseNative::UserIdleMs` 给出（和打字守卫同一个 P/Invoke），
   * 不另开动作、也不在 Node 侧重新 Add-Type 编译内核。后端没起时两条字段都没有 ——
   * status 不该为了这个数把 PowerShell 拉起来（冷起 7 s）。
   */
  async function hostState() {
    // status 不该为了查这一行把 PowerShell 拉起来：后端没起就是「没收着」。
    if (!bridge.status().ready) return { ok: true, backend: "cold", hidden: false };
    return invoke("host_window", { op: "status" }, { timeoutMs: 5000 });
  }

  /**
   * 按进程枚举可见顶层窗口（0.63.0）。
   *
   * 为什么需要（记录 J-5）：金蝶「选择单据」这类弹层是独立顶层窗口，PrintWindow 只画主窗口那一棵 ——
   * 主窗口截图里一个都看不见，于是「没点上」被连点 7 次、叠了 7 个弹层。
   *
   * 回执按 **Z 序**（最上层在前）给每行 `uia:hwnd:<hwnd> · 标题 · 类名 · (x,y) w×h · 前台/后台`；
   * `windows[].uiaId`（`uia:hwnd:<hwnd>:pid:<pid>`）可直接当 `find` / `click` 的 `windowId`。
   */
  async function listWindows(params = {}) {
    const args = { ...targetArgs(params) };
    if (params.includeMinimized === true) args.includeMinimized = true;
    // 不给 pid = 数整个桌面（0.85.1）：几十扇窗 + 一次进程表查询，实测冷启动 7.8 s（按 pid 不到 1 s），
    // 12 s 太贴脸。这条动作是排障用的、没人等它，给足 20 s。
    const desktopScope = !args.processId && !args.nativeWindowHandle && !args.windowTitle;
    return invoke("window_list", args, { timeoutMs: Math.max(baseTimeout, desktopScope ? 20000 : 12000) });
  }

  /**
   * 剪贴板读（2026-12-03）：只读文字 + 「有没有文件」。
   *
   * 为什么不复用 `src\server\attachments.mjs` 的 readClipboardText：那条是给页面右键「粘贴」用的，
   * 每次起一个新的 PowerShell（-STA，约 1–1.5 s）；这里走**常驻**后端，一次动作几十毫秒。
   * 只读，不动键鼠、不动前台 —— 不进 MUTATING，不需要 Esc 闸门。
   */
  async function clipboardRead() {
    return invoke("clipboard_read", {}, { timeoutMs: Math.max(baseTimeout, 8000) });
  }

  /**
   * 剪贴板写（2026-12-03）：把文字放进剪贴板，写完读回自证。
   * 空串由后端拒成 BAD_ARGS —— 清空剪贴板是人的决定，不做成模型顺手的一下。
   */
  async function clipboardWrite(params = {}) {
    const text = typeof params.text === "string" ? params.text : "";
    return invoke("clipboard_write", { text }, { timeoutMs: Math.max(baseTimeout, 8000) });
  }

  /**
   * 进程列表（2026-12-03）：开工前确认「客户端开没开、是哪个 pid」。
   *
   * 为什么不让模型走 shell 的 Get-Process：那条路在提示词里教了，但回执是一坨文本，还要自己认；
   * 这里按 name 子串 / pid 过滤，回 `{pid, name, title, memoryMB, startedAt}`，title 可直接喂 `act` 的 windowTitle。
   * 只读，不读 Responding（会给每扇窗发 WM_NULL，挂死的进程能拖住整条）。
   */
  async function processList(params = {}) {
    const args = {};
    if (typeof params.name === "string" && params.name.trim()) args.name = params.name.trim();
    if (Number.isFinite(Number(params.pid)) && Number(params.pid) > 0) args.pid = Math.trunc(Number(params.pid));
    if (Number.isFinite(Number(params.limit))) args.limit = Math.trunc(Number(params.limit));
    if (params.allowEmpty === true) args.allowEmpty = true;
    return invoke("process_list", args, { timeoutMs: Math.max(baseTimeout, 8000) });
  }

  /**
   * 0.41.0 演示录制器：一拍「人的手现在在哪儿」。
   *
   * 纯只读 —— 不激活窗口、不派发输入、不动前台；每 350 ms 调一次也不会把人正在做的事搅乱。
   * 回参：`{at, cursor:{x,y}, mouse:{left,right,leftEdge,rightEdge}, foreground, focused}`。
   * `focused` 只给 UIA 拿得到的字段；按钮/列表项常常不抢焦点，所以鼠标两个位一起给回去，
   * 由调用方判「有点击 = 一次点击」（见 src/teach.mjs 的 deriveSteps）。
   */
  async function focusedElement() {
    return invoke('focused_element', {}, { timeoutMs: 4000 });
  }

  /**
   * 屏幕物理分辨率：问后端要 `screen_info`。
   * 因为 see 的图内坐标→屏幕坐标必须按物理像素反算（UIA 矩形与 SetCursorPos 都是物理像素）。
   * 后端内部决定要不要乘 DPI：0.27.3 起以 UIA 桌面矩形为裁判 —— 后端自己已 DPI-aware 时
   * `GetSystemMetrics` 就是物理像素，再乘一次会报出 1.5 倍尺寸（实测 3240×2160）。
   */
  async function screenInfo() {
    return invoke('screen_info', {}, { timeoutMs: 3000 });
  }

  return {
    ready,
    /** 屏幕物理分辨率（见_now 坐标反算 + status 自证）。 */
    screenInfo,
    /** 0.41.0 演示录制器的一拍采样（只读：光标 / 鼠标键 / 前台窗口 / 焦点控件）。 */
    focusedElement,
    /** 当前桌面顶层窗口（0.29.0 · E：routine 的前置条件「这个窗口在不在」用它；也是诊断用）。 */
    windows: listTopWindows,
    find,
    /** MSAA 读字（1.1.47）：自绘界面（DevExpress / Qt / 部分 WinForms）在 UIA 里只剩壳名，文字在 accValue。 */
    msaaFind,
    elementAt,
    focusedInfo,
    /** 按 id 复核一个元素（元素仓库命中时用它代替 find：便宜且能判 STALE_ID）。 */
    elementById,
    /** 2.26.x（未发版）：写动作派发前只读探查目标进程权限（高权限目标 → 调用方停下来向用户要管理员权限）。 */
    targetPrivilege,
    /** 重启后复核：明确区分「目标不是高权限」和「探测失败」。 */
    targetPrivilegeDetail,
    /** 按 id 读控件值（`see wait` 的 element-value 谓词用；只读，不写）。 */
    elementValue,
    /** 2026-12-14 只读问「这个元素能做哪些动作、现在什么状态」（不猜 click，先看清单）。 */
    listActions,
    /** 2026-12-14 按名字执行元素的一个 pattern 动作：只试那一个，不退回点击/键盘，做完读回状态。 */
    performAction,
    activate,
    click,
    type,
    /** 一格一格填明细网格：给「第几行 + 列名 + 要写的字」，写完读回证明（0.87.0）。 */
    grid,
    /** 在候选窗里按文字选一行并点返回（P1；勾选行用真实坐标，不双击）。 */
    pick,
    key,
    scroll,
    drag,
    wait,
    screenshot,
    /** 0.63.0「一把抓」：该 pid 的全部可见顶层窗口拼成一张图（弹层与主窗同图可见）。 */
    screenshotAll,
    ocr,
    launch,
    close,
    /** 宿主窗口（0.62.0）：收起来 / 还回去 / 现在收没收着。金蝶客户端在宿主最小化前不让改单据。 */
    hideHost,
    restoreHost,
    renewHost,
    hostState,
    /** 2026-12-14 不抢焦点地亮出一扇窗口：还原最小化 / 抬 z 序 / 可选置顶，前台不动。 */
    show,
    /** 按 pid 枚举可见顶层窗口（0.63.0）：弹层是独立窗口，主窗口截图看不见它们。 */
    listWindows,
    /** 2026-12-03 剪贴板：读文字（只读）/ 写文字（写完读回自证）。做数据搬运，不动键鼠。 */
    clipboardRead,
    clipboardWrite,
    /** 2026-12-03 进程列表：开工前确认客户端开没开、是哪个 pid（只读）。 */
    processList,
    /** 本次会话正在跟踪的窗口（坐标动作的安全基准）。 */
    trackedWindow: () => trackedWindow,
    /** 蓝框：截图前收起 / 验证后画回（index.js 在验证前后调用）。 */
    clearHint,
    replayHint,
    /** 蓝框现在画在哪（问提示层进程，act status 的自证来源）。 */
    overlayStatus,
    /** Esc 断开控制：装监听 / 解监听 / 清挂起状态 / 立刻中断在跑的动作。 */
    armEsc,
    disarmEsc,
    clearEscStop,
    interrupt,
    releaseInput,
    dispose,
    status,
    /**
     * 预热后端（插件 apply 时后台调一次）：第一次动作不再付 7.2 s 的 PowerShell+UIA 冷启动。
     *
     * 0.90.0：连提示层（Esc 钩子）进程一起预热。它原来要等「本轮第一个写动作」才起，
     * 而它的启动费是现场 Add-Type 编译 C# —— 2026-11-21 实测 1 632 ms（热 arm 1 ms），
     * 首次 type 因此从 1.0 s 变 2.6 s。`warmOverlay` 为 false（用户把 Esc 和蓝框都关了）时只热引擎。
     */
    warm: async () => {
      const warmed = await bridge.warm();
      const wantOverlay = typeof options.warmOverlay === 'function'
        ? options.warmOverlay() !== false
        : options.warmOverlay !== false;
      if (wantOverlay) {
        try {
          await overlay.prepare();
        } catch {
          /* 装饰层起不来不影响预热结论 */
        }
      }
      return warmed;
    },
  };
}

export default createEngine;

/**
 * 「一把抓」的拼图坐标换算（0.63.0，纯函数 —— 台架拿假 panes 就能钉死，不用真截图）。
 *
 * 拼图**没有单一原点**：每扇窗有自己的一块，所以「图内 (ix,iy)」必须先落到 pane，再用
 * `screenRect.x + (ix - paneRect.x) / scale` 换回屏幕像素（`paneRect` 与 ix/iy 同一把尺 = 图内像素，
 * 除以 scale 才是屏幕像素）。
 *
 * 越界**不静默**：回 `{ok:false, code:'PANE_MISS'}` 并带上每个 pane 的图内范围。
 * 「算出来一个落在别处的坐标」比「说没找到」危险 —— 后者只是重试，前者是点错窗口。
 */
export function mapPanePoint(panes, ix, iy, scale = 1) {
  const list = Array.isArray(panes) ? panes : [];
  const s = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 1;
  const px = Number(ix);
  const py = Number(iy);
  if (!Number.isFinite(px) || !Number.isFinite(py)) {
    return { ok: false, code: "PANE_MISS", message: "图内坐标要是数字：给 mapPanePoint(panes, ix, iy)" };
  }
  for (const pane of list) {
    const r = pane?.paneRect;
    if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.y)) continue;
    if (px < r.x || px >= r.x + r.w || py < r.y || py >= r.y + r.h) continue;
    const screenRect = pane?.screenRect;
    if (!screenRect) return { ok: false, code: "PANE_MISS", message: `pane #${pane?.n ?? "?"} 没有 screenRect，拼图不完整` };
    return {
      ok: true,
      pane,
      x: Math.round(screenRect.x + (px - r.x) / s),
      y: Math.round(screenRect.y + (py - r.y) / s),
    };
  }
  return {
    ok: false,
    code: "PANE_MISS",
    message: `图内 (${px},${py}) 不在任何一扇窗里 —— 先看回执里的 paneRect 再给点；别硬猜（猜错就是点到别的窗口）`,
    panes: list.map((pane) => ({ n: pane?.n ?? null, hwnd: pane?.hwnd ?? null, title: pane?.title ?? "", paneRect: pane?.paneRect ?? null })),
  };
}

// 单元测（tools/test-p1-improvements.mjs）直接验判据本身：现场不一定有 WinUI/XAML 窗口可复现。
export { rectMismatch };

// 单元测（tools/test-fixes.mjs）直接验「输入法候选窗」判据：现场不一定装了微信输入法，
// 而 2026-11-17 闸门里它就是拿真名字（WeType Candidate Shadow and Emoji）抢的 windows[0]。
export { isInputMethodWindow };
