---
name: kingdee-readonly
display_name: 金蝶云星空 · 只读查单入门
display_name_en: Kingdee Cloud · Read-Only Bill Query
description: 金蝶云星空只读查单入门：只读查询单据、字段与当前账套，不修改任何业务数据。
description_zh: 金蝶云星空只读查单入门：只读查询单据、字段与当前账套，不修改任何业务数据。
description_en: "Read-only Kingdee Cloud bill query basics: query bills, fields, and the current account set without changing any data."
version: 1.0.2
author: AI见行
---
# 金蝶云星空 · 只读查单入门

> 适用环境：Windows + WorkBuddy 本地任务「这台电脑」。通过「见行（SeeAct）金蝶云星空桌面自动化」连接器（source `seeact-desktop`）的 5 个只读金蝶工具查数。**不写单据、不点保存 / 提交 / 审核。**

## 什么时候用

- 用户想看金蝶云星空里的单据、基础资料、单据字段，或确认当前连的是哪个账套 / 用户。
- 只读。任何「新建、修改、保存、提交、审核、删除、下推、禁用」都不要用本技能的工具；本技能也不提供这些能力。

## 前置条件

- WorkBuddy 本地任务（「这台电脑」），Windows。不要承诺 macOS / Linux / 云电脑。
- 金蝶凭据由用户在连接器的「连接 / 配置」表单里填写：服务地址、账套 Id、用户名、登录口令；用「应用 Id + 应用密钥」登录时再填应用 Id 与应用密钥。凭证只保存在本机。
- 凭据可全部留空：金蝶只读工具会回一段中文提示，连接器的桌面工具不受影响。

## 可用工具（全部只读）

### `whoami`

当前配置的金蝶环境：服务地址、账套 / 用户、登录方式（账号密码 / 应用密钥）与权限说明。无参数。不登录金蝶、不返回口令；它正常只说明配置读到了，凭据是否可用要以第一次取数能否成功为准。

### `query_metadata`

看一张单或基础资料有哪些字段。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `formId` | string | 是 | 单据 / 基础资料标识，如 `SAL_SaleOrder`（销售订单）、`BD_MATERIAL`（物料）、`BD_Customer`（客户） |

返回金蝶原样的字段清单（可能较大，挑着看）。**不知道字段名就先调它，不要猜。**

### `query_bill`

只读查多行，返回二维数组（列序 = `fieldKeys` 的顺序）。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `formId` | string | 是 | 单据标识，如 `SAL_SaleOrder` |
| `fieldKeys` | string | 是 | 要取的字段，逗号分隔，如 `FBillNo,FDate,FDocumentStatus` |
| `filterString` | string | 否 | 过滤条件（金蝶语法），字符串值加单引号，如 `FDate >= '2026-01-01'` |
| `orderString` | string | 否 | 排序，如 `FDate DESC` |
| `topRowCount` | number | 否 | 取前 N 行（0 = 不限） |
| `startRow` | number | 否 | 起始行（分页用，默认 0） |
| `limit` | number | 否 | 这次最多取多少行（默认 100，最多 2000） |

### `query_bill_json`

和 `query_bill` 同样只读、同样的参数，但每行是一个以字段名为键的对象（更好读、方便挑字段）。

### `view_bill`

看单张单据的完整内容（只读）。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `formId` | string | 是 | 单据标识，如 `SAL_SaleOrder` |
| `number` | string | 二选一 | 单据编号（如 `SO-001`） |
| `id` | string | 二选一 | 内码 |

## 使用流程

1. 不确定环境时先 `whoami`，确认服务地址 / 账套 / 用户。
2. 查多行：先想好 `formId`；不知道字段就 `query_metadata({formId})`，再 `query_bill` / `query_bill_json`。
3. 查单张：`view_bill({formId, number})` 或 `{formId, id}`。
4. 把原始查询结果用中文说清楚（单号、日期、状态、数量）；不要编造没返回的字段。

## 示例

- 用户：「只读查一下 2026 年 1 月的销售订单，列出单据编号、日期和金额」
  1. `query_metadata({formId: "SAL_SaleOrder"})` 确认字段名；
  2. `query_bill({formId: "SAL_SaleOrder", fieldKeys: "FBillNo,FDate,FDocumentStatus", filterString: "FDate >= '2026-01-01' AND FDate < '2026-02-01'", limit: 50})`；
  3. 按返回的二维数组整理成列表，并说明这是只读查询。
- 用户：「看看物料 BD_MATERIAL 有哪些字段」
  - `query_metadata({formId: "BD_MATERIAL"})`，挑出用户关心的字段解释。
- 用户：「SO-001 这张单是什么」
  - `view_bill({formId: "SAL_SaleOrder", number: "SO-001"})`。

## 常见错误与处理

- **「金蝶云星空凭据还没填齐…目前还缺：…」**：请用户打开本连接器的「连接 / 配置」表单补全；不要反复重试，也不要让用户把口令发在对话里。
- **「登录没通过：第三方应用：… 验证签名失败」**：这是应用登录被金蝶拒绝，不是参数或字段错。请用户打开「连接 / 配置」核对：服务地址与账套 Id 是否同一环境；`KD_APP_ID` 与 `KD_SECRET` 是否来自同一个金蝶第三方应用，且 `KD_SECRET` 填的是应用密钥（不是账号登录口令）。只用账号密码时，把 `KD_APP_ID` 留空、`KD_SECRET` 填登录口令。改好保存后（必要时在 WorkBuddy 里重连本连接器）重试一次；不要把密钥贴进对话。
- **「登录没通过：…」的其他情况**：核对服务地址（末尾一般 `/K3Cloud/`）、账套 Id、用户名，以及本机能否访问金蝶服务；仍失败就把金蝶原话告诉用户，不要换字段或参数硬试。
- **会话丢失**：连接器会自动重新登录并重放本次调用一次；仍失败时过一会儿再试，或请用户换集成用户。
- **回执超长被截断**：收窄 `fieldKeys`、加 `filterString` 或调小 `limit` 再查。
- **`formId` 或字段报错**：用 `query_metadata` 核对，不要硬猜字段名。
- 只读工具不会改数据；如果用户要改单据，说明本连接器不提供写接口，需在金蝶客户端里自行操作。
