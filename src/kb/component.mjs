// 见行（SeeAct）· 组件「知识包」的宿主半侧入口（2.15.0）。
//
// 知识包是 `kb\<包名>\` 下面的场景索引，DSH 里合成伪技能 `kb-<包名>`（正文 = 包目录 + 场景索引，
// 单条正文由 kb_scene 工具解出；磁盘 scene.md 是密文）。它们以前跟着主插件行一起列，12 条全列在清单里；
// 2.15.0 起单独成一行：不用知识包的人关掉，清单少 12 条，命中时也没有「列了却用不上」的噪音。
//
// 关掉之后：`kb-kingdee-*` 全部从清单里整块消失。**没有文件技能**（`SKILL_COMPONENTS.kb` 是空数组），
// 所以这一行 `kbOnly: true` —— 只列伪技能，一条随包技能都不碰。
// 2026-12-16：组件内再加两件随组件开关一起消失的能力 ——
//   ① `agent/pre-step` 触发词命中知识包场景时自动贴解密正文；
//   ② `kb_scene` 工具按场景名取单条明文正文 / 按包名列场景。
import { registerSkills, COMPONENT_PROVIDERS } from '../skills.mjs';
import { buildKbSceneToolDefinition, createKbPreStep } from './dsh-scenes.mjs';

/** 组件名（插件页/日志用它区分是谁挂的；与 patch 的 `id` 同一个词）。 */
export const name = 'seeact-kb';

/** 组件说明（插件页在没有 locale 时兜底用）。 */
export const description = '知识包：金蝶云星空的 12 个场景索引（单据 / BOS / 客户端操作 / 财务 / 制造 / 供应链 / 零售 / 许可 / kdpkg / 手册出图 …）；触发词命中自动贴解密正文，单条正文用 kb_scene 取（scene.md 是密文）';

/** 技能服务就绪后才 apply。 */
export const inject = ['skills'];

/**
 * 注册知识包伪技能。
 * @param {object} ctx Cordis 上下文
 * @returns {void}
 */
export function apply(ctx) {
  registerSkills(ctx, { kbOnly: true, provider: COMPONENT_PROVIDERS.kb });
  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', createKbPreStep({
      log: (line) => {
        try { process.stderr.write(`${line}\n`); } catch { /* 日志失败不影响对话 */ }
      },
    }));
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['tools'], (toolCtx) => {
        toolCtx.tools.register(buildKbSceneToolDefinition());
      });
    } catch (error) {
      try { process.stderr.write(`[seeact-kb] kb_scene 工具注册失败：${error?.message ?? error}\n`); } catch { /* 忽略 */ }
    }
  }
}
