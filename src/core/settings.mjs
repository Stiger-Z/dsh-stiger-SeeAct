/**
 * settings.mjs —— core 的纯设置（0.19.0 抽取）。
 *
 * 为什么单独一份：core 不许再 import `config.js` —— 它依赖 `@deepseek-ai/schemastery`
 * （peerDependencies），独立端（MCP server / CLI）装出来不一定有。DSH 侧继续用 `config.js` 的 Config，
 * 归一后把普通对象传进 core；**取值归一表只有这一份**（`config.js` 从这里 import，不另写一份）。
 * 独立端没有设置页，用 `defaultSettings()` 拿一份默认值（要改传 overrides）。
 * 详见 docs\独立执行端-MCP-设计.md §2.2。
 */
// 会话级自动关闭的取值归一（'session' / 'keep'），与 src\session-scope.mjs 同一份定义，别在别处再写一次。
import { normalizeSessionScope } from '../session-scope.mjs';

/** 画质档位：见 see-now 的 tiers（拼图宽度 / 每图素对应多少屏幕像素）。 */
export const QUALITIES = ['low', 'standard', 'high', 'ultra'];

/**
 * 认字引擎（0.51.0）：
 *   · `auto`（默认）—— 随包认字件齐就用 PP-OCR（`vendor\paddle-ocr`），不齐/这一张出错就回系统 OCR；
 *   · `paddle` —— 只用 PP-OCR，缺件或出错直接报错（不静默降级，排障时用这个）；
 *   · `system` —— 只用 Windows 自带的 `Windows.Media.Ocr`（老路，随包件被删了也能认字）。
 * 环境变量 `SEEACT_OCR_ENGINE` 覆盖配置（同 ffmpeg 的 `SEEACT_FFMPEG`：临时换一条路不用改设置页）。
 */
export const OCR_ENGINES = ['auto', 'paddle', 'system'];

/** 小窗贴哪个屏幕角（0.64.0）：与后端 `host_window op=mini` 的 `snap` 取值同一份。 */
export const MINI_SNAPS = ['right-bottom', 'right-top', 'left-bottom', 'left-top'];

/**
 * 检索 / 抓取的通道（0.81.0）：
 *   · `auto`（默认）—— 配了 DeepSeek 的 key 就用它（搜索更好、JS 页抓得到），没配 / 它失败就退回原来那条；
 *   · `deepseek` —— 只走 DeepSeek（失败就如实报，方便判断 key 与计费）；
 *   · `bing` / `http` —— 只走**不花钱**的那条（见行老行为，断网兜底时也能钉死）。
 * 环境变量 `SEEACT_WEB_SEARCH` / `SEEACT_WEB_FETCH` 覆盖配置（同 `SEEACT_OCR_ENGINE` 的用法）。
 */
export const WEB_PROVIDERS = ['auto', 'deepseek', 'bing'];
export const WEB_FETCH_VIAS = ['auto', 'deepseek', 'http'];

/**
 * 字段归一器：schema 已校验过一轮，这里兜「没传 config / 字段缺失 / 自检直调 / 独立端没设置页」几种情况。
 * 名字与 config.js 的字段一一对应；加字段先加这里，再加 Config schema。
 */
export const SETTINGS_READERS = {
  quality: (raw) => (QUALITIES.includes(raw) ? raw : 'low'),
  fps: (raw) => (Number.isFinite(raw) && raw >= 1 && raw <= 30 ? Math.floor(raw) : 12),
  // 验证默认（0.86.0 · C4）：默认**关** —— 每个动作等 0.7–1.7 s 太贵，连做几步再 `see` 核对一次更划算。
  // 例外：盲坐标点击（没有 id / name / ocr 锚点）仍默认验证，见 `run-act.mjs` 的 `verifyDefault()`。
  verifyByDefault: (raw) => raw === true,
  verifyMs: (raw) => (Number.isFinite(raw) && raw >= 100 && raw <= 5000 ? Math.floor(raw) : 350),
  idleStopSec: (raw) => (Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 180),
  engineTimeoutMs: (raw) => (Number.isFinite(raw) && raw >= 1000 ? Math.floor(raw) : 8000),
  warmStart: (raw) => raw !== false,
  // 审批层（0.23.0 · B）：默认**关**（只在用户明确打开时拦）。理由：拦了没有人机确认界面的地方等于把动作全憋死；
  // 等宿主那侧的问人链路（DSH 对话确认 / 界面卡片）齐了再把它翻成默认开 —— 这是产品决定，别偷偷改默认值。
  approvals: (raw) => raw === true,
  // 人侧总闸（1.1.21）：默认 **开**（能动键鼠）。关掉 = 人按住了，`agent\tools.mjs` 把会动桌面的
  // act / browser 动作拦成 USER_LOCKED；只读动作照常。落盘值在 `agent.json` 的 `deskSwitch`。
  deskSwitch: (raw) => raw !== false,
  toolGate: (raw) => raw !== false,
  // 两道门（2026-11-25）：`ask` 没答完 / 没交计划时先拦「改东西」的动作。默认**开**，
  // 但只在**给了会话目录**的宿主里生效（`createToolRunner({gateFile})`）——
  // 没有会话、也没有卡片的宿主（命令行 / MCP）先不开，判据见 `agent\gate.mjs`。
  askGate: (raw) => raw !== false,
  planGate: (raw) => raw !== false,
  keywordHint: (raw) => raw === true,
  sessionScope: (raw) => normalizeSessionScope(raw),
  ocrEngine: (raw) => {
    const fromEnv = process.env.SEEACT_OCR_ENGINE;
    for (const value of [fromEnv, raw]) {
      const picked = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (OCR_ENGINES.includes(picked)) return picked;
    }
    return 'auto';
  },
  ffmpegPath: (raw) => (typeof raw === 'string' ? raw.trim() : ''),
  psPath: (raw) => (typeof raw === 'string' ? raw.trim() : ''),
  overlay: (raw) => raw !== false,
  overlayTtlMs: (raw) => (Number.isFinite(raw) && raw >= 200 && raw <= 5000 ? Math.floor(raw) : 900),
  esc: (raw) => raw !== false,
  escArmMs: (raw) => (Number.isFinite(raw) && raw >= 5000 && raw <= 600000 ? Math.floor(raw) : 45000),
  escBannerMs: (raw) => (Number.isFinite(raw) && raw >= 0 && raw <= 600000 ? Math.floor(raw) : 15000),
  escResumeSec: (raw) => (Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0),
  browserPath: (raw) => (typeof raw === 'string' ? raw.trim() : ''),
  browserPort: (raw) => (Number.isFinite(raw) && raw >= 0 && raw <= 65535 ? Math.floor(raw) : 0),
  browserProfile: (raw) => (typeof raw === 'string' ? raw.trim() : ''),
  browserTimeoutMs: (raw) => (Number.isFinite(raw) && raw >= 2000 && raw <= 120000 ? Math.floor(raw) : 30000),
  // 桌面租约（0.52.0）：同一台机器同一时刻只许一个进程驱动键鼠。默认排队；**等 3 s**（0.65.0，此前 30 s；
  // 对方在连续动作时会一直续租约，等 30 s 只是干等）；空闲 20 s 让出。
  desktopLease: (raw) => (raw === 'reject' ? 'reject' : 'queue'),
  desktopLeaseWaitMs: (raw) => (Number.isFinite(raw) && raw >= 200 && raw <= 300000 ? Math.floor(raw) : 3000),
  desktopLeaseIdleMs: (raw) => (Number.isFinite(raw) && raw >= 0 && raw <= 600000 ? Math.floor(raw) : 20000),
  // 接管阈值（0.65.0）：同一个动作连试几次都失败就回 HANDOVER_REQUIRED、停下来交给人（2–10，默认 3）。
  handoverAfter: (raw) => (Number.isFinite(raw) && raw >= 2 && raw <= 10 ? Math.floor(raw) : 3),
  // 打字守卫（0.95.0）：人在输入框里打字时，见行不许抢前台、不许发真实输入 —— 默认开。
  // 这是用户明确要的默认值：抢一次焦点，正在打的字就丢了。force:true 是显式越过。
  typingGuard: (raw) => raw !== false,
  typingGuardWaitMs: (raw) => (Number.isFinite(raw) && raw >= 0 && raw <= 60000 ? Math.floor(raw) : 2500),
  typingGuardQuietMs: (raw) => (Number.isFinite(raw) && raw >= 200 && raw <= 10000 ? Math.floor(raw) : 1200),
  // 小窗（0.64.0；2.19.0 起默认 off）：DSH 桌面端执行 see / act / browser 时，把主窗口缩成贴边置顶小窗（屏幕让出来）。
  // 只有**显式 auto** 才缩：认不出的值一律按不缩走，免得窗口在别人机器上自己动起来。
  miniWindow: (raw) => (raw === 'auto' ? 'auto' : 'off'),
  miniWidth: (raw) => (Number.isFinite(raw) && raw >= 520 && raw <= 4000 ? Math.floor(raw) : 520),
  miniHeight: (raw) => (Number.isFinite(raw) && raw >= 600 && raw <= 4000 ? Math.floor(raw) : 600),
  miniIdleSec: (raw) => (Number.isFinite(raw) && raw >= 3 && raw <= 600 ? Math.floor(raw) : 20),
  miniSnap: (raw) => (MINI_SNAPS.includes(raw) ? raw : 'right-bottom'),
  // 检索 / 抓取的通道（0.81.0）：默认 auto —— 有 DeepSeek key 就先用它，没有就还是原来那条免费路。
  webSearchProvider: (raw) => {
    const fromEnv = process.env.SEEACT_WEB_SEARCH;
    for (const value of [fromEnv, raw]) {
      const picked = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (WEB_PROVIDERS.includes(picked)) return picked;
    }
    return 'auto';
  },
  webFetchVia: (raw) => {
    const fromEnv = process.env.SEEACT_WEB_FETCH;
    for (const value of [fromEnv, raw]) {
      const picked = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (WEB_FETCH_VIAS.includes(picked)) return picked;
    }
    return 'auto';
  },
  // 单独给「搜索 / 抓取」的 key（留空 = 复用环境变量 DEEPSEEK_API_KEY，再没有就复用模型配置里那把）。
  deepseekWebKey: (raw) => (typeof raw === 'string' ? raw.trim() : ''),
};

export const CONFIG_KEYS = Object.keys(SETTINGS_READERS);

/** 独立端（CLI / MCP）的默认设置：纯对象，不碰 schemastery，也不用设置页。 */
export function defaultSettings(overrides = {}) {
  const source = overrides !== null && typeof overrides === 'object' ? overrides : {};
  const snapshot = {};
  for (const key of CONFIG_KEYS) snapshot[key] = SETTINGS_READERS[key](source[key]);
  return snapshot;
}
