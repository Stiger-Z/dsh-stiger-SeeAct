/**
 * 窗口壳子（0.24.0；0.84.0 起关窗 = 缩到通知区）—— 让 `SeeAct.exe ui` 打开的是**一个窗口**，
 * 不是默认浏览器里多一个标签页。
 *
 * 壳子本身是一个极小的 .NET Framework 4.8 + WebView2 程序（源码 `installer\shell\`，
 * 打好的 exe/dll 随包放在 SeeAct.exe 旁边），它只做三件事：开窗口、显示本地界面、按人的意思收自己。
 *
 * 为什么值得多带 1.9 MB：
 *   · 客户双击 exe 的预期是「程序窗口」——浏览器标签页会被当成「网页」，还会被随手关掉；
 *   · 浏览器窗口的大小/地址栏/收藏夹不受我们管，界面上写的「Ctrl+C 退出」也没人看得见；
 *   · 关窗的语义得是客户认的那种。
 *
 * 关窗（0.84.0，用户 2026-11-19「每次点关闭按钮能设置成是最小化到工具栏么？必须要右键工具栏
 * 图标才能彻底退出。」）：点 × = 窗口缩到右下角通知区，**服务继续跑**；点通知区图标窗口回来；
 * 右键图标 →「退出」壳子才真退出，这里 `openShellWindow` 的 Promise 这时才 resolve。
 * 再双击一次见行不会起第二个服务：`bin\cli.mjs` 的 `ui.lock` 直接把已有窗口叫回来（壳子的 `--show`）。
 *
 * 失败一律**回退**，不是错误：没装 WebView2 运行时（老 Win10）就还开浏览器，并说清怎么补。
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { installRoot } from '../core/paths.mjs';

/** 壳子的 5 个文件必须齐 —— 缺一个就退加载器（WebView2Loader.dll）或托管库，别硬起。 */
export const SHELL_FILES = [
  'SeeActShell.exe',
  'SeeActShell.exe.config',
  'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll',
  'WebView2Loader.dll',
];

/** 壳子页面报到（ui:hello 且导航成功）后写到标准输出的一行，宿主据此确认窗真成了。 */
const MINI_READY_MARKER = 'SEEACT_SHELL_READY';
const MINI_READY_TIMEOUT_MS = 10000;
const MINI_STAGE_MARKER = '.seeact-shell-source';

/** 本进程起的那扇独立版壳子。重启时只允许碰这一个 pid，绝不按名字杀别人。 */
let lastShell = null;

export function getOwnedShellPid() {
  return lastShell?.child?.exitCode === null ? lastShell.pid : 0;
}

function copyShellTree(source, target) {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) copyShellTree(from, to);
    else if (entry.isFile()) copyFileSync(from, to);
  }
}

/**
 * 仓库树常继承 Low 完整性标签；从那里直接启动的 SeeActShell.exe 写不了
 * %LOCALAPPDATA%，WebView2 初始化会失败并以退出码 0 结束。把同一套壳子文件
 * 铺到当前用户的 LocalAppData 再启动，子进程就是普通完整性，写得进 WebView2 数据。
 * 只处理 DSH 小窗；复制失败时退回原路径，由 ready 信号兜底（不会误收主窗）。
 *
 * @param {{dir:string, exe:string}|null} [found]
 * @returns {{dir:string, exe:string}|null}
 */
export function stageMiniShell(found = resolveShell()) {
  if (!found || process.platform !== 'win32') return found;
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const target = join(local, 'SeeAct', 'dsh-mini-shell');
  if (found.dir.toLowerCase() === target.toLowerCase()) return found;

  let stamp = '';
  for (const name of SHELL_FILES) {
    const info = statSync(join(found.dir, name));
    stamp += `${name}:${info.size}:${Math.round(info.mtimeMs)}|`;
  }
  let current = '';
  try { current = readFileSync(join(target, MINI_STAGE_MARKER), 'utf8'); } catch { /* 还没铺过 */ }
  if (current === stamp && SHELL_FILES.every((name) => existsSync(join(target, name)))) {
    return { dir: target, exe: join(target, 'SeeActShell.exe') };
  }

  try {
    mkdirSync(target, { recursive: true });
    // 不用 fs.cpSync：本机 Node 22 对这套产物会以 0xC0000409 崩掉（2026-12-16 实测）。
    copyShellTree(found.dir, target);
    writeFileSync(join(target, MINI_STAGE_MARKER), stamp);
    return { dir: target, exe: join(target, 'SeeActShell.exe') };
  } catch {
    return found;
  }
}

/**
 * 等小窗给出就绪证据。只认 `SEEACT_SHELL_READY`；早退（包括退出码 0）和超时都不算。
 * 抽出来是为了用假子进程锁住这条语义：WebView2 初始化失败时壳子也会优雅地退出 0。
 */
export function waitForMiniReady(child, timeoutMs = MINI_READY_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let output = '';
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
      if (output.includes(MINI_READY_MARKER)) finish(true);
    });
    child.once('exit', () => finish(false));
    child.once('error', () => finish(false));
  });
}

/**
 * 等小窗壳子进程真正退出。桥靠它区分「交接后旧壳还没退」和「用户把窗口关了」，
 * 避免旧壳没退就再 spawn 撞互斥体，也避免 Alt+F4 后主窗一直收着。
 * 抽出来同样是为了用假子进程锁住这两条语义。
 */
export function waitForExit(child) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.once?.('exit', (code, signal) => finish({ code, signal }));
    child.once?.('error', (error) => finish({
      code: null,
      signal: null,
      error: String(error?.message ?? error),
    }));
  });
}

/**
 * 找壳子：显式环境变量 > 程序旁边（分发版）> 仓库构建产物（源码运行）。
 * @returns {{dir:string, exe:string}|null}
 */
export function resolveShell() {
  const candidates = [];
  if (process.env.SEEACT_SHELL) candidates.push(dirname(String(process.env.SEEACT_SHELL)));
  try {
    candidates.push(dirname(process.execPath));
  } catch {
    /* 极端环境拿不到 execPath 就算了 */
  }
  // 源码跑法：`installRoot()` 就是仓库根（`src\core\paths.mjs` 是这条路径的唯一口径，
  // 别在这里自己数 `..` —— 0.24.0 的 paths 闸门当场抓过一次）。
  const repo = installRoot();
  candidates.push(join(repo, 'installer', 'shell', 'bin', 'Release', 'net48'));
  candidates.push(join(repo, 'dist', '_shell'));
  for (const dir of candidates) {
    if (SHELL_FILES.every((name) => existsSync(join(dir, name)))) return { dir, exe: join(dir, 'SeeActShell.exe') };
  }
  return null;
}

/**
 * 问一次壳子：本机有没有 WebView2 运行时。
 * @returns {Promise<{ok:boolean, version?:string, error?:string}>}
 */
export function checkShell() {
  const found = resolveShell();
  if (!found) return Promise.resolve({ ok: false, error: '没有壳子文件（SeeActShell.exe）' });
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(found.exe, ['--check'], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      // 壳子文件坏了时 `spawn` 会**同步抛出**（Windows 上是 `spawn UNKNOWN`）：包成回执，别让界面崩。
      resolve({ ok: false, error: String(error?.message ?? error) });
      return;
    }
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => resolve({ ok: false, error: String(error?.message ?? error) }));
    child.on('exit', (code) => {
      const text = out.trim();
      if (code === 0 && text) resolve({ ok: true, version: text.replace(/^webview2\s*/i, '') });
      else resolve({ ok: false, error: err.trim() || `壳子退出码 ${code}` });
    });
  });
}

/**
 * 开一个窗口，等它被关掉。
 *
 * 壳子拿不到 WebView2 运行时会以退出码 3/4 立刻结束 —— 这里**不重试、不弹错误框**，
 * 直接把 `fallback` 交给调用方去开浏览器（人只关心「界面出来没出来」）。
 *
 * @param {{url:string, title?:string, width?:number, height?:number}} options
 * @returns {Promise<{ok:boolean, code:number, error?:string, spawnError?:string}>}
 */
export function openShellWindow({ url, title = 'AI见行', width = 1180, height = 820 }) {
  const found = resolveShell();
  if (!found) return Promise.resolve({ ok: false, code: -1, error: '没有壳子文件（SeeActShell.exe）' });
  const args = [url, '--title', title, '--width', String(width), '--height', String(height)];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(found.exe, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      // 同 checkShell：坏 exe 会同步抛。这里必须回执，`ui` 才能退回浏览器而不是带着堆栈退出。
      resolve({ ok: false, code: -2, spawnError: String(error?.message ?? error) });
      return;
    }
    // 0.85.1：告诉后端「宿主窗口是这个进程」。独立端的界面是 node 服务**派出来的子进程**，
    // 不在后端的祖先链上，所以 `act hideHost` 以前一律报
    // HOST_NOT_FOUND（「找过：ancestor」）——2026-11-19 诊断包里就撞到过。
    // 后端是这条命令之后才起的，环境变量跟着一起继承；壳子换了 pid 时后端会退回祖先链再找一遍。
    if (child.pid) process.env.SEEACT_HOST_PID = String(child.pid);
    lastShell = { pid: child.pid || 0, child };
    let err = '';
    child.stderr?.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => resolve({ ok: false, code: -2, spawnError: String(error?.message ?? error) }));
    child.on('exit', (code) => {
      if (lastShell?.child === child) lastShell = null;
      resolve({ ok: code === 0, code: code ?? -3, error: err.trim() || undefined });
    });
  });
}

/**
 * 把已经开着的窗口叫回来（0.84.0）。窗口可能正藏在通知区 —— 第二次双击见行时走这条：
 * 壳子的 `--show` 找同 exe 的另一个实例、给它的窗口发一条消息，自己立刻退 0。
 *
 * 不在这里判断「窗口到底在不在」：拿不到回执也不该拦人，最坏情况是「什么也没发生」，
 * 人再点一次桌面图标就行；真没人应，调用方接着照常起服务。
 *
 * @returns {Promise<{ok:boolean, code:number, error?:string}>}
 */
export function showShellWindow() {
  const found = resolveShell();
  if (!found) return Promise.resolve({ ok: false, code: -1, error: '没有壳子文件（SeeActShell.exe）' });
  return new Promise((resolve) => {
    let child;
    try {
    // 只叫独立版那扇：壳子按标题精确匹配，DSH 小窗的标题是「AI见行 · 执行」。
    child = spawn(found.exe, ['--show', '--title', 'AI见行'], { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      // 同 checkShell：坏 exe 会同步抛，包成回执。
      resolve({ ok: false, code: -2, error: String(error?.message ?? error) });
      return;
    }
    let err = '';
    child.stderr?.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => resolve({ ok: false, code: -2, error: String(error?.message ?? error) }));
    child.on('exit', (code) => resolve({ ok: code === 0, code: code ?? -3, error: err.trim() || undefined }));
  });
}

/**
 * 请本进程起的那扇独立版壳子退出；重启时新实例也可以凭 pid 请旧壳子退出。
 * 只有本进程**确实拥有且 pid 对得上**的子进程才允许降级成 kill。
 */
export function closeShellWindow({ pid = getOwnedShellPid(), owned = false, title = 'AI见行', timeoutMs = 5000 } = {}) {
  const found = resolveShell();
  const wanted = Number(pid) || 0;
  const tryExit = () => {
    if (!found) return Promise.resolve({ ok: false, via: 'exit', code: -1, error: '没有壳子文件（SeeActShell.exe）' });
    const args = ['--exit', '--title', title, ...(wanted ? ['--pid', String(wanted)] : [])];
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(found.exe, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (error) {
        resolve({ ok: false, via: 'exit', code: -2, error: String(error?.message ?? error) });
        return;
      }
      let err = '';
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* 已经退出 */ }
        finish({ ok: false, via: 'exit', code: -4, error: '请壳子退出超时' });
      }, Math.max(500, Number(timeoutMs) || 5000));
      child.stderr?.on('data', (chunk) => { err += chunk; });
      child.on('error', (error) => finish({ ok: false, via: 'exit', code: -2, error: String(error?.message ?? error) }));
      child.on('exit', (code) => {
        if (code === 0) finish({ ok: true, via: 'exit', code: 0 });
        else if (code === 6) finish({ ok: true, via: 'exit', code: 6, note: '没有找到那扇窗口（可能已经关了）' });
        else finish({ ok: false, via: 'exit', code: code ?? -3, error: err.trim() || `壳子退出码 ${code}` });
      });
    });
  };
  return tryExit().then(async (exited) => {
    if (exited.ok) return exited;
    // 只降级碰本进程自己拉起、pid 一模一样、还活着的那个壳子。
    const child = owned && lastShell && lastShell.pid === wanted ? lastShell.child : null;
    if (!child || child.exitCode !== null) {
      return { ...exited, via: owned ? 'none' : exited.via };
    }
    try {
      child.kill();
      lastShell = null;
      return { ok: true, via: 'kill', code: 0, note: '壳子不认识 --exit，结束的是本进程自己拉起的那一个' };
    } catch (error) {
      return { ...exited, via: 'kill', error: `关不掉旧窗口：${error?.message ?? error}` };
    }
  });
}

/** 这个进程启动的 DSH 小窗壳子；插件卸载/停用时只杀自己起的那些。 */
const miniChildren = new Set();

/**
 * 起一扇 DSH 专用执行小窗（2.24.0）。
 *
 * 和独立版共用 SeeActShell.exe，但用 `--instance dsh-mini --compact` 与独立版彻底隔离：
 * 独立版开着也吞不掉它，它也不建托盘、关窗即退。**不设 SEEACT_HOST_PID**：
 * 那是给独立版壳子的，设了会让 hideHost / restoreHost 认错宿主。
 *
 * 返回同步回执，不等待窗口关闭：`ok` 表示 spawn 成功；`ready` 是一个很短的“它没马上
 * 因为 WebView2 缺失/参数错误退出”的确认。现在只认壳子在页面报到后写出的
 * `SEEACT_SHELL_READY` 一行：进程还活着、或者退出码 0（WebView2 初始化失败时也会是 0）
 * 都不算成功。桥要等 `ready` 才收起 DSH 主窗，拿不到证据就不藏。
 *
 * 壳子对 `dsh-mini` 这个实例固定按「起始置顶」来（`Program.PinsOnStart`，2026-12-28）：
 * 它是每次动作临时弹出的浮窗，不沿用 ui-prefs-dsh-mini.json 里可能留下的 locked:false。
 */
export function openMiniShellWindow(url, { title = 'AI见行 · 执行', width = 380, height = 250 } = {}) {
  const found = stageMiniShell();
  if (!found) return { ok: false, code: -1, error: '没有壳子文件（SeeActShell.exe）' };
  let child;
  try {
    child = spawn(
      found.exe,
      [url, '--title', title, '--instance', 'dsh-mini', '--compact', '--width', String(width), '--height', String(height)],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
  } catch (error) {
    return { ok: false, code: -2, error: String(error?.message ?? error) };
  }
  const ready = waitForMiniReady(child);
  const exited = waitForExit(child);
  miniChildren.add(child);
  const forget = () => { miniChildren.delete(child); };
  child.on('exit', forget);
  child.on('error', forget);
  // 不挡住 DSH 自己的退出；我们要结束时仍可 kill 自己这一支。
  child.unref?.();
  return { ok: true, pid: child.pid, ready, exited };
}

/** 停用插件 / 销毁桥时用：只结束本进程 spawn 过、还在跑的小窗壳子。 */
export function closeMiniShellWindows() {
  for (const child of [...miniChildren]) {
    miniChildren.delete(child);
    try { if (child.exitCode === null && !child.killed) child.kill(); } catch { /* 已经退了 */ }
  }
}

/** 测试/自检用：现在还活着的小窗子进程数。 */
export function miniShellCount() {
  return miniChildren.size;
}
