// 三态控件（关 / 自动 / 开）里的「关 / 自动」两档：数据面只管自动小窗的开关。
//
// 纪律与旧 mini-switch 一致：
//   ① 立即生效：先写 liveSettings 的覆盖层，不用等设置页/重启；
//   ② 尽力落盘：写进插件配置（configEditor.edit）成功才删覆盖层；
//      拿不到编辑器或写失败时如实回 persisted=false，并保留覆盖层到本次运行结束。
// 「开」是一次性动作，走 bridge.openManual，不属于这两档，也不改这里的值。

const MODES = Object.freeze(['auto', 'off']);

/** 把任意输入规整成两档之一；认不出返回 null。 */
export function normalizeMiniMode(value) {
  if (value === true) return 'auto';
  if (value === false) return 'off';
  if (typeof value !== 'string') return null;
  const mode = value.trim().toLowerCase();
  return MODES.includes(mode) ? mode : null;
}

function shortError(error) {
  const text = String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim();
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}

/**
 * @param {object} deps
 * @param {{ dshMiniWindow?: boolean }} deps.settings - liveSettings(..., overrides) 的活设置。
 * @param {object} deps.overrides - 同一次 liveSettings 用的覆盖层对象（就地写/删）。
 * @param {object} [deps.entry] - 宿主 configEditor.edit 需要的插件配置入口。
 * @param {{ edit?: Function }} [deps.editor] - 宿主配置编辑器（拿不到就只在本进程内生效）。
 * @param {(message: string, detail?: any) => void} [deps.log]
 */
export function createMiniMode({ settings, overrides, entry = null, editor = null, log = () => {} } = {}) {
  let persisted = null;
  let lastError = '';

  const logSafe = (message, detail) => {
    try { log(message, detail); } catch { /* 日志失败不影响开关 */ }
  };

  const read = () => {
    try {
      return settings?.dshMiniWindow === false ? 'off' : 'auto';
    } catch (error) {
      logSafe('读取小窗开关失败', error);
      return 'auto';
    }
  };

  async function write(rawMode) {
    const mode = normalizeMiniMode(rawMode);
    if (mode === null) {
      return { ok: false, error: 'BAD_MODE', message: '只认 auto / off。' };
    }
    const target = mode === 'auto';
    if (overrides !== null && typeof overrides === 'object') overrides.dshMiniWindow = target;
    persisted = null;
    lastError = '';

    if (entry === undefined || entry === null || !editor || typeof editor.edit !== 'function') {
      persisted = false;
      lastError = '这个宿主不让插件改配置：这次运行有效，重启后回到默认。';
      return { ok: true, mode, persisted, message: lastError };
    }
    try {
      const result = await editor.edit(entry, (current) => ({
        ...(current !== null && typeof current === 'object' ? current : {}),
        dshMiniWindow: target,
      }));
      if (result !== null && typeof result === 'object' && result.ok === false) {
        throw new Error(result.error ?? result.message ?? '写配置失败');
      }
      if (overrides !== null && typeof overrides === 'object') delete overrides.dshMiniWindow;
      persisted = true;
      return { ok: true, mode, persisted };
    } catch (error) {
      persisted = false;
      lastError = `没写进配置：${shortError(error) || '没有回执'}。这次运行有效，重启后回到默认。`;
      logSafe('保存小窗开关失败', error);
      return { ok: true, mode, persisted, message: lastError };
    }
  }

  return {
    modes: MODES,
    read,
    write,
    get mode() { return read(); },
    get persisted() { return persisted; },
    get error() { return lastError; },
  };
}
