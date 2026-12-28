/**
 * dsh-stiger-SeeAct · 操作提示层（模块 C）· 常驻 PowerShell 子进程的 Node 侧封装
 *
 * 作用：`act` 每次真的碰了屏幕（坐标点击 / type / key / scroll），就把「碰的是哪个矩形、指针落在哪」
 * 交给这个常驻进程，在屏幕最上层画一个蓝框 + 指针，700~900ms 后淡出。就是 computer use
 * 里那个「看得到 AI 正在动哪」的提示。
 *
 * 三条铁律（这一层是**装饰**，绝不能拖垮动作）：
 *   1. 任何失败都不抛：mark/hide 永远 resolve，结果里带 ok:false + error；
 *   2. 不阻塞动作：mark 在后台完成，`await` 它有 1.2s 上限，超时就当没画；
 *   3. 截图前先 hide：`hide()` 是同步可等的，`screenshot()` 前调用，避免提示层混进变化验证的差分。
 *
 * 进程模型与 ps-bridge 一致：stdin 一行一条 JSON，stdout 一行一条 JSON；进程死了下次 mark 自动重启。
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { escLatchPath } from "./esc.mjs";
import { bundleFile } from "../core/paths.mjs";

/**
 * 提示层脚本位置：源码在 `<root>\src\engine\scripts\overlay.ps1`；
 * SEA 分发版（0.21.0）从 `installRoot()` 推，安装器按同一套目录铺开。
 */
const SCRIPT_PATH = bundleFile(["src", "engine", "scripts", "overlay.ps1"], ["scripts", "overlay.ps1"]);

/** Windows PowerShell 5.1：System.Drawing 自带，省掉 pwsh 7 里补程序集引用的麻烦。 */
export function resolvePowerShell(explicit) {
  if (explicit) return explicit;
  const env = process.env.DSHEH_OVERLAY_PS;
  if (env) return env;
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const full = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    if (existsSync(full)) return full;
  } catch {
    /* PATH 兜底 */
  }
  return "powershell.exe";
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export class Overlay {
  constructor(options = {}) {
    this.enabled = options.enabled !== false;
    this.ttlMs = clamp(options.ttlMs ?? 900, 120, 10000, 900);
    this.timeoutMs = clamp(options.timeoutMs ?? 3000, 300, 60000, 3000);
    this.powershell = resolvePowerShell(options.powershellPath);
    this.onStderr = typeof options.onStderr === "function" ? options.onStderr : null;
    /** 用户按 Esc 断开控制时回调（提示层进程直接装的键盘钩子，不经过 DSH）。 */
    this.onStop = typeof options.onStop === "function" ? options.onStop : null;
    this.latchPath = options.latchPath || escLatchPath();
    this.stops = 0;
    this.lastStop = null;
    this.esc = null; // 最近一次 status/arm 里的 esc 段

    this.proc = null;
    this.buf = "";
    this.pending = [];
    this.ready = null; // Promise<boolean>
    this.stderrTail = "";
    this.spawns = 0;
    this.lastError = null;
    this.lastMark = null;
    this.paints = 0;
    this.visible = false;
    /** 截图/差分期间整层被压住（2026-12-04）：hide() 置位，resume() / 下一个 arm 清除。 */
    this.suppressed = false;
  }

  /** 起进程（幂等）。失败只记 lastError，不抛。 */
  _ensure() {
    if (!this.enabled) return Promise.resolve(false);
    if (this.proc && this.proc.exitCode === null) return this.ready ?? Promise.resolve(true);
    this.ready = new Promise((resolve) => {
      let proc;
      try {
        proc = spawn(
          this.powershell,
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Sta", "-ExecutionPolicy", "Bypass", "-File", SCRIPT_PATH],
          {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            env: { ...process.env, DSHEH_OVERLAY_LATCH: this.latchPath },
          },
        );
      } catch (error) {
        this.lastError = `spawn overlay failed: ${error.message}`;
        resolve(false);
        return;
      }
      this.proc = proc;
      this.buf = "";
      this.spawns += 1;

      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        this.lastError = "overlay did not report ready";
        this._kill("ready-timeout");
        finish(false);
      }, Math.max(4000, this.timeoutMs));
      if (typeof timer.unref === "function") timer.unref();

      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => {
        this.buf += chunk;
        let index = this.buf.indexOf("\n");
        while (index >= 0) {
          const line = this.buf.slice(0, index).trim();
          this.buf = this.buf.slice(index + 1);
          if (line) this._onLine(line, finish);
          index = this.buf.indexOf("\n");
        }
      });
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (chunk) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-4000);
        if (this.onStderr) {
          try {
            this.onStderr(chunk);
          } catch {
            /* 回调炸了不影响动作 */
          }
        }
      });
      proc.stdin.on("error", () => {
        /* EPIPE：交给 exit 分支 */
      });
      const onDeath = (reason) => {
        if (this.proc !== proc) return;
        this.proc = null;
        this.ready = null;
        this.lastError = reason;
        const waiters = this.pending.splice(0);
        for (const waiter of waiters) {
          clearTimeout(waiter.timer);
          waiter.resolve({ ok: false, error: reason });
        }
      };
      proc.on("error", (error) => onDeath(`overlay process error: ${error.message}`));
      proc.on("exit", (code, signal) => onDeath(`overlay exited (code=${code}, signal=${signal})`));
    });
    return this.ready;
  }

  _onLine(line, finishReady) {
    let response;
    try {
      response = JSON.parse(line);
    } catch {
      this.stderrTail = `${this.stderrTail}\n[unparsed] ${line.slice(0, 300)}`.slice(-4000);
      return;
    }
    if (response.kind === "ready") {
      finishReady?.(true);
      return;
    }
    // 提示层主动上报的「用户按了 Esc」——它不对应任何一次请求，不能拿去喂 pending 队列。
    if (response.kind === "stopped") {
      this.stops = Number(response.stops) || this.stops + 1;
      this.lastStop = { at: Number(response.at) || Date.now(), reason: String(response.reason || "escape") };
      this.visible = false;
      // 进程里按下 Esc 就自动解除监听（armed=false、paused=true）：立刻反射到缓存上，
      // 否则 status() 还会拿按下之前的快照说「监听中」，模型会误判成没断。
      this.esc = { ...(this.esc ?? {}), armed: false, paused: true, stops: this.stops, stoppedAt: this.lastStop.at };
      try {
        this.onStop?.(this.lastStop);
      } catch {
        /* 回调炸了不影响提示层 */
      }
      return;
    }
    // 每个回复都带 esc 快照（mark/status/arm/...）：随手刷新，别让 status 说旧话。
    if (response.esc) this.esc = response.esc;
    if (typeof response.suppressed === "boolean") this.suppressed = response.suppressed;
    const waiter = this.pending.shift();
    if (!waiter) return;
    clearTimeout(waiter.timer);
    waiter.resolve(response);
  }

  _kill(reason) {
    const proc = this.proc;
    this.proc = null;
    this.ready = null;
    if (!proc) return;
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
    if (proc.pid) {
      setTimeout(() => {
        try {
          spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true, timeout: 3000, stdio: "ignore" });
        } catch {
          /* 尽力而为 */
        }
      }, 250).unref?.();
    }
    this.lastError = this.lastError ?? reason;
  }

  _send(payload) {
    return new Promise((resolve) => {
      const proc = this.proc;
      if (!proc || proc.exitCode !== null) {
        resolve({ ok: false, error: "overlay is not running" });
        return;
      }
      const waiter = { resolve, timer: null };
      this.pending.push(waiter);
      waiter.timer = setTimeout(() => {
        const index = this.pending.indexOf(waiter);
        if (index >= 0) this.pending.splice(index, 1);
        this._kill("overlay reply timeout");
        resolve({ ok: false, error: "overlay reply timeout" });
      }, this.timeoutMs);
      if (typeof waiter.timer.unref === "function") waiter.timer.unref();
      try {
        proc.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
      } catch (error) {
        clearTimeout(waiter.timer);
        const index = this.pending.indexOf(waiter);
        if (index >= 0) this.pending.splice(index, 1);
        resolve({ ok: false, error: `write to overlay failed: ${error.message}` });
      }
    });
  }

  /**
   * 在屏幕上标出「刚碰了哪」。
   * `frameHwnd` 是**被操作的顶层窗口**：蓝框会画在它的矩形上（跟着窗口走）。
   * 拿不到就不传，提示层退回整屏框 —— 宁可框大，不可框错。
   * @param {{rect?:{x:number,y:number,w?:number,height?:number,width?:number,h?:number}, point?:{x:number,y:number}, label?:string, ttlMs?:number, frameHwnd?:number}} params
   */
  async mark(params = {}) {
    if (!this.enabled) return { ok: false, error: "overlay disabled" };
    const rect = params.rect ?? {};
    const width = Number(rect.w ?? rect.width);
    const height = Number(rect.h ?? rect.height);
    const x = Number(rect.x);
    const y = Number(rect.y);
    if (![x, y, width, height].every((value) => Number.isFinite(value)) || width <= 0 || height <= 0) {
      return { ok: false, error: "overlay needs a positive rect" };
    }
    const point = params.point ?? { x: x + Math.round(width / 2), y: y + Math.round(height / 2) };
    const ttl = clamp(params.ttlMs ?? this.ttlMs, 120, 10000, this.ttlMs);
    const frameHwnd = clamp(params.frameHwnd ?? 0, 0, Number.MAX_SAFE_INTEGER, 0);
    // 0.11.4：目标的进程 id。hwnd 为 0 时（Chromium/Electron 内容节点恒为 0）提示层靠它反查要框哪个窗口
    const framePid = clamp(params.framePid ?? 0, 0, 2147483647, 0);
    const started = Date.now();
    const readyOk = await this._ensure();
    if (!readyOk) return { ok: false, error: this.lastError ?? "overlay unavailable" };
    const response = await this._send({
      op: "mark",
      x: Math.round(x),
      y: Math.round(y),
      w: Math.round(width),
      h: Math.round(height),
      px: Math.round(Number(point.x)),
      py: Math.round(Number(point.y)),
      ttl,
      hwnd: frameHwnd,
      pid: framePid,
      label: typeof params.label === "string" ? params.label.slice(0, 48) : "",
    });
    const ms = Date.now() - started;
    if (response.ok) {
      this.paints = Number(response.paints) || this.paints + 1;
      // 压住期间 mark 进不了图（进程侧也不显示）：别在这里把 visible 说成 true
      this.suppressed = response.suppressed === true;
      if (!this.suppressed) this.visible = true;
      const frame = response.frame && Number.isFinite(Number(response.frame.w))
        ? { x: Number(response.frame.x), y: Number(response.frame.y), w: Number(response.frame.w), h: Number(response.frame.h) }
        : null;
      this.lastMark = {
        ms,
        ttl,
        rect: { x: Math.round(x), y: Math.round(y), w: Math.round(width), h: Math.round(height) },
        frame,
        frameHwnd: frameHwnd || null,
        // 提示层自己报的：这一帧蓝框是跟着窗口画的（true），还是退回了整屏框（false）
        followed: response.followed === true,
        label: params.label ?? "",
      };
      return { ok: true, ms, ttl, paints: this.paints, frame, followed: response.followed === true };
    }
    this.lastError = response.error ?? "overlay mark failed";
    return { ok: false, error: this.lastError };
  }

  /**
   * 截图/差分前压住整层（2026-12-04 起是「闸门」不是一次性动作）。
   *
   * 旧实现只 hide 一次，排队中的 mark / 下一个 arm 一到就把横幅又画回来；横幅续期 15 s，
   * 几乎每次截图都撞上。现在进程侧置 Suppressed（Mark 不清它），并清掉横幅 TTL，
   * 只有 `resume()` 或下一个写动作的 `arm()` 才放开。
   */
  async hide() {
    if (!this.enabled || !this.proc) return { ok: true, skipped: true };
    const response = await this._send({ op: "suspend" });
    if (response.ok) {
      this.visible = false;
      this.suppressed = true;
    }
    return response.ok
      ? { ok: true, visible: Boolean(response.visible), suppressed: true }
      : { ok: false, error: response.error ?? "hide failed" };
  }

  /**
   * 截图结束把整层放回来（`act` 的 replayHint 用：动作刚发生，框该让人看见）。
   * `see` 不放 —— 它自己就是要一张干净图，横幅本来就该等下一个写动作再出现。
   */
  async resume() {
    if (!this.enabled || !this.proc) return { ok: true, skipped: true };
    const response = await this._send({ op: "resume" });
    if (response.ok) {
      this.suppressed = response.suppressed === true;
      this.visible = response.visible === true;
    }
    return response.ok
      ? { ok: true, visible: Boolean(response.visible) }
      : { ok: false, error: response.error ?? "resume failed" };
  }

  /**
   * 预热：只把进程和 C# 那一坨（窗口类 + 低级键盘钩子）编译好，不画框、不装监听。
   *
   * 为什么要单独一个方法（0.90.0）：进程本身是常驻的（ReadLine 循环），但它的启动费是
   * `Add-Type -TypeDefinition` 现场编译 C# —— 2026-11-21 实测 **1 632 ms**（第二次 arm 只要 1 ms）。
   * 这笔钱原来是「本轮第一个写动作」付的，等于把首次 type 从 1 s 拖到 2.6 s。预热把它挪到后台。
   * 失败不抛：提示层是装饰，起不来就不起，动作照走。
   */
  async prepare() {
    if (!this.enabled) return { ok: false, skipped: true, error: 'overlay disabled' };
    const ok = await this._ensure();
    return ok
      ? { ok: true, pid: this.proc?.pid ?? null }
      : { ok: false, error: this.lastError ?? 'overlay unavailable' };
  }

  async requestStatus() {
    if (!this.enabled) return { ok: false, error: "overlay disabled" };
    const readyOk = await this._ensure();
    if (!readyOk) return { ok: false, error: this.lastError ?? "overlay unavailable" };
    return this._send({ op: "status" });
  }

  /**
   * 装上/续期 Esc 监听（`ttlMs` 内按 Esc 算断开控制）。
   * `draw:false` = 只守 Esc、不画蓝框（蓝框配置关掉时 Esc 照样有效）。
   * `bannerTtlMs` = 屏幕顶部「按 Esc 终止」横幅的停留时间（0 = 不画横幅；默认 15 s，每个动作续期）。
   * 提示层进程没起就顺手起来 —— 这是唯一会为「监听」而不是「画框」起进程的地方。
   */
  async arm(params = {}) {
    if (!this.enabled) return { ok: false, error: "overlay disabled" };
    const readyOk = await this._ensure();
    if (!readyOk) return { ok: false, error: this.lastError ?? "overlay unavailable" };
    const response = await this._send({
      op: "arm",
      ttl: clamp(params.ttlMs ?? 45000, 1000, 600000, 45000),
      draw: params.draw !== false,
      injected: params.injected === true,
      bannerMs: clamp(params.bannerTtlMs ?? 15000, 0, 600000, 15000),
      bannerTitle: typeof params.bannerTitle === "string" ? params.bannerTitle : "",
      bannerHint: typeof params.bannerHint === "string" ? params.bannerHint : "",
    });
    if (response?.ok) {
      this.esc = response.esc ?? null;
      // 新的写动作 = 新一轮：上一次截图压住的整层到这里放开
      this.suppressed = false;
      return { ok: true, esc: this.esc };
    }
    this.lastError = response?.error ?? "overlay arm failed";
    return { ok: false, error: this.lastError };
  }

  /** 解除 Esc 监听（一轮结束 / 用户消息之后）。提示层没起就什么都不用做。 */
  async disarm() {
    if (!this.enabled || !this.proc) return { ok: true, skipped: true };
    const response = await this._send({ op: "disarm" });
    if (response?.ok) this.esc = response.esc ?? null;
    return response?.ok ? { ok: true, esc: this.esc } : { ok: false, error: response?.error ?? "disarm failed" };
  }

  /** 清掉「按过 Esc」的挂起状态（重新连上控制时调，配合删标记文件）。 */
  async clearStop() {
    if (!this.enabled || !this.proc) return { ok: true, skipped: true };
    const response = await this._send({ op: "clear-stop" });
    if (response?.ok) this.esc = response.esc ?? null;
    return response?.ok ? { ok: true, esc: this.esc } : { ok: false, error: response?.error ?? "clear-stop failed" };
  }

  /**
   * 抬起可能还按着的键鼠（0.90.0）：拖拽被 Esc 掐断时，后端没机会走自己的 cleanup。
   * 只发给**已经在跑**的提示层进程 —— 不为这一下把进程拉起来（它本来就是按 Esc 的那个）。
   */
  async releaseInput() {
    if (!this.enabled || !this.proc) return { ok: true, skipped: true };
    const response = await this._send({ op: "release" });
    return response?.ok ? { ok: true } : { ok: false, error: response?.error ?? "release failed" };
  }

  status() {
    return {
      enabled: this.enabled,
      running: Boolean(this.proc && this.proc.exitCode === null),
      pid: this.proc?.pid ?? null,
      spawns: this.spawns,
      paints: this.paints,
      visible: this.visible,
      ttlMs: this.ttlMs,
      lastMark: this.lastMark,
      lastError: this.lastError,
      stops: this.stops,
      lastStop: this.lastStop,
      esc: this.esc,
      /** 截图期间整层压住（hide 置、resume / arm 清）。 */
      suppressed: this.suppressed,
      latchPath: this.latchPath,
      script: SCRIPT_PATH,
      powershell: this.powershell,
    };
  }

  async dispose() {
    if (!this.enabled || !this.proc) return;
    await this._send({ op: "quit" }).catch(() => undefined);
    const proc = this.proc;
    // 给它 400ms 自己退，退不掉再杀（任务管理器里不能留孤儿窗口进程）
    await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(), 400);
      if (typeof timer.unref === "function") timer.unref();
      if (!proc) return resolve();
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this._kill("disposed");
  }
}

export function createOverlay(options = {}) {
  return new Overlay(options);
}
