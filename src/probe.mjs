/**
 * 桌面探针：只读、有界、永不抛 —— 给 `tools\doctor.mjs` 用。
 *
 * 为什么需要它：配置层看得见的东西（ffmpeg 在不在、技能装没装）解释不了最常见的那种坏法 ——
 * UIA 明明能枚举窗口，可某个会话里就是枚举不到（常见于长时间不注销的桌面、或别的自动化工具
 * 动过 UIA），表现是 `act` 报 `WINDOW_NOT_FOUND` 或 UIA 给空树，而窗口明明开着。
 * 唯一诚实的办法是**当场量一遍**：UIA 能数出几个顶层窗口、系统里有几个带主窗口的进程、
 * 主屏缩放多少（高 DPI 下绝对坐标会偏，这是金蝶点歪的另一半原因）。
 *
 * 边界（照抄别人的教训，也都是我们自己的口径）：
 * - **固定脚本，不拼接变量**（没有注入面），只读不写；
 * - **硬超时 6 s**，到点 kill，返回 `{error}`；
 * - **永不 reject / 永不抛**，量不到就说「没量到」，不拖累 doctor 其它段落；
 * - 脚本纯 ASCII：Windows 控制台代码页会毁掉中文，宁可只回数字。
 *
 * @module
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 一次探针的默认墙钟预算（毫秒）。 */
export const PROBE_TIMEOUT_MS = 6000;

/**
 * 固定探针脚本。每项独立 try：`-1` 表示「这里量不到」，不是测量值。
 * UIA 数的是 RootElement 的 Children（顶层窗口），与 act 看到的是同一棵树。
 */
const PROBE_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$uia = -1',
  'try { Add-Type -AssemblyName UIAutomationClient | Out-Null; $root = [System.Windows.Automation.AutomationElement]::RootElement; $uia = @($root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)).Count } catch { $uia = -1 }',
  '$win = -1',
  'try { $win = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 }).Count } catch { $win = -1 }',
  '$scale = -1',
  'try { Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public static class DshDpiProbe { [DllImport("user32.dll")] public static extern uint GetDpiForSystem(); } \' | Out-Null; $scale = [math]::Round([DshDpiProbe]::GetDpiForSystem() / 96.0, 3) } catch { $scale = -1 }',
  '$ffmpeg = if (Get-Command ffmpeg -ErrorAction SilentlyContinue) { 1 } else { 0 }',
  '$locked = -1',
  'try { $locked = if (Get-Process LogonUI -ErrorAction SilentlyContinue) { 1 } else { 0 } } catch { $locked = -1 }',
  "Write-Output ('{\"uia\":' + $uia + ',\"windows\":' + $win + ',\"scale\":' + $scale + ',\"ffmpegOnPath\":' + $ffmpeg + ',\"locked\":' + $locked + '}')",
].join('; ');

/** 一次探针最多保留的 stdout（真正的答案只有一行）。 */
const MAX_PROBE_OUTPUT = 16 * 1024;

/**
 * 从探针输出里取最后一个 JSON 对象。
 *
 * PowerShell 可能先吐警告或类型加载信息，所以**从尾部往前扫**是刻意的，不是偷懒。
 *
 * @param {string} text 原始 stdout
 * @returns {{uiaWindows: number|null, windowHandles: number|null, displayScale: number|null, ffmpegOnPath: boolean|null}|null}
 */
export function parseProbeOutput(text) {
  if (typeof text !== 'string' || text === '') return null;
  const lines = text.split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('{')) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== 'object') continue;
    const uia = Number(parsed.uia);
    const windows = Number(parsed.windows);
    const scale = Number(parsed.scale);
    if (!Number.isInteger(uia) || !Number.isInteger(windows) || !Number.isFinite(scale)) continue;
    return {
      uiaWindows: uia >= 0 ? uia : null,
      windowHandles: windows >= 0 ? windows : null,
      displayScale: scale > 0 ? scale : null,
      ffmpegOnPath: parsed.ffmpegOnPath === 1 ? true : parsed.ffmpegOnPath === 0 ? false : null,
      locked: parsed.locked === 1 ? true : parsed.locked === 0 ? false : null,
    };
  }
  return null;
}

/**
 * 把一次探针结果翻译成一行结论 + 若干条「这意味着什么」。纯函数，好测、不用桌面。
 *
 * @param {object|null} probe 测量值 / `{error}` / `{skipped}` / null
 * @returns {{line: string, notes: string[]}}
 */
export function describeProbe(probe) {
  if (probe === null || probe === undefined) return { line: '没量（不支持的宿主）', notes: [] };
  if (typeof probe.error === 'string') return { line: `没量到（${probe.error}）`, notes: [] };
  if (typeof probe.skipped === 'string') return { line: `没量（${probe.skipped}）`, notes: [] };

  const { uiaWindows: uia, windowHandles: handles, displayScale: scale, locked } = probe;
  const parts = [uia === null ? 'UIA 量不到' : `UIA 看到 ${uia} 个顶层窗口`];
  if (handles !== null && handles !== undefined) parts.push(`系统 ${handles} 个带主窗口的进程`);
  if (scale !== null && scale !== undefined) parts.push(`主屏缩放 ${Math.round(scale * 100)}%`);
  if (locked === true) parts.unshift('桌面已锁屏');

  const notes = [];
  if (locked === true) {
    notes.push(
      '桌面现在是**锁屏**状态（LogonUI 在跑）：截图只会拍到锁屏，前台激活会被系统拒绝，' +
        '所以此刻 `see` 拍到的是锁屏、`act` 的点击/输入打不进任何应用、GUI 台架（p0/fixes/p1）必然红 —— ' +
        '这**不是**插件或 ffmpeg 的问题，先解锁再跑。下面的 UIA/窗口数是在锁屏桌面上量的，不代表解锁后的正常状态。',
    );
  }
  if (locked !== true && typeof uia === 'number' && typeof handles === 'number' && handles >= 3 && uia <= 1) {
    notes.push(
      `UIA 只枚举到 ${uia} 个顶层窗口，而系统有 ${handles} 个带主窗口的进程 —— 这是**这个桌面会话的 UIA 坏了**，` +
        '不是窗口标题写错、也不是 ffmpeg 的问题。表现：`act` 报 `WINDOW_NOT_FOUND`、列表页 UIA 给空树、' +
        '`wait` 一直等不到。处理：注销 Windows 重登（或重启）通常能恢复；期间改用 `see` 通道（截图 + OCR 按字点）。',
    );
  }
  if (typeof scale === 'number' && scale >= 1.25) {
    notes.push(
      `主屏缩放 ${Math.round(scale * 100)}%：绝对像素坐标在这台机器上不可靠（同一个像素在 UIA 矩形与屏幕坐标之间会差一个比例）。` +
        `按 100% 算的 (1500,1100) 在这里会落在 ≈(${Math.round(1500 / scale)},${Math.round(1100 / scale)}) 附近；` +
        '所以只信 UIA 给的矩形，或先把窗口最大化再按截图比例换算，别凭记忆报坐标。',
    );
  }
  if (locked !== true && typeof uia === 'number' && uia >= 2 && handles >= 3) {
    notes.push('UIA 正常：`act` 能按控件名定位，`see`/`browser` 不受影响。');
  }
  return { line: parts.join(' · '), notes };
}

/**
 * 跑一次探针。永不 reject。
 *
 * @param {{timeoutMs?: number, spawn?: Function}} [options] 测试可注入 spawn
 * @returns {Promise<object>} 测量值 / `{error}` / `{skipped}`
 */
export function probeDesktop(options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : PROBE_TIMEOUT_MS;
  if (process.platform !== 'win32') return Promise.resolve({ skipped: '不是 Windows 宿主' });
  const launcher = typeof options.spawn === 'function' ? options.spawn : spawn;

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;
    let scriptDir = '';
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (scriptDir !== '') {
        try {
          rmSync(scriptDir, { recursive: true, force: true });
        } catch {
          /* 临时目录删不掉不影响体检结论 */
        }
      }
      resolve(value);
    };

    try {
      timer = setTimeout(() => {
        try {
          if (child !== null && typeof child.kill === 'function') child.kill();
        } catch {
          /* 结果已经定了 */
        }
        finish({ error: `超时 ${timeoutMs} ms` });
      }, timeoutMs);
      /**
       * 落成临时 `.ps1` 再 `-File`，不用 `-Command <整段脚本>`（0.20.2 改）。
       * 原因：SEA 单文件里 `-Command` 那条路会把 1 KB 带引号的脚本塞进命令行，实测**子进程不退出**
       * （等了 20 s 仍挂；同样的脚本从 node 跑，5 s 内回来）。而 `-File` 这条路在 exe 里是验证过的
       * —— UIA 后端 `vendor\scripts\windows-uia.ps1` 就一直这么起。脚本纯 ASCII，不用 BOM。
       */
      scriptDir = mkdtempSync(join(tmpdir(), 'seeact-probe-'));
      const scriptFile = join(scriptDir, 'probe.ps1');
      writeFileSync(scriptFile, `${PROBE_SCRIPT}\n`, 'utf8');
      child = launcher(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (error) {
      finish({ error: String(error?.message ?? error) });
      return;
    }

    let stdout = '';
    let stderr = '';
    try {
      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on?.('data', (chunk) => {
        if (stdout.length < MAX_PROBE_OUTPUT) stdout += chunk;
      });
      child.stderr?.on?.('data', (chunk) => {
        if (stderr.length < MAX_PROBE_OUTPUT) stderr += chunk;
      });
      child.on?.('error', (error) => {
        finish({ error: String(error?.message ?? error) });
      });
      child.on?.('close', (code) => {
        if (settled) return;
        const parsed = parseProbeOutput(stdout);
        if (parsed !== null) {
          finish(parsed);
          return;
        }
        const reason = stderr.trim().split(/\r?\n/u).pop() ?? '';
        finish({ error: reason === '' ? `powershell 退出码 ${code}` : `powershell 退出码 ${code}：${reason}` });
      });
    } catch (error) {
      finish({ error: String(error?.message ?? error) });
    }
  });
}
