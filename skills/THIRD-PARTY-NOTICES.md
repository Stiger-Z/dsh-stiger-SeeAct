# 随包技能的第三方来源与许可

`skills\` 下有 40 个技能目录：27 个取自 mattpocock/skills（MIT，见下，另由工作区根 `skills\` 对外导出）；
其余 13 个为本项目原创、改编或按许可随包的第三方技能；其中 `modern-web-guidance` 取自 npm 包（Apache-2.0，见文末「modern-web-guidance」一节）。
`ppt` 里另带两份第三方文案技能的上游原文（human-writing、Humanizer-zh，都是 MIT，见下文「ppt」一节）——
它们只用于 PPT 的标题/要点/讲稿，不单独成一个技能。

## impact-check（本项目原创）

2026-11-20 按 pstack（Lauren Tan）里 `blast-radius` 的**思路**（先找出「它为什么安全」的那一个事实，再用真跑一遍证明，
不交一份读起来对的报告）用中文重写，面向桌面 / ERP 场景，**未抄原文**；pstack 的技能正文与脚本本身没有随包分发。

## mattpocock/skills（MIT）

| 项 | 内容 |
| --- | --- |
| 上游 | <https://github.com/mattpocock/skills> —— “Skills for Real Engineers” |
| 版权 | Copyright (c) 2026 Matt Pocock |
| 许可 | MIT（上游仓库 `LICENSE`，SPDX: `MIT`） |
| 取自 | 本机 `~/.agents/skills` 的副本（与 `~/.dsh/skills` 逐字相同），2026-11-18 收进本包；上游 commit 未记录（收包时 GitHub 不通） |
| 改动 | 未改动正文。2026-11-20（0.87.1）删了 `wizard`；0.87.2 又恢复它，并恢复 `handoff` / `ask-matt`、补齐 10 个编码技能（`to-spec` / `to-tickets` / `implement` / `implement-spec` / `code-review` / `research` / `triage` / `wayfinder` / `setup-matt-pocock-skills` / `improve-codebase-architecture`），因为用户写代码要用；金蝶两技能加了 `user-invocable: false`（`/` 菜单不列，模型自己调）。 |

收进来的 27 个：`ask-matt`、`code-review`、`codebase-design`、`diagnosing-bugs`、`domain-modeling`、
`grill-me`、`grill-with-docs`、`grilling`、`handoff`、`implement`、`implement-spec`、
`improve-codebase-architecture`、`pr`、`prototype`、`research`、`retro`、`setup-matt-pocock-skills`、
`tdd`、`teach`、`to-questionnaire`、`to-spec`、`to-tickets`、`triage`、`wait-what`、`wayfinder`、
`wizard`、`writing-for-agents`。

按 MIT 的要求，下面附完整许可原文；随包分发时这份文件必须跟着走：

```text
MIT License

Copyright (c) 2026 Matt Pocock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 金蝶两个技能（本项目原创）

`kingdee-bos-drive`、`kingdee-uia-annotate` 是本项目自己写的，随包分发不涉及第三方许可。

## ppt · 文案上游两份（都是 MIT，原文随包）

`/ppt` 的 §2「文字关」不是原创：判据来自下面两份，上游原文整份放在 `skills\ppt\references\`，
连检查脚本一起随包。**它们不单独成技能**，只服务 PPT 的标题 / 要点 / 讲稿。

### ① 活人感写作 human-writing（MIT）

| 项 | 内容 |
| --- | --- |
| 上游 | <https://github.com/KKKKhazix/human-writing>（v1.2.0，作者 KKKKhazix） |
| 版权 | Copyright (c) 2026 Human Writing Skill contributors |
| 许可 | MIT（`skills\ppt\references\LICENSE-human-writing.txt` 是上游原文） |
| 随包的文件 | `references\human-writing.md`（SKILL.md 全文）、`human-writing-lite.md`（蒸馏版）、`human-writing-revision.md`（改稿分级）、`human-writing-formats.md`（口播/演讲/短内容）、`scripts\check_prose.py`（检查器，一行没改） |
| 未随包 | `reality.md`、`fiction.md`、`forum-prose.md`（小说、论坛长帖，与 PPT 无关）、`tests\`、`agents\openai.yaml` |
| 改动 | 正文**未改**，只在文件头加三行注释（来源 / 许可 / 这是上游原文）。 |

### ② Humanizer-zh（MIT）

| 项 | 内容 |
| --- | --- |
| 上游 | <https://github.com/op7418/Humanizer-zh> —— 归藏（op7418）的中文版，源自 blader/humanizer + PR 39 |
| 版权 | Copyright (c) 2026 歸藏 |
| 许可 | MIT（`skills\ppt\references\LICENSE-humanizer-zh.txt` 是上游原文） |
| 取自 | 本机 `dsh-guizang-design` 0.1.4 的 `skills\humanizer-zh`（manifest 记 commit `f4518a8`） |
| 随包的文件 | `references\humanizer-zh.md`（SKILL.md 全文：31 类症状对照表） |
| 改动 | **未改**，只在文件头加三行注释。它正文里提到的 `references\`、`scripts\` 是上游自己仓库里的，本包没有；要那几份请回上游。 |

按 MIT 要求：署名 + 附许可原文 + 保留版权声明，两处都做到了。


## ppt · 设计规则（借鉴归藏设计，未抄原文）

`skills\ppt` 的「单一锚点色 / 标题与正文 2:1 / 直角无阴影 / 0.75pt 细线 / 网格留白 / 数据页只放一个数」
这组规则，思路取自**归藏设计**（`dsh-guizang-design` 里的 `guizang-ppt-skill`）的公开设计原则。
它是 **AGPL-3.0**：正文、`assets\template*.html`、`references\*`、`scripts\validate-*.mjs` **一个字都没有随包复制**，
本项目的 `SKILL.md` 正文、四套主题 token、八个版式的 python-pptx 实现全部自己写。
理由有两条，都是硬的：① AGPL-3.0 与见行的商业授权分发不兼容；② 归藏的产物是单文件 HTML deck，
见行的交付是 .pptx，模板本身也用不上。

想要归藏那种杂志风 / 瑞士风网页 deck，在 DSH 侧装 `dsh-guizang-design` 用 `/guizang-ppt-skill`，
不要指望见行的 `/ppt` 出网页 deck —— 两条产线，别混。

## modern-web-guidance（Apache-2.0）

2026-12-07 收进本包。它是「写前端前先查现代 Web 规范」的检索技能，**离线自带数据**：CLI 与 `guides\` / `gen\` 全在技能目录里，
用随包的 `vendor\node\node.exe` 就能跑，不联网、不走 npx（DSH 侧用 `~\.dsh\skills\modern-web-guidance\` 那份）。

| 项 | 内容 |
| --- | --- |
| 上游 | <https://github.com/GoogleChrome/modern-web-guidance> —— 包名 `modern-web-guidance` v1.0.3（2026-11-26 版数据） |
| 版权 | Copyright 2025 Google LLC |
| 许可 | Apache-2.0（技能目录里的 `LICENSE` 是上游原文） |
| 随包的文件 | `SKILL.md`（命令段改成本地 node，正文其余未改）、`modern-web.mjs`、`search.mjs`、`skill-version.txt`、`package.json`、`guides\`（214 份 md）、`gen\`（7 个文件：guides.json + 语义检索模型 query-words.* / guide-chunks.*） |
| 未随包 | `legacy-scan.mjs`（5.1 MB，旧代码扫描；要用走完整 npm 包）、`README.md`（113 KB）、`assets\`、`policies\`、各 IDE 插件清单 |
| 改动 | 只改 `SKILL.md` 的命令段（`npx …` → `node "<技能目录>\modern-web.mjs"`）与删除 legacy-scan 流程；CLI 与数据未改。`THIRD_PARTY_NOTICES` 是上游包的第三方归属清单原文。 |
