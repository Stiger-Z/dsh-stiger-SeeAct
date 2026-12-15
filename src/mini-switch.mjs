// 用户侧「执行时缩窗」开关（0.66.0）—— 「小窗」那颗胶囊（2026-12-07 起不在界面上了）的数据面。
//
// 为什么要有它：0.64.0 的缩窗当时是**默认开**的（auto ＝ 动手时把 DSH 主窗口缩成贴边置顶小窗），
// 这对「屏幕让出来」是好默认，但有人更习惯窗口别动 —— 那种人需要一个**能按住的开关**。
// **2.19.0 起默认反过来**：off 是默认（用户 2026-12-07 定「默认见行常开、小窗关」），
// 界面上不再留那只手，要缩就在插件配置里显式写 auto（或 POST 这条路由）。
//
// 两条纪律：
//   ① **立即生效**：人点了就按新值走（经 `liveSettings` 的覆盖层），不用重开 DSH；
//   ② **尽力落盘**：能写回插件配置就写（下次启动还算数）；写不了（宿主不给 configEditor）
//      就只在本次运行内有效，并且**如实告诉人**「重启回默认」，不假装存下了。
//
// 与 `gate-switch.mjs` 的区别：那颗是「模型能不能动」的硬开关（不落盘，故意每次启动复位）；
// 这颗是外观类偏好，**要**落盘，语义更接近独立端设置页里的「执行时缩窗」。
import { isLocalRequest } from './version-check.js';

/** 路由前缀（浏览器半侧 `src/client.js` 里的常量必须逐字一致）。 */
export const MINI_ROUTE_BASE = '/dsh-stiger-SeeAct/mini';

/** 两档：off（默认，不缩）/ auto（缩）。 */
export const MINI_MODES = Object.freeze(['auto', 'off']);

/** 胶囊上的短标签（`gui status` 与胶囊共用同一套字）。 */
export const MINI_LABELS = Object.freeze({ auto: '小窗开', off: '小窗关' });

/** 一句话解释（胶囊 tooltip 用同一套字）。 */
export const MINI_NOTES = Object.freeze({
  auto: '执行 see / act / browser 时把 DSH 主窗口缩成贴边置顶小窗，屏幕让出来（显式打开才缩）',
  off: '不缩（默认）：窗口不动',
});

/** 把任意输入规整成合法档位；认不出返回 null（调用方决定报 400 还是回退默认）。 */
export function normalizeMiniMode(value) {
  if (typeof value !== 'string') return null;
  const mode = value.trim().toLowerCase();
  return MINI_MODES.includes(mode) ? mode : null;
}

/**
 * 建一个开关。纯状态机：不碰宿主、不落盘，只记「现在是什么、改了多久、存下没存下」。
 *
 * @param {{log?: (text: string) => void, initial?: string, persist?: (mode: string) => Promise<{ok: boolean, error?: string}>}} [options]
 */
export function createMiniSwitch({ log = () => {}, initial = 'off', persist = null } = {}) {
  let mode = normalizeMiniMode(initial) ?? 'off';
  let since = Date.now();
  let changes = 0;
  /** 最近一次落盘的结果：`true` 存下了 / `false` 没存下（本次有效）/ `null` 还没试过。 */
  let persisted = null;
  let lastError = null;
  /** @type {Set<(mode: string, previous: string) => void>} */
  const listeners = new Set();

  const label = () => MINI_LABELS[mode];
  const note = () => MINI_NOTES[mode];

  return {
    modes: MINI_MODES,
    mode: () => mode,
    label,
    note,
    since: () => since,
    changes: () => changes,
    persisted: () => persisted,
    lastError: () => lastError,
    /** 订阅换档（宿主把新值同步进 liveSettings 的覆盖层）。返回退订函数。 */
    on(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 换档；返回 {ok, changed, mode, error?}。落盘是异步的，这里只认「本进程内已生效」。 */
    set(raw) {
      const next = normalizeMiniMode(raw);
      if (next === null) return { ok: false, changed: false, mode, error: `不认这个值：${String(raw)}（只认 auto / off）` };
      if (next === mode) return { ok: true, changed: false, mode };
      const previous = mode;
      mode = next;
      since = Date.now();
      changes += 1;
      for (const listener of listeners) {
        try {
          listener(mode, previous);
        } catch (error) {
          log(`小窗开关的听众出错：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { ok: true, changed: true, mode };
    },
    /**
     * 把当前档位写回插件配置。没有 persist 就报「存不下」（本次有效）。
     * 写盘成功清掉调用方的覆盖层，让 config 成为唯一真源（否则人再去设置页改会被挡住）。
     */
    async save() {
      if (typeof persist !== 'function') {
        persisted = false;
        lastError = '这个宿主不让插件改自己的配置';
        return { ok: false, error: lastError };
      }
      try {
        const result = await persist(mode);
        persisted = result?.ok === true;
        lastError = persisted ? null : String(result?.error ?? '写配置失败');
        if (!persisted) log(`小窗开关：没存下（本次运行内仍然有效）—— ${lastError}`);
        return { ok: persisted, error: lastError ?? undefined };
      } catch (error) {
        persisted = false;
        lastError = String(error?.message ?? error);
        log(`小窗开关：写配置抛错（本次运行内仍然有效）—— ${lastError}`);
        return { ok: false, error: lastError };
      }
    },
  };
}

function writeJson(response, status, payload) {
  try {
    response.statusCode = status;
    response.setHeader('content-type', 'application/json; charset=utf-8');
    response.setHeader('cache-control', 'no-store');
    response.end(JSON.stringify(payload));
  } catch {
    /* 连接已经断了 */
  }
}

function readJsonBody(request, limit = 4096) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        resolve({ ok: false, message: `请求体太大（>${limit} 字节）` });
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') return resolve({ ok: true, value: {} });
      try {
        const value = JSON.parse(text);
        if (value === null || typeof value !== 'object') return resolve({ ok: false, message: '请求体要是对象' });
        resolve({ ok: true, value });
      } catch {
        resolve({ ok: false, message: '请求体不是合法 JSON' });
      }
    });
    request.on('error', () => resolve({ ok: false, message: '读请求体失败' }));
  });
}

/**
 * 把 `/mini` 一条路由挂到宿主 webServer 上（GET 读状态 / POST 切换）。
 *
 * 启动顺序与 gate 路由同源：插件 apply 时 `webServer` 可能还没就绪，所以优先 `ctx.inject(['webServer'], …)`；
 * 拿不到就静默放弃 —— 胶囊会显示「开关不可用」，但**不影响三个工具与小窗本身**。
 */
export function registerMiniRoutes(ctx, { base = MINI_ROUTE_BASE, miniSwitch = null, settings = null, log = () => {} } = {}) {
  if (!miniSwitch || typeof miniSwitch.set !== 'function') return null;

  /** 宿主侧状态快照（胶囊渲染的唯一真源）。尺寸这些只读，给 tooltip 用。 */
  const snapshot = () => ({
    ok: true,
    miniWindow: miniSwitch.mode(),
    label: miniSwitch.label(),
    note: miniSwitch.note(),
    modes: [...MINI_MODES],
    labels: { ...MINI_LABELS },
    notes: { ...MINI_NOTES },
    width: settings?.miniWidth,
    height: settings?.miniHeight,
    idleSec: settings?.miniIdleSec,
    snap: settings?.miniSnap,
    persisted: miniSwitch.persisted(),
    error: miniSwitch.lastError() ?? undefined,
    since: miniSwitch.since(),
    changes: miniSwitch.changes(),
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
        if (!isLocalRequest(request)) return fail(403, 'forbidden', '只允许本机访问（远程请求不能改缩窗）');
        const method = request.method === undefined ? 'GET' : request.method;
        if (method === 'GET' || method === 'HEAD') return writeJson(response, 200, snapshot());
        if (method !== 'POST') return fail(405, 'method', '读状态用 GET，切换用 POST');
        readJsonBody(request).then(async (body) => {
          if (!body.ok) return fail(400, 'bad-request', body.message);
          const target = body.value?.miniWindow ?? body.value?.mode ?? body.value?.value;
          const applied = miniSwitch.set(target);
          if (!applied.ok) return fail(400, 'bad-mode', applied.error);
          const saved = applied.changed ? await miniSwitch.save() : { ok: miniSwitch.persisted() === true };
          return writeJson(response, 200, { ...snapshot(), changed: applied.changed, saved });
        }, () => fail(400, 'bad-request', '读请求体失败'));
      } catch (error) {
        return writeJson(response, 500, { ok: false, problem: 'unknown', message: String(error?.message ?? error) });
      }
    };

    try {
      const dispose = webServer.register({ kind: 'exact', path: base, handler });
      return typeof dispose === 'function' ? dispose : () => {};
    } catch (error) {
      log(`register mini route failed: ${error instanceof Error ? error.message : String(error)}`);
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
      log(`inject webServer failed (mini route): ${error instanceof Error ? error.message : String(error)}`);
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
