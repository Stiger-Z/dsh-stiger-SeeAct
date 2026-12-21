# vendor/ 来源与补丁记录

## 来源

`dsh-see-now@0.2.0`（本机打了 P1 坐标补丁的那份），原文件在：

```
%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-see-now\src\
```

拷贝日期：2026-11-09。**原样拷贝，只改了下面 7 处**，其余一个字节没动（`diff` 可核）。

| 文件 | 作用 |
| --- | --- |
| `capture.js` | 抓屏：ffmpeg 参数、`spawnFrames`（逐帧同步回调）、引擎探测 `pickScreenEngine` |
| `pipeline.js` | 判帧 + 留帧 + 拼图 + 出 sheet（本层唯一的“业务核心”） |
| `pack.js` / `tiers.js` / `cuts.js` | 装箱、档位、64×36 差分网格 |
| `sheet.js` / `png.js` / `layout.js` / `tokens.js` / `scale.js` | 画布合成、PNG 编码、格子布局、token 口径、缩放 |
| `binaries.js` | 找 ffmpeg（环境变量 → DSH_HOME → PATH） |
| `display.js` | 屏幕物理分辨率探针、坐标反算（**P1 补丁所在文件，交付文本由它生成**） |

**没有拷 `index.js`**（82 KB，捆着声音/陪看/悬浮窗/offload，与「看」层无关），也没有拷
`runner.js`（它的 watch 循环带声音、文件源、portal，本层自己写了更小的循环）。

## 补丁（7 处，都在文件里标了 `[see-patch]`）

| # | 文件 | 改什么 | 为什么 |
| --- | --- | --- | --- |
| 1 | `pipeline.js::keep()` | 尾部加 `onKeep({t,via,tier,score,gridBox})` 钩子（try 包住） | `watch({untilChanged:true})` 要“判帧层一发现变化就提前返回”。没钩子只能轮询 `log`，既延迟又要靠猜字段 |
| 2 | `pipeline.js::flush()` | `sheet.frames[]` 多带 `score` / `gridBox`（= `f.mcRect`，64×36 网格含端点） | 交付层的 `frames[].bbox` / `changeBBox` 只能从它换算，别的来源都是猜 |
| 3 | `pipeline.js::flushRegion()` | 同上 | region 路径也要能算变化区域（保持一致，避免“改了主路径忘了它”） |
| 4 | `pipeline.js::flushNow()` | 注入的“此刻那一帧”多带 `score` / `mcRect` | 否则 `flushNow` 交出的图永远报 `changed:false`，而它恰恰是“刚变过那一刻”的图 |
| 5 | `capture.js::spawnFrames()` | 返回值加 `get pid()` | `stop()` 要轮询 pid 存活、必要时 `taskkill /T /F` 杀进程树；没 pid 就没法确认“进程归零” |
| 6 | `pipeline.js`（`peek()` 后） | 加只读 getter `lastFrame` → `{t,score,mcRect,wall}` | `untilChanged` 的“第一次变化”要能看见**判帧层压掉的那些帧**。实测：一个 800×600 的深色窗口弹出时 scorer 报过 `score 32.8` / `mcRect` 非 null，但被判成“前景停住”没 `keep`，只靠 `onKeep` 钩子会一直等到 20s 静默 floor —— 加上这条才真是“一变就回” |
| 7 | `pipeline.js::seqOf()` | 单帧批次固定返回 `[1]`（**一帧 = 1 档 = 满幅**），不再走密度档位 | 单帧也按 `tiers.levelAt()` 算档位时，`flushNow()` 每交一张就 `tiers.mark()` 一次，档位在 1↔3 之间漂：同一块屏幕连拍会在「1050×600 满幅」和「525×300 半幅、其余全黑」之间**交替**（实测 trace `1,3,1,3,1`；PNG 181106/72192/182400/72761 字节）。单帧缩格子没有任何 token 收益，只会把画布打空 |

补丁都是**加字段 / 加回调 / 修单帧档位**，不改任何判定阈值、不改出图尺寸、不改文本格式。

> 另外：**差分灵敏度的第二通道不在 vendor** —— 160×90 RGB 指纹、`recallMs` 回看、合并交付都在
> `src/see/see.mjs` 里实现（不改 vendor 的判帧阈值），见 `README.md`「差分灵敏度实测」。

## 升级注意

`dsh-see-now` 升级后，这里的副本**不会自动跟着变**。要同步时：
把上表 12 个文件重新拷一遍，再按 `[see-patch]` 标记重放 7 处补丁（每处都有成段注释，搜 `[see-patch]` 就能定位）。
`display.js` 是 P1 补丁的载体 —— **升级后必须核对 `coordHeader()` / `frameCoord()` 是否还在**，
丢了这两行函数 = 交付文本里的「屏幕 …（物理像素）」和「@(px,py) 每图素 X.XXpx」会整体消失。
