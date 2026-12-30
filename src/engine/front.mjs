/**
 * front.mjs —— 浏览器窗口「必须前台可见」的 Win32 桥（0.67.0）。
 *
 * 规矩（用户 2026-11-18 定，插件与独立版一致）：**浏览器一律带可见窗口跑，不许无头/后台；
 * 会改页面的动作动手之前，先把那扇窗口抬到前台，并复核它真的是前台窗口** —— 抬不上来就拒绝动手，
 * 不偷偷在后台点。
 *
 * 实现：常驻一个 `powershell.exe` 跑 `scripts\window-front.ps1`（Add-Type 一次 csc 编译，
 * 之后每条请求只是一行 JSON），理由跟 `ps-bridge.mjs` 相同：一次一进程要 300 ms 起，
 * 而这个检查挂在每个动作前面。
 *
 * 失败语义：`raise()` 回 `{ok:false, error, hint}`，**不抛异常** —— 由引擎决定怎么报
 * （`BrowserError('WINDOW_BEHIND')`）。桥自己起不来（PowerShell 被策略拦、脚本缺失）也回 ok:false：
 * 那等于「看不见就一定不动手」，宁可拒也不假装。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { bundleFile } from '../core/paths.mjs';

/**
 * 抬窗脚本的位置：走 `bundleFile()` 的两种布局（源码树 `src/engine/scripts/`、封条包 `scripts/`），
 * **不能**用 `fileURLToPath(import.meta.url)` 推 —— 封条包是 CJS bundle，`import.meta` 是空的，
 * 那样在 `node seeact.pass1.cjs --print-integrity` 这一跑里模块一加载就崩（0.70.0 出包时挖到的）。
 */
export const FRONT_SCRIPT = bundleFile(['src', 'engine', 'scripts', 'window-front.ps1'], ['scripts', 'window-front.ps1']);

const DEFAULT_TIMEOUT_MS = 8000;

/** 找 powershell.exe：系统目录优先；`PATH` 里的同名命令可能是 7.x（7 也吃这份脚本，5.1 只是原配）。 */
function powershellPath() {
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
  const win = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (existsSync(win)) return win;
  return 'powershell.exe';
}

export class WindowFront {
  constructor(options = {}) {
    this.script = options.script ?? FRONT_SCRIPT;
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.proc = null;
    this.buf = '';
    this.seq = 0;
    this.pending = new Map();
    this.lastError = null;
    this.ready = false;
    this.spawned = 0;
  }

  /** 只有 Windows 有这份活；别的平台直接当「不需要」（见行本身只发 Windows 包）。 */
  get supported() {
    return process.platform === 'win32';
  }

  _ensure() {
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) return;
    if (!existsSync(this.script)) throw new Error(`前台桥脚本不在：${this.script}`);
    this.buf = '';
    const proc = spawn(powershellPath(), [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-File', this.script,
      '-Persistent',
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    proc.stdin.setDefaultEncoding('utf8');
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this._onData(chunk));
    proc.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) this.log(`前台桥 stderr：${text.slice(0, 400)}`);
    });
    proc.on('exit', (code) => {
      this.proc = null;
      this.ready = false;
      const error = new Error(`前台桥进程退了（exit ${code ?? '?'}）`);
      for (const [, waiter] of this.pending) waiter.reject(error);
      this.pending.clear();
    });
    proc.on('error', (error) => {
      this.lastError = error?.message ?? String(error);
      this.log(`前台桥起不来：${this.lastError}`);
    });
    this.proc = proc;
    this.spawned += 1;
    this.ready = true;
  }

  _onData(chunk) {
    this.buf += chunk;
    let index;
    while ((index = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, index).trim();
      this.buf = this.buf.slice(index + 1);
      if (!line) continue;
      let msg = null;
      try {
        msg = JSON.parse(line);
      } catch {
        // Add-Type 的编译告警之类：不当成协议错误，记一行就丢
        this.log(`前台桥输出（非 JSON）：${line.slice(0, 300)}`);
        continue;
      }
      const waiter = this.pending.get(msg.id);
      if (!waiter) continue;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
    }
  }

  async _call(op, payload = {}, timeoutMs = this.timeoutMs) {
    this._ensure();
    const proc = this.proc;
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      return { ok: false, error: '前台桥没起来（拿不到 PowerShell 的 stdin）', op };
    }
    const id = ++this.seq;
    const line = `${JSON.stringify({ id, op, ...payload })}\n`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.lastError = `${op} 超时（${timeoutMs}ms）`;
        resolve({ ok: false, error: this.lastError, op, timeout: true });
      }, timeoutMs);
      this.pending.set(id, {
        timer,
        resolve: (msg) => {
          if (msg.ok === false && msg.error) this.lastError = String(msg.error);
          resolve(msg);
        },
        reject: (error) => {
          clearTimeout(timer);
          resolve({ ok: false, error: error?.message ?? String(error), op });
        },
      });
      try {
        proc.stdin.write(line);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: `写前台桥失败：${error?.message ?? error}`, op });
      }
    });
  }

  /**
   * 把浏览器窗口抬到前台并复核。
   *
   * @param {{pid?: number, title?: string, profile?: string}} target  pid 优先；没有 pid 用页面标题匹配；再没有用 profile 反查
   * @returns {Promise<{ok: boolean, hwnd?: number, pid?: number, title?: string, already?: boolean,
   *                    restored?: boolean, cloaked?: boolean, error?: string, skipped?: string}>}
   */
  async raise(target = {}, guard = null) {
    if (!this.supported) return { ok: true, skipped: 'non-win32' };
    const payload = {};
    if (Number(target.pid) > 0) payload.pid = Number(target.pid);
    if (target.title) payload.title = String(target.title);
    if (target.profile) payload.profile = String(target.profile);
    // 台架/排障用：不限浏览器窗口类名（产品路径从不传，浏览器通道只抬浏览器）。
    if (target.anyWindow === true) payload.anyWindow = true;
    // 打字守卫（0.95.0）：人在输入时不抬窗 —— 由脚本侧判（GetLastInputInfo 在那一边，省一次进程往返）。
    if (guard && guard.on !== false) {
      payload.guard = true;
      if (Number.isFinite(Number(guard.waitMs))) payload.waitMs = Number(guard.waitMs);
      if (Number.isFinite(Number(guard.quietMs))) payload.quietMs = Number(guard.quietMs);
      if (guard.force === true) payload.force = true;
    }
    if (!payload.pid && !payload.title && !payload.profile) {
      return { ok: false, error: '不知道要抬哪扇窗口（pid / 页面标题 / profile 一个都没有）' };
    }
    const reply = await this._call('front', payload);
    if (reply.ok === true && reply.cloaked === true) {
      // 在别的虚拟桌面上：Windows 已经把桌面切过去了，但「可见」按人眼算 —— 如实标出来，不拦（切过去的动作已经完成）。
      return { ...reply, ok: true };
    }
    return reply;
  }

  async find(target = {}) {
    if (!this.supported) return { ok: true, skipped: 'non-win32' };
    return this._call('find', target);
  }

  async alive(pid) {
    if (!this.supported) return true;
    if (!(Number(pid) > 0)) return false;
    const reply = await this._call('alive', { pid: Number(pid) }, 4000);
    return reply.ok === true && reply.alive === true;
  }

  async pidOf(profile) {
    if (!this.supported || !profile) return 0;
    const reply = await this._call('pidOf', { profile: String(profile) }, 15000);
    return Number(reply.pid) > 0 ? Number(reply.pid) : 0;
  }

  async foreground() {
    if (!this.supported) return { ok: true, skipped: 'non-win32' };
    return this._call('foreground', {}, 4000);
  }

  status() {
    return {
      running: Boolean(this.proc && this.proc.exitCode === null),
      spawned: this.spawned,
      pending: this.pending.size,
      lastError: this.lastError,
    };
  }

  /** 收掉常驻 PS：先好好说 quit，500 ms 不散就 kill 自己起的那个进程（不是别人的）。 */
  async dispose() {
    const proc = this.proc;
    this.proc = null;
    this.ready = false;
    if (!proc) return;
    for (const [, waiter] of this.pending) waiter.reject(new Error('前台桥已收'));
    this.pending.clear();
    try {
      proc.stdin.write(`${JSON.stringify({ id: 0, op: 'quit' })}\n`);
      proc.stdin.end();
    } catch {
      /* 已经断了 */
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { proc.kill(); } catch { /* 已经没了 */ }
        resolve();
      }, 500);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
