/**
 * agent 主循环 —— 模型想一步、见行做一步、把回执喂回去，直到模型给出最终答复。
 *
 *   messages → LLM → 有 tool_calls 就逐个执行（GUI 不能并行，**串行**）→ 回执进 messages → 再来
 *
 * 三条不写在别处、只在这里的规矩：
 *   1. **跑满步数就停**，如实说没做完（不要偷偷续命）；
 *   2. 工具失败也照常喂回给模型（让它换方式），但不中断循环 —— 中断会让它永远学不会「失败了怎么办」；
 *   3. Ctrl+C / Esc 取消时，`finally` 里一定 `dispose` 引擎连接，不留孤儿进程。
 *
 * 0.22.0 起多一个 `onEvent`：图形界面要结构化事件（哪一步、调了什么、成没成），
 * 不该去解析 log 文本 —— log 是给终端看的。
 * 0.22.1 起模型答复走流式：每片字发一次 `{type:'delta'}`，`answer`/`assistant` 仍是最终全文（以它为准）。
 * 0.38.0 起系统提示末尾可以挂「场景技能」；0.63.2 起清单只在「手上有什么技能」那一段（`src\agent\context.mjs`），`src\scenes.mjs` 的 buildGuide 只贴命中触发词的那份正文。
 * 没有场景的机器上，这里拼出来的提示和以前逐字一样。
 *
 * 0.56.0 起**图片真的进模型**（`src\agent\vision.mjs`）：
 *   · 用户附件里的图片 → 用户那条消息的内容数组（`[{type:'text'}, {type:'image_url'}]`）；
 *   · `see shot` / `peek` / `watch` 抓的屏幕截图 → 回执之后补一条带图的用户消息（工具消息只能是文字）；
 *   · 端点不收图片（400 提到 image / vision）→ **去掉图片按纯文字重发一次**，并当场说清，
 *     不能让人以为「图已经给它看了」。
 *
 * 0.56.0 起能**插话**：每步开头先问一次 `takeInbox()` —— 人在这轮里补说的话当一条 `user` 消息接进
 * 上下文（模型下一步就按新说法来），并发一条 `steer` 事件让界面说清「你的话进去了」。
 * 0.83.0 起插话也能带附件：`takeInbox()` 交回的每条可以带 `images`（图片绝对路径 → 走图片块）与
 * `modelText`（服务端拼好附件清单的那份正文）；没带这两样的照旧只接文字，老行为一字不变。
 */
import { abilityFor, abilityKey, clampInt, effortForRound, effortWireFor, EFFORT_LABEL, normalizeWallClock, saveConfig } from './config.mjs';
import { chatCompletion } from './provider.mjs';
import { pairingSummary, repairToolPairing } from './pairing.mjs';
import { correctionNote, findFabricatedQuote, rewriteNudge } from './claim-guard.mjs';
import { SYSTEM_PROMPT } from './prompt.mjs';
import {
  MAX_IMAGES_PER_CALL,
  applyImageBudget,
  buildImageParts,
  hasImageParts,
  imageBudget,
  imageSummary,
  looksLikeVisionRejection,
  stripImageParts,
} from './vision.mjs';
import { TOOL_DEFS, createToolRunner, oneLine } from './tools.mjs';
import { describeGate, liftFromAnswer, selectToolDefs } from './tool-tiers.mjs';
import { addTurn, costOf, emptyTotals, normalizeUsage, quoteNow } from './usage.mjs';
import { compactOnce, summarizeWithModel } from './compact.mjs';
import { planRequiresSave, isSaveAction, saveActionInMessages, saveCheckpointDue, saveCheckpointText, saveFinishDue, saveFinishText, saveReadbackDue, saveReadbackText, isGridWrite, gridFailureCode, isGridPendingFailure, gridFailuresInMessages, gridBlockText, gridBlockStuckText, SAVE_BLOCK_STUCK_LIMIT } from './save-closure.mjs';
import { composeSystemPrompt } from '../scenes.mjs';
import { stateDir } from '../license/license.mjs';
import { stopClause } from '../core/stop-reason.mjs';
import { stripAnsi } from '../core/shell.mjs';

/**
 * @param {{task:string, config:object, maxSteps?:number, log?:(text:string)=>void,
 *          onEvent?:(event:object)=>void, signal?:AbortSignal, runner?:object,
 *          history?:Array<{role:string,content:string}>,
 *          messages?:Array<object>, takeInbox?:()=>Array<{text:string, modelText?:string, images?:string[]}>}} opts
 *   `messages`：续跑用（0.24.0 问人链路）。人点了「允许」之后，服务端把上一轮的消息数组原样传回来，
 *   再补一条 `role:'tool'` 的回执接着跑 —— 这样模型看得见自己上一轮想干什么，不用重新描述任务。
 *   传了这个就**不再**塞 system + user（原数组里已经有）。
 *   `systemPrompt`：显式指定系统提示（0.38.0）。不传就 `SYSTEM_PROMPT` + 场景段；
 *   `messages` 有值时忽略它（续跑要沿用上一轮那份提示）。
 *   `images`：随这条消息一起给模型看的图片（绝对路径，0.56.0）。拿不到的记进 note，不静默丢。
 *   `takeInbox`：插话（0.56.0）。每步开头调一次，返回这一轮里人又补的话；有的话就按顺序当
 *   `user` 消息接进上下文，并各发一条 `steer` 事件。不传 = 老行为，逐字不变。
 * @returns {Promise<{ok:boolean, answer:string, steps:number, messages:Array, toolCalls:number,
 *          pendingApproval?:{name:string, args:object, callId:string, approval:object, toolCallId:string},
 *          vision?:{images:number, blocked:boolean}}>}
 *   `pendingApproval` 有值 = 这一轮**停在等人点头**，消息数组末尾是 assistant 的 tool_calls（还没有 tool 回执）。
 */
export async function runAgent({
  task,
  config,
  maxSteps,
  log = (text) => process.stdout.write(`${text}\n`),
  onEvent = () => {},
  signal,
  runner,
  messages: seedMessages,
  systemPrompt,
  // 会话历史（0.85.8）：这一轮之前说过的话 / 做过的动作，接在系统提示后面。
  // 只放 `{role,content}` 的 user / assistant 纯文本（`server\history.mjs` 拼好交进来）——
  // 不还原 tool_calls：那要连 id 一起还原，撞上端点的严格校验就整轮 400。
  history = [],
  // 断点（2026-12-14 · A2）：上一轮没干净收尾时，服务端把「上一轮要办什么、走到哪、卡在哪」拼成这段，
  // 当作一条 `user` 消息放在这一轮任务**前面**。它是**提示**不是新要求 —— 开头就写明了，免得模型把它当指令。
  resumeText = '',
  teach = false,
  images = [],
  // 0.96.0 缓存复用：`messages` 是**上一轮原样接上来的 live 上下文**（不是 history 回放）。
  // 续跑（审批 / 接手 / 插话）不带新图；只有「新的用户轮次」才把这条消息的图补进去。
  warm = false,
  // 插话（0.56.0）：每步开头问一次「人在这轮里又说了什么」。返回的那几条会按说的顺序
  // 当 `user` 消息接进上下文 —— 模型下一步就按新说法来，不用先按停止再重发一遍。
  takeInbox,
}) {
  // 预算口径（0.86.0 · B5）：`maxSteps` 数的是**工具动作**（点一下、打一次字、跑一条命令各算一步），
  // 不再把「模型想了一轮 / 复述一遍计划 / 读回执」算进去。
  // 以前两者混在一起：模型每多想一次就少一次动手机会，跑到 40 步时实际可能只做了十几次动作，
  // 于是同一件事见行要 121 次调用、DSH 只用 59 次（2026-11-20 同题对比）。
  // 模型轮次单给一个上限（动作数 + 12）：计划与复述不占动作预算，但也不能无限问下去。
  // 0.93.0：硬上限 200 → 400（实测一单 234 个动作，200 会断在"刚按保存"）；0.96.1 起不再设上限，
  // 只保下限 1；默认 40 → 1.1.16 起 200（一单做到底的实测量级就在 200 上下，40 常常断在收尾）。
  // 1.1.36：**0 = 不设上限**（用户 2026-11-26）—— 不再夹回 200，只留墙钟兜底。
  // 跑太久还有墙钟预算（wallClockMs）兜底。
  const rawBudget = maxSteps ?? config?.maxSteps;
  const budget = Number(rawBudget) === 0 ? Number.MAX_SAFE_INTEGER : clampInt(rawBudget, 1, Number.MAX_SAFE_INTEGER, 200);
  const roundBudget = budget + 12;
  // 「只有计划、没有动作」的续命次数（B4）：最多两次，第三次照旧按答复收工 —— 不能把它变成死循环。
  const PLAN_NUDGE_LIMIT = 2;
  let planNudges = 0;
  // 「把用户没说过的话当成他说的」推回去重写的次数（2026-11-24）：只推一次。
  // 再犯就照答，但在答复末尾补一句自检 —— 不能让人以为自己说过那句话。
  let quoteNudges = 0;
  // 收口对账（2026-11-25 · P3）：有计划、真动过手时把答复推回去一次，要它按验收给证据。
  let evidenceNudges = 0;
  // 保存收口（2026-12-22 · 金蝶 P0）：计划要求保存、预算只剩最后 25% 还没出现过保存动作时催一次。
  let saveActionSeen = saveActionInMessages(seedMessages);
  let saveCheckpointSent = false;
  let saveFinishSent = false;
  // 保存后即时读回（2026-12-25 · r25 run3）：保存动作真正执行后只插一次，成功后从标题栏/控件二次读回新单号。
  let saveReadbackSent = false;
  // 预算收尾（r13 · 2026-12-23）：与保存无关的活（只读查单、下推）在最后 3 个动作时也提醒收尾，只一次。
  let budgetClosingSent = false;
  // 2026-12-23 · grid 保存硬闸（金蝶 r11）：`act grid` 写某列失败、还没用 grid 重写成功之前，保存动作不执行。
  // 续跑时从已有消息里复原欠账；本轮的成败在后面逐条记账。
  const gridPending = gridFailuresInMessages(seedMessages);
  // 2026-12-25（r21）：同一批欠账连续被拦、一次都没清账 → 停下交人，别再拖到预算耗尽。
  let gridBlockStreak = 0;
  // 推理分级（0.86.0 · C2）：上一轮动作是不是全成功 —— 全成功才把这一轮当「机械步」降档。
  // null = 还没验证过（第一轮、或人刚插话）：当规划轮处理，用设定档。
  let lastRoundOk = null;
  // 护栏（0.86.0 · C6）：整轮墙钟预算 + 「连着几步屏幕没变化就停」。
  // 为什么要墙钟：2026-11-20 同题对比里见行有一轮空转了 13 分钟（动作预算 40 步还没到，人已经等不下去了）。
  // 1.1.36：默认改 2 小时、**0 = 不限**（无人值守）—— 0 时这里直接跳过护栏，单条命令也不再拿它夹。
  // 为什么数「没变化」：模型看不见自己在原地打转 —— 每步都「成功」，屏幕一动没动。
  const wallClockMs = normalizeWallClock(config?.wallClockMs);
  const startedAt = Date.now();
  const STUCK_LIMIT = 2;
  let unchangedStreak = 0;
  // 桌面被别人占着（`BUSY_QUEUED`）连着几步：这不是「动作失败」（一步都没动，不进失败计数），
  // 但也绝不能靠重试解决。2026-11-20 13:21 复跑实测：另一份 `gate.mjs run` 握着桌面租约
  // （它用 idleMs:0，人动屏幕也不让），20 步里有 5 步全撞在 BUSY_QUEUED 上空转，A/B 直接白跑。
  const BUSY_LIMIT = 3;
  let busyStreak = 0;
  // 同一个动作连着两次、回执一字不差 —— 这才是「真的卡住了」，比单看屏幕更硬。
  let prevCallSig = '';
  let prevReceiptSig = '';
  // 换路提醒（S3，2026-11-27）：11-27 那轮连着 56 次 `bos_ide` 点像素，**每次参数都不一样**，
  // 所以上面三条「卡住」护栏一条都不会触发（C6 只认逐字相同的动作、屏幕没变、桌面被占）。
  // 加一条按工具的连续计数：同一工具连着做满 20 轮就插一句提醒 —— **只提醒，不终止**（终止由人决定）。
  // 按「轮」不按「次」：一轮并行派几个工具是正常打法；混着用不同工具本身就等于在换路，不该算连续。
  const SAME_TOOL_LIMIT = 20;
  let sameToolName = '';
  let sameToolStreak = 0;
  let sameToolWarned = 0; // 同一条连续里最多提醒 3 次（第 20 / 40 / 60 轮），再多就是噪音
  // 端点不认 `reasoning_effort`（本地 Ollama / 部分网关）时它会被丢掉重试；丢掉之后**这一轮不再发**，
  // 免得每次请求都先 400 一次。按 baseUrl 记住，换地址就重新试。
  const effortRejected = new Set();
  const own = !runner;
  const tools = runner ?? createToolRunner();
  // MCP / ERP 工具面（0.23.0 · D）：在第一次调模型之前连上，失败不阻塞（没有 ERP 也能干活）。
  if (typeof tools.prepare === 'function') {
    try {
      const prepared = await tools.prepare();
      if (prepared?.tools) log(`  · 已接上 ERP/MCP 工具 ${prepared.tools} 个`);
      for (const item of prepared?.summaries ?? []) {
        if (!item.ok && item.error) log(`  ! MCP「${item.name}」没连上：${item.error}`);
      }
    } catch (error) {
      log(`  ! MCP 准备失败（继续，只是没有 ERP 工具）：${error?.message ?? error}`);
    }
  }
  /* ---------------------------------------------------------------- 工具闸门（5.2，2026-11-30）
     以前每步都发 13 个全量 schema（19 557 字符 ≈ 7.8k token/步），单步小活用不到 schedule / 搜索 / 脚本。
     现在默认只发 see / act / browser / file / shell + ask / plan，任务文本里出现「按技能 / 算数 / 多步 / 每天 / 链接」
     再加对应档。判据、三档与回滚见 `tool-tiers.mjs`；`SEEACT_TOOLS=full` 强制全量。
     判据文本 = 上一轮最后几句旧话 + 本轮任务；续跑（审批 / 接手）时从 seedMessages 尾巴补几段，
     免得「上一步还在跑脚本、续跑就只剩桌面四件」。 */
  const allToolDefs = tools.defs ?? TOOL_DEFS;
  const gateSeed = [];
  if (Array.isArray(history)) {
    for (let i = history.length - 1; i >= 0 && gateSeed.length < 2; i -= 1) {
      if (history[i]?.role === 'user' && String(history[i]?.content ?? '').trim()) gateSeed.unshift(String(history[i].content));
    }
  }
  if (Array.isArray(seedMessages)) {
    for (let i = seedMessages.length - 1; i >= 0 && gateSeed.length < 6; i -= 1) {
      const role = seedMessages[i]?.role;
      if ((role === 'user' || role === 'assistant') && String(seedMessages[i]?.content ?? '').trim()) gateSeed.unshift(String(seedMessages[i].content));
    }
  }
  gateSeed.push(String(task ?? ''));
  let gateText = gateSeed.filter(Boolean).join('\n').slice(-8000);
  let gateState = selectToolDefs(allToolDefs, gateText, { config });
  let toolDefs = gateState.defs;
  if (gateState.removed > 0) log(`  · 工具闸门 ${describeGate(gateState)}（要全量：SEEACT_TOOLS=full 或说「开全档」）`);
  // 「模型说缺能力 → 补开一档 → 推它一步」只做一次：第二次再喊缺就是它真做不了，照答复收工。
  let liftNudges = 0;
  // 0.64.0 费用：本轮累计的 token / 预计费用。每次调模型后发一条 `usage` 事件，
  // 界面按事件累进会话账本；这里只做「这一次调用花了多少」的即时口径。
  const usageTotals = emptyTotals();
  const resumed = Array.isArray(seedMessages) && seedMessages.length > 0;
  // 历史只在新的一轮接进去；续跑（审批 / 接手）那份 messages 里早就带着它了。
  const past = !resumed && Array.isArray(history) ? history.filter((item) => item && (item.role === 'user' || item.role === 'assistant') && String(item.content ?? '').trim()) : [];
  // 票 11：新的一轮、且要现拼系统提示时，取一次远程目录 + 自动命中（整体 2 秒预算，失败只降级提示）。
  // 没有远程知识源时 prepareKnowledge 返回空，下面 composeSystemPrompt 的输出逐字不变。
  let knowledge = null;
  if (!resumed && !systemPrompt && typeof tools.prepareKnowledge === 'function') {
    try {
      knowledge = await tools.prepareKnowledge(String(task ?? ''), { signal });
    } catch {
      knowledge = null;
    }
  }
  const messages = resumed
    ? seedMessages
    : [
        // 教学模式（0.40.0）：只有「人带着教一遍」的那一轮才追加一步一停的口径（按轮注入，写进固定正文会拖慢日常）。
        // 0.63.0：config 也传下去 —— AGENTS.md / 技能目录两段受 `agents` 与 `agentsBudget` 控。
        { role: 'system', content: systemPrompt || composeSystemPrompt(SYSTEM_PROMPT, String(task ?? ''), { teach, config, knowledge }) },
        ...past.map((item) => ({ role: item.role, content: String(item.content) })),
        // 断点先说话（A2）：接得上一轮的手，再听这一轮要什么。
        ...(String(resumeText ?? '').trim() ? [{ role: 'user', content: String(resumeText) }] : []),
        { role: 'user', content: String(task) },
      ];
  let toolCalls = 0;
  // 看图（0.56.0）：`SEEACT_VISION=0` 是真关；默认跟模型能力无关 —— 端点不收就按下面的回退降级。
  const visionOn = config?.vision !== false && process.env.SEEACT_VISION !== '0';
  // 一次请求的图片预算（0.86.0，照 DSH）：张数给大（默认 600），真正生效的是字节高水位（默认 20 MB）。
  // 超了就省略**最老的**、留最新的；`visionImages` 只用来报「这次请求里还剩几张」。
  const visionConfig = imageBudget(config);
  let visionImages = 0;
  let visionBlocked = false;
  // 上下文压缩（0.96.x）：上一次请求真实报的 prompt_tokens（比估算准，用它当「已经用了多少」），
  // 以及这一轮压了几次（事件里带 run，界面能按次折叠）。
  let lastPromptTokens = 0;
  let compactRuns = 0;

  const emit = (event) => {
    try {
      onEvent(event);
    } catch {
      /* 界面回调炸了不能拖垮 agent（它可能只是浏览器关了） */
    }
  };

  /**
   * 「停止」的收尾（0.50.2）：人按了停止 / Ctrl+C，这一轮就**到此为止**，不是跑完。
   *
   * 三条规矩（和跑满步数那条一样，别偷偷续命）：
   *   · 只发一次 `done` 且带 `stopped:true` —— 界面据此说「已停止」而不是「没做完」；
   *   · 不再进下一步、不再把刚被打断的回执喂回模型（否则它会接着「换个姿势再试一次」）；
   *   · 返回值里带 `stopped`，服务端/CLI 据此落盘一条 `stopped`、不把它当报错。
   * 0.81.2：收尾那句话里的「为什么停的」按 AbortSignal 的 reason 说（人按的 / 页面连接断了），
   * 别再一律说成「你点了「停止」」—— 见 `core\stop-reason.mjs`。
   */
  const stopAnswer = () => `已停止（${stopClause(signal?.reason)}，这一轮不再往下做）`;
  const finishStopped = (step) => {
    const answer = stopAnswer();
    emit({ type: 'done', ok: false, stopped: true, steps: step, toolCalls, answer });
    return { ok: false, stopped: true, answer, steps: step, messages, toolCalls };
  };

  try {
    // 第一条用户消息：有图就把文字改成内容数组（0.56.0）。**只在新的一轮**这么做 ——
    // 续跑那份 messages 里图片早就附过了，再塞一遍等于同一张图付两次钱。
    // 0.96.0：warm 也是“新一轮”，但 messages 是上一轮的 live 上下文；只给最后这条新 user 补图。
    const askImages = visionOn && (!resumed || warm) ? (Array.isArray(images) ? images : []) : [];
    if (askImages.length) {
      // 缩好的图落在状态目录（`<状态目录>\shots\vision`），不放临时目录 —— 那是人能去翻的地方。
      // 0.86.0：附件不再按「一轮 4 张」截断 —— 按请求预算的张数上限收，超预算的由下面的省略逻辑处理。
      const built = await buildImageParts(askImages, { limit: visionConfig.maxImages, statePath: stateDir() });
      const last = messages[messages.length - 1];
      if (built.parts.length && last?.role === 'user') {
        const head = String(last.content ?? '');
        const misses = built.skipped.length ? `\n\n（有几张没随上去：${built.skipped.map((item) => item.reason).join('；')}）` : '';
        messages[messages.length - 1] = {
          role: 'user',
          content: [
            { type: 'text', text: `${head}\n\n（随这条消息一起发来${imageSummary(built.used)}，就在下面；直接看，不要等 file read。）${misses}` },
            ...built.parts,
          ],
        };
        visionImages += built.parts.length;
        emit({ type: 'note', kind: 'ok', text: `看图：${imageSummary(built.used)}已随消息交给模型。` });
      }
      if (!built.parts.length && built.skipped.length) {
        emit({ type: 'note', kind: 'error', text: `图片没发出去：${built.skipped[0].reason}` });
      }
      if (built.overflow.length) {
        emit({ type: 'note', kind: 'error', text: `只发了前 ${visionConfig.maxImages} 张图，另有 ${built.overflow.length} 张没发。` });
      }
    }

    /**
     * 记一次模型调用的 token / 费用（0.64.0）。主路径与「预算用尽后只交答复」那一次共用 ——
     * 只在主路径记的话，那次收尾请求的 token 与 usage 事件会漏掉。
     */
    const recordUsage = (rawUsage, atStep) => {
      if (!rawUsage) return;
      const turn = normalizeUsage(rawUsage);
      // 上下文压缩拿真值判线：prompt_tokens 才是「这次请求到底占了多少窗口」。
      if (Number.isFinite(turn.input) && turn.input > 0) lastPromptTokens = turn.input;
      const quote = quoteNow({ baseUrl: config?.baseUrl, model: config?.model });
      const cost = costOf(quote, turn);
      addTurn(usageTotals, turn, cost, quote.currency);
      emit({
        type: 'usage',
        step: atStep,
        turn,
        cost,
        currency: quote.known ? quote.currency : null,
        quote: {
          known: quote.known,
          provider: quote.provider,
          model: quote.model,
          window: quote.window,
          price: quote.price,
        },
      });
    };

    // 预算用尽后「只交答复」那一次的调用口（每轮 loop 定义；出循环后用最后一次的）。
    let finalAnswerAfterBudget = null;

    for (let step = 1; step <= roundBudget; step += 1) {
      // 上一轮动手时就按了停止：连模型都别再问一次。
      if (signal?.aborted) return finishStopped(step - 1);
      // 插话（0.56.0）：先看人有没有补话。有就**按说的顺序**当 user 消息接进去 ——
      // 接在 tool 回执后面是合法的（模型下一步读到的就是「它做完了 → 人又说了一句」）。
      // 发 `steer` 事件：界面据此说「你的话进去了」，不用人去猜它看没看见。
      if (typeof takeInbox === 'function') {
        let injected = [];
        try {
          injected = takeInbox() || [];
        } catch {
          injected = [];
        }
        for (const item of injected) {
          const text = String(item?.text ?? item ?? '').trim();
          if (!text) continue;
          // 插话带附件（0.83.0）：图片走图片块（和第一轮同一个 buildImageParts，缩图/上限/降级都复用），
          // 其余文件靠 `modelText` 里那份附件清单让模型 file read —— 不能只说一句「我带了文件」。
          const pics = visionOn && Array.isArray(item?.images) ? item.images.filter(Boolean) : [];
          const modelText = String(item?.modelText ?? '').trim() || text;
          let content = modelText;
          if (pics.length) {
            const built = await buildImageParts(pics, { limit: visionConfig.maxImages, statePath: stateDir() });
            if (built.parts.length) {
              const misses = built.skipped.length ? `\n\n（有几张没随上去：${built.skipped.map((one) => one.reason).join('；')}）` : '';
              content = [
                { type: 'text', text: `${modelText}\n\n（随这条消息一起发来${imageSummary(built.used)}，就在下面；直接看，不要等 file read。）${misses}` },
                ...built.parts,
              ];
              visionImages += built.parts.length;
              emit({ type: 'note', kind: 'ok', text: `插话带图：${imageSummary(built.used)}已随这条插话交给模型。` });
              if (built.overflow.length) {
                emit({ type: 'note', kind: 'error', text: `插话里只发了前 ${visionConfig.maxImages} 张图，另有 ${built.overflow.length} 张没发。` });
              }
            } else if (built.skipped.length) {
              emit({ type: 'note', kind: 'error', text: `插话里的图片没发出去：${built.skipped[0].reason}` });
            }
          }
          messages.push({ role: 'user', content });
          // 插话也算判据（5.2 闸门）：人在这一轮里补一句「顺便查下官网」，下一步就该有搜索。
          gateText = `${gateText}\n${text}`.slice(-8000);
          // 人插了一句：这一轮的下一轮不是机械步了，按规划轮给足思考（C2）。
          lastRoundOk = null;
          emit({ type: 'steer', step, text, ...(pics.length ? { images: pics.length } : {}) });
        }
      }
      // 墙钟护栏（C6）：先看时间，再问模型 —— 到点就不再花一次请求。0 = 不限，整条跳过。
      if (wallClockMs > 0 && Date.now() - startedAt > wallClockMs) {
        const minutes = Math.round(wallClockMs / 60000);
        const answer = `这一轮已经跑了 ${minutes} 分钟（单次任务最长用时 ${minutes} 分钟）还没做完，先停下来。\n`
          + `已经做了 ${toolCalls} 个动作。要接着做：把任务说小一点重发；无人值守的长活去「设置 → 运行参数 → 单次任务最长用时（分钟）」填 0（= 不限），`
          + `或改 agent.json 的 wallClockMs / 环境变量 SEEACT_WALL_CLOCK_MIN=0。`;
        log(`  ! 用时到上限（${minutes} 分钟）：停下来`);
        emit({ type: 'note', kind: 'error', text: `整轮跑了 ${minutes} 分钟，到「单次任务最长用时」了 —— 先停，不空转。` });
        emit({ type: 'done', ok: false, steps: step - 1, toolCalls, answer });
        return { ok: false, answer, steps: step - 1, messages, toolCalls, wallClock: true, vision: { images: visionImages, blocked: visionBlocked } };
      }
      // 工具闸门（5.2）：只升不降 —— 判据文本可能被截断（slice 8000），但已经给过的工具不再收回，
      // 否则模型刚看到「已打开」、下一步又没了。
      const gated = selectToolDefs(allToolDefs, gateText, { config });
      if (gated.enabled.length > gateState.enabled.length) {
        gateState = gated;
        toolDefs = gated.defs;
        log(`  · 工具闸门升级 ${describeGate(gateState)}`);
        emit({ type: 'note', kind: 'ok', text: `这轮按需要打开了更多工具（${describeGate(gateState)}）。` });
      }
      emit({ type: 'step', step, budget, actions: toolCalls, rounds: step });
      /**
       * 这一轮发给模型的配置（0.86.0 · C2；2026-11-27 按模型能力收口）：
       *   · 先查能力表：端点还没拒过才继续算（拒过的 `source:'rejected'` 不再发，提前省掉 400）；
       *   · `effortForRound` 分级（机械步降档），只降到这个模型真有的档；
       *   · `effortWireFor` 决定发不发、发什么值 —— 关思考（none）= 省掉字段，不支持的模型整家不发；
       *   · 顺手把人要看的「这一轮什么档」写进日志 —— 出问题能对上。
       */
      const requestConfigFor = (round) => {
        const key = abilityKey(config?.baseUrl, config?.model);
        if (config?.modelAbility?.[key]?.source === 'rejected' || effortRejected.has(String(config?.baseUrl ?? ''))) return config;
        const ability = abilityFor(config);
        const effort = effortForRound({ config, step: round, lastRoundOk, ability });
        const wire = effortWireFor(config, { chosen: effort, ability });
        // null = 整家不发：要明确告诉 provider「别发」，不能让它回落到老逻辑（有 reasoningEffort 就带）
        if (wire === null) return config?.effortWire === null ? config : { ...config, effortWire: null };
        if (wire.value && wire.value !== config?.reasoningEffort) {
          log(`  · 这一轮推理等级 ${EFFORT_LABEL[effort] || effort}（设定 ${EFFORT_LABEL[config?.reasoningEffort] || '—'}${lastRoundOk === true ? '，机械步降档' : ''}）`);
        }
        return { ...config, effortWire: wire };
      };
      // 预算用尽后只交答复：工具面收掉（`noTools`），请求里不再带 tools。
      const askModel = async (opts = {}) => {
        // 图片预算（0.86.0，照 DSH）：发之前把**最老**的图换成占位，留在预算内。
        // 这样新截图永远进得来 —— 以前是「满了就丢刚截的」，模型当场看不见画面只能瞎试。
        // 放在 send 前而不在附图时算：一是有个统一的出口（附件 / 插话 / 截图都过这里），
        // 二是续跑接回来的老 messages 也会被重新收一遍。
        if (visionOn) {
          const trimmed = applyImageBudget(messages, visionConfig);
          if (trimmed.removed) {
            visionImages = Math.max(0, visionImages - trimmed.removed);
            log(`  ! 图片预算：省略最老的 ${trimmed.removed} 张，留 ${trimmed.kept} 张`);
            emit({
              type: 'note',
              kind: 'ok',
              text: `请求里的图到预算了：省略了更早的 ${trimmed.removed} 张，留最新的 ${trimmed.kept} 张（原图都在磁盘上，占位里写了路径；要看当时的画面重新 see shot）。`,
            });
          }
        }
        // 发送前自检（0.84.4）：历史里只要有一处「调用了工具却没有回执」，网关会整段拒掉
        // （400 insufficient tool messages）。这里就地补齐 / 丢掉孤儿，**请求永远是合法的**，
        // 并且说清补了什么 —— 别让人对着一条英文 400 发呆。修过之后请求体就是修好的那份，
        // 返回给服务端的 messages 也一并换掉（续跑要接着它）。
        const repaired = repairToolPairing(messages);
        if (repaired.fixed) {
          messages.splice(0, messages.length, ...repaired.messages);
          const summary = pairingSummary(repaired);
          log(`  ! 发送前自检：${summary}`);
          emit({
            type: 'note',
            kind: 'error',
            text: `发送前自检：历史里有工具调用没拿到回执，已${summary}（不补的话这家网关会整段拒收）。`,
          });
        }
        // 上下文压缩（0.96.x · 照 DSH 0.3.0 的「撞窗口之前给个出口」）：
        // 跨轮历史有 `server\history.mjs` 管（只回放最近 12 000 字符），但**同一轮里**的回执没人管 ——
        // 200 步 × 每条几 KB，撞到窗口不是变慢，是整轮 400、活断在半路。压在这里而不是步首：
        // 这是唯一出口（附件 / 插话 / 续跑接回来的 messages 全过它）。
        // 压完就**就地替换** messages —— warm 续跑接着的是这一份，别让下一次请求又回到没压的那版。
        try {
          const done = await compactOnce({
            messages,
            config,
            usageTokens: lastPromptTokens,
            task: String(task ?? ''),
            signal,
            log,
            summarize: summarizeWithModel,
          });
          if (done.compacted) {
            messages.splice(0, messages.length, ...done.messages);
            lastPromptTokens = done.tokensAfter;
            compactRuns += 1;
            log(`  · 上下文压缩：${done.tokensBefore} → ${done.tokensAfter} token（${done.method === 'model' ? '模型摘要' : '确定性摘录'}）`);
            emit({
              type: 'compact',
              run: compactRuns,
              from: done.from,
              to: done.to,
              method: done.method,
              summary: done.summary,
              tokensBefore: done.tokensBefore,
              tokensAfter: done.tokensAfter,
              error: done.error,
            });
          } else if (done.reason && done.reason !== 'under-line') {
            log(`  · 上下文压缩跳过：${done.reason}`);
          }
        } catch (error) {
          // 压缩失败绝不能把这一轮搞崩：照原文发；下次还撞线就再试一遍。
          log(`  ! 上下文压缩失败（继续按原文发）：${oneLine(error?.message ?? error)}`);
        }
        return chatCompletion({
          config: requestConfigFor(step),
          messages,
          tools: opts.noTools ? [] : toolDefs,
          signal,
          // 流式：模型边想边把字推给界面（`{reset:true}` = 端点不吃流式，清掉已有的重来）
          onDelta: (text, meta) => emit({ type: 'delta', step, text, reset: Boolean(meta?.reset) }),
        });
      };
      /**
       * 动作预算用尽后的「只交答复」机会（r13 · 2026-12-23）。
       *
       * 为什么要有（`00、DSH助手\reports\金蝶三任务基线-2026-12-23-r12.md` §10）：r12 有 7/9 次
       * 正好停在 40 个工具调用上 —— 第 41 个调用被拦下后执行层直接回一句「这一轮已经做满 40 个动作」，
       * 模型连一句最终答复都没写，`agentOk` 记 false（r3 已经存成 CGSQ000007 也照样记 false）。
       * 现在预算到顶时把工具面收掉（`tools: []`）再问一次，只要正文；拿到就按「本轮收工」交出去
       * （`ok: true` + `budgetExhausted: true`），拿不到才退回原来那句提示。
       *
       * 口径：只多花一次不带工具的请求，不执行任何动作、不偷偷续预算、不让模型再调工具。
       */
      finalAnswerAfterBudget = async () => {
        const note = `（系统：动作预算 ${budget} 个已经用尽，不能再调用任何工具）现在只做一件事：`
          + '用最终答复写清「做完了什么、结果是什么（单号 / 报错 / 读到的值）、还没做完什么、卡在哪」。'
          + '不要再调工具，也不要重复计划；没读到的就写没读到。';
        const lastMessage = messages[messages.length - 1];
        if (lastMessage?.role === 'user' && typeof lastMessage.content === 'string') {
          lastMessage.content += `\n\n${note}`;
        } else if (lastMessage?.role === 'user' && Array.isArray(lastMessage.content)) {
          lastMessage.content.push({ type: 'text', text: `\n\n${note}` });
        } else {
          messages.push({ role: 'user', content: note });
        }
        try {
          const out = await askModel({ noTools: true });
          recordUsage(out?.usage, step);
          return String(out?.message?.content ?? '').trim();
        } catch (error) {
          log(`  ! 动作预算用尽后要最终答复失败：${oneLine(error?.message ?? error)}`);
          return '';
        }
      };
      let message;
      let usage = null;
      let finishReason = null;
      const takeOut = (out) => {
        message = out?.message;
        usage = out?.usage ?? null;
        finishReason = out?.finishReason ?? null;
        // 免费池兜底（S2，2026-11-27）：池子不通时引擎自己切到直连档，得说一声 ——
        // 否则人只会看到「这次好像快了点」，不知道档位换了、也不知道钱开始花了。
        if (out?.poolFallback) {
          log(`  ! ${out.poolFallback}`);
          emit({
            type: 'note',
            kind: 'ok',
            text: `免费池这次没走通 —— ${out.poolFallback}。已经自动接上，接着做，不用你管；要改回免费池就去「设置 → 免费额度」修那几家。`,
          });
        }
        // 端点不认 `reasoning_effort`（provider 已经丢掉重试成功）：这一轮起别再发，并**落盘**。
        // 2026-11-27：以前只记内存 Set，重启就忘 —— 现在写进能力表 `source:'rejected'`，
        // 换模型/换地址自动失效（键含 baseUrl+model），下次启动也不会先 400 一次。
        if (out?.reasoningDropped) {
          const rejectedKey = abilityKey(config?.baseUrl, config?.model);
          const known = config?.modelAbility?.[rejectedKey];
          const entry = {
            efforts: known && Array.isArray(known.efforts) && known.efforts.length ? known.efforts : ['high'],
            defaultEffort: 'high',
            source: 'rejected',
          };
          effortRejected.add(String(config?.baseUrl ?? ''));
          try {
            const nextAbility = { ...(config?.modelAbility || {}), [rejectedKey]: entry };
            saveConfig({ modelAbility: nextAbility });
            config.modelAbility = nextAbility;
          } catch {
            // 落盘失败不阻塞干活：本进程的 effortRejected 已经兜住了这一轮之后
          }
          log(`  ! 端点不认 reasoning_effort（丢弃「${out.reasoningDropped}」后重试成功）：后续不再发这个字段`);
          emit({
            type: 'note',
            kind: 'ok',
            text: `这个接口不认「推理等级」（${out.reasoningDropped}）：已经自动去掉、照常干活，后面不再发这个字段。`,
          });
        }
      };
      // 指令 epoch（2026-12-19）：这一次模型请求带走的「指令版本」快照。
      // 回复里若有 act flow，flow 只认这个快照；人在这期间插话 → getter 已变 → 整串步骤在第一个检查点停下。
      // 压缩摘要 / 去掉图片重试共用这一份（属于同一次请求）；非 flow 工具不受影响。
      const instructionEpochAtRequest = typeof tools?.instructionEpoch === 'function' ? tools.instructionEpoch() : undefined;
      try {
        takeOut(await askModel());
      } catch (error) {
        // 停止会让在途的模型请求抛「已取消」—— 那是正常收尾，不是「出错了」（别给人看一屏红字）。
        if (signal?.aborted) return finishStopped(step - 1);
        // 端点不收图片（0.56.0）：去掉图按纯文字重发一次，并说清 —— 别让人以为图已经给它看了。
        if (!visionBlocked && hasImageParts(messages) && looksLikeVisionRejection(error)) {
          const dropped = stripImageParts(messages);
          visionBlocked = true;
          log(`  ! 端点不收图片（HTTP ${error?.status ?? '?'}）：去掉 ${dropped} 张，按纯文字继续`);
          emit({
            type: 'note',
            kind: 'error',
            text: `这个模型/网关不收图片（HTTP ${error?.status ?? '?'}）：${dropped} 张图已去掉，按纯文字继续。要它真能看图，换成多模态模型（gpt-4o / qwen-vl-max / glm-4v / gemini 之类）。`,
          });
          takeOut(await askModel());
        } else {
          throw error;
        }
      }
      // 回复被上限切了（0.86.0 · C2）：以前没人知道 —— 模型吐到一半停了，界面只当它「话说完了」。
      if (finishReason === 'length') {
        const cap = Number(config?.maxTokens) > 0 ? `max_tokens=${config.maxTokens}` : '服务商的默认上限';
        // 0.90.1（2026-11-24 现场）：免费池的型号都是「先想再写」，思考（reasoning_content）也计在
        // max_tokens 里 —— 额度被想光了正文一个字没有，界面只留一句「（模型没有给出答复）」，
        // 人根本看不出是上限的问题。这两种情况分开说，别共用一句。
        const wrote = typeof message?.content === 'string' ? message.content.trim() : '';
        log(`  ! 回复被 ${cap} 截断（finish_reason=length）${wrote ? '' : '，正文 0 字'}`);
        emit({
          type: 'note',
          kind: 'error',
          text: wrote
            ? `模型的回复到上限被截断了（${cap}）—— 下面这段可能断在半句上。要更长就调大「回复上限」（agent.json 的 maxTokens，0 = 不限）。`
            : `模型还没写正文就把额度用完了（${cap}）：这类型号会先"想"一大段，思考也算在 max_tokens 里。把「回复上限」调到 32000 重来一次（agent.json 的 maxTokens，0 = 不限），或换一家的非思考型号。`,
        });
      }
      // 0.64.0 费用：端点回了 usage 就记一笔（没有 usage 的网关不编数字）。
      // `turn` 是这一次调用的 token；`cost` 按当前时段单价估算，认不出价目时为 null。
      recordUsage(usage, step);
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];

      if (!calls.length) {
        const answer = String(message?.content ?? '').trim() || '（模型没有给出答复）';
        // 闸门兜底（5.2）：模型说「这轮没开联网 / 没法跑脚本」时别让它就此收工 ——
        // 补开那一档，推它一步用新工具接着做。只推一次，第二次再喊缺就照答复收工。
        if (liftNudges < 1 && step < roundBudget) {
          const lift = liftFromAnswer(answer, gateState.tiers);
          if (lift && lift.length) {
            // 判据用**答复原文**（含「无法联网」这类字），不是档位名 —— 档位名不在关键词表里。
            const next = selectToolDefs(allToolDefs, `${gateText}\n${answer}`, { config });
            if (next.enabled.length > gateState.enabled.length) {
              liftNudges += 1;
              gateState = next;
              toolDefs = next.defs;
              gateText = `${gateText}\n${answer}`.slice(-8000);
              log(`  · 工具闸门兜底升级 ${describeGate(next)}（模型说缺能力）`);
              messages.push({ role: 'assistant', content: String(message?.content ?? '') });
              messages.push({
                role: 'user',
                content: `（系统：这一轮刚给你打开了 ${describeGate(next)}。现在用这些工具接着做 —— 能做的直接做，不要只说明「需要什么」。）`,
              });
              continue;
            }
          }
        }
        // 只有计划、没有动作（0.86.0 · B4「没排计划」）：**别把它当答复收工**。
        // 实测（2026-11-20 同题对比）见行有三次是「先把我打算怎么做说出来」→ 这一轮结束，人只看到
        // 「想完了，没做」。这里补一句把话推回去：计划照收，但下一步必须真调工具。
        // 次数封顶（PLAN_NUDGE_LIMIT）：第三次再说计划就照答复收工，免得变成「计划—催—计划」的死循环。
        // 0.97.1 起**不再往界面发那条红提示**（用户 2026-11-23：「能去掉么？会让用户误会的。」）：
        // 「模型只把计划说了一遍、没动手」是给开发看的内部事，用户看到一屏红字只会以为出错了。
        // 机制一字未动（推回去的那条 user 消息照发），只写 log —— 诊断包 / 终端里仍看得见。
        if (planNudges < PLAN_NUDGE_LIMIT && step < roundBudget && toolCalls < budget && looksLikePlanOnly(answer) && !asksUserQuestion(answer)) {
          planNudges += 1;
          log(`  ! 只说了计划没动手（第 ${planNudges} 次）：推回去让它按计划做，界面不提示`);
          messages.push({ role: 'assistant', content: String(message?.content ?? '') });
          messages.push({
            role: 'user',
            content: '（系统：上面那段只是计划，不是答复 —— 这一轮还没结束。）'
              + '现在**别再把计划说一遍**，二选一：能动手就先用 todo 落成清单（第一条标 in_progress），然后立刻调工具做第一条；'
              + '要是卡在只有用户能回答的信息上（缺主题 / 缺受众 / 缺页数），就把要问的**直接问出来**（一两句话，别列计划），问完就停。'
              + '全部做完才用一句话报结论。',
          });
          continue;
        }
        // 收口对账（2026-11-25 · P3）：这一轮真动过手、而且有计划 —— 答复不能只说「做完了」。
        // 引擎**验不了内容**（收件箱有没有真收到、数字对不对），所以这里不假装验过，只把话推回去一次：
        // 按计划里的验收逐条给可核的证据，没验的照实写。只推一次（evidenceNudges），不能变成死循环。
        const closeOutState = typeof tools.gateState === 'function' ? tools.gateState() : null;
        const closeOutPlan = closeOutState?.plan ?? null;
        if (evidenceNudges < 1 && closeOutPlan && Number(closeOutState?.mutations) > 0 && step < roundBudget && !asksUserQuestion(answer)) {
          evidenceNudges += 1;
          const items = Array.isArray(closeOutPlan.acceptance) ? closeOutPlan.acceptance : [];
          log(`  ! 收口对账（第 ${evidenceNudges} 次）：计划里有 ${items.length} 条验收，要求逐条给证据`);
          emit({ type: 'closeout', step, acceptance: items });
          messages.push({ role: 'assistant', content: String(message?.content ?? '') });
          messages.push({
            role: 'user',
            content: '（系统：收工前对一遍账 —— `todo` 全绿不算做完。）按计划里这几条验收逐条写**证据**，一条一行：\n'
              + items.map((item, index) => `${index + 1}. ${item}`).join('\n')
              + '\n证据只能是能核的东西：命令 + 退出码、文件路径 + 读回来的内容、界面上的值。'
              + '没验的那条就写「没验，因为…」，别写成「验证通过」。对完账再给结论。',
          });
          continue;
        }
        // 编造用户原话（2026-11-24）：把「他没说过的话」写成「你说的」—— 推回去重写一次；
        // 还改不掉就照答，但末尾补一句自检（见 `claim-guard.mjs` 顶部：为什么必须有这一层）。
        const userTexts = messages.filter((item) => item?.role === 'user').map((item) => item.content);
        const madeUp = findFabricatedQuote(answer, userTexts);
        if (madeUp && quoteNudges < 1 && step < roundBudget) {
          quoteNudges += 1;
          log(`  ! 答复把用户没说过的话当成他说的：「${madeUp.quote}」→ 推回去重写`);
          messages.push({ role: 'assistant', content: String(message?.content ?? '') });
          messages.push({ role: 'user', content: rewriteNudge() });
          continue;
        }
        const finalAnswer = madeUp ? `${answer}\n\n${correctionNote(madeUp.quote)}` : answer;
        emit({ type: 'answer', step, content: finalAnswer });
        emit({ type: 'done', ok: true, steps: step, toolCalls, answer: finalAnswer });
        // 0.96.0：最终答复也进 messages。以前只发事件、不落回上下文，导致 `result.messages`
        // 末尾停在 user —— 续跑会把两条 user 连在一起，缓存复用也接不上。
        const finalMessages = [...messages, { role: 'assistant', content: finalAnswer }];
        return { ok: true, answer: finalAnswer, steps: step, messages: finalMessages, toolCalls, vision: { images: visionImages, blocked: visionBlocked } };
      }

      // assistant 这一轮的话 + 要调的工具，原样进 messages（顺序对某些端点有要求）
      const said = String(message?.content ?? '').trim();
      if (said) emit({ type: 'assistant', step, content: said });
      // 模型这一轮说的话也进闸门判据（5.2）：它说「这轮没法联网 / 要跑脚本」时，下一步就能升档。
      if (said) gateText = `${gateText}\n${said}`.slice(-8000);
      // 2026-11-26：模型在正文里问人、却还挂着工具调用 —— 这就是「问完自己接着干」。
      // 有人看得见卡的宿主按「问完就停」处理：动作一个都不执行、回执补齐、这一轮到此为止。
      // 带 `ask` 的不算（那要走下面的 ask 收住分支，卡得画出来）；第一轮还没做过事也不管（多半是自问自答）。
      const callNames = calls.map((item) => String(item?.function?.name ?? '').toLowerCase());
      if (tools.askRequiresAnswer === true && toolCalls > 0 && calls.length && !callNames.includes('ask') && asksUserQuestion(said)) {
        messages.push({ role: 'assistant', content: String(message?.content ?? ''), tool_calls: calls });
        calls.forEach((item, index) => {
          messages.push({ role: 'tool', tool_call_id: item?.id || `call_${step}_${toolCalls}_${index}`, content: '（这一轮停在提问上：这一步没有执行，人答完再接着做。）' });
        });
        const answer = '这一轮停在提问上，等你答完再接着做。';
        emit({ type: 'done', ok: false, waiting: 'ask', steps: step, toolCalls, answer });
        return { ok: false, waiting: 'ask', answer, steps: step, messages, toolCalls, vision: { images: visionImages, blocked: visionBlocked } };
      }
      messages.push({ role: 'assistant', content: String(message?.content ?? ''), tool_calls: calls });

      // 这一轮抓到的截图（0.84.1）：先攒着，等**所有** tool 回执都进完再补一条带图的 user 消息。
      const shotPathsAll = [];
      // 这一轮动作是不是全成功（C2 的降档判据）：有一条失败就保持 false。
      let roundAllOk = true;
      // 「屏幕变没变」的证据（C6）：有 false 就记一笔没变化，有 true 就清零。
      let roundChange = null;
      // 这一轮是不是撞在桌面租约上（BUSY_QUEUED）—— 一步都没动，重试也没用。
      let roundBusy = false;
      // 2026-12-25（r25 run3）：这一步是否有真的执行了的保存动作（被 grid 欠账挡下的不算）。
      let saveExecutedThisStep = false;
      // 这一轮的动作签名与回执签名（C6 的「同一个动作连着做两遍」判据）。
      const callSigs = [];
      const receiptSigs = [];
      for (const call of calls) {
        // 人按了停止：下一个动作一步都不做（尤其是别在窗口/网页里再点一下）。
        if (signal?.aborted) return finishStopped(step);
        // 动作预算（0.86.0 · B5）：数的是**动作**，不是模型轮次。到顶就收工、把话说清（不再偷偷续命）。
        // r13：到顶时不直接丢一句「做满了」—— 先收掉工具面让它把最终答复写出来（只多一次纯文本请求）。
        if (toolCalls >= budget) {
          const finalText = typeof finalAnswerAfterBudget === 'function' ? await finalAnswerAfterBudget() : '';
          if (finalText) {
            log('  · 动作预算用尽：收掉工具面，只让它交最终答复');
            messages.push({ role: 'assistant', content: finalText });
            emit({ type: 'answer', step, content: finalText });
            emit({ type: 'done', ok: true, steps: step, toolCalls, answer: finalText });
            return { ok: true, answer: finalText, steps: step, messages, toolCalls, budgetExhausted: true, vision: { images: visionImages, blocked: visionBlocked } };
          }
          const answer = `这一轮已经做满 ${budget} 个动作（预算按动作数算，计划与思考不占），还没结束。`
            + `可以加大步数（设置页「单次任务最大步数」或 --steps），或者把任务拆小一点接着做。`;
          emit({ type: 'done', ok: false, steps: step, toolCalls, answer });
          return { ok: false, answer, steps: step, messages, toolCalls, vision: { images: visionImages, blocked: visionBlocked } };
        }
        toolCalls += 1;
        const name = call?.function?.name ?? '';
        let args = {};
        try {
          args = JSON.parse(call?.function?.arguments || '{}');
        } catch {
          args = {};
        }
        const summary = oneLine(JSON.stringify(args), 120);
        log(`  → ${step}/${budget} ${name} ${summary}`);
        emit({ type: 'tool_call', step, name, args, summary });
        // 这一步动作自己跑了多久（0.97.0）：诊断包要按「动作 / 模型」拆时长，只靠回执时序算不准
        // （一个 assistant 消息可能带多个 tool_calls，串行下发时前后两个的间隔会被算进去）。
        const callStartedAt = Date.now();
        // 长工具心跳（1.1.33 · R4）：一条命令跑三分钟时，界面不能一直停在「执行中…」——
        // 每 15 秒推一次「还在跑、跑了多久」，人至少知道它没死、也知道该不该停。
        // `tools.progressMs` 只给台架把间隔调小，产品路径永远是 15 秒。
        const beatMs = Number(tools.progressMs) > 0 ? Number(tools.progressMs) : 15_000;
        const beat = setInterval(() => {
          emit({ type: 'tool_progress', step, name, summary, elapsedMs: Date.now() - callStartedAt });
        }, beatMs);
        if (typeof beat.unref === 'function') beat.unref();
        let result;
        // grid 写字段还没改对时要保存：这一下**不发给工具**（保存没执行），回一条说明挡回去。
        const gridBlockedSave = isSaveAction(name, args) && gridPending.size > 0;
        if (gridBlockedSave) gridBlockStreak += 1;
        try {
          if (gridBlockedSave) {
            result = {
              ok: false,
              text: gridBlockText(gridPending),
              gate: { code: 'SAVE_BLOCKED_GRID' },
            };
          } else {
            // `signal` 交给执行器：停止时它负责掐掉在跑的动作（同 Esc 那条路）
            // `deadline` 给它整轮的墙钟到点时刻：单条 shell 不许把预算撑穿（1.1.19）；
            // 墙钟 0（= 不限）时不给 deadline —— 单条命令仍旧只受自己的 timeoutMs 约束。
            const deadline = wallClockMs > 0 ? startedAt + wallClockMs : undefined;
            result = await tools.run(name, args, { signal, deadline, instructionEpochAtRequest });
          }
        } finally {
          clearInterval(beat);
        }
        const callMs = Math.max(0, Date.now() - callStartedAt);
        // 保存收口（2026-12-22）：见过保存动作（含被校验打回的保存尝试）就不再催。
        if (isSaveAction(name, args)) saveActionSeen = true;
        // 保存后即时读回（r25 run3）：被 grid 欠账挡下的保存没执行，不算看到保存结果。
        if (isSaveAction(name, args) && !gridBlockedSave) saveExecutedThisStep = true;
        // 0.85.1：回执一律纯文本 —— PowerShell 的颜色码（ESC[32;1m…）既不进界面也不进上下文。
        // 任何工具都可能带出来（shell 最常见），在唯一的出口处统一剥，别指望每个工具自己记得。
        if (typeof result.text === 'string') result.text = stripAnsi(result.text);
        if (result.ok !== true) roundAllOk = false;
        // 变化证据（C6）：`see` 的 watch / `act` 带验证时 runner 会带出 `changed`。
        if (typeof result.changed === 'boolean') roundChange = roundChange === true ? true : result.changed;
        // 桌面被占（`BUSY_QUEUED`）：单独记一笔 —— 它不该算「动作失败」，但连着撞就是死路。
        if (result.ok !== true && /BUSY_QUEUED/.test(String(result.text ?? ''))) roundBusy = true;
        // grid 写字段的欠账：这一列写成功（读回一致）就消掉；失败就留着，直到重写成功才放行保存。
        if (isGridWrite(name, args)) {
          const column = String(args.column ?? '').trim();
          if (result.ok === true) {
            if (gridPending.delete(column)) gridBlockStreak = 0;
          } else {
            // COLUMN_NOT_FOUND 是“这一列不在当前网格”，再写同一列也不会成；挂账会把保存永久锁死。
            const code = gridFailureCode(result) || 'GRID_FAILED';
            if (isGridPendingFailure(code)) gridPending.set(column, code);
          }
        }
        callSigs.push(`${name}:${JSON.stringify(args)}`);
        receiptSigs.push(String(result.text ?? '').slice(0, 300));
        log(`  ← ${result.ok ? '✓' : '✗'} ${oneLine(result.text)}`);
        // `gate` 一并带给界面：被门拦下不是「这一步做失败了」，界面按它画成「已拦下」，
        // 不计进失败步数、也不自动展开（2026-11-25 用户问「为什么又是报错」—— 它当时被画成红字失败）。
        // B2（2026-12-14）：`partial` 一起交给界面与落盘 —— 回执正文说「只给了前 N 个」是给人看的，
        // 事件里这一份是给**程序和界面**看的（回放 / 断点 / 之后的「部分」小标都靠它）。
        emit({ type: 'tool_result', step, name, ok: result.ok, text: result.text, gate: result.gate?.code ?? null, stopped: result.stopped === true, ms: callMs, partial: result.partial ?? null, elevation: result.elevation ?? null });

        // 计划交上来了（P2）：**这一步就画卡**。以前只在被拦时画，那时 plan 还是 null，
        // 卡上只剩两颗按钮、看不到目标与验收 —— 人只能去翻 plan.md（用户 2026-11-25 明确要求：正文上卡）。
        if (result.ok === true && result.plan) {
          emit({ type: 'plan', step, plan: result.plan, submitted: true, text: result.text });
          // 计划一交上来就收住（1.1.29，用户 2026-11-26：「需要我确认的，应该是这一轮工作都做完了，
          // 然后弹出来提示，等我确认了，给个下一轮会话去执行」）——要求人点「按这个做」的宿主，
          // **交计划这一步就是这一轮的终点**：不再拿旧快照接着读文件，也不会「一边问我一边自己干」。
          // 人点完确认由界面另发一条消息开下一轮，从确认后的门状态接着做。
          if (tools.planRequiresConfirm === true) {
            const toolCallId = call?.id || `call_${step}_${toolCalls}`;
            // 回执也进 messages：下一轮若从这份上下文接续，不会留一个悬空的 tool_calls。
            messages.push({ role: 'tool', tool_call_id: toolCallId, content: result.text });
            const answer = `计划 v${result.plan.version ?? 1} 已交，等你点「按这个做」——这一轮先停在这里，确认后从下一步接着做。`;
            emit({ type: 'done', ok: false, waiting: 'plan', steps: step, toolCalls, answer });
            return {
              ok: false,
              waiting: 'plan',
              answer,
              steps: step,
              messages,
              toolCalls,
              vision: { images: visionImages, blocked: visionBlocked },
            };
          }
        }

        // 提问收住（2026-11-26 用户定：和计划同一口径 ——「其他都查询处理完成了，再问我。我答完了它再继续」）：
        // `ask` 一旦登记成功，这一步就是**这一轮的终点**：emit 卡 + `waiting:'ask'` 收工，不再往下读、不再补结论。
        // 结论由模型写在 ask **之前**（先正文后工具，界面按顺序渲染）；人答完由界面另发一条消息开新一轮
        // （`recordUserTurn` 把问题标 answered，warm 上下文从这份 messages 接续）。
        // 以前是「没答不停」：投完卡还接着读、最后再补一段结论 —— 人看到的是「问题没答它又下结论了」。
        if (result.ok === true && tools.askRequiresAnswer === true
          && result.ask && Array.isArray(result.ask.questions) && result.ask.questions.length) {
          const toolCallId = call?.id || `call_${step}_${toolCalls}`;
          // 回执也进 messages：下一轮从这份上下文接续时，不会留一个悬空的 tool_calls。
          messages.push({ role: 'tool', tool_call_id: toolCallId, content: result.text });
          // 同一条 assistant 消息里可能还带了别的 tool_calls（模型并行发）：这一轮停在提问上，
          // 剩下的一个都不执行 —— 但回执必须补齐，否则下一轮请求会被网关整段拒。
          const answered = new Set(messages.filter((item) => item?.role === 'tool').map((item) => String(item.tool_call_id ?? '')));
          for (const other of calls) {
            const otherId = String(other?.id ?? '');
            if (!otherId || answered.has(otherId)) continue;
            messages.push({ role: 'tool', tool_call_id: otherId, content: '（这一轮停在提问上：这一步没有执行，人答完再接着做。）' });
            answered.add(otherId);
          }
          const answer = `已把要你定的 ${result.ask.questions.length} 件事摆到卡上 —— 这一轮先停在这里，你答完我接着做。`;
          emit({ type: 'ask', step, questions: result.ask.questions, text: result.text });
          emit({ type: 'done', ok: false, waiting: 'ask', steps: step, toolCalls, answer });
          return {
            ok: false,
            waiting: 'ask',
            answer,
            steps: step,
            messages,
            toolCalls,
            vision: { images: visionImages, blocked: visionBlocked },
          };
        }

        // 门（2026-11-25 · P1/P2）：被拦下时**同时发一条结构化事件**给界面画卡。
        // 2026-11-26 改口径：**问了就停**。老版在「没答」时不停（怕它一句话都说不出），可 `ask` 登记成功
        // 自己就会停、卡也画过了；再放它接着试就是一边问一边做（用户：「不管我怎么回答，它就自己接着干了」）。
        // 所以有卡可看的宿主（`askRequiresAnswer`）一律收住这一轮，把控制权交回人。
        // 计划那条（已经交了、只是没人点「按这个做」）本来就是这个口径。
        if (result.gate?.code === 'WAITING_ANSWER') {
          const questions = Array.isArray(result.gate.questions) ? result.gate.questions : [];
          emit({ type: 'ask', step, questions, text: result.text });
          // 2026-11-26：有卡可看的宿主，被「没答完就动手」拦下时**这一轮到此为止**。
          // 老注释的理由（停了它就一句话都说不出）已经不成立 —— `ask` 登记成功时它自己就停了、卡也画过了；
          // 这时再放它接着试，就是一边问一边做（用户：「不管我怎么回答，它就自己接着干了」）。
          if (tools.askRequiresAnswer === true && questions.length) {
            const blockedId = call?.id || `call_${step}_${toolCalls}`;
            messages.push({ role: 'tool', tool_call_id: blockedId, content: result.text || '（被拦下：还有问题没答。）' });
            for (const other of calls) {
              if (!other?.id || other.id === blockedId) continue;
              messages.push({ role: 'tool', tool_call_id: other.id, content: '（这一轮停在提问上：这一步没有执行，人答完再接着做。）' });
            }
            const answer = `还有 ${questions.length} 个问题没答 —— 这一轮先停在这里，你答完我接着做。`;
            emit({ type: 'done', ok: false, waiting: 'ask', steps: step, toolCalls, answer });
            return { ok: false, waiting: 'ask', answer, steps: step, messages, toolCalls, vision: { images: visionImages, blocked: visionBlocked } };
          }
        } else if (result.gate?.code === 'NEEDS_PLAN') {
          const waitingPlan = result.gate.plan && result.gate.plan.status !== 'confirmed' ? result.gate.plan : null;
          emit({ type: 'plan', step, plan: waitingPlan, submitted: false, text: result.text });
          if (waitingPlan) {
            const answer = `计划 v${waitingPlan.version} 已经交上来了，动手类工具被拦住 —— 看下面的计划卡，对上点「按这个做」，要改点「改一版」。`;
            emit({ type: 'done', ok: false, waiting: 'plan', steps: step, toolCalls, answer });
            return {
              ok: false,
              waiting: 'plan',
              answer,
              steps: step,
              messages,
              toolCalls,
              vision: { images: visionImages, blocked: visionBlocked },
            };
          }
        }

        // 停止（0.50.2）：回执已经给界面了，但**不喂回模型、不进下一步** —— 否则它会接着重试。
        if (result.stopped === true || signal?.aborted) return finishStopped(step);

        // 问人链路（0.24.0）：工具说「这事要人点头」，就**停在这里**，不再往下跑。
        // 停的理由：人没点之前模型能做的只有重试同一个调用，白烧步数；而且下一轮续跑要接着
        // 这个 messages 数组（末尾留着 assistant 的 tool_calls），所以这里也不能把假回执塞进去。
        if (result.needsApproval) {
          const toolCallId = call?.id || `call_${step}_${toolCalls}`;
          const approval = { id: `${toolCallId}`, ...result.needsApproval };
          emit({ type: 'approval', step, name, args, approval, text: result.text, toolCallId });
          const answer = result.text || '这一步要你点头才做。';
          emit({ type: 'done', ok: false, steps: step, toolCalls, answer, pendingApproval: true });
          return { ok: false, answer, steps: step, messages, toolCalls, pendingApproval: { name, args, toolCallId, approval } };
        }

        // 交给人接手（0.29.0 · D）：密码框 / 验证码 / 扫码登录。和审批同一套暂停-续跑机制，
        // 区别是「人不是点一下同意，而是自己去把那一步做完」——续跑时补的回执是「人做完了」。
        if (result.needsHandover) {
          const toolCallId = call?.id || `call_${step}_${toolCalls}`;
          const handover = { id: `${toolCallId}`, ...result.needsHandover };
          emit({ type: 'handover', step, name, args, handover, text: result.text, toolCallId });
          const answer = result.text || '这一步要你自己来。';
          emit({ type: 'done', ok: false, steps: step, toolCalls, answer, pendingHandover: true });
          return { ok: false, answer, steps: step, messages, toolCalls, pendingHandover: { name, args, toolCallId, handover } };
        }

        messages.push({
          role: 'tool',
          tool_call_id: call?.id || `call_${step}_${toolCalls}`,
          content: result.text || (result.ok ? '(完成)' : '(失败，没有更多信息)'),
        });

        // 屏幕截图（0.56.0）：`role:'tool'` 只装得下文字，所以图要另起一条用户消息跟在后面。
        // 0.84.1：**不能在这里紧跟着 push** —— 一个 assistant 消息里可能带多个 tool_calls（实测
        // `see shot` + `see ocr` 一起派下来），图插在两条回执中间就成了
        // `assistant(tool_calls) → tool → user → tool`，DeepSeek 网关当场 400：
        // 「An assistant message with 'tool_calls' must be followed by tool messages responding to
        //  each 'tool_call_id'. (insufficient tool messages following tool_calls message)」。
        // 所以这里只登记路径，等 for 循环把回执全收完，再合成一条 user 消息补在最后。
        const shotPaths = (Array.isArray(result.images) ? result.images : []).map((ref) => ref?.path).filter(Boolean);
        if (visionOn && shotPaths.length) shotPathsAll.push(...shotPaths);
      }

      // 图（0.56.0 / 0.84.1 挪出循环 / 0.86.0 去掉「满了就不附」）：顺序固定是 assistant → tool…(全部) → user(图)。
      // 一次工具调用最多 4 张（MCP 侧的上限）；跨步只按请求预算省略**最老**的，最新这张一定会进去。
      if (visionOn && shotPathsAll.length) {
        const built = await buildImageParts(shotPathsAll, { limit: MAX_IMAGES_PER_CALL, statePath: stateDir() });
        if (built.parts.length) {
          visionImages += built.parts.length;
          messages.push({
            role: 'user',
            content: [
              { type: 'text', text: `这是刚抓到的屏幕截图（${built.used.map((item) => item.path).join('、')}），需要时直接看这张图。` },
              ...built.parts,
            ],
          });
          emit({ type: 'note', kind: 'ok', text: `看图：屏幕截图已交给模型（${imageSummary(built.used)}）。` });
        }
        if (!built.parts.length && built.skipped.length) {
          emit({ type: 'note', kind: 'error', text: `屏幕截图没发出去：${built.skipped[0].reason}` });
        }
        if (built.overflow.length) {
          // 一次调用回了一堆图（`shot scope:all` 拼多窗口）：先发前 4 张，其余这次不进请求 —— 说清去看哪。
          emit({
            type: 'note',
            kind: 'ok',
            text: `这一次调用回了 ${shotPathsAll.length} 张图，先发前 ${MAX_IMAGES_PER_CALL} 张，还有 ${built.overflow.length} 张这次没进请求（要看就 see shot 指定窗口再抓一张）。`,
          });
        }
      }

      // ---- 换路提醒（S3）----
      // 同一工具连着做满 20 轮（且每轮只派了这一个工具）：不管参数换没换，插一句提醒。
      // 11-27 实测的形态就是这样：坐标每次都不同 ⇒「逐字相同」那条永远不触发，它就一路点到第 56 次。
      const roundToolName = calls.length === 1
        ? String(calls[0]?.function?.name ?? calls[0]?.name ?? '')
        : '';
      if (roundToolName && roundToolName === sameToolName) sameToolStreak += 1;
      else {
        sameToolName = roundToolName;
        sameToolStreak = roundToolName ? 1 : 0;
      }
      const warnLevel = Math.floor(sameToolStreak / SAME_TOOL_LIMIT);
      if (warnLevel > sameToolWarned && sameToolWarned < 3) {
        sameToolWarned = warnLevel;
        const reminder = '（系统提醒，不是用户说的）你已经连着 ' + sameToolStreak + ' 轮都用 ' + sameToolName
          + ' 做同一件事了。先停一步自检，别急着加第 ' + (sameToolStreak + 1) + ' 次：\n'
          + '1. 把最近这几次回执对比一遍 —— 有没有任何一次带来**新证据**（新数据、状态真的变了、屏幕真的动了）？\n'
          + '2. 回执全都一样、状态没变化 ⇒ 这条路走不通：换一条（换定位方式 / 换工具 / 走接口而不是点像素）。\n'
          + '3. 手上没有第二条路 ⇒ 直接问人，别拿同一个工具再试一次。\n'
          + '参考：11-27 同一类点击连做 56 次，白烧 16 分钟，最后是换路才做完的。';
        // 前面可能刚补过一条带图的 user 消息（content 是数组）：连着两条 user 有的网关会合并或直接拒，
        // 所以能拼就拼成一条，拼不进去才另起。
        const lastMsg = messages[messages.length - 1];
        if (lastMsg && lastMsg.role === 'user' && typeof lastMsg.content === 'string') {
          lastMsg.content += '\n\n' + reminder;
        } else {
          messages.push({ role: 'user', content: reminder });
        }
        emit({
          type: 'note',
          kind: 'ok',
          text: `连着 ${sameToolStreak} 轮都用 ${sameToolName}：已提醒它自检 / 换路 / 问人。`,
        });
        log(`  · 同一工具连做 ${sameToolStreak} 轮（${sameToolName}）：插一条换路提醒`);
      }

      // ---- 卡住护栏（C6）----
      // ① 同一个动作（名字 + 参数逐字相同）连着做两遍、回执也一字不差：真的卡住了，别等预算烧完。
      const roundCallSig = callSigs.join('|');
      const roundReceiptSig = receiptSigs.join('¦');
      if (roundCallSig && roundCallSig === prevCallSig && roundReceiptSig === prevReceiptSig) {
        const answer = '同一个动作连着做了两遍、回执一字不差 —— 停在这里，别在原地打转了。\n'
          + '多半是这一下没点到真东西（或被弹窗挡着）：先用 `see shot` 看一眼现在的画面，再换定位方式（id / name / ocr），'
          + '或者把窗口抬到前台重来。要我接手也可以直接说。';
        log('  ! 连续两轮同一个动作、同一个回执：停下来');
        emit({ type: 'note', kind: 'error', text: '连着两轮同一个动作、回执一字不差 —— 判定卡住了，先停。' });
        emit({ type: 'done', ok: false, steps: step, toolCalls, answer, stuck: true });
        return { ok: false, answer, steps: step, messages, toolCalls, stuck: true, vision: { images: visionImages, blocked: visionBlocked } };
      }
      prevCallSig = roundCallSig;
      prevReceiptSig = roundReceiptSig;
      // ② 连着两轮「动作做了、屏幕没变」：也停（`changed` 来自 see 的 watch 或 act 的验证）。
      if (roundChange === true) unchangedStreak = 0;
      else if (roundChange === false) unchangedStreak += 1;
      if (unchangedStreak >= STUCK_LIMIT) {
        const answer = `连着 ${unchangedStreak} 步做了动作、屏幕一点没变 —— 先停下来，别空转。\n`
          + '可能是：窗口被别的程序盖住 / 点在空白处 / 页面还在加载。先 `see shot` 看现在的画面（或 `act activate` 把窗口抬到前台），再决定下一步。';
        log(`  ! 连着 ${unchangedStreak} 步屏幕没变化：停下来`);
        emit({ type: 'note', kind: 'error', text: `连着 ${unchangedStreak} 步屏幕没变化 —— 判定空转，先停。` });
        emit({ type: 'done', ok: false, steps: step, toolCalls, answer, stuck: true });
        return { ok: false, answer, steps: step, messages, toolCalls, stuck: true, vision: { images: visionImages, blocked: visionBlocked } };
      }

      // ③ 连着几步都撞在「桌面被占」上：这不是失败（一步都没动），但等不到它让出就永远做不成，
      //    早点停、把「谁挡着」交给人才划算（别把步数烧在 BUSY_QUEUED 上）。
      if (roundBusy) busyStreak += 1;
      else busyStreak = 0;
      if (busyStreak >= BUSY_LIMIT) {
        const answer = `连着 ${busyStreak} 步都被「桌面被另一份见行/闸门占着」挡回来（BUSY_QUEUED），一步都没动 —— 先停下。\n`
          + '这不是坐标或点法的问题，重试也不会变：等那份任务跑完、在见行窗口点「收回桌面」，'
          + '或者把那个进程结束掉，再让我接着做。'
          + '（复跑脚本 `temp\\kd\\replay-4.ps1` 开跑前会先查桌面租约，占着就直接拦住。）';
        log(`  ! 连着 ${busyStreak} 步桌面被占：停下来`);
        emit({ type: 'note', kind: 'error', text: `连着 ${busyStreak} 步桌面被别人占着（BUSY_QUEUED）—— 判定等不到，先停。` });
        emit({ type: 'done', ok: false, steps: step, toolCalls, answer, stuck: true });
        return { ok: false, answer, steps: step, messages, toolCalls, stuck: true, vision: { images: visionImages, blocked: visionBlocked } };
      }

      // ④ 2026-12-25（r21）：同一批 grid 欠账连续被拦下、一次都没清账就停 —— r20 靠 8 次拦保存
      //    把整轮拖掉一个多小时。这里不再问模型下一轮，直接停下交人；没保存成功的单据一张都不动。
      if (gridBlockStreak >= SAVE_BLOCK_STUCK_LIMIT) {
        const answer = gridBlockStuckText(gridPending, gridBlockStreak);
        log(`  ! 保存前校验连续拦下 ${gridBlockStreak} 次、欠账没清：停下来交人`);
        emit({ type: 'note', kind: 'error', text: `保存前校验连续拦下 ${gridBlockStreak} 次、欠账没清 —— 停下交人，不再重试保存。` });
        emit({ type: 'done', ok: false, steps: step, toolCalls, answer, stuck: true });
        return { ok: false, answer, steps: step, messages, toolCalls, stuck: true, vision: { images: visionImages, blocked: visionBlocked } };
      }

      // 保存后即时读回（2026-12-25 · r25 run3）：r25 run3 实际保存了 CGSQ000027，最终答复写成 CGSU000027。
      // 既有「保存收口/保存收尾」只在预算后段触发；这一轮保存发生得早，两条都没出现，单号只能靠模型自己记。
      // 所以保存动作真正执行后立刻插一条（只插一次）：先确认成没成；成功后从标题栏/编号控件二次读回新单号，
      // 逐字核对易混字符，再继续源单读回或最终答复。被 grid 欠账挡下的保存没执行，不算。
      if (saveReadbackDue({ saveSeen: saveExecutedThisStep, readbackSent: saveReadbackSent })
        && typeof tools.gateState === 'function') {
        let snapshot = null;
        try {
          snapshot = tools.gateState();
        } catch {
          snapshot = null;
        }
        const savingPlan = snapshot?.plan ?? null;
        if (savingPlan && planRequiresSave(savingPlan, task)) {
          const note = saveReadbackText();
          const lastMessage = messages[messages.length - 1];
          // 紧跟在回执/截图后面；上一条已经是 user 就并进去，别连发两条 user（有的网关会拒）。
          if (lastMessage?.role === 'user' && typeof lastMessage.content === 'string') {
            lastMessage.content += `\n\n${note}`;
          } else if (lastMessage?.role === 'user' && Array.isArray(lastMessage.content)) {
            lastMessage.content.push({ type: 'text', text: `\n\n${note}` });
          } else {
            messages.push({ role: 'user', content: note });
          }
          saveReadbackSent = true;
          log('  ! 保存后即时读回：已插一条，提醒确认保存结果并二次读回新单号');
          emit({ type: 'note', kind: 'ok', text: '保存读回：保存动作已出现 —— 已提醒确认保存结果，成功后从标题栏/编号控件二次读回新单号并逐字核对。' });
        }
      }

      // 保存收口（2026-12-22 · 金蝶 P0）：r9 第 3/9 次红*必填已齐却把 40 个动作花在无红*的申请人和页签上，
      // 最后一次动作还不是保存。光靠提示修不住，所以在预算只剩最后 25% 时由系统插一条收口消息（只催一次）。
      if (!saveCheckpointSent && !saveActionSeen && typeof tools.gateState === 'function') {
        let snapshot = null;
        try {
          snapshot = tools.gateState();
        } catch {
          snapshot = null;
        }
        const savingPlan = snapshot?.plan ?? null;
        if (savingPlan && planRequiresSave(savingPlan, task)
          && saveCheckpointDue({ budget, toolCalls, saveSeen: saveActionSeen })) {
          const remaining = budget - toolCalls;
          const note = saveCheckpointText(remaining);
          const lastMessage = messages[messages.length - 1];
          // 紧跟在回执/截图后面；上一条已经是 user 就并进去，别连发两条 user（有的网关会拒）。
          if (lastMessage?.role === 'user' && typeof lastMessage.content === 'string') {
            lastMessage.content += `\n\n${note}`;
          } else if (lastMessage?.role === 'user' && Array.isArray(lastMessage.content)) {
            lastMessage.content.push({ type: 'text', text: `\n\n${note}` });
          } else {
            messages.push({ role: 'user', content: note });
          }
          saveCheckpointSent = true;
          log(`  ! 保存收口：计划要保存，预算只剩 ${remaining} 个动作还没出现过保存动作，已插收口提醒`);
          emit({ type: 'note', kind: 'ok', text: `保存收口：计划要保存，预算只剩 ${remaining} 个动作还没点保存 —— 已提醒先补齐红*必填项并保存。` });
        }
      }

      // 保存收尾（2026-12-22 · 金蝶 P0.5；2026-12-24 r15 r5 后预留改为至少 3 个、大预算 10%）：
      // round2 在第 34 个动作首次保存被业务规则打回，第 40 个动作点完软警告「是」时预算用尽，
      // 没读回新单号、也没交最终答复；r15 r5 第 78 个动作才首次保存、被必录打回后只剩 2 个动作。
      // 保存动作已出现后，预算剩到收尾预留（含 0）再插一条收尾消息：先确认成没成，补被点名字段后立刻重存，
      // 再读回新单号/报错并交答复。这条对所有「计划要保存」的录单类任务通用，不绑定单据或字段。
      // 只提醒、不阻断；剩余 0 时仍让模型有一次纯答复机会（loop 允许预算用尽后直接给最终答复）。
      if (!saveFinishSent && saveActionSeen && typeof tools.gateState === 'function') {
        let snapshot = null;
        try {
          snapshot = tools.gateState();
        } catch {
          snapshot = null;
        }
        const savingPlan = snapshot?.plan ?? null;
        if (savingPlan && planRequiresSave(savingPlan, task)
          && saveFinishDue({ budget, toolCalls, saveSeen: saveActionSeen, finishSent: saveFinishSent })) {
          const remaining = Math.max(0, budget - toolCalls);
          const note = saveFinishText(remaining);
          const lastMessage = messages[messages.length - 1];
          if (lastMessage?.role === 'user' && typeof lastMessage.content === 'string') {
            lastMessage.content += `\n\n${note}`;
          } else if (lastMessage?.role === 'user' && Array.isArray(lastMessage.content)) {
            lastMessage.content.push({ type: 'text', text: `\n\n${note}` });
          } else {
            messages.push({ role: 'user', content: note });
          }
          saveFinishSent = true;
          const where = remaining > 0 ? `预算只剩 ${remaining} 个动作` : '动作预算已用尽';
          log(`  ! 保存收尾：保存动作已出现，${where}，已插收尾提醒让它读回结果并交最终答复`);
          emit({
            type: 'note',
            kind: 'ok',
            text: remaining > 0
              ? `保存收尾：保存动作已出现，${where} —— 已提醒读回新单号/报错，补必填后立刻重存并交最终答复。`
              : '保存收尾：保存动作已出现，动作预算已用尽 —— 已提醒直接交最终答复（没读到新单号就如实写没读到）。',
          });
        }
      }

      // 预算收尾（r13 · 2026-12-23）：保存之外的活（只读查单、下推）也要留出交答复的时间。
      // 最后 3 个动作（含 0）插一条收尾提醒，只一次；不动工具面、不提前结束、不替它做动作。
      if (!budgetClosingSent && toolCalls > 0 && budget - toolCalls <= BUDGET_CLOSING_RESERVE) {
        const remaining = Math.max(0, budget - toolCalls);
        const note = budgetClosingText(remaining);
        const lastMessage = messages[messages.length - 1];
        if (lastMessage?.role === 'user' && typeof lastMessage.content === 'string') {
          lastMessage.content += `\n\n${note}`;
        } else if (lastMessage?.role === 'user' && Array.isArray(lastMessage.content)) {
          lastMessage.content.push({ type: 'text', text: `\n\n${note}` });
        } else {
          messages.push({ role: 'user', content: note });
        }
        budgetClosingSent = true;
        log(`  ! 预算收尾：动作预算只剩 ${remaining} 个，已插收尾提醒`);
        emit({
          type: 'note',
          kind: 'ok',
          text: `预算收尾：动作预算只剩 ${remaining} 个 —— 已提醒先做完手上这一件、用最终答复写清结果与未完成项。`,
        });
      }

      // 下一轮用哪个档（C2）：这一轮动作全成功 → 机械步，可以降档；有一条失败 → 还是规划轮。
      lastRoundOk = roundAllOk;
      if (signal?.aborted) return finishStopped(step);
    }

    // 出循环只有两种可能（B5）：动作做满了，或者模型轮次到顶（`roundBudget` = 动作预算 + 12）。
    // r13：动作做满时也给它一次「只交答复」的机会（工具面已收），拿到正文就按本轮完成交出去。
    if (toolCalls >= budget && typeof finalAnswerAfterBudget === 'function') {
      const finalText = await finalAnswerAfterBudget();
      if (finalText) {
        log('  · 动作预算用尽：收掉工具面，只让它交最终答复');
        messages.push({ role: 'assistant', content: finalText });
        emit({ type: 'answer', step: roundBudget, content: finalText });
        emit({ type: 'done', ok: true, steps: roundBudget, toolCalls, answer: finalText });
        return { ok: true, answer: finalText, steps: roundBudget, messages, toolCalls, budgetExhausted: true, vision: { images: visionImages, blocked: visionBlocked } };
      }
    }
    const answer = toolCalls >= budget
      ? `这一轮已经做满 ${budget} 个动作（预算按动作数算，计划与思考不占），还没结束。可以加大步数（设置页或 --steps），或者把任务拆小一点。`
      : `模型连着 ${roundBudget} 轮没有收工（动作只做了 ${toolCalls}/${budget}）——多半是绕住了。`
        + '把任务说具体一点重发，或者加大步数。';
    emit({ type: 'done', ok: false, steps: roundBudget, toolCalls, answer });
    return { ok: false, answer, steps: roundBudget, messages, toolCalls, vision: { images: visionImages, blocked: visionBlocked } };
  } finally {
    if (own) await tools.dispose();
  }
}

/** 动作预算剩最后几个动作时插「预算收尾」（r13）：与是否要保存无关。 */
export const BUDGET_CLOSING_RESERVE = 3;

/** 插给模型的预算收尾提醒（系统口吻，不是用户新说的话）。 */
export function budgetClosingText(remaining) {
  const left = Math.max(0, Number(remaining) || 0);
  return `（系统·预算收尾，不是用户新说的话）动作预算只剩 ${left} 个。先把手上这一件事做完并读回结果，`
    + '然后用最终答复写清：做完了什么、结果是什么（单号 / 报错 / 读到的值）、还没做完什么。'
    + (left > 0
      ? '不要再开新步骤，也不要重复计划。'
      : '动作预算已经用尽，不能再调工具：现在只写最终答复。');
}

/**
 * 这段答复是不是「只有计划」（0.86.0 · B4）？
 *
 * 判据要保守 —— 把一句正常结论误判成计划，会白烧一轮；漏判只是回到老行为（收工），不会更糟：
 *   ① 不超过 900 字（真正的结论常带数字和解释，比计划长）；
 *   ② 至少两行是「编号 / 圆点」开头的条目（1. 2. …、- 或 ·）；
 *   ③ 带将来时的动作词（先 / 然后 / 接着 / 下一步 / 我会 / 我将 / 打算 / 准备）——
 *      只有清单没有这些话的，往往是在罗列**已经做完**的结果，不该推回去。
 *
 * `tools\test-plan.mjs` 钉住这四类样本：真计划要推、结论/清单式结果/短答复不许推。
 */
export function looksLikePlanOnly(text) {
  const body = String(text ?? '').trim();
  if (!body || body.length > 900) return false;
  const items = body.split(/\r?\n/).filter((line) => /^\s*(\d+[.、)]|[-*·])\s+\S/.test(line));
  if (items.length < 2) return false;
  return /(先|然后|接着|下一步|接下来|我会|我将|打算|准备|计划)/.test(body);
}

/**
 * 这段答复是不是在「问用户」（2026-11-24）？
 *
 * 为什么要单列：`/ppt` 这类技能要求「信息不全就先问、问完就停」，可 B4 的「只说不做」会把它推回去
 * 接着干 —— 弱模型于是硬着头皮写一份空壳骨架（2026-11-24 用户撞上的那版就是这么来的）。
 * 判据保守：**最后一行以问号收尾**，或者正文出现「你答 / 告诉我 / 你确认」且带问号。
 * 像在问就按答复收工；漏判的代价只是照旧推一次，不会更糟。
 */
export function asksUserQuestion(text) {
  const body = String(text ?? '').trim();
  if (!body || !/[？?]/u.test(body)) return false;
  const lastLine = body.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).at(-1) ?? '';
  if (/[？?]$/u.test(lastLine)) return true;
  return /(你答|告诉我|你确认|你回|等你)/u.test(body);
}
