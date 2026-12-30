// 见行（SeeAct）· 组件「金蝶」的宿主半侧入口（2.15.0）。
//
// 只做一件事：把这四条金蝶技能注册进 DSH 清单。它们全是「把金蝶云星空点准/改对」的干活技能，
// 与「看屏幕点窗口」的能力捆在一起才成立；不碰金蝶的人一关，模型清单少 4 条、每轮少这几段说明。
//
// 关掉之后：`/kingdee-bos-bill-build`、`/kingdee-bos-drive`、`/kingdee-kdpkg-packaging`、
// `/kingdee-uia-annotate` 从清单里整块消失（`kingdee-manual` 归「操作手册」，不在这一行）。
// 数据读写走金蝶 MCP，与这一行无关 —— 关掉组件不会让 MCP 失效。
import { registerSkills, SKILL_COMPONENTS, COMPONENT_PROVIDERS } from '../skills.mjs';

/** 组件名（插件页/日志用它区分是谁挂的；与 patch 的 `id` 同一个词）。 */
export const name = 'seeact-kingdee';

/** 组件说明（插件页在没有 locale 时兜底用）。 */
export const description = '金蝶：BOS 建单（写 FKERNELXML 不开设计器）+ BOS 设计器驱动（字段/属性/验证）+ kdpkg 部署包打包 + 客户端点准（五步校准、三区各用各的手段）';

/** 技能服务就绪后才 apply。 */
export const inject = ['skills'];

/**
 * 注册本组技能。
 * @param {object} ctx Cordis 上下文
 * @returns {void}
 */
export function apply(ctx) {
  registerSkills(ctx, { only: SKILL_COMPONENTS.kingdee, kb: false, provider: COMPONENT_PROVIDERS.kingdee });
}
