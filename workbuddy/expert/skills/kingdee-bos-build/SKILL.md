---
name: kingdee-bos-build
display_name: 金蝶 BOS 加字段与建单
display_name_en: Kingdee BOS Field & Form Builder
description: 在金蝶云星空 BOS 里新建单据对象、或给已有单据成批加字段：优先用 FKERNELXML 模板替换路线写元数据，GUI 驱动兜底；含 XML 坑、五步写库、建表与验证协议。命中「建单据 / 新建单据对象 / 加一批字段 / 元数据 / FKERNELXML / T_META_OBJECTTYPE / .dym 导入 / 画布空白 / 字段显示不出来 / BOS 保存后字段丢了 / 设计器拖控件」时用。只查字段查单据走只读金蝶工具。
description_zh: 金蝶 BOS 建单与成批加字段，模板替换优先、设计器兜底。
description_en: Build bill objects and batch-add fields in Kingdee BOS via FKERNELXML template replacement, with designer GUI fallback.
examples_zh:
- "给新单据对象 TAWI_MES_WIP 建 18 个字段，画布每个控件都看得见"
- "昨天在 BOS 里保存过一次，字段全丢了，怎么救"
examples_en:
- "Create a bill object with 18 fields; every control must show on canvas"
- "Fields disappeared after saving in BOS; recover them"
version: 1.0.2
author: AI见行
---

# 金蝶 BOS 加字段与建单

> 适用：Windows + WorkBuddy 本地任务「这台电脑」。工具只用连接器 `seeact-desktop` 的 `see` / `act` / `browser` / `routine` 与 5 个只读金蝶工具。连接器无写接口：BOS 保存、拖控件是 GUI（`act`），改库、建表是本地 SQL 脚本——**写操作前先经用户明确确认**。

## 什么时候用
- 命中：新建单据对象；成批加字段（>5 个）；`.dym` 导入 / 手写 XML / 拖控件后画布字段不出现；BOS 保存后字段全丢。
- 不命中：只查字段/单据/导数据 → 只读工具；只改 1–2 个字段或控件属性 → GUI 兜底；客户端录单 → 参考本专家的「金蝶客户端现场操作与排障」。

## 路线
**文件路线优先**：取同账套里画布正常的单据当模板，对 `T_META_OBJECTTYPE.FKERNELXML` 做字符串级替换写回（可 diff、可重跑）。**GUI 兜底**：必须改控件属性 / 扩展对象时用 `act` 驱动设计器（DevExpress 自绘、UIA 空树）。

## 铁律
1. **模板优先**：同账套画布正常的单据读全量 XML 当模板；不从零拼，也不用 XML 库重新序列化（会改子元素顺序与自闭合标签）。
2. **五步顺序不许换**：关 BOS → 写 XML → bump 版本 + 清缓存 → 建物理表 → 启动 BOS。
3. **只改 `FKERNELXML` 一处**；对象级属性（`FVERSION` / `FMODELTYPEID` / `FINHERITPATH` 等）照抄模板行。
4. **三个坑**（任一没守住，画布只剩单据编号+数据状态）：`<EmptyText/>` 写成 `<EmptyText action="setnull"/>`；日期控件 `Mask` 与 `DisplayFormatString` 用 `yyyy-MM-dd HH:mm:ss`；`LayoutInfos/LayoutInfo`、`FormAppearance`、`BillNoFieldAppearance`、`BillStatusFieldAppearance`、`WaterMarkAppearance` 的 `oid` 保留模板原值，不自造 GUID。
5. **`Id` 两端一致**：`Elements` 的 `<XxxField><Id>` 与 `Appearances` 的 `<XxxFieldAppearance><Id>` 同 32 位小写 hex，对象内不重复。
6. **完成判据 = 画布 + 物理表列数两样都对**，不是「保存提示保存操作结束」。

## BOS 的两个致命行为
- 设计器**只在启动时读一次元数据**，之后用内存副本；「保存」= 原样写回——先开 BOS 后改库会被一保存覆盖，必须先改库再启动。
- 「保存」**不建物理表**，按字段清单自己 `CREATE TABLE`；画布渲染不依赖表，画布空白先怀疑 XML。

## 文件路线五步
### 1. 关 BOS
点窗口右上角 X（别用 `Stop-Process` 杀别人的客户端），确认设计器进程已退出。

### 2. 写 FKERNELXML
读模板全文，只替换两段，其余字节不动：

```python
x = tmpl
x = x.replace("<Id>模板FORMID</Id>", "<Id>新FORMID</Id>", 1)   # 同理改 Name / TableName
x = x[:x.find("</HeadEntity>")+len("</HeadEntity>")] + 新字段元素串 + x[x.find("</Elements>"):]
x = x[:x.find("</WaterMarkAppearance>")+len("</WaterMarkAppearance>")] + 新控件串 + x[x.find("</Appearances>"):]
# 另改 FormAppearance 的 <Caption>
```

字段元素（子元素顺序照模板）：

| 类型 | 标签 | `ElementType` | 特有 |
|---|---|---|---|
| 文本 | `TextField` | `1` | `ConditionType` 0 |
| 小数 | `DecimalField` | `2` | `ConditionType` 1 + `FieldScale/FieldPrecision/DisplayByReallyPrecision/ZeroShow/FireUpdateEvent` |
| 整数 | `IntegerField` | `3` | `ConditionType` 0 |
| 日期 | `DateTimeField` | `5` | `ConditionType` 2 + `<FieldType>61</FieldType>` |

公共：`PropertyName`/`FieldName` = 金蝶字段名（`Key` 同）；`MustInput` 仅必录出现（`1`）；`Name` = 显示名；`Id` = 32 位 hex。

外观（`Appearances`）：`<类型>FieldAppearance`，`ElementStyle="1"`，顺序：`EmptyText` / `Key` / [`Mask`、`DisplayFormatString`，仅日期] / `ListDefaultWidth`(100) / `ZOrderIndex` / `Tabindex` / `Left` / `Top` / `LabelWidth`(92) / `Width`(260) / `Visible`(1023) / `VisibleExt`(100) / `Caption` / `Id`。

计数：`ListTabIndex` 从 4、`ZOrderIndex` 从 3、`Tabindex` 从 11，逐字段 +1（`ListTabIndex` 唯一递增即可）。布局三列：`Left` 29 / 303 / 578，`Top` 第一列 88、二/三列 34，步长 27。

写库：`UPDATE T_META_OBJECTTYPE SET FKERNELXML = CAST(N'<整段 XML，单引号写两个>' AS xml) WHERE FID='新FORMID';`

### 3. bump 版本 + 清缓存

```sql
UPDATE T_META_OBJECTTYPE SET FVERSION=<ticks>, FMAINVERSION=<ticks>, FMODIFYDATE=GETDATE() WHERE FID='新FORMID';
DELETE FROM T_META_OBJECTTYPECACHE WHERE FID LIKE '新FORMID%';
```

`ticks` 是 .NET `DateTime.Ticks`（本地时间），**不是 Unix 秒**；PowerShell：`[int64](([DateTime]::Now - [DateTime]::new(1,1,1)).Ticks)`。

### 4. 建物理表
列名 = 金蝶字段名，类型照同账套惯例：`VARCHAR`→`nvarchar(100)`（长文本 `nvarchar(500)`，清单类 `nvarchar(4000)`）；`DATETIME`→`datetime NULL`；`DECIMAL`→`decimal(23,10) NULL`（照现有单据精度）；`INT`→`int NULL`；`BIGINT`→`bigint NULL`。固定三列：`FID bigint NOT NULL PRIMARY KEY CLUSTERED`、`FBILLNO nvarchar(60) NOT NULL`、`FDOCUMENTSTATUS char(1) NOT NULL`。

### 5. 启动 BOS 验证
启动设计器 `Kingdee.BOS.IDE.exe`，等 30 秒。画布**每个字段一个控件**、三列排开 → 成功；只剩「单据编号 / 数据状态 / 印章」→ 回第 2 步查三个坑与 `Id` 对齐。

## `.dym` 导入：别用
`.dym` **只写 `Elements`**、剥掉 `HeadEntity` 与 `LayoutInfos`：画布只剩单据编号与状态（字段已进库，面板能选到）；导出请手工复制 `FKERNELXML`。

## GUI 兜底（设计器必须动时）
- 坐标从窗口矩形推不写死像素；成功判据先定：`query_metadata` 出现该字段才算。中文只走剪贴板，判值只认**复制读回**（OCR 只定位行）；弹窗递归扫子孙窗口。
- 点击前自证落点，证不出来不发键；菜单项先完全一致再行首匹配；树行/属性格**先信 MSAA**（`accValue` + `accLocation`），面板宽 <120 是折叠了。
- 同窗连续动作一次喂入（≤12 步），别一步一截图；截图只截目标矩形（≤700×500）。
- 标准动作：开设计器 → 记**基线控件数** → 慢速拖放（快拖/点击不新增也不报错）→ 每加一个断言 +1 → 设属性（点值格 → 认到行内编辑框才输入 → 回车 → **读回校验**）→ 改几何看**画布增量**（绝对值对不上正常，Δ 才可靠）→ 保存以**元数据回查**为准（没弹框不代表没保存）。
- 失败分流：拖了没新增=时序太快；属性乱码=先复制读回；画布没变=重绘/重进属性页；保存没反应=扫弹窗。

## 验证协议（两路共用）
字段「看起来在了」不算数：
1. `LEN(CAST(FKERNELXML AS NVARCHAR(MAX)))` 在模板量级。
2. `Elements` 的 `HeadEntity`=1、`LayoutInfos` 的 `Appearances`=1。
3. 字段元素数 = 字段控件数，两边 `Id` 集合相同、无重复。
4. `sys.columns` 列数 = 字段数 + 3。
5. 画布上字段控件全部出现。

再用只读工具做**对照实验**：`query_metadata` 查到新字段（只看业务字段结构，看不出布局）；`query_bill_json` 列新字段不报错，编个字段必报「字段不存在」。「保存操作结束」、设计器「看起来对了」都不算证据。

分层报：**落库层**（元数据有字段、`Elements` 有字段、`Appearances` 有控件且 `Id` 一致、表有列）与**生效层**（画布出现、缓存已清、设计器重开仍在、客户端能看见）分开说；只齐一层标「未确认」，不能说「已生效 / 已显示」。

## 收尾与红线
- 改库前导出原 `FKERNELXML` 备份；结论落盘：对象 ID、字段数、模板来源、物理表、验证截图。再建第二张时**用第一张当模板**。
- 退出类确认框**永不按 Enter**；永不为「重置」去 `Stop-Process` 别人的客户端。
- 业务单据用户明确要求就保存/提交/审核，没要求不主动动数据；只要求保存就只做到保存。
