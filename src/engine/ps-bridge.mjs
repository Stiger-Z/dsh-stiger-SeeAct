/**
 * dsh-stiger-SeeAct · 模块 A · PowerShell UI Automation 常驻桥（传输层）
 *
 * 把 `dsh-computer-use-win` 的 `scripts/windows-uia.ps1 -Persistent` 拉成一个常驻子进程：
 * 一行 JSON 请求 → 一行 JSON 响应，进程活着就不用每次付 ~550ms 的启动 + Add-Type 成本。
 *
 * 传输层只做三件事，别的都交给 uia.mjs：
 *   1. spawn / 握手 / 崩溃重启 / 干净 dispose（含子进程）
 *   2. UTF-8 行缓冲：stdout 按 '\n' 切行，半行留在缓冲里；迟到/未知 id 的响应直接丢弃
 *   3. 请求串行化 + 超时（超时即杀进程，避免半死不活的后端把后续调用拖成假超时）
 *
 * 传输层对"动作失败"不判错：PS 回 `{ok:false, error:...}` 时照样 resolve 原始响应，
 * 由 uia.mjs 统一映射成 STALE_ID / NOT_FOUND / POINT_COVERED / TIMEOUT / ENGINE_DOWN / BAD_ARGS。
 */

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";

import { installRoot } from "../core/paths.mjs";

// 安装根（源码 = 插件根；SEA 分发版 = exe 所在目录），见 src\core\paths.mjs
const PLUGIN_ROOT = installRoot();
const MODULE_DIR = path.join(PLUGIN_ROOT, "src", "engine");
const SCRIPT_RELATIVE = path.join("scripts", "windows-uia.ps1");
const PACKAGE_NAME = "dsh-computer-use-win";

/**
 * 后端 PowerShell 用哪个临时目录写截图（0.21.0）。
 *
 * 为什么不再裸用 `$env:TEMP`：2026-11-12 实测，本机 `D:\Temp` 对 **exe 起的** PowerShell 不可写
 * （`system.windows-uia.ps1` 里 `$bmp.Save()` 抛「GDI+ 中发生一般性错误」），而同一份脚本由 node 起就能写；
 * 计划任务、WMI 起的进程同样失败 —— 不是 DSH 沙箱，也不是 ACL（Authenticated Users 有 Modify）。
 * 受限企业环境里 TEMP 只读时，会死在「截图存不下来」这一步，而这一步是 `see shot` / `see ocr` / 变化验证的地基。
 *
 * 顺序：`SEEACT_TMP` > `<安装根>\data\tmp`（安装目录已验证可写，装 Program Files 时会失败）> 系统 TEMP。
 * 每个候选都要真写一次探针文件才算数 —— mkdir 成功不代表写得进去。
 */
let cachedTempDir = null;
function resolveTempDir() {
  if (cachedTempDir !== null) return cachedTempDir;
  const candidates = [
    process.env.SEEACT_TMP,
    path.join(PLUGIN_ROOT, "data", "tmp"),
    process.env.TEMP,
    process.env.TMP,
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, `seeact-tmp-${process.pid}-${Date.now()}.probe`);
      writeFileSync(probe, "ok");
      unlinkSync(probe);
      cachedTempDir = dir;
      return dir;
    } catch {
      /* 不可写就试下一个 */
    }
  }
  cachedTempDir = process.env.TEMP || process.env.TMP || "";
  return cachedTempDir;
}

/** 契约允许的失败码集合（0.11.5 起加了两个：ACTION_FAILED = 后端报错但引擎没死；ACT_TIMEOUT = 引擎层自己放弃等待）。
 *  0.11.8 再加一个 WINDOW_NOT_FOUND：窗口这一层就没匹配上（打错标题/pid/hwnd），要和「窗口对、元素没有」的 NOT_FOUND 分开。
 *  0.85.2 再加 INPUT_BLOCKED / INPUT_UNAVAILABLE：输入被 Windows 拦下（UIPI 跨完整性级别 / 桌面不可交互），
 *  这两种以前都落进 ACTION_FAILED，模型看不出「换坐标重试没用」。 */
export const ERROR_CODES = Object.freeze([
  "STALE_ID",
  "NOT_FOUND",
  "WINDOW_NOT_FOUND",
  "POINT_COVERED",
  "TIMEOUT",
  "ENGINE_DOWN",
  "BAD_ARGS",
  "ACTION_FAILED",
  "ACT_TIMEOUT",
  "INPUT_BLOCKED",
  "INPUT_UNAVAILABLE",
  // 2.26.x（未发版）：目标权限高于见行，写动作派发前就停住（不是动作失败，不要重试）
  "ELEVATION_REQUIRED",
  // 0.95.0：打字守卫 —— 人正在输入，这一步按规矩没动（不是失败，别重试、别算接管账）
  "USER_TYPING",
]);

export class EngineError extends Error {
  constructor(code, detail, extra) {
    super(detail || code);
    this.name = "EngineError";
    this.code = code;
    this.detail = detail || "";
    if (extra) {
      for (const [key, value] of Object.entries(extra)) {
        if (value !== undefined) this[key] = value;
      }
    }
  }
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

/** 从本包 / node_modules / DSH profile 安装位置推出 windows-uia.ps1 的绝对路径。 */
export function resolveBackendPath(options = {}) {
  const candidates = [];
  const add = (file, from) => {
    if (file) candidates.push({ file: path.resolve(file), from });
  };

  if (options.psPath) add(options.psPath, "options.psPath");
  for (const key of ["DSHEH_UIA_PS", "DSH_EYE_HAND_UIA_PS", "WCU_UIA_PS"]) {
    if (process.env[key]) add(process.env[key], `env:${key}`);
  }
  // 1) 插件自带副本（随包分发时优先，保证任何 profile 里都能独立跑）
  add(path.join(PLUGIN_ROOT, "src", "engine", "vendor", SCRIPT_RELATIVE), "plugin:src/engine/vendor");
  add(path.join(PLUGIN_ROOT, "vendor", SCRIPT_RELATIVE), "plugin:vendor");
  // 2) 从本文件位置向上逐层找 node_modules
  let dir = MODULE_DIR;
  for (let i = 0; i < 8; i += 1) {
    add(path.join(dir, "node_modules", PACKAGE_NAME, SCRIPT_RELATIVE), `up:${dir}`);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // 3) 走包解析（本包可见 dsh-computer-use-win 时成立）
  try {
    const require = createRequire(path.join(PLUGIN_ROOT, "package.json"));
    const pkgJson = require.resolve(`${PACKAGE_NAME}/package.json`);
    add(path.join(path.dirname(pkgJson), SCRIPT_RELATIVE), "require.resolve");
  } catch {
    /* 没装也正常，继续兜底 */
  }
  // 4) DSH profile 的安装位置（不写死用户名，靠 homedir / DSH_HOME 推）
  const homes = [process.env.DSH_HOME, path.join(homedir(), ".dsh")].filter(Boolean);
  for (const home of homes) {
    const profiles = path.join(home, "profiles");
    add(path.join(profiles, "desktop", "node_modules", PACKAGE_NAME, SCRIPT_RELATIVE), "profile:desktop");
    try {
      for (const entry of readdirSync(profiles, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        add(path.join(profiles, entry.name, "node_modules", PACKAGE_NAME, SCRIPT_RELATIVE), `profile:${entry.name}`);
      }
    } catch {
      /* profiles 目录不存在就算了 */
    }
    add(path.join(home, "node_modules", PACKAGE_NAME, SCRIPT_RELATIVE), "dsh:node_modules");
  }

  const tried = [];
  for (const candidate of candidates) {
    tried.push(candidate.file);
    try {
      if (existsSync(candidate.file) && statSync(candidate.file).isFile()) {
        return { path: candidate.file, from: candidate.from, tried };
      }
    } catch {
      /* 权限/竞态：当作不存在 */
    }
  }
  throw new EngineError(
    "ENGINE_DOWN",
    `windows-uia.ps1 not found (module A backend). Tried:\n  ${tried.join("\n  ")}`,
  );
}

/** 优先用 %SystemRoot% 下的 Windows PowerShell 5.1（脚本依赖 UIA 托管程序集）。 */
export function resolvePowershellPath(explicit) {
  if (explicit) return explicit;
  const fromEnv = process.env.DSHEH_POWERSHELL || process.env.WCU_POWERSHELL;
  if (fromEnv) return fromEnv;
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const full = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    if (existsSync(full)) return full;
  } catch {
    /* 用 PATH 兜底 */
  }
  return "powershell.exe";
}

function waitExit(proc, ms) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.signalCode) return resolve(true);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.removeListener("exit", onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), ms);
    if (typeof timer.unref === "function") timer.unref();
    proc.once("exit", onExit);
  });
}

export class PsBridge {
  constructor(options = {}) {
    // 构造阶段不抛：找不到后端脚本时把错误存起来，让每个动作返回 ENGINE_DOWN
    this.initError = null;
    try {
      const resolved = options.psPath
        ? { path: options.psPath, from: "options.psPath" }
        : resolveBackendPath(options);
      this.psPath = resolved.path;
      this.psPathFrom = resolved.from;
    } catch (err) {
      this.psPath = null;
      this.psPathFrom = "unresolved";
      this.initError = err;
    }
    this.powershell = resolvePowershellPath(options.powershellPath ?? options.powershell);
    this.timeoutMs = clampInt(options.timeoutMs ?? 8000, 100, 300000, 8000);
    this.readyTimeoutMs = clampInt(options.readyTimeoutMs ?? 30000, 1000, 300000, 30000);
    this.onStderr = typeof options.onStderr === "function" ? options.onStderr : null;
    this.debug = Boolean(options.debug ?? process.env.DSHEH_DEBUG);

    this.proc = null;
    this.handshake = null;
    this.handshakeDone = false;
    this.buf = "";
    this.nextId = 0;
    this.waiters = new Map();
    this.chain = Promise.resolve();
    /** 用户中断（按 Esc）的代数：每次 interrupt() +1；跨代的动作**不重试**，否则会把刚停下的动作再放一遍。 */
    this.stopEpoch = 0;
    this.lastStop = null;
    this.disposeChain = Promise.resolve();
    this.stderrTail = "";
    this.lastExit = null;
    this.lastError = null;
    this.spawnCount = 0;
    this.restartCount = 0;
    this.callCount = 0;
  }

  // ---------------------------------------------------------------- 进程生命周期

  _spawn() {
    // 契约要求的启动参数；-Sta 是 SendKeys / Clipboard 路径的硬需求（实测 -NonInteractive 不影响 stdin 读行）
    const args = [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Sta",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      this.psPath,
      "-Persistent",
    ];
    const env = { ...process.env };
    // 主机的取消事件名会传到子进程：留着会让 PS 在第一次输入类动作就抛
    // COMPUTER_USE_STOP_LISTENER_UNAVAILABLE（本引擎不接管主机的 stop 监听）。
    delete env.WCU_CANCEL_EVENT;
    // 截图窗口目录（见 resolveTempDir 的注释）：只影响后端写临时 PNG，不动物业系统的 TEMP
    const tmpDir = resolveTempDir();
    if (tmpDir) {
      env.TEMP = tmpDir;
      env.TMP = tmpDir;
    }

    let proc;
    try {
      proc = spawn(this.powershell, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env,
      });
    } catch (err) {
      throw new EngineError("ENGINE_DOWN", `spawn ${this.powershell} failed: ${err.message}`);
    }

    this.proc = proc;
    this.buf = "";
    this.lastExit = null;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => this._onStdout(chunk));
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-8000);
      if (this.onStderr) {
        try {
          this.onStderr(chunk);
        } catch {
          /* 回调自己炸了不该拖垮后端 */
        }
      }
    });
    proc.stdin.on("error", () => {
      /* EPIPE：进程已死，交给 exit 分支收尾 */
    });
    proc.on("error", (err) => {
      this.lastError = `spawn/pipe error: ${err.message}`;
      // 只有"当前这一代"进程的死亡才该波及在途请求：被 _stopCurrent 杀掉的旧进程退出事件
      // 会晚到（实测能晚到新进程握手期间），那时的 waiter 属于新进程，不能一起拒掉。
      if (this.proc !== proc) return;
      this.proc = null;
      this.handshakeDone = false;
      this._rejectAll("ENGINE_DOWN", `backend process error: ${err.message}`);
    });
    proc.on("exit", (code, signal) => {
      this.lastExit = { code, signal };
      if (this.proc !== proc) return; // 旧进程的迟到退出事件：它自己的 waiter 已在 _stopCurrent 里拒过
      this.proc = null;
      this.handshakeDone = false;
      this.buf = "";
      const tail = this.stderrTail.trim().split(/\r?\n/).slice(-4).join(" / ");
      this._rejectAll(
        "ENGINE_DOWN",
        `backend exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`,
      );
    });

    this.spawnCount += 1;
    return proc;
  }

  _onStdout(chunk) {
    this.buf += chunk;
    if (process.env.SEEACT_PS_TRACE) {
      try {
        appendFileSync(process.env.SEEACT_PS_TRACE, `<< ${String(chunk).slice(0, 2000)}\n`);
      } catch {
        /* 排障用 */
      }
    }
    let index = this.buf.indexOf("\n");
    while (index >= 0) {
      const line = this.buf.slice(0, index).trim();
      this.buf = this.buf.slice(index + 1);
      this._onLine(line);
      index = this.buf.indexOf("\n");
    }
    // 防御：后端若持续输出无换行垃圾，别把内存吃穿
    if (this.buf.length > 8 * 1024 * 1024) this.buf = this.buf.slice(-64 * 1024);
  }

  _onLine(line) {
    if (!line) return;
    let response;
    try {
      response = JSON.parse(line);
    } catch {
      this.stderrTail = `${this.stderrTail}\n[unparsed stdout] ${line.slice(0, 600)}`.slice(-8000);
      return;
    }
    const id = response && response.id;
    const waiter = this.waiters.get(id);
    if (!waiter) {
      // 超时/重启后迟到的响应：丢弃即可（id 单调递增，不会串到新请求）
      return;
    }
    this.waiters.delete(id);
    clearTimeout(waiter.timer);
    waiter.resolve(response);
  }

  _rejectAll(code, message) {
    const waiters = [...this.waiters.values()];
    this.waiters.clear();
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(code === "TIMEOUT" ? new EngineError(code, message) : new EngineError("ENGINE_DOWN", message));
    }
  }

  _treeKill(proc) {
    if (!proc || !proc.pid || proc.exitCode !== null) return;
    const pid = proc.pid;
    setTimeout(() => {
      if (proc.exitCode !== null) return;
      try {
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
          timeout: 5000,
          stdio: "ignore",
        });
      } catch {
        /* 尽力而为 */
      }
    }, 300).unref?.();
  }

  _stopCurrent(reason) {
    const proc = this.proc;
    this.proc = null;
    this.handshakeDone = false;
    this.buf = "";
    if (!proc) return;
    this._rejectAll("ENGINE_DOWN", `backend stopped (${reason})`);
    try {
      proc.stdin.destroy();
    } catch {
      /* ignore */
    }
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
    this._treeKill(proc);
  }

  async _start() {
    this._stopCurrent("restart");
    this._spawn();
    const health = await this._sendDirect("health", {}, this.readyTimeoutMs);
    if (!health || health.ok !== true) {
      throw new EngineError(
        "ENGINE_DOWN",
        `UI Automation backend health check failed: ${JSON.stringify(health).slice(0, 400)}`,
      );
    }
    this.handshakeDone = true;
    return health;
  }

  async _ensure() {
    if (this.initError) throw this.initError;
    if (this.proc && this.proc.exitCode === null && this.handshakeDone) return;
    if (this.handshake) return this.handshake;
    this.handshake = this._start().finally(() => {
      this.handshake = null;
    });
    return this.handshake;
  }

  // ---------------------------------------------------------------- 请求

  _sendDirect(action, args, timeoutMs) {
    return this._write(action, args, timeoutMs);
  }

  _send(action, args, timeoutMs) {
    const run = () => this._write(action, args, timeoutMs);
    // 串行：后端一次只处理一条动作，并发写会把“观察—动作”的状态搅乱
    const task = this.chain.then(run, run);
    this.chain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  _write(action, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      const proc = this.proc;
      if (!proc || proc.exitCode !== null) {
        reject(new EngineError("ENGINE_DOWN", "backend is not running"));
        return;
      }
      this.nextId += 1;
      const id = this.nextId;
      const waiter = { id, action, resolve, reject, timer: null };
      this.waiters.set(id, waiter);
      waiter.timer = setTimeout(() => {
        if (!this.waiters.has(id)) return;
        this.waiters.delete(id);
        // 超时后 PS 仍可能卡在某个 UIA 调用里：杀掉重来，别让下一条请求排在僵尸后面
        this._stopCurrent("timeout");
        reject(new EngineError("TIMEOUT", `action '${action}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const line = `${JSON.stringify({ id, action, args: args ?? {} })}\n`;
      if (process.env.SEEACT_PS_TRACE) {
        try {
          appendFileSync(process.env.SEEACT_PS_TRACE, `>> ${line}`);
        } catch {
          /* 排障用，写不进去就算了 */
        }
      }
      try {
        proc.stdin.write(line, "utf8");
      } catch (err) {
        this.waiters.delete(id);
        clearTimeout(waiter.timer);
        reject(new EngineError("ENGINE_DOWN", `write to backend failed: ${err.message}`));
        return;
      }
      if (proc.exitCode !== null || proc.signalCode) {
        this.waiters.delete(id);
        clearTimeout(waiter.timer);
        reject(new EngineError("ENGINE_DOWN", "backend exited before the request was sent"));
      }
    });
  }

  /** 发一条动作；进程死掉时自动重启一次再重试（超时不重试）。 */
  async call(action, args = {}, options = {}) {
    const timeoutMs = clampInt(options.timeoutMs ?? this.timeoutMs, 50, 300000, this.timeoutMs);
    const attempts = options.retryOnDeath === false ? 1 : 2;
    const epoch = this.stopEpoch;
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (this.stopEpoch !== epoch) throw new EngineError("USER_STOPPED", `action '${action}' was stopped by the user`);
      await this._ensure();
      this.callCount += 1;
      try {
        return await this._send(action, args, timeoutMs);
      } catch (err) {
        lastError = err;
        this.lastError = err.message;
        // 用户按了 Esc：后端口被我们主动停掉了，**绝不能**当作「后端崩了→重启重试」，
        // 否则那一刻的点击/输入会被重放一遍。
        if (this.stopEpoch !== epoch) {
          throw new EngineError("USER_STOPPED", `action '${action}' was stopped by the user`);
        }
        if (err.code !== "ENGINE_DOWN") throw err;
        if (attempt === attempts - 1) break;
        this.restartCount += 1;
        this._stopCurrent("retry-after-death");
      }
    }
    throw lastError ?? new EngineError("ENGINE_DOWN", "backend unavailable");
  }

  /**
   * 用户中断：立刻杀掉后端进程（正在跑的动作当场断掉，后续排队的一律报 USER_STOPPED），
   * 并让 `call()` 知道「这不是崩溃，不要重试」。
   */
  interrupt(reason = "user-stop") {
    this.stopEpoch += 1;
    this.lastStop = { at: Date.now(), reason, epoch: this.stopEpoch };
    this._stopCurrent(reason);
    this.chain = Promise.resolve();
    return { ok: true, reason, epoch: this.stopEpoch };
  }

  // ---------------------------------------------------------------- 对外

  async ready() {
    try {
      await this._ensure();
      return undefined;
    } catch (err) {
      // 契约：ready() 不抛；起不来的事实留给后续动作（返回 ENGINE_DOWN）
      this.lastError = err.message;
      return undefined;
    }
  }

  async dispose() {
    // 契约：dispose 只杀后端进程；之后 ready() 还能重新拉起（不是终结状态）。
    // 并发 dispose 复用同一次拆除，避免双杀。
    const run = () => this._teardown();
    const task = this.disposeChain.then(run, run);
    this.disposeChain = task.then(
      () => undefined,
      () => undefined,
    );
    await task;
  }

  async _teardown() {
    const proc = this.proc;
    this.proc = null;
    this.handshakeDone = false;
    this.buf = "";
    this.handshake = null;
    if (proc) {
      this._rejectAll("ENGINE_DOWN", "engine disposed");
      try {
        proc.stdin.end();
      } catch {
        /* ignore */
      }
      let exited = await waitExit(proc, 1200);
      if (!exited) {
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
        exited = await waitExit(proc, 800);
      }
      if (!exited && proc.pid) {
        try {
          spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
            windowsHide: true,
            timeout: 10000,
            stdio: "ignore",
          });
        } catch {
          /* ignore */
        }
        await waitExit(proc, 2000);
      }
      // 0.79.1：后端已经退了（或刚被 taskkill），但 Windows 上这根 ChildProcess 的
      // 进程/管道句柄还会把宿主事件循环吊住 —— 实测 `dispose()` 之后 node 不退出，
      // `process._getActiveHandles()` 里仍留着 windows-uia.ps1 -Persistent。
      // 这里把已经确认要退的进程和三条 stdio unref/destroy 掉：不改变桥的用法，
      // 只保证「dispose 之后宿主能自己退出」，不把僵尸句柄留给调用方。
      try { proc.unref(); } catch { /* 已经退了 */ }
      for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
        try { stream?.destroy?.(); } catch { /* 已经关了 */ }
      }
    }
    this.waiters.clear();
    this.chain = Promise.resolve();
  }

  /**
   * 预热：把「PowerShell 启动 + UIA 初始化 + 握手」这笔一次性的钱先花掉。
   *
   * 2026-11-10 实测（`00、DSH助手\temp\kd-rerun\probe-costs2.mjs`）：**一个全新进程里的第一次动作
   * 恒定花 7235 ms**（同一进程第二次 activate 只要 110 ms）；金蝶台架的 B 段 14.8 s 里，
   * `activate` 那一条就独占 6.9 s —— 不是金蝶慢，是引擎冷启动压在会话第一个动作上。
   * 所以插件 apply 时后台调一次这里，人真正动手时第一个动作就不用等这 7 s。
   */
  async warm() {
    if (this.initError) throw this.initError;
    if (this.proc && this.proc.exitCode === null && this.handshakeDone) return this.status();
    await this._ensure();
    return this.status();
  }

  status() {
    const alive = Boolean(this.proc && this.proc.exitCode === null && this.handshakeDone);
    return {
      ready: alive,
      pid: this.proc?.pid ?? null,
      psPath: this.psPath,
      psPathFrom: this.psPathFrom,
      powershell: this.powershell,
      spawns: this.spawnCount,
      restarts: this.restartCount,
      calls: this.callCount,
      initError: this.initError ? this.initError.message : null,
      lastError: this.lastError,
      lastExit: this.lastExit,
      stderrTail: this.stderrTail.slice(-2000),
    };
  }
}
