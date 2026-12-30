// DSH 执行小窗的宿主半侧：只认“当前绑定的那一条顶层会话”。
//
// 生命周期（口径见 00、DSH助手\temp\dsh-mini\implementation-plan.md）：
//   · 工具触发时绑定该会话 → 先开始收 DSH 主窗、同时开小窗；**动作执行前等「收主窗」落定**
//     （不等壳子 READY：动作与收主窗走同一条串行 MCP 会话，排在它后面就会两窗同时出现）；
//     开窗失败会把刚收的主窗还回去；
//   · 每个动作只更新“当前动作/最近一句”，动作结束不关窗；
//   · 绑定会话转到普通工具（非 see / act / browser）时，若见行不在执行、队列为空且不是手动开的窗，
//     连续两次才还回主窗并关窗；之后同一会话再见行动作会重新要回小窗（单次普通工具来回切才不要）；
//   · 回合结束且没有排队项、审批、停止、展开 → 还回主窗并请页面自己关窗；
//   · 运行中发送的消息留在小窗排队，便于在窗内查看/删除/插话；
//   · 任何桥的失败只记日志，绝不让真实工具失败。
//
// 所有依赖都从外面喂（会话服务 / 壳子 / 宿主收窗），这样单测不用起 DSH、不用碰屏幕。

import {
  isApprovalNeeded,
  isMiniAction,
  MINI_TOOLS,
  normalizeAction,
  normalizeAssistantText,
  summarizeAction,
} from './actions.mjs';

const MAX_TEXT = 4000;
const MAX_ASSISTANT_TEXT = 400;
const STATE_ERROR_PREFIX = '读会话状态失败';
// 见行做完一步后，模型常会插一次普通工具（读文件/查状态）再回来看屏；连续两次普通工具
// 才说明这一段落回普通开发，避免每调用一个工具就还主窗、下一条消息又弹小窗地来回切。
const OTHER_TOOL_HANDOFF_STREAK = 2;

function shortError(error, max = 160) {
  const text = String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * 桌面被别的任务占着（BUSY_QUEUED）不是这一步做错了：一步没动，等一会儿就能重来。
 * 给界面一句人话和下一步，不把 `BUSY_QUEUED` 这种原始码摆到用户面前。
 */
function busyHintOf(output) {
  const meta = output && typeof output === 'object' ? output.meta : null;
  const holder = meta && typeof meta === 'object' && meta.holder && typeof meta.holder === 'object'
    ? meta.holder
    : null;
  const owner = holder && typeof holder.owner === 'string' ? holder.owner.trim() : '';
  const tool = holder && typeof holder.tool === 'string' ? holder.tool.trim() : '';
  if (tool === 'gate' || /gate\.mjs/i.test(owner)) {
    return '桌面正在跑整套检查（一轮 8–9 分钟），这一步没有点、也没有打字。等检查结束后再继续。';
  }
  const who = owner ? `「${owner.length > 40 ? `${owner.slice(0, 39)}…` : owner}」` : '另一个任务';
  return `桌面正被${who}占着，这一步没有点、也没有打字。等它空闲后再继续。`;
}

function normalizeQueue(queue) {
  if (!Array.isArray(queue)) return [];
  return queue.map((item) => {
    let text = '';
    let attachments = 0;
    const content = item?.content;
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      const parts = [];
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
        else if (block && typeof block === 'object') attachments += 1;
      }
      text = parts.join('\n');
    }
    const placement = item?.placement === 'steering' || item?.placement === 'context'
      ? item.placement
      : 'queued';
    return {
      id: item?.id == null ? '' : String(item.id),
      placement,
      text,
      attachments,
    };
  });
}

function queueError(error) {
  const text = shortError(error) || '没有回执';
  if (text.includes('queue-item-not-found')) return '这条排队已经不在了。';
  if (text.includes('steer-unavailable')) return '现在没在运行，不能插话。';
  if (/queue.*(empty|blank)|empty.*(content|text)/i.test(text)) return '编辑内容不能是空的。';
  if (/queue.*edit|unsupported.*content|content.*unsupported/i.test(text)) return '这一条带的内容改不了，只能删除。';
  if (/not running|session.*idle/i.test(text)) return '这个会话现在没在运行。';
  if (text.includes('not attached')) return '这个会话现在没在运行。';
  return text;
}

/**
 * @param {object} deps
 * @param {{ state:(sid:string)=>Promise<any>, recentAssistantText?:(sid:string)=>Promise<string>,
 *           sendText:(sid:string,text:string,opts:{requestId:string})=>Promise<any>,
 *           updateQueue?:(sid:string,itemId:string,action:{kind:'remove'|'steer'})=>Promise<any>,
 *           cancel:(sid:string)=>Promise<any> }} deps.session
 * @param {{ open:(url:string)=>Promise<boolean|{ok?:boolean, error?:string}> }} deps.window
 * @param {{ hide:()=>Promise<any>, restore:()=>Promise<any>, renew?:()=>Promise<any> }} deps.host
 * @param {()=>string} deps.url
 */
export function createDshMiniBridge(deps) {
  const { session, window: shellWindow, host, url } = deps;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const newRequestId = typeof deps.newRequestId === 'function' ? deps.newRequestId : () => crypto.randomUUID();
  // 主窗收起有 TTL（引擎默认 5 分钟，且只在下一请求入口检查）。小窗开着时定时续租，
  // 不依赖下一次工具调用；否则闲置超过 TTL 后，下一请求会先把主窗还原出来。
  const hostRefreshMs = Number.isFinite(deps.hostRefreshMs) && deps.hostRefreshMs > 0
    ? deps.hostRefreshMs
    : 60000;
  // 还主窗时桌面可能被另一个进程占着（act 会先等 3 秒再回 BUSY_QUEUED）。
  // 失败不能把归属清掉，否则小窗关掉、主窗还藏着；有限重试，期间开始新动作就不再还。
  const restoreRetryMs = Number.isFinite(deps.restoreRetryMs) && deps.restoreRetryMs > 0
    ? deps.restoreRetryMs
    : 1500;
  const restoreMaxAttempts = Number.isFinite(deps.restoreMaxAttempts) && deps.restoreMaxAttempts > 0
    ? Math.floor(deps.restoreMaxAttempts)
    : 5;
  // 普通重试用完后（桌面长时间被别的会话占着、后端还没拿到前台）改成慢速重试，别让主窗
  // 一直留在任务栏上等后端 TTL。上限覆盖后端 5 分钟 TTL 的整段时间。
  const restoreSlowRetryMs = Number.isFinite(deps.restoreSlowRetryMs) && deps.restoreSlowRetryMs > 0
    ? deps.restoreSlowRetryMs
    : 5000;
  const restoreSlowMaxAttempts = Number.isFinite(deps.restoreSlowMaxAttempts) && deps.restoreSlowMaxAttempts > 0
    ? Math.floor(deps.restoreSlowMaxAttempts)
    : 60;
  // 收起主窗失败（多半是桌面被整轮闸门占着，hideHost 回 BUSY_QUEUED）是小窗自己的联动，
  // 不是这一步做错了：不写用户可见的错误，等桌面空出来自己再收一次。有限重试，交接/关窗就停。
  const hideRetryMs = Number.isFinite(deps.hideRetryMs) && deps.hideRetryMs > 0
    ? deps.hideRetryMs
    : 5000;
  const hideRetryMaxAttempts = Number.isFinite(deps.hideRetryMaxAttempts) && deps.hideRetryMaxAttempts > 0
    ? Math.floor(deps.hideRetryMaxAttempts)
    : 60;

  let disposed = false;
  let boundSessionId = null;
  let windowOpen = false;
  let closeRequested = false;
  let shellAlive = false;
  let shellGeneration = 0;
  let pendingOpen = false;
  let hostHiddenByUs = false;
  let hostChain = Promise.resolve();
  let openInFlight = null;
  let hostRefreshTimer = null;
  let restoreInFlight = null;
  let restoreRetryTimer = null;
  let restoreTries = 0;
  // 这一次「动作前收主窗」的落定：包装层在真正执行工具前等它（见 settleHostForAction）。
  let preActionReady = null;
  let hideRetryTimer = null;
  let hideRetryTries = 0;
  let stateReading = null;
  let stateReadingSid = null;
  let activeTools = 0;
  let currentAction = null;
  let lastAction = null;
  let assistantText = '';
  let running = false;
  let queueCount = 0;
  let queueItems = [];
  let pendingCount = 0;
  let lastError = '';
  let lastHandoffReason = null;
  let sending = false;
  let stopping = false;
  let queueUpdating = false;
  // 手动「开」只开一次：空窗时不被 idle 立刻收尾；真实动作 / 发送 / 展开 / 切会话后交回正常生命周期。
  let manualHold = false;
  // 这一扇是用户手动「开」的：普通工具活动不要立刻把它收掉（等回合结束 / 展开 / 发送 / 见行动作按原生命周期收）。
  let manualOpen = false;
  // 连续普通工具调用计数：中间有见行动作 / 交接 / 发送 / 切会话就从 0 重新数。
  let otherToolCount = 0;
  // 普通工具连续两次自动还回主窗（交接）后置位：这个回合里再见行动作不再弹小窗抢前台。
  // 但见行重新动作时要允许小窗回来（否则交接之后同一回合的见行全被压掉，小窗就"不见了"），
  // 所以 onToolStart 会清掉它；连续两次普通工具才再还，仍是块状切换。
  let autoMiniSuppressed = false;
  // 用户手动点「展开」：本回合后续见行不抢回小窗，直到新回合（idle/stopped）、切换会话、
  // 或用户手动点「开」。与普通工具自动交接的 autoMiniSuppressed 分开。
  let manualMiniSuppressed = false;
  // 小窗把一条消息交给 DSH 输入框后，Host 可能先翻成 idle 再收下这条消息；
  // 这段宽限期内不急着还主窗，否则提交回执还没回来小窗就被关了。
  let inputSubmitGraceUntil = 0;
  const windowOpenListeners = new Set();

  const safeLog = (message, detail) => {
    try { log(message, detail); } catch { /* 日志失败也不能影响工具 */ }
  };
  const setError = (message) => { lastError = message; };

  function notifyWindowOpen() {
    for (const listener of [...windowOpenListeners]) {
      try {
        listener();
      } catch (error) {
        safeLog('通知小窗输入同步开窗失败', error);
      }
    }
  }

  /** 窗口每次从关到开时通知；返回取消订阅函数。 */
  function onWindowOpen(listener) {
    if (typeof listener !== 'function') return () => {};
    windowOpenListeners.add(listener);
    return () => { windowOpenListeners.delete(listener); };
  }

  // ---------- 宿主窗口：收起/还回串行做，避免“刚还回又收起”时乱序 ----------

  function enqueueHost(task) {
    const next = hostChain.then(task, task);
    hostChain = next.then(() => {}, () => {});
    return next;
  }

  async function hideHostTask() {
    let result;
    try {
      result = await host.hide();
    } catch (error) {
      hostHiddenByUs = false;
      safeLog('收起 DSH 主窗失败', error);
      scheduleHideRetry();
      return;
    }
    if (result?.noop === true && result?.alreadyHidden === true) {
      // 后端记着「收着」的标记且窗口确实最小化着：那是我们（或上一任桥）收的，
      // 归属仍然是我们的 —— 结束/交接时要还回去，不能让人在任务栏里找它。
      hostHiddenByUs = true;
      hideRetryTries = 0;
      stopHideRetry();
      if (!closeRequested) startHostRefresh();
      return;
    }
    if (result?.noop === true) {
      // 没有标记的空操作（旧后端 / 窗口本来就不是我们收的）：不是我们收的，结束时不替人还原。
      hostHiddenByUs = false;
      hideRetryTries = 0;
      stopHideRetry();
      return;
    }
    if (result?.ok === false) {
      hostHiddenByUs = false;
      safeLog('收起 DSH 主窗失败', result);
      scheduleHideRetry();
      return;
    }
    if (result?.ok === true) {
      hostHiddenByUs = true;
      hideRetryTries = 0;
      stopHideRetry();
      if (!closeRequested) startHostRefresh();
      return;
    }
    hostHiddenByUs = false;
    safeLog('收起 DSH 主窗没拿到回执', result);
    scheduleHideRetry();
  }

  async function restoreHostTask() {
    let result;
    try {
      result = await host.restore();
    } catch (error) {
      restoreTries += 1;
      safeLog('恢复 DSH 主窗失败', error);
      scheduleRestoreRetry();
      return;
    }
    if (result?.ok === false) {
      if (result?.error === 'HOST_GONE') {
        // 收起来的那扇窗已经没了（程序关了），没有可还的，也不再重试。
        restoreTries = 0;
        stopRestoreRetry();
        hostHiddenByUs = false;
        safeLog('还主窗：收起来的窗口已经不存在了（HOST_GONE）', result);
        return;
      }
      restoreTries += 1;
      safeLog('恢复 DSH 主窗失败', result);
      scheduleRestoreRetry();
      return;
    }
    if (result?.userRestored === true) {
      // 后端看到窗口已经被用户自己还原：只清了记录，没有抬前台。如实记一笔。
      restoreTries = 0;
      stopRestoreRetry();
      hostHiddenByUs = false;
      safeLog('还主窗：用户已经自己还原了（只清归属，不抢前台）');
      return;
    }
    const noop = result?.noop === true || result?.alreadyRestored === true;
    // ok:true 不等于主窗真回来了：窗口还没可见、或被前台闸门挡回没拿到前台，都要继续还，
    // 不能把归属清掉让主窗留在任务栏上（后端已明确放弃前台时才停）。
    const stillHidden = !noop && result?.visible === false;
    const notForeground = result?.foreground === false && result?.foregroundGaveUp !== true;
    if (stillHidden || notForeground) {
      restoreTries += 1;
      safeLog(stillHidden ? '还主窗：窗口还没可见，稍后重试' : '还主窗：主窗还没回到前台，稍后重试', result);
      scheduleRestoreRetry();
      return;
    }
    restoreTries = 0;
    stopRestoreRetry();
    hostHiddenByUs = false;
    if (result?.foregroundGaveUp === true) {
      safeLog('还主窗：主窗已可见但没抢到前台（后端已放弃），不再重试', result);
    }
  }

  /** 只在窗口开出来之后调；收了就记着（alreadyHidden/noop 不算我们收的）。 */
  function hideHost(forceClosed = false) {
    const restoring = Boolean(restoreInFlight) || Boolean(restoreRetryTimer);
    if (hostHiddenByUs && !restoring) {
      if (!closeRequested) startHostRefresh();
      return Promise.resolve();
    }
    if (hostHiddenByUs && restoring) {
      // 还在还主窗（或排队重试）时又开了新窗：确保最后仍是收起状态，别让还主窗的
      // 结果把新小窗下面的主窗露出来。若这期间又发生交接，任务开头的 guard 会跳过。
      stopRestoreRetry();
      return enqueueHost(async () => {
        if (disposed) return;
        // forceClosed：交接后的新动作（旧壳还在退、窗口状态已翻成关）也要先把主窗收起来。
        if (!forceClosed && (closeRequested || !windowOpen)) return;
        await hideHostTask();
      });
    }
    // 先占位，挡住并发的第二次 hide；失败时任务里会清掉。
    hostHiddenByUs = true;
    return enqueueHost(hideHostTask);
  }

  /** 收起主窗失败后静默重试：桌面一空出来就把主窗收回去，界面上不摆错误。 */
  function stopHideRetry() {
    if (hideRetryTimer) {
      clearTimeout(hideRetryTimer);
      hideRetryTimer = null;
    }
  }

  function scheduleHideRetry() {
    // 交接/关窗/展开后不再收主窗；主窗已经收着就不用试。
    if (disposed || closeRequested || !windowOpen || hostHiddenByUs) return;
    if (hideRetryTimer) return;
    if (hideRetryTries >= hideRetryMaxAttempts) return;
    hideRetryTimer = setTimeout(() => {
      hideRetryTimer = null;
      if (disposed || closeRequested || !windowOpen || hostHiddenByUs) return;
      hideRetryTries += 1;
      void hideHost().catch((error) => safeLog('收起 DSH 主窗失败', error));
    }, hideRetryMs);
    hideRetryTimer.unref?.();
  }

  function restoreHost() {
    if (!hostHiddenByUs) return Promise.resolve();
    stopHideRetry();
    stopHostRefresh();
    if (restoreInFlight) return restoreInFlight;
    stopRestoreRetry();
    restoreTries = 0;
    return runRestoreAttempt();
  }

  function stopRestoreRetry() {
    if (restoreRetryTimer) {
      clearTimeout(restoreRetryTimer);
      restoreRetryTimer = null;
    }
  }

  function runRestoreAttempt() {
    if (restoreInFlight) return restoreInFlight;
    const p = enqueueHost(restoreHostTask);
    restoreInFlight = p;
    p.then(() => {}, () => {}).then(() => {
      if (restoreInFlight === p) restoreInFlight = null;
    });
    return p;
  }

  function scheduleRestoreRetry() {
    if (disposed || !hostHiddenByUs) return;
    // 新动作已经开窗（或正在开）：此时不还主窗；下次交接会重新尝试。
    if (windowOpen && !closeRequested) return;
    const slow = restoreTries >= restoreMaxAttempts;
    if (slow && restoreTries >= restoreMaxAttempts + restoreSlowMaxAttempts) return;
    stopRestoreRetry();
    restoreRetryTimer = setTimeout(() => {
      restoreRetryTimer = null;
      if (disposed || !hostHiddenByUs) return;
      if (windowOpen && !closeRequested) return;
      void runRestoreAttempt();
    }, slow ? restoreSlowRetryMs : restoreRetryMs);
    restoreRetryTimer.unref?.();
  }

  function stopHostRefresh() {
    if (hostRefreshTimer) {
      clearInterval(hostRefreshTimer);
      hostRefreshTimer = null;
    }
  }

  function startHostRefresh() {
    if (hostRefreshTimer || disposed || hostRefreshMs <= 0) return;
    // 续租只认 host.renew（只续 TTL，绝不重新收窗）。旧接线没有 renew 就宁可不续，
    // 也绝不退回 host.hide —— 那个在用户已经把主窗自己还原时会再最小化一次。
    if (typeof host.renew !== 'function') {
      safeLog('续租收起 DSH 主窗已跳过：宿主接线没有 renew（不会退回 hide 重收主窗）');
      return;
    }
    hostRefreshTimer = setInterval(() => {
      if (disposed || !hostHiddenByUs || !windowOpen || closeRequested) return;
      enqueueHost(async () => {
        if (disposed || !hostHiddenByUs || !windowOpen || closeRequested) return;
        let result;
        try {
          result = await host.renew();
        } catch (error) {
          safeLog('续租收起 DSH 主窗失败', error);
          return;
        }
        if (result?.ok === false) {
          // 失败保留归属：这次没续上，TTL 可能先到点；交接时照常去还主窗。
          safeLog('续租收起 DSH 主窗失败', result);
          return;
        }
        if (result?.op !== 'renew') {
          // 回执不是 renew：多半是引擎那半还停在旧版，把内部开关当普通 hideHost 跑了
          // （那一下可能已经又把主窗收走）。绝不再续第二次，也清掉归属不再在交接时动那扇窗，
          // 免得旧后端 restore 还去抢前台。重启 DSH/见行引擎后再确认。
          hostHiddenByUs = false;
          stopHostRefresh();
          stopRestoreRetry();
          safeLog('续租回执不是 renew：引擎或后端不是这一版的（请重启 DSH）；已停止续租，不再碰主窗');
          return;
        }
        if (result.released === true || result.alreadyRestored === true || result.userRestored === true) {
          // 人自己把主窗还原了（或那扇窗已经没了）：账当场清掉。之后交接不再还主窗、不抢前台，
          // 小窗和共享草稿照旧留着。
          hostHiddenByUs = false;
          stopHostRefresh();
          stopRestoreRetry();
          safeLog('DSH 主窗的收起记录已失效（用户自己还原或窗口已关）：停止续租，不再收回、不再抢前台');
        }
      }).catch((error) => safeLog('续租收起 DSH 主窗失败', error));
    }, hostRefreshMs);
    hostRefreshTimer.unref?.();
  }

  // ---------- 打开小窗 ----------

  function openAndHide() {
    if (openInFlight) return openInFlight;
    const p = (async () => {
      let opened = false;
      let failure = '';
      let started = null;
      try {
        started = await shellWindow.open(url());
        opened = started === true || started?.ok === true;
      } catch (error) {
        failure = shortError(error);
        safeLog('打开执行小窗失败', error);
      }
      if (disposed) return;
      if (!opened) {
        windowOpen = false;
        const reason = failure || shortError(started?.error ?? '');
        setError(`执行小窗没打开${reason ? `：${reason}` : '。'}`);
        // 开窗失败了：把刚收的主窗还回去，别让人两头都看不到。
        await restoreHost().catch((error) => safeLog('恢复 DSH 主窗失败', error));
        return;
      }
      if (started && typeof started.exited?.then === 'function') {
        const generation = ++shellGeneration;
        shellAlive = true;
        started.exited.then(
          () => handleShellExit(generation),
          () => handleShellExit(generation),
        );
      } else {
        // 没有退出句柄的旧壳子/测试桩：无法知道何时退，保持原来的立即重开行为。
        shellAlive = false;
      }
      if (closeRequested || !windowOpen) {
        // 打开期间回合已经收尾/已交接：页面自己会按 closeWindow 关，别再把主窗收起来。
        windowOpen = false;
        return;
      }
      await hideHost();
    })();
    openInFlight = p;
    p.then(() => {}, () => {}).then(() => {
      if (openInFlight === p) openInFlight = null;
    });
    return p;
  }

  // ---------- 最近一句 ----------

  async function loadRecentText(sid) {
    if (typeof session.recentAssistantText !== 'function') return;
    let text = '';
    try {
      text = normalizeAssistantText(await session.recentAssistantText(sid), MAX_ASSISTANT_TEXT);
    } catch (error) {
      // 历史文字只是锦上添花：拿不到就用实时事件补，不报错、不影响窗口。
      safeLog('读取最近一句失败', error);
      return;
    }
    if (disposed || boundSessionId !== sid) return;
    if (!assistantText && text) assistantText = text;
  }

  // ---------- 会话状态 / 收尾 ----------

  function handoff(sid, reason) {
    manualHold = false;
    manualOpen = false;
    if (disposed || sid !== boundSessionId || closeRequested) return;
    otherToolCount = 0;
    preActionReady = null;
    closeRequested = true;
    windowOpen = false;
    stopHideRetry();
    currentAction = null;
    running = false;
    lastHandoffReason = reason;
    // 不直接杀壳子：页面下次轮询看到 closeWindow 后自己发 ui:close，壳子再退。
    void restoreHost().catch((error) => safeLog('恢复 DSH 主窗失败', error));
  }

  function refreshState(sid) {
    if (disposed || sid !== boundSessionId || closeRequested || !windowOpen) return Promise.resolve();
    if (stateReading) {
      if (stateReadingSid === sid) return stateReading;
      // 换了会话：等上一次读完再读新的；最多多等一个 3s 超时，不会误关。
      return stateReading.catch(() => {}).then(() => refreshState(sid));
    }
    const p = (async () => {
      let state;
      try {
        state = await session.state(sid);
      } catch (error) {
        if (!disposed && sid === boundSessionId) {
          setError(`${STATE_ERROR_PREFIX}：${shortError(error) || '没有回执'}`);
          safeLog('读取会话状态失败', error);
        }
        return;
      }
      if (disposed || sid !== boundSessionId || closeRequested) return;
      if (lastError.startsWith(STATE_ERROR_PREFIX)) lastError = '';
      if (state && typeof state.running === 'boolean') running = state.running;
      const q = state?.queue;
      queueCount = Array.isArray(q) ? q.length : (typeof q === 'number' ? q : 0);
      queueItems = normalizeQueue(Array.isArray(q) ? q : []);
      pendingCount = Array.isArray(state?.pendingInput) ? state.pendingInput.length : 0;
      // 手动空窗只跳过 idle 收尾；一旦这个会话真的在跑 / 在排队，就交给正常生命周期。
      if (state?.running === true || activeTools > 0 || queueCount > 0) manualHold = false;
      if (pendingCount > 0) {
        handoff(sid, 'input');
        return;
      }
      // 工具还在跑时不收：状态可能还没翻成 running，等工具结束再说。
      // 还有排队项时会紧接着跑下一轮，不能在半路还主窗。
      if (state?.running === false && activeTools === 0 && queueCount === 0
        && now() >= inputSubmitGraceUntil) {
        if (!manualHold) handoff(sid, 'idle');
      }
    })();
    stateReading = p;
    stateReadingSid = sid;
    p.then(() => {}, () => {}).then(() => {
      if (stateReading === p) {
        stateReading = null;
        stateReadingSid = null;
      }
    });
    return p;
  }

  function requestOpen() {
    const alreadyOpen = windowOpen && !closeRequested;
    closeRequested = false;
    windowOpen = true;
    if (!alreadyOpen) {
      hideRetryTries = 0;
      stopHideRetry();
    }
    if (!alreadyOpen) notifyWindowOpen();
    // 先开始收主窗（同步占位、任务排进 hostChain），不等壳子 READY；包装层在真正执行工具前
    // 等这个 promise 落定。即使复用正在开的 openInFlight，也要先收主窗。
    preActionReady = hideHost().catch((error) => safeLog('收起 DSH 主窗失败', error));
    return openAndHide().catch((error) => safeLog('打开执行小窗失败', error));
  }

  function handleShellExit(generation) {
    if (generation !== shellGeneration) return;
    shellAlive = false;
    stopHideRetry();
    if (disposed) return;
    if (pendingOpen) {
      pendingOpen = false;
      // 交接后的新动作一直在等上一扇退干净，现在可以安全地起新窗了。
      void requestOpen();
      return;
    }
    if (!closeRequested && windowOpen) {
      // 用户 Alt+F4 / 壳子崩了：没走交接。主窗不能一直藏着，按窗口关闭收尾。
      if (boundSessionId) {
        handoff(boundSessionId, 'window-closed');
      } else {
        closeRequested = true;
        windowOpen = false;
        void restoreHost().catch((error) => safeLog('恢复 DSH 主窗失败', error));
      }
    }
  }

  // ---------- 工具开始/结束 ----------

  function switchSession(sessionId) {
    boundSessionId = sessionId;
    activeTools = 0;
    assistantText = '';
    lastAction = null;
    queueCount = 0;
    queueItems = [];
    pendingCount = 0;
    lastHandoffReason = null;
    running = false;
    currentAction = null;
    manualHold = false;
    manualOpen = false;
    otherToolCount = 0;
    autoMiniSuppressed = false;
    manualMiniSuppressed = false;
    preActionReady = null;
    void loadRecentText(sessionId).catch((error) => safeLog('读取最近一句失败', error));
  }

  function onToolStart(sessionId, info = {}) {
    if (disposed || !sessionId) return false;
    if (!isMiniAction(info.tool, info.args)) return false;
    if (sessionId === boundSessionId) {
      // 用户手动展开：这一回合别再抢回小窗（新回合 / 切会话 / 手动开才清）。
      if (manualMiniSuppressed) return false;
      // 普通工具自动还主窗后见行重新动作：把小窗要回来。仍是连续两次普通工具才再还，
      // 所以是块状切换，不会一个普通工具就关、下一条见行又弹地来回闪。
      if (autoMiniSuppressed) {
        autoMiniSuppressed = false;
        otherToolCount = 0;
      }
    }

    const switched = boundSessionId !== sessionId;
    if (switched) {
      switchSession(sessionId);
    }
    manualHold = false;
    manualOpen = false;
    otherToolCount = 0;
    lastError = '';
    currentAction = {
      label: summarizeAction(info.tool, info.args),
      tool: String(info.tool),
      action: normalizeAction(info.args),
      at: now(),
    };
    running = true;
    activeTools += 1;

    if (!windowOpen || closeRequested) {
      if (closeRequested && shellAlive) {
        // 上一扇还在退（页面要等下一次轮询才看到 closeWindow）。这时再 spawn 会撞壳子的
        // 互斥体：新进程不报 READY，桥却把 windowOpen 清了，旧窗还留在屏上。等退出再开。
        pendingOpen = true;
        // 旧壳还没退：动作前先把主窗收起来，别让这个动作暴露在主窗下。
        preActionReady = hideHost(true).catch((error) => safeLog('收起 DSH 主窗失败', error));
      } else {
        void requestOpen();
      }
    } else {
      preActionReady = null;
    }
    return true;
  }

  /** 包装层用：这一次见行动作执行前，先等桥把主窗收好（没有要等的就立刻 resolve）。 */
  function settleHostForAction(sessionId) {
    if (!sessionId || sessionId !== boundSessionId) return Promise.resolve();
    return preActionReady || Promise.resolve();
  }

  function onToolEnd(sessionId, info = {}) {
    if (disposed || !sessionId || sessionId !== boundSessionId) return;
    if (!isMiniAction(info.tool, info.args)) return;
    activeTools = Math.max(0, activeTools - 1);
    if (autoMiniSuppressed) return;
    lastAction = {
      label: summarizeAction(info.tool, info.args),
      ok: info.ok !== false,
      code: info.code ?? (isApprovalNeeded(info.output) ? 'NEEDS_APPROVAL' : null),
      at: now(),
      // 只有「桌面被占」这种可等待的情况才带一句人话提示；普通失败仍走界面的「没做成」。
      hint: (info.code ?? null) === 'BUSY_QUEUED' ? busyHintOf(info.output) : null,
    };
    if (activeTools === 0) currentAction = null;
    // 动作结束不关窗；顺手读一次状态，回合真结束了就提前还主窗（页面轮询仍是兜底）。
    void refreshState(sessionId).catch((error) => safeLog('读取会话状态失败', error));
  }

  /**
   * 宿主 session/event 的 tool/call 提醒：绑定会话开始跑普通工具（改程序、读写文件、跑命令等）。
   * 只负责在见行空闲时把用户还回 DSH 主窗；见行动作自己的事件由 onToolStart / onToolEnd 管。
   */
  function onOtherToolCall(sessionId, toolName) {
    if (disposed || !sessionId || sessionId !== boundSessionId) return false;
    if (!windowOpen || closeRequested) return false;
    const name = String(toolName ?? '').trim();
    if (!name || MINI_TOOLS.includes(name)) return false;
    if (activeTools > 0 || queueCount > 0 || manualOpen) return false;
    otherToolCount += 1;
    if (otherToolCount < OTHER_TOOL_HANDOFF_STREAK) return false;
    handoff(sessionId, 'other-tool');
    autoMiniSuppressed = true;
    return true;
  }

  function onApprovalRequired(sessionId) {
    if (disposed || sessionId !== boundSessionId) return;
    handoff(sessionId, 'approval');
  }

  function onAgentStatus(sessionId, status) {
    if (sessionId === boundSessionId && (status === 'idle' || status === 'stopped')) {
      autoMiniSuppressed = false;
      manualMiniSuppressed = false;
    }
    if (disposed || sessionId !== boundSessionId || closeRequested) return;
    if (status === 'running') {
      running = true;
      manualHold = false;
      return;
    }
    if (status === 'idle' || status === 'stopped') {
      void refreshState(sessionId).catch((error) => safeLog('读取会话状态失败', error));
    }
  }

  function onAssistantMessage(sessionId, text) {
    if (disposed || sessionId !== boundSessionId) return;
    const clean = normalizeAssistantText(text, MAX_ASSISTANT_TEXT);
    if (clean) assistantText = clean;
  }

  // ---------- 页面接口 ----------

  /** 手动把当前会话的小窗打开一次（不改自动开关）。 */
  async function openManual(sessionId) {
    if (disposed) return { ok: false, error: 'DISPOSED', message: '小窗已经关了。' };
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return { ok: false, error: 'NO_SESSION', message: '没认准要开小窗的会话。' };
    const switched = boundSessionId !== sid;
    if (switched) {
      if (activeTools > 0) {
        return { ok: false, error: 'BUSY', message: '另一个会话还在执行，等它收尾再开。' };
      }
      switchSession(sid);
    }
    lastError = '';
    if (windowOpen && !closeRequested) {
      // 已经因为自动动作开着时，不改它的收尾节奏；切过来的新会话才由这次手动开窗持住。
      if (switched) {
        manualHold = true;
        manualOpen = true;
        otherToolCount = 0;
      }
      autoMiniSuppressed = false;
      manualMiniSuppressed = false;
      return { ok: true, alreadyOpen: true, open: true };
    }
    manualHold = true;
    manualOpen = true;
    otherToolCount = 0;
    autoMiniSuppressed = false;
    manualMiniSuppressed = false;
    if (closeRequested && shellAlive) {
      pendingOpen = true;
      return { ok: true, pending: true, open: false };
    }
    await requestOpen();
    if (!windowOpen || closeRequested) {
      manualHold = false;
      manualOpen = false;
      return { ok: false, error: 'OPEN_FAILED', message: lastError || '执行小窗没打开。' };
    }
    return { ok: true, open: true };
  }

  /** 当前会话的小窗是不是开着（给三态控件查询，不回传会话 id）。 */
  function isOpenFor(sessionId) {
    return !disposed && Boolean(sessionId) && boundSessionId === sessionId && windowOpen && !closeRequested;
  }

  async function snapshot() {
    if (disposed) {
      return {
        ok: true,
        bound: false,
        closeWindow: false,
        running: false,
        pending: 0,
        queueCount: 0,
        queue: [],
        action: null,
        lastAction: null,
        assistantText: '',
        hostHidden: false,
        error: null,
        reason: null,
      };
    }
    if (boundSessionId && windowOpen && !closeRequested) {
      try {
        await refreshState(boundSessionId);
      } catch (error) {
        safeLog('读取会话状态失败', error);
      }
    }
    // 已经插进当前回合的条目会紧接着执行，不再作为待处理队列展示；
    // 内部 queueCount 仍按全部条目计算，避免还主窗时误判还有活没干完。
    const visibleQueue = queueItems.filter((item) => item.placement !== 'steering');
    return {
      ok: true,
      bound: Boolean(boundSessionId),
      closeWindow: closeRequested,
      running: closeRequested ? false : running,
      pending: pendingCount,
      queueCount: visibleQueue.length,
      queue: visibleQueue,
      action: currentAction ? currentAction.label : null,
      lastAction,
      assistantText,
      hostHidden: hostHiddenByUs,
      error: lastError || null,
      reason: lastHandoffReason,
    };
  }

  async function send(rawText) {
    if (disposed) return { ok: false, error: 'DISPOSED', message: '小窗已经关了。' };
    const text = String(rawText ?? '');
    if (!text.trim()) return { ok: false, error: 'EMPTY', message: '先写点要发的。' };
    if (text.length > MAX_TEXT) return { ok: false, error: 'TOO_LONG', message: `小窗一次最多发 ${MAX_TEXT} 字。` };
    if (!boundSessionId || !windowOpen || closeRequested) {
      return { ok: false, error: 'NOT_BOUND', message: '小窗现在没连着执行中的会话，请回主窗里发。' };
    }
    if (sending) return { ok: false, error: 'BUSY', message: '上一条还在发，稍等。' };
    sending = true;
    const sid = boundSessionId;
    const queued = running || activeTools > 0 || queueCount > 0;
    try {
      const result = await session.sendText(sid, text, { requestId: newRequestId() });
      if (result?.ok === false) {
        const message = `没发出去：${shortError(result.error ?? result.message ?? '没有回执')}`;
        setError(message);
        return { ok: false, error: 'SEND_FAILED', message };
      }
      lastError = '';
      manualHold = false;
      manualOpen = false;
      otherToolCount = 0;
      if (queued) {
        // 运行中发出的这条会排在当前回合后面。留在小窗里，用户才能看到并管理它。
        await refreshState(sid).catch((error) => safeLog('读取会话状态失败', error));
        return { ok: true, queued: true, keepOpen: !closeRequested };
      }
      handoff(sid, 'sent');
      return { ok: true };
    } catch (error) {
      const message = `没发出去：${shortError(error) || '没有回执'}`;
      setError(message);
      safeLog('小窗发送失败', error);
      return { ok: false, error: 'SEND_FAILED', message };
    } finally {
      sending = false;
    }
  }

  async function updateQueue(itemId, action) {
    if (disposed) return { ok: false, error: 'DISPOSED', message: '小窗已经关了。' };
    if (!boundSessionId || !windowOpen || closeRequested) {
      return { ok: false, error: 'NOT_BOUND', message: '小窗现在没连着执行中的会话。' };
    }
    const id = String(itemId ?? '').trim();
    if (!id) return { ok: false, error: 'BAD_ITEM', message: '没认准是哪一条排队。' };
    const rawKind = action === 'remove' || action === 'steer' || action === 'edit'
      ? action
      : action?.kind;
    const kind = rawKind === 'remove' || rawKind === 'steer' || rawKind === 'edit' ? rawKind : '';
    if (!kind) return { ok: false, error: 'BAD_ACTION', message: '这条操作不支持。' };
    let payload = { kind };
    if (kind === 'edit') {
      let text = '';
      if (typeof action?.text === 'string') text = action.text;
      else if (Array.isArray(action?.content)) {
        text = action.content
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n');
      }
      if (!text.trim()) return { ok: false, error: 'EMPTY_EDIT', message: '编辑内容不能是空的。' };
      payload = { kind: 'edit', content: [{ type: 'text', text }] };
    }
    if (typeof session.updateQueue !== 'function') {
      return { ok: false, error: 'UNSUPPORTED', message: '当前宿主还不能改排队，请到主窗处理。' };
    }
    if (queueUpdating) return { ok: false, error: 'BUSY', message: '正在处理这一条，稍等。' };
    if (kind === 'steer' && !running) {
      return { ok: false, error: 'NOT_RUNNING', message: '现在没在运行，不能插话。' };
    }
    queueUpdating = true;
    const sid = boundSessionId;
    try {
      const result = await session.updateQueue(sid, id, payload);
      if (result?.ok === false) {
        const message = `没改成：${queueError(result.error ?? result.message ?? '没有回执')}`;
        setError(message);
        return { ok: false, error: 'QUEUE_FAILED', message };
      }
      lastError = '';
      await refreshState(sid).catch((error) => safeLog('读取会话状态失败', error));
      return { ok: true };
    } catch (error) {
      const message = `没改成：${queueError(error)}`;
      setError(message);
      safeLog('小窗队列操作失败', error);
      return { ok: false, error: 'QUEUE_FAILED', message };
    } finally {
      queueUpdating = false;
    }
  }

  /** 把当前所有“排队中”的条目一次改成插话；任何一条失败都如实回报已改成功的数量。 */
  async function steerQueued() {
    if (disposed) return { ok: false, error: 'DISPOSED', message: '小窗已经关了。' };
    if (!boundSessionId || !windowOpen || closeRequested) {
      return { ok: false, error: 'NOT_BOUND', message: '小窗现在没连着执行中的会话。' };
    }
    if (typeof session.updateQueue !== 'function') {
      return { ok: false, error: 'UNSUPPORTED', message: '当前宿主还不能改排队，请到主窗处理。' };
    }
    if (!running) return { ok: false, error: 'NOT_RUNNING', message: '现在没在运行，不能插话。' };
    const queued = queueItems.filter((item) => item.placement === 'queued' && item.id);
    if (!queued.length) return { ok: false, error: 'NO_QUEUE', message: '现在没有可插话的排队项。' };
    if (queueUpdating) return { ok: false, error: 'BUSY', message: '正在处理排队，稍等。' };
    queueUpdating = true;
    const sid = boundSessionId;
    let done = 0;
    try {
      for (const item of queued) {
        try {
          const result = await session.updateQueue(sid, item.id, { kind: 'steer' });
          if (result?.ok === false) {
            const message = `已插话 ${done} 条，后面没改成：${queueError(result.error ?? result.message ?? '没有回执')}`;
            setError(message);
            return { ok: false, error: 'QUEUE_FAILED', message, count: done };
          }
          done += 1;
        } catch (error) {
          const message = `已插话 ${done} 条，后面没改成：${queueError(error)}`;
          setError(message);
          safeLog('小窗全部插话失败', error);
          return { ok: false, error: 'QUEUE_FAILED', message, count: done };
        }
      }
      lastError = '';
      await refreshState(sid).catch((error) => safeLog('读取会话状态失败', error));
      return { ok: true, count: done };
    } finally {
      queueUpdating = false;
    }
  }

  /** 小窗刚把提交交给 DSH 输入框：宽限期内不要因为状态暂时空闲就还主窗。 */
  function noteInputSubmit(ms) {
    const wait = Number(ms);
    if (!Number.isFinite(wait) || wait <= 0) return;
    inputSubmitGraceUntil = Math.max(inputSubmitGraceUntil, now() + wait);
    manualHold = false;
  }

  async function stop() {
    if (disposed) return { ok: false, error: 'DISPOSED', message: '小窗已经关了。' };
    if (!boundSessionId || !windowOpen || closeRequested) {
      return { ok: false, error: 'NOT_BOUND', message: '小窗现在没连着执行中的会话。' };
    }
    if (stopping) return { ok: false, error: 'BUSY', message: '正在停，稍等。' };
    stopping = true;
    const sid = boundSessionId;
    try {
      let result;
      let failure = null;
      try {
        result = await session.cancel(sid);
      } catch (error) {
        failure = error;
      }
      if (failure || result?.ok === false) {
        // 已经空闲/冷掉的会话 cancel 会报找不到：再读一次状态，确实停了就按已停处理。
        let state = null;
        try { state = await session.state(sid); } catch { /* 读不到就报原错误 */ }
        if (state && state.running === false) {
          handoff(sid, 'stopped');
          return { ok: true, alreadyIdle: true };
        }
        const detail = shortError(failure ?? result?.error ?? result?.message ?? '没有回执');
        const message = `没停成：${detail}`;
        setError(message);
        if (failure) safeLog('小窗停止失败', failure);
        return { ok: false, error: 'STOP_FAILED', message };
      }
      lastError = '';
      handoff(sid, 'stopped');
      return { ok: true };
    } catch (error) {
      const message = `没停成：${shortError(error) || '没有回执'}`;
      setError(message);
      safeLog('小窗停止失败', error);
      return { ok: false, error: 'STOP_FAILED', message };
    } finally {
      stopping = false;
    }
  }

  async function expand() {
    if (disposed) return { ok: true };
    if (boundSessionId) {
      handoff(boundSessionId, 'expand');
    } else {
      manualHold = false;
      manualOpen = false;
      closeRequested = true;
      windowOpen = false;
      void restoreHost().catch((error) => safeLog('恢复 DSH 主窗失败', error));
    }
    // 手动展开：这一回合后续见行不抢回小窗（普通工具自动交接的 autoMiniSuppressed 分开）。
    manualMiniSuppressed = true;
    return { ok: true };
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    stopHostRefresh();
    stopHideRetry();
    closeRequested = true;
    windowOpen = false;
    pendingOpen = false;
    shellAlive = false;
    shellGeneration += 1;
    manualHold = false;
    manualOpen = false;
    otherToolCount = 0;
    autoMiniSuppressed = false;
    manualMiniSuppressed = false;
    preActionReady = null;
    const hadHost = hostHiddenByUs;
    boundSessionId = null;
    currentAction = null;
    lastAction = null;
    if (hadHost) {
      stopRestoreRetry();
      void runRestoreAttempt();
    }
    try { await hostChain; } catch { /* 清理不抛 */ }
  }

  return {
    onToolStart,
    onToolEnd,
    onOtherToolCall,
    settleHostForAction,
    onApprovalRequired,
    onAgentStatus,
    onAssistantMessage,
    snapshot,
    send,
    updateQueue,
    steerQueued,
    noteInputSubmit,
    stop,
    expand,
    openManual,
    isOpenFor,
    onWindowOpen,
    dispose,
    // 测试/诊断只读：不改变状态。
    get boundSessionId() { return boundSessionId; },
    get windowOpen() { return windowOpen; },
    get hostHiddenByUs() { return hostHiddenByUs; },
  };
}
