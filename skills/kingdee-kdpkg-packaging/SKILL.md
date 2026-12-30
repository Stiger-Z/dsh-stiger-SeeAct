---
name: kingdee-kdpkg-packaging
description: 金蝶云星空 BOS 部署包（kdpkg）的生成、重建与验证 —— 把插件 DLL、菜单发布 SQL、90、SQL开发 下的存储过程附加进 BOS 导出的壳包，升版本、makecab 重打、独立抽验。命中「部署包 / kdpkg / 生成部署包 / 重新打包 / 附加菜单sql / 把 SQL 打进包 / 部署包缺存储过程 / 装上去没执行 SQL / 装完对象没建 / 程序集包与元数据包 / BOS 导出的包要加东西」时用它。查单据字段、客户端怎么点、BOS 里建对象不要用这个。
---

# kdpkg 打包（金蝶云星空 BOS 部署包）

BOS 设计器导出的包只是**壳**（元数据、页面、业务对象以它为准）；插件 DLL、菜单发布 SQL、`90、SQL开发` 下的存储过程要另外**附加**进去，再重打三层 CAB、升版本。两件事不做就白装：不升版本 → 装端判「已安装」拒装；SQL 不以 `GO` 结尾 → 尾批被整批丢弃、对象建不出来。

唯一入口：本技能目录的 `scripts\rebuild_kdpkg_attach.py`。动手前读 `PREP.md`；格式细节读 `references\kdpkg-format.md`，装端行为读 `references\install-runtime.md`，踩过的坑读 `references\traps.md`。

## 什么时候用

- 改了 SQL / 菜单 / 插件代码，要把它们并进部署包、重新出 `.kdpkg`。
- BOS 刚导出一个壳包，要把它变成能交给现场的安装包。
- 装完发现「过程没建」「对象缺一半」「SQL 没跑」，要判问题在哪一层。

不要用：查单据字段与报错（金蝶 MCP）、客户端怎么点（`kingdee-uia-annotate`）、BOS 里建对象改字段（`kingdee-bos-drive` / `kingdee-bos-bill-build`）。

## 零、动手前先过四问（详见 `PREP.md`）

一次问一个，别抛清单：

1. **版本**：壳版本末位 +1（脚本自动算）；跨大版本连包名一起改。
2. **SQL 范围**：默认全量镜像 `90、SQL开发`；脚本算出 新增／移除／内容变更，先 `--dry-run` 给人看。
3. **DLL 与元数据**：DLL 改过必须先用「部署插件.bat」装到 K3Cloud，脚本只认**实装那份**；有新增表单／报表／字段 → 手工重建处理不了，回 BOS 打包。
4. **重名 SQL**：同名文件散在多个子目录时脚本确定性取第一个并告警，取哪份要人定。

## 一、格式三句话（细节 → `references\kdpkg-format.md`）

1. **三层 CAB**：composite → 程序集包（AM，装 DLL）／元数据包（DM，装 SQL 与元数据清单）。
2. **内容寻址**：内容文件名 = 内容 SHA-1 大写十六进制，清单里 `HashCode=` 指它；内容变了就换文件名、换引用，否则发出去的还是旧内容。
3. **版本六处**：composite、AM、DM 各自的 `app.manifest` 与 `app.pkgdef` 六处都要改，漏一处就是半升版。

## 二、五条硬口径

1. **菜单唯一来源** = `01、部署包\00、作业成本_菜单发布Sql\menu.sql`。包内 `Sql\menu.sql` 是 BOS 导出的空文件，不可用。
2. **DLL 唯一来源** = `D:\Program Files (x86)\Kingdee\K3Cloud\WebSite\Bin\TAWI.ZYCB.BOS.Business.PlugIn.dll`（部署插件.bat 实装那份），**不以 CommonFile 里的为准**。
3. **每个 SQL 文件以 `GO` 结尾**：部署引擎按 `GO` 切批，末尾没 `GO` 的批（通常正是 `CREATE PROCEDURE`）整批丢弃；而 sqlcmd 手动跑不丢尾批 → 制造「手动全成功、部署缺对象」的假象。脚本 `ensure_go()` 写包时自动补，**源文件不用改**，哈希按补完的内容算。
4. **DM 的 SqlScript 声明 `SqlSyntaxType="SQLSERVER" Assertion="GO"`**（框架 6 个仍 `KSQL/Semicolon`）。标成 KSQL 会被翻译器逐句拆，`expect token` 报错、全失败零对象。
5. **元数据只认 BOS 壳**：`dym/dymx/wb/cv` 不要从旧包抄。手工重建只负责「DLL ＋ 菜单 ＋ SQL」这三样；`--metadata` 只能补单个 `.dym`。

## 三、主流程（每阶段一条命令）

1. **拿壳**：BOS 设计器导出 composite `.kdpkg`（空壳也行）。别用上一个版本当基底 —— 元数据会旧一版。
2. **dry-run 给人看计划**：
   ```powershell
   python "<SKILL_ROOT>\scripts\rebuild_kdpkg_attach.py" `
     --shell "<壳>.kdpkg" --dry-run
   ```
   看四行：版本 x→y、SQL 目标数（新增／移除）、菜单哈希、DLL 哈希变没变。对不上就先查，别往下走。
3. **真构建**：去掉 `--dry-run` 跑同一条命令。它做：展开壳 → 附加三样 → makecab（AM／DM／composite）→ 三包自验 → 交付到壳同目录 `安装包\`。
   - 换项目时用 `--sql-src --menu --dll --out --version` 覆盖，不必改脚本常量。
4. **独立抽验**（不信脚本自述）：`expand` 新包，逐项核 —— 版本 = 期望值、内容文件名 = 自身 SHA-1、清单引用全部可解、SQL 计数与菜单哈希与脚本报的一致。
5. **交付口径**：`安装包\` 下 `AM\`＋`DM\`＋主 `.kdpkg`＋伴随 `pdb.cab`／`xml.cab`；只增不覆盖旧版本，文件名带版本。

## 四、失败分流

| 现象 | 判据 | 动作 |
|---|---|---|
| 装完对象没建出来 | 展开包看 SQL 是否 `GO` 结尾 | `ensure_go` 已内置；核对是否被旧脚本绕过、跑 `check_new_pkg_go.py` |
| 日志全是 KSQL 翻译错（`expect token`／`TransUtil`） | DM `app.pkgdef` 里该条 `SqlSyntaxType` | 改回 `SQLSERVER`／`GO`，141 条一起改，别只改一条 |
| `VerifyEnd ... (RUN:Not Need)` | 该脚本内容没变、`VerRule="ByContent"` 判已应用 | 正常跳过；要强跑删 `T_SYS_PatchSQLScri` 对应 `FPatchName` |
| `End Execute DbScript ... (RESULT:False)` 但 UI 说成功 | 文件内多 `GO` 批，前几批成功后期失败 | 按日志找失败批；库里已有残留对象，先清再重跑 |
| `CREATE PROC` 报 207「列名 X 无效」 | 目标库缺列（生产库累积的列没进包） | 对比生产／目标库 `sys.columns`，回 BOS 补字段或随包前置补列 |
| 装端拒装 | 包版本 = 已装版本 | 升版本；确认六处都升了 |
| 半升版（composite 与 DM 版本不一致） | 脚本用精确字符串替换版本 | 旧脚本 bug；改 `[0-9.]+` 正则，用 attach 脚本 |

## 回执协议（写后对账）

本地生成/重建 `.kdpkg` 是**文件写**，用 `file` / `write` 留下产物即可，不算 BOS 业务写，别声明
`SEEACT-EFFECT`。只有把包**部署/安装到 BOS 与数据库**（或执行了包内 SQL）才是 `deploy` 写；
成功后由执行安装的 `run_python` / `shell` 另起一行：

```
SEEACT-EFFECT: {"op":"deploy","target":{"profile":"deploy","package":"<包名/包ID>","version":"x.y.z"}}
```

读回放到**另一次**调用，输出 `SEEACT-EVIDENCE`：

- 落库层：`patchsql`（安装日志逐条核对：`RUN:Not Need` 是已应用正常跳过，`RESULT:False` 才是真失败）、
  `objects`（目标库 `sys.procedures` / `sys.views` / `sys.functions` 查得到对象）、`dll`（程序集已安装且能被加载）。
- 生效层：`menu`（菜单已发布可见）、`cache`（缓存/应用池已刷新）、`visible`（客户端能打开菜单或单据）。

```
SEEACT-EVIDENCE: {"target":{"profile":"deploy","package":"<包名/包ID>","version":"x.y.z"},"status":"present","scope":["patchsql","objects","dll","menu","cache","visible"],"text":"SQL 各批均通过；133 个对象查到；客户端菜单可见"}
```

一个包内多条 `GO` 批只有部分成功时，标 `"status":"incomplete"`，并在 `text` 里写明完成/失败对象数，不能说整体已部署；
证据不全时不能说「已生效 / 已显示」。包文件解压自验只证明产物正确，不能替安装后的 `patchsql` / `objects` /
`menu` 作证。

## 五、硬禁

- 不为了「能装上」跳过版本号；不手工改交付出的 CAB。
- 不把 `98、现场手工交付件`（含 `YourDatabase`／`YourLoginName` 占位符）与 `99、本地回归测试` 打进包 —— 安装引擎会直接在目标库执行它们。
- 未确认「新增元数据对象」就手工重建：元数据面只认 BOS，别拿旧 `dym` 冒充新对象。
- 不在客户库上试装未抽验的包；交付前每步都要有人看过的 dry-run 计划。
- **授权口径**：以上写动作默认不做；用户在本会话里明确说「你来做」并说清对象之后，AI 自己动手，做完回读核对报结果 —— 不要只交清单让人自己点。授权只覆盖他说的那一步。

## 六、脚本与出处

- 本技能：`scripts\rebuild_kdpkg_attach.py`（附加重建，首选）、`PREP.md`（四问）、`references\`（格式／装端／陷阱）。
- 迁自 Claude Code 的 `kdpkg-packaging` 技能（本机在 `%USERPROFILE%\.claude\skills\kdpkg-packaging`，2026-12-07 移植）。旧流程脚本 `rebuild_kdpkg*.py` 与 `baselines*`（约 67 MB 展开包基底）**没搬**：那套只在「BOS 壳丢失、只剩旧 kdpkg」时用，需要时去原目录拷。
- 项目实证：作业成本解决方案 V1.1→V2.x，0.0.0.3 统一 `SQLSERVER/GO`、0.0.0.4 补 `GO` 结尾后 135 SQL → 133 对象全建成（121 过程 ＋ 7 视图 ＋ 2 函数）。
- 相关：`kingdee-bos-full`（插件怎么部署）、`kingdee-client-ops`（装完怎么验单据）。
