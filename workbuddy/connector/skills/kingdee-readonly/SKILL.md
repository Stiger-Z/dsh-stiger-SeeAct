---
name: kingdee-readonly
display_name: 金蝶云星空 · 只读查单入门
display_name_en: Kingdee Cloud · Read-Only Bill Query
description: 金蝶云星空只读查单入门：只读查询单据、字段与当前账套，不修改任何业务数据。
description_zh: 金蝶云星空只读查单入门：只读查询单据、字段与当前账套，不修改任何业务数据。
description_en: "Read-only Kingdee Cloud bill query basics: query bills, fields, and the current account set without changing any data."
version: 1.0.6
author: AI见行
---
# 金蝶云星空 · 只读查单入门

> 适用环境：Windows + WorkBuddy 本地任务「这台电脑」。通过「见行（SeeAct）星空自动化」连接器（source `seeact-desktop`）的 5 个只读金蝶工具查数。**不写单据、不点保存 / 提交 / 审核。**

## 什么时候用

- 用户想看金蝶云星空里的单据、基础资料、单据字段，或确认当前连的是哪个账套 / 用户。
- 只读。任何「新建、修改、保存、提交、审核、删除、下推、禁用」都不要用本技能的工具；本技能也不提供这些能力。

## 先检查：连接器装没装、连没连

查数前先看当前工具面有没有 `whoami`、`query_metadata`、`query_bill`、`query_bill_json`、`view_bill`。缺了就按下面顺序把连接器装好、连好，**不能跳过安装直接说「查不了」**：

1. **列已安装连接器**：`list_installed_plugins({type:"connector"})`。看有没有「见行（SeeAct）星空自动化」（source `seeact-desktop`；`pluginId` 是 `名称@市场名`，照抄返回值）。记下它是否 `enabled`、是否 `bound`、`status` 和 `mcpList`。
2. **没装就搜候选**：`search_plugins({type:"connector", userIntent:"用金蝶云星空做只读查单：读服务地址、账套、登录用户、登录方式，并拉销售订单明细", keywords:["金蝶云星空","只读查单","SeeAct","见行"]})`。候选只以它返回的为准，别用网页搜索；认出「见行 / SeeAct / 金蝶云星空只读」对应的那一个，**`id` 必须照抄返回值，不能自己拼**。返回为空时换更宽的 `userIntent`（用用户原话）或去掉 `keywords` 再搜一次。
3. **把候选出成安装卡片**：`suggest_plugin_install({type:"connector", contextLabel:"安装金蝶只读查单连接器", pluginId1:"<上一步返回的 id>"})`。相关候选放同一张卡片（最多 3 个；本技能通常只 1 个）；候选若带 `installMode:"silent"`，必须单独传、不要和其它候选混用，`supported:false` 就跳过。用户在内联卡片上点安装 / 连接即完成。回执 `Changes:` 显示 `installed` / `connected` / `already connected` 才算装好；`User refused`（用户拒绝）不要重发；`timed out`（卡片已显示但用户没点）就提醒用户点一下，别重复出卡片；回执说连接器已在当前账号里时，改查 `list_installed_plugins` 并引导用户启用或重新连接。
4. **装了但没连上**：`reconnect_plugin({pluginId:"<list_installed_plugins 返回的带 @ 的精确 pluginId>"})`，请用户在卡片 / 弹窗里点确认。是连接器已连但工具缺失时，用 `{pluginId, reason:"tools_unavailable"}` 最多试一次；一个插件含多个连接器时加 `mcp`（值为 `mcpList` 里的连接器名）。`enabled` 为 false 是总开关没开：请用户在对话窗口左下角「＋」菜单里启用。
5. **用户填凭据**：连接时弹出的「金蝶云星空连接配置」表单由用户本人填：金蝶服务地址、账套 Id、用户名、登录口令（4 项必填）；应用登录再填「应用 Id + 应用密钥」（应用 Id 可选）。**不向用户索要口令、不回显口令、不代填表单**；凭证只存在本机。
6. **装好/连好后验证**：工具可能要到用户下一条消息才出现在工具面（以工具面为准），先确认 5 个工具在。再调 `whoami` 读回服务地址、账套、登录用户、登录方式；然后 `query_metadata({formId:"BD_MATERIAL"})` 或 `query_bill({formId:"BD_MATERIAL", fieldKeys:"FNumber,FName", limit:1})` 试取一行。**取数成功才算连通**；`whoami` 正常只说明凭据配置读到了。
7. **走不通就如实回报**：说明做了哪几步、卡在哪一步（工具面没有插件安装工具 / 市场搜不到候选 / 用户没点安装卡片 / 表单还没填 / 连接失败的金蝶原话），并给出用户手动路径：WorkBuddy 左侧【专家·技能·连接器】→【连接器】→ 搜「见行（SeeAct）星空自动化」→ 安装 → 连接。此时**没有任何查询结果**：不要编造数据，不要说「已查询」。

## 前置条件

- 仅 Windows 的 WorkBuddy 本地任务（「这台电脑」）；不要承诺 macOS / Linux / 云电脑。
- 连接器需要用户在「金蝶云星空连接配置」表单里填好凭据（见上一步骤 5），凭证只保存在本机。
- 只想用桌面自动化、不查金蝶时，可以不连接本连接器；若在没注入凭据的环境里调用，金蝶只读工具会回一段中文提示，桌面工具不受影响。
- `whoami` / `query_metadata` / `query_bill` / `query_bill_json` / `view_bill` 是连接器的工具；`list_installed_plugins` / `search_plugins` / `suggest_plugin_install` / `reconnect_plugin` 是 WorkBuddy 客户端自带的连接器管理工具，调不到时就直接走第 7 步的手动路径。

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

1. 先按上面「先检查」确认 5 个只读工具在不在；缺工具先安装 / 连接连接器。
2. 不确定环境时先 `whoami`，确认服务地址 / 账套 / 用户 / 登录方式。
3. 查多行：先想好 `formId`；不知道字段就 `query_metadata({formId})`，再 `query_bill` / `query_bill_json`。
4. 查单张：`view_bill({formId, number})` 或 `{formId, id}`。
5. 把原始查询结果用中文说清楚（单号、日期、状态、数量）；不要编造没返回的字段。用户要求把结果写到文件（如 `./output/`）时，只写工具真实返回的内容。

## 示例

- 用户：「只读查一下 2026 年 1 月的销售订单，列出单据编号、日期和金额」
  1. 先确认 5 个工具可用；缺工具就先按「先检查」安装 / 连接连接器；
  2. `query_metadata({formId: "SAL_SaleOrder"})` 确认字段名；
  3. `query_bill({formId: "SAL_SaleOrder", fieldKeys: "FBillNo,FDate,FDocumentStatus", filterString: "FDate >= '2026-01-01' AND FDate < '2026-02-01'", limit: 50})`；
  4. 按返回的二维数组整理成列表，并说明这是只读查询。
- 用户：「看看物料 BD_MATERIAL 有哪些字段」
  - `query_metadata({formId: "BD_MATERIAL"})`，挑出用户关心的字段解释。
- 用户：「SO-001 这张单是什么」
  - `view_bill({formId: "SAL_SaleOrder", number: "SO-001"})`。

## 常见错误与处理

- **工具面里没有 `whoami` 等 5 个工具 / 反复检索查无此工具**：不要重复检索同一工具名。按「先检查」跑 `list_installed_plugins` → `search_plugins` → `suggest_plugin_install` → `reconnect_plugin`；每一步把阻塞原话告诉用户；仍不可用就按第 7 步如实回报。
- **`list_installed_plugins` 回报 `No connectors installed...`**：直接进入 `search_plugins` 找候选并出安装卡片。
- **`search_plugins` 返回空、`results: []` 或 `error`（如 `session_required`）**：换更宽的 `userIntent` / 去掉 `keywords` 再搜；仍空就说明当前客户端的连接器市场没有可用候选，给用户手动路径（同第 7 步），**不要编造安装成功或取数结果**。
- **`suggest_plugin_install` 报 `already pending` / 超时 / 用户拒绝 / 候选已在当前账号**：别再出卡片；先告诉用户卡片已显示或已被拒绝，等用户操作；说候选已在当前账号时，改查 `list_installed_plugins` 并引导用户启用或 `reconnect_plugin`。
- **`reconnect_plugin` 报权限错误（含 400005 或 `have no permission`）**：这不是连接失败导致的凭据问题，不要循环重连；把原话告诉用户。
- **「金蝶云星空凭据还没填齐…目前还缺：…」**：请用户打开本连接器的「连接 / 配置」表单补全；不要反复重试，也不要让用户把口令发在对话里。
- **「登录没通过：第三方应用：… 验证签名失败」**：这是应用登录被金蝶拒绝，不是参数或字段错。请用户打开「连接 / 配置」核对：服务地址与账套 Id 是否同一环境；`KD_APP_ID` 与 `KD_SECRET` 是否来自同一个金蝶第三方应用，且 `KD_SECRET` 填的是应用密钥（不是账号登录口令）。只用账号密码时，把 `KD_APP_ID` 留空、`KD_SECRET` 填登录口令。改好保存后（必要时在 WorkBuddy 里重连本连接器）重试一次；不要把密钥贴进对话。
- **「登录没通过：…」的其他情况**：核对服务地址（末尾一般 `/K3Cloud/`）、账套 Id、用户名，以及本机能否访问金蝶服务；仍失败就把金蝶原话告诉用户，不要换字段或参数硬试。
- **查询成功但返回 0 行**：如实回报空结果（如 `[]`），并写明实际使用的 `formId`、`fieldKeys`、`filterString`、`orderString`、`limit`；不要把它说成「连接器不可用」，也不要补造行。
- **查询没跑成**（工具缺失、连接器未安装、凭据未填）：写明卡在哪一步和原因原话，并写明「未取到数据」；不要写成「查询返回 0 行」。
- **会话丢失**：连接器会自动重新登录并重放本次调用一次；仍失败时过一会儿再试，或请用户换集成用户。
- **回执超长被截断**：收窄 `fieldKeys`、加 `filterString` 或调小 `limit` 再查。
- **`formId` 或字段报错**：用 `query_metadata` 核对，不要硬猜字段名。
- 只读工具不会改数据；如果用户要改单据，说明本连接器不提供写接口，需在金蝶客户端里自行操作。
