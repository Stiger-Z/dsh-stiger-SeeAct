# 「看」层（module B）—— `src/see/`

插件的**唯一出图入口**。对外只有一个函数 `createSee()`，吐出来的是 CONTRACT.md §4 的 `Sheet`。
抓屏、判帧、拼图都在 `vendor/`（从 `dsh-see-now@0.2.0` 拷来 + 7 处 `[see-patch]`，见 `vendor/PATCHES.md`）。
**差分有两条通道**：`vendor/cuts.js` 的 64×36 网格（大变化、判帧层）＋ `see.mjs` 自己的 160×90 RGB 指纹
（小变化、动作刚做完的回看），后者见下文「差分灵敏度实测」。

## 用法

```js
import { createSee, SIZES, DEFAULT_QUALITY } from './src/see/see.mjs';

const see = createSee({ quality: 'low', fps: 12 });   // 也可给 ffmpegPath / maxWaitSec
// 细差通道可调/可关：createSee({ detect: { cellDiff: 12, minCells: 4, recallMs: 2000 } })
// 彻底回退修复前的行为：createSee({ detect: false })

const sheet = await see.watch({ seconds: 3 });       // 无变化也在 3s 内给一张
if (sheet) {
  sheet.png;          // Buffer，PNG
  sheet.text;         // 交付文本：首行坐标说明 + 每帧 @(px,py) 每图素 + 变化摘要
  sheet.cells;        // 每帧在拼图里的格子 { px,py,pw,ph,tier,sx,sy }
  sheet.frames;       // [{ t, tier, changed, bbox, bboxSource }]，bbox 是**屏幕物理像素**
  sheet.changeBBox;   // 所有变化帧的并集，无变化 = null
  sheet.screen;       // { w: 1920, h: 1080 }（探不到 = null，绝不猜）
  sheet.detect;       // 附加诊断：本张的 bbox 是否来自指纹通道（{ source:'fingerprint', cells, peak }），否则 null
}

await see.watch({ seconds: 4, untilChanged: true });  // 画面一变就回，不等满 4s
await see.peek();          // 有现成的就给，没有就 null（不为了非空去截新图）
see.status();              // { running, fps, quality, screen, frames, uptimeMs, ... }
see.setQuality('high');    // 下一张起生效（管线尺寸建时定死，内部重开采集）
await see.stop();          // 返回时 ffmpeg 进程数 = 0
```

`watch()` 第一次调用会**自动 `start()`**；`stop()` 之后再 `watch()` 返回 `null`（不抛），要恢复显式 `start()`。

## 语义要点

| 行为 | 说明 |
| --- | --- |
| 无变化也给图 | 到点用 `flushNow()` 交“此刻那一帧”，所以 `watch` 永远不会挂满 `seconds` 还不回 |
| `untilChanged` | 三条信号取先到：判帧层 `onKeep` 报了带差分框的帧；`pipeline.lastFrame.mcRect` 非空；**指纹细差**（含 `recallMs` 内“动作刚做完”的回看）。认到变化后等画面落定再截图 |
| 坐标 | `screen` + 每格 `sx/sy`（精确比值，非四舍五入）→ 屏幕物理像素 = `@(px,py)` + 图内坐标 × 每图素 |
| 变化框 | 两条来源：`cuts.js` 的 64×36 差分网格（每格 = `screenW/64` × `screenH/36`）；或指纹通道的 160×90 网格（每格 = 12×12 屏幕像素，文本里标 `·细差`）。拿不到就是 `null` |
| 画布 | **单帧必满幅**（一帧 = 1 档 = 整块画布），没有音轨条：low 798×450、standard 1050×600、high 1260×720 |

## 本机实测（2026-11-09，1920×1080@100%，ddagrab，fps 12）

| 项 | 实测值 |
| --- | --- |
| `start()` 冷启动 | 517–542 ms |
| 首张（low 档） | **79.8 KB / 798×450 / 1 帧 / 1 档 / 耗时 511–554 ms**（含冷启动首帧） |
| 首张（high 档） | **188–214 KB / 1260×720 / 1 帧 / 1 档 / 耗时 606–636 ms** |
| `untilChanged` 提前返回 | 实测 **1.8–2.1 s**（其中约 1.5s 是 PowerShell 起测试窗口），`changed=1`，`changeBBox` 540×450 左右 |
| 无变化 `watch({seconds:1.5})` | 1.38–1.56 s 交一张，`changed=0` |
| `stop()` | **20–22 ms** 确认 ffmpeg 归零（SIGKILL → 20ms 轮询，兜底 `taskkill /T /F`） |
| 单 ffmpeg CPU | ≈0.27 核（12fps 抓 1920×1080 缩放后传管道） |

复跑：`node "…\tools\test-see.mjs"`（**48 条断言**，全绿 exit 0，收尾 ffmpeg = 0）。

## 已知边界（不是 bug，是这一层的取舍）

1. **只在 Windows 实测**。非 Windows 走 `binaries.js` 的 PATH 查找，`screen` 可能为 `null`（`sx/sy` 随之 `null`，文本少一行坐标说明）。
2. **同时只能有一个 ffmpeg 抓屏**。工具层要保证单例；测试脚本开跑前会检查进程数，不满足直接 exit 3。
3. **`peek()` 严格“只揭锅盖”**：队列里没有现成的就 `null`，不截新图（避免模型以为拿到了“此刻”）。
4. **`untilChanged` 交的是“变化头几帧”**：`changeBBox` 因此常常比整块新窗口小（实测单格到 1110×930 都出现过）。要完整变化范围用普通 `watch`，它交出的帧各自带 bbox。
5. **换档要重开采集**：管线画布尺寸建时定死，`setQuality()` 只标记，下一次 `watch` 才重建（~600ms，`oneShot` 保证第一帧立刻出）。
6. **不带 ffmpeg**：本机靠 `%USERPROFILE%\.dsh\tools\ffmpeg\bin\ffmpeg.exe`（`binaries.js` 的 DSH_HOME 候选），打包分发时要么随包带 `bin/`，要么调用方给 `ffmpegPath`。

## 差分灵敏度实测（2026-11-09，1920×1080@100%，ddagrab，fps 12）

### 问题

两条被 Lead 复现的缺陷，根子都在**“变化”只有一条判据**：

1. **一行小字改不出来**。`vendor/cuts.js` 是 64×36 网格（每格 30×30 屏幕像素）+ `cutAbs=12` 绝对分 +
   积分需要 `REF_SCORE(4) × fps × integralSeconds`（=144）。一行 12px 高的字，命中格数少、单格分低，
   永远够不到这条线。复现：watch(2s, untilChanged) 连跑 3 次全 `changed:0 / bbox:null`，
   而 PNG 里明明多了那行字；**只有整窗口级别的变化才认**。
   Lead 的 Evidence A 更极端：`launch` 一个全新记事本窗口，`watch(0.9s, untilChanged)` 也报无变化 ——
   不是“不敏感”，而是**动作同步完成后画面早就变了，`watch` 进去时基线已经是新画面**。
2. **单帧半幅黑图**。`flushNow()` 交的单帧也按 `tiers.levelAt()` 算档位，而每交一张又 `tiers.mark()` 一次，
   档位在 1↔3 之间漂，于是同一块屏幕连拍 `1,3,1,3,1`，一半的图是「525×300 缩小图 + 右下半张全黑」。
3. **音轨条废格**：画布底部一直留 12/30/36px 的“音轨条”（本插件不录音），既白占画布高、又误导模型。

### 修法：判帧层之外再加一条**指纹通道**（不动 vendor 阈值）

```
每帧（raw rgb24, 1920×1080）
  ├─ 采样成 160×90 RGB 指纹  →  与上一帧逐格比：|ΔR|+|ΔG|+|ΔB| > cellDiff(12) 记一“格”
  │    格数 ≥ minCells(4)  →  按行聚类成**主簇**（最大那簇 + 同一行带/近邻的簇）→ 屏幕物理像素 bbox
  │    存进 recent[]，同时更新 lastChange
  └─ 仍照旧进 pipeline（cuts/pack/tiers），大变化还走判帧层
```

`watch({untilChanged:true})` 的判定因此变成三条信号取先到：
判帧层 `onKeep` 的带框帧、`pipeline.lastFrame.mcRect`、**指纹通道的 `pickChange()`**。

三个关键决定，都是为了“不许误报”：

| 决定 | 取值 | 为什么 |
| --- | --- | --- |
| 指纹网格 | 160×90（每格 12×12 屏幕像素） | 64×36 的 30px 格太粗：一行小字只占 1–2 格，跟光标/悬停噪音分不开。12px 格能框住一行字，且比字符笔画粗，抗抗锯齿差异 |
| 单格阈值 | `cellDiff = 12`（RGB 通道差之和） | 静态画面逐帧差 ≈ 0–3（编码噪声），文字出现时单格差 60+。取 12 是两者的中间带 |
| 最少格数 | `minCells = 4` | 光标闪烁、鼠标悬停、按钮 hover 只动 1–2 格；一行字 ≥ 6–8 格。**这一条是噪音控制的主力**，比调 `cellDiff` 有效 |
| 回看窗口 | `recallMs = 2000` | `act` 的动作是**同步**完成的：走到 `watch` 时变化已经发生，`lastFrame.mcRect` 早回 null。没有回看，验证永远报 changed:0（Lead Evidence A 的真因）|
| 交付去重 | `deliveredWall = Date.now()` | 一次动作连带的多条事件一起作废，同一变化不会被两张图各报一遍 |
| 落定等待 | `quietMs 80ms` / `maxMs 260ms` | 一次动作常分几帧画完（先擦后画）。认到第一个变化就截图会截到半张脸；等最后一条事件静默 80ms 再截 |

合并规则（决定 `changeBBox` 大小）：先取**格数最多的那一簇**，再把**同一行带**（y 有重叠）或**近邻**
（间距 ≤ 1 格 = 12px）的簇并进来。**不做全局并集** —— 一次输入往往同时动“文本框那一行”和“状态栏的字数计数”，
两者上下相距几百像素，并集会把 bbox 撑到整窗，等于把“哪里变了”这个信息毁掉。同一行带合并是为了
“一行字被擦、画拆成两帧”时仍能框住整行。文本里这条 bbox 会标 `·细差`，`sheet.frames[].bboxSource='fingerprint'`，
`sheet.detect={source:'fingerprint',cells,peak,grid:[160,90]}` —— 测试用它证明“不是靠放宽阈值蒙到的”。

### 实测数字（每场景 3 轮，脚本 `temp\seeact\probe-measure.mjs`）

`before` = `createSee({detect:false})`（等价于修复前只有判帧层）；`after` = 默认。
场景：launch 记事本 → 找到编辑区 → `engine.type()` 输入一行 `差分探针 ABCDEFGHIJKLMNOP`。

| 场景 | before（3 轮） | after（3 轮） |
| --- | --- | --- |
| A. 冷启动后 `launch` 新窗口 → `watch(0.9s, untilChanged)` | `changed=0 · bbox=null` **3/3**，耗时 939 / 958 / 957ms（等满超时） | `changed=1` **3/3**，耗时 **8 / 10 / 14ms**；bbox 576×660 / 564×660 / 564×648（盖住新窗口主体） |
| C. `watch` 期间输入一行（变化发生在 watch 里） | `changed=0` 2/3（等满 4034 / 4032ms）；1/3 的 `changed=1` 是**假阳性**：bbox 只有 30×30，落在 y=1050 的任务栏（时钟跳分） | `changed=1` **3/3**，`engine.type()` 返回后 **246 / 265 / 272ms** 报出；bbox 240×24、168×24（高度 = 一行字） |
| D. 输入完 300ms 才 `watch`（**动作→验证的常态**，靠回看） | `changed=0` 2/3（3051 / 3069ms 等满），1/3 假阳性 30×30 任务栏 | `changed=1` **3/3**，`watch()` 调用后 **9 / 13 / 49ms** 返回；bbox 168×24 |
| F. 再输入一行、立刻 `watch` | `changed=0` **3/3**，耗时 3050 / 3065 / 3055ms | `changed=1` **3/3**，226 / 228 / 294ms；bbox 120×24 |
| E. 静置 1.5s 再 `watch(2s)`（光标闪烁 / 时钟噪声） | `changed=0` 3/3 | `changed=0` **3/3**（2037 / 2065 / 2053ms，不误报） |
| B. 静止连拍 3 张/轮（共 9 张） | `changed=0`，无细差通道 | `changed=0` **9/9**；单帧满幅 1050×600、tier 全 1、利用率 100%、无音轨条；**指纹事件增量 0** |
| `stop()` 后 ffmpeg 进程数 | 0 | 0（每轮都在 finally 里核过） |

`tools\test-see.mjs` 里另有**对着 WinForms 真实文字矩形**的断言（`GetPositionFromCharIndex` 量出来的，
不是猜的）：⑧a 从文字落屏到返回 **147–247ms**，bbox 覆盖真实文字区且在 ±1 格（12px，断言给 32px 余量）内；
⑧b 动作后 400ms 才 watch（回看通道）**7ms** 返回、`detect.source='fingerprint'`、bbox 108×36 对真实 108×25。
连续 5 张静止图 `changed` 合计 0–1 帧（容忍任务栏时钟整分跳）。

### 单帧满幅 / 音轨条

- `vendor/pipeline.js::seqOf()` 第 7 处补丁：`batch.length===1 → [1]`。修复前 trace `1,3,1,3,1`、
  PNG 181106/72192/182400/72761 字节（半幅那几张明显更小、右下半张全黑）；修复后
  静止连拍 5 张 × 3 轮 = **15/15 单帧满幅、tier 全 1、`pw===w && ph===h`、利用率 100%**。
- 音轨条：`createPipeline({audioStrip:false})` + `buildText()` 删掉 `音轨条 30px` 那行。
  画布 low 798×**450**（原 462）、standard 1050×**600**（原 630）、high 1260×**720**（原 756）；
  交付文本 grep `音轨条` = 0 命中（test-see ⑦ 断言）。

### 代价（为什么可以接受）

- **CPU**：每帧多 160×90 = 14 400 次整数采样/比较（12fps → ~173k 次/秒），相对 PNG 编码可忽略（估算，未单独 profiler）。
- **内存**：两帧指纹 `160*90*3*2 ≈ 86 KB`。
- **延迟**：认到变化后多等 80–120ms 落定；`untilChanged` 实测 147–294ms 返回，仍远低于 1s 的要求。
- **token**：不变（图还是那张图，只是 bbox 更准、单帧不再半空）。
- **回退**：`createSee({detect:false})` 一行退回到修复前的行为；`detect:{cellDiff,minCells,recallMs}` 可调。
  测试 `⑦` 里有一条断言专门核 `detect:false` 时 `status().detect.enabled === false`。

### 顺带修掉的第三件事：`stop()` 的代次栅栏（缺陷 B）

`stop()` 可能落在“换档重启链”或“在飞的 `start()`”中间，重启出来的 ffmpeg 没人收（e2e 收尾实测残留 1 个）。
`see.mjs` 现在给 `gen` 加两道栅栏：`ensurePipeline(myGen)` 进门前核代（排队期间有人 stop 就不再重启）、
`stopCapture()` 之后再核一次；`start()` 自己也在 `await` 之后核 `my !== gen` 就放弃 launch。
test-see ⑨ 断言：并发两个 watch 触发重启 + `stop()` 抢在中间 → **立刻 0、+500ms 仍 0**、被打断的 watch 返回 `null`；
`stop()` 抢在在飞的 `start()` 中间 → **立刻 0、+400ms 仍 0**。
