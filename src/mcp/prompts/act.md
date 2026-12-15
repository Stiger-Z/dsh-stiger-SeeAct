# seeact.act · 动桌面（参数细节）

> 工具 `act` 的 `inputSchema` 只展 23 个核心参数；下面是被裁掉的长尾参数与动作语义。
> 服务端照收完整参数集（`additionalProperties: true`），严格校验的客户端也不会拦。

## 动作

| action | 语义 | 常用参数 |
| --- | --- | --- |
| `find` | 找控件（回 id / name / rect / 可读值） | `query` / `controlType` / `scope` / `maxResults` / `withValue` |
| `element_at` | 按坐标找控件（先确认点位归属） | `x` / `y` |
| `click` / `type` / `key` | 点 / 打字 / 组合键 | `id` 或 `name` 或 `ocr`；`x`/`y` 兜底，但**必须带 `expectAt`**（见下） |
| `scroll` / `drag` | 滚轮 / 拖放 | `deltaY`/`deltaX` / `toX`+`toY` |
| `wait` | 等控件状态（UIA 判据） | `id`/`query` + `expect` |
| `launch` | 起程序 / 已安装应用 | `target` / `args` / `waitWindowMs` |
| `close` | 关窗口（**不是**点确认框） | `id` |
| `activate` | 置前 | `id` / `windowId` |
| `hideHost` / `restoreHost` | 把**见行自己那扇窗**收到任务栏 / 还回原位（金蝶单据体只在宿主最小化时可编辑） | `pid` 或 `windowId` 指认宿主；`hostTtlMs` 自动还原时限（默认 300000） |
| `miniHost` | 把见行自己那扇窗**缩成贴边置顶小窗**（屏幕让出来、小窗还在；DSH 桌面端配了 `miniWindow:auto` 才会在 see/act/browser 时自动做） | `miniWidth` / `miniHeight`（逻辑像素，默认 520×600）、`miniSnap`（默认 `right-bottom`）、`hostTtlMs` |
| `listWindows` | 按 pid 数**可见顶层窗口**（弹层是独立窗口，主窗口截图看不见它们）—— 每行的 `uia:hwnd:<n>` 可直接当 `windowId` | `pid`（或 `windowId` 反查）；`includeMinimized:true` 连最小化的也数 |
| `status` | 引擎状态 | — |
| `clipboardRead` | 读剪贴板**文字**（回 `text` / `chars` / `hasFiles`；有文件时只报字数，不搬文件） | — |
| `clipboardWrite` | 把文字放上剪贴板，写完**读回自证**（`verified` + `readbackChars`）；**空串不写** —— 清空剪贴板是人的决定 | `text` |
| `processes` | 查进程（`name` 子串 / `pid` 精确）：回 `pid` · `name` · 窗口标题 · 内存 · 启动时间 —— **动手之前先确认客户端在不在、是哪一扇** | `name` / `pid` / `limit`（默认 50，上限 500）/ `allowEmpty`（查不到也算正常，回 `count:0`） |
| `arm` | 重连（清 Esc 锁存）—— MCP 没有「下一条用户消息」事件，清锁只能靠它 | — |
| `flow` | 一串动作一次往返跑完 | `steps`（≤12 个 act 参数，首个失败即停；可夹 `{"action":"wait","ms":600}` 固定延时） |

## 长尾参数（schema 裁剪掉的那些）

| 参数 | 说明 |
| --- | --- |
| `ocrAnchor` | `ocr` 命中文字的哪个位置：`center`（默认）/ `left` / `right` |
| `ocrNth` | 用第几个 OCR 命中（1 起） |
| `dx` / `dy` | OCR 命中后的偏移 px |
| `method` | 打字方式：`auto`（默认）/ `clipboard` / `sendinput` / `background`（WM_CHAR，很多程序不认） |
| `deltaX` / `deltaY` | `scroll` 水平/垂直量（正 = 下/右） |
| `button` / `clickCount` | 左/右/中键、单击/双击 |
| `toX` / `toY` | `drag` 终点（必须与起点不同） |
| `clear` | `type` / `click+text` 先清空（默认 true） |
| `allowForeignWindow` | 坐标点击落在别的程序上时是否放行（默认拒） |
| `allowBlindPoint` | 坐标点击**跳过点前核对**（只给没有字的像素用：画布 / 空白格 / 拖拽起点）；回执会标 `blind:true` 写明没核对 |
| `force` | 同进程模态框挡着时是否强发（默认不，`TARGET_DISABLED` 会点名那个框） |
| `dispatch` | 点击投递方式：`auto`（真实输入，需前台）/ `background`（PostMessage，转发未验证的忙碌自绘界面用它） |
| `pointCheckMs` | 「这个点归谁」的检查预算（默认 1500；0 = 跳过） |
| `anyWindow` | `key` 没有跟踪窗口时发给当前前台窗口 |
| `times` | `key` 重复几次（1–20），如 `keys:["down"], times:4` 走下拉列表 |
| `windowTitleNot` | `wait` 等窗口时排除的标题子串 |
| `appear` | `wait` 窗口：true 等出现（默认）/ false 等消失 |
| `idle` / `quietMs` | `wait` 改成「等 UI 安静下来」，安静多久（默认 120 ms） |
| `within` | `find` 只在这个屏幕矩形里找 `{x,y,w,h}` |
| `verifyMs` | 动作后验证等多久（默认 700 ms） |
| `withValue` | `find` 让前 10 个候选直接带可读值 |
| `from` / `to` | `drag` 的起终点（可用 `{ocr:"可见文字"}` / `{x,y}`） |
| `hostTtlMs` | `hideHost` / `miniHost` 收起来后多久自动还原（ms；默认 300000，上限 3600000；每次请求都会续期） |
| `miniWidth` / `miniHeight` | `miniHost` 小窗尺寸（**逻辑像素**，默认 520×600 = 桌面端自己声明的最小值，更小会被客户端挡回来） |
| `miniSnap` | `miniHost` 贴哪个角：`right-bottom`（默认）/ `right-top` / `left-bottom` / `left-top` |

## 坐标点击：点下去之前先自证（1.1.36）

```jsonc
act({action:"click", ocr:"供应链"})                        // 首选：坐标当场按屏上文字取，永远不过期
act({action:"click", name:"采购订单"})                      // 其次：按控件名现找现点（或先 find 拿 id）
act({action:"click", x:412, y:365, expectAt:"供应链"})      // 只给坐标：必须说这一点现在是什么
act({action:"click", x:40, y:40, allowBlindPoint:true})     // 没有字的像素才这么写（回执标「没核对」）
```

- **为什么**：金蝶右侧菜单是异步填充的，模型按上一次的截图**估出一个 y** 点下去，落在「销售管理」上，
  回执照旧「变化：有」—— 看起来成了，实际开了另一张单。坐标是「算出来的像素」，交出去那一刻就可能过期；
  `ocr` / `name` / `id` 的坐标是提交前一刻刚取的，所以这三路不需要核对。
- `expectAt` 怎么核：先在这一点问 UIA 控件名，对得上就放行；对不上再**认一次字**，看这个点落在哪一行 OCR 行框里。
  两边都对不上 → `POINT_MISMATCH`（回执里带 `foundAt`「此刻这一点上是什么」）。
- 三个失败码都表示**一个键都没发、屏幕没动**：`BLIND_POINT`（没给 `expectAt`）、`POINT_MISMATCH`（点上的不是你说的）、
  `POINT_UNVERIFIED`（这一点读不出字）。**换锚点重来，不要调坐标再点一次** —— 那正是这类事故的复现路径。
- 核对会多花 0.5–1 s（UIA 命中就不用认字）；放行的点击回执带 `checkedAt`（`asked` / `found` / `source`）。

## 宿主窗口（`hideHost` / `restoreHost`）

金蝶云星空主窗口**没有最小化时，单据体是不可编辑的**（点进去填不进值；最小化后同样的点击就能填）。
所以要改单据，先把自己这扇窗收起来，改完立刻还回去：

```jsonc
act({action:"flow", steps:[
  {"action":"hideHost", "pid": 8108},                    // 宿主按 pid/windowId 指认；不给就走祖先进程链
  {"action":"click", "name":"到货日期", "windowId":"uia:hwnd:…"},
  {"action":"type", "text":"2026-11-20"},
  {"action":"restoreHost"}
]})
```

- **收的是最小化（`SW_MINIMIZE`），不是隐藏**：窗口还在任务栏上，人随时点回来 —— 不会出现「找不回来」。
- 认不出宿主回 `HOST_NOT_FOUND`、链上有两扇一样大回 `HOST_AMBIGUOUS`（带候选清单）——**别猜，按候选给 `windowId`**。
- 三重兜底：① 每个请求续期 TTL，到点自动还原（回执里 `hostAutoRestored`）；② 引擎退出时还原；
  ③ 后端进程被打死也不怕 —— 下次启动读后端临时目录里的 `seeact\host-hidden.json` 自动还原
  （后端临时目录 = `SEEACT_TMP` → 安装根下 `data\tmp` → 系统 TEMP，实际用哪个看回执/日志）。
- 它不是输入动作（不发键鼠、不读回），所以不受 Esc 输入闸门限制，但照样排桌面租约。

## 小窗（`miniHost`）

「缩成小窗」不是「收到任务栏」：窗口**缩到 520×600（桌面端能接受的最小值）贴在屏幕右下角、置顶**，
屏幕让出来给人看，而小窗还在 —— 人能在小窗里按下停止（Esc），不用去任务栏找它。

```jsonc
act({action:"miniHost", miniSnap:"right-bottom"})   // 不给 pid/windowId 就按祖先进程链认出宿主
act({action:"restoreHost"})                          // 小窗和收到任务栏两种都还原（同一条还原动作）
```

- **DSH 桌面端默认不缩**（2.19.0 起插件配置 `miniWindow` 默认 `off`）：宿主显式设成 `auto` 时它才会在
  see / act / browser 里自动缩窗、停手（默认 20 s）自动还原；否则这条动作留给 CLI / MCP / 显式控制的场合。
- 尺寸按**逻辑像素**说；比 520×600 小会被客户端（Electron `minWidth/minHeight`）挡回来，
  回执里 `clamped:true` 会如实报 —— 不是没缩成，是那已经是下限。反过来比请求大一圈（某些窗口 /
  某些 DPI 屏会把尺寸再乘一次）也如实报 `overshoot:true`，后端会按实测比例自己修正一次。
- 贴的是**宿主窗口所在那块屏**的角（窗口被拖到副屏就在副屏贴边），不把它拽回主屏。
- 与 `hideHost` 互斥：已经收在任务栏的先被还回去再缩成小窗；`restoreHost` 两种都能还。
- 还原用 `GetWindowPlacement` / `SetWindowPlacement`（含最大化 / 最小化的原状态），回执给
  `rectMatches` 自证「矩形与缩之前逐像素一致」；还有 TTL 自动还原 + 后端启动时读标记还原两层兜底。

## 弹层是独立窗口（`listWindows`）

金蝶那种「选择单据」弹层是**另一个顶层窗口**：主窗口截图里看不到它，`find` 默认也只在主窗口里找。
「点了确认没反应」的真因常常是**它被连点出来好几个、叠在一起**（实测一次叠了 7 个）。

```jsonc
act({action:"listWindows", pid: 49096})
// → pid 49096 有 3 个可见顶层窗口（Z 序，最上在前）
//   1. uia:hwnd:1234 · 选择单据 · HwndWrapper[…XPF.App.exe;;…] · (670,207) 570×619 · 前台
//   2. uia:hwnd:5678 · 采购订单 - 新增 · … · (0,12) 1920×1056 · 后台
//   有 1 组窗口位置完全一样（共 2 个…）；误开的用 act close 收掉（=取消），别接着点
```

- 每行的 `uia:hwnd:<n>` **直接当 `windowId`** 用（`find` / `click` / `close` 都认）。
- `duplicates` 非空 = 先把误开的收掉，再干活；`前台是别的进程` 那句话 = 点了要弹菜单的动作前先 `activate` 或 `hideHost`。
- 0 扇窗户回 `NO_VISIBLE_WINDOWS`（进程没了 / 只剩隐藏宿主），不是「没找到控件」。

## 下拉 / 复合框怎么选（自绘界面实测最稳的一条）

1. **点开**：点那个 ComboBox 单元格本身（`id` 优先，坐标 `activate:true` 一起给）。
2. **选值走键盘**，不要点浮层选项：浮层随窗口移动、点慢了会自己收起来，坐标还常算偏。
   ```
   act({action:"key", windowId, keys:["home"], verify:false})            # 回到第一项
   act({action:"key", windowId, keys:["down"], times:4, verify:false})   # 走到第 5 项
   act({action:"key", windowId, keys:["enter"], verify:false})           # 确认
   ```
   ⚠ `↓` 从**当前值**开始走（当前值在列表中部时步数会错），所以先 `Home` 再数。
   或者整串塞进 `flow`，中间夹 `{"action":"wait","ms":300}`。
3. **浮层截图**：`see({action:"shot"})` 的 window 模式只画目标窗口自己，下拉浮层不在图上 ——
   要看浮层就 `see({action:"shot", scope:"desktop"})`。
4. **字段检索框**（金蝶过滤条件那种）：进入编辑态后粘贴字段名，下拉会列出候选；
   点候选文字本身（浮层是独立窗口，坐标按桌面算），**别按 Enter** —— Enter 会把没绑定的文字清掉。

## `expect` 判据
```jsonc
{"value":"1234","id":"uia:…"}   // id 省略 = 用动作目标
```

回执 `changed` / `contains` / `unchanged` / `absent`；读不到值回 `unavailable` —— **那不是「没变化」**。
像素变了 ≠ 值对了（后台投递不改像素），所以写动作后优先用 `expect` 自证。

## 返回字段

- `text`：一行结论（动作 / 目标 / 变化）+ 失败码与下一步建议。
- `structuredContent.meta`：`ok` / `code` / `ms` / `via` / `changed`（画面变化）/ `value`（expect 读到的值）。
- `flow` 的 `meta.steps`：每个子动作的结果数组（首个失败就停，后面的不跑）。
