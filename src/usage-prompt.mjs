/**
 * usage-prompt.mjs — 插件自带的口径段（0.11.15 加）
 *
 * 为什么要有：命中判据、通道分工、三条硬禁以前住在**本机**的 `~/.dsh/AGENTS.md` 和两个技能里。
 * 换一台机器、或者别人只装这个包，就只剩三个工具定义 —— 知道「怎么用」，不知道「什么时候该用、什么不许做」。
 * 而关着的插件在宿主里什么也注册不了（工具与提示段一起消失），所以「开了自带口径」是插件唯一能让
 * 第三方零配置自足的位置：判据跟着版本走，不依赖任何用户层文件。
 *
 * 口径（2026-11-11 定）：**同一句话只说一次** —— 参数、返回值、失败码在三个工具定义里；
 * 这里只放工具定义放不下的四件事：① 命中判据（能力级，不认产品）② 三条通道怎么选 ③ 三条硬禁
 * ④ 开关节奏（0.11.16 加：开了别反复开关 —— 这句话只对「已经开着」的模型有意义，别处写不了）。
 * 所以本文件的文本要短：它每轮都在提示词里，且与 3 992 token 的工具定义同时存在。
 */

import { existsSync } from 'node:fs';
import { resolveFfmpeg } from './see/vendor/binaries.js';

/** 段名与排序：`seeact-usage` 放在其它仓库段之后（数值大 = 靠后），靠后不抢前面的预算。 */
export const USAGE_SECTION = Object.freeze({ name: 'seeact-usage', order: 900 });

/** 驾驶手册（0.12.0 起随包走，原名 `skill seeact-drive`）：相对包根 `docs/` 的路径与拼装函数。 */
export const MANUAL_FILE = 'docs\\驾驶手册.md';

/**
 * ffmpeg 在不在（0.13.0 加）：`see` 通道的抓屏用 ffmpeg。**0.50.0 起插件包自带**
 * `vendor\ffmpeg\ffmpeg.exe`（105 MB + GPLv3，`resolveFfmpeg()` 第 2 格 `source:'bundled'`），
 * 所以正常情况下不必报；只有包被裁过 / clone 没补那份二进制时才会缺（补法 `tools\install-ffmpeg.ps1 -From`）。
 * 三处都会报：开态口径（缺才加一行）、`gui status`、`gui open` 回执。
 *
 * @param {string|undefined} explicit 配置里的 `ffmpegPath`
 * @returns {{ok: boolean, path: string, source: string}}
 */
export function ffmpegStatus(explicit) {
  if (explicit) {
    const p = String(explicit);
    return { ok: existsSync(p), path: p, source: 'config' };
  }
  const r = resolveFfmpeg();
  return { ok: r.source !== 'PATH', path: r.path, source: r.source };
}

/**
 * 缺 ffmpeg 时的一句话（含可直接跑的装法）。在的时候返回空串 —— 不占提示词预算。
 * 为什么把装法写进提示词而不是只写「去装一下」：模型拿到这句就能自己跑 pwsh，不必先问人。
 */
export function ffmpegMissingLine(pluginDir) {
  const root = pluginDir ? `${String(pluginDir).replace(/[\\/]+$/, '')}\\tools\\install-ffmpeg.ps1` : 'tools\\install-ffmpeg.ps1';
  return `⚠ 本机没有 ffmpeg（见行 2 秒自检：see 通道抓屏要用它；act / browser 不受影响）：先跑 pwsh -File "${root}"（离线拷别人的：-From <ffmpeg.exe>；只体检：-Check），装完 gui close → gui open 即生效。`;
}

/**
 * 手册的绝对路径。`pluginDir` 传**包根**（含 docs/ 的那层）；拿不到就返回空串（关态/单测）。
 * 为什么给绝对路径：提示词里不能假设模型知道包装在哪，也不该为了找手册再花一次 grep。
 */
export function manualPath(pluginDir) {
  if (!pluginDir) return '';
  return `${String(pluginDir).replace(/[\\/]+$/, '')}\\${MANUAL_FILE}`;
}

/**
 * 开着时的口径 = 常驻核心（`USAGE_TEXT`）+ **手册指针**（0.12.0 加）。
 *
 * 为什么不是把 21 676 字符的手册整段塞进提示词：那 ≈6 000 token/步，而失败分流表、平台捷径、
 * 参数细节**只在真出事时才用得上**。所以开着时只多一行路径，模型按需 `read` 对应小节。
 */
export function openTextFor(pluginDir) {
  return composeOpenText(pluginDir);
}

/** 开态正文 + 手册指针 + （缺了才有的）ffmpeg 提醒。三处共用，避免文案漂移。 */
function composeOpenText(pluginDir) {
  const path = manualPath(pluginDir);
  const base = path
    ? `${USAGE_TEXT}\n\n细节（每轮五步 · 自证口径 · 失败分流表 · 平台捷径 · 参数细节）：${path} —— 需要时用 read 按节读，别整份贴进上下文。`
    : USAGE_TEXT;
  return withFfmpeg(base, pluginDir);
}

function withFfmpeg(text, pluginDir) {
  const missing = ffmpegStatus(undefined);
  if (missing.ok) return text;
  return `${text}\n\n${ffmpegMissingLine(pluginDir)}`;
}

/** 段正文。改它要同时看 `tools/selftest.mjs` 的三条断言（关键词 + 长度预算）。 */
export const USAGE_TEXT = `见行（SeeAct）开着：能看屏幕、能点、能开网页。动手前先判一次要不要用它。

命中（才用）：下一步必须看屏幕像素，或在别人的窗口里点/打字，而 MCP / HTTP / CLI / 读写文件 / 导出导入都做不到。
不命中（别用）：能用 MCP、接口、命令行、文件、导出报表完成的，优先走那些 —— 快且可复核。

例外（用户有选择权）：操作类（打开、新建、查询、下推、单据动作）动手前先问用户走哪条通道：MCP / 见行 / 其他（CLI、文件、导出、接口），附推荐 + 一句理由，等用户选定再执行；这段活里选过就按它做到底，别反复问。纯看屏、截图、排障，或别的通道明确做不到时，直接用见行，不必问。

三条通道选一条，别混用：
- browser：网页（Edge/Chrome）。元素按 CSS 或可见文字定位，不拍照、不算坐标。
- act：自绘桌面程序、原生对话框、安装向导、系统模态框。元素由 UI Automation 给；它看不到的字用 ocr 点。
- see：只看不点 —— 截图 / OCR / 模板匹配 / 变化检测。点之前先用它确认位置，别凭记忆。

第一次碰的程序（新软件 / 客户现场 / 升过大版本）先探一次选路：「SeeAct.exe probe --title …」或「node tools\\probe-app.mjs --title …」，按探出的档定位再动手（手册 §2b）。

三条硬禁（跳过细节也必须守）：退出类确认框永不按 Enter（Enter 常等于「是」）；永不为「重置」去 Stop-Process 别人的客户端；业务单据用户明确要求就保存/提交/审核（他要就做），没要求不主动动数据。
Esc 随时断开控制（含动作进行中）；第一次碰屏幕前先告诉用户「随时按 Esc 终止」，恢复用 act({action:"arm"})。
开着就一直用到这段活结束：每次开关都会让整段提示词重新计费，反复开关比开着更贵，别用完一件事就关。
失败先读返回里的提示与 code，按它换通道或重新定位，别原样重试。`;

/**
 * 把口径段挂到当前插件的 scope 里；宿主没有 `systemPrompt` 时静默跳过（命令行宿主、单测）。
 *
 * 0.11.17 起正文可以是**函数**（宿主文档：`text: (context) => …`，每轮现算）：工具级门关着时只挂一行
 * `CLOSED_HINT_TEXT`（≈40 token），开着时才挂整段 582 字 —— 省下的正好是「没在用的时候也替它付钱」。
 *
 * @param {any} ctx
 * @param {{log?: (text: string) => void, text?: string | ((context: any) => string)}} [options]
 * @returns {null | (() => void)} disposer
 */
export function registerUsageSection(ctx, { log = () => {}, text = USAGE_TEXT } = {}) {
  const prompt = typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : undefined;
  if (!prompt?.section) return null;
  try {
    const dispose = prompt.section({ ...USAGE_SECTION, text });
    return typeof dispose === 'function' ? dispose : null;
  } catch (error) {
    log(`口径段注册失败（不影响工具）：${error?.message ?? error}`);
    return null;
  }
}
