# vendor — 随包发布的第三方运行时

这里放的是**运行时脚本**（不是 npm 依赖），本插件按 search order 找它：

1. 配置 `psPath`（用户指定）
2. `src/engine/vendor/scripts/windows-uia.ps1`
3. **`vendor/scripts/windows-uia.ps1`（这份）**
4. `require.resolve('dsh-computer-use-win/package.json')` 旁边的 `scripts/`
5. profile 的 `node_modules/dsh-computer-use-win/scripts/`

| 文件 | 来源 | 版本 | 许可 |
|---|---|---|---|
| `scripts/windows-uia.ps1` | 从 npm 包 `dsh-computer-use-win` 原样取出（`tar -xzf … package/scripts/windows-uia.ps1`） | **0.5.5**（作者 Yu-tao-Li） | MIT，文本见 `../third_party/dsh-computer-use-win-LICENSE.txt` |

为什么随包发布：0.5.x 时代 `act` 的前提是「另一个包必须装着」，对手动安装/发给别人都不友好
（2026-11-09 本机就因为那个包被卸掉，`act` 直接 `ENGINE_DOWN`）。现在自带了，用户只需装本插件。

**怎么升级**：换掉 `scripts/windows-uia.ps1`（保持 UTF-8 with BOM），同步更新上表的版本号，
再跑 `node tools/test-engine.mjs` + `node tools/test-fixes.mjs` + `node tools/test-esc.mjs`。
升级前先比一下新版是不是引用了同包里的别的脚本（如 `windows-takeover.ps1`）—— 引用了就把那个也一起取来。
