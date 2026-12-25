/**
 * dsh-stiger-SeeAct · 模块 E · 「按 Esc 断开控制」的中断标记
 *
 * 为什么是文件：按 Esc 的是**提示层那个独立进程**（它直接装了全局键盘钩子，不经过 DSH），
 * 而真正要立刻停下的动作跑在**另一个子进程**（windows-uia.ps1）里。两边唯一的共同介质是文件。
 * 于是口径只有一条：
 *
 *   **标记文件存在 ⇔ 控制已被用户断开**。
 *
 * 谁写：提示层进程按 Esc 时原子写入（tmp + 覆盖改名）。
 * 谁删：用户发新消息（`agent/inbox/claimed`）时 Node 删掉；或模型调 `act {action:"arm"}` 删掉。
 * 谁读：`act` 的写动作入口（拒绝派发）、`wait` 之类的长动作（中断）、`status`（报告状态）。
 *
 * 路径刻意放 `%TEMP%\seeact\` 下，且允许 `DSHEH_ESC_LATCH` 覆盖 —— 测试用临时路径，互不干扰。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 模型看到的停止提示：告诉它「本轮别再做桌面输入、下一条用户消息会自动恢复」。 */
export const STOPPED_TEXT = 'SEEACT_STOPPED_BY_USER: 用户按 Esc 断开了桌面控制。'
  + '这一轮不要再做桌面输入（不要重试、不要换个坐标再点一次）。'
  + '用户下一条消息（包括「继续」）到达后会自动恢复；如果没恢复，等用户明确让你继续时再调 `act({action:"arm"})`。';

export const STOPPED_CODE = 'USER_STOPPED';

/** 标记文件所在目录（`%TEMP%\seeact`）。 */
export function escStateDir() {
  try {
    const dir = path.join(os.tmpdir(), 'seeact');
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return os.tmpdir();
  }
}

/** 中断标记的绝对路径。 */
export function escLatchPath() {
  const explicit = typeof process.env.DSHEH_ESC_LATCH === 'string' ? process.env.DSHEH_ESC_LATCH.trim() : '';
  return explicit || path.join(escStateDir(), 'esc-latch.json');
}

/**
 * 读标记。**只要文件在就算断开**（内容坏了也算 —— 宁可停，不可乱动）。
 * @returns {{at:number, reason:string, pid:number|null}|null}
 */
export function readLatch() {
  const file = escLatchPath();
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return {
      at: Number.isFinite(Number(data?.at)) ? Number(data.at) : Math.round(stat.mtimeMs),
      reason: typeof data?.reason === 'string' ? data.reason : 'escape',
      pid: Number.isFinite(Number(data?.pid)) ? Number(data.pid) : null,
    };
  } catch {
    return { at: Math.round(stat.mtimeMs), reason: 'escape', pid: null };
  }
}

/** 删掉标记（= 重新连上控制）。返回是否真删掉了东西。 */
export function clearLatch() {
  const file = escLatchPath();
  if (!existsSync(file)) return false;
  try {
    rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 一次动作期间的停止监听：`begin()` 拿到 `{ promise, done }`，
 * 停止时 promise resolve（动作侧拿它和真正的动作赛跑，谁先到算谁）。
 */
export class StopWatch {
  constructor() {
    this.listeners = new Set();
    this.stopped = null;
  }

  begin() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    const entry = { resolve };
    this.listeners.add(entry);
    if (this.stopped) entry.resolve(this.stopped);
    return {
      promise,
      done: () => { this.listeners.delete(entry); },
    };
  }

  /** 传入提示层上报的停止信息（或标记文件读到的），唤醒所有在等的动作。 */
  fire(info) {
    this.stopped = info ?? { at: Date.now(), reason: 'escape' };
    for (const entry of [...this.listeners]) {
      try { entry.resolve(this.stopped); } catch { /* 忽略 */ }
    }
    this.listeners.clear();
  }

  reset() {
    this.stopped = null;
  }
}
