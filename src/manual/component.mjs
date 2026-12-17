// 见行（SeeAct）· 组件「操作手册」的宿主半侧入口（2.14.0）。
//
// 只做一件事：把这组技能注册进 DSH 清单，其余什么都不挂 —— 手册的活全靠技能里的流程与脚本，
// 不需要宿主路由。单独成组件是为了「不用手册的人可以关掉」：关掉后 `/kingdee-manual` 与
// `/manual-shot` 从模型清单里整块消失，也省掉每轮那两段说明。
//
// 两个技能归一组：`kingdee-manual` 写章节正文（一章一流程、一步一图、交稿前三支脚本全量审），
// `manual-shot` 出图（整窗截图 → 按墨迹量框 → 红框角标 + 白底说明块 → 三档机检）。技能里互相点名，
// 拆开会出现「只写步骤没图」的半套。
import { registerSkills, SKILL_COMPONENTS, COMPONENT_PROVIDERS } from '../skills.mjs';

/** 组件名（插件页/日志用它区分是谁挂的；与 patch 的 `id` 同一个词）。 */
export const name = 'seeact-manual';

/** 组件说明（插件页在没有 locale 时兜底用）。 */
export const description = '操作手册：kingdee-manual 写章节正文（一章一流程、一步一图、交稿前全量审）+ manual-shot 出配图（整窗截图 → 红框角标 → 白底说明块 → 三档机检）';

/** 技能服务就绪后才 apply。 */
export const inject = ['skills'];

/**
 * 注册本组技能。
 * @param {object} ctx Cordis 上下文
 * @returns {void}
 */
export function apply(ctx) {
  // `kb: false`：知识包（`kb-*`）自 2.15.0 归「知识包」那一行。不排掉的话这一行会顺手列上 12 条
  // 伪技能，关掉知识包组件就白关了（2.15.0 真机 toggle 就是这么发现的）。
  registerSkills(ctx, { only: SKILL_COMPONENTS.manual, kb: false, provider: COMPONENT_PROVIDERS.manual });
}
