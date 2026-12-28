---
name: kingdee-bos-bill-build
description: 在金蝶云星空 BOS 里新建一张单据对象、或给已有单据成批加字段的可靠路子 —— 不开设计器拖控件，直接写 T_META_OBJECTTYPE.FKERNELXML，以一张现有、画布能正常显示的单据当模板做字符串级替换。命中「建单据 / 新建单据对象 / 加一批字段 / 元数据 / FKERNELXML / T_META_OBJECTTYPE / .dym 导入 / 导入后画布空白 / 字段显示不出来 / 设计器里只有单据编号和数据状态 / BOS 一保存字段就没了」时用它。查字段查单据走 kingdee MCP，不要开这个。
user-invocable: false
---

# 在 BOS 里搭单据：写元数据，不拖界面

**一句话**：拿一张画布能正常显示的单据当**模板**，把它的 `FKERNELXML` 按字段清单做**字符串级替换**，
按固定**五步**写回库。整个流程可 diff、可重跑、可复核，全程不用点设计器。

2026-12-07 实战：给 `TAWI_MES_TOPPLAN`（32 字段）和 `TAWI_MES_WIP`（18 字段）建对象，
前五轮全失败（画布只剩单据编号/数据状态），第六轮换成本技能的做法一次成功。

## 什么时候用

**命中**：
- 要新建一张单据对象（业务对象 ID 定了，表名定了，字段清单在 Excel 里）
- 要成批加字段（>5 个），或字段要按清单精确落位
- 前面用 `.dym` 导入 / 手写 XML / GUI 拖控件试过，画布上字段不出现
- BOS 里保存过一版，结果字段全丢

**不命中**（换别的路）：
- 只是查字段、查单据、导数据 → `kingdee` MCP 的 `query_metadata` / `query_bill*`
- 只改 1–2 个字段、或者要调控件属性/事件/插件 → 用 `kingdee-bos-drive`（GUI 驱动）
- 客户端里点单据录单 → `kingdee-uia-annotate`

## 铁律

1. **模板优先**：先找到一张**同账套里画布显示正常**的单据，把它的 `FKERNELXML` 完整读出来当模板。
   不要自己从零拼 XML，也不要用 `json`/`ElementTree` 之类的库**重新序列化**模板 —— 见第 4 条的三个坑。
2. **五步顺序不许换**：关 BOS → 写 XML → bump 版本 + 清缓存 → 建物理表 → 启动 BOS。
   顺序错的代价是静默覆盖（见「BOS 的两个致命行为」）。
3. **改库永远只改 `FKERNELXML` 一处**，对象级属性（`FVERSION`/`FMODELTYPEID`/`FINHERITPATH` 等）照抄模板那一行的值。
4. **三个坑必须守住**（任一没守住，画布就只剩单据编号 + 数据状态两个框）：
   - `<EmptyText/>` 必须写成 `<EmptyText action="setnull"/>`
   - 日期控件的 `<Mask>` 和 `<DisplayFormatString>` 写 `yyyy-MM-dd HH:mm:ss`（不是 `yyyy-MM-dd`）
   - `LayoutInfos/LayoutInfo`、`FormAppearance`、`BillNoFieldAppearance`、`BillStatusFieldAppearance`、
     `WaterMarkAppearance` 的 `oid` **保留模板原值**，不要自造 GUID
5. **字段的 `<Id>` 两端必须一致**：`Elements` 里 `<XxxField><Id>` 与 `Appearances` 里
   `<XxxFieldAppearance><Id>` 是同一个 32 位小写 hex；同一对象内不许重复。
6. **完成判据是画布 + 物理表列数两样都对**，不是"保存提示保存操作结束"。

## BOS 的两个致命行为（不知道就一定踩）

1. **设计器只在进程启动时从库读一次元数据，之后一直用内存副本；点「保存」= 把内存副本原样写回。**
   所以「先开 BOS、后改库」= 改了个寂寞，一保存就覆盖回旧版。这就是**关 BOS → 改库 → 再启动**这条顺序的由来。
2. **点「保存」不建物理表。** `sys.tables` 里查不到就是查不到，得自己按字段清单 `CREATE TABLE`。
   （反过来：**画布渲染不依赖物理表存在** —— 2026-12-07 克隆实验证明，表不存在时画布照样显示字段。
   所以「画布空白」不要先怀疑表，先怀疑 XML。）

## 五步

### 1. 关 BOS

点窗口右上角 X。别用 `Stop-Process` 杀别人的客户端。
确认：`Get-Process Kingdee.BOS.IDE` 为空。

### 2. 写 `FKERNELXML`

```python
# 伪代码，实现在 scripts/gen_bill_xml.py
tmpl = 读模板 XML 全文（从 T_META_OBJECTTYPE.FKERNELXML 导出，UTF-16 或 UTF-8）
x = tmpl
x = x.replace("<Id>模板FORMID</Id>", "<Id>新FORMID</Id>", 1)          # Elements/Form/Id
x = x.replace("<Name>模板名称</Name>", "<Name>新名称</Name>", 1)      # Elements/Form/Name
x = x.replace("<TableName>模板表</TableName>", "<TableName>新表</TableName>", 1)
x = x[:x.find("</HeadEntity>")+len("</HeadEntity>")] + 新字段元素串 + x[x.find("</Elements>"):]
x = x[:x.find("</WaterMarkAppearance>")+len("</WaterMarkAppearance>")] + 新控件串 + x[x.find("</Appearances>"):]
# 只额外改 FormAppearance 的 <Caption>
```

**只替换这两段**（字段元素块、字段控件块），其余字节原样保留 —— 这是成功的关键。

字段元素格式（照模板抄，子元素顺序别动）：

| 类型 | 元素标签 | `ElementType` | 内部特有 |
|---|---|---|---|
| 文本 | `TextField` | `1` | `<ConditionType>0</ConditionType>` |
| 小数 | `DecimalField` | `2` | `<ConditionType>1</ConditionType>` + `FieldScale/FieldPrecision/DisplayByReallyPrecision/ZeroShow/FireUpdateEvent` |
| 整数 | `IntegerField` | `3` | `<ConditionType>0</ConditionType>` |
| 日期 | `DateTimeField` | `5` | `<ConditionType>2</ConditionType>` + `<FieldType>61</FieldType>` |

公共子元素（顺序照抄）：`PropertyName` / `FieldName` = 金蝶字段名（如 `F_TAWI_FAB`）；
`MustInput` 只在必录时出现（值 `1`）；`ListTabIndex` 从 4 递增；`Name` = 界面上显示的名字；
`Id` = 32 位 hex；`Key` = 同 `PropertyName`。

控件外观（`Appearances` 里）：标签名是 `<类型>FieldAppearance`，`ElementStyle="1"`，
子元素顺序：`EmptyText`(带 `action="setnull"`) / `Key` / [`Mask` / `DisplayFormatString`（仅日期）] /
`ListDefaultWidth`(100) / `ZOrderIndex` / `Tabindex` / `Left` / `Top` / `LabelWidth`(92) / `Width`(260) /
`Visible`(1023) / `VisibleExt`(100) / `Caption`(显示名) / `Id`。

计数口径照模板：`ListTabIndex` 从 4 递增、`ZOrderIndex` 从 3、`Tabindex` 从 11，三者都逐字段 +1
（`ZOrderIndex` 实测不敏感，从 6 起也能渲染；`ListTabIndex` 保持唯一递增即可）。

**布局**：三列，`Left` 用 29 / 303 / 578，`Top` 从 88（第一列）或 34（第二、三列）起、步长 27。
模板里照抄一组坐标最省事。

写库：

```sql
UPDATE T_META_OBJECTTYPE SET FKERNELXML = CAST(N'<整段 XML，单引号转义成两个>' AS xml) WHERE FID='新FORMID';
```

### 3. bump 版本 + 清缓存

```sql
UPDATE T_META_OBJECTTYPE
   SET FVERSION = <ticks>, FMAINVERSION = <ticks>, FMODIFYDATE = GETDATE()
 WHERE FID = '新FORMID';
DELETE FROM T_META_OBJECTTYPECACHE WHERE FID LIKE '新FORMID%';
```

`ticks` = `.NET DateTime.Ticks`（本地时间）= `(now - 0001-01-01).Ticks`，**不是** Unix 秒。
PowerShell 算：`[int64](([DateTime]::Now - [DateTime]::new(1,1,1)).Ticks)`。

### 4. 建物理表

按字段清单建，列名 = 金蝶字段名。类型映射（照同账套现有单据的惯例）：

| 清单里的类型 | SQL 列 |
|---|---|
| `VARCHAR` | `nvarchar(100)`；长文本（描述/配方/清单）`nvarchar(500)`，Wafer 列表这类 `nvarchar(4000)` |
| `DATETIME` | `datetime NULL` |
| `DECIMAL` | `decimal(23,10) NULL`（照现有单据的精度，别自己定） |
| `INT` | `int NULL` |
| `BIGINT` | `bigint NULL` |

固定三列：`FID bigint NOT NULL PRIMARY KEY CLUSTERED`、`FBILLNO nvarchar(60) NOT NULL`、
`FDOCUMENTSTATUS char(1) NOT NULL`。

### 5. 启动 BOS 验证

```powershell
Start-Process "C:\Program Files (x86)\Kingdee\K3Cloud\DeskClient\K3CloudClient_Local\Kingdee.BOS.IDE.exe"
Start-Sleep -Seconds 30
```

判据：
- 设计器画布上**每个字段一个控件**，三列排开，属性面板「标题」是对象名 → 成功。
- 画布只剩「单据编号 / 数据状态 / 印章」→ 回第 2 步查三个坑和 `Id` 对齐。

## `.dym` 导入：别用这条路

BOS 的 `.dym`（元数据导入）**只写 `Elements`**，会把 `HeadEntity` 和整个 `LayoutInfos` 剥掉。
用 `.dym` 导入出来的对象，画布上永远只有单据编号和状态，而且字段元素其实已经进库了
（属性面板能选到字段）—— 这种"字段在、控件不在"的假象最容易把人带偏。

本技能的数字账：`.dym` 导入后 XML 长度 10732（完整版约 25K），`HeadEntity` 计数 0，`LayoutInfos` 计数 0。

真要导出给别人，用**手工从 `FKERNELXML` 整段复制**，不要用导出按钮。

## 验证协议

字段"看起来在了"不算数，按顺序验：

1. `LEN(CAST(FKERNELXML AS NVARCHAR(MAX)))` ≈ 模板长度量级（别是 1 万以下的残缺版）
2. `Elements` 里 `HeadEntity` 计数 = 1、`LayoutInfos` 里 `Appearances` 计数 = 1
3. `Elements` 字段数与 `Appearances` 字段控件数相等，且两边 `Id` 集合完全相同、无重复
4. `sys.columns` 里物理表列数 = 字段数 + 3
5. 画布截图：字段控件全部出现

**不要**用 `query_metadata` 判字段 —— 它只回 `Id`/`Name`/`Operations`，`"Entrys":[]` 是空的。

首次查新对象可能报「您没有 XXX 的查看权限」—— 这是权限没配，不是对象坏了，去配对象权限，别回头改 XML。

## 回执协议（写后对账）

真正执行写库/建表的那次 `run_python` 或 `shell`，成功后另起一行输出：

```
SEEACT-EFFECT: {"op":"write","target":{"profile":"sql-metadata","formId":"新FORMID","table":"T_META_OBJECTTYPE"}}
```

`profile` 按实际通道取：SQL 直写 `sql-metadata`、`.dym` 导入 `metadata-import`、设计器保存 `designer-save`；
`target` 只写稳定对象键（`formId` / `objectId` / `table` / `field`），不要写「当前设计面」。

读回必须放在**下一次**调用，另起一行 `SEEACT-EVIDENCE`（同一次调用里声明的证据会被台账忽略）：

- 落库层 `sql-metadata`：`metadata`（`query_metadata` 非空）、`structure`（`HeadEntity=1` 且 `LayoutInfos/Appearances` 在）、`columns`（字段元素数 = 控件数、两边 `Id` 集合一致、`sys.columns` 列数 = 字段数 + 3）。
- 生效层：`canvas`（画布截图字段全出现）、`cache`（缓存已清）、`process`（BOS 已重开/新应用池）、`visible`（客户端能看见或打开）。

```
SEEACT-EVIDENCE: {"target":{"profile":"sql-metadata","formId":"新FORMID","table":"T_META_OBJECTTYPE"},"status":"present","scope":["metadata","structure","columns"],"text":"Entrys 非空；HeadEntity=1；字段数=控件数；id 集合一致"}
```

证据不全用 `"status":"incomplete"`，查不到用 `"absent"`。`Entrys:[]`、保存提示「保存操作结束」都只算未确认；
落库层不齐不能说「已保存」，生效层不齐不能说「已生效 / 已显示 / 可用」。`.dym` 导入缺少 `HeadEntity`
或 `Appearances` 时必须标 `incomplete`（profile 用 `metadata-import`），不能报「导入成功」。

## 脚本

- `scripts/gen_bill_xml.py` —— 参数化生成器：模板 XML + 字段清单 JSON → 对象 XML + 写库 SQL + 建表 SQL
- `scripts/create_table.sql` —— 建表模板，改字段名/类型即可
- `reference/TEMPLATE-RUNHISTORY.xml` —— 实测可用的模板样本（`MES_RUNHISTORY`，34 字段），
  换账套/换对象时优先用**本账套自己的**单据当模板，这份只作格式参考

字段清单 JSON 结构（一行一个字段，按界面顺序）：

```json
{"sheet名": [{"no": "4", "key": "F_TAWI_FAB", "name": "Fab", "desc": "厂区",
              "must": "M", "type": "VARCHAR"}, ...]}
```

`key` = 金蝶字段名，`name` = 界面显示名（`Caption` 与 `Name` 都用它），
`must` = `M` 必录 / `O` 可选，`type` = `VARCHAR` / `DATETIME` / `DECIMAL` / `INT` / `BIGINT`。

## 收尾

- 每次改库前备份原 `FKERNELXML` 到工作区（一行 SQL 导文本即可），改坏了能立刻写回。
- 结论落盘：对象 ID、字段数、模板来源、绑定物理表、验证截图路径。
- 同账套再建第二张单据时，**用第一张当模板**，比用本模板快且更贴近。
