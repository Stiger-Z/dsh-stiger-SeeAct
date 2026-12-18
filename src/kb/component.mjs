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
// 2026-12-17（票 07）：组件可配远程知识源（MCP Streamable HTTP）。远程目录只落元数据缓存，
// 远程伪技能与本地并列；kb_catalog / kb_search 只在配置了远程源时注册，正文仍由 kb_scene 按需取。
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { unwrapConfigValue } from '../config.js';
import { stateDir } from '../license/license.mjs';
import { registerSkills, COMPONENT_PROVIDERS } from '../skills.mjs';
import {
  buildKbCatalogToolDefinition,
  buildKbSceneToolDefinition,
  buildKbSearchToolDefinition,
  createKbPreStep,
} from './dsh-scenes.mjs';
import { createKbRemoteSource } from './remote.mjs';

/** 组件名（插件页/日志用它区分是谁挂的；与 patch 的 `id` 同一个词）。 */
export const name = 'seeact-kb';

/** 组件说明（插件页在没有 locale 时兜底用）。 */
export const description = '知识包：金蝶云星空的 12 个场景索引（单据 / BOS / 客户端操作 / 财务 / 制造 / 供应链 / 零售 / 许可 / kdpkg / 手册出图 …）；触发词命中自动贴解密正文，单条正文用 kb_scene 取（scene.md 是密文）';

/** 远程知识源配置。令牌本身不进配置，只存本机凭据引用名。 */
export const Config = z.object({
  remoteUrl: z.string().default('')
    .description('远程知识源地址（企业知识服务端 MCP Streamable HTTP，如 http://host:port/mcp）；留空只用本机知识包')
    .volatile(),
  remoteTokenRef: z.string().default('')
    .description('访问令牌的本机凭据引用名（令牌本身不写进配置；用这个引用到 credentials 里取）')
    .volatile(),
  remoteOnly: z.boolean().default(false)
    .description('仅远程模式：只列出和使用远程知识包，本机知识包（含预置包）不进伪技能清单、不被工具与触发词自动命中取用；本地文件不删除，关闭后恢复')
    .volatile(),
});

/** 技能服务就绪后才 apply。 */
export const inject = ['skills'];

/**
 * 注册知识包伪技能。
 * @param {object} ctx Cordis 上下文
 * @param {object} [config] 组件配置（volatile：每次用时取当前值）
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const log = (line) => {
    try { process.stderr.write(`${line}\n`); } catch { /* 日志失败不影响对话 */ }
  };
  const root = stateDir();
  const scenesDir = join(root, 'scenes');
  let skillControl = null;
  let toolsCtx = null;
  const toolDisposers = new Map();

  function readRemoteConfig() {
    return {
      url: String(unwrapConfigValue(config?.remoteUrl) ?? '').trim(),
      tokenRef: String(unwrapConfigValue(config?.remoteTokenRef) ?? '').trim(),
      remoteOnly: unwrapConfigValue(config?.remoteOnly) === true,
    };
  }

  async function resolveToken(ref) {
    if (!ref || typeof ctx.get !== 'function') return undefined;
    let credentials;
    try {
      credentials = ctx.get('credentials');
    } catch {
      return undefined;
    }
    if (typeof credentials?.resolve !== 'function') return undefined;
    const resolved = await credentials.resolve(ref);
    return typeof resolved === 'string' ? resolved : resolved?.value;
  }

  function disposeTool(toolName) {
    if (!toolDisposers.has(toolName)) return;
    const dispose = toolDisposers.get(toolName);
    toolDisposers.delete(toolName);
    if (typeof dispose === 'function') {
      try { dispose(); } catch { /* 宿主工具回收失败不挡后续 */ }
    }
  }

  function ensureTool(toolName, definition) {
    if (!toolsCtx?.tools?.register || toolDisposers.has(toolName)) return;
    try {
      const dispose = toolsCtx.tools.register(definition);
      toolDisposers.set(toolName, typeof dispose === 'function' ? dispose : true);
    } catch (error) {
      log(`[seeact-kb] ${toolName} 工具注册失败：${error?.message ?? error}`);
    }
  }

  const remote = createKbRemoteSource({
    readConfig: readRemoteConfig,
    resolveToken,
    stateDir: root,
    log,
    onChange: () => {
      try { skillControl?.invalidate?.(); } catch { /* 宿主缓存失效失败不影响后续 */ }
      reconcileTools();
    },
  });

  function reconcileTools() {
    if (!toolsCtx) return;
    ensureTool('kb_scene', buildKbSceneToolDefinition({ dir: scenesDir, remote }));
    if (remote.configured()) {
      ensureTool('kb_catalog', buildKbCatalogToolDefinition({ dir: scenesDir, remote }));
      ensureTool('kb_search', buildKbSearchToolDefinition({ dir: scenesDir, remote }));
    } else {
      disposeTool('kb_catalog');
      disposeTool('kb_search');
    }
  }

  // 先装载已保存的配置与上一次的目录缓存；随后再挂技能 / 工具。
  const initial = remote.adoptConfig();

  registerSkills(ctx, {
    kbOnly: true,
    provider: COMPONENT_PROVIDERS.kb,
    extraKbSkills: () => remote.pseudoSkills(),
    includeLocalKb: () => !remote.isRemoteOnly(),
    onProvider: (control) => { skillControl = control; },
  });
  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', createKbPreStep({
      dir: scenesDir,
      log,
      remote,
    }));
    const onConfig = () => {
      try {
        const info = remote.adoptConfig();
        reconcileTools();
        if (info.changed && info.connectionChanged && info.configured) remote.refresh();
      } catch (error) {
        log(`[seeact-kb] 远程配置更新失败：${error?.message ?? error}`);
      }
    };
    ctx.on('loader/volatile-update', onConfig);
    ctx.on('agent/created', () => {
      try {
        remote.adoptConfig();
        reconcileTools();
        if (remote.configured()) remote.refresh();
      } catch (error) {
        log(`[seeact-kb] 会话启动同步失败：${error?.message ?? error}`);
      }
    });
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['tools'], (toolCtx) => {
        toolsCtx = toolCtx;
        reconcileTools();
      });
    } catch (error) {
      log(`[seeact-kb] 知识包工具注册失败：${error?.message ?? error}`);
    }
    // 凭据服务可能晚于本组件就绪（实测宿主启动时约 1 秒后才挂上）。
    // 启动瞬间那次同步会因取不到凭据失败并进入 30 秒重试地板；等凭据服务可用时补一次，
    // 免得远程目录要等下一轮 TTL（5 分钟）才出现。
    try {
      ctx.inject(['credentials'], () => {
        const timer = setTimeout(() => {
          try {
            const snap = remote.snapshot();
            if (snap.configured && snap.error?.code === 'KB_REMOTE_NO_CREDENTIAL') remote.refresh();
          } catch { /* 补同步失败按正常同步失败路径处理 */ }
        }, 0);
        timer.unref?.();
      });
    } catch (error) {
      log(`[seeact-kb] 凭据服务监听失败：${error?.message ?? error}`);
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try { remote.dispose(); } catch { /* */ }
      for (const toolName of [...toolDisposers.keys()]) disposeTool(toolName);
    });
  }
  if (initial.configured) remote.refresh();
}
