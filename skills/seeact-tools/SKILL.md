---
name: seeact-tools
description: 触发：需要确认 SeeAct 的 see / act / browser / routine 精确动作名、参数名、必填项、枚举值或返回结构时读。正文只放指针，参数表由运行时工具定义生成，别凭记忆编参数。
---

# SeeAct 工具机械引用

准备调用 `see`、`act`、`browser`、`routine`，但记不准动作名、参数名、必填项或枚举值时，读这份机械引用：

`<SKILL_ROOT>\reference\tools.md`

- 该文件由 `node tools\gen-skill-reference.mjs` 从运行时工具定义生成，覆盖这 4 个 SeeAct 工具的动作、参数与返回结构。
- 判据、失败分流与推荐路线仍看各程序技能和 `docs\CONTRACT.md`；错误码不在生成范围。
- 改工具定义后运行 `node tools\gen-skill-reference.mjs`（在 `01、程序\` 下）；`skillref` 门用 `--check` 查漂移。
