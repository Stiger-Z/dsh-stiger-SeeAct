/**
 * exec.mjs —— core 的执行支撑（0.19.0 抽取第一步）。
 *
 * 内容全部**原样搬**自 `src\index.js`（0.18.1）：运行期状态、引擎/采集的懒启动、屏幕尺寸探测、
 * 空闲自动停、窗口目标换算、共享文本（`short` / `blockersText` / `HINTS`）。
 *
 * 为什么单独一个文件：这些函数 `see` / `act` / `browser` 三条路径共用，而 `run-see.mjs` 已经搬出去了 ——
 * 留在 `index.js` 里就得反向 import，形成环。这里只放「宿主无关」的实现：不碰 ctx、不读日志、不引 config.js。
 * 详见 docs\独立执行端-MCP-设计.md §2.2（抽取四步的第 3 步）。
 */
import { createEngine } from '../engine/uia.mjs';
import { clearLatch, escLatchPath, readLatch, STOPPED_TEXT, StopWatch } from '../engine/esc.mjs';
import { createSee } from '../see/see.mjs';
import { setScreenSize } from '../see/vendor/display.js';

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

/** 失败原因 → 下一步建议（模型看到建议通常一轮就能自我修正）。 */
export const HINTS = {
  STALE_ID: '元素 id 已失效（窗口重建/控件重绘），重新 act({action:"find"}) 再点',
  NOT_FOUND: '没找到。先判通道：浏览器网页（Edge/Chrome）页面内容 UIA 看不见（实测窗口里只返回标题栏/工具栏，页面元素 0 条），改用 browser({action:"open",url}) 按选择器/文字操作；自绘界面用 see({action:"shot"}) 看清后 click ocr:"画面上那几个字"；再换 query / 加 windowTitle',
  // 2026-11-23 实测：金蝶工具条项是 MenuItem，而 click name 默认只找 Button —— 回执必须直接给这条路。
  ELEMENT_NOT_FOUND: '按名字没认到控件：金蝶工具条项常是 MenuItem，而 click name 默认只找 Button —— 先 act({action:"find", controlType:"MenuItem", query:"保存"}) 看候选，再按 id 点；或 click ocr:"保存"',
  // 2026-11-21：按名字填表时认出了不止一个可填控件 —— 工具不猜，回执里列候选，挑一个用 id。
  AMBIGUOUS_TARGET: '按这个名字认出了不止一个可填的框（候选在回执里：名字 + id）：挑一个用 type({id:"…",text:"…"}) 填；分不清就先 see 一张图看准哪个框，别靠重试碰运气',
  WINDOW_NOT_FOUND: '窗口这一层就没匹配上（不是「窗口里没这个元素」）：上面那句里写着**你给的条件**、**当前前台是谁**、**可见窗口的标题**——照那份清单改 windowTitle（按真实标题：记事本叫 Notepad、"金蝶云星空 登录"和"金蝶云星空"是两扇窗），或直接传 windowId / pid 钉住那一扇',
  POINT_COVERED: '那个屏幕点被别的窗口挡住了；有 element id 就用 id 点，否则先把它切到前面',
  OCR_TEXT_NOT_FOUND: 'OCR 里没有这行字（连「近似行」兜底都没命中：两字以上、首字相同、整行只差 1~2 字才会自动降级并标「近似命中」）：把 query 换成画面上真出现的那几个字（看不清先用 see shot + 图看），或加 ocrNth/让它先把界面滚到可见区。**另一种常见原因：光标/选区正压在那串字上**——Windows OCR 会把光标读成一个字母（实测「ZEBRA」被读成「ZEBPuAl」），工具已按 300 ms 间隔重读 3 次来跨光标闪烁相位（同场景实测 5/5 能读到），还读不到就说明这一帧就是花的：先点击别处或按 End 把光标挪开再读',
  WINDOW_MISMATCH: '这个点已经不在你要操作的那个窗口上了（窗口被盖住/前台被抢）；先 act({action:"activate",windowId:"…"}) 再动手，确要点别的窗口就传 allowForeignWindow:true',
  // 1.1.36 坐标点击的点前核对（事故：估的 y=365 落在「销售管理」上，回执照旧「变化：有」）。
  // 三条都是**没发任何输入**就停下了，所以「换着坐标再点一次」永远是错的下一步。
  BLIND_POINT: '坐标点击被拒了，一个键都没发：x/y 是算出来的像素，交出去那一刻就可能已经过期（列表重排、异步填充）。三种改法，按推荐排：①click({ocr:"画面上那几个字"})——坐标由工具当场认字给出，天然不过期；②click({name:"控件名"})，或先 find 拿 id 再点；③确实要点一块**没有字**的像素（画布/空白格/拖拽起点）就显式 allowBlindPoint:true，回执会写明没核对。别原样重试',
  POINT_MISMATCH: '这一点现在不是你要点的那个东西（回执里写着它此刻是什么），这次点击**没有发生**。九成是界面在你读它之后重排了（列表异步填充、行序变了、滚动位置变了）：**不要调坐标**，改用 click({ocr:"那几个字"}) 现认现点；同一个目标只走一遍名字/文字锚，别在 x/y 上反复试',
  POINT_UNVERIFIED: '这一点读不出任何字和控件名（自绘控件常这样），没法核对，所以没点。改用 click({ocr:"…"}) 或 click({name:"…"})；确实要点没有字的像素（画布/空白格/拖拽起点）就显式传 allowBlindPoint:true',
  TARGET_DISABLED: '目标窗口被**同进程的模态对话框**禁用了（WinForms/WPF 弹模态框会给 owner 加 WS_DISABLED），此时系统把输入静默吞掉，所以什么都没发。挡路的是哪个窗口见上一行的名字：先处理它（按它的按钮，或 act click ocr:"确定"），再重复这次动作。这不是坐标问题，也不是引擎坏了。',
  // 2.26.x（未发版）：目标权限高于见行时，唯一主方案是停下来向用户要管理员权限（同意后重启见行 / DSH）。
  // 写动作的回执还有一层前置拦截 ELEVATION_REQUIRED；这里兜住动作已发出、后端才报 UIPI 的情形。
  ELEVATION_REQUIRED: '目标窗口的进程以管理员权限运行，比见行权限高（回执里写着进程名和两边级别）—— **Windows** 的 UIPI 会拦下跨权限的鼠标/键盘输入。这一步**没有点击、没有按键、没有发送任何输入**，不会自动重试，**不重试**、也不要换坐标或换点法再试。必须停下来向用户要管理员权限：问用户「我需要管理员权限，是否同意我将见行（DSH 插件里是整个 DSH）以管理员身份重启后继续？」—— 重启会走 UAC 确认，同意后以管理员身份重启见行 / DSH，重启完成再复核两端权限后继续；用户拒绝就结束这一步，不再劝换方法。网页、接口或 MCP 只是确实无法提权时的备选，不是首选，不要在问用户之前自行切换。不要默认以管理员身份运行。',
  INPUT_BLOCKED: '这次输入是被 **Windows 拦下的**（UIPI），不是坐标错、也不是引擎坏了：目标程序以管理员权限运行，比见行权限高，低权限进程不能往高权限窗口注入鼠标/键盘，UIA 也读不到它的控件树。**换坐标、换点法、重试都没用，不重试**。唯一主方案是提升见行权限：**停下来向用户要管理员权限**，问用户「我需要管理员权限，是否同意我将见行（DSH 插件里是整个 DSH）以管理员身份重启后继续？」—— 重启会走 UAC 确认；同意后以管理员身份重启见行 / DSH 并复核两端权限，拒绝就结束、不再劝换方法。MCP / 接口 / 网页端只是确实无法提权时的备选，不是首选，不要在问用户之前自行切换。不要默认以管理员身份运行。',
  INPUT_UNAVAILABLE: 'Windows 收不到输入（桌面不在可交互状态：锁屏 / UAC 安全桌面 / 远程会话断开 / 屏幕被别的桌面占着）：先把桌面恢复（解锁、在弹出的 UAC 框上点一下、重连远程桌面），再重试这一步。',
  // 0.62.0 宿主窗口：认不出 / 认不唯一都不是「没这扇窗」，是「我不该猜」。
  HOST_NOT_FOUND: '认不出宿主窗口（见行自己待着那扇）：祖先进程链上没有 200×200 以上的可见窗口。用 act({action:"hideHost", pid:…}) 或 windowId 直接指认它 —— 先 act({action:"find", scope:"desktop", controlType:"Window"}) 看有哪些窗口',
  HOST_AMBIGUOUS: '宿主窗口认不唯一（链上有两扇一样大的窗，就不是「谁大谁是谁」）：按回执里的候选挑一扇，用 windowId 或 pid 指认；**不要靠重试解决**，猜错就把别人的窗口收起来了',
  HOST_HIDE_FAILED: '系统拒绝了最小化（ShowWindow 之后窗口还在）：这扇窗可能是别的进程的顶层壳子，别再用它当宿主，改用 pid 指认',
  HOST_GONE: '收起来的那个窗口已经不存在了（程序关了）：没有可还原的东西，收/还这条线就此结束，不用重试',
  // 2026-12-14 `show`（不抢焦点地亮出一扇窗）：闹独立的只有两种 —— 窗口不在了、或者它拒绝不激活的还原。
  // 两条都别重试：第一种要重新拿 windowId，第二种只有 activate（抢前台）或人点一下能过。
  SHOW_FAILED: '窗口亮不出来：ShowWindow(SW_SHOWNOACTIVATE) 与 SetWindowPlacement 之后它还在最小化 —— 这个程序拒绝了「不激活的还原」。别重试；只有两条路：请人在任务栏点一下那扇窗，或改用 activate（会抢前台，做完记得把人的窗口还回去）',
  // 2026-12-14 `performAction`：这两条都是「这个名字不对 / 这个框不该填」，不是引擎坏了 —— 别原样重试、别退回 click。
  ELEMENT_ACTION_UNSUPPORTED: '这个元素没有那条 pattern（回执里列了它支持哪些）。**一个键一个鼠标都没发**：照清单里挑一个名字再来，或先 listActions 问一遍；别退回 click —— click 一定走固定链，正是你想避开的那条',
  ELEMENT_READ_ONLY: '这个控件是只读的（ValuePattern.IsReadOnly），值写不进去、一个字没写。这不是「写失败了重试」而是「这里本来就不让改」：找旁边那个可写框，或把这一步交给人',
  // 0.63.0「一把抓」：按进程数窗 + 按进程拼图（弹层是独立顶层窗口，主窗截图里没有它）
  NEED_TARGET: '要一个进程：给 pid，或给一扇窗的 windowId（uia:hwnd:…）—— 先 act({action:"listWindows", pid}) 看有几扇窗',
  NO_VISIBLE_WINDOWS: '这个 pid 现在没有可见顶层窗口（进程退了？只剩隐藏的宿主窗？）：先 act({action:"listWindows", pid, includeMinimized:true})，或用 see shot 回 scope:"window" 单抓一扇',
  // 2026-12-03 剪贴板 / 进程：都是「等一会儿再来 / 名字打错」这一档，不是引擎坏了。
  CLIPBOARD_BUSY: '剪贴板这会儿被别的程序占着（剪贴板管理器 / 密码管理器 / 远程桌面同步都会抢一下）：隔 1–2 秒再调一次 clipboardRead；连着两次都占着，就让人自己复制一次再读。别在这一步原地循环',
  NO_MATCHING_PROCESS: '没有匹配的进程（name 是子串、pid 要精确）：先核对程序名（认的是 ProcessName，如金蝶客户端是 Kingdee.BOS.XPF.App）；「查不到也算正常」就传 allowEmpty:true。别把它当偶发失败重试',
  CAPTURE_ALL_BLACK: '每扇窗都抓不到画面（PrintWindow 与 WGC 都黑）：用 see({action:"shot", windowId:"uia:hwnd:<n>"}) 单独抓那一扇，或 scope:"desktop" 截整屏',
  // 0.86.0 · D4：前台锁（不是参数错、也不是权限不够）。回执里「怎么办」那三句由 act-helpers 补齐，
  // 这里只留一句最短的：**别用 shell 去 ShowWindow / SetWindowPos 硬抢**（会把人的窗口顺序打乱，抢来也不是真前台）。
  // 2026-12-23：和 NO_FOREGROUND 分开 —— 那是「桌面根本没有前台窗口」（锁屏/UAC 安全桌面/会话非活动），
  // 桌面被占着，后台投递也不会生效，必须先把桌面恢复，别当作前台锁去重试/降级。
  NO_FOREGROUND: '现在没有前台窗口（GetForegroundWindow 为空）：桌面大概率被锁屏、UAC 安全桌面占着，或这个会话不是活动会话 —— 先把桌面恢复（解锁 / 让人在 UAC 框上点一下 / 回到这个会话），再重试这一步。这一下没发任何输入；别换后台投递或坐标硬试（后台投递在锁屏时同样不生效，只会得到「发了但没动」的假象）',
  FOREGROUND_LOCKED: 'Windows 不让它到前台（前台锁）：再 activate 一次、请人点一下它、或改后台读（带 windowId 的 find/status 不用前台）—— 别用 shell 调 ShowWindow/SetWindowPos 硬抢',
  // 老码留一份：0.86.0 之前写进经验库 / 场景里的记录还带着它。
  FOREGROUND_REFUSED: 'Windows 不让它到前台（前台锁）：再 activate 一次、请人点一下它、或改后台读 —— 别用 shell 硬抢',
  TIMEOUT: '超时了；确认目标窗口还在响应，或加 timeoutMs',
  ENGINE_DOWN: 'UIA 后端进程本身起不来/已退出（spawn 失败、pipe 断、进程崩溃）：先 act({action:"status"}) 看是否已重启；连续两次才值得怀疑安装（0.11.4 起后端随包走，vendor\\scripts\\windows-uia.ps1，不再依赖 dsh-computer-use-win）。',
  ACTION_FAILED: '后端确实报错了，但不是引擎死了：看 note/原文，多半是这次动作本身不成立（窗口不在前台、元素过期、坐标被占）。换判据之前先 act({action:"status"}) 确认引擎还活着。',
  ACT_TIMEOUT: '这次 act 超过自己的硬超时仍没返回，工具已主动放弃（不是后端报的错）：先 act({action:"status"})；要前台用 launch({action:"launch", target, activate:true})；按 id 点击/输入是后台投递，不需要窗口到前台。别原样重试。',
  BAD_ARGS: '参数不对，看工具说明',
  // 0.29.0 · D：这不是失败，是「该人上了」。模型看到这句就别再试 —— 停手是对的。
  HANDOVER_REQUIRED: '这一步只有人能过（密码框 / 验证码 / 扫码登录）：**别自己填、别换着姿势重试、别猜验证码**。已经停下来等人接手了，等人做完再继续；要填密码请改用 type({secret:"凭据名"})（值由本机提供，模型看不到）',
  // 0.95.0 打字守卫：不是失败，是「用户在打字，按规矩这一步没动」——别重试，等人停手。
  USER_TYPING: '用户正在输入框里打字，这一步**没动**（没抢前台、没发任何输入，屏幕还是他离开时的样子）—— **别原样重试**：等他停手约 1 秒再做。要是他明确说了「现在就切/现在就点」，那一次再传 force:true；后台动作（按元素 id 的 invoke / 带 windowId 的 find）不用等，照常做',
  // 0.65.0：同一个动作连试 3 次没成 —— 与上面那条（密码/验证码）不是一回事，处置也不同：停手 + 叫人做 + 把人的做法录下来。
  STEP_HANDOVER: '同一个步骤已经连试 3 次没成，工具在出口拦住了（不是新的失败码，就是这一步做不成）：**别换着姿势再试第 4 次**。先 `act({action:"learn",mode:"start"})` 开录（立刻返回、只读不点），在回复里请人在那个窗口里把这一步做完，人做完调 `act({action:"learn",mode:"stop"})` —— 人的做法会推成步骤落盘（`learned\\*.json` + `routine.json`），下次照它做，也能写进知识包',
  SECRET_MISSING: '本机没有这个凭据：让用户用 `SeeAct.exe secret set <名字>` 或设环境变量 SEEACT_SECRET_<名字>，**别改用手写明文**',
  SECRET_UNREADABLE: '凭据解不开（换了机器 / 换了 Windows 用户 / 文件被改过）：让用户重新 secret set 一次',
  SECRET_STORE_BROKEN: '凭据库文件坏了：让用户看一眼 %LOCALAPPDATA%\\SeeAct\\secrets.json（或删掉重录）',
};

/** `uia:hwnd:<hwnd>:pid:<pid>` → 后端要的窗口目标。 */
const WINDOW_ID_RE = /^uia:hwnd:(\d+):pid:(\d+)$/;

/**
 * 把「我要在哪个窗口里找」翻成后端的窗口目标。
 *
 * 为什么必须有这个：UIA 的 find 默认只扫**前台窗口**，前后台切换靠不住；
 * 后端认 `nativeWindowHandle` / `processId`，而 `windowTitle` 只按**真实标题**匹配
 * （中文系统里记事本的标题也可能是英文 "Notepad" —— 2026-11-09 实测：用「记事本」搜会搜出整屏）。
 * `windowId` 是 `launch` 或窗口元素给的 `uia:hwnd:…:pid:…`，最准。
 */
export function windowTarget(args) {
  const target = {};
  const raw = typeof args.windowId === 'string' ? args.windowId.trim() : '';
  const byId = raw ? WINDOW_ID_RE.exec(raw) : null;
  if (byId) {
    target.nativeWindowHandle = Number(byId[1]);
    target.processId = Number(byId[2]);
  } else if (raw) {
    // launch / desktop find 返回的窗口 id 是 `uia:rt:42-<hwnd>`（顶层窗口的 RuntimeId = {42, hwnd}），
    // 子元素是 `uia:rt:42-<hwnd>-…`。以前这里不认，windowId 被**静默丢掉**，动作落到了前台窗口上
    // —— 2026-11-10 实测把 launch 给的 windowId 传给 find，回来的是 DSH 自己的控件树。
    const byRt = /^uia:rt:42-(\d+)(?:-|$)/.exec(raw);
    if (byRt) target.nativeWindowHandle = Number(byRt[1]);
    else {
      const byHwndOnly = /^uia:hwnd:(\d+)$/.exec(raw);
      if (byHwndOnly) {
        target.nativeWindowHandle = Number(byHwndOnly[1]);
      } else if (/^\d{2,}$/.test(raw)) {
        // 2.28.1：裸数字按 **hwnd** 认（与 engine\uia.mjs targetArgs 同一口径）。
        // 0.85.1 起按 pid 认，结果 2026-12-23 r2 真机：模型照抄 `listWindows` 的 `uia:hwnd:6095726`
        // 时丢了前缀写成 `6095726`，被当 pid 去找窗口 → WINDOW_NOT_FOUND，之后的 pick / shot 全废。
        // 回执里 hwnd 只以 `uia:hwnd:<n>` 出现，丢前缀是常态；pid 另有 `pid` 字段，别混用一个数。
        // 后端认不出会报 WINDOW_NOT_FOUND 并把可见窗口清单带回来，不会静默跑偏。
        target.nativeWindowHandle = Number(raw);
      } else if (/^(hwnd|pid)\s*[:=]\s*(\d+)$/i.test(raw)) {
        const m = /^(hwnd|pid)\s*[:=]\s*(\d+)$/i.exec(raw);
        if (m[1].toLowerCase() === 'hwnd') target.nativeWindowHandle = Number(m[2]);
        else target.processId = Number(m[2]);
      }
    }
  }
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
