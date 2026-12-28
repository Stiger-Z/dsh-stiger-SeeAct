---
name: kingdee-bos-drive
description: 在金蝶云星空「BOS 集成开发平台」（Kingdee.BOS.IDE.exe）里看得见、点得准、改得对：给业务对象加/改字段、改扩展对象、设置控件属性、保存并验证。用于必须驱动 BOS 设计器 GUI 的活（BOS 没有对外写接口，MCP 只能读）；含坐标系口径、慢速拖放模板、属性格 OCR 定位、对话框兜底与「改完怎么证明确实生效」的验证协议。
user-invocable: false
---

# 驱动金蝶 BOS 集成开发平台（BOS IDE）

**一句话**：BOS IDE 是 DevExpress 自绘的 WinForms，`act`/UI Automation 看到的是空树，
唯一稳定的路是「Win32 句柄 + 坐标点击 + 截图/OCR 自证」。本技能给的是实测过的模板，
别再从零试。

## 什么时候用

命中：要在 BOS IDE 里 **加字段 / 改控件属性 / 新建扩展 / 拖控件 / 设界面布局**。
不命中：
- 只是**查**字段、查单据、导出 → 走 `kingdee` MCP（`query_metadata` / `query_bill*`），别开 GUI。
- 客户端（K3CloudClient）打框/点页面 → 用 `kingdee-uia-annotate`（那个走 UIA，能拿到控件树）。
- 网页版 → 走 `seeact-drive` 的 browser 通道。

## 铁律（跳过细节也必须守）

1. **坐标全部从窗口 rect 推**，不许写死像素。显示器/缩放/是否最大化每次都可能变（本轮就变过一次：
   上午虚拟屏 `(-1920,0,3360,1445)`，下午 `(0,0,1920,1080)`，同一 pid 同一个 IDE）。
2. **成功判据先定再动手**。加字段的唯一有效判据是 `query_metadata` 里出现该字段；
   设计器里"看起来对"不算（这次的树/画布都会被缓存骗人）。
3. **中文输入只走剪贴板**（`Set-Clipboard` + Ctrl+V）。`keybd_event(KEYEVENTF_UNICODE)`
   在属性格里会串码："审核人文本" 变成 `i8° ,`。
   **判值只认复制读回**（`read_prop`：双击 → Ctrl+A → Ctrl+C → 读剪贴板）；OCR 只定位行，
   它认出的怪字（「测试文本」→「呗刂试文本」这种）**不是乱码**，别据此改 ASCII 绕过。
4. **对话框要递归扫子孙窗口**。BOS 的「金蝶提示」不是顶层窗口，只枚举 `EnumWindows` 会漏，
   于是"保存成功"看起来像"没反应"。
5. 业务单据用户明确要求就保存/提交/审核（他要就做）、没要求不动；退出类确认框永不按 Enter；永不为"重置"杀客户端进程。
6. **接 BOS 活先做两件事，别直接上手点**：① 先把本正文读完（别从零试）；② 花 10 分钟验
   「业务对象扩展导出/导入」通道——`T_META_OBJECTTYPE.FKERNELXML` 能读是已知的，
   **能不能导入回来**要单独证。路通就走文件（可 diff、可重跑、可复核），点界面是最后手段。
7. **一次调用做完一段，禁止一步一截图**：用 `scripts/drv.py` 常驻驱动 + `navigate_tree()`
   （一次完成「找节点 → 左键 → 右键 → 点菜单 → 截图」）。2026-11-26 实测：一步一起 `run_python`、
   每步再截一张图，36 轮「动作→截图→看」交替，55 次 python 共 320 秒，大半是重复启动 + 每次重扫窗口。
   **「动一下就要跑一次 python」是病，不是流程。**
8. **点击前必须自证，不许「算个坐标就点」**（2026-11-26 被用户当面打回两次后定）：
   点按钮/菜单一律用 `click_text("视图", box=(…))` —— 它 OCR 定位 → `prove_point` 证明这个点落在
   **含目标字的那一行**里 → 才发键；证不出来回 `text-not-located-or-unproven`，**一个键都不发**。
   OCR 把「文件 编辑 视图 工具」粘成一行时会自动**切窗重扫**（结果里 `source="split"`）；认字的引擎是随包的飞桨，
不再是 Windows 系统 OCR —— 系统 OCR 在 175% 缩放下会把「字段」认成「呗刂试」这种（1.1.50 换掉的原因之一），
   不要再用 `_hit_center(find_text(...))` 自己算坐标 —— 那样算出的 119 点到了「视图」左边的按钮，切窗后正确是 159。
   **认面板同理**：`find_tree_panel` 选完候选还要 `_looks_like_tree` 按 OCR 内容复核，因为设计器页签条的
   UIA 名字也叫「项目」（它屏幕上显示的是「采购订 ✅ ❌」）；拒绝时 `seen` 字段给出它实际看到的文字。
   项目树面板的窗口名不一定是「项目」（实测叫「工作区」或没有文字），认不出时别硬找 —— 直接给屏幕区域：
   `navigate_tree(pid, "采购订单", region=(x, y, w, h))`（把 region 当成一棵「虚拟树面板」，整段逻辑不变）。
9. **1.1.47 起：树行 / 属性格先信 MSAA，OCR 只做兜底**（DevExpress 自绘，UIA 只给 `NodeN`）。
   `find_tree_panel` 按 MSAA 根角色 `OUTLINE` 认面板；`navigate_tree` 按 `accValue` 认行，
   坐标取 `accLocation`（实测「采购订单」→ `@1773,229`，不需要 OCR、不需要自证猜测）；
   `read_prop(hwnd, "名称")` 直接读 `CELL` 的 `accValue` —— **不双击、不剪贴板**，读出来的就是真值
   （实测 `名称=采购订单` / `元素类型=单据` / `(标识)=2263ce48-61cf-40f3-a137-9c4821a91fe5`）。
   读不到再走原来的 OCR + 复制读回。
   ⚠ 代价与边界：认面板 0.3 s、树里找一行约 2–3.5 s（一棵 750 行的树要全走一遍），
   **屏外的行读不到**（`accLocation` 全 0、`accValue` 空）——跨屏找节点仍要滚动/展开，
   但「读得到就是真的」，不再有「OCR 把 A 行认成 B 行」这类错。
10. **截图只截「要看的那一块」**（2026-11-27 实测：整窗 608 KB / 208 ms，400×160 的框 3.1 KB / 58 ms）：
   先把目标所在的矩形算出来 —— `main_window(pid)` 的 rect、控件的 `accLocation`、或 OCR 的行框 —— 再只抓这块。
   BOS 驱动走 python：`shot(box)` 的 `box` 就是这个矩形（它本来就会 crop，别省成整屏）；
   走见行工具：`see({action:"shot", pid, region:{x,y,width,height}})`，`region` 是屏幕像素，
   回执里的 `bounds` 会变成裁剩的那块，换算仍是 `屏幕 = bounds + 图内/scale`。
   完成判据：图宽高不超过 700×500，或者你说得出为什么必须更大。
11. **同窗连着做几个动作，一次 `act flow` 喂进去**（`steps` ≤12，遇失败即停）：「右键 → 点菜单 → 补值」
   分三次调就是三次往返、三次自证；每步仍各带 `id` / `expectAt`。完成判据：这一串动作由一次调用的回执说完。
12. **一段活里超过 3 个动作，改用常驻 `drv.py`**（2026-11-27 实测：那一轮 83 次 `run_python` 共 253 s，
   96% 花在反复起进程 / 起 `powershell.exe` 上；走常驻同一段活约 1 s，每次往返 12 ms）。
   完成判据：这一段活里 `run_python` 不超过 2 次（一次看现场、一次收尾）。

## 标准流程

### 0. 先起常驻驱动（推荐；要连做 3 个以上动作就必须用它）

一次起进程，之后按行喂 JSON，别再「动一下起一次 python」：

```powershell
python <SKILL_ROOT>\scripts\drv.py
```

```
{"op":"ping"}                                        → 确认进程和 pid
{"op":"windows"}                                     → 主窗口 / 项目面板 / 设计面 的句柄与位置
{"op":"navigate","node":"[KD]采购订单","dry_run":true}  → 只定位不点，先看命中哪一行
{"op":"navigate","node":"[KD]采购订单","menu":"扩展"}    → 定位 → 左键 → 右键 → 点「扩展」→ 截图
{"op":"sig","surf":11273724}                         → 画布控件窗口快照（改几何属性前先取）
{"op":"set","hwnd":264632,"surf":11273724,"label":"宽度","value":"300"}
                                                     → 改属性 + 读回 + 画布**增量**复核
{"op":"canvas","surf":11273724,"label":"宽度","delta":20,"before":[…]}
                                                     → 只有快照时补做复核
{"op":"ocr","box":[1670,100,250,460]}                → 小区域 OCR（比全屏准）
{"op":"paste","text":"采购订单"}                        → 写剪贴板 + Ctrl+V，并回读剪贴板自证
{"op":"quit"}
```

常驻的账（2026-11-27 实测）：常驻里**每次往返 12 ms**（`ping` 100 次共 1.2 s），起进程一次 11 ms；
「动一下起一次 python」是 **3.8 s/次** —— 里面 `find_pid` 1.1 s、剪贴板写 1.3 s、读 1.2 s 全花在起
`powershell.exe` 上（0.92.0 起三条都改纯 Win32，同样一次调用降到 **0.26 s**）。一段 83 次调用的活：
**253 s → 约 1 s**。所以别把一段活写成几十个 `run_python`。

`navigate` 没命中就返回 `node-not-found` / `menu-not-found` 和候选行，**不许退回盲坐标猜**。菜单项子串不算命中：同时有「扩展」和「调整下级扩展加载顺序」时按子串会点错那个（2026-11-26 实测，
弹「无需调整加载顺序」、面板一点没动）——所以菜单项先要完全相同、再要**行首**匹配，多个不同项沾边就回
`menu-ambiguous` 并列出候选，一个键都不发。
动作里的诊断行（读回不符 / 没进编辑态）走 **stderr**，stdout 只留 JSON。

### 1. 模块方式（不适合常驻时的老路）

```python
import sys
sys.path.append(r"<SKILL_ROOT>/scripts")   # 随包安装时由插件替换成真实目录
import bos_ide as b

pid  = b.find_pid()                          # Kingdee.BOS.IDE.exe
main = b.main_window(pid)                    # 主窗口
print(b.dialogs(pid))                        # 先看有没有残弹窗
surf = b.find_design_surface(pid, "采购退料单")   # 设计面（控件计数用它）
base = b.probe_controls(surf)                # 基线控件数，必记
panel = b.find_child_by_text(main, "属性")
```

1. **打开设计器**：项目树右键目标单据 → 扩展（树在 `项目` 面板；1.1.47 起用 MSAA 认行，OCR 只兜底）。
   **先确认面板没被收成窄条**（`win_box` 宽 < 120 就是折叠了；`navigate_tree` 会回
   `tree-panel-collapsed`）：点面板标题弹出 → 点图钉固定，或把面板拖宽再调，别对窄条做 OCR。
2. **记基线**：`probe_controls(surf)`，之后每加一个控件断言 `+1`。
3. **放控件**：`b.drag(x1, y1, x2, y2)` —— 用模块里的慢速模板（30 段/35ms/停 0.5s）。
   快拖、或"点一下再点画布"都**不会**新增控件，且不报错。落点不必精确：BOS 会把它吸到容器的栅格上
   （实测拖到 rel (600,155)，控件落在 rel (700,156)）。2026-11-26 实测一组可用坐标（1920×1080 @175%）：
   工具箱 (0,78,353,890)、「文本」项 ≈ **(60,245)**、落点 **(967,302)** ⇒ `probe_controls` 25 → 26。
4. **设属性**：`b.set_prop(panel_hwnd, "绑定实体属性", "F_UNW_SHRWB")`（`panel_hwnd` 给句柄，
   定位与读回都走 MSAA；给 `(x,y,w,h)` 则退回 OCR 定位 + 复制读回）。
   模块自带「滚到可见区 → 点值格 → 认行内 `EDIT` → 点它拿焦点 → 全选 → 粘贴/输入 → 回车 → **读回校验**」；
   **点开没出现 `EDIT`（只读行/点偏）就一个键都不发、返回 False**。
   面板一刷新，属性行可能落到表框之外（`accLocation` 还是表外坐标，对着那儿点只会点到表头，编辑器永远不出现）
   —— `ensure_cell_visible()` / `wheel()` 会先把行滚进表内；这也是上一轮「宽度=300 写不进去」的真因之一。
4b. **改完几何属性要复核画布，比的是增量**（2026-11-26 真机定口径）：`set_prop(..., surf=surf)`
   会先取 `canvas_sig(surf)` 快照、写完再要求「属性 Δ 原样出现在画布某个控件窗口上」，结果在
   `last_canvas_check()`。**属性绝对值与画布对不上是正常的**（「宽度 280」对应编辑框 168，差 112 是标签区；
   `左/上` 也是相对容器）；**Δ 才可靠**（实测 宽度 280→300 ⇒ 168→188、左 6→16 ⇒ x 95→105、上 8→28 ⇒ y 93→113）。
   两条附带事实：① 每改一次属性，控件子窗口 **hwnd 会被重建**，只按矩形认、别按 hwnd 认；
   ② 有的行（实测「高度」）点得开编辑器但键盘被拒 —— 读回还是旧值就老实报失败，别当写进去了。
5. **保存**：主工具栏「保存」按钮不在窗口树里（自绘），按主窗口 rect 的相对位置点；或 Ctrl+S。
   有时弹「金蝶提示：保存操作结束。」→ `b.click_dialog_button(pid, "确定")`。
   **但「没弹框」不代表没保存**：2026-11-26 实测 Ctrl+S 后 `dialogs()` 是 None，字段却已经落库 ——
   所以**永远以第 6 步的元数据回查为准**，别拿提示框当保存凭据（反过来也一样：没回查到就是没存上）。
6. **验证**（顺序不能省）：`query_metadata 表单ID` 找字段 → 再用 `query_bill_json` 做**对照实验**：
   新字段列出不报错、随便编一个字段列出必报「字段不存在」。两者一起才算证完。
   2026-11-26 在发货通知单上跑通的一例：拖入「文本」后 BOS 自动建
   `字段名 F_TAWI_TEXT_SZG / 绑定实体属性 F_TAWI_Text_szg`（实体 `基本信息`，表 `T_SAL_DELIVERYNOTICE`）；
   Ctrl+S 后 `query_metadata SAL_DELIVERYNOTICE` 里出现该字段（`EntityKey: FBillHead`），
   再 `query_bill_json(SAL_DELIVERYNOTICE, field_keys="FBillNo,F_TAWI_TEXT_SZG")` 能取到行、值空 ——
   **到了这一步才算「加上了」**（列真在库里）。
   注意：`query_metadata` 只回**业务字段结构**，不回界面布局；控件「标题」改没改上，它看不出来。

## 回执协议（写后对账）

GUI 保存成功后，若自动台账拿不到对象键，就在下一次 `run_python` 输出一行：

```
SEEACT-EFFECT: {"op":"write","target":{"profile":"designer-save","formId":"表单ID","field":"F_XXX"}}
```

改多个字段逐个写 `field`；整对象保存去掉 `field`。`target` 只用 `formId` / `objectId` / `field`，
不要用「当前设计面 / 当前行」这类会漂移的名字。

读回放到**另一次**调用，输出 `SEEACT-EVIDENCE`（同一次调用里声明的证据会被台账忽略）：

- 落库层：`metadata`（`query_metadata` 出现该字段）、`structure`（`FKERNELXML` 的 `Elements` 有字段）、
  `columns`（`Appearances` 有对应控件、两边 `Id` 一致、`sys.columns` 有列）。
- 生效层：`canvas`（画布控件真的出现）、`cache`（缓存已刷新）、`process`（设计器重开/新进程读到新元数据）、
  `visible`（客户端能看见/打开该字段）。

```
SEEACT-EVIDENCE: {"target":{"profile":"designer-save","formId":"SAL_DELIVERYNOTICE","field":"F_TAWI_TEXT_SZG"},"status":"present","scope":["metadata","structure","columns","canvas","cache","process","visible"],"text":"query_metadata 有字段；画布控件出现；重开设计器仍在"}
```

只做到 `query_metadata` 出现字段时，落库层可能齐了但生效层还没证；保存提示「保存操作结束」、
设计器里看起来对了都不是生效证据。证据不全标 `"status":"incomplete"`，此时不能说「已生效 / 已显示 / 已加上」。

## 模块 API（`scripts/bos_ide.py`）

| 函数 | 干什么 |
| --- | --- |
| `find_pid / main_window / descendants / find_child_by_text` | 找进程、主窗口、子窗口按文字定位 |
| `find_design_surface(pid, 表单名)` | 设计面（'采购退料单' 那个 Window.8，58 控件） |
| `probe_controls(surf)` / `wait_controls(surf, n)` | 控件计数 / 等到期望值（加控件是否成功的硬信号） |
| `shot(box)` / `shot_fresh(box)` | 全屏 BitBlt 后 crop（**别用单窗口截图判刷新，会拿到缓存帧**）；`box` 取 `main_window(pid)` 的 rect，别省成全屏 |
| `click / drag / click_hwnd` | 点击 / 慢速拖放 / 按句柄点 |
| `press / hotkey / paste / set_clipboard / get_clipboard` | 键盘、剪贴板（中文必用） |
| `read_prop(panel, 行名)` | **读属性格真值**：给 hwnd 时读 MSAA `CELL` 的 `accValue`（不动界面）；给 box 时双击 → Ctrl+A → Ctrl+C → 剪贴板 → ESC。判值只认它 |
| `set_prop(panel, 行名, 值, surf=…)` | 改属性：点值格 → 认 `EDIT`（认不到就停） → 输入 → 回车 → 读回；`surf` 给了就顺带做画布增量复核 |
| `canvas_sig(surf)` / `canvas_check(before, surf, 行名, delta)` | 画布控件窗口快照（`x/y/w/h`，相对设计面）/ **增量**复核（Δ 对不上先 `repaint` 复量，仍不对判 `canvas-not-updated`） |
| `repaint(surf)` / `reselect_control(surf, hwnd)` / `cell_editor(panel, pt)` / `last_canvas_check()` | 只重绘 / 退出重进控件属性页 / 认行内编辑框 / 取最近一次复核结果 |
| `tree_panel_msaa(pid)` / `tree_find_msaa(panel, 文字)` | 按 MSAA 角色认项目树 / 按 `accValue` 认行 → `{"x","y","proof","source":"msaa"}`（1.1.47） |
| `prop_cells_msaa(panel)` / `match_cell(cells, 行名)` | 属性面板整表读成 `{行名: {value, box, centre}}` / 容错匹配行名（全角括号、OCR 错字都能中）。**panel 要给属性 `TABLE` 那个 hwnd**（给外层 PANE 读到 0 格） |
| `msaa_panels(pid)` | 子窗口的 MSAA 根角色清单（`OUTLINE` 树 / `TABLE` 属性表 / `PAGETABLIST` 页签条），窄栏排在前 |
| `ocr(box)` / `find_text` / `locate_prop` | **引擎 OCR（飞桨，`see ocr` 那条路，1.1.50 起换掉系统 OCR）** + 容错匹配 + 属性行定位（**只定位，不判值**；MSAA 读不到时才用）。首次调用 ~9 s（要起 CLI + 整窗认一遍），同窗口 5 s 内复用缓存 |
| `dialogs / read_dialog / dialog_body / click_dialog_button` | 弹窗枚举/读正文/点按钮 |
| `selftest()` / `selftest_offline()` / `selftest_perf()` | 现场自检 / 离线 60 项逻辑自检（`python bos_ide.py --offline`，`drv.py --offline` 同一条）/ **免进程主路 17 项**（`python bos_ide.py --perf`：快照、兜底、零 `powershell.exe` 不变量） |
| `find_pid()` / `set_clipboard()` / `get_clipboard()` | 0.92.0 起都是**纯 Win32**（Toolhelp32 快照 / CF_UNICODETEXT）：`find_pid` 12 ms、剪贴板 <1 ms。**别改回 PowerShell 那条路** —— 每次 1.1–1.3 s，一段活 83 次调用就吃掉 100 s |
| `wheel(hwnd, notches, up)` / `ensure_cell_visible(panel, 行名)` | 在网格上滚一格 / 把属性行滚进表内再返回它（行落到表外时点不到格子） |

## 常见失败与分流

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 点击没反应、控件数不变 | 坐标算错（把物理像素当 DIP） | 用 `win_rect` 的坐标空间；设备一换先跑 `selftest()` |
| 截图两次 sha256 一样 | 窗口级截图被缓存 | 改用 `shot()`（全屏 BitBlt + crop） |
| 拖了没新增控件 | 拖放时序太快 | 用 `drag()` 默认参数，别自己拼 `SetCursorPos` 循环 |
| 属性值"看起来是乱码" | 被 OCR 认错字（旧系统 OCR 的老毛病；1.1.50 换成飞桨后大幅减少），或中文走了 UNICODE 键注入 | 先 `read_prop` 复制读回：读回是原文=没乱码；读回空=点错行/没进编辑态；真乱码才清空后 `paste()` 重来 |
| `set_prop` 回 False、读回还是旧值 | 该行只读（实测「高度」点得开编辑器但键盘被拒）/ 行被表底裁切 / 没进编辑态 | `canvas_check` 的 `hint` 与 stderr 那行会说明；先把行滚到表内再试；只读行就别写，改用布局容器调 |
| 属性读回对、画布没变（`canvas-not-updated`） | 设计面没重排/没重绘 | 复核已自动 `repaint` 一次；仍不对就 `reselect_control()` 退出重进该控件属性页，或保存后重开设计器；**别把 `set_prop` 的 True 当画布已生效** |
| 菜单点成了隔壁项 | 子串匹配命中「调整下级扩展加载顺序」这类长名 | 已修：完全一致 > 行首匹配 > 唯一候选，多个沾边回 `menu-ambiguous` 且不点 |
| 保存后"没反应" | 提示框是子窗口，没扫到 | `dialogs(pid)` / `dialog_body(pid)` |
| `tree_panel_msaa` 认不到树 | 左栏「项目」折叠成窄条 / 没开设计器 / MSAA 对这扇窗口没内容 | 先把面板拉宽或点标题弹出再调；仍不行才走 OCR 兜底（`region=` 给屏幕区域；引擎 OCR 第一次要 ~9 s，别当成卡死） |
| 元数据查不到新字段 | 保存失败 / 没保存 | 先回来点「确定」，再重查；仍无则看 `dialogs` |

更多实测细节（窗口树 id、行锚点、保存/发布的真相、已知坑）：见
[`reference/BOS集成开发平台驱动口径.md`](reference/BOS集成开发平台驱动口径.md)。

## 已知通道（先看这里，再决定要不要点界面）

- **元数据能读**：`T_META_OBJECTTYPE` / `FKERNELXML` 直查扩展对象 XML 是通的（2026-11-26 实测）。
- **导入还没验**：BOS 支持业务对象扩展的**导出/导入**。若这条路通，加字段/加按钮就变成
  「改导出包 XML + 导入」——可 diff、可重跑、可复核，比点界面快一个数量级。
  **下次接同类活，第一件事花 10 分钟验证它，而不是直接上手点**（本次就是没验，38 分钟全花在点树上）。
- 只读查询 / 建单 / 导出 → 走 MCP，别为查数据开 GUI。
