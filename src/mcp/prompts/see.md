# seeact.see · 看屏幕（参数细节）

> 工具 `see` 的 `inputSchema` 只展 11 个核心参数；一次失败后才需要的调优旋钮在这里。
> 客户端按 schema 严格校验也不会拦：服务端照收完整参数集（`additionalProperties: true`）。

## 动作

| action | 语义 | 主要返回 |
| --- | --- | --- |
| `watch`（默认） | 等**下一次**画面变化（`seconds` 上限内） | `text`（变化框/窗口）+ 拼图 |
| `process` | **看一整段过程**：等满 `seconds` 再交，交付 `maxSheets` 张（按时间均匀抽，首尾优先） | `text`（`过程：看了 Xs · 收到 N 段 → 交付 M 段` + 每段 `[段 n/m]`）+ M 张拼图 |
| `peek` | 只看已有的那一帧，不等 | `text` + 拼图 |
| `wait` | 等条件成立（`until` 五谓词），一次调用内等到 | `meta.waitedMs` / `ticks` / `triggered`；超时带最后一拍 |
| `shot` | 一帧原图（整窗或整屏） | `text`（尺寸/比例/遮挡警告）+ 1 张 image |
| `ocr` | UIA 看不见的字 + 屏幕坐标 | 文本行 + `image:true` 时才带图 |
| `stop` / `config` | 停连续采集 / 改采集参数 | 一行状态 |
| `status` | 引擎状态（引擎是否就绪、屏多大、缩放） | 一行状态 |

## `until` 五谓词

```jsonc
{"type":"pixel-change","region":{"x":0,"y":0,"w":400,"h":200}}
{"type":"text-appears","text":"完成"}        // text-disappears 同理
{"type":"window-appears","text":"记事本"}     // 标题子串
{"type":"element-value","id":"uia:…"}         // 或 query:"数量"；text 省略 = 等框里有内容
```

- `region` 是屏幕 px 框，只在这个框里看变化；省略 = 整个目标窗口。
- `element-value` 读 UIA `ValuePattern`；没有 ValuePattern 自动回退 OCR（`meta.how` 说明用的哪条）。
- 超时回 `WAIT_TIMEOUT` + 最后一拍证据；**别用 `shot` 轮询**，`wait` 一次就够。

## `scope:"all"`：一个进程的全部窗口拼一张图（0.63.0）

金蝶「选择单据」这类弹层是**独立顶层窗口**，`scope:"window"` 截主窗时它根本不在图里 —— 于是
「点了没反应」被当成没点上、连点 7 次。`shot` + `scope:"all"` + `pid` 把所有可见顶层窗口
**竖向拼成一张图**（每块上面 22 px 深色标题条写着 `#n 标题 · hwnd · 屏幕位置`）。

```jsonc
{"action":"shot","scope":"all","pid":49096,"maxWidth":1200}
```

- `pid` 必给（或用 `windowId` 让工具取它的 pid）；两样都没有回 `BAD_ARGS` —— 先 `act listWindows` 拿 pid。
- 回执 `text` 每扇窗一行：`#n 标题 · 前台/后台 · 屏幕 (x,y) w×h · 图内 (x,y) w×h`。
- **换算**：图内 `(ix,iy)` → 找 `paneRect` 包含它的那一块 → 屏幕坐标 = `screenRect.x + (ix - paneRect.x) ÷ 比例`。
  拼图没有单一原点，别拿图内坐标直接点。
- 某扇窗抓不到画面（PrintWindow/WGC 都黑）→ 图上画灰块并在 `text` 里写明；全黑回 `CAPTURE_ALL_BLACK`。
- 有 UIA 控件就还是走 `act`（按名字/id 点）；这把抓图是给「必须看像素」和「弹层在哪」用的。

## 长尾参数（schema 裁剪掉的那些）

| 参数 | 说明 |
| --- | --- |
| `seconds` | `watch` 上限秒数（默认 3，最大 300，够就提前返回）；`process` 要看的跨度（默认 30，最大 600，**一定等满**） |
| `maxSheets` | `process` 交几张（默认 4，最大 8）；超出的按时间均匀抽掉 |
| `intervalMs` | `wait` 多久看一次（默认 600） |
| `quality` | 拼图质量 `low/standard/high/ultra`（默认 low ≈2.4 屏 px/图 px） |
| `fps` | 捕获帧率 1–30 |
| `maxLines` | `ocr` 最多回多少行（默认 40） |

## 返回字段

- `text`：一行结论 + （shot/wait 时）尺寸、比例、遮挡/模态/不响应警告 —— **比例是坐标换算依据**（图 px × 比例 = 屏 px）。
- `structuredContent.meta`：`ok` / `code`（失败码）/ `ms` / `screen` / `path`（PNG 落盘路径）/ `bounds` / `imageScale`。
- image content：只有 `shot` 与 `ocr image:true` 带；默认 `maxWidth` 1280、最多 1 张。`--no-images` 时只有文本 + 路径。
