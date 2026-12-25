/**
 * agent 配置 —— 独立版「大脑」接哪家模型。
 *
 * 存 `<状态目录>\agent.json`（分发版 = `<安装目录>\data\`，源码/插件 = `%LOCALAPPDATA%\SeeAct`），
 * 和 `license.key` / `trial.json` 放一起：整个安装文件夹拷走，配置也跟着走。
 *
 * 取值顺序：**环境变量 > 文件 > 默认值**
 *   SEEACT_API_KEY / SEEACT_BASE_URL / SEEACT_MODEL
 *
 * ⚠ apiKey 是**明文**存的（与各家 CLI 工具一致）。agent.json 在 `data\` 里，不在分发包里、
 * 不进 git；要更稳就用环境变量，或把 `data\` 放加密盘。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { backUp } from '../core/durable-state.mjs';
import { DEFAULT_PERMISSION, normalizePermissionMode } from '../core/permission-modes.mjs';
import { stateDir } from '../license/license.mjs';
import { UPDATE_CHANNELS } from './update.mjs';
// 渠道 id 只有一份真源（`agent\update.mjs`）：这里按它校验，界面按它列三档，免得两边各写一套字符串。
const UPDATE_CHANNEL_IDS = UPDATE_CHANNELS.map((one) => one.id);

export const AGENT_DEFAULTS = {
  /**
   * 这一套配置怎么调模型（0.82.0）：
   *   `api`  = 普通一家（baseUrl + key + model，老行为，默认）；
   *   `free` = 免费池（`src\free\`）：baseUrl/key 留空，model = `auto`，由池子按顺序轮换各家免费源。
   */
  kind: 'api',
  /** DeepSeek 官方：OpenAI 兼容，base 不要带 /v1（拼出来是 `<base>/chat/completions`） */
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  /**
   * 单次任务最大步数（1.1.16 起默认 200；0.35.5–1.1.15 是 40）：
   * 40 是按「七单一链顺利 21 步」定的，但 2026-11-21 实测见行第一轮跑到 199 个动作、
   * 单据刚保存就被截断，提交 / 审核 / 下推一个都没做 —— 默认 40 等于每次都靠人去改。
   * 0.96.1 起不设上限（下限仍是 1）；1.1.16 起默认 200，跑太久仍由墙钟预算兜底。
   * 1.1.36 起 **0 = 不设上限**（用户 2026-11-26：「单次任务最大步数改成 0 就是不设上限」）——
   * 以前填 0 会被界面当成「没填」回落 200，现在 0 是一个有意义的值：不数步，只留墙钟兜底。
   */
  maxSteps: 200,
  temperature: 0,
  timeoutMs: 120_000,
  /**
   * 推理等级（0.80.0；0.86.0 · C2 起默认 `high` 并做「机械步降档」）：
   *
   * DeepSeek 官方口径：`low` / `high` / `max` 控制思考强度（`none` 关掉思考），**默认就是 high** ——
   * 所以这里显式写 `high` 对 DeepSeek 来说等于没变，只是让「降档」有基准可比。
   * 0.86.0 起：`effortAuto` 开着时，**接着干活的机械步**（上一步的动作全成功、不需要重新规划）
   * 自动降到 `low`，省 1–2 s/次；一旦有失败或有人的新消息就回到设定档（见 `effortForRound`）。
   * 不认这个参数的接口（本地 Ollama、部分网关）传了会 400 —— provider 会丢掉它重试一次，只记一条提示。
   */
  reasoningEffort: 'high',
  /** 机械步自动降档（0.86.0）：默认开；关掉 = 每一轮都用上面那个等级。 */
  effortAuto: true,
  /**
   * 单次回复的 token 上限（0.86.0 · C2）：以前**根本不发 `max_tokens`** —— 服务商的默认上限
   * 有的很高（一次吐几千字、白等），有的很低（长答复被切在半句上还没人知道）。
   * 现在默认 32000（0.90.1 从 8192 调高），`finish_reason:"length"` 会被循环识别并当场说清。
   *
   * 为什么从 8192 提高到 32000（2026-11-24 现场）：免费池四家全是**先思考再出字**的型号，
   * `reasoning_content` 的思考过程也计在 `max_tokens` 里 —— 8192 常常"想到 8000 就断了"，
   * 正文一个字没有，界面只剩一句「（模型没有给出答复）」，写 PPT 那种长任务直接跑空。
   * 上调的代价是刹车变松；为防「上限超过这家模型的能力」被 400 打回，
   * `provider.mjs` 现在认得这类 400，会**自动降到 8192 重试一次**（见 `isTooLargeMaxTokens`）。
   * 0 = 不传（完全交给服务商）。
   */
  maxTokens: 32000,
  /**
   * 整轮墙钟预算（0.86.0 · C6）：这一轮从开始到放弃最多花多久。
   * 为什么要有：2026-11-20 同题对比里见行有一轮空转了 13 分钟 —— 动作预算（40）还没到，
   * 人已经等不下去了。到点会**说清**为什么停、怎么放宽。
   * 1.1.36 起：默认 **2 小时**（用户 2026-11-26：「墙钟默认 2 小时」；20 分钟对填单/多单那种
   * 一单就 20 分钟出头的活太紧）；**0 = 不限**（无人值守整夜跑，人不在场时用）；
   * 上限 24 小时。设置 → 运行参数里能改，`SEEACT_WALL_CLOCK_MIN` 也能临时覆盖。
   */
  wallClockMs: 2 * 3600_000,
  /**
   * 审批层（0.24.0 起在界面上能开）：写操作先问人。
   * **默认关**（0.23.0 的产品决定，别偷偷改）：拦下来却没有人机确认链路＝把写能力憋死。
   */
  approvals: false,
  /**
   * 会话级操作权限的**新会话默认档**（2026-12-03）：`read` / `full` / `auto`。
   * 只决定「新开会话时钉哪一档」；已经存在的会话各有自己的 `permission` 事件，改这里不影响它们。
   * 默认 `full`（完全权限）—— 存量行为不变，老会话（没有 permission 事件）也按 full 算。
   * 三档语义与执行口径在 `core\permission-modes.mjs` 与本文件下方注释里；判定在 `agent\permission.mjs`。
   * 没有「工作区内修改」：这一档要人先选工作目录（DSH 的概念），且见行没有 OS 沙箱，做了也是假安全。
   */
  permissionDefault: 'full',
  /**
   * 人侧总闸（1.1.21）：`true`（默认）= 它能动键鼠；`false` = **人按住了**。
   * 按住之后 `act` / `browser` 里会动桌面与别人窗口的动作一律回 `USER_LOCKED`，
   * 只读的看屏（see）/ 读文件 / 检索 / todo 照常 —— 全拦住等于让它瞎猜。
   * 落 `agent.json`：按住了重启也还按着（和插件的胶囊开关不一样，那个只管一次宿主运行）。
   * 环境变量 `SEEACT_DESK_SWITCH=off` 临时按住（无人值守 / 批处理里很有用）。
   */
  deskSwitch: true,
  /**
   * 语音输入热键（0.35.0）：壳子（installer\shell）注册这个全局热键，按下就开始听写。
   * 外接麦克风（优篮子 Vibe Key 这类把按键模拟成键盘的设备）配成发这个组合键即可。
   * 空串 = 关掉语音输入。
   */
  voiceHotkey: 'Ctrl+Alt+Space',
  /**
   * 云端语音转写兜底（B4，2026-12-14）：Windows 自带听写认不准 / 认不出时，把这一段录音丢给
   * 一个 OpenAI 兼容的 `/audio/transcriptions` 再转一遍。**默认关**（没配就不该上传任何东西）。
   * 地址 / 密钥空着就沿用主模型那套；模型名各家不同，必须显式填（如 `whisper-1`）。
   * 口径与错误话术在 `agent\voice.mjs`。
   */
  voiceCloud: false,
  voiceBaseUrl: '',
  voiceApiKey: '',
  voiceModel: '',
  /**
   * 更新渠道与远程配置快照（B5，2026-12-14）：照 DSH 0.3.0 的「正式版 / 开发版 / 每日构建」+ 远程配置缓存。
   * `updateChannel` 只影响「拿哪一档跟本机比」，不改程序行为；`updateUrl` **默认空 = 一个字节都不出网**，
   * 填了才去拉一份快照落盘（`update\config.json`），启动先读旧的、旧了再后台刷。
   * 口径与话术在 `agent\update.mjs`。
   */
  updateChannel: 'stable',
  updateUrl: '',
  /**
   * 远程知识源（票 10）：持久配置只存服务地址、账号显示名与「仅远程模式」开关。
   * 口令和会话 token 只在系统凭据存储（`kb-remote-session.dat` 的密文），永远不进 agent.json。
   */
  remoteUrl: '',
  remoteAccount: '',
  remoteOnly: false,
  /**
   * 打字守卫（0.95.0，2026-12-04 起这三项进了设置页）：
   * 人要抢前台/发真实输入的那一步，先看人是不是正在用键鼠 —— 是就等，等不到回 `USER_TYPING`
   * （**没抬窗、没发一个键**）。`quietMs` = 键鼠停多久才算「没在打字」，`waitMs` = 最多等多久。
   *
   * 语义别搞反：quietMs 调**大** = 更保守（更容易判成「人在打字」，更不抢）；waitMs 调大 = 更耐心。
   * 以前只在插件侧生效、独立版改不了，用户当场指出「设置页摆着没生效」；现在两边同源。
   */
  typingGuard: true,
  typingGuardQuietMs: 1200,
  typingGuardWaitMs: 2500,
  /**
   * 「录屏教学」录多久（0.49.0）：默认 5 分钟。以前写死 60 秒 —— 点开单据、填几行、再保存根本不够，
   * 用户提了「录一遍时间太短了」（当时叫「录一遍」，0.49.0 起改名「录屏教学」）。这里是**活的默认值**：界面右上「录屏教学」不带 seconds 时按它录，
   * CLI `seeact teach` 不带 `--seconds` 也按它录；10 秒起，**不设上限**（0.96.1 起；`act learn` 那条路另有 10 分钟上限）。
   */
  recordSeconds: 300,
  /**
   * 场景技能「到限自动归档」看哪些来源（2026-11-26）。
   * 用户口径（终版）：生命周期只管「会话里自己沉淀的」，**默认只让会话技能与会话沉淀参与**；
   * 知识包默认**不**参与（导入的知识包不该被机器悄悄归档），要参与就在设置里勾上。
   * 三个值：`auto` 会话沉淀 / `manual` 会话技能 / `kb` 知识包。
   */
  archiveOrigins: ['auto', 'manual'],
  /**
   * 两个期限（2026-11-26，都做成设置项）：
   *   `draftTtlDays`     —— 草稿多久没被用到就清掉（只对 `auto` 草稿；默认 5 天）；
   *   `archiveAfterDays` —— 正式技能多久没被用到就归档（只标归档、不删正文；默认 365 天）。
   * 用户原话：「不是一年没用自动归档，应该是到限自动归档，因为 5 天和 1 年这个你不是给我参数让我改了么」。
   */
  draftTtlDays: 5,
  archiveAfterDays: 365,
  /**
   * 上下文注入（0.63.0）：
   * `agents` 默认开 —— 本机 `AGENTS.md`（项目 / 用户级规矩）拼进系统提示；没有这个文件就一行都不加，提示词逐字不变。
   * `agentsBudget` 是那段最多多少**字符**（超了写「已省略 N 字符」，不硬塞）。
   */
  agents: true,
  agentsBudget: 4000,
  /**
   * 会话历史回放（0.85.8）：以前每句话都只带「系统提示 + 这一句」发给模型，界面上说「A」它接不住，
   * 问「刚才那个数」它答「这是我们对话的第一条消息」。现在把这一会话说过的话 / 做过的动作压成几条
   * 消息接在系统提示后面。
   *   `history` 默认开；`false` 是彻底关（调试「它是不是被上下文带偏了」时用）。
   *   `historyBudget` 是历史那段最多多少**字符**（1000–60000）：超了就从最老的一轮开始丢，
   *   绝不切半句话。12000 字符 ≈ 6–8k token，跟系统提示一起仍在主流窗口内。
   */
  history: true,
  historyBudget: 12000,
  /**
   * 上下文压缩（0.96.x · 照 DSH 0.3.0 的 `/compact`）：跨轮历史有 `historyBudget` 管，
   * 但**同一轮里** 200 步的回执会把窗口撞满 —— 到线就把最老那一大段换成模型摘要
   * （原文仍留在会话 jsonl 里，界面一行「已压缩」可点开看；工具对绝不会被劈开）。
   *   `contextWindow` 估算窗口（token，8000–2000000）。默认 128000（主流云模型都在 128k 以上）；
   *                  本地小模型用 `SEEACT_CONTEXT_WINDOW=32768` 或在这里改小；
   *   `compactAt`    到窗口的几成开始压（0.75 = 给后面还要长的回执留四分之一）。
   */
  contextWindow: 128000,
  compactAt: 0.75,
  /**
   * 看图预算（0.86.0，形状照 DSH）：**不按「一轮 4 张」卡**，按「一次请求最多留几张」算。
   *   `vision`       默认开；`false` 或 `SEEACT_VISION=0` 是彻底不附图（只剩文字回执）。
   *   `visionImages` 张数高水位（默认 600，对齐 DSH 的 `maxImagesPerRequest`）。
   *   `visionImageMB` 字节高水位（base64 之后，默认 20 MB，对齐 DSH 的内联回退预算）。
   * 超了就把**最老**的图换成一行占位（带原图路径），最新的永远发 —— 模型始终看得见当前画面。
   * 张数给大是因为真正卡住的是字节；20 MB 配 1568 长边 JPEG（实测单张 data URL 202–425 KB）约能留 49–105 张。
   */
  vision: true,
  visionImages: 600,
  visionImageMB: 20,
  /**
   * 联网通道（0.81.0）：DeepSeek 的 `/v1/tools/search` 与 `/v1/tools/fetch` **2026-11 实测不要钱**，
   * 但它哪天开始按次计费谁也不知道 —— 所以给两格开关：
   *   `auto`（默认）= 有 key 就用 DeepSeek，没 key / 它失败退回原来那条免费路（Bing / 纯 HTTP）；
   *   `free`        = 只用免费那条（搜索 Bing、抓取纯 HTTP），一个 DeepSeek 的请求都不发。
   * 存的是 `auto` / `free` 两档（界面就一个下拉），核心层展开成「搜索 provider / 抓取 via」。
   */
  webSearch: 'auto',
  webFetch: 'auto',
  /**
   * 多套模型配置（0.80.0）：一个客户常在几家之间换着用（官方 DeepSeek 便宜、方舟出字快、
   * 本地 Ollama 不上网），每次换都要把地址/key/模型名重填一遍不现实。
   *
   * 口径：`profiles` 只是「清单」，**顶层的 baseUrl / apiKey / model 永远是当前生效那一套的镜像** ——
   * agent 侧的 readConfig() 读法一个字都不用改，切换时由服务端把镜像同步过去。
   * `profileId` 指向 profiles 里的哪一条；空串 = 当前是「自定义」（不属于任何一条，老配置就是这个状态）。
   */
  profiles: [],
  profileId: '',
  /**
   * 型号级的推理等级记忆（0.80.4，照 DSH）：**等级跟着型号走，不跟着套走** ——
   * 一个客户在 deepseek-v4-pro 上设「最大」，切到 deepseek-v4-flash 时该回到 flash 自己的默认（High），
   * 而不是把 pro 的「最大」一起带过去；切回 pro 时他设过的「最大」还在。
   * 形状：`{ '<型号>': 'none' | 'low' | 'high' | 'max' }`，型号为空/超长的条目在归一化时丢掉。
   */
  modelEfforts: {},
  /**
   * 模型能力表（2026-11-27）：键 `<baseUrl>|<model>`，值 = 这个模型**真实有哪些档**
   * （`efforts` / `defaultEffort` / `canDisable` / `field` / `source`）。
   * 来源三档：WorkBuddy 目录声明、内置表按 model id 认、兜底四档；端点 400 拒过的记 `source:'rejected'`。
   * 老配置没有这个字段 = 空表 → 全走内置/兜底，行为与之前一致。
   */
  modelAbility: {},
};

/** 最多存几套（再多就是把人绕晕，也把 agent.json 撑大）。 */
export const PROFILES_MAX = 12;

/** 推理等级的合法值（空串 = 不传，交给服务商默认）。 */
export const EFFORT_VALUES = ['', 'low', 'high', 'max', 'none'];

/** 菜单里给人选的四档（照 DSH：Off / Low / High / Max；Off 就是关思考，发 none）。 */
export const EFFORT_CHOICES = ['none', 'low', 'high', 'max'];

/** 把任意输入收成合法等级，不认识的一律当「不传」。 */
export function normalizeEffort(value) {
  const text = String(value ?? '').trim().toLowerCase();
  // 老配置里可能写着 off / minimal / medium（别家界面的叫法），收成我们认的
  if (text === 'off' || text === 'minimal') return 'none';
  if (text === 'medium') return 'high';
  return EFFORT_VALUES.includes(text) ? text : '';
}

/**
 * 上游（WorkBuddy 目录 / 别家接口）的档位名 → 见行只认的四档（2026-11-27）。
 * 为什么需要单独一个函数：`normalizeEffort` 是**用户配置**的入口，它把 minimal 收成 none 是老口径；
 * 而目录声明要尽量保住语义（minimal 是「很小」，不是「关」）。medium / xhigh 这种见行界面上没有的档，
 * 折叠到最近的（medium→high、xhigh→max）比丢掉好 —— 至少菜单里能看到「这个模型支持到最高」。
 */
export function mapUpstreamEffort(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return '';
  if (text === 'off' || text === 'none' || text === 'disabled') return 'none';
  if (text === 'minimal' || text === 'low') return 'low';
  if (text === 'medium' || text === 'high' || text === 'default') return 'high';
  if (text === 'xhigh' || text === 'x-high' || text === 'max' || text === 'maximum') return 'max';
  return '';
}

/** 四档给人看的短名（与界面胶囊 / 菜单一致）。 */
export const EFFORT_LABEL = { none: 'Off', low: 'Low', high: 'High', max: 'Max' };

/**
 * 不知道这个模型支持什么时的兜底四档（2026-11-27）。
 * 口径照 DSH / xdpool：**目录/内置声明优先**，没有声明才用这一份；返回时标 `source:'fallback'`，
 * 界面可以据此把「这家到底支不支持调档」说得含糊一点，而不是假装知道。
 */
export const FALLBACK_EFFORTS = ['none', 'low', 'high', 'max'];

/**
 * 内置模型档位表（2026-11-27）：**覆盖用户在设置页手动填的模型**。
 *
 * 为什么要有它：见行的模型绝大多数是人手填的（DeepSeek 官方、Kimi、GLM、Qwen、GPT、Claude、Gemini、
 * 某家网关转发……），这些接口没有统一的「模型目录」可读，只有一个 model id。以前所有模型共用四档，
 * 出现「给 Ollama 的模型发 high 吃 400」「Kimi 只有 low/high 也显示 Max」这类错位。
 * 这里按 model id 认得出就先声明；认不出再交给兜底四档（用户照样能选，只是标「来源：兜底」）。
 *
 * 只认见行界面上的四档（none/low/high/max），上游别家档名由 `mapUpstreamEffort` 折叠。
 * 表里**不写** `field:'none'` 的条目：判「不发」要靠真拒绝（400）或用户明确声明，不靠猜。
 */
const KNOWN_EFFORT_TABLE = [
  // DeepSeek 官方（含免费池 / 网关转发里名字带 deepseek 的）：low/high/max，none = 关思考
  { test: /(^|[/_.-])deepseek/i, efforts: ['none', 'low', 'high', 'max'], defaultEffort: 'high' },
  // Kimi / Moonshot：没有 off，只有 low/high/max
  { test: /(^|[/_.-])(kimi|moonshot)/i, efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  // 智谱 GLM：支持关思考
  { test: /(^|[/_.-])glm/i, efforts: ['none', 'low', 'high', 'max'], defaultEffort: 'high' },
  // Qwen 系（含魔搭 / 硅基流动转发）
  { test: /(^|[/_.-])(qwen|qwq)/i, efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  // Gemini 2.5（OpenAI 兼容面只认 low/high）
  { test: /(^|[/_.-])gemini/i, efforts: ['low', 'high'], defaultEffort: 'high' },
  // Claude（Anthropic 兼容面 / 中转）
  { test: /(^|[/_.-])(claude|anthropic)/i, efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  // GPT-5 / gpt-oss / o 系列（OpenAI 兼容面）
  { test: /(^|[/_.-])(gpt-oss|gpt-5|o[134])([/_.-]|$)/i, efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  // 讯飞星火 / 百度千帆 / 腾讯混元：免费档里这些型号不认 reasoning_effort，别显示假档位
  { test: /(^|[/_.-])(ernie|spark|hunyuan|hy\d)/i, efforts: [], defaultEffort: '', field: 'none' },
];

/** 按 model id 认内置声明；认不出返回 null（交给兜底）。 */
export function builtinAbilityFor(model) {
  const m = String(model || '').trim();
  if (!m) return null;
  const hit = KNOWN_EFFORT_TABLE.find((one) => one.test.test(m));
  if (!hit) return null;
  return {
    efforts: [...hit.efforts],
    defaultEffort: hit.efforts.includes(hit.defaultEffort) ? hit.defaultEffort : '',
    canDisable: hit.efforts.includes('none'),
    field: hit.field === 'none' ? 'none' : 'reasoning_effort',
    source: 'builtin',
  };
}

/**
 * 按**地址**认的档位（2026-11-27 P2）：有些家的字段形态和别家不一样，按型号名认不出来。
 *
 * 目前只有 OpenRouter：它的档位写在 `reasoning: {effort}` 对象里（不是 `reasoning_effort`），
 * 官方给的是 low/medium/high —— 见行内部四档折叠后就是 low/high（medium 由 mapUpstreamEffort 折成 high）。
 * 模型不支持这个能力时 OpenRouter 直接忽略该字段（不 400），所以这里给两档是安全的；
 * 用户想更细就在 `modelAbility` 里显式写一条（显式声明优先于这里）。
 */
const HOST_EFFORT_TABLE = [
  { host: 'openrouter.ai', efforts: ['low', 'high'], defaultEffort: 'high', field: 'reasoning' },
];

function hostAbilityFor(baseUrl) {
  const host = String(baseUrl || '').trim().toLowerCase();
  if (!host) return null;
  const hit = HOST_EFFORT_TABLE.find((one) => host.includes(one.host));
  if (!hit) return null;
  return {
    efforts: [...hit.efforts],
    defaultEffort: hit.efforts.includes(hit.defaultEffort) ? hit.defaultEffort : '',
    canDisable: false,
    field: hit.field,
    source: 'builtin',
  };
}

/** 能力表的键：`<baseUrl>|<model>`。baseUrl 尾斜杠收掉，换地址/换型号自动换键。 */
export function abilityKey(baseUrl, model) {
  return `${String(baseUrl || '').trim().replace(/\/+$/, '')}|${String(model || '').trim()}`;
}

/**
 * 规范化能力表（存盘和读盘都过一遍）：
 * - 键 ≤240 字、值必须是对象；空集合不落盘（「没声明」和「声明了空」要分得开，空的不如不留）；
 * - efforts 只留四档、去重、≤4 个；defaultEffort 必须在集合内；
 * - canDisable 只在集合含 none 时才有意义；field 只认 `reasoning_effort|none`；
 * - source 只认 declared / builtin / rejected（rejected = 端点 400 拒过，别再发）。
 */
export function normalizeModelAbility(map) {
  const out = {};
  if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
  let n = 0;
  for (const [rawKey, raw] of Object.entries(map)) {
    if (n >= 80) break;
    const key = String(rawKey || '').trim().slice(0, 240);
    if (!key || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const efforts = [];
    for (const id of Array.isArray(raw.efforts) ? raw.efforts : []) {
      const eff = normalizeEffort(id);
      if (eff && !efforts.includes(eff)) efforts.push(eff);
    }
    if (!efforts.length) {
      // 「声明这个模型没有档位」（2026-11-27 P1，用户手点「不使用档位」）：只有 field:'none' 的空集合才留 ——
      // 别的空集合照旧丢掉，免得一条垃圾条目把内置表/兜底盖住。留着它 = 菜单不画推理行 + 一个字段都不发。
      if (raw.field !== 'none') continue;
      out[key] = { efforts: [], field: 'none', source: ['declared', 'builtin', 'rejected'].includes(raw.source) ? raw.source : 'declared' };
      n += 1;
      continue;
    }
    const def = normalizeEffort(raw.defaultEffort);
    const entry = {
      efforts,
      field: ['reasoning_effort', 'reasoning', 'none'].includes(raw.field) ? raw.field : 'reasoning_effort',
      source: ['declared', 'builtin', 'rejected'].includes(raw.source) ? raw.source : 'declared',
    };
    if (def && efforts.includes(def)) entry.defaultEffort = def;
    if (raw.canDisable === true && efforts.includes('none')) entry.canDisable = true;
    out[key] = entry;
    n += 1;
  }
  return out;
}

/**
 * 当前模型真正有哪些档（2026-11-27，照 DSH 三层 + xdpool 归一）。
 *
 * 顺序：**显式声明（能力表）> 内置表（按 model id）> 兜底四档**。
 * 免费池（kind=free、且没传具体 baseUrl/model）不给档位 —— 池子按源轮换，档位该由每家源自己算，
 * 在池子那一层显示一个「全局档」只会骗人。池子里的 WorkBuddy 账号有目录声明，由 pool 自己带。
 */
export function abilityFor(config, { baseUrl, model } = {}) {
  const m = String(model ?? config?.model ?? '').trim();
  const base = String(baseUrl ?? config?.baseUrl ?? '').trim().replace(/\/+$/, '');
  if (config?.kind === 'free' && baseUrl === undefined && model === undefined) {
    return { efforts: [], defaultEffort: '', canDisable: false, field: 'none', source: 'builtin' };
  }
  const declared = config?.modelAbility && config.modelAbility[abilityKey(base, m)];
  if (declared && Array.isArray(declared.efforts)) {
    // 显式声明优先：包括「声明了空集合」（用户点了「不使用档位」）—— 它比内置规则更权威
    return { ...declared, source: declared.source || 'declared' };
  }
  const byHost = hostAbilityFor(base);
  if (byHost) return byHost;
  const builtin = builtinAbilityFor(m);
  if (builtin) return builtin;
  return { efforts: [...FALLBACK_EFFORTS], defaultEffort: 'high', canDisable: true, field: 'reasoning_effort', source: 'fallback' };
}

/** 界面菜单用的档位清单（id + 短名）；空数组 = 这家不显示推理等级这一行。 */
export function effortChoicesFor(ability) {
  const ids = ability && Array.isArray(ability.efforts) ? ability.efforts : [];
  return ids.map((id) => ({ id, name: EFFORT_LABEL[id] || id }));
}

/**
 * 这一轮实际要发给模型什么（2026-11-27）：
 *   - 声明了 `field:'none'` / 空集合 / 端点拒过 → **不带字段**（提前不发，不再等 400）；
 *   - 选的是 `none`（关思考）→ 字段值为空，由 provider 省掉这个键（xdpool 口径：不发 none、不发空串）；
 *   - 选的值不在集合里 → 用该模型默认；默认也没有 → 集合里的 high 或第一档。
 * 返回 `{ field:'reasoning_effort', value }`；value 为空 = 不发。返回 null = 整家都不发。
 */
export function effortWireFor(config, { baseUrl, model, chosen, ability: givenAbility } = {}) {
  const ability = givenAbility || abilityFor(config, { baseUrl, model });
  if (!ability || ability.field === 'none' || ability.source === 'rejected') return null;
  const pool = Array.isArray(ability.efforts) ? ability.efforts : [];
  if (!pool.length) return null;
  let effort = normalizeEffort(chosen !== undefined ? chosen : config?.reasoningEffort);
  if (!effort || !pool.includes(effort)) {
    effort = normalizeEffort(ability.defaultEffort);
    if (!effort || !pool.includes(effort)) effort = pool.includes('high') ? 'high' : pool[0];
  }
  if (!effort) return null;
  if (effort === 'none') {
    // 关思考：`reasoning_effort` 形态靠「省掉这个字段」表达（不发 none、不发空串）；
    // 对象形态（OpenRouter 的 reasoning:{effort}）没有「none」可言 —— 一个都不发。
    return ability.field === 'reasoning' ? null : { field: 'reasoning_effort', value: '' };
  }
  if (ability.field === 'reasoning') return { field: 'reasoning', value: effort };
  return { field: 'reasoning_effort', value: effort };
}

/**
 * 某个型号「自己」的默认推理等级（0.80.4；2026-11-19 用户定口径：**默认就是 high**）。
 * 2026-11-27 起多一个可选参数：有**目录/内置声明**时用声明里的默认（比如 Kimi 没有 none），
 * 没有声明（或声明没给默认）才回落到 high —— 不再按型号猜「这个是不是不思考的对话模型」：
 * 猜错比不猜更糟，用户看到 Off 会以为等级没跟着模型走。认不出这个参数的服务商由 provider 的降级兜住。
 */
export function defaultEffortFor(ability) {
  const want = normalizeEffort(ability?.defaultEffort);
  const pool = ability?.efforts;
  const list = Array.isArray(pool) ? pool : [];
  if (want && (!list.length || list.includes(want))) return want;
  if (list.length && !list.includes('high')) return list[0];
  return 'high';
}

/**
 * 整轮墙钟预算（0.86.0 · C6）：默认 2 小时（1.1.36 起；此前 20 分钟），夹在 1 分钟–24 小时。
 * **0 = 不限**（1.1.36，用户 2026-11-26：晚上要它整晚跑完）—— 返回 0，由 loop 自己跳过护栏；
 * 不返回 Infinity 是怕它漏进 JSON/日志里变成 null。
 * `SEEACT_WALL_CLOCK_MIN` 按**分钟**覆盖（批处理 / 定时任务里很有用；填 0 同样表「不限」）——
 * 显式传 `envMinutes` 时用它，不传就读环境变量。台架靠这个参数验「环境变量真的生效」，不用改进程环境。
 */
export function normalizeWallClock(ms, envMinutes = process.env.SEEACT_WALL_CLOCK_MIN) {
  const fallback = 2 * 3600_000;
  const raw = String(envMinutes ?? '').trim();
  if (raw !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 0) {
    const minutes = Number(raw);
    return minutes === 0 ? 0 : clampInt(minutes * 60_000, 60_000, 24 * 3600_000, fallback);
  }
  if (Number(ms) === 0) return 0; // 0 = 不限：别被下面的下限夹成 1 分钟
  return clampInt(ms, 60_000, 24 * 3600_000, fallback);
}

/**
 * 某一轮该用哪个推理等级（0.86.0 · C2「分级」；2026-11-27 加能力检查）。
 *
 * 为什么分级：一场 GUI 活在模型那边其实是两种轮次混着的 ——
 *   ① **规划轮**（人刚说完话、或上一步失败了要重新想）：值得让它多想，用设定档；
 *   ② **机械轮**（照着上一步的计划继续做，刚才的动作全成功）：想得再多也不改变动作，
 *      却实打实多花 1–2 s。这一种降到 `low`。
 * 2026-11-27：降档**只降到这个模型真有的档**（Kimi 没有 `none`、GLM 没有 `max` 时不硬塞），
 * 而且设定档本身不在集合里时先回落该模型的默认 —— 否则等于把上一个模型的档位带过来。
 * `lastRoundOk` 只认「上一轮所有动作都成功」；有一条失败就当规划轮，别在出错的时候省思考。
 * 人插话（`steer`）会让下一轮重新算成规划轮（循环里把 `lastRoundOk` 置回 null）。
 * `effortAuto:false` / `SEEACT_EFFORT_AUTO=off` = 不分级，每轮都用设定档。
 */
export function effortForRound({ config, step, lastRoundOk, ability }) {
  const eff = ability || abilityFor(config);
  const pool = Array.isArray(eff?.efforts) ? eff.efforts : [];
  const base = normalizeEffort(config?.reasoningEffort) || defaultEffortFor(eff);
  // 设定档该模型没有（比如上一个模型设的 max 带到只有 low/high 的模型上）：先回落，不硬带
  const usable = pool.length && !pool.includes(base) ? defaultEffortFor(eff) : base;
  if (config?.effortAuto === false) return usable;
  if (!pool.length) return usable;
  const mechanical = Number(step) > 1 && lastRoundOk === true;
  if (!mechanical) return usable;
  if (usable === 'high') return pool.includes('low') ? 'low' : usable;
  if (usable === 'max') return pool.includes('high') ? 'high' : usable;
  return usable; // low / none 已经是最省的，不动
}

/** 规范化型号级等级表：型号截到 120 字、等级收成合法值，空型号/空等级丢掉。 */export function normalizeModelEfforts(map) {
  const out = {};
  if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
  let n = 0;
  for (const [rawModel, rawEffort] of Object.entries(map)) {
    const model = String(rawModel || '').trim().slice(0, 120);
    const effort = normalizeEffort(rawEffort);
    if (!model || !effort) continue;
    out[model] = effort;
    if (++n >= 60) break;
  }
  return out;
}

/**
 * 切到某个型号时该用哪个等级：**用户给这个型号设过就用他的**，没设过就用型号自己的默认。
 * `given` 是这次请求显式给的等级（比如点推理菜单选了一档），给了就以它为准。
 * 2026-11-27：用户记忆里的档如果这个模型没有（换了型号 / 目录声明变了），回落到该模型默认，
 * 不把上一个模型的「最高」带到一个只支持两档的模型上。
 */
export function resolveEffortForModel(config, model, given) {
  if (given !== undefined) return normalizeEffort(given);
  const m = String(model || '').trim();
  const map = normalizeModelEfforts(config?.modelEfforts);
  const ability = abilityFor(config, { model: m });
  const pool = Array.isArray(ability.efforts) ? ability.efforts : [];
  const remembered = m && map[m] ? map[m] : '';
  if (remembered && (!pool.length || pool.includes(remembered))) return remembered;
  const def = normalizeEffort(ability.defaultEffort) || defaultEffortFor(ability);
  if (def && (!pool.length || pool.includes(def))) return def;
  return pool.length ? pool[0] : def;
}

/**
 * 规范化 profiles：丢掉写坏 / 撞 id / 空地址的条目，字段都收成字符串。
 * 存盘和读盘**都调用它** —— 磁盘上的老文件可能被手改过，读出来也得是能用的形状。
 */
export function normalizeProfiles(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  const seen = new Set();
  for (const raw of list.slice(0, PROFILES_MAX)) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim().replace(/[^\w-]/g, '').slice(0, 48);
    if (!id || seen.has(id)) continue;
    const name = String(raw.name || '').trim().slice(0, 40);
    const baseUrl = String(raw.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
    const model = String(raw.model || '').trim().slice(0, 120);
    const apiKey = String(raw.apiKey || '').trim();
    // 免费池那套没有 baseUrl/key（0.82.0）：留着 kind，切到它时顶层 kind 跟着变，聊天才走池子
    const kind = raw.kind === 'free' ? 'free' : 'api';
    if (!baseUrl && !name && kind !== 'free') continue;
    seen.add(id);
    // 0.84.1：这一套**永远**不该带地址/key/型号 —— 0.84.0 之前在设置页按过保存，它被顺手写成
    // DeepSeek 的地址 + 型号，模型菜单于是把 DeepSeek 那三款列在「免费池」下面（用户截图：
    // 免费池的模型错了）。型号偏好改存 free.json（池子自己挑哪家），这一条恒为 auto。
    const pool = kind === 'free';
    out.push({
      id,
      name: name || baseUrl || '免费池',
      baseUrl: pool ? '' : baseUrl,
      model: pool ? 'auto' : model,
      apiKey: pool ? '' : apiKey,
      kind,
      effort: normalizeEffort(raw.effort),
    });
  }
  return out;
}

export const CONFIG_KEYS = [
  'apiKey', 'baseUrl', 'model', 'maxSteps', 'temperature', 'timeoutMs', 'approvals', 'permissionDefault', 'deskSwitch', 'voiceHotkey',
  'voiceCloud', 'voiceBaseUrl', 'voiceApiKey', 'voiceModel',
  'updateChannel', 'updateUrl', 'remoteUrl', 'remoteAccount', 'remoteOnly',
  'typingGuard', 'typingGuardQuietMs', 'typingGuardWaitMs',
  'recordSeconds', 'archiveOrigins', 'draftTtlDays', 'archiveAfterDays',
  'agents', 'agentsBudget', 'profiles', 'profileId', 'reasoningEffort', 'effortAuto', 'maxTokens', 'wallClockMs', 'modelEfforts', 'modelAbility',
  'webSearch', 'webFetch', 'kind', 'history', 'historyBudget', 'contextWindow', 'compactAt', 'vision', 'visionImages', 'visionImageMB',
];

/**
 * 联网通道归一（0.81.0）：只认 `auto` / `free` 两档。
 * 以前存过 `deepseek` / `bing` / `http` 这种细档的也认（见 `webProvider()`），别把老值当坏值丢掉。
 */
export function normalizeWebChannel(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (['free', 'off', 'none', 'bing', 'http'].includes(text)) return 'free';
  if (['deepseek', 'auto', 'on'].includes(text)) return 'auto';
  return 'auto';
}

/** 搜索通道（0.81.0）：设置里的两档 → core 认的 `auto|deepseek|bing`。 */
export function webSearchProvider(config) {
  return normalizeWebChannel(config?.webSearch) === 'free' ? 'bing' : 'auto';
}

/** 抓取通道（0.81.0）：设置里的两档 → core 认的 `auto|http|deepseek`。 */
export function webFetchVia(config) {
  return normalizeWebChannel(config?.webFetch) === 'free' ? 'http' : 'auto';
}

/**
 * 场景技能「到限自动归档」管哪些来源（2026-11-26；标签与默认值按用户当天纠正改过）。
 *
 * 三个值 `auto` / `manual` / `kb`。**默认只管 `auto` + `manual`**（会话沉淀 + 会话技能）——
 * 用户口径：「默认会话技能和会话沉淀都要自动归档」；知识包是导入的现成资料，要不要到限归档由人自己勾。
 * 显式给空数组 = 一个都不自动归档（人自己按「归档」才动）—— 这和「没配过」必须是两种结果，
 * 所以先判 `Array.isArray`，别让空数组掉回默认。
 * 认不出的写法（拼错的词）回默认两项，别因为一个笔误让整个自动归档停摆。
 */
export const ARCHIVE_ORIGIN_CHOICES = ['auto', 'manual', 'kb'];
/** 默认只有「会话技能」和「会话沉淀」到限自动归档；知识包要人自己勾（2026-11-26 用户口径）。 */
export const ARCHIVE_ORIGINS_DEFAULT = ['auto', 'manual'];
export function normalizeArchiveOrigins(value) {
  if (Array.isArray(value)) {
    const list = value.map((one) => String(one).trim().toLowerCase()).filter(Boolean);
    if (!list.length) return [];
    if (list.includes('all') || list.includes('*')) return [...ARCHIVE_ORIGIN_CHOICES];
    const picked = ARCHIVE_ORIGIN_CHOICES.filter((one) => list.includes(one));
    return picked.length ? picked : [...ARCHIVE_ORIGINS_DEFAULT];
  }
  const text = String(value ?? '').trim();
  if (!text) return [...ARCHIVE_ORIGINS_DEFAULT];
  const list = text.split(/[\s,，]+/).map((one) => one.toLowerCase()).filter(Boolean);
  if (list.includes('all') || list.includes('*')) return [...ARCHIVE_ORIGIN_CHOICES];
  const picked = ARCHIVE_ORIGIN_CHOICES.filter((one) => list.includes(one));
  return picked.length ? picked : [...ARCHIVE_ORIGINS_DEFAULT];
}

/** `agent.json` 的绝对路径（`data\` 可能还不存在，只算路径不建目录）。 */
export function configFile() {
  return join(stateDir(), 'agent.json');
}

/** 读配置：文件坏了就当空的（别因为一个坏 JSON 让程序起不来）。 */
export function readConfig() {
  let file = {};
  try {
    const raw = JSON.parse(readFileSync(configFile(), 'utf8'));
    if (raw && typeof raw === 'object') file = raw;
  } catch {
    file = {};
  }
  const env = {};
  if (process.env.SEEACT_API_KEY) env.apiKey = process.env.SEEACT_API_KEY;
  if (process.env.SEEACT_BASE_URL) env.baseUrl = process.env.SEEACT_BASE_URL;
  if (process.env.SEEACT_MODEL) env.model = process.env.SEEACT_MODEL;

  const merged = { ...AGENT_DEFAULTS, ...file, ...env };
  // 免费池（0.82.0）：只认 `free`，其它一律当普通配置。这一项**只从文件读** ——
  // 环境变量管的是「这次用哪个 key/地址」，不该顺手把"走池子"也带进来。
  merged.kind = file.kind === 'free' ? 'free' : 'api';
  merged.baseUrl = String(merged.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  merged.model = String(merged.model || '').trim();
  merged.apiKey = String(merged.apiKey || '').trim();
  // 0.96.1：不设上限（用户 2026-11-23：「这两个能不设置上限么？默认可以。」）—— 只保下限 1，默认仍 40。
  // 1.1.36：**0 = 不设上限**（原样留着 0 交给 loop，别在这里夹成 1）。
  // loop.mjs 的预算口径同步；跑太久还有墙钟预算兜底。
  merged.maxSteps = Number(merged.maxSteps) === 0 ? 0 : clampInt(merged.maxSteps, 1, Number.MAX_SAFE_INTEGER, AGENT_DEFAULTS.maxSteps);
  merged.timeoutMs = clampInt(merged.timeoutMs, 5_000, 600_000, AGENT_DEFAULTS.timeoutMs);
  merged.temperature = Number.isFinite(Number(merged.temperature)) ? Number(merged.temperature) : 0;
  merged.approvals = merged.approvals === true || merged.approvals === 'true';
  // 会话权限默认档（2026-12-03）：认不出的值回默认「完全权限」—— 老配置里没有这一项，行为不变。
  merged.permissionDefault = normalizePermissionMode(merged.permissionDefault) || DEFAULT_PERMISSION;
  // 人侧总闸（1.1.21）：默认开着（能动）；只有明确写成 false / off 才算「人按住了」。
  merged.deskSwitch = !(merged.deskSwitch === false || merged.deskSwitch === 'false'
    || merged.deskSwitch === 'off' || merged.deskSwitch === 0);
  const envDesk = String(process.env.SEEACT_DESK_SWITCH ?? '').trim().toLowerCase();
  if (envDesk === 'off' || envDesk === 'false' || envDesk === '0') merged.deskSwitch = false;
  else if (envDesk === 'on' || envDesk === 'true' || envDesk === '1') merged.deskSwitch = true;
  // 打字守卫三项（0.95.0 / 设置页 2026-12-04）：与插件侧、core\settings.mjs 同一套夹取范围，
  // 两处口径必须一致 —— 不然「设置页写的」和「守卫用的」又是两个数。
  //   · typingGuard      : 只有明确写成 false / off 才算关（没配过 = 开，老配置行为不变）
  //   · typingGuardQuietMs: 200–10000，写坏/写空回落 1200（安静线**不能**小于 200：手一抖就是抢）
  //   · typingGuardWaitMs : 0–60000，0 是有意义的值（不等待，立刻回 USER_TYPING）
  merged.typingGuard = !(merged.typingGuard === false || merged.typingGuard === 'false'
    || merged.typingGuard === 'off' || merged.typingGuard === 0);
  const envGuard = String(process.env.SEEACT_TYPING_GUARD ?? '').trim().toLowerCase();
  if (['off', 'false', '0'].includes(envGuard)) merged.typingGuard = false;
  else if (['on', 'true', '1'].includes(envGuard)) merged.typingGuard = true;
  merged.typingGuardQuietMs = clampInt(merged.typingGuardQuietMs, 200, 10000, AGENT_DEFAULTS.typingGuardQuietMs);
  merged.typingGuardWaitMs = Number(merged.typingGuardWaitMs) === 0
    ? 0
    : clampInt(merged.typingGuardWaitMs, 1, 60000, AGENT_DEFAULTS.typingGuardWaitMs);
  // 热键：只留「Ctrl+Alt+Space」这种形状，别把整段解释贴进来（壳子只认键名）。
  merged.voiceHotkey = String(merged.voiceHotkey === undefined ? AGENT_DEFAULTS.voiceHotkey : merged.voiceHotkey || '')
    .trim()
    .slice(0, 40);
  // 云端语音转写（B4）：开关只认明确的 true；地址去尾斜杠（`transcribeUrl()` 还要往后接一段）；
  // 模型名 40 字、密钥 400 字封顶 —— 写坏的配置别把请求体撑爆，也别让整段说明贴进来。
  merged.voiceCloud = merged.voiceCloud === true || merged.voiceCloud === 'true';
  merged.voiceBaseUrl = String(merged.voiceBaseUrl || '').trim().replace(/\/+$/, '').slice(0, 400);
  merged.voiceApiKey = String(merged.voiceApiKey || '').trim().slice(0, 400);
  merged.voiceModel = String(merged.voiceModel || '').trim().slice(0, 80);
  // 更新渠道 / 远程配置快照（B5）：渠道认不出就回正式版（别把拼错的当坏配置拦下来），
  // 地址去尾空白、只留 http(s) —— 一段 `file:///` 或空串都不该进网络那一层。
  const updateChannel = String(merged.updateChannel || '').trim().toLowerCase();
  merged.updateChannel = UPDATE_CHANNEL_IDS.includes(updateChannel) ? updateChannel : 'stable';
  merged.updateUrl = String(merged.updateUrl || '').trim().slice(0, 400);
  // 远程知识源（票 10）：只留服务地址与账号显示名；开关只认明确的 true。
  merged.remoteUrl = String(merged.remoteUrl || '').trim();
  merged.remoteAccount = String(merged.remoteAccount || '').trim();
  merged.remoteOnly = merged.remoteOnly === true || merged.remoteOnly === 'true';
  // 「录屏教学」时长（0.49.0）：秒，10 秒起；0.96.1 起不设上限。写坏/写空掉回默认 300；到点自己停，中途也能停。
  // 1.1.36：**0 = 不设上限**（录到人按「停下」为止）—— 原样留着 0，由服务端解释成「不限时」。
  merged.recordSeconds = Number(merged.recordSeconds) === 0 ? 0 : clampInt(merged.recordSeconds, 10, Number.MAX_SAFE_INTEGER, AGENT_DEFAULTS.recordSeconds);
  // 场景技能「到限自动归档」：来源三勾选 + 两个期限（2026-11-26，都做成设置项）
  // 期限只保下限 1 天、上限 10 年 —— 填 0 / 负数 / 空都回落默认（清 0 天会把草稿全删，不该是误触的结果）。
  merged.archiveOrigins = normalizeArchiveOrigins(merged.archiveOrigins);
  merged.draftTtlDays = clampInt(merged.draftTtlDays, 1, 3650, AGENT_DEFAULTS.draftTtlDays);
  merged.archiveAfterDays = clampInt(merged.archiveAfterDays, 1, 3650, AGENT_DEFAULTS.archiveAfterDays);
  // 上下文注入（0.63.0）：`SEEACT_AGENTS=off` / `"agents": false` 都认；预算 200–40000 字符。
  merged.agents = !(merged.agents === false || merged.agents === 'false' || merged.agents === 'off' || merged.agents === 0);
  merged.agentsBudget = clampInt(merged.agentsBudget, 200, 40000, AGENT_DEFAULTS.agentsBudget);
  // 一行命令里想「这次别带规矩」，别改配置文件、也别重造一个 CLI 参数：环境变量最省事，
  // 批处理 / 计划任务里 `set SEEACT_AGENTS=off` 就够（跟 SEEACT_API_KEY 一个口径：环境变量 **优先**）。
  const envAgents = String(process.env.SEEACT_AGENTS ?? '').trim().toLowerCase();
  if (envAgents === 'off' || envAgents === 'false' || envAgents === '0') merged.agents = false;
  else if (envAgents === 'on' || envAgents === 'true' || envAgents === '1') merged.agents = true;
  const envBudget = Number(process.env.SEEACT_AGENTS_BUDGET);
  if (Number.isFinite(envBudget) && envBudget > 0) merged.agentsBudget = clampInt(envBudget, 200, 40000, AGENT_DEFAULTS.agentsBudget);
  // 会话历史（0.85.8）：跟 `agents` 同一套口径 —— 环境变量优先，界面上没做开关时也能一行命令关掉。
  merged.history = !(merged.history === false || merged.history === 'false' || merged.history === 'off' || merged.history === 0);
  merged.historyBudget = clampInt(merged.historyBudget, 1000, 60000, AGENT_DEFAULTS.historyBudget);
  const envHistory = String(process.env.SEEACT_HISTORY ?? '').trim().toLowerCase();
  if (envHistory === 'off' || envHistory === 'false' || envHistory === '0') merged.history = false;
  else if (envHistory === 'on' || envHistory === 'true' || envHistory === '1') merged.history = true;
  const envHistoryBudget = Number(process.env.SEEACT_HISTORY_BUDGET);
  if (Number.isFinite(envHistoryBudget) && envHistoryBudget > 0) merged.historyBudget = clampInt(envHistoryBudget, 1000, 60000, AGENT_DEFAULTS.historyBudget);
  // 上下文压缩（0.96.x）：窗口 + 触发线。环境变量优先（同 history / vision 的口径：临时换一条路不用改文件）。
  merged.contextWindow = clampInt(merged.contextWindow, 8000, 2000000, AGENT_DEFAULTS.contextWindow);
  {
    const rawAt = Number(merged.compactAt);
    const atValue = Number.isFinite(rawAt) && rawAt > 0 ? (rawAt > 1 ? rawAt / 100 : rawAt) : AGENT_DEFAULTS.compactAt;
    // 0.3 以下压太狠（一句话都留不下），0.95 以上等于没压（只剩 5% 余量）。
    merged.compactAt = Math.min(Math.max(atValue, 0.3), 0.95);
  }
  const envContextWindow = Number(process.env.SEEACT_CONTEXT_WINDOW);
  if (Number.isFinite(envContextWindow) && envContextWindow > 0) merged.contextWindow = clampInt(envContextWindow, 8000, 2000000, AGENT_DEFAULTS.contextWindow);
  // 看图预算（0.86.0）：和 `agents` / `history` 同一套口径 —— 环境变量优先，一行命令就能临时放宽/收紧。
  merged.vision = !(merged.vision === false || merged.vision === 'false' || merged.vision === 'off' || merged.vision === 0);
  merged.visionImages = clampInt(merged.visionImages, 1, 2000, AGENT_DEFAULTS.visionImages);
  merged.visionImageMB = clampInt(merged.visionImageMB, 1, 64, AGENT_DEFAULTS.visionImageMB);
  const envVisionImages = Number(process.env.SEEACT_VISION_IMAGES);
  if (Number.isFinite(envVisionImages) && envVisionImages > 0) merged.visionImages = clampInt(envVisionImages, 1, 2000, AGENT_DEFAULTS.visionImages);
  const envVisionMB = Number(process.env.SEEACT_VISION_MB);
  if (Number.isFinite(envVisionMB) && envVisionMB > 0) merged.visionImageMB = clampInt(envVisionMB, 1, 64, AGENT_DEFAULTS.visionImageMB);
  // 多套模型配置（0.80.0）：只从**文件**读 —— 环境变量是「这一次用哪个 key」的临时覆盖，
  // 不该把一份 profile 清单也塞进去（那才真是把 key 固化进文件的反面）。
  merged.profiles = normalizeProfiles(file.profiles);
  merged.profileId = String(file.profileId || '').trim();
  // 免费池的兜底档（S2，2026-11-27）：池子一家都不通时，别让人在冷却里白等 —— 直接走这条直连。
  // 口径：只有「当前是免费池」且 profiles 里真有**填了 key + 地址 + 型号**的普通档时才给；
  // 没有就不给（保持原行为：池子不通就报那句「都不通」）。环境变量覆盖的 key 不算在这里（那是临时试的）。
  merged.fallback = null;
  if (merged.kind === 'free') {
    const pick = merged.profiles.find((item) => item.kind !== 'free' && item.apiKey && item.baseUrl && item.model);
    if (pick) {
      merged.fallback = {
        kind: 'api',
        baseUrl: pick.baseUrl,
        apiKey: pick.apiKey,
        model: pick.model,
        label: pick.name || '直连档',
      };
    }
  }
  merged.reasoningEffort = normalizeEffort(merged.reasoningEffort);
  // 机械步降档（0.86.0 · C2）：默认开；`SEEACT_EFFORT_AUTO=off` 或配置文件里 false 都能关。
  merged.effortAuto = !(merged.effortAuto === false || merged.effortAuto === 'false' || merged.effortAuto === 'off' || merged.effortAuto === 0);
  const envEffortAuto = String(process.env.SEEACT_EFFORT_AUTO ?? '').trim().toLowerCase();
  if (envEffortAuto === 'off' || envEffortAuto === 'false' || envEffortAuto === '0') merged.effortAuto = false;
  else if (envEffortAuto === 'on' || envEffortAuto === 'true' || envEffortAuto === '1') merged.effortAuto = true;
  // 回复上限（0.86.0 · C2）：0 = 不传（交给服务商）；否则 256–32000。
  const rawMaxTokens = Number(merged.maxTokens);
  merged.maxTokens = Number.isFinite(rawMaxTokens) && rawMaxTokens > 0 ? clampInt(rawMaxTokens, 256, 32000, AGENT_DEFAULTS.maxTokens) : 0;
  // 整轮墙钟预算（0.86.0 · C6）：默认 2 小时、0 = 不限、上限 24 小时；环境变量 SEEACT_WALL_CLOCK_MIN 临时改（批处理里很有用）。
  merged.wallClockMs = normalizeWallClock(merged.wallClockMs);
  // 型号级等级记忆（0.80.4）：同样只从文件读
  merged.modelEfforts = normalizeModelEfforts(file.modelEfforts);
  // 模型能力表（2026-11-27）：目录/内置/用户声明过哪些档；老配置没有 = 空表 → 全走内置/兜底
  merged.modelAbility = normalizeModelAbility(file.modelAbility);
  // 联网通道（0.81.0）：只认 auto / free 两档；环境变量 SEEACT_WEB_SEARCH / SEEACT_WEB_FETCH 在
  // core\settings.mjs 里还有一层更细的覆盖（bing / http / deepseek），那是给排障用的，界面只露两档。
  merged.webSearch = normalizeWebChannel(merged.webSearch);
  merged.webFetch = normalizeWebChannel(merged.webFetch);
  return merged;
}

/** 只写文件层（环境变量造成的差异不回写 —— 免得把机器上的 key 固化进文件）。 */
export function saveConfig(patch) {
  const file = configFile();
  let current = {};
  try {
    current = JSON.parse(readFileSync(file, 'utf8')) ?? {};
  } catch {
    current = {};
  }
  const next = { ...current };
  for (const key of CONFIG_KEYS) {
    if (patch[key] === undefined) continue;
    // 空串一般是「清掉这个字段」（apiKey 就这么清）；但 voiceHotkey 的 '' 是**有意义的值**
    // = 「关掉语音输入」，删了字段会掉回默认值，界面上就成了「关不掉」。
    if (key === 'voiceHotkey') {
      next[key] = String(patch[key] ?? '').trim();
      continue;
    }
    if (patch[key] === '') delete next[key];
    else next[key] = patch[key];
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  // 0.85.3：同一份往 %LOCALAPPDATA%\AiSeeAct\config-backup 存一份 —— 安装目录被删/被清也能长回来
  backUp(stateDir(), 'agent.json');
  return file;
}

/** `sk-abcd…wxyz` —— 给人看的时候把 key 打码（别整串打到终端/日志里）。 */
export function maskKey(key) {
  const text = String(key || '');
  if (!text) return '(未配置)';
  if (text.length <= 8) return '****';
  return `${text.slice(0, 4)}…${text.slice(-4)}`;
}

export function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/** 配置齐不齐（`run` 之前先问这个，缺了直接给人话，别等 401）。 */
export function missingConfig(config) {
  // 免费池：没有 baseUrl/key 是正常的，缺什么由池子自己报（"先给一家填 key"）
  if (config?.kind === 'free') return '';
  if (!config?.apiKey) return '没配 API key';
  if (!config?.baseUrl) return '没配 baseUrl';
  if (!config?.model) return '没配 model';
  return '';
}
