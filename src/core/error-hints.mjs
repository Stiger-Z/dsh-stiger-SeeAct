/**
 * error-hints.mjs —— 失败码 → 「下一步」提示的单一真源（F3-errors，2026-12-28）。
 *
 * 四个模型可见面按用途分开；同一码在不同面措辞不同是有意的（不是重复）：
 *   · HINTS          桌面 act / see / run-act 通用（exec.mjs 再导出，保持旧 import 面）
 *   · BROWSER_HINTS  浏览器通道（run-browser.mjs）
 *   · TEMPLATE_HINTS see `template`（run-see.mjs）
 *   · STALE_SCREEN_HINT 画面版本失配回执内嵌（screen-rev.mjs）
 * 文案与键都是模型可见面，逐字冻结；改一处须按设计基线评审，并跑 node tools\test-error-codes.mjs。
 */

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
  // 2026-12-25 · P0 screenRev：画面版本对不上（显式 screenRev 或自动绑定的上次观察）。零键鼠，下一步是重看。
  STALE_SCREEN: '画面在你看过之后变了，或这一版画面核不了：这一步**一个键、一次点击都没发**。重新看一次（act find / element_at / elementValue / see shot / browser snapshot），拿新画面再动手；别拿旧 rev 原样重试，也别换坐标硬点',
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

/** 浏览器通道的失败码 → 下一步建议。 */
export const BROWSER_HINTS = {
  // 0.95.0 打字守卫：不是失败，是「用户在打字，按规矩没抬窗/没点」——别重试，等人停手；他明确要现在做就传 force:true。
  USER_TYPING: '你正在输入，浏览器这一步**没抬窗、也没点任何东西**（默认不抢焦点）。别原样重试：等你停手约 1 秒再做；确实要现在抬/现在点，那一次传 force:true。',
  BROWSER_DOWN: '浏览器没起或调试端口掉了：先 browser({action:"launch"})。',
  BROWSER_START_FAILED: '浏览器起来就退了：多半是 profile 目录被另一个浏览器实例占着；先关掉那个窗口，或换配置 browserProfile。',
  NO_BROWSER: '找不到 Edge/Chrome：配置里填 browserPath 指定可执行文件。',
  NO_TAB: '没有可用标签页：先 browser({action:"open", url:"..."})。',
  NOT_FOUND: '页面上没这个元素：先用 browser({action:"query", all:true, selector:"..."}) 或 text 按可见文字看有什么；元素可能在 iframe 里；如果是浏览器原生弹窗/下载框/文件选择（不在页面 DOM 里），browser 看不见，改用 act / see。',
  POINT_COVERED: '要点的元素被别的元素盖住了：先关掉浮层/弹窗，或传 force:true 硬点。覆盖者是目标自己的子节点（<a> 里的 <span> 这类）已经会自动放行，报这个错说明点下去真会落到别人身上。',
  NO_EFFECT: '点了但页面没任何反应（URL/标题/节点数/文本/勾选状态/对话框数 1.2 秒内全没变）：先 see 一眼（browser 没有截图就用 act/see 看窗口，或 query 看 DOM 有没有变），确认是浮层挡住、按钮没绑定、还是表单校验在拦（那种通常是按钮闪一下）。别接着 wait——等的是一个不会发生的变化。',
  AMBIGUOUS_TEXT: '这段文字没有整条相等的元素，子串命中多个，工具不再替你挑：用 exactText:true（整条相等）、selector、或 nth（第几个）；也可以先 query({all:true}) 把候选列出来看清再点。',
  TIMEOUT: '等超时了：加大 timeoutMs，或先 browser({action:"wait"}) 确认元素出现。',
  PAGE_ERROR: '页面里的脚本报错了：检查 selector/expression 是否存在。',
  NODE_TOO_OLD: '运行插件的 Node 没有内置 WebSocket（需要 22+）。',
  STALE_SNAPSHOT: '编号失效了（页面跳转过，或之后又 snapshot 过）：重新 browser({action:"snapshot"})，用新编号再点。别拿旧编号猜 —— 那可能点到另一个元素。',
  STALE_SCREEN: '页面在你看过之后变了（URL/标题/节点/文本/勾选/对话框对不上 screenRev）：这一步**没点、没输入**。重新 snapshot（或 query / read）看现在的页面，再动手。',
  NOT_VISIBLE: '这个元素当前不可见（折叠 / 隐藏 / 被浮层盖住）：重新 snapshot 看现在的编号，或改用 selector + force。',
  WINDOW_BEHIND: '浏览器窗口没能提到前台，所以这步没做（见行不在用户看不见的窗口里动手）：① 屏幕是不是锁着；② 浏览器是不是最小化/在托盘里；③ 是不是在别的虚拟桌面上；④ 有没有别的程序一直占着前台。把浏览器点一下（让它到最前）再重试；实在不行 shutdown 后重新 launch。',
}

/** `template` 给的错误码 → 一句「下一步」；和 `HINTS` 一样，别让调用方从码里猜。 */
export const TEMPLATE_HINTS = {
  TEMPLATE_FLAT: '这张模板是纯色（方差 0），NCC 没有定义：换一块**有形状**的图标截。',
  TEMPLATE_TOO_SMALL: '模板至少 4×4 像素；太小就多截一圈背景（图标连同边框一起截）。',
  TEMPLATE_TOO_BIG: '模板比搜索区域还大：把 `region` 放大到装得下图标，或重截一张小的。',
  REGION_OUT_OF_IMAGE: '区域跑到窗口外面了：`region` 用屏幕像素，且要在目标窗口矩形内。',
  NO_CANDIDATE: '区域里全是纯色块，找不到可比的东西：先 `shot` 看一眼这块到底是什么。',
};

/**
 * 给模型看的固定提示：说清「没发键鼠」与「下一步该做什么」。
 * 放进回执文本里，不指望调用方去 HINTS 里查。
 */
export const STALE_SCREEN_HINT = '画面版本对不上：这一步**一个键、一次点击都没发**（屏幕没动）。重新看一次（find / element_at / elementValue / shot / snapshot），拿新画面再动手；别拿旧 rev 原样重试。';
