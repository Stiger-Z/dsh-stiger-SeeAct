/**
 * client.mjs —— 插件侧的 MCP 客户端（0.20.0 P4，设计 §9.A）。
 *
 * 为什么插件要变成 client：0.19.0 之前插件和 MCP server 各持一套引擎 —— 两份口径、抢同一个 UIA 后端、
 * 单实例锁还只保护 server（插件那份裸跑）。现在插件只做「客户端」，引擎只有一份，在 server 进程里。
 *
 * 两条路（一个真源：锁 `src\mcp\lock.mjs`）：
 *   1. 锁里有活的 `--http` 实例 → **attach**：POST 127.0.0.1:<port>/rpc，共享那个引擎，不 spawn 第二个；
 *   2. 没有 → **spawn** `node bin\mcp.mjs --http --port 0` 并等锁里出现自己的 pid+端口。
 *
 * 会话：每条客户端一个 `x-seeact-session` id。server 给每条会话建独立的 MCP 会话（各自握手状态机），
 * 但 tools / state / 引擎是同一份 —— 多客户端共享一个引擎，这是 P4 的 B 选项（设计 §9.B）。
 *
 * 失败口径：连不上 / 起不来 → 抛错，由 `src\index.js` 转成 `MCP_CLIENT` 失败回执（工具不会因为桥挂了就消失）。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';

import { liveLock, lockPath, pidAlive } from './lock.mjs';

const DEFAULT_ATTACH_WAIT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 150_000; // tools/call 硬超时 120 s + 余量
const HANDSHAKE_VERSION = '2025-11-25';

/** 发一个 HTTP 请求拿 JSON（只连 127.0.0.1；客户端自己就是本机进程）。 */
function postJson({ port, token, body, sessionId, timeoutMs = REQUEST_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/rpc',
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(text),
          authorization: `Bearer ${token}`,
          'x-seeact-session': sessionId,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode === 202) return resolve({ accepted: true, status: 202 });
          if (res.statusCode !== 200) {
            return reject(Object.assign(new Error(`HTTP ${res.statusCode}：${raw.slice(0, 200)}`), { statusCode: res.statusCode }));
          }
          try {
            resolve({ frame: JSON.parse(raw), status: 200 });
          } catch (error) {
            reject(new Error(`响应不是 JSON：${String(raw).slice(0, 200)}（${error?.message ?? error}）`));
          }
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`HTTP 请求超过 ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end(text);
  });
}

function getHealth({ port, timeoutMs = 2000 }) {  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/health', method: 'GET', timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch (error) {
          reject(new Error(`health 响应不是 JSON：${error?.message ?? error}`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('health 超时')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 让 server 优雅退出（客户端自己 spawn 的那个才用）。
 * Windows 上 `SIGTERM` 是 TerminateProcess：处理器收不到、锁文件会留垃圾，所以先走 `POST /shutdown`。
 */
function requestShutdown({ port, token, timeoutMs = 3000 }) {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/shutdown',
        method: 'POST',
        timeout: timeoutMs,
        headers: { authorization: `Bearer ${token}`, 'content-length': 0 },
      },
      (res) => {
        res.resume();
        res.on('end', resolve);
        res.on('error', resolve);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve();
    });
    req.on('error', () => resolve());
    req.end();
  });
}

/**
 * 建一个插件侧客户端（还没连；第一次调用前 `ensure()`）。
 *
 * @param {object} options
 * @param {string} options.pkgRoot            包根（找 `bin\mcp.mjs`）
 * @param {object} [options.settings]         core 设置（原样作为 server 侧的 settings 覆盖）
 * @param {string} [options.toolset]          server 的工具面（只影响 tools/list；执行侧全收，默认 core）
 * @param {boolean} [options.allowEval]       默认 true（DSH 侧是可信宿主，保持 0.19.0 的能力）
 * @param {number} [options.imageWidth]       shot 默认 maxWidth（0 = 引擎默认 1920）
 * @param {number} [options.maxImages]        单次最多几张图（DSH 侧 4）
 * @param {Function} [options.log]            日志出口（stderr）
 * @param {string} [options.lockFile]         覆盖锁路径（台架隔离）
 * @param {number} [options.attachWaitMs]     等锁出现的上限（spawn 后）
 */
export function createMcpClient(options = {}) {
  const {
    pkgRoot,
    settings = {},
    toolset = 'core',
    allowEval = true,
    imageWidth = 0,
    maxImages = 4,
    keepShots = true,
    log = (line) => process.stderr.write(`[seeact-client] ${line}\n`),
    lockFile = lockPath(),
    attachWaitMs = DEFAULT_ATTACH_WAIT_MS,
  } = options;

  const sessionId = randomUUID();
  const state = { connection: null, child: null, ready: null, handshaken: false, calls: 0, attached: false };

  /** 客户端版本（clientInfo 里带；从包根 package.json 读，别在代码里写死）。 */
  function clientVersion() {
    try {
      return JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version ?? '0.0.0';
    } catch {
      return '0.0.0';
    }
  }

  /** 等到锁里出现「某个活的 --http 实例」（可能是自己 spawn 的，也可能是别人的）。 */
  async function waitForServer(deadline, wantPid = null) {
    for (;;) {
      const { lock } = liveLock(lockFile);
      if (lock && lock.http && Number.isInteger(lock.port) && lock.port > 0 && lock.token && (!wantPid || lock.pid === wantPid)) {
        return lock;
      }
      if (state.child && state.child.exitCode !== null) {
        throw new Error(`MCP server 子进程提前退出（exit ${state.child.exitCode}）`);
      }
      if (Date.now() > deadline) throw new Error(`等见行 MCP server 起来超时（${Math.round(attachWaitMs / 1000)} s；锁 ${lockFile}）`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** spawn 一个 `--http` server（stdio 不用：它的通道是 HTTP）。 */
  function spawnServer() {
    const bin = join(pkgRoot, 'bin', 'mcp.mjs');
    const args = ['--http', '--port', '0', '--toolset', toolset, '--image-width', String(imageWidth), '--max-images', String(maxImages)];
    if (allowEval) args.push('--allow-eval');
    if (keepShots) args.push('--keep-shots');
    const env = { ...process.env, SEEACT_MCP_LOCK: lockFile, SEEACT_MCP_SETTINGS: JSON.stringify(settings ?? {}) };
    const child = spawn(process.execPath, [bin, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    child.stderr?.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line.trim()) log(`server: ${line.trim()}`);
      }
    });
    child.once('error', (error) => log(`server 子进程出错：${error?.message ?? error}`));
    child.once('exit', (code) => {
      if (state.child === child && !state.disposing) log(`server 子进程退出（exit ${code}）`);
    });
    state.child = child;
    return child;
  }

  async function connect() {
    // 1) 先看有没有活的 --http 实例（别人的或别的插件实例起的）
    const existing = liveLock(lockFile).lock;
    if (existing && existing.http && existing.port && existing.token) {
      const health = await getHealth({ port: existing.port }).catch(() => null);
      if (health?.body?.ok) {
        state.connection = { port: existing.port, token: existing.token, pid: existing.pid, mode: 'attach' };
        state.attached = true;
        log(`attach 既有 server（pid ${existing.pid} · 127.0.0.1:${existing.port}）`);
        return state.connection;
      }
      log(`锁里的 server（pid ${existing.pid}）不答 health，按没有实例处理`);
    }
    // 2) 自己起一个
    const deadline = Date.now() + attachWaitMs;
    spawnServer();
    const lock = await waitForServer(deadline, state.child.pid);
    state.connection = { port: lock.port, token: lock.token, pid: lock.pid, mode: 'spawn' };
    log(`已起 server（pid ${lock.pid} · 127.0.0.1:${lock.port}）`);
    return state.connection;
  }

  async function ensure() {
    if (state.connection) return state.connection;
    if (!state.ready) {
      state.ready = connect().catch((error) => {
        state.ready = null;
        state.connection = null;
        throw error;
      });
    }
    return state.ready;
  }

  function abortError(signal) {
    const reason = signal?.reason;
    const error = new Error(reason?.message ? String(reason.message) : '调用方取消了 MCP 请求');
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    return error;
  }

  async function rpc(method, params, options = {}) {
    const { signal } = options;
    const conn = await ensure();
    // 通知必须**不带 id**：带了就是 request，server 会按 request 处理（`notifications/initialized`
    // 以 request 形式发出去时还没翻「已初始化」的位，会被 -32002 拒）。
    const notification = method.startsWith('notifications/');
    const body = {
      jsonrpc: '2.0',
      ...(notification ? {} : { id: `${sessionId.slice(0, 8)}-${++state.calls}` }),
      method,
      params: params ?? {},
    };
    if (!notification && signal?.aborted) throw abortError(signal);
    // 取消是同一会话里的另一个 POST 通知：不能等原 HTTP 响应，也不能改原请求的 id。
    // 原 tools/call 仍要 await 到 server 的 SEEACT_CANCELLED 回执（= 执行端已收尾），
    // 不在这里 reject 或假装已停。
    let cancelDelivery = Promise.resolve();
    let onAbort = null;
    if (!notification && signal) {
      onAbort = () => {
        const reason = signal.reason?.message ? String(signal.reason.message) : 'client cancelled';
        cancelDelivery = postJson({
          port: conn.port,
          token: conn.token,
          sessionId,
          timeoutMs: 5000,
          body: {
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: body.id, reason },
          },
        }).catch((error) => log(`取消通知发送失败（requestId ${body.id}）：${error?.message ?? error}`));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
    let response;
    try {
      response = await postJson({ port: conn.port, token: conn.token, body, sessionId });
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      await cancelDelivery;
    }
    const { frame, accepted } = response;
    if (accepted) return null;
    if (frame?.error) {
      throw Object.assign(new Error(frame.error.message ?? 'MCP 协议错误'), { rpcError: frame.error });
    }
    return frame?.result ?? null;
  }

  async function handshake() {
    if (state.handshaken) return;
    try {
      await rpc('initialize', {
        protocolVersion: HANDSHAKE_VERSION,
        capabilities: {},
        clientInfo: { name: 'dsh-stiger-SeeAct-plugin', version: clientVersion() },
      });
    } catch (error) {
      // 会话可能已经被别人初始化过（共享引擎 + 同一个 session id 才会发生；正常不会）
      log(`initialize 失败（继续试 initialized）：${error?.message ?? error}`);
    }
    await rpc('notifications/initialized', {});
    state.handshaken = true;
  }

  /**
   * 服务端会把闲置会话回收（`http.mjs` 的 `SESSION_IDLE_MS`，默认 10 分钟）——之后这个
   * `x-seeact-session` 在服务端就是一条全新的空会话，`tools/call` 只回 `-32002 Server not initialized`。
   * 以前这里不认这个码，`handshaken` 一直是 true → 一条 DSH 会话闲置过一次就永久失效，
   * 只能重启会话。现在收到 `-32002` 就重新握手再试一次（只重试一次，别把真错误吞掉）。
   */
  const NEEDS_INIT = -32002;

  async function rpcWithRehandshake(method, params, options = {}) {
    try {
      return await rpc(method, params, options);
    } catch (error) {
      if (error?.rpcError?.code !== NEEDS_INIT) throw error;
      if (options.signal?.aborted) throw abortError(options.signal);
      log(`服务端会话已回收（${NEEDS_INIT}），重新握手后再试一次：${method}`);
      state.handshaken = false;
      await handshake();
      return await rpc(method, params, options);
    }
  }

  /** 调一个工具。返回 MCP 的原始 result（content / structuredContent / isError）。 */
  async function callTool(name, args, options = {}) {
    const { signal } = options;
    if (signal?.aborted) throw abortError(signal);
    await handshake();
    if (signal?.aborted) throw abortError(signal);
    return rpcWithRehandshake('tools/call', { name, arguments: args ?? {} }, { signal });
  }

  /**
   * 预热 server 端的 UIA 后端（一次 ≈7 s 的后端启动，别压在第一个动作上）。
   * 走见行扩展方法 `seeact/warm` —— 不是 MCP 规范方法，别的客户端不会调它，也不影响它们。
   */
  async function warm() {
    await handshake();
    return rpcWithRehandshake('seeact/warm', {});
  }

  /** 发通知（不需要响应）。 */
  async function notify(method, params) {
    await ensure();
    const conn = state.connection;
    await postJson({ port: conn.port, token: conn.token, body: { jsonrpc: '2.0', method, params: params ?? {} }, sessionId });
  }

  /** 健康检查（doctor 用）。 */
  async function health() {
    const conn = await ensure();
    return { connection: conn, health: await getHealth({ port: conn.port }) };
  }

  /** 收尾：自己 spawn 的才关（且只关自己那个 pid）；attach 的只丢连接（不碰别人的引擎）。 */
  async function dispose() {
    state.disposing = true;
    const child = state.child;
    const conn = state.connection;
    state.child = null;
    state.connection = null;
    state.ready = null;
    state.handshaken = false;
    if (!child || child.exitCode !== null) return;
    // 先请它优雅退出（Windows 上 SIGTERM = 硬杀，会留锁文件垃圾），再退到 SIGTERM/SIGKILL。
    if (conn?.token) await requestShutdown({ port: conn.port, token: conn.token });
    await waitChildExit(child, 3000);
    if (child.exitCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* 已经退了 */
      }
      await waitChildExit(child, 2000);
    }
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已经退了 */
      }
      await waitChildExit(child, 1000);
    }
    // 0.88.1（2026-11-21）：跟 `ps-bridge` 的 0.79.1 同一个病 —— 子进程杀了，但这根 ChildProcess 的
    // 进程/管道句柄还攥着宿主。之后 `process.exit()` 会卡在 Windows 的内核收尾里：`Get-Process` 说
    // 不存在、`Get-CimInstance` 还能查到，`taskkill /F` 回「没有运行实例」，只能重启清。
    // 这里 unref + destroy 三条 stdio，别把僵尸句柄留给调用方。
    try {
      child.unref();
    } catch {
      /* 已经退了 */
    }
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      try {
        stream?.destroy?.();
      } catch {
        /* 已经关了 */
      }
    }
  }

  function waitChildExit(child, ms) {
    if (child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return {
    sessionId,
    ensure,
    callTool,
    warm,
    notify,
    health,
    dispose,
    /** 供 doctor / selftest 观察 */
    peek: () => ({ ...state, childPid: state.child?.pid ?? null }),
  };
}

export { pidAlive };
