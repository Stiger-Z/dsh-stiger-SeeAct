/**
 * 本地 UI 服务端（0.22.0）—— 见行自己的图形界面。
 *
 * 见行不再只是「给别的 AI 客户端当工具」：双击 SeeAct.exe 打开自己的聊天界面，
 * 里面配模型 API（任何 OpenAI 兼容端点都能接）、发任务、看它一步步动电脑。
 *
 * 设计约束（别改坏）：
 *   · 只监听 127.0.0.1，API 带一次性 token（URL 的 `?t=`），并校验 Host 头 —— 本地单用户，不给局域网开口子；
 *   · **SSE 而不是 WebSocket**：Node 内置 http 就能推，SEA 单文件里也一样，不需要任何 npm 依赖；
 *   · 会话落盘成 `<状态目录>\sessions\<id>.jsonl`（一行一条事件），用户能直接用记事本看、能拷走；
 *   · 同一时刻只跑一个任务（GUI 操作不能并行），`/api/stop` 中断。
 *
 * 端点是给 `src\web\index.html.mjs` 那个单页用的，别的地方要用就照 `/api/health` 的返回走。
 */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';

import { runAgent } from '../agent/loop.mjs';
import { chatCompletion } from '../agent/provider.mjs';
import { balanceFor, quoteNow } from '../agent/usage.mjs';
import { createToolRunner, toolSafetyPolicy } from '../agent/tools.mjs';
import { defaultSettings } from '../core/settings.mjs';
import { createState as createExecState, getEngine, releaseAll } from '../core/exec.mjs';
import { runBrowser } from '../core/run-browser.mjs';
import { createHost } from '../core/host.mjs';
import { installRoot } from '../core/paths.mjs';
import { readLiveUiLock } from '../core/ui-lock.mjs';
import { sanitizeSessionId } from '../core/elevation-restart.mjs';
import { describeSleep, readSleepState, setNoSleep } from '../core/power.mjs';
import { collectVersionDrift } from '../core/version-drift.mjs';
import { liveLock } from '../mcp/lock.mjs';
import { buildSupportBundle, revealFile } from '../support.mjs';
import { desktopLeaseStatus, revokeDesktopLease } from '../core/desktop-lease.mjs';
import {
  abilityFor, abilityKey, configFile, defaultEffortFor, effortChoicesFor, maskKey, missingConfig, normalizeEffort, normalizeModelAbility,
  normalizeModelEfforts, normalizeProfiles,
  normalizeWebChannel, PROFILES_MAX, readConfig, resolveEffortForModel, saveConfig, webFetchVia, webSearchProvider,
} from '../agent/config.mjs';
import { sinkArchivedSession } from '../agent/sink.mjs';
// B4 · 云端语音转写兜底（页面录音 → 这里转写，密钥不出服务端）
import { transcribeAudio, voiceReady, VOICE_MAX_BYTES } from '../agent/voice.mjs';
import {
  cooldownLeft, fetchSnapshot, readSnapshot, refreshNeeded, updateStatus, UPDATE_CHANNELS, UPDATE_SNAPSHOT_TTL_MS,
} from '../agent/update.mjs';
import { installedCode, licenseStatus, machineId, saveLicenseCode, stateDir } from '../license/license.mjs';
import { awaitWarm, freeView, moveSource, resolveKey, setPoolEnabled, setPoolModel, setSourceEnabled, setSourceKey, setSourcePicked, setSourceReasoning, warmKeys } from '../free/store.mjs';
import { AUTO_MODEL, poolModels, poolModelSections, poolPinned, poolReady } from '../free/pool.mjs';
import { claimCheckin, checkinStatus, fetchCatalog, pollAccount, pollToken, startLogin } from '../free/workbuddy/client.mjs';
import {
  addAccount,
  moveAccount,
  probeAccount,
  recordAccountSuccess,
  recordCheckin,
  removeAccount,
  resolveAccountCredential,
  setAccountEnabled,
  setAccountModel,
  setAccountPicked,
  setWorkbuddyEnabled,
  wbView,
} from '../free/workbuddy/accounts.mjs';
import { productOf, WB_REGION_IDS } from '../free/workbuddy/products.mjs';
import { buildPreset, describeServer, listPresets, maskServer, readServers, removeServer, upsertServer } from '../mcp/servers.mjs';import { envToServerSpec, hydrateServer, listEnvs, missingFields, publicEnv, readEnvs, readSecret, removeEnv, saveEnv, sqlConfigOf } from '../mcp/envs.mjs';
import { listDataCenters, loginByAppSecret, loginByPassword } from '../mcp/k3cloud.mjs';
import { probeServer } from '../mcp/host.mjs';
import { classifyMcpTool } from '../core/policy.mjs';
import { commitAll, filePatch, repoStatus, restorePath } from '../core/git-info.mjs';
import { STOP_CLIENT, STOP_USER, stopByOf } from '../core/stop-reason.mjs';
import INDEX_HTML from '../web/index.html.mjs';
// 0.93.1：页面里的 Markdown 渲染器（marked，MIT）。封条包不带 src\web 目录，所以源码以 base64
// 跟着 bundle 走（tools\embed-vendor.mjs 生成，--check 校验），`/md.min.js` 只负责解码吐出去。
import { MARKED_B64, MARKED_SHA256, MARKED_VERSION } from '../web/vendor/marked-src.mjs';
import { appendEvent, deleteSession, gateFileOf, loadSession, listSessions, newSessionId, readSessionSettings, setArchived } from './sessions.mjs';
import { confirmPlanOnDisk, readGateFile } from '../agent/gate.mjs';
// 会话权限四档（2026-12-03）：默认档 / 归一表在 core，审阅员在 agent（这里只负责接线与接口）。
import { DEFAULT_PERMISSION, PERMISSION_LABEL, normalizePermissionMode } from '../core/permission-modes.mjs';
import { createAutoReviewer } from '../agent/review.mjs';
// 接续判定（2026-11-26）：从 ui-server 的两个闭包里抽出来，纯函数、能测 ——
// 计划收住（waiting:'plan'）那种 ok:false 也是可接的，别再按「ok 才算干净」一刀切。
import { canWarm, seedFromWarm } from '../agent/warm.mjs';
// 会话历史回放（0.85.8）：jsonl → 交给模型的那几条 user / assistant。
import { buildChatHistory } from './history.mjs';
// 断点旁车（2026-12-14 · A2）：每落一条事件顺手更新 `<id>.resume.json`，重启 / 被杀之后接得上手。
import { applyEvent, readResume, resumeNote, writeResume } from './resume.mjs';
import {
  acceptAttachments,
  attachmentBrief,
  attachmentsDir,
  attachmentsFromClipboard,
  importPaths,
  MAX_ATTACH_BYTES,
  publicAttachment,
  readClipboardText,
  saveBuffer,
} from './attachments.mjs';
import { isImagePath } from '../agent/vision.mjs';
import { autoTriggers, defaultSceneName, listScenes, parseTriggers, removeScene, saveScene, sceneNameOk, scenesDir, setSceneEnabled, setScenePinned, setSceneStatus, summarizeSceneLocks } from '../scenes.mjs';
import { readAllSkills, skillMenuRows, userSkillsDir } from '../skills.mjs';
import { resetLocalMasterKey } from '../kb/kbcrypt.mjs';
import { importPackage, inboxDir, KbError, listInbox, listInstalled, removeInstalled, withInstalledVersions } from '../kb/pack.mjs';
// 远程知识源（票 10）：独立版的设置 + 登录会话。登录规则与提示复用 remote-core（票 09），
// 本机凭据默认落系统凭据存储（DPAPI / 本机 AES），测试通过 createUiServer 注入内存存储。
import { createKbRemoteSession, createProtectedCredentialStore } from '../kb/remote-session.mjs';
import { describeNonGuiWork, draftFromEvents, renderSkillMarkdown, validateRoutine } from '../skill/routine.mjs';
import {
  addSchedule,
  parseCadence,
  pauseSchedule,
  removeSchedule,
  resumeSchedule,
  scheduleSnapshot,
  startScheduleNow,
  updateSchedule,
} from '../skill/schedule.mjs';
import { deriveSteps, buildRoutine, recordTeach, summarizeSteps } from '../teach.mjs';

/* 0.48.0 起这一页不再分「开发侧 / 客户机」两版：知识包的生产（采集 / 草稿 / 打包）整块搬出到
   `10、知识工坊`（完整工作台，交部署方管理员），见行这边只剩「装 / 撤知识包」。所以页面只有一份，也没有要抠的块。 */
const PAGE_HTML = INDEX_HTML;

/** 解一次就用（0.93.1）：39 KB 的 marked 源码，别每个请求都 atob 一遍。 */
const MARKED_JS = Buffer.from(MARKED_B64, 'base64');

/**
 * 「例程」清单（0.99.0）——「新建定时任务」那个例程路径框不该让人凭记忆敲。
 *
 * 例程就是场景包里的 `routine.json`（录屏教学 / 存成技能存下来的那份，`scenes.mjs` 的 `ROUTINE_FILE`），
 * 所以扫一遍场景目录就够了，不另设目录：同一个场景既能被 agent 照做，也能被定时回放。
 * 只列**真有步骤**的（0 步的回放了也是空壳）；按改动时间倒序，最近存的那条排最前。
 */
function listRecipes() {
  const root = scenesDir();
  return listScenes(root)
    .filter((scene) => scene.hasRoutine === true && scene.steps > 0)
    .map((scene) => ({
      name: scene.name,
      // 2026-11-24：`title` = 存场景时填的「任务名称」。下拉与提示都写它，别让人对着一串目录名挑例程。
      title: scene.title || scene.name,
      // `listScenes` 的 folder 只是目录名（不是全路径），拼回完整路径要拿它跟场景根拼
      path: join(root, scene.folder, 'routine.json'),
      folder: join(root, scene.folder),
      steps: scene.steps,
      triggers: scene.triggers,
      description: String(scene.description || '').slice(0, 140),
      updatedAt: scene.updatedAt,
    }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/**
 * 常见端点预设 —— **清一色 OpenAI 兼容**（0.34.0 起 20 条）。
 *
 * 三条规矩：
 *   ① `baseUrl` 必须能直接给 OpenAI SDK 用（不要带 `/chat/completions`，也别让人自己补 `/v1`）；
 *   ② `models` 只是**常用示例**，不是权威清单 —— 型号换得快（2026 年就换过几轮），真正的清单靠
 *      设置页「获取模型」问接口要；型号写错时选择器会提示「不在这个接口的清单里」，不会静默失败；
 *   ③ 本地服务（Ollama / LM Studio / vLLM）不填 models：装了哪个模型只有问它自己才知道。
 * 新增一家：name / baseUrl / models / note 四项齐全；`model` 保留给老客户端（取 models[0]）。
 */
export const PRESETS = [
  { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-chat'], note: '官方；key 在 platform.deepseek.com' },
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-5-mini', 'gpt-4.1-mini', 'gpt-4o-mini'], note: '国外网络；国内直连常超时，自备代理' },
  { name: '通义千问（百炼）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-plus', 'qwen-max', 'qwen-turbo'], note: '阿里云百炼；key 在 bailian.console.aliyun.com' },
  { name: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-k2.5', 'kimi-k2-thinking', 'kimi-k2.7-code'], note: 'key 在 platform.moonshot.cn' },
  { name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-4.5', 'glm-4.5-air', 'glm-4.5-flash'], note: 'key 在 open.bigmodel.cn' },
  { name: '火山方舟（豆包）', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', models: ['doubao-seed-2-1-pro-260915'], note: '模型 ID / 接入点以方舟控制台为准' },
  // 2026-11-20 实测：千帆 /v2/models 里已经没有 ernie-4.5-turbo-128k / ernie-speed-128k，聊天回
  // 401 invalid_model；真名是 5.x（ernie-5.5-flash-preview / ernie-5.1，同一把 key 都 200）。
  { name: '百度千帆（文心）', baseUrl: 'https://qianfan.baidubce.com/v2', models: ['ernie-5.5-flash-preview', 'ernie-5.1'], note: '模型名以千帆控制台为准' },
  // 2026-11-19 实测：TokenHub 发的 key（sk- 51 位）打到老端点 api.hunyuan.cloud.tencent.com 一律 401
  // invalid_api_key，老型号名 hunyuan-lite / hunyuan-turbos-latest 在 TokenHub 上也是 400「不存在」；
  // 换成 TokenHub 的 baseUrl + hy4-flash / hy3 真回 200。老平台发的 key 仍旧只认老端点 —— 所以 note 写清两条路。
  { name: '腾讯混元', baseUrl: 'https://tokenhub.tencentmaas.com/v1', models: ['hy4-flash', 'hy4', 'hy3'], note: 'TokenHub（新控制台）的 key 用这个；老混元平台的 key 走 api.hunyuan.cloud.tencent.com/v1' },
  // 2026-11-19 实测：星辰 MaaS 的 ak- key 打 spark-api-open 老地址只会 500/11200；MaaS 地址 + 型号 spark-x2.5-1.7b 才通。
  { name: '讯飞星火', baseUrl: 'https://maas-api.cn-huabei-1.xf-yun.com/v2', models: ['spark-x2.5-1.7b', 'spark-x2.6-4b'], note: '星辰 MaaS 的 ak- key；老星火平台的 APIPassword 走 spark-api-open.xf-yun.com/v1' },
  // 2026-11-19 核对：MiniMax-Text-01 是早期的型号，官网模型列表现在给的是 M3.1 Flash / M2.7 —— 换成当前的。
  { name: 'MiniMax', baseUrl: 'https://api.minimax.chat/v1', models: ['MiniMax-M3.1-Flash', 'MiniMax-M2.7'], note: '型号以控制台模型列表为准；海外站把地址换成 api.minimax.io/v1' },
  { name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V4-Flash', 'zai-org/GLM-5.3', 'moonshotai/Kimi-K2.7-Code', 'Qwen/Qwen3.8-27B'], note: '一个 key 调多家的开源模型' },
  { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', models: ['openrouter/auto'], note: '一个 key 通上百家（含国外闭源模型）' },
  { name: 'Gemini（Google）', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', models: ['gemini-2.5-flash', 'gemini-2.5-pro'], note: 'Google 的 OpenAI 兼容层；国内要代理' },
  { name: 'Grok（xAI）', baseUrl: 'https://api.x.ai/v1', models: ['grok-4.7'], note: '国内要代理' },
  { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', models: ['openai/gpt-oss-20b', 'qwen/qwen3-32b'], note: '出字极快，有免费额度；国内要代理' },
  { name: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', models: ['mistral-large-latest', 'ministral-8b-latest'], note: '' },
  { name: 'Ollama（本地）', baseUrl: 'http://127.0.0.1:11434/v1', models: ['qwen2.5:7b', 'llama3.2:3b', 'deepseek-r1:7b'], note: '本机跑，不用 key（key 随便填 ollama）' },
  { name: 'LM Studio（本地）', baseUrl: 'http://127.0.0.1:1234/v1', models: [], note: '先在 LM Studio 里加载模型，再点「获取模型」拿名字' },
  { name: 'vLLM / 自建网关', baseUrl: 'http://127.0.0.1:8000/v1', models: [], note: '任何 OpenAI 兼容服务；模型名点「获取模型」现取' },
];

// `model` 是老界面/老脚本读的字段（0.26.0–0.33.0），由 models[0] 补上，别让它变 undefined。
for (const preset of PRESETS) {
  if (preset.model === undefined) preset.model = preset.models[0] ?? '';
}

/**
 * 问服务商要模型列表（0.26.0 设置页的「获取模型」）。
 *
 * 为什么放服务端：① 浏览器直连会被 CORS 拦；② key 在本地文件里，不该为了列个模型把它甩进页面。
 * 只认 http/https，10 秒不回就放弃 —— 列模型是顺手的功能，不该让人等。
 */
/**
 * 这一下动作叫什么（0.97.0，只给诊断分类用，不影响执行）。
 *
 * 为什么要有：`tool_result` 只带工具名（`act` / `see` / `mcp__erp__x`），而「慢在点、还是慢在看屏」
 * 恰恰要看动作名（click / shot / wait…）；动作名在调用参数里（`action`，browser 通道叫 `method`），
 * 所以 `tool_call` 时先记下、`tool_result` 时配一对。
 */
function actionOf(args) {
  if (!args || typeof args !== 'object') return '';
  const action = args.action ?? args.method ?? '';
  return typeof action === 'string' ? action.trim() : '';
}

/**
 * 把服务商的错误报文压成「一句人话」。
 *
 * 为什么要有（0.27.0）：DeepSeek 的 401 真报文是 `{"error":{"message":"Authentication Fails (governor)
 * (request id: e75e…)","type":"authentication_error",…}}` —— 直接贴出去有 200 字、还带着 request id，
 * 客户只看到一堵墙。这里取 JSON 里的 `error.message` / `message` / `code`，剥掉 request id 这层噪音，
 * 再截到一句能读的长度；解析不出结构就当纯文本压一行。
 */
function providerSaid(raw) {
  const collapsed = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  let said = collapsed;
  try {
    const data = JSON.parse(collapsed);
    const inner = data?.error;
    const pick = typeof inner === 'string' ? inner
      : inner?.message || inner?.code || data?.message || data?.detail || data?.code;
    if (typeof pick === 'string' && pick.trim()) said = pick.trim();
  } catch { /* 不是 JSON 就照纯文本压一行 */ }
  // `(request id: …)` 有时闭合、有时被服务商自己截断，所以括号后面的 ) 是可选的。
  said = said
    .replace(/\s*\((?:request[ _]?id|trace[ _]?id)[^)]*\)?/gi, '')
    .replace(/\s*\(governor\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[\s(]+$/, '')
    .trim();
  return said.length > 60 ? `${said.slice(0, 60)}…` : said;
}

async function fetchModelIds({ baseUrl, apiKey }) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('先填 AI 接口地址');
  if (!/^https?:\/\//i.test(base)) throw new Error('接口地址要以 http:// 或 https:// 开头');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const headers = { accept: 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    let response;
    try {
      response = await fetch(`${base}/models`, { headers, signal: controller.signal });
    } catch (error) {
      // 只有「请求根本没发出去」的错会走到这里（DNS / 拒连 / 证书 / 代理）。
      // Node 的原话是 `fetch failed`，对客户毫无信息量 —— 翻译成人话，并带上真正的原因。
      if (controller.signal.aborted) throw new Error('等模型列表超过 10 秒没回');
      const detail = error?.cause?.code || error?.cause?.message || error?.message || '网络错误';
      throw new Error(`连不上这个接口地址（${detail}）—— 检查地址对不对、网络和代理通不通`);
    }
    const text = await response.text();
    if (!response.ok) {
      const detail = providerSaid(text);
      // 界面文案规矩（docs\设计规范.md 的「文案与语气」一节）：先说是哪种问题，再给下一步；
      // 服务商那句话只放最后、只留一句，不许把整段 JSON 当正文（0.27.0 实测真报文有 200 字）。
      if (response.status === 401 || response.status === 403) {
        const hint = apiKey
          ? '这个 key 服务商不认（可能填错、过期，或者这个地址不归这个 key 用）'
          : '还没配 key —— 先把 key 填上，或者去服务商后台确认这个 key 还有效';
        throw new Error(`${hint}${detail ? `（服务商说：${detail}）` : ''}`);
      }
      if (response.status === 404) {
        throw new Error(`这个地址下没有模型列表（404）—— 多半是末尾少了或多了 /v1，照服务商文档对一下${detail ? `（服务商说：${detail}）` : ''}`);
      }
      if (response.status === 429) {
        throw new Error(`被服务商限流了（429）—— 等一会儿再点，或去后台看看额度${detail ? `（服务商说：${detail}）` : ''}`);
      }
      throw new Error(`服务商回了 ${response.status}${detail ? `：${detail}` : ''}`);
    }
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('服务商回的不是 JSON（这个地址可能不是 OpenAI 兼容端点）');
    }
    const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    const ids = rows.map((row) => (row && (row.id || row.model || row.name)) || '').filter(Boolean).map(String);
    return { baseUrl: base, models: [...new Set(ids)] };
  } catch (error) {
    if (controller.signal.aborted) throw new Error('等模型列表超过 10 秒没回');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const readBody = (req, limit = 2_000_000) =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体太大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

/** 知识包上传上限：解压后 32 MB / 500 条目的包，压缩后一般 1–10 MB；给到 40 MB 足够还留余量。 */
const KB_UPLOAD_MAX = 40 * 1024 * 1024;

/**
 * 二进制版 readBody（0.48.2 知识包上传用）。
 * readBody 一律转 utf8 字符串 —— zip 字节这样一转就废了，所以单开一条只拼 Buffer。
 */
const readBodyBuffer = (req, limit = KB_UPLOAD_MAX) =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error('请求体太大');
        error.code = 'BODY_TOO_LARGE';
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

/** 上传进来的文件名：只留最后一段、去掉 Windows 非法字符、必须以 .zip 结尾（防路径穿越）。 */
const safeZipName = (raw) => {
  const flat = String(raw || '')
    .split(/[\\/]/)
    .pop()
    .trim();
  const cleaned = flat.replace(/[\u0000-\u001f<>:"|?*]/g, '').slice(-120);
  return /\.zip$/i.test(cleaned) ? cleaned : '';
};

/** 收件箱里同名就往后编号 —— 覆盖掉上一个人传的包，等于悄悄换文件。 */
const uniqueInboxPath = (dir, name) => {
  mkdirSync(dir, { recursive: true });
  const stem = name.replace(/\.zip$/i, '');
  let candidate = join(dir, name);
  let n = 1;
  while (existsSync(candidate)) {
    if (n > 200) throw new Error('收件箱里同名文件太多了，先清一清');
    candidate = join(dir, `${stem}-${n}.zip`);
    n += 1;
  }
  return candidate;
};

const json = (res, status, data) => {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
};

/** 用默认浏览器打开（rundll32 不经过 cmd，URL 里的 `&`、空格都不用转义）。 */
function openBrowser(url) {
  try {
    spawn('rundll32', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', detached: true }).unref();
  } catch {
    /* 打不开浏览器不是致命错误：URL 已经打印在控制台 */
  }
}

/**
 * 给界面看的一条 server：**不含任何凭据值**（env 只给键名），并附一行给人看的摘要。
 */
function publicServer(spec) {
  const masked = maskServer(spec);
  return {
    name: masked.name,
    mode: masked.mode,
    enabled: masked.enabled,
    // B3：按需加载开着时界面要知道（那颗按钮是「改成按需 / 改回全量」）
    lazy: masked.lazy === true,
    transport: masked.transport,
    how: masked.transport === 'stdio' ? [masked.command, ...masked.args].join(' ') : masked.url,
    envKeys: Object.keys(spec.env ?? {}),
    note: masked.note ?? '',
    line: describeServer(spec),
  };
}

/** `KEY=VALUE` 多行 → 对象（界面里的环境变量框）。 */
function parsePairs(text) {
  const out = {};
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at <= 0) throw new Error(`环境变量要写成 KEY=VALUE：${line}`);
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

/** 参数框 → 数组（支持 "带 空格"、'带 空格'）。 */
function splitArgs(text) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let hit;
  while ((hit = re.exec(String(text ?? '')))) out.push(hit[1] ?? hit[2] ?? hit[3]);
  return out;
}

/**
 * 界面里的「系统集成 → 自定义连接器」（原「外部 MCP」）：列、加、删、试连、改只读/可写。
 *
 * 统一口径：**写盘走 `upsertServer`（同一份配置面），返回永远经过 `publicServer` 打码**；
 * 「试连」是真起进程/发请求（`probeServer`），因为它要证明的是「这台机器上现在连得上」。
 */
async function handleMcp(res, action, body) {
  try {
    if (action === 'add') {
      let spec;
      let missing = [];
      if (body.preset) {
        const built = buildPreset(body.preset, process.env);
        spec = built.spec;
        missing = built.missing;
        if (body.name) spec.name = String(body.name).trim();
        if (body.mode) spec.mode = body.mode;
        // 预设读本机环境变量；界面上再补一份（客户不想去设系统环境变量时用）
        const extra = parsePairs(body.env);
        spec.env = { ...spec.env, ...extra };
        if (Object.keys(extra).length) missing = missing.filter((key) => spec.env[key]);
      } else {
        spec = {
          name: body.name,
          transport: body.transport || (body.url ? 'http' : 'stdio'),
          command: body.command,
          args: Array.isArray(body.args) ? body.args : splitArgs(body.args),
          url: body.url,
          env: parsePairs(body.env),
          mode: body.mode || 'read',
          note: body.note,
        };
      }
      const saved = upsertServer(spec);
      return json(res, 200, { ok: true, server: publicServer(saved), missing, line: describeServer(saved) });
    }

    if (action === 'remove') {
      if (!body.name) return json(res, 400, { ok: false, error: '要删哪个？（name）' });
      return json(res, 200, { ok: removeServer(body.name) });
    }

    const { servers } = readServers();
    const name = String(body.name ?? '').toLowerCase();
    const found = servers.find((item) => item.name.toLowerCase() === name);
    if (!found) return json(res, 404, { ok: false, error: `没有这个 server：${body.name}` });

    if (action === 'mode') {
      const saved = upsertServer({ ...found, mode: body.mode });
      return json(res, 200, { ok: true, server: publicServer(saved), line: describeServer(saved) });
    }

    // B3 · 按需加载开关：工具多的 server 只给模型两颗门（list_tools / call_tool），别每步都为整份清单付钱。
    if (action === 'lazy') {
      const saved = upsertServer({ ...found, lazy: body.lazy === undefined ? !found.lazy : body.lazy === true });
      return json(res, 200, { ok: true, server: publicServer(saved), line: describeServer(saved) });
    }

    if (action === 'test') {
      let target = found;
      try {
        // ERP 环境投影出来的 server 里密钥是占位符：试连前解开（解不开就明确报出来）
        target = hydrateServer(found);
      } catch (error) {
        return json(res, 200, { ok: false, name: found.name, error: String(error?.message ?? error), stderr: [] });
      }
      const result = await probeServer(target, { log: () => {} });
      const kindOf = (tool) => classifyMcpTool({ server: found.name, tool: tool.name }).kind;
      const read = result.tools.filter((tool) => kindOf(tool) === 'read').length;
      const write = result.tools.length - read;
      const exposed = found.mode === 'read' ? read : result.tools.length;
      const peer = result.info?.serverInfo ?? {};
      return json(res, 200, {
        ok: !result.error,
        name: found.name,
        mode: found.mode,
        peer: peer.name ? `${peer.name} ${peer.version ?? ''}`.trim() : '',
        tools: result.tools.length,
        read,
        write,
        exposed,
        hidden: result.tools.length - exposed,
        toolNames: result.tools.map((tool) => `${tool.name}${found.mode === 'read' && kindOf(tool) !== 'read' ? '（不暴露）' : ''}`),
        error: result.error ?? '',
        stderr: (result.stderr ?? []).slice(-4),
      });
    }

    return json(res, 404, { ok: false, error: `不认识的 MCP 操作：${action}` });
  } catch (error) {
    return json(res, 400, { ok: false, error: String(error?.message ?? error) });
  }
}

/**
 * 界面里的「系统集成」（0.25.0 起叫 ERP 环境配置，0.70.0 起改这一页）：列、存、删、自检。
 *
 * 与 `/api/mcp` 的分工：那边是**机器口径**（命令 / URL / 权限），这边是**业务口径**
 * （环境编码 / 账套 / 服务地址 / 登录凭据），保存后由 `envs.mjs` 投影成一条 server。
 * 返回永远**不含密钥值**，只带 `hasSecret`。
 */
/**
 * 截图证据（0.29.0 · F）：`GET /api/shot?path=<绝对路径>`，只发**本机截图目录**里的图片。
 *
 * 边界（这是一个把本地文件读给页面看的口子，宽一点就是任意文件读取）：
 *   · 先 realpath（防 `..` 与符号链接/junction 绕路），再要求落点确实在 `<状态目录>\shots\` 里面；
 *   · 只认 png/jpg/webp 后缀（不按 content-type 猜，猜错也没关系 —— 它只是拒绝的理由变了）；
 *   · 仍然要 token（在路由前面统一校验过），`no-store` 不进缓存。
 */
function handleShot(req, res, url) {
  const file = String(url.searchParams.get('path') || '');
  if (!file) return json(res, 400, { error: '缺少 path（要一张截图的绝对路径）' });
  const root = join(stateDir(), 'shots');
  let real;
  try {
    real = realpathSync(resolve(file));
  } catch {
    return json(res, 404, { error: '截图不存在（可能已被清理）' });
  }
  if (!real.startsWith(root + sep)) {
    return json(res, 403, { error: '只允许看 AI见行自己的截图（shots 目录）' });
  }
  if (!/\.(png|jpe?g|webp)$/i.test(real)) return json(res, 415, { error: '只发图片' });
  if (!existsSync(real)) return json(res, 404, { error: '截图不存在（可能已被清理）' });
  const data = readFileSync(real);
  res.writeHead(200, {
    'content-type': real.toLowerCase().endsWith('.png') ? 'image/png' : (real.toLowerCase().endsWith('.webp') ? 'image/webp' : 'image/jpeg'),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': data.length,
  });
  res.end(data);
}

/* ---------------- PPT 页选区与动画时间轴（2026-12-07 · P2，只读） ----------------
 * `/ppt` 技能把一版 PPT 写成 `<项目>\deck.json`，`render_deck.py` 再产出 `.pptx` + `.render.json`，
 * `preview.ps1` 产出 `预览\NN.png` + `预览\layout.json`。界面这边只做「指着说」：
 * 列出页缩略图、按行列出这一页的文字、把每一族的动画画成时间轴。
 *
 * 边界（这三条路由都会把本地文件读给页面看）：
 *   · 目录先 realpath，再拒绝 `..`、盘符根目录与系统目录；读的永远是固定文件名；
 *   · deck / render / layout 都限大小，坏 JSON 只降级成一句原因，不把原始异常抛给人；
 *   · 图片只发 `<项目>\预览\` 里按页号命中的那一张，后缀白名单，`no-store` 不进缓存。
 * 这里**没有写接口**：要改动画由人提一句，agent 改 deck.json 再重跑 render（2026-12-07 用户定）。
 */
const PPT_JSON_MAX = 8 * 1024 * 1024;
const PPT_BOX_MAX = 60;
const PPT_IMAGE_RE = /\.(png|jpe?g|webp)$/i;

function pptSystemRoots() {
  const raw = [
    process.env.SystemRoot,
    process.env.windir,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramData,
    'C:\\$Recycle.Bin',
    'C:\\System Volume Information',
    'C:\\Recovery',
    'C:\\PerfLogs',
  ].filter(Boolean);
  const roots = [];
  for (const item of raw) {
    let real;
    try { real = resolve(item).toLowerCase().replace(/[\\/]+$/, ''); } catch { continue; }
    // 盘符根不能整条拉黑（否则 C: 上的项目全读不了）；盘符根由 pptLooksRoot 单独拦。
    if (/^[a-z]:$/.test(real)) continue;
    if (!roots.includes(real)) roots.push(real);
  }
  return roots;
}

function pptLooksRoot(real) {
  return /^[a-zA-Z]:[\\/]?$/.test(String(real || ''));
}

function pptResolveDir(raw, opts) {
  const allowRoot = Boolean(opts && opts.allowRoot);
  const dir = String(raw == null ? '' : raw).trim().replace(/^"(.*)"$/, '$1');
  if (!dir) return { ok: false, code: 'NO_DIR', error: '先选一个 PPT 项目目录（含 deck.json 或 .layout.json）' };
  if (!isAbsolute(dir)) return { ok: false, code: 'RELATIVE', error: '要填绝对路径，例如 D:\\资料\\某项目' };
  if (/(^|[\\/])\.\.([\\/]|$)/.test(dir)) return { ok: false, code: 'DOTDOT', error: '路径里不能有 ..' };
  let real;
  try { real = realpathSync(dir); } catch { return { ok: false, code: 'NOT_FOUND', error: '这个目录不存在，检查路径' }; }
  let stat;
  try { stat = statSync(real); } catch { return { ok: false, code: 'NOT_FOUND', error: '这个目录读不到（权限或已移除）' }; }
  if (!stat.isDirectory()) return { ok: false, code: 'NOT_DIR', error: '这个路径不是目录' };
  if (!allowRoot && pptLooksRoot(real)) return { ok: false, code: 'ROOT', error: '别选盘符根目录，选放 deck.json / .layout.json 的那一层' };
  const lower = real.toLowerCase().replace(/[\\/]+$/, '');
  for (const root of pptSystemRoots()) {
    if (lower === root || lower.startsWith(root + sep)) {
      return { ok: false, code: 'SYSTEM', error: '系统目录不读，选项目目录' };
    }
  }
  return { ok: true, dir: real };
}

/** 从 dir 往上找第一层带 deck.json 或 *.layout.json 的目录（最多 5 层）；找不到返回 null。 */
function pptWalkToDeck(dir) {
  let cur = dir;
  for (let i = 0; i < 5; i += 1) {
    try {
      if (statSync(join(cur, 'deck.json')).isFile()) return cur;
    } catch {
      return null;
    }
    if (pptFindHtmlLayout(cur)) return cur;
    const up = dirname(cur);
    if (!up || up === cur) return null;
    cur = up;
  }
  return null;
}

/** HTML 路线的项目目录里，`html2pptx.py --keep-json` 会写一份 `<名>.layout.json`（单位 CSS px）。
 *  有两份以上时取 mtime 最新的那一份 —— 跟「最近改过的那份 HTML」是同一轮。 */
function pptFindHtmlLayout(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  const found = [];
  for (const name of names) {
    if (!/\.layout\.json$/i.test(name)) continue;
    const full = join(dir, name);
    try { if (statSync(full).isFile()) found.push(full); } catch { /* 跳过读不到的 */ }
  }
  if (!found.length) return null;
  found.sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
  });
  return found[0];
}
function pptSubdir(dir, names) {
  let entries;
  try { entries = readdirSync(dir); } catch { return null; }
  for (const want of names) {
    const hit = entries.find((name) => name.toLowerCase() === want.toLowerCase());
    if (!hit) continue;
    const full = join(dir, hit);
    try { if (statSync(full).isDirectory()) return full; } catch { /* 换下一个候选 */ }
  }
  return null;
}

function pptPreviewDir(dir) {
  // `shots` 是 HTML 主线出样品时的目录名。带后缀的（shots-spec / shots-free）故意不认 ——
  // 一个 deck 有两个方向时，按名字猜不出哪一份配它，会配错图。要面板认，就导出到 `预览\`（见 SKILL.md §3.7）。
  return (
    pptSubdir(dir, ['预览', 'preview', 'shots']) ||
    pptSubdir(join(dir, 'out'), ['预览', 'preview', 'shots'])
  );
}

function pptFindRender(dir) {
  const found = [];
  for (const sub of ['', 'out']) {
    const where = sub ? join(dir, sub) : dir;
    let names;
    try { names = readdirSync(where); } catch { continue; }
    for (const name of names) {
      if (!/\.render\.json$/i.test(name) && !/^render\.json$/i.test(name)) continue;
      const full = join(where, name);
      try { if (statSync(full).isFile()) found.push(full); } catch { /* 跳过读不到的那份 */ }
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
  });
  return found[0];
}

/** 读一份 JSON，限大小；失败只回一句原因，不把 Node 的原始异常扔给人。 */
function pptReadJson(file) {
  if (!file) return { ok: false, error: '没有这个文件' };
  let size = 0;
  try { size = statSync(file).size; } catch { return { ok: false, error: '这个文件不在了' }; }
  if (size > PPT_JSON_MAX) {
    return { ok: false, error: `文件太大（${Math.round(size / 1024)} KB），只读 8 MB 以内的` };
  }
  let text;
  try {
    const buf = readFileSync(file);
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) text = buf.toString('utf16le').replace(/^\uFEFF/, '');
    else if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
      const swapped = Buffer.from(buf);
      swapped.swap16();
      text = swapped.toString('utf16le').replace(/^\uFEFF/, '');
    } else text = buf.toString('utf8').replace(/^\uFEFF/, '');
  } catch { return { ok: false, error: '这个文件读不到（权限或已移除）' }; }
  try { return { ok: true, data: JSON.parse(text) }; } catch { return { ok: false, error: '不是合法 JSON，先修好再打开' }; }
}

/** 预览图的页号 → 文件名。兼容 `01.png` / `1.png` / `slide-1.png` / `page-1.png`。 */
function pptImageMap(previewDir) {
  const map = new Map();
  if (!previewDir) return map;
  let names;
  try { names = readdirSync(previewDir); } catch { return map; }
  const patterns = [
    /^slide[-_ ]?0*(\d+)\.(png|jpe?g|webp)$/i,
    /^page[-_ ]?0*(\d+)\.(png|jpe?g|webp)$/i,
    /^0*(\d+)\.(png|jpe?g|webp)$/i,
  ];
  for (const name of names) {
    if (!PPT_IMAGE_RE.test(name)) continue;
    let page = 0;
    for (const re of patterns) {
      const m = re.exec(name);
      if (m) { page = Number(m[1]); break; }
    }
    if (!Number.isInteger(page) || page < 1) continue;
    const cur = map.get(page);
    if (!cur || (/\.png$/i.test(name) && !/\.png$/i.test(cur))) map.set(page, name);
  }
  return map;
}

const PPT_FIELD_LABELS = {
  kicker: '眉题', meta_top: '页顶', number: '编号', title: '标题', subtitle: '副题',
  lead: '导语', brand: '品牌', meta: '页脚', callout: '提示条', note: '备注',
  quote: '引文', source: '出处', caption: '图注', label: '标签', value: '数值', unit: '单位',
};

/** deck.json 的一页 → 按行拆开的可引用段。render.json 没有元素坐标，这是默认退路。 */
function pptPageBlocks(page) {
  const out = [];
  const push = (label, value) => {
    const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (!text) return;
    out.push({ label, text: text.length > 220 ? `${text.slice(0, 217)}…` : text });
  };
  if (!page || typeof page !== 'object') return out;
  for (const key of ['kicker', 'meta_top', 'number', 'title', 'subtitle', 'lead']) {
    push(PPT_FIELD_LABELS[key], page[key]);
  }
  if (Array.isArray(page.bullets)) page.bullets.forEach((v) => push('要点', v));
  if (Array.isArray(page.items)) page.items.forEach((v) => push('条目', v));
  if (Array.isArray(page.cards)) {
    page.cards.forEach((card) => {
      if (!card || typeof card !== 'object') { push('卡片', card); return; }
      const head = [card.label, card.title].filter(Boolean).join(' · ');
      push('卡片', card.body ? `${head}：${card.body}` : (head || card.body));
    });
  }
  if (Array.isArray(page.metrics)) {
    page.metrics.forEach((m) => {
      if (!m || typeof m !== 'object') { push('数字', m); return; }
      push('数字', [`${m.value == null ? '' : m.value}${m.unit == null ? '' : m.unit}`, m.label, m.note]
        .filter(Boolean).join(' · '));
    });
  }
  if (Array.isArray(page.steps)) {
    page.steps.forEach((s) => {
      if (!s || typeof s !== 'object') { push('步骤', s); return; }
      push('步骤', s.body ? `${s.title}：${s.body}` : s.title);
    });
  }
  if (Array.isArray(page.columns) && Array.isArray(page.rows)) {
    page.rows.forEach((row) => push('表格', (Array.isArray(row) ? row : [row]).filter(Boolean).join(' · ')));
  }
  for (const side of ['left', 'right']) {
    const obj = page[side];
    if (!obj || typeof obj !== 'object') continue;
    const head = obj.head || (side === 'left' ? '左栏' : '右栏');
    const items = Array.isArray(obj.items) ? obj.items.filter(Boolean) : [];
    push('对比', items.length ? `${head}：${items.join(' / ')}` : head);
  }
  if (page.quote || page.source) push('引文', [page.quote, page.source].filter(Boolean).join(' —— '));
  push('图注', page.caption);
  push('提示条', page.callout);
  push('备注', page.note);
  push('品牌', page.brand);
  push('页脚', page.meta);
  const seen = new Set();
  return out.filter((item) => {
    const key = item.label + '\u0000' + item.text;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function pptAnimSpec(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  const targets = Array.isArray(spec.targets)
    ? spec.targets.filter((n) => Number.isInteger(n))
    : (spec.targets === 'text' ? 'text' : 'all');
  return {
    duration: num(spec.duration, 500),
    delay: num(spec.delay, 0),
    stagger: num(spec.stagger, 150),
    targets,
  };
}

function pptDeckPayload(data) {
  const meta = data && typeof data.meta === 'object' && data.meta ? data.meta : {};
  const pages = data && Array.isArray(data.pages) ? data.pages : [];
  return {
    title: String(meta.title || ''),
    pageCount: pages.length,
    pages: pages.map((page, i) => {
      const anim = page && typeof page.animations === 'object' && page.animations ? page.animations : null;
      return {
        index: i + 1,
        type: String((page && page.type) || ''),
        title: String((page && (page.title || page.quote)) || ''),
        blocks: pptPageBlocks(page),
        animations: anim ? { enter: pptAnimSpec(anim.enter), exit: pptAnimSpec(anim.exit) } : null,
      };
    }),
  };
}

function pptRenderPayload(data) {
  if (!data || typeof data !== 'object') return null;
  const pages = Array.isArray(data.pages) ? data.pages : [];
  return {
    style: String(data.style || ''),
    ok: data.ok !== false,
    pages: pages.map((page, i) => ({
      index: Number(page && page.index) || i + 1,
      type: String((page && page.type) || ''),
      title: String((page && page.title) || ''),
      animations: Number.isFinite(Number(page && page.animations)) ? Number(page.animations) : -1,
      overflow: Boolean(page && page.overflow),
    })),
  };
}

function pptLayoutPayload(data) {
  if (!data || typeof data !== 'object') return null;
  const slides = Array.isArray(data.slides) ? data.slides : [];
  return {
    engine: String(data.engine || ''),
    available: data.available !== false,
    issues: (Array.isArray(data.issues) ? data.issues : []).slice(0, 20).map((issue) => ({
      page: Number(issue && issue.page) || 0,
      kind: String((issue && issue.kind) || ''),
      text: String((issue && issue.text) || '').slice(0, 120),
      detail: String((issue && issue.detail) || '').slice(0, 200),
    })),
    slides: slides.map((slide) => {
      const boxes = Array.isArray(slide && slide.boxes) ? slide.boxes : [];
      return {
        page: Number(slide && slide.page) || 0,
        animations: Number.isFinite(Number(slide && slide.animations)) ? Number(slide.animations) : -1,
        boxes: boxes
          .filter((box) => box && String(box.text || '').trim())
          .slice(0, PPT_BOX_MAX)
          .map((box) => ({
            text: String(box.text || '').replace(/\s+/g, ' ').trim().slice(0, 160),
            left: Number(box.shape_left) || 0,
            top: Number(box.shape_top) || 0,
            width: Number(box.shape_width) || 0,
            height: Number(box.shape_height) || 0,
          })),
      };
    }),
  };
}

/** html2pptx 的 layout.json（`{pages:[{w,h,items:[{k,x,y,w,h,runs,lh}]}]}`，单位 CSS px）
 *  → 面板用的 `{deck, layout}`。
 *
 *  为什么要转：页面按 **960×540 pt** 贴框（`b.left / 960 * 100`），而 html2pptx 画布是 1280×720 px。
 *  1pt = 1.333px ⇒ 1280 × 0.75 = 960、720 × 0.75 = 540，所以这里只做 px → pt，前端一行都不用改。
 *  `items` 里只取 `k === 'text'`：矩形和线没有文字，点它也没法「指着说改这句」。 */
function pptHtmlLayoutPayload(data) {
  if (!data || typeof data !== 'object') return null;
  const pages = Array.isArray(data.pages) ? data.pages : [];
  if (!pages.length) return null;
  const toPt = (v) => Number(v || 0) * 0.75;
  const textOf = (item) => {
    const runs = Array.isArray(item && item.runs) ? item.runs : [];
    return runs.map((r) => (r && r.br ? '\n' : String((r && r.t) || ''))).join('').replace(/\s+/g, ' ').trim();
  };
  const sizeOf = (item) => {
    const runs = Array.isArray(item && item.runs) ? item.runs : [];
    return runs.reduce((max, r) => Math.max(max, Number((r && r.size) || 0)), 0);
  };
  const slides = pages.map((page, i) => {
    const items = (Array.isArray(page && page.items) ? page.items : []).filter((item) => item && item.k === 'text' && textOf(item));
    return { page: i + 1, animations: -1, texts: items };
  });
  return {
    layout: {
      engine: 'html2pptx',
      available: true,
      issues: [],
      slides: slides.map((slide) => ({
        page: slide.page,
        animations: -1,
        boxes: slide.texts.slice(0, PPT_BOX_MAX).map((item) => ({
          text: textOf(item).slice(0, 160),
          left: toPt(item.x),
          top: toPt(item.y),
          width: toPt(item.w),
          height: toPt(item.h),
        })),
      })),
    },
    deck: {
      title: '',
      pageCount: pages.length,
      pages: slides.map((slide) => {
        // 这一页字号最大的那段当标题：跟人扫一眼图时先看到的那个东西一致
        const head = slide.texts.slice().sort((a, b) => sizeOf(b) - sizeOf(a))[0];
        return {
          index: slide.page,
          type: 'html',
          title: head ? textOf(head).slice(0, 60) : `第 ${slide.page} 页`,
          blocks: slide.texts.slice(0, 12).map((item) => ({ label: '文字', text: textOf(item).slice(0, 220) })),
          animations: null,
        };
      }),
    },
  };
}

function handlePptProject(req, res, url) {
  const got = pptResolveDir(url.searchParams.get('dir'));
  if (!got.ok) return json(res, 400, { ok: false, code: got.code, error: got.error });
  const dir = got.dir;
  const deckPath = join(dir, 'deck.json');
  const htmlLayoutFile = pptFindHtmlLayout(dir);
  const previewDir = pptPreviewDir(dir);
  const layoutPath = previewDir ? join(previewDir, 'layout.json') : '';
  const hasDeck = existsSync(deckPath);
  const hasHtml = Boolean(htmlLayoutFile);
  const hasLayout = Boolean(layoutPath) && existsSync(layoutPath);
  if (!hasDeck && !hasHtml && !hasLayout) {
    return json(res, 400, {
      ok: false,
      code: 'NO_PROJECT',
      error: '这个目录里没有 deck.json，也没有 *.layout.json 或 预览\\layout.json',
    });
  }
  const warnings = [];
  let deck = null;
  let render = null;
  let layout = null;
  if (hasDeck) {
    const read = pptReadJson(deckPath);
    if (read.ok) deck = pptDeckPayload(read.data);
    else warnings.push(`deck.json 没读进来：${read.error}`);
  } else if (hasHtml) {
    // 路线 A（HTML 主线）：一份 layout.json 同时给出页数和每段的框，deck 由它合成
    const read = pptReadJson(htmlLayoutFile);
    if (read.ok) {
      const conv = pptHtmlLayoutPayload(read.data);
      if (conv) { deck = conv.deck; layout = conv.layout; }
      else warnings.push('layout.json 里没有页（.slide 一个都没抽到？）');
    } else warnings.push(`layout.json 没读进来：${read.error}`);
  }
  const renderPath = pptFindRender(dir);
  if (renderPath && hasDeck) {
    const read = pptReadJson(renderPath);
    if (read.ok) render = pptRenderPayload(read.data);
    else warnings.push(`render.json 没读进来：${read.error}`);
  }
  if (hasLayout && !layout) {
    const read = pptReadJson(layoutPath);
    if (read.ok) layout = pptLayoutPayload(read.data);
    else warnings.push(`layout.json 没读进来：${read.error}`);
  }
  const images = [];
  for (const [page, name] of [...pptImageMap(previewDir).entries()].sort((a, b) => a[0] - b[0])) {
    images.push({ page, name });
  }
  const pageCount = (deck && deck.pageCount) || (layout && layout.slides.length) || images.length;
  if (!deck && !layout && !images.length) {
    return json(res, 400, { ok: false, code: 'EMPTY', error: '这个目录里没有能读的页数据' });
  }
  return json(res, 200, {
    ok: true,
    dir,
    // 'deck' = 老路线（deck.json + render_deck.py）；'html' = HTML 主线（<名>.layout.json）；'layout' = 只有预览版 layout.json
    source: hasDeck ? 'deck' : (hasHtml ? 'html' : 'layout'),
    deckPath: hasDeck ? deckPath : null,
    htmlLayoutPath: hasHtml ? htmlLayoutFile : null,
    renderPath: renderPath && hasDeck ? renderPath : null,
    layoutPath: hasLayout ? layoutPath : null,
    previewDir: previewDir || null,
    pageCount,
    deck,
    render,
    layout,
    images,
    warnings,
  });
}

function handlePptShot(req, res, url) {
  const got = pptResolveDir(url.searchParams.get('dir'));
  if (!got.ok) return json(res, 400, { ok: false, code: got.code, error: got.error });
  const page = Number(url.searchParams.get('page'));
  if (!Number.isInteger(page) || page < 1 || page > 999) {
    return json(res, 400, { ok: false, error: '页号要 1 到 999 的整数' });
  }
  const previewDir = pptPreviewDir(got.dir);
  if (!previewDir) return json(res, 404, { ok: false, error: '这个项目还没有预览目录，先跑 preview.ps1' });
  const name = pptImageMap(previewDir).get(page);
  if (!name) return json(res, 404, { ok: false, error: `第 ${page} 页没有预览图` });
  let root;
  let real;
  try {
    root = realpathSync(previewDir);
    real = realpathSync(join(previewDir, name));
  } catch {
    return json(res, 404, { ok: false, error: '预览图不在了' });
  }
  if (!real.startsWith(root + sep)) {
    return json(res, 403, { ok: false, error: '只允许看这个项目 预览 目录里的图' });
  }
  if (!PPT_IMAGE_RE.test(real)) return json(res, 415, { ok: false, error: '只发图片' });
  const data = readFileSync(real);
  const lower = real.toLowerCase();
  res.writeHead(200, {
    'content-type': lower.endsWith('.png') ? 'image/png' : (lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg'),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': data.length,
  });
  res.end(data);
}

/* ---------------- 选目录：走 Windows 原生选择框（2026-12-08） ----------------
 * 用户原话：「文件地址框做成类似截图3这种选择式的。」
 * 所以页面不再自绘目录树，改为点一下由服务端弹 **IFileOpenDialog + FOS_PICKFOLDERS**（截图3 那个框）。
 *
 * 三条边界：
 *   · 一次只开一个框（连点两下不会叠两层，第二个请求回 409）；等超过 5 分钟就掐掉，别把请求永远挂着；
 *   · 脚本内嵌在这个文件里（不打外部 .ps1）：分发版是单 exe，多一个文件就多一处装不全的风险；
 *     结果写进临时文件而不是接管道 —— 中文路径不经过代码页，怎么都不会乱码；
 *   · 选回来的路径**照样过 pptResolveDir**：原生框里能选盘符根和系统目录，这里仍然拒。
 *
 * 2.9.4：**从「选文件夹」改成「选 deck.json」**。用户对着文件夹选择框问「这个能打开什么文件？
 * 怎么什么都看不到？」—— 文件夹框按设计只列目录，落在一个只有文件的目录里就是一片空白，
 * 而且它要的不是随便一个目录，是**放 deck.json 的那一层**。改成文件框 + 过滤器 = 看得见文件、
 * 点文件名就知道选的是什么，目录取它所在的上一层。
 */
const PPT_PICK_TIMEOUT_MS = 300000;

/** PowerShell 端：编译一段 C# 调 IFileOpenDialog（选 deck.json），把文件全路径写进 __OUT__。 */
const PPT_PICK_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$out = '__OUT__'
$initial = '__INITIAL__'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace SeeActPick
{
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    internal class FileOpenDialogRcw { }

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IFileDialog
    {
        [PreserveSig] int Show(IntPtr hwndOwner);
        void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
        void SetFileTypeIndex(uint iFileType);
        void GetFileTypeIndex(out uint piFileType);
        void Advise(IntPtr pfde, out uint pdwCookie);
        void Unadvise(uint dwCookie);
        void SetOptions(uint fos);
        void GetOptions(out uint pfos);
        void SetDefaultFolder(IShellItem psi);
        void SetFolder(IShellItem psi);
        void GetFolder(out IShellItem ppsi);
        void GetCurrentSelection(out IShellItem ppsi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        void GetResult(out IShellItem ppsi);
        void AddPlace(IShellItem psi, int fdap);
        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
        void Close([MarshalAs(UnmanagedType.Error)] int hr);
        void SetClientGuid(ref Guid guid);
        void ClearClientData();
        void SetFilter(IntPtr pFilter);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IShellItem
    {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetParent(out IShellItem ppsi);
        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
        void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
        void Compare(IShellItem psi, uint hint, out int piOrder);
    }

    public static class FolderPicker
    {
        private const uint FOS_NOCHANGEDIR = 0x00000008;
        private const uint FOS_FILEMUSTEXIST = 0x00001000;
        private const uint FOS_FORCEFILESYSTEM = 0x00000040;
        private const uint FOS_PATHMUSTEXIST = 0x00000800;
        private const uint SIGDN_FILESYSPATH = 0x80058000;
        private const int HR_CANCELLED = unchecked((int)0x800704C7);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct COMDLG_FILTERSPEC
        {
            public string pszName;
            public string pszSpec;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        private static extern IShellItem SHCreateItemFromParsingName(
            [MarshalAs(UnmanagedType.LPWStr)] string pszPath, IntPtr pbc,
            [MarshalAs(UnmanagedType.LPStruct)] Guid riid);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        /* 2.9.8：人手上的「源稿」通常就是他看到的那份 .pptx，所以框里也列它 —— 选 .pptx 就找同目录的 deck.json
           （面板预览读的是 deck.json，.pptx 只是渲染结果）。 */
        private static void ApplyFilters(IFileDialog dialog)
        {
            COMDLG_FILTERSPEC[] specs = new COMDLG_FILTERSPEC[3];
            specs[0].pszName = "PPT 源稿（deck.json / *.pptx）";
            specs[0].pszSpec = "deck.json;*.pptx";
            specs[1].pszName = "PPT 文件（*.pptx）";
            specs[1].pszSpec = "*.pptx";
            specs[2].pszName = "JSON 文件（*.json）";
            specs[2].pszSpec = "*.json";
            int one = Marshal.SizeOf(typeof(COMDLG_FILTERSPEC));
            IntPtr block = Marshal.AllocCoTaskMem(one * specs.Length);
            try
            {
                for (int i = 0; i < specs.Length; i++)
                {
                    Marshal.StructureToPtr(specs[i], (IntPtr)(block.ToInt64() + i * one), false);
                }
                dialog.SetFileTypes((uint)specs.Length, block);
                dialog.SetFileTypeIndex(1);
            }
            finally
            {
                Marshal.FreeCoTaskMem(block);
            }
        }

        public static string Show(string title, string initial)
        {
            IFileDialog dialog = (IFileDialog)new FileOpenDialogRcw();
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions((options | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR | FOS_FILEMUSTEXIST) & ~0x00000020u);
            if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);
            dialog.SetOkButtonLabel("用这个目录");
            ApplyFilters(dialog);
            if (!string.IsNullOrEmpty(initial))
            {
                try
                {
                    IShellItem start = SHCreateItemFromParsingName(initial, IntPtr.Zero, typeof(IShellItem).GUID);
                    if (start != null) dialog.SetFolder(start);
                }
                catch { }
            }
            int hr = dialog.Show(GetForegroundWindow());
            if (hr == HR_CANCELLED) return string.Empty;
            if (hr != 0) Marshal.ThrowExceptionForHR(hr);
            IShellItem picked;
            dialog.GetResult(out picked);
            string path;
            picked.GetDisplayName(SIGDN_FILESYSPATH, out path);
            return path ?? string.Empty;
        }
    }
}
'@
  $picked = [SeeActPick.FolderPicker]::Show('选择 PPT 源稿（项目里的 deck.json；选 .pptx 也会找到同项目的 deck.json）', $initial)
  [IO.File]::WriteAllText($out, $picked, (New-Object System.Text.UTF8Encoding $false))
} catch {
  [IO.File]::WriteAllText($out, 'ERR:' + $_.Exception.Message, (New-Object System.Text.UTF8Encoding $false))
}
`;

let pptPickBusy = false;

function windowsPowershell() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const full = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell.exe';
}

/** 弹一次原生选择框，等人选完（或取消 / 超时）。返回 {ok,path} / {ok:false,cancelled:true} / {ok:false,code,error}。 */
function pptPickNativeFile(initialDir) {
  return new Promise((done) => {
    const outFile = join(tmpdir(), `seeact-ppt-pick-${process.pid}-${Date.now()}.txt`);
    const quote = (text) => String(text || '').replace(/'/g, "''");
    const script = PPT_PICK_SCRIPT
      .replace('__OUT__', () => quote(outFile))
      .replace('__INITIAL__', () => quote(initialDir));
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    let child = null;
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      try { rmSync(outFile, { force: true }); } catch { /* 删不掉就留着，反正是临时目录 */ }
      done(payload);
    };
    try {
      child = spawn(windowsPowershell(),
        ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      finish({ ok: false, code: 'PICK_FAILED', error: `起不了系统选择框：${String(error?.message ?? error).slice(0, 120)}` });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已经退了 */ }
      finish({ ok: false, code: 'PICK_TIMEOUT', error: '选择框开着超过 5 分钟，已经收掉，再点一次' });
    }, PPT_PICK_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      finish({ ok: false, code: 'PICK_FAILED', error: `起不了系统选择框：${String(error?.message ?? error).slice(0, 120)}` });
    });
    child.on('exit', () => {
      clearTimeout(timer);
      let text = '';
      try { text = readFileSync(outFile, 'utf8'); } catch { text = ''; }
      const picked = text.replace(/^\uFEFF/, '').trim();
      if (picked.startsWith('ERR:')) {
        return finish({ ok: false, code: 'PICK_FAILED', error: `系统选择框没弹出来：${picked.slice(4, 200)}` });
      }
      if (!picked) return finish({ ok: false, cancelled: true });
      finish({ ok: true, path: picked });
    });
  });
}

async function handlePptPick(req, res) {
  let body = {};
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    body = {};
  }
  if (pptPickBusy) {
    return json(res, 409, { ok: false, code: 'PICK_BUSY', error: '选择框已经开着，先在里面选完（或按 Esc 取消）' });
  }
  // 上次选过的目录当起点；不合法就让它从默认位置开始，不报错。
  // 2.9.4：起点自己没 deck.json 就往上找几层 —— 用户上次可能停在 assets\ 这种子目录里，
  // 一打开又对着空文件夹（他原话「怎么什么都看不到」）。
  const been = String(body?.dir || '').trim();
  let initial = '';
  if (been) {
    const got = pptResolveDir(been, { allowRoot: true });
    if (got.ok) initial = pptWalkToDeck(got.dir) || got.dir;
  }
  pptPickBusy = true;
  let picked;
  try {
    picked = await pptPickNativeFile(initial);
  } finally {
    pptPickBusy = false;
  }
  if (picked.cancelled) return json(res, 200, { ok: false, cancelled: true });
  if (!picked.ok) return json(res, 500, { ok: false, code: picked.code || 'PICK_FAILED', error: picked.error || '选择框没弹出来' });
  // 选的是文件 → 项目目录就是它所在的上一层；万一系统回了目录，就当目录用。
  let dir = picked.path;
  let viaPptx = false;
  try {
    if (statSync(picked.path).isFile()) dir = dirname(picked.path);
  } catch {
    return json(res, 400, { ok: false, code: 'NOT_FOUND', error: '选中的那个文件不在了，再选一次' });
  }
  /* 2.9.8：人手上的「源稿」常常是 .pptx（渲染结果）。面板预览读 deck.json，所以选 .pptx 时找同项目的 deck.json ——
     有就照常打开（并告诉人这层关系），没有就明说那份 pptx 是渲染件，别让人对着空页面猜。 */
  if (/\.pptx$/i.test(picked.path)) {
    const deck = join(dir, 'deck.json');
    const hasDeck = (() => { try { return statSync(deck).isFile(); } catch { return false; } })();
    if (!hasDeck) {
      return json(res, 400, {
        ok: false,
        code: 'NEED_DECK',
        path: picked.path,
        error: `「${basename(picked.path)}」是渲染出来的 PPT；面板改的是同项目的 deck.json，而这个文件夹里没有。`
          + '把这份 pptx 交给见行说一句「按这份做一版可改的源稿」—— 我生成 deck.json 后直接打开预览给你看。',
      });
    }
    viaPptx = true;
  }
  const got = pptResolveDir(dir);
  if (!got.ok) return json(res, 400, { ok: false, code: got.code, error: got.error });
  // 选错层级在原生框里太容易发生（挑了 assets\ 里的某个 json 也行），当场说清楚，别让人对着空页面猜。
  try {
    if (!statSync(join(got.dir, 'deck.json')).isFile()) {
      return json(res, 400, {
        ok: false,
        code: 'NO_DECK',
        error: `这个目录里没有 deck.json：${got.dir}（选放 deck.json 的那一层）`,
      });
    }
  } catch {
    return json(res, 400, {
      ok: false,
      code: 'NO_DECK',
      error: `这个目录里没有 deck.json：${got.dir}（选放 deck.json 的那一层）`,
    });
  }
  return json(res, 200, { ok: true, viaPptx, dir: got.dir, file: picked.path });
}

/**
 * 消息里的附件（0.80.1）：`GET /api/attach/file?path=` 与 `POST /api/attach/open`。
 *
 * 为什么要有：发出去的截图以前在气泡里只是一行「🖼 image.png 756.0 KB」—— 看不见、也点不开。
 * 现在图片直接是缩略图、点开是大图；其它文件点一下交给系统默认程序打开（Excel / Word / PDF 各用各的）。
 *
 * 边界与 `/api/shot` 同一套（这是一个把本地文件读给页面、甚至交给系统执行的入口）：
 *   · 先 realpath（防 `..` 与符号链接 / junction 绕路），再要求落点确实在 `<状态目录>\附件\` 里；
 *   · 读的那条只认图片（png/jpg/webp/gif/bmp），`no-store` 不进缓存；
 *   · 两条都要 token（路由前面统一校验过）。
 */
function attachmentReal(res, file) {
  if (!file) {
    json(res, 400, { ok: false, error: '缺少 path（要附件的绝对路径）' });
    return null;
  }
  // 附件根目录可能经过 junction / 符号链接（状态目录被搬过）：比较前先归一，
  // 否则真路径与字面路径对不上，好好的附件会被当成越界。
  let root = attachmentsDir();
  try {
    root = realpathSync(root);
  } catch { /* 目录还没建：下面的 exists 检查会拦 */ }
  let real;
  try {
    real = realpathSync(resolve(file));
  } catch {
    json(res, 404, { ok: false, error: '附件不在了（可能已被清理）' });
    return null;
  }
  if (!real.startsWith(root + sep)) {
    json(res, 403, { ok: false, error: '只允许看这一条消息里的附件（附件目录）' });
    return null;
  }
  if (!existsSync(real)) {
    json(res, 404, { ok: false, error: '附件不在了（可能已被清理）' });
    return null;
  }
  return real;
}

function handleAttachFile(req, res, url) {
  const real = attachmentReal(res, String(url.searchParams.get('path') || ''));
  if (!real) return;
  if (!isImagePath(real)) return json(res, 415, { ok: false, error: '只发图片（其它文件点一下用系统程序打开）' });
  const ext = real.toLowerCase().slice(real.lastIndexOf('.') + 1);
  const mime = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
  }[ext] || 'application/octet-stream';
  const data = readFileSync(real);
  res.writeHead(200, {
    'content-type': mime,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': data.length,
  });
  res.end(data);
}

async function handleAttachOpen(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
  }
  const real = attachmentReal(res, String(body.path || ''));
  if (!real) return;
  try {
    if (!statSync(real).isFile()) return json(res, 400, { ok: false, error: '不是文件（目录不能这样打开）' });
  } catch {
    return json(res, 404, { ok: false, error: '附件不在了（可能已被清理）' });
  }
  try {
    // 和「打开浏览器」同一条路：交给 shell 按扩展名找默认程序（不经 cmd，路径里的空格/中文不用转义）。
    spawn('rundll32', ['url.dll,FileProtocolHandler', real], { stdio: 'ignore', detached: true }).unref();
    return json(res, 200, { ok: true, path: real });
  } catch (error) {
    return json(res, 500, { ok: false, error: `打不开：${String(error?.message ?? error)}` });
  }
}

/**
 * 对话正文里的本机路径（2026-11-24）：点路径 = 用默认程序打开，点「位置」= 在资源管理器里定位。
 *
 * 为什么要服务端做：页面跑在 WebView2 里，点一行字打不开本机文件。而 `/api/attach/open` 只管
 * **上传的附件**（路径由服务端在附件目录里拼，天然可信）；这里是模型在正文里写的**导出文件**
 * （`文档\见行导出\…xlsx`），路径由模型给 —— 所以要把关，别让「点一下看看」变成「跑一段代码」：
 *   · 只认绝对路径、必须真在盘上；`http(s)://` 一律拒（界面仍然没有「点一下就离开本页」那条路）；
 *   · 可执行的扩展名一律拒（.exe / .msi / .bat / .ps1 / .lnk …）—— 点了就等于运行一个模型写的程序；
 *   · 只做「打开」与「定位」，不改不删。
 *
 * `SEEACT_NO_OPEN=1` 只给台架用：走完同样的校验后不真起进程（不然每跑一次台架就弹一个记事本）。
 */
const NO_OPEN_EXT = new Set([
  '.exe', '.msi', '.msp', '.bat', '.cmd', '.com', '.scr', '.pif', '.ps1', '.psm1', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.hta', '.lnk', '.url', '.reg', '.msc', '.cpl', '.jar', '.dll',
  '.ocx', '.sys', '.apk',
]);

async function handleOpenLocal(req, res, mode) {
  let body;
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
  }
  const raw = String(body.path || '').trim();
  if (!raw) return json(res, 400, { ok: false, error: '没给路径' });
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    return json(res, 400, { ok: false, error: '这是网址，不是本机文件（界面不代开网址）' });
  }
  if (!isAbsolute(raw)) {
    return json(res, 400, { ok: false, error: '只认本机绝对路径（像 C:\\…\\报告.xlsx 这样）' });
  }
  let stat;
  try {
    stat = statSync(raw);
  } catch {
    return json(res, 404, { ok: false, error: '这个文件不在了（被删 / 挪过位置？）' });
  }
  const ext = extname(raw).toLowerCase();
  if (!stat.isDirectory() && NO_OPEN_EXT.has(ext)) {
    return json(res, 400, { ok: false, error: `「${ext}」这类文件不代开：想运行请自己双击（怕在聊天里误点别人写的程序）` });
  }
  if (process.env.SEEACT_NO_OPEN === '1') return json(res, 200, { ok: true, dry: true, path: raw });
  try {
    if (mode === 'reveal') {
      // 和 core/files.mjs 的 `file open` 同一个动作：资源管理器选中它（经 explorer，不经 cmd —— 路径里的
      // 空格、中文、`&` 都不用转义）。
      const child = spawn('explorer.exe', [`/select,${raw}`], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    } else if (stat.isDirectory()) {
      const child = spawn('explorer.exe', [raw], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    } else {
      // 和「打开浏览器」「打开附件」同一条路：交给 shell 按扩展名找默认程序。
      spawn('rundll32', ['url.dll,FileProtocolHandler', raw], { stdio: 'ignore', detached: true }).unref();
    }
    return json(res, 200, { ok: true, path: raw });
  } catch (error) {
    return json(res, 500, { ok: false, error: `打不开：${String(error?.message ?? error)}` });
  }
}

async function handleErp(res, action, body) {
  try {
    if (action === 'list') {
      return json(res, 200, listEnvs());
    }

    if (action === 'save') {
      const { env, server } = saveEnv(body);
      const view = publicEnv(env);
      return json(res, 200, {
        ok: true,
        env: view,
        server: publicServer(server),
        missing: view.missing,
        line: describeServer(server),
      });
    }

    if (action === 'remove') {
      return json(res, 200, { ok: removeEnv(body.code) });
    }

    if (action === 'toggle') {
      const { envs } = readEnvs();
      const found = envs.find((item) => item.code.toLowerCase() === String(body.code ?? '').toLowerCase());
      if (!found) return json(res, 404, { ok: false, error: `没有这个环境：${body.code}` });
      const { env, server } = saveEnv({ ...found, enabled: body.enabled !== false });
      return json(res, 200, { ok: true, env: publicEnv(env), line: describeServer(server) });
    }

    // 0.41.0：编辑对话框里的「读取账套」与「测试登录」。
    // 两条都**不落盘**：账套列表只读；登录只用表单里这一份凭据（编辑已有环境时允许用已存的密钥）。
    if (action === 'datacenters') {
      try {
        return json(res, 200, { ok: true, ...(await listDataCenters({ serverUrl: body.serverUrl })) });
      } catch (error) {
        return json(res, 200, { ok: false, error: String(error?.message ?? error) });
      }
    }

    if (action === 'login') {
      try {
        let secret = typeof body.secret === 'string' ? body.secret : '';
        if (!secret && body.code) secret = readSecret(body.code);
        // 0.46.0：两种登录方式各走各的接口（密钥 = LoginByAppSecret；账号密码 = ValidateUser）。
        if (String(body.loginType ?? '').toLowerCase() === 'password') {
          return json(res, 200, await loginByPassword({
            serverUrl: body.serverUrl,
            acctId: body.acctId,
            user: body.user,
            password: secret,
            lcid: body.lcid,
          }));
        }
        return json(res, 200, await loginByAppSecret({
          serverUrl: body.serverUrl,
          acctId: body.acctId,
          user: body.user,
          appId: body.appId,
          secret,
          lcid: body.lcid,
        }));
      } catch (error) {
        return json(res, 200, { ok: false, error: String(error?.message ?? error) });
      }
    }

    // 0.77.0：只读数据库的「测试连接」—— 表单里这份配置（还没保存也能测），密钥用表单的或已存的。
    if (action === 'sql-test') {
      const preset = String(body.preset ?? '').toLowerCase();
      if (preset !== 'sqlserver' && preset !== 'oracle') {
        return json(res, 400, { ok: false, error: 'sql-test 只支持 sqlserver / oracle' });
      }
      try {
        const { normalizeSqlConfig, testConnection } = await import('../mcp/sql.mjs');
        const config = normalizeSqlConfig({
          dialect: preset === 'oracle' ? 'oracle' : 'mssql',
          host: body.host,
          port: body.port,
          database: body.database,
          instance: body.instance,
          user: body.user,
          schema: body.schema,
          encrypt: body.encrypt,
          maxRows: body.maxRows,
        });
        let secret = typeof body.secret === 'string' ? body.secret : '';
        if (!secret && body.code) secret = readSecret(body.code);
        const info = await testConnection(config, secret);
        return json(res, 200, { ok: true, ...info });
      } catch (error) {
        return json(res, 200, { ok: false, error: String(error?.message ?? error) });
      }
    }

    if (action === 'test') {
      const { envs } = readEnvs();
      const env = envs.find((item) => item.code.toLowerCase() === String(body.code ?? '').toLowerCase());
      if (!env) return json(res, 404, { ok: false, error: `没有这个环境：${body.code}` });
      const missing = missingFields(env);
      if (missing.length) return json(res, 200, { ok: false, code: env.code, error: `还缺：${missing.join('、')}`, stderr: [] });
      // 只读数据库：握手只能证明进程起得来，这里要真连一次（网络 / 账号 / 库名都得通）。
      if (env.preset === 'sqlserver' || env.preset === 'oracle') {
        try {
          const { testConnection } = await import('../mcp/sql.mjs');
          const info = await testConnection(sqlConfigOf(env), readSecret(env.code));
          return json(res, 200, {
            ok: true,
            code: env.code,
            mode: 'read',
            tools: 3,
            read: 3,
            write: 0,
            exposed: 3,
            hidden: 0,
            toolNames: ['query', 'list_tables', 'describe_table'],
            ...info,
            error: '',
            stderr: [],
          });
        } catch (error) {
          return json(res, 200, { ok: false, code: env.code, error: String(error?.message ?? error), stderr: [] });
        }
      }
      let spec;
      try {
        spec = hydrateServer(envToServerSpec(env));
      } catch (error) {
        return json(res, 200, { ok: false, code: env.code, error: String(error?.message ?? error), stderr: [] });
      }
      const result = await probeServer(spec, { log: () => {} });
      const kindOf = (tool) => classifyMcpTool({ server: spec.name, tool: tool.name }).kind;
      const read = result.tools.filter((tool) => kindOf(tool) === 'read').length;
      const write = result.tools.length - read;
      const exposed = env.mode === 'read' ? read : result.tools.length;
      const peer = result.info?.serverInfo ?? {};
      return json(res, 200, {
        ok: !result.error,
        code: env.code,
        mode: env.mode,
        peer: peer.name ? `${peer.name} ${peer.version ?? ''}`.trim() : '',
        tools: result.tools.length,
        read,
        write,
        exposed,
        hidden: result.tools.length - exposed,
        toolNames: result.tools.map((tool) => `${tool.name}${env.mode === 'read' && kindOf(tool) !== 'read' ? '（不暴露）' : ''}`),
        error: result.error ?? '',
        stderr: (result.stderr ?? []).slice(-4),
      });
    }

    return json(res, 404, { ok: false, error: `不认识的 ERP 操作：${action}` });
  } catch (error) {
    return json(res, 400, { ok: false, error: String(error?.message ?? error) });
  }
}

/**
 * 会话归档 → 自动沉淀（2026-11-26，用户要求「加一个会话归档时自动沉淀」）。
 *
 * 为什么挂在**归档**上：归档是人主动给的「这段活我认了」的信号；会话结束不等于做完
 * （中途放弃、试几次没成也会结束）。抽出来的东西只当**草稿**（`draft` + `auto`），
 * 到期没用自动清、命中才转正、同名/触发词重叠一律不覆盖已有技能。
 *
 * 节奏：**模块级串行队列** —— 一次归档几十条也只一条条做，不打爆模型端点；
 * 没配模型直接跳过（不花时间、不报错）；任何失败都咽掉，归档这件正事已经成了。
 */
let sinkQueue = Promise.resolve();
function queueSessionSink(sessionId) {
  sinkQueue = sinkQueue.then(async () => {
    try {
      const config = readConfig();
      if (missingConfig(config)) return { ok: false, reason: 'no-model' };
      return await sinkArchivedSession({ session: loadSession(sessionId), config });
    } catch (error) {
      return { ok: false, reason: String(error?.message || error).slice(0, 120) };
    }
  });
  return sinkQueue;
}

/**
 * @param {{version?:string, license?:object}} opts
 * @returns {{token:string, start:(opts?:{port?:number, open?:boolean})=>Promise<{url:string,port:number}>, close:()=>Promise<void>}}
 */
export function createUiServer({
  version = '',
  license = null,
  engine: testEngine = null,
  elevation: initialElevation = null,
  kbRemoteCredentialStore = null,
  kbRemoteFetchImpl = undefined,
  kbRemoteTimeoutMs = undefined,
  kbRemoteNow = undefined,
} = {}) {
  const token = randomBytes(16).toString('hex');
  let elevation = initialElevation;
  let kbRemoteInstance = null;
  /** 惰性创建：只在真的打开知识源设置 / 恢复会话 / 改配置时才会碰凭据存储。 */
  const kbRemote = () => {
    if (!kbRemoteInstance) {
      const options = {
        readConfig,
        saveConfig,
        // 票 11：目录缓存只存元数据（标题 / 版本 / 触发词），落 data/kb-remote，重启可离线用上次目录。
        cacheDir: join(stateDir(), 'kb-remote'),
        credentialStore: kbRemoteCredentialStore ?? createProtectedCredentialStore(),
        log: (line) => { try { process.stderr.write(`${line}\n`); } catch { /* 日志失败不影响主流程 */ } },
      };
      if (typeof kbRemoteFetchImpl === 'function') options.fetchImpl = kbRemoteFetchImpl;
      if (Number.isFinite(Number(kbRemoteTimeoutMs))) options.timeoutMs = Number(kbRemoteTimeoutMs);
      if (typeof kbRemoteNow === 'function') options.now = kbRemoteNow;
      kbRemoteInstance = createKbRemoteSession(options);
    }
    return kbRemoteInstance;
  };

  /**
   * 重启后复核目标权限：必须能区分「目标不是高权限」和「探测失败」。
   * 新引擎有 targetPrivilegeDetail；旧引擎只有 targetPrivilege，null 不等于同级，
   * 这时候诚实回 ok:false，让报告落到 TARGET_UNKNOWN，不能假装成功。
   */
  async function probeTargetPrivilege(target = {}) {
    try {
      const engine = testEngine ?? getEngine(recState, runSettings());
      const query = { target: { processId: Number(target?.pid ?? target?.processId) || 0 } };
      if (typeof engine?.targetPrivilegeDetail === 'function') {
        return await engine.targetPrivilegeDetail(query);
      }
      if (typeof engine?.targetPrivilege === 'function') {
        const elevated = await engine.targetPrivilege(query);
        if (elevated?.elevated === true) {
          return {
            ok: true,
            elevated: true,
            pid: elevated.pid,
            ...(elevated.process ? { process: elevated.process } : {}),
            integrity: elevated.integrity,
            selfIntegrity: elevated.selfIntegrity,
          };
        }
      }
      return { ok: false, code: 'TARGET_PROBE_UNAVAILABLE', error: '当前引擎无法区分「非高权限」与「探测失败」' };
    } catch (error) {
      return { ok: false, code: 'TARGET_PROBE_FAILED', error: String(error?.message ?? error) };
    }
  }

  /**
   * 授权状态每次现算。0.48.0 之前 `/api/health` 回的是**启动那一刻**的快照，
   * 于是界面上刚点完「注册」还写着「试用中，剩余 30 天」，要重启见行才变 —— 客户一眼就看出是假的。
   * 入参 `license` 只作兜底（测试里传假对象时用它），有真状态就以真状态为准。
   */
  const liveLicense = () => {
    let st = null;
    try {
      st = licenseStatus();
    } catch {
      return license;
    }
    if (!st || typeof st !== 'object') return license;
    const out = { state: st.state };
    if (st.trial && st.trial.daysLeft !== undefined) out.daysLeft = st.trial.daysLeft;
    if (st.message) out.message = st.message;
    if (st.licenseError) out.licenseError = st.licenseError;
    if (st.payload) out.payload = st.payload;
    return out;
  };
  let active = null; // { abort: AbortController, sessionId, inbox, emit }
  /**
   * 插话没来得及进上下文就被挂起（等审批 / 等接手）时，先替这一轮存着 ——
   * 续跑那一轮（`/api/approve`、`/api/handover`）开头再喂给模型，别让人的话跟着挂起一起消失（0.56.0）。
   */
  const carriedSteer = new Map();
  /**
   * 挂起等人处理的调用：
   *   `kind:'approval'`（0.24.0 问人链路，点了「允许」才执行）
   *   `kind:'handover'`（0.29.0 凭据/验证码：人自己去把这一步做完，再点「我弄好了」）
   * 只在内存里，重启就作废。
   */
  const pending = new Map();
  const APPROVAL_TTL_MS = 10 * 60 * 1000;

  /**
   * 0.96.0 缓存复用：同一会话的上一轮 live messages。
   *
   * 为什么只放内存、不落盘：这些消息里有 tool_calls / tool 回执 / 图片内容块，
   * 落盘再读回来既大又容易和端点校验打架；丢了的代价只是回到旧的 `buildChatHistory` 回放，
   * 不会改变语义。重启进程 = 缓存清零，下一轮自动回退。
   *
   * 上限 8 条会话：每条的 messages 里可能有几十张图（20 MB 图预算），不设上限会把内存吃光。
   */
  const warmRuns = new Map();
  const WARM_SESSIONS_MAX = 8;
  /** live 上下文纯文字超过这个数就回退（约 45k token）；图片另有 20 MB 预算，不在这里重复算。 */
  const WARM_TEXT_MAX = 180_000;
  /**
   * 多长的话还算「同一件事的纠正」，可以直接接 live 上下文。
   * 更长的多半是新任务 / 新场景：系统提示里的技能排序和「当前命中场景」会变，
   * 沿用上一轮那份会把模型往旧场景带，宁可回退重拼。
   */
  const WARM_TASK_MAX = 600;

  function forgetWarm(id) {
    warmRuns.delete(id);
  }

  /**
   * 一轮干净收尾后才记：ok、没停、没挂起。挂起/停止/出错的 messages 末尾可能是
   * `tool_calls` 没有回执，直接接下一句会被端点拒；这类一律不记，下一轮回退历史回放。
   *
   * 计划收住（`waiting:'plan'`）是**例外**：它是主动停，loop 已经把 plan 的 tool 回执推进了
   * messages，所以也能接 —— 判定收在 `agent\warm.mjs` 的 `canWarm` 里（2026-11-26）。
   */
  function rememberWarm(id, messages, teach) {
    if (!Array.isArray(messages) || messages.length < 2) return;
    const system = messages[0]?.role === 'system' ? String(messages[0].content ?? '') : '';
    if (!system) return;
    warmRuns.delete(id);
    warmRuns.set(id, { messages, teach: teach === true, system, at: Date.now() });
    while (warmRuns.size > WARM_SESSIONS_MAX) {
      const oldest = warmRuns.keys().next().value;
      warmRuns.delete(oldest);
    }
  }

  /**
   * 看图关掉后，warm 里不能再带着上一轮的图片块：`visionOn=false` 时 `runAgent` 不会新发图，
   * 但 seed 里已有的图片仍会原样进请求体（文本模型会 400、多模态端点也会白算 token）。
   * 只把图片块换成一个文字占位，其余内容一字不动 —— 缓存前缀本来就要变，语义不丢。
   */
  function stripImagesForWarm(messages) {
    let touched = false;
    const out = messages.map((message) => {
      if (!Array.isArray(message?.content)) return message;
      const parts = message.content;
      if (!parts.some((part) => part?.type === 'image_url')) return message;
      touched = true;
      const text = parts
        .filter((part) => part?.type === 'text')
        .map((part) => String(part.text ?? ''))
        .join('\n');
      return {
        ...message,
        content: `${text}${text ? '\n' : ''}（上一轮的图片已省略：看图已关）`,
      };
    });
    return touched ? out : messages;
  }

  /**
   * 给新用户轮次生成 warm seed；返回 null = 不满足条件，走原来的 history 回放。
   *
   * 为什么**沿用**上一轮的系统提示，而不是按新任务重算：系统提示里带任务相关的技能排序和
   * 「当前命中场景」。人插一句纠正时，重算会把整段系统提示换掉，前缀缓存全断 —— 正是这次
   * 22.8% 花费的来源。同一会话的短纠正沿用原提示，语义上更对：原任务和原场景没变。
   * 新任务（长句 / 换场景）仍然回退重算，别为了缓存把模型带到旧场景里。
   */
  function warmSeedFor(id, { teach, config, task, visionOn }) {
    const last = warmRuns.get(id);
    if (!last) return null;
    // 判定收在 agent\warm.mjs（纯函数、能单测）。这里只负责把「看图关掉时剥图片」这一层接上。
    return seedFromWarm(last, {
      teach,
      task,
      historyOff: config.history === false,
      textMax: WARM_TEXT_MAX,
      taskMax: WARM_TASK_MAX,
      prepare: (messages) => (visionOn ? messages : stripImagesForWarm(messages)),
    });
  }

  /** 会话文件写入永不抛（写不进去不影响这轮对话，也不让界面报错）。 */
  const appendEventSafe = (id, event) => {
    try {
      appendEvent(id, event);
    } catch {
      /* */
    }
  };

  /**
   * 断点旁车（2026-12-14 · A2）：一条事件 → 更新 `<会话>.resume.json`。
   *
   * 为什么在落盘这一处做：`persist` 是**所有通道**（界面 SSE / 审批续跑 / 接手）的唯一写口，
   * 记在这儿就覆盖了「人点允许之后接着跑」那几段，不用在每个调用点各补一遍。
   * 旁车坏了不影响这一轮（与 `appendEventSafe` 同一条纪律）。
   */
  const touchResume = (sessionId, event) => {
    try {
      const { state, changed } = applyEvent(readResume(sessionId), event);
      if (changed) writeResume(sessionId, state);
    } catch {
      /* */
    }
  };

  /**
   * 人发消息。
   *
   * 0.56.0 起多一条路「插话」：这一轮**还没跑完**时人又说了话 —— 同一条会话就排进这一轮的收件箱
   * （`active.inbox`），模型下一步开头（`loop.mjs` 的 `takeInbox`）把它当一条 `user` 消息读进去，
   * 接口立刻回 `{queued:true}`，SSE 那条流继续走。
   * 为什么不再一律 409：以前「上一轮还没结束」就把这句话打回去，人在小窗里想补一句只能先按停止再重发，
   * 前面做过的步骤全白做；小窗那颗发送按钮还被藏起来（点不动、界面也没说为什么），人以为字丢了。
   * 别的会话照旧 409 —— 两条会话同时动手会抢桌面（`desktop-lease` 也排不过来）。
   *
   * 0.83.0：插话**能带附件**了（跟 DSH 一个口径）—— 图片当图片块交给模型，其余文件按附件清单让它 file read；
   * 以前这里回 400「附件只随新一轮走」，客户拿 DSH 一对比就问「人家跑着也能贴图」。
   */
  async function handleChat(req, res) {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return json(res, 400, { error: '请求不是合法 JSON' });
    }
    const task = String(body.task || '').trim();
    const id = String(body.sessionId || '').trim() || newSessionId();
    if (active) {
      if (active.sessionId !== id) {
        return json(res, 409, { error: '另一条会话正在动手，等它停下来再说（或者先点「停止」）' });
      }
      // 插话也能带附件（0.83.0）：以前这里直接 400（「附件只随新一轮走」），客户拿 DSH 一对比就问
      // 「人家跑着也能贴图」。现在附件跟这条插话一起当一条 `user` 消息进上下文 ——
      // **图片走图片块**（模型真看到像素），其余文件靠 attachmentBrief 的路径让它 file read。
      // 边界没变：插话接在工具回执后面，不打断这一轮已经发出的那次请求（那是事后注入，不是塞回去）。
      let steerFiles = [];
      if (body.attachments !== undefined) {
        try {
          steerFiles = acceptAttachments(body.attachments);
        } catch (error) {
          return json(res, error?.code === 'attachments too large' ? 413 : 400, { error: String(error?.message ?? error) });
        }
      }
      if (!task && !steerFiles.length) return json(res, 400, { error: '空消息' });
      // 只发文件不打字也给一句上下文（同新一轮那条口径，别人对着空消息猜）。
      const said = task || '（用户只发了文件，没有别的文字）';
      const steerText = steerFiles.length ? `${said}\n\n${attachmentBrief(steerFiles)}` : said;
      const steerImages = steerFiles.filter((file) => isImagePath(file.path)).map((file) => file.path);
      appendEventSafe(id, {
        type: 'user',
        content: task,
        steered: true,
        ...(steerFiles.length ? { attachments: steerFiles.map(publicAttachment) } : {}),
      });
      // `text` 给界面（气泡只显示人自己打的那句），`modelText` 给模型（带附件清单）。
      active.inbox.push({ text: said, modelText: steerText, images: steerImages });
      // 指令 epoch（2026-12-19）：插话真的入队了才 +1；上面被拒的 409 / 400 都不算。
      active.instruction.epoch += 1;
      active.emit?.({
        type: 'steer_ack',
        text: said,
        ...(steerFiles.length ? { attachments: steerFiles.map(publicAttachment) } : {}),
        pending: active.inbox.length,
      });
      return json(res, 200, { ok: true, queued: true, pending: active.inbox.length });
    }
    // 附件（0.51.0）：界面发来的是 `/api/attach*` 已存好的路径 —— 这里只校验，不再复制。
    let attachments = [];
    if (body.attachments !== undefined) {
      try {
        attachments = acceptAttachments(body.attachments);
      } catch (error) {
        return json(res, error?.code === 'attachments too large' ? 413 : 400, { error: String(error?.message ?? error) });
      }
    }
    if (!task && !attachments.length) return json(res, 400, { error: '空消息' });
    // 教学模式（0.40.0）：界面右上「分步教学」勾着才为 true —— 只影响这一轮的系统提示（一步一停），不落盘。
    const teach = body.teach === true;

    // 2.0.3：这一轮按**这条会话固定的模型**跑（没固定过就按当前默认，见 configForSession）。
    const config = configForSession(id);
    const missing = missingConfig(config);
    if (missing) {
      return json(res, 400, { error: `${missing} —— 点右上角「设置」填 API key（DeepSeek 在 platform.deepseek.com）` });
    }
    // 第一次跑就把「眼下用哪套 / 哪个型号」固定进这条会话（2.0.3）：此后全局换模型不动它，
    // 要换只能在这条会话里点胶囊（走 `/api/config` 的 sessionId 分支）。
    pinSessionIfNew(id, config);
    // 同上，权限档（2026-12-03）：新会话第一次发言时把设置里那一档钉下来；已有档的会话不动。
    // 页面带了人空桌面上先挑的那一档就用它（人点名优先于默认），带了目录也一并钉。
    pinPermissionIfNew(id, body.permission);

    // 界面上的气泡只显示人自己打的那句；附件块只进给模型的那条 task（见下面 modelTask）。
    // 断点（A2）：**先读旁车再落 user** —— 人的这条消息会把断点重置成「新的一件事」，
    // 读晚了就永远只看到刚发的这句话（等于没有断点）。
    const breakpoint = resumeNote(readResume(id));
    appendEventSafe(id, { type: 'user', content: task, ...(attachments.length ? { attachments: attachments.map(publicAttachment) } : {}) });
    touchResume(id, { type: 'user', content: task });
    // 0.85.8：读一次会话，标题和历史都从这一次读里拿（别为了「带上下文」再读一遍文件）。
    const session = loadSession(id);
    if (!session.title) {
      const title = (task || attachments[0]?.name || '').replace(/\s+/g, ' ').slice(0, 40);
      if (title) appendEventSafe(id, { type: 'title', title });
    }
    // 只发了文件没打字：也给模型一句「这是文件」的上下文，别让它对着空消息猜。
    const modelTask = attachments.length ? `${task || '（用户只发了文件，没有别的文字）'}\n\n${attachmentBrief(attachments)}` : task;

    // 看图（0.56.0）：图片附件**同时**当图片发。以前只把路径写进文字，模型拿到的是一句
    // 「有这么一个文件」—— 客户问的正是「不是有多模态么」，多模态却没一次真拿到过像素。
    const imagePaths = attachments.filter((file) => isImagePath(file.path)).map((file) => file.path);

    // 0.96.0 缓存复用：上一轮干净收尾、系统提示没变、上下文没超预算时，直接接 live messages。
    // 这条路径把「人插一句 → 整段历史重读」的未命中压回增量；不满足就照旧走 history 回放。
    const visionOn = config.vision !== false && process.env.SEEACT_VISION !== '0';
    const warmMessages = warmSeedFor(id, { teach, config, task: modelTask, visionOn });
    // 会话历史（0.85.8）：以前 jsonl 只回放给界面、从没回过模型，模型每句都像第一次说话。
    // `buildChatHistory` 自己砍掉刚写进去的这条 user（它由 loop 当新消息放进去）。
    // warm 时历史已在 live messages 里，不能再叠一份。
    const history = warmMessages || config.history === false ? [] : buildChatHistory(session.events, { budget: config.historyBudget });

    return runRound({
      task: modelTask,
      sessionId: id,
      res,
      teach,
      history,
      // 断点（A2）：上一轮没干净收尾 → 先把那段机械事实交给模型，再听这一轮要什么。
      resumeText: breakpoint,
      seedMessages: warmMessages ?? undefined,
      warm: Boolean(warmMessages),
      images: imagePaths,
      maxSteps: Number(body.maxSteps) || config.maxSteps,
      // 权限档带回去（2026-12-03）：新会话的胶囊要立刻显示它钉的是哪一档。
      sendFirst: {
        type: 'session',
        id,
        permission: sessionPermissionOf(id),
      },
      clock: { totalMs: 0 }, // 用时汇总（0.97.0）：新的一轮从零起算
      newTurn: true, // 两道门的轮次边界（2026-11-25）：人发新消息 = 上一轮没答的问题算答了、动手计数归零
    });
  }

  /**
   * 跑一轮 agent，并把事件同时推给界面（SSE）和会话文件（jsonl）。
   *
   * 两条路共用这一份：
   *   · 用户发消息 → `/api/chat`；
   *   · 人点了「允许 / 拒绝」→ `/api/approve`（0.24.0 问人链路）：先按宿主的身份把那次调用补执行（或补一条拒绝回执），
   *     再把结果作为 `role:'tool'` 塞回**同一个 messages 数组**接着跑 —— 模型因此知道「我刚想干的那件事，人批了/拒了」。
   *
   * 注意：这个函数**负责写 SSE 头、发 end、res.end()**，调用方不要再动 res。
   */
  async function runRound({ task, sessionId, res, maxSteps, seedMessages, history = [], runner, sendFirst, preEvents = [], teach = false, images = [], warm = false, clock, newTurn = false, resumeText = '' }) {
    const id = sessionId;
    // 用时汇总（0.97.0，用户「加一个用时汇总。」）：只累计**真在跑**的时长。
    // 挂起等人（审批 / 接手）会把一轮切成几段、共用同一个 clock —— 段与段之间那段是人在看卡片，
    // 不算它干的活（人离开一小时回来点「允许」，不该把这小时记到它头上）。
    const runClock = clock ?? { totalMs: 0 };
    const segmentAt = Date.now();
    // 用时拆账（0.97.0）：`perf.toolMs` 累计动作自己跑的时长（loop 在 `tool_result.ms` 里给），
    // 剩下的算模型 / 传输 —— 诊断包里「慢在动作还是慢在模型」就靠这一对数字，别只给一个总数。
    const perf = { toolMs: 0, tools: new Map() };
    const pendingCalls = [];
    const abort = new AbortController();
    // 插话收件箱（0.56.0）：这一轮里人补的话先排这儿，`loop` 每步开头取走。
    // 上一轮挂起（等审批 / 等接手）时没来得及进上下文的，从 `carriedSteer` 领回来 —— 挂起不等于丢话。
    const inbox = [];
    for (const item of carriedSteer.get(id) ?? []) inbox.push(item);
    carriedSteer.delete(id);
    const instruction = { epoch: 0 };
    active = { abort, sessionId: id, runner: null, inbox, emit: null, instruction };

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders?.();

    const send = (event) => {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        /* 客户端断了就断了，agent 继续跑完（用户回来还能看到会话文件） */
      }
    };
    // 落盘一律带 `at`（0.97.0）：以前会话行只有内容、没有时刻，事后分不清「这一步什么时候跑的」，
    // 诊断包里也没法把动作 / 模型的时间拆开。事件自己带了 `at`（approval_decision 等）就用它那份。
    const persist = (event) => {
      const row = { at: new Date().toISOString(), ...event };
      appendEventSafe(id, row);
      touchResume(id, row);
      return row;
    };
    // 插话回执走这条流回给界面：`steer_ack` = 收下了，`steer` 由 loop 在真把它塞进上下文时发。
    active.emit = send;

    if (sendFirst) send(sendFirst);
    // 续跑前先把「刚才按你的点头做了什么」补成界面上看得见的一格（否则人只看到模型又说话了）。
    for (const event of preEvents) {
      send(event);
      if (event.type === 'tool_result') {
        if (event.elevation?.target) {
          try { elevation?.noteRequest?.(event.elevation.target, event.elevation.source); } catch { /* 记不下也不影响这一步回执 */ }
        }
        persist({
          type: 'tool_result', name: event.name, ok: event.ok, text: event.text,
          ...(event.gate ? { gate: event.gate } : {}),
          ...(event.elevation ? { elevation: event.elevation } : {}),
        });
      }
      else persist(event);
    }

    // 浏览器页面被关掉时，把这一轮也停掉（别让鼠标继续被人看不见的操作驱动）
    // 0.81.2：这条不是「人点了停止」—— reason 带上 client，回执与会话文件都据此说「页面连接断了」。
    res.on('close', () => {
      if (!res.writableEnded) abort.abort(STOP_CLIENT);
    });

    const ownRunner = !runner;
    let tools = runner;
    try {
      if (!tools) {
        // 审批开关与联网通道每次派活都重新读：人在「设置」里一改，下一轮就生效（不用重启）。
        // 两道门（2026-11-25）：给了会话目录就等于「这个宿主有人看着」——状态落在会话旁边，挂起续跑接着用。
        // `planRequiresConfirm: true`：客户端有卡片回传（「按这个做」走 /api/plan-decision），
        // 所以**草稿不算数**——人不点确认，动手类工具一律拦（用户 2026-11-25：没确认它继续往下做了）。
        // 命令行 / MCP 那两路没有回传通道，别传这个，否则会死锁。
        tools = createToolRunner({
          settings: runSettings(),
          log: () => {},
          engine: testEngine,
          gateFile: gateFileOf(id),
          planRequiresConfirm: true,
          // 人侧总闸（1.1.21）：每走一步现读 agent.json —— 人按住了，正在跑的这一轮也当场停手。
          deskLocked: deskLockedNow,
          // 会话权限三档（2026-12-03）：传函数、不传值 —— 界面上一换档，正在跑的这一轮下一步就按新档走。
          permission: () => sessionPermissionOf(id),
          // 自动审查只有 auto 档才真发请求；别的档一个字节都不多花。
          reviewer: reviewerForSession(id),
          reviewGoal: () => task,
          // 指令 epoch（2026-12-19）：同一条会话里人一插话就 +1，flow 每步拿它和请求快照比。
          instructionEpoch: () => instruction.epoch,
          kbRemote,
          kbSessionKey: id,
        });
      }
      // 审批 / 接手续跑传进来的旧 runner 也要接到同一个 getter 上；新建的 runner 再设一次是幂等的。
      if (typeof tools.setInstructionEpoch === 'function') {
        tools.setInstructionEpoch(() => instruction.epoch);
      }
      // `/api/stop` 靠这个把手掐在跑的动作（0.50.2）
      active.runner = tools;
      // 人又说话了（2026-11-25）：上一轮没答的问题算答了（人开了口），动手计数与轮次归零。
      // 只在新的一轮调 —— 审批 / 接手续跑是同一条需求里的继续，不算人又说了话。
      if (newTurn && typeof tools.recordUserTurn === 'function') tools.recordUserTurn(task);
      // 插话续跑（0.56.0）：一轮正常跑完之后收件箱里还有话（人是在最后一步才补的），
      // 立刻接着跑一轮 —— 把那些话接在 messages 后面当新的 user 消息，不用人再发一次。
      // 最多接着跑 3 次（`round` 到 4），免得「一边说一边跑」被无限拖着不收尾。
      let roundMessages = seedMessages;
      let roundTask = task;
      let result = null;
      for (let round = 1; round <= 4; round += 1) {
        result = await runAgent({
          task: roundTask,
          // 2.0.3：每一轮现读 —— 但读的是「全局默认 + 这条会话固定项」，全局换模型不会把跑着的会话拽走。
          config: configForSession(id),
          maxSteps,
          signal: abort.signal,
          log: () => {},
          runner: tools,
          messages: roundMessages,
          history,
          // 断点只喂第一轮（后面几轮是插话续跑，messages 里已经带着它了）。
          resumeText: round === 1 ? resumeText : '',
          teach: teach === true,
          images,
          warm: warm === true && round === 1,
          takeInbox: () => inbox.splice(0),
          onEvent: (event) => {
            send(event);
            if (event.type === 'tool_call') {
              // 排队记下这一下是什么动作：回执只带工具名，`act`/`see` 的动作名（click / shot…）在参数里。
              pendingCalls.push({ name: event.name, action: actionOf(event.args) });
              persist({ type: 'tool_call', name: event.name, args: event.args, summary: event.summary });
            }
            if (event.type === 'tool_result') {
              if (event.elevation?.target) {
                try { elevation?.noteRequest?.(event.elevation.target, event.elevation.source); } catch { /* 记不下也不影响这一步回执 */ }
              }
              const call = pendingCalls.shift() ?? { name: event.name, action: '' };
              const ms = Number(event.ms);
              const measured = Number.isFinite(ms) && ms >= 0;
              if (measured) {
                perf.toolMs += ms;
                const key = `${call.name}/${call.action || '-'}`;
                const bucket = perf.tools.get(key) ?? { name: call.name, action: call.action, n: 0, fail: 0, ms: 0 };
                bucket.n += 1;
                bucket.ms += ms;
                if (event.ok !== true) bucket.fail += 1;
                perf.tools.set(key, bucket);
              }
              // B2：`partial` 跟着落盘 —— 重开会话 / 回放时「这一条只读了半份」还在，别只剩正文里那句中文。
              persist({ type: 'tool_result', name: event.name, ok: event.ok, text: event.text, ...(event.gate ? { gate: event.gate } : {}), ...(event.partial ? { partial: event.partial } : {}), ...(event.elevation ? { elevation: event.elevation } : {}), ...(measured ? { ms: Math.round(ms) } : {}) });
            }
            if (event.type === 'answer') persist({ type: 'assistant', content: event.content });
            // 计划卡（2026-11-25）：落一行，重开会话时历史里也看得到当时那版计划（正文在事件里，不用去翻 plan.md）。
            if (event.type === 'plan' && event.plan) {
              persist({ type: 'plan', plan: event.plan, submitted: event.submitted === true, text: event.text });
            }
            // 费用（0.64.0）：每个模型调用落一行，重开会话时界面能把账本累回来。
            if (event.type === 'usage') {
              persist({
                type: 'usage',
                turn: event.turn,
                cost: event.cost,
                currency: event.currency,
                provider: event.quote?.provider,
                model: event.quote?.model,
                window: event.quote?.window,
              });
            }
            if (event.type === 'steer') persist({ type: 'steer', step: event.step, text: event.text });
            if (event.type === 'approval') persist({ type: 'approval', name: event.name, args: event.args, approval: event.approval, text: event.text });
            if (event.type === 'handover') persist({ type: 'handover', name: event.name, handover: event.handover, text: event.text });
          },
        });
        const blocked = result.stopped === true || Boolean(result.pendingApproval) || Boolean(result.pendingHandover) || abort.signal.aborted;
        const more = blocked ? [] : inbox.splice(0);
        // 0.83.0：整条（带 modelText / images）交回收件箱 —— 续跑那一轮的第一步自己接进上下文，
        // 别像以前那样只把 text 留下（插话带的图会在这一交接里悄悄丢）。
        const said = more.filter((item) => String(item?.modelText ?? item?.text ?? '').trim().length > 0);
        if (!said.length) break;
        for (const item of said) inbox.push(item);
        roundMessages = result.messages;
        roundTask = said.map((item) => String(item?.text ?? '').trim()).filter(Boolean).join('\n') || '（接着上一轮）';
      }
      // 0.96.0：只有干净收尾的 messages 才留给下一轮接；挂起 / 停止 / 出错 / 截断都不接。
      // 2026-11-26：计划收住（waiting:'plan'）与提问收住（waiting:'ask'）也算可接 —— 见 agent\warm.mjs 的 canWarm。
      const cleanForWarm = canWarm(result, { aborted: abort.signal.aborted });
      if (cleanForWarm) rememberWarm(sessionId, result.messages, teach === true);
      else forgetWarm(sessionId);
      // 这一轮收了但还没喂进去的话（挂起 / 被停 / 续跑轮数用完）：先替这个会话存着，
      // 下一次这条会话开跑时在第一步就喂给模型 —— 人的话不许因为「没来得及」消失。
      if (inbox.length) carriedSteer.set(id, [...(carriedSteer.get(id) ?? []), ...inbox.splice(0)]);
      if (result.pendingApproval) {
        // 挂起：等人点头。id 用服务端生成的短 id，**不复用 toolCallId**（那是模型给的，可能碰撞）。
        const approvalId = randomBytes(8).toString('hex');
        pending.set(approvalId, {
          id: approvalId,
          kind: 'approval',
          sessionId: id,
          task,
          name: result.pendingApproval.name,
          args: result.pendingApproval.args,
          toolCallId: result.pendingApproval.toolCallId,
          approval: result.pendingApproval.approval,
          messages: result.messages,
          maxSteps,
          teach: teach === true,
          at: Date.now(),
          clock: runClock,
        });
        send({ type: 'approval_pending', id: approvalId, approval: result.pendingApproval.approval });
        persist({ type: 'approval_pending', id: approvalId, approval: result.pendingApproval.approval });
      }
      if (result.pendingHandover) {
        // 0.29.0 · D：人接手档 —— 和审批同一套「停下 → 人做完 → 续跑」，只是人做的事不同。
        const handoverId = randomBytes(8).toString('hex');
        pending.set(handoverId, {
          id: handoverId,
          kind: 'handover',
          sessionId: id,
          task,
          name: result.pendingHandover.name,
          args: result.pendingHandover.args,
          toolCallId: result.pendingHandover.toolCallId,
          handover: result.pendingHandover.handover,
          messages: result.messages,
          maxSteps,
          teach: teach === true,
          at: Date.now(),
          clock: runClock,
        });
        send({ type: 'handover_pending', id: handoverId, handover: result.pendingHandover.handover });
        persist({ type: 'handover_pending', id: handoverId, handover: result.pendingHandover.handover });
      }
      // 停止了（0.50.2）：落一条 stopped（重开会话也看得见「这一轮是停的」），
      // result 带 stopped:true —— 界面据此说「已停止」而不是「没做完」。
      // 0.81.2：**顺便把「谁停的」写进文件**（人按的 / 页面连接断了）——
      //   以前两条路写同一句话，事后只能猜；界面和会话读回都拿 `by` 说人话。
      const stoppedBy = stopByOf(abort.signal);
      if (result.stopped === true) persist({ type: 'stopped', by: stoppedBy });
      // 用时汇总（0.97.0）：累计到这一段结束 —— 挂起等人那段停在上一段收尾处，不会算进来。
      runClock.totalMs += Date.now() - segmentAt;
      const elapsedMs = Math.max(0, Math.round(runClock.totalMs));
      // 用时落盘（0.97.0）：一轮收尾多一行 `summary`（界面重开能把这一轮用了多久补回来；
      // 诊断包按它报「这一轮多久 · 动作占多少 · 模型占多少」—— 用户要拿这个针对优化）。
      persist({
        type: 'summary',
        ok: result.ok === true,
        stopped: result.stopped === true,
        // 断点（A2）：停在这儿是「等人点一下」还是「做完了」—— 旁车据此判 done / waiting，
        // 否则挂起（审批 / 计划）会被记成「没做完」，下一轮白喂一段「接着做」。
        waiting: result.waiting ?? null,
        steps: result.steps,
        toolCalls: result.toolCalls,
        elapsedMs,
        toolMs: Math.round(perf.toolMs),
        modelMs: Math.max(0, elapsedMs - Math.round(perf.toolMs)),
        tools: [...perf.tools.values()].map((item) => ({ name: item.name, action: item.action, n: item.n, fail: item.fail, ms: Math.round(item.ms) })),
      });
      send({
        type: 'result',
        ok: result.ok,
        stopped: result.stopped === true,
        stoppedBy,
        // 停下来等人（计划已交、没点确认）：界面据此说「等你看计划」，不要写成「没做完」的红字。
        waiting: result.waiting ?? null,
        steps: result.steps,
        toolCalls: result.toolCalls,
        elapsedMs,
        pendingApproval: Boolean(result.pendingApproval),
        pendingHandover: Boolean(result.pendingHandover),
      });
    } catch (error) {
      // 这一轮没干净收尾：live 上下文可能停在半个 tool_calls 上，不能留给下一轮。
      forgetWarm(sessionId);
      // 停止会把在途的请求 / 动作打断 —— 那是正常收尾，不是「出错了」（别给人看一屏红字）
      if (abort.signal.aborted) {
        persist({ type: 'stopped', by: stopByOf(abort.signal) });
        // 用时汇总（0.97.0）：停下来也照样给 —— 人要看「跑到停用了多久」。
        runClock.totalMs += Date.now() - segmentAt;
        const stoppedMs = Math.max(0, Math.round(runClock.totalMs));
        const toolMs = Math.round(perf.toolMs);
        persist({
          type: 'summary',
          ok: false,
          stopped: true,
          steps: 0,
          toolCalls: 0,
          elapsedMs: stoppedMs,
          toolMs,
          modelMs: Math.max(0, stoppedMs - toolMs),
        });
        send({ type: 'result', ok: false, stopped: true, stoppedBy: stopByOf(abort.signal), steps: 0, toolCalls: 0, elapsedMs: stoppedMs });
      } else {
        const message = String(error?.message ?? error);
        send({ type: 'error', message });
        persist({ type: 'error', message });
      }
    } finally {
      active = null;
      if (ownRunner) await tools?.dispose?.().catch(() => {});
      send({ type: 'end' });
      try {
        res.end();
      } catch {
        /* */
      }
    }
  }

  /**
   * 问人链路（0.24.0）：人点「允许 / 拒绝」后走这里。
   *
   * 安全边界（别松动）：
   *   · id 必须是**服务端自己挂起时生成**的，模型给不出来；`args` 用**挂起时存的那份**，不信请求体；
   *   · 允许 = 宿主身份执行（`{approved:true}`），模型仍然拿不到这条路（`stripModelApproval`）；
   *   · 10 分钟不点就作废（防止半夜挂着一张白名单卡，第二天点下去执行的是旧意图）。
   */
  async function handleApprove(req, res) {
    if (active) return json(res, 409, { error: '上一轮还没结束，先点「停止」' });
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return json(res, 400, { error: '请求不是合法 JSON' });
    }
    const id = String(body.id || '').trim();
    const decision = body.decision === 'allow' ? 'allow' : 'deny';
    const entry = pending.get(id);
    if (!entry || entry.kind !== 'approval') return json(res, 404, { error: '这个确认已经失效（过期或已处理），重新派一次活即可' });
    pending.delete(id);
    if (Date.now() - entry.at > APPROVAL_TTL_MS) {
      return json(res, 410, { error: '这张确认卡超过 10 分钟了，已作废 —— 让 AI 重新发起这一步' });
    }

    // 谁批的：写进会话文件（人能在会话里回看）+ trace 的 evidence.approval.by。
    appendEventSafe(entry.sessionId, { type: 'approval_decision', id, decision, at: new Date().toISOString() });

    const tools = createToolRunner({
      settings: runSettings(), log: () => {}, engine: testEngine, deskLocked: deskLockedNow,
      kbRemote, kbSessionKey: String(id ?? ''),
    });
    let receipt;
    try {
      // 人点过头的这一次要真执行：先把 ERP/MCP 连上（这一轮的 runner 是新的，不 prepare 就没有会话）。
      await tools.prepare?.();
      if (decision === 'allow') {
        const out = await tools.run(entry.name, entry.args, { approved: true });
        receipt = {
          ok: out.ok,
          text: `${out.text}\n（0.24.0 审批：这一步是你确认后才执行的）`,
        };
      } else {
        receipt = { ok: false, text: '用户拒绝了这一步，**没有执行**。别重试同一个调用，先问人想怎么改。' };
      }
    } catch (error) {
      receipt = { ok: false, text: `执行确认过的步骤时失败：${String(error?.message ?? error)}` };
    }

    const messages = [
      ...(Array.isArray(entry.messages) ? entry.messages : []),
      { role: 'tool', tool_call_id: entry.toolCallId, content: receipt.text },
    ];
    return runRound({
      task: entry.task,
      sessionId: entry.sessionId,
      res,
      maxSteps: entry.maxSteps,
      seedMessages: messages,
      teach: entry.teach === true,
      runner: tools,
      preEvents: [{ type: 'tool_result', name: entry.name, ok: receipt.ok, text: receipt.text }],
      clock: entry.clock, // 用时汇总（0.97.0）：接着刚才那段累计（人看卡的那段时间不算）
    });
  }

  /**
   * 计划卡 → 服务端（2026-11-25 · P2）：人点了「按这个做」或「改一版」。
   *
   * 这里只做一件事：把确认**落到会话的门状态文件**里（`<会话>.gate.json`）。
   * 界面随后自己发一条消息开新的一轮 —— 不在这里跑模型：跑起来就得有 SSE、挂起表、超时，
   * 等于为了同一件事把 `/api/chat` 抄一遍；而且人看不见那一轮的流。
   *
   * 「改一版」不改状态：按设计，改计划 = 重交一份（`recordPlan` 会把旧确认作废并归档）。
   */
  async function handlePlanDecision(req, res) {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
    }
    // 会话 id 进的是文件路径 —— 先钉死形状，别让 `../` 顺着走到别的目录。
    const sessionId = String(body.sessionId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) return json(res, 400, { ok: false, error: '会话 id 不对' });
    const decision = body.decision === 'approve' ? 'approve' : 'replan';
    const file = gateFileOf(sessionId);
    const state = readGateFile(file);
    if (!state?.plan) return json(res, 404, { ok: false, error: '这个会话还没有计划（或已作废），让它重新排一份' });
    if (decision === 'replan') {
      return json(res, 200, { ok: true, decision, plan: state.plan, note: '改计划 = 重交一份（旧确认作废）' });
    }
    const confirmed = confirmPlanOnDisk(file, 'interface');
    if (!confirmed.ok) return json(res, 409, { ok: false, error: confirmed.text });
    // 1.1.29：这一轮还在跑的话，把确认**也塞进它正在用的那扇门**。runner 的门是开轮时按文件建的
    // 快照（createGate 只在构造时读一次），光改文件它看不见 —— 下一步还会拿草稿撞一次 NEEDS_PLAN，
    // 把刚点过「按这个做」的界面又刷回「等你审计划」（2026-11-26 11:32 那轮，人在计划卡上点完 20 秒
    // 后它还在读文件，最后一步 shell 被旧草稿拦住）。
    let resumed = false;
    if (active && active.sessionId === sessionId && active.runner && typeof active.runner.confirmPlan === 'function') {
      try {
        const applied = active.runner.confirmPlan();
        resumed = applied?.ok !== false;
      } catch {
        resumed = false;
      }
    }
    appendEventSafe(sessionId, { type: 'plan_decision', decision: 'approve', version: confirmed.plan?.version, at: new Date().toISOString() });
    return json(res, 200, { ok: true, decision, plan: confirmed.plan, resumed });
  }

  /**
   * 交给人接手（0.29.0 · D）：密码框 / 验证码 / 扫码登录 —— 人自己做完，点「我弄好了」。
   *
   * 安全边界与审批同一套：id 只认服务端挂起时生成的、10 分钟作废、`args` 用挂起时那份。
   * 区别只在于**这里不替人执行任何东西**：人已经亲手做了，我们只把「做完了」这件事写回消息里。
   */
  async function handleHandover(req, res) {
    if (active) return json(res, 409, { error: '上一轮还没结束，先点「停止」' });
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return json(res, 400, { error: '请求不是合法 JSON' });
    }
    const id = String(body.id || '').trim();
    const decision = body.decision === 'abort' ? 'abort' : 'done';
    const entry = pending.get(id);
    if (!entry || entry.kind !== 'handover') return json(res, 404, { error: '这张「需要你接手」卡已经失效（过期或已处理）' });
    pending.delete(id);
    if (Date.now() - entry.at > APPROVAL_TTL_MS) {
      return json(res, 410, { error: '这张卡超过 10 分钟了，已作废 —— 让 AI 重新做到这一步' });
    }
    appendEventSafe(entry.sessionId, { type: 'handover_decision', id, decision, at: new Date().toISOString() });

    const receiptText = decision === 'done'
      ? '人已经接手把那一步做完了（他自己在目标程序里操作过）。**别重复刚才那一步**：从下一步继续；要确认结果先 see 看一眼再动手。'
      : '人放弃了这个任务：不要再动手，把已经做完的部分总结成一句话告诉他，然后停。';
    const messages = [
      ...(Array.isArray(entry.messages) ? entry.messages : []),
      { role: 'tool', tool_call_id: entry.toolCallId, content: receiptText },
    ];
    const tools = createToolRunner({
      settings: runSettings(), log: () => {}, engine: testEngine, deskLocked: deskLockedNow,
      kbRemote, kbSessionKey: String(entry.sessionId || ''),
    });
    try {
      await tools.prepare?.();
    } catch {
      /* 没有 ERP 也要能接着跑 */
    }
    return runRound({
      task: entry.task,
      sessionId: entry.sessionId,
      res,
      maxSteps: entry.maxSteps,
      seedMessages: messages,
      teach: entry.teach === true,
      runner: tools,
      preEvents: [{ type: 'tool_result', name: entry.name, ok: decision === 'done', text: receiptText }],
      clock: entry.clock, // 用时汇总（0.97.0）：接着刚才那段累计（人亲手做的那段时间不算）
    });
  }

  /**
   * 「存成技能」（0.38.0）：把一条会话里**跑通**的桌面动作，存成本机场景包。
   *
   * 存储与生命周期仍分开（别合并，T3 只统一发现）：
   *   · CLI 写 `skills\<名字>\`（标准 SKILL.md + routine.json，可被独立版技能扫描器发现、`/名字` 点名）；
   *   · 这条写 `<状态目录>\scenes\<名字>\`（带触发词和场景生命周期，会被 agent 的系统提示读到）。
   *   · 2.20.x 起 `/` 菜单与 DSH provider 都按名发现这两处；场景归用户侧，知识包场景仍只经 `kb-<包>` 出现。
   *
   * 边界：
   *   · 只抄 ok 的步骤（`draftFromEvents` 自己判），这条会话没做成过就不许存；
   *   · act / browser 两套定位口径不能混在一个例程里，所以先 act、没有成功步骤再 browser；
   *   · 名字必须 ascii slug（中文放 title / description / 触发词）—— 名字要当目录名和 CLI 参数。
   */
  /* ---------------------------------------------------------------- 录屏教学（0.41.0 · A）
     跟「存成技能」的区别：那边抄的是**它自己做过**的步骤；这边抄的是**你亲手做**的一遍。
     所以采样必须是纯只读的（引擎的 `focused_element`：光标 / 鼠标两态 / 前台窗口 / 焦点控件），
     录制期间服务端一次都不派发输入 —— 这条别改，改了就成了「它趁我操作偷偷点东西」。
     录制是一次长跑（默认 60 s），HTTP 不能干等：`start` 只点火，进度靠 `GET /api/teach/record` 轮询。 */

  /** 录制专用的执行状态：只借引擎做只读采样，不跟聊天那条路抢同一个 state。
   *  0.48.0 拆采集台时把这行删了（只留两处引用），录屏教学一按就 ReferenceError 把整个服务打崩 —— 别删。 */
  const recState = createExecState();

const recorder = {
    status: 'idle', // idle | recording | done | error
    startedAt: 0,
    totalMs: 0,
    samples: 0,
    hint: '',
    steps: [],
    notes: [],
    windows: [],
    error: '',
    stopRequested: false,
    task: null,
  };

  function recorderState() {
    const elapsedMs = recorder.status === 'recording' ? Date.now() - recorder.startedAt : 0;
    return {
      ok: true,
      status: recorder.status,
      elapsedMs,
      totalMs: recorder.totalMs,
      samples: recorder.samples,
      hint: recorder.hint,
      steps: recorder.steps,
      notes: recorder.notes,
      windows: recorder.windows,
      error: recorder.error,
      summary: recorder.status === 'done' ? summarizeSteps({ steps: recorder.steps, notes: recorder.notes }) : '',
    };
  }

  async function handleTeachStart(req, res) {
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
    }
    if (recorder.status === 'recording') return json(res, 409, { ok: false, error: '已经在录了' });
    // 录多久：body.seconds 优先（临时覆盖），否则用设置 → 运行参数「录屏教学时长」（0.49.0，默认 300 s；0.96.1 起不设上限）。
    // 1.1.36：设置里填 0 = 不限 —— 录到人点「停下」为止。**对外传 0 而不是 Infinity**：
    // JSON.stringify(Infinity) 会变成 null，界面那边就分不出「不限」和「还没开始」。
    const configuredSec = Number(readConfig().recordSeconds);
    const askedSec = Number(body.seconds) > 0 ? Math.max(Number(body.seconds), 1) : configuredSec;
    const totalMs = askedSec > 0 ? askedSec * 1000 : 0;
    const engine = testEngine ?? getEngine(recState, defaultSettings({}));
    Object.assign(recorder, {
      status: 'recording',
      startedAt: Date.now(),
      totalMs,
      samples: 0,
      hint: '',
      steps: [],
      notes: [],
      windows: [],
      error: '',
      stopRequested: false,
    });
    recorder.task = (async () => {
      try {
        const recorded = await recordTeach({
          sample: () => engine.focusedElement(),
          hitTest: async ({ x, y }) => {
            const hit = await engine.elementAt({ x, y });
            return hit?.element ?? null;
          },
          ms: totalMs > 0 ? totalMs : Infinity, // 0 = 不限：recordTeach 只在 shouldStop 时收工
          shouldStop: () => recorder.stopRequested,
          onTick: (tick) => {
            recorder.samples = tick.samples;
            recorder.hint = tick.hint;
          },
        });
        const derived = deriveSteps(recorded.samples);
        recorder.steps = derived.steps;
        recorder.notes = derived.notes;
        recorder.windows = derived.windows;
        recorder.hint = '';
        recorder.status = 'done';
        if (recorded.errors.length) recorder.notes = [...derived.notes, ...recorded.errors];
      } catch (error) {
        recorder.status = 'error';
        recorder.error = String(error?.message ?? error);
      }
    })();
    return json(res, 200, { ok: true, totalMs: recorder.totalMs, ...recorderState() });
  }

  async function handleTeachStop(req, res) {
    if (recorder.status !== 'recording') return json(res, 409, { ok: false, error: '现在没在录' });
    recorder.stopRequested = true;
    // 采样循环最多再走一拍就收；给它 8 s 收尾（引擎卡住时不至于让界面一直转圈）
    await Promise.race([recorder.task, new Promise((resolve) => setTimeout(resolve, 8000))]);
    return json(res, 200, recorderState());
  }

  async function handleTeachSave(req, res) {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
    }
    const steps = Array.isArray(body.steps) ? body.steps : recorder.steps;
    if (!steps.length) return json(res, 400, { ok: false, error: '一步都没有，存了也是空壳' });
    if (steps.length > 200) return json(res, 400, { ok: false, error: '步骤太多（>200）' });
    const name = String(body.name || '').trim() || defaultSceneName();
    if (!sceneNameOk(name)) {
      return json(res, 400, { ok: false, error: '任务ID 只能用小写字母/数字/点/下划线，且以字母开头（例：kingdee-order-entry）' });
    }
    const title = String(body.title || '').trim() || name;
    const pickedTriggers = parseTriggers(body.triggers);
    const routine = buildRoutine({
      name,
      title,
      steps: steps.map((step, i) => ({ ...step, n: i + 1 })),
      windows: Array.isArray(body.windows) && body.windows.length ? body.windows : recorder.windows,
    });
    const check = validateRoutine(routine);
    if (!check.ok) return json(res, 400, { ok: false, error: `这份草稿有问题：${check.errors.join('；')}` });
    const notes = Array.isArray(body.notes) ? body.notes.filter((n) => typeof n === 'string') : recorder.notes;
    const markdown = `${renderSkillMarkdown(routine)}${notes.length ? `\n## 录制时没抄到的（存之前自己补）\n\n${notes.map((note) => `- ${note}`).join('\n')}\n` : ''}`;
    const description = String(body.description || '').trim()
      || `录屏教学：在「${routine.preconditions[0]?.titleContains || '桌面'}」里照做的 ${routine.steps.length} 步（0.41.0）。`;
    // 2026-11-24：触发词不再让人填 —— 界面上那一格撤了，没给就按「任务名称 / 任务说明」当场生成
    const triggers = pickedTriggers.length ? pickedTriggers : autoTriggers({ title, description });
    const saved = saveScene({ routine, markdown, name, title, description, triggers });
    recorder.status = 'idle';
    recorder.steps = [];
    recorder.notes = [];
    recorder.windows = [];
    return json(res, 200, { ok: true, ...saved, channel: 'act', triggers, description });
  }

  async function handleSkillDraft(req, res) {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
    }
    const sessionId = String(body.sessionId || '').trim();
    if (!sessionId) return json(res, 400, { ok: false, error: '不知道要抄哪条会话' });
    if (active && active.sessionId === sessionId) return json(res, 409, { ok: false, error: '这条会话还在跑，等它停下来再存' });
    const session = loadSession(sessionId);
    if (!session.events.length) return json(res, 404, { ok: false, error: '这条会话没有记录' });

    const name = String(body.name || '').trim() || defaultSceneName();
    if (!sceneNameOk(name)) {
      return json(res, 400, { ok: false, error: '任务ID 只能用小写字母/数字/点/下划线，且以字母开头（例：kingdee-order-entry）' });
    }
    const title = String(body.title || '').trim() || session.title || name;
    const description = String(body.description || '').trim() || `${title}（从会话录制）`;
    // 2026-11-24：触发词不再让人填（界面上那一格撤了）—— 没给就按「任务名称 / 任务说明」当场生成，
    // 生成不出来就空着（场景只是不参与自动命中，仍能 `/任务ID` 点名），别写一个永远命中的词。
    const pickedTriggers = parseTriggers(body.triggers);
    const triggers = pickedTriggers.length ? pickedTriggers : autoTriggers({ title, description });

    let channel = 'act';
    let drafted = draftFromEvents(session.events, { name, title, session: sessionId, channel });
    if (!drafted.routine.steps.length) {
      channel = 'browser';
      drafted = draftFromEvents(session.events, { name, title, session: sessionId, channel });
    }
    const firstSaid = String(session.events.find((e) => e?.type === 'user' && String(e.content || '').trim())?.content || '').trim();
    if (!drafted.routine.steps.length) {
      // 2026-11-24（用户截图）：会话做成了，但全程走接口 / 脚本 → 不是没做成，是没有可回放的点击可抄。
      // 以前这里一律说「先把流程做一遍」，把人说懵了（活明明刚做完）；现在按原因分岔，并指向定时任务。
      // 文案第二轮由用户定稿：「无法保存成「场景技能」：… 可以按需求保存为「定时任务」。」（去掉「没存上」那半句）
      const work = describeNonGuiWork(session.events);
      if (work.total) {
        return json(res, 400, {
          ok: false,
          code: 'no-gui-steps',
          task: firstSaid,
          work,
          error: `无法保存成「场景技能」：这条会话全部是通过接口 / 脚本（${work.summary}）等实现的，没有桌面点按或网页操作。可以按需求保存为「定时任务」。`,
        });
      }
      return json(res, 400, {
        ok: false,
        code: 'no-steps',
        task: firstSaid,
        error: '这条会话里没有跑通的动作可抄（只抄成功过的 act / browser 步骤）。先把流程做一遍、看着它做成，再来存。',
      });
    }
    const check = validateRoutine(drafted.routine);
    if (!check.ok) return json(res, 400, { ok: false, error: `录出来的步骤有问题：${check.errors.join('；')}` });

    const saved = saveScene({ routine: drafted.routine, markdown: drafted.markdown, name, title, description, triggers });
    appendEventSafe(sessionId, {
      type: 'note',
      content: `已存成场景技能「${saved.title}」（${saved.steps} 步）—— 下次说${triggers.length ? `「${triggers[0]}」` : '到这件事'}，我会先照它问齐再动手。`,
    });
    return json(res, 200, { ok: true, ...saved, channel, triggers, description });
  }

  /**
   * 「存成技能」那两格的归纳（1.1.5）：**交给当前配置的模型写**。
   *
   * 1.1.2 → 1.1.4 连修三次都在同一个坑里：起名字 / 写说明是自然语言活，用词表、动作词、否定句这些规则去猜，
   * 总会在**下一句没见过的原话**上翻车（用户的话：「你不要只是这个会话可以了，后续会话还要每次调试」）。
   * 所以规则只当**离线兜底**（客户端先填它，立刻可见），服务端在这里让模型重写一份，回来覆盖。
   *
   * 拿不到模型、模型超时、回的不合格式 → 一律 `ok:false`，客户端原样保留规则那份，不弹错、不挡人。
   */
  const SKILL_SUMMARY_SYSTEM = [
    '你负责给一条「桌面自动化技能」起名字、写说明。看一段人说的话 + 实际做过的动作，输出这一条技能该怎么登记。',
    '只输出一行 JSON，键是 title 和 description，不要代码块、不要任何解释：{"title":"…","description":"…"}',
    'title：不超过 20 个汉字，动宾结构，说清这条技能干了什么事（好例：即时库存导出成 Excel / 录一张销售订单 / 批量核对发货单）。',
    'title 里不许出现：帮我、请你、直接执行、不用模版、当前、然后 这类指令语和语气词；不许出现文件路径、接口名、字段名。',
    'description：不超过 100 个汉字，一句话说清「在哪个系统做什么、结果放在哪、按什么口径」，让另一个人只看这句能判断要不要用这条技能。',
    'description 也不许写步骤、工具名、接口名、字段名；多个要点用分号隔开。',
    '两格都写中文，不要引号包住整句，不要以句号结尾。',
  ].join('\n');

  const summaryClip = (text = '', max = 60) => {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };

  /** 从会话事件里取「人说了什么 + 实际做了什么」——给模型当原料，不掺我的判断。 */
  function skillSummaryMaterial(events = []) {
    const spoken = events.find((e) => e.type === 'user' && String(e.content || '').trim());
    const did = [];
    const verb = { click: '点', double_click: '双击', type: '输入', key: '按键', activate: '切到', find: '找', wait: '等', scroll: '滚动', drag: '拖动' };
    for (const e of events) {
      if (!e || e.type !== 'tool_call') continue;
      const a = e.args || {};
      if (e.name === 'act') {
        const label = a.name || a.text || (Array.isArray(a.keys) ? a.keys.join('+') : '');
        const line = [verb[a.action] || a.action || '', label ? `「${summaryClip(label, 24)}」` : ''].join('').trim();
        if (line) did.push(`act ${line}`);
        else if (a.windowTitle) did.push(`act 切到窗口「${summaryClip(a.windowTitle, 24)}」`);
      } else if (e.name === 'browser') {
        if (a.url) did.push(`browser 打开 ${summaryClip(a.url, 60)}`);
        else if (a.text) did.push(`browser 点「${summaryClip(a.text, 20)}」`);
        else if (a.action) did.push(`browser ${a.action}`);
      } else if (e.name === 'import' || e.name === 'save' || e.name === 'teach') {
        did.push(`${e.name} ${summaryClip(JSON.stringify(a), 40)}`);
      }
    }
    return { spoken: summaryClip(spoken?.content || '', 1200), did: did.slice(0, 16) };
  }

  function parseSkillSummary(text = '') {
    const raw = String(text || '').replace(/```json/gi, '').replace(/```/g, '');
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    let data;
    try {
      data = JSON.parse(raw.slice(start, end + 1));
    } catch {
      return null;
    }
    const deQuote = (v) => String(v || '').trim().replace(/^[「『"'《]+/, '').replace(/[」』"'》]+$/, '').replace(/[。；;]+$/, '').trim();
    const title = summaryClip(deQuote(data.title), 24);
    if (!title) return null;
    return { title, description: summaryClip(deQuote(data.description), 120) || title };
  }

  async function handleSkillSummary(req, res) {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
    }
    const sessionId = String(body.sessionId || '').trim();
    if (!sessionId) return json(res, 400, { ok: false, error: '不知道要看哪条会话' });
    // 2.0.3：归纳也用**这条会话**那套模型（会话钉在免费池上就别拿全局那套去花钱）。
    const config = configForSession(sessionId);
    const missing = missingConfig(config);
    if (missing) return json(res, 200, { ok: false, error: `没配模型（${missing}），先用规则猜的那份` });
    const session = loadSession(sessionId);
    if (!session?.events?.length) return json(res, 404, { ok: false, error: '这条会话没有记录' });
    const { spoken, did } = skillSummaryMaterial(session.events);
    if (!spoken && !did.length) return json(res, 200, { ok: false, error: '这条会话里没东西可归纳' });
    const asked = [
      spoken ? `人这一轮的原话：\n${spoken}` : '（这轮人没说话，看动作猜）',
      '',
      '实际做过的动作（按顺序，只列关键几步）：',
      did.length ? did.map((line, i) => `${i + 1}. ${line}`).join('\n') : '（没抄到动作）',
    ].join('\n');
    try {
      const result = await chatCompletion({
        // 归纳是短活：不走流式、不要推理、输出封顶 300 token、20 秒还不回就当没算出来
        config: { ...config, stream: false, temperature: 0, maxTokens: 300, timeoutMs: 20_000 },
        messages: [
          { role: 'system', content: SKILL_SUMMARY_SYSTEM },
          { role: 'user', content: asked },
        ],
      });
      const guess = parseSkillSummary(result?.message?.content);
      if (!guess) return json(res, 200, { ok: false, error: '模型没按格式回，先用规则猜的那份' });
      return json(res, 200, { ok: true, ...guess });
    } catch (error) {
      return json(res, 200, { ok: false, error: summaryClip(error?.message || String(error), 120) });
    }
  }  /* ---------------------------------------------------------------- 会话固定的模型（2.0.3，2026-11-27）

     用户当天的口径（原话）：「我切换了这个模型，后面的所有会话都默认按照当前模型加载，直到我下次再
     切换其他模型为止；**之前会话的模型不应该跟着我切换而改变**，除非我重新在该会话中切换。」

     所以 agent.json 里那套（顶层 kind/baseUrl/model + profileId）只是**新会话的默认**：
       · 每条会话第一次跑之前，把「当时用的那一套 / 那个型号」写成一行 `model` 事件固定住；
       · 之后全局怎么换都不动它 —— 只有人**在这条会话里**点胶囊换，才再写一行（后写的算数）；
       · 2.0.3 之前跑过的老会话没有这一行：服务端启动时按**当时的默认**补一行（见 backfillSessionModels），
         补完就固定住，不会因为之后换模型而变。

     钉的那套被删掉 / 改成空地址了 → 退回当前默认（能干活比「守住一个已经不存在的型号」重要）。
  */

  /** 会话自己固定的模型（没有 = null）。 */
  function sessionPin(sessionId) {
    if (!sessionId) return null;
    try {
      return loadSession(sessionId).model || null;
    } catch {
      return null;
    }
  }

  /** 把一份配置收成 `model` 事件的形状。 */
  function pinOf(config) {
    return {
      profileId: String(config?.profileId || ''),
      kind: config?.kind === 'free' ? 'free' : 'api',
      model: String(config?.model || ''),
      effort: String(config?.reasoningEffort || ''),
    };
  }

  /** 全局配置 + 这条会话的固定项 → 这一轮真正该用的配置。 */
  function configForSession(sessionId) {
    const base = readConfig();
    const pin = sessionPin(sessionId);
    if (!pin) return base;
    const profiles = normalizeProfiles(base.profiles);
    const hit = pin.profileId ? profiles.find((p) => p.id === pin.profileId) : null;
    // 钉的那套被删了：退回当前默认，别抱着一个不存在的配置报错。
    if (pin.profileId && !hit) return base;
    if (!hit) {
      // 没有 profileId（老的自定义档）：只按会话记的型号 / 等级走，连接信息仍取当前默认。
      return {
        ...base,
        model: pin.model || base.model,
        reasoningEffort: pin.effort !== '' ? pin.effort : base.reasoningEffort,
      };
    }
    // 免费池那套：地址 / key 恒为空，聊天按 kind='free' 走池子（池子用哪个型号是 free.json 的事）。
    if (hit.kind === 'free') {
      return {
        ...base,
        profileId: hit.id,
        kind: 'free',
        baseUrl: '',
        apiKey: '',
        model: pin.model || 'auto',
        reasoningEffort: pin.effort !== '' ? pin.effort : (hit.effort || base.reasoningEffort),
      };
    }
    // 普通那套：地址 / key 取**这套现在的**（人换了 key 立刻生效），型号 / 等级取会话固定的。
    return {
      ...base,
      profileId: hit.id,
      kind: 'api',
      baseUrl: hit.baseUrl || base.baseUrl,
      apiKey: hit.apiKey || base.apiKey,
      model: pin.model || hit.model || base.model,
      reasoningEffort: pin.effort !== '' ? pin.effort : (hit.effort || base.reasoningEffort),
    };
  }

  /** 还没有固定项的会话：把「现在这份配置」固定进去（已有就不动）。 */
  function pinSessionIfNew(sessionId, config) {
    if (!sessionId || sessionPin(sessionId)) return false;
    return Boolean(appendEvent(sessionId, { type: 'model', ...pinOf(config) }));
  }

  /** 改会话的固定项（人在胶囊里换模型就是这条）。 */
  function pinSession(sessionId, pin) {
    return appendEvent(sessionId, { type: 'model', ...(pin || {}) });
  }

  /**
   * 这条会话现在按哪一档权限走（2026-12-03）。
   * 有 `permission` 事件 → 按它（认不出的按完全权限，别让一个坏值把工具全憋死）；
   * 没有 → 老会话，按**完全权限**（不是按当前默认：默认只影响新会话，老会话的壳子不能凭空收紧）。
   */
  function sessionPermissionOf(sessionId) {
    return normalizePermissionMode(readSessionSettings(sessionId).permission) || 'full';
  }

  /**
   * 新会话钉默认档：第一次发言时把「设置里那一档」写进会话，从此不受全局默认变动影响。
   * `preferred` = 页面带来的那一档（人空桌面上先挑过）：只有它合法才用它，否则按设置里的默认。
   * 已经有 `permission` 事件（人切过、或早就钉过）就一个字节都不动。
   */
  function pinPermissionIfNew(sessionId, preferred = '') {
    if (!sessionId) return false;
    if (normalizePermissionMode(readSessionSettings(sessionId).permission)) return false;
    const mode = normalizePermissionMode(preferred)
      || normalizePermissionMode(readConfig().permissionDefault)
      || DEFAULT_PERMISSION;
    return Boolean(appendEvent(sessionId, { type: 'permission', mode, at: new Date().toISOString() }));
  }

  /** 改这条会话的权限档（人点胶囊就是这条）。 */
  function setSessionPermission(sessionId, mode) {
    return appendEvent(sessionId, { type: 'permission', mode, at: new Date().toISOString() });
  }

  /**
   * 同一份口径的 `/api/permission` 处理（两条路由共用：`/api/permission` 与 `/api/chat` 里的先挑值）。
   * 只认三档；不合法 → 400 且一个字节都不写。
   */
  function applyPermission(sessionId, raw) {
    const mode = normalizePermissionMode(raw);
    if (!mode) return { ok: false, status: 400, error: '操作权限只认 read / full / auto 三档' };
    if (!setSessionPermission(sessionId, mode)) {
      return { ok: false, status: 500, error: '没存下来：会话文件写不动（磁盘满了 / 被占用）' };
    }
    return { ok: true, permission: mode, label: PERMISSION_LABEL[mode] };
  }

  /**
   * 自动审查（2026-12-03）：审阅员用**这条会话当前那套模型**（同一把 key / 同一地址）；
   * 用户这句话与已确认的计划由 runner 每次现传（见 `createToolRunner` 的 `reviewGoal` / 审查调用）。
   * 只在「自动审查」这一档被 tools 调；别的档一个请求都不多发。
   */
  function reviewerForSession(sessionId) {
    return createAutoReviewer({ config: configForSession(sessionId) });
  }

  /**
   * 老会话补固定项（2.0.3 升级时跑一次）：没有 `model` 行的会话，按**当前默认**补一行。
   * 语义就是「按你眼前这一份固定住」—— 2.0.3 之前跑过的会话本来就在用当前默认，
   * 补这一行只是让它们从今往后不再跟着全局换模型走。已经有固定项的会话一个字节都不动。
   */
  function backfillSessionModels() {
    const base = pinOf(readConfig());
    let touched = 0;
    for (const row of listSessions()) {
      if (sessionPin(row.id)) continue;
      if (appendEvent(row.id, { type: 'model', ...base })) touched += 1;
    }
    return touched;
  }

  /**
   * 会话级换模型（2.0.3）：带 `sessionId` 的 POST /api/config 走这里 —— **只改这一条会话的固定项**，
   * 全局（agent.json 里的默认 / profileId）一个字节都不动。
   *
   * 免费池那套特殊：池子「挑哪个型号」是池子的设置（free.json，所有走池子的会话共用），
   * 所以 `poolModel:true` 那一项照旧写 free.json —— 「换一套」与「换池子里用哪家」是两件事。
   */
  function switchSessionModel(res, body) {
    const sid = String(body.sessionId || '').trim();
    if (!sid || !/^[\w-]+$/.test(sid)) return json(res, 400, { ok: false, error: '会话 id 不合法' });
    const base = readConfig();
    const profiles = normalizeProfiles(base.profiles);
    const current = sessionPin(sid);
    const explicitProfile = body.profileId !== undefined;
    const wantId = explicitProfile ? String(body.profileId || '').trim() : String(current?.profileId || base.profileId || '');
    const target = wantId ? profiles.find((p) => p.id === wantId) : null;
    if (wantId && !target) {
      return json(res, 400, { ok: false, error: '没有这一套模型配置（可能已被删掉，重新打开菜单看看）' });
    }
    const givenEffort = body.reasoningEffort !== undefined;
    const givenModel = body.model !== undefined ? String(body.model || '').trim() : '';
    const modelEfforts = { ...(base.modelEfforts || {}) };
    let pin;
    if (!target) {
      // 没有「一套」可挂（手写配置 / 自定义那格）：把型号与等级记在会话上，连接信息仍取当前默认。
      pin = pinOf({
        ...base,
        model: givenModel || base.model,
        reasoningEffort: givenEffort ? normalizeEffort(body.reasoningEffort) : base.reasoningEffort,
      });
    } else if (target.kind === 'free') {
      if (body.poolModel === true) {
        if (givenModel && givenModel !== AUTO_MODEL) {
          if (!poolModels().includes(givenModel)) {
            return json(res, 400, {
              ok: false,
              error: `免费池里没有「${givenModel}」这个型号：先在「设置 → 免费额度」给这家填 key / 登录一个目录里有它的账号，或选回「自动轮换」`,
            });
          }
          setPoolModel(givenModel);
        } else {
          setPoolModel('');
        }
      }
      pin = {
        profileId: target.id,
        kind: 'free',
        model: AUTO_MODEL,
        effort: givenEffort ? normalizeEffort(body.reasoningEffort) : (target.effort || defaultEffortFor()),
      };
    } else {
      const switching = Boolean(current?.profileId) && current.profileId !== target.id;
      const prevModel = current?.model || target.model || '';
      const model = givenModel || (switching ? target.model : prevModel) || base.model;
      const modelChanged = Boolean(model) && model !== prevModel;
      // 等级口径与全局切那一套一致（见 ⑤）：显式选了就听人的，换了型号就用这个型号自己的默认。
      const effort = givenEffort
        ? normalizeEffort(body.reasoningEffort)
        : modelChanged
          ? resolveEffortForModel({ modelEfforts }, model)
          : (current?.effort || target.effort || defaultEffortFor());
      pin = { profileId: target.id, kind: 'api', model, effort };
    }
    if (!pinSession(sid, pin)) return json(res, 500, { ok: false, error: '没存下来：会话文件写不动（磁盘满了 / 被占用）' });
    return json(res, 200, { ok: true, ...configView(configForSession(sid)), sessionId: sid, sessionPinned: true });
  }

  /**
   * 更新状态（B5）：**只读盘上那份快照**，一次网络都不发。
   * 「检查更新」是另一条动作（`POST /api/update/check`）—— 打开设置页不该顺手出网。
   */
  function updateView(config) {
    const cfg = config || readConfig();
    const snap = readSnapshot();
    const status = updateStatus({
      version,
      channel: cfg.updateChannel,
      snapshot: snap.snapshot,
      fetchedAt: snap.fetchedAt,
    });
    return {
      state: status.state,
      text: status.text,
      channel: status.channel,
      channelName: status.channelName,
      current: status.current,
      latest: status.latest
        ? { version: status.latest.version, date: status.latest.date, url: status.latest.url, notes: status.latest.notes }
        : null,
      mismatch: status.mismatch,
      fetchedAt: status.fetchedAt,
      snapshotUrl: snap.url,
      canCheck: Boolean(String(cfg.updateUrl || '').trim()),
    };
  }

  /**
   * 运行状态面板（B6 · 2026-12-14 · 照 DSH 0.3.0 的 Session Status Panel）。
   *
   * **只读聚合**：把已经在盘上 / 已经在进程里的东西拼成一张表，一处算清「这一刻在跑什么、连着谁」。
   * 三条硬口径：
   * ① 不碰桌面、不发网络、不读模型 key 明文 —— 全部走既有函数（`readConfig` / `readServers` /
   *    `scheduleSnapshot` / `listSessions` / `desktopLeaseStatus` / `liveLicense`）；
   * ② 每一块自己 try/catch：某一块读坏了只写 `error`，别让整张面板变 500（面板坏了比没有更糟）；
   * ③ 只说事实，不猜 —— 没装定时任务就是 0，MCP 没连过就等于没连过（这里也**不去连**）。
   *
   * DSH 那份面板还聚合「子智能体 / 侧栏对话」；见行是「一条会话一个执行核」，没有子智能体，
   * 对应的是「会话」那一块（最近几条 + 当前会话由页面自己补上）。
   */
  function panelView() {
    const guard = (fn, fallback) => {
      try {
        const out = fn();
        return out === undefined ? fallback : out;
      } catch (error) {
        return { error: String((error && error.message) || error) };
      }
    };
    const cfg = guard(() => readConfig(), {});
    const lic = guard(() => liveLicense(), {});
    const lease = guard(() => desktopLeaseStatus(), {});
    const mcp = guard(() => readServers(), { servers: [], errors: [] });
    const sched = guard(() => scheduleSnapshot({ historyLimit: 5 }), { tasks: [], runs: [] });
    const sessions = guard(() => listSessions(), []);

    const mcpServers = Array.isArray(mcp.servers) ? mcp.servers : [];
    const mcpErrors = Array.isArray(mcp.errors) ? mcp.errors : [];
    const tasks = Array.isArray(sched.tasks) ? sched.tasks : [];
    const runs = Array.isArray(sched.runs) ? sched.runs : [];
    const sessionRows = Array.isArray(sessions) ? sessions : [];
    const alive = sessionRows.filter((row) => !row.archived);
    const next = tasks
      .filter((task) => task.nextAt)
      .sort((a, b) => String(a.nextAt).localeCompare(String(b.nextAt)))[0] ?? null;
    const lastRun = runs.length ? runs[runs.length - 1] : null;

    return {
      ok: true,
      at: Date.now(),
      engine: {
        version,
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        dataDir: stateDir(),
        model: String((cfg && cfg.model) || ''),
        kind: String((cfg && cfg.kind) || 'api'),
        pool: Boolean(cfg && cfg.pool),
        configured: guard(() => !missingConfig(cfg), null),
        frozen: Boolean(cfg && cfg.frozen),
      },
      license: {
        state: String((lic && lic.state) || ''),
        daysLeft: typeof lic?.daysLeft === 'number' ? lic.daysLeft : null,
        message: String((lic && lic.message) || ''),
      },
      desktop: {
        enabled: lease && lease.enabled !== false,
        held: Boolean(lease && lease.held),
        mine: Boolean(lease && lease.mine),
        holderPid: Number(lease && lease.holder && lease.holder.pid) || 0,
        holderTool: String((lease && lease.holder && (lease.holder.tool || lease.holder.owner)) || ''),
        queued: Number(lease && lease.queued) || 0,
        watchdogMaxMs: Number(lease && lease.watchdog && lease.watchdog.maxMs) || 0,
      },
      noSleep: guard(() => {
        const st = readSleepState();
        return { mode: String((st && st.mode) || ''), text: String((st && st.text) || '') };
      }, {}),
      mcp: {
        count: mcpServers.length,
        lazy: mcpServers.filter((spec) => spec && spec.lazy === true).length,
        errors: mcpErrors.map((row) => String((row && row.name) || '') + '：' + String((row && row.error) || '')),
      },
      schedule: {
        count: tasks.length,
        paused: tasks.filter((task) => task.paused).length,
        running: tasks.filter((task) => task.running).length,
        nextAt: next ? String(next.nextAt) : '',
        nextName: next ? String(next.name) : '',
        lastRun: lastRun
          ? {
            name: String(lastRun.name || ''),
            ok: lastRun.ok === true,
            at: String(lastRun.at || ''),
            reason: String(lastRun.reason || ''),
          }
          : null,
      },
      sessions: {
        count: alive.length,
        archived: sessionRows.length - alive.length,
        recent: alive
          .slice()
          .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
          .slice(0, 5)
          .map((row) => ({ id: String(row.id), title: String(row.title || ''), messages: Number(row.messages) || 0, updatedAt: String(row.updatedAt || '') })),
      },
      update: guard(() => {
        const view = updateView(cfg);
        return { state: view.state, text: view.text, channel: view.channelName };
      }, {}),
    };
  }

  /**
   * 启动时读旧快照、旧了后台刷一次（B5，照 DSH 0.3.0 的「启动先读已有快照，再后台刷新」）。
   * 窗口先开、网络后头跑；地址空着（默认）就整段跳过 —— 一个字节都不出网。失败不打扰人。
   */
  function refreshUpdateLater() {
    const cfg = readConfig();
    const url = String(cfg.updateUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) return;
    const snap = readSnapshot();
    if (!refreshNeeded({ fetchedAt: snap.fetchedAt, ttlMs: UPDATE_SNAPSHOT_TTL_MS })) return;
    const timer = setTimeout(() => {
      fetchSnapshot({ url, save: true }).catch(() => {});
    }, 3000);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  /**
   * 设置页 / 聊天菜单共用的配置视图（0.80.0 多套模型配置）。
   * **apiKey 只出打码后的**：页面不需要明文，也就不该有。
   */
  function configView(config) {
    // 免费池那套本来就没有自己的 key（0.82.4）：有没有 key 要看池子里有没有可用源。
    // 以前只按 apiKey 判 → 「免费池」永远标成「没填 key（去设置里填）」，用户明明填了、试通了也照样红字。
    const poolReadyNow = poolReady();
    const profiles = (config.profiles || []).map((p) => ({
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      model: p.model,
      kind: p.kind || 'api',
      effort: p.effort || '',
      hasKey: (p.kind || 'api') === 'free' ? poolReadyNow : Boolean(p.apiKey),
      apiKeyMasked: maskKey(p.apiKey),
    }));
    return {
      kind: config.kind || 'api',
      // 免费池（0.84.5）：顶层 baseUrl 存的是空串，readConfig 会拿默认值（DeepSeek 地址）补上 ——
      // 设置页照着它填，点「免费池」就跳出一张 DeepSeek 的表单（用户 2026-11-19 截图问
      // 「为什么跳出来的也是填写 deepseek 的页面？」）。这里对 free 恒报空串，页面才知道该画免费池的说明。
      baseUrl: (config.kind || 'api') === 'free' ? '' : config.baseUrl,
      model: config.model,
      apiKeyMasked: maskKey(config.apiKey),
      hasKey: (config.kind || 'api') === 'free' ? poolReadyNow : Boolean(config.apiKey),
      reasoningEffort: config.reasoningEffort || '',
      /**
       * 推理档位（2026-11-27）：**这个模型真有哪些档**，由能力表/内置表/兜底算出来。
       * 页面据 `effortChoices` 画菜单（空数组 = 这家不显示推理等级行），据 `effortAbility.source`
       * 说明「是目录声明、内置认的，还是兜底猜的」。
       */
      effortChoices: effortChoicesFor(abilityFor(config)),
      effortAbility: ((a) => ({ source: a.source || 'fallback', canDisable: a.canDisable === true, defaultEffort: a.defaultEffort || '' }))(abilityFor(config)),
      /** 型号级等级记忆（0.80.4）：切回某个型号时用它把用户设过的等级还给他 */
      modelEfforts: config.modelEfforts || {},
      profiles,
      profileId: config.profileId || '',
      profilesMax: PROFILES_MAX,
      /**
       * 免费池的型号（0.84.1）：模型菜单里「免费池」那一组列的就是这些。
       * 以前这一组按 profile.baseUrl 的模板列（被写脏成 DeepSeek 地址 → 列出 DeepSeek 三款，
       * 用户截图「免费池的模型错了」）；WorkBuddy 的 15 个型号也因此根本选不到。
       */
      freeModels: poolModels(),
      /**
       * 同一份单按出处分段（0.100.1）：模型菜单里「免费池」展开后分「免费额度（填了 key 的源）」
       * 与「WorkBuddy · 赵小虎」两节 —— 用户 2026-11-23「workbuddy 还是选不到啊，只有免费池和 deepseek」，
       * 光把型号混进一张单里，他分不出哪个是 WorkBuddy 的。
       */
      freeModelSections: poolModelSections(),
      /** 池子钉的型号：'' 当「自动」 */
      freeModel: freeView().model || '',
      maxSteps: config.maxSteps,
      temperature: config.temperature,
      timeoutMs: config.timeoutMs,
      /** 整轮墙钟预算（1.1.36）：毫秒；0 = 不限。界面按分钟摆 */
      wallClockMs: config.wallClockMs,
      approvals: config.approvals === true,
      /** 操作权限的**新会话默认档**（2026-12-03）：设置页四档下拉读它；只影响新会话 */
      permissionDefault: normalizePermissionMode(config.permissionDefault) || DEFAULT_PERMISSION,
      /** 四档的中文短名（界面直接拿来画菜单，别在页面里再抄一份） */
      permissionLabels: { ...PERMISSION_LABEL },
      /** 人侧总闸（1.1.21）：顶栏那盏灯读它 —— true = 能动键鼠，false = 人按住了 */
      deskSwitch: config.deskSwitch !== false,
      /** 联网通道（0.81.0）：auto = 有 key 走 DeepSeek；free = 只用免费那条 */
      webSearch: normalizeWebChannel(config.webSearch),
      webFetch: normalizeWebChannel(config.webFetch),
      voiceHotkey: config.voiceHotkey,
      /**
       * 云端语音转写（B4，2026-12-14）：开关 / 地址 / 模型名直给，密钥只出打码后的
       * —— 页面要能显示「填了没」「这一项配全了没」，但不该拿到明文。
       */
      voiceCloud: config.voiceCloud === true,
      voiceBaseUrl: config.voiceBaseUrl || '',
      voiceModel: config.voiceModel || '',
      voiceApiKeyMasked: maskKey(config.voiceApiKey),
      // 只报「配全了没 + 地址 + 模型名」—— 解出来的**密钥绝不出服务端**（`voiceReady()` 内部那份带 key）
      voiceReady: ((ready) => (ready.ok ? { ok: true, url: ready.url, model: ready.model } : { ok: false, why: ready.why }))(voiceReady(config)),
      /**
       * 更新渠道 + 远程配置快照（B5，2026-12-14）：三档渠道、要不要出网（地址空 = 不出网），
       * 以及一句现算的状态话。**不在这里出网** —— 只读盘上那份快照，「检查更新」是另一条动作。
       */
      updateChannel: config.updateChannel || 'stable',
      updateUrl: config.updateUrl || '',
      updateChannels: UPDATE_CHANNELS.map((one) => ({ id: one.id, name: one.name, hint: one.hint })),
      updateStatus: updateView(config),
      // 远程知识源（票 10）：持久配置只回这三项；口令/会话 token 绝不在配置里。
      remoteUrl: config.remoteUrl || '',
      remoteAccount: config.remoteAccount || '',
      remoteOnly: config.remoteOnly === true,
      // 打字守卫三项（2026-12-04）：设置页「运行参数」里那三行读它。
      // 以前这三项只在插件侧配置里，独立版页面根本拿不到 —— 摆一个改了不生效的输入框比不摆更糟。
      typingGuard: config.typingGuard !== false,
      typingGuardQuietMs: config.typingGuardQuietMs,
      typingGuardWaitMs: config.typingGuardWaitMs,
      recordSeconds: config.recordSeconds,
      /** 场景技能「到限自动归档」看哪些来源（2026-11-26）：['auto','manual'] 默认，可加 'kb'；空数组 = 都不自动归档 */
      archiveOrigins: config.archiveOrigins,
      /** 两个期限（天）：草稿到期清掉 / 正式技能到期归档 */
      draftTtlDays: config.draftTtlDays,
      archiveAfterDays: config.archiveAfterDays,
      presets: PRESETS,
      /** 「关于 / 本机」页要用：配置落在哪个文件，别让人猜 */
      configPath: configFile(),
      version,
    };
  }

  /**
   * 版本错配的真源（0.86.0 · D1）：两把现成的锁 ——
   * ① `server.lock`：MCP / DSH 插件共用的那个引擎（`writeLock` 里本来就写了 version）；
   * ② `ui.lock`：另一个还活着的见行窗口（0.86.0 起才写 version，老锁没写就当不知道）。
   * 每次 `/api/health` 现读：旧引擎可能是**界面起来之后**才被别的入口启动的，缓存住就看不见了。
   */
  function versionDriftView() {
    const peers = [];
    try {
      const { lock } = liveLock();
      if (lock && lock.version) peers.push({ label: 'DSH 插件 / CLI 的引擎', version: lock.version, pid: lock.pid });
    } catch {
      /* 锁坏了不该让健康检查红：只是不知道而已 */
    }
    try {
      const other = readLiveUiLock(join(stateDir(), 'ui.lock'));
      if (other && other.pid !== process.pid) peers.push({ label: '另一个见行窗口', version: other.version, pid: other.pid });
    } catch {
      /* 同上 */
    }
    return collectVersionDrift({ version, peers });
  }

  /**
   * 一轮 / 一次批复活要用的设置（0.81.0）：把 `agent.json` 里那几项带进 core。
   * 每次都现读 —— 设置页存完，下一轮就按新值走，不用重启。
   */
  function runSettings() {
    const config = readConfig();
    return defaultSettings({
      approvals: config.approvals === true,
      deskSwitch: config.deskSwitch !== false,
      webSearchProvider: webSearchProvider(config),
      webFetchVia: webFetchVia(config),
      // 打字守卫三项（2026-12-04）：以前这里没接 —— 所以设置页上改这三个数，独立版根本不看，
      // 用户当场指出「摆着没生效」。core 的 SETTINGS_READERS 会再夹一次范围，这里原样传即可。
      typingGuard: config.typingGuard !== false,
      typingGuardQuietMs: config.typingGuardQuietMs,
      typingGuardWaitMs: config.typingGuardWaitMs,
    });
  }

  /**
   * 人侧总闸（1.1.21）：每一轮**每一步**现读 `agent.json` —— 人把灯按红之后，正在跑的这一轮
   * 下一步就停，不用等它自己收尾。读的是同一份小 JSON（几百字节），一次几毫秒，不值得缓存
   * （缓存了另一个窗口 / 命令行改的就看不见，而「按住了」不该有延迟）。
   */
  function deskLockedNow() {
    try {
      return readConfig().deskSwitch === false;
    } catch {
      return false;
    }
  }

  /** 新一套的 id（只是配置里的字符串，不落成路径）。 */
  function newProfileId() {
    return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  /** 没起名字时按模板给一个（重名就加序号）。 */
  function defaultProfileName(profiles, baseUrl) {
    const preset = PRESETS.find((p) => p.baseUrl === baseUrl);
    const base = preset?.name || '自定义';
    if (!profiles.some((p) => p.name === base)) return base;
    for (let i = 2; i < 100; i += 1) {
      const name = `${base} ${i}`;
      if (!profiles.some((p) => p.name === name)) return name;
    }
    return base;
  }

  /* ---------------- 浏览器页引用（2026-12-07 · P1） ----------------
   * 输入框里 `@` → 「当前浏览器页」把这一页读成一段文字插进框里。只调 `browser` 工具的现成动作
   * （context / shot），不新增执行核能力。
   *
   * 2026-12-08：「标注当前页」那扇窗连同它的界面入口一起撤了（只能在带 --remote-debugging-port 的
   * Edge 上跑，本机默认浏览器是华为浏览器 → 基本用不上）。annotate / clear 两条分支留着 ——
   * 执行核与随包技能 `skills\web-annotate\SKILL.md` 还在用这个口，删了它们就少一只脚。
   *
   * 为什么要自己一套 runner、而不是借 `active.runner`：`@` 在「没在跑任务」时也要能用，
   * 那时没有 active。第一次调用先 attach —— 只接管**已经在跑**的那个浏览器（配置端口 →
   * profile 里的 seeact-port → 9222/9223/9224/9333 依次探），**不新开浏览器**：没有浏览器
   * 就是没有页面可引用，界面据此显示灰态与原因，不替人开一个空窗口。
   * `esc:false`：只读页面 / 画几个框，不值得为它弹 Esc 横幅，也不该抢正在跑那一轮的停止信号。
   */
  /* 为什么真正干活的地方不走 createToolRunner（2026-12-07 实测纠正）：
     `createToolRunner().run()` 的返回是**给模型看的回执** `{ok, text}` —— 它把核心的 `meta` 丢掉了
     （`src\agent\tools.mjs` 出口只拼 ok/text/changed/images）。界面要的恰恰是 meta：标题、地址、
     指纹、正文、视口宽高、截图文件路径。一开始按 `out.meta.ok` 判断，于是**每一次成功的 attach 都被
     当成 BROWSER_DOWN**，`@` 永远灰着。所以这几条路由直接调执行核的同一个函数 `runBrowser`，
     拿完整的 `{text, meta}`；桌面租约、Esc、审批、总闸这些核里的老路一条都没绕开。
     `esc:false`：读页面 / 画几个框不值得弹 Esc 横幅，也不该抢正在跑那一轮的停止信号。 */
  const uiBrowserState = createExecState();
  function uiBrowserRun(args) {
    const settings = { ...runSettings(), esc: false };
    return runBrowser(createHost(), uiBrowserState, settings, args, { owner: '见行界面' });
  }

  /** 失败回执 → 一句人话原因（优先核心给的 `meta.detail`，其次第一行里 `· ` 后面那段）。
   *  顺带把回执里的 markdown 记号摘掉 —— 菜单那行是纯文本，`**别重试**` 会原样显示成星号。 */
  function browserReason(out, fallback) {
    const clean = (s) => {
      const one = String(s).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
      return one.length > 160 ? `${one.slice(0, 160)}…` : one;
    };
    const detail = clean(out?.meta?.detail ?? '');
    if (detail) return detail;
    const head = String(out?.text ?? '').split('\n')[0];
    if (head.includes(' ✓ ')) return fallback; // 成功那行的尾巴不是原因（别把「1 个标签页」当报错）
    const cut = head.indexOf(' · ');
    return clean(cut >= 0 ? head.slice(cut + 3) : head) || fallback;
  }

  /** 还没连上就 attach 一次；接不上就把原因交给界面（灰态），不抛。 */
  async function uiBrowserReady() {
    const st = await uiBrowserRun({ action: 'status' });
    if (st?.meta?.ok && st.meta.running) return { ok: true };
    const at = await uiBrowserRun({ action: 'attach' });
    if (at?.meta?.ok) return { ok: true };
    return { ok: false, error: at?.meta?.error || st?.meta?.error || 'BROWSER_DOWN', reason: browserReason(at, '浏览器没开') };
  }

  /** `POST /api/browser/page`：读当前页 / 提交批注 / 擦批注。 */
  async function handleBrowserPage(req, res) {
    let body = null;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return json(res, 400, { ok: false, error: 'BAD_ARGS', reason: '请求不是合法 JSON' });
    }
    const action = String(body?.action || '');
    if (action !== 'context' && action !== 'annotate' && action !== 'clear') {
      return json(res, 400, { ok: false, error: 'BAD_ARGS', reason: '不认识的动作' });
    }
    const ready = await uiBrowserReady();
    if (!ready.ok) return json(res, 200, { ok: false, error: ready.error, reason: ready.reason });

    if (action === 'context') {
      const budget = Math.min(20_000, Math.max(500, Number(body?.budget) || 8000));
      const out = await uiBrowserRun({ action: 'context', budget });
      if (!out?.meta?.ok) {
        return json(res, 200, { ok: false, error: out?.meta?.error || 'BROWSER_ERROR', reason: browserReason(out, '页面没读到') });
      }
      return json(res, 200, { ok: true, ...out.meta });
    }

    if (action === 'clear') {
      const out = await uiBrowserRun({ action: 'annotate', clear: true });
      if (!out?.meta?.ok) {
        return json(res, 200, { ok: false, error: out?.meta?.error || 'BROWSER_ERROR', reason: browserReason(out, '批注没擦掉') });
      }
      return json(res, 200, { ok: true, cleared: true });
    }

    // annotate：坐标 = 视口 CSS 像素；执行核自己也是「最多 20 处、label 截 60 字」，这里先夹一遍，
    // 界面传坏了也不会把一屏红框糊满。
    const raw = Array.isArray(body?.regions) ? body.regions : [];
    const regions = raw.slice(0, 20).map((r) => ({
      x: Math.max(0, Math.round(Number(r?.x) || 0)),
      y: Math.max(0, Math.round(Number(r?.y) || 0)),
      w: Math.max(1, Math.round(Number(r?.w) || 0)),
      h: Math.max(1, Math.round(Number(r?.h) || 0)),
      label: String(r?.label ?? '').slice(0, 60),
    }));
    if (!regions.length) return json(res, 400, { ok: false, error: 'BAD_ARGS', reason: '没有要标注的位置' });
    const out = await uiBrowserRun({ action: 'annotate', regions });
    if (!out?.meta?.ok) {
      return json(res, 200, { ok: false, error: out?.meta?.error || 'BROWSER_ERROR', reason: browserReason(out, '批注没画上') });
    }
    return json(res, 200, { ok: true, drawn: Number(out.meta.drawn) || regions.length });
  }

  /**
   * `GET /api/browser/shot`：当前页截图（批注弹窗的底图），直接发 PNG。
   * 为什么不回一条 JSON 带路径：`<img src>` 读不到 JSON 里的原因，而且浏览器截图落在 `%TEMP%`，
   * 不在 `/api/shot` 放行的 `shots\` 目录里 —— 这条自己截自己发，客户端也就没法让它读任意文件。
   */
  async function handleBrowserShot(req, res) {
    const ready = await uiBrowserReady();
    if (!ready.ok) return json(res, 200, { ok: false, error: ready.error, reason: ready.reason });
    const out = await uiBrowserRun({ action: 'shot' });
    const file = String(out?.meta?.file || '');
    if (!out?.meta?.ok || !file) {
      return json(res, 200, { ok: false, error: out?.meta?.error || 'BROWSER_ERROR', reason: browserReason(out, '截图没取到') });
    }
    let data;
    try {
      data = readFileSync(file);
    } catch {
      return json(res, 200, { ok: false, error: 'SHOT_GONE', reason: '截图文件没读出来' });
    }
    res.writeHead(200, {
      'content-type': 'image/png',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-length': data.length,
    });
    res.end(data);
  }

  const server = createServer(async (req, res) => {
    try {
      const host = String(req.headers.host || '');
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) {
        return json(res, 403, { error: '只接受本机访问' });
      }
      const url = new URL(req.url || '/', `http://${host}`);
      const path = url.pathname;
      const given = url.searchParams.get('t') || req.headers['x-seeact-token'] || '';
      if (path.startsWith('/api/') && given !== token) {
        return json(res, 401, { error: 'token 不对（重新打开 AI见行界面）' });
      }

      if (path === '/' || path === '/index.html') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(PAGE_HTML.replaceAll('__SEEACT_TOKEN__', token));
        return;
      }

      /**
       * 0.93.1 · 页面里的 Markdown 渲染器（marked 15.0.7，MIT）。
       * 为什么单独一条路由而不是塞进页面：它要 39 KB，塞进 PAGE_HTML 会让「看页面源码」这件事变糊；
       * 走独立文件浏览器还能自己缓存解析、报错也落在它自己那一行。**不用 token**（已经在 `/api/` 外面，
       * 只监听 127.0.0.1，且只吐一段公开的 MIT 代码）。ETag 用源码 sha256 —— 换版本自动失效。
       */
      if (path === '/md.min.js') {
        const etag = '"' + MARKED_SHA256.slice(0, 16) + '"';
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { etag, 'cache-control': 'no-store' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-store',
          etag,
          'x-content-type-options': 'nosniff',
          'x-seeact-vendor': 'marked ' + MARKED_VERSION,
        });
        res.end(MARKED_JS);
        return;
      }

      if (path === '/api/health') {
        // 2.0.3：带 `?session=` 就按**这条会话固定的模型**回（顶栏那行与胶囊都靠它）——
        // 不带就是全局默认（新会话的默认）。
        const healthSid = String(url.searchParams.get('session') || '').trim();
        const config = healthSid ? configForSession(healthSid) : readConfig();
        return json(res, 200, {
          ok: true,
          version,
          kind: config.kind || 'api',
          model: config.model,
          baseUrl: config.baseUrl,
          configured: !missingConfig(config),
          apiKeyMasked: maskKey(config.apiKey),
          // 推理等级（0.80.0）：输入框旁那颗「推理」胶囊靠它刷新，别只为这一格再问一次 /api/config
          reasoningEffort: config.reasoningEffort || '',
          // 2026-11-27：档位集合也一起回 —— 换模型后胶囊要立刻知道「这个模型支持哪几档」
          effortChoices: effortChoicesFor(abilityFor(config)),
          effortAbility: ((a) => ({ source: a.source || 'fallback', canDisable: a.canDisable === true, defaultEffort: a.defaultEffort || '' }))(abilityFor(config)),
          // 人侧总闸（1.1.21）：顶栏那盏灯靠它刷新；另一个窗口 / 命令行改过，这里 15 秒内就对上。
          deskSwitch: config.deskSwitch !== false,
          license: liveLicense(),
          // 版本错配（0.86.0 · D1）：本包 vs 本机其它还活着的引擎/界面。`ok:true` = 没有不一致。
          versionDrift: versionDriftView(),
          // 安全边界（2026-12-22）：金蝶 UI 基线靠这格机器证明「工具白名单 + 计划门」真的开着，
          // 不靠人从启动参数推断。未设 SEEACT_TOOL_ALLOWLIST 的普通实例返回 active:false。
          safety: toolSafetyPolicy(),
        });
      }

      /**
       * 管理员重启入口（第二纵切）：页面先读当前自身权限、最近被拦的目标与重启后复核；
       * 人明确点了按钮才 POST /api/elevation/restart。只有拿到新实例"已提权"的 ack，
       * 旧实例才会自己退出 —— UAC 取消、探测不了、握手超时都保持原样。
       */
      if (path === '/api/elevation' || path === '/api/elevation/restart') {
        if (path === '/api/elevation') {
          if (req.method !== 'GET') return json(res, 405, { ok: false, error: '只支持 GET' });
          if (!elevation?.snapshot) {
            return json(res, 200, {
              ok: true,
              self: { ok: false, elevated: false, integrity: 'unknown', error: '权限重启入口还没准备好' },
              lastRequest: null,
              restartReport: null,
              inFlight: false,
              restarting: false,
              verifying: false,
            });
          }
          try {
            const snapshot = await elevation.snapshot();
            return json(res, 200, { ok: true, ...snapshot });
          } catch (error) {
            return json(res, 500, { ok: false, error: `读不到权限状态：${error?.message ?? error}` });
          }
        }
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 POST' });
        if (!elevation?.beginRestart) {
          return json(res, 503, { ok: false, code: 'NOT_READY', message: '权限重启入口还没准备好，先不重启。' });
        }
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        }
        const result = await elevation.beginRestart({
          target: body?.target ?? null,
          force: body?.force === true,
          sessionId: body?.sessionId,
          source: body?.source,
        });
        return json(res, 200, result);
      }

      /**
       * 0.81.1：本机 Ollama 配置步骤（下载）。
       * 文档只有一份，放在 `docs\接入本机Ollama.md`，源码树 / 插件 / 封条包都从
       * `installRoot()` 推（build-sealed 会把它拷进安装目录的 docs\）。
       * 走 `/api/` 所以照旧要 token；链接由设置页带上 `?t=`，不给局域网开口子。
       */
      if (path === '/api/guide/ollama') {
        if (req.method !== 'GET') return json(res, 405, { error: '只支持 GET' });
        let body = '';
        try {
          body = readFileSync(join(installRoot(), 'docs', '接入本机Ollama.md'), 'utf8');
        } catch {
          return json(res, 404, { error: '安装目录里缺 docs\\接入本机Ollama.md —— 重装一次安装包就能拿到' });
        }
        const filename = encodeURIComponent('见行接入本机Ollama-配置步骤.md');
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="seeact-ollama-setup.md"; filename*=UTF-8''${filename}`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(body);
        return;
      }

      // 0.64.0 费用：当前模型的单价 + 一次余额查询（只查有公开接口的四家）。
      // 价目在本地，余额要出网 —— 界面开页查一次（侧栏余额卡），点卡片 / 弹层再查，60 s 内复用。
      if (path === '/api/usage') {
        // 2.0.3：余额 / 单价跟着**这条会话用的那套**走（会话可以钉在另一家上）。
        const usageSid = String(url.searchParams.get('session') || '').trim();
        const config = usageSid ? configForSession(usageSid) : readConfig();
        const quote = quoteNow({ baseUrl: config.baseUrl, model: config.model });
        // 免费池没有自己的 key（0.82.4）：别拿「还没配 API key」吓人，余额这一格本就不适用。
        const balance = config.kind === 'free'
          ? { supported: false, free: true, provider: '', ok: false, reason: '免费池用的是各家免费额度，不查单个账户余额' }
          : config.apiKey
            ? await balanceFor({ baseUrl: config.baseUrl, apiKey: config.apiKey })
            : { supported: false, provider: '', ok: false, reason: '还没配 API key' };
        return json(res, 200, { quote, balance });
      }

      /**
       * 会话权限（2026-12-03）：输入框右边那颗胶囊的下拉项。
       * **按会话**落盘（`permission` 事件），下一轮 / 下一步立即生效 ——
       * 正在跑的那一轮里切档也认（runner 传的是取值函数，不是快照）。
       */
      if (path === '/api/permission') {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 POST' });
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        }
        const psid = String(body.sessionId || '').trim();
        if (!psid) return json(res, 400, { ok: false, error: '缺 sessionId：权限是按会话记的' });
        const applied = applyPermission(psid, body.mode);
        if (!applied.ok) return json(res, applied.status, { ok: false, error: applied.error });
        return json(res, 200, { ok: true, sessionId: psid, permission: applied.permission, label: applied.label });
      }

      /**
       * 代码版本（2.8.0，2026-12-03）：见行**不自己管版本**，只把 git 的四个结果搬到界面上。
       *
       * 认哪个目录：`?path=`（显式）> 这条会话里最近一次真动过的目录（从 tool_call 记录里推）。
       * 这样**不用先选一个「工作目录」** —— 那是 DSH 的概念，见行的用户在操作金蝶与办公软件。
       * 不是仓库就回 `{ok:false, reason:'NOT_REPO'}`，界面据此把整条藏起来（不打扰）。
       */
      if (path === '/api/git') {
        if (req.method !== 'GET') return json(res, 405, { ok: false, error: '只支持 GET' });
        const asked = String(url.searchParams.get('path') || '').trim();
        const gsid = String(url.searchParams.get('session') || '').trim();
        const start = asked || (gsid ? readSessionSettings(gsid).lastPath : '');
        if (!start) return json(res, 200, { ok: false, reason: 'NO_PATH' });
        return json(res, 200, repoStatus(start));
      }
      // 一个文件改了哪儿（只读，点开「看改动」时用）
      if (path === '/api/git/diff') {
        if (req.method !== 'GET') return json(res, 405, { ok: false, error: '只支持 GET' });
        const asked = String(url.searchParams.get('path') || '').trim();
        const gsid = String(url.searchParams.get('session') || '').trim();
        const start = asked || (gsid ? readSessionSettings(gsid).lastPath : '');
        const file = String(url.searchParams.get('file') || '').trim();
        if (!start) return json(res, 200, { ok: false, reason: 'NO_PATH' });
        return json(res, 200, filePatch(start, file));
      }
      /**
       * 存一版 / 退回一个文件（都**改盘**，所以只认 POST）。
       * 两个动作都按「人点了按钮」执行 —— 模型那边也有同名能力（`shell` 跑 git / `file restore`），
       * 但界面上这一路不需要模型在场：人看得见改了哪几个文件，就知道自己在存什么。
       */
      if (path === '/api/git/commit' || path === '/api/git/restore') {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 POST' });
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        }
        const start = String(body.path || '').trim()
          || (String(body.sessionId || '').trim() ? readSessionSettings(String(body.sessionId)).lastPath : '');
        if (!start) return json(res, 400, { ok: false, error: '不知道是哪个目录：这条会话还没动过文件，先说清改哪里。' });
        if (path === '/api/git/commit') {
          const done = commitAll(start, String(body.message || ''));
          return json(res, done.ok ? 200 : 400, done);
        }
        const done = restorePath(start, String(body.file || ''));
        return json(res, done.ok ? 200 : 400, done);
      }

      if (path === '/api/config') {
        if (req.method === 'GET') {
          // 0.84.5：这条以前 11.6 秒 —— 免费池每把 key 各起一个 PowerShell 解 DPAPI，还解了两遍。
          // 现在开机就异步预热（每次启动只解一次），这里等它一下（最多 2.5 秒），不再重复解。
          await awaitWarm();
          // 2.0.3：带 `?session=` 时按**这条会话固定的模型**回（聊天里的模型胶囊用它）；
          // 不带就是全局默认（设置页用它，「当前」标的是新会话的默认）。
          const sid = String(url.searchParams.get('session') || '').trim();
          if (!sid) return json(res, 200, configView(readConfig()));
          return json(res, 200, {
            ...configView(configForSession(sid)),
            sessionId: sid,
            sessionPinned: Boolean(sessionPin(sid)),
            // 会话权限（2026-12-03）：输入框那颗胶囊用它回填；没有 permission 行的老会话 = 完全权限。
            permission: sessionPermissionOf(sid),
          });
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)) || '{}');
          // 2.0.3：带 sessionId = **只换这一条会话**用的模型（聊天里的模型胶囊走这条）；
          // 不带 sessionId = 改全局默认（设置页保存 / 切那一套），只影响之后新开的会话。
          if (body.sessionId !== undefined) return switchSessionModel(res, body);
          const current = readConfig();
          // 远程知识源（票 10）：登录态（含待改密）还在时，不允许绕过页面直接改服务地址或账号显示名；
          // 必须先在知识包设置里退出登录。只改「仅远程模式」不涉及换源，放行。
          const wantsRemoteUrl = body.remoteUrl !== undefined
            && String(body.remoteUrl ?? '').trim() !== String(current.remoteUrl ?? '').trim();
          const wantsRemoteAccount = body.remoteAccount !== undefined
            && String(body.remoteAccount ?? '').trim() !== String(current.remoteAccount ?? '').trim();
          if (wantsRemoteUrl || wantsRemoteAccount) {
            if (await kbRemote().isActive()) {
              return json(res, 409, {
                ok: false,
                error: { code: 'KB_REMOTE_SESSION_ACTIVE', message: '当前已登录，请先退出登录后再换账号或服务' },
              });
            }
          }
          let profiles = normalizeProfiles(current.profiles);
          let profileId = current.profileId;

          // ① 整组替换：页面只发 id / name / baseUrl / model / effort，**key 不回传**，
          //    按 id 沿用原来那份（否则设置页每点一次保存就把别人的 key 抹成空）。
          if (Array.isArray(body.profiles)) {
            const old = new Map(profiles.map((p) => [p.id, p]));
            profiles = normalizeProfiles(body.profiles.map((raw) => {
              const id = String(raw?.id || '').trim() || newProfileId();
              const kept = String(raw?.apiKey ?? '').trim();
              return { ...raw, id, apiKey: kept || (old.get(id)?.apiKey || '') };
            }));
          }
          // ② 新建一套（0.82.1 起两种发法，都切过去）：
          //    · `addProfile: {}`       = 老口径「把当前生效的这组存成一条命名配置」（key 留在服务端）
          //    · `addProfile: {...}`    = 照设置页那张表建：地址 / 型号 / 等级 / key 都用给的，
          //      **没给 apiKey 才沿用当前那套**；显式给空串 = 这一套就是没有 key（本机 Ollama）。
          if (body.addProfile && typeof body.addProfile === 'object') {
            if (profiles.length >= PROFILES_MAX) {
              return json(res, 400, { ok: false, error: `最多存 ${PROFILES_MAX} 套模型配置，先删一套再加` });
            }
            const want = body.addProfile;
            const asked = (field) => Object.prototype.hasOwnProperty.call(want, field);
            const wantBase = asked('baseUrl')
              ? String(want.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
              : current.baseUrl;
            const name = String(want.name || '').trim().slice(0, 40) || defaultProfileName(profiles, wantBase);
            const created = normalizeProfiles([{
              id: newProfileId(),
              name,
              baseUrl: wantBase,
              model: asked('model') ? String(want.model || '').trim() : current.model,
              apiKey: asked('apiKey') ? String(want.apiKey || '').trim() : current.apiKey,
              kind: want.kind === 'free' ? 'free' : 'api',
              effort: asked('effort') ? normalizeEffort(want.effort) : current.reasoningEffort,
            }]);
            if (!created.length) return json(res, 400, { ok: false, error: '还没有接口地址，先把地址填上再存这一套' });
            profiles.push(created[0]);
            profileId = created[0].id;
          }
          // ③ 删一套：删的正好是当前 → 顶层值原样保留（等于退回「自定义」），配置不会凭空消失。
          if (body.removeProfileId !== undefined) {
            const id = String(body.removeProfileId || '').trim();
            profiles = profiles.filter((p) => p.id !== id);
            if (profileId === id) profileId = '';
          }
          // ④ 切到某套：这里只管「当前是哪一套」，值在 ⑤ 统一从那一套镜像过来。
          //    之前在这里就把 mirror 定死成切换前那条，导致同一套里换型号（`{profileId, model}`）
          //    被 mirror 的旧型号盖回去 —— 0.80.4 修的正是这个。
          if (body.profileId !== undefined) {
            const id = String(body.profileId || '').trim();
            if (!id) profileId = '';
            else {
              const hit = profiles.find((p) => p.id === id);
              if (!hit) return json(res, 400, { ok: false, error: '没有这一套模型配置（可能已被删掉，重新打开设置看看）' });
              profileId = id;
            }
          }
          // 整组替换里把当前那套删掉了 → 同样退回「自定义」。
          if (profileId && !profiles.some((p) => p.id === profileId)) profileId = '';

          const patch = {};
          if (body.apiKey !== undefined && String(body.apiKey).trim()) patch.apiKey = String(body.apiKey).trim();
          // 远程知识源（票 10）：持久配置只有地址 / 账号显示名 / 仅远程开关；凭据存在本机凭据存储里。
          if (body.remoteUrl !== undefined) patch.remoteUrl = String(body.remoteUrl ?? '').trim();
          if (body.remoteAccount !== undefined) patch.remoteAccount = String(body.remoteAccount ?? '').trim();
          if (body.remoteOnly !== undefined) patch.remoteOnly = body.remoteOnly === true || body.remoteOnly === 'true';
          // 清掉 key：设置页「清掉」按的就是这条（空串在 saveConfig 里等于删除这个字段）
          if (body.clearKey === true) patch.apiKey = '';
          if (body.baseUrl !== undefined) patch.baseUrl = String(body.baseUrl).trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
          if (body.model !== undefined) patch.model = String(body.model).trim();
          // 推理等级（0.80.0）：空串 = 不传，服务商用自己默认
          const givenEffort = body.reasoningEffort !== undefined;
          if (givenEffort) patch.reasoningEffort = normalizeEffort(body.reasoningEffort);
          // 1.1.36：0 = 不设上限（用户明确填的 0，别当「没填」丢掉）
          if (body.maxSteps !== undefined && Number(body.maxSteps) >= 0) patch.maxSteps = Number(body.maxSteps);
          // 整轮墙钟预算（1.1.36）：页面按分钟填，这里收毫秒；0 = 不限
          if (body.wallClockMs !== undefined && Number(body.wallClockMs) >= 0) patch.wallClockMs = Number(body.wallClockMs);
          // 超时（0.26.0 设置页）：页面按秒填，这里收毫秒；范围由 readConfig 的 clamp 兜（5–600 秒）
          if (body.timeoutMs !== undefined && Number(body.timeoutMs) > 0) patch.timeoutMs = Number(body.timeoutMs);
          if (body.temperature !== undefined && Number.isFinite(Number(body.temperature))) patch.temperature = Number(body.temperature);
          // 审批层开关（0.24.0）：界面「设置」里的复选框，**下次派活生效**（runner 每次按配置重建）。
          if (body.approvals !== undefined) patch.approvals = body.approvals === true;
          // 人侧总闸（1.1.21）：顶栏那盏灯点一下就发这条 —— **不用等下一轮**，正在跑的那一轮下一步就停
          // （runner 的 `deskLocked` 每步现读配置）。
          if (body.deskSwitch !== undefined) patch.deskSwitch = body.deskSwitch === true;
          // 语音热键（0.35.0）：空串 = 关掉；壳子按这个注册全局热键。
          if (body.voiceHotkey !== undefined) patch.voiceHotkey = String(body.voiceHotkey || '').trim();
          // 云端语音转写（B4）：地址 / 密钥 / 模型名都按「给了才改」，空串 = 清掉（地址清掉就回落主模型那套）。
          if (body.voiceCloud !== undefined) patch.voiceCloud = body.voiceCloud === true || body.voiceCloud === 'true';
          if (body.voiceBaseUrl !== undefined) patch.voiceBaseUrl = String(body.voiceBaseUrl || '').trim();
          if (body.voiceApiKey !== undefined) patch.voiceApiKey = String(body.voiceApiKey || '').trim();
          if (body.voiceModel !== undefined) patch.voiceModel = String(body.voiceModel || '').trim();
          // 更新渠道 / 远程配置地址（B5）：渠道只认三档（认不出回正式版在 readConfig 里兜），地址空串 = 不再出网。
          if (body.updateChannel !== undefined) patch.updateChannel = String(body.updateChannel || '').trim();
          if (body.updateUrl !== undefined) patch.updateUrl = String(body.updateUrl || '').trim();
          // 「录屏教学」时长（0.49.0）：秒，范围由 readConfig 的 clamp 兜（10 秒起，0.96.1 起不设上限；1.1.36 起 0 = 不限）
          if (body.recordSeconds !== undefined && Number(body.recordSeconds) >= 0) patch.recordSeconds = Number(body.recordSeconds);
          // 场景技能「到限自动归档」（2026-11-26）：三个勾选 → 来源数组；全不勾 = []（都不自动归档，人自己按「归档」）；
          // 两个期限是**天**，非法值交给 readConfig 的 clamp 兜。
          if (body.archiveOrigins !== undefined) patch.archiveOrigins = body.archiveOrigins;
          if (body.draftTtlDays !== undefined) patch.draftTtlDays = Number(body.draftTtlDays);
          if (body.archiveAfterDays !== undefined) patch.archiveAfterDays = Number(body.archiveAfterDays);
          // 联网通道（0.81.0）：设置 → 运行参数里的两个下拉，auto / free 两档
          if (body.webSearch !== undefined) patch.webSearch = normalizeWebChannel(body.webSearch);
          if (body.webFetch !== undefined) patch.webFetch = normalizeWebChannel(body.webFetch);
          // 操作权限默认档（2026-12-03）：只影响**新开的会话**；已经在跑的会话按自己那一行走。
          if (body.permissionDefault !== undefined) {
            const mode = normalizePermissionMode(body.permissionDefault);
            if (!mode) return json(res, 400, { ok: false, error: '操作权限只认 read / full / auto 三档' });
            patch.permissionDefault = mode;
          }
          // 打字守卫三项（2026-12-04）：页面上的「打字守卫 / 安静线 / 最多等」。
          // 范围交给 readConfig 的 clamp 兜（quiet 200–10000、wait 0–60000），这里只挡明显不是数的。
          if (body.typingGuard !== undefined) patch.typingGuard = body.typingGuard !== false && body.typingGuard !== 'false';
          if (body.typingGuardQuietMs !== undefined) {
            const quiet = Number(body.typingGuardQuietMs);
            if (!Number.isFinite(quiet)) return json(res, 400, { ok: false, error: '安静线要填毫秒数（200–10000）' });
            patch.typingGuardQuietMs = quiet;
          }
          if (body.typingGuardWaitMs !== undefined) {
            const wait = Number(body.typingGuardWaitMs);
            if (!Number.isFinite(wait) || wait < 0) return json(res, 400, { ok: false, error: '最多等要填毫秒数（0–60000，0 = 不等待）' });
            patch.typingGuardWaitMs = wait;
          }

          // ⑤ 把「当前生效那一套」算清楚：切套 / 同套换型号 / 设置页保存都走这一条路。
          //    - 显式给的 baseUrl / model / apiKey 写进那一套（同套换型号不再被旧值盖回去）
          //    - 等级（0.80.4）：用户显式选过就写进模型级记忆；换了型号没显式给 → 用**这个型号自己的默认**
          //      （DSH 就是这么干的：换模型等级跟着换，不是把上一个模型的强度带过去）
          const activeProfile = profileId ? profiles.find((p) => p.id === profileId) : null;
          const modelEfforts = { ...(current.modelEfforts || {}) };
          const modelSwitched = patch.model !== undefined && patch.model !== current.model;

          if (activeProfile) {
            if (patch.baseUrl !== undefined) activeProfile.baseUrl = patch.baseUrl;
            if (patch.model !== undefined) activeProfile.model = patch.model;
            if (patch.apiKey !== undefined) activeProfile.apiKey = patch.apiKey;
            if (givenEffort) activeProfile.effort = normalizeEffort(body.reasoningEffort);
            else if (modelSwitched) activeProfile.effort = resolveEffortForModel({ modelEfforts }, activeProfile.model);
            // 切到一套**从没设过**等级的配置（老数据里存的是空串）：按默认 High 落定，别让人看到「默认」。
            // 只在真的是「切套」时补（body.profileId 有值），设置页保存时显式传的空串要原样保留。
            else if (!activeProfile.effort && body.profileId !== undefined) activeProfile.effort = defaultEffortFor();
            if (givenEffort && activeProfile.model) modelEfforts[activeProfile.model] = activeProfile.effort;
            // 免费池那一套（0.82.0）：没有地址和 key，顶层 kind 跟着切 —— 聊天看到 free 就走池子
            if (activeProfile.kind === 'free') {
              // 型号（0.84.1）：聊天里选「免费池 → kimi-k3.1-pro」走这里 —— 记在 free.json（池子挑用哪家），
              // 这一套恒为 auto。以前这里把型号/地址写进这套配置，菜单就按 DeepSeek 的模板列型号了。
              // 只有模型菜单带 poolModel 才动池子的偏好：设置页保存也带着 model=auto，别把人挑的型号悄悄清了。
              if (body.poolModel === true) {
                const picked = String(body.model ?? '').trim();
                if (picked && picked !== AUTO_MODEL) {
                  if (!poolModels().includes(picked)) {
                    return json(res, 400, {
                      ok: false,
                      error: `免费池里没有「${picked}」这个型号：先在「设置 → 免费额度」给这家填 key / 登录一个目录里有它的账号，或选回「自动轮换」`,
                    });
                  }
                  setPoolModel(picked);
                } else {
                  setPoolModel('');
                }
              }
              activeProfile.baseUrl = '';
              activeProfile.apiKey = '';
              activeProfile.model = AUTO_MODEL;
              patch.kind = 'free';
              patch.baseUrl = '';
              patch.apiKey = '';
              patch.model = AUTO_MODEL;
            } else {
              patch.kind = 'api';
              // 顶层 = 当前那一套的镜像（agent 侧只读顶层）
              patch.baseUrl = activeProfile.baseUrl;
              patch.model = activeProfile.model;
              patch.apiKey = activeProfile.apiKey;
            }
            patch.reasoningEffort = activeProfile.effort;
          } else {
            // 「自定义」：没有套可写，直接落顶层；换型号时同样按这个型号自己的默认换等级
            if (!givenEffort && modelSwitched) patch.reasoningEffort = resolveEffortForModel({ modelEfforts }, patch.model);
            if (givenEffort && patch.model) modelEfforts[patch.model] = normalizeEffort(body.reasoningEffort);
          }
          // 清单本身也落盘：每次保存顺手规范化一次（老文件里手改坏的行就被收干净了）。
          patch.modelEfforts = normalizeModelEfforts(modelEfforts);
          // 推理档位（2026-11-27 P1）：
          //   · effortDisable:true  = 用户点了「这个模型不使用档位」→ 落一条空集合声明（菜单不画推理行、请求一个字段不发）；
          //   · effortDisable:false = 撤掉那条声明，回到目录 / 内置 / 兜底；
          //   · 保存时把「这个模型没有的档」收敛成空串（不传）—— 否则界面看着存上了 max，实际每轮回落成默认。
          const abilityBase = patch.baseUrl !== undefined ? patch.baseUrl : (activeProfile ? activeProfile.baseUrl : current.baseUrl);
          const abilityModel = patch.model !== undefined ? patch.model : (activeProfile ? activeProfile.model : current.model);
          if (body.effortDisable !== undefined && abilityBase && abilityModel) {
            const abilityMap = { ...(current.modelAbility || {}) };
            const key = abilityKey(abilityBase, abilityModel);
            if (body.effortDisable === true) abilityMap[key] = { efforts: [], field: 'none', source: 'declared' };
            else delete abilityMap[key];
            patch.modelAbility = normalizeModelAbility(abilityMap);
          }
          if (givenEffort && patch.reasoningEffort) {
            const ability = abilityFor(
              { ...current, ...patch, modelAbility: patch.modelAbility || current.modelAbility },
              { baseUrl: abilityBase, model: abilityModel },
            );
            const effortsOnModel = Array.isArray(ability?.efforts) ? ability.efforts : [];
            if (effortsOnModel.length && !effortsOnModel.includes(patch.reasoningEffort)) {
              patch.reasoningEffort = '';
              if (activeProfile) activeProfile.effort = '';
            }
          }
          patch.profiles = profiles;
          patch.profileId = profileId;
          saveConfig(patch);
          return json(res, 200, { ok: true, ...configView(readConfig()) });
        }
        return json(res, 405, { error: 'method not allowed' });
      }

      /* 免费额度（0.82.0）：一页管住「白嫖」的那几家官方免费接口 —— 填 key / 开关 / 排序 / 清掉 / 试一下，
         外加一颗「用免费池」把当前生效配置切到池子。
         key 只进服务端（加密落 `data\free.json`），页面只见打码；「试一下」真发一条最短的请求。 */
      if (path === '/api/free') {
        // 两个渠道共用这一页：免费 key（freeView）和 WorkBuddy 账号（wbView）。
        // 合成一个 workbuddy 字段交给页面，页面就不用知道它们分别存在哪儿。
        const freePayload = () => {
          const view = freeView();
          return { ...view, workbuddy: { ...view.workbuddy, ...wbView() } };
        };
        if (req.method === 'GET') {
          await awaitWarm(); // 同 /api/config：等开机那次预热解完，别自己再解一遍（0.84.5）
          const config = readConfig();
          return json(res, 200, { ok: true, kind: config.kind, model: config.model, ...freePayload() });
        }
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
        const body = JSON.parse((await readBody(req)) || '{}');
        const id = String(body.id || '').trim();
        const action = String(body.action || '').trim();
        try {
          if (action === 'key') {
            if (!id) return json(res, 400, { ok: false, error: '没说是哪一家' });
            setSourceKey(id, body.apiKey || '');
          } else if (action === 'toggle') {
            setSourceEnabled(id, body.enabled === true);
          } else if (action === 'move') {
            moveSource(id, body.delta);
          } else if (action === 'pick') {
            // 1.1.7：这一家「聊天里显示哪些型号」的勾选（只影响菜单列什么，不影响轮换）
            if (!id) return json(res, 400, { ok: false, error: '没说是哪一家' });
            if (!freeView().sources.some((s) => s.id === id)) return json(res, 400, { ok: false, error: '没有这一家' });
            setSourcePicked(id, body.models);
          } else if (action === 'reasoning') {
            // 免费源声明档位（2026-11-27 P1）：efforts 给空数组 = 删掉声明（回到「这家不发」）
            if (!id) return json(res, 400, { ok: false, error: '没说是哪一家' });
            if (!freeView().sources.some((s) => s.id === id)) return json(res, 400, { ok: false, error: '没有这一家' });
            setSourceReasoning(id, body.efforts);
          } else if (action === 'pool') {
            setPoolEnabled(body.enabled === true);
          } else if (action === 'use') {
            // 切到免费池：有这条「免费池」配置就复用，没有就建一条（名字固定，用户能认出来）
            const config = readConfig();
            const profiles = normalizeProfiles(config.profiles);
            let hit = profiles.find((p) => p.kind === 'free');
            if (!hit) {
              hit = { id: newProfileId(), name: '免费池', kind: 'free', baseUrl: '', model: 'auto', apiKey: '', effort: '' };
              profiles.push(hit);
            }
            saveConfig({ profiles, profileId: hit.id, kind: 'free', baseUrl: '', apiKey: '', model: hit.model || 'auto' });
            return json(res, 200, { ok: true, switched: true, config: configView(readConfig()), ...freePayload() });
          } else if (action === 'test') {
            const source = freeView().sources.find((s) => s.id === id);
            if (!source) return json(res, 400, { ok: false, error: '没有这一家' });
            if (!source.hasKey) return json(res, 400, { ok: false, error: '这一家还没填 key' });
            const apiKey = resolveKey(id);
            if (!apiKey) return json(res, 400, { ok: false, error: 'key 解不开（换机器 / 换 Windows 用户了），重新填一次' });
            const started = Date.now();
            try {
              const result = await chatCompletion({
                config: {
                  kind: 'api',
                  baseUrl: source.baseUrl,
                  apiKey,
                  model: source.models[0],
                  stream: false,
                  temperature: 0,
                  timeoutMs: 30_000,
                },
                messages: [{ role: 'user', content: '你好，请只回两个字：收到' }],
              });
              return json(res, 200, {
                ok: true,
                ms: Date.now() - started,
                reply: String(result?.message?.content || '').slice(0, 60),
                ...freePayload(),
              });
            } catch (error) {
              return json(res, 200, { ok: false, error: error?.message || String(error), ms: Date.now() - started, ...freePayload() });
            }
          } else if (action.startsWith('wb-')) {
            // WorkBuddy 账号渠道（0.82.0）。登录是两步：先 start 拿登录地址，
            // 用户在浏览器里登完，页面每 1.5 秒 poll 一次 —— 不在这条 HTTP 里干等 5 分钟。
            const region = WB_REGION_IDS.includes(String(body.region || '')) ? String(body.region) : 'cn';
            if (action === 'wb-start') {
              const { state, authUrl } = await startLogin(productOf(region));
              return json(res, 200, { ok: true, state, loginUrl: authUrl, region });
            }
            if (action === 'wb-poll') {
              const state = String(body.state || '').trim();
              if (!state) return json(res, 400, { ok: false, error: '登录会话丢了，重新点一次登录' });
              const token = await pollToken(productOf(region), state);
              if (token.status === 'pending') return json(res, 200, { ok: true, status: 'pending' });
              const account = await pollAccount(productOf(region), state, token.credential);
              const credential = { ...token.credential, ...(account.status === 'ready' ? account.account : {}) };
              let models = [];
              try {
                models = await fetchCatalog(productOf(region), credential);
              } catch {
                // 目录读不到不算登录失败：账号先落地，用户可以在行上点「刷新模型」
              }
              const saved = addAccount({ region, credential, account: credential, models });
              return json(res, 200, { ok: true, status: 'ready', id: saved.id, ...freePayload() });
            }
            if (action === 'wb-enabled') {
              setWorkbuddyEnabled(body.enabled === true);
            } else if (action === 'wb-toggle') {
              if (!id) return json(res, 400, { ok: false, error: '没说是哪个账号' });
              setAccountEnabled(id, body.enabled === true);
            } else if (action === 'wb-model') {
              if (!id) return json(res, 400, { ok: false, error: '没说是哪个账号' });
              setAccountModel(id, body.model || '');
            } else if (action === 'wb-pick') {
              // 1.1.7：这个账号「聊天里显示哪些型号」的勾选
              if (!id) return json(res, 400, { ok: false, error: '没说是哪个账号' });
              setAccountPicked(id, body.models);
            } else if (action === 'wb-move') {
              moveAccount(id, body.delta);
            } else if (action === 'wb-remove') {
              removeAccount(id);
            } else if (action === 'wb-test' || action === 'wb-refresh') {
              // 测试与刷新模型是同一条请求（/v3/config）：拿到目录就等于 token 可用。
              // 0.86.1：这一步成功必须顺手把「登录失效」摘掉（probeAccount 里做）——
              // 否则账号被一次 401 永久拉黑，界面永远写「登录失效，请重新登录」、池子永远跳过它。
              if (!id) return json(res, 400, { ok: false, error: '没说是哪个账号' });
              const started = Date.now();
              const models = await probeAccount(id);
              return json(res, 200, { ok: true, ms: Date.now() - started, models, ...freePayload() });
            } else if (action === 'wb-checkin') {
              if (!id) return json(res, 400, { ok: false, error: '没说是哪个账号' });
              const { product, credential } = await resolveAccountCredential(id);
              try {
                const status = await checkinStatus(product, credential);
                recordAccountSuccess(id); // 签到接口回了 200 = 登录态是活的，顺手摘掉「登录失效」
                if (status.checkedIn) {
                  recordCheckin({ accountId: id, result: { already: true } });
                  return json(res, 200, { ok: true, already: true, message: '今天已经签到过了', ...freePayload() });
                }
                const result = await claimCheckin(product, credential);
                recordCheckin({ accountId: id, result });
                return json(res, 200, { ok: true, result, ...freePayload() });
              } catch (error) {
                recordCheckin({ accountId: id, error: error?.message || String(error) });
                throw error;
              }
            } else {
              return json(res, 400, { ok: false, error: `不认识的 WorkBuddy 动作：${action}` });
            }
          } else {
            return json(res, 400, { ok: false, error: `不认识的动作：${action}` });
          }
        } catch (error) {
          return json(res, 400, { ok: false, error: error?.message || String(error) });
        }
        // 勾选变了（1.1.7）：原来钉在聊天里的型号要是被勾掉了，池子的偏好退回「自动」——
        // 否则菜单里找不到它、聊天却还按它发（pinSources 会只剩 0 家，报「没有能跑它的源」）。
        if (action === 'pick' || action === 'wb-pick') {
          const pinned = poolPinned();
          if (pinned && !poolModels().includes(pinned)) setPoolModel('');
        }
        return json(res, 200, { ok: true, ...freePayload() });
      }

      /* 设置页「获取模型」：拿当前接口 + key 问一次服务商有哪些模型（0.26.0）。 */
      // 授权（0.48.0）：注册码以前只能在命令行贴（`SeeAct.exe register <码>`），
      // 客户装完在「设置 → 关于 / 本机」里找不到地方注册 —— 客户截图原话「注册在哪里呢？」。
      // GET = 本机机器码 + 当前窗口；POST = 验过才落盘（saveLicenseCode 自己不覆盖坏码），
      // 不通过就原样回原因，页面照着说人话（机器码不对 / 到期 / 格式不对各有各的说法）。
      if (path === '/api/license') {
        if (req.method === 'GET') {
          const st = licenseStatus();
          return json(res, 200, {
            machineId: machineId(),
            state: st.state,
            message: st.message || '',
            payload: st.payload || null,
            trial: st.trial || null,
            licenseError: st.licenseError || null,
            hasCode: Boolean(installedCode()),
          });
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const result = saveLicenseCode(body.code || '');
          if (!result.ok) {
            return json(res, 400, { ok: false, reason: result.reason || 'invalid', message: result.message || '注册码没通过' });
          }
          const st = licenseStatus();
          return json(res, 200, { ok: true, message: result.message, state: st.state, payload: st.payload || null });
        }
        return json(res, 405, { error: 'method not allowed' });
      }

      /* 诊断包（0.82.2）：「设置 → 关于 / 本机」那颗「导出诊断包」。客户报障时不用开终端，
         点一下就在「文档\见行诊断」出一份 zip。口径与 `SeeAct.exe support` 同一条 —— 走 buildSupportBundle，
         别在这里另拼一份（同时包含体检，客户等几秒是值得的）。 */
      if (path === '/api/support') {
        if (req.method !== 'POST') return json(res, 405, { error: '只支持 POST' });
        const body = JSON.parse((await readBody(req)) || '{}');
        try {
          const info = await buildSupportBundle({
            root: installRoot(),
            version,
            since: body.since,
            until: body.until,
            lastMinutes: Number(body.lastMinutes) || 30,
            sessions: body.sessions !== false,
            probeTimeoutMs: 8000,
          });
          return json(res, 200, { ok: true, ...info });
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }

      /* 打完包把资源管理器叫到那份 zip 上（学 0.5.3 知识工坊那一步：别让人自己翻目录）。 */
      if (path === '/api/support/reveal') {
        if (req.method !== 'POST') return json(res, 405, { error: '只支持 POST' });
        const body = JSON.parse((await readBody(req)) || '{}');
        const file = String(body.path || '');
        if (!file || !existsSync(file)) return json(res, 400, { ok: false, error: '这个诊断包不在了（被删 / 换过目录？）' });
        revealFile(file);
        return json(res, 200, { ok: true });
      }

      // 推理档位（2026-11-27 P1）：设置页改地址 / 型号时现问「这个模型有哪些档」。
      // 只读、不落盘（保存仍走 POST /api/config）；不带参数 = 当前生效那一套。
      if (path === '/api/effort' && req.method === 'GET') {
        const config = readConfig();
        const qBase = url.searchParams.has('baseUrl') ? url.searchParams.get('baseUrl') : config.baseUrl;
        const qModel = url.searchParams.has('model') ? url.searchParams.get('model') : config.model;
        const ability = abilityFor(config, { baseUrl: qBase, model: qModel });
        return json(res, 200, {
          ok: true,
          baseUrl: qBase,
          model: qModel,
          choices: effortChoicesFor(ability),
          ability: {
            source: ability.source,
            canDisable: ability.canDisable === true,
            defaultEffort: defaultEffortFor(ability),
            field: ability.field || 'reasoning_effort',
          },
          declared: Boolean(config.modelAbility && config.modelAbility[abilityKey(qBase, qModel)]),
        });
      }

      if (path === '/api/models') {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
        const body = JSON.parse((await readBody(req)) || '{}');
        const config = readConfig();
        const baseUrl = body.baseUrl !== undefined ? body.baseUrl : config.baseUrl;
        /**
         * 没有 key 就别去打扰服务商（0.27.3）。
         *
         * 为什么（2026-11-14 用户实测）：没填 key 时旧代码照样请求 `/models`，DeepSeek 回 401
         * `Authentication Fails (governor)` —— 界面上就出现一串英文报错，读起来像"功能坏了"，
         * 而其实只是"还没填 key"。DeepSeek/OpenAI 这类云端接口**没有 key 一定 401**，
         * 所以这条判断放在**发请求之前**，直接给可操作的一句话，别让对方替我们报错。
         * 本地服务（Ollama 之类）不需要 key，所以只对「云端地址 + 空 key」拦：
         * 地址是 localhost / 127.0.0.1 / ::1 时照常请求。
         */
        const apiKey = body.apiKey ? String(body.apiKey).trim() : config.apiKey;
        const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:|\/|$)/i.test(String(baseUrl || '').trim());
        if (!apiKey && !isLocal) {
          return json(res, 400, {
            ok: false,
            needKey: true,
            error: '还没填 API Key —— 云端服务商没有 key 一定拒绝（DeepSeek 会回「Authentication Fails」）。'
              + '先在下面「API Key」那里点「更换」把 key 粘进去，再点「获取模型」；'
              + '如果你连的是本机 Ollama 这类不需要 key 的服务，把地址改成 http://127.0.0.1:11434/v1 就会直连。',
          });
        }
        try {
          const listed = await fetchModelIds({ baseUrl, apiKey });
          return json(res, 200, { ok: true, baseUrl: listed.baseUrl, models: listed.models, count: listed.models.length });
        } catch (error) {
          return json(res, 400, { ok: false, error: error?.message ?? String(error) });
        }
      }

      if (path === '/api/sessions') {
        if (req.method === 'GET') return json(res, 200, { sessions: listSessions() });
        if (req.method === 'POST') {
          const id = newSessionId();
          appendEvent(id, { type: 'title', title: '' });
          return json(res, 200, { id });
        }
        return json(res, 405, { error: 'method not allowed' });
      }

      const one = path.match(/^\/api\/sessions\/([\w-]+)$/);
      if (one) {
        const id = one[1];
        if (req.method === 'GET') return json(res, 200, loadSession(id));
        if (req.method === 'DELETE') {
          // 1.1.12：还在跑的那条不许删 —— 这一轮的事件还在往同一份 jsonl 里追加，删掉会立刻被
          // 重建成一个只剩半轮的文件（与「跑着的会话不许归档」同一条安全口径）。
          if (active && active.sessionId === id) {
            return json(res, 409, { ok: false, error: '这条会话还在跑：等它跑完（或按一下「停止」）再删。' });
          }
          if (!deleteSession(id)) {
            return json(res, 500, { ok: false, error: '没删掉：会话文件删不动（可能被别的程序占着）。' });
          }
          return json(res, 200, { ok: true });
        }
        return json(res, 405, { error: 'method not allowed' });
      }

      // 场景技能（0.38.0）：设置页「场景技能」看清单；对话框「存成技能」从会话抄一份。
      if (path === '/api/scenes' && req.method === 'GET') {
        // 票 11：仅远程模式只隐藏「本地知识包」场景；手存场景与文件技能照常。
        let remoteOnly = false;
        try {
          const snap = await kbRemote().view();
          remoteOnly = snap?.state?.remoteOnly === true;
        } catch { /* 远程模块异常不能把本地场景接口带坏 */ }
        let rows = listScenes();
        if (remoteOnly) rows = rows.filter((scene) => !String(scene?.kbPkg ?? '').trim());
        return json(res, 200, { ok: true, dir: scenesDir(), scenes: rows });
      }

      // 技能清单（0.75.0）：输入框打 `/` 的那个菜单读这里。
      // 只列 **user-invocable** 的技能（DSH 同口径）：被 `user-invocable: false` 藏掉的只给模型用，不摆给人点。
      // T3（2026-12-15）：发现统一 —— 非知识包场景也进菜单（草稿保留、标「只给用户」），与用户/随包文件技能
      // 同名时场景优先。知识包场景仍不摊开（一装 70+ 条会淹掉菜单），只经 `kb-<包>` 伪技能出现；
      // 场景存储与生命周期不变（`scenes\` 仍是 scene.md + routine.json）。
      if (path === '/api/skills' && req.method === 'GET') {
        const rows = skillMenuRows({ skills: readAllSkills(), scenes: listScenes() });
        return json(res, 200, { ok: true, dir: userSkillsDir(), scenes: scenesDir(), skills: rows });
      }

      if (path === '/api/scenes/remove' && req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
        }
        const name = String(body.name || '').trim();
        if (!sceneNameOk(name)) return json(res, 400, { ok: false, error: '场景名不合法' });
        return json(res, 200, { ok: true, removed: removeScene(name) });
      }

      // 启用 / 停用（0.49.1）：停用的场景不进系统提示（摘要也不列、触发词也不命中），
      // 但文件一个不删 —— 想回来点一下就回来。真删仍是 /api/scenes/remove。
      if (path === '/api/scenes/toggle' && req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
        }
        const folder = String(body.folder || body.name || '').trim();
        if (!sceneNameOk(folder)) return json(res, 400, { ok: false, error: '场景名不合法' });
        if (typeof body.enabled !== 'boolean') return json(res, 400, { ok: false, error: 'enabled 要 true / false（停用=false）' });
        let result;
        try {
          result = setSceneEnabled(folder, body.enabled);
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message || error) });
        }
        if (!result) return json(res, 404, { ok: false, error: `没有这个场景：${folder}（可能已经删了，刷新一下清单）` });
        return json(res, 200, { ok: true, folder: result.folder, enabled: result.enabled });
      }

      // 固定到首页（0.77.1）：首页「技能学习」那组最多摆两张场景卡，谁上谁下由这里定；
      // 固定第三张时服务端把最早固定的那张顶掉（用户原话「拿后面的更新前面的」），回执里说清顶掉了谁。
      if (path === '/api/scenes/pin' && req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
        }
        const folder = String(body.folder || body.name || '').trim();
        if (!sceneNameOk(folder)) return json(res, 400, { ok: false, error: '场景名不合法' });
        if (typeof body.pinned !== 'boolean') return json(res, 400, { ok: false, error: 'pinned 要 true / false（取消固定=false）' });
        let result;
        try {
          result = setScenePinned(folder, body.pinned);
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message || error) });
        }
        if (!result) return json(res, 404, { ok: false, error: `没有这个场景：${folder}（可能已经删了，刷新一下清单）` });
        return json(res, 200, { ok: true, folder: result.folder, pinned: result.pinned, bumped: result.bumped, scenes: listScenes() });
      }

      // 生命周期（2026-11-26）：promote = 直接沉淀（不等 5 天）、archive = 归档、restore = 从归档拉回。
      // 用户口径「允许用户指定沉淀」—— 自动判定之外必须留一个人手拍板的出口。
      if (path === '/api/scenes/status' && req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
        }
        const folder = String(body.folder || body.name || '').trim();
        if (!sceneNameOk(folder)) return json(res, 400, { ok: false, error: '场景名不合法' });
        const alias = { promote: 'active', restore: 'active', archive: 'archived', draft: 'draft', active: 'active', archived: 'archived' };
        const status = alias[String(body.action || body.status || '').trim()];
        if (!status) return json(res, 400, { ok: false, error: 'action 要 promote / archive / restore（或 status: draft|active|archived）' });
        let result;
        try {
          result = setSceneStatus(folder, status);
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message || error) });
        }
        if (!result) return json(res, 404, { ok: false, error: `没有这个场景：${folder}` });
        return json(res, 200, { ok: true, folder: result.folder, status: result.status, scenes: listScenes() });
      }

      if (path === '/api/skill/draft' && req.method === 'POST') return handleSkillDraft(req, res);
      // 归纳那两格（1.1.5）：让模型写，规则只当离线兜底
      if (path === '/api/skill/summary' && req.method === 'POST') return handleSkillSummary(req, res);



      // 知识包（0.43.0）：客户机上只做「装 / 更新」—— 抓取和清洗在开发侧，客户端不背爬虫。
      // GET 一趟给全：已装了哪些（带来源/版本）+ 收件箱里有哪些 zip（能不能装、为什么不能）。
      // 远程知识源设置与登录（票 10）：形状与 DSH 那边同一套组件路由（state 只读，
      // test / login / change-password / logout 只收 POST），页面显示的错误文案全部来自服务端。
      if (path.startsWith('/api/kb/remote/')) {
        const action = path.slice('/api/kb/remote/'.length);
        try {
          if (action === 'state') {
            if (req.method !== 'GET') {
              return json(res, 405, { ok: false, error: { code: 'KB_METHOD_NOT_ALLOWED', message: '查看登录状态只接受 GET' } });
            }
            // 「打开设置页 / 首次用到」也算一次目录刷新触发；TTL 内直接返回内存目录。
            try { await kbRemote().ensureFresh(); } catch { /* 失败留在 state.catalog.error */ }
            const snap = await kbRemote().view();
            return json(res, 200, { ok: true, state: snap.state, config: snap.config });
          }
          if (!['test', 'login', 'change-password', 'logout'].includes(action)) {
            return json(res, 404, { ok: false, error: { code: 'KB_NOT_FOUND', message: '没有这个操作' } });
          }
          if (req.method !== 'POST') {
            return json(res, 405, { ok: false, error: { code: 'KB_METHOD_NOT_ALLOWED', message: '这项操作只接受 POST' } });
          }
          let body;
          try {
            body = JSON.parse((await readBody(req)) || '{}');
          } catch {
            return json(res, 400, { ok: false, error: { code: 'KB_BAD_REQUEST', message: '请求不是合法 JSON' } });
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return json(res, 400, { ok: false, error: { code: 'KB_BAD_REQUEST', message: '请求不是合法 JSON' } });
          }
          const remote = kbRemote();
          if (action === 'test') {
            const result = await remote.testConnection({ url: body.url, username: body.username, password: body.password });
            const snap = await remote.view();
            if (!result.ok) return json(res, 200, { ok: false, error: result.error, config: snap.config });
            return json(res, 200, { ok: true, ...result, config: snap.config });
          }
          if (action === 'login') {
            const result = await remote.login({ url: body.url, username: body.username, password: body.password });
            const snap = await remote.view();
            if (!result.ok) return json(res, 200, { ok: false, error: result.error, state: snap.state, config: snap.config });
            return json(res, 200, {
              ok: true,
              state: snap.state,
              user: result.user,
              mustChangePassword: result.mustChangePassword === true,
              expiresAt: result.expiresAt,
              error: result.error ?? null,
              config: snap.config,
            });
          }
          if (action === 'change-password') {
            const result = await remote.changePassword({
              currentPassword: body.currentPassword,
              newPassword: body.newPassword,
              confirmPassword: body.confirmPassword,
            });
            const snap = await remote.view();
            if (!result.ok) return json(res, 200, { ok: false, error: result.error, state: snap.state, config: snap.config });
            return json(res, 200, {
              ok: true,
              state: snap.state,
              user: result.user,
              expiresAt: result.expiresAt,
              error: result.error ?? null,
              config: snap.config,
            });
          }
          const result = await remote.logout();
          const snap = await remote.view();
          if (!result.ok) return json(res, 200, { ok: false, error: result.error, state: snap.state, config: snap.config });
          return json(res, 200, {
            ok: true,
            revoked: result.revoked === true,
            reachable: result.reachable === true,
            state: snap.state,
            config: snap.config,
          });
        } catch (error) {
          try {
            process.stderr.write(`[seeact-kb] 远程知识源路由 ${action} 失败（${String(error?.name ?? 'Error')}）\n`);
          } catch { /* 日志失败不影响响应 */ }
          return json(res, 500, { ok: false, error: { code: 'KB_REMOTE_INTERNAL', message: '服务内部错误' } });
        }
      }

      if (path === '/api/kb' && req.method === 'GET') {
        // 0.72.0：收件箱也改成「列表 + 检索 + 翻页 + 点开看明细」，所以每一行补上标题 / 说明 / 出处 / 修改时间，
        // 以及「这个包这台机器上已装的是哪一版」—— 界面据此把「能更新 / 已装同版本 / 比已装旧」说清楚，别让人导一遍才发现是回退。
        let remoteState = null;
        try {
          // 「首次用到 / 打开知识目录」时按 TTL 刷新一次远程目录；网络失败回退已缓存元数据。
          await kbRemote().ensureFresh();
          remoteState = (await kbRemote().view())?.state ?? null;
        } catch { /* 远程状态取不到时仍返回本地知识包清单 */ }
        const remoteOnly = remoteState?.remoteOnly === true;
        let installed = listInstalled();
        // listInstalled() 的行把包名放在 pkg（readScenes/listScenes 才归一成 kbPkg），两处都认。
        if (remoteOnly) installed = installed.filter((scene) => !String(scene?.pkg ?? scene?.kbPkg ?? '').trim());
        // 0.77.1：设置页场景行要显示「固定到首页 / 已固定」—— 固定位存在 .state.json 里，
        // listInstalled 只认 .kb.json，所以在这里把 live 清单的 pinned / pinnedAt 合进来。
        const live = new Map(listScenes().map((scene) => [scene.folder, scene]));
        return json(res, 200, {
          ok: true,
          dir: scenesDir(),
          inbox: inboxDir(),
          installed: installed.map((scene) => ({
            ...scene,
            pinned: live.get(scene.folder)?.pinned === true,
            pinnedAt: live.get(scene.folder)?.pinnedAt || '',
            // 生命周期（2026-11-26）：草稿 / 正式 / 归档，界面据此给「收下 / 归档 / 拉回」按钮。
            // origin：auto = 会话里自己沉淀的（只有它显示这三颗按钮、走生命周期）；manual / kb 一律不显示。
            status: live.get(scene.folder)?.status || 'active',
            origin: live.get(scene.folder)?.origin || 'manual',
            lastUsedAt: live.get(scene.folder)?.lastUsedAt || '',
          })),
          packages: withInstalledVersions(listInbox(), installed),
          // 0.85.9：有几个解不开、为什么、能不能靠重试修好 —— 界面拿这一条画顶部提示条
          locks: summarizeSceneLocks(installed),
          // 票 11：远程知识只回目录元数据（标题 / 版本 / 场景名 / 触发词 / 条数），绝不带正文。
          // 权限拒绝 / 会话过期时 session 已清掉 packs，这里自然回空，不把旧目录当授权。
          remote: remoteState ? {
            configured: remoteState.configured === true,
            remoteOnly,
            state: remoteState.state,
            account: remoteState.account || '',
            url: remoteState.url || '',
            catalog: remoteState.catalog ?? null,
          } : null,
        });
      }

      // 0.85.9：重试解锁。只有「本机密钥这次没读出来」这一类才可能靠重试修好，
      // 所以这里**先清进程内的密钥缓存**再读一遍；真的换了机器还是会照原样报 KB_LOCKED。
      if (path === '/api/kb/unlock-retry' && req.method === 'POST') {
        resetLocalMasterKey();
        let onlyRemote = false;
        try { onlyRemote = (await kbRemote().view())?.state?.remoteOnly === true; } catch { /* */ }
        const installed = listInstalled().filter((scene) => !(onlyRemote && String(scene?.pkg ?? scene?.kbPkg ?? '').trim()));
        const live = new Map(listScenes().map((scene) => [scene.folder, scene]));
        return json(res, 200, {
          ok: true,
          total: installed.length,
          stillLocked: installed.filter((scene) => scene.locked === true).length,
          locks: summarizeSceneLocks(installed),
          installed: installed.map((scene) => ({
            ...scene,
            pinned: live.get(scene.folder)?.pinned === true,
            pinnedAt: live.get(scene.folder)?.pinnedAt || '',
            // 生命周期（2026-11-26）：草稿 / 正式 / 归档，界面据此给「收下 / 归档 / 拉回」按钮。
            // origin：auto = 会话里自己沉淀的（只有它显示这三颗按钮、走生命周期）；manual / kb 一律不显示。
            status: live.get(scene.folder)?.status || 'active',
            origin: live.get(scene.folder)?.origin || 'manual',
            lastUsedAt: live.get(scene.folder)?.lastUsedAt || '',
          })),
        });
      }

      // 0.48.2：窗口里直接传 zip（客户原话「增加知识包上传功能」）。
      // 以前只有「把文件丢进收件箱文件夹」一条路 —— 客户找不到那个目录。现在选文件 → 落收件箱 → 立刻导入；
      // body 是原始 zip 字节（不走 multipart，前端 upload 时用 xhr fetch 直发 Blob），名字从 ?name= 拿。
      if (path === '/api/kb/upload' && req.method === 'POST') {
        const name = safeZipName(url.searchParams.get('name'));
        if (!name) return json(res, 400, { ok: false, error: '缺 name，或者不是 .zip —— 选知识包 zip 文件本身' });
        let buf;
        try {
          buf = await readBodyBuffer(req);
        } catch (error) {
          if (error && error.code === 'BODY_TOO_LARGE') {
            return json(res, 413, { ok: false, error: `知识包太大（上限 ${Math.round(KB_UPLOAD_MAX / 1048576)} MB）` });
          }
          return json(res, 400, { ok: false, error: String(error?.message || error) });
        }
        if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
          return json(res, 400, { ok: false, error: '这个文件不是 zip（开头不是 PK）—— 是不是选错了？' });
        }
        const file = uniqueInboxPath(inboxDir(), name);
        writeFileSync(file, buf);
        try {
          const result = importPackage({ source: file, dir: scenesDir(), currentVersion: version });
          return json(res, 200, { ok: true, file, result, packages: listInbox() });
        } catch (error) {
          if (error instanceof KbError) {
            // 坏包不删：留在收件箱，「场景技能」那一栏会把它列出来并写清装不了的原因。
            return json(res, error.code === 'KB_VERSION' ? 409 : 400, {
              ok: false, code: error.code, error: error.message, file,
            });
          }
          throw error;
        }
      }

      if (path === '/api/kb/import' && req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
        }
        const file = String(body.file || '').trim();
        if (!file) return json(res, 400, { ok: false, error: '缺 file（收件箱里那个 zip 的路径）' });
        try {
          const result = importPackage({
            source: file,
            dir: scenesDir(),
            dryRun: body.dryRun === true,
            force: body.force === true,
            currentVersion: version,
          });
          return json(res, 200, result);
        } catch (error) {
          if (error instanceof KbError) {
            return json(res, error.code === 'KB_VERSION' ? 409 : 400, { ok: false, code: error.code, error: error.message });
          }
          throw error;
        }
      }

      if (path === '/api/kb/remove' && req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
        }
        const folder = String(body.folder || '').trim();
        if (!sceneNameOk(folder)) return json(res, 400, { ok: false, error: '场景目录名不合法' });
        try {
          return json(res, 200, removeInstalled(folder, scenesDir()));
        } catch (error) {
          if (error instanceof KbError) return json(res, 400, { ok: false, code: error.code, error: error.message });
          throw error;
        }
      }

      // 录屏教学（0.41.0 · A）：你在软件里自己操作，它只在旁边看（只读采样，不派发输入）
      if (path === '/api/teach/record/start' && req.method === 'POST') return handleTeachStart(req, res);
      if (path === '/api/teach/record/stop' && req.method === 'POST') return handleTeachStop(req, res);
      if (path === '/api/teach/record' && req.method === 'GET') return json(res, 200, recorderState());
      if (path === '/api/teach/save' && req.method === 'POST') return handleTeachSave(req, res);

      // 会话归档（0.39.0）：只追加一条事件；文件、内容、导出全都不动，列表默认不显示而已。
      const archiveRoute = path.match(/^\/api\/sessions\/([\w-]+)\/archive$/);
      if (archiveRoute) {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
        }
        if (typeof body.archived !== 'boolean') {
          return json(res, 400, { ok: false, error: '缺 archived（true = 归档，false = 取回）' });
        }
        // 还在跑的那条会话不许归档（0.74.1）：归档会把它从列表里摘掉、界面回空态，
        // 而这一轮的事件还在往这一页推。界面先拦一道，这里给 CLI / 别的调用方兜底（取回照旧允许）。
        if (body.archived === true && active && active.sessionId === archiveRoute[1]) {
          return json(res, 409, { ok: false, error: '这条会话还在跑：等它跑完（或按一下「停止」）再归档。' });
        }
        const archived = setArchived(archiveRoute[1], body.archived);
        if (archived === null) return json(res, 404, { ok: false, error: '没有这个会话' });
        // 归档 → 后台自动沉淀一份技能草稿（2026-11-26）。**不等它**：归档先回，抽不抽得出来另说，
        // 失败也不影响归档；取回（archived:false）不抽。
        if (body.archived === true) queueSessionSink(archiveRoute[1]);
        return json(res, 200, { ok: true, id: archiveRoute[1], archived, sink: body.archived === true });
      }

      if (path === '/api/mcp' && req.method === 'GET') {
        const { file, servers, errors } = readServers();
        return json(res, 200, {
          ok: true,
          file,
          presets: listPresets(),
          servers: servers.map((spec) => publicServer(spec)),
          errors,
        });
      }

      if (path.startsWith('/api/mcp/') && req.method === 'POST') {
        const action = path.slice('/api/mcp/'.length);
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
        }
        return handleMcp(res, action, body);
      }

      if (path === '/api/erp' && req.method === 'GET') return handleErp(res, 'list', {});

      if (path.startsWith('/api/erp/') && req.method === 'POST') {
        const action = path.slice('/api/erp/'.length);
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
        }
        return handleErp(res, action, body);
      }

      // 附件（0.51.0）：三条入口 —— 页面直传字节（拖进来 / 📎 选）/ 剪贴板里的文件路径 / 指定路径。
      // 三条都落成 `<状态目录>\附件\<日期>\` 的一份副本，返回值就是 `/api/chat` 要带的 `attachments`。
      if (path === '/api/attach' && req.method === 'POST') {
        const name = url.searchParams.get('name') || '';
        let buf;
        try {
          // 多收 1 字节，好把「刚好超限」和「传输被截断」分开报。
          buf = await readBodyBuffer(req, MAX_ATTACH_BYTES + 1);
        } catch (error) {
          if (error && error.code === 'BODY_TOO_LARGE') {
            return json(res, 413, { ok: false, error: `文件太大（上限 ${Math.round(MAX_ATTACH_BYTES / 1048576)} MB）` });
          }
          return json(res, 400, { ok: false, error: String(error?.message || error) });
        }
        try {
          return json(res, 200, { ok: true, file: saveBuffer(buf, name) });
        } catch (error) {
          return json(res, error?.code === 'attachments too large' ? 413 : 400, { ok: false, error: String(error?.message ?? error) });
        }
      }

      if (path === '/api/attach/clipboard' && req.method === 'POST') {
        // 在资源管理器里复制文件 → 输入框 Ctrl+V：Chromium 不把路径交给页面，只能由服务端读剪贴板。
        const result = await attachmentsFromClipboard();
        return json(res, result.ok ? 200 : 400, result);
      }

      // 云端语音转写（B4 · 2026-12-14）：页面把刚录的一段音频（webm/ogg/wav 原始字节）POST 进来，
      // 这里换成文字。为什么不在页面里直接打转写接口：密钥在服务端配置里，页面不该拿明文；
      // 401 / 404 / 429 也在 `agent\voice.mjs` 里统一说成人话。
      if (path === '/api/voice/transcribe' && req.method === 'POST') {
        let buf;
        try {
          buf = await readBodyBuffer(req, VOICE_MAX_BYTES + 1);
        } catch (error) {
          return json(res, 413, { ok: false, error: `这段录音太大（上限 ${Math.round(VOICE_MAX_BYTES / 1048576)} MB）` });
        }
        if (!buf || !buf.length) return json(res, 400, { ok: false, error: '这段录音是空的' });
        if (buf.length > VOICE_MAX_BYTES) {
          return json(res, 413, { ok: false, error: `这段录音太大（上限 ${Math.round(VOICE_MAX_BYTES / 1048576)} MB）` });
        }
        const mime = String(req.headers['content-type'] || 'audio/webm').split(';')[0].trim() || 'audio/webm';
        const result = await transcribeAudio({ audio: buf, mime, config: readConfig() });
        return json(res, result.ok ? 200 : 400, result);
      }

      // 更新状态 / 手动检查更新（B5 · 2026-12-14）。
      // GET 只读盘上那份快照（打开设置页不该出网）；POST 才真去拉一次，且 60 秒内连点不重复发请求。
      // 运行状态面板（B6）：一次读完六块，纯只读，不许在这里加动手能力。
      if (path === '/api/panel' && req.method === 'GET') {
        return json(res, 200, panelView());
      }

      if (path === '/api/update' && req.method === 'GET') {
        return json(res, 200, { ok: true, updateStatus: updateView() });
      }

      if (path === '/api/update/check' && req.method === 'POST') {
        const cfg = readConfig();
        const url = String(cfg.updateUrl || '').trim();
        const snap = readSnapshot();
        const waitSec = cooldownLeft({ fetchedAt: snap.fetchedAt });
        if (!url) {
          return json(res, 400, {
            ok: false,
            error: '还没填更新地址（关于页「更新地址」）：填了才会去拉快照',
            updateStatus: updateView(cfg),
          });
        }
        if (waitSec > 0) {
          return json(res, 200, { ok: true, refreshed: false, waitSec, updateStatus: updateView(cfg) });
        }
        const result = await fetchSnapshot({ url, save: true });
        if (!result.ok) {
          // 拉到一半失败不算「没有更新」：把「用的是上次那份」说清，别让人以为这就是最新
          const view = updateView(cfg);
          // 「上次那份」按快照本身算，不按 meta 的时间算：两份文件理论上总是一起写，缺一份也别乱说
          const hasOld = Boolean(view.fetchedAt || view.latest);
          return json(res, 200, {
            ok: true,
            refreshed: false,
            error: result.error,
            updateStatus: Object.assign({}, view, {
              state: hasOld ? 'offline' : 'never',
              text: '这次没拿到远程配置（' + result.error + '）' + (hasOld ? '，下面是本机上次那份。' : '。'),
            }),
          });
        }
        return json(res, 200, { ok: true, refreshed: true, updateStatus: updateView() });
      }

      if (path === '/api/clipboard/read' && req.method === 'POST') {
        // 右键菜单「粘贴」（0.85.4）：壳子没接剪贴板权限，页面读不到，由服务端读一次文字。
        // 同一个用户会话，读的是同一块剪贴板；只读，不写。
        const result = await readClipboardText();
        return json(res, result.ok ? 200 : 500, result);
      }

      if (path === '/api/attach/paths' && req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { ok: false, error: '请求不是合法 JSON' });
        }
        try {
          return json(res, 200, { ok: true, files: importPaths(body.paths) });
        } catch (error) {
          return json(res, error?.code === 'attachments too large' ? 413 : 400, { ok: false, error: String(error?.message ?? error) });
        }
      }

      // 消息里的附件（0.80.1）：气泡里的缩略图取图 / 点一下用系统程序打开。
      if (path === '/api/attach/file' && req.method === 'GET') return handleAttachFile(req, res, url);
      if (path === '/api/attach/open' && req.method === 'POST') return handleAttachOpen(req, res);

      // 正文里的本机路径（2026-11-24）：点路径 = 默认程序打开，点「位置」= 资源管理器里选中。
      // 与 /api/attach/open 的分工见 handleOpenLocal 的注释：那条走附件目录，这条走模型给的任意本机路径。
      if (path === '/api/file/open' && req.method === 'POST') return handleOpenLocal(req, res, 'open');
      if (path === '/api/file/reveal' && req.method === 'POST') return handleOpenLocal(req, res, 'reveal');

      if (path === '/api/chat' && req.method === 'POST') return handleChat(req, res);

      // 截图证据缩略（0.29.0 · F）：界面只拿得到路径，图得从这里取。
      // 只放行「本机截图目录里的图片」——这是一个把本地文件读给小页面的口子，边界必须窄。
      if (path === '/api/shot' && req.method === 'GET') return handleShot(req, res, url);

      // 浏览器页引用 / 画圈批注（2026-12-07 · P1）：输入框 `@` 与批注弹窗走这两条。
      // 读当前页 / 提交批注 / 擦批注 → JSON；截图底图 → 直接 PNG。
      if (path === '/api/browser/page' && req.method === 'POST') return handleBrowserPage(req, res);
      if (path === '/api/browser/shot' && req.method === 'GET') return handleBrowserShot(req, res);

      // PPT 页选区与动画时间轴（2026-12-07 · P2，只读）：项目一趟读全 / 选目录 / 页缩略图。
      // 选目录走 Windows 原生选择框（2026-12-08）；没有写接口：动画要改由人提一句、
      // agent 改 deck.json 再重跑 render。
      if (path === '/api/ppt/project' && req.method === 'GET') return handlePptProject(req, res, url);
      if (path === '/api/ppt/pick' && req.method === 'POST') return handlePptPick(req, res);
      if (path === '/api/ppt/shot' && req.method === 'GET') return handlePptShot(req, res, url);

      if (path === '/api/approve' && req.method === 'POST') return handleApprove(req, res);
      if (path === '/api/plan-decision' && req.method === 'POST') return handlePlanDecision(req, res);
      // 0.29.0 · D「需要你接手」：人做完 / 放弃之后从这张卡回来
      if (path === '/api/handover' && req.method === 'POST') return handleHandover(req, res);

      // 0.52.0 ⑤：桌面「谁在用」+ 人点「收回桌面」换人（模型没有这个工具）。
      if (path === '/api/desktop/lease' && req.method === 'GET') {
        return json(res, 200, desktopLeaseStatus());
      }
      if (path === '/api/desktop/revoke' && req.method === 'POST') {
        return json(res, 200, revokeDesktopLease());
      }

      if (path === '/api/stop' && req.method === 'POST') {
        if (active) {
          // 0.50.2：先掐在跑的动作（引擎进程 / 采集），再 abort 模型那一轮。
          // 只 abort 的话，正在等回执的那一下（act wait / ERP 调用 / browser wait）会接着跑到自己结束。
          try { active.runner?.interrupt?.(); } catch { /* 掐不动也不影响 abort */ }
          // 0.81.2：reason 记成「人按的」—— 回执与会话文件据此说「你点了「停止」」，
          // 别和「页面连接断了」混成一句（见 `core\stop-reason.mjs`）。
          active.abort.abort(STOP_USER);
          return json(res, 200, { ok: true, stopping: true });
        }
        return json(res, 200, { ok: false, reason: '没有在跑的任务' });
      }

      // 0.70.0 定时任务页：列表（含历史）、新建、改参数、暂停/恢复、立刻跑、删除。
      // 服务端只做校验与落盘，界面是侧栏「定时任务」那一页（0.72.0 从全局参数搬出来）；两条通道（CLI / 界面）共用同一份元数据与 runs.jsonl。
      if (path === '/api/schedule' && req.method === 'GET') {
        return json(res, 200, { ok: true, ...scheduleSnapshot({ historyLimit: 20 }) });
      }
      if (path === '/api/schedule/add' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const mode = body.mode === 'routine' ? 'routine' : 'task';
        const cadence = parseCadence({
          ...(body.every != null ? { every: body.every } : {}),
          ...(body.times != null ? { at: Array.isArray(body.times) ? body.times.join(',') : body.times } : {}),
          ...(body.daily != null ? { daily: body.daily } : {}),
        });
        if (!cadence.ok) return json(res, 400, { ok: false, error: cadence.error });
        const result = addSchedule({
          routineFile: mode === 'routine' ? String(body.routinePath || '') : '',
          task: mode === 'task' ? String(body.task || '') : '',
          every: cadence.every,
          times: cadence.times,
          days: body.days ?? cadence.days,
          idleMin: body.idleMin,
          maxFailures: body.maxFailures,
          name: body.name ?? '',
          force: body.force === true,
          approvePolicy: body.approvePolicy ?? '',
          notifyMode: body.notify,
          notifyCmd: body.notifyCmd,
          notifyGapMin: body.notifyGapMin,
          catchup: body.catchup === true,
        });
        if (!result.ok) return json(res, 400, { ok: false, error: result.error });
        return json(res, 200, { ok: true, name: result.meta.name, ...scheduleSnapshot({ historyLimit: 20 }) });
      }
      if (path === '/api/schedule/update' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const name = String(body.name || '').trim();
        if (!name) return json(res, 400, { ok: false, error: '要改哪一条？缺 name' });
        const patch = {};
        if (body.every != null || body.daily != null || body.times != null || body.days != null) {
          if (body.every != null) {
            patch.every = body.every;
          } else {
            patch.times = body.times ?? body.daily;
            if (body.days !== undefined) patch.days = body.days;
          }
        }
        for (const key of ['idleMin', 'maxFailures', 'notify', 'notifyCmd', 'notifyGapMin', 'approvePolicy', 'catchup']) {
          if (body[key] !== undefined) patch[key] = body[key];
        }
        // 「换活」的字段也交给 updateSchedule 判：它统一回一句人话（而不是在这里静默丢掉，让人以为改成了）
        for (const key of ['task', 'routineFile', 'routinePath', 'kind']) {
          if (body[key] !== undefined) patch[key] = body[key];
        }
        const result = updateSchedule(name, patch);
        if (!result.ok) return json(res, 400, { ok: false, error: result.error });
        return json(res, 200, { ok: true, name: result.meta.name, ...scheduleSnapshot({ historyLimit: 20 }) });
      }
      if (path === '/api/schedule/pause' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const result = pauseSchedule(String(body.name || ''), '在界面里暂停');
        if (!result.ok) return json(res, 404, { ok: false, error: result.error });
        return json(res, 200, { ok: true, ...scheduleSnapshot({ historyLimit: 20 }) });
      }
      if (path === '/api/schedule/resume' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const result = resumeSchedule(String(body.name || ''));
        if (!result.ok) return json(res, 404, { ok: false, error: result.error });
        return json(res, 200, { ok: true, wasPaused: result.wasPaused === true, fromStep: result.fromStep, ...scheduleSnapshot({ historyLimit: 20 }) });
      }
      if (path === '/api/schedule/run' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const result = startScheduleNow(String(body.name || ''));
        if (!result.ok) return json(res, result.busy ? 409 : 400, { ok: false, error: result.error });
        return json(res, 200, { ok: true, pid: result.pid, ...scheduleSnapshot({ historyLimit: 20 }) });
      }
      if (path === '/api/schedule/remove' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const result = removeSchedule(String(body.name || ''));
        if (!result.ok) return json(res, 404, { ok: false, error: result.error });
        return json(res, 200, { ok: true, ...scheduleSnapshot({ historyLimit: 20 }) });
      }

      // 0.99.0 定时任务的两个前提，都在界面里说完、点掉：
      //   ① 例程去哪找（`/api/recipes`）—— 场景目录扫描 + 打开文件夹，别让人凭记忆敲路径；
      //   ② 夜里电脑睡不睡（`/api/power/*`）—— 计划任务唤不醒睡眠中的机器，选中夜间时段就当场提示并给一键关睡眠。
      if (path === '/api/recipes' && req.method === 'GET') {
        return json(res, 200, { ok: true, dir: scenesDir(), recipes: listRecipes() });
      }
      if (path === '/api/recipes/open' && req.method === 'POST') {
        const dir = scenesDir();
        try {
          mkdirSync(dir, { recursive: true });
          spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref();
        } catch { /* 资源管理器打不开不挡这次请求：路径已经回给页面了 */ }
        return json(res, 200, { ok: true, dir });
      }
      if (path === '/api/power/sleep' && req.method === 'GET') {
        const state = readSleepState();
        return json(res, 200, { ok: true, ...state, text: describeSleep(state) });
      }
      if (path === '/api/power/no-sleep' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const result = setNoSleep({ enable: body.enable !== false, stateDirPath: stateDir() });
        if (!result.ok) return json(res, 400, { ok: false, error: result.error, commands: result.commands });
        const state = readSleepState();
        return json(res, 200, { ok: true, enabled: result.enabled, note: result.note, commands: result.commands, ...state, text: describeSleep(state) });
      }

      return json(res, 404, { error: 'not found' });
    } catch (error) {
      try {
        if (!res.headersSent) json(res, 500, { error: String(error?.message ?? error) });
        else res.end();
      } catch {
        /* */
      }
    }
  });
  server.timeout = 0; // 一轮任务可能跑几分钟，别让 Node 的默认超时掐断 SSE
  server.requestTimeout = 0;

  async function listen(port) {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('error', onError);
        reject(error);
      };
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', onError);
        resolve();
      });
    });
  }

  /**
   * 系统预置知识包（0.63.0，0.85.1 改成后台补）。
   *
   * 以前这段在 `listen()` **之前**同步跑：首装那一次要把 63 个场景解压落盘（本机 2.3–5.2 s），
   * 服务连端口都没起 —— 窗口只能干等（用户 2026-11-19「启动加载稍微有点慢」）。现在顺序改成：
   *   窗口地址 → 页面首帧 → 第一条 /api/config（等 DPAPI 预热，约 2 秒）→ **之后**再补预置。
   * 同版本第 2 次起 marker 命中只要 19 ms（日常无感）；只有装完第一次会占几秒，且那时候界面已经在了。
   * 代价说清：开窗后这几秒内就开的任务可能还看不到预置场景 —— 预置本来就不该排在首帧前面。
   */
  function seedPresetsLater(afterWarm) {
    const start = () => {
      // 再留 1.5 秒给「第一条 /api/config」把回执写完（界面先画满：模型名、额度、会话列表）
      const timer = setTimeout(() => {
        try {
          // 动态 import 只在真要补的时候才加载（日常 19 ms 的路径连模块都不进）
          import('../kb/preset.mjs').then(({ seedPresetPackages, describeSeed }) => {
            const seeded = seedPresetPackages();
            const line = describeSeed(seeded);
            if (line) process.stdout.write(`预置知识包：${line}\n`);
          }).catch((error) => {
            process.stderr.write(`预置知识包没装上：${error?.message ?? error}\n`);
          });
        } catch (error) {
          // 预置是「装好就带着」的便利，装不上不能连累界面（0.63.0 的约定没变）
          process.stderr.write(`预置知识包没装上：${error?.message ?? error}\n`);
        }
      }, 1500);
      if (typeof timer.unref === 'function') timer.unref();
    };
    void Promise.resolve(afterWarm).catch(() => 0).then(start, start);
  }

  /**
   * 启动预热（1.1.21）：PowerShell 后端冷启动实测 7 235 ms、提示层现场 Add-Type 1 632 ms，
   * 这笔钱以前全压在**开窗后的第一个桌面动作**上（插件侧 0.90.0 起就是注册完工具就后台 warm）。
   * 这里补上同一笔：页面首帧之后延迟 1.5 s 起一次，人真正动手时第一个动作不再等它。
   *
   * 只在**真开窗口给人用**（`warm`，默认跟随 `open`）时预热：`--no-open` 是调试 / 被别的程序调，
   * 不该在别人的进程里悄悄养一个全局键盘钩子（提示层）。失败不抛（预热只是省时间，不能连累界面）；
   * `agent.json` 里 `warmStart:false` 可关。
   */
  /** 预热定时器（关服务时要清掉：别在退出路上再养一个没人用的 PowerShell）。 */
  let warmTimer = null;

  function warmEngineLater() {
    warmTimer = setTimeout(() => {
      warmTimer = null;
      try {
        if (defaultSettings(readConfig()).warmStart === false) return;
        const engine = testEngine ?? getEngine(recState, runSettings());
        Promise.resolve(engine.warm?.()).catch(() => {});
      } catch {
        /* 预热失败不影响任何行为：下一个动作用时自己会起 */
      }
    }, 1500);
    if (typeof warmTimer.unref === 'function') warmTimer.unref();
  }

  return {
    token,
    async start({ port = 17890, open = true, warm = open, ppt = '', session = '' } = {}) {
      // 免费池的 key 先解进内存（0.84.5）：DPAPI 第一次解密要起一个 PowerShell（本机约 1.9 秒），
      // 趁开窗口这段异步解好 —— 用户点开模型菜单/设置页就不用等（以前是 11.6 秒）。
      const keyWarm = warmKeys();
      // 2.0.3：老会话（2.0.3 之前跑过的）没有「固定用哪套模型」那一行 —— 开服务时按**当时的默认**补一行。
      // 补完它们就不再跟着全局换模型走了（用户口径：「之前会话的模型不应该跟着我切换而改变」）。
      // 已经有固定项的会话一个字节都不动；这一步失败（盘只读之类）也不影响开窗。
      try {
        backfillSessionModels();
      } catch { /* 补不上就按老口径：没有固定项 = 用当前默认 */ }
      try {
        await listen(port);
      } catch (error) {
        if (error?.code !== 'EADDRINUSE') throw error;
        await listen(0); // 端口被占：换一个随机的，别让用户去看「端口冲突」
      }
      const actual = server.address().port;
      // 2.9.8：`--ppt` 带过来的项目直接塞进地址，页面起来就把 PPT 页选区摊开在这个项目上（人不用点任何东西）。
      const pptQuery = ppt ? `&ppt=${encodeURIComponent(ppt)}` : '';
      // 2.27.0：管理员重启后把原会话带回来。只给会话 id 留一个白名单参数，token 与 ppt 都保持原样。
      const safeSession = sanitizeSessionId(session);
      const sessionQuery = safeSession ? `&session=${encodeURIComponent(safeSession)}` : '';
      const url = `http://127.0.0.1:${actual}/?t=${token}${pptQuery}${sessionQuery}`;
      if (open) openBrowser(url);
      // 预置排在「窗口 + 第一条配置」之后（0.85.1），别抢首帧
      seedPresetsLater(keyWarm);
      // 远程配置快照：启动先读盘上那份，旧了再后台刷（B5）—— 也排在首帧之后
      refreshUpdateLater();
      // 远程知识源登录态：后台从系统凭据存储恢复，不抢首帧；状态接口自己会等这一次恢复。
      void kbRemote().restore().catch(() => {});
      // 同一条队尾再养后端（1.1.21）：开窗后第一个桌面动作不再付 7.2 s 冷启动
      if (warm) warmEngineLater();
      return { url, port: actual };
    },
    async close() {
      // 关服务 = 界面跟着没了：按「页面连接断了」记（0.81.2），别写成「人点了停止」。
      if (warmTimer) { clearTimeout(warmTimer); warmTimer = null; } // 预热还没起就关了：别再养后端
      if (active) active.abort.abort(STOP_CLIENT);
      pending.clear(); // 挂起的确认随服务一起作废：重启后不许拿旧 id 放行
      // 录制中途关服务：先叫停采样，再把录制用的引擎收掉（否则会留下一个没人管的 powershell）
      if (recorder.status === 'recording') {
        recorder.stopRequested = true;
        try { await Promise.race([recorder.task, new Promise((resolve) => setTimeout(resolve, 3000))]); } catch { /* */ }
      }
      try { await releaseAll(recState); } catch { /* 引擎可能压根没起 */ }
      // 票 11：清掉目录 TTL 定时器，避免关掉的测试 / 界面服务还在后台跑。
      try { kbRemoteInstance?.dispose?.(); } catch { /* */ }
      await new Promise((resolve) => server.close(resolve));
    },
    setElevation(controller) {
      elevation = controller ?? null;
    },
    probeTargetPrivilege,
    noteElevationRequest(target, source = '') {
      try {
        return elevation?.noteRequest?.(target, source) ?? null;
      } catch {
        return null;
      }
    },
  };
}
