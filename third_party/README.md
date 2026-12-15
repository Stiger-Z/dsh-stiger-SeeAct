# 第三方来源

本插件自己写的是工具层与封装；真正的「眼睛」和「手」来自两个已发布的包，按各自许可复用。

| 来源 | 版本 | 许可 | 本插件怎么用 | 许可文本 |
|---|---|---|---|---|
| `dsh-see-now`（作者 SAOS-3624） | 0.2.0 | Apache-2.0 | **源码 vendor 进 `src/see/vendor/`**（采集、差分、拼图、PNG、坐标反算），改写集中在 `src/see/see.mjs`；`vendor/PATCHES.md` 记录改了什么 | `dsh-see-now-LICENSE.txt` |
| `dsh-computer-use-win`（作者 Yu-tao-Li） | 0.5.5 | MIT | **0.6.0 起随包发布**：`scripts/windows-uia.ps1` 放在 `vendor/scripts/`（原文件未改），运行时按 search order 解析；`psPath` 可改指别处 | `dsh-computer-use-win-LICENSE.txt` |

两点注意：

1. vendored 的是 Apache-2.0 代码，**保留版权与许可声明**是本目录存在的目的；上游升级后重放改动见 `src/see/vendor/PATCHES.md`。
2. `windows-uia.ps1` 现在随包发布（MIT，保留 `vendor/scripts/` 原样 + 本目录许可文本）。上游升级时替换该文件即可，
   来源与版本记在 `vendor/README.md`；找不到它时 `act` 的 `status`/`find` 仍会返回 `ENGINE_DOWN` 并提示配置 `psPath`。
