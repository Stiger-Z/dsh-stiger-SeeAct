# 截图标注流水线：给其他开发/其他项目的调用说明

> 本目录随「见行（SeeAct）」插件（`dsh-stiger-SeeAct`）安装（正文里写作 `<SKILL_ROOT>`，加载时替换成真实目录）。
> 下面只讲「怎么调」，原理与金蝶专用踩坑见 `SKILL.md`。

## 一、为什么标得准（四步闭环，缺一步就不准）

| 步 | 做什么 | 用什么 | 关键点 |
|---|---|---|---|
| 1 抓图 | 抓窗口像素 | `scripts/shot-window.ps1`（或 `kd.ps1 shot`） | PrintWindow 离屏渲染：**不被遮挡、不抢前台、100% DPI**；抓到 1920×1040，裁掉 56px 标题栏 |
| 2 定位 | 求控件/文字的真实矩形 | SeeAct `act({action:"find"})` 的 `meta.items[].rect`；UIA 看不见时 `scripts/measure_words.py` | **不肉眼看、不按比例映射老图**。自绘列表：列投影切词簇 → 词 bbox → 框 = bbox 外扩 `(x-4, y-3, +8, +6)` |
| 3 画框 | 按 spec 统一出图 | `scripts/render.py spec.json` | 红 `(228,0,43)`、圆角 6、线宽 3、序号徽标、19px 图例（行高 30）。规格统一才不会一张一个样 |
| 4 验收 | 证明框真的压在框上 | `scripts/snap_check.py spec.json` | 检测截图里的框像素与 spec 框算 IoU/偏移，**期望 `MATCHED n / OFF 0`**；这是「准」的唯一证据 |

老图的坐标不能按比例套到新截图（1200×594 → 1920×984 布局比例不同），必须按第 2 步重新量。

## 二、三种调用方式

### A. 在 DSH 会话里（最省事）

直接说需求，agent 会加载 `kingdee-uia-annotate` 技能后按上表跑：

> 「用 kingdee-uia-annotate 给这张截图打框：①工具栏提交 ②付款金额列 …… 图例按手册格式」

### B. 命令行 / 任何脚本流水线（开发复用推荐）

```powershell
$SKILL = "<SKILL_ROOT>"

# 1) 抓图（pid 用 Get-Process 取；窗口须最大化）
powershell -ExecutionPolicy Bypass -File "$SKILL\scripts\shot-window.ps1" -ProcessId 12345 -Out shot.png

# 2) 没有 UIA 的界面：量词簇（返回每个词的 bbox 和现成框）
python "$SKILL\scripts\measure_words.py" shot.png 40 56 0 1920 12

# 3) 渲染
python "$SKILL\scripts\render.py" spec.json

# 4) 验收（必须 OFF 0）
python "$SKILL\scripts\snap_check.py" spec.json
```

### C. MCP 工具（当「眼睛 + 手」）

SeeAct 插件（「见行」，平时关、命中才开）的 `see({action:"shot"})`（抓单窗 1:1 图）、
`act({action:"find"})`（UIA 找元素拿 rect/center）、`act({action:"click"})`；旧 Computer Use 的 `windows_computer_use_*` 已停用。
抓图、量位、点击都走它，不需要自己写 P/Invoke。

## 三、spec.json 格式（render.py 的输入）

```json
{
  "src":  "C:\\work\\shot.png",
  "out":  "C:\\work\\shot-annotated.png",
  "origin": [0, 0],
  "boxes": [
    {"num": 1, "rect": [224, 34, 32, 26], "badge": "tl"},
    {"num": 2, "rect": [728, 174, 700, 60], "badge": "tr"}
  ],
  "legend": ["① …", "② …"]
}
```

- `rect` 是**图像坐标**：`[x, y, 宽, 高]`（左上角原点）。
- `origin`：截图左上角在屏幕上的位置。**窗口最大化在 `-8,-8` 时写 `[-8,-8]`**；
  如果 `rect` 已经按裁过标题栏的图像坐标写，就写 `[0,0]`（本项目全部用 `[0,0]`）。
  搞反就会整片偏移 8px —— SKILL.md 的排查表第一条就是这个。
- `badge`：序号圈位置 `tl / tr / bl / br`。
- `legend`：每行一条，`render.py` **不自动换行**，一行别超过约 60 个汉字。

## 四、前置条件与边界

- Windows；显示缩放 **100%**（缩放不为 100% 时 PrintWindow 尺寸和 UIA 矩形对不上）。
- 字体：`C:\Windows\Fonts\msyh.ttc`（缺了会退回默认字体，图例会变难看）。
- Python 需 `Pillow`、`numpy`；PowerShell 5.1 可跑（`.ps1` 必须带 BOM，否则中文乱码）。
- 目标窗口必须**最大化**：所有分带坐标只对最大化成立，还原态下会点到别的按钮。
- 金蝶客户端是自绘界面，UIA 常常只返回 2 个节点 → 必须用 `measure_words.py` / OCR 兜底；
  客户端若以管理员身份启动，UIA 会被 UIPI 降级成无名 Pane；这时先停下来向用户要管理员权限，同意后以管理员身份重启见行（DSH 插件里是整个 DSH，走 UAC）并复核两端权限，拒绝就结束。不要重试或给目标降权。

## 五、这套东西的边界

它保证「**框压在它该压的控件上**」，不保证「**这张图该不该出现在这里**」。
图对不对题（截的是列表还是表单、内容与标题是否一致）仍需人判断。
