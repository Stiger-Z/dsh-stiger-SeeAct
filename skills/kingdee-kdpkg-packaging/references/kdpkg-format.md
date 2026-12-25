# kdpkg 三层格式

## 1. 结构

```
<包名>.<版本>.kdpkg              ← composite（CAB）
  app.manifest                   ← composite 清单：Package Version、两个子包的 ResourceItem
  app.pkgdef                     ← composite 包定义：版本、包含哪些子包
  <SHA1>                         ← 程序集包.<版本>.kdpkg  的内容文件（内容寻址，文件名就是它自己的 SHA-1）
  <SHA1>                         ← 元数据包.<版本>.kdpkg  的内容文件

  程序集包（AM, Assembly）         ← 展开后：
    app.manifest                 ← ResourceItem FilePath="BIN\XXX.dll"  HashCode=<SHA1>
    app.pkgdef                   ← KDComponent: ComponentPath="..\CommonFile\XXX.dll" OutputPath="BIN"
    <SHA1>                       ← DLL 本体

  元数据包（DM, DataModel）
    app.manifest                 ← ConsoleMenuScript / StartScript / DependentDataScript / BusinessObjectCollection
    app.pkgdef                   ← SqlScript / Scripts / SystemParameter / BusinessObjects
    <SHA1> × N                   ← SQL、dym、dymx、cv、wb 等全部内容文件
```

要点：**文件名 = 内容 SHA-1（大写十六进制）**。改内容 → 新文件名新增，旧文件成孤儿必须删掉；清单里的 `HashCode` 必须跟着换，否则发出去的是旧内容（实测 22 个文件踩过）。

## 2. SQL 的两个容器

| 容器 | 在包里的位置 | 代表什么 |
|---|---|---|
| `ConsoleMenuScript`（框架 KSQL，`Sql\` 目录） | DM `app.manifest` | 菜单、子系统、权限、模板语言、报表目录 —— 新装环境建菜单用 |
| `StartScript`（CommonFile） | DM `app.manifest` | 存储过程、视图、函数、初始化数据 |
| `DependentDataScript` → `Scripts` → `SqlScript` | DM `app.pkgdef` | 上面的 StartScript 对应的**执行声明**（`SqlSyntaxType` / `Assertion` / `VerRule`） |
| `SqlScript ComponentPath="..\CommonFile\<文件名>"` | DM `app.pkgdef` | 每个 SQL 一条 |

**两处要一致**：`app.manifest` 的 StartScript 名称集 = `app.pkgdef` 里 SqlScript 的 `ComponentPath` 名称集。改了 SQL 集合，两边都要动。

## 3. 版本六处

| 包 | 文件 | 位置 |
|---|---|---|
| composite | `app.manifest` | `<Package ... Version="x.y.z.n">` |
| composite | `app.pkgdef` | `<Version>x.y.z.n</Version>` |
| AM | `app.manifest` | `<Package ... Version=...>` |
| AM | `app.pkgdef` | `<Version>...</Version>` |
| DM | `app.manifest` | `<Package ... Version=...>` |
| DM | `app.pkgdef` | `<Version>...</Version>` |

另外 composite 里两个子包的 `FilePath` 文件名带版本（`程序集包.<版本>.kdpkg`），也要一起改。

**历史 bug**：旧脚本用 `V_OLD` 精确字符串替换，基底是静态 `0.0.0.1` 时只有第一次生效，之后静默失败 → composite 与 DM 版本不一致（半升版）。现在统一用 `[0-9.]+` 正则，脚本自持、不依赖基底版本。

## 4. 内容寻址与哈希自洽

- 每个内容文件写进包后，用**补完 `GO` 之后**的内容算 SHA-1（不是源文件的哈希）—— 所以拿源文件哈希对不上是正常的，要按包内内容算。
- 自验三条：① 每个内容文件名的 SHA-1 == 文件名；② 清单里每个 `HashCode` 都能在包里找到同名文件；③ 包内每个内容文件都被清单引用（否则是孤儿）。
- `_dry-run` 报 SQL 计数与菜单哈希，真跑完再核一遍同样的数字，对不上就是 `--sql-src`／`--menu` 指错了。

## 5. 两个包层的元数据差异

- **BOS 打包产物 ≠ 手工重建产物**：BOS 在 DM `app.pkgdef` 上会加 `Version` / `ExclusivePackages` / `Issues` / `Links` / `PreInstallMsg` / `AfterInstallMsg`，并把 BusinessObjects 标 `Status="Updated"`。
- 所以**必须拿 BOS 打包后的 `app.pkgdef` 当基底**，不能用 `DataModel\meta.pkgdef`（那份是设计器侧的，缺执行声明）。

## 6. makecab / expand

```text
makecab /f <ddf>            # DDF: .Set CompressionType=MSZIP / CompressionMemory=21 / DiskDirectoryTemplate=<out>
expand <cab> -F:* <dir>     # 展开整包
```

- DDF 必须 **ASCII 写**，条目标名全 ASCII（哈希 + `app.manifest` / `app.pkgdef`），中文最终名在交付时改。
- 条目行格式：`"<绝对源路径>" "<包内名>"`。
