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
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';

import { PROFILES_MAX, abilityFor, abilityKey, defaultEffortFor, effortChoicesFor, maskKey, missingConfig,
  normalizeEffort, normalizeModelAbility, normalizeModelEfforts, normalizeProfiles, normalizeWebChannel,
  readConfig, resolveEffortForModel, saveConfig } from '../agent/config.mjs';
import { confirmPlanOnDisk, readGateFile } from '../agent/gate.mjs';
import { runAgent } from '../agent/loop.mjs';
import { chatCompletion } from '../agent/provider.mjs';
import { sinkArchivedSession } from '../agent/sink.mjs';
import { createToolRunner, toolSafetyPolicy } from '../agent/tools.mjs';
import { cooldownLeft, fetchSnapshot, readSnapshot, updateStatus } from '../agent/update.mjs';
import { balanceFor, quoteNow } from '../agent/usage.mjs';
import { isImagePath } from '../agent/vision.mjs';
import { VOICE_MAX_BYTES, transcribeAudio } from '../agent/voice.mjs';
import { canWarm } from '../agent/warm.mjs';
import { desktopLeaseStatus, revokeDesktopLease } from '../core/desktop-lease.mjs';
import { sanitizeSessionId } from '../core/elevation-restart.mjs';
import { getEngine, releaseAll } from '../core/exec.mjs';
import { commitAll, filePatch, repoStatus, restorePath } from '../core/git-info.mjs';
import { installRoot } from '../core/paths.mjs';
import { normalizePermissionMode } from '../core/permission-modes.mjs';
import { describeSleep, readSleepState, setNoSleep } from '../core/power.mjs';
import { defaultSettings } from '../core/settings.mjs';
import { STOP_CLIENT, STOP_USER, stopByOf } from '../core/stop-reason.mjs';
import { AUTO_MODEL, poolModels, poolPinned } from '../free/pool.mjs';
import { awaitWarm, freeView, moveSource, resolveKey, setPoolEnabled, setPoolModel, setSourceEnabled,
  setSourceKey, setSourcePicked, setSourceReasoning, warmKeys } from '../free/store.mjs';
import { addAccount, moveAccount, probeAccount, recordAccountSuccess, recordCheckin, removeAccount,
  resolveAccountCredential, setAccountEnabled, setAccountModel, setAccountPicked, setWorkbuddyEnabled, wbView } from '../free/workbuddy/accounts.mjs';
import { checkinStatus, claimCheckin, fetchCatalog, pollAccount, pollToken, startLogin } from '../free/workbuddy/client.mjs';
import { WB_REGION_IDS, productOf } from '../free/workbuddy/products.mjs';
import { resetLocalMasterKey } from '../kb/kbcrypt.mjs';
import { KbError, importPackage, inboxDir, listInbox, listInstalled, removeInstalled, withInstalledVersions } from '../kb/pack.mjs';
import { createKbRemoteSession, createProtectedCredentialStore } from '../kb/remote-session.mjs';
import { installedCode, licenseStatus, machineId, saveLicenseCode, stateDir } from '../license/license.mjs';
import { listPresets, readServers } from '../mcp/servers.mjs';
import { autoTriggers, defaultSceneName, listScenes, parseTriggers, saveScene, sceneNameOk, scenesDir,
  setSceneEnabled, setScenePinned, setSceneStatus, summarizeSceneLocks } from '../scenes.mjs';
import { describeNonGuiWork, draftFromEvents, validateRoutine } from '../skill/routine.mjs';
import { addSchedule, parseCadence, pauseSchedule, removeSchedule, resumeSchedule, scheduleSnapshot,
  startScheduleNow, updateSchedule } from '../skill/schedule.mjs';
import { readAllSkills, skillMenuRows, userSkillsDir } from '../skills.mjs';
import { buildSupportBundle, revealFile } from '../support.mjs';
import INDEX_HTML from '../web/index.html.mjs';
import { MARKED_B64, MARKED_SHA256, MARKED_VERSION } from '../web/vendor/marked-src.mjs';
import { MAX_ATTACH_BYTES, acceptAttachments, attachmentBrief, attachmentsFromClipboard, publicAttachment,
  readClipboardText, saveBuffer } from './attachments.mjs';
import { buildChatHistory } from './history.mjs';
import { applyEvent, readResume, resumeNote, writeResume } from './resume.mjs';
import { appendEvent, deleteSession, gateFileOf, listSessions, loadSession, newSessionId,
  readSessionSettings, setArchived } from './sessions.mjs';

import { handleAttachFile, handleLocalOpen } from './ui/attach.mjs';
import { createBrowserPage } from './ui/browser-page.mjs';
import { createConfigView } from './ui/config-view.mjs';
import { handleErp } from './ui/erp.mjs';
import { KB_UPLOAD_MAX, json, readBody, readBodyBuffer, readJson, safeZipName, uniqueInboxPath } from './ui/http.mjs';
import { handleMcp, publicServer } from './ui/mcp.mjs';
import { handlePptPick, handlePptProject, handlePptShot } from './ui/ppt.mjs';
import { actionOf, fetchModelIds } from './ui/providers.mjs';
import { listRecipes } from './ui/recipes.mjs';
import { applyPermission, backfillSessionModels, configForSession, pinPermissionIfNew, pinSessionIfNew,
  reviewerForSession, sessionPermissionOf, sessionPin } from './ui/session-config.mjs';
import { handleShot } from './ui/shot.mjs';
import { createTeach } from './ui/teach.mjs';
import { createViews } from './ui/views.mjs';
import { createWarmCache } from './ui/warm.mjs';
export { PRESETS } from './ui/providers.mjs';

/* 0.48.0 起这一页不再分「开发侧 / 客户机」两版：知识包的生产（采集 / 草稿 / 打包）整块搬出到
   `10、知识工坊`（完整工作台，交部署方管理员），见行这边只剩「装 / 撤知识包」。所以页面只有一份，也没有要抠的块。 */
const PAGE_HTML = INDEX_HTML;

/** 解一次就用（0.93.1）：39 KB 的 marked 源码，别每个请求都 atob 一遍。 */
const MARKED_JS = Buffer.from(MARKED_B64, 'base64');

/** 用默认浏览器打开（rundll32 不经过 cmd，URL 里的 `&`、空格都不用转义）。 */
function openBrowser(url) {
  try {
    spawn('rundll32', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', detached: true }).unref();
  } catch {
    /* 打不开浏览器不是致命错误：URL 已经打印在控制台 */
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

  const { forgetWarm, rememberWarm, warmSeedFor } = createWarmCache();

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
    const body = await readJson(req, res, { error: '请求不是合法 JSON' });
    if (body === undefined) return;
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
    // 插话回执走这条流回给界面：`steer` 由 loop 在真把它塞进上下文时发。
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
    const body = await readJson(req, res, { error: '请求不是合法 JSON' });
    if (body === undefined) return;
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
    const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
    if (body === undefined) return;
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
    const body = await readJson(req, res, { error: '请求不是合法 JSON' });
    if (body === undefined) return;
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

  const { recState, recorder, recorderState, handleTeachStart, handleTeachStop, handleTeachSave } = createTeach({ testEngine });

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

  async function handleSkillDraft(req, res) {
    const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
    if (body === undefined) return;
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
    const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
    if (body === undefined) return;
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
  }

  const { updateView, panelView, refreshUpdateLater } = createViews({ version, liveLicense });

  const { configView, versionDriftView, runSettings, deskLockedNow, newProfileId, defaultProfileName, switchSessionModel } = createConfigView({ version, updateView });

  const { handleBrowserPage } = createBrowserPage({ runSettings });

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
        const body = await readJson(req, res, { ok: false, error: '请求体不是合法 JSON' });
        if (body === undefined) return;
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
        const body = await readJson(req, res, { ok: false, error: '请求体不是合法 JSON' });
        if (body === undefined) return;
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
        const body = await readJson(req, res, { ok: false, error: '请求体不是合法 JSON' });
        if (body === undefined) return;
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

      // 启用 / 停用（0.49.1）：停用的场景不进系统提示（摘要也不列、触发词也不命中），
      // 但文件一个不删 —— 想回来点一下就回来。
      if (path === '/api/scenes/toggle' && req.method === 'POST') {
        const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
        if (body === undefined) return;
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
        const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
        if (body === undefined) return;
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
        const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
        if (body === undefined) return;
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
          const body = await readJson(req, res, { ok: false, error: { code: 'KB_BAD_REQUEST', message: '请求不是合法 JSON' } });
          if (body === undefined) return;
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
        const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
        if (body === undefined) return;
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
        const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
        if (body === undefined) return;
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
        const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
        if (body === undefined) return;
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
        const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
        if (body === undefined) return;
        return handleMcp(res, action, body);
      }

      if (path === '/api/erp' && req.method === 'GET') return handleErp(res, 'list', {});

      if (path.startsWith('/api/erp/') && req.method === 'POST') {
        const action = path.slice('/api/erp/'.length);
        const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
        if (body === undefined) return;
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
      // 设置页从 `/api/config` 读盘上那份快照（打开设置页不该出网）；POST /api/update/check 才真去拉一次，且 60 秒内连点不重复发请求。
      // 运行状态面板（B6）：一次读完六块，纯只读，不许在这里加动手能力。
      if (path === '/api/panel' && req.method === 'GET') {
        return json(res, 200, panelView());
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

      // 消息里的附件（0.80.1）：气泡里的缩略图取图 / 点一下用系统程序打开。
      if (path === '/api/attach/file' && req.method === 'GET') return handleAttachFile(req, res, url);
      if (path === '/api/attach/open' && req.method === 'POST') return handleLocalOpen(req, res, 'attach');

      // 正文里的本机路径（2026-11-24）：点路径 = 默认程序打开，点「位置」= 资源管理器里选中。
      // 与 /api/attach/open 的分工见 handleLocalOpen 的注释：那条走附件目录，这条走模型给的任意本机路径。
      if (path === '/api/file/open' && req.method === 'POST') return handleLocalOpen(req, res, 'open');
      if (path === '/api/file/reveal' && req.method === 'POST') return handleLocalOpen(req, res, 'reveal');

      if (path === '/api/chat' && req.method === 'POST') return handleChat(req, res);

      // 截图证据缩略（0.29.0 · F）：界面只拿得到路径，图得从这里取。
      // 只放行「本机截图目录里的图片」——这是一个把本地文件读给小页面的口子，边界必须窄。
      if (path === '/api/shot' && req.method === 'GET') return handleShot(req, res, url);

      // 浏览器页引用 / 画圈批注（2026-12-07 · P1）：输入框 `@` 与批注弹窗走这两条。
      // 读当前页 / 提交批注 / 擦批注 → JSON（annotate / clear 只剩执行核与技能 web-annotate 用）。
      if (path === '/api/browser/page' && req.method === 'POST') return handleBrowserPage(req, res);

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
