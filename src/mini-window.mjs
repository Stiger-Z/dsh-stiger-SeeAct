/**
 * mini-window.mjs —— 执行 see / act / browser 时把见行宿主窗口缩成贴边置顶小窗（0.64.0）。
 *
 * **默认不缩（2.19.0 起）**：`miniWindow` 默认 `off`，只有配置里显式写 `auto` 才走下面这套。
 * 2026-12-07 用户定「默认见行常开、小窗关」，当时只改了本机 profile，代码默认还是 auto ——
 * 别人新装插件照样一动手就缩（2026-12-14 用户报的正是这个）。要缩的人设 auto。
 *
 * 为什么是插件层而不是工具参数：这是**别人的体验习惯**，不是模型的决策。独立端（SeeAct.exe）一直这样：
 * 动手时自己的窗缩成小窗贴边置顶，屏幕让出来给人看发生了什么，人还能在小窗里按 Esc 停。
 * DSH 桌面端这扇窗就是 DSH 主窗 —— 让它整屏盖住被操作的程序，等于人看不见见行在干什么。
 *
 * 三层分工（与 hideHost 同一套）：
 *   ① 动手前缩：本文件在工具 `execute` 外面包一层，第一次真动手时调 `act miniHost`；
 *   ② 停手后还：每次调用返回后重置一个 idle 计时器（`miniIdleSec`，默认 20 s），到点调 `act restoreHost`；
 *   ③ 兜底：后端还有 TTL 自动还原 + 标记文件启动恢复（见 vendor\scripts\windows-uia.ps1 的 mini 段）。
 *
 * 约束：
 *   - **永不因为缩窗失败而失败**：拿不到窗口 / 后端没起 / 宿主不是窗口化程序，都只是少一件事，工具照跑。
 *   - `status` / `arm` / `restoreHost` / `hideHost` / `miniHost` 这些不存在「动手」语义的动作不缩；
 *   - 同一时刻只按一次（并发调用用 busy 挡）；失败后 30 s 内不再试，免得每次调用都白等一次超时。
 */

/** 这些动作只是查状态 / 收放自己，不构成「动手」，不缩窗（一律小写——进这里之前 action 已 toLowerCase）。 */
// 2026-12-03：剪贴板读 / 写、进程查询都不需要看一眼界面（纯数据搬运），没必要为它们把宿主窗收起来再放回。
const QUIET_ACTIONS = new Set(['status', 'arm', 'hidehost', 'restorehost', 'minihost', 'help', 'clipboardread', 'clipboardwrite', 'processes']);

/** 一条工具调用要不要先缩窗。 */
export function shouldMini(tool, args) {
  const name = String(tool ?? '');
  if (name !== 'see' && name !== 'act' && name !== 'browser') return false;
  const action = String(args?.action ?? '').trim().toLowerCase();
  if (name === 'act' && QUIET_ACTIONS.has(action)) return false;
  // see/browser 只有 status 是纯查询；其余（shot/ocr/watch/click/...）都算在看/在动
  if (action === 'status') return false;
  return true;
}

/**
 * @param {object} options
 * @param {object} options.settings   活设置（每次读，所以设置页改完即时生效）
 * @param {(tool: string, args: object) => Promise<object>} options.call  MCP 客户端 `callTool`
 * @param {(line: string) => void} [options.log]
 */
export function createMiniWindow({ settings, call, log = () => {} } = {}) {
  if (typeof call !== 'function') {
    return { wrap: (definition) => definition, restore: async () => {}, status: () => ({ active: false }) };
  }

  let active = false;
  let busy = false;
  let retryAt = 0;
  let timer = null;
  let disposed = false;

  const config = () => ({
    mode: String(settings?.miniWindow ?? 'off'),
    // 设置层已经 clamp 过一遍（settings.mjs），这里再兜一层：乱填的宽度不能变成负数或 0 传下去
    width: clampInt(settings?.miniWidth, 520, 4000, 520),
    height: clampInt(settings?.miniHeight, 600, 4000, 600),
    idleMs: clampInt(settings?.miniIdleSec, 3, 600, 20) * 1000,
    snap: String(settings?.miniSnap ?? 'right-bottom'),
  });

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  /** MCP 调用回执 → 成功与否（服务端的结构化回执在 structuredContent.ok / meta.ok）。 */
  function callOk(result) {
    if (!result || result.isError) return false;
    if (result.structuredContent && result.structuredContent.ok === false) return false;
    return true;
  }

  async function mini() {
    if (disposed || active || busy) return;
    const cfg = config();
    if (cfg.mode !== 'auto') return;
    if (Date.now() < retryAt) return;
    busy = true;
    try {
      const result = await call('act', {
        action: 'miniHost',
        miniWidth: cfg.width,
        miniHeight: cfg.height,
        miniSnap: cfg.snap,
      });
      if (callOk(result)) {
        active = true;
      } else {
        retryAt = Date.now() + 30_000;
        log('缩成小窗没成（工具照跑，30 秒内不再试）：' + shortReason(result));
      }
    } catch (error) {
      retryAt = Date.now() + 30_000;
      log('缩成小窗失败（工具照跑，30 秒内不再试）：' + String(error?.message ?? error));
    } finally {
      busy = false;
    }
  }

  async function restore(why = 'idle') {
    clearTimer();
    if (!active || busy) return;
    active = false;
    try {
      const result = await call('act', { action: 'restoreHost' });
      if (!callOk(result)) log(`还原窗口没成（${why}）：` + shortReason(result));
    } catch (error) {
      log(`还原窗口失败（${why}）：${String(error?.message ?? error)}`);
    }
  }

  /** 每次动手后重置「停手多久还原」的计时器。 */
  function touch() {
    if (!active || disposed) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void restore('idle');
    }, config().idleMs);
    timer.unref?.();
  }

  function wrap(definition) {
    if (!definition || typeof definition.execute !== 'function') return definition;
    if (!['see', 'act', 'browser'].includes(String(definition.name ?? ''))) return definition;
    const original = definition.execute;
    return {
      ...definition,
      async execute(args, exec) {
        if (shouldMini(definition.name, args)) await mini();
        try {
          return await original.call(definition, args, exec);
        } finally {
          touch();
        }
      },
    };
  }

  return {
    wrap,
    restore,
    /** 自检/排障用：现在是不是缩着、配置是什么。 */
    status: () => ({ active, busy, disposed, config: config() }),
    dispose: async () => {
      disposed = true;
      await restore('dispose');
      clearTimer();
    },
  };
}

/** 取整数并在范围内兜住（乱填的字符串 / 负数 / 0 都回默认值）。 */
function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

/** 失败回执里挑一句能看的原因（不搬整段 content）。 */
function shortReason(result) {
  const structured = result?.structuredContent;
  const meta = structured?.meta ?? {};
  if (meta.code) return String(meta.code);
  if (meta.error) return String(meta.error);
  if (result?.isError) {
    const text = (Array.isArray(result?.content) ? result.content : [])
      .filter((item) => item?.type === 'text')
      .map((item) => String(item.text ?? ''))
      .join(' ');
    return text.slice(0, 160) || 'isError（没有文字）';
  }
  return '回执没有 ok（可能后端没起）';
}
