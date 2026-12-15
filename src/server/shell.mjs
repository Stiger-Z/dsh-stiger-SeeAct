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
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { installRoot } from '../core/paths.mjs';

/** 壳子的 4 个文件必须齐 —— 缺一个就退加载器（WebView2Loader.dll）或托管库，别硬起。 */
const SHELL_FILES = [
  'SeeActShell.exe',
  'SeeActShell.exe.config',
  'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll',
  'WebView2Loader.dll',
];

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
    // 不在后端的祖先链上，所以 `act miniHost` / `hideHost` 以前一律报
    // HOST_NOT_FOUND（「找过：ancestor」）——2026-11-19 诊断包里就撞到过。
    // 后端是这条命令之后才起的，环境变量跟着一起继承；壳子换了 pid 时后端会退回祖先链再找一遍。
    if (child.pid) process.env.SEEACT_HOST_PID = String(child.pid);
    let err = '';
    child.stderr?.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => resolve({ ok: false, code: -2, spawnError: String(error?.message ?? error) }));
    child.on('exit', (code) => resolve({ ok: code === 0, code: code ?? -3, error: err.trim() || undefined }));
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
      child = spawn(found.exe, ['--show'], { stdio: ['ignore', 'ignore', 'pipe'] });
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
