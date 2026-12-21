/**
 * approval-desk.mjs — 审批卡的宿主半侧（0.36.0）：把 `NEEDS_APPROVAL` 变成「输入框上方一张卡，等人点」。
 *
 * 为什么要有它：引擎早就会拦（`settings.approvals` 开着时 `src\core\run-act.mjs` / `run-browser.mjs`
 * 回 `NEEDS_APPROVAL` + `approval` 元数据，一个动作都不做），但 **DSH 里没人接那一棒** ——
 * 回执是给模型看的文本，模型只能在对话里问一句；人答「可以」也传不回引擎（工具调用已经结束了）。
 * 于是「操作模式 = 操作时询问」在 DSH 里退化成「每次都要跟模型多聊一轮」。
 *
 * 这张桌子（desk）只管三件事：
 *   · 挂住：待批的调用进 `pending`，给客户端半侧一条本机 HTTP 路由去读（GET）；
 *   · 决定：人点「允许 / 拒绝」→ POST 回来 → 挂住的工具调用带着人的意思继续往下走；
 *   · 超时：`waitMs`（默认 40 s）内没人点就当「没人批」，按没执行收尾 —— 宁可少做，不可误做。
 *
 * 三条不许做坏的边界（与 `gate-switch.mjs` 同一套）：
 *   · **只服务本机**：远程 403（`isLocalRequest`），响应 `cache-control: no-store`；
 *   · **决定只认 POST + 一次性 id**：id 宿主生成，决定完立刻从 `pending` 删掉，重放回 404；
 *   · **没有客户端半侧就别挂人**：没人轮询（插件壳没加载 / 页面没开）时立刻回 `no-client`，
 *     调用方退回「模型在对话里问」的老路 —— **绝不让人白等**，也绝不悄悄放行。
 *
 * 与 `gate-switch.mjs` 的关系：两个数据面**故意不复用**（那边是 30 行 JSON 小工具，私有），
 * 免得改开关的手感时把审批链路带上；口径（本机 / no-store / 一次性 id）两边必须一致。
 */
import { randomBytes } from 'node:crypto';

import { isLocalRequest } from './version-check.js';

/** 审批卡的数据面（客户端半侧按这个路径轮询）。 */
export const APPROVAL_ROUTE_BASE = '/dsh-stiger-SeeAct/approval';

/**
 * 等人点卡的耐心（毫秒）。
 *
 * 为什么不给更长：DSH 对 `act` 的单次调用看门狗是 60 s（`src\core\client-definitions.mjs` 的
 * `TOOL_TIMEOUT_MS`），人不在时挂太久只会让模型收到一条宿主的超时错误，比「没人点」更难解释。
 * 人在屏幕前时（卡片就在输入框上方）几秒就点了；不在就按没批处理，下一轮再说。
 */
export const APPROVAL_WAIT_MS = 40_000;

/** 多久没收到客户端轮询 = 界面没开（此时不挂人，直接回 no-client）。 */
export const APPROVAL_POLL_STALE_MS = 10_000;

/** 人能做的两个决定。 */
export const APPROVAL_DECISIONS = Object.freeze(['allow', 'deny']);

/** 一次 ask 可能的结局。 */
export const APPROVAL_OUTCOMES = Object.freeze(['allow', 'deny', 'timeout', 'no-client', 'cancelled']);

const OUTCOME_COUNT_KEY = {
  allow: 'allow',
  deny: 'deny',
  timeout: 'timeout',
  'no-client': 'noClient',
  cancelled: 'cancelled',
};

/**
 * 建一张审批桌。
 *
 * @param {object} [options]
 * @param {(line: string) => void} [options.log]        日志出口（stderr）
 * @param {number} [options.waitMs]                     等人点头的耐心（毫秒）
 * @param {number} [options.pollStaleMs]                多久没轮询算「界面没开」
 * @param {number} [options.historyLimit]               保留多少条已决记录（诊断用）
 * @param {() => number} [options.now]                  时间源（台架可替换）
 */
export function createApprovalDesk(options = {}) {
  const {
    log = () => {},
    waitMs = APPROVAL_WAIT_MS,
    pollStaleMs = APPROVAL_POLL_STALE_MS,
    historyLimit = 20,
    now = () => Date.now(),
  } = options;

  /** id → 待批条目（同一时刻可以有多张卡，界面按 at 先来先显示）。 */
  const pending = new Map();
  /** 最近的决定（只用于诊断与台架断言，不进工具面）。 */
  const history = [];
  const counts = { asked: 0, allow: 0, deny: 0, timeout: 0, noClient: 0, cancelled: 0, polls: 0 };

  let lastPollAt = 0;
  /** null = 还没挂过路由（未知），true / false = 宿主给不给 webServer。 */
  let routeMounted = null;
  let disposed = false;

  const patienceMs = Number.isFinite(waitMs) && waitMs > 0 ? Math.floor(waitMs) : APPROVAL_WAIT_MS;
  const staleMs = Number.isFinite(pollStaleMs) && pollStaleMs > 0 ? Math.floor(pollStaleMs) : APPROVAL_POLL_STALE_MS;

  function record(entry, outcome) {
    history.push({
      id: entry.id,
      tool: entry.tool,
      action: entry.action,
      at: entry.at,
      outcome,
      waitedMs: now() - entry.at,
    });
    if (history.length > historyLimit) history.splice(0, history.length - historyLimit);
  }

  /** 给客户端半侧看的形态：只有人能读的那几个字段，**不带调用参数原文**。 */
  function view(entry) {
    return {
      id: entry.id,
      tool: entry.tool,
      action: entry.action,
      source: entry.source,
      title: entry.title,
      lines: [...entry.lines],
      kind: entry.kind,
      reason: entry.reason,
      irreversible: entry.irreversible === true,
      at: entry.at,
      ageMs: now() - entry.at,
      waitMs: entry.waitMs,
    };
  }

  /** 界面上是否有人在看（决定要不要挂人等）：挂过路由但没人轮询 = 界面没开。 */
  function clientSeen(at = now()) {
    if (routeMounted === false) return false;
    return at - lastPollAt < staleMs;
  }

  /** 把一条待批的结局定下来（幂等：已经定过就返回 false）。 */
  function settle(entry, outcome) {
    if (!pending.has(entry.id)) return false;
    pending.delete(entry.id);
    if (entry.timer !== null) {
      try {
        clearTimeout(entry.timer);
      } catch {
        /* 定时器已经烧掉了 */
      }
      entry.timer = null;
    }
    const key = OUTCOME_COUNT_KEY[outcome] ?? 'cancelled';
    counts[key] = (counts[key] ?? 0) + 1;
    record(entry, outcome);
    entry.finish(outcome);
    return true;
  }

  /**
   * 挂起一次等批：立刻回 `{ id, outcome, view }`，`outcome` 在人点卡 / 超时 / 界面不在时定下来。
   *
   * @param {object} request
   * @param {string} request.tool      工具名（see / act / browser）
   * @param {string} [request.action]  动作名（click / key / …）
   * @param {string} request.title     一句话说人话（卡片标题，如「点击「保存」」）
   * @param {string[]} [request.lines] 卡片正文的几行（目标 / 动作 / 风险）
   * @param {string} [request.kind]    风险类目（payment / delete / submit / exit / security）
   * @param {string} [request.reason]  引擎或分类器给的说明
   * @param {boolean} [request.irreversible]
   * @param {string} [request.source]  'host'（插件自己抢在派发前拦的）或 'engine'（引擎拦下的）
   */
  function ask(request = {}) {
    const title = String(request.title ?? '').trim() || '见行要动你的屏幕';
    const entry = {
      id: randomBytes(8).toString('hex'),
      tool: String(request.tool ?? '').trim(),
      action: String(request.action ?? '').trim(),
      title,
      lines: Array.isArray(request.lines) ? request.lines.map((line) => String(line)).filter(Boolean).slice(0, 6) : [],
      kind: String(request.kind ?? '').trim(),
      reason: String(request.reason ?? '').trim(),
      irreversible: request.irreversible === true,
      source: request.source === 'engine' ? 'engine' : 'host',
      at: now(),
      waitMs: patienceMs,
      timer: null,
      finish: null,
    };
    counts.asked += 1;

    let finish = null;
    const outcome = new Promise((resolve) => {
      finish = resolve;
    });
    entry.finish = finish;

    if (disposed) {
      counts.cancelled += 1;
      record(entry, 'cancelled');
      finish('cancelled');
      return { id: entry.id, outcome, view: view(entry) };
    }

    // 界面没开（没有客户端半侧轮询）：不挂人，让调用方退回「模型在对话里问」。
    if (!clientSeen(entry.at)) {
      counts.noClient += 1;
      record(entry, 'no-client');
      finish('no-client');
      return { id: entry.id, outcome, view: view(entry) };
    }

    pending.set(entry.id, entry);
    const timer = setTimeout(() => settle(entry, 'timeout'), patienceMs);
    if (typeof timer?.unref === 'function') timer.unref();
    entry.timer = timer;
    log(`审批卡：等「${title}」的决定（id ${entry.id}，${Math.round(patienceMs / 1000)} s 没点就当没批）`);
    return { id: entry.id, outcome, view: view(entry) };
  }

  /**
   * 人的决定（HTTP POST 或台架直调）。
   *
   * @returns {{ok: boolean, id?: string, decision?: string, problem?: string, message?: string}}
   */
  function decide(id, decision) {
    const entry = pending.get(String(id ?? '').trim());
    if (!entry) {
      return { ok: false, problem: 'not-found', message: '这张卡不在了（已过期，或者已经点过）' };
    }
    const value = String(decision ?? '').trim().toLowerCase();
    if (!APPROVAL_DECISIONS.includes(value)) {
      return { ok: false, problem: 'bad-decision', message: `决定只能是 ${APPROVAL_DECISIONS.join(' / ')}` };
    }
    settle(entry, value);
    return { ok: true, id: entry.id, decision: value };
  }

  /** 待批队列（先来的在前）。 */
  function list() {
    return [...pending.values()].sort((a, b) => a.at - b.at).map(view);
  }

  /** 客户端每次轮询都调一次：这就是「界面还在」的证据。 */
  function touch() {
    lastPollAt = now();
    counts.polls += 1;
    return lastPollAt;
  }

  /** 诊断 / 台架用。 */
  function stats() {
    return {
      ...counts,
      pending: pending.size,
      clientSeen: clientSeen(),
      lastPollAgoMs: lastPollAt === 0 ? null : now() - lastPollAt,
      waitMs: patienceMs,
      routeMounted,
      recent: history.slice(-5),
    };
  }

  /** 插件停用 / 进程收尾：挂着的都按「没批」收，别把 promise 留成谜。 */
  function dispose() {
    disposed = true;
    for (const entry of [...pending.values()]) settle(entry, 'cancelled');
  }

  /** 路由挂没挂上（false = 宿主没有 webServer，卡片永远不可能出现）。 */
  function setRouteMounted(flag) {
    routeMounted = flag === true ? true : flag === false ? false : null;
  }

  return {
    ask,
    decide,
    list,
    touch,
    stats,
    dispose,
    clientSeen,
    setRouteMounted,
    route: APPROVAL_ROUTE_BASE,
    waitMs: patienceMs,
  };
}

/* ------------------------------------------------------------------ 路由 */

/** 统一的 JSON 响应（no-store：卡片每次轮询都要新结果）。 */
function writeJson(response, status, payload) {
  let body;
  try {
    body = JSON.stringify(payload);
  } catch {
    body = JSON.stringify({ ok: false, problem: 'unknown', message: '结果序列化失败' });
  }
  const buffer = Buffer.from(body, 'utf8');
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': buffer.length,
    'x-content-type-options': 'nosniff',
  });
  response.end(buffer);
}

/** 读请求体（POST 只有几十字节；>4 KB 当坏请求）。永不 reject。 */
function readJsonBody(request, limit = 4096) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    const finish = (value) => resolve(value);
    try {
      request.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          finish({ ok: false, message: '请求体太大' });
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (text === '') return finish({ ok: true, value: {} });
        try {
          const value = JSON.parse(text);
          if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            return finish({ ok: false, message: '请求体必须是一个对象' });
          }
          return finish({ ok: true, value });
        } catch (error) {
          return finish({ ok: false, message: `请求体不是 JSON：${error?.message ?? error}` });
        }
      });
      request.on('error', (error) => finish({ ok: false, message: String(error?.message ?? error) }));
    } catch (error) {
      finish({ ok: false, message: String(error?.message ?? error) });
    }
  });
}

/**
 * 把 `/approval` 一条路由挂到宿主 webServer 上（GET 读待批队列 / POST 给决定）。
 *
 * 启动顺序的坑与版本卡、开关同源：插件 apply 时 `webServer` 可能还没就绪，所以先
 * `ctx.inject(['webServer'], …)`；拿不到就静默放弃（卡片不会出现，工具照旧可用，只是退回
 * 「模型在对话里问」）。**不影响三个工具**。
 */
export function registerApprovalRoutes(ctx, { base = APPROVAL_ROUTE_BASE, desk = null, log = () => {} } = {}) {
  if (!desk || typeof desk.ask !== 'function') return null;

  const mount = (target) => {
    let webServer;
    try {
      webServer = target !== null && typeof target === 'object' && typeof target.get === 'function' ? target.get('webServer') : undefined;
    } catch {
      webServer = undefined;
    }
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
      desk.setRouteMounted(false);
      return null;
    }

    const handler = (request, response) => {
      const fail = (status, problem, message) => writeJson(response, status, { ok: false, problem, message });
      try {
        if (!isLocalRequest(request)) return fail(403, 'forbidden', '只允许本机访问（远程请求不能替人批动作）');
        const method = request.method === undefined ? 'GET' : request.method;
        if (method === 'GET' || method === 'HEAD') {
          desk.touch();
          return writeJson(response, 200, {
            ok: true,
            pending: desk.list(),
            waitMs: desk.waitMs,
            now: Date.now(),
          });
        }
        if (method !== 'POST') return fail(405, 'method', '读待批用 GET，给决定用 POST');
        readJsonBody(request).then((body) => {
          if (!body.ok) return fail(400, 'bad-request', body.message);
          const decided = desk.decide(body.value?.id, body.value?.decision);
          if (!decided.ok) return writeJson(response, decided.problem === 'not-found' ? 404 : 400, decided);
          return writeJson(response, 200, { ...decided, pending: desk.list() });
        });
      } catch (error) {
        return writeJson(response, 500, { ok: false, problem: 'unknown', message: String(error?.message ?? error) });
      }
    };

    try {
      const dispose = webServer.register({ kind: 'exact', path: base, handler });
      desk.setRouteMounted(true);
      return typeof dispose === 'function' ? dispose : () => {};
    } catch (error) {
      desk.setRouteMounted(false);
      log(`register approval route failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };

  if (typeof ctx?.inject === 'function') {
    let disposeRoutes = null;
    let fiber = null;
    try {
      fiber = ctx.inject(['webServer'], (webCtx) => {
        disposeRoutes = mount(webCtx);
        if (disposeRoutes !== null && typeof webCtx.effect === 'function') {
          try {
            webCtx.effect(() => disposeRoutes);
          } catch {
            /* 注销不了就留给进程退出 */
          }
        }
      });
    } catch (error) {
      desk.setRouteMounted(false);
      log(`inject webServer failed (approval route): ${error instanceof Error ? error.message : String(error)}`);
    }
    const stopInject =
      typeof fiber === 'function'
        ? fiber
        : fiber !== null && typeof fiber === 'object' && typeof fiber.dispose === 'function'
          ? () => fiber.dispose()
          : null;
    if (stopInject !== null || disposeRoutes !== null) {
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        try {
          stopInject?.();
        } catch {
          /* 已经停了 */
        }
        try {
          disposeRoutes?.();
        } catch {
          /* 已经没了 */
        }
      };
    }
  }

  return mount(ctx);
}
