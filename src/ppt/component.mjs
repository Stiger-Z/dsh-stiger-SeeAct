// 见行（SeeAct）· 组件「PPT 制作」的宿主半侧入口（2.14.0）。
//
// 为什么把两件事并进一个组件：用户看插件页时点名「把 PPT 技能和 PPT 审阅的技能合并成一个
// 组件 PPT 制作」。本来它们就是一条链 —— `/ppt` 技能做出来的 deck 才配得上「审阅 PPT」，
// 而审阅页（`make_review.py` 生成的 `review-surface.json`）也只有这个组件的路由打得开。
// 拆成「技能一直列着 + 审阅单独一行」只会让人以为关掉一个还剩一半。
//
// 开着：`/ppt` 技能在清单里，七条 `/review/*` 路由在位，输入框下方「审阅 PPT」可用；
// 关着：技能从清单里消失、路由不起、那颗按钮自己藏（客户端只认 404 `route-missing`）。
// 注意：**别在 `src\index.js` 里再挂 `registerReviewRoutes`**（会和这一行抢同一批 exact 路由）。
import { registerSkills, SKILL_COMPONENTS, COMPONENT_PROVIDERS } from '../skills.mjs';
import { registerReviewRoutes } from '../review/routes.mjs';

/** 组件名（插件页/日志用它区分是谁挂的；与 patch 的 `id` 同一个词）。 */
export const name = 'seeact-ppt';

/** 组件说明（插件页在没有 locale 时兜底用）。 */
export const description = 'PPT 制作：/ppt 技能（定内容 → 排 HTML → 编译 pptx → 改稿）+「审阅 PPT」（点着句子写改成什么，落 _review\\feedback.json）';

/** 技能服务就绪后才 apply（技能是这个组件的主要产出，没有它就没必要挂路由）。 */
export const inject = ['skills'];

/**
 * 挂上「/ppt 技能 + 审阅面七条路由」。
 *
 * 路由不做 `inject`：`registerReviewRoutes` 自己会 `ctx.inject(['webServer'], …)`（webServer 可能
 * 比插件 apply 晚就绪），这里再 inject 一层只会把启动顺序搞复杂。
 *
 * @param {object} ctx Cordis 上下文
 * @returns {Function} 注销函数（宿主卸载组件时调）
 */
export function apply(ctx) {
  const log = (text) => process.stderr.write(`[seeact-ppt] ${text}\n`);
  // `kb: false`：知识包（`kb-*`）自 2.15.0 归「知识包」那一行；这里不排掉的话，关掉知识包组件
  // 清单里 12 条仍在（由本行顶着），关了就白关。
  registerSkills(ctx, { only: SKILL_COMPONENTS.ppt, kb: false, provider: COMPONENT_PROVIDERS.ppt });
  const disposeRoutes = registerReviewRoutes(ctx, { log });
  return () => {
    if (typeof disposeRoutes === 'function') disposeRoutes();
  };
}
