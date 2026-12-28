/**
 * run-act.mjs —— `act` 通道的执行体（0.19.0 抽取第三步）。
 *
 * 内容**原样搬**自 `src\index.js`（0.18.1）：`runAct`（含 status / find / element_at / flow / wait /
 * 写动作的验证与 Esc 门禁）与 `MUTATING`。宿主无关 —— 它自己不看屏幕，只调状态、引擎、采集和
 * core\act-helpers.mjs 的派发/判据。详见 docs\独立执行端-MCP-设计.md §2.2。
 */
import { clearLatch, STOPPED_CODE } from '../engine/esc.mjs';
import { prewarm, verifyChange } from '../verify.mjs';
import {
  ACTIONS,
  attachValues,
  checkExpect,
  dispatchAct,
  elevationNotice,
  fmtStepLabel,
  judgeValue,
  parseExpect,
  readValueWitness,
  readbackState,
  readbackText,
  renderAction,
  renderFind,
  renderMsaa,
  repoStats,
} from './act-helpers.mjs';
import { withDesktopLease, desktopBusyText, desktopLeaseStatus, ownerLine, ownerIdentity } from './desktop-lease.mjs';
import { nearestNamedAncestor } from './point-gate.mjs';
import { blockersText, escAcceptInjected, getEngine, getSee, HINTS, readStop, short, stoppedText, touchIdle, windowTarget } from './exec.mjs';
import { parseWindowId } from './window-id.mjs';
import { partialOf } from './partial.mjs';
import { approvalText, classifyAction } from './policy.mjs';
import { clearHandover, handoverAfterOf, handoverText, noteActOutcome } from './handover.mjs';
import { createLearner, learnedText, LEARN_DEFAULT_MS, LEARN_MAX_MS, saveLearned } from './learn.mjs';
import {
  checkWriteScreenRev,
  decorateObservation,
  probeUia,
  rebindScreenRev,
} from './screen-rev.mjs';

/** 会改变屏幕的动作（只有这些才值得验证）。 */
// 会改屏幕的动作：动作前后看一眼，回答「变了没有、变在哪块」。launch 也算 —— 新窗口出现是最常见的变化。
// 2026-12-14：`performAction` 也在改界面状态（toggle / expand / setValue 都会动），
// 所以同样进 Esc 闸门与「值得看一眼」的名单；`listActions` 只读，**不**在这里。
export const MUTATING = new Set(['click', 'type', 'grid', 'pick', 'key', 'scroll', 'drag', 'close', 'launch', 'activate', 'performAction']);

/**
 * 2026-12-25 · P0 screenRev：这些写动作**不看当前画面**（目标是程序/窗口本身，不是屏幕上的元素）。
 * 不带 rev 时不做自动 fence —— 之前看过的一屏跟「要不要开记事本 / 关这扇窗 / 抬这个窗」无关；
 * 否则 p1 台架「观察 OCR 测试窗 → 关掉探针 → launch 记事本」会被误判成 STALE_SCREEN。
 * 调用方显式给 screenRev 时仍然照核（他自己断言了「画面还是那一版」）。
 */
const SCREEN_INDEPENDENT = new Set(['launch', 'close', 'activate']);

/**
 * 2026-12-25 · P0 screenRev：这几个只读动作算「看了一屏」——成功后把画面身份发成一版 rev 挂进回执。
 * 其余只读（status / clipboardRead / processes）不看画面，`wait` 只等不看不发 rev（成功则重绑 fence）。
 */
const SCREEN_OBSERVE = new Set(['find', 'msaa', 'element_at', 'elementValue', 'listActions', 'listWindows']);

/**
 * 2.26.x（未发版）权限前置硬拦截：这些动作会真的把输入/操作发给目标窗口。
 * 目标进程权限比见行高时，在派发**之前**就整条停住（不点击、不重试），回 ELEVATION_REQUIRED。
 * launch / activate 不在此列：launch 有自己的后置权限警告，activate 只抬窗、不发输入。
 */
const ELEVATION_GUARDED = new Set(['click', 'type', 'grid', 'pick', 'key', 'scroll', 'drag', 'close', 'performAction']);

/**
 * 这次动作**默认**要不要顺手验证（0.86.0 · C4）。
 *
 * 为什么改默认：每步验证要多等一个 `verifyMs` 窗口（原来 700 ms，实测动作整体 1.7 s），
 * 一场 40 步就是半分钟以上，而多数时候「点没点中」下一步的 `see`/回执本来就看得出来。
 * 所以 `verifyByDefault` 默认翻成关（`verifyMs` 700 → 350），**但有两类仍然默认验**：
 *   ① 盲坐标点击 —— 没有 id / name / ocr 锚点，只给 `x`/`y`：这一下全靠截图坐标，点空的风险最高
 *      （2026-11-20 同题对比里 37 次 WINDOW_MISMATCH 多数是这种）；
 *   ② 显式 `verify:true` —— 模型说要看就照看。
 * 显式 `verify:false` 永远优先（批量填表时它就是要省掉这一步）。
 */
export function verifyDefault(action, args, settings) {
  if (action === 'click' && isBlindPoint(args)) return true;
  return settings?.verifyByDefault === true;
}

/** 只给了坐标、没有任何锚点（id / name / ocr / selector）的点击。 */
export function isBlindPoint(args) {
  const hasAnchor = Boolean(args?.id || args?.name || args?.ocr || args?.selector);
  const hasPoint = Number.isFinite(Number(args?.x)) && Number.isFinite(Number(args?.y));
  return !hasAnchor && hasPoint;
}

/**
 * 这次动作「该在哪扇窗里发生」的屏幕矩形 —— 变化区只认这块。
 *
 * 为什么要有（2026-11-14 P1-2 偶发红）：`pickChange()` 按「变了的格子最多」挑主变化，
 * 屏幕上永远有别人在动（托盘图标闪、时钟跳），撞上就能把无关的一小块抬成主变化，
 * 于是 `expect` 报 outside-change。这里把目标窗口矩形交给 `verifyChange`，
 * 变化区落在窗外就不算这次动作引起的变化（并如实披露「变的是别处」）。
 *
 * ⚠ 必须**在动作之前**从引擎问，不能从回执里捞：`type` / `key` 的返回里没有
 * `window`/`element`/`target` 任何一个字段（2026-11-14 实测），从回执捞永远是 null。
 *
 * 取不到不编：宁可返回 null（退回整屏口径），也不拿猜的矩形去筛。
 * @returns {Promise<{x:number,y:number,w:number,h:number}|null>}
 */
async function resolveTargetRect(engine, target, args) {
  /**
   * 拿「这次动作该落在哪块」的屏幕矩形，供变化区过滤用。
   *
   * 三条来源，按可靠性排（0.27.3，2026-11-14）：
   *   ① 动作带的元素 id → `elementById`（最贴，但元素可能过期）
   *   ② 桌面上的顶层窗口 → 按 hwnd / pid 认（`find scope:desktop`，稳定）
   *   ③ 引擎跟踪的窗口 id 里的 hwnd
   *
   * ⚠ 一次都不能返回 null：返回 null 就等于关掉过滤，窗外的托盘闪动又会被当成
   * 这次动作的变化（实测 P1-2 仍有 3/20 红就是这个原因）。
   */
  const pick = (r) => (r && Number(r.w) > 0 && Number(r.h) > 0
    ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) }
    : null);
  /**
   * ⚠ 顺序是「**窗口**优先、元素兜底」，不是元素优先（0.27.3，2026-11-14）。
   *
   * 为什么：一次输入连带的变化不止在输入框里 —— 标题栏的「*」未保存标记、状态栏字符计数、
   * 窗口边框重绘。用元素矩形当范围就必须外扩，而外扩量很难拿捏：小了漏掉标题栏（实测
   * 4/20 红：变化区 (324,48,581×16) 是标题栏，被当成窗外），大了把屏幕底部任务栏圈进来
   * （实测 3/20 红：托盘的 (371,1360,1316×80) 被当成窗口内）。窗口矩形正好覆盖全部，
   * 也不会越过窗口把任务栏算进来。
   */
  // ① 顶层窗口（按 hwnd / pid）
  try {
    const tracked = engine.trackedWindow?.() ?? null;
    const hwnd = Number(target?.nativeWindowHandle) > 0
      ? Number(target.nativeWindowHandle)
      : Number(tracked?.nativeWindowHandle);
    const pid = Number(target?.processId) > 0 ? Number(target.processId) : Number(tracked?.processId);
    if (hwnd > 0 || pid > 0) {
      const found = await engine.find({ scope: 'desktop', controlType: 'Window', maxResults: 120 });
      const items = Array.isArray(found?.items) ? found.items : [];
      const windows = items.map((w) => ({ w, r: pick(w?.rect) })).filter((x) => x.r);
      const byHwnd = hwnd > 0 ? windows.find((x) => Number(x.w?.nativeWindowHandle) === hwnd) : null;
      const byPid = byHwnd ?? (pid > 0 ? windows.find((x) => Number(x.w?.processId) === pid) : null);
      if (byPid) return byPid.r;
    }
  } catch { /* 枚举失败往下走 */ }
  // ② 引擎跟踪到的窗口 id 里的 hwnd（`uia:hwnd:<n>:pid:<m>`）
  try {
    const tracked = engine.trackedWindow?.() ?? null;
    const m = /hwnd:(\d+)/.exec(String(tracked?.id ?? ''));
    if (m) {
      const found = await engine.find({ scope: 'desktop', controlType: 'Window', maxResults: 120 });
      const hit = (found?.items ?? []).find((w) => Number(w?.nativeWindowHandle) === Number(m[1]));
      const r = pick(hit?.rect);
      if (r) return r;
    }
  } catch { /* 往下走 */ }
  // ③ 元素矩形兜底（元素过期时前两步会成功；这里只覆盖「拿不到窗口」的极端情况）
  try {
    if (args?.id) {
      const el = await engine.elementById?.(args.id);
      const hit = pick(el?.rect);
      if (hit) return hit;
    }
  } catch { /* 最后也没取到 */ }
  return null;
}

/**
 * 桌面租约门（0.52.0）：同一台机器同一时刻只许一个进程驱动键鼠。
 *
 * 只有**会动手**的动作才排队：写动作 + `flow`（里面是写动作）。
 *   · `status` / `arm` 查状态、放监听，不该因为别人在用就查不了；
 *   · `find` / `element_at` / `wait` / `focused_element` 只读 UIA，不派发输入、不改前台（录屏教学每 350 ms
 *     采一拍，要是也排队就会把整个录制卡住）。
 * 拿不到锁时回 `BUSY_QUEUED`（不是动作失败）—— 这时**一步都没动**，模型应该等或收手，而不是重试一遍。
 */
// 2026-12-14：`listActions` 只读 UIA 属性（不发键鼠、不碰前台），跟 find 同级，直接放行。
// 2.20.0 的 `elementValue` 同理（只读一次 ValuePattern），也放行 —— 录屏教学那种每 350 ms 采一拍的场景
// 最需要它，排队等租约等于把采样卡住。
const ACT_LEASE_EXEMPT = new Set(['status', 'arm', 'find', 'element_at', 'wait', 'focused_element', 'learn', 'listActions', 'elementValue']);

/** 调用方的名字（没报就是空串 = 人 / 无名入口）。 */
function callerName(ctx) {
  return ctx && typeof ctx.owner === 'string' ? ctx.owner.trim().slice(0, 60) : '';
}

/** 执行一次 act（不含重试）：Esc 归属 + 桌面租约 + BUSY_QUEUED 折成回执。 */
async function runActOnce(state, settings, args, ctx = null) {
  const action = String(args?.action ?? '');
  // P0 screenRev（2026-12-25）：写动作派发前核对画面版本 —— 显式 screenRev 或上次观察自动绑的 fence。
  // 放在租约门之前只是少占一次队列：探针只读 UIA/指纹，不发键鼠；对不上就整条停住（STALE_SCREEN，一个键都不发）。
  if (MUTATING.has(action)) {
    const refusal = await checkWriteScreenRev({
      state,
      surface: 'uia',
      action,
      rev: args.screenRev,
      autoFence: !SCREEN_INDEPENDENT.has(action),
      probe: () => probeUia(getEngine(state, settings)),
    });
    if (refusal) return { result: refusal, thrown: null };
  }
  let result = null;
  let thrown = null;
  try {
    if (ACT_LEASE_EXEMPT.has(action)) {
      result = await runActCore(state, settings, args, ctx);
    } else {
      // ④ Esc 归属：这一步是谁在动手，记在 state 上 —— 人被 Esc 停掉的是「当前动手的这条会话」。
      state.actingOwner = callerName(ctx);
      try {
        result = await withDesktopLease({
          tool: 'act',
          action,
          owner: ownerLine('见行 act', ctx),
        ownerKey: ownerIdentity(ctx),
          mode: settings?.desktopLease,
          waitMs: settings?.desktopLeaseWaitMs,
          idleMs: settings?.desktopLeaseIdleMs,
        }, () => runActCore(state, settings, args, ctx));
      } catch (error) {
        if (error?.code !== 'BUSY_QUEUED') throw error;
        result = {
          text: `act ✗ BUSY_QUEUED · ${desktopBusyText(error)}`,
          meta: { ok: false, error: 'BUSY_QUEUED', holder: error.holder ?? null },
        };
      }
    }
  } catch (error) {
    thrown = error;
  }
  return { result, thrown };
}

/** 从窗口列表里挑「同一个程序、当前还在的那扇窗」。纯函数（台架拿假列表就能钉死，不用真桌面）。 */
export function pickRetarget(args, windows) {
  const list = Array.isArray(windows) ? windows : [];
  const srcId = String(args?.windowId ?? args?.id ?? '');
  let pid = Number(args?.pid ?? args?.processId) || 0;
  if (!(pid > 0)) pid = parseWindowId(srcId)?.pid ?? 0;
  if (!(pid > 0)) return null;
  const samePid = list.filter((w) => Number(w?.processId) === pid && Number(w?.nativeWindowHandle) > 0);
  if (!samePid.length) return null;
  // 后端按 z 序给窗口：同一个 pid 的第一个就是它当前最前面的那扇 —— 不按标题猜，猜错就是点错窗。
  const hit = samePid[0];
  const hwnd = Number(hit.nativeWindowHandle);
  return { hwnd, pid, windowId: `uia:hwnd:${hwnd}:pid:${pid}`, title: String(hit.title ?? '') };
}

async function listWindowRows(state) {
  try {
    const found = await state.engine?.find?.({ scope: 'desktop', controlType: 'Window', maxResults: 200 });
    return Array.isArray(found?.items) ? found.items : [];
  } catch {
    return [];
  }
}

export async function runAct(state, settings, args, ctx = null) {
  let { result, thrown } = await runActOnce(state, settings, args, ctx);
  // 窗口句柄变了（1.1.33 · R5）：程序里关掉重开 / 引擎重启后，旧的 `uia:hwnd:…` 会一路
  // WINDOW_NOT_FOUND —— 但那扇窗还在，只是换了句柄。认得是同一个 pid 就按它重新认一次当前前窗，
  // 只重试一次，成功时在回执里注明「用的不是原来那个句柄」。
  const code = String(thrown?.code ?? result?.meta?.error ?? '');
  if (code === 'WINDOW_NOT_FOUND') {
    const fix = pickRetarget(args, await listWindowRows(state));
    if (fix) {
      const retry = await runActOnce(state, settings, { ...args, windowId: fix.windowId, __retargeted: true }, ctx);
      if (retry.thrown === null && retry.result?.meta?.ok !== false) {
        result = {
          ...retry.result,
          text: `${retry.result?.text ?? ''}\n· 窗口句柄变了（旧 id 已失效）：按 pid ${fix.pid} 重新认到${fix.title ? `「${fix.title}」` : '那扇窗'} ${fix.windowId}，这次用的是新句柄。`,
        };
        thrown = null;
      }
    }
  }
  return decorateActOutcome(state, settings, args, applyHandover({ state, settings, args, ctx, result, error: thrown }));
}

/**
 * P0 screenRev（2026-12-25）：出口处统一「观察 → 发 rev / 写成功 → 重绑 fence」。
 * 放在 runAct 出口而不是各动作里：flow 的步骤也走 runAct，跨步天然拿到最新观察的 rev；
 * 出错/被拒（meta.ok === false）不重绑 —— 那一步可能把界面弄变了一半，下一步本来就该重看。
 */
async function decorateActOutcome(state, settings, args, result) {
  try {
    const action = String(args?.action ?? '').trim();
    if (!result || typeof result !== 'object' || action === 'flow') return result;
    if (result.meta && result.meta.ok === false) return result;
    const engine = state.engine ?? getEngine(state, settings);
    if (SCREEN_OBSERVE.has(action)) {
      return await decorateObservation({ state, surface: 'uia', action, result, probe: () => probeUia(engine) });
    }
    if (action === 'wait') {
      await rebindScreenRev({ state, surface: 'uia', probe: () => probeUia(engine) });
      return result;
    }
    if (MUTATING.has(action)) {
      await rebindScreenRev({ state, surface: 'uia', probe: () => probeUia(engine) });
    }
    return result;
  } catch {
    return result;
  }
}

/**
 * 试错 N 次就交给人（0.65.0）。
 *
 * 为什么放在**出口**而不是每个动作里：这是「跨调用」的判断（同一个步骤第几次没成），
 * 只有包在 runAct 外面才看得到整串调用；放进具体动作里就得在每个动作里各复制一遍。
 *
 * 不打乱正常回执：没到阈值时原样返回，只在连试 2 次时提醒一句「下一次就该停」。
 */
function applyHandover({ state, settings, args, ctx, result, error }) {
  // 2.26.x：权限不够是「停下来向用户要管理员权限」，不是试错。既不记连试次数，
  // 也不给回执补「再失败就交给人」—— 那句话会把处置引到请人手动点上去。
  if (result?.meta?.error === 'ELEVATION_REQUIRED' || error?.code === 'ELEVATION_REQUIRED') {
    if (error) throw error;
    return result;
  }
  const action = String(args?.action ?? '');
  const after = handoverAfterOf(settings?.handoverAfter ?? 3);
  let note;
  try {
    note = noteActOutcome({ owner: callerName(ctx), action, args, result, error, after });
  } catch {
    // 记账自己出错绝不能把一次正常调用带崩
    if (error) throw error;
    return result;
  }
  if (!note || !note.count) {
    if (error) throw error;
    return result;
  }
  if (!note.handedOver) {
    if (error) throw error;
    // 还没到阈值：补一句提醒（不改变 ok/失败语义）
    if (result && typeof result.text === 'string' && note.count >= 2) {
      return { ...result, text: `${result.text}\n· 这一步已经连试 ${note.count} 次没成；再失败就停下交给人（阈值 ${after}）。` };
    }
    return result;
  }
  const detail = String(error?.message ?? result?.meta?.detail ?? '').slice(0, 200);
  const step = `${action}${args?.name ? `「${args.name}」` : args?.ocr ? `「${args.ocr}」` : args?.id ? ` ${args.id}` : ''}`;
  return {
    text: handoverText({
      count: note.count,
      limit: after,
      step,
      lastCode: note.lastCode,
      detail,
      tries: note.tries ?? [],
    }),
    meta: {
      ok: false,
      error: 'STEP_HANDOVER',
      handover: { count: note.count, limit: after, signature: note.signature, lastError: note.lastCode },
      previous: result?.meta ?? null,
    },
  };
}

async function runActCore(state, settings, args, ctx = null) {
  const action = args.action;

  // status 不能顺手把引擎/采集建起来 —— 查状态本身不该有副作用。
  if (action === 'status') {
    const lines = [`引擎：${state.engine ? '已创建' : '未创建'} · 超时 ${settings.engineTimeoutMs}ms`];
    // 「人手」那一行的机器可读副本（B2）：回执给人看，meta 给程序对账，两条同源。
    const statusHuman = { idleMs: null, humanTyping: null };
    if (state.engine) {
      const engineStatus = state.engine.status();
      const ov = engineStatus.overlay ?? {};
      const hint = engineStatus.lastHint;
      const hintText = hint ? (hint.ok ? `最近一次已画（${hint.ms ?? '?'}ms）` : `最近一次没画：${short(hint.error, 40)}`) : '还没画过';
      lines.push(`提示层：${ov.running ? `在跑 pid ${ov.pid} · 已画 ${ov.paints} 次${ov.visible ? ' · 当前显示中' : ''}` : '进程未起'} · ${ov.enabled ? '开关开' : '开关关'} · ${settings.overlay ? '本次配置开' : '本次配置关'} · ${hintText}`);
      const cached = engineStatus.lastFrame;
      const live = await state.engine.overlayStatus?.();
      const fr = live?.frame && Number(live.frame.w) > 0
        ? { frame: live.frame, followed: live.followed === true, frameHwnd: cached?.frameHwnd ?? null }
        : cached;
      if (fr && fr.frame) {
        const where = `${fr.frame.x},${fr.frame.y} ${fr.frame.w}×${fr.frame.h}`;
        lines.push(fr.followed
          ? `蓝框：跟着窗口画 · ${where}${fr.frameHwnd ? `（hwnd ${fr.frameHwnd}）` : ''}`
          : `蓝框：整屏框（这次没有可跟踪的窗口：没给 windowId / 窗口已关或最小化 / allowForeignWindow 点别家）· ${where}`);
      }
    } else {
      lines.push(`提示层：${settings.overlay ? '开' : '关'} · 蓝框 ${settings.overlayTtlMs}ms（第一次写动作时起进程）`);
    }
    if (state.see) {
      const st = state.see.status();
      lines.push(`采集：${st.running ? '在跑' : '停着'} · ${st.quality} 档 · ${st.frames} 帧`);
      lines.push(`屏幕：${st.screen ? `${st.screen.w}×${st.screen.h}` : '未知'}`);
    } else {
      lines.push('采集：未启动（第一次 act 带验证或调 see 时才起）');
    }
    {
      // 元素仓库：命中率高说明「按名字点」确实省下了 find；全 miss 说明界面在变或名字不对。
      const repo = repoStats();
      lines.push(`元素仓库：${repo.live} / ${repo.size} 条有效 · 命中 ${repo.hits} 次`);
    }
    // Esc 断开控制的状态：模型靠它判断「现在能不能动」
    const latch = readStop(state, settings);
    const escState = state.engine?.status?.()?.overlay?.esc;
    const escText = settings.esc
      ? (escState
        ? `${escState.hooked ? '钩子已装' : '钩子未装'} · ${escState.armed ? '监听中' : '未监听'} · 按过 ${escState.stops ?? 0} 次`
        : '监听进程未起（下一个写动作时自动起）')
      : '配置里关了';
    const bannerText = !settings.overlay
      ? '关（提示层关）'
      : (settings.escBannerMs ? `每次动作后续 ${Math.round(settings.escBannerMs / 1000)}s` : '关');
    lines.push(`Esc 断开控制：${escText} · 屏幕横幅 ${bannerText} · ${latch ? '**当前已断开**（写动作会被拒，用户下一条消息或 act arm 恢复）' : '当前正常'}`);
    {
      // 桌面租约（0.52.0 ⑤）：模型要知道「现在是不是我在用这张桌子」—— 不然它只会看到 BUSY_QUEUED
      // 却不知道是谁挡着、该等多久。这里与「收回桌面」按钮读的是同一份状态。
      const lease = desktopLeaseStatus();
      if (lease.enabled === false) {
        lines.push('桌面租约：关（SEEACT_DESKTOP_OFF=1，不排队）');
      } else {
        const h = lease.holder;
        const who = h ? `${h.owner || `pid:${h.pid}`} 正在用（${h.tool || '桌面'}${h.action ? ` ${h.action}` : ''}）${lease.mine ? ' · 本进程' : ''}` : '空着';
        const queued = Number(lease.queued) > 0 ? ` · 排队 ${lease.queued} 位` : '';
        lines.push(`桌面租约：${who}${queued}${lease.enabled ? '' : '（已关）'}`);
        // 看门狗（2.6.1）：卡住的调用被强放过 —— 必须说出来，否则模型只会看到「空着」，
        // 然后原样重试那个早就卡死的动作。只在最近 10 分钟内有记录时说一句。
        const forced = lease.watchdog?.lastForced;
        if (forced) {
          const age = Date.now() - Date.parse(String(forced.at));
          if (Number.isFinite(age) && age >= 0 && age <= 600_000) {
            const who2 = forced.holder?.tool ? `${forced.holder.tool}${forced.holder.action ? ` ${forced.holder.action}` : ''}` : '某次调用';
            lines.push(`看门狗：上次 ${who2} 握住超过 ${Math.round(Number(forced.afterMs) / 1000)} 秒没返回，${Math.round(age / 1000)} 秒前已强行放开 —— 那一步的调用方可能还挂着，**别再原样重试**，先看它卡在哪。`);
          }
        }
        if (state.stoppedOwner) lines.push(`Esc 停止归属：${state.stoppedOwner}（只有它能 act arm；别人 arm 会被拒）`);
      }
    }
    {
      // 模态守卫（P0-1）：每个写动作发真实输入前，后端都会查「同进程有没有模态窗把目标禁用」。
      // 有就拒发并说清是谁挡着 —— 这行的作用是让「点了没反应」当场有被告，而不是十分钟后靠猜。
      const last = state.lastBlockers;
      lines.push(last
        ? `模态守卫：写动作前查同进程模态窗 · **最近一次挡路了**（${last.action}）：${last.text}`
        : '模态守卫：写动作前查同进程模态窗 · 本次会话还没遇到挡路');
    }
    // 宿主窗口回执接在这里：同一次往返里还捎着「人手空闲」（B2，见下面的「人手」行），
    // 不为了那个数再和后端说一次话。
    let hs = null;
    {
      // 宿主窗口（0.62.0）：收着的时候必须说清「还有多久自动还原」—— 人看不见自己那扇窗，
      // 唯一能依靠的就是这一行；没收着就一句话带过，不占版面。
      let hostText = '宿主窗口：未查（后端没起，没收着）';
      if (state.engine) {
        try {
          hs = await state.engine.hostState();
          if (hs?.backend === 'cold') hostText = '宿主窗口：没收着（后端没起）';
          else if (hs?.hidden) {
            const secs = (ms) => `${Math.max(0, Math.round(Number(ms) / 1000))} s`;
            hostText = `宿主窗口：**收着**（已收 ${secs(hs.hiddenForMs)}${Number(hs.remainingMs) >= 0 ? ` · 还有 ${secs(hs.remainingMs)} 自动还原` : ''}${hs.title ? ` · 「${short(hs.title, 28)}」` : ''}）`;
          } else {
            hostText = `宿主窗口：没收着${hs?.startupRestored ? '（上次退出前收着的，这次启动时已自动还原）' : ''}${hs?.hostAutoRestored?.ok ? '（刚把到点的旧收起自动还原了）' : ''}`;
          }
        } catch (error) {
          hostText = `宿主窗口：查不到（${short(String(error?.message ?? error), 60)}）`;
        }
      }
      lines.push(hostText);
    }
    {
      // 人手空闲（B2）：`USER_TYPING` 是要**先撞一下**才知道的；这个数是它的「事前版」——
      // 模型读一眼就知道现在该不该动手，比被拒一次再等人安静便宜。
      //
      // 数从后端来（`host_window` status 顺带捎回）：后端进程里 `GetLastInputInfo` 早就编译好了，
      // 而 Node 侧 `core\idle.mjs` 的探针每次冷起要 2–5 s 编译 C# —— 查状态不该花这个钱。
      // 后端一并捎回低层输入钩子的读数（`inputWatch`）：它数的是**真人**键鼠，把见行自己发的那一下
      // 刨掉了 —— 所以「最后一下是见行自己发的」不再需要靠 lastInputOurs 猜。
      // 后端没起就没有这个数：那是「还没有引擎能被动」，照实说量不到，不猜。
      const quietMs = Math.max(200, Number(settings.typingGuardQuietMs) || 1200);
      const waitMs = Math.max(0, Number(settings.typingGuardWaitMs) || 0);
      const guardOn = settings.typingGuard !== false;
      const rawIdle = hs?.userIdleMs;
      const idleRaw = typeof rawIdle === 'number' && Number.isFinite(rawIdle) ? Math.trunc(rawIdle) : null;
      // 低层输入钩子（见行 1.x）：后端把「真人事件」从「任何输入」里刨出来了 —— 我们自己发的
      // 那一下带 dwExtraInfo 标记，钩子认得出、不算人手。有它就用它，比 GetLastInputInfo 准
      // （后者会把见行自己刚才那一下算成「人在动」，于是抬窗前白等 1.2 s）。
      const watch = hs?.inputWatch && hs.inputWatch.available === true ? hs.inputWatch : null;
      const watchHuman = watch && Number.isFinite(Number(watch.humanIdleMs)) && Number(watch.humanIdleMs) >= 0
        ? Math.trunc(Number(watch.humanIdleMs))
        : null;
      const idle = watchHuman !== null ? watchHuman : idleRaw;
      const ours = watchHuman === null && hs?.lastInputOurs === true;
      const burst = watch ? Math.max(0, Math.trunc(Number(watch.humanBurst) || 0)) : 0;
      const burstMin = 4;
      const burstDetail = watch && burst > 0
        ? `：键盘 ${Math.max(0, Math.trunc(Number(watch.keyBurst) || 0))} / 鼠标 ${Math.max(0, Math.trunc(Number(watch.mouseBurst) || 0))}`
        : '';
      const msText = (ms) => (ms < 1000 ? `${ms} ms` : (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} 分钟`));
      if (idle === null) {
        lines.push(`人手：量不到（${hs?.backend === 'cold' ? '后端没起' : '这次没拿到'}；第一个写动作时后端会自己判）`);
      } else if (idle < 0) {
        lines.push('人手：量不到最近输入（GetLastInputInfo 失败）—— 按「你可能在用」处理，动手前先看一眼屏幕');
      } else if (ours) {
        lines.push(`人手：最后一次键鼠是见行自己发的（${msText(idle)} 前），之后你一直没碰 · ${guardOn ? '现在动手安全' : '打字守卫关着'}`);
      } else if (guardOn && idle < quietMs) {
        const hot = burst >= burstMin ? `，还在连续操作（近 0.6 秒 ${burst} 次键鼠${burstDetail}）` : '';
        const who = watchHuman !== null ? '真人键鼠' : '键鼠';
        lines.push(`人手：**你正在动**（最后一次${who} ${msText(idle)} 前${hot}，安静线 ${quietMs}ms）—— 下一步真实输入会先等最多 ${waitMs}ms，等不到回 USER_TYPING（force:true 强来；按元素 id 的后台动作照常）`);
      } else if (guardOn) {
        const who = watchHuman !== null ? '真人键鼠' : '键鼠';
        lines.push(`人手：最后一次${who} ${msText(idle)} 前（过了安静线 ${quietMs}ms）· 可以动手`);
      } else {
        lines.push(`人手：最后一次键鼠 ${msText(idle)} 前 · **打字守卫关着**：现在动手会照旧抢前台`);
      }
      // 给机器看的那一份：与上面这行人话同源，别让两条口径各自漂。
      statusHuman.idleMs = idle;
      statusHuman.humanTyping = idle !== null && idle >= 0 && !ours && guardOn && idle < quietMs;
      if (watch) {
        statusHuman.humanBurst = burst;
        statusHuman.keyBurst = Math.max(0, Math.trunc(Number(watch.keyBurst) || 0));
        statusHuman.mouseBurst = Math.max(0, Math.trunc(Number(watch.mouseBurst) || 0));
      }
    }
    {
      // 打字守卫（0.95.0）：用户抱怨「我在输入时你老抢焦点」。这行是它到底有没有生效的唯一自证 ——
      // 设置只在引擎起来时读一次，值不对就说明引擎还是老配置（重启引擎，或对单独一步加 force:true）。
      const watchText = hs?.inputWatch
        ? (hs.inputWatch.available
          ? ' · 低层输入钩子：已挂（能分清真人键鼠 / 见行自己发的）'
          : ` · 低层输入钩子：没挂${hs.inputWatch.failure ? `（${short(String(hs.inputWatch.failure), 40)}）` : ''}，退化成只看 GetLastInputInfo`)
        : '';
      lines.push(settings.typingGuard === false
        ? `打字守卫：**关**（typingGuard=false：会照旧抢前台，人正在打字也会）${watchText}`
        : `打字守卫：开 · 最后一次键鼠安静 ${settings.typingGuardQuietMs}ms 才算「没在打字」· 最多等 ${settings.typingGuardWaitMs}ms 才放弃（回 USER_TYPING，一个窗口都不抬）· 单步强来用 force:true${watchText}`);
    }
    if (state.browser) {
      const b = state.browser;
      lines.push(`浏览器通道：${b.port ? `在跑 · 端口 ${b.port}${b.pid ? ` · pid ${b.pid}` : ''}` : '已创建但没在跑（browser({action:"launch"})）'}`);
    } else {
      lines.push('浏览器通道：未启动（网页类操作走 browser 比 OCR+坐标准，第一次 launch 才起）');
    }
    const ev = state.turnEvents;
    if (ev) lines.push(`自动重连事件：user ${ev.user} / idle ${ev.idle}${ev.user ? '' : '（还没收到过用户消息；拿不到就走 act arm 兜底）'}`);
    return { text: lines.join('\n'), meta: { ok: true, stopped: Boolean(latch), esc: escState ?? null, ...statusHuman } };
  }

  // 手动重连：Esc 断开后模型自己确认要接着干时用（用户下一条消息到达时也会自动恢复）
  if (action === 'arm') {
    /**
     * ④ Esc 归属：arm 只替**被停的那条会话**恢复。
     *
     * 同一个引擎挂着几条 MCP 会话时，`esc-latch.json` 是整台机器一份：会话 A 动手时人按了 Esc，
     * 会话 B 收到一句「继续」就调 `act arm` —— 以前它会把 A 的停止一并清掉，A 下一秒接着点，
     * 而人以为自己已经按停了。现在 A 停的就只有 A 能 arm；人自己的入口（没有会话名的调用）不受限。
     */
    const me = callerName(ctx);
    const stopper = String(state.stoppedOwner ?? '');
    if (me && stopper && stopper !== me) {
      return {
        text: `act arm ✗ 桌面上的停止属于 ${stopper}：这条会话的 arm 不会替它恢复。`
          + '要接着干，等那边自己 arm、或让人在见行窗口点「收回桌面／重连」；别在这里反复重试。',
        meta: { ok: false, error: 'ARM_NOT_HOLDER', holder: stopper },
      };
    }
    const had = clearLatch();
    state.esc.reset();
    state.lastStop = null;
    state.stoppedOwner = null;
    // 人接管 / 重连之后，试错的账一起清：别让上一轮的失败顺手把新一轮的第 1 次就算成第 3 次。
    clearHandover({ owner: callerName(ctx) });
    if (state.engine) {
      try {
        await state.engine.clearEscStop();
        // 上一轮可能是被 Esc 掐断的（正在拖拽）：重连时先抬起还按着的键鼠，再装监听。
        await state.engine.releaseInput?.();
        await state.engine.armEsc?.({ ttlMs: settings.escArmMs, draw: settings.overlay, bannerTtlMs: settings.escBannerMs });
      } catch { /* 引擎不在也无所谓，标记清了就算重连 */ }
    }
    return {
      text: `arm ✓ 已重新连上桌面控制${had ? '（清掉了 Esc 留下的断开标记）' : ''}。`
        + '动手前先用 see / act find 确认当前屏幕是什么样，别照着断开前的印象点。',
      meta: { ok: true, armed: true },
    };
  }

  // 录屏学习（0.65.0）：「同一个动作连试 3 次没成」之后，把**人的做法**录下来推成步骤 —— 下一次照它做。
  //
  // 三条实现口径：
  //   ① `mode:"start"` **立刻返回**（后台采样，只读不点、不拿桌面租约）：模型调完这条就要接着说话请人动手，
  //      阻塞在这里的话人根本不知道现在轮到他了；
  //   ② 录的时候**不碰桌面**（与录屏教学同一条口径：采样只读焦点控件/鼠标/前台窗口），所以它能在别人用桌面时开录；
  //   ③ 收尾落三份盘：`learned\<时间-标题>.json`（原始步骤）、`.md`（人读）、`.routine.json`（可回放，人核对后存场景）。
  if (action === 'learn') {
    const mode = String(args.mode ?? 'start').trim();
    const engine = getEngine(state, settings);
    state.learn ??= createLearner();
    if (mode === 'start') {
      const cur = state.learn.status();
      if (cur.status === 'recording') {
        return {
          text: `learn · 已经在录了（已 ${Math.round(cur.elapsedMs / 1000)} s / ${Math.round(cur.totalMs / 1000)} s，${cur.samples} 拍）。`
            + '请人接着做，做完调 `act({action:"learn",mode:"stop"})`。',
          meta: { ok: true, ...cur },
        };
      }
      const ms = Math.min(Math.max(Number(args.ms) || LEARN_DEFAULT_MS, 3000), LEARN_MAX_MS);
      const started = await state.learn.start({
        sample: () => engine.focusedElement(),
        hitTest: async ({ x, y }) => {
          const hit = await engine.elementAt({ x, y });
          return hit?.element ?? null;
        },
        ms,
        title: String(args.title ?? args.text ?? '').trim(),
      });
      return {
        text: `learn ✓ 开始录（最多 ${Math.round(started.totalMs / 1000)} s · 只读不点 · 不占桌面租约）。\n`
          + '现在请人在那扇窗里把这一步做完（**别动见行自己的窗口**，那些不算）；做完调 `act({action:"learn",mode:"stop"})` 收尾，'
          + '推出来的步骤会落盘（`learned\\`）并交回给你 —— 下次照它做，也能写进知识包。',
        meta: { ok: true, ...started },
      };
    }
    if (mode === 'stop') {
      const done = await state.learn.stop();
      if (!done.result) {
        return {
          text: `learn ✗ 没收成：${done.note ?? done.error ?? (done.status === 'recording' ? '还在录' : '什么都没录到')}。`
            + (done.status === 'idle' ? '先 `act({action:"learn",mode:"start"})` 再叫人做。' : ''),
          meta: { ok: false, error: 'LEARN_EMPTY', status: done.status },
        };
      }
      const files = saveLearned({ result: done.result, title: done.title });
      state.learn.reset();
      return {
        text: learnedText({ result: done.result, files }),
        meta: {
          ok: true,
          learn: { steps: done.result.steps.length, notes: done.result.notes.length, elapsedMs: done.result.elapsedMs, stopReason: done.result.stopReason },
          files,
        },
      };
    }
    if (mode === 'status') {
      const cur = state.learn.status();
      return {
        text: cur.status === 'recording'
          ? `learn · 正在录：${Math.round(cur.elapsedMs / 1000)} s / ${Math.round(cur.totalMs / 1000)} s · ${cur.samples} 拍 · 当前窗口「${short(cur.hint || '（空）', 30)}」`
          : `learn · ${cur.status === 'done' ? `录完了（${cur.result?.steps?.length ?? 0} 步，等 learn stop 落盘）` : '没在录'}`,
        meta: { ok: true, ...cur },
      };
    }
    return { text: `learn ✗ 不认识的 mode「${short(mode, 20)}」：只用 start / stop / status。`, meta: { ok: false, error: 'BAD_ARGS' } };
  }

  // 阶段级批量调用（P0-3，2026-11-10 17:5x）：一次工具调用跑一串动作。
  //
  // 为什么值得单独做一个 action：C 段「新增→等表单→填名→保存→读回执」本来是 6–8 次工具往返，
  // 中间每次都要把结果交给模型再决定下一步 —— 引擎侧只花 0.3–0.5 s 的动作，被往返拖成秒级。
  // 这里把「已经是确定序列」的那几步在一个调用里跑完，**失败即停**（停在现场，后面的不跑），
  // 每一步的耗时都记下来，慢在哪一眼能看出来。
  //
  // 注意：flow 只做机械串联，**不做判断**。需要「看到什么才做什么」的地方仍然分开调用 ——
  // 把条件判断塞进批量里，出错时就说不清是判断错还是动作错。
  if (action === 'flow') {
    const steps = Array.isArray(args.steps) ? args.steps.filter((s) => s && typeof s === 'object') : [];
    if (!steps.length) {
      return { text: 'flow 需要 steps: [{action:"click", name:"保存"}, …]（数组，最多 12 步）', meta: { ok: false, error: 'BAD_ARGS' } };
    }
    if (steps.length > 12) {
      return { text: `flow 一次最多 12 步（收到 ${steps.length} 步）。分成两段做，中间用 act status 确认一下。`, meta: { ok: false, error: 'BAD_ARGS' } };
    }
    const startedAt = Date.now();
    const trace = [];
    const lines = [];
    let failed = null;
    let interrupted = null;
    let completed = 0;

    // 指令 epoch 只在循环层接线后才启用：快照是数、getter 是函数二者缺一就保持旧行为
    // （CLI 的 run / 直接调 runAct / 还没接线的 createToolRunner 都走这里）。
    const instructionEnabled = typeof ctx?.instructionEpoch === 'function'
      && typeof ctx?.instructionEpochAtRequest === 'number'
      && Number.isFinite(ctx.instructionEpochAtRequest);
    const epochAtRequest = instructionEnabled ? ctx.instructionEpochAtRequest : undefined;

    /**
     * 一个 flow 检查点：先 signal / Esc，再 epoch。
     * - settings.esc 为 false 时完全不读锁存器（也不清它）；
     * - 一旦启用 epoch，getter 抛错 / 返回非数字 / 非有限数都 fail-closed，绝不让旧步骤继续。
     */
    const readInterrupt = () => {
      if (ctx?.signal?.aborted) {
        return { error: STOPPED_CODE, stopped: true, source: 'signal' };
      }
      if (settings.esc) {
        const latch = readStop(state, settings);
        if (latch) {
          return {
            error: STOPPED_CODE,
            stopped: true,
            source: 'esc',
            stoppedAt: latch.at,
            reason: latch.reason,
          };
        }
      }
      if (instructionEnabled) {
        let current;
        let detail = '';
        try {
          current = ctx.instructionEpoch();
          if (typeof current !== 'number' || !Number.isFinite(current)) {
            detail = `指令 epoch 不是有限数字（收到 ${typeof current}）`;
          }
        } catch (error) {
          detail = `指令 epoch 读取异常：${String(error?.message ?? error)}`;
        }
        if (detail) {
          return {
            error: 'INSTRUCTION_CHANGED',
            detail,
            epochAtRequest,
            currentEpoch: null,
          };
        }
        if (current !== epochAtRequest) {
          return { error: 'INSTRUCTION_CHANGED', epochAtRequest, currentEpoch: current };
        }
      }
      return null;
    };

    /** 可中断等待：每 100ms 一片，等满才算完成；被截断时返回中断信息。 */
    const waitInterruptible = async (ms) => {
      const until = Date.now() + Math.max(0, Number(ms) || 0);
      for (;;) {
        const stop = readInterrupt();
        if (stop) return stop;
        const left = until - Date.now();
        if (left <= 0) return null;
        await new Promise((resolve) => setTimeout(resolve, Math.min(100, left)));
      }
    };

    /**
     * flow 里的**条件步**（P0-3 的下一步，2026-11-10 18:0x):`{action:"wait", until:{…}}`。
     *
     * 只有机械串联的 flow 只省往返；真正吃时间的是「等界面到某个状态」——
     * C 段「点新增 → 等表单有 10 个以上 Edit」原来要靠模型看着结果决定重开，
     * 这一步能进 flow 才叫阶段级批量。条件是**结构化的**（数控件个数 / 某控件出现），
     * 不做模糊判断：UIA 能数的都数，数不了的（自绘界面的字）留给调用方用 see。
     *
     * 支持：`until: { controlType:"Edit", min:10 }`（数量下限）、
     *       `until: { controlType:"Button", query:"保存" }`（出现即可）、
     *       `until: { query:"…", absent:true }`（消失）。
     */
    async function flowUntil(step, fallback) {
      const until = step.until && typeof step.until === 'object' ? step.until : null;
      const target = windowTarget({ ...fallback, ...step });
      const engine = getEngine(state, settings);
      const timeoutMs = Math.min(Math.max(Number(step.timeoutMs ?? 8000) || 8000, 200), 120000);
      const intervalMs = Math.min(Math.max(Number(step.intervalMs ?? 250) || 250, 100), 5000);
      const deadline = Date.now() + timeoutMs;
      let polls = 0;
      let count = null;
      let lastError = null;
      for (;;) {
        const stop = readInterrupt();
        if (stop) return { ok: false, interrupted: true, __interrupted: stop, polls, count };
        polls += 1;
        try {
          const found = await engine.find({
            ...target,
            query: typeof until.query === 'string' ? until.query : '',
            controlType: until.controlType,
            maxResults: Math.min(Math.max(Number(until.maxResults ?? 60) || 60, 1), 400),
            scope: 'active_window',
          });
          const items = found.items ?? [];
          count = items.length;
          const absent = until.absent === true;
          const hit = until.min !== undefined ? count >= Number(until.min) : (absent ? count === 0 : count > 0);
          if (hit) {
            return {
              ok: true,
              ms: timeoutMs - Math.max(0, deadline - Date.now()),
              polls,
              count,
              items,
            };
          }
        } catch (error) {
          lastError = String(error?.message ?? error);
        }
        if (Date.now() + intervalMs > deadline) {
          return { ok: false, error: 'TIMEOUT', polls, count, detail: lastError };
        }
        const waited = await waitInterruptible(intervalMs);
        if (waited) return { ok: false, interrupted: true, __interrupted: waited, polls, count };
      }
    }
    // P0 screenRev（2026-12-25）：flow 顶层 screenRev 只核对「这一整串开始前」的画面；没带就靠每步自己的
    // 观察/自动 fence。改口 / Esc 优先于 rev —— 先问中断，没中断才核画面。
    const revGiven = args.screenRev !== undefined && args.screenRev !== null && args.screenRev !== '';
    if (revGiven) {
      const preStop = readInterrupt();
      if (!preStop) {
        const refusal = await checkWriteScreenRev({
          state,
          surface: 'uia',
          action: 'flow',
          rev: args.screenRev,
          probe: () => probeUia(getEngine(state, settings)),
        });
        if (refusal) {
          return {
            text: refusal.text,
            meta: {
              ...refusal.meta,
              steps: [],
              totalMs: 0,
              inexactSteps: [],
              failedAt: null,
              executed: 0,
              skipped: steps.map((s, j) => ({ index: j, action: String(s?.action ?? '') })),
            },
          };
        }
      }
    }
    for (let i = 0; i < steps.length; i += 1) {
      const raw = steps[i];
      const stepAction = String(raw.action ?? '').trim();
      // 每个步骤派发前检查：此时还没有派发这一步，整步都算 skipped。
      const before = readInterrupt();
      if (before) {
        interrupted = { ...before, index: i, action: stepAction || '(空)', partial: false };
        break;
      }
      if (!stepAction || stepAction === 'flow' || stepAction === 'status' || stepAction === 'arm' || stepAction === 'see') {
        failed = { index: i, action: stepAction || '(空)', error: 'BAD_STEP', detail: 'flow 里允许 find/element_at/elementValue/listActions/performAction/click/type/grid/pick/key/scroll/wait/activate/show/launch/close/hideHost/restoreHost/listWindows（status 单独调）' };
        break;
      }
      const stepArgs = { ...raw, action: stepAction };
      // flow 顶层的窗口目标（pid / windowId / windowTitle）默认对每个子步骤生效（2026-11-17 金蝶实测）：
      // 不继承时，`{action:"key", keys:["home"]}` 这种没自带目标的步骤会直接 BAD_ARGS，
      // 而 flow 的价值正是「一串机械动作一次说完」，每个步骤都重复一遍窗口目标就白写了。
      if (stepArgs.windowId === undefined && args.windowId !== undefined) stepArgs.windowId = args.windowId;
      if (stepArgs.windowTitle === undefined && args.windowTitle !== undefined) stepArgs.windowTitle = args.windowTitle;
      if (stepArgs.pid === undefined && args.pid !== undefined) stepArgs.pid = args.pid;
      if (stepArgs.anyWindow === undefined && args.anyWindow !== undefined) stepArgs.anyWindow = args.anyWindow;
      if (raw.timeoutMs === undefined && args.timeoutMs !== undefined) stepArgs.timeoutMs = args.timeoutMs;
      const t0 = Date.now();
      let res = null;
      let err = null;
      const stepStartIndex = i;
      try {
        if (stepAction === 'wait' && raw.until && typeof raw.until === 'object') {
          const cond = await flowUntil(raw, args);
          if (cond.__interrupted) {
            const stop = cond.__interrupted;
            interrupted = { ...stop, index: stepStartIndex, action: stepAction, partial: true };
            res = {
              text: '',
              meta: {
                ok: false,
                error: stop.error,
                polls: cond.polls,
                count: cond.count,
                ...(stop.detail ? { detail: stop.detail } : {}),
              },
            };
          } else {
            res = cond.ok
              ? { text: `wait ✓ 条件成立（${cond.count} 个 · 第 ${cond.polls} 次）`, meta: { ok: true, ...cond } }
              : { text: `wait ✗ 条件没成立（最后 ${cond.count ?? '?'} 个）`, meta: { ok: false, error: cond.error, ...cond } };
            // 等到了就说明画面变了：重绑 fence，别让下一步拿等之前的画面当准绳
            if (cond.ok && state.engine) {
              await rebindScreenRev({ state, surface: 'uia', probe: () => probeUia(state.engine) });
            }
          }
        } else if (stepAction === 'wait' && Number(raw.ms) > 0) {
          // 固定延时步（2026-11-17 金蝶过滤实测）：`point → 开下拉 → point 选项` 这类序列里，
          // 浮层刚画出来就去点，坐标还在半路；而 UIA 事件等不到「下拉动画结束」。
          // 只睡这一下、不查任何条件 —— 条件型的 wait（until / idle）仍然是首选，这里补的是它盖不住的缝。
          const waitMs = Math.min(Math.max(Math.trunc(Number(raw.ms)) || 0, 1), 10000);
          const stop = await waitInterruptible(waitMs);
          if (stop) {
            interrupted = { ...stop, index: stepStartIndex, action: stepAction, partial: true };
            res = { text: '', meta: { ok: false, error: stop.error, ...(stop.detail ? { detail: stop.detail } : {}) } };
          } else {
            res = { text: `wait ✓ ${waitMs}ms`, meta: { ok: true, waitedMs: waitMs } };
            // 固定延时之后界面可能已经换了样子：重绑 fence（读探针失败按不可用处理，不拦）
            if (state.engine) {
              await rebindScreenRev({ state, surface: 'uia', probe: () => probeUia(state.engine) });
            }
          }
        } else {
          res = await runAct(state, settings, stepArgs, ctx);
          if (res?.meta?.stopped === true) {
            interrupted = {
              error: STOPPED_CODE,
              stopped: true,
              source: 'step',
              index: stepStartIndex,
              action: stepAction,
              partial: true,
              ...(res.meta.stoppedAt !== undefined ? { stoppedAt: res.meta.stoppedAt } : {}),
              ...(res.meta.reason !== undefined ? { reason: res.meta.reason } : {}),
              ...(res.meta.detail ? { detail: res.meta.detail } : {}),
            };
          }
        }
      } catch (e) {
        err = e;
        if (String(e?.code ?? '') === STOPPED_CODE) {
          interrupted = {
            error: STOPPED_CODE,
            stopped: true,
            source: 'step',
            index: stepStartIndex,
            action: stepAction,
            partial: true,
          };
        }
      }
      const ms = Date.now() - t0;
      const ok = !err && res?.meta?.ok !== false;
      trace.push({
        index: i,
        action: stepAction,
        ms,
        ok,
        error: err ? String(err?.message ?? err) : (res?.meta?.error ?? null),
        // type 的读回状态：exact / contains / mismatch / unavailable（没读回就没有这个字段）。
        // 摘要靠它说「哪一步填得不精确」，而不是只说「N 步全成」。
        ...(stepAction === 'type' && readbackState(res?.meta)
          ? { readback: readbackState(res?.meta), valueLength: res?.meta?.valueLength }
          : {}),
        // 条件步把「轮询了几次、最后数到几个」带出来 —— 失败时靠它判断是条件写错还是界面真没到。
        ...(res?.meta?.polls !== undefined ? { polls: res.meta.polls, count: res.meta.count } : {}),
        // 被截断 / 在途被停止的步骤：不进入 executed，但保留在 trace 里说明停在哪一步。
        ...(interrupted?.partial && interrupted.index === stepStartIndex
          ? { interrupted: true, interruptedBy: interrupted.error, ...(interrupted.detail ? { detail: interrupted.detail } : {}) }
          : {}),
      });
      const label = raw.until && typeof raw.until === 'object'
        ? ` 条件 ${raw.until.controlType ?? ''}${raw.until.query ? `「${short(String(raw.until.query), 16)}」` : ''}${raw.until.min !== undefined ? ` ≥${raw.until.min}` : ''}${raw.until.absent ? ' 消失' : ''}（${res?.meta?.polls ?? '?'} 次）`
        : fmtStepLabel(stepArgs, res);
      lines.push(`${i + 1}. ${ok ? '✓' : '✗'} ${stepAction}${label} · ${(ms / 1000).toFixed(2)}s${ok ? '' : ` —— ${short(err ? String(err?.message ?? err) : (res?.meta?.detail ?? res?.meta?.error ?? ''), 120)}`}`);
      if (interrupted?.partial && interrupted.index === stepStartIndex) break;
      if (ok) completed += 1;
      if (!ok) {
        failed = { index: i, action: stepAction, error: err ? String(err?.message ?? err) : (res?.meta?.error ?? 'FAILED'), detail: String(res?.meta?.detail ?? '') };
        break;
      }
    }
    const totalMs = Date.now() - startedAt;
    // 写进去了 ≠ 写对了：一串里某一步的读回不是「整串相等」时，摘要必须把它说出来。
    // 2026-11-20/21 两次「值尾多一个字符」都是这么漏的：每步只写「N 字」，摘要就写「全成」。
    const inexact = trace.filter((t) => t.readback === 'contains' || t.readback === 'mismatch');
    if (interrupted) {
      // executed 只数完整完成的步；被截断 / 在途被停止的那一步不在里面。
      const executed = completed;
      const skippedFrom = interrupted.partial ? interrupted.index + 1 : interrupted.index;
      const skipped = steps.slice(skippedFrom).map((s, j) => ({
        index: skippedFrom + j,
        action: String(s?.action ?? ''),
      }));
      const interruptedAt = interrupted.partial ? interrupted.index : null;
      const label = interrupted.error === 'INSTRUCTION_CHANGED'
        ? '指令变更（INSTRUCTION_CHANGED）'
        : `停止（${interrupted.error}）`;
      const skippedText = skipped.length
        ? `未发送：${skipped.map((s) => `第 ${s.index + 1} 步 ${s.action || '(空)'}`).join('、')}。`
        : '';
      let head = interrupted.error === 'INSTRUCTION_CHANGED'
        ? `flow 停在${label}：已完成 ${executed} 步，未发送 ${skipped.length} 步。${skippedText}这些步骤不会自己执行。`
        : `flow 被${label}：已完成 ${executed} 步，未发送 ${skipped.length} 步。${skippedText}这些步骤不会自己执行。`;
      const body = [...lines];
      if (interruptedAt !== null) {
        body.push(`第 ${interruptedAt + 1} 步未完成（${short(interrupted.error, 60)}${interrupted.detail ? ` · ${short(interrupted.detail, 100)}` : ''}）`);
      }
      const escNote = interrupted.source === 'esc'
        ? `\n${stoppedText({ at: interrupted.stoppedAt, reason: interrupted.reason })}`
        : '';
      const meta = {
        ok: false,
        error: interrupted.error,
        steps: trace,
        totalMs,
        inexactSteps: inexact.map((t) => t.index),
        failedAt: interruptedAt,
        executed,
        skipped,
        interruptedAt,
      };
      if (interrupted.error === 'INSTRUCTION_CHANGED') {
        meta.epochAtRequest = interrupted.epochAtRequest;
        meta.currentEpoch = interrupted.currentEpoch ?? null;
        if (interrupted.detail) meta.detail = interrupted.detail;
      }
      if (interrupted.stopped) {
        meta.stopped = true;
        if (typeof interrupted.stoppedAt === 'number') meta.stoppedAt = interrupted.stoppedAt;
        if (typeof interrupted.reason === 'string' && interrupted.reason) meta.reason = interrupted.reason;
      }
      return {
        text: `${head}\n${body.join('\n')}${escNote}`,
        meta,
      };
    }
    let head = failed
      ? `flow 停在第 ${failed.index + 1} 步（共 ${steps.length} 步）：${failed.error}${failed.detail ? ` · ${short(failed.detail, 100)}` : ''}`
      : `flow ✓ ${steps.length} 步全成 · ${(totalMs / 1000).toFixed(2)}s`;
    if (inexact.length) {
      const bits = inexact.map((t) => `第 ${t.index + 1} 步 ${readbackText(t.readback, t.valueLength)}`);
      head += ` · ⚠ ${inexact.length} 步读回不精确（${bits.join('；')}）——别把「动了」当成「写对了」`;
    }
    const tail = failed ? '\n现场没动：看 act({action:"status"}) 或 see 确认现在停在哪，再决定下一步。' : '';
    return {
      text: `${head}\n${lines.join('\n')}${tail}`,
      meta: { ok: !failed, steps: trace, totalMs, inexactSteps: inexact.map((t) => t.index), error: failed?.error, failedAt: failed?.index ?? null },
    };
  }

  // 审批层（0.23.0 · B）：写动作派发**之前**判一次风险。命中就整条不执行、屏幕一点不动，
  // 回 NEEDS_APPROVAL 让宿主去问人（DSH 走对话确认、独立版走界面卡片）；宿主确认后用 approved:true 重试。
  // 模型自己写的 approved 在这里不认 —— `src\agent\tools.mjs` 已把它从模型参数里剥掉。
  if (settings.approvals) {
    // 2026-12-14 `performAction`：它执行的是「这个元素本来会做的事」—— invoke 一个叫「保存」的按钮
    // 跟点它是一回事，所以审批层照样要看这个名字。args 里通常只有 id，先按 id 把名字读出来再判
    // （读不到就不编：宁可这一下漏拦，也不要拿一个猜出来的名字去拦）。
    let policyArgs = args;
    if (action === 'performAction' && args?.id) {
      try {
        const el = await getEngine(state, settings).elementById(String(args.id));
        const label = String(el?.name ?? '').trim();
        if (label) policyArgs = { ...args, name: label };
      } catch { /* 元素读不到：按原参数判，别把这一步搞成失败 */ }
    }
    const policy = classifyAction({ action, args: policyArgs });
    if (policy.needsApproval && args.approved !== true) {
      return { text: approvalText(policy), meta: { ok: false, error: 'NEEDS_APPROVAL', approval: policy } };
    }
  }

  const engine = getEngine(state, settings);
  const target = windowTarget(args);
  const bindsWindow = Object.keys(target).length > 0;
  let boundElevated = null;

  // 2.26.x（未发版）：目标权限比见行高时，写动作**整条不派发** —— UIPI 会拦跨权限输入，
  // 等失败后再劝模型停手已经太晚（模型会换坐标重试）。这里只读探查一次；探查不到一律放行。
  if (ELEVATION_GUARDED.has(action) && typeof engine.targetPrivilege === 'function') {
    let blocked = null;
    try {
      blocked = await engine.targetPrivilege({
        target,
        id: typeof args.id === 'string' ? args.id : '',
        x: Number.isFinite(Number(args.x)) ? Number(args.x) : null,
        y: Number.isFinite(Number(args.y)) ? Number(args.y) : null,
        anyWindow: args.anyWindow === true,
      });
    } catch {
      blocked = null;
    }
    if (blocked?.elevated === true) {
      return {
        text: renderAction(action, { ok: false, error: 'ELEVATION_REQUIRED', target: blocked }, null),
        meta: { ok: false, error: 'ELEVATION_REQUIRED', target: blocked },
      };
    }
  }
  // 2.27.0：绑定一扇窗（find / msaa / activate 等显式带 windowId / pid / windowTitle）时，
  // 即使这一步只是读，也先量一次目标权限；高权限就把告警和结构化目标带回界面。
  // 写动作上面已经量过并且拦了，这里不再重复探。
  if (bindsWindow && !ELEVATION_GUARDED.has(action) && action !== 'launch' && typeof engine.targetPrivilege === 'function') {
    try {
      const elevated = await engine.targetPrivilege({
        target,
        id: typeof args.id === 'string' ? args.id : '',
        x: Number.isFinite(Number(args.x)) ? Number(args.x) : null,
        y: Number.isFinite(Number(args.y)) ? Number(args.y) : null,
        anyWindow: args.anyWindow === true,
      });
      if (elevated?.elevated === true) boundElevated = elevated;
    } catch { /* 探查不到一律不吓人 */ }
  }

  if (action === 'find') {
    const target = windowTarget(args);
    const findStartedAt = Date.now();
    const result = await engine.find({
      ...target,
      query: typeof args.query === 'string' ? args.query : '',
      within: args.within,
      maxResults: Number.isFinite(args.maxResults) ? args.maxResults : 12,
      controlType: args.controlType,
      scope: args.scope === 'desktop' ? 'desktop' : 'active_window',
      // 2.20.0：值跟候选一次回来（后端只在留下的命中上多读一次），不再逐条 elementValue。
      withValues: args.withValue === true,
    });
    // 后端没带值（老路径 / 走树回退的 provider）时，才退回逐条补读那条老路。
    if (args.withValue === true && (result.items ?? []).some((el) => el.hasValuePattern === undefined)) {
      await attachValues(engine, result.items ?? []);
    }
    result.ms = Date.now() - findStartedAt;
    // 截断要说得出「只给了几个」——文字里早有那半句，这里补机器能读的那半份。
    if (result.truncated) result.partial = partialOf('truncated', (result.items ?? []).length, result.total);
    if (boundElevated) result.elevatedTarget = boundElevated;
    return {
      text: [renderFind(result, args), elevationNotice(boundElevated)].filter(Boolean).join(' · '),
      meta: result,
    };
  }

  if (action === 'msaa') {
    const target = windowTarget(args);
    const result = await engine.msaaFind({
      ...target,
      query: typeof args.query === 'string' ? args.query : '',
      roles: typeof args.roles === 'string' ? args.roles : (typeof args.controlType === 'string' ? args.controlType : ''),
      childWindows: args.childWindows === true,
      within: args.within && typeof args.within === 'object' ? args.within : undefined,
      budgetMs: Number.isFinite(args.budgetMs) ? args.budgetMs : undefined,
      maxResults: Number.isFinite(args.maxResults) ? args.maxResults : 30,
      maxNodes: Number.isFinite(args.maxNodes) ? args.maxNodes : undefined,
      timeoutMs: Number.isFinite(args.timeoutMs) ? args.timeoutMs : undefined,
    });
    if (result.truncated) result.partial = partialOf('truncated', (result.items ?? []).length, result.matched);
    if (boundElevated) result.elevatedTarget = boundElevated;
    return {
      text: [renderMsaa(result), elevationNotice(boundElevated)].filter(Boolean).join(' · '),
      meta: result,
    };
  }

  if (action === 'element_at') {
    const result = await engine.elementAt({ x: Number(args.x), y: Number(args.y) });
    const el = result?.element;
    // 2026-12-28：自身无名时把「属于谁」写出来 —— 金蝶图标上 element_at 只回一个无名 Image，
    // 模型拿它当「确认无名 Button 可以盲点」的依据，却没看见它其实是「消息（0）」MenuItem 的图标。
    const host = el && !String(el.name ?? '').trim() ? nearestNamedAncestor(el) : null;
    const belongs = host?.name ? ` · 属于「${short(host.name, 24)}」${host.controlType ? ` [${host.controlType}]` : ''}` : '';
    return {
      text: el
        ? `element_at ✓ ${short(el.name)} [${el.controlType || '?'}] ${el.id} @${el.center?.x},${el.center?.y}${belongs}`
        : `element_at · 那个点没有可识别的控件（${result?.error ?? '空' }）`,
      meta: result,
    };
  }

  // ---- 硬超时：不让任何一次 act 无限期挂住 ----
  // 2026-11-09 金蝶实测：act({action:"activate",windowTitle:"金蝶云星空"}) 卡了 ~100 秒才被外层切断，
  // 期间调用方只能干等，随后那次 click 还被误标成 ENGINE_DOWN。工具自己必须能说「我放弃了」。
  const ACT_DEADLINE_MS = {
    activate: 8000, launch: 30000, find: 20000, msaa: 60000, element_at: 12000, query: 20000,
    screenshot: 20000, ocr: 30000, click: 15000, type: 15000, key: 10000,
    // grid 是「点格 + 打字 + 等候选窗 + 等读回」的合成动作，正常也可能 6–12 s（2026-11-23 实测：
    // 校准落点要 2–4 次命中测试、等候选窗 1.6 s、读回最长 3 s），15 s 会把正常流程切断
    grid: 40000,
    // pick 是「等候选窗 + 过滤 + 勾选/点行 + 点返回 + 等关窗」的合成动作，给足 30 s
    pick: 30000,
    scroll: 10000, drag: 20000, close: 10000, status: 8000, arm: 8000,
    // 宿主窗口收/还各自要付 ShowWindow + 200 ms 落定验证，给足 20 s（别用默认 15 s 卡在边上）
    hideHost: 20000, restoreHost: 20000,
    // 窗口枚举要逐窗查 IsWindowVisible/IsIconic/GetWindowRect/IsResponsive（每个 200 ms 超时）
    listWindows: 20000,
    // 2026-12-14：listActions 只读一个元素（解析 id + 读 pattern 状态，冷起时后端也就几秒）
    listActions: 12000,
    // 2.20.0：elementValue 只读一次 ValuePattern，冷起时同样要等后端，给一档 12 s
    elementValue: 12000,
    // performAction 会真发一次 pattern 调用；应用自己弹模态时 Invoke 可能慢，给足 20 s
    performAction: 20000,
    // learn stop 要等采样循环收尾（最多 8 s）+ 推步骤 + 落三份盘
    learn: 30000,
  };
  // 调用方可以给 `timeoutMs` 覆盖这个默认值（500..180000）。用例：金蝶自绘工具栏的机械点击，
  // 窗口不在前台时 `Start-Input` 抢前台会一直挂到 15 s（2026-11-10 实测），而点击其实 1.4 s 就落地 ——
  // 台架宁可「等 4 s 就换下一招」，也不要在那儿硬等 15 s；反过来，慢表单可以显式要 90–150 s。
  const requestedDeadline = Number(args.timeoutMs);
  const deadlineOverride = Number.isFinite(requestedDeadline) && requestedDeadline >= 500
    ? Math.min(requestedDeadline, 180000)
    : null;
  // wait 的时限：固定延时（ms）是调用方明确要的时长，时限得跟着它走，
  // 否则 `{action:"wait", ms:60000}` 会先被 13 s 的 ACT_TIMEOUT 打断（实测）。
  const plainSleepMs = action === 'wait' && Number.isFinite(Number(args.ms))
    ? Math.min(Math.max(Math.trunc(Number(args.ms)) || 0, 0), 60000)
    : 0;
  const deadlineMs = action === 'wait'
    ? Math.max(plainSleepMs, Number(args.timeoutMs ?? 5000)) + 8000
    : (deadlineOverride ?? ACT_DEADLINE_MS[action] ?? 15000);
  function withActDeadline(promise, actName, ms) {
    let timer = null;
    const expired = new Promise((resolve) => {
      timer = setTimeout(() => resolve({
        ok: false,
        error: 'ACT_TIMEOUT',
        deadlineMs: ms,
        note: `act ${actName} 超过 ${ms}ms 没返回，已放弃等待。引擎可能被上一次调用卡住了：先 act({action:"status"}) 看状态；` +
          '要前台就用 launch({action... launch,activate:true})，或者干脆按 id 点（后台投递不需要前台）。别再原样重试。',
      }), ms);
    });
    return Promise.race([promise, expired]).finally(() => {
      try { clearTimeout(timer); } catch { /* ignore */ }
    });
  }

  const shouldVerify = MUTATING.has(action) && (args.verify === undefined ? verifyDefault(action, args, settings) : args.verify !== false);
  // 采集必须在动作**之前**就在跑，否则第一帧已经含着变化，差分为空 → 假阴性。
  const see = shouldVerify ? (state.see ?? getSee(state, settings)) : null;
  if (shouldVerify) {
    // 上一次动作的蓝框可能还在淡出：先收起来再拍基线，否则基线里带着框
    await engine.clearHint?.();
    await prewarm(see);
  }

  // 窗口目标 / 归属校验开关：坐标动作一律带上「我要操作的那个窗口」，引擎用它做安全基准。
  // force 也放这里：它是「目标被同进程模态窗禁用时仍要发输入」的逃生门，所有真实输入动作都用得上。
  const shared = { ...target, activate: args.activate === true, allowForeignWindow: args.allowForeignWindow === true, force: args.force === true };

  // 0.18.0 值判据：和拍照基线同理 —— 必须在动作**之前**读一次，否则「变没变」无从比较。
  const expectSpec = parseExpect(args.expect);
  const valueBefore = shouldVerify && expectSpec?.kind === 'value'
    ? await readValueWitness(engine, target, args, expectSpec)
    : null;

  // 目标矩形也必须在动作**之前**取：`type`/`key` 的回执里没有窗口/元素字段（0.27.3 实测），
  // 事后再捞永远是 null，变化区过滤就形同虚设。
  const verifyWithin = shouldVerify ? await resolveTargetRect(engine, target, args) : null;

  // ---- Esc 断开控制：写动作先查标记；动作期间和停止信号赛跑 ----
  const mutating = MUTATING.has(action);
  const escOn = mutating && settings.esc;
  if (escOn) {
    const latch = readStop(state, settings);
    if (latch) {
      return {
        text: stoppedText(latch),
        meta: { ok: false, error: STOPPED_CODE, stopped: true, stoppedAt: latch.at, reason: latch.reason },
      };
    }
    // 装/续期 Esc 监听：蓝框配置关掉时只守 Esc、不画框
    await engine.armEsc?.({ ttlMs: settings.escArmMs, draw: settings.overlay, injected: escAcceptInjected(), bannerTtlMs: settings.escBannerMs });
  }

  const dispatcher = withActDeadline(dispatchAct(engine, action, args, target, shared, { signal: ctx?.signal ?? null }), action, deadlineMs);
  let result;
  if (escOn) {
    const watch = state.esc.begin();
    try {
      result = await Promise.race([
        dispatcher.catch((error) => ({
          ok: false,
          error: error?.code === 'USER_STOPPED' ? STOPPED_CODE : String(error?.code ?? 'ENGINE_DOWN'),
          detail: String(error?.message ?? error),
        })),
        watch.promise.then((info) => ({ ok: false, error: STOPPED_CODE, stopped: true, stoppedAt: info?.at, reason: info?.reason })),
      ]);
    } finally {
      watch.done();
    }
    if (result?.error === STOPPED_CODE) {
      return {
        text: stoppedText({ at: result.stoppedAt }),
        meta: { ok: false, error: STOPPED_CODE, stopped: true, stoppedAt: result.stoppedAt, reason: result.reason ?? 'escape' },
      };
    }
  } else {
    result = await dispatcher;
  }

  if (result?.__final) return { text: result.text, meta: result.meta };

  if (!result) result = { ok: false, error: 'ENGINE_DOWN' };

  let verification = null;
  if (shouldVerify && result.ok) {
    // 蓝框会盖在被操作的元素上：拍照前先收起来，验完再画回去（不然差分里全是蓝框）
    await engine.clearHint?.();
    // activate 只是把窗口提到前台：它的变化是「本来被盖住的东西露出来了」，照常验证
    const background = /background|postmessage/i.test(String(result.method ?? ''));
    verification = await verifyChange(see, {
      ms: Number.isFinite(args.verifyMs) ? args.verifyMs : settings.verifyMs,
      background,
      // 目标窗口矩形：让「变化区」只认这扇窗里的动静（2026-11-14 P1-2 偶发修复）
      within: verifyWithin,
    });
    touchIdle(state, settings);
    // 变化有了，再核对「该出现的那句话 / 该有的值」——这一步才是「是不是这件事」的判据
    if (expectSpec?.kind === 'text') {
      // 目标窗口矩形一起传：屏幕上同名字不止一处，只在目标窗口里认这句话（0.27.3）
      verification.expect = await checkExpect(engine, target, expectSpec.text, { ...verification, windowRect: verifyWithin });
    } else if (expectSpec?.kind === 'value') {
      verification.expect = judgeValue(expectSpec, valueBefore, await readValueWitness(engine, target, args, expectSpec));
    }
    // 验完了再把提示画回去：人看得到「刚才动的是这块」
    await engine.replayHint?.();
  } else if (result.ok) {
    await engine.replayHint?.();
  }

  // 记住最近一次的模态挡路：这是「点了没反应」的现场证据，status 里回放
  if (Array.isArray(result?.modalBlockers) && result.modalBlockers.length) {
    state.lastBlockers = { at: Date.now(), action, text: blockersText(result.modalBlockers) };
  } else if (result?.error === 'TARGET_DISABLED') {
    state.lastBlockers = { at: Date.now(), action, text: short(String(result.detail ?? '').replace(/^TARGET_DISABLED:\s*/i, ''), 100) };
  }

  let text;
  if (action === 'wait') {
    text = `wait ${result.ok ? '✓' : '✗'}${result.error ? ` ${result.error}` : ''} · ${result.elapsedMs ?? '?'}ms`;
    if (result.idle === undefined && result.appear === undefined && result.element) {
      text += ` · ${short(result.element.name)} [${result.element.controlType || '?'}]`;
    }
    if (result.settled === true) text += ` · 界面已静（静默 ${result.quietMs}ms${result.events ? ` · ${result.events} 个事件` : ''}）`;
    if (result.settled === false) text += ` · 界面一直在动${result.events ? `（${result.events} 个事件）` : ''}`;
    if (result.window) text += ` · 「${short(result.window.name, 40)}」hwnd ${result.window.nativeWindowHandle}`;
    if (result.appear === false && result.ok) text += ' · 已消失';
    if (result.note) text += ` · ${result.note}`;
  } else if (action === 'activate') {
    const win = result.window;
    text = result.ok
      ? `activate ✓ · ${win ? `「${short(win.name, 40)}」hwnd ${win.nativeWindowHandle}` : '目标窗口'} · 已在前台（via ${result.via}${result.focusedNow ? ' · 焦点确认' : ''}）`
      // 窗口这一层没匹配上时，detail 里是「当前前台 + 可见窗口清单」——那才是能改的东西，不能只给错误码
      : `activate ✗ ${result.error} · ${HINTS[result.error] ?? ''}${result.detail ? ` · ${short(String(result.detail), 320)}` : ''}`.trim();
    if (result.note) text += ` · ${result.note}`;
  } else {
    text = renderAction(action, result, verification);
  }
  return { text, meta: { ...result, ...(boundElevated ? { elevatedTarget: boundElevated } : {}), verification } };
}
