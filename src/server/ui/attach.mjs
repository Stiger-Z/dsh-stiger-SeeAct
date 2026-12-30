/**
 * 消息附件读取与「打开本机文件」处理器（2026-12-28 从 `src\server\ui-server.mjs` 拆出，行为逐字不变）。
 * 只读附件目录里的图片；打开 / 定位只做系统默认程序与资源管理器，不改不删，可执行后缀一律拒。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, resolve, sep } from 'node:path';

import { isImagePath } from '../../agent/vision.mjs';
import { attachmentsDir } from '../attachments.mjs';
import { json, readJson } from './http.mjs';

/**
 * 消息里的附件（0.80.1）：`GET /api/attach/file?path=` 与 `POST /api/attach/open`。
 *
 * 为什么要有：发出去的截图以前在气泡里只是一行「🖼 image.png 756.0 KB」—— 看不见、也点不开。
 * 现在图片直接是缩略图、点开是大图；其它文件点一下交给系统默认程序打开（Excel / Word / PDF 各用各的）。
 *
 * 边界与 `/api/shot` 同一套（这是一个把本地文件读给页面、甚至交给系统执行的入口）：
 *   · 先 realpath（防 `..` 与符号链接 / junction 绕路），再要求落点确实在 `<状态目录>\附件\` 里；
 *   · 读的那条只认图片（png/jpg/webp/gif/bmp），`no-store` 不进缓存；
 *   · 两条都要 token（路由前面统一校验过）。
 */
function attachmentReal(res, file) {
  if (!file) {
    json(res, 400, { ok: false, error: '缺少 path（要附件的绝对路径）' });
    return null;
  }
  // 附件根目录可能经过 junction / 符号链接（状态目录被搬过）：比较前先归一，
  // 否则真路径与字面路径对不上，好好的附件会被当成越界。
  let root = attachmentsDir();
  try {
    root = realpathSync(root);
  } catch { /* 目录还没建：下面的 exists 检查会拦 */ }
  let real;
  try {
    real = realpathSync(resolve(file));
  } catch {
    json(res, 404, { ok: false, error: '附件不在了（可能已被清理）' });
    return null;
  }
  if (!real.startsWith(root + sep)) {
    json(res, 403, { ok: false, error: '只允许看这一条消息里的附件（附件目录）' });
    return null;
  }
  if (!existsSync(real)) {
    json(res, 404, { ok: false, error: '附件不在了（可能已被清理）' });
    return null;
  }
  return real;
}

export function handleAttachFile(req, res, url) {
  const real = attachmentReal(res, String(url.searchParams.get('path') || ''));
  if (!real) return;
  if (!isImagePath(real)) return json(res, 415, { ok: false, error: '只发图片（其它文件点一下用系统程序打开）' });
  const ext = real.toLowerCase().slice(real.lastIndexOf('.') + 1);
  const mime = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
  }[ext] || 'application/octet-stream';
  const data = readFileSync(real);
  res.writeHead(200, {
    'content-type': mime,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': data.length,
  });
  res.end(data);
}

/**
 * 打开 / 定位本机文件：附件（`/api/attach/open`）与对话正文里的本机路径（`/api/file/open|reveal`）共用一个处理器。
 *
 * 路径由模型给的那种要把关，别让「点一下看看」变成「跑一段代码」：
 *   · 只认绝对路径、必须真在盘上；`http(s)://` 一律拒（界面仍然没有「点一下就离开本页」那条路）；
 *   · 可执行的扩展名一律拒（.exe / .msi / .bat / .ps1 / .lnk …）—— 点了就等于运行一个模型写的程序；
 *   · 只做「打开」与「定位」，不改不删。附件那条只认附件目录里的文件（`attachmentReal`），只打开、不定位。
 *
 * `SEEACT_NO_OPEN=1` 只给台架用：走完同样的校验后不真起进程（不然每跑一次台架就弹一个记事本）。
 */
const NO_OPEN_EXT = new Set([
  '.exe', '.msi', '.msp', '.bat', '.cmd', '.com', '.scr', '.pif', '.ps1', '.psm1', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.hta', '.lnk', '.url', '.reg', '.msc', '.cpl', '.jar', '.dll',
  '.ocx', '.sys', '.apk',
]);

export async function handleLocalOpen(req, res, kind) {
  const body = await readJson(req, res, { ok: false, error: '请求不是合法 JSON' });
  if (body === undefined) return;
  let target;
  let isDir = false;
  if (kind === 'attach') {
    target = attachmentReal(res, String(body.path || ''));
    if (!target) return;
    try {
      if (!statSync(target).isFile()) return json(res, 400, { ok: false, error: '不是文件（目录不能这样打开）' });
    } catch {
      return json(res, 404, { ok: false, error: '附件不在了（可能已被清理）' });
    }
  } else {
    target = String(body.path || '').trim();
    if (!target) return json(res, 400, { ok: false, error: '没给路径' });
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
      return json(res, 400, { ok: false, error: '这是网址，不是本机文件（界面不代开网址）' });
    }
    if (!isAbsolute(target)) {
      return json(res, 400, { ok: false, error: '只认本机绝对路径（像 C:\\…\\报告.xlsx 这样）' });
    }
    let stat;
    try {
      stat = statSync(target);
    } catch {
      return json(res, 404, { ok: false, error: '这个文件不在了（被删 / 挪过位置？）' });
    }
    const ext = extname(target).toLowerCase();
    isDir = stat.isDirectory();
    if (!isDir && NO_OPEN_EXT.has(ext)) {
      return json(res, 400, { ok: false, error: `「${ext}」这类文件不代开：想运行请自己双击（怕在聊天里误点别人写的程序）` });
    }
    if (process.env.SEEACT_NO_OPEN === '1') return json(res, 200, { ok: true, dry: true, path: target });
  }
  try {
    if (kind === 'reveal') {
      // 和 core/files.mjs 的 `file open` 同一个动作：资源管理器选中它（经 explorer，不经 cmd —— 路径里的
      // 空格、中文、`&` 都不用转义）。
      const child = spawn('explorer.exe', [`/select,${target}`], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    } else if (isDir) {
      const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    } else {
      // 和「打开浏览器」同一条路：交给 shell 按扩展名找默认程序（不经 cmd，路径里的空格/中文不用转义）。
      spawn('rundll32', ['url.dll,FileProtocolHandler', target], { stdio: 'ignore', detached: true }).unref();
    }
    return json(res, 200, { ok: true, path: target });
  } catch (error) {
    return json(res, 500, { ok: false, error: `打不开：${String(error?.message ?? error)}` });
  }
}
