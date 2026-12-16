/**
 * session-scope.mjs — 「开了只在用它的那段活里开着」（0.11.16 加）
 *
 * 为什么要有：0.11.16 查过账 —— 常开只 ¥0.0002/步（缓存命中价），但**一次 toggle** 让前缀全失效、
 * 下一步要多读 ≈67k token ≈ **¥0.13**。所以正确的节奏是「一次开、一次关」，关的时机只能是
 * 「这段活用完了」；不能按任务关（太贵），也不能忘了关（下一个会话白占预算，还可能乱开 GUI）。
 * 人记不住、模型换会话就丢 —— 那就交给**会话生命周期事件**：
 *   ① 用它的那个会话被关掉 / 归档（`session/disposed`）→ 关；
 *   ② 新的顶层会话开始了（`session/created`）→ 关（活已经换会话；也顺手兜住「上次退出忘了关」）。
 * 子代理 / 队友的会话（`origin: 'subagent'` 或 `delegationDepth > 0`）**不算**：
 * 一次委派就把工具收走是最坏的时机，所以默认跳过它们。
 *
 * 关的方式：宿主服务 `pluginManager.setBundleEnabled(name, false)` —— 就是插件页那个开关调的同一个方法
 * （宿主里标 `@Remote`）。拿不到这个服务（命令行宿主、旧宿主）时只写日志、绝不抛错：
 * 三个工具不能因为收尾逻辑把插件带崩。
 *
 * 关的动作推到下一拍再执行：宿主收到 `setBundleEnabled(false)` 会 reload 插件表，
 * 在自己的事件派发栈里同步改它容易和派发打架（也容易关掉正在跑的这段回调）。
 */

/** 两种口径：`session` = 会话结束就关；`keep` = 开着就一直开着（老行为，给「我就要它常开」的人）。 */
export const SESSION_SCOPE_MODES = ['session', 'keep'];
export const DEFAULT_SESSION_SCOPE = 'session';

/** 归一：不认识的写法一律当默认（设置页传坏了也不该变成「永不关」或「立刻关」）。 */
export function normalizeSessionScope(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return SESSION_SCOPE_MODES.includes(value) ? value : DEFAULT_SESSION_SCOPE;
}

/**
 * 这个会话是不是「子代理 / 队友」的会话。子代理会话带 `origin: 'subagent'` 或 `delegationDepth > 0`；
 * 两者都可能缺（`delegationDepth` 是 optional），所以两个都看。
 */
export function isChildSession(session) {
  if (session === null || typeof session !== 'object') return false;
  if (session.origin === 'subagent') return true;
  const depth = session.delegationDepth;
  return typeof depth === 'number' && Number.isFinite(depth) && depth > 0;
}

/**
 * 纯决策：什么事件该关。不碰宿主，便于自检直接喂假事件。
 * `disable(reason)` 只调用一次（`closed` 是闩，防 created + disposed 双触发关两次）。
 *
 * @param {{disable?: (reason: string) => void, log?: (text: string) => void, includeChildSessions?: boolean}} [options]
 */
export function createSessionScope({ disable, log = () => {}, includeChildSessions = false } = {}) {
  const state = { closed: false, reason: '', events: 0 };
  const counts = (session) => includeChildSessions || !isChildSession(session);

  const close = (reason) => {
    if (state.closed) return false;
    state.closed = true;
    state.reason = reason;
    try {
      disable?.(reason);
    } catch (error) {
      log(`会话级自动关闭：请求关闭时抛错 —— ${error?.message ?? error}`);
    }
    return true;
  };

  return {
    state,
    /** 新会话开始：活换会话了，关。子代理会话不算。 */
    onSessionCreated(session) {
      state.events += 1;
      if (!counts(session)) return false;
      return close('新的会话开始了（这段活换了会话）');
    },
    /** 会话结束 / 归档：这段活完了，关。子代理会话不算。 */
    onSessionDisposed(session) {
      state.events += 1;
      if (!counts(session)) return false;
      return close('用它的会话结束了');
    },
  };
}

/**
 * 挂到宿主：监听两个会话事件，到点调 `pluginManager.setBundleEnabled(bundleName, false)`。
 *
 * @param {any} ctx 插件 ctx（要有 `on`；`get` 用来拿 pluginManager）
 * @param {{bundleName: string, mode?: string, log?: (text: string) => void,
 *          includeChildSessions?: boolean, schedule?: (run: () => void) => void,
 *          disable?: (reason: string) => void}} options
 * @returns {{dispose: () => void, scope: ReturnType<typeof createSessionScope>} | null}
 *   `keep` 模式返回 null（什么都不挂）。
 */
export function installSessionScope(ctx, options = {}) {
  const mode = normalizeSessionScope(options.mode);
  const log = options.log ?? (() => {});
  if (mode !== 'session') {
    log(`会话级自动关闭：关（mode=${mode}）—— 开着就一直开着，不会自己收`);
    return null;
  }
  const bundleName = options.bundleName;
  if (typeof bundleName !== 'string' || bundleName.trim() === '') {
    throw new TypeError('installSessionScope 需要 bundleName');
  }
  const schedule =
    options.schedule ??
    ((run) => {
      const timer = setTimeout(run, 0);
      timer?.unref?.();
    });
  const managerOf = () => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get('pluginManager') : undefined;
    } catch {
      return undefined;
    }
  };

  const requestDisable = (reason) => {
    const finish = () => {
      const manager = managerOf();
      if (typeof manager?.setBundleEnabled !== 'function') {
        log(`会话级自动关闭：要关（${reason}）但拿不到 pluginManager，跳过（工具不受影响）`);
        return;
      }
      try {
        const result = manager.setBundleEnabled(bundleName, false);
        if (result !== null && typeof result === 'object' && typeof result.catch === 'function') {
          result.catch((error) => log(`会话级自动关闭失败：${error?.message ?? error}`));
        }
        log(`会话级自动关闭：${reason} → 已请求关闭 ${bundleName}`);
      } catch (error) {
        log(`会话级自动关闭失败：${error?.message ?? error}`);
      }
    };
    if (typeof options.disable === 'function') {
      options.disable(reason);
      return;
    }
    schedule(finish);
  };

  const scope = createSessionScope({
    disable: requestDisable,
    log,
    includeChildSessions: options.includeChildSessions === true,
  });

  const wire = (name, handler) => {
    try {
      const off = ctx.on(name, handler, { global: true });
      return typeof off === 'function' ? off : null;
    } catch {
      try {
        const off = ctx.on(name, handler);
        return typeof off === 'function' ? off : null;
      } catch (error) {
        log(`会话级自动关闭：订阅 ${name} 失败（不影响工具）—— ${error?.message ?? error}`);
        return null;
      }
    }
  };

  const offCreated = wire('session/created', (session) => scope.onSessionCreated(session));
  const offDisposed = wire('session/disposed', (session) => scope.onSessionDisposed(session));
  log(`会话级自动关闭已装：mode=session（会话结束或换新会话时自动 set_bundle false）`);

  return {
    scope,
    dispose() {
      for (const off of [offCreated, offDisposed]) {
        try {
          off?.();
        } catch {
          /* 已经注销 */
        }
      }
    },
  };
}
