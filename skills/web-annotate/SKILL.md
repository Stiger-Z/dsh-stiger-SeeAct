---
name: web-annotate
description: 在正在跑的 Edge / Chrome 页面上画红框 + 编号 + 短标签，让人一眼看到「就是这一块」，画完可截图给他看、事后擦掉。用于指着线上页面某处说话（这块不对、要点这里、这段要改）、或替人确认某个元素在页面上的确切位置。不是给操作手册配图（那走 manual-shot），也不是点页面（那走 browser click/type）。
---

# 网页画圈（web-annotate）

**为什么有这个技能**：见行客户端原来有颗「标注当前页」按钮，但它只能在带 `--remote-debugging-port` 的 Edge 上跑；
本机默认浏览器是华为浏览器，所以那颗按钮基本用不上，2026-12-08 已从界面上撤掉。
能力本身没删，留在执行核：`browser({ action: "annotate", regions: [...] })`。这个技能就是它的用法。

## 0 先判一句话

**这件事非得在人家屏幕上画出来吗？** 能用一句话 + 一张普通截图说清楚，就别画。

| 场景 | 走哪儿 |
|---|---|
| 静态界面做成手册 / 培训配图 | `/manual-shot`（整窗截图 → 量墨迹打框 → 说明块 → 机检） |
| 指着**线上正在跑的页面**说「这块不对 / 点这里」 | 本技能 |
| 真要在页面上点、填、翻 | `browser` 的 `click` / `type` / `open`（不用标注） |
| 桌面程序（金蝶客户端、BOS 设计器） | `/kingdee-uia-annotate`、`/kingdee-bos-drive` —— `annotate` 只认 Chromium 页面 |

## 1 硬口径

| # | 口径 | 判据 |
|---|---|---|
| 1 | **坐标是视口 CSS 像素** | 直接抄 `snapshot` / `query` 返回的 `rect`（`x,y,w,h`）。不是屏幕像素、不是截图缩放后的像素、不是 DPI 放大后的像素 |
| 2 | **先滚到可见再量** | 元素在视口外时 `rect` 给的是负值或超出视口，画出来会跑到框外。先 `scroll` 到位，再取 rect |
| 3 | **一处一句短标签** | `label` ≤60 字（超了截断），写「这块要改成 XX」这种人话，不写坐标；没给就编号 `#1` |
| 4 | **一次最多 20 处** | 多了人看不清；要么分批（画 → 让他看 → `clear` → 再画），要么改用文字描述 |
| 5 | **用完必须擦** | `annotate({clear:true})`。红框是画在**页面 DOM 里**的，留着他本来干净的页面就被你改花了 —— 交给用户之前一定擦掉，除非他明确说「先留着」 |
| 6 | **画完要给他看** | `shot` 截图（或直接说「框已经画在页面上了」）。只画不说是白画 |

## 2 四步链

1. **接上页面**
   `browser({ action: "launch", url: "<要标注的地址>" })`
   —— 让执行核自己起 Edge 并带上**独立 profile 和固定调试端口**（这是最稳的一条路）。
   页面已经在别的 Edge 里开着 → `browser({ action: "attach" })`；接不上的原因看 §3。
2. **定位**
   `browser({ action: "snapshot" })` 或 `browser({ action: "query", selector / text })`，拿元素的 `rect`。
   只凭记忆写坐标会偏 —— 尤其是滚动过、窗口缩放过、有吸顶头的时候。
3. **画**
   ```js
   browser({
     action: "annotate",
     regions: [
       { x: 412, y: 128, w: 260, h: 34, label: "这个按钮点不动" },
       { x: 412, y: 180, w: 520, h: 120, label: "这块数据对不上" },
     ],
   })
   ```
   返回 `{ ok, drawn, url, regions }`；`drawn` 是真正画上去的数量。
4. **给人看，然后擦**
   `browser({ action: "shot" })` → 图给他；一说完 `browser({ action: "annotate", clear: true })`。

## 3 失败分流

| 回的错误 | 真实原因 | 怎么办 |
|---|---|---|
| `BROWSER_DOWN` + 「没找到在跑的调试端口」 | 那个 Edge 是从桌面图标开的，没带调试端口 | 别去找端口了：`launch` 一次，让执行核自己起带端口的 Edge，在它里面打开这个地址 |
| 同上 + 「Chromium ≥136 不许在系统默认 profile 上开调试端口」 | Edge/Chrome 从 136 起拒绝在默认 profile 上调试 | 同上：只能用它自己起的独立 profile；这也意味着**登不进你的账号**，要登录态就让 agent 直接操作你已开的窗口（`act`）而不是网页 |
| `BROWSER_START_FAILED` | profile 被另一个进程占着 / 浏览器起来就退了 | 关掉那个 profile 的窗口再试；别 `Stop-Process` 别人的浏览器 |
| `NO_TAB` | 接上了但没有可用标签页 | `browser({ action: "open", url })` 开一个 |
| `BAD_ARGS` + 「没有有效 w/h」 | 传了 0 宽高的 rect（元素 `display:none` 或没渲染） | 换一个元素，或先 `scroll` / 展开再量 |
| `NOT_VISIBLE` | 元素不在视口里 | 先 `scroll`，再重新 `snapshot` 取 rect |
| `USER_TYPING` | 用户正在这个页面上打字 | 停手等他打完；他说「现在就做」才 `force:true` |

**别做的事**：不要为了标注去改页面结构、不要注入自定义脚本、不要用截图坐标反推 rect（两套坐标系，必错）。

## 4 一句话交接

标注这种东西**只给人看一次**：画 → 说清哪块 → 擦。留着一屏红框，用户下次打开页面会以为中了病毒。
