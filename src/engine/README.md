# 模块 A · 动作引擎（`src/engine/`）

`createEngine()` 把 `dsh-computer-use-win` 的 `scripts/windows-uia.ps1 -Persistent` 拉成一个常驻子进程，
对外给出契约（`docs/CONTRACT.md` §3）里那几个永抛不出来的方法。零第三方依赖，纯 ESM，Node ≥ 22。

```js
import { createEngine } from "./src/engine/uia.mjs";

const engine = createEngine();          // 后端脚本路径自动查：插件 vendor → node_modules → DSH profile
await engine.ready();
const { items } = await engine.find({ query: "", windowTitle: "无标题" });
const { element } = await engine.elementAt({ x: 800, y: 500 });
const r = await engine.click({ id: element.id });
await engine.type({ id: element.id, text: "你好" });
await engine.wait({ query: "你好", timeoutMs: 5000 });
await engine.dispose();
```

| 文件 | 职责 |
| --- | --- |
| `ps-bridge.mjs` | 传输层：路径解析、spawn/握手/崩溃重启/dispose、UTF-8 行缓冲、请求串行化、超时杀进程 |
| `uia.mjs` | 契约层：方法语义、参数校验、元素归一化、`within` 过滤、错误码映射、`never throw` |

## 1. 线路协议（engine ↔ PowerShell）

一行一条请求，一行一条响应，UTF-8：

```text
→ {"id":7,"action":"find","args":{"query":"","maxResults":25,"nativeWindowHandle":1234}}
← {"ok":true,"query":"","results":[{...}],"scannedNodes":38,"truncated":false,"id":7}
← {"ok":false,"action":"click","error":"Element 'uia:rt:42-1' is stale ...","category":"...","id":7}
```

- 启动：`powershell.exe -NoLogo -NoProfile -NonInteractive -Sta -ExecutionPolicy Bypass -File <ps1> -Persistent`
  （`-Sta` 是键盘/剪贴板路径的硬需求；`-NonInteractive` 不影响 `[Console]::In.ReadLine()`，实测可用）。
- 子进程环境**必须删掉 `WCU_CANCEL_EVENT`**，否则第一次输入类动作就抛 `COMPUTER_USE_STOP_LISTENER_UNAVAILABLE`。
- 一次只发一条（后端是单线程状态机）；响应按 `id` 匹配，迟到/未知 `id` 直接丢弃。
- `id` 单调递增；重启后从新进程继续加，不会与旧响应串号。

用到的后端动作：`health` `find` `element_info` `click` `double_click` `scroll` `type_text` `keypress`
`wait_for` `launch_app` `close_window` `list_windows`。

## 2. 契约方法 → 后端动作

| 方法 | 后端调用 | 备注 |
| --- | --- | --- |
| `find` | `find`（`scope` 默认 `active_window`） | `query:""` = 窗口内全部交互元素；`within` 由引擎本地做"相交 + 中心距排序" |
| `elementAt` | `element_info {x,y}` | 拿的是**该点最上层**元素（UIA FromPoint 语义） |
| `click` | `click` / `double_click` | `clickCount>=2` 走 `double_click`；后台投递被拒才退前台重试一次 |
| `type` | `element_info` → `list_windows` → `type_text` | **必须**先解析出元素所在顶层窗口，见限制 1 |
| `key` | `keypress` | 带 `id` 时同样先解析窗口，避免打到前台窗口 |
| `scroll` | `scroll` | 元素优先走后台滚动，失败退真实滚轮 |
| `wait` | `element_info` 轮询 / `wait_for` + `find` | `id` 轮询 250ms；`query` 用 `wait_for condition:element` 再 `find` 补全元素 |
| `launch` | `launch_app`（`waitMs` 默认 2200） | 返回 `observedNewWindows` |
| `close` | `close_window`（WM_CLOSE） | `uia:hwnd:<hwnd>:pid:<pid>` 直接拆成 hwnd/pid，不再查元素 |
| `dispose` | 关 stdin → 等退出 → `taskkill /T /F` 兜底 | 之后可以再 `ready()`（不是终结状态） |

额外导出 `engine.status()`（排障用）：`ready / pid / psPath / psPathFrom / powershell / spawns / restarts / calls / initError / lastError / lastExit / stderrTail`。

## 3. 错误码（永不抛，全部走返回值）

`STALE_ID` / `NOT_FOUND` / `POINT_COVERED` / `TIMEOUT` / `ENGINE_DOWN` / `BAD_ARGS`

| 码 | 什么时候 | 调用方该做什么 |
| --- | --- | --- |
| `STALE_ID` | 元素 id 解析不到：`stale`、`was not observed by this backend`、`Malformed runtime element id`、后端重启过 | 重新 `find` 取新 id（别重试同一个 id） |
| `NOT_FOUND` | 窗口/元素不存在：`No top-level window matched`、`LAUNCH_NOT_FOUND`、`target window is gone` | 重新观察 / 重新 launch |
| `POINT_COVERED` | 点在目标窗口之外或被别的窗口盖住 | 换点或先激活目标窗口 |
| `TIMEOUT` | 超过单次超时（默认 8000ms）；**进程会被杀掉**，下一条请求自动重新拉起 | 缩小范围重试；不要假设后端状态还在 |
| `ENGINE_DOWN` | 后端起不来/崩了/写不进去/脚本找不到（`initError` 里带尝试过的全部路径） | 环境问题，走降级或提示用户 |
| `BAD_ARGS` | 参数缺失/非法（引擎本地拦下的也在内） | 调用方 bug |

`wait` 失败返回 `{ok:false, elapsedMs, error:"TIMEOUT"}`；`find` 失败返回 `{items:[], truncated:false, error}`。

## 4. 性能实测（2026-11-09，本机 1920×1080）

冷启动握手 1.8–2.0s（只一次）；`find` 空 query 全窗口 1.2–1.6s 冷 / 0.5–0.7s 热；`elementAt` 0.25–0.36s；
`click`（后台）0.1s；`type` 0.48–0.62s（焦点在目标窗口）/ 1.4s（剪贴板粘贴）；`wait_for` 命中 0.56–0.72s；
`launch_app` 记事本 2.6–4.2s；`close_window` 立即返回、窗口 1–2s 内消失；`dispose` ~0.3s；
超时后重连 2.9–3.3s。整套 21 步端到端 17.1–17.3s。

## 5. 已知限制（都实测过，别当 bug 修）

1. **`type` 只能定到窗口，不能定到控件**：PS 的 `type_text` 不认 `elementId`，只认窗口目标，没有目标就打给
   当前前台窗口。所以 `engine.type({id})` 一律先用 `element_info` + `list_windows` 把元素解析成它所在的顶层
   窗口（同 pid 多窗口时取"中心点落在其矩形内、面积最小"的那个），再显式带 `nativeWindowHandle + processId`；
   没有 `id` 又没有窗口目标时直接 `BAD_ARGS` 拒绝，绝不落到"前台窗口"这条路上。
2. **前台借用**：剪贴板粘贴 / `sendkeys` / 真实点击/滚轮会临时把目标窗口带到前台再还回去，结果里用
   `note`（`foreground kept: ...`、`pointer returned`、`background delivery unverified`）披露。
3. **`postmessage` 投递"未验证"**：后台点击成功但 `verified:false` 时引擎只加 note，不会再点第二次（避免重复触发）。
4. **`uia:rt:` id 只活在一个后端进程里**（注册表 TTL 300s）：后端重启/超时被杀后旧 id 全部作废，必须重新 `find`；
   窗口 id `uia:hwnd:<hwnd>:pid:<pid>` 不受影响（`close` 可以直接用）。
5. **`elementAt` 取最上层**：被别的窗口盖住时返回的是盖住它的元素（`POINT_COVERED` 是另一条路径：点了"目标窗口之外"）。
6. 后端脚本路径找不到时 `ENGINE_DOWN`，`detail` 里列全部尝试过的路径；可用 `createEngine({psPath})`、
   `DSHEH_UIA_PS` 环境变量或往 `<插件根>/src/engine/vendor/scripts/windows-uia.ps1` 放副本覆盖。
7. Windows 11 记事本会持久化未保存草稿并在下次启动恢复成带 `*` 的窗口（此时不再开空白文档）；
   当前会话改过内容后 `WM_CLOSE` 会弹窗口内保存对话框（Button「不保存」）。
8. 并行跑别的自测（例如 see 模块会弹一个 PowerShell 置顶窗口）可能盖住目标编辑区，`elementAt` 会走到
   "最上层不是目标元素"——那是环境现象，不是引擎坏了。

## 6. 自测

```powershell
node "<repo>\tools\test-engine.mjs"
```

21 步：路径定位 → `ready()` 握手 → 自己 launch 记事本 → 挑自己那份窗口 → `find` → 元素整数像素 →
`elementAt` 同 id → 中文查询 → `within` 过滤排序 → `type` → `wait` → `click` → `key` → `scroll` →
三个错误码（`BAD_ARGS`/`STALE_ID`/`TIMEOUT`）→ 超时杀进程后自动重启 → `close`（含保存对话框）→
`dispose` 杀干净 → 再 `ready()`。全程用 `nativeWindowHandle + processId` 定位，不碰用户窗口，退出码 0 = 全绿。
