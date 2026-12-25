/**
 * index.js — dsh-stiger-SeeAct 的宿主侧：把「看」「动」「上网页」注册成三个工具。
 *
 * 设计取舍（为什么不是一个工具）：
 *   - `see` 要回图（`images`），`act` / `browser` 回文本。合成一个工具时 schema 里一半字段对另一半无效，
 *     模型每次调用都要多读一半的说明 —— 拆开后各自的契约都短。
 *   - `act` 的每个写动作能顺手验证，但**验证用的是同一个采集进程**，所以它与 `see` 共享 `state`。
 *   - `browser`（0.7.0）是**另一条通道**：走 CDP 驱动 Edge/Chrome，元素由浏览器给布局框，不拍照、不算坐标。
 *     网页用 `browser`，自绘的桌面程序用 `act` + `ocr` —— 两者不是替代关系。
 *   - 三条通道的**写动作共用同一套 Esc 门禁**（`engine/esc.mjs`）。
 *
 * 契约与文件域见 `docs/CONTRACT.md`。
 */
import { Config, liveSettings } from './config.js';

import { STOPPED_CODE, STOPPED_TEXT, clearLatch } from './engine/esc.mjs';

// core（0.19.0 抽取）：执行路径搬出 index.js，DSH 侧只留定义 + 宿主适配 + 门/口径/版本卡。
// 抽取边界与理由见 docs\独立执行端-MCP-设计.md §2.2；core 不认识 ctx，只认 host.saveImage。
import { createHost } from './core/host.mjs';
import { createState, releaseAll } from './core/exec.mjs';
import { buildToolDefinitions } from './core/definitions.mjs';
// 0.20.0 P4：插件退成 MCP 客户端 —— schema 用 MCP core 档，执行走 `bin\mcp.mjs` 的引擎（单实例、一份口径）。
import { buildClientToolDefinitions } from './core/client-definitions.mjs';
import { createMcpClient } from './mcp/client.mjs';
// 抽取第二步（0.19.0）：act 的共用零件搬进 core\act-helpers.mjs；这里只为定义与回归转出口。
import { judgeValue, parseExpect, renderAction, renderFind } from './core/act-helpers.mjs';
// 回归台架（selftest / test-p1-improvements）仍然从 index.js 取这四个纯函数。
export { judgeValue, parseExpect, renderAction, renderFind };
// 插件页「版本」卡的数据面：宿主自带那块只对注册表安装的包渲染，本包是 link: 依赖，
// 所以自己挂两条只服务本机的 HTTP 路由（见 src/version-check.js 的文件头注释）。
import { registerVersionRoutes, VERSION_ROUTE_BASE } from './version-check.js';
// 用户侧硬开关（0.16.0）：输入框那颗胶囊的数据面 —— 人对门的最终否决权（默认 auto，行为与 0.15.0 相同）。
import { createUserSwitch, registerGateRoutes, wireUserSwitch } from './gate-switch.mjs';
// 审批卡（0.36.0）：引擎拦下的 NEEDS_APPROVAL 由宿主接住 —— 输入框上方弹一张「允许 / 拒绝」卡，人点了才继续。
// 数据面（待批队列 + 本机路由）在 approval-desk.mjs，工具外面那层皮在 approval-gate.mjs。
import { APPROVAL_ROUTE_BASE, createApprovalDesk, registerApprovalRoutes } from './approval-desk.mjs';
import { withApprovalCard } from './approval-gate.mjs';
// 执行小窗（2.24.0）：见行工具真正执行时弹一扇绑定当前 DSH 会话的独立小窗。
import { createDshMiniWindow } from './dsh-mini/index.mjs';
import { createMiniMode } from './dsh-mini/mode.mjs';
// PPT 制作组件（2.14.0 起）：把「看一版 PPT、指着一句话改」收进本包 —— 审阅页由本包宿主
// 直接在同源 webServer 上服务（登记簿 / 路由见 src/review/*，页面桥见 src/review/bridge.mjs）；
// 入口与 `/ppt` 技能一起在 `src/ppt/component.mjs`（bundle patch 的 `seeact-ppt` 行）。
// 「引用当前页 + 画圈批注」卡（2026-12-07 · P1）：输入框上方第二条通栏的数据面 ——
// 浏览器动作仍走同一个 MCP 客户端（单实例引擎），这里只负责把引擎回执压成卡片要的 JSON。
// 插件自带口径（0.11.15）：命中判据 / 三条通道 / 三条硬禁，随包走，不依赖本机 AGENTS 或任何技能。
// 0.12.0 起 `skill seeact-drive` 的正文搬进本包 `docs\驾驶手册.md`：开态口径末尾给路径，细节按需 read。
import { openTextFor, registerUsageSection, ffmpegStatus, ffmpegMissingLine } from './usage-prompt.mjs';
import { COMPONENT_SKILLS, registerSkills } from './skills.mjs';
import { readScenes } from './scenes.mjs';
import { recordExperience, summarizeArgs as summarizeExperienceArgs } from './experience.mjs';
// 会话级自动关闭（0.11.16）：开了只在「用它的那段活」里开着，会话结束/换会话时自己 set_bundle false。
import { installSessionScope } from './session-scope.mjs';
// 工具级门（0.11.17）：插件常开、三个重工具默认对每个 agent restrict 收起，只留入口工具 gui。
import {
  buildOpenToolDefinition,
  CLOSED_HINT_TEXT,
  createToolGate,
  toolGateSupported,
  wireToolGate,
} from './tool-gate.mjs';
// 词表提示（0.11.18）：命中能力词只在关态口径后加一句，不自动开门；默认关（配置项 keywordHint）。
import { createKeywordHint } from './keyword-hint.mjs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
/** 本包在 profile 里的依赖名（= bundle 名，`dsh.profile.bundles` 里就是这么写的）。 */
const BUNDLE_NAME = 'dsh-stiger-SeeAct';
/** 包根目录（`src/` 的上一层）：驾驶手册这类随包文件的定位基准，0.12.0 加。 */
const PACKAGE_DIR = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 本包现在是否真的挂在某个 profile 的 `dsh.profile.bundles` 里（= 启用着）。
 *
 * 为什么需要：宿主 toggle 到 `enabled:false` 时，对被移除的那一行**照样 apply 一次**
 * （2026-11-11 实测：`set_bundle false` 后 `apply` 紧接着跑了一次）。那次 apply 里的
 * `warmStart` 定时器会起一个 PowerShell 后端，而这时工具已经不在列表里、没人会用它，
 * 于是留下一个 146 MB 的常驻进程 —— 「平时关着省钱」直接破功。所以预热前先看一眼
 * profile 的 bundles 列表，不在就跳过（读不到时按「启用着」处理，宁可多预热也不误伤正常路径）。
 */
export function bundleEnabledInProfile(bundleName = BUNDLE_NAME, profilesRoot = null) {
  try {
    const profiles = profilesRoot ?? join(homedir(), '.dsh', 'profiles');
    for (const entry of readdirSync(profiles, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let data;
      try {
        data = JSON.parse(readFileSync(join(profiles, entry.name, 'package.json'), 'utf8'));
      } catch { continue; }
      const bundles = data?.dsh?.profile?.bundles;
      if (Array.isArray(bundles) && bundles.includes(bundleName)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** 包根目录：用 import.meta.url 推，从 node_modules 安装后同样正确（不要硬编码路径）。 */
const PACKAGE_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');

export const name = 'seeact';
/** `attachments` 用来把 PNG 交给宿主；不声明时 `ctx.attachments` 是 undefined。 */
export const inject = ['tools', 'attachments', 'skills'];
export { Config };

/** 安全取宿主服务（没声明 inject 时 `ctx[key]` 的 get 陷阱会 throw）。 */
function serviceOf(ctx, key) {
  try {
    if (typeof ctx?.get === 'function') {
      const v = ctx.get(key);
      if (v) return v;
    }
  } catch { /* 忽略：走下面的兜底 */ }
  try { return ctx?.[key] ?? null; } catch { return null; }
}

/**
 * core 的宿主适配（0.19.0）：core 只要求 `saveImage`，这里把它接到宿主附件库。
 *
 * **`saveImage` 必须 `.call(svc, …)`**：它内部读 `this.compression`，方法取下来裸调会丢 this。
 * 服务在**调用时**才取（不在建 host 时取）：插件加载那一刻 `attachments` 可能还没就绪。
 */
function buildHost(ctx) {
  return createHost({
    saveImage: async (input) => {
      const svc = serviceOf(ctx, 'attachments');
      if (!svc?.saveImage) return null;
      return svc.saveImage.call(svc, input);
    },
  });
}

/**
 * 工具面（0.20.0 P4，设计 §9.A）：插件退成 **MCP 客户端**，引擎只有一份（在 server 进程里）。
 *
 * 定义用 MCP core 档（裁剪版，≈1 900 token/步）；执行走 `createMcpClient()`：
 *   锁里有活的 `--http` 实例 → attach 共享；没有 → spawn 一个（仍是单实例）。
 *
 * 0.52.0：**本地引擎兜底整块删掉**。以前连不上会粘性降级回「插件自己建一份引擎」，那份引擎绕过了
 * `server.lock` 的实例判定，等于同机多出第二个可以动鼠标的进程 —— 桌面租约（core 的 desktop-lease.mjs）
 * 就是在收拾这个局面。现在连不上就**明确报错**（`MCP_CLIENT`），不再偷偷另起一份：
 *   工具面还在（模型看得见 see/act/browser），调用回「引擎连不上 + 修法」，不会假装成功。
 */
export function buildToolSurface({ ctx, settings, state, log, client: suppliedClient = null }) {
  const host = buildHost(ctx);
  // `client` 仅供隔离回归注入替身；真实调用不传，仍创建唯一的生产 MCP 客户端。
  const client = suppliedClient ?? createMcpClient({
    pkgRoot: PACKAGE_DIR,
    settings,
    log,
  });

  const transport = {
    async callTool(name, args, options) {
      try {
        // 第三参数是取消选项；这里曾漏转发，导致下游全接好了、真实宿主仍在入口处丢掉 signal。
        return await client.callTool(name, args, options);
      } catch (error) {
        // 协议错误（-32601/-32602 之类）是「这次调用传错了」，不是连接问题：照常抛给工具层。
        if (error?.rpcError) throw error;
        log(`MCP 客户端连不上引擎（${error?.message ?? error}）—— 不再退回本地引擎`);
        const wrapped = new Error(`见行引擎连不上（${error?.message ?? error}）。检查：见行窗口/CLI 是否还开着、%TEMP%\\seeact\\server.lock 是不是指向一个已经死掉的进程（删掉它），或重启一次见行。`);
        wrapped.code = 'MCP_CLIENT';
        throw wrapped;
      }
    },
  };

  return {
    host,
    client,
    transport,
    degraded: () => false,
    definitions: buildClientToolDefinitions({ transport, host, log }),
  };
}


/**
 * 把「用户发新消息」接成自动重连（和 dsh-computer-use-win 同一个手感：Esc 只掐当前这一轮）。
 *
 * 事件名来自宿主的 Agent 服务，插件拿不到对应服务时 cordis 会静默跳过订阅 —— 所以整个订阅
 * 都包在 try 里：**接不上不能挡着插件加载**，兜底是配置项 `escResumeSec` 或模型自己 `act arm`。
 * 计数器进 `act status`（`事件：user N / idle M`），用来确认真机上事件到底有没有来。
 */
function wireTurnEvents(ctx, state) {
  const wired = { user: 0, idle: 0, lastTurn: null };
  const on = (name, handler) => {
    try {
      if (typeof ctx?.on !== 'function') return;
      ctx.on(name, handler);
    } catch { /* 事件没注册：走兜底 */ }
  };
  on('agent/inbox/claimed', (payload) => {
    // 只认真正的用户消息（插件注入的 followup 不算用户接手）
    const kind = payload?.message?.source?.kind;
    if (kind && kind !== 'user') return;
    wired.user += 1;
    wired.lastTurn = Number.isFinite(payload?.turn) ? payload.turn : wired.lastTurn;
    state.lastTurnAt = Date.now();
    clearLatch();
    state.esc.reset();
    state.lastStop = null;
    if (state.engine) {
      try { void Promise.resolve(state.engine.clearEscStop?.()).catch(() => {}); } catch { /* 引擎可能正在重启 */ }
    }
    // 0.20.0：引擎在 server 进程里，Esc 锁存也在那边 —— 用户发新消息 = 重新连上，让 server 端 arm 一次。
    try { void state.armRemote?.(); } catch { /* 连不上就靠动作自带的窗口 */ }
  });
  on('agent/status', (status) => {
    const value = typeof status === 'string' ? status : status?.status;
    if (value !== 'idle' && value !== 'stopped') return;
    wired.idle += 1;
    // 一轮结束：撤掉 Esc 监听（别在用户正常用 Esc 的时候把键吞掉）
    if (state.engine) {
      try { void Promise.resolve(state.engine.disarmEsc?.()).catch(() => {}); } catch { /* 忽略 */ }
    }
  });
  state.turnEvents = wired;
  return wired;
}


export function buildDefinitions(ctx, rawConfig = undefined) {
  const settings = liveSettings(rawConfig);
  const state = createState();
  // 定义的真源在 core（0.19.0 抽取）：这里只把宿主适配成一个 `host` 交给它。
  return { settings, state, definitions: buildToolDefinitions({ host: buildHost(ctx), state, settings }) };
}

/**
 * 口径段正文按「这个 agent 的门状态」现算（0.11.17；0.12.0 起关态常驻判据/路由、开态追加手册指针）。
 * 关着：挂常驻段（判据 + 三通道 + 三条硬禁，原 `skill seeact-drive` 的核心）；开着：整段口径 + 手册绝对路径。
 * 拿不到 context.agent 时按「有没有任何 agent 开着」保守判断 —— 宁可多挂一行，也不要开着却不给口径。
 *
 * @param {{manualDir?: string}} [options] `manualDir` = 包根（拼驾驶手册路径），不给就退回不含指针的整段。
 */
export function usageTextFor(gate, context, keywordHint = null, options = {}) {
  const openText = openTextFor(options?.manualDir);
  if (!gate) return openText; // 没有门（老路径）：三个工具一直挂着，需要完整口径
  // 0.18.0：默认常开 —— 这一档下每个 agent 都是全开的，口径段直接给整段（别等绑定后才换）。
  if (typeof gate.policy === 'function' && gate.policy() === 'on') return openText;
  const agent = context?.agent;
  if (agent && typeof gate.has === 'function' && gate.has(agent)) {
    if (gate.isOpen(agent)) return openText;
    // 0.11.18：词表只在「关着 + 这一步命中能力词」时加一句 ≈20 token 的提示；开着时整段里已有判据，不必再加。
    const line = keywordHint?.lineFor?.(agent) ?? '';
    return line ? `${CLOSED_HINT_TEXT}\n${line}` : CLOSED_HINT_TEXT;
  }
  if (gate.support() === false) return openText; // 宿主不支持 restrict：工具一直挂着
  if (gate.size() === 0) return CLOSED_HINT_TEXT; // 还没绑定任何 agent：新会话开头，三个工具还没出现
  return gate.anyOpen() ? openText : CLOSED_HINT_TEXT;
}

/**
 * 经验回流（0.13.1）：每次 see/act/browser 结束后往 `~\.dsh\seeact\experience.jsonl` 落一条结构化记录。
 * 只包在**真实注册**这一层（`buildDefinitions` 给自检用，不经这里）；记录失败绝不影响工具本身。
 * 为什么要它：技能正文要不要改，先得有「哪条通道在什么码上反复失败」的客观计数 —— 凭一次偶发改正文会把技能带偏。
 */
function withExperience(definition) {
  return {
    ...definition,
    async execute(args, exec) {
      const started = Date.now();
      const base = { tool: definition.name, action: args?.action };
      try {
        const output = await definition.execute(args, exec);
        const meta = output?.meta ?? {};
        const code = meta.code ?? meta.error;
        recordExperience({
          ...base,
          ok: meta.ok !== false && !code,
          code: code ?? undefined,
          via: meta.via ?? undefined,
          // 0.86.0 · D5：参数摘要（白名单 + 文本只留长度），复盘时能看见「它在点什么」。
          args: summarizeExperienceArgs(args),
          ms: Date.now() - started,
        });
        return output;
      } catch (error) {
        recordExperience({ ...base, ok: false, code: 'THROW', ms: Date.now() - started, error: String(error?.message ?? error).slice(0, 200) });
        throw error;
      }
    },
  };
}

const ELEVATION_DSH_MARKER = '在 DSH 里继续需要管理员权限';

/**
 * 第二纵切：目标权限高于见行时，DSH 这边不自动重启宿主、不杀会话、也不自动重试。
 * 只在引擎原始回执上补一段人能做的手动步骤，让模型照实转告。
 */
export function withElevationGuide(definition) {
  if (!definition || typeof definition.execute !== 'function') return definition;
  const original = definition.execute;
  return {
    ...definition,
    async execute(args, exec) {
      const output = await original.call(definition, args, exec);
      const code = output?.meta?.error ?? output?.meta?.code;
      if (code !== 'ELEVATION_REQUIRED') return output;
      const text = String(output?.text ?? '');
      if (text.includes(ELEVATION_DSH_MARKER)) return output;
      return {
        ...output,
        text: [
          text,
          '',
          `${ELEVATION_DSH_MARKER}：先保存工作，关闭整个 DSH；再从开始菜单或桌面快捷方式右键选择「以管理员身份运行」重新打开 DSH；回来后再让我继续。`,
          '这一步没有执行。DSH 不会自动重启，也不会自动重试刚才那一步。',
        ].join('\n'),
      };
    },
  };
}

export function apply(ctx, config = undefined) {
  const miniOverrides = {};
  const settings = liveSettings(config, miniOverrides);
  const state = createState();
  wireTurnEvents(ctx, state);
  const log = (text) => process.stderr.write(`[seeact] ${text}\n`);
  const disposers = [];
  // 系统预置知识包（0.63.0）：随包 `preset\知识包\*.zip` 首次加载时装一次（同版本不动、删了不复活）。
  // 插件这条身份没有 CLI 启动点，所以在这里点一把；异步失败只记一行日志，不拦插件起来。
  void import('./kb/preset.mjs')
    .then(({ seedPresetPackages, describeSeed }) => {
      const line = describeSeed(seedPresetPackages());
      if (line) log(`预置知识包：${line}`);
    })
    .catch((error) => log(`预置知识包没装上：${error?.message ?? error}`));
  // 审批卡（0.36.0）：等人点头的那张桌子。没挂上路由就等于没有卡片 —— 工具照旧，只是退回「模型在对话里问」。
  const approvalDesk = createApprovalDesk({ log });
  // 0.20.0 P4：工具面 = MCP core 档 schema + MCP 客户端执行（引擎在 server 进程里，单实例）。
  const surface = buildToolSurface({ ctx, settings, state, log });
  // 三态控件的「关 / 自动」：立即生效走 liveSettings 覆盖层，尽力写回插件配置；
  // 「开」不在这里，是一次性手动开窗（小窗桥 openManual）。
  const miniMode = createMiniMode({
    settings,
    overrides: miniOverrides,
    entry: ctx?.fiber?.entry,
    editor: typeof ctx?.get === 'function' ? ctx.get('configEditor') : undefined,
    log,
  });
  // 执行小窗：桥是稳定的，只认当前顶层会话；路由/收主窗/壳子都从它外面接。
  // 「关」不自动弹窗/收主窗；已经手动打开的小窗仍跟着真实动作走，回合收尾照常还主窗。
  const miniWindow = createDshMiniWindow({
    ctx,
    surface,
    log,
    enabled: (sessionId) => miniMode.read() === 'auto' || miniWindow.bridge.isOpenFor(sessionId),
    mode: () => miniMode.read(),
    setMode: (mode) => miniMode.write(mode),
    modeState: () => ({ persisted: miniMode.persisted, error: miniMode.error }),
  });
  // 包装顺序：经验回流在外（一次模型调用记一条，含审批的结局），审批卡在内（它才改派发）。
  // 小窗在审批卡里面（它看见引擎原始的 NEEDS_APPROVAL 回执；批准后的重放会再次触发小窗）。
  // 管理员引导在审批卡外、经验回流内：只在最终 ELEVATION_REQUIRED 回执上补手动步骤。
  for (const definition of surface.definitions.map((item) =>
    withExperience(withElevationGuide(withApprovalCard(miniWindow.withMiniWindow(item), { desk: approvalDesk, settings, log }))),
  )) {
    disposers.push(ctx.tools.register(definition));
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      state.disposed = true;
      state.armRemote = null;
      // 挂着的审批按「没批」收尾：别把等人的 promise 留成谜。
      approvalDesk.dispose();
      for (const dispose of disposers) {
        try { dispose?.(); } catch { /* 已注销 */ }
      }
      // 小窗收尾要把收起来的主窗还回去，而 restoreHost 还要走 surface 上同一个 MCP 客户端，
      // 所以等小窗收完再丢客户端；否则恢复主窗会因为连接已经断掉而失败。
      // 只收自己 spawn 的那个 server（attach 的共享实例不归本插件管）。
      return Promise.resolve()
        .then(() => miniWindow.dispose())
        .catch((error) => log(`小窗收尾失败：${error?.message ?? error}`))
        .then(() => {
          void surface.client.dispose();
          void releaseAll(state);
        });
    });
  }

  // 插件自带口径（0.11.15）：判据 / 通道分工 / 三条硬禁挂进提示词。
  // 为什么必须由插件带：关着的插件连工具定义都不在，它无法自述「何时开」—— 能自述的唯一位置就是
  // 「开着时的这段提示词」；第三方只装这个包、没有任何 AGENTS 与技能时，靠它就能正确驱动三个工具。
  // 与 warmStart 同一个坑：toggle 到 disabled 时宿主也会 apply 一次，那次别挂（挂上就变成关着还占预算）。
  // 用户侧硬开关（0.16.0）：本次插件加载内有效，重启/重载回到默认档（0.18.0 起默认「常开」；不落盘 —— 见 gate-switch.mjs 头注）。
  const userSwitch = createUserSwitch({ log });

  // 0.13.0：金蝶两个技能随包（从 dsh-stiger-skills 搬进来）—— 装 SeeAct 就有能力 + 剧本，别人不用再摸一遍。
  // 宿主没有 skills 服务时静默跳过：技能是附属能力，不能因为它让插件起不来。
  try {
    // 2.14.0：归属组件的技能（`SKILL_COMPONENTS`，如 /ppt、/kingdee-manual、/manual-shot）**不在这里列** ——
    // 它们由各自组件行的 provider 提供。不排掉的话，关掉组件技能还在清单里，开关就成了摆设。
    // 组件技能（PPT 制作 / 操作手册 / 金蝶）与知识包都由各自的组件行提供（2.14.0–2.15.0）：
    // 这里排掉那些人、也不列 `kb-*`（`kb: false`），否则关掉组件技能还在清单里。
    const count = registerSkills(ctx, { exclude: COMPONENT_SKILLS, kb: false, scenes: () => readScenes() }) ? '已注册' : '宿主没有 skills 服务，跳过';
    log(`技能随包：${count}`);
  } catch (error) {
    log(`技能注册失败（不影响工具）：${error?.message ?? error}`);
  }
  let toolGate = null;
  let keywordHint = null;
  if (bundleEnabledInProfile()) {
    if (settings.toolGate !== false && toolGateSupported(ctx)) {
      // 0.11.17 的「工具级门」：插件常开，三个重工具对每个 agent 可收可放（0.18.0 默认常开=不 restrict），只留入口工具 gui。
      // 收尾不再 set_bundle false —— 那会把整个插件卸掉，门和入口工具一起没了；切到「自动」时新会话的新 agent
      // 一创建就是收着的（见 tool-gate.mjs 头注），所以「会话级自动关」仍被门天然覆盖。
      toolGate = createToolGate({ log, policy: () => userSwitch.mode() });
      // 开关一变立刻落到所有已绑定的 agent（胶囊那条路由也会调，这里是「别的入口改了」的兜底）。
      const unwireSwitch = wireUserSwitch(userSwitch, toolGate, { log });
      if (typeof ctx.effect === 'function') ctx.effect(() => () => unwireSwitch());
      // 0.11.18：可选分支 —— 词表命中只在关态口径后加一句提示，不自动开门（默认关，见 keyword-hint.mjs 头注）。
      keywordHint = createKeywordHint({ log, enabled: () => settings.keywordHint === true });
      try {
        const wiring = wireToolGate(ctx, toolGate, {
          log,
          onPreStep: (payload) => keywordHint.observe(payload),
        });
        if (typeof ctx.effect === 'function') ctx.effect(() => () => wiring.dispose());
        disposers.push(
          ctx.tools.register(
            buildOpenToolDefinition(toolGate, {
              log,
              policy: () => userSwitch.mode(),
              describeSwitch: () => userSwitch.describe(),
              env: () => {
                const s = ffmpegStatus(settings.ffmpegPath);
                return s.ok
                  ? { statusNote: `ffmpeg 就绪（${s.path}）` }
                  : { statusNote: 'ffmpeg 缺失 → see 不可用（act/browser 正常）', openNote: ffmpegMissingLine(PACKAGE_DIR) };
              },
              onOpen: () => {
                // 开门才知道要用后端：这时才预热，别在关着的时候白养一个进程。
                // 0.20.0：预热的是 server 端引擎（插件不持引擎）。
                try {
                  Promise.resolve(surface.client.warm?.()).catch(() => {});
                } catch { /* 预热失败不影响开门 */ }
              },
            }),
          ),
        );
      } catch (error) {
        log(`工具级门挂载失败（不影响三个工具）：${error?.message ?? error}`);
        toolGate = null;
      }
    }
    // 口径段：门在时按状态现算（关着挂常驻判据段，开着整段+手册指针）；门不在时就是整段（工具一直挂着）。
    registerUsageSection(ctx, {
      log,
      text: (context) => usageTextFor(toolGate, context, keywordHint, { manualDir: PACKAGE_DIR }),
    });
    if (toolGate === null) {
      // 老路径（0.11.16）：宿主没有 tools.restrict（命令行 / 旧宿主），整体退回 set_bundle 收尾。
      // 会话级自动关闭：开了就在「用它的那段活」里一直开着（不按任务来回 toggle），
      // 会话结束 / 换新会话时自己 set_bundle false —— 人记不住、模型换会话就丢，交给事件。
      try {
        const sessionScope = installSessionScope(ctx, {
          bundleName: BUNDLE_NAME,
          mode: settings.sessionScope,
          log,
        });
        if (sessionScope && typeof ctx.effect === 'function') {
          ctx.effect(() => () => sessionScope.dispose());
        }
      } catch (error) {
        log(`会话级自动关闭挂载失败（不影响工具）：${error?.message ?? error}`);
      }
    } else {
      log('工具级门已装：默认常开（三个 GUI 工具一直挂着，不用 gui open）；人可在胶囊上切「自动 / 强制关」');
    }
  }

  // 用户发新消息 = 重新连上：server 那边的 Esc 锁存要 arm 一次（插件这边不再持引擎，`state.engine` 是空的）。
  // 只在本会话「常开」档位做：强制关 / 自动档收着时不去白起 server。
  state.armRemote = () => {
    if (toolGate !== null && userSwitch.mode() !== 'on') return undefined;
    return surface.client.callTool('act', { action: 'arm' }).catch(() => {});
  };
  log('工具面：MCP 客户端（core 档 schema，引擎在 server 进程里；连不上会退回本地引擎）');

  // 引擎预热：PowerShell 后端起一次实测 7.2 s（probe-costs2.mjs：新进程第一次动作 7235 ms、第二次 110 ms），
  // 这笔钱原来全压在会话里第一个动作上（金蝶台架 B 段 14.8 s 里 6.9 s 就花在这）。这里注册完工具后
  // 延迟 1.5 s 后台起一次，人真正动手时第一个动作就不再等它。默认开；不想让后台常驻 PowerShell 的关掉。
  // 0.90.0：`warm()` 还会把提示层（Esc 钩子）进程一起起来 —— 它原来等第一个写动作才起，
  // 而它的启动是现场 Add-Type 编译 C#，实测 1 632 ms（热 arm 1 ms），首次 type 因此从 1.0 s 变 2.6 s。
  let warmTimer = null;
  if (settings.warmStart) {
    warmTimer = setTimeout(() => {
      warmTimer = null;
      if (state.disposed) return;
      // toggle 到 disabled 时宿主也会 apply 一次：这时别预热，否则留一个没人用的后端（见 bundleEnabledInProfile）
      if (!bundleEnabledInProfile()) {
        return;
      }
      // 0.18.0：默认常开（policy=on）时三个工具从第一步就挂着 —— 这时预热才有意义（第一个动作省 7 s）。
      // 只有切到「自动 / 强制关」时才等 gui open 再起，别在收着的档位白养一个后端进程。
      if (toolGate !== null && userSwitch.mode() !== 'on') {
        return;
      }
      // 0.20.0 P4：预热的是 **server 端**的引擎（插件自己不养引擎）。
      // 顺带把「桥通不通」验掉：起不来就立刻降级到本地引擎，别把 10 s 握手拖到第一个动作上。
      try {
        Promise.resolve(surface.client.warm?.()).catch((error) => {
          log(`warm start failed（客户端模式，工具会退回本地引擎）：${error?.message ?? error}`);
        });
      } catch (error) {
        log(`warm start failed（客户端模式，工具会退回本地引擎）：${error?.message ?? error}`);
      }
    }, 1500);
    warmTimer.unref?.();
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (warmTimer) {
        clearTimeout(warmTimer);
        warmTimer = null;
      }
    });
  }

  // 插件页「版本」卡的数据面：只在本机 Web 宿主上挂路由（命令行宿主没有 webServer，静默跳过）。
  // 挂不上绝不影响三个工具，所以整体 try/catch。
  try {
    registerVersionRoutes(ctx, {
      base: VERSION_ROUTE_BASE,
      dir: PACKAGE_ROOT,
      name: 'dsh-stiger-SeeAct',
      log: (text) => process.stderr.write(`[seeact] ${text}\n`),
    });
  } catch (error) {
    process.stderr.write(`[seeact] register version routes failed: ${error?.message ?? error}\n`);
  }

  // 用户侧硬开关的胶囊数据面（0.16.0）：同一套 webServer 注入方式；工具门不在时也挂（胶囊照实显示「不可用」）。
  try {
    registerGateRoutes(ctx, { userSwitch, gate: toolGate, log });
  } catch (error) {
    process.stderr.write(`[seeact] register gate routes failed: ${error?.message ?? error}\n`);
  }

  // 审批卡的数据面（0.36.0）：卡片（客户端半侧）轮询这条路由，人点「允许 / 拒绝」POST 回来。
  // 挂不上就把桌子标成「没界面」—— 之后每次 ask 立刻回 no-client，绝不让人白等，也不悄悄放行。
  try {
    registerApprovalRoutes(ctx, { base: APPROVAL_ROUTE_BASE, desk: approvalDesk, log });
  } catch (error) {
    approvalDesk.setRouteMounted(false);
    process.stderr.write(`[seeact] register approval routes failed: ${error?.message ?? error}\n`);
  }


  // 组件行（2.14.0）：`seeact-ppt`（/ppt 技能 + 审阅面）与 `seeact-manual`（操作手册两项技能）
  // 都在 bundle patch 里各占一行（`src\ppt\component.mjs` / `src\manual\component.mjs`），
  // 插件页「包含的组件」能看见、也能单独关。**在这里再挂一次会和那行抢同一批 exact 路由，
  // 也会让「关掉组件」变成假的**。
}
