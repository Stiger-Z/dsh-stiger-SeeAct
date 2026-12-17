/**
 * 附件（0.51.0）—— 把文件「拿进对话」这一步。
 *
 * 为什么要有：客户原话「见行复制文件无法复制到对话框」，而 DSH 里 Ctrl+V 一个 Excel 进来就能干活。
 * 见行以前输入框只收字：拖进来没反应、Ctrl+V 粘文件没反应、也没有加文件的按钮。
 *
 * 三条入口，最后都落成**本机的一份副本**（`<状态目录>\附件\<日期>\<原名>`，同名不覆盖，往后编号）：
 *   · 拖进来 / 点 📎 选：页面拿到的是字节 → `saveBuffer`；
 *   · 在资源管理器里复制、到输入框 Ctrl+V：页面拿不到路径（Chromium 只给 File 对象、有时连字节都不给），
 *     所以由服务端读 **CF_HDROP**（`readClipboardFiles`，PowerShell STA + .NET Clipboard）→ `copyFromPathAsync`。
 *
 * 为什么复制而不是直接引用原路径：原文件可能被改名 / 挪走 / 删掉，历史里那条消息就点不开了；
 * 副本也让「模型读的是哪一份」只有一个答案。代价是占一份磁盘，所以单文件上限 50 MB。
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, promises as fsp, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

import { stateDir } from '../license/license.mjs';
import { isImagePath } from '../agent/vision.mjs';

/** 单文件上限：Excel/Word/PDF 这类够用；再大的（视频、数据库备份）不该走聊天这条路。 */
export const MAX_ATTACH_BYTES = 50 * 1024 * 1024;
/** 一条消息最多带几个：再多模型也读不过来，界面那一排也放不下。 */
export const MAX_ATTACH_FILES = 10;

export const ATTACH_TOO_LARGE = 'attachments too large';

/** 附件根目录：与 sessions / scenes 平级，客户打开数据目录就看得到。 */
export function attachmentsDir() {
  return join(stateDir(), '附件');
}

export const humanSize = (bytes) => {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
};

/**
 * 从任意输入里取一个「敢往磁盘上写」的文件名：只留最后一段、去掉 Windows 非法字符与首尾点、
 * 长度收到 120（保留扩展名）。空的 → 用「附件」兜底，不至于写不出文件。
 */
export function safeName(raw) {
  const flat = String(raw || '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f<>:"|?*]/g, '')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .trim();
  const cut = flat.length > 120 ? flat.slice(-120) : flat;
  return cut || '附件';
}

/** 同名往后编号（`报表.xlsx` → `报表 (2).xlsx`）—— 覆盖掉上一个附件，等于悄悄换文件。 */
export function uniquePath(dir, name) {
  mkdirSync(dir, { recursive: true });
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = join(dir, name);
  let n = 2;
  while (existsSync(candidate)) {
    if (n > 200) throw new Error('同名附件太多了，先清一清「附件」目录');
    candidate = join(dir, `${stem} (${n})${ext}`);
    n += 1;
  }
  return candidate;
}

/** 当天的子目录（`附件\20261117\`）：一眼看得出是哪天塞进来的，不会堆成一层几千个文件。 */
function todayDir() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return join(attachmentsDir(), `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`);
}

const meta = (name, path, size) => ({ name, path, size });

/** 页面直传的字节（拖进来 / 📎 选文件）→ 副本。`rawName` 来自 `?name=`，只取文件名那一段。 */
export function saveBuffer(buf, rawName) {
  const name = safeName(rawName);
  const size = buf?.length ?? 0;
  if (!size) throw Object.assign(new Error('这个文件是空的'), { code: 'FILE_EMPTY' });
  if (size > MAX_ATTACH_BYTES) {
    throw Object.assign(new Error(`文件太大（${humanSize(size)}），单个文件上限 ${humanSize(MAX_ATTACH_BYTES)}`), {
      code: ATTACH_TOO_LARGE,
    });
  }
  const path = uniquePath(todayDir(), name);
  writeFileSync(path, buf);
  return meta(name, path, size);
}

/**
 * 本机已存在的文件 → 副本（剪贴板里的路径、或 `/api/attach/paths` 指定的路径）。
 *
 * 只收**绝对路径 + 真的存在 + 是文件**：相对路径 / 目录 / 盘符不写全的一律拒，免得「复制了一份不知道是什么」。
 */
export function copyFromPath(rawPath) {
  const input = String(rawPath || '').trim();
  if (!input) throw new Error('缺文件路径');
  if (!/^[a-zA-Z]:[\\/]/.test(input) && !/^\\\\[^\\]/.test(input)) {
    throw new Error(`不是绝对路径：${input}`);
  }
  if (!existsSync(input)) throw new Error(`这个文件不在了：${input}`);
  let stat;
  try {
    stat = statSync(input);
  } catch (error) {
    throw new Error(`读不了这个文件：${input}（${String(error?.message ?? error)}）`);
  }
  if (!stat.isFile()) throw new Error(`这不是文件（是文件夹？）：${input}`);
  if (stat.size > MAX_ATTACH_BYTES) {
    throw Object.assign(new Error(`文件太大（${humanSize(stat.size)}），单个文件上限 ${humanSize(MAX_ATTACH_BYTES)}`), {
      code: ATTACH_TOO_LARGE,
    });
  }
  const name = safeName(basename(input));
  const path = uniquePath(todayDir(), name);
  copyFileSync(input, path);
  return { ...meta(name, path, stat.size), from: input };
}

/**
 * 一个 promise 最多等 `timeoutMs` —— 断开的网络盘上 `stat` / `copyFile` 会卡在 SMB 超时（分钟级），
 * 不能让剪贴板里的一条旧路径把整条请求拖住。超时后那个底层调用自己会结束，这里只是不再等它。
 */
export function raceTimeout(promise, timeoutMs, label = 'timeout') {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(label), { code: 'ATTACH_TIMEOUT' })), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 把 Windows 的原始错误翻成人话（0.84.3）：`UNKNOWN: unknown error, stat '\\10.255.255.1\share\x.txt'`
 * 直接摆给客户等于没说；而且同一台机器上「第一次卡到超时、第二次秒回 UNKNOWN」（SMB 连接被系统记下了），
 * 一句话得把两种都盖住，别让同一个毛病长出两张脸。
 */
const NETWORK_ERROR_CODES = new Set(['UNKNOWN', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET']);
function whyFailed(error) {
  const code = String(error?.code ?? '');
  if (NETWORK_ERROR_CODES.has(code)) return '连不上，网络路径 / 盘符可能已断开';
  if (code === 'EACCES' || code === 'EPERM') return '没有权限读这个文件';
  if (code === 'EBUSY') return '这个文件正被别的程序占着';
  if (code === 'ENAMETOOLONG') return '路径太长';
  return String(error?.message ?? error);
}

/**
 * `copyFromPath` 的异步版，剪贴板那条路用它（0.84.3）。
 *
 * 为什么另写一份：同步的 `statSync` / `copyFileSync` 在连不上的路径上会把**整个服务进程**冻住
 * （事件循环都不转，界面所有请求一起卡）；而且一条坏路径不该让整批剪贴板文件失败 —— 按条限时
 * （查路径 4 秒、复制 30 秒，复制 50 MB 的慢盘不能按查路径的额度算），坏的那条给出
 * 「4 秒没回应，盘符 / 网络路径可能已断开」，好的照常进来。
 */
export async function copyFromPathAsync(rawPath, { timeoutMs = 4000, copyTimeoutMs = 30000 } = {}) {
  const input = String(rawPath || '').trim();
  if (!input) throw new Error('缺文件路径');
  if (!/^[a-zA-Z]:[\\/]/.test(input) && !/^\\\\[^\\]/.test(input)) {
    throw new Error(`不是绝对路径：${input}`);
  }
  const secs = Math.max(1, Math.round(timeoutMs / 1000));
  const timedOut = () =>
    Object.assign(new Error(`读不了这个文件：${input}（${secs} 秒没回应，盘符 / 网络路径可能已断开）`), {
      code: 'ATTACH_TIMEOUT',
    });
  let stat;
  try {
    stat = await raceTimeout(fsp.stat(input), timeoutMs);
  } catch (error) {
    if (error?.code === 'ATTACH_TIMEOUT') throw timedOut();
    if (error?.code === 'ENOENT') throw new Error(`这个文件不在了：${input}`);
    throw new Error(`读不了这个文件：${input}（${whyFailed(error)}）`);
  }
  if (!stat.isFile()) throw new Error(`这不是文件（是文件夹？）：${input}`);
  if (stat.size > MAX_ATTACH_BYTES) {
    throw Object.assign(new Error(`文件太大（${humanSize(stat.size)}），单个文件上限 ${humanSize(MAX_ATTACH_BYTES)}`), {
      code: ATTACH_TOO_LARGE,
    });
  }
  const name = safeName(basename(input));
  const path = uniquePath(todayDir(), name);
  try {
    // 复制单独给一个宽一点的额度：50 MB 从慢盘 / 网络上拷本来就可能要几十秒
    await raceTimeout(fsp.copyFile(input, path), Math.max(copyTimeoutMs, timeoutMs));
  } catch (error) {
    // 复制到一半超时：留半截文件比没有更糟（下次同名会编到 (2)），删掉它
    try { await fsp.unlink(path); } catch { /* 本来就没写出来 */ }
    if (error?.code === 'ATTACH_TIMEOUT') throw timedOut();
    throw new Error(`复制不了这个文件：${input}（${whyFailed(error)}）`);
  }
  return { ...meta(name, path, stat.size), from: input };
}

/** 页面发来的一串路径（或 `{path}`）：逐个校验，坏的那条直接点名，别静默少一个。 */
export function importPaths(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  if (!list.length) throw new Error('没给文件路径');
  if (list.length > MAX_ATTACH_FILES) throw new Error(`一次最多 ${MAX_ATTACH_FILES} 个文件`);
  return list.map((item) => copyFromPath(typeof item === 'string' ? item : item?.path));
}

/**
 * `/api/chat` 收到的那串附件：**只校验、不再复制**。
 *
 * 界面发来的是「已经落进附件目录」的路径（`/api/attach*` 的返回值），再复制一遍会变成
 * 「一个附件两份副本、历史里那条指向的是第二份」。名字以路径为准（防止界面给的名字和内容对不上）。
 */
export function acceptAttachments(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  if (list.length > MAX_ATTACH_FILES) throw new Error(`一条消息最多带 ${MAX_ATTACH_FILES} 个文件`);
  return list.map((item) => {
    const path = String(typeof item === 'string' ? item : item?.path || '').trim();
    if (!path) throw new Error('附件缺路径');
    if (!existsSync(path)) throw new Error(`附件不在了：${path}`);
    let stat;
    try {
      stat = statSync(path);
    } catch (error) {
      throw new Error(`附件读不了：${path}（${String(error?.message ?? error)}）`);
    }
    if (!stat.isFile()) throw new Error(`附件不是文件：${path}`);
    if (stat.size > MAX_ATTACH_BYTES) {
      throw Object.assign(new Error(`附件太大（${humanSize(stat.size)}），单个文件上限 ${humanSize(MAX_ATTACH_BYTES)}`), {
        code: ATTACH_TOO_LARGE,
      });
    }
    return meta(safeName(basename(path)), path, stat.size);
  });
}

/* ------------------------------------------------------------------ */
/* 剪贴板：资源管理器「复制文件」→ Ctrl+V                                 */
/* ------------------------------------------------------------------ */

/**
 * 读剪贴板里的**文件列表**（CF_HDROP）。
 *
 * 为什么走 PowerShell：Node 没有读剪贴板的内置能力；`Get-Clipboard -Format FileDropList` 只有
 * PowerShell 7 有，而客户机上的 `powershell.exe` 是 5.1 —— 所以用 5.1 也认的 .NET
 * `[System.Windows.Forms.Clipboard]::GetFileDropList()`（必须 `-STA`，剪贴板是 COM）。
 * 脚本是常量、不拼任何用户输入；只读，不写剪贴板。
 *
 * 0.84.3：**这里只报路径，一个磁盘调用都不做**。0.51.0 那版顺手 `Test-Path` + `Get-Item` 拿名字和大小，
 * 剪贴板里只要还留着一条连不上的路径（拔掉的 NAS、断开的映射盘、早就没了的 UNC），这两个调用就卡在
 * SMB 超时上，把 8 秒配额整个吃光 —— 界面弹「读剪贴板超过 8 秒没回（可能被别的程序占着）」，
 * 客户看到的是「复制文件贴不进来」，真凶却是剪贴板里**上一条**旧路径。实测 `\\10.255.255.1\share\x.txt`
 * 复现：8 035 ms 超时。现在路径原样交给 Node，按条限时（`copyFromPathAsync`）再校验 / 复制。
 */
export const PS_CLIPBOARD = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  '$list = [System.Windows.Forms.Clipboard]::GetFileDropList()',
  '$out = @()',
  'foreach ($f in $list) {',
  '  if ([string]::IsNullOrWhiteSpace($f)) { continue }',
  '  $out += [pscustomobject]@{ path = [string]$f }',
  '}',
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  'ConvertTo-Json -InputObject @($out) -Compress',
].join('\n');

const psPath = () => {
  const guess = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(guess) ? guess : 'powershell.exe';
};

/** 纯函数：把 PowerShell 那行 JSON 变成数组。空串 / `[]` / 单个对象都认。 */
export function parseClipboardJson(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!raw) return [];
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('剪贴板里读出来的不是 JSON');
  }
  const rows = Array.isArray(data) ? data : data ? [data] : [];
  return rows
    .map((row) => ({
      path: String(row?.path || '').trim(),
      name: String(row?.name || '').trim(),
      size: Number(row?.size) || 0,
    }))
    .filter((row) => row.path);
}

/** 读剪贴板文件列表（异步、带超时）。读不到时返回 `{ok:false, error}`，由调用方翻成人话。 */
export function readClipboardFiles({ timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(psPath(), ['-NoProfile', '-NonInteractive', '-STA', '-Command', PS_CLIPBOARD], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ ok: false, error: `起不了 PowerShell（${String(error?.message ?? error)}）` });
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* */ }
      finish({ ok: false, error: '读剪贴板超过 8 秒没回：剪贴板被别的程序占着，或这台机器起 PowerShell 太慢' });
    }, timeoutMs);
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => finish({ ok: false, error: String(error?.message ?? error) }));
    child.on('close', () => {
      const stdout = Buffer.concat(out).toString('utf8');
      let files;
      try {
        files = parseClipboardJson(stdout);
      } catch (error) {
        finish({ ok: false, error: String(error?.message ?? error) });
        return;
      }
      if (!files.length) {
        const hint = Buffer.concat(err).toString('utf8').trim().split(/\r?\n/).pop() || '';
        finish({ ok: true, files: [], hint });
        return;
      }
      finish({ ok: true, files });
    });
  });
}

/**
 * 读剪贴板里的**文字**（0.85.4，右键菜单「粘贴」用）。
 *
 * 为什么不让页面直接 `navigator.clipboard.readText()`：壳子（WebView2）没接权限请求，
 * 读剪贴板会被拒；页面那头一旦被拒，右键「粘贴」就什么也做不了。服务端在同一个用户会话里，
 * 用 PowerShell 5.1 的 WinForms Clipboard 读，和读文件列表走同一条路（同样 `-STA`）。
 *
 * 一次把「有没有文字 / 有没有文件」都问回来：剪贴板里是文件时，页面接着走
 * `/api/attach/clipboard`，不用再起一次 PowerShell。只读，不写剪贴板。
 */
export const PS_CLIPBOARD_TEXT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  '$text = ""',
  'if ([System.Windows.Forms.Clipboard]::ContainsText()) { $text = [string][System.Windows.Forms.Clipboard]::GetText() }',
  '$hasFiles = [bool][System.Windows.Forms.Clipboard]::ContainsFileDropList()',
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  'ConvertTo-Json -InputObject @{ text = $text; hasFiles = $hasFiles } -Compress',
].join('\n');

/** 纯函数：把 PowerShell 那行 JSON 变成 `{text, hasFiles}`。空串按「两样都没有」算。 */
export function parseClipboardTextJson(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!raw) return { text: '', hasFiles: false };
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('剪贴板里读出来的不是 JSON');
  }
  return {
    text: String(data?.text ?? ''),
    hasFiles: Boolean(data?.hasFiles),
  };
}

/** 读剪贴板文字（异步、带超时）。读不到时返回 `{ok:false, error}`，由页面翻成人话。 */
export function readClipboardText({ timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(psPath(), ['-NoProfile', '-NonInteractive', '-STA', '-Command', PS_CLIPBOARD_TEXT], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ ok: false, error: `起不了 PowerShell（${String(error?.message ?? error)}）` });
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* */ }
      finish({ ok: false, error: '读剪贴板超过 8 秒没回：剪贴板被别的程序占着，或这台机器起 PowerShell 太慢' });
    }, timeoutMs);
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => finish({ ok: false, error: String(error?.message ?? error) }));
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      let got;
      try {
        got = parseClipboardTextJson(stdout);
      } catch (error) {
        finish({ ok: false, error: String(error?.message ?? error) });
        return;
      }
      if (code !== 0) {
        const hint = Buffer.concat(err).toString('utf8').trim().split(/\r?\n/).pop() || '';
        finish({ ok: false, error: hint || `PowerShell 退出码 ${code}` });
        return;
      }
      finish({ ok: true, text: got.text, hasFiles: got.hasFiles });
    });
  });
}

/**
 * 剪贴板 → 副本。`/api/attach/clipboard` 就调它。
 * 读不到文件时给能照着做的一句话（人这时通常刚在资源管理器里按了 Ctrl+C，得说清为什么没进来）。
 */
export async function attachmentsFromClipboard() {
  const read = await readClipboardFiles();
  if (!read.ok) {
    // 0.84.3：原来这里是「读不到剪贴板里的文件（…（…））」—— 括号套括号，客户看不懂。
    // 现在原因用破折号接出来，整句是「没能读到剪贴板里的文件 —— 原因。用 📎 选文件，或把文件拖进输入框。」
    return { ok: false, error: `没能读到剪贴板里的文件 —— ${read.error}。用 📎 选文件，或把文件拖进输入框。` };
  }
  if (!read.files.length) {
    return { ok: false, error: '剪贴板里没有文件 —— 先在资源管理器里复制一个文件，再按 Ctrl+V。' };
  }
  const taken = read.files.slice(0, MAX_ATTACH_FILES);
  const skipped = read.files.length - taken.length;
  const files = [];
  const rejected = [];
  for (const row of taken) {
    const label = row.name || row.path;
    try {
      files.push(await copyFromPathAsync(row.path));
    } catch (error) {
      rejected.push({ name: label, error: String(error?.message ?? error) });
    }
  }
  if (!files.length) {
    // 一个都没拿进来时**别只回底层原因**（2026-11-23 实测：剪贴板里放着一个 83 MB 的安装包，
    // 回执只有「文件太大（83.0 MB），单个文件上限 50.0 MB」—— 人看不出这是「剪贴板」那条路的事）。
    const why = rejected[0]?.error || '拿不进来';
    const who = rejected[0]?.name ? `${rejected[0].name}：` : '';
    return { ok: false, error: `剪贴板里的文件拿不进来 —— ${who}${why}`, rejected };
  }
  return { ok: true, files, rejected, skipped };
}

/* ------------------------------------------------------------------ */
/* 给模型的那段话                                                       */
/* ------------------------------------------------------------------ */

/**
 * 附件块。放在用户原话**后面**：模型先看人要什么，再看能给什么。
 * 明确写「副本」与绝对路径，并要求读不出来就说 —— 免得它凭文件名猜内容。
 */
export function attachmentBrief(files) {
  const list = Array.isArray(files) ? files.filter((file) => file?.path) : [];
  if (!list.length) return '';
  // 0.56.0：图片是「已经给你看了」的东西，别让模型再去 file read 一遍（那条路对二进制是硬拒绝）。
  const isPic = (file) => isImagePath(file.path || file.name);
  const lines = list.map(
    (file) => `- ${file.path}（${humanSize(file.size)}${isPic(file) ? '，图片：已作为图片一起发给你，直接看' : ''}）`,
  );
  const anyPic = list.some(isPic);
  return [
    `（用户随这条消息发来了 ${list.length} 个文件，已经复制到本机：`,
    ...lines,
    `用 file read 读它们（xlsx / csv 按表读；docx / pptx / pdf 直接抽正文）${anyPic ? '；图片不用 file read，已经在消息里了' : ''}；读不出来就直说原因，不要猜内容。）`,
  ].join('\n');
}

/** 会话里只记这四样（`from` 是原文件路径，回放时给人看「从哪来的」，不参与模型输入）。 */
export const publicAttachment = (file) => ({
  name: file.name,
  path: file.path,
  size: file.size,
  ...(file.from ? { from: file.from } : {}),
});
