// 见行（SeeAct）· 组件「开发方法论」的宿主半侧入口（2.16.0，第三刀）。
//
// 只做一件事：把这一套「写代码 / 做需求」的通用工作流技能注册进 DSH 清单。它们与「看屏幕点窗口」
// 没有关系 —— 需求拆解（`to-spec` → `to-tickets` → `implement`）、TDD、诊断、评审、PR、回顾、
// handoff 全在这里。不写代码的机器（客户现场只录单 / 只写手册）一关，模型清单少 25 条，
// 每轮也少这几段说明。
//
// 关掉之后：这 25 条从清单里整块消失；主行剩下的 7 条（`gui-learn-loop` / `impact-check` /
// `modern-web-guidance` / `ui-design` / `web-annotate` / `wizard` / `writing-for-agents`）不受影响 ——
// 见行的本机作业、改界面、写技能这些活照旧。
//
// 其中 16 条本来就是 `disable-model-invocation: true`（只进 `/` 菜单、不进模型清单），所以关掉这一行
// 真正省下的是那 9 条：`code-review` `codebase-design` `diagnosing-bugs` `domain-modeling` `grilling`
// `pr` `prototype` `research` `tdd`。
import { registerSkills, SKILL_COMPONENTS, COMPONENT_PROVIDERS } from '../skills.mjs';

/** 组件名（插件页/日志用它区分是谁挂的；与 patch 的 `id` 同一个词）。 */
export const name = 'seeact-dev';

/** 组件说明（插件页在没有 locale 时兜底用）。 */
export const description = '开发方法论：需求拆解（to-spec → to-tickets → implement）、TDD、诊断、代码评审、PR、回顾、handoff 那一套通用工作流；不做这些的机器可以关掉';

/** 技能服务就绪后才 apply。 */
export const inject = ['skills'];

/**
 * 注册本组技能。
 * @param {object} ctx Cordis 上下文
 * @returns {void}
 */
export function apply(ctx) {
  // `kb: false`：知识包归「知识包」那一行，这一行不顺手列 `kb-*`（2.15.0 真机踩过的坑）。
  registerSkills(ctx, { only: SKILL_COMPONENTS.dev, kb: false, provider: COMPONENT_PROVIDERS.dev });
}
