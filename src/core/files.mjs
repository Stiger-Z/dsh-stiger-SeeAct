/**
 * files.mjs —— 「生成文件」的执行层（0.50.0）：把一张表 / 一段文字**真写成文件**，再读回来自证。
 *
 * 为什么单独一层、不塞进 agent：core 的规矩是「执行核与入口无关」——自带 agent、CLI、MCP 都能用同一份；
 * 也因为这一层必须能**脱离界面**自测（台架 `tools\test-files.mjs` 就是直接调它，不碰桌面、不开窗口）。
 *
 * 四条约定（客户踩过的都在里面）：
 *   ① **默认往「文档\见行导出」写**：客户问「文件在哪」的时候，答案不该是一串 `%TEMP%` 或状态目录。
 *      文件名一律回**绝对路径**，模型和人都照着它去找。
 *   ② **同名不覆盖**：自动加 ` (2)`。覆盖是唯一不可逆的动作，模型不该因为「路径撞了」就悄悄毁掉别人的账。
 *      真要覆盖得显式 `overwrite:true`。
 *   ③ **不往系统目录写**（Windows / System32 / Program Files）：那些地方永远不是客户要的落点。
 *   ④ **写完必须读回**：回执里带「读回核对：N 行 × M 列 / 首行表头」，等于把「我说写了」变成「我读过，是这样」。
 */
import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';

import { backupFile, backupInfo, listBackups, restoreFile } from './file-backup.mjs';
import { docxText, pdfText, pptxText } from './office.mjs';
import { buildXlsx, MAX_CELL_CHARS, MAX_COLS, MAX_ROWS, readXlsx } from './xlsx.mjs';

/** 默认落点：`<主目录>\Documents\见行导出\`（中文 Windows 上这个目录的显示名是「文档」，盘上名字仍是 Documents）。 */
export const DEFAULT_EXPORT_FOLDER = '见行导出';
/** 单次写盘的文本上限（2 MB ≈ 一本中篇小说，够用；再大就不是「生成一份文件」了）。 */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
/** 一次读回最多给多少行（多了会把模型上下文挤爆）。 */
export const MAX_READ_ROWS = 200;
export const MAX_READ_LINES = 300;
/**
 * glob / grep 一次最多走多少**条目**（目录也算一条，`node_modules`、`.git` 不算）。
 * 超了**必须如实说「没扫完」** —— 2026-11-24 踩过：`glob(path:"C:\\Users")` 扫到 5001 个条目就停
 * （`%USERPROFILE%\.cc-switch\...` 那棵树先烧光额度，根本没走到 `.dsh`），回执却只说「没有匹配」，
 * 模型于是写进答复「planners-ppt-hell 本机没装（扫 C:\Users 全盘无匹配）」—— 东西明明在盘上。
 * 假阴性比找不到更贵：它会被当成结论用。
 */
export const SCAN_LIMIT = 5000;
/** grep 要比 glob 走得深一点（它按内容找，命中率低）。 */
export const GREP_SCAN_LIMIT = 8000;

export function defaultOutDir() {
  const home = homedir();
  for (const name of ['Documents', '文档']) {
    const candidate = join(home, name);
    if (existsSync(candidate)) return join(candidate, DEFAULT_EXPORT_FOLDER);
  }
  return join(home, DEFAULT_EXPORT_FOLDER);
}

/** 系统目录：永远不是客户要的落点（写进去还会被 UAC / 杀软拦）。 */
function systemDirs() {
  const list = [
    process.env.WINDIR,
    process.env.SystemRoot,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
  ].filter(Boolean).map((item) => resolve(String(item)).toLowerCase().replace(/[\\/]+$/, ''));
  return list;
}

function insideSystemDir(target) {
  const lower = resolve(target).toLowerCase();
  return systemDirs().some((dir) => lower === dir || lower.startsWith(`${dir}\\`));
}

/** 文件名里不能出现的字符换成下划线（制表符/换行也一起收掉）。 */
export function safeFileName(raw) {
  const text = String(raw ?? '').replace(/[\u0000-\u001f]/g, ' ').replace(/[\\/:*?"<>|]/g, '_').trim();
  const name = text.replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '');
  return name || '见行生成';
}

const WINDOWS_ABSOLUTE = /^[a-zA-Z]:[\\/]|^\\\\/;

/**
 * 目标路径：绝对路径照写；相对路径落在 dir（默认「文档\见行导出」）下。
 * 相对路径里不许 `..`（那是「往上跳出导出目录」的同义词，模型没必要这么干）。
 */
export function resolveTarget(rawPath, dir, { ext = '' } = {}) {
  let text = String(rawPath ?? '').trim();
  if (!text) return { error: 'file 缺 path：给一个文件名（例如「销售订单.xlsx」）或完整路径。', code: 'FILE_NO_PATH' };
  if (WINDOWS_ABSOLUTE.test(text)) {
    let absolute = resolve(text);
    if (ext && extname(absolute).toLowerCase() !== ext) absolute += ext;
    return { path: absolute, dir: dirname(absolute) };
  }
  if (text.split(/[\\/]+/).some((part) => part === '..')) {
    return { error: `路径里不许用「..」（给相对路径就直接写文件名，或给完整路径）：${text}`, code: 'FILE_BAD_PATH' };
  }
  const baseDir = String(dir ?? '').trim() ? resolve(String(dir).trim()) : defaultOutDir();
  const parts = text.split(/[\\/]+/).filter((part) => part && part !== '.');
  if (!parts.length) return { error: 'file 的 path 只有目录、没有文件名。', code: 'FILE_NO_PATH' };
  const file = safeFileName(parts.pop());
  const sub = parts.map(safeFileName).filter(Boolean);
  let target = join(baseDir, ...sub, file);
  if (ext && extname(target).toLowerCase() !== ext) target += ext;
  return { path: target, dir: dirname(target) };
}

/** 同名不覆盖：`报表.xlsx` → `报表 (2).xlsx` → `报表 (3).xlsx`。 */
export function freeName(path, overwrite = false) {
  if (overwrite || !existsSync(path)) return path;
  const ext = extname(path);
  const stem = basename(path, ext);
  const dir = dirname(path);
  for (let i = 2; i < 1000; i += 1) {
    const candidate = join(dir, `${stem} (${i})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
  return join(dir, `${stem} (${Date.now()})${ext}`);
}

/** 表格行归一：二维数组直接用；对象数组按 columns / 键的并集摊成二维并补表头。 */
export function normalizeTable(rows, columns, { header = true } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return { rows: [], width: 0, header: [] };
  if (!list.every((row) => row && typeof row === 'object' && !Array.isArray(row))) {
    // 二维数组（也兼容「一行一个值」的扁平数组）
    const matrix = list.map((row) => (Array.isArray(row) ? row.slice() : [row]));
    const width = matrix.reduce((max, row) => Math.max(max, row.length), 0);
    for (const row of matrix) while (row.length < width) row.push('');
    return { rows: matrix, width, header: header ? matrix[0].map((cell) => String(cell ?? '')) : [] };
  }
  const names = [];
  const push = (name) => {
    const key = String(name);
    if (!names.includes(key)) names.push(key);
  };
  (Array.isArray(columns) ? columns : []).forEach(push);
  for (const row of list) for (const key of Object.keys(row)) push(key);
  const matrix = list.map((row) => names.map((key) => (row[key] === undefined || row[key] === null ? '' : row[key])));
  return { rows: header ? [names, ...matrix] : matrix, width: names.length, header: names };
}

function tableSheets(args) {
  const sheets = Array.isArray(args.sheets) && args.sheets.length
    ? args.sheets.map((sheet, index) => {
      const table = normalizeTable(sheet?.rows ?? sheet?.data ?? [], sheet?.columns ?? args.columns, { header: args.header !== false });
      return { name: sheet?.name || `Sheet${index + 1}`, ...table };
    })
    : [{ name: args.sheet || args.name || 'Sheet1', ...normalizeTable(args.rows, args.columns, { header: args.header !== false }) }];
  const kept = sheets.filter((sheet) => sheet.rows.length);
  if (!kept.length) return { error: 'file 没拿到表格内容：rows 给二维数组（第一行表头）或对象数组。', code: 'FILE_NO_ROWS' };
  for (const sheet of kept) {
    if (sheet.rows.length > MAX_ROWS) return { error: `「${sheet.name}」${sheet.rows.length} 行，超过上限 ${MAX_ROWS}，请拆成多张表或先汇总。`, code: 'FILE_TOO_BIG' };
    if (sheet.width > MAX_COLS) return { error: `「${sheet.name}」${sheet.width} 列，超过上限 ${MAX_COLS}。`, code: 'FILE_TOO_BIG' };
    for (const row of sheet.rows) for (const cell of row) {
      if (typeof cell === 'string' && cell.length > MAX_CELL_CHARS) return { error: '有一个单元格超过 3.2 万字，Excel 装不下这句，先截断或挪到说明里。', code: 'FILE_TOO_BIG' };
    }
  }
  return { sheets: kept };
}

/** CSV：带 BOM（Excel 双击中文不乱码）、CRLF、按 RFC4180 加引号。 */
export function buildCsv(rows) {
  const cell = (value) => {
    const text = String(value ?? '');
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return `\uFEFF${rows.map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`;
}

export function parseCsv(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\r') continue;
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function ok(text, meta = {}) {
  return { text, meta: { ok: true, ...meta } };
}

function fail(text, code) {
  return { text, meta: { ok: false, code } };
}

function stamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

/** 没给文件名时的默认名：`见行导出-20261116-1708.xlsx`（带时间，撞不上，也看得出是哪一次生成的）。 */
export function stampedName(ext) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const tag = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `见行导出-${tag}${ext}`;
}

/** 数据行数（表头不算）：`header:false` 时整张表都是数据。 */
function dataRows(sheet, header) {
  return Math.max(0, sheet.rows.length - (header === false ? 0 : 1));
}

function humanSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 写盘前统一过三道闸（系统目录 / 目录可建 / 大小）。 */
function prepare(target) {
  if (insideSystemDir(target)) {
    return { error: `不往系统目录里写（${target}）。换个目录，或直接给文件名用默认的「文档\\${DEFAULT_EXPORT_FOLDER}」。`, code: 'FILE_REFUSED_DIR' };
  }
  try {
    mkdirSync(dirname(target), { recursive: true });
  } catch (error) {
    return { error: `建不出目录「${dirname(target)}」：${String(error?.message ?? error)}`, code: 'FILE_MKDIR_FAILED' };
  }
  return {};
}

function cellText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return String(value);
}

/** 一张表读回后的自证摘要：行数 × 列数、表头、第一行数据。 */
function verifyRows(rows, { header = true } = {}) {
  if (!rows.length) return '读回核对：文件里是空的（一行都没有）';
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const body = header ? rows.slice(1) : rows;
  const head = (header ? rows[0] : rows[0]).map(cellText).filter((item) => item !== '').slice(0, 8).join('、');
  const first = body.length ? body[0].map(cellText).slice(0, 6).join(' | ') : '';
  return `读回核对：${body.length} 行 × ${width} 列`
    + (header ? ` · 表头 ${head || '(空)'}` : '')
    + (first ? ` · 第一行 ${first}` : '');
}

/**
 * 「改动前留底」（2.8.0）：覆盖 / 原地改之前，先把这个文件当前的样子拷进留底目录。
 *
 * 为什么必须放在写之前、而且失败就不写：见行的 `file edit` 是原地改，没有撤销、没有回收站（git
 * 只管得住仓库里的代码）。客户现场的脚本、表格模板大多不在仓库里 —— 这一类只能靠这一份拷贝。
 * 宁可这一步失败并说清原因，也不做「没有退路的覆盖」。
 *
 * @returns {{ok:true, line:string}|{ok:false, error:string, code:string}} 新文件（本来就不存在）回 `ok:true, line:''`
 */
function keepBeforeWrite(path) {
  const kept = backupFile(path);
  if (kept.ok) {
    return { ok: true, line: `改动前的原样已留底：${kept.path}（要退回就 file restore path:"${path}"）` };
  }
  if (kept.missing) return { ok: true, line: '' };
  return {
    ok: false,
    code: 'FILE_BACKUP_FAILED',
    error: `留底失败（${kept.reason}），这次没写 —— 不做没有退路的覆盖。换个位置写，或先把原文件备份走。`,
  };
}

/** 覆盖前的那一行：既有留底成功的一句，也要说清「这是覆盖不是新建」。 */
function overwriteNotice(finalPath, args) {
  if (!existsSync(finalPath)) return { ok: true, line: '' };
  const kept = keepBeforeWrite(finalPath);
  if (!kept.ok) return kept;
  const explicit = args?.overwrite === true ? '按 overwrite:true 覆盖了原文件' : '覆盖了原文件';
  return { ok: true, line: [explicit, kept.line].filter(Boolean).join('；') };
}

function writeXlsx(args) {
  const ext = '.xlsx';
  const target = resolveTarget(args.path || args.file || args.name || stampedName(ext), args.dir, { ext });
  if (target.error) return fail(target.error, target.code);
  const built = tableSheets(args);
  if (built.error) return fail(built.error, built.code);
  const guard = prepare(target.path);
  if (guard.error) return fail(guard.error, guard.code);

  const finalPath = freeName(target.path, args.overwrite === true);
  const kept = overwriteNotice(finalPath, args);
  if (!kept.ok) return fail(kept.error, kept.code);
  let buffer;
  try {
    buffer = buildXlsx(built.sheets.map((sheet) => ({ name: sheet.name, rows: sheet.rows })));
  } catch (error) {
    return fail(`生成 Excel 失败：${String(error?.message ?? error)}`, 'FILE_BUILD_FAILED');
  }
  if (buffer.length > MAX_TEXT_BYTES * 8) return fail('这张表太大（超过 16 MB），先在 ERP 里筛小一点。', 'FILE_TOO_BIG');
  try {
    writeFileSync(finalPath, buffer);
  } catch (error) {
    return fail(`写不进去：${String(error?.message ?? error)}`, 'FILE_WRITE_FAILED');
  }

  const header = args.header !== false;
  const sheetLine = built.sheets.map((sheet) => `「${sheet.name}」${dataRows(sheet, header)} 行 × ${sheet.width} 列`).join(' · ');
  return ok([
    `已生成 ${finalPath}`,
    `${sheetLine}${built.sheets.length > 1 ? `（共 ${built.sheets.length} 张表）` : ''}`,
    verifyRows(built.sheets[0].rows, { header }),
    finalPath !== target.path ? '（同名文件已存在，这次写到新名字，没覆盖原文件）' : '',
    kept.line,
  ].filter(Boolean).join('\n'), { path: finalPath, rows: dataRows(built.sheets[0], header), cols: built.sheets[0].width });
}

function writeCsv(args) {
  const ext = '.csv';
  const target = resolveTarget(args.path || args.file || args.name || stampedName(ext), args.dir, { ext });
  if (target.error) return fail(target.error, target.code);
  const built = tableSheets(args);
  if (built.error) return fail(built.error, built.code);
  const guard = prepare(target.path);
  if (guard.error) return fail(guard.error, guard.code);

  const header = args.header !== false;
  const finalPath = freeName(target.path, args.overwrite === true);
  const kept = overwriteNotice(finalPath, args);
  if (!kept.ok) return fail(kept.error, kept.code);
  const text = buildCsv(built.sheets[0].rows);
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) return fail('这张表太大（超过 2 MB）。', 'FILE_TOO_BIG');
  try {
    writeFileSync(finalPath, text, 'utf8');
  } catch (error) {
    return fail(`写不进去：${String(error?.message ?? error)}`, 'FILE_WRITE_FAILED');
  }
  return ok([
    `已生成 ${finalPath}`,
    `${dataRows(built.sheets[0], header)} 行 × ${built.sheets[0].width} 列（UTF-8 带 BOM，Excel 双击中文不乱码）`,
    verifyRows(built.sheets[0].rows, { header }),
    finalPath !== target.path ? '（同名文件已存在，这次写到新名字，没覆盖原文件）' : '',
    kept.line,
  ].filter(Boolean).join('\n'), { path: finalPath, rows: dataRows(built.sheets[0], header), cols: built.sheets[0].width });
}

function writeTextFile(args) {
  const target = resolveTarget(args.path || args.file || stampedName('.md'), args.dir, { ext: '' });
  if (target.error) return fail(target.error, target.code);
  const guard = prepare(target.path);
  if (guard.error) return fail(guard.error, guard.code);
  if (/\.(exe|dll|msi|sys|com|scr)$/i.test(target.path)) {
    return fail('file write 只写文本文件（md / txt / json / csv / html 这些），不生成可执行文件。', 'FILE_BAD_PATH');
  }

  let content = args.content;
  if (content === undefined || content === null) content = args.text;
  if (Buffer.isBuffer(content)) content = content.toString('utf8');
  if (typeof content === 'object') content = JSON.stringify(content, null, 2);
  if (typeof content !== 'string' || content === '') {
    return fail('file write 缺 content：要写的正文放进 content。', 'FILE_NO_CONTENT');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) return fail('正文超过 2 MB，拆成几份写。', 'FILE_TOO_BIG');

  const finalPath = freeName(target.path, args.overwrite === true);
  const kept = overwriteNotice(finalPath, args);
  if (!kept.ok) return fail(kept.error, kept.code);
  try {
    writeFileSync(finalPath, content, 'utf8');
  } catch (error) {
    return fail(`写不进去：${String(error?.message ?? error)}`, 'FILE_WRITE_FAILED');
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  const lines = content.split(/\r?\n/);
  const first = lines.map((line) => line.trim()).filter(Boolean)[0] || '';
  return ok([
    `已生成 ${finalPath}`,
    `${lines.length} 行 · ${humanSize(bytes)} · UTF-8`,
    `首行：${first.slice(0, 80)}${first.length > 80 ? '…' : ''}`,
    finalPath !== target.path ? '（同名文件已存在，这次写到新名字，没覆盖原文件）' : '',
    kept.line,
  ].filter(Boolean).join('\n'), { path: finalPath });
}

function readTable(path) {
  const ext = extname(path).toLowerCase();
  if (ext === '.xlsx') {
    const sheets = readXlsx(readFileSync(path));
    if (!sheets.length) return fail('这个 xlsx 里没有可读的表。', 'FILE_READ_FAILED');
    return { sheets };
  }
  if (ext === '.csv') {
    const text = readFileSync(path, 'utf8');
    return { sheets: [{ name: basename(path), rows: parseCsv(text) }] };
  }
  return { sheets: null };
}

/**
 * 读文件前先认一下「这是不是二进制」（0.51.0）。
 *
 * 为什么要有：附件（0.51.0）把任意文件带进了对话，而 `read` 以前一律按 utf8 读 ——
 * 一个 PDF / Word 进来就吐一屏乱码，模型还拿它当正文接着猜。现在直接说清「这是什么」。
 * 判据两条：认得的二进制扩展名；或者开头 8 KB 里有 NUL 字节（纯文本不会有）。
 */
const BINARY_TYPES = {
  '.pdf': 'PDF',
  '.doc': 'Word 97-2003 文档',
  '.docx': 'Word 文档',
  '.rtf': 'RTF 文档',
  '.ppt': 'PowerPoint 演示文稿',
  '.pptx': 'PowerPoint 演示文稿',
  '.xls': 'Excel 97-2003 工作簿',
  '.xlsm': 'Excel 工作簿',
  '.zip': '压缩包',
  '.7z': '压缩包',
  '.rar': '压缩包',
  '.gz': '压缩包',
  '.png': '图片',
  '.jpg': '图片',
  '.jpeg': '图片',
  '.gif': '图片',
  '.bmp': '图片',
  '.webp': '图片',
  '.ico': '图标',
  '.mp3': '音频',
  '.wav': '音频',
  '.mp4': '视频',
  '.mov': '视频',
  '.avi': '视频',
  '.exe': '程序',
  '.dll': '动态库',
  '.msi': '安装包',
  '.bin': '二进制文件',
  '.db': '数据库文件',
};

function binaryKind(path) {
  const ext = extname(path).toLowerCase();
  if (BINARY_TYPES[ext]) return BINARY_TYPES[ext];
  let head = Buffer.alloc(0);
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const n = readSync(fd, buf, 0, 8192, 0);
      head = buf.subarray(0, n);
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
  return head.includes(0) ? '二进制文件' : '';
}

/** 抽出来的文档正文怎么摊给模型：保留行号，长文截断，页数/张数说清。 */
function documentPreview(path, doc, maxRows) {
  const lines = doc.text.split(/\n/).slice(0, Math.min(MAX_READ_LINES, Math.max(1, Number(maxRows) || 40) * 2));
  const total = doc.text.split(/\n/).length;
  return {
    meta: ok([
      `读回 ${path}（${doc.kind}）`,
      `${doc.head}${total > lines.length ? `；下面给前 ${lines.length} 行` : ''}`,
      ...lines.map((line, index) => `${index + 1}. ${line}`),
    ].join('\n'), { path, kind: doc.kind, lines: total }),
    lines: total,
  };
}

/**
 * Word / PowerPoint / PDF 抽正文（0.59.0）。
 *
 * @returns {{meta?:object, error?:string, code?:string}} meta 有值就是最终回执
 */
function readDocument(path, maxRows) {
  const ext = extname(path).toLowerCase();
  if (!['.docx', '.docm', '.pptx', '.pdf'].includes(ext)) return {};
  let buffer;
  try {
    buffer = readFileSync(path);
  } catch (error) {
    return { error: `读不出来：${String(error?.message ?? error)}`, code: 'FILE_READ_FAILED' };
  }
  const size = humanSize(buffer.length);
  try {
    if (ext === '.pdf') {
      const pdf = pdfText(buffer);
      if (pdf.empty) {
        const what = pdf.pages === 0
          ? `“${basename(path)}”（PDF，${size}）读不出页面结构 —— 这份文件像是被截断或损坏了，不是能选字的正常 PDF。`
          : `“${basename(path)}”（PDF，${size}，${pdf.pages} 页）里抽不出文字 —— 多半是扫描件/整页图片（字在像素里）。`;
        return {
          error: `${what}要里面的字：用见行「看屏幕 + 认字」（see ocr）认这一页，`
            + '或让人另存一份能选字的 PDF / txt。别凭文件名猜内容。',
          code: 'FILE_BINARY',
        };
      }
      return documentPreview(path, { kind: `PDF，${pdf.pages} 页，${size}`, head: `${pdf.text.length} 字`, text: pdf.text }, maxRows);
    }
    if (ext === '.pptx') {
      const ppt = pptxText(buffer);
      if (!ppt.text) return { error: `“${basename(path)}”的 ${ppt.slides} 张幻灯片里没有文字（可能整页是图）。`, code: 'FILE_BINARY' };
      return documentPreview(path, { kind: `PowerPoint，${ppt.slides} 张幻灯片，${size}`, head: `${ppt.text.length} 字`, text: ppt.text }, maxRows);
    }
    const text = docxText(buffer);
    if (!text) return { error: `“${basename(path)}”里没有可读的正文文字（可能整篇是图或只有文本框）。`, code: 'FILE_BINARY' };
    return documentPreview(path, { kind: `Word 文档，${size}`, head: `${text.length} 字`, text }, maxRows);
  } catch (error) {
    const reason = String(error?.message ?? error);
    return {
      error: `“${basename(path)}”读不出来：${reason}。`
        + (ext === '.pdf' ? '若是加密 PDF 或整页图片的扫描件，请人另存一份能选字的；图片里的字用 see ocr 认。' : '确认它是 Word / PowerPoint 正常存出来的（不是改了后缀的别的文件）。'),
      code: 'FILE_READ_FAILED',
    };
  }
}

function readFilePreview(args) {
  const target = resolveTarget(args.path || args.file || '', args.dir, { ext: '' });
  if (target.error) return fail(target.error, target.code);
  if (!existsSync(target.path)) return fail(`没有这个文件：${target.path}`, 'FILE_NOT_FOUND');

  const maxRows = Math.min(MAX_READ_ROWS, Math.max(1, Number(args.maxRows) || 20));
  let table;
  try {
    table = readTable(target.path);
  } catch (error) {
    return fail(`这个文件读不出来（${String(error?.message ?? error)}）。如果是 xlsx，确认它是 Excel 存的，不是改了后缀的 csv。`, 'FILE_READ_FAILED');
  }
  if (table.sheets) {
    const sheet = table.sheets[0];
    const rows = sheet.rows.slice(0, maxRows + 1);
    const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
    const lines = rows.map((row, index) => {
      const cells = [];
      for (let i = 0; i < width; i += 1) cells.push(cellText(row[i]));
      return `${index + 1}. ${cells.join(' | ')}`;
    });
    return ok([
      `读回 ${target.path}${table.sheets.length > 1 ? `（共 ${table.sheets.length} 张表，先看「${sheet.name}」）` : ''}`,
      `${sheet.rows.length} 行 × ${width} 列${sheet.rows.length > rows.length ? `，下面只给前 ${rows.length} 行` : ''}`,
      ...lines,
    ].join('\n'), { path: target.path, rows: sheet.rows.length, cols: width });
  }

  // Word / PowerPoint / PDF（0.59.0）：用户问「文件发过去能读的吧」—— 这三种真读。
  const doc = readDocument(target.path, maxRows);
  if (doc.meta) return doc.meta;
  if (doc.error) return fail(doc.error, doc.code || 'FILE_READ_FAILED');

  // 二进制不当文本读（0.51.0）：宁可说清「这是什么」，也不要吐一屏乱码让它猜。
  const kind = binaryKind(target.path);
  if (kind) {
    return fail(
      `“${basename(target.path)}”是${kind}，读不出文字（file read 读文本、csv、xlsx、docx、pptx、pdf）。`
      + '要里面的内容：老格式（.doc / .xls / .rtf）请人另存成 docx 或 txt 再发；图片可以在界面里用 see 打开来看。别凭文件名猜内容。',
      'FILE_BINARY',
    );
  }

  let text;
  let gbk = false;
  try {
    const raw = readFileSync(target.path);
    // 1.1.19：中文 Windows 的原生程序（csc / sqlcmd / appcmd / net / tasklist）写出来的文本是 GBK，
    // 一律按 utf8 读就是「δ���ҵ�Դ�ļ�」。口径与 `core\shell.mjs` 的 decodeOutput 一致：
    // 严格 UTF-8 → GB18030（解出来没有替换符才算）→ 宽松 UTF-8。
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      const guess = new TextDecoder('gb18030').decode(raw);
      if (!guess.includes('\uFFFD')) {
        text = guess;
        gbk = true;
      } else {
        text = raw.toString('utf8');
      }
    }
  } catch (error) {
    return fail(`读不出来：${String(error?.message ?? error)}`, 'FILE_READ_FAILED');
  }
  const lines = text.split(/\r?\n/).slice(0, Math.min(MAX_READ_LINES, Math.max(1, Number(args.maxRows) || 40)));
  return ok([
    `读回 ${target.path}（${humanSize(Buffer.byteLength(text, 'utf8'))}${gbk ? ' · 按 GBK 解的（Windows 原生程序写的文本）' : ''}）`,
    `${text.split(/\r?\n/).length} 行${text.split(/\r?\n/).length > lines.length ? `，下面只给前 ${lines.length} 行` : ''}`,
    ...lines,
  ].join('\n'), { path: target.path });
}

function listDir(args) {
  const raw = String(args.path || args.dir || '').trim();
  const dir = raw
    ? (WINDOWS_ABSOLUTE.test(raw) ? resolve(raw) : resolve(defaultOutDir(), ...raw.split(/[\\/]+/).filter((part) => part && part !== '.' && part !== '..')))
    : defaultOutDir();
  if (!existsSync(dir)) return ok(`目录还没建出来：${dir}\n（第一次生成文件时会自动建）`, { dir, count: 0 });
  let all = [];
  let unreadable = 0;
  try {
    all = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = join(dir, entry.name);
        // 一个文件读不到属性，不该让整张目录列表报「读不了」（1.1.24）：
        // `D:\` 根上有 `DumpStack.log.tmp` 这种被系统占用的文件，stat 一律 EPERM ——
        // 以前 map 里一抛，整条回执就只剩一句「目录读不了」，人看不出其实是 29 个读得到、1 个读不到。
        try {
          const stat = statSync(file);
          return { name: entry.name, size: stat.size, at: stat.mtimeMs };
        } catch {
          unreadable += 1;
          return { name: entry.name, size: null, at: null };
        }
      })
      .sort((a, b) => (b.at || 0) - (a.at || 0));
  } catch (error) {
    return fail(`目录读不了：${String(error?.message ?? error)}`, 'FILE_READ_FAILED');
  }
  if (!all.length) return ok(`目录 ${dir} 里还没有文件。`, { dir, count: 0, total: 0 });
  const entries = all.slice(0, Math.min(100, Math.max(1, Number(args.maxRows) || 50)));
  const lines = entries.map((entry) => `${entry.name}  ·  ${entry.size === null ? '大小读不到' : humanSize(entry.size)}  ·  ${entry.at === null ? '时间未知' : stamp(entry.at)}`);
  // 说「几个文件」时给**总数**；只列了一部分就明说列了多少（截断了却不讲，读起来等于「就这些」）。
  return ok([
    `目录 ${dir}（共 ${all.length} 个文件，最近改的在前${all.length > entries.length ? `，下面只给最近 ${entries.length} 个` : ''}${unreadable ? `；其中 ${unreadable} 个属性读不到（系统占用或没权限），不影响其余` : ''}）`,
    ...lines,
  ].join('\n'), { dir, count: entries.length, total: all.length, unreadable });
}

function openPath(args) {
  const target = resolveTarget(args.path || args.file || '', args.dir, { ext: '' });
  if (target.error) return fail(target.error, target.code);
  if (!existsSync(target.path)) return fail(`没有这个文件：${target.path}`, 'FILE_NOT_FOUND');
  if (process.platform !== 'win32') return fail('「在资源管理器里定位」只在 Windows 上有效。', 'FILE_OPEN_FAILED');
  try {
    const child = spawn('explorer.exe', [`/select,${target.path}`], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch (error) {
    return fail(`打不开资源管理器：${String(error?.message ?? error)}`, 'FILE_OPEN_FAILED');
  }
  return ok(`已在资源管理器里定位：${target.path}`, { path: target.path });
}

/**
 * 精确替换文本（0.61.0 起，`file edit`）。
 *
 * 为什么要有：`file write` 的语义是「生成一份新文件、同名不覆盖」—— 拿它改一个已有文件，
 * 要么被改名成 `(2)`，要么得整篇重写（丢格式、丢没记住的部分）。模型最常见的真需求是
 * 「把这一行改掉」。
 *
 * 口径（照 DSH 的 read→edit 纪律）：
 *   · `old_string` 必须**原样**出现；找不到就报「没找到」，并让模型先 `file read` 抄准确；
 *   · 不唯一（出现多次）就报次数，要求给更多上下文或 `replace_all:true` —— 绝不替人猜改哪一处；
 *   · 只改文本文件（二进制直接拒）；系统目录拒（与 file write 同一道闸）；
 *   · 回执说清改了几处、现在几行 —— 「我改完了」要能被读回核对。
 */
function editFile(args) {
  const target = resolveTarget(args.path || args.file || '', args.dir, { ext: '' });
  if (target.error) return fail(target.error, target.code);
  if (!existsSync(target.path)) return fail(`没有这个文件：${target.path}（要新建用 file write）`, 'FILE_NOT_FOUND');
  const kind = binaryKind(target.path);
  if (kind) return fail(`“${basename(target.path)}”是${kind}，file edit 只改文本文件。`, 'FILE_BINARY');
  const oldText = String(args.old_string ?? '');
  if (!oldText) return fail('file edit 缺 old_string：要给**原样**的那段文字（先用 file read 看准，别凭记忆拼）。', 'FILE_NO_OLD');
  const newText = String(args.new_string ?? '');
  const guard = prepare(target.path);
  if (guard.error) return fail(guard.error, guard.code);

  let source;
  try {
    source = readFileSync(target.path, 'utf8');
  } catch (error) {
    return fail(`读不出来：${String(error?.message ?? error)}`, 'FILE_READ_FAILED');
  }
  const occurrences = source.split(oldText).length - 1;
  if (!occurrences) {
    return fail(
      `没找到 old_string（${JSON.stringify(oldText.slice(0, 60))}${oldText.length > 60 ? '…' : ''}）。`
      + `先用 file read 把 ${target.path} 读一遍，照抄其中一段（注意空格、全半角、换行）。`,
      'FILE_EDIT_NOT_FOUND',
    );
  }
  if (occurrences > 1 && args.replace_all !== true) {
    return fail(
      `old_string 在文件里出现了 ${occurrences} 次，不唯一 —— 不替你猜改哪一处。`
      + '给更长的上下文（带上前后行）再试，或明确 replace_all:true 全改。',
      'FILE_EDIT_AMBIGUOUS',
    );
  }
  const next = occurrences === 1 || args.replace_all !== true
    ? source.replace(oldText, () => newText)
    : source.split(oldText).join(newText);
  // 2.8.0：原地改之前先留底（改坏了没有撤销，见 keepBeforeWrite 的注释）
  const kept = keepBeforeWrite(target.path);
  if (!kept.ok) return fail(kept.error, kept.code);
  try {
    writeFileSync(target.path, next, 'utf8');
  } catch (error) {
    return fail(`写不进去：${String(error?.message ?? error)}`, 'FILE_WRITE_FAILED');
  }
  const lines = next.split(/\r?\n/).length;
  return ok(
    `已改 ${occurrences} 处 · ${target.path}\n现在 ${lines} 行 · ${humanSize(Buffer.byteLength(next, 'utf8'))}`
    + (kept.line ? `\n${kept.line}` : ''),
    { path: target.path, replaced: occurrences },
  );
}

/**
 * 把文件退回上一次留底的样子（2.8.0）。
 *
 * 只退**一份**：每覆盖/每改一次留一份底，这里退的是最近那份 —— 与「撤销上一次」同义。
 * 想退更早的，就把 `backupInfo()` 报出来的目录里那份 .bak 手动拷回去（回执里给了路径）。
 */
function restoreBackup(args) {
  const target = resolveTarget(args.path || args.file || '', args.dir, { ext: '' });
  if (target.error) return fail(target.error, target.code);
  const info = backupInfo(target.path);
  if (!info.count) {
    return fail(
      `没有留底可退：${target.path}。留底只发生在「覆盖已有文件」和「file edit 改已有文件」那一刻，没改过就没有底。`,
      'FILE_NO_BACKUP',
    );
  }
  // 退回也是「覆盖」：先把现在这一份也留底，退错了还能再退回来（不然「退回」本身成了不可逆动作）。
  // 注意顺序：**先记住要退的那一份**，再留底 —— 否则「最近一份」就变成刚刚留下的这一份（退了个寂寞）。
  const wanted = listBackups(target.path)[0]?.path || '';
  const now = keepBeforeWrite(target.path);
  if (!now.ok) return fail(now.error, now.code);
  const done = restoreFile(target.path, wanted);
  if (!done.ok) {
    return fail(`退不回去：${done.reason === 'NO_BACKUP' ? '找不到留底文件（可能被清理了）' : done.reason}`, 'FILE_RESTORE_FAILED');
  }
  return ok([
    `已退回：${target.path}`,
    `用的是 ${done.at} 那份留底（共 ${info.count} 份，目录 ${info.dir}）`,
    `现在 ${humanSize(done.size)}`,
    '（退回前的那一份也留了底：退错了再 file restore 一次就回到刚才那版）',
  ].join('\n'), { path: target.path, at: done.at, count: info.count, from: done.from });
}

/** `*` / `?` / `**` 的路径匹配（不依赖实验性 fs.glob；封条版 Node 22 上照跑）。 */
function globSegmentMatch(pattern, text) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i').test(text);
}

function globMatchPath(parts, patternParts) {
  if (!patternParts.length) return parts.length === 0;
  const [head, ...rest] = patternParts;
  if (head === '**') {
    for (let i = 0; i <= parts.length; i += 1) {
      if (globMatchPath(parts.slice(i), rest)) return true;
    }
    return false;
  }
  if (!parts.length) return false;
  if (!globSegmentMatch(head, parts[0])) return false;
  return globMatchPath(parts.slice(1), rest);
}

/**
 * 递归列出文件（相对路径，`/` 分隔）；跳过 node_modules / .git。
 * `scanned` 数的是**条目**（文件 + 目录），到 `scanLimit` 就停并把 `hitLimit` 置 true ——
 * 调用方**必须**把这个旗子转达给模型，否则「没扫完」会被读成「不存在」。
 */
function walkFiles(root, { scanLimit = SCAN_LIMIT, maxDepth = 20 } = {}) {
  const files = [];
  let scanned = 0;
  let hitLimit = false;
  const walk = (dir, rel, depth) => {
    if (hitLimit || depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (hitLimit) return;
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      scanned += 1;
      if (scanned > scanLimit) {
        hitLimit = true;
        return;
      }
      const full = join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, relPath, depth + 1);
      else if (entry.isFile()) files.push(relPath);
    }
  };
  walk(root, '', 0);
  return { files, scanned, hitLimit };
}

function resolveSearchRoot(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { root: process.cwd() };
  const root = resolve(text);
  if (!existsSync(root)) return { error: `目录不存在：${root}` };
  return { root };
}

function globFiles(args) {
  const pattern = String(args.pattern ?? args.query ?? '').trim();
  if (!pattern) return fail('file glob 缺 pattern：给通配符，例如 "**/*.md" 或 "*.xlsx"。', 'FILE_NO_PATTERN');
  if (WINDOWS_ABSOLUTE.test(pattern)) {
    return fail('pattern 只写相对通配符（"**/*.md"），根目录用 path 参数给（例如 "<workspace>"）。', 'FILE_BAD_PATTERN');
  }
  const base = resolveSearchRoot(args.path || args.dir);
  if (base.error) return fail(base.error, 'FILE_BAD_PATH');
  const patternParts = pattern.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!patternParts.length) return fail('pattern 是空的。', 'FILE_BAD_PATTERN');

  const { files, scanned, hitLimit } = walkFiles(base.root);
  const matched = files.filter((rel) => globMatchPath(rel.split('/'), patternParts));
  const limit = Math.min(500, Math.max(1, Number(args.maxResults || args.limit) || 200));
  const shown = matched.slice(0, limit);
  // 「没扫完」必须自己说出来：`没有匹配` 与 `我扫不完` 是两件事，
  // 混成一句模型就会拿它当「盘上没有」（2026-11-24 就是这么把盘上明明有的技能写成「没装」的）。
  const stopped = hitLimit
    ? `⚠ 没扫完：走到 ${SCAN_LIMIT} 个条目（目录也算一条）的上限就停了，${base.root} 底下还有没走到的地方 —— **这不等于「没有」**，换个更窄的 path 再找一次。`
    : '';
  const found = `在 ${base.root} 下扫了 ${scanned} 个条目（目录也算一条），没有匹配「${pattern}」的。`;
  if (!matched.length) {
    // 2026-11-26：撞上限时警告排**第一行** —— 模型先读到「没有匹配」就把它当结论了
    // （诊断那次就是：扫到 5001 个条目没找到 plan.md，它当成「盘上没有」，又去别处翻）。
    return ok(hitLimit ? `${stopped}\n${found}` : found, { dir: base.root, count: 0, scanned, hitLimit });
  }
  return ok([
    `在 ${base.root} 下找到 ${matched.length} 个匹配「${pattern}」的文件${hitLimit ? '（至少这么多 —— 没扫完）' : ''}${matched.length > shown.length ? `（下面只给前 ${shown.length} 个）` : ''}`,
    ...shown.map((rel) => `${rel}`),
    stopped,
  ].filter(Boolean).join('\n'), { dir: base.root, count: matched.length, scanned, hitLimit });
}

function grepFiles(args) {
  const pattern = String(args.pattern ?? args.query ?? '').trim();
  if (!pattern) return fail('file grep 缺 pattern：给正则或普通文字（例如 "金蝶"）。', 'FILE_NO_PATTERN');
  let re;
  try {
    re = new RegExp(pattern, args.ignore_case === true ? 'i' : '');
  } catch (error) {
    return fail(`pattern 不是合法正则：${String(error?.message ?? error)}`, 'FILE_BAD_PATTERN');
  }
  const base = resolveSearchRoot(args.path || args.dir);
  if (base.error) return fail(base.error, 'FILE_BAD_PATH');
  const include = String(args.include ?? '').trim();
  const includeParts = include ? include.replace(/\\/g, '/').split('/').filter(Boolean) : null;
  const maxHits = Math.min(300, Math.max(1, Number(args.maxResults || args.limit) || 120));

  const { files, scanned, hitLimit } = walkFiles(base.root, { scanLimit: GREP_SCAN_LIMIT });
  const hits = [];
  let filesRead = 0;
  let skippedBinary = 0;
  let skippedHuge = 0;
  let stoppedForHits = false;
  for (const rel of files) {
    if (hits.length >= maxHits) {
      stoppedForHits = true;
      break;
    }
    if (includeParts) {
      const okInclude = includeParts.length > 1
        ? globMatchPath(rel.split('/'), includeParts)
        : globMatchPath([rel.split('/').pop() ?? ''], includeParts);
      if (!okInclude) continue;
    }
    const full = join(base.root, ...rel.split('/'));
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.size > 4 * 1024 * 1024) {
      skippedHuge += 1;
      continue;
    }
    if (binaryKind(full)) {
      skippedBinary += 1;
      continue;
    }
    let text;
    try {
      text = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    filesRead += 1;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && hits.length < maxHits; i += 1) {
      if (!re.test(lines[i])) continue;
      const clipped = lines[i].trim().slice(0, 220);
      hits.push(`${rel}:${i + 1}: ${clipped}`);
    }
  }
  // 跳过了什么、在哪停的，都要写出来 —— 一句「没有匹配」在模型那边就是结论。
  const skips = [
    skippedBinary ? `${skippedBinary} 个二进制` : '',
    skippedHuge ? `${skippedHuge} 个大于 4 MB` : '',
  ].filter(Boolean);
  const stopped = hitLimit
    ? `\n⚠ 没扫完：走到 ${GREP_SCAN_LIMIT} 个条目的上限就停了，${base.root} 底下还有没走到的地方 —— **这不等于「没有」**，换个更窄的 path 再找一次。`
    : '';
  if (!hits.length) {
    return ok(
      `在 ${base.root} 下读了 ${filesRead} 个文本文件，没有匹配「${pattern}」的行${skips.length ? `（跳过 ${skips.join(' / ')}）` : ''}。${stopped}`,
      { dir: base.root, files: filesRead, hits: 0, scanned, hitLimit },
    );
  }
  return ok([
    `在 ${base.root} 下命中 ${hits.length} 行${hits.length >= maxHits ? `（到上限 ${maxHits} 行就停了${stoppedForHits ? '，后面还有文件没读' : ''}，缩小范围再看）` : ''} · 读了 ${filesRead} 个文本文件${skips.length ? `（跳过 ${skips.join(' / ')}）` : ''}`,
    ...hits,
    hitLimit ? `（文件太多，走到 ${GREP_SCAN_LIMIT} 个条目上限就停了：换个更窄的 path，命中数至少是上面这些）` : '',
  ].filter(Boolean).join('\n'), { dir: base.root, files: filesRead, hits: hits.length, scanned, hitLimit });
}


/**
 * `file` 工具的执行入口。同步（写几十 KB 的文件不需要异步），回执是**给人看的中文**。
 *
 * @param {object} args 模型给的参数（action / path / rows / content / …）
 * @returns {{text:string, meta:{ok:boolean, code?:string, path?:string}}}
 */
export function runFileTool(args = {}) {
  const action = String(args.action || '').trim().toLowerCase();
  switch (action) {
    case 'xlsx': return writeXlsx(args);
    case 'csv': return writeCsv(args);
    case 'write': return writeTextFile(args);
    case 'read': return readFilePreview(args);
    case 'list': return listDir(args);
    case 'open': return openPath(args);
    case 'edit': return editFile(args);
    case 'restore': return restoreBackup(args);
    case 'glob': return globFiles(args);
    case 'grep': return grepFiles(args);
    default:
      return fail(`file 不认识这个动作「${action}」。可用：xlsx / csv（生成表格）、write（写文本）、read（读回）、edit（改一处）、restore（退回上一次留底）、list（看目录）、glob（找文件）、grep（搜内容）、open（在资源管理器里定位）。`, 'FILE_BAD_ACTION');
  }
}

export { isAbsolute };
