/**
 * idle.mjs —— 用户已经多久没碰鼠标键盘（0.30.0 · 定时例程用）。
 *
 * 为什么要有：定时例程会真的动鼠标键盘。机器正在被人用的时候去抢窗口，比不跑更糟 ——
 * 所以「定时跑」可以要求人确实离开了（门槛按任务填，0.100.3 起默认 0 = 不检查；填 5 = 空闲 ≥5 分钟才跑），
 * 不满足就跳过这一拍，等下一拍。
 *
 * 口径：
 *   · 走 Win32 `GetLastInputInfo`（键盘 + 鼠标都算），不靠「有没有活动窗口」猜；
 *   · 锁屏也算空闲（人不在），但**不因为锁屏就跳过** —— 锁屏时 UIA 点不了，真正跑起来会在前置/步骤上失败并留痕；
 *   · 探不到就返回 `null`（不假装空闲）：调用方按「不跑」处理，别在探针坏掉时抢屏。
 */
import { execFileSync } from 'node:child_process';

/** 测试缝：设了 `SEEACT_IDLE_MS` 就直接用它，不调 PowerShell（只给台架用）。 */
export function idleOverride() {
  const raw = String(process.env.SEEACT_IDLE_MS ?? '').trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const PROBE = [
  '$ErrorActionPreference = "Stop"',
  "Add-Type -Namespace SeeAct -Name IdleProbe -MemberDefinition '",
  '[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]',
  'public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
  '[System.Runtime.InteropServices.DllImport("user32.dll")]',
  'public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
  'public static long IdleMs() {',
  '  LASTINPUTINFO i = new LASTINPUTINFO();',
  '  i.cbSize = (uint)System.Runtime.InteropServices.Marshal.SizeOf(i);',
  '  if (!GetLastInputInfo(ref i)) return -1;',
  '  return (long)(uint)System.Environment.TickCount - (long)i.dwTime;',
  '}\'',
  '[SeeAct.IdleProbe]::IdleMs()',
].join('\n');

/**
 * 离上一次键鼠输入多少毫秒。
 *
 * @returns {number|null} `null` = 探不到（非 Windows / PowerShell 报错）
 */
export function userIdleMs() {
  const injected = idleOverride();
  if (injected !== null) return injected;
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROBE], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const n = Number(out.split(/\r?\n/).pop());
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * 现在能不能跑（人是否离开）。
 *
 * @param {number} minutes 要求的空闲分钟数；`0` / 空 = 不检查
 * @returns {{ok: boolean, idleMs: number|null, reason?: string}}
 */
export function idleReady(minutes) {
  const need = Number(minutes) || 0;
  if (!need) return { ok: true, idleMs: null };
  const idle = userIdleMs();
  if (idle === null) return { ok: false, idleMs: null, reason: '量不到空闲时间（探针不可用），这次不跑' };
  if (idle < need * 60_000) {
    const mins = Math.floor(idle / 60_000);
    return { ok: false, idleMs: idle, reason: `你正在用这台机器（已空闲 ${mins} 分钟 < ${need} 分钟），这次不跑` };
  }
  return { ok: true, idleMs: idle };
}

/** 人话：`已空闲 12 分钟` / `量不到`。 */
export function describeIdle(idleMs) {
  if (idleMs === null || idleMs === undefined) return '量不到空闲时间';
  const mins = Math.floor(idleMs / 60_000);
  if (mins < 1) return `刚动过（${Math.round(idleMs / 1000)} 秒前）`;
  return `已空闲 ${mins} 分钟`;
}
