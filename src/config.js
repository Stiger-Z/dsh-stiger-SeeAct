/**
 * config.js — 插件设置（插件页「组件行 → 配置」由它生成）。
 *
 * **每个字段都必须 `.volatile()`**：宿主用 `volatileForm(schema)` 生成配置表单，
 * 一个 volatile 都没有时它返回 `undefined`，配置页打不开；而且 volatile 的语义正好是我们要的
 * —— 改值只更新引用、不重挂插件，保存后立即生效（读设置在每次调用时取值，不拍快照）。
 */
import z from '@deepseek-ai/schemastery';
// 画质档位 + 字段归一表的真源在 core（0.19.0 抽取）：core 不许 import 本文件（它依赖 @deepseek-ai/schemastery），
// 方向只能是 core → DSH 侧，所以 QUALITIES / SETTINGS_READERS 放在 src\core\settings.mjs，这里转出口。
// 独立端（CLI / MCP）没有设置页，直接用同一份表算默认值（defaultSettings），两边只有这一处定义。
import { CONFIG_KEYS, QUALITIES, SETTINGS_READERS } from './core/settings.mjs';

/** 画质档位：见 see-now 的 tiers（拼图宽度 / 每图素对应多少屏幕像素）。 */
export { QUALITIES, CONFIG_KEYS };

/** 字段归一器：schema 已校验过一轮，这里兜「没传 config / 字段缺失 / 自检直调」几种情况。 */
const FIELD_READERS = SETTINGS_READERS;

/** 拆开 volatile 包装（宿主给的是 cosmokit 引用 `{ get() }`，自检给的是裸值）。 */
export function unwrapConfigValue(raw) {
  if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') {
    try {
      return raw.get();
    } catch {
      return undefined;
    }
  }
  return raw;
}

/** 一次性快照（日志/自检用；运行期要读当前值请用 {@link liveSettings}）。 */
export function normalizeConfig(input) {
  const source = input !== null && typeof input === 'object' ? input : {};
  const snapshot = {};
  for (const key of CONFIG_KEYS) snapshot[key] = FIELD_READERS[key](unwrapConfigValue(source[key]));
  return snapshot;
}

/**
 * 活设置：每次读属性都重新从 volatile 引用取值，设置页保存后不用重启。
 *
 * `overrides`（0.66.0）：一层「先看这里」的即时覆盖 —— 用户在自己的开关里改了值，
 * 不管写盘成没成，**这次运行内**立刻按新值走（写盘只是让它下次启动还算数）。
 * 没传就用裸 config；传了也只挡住它声明过的键，其余照旧读 config。
 */
export function liveSettings(input, overrides = null) {
  const source = input !== null && typeof input === 'object' ? input : {};
  const patch = overrides !== null && typeof overrides === 'object' ? overrides : null;
  const live = {};
  for (const key of CONFIG_KEYS) {
    Object.defineProperty(live, key, {
      enumerable: true,
      configurable: true,
      get: () =>
        patch !== null && Object.prototype.hasOwnProperty.call(patch, key)
          ? FIELD_READERS[key](patch[key])
          : FIELD_READERS[key](unwrapConfigValue(source[key])),
    });
  }
  return live;
}

export const Config = z.object({
  /** 拼图档位：low 798 宽（≈2.4 屏幕px/图素，最省 token）。 */
  quality: z.string().default('low').description('抓屏画质档位：low / standard / high / ultra').volatile(),
  /** 抓屏帧率；12 够看出变化，再高只费 CPU。 */
  fps: z.number().default(12).description('抓屏帧率（1~30，默认 12）').volatile(),
  /**
   * 动作后默认要不要顺手看一眼屏幕。
   * 0.86.0 默认**关**：每个动作多等 0.7–1.7 s，一场 40 步就多出半分钟以上；连做几步再 `see` 核对一次更划算。
   * 例外：**盲坐标点击**（没有 id / name / ocr 锚点，只给了 x/y）仍然默认验证 —— 那一下点空的风险最高。
   */
  verifyByDefault: z.boolean().default(false).description('动作后默认自动验证屏幕是否变化（默认关；盲坐标点击例外，仍然验证）').volatile(),
  /** 验证窗口：动作后最多等多久的变化。 */
  verifyMs: z.number().default(350).description('动作后等待变化的时间（毫秒，默认 350）').volatile(),
  /** 采集空闲多久自动停（0 = 不停）。 */
  idleStopSec: z.number().default(180).description('采集空闲多少秒后自动停止（0 = 不自动停）').volatile(),
  /** UIA 单次调用超时。 */
  engineTimeoutMs: z.number().default(8000).description('UI Automation 单次调用超时（毫秒）').volatile(),
  /** 后台预热后端（PowerShell + UIA 冷启动实测 7.2 s，预热后第一个动作不再等）。 */
  warmStart: z.boolean().default(true).description('启动后后台预热桌面引擎和提示层（默认开；关掉可省两个常驻 PowerShell 进程，代价是第一个动作多等 5–7 秒；0.11.17 起有工具级门时改成 gui open 之后才预热）').volatile(),
  /** 工具级门（0.11.17）：插件常开、三个重工具默认收起，只留入口工具 gui。 */
  toolGate: z.boolean().default(true).description('工具级门：插件常开，see / act / browser 默认对每个 agent 收起（只留入口工具 gui，约 150 token/步），模型调 gui open 才出现；关掉则退回归宿不支持时的老行为').volatile(),
  /** 词表只 inject 提示（0.11.18）：命中能力词时在关态口径后面加一句 ≈15 token 的提示，不自动开门。默认关。 */
  keywordHint: z.boolean().default(false).description('词表提示：用户这步的话里有「截图 / 点击 / 窗口 / 浏览器」这类能力词时，在关态口径后加一句提示（≈15 token），提醒模型判一下要不要 gui open；**不自动开门**。默认关，等开门日志里出现「该开没开」再开').volatile(),
  /** 审批层（0.23.0；0.36.0 起在 DSH 里真有人点）：不可逆动作（付款/删除/改权限/保存提交/退出）在派发前先停一下，等人点头。默认关。 */
  approvals: z.boolean().default(false).description('审批层：付款 / 删除 / 改权限 / 保存提交 / 退出这类不可逆动作先不执行，在输入框上方弹一张卡等点「允许」（40 秒不点就按不做处理）；默认关').volatile(),
  /** 会话级自动关闭：开了只在用它的那段活里开着，会话结束/换新会话时自己 set_bundle false。 */
  sessionScope: z.string().default('session').description('会话级自动关闭：session = 会话结束或换新会话时自动关掉本插件（推荐，省下一次次手动收尾）；keep = 一直开着不自动收').volatile(),
  /** 覆盖 ffmpeg 位置（留空 = 自动找）。 */
  ffmpegPath: z.string().default('').description('ffmpeg 可执行文件绝对路径（留空自动查找）').volatile(),
  /** 覆盖 windows-uia.ps1 位置（留空 = 本包内或 dsh-computer-use-win 里找）。 */
  psPath: z.string().default('').description('windows-uia.ps1 绝对路径（留空自动查找）').volatile(),
  /** 认字引擎（0.51.0）：见 core\settings.mjs 的 OCR_ENGINES。 */
  ocrEngine: z.string().default('auto').description('认字引擎：auto = 随包 PP-OCR 齐就用它、不齐退系统 OCR（推荐）；paddle = 只用 PP-OCR，缺件或出错直接报；system = 只用 Windows 自带 OCR').volatile(),
  /** 操作提示层：真碰屏幕时在屏幕上画蓝框 + 指针。 */
  overlay: z.boolean().default(true).description('操作时在屏幕上画蓝框和鼠标指针（默认开）').volatile(),
  /** 提示层停留时长。 */
  overlayTtlMs: z.number().default(900).description('蓝框停留时间（毫秒，200~5000，默认 900）').volatile(),
  /** 按 Esc 断开控制（和 dsh-computer-use-win 同一套手感）。 */
  esc: z.boolean().default(true).description('允许按 Esc 断开桌面控制（默认开）').volatile(),
  /** Esc 有效窗口：每个写动作前续期，过期就不再拦。 */
  escArmMs: z.number().default(45000).description('Esc 停止键的有效窗口（毫秒，5000~600000，动作时自动续期）').volatile(),
  /** 屏幕顶部「按 Esc 终止」横幅显示多久（0 = 不显示横幅，Esc 监听照旧）。 */
  escBannerMs: z.number().default(15000).description('屏幕顶部 Esc 提示横幅的停留时间（毫秒，0~600000；每次写动作自动续期，0 = 不显示横幅）').volatile(),
  /** Esc 之后多久自动恢复（默认 0 = 等用户下一条消息）。 */
  escResumeSec: z.number().default(0).description('按 Esc 后多少秒自动恢复控制（0 = 等用户下一条消息）').volatile(),
  /** 浏览器通道（browser 工具）：可执行文件。 */
  browserPath: z.string().default('').description('浏览器可执行文件绝对路径（留空自动找 Edge，再找 Chrome）').volatile(),
  /** 调试端口：0 = 每次自动挑一个空闲端口；非 0 = 固定端口（也用来接管已开的调试浏览器）。 */
  browserPort: z.number().default(0).description('浏览器调试端口（0 = 自动挑空闲端口；填固定端口可接管已开的调试浏览器）').volatile(),
  /** 插件自己的浏览器 profile 目录（登录态存在这里，别指向系统默认 profile）。 */
  browserProfile: z.string().default('').description('浏览器 profile 目录（留空用 %LOCALAPPDATA%\\dsh-seeact-browser）').volatile(),
  /** 0.67.0：无头模式撤掉（用户定：浏览器一律可见，动作前抬到前台并复核；抬不上来就拒动）。 */
  /** CDP 单次命令超时。 */
  browserTimeoutMs: z.number().default(30000).description('浏览器单次命令超时（毫秒，2000~120000，默认 30000）').volatile(),
  /** 桌面租约（0.52.0）：同一台机器同一时刻只许一个进程驱动键鼠。 */
  desktopLease: z.string().default('queue').description('桌面被另一份见行占着时：queue = 排队等（默认）／reject = 立刻回 BUSY_QUEUED').volatile(),
  desktopLeaseWaitMs: z.number().default(3000).description('排队最多等多久（毫秒，200~300000，默认 3000；对方在连续动作时会一直续租约，等更久基本等于干等）').volatile(),
  desktopLeaseIdleMs: z.number().default(20000).description('握着桌面空闲多久让给下一个（毫秒，0~600000，默认 20000；0 = 每次调用完就放）').volatile(),
  /** 接管阈值（0.65.0）：同一个动作连试几次都失败就停下来交给人。 */
  handoverAfter: z.number().default(3).description('同一个动作连试几次都没成，就回 HANDOVER_REQUIRED 停下交给人（2~10，默认 3）').volatile(),
  /**
   * 打字守卫（0.95.0）：你在输入框里打字时，见行不许把别的窗口抬到前面、不许发真实输入。
   * 默认**开** —— 抢一次焦点，正在打的字就丢了。只影响「要前台/要真实输入」的动作；
   * 后台动作（按元素 id 的 UIA invoke / PostMessage）照常做。确实要现在切前台，动作里加 force:true。
   */
  typingGuard: z.boolean().default(true).description('打字守卫：你在输入时，见行不抢前台、不往窗口里打字（默认开；按元素 id 的后台动作照常）').volatile(),
  /** 你停手多久之后才允许切前台/发输入（默认 1.2 秒）。 */
  typingGuardQuietMs: z.number().default(1200).description('打字守卫：键鼠停多久才算「你不在打字」再动手（200~10000 毫秒，默认 1200）').volatile(),
  /** 正在打字时最多等你多久（默认 2.5 秒；等不到就回 USER_TYPING，什么都不做）。 */
  typingGuardWaitMs: z.number().default(2500).description('打字守卫：发现你在打字时最多等多久（0~60000 毫秒，默认 2500；0 = 立刻回 USER_TYPING 不等）').volatile(),
  /**
   * 小窗（0.64.0；2.19.0 起默认 off）：执行 see / act / browser 时把 DSH 主窗口缩成贴边置顶小窗。
   * 为什么默认不缩：2026-12-07 用户定「默认见行常开、小窗关」，可当时只把本机 profile 改成 off，
   * 代码默认还是 auto —— 别人新装的插件按 schema 默认走，一动窗口就自己缩起来
   * （2026-12-14 用户：「其他安装了见行插件版的还是会自动小窗运行」）。要缩的人显式设 auto。
   */
  miniWindow: z.string().default('off').description('执行桌面动作时自动缩成贴边置顶小窗：off = 不缩（默认）；auto = 缩（屏幕让出来、小窗还在）').volatile(),
  miniWidth: z.number().default(520).description('小窗宽度（逻辑像素，520~4000；520 是桌面端自己声明的最小值，更小会被它挡回来）').volatile(),
  miniHeight: z.number().default(600).description('小窗高度（逻辑像素，600~4000；600 是桌面端自己声明的最小值）').volatile(),
  miniIdleSec: z.number().default(20).description('停手多少秒后还原窗口（3~600，默认 20；每次动作都会续期）').volatile(),
  miniSnap: z.string().default('right-bottom').description('小窗贴哪个角：right-bottom（默认）/ right-top / left-bottom / left-top').volatile(),
});
