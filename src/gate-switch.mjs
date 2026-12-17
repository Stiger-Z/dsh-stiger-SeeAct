// 用户侧硬开关（0.16.0）—— 输入框左下那颗胶囊的**数据面**与状态机。
//
// 为什么要有它：0.11.17 的「工具级门」是**模型**按判据自己开门（`gui({action:"open"})`）。
// 对「AI 会不会突然点我电脑」这类担心，模型的自律不构成保证 —— 人需要一只能按住的手。
// 于是加一个**人**的开关：0.18.0 起默认「常开」（用户 2026-11-12 定：反复开关反而更贵，
// 一次 toggle 让整段提示词前缀失效 ≈¥0.13，不如一直挂着），人可切「自动」/「强制关」。
//
//   on    常开（0.18.0 起的默认）：三个工具对每个 agent 一直挂着，不用 gui open；
//         模型 close 会被忽略（`USER_FORCED_OPEN`）—— 门由人按着
//   auto  模型按判据自己开：新 agent 先收着，`gui open` 才出现（0.11.17–0.17.2 的老行为）
//   off   人强制关：模型调 `gui open` 会被拒（`USER_LOCKED`），工具对每个 agent 收着
//
// 三条纪律（与浏览器半侧一致）：
//   ① 默认由人定：0.18.0 起是 on（常开）；想回到「先收起、按需再开」就切到 auto。
//   ② 开关只在**本次宿主运行内**有效，重启回到默认 —— 不落盘，避免「昨天关了、今天忘开」。
//   ③ 数据面只在**本机回环**提供服务（与版本卡同一套 `isLocalRequest` 门禁），远程访问进来的请求一律 403。
import { isLocalRequest } from './version-check.js';

/** 三个合法模式（顺序即胶囊的循环顺序）。 */
export const USER_SWITCH_MODES = Object.freeze(['auto', 'on', 'off']);
/** 0.18.0：默认「常开」—— 反复开关比一直挂着贵（一次 toggle 让提示词前缀失效 ≈¥0.13）。 */
export const DEFAULT_USER_SWITCH = 'on';
/** 路由前缀（浏览器半侧 `src/client.js` 里的常量必须逐字一致）。 */
export const GATE_ROUTE_BASE = '/dsh-stiger-SeeAct/gate';

/** 给人看的短标签（`gui status` 与胶囊共用同一套字）。 */
export const USER_SWITCH_LABELS = Object.freeze({ auto: '自动', on: '常开', off: '强制关' });
/** 一句话解释（胶囊的 tooltip 用同一套字）。 */
export const USER_SWITCH_NOTES = Object.freeze({
  auto: '模型按判据自己开门：新会话先收着，要用再 gui open（老行为）',
  on: '默认：三个工具一直挂着，不用 gui open',
  off: '人强制关着：模型调 gui open 也会被拒绝',
});

/** 把任意输入规整成合法模式；认不出返回 null（调用方决定报 400 还是回退默认）。 */
export function normalizeUserSwitchMode(value) {
  if (typeof value !== 'string') return null;
  const mode = value.trim().toLowerCase();
  return USER_SWITCH_MODES.includes(mode) ? mode : null;
}

/**
 * 建一个开关。纯状态机：不碰宿主、不落盘，只记「现在是什么、改了多久」。
 *
 * @param {{log?: (text: string) => void, initial?: string}} [options]
 */
export function createUserSwitch({ log = () => {}, initial = DEFAULT_USER_SWITCH } = {}) {
  let mode = normalizeUserSwitchMode(initial) ?? DEFAULT_USER_SWITCH;
  let since = Date.now();
  let changes = 0;
  /** @type {Set<(mode: string, previous: string) => void>} */
  const listeners = new Set();

  const label = () => USER_SWITCH_LABELS[mode];
  const note = () => USER_SWITCH_NOTES[mode];

  return {
    modes: USER_SWITCH_MODES,
    mode: () => mode,
    label,
    note,
    since: () => since,
    changes: () => changes,
    /** 一行给人看的：`自动（模型按判据自己开门）`。 */
    describe: () => `${label()}（${note()}）`,
    /**
     * 切到某个模式。相同模式是幂等的（不触发监听器、不计数）。
     * @returns {{ok: boolean, mode: string, changed: boolean, error?: string}}
     */
    set(next) {
      const target = normalizeUserSwitchMode(next);
      if (target === null) {
        const error = `不认识的开关值：${typeof next === 'string' ? next : typeof next}（只有 ${USER_SWITCH_MODES.join(' / ')}）`;
        log(`用户开关：${error}`);
        return { ok: false, mode, changed: false, error };
      }
      if (target === mode) return { ok: true, mode, changed: false };
      const previous = mode;
      mode = target;
      since = Date.now();
      changes += 1;
      log(`用户开关：${USER_SWITCH_LABELS[previous]} → ${label()}`);
      for (const listener of [...listeners]) {
        try {
          listener(mode, previous);
        } catch (error) {
          log(`用户开关：监听器出错（不影响开关）—— ${error?.message ?? error}`);
        }
      }
      return { ok: true, mode, changed: true };
    },
    /** 订阅变化，返回注销函数。 */
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * 把开关接到门上（0.16.0）：开关一变就把新模式落到所有已绑定的 agent。
 * 路由里也会调一次 `gate.applyPolicy()`（从胶囊切的那一刻即时生效）；这里兜住「开关被别的入口改了」的情况。
 *
 * @returns {() => void} 注销函数
 */
export function wireUserSwitch(userSwitch, gate, { log = () => {} } = {}) {
  if (!userSwitch || typeof userSwitch.subscribe !== 'function') return () => {};
  return userSwitch.subscribe(() => {
    try {
      gate?.applyPolicy?.();
    } catch (error) {
      log(`用户开关：落地失败（不影响开关本体）—— ${error?.message ?? error}`);
    }
  });
}

/** 统一的 JSON 响应（no-store：胶囊每次轮询都要新结果）。 */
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

/** 读请求体（POST 只有几十字节；>4 KB 直接当坏请求）。永不 reject。 */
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
 * 把 `/gate` 一条路由挂到宿主 webServer 上（GET 读状态 / POST 切换）。
 *
 * 启动顺序的坑与版本卡同源（见 `version-check.js` 的 `registerVersionRoutes`）：插件 apply 时
 * `webServer` 可能还没就绪，所以优先 `ctx.inject(['webServer'], …)`；拿不到就静默放弃 —— 胶囊会显示
 * 「开关不可用」，但**不影响三个工具**。
 */
export function registerGateRoutes(ctx, { base = GATE_ROUTE_BASE, userSwitch = null, gate = null, log = () => {} } = {}) {
  if (!userSwitch || typeof userSwitch.set !== 'function') return null;

  /** 宿主侧状态快照（胶囊渲染的唯一真源）。 */
  const snapshot = () => ({
    ok: true,
    mode: userSwitch.mode(),
    label: userSwitch.label(),
    note: userSwitch.note(),
    modes: [...USER_SWITCH_MODES],
    labels: { ...USER_SWITCH_LABELS },
    notes: { ...USER_SWITCH_NOTES },
    supported: typeof gate?.support !== 'function' ? false : gate.support() !== false,
    agents: typeof gate?.size === 'function' ? gate.size() : 0,
    openAgents: typeof gate?.countOpen === 'function' ? gate.countOpen() : 0,
    since: userSwitch.since(),
    changes: userSwitch.changes(),
  });

  const mount = (target) => {
    let webServer;
    try {
      webServer = target !== null && typeof target === 'object' && typeof target.get === 'function' ? target.get('webServer') : undefined;
    } catch {
      webServer = undefined;
    }
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return null;

    const handler = (request, response) => {
      const fail = (status, problem, message) => writeJson(response, status, { ok: false, problem, message });
      try {
        if (!isLocalRequest(request)) return fail(403, 'forbidden', '只允许本机访问（远程请求不能开关桌面控制）');
        const method = request.method === undefined ? 'GET' : request.method;
        if (method === 'GET' || method === 'HEAD') return writeJson(response, 200, snapshot());
        if (method !== 'POST') return fail(405, 'method', '读状态用 GET，切换用 POST');
        readJsonBody(request).then((body) => {
          if (!body.ok) return fail(400, 'bad-request', body.message);
          const target = body.value?.mode ?? body.value?.value;
          const applied = userSwitch.set(target);
          if (!applied.ok) return fail(400, 'bad-mode', applied.error);
          // 立刻把新策略落到所有已绑定的 agent 上（新 agent 由 bind() 按同一 policy 处理）。
          let policyError = null;
          try {
            gate?.applyPolicy?.();
          } catch (error) {
            policyError = String(error?.message ?? error);
            log(`用户开关：落地失败（不影响开关本体）—— ${policyError}`);
          }
          return writeJson(response, 200, { ...snapshot(), changed: applied.changed, policyError });
        });
      } catch (error) {
        return writeJson(response, 500, { ok: false, problem: 'unknown', message: String(error?.message ?? error) });
      }
    };

    try {
      const dispose = webServer.register({ kind: 'exact', path: base, handler });
      return typeof dispose === 'function' ? dispose : () => {};
    } catch (error) {
      log(`register gate route failed: ${error instanceof Error ? error.message : String(error)}`);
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
      log(`inject webServer failed (gate route): ${error instanceof Error ? error.message : String(error)}`);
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

  const dispose = mount(ctx);
  return dispose;
}
