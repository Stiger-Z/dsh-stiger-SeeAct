/**
 * desktop-lease.mjs —— 机器级「桌面租约」：同一台机器同一时刻只许一个进程驱动键鼠（0.52.0）。
 *
 * 为什么要有：一条机器上可能同时起**几个引擎** —— CLI（`seeact run` / `act`）、见行窗口里的 agent、
 * MCP 独立端、DSH 插件，以及各条台架。`server.lock` 只挡「第二个 MCP server」，挡不住这几条路各起一份
 * PowerShell 后端；两份后端同时 `SendInput` 就是「两个程序抢鼠标」。单实例保护必须落在**执行核**这一层。
 *
 * 三条口径：
 *   ① **任务粒度、不是每次调用**：一个进程拿到租约后一直握着，直到它空闲 `idleMs`（默认 20 s）才让出。
 *      模型两步之间通常只隔几秒，按调用放锁会让 A 点一半、B 插进来点；握着到空闲才是「一个任务独占」。
 *   ② **先到先排（FIFO）**：等的一方在 `desktop.queue\` 里落一张带时间戳的票；只有票最靠前的那位才去抢锁。
 *      不做的话两个等待者每 200 ms 抢一次，谁先抢到看运气，可能一直饿死一个。
 *   ③ **只排「会动手」的调用**：`act` 的 status / arm / find / element_at / wait，`see` 的 shot / ocr / wait /
 *      status，`browser` 的 query / read / snapshot / network / console / shot 都不拿租约 —— 它们不派发输入，
 *      也不改前台。只有写动作和会抢前台的 `see watch` 才排。
 *
 * 出租方（人）的否决权：`revokeDesktopLease()` 写一个 `revokedAt` 标记；下一个来抢锁的进程据此直接清掉旧租约
 * 接管桌面（当前正在跑的那一下不会被掐，下一次调用换人）。界面/CLI 的「收回桌面」走这条路。
 *
 * 失效判据（进程崩了不能永远占着）：
 *   · 文件里的 pid 已经不在（`process.kill(pid, 0)` 失败）→ 旧锁作废；
 *   · 心跳超过 `staleMs`（默认 60 s）没更新 → 旧锁作废（pid 被复用、进程假死都靠这条兜住）；
 *   · **看门狗**（2.6.1）：一次调用握住超过 `maxMs`（默认 10 分钟）还没返回 —— 说明那一步卡死在
 *     某个后端调用里了 —— 到点**强行放掉**（删盘上那份 + 清本地），并记一笔 `lastForced` 给状态页/回执。
 *     为什么需要它：`maxMs` 以前只在「下一次调用进来」时才检查，没人来抢就永远不会触发；实测有过一次
 *     动作 21:26 结束、心跳却续到 21:34 的事（`%TEMP%\seeact\desktop.lock` 一直「正在用」），
 *     期间别的会话和自己的 selftest 全被 `BUSY_QUEUED` 挡着。
 *
 * 测试接缝：`SEEACT_DESKTOP_LOCK` 指到别的路径（台架各自一份，互不干扰）；
 * `SEEACT_DESKTOP_OFF=1` 整个关掉（只在明确知道自己在做什么时用）。
 */
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** 租约文件与等待队列的目录（`%TEMP%\seeact\`）。 */
export function desktopLeaseDir(env = process.env) {
  const override = typeof env?.SEEACT_DESKTOP_LOCK === 'string' ? env.SEEACT_DESKTOP_LOCK.trim() : '';
  if (override) return dirname(override);
  return join(tmpdir(), 'seeact');
}

export function desktopLeasePath(env = process.env) {
  const override = typeof env?.SEEACT_DESKTOP_LOCK === 'string' ? env.SEEACT_DESKTOP_LOCK.trim() : '';
  return override || join(desktopLeaseDir(env), 'desktop.lock');
}

function queueDir(env = process.env) {
  return join(desktopLeaseDir(env), 'desktop.queue');
}

function disabled(env = process.env) {
  return env?.SEEACT_DESKTOP_OFF === '1' || env?.SEEACT_DESKTOP_OFF === 'true';
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    // EPERM = 进程在，只是不归我们管；ESRCH = 确实没了。
    return error?.code === 'EPERM';
  }
}

function readJson(file) {
  try {
    const text = readFileSync(file, 'utf8');
    if (!text.trim()) return null;
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function unlinkQuiet(file) {
  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

function ageOf(file) {
  try {
    return Date.now() - statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** 当前租约（不算排队）：`null` 表示桌面空着。 */
export function readDesktopLease(env = process.env) {
  const file = desktopLeasePath(env);
  const info = readJson(file);
  if (!info) return null;
  return { ...info, file };
}

function staleMs(env = process.env) {
  const n = Number(env?.SEEACT_DESKTOP_STALE_MS);
  return Number.isFinite(n) && n >= 5000 ? Math.floor(n) : 60_000;
}

/** 这张租约还算数吗（pid 活着 + 心跳没超时 + 没被收回）。 */
function leaseAlive(info, env = process.env) {
  if (!info) return false;
  if (info.revokedAt) return false;
  if (!pidAlive(info.pid)) return false;
  const beat = Date.parse(String(info.heartbeat ?? ''));
  if (!Number.isFinite(beat)) return false;
  return Date.now() - beat <= staleMs(env);
}

/** 给状态页/回执用：谁占着、还有几个在等。 */
export function desktopLeaseStatus(env = process.env) {
  if (disabled(env)) return { enabled: false, held: false, mine: false, holder: null, queued: 0 };
  const info = readDesktopLease(env);
  const alive = leaseAlive(info, env);
  const holder = alive ? leaseMeta(info) : null;
  return {
    enabled: true,
    held: Boolean(holder),
    mine: Boolean(holder && holder.pid === process.pid),
    holder,
    queued: listTickets(env).length,
    file: desktopLeasePath(env),
    // 2.6.1 看门狗：这一笔还有多久后被强放、最近一次被强放的是谁（诊断「一直显示正在用」用）。
    watchdog: {
      maxMs: held ? Number(held.maxMs) || null : null,
      armed: Boolean(held?.watchdog),
      lastForced,
    },
  };
}

function leaseMeta(info) {
  if (!info) return null;
  return {
    pid: Number(info.pid) || 0,
    owner: String(info.owner ?? ''),
    tool: String(info.tool ?? ''),
    action: String(info.action ?? ''),
    since: info.since ?? null,
    heartbeat: info.heartbeat ?? null,
  };
}

/* ---------------------------------------------------------------- 等待队列 */

function listTickets(env = process.env) {
  const dir = queueDir(env);
  let names = [];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.ticket')).sort();
  } catch {
    return [];
  }
  const alive = [];
  for (const name of names) {
    const file = join(dir, name);
    const info = readJson(file);
    // 票坏掉 / 主人没了 / 放了 5 分钟还没轮到 = 作废（不然一个崩掉的等待者能卡死整条队）。
    const dead = !info || !pidAlive(info.pid) || ageOf(file) > 300_000;
    if (dead) {
      unlinkQuiet(file);
      continue;
    }
    alive.push({ name, file, info });
  }
  return alive;
}

function createTicket(env = process.env) {
  const dir = queueDir(env);
  mkdirSync(dir, { recursive: true });
  const at = Date.now();
  const name = `${String(at).padStart(16, '0')}-${String(process.pid).padStart(8, '0')}-${Math.random().toString(36).slice(2, 6)}.ticket`;
  const file = join(dir, name);
  try {
    const fd = openSync(file, 'wx');
    writeFileSync(fd, JSON.stringify({ pid: process.pid, at, heartbeat: new Date(at).toISOString() }));
    closeSync(fd);
    return { name, file };
  } catch {
    return null;
  }
}

/** 轮到我了吗：队列里没有比我更早的活票。 */
function myTurn(ticket, env = process.env) {
  if (!ticket) return true;
  const tickets = listTickets(env);
  const earlier = tickets.find((item) => item.name < ticket.name);
  return !earlier;
}

/* ---------------------------------------------------------------- 抢 / 放 */

class DesktopBusyError extends Error {
  constructor(message, { holder = null, waitedMs = 0, mode = 'queue' } = {}) {
    super(message);
    this.name = 'DesktopBusyError';
    this.code = 'BUSY_QUEUED';
    this.holder = holder;
    this.waitedMs = waitedMs;
    this.mode = mode;
  }
}

/** 正在等 / 占用的租约（本进程一份）。 */
let held = null;
let exitHooked = false;
/** 看门狗强放过的那一笔（给 `act status` / 诊断看，只留最近一次）。 */
let lastForced = null;

function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  // 进程退出（含 CLI 跑完）必须把锁还回去：不还的话下一个进程要等心跳超时 60 s。
  process.once('exit', () => {
    try { releaseNow(); } catch { /* 退出路上别再抛 */ }
  });
}

function releaseNow() {
  if (!held) return false;
  clearInterval(held.beatTimer);
  clearTimeout(held.idleTimer);
  clearTimeout(held.watchdog);
  const file = desktopLeasePath();
  const info = readJson(file);
  let released = false;
  if (info && Number(info.pid) === process.pid && String(info.token) === held.token) released = unlinkQuiet(file);
  held = null;
  return released;
}

function startLease(info, { idleMs, maxMs }) {
  const file = desktopLeasePath();
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date();
  const body = {
    pid: process.pid,
    token,
    owner: info.owner || `pid:${process.pid}`,
    tool: info.tool,
    action: info.action,
    since: now.toISOString(),
    heartbeat: now.toISOString(),
  };
  try {
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, 'wx');
    writeFileSync(fd, JSON.stringify(body));
    closeSync(fd);
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    throw error;
  }
  held = {
    token,
    tool: info.tool,
    action: info.action,
    // 谁在用这张桌面（0.52.0 ③）：同一个引擎里可能挂着几条 MCP 连接，进程级租约只有一个主人。
    owner: body.owner,
    // 0.67.0：判「是不是同一个主人在用」用 key，不看 owner 这句人话 ——
    // owner 里带着通道名（`见行 act` / `见行 browser`），拿它比会把同一条会话的 act → browser 当成两个人。
    key: info.key || body.owner,
    startedAt: Date.now(),
    lastUsed: Date.now(),
    idleMs,
    maxMs,
    beatTimer: null,
    idleTimer: null,
    watchdog: null,
    lost: false,
  };
  held.beatTimer = setInterval(beat, 5000);
  held.beatTimer.unref?.();
  armWatchdog();
  hookExit();
  return true;
}

/**
 * 看门狗（2.6.1）：握住超过 `maxMs` 还没返回 → 强行放掉。
 *
 * 以前 `maxMs` 只在**下一次调用进来时**才被检查，没人来抢就永远不触发；实测出现过「动作早结束了、
 * 心跳还在续、盘上一直显示正在用」，把别的会话和自己的台架全挡成 `BUSY_QUEUED`。
 * 这里到点自己放，并且**只放自己那一笔 token**（`releaseNow` 里核对 token）。
 */
/**
 * 看门狗强放时顺手做第二件事：把**那笔卡住的调用**还留在队列里的票删掉。
 *
 * 只放锁不够 —— 卡住的调用在 `desktop.queue\` 里还压着一张票（它比后来者早，FIFO 就永远排在它后面），
 * 别人要么等到 `waitMs` 用完回 `BUSY_QUEUED`、要么等 5 分钟的票过期。票上只有 pid + 创建时刻，
 * 而「卡住那笔」的票是在它 startLease **之前几毫秒**建的，所以按「同进程 + 不晚于 startedAt+200ms」认。
 */
function dropStuckTickets(startedAt) {
  const cut = Number(startedAt) + 200;
  for (const t of listTickets()) {
    const info = readJson(t.file);
    if (!info) continue;
    if (Number(info.pid) !== process.pid) continue;
    if (Number(info.at) <= cut) unlinkQuiet(t.file);
  }
}

function armWatchdog() {
  if (!held) return;
  const ms = Number(held.maxMs);
  if (!(ms > 0)) return;
  clearTimeout(held.watchdog);
  held.watchdog = setTimeout(() => {
    if (!held) return;
    lastForced = {
      at: new Date().toISOString(),
      afterMs: ms,
      holder: inProcessHolder(),
    };
    dropStuckTickets(held.startedAt);
    releaseNow();
  }, ms);
  held.watchdog.unref?.();
}

function beat() {
  if (!held) return;
  const file = desktopLeasePath();
  const info = readJson(file);
  if (!info || Number(info.pid) !== process.pid || String(info.token) !== held.token) {
    // 被收回 / 被别人接管：本地这份就此作废，下一次调用重新抢。
    clearInterval(held.beatTimer);
    held = null;
    return;
  }
  try {
    writeFileSync(file, JSON.stringify({ ...info, heartbeat: new Date().toISOString() }));
  } catch {
    /* 写不进去：下一拍再说，超时由 staleMs 兜 */
  }
}

/**
 * 这一调用结束了，安排「空闲就让出」。
 *
 * 带 `expectToken`：如果这期间租约已经被看门狗强行放掉、又被**同一个进程的另一笔调用**重新拿到，
 * 老调用的 finally 不许把新那一笔放掉（2.6.1 加）。
 */
function scheduleIdleRelease(expectToken = '') {
  if (!held) return;
  if (expectToken && held.token !== expectToken) return;
  clearTimeout(held.idleTimer);
  const idle = Number(held.idleMs);
  if (!(idle > 0)) {
    releaseNow();
    return;
  }
  held.idleTimer = setTimeout(() => { releaseNow(); }, idle);
  held.idleTimer.unref?.();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function busyHolder() {
  const info = readDesktopLease();
  return leaseAlive(info) ? leaseMeta(info) : null;
}

/** 本进程里那位现任主人（③：同一个引擎里的另一条会话），形状与盘上那份一致，回执能直接拼。 */
function inProcessHolder() {
  if (!held) return null;
  return {
    pid: process.pid,
    tool: held.tool,
    action: held.action,
    owner: held.owner,
    since: new Date(held.startedAt).toISOString(),
    heartbeat: new Date(held.lastUsed).toISOString(),
    inProcess: true,
  };
}

/** 当前谁在用桌面（本进程握着就是本进程那位的名字；给 ⑤ 可见性 / 回执用）。 */
export function desktopLeaseHolder(env = process.env) {
  if (held && !held.lost) return inProcessHolder();
  const info = readDesktopLease(env);
  return leaseAlive(info) ? leaseMeta(info) : null;
}

/**
 * 租约上的「谁在用」（0.52.0 ③）。
 *
 * 同一个引擎里挂着几条 MCP 会话时，`pid` 一样、光看 pid 分不清是谁 —— 调用方（MCP 会话 / CLI / agent）
 * 把自己的名字交进来，回执与 `act status` 里就能直接读到「哪条会话在用桌面」。
 * @param {string} base 通道名，如 `见行 act`
 * @param {{owner?: string}|null} ctx 调用方上下文
 */
export function ownerLine(base, ctx = null) {
  const caller = ctx && typeof ctx.owner === 'string' ? ctx.owner.trim().slice(0, 60) : '';
  return caller ? `${caller} · ${base}（pid ${process.pid}）` : `${base}（pid ${process.pid}）`;
}

/**
 * 主人的**身份**（0.67.0）：判「是不是同一个主人」只认这个，不认 `ownerLine` 那句人话。
 *
 * 为什么单开一个：`ownerLine` 为了好读把通道名写进去了（`见行 act` / `见行 browser`），
 * 同一条会话换个通道就变了一句话；0.67.0 起 browser 也要租约，于是「先 act 再 browser」
 * 会被判成换了主人、自己把自己挡到超时（实测台架 `approval` 120/121 就是这么红的）。
 * 身份 = 谁（会话名；没有就是本机）+ 哪个进程。
 * @param {{owner?: string}|null} ctx 调用方上下文
 */
export function ownerIdentity(ctx = null) {
  const caller = ctx && typeof ctx.owner === 'string' ? ctx.owner.trim().slice(0, 60) : '';
  return caller ? `${caller}#${process.pid}` : `pid:${process.pid}`;
}

/**
 * 持有桌面租约跑一段（同一个进程反复调用只抢一次）。
 *
 * @param {object}   meta
 * @param {string}   meta.tool            'act' | 'browser' | 'see'
 * @param {string}   [meta.action]        动作名（回执/状态里显示）
 * @param {string}   [meta.owner]         人可读的归属（默认 `pid:<pid>`）
 * @param {'queue'|'reject'} [meta.mode]  等不到时排队还是立刻回 BUSY_QUEUED
 * @param {number}   [meta.waitMs]        最多等多久（默认 3 s；「等更久」基本无益，见 desktopBusyText）
 * @param {number}   [meta.idleMs]        空闲多久让出（默认 20 s；0 = 这次调用完就放）
 * @param {number}   [meta.maxMs]         握住的上限（默认 10 分钟；超过就重抢一次）
 * @param {Function} fn
 */
export async function withDesktopLease(meta, fn) {
  if (disabled()) return fn();
  const mode = meta?.mode === 'reject' ? 'reject' : 'queue';
  const waitMs = Number.isFinite(Number(meta?.waitMs)) && Number(meta.waitMs) >= 0 ? Math.floor(Number(meta.waitMs)) : 3_000;
  const idleMs = Number.isFinite(Number(meta?.idleMs)) && Number(meta.idleMs) >= 0 ? Math.floor(Number(meta.idleMs)) : 20_000;
  const maxMs = Number.isFinite(Number(meta?.maxMs)) && Number(meta.maxMs) > 0 ? Math.floor(Number(meta.maxMs)) : 600_000;
  const info = {
    tool: String(meta?.tool ?? 'desktop'),
    action: String(meta?.action ?? ''),
    owner: String(meta?.owner ?? `pid:${process.pid}`),
    // 主人的**身份**（不带通道名）。`owner` 是给人看的话，`key` 是用来分家的钥匙：
    // 同一条会话先 act 再 browser（0.67.0 起 browser 也要租约）时，owner 那句从「见行 act」变成
    // 「见行 browser」，只看 owner 会判成换了主人 → 自己把自己挡 3 秒回 BUSY_QUEUED。
    key: String(meta?.ownerKey ?? ''),
  };
  /**
   * 「这次调用自己报了主人吗」。
   *
   * 报了（MCP 会话 / HTTP 桥 / 自带 agent 都报）就按主人分家；没报（CLI、例程回放、台架、`flow` 里
   * 的内层递归）沿用**当前主人** —— 它们本来就是同一个任务里的一步，另算一个主人会自己把自己挡 20 秒。
   */
  const explicitOwner = meta?.owner != null && String(meta.owner).trim() !== '';

  const started = Date.now();
  // 已经握着：刷新「最近在用」，别让空闲定时器把锁放掉。
  if (held && !held.lost) {
    if (Date.now() - held.startedAt > maxMs) {
      releaseNow();
    } else if (!explicitOwner || (held.key || held.owner) === (info.key || info.owner)) {
      held.lastUsed = Date.now();
      held.tool = info.tool;
      held.action = info.action;
      clearTimeout(held.idleTimer);
      const heldToken = held.token;
      try {
        return await fn();
      } finally {
        scheduleIdleRelease(heldToken);
      }
    } else {
      /**
       * 同进程、但换了主人（0.52.0 ③：一个引擎挂着好几条 MCP 会话）。
       *
       * 进程级租约是「这个进程在用桌面」，可桌面上的动作仍是一步一步的：两条会话交替进来，
       * 只看文件锁就会「永远是自己人」而全部放行 —— 结果就是同机的两个模型在同一个窗口里
       * 互相打断（用户问的「多会话同时抢 seeact」在**同一引擎内**的那一半）。
       *
       * 规矩与跨进程那条一模一样：原来那位安静 idleMs 之后才让，等不到就按 mode 回 BUSY_QUEUED。
       * 只让给「人来新活」不成立 —— 模型之间只能排队，这条不能例外。
       */
      const deadline = started + waitMs;
      if (mode === 'reject') {
        const holder = inProcessHolder();
        throw new DesktopBusyError(desktopBusyText({ holder, waitedMs: 0, mode }), { holder, waitedMs: 0, mode });
      }
      // 等多久由**现任主人**自己的 idleMs 说了算（他的空闲档，不是我这个等的人的）。
      while (held && !held.lost && Date.now() - held.lastUsed < Number(held.idleMs ?? idleMs) && Date.now() < deadline) {
        await sleep(150 + Math.floor(Math.random() * 200));
      }
      if (held && Date.now() - held.lastUsed >= Number(held.idleMs ?? idleMs)) releaseNow();
      if (held) {
        const holder = inProcessHolder();
        throw new DesktopBusyError(desktopBusyText({ holder, waitedMs: Date.now() - started, mode }), {
          holder,
          waitedMs: Date.now() - started,
          mode,
        });
      }
    }
  }

  const ticket = mode === 'queue' ? createTicket() : null;
  try {
    const deadline = started + waitMs;
    for (;;) {
      if (myTurn(ticket)) {
        const current = readDesktopLease();
        if (!leaseAlive(current)) {
          if (current) unlinkQuiet(desktopLeasePath());
          if (startLease(info, { idleMs, maxMs })) {
            const heldToken = held?.token ?? '';
            try {
              return await fn();
            } finally {
              scheduleIdleRelease(heldToken);
            }
          }
        }
      }
      if (mode === 'reject') {
        throw new DesktopBusyError(desktopBusyText({ holder: busyHolder(), waitedMs: Date.now() - started, mode }), {
          holder: busyHolder(),
          waitedMs: Date.now() - started,
          mode,
        });
      }
      if (Date.now() >= deadline) {
        throw new DesktopBusyError(desktopBusyText({ holder: busyHolder(), waitedMs: Date.now() - started, mode }), {
          holder: busyHolder(),
          waitedMs: Date.now() - started,
          mode,
        });
      }
      // 抖动 150~350 ms：几个等待者同时醒时，票的顺序仍然决定谁先试。
      await sleep(150 + Math.floor(Math.random() * 200));
    }
  } finally {
    if (ticket) unlinkQuiet(ticket.file);
  }
}

/** 占着桌面的是不是「整轮闸门」（`tools\gate.mjs` 用 `tool:'gate'` 握一整轮真租约）。 */
function isGateRound(holder) {
  if (!holder) return false;
  return String(holder.tool ?? '') === 'gate' || /gate\.mjs/i.test(String(holder.owner ?? ''));
}

/** 人读的中文回执（core 的 run-* 直接拼进文本）。 */
export function desktopBusyText(error) {
  const holder = error?.holder ?? busyHolder();
  const waited = Number(error?.waitedMs) > 0 ? `，已经等了 ${Math.round(Number(error.waitedMs) / 1000)} 秒` : '';
  // 2026-11-30：占着整桌的是「整轮闸门」时单独说一句 —— 只说「见行 act（restoreHost，已占用 5 秒）」
  // 会被读成「另一个会话正在实时动鼠标」，于是要么原地干等、要么以为人正在操作而去等人；
  // 实际那是 gate.mjs 串行跑几十门、一轮 8–9 分钟，跟人无关（16:59 单独跑台架就是这么红的）。
  if (isGateRound(holder)) {
    return `桌面被**整轮闸门**占着（${holder.owner || 'gate.mjs'} 正在串行跑一整套门，一轮 8–9 分钟）${waited}：这一步**没有点、也没有打字**。`
      + '别在这里原地重试 —— 等那一轮跑完再来；这期间做不碰桌面的事正好。';
  }
  const who = holder
    ? `${holder.owner || `pid:${holder.pid}`} 正在用（${holder.tool || '桌面'}${holder.action ? ` ${holder.action}` : ''}${holder.since ? `，${ageText(holder.since)}` : ''}）`
    : '另一份见行正在用';
  // 0.65.0：默认只等 3 s（此前 30 s）。为什么不再等久：对方只要还在干活就会一直续租约（空闲 20 s 才让），
  // 等 30 s 只会让人干等，最后照样回 BUSY_QUEUED —— 早一点把「谁挡着」还回去，模型才能决定换时段或叫人。
  return `桌面被 ${who} 占着${waited}：这一步**没有点、也没有打字**。`
    + '别在这里原地重试：等那份空闲下来（人动手后它 20 秒让出）、或让人在见行窗口点「收回桌面」、或先做不碰桌面的事。';
}

function ageText(since) {
  const at = Date.parse(String(since));
  if (!Number.isFinite(at)) return '已占用一段时间';
  const sec = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (sec < 60) return `已占用 ${sec} 秒`;
  const min = Math.round(sec / 60);
  return `已占用 ${min} 分钟`;
}

/**
 * 让出桌面（人点了「收回桌面」/ CLI `seeact desktop release`）。
 * @param {object} [options]
 * @param {boolean} [options.force] true = 不管谁占着都清掉；false = 只清自己的
 */
export function releaseDesktopLease({ force = false } = {}) {
  if (held && releaseNow()) return { ok: true, released: true, mine: true };
  const file = desktopLeasePath();
  const info = readJson(file);
  if (!info) return { ok: true, released: false, reason: '桌面本来就空着' };
  if (Number(info.pid) === process.pid || force) {
    const released = unlinkQuiet(file);
    return { ok: released, released, mine: Number(info.pid) === process.pid, holder: leaseMeta(info) };
  }
  return { ok: false, released: false, reason: '桌面被别的进程占着（要强行收回：force / 「收回桌面」）', holder: leaseMeta(info) };
}

/** 人点了「收回桌面」：不管谁占着，标记作废；下一次来抢锁的直接接管。 */
export function revokeDesktopLease() {
  const file = desktopLeasePath();
  const info = readJson(file);
  if (Number(info?.pid) === process.pid && held) {
    releaseNow();
    return { ok: true, revoked: true, mine: true };
  }
  if (!info) return { ok: true, revoked: false, reason: '桌面本来就空着' };
  try {
    writeFileSync(file, JSON.stringify({ ...info, revokedAt: new Date().toISOString() }));
  } catch (error) {
    return { ok: false, revoked: false, reason: String(error?.message ?? error) };
  }
  return { ok: true, revoked: true, holder: leaseMeta(info) };
}

/** 只给台架用：把本进程这份租约状态清掉（不碰盘上别人的）。 */
export function _resetLocalLeaseForTest() {
  if (held) {
    clearInterval(held.beatTimer);
    clearTimeout(held.idleTimer);
  }
  held = null;
}

export { DesktopBusyError };
