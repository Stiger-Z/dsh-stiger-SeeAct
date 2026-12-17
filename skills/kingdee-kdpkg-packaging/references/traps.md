# 环境与工具陷阱

## 1. Git Bash / MSYS 路径转换

`makecab /f file` 会被 MSYS 把 `/f` 转成 `F:/` 而报错。

**对策**：不要从 bash 直接调 `makecab`，用 Python `subprocess.run([MAKECAB, "/f", ddf], ...)`，绕过路径转换。`rebuild_kdpkg_attach.py` 已经这么写。

## 2. `expand` 被 GNU coreutils 抢占

Git Bash 里的 `expand` 是「制表符展开器」，不是 CAB 工具。

**对策**：用全路径 `C:\Windows\System32\expand.exe`（脚本常量 `EXPAND` 已是全路径）。

## 3. 控制台编码

`makecab` / `expand` 输出按 GBK 编码，`text=True` 不指定编码会 `UnicodeDecodeError`。

**对策**：`subprocess.run(..., text=True, encoding="utf-8", errors="replace")`，并且脚本开头 `sys.stdout.reconfigure(encoding="utf-8", errors="replace")`。

## 4. DDF 必须 ASCII

`makecab` 的 DDF 用 `encoding="ascii"` 写，条目标名全 ASCII（SHA-1 + `app.manifest` / `app.pkgdef`）。中文名只能在交付 rename 时出现。

## 5. 双重 BOM

文件被重复保存会出现 `EF BB BF EF BB BF`，破坏 SQL 解析。检查：`head -c 6 file | xxd` 是否两个 BOM 前缀。写 XML/SQL 统一 `utf-8-sig`（单 BOM）。

## 6. 别用 heredoc 内联复杂 Python

bash heredoc 里的引号/反斜杠转义会悄悄坏掉。

**对策**：复杂脚本写成文件再 `python file.py`（本技能的脚本都是文件）。

## 7. 哪些 SQL 不能进包

`90、SQL开发` 下有两类目录**必须剪掉**：

- `98、现场手工交付件` —— 含 `YourDatabase` / `YourLoginName` 占位符，要在客户现场替换后**手工执行**。进包会被安装引擎跑到目标库上（`USE [YourDatabase]` 失败后连接留在目标库 ⇒ 就地建表/建登录）。
- `99、本地回归测试` —— 测试脚本，同理。

脚本的 `build_target_set()` 已按 `startswith(("98、", "99、"))` 剪枝；换项目时确认新项目是否也这样分层。

## 8. 重名文件

同一文件名出现在多个子目录（如 `存储过程-TOPPLAN` 在 `02、SQL报表` 与 `05、` 下都有）：

- 脚本确定性取第一个并告警，**取哪份要人定**。
- 已知约定：`存储过程-TOPPLAN*` 用 `02、SQL报表` 那份。
- 别让「取第一个」变成随机 —— 不同机器 `os.walk` 顺序不同会导致两次打包内容不一样。

## 9. 旧脚本与基底没随技能搬

原 Claude Code 技能 `%USERPROFILE%\.claude\skills\kdpkg-packaging` 里还有：

- `rebuild_kdpkg.py` / `_v11.py` / `_v20.py`：旧流程（纯 SQL+版本；V1.1 合并），头部常量 `V_OLD`/`V_NEW`/`PKGROOT`/`SQLDEV` 要手改。
- `baselines\` / `baselines_v11\` / `baselines_v20\`：三套**已展开的包基底**（共约 67 MB），旧脚本靠它们做差异。
- `build\`（2.19 GB）：构建中间产物，绝对不能随技能搬。

**判断**：新活一律用 `rebuild_kdpkg_attach.py`（基底 = BOS 刚导出的壳，不需要 baselines）。只有在「BOS 壳丢了、手里只剩旧 kdpkg」时才回去拷旧脚本 + baselines，并先把 `V_OLD` 改成旧包版本。

## 10. 源目录 `CommonFile\` 别擅自动

手工重建只改**打包产物**；`01、部署包\...\CommonFile\` 里的 SQL 并没有跟着镜像。将来若走 BOS 重新打包，需要先同步 CommonFile（删旧的、加新的）。

**未获用户同意不要动源目录** —— 那是另一件事。

## 11. 版本替换必须用正则

见 `kdpkg-format.md` §3：精确字符串 `replace(V_OLD, V_NEW)` 在基底版本 ≠ V_OLD 时静默失败，产物半升版。症状是「composite 与 DM 版本不一致」，先查这几处有没有被改回精确匹配。
