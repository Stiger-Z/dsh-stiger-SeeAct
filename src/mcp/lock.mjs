/**
 * lock.mjs —— 单实例锁（0.20.0 P4 从 `bin\mcp.mjs` 抽出来，HTTP 桥与插件客户端共用）。
 *
 * 桌面只有一个输入源：一个 UIA 后端、一个浏览器 profile。第二个 server 抢同一套后端会两败俱伤
 * （设计 §3.3），所以「谁在跑」这件事必须只有一个真源 —— 就是这个文件。
 *
 * 锁文件内容（JSON，一行）：
 *   { pid, startedAt, version, toolset, http, port, token }
 * `http`/`port`/`token` 只有 `--http` 模式才写（P4）：第二个客户端拿 port+token 走 HTTP **共享同一个引擎**，
 * 而不是各自 spawn 一个 server（那正是单实例锁要拦的事）。
 *
 * 台架隔离：`SEEACT_MCP_LOCK` 指定另一个锁路径（并发跑台架时别跟真实例互相踢）。
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** 锁默认落点：`%TEMP%\seeact\server.lock`；`SEEACT_MCP_LOCK` 可整个换掉（台架/多实例调试）。 */
export function lockPath(env = process.env) {
  const override = String(env?.SEEACT_MCP_LOCK ?? '').trim();
  return override || join(tmpdir(), 'seeact', 'server.lock');
}

/** pid 是否还活着（EPERM 也算活着：存在但没权限看）。 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** 读锁；坏文件/不存在都回 null（锁是优化不是正确性依赖）。 */
export function readLock(file = lockPath()) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/**
 * 当前活着的锁（排除自己）。死锁文件顺手删掉（进程被 kill -9 时会留）。
 * @returns {{lock: object|null, stale: object|null}}
 */
export function liveLock(file = lockPath(), selfPid = process.pid) {
  const lock = readLock(file);
  if (!lock) return { lock: null, stale: null };
  if (lock.pid === selfPid) return { lock: null, stale: null };
  if (pidAlive(lock.pid)) return { lock, stale: null };
  try {
    unlinkSync(file);
  } catch {
    /* 已经被别人删了 */
  }
  return { lock: null, stale: lock };
}

/** 写锁（先建目录；失败不影响启动，只是少了单实例保护 —— 与 0.19.0 同口径）。 */
export function writeLock(data, file = lockPath()) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ startedAt: new Date().toISOString(), ...data }), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 删锁：只删自己的那一份（别把接替者的锁删了）。 */
export function releaseLock(pid = process.pid, file = lockPath()) {
  const current = readLock(file);
  if (current && current.pid === pid) {
    try {
      unlinkSync(file);
    } catch {
      /* 已经没了 */
    }
  }
}
