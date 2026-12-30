# vendor\sql-drivers —— 只读数据库驱动（SQL Server / Oracle）

「系统集成 · 只读数据库」（0.77.0）的驱动就这一个文件：

| 路径 | 大小 | 是什么 |
| --- | --- | --- |
| `drivers.cjs` | 4.25 MB（4 452 910 B） | `tedious`（SQL Server，纯 JS）+ `oracledb` thin 模式（Oracle，纯 JS）打成一个 CJS bundle，`module.exports = { tedious, oracledb }` |
| `LICENSES\` | 0.3 MB | 真正进 bundle 的 57 个 npm 包的许可全文 + `THIRD-PARTY-NOTICES.md` |

`sha256`（2026-12-03 重建，连打两次一致）：

```
0c0ab37ff7218fbda3afed5bb5c187901af150d189de30174d77ae769578de00
```

> 2026-12-03 为什么重建：这个文件**不进 git**，2.6.6 打包时发现它没了（`build-sealed` 第 3 步直接红）。
> 驱动版本没变（`tedious` 20.3.9 / `oracledb` 26.0.0），但 esbuild 用的是构建工具链里那份 **0.28.2**，
> 与 11-18 生成时那份不同 —— 所以大小 +2 666 B、`sha256` 变了，功能一致（脚本自己 `require` 过：
> `tedious.Connection` / `oracledb.getConnection` 都在、`thin === true`），`test-connector-sql` 134/134。
> **`sha256` 只证明「同一套 toolchain 打两次一致」，跨 toolchain 不比它**；要逐字复现就固定 esbuild 版本。

## 为什么要打成一个文件

1. **单 exe 要能带得走**：`src\mcp\sql.mjs` 用**字面量相对路径**动态 import 它
   （`import('../../vendor/sql-drivers/drivers.cjs')`），esbuild 打 SEA 时会整份并进 exe ——
   客户机器上**不装 ODBC、不装 SQL Server 客户端、不装 Oracle Instant Client** 也能连。
2. **源码 / 插件跑法也不要 `node_modules`**：仓库没有 `dependencies`（见 `package.json`），
   克隆下来能直接跑，不必先 `npm i` 4 MB 的驱动树。
3. **只读那件事不靠驱动**：驱动只负责连；「只许单条 SELECT/WITH、行数上限、超时」全在 `src\mcp\sql.mjs`。

`drivers.cjs` **不进 git**（`.gitignore` 里那一行），与 `vendor\ffmpeg\ffmpeg.exe`、
`vendor\paddle-ocr\models\` 同一条口径：生成件留在包内、分发版带它，仓库不背历史。
`README.md` 和 `LICENSES\` **要进 git** —— 分发的许可义务靠它们。

## 版本与来源

| 包 | 版本 | 用途 | 许可 |
| --- | --- | --- | --- |
| `tedious` | 20.3.9 | 纯 JS 的 TDS 客户端，连 SQL Server | MIT |
| `oracledb`（node-oracledb） | 26.0.0，**thin 模式** | 纯 JS 的 Oracle 客户端，不用 Instant Client | UPL-1.0 或 Apache-2.0（双许可；本包按 Apache-2.0 分发） |

两个包都从 npm 装（`npm i tedious oracledb esbuild`），**没有本仓补丁**。
`build-sealed.mjs` 打包前会检查这个文件在不在，缺了直接失败并打印重建命令 ——
「打出来的 exe 缺驱动、到客户机器上才报错」是 0.77.0 起要避免的坑。

## 重建（新机器 / 换驱动版本）

```powershell
# 1) 一个临时目录，装依赖（esbuild 只用来打包，不进产物）
mkdir %TEMP%\seeact-sql-drivers
cd %TEMP%\seeact-sql-drivers
npm i tedious oracledb esbuild

# 2) 打 bundle（默认输出 vendor\sql-drivers\drivers.cjs），顺手重收许可
cd <本仓>
node tools\build-sql-drivers.mjs --from %TEMP%\seeact-sql-drivers --licenses vendor\sql-drivers\LICENSES

# 3) 台架（不连真库）：只读闸 / 结果表 / 三个工具的协议帧 / 投影
node tools\test-connector-sql.mjs
```

工具会：找 esbuild（`--from` → `--toolchain` → 仓库）→ 生成入口 → esbuild 打包（带 metafile）→
**自己再 `require` 一遍产物**，确认 `tedious.Connection` 与 `oracledb.getConnection` 都在、`oracledb.thin === true` →
打印大小与 sha256。许可收集按 metafile 的输入路径认包，只收**真进 bundle 的**，不把整个 node_modules 抄一遍。

`--toolchain <目录>` 用于 esbuild 不在 `--from` 里的情况（例如借 `00、DSH助手\temp\seact-build` 的构建工具链）。

## 验收口径（改完驱动必须做）

1. `node tools\test-connector-sql.mjs` —— **134/134**（纯函数 + 假驱动 + 界面静态检查）。
2. 对真库各连一次（`seeact erp test --code <编码>`）：SQL Server 回版本号、Oracle 回版本号；
   再跑一条 `SELECT 1` 与一条真报表 SQL，确认行列与中文都对。
3. `node tools\build-sealed.mjs` 打一次封条包，跑一遍 `SeeAct.exe erp test`，确认 exe 里带着驱动
   （不走 `node_modules` 也能连）。
4. 重建后 sha256 应与上表一致（同版本、同 Node 22）；不一致先查驱动版本是不是被 `npm i` 升了。

## 许可

- **tedious**：MIT（Microsoft）→ `LICENSES\tedious@20.3.9-LICENSE`。
- **node-oracledb**：UPL-1.0 / Apache-2.0 双许可，本包按 Apache-2.0 分发 →
  `LICENSES\oracledb@26.0.0-LICENSE.txt`；Oracle 的 UPL 全文见上游仓库的 `LICENSE.txt` 第二段。
- **其它 55 个包**（`@azure/*`、`jsonwebtoken`、`iconv-lite` 等，都是上面两个包的依赖）：
  逐个包一份全文，清单见 `LICENSES\THIRD-PARTY-NOTICES.md`。
- 这些许可全文**必须跟着分发包走**（`build-sealed.mjs` 会把 `vendor\` 整份拷进去；
  独立版仓打包同样要带上 `LICENSES\`）。
