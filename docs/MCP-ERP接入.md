# 系统集成（原「连 ERP」）/ 外部 MCP：配置与口径（0.25.0 起；0.41.0 改登录式表单；0.46.0 加账号密码登录；0.76.0 改名 + 接入方式目录 + 任何有接口的系统）

> 一句话：见行的三个身份（DSH 插件、独立版 exe、CLI）现在都能**当 MCP 客户端**——配几个外部 server，
> 它们的工具就接在 `see` / `act` / `browser` 后面（名字 `mcp__<server>__<tool>`）。
> **默认只读**：ERP 的写工具在装载阶段就被滤掉，模型看不到。
> 0.25.0 起主路径是**ERP 环境配置**（业务口径：账套 / 服务地址 / 凭据），机器口径收进「自定义连接器（MCP）」；
> 0.41.0 起那张表**照金蝶客户端登录窗摆**：读账套、测试登录都走真接口；
> 0.46.0 起登录方式可选 —— **账号密码登录默认**（`ValidateUser` + 见行自带的只读 server，见 §2.2），
> 需要写权限仍走密钥登录（`uvx kingdee-k3cloud-mcp`）。
> **0.76.0 起这门叫「系统集成」**（侧栏按钮与页头文字都改了，`title` 里留着「连 ERP / 数据库 / 自研系统」方便老用户找）：
> 页面顶部多一排**接入方式目录**（金蝶云星空 / HTTP 接口 / 没有接口的系统 / 自定义连接器），
> 并且新增 **HTTP 连接器** —— 任何有 REST 接口的系统写一份声明式配置就能接进来（见 §2.3）。
> 契约见 [`CONTRACT.md` §5.33](CONTRACT.md) / [§5.37](CONTRACT.md) / [§5.61](CONTRACT.md) / [§5.71](CONTRACT.md) / [§5.128](CONTRACT.md)；
> 台架 `tools\test-mcp-host.mjs`（101 项）、`tools\test-erp-env.mjs`（100 项）与 `tools\test-connector.mjs`（63 项）。

## 1. 为什么是「见行连系统」而不是「系统连见行」

判据（`~\.dsh\AGENTS.md` §2）说得很清楚：**金蝶里的查询 / 建单 / 导出 / 对账能用 MCP 或接口完成的，一律不动 GUI**。
可独立版此前没有任何接口，只能一层层点界面；而金蝶官方已经有一个成熟的 MCP server
（`uvx kingdee-k3cloud-mcp`，15 个工具：8 读 / 7 写）。所以缺的那半是「见行去连别人」，不是再造一个 server。

EDI 项目那套是把 `kingdee-k3cloud-mcp` 塞进 DSH 的 `cordis.patch.yml`——只有 DSH 能用。
这一轮把同样的能力放进执行核：**谁跑见行，谁就能连**。

## 2. 三十秒接上金蝶（本机已验）

**界面里点（0.23.2 起，推荐给不用命令行的人）**：双击 `SeeAct.exe` → 左下「系统集成」→ 目录里点「金蝶云星空」→
凭据按 `KD_ACCT_ID=…` 一行一个填 →「保存并试连」。回执样例：
`✓ kingdee-k3cloud 1.30.0 · 15 个工具（读 8 / 写 7） · 只读接入：7 个写工具不暴露给模型`。
同一条目上能「切成可写 / 切回只读」「删除」「再试连」；「自定义」那一栏填命令（stdio）或地址（http）。

命令行是等价的另一条路：

```powershell
cd "<repo>"

# 一步接上：uvx kingdee-k3cloud-mcp + 本机 KD_* 环境变量 + mode=read
node bin\cli.mjs mcp add --preset kingdee

# 试连（握手 + tools/list），连不上会贴 server 的 stderr 尾巴
node bin\cli.mjs mcp test --name kingdee

# 真查一次（只读）
node bin\cli.mjs mcp call --name kingdee --tool query_bill `
  --args '{"form_id":"BD_MATERIAL","field_keys":"FNumber,FName","top_count":2}'
```

2026-11-14 本机实测：`kingdee-k3cloud 1.30.0 · 15 个工具（读 8 / 写 7）· mode=read`；
`query_bill` 取回 `TEST01 / 测试物料`、`D21V06E1AA. / D21V06E1AA`。

接上以后，`SeeAct.exe run "查一下物料 TEST01 的编码和名称"` 与 `SeeAct.exe ui` 里的模型**都能直接调 ERP 工具**，
不用改代码（`runAgent()` 会在第一次调模型前 `prepare()`）。

### 2.1 业务口径：ERP 环境配置（0.25.0 起；0.41.0 改成登录式表单）

上一节那套是**机器口径**（`command` / `args` / `env` 键值对）。真正填 ERP 的人脑子里不是这个 ——
他要填环境编码、账套、服务地址、应用 Id / 密钥、语言。0.25.0 把这层做成界面与 CLI，机器口径退到页头的
「自定义连接器（MCP）」里（自定义命令 / 远端地址仍走那里；0.82.2 起它是一扇与「连接金蝶云星空」同款的居中弹出窗，
不再是右侧抽屉，并且和其它三个弹出窗一样能拖、能缩、大小记着）。

**界面**：`SeeAct.exe` → 左下「系统集成」（0.76.0 前的名字是「连 ERP」）→ **系统集成**页（占满窗口的一层，不是抽屉）；
0.76.0 起进门先看到**接入方式目录**，点「金蝶云星空」才进下面这张登录式表单：

- 工具栏：`＋ 新建环境` / `刷新` / `列设置`（自检列默认收起，勾选记在本机 `localStorage`） / `恢复默认`；
  右边一行写「共 N 个环境」。
- 表格：环境编码（带备注）/ 对接模式 / 服务地址 / 账套 Id / 权限（只读·可写）/ 启用（开关）/ 操作
  （编辑 / 自检 / 删除）。
- 「新建环境 / 编辑环境」对话框（0.41.0 起照金蝶客户端登录窗摆，0.46.0 起可切登录方式，`min(600px, 100%)`）两个页签。
  **登录**：服务地址（`…/K3Cloud/`，点 `读取账套` 当场调 `GetDataCenterList`，把**账套（解决方案）**
  拉成真下拉；读不到就显示金蝶/网络原话并切「手动填 Id」）、**登录方式**、用户名、凭据
  （`已保存（留空 = 不修改）`；右上状态点三态：`还没录口令` / `待保存` / `已加密保存`）、`清除`。
  页脚 `测试登录` = 当场真登一次，回执写在凭据框下面
  （绿「登录成功：账套 · 用户」，红「没登进去：金蝶原话」）。
  **高级**：环境编码（按账套号自动生成 `KD-01`，重名加 `-2`）、Lcid、并发上限、启用、备注、权限、
  投影预览（它会变成哪条 MCP 配置）、上次修改、删除。
- 深链：`#erp` 直接到列表，`#erp-new` 开新建，`#erp-edit-<环境编码>` 开编辑（给支持和截图用）。

**两种登录方式（0.46.0；新建环境默认「账号密码登录」）**：

| 登录方式 | 要填 | 金蝶接口 | 投影成哪个 MCP server |
| --- | --- | --- | --- |
| 账号密码登录（默认） | 用户名 + 登录口令（= 登录金蝶客户端那个口令） | `AuthService.ValidateUser` 换会话 | 见行自带的 `kingdee-mcp`（只读 5 个工具，见 §2.2） |
| 密钥登录 | 用户名 + 应用 Id + 应用密钥 | `AuthService.LoginByAppSecret` | 外部 `uvx kingdee-k3cloud-mcp`（含写工具，默认不进工具面） |

- **账号密码那条不要应用 Id**（界面整格隐藏）：它直接调金蝶的 `ValidateUser`，口令就是 ERP 登录口令，
  与客户端登录共用一套凭据，也一样会被「同一账号在别处登录顶掉」影响。
- **密钥不是金蝶密码**：它来自金蝶「第三方系统登录授权」的第三方应用（AppId + AppSecret），
  `kingdee-k3cloud-mcp` 只支持这一种登录。
- 两种方式共用**一个** DPAPI 密文槽（`erp-secrets.json` 里一条环境一条）：切换登录方式不会让旧密文作废，
  建议切完重新录一次并点「测试登录」。
- `preset` / `loginType` 都写进 `erp-envs.json`；老配置没有 `loginType` 的一律按 `secret` 读（行为不变）。

### 2.2 自带的只读金蝶 server（0.46.0）

「账号密码登录」的环境投影出来的命令不是 `uvx`，而是**见行自己**（`bin\kingdee-mcp.mjs`；分发版里就是
`SeeAct.exe kingdee-mcp`）。为什么自带：客户机上没有 Python / uv，而账号口令登录也用不上
`kingdee-k3cloud-mcp`（它只接受 AppSecret），所以这条路必须由见行自己走完 WebAPI。

- 工具面**只有 5 个只读工具**，名字与 uvx 包对齐，技能与提示词照旧有效：
  `query_bill`（`ExecuteBillQuery`：FormId + FieldKeys + FilterString）、`query_bill_json`（同一条查询，回原始二维行）、
  `view_bill`（`View`：按单据编号或 Id 取整张）、`query_metadata`（`QueryBusinessInfo`：查字段名）、
  `whoami`（当前账套 / 用户 / 登录方式）。
- **一个写工具都没有**：不 save、不 submit、不审核、不删除。要写就走密钥登录那条路。
- 环境变量用 `SEEACT_KD_*`（**不是** `KD_*`）：`SEEACT_KD_SERVER_URL` / `_ACCT_ID` / `_USERNAME` /
  `_LOGIN=password` / `_SECRET`（占位符，起进程前换成真口令）/ `_LCID` / `_CONCURRENCY`。
  与 `uvx` 那条的 `KD_*` 分开，同机两套并存、互不顶掉。
- **会话**：登录拿 `kdservice-sessionid`（优先响应 `Set-Cookie`，退而取 body 的 `KDSVCSessionId`），
  之后每个业务调用带 `Cookie: kdservice-sessionid=<id>`；金蝶默认闲置 20 分钟过期。
  丢了（HTTP 401 / `会话信息已丢失` / `MsgCode=1`）**只重登一次再重放**，第二次还丢就报
  `会话刚重建又丢了（同一用户可能在别处登录顶掉了）`。
- **配置不全就别装活着**：启动时缺项（服务地址 / 账套 / 用户名 / 登录口令）直接往 stderr 写一句中文并 exit 1 ——
  让「连不上」当场露出来，而不是给模型一个假的空工具列表。
- 单独试：`node bin\kingdee-mcp.mjs --check`（真登录 + 查一行物料，成功打印「连上了：…」）。
  它读的是同一组 `SEEACT_KD_*`；**没写 `SEEACT_KD_LOGIN` 就按「账号密码」算**（要的手工最少），
  想按密钥那条自检就带上 `SEEACT_KD_LOGIN=secret` —— 缺项时的提示会把这两句再说一遍。

**CLI 等价**（`seeact` 或 `SeeAct.exe` 同一个实现）：

```powershell
# 账号密码登录（0.46.0 起，和客户端同样的账号 + 口令）
node bin\cli.mjs erp save --code KD-TEST --acct-id 6a8bb42ef4210e --url http://127.0.0.1/K3Cloud/ `
  --user ZXH --login-type password --secret '***' --lcid 2052 --concurrency 2

# 密钥登录（0.41.0 起的那条）：新建环境时**要写明** `--login-type secret`
# （不写的话按「老配置」处理成 secret —— 老环境文件里没有这个字段，默认不能改，见 §2.1）
node bin\cli.mjs erp save --code KD-TEST --acct-id 6a8bb42ef4210e --url http://127.0.0.1/K3Cloud/ `
  --login-type secret --app-id 361376_W0cox --user ZXH --secret '***' --lcid 2052 --concurrency 2

node bin\cli.mjs erp list            # 环境 + 缺项 + 凭据是否已存
node bin\cli.mjs erp test --code KD-TEST
node bin\cli.mjs erp rm --code KD-TEST
```

`erp save` 只覆盖这次真传的字段（补一个 `--mode write` 不会把服务地址冲掉）；`--disable` / `--enable`、
`--clear-secret` 各管一件事。

**落盘与密钥**：

| 文件 | 内容 | 能不能手改 |
| --- | --- | --- |
| `mcp\erp-envs.json` | 人填的那些字段（`SEEACT_ERP_FILE` 可覆盖） | 可以，但界面/CLI 会覆盖同一编码 |
| `mcp\servers.json` | 投影出来的 MCP server（名字 = 环境编码小写） | **别手改**，保存环境时重写 |
| `mcp\erp-secrets.json` | 密钥密文（DPAPI 优先，AES-256-GCM + `erp-secret.key` 兜底） | 别动；删环境会一起删 |
| `mcp\erp-secret.key` | 只有 AES 兜底时才出现（64 位十六进制） | 别动、别拷给别人 |

`servers.json` 里看到的是 `{{seeact-erp-secret:kd-test}}`（密钥在见行手里，DPAPI 密文），**永远没有明文**；
起进程 / 自检前才 `hydrateServer()` 换成真值。0.27.1 起**没有**「密钥环境变量」这条路 ——
密钥只有界面/CLI 录进来这一种来源（老配置里的该字段一律忽略）。**不要手写 `${VAR}` 到 ERP 投影里** —— 读配置时会当场展开，
变量没设这条 server 就被记成错误、工具从模型那儿静默消失（在「外部 MCP」里给自定义 server 写 `${VAR}` 是另一回事，
那是你保证变量存在）。

**自检的边界（照实说）**：界面「自检」/ `erp test` = 缺项检查 → 解凭据 → 起 MCP server → 握手 + `tools/list`。
它证明「命令能跑、协议能通、工具列表拿得到、只读闸算得出藏了几个写工具」，**不证明凭据还有效**；
0.41.0 起对话框里的「测试登录」补了这一半，0.46.0 起按登录方式分派
（账号密码 = `AuthService.ValidateUser`；密钥 = `LoginByAppSecret`，`LoginResultType=1` 才算过），
但它也不调业务接口 —— 要证明账套真能查数，仍得跑一次 `mcp call --tool query_bill …`。

**两个只读接口**（都在本机回环，只有页面带着 `?t=<token>` 才调得到）：

| 路由 | 干什么 | 成功回执 |
| --- | --- | --- |
| `POST /api/erp/datacenters` | 用 `serverUrl` 调 `GetDataCenterList`，给下拉填账套 | `{ok, serverUrl, accounts:[{id, number, name, auth[]}]}` |
| `POST /api/erp/login` | 按 `loginType` 验一套凭据（`password` → `ValidateUser`；`secret` → `LoginByAppSecret`；`secret` 可省略 = 用已存的密文） | `{ok, serverUrl, acctName, userName, userId}` |

两个都**不落盘**：`login` 只做一次认证，凭据用完即弃（省略时才从 `erp-secrets.json` 解密）；
失败回 `{ok:false, error}`（HTTP 仍是 200），`error` 是用户能照着改的中文
（连不上 = `端口没开，或金蝶服务没起（ECONNREFUSED）。检查地址和网络`，金蝶拒登 = `登录没通过：<金蝶 Message>`）。

### 2.3 任何有接口的系统：HTTP 连接器（0.76.0）

**给谁用**：自研系统 / 二开代理 / 边缘系统 —— 对方有 REST 接口，但没有现成的 MCP server，也不值得为它写一个
（写一个 MCP 就是写一个 Node 进程 + 一份 JSON Schema）。这里只写**声明**：地址、认证、能做哪些操作；
其余（起进程、握手、工具定义、只读闸、审批、密钥打码）全走既有的那条路。

**口径先说三句**：

1. 你要写的不是代码，是一份**操作清单**（JSON 数组），一条操作 = 一个模型能调的工具。
2. **只读是声明出来的**：`readonly` 缺省按方法判（GET/HEAD 读，POST/PUT/PATCH/DELETE 写），也可以显式写
   `"readonly": true/false` 覆盖。声明会变成 MCP 标准的 `annotations.readOnlyHint`，「只读接入」时按它挡写工具 ——
   不按操作名猜（`price_lookup` 会被名字正则当成写、`get_or_create` 会被当成读，两边都错）。
3. **凭据不在配置里**：对话框/CLI 录的凭据落 DPAPI 密文，`servers.json` 里只有
   `{{seeact-erp-secret:<编码>}}` 占位符，起进程前才解开。

**最小一份**（对话录里点「HTTP 接口」卡片，把这段贴进「操作清单」）：

```json
[
  {
    "name": "query_orders",
    "method": "GET",
    "path": "/api/orders",
    "description": "按单据号查销售订单",
    "query": [{ "name": "billno", "type": "string", "description": "订单号，可空" }]
  },
  {
    "name": "create_order",
    "method": "POST",
    "path": "/api/orders",
    "description": "新建一张销售订单（会改数据）",
    "body": [
      { "name": "customer", "type": "string", "required": true },
      { "name": "amount", "type": "number", "required": true }
    ]
  }
]
```

保存后模型看到的是 `mcp__<环境编码>__query_orders` 与 `mcp__<环境编码>__create_order`；只读接入时只露第一条
（回执写「只读接入：1 个写工具不暴露给模型」）。

**字段口径**（`src\mcp\connector.mjs` 全部白名单校验，**认不出来就报错，不猜、不静默丢**）：

| 字段 | 允许 | 说明 |
| --- | --- | --- |
| `name` | `/^[a-z][a-z0-9_-]{0,40}$/i` | 就是工具名；同一份配置里不许重名（不分大小写） |
| `method` | GET / HEAD / POST / PUT / PATCH / DELETE | GET 与 HEAD **不许**带 `body` |
| `path` | 以 `/` 开头，拼在 `baseUrl` 后面 | 可写 `{id}` 占位，路径变量自动变成必填的 string 参数 |
| `description` | ≤ 300 字 | 模型据此判断什么时候调它 —— 写清「这个操作会改数据」 |
| `query` / `body` | 参数数组，类型 `string` / `number` / `integer` / `boolean` | 参数名 `/^[A-Za-z_][A-Za-z0-9_]{0,63}$/`；`required: true` 缺了就本地挡掉、不发请求 |
| `pathVars` | `['id']` 这种 | 与 `path` 里的 `{x}` **双向**必须对上：少一个就悄悄丢参数，所以两个方向都报错 |
| `readonly` | `true` / `false`（可省） | 省了按方法判；这条同时决定「只读接入」露不露它 |
| 上限 | 操作 ≤ **40** 条、整份配置 ≤ **24 000** 字符、正文回执 ≤ 20 000 字 | 超了直接红，不截断硬塞 |

**认证**（`authType`）：`none`（不需要）/ `bearer`（`Authorization: Bearer <凭据>`）/
`basic`（凭据写 `用户名:口令`）/ `apikey`（自定义头名，如 `X-Api-Key`，头名走 `/^[A-Za-z0-9-]{1,64}$/`）。
`baseUrl` 只认 `http` / `https`。

**回执**：2xx 原样回（JSON 美化）；非 2xx 回 `isError` + `HTTP <状态码>（METHOD 路径）+ 前 4 000 字`，
4xx/5xx 不会被当成「工具执行成功」。

**命令行**（和界面等价）：

```powershell
# 新环境带 --operations 或 --auth-type 就默认 preset=http
node bin\cli.mjs erp save --code CRM --preset http --url https://crm.example.com `
  --auth-type bearer --header Authorization --secret '***' `
  --operations '[{"name":"query_orders","method":"GET","path":"/api/orders"}]'
node bin\cli.mjs erp list                 # 列表里能看到 preset / 认证方式 / 操作条数
node bin\cli.mjs erp test --code CRM      # 握手 + tools/list，回「N 个工具（读 x / 写 y）」

# 只校验配置，不发请求；再加 --op 就真发一次
node bin\connector-mcp.mjs --check
node bin\connector-mcp.mjs --check --op query_orders --args '{"billno":"SO-1"}'
```

`--check` 打印 `配好了：<baseUrl> · N 个操作（读 x / 写 y）· 凭据已就位 / 凭据没解开（要重新录）/ 不需要凭据`；
凭据解不开（换机器、换 Windows 账户）时说清「去『系统集成』里重新录一次」，**不会**静默发一个匿名请求。

### 2.4 客户库里的数：只读数据库（SQL Server / Oracle，0.77.0）

**给谁用**：客户要「一张能重跑的报表」—— 数据在**他的** SQL Server / Oracle 里，接口没有、或接口给不了明细。
这档不是「把见行接到自己库上」（见行自己的存储不走这里），而是**连客户的外部库查数**。

**三句话**：

1. **只读**：`mode` 固定 `read`，界面上没有写权限可选。真正的底线是**给他一个只读账号**；
   程序里那层只读闸是防手滑，不是防坏人 —— SQL Server 用 `db_datareader`、Oracle 只 `GRANT SELECT`。
2. **三个工具**：`query` / `list_tables` / `describe_table`，全部 `readOnlyHint`。模型看到的是
   `mcp__<环境编码>__query`；要出报表就是 `query` 跑一条 `SELECT` → 再用 `file` 工具写成 `.xlsx`。
3. **客户机器什么都不用装**：SQL Server 走 `tedious`（纯 JS）、Oracle 走 `oracledb` **thin**（不用 Instant Client），
   两个都打进 `vendor\sql-drivers\drivers.cjs` 随单 exe 发行。

**界面**：系统集成 →「SQL Server · 只读查数」/「Oracle · 只读查数」→ 填

| 框 | 说明 |
| --- | --- |
| 名称 | 环境编码，工具前缀就是它（`mcp__ais__query`） |
| 地址 / 端口 | SQL Server 默认 1433，Oracle 默认 1521 |
| 库名 / 服务名 | SQL Server 是数据库名；Oracle 是**服务名**（`orcl` / `ORCLPDB1`） |
| 实例名（仅 SQL Server） | 命名实例（`SQLEXPRESS`）才填；默认实例留空 |
| 账号 / 口令 | SQL 登录名；**只用只读账号**。口令落 DPAPI，不回显 |
| 架构（可空） | SQL Server 默认 `dbo`；Oracle 留空 = 当前用户，填了查 `ALL_TABLES` |
| 行数上限 | 默认 2000，可调到 5000 —— 报表要全量就往上调，**不要**靠 `SELECT *` 硬拉 |
| 强制加密（仅 SQL Server） | 默认关（内网老实例多半没证书）；勾上就要有可信证书 |

「测试连接」调 `POST /api/erp/sql-test`，回「连上了 SQL Server `host:port/db`（N ms）· 3 个只读工具」。
Oracle 的连接串也支持整段 `(DESCRIPTION=(ADDRESS=…))`（TNS 那种），走 CLI 的 `--connect-string`。

**命令行**：

```powershell
node bin\cli.mjs erp save --code AIS --preset sqlserver --host 10.0.0.5 --port 1433 `
  --database AIS202401 --user reader --secret '***'
node bin\cli.mjs erp save --code ORCL --preset oracle --host 10.0.0.6 `
  --database ORCL --user reader --secret '***'
node bin\cli.mjs erp list          # 这一行会写「只读库 · 账号 reader · 行数上限 2000」
node bin\cli.mjs erp test --code AIS   # 真连一次，回版本 + 3 个工具（全部只读）

# 只校验配置 + 试连，不起会话
node bin\connector-mcp.mjs --check --sql "SELECT TOP 5 * FROM t_Voucher"
```

**只读闸怎么判**（`src\mcp\sql.mjs` 的 `assertReadonlySql`）：

- 先剥注释、字符串字面量、`[...]` 标识 —— **注释/字符串里的 `delete` 不误判**（否则带 `'delete from t'` 的报表会被挡）。
- 只许**一条** `SELECT` 或 `WITH`；末尾一个分号可以，中间再有 `;` 就拒（拼批处理是最常见的越权写法）。
- 写数据 / 改结构 / 改会话：`INSERT` `UPDATE` `DELETE` `MERGE` `DROP` `ALTER` `TRUNCATE` `CREATE` `EXEC` `SET`
  `BULK` `INTO`（`SELECT … INTO` 会建表）`GRANT`/`REVOKE` `OPENROWSET`/`OPENQUERY` `COMMIT`/`ROLLBACK` 全拒。
- `FOR UPDATE` 单独说（Oracle 拿行锁等于写）。

**规模闸**：行数上限默认 2000（1–5000），超时默认 30 秒（5–120）。SQL Server 用会话级 `SET ROWCOUNT n` 少取，
Oracle 用 `SET TRANSACTION READ ONLY` + `maxRows` + `callTimeout`。回执表尾一定写「共 N 行 · M 列」，
到上限写「只取了前 N 行」、超 20 000 字写「只显示了前若干行」—— **别把半张表当全表**。

**排障**：

| 现象 | 原因 / 怎么办 |
| --- | --- |
| `连不上 SQL Server …（检查地址/端口、防火墙、账号口令；SQL Server 还要确认 TCP/IP 已启用）` | 先看 SQL Server 配置管理器里 TCP/IP 是否启用、端口是否 1433；命名实例要填实例名 |
| `登录失败：用户 'reader' 登录失败` | 账号口令错，或这个账号没开 SQL 登录（只建了 Windows 登录） |
| `这个连接还没录数据库口令` | 保存时没填、或换机器后 DPAPI 解不开 —— 在「系统集成」里补录一次 |
| Oracle 报 `ORA-12514` / `ORA-12505` | 服务名不对（不是 SID）；用 `lsnrctl status` 看真实的 service name |
| 报表只回来 2000 行 | 行数上限到了；在对话框里调到 5000，或 SQL 里自己加 `TOP` / `ROWNUM` 并写清口径 |
| 中文/金额变成 `?` 或乱码 | 看回执里单元格是否已压平换行；字符集问题在库端（Oracle 要看 NLS），不要改见行的口径 |

---


- 源码 / 插件侧：`%LOCALAPPDATA%\SeeAct\mcp\servers.json`
- 分发版：`<安装目录>\data\mcp\servers.json`（跟着安装目录走，升级不丢）
- `SEEACT_MCP_FILE=<路径>` 可整份替换（台架和 CI 用）

**这个文件不进仓库、不进安装包**——里面有客户凭据。形状：

```json
{
  "servers": [
    {
      "name": "kingdee",
      "transport": "stdio",
      "command": "uvx",
      "args": ["kingdee-k3cloud-mcp"],
      "env": {
        "KD_SERVER_URL": "http://localhost/k3cloud",
        "KD_ACCT_ID": "6a8bb42ef4210e",
        "KD_USERNAME": "ZXH",
        "KD_APP_ID": "361376_…",
        "KD_APP_SEC": "${KD_APP_SEC}",
        "KD_LCID": "2052"
      },
      "mode": "read",
      "timeoutMs": 180000,
      "note": "金蝶云星空（K3Cloud WebAPI）"
    }
  ]
}
```

字段口径（`src\mcp\servers.mjs` 的 `normalizeServer()` 是唯一入口，不认识就抛、不猜）：

| 字段 | 说明 |
| --- | --- |
| `name` | `^[a-z][a-z0-9_-]{0,30}$`，工具名前缀就是它；同机唯一 |
| `transport` | `stdio`（默认，有 `command` 就是它）或 `http`（必须有 `url`） |
| `command` / `args` | stdio 的启动命令；`uvx` 在 `%USERPROFILE%\.local\bin\`，PATH 里没有就写全路径 |
| `env` | 给子进程的环境变量；**支持 `${VAR}` 引用本机环境变量**（推荐，别把密钥抄进 json） |
| `url` / `headers` | HTTP 传输用；headers 里的 `Authorization` 也会被打码 |
| `mode` | `read`（默认）/ `write`。只读 server 的写工具**不进工具面** |
| `timeoutMs` | 1000–600000，默认 180000；`SEEACT_MCP_TIMEOUT_MS` 可临时压小（台架用） |
| `enabled` | 默认 true；先关掉而不删，便于排查 |

## 4. 只读是机制，不是提示词

三道闸，从里到外：

1. **装载层**（`src\mcp\host.mjs` 的 `loadMcpTools()`）：`mode==='read'` 时，`classifyMcpTool()` 判成 `write` 的工具
   **直接不进工具列表**——模型眼里根本没有 `mcp__kingdee__save_bill` 这个函数。
2. **调用层**（`src\agent\tools.mjs` 的 `runMcp()`）：即使模型拼出名字硬调，只读 server 上也会回
   「属写操作，**没有执行**」。
3. **审批层**（`settings.approvals`，默认关）：`write` server 上命中不可逆动作时回 `NEEDS_APPROVAL`，
   模型不能自带 `approved`（`stripModelApproval()` 会剥掉）。

分类规则（`src\core\policy.mjs` 的 `classifyMcpTool()`）：**server 自己声明了**
（MCP `annotations.readOnlyHint`，0.76.0 起 HTTP 连接器的操作自带）就照它 —— `true` 判读、`false` 判写；
没声明才走名字正则：读前缀 `query|count|view|list|get|describe|search|metadata|
help|schema|read|export|download|report|stat|calc|lookup`，写关键字 `save|submit|audit|delete|update|insert|push|
execute|operate|cancel|disable|enable|approve|forbid|modify|create|import|upload|write|assign|close|reject|revoke|reset`。
**认不出来按写算**：把读判成写只丢一个工具，反过来会静默改 ERP 数据。
声明与调用用的是**同一份判定**（装载时 `listTools()` 记下 `kind`，调用时 `session.kindOf()` 复用），
所以「声明只读」的工具不会被调用层当写挡掉，「声明可写」的也不会漏挡。

金蝶 15 个工具的实际判据（本机实测）：

- 读 8：`query_bill`、`query_bill_json`、`count_bill`、`query_bill_all`、`query_bill_to_file`、
  `query_bill_range`、`view_bill`、`query_metadata`
- 写 7：`save_bill`、`submit_bill`、`audit_bill`、`unaudit_bill`、`delete_bill`、`execute_operation`、`push_bill`

## 5. 什么时候要写权限

**默认不要开。** 真要开，两步都做：

1. 改该 server 的 `mode` 为 `write`（`mcp add` 时加 `--mode write`，或直接改 json），**重启会话**；
2. 想让它先问人，再打开 `settings.approvals`。

命令行直接用写工具时还要显式 `--allow-write`：

```powershell
node bin\cli.mjs mcp call --name kingdee --tool save_bill `
  --args '{"form_id":"BD_MATERIAL","data":{"FNumber":"T-1","FName":"试验"}}' --allow-write
```

**三条硬禁仍然有效**：保存/提交/审核按用户明确要求做（没人点头不按）；退出类确认框永不按 Enter；不为「重置」杀别人的客户端。
走 MCP 写 ERP 属于「改业务数据」，比点界面更容易留下痕迹——但要改也得**先让人点头**。

## 6. 排障：连不上时按这个顺序看

| 现象 | 先看这里 |
| --- | --- |
| `MCP server 起不来：spawn … ENOENT` | `command` 找不到。`uvx` 写全路径（`C:\Users\<你>\.local\bin\uvx.exe`） |
| `「X」没连上：…` 但 `mcp test` 能过 | 会话是在配置之前起的；重开一次（`prepare()` 只在开场跑一次） |
| 金蝶报 `KD_APP_SEC 缺失` / 登录失败 | `env` 里的键要**显式写**：某些 MCP 客户端会按 `KEY|PASSWORD|SECRET|TOKEN` 洗环境变量，用 `${VAR}` 引用最稳 |
| 账号密码那条报 `金蝶环境没配齐，缺：…` | 见行自带的 server 启动即校验 `SEEACT_KD_*`；按提示补，或 `node bin\kingdee-mcp.mjs --check` 直接试 |
| 报 `会话刚重建又丢了（同一用户可能在别处登录顶掉了）` | 同一个金蝶账号在客户端 / 网页 / 另一个环境登录，把会话顶了。关掉别的登录，或给它单独开一个账号 |
| `超时（800 ms）` | server 起得慢（uvx 首次要装包）；把 `timeoutMs` 调大，或先手动 `uvx kingdee-k3cloud-mcp` 跑一次 |
| 只读 server 里看不到 `save_bill` | 正常。要写就把 `mode` 改 `write`（见 §5）；账号密码那条**根本没有**写工具 |
| trace 里参数是 `***` | 正常。键名像密钥的参数按设计打码 |

自查：

```powershell
node bin\cli.mjs mcp list            # 配了哪些（凭据打码）
node bin\cli.mjs mcp path            # 配置文件在哪
node tools\test-mcp-host.mjs         # 台架（不连真 ERP）
```

## 7. 成本与开关

- 工具面只在**接上时**变大：每个 MCP 工具按它的 `inputSchema` 计入提示词。金蝶 8 个读工具 ≈ 几百 token/步；
  接得越多越贵。不需要就把 server 的 `enabled` 设 false（或 `SEEACT_NO_MCP=1` 整轮不连）。
- `prepare()` 只跑一次（会话开场），连不上只记一行日志，**不阻塞**干活。
- 每个 server 是一个子进程；`dispose()` 会先 `stdin.end()`，1.5 s 不退才 SIGTERM。

## 8. 还没做

- **自带 server 的写工具没做**（0.46.0）：账号密码那条只有 5 个只读工具，要写仍得密钥登录 + `uvx` 那条。
  真做的话得先想清「写前问人」怎么在这条路上落地。
- HTTP 传输只做了最小实现（无 OAuth / 动态注册）；`mcp list` 不显示「上次连上是什么时候」。
- **多条环境没有进程池复用**：每条环境独立起进程（`timeoutMs` 默认 180 s 兜底）；界面上的「并发上限」
  目前只写进 `KD_CONCURRENCY` / `SEEACT_KD_CONCURRENCY`，见行自己不据此排队。
- 自带 server 每次调用都现登录一次会话（进程内缓存 20 分钟），跨进程不共享 —— 同一账号开两条环境会被互相顶。
- `browser` 的写判定已接审批（0.24.0），但「网页上点提交」的**只读闸**仍只按 `mode` 挡 MCP 工具，不挡浏览器点击。
- **HTTP 连接器是「人写清单」不是「自动发现」**（0.76.0）：读 OpenAPI / Swagger 自动生成操作清单没做 ——
  自动生成等于替人猜哪些接口能写，宁可让人指名道姓写那 3 条。分页、重试、限流也没做（对方接口自己管）；
  认证只支持四种静态方式，OAuth 那类要走「自定义连接器」手写命令。
- **只读数据库 v1 只有 SQL Server / Oracle 两档**（0.77.0）：MySQL / PostgreSQL / 达梦 / 人大金仓的预填表单没做，
  它们要接得走「自定义连接器」；表/视图白名单也没做（真正的底线是**只给这个账号 SELECT 权限**，
  只读闸 + 行数上限 + 超时只是额外几层）。真 Oracle 实例没验过；SQL Server 真库还缺一个只读 SQL 登录的实测
  （本机 2022 实例在跑，`sqlcmd -S localhost -E` 通，但没有现成 SQL 登录）。
  **Windows 集成认证不支持**（没用 SSPI）：SQL Server 只收 SQL 账号 + 口令。
- 其余厂商的预填表单（用友 / 畅捷通）也没做 —— 它们的接口一样能用 HTTP 连接器接，缺的只是「少填几个框」。
