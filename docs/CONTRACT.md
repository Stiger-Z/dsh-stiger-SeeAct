# dsh-stiger-SeeAct 设计契约（2026-11-09）

> 一个插件同时提供「看」和「动」，工具名 `see` 与 `act`。
> 本文是实现的唯一接口定义：三个文件域各自实现，**不要改别人的文件**。
> 版本：**2.28.9**（2026-12-30）· 逐版记录见 [版本与口径-历史版本.md](../../00、DSH助手/reports/正向设计复审-2026-12-26/卷宗/版本与口径-历史版本.md)；发版口径见 `docs\dsh-stiger-SeeAct-版本与口径.md` §1。
> 历史流水（2.28.6–2.25.1 版本节、0.x / 1.x 版本节与 §5.24 起的旧节）已搬入 [CONTRACT-版本流水.md](../../00、DSH助手/reports/正向设计复审-2026-12-26/卷宗/CONTRACT-版本流水.md)；正文中指向这些历史节的 § 引用（如 §5.37、§5.85）均指该卷宗文件的同名节。

## 0. 为什么这么做（一句话）

`dsh-see-now` 只能看，`dsh-computer-use-win` 只能动、且每次动作后要再花一个回合确认结果。
合并后的价值不在"省一个包"，而在**一次工具调用 = 动作 + 变化验证**：
`act({action:"click", id, verify:true})` 返回「点了 + 屏幕变了没有 + 变在哪块（屏幕物理像素）」，
模型不必自己再截一次图、再猜一次条件。

## 1. 复用边界（都不改上游代码）

| 能力 | 从哪来 | 方式 |
|---|---|---|
| 抓屏 / 差分 / 拼图 / 坐标反算 | `dsh-see-now@0.2.0`（本机已打 P1 坐标补丁） | **vendor 进 `src/see/vendor/`**：直接拷 `capture.js pipeline.js pack.js sheet.js layout.js tiers.js cuts.js png.js tokens.js scale.js binaries.js display.js`；`touch`/binaries 若引用其它文件再补 |
| UIA 查找 / 点击 / 输入 / 等待 | `dsh-computer-use-win@0.5.5` 的 `scripts/windows-uia.ps1 -Persistent` | **spawn 子进程**，stdin/stdout 走 JSON 行；不引 mcp/、不装依赖 |

不 import 别的包、不吃 profile 的 `node_modules`：插件要能在任何 profile 里独立跑。

## 2. 文件域（互斥，只写自己的）

| 域 | 文件 | 负责人 |
|---|---|---|
| A · 动作引擎 | `src/engine/**`、`tools/test-engine.mjs` | 动作引擎队友 |
| B · 看 | `src/see/**`、`tools/test-see.mjs` | 看层队友 |
| C · 插件与集成 | `package.json` `cordis.patch.yml` `icon.svg` `locale/**` `src/index.js` `src/core/**` `src/config.js` `src/verify.mjs` `src/usage-prompt.mjs` `src/version-check.js` `tools/e2e.mjs` `README.md` `docs/**` | Lead |

## 3. 模块 A：`src/engine/uia.mjs`

```js
export function createEngine(opts?: { psPath?: string; timeoutMs?: number }): Engine

// 0.95.0 起 createEngine 另认三个**活设置**（可以传函数，改完立刻生效；默认值 = 用户定的「不抢焦点」）：
//   typingGuard?: boolean | () => boolean        // 默认 true：人正在输入时不抢前台、不发真实输入
//   typingGuardQuietMs?: number | () => number   // 默认 1200（200–10000）：最后键鼠在这段时间内 = 人还在打
//   typingGuardWaitMs?: number | () => number    // 默认 2500（0–60000）：先等这么久盼人停手；0 = 立刻回 USER_TYPING

// Engine —— 所有方法都收 `nativeWindowHandle` / `processId`（也认 `pid` / `windowId`）作为窗口目标。
// 窗口目标不是「找谁」而是「我认定是哪个窗口」：带目标的坐标动作会做归属校验。
{
  ready(): Promise<void>              // 起 PS 常驻并完成握手；二次调用幂等
  find({ query, windowTitle?, within?, maxResults?, controlType?, viewMode? }): Promise<{ items: Element[], truncated: boolean }>
  elementAt({ x, y }): Promise<{ element: Element | null }>   // 屏幕点 → 元素（点击前的零成本核对）
  activate({ nativeWindowHandle? | processId? | id? }): Promise<{ ok, activated, via, window, focusedNow, error? }>
  click({ id?, x?, y?, button? = 'left', clickCount?, allowForeignWindow?, activate? }): Promise<ActionResult>
  type({ id, text, activate?, clear? = true }): Promise<ActionResult>   // 先落焦点、清空（默认）再打、打完读回
  key({ id?, keys, anyWindow? }): Promise<ActionResult>       // keys: string[]，如 ['ctrl','a']
  scroll({ id?, x?, y?, deltaY, deltaX?, allowForeignWindow?, activate? }): Promise<ActionResult>
  drag({ x, y, toX, toY, steps? = 18, button? = 'left', allowForeignWindow?, activate? }): Promise<ActionResult>
    // 按住 → 沿 path 逐点移动 → 松开（UIA 没有拖拽模式，自绘画布只能靠真轨迹）
  wait({ id?, query?, text?, timeoutMs? }): Promise<{ ok: boolean, elapsedMs: number, element?: Element, error?, note? }>
  screenshot({ nativeWindowHandle? | processId?, scope?: 'desktop'|'window', maxWidth?, activate? })
    : Promise<{ ok, path, method, bounds: Rect, imageScale, width, height, occludedPossible?, windowCaptureFailed?,
                modalBlockers?: Blocker[] }>
  ocr({ ...同上, query?, maxLines? })
    : Promise<{ ok, source, text, lines, lineCount, matched, image, imageBounds, imageScale, modalBlockers?: Blocker[] }>
  launch({ target, args? }): Promise<{ ok: boolean, windows: Element[] }>
  close({ id?, pid? }): Promise<ActionResult>
  show({ nativeWindowHandle? | processId? | windowTitle?, topmost? }): Promise<ActionResult>
    // 只动可见性与 z 序（SW_SHOWNOACTIVATE + SWP_NOACTIVATE）：前台窗口与键盘焦点都不碰；
    // topmost:true 置顶 / false 撤置顶（都不抬前台）；空手 BAD_ARGS、认不出 WINDOW_NOT_FOUND（都不猜）
  trackedWindow(): { id, nativeWindowHandle, processId, name } | null   // 最近一次的「认定的窗口」
  dispose(): Promise<void>            // 杀 PS 进程；之后可再次 ready()
}

// Element
{ id, name, automationId?, controlType?, className?, rect: {x,y,w,h}, center: {x,y},
  enabled: boolean, offscreen: boolean, processId?: number, nativeWindowHandle?: number,
  value?: string|null, focused?: boolean, patterns?: string[] }

// ActionResult
{ ok: boolean, error?, method?: string, element?: Element, point?: {x,y}, note?: string,
  // 坐标动作的归属披露
  pointOn?: { name, controlType, processId, nativeWindowHandle }, fallback?: boolean,
  // type 的实情
  focusVia?: 'uia:SetFocus'|'…+center-click'|'none', targetFocused?: boolean,
  verifiedBy?: 'value-readback'|'value-readback-unavailable', verified?: true|false|null, valueLength?: number,
  exact?: boolean,                         // type：框里**只有**要写的那串字（替换成功）；verified 允许 includes()，它不
  readbackTries?: number,                  // type：读回试了几次（WinUI/WPF 落值有延迟，一次读会读到半截）
  cleared?: boolean,                       // type：先在控件里全选过（旧值被整体替换，不是叠加）
  // drag 的实情
  from?: {x,y}, to?: {x,y}, points?: number }

// Rect = { x, y, w, h }（屏幕物理像素，整数）；`screenshot` 的 `imageScale` = 图内像素 / 屏幕像素

// Blocker —— 同进程模态窗（WinForms/WPF 弹模态框会给 owner 加 WS_DISABLED）
{ hwnd: number, title: string, x: number, y: number, w: number, h: number }
```

要求：

- 元素 id 直接用 PS 引擎给的（即 CU 里的 `uia:rt:…`）；**引擎自己不管缓存**，找不到就让 `click({id})` 返回 `ok:false, error:'STALE_ID'`，由调用方重新 `find`。
- 所有方法**永不抛**：内部异常 → `{ ok:false, error }`（`find` 失败返回 `{items:[], truncated:false, error}`）。
- 单次调用超时（默认 8s）→ `{ok:false, error:'TIMEOUT'}`；PS 进程死了要能自动重启一次再试。
- `rect` 统一成屏幕物理像素整数；`within` 用同一坐标系过滤（相交即算命中，按中心点距离排序）。
- `find` 的 `query` 支持空串（= 列出窗口内全部可交互元素，限 `maxResults`）。
- **归属校验（2026-11-09 加）**：带窗口目标的 `click`/`scroll` 坐标动作，先 `element_info` 查这个点属于谁；跨进程 → 抛
  `WINDOW_MISMATCH`（除非 `allowForeignWindow:true`）。同进程弹层被盖 → 去掉窗口目标重试一次（`fallback:true`）。
  没有显式目标时用 `trackedWindow()`（`find` / 元素动作 / `launch` 都会更新它）。`key` 既无 `id` 又无目标时
  必须 `anyWindow:true`，否则 `BAD_ARGS` —— 拒绝「打给当前前台」这条危险路径。
- **type 不报「打过了」**（2026-11-09 加）：先 `focus`（UIA `SetFocus`，失败则点元素中心）→ `element_info` 复核
  `hasKeyboardFocus` → 打 → 读回 `value`（密码框只报长度、不回显内容）→ `verified`。读不到值就标
  `value-readback-unavailable`，**不许**说成功。
- **`screenshot` / `ocr` 是「看清」的正路**（2026-11-09 加）：默认按窗口矩形抓（`scope:'window'`），1:1 或按
  `maxWidth` 等比缩，`imageScale` 用来把图内像素换回屏幕像素；窗口抓不到（最小化/隐藏）才退整屏并标
  `windowCaptureFailed`。拼图管线（`watch`）用于「看变化」，不再承担「看清字」。
- **`ocr` 认字前先把小字放大（2026-11-16 加，0.50.0，§5.85）**：`Windows.Media.Ocr` 在 11–13 px 的中文上会把
  「试用剩余 30 天」认成「试 牛 余 30 天」、「AI见行」认成「A 》 见 行」。后端 `Expand-ImageForOcr`
  （`vendor/scripts/windows-uia.ps1`）先用 GDI+ `HighQualityBicubic` 放大 2 倍再 OCR，词框坐标按
  `scale × factor` 折回屏幕；总像素封顶 12 M（整屏 / 大窗口按需降到 ≥1.25 倍，低于 1.25 倍就不放大）。
  回执多一个 `ocrImageScale` = OCR 那张图相对屏幕的放大比：**> `imageScale` 说明放大过**；= 1 说明没放大
  （大图封顶或放大失败）。同一帧 22 个界面词实测读对 8 → 17 个；`ocr` 热耗时 ≈1.0 → ≈1.1 s。
  回归：`node tools\test-ocr-scale.mjs`（自起 WinForms 小字窗口，钉住「试用剩余」认对 + `ocrImageScale≈2`
  + 词框落在窗口里）。
- **模态挡路要说出来（2026-11-10 加，P0-1）**：真实输入（`click`/`type`/`key`/`scroll`/`drag`）发出去之前，
  后端调 `Get-ModalBlockers`（`IsWindowEnabled(target)` 一次 syscall + 同 pid 可见顶层窗）判断目标是否被
  **同进程模态对话框**禁用。被禁用时**不发输入**，抛 `TARGET_DISABLED` 并在消息里点名挡路的窗口（标题 + 矩形）；
  `force:true` 才硬发。理由：这种输入会被系统静默吞掉，"点了没反应"以前只能靠人猜；而 PrintWindow 只画目标
  窗口自己，**模态框根本不在截图上**（2026-11-10 金蝶 BOS 实测，挡了约 10 分钟）。
  `screenshot`/`ocr` 的结果里回 `modalBlockers`，让「看图的人」也知道图上缺一块。
- **`type` 默认先清空（2026-11-10 加，P0-3）**：写之前先 `ctrl+a` 全选，后端的写入路径（`EM_REPLACESEL` /
  剪贴板 / `SendInput`）都按「替换选区」写，所以旧值被整体换掉而不是叠加（实测踩过 `文审核人文本`）。
  全选失败不阻断写入：`cleared` 缺省、`note` 明说「可能叠加」，读回校验照旧。`clear:false` 保留追加语义。
  **`verified` 不等于「替换成功」**：它允许 `value.includes(text)`（有些控件会留前后缀），所以「新值叠在旧值后面」
  也会算 `verified:true`。要判替换看 `exact:true`（框里只有这串字）。
  **读回要重试**：WinUI/WPF 的输入先排队再落值，打完立刻读会读到半截（实测：写 `NEW` 读到 2 个字符 → 误报不一致，
  调用方白重打一次）。`match:false` 时最多重读 3 次（间隔 140 ms），重试次数见 `readbackTries`。
- **`sendinput` 逐字发、没有 id 也能自证（2026-11-12 加）**：`SendUnicodeText` 一次发整串会被 WinUI 3 / XAML
  类控件吞字（实测 Win11 记事本：`abcdef` 落 `ab`，13 字落 1 字；同一批在 WinForms 里正常），改成
  **逐字 SendInput + 2 ms 间隔**（≈15 ms/字，200 字 ≈3 s）。闭环读回同时从「只对 clipboard/auto」扩到全部方法：
  没有元素 id 时读**目标窗口里当前有焦点的那个文本控件**（`Get-FocusedTextControlInWindow`：ControlType.Id
  50004/50030 + 同进程；必须在 `Complete-Input` 还回前台**之前**读，否则焦点已回到别的程序），后端回 `verifyValue`，
  引擎折算成 `verifiedBy:"focused-value-readback"` + `verified`/`valueLength`，不一致给 `readback mismatch`。
  密码框（`IsPassword`）跳过读回并在 `note` 里写明 —— 不再有「sendinput 一律不校验」的盲区。
  **包内回归（2026-11-12 加）**：`tools\test-input.mjs` + `tools\probe-window.ps1` —— 自己起一个 WinForms 探针窗
  （里面两个 TextBox：`AccessibleName='单行输入'` 与密码框 `'密码框'`，不用用户桌面上的任何程序），在它的 `TextChanged` 里把**控件真实内容**
  写进临时目录的 `probe-state.json`，**不经过 UIA 读回**。13 条断言双层判据：引擎回执（`verified`/`verifiedBy`/
  `valueLength`）+ 控件自述（真进了几个字、顺序对不对）。探针窗口 `windowsHide:false` 才有 UIA 子树（隐藏启动
  `scannedNodes=0`）、控件必须 `AddRange` 到窗体、多行 TextBox 在 UIA 里是 `Document` 不是 `Edit`、WinForms 单行框上
  `ctrl+a` **不选中**（所以用例全走 `clear:false` 追加语义）。**追加的读回判据**：`clear:false` 时旧值还在，
  `focused-value-readback` 改成「以这段字结尾」，否则会误报 `readback mismatch`。
- **`drag` 是唯一能拖的路（2026-11-10 加，P0-2）**：UIA 没有拖拽模式，自绘画布（BOS 控件面板 → 表单、
  DevExpress 布局器、流程/甘特设计器）只能发真鼠标轨迹。`x,y → toX,toY` 展开成 `path`（默认 18 个中间点，
  25 ms 一点）：**先按下再移动**才触发拖拽，直接 MoveTo 终点再按下不算。起终点都做归属校验（跨进程 →
  `WINDOW_MISMATCH`，除非 `allowForeignWindow:true`）。
- **`force:true` 的边界（2026-11-10 实测）**：它只跳过「目标被同进程模态窗禁用」这一道判断，**不能**让输入
  真的落进被禁用的窗口（系统照样吞）。实测硬发时后端在「激活那个禁用窗口」这一步报 `STALE_ID` —— 那不是守卫
  的问题，是禁用窗口本来就不接受输入。它的正当用途是「守卫判断错了」（例如输入其实走不受禁令影响的通道）。

## 4. 模块 B：`src/see/see.mjs`

> 同域还有 `src/see/ocr-match.mjs`（0.11.10 起）：OCR 结果的**纯函数**匹配层 —— 归一 `squeezeText`、
> `editDistance`、`ocrTolerance`、容错词窗 `fuzzyWordRuns`、近似行 `approxLineHit`、四路汇总 `collectOcrHits`。
> 不碰引擎、不碰窗口、无副作用，回归是 `tools/test-ocr-match.mjs`（17 条、0.1 s）。
> 从 `src/index.js`（2 253 行）搬出 189 行后，宿主入口只负责接线；`index.js` 不再转出口这些函数。

```js
export function createSee(opts?: {
  quality?: 'low'|'standard'|'high'|'ultra',   // 默认 'low'
  fps?: number,                                  // 默认 12
  ffmpegPath?: string,
  maxWaitSec?: number,                           // 单张图最多攒多久，默认 8
}): See

// See
{
  start(): Promise<void>                       // 起采集（幂等）
  watch({ seconds?, untilChanged? }): Promise<Sheet>   // seconds = 阻塞上限，默认 3
  process({ seconds?, maxSheets? }): Promise<{ watched, total, text, sheets }>  // 等满一段、一次交多段（2.2.0）
  peek(): Promise<Sheet | null>                // 有现成的就返回，不等
  stop(): Promise<void>
  status(): { running: boolean, fps: number, quality: string, screen: {w,h}|null, frames: number, uptimeMs: number }
  setQuality(q): void
}

// Sheet —— 一次交付
{
  w, h,                       // 拼图尺寸（含底部音轨条）
  png: Buffer,                // PNG 字节，调用方负责 attach
  text: string,               // 交付文本：第一段 = 「屏幕 …」行，随后每帧一行 `@(px,py) 每图素 X.XXpx`，再来一行变化摘要
  cells: [{ px, py, pw, ph, tier, sx, sy }],
  screen: { w, h } | null,
  frames: [{ t: number, tier: number, changed: boolean, bbox: Rect|null }],  // bbox 用屏幕物理像素
  changeBBox: Rect|null,      // 本张图所有变化区域的并集（屏幕物理像素）
  changed: number             // 有变化的帧数
}
// Rect = { x, y, w, h }（屏幕物理像素，整数）
```

要求：

- **不复用 see-now 的 index.js**（那个文件 82 KB，捆着声音/陪看/悬浮窗/offload）。只写一个薄 facade。
- 坐标文本必须和 P1 补丁一致：`屏幕 1920×1080（物理像素）· 屏幕坐标 = @原点 + 图内坐标 × 每图素`，每帧 `@(px,py) 每图素 4.81px`。
- 变化 bbox 从差分网格换算：`changeLog` 是 64×36 网格（每格 = 屏宽/64 × 屏高/36），把命中格换算成屏幕 px 并合并成一个矩形。
  拿不到就返回 `null`，**不要编**。
- `watch` 语义：无变化也要在 `seconds` 内返回一张；`untilChanged:true` 时提前到"出现变化"就返回。
  （曾经有过 `minFrames` 参数，2026-12-01 删掉：管线一张图要攒 ≥3 帧**且**距首帧 ≥15s 才 flush，
  「15 秒内攒够 3 帧」不可能，它只会静默等满超时 —— 别再加回这类不生效的旋钮。）
- `process` 语义：**等满** `seconds` 再一次性交付（不是轮询 watch）；交付张数按 `maxSheets` 均匀抽（首尾优先，
  不是 slice），所以结尾的成功/报错不会因为超张被丢掉。一张图 ≈222 token。
- 采集停止后 `watch/peek` 返回 `null`，不抛。

## 5. 模块 C：工具面（Lead 实现）

```
see({ action: "watch"|"peek"|"shot"|"ocr"|"stop"|"status"|"config", seconds?, quality?, fps?,
          windowId?, windowTitle?, pid?, scope?, maxWidth?, query?, image?, maxLines?, activate? })
  → 图 + 文本（不额外解释）
  watch / peek：变化拼图（看变化）
  shot：一张按窗口裁剪的图（看清字、量坐标）；文本给 `屏幕坐标 = 图内坐标 ÷ 比例 + (x,y)`
  ocr：Windows OCR 的文字行 + 屏幕坐标 + `query` 命中的词（自绘界面上 UIA 看不见的字）

act({
  action: "find"|"msaa"|"element_at"|"elementValue"|"listActions"|"performAction"|"activate"|"click"|"type"|"grid"|"key"|
          "scroll"|"drag"|"wait"|"launch"|"close"|"show"|"hideHost"|"restoreHost"|"listWindows"|
          "clipboardRead"|"clipboardWrite"|"processes"|"status"|"arm"|"flow"|"learn",
  id?, x?, y?, toX?, toY?, steps?, query?, text?, keys?, deltaX?, deltaY?, target?, args?, pid?, windowId?, windowTitle?,
  within?, maxResults?, controlType?, timeoutMs?,
  // —— 2.28.3 grid 只读：按条件找行 / 一次读多列 / 整行 ——
  where?, columns?,     // grid 只读：where {完整列名:"值"} 逐字相等找唯一行（0→ROW_NOT_FOUND、多→ROW_NOT_UNIQUE）；columns 一次读多列（缺一列整体 COLUMN_NOT_FOUND）；都不给读整行 values（表头名→值）
  activate?,            // launch 之外也认：动手前先把目标窗口提到前台
  topmost?,             // show：true 置顶 / false 撤置顶（都不抬前台；不给就不动 z 序级别）
  allowForeignWindow?,  // 坐标点击 / 拖拽：允许落在别的程序的窗口上（默认拒绝）
  force?,               // 目标被同进程模态窗禁用时仍发输入（默认拒发并报 TARGET_DISABLED）
  // —— 2.20.0「一次把值带回来」与「按名执行 pattern」 ——
  withValue?,           // find：顺手把每个命中的当前值带回来（ValuePattern；掩码/密码框只报掩码，内容不返回）
  pattern?,             // performAction：invoke / toggle / select / expand / collapse / scrollIntoView / setValue / selectText
  prefix?, suffix?,     // performAction(selectText)：同一段字出现多次时，用紧前 / 紧后的几个字点明是哪一处
  clear?,               // type / click+text：写之前是否先清空（默认 true）
  anyWindow?,           // key：允许打给当前前台（默认拒绝）
  verify?, verifyMs?,   // 动作后顺手看变化：默认 true（click/type/key/scroll/activate）
  expect?,              // 0.11.8：动作后要出现的文案；结果里 give found=in-change/outside-change/found/absent
  // —— 0.4.0「按字点」：click 不给 x/y 时，用 OCR 词框算落点（坐标不再由模型算）——
  ocr?,                 // 要在屏幕上找的字（按词匹配，不按行；找不到 → OCR_TEXT_NOT_FOUND，绝不乱点）
  ocrAnchor?,           // "center"（默认）| "left" | "right"：落在词框的哪一侧
  ocrNth?,              // 第几处命中（1 起；默认 1）
  dx?, dy?,             // 词框 → 真正控件的固定补差（像素）：两者都永远是不加/不减模型自己算的坐标，直接加到落点上
  // —— 0.11.8「drag 按字锚定」：起终点都能用 OCR 词框，不用自己算像素 ——
  from?: { ocr?, x?, y?, dx?, dy?, ocrAnchor?, ocrNth? },   // drag 起点（顶层 ocr 也算起点）
  to?:   { ocr?, x?, y?, dx?, dy?, ocrAnchor?, ocrNth? },   // drag 终点
  overlay?              // 是否显示整屏蓝框提示层（默认按配置开）
})
  → 文本一行结果；verify 时追加「变化：有/无 · 区域 屏幕(x,y,w,h)」；有 expect 时再追加归因
  → 按字点时 meta 额外给 `ocrMatch`（命中的词、词框 box、候选处数；放宽匹配时 fuzzy/distance）与 `point`（实际落点）
  → 按字匹配口径：不分大小写；一次读不到不算没有，**自动重读最多 3 次**（间隔 **300 ms**，为跨过约 530 ms 的
光标闪烁相位；150 ms 两次采样会落在同一相位上等于没重读），失败时带 `ocrTries`（真读次数，失败恒为 3）与
「扫了 N 行字 · 读了 M 次」；失败建议里点名「光标/选区压着那串字」这个已知诱因
  → **任何命中即停**（精确 / 容错 / 近似都算命中）：0.11.11 实测 100 帧（台架三类查询各 20 帧 + 记事本光标压在词上 40 帧）
      里，首帧落到 approx/fuzzy 之后**没有一帧升级成精确**、框也没漂过 → 「近似命中后再补读一次换更准的框」收益为 0，
      不做（那 300 ms 是纯亏）。重读只服务「首帧空读」（重绘/粘贴还没落地）。
  → 匹配四路（0.11.9 起）：① 后端词组 ② 本端精确词窗 ③ 本端容错词窗（编辑距离） ④ **近似行**（仅当前三路全落空）：
     两字以上、**首字完全相同**、整行去空白后长度差 ≤1、整行编辑距离 1~2（≤2 字放宽 1）→ 命中并标
     `ocrMatch.degraded="line-approx"` + `fuzzy:true` + `distance`，文本写「近似命中：整行相似、首字相同 N 字」；
     首字不同 / 长度差 ≥2 / 只差整行里凑出来的相似 → 一律不降级（`OCR_TEXT_NOT_FOUND`）。
  → drag 按字时 meta 额外给 `ocrAnchors.{from,to}`（起点/终点各自的词框）
  → find 发现元素矩形越出窗口时给 `rectSuspect`（count/total/worst + 说明），文本带 `⚠ rectSuspect：…`
```

**「按字点」在自绘界面上的实测口径（0.4.0，金蝶网页版）**：单选圈这类控件**点标签无效**，必须点圈心；
`ocr:"收料" ocrAnchor:"left" dx:-30 dy:-17` 把词框 `937,369 24×11` 打到圈心 `911,358`，页面当场切到该单据。
判据一定要用页面自证（例如「转换规则」的值变了），**不能拿「点击没报错」当成功**；
也不要「到处试 dx/dy」——试错会点到相邻行，生成另一种单据，后面全红。
复跑：`tools\test-kingdee.mjs`（12 步）。

关键设计（这就是"优化的操作界面"）：

1. **find 返回带 `id` 和 `center` 的紧凑列表**（默认 12 条，按"可点性"排序），而不是整棵树。
2. **每个动作都能 `verify`**：动作后调 `see.watch({seconds:0.6, untilChanged:true})`，
   把 `changeBBox` 写进返回文本；`verify:false` 时完全不碰采集（不启动 ffmpeg）。
3. **click 支持 `id` 优先、`x,y` 兜底**；有 `id` 时先走 UIA invoke/pattern，失败才降级坐标点击。
4. 动作失败一律返回结构化原因（`STALE_ID` / `POINT_COVERED` / `WINDOW_MISMATCH` / `TARGET_DISABLED` /
   `FOREGROUND_REFUSED` / `NOT_FOUND` / `WINDOW_NOT_FOUND` / `TIMEOUT` / `BAD_ARGS`），并在文本里给下一步建议
   （如 `WINDOW_MISMATCH` → 先 `activate`，`TARGET_DISABLED` → 先处理那个模态框）。
   `WINDOW_NOT_FOUND`（0.11.8）专指**窗口这一层**没匹配上（标题/pid/hwnd 打错、窗口已关）：后端把「你给的
   条件 + 当前前台标题 + 最多 6 个可见窗口标题」一起带回，且此类失败不重试；`NOT_FOUND` 只留「窗口对了、
   里面没这个元素」。
   0.85.2 再拆两个码（以前都落进 `ACTION_FAILED`，回执只剩一句「后端报错了」）：
   `INPUT_BLOCKED` = 输入被 **Windows UIPI** 拦下（目标进程完整性级别比见行高，例如以管理员身份运行的金蝶桌面客户端）：
   后端原文里写着目标进程名、pid 和两边级别（`0x3000` vs `0x2000`），回执必须原样带出 —— 换坐标重试不会好；
   `INPUT_UNAVAILABLE` = 桌面不在可交互状态（锁屏 / UAC 安全桌面 / 远程会话断开），先恢复桌面再重试。
   2.26.x（未发版）起权限口径升级并新增 `ELEVATION_REQUIRED`（**写动作派发前**的硬拦截）：`runAct` 在派发
   `click` / `type` / `grid` / `key` / `scroll` / `drag` / `close` / `performAction` 之前只读探查目标进程权限
   （`engine.targetPrivilege` → 后端 `target_privilege`）；目标比见行高就整条不派发、不 verify，回
   `ELEVATION_REQUIRED`（`meta.target{pid,process,integrity,selfIntegrity}`），文案说清「这一步没有执行，没有点击、
   没有按键，也不重试」。`INPUT_BLOCKED`（后端逃生）同样改为唯一主方案：**停下来向用户要管理员权限**，
   问用户「我需要管理员权限，是否同意我将见行（DSH 插件里是整个 DSH）以管理员身份重启后继续？」；
   重启会走 UAC，同意后重启并复核两端权限，用户拒绝就结束；独立版有界面时由顶部告警的按钮发起（见本文件顶部
   「管理员重启入口（第二纵切）」），DSH 插件不接管宿主，只给手动关闭整个 DSH 再以管理员重新打开的步骤。
   MCP / 接口 / 网页端只是确实无法提权时的备选；不默认以管理员身份运行。**禁止再推荐降低目标权限或
   `kd-launch.ps1`**（后者只作产品启动主客户端的内部优化）。
   0.95.0 再加一个**不是失败**的码：`USER_TYPING` = 人正在输入（系统最后一次键鼠在 `typingGuardQuietMs`
   内，默认 1200 ms），这一步**没抬窗、没发任何输入**，先等过 `typingGuardWaitMs`（默认 2500 ms）才回。
   守卫默认开（`typingGuard:false` 整段关），越过只有显式 `force:true`；它不计入交接 / 接管计数
   （`src/core/handover.mjs` 的 `NOT_A_TRY`），提示词里也明说「别原样重试，等人说完」。后台路
   （UIA invoke / PostMessage）不经过守卫 —— 只有需要抢前台或发真实输入的路径才判断。
   `launch` 0.85.2 起多一个字段 `elevatedTarget{elevated,pid,process,integrity,selfIntegrity}`：从普通权限的见行
   启动 `highestAvailable` 的程序（金蝶 `Kingdee.BOS.DeskClient.Shell.exe`）会得到 0x3000 的进程，
   启动那一刻就说明，别等点了几次都被拦；`see shot` 的 `window` 元信息补 `minimized` / `visible` / `elevated` +
   两边级别，回执按真原因说「目标最小化了」或「目标权限比见行高」，不再一律写成「可能被别的窗口挡住」。
5. **每个动作先证明"做的是那件事"**（2026-11-09 加）：`activate` 报 `activated` + `focusedNow`；坐标动作报
   `pointOn`（这个点是谁的窗口）；`type` 报 `focusVia` / `targetFocused` / `verified` + 读回长度。
   「屏幕变了」与「填对了」是两件事，两件都要说。

### 5.1 模块 D：`src/engine/browser.mjs`（0.7.0，网页走 CDP）

为什么单独一条通道：Chromium 默认不把无障碍树交给 UIA（实测 Edge 157 上 `act find` 对网页返回 0 条），
所以网页控件对 UIA 等于不存在，只能截图 + OCR + 估坐标 —— 精度问题的根在这里。
`browser` 改成跟浏览器自己的调试接口（CDP）说话：元素位置是浏览器算好的布局框，点击是浏览器派发的真实输入事件。

```
browser({
  action: "launch"|"attach"|"open"|"tabs"|"use"|"query"|"hover"|"click"|"type"|"keys"
        | "read"|"wait"|"shot"|"eval"|"close"|"shutdown"|"status",
  selector?, text?, exactText?, nth?,   // 定位：CSS 选择器优先，其次可见文字（取最内层可见元素）
  value?, clear?, commit?, keys?,       // type 写什么、写完是否失焦提交（默认 true）；keys 组合键
  url?, newTab?, tabId?, index?, urlContains?,
  limit?, all?, force?, button?, clickCount?, dx?, dy?,
  expression?, fullPage?, html?, timeoutMs?, port?
})
  → 文本一行结果 + meta（矩形、落点、URL、读回值、是否跳转、被谁盖住、relation、autoForced）
```

实现口径（写死，别再发明）：

1. **一条 tab 一条 WebSocket** 到 `/devtools/page/<id>`；不搞 sessionId 复用，简单且互不干扰。
2. **点击 = `Input.dispatchMouseEvent`**（pressed/released 两次）落在布局框中心 —— `isTrusted:true`，
   而 `element.click()` 是 `false`（很多站点会忽略它）。**落点归属在解析那一趟就算好**（`RESOLVE_FN` 里
   `elementFromPoint` + 包含关系 → `relation` = `self` / `descendant` / `ancestor` / `other`）：
   `descendant`（覆盖者是目标自己的子节点，如 `<a>` 里的 `<span>`）**自动放行**并报 `autoForced`；
   其余非 `self` 一律 `POINT_COVERED`（`force:true` 才硬点）。`query` 也回同一组字段 —— 探针阶段就知道会不会被拒。
3. **写入 = 聚焦（点中心或 `focus()`）+ `Input.insertText` + 默认失焦提交**（0.9.0）：`commit !== false` 时对
   `document.activeElement` 调 `blur()`（触发框架的 change，金蝶/ExtJS/Kendo 的字段模型只在这一步收值），
   然后从**元素本身**读回当 `verified`；`commit:false` 保住焦点（下一步要按键时用）。`clear` 先全选删除。
4. **键盘 = `Input.dispatchKeyEvent`**，`ctrl+a` 这类组合走 `commands`。
5. **元素解析在页面里做**（`RESOLVE_FN` 字符串注入）：穿透 shadow DOM、只留可见元素、按文字命中后取最小祖先、`scrollIntoView` 后量矩形。
6. **登录由模型自己完成**（0.7.1 改口径）：遇到登录页就 `query` 找框 → `type` 填账号密码 → `click` 提交 → `wait({urlContains})` 或 `wait({text})` 验收；登录态存在这份 profile 里长期复用。**只有验证码/短信/扫码/硬件钥匙才叫用户**。`wait` 的判据有四种：`selector` / `text` / `expression` / `urlContains`。
7. **启动方式**：`msedge/chrome --remote-debugging-port=<空闲端口> --user-data-dir=<独立 profile>`；
   端口从 0 起（自动挑），`/json/version` 轮询就绪（80×250 ms）。Chromium ≥136 不许默认 profile 开调试端口 → 必须独立 profile。
8. **只杀自己起的进程**：`taskkill /PID <pid> /T /F` 后轮询端口关闭；`attach` 接管的浏览器不杀。
9. **Esc 门禁与 `act` 同一套**：写动作在 `readStop → armEsc → race(动作, 停止事件)` 里跑。
10. **通道协调（0.8.0）**：失败结果必须给出下一跳，而不是让人继续在同一条通道里猜 ——
    `act` 0 条 / `NOT_FOUND` → 提示「网页转 `browser`；自绘界面 `see({action:"shot"})` 看清后 `click ocr:"…"`，再换 query/windowTitle」；
    `browser` `NOT_FOUND` → 提示「`query all:true` 看有什么 / 可能在 iframe / **原生弹窗、下载框、文件选择不在 DOM 里，改用 `act`**」。
    验收：`selftest` 断言 act 0 条提示里同时出现 `browser` 与 `ocr`；`test-browser` 第 20 步断言 browser `NOT_FOUND` 提示里出现 `act`。
    完整分流表在随包手册 `docs\驾驶手册.md`（0.12.0 起从技能 `seeact-drive` 搬进来；见 §5.4）。
11. **两处框架坑修在工具里（0.9.0）**：① 覆盖者 = 目标自己的子节点 → 自动放行（`autoForced:"descendant"`），
    `ancestor` / `other` 仍拒；② `type` 默认 `blur()` 提交并把失焦后的值读回。回归 `test-browser` 21 → 25 步
    （新增：子节点自动放行 / 无关浮层仍拒 / 失焦提交 change 真触发 / `commit:false` 保焦点）。

实测（`tools/test-browser.mjs`，Edge 157）：26×16 小链接报 26.0×16.0、中心 (37.0,90.9)；点击后页面事件里
`isTrusted:true`；20 次 DOM 查询 16 ms；启动到端口可用 0.8~2.4 s。25/25 全绿（2026-11-09）。
### 5.2 屏幕基准：一个数、带来源（0.11.9）

坐标反算以前有两个候选（`status` 的屏幕尺寸 vs UIA 矩形），踩过「status 说 1920×1080、UIA 矩形说 2160×1440」之后就
没人敢用 status 那个数。0.11.9 把它统一成**一个来源**：

- 后端 `screen_info` 给 `physical{w,h,dpi,scale,via}`，同时带 `metrics` / `gdiVirtualScreen` / `desktopRect`
  （UIA `RootElement.Current.BoundingRectangle`）/ `cursor` 供交叉验证。
- **`physical` 是否乘 DPI 由 UIA 桌面矩形当裁判（0.27.3 修双重缩放）**：后端 `Load-Assemblies` 在载
  GDI 之前就调了 `Set-DpiAware`（Per-Monitor V2），此时 `GetSystemMetrics` **已经是物理像素**；
  旧写法无条件 `physical = metrics × dpi/96`，在本机（2160×1440 @150%）报出 **3240×2160**，
  与同一份回报里的 `desktopRect` / `gdiVirtualScreen` / `metrics` 自相矛盾。后果：`see` 坐标系整体放大
  1.5 倍，`act` 的变化区算成窗口的 1.5 倍，撞上屏幕边缘的无关变化就跑到屏幕外 → `expect` 偶发
  `outside-change`（P1-2 首跑 15/16 的根因之一）。现行判据（见 `screen_info` 分支）：
  指标 ≈ desktopRect → 直接用（`via:"uia-dpi"`）；指标 ≈ desktopRect/scale → 才乘回去
  （`via:"uia-dpi-virtualized"`）；都对不上 → 报指标本身 + `via:"uia-metrics-unverified"`；
  没有桌面矩形（锁屏）→ 退回旧口径 + `via:"uia-dpi-scaled-no-desktop"`。
- `engine.screenInfo()` 暴露给 JS；`apply` 之后 `see status` / `act status` 的「屏幕：」行写成
  `1920×1080（物理像素，坐标反算用它 · 来自 uia-dpi）`；探不到时明确写「未知（探不到就只能在 UIA 里用元素 id）」。
- `see` 启动采集前先问 `screenProbe`（即 `engine.screenInfo()`），拿到就直接 `setScreenSize()` 播种
  `src/see/vendor/display.js` 的缓存，**ffmpeg 的 `gdigrab` 尺寸探测降级成兜底**（它在 DPI 虚拟化下会报逻辑尺寸）。
- 本机三源一致（2026-11-14 修复后实测）：`screen_info.physical` 2160×1440 · `desktopRect` `{0,0,2160,1440}` ·
  `metrics.cxVirtualScreen` 2160×1440 · `gdiVirtualScreen` 2160×1440。缩放屏上 UIA 矩形与 OCR 词框同基准。
- 回归：`p1` 的 `P2-1` 断言 `status` 的「屏幕：」行同时出现「物理像素」与「来自」；
  `P1-2 坐标自证` 用 **UIA 桌面矩形**（独立于 see 的坐标系缓存）断言变化区与命中框都在桌面内 ——
  拿 `verification.screen` 自证是无效的（同一个可能已经错的缓存，注入 1.5 倍错误尺寸时它仍判绿）。

### 5.2b 变化区只认目标窗口里的动静（0.27.3）

`act` 的 `verify`（「变了没有、变在哪块」）此前按「变了的格子最多」挑主变化，屏幕上永远有别人在动
（托盘图标闪、时钟跳、桌面重绘），撞上就把无关的一小块抬成主变化，`expect` 于是报
`outside-change` / `found` —— 这是 P1-2 首跑偶发红的第二个根因（实测 20 次里 7 次）。

- `run-act` 在**动作之前**解析目标矩形（`resolveTargetRect`）：**窗口矩形优先，元素矩形兜底**。
  **不能从动作回执里捞**：`type` / `key` 的返回里没有 `window`/`element`/`target` 任何一个字段。
- `verifyChange(see, {within})` 把该矩形透传给 `see.watch({within})` → `pickChange(t0, within)`：
  **给了 `within` 就只在窗口内挑**，一个候选都没有时返回 null（= 窗口里还没动），不拿窗外动静冒充。
- 目标矩形取**窗口矩形优先**（`find scope:desktop` 按 hwnd/pid 认），元素矩形兜底。为什么不用元素矩形当锚点：
  一次输入连带的变化不止在输入框里（标题栏「*」未保存标记、状态栏字符计数、边框重绘），
  用元素矩形就必须外扩很多才能盖住标题栏，而外扩 80px 会把屏幕底部任务栏也圈进来
  （编辑区底边 1328 + 80 = 1408，托盘在 y=1360）→ 托盘闪动被当成窗口内变化。
- 判定带 **24px 固定外扩**（`withinPad()`，与 `see.pickChange` 的 `anchorPad` 同口径）：
  锚点是窗口矩形之后，24px 只是容忍边框阴影。两处必须同口径，否则判定会打架。
- `checkExpect` 的归因：两框相交 → `in-change`；不相交但**两块都在目标窗口内**也判 `in-change`
  并给 note（「变化落在同一窗口的另一处」）。`checkExpect` 自己只在**目标窗口内**认这句话 ——
  屏幕上同名字不止一处（上一次跑留下的窗口、别的程序），全屏取 `hits[0]` 会把别处的字当成这次的成果。
- 窗口内等不到就再守一段（`graceMs = ms×0.8`，上限 900ms），仍没有才判「窗口内没变」，并把
  窗外的变化作为 `outside` 披露（`note` 写明「与这次动作无关」）。
- 回归：`p1` 的 `P1-2 expect 命中变化区` + `P1-2 坐标自证` 两条；`p1` 稳定 4 连跑全过、全量 16/16。

### 5.3 工具级门：插件常开，三个重工具常驻（0.11.17；**0.18.0 起默认常开；2026-12-26 起固定常开**）

**现行模型**：`dsh-stiger-SeeAct` **常开**（`dsh.profile.bundles` 里 `enabled:true`），三个重工具对每个 agent **不 restrict**，
从第一步就挂在工具面上；模型不必 `gui open`。用户侧的「自动 / 强制关」两档与开关数据面都已在 2026-12-26 删除（见 §5.9）。

- **为什么反转**：0.11.17–0.17.2 是「默认收起、命中才 `gui open`、用完 `gui close`」。实测开关很贵 ——
  一次 toggle 改工具面 → 前缀全失效，那一步多读中位 66 948 token ≈ **¥0.13（峰价）≈ 762 步常开**；
  而常开增量只有 4 391 token/步（≈¥0.0002/步）。「用完就收、下次再开」= 反复付开关钱，故改成常开。
- 常开档下的具体行为：绑定 agent **不收紧**；`warmStart` 直接在 1.5 s 后预热（第一个动作省 7 s）；
  口径段从第一步就是整段 578 字；`gui open` 回「本来就是开着的」（`meta.policy='on'`），
  `gui close` 回 `USER_FORCED_OPEN`；`gui status` 不再带「· 用户开关：…」段。
- `toolGate:false` 或宿主没有 `tools.restrict` 时工具一直挂着 —— 0.11.16 的会话级 `set_bundle false` 兜底已删，不再有回退路径。
- 成本（3.59 字符/token 口径）：**常开 ≈4 838 token/步**（三工具 4 449 + 整段口径 176 + gui 213）；
  0.18.1 定义体积 15 976 字符（预算 16 000，比 0.17.2 的 15 684 涨 292：`expect` 值判据 + `withValue`，
  0.18.1 修 `steps` 后 −6）。
- 实现：`src\tool-gate.mjs`（`createToolGate` / `wireToolGate` / `buildOpenToolDefinition` / `usageTextFor` 用到的
  `CLOSED_HINT_TEXT`）+ `src\index.js` 固定 `policy: 'on'` 接线 +
  `src\usage-prompt.mjs` 动态段（`policy()==='on'` 时直接给整段）。
  自检：通用门绑定即收起 / open 解除 close 再收起（幂等）/ 宿主无 restrict 不抛错 / gui 三动作 + onOpen /
  固定常开档绑定时不收起、口径段直接给整段。

> 0.11.18 加：词表可选分支 `keywordHint`（**默认关**）—— `agent/pre-step` 里命中能力词只在**这一步**的关态口径后
> 追加一句 **71 字 ≈ 20 token** 的提示（不自动开门、不碰工具面、不改 `decision.messages`），下一步自动消失；
> 判据仍由模型现判。默认关的理由：1.3% 命中且多为误报（530 会话 / 13 361 条），先看两周开门日志再决定。
> 实现 `src\keyword-hint.mjs`（`matchCapability` / `createKeywordHint` / `hintLine`），接线 `wireToolGate({onPreStep})`
> 与 `usageTextFor(gate, context, keywordHint)`；自检 3 条（默认关不多字 / 只加一步且开着不叠 / 业务话不命中）。

### 5.4 技能下沉：判据常开、手册随包、重工具触发才启（0.12.0）

用户定的目标形态：**插件（判断 + 路由）常开，触发后启动 SeeAct（三个重工具）**。0.11.17 只解决了一半 ——
工具门是「常开」了，但**判据还住在技能 `seeact-drive` 里**，而技能要模型先想起来 `skill` 加载才在提示词里，
「常开」在决策入口上是假的（模型没加载技能 → 不知道有这道门 → 不会 `gui open`）。0.12.0 把技能拆两半：

| 原技能内容 | 现在住哪 | 成本 |
| --- | --- | --- |
| §0 该不该用 / §2 三通道分工 / §7 禁令 | **常驻段** `CLOSED_HINT_TEXT`（关着也挂，515 字 ≈ 143 token） | 每步都在 |
| 五步 / 交接 / 自证 / 失败分流表 / 平台捷径 / 参数细节 | **`docs\驾驶手册.md`**（21 676 字符，随包发布） | 0（开着才给路径，按需 `read`） |
| 技能侧的维护清单（提示层蓝框 / Esc / 回归脚本 / 源码结构） | `docs\维护笔记.md` | 0 |

- 关态：171 字 → **515 字**（+≈95 token/步）；判据只在开门后可见 = 自欺，所以这 95 token 是架构成本不是浪费。
- 开态：578 字整段 + 一行**绝对路径**（`openTextFor(pluginDir)`，路径来自 `import.meta.url` 推出的包根，
  不假设包装在哪）；`selftest` 断言该路径文件真实存在且含「每轮五步 / 失败分流表 / 已知捷径 / 参数细节」。
- 不把 21 676 字塞进提示词：≈6 000 token/步，比三个工具定义（4 391）还贵，而分流表只在出错时才用。
- 退役：`dsh-stiger-skills` 不再发 `seeact-drive`（0.2.2），只留 `kingdee-bos-drive` / `kingdee-uia-annotate`；
  本机 `AGENTS.md` §2 的「细节按需加载」指针改指本包 `docs\驾驶手册.md`。
- 自检：常驻段必须含判据 + 三通道 + 三条硬禁关键词（300–578 字）；开态口径必须以常驻核心开头并给出真实手册路径。

### 5.5 技能随包 + 外部件自检（0.13.0）

- **技能搬家**：`kingdee-bos-drive` / `kingdee-uia-annotate` 从 `dsh-stiger-skills` 搬进本包 `skills/`，
  由 `src/skills.mjs` 注册（`inject` 加 `skills`，`rank 600` = 用户同名技能优先，宿主无 skills 服务时静默跳过）。
  理由：两个技能讲的全是「怎么驱动本包的三条通道」，能力与剧本同包发布，装一个包就齐全。
  `dsh-stiger-skills` 0.3.0 **退役**（技能已 `git rm`，包留作历史，不再启用）。
- **外部件自检**：`see` 依赖 ffmpeg，而它不随包（100 MB / GPLv3）—— **这半句 0.50.0 起作废**：
  插件包也随包，二进制在 `vendor\ffmpeg\ffmpeg.exe`，见 §5.87。判定函数 `ffmpegStatus()` 用
  `resolveFfmpeg()`（与 `see` 启动同一套候选：显式/环境变量 → **随包 `vendor\ffmpeg\`** → `$DSH_HOME/tools/ffmpeg/bin` → PATH），
  结果在三处露出：开态口径（缺才加一行，含 `tools\install-ffmpeg.ps1` 装法）、`gui status`（`ffmpeg 就绪/缺失`）、
  `gui open` 回执（同句装法）。不在时不占提示词。
- 包内 `skills/` 必须过 `tools\check-skills.mjs`（frontmatter、name==目录、`<SKILL_ROOT>` 全替换、
  作者机器专属路径、中文 `.ps1` 带 BOM）；`package.json` 的 `files` 必须含 `skills`。

### 5.6 经验回流（0.13.1）

- **为什么做**：技能正文会停在「写完那天」，而失败经验是改技能的唯一依据。插件不会自学，模型也不主动回写，
  所以把「采集」全自动化、「归纳」留给人 —— 详见 `docs\经验回流.md`。
- **采集**：`src/experience.mjs` 的 `recordExperience()` 每次 `see`/`act`/`browser` 结束往
  `%USERPROFILE%\.dsh\seeact\experience.jsonl` 追加一行（`tool/action/ok/code/via/ms`）。
  三条硬约束：① 只记录可复核事实，不放截图/OCR 全文/窗口内容；② 内部 try/catch，永不抛，永不拖累工具；
  ③ 单文件 >2 MB 转 `.1`。挂载点只有 `apply()` 里的 `withExperience` 包装（真实注册层），`buildDefinitions` 不动。
- **归纳**：`tools\learn.mjs` 输出按失败码（含条形）/按工具/最近失败明细。判定口径写进 `docs\经验回流.md`：
  同一码 ≥3 次且跨 ≥2 天才算规律；1~2 次当偶发，不改正文；改前要有可复跑复现，改后 gate 8/8。
- **导出（S3）**：`--export <文件|->` 落一份 Markdown（失败码表/按工具/最近明细，无截图），分发版入口 `seeact learn --export`。
- **不做的**：自动改写技能正文、自动建定时任务（本机约定：定时任务要用户明确要）。
- 自检：`selftest` 的「经验回流」一条（临时目录 3 条 → total/fails/首码/首工具全对），`learn.mjs` 无记录时 exit 2。

### 5.7 一键体检 `doctor`（0.14.0，抄自 `dsh-windows-mcp` 的 doctor 思路）

- **为什么做**：配置层能查的（ffmpeg 在不在、技能装没装）解释不了最常见的坏法 —— 「窗口明明开着，
  `act` 却报 `WINDOW_NOT_FOUND` / UIA 给空树」，以及「点歪了但不像坐标问题」。这两种只能**当场量**：
  UIA 能枚举几个顶层窗口、系统几个带主窗口的进程、主屏缩放多少。
- **形态**：独立 CLI `node tools\doctor.mjs`（`--json` 供脚本读），**不进工具面**。理由：工具定义每轮都进
  提示词，而体检一个月用不上一次 → 零提示词成本，卡住时按驾驶手册 §5 第一行跑一次。
- **四段**：ffmpeg（来源 + `-version` 首行）→ 随包技能 → 经验记录（`summarizeExperience` 汇总）→ 桌面探针。
- **探针边界（`src\probe.mjs`）**：固定 PowerShell 脚本**不拼变量**、硬超时 6 s、**永不抛**（量不到回 `{error}` /
  `{skipped}`）、引擎侧只回数字（脚本纯 ASCII，控制台代码页不会毁掉结果）、从 stdout 尾部找最后一行 JSON。
- **归因写死（`describeProbe`，纯函数，单测覆盖）**：锁屏（`LogonUI` 在跑）→ **先说锁屏**：截图是锁屏、前台激活被拒，
  GUI 台架与抢焦点的 `act` 动作必红（先解锁）；`UIA ≤1` 且系统 `≥3` → 这个会话的 UIA 坏了（注销重登，
  期间改用 `see`）；`缩放 ≥125%` → 绝对像素坐标不可信（只信 UIA 矩形 / 最大化后按截图比例换算）；
  `UIA ≥2` → UIA 正常。诊断归因不猜：量不到就说「没量到」；**锁屏时不套 UIA 坏了的判定**（锁屏桌面上 UIA 窗口少是正常的）。
- **明确不做的**：① 不做 `gui open` 的部分揭示（对方那套 reveal 机制在 CHANGELOG 里连带两次回归，
  我们的门已是更便宜的开关）；② 不自造依赖包管理器（镜像测速 + 多版本隔离 + 回退 ≈1000 行）——
  ffmpeg 是单文件外部件，`tools\install-ffmpeg.ps1` 够用。
- 自检：`selftest` 的「桌面探针」一条（尾部解析 5 项 · 坏 UIA 2 条归因 · 高 DPI 1 条 · 锁屏优先 · 三种降级不抛）。
- **实测（0.14.0 发版）**：锁屏桌面上 `p0` 3/8、`fixes` 23/26 全红（前台激活被拒、截图是锁屏），doctor 当场归因「桌面已锁屏」；
  解锁后全量闸门 **8/8 · 70.4 s**（p0/fixes/p1 全绿，收尾 0 残留）→ 那两门的红是环境，不是回归。

### 5.7b 选路探测 `probe`（1.1.49）

- **为什么做**：能看见什么跟着**程序**走。同一台机器上 BOS 设计器（DevExpress）UIA 只回 `Node0`、MSAA 755 行带字；
  金蝶客户端（XPF）反过来 UIA 有名字；浏览器页面两边都只有壳。第一次碰一个程序先量一次，比「点偏了再换方案」便宜。
- **形态**：`SeeAct.exe probe --title <标题一部分>`（源码树 `node tools\probe-app.mjs`，正文 `src\app-probe.mjs`），
  `--pid` / `--hwnd` 三选一，`--skip-ocr` / `--json` / `--out`；**不进工具面**（同 `doctor` 的理由）。
- **只读**：不激活窗口、不点、不打字，客户机上可直接跑；退出码 0 = 探完 / 1 = 引擎起不来 / 2 = 窗口找不到。
- **量什么**：① MSAA（节点数 / 子窗口数 / 带字条数）② UIA（元素数 / 其中「有名字且不是标题栏·菜单栏·滚动条这类壳」的条数）
  ④ OCR（引擎 + 行数）；③ 键盘不自动测（Tab 序 / Alt 字母要人试一次），⑤ 截图 / ⑥ 交人只在 ①②④ 全空时给。
- **硬超时**：warm 15 / windows 15 / msaa 25 / uia 20 / ocr 30 s，超时按「该档未通过」算并 `interrupt` 后端调用；
  **早退也必须 `dispose`** 常驻 PowerShell（不 dispose 时 node 挂在子进程管道上，探路看着像「很慢」）。
- 口径：驾驶手册 §2b（六档阶梯 + 读表规矩 + 换程序/换版本必重探）；台账 `00、DSH助手\reports\程序选路台账.md`。

### 5.7c 模板匹配 `see({action:"template"})`（1.1.50）

- **为什么做**：BOS 属性面板那种「小图标 + 固定格」，OCR 会把图标认成「日」「□」（同一格里的字也常被认成形近字），
  UIA 在 DevExpress 自绘表格上只回 `NodeN`，MSAA 拿得到格子却**拿不到「是不是这个格」**的语义。
  而「图标长什么样」是硬的：给一张从同一屏截图里抠出来的图标 PNG + 一个区域框，问「它在不在、在哪」。
  用户 2026-11-26 定：「加 see template（纯 JS NCC + 0.9 阈值自证），先只给「图标 + 区域框」的粗匹配。」
- **形态**：`see({action:"template", template:"C:\\t\\icon.png", region:"1600,560,40,40" | {x,y,width,height}, threshold?:0.9, maxMatches?:3})`；
  CLI 同形（`--template` / `--region` / `--threshold` / `--maxMatches`）。
- **三条硬边界**（先只做粗匹配，别偷偷放宽）：① 不旋转、不缩放、不带透明通道 —— 模板按屏幕原尺寸截；
  ② 不引引擎、不落原生件：PNG 解码复用 `src\engine\ocr-paddle.mjs` 的 `decodePng`，匹配是自己写的 NCC（封条里能跑、离线能跑）；
  ③ 不做全屏暴力搜：`region` 必给，粗搜按区域平均降采样（k = 模板短边/6，≤8），再在候选点 ±2k 内按 1:1 细化，
  报的是**细化后**的分数。`maxWidth` 缩过的图也认：模板按同一比例缩了再比。
- **自证口径**：回执 `template ✓ 最佳 0.960 · 阈值 0.9 · 区域 … · 模板 …` + 每处 `@(屏幕x,y) w×h · 分数`（NMS 去重、最多 `maxMatches`）；
  **没到阈值回 `meta.ok=false` + `error:"TEMPLATE_NO_MATCH"`，只给 `best`、不给坐标** —— 这样下一步不可能顺手按它点一下。
  不合格的模板另有 `TEMPLATE_FLAT`（纯色，方差 0）/ `TEMPLATE_TOO_SMALL`（<4×4）/ `TEMPLATE_TOO_BIG` / `REGION_OUT_OF_IMAGE`。
- **成本**：一次调用现抓一张图（PrintWindow，0.3–1 s）+ 纯 JS 匹配（512×300 区域、24×24 模板，实测 <0.2 s）。
- 台架：`tools\test-template.mjs` **23 项**（自造 PNG：原样 1.000 零误差 / 挪 5 px 找回新位置 / 区域偏移回加 /
  四种错误码 / 阈值以下不给坐标 / 半尺寸图 / region 归一化）；手册 §4 自证口径 + §5 分流表 + §9 `see` 参数细节。

### 5.8 发版检查器 `release.mjs`（0.15.0）

- **为什么做**：同一天的真实事故 —— 代码推了、**tag 忘了推**，插件页版本卡就报「本地 0.13.1 高于远端 tag 0.11.14」。
  按 AGENTS §4「同一类错误第二次出现就做成检查器」：把「版本写了、tag 没推」变成一条命令的失败。
- **只读面（默认 / `--check` / `--json`）**：`package.json` 版本 · 本地最大 semver tag · **远端最大 tag**（`git ls-remote --tags --refs`）·
  远端 `master` sha 与本地 HEAD 是否一致 · 工作区脏否 · 在不在 master；退出 0 = 四处一致，1 = 有落差并打印该跑的命令。
- **写面（`--tag`）**：干净 + master 才动手 → `git tag -a v<ver>`（已存在则跳过）→ 推 master → 推 tag → **再查一次远端最大 tag 复核**，
  不一致就 exit 1。所以「推完就以为好了」这条也被复核挡住。
- **口径与版本卡同一套**：复用 `src\version-check.js` 的 `compareVersions` / `parseTag` / `pickLatestTag`，
  不会出现「卡片说高、脚本说一致」。
- **不进闸门**：闸门必须能离线跑，`ls-remote` 是网络依赖 → 只做发版时的手动一步（离线时它把「远端查不到」当提示不算失败）。
- 自检不锁：它测的是本机 git/远端状态，不是可复现逻辑；流程写进 `docs\维护笔记.md`「发版五步」。

### 5.9 用户侧硬开关：输入框胶囊（0.16.0；**2026-12-07 界面已删，2026-12-26 数据面已删**）

- 现行：没有用户侧档位。工具门固定常开（`policy:'on'`），没有「自动 / 强制关」两档；输入框胶囊的客户端代码、
  `src\gate-switch.mjs` 数据面（`createUserSwitch` / `/dsh-stiger-SeeAct/gate` 路由 / `wireUserSwitch`）与
  `sessionScope` 旧宿主路径都已删除。`gui` 工具名、描述与回执保留；`gui close` 仍回 `USER_FORCED_OPEN`，
  `USER_LOCKED` 分支保留在 `src\tool-gate.mjs`；`gui status` 不再追加「· 用户开关：…」段。
- 历史实现（0.16.0 胶囊三档、0.18.0 默认 `on`）见 README 0.16.0 / 0.18.0 版本段与版本口径流水，F5 搬出当前文档。
- 小窗的 `/mini` 路由、`miniWindow` 配置、动作 `miniHost` 与相关台架已于 2.23.0 整体退役；
  2.24.0 另起一套 **DSH 执行小窗**（`/dsh-stiger-SeeAct/mini`，由真实动作自动触发），与已退役的
  `/mini` 不是同一条路由，见本文末节。



> 以下 0.11.12–0.11.16 的「默认关 / 命中才开 / 收尾关」回退路径已于 2026-12-26 整段删除：现在无论宿主有没有
> `tools.restrict`、或配置 `toolGate:false`，三个工具都一直挂着；会话级自动关闭（`src\session-scope.mjs`、
> `sessionScope`）也一并删除。开关成本的实测仍在：
> `00、DSH助手\reports\正向设计复审-2026-12-26\卷宗\SeeAct常开成本-2026-11-11.md`
> （一次 toggle 让前缀全失效、下一步多读中位 66 948 token ≈ ¥0.13 = 762 步常开）。

- **命中判据只认能力、不认产品**（0.11.14 定，口径参照 `dsh-computer-use` 的「能力级授权 + 默认关 + 固定
  怎么开」）：下一步**必须**看屏幕像素或在别人的窗口里点/打字、而 MCP / HTTP / CLI / 文件 / 导出导入都做不到
  → 开。金蝶只是常见场景（自绘 ERP、WPF/WinForms、Electron 外壳、安装向导、系统模态框、按坐标打框同样命中）；
  **金蝶的查询 / 建单 / 导出 / 对账走 `kingdee` MCP 或接口，不开 SeeAct**；纯网页（有地址栏）走同一个插件的
  `browser` 通道而不是 `act`。判据按步判：同一任务里「查数据」不用、「点自绘表单」用。
- **口径随包走（0.11.15）**：上面那条判据原来是「住在本机 AGENTS + 技能里」的 —— 换机器、或别人只装这个包就没了，
  而关着的插件在宿主里什么都注册不了、没法自述「何时该开」。所以判据/通道分工/三条硬禁改由插件自带：
  `src/usage-prompt.mjs` 的 `registerUsageSection()` 挂一个 `systemPrompt.section`（`seeact-usage`，order 900，
  **532 字 ≈ 399 token**，只在开着时占、关掉与工具一起消失），`package.json` 的 `description` 改成「何时开 / 何时不开」
  前置（关着时唯一能被看到的自述位，0 常驻 token）。两处都在 `selftest` 里锁了（关键词 10 个 + 900 字上限 +
  「宿主没有 `systemPrompt` 时静默跳过」）。与 `warmStart` 同一个坑：toggle 到 disabled 那次 apply 不挂段（先查
  `bundleEnabledInProfile()`）。没做的那一半：默认关着时「模型会不会想起有这个插件」仍靠宿主的能力发现
  （`list_bundles` / `official-plugins`），要彻底免判得再加一个常驻的极轻路由工具（另一个包，约 150 token/轮）。
- 开关是**热**的（本机 DSH 桌面端 0.2.2-rc.1 实测，2026-11-11）：关 → 下一轮 `act`/`see`/`browser`
  从工具列表消失（调用报 `unknown tool`）、旧 UIA 后端进程 ≤1.2 s 退出（0.11.13 之前紧接着又会被预热出一个新的，
  见本节末条）；开 → 下一轮工具回来、`act status` 正常、源码改动一起生效，**都不需要重启**；开关同时改写
  profile `package.json` 的 `bundles` 列表，新会话按新状态起。
- `set_bundle` 对本包（`link:` 条目）恒定返回 `application:"restart-required"` + `restartReason:"package-moved"`；
  实测是**误报**（6 关 5 开全部当场生效）。不要据它让用户重启，判据只看下一轮工具在不在。
- `warmStart` 在 apply 后 1.5 s 起后端（实测 spawn 比 profile 写入早 1.55 s），所以开启后隔 2 s 动手就不吃
  7 235 ms 冷启动；关闭时 `releaseAll` → `engine.dispose` 收掉子进程，1.2 s 内归零。
- 本轮（0.11.15）：闸门 **8/8**，连跑三次全绿（**91.5 s / 89.2 s / 88.5 s**；最近一次 `selftest 3.1` ·
  `ocr 0.1` · `bom 0.1` · `fixes 22.7` · `p0 29.1` · `p1 32.8`（1 skip） · `docs 0.2` · `pointers 0.3`）；
  `selftest` 13 条 check（+3 个 status 实跑，ok 行 17，含本轮新增的口径段 2 条），`measure-anchors` 自检 7 条，
  定义体积仍是 14 325 字符（`docs` 门对账）；前后置常驻后端 0 个、残留记事本 0 个。
- 0.11.14 那条 `fixes` 首跑「同窗口坐标点击放行」扑过一次（前一步点别个程序后前台被抢，`WINDOW_MISMATCH`
  正是它要检测的现象），单跑 `fixes` 复现即 26/26 —— 记在这里免得以后当回归。
- ⚠ **toggle 到 disabled 时宿主也会 apply 一次**（2026-11-11 实测：`set_bundle false` → `dispose` 紧接 `apply`）：
  那次 apply 里 `warmStart` 会再起一个后端，而工具已不在列表、没人用也没人 dispose 它（残留 146 MB，
  disable 后 1.6 s 起、56 s 未退）。0.11.13 起预热前先查 `dsh-stiger-SeeAct` 是否还在
  `%USERPROFILE%\.dsh\profiles\*\package.json` 的 `dsh.profile.bundles` 里（`bundleEnabledInProfile()`，
  读不到按启用处理），不在就跳过 —— 实测关闭后后端进程 0 个、引擎子进程由 `releaseAll` 回收。
  `selftest` 用临时 profile 目录守住这条（四情形，18 条）。

### 5.10 `see` 的 `wait` 动作：等条件成立（0.17.0）

**问题**：GUI 交付里最贵的一段不是点，是**等**（等保存完、等弹框、等页面刷出来）。以前只能靠模型反复
`see({action:"shot"})` 自己看 —— 每次一轮提示词 + 一次抓屏，等 10 s 就要 10+ 次调用，而且每次都要模型重新判
「好了没」。0.17.0 把这段循环收进**一次工具调用**：等待期间不产生模型步、不烧 token，只有最后一拍的回执进上下文。

**形态（用户拍板）：加动作，不加第四个工具**（工具面每多一个定义都是每轮固定成本）：
`see({action:"wait", until, timeoutMs?, intervalMs?, windowTitle|pid|windowId?, image?})`。

- 谓词 `until` 五选一（`src\see\wait.mjs` 的 `normalizeUntil`，**调用前**规整、非法立刻 `BAD_ARGS`，不进循环）：
  `pixel-change`（可给 `region {x,y,w,h}` 限定区域）· `text-appears` / `text-disappears`（OCR 命中/消失，可要求字在 `region` 内）·
  `window-appears`（标题含 `text`）· `element-value`（0.17.2，读控件 `ValuePattern`，见 §5.12）。字符串简写 = `text-appears`。
- 预算：`timeoutMs` 默认 20 000、上限 **60 000**（`SEE_TOOL_TIMEOUT_MS` 是 120 000 硬顶，留一半余量给最后一拍）；
  `intervalMs` 默认 600、钳在 200–5 000。
- 探针：`pixel-change` → `see.watch({seconds, untilChanged:true})`（抓一帧比一帧，不轮询 shot）；
  `text-*` → `engine.ocr`；`window-appears` → `engine.find`，**并把标题作为 `windowTitle` 交给后端**
  （只塞 `query` 的话后端会退化成「在当前前台窗里找」，实测等一个不存在的标题 106 ms 就误报命中 —— 台架已锁）。
- 返回：命中 `wait ✓ 1.2s · 文字「过账成功」出现（2 次探针）` + 证据（字框 `@(x,y) w×h` / 变化框 / 窗口矩形），
  `meta {ok, triggered, waitedMs, ticks, until, changeBBox, windowRect, evidence}`。
- 失败码分三种，**别混成一个**：`WAIT_TIMEOUT`（条件没等到，带「等了 Xs / 试了 N 次 / 最后一拍看到什么」，
  `describeWaitFailure` 出人话）· `WAIT_PROBE_FAILED`（探针自己抛错）· 引擎错码透传（`SEE_UNAVAILABLE` / `OCR_FAILED`），
  后两种**当场结束**不等满 —— 引擎坏了等下去是白等。
- 口径（写进手册 §9 与失败分流表）：同一个 wait 超时后**别原样重试**；先读「最后一拍」分清「一次没看到」还是
  「看到过又没了」；UIA 有元素就别等像素（`act wait` 更省）。**不做**的：工具内 60 Hz 闭环、常驻哨兵
  （工具调用是同步的，事件没人接；哨兵属独立 `tools\sentinel.mjs`，另立项）。

**成本**：定义 +976 字符（0.17.0 `wait`）+387（0.17.2 `element-value`）+298（0.18.0 `expect` 值判据与 `withValue`），三工具 **15 982** 字符 ≈ **4 450** token
（只在开态付）；预算 15 000 → **16 000**（`selftest` 的 `DEFINITION_CHAR_BUDGET`），开态 ≈4 758 token/步。
一次 wait 至少要顶掉 3–5 次 `shot` 轮询才划算，实际等 10 s 的场景是 10+ 次换 1 次。

**回归**：`selftest` 4 条（`until` 规整与 6 个非法值 / 假时钟下的提前命中·超时·fatal·探针抛错 /
区域过滤与 OCR·窗口判据 / 动作枚举与三参数进定义 + 体积在预算内）；真机台架
`node tools\test-wait.mjs` 9 条（延迟起记事本等 `window-appears`、已在的窗立刻返回、打字后 OCR 等到、
覆盖后等到消失、`pixel-change` 给框、两种超时、`BAD_ARGS` 不白等），2026-11-12 本机全过
（`window-appears` 3.2 s / 命中 0.16 s / OCR 0.6 s / 超时 1.5 s 与 1.2 s）。

### 5.12 `element-value` 谓词：等控件里的值（0.17.2）

**问题**：`text-*` 走 OCR，看的是**画出来的字**。金额、数量、折扣这类框最怕认花小数点/千分位
（`1,234.00` 可能读成 `1234.00` 或 `l234.00`），而「等用户/程序把这个框填好」恰恰是金蝶里最常见的等待。
UIA 的 `ValuePattern` 读的是**控件字符串**，比 OCR 稳；代价是自绘控件多数不实现 Value。

**形态**：`see({action:"wait", until:{type:"element-value", id|query, text?}, timeoutMs?, intervalMs?})`。

- `id`：`act find` 拿的元素 id，每拍一次 `element_info`（最便宜）；`query`：控件名/文字，每拍 `find` 一次
  （控件的 id 会重建时用它）。**两个都不给 → `BAD_ARGS`**（否则又是一个「白等 20 s」）。
- `text` 省略 = 等这个控件**有内容**（值非空）—— 就是「检测输入到底输进来没有」。给了 `text` = 值**包含**它
  （子串，容忍格式化后缀；`includes` 而非 `===`，因为值里常带前后缀）。
- 读值走 `engine.elementValue(id)`（`element_info` full 档 → `toElement.value` / `hasValuePattern` / 密码框掩码）。
  **密码框只比长度**：值读不出来，也不该读出来。
- 回退：控件 `hasValuePattern === false` 或读不到值 → 退回 **OCR 看画面**（`text-appears` 同一条路），
  回执写明 `how:"ocr-fallback"`。回退时**不拿元素 rect 当 OCR 区域**：UIA 矩形与 OCR 词框实测差几十像素
  （记事本 2026-11-12：rect x=89、OCR 框 x=155），拿它当区域会把「明明输进去了」判成「不在指定区域」；
  只有调用方自己给了 `region` 才限区域。
- `query` 命中多个候选时**优先能读值的那个**（记事本实测：先命中的是画出来的 `TextBlock`，只有 `Name` 没有 `Value`）——
  取前 3 个候选逐个 `elementValue`，第一个 `hasValuePattern && value !== null` 的胜出。
- 失败码：`STALE_ID` 当场结束（id 过期，重试同一个 id 永远等不到，改 `query` 或重新 `find`）；
  `WAIT_TIMEOUT` 照旧带「在等哪个控件 / 最后一拍现在值是什么」；`WAIT_PROBE_FAILED` / `OCR_FAILED` 同 §5.10。
- 返回：`wait ✓ 0.0s · 控件「数量」的值出现「1234」（1 次探针）` + `控件值「1234.00」（数量 [Edit]）`；
  `meta` 增 `value` / `how`（`value|masked|ocr-fallback`）。

**口径**：能读值就别等像素；`element-value` 只读不写，写输入仍用 `act type`（它自带焦点 + 读回，见 §5.3）。
**回归**：`selftest` 6 条（真值命中/密码框比长度/空 text 等非空/无 ValuePattern 归因/假时钟 3 拍命中与超时/
query 多候选挑能读值的 + 回执文案），真机 `test-wait.mjs` 4 条（id 命中 8 ms、query 回退、`STALE_ID` 15 ms、
值等不到 1.5 s 回执带当前值），2026-11-12 本机 12/12。

### 5.11 `launch` / `find` 的回执：把「下一步要用的东西」写出来（0.17.1）

宿主侧冒烟（新 agent 走真实工具面调 `see wait`）暴露两处**文本缺项**，都是「少一句话、多一步活」：

- `act launch` 只回 `launch ✓ · 变化：有 · 屏幕(…)`，没给 `windows[].id` / pid，而参数说明里写着
  「Window id from launch (windows[].id)」—— 「起完自己关掉」走不通，冒烟只能按启动时间去进程表里猜 pid。
  现在回执带 `窗口「标题」uia:hwnd:…:pid:…`；没观察到新窗口时说「应用可能复用了已有窗口」并指向
  `act find scope:"desktop" controlType:"Window"`。
- `find` 0 条时原来只说「换个 query」，没说**窗口标题不是 query**（冒烟里 `query:"Notepad"` 得 0 个白试一次）。
  现在补 `scope:"desktop"` + `controlType:"Window"` / `windowTitle` 两条路。

**只动 `renderAction` / `renderFind` 的文本，不动工具定义** ⇒ 提示词成本 0 变化（仍 15 297 字符 ≈ 4 262 token）。
回归在 `tools\test-p1-improvements.mjs` 的三条纯渲染断言（注入 `windows[]` 过 `renderAction`，不依赖现场窗口），
所以 `renderAction` 与 `renderFind` 一起从 `src\index.js` 转出口 —— 仅供回归，不对外承诺。

### 5.13 0.18.0：默认常开 · `expect` 读值 · `find withValue` · `launch` 冷启动耐心

三处「动作到底成没成」的证据缺口 + 一条口径反转（详见 README 0.18.0 段）。

- **默认常开**：见 §5.3（2026-12-26 起固定常开、无用户开关；绑定不收紧、预热从第一步起、`gui close` 回 `USER_FORCED_OPEN`）。
  口径段在 `policy()==='on'` 时**直接给整段** `USAGE_TEXT`（`usageTextFor` 早退），不再走「关态提示 → open」两步。
- **`act.expect` 两形态**：字符串 = OCR 文本判据（老路，`checkExpect`）；`{value, id?}` = **读控件值**判据：
  动作前 `readValueWitness` 读一次、动作后读一次，`judgeValue` 收敛成
  `changed | unchanged | contains | absent | unavailable | unknown`（`src\index.js` 三个纯函数，已从 `src/index.js`
  转出供回归）。
  - `readValueWitness` 的落点优先级：`spec.id` → `args.id` → `spec.query` → `args.query` → `args.name` →
    `args.ocr` → **都不给时读目标窗口里第一个能读值的输入框**（先 `Edit` 再 `Document`，各取前 8 个候选，
    第一个 `hasValuePattern && value !== null` 的胜出；都没有 → `{error:'NO_TARGET'}`）。
  - 判定：给 `value` 字符串 = 值**包含**它（`contains`）；`value:''` = 只要求**变了**（`changed`）；密码框
    （`info.masked` 或 `controlType` 匹配 `/password|密码/i`）**只比长度**（长度变了 = `changed`，要内容 = `unavailable`）；
    读不到值 = `unavailable`（**绝不**说成 `unchanged`）；两次都读不到 = `unknown` 并写原因。
  - 回执：`期望值变化 ✓ 「旧」→「新」` / `期望值变化 ✗ 值没变（…）` / `期望值含「…」✓|✗` /
    `期望值：这套控件读不到值（… · 改用 expect:"屏幕上那句话"）` / `期望值 没法核对（…）`。
- **`find.withValue`**：`attachValues(engine, items, limit=10)` 对前 10 个候选读值，写进 `items[].value` /
  `valueMasked`；`renderFind` 追加 `值「…」` 或密码框 `•••• N 字`。**默认关**（不放 `withValue` 就不多读一次）。
- **`launch.waitWindowMs`**：默认 **8 000**（0–15 000，0 = 老行为）。启动**前** `find({scope:'desktop',
  controlType:'Window', query:'', maxResults:200})` 记 hwnd 基线（失败则跳过等待）；后端观察窗空且
  `raw.ok !== false` 时每 400 ms 重列，把「基线里没有 + 有标题 + 面积 ≥ 200×150」的窗口收进 `windows`，
  命中即 `result.waitedForWindow = <ms>`。超时回执写「已等 X.Xs 仍没等到窗口 —— 用 `see wait until:
  {type:"window-appears", title:"…"}` 接着等，别重试 launch」。
- **成本**：三工具 15 982 字符 ≈ 4 450 token（预算 16 000，余 18；`selftest` 硬断言）。
- **回归**：`selftest` 新增 2 条纯函数（`parseExpect`/`judgeValue` 12 判 · `renderFind` 带值/密码框/无值）+
  `usageTextFor` 常开档早退断言；真机 `node tools\test-feedback.mjs` 7 条（launch 带窗口 id · `contains` ·
  `absent` · 文本判据仍在 · 读不到值回 `unknown` · `withValue` 带值 · 不带 `withValue` 不读）。
  2026-11-12 本机：`selftest` 全绿、`test-feedback` 7/7、闸门 8/8。

### 5.14 独立执行端（MCP server + CLI，2026-11-12 · 抽取四步 + CLI 已落地，未发版）

形态决定：**能力从插件里独立出来做成 MCP server**，DSH 插件退化为第一个 client；否决 Electron 桌面程序。
2026-11-12 追加：**给客户的交付形态改为单文件 SEA**（`tools\build-sealed.mjs`：esbuild→SEA→postject，产物
`dist\SeeAct-<版本>-win64-secure\`），授权状态跟着安装目录走（`data\`，单文件夹分发，见 5.20）。
正文在 [`独立执行端-MCP-设计.md`](独立执行端-MCP-设计.md)，要点四条：

- **复用边界**：`engine\uia.mjs` / `see\see.mjs` / `overlay` / `esc` / `verify` / `wait` 已经是宿主无关的，原样搬；
  `src\index.js` 里 115–2329 行的执行编排（≈2 000 行）抽成 `src\core\*` + 一个 host 接口（core 只要求 `saveImage`）。
  假 ctx 直跑 index.js 会被 `@deepseek-ai/schemastery` 的 peer 依赖挡住 —— 抽取是唯一干净路。
- **抽取进度（2026-11-12 四步全落地，未发版、未打 tag；版本仍是 0.18.1）**：`src\index.js` 2 633 → 659 行，
  只剩「三个工具的定义 + 宿主适配 `buildHost` + 工具级门 + 口径 + 版本卡」：
  - `src\core\host.mjs`：core 的宿主接口 `createHost({saveImage})` + `attachSheet` / `attachPng`（拿不到宿主 → 空附件，不抛）；
  - `src\core\exec.mjs`：三条通道共用的一层 —— `createState` / `getEngine` / `getSee` / `probeScreenSize` / `describeScreen` /
    `touchIdle` / `short` / `blockersText` / `HINTS` / `windowTarget`，**外加 Esc 门禁小件** `stoppedText` / `readStop` /
    `escAcceptInjected`、工具出口 `pruneJson` / `plain`、收尾 `releaseAll`（CLI / MCP 也走它）;
  - `src\core\run-see.mjs`：`runSee(host, state, settings, args)` + 三个回执渲染（一次成像 / OCR / 采集）；
  - `src\core\run-act.mjs`：`runAct(state, settings, args)` + `MUTATING`（Esc 门禁、写动作验证、flow / wait）；
  - `src\core\act-helpers.mjs`：act 的回执渲染与判据（`renderFind` / `renderAction` / 元素仓库 / OCR 落点 / `expect` 判据 / `dispatchAct`）；
  - `src\core\run-browser.mjs`：`runBrowser(host, state, settings, args)` + `getBrowser` + 浏览器侧渲染
    （`fmtRect` / `describeEl` / `coverLine` / `BROWSER_HINTS` / `BROWSER_ACTIONS`）；`ctx` → `host`，截图走 `attachPng(host, …)`；
  - `src\core\settings.mjs`：`QUALITIES`、字段归一表 `SETTINGS_READERS` / `CONFIG_KEYS` 的真源（core 不能 import `config.js`，
    它依赖 `@deepseek-ai/schemastery`），新增 `defaultSettings()` 给独立端（CLI / MCP，没有设置页）。
  - **只搬不改（抽取期口径，已完成）**：抽取期用 `node tools\verify-core-extract.mjs` 以 **tag `v0.18.1`** 为基线（不是 HEAD —— HEAD 随每步抽取在动），
    按函数名切块逐字比对，唯一合法差异是 `export ` 前缀、`ctx` → `host`、`buildHost(ctx)` → `host`（宿主适配）、`attachments` → `host.saveImage`；
    并把删掉的非注释行逐行找去处。当时：**HEAD 顶层函数 55 个 · index.js 仍留 11 · 已进 core 44 · 消失 0**，
    删掉的 1 330 行非注释行里 0 行找不到出处。第 ④ 条静态检查：收 host 的函数（`attachPng`/`attachSheet`/`runSee`/`runBrowser`）
    在 `index.js` 的调用点必须传 `host` —— 落地时它就抓到 `browser` 的 `shot` 还在传裸 `ctx`（不报错、静悄悄丢图；闸门也不查 browser 的附件）。
    **不进闸门**；抽取已收口，脚本 2026-12-26 归档（F0d），不再随树。
  - 工具定义体积不动（15 976 字符），`node tools\gate.mjs` 9/9。
- **独立执行端第一块（S0，2026-11-12）**：`bin\cli.mjs` —— 只装 Node 的机器直接跑
  `node bin\cli.mjs <see|act|browser> <动作> [--kebab 参数]`，只 import `src\core\**` + Node 内建（不碰 `src\index.js` /
  `config.js` / `@deepseek-ai/*` / `cordis`）；图片落盘后 stdout 给路径，`--json` 给一份
  `{ok,text,images,meta}`；退出码 0 成功 / 1 工具报错 / 2 用法 / 3 环境（非 Windows、缺 ffmpeg）。
  `package.json` 加 `bin: { seeact: "bin/cli.mjs" }` 与 `files: ["bin"]`。契约见 [`独立执行端-CLI.md`](独立执行端-CLI.md)，
  真机验收 `tools\test-cli-acceptance.mjs`（8 条：help / import 闭包 / `see shot` PNG / `act find` 两按钮 /
  `act click --ocr 确定` / 读回 `ZEBRA-1234` / `act click --ocr 取消` / 收尾干净；探针窗 `tools\click-probe.ps1` 由它自己写
  `clicked.json` 留证据）。**验收标准 = 只有 Windows + Node + ffmpeg、没装 DSH 的机器上 8/8。**
- **独立执行端第二块（S1，2026-11-12）：分发版（zip + 安装器，未发版）**
  - 打包 `node tools\build-dist.mjs`（`--zip` 默认、`--no-zip`、`--with-runtime` 出离线包、`--payload-dir` 复用缓存）：
    产出 `dist\SeeAct-<版本>-win64\` 与同名 zip；在线包 ≈1 MB / 53 文件，离线包 ≈143 MB / 55 文件（payload 里带
    `node-v22.23.2-win-x64.zip` 34.9 MB + `ffmpeg-release-essentials.zip` 109.5 MB）。
  - 包里带什么：`bin\cli.mjs` + `src\**`（**剔除** `index.js` / `client.js` / `config.js` / `version-check.js`，它们 import 宿主包）
    + `vendor\scripts\windows-uia.ps1`（UIA 后端，`ps-bridge.mjs` 按包根 `vendor\` 找）+ `tools\{doctor,install-ffmpeg}` +
    `installer\` + 根 `seeact.cmd` + `VERSION.txt` + 重写过的 `package.json`；**不带** `skills\`（DSH 插件才要；**0.69.0 起封条包反过来带了**，见 §5.117）与开发台架。
    打包自检三条：安装器文件缺件拒出包、`src\index.js` 混入直接报错、`package.json` 重写（删 `dsh`/`exports`）。
  - 安装器 `installer\安装.ps1`：`-Target`（默认 `%LOCALAPPDATA%\SeeAct`）/ `-PayloadDir` / `-Offline`（禁网只用 payload）/ `-Check`；
    备 `runtime\node\node.exe` 与 `runtime\ffmpeg\bin\ffmpeg.exe`，写 `seeact.config.json`，跑 doctor 并打印下一步。
  - `seeact.cmd`：唯一入口，把包内 node/ffmpeg 放进 PATH 与 `FFMPEG_PATH`/`DSH_FFMPEG_PATH`（**runtime 缺时不许设这两个变量** ——
    `binaries.js` 对它们无条件信任，指到不存在的路径会让 see 直接挂），runtime 缺则退系统 node；含 `doctor` 子命令。
  - `tools\doctor.mjs` 认分发版：包根有 `seal.json` → 打印「（分发版）」「分发目录」；**0.69.0 起分发版也带
    `skills\`**，「② 随包技能」按实际读到的报（19 个；一个都没读到才说包不完整）
    「⑤ 便携运行时 Node/ffmpeg ✓✗」；包内 ffmpeg 自动补 `DSH_FFMPEG_PATH`；桌面探针默认超时 6 s → **12 s**
    （冷机器实测热态 4.5–5.5 s，6 s 会误报「没量到」）。
  - `tools\install-ffmpeg.ps1`：镜像顺序改 **BtbN → gyan.dev**（本机实测 962 KB/s vs 74–134 KB/s）+ curl
    `--speed-limit 150000 --speed-time 20`（慢源 20 s 内低于 150 KB/s 就换源）+ 新增 `-FromZip <zip>`（离线包 payload 走这条路）。
  - 契约与验收见 [`分发版-打包与安装.md`](分发版-打包与安装.md)。
- **独立执行端第三块（S2，2026-11-12）：MCP 入口（未发版）**
  - 新文件：`src\core\definitions.mjs`（三个工具定义从 `index.js` 原样搬出，`buildToolDefinitions({host,state,settings})`
    —— DSH 与 MCP **共用同一份定义**，不再有两份 schema）；`src\mcp\rpc.mjs`（stdio 分帧 / legacy+modern 双代 /
    11 个方法 / 错误码 / 串行队列 / 取消 / 硬超时）；`src\mcp\schema.mjs`（裁剪 schema + 预算常量 + 测量函数，单点真源）；
    `src\mcp\server.mjs`（tools / prompts / resources 语义 + 结果映射 + 图片上限 + eval 门 + 收尾）；`src\mcp\prompts\{see,act,browser}.md`；
    `bin\mcp.mjs`（参数、单实例锁、日志全走 stderr）；`tools\measure-mcp-schema.mjs`；`tools\test-mcp.mjs`。
  - 协议（真 SDK 实测，`@modelcontextprotocol/client` 2.0.0 + `versionNegotiation:{mode:'auto'}` → 协商到 `2026-07-28`）：
    discover 结果字段是 `supportedVersions`（另有 `supportedProtocolVersions` 别名）；modern 结果要
    `resultType:'complete'` + 可缓存结果带 `ttlMs`/`cacheScope` + `_meta['io.modelcontextprotocol/serverInfo']`；
    未知版本 `-32022` 带 `data.{requested,supported}`；**modern 请求带 `_meta` 版本信封即视为已握手**（否则 legacy 态回 `-32002`）。
  - 预算（**现役 2026-12-28 量**，`tools\measure-mcp-schema.mjs`；门槛现值见 `src\mcp\schema.mjs` 的 `SCHEMA_BUDGET`）：
    `core` **11 572 字符 ≈ 3 363 token**（门 ≤12 000 / ≤3 500）、`--toolset full` **27 640 字符 ≈ 7 835 token**（门 ≤28 000）；
    长尾参数挪走 see 6 / act 39 / browser 20 条，schema 一律 `additionalProperties:true`（裁掉 ≠ 拒收）。
    （首发设计目标 core ≤6 800 / ≤2 000 已被历次抬门槛取代；每次抬的实测与理由逐条记在 `schema.mjs` 顶部。）
  - 结果映射：`content[]`（最多 1 张图，`maxWidth` 默认 1280，base64 PNG）+ `structuredContent {ok, ms, meta}`；
    工具失败走 `result.isError=true` 且正文以「失败码 CODE：」开头（**不转成协议错误**）；`--no-images` 只给临时 PNG 路径；
    截图默认交完即删，`--keep-shots` 才留盘；`browser eval` 默认关（`--allow-eval` 开）。
  - 台架：`tools\test-mcp.mjs` 设计 §7 的 14 条 —— 纯进程 10 条（1/2/3/4/5/8/9/10/12/14）+ 真机 4 条（6/7/11/13，
    `--real`）。真机 4 条本机实测：notepad `shot`（PNG 魔数 + `--no-images` 路径）/ `find` Document + `click`+`type` 读回 /
    Esc 锁存拒发 + `arm` 恢复 / 并发两 `wait` 串行 + `flow` 的 `meta.steps`。协议层另有 `tools\test-mcp-rpc.mjs`（59 断言）。
  - 闸门：`mcp` 门插在 `input` 与 `docs` 之间 → **10 门**；纯进程口径 **11/11 · 70 断言 · ≈35 s**（不带 `--real`，闸门不碰桌面）。
  - `package.json`：`bin` 加 `"seeact-mcp": "bin/mcp.mjs"`；`files` 本来就含 `bin`。
- **协议**：stdio，每行一条 JSON-RPC 2.0；legacy 8 请求 + modern `server/discover` + 2 通知（2026-07-28 起规范改成 per-request 版本、
  无握手，只做 legacy 会被今年新客户端连不上），不引 MCP SDK；stdout 只许协议帧；全程串行（桌面只有一个输入源）+ 单实例锁。
- **工具面**：现役 **四个**（`see` / `act` / `browser` / `routine`，2026-12-01 加第四把）；插件注册的是 core 档 ——
  DSH 插件侧 **12 275 字符 ≈ 3 558 token**（`buildClientToolDefinitions`）、MCP `core` **11 572 ≈ 3 363**
  （门 ≤12 000 / ≤3 500）、本地全量 **27 959**；0.19.0 首发时是三个、core 6 653 / 1 919。
  长尾参数进 prompts，schema `additionalProperties:true` 照收。
- **前置缺陷**：`act.parameters.properties.steps` 定义了两次（flow 数组被 drag 整数覆盖，实测 `type:integer`），
  MCP 客户端严格校验会让 `flow` 被拒 —— 0.18.1 先改成 `oneOf` 并加 `selftest` 断言。
- 排期（当时计划）：MVP 2 天（see/act 核心 + wait/expect + flow + prompt + 台架 14 条）→ 对等 +3 天（browser / 长尾 / 插件改 client + HTTP 桥）。
  现役成本只看本节上面「预算 / 工具面」两条的 2026-12-28 实测。

### 5.15 0.18.1：`act.steps` 的重复键（schema 契约修复，2026-11-12）

- 现象：`steps` 在同一对象字面量里声明两次（flow 数组 → drag 整数），JS 后写者胜，`inputSchema.properties.steps` 实际是 `integer`，flow 的数组 schema 已丢失（`src\index.js` 原 1909/1929 两行）。
- 影响：DSH 不校验（`flow` 运行时照旧可用），但按 `inputSchema` 严格校验的客户端会拒 `flow` —— 这是 MCP 独立端的前置缺陷，见 [`独立执行端-MCP-设计.md`](独立执行端-MCP-设计.md) §4.4。
- 修法：`steps` 合成 `oneOf` 两型（数组 = flow ≤12 个 act 参数；整数 = drag 路径中间点数，默认 18）；`selftest` 增断言「两型都在 + items.type=object + description 含 flow/drag」。
- 成本：`act` 7 730 → 7 724，三工具 15 982 → **15 976 字符 ≈ 4 449 token**（预算 16 000，余 24；`selftest` 硬断言）。

### 5.16 0.19.0：独立执行端首个发版（2026-11-12）

- 内容 = **S0 CLI + S1 分发版 + S2 MCP 入口**三块一起发：`seeact`（CLI）、`seeact.cmd`/安装器（分发版）、
  `seeact-mcp`（MCP server）三个入口共用 `src\core\*` 同一份实现；DSH 插件退化为第一个 client。
- 兼容性：DSH 侧工具面（15 976 字符）、三个工具定义、判据、胶囊、三条硬禁**全不变** —— MCP 是并行入口，不是替代。
- 版本口径：`package.json` / README 最新版本段 / 本 CONTRACT / 本机 `~\.dsh\AGENTS.md` 标题四处一致（`check-doc-numbers.mjs` 钉住），
  发版只走 `node tools\release.mjs --tag`（打 `v0.19.0` + 推 master + 推 tag + 复核远端）。
- 本机发版前实测：`gate.mjs` **10/10 · 159.5 s**、`test-mcp.mjs --real` **14/14 · 91 断言**（连跑 3 次）、
  `test-mcp-rpc.mjs` **59/59**、`test-cli-acceptance.mjs` **8/8**、离线安装 **20.6 s**。
- 未进 0.19.0：P2 `browser` 真机台架、P3 长尾全开（`--toolset full` 已有但未验）、P4 插件改 client + HTTP 桥。

### 5.17 P2：`browser` 通道的 MCP 台架（2026-11-12，0.19.0 之后）

- 结论：`browser` 在 MCP 侧**不用另写代码**——`definitions.mjs` 转发的 `runBrowser` 跟 DSH 侧是同一份，缺的只是台架证据。
  本次只加证据 + 一个台架隔离开关。
- 台架：`tools\test-mcp.mjs` 从 14 条 → **18 条**（新增第 15–18 条，全部 `--real`）：
  15 `open`/`query`/`shot`（无头 `file://` 页、`rect.w>0`、按可见文字命中、PNG ≤1280）；
  16 `type`/`click`/`read`（`verified` 读回、点后 `read #out` 读到 DOM 变化、空选择器元素回 `NOT_FOUND`）；
  17 `eval` 门（默认 `isError`+`EVAL_DISABLED` 且不拉起浏览器；`--allow-eval` 下算出 `name:5`）；
  18 收尾（`shutdown` → `status.running=false`、server `exit 0`、Edge 子进程真的退出）。
  纯进程口径不变：**11/11 · 70 断言**（gate `mcp` 门照旧只跑这 10 条）。
- 隔离：新增 `SEEACT_MCP_BROWSER_PROFILE`（只给台架用，`bin\mcp.mjs` 把它转成 `settings.browserProfile`）——
  无头 Edge + TMP 里的一次性 profile，跟用户那份 `dsh-seeact-browser` 完全分开；跑完删临时目录。
  真机 4 条桌面用例的记事本收尾也加了按 launch pid 兜底（只杀台架自己起的进程）。
- 实测：`--real` **18/18 · 114 断言 · ≈75 s**，连跑 3 次全绿；纯进程 11/11 · 70 断言。
  报告 [`reports\SeeAct-P2-浏览器台架-2026-11-12.md`](../../00、DSH助手/reports/SeeAct-P2-浏览器台架-2026-11-12.md)。

### 5.18 P3：长尾动作的 full 档对等（2026-11-12，0.19.0 之后）

- 结论：`--toolset full` 不是「另一份 schema」——它就是 DSH 侧 `buildToolDefinitions` 的 `parameters` 原样克隆 +
  `additionalProperties:true`，说明是 DSH 原文 + 三硬禁；台架 `tools\test-mcp-parity.mjs`（**7 条 = 纯进程 4 + 真机 3**）
  把这条对等关系和长尾动作一起钉住。**不入 gate**（`mcp` 门仍只跑 `test-mcp.mjs` 纯进程 11/11 · 70 断言）。
- 纯进程 4 条：① full vs DSH 侧 properties **逐键全等**（`JSON.stringify` 深比较，无第二份 schema）；② 长尾全开
  （`act` 14 个动作 / `browser` 17 个 / `see` 8 个；白名单外参数 full 有、core 没有）；③ 体积 full 15 658 字符
  ≤16 000，且 full − DSH = **183 字符 = 三条硬禁**（证明没有别的增量）；④ `--toolset full` 真进程 tools/list 里
  有 `method`/`dispatch`/`allowForeignWindow`/`all`/`fullPage`/`seconds`/`fps`，core 档传长尾参数不被拒
  （`additionalProperties:true` 的契约，第 14 条同口径）。
- 真机 3 条：⑤ `act` 长尾（`find{controlType,maxResults,withValue}` → `element_at` → `click{dispatch:"background"}` →
  `type{method:"clipboard"}` → `see wait element-value` 读回 → `key` → `scroll{deltaY}` → `drag{x,y,toX,toY,steps}` →
  `wait{idle,quietMs}`）；⑥ `see` 长尾（`shot{maxWidth}` → `ocr{query,maxLines}` → `watch{seconds}` → `peek` →
  `config{quality,fps}` → `status` → `stop`）；⑦ `browser` 长尾（`query{all,limit}`、`query{exactText}`、`hover`、
  `type{clear,commit}`、`keys`、`read{selector,html}`、`wait{text}`、`shot{fullPage}`、`tabs`、`close`）。
  只用台架自己起的记事本 / 离线 `file://` 页 + 无头 Edge，收尾按 launch pid 兜底。
- 实测：**7/7 · 159 断言 · 39.6 / 40.7 / 40.3 s ×3 全绿**；跑完 `notepad` 0 个、台架 Edge 0 个；复跑 `selftest`、
  `test-mcp.mjs`（11/11 · 70）、`test-fixes.mjs`（26/26）都绿。
- 顺带修的缺陷（本台架发现）：`scroll` 只给窗口目标（说明与 schema 都写着支持）时，原生侧只认 `elementId` 或
  `x/y`，回 `BAD_ARGS · Provide either elementId or x and y.` —— 现在落在**窗口中心**并做归属检查，窗口找不到回
  `WINDOW_NOT_FOUND`（`src\engine\uia.mjs`）。
- 报告 [`reports\SeeAct-P3-长尾对等台架-2026-11-12.md`](../../00、DSH助手/reports/SeeAct-P3-长尾对等台架-2026-11-12.md)。

### 5.19 P4：插件退成 MCP 客户端 + HTTP 桥（2026-11-12，随 0.20.0 发）

两件事一起做，理由是它们互为前提：插件不持引擎，才有「一份引擎给多个客户端」的需求；有了 HTTP 桥，插件才能
既当客户端又不抢桌面。

- **① 插件 = MCP 客户端**（`src\mcp\client.mjs` + `src\core\client-definitions.mjs` + `src\index.js` 接线）。
  - 传输：先读锁（`%TEMP%\seeact\server.lock`，`SEEACT_MCP_LOCK` 可覆盖）；锁里有活的 `--http` 实例且 `/health` 通
    → **attach**（不 spawn、不 kill）；否则自己 spawn `node bin\mcp.mjs --http --port 0 --toolset core …`，
    轮询锁 ≤10 s 再走 HTTP。`dispose()` 只关自己 spawn 的（`POST /shutdown` → `SIGTERM` → `SIGKILL`），attach 的实例从不杀。
  - 工具面：schema 直接用 `src\mcp\schema.mjs` 的 **core 档**（`buildMcpTools({toolset:'core'})`），不再另写一套：
    三个定义合计 **7 180 字符 ≈ 2 065 token**（0.19.0 本地全量定义 15 976 字符 ≈ 4 449 → **降 54%**）；
    长尾参数不展出但 `additionalProperties:true` 照收。
  - 执行：`content[]` 里的 text 拼成 `text`，image 的 base64 交 `host.saveImage` 变附件引用，`structuredContent.meta`
    并进 `meta`；`isError` → `meta.ok=false` + 失败码（**不抛异常**）。回归**粘性**：客户端连不上就日志一行、
    退回本地引擎定义（`__local`），工具不消失，但此时单实例保护失效（两条引擎都可能起来）。
    **0.52.0 删掉**（§5.91）：连不上就报 `MCP_CLIENT` 并给修法，不再退回本地引擎 —— 两条引擎同时起正是
    「抢鼠标」的根源；`degraded()` 保留成恒 `false` 只是调用点还在。
  - Esc：锁存在 server 侧；用户发新消息时插件 fire-and-forget 调 `act arm`（`state.armRemote`），只在常开档位做。
  - warm：`seeact/warm` 是 server 上的非标准扩展方法，插件预热 = 一次 `seeact/warm`（同时探桥；失败即降级）。
- **② HTTP 桥**（`src\mcp\http.mjs`，只给「多客户端共享一个实例」用）：`--http` 起在 `127.0.0.1:0`，
  `POST /rpc` 每请求一条 JSON-RPC 帧（Bearer token，锁里给）、`GET /health` 免鉴权、
  `POST /shutdown` 优雅退出（Windows 的 SIGTERM 收不到处理器，靠它清锁）。`x-seeact-session` 每条客户端一个 MCP 会话
  （各自的 era / inflight），10 分钟空闲回收；单实例不变量不变（第二个实例 exit 3 `ALREADY_RUNNING`，回执里有端口与锁路径）。
- 台架 `tools\test-mcp-http.mjs`：**纯进程 14 条**（锁字段与 stdout 纯净 / health / 401 / core 档握手与 `tools/list` /
  `act status` / 会话隔离 / 第二实例让位 / attach 不 spawn / 两客户端同一 pid / 未知工具 -32602 / `/shutdown` exit 0 并清锁 /
  端口真关 / 无锁时自己 spawn / dispose 清干净）+ **真机 1 条**（`--real`：插件工具面 `see shot` → server 截屏 → base64 →
  宿主附件，实测 90 555 B PNG）。纯进程进 `gate.mjs` 的 `http` 门（第 11 门）；真机不进闸门。
- doctor 加 ④ MCP 独立端：锁（pid / 版本 / 档位 / http / 端口）、`/health`、（必要时）`bin\mcp.mjs` 在位与版本对齐；
  `--json` 里是 `mcp` 字段。桥不答 health 或版本对不上 → 直接列进阻塞。
- 实测：`http` 门 14/14 · 55 断言 · 1.3 s；`--real` 15/15 · 61 断言 · 5.5 s；`selftest` 新增 4 条（同一份 schema / 体积 /
  执行映射 / 失败映射）；`test-mcp.mjs` 11/11 · 70 断言、`test-mcp-parity.mjs` 4/4 · 121 断言 未回归。

### 5.20 0.20.0 分发版：单 exe（SEA）+ 机器码注册 + 向导 + 单文件夹（2026-11-12）

用户原话：「安装手册太复杂，我要开箱即用，还要注册机制」→「还要防止被反编译」→「整个 SeeAct 装一个文件夹，和 EDI 系统一样」。

- **打包**：`tools\build-sealed.mjs` —— esbuild 把 `bin\mcp.mjs`/`bin\cli.mjs` 打成 CJS（顶层 await 全搬进 `main()`，
  `import.meta` 为空 → 用 `globalThis.__SEEACT_SELF_URL__`）→ `node --experimental-sea-config` 出 blob →
  `postject` 注入到 `node.exe` 副本 → `SeeAct.exe`（83.4 MB）。构建自检：`--version` / `machine-id` / `license`、
  签名改一位、exe 追加一字节 —— 后两者必须 exit 5。产物里出现 `.js/.mjs` 构建直接失败。
- **封条**：`seal.json` = `{body:{v,product,version,buildAt,exe:{size,sha256},files:{…}}, sig}`，Ed25519 私钥只在
  `00、DSH助手\backup\seeact-license\`；`src\license\seal.mjs` 启动前校验（签名不对 / exe 尺寸或哈希不对 / 随包文件被改 → exit 5；
  `SEEACT_SKIP_SEAL=1` 仅供维护自测）。安装器两件（`安装.cmd` / `wizard.ps1`）**不进哈希范围**——装完可以删，删了不该起不来。
- **授权**：`src\license\license.mjs` —— 机器码 `sha256(MachineGuid+hostname+CPU)` 取 20 位 Crockford；
  注册码 `SA1-<b64u(payload)>.<b64u(sig)>`（payload `{p,m,e,n,f,i}`），换机/过期/改一位都验不过；
  试用 30 天，到期 `requireLicense` 抛 `LicenseError`（exit 4）；`SEEACT_ENFORCE=1` 让源码跑也执法（自检用）。
- **状态目录（本轮改）**：分发版（`__SEEACT_SEALED__`）→ **`<安装目录>\data\`**（`trial.json` + `license.key`），
  整个文件夹就是一个完整安装，删目录＝卸载干净，和 `D:\EDI` 一个样；目录不可写（Program Files）才退回
  `%LOCALAPPDATA%\SeeAct`。源码/插件跑仍用老位置，不往仓库写状态。老版本升级时首次启动会把 `%LOCALAPPDATA%\SeeAct`
  的 `trial.json`/`license.key` **搬一次**进 `data\`（不覆盖已有）。文件夹拷到另一台机器 = 那台自己的新试用
  （旧记录改名 `trial.json.other`，不判 `tampered`）；注册表 `HKCU\Software\SeeAct\trialSeen` 仍留作防删文件重置的旁证
  （`SEEACT_NO_REGISTRY=1` 关掉）。
- **向导**：`installer\安装.cmd`（**纯 ASCII**，cmd 按 OEM 代码页读 `.cmd`）+ `installer\wizard.ps1`（UTF-8 BOM，WinForms 三步：
  选目录 → 机器码/激活/试用 → 完成页给 MCP 配置并自动并进 Claude Desktop，原文件 `.bak`）；`-Silent -Dir` 给无人值守用。
- **自检**：`tools\selftest-license.mjs` 27 项（含「别的机器的试用记录 = 本机新试用」「旧记录留 .other」）。

### 5.21 0.20.1：tag 补在分发版之后 + 向导试用文案修复（2026-11-12）

- **动机**：`v0.20.0` 的 tag 停在 `4830052`，此后 10 个提交（单 exe 分发版 `6fea900`、状态目录 `1da3fd9`、向导修复
  `7e3a722`、仓库搬家、`tools\workspace.mjs`、独立版发布仓生成器）**全在 tag 之外**，而 `package.json` 一直写 0.20.0
  —— `git clone` 到 `v0.20.0` 的人和拿到交付 zip 的人不是同一份代码。`tools\release.mjs` 只比「最大 tag 名 == 版本号」，
  查不出这种「tag 落后一串功能」，所以本轮靠人发现。已知盲点，暂未加检查（加的话：tag 之后不许有 `feat`/`fix` 提交）。
- **向导修复**：`installer\wizard.ps1` 的试用分支曾把 `$script:licensed` 置真 → 完成页对试用用户谎称注册码已写入；
  改为 `$script:TrialStarted`，完成页三态。干净目录 `-Silent` 实装 + 图形向导各走一遍，`data\trial.json` 的
  `first` = 装机时刻、`runs=1`、无 `license.key`。
- **不动的东西**：工具面 7 180 字符 ≈ 2 065 token/步、封条范围（安装器两件仍不进哈希）、`src\license\*` 逻辑。

### 5.22 0.20.2：独立版开箱即用（doctor 子命令 + ffmpeg 装法随包 + 内部文档出包）（2026-11-12）

- **动机**：0.20.0 的验收全在开发机上做 —— 有 Node、有 `~/.dsh/tools/ffmpeg`、有仓库。三样一起遮住了：
  ① 使用说明写「不用装 ffmpeg」，而 `see watch` / `peek`（gdigrab）硬依赖它，客户机器上没有、包里也没有装它的脚本；
  ② exe 只有 `machine-id` / `register` / `license` / `trial` 四个子命令，现场出问题没法自检；
  ③ 包内 `docs\` 把开发向文档（尤其 `维护笔记.md`：签名私钥位置、发版流程）一起发给了客户。
- **doctor 进 exe**：逻辑从 `tools\doctor.mjs` 抽到 `src\doctor.mjs`（`tools\doctor.mjs` 退薄壳），
  `bin\cli.mjs` 加 `doctor` 子命令，并在**授权执法之前**分派 —— 试用到期必须还能体检。分发版判定改为「包根有
  `seal.json`」（旧判据 `VERSION.txt` 是已废弃的 build-dist 布局，新包不带它）。
- **随包**：`tools\install-ffmpeg.ps1` 进包；`docs\` 只拷 `驾驶手册.md` + `独立执行端-CLI.md`
  （`驾驶手册` 是 `src\mcp\server.mjs` 按绝对路径读的那份，不能少）。缺 ffmpeg 的三处提示统一指
  `<安装目录>\tools\install-ffmpeg.ps1`（CLI 报错尾巴由 `withEnvHint` 追加，不必翻文档）。
- **口径修正**：使用说明开头、§二、常见问题三处改成「只有 `see watch` / `peek` 需要 ffmpeg；`shot` / `ocr` / `act` /
  `browser` 不需要」；实测依据：剥掉 `PATH` 与 `DSH_HOME` 里的 ffmpeg 后 `see shot` 仍出图（printwindow）。
- **工具面**：7 180 字符 ≈ 2 065 token/步 不变（doctor 是 CLI 子命令，不进工具面）。
- **进包才暴露的两处（照抄给以后加模块的人）**：
  ① `src\skills.mjs` 顶层 `fileURLToPath(import.meta.url)` —— esbuild 打成 CJS 后 `import.meta` 为空，
  任何 import 到它的入口都会在启动瞬间抛 `The "path" argument must be of type string ... Received undefined`；
  已改为 `installRoot()`（`src\core\paths.mjs` 有 `__SEEACT_SELF_URL__` 兜底）。
  ② `src\probe.mjs` 原来 `powershell.exe -Command <整段脚本>`：源码跑 5 s 回来，**exe 里子进程不退出**
  （20 s 仍在，`Win32_Process` 可见）。改为写临时 `.ps1` + `-File`（与 `vendor\scripts\windows-uia.ps1` 同路）。
  判据：**新增「找随包文件」「起 PowerShell 子进程」的代码，必须在 `SeeAct.exe` 里验一次**。

### 5.23 0.20.3：ffmpeg **本体**随包 —— 断网机器开箱即用（2026-11-12）

- **动机**：0.20.2 只让「缺了怎么装」成立，可客户机器常常没网（或不许出网），在线源又是 ≈190 MB 的包
  —— 本机实测被 GitHub 发布资产限速到 22 KB/s（≈2.4 小时）。离线装法还要人工传一个 `ffmpeg.exe`。
  既然客户机没有 100 MB 的来源，就把这一步挪到我们的打包机上。
- **解析顺序**（`src\see\vendor\binaries.js`）：环境变量（`DSH_FFMPEG_PATH` / `FFMPEG_PATH` / `DSH_FFMPEG_DIR`）
  → **随包 `<installRoot>\vendor\ffmpeg\ffmpeg(.exe)`（`source:'bundled'`）** → `$DSH_HOME/tools/ffmpeg/bin`
  → `$DSH_HOME/bin` → PATH。`installRoot()` 在 SEA 里是 exe 所在目录；源码/插件运行时是仓库根（那里没有二进制，跳过）。
- **打包**（`tools\build-sealed.mjs`）：**默认带**，源依次 `--ffmpeg <path>` / `SEEACT_FFMPEG` /
  `~\.dsh\tools\ffmpeg\bin\ffmpeg.exe`；`--no-ffmpeg` 打轻包；拷到 `vendor\ffmpeg\ffmpeg.exe`，自检多一条
  「随包 ffmpeg 能 `-version`」。**二进制不进 git**（100.5 MB）；仓库只放
  `vendor\ffmpeg\ffmpeg-LICENSE.txt`（GPLv3 全文）与 `来源与许可.md`，随 `copy('vendor')` 进包。
- **不进封条**：`seal.json` 的清单排除 `vendor/ffmpeg/ffmpeg.exe` —— 可替换、可删（删了只是 `watch`/`peek` 不可用），
  也免得每次启动对 100 MB 算 sha256；许可证与来源 md 仍**在**清单里。
- **GPLv3 合规**（对外发前读一遍 `vendor\ffmpeg\来源与许可.md`）：gyan.dev release essentials 是
  `--enable-gpl --enable-version3` 构建；随包＝分发二进制 ⇒ 附许可证全文 + 源码地址（FFmpeg 官方仓库）+
  「可提供对应版本源码副本」的书面承诺。
- **体积**：交付 zip 33.0 → **71.2 MB**（`ffmpeg.exe` 100.5 MB、zip 里 38.1 MB）。取舍：断网可用优先于体积。
- **`doctor`**：① 显示 `就绪（随包）`；缺了仍给 `tools\install-ffmpeg.ps1`。
- **工具面**：7 180 字符 ≈ 2 065 token/步 不变。

## 6. 验收（各自跑，不依赖 DSH 宿主）


- `node tools/test-engine.mjs`：起一个记事本 → find「编辑」→ elementAt 核对 → 输入文字 → wait → close。全绿才算过。
- `node tools/test-see.mjs`：起采集 → watch 3 秒 → 断言 `sheet.screen` 是 1920×1080、每帧有 `@`、`cells` 铺满整屏（不变量 `pw*sx≈1920`）→ stop 后进程归零。
- `node tools/e2e.mjs`（Lead）：`act({action:"click",...})` 的 verify 能报出变化区域。
- `node tools/test-fixes.mjs`（Lead，2026-11-09 加）：四个缺口的工具层回归 —— ① `activate` 真到前台、跨程序坐标点击被拒；
  ② `type` 焦点落上 + 读回一致；③ `shot` 单图按窗口裁剪、`ocr` 读到画面里的字并给屏幕坐标；④ `wait` 等不到时给可判断的解释。
- `node tools/test-browser.mjs`（0.7.0 加，0.33.0 起 32 步）：浏览器通道 21 步 —— DOM 矩形精度、真输入 `isTrusted`、复选框/输入框读回、`wait`（元素/URL）/`read`/`shot`/`eval`、多标签页、浮层遮挡拒点、Esc 门禁、`shutdown` 后端口关闭。离线 `file://` 页，不联网、不碰登录态。
- `node tools/selftest.mjs`：工具契约（三个工具的 action 枚举、schema、render）、settings 归一、status，以及**通道协调提示**（act 0 条时提示里必须同时出现 `browser` 与 `ocr`）。
  0.11.10 起多一条**定义体积预算**：三个定义合计 ≤ **16 400** 字符（0.33.0 起；0.17.0–0.32.0 是 16 000、0.11.10–0.16.0 是 15 000，放入 `see wait`
  后实测 15 297 ≈ 4 262 token；0.33.0 加两个 `absent` 参数到 16 306 ≈ 4 540，见 §5.13 / §5.49）；超了直接红并提示「删字 / 把细节搬进手册 `docs\驾驶手册.md`」。
- `node tools/test-wait.mjs`（0.17.0 加，真机 **19** 条（0.33.0 起）· 约 25 s，开/关空记事本、往里打字，不碰已有文档）：
  `see wait` 的四条承诺 —— 条件成立立刻返回（不等到超时）、到点必回 `WAIT_TIMEOUT` 且带「最后一拍」、
  非法谓词当场拒、`window-appears` 把标题交给后端（窗口不存在算「还没出现」而不是误报命中）；
  0.33.0 加取反条件 5 条（`window-appears` 与 `element-value` 各自「本来就没有 → 立刻命中」+「还在 → 超时」，外加非法组合当场拒）。
  跑完自己关掉本轮起的记事本并释放引擎（不然 UIA bridge 会吊住 node 进程）。
- `node tools/test-feedback.mjs`（0.18.0 加，真机 7 条 · 约 15 s，开/关空记事本）：
  `launch` 回执带窗口 id（冷启动耐心）· `act expect:{value}` 的 `contains` / `absent` / 读不到值回 `unknown` ·
  字符串 `expect` 的 OCR 判据仍在 · `find withValue` 带值 · 不带 `withValue` 不读值（默认不涨成本）。
- `node tools/test-ocr-match.mjs`（0.11.10 加，17 条 · 0.1 s，不碰桌面）：`src/see/ocr-match.mjs` 的纯函数回归 ——
  归一、编辑距离取值、容错边界（两字词**不容错**，「确定」↔「取消」不许互认）、跨词取框而非整行取框、
  近似行三条禁止条件（首字不同 / 长行 / 单字）、四路优先级（有精确命中时**不许**出近似）、同框去重与非法矩形丢弃。
- `node tools/check-doc-numbers.mjs`（0.11.10 加，**4 条**）：文档数字与代码真值一致 —— ① 工具面体积：0.20.0 起
  插件注册的是 MCP core 档，README **最新版本段**里的字符数 / token 必须等于 `buildClientToolDefinitions` 实测；
  另查 0.11.10 历史表「改后 | N」== 本地全量定义 `buildDefinitions` 实测；② 版本号：`package.json` == README 最新版本段标题 == `CONTRACT` 里出现 ==
  本机 `AGENTS.md` 标题（文件不在则跳过）；③ 闸门清单：`tools\lib\gates-manifest.mjs` 列出的门，`CONTRACT` 必须**按顺序**全部点到。
  起因：本轮抓到 `gate.mjs` 里 p0 写着「13 条」实际 14 条，以及差点给**从未存在**的 0.11.5–0.11.7 打 tag
  （真实流水 0.11.4 → 0.11.8 → 0.11.9）。
- `node tools/measure-anchors.mjs`（0.11.15 加，自检 **7 条** · 不碰桌面）：`anchors` 从「拿截图手算」变成一条命令 ——
  给一个窗口（`--pid` / `--title`），两条只读通道任选：
  **① UIA**（默认，`act find`）按 y 把按钮聚成行（容差 8px，吸收自绘控件 1~2px 抖动）、按 x 排角色，输出
  **窗口相对像素**（基准 = 窗口左上角，负原点也成立）；**② `--ocr`**（2026-11-11 加）在 **UIA 空树**的页面上
  改用 `see ocr` 的字框 —— 金蝶列表页实测全树只有 37 个节点、工具条一个都不在，UIA 那条路量不到；
  OCR 字框坐标实测就是窗口相对像素（过滤中心 48,104.5、选项 447,104.5，与 `app-profile` 现值逐个对上）。
  `--row` + `--roles "过滤=过滤,刷新=刷新"`（**可写文字也可写序号 1/2/3**；文字匹配容忍 OCR 断字，未命中直接报错、
  不悄悄少写）+ `--write <app-profile.json> --key toolbarList` 回填：现场形状是 `{ 过滤:[x,y], …, on, rule }`，
  所以**按角色合并**（只改量到的 `[x,y]`，`on`/`rule`/其他角色原样，另存一份 `_lastMeasure`）；`--diff` 只对账
  打印每个角色的 Δ、最大偏移，0 就不用写盘。挑「像工具条的行」三条：按钮数 ≥3、整行高度 ≤ 窗口 8%、
  按钮宽度**中位数** ≤ 窗口 5%（早先按「横向跨度 > 窗口 1/3」判，实测漏：金蝶工具条 9 个按钮只铺到窗口 1/4 宽）。
  验收：自检 7/7；真窗口 UIA 跑通（45 个按钮 → 5 行，回填只动指定键）；**金蝶真窗口 OCR 对账 5 个角色
  最大偏移 1 px**（2026-11-11 12:3x，`runH2.mjs A,B` 32 s 起到仓库列表，窗口 1936×1048 @-8,-8）→ 现值不用改。
  边界写在这里：工具条有 4 个纯图标按钮（新增/删除/业务操作/退出）OCR 认不出字，那部分只能靠 UIA 或人工。

- `node tools/check-pointers.mjs`（0.11.15 加，4 条 · 纯文件读取）：**指针存在性** —— 判据和口径分在三层
  （本机 `AGENTS.md` / 共享 `skills` / 插件文档），文件一改名指针就静默指空气。它查四组：
  ① 本机 `AGENTS.md` 里提到的 `reference/<文件>` 必须在某个技能目录下存在（文件不在就跳过，纯 npm 安装也能跑）；
  ② 每个技能的 frontmatter `name` 必须等于目录名，正文相对链接必须落地（`~/.dsh/skills` 下条目几乎全是
  junction，`Dirent.isDirectory()` 恒 false，得 `statSync` 跟一下；注释/代码围栏里的 `](link)` 模板示例先剥掉）；
  ③ 插件 `README`/`CONTRACT` 的相对链接；④ **实测资产真源**：`docs\kingdee\app-profile.json` 在、
  `temp\kd-rerun` 里没有副本、台架 5 个脚本不再裸读 `./app-profile.json`（走 `profile.mjs`）。
  起因：2026-11-11 把 AGENTS 两段下沉成 `reference/*.md`、又把 `app-profile.json` 搬出 temp，两件事都是
  「指针会悄悄失效」的典型；同一天台架里 5 个脚本还在读老路径。
- `node tools/test-mcp-parity.mjs`（P3 加，**7 条**：纯进程 4 + 真机 3 · ≈40 s）：`--toolset full` 的长尾对等 ——
  full 档与 DSH 侧 `buildToolDefinitions` 逐键全等、长尾动作/参数全开、`--toolset full` 真进程、以及 act/see/browser
  三组长尾动作真机跑通（记事本 + 离线 `file://` 页 + 无头 Edge，收尾按 pid 兜底）。不带 `--real` 只跑纯进程 4 条
  （≈4 s、不碰桌面）；**不入 gate**（`mcp` 门仍只跑 `test-mcp.mjs` 纯进程 11/11 · 70 断言）。
  实测 7/7 · 159 断言 · 39.6/40.7/40.3 s ×3，报告 [`reports\SeeAct-P3-长尾对等台架-2026-11-12.md`](../../00、DSH助手/reports/SeeAct-P3-长尾对等台架-2026-11-12.md)。
- `node tools/test-mcp-http.mjs`（P4 加，**15 条**：纯进程 14 + 真机 1 · ≈1.3 s / `--real` 5.5 s）：插件当 MCP 客户端 +
  HTTP 桥 —— 锁字段与 stdout 纯净、`/health`、Bearer 401、core 档握手与 `tools/list`、`act status`、会话隔离、
  第二实例 exit 3、attach 不 spawn、两客户端同一 pid、未知工具 -32602、`/shutdown` graceful exit 0 并清锁、端口真关、
  无锁时自己 spawn、`dispose` 清干净；`--real` 再跑一条全链路截屏（图经 base64 交回宿主）。
  纯进程部分进 `gate.mjs` 的 `http` 门；真机不进闸门（会截一张桌面）。
- `node tools/test-mcp-host.mjs`（0.23.0 · §5.33 加，**99 条** · 纯进程 ≈8 s）：ERP / 外部 MCP 接入。
  假 server（`tools\fixtures\fake-mcp-server.mjs`）覆盖：配置面归一与拒绝、`${VAR}` 展开、`maskServer`/`redactArgs`
  打码、坏 JSON 与坏条目隔离、原子写/删、工具名拼解、`classifyMcpTool` 全 15 个金蝶工具口径、握手与 `tools/list`、
  `isError` 折成 `ok:false`、未知工具抛错、server 崩溃给「退出」人话、超时按毫秒报、只读 server 滤掉写工具、
  起不来不抛（记 `summaries[].error`）、`createToolRunner` 接线（`defs`/`prepare`/只读拒写/写模式保存/审批闸/
  `SEEACT_NO_MCP=1`）、CLI `mcp list|path|tools|call` 冒烟。**不连真 ERP**（真机验收见 §5.33，另有手动命令）。
- `node tools/check-paths.mjs`（2026-11-12 加，**4 条** · 纯文件/环境读取）：**路径推导不再靠数 `..` 层数**。
  查：① 兄弟工作区（`00、DSH助手`）认得出来 —— 走 `tools/workspace.mjs` 的 `resolveWorkspace()`，候选顺序
  `--workspace` → `SEEACT_WORKSPACE` → `ROOT\..\..`（旧布局）→ 仓库根 `.seeact-workspace` 指针（本机数据、已 gitignore），
  认不出就红（**不许**在猜出来的位置建目录）；② 签名私钥在位；③ 指针文件（有的话）指向真目录；
  ④ `tools\*.mjs` / `src\**\*.mjs` 里没有一处靠两级以上 `'..'` 爬出包外（白名单三个：`workspace.mjs`、本检查器、
  `src\core\paths.mjs` 这个包内根目录唯一口径）。
  起因：2026-11-12 SeeAct 从 `00、DSH助手\plugins\dsh-stiger-SeeAct` 搬到 `<repo>`，
  5 个脚本里的 `ROOT\..\..` 当场从「00、DSH助手」变成「`<workspace>` / `05、SeeAct`」，**没有一处报错** ——
  打包脚本只说一句「没有私钥」，探针直接在错的位置 `mkdir` 出 `temp\eye-hand\…`；盘根那些反复出现、还带乱码的名字，
  同一条路（处置报告：`00、DSH助手\reports\D盘根-edi临时目录-盘点与处置-2026-11-12.md`，在 EDI 那个工作区里）。
- `node tools/gate.mjs`（0.11.8 加，**改完插件跑这一条就够**）：按 `selftest → ocr → ocrscale → bom → fonts → fixes → p0 → p1 → input → inputblocked → elevation → elevationrestart → mcp → http → mcphost → erp → connector → sql → shell → runexit → agenttools → approval → warm → compact → resume → tree → partial → uxbatch → card → safety → screenrev → flowepoch → flowepochui → benchmetrics → benchkingdee → review → handover → status → routine → teach → kb → kbcrypt → kbserver → schedule → archive → usage → free → freeapi → workbuddy → usage-e2e → files → attach → diagpack → stop → lease → handoff → ocrpaddle → paths → docs → pointers → steer → vision → pairing → hostshow → elementactions → standalonemini → filelink → imeguard → prompt → toolgate → batch2 → saveclosure → effectledger → dsheffect → mcpeffect → allowlist → pptbar → pptbarexit → update → skills → callable → skillref → skillsources → external → dshmini-actions → dshmini-bridge → dshmini-race → dshmini-host → dshmini-page → dshmini-shell → dshmini-wrap → dshkb → kbremote → kbremotehit → kbremotefail → kbremoteonly → kbremotecore → kbremoteaccount → kbremoteclient → kbhost → standaloneremote → standaloneremoteui → standaloneremotekb → standaloneremotekbui → workshoplocalsvc → market → plangate → grid → batch3 → miniinput → miniinputsync → mcpparity → licenseself → releasemanifest → effort → actretarget → askstop → ask → claimguard → deliveryreceipt → deskswitch → dragdirection → durablestate → history0858 → injection → kbcatalog → kingdeep1 → mcpcancel → mcprpc → modelswitch → permission → planclose → planstop → planwarm → plan → pointgate → policy → poolfallback → routinetool → routineversions → scenelifecycle → scenes → scheduletool → scheduleui → sessionmodel → sinkonarchive → skillinvoke → skillwindowstate → statusidle → stream → template → toolprogress → toolstreak → trace → typingguardsettings → version → warmengine → webchannel → webdeepseek → toollock → errorcodes` 顺序跑（**161 项**），
  每项给耗时，全绿才 exit 0；每门几条、验什么用 `--list` 看（不在这儿抄数字，抄了就会漂）、`--only <关键字>` 只跑一项（调试时用）。
  0.50.0（§5.85）加 `ocrscale` → **26 项**：紧跟 `ocr`（纯函数门之后，紧接着验真图），真起一个 9.5 pt 中文
  WinForms 窗口，钉住「试用剩余」认对 + `ocrImageScale≈2` + 词框落在窗口里，4 条、约 12 s；
  它和 `input` 一样是**自己起窗口**的门，只碰自己那个窗口。
  0.11.15 起 **8 项**（新增 `pointers`）、2026-11-12 起 **9 项**（`input` 插在 `p1` 与 `docs` 之间）、
  S2 起 **10 项**（`mcp` 插在 `input` 与 `docs` 之间：它起真进程 `bin\mcp.mjs` 跑纯进程 11 条，**不带 `--real`**
  —— 真机 8 条（桌面 4 + 无头浏览器 4）只在手动验收时 `node tools\test-mcp.mjs --real` 跑）、
  P4 起 **11 项**（`http` 紧跟 `mcp`：锁/鉴权/会话隔离/attach 共享/spawn 与优雅退出，纯进程 14 条）、
  2026-11-12 `paths` 起 **12 项**（`paths` 插在 `http` 与 `docs` 之间：搬家后 5 个脚本的路径推导静默指错，这条把它变成红的），
  0.23.0（§5.33）`mcphost` 起 **13 项**（`mcphost` 紧跟 `http`：ERP/MCP 接线的配置面与协议闸，假 server 不进真 ERP），
  0.24.0（§5.35）`shell` 起 **14 项**（`shell` 紧跟 `mcphost`：窗口壳子的 x64 产物 / WebView2 运行时 / 坏壳子回退不崩，
  24 条纯进程 —— 闸门里**不开真窗口**，免得弹窗挤掉后面 p0/p1 的前台），
  0.24.0（§5.36）`approval` 起 **15 项**（`approval` 紧跟 `shell`：问人链路 90 条（0.26.0 起含设置页数据面；0.27.0 加 401/404 说人话 3 条；0.34.0 加模板 20 家 / 模型下拉 / 存 key 7 条；0.35.0 加热键 4 条 / 小窗输入 3 条 / 侧栏 1 条，§5.51） —— 写操作先拦、允许才真写、
  拒绝不重试、id 一次性、落盘可回看；全程假 MCP + 假模型端点，**不碰桌面也不碰真 ERP**），
  0.25.0（§5.37）`erp` 起 **16 项**（`erp` 紧跟 `mcphost`：ERP 环境配置 60 条 —— 编码口径 / 密钥只落 DPAPI 密文、
  `servers.json` 与回执里没有明文 / 留空不改、显式才清 / 投影成 server 且停用不删 / 换机器解不开时明确报错 / HTTP 面；顺序的理由：两条纯函数门（`selftest` / `ocr`）放最前（不碰桌面、几十毫秒，逻辑错先挡住）；
  `bom` 紧跟其后（`.ps1` 写盘后的第一道，丢了 BOM 先跑 `check-ps1-bom --fix`）；`docs` 放最后（文档最后改，且它要读 `gate.mjs` 自己）；
  `pointers` 再跟在 `docs` 后面（它查的正是文档里的指针，改完文档顺手验）。
   0.96.0 加 `warm` 门，紧跟 `approval`：假模型端点跑两轮同会话，断第二轮请求的前两条消息（system + 第一句）
   与第一轮逐字相等、第三条是上一轮答复、第四条是新话，且第一句不重复 —— 纯进程 10 条，不碰桌面。
   0.96.x 加 `compact` 门，紧跟 `warm`（上下文压缩，照 DSH 0.3.0）：切点只落安全边界、永不劈开
   `assistant(tool_calls)` + `tool` 对 · 超线才压（估算与真 `prompt_tokens` 取大）· 摘要请求失败降级成确定性摘录
   且不抛 · 压完「头（system + 摘要）+ 尾（最近几条原样）」结构对 · `history` 回放认 `compact` 事件、
   压缩前那几轮不再重复占预算 · `loop` 端到端真发 `compact` 事件并**就地**替换 `messages`（假端点，8 组，不碰桌面）。
   2026-12-14 加 `resume` 门，紧跟 `compact`（会话断点 / 续跑，照 DSH 0.3.0）：`applyEvent` 是纯函数 ——
   `user` 重置、`summary(ok)` 收成 `done`、`summary(waiting)` 收成 `waiting`、`stopped` / `error` 各归各位、
   `usage` 这类无关事件一个字节都不改 · 只有写类动作进「动过的文件」· 最近动作 6 条 / 文件 8 个 / 失败 3 条各有上限 ·
   旁车 `<id>.resume.json` 原子写（无 `.tmp` 残留）、读坏降级成空断点、删会话连带删 ·
   `resumeNote` 只念机械事实（要求 / 步数 / 最近动作 / 动过的文件 / 失败码），干净收尾返回空串不喂 ·
   端到端断点作为一条 `user` 消息排在任务之前进第一请求（假端点，8 组，不碰桌面）。
   2026-12-14 再加 `tree` 门，紧跟 `resume`（进度树，照 DSH 0.3.0 的时间线）：`todo` 涨成四态
   （`pending` / `in_progress` / `completed` / `blocked`，**卡住必须写一句 `note` 说清卡在哪**，不写直接拒）
   + 每条可带一句 `note`（这步的结果）· 规整是纯函数（多余字段丢掉 / 坏状态退 `pending` / 超 12 条报错）·
   计数与一行摘要同口径（`7/12 · 第 8 步 …` / `卡在第 8 步 …` / `全部做完`）· 已经交过 `plan` 的，
   不带 `todos` 调一次就从计划种出整张树（步数一致、全 `pending`）· 树进会话断点（`tool_call(todo)`
   抄进 `tree`；等人收尾时 `in_progress` 落成 `blocked` 并写明在等谁，被停写「按停」）·
   `resumeNote` 把整张树念给模型、干净收尾不喂 · 树全绿才把验收逐条对账（9 组，假端点不碰桌面）。
   2026-12-14 又加 `partial` 门，紧跟 `tree`（「部分结果」标注，照 DSH 0.3.0 的 `RN:108`：读不全要明说）：
   `partial.mjs` 是纯函数（坏 reason 收 `truncated` / `shown` 说不清宁可回 `null` / `total ≤ shown` 不填）·
   一句话只讲事实（四种来路各一句、不硬编总数、没有就回空串）· `hasPartial` 认 `{partial:{…}}` 与裸对象 ·
   `find` / `msaa` 把「为什么截断」带出来（`truncationReason`）· OCR 行数被 cap 时正文与 meta 用同一个数
   （`ocrCap`）· `process` / `watch` 要 12 帧只交 4 帧就说（`framesPartial`，一次上限 8）·
   出口真接上：`tools.mjs` 交 `partial`、`loop.mjs` 的 `tool_result` 带它、`ui-server.mjs` 落盘保它（7 组，不碰桌面）。
   2026-12-14 又加 `uxbatch` 门，紧跟 `partial`（交互小抄一批，照 DSH 0.3.0：↑ 召回 / 问卡答案进输入框 /
   按会话存草稿 / 会话行复制 ID / 底栏全部归档）：五条全在 `src\web\index.html.mjs`，**服务端一行没改** ——
   ① 空框按 ↑ 起手、有字 / 有选区 / 往下翻一律把键让回输入框、一动笔退出召回、走出最新一条回到起手那份草稿、
   每会话最多 50 条且只有真发出去才记、会话 id 到了由 `adoptPendingKeys` 从 `''` 名下挪过去 ·
   ② 问卡被一句话顶掉时把卡上没交的答案换行接进输入框（**不自动发**、只认 `.ask`、空了不造答案）·
   ③ 每条会话一份草稿（文字 + 附件），切走存、切回取、点同一条不动、新会话空白、发出去就清 ·
   ④ `⧉` 走 `navigator.clipboard`（无 `execCommand` 兜底），失败把 ID 打进提示让人自己抄 ·
    ⑤ 「全部归档」两段确认（`armed` 4 s 自收、跑着的那条先挑出去、逐条走 0.39.0 既有 `/archive` 路由、收尾只刷一次列表）·
    ⑥ 实时预览浮卡（B1，照 DSH 0.3.0 的 app-cast）：`toolDone` 挑出这一屏的证据图就 `peekShow` 换一屏、
    头上写这一步的人话标题、只在 `state.running` 时露脸（回放旧会话不弹）、收尾 / 换会话自己收、`.lp-min` 收起、
    拖标题栏记 `seeact.ui.livePeekPos`、点图借 `#imgBox`、层级只到 `--z-pop`、事件第一次用才装（页面脚本跑在浮卡 HTML 之前）。
    台架 `tools\test-ux-batch.mjs`（71 条静态：`fnBody()` 取函数体钉函数 / 调用点 / 文案 / 输入法守卫 / 作用域）
    + `tools\dom-ux-batch.mjs`（55 条，真模板 + 无头 Edge + CDP + 假 `/api/*` 记账，**故意不进闸门**：
   起浏览器比纯进程贵一个数量级，交付前手跑一遍）。后者专抓静态门看不见的那类 —— 本轮正是它抓到
   「helper 写进了 `bind()`、顶层 `sendMessage` / `openSession` 调它」，合并前改成顶层才对。
   0.29.0（§5.43–§5.45）加 `handover`、`status`、`routine` 三门 → **19 项**：`handover`（凭据 + 接手，紧跟 `approval`：DPAPI 库 / `secret:named` 打字 /
  密码框不代打 / SSE 与续跑，40 条；`--desktop` 另 40 条只在人工验收跑）、`status`（摘要模式与证据，29 条：
  `/api/shot` 边界 / 进度条与失败展开 / 会话回放）、`routine`（技能草稿 + 回放，52 条；`--desktop` 56 条含真记事本回放 3 次；0.32.0 加 browser 通道、0.33.0 加 `wait` 取反，§5.48 / §5.49）。
  三条都是纯进程，不弹窗、不碰真 ERP；`routine` 的桌面回放挪窗口不进闸门。
  0.30.0（§5.46）再加 `schedule` → **20 项**：紧跟在 `routine` 后面（定时例程 **47 条，0.31.0 加到 85 条**：节奏 / 任务 XML / 运行记录 /
  断点续跑与自动暂停的状态机 / 失败通知，见 §5.47，
  并**真注册一条 `SeeAct-routine-probe-<pid>` 计划任务**、查得到、删得掉；机器策略拒建时只跳过「注册」两三项并写明，
  其余口径照判 —— 台架要能在客户机上新机器上跑）。门序上它之后仍是 `paths` / `docs` / `pointers` 三门收尾，顺序不变。
  0.36.0（§5.56）再加 `card` → **21 项**：紧跟在 `approval` 后面（`approval` 那门管独立版界面里的确认卡，
  `card` 管 **DSH 插件**这张卡：待批状态机 / 派发前拦截 / 引擎 `NEEDS_APPROVAL` 接住后重放 / 本机路由一次性·403·405，44 条；
  纯进程，不弹窗、不碰桌面）。
  0.39.0（§5.59）再加 `archive` → **22 项**：紧跟在 `schedule` 后面（会话归档：只追加一条 `archive` 事件 /
  内容与排序都不动 / 取回与反复归档以最后一条为准 / 404·400·405·401，30 条；纯进程、不碰桌面、不碰会话目录
  —— 台架自带临时状态目录）。
  0.43.0（§5.65）再加 `kb` → **23 项**：紧跟在 `routine` 后面（知识包：自写 zip 读写与坏包拒收 / 清单校验 /
  导入前全量校验（半装是不允许的）/ 同名先备份再覆盖 / 删除（有备份）/ 停用状态跨升级不丢 /
  收件箱坏包也列出来 / 打包只带清单与场景 / 装进去的正文真能进系统提示 /
  CLI `kb list|import|rm|pack|inbox`，90 条；纯进程、不碰桌面、全部落在临时目录）。
  0.79.0 再加 `kbcrypt` → **43 项**：紧跟 `kb`（知识包加密 / 签名 44 条，纯进程不碰桌面：包内层 `kb1` 与落盘层
  `kb2` 两层钥匙、换机器与换目录名都解不开、改一个字节 GCM 就废、`format: 2` 打包带 `enc`+`sig`、
  未签名只警告而 `requireSigned` 才拒、导入即换钥匙（磁盘上 grep 不到正文）、拷 `data\scenes` 到别处是 `locked`
  且界面与提示都写「本机未解锁」、篡改整包 `--force` 也不放、重打不静默摊成明文、CLI `kb pack --encrypt --sign`、
  加密包自动抬 `minSeeAct` 0.79.0 而明文包不抬）。
  0.79.1 修 OCR 整行左锚点（不新增门，门序仍是 **43 项**）：后端整行命中时按字面连续子串把行框收窄到词框，
  `ocrAnchor:"left"` 不再落到行首；模糊 / 近似命中不猜位置。同版把 UIA 后端 `ChildProcess` 的 stdio 一并释放。
  0.79.2 修 OCR 点击的激活时序（不新增门，门序仍是 **43 项**）：`activate:true` 以前只传给认字之后的
  `engine.click`，目标被盖住时归属校验先报 `WINDOW_MISMATCH`；现在 `resolveOcrPoint` 把 `activate` 一并交给
  `engine.ocr`，认得字之前就把目标抬到前台。没传 `activate` 时不抢前台。
  0.44.0 再加 `teach` → **24 项**：插在 `routine` 与 `kb` **之间**（教学模式与演示录制早就各有台架，
  一直没进门 —— 92 条纯进程 **5 s**、不碰桌面、不起窗口，漏跑的风险大于跑它的成本：该轮提示只多一段（不开时
  提示词逐字不变）/ `focused_element` 只读采样 / 草稿逐步可删 / 密码只留 `manual` / 路由 409·400）。
  门序因此变成 `routine → teach → kb`，其后三门（`paths` / `docs` / `pointers`）仍收尾。
  0.51.0（§5.90）再加 `attach` → **28 项**：排在 `files` 之后（附件 47 条：三条入口都落副本、同名编号、
  路径穿越清污、剪贴板读文件列表、带附件发消息与 jsonl 回放、`file read` 拒二进制；纯进程不碰桌面）。
  0.52.0（§5.91）再加 `lease` → **29 项**：紧跟 `stop`（桌面租约 52 条 → 0.67.0 **54 条**，纯进程、不碰桌面 —— 它就是挡
  「两份见行同时抢鼠标」的那道锁：机器级锁 + 进程内按会话再排一次 + Esc 停止归属；门自己跑时子进程统一
  `SEEACT_DESKTOP_LOCK` 指到 `%TEMP%\seeact-gate\`，绝不跟人正在用的那份抢桌面）。
  0.65.0（§5.113）再加 `handoff` → **34 项**：紧跟 `lease`（试错 3 次交给人 + 把人那一遍录成步骤，52 条纯进程、
  不碰桌面；跟着 `lease` 是因为它就是「租约抢不到时别硬试」的上层判断）。
  0.52.0（§5.92）再加 `fonts` → **30 项**：紧跟 `bom`（界面字与色只许走 token：`:root` 之外不许有硬编码颜色、
  字号只许 7 档、深浅两套色 token 一一对应；纯静态、秒级，改界面的人绕不过它）。
  0.52.1（§5.93）再加 `ocrpaddle` → **31 项**：紧跟 `lease`（随包认字件 26 条：PNG 自己解、2× 放大插值、
  两张真截图 47/47 基线、`ocrEngine` 归一与环境变量覆盖；纯 Node 不碰桌面，随包件没装就跳过认字那几项）。
  0.56.0（§5.99）再加 `steer` → **32 项**：排在收尾三门之后（插话 42 条：收件箱排队 / 下一步开头读到 /
  被停与挂起不丢 / 话比收尾还晚到会接着跑一轮 / 界面不锁输入且发送变「插话」；纯进程不碰桌面，
  假模型每步 150 ms，整门约 20 s）。
  0.57.0（§5.100）再加 `vision` → **33 项**：接在 `steer` 后面（看图 80 条：图片真的进请求体、大图缩成 JPEG、
  端点不收图时按纯文字重发一次并说清、屏幕截图补一条带图的 user 消息、一次调用最多 4 张、`SEEACT_VISION=0` 关掉、
  `/api/chat` 带附件图片端到端；0.86.0 加 E 组 22 条钉住「600 张 / 20 MB 高水位 + 量子，超了省略最老的、最新的永远发、
  占位带原图路径」（89 → **111 条**）；0.58.0 加 H 组 13 条钉住 `vision-check` 的判据本身 —— 内置测试图是 PNG、
  答对才过、**答错要红**、端点不收图说得清；纯进程不碰桌面，假端点只截请求体，整门约 3 s）。
  0.64.0（§5.112）/ 0.66.0（§5.114）那批加的 `mini`、`minihost`、`miniswitch` 三道缩窗门已随 2.23.0 退役删除；
  下面留的是这条顺序链上仍在跑的门（顺序照 `gate.mjs`）：
  ① `hostshow`（2.17.0 加）—— 「不抢焦点地亮出一扇窗」**真机** 13 条：自己起一扇**会自我最小化**的
  WinForms 窗口，验还原（`show-noactivate`）/ 前台没动（回执 + `listWindows` 的 `foreground` + 独立 pwsh 的
  `GetForegroundWindow` 三路旁证；目标自己抢的那一下必须还回）/ `topmost` 置上撤下两向 / 本来可见的空操作不改矩形 / 不给目标 `BAD_ARGS` /
  坏 hwnd `WINDOW_NOT_FOUND` 不崩 / 清掉 `hideHost` 那笔状态账 / `act flow` 四步；约 25 s，只碰自己起的那扇窗
  （前台一动，人正在打的字就断）。
  ② `elementactions` 紧跟 `hostshow`（2.18.0 加）—— 「先问元素能做哪些动作、再按名执行」**真机** 24 条：
  自己起一扇 WinForms 窗口，且**窗口自己每 120 ms 把内部状态写成 JSON**（点击次数 / 文本 / 勾选 / 选中项 / 树节点展开），
  每一步都拿窗口那一侧的真值当判据而不是回执自述 —— `listActions` 前后状态逐字段一致（只读）/
  invoke 让点击计数 +1 / setValue 文本真变 / toggle 真的 Off→On / select 换选中项 / expand-collapse 往返 /
  不支持的元素回 `ELEMENT_ACTION_UNSUPPORTED` 且窗口状态一个字节不动（**没退回成点击**）/ 只读框 `ELEMENT_READ_ONLY` /
  缺 id 与坏 pattern → `BAD_ARGS` / 全程不抢前台 / `act` 派发链的人话；约 40 s，只碰自己起的那扇窗。
  ③ `standalonemini` 排在 `elementactions` 之后 —— 独立版那颗开关 34 条（外观栏那一行真在外观节 / click 只写 `MINI_AUTO_KEY` /
  高亮读 `miniAutoOn()` / `scheduleMiniEnter()` 真消费它 / key 只有一个定义处），纯静态不起窗口。
  2026-11-24 再加 `filelink`，排在最后：聊天正文里的本机路径能点开（`POST /api/file/open` 打开、
  `POST /api/file/reveal` 在资源管理器里选中 —— 只认本机绝对路径且真在盘上，网址 / 相对路径 / 不存在的文件 /
  `.exe .bat .ps1 .lnk` 这类可执行扩展名一律拒；页面把路径包成「路径 + 位置」两颗按钮，Markdown 仍不渲染链接），
  27 条、纯进程：台架用 `SEEACT_NO_OPEN=1` 干跑，一个窗口都不弹；真 DOM 那半是 `tools\dom-file-link.mjs`
  （17 条，无头 Edge，手工跑）。
  0.76.0（§5.128）再加 `connector` → **41 项**（0.76.0 时 41 道门；`connector` 紧跟在 `erp` 后面：
  地址 / 认证 / 操作清单的口径校验（名字、方法、路径、参数、重名、40 条与 24 000 字上限，认不出就红）·
  只读靠 `annotations.readOnlyHint` 声明而不是名字正则 · `preset: http` 进同一份 erp-envs.json、投影成
  `connector-mcp` 且密钥仍是占位符（列表 / servers.json / 密钥文件里都没有明文）· 真 spawn `bin\connector-mcp.mjs`
  打本地假接口（query 拼地址 / `{id}` 路径替换 / POST 写 JSON body / 认证头 / 非 2xx 回 `isError` / 缺必填本地就挡）·
  CLI `erp save --preset http --operations '[…]'` 与 `connector-mcp --check`；纯进程，假接口只听 127.0.0.1 随机端口，
  不碰桌面也不碰任何真系统）。
  0.77.0（§5.129）再加 `sql` → **42 项**（`gate.mjs` 现有 42 道门；`sql` 紧跟 `connector` ——
  同一份「系统集成」配置面、同一套投影，坏在配置面就该紧邻着红：SQL Server / Oracle 的口径校验（方言 / 端口 /
  库名与服务名 / 账号 / 行数上限 2000 与 5000 / 超时 5–120 秒 / `encrypt` 只认 true）· 只读闸（单条 SELECT / WITH、
  写数据与改结构、`SELECT … INTO`、`FOR UPDATE`、`OPENROWSET`、拼批处理一律拒，注释与字符串里的写关键字不误判）·
  结果表（NULL / 单元格换行压平 / 到上限与超长都说清截断）· 三个工具的**真协议帧**（initialize → tools/list →
  tools/call，全部 `readOnlyHint`，表名与架构走白名单）· `preset: sqlserver / oracle` 进同一份 erp-envs.json、
  投影成 `connector-mcp` 且密钥仍是占位符 · CLI `erp save --preset sqlserver` / `erp list` 认「只读库」·
  `--check` 连不上时非零退出并说清查什么 · 界面卡片与对话框的静态标记；纯进程，唯一的真连接是敲
  `127.0.0.1:1` 听一句「连不上」，不碰真库也不碰桌面）。
  **2026-11-19 提速与抗偶发（用户问「打包装机怎么要这么久」之后改的四处）**：
  ① 看门狗从「结论打印后 15 s 无输出」缩到 **2 s**（tick 3 s → 1 s）：台架的收尾（关窗口、清草稿）都在打印结论**之前**，
  2 s 静默足够确认它没在干活 —— fixes / p0 各白等一次，合计省 ~30 s；
  ② `fixes` / `p0` 声明 `retries: 3`：失败就整门重跑（这两门 40–50 s，偶发红重跑一次比让人整轮 7.5 分钟重来便宜），
  重试后仍红照旧失败、不掩盖真回归；尝试次数写进结论与日志；
  ③ 逐门耗时落盘 `dist\_work\gate-last.json`（每跑完一门就覆盖写一次，含 `totalSeconds` / `slowest` 前五 / 每门
  `attempts` 与 `summary`），下次「哪门慢」不再靠翻终端；
  ④ `pack.mjs` 的「闸门（33 项）」改成从 `gate.mjs` 的 `GATES` 数组**现数**（当时实际 43 项；
  日志里 33/43 两个数并存会让人误判耗时构成）。
  0.11.11 实测 **7/7 · 91.1 s**（selftest 3.4 / ocr 0.1 / bom 0.2 / fixes 23.6 / p0 30.3 / p1 33.2 / docs 0.2；其中一次中途
  出 fixes/p0 瞬时红，单独复跑全绿）；0.11.10 是 7/7 · 88.5 s。
  0.11.9 起**跑前后各打一行「前置 / 收尾前」现场盘查**（常驻 UIA 后端与提示层进程数、ffmpeg 采集进程数、残留记事本数）：
  瞬时红的第一嫌疑是「上一个进程还占着桌面」，这一行让红可以直接对照归因，而不是靠猜。
  实测（2026-11-11 连跑三次）**5/5 · 95.9 s**、**5/5 · 90.2 s**、**5/5 · 85.4 s**（比 0.11.8 的 84.3/84.2 s 多
  1~11 s：两次 CIM 盘查约 3 s + p1 新增 5 条断言；第三次最接近基线）。0.11.8 那一轮里还有两次瞬时红，都不是代码回归：
  ① `fixes` 的「type 读回 / ocr 读字」同时红（`len=0`、`hit=false`）→ 单独复跑 26/26，判为**前台竞争**
  （`type` 的 5 s 读回重试用尽）；② `p1` 的「`click ocr:"确定"` 点中」红，文本里是 `click ✓` 但台架标题没变
  → **click-through activation**：`sendinput` 是真实输入，别的程序抢着前台时第一次点击被系统吃掉。
  已修台架（点击前先 `activate` 台架窗口），修后 p1 连跑 3 次全绿。这类偶发先单独复跑那一项，别急着改代码。
  **2026-11-11 13:0x 又见两类**（p0 加到 15 条之后，全量跑 8/8 · 121.7 s 与 8/8 · 116.7 s 两绿，中间夹着红）：
  ③ p0 原来用 `await sleep(3000)` 等模态台架 —— 机器忙时 `powershell.exe` 起窗 + Add-Type WinForms 要 5–7 s，
  第一条「拒发」判据打在**还没弹框的父窗口**上 → `key ✓` → 整门红（满负载复现两次，单跑偶尔绿）。已改成
  **等守卫真的开始拦**（反复发无害 Enter 直到回执出现 `TARGET_DISABLED` 点名 `SeeActModalDialog`，40×500 ms 上限），
  即第 15 条断言；⚠ 别用 `find scope:desktop` 等它，owned window 在桌面枚举里根本不出现。
  ④ 记事本冷启动 **8–9 s**（引擎后端随第一次 `act` 才起）：`launch` 回来 `windows` 为空 → p0/fixes 红在
  「没有窗口就没法继续」「find 找到编辑区 · none」。判为机器抖动（单独复跑全绿），要根治得让 `launch` 更耐心（未做）。
- `node tools/test-p0-guards.mjs`（0.11.7 加，15 条；第 15 条是 2026-11-11 加的「等模态台架真起来」）：模态守卫（同进程模态窗挡路时**拒发**输入并报 `TARGET_DISABLED` 点名挡路窗）、
  `drag` 真按钮-held 轨迹（21 点）并验证选中效果、`type` 默认替换（`clear:false` 仍是追加）。
- `node tools/test-p1-improvements.mjs`（0.11.8 加，0.11.9 补到 25 条 + 1 条按环境 skip，0.11.11 补到 26 条）：
  ⓪ `P2-1` `see status` 的屏幕一行必须是「物理像素 + 来源」；`P2-2` 近似行降级三连（合成词窗：
  「新 業」←「新增」命中且 `approx:true distance:1`；「取 消」←「确定」首字不同不降级；8 字长行 ← 2 字 query 不降级）
  + 台架上实测：台架第四行画成「新」「業」两处，`click ocr:"新增"` 命中并写「近似命中」。
  ① `ocr-probe.ps1` 台架（GDI+ 画中文、UIA 里没有子控件）上验 `click ocr:"确定"` 精确命中、
  `click ocr:"保存提交"` 对「保存并提交」按编辑距离命中（`fuzzy:true distance:1`）、差别太大的词仍 `OCR_TEXT_NOT_FOUND`；
  `ocrNth` 越界时报的是「扫了几行字」（行数，不是命中数 —— 0.11.11 修）；
  ② `drag from:{ocr} to:{ocr}` 与「起点找不到不硬拖」；③ `rectMismatch` 判据（合成矩形：越界 278 px 必抓、窗口内矩形不误报）
  + **渲染层注入**（把一条带 `rectSuspect` 的 find 结果喂给 `renderFind`，断言预警和「改用 click({ocr}) / see shot」都出现）
  + 现场 `rectSuspect`（有 WinUI/XAML 窗口时才有，否则 skip）；④ `find` 的 `rootMs` 缓存命中（第二次 ≤ 20 ms，实测 3–9 ms）；
  ⑤ `expect:"…"` 的 `in-change` 与 `absent` 两种归因（含文本判据）；
  ⑥ **`WINDOW_NOT_FOUND`**（`see({action:"ocr", windowTitle:"绝对不存在的窗口标题-ZZZ"})` → 码正确、文本里带「当前前台」「可见窗口」，实测 605–614 ms）。
  > 台架两条坑写在这里省下次的时间：PowerShell 调不到 `SetStyle`/`DoubleBuffered`（都是 protected），自绘要在 `Add_Paint` 里画；
  > Node `spawn(..., windowsHide:true)` 的 `SW_HIDE` 会落到进程**第一扇**窗口上（窗口存在但 `Visible=false`），
  > 台架在 `Shown` 里 `.Minimized → .Normal` 显式盖回来。
  > 第三条（0.11.8 收尾时踩的）：记事本里**光标/选区压着的那串字，OCR 会稳定读花**（同一帧里其它行干净），
  > 所以回归写 `TOP\nZEBRA\nEND` 让光标停在第三行、目标在第 2 行；另外剪贴板粘贴到「画面上可见」有几百毫秒延迟，
  > 紧跟着 `type` 就 OCR 会拿到粘贴前的画面 —— 结论是**别在同一拍判死刑**，工具端也因此加了自动重读。

## 7. 硬约束

- 纯 ESM、无第三方依赖、`node --check` 通过；Node ≥ 22。
- 不写死用户路径（PS 脚本路径从包位置推，找不到再退 `dsh-computer-use-win` 的安装位置）。
- 不激活/不点击用户正在用的窗口做测试：测试一律自己起记事本/计算器。
- 中文注释可以，但**代码标识符/日志关键字用英文**（便于 grep）。

## 8. 插件页「版本」卡（0.10.0，两个文件域）

宿主自带的「版本」卡只对注册表安装的包渲染，本包是 `link:` 依赖 → 自己补一块。数据面分两半，**路由前缀只能有一处定义**：

- `src/version-check.js`（宿主半侧，纯 ESM、只用 `node:` 内置）：`export const VERSION_ROUTE_BASE = '/dsh-stiger-SeeAct/version'`；
  `checkUpdate({dir, name})` 读 `dir/package.json` 的 `version` + `git ls-remote --tags --refs origin` 取最大 semver tag。
  **GitHub 开源安装例外（2026-12-15）**：`github:` 装出来的是 pnpm 硬链拷贝、没有 `.git`，GitHub 开源仓库也没有 tag；
  这类副本不 spawn git，直接 `GET https://raw.githubusercontent.com/<owner>/<repo>/HEAD/package.json` 比较版本
  （`source:'github-manifest'`），并回报 `canUpdate:false` + `updateHint`（不能 `git pull`，请去插件管理更新）。
  GitHub 的 clone 有 `.git` 时仍先走 tag；`no-git` / `no-tags` 才退回 HTTPS 清单。非 GitHub 安装不走这条回退。
  宿主 PATH 没有 git 时，兜底查 Windows 常见 Git 路径（`ProgramFiles\Git\cmd`、`LocalAppData\Programs\Git\cmd`、
  scoop / Chocolatey 等）；仍找不到才报 `no-git`，文案给出「装 Git 后重启 DSH」的动作。
  `runUpdate({dir})` 跑 `git pull --ff-only --no-edit`；`registerVersionRoutes(ctx, {base, dir, name, log})` 挂
  `GET <base>/check`、`POST <base>/update`。
  **挂载必须经 `ctx.inject(['webServer'], …)` 延迟挂载**（2026-11-09 台式机 STIGER_PC 实测）：`webServer` 是可选服务，
  插件 `apply` 早于它注册时 `ctx.get('webServer')` 取不到；旧写法此时静默 `return null`，两条路由永远不挂上，
  浏览器侧只能拿到宿主默认的非 JSON 404（卡片「无法检查更新（HTTP 404）」），toggle 一次插件才恢复、重启又复发。
  `inject` 在服务就绪时回调（已就绪则当场回调），两种启动顺序都覆盖，注销由 `webCtx.effect` 负责；
  没有 `inject` 的上下文退回当场挂一次。缺服务时不得 throw（不影响三个工具），注册失败只记一行 stderr。
- `src/client.js`（浏览器半侧）：`window.__ModuleLoader__.load({id:'dsh-stiger-SeeAct', factory})`，只 `require('react')`，
  只注册一个槽位 `plugins.detail.section`（`id:'dsh-stiger-SeeAct-version'`，`order:85`，排在宿主「来源信息」90 之前），
  `subject.kind !== 'bundle' || subject.pkg.name !== PKG` 时返回 null。`VERSION_API` 必须与宿主常量逐字一致
  （`tools/test-version.mjs` 的 V7 断言这一点）。
- 安全：路由只服务本机 —— socket 回环 **且** `Host` 回环 authority，`sec-fetch-site: cross-site` 拒；方法不对 405。
  `update` 会改磁盘源码，任何外部来源都不得触发。
- 失败面：`problem` 码是两端契约（`PROBLEM_TEXT` 逐一有中文），`route-missing` 专指「宿主返回非 JSON 404」＝路由没挂上；
  其余 `forbidden / offline / no-git / not-a-repo / no-repo / no-tags / no-manifest / no-package / auth / network / timeout / dirty /
  diverged / no-upstream / unknown`。`not-a-repo` 在 `update` 里额外说明出路（用 git 地址装的副本没有 `.git`，
  `git pull` 永远做不了 → 先 `git clone` 再从目录安装）。
- 契约测试：`tools/test-version.mjs`（离线 23 项，含真 localhost HTTP 门禁、V18 延迟挂载、GitHub 清单与 git 兜底；联网另加 R1 真仓库）、
  `tools/test-version-client.mjs`（20 项，假 React；含 GitHub 清单与 `canUpdate:false` 的卡片态）。
