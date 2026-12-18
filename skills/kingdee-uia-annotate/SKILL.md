---
name: kingdee-uia-annotate
description: 在金蝶云星空（Windows 客户端）里看屏、点得准、录得对：进窗口先做五步校准（钉窗 / 校坐标 / 看遮挡 / 探 UIA / 认焦点），再按侧边栏、功能栏、单据三区各用各的手段；含明细行进编辑态、F7 基础资料选值、必录提示怎么补、给截图打准红框。用于录单/填单/下推、点菜单页签、红框错位修正、必须看屏幕才能做的活；数据读写走 kingdee MCP。
user-invocable: false
---

# 金蝶云星空截图标注（UIA 精确版）

解决两件事：**红框怎么落准**、**怎么点金蝶不会点偏**。
2026-11-03 实测重建，样本：一张「其他应收单_新增」的客户端截图（6 框全部 `d=(0,0)`）。

## 工具现状（2026-11-11 改口径，先看这段）

本技能原来基于 **Computer Use 插件**（`windows_computer_use_*` / `get_window_state`），那个包已停用，工具名不存在了。
现在**同一个能力在 `dsh-stiger-SeeAct`（「见行」）**：平时不挂，命中「必须看屏幕 / 点窗口」时
`set_bundle enabled:true`；**收尾不用手动关**（0.11.16 起插件在会话结束/换会话时自己收；别按任务反复 toggle。
开关是热的；判据与分流见 `skill seeact-drive`）。工具名对照：

| 旧（Computer Use） | 现在（SeeAct） |
| --- | --- |
| `get_window_state` 截图 | `see({action:"shot", pid \| windowTitle})`（单窗 1:1，蓝框会画上） |
| `get_window_state` 控件矩形 | `act({action:"find", windowId, controlType, name})` → 每个候选带 center 矩形 |
| `click(x,y)` | `act({action:"click", windowId, x, y, verify:false, method:"sendinput"})`（点前先 `activate`） |
| `find` + 点击 | `act({action:"click", name:"保存"})`（找+点一次完成）或 `ocr:"画面上的字"` 按字点 |

打框本身**不需要**插件：`rects.py` / `render_batch.py` 直连像素，照旧可用（`scripts/` 那套）。

> **要点金蝶客户端 GUI 之前先读 [`reference/客户端口径.md`](reference/客户端口径.md)**：模态框先探、坐标只对最大化成立、
> `anchors.grid9`/`anchors.toolbarList` 的窗口相对像素、列表页 UIA 可能是空树、UIPI 权限级别、不保存不提交、
> 记事本测试卫生 —— 都是踩过的坑，别现试。

> 正文已全部换成 SeeAct 调用；只在读旧报告/旧日志见到 `get_window_state` / `windows_computer_use_*` 时按上表换算；
> 脚本名（`kd-click.ps1` / `rects.py` / `render_batch.py` …）不变，那些是纯 PowerShell/Python，不依赖插件。

## 进窗口先校准，再动手（2026-12-02 实测，跳了必踩）

五步，缺一步就是「点了没反应」或「点错列/点错窗」：

1. **钉窗**：`act activate` + `act listWindows pid` 拿 hwnd 和窗口矩形，记下尺寸（后面坐标都相对它）。
2. **校坐标**：`see shot` 的 window 图与 `scope:"desktop"` 图比例不同（本机 DPI 125% 时同一元素横差 ~300 px）——
   点击坐标只用 **OCR / `element_at` 回执**，或 desktop 图 × 比例；**别拿 window 截图里的像素直接点**。
3. **看遮挡**：置顶浮窗（飞书会议、DSH 侧栏）会吃掉窗口右侧 —— 先最小化它/把金蝶缩到左侧 1300 宽，再动右上角。
4. **探 UIA**：`find controlType:Button` 一轮（工具栏/弹窗按钮都带名字）；有名字 `click id`（`background:Invoke`），
   查不到名字的自绘图标才走坐标 + `allowBlindPoint`，**点完立刻 `see shot` 确认**。
5. **认焦点**：`click id` 只选中不给键盘焦点，紧跟的 `type` 会打进上一个焦点 —— 填字段一律「坐标点格心 → `type` → 读回」。

## 三区的看法与点法（同一个程序，三种手段）

| 区 | 怎么找 | 怎么点 | 判据 |
| --- | --- | --- | --- |
| 侧边栏 / 菜单树 / 九宫格 | `find controlType:"MenuItem"` 有名字的直接拿；九宫格、搜索🔍 这类自绘图标 UIA 只有匿名 `Image`/`Pane` | 有名字 `click id`；没名字 坐标 + `allowBlindPoint`，点后截图 | 出现新页面的字（**不认「变化：有」**） |
| 功能栏（工具条 / 页签） | `find controlType:Button`（实测一次回 29 个带名字坐标）；页签 `click ocr:"页签名"` | `click id` 首选；页签 `click ocr` | 页签高亮、新页出现 |
| 单据 · 明细 | `find controlType:"Custom"`，名字 `Row N, Column M: 值`；表头字段 UIA 只给容器（`KDPopupBaseEdit` / `KDComboBoxEdit`），**没有字段标识** | 明细走 `act grid` 或「点格心 → type → 读回」；表头 F7 字段点框内放大镜 → 列表双击（**type + Enter 不回填**） | 读回值；**提示条一弹布局下推，坐标立刻重测** |

填明细、改列表过滤的细节 → [`docs/录单与网格口径.md`](docs/录单与网格口径.md)；
模态框 / 锚点 / 空树 / UIPI 等安全口径 → [`reference/客户端口径.md`](reference/客户端口径.md)。

## 一句话流程

```
SeeAct（或用 kd-*.ps1）打开目标页面 → see shot 取截图 + act find 取控件矩形（UIA 不暴露字段时用 rects.py 兜底）
→ 写 spec-NN.json（origin [-8,-8]）→ render_batch.py 渲染 + 自检 + 留底 → 看 VERIFY_OK
```

## 脚本（本技能 `scripts/`）

| 脚本 | 作用 |
| --- | --- |
| `render.py` | 单张渲染：读 spec → 圆角红框 + 角标 + 底部图例 |
| `render_batch.py` | 批量：渲染 + 红框自检(VERIFY_OK) + 原图留底到 `截图样例\_原图\` |
| `snap_check.py` | **对齐自检**：把框和截图里真实输入框比 IoU/偏移，`|dx|,|dy| <= 3` 才算 OK |
| `rects.py` | **像素兜底**：列出截图里所有输入框矩形（底色 232,235,240），客户自绘字段靠它 |
| `kd-click.ps1` | 抬前台 + 校验 + 坐标点击（`-Double` / `-Right`），解决"点了没反应" |
| `kd-click-name.ps1` | **按控件名点击**（自绘页签/工具栏也能点），`-DryRun` 先看命中 |
| `kd-invoke.ps1` | **按控件名走 UIA Invoke/Select**（不需要前台、不抢焦点）；`下一步/上一步/保存` 这类按钮首选它 |
| `kd-filter.ps1` | **列表过滤四件事**：`-Action saveAs` 另存方案、`field` 给条件单元格粘字段名、`candidate` 点检索候选、`combo` 键盘选复合框、`rows` 裁状态栏行数图 |
| `kd-launch.ps1` | **产品自己起金蝶主客户端时的内部优化**（不再是用户推荐）：`DeskClient.Shell.exe` 清单 `highestAvailable` 会升成 0x3000，从普通权限起时用 `K3CloudClient\Kingdee.BOS.XPF.App.exe`（asInvoker）可拿 0x2000；`-ProbeOnly` 只看在跑的客户端权限。**目标（含报表设计器 `Kingdee.BOS.KDSReport.exe`）权限比见行高时：停下来向用户要管理员权限，同意后以管理员身份重启见行 / DSH（走 UAC）并复核两端权限；拒绝就结束**。不要重试、不要给目标降权，MCP / 接口 / 网页端只是确实无法提权时的备选 |
| `shot-window.ps1` / `uia-locate.ps1` / `uia-dump.ps1` / `uia-click-gate.ps1` | 无插件时的 PowerShell 路线 |

Python：用 `run_python` 工具的解释器（宿主自带，已装 numpy/Pillow）；在命令行里就是 PATH 上的
`python`。脚本路径一律写成 `<SKILL_ROOT>/scripts/…`。

## 铁律

1. **`origin` 必须写 `[-8,-8]`**。金蝶最大化时窗口原点是 (-8,-8)，`图像坐标 = UIA − origin`。
   写 `[0,0]` 会让整组框**统一偏上偏左 8px** —— 历史事故全出在这。
2. **`src` 必须是"目标页面打开时"那张截图**。拿列表页截图配表单矩形 = 框全飘到过滤条上（真实踩过）。
3. **两套取框来源，按页面选**：
   - UIA 暴露的控件（其他应收单、付款单、票据…）：直接抄 `act({action:"find"})` 返回的 `meta.items[].rect`（`@x,y wxh`）；
   - 客户自绘、UIA 只给到明细表的页面（应付单、凭证…）：`rects.py` 取**像素矩形**，按行列认出字段。
4. **框要"整行"**：从字段标签左缘到输入框右缘；高度≈行高，别跨行。
5. **自检不过不改图**：`snap_check.py` 报 `OFF` 就回头查 origin / src，不要靠肉眼调。
6. **按钮别用坐标点，用 `kd-invoke.ps1 -Name '<按钮名>'`**。实测「下一步」按钮真实矩形是
   `565,989 88x27`，肉眼按截图估的 y=965 偏了 24px，连点 4 次都"没反应"；
   `kd-invoke` 一次就命中。工具条/向导按钮同理优先 invoke，其次 `kd-click-name`。
7. **F7 基础资料字段（结算组织/往来单位/物料…）不能靠 type_text 提交**：单元格里输入后按 Enter
   不会回填，必须点单元格右下角的 F7 放大镜 → 搜索弹窗里选。表格里先点一格随便输入
   （如结算组织）时会**自动带出整行默认值**，可以省掉后续几个字段。
8. **单据明细行有两条进法，先试面板那条（2026-11-20 实测最省步数）**：打开单据后切到 `交货明细` /
   `明细信息` 页签，表格上方那排是**分录编辑面板**（`首行 / 上一行 / 下一行 / 末行` + 物料编码 /
   物料名称 / 数量 / 要货日期…）。在面板里填一个字段、按 Enter，整行落到表格里 —— 比在网格里
   找"第 1 行第 2 列"双击稳得多。网格里点不进去时别连点，换这条。
9. **保存被「字段必录提示」挡住时，先读那个框里的缺项清单**（它会列出缺哪几个字段，带红点），
   照着逐项补，不要一边猜一边点：2026-11-20 那次 140 步里有约 40 步就花在"猜缺什么"上，
   而框里写着。补完再 `Ctrl+S`，然后看标题栏的单号有没有从空变成 `XSDD…`。
10. **验收四条，按这个顺序判自己干得好不好**（用户 2026-11-21 定的口径）：① 结果一致（单号/字段逐项对得上）
   ② 失误少（同一段活里失败调用 ≤5%，每次失败都换通道而不是原样重试）③ 点得准（坐标来源必须是 1:1 截图
   或 UIA 矩形，禁止按缩略图比例估；见 §5「文字像素包围盒」）④ 跑得快（能一行 `grid` 就不要四步点击）。
   每填完一格先 `grid` 读回一次（不给 `text`），比最后一起查单省得多。
11. **动作预算上限已到 400（0.93.0）**：一道「新建单据 + 提交审核 + 下推」实测要 230 个动作左右，
   别再手动拆成两轮；真到顶了，回执会直接告诉你「做满 N 个动作」，那不是失败、是分段点。

## 流程 A：UIA 取框（首选）

```powershell
$SKILL = "<SKILL_ROOT>"     # 加载时替换成本技能的真实目录
# 1) Computer Use 打开页面（见流程 B），再观察：
#    [9] ComboBox "KDComboBoxEdit" @96,158 172x21 [ExpandCollapse,SetValue] value="其他应收单"
#    → rect = [96,158,172,21]；src = 本次返回的截图路径
# 2) 写 spec 后渲染 + 自检
python "$SKILL\scripts\render.py" spec.json
python "$SKILL\scripts\snap_check.py" spec.json      # 期望 MATCHED n OFF 0
```

`spec.json`：

```json
{
  "src": "<截图路径：see shot / kd.ps1 shot 的输出文件>",
  "origin": [-8, -8],
  "out": "<输出图片路径>",
  "boxes": [
    {"num": 1, "rect": [96, 158, 172, 21], "badge": "tl"},
    {"num": 6, "rect": [21, 390, 1720, 62], "badge": "tl"}
  ],
  "legend": ["① 单据类型：其他应收单——按业务场景选择", "⑦ 操作顺序：填写 → 保存 → 提交 → 审核"]
}
```

- `rect` 写 **UIA 屏幕坐标**，不要手工减 origin。
- `badge` 放框角外侧 6px：`tl/tr/bl/br`，选不压字的一侧。
- 图例行数可以多于框数（"操作顺序"那行通常不框）。

## 流程 B：开页面 / 点控件（两个 PowerShell 助手，最稳）

Computer Use 的 `click(x,y)` 有个竞态：它先截图再点击，中间焦点可能被别的窗口抢走，于是"点了没反应"。
**改用下面两个脚本**——把「抬前台 + 校验前台 + SendInput 点击」放在同一个进程里，实测稳定。

```powershell
$S = "<SKILL_ROOT>\scripts"
pwsh -NoProfile -File "$S\kd-click.ps1"      -X 899 -Y 58            # 坐标点击
pwsh -NoProfile -File "$S\kd-click.ps1"      -X 700 -Y 531 -Double   # 双击开单据
pwsh -NoProfile -File "$S\kd-click-name.ps1" -Name '应付单列表'        # 按控件名点（推荐）
pwsh -NoProfile -File "$S\kd-click-name.ps1" -Name '前一' -DryRun      # 先干跑看命中哪个
```

`kd-click-name.ps1` 直接在 UIA 树里按名字找元素、算中心点再点 —— **自绘页签、工具栏按钮都有名字**，
比记坐标可靠得多。找不到会打 `NOT_FOUND`，命中多个会打 `count=`，`-DryRun` 只打印不点。

推荐节奏（每步都可能是 1 条命令）：

```text
kd-click-name '全部功能' / 左侧树节点名       # 打开模块菜单
kd-click-name '应付单列表'                    # 切/开页签
kd-click 700 531 -Double                     # 双击列表行开单据
act find + see shot                                        # ★ 打开后再观察：find 拿控件矩形、shot 出 1:1 截图给 src
```

- **点完一定再观察一次**，确认真的切过去了（页签宽度会变，坐标会漂）。
- 列表行打开的单据如果不对，用 `kd-click-name '前一' / '后一'` 翻记录（注意序号可能是倒序）。
- 窗口被盖住/最小化：`kd-click*.ps1` 内部会自己抬前台并校验 —— **它只抬 Z 序，
  不会改变窗口的显示状态**（0.85.9 起；以前那句「会自动 RESTORE」是缺陷不是特性：
  对已最大化的窗口 `SW_RESTORE` 就是「还原成普通大小」，用户的窗口会莫名其妙变小）。

## 流程 C：像素兜底取框（UIA 不暴露字段时）

```powershell
python "$SKILL\scripts\rects.py" shot.png --region=100,340
# #01 x=1080 y= 158 w= 168 h= 21   ← 立账类型
# #02 x= 112 y= 160 w= 188 h= 21   ← 单据类型
```
`rects.py` 给的是**图像坐标**；spec 要 UIA 坐标，`rect = image + 8`（因为 origin=[-8,-8]）。

## 标定与验收

`snap_check.py` 自动验收：检测截图里所有输入框像素矩形，和 spec 的框算 IoU/偏移。

```
box 1: img=(112,160,188,21) found=(112,160,188,21) iou=1.00 d=(0,0) OK
box 7: no-match (best iou=0.47)      ← 明细表格区，本来就不是输入框，正常
MATCHED 6 OFF 0                       ← 这个就算通过
```

- `d=(1,1)` 可接受（输入框内描边 1px）。
- 跨两行的合并框（如应付/实付两行一个框）会匹配到其中一行报 `OFF`，人工确认即可。

## 已知边界

| 目标 | 状态 |
| --- | --- |
| 工具栏按钮 / 弹窗按钮 / 表格行 | ✅ 定位 + 语义点击 |
| 表单头字段（ComboBox/Edit） | ⚠️ 部分页面（应付单、凭证）UIA 不暴露 → `rects.py` 兜底 |
| 明细表格表头 | ✅ `HeaderItem "FBillNo" @177,205 100x38` 可抄 |
| 页签 / 左侧树 / 主菜单 ☰ | ⚠️ 自绘 Text，只能坐标点击，点完必须复查 |
| 弹窗 | ✅ 独立顶层窗口，`list_windows` 里单独出现，单独观察 |

## 常见故障

| 症状 | 原因 | 处理 |
| --- | --- | --- |
| 框整体偏上偏左 8px | origin 写成 [0,0] | spec 改 `[-8,-8]` |
| 框全落在过滤条/列表上 | src 用了列表页截图 | 用"单据打开后"那张 |
| 点菜单没反应 | 窗口不在前台 | `activate_window` 后重点 |
| 截图坐标全为 -319xx | 窗口最小化 | `activate_window` 恢复 |
| `snap_check` 报 no-match | 框圈的是表格/按钮 | 正常，看其它框是否 OK |

## 红线

- 新增 / 保存 / 提交 / 审核 —— **不自动点**。
- 改动 `~/.dsh/profiles/desktop/cordis.patch.yml` 前先备份。
- 生产 ERP 上不做无校验的坐标点击。

---

## 实战补丁（截图标注专用，2026-11-04 重截 22 张老图时踩出来的）

浮层点击、DPI 截图口径、窗口救回、老图重截决策树、框位定量、打码、导航大招、0 行排查、联系表 ——
**只在做截图标注 / 重截老图 / 红框修正时按需读**：`<SKILL_ROOT>\docs\截图标注实战补丁.md`。
录单 / 填单 / 下推不用读它，直接看下面的 §10、§11。

## 录单与网格（细节外置）

`grid` 填格、列表过滤四件事、11.9 的落点自证 —— **只在真要填明细格或改过滤条件时读**
[`docs/录单与网格口径.md`](docs/录单与网格口径.md)（8 条 grid 口径 + 11.9 三条真机实测）。
日常只需记住：列按表头名不数序号、数字按数比、写前自证落点、基础资料列等候选窗。
