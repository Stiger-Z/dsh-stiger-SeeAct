# 装端行为与部署验证

包能不能装、装完对象建没建，由**安装引擎的切批与跳过规则**决定，不是由「手动执行全成功」决定。这页是实测口径（作业成本解决方案 0.0.0.2 → 0.0.0.4，2026-08）。

## 1. 版本

- 包版本 ≤ 已装版本 → 装端判「已安装」拒装。升版本是最低要求，六处都要升（见 `kdpkg-format.md` §3）。
- 0.0.0.1 → 0.0.0.2 已验证可重装。

## 2. `T_SYS_PatchSQLScri`

记录**已执行过的补丁 SQL**（`FPatchName` = 文件名）。

- 内容变了的文件靠 `VerRule="ByContent"` 自动重跑。
- **内容没变的框架脚本会被跳过**，日志写 `VerifyEnd ... (RUN:Not Need)` —— 这是正常跳过，不代表失败；但它也意味着「对象没建出来」时不会自动补跑。
- 强制重跑：`delete from T_SYS_PatchSQLScri where FPatchName='<文件名>'`，然后重新装。

## 3. 每个 SQL 必须以 `GO` 结尾（0.0.0.4 修复）

- 部署引擎按 `GO` 切批；**最后一批没有 `GO` 会被整批丢弃** —— 恰好通常就是 `CREATE PROCEDURE`，于是对象不创建。
- sqlcmd 不丢尾批 → 手动批量执行全成功，制造「引擎与手动不一致」的假象。
- 实测：0.0.0.3 的 135 个 SQL 里 35 个缺 `GO` 结尾 → 只建成 92/133 对象（35 个过程全缺）。
- 修复：写包时对每个 SQL 内容自动补 `\r\nGO\r\n`（已有 `GO` 的不动），**源文件零改动**，哈希按补完的内容算。
- 0.0.0.4 复验：135 SQL → 133 对象全建成（121 过程 + 7 视图 + 2 函数），0 缺失。
- 口诀：**缺的 100% 无 `GO` 结尾，建成的 100% 有 `GO` 结尾，零反例。**
- 排查脚本：展开交付包核对每个 SQL 尾部（项目里有 `build\check_new_pkg_go.py`）。

## 4. `SqlSyntaxType` 声明

| 内容形态 | 正确声明 | 理由 |
|---|---|---|
| 含 `CREATE PROCEDURE` + `GO` 分隔 | `SqlSyntaxType="SQLSERVER" Assertion="GO"` | 金蝶官方基底包就是这么标（如 `K3Cloud9.0_RI_InstallPrc_SqlServer.sql`：8 个 GO、0 分号、4 个过程） |
| 纯数据脚本（无 GO、用分号） | `SqlSyntaxType="KSQL" Assertion="Semicolon"` | 翻译器按 KSQL 拆句执行 |

标错成 `KSQL` 的后果：翻译器把 SQL Server 原生语法当 KSQL 拆，日志全是 `expect token <,> current token is <EOF>` + `TransUtil` 堆栈，**141 条全失败、0 对象**。作业成本 0.0.3 才统一改过来。

## 5. 三种日志现象怎么分（重要）

| 日志 | 含义 | 动作 |
|---|---|---|
| 全是 KSQL 翻译错（`expect token` / `TransUtil`） | 声明标成了 KSQL | 改 `SQLSERVER`/`GO`；这是包的问题，不是库的问题 |
| `VerifyEnd ... (RUN:Not Need)` | `VerRule="ByContent"` 判「已应用」，跳过 | 正常；要强跑删 `T_SYS_PatchSQLScri` 那条 |
| `End Execute DbScript [file] ... (RESULT:False)` | **真执行且失败** | 按日志找失败批；多 `GO` 批时会部分成功 → 库里已残留对象，先清再重跑 |
| UI 说「成功」但对象缺 | 多批脚本前几批成功、尾部失败 | 别信 UI；查对象数与 `sys.objects` |

## 6. 目标库完整性（0.0.0.3 实测，2026-08-20）

**批量执行全成功 ≠ 部署到新环境能成功。**

生产库 `ActivityCost` 上 135 个 SQL 全成功；同样 SQL 部署到测试库（`ActivityCost_New`）只建成 28 过程 + 3 视图。根因：SQL 引用了**生产库累积的列**，而目标库没有这些列：

- `T_BD_MATERIAL.FYSWL` / `F_MIS_PRODUCT` / `F_MIS_PRODUCT_GROUP`
- `T_STK_MISDELIVERYENTRY.FCBZX`
- 28+ 张 TAWI 表上的 `F_TAWI_YFXM` / `F_TAWI_HZSTEP` / `F_TAWI_ISZYCBHS` / `F_TAWI_ZJLY` 等（共 16 个在测试库完全缺失）

`CREATE PROC` 报 207「列名 X 无效」。这些列**不在本包元数据里**（0.0.2/0.0.3 部署后也没有）。

**部署到全新环境前必须确认**：SQL 引用的所有列都在包元数据里（回 BOS 补字段）或随包前置补列。快速排查：对比生产库与目标库 `sys.columns` 差异，锁定「仅生产有」的列。

## 7. 日常执行通道

- **可靠的日常执行通道**是 `90、SQL开发\批量执行文件夹下SQL.bat`（sqlcmd 直连 `ActivityCost` 库，带 `-b` 出错即停 + 日志）。
- 存储过程必须跑在 `ActivityCost`，不跑分库。
- 但记住：**它成功不代表部署包能成功**（见 §3、§6）。

## 8. 部署后的回读清单

1. `select count(*) from T_SYS_PatchSQLScri where FPatchName like 'Proc_%'` —— 有记录。
2. 目标库对象数对得上基线（作业成本：133 = 121 过程 + 7 视图 + 2 函数）。
3. 抽查 3 个过程的 `modify_date` 是本次时间。
4. 客户端进对应菜单，单据能打开、插件按钮能点（插件 DLL 是否真的装进了 `WebSite\Bin`）。
