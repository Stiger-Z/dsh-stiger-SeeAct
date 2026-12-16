/**
 * src\core\desktop-lock.mjs —— 桌面这会儿锁没锁（0.99.1）。
 *
 * 为什么要它：定时任务在夜里到点，人往往锁着屏走了。锁屏时 `see` 拿到的是锁屏画面、
 * `act` 的点击被系统拒绝（`INPUT_UNAVAILABLE`）—— 与其让它白跑一遍动作、记一次失败、再往「连续失败自动暂停」
 * 上撞，不如**开跑前先问一句**：锁着就跳过这一拍、把原因写进运行记录（`phase: 'locked'`，不算失败）。
 *
 * 判据：`LogonUI.exe` 在跑 = 锁屏。这是 `src\probe.mjs` 里 doctor 用的同一条口径，别另造一套。
 * 用 `tasklist` 而不是 PowerShell：一次 ~50 ms，且不依赖 PowerShell 在不在（发行版机器不一定有 pwsh）。
 */

import { execFileSync } from 'node:child_process';

/** 一次探测的超时（tasklist 正常几十毫秒；卡住就当「量不到」）。 */
const TASKLIST_TIMEOUT_MS = 4000;

/**
 * @param {{ run?: (cmd: string, args: string[]) => { stdout?: string, status?: number } }} [opts]
 *   `run` 只在台架里注入；真实调用走 tasklist。
 * @returns {{ ok: boolean, locked: boolean|null, source: string, error?: string }}
 *   `locked: null` = 量不到（不是「没锁」）。
 */
export function readDesktopLocked(opts = {}) {
  // 台架缝：SEEACT_LOCKED=1/0 直接给答案，不跑任何进程
  const fake = String(process.env.SEEACT_LOCKED ?? '').trim();
  if (fake === '1') return { ok: true, locked: true, source: 'env' };
  if (fake === '0') return { ok: true, locked: false, source: 'env' };
  const run = typeof opts.run === 'function'
    ? opts.run
    : (cmd, args) => execFileSync(cmd, args, { timeout: TASKLIST_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' });
  let stdout = '';
  try {
    const out = run('tasklist', ['/FI', 'IMAGENAME eq LogonUI.exe', '/NH']);
    stdout = typeof out === 'string' ? out : String(out?.stdout ?? '');
  } catch (error) {
    // tasklist 没有匹配时在某些系统上 exit 1 —— 有 stdout 就继续判，别把「没锁」当成「量不到」
    stdout = String(error?.stdout ?? '');
    if (!stdout) return { ok: false, locked: null, source: 'tasklist', error: String(error?.message ?? error).slice(0, 200) };
  }
  const text = stdout.toLowerCase();
  if (text.includes('logonui')) return { ok: true, locked: true, source: 'tasklist' };
  if (text.includes('info:') || text.includes('信息:') || text.includes('no tasks are running') || text.includes('没有运行的任务')) {
    return { ok: true, locked: false, source: 'tasklist' };
  }
  // 认不出的输出（语言包不同、tasklist 被换掉）：不猜，回量不到
  return { ok: true, locked: text.trim() ? false : null, source: 'tasklist' };
}

/** 一句话（运行记录、界面共用）。 */
export function describeLocked(result) {
  if (!result || result.ok !== true) return '没能确认桌面锁没锁';
  if (result.locked === true) return '桌面已锁屏';
  if (result.locked === false) return '桌面没锁屏';
  return '没能确认桌面锁没锁';
}
