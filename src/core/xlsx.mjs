/**
 * xlsx.mjs —— 自己写 / 自己读 .xlsx（0.50.0「生成文件」用）。
 *
 * 为什么自己写：
 *   ① 客户机上没有 Excel 很常见，「生成一份 Excel」不能要求先装 Office；Node 也没有内置 xlsx。
 *   ② 引第三方库（exceljs/sheetjs）会把这个产品的依赖树撑起来，而分发版是**单 exe 封条包**——
 *      多一个依赖就多一份「装不上 / 版本对不上」的风险。
 *   ③ xlsx 本质就是一个 zip 里几个固定 XML（`src\kb\zip.mjs` 已经有 zip 读写了），
 *      只写「单元格 + 表头加粗 + 列宽 + 冻结首行」这四样，两百多行写得完、可复现、能自测。
 *
 * 口径（别改坏）：
 *   · **数字给数字、文字给文字**：数字写 `<v>`，文字写 inlineStr（不建 sharedStrings —— 省一层索引，
 *     Excel/WPS/LibreOffice 都认）。绝不把「0012」这种前导零的编号转成数字。
 *   · **不写公式、不写日期序列**：日期由调用方给成「2026-11-16」这样的字符串，避免 1900/1904 基准之争。
 *   · **读**只做「拿回表格内容」：认 sharedStrings / inlineStr / str / 数字 / 布尔；不计算公式、不还原样式。
 *     读到不认识的部件就当空，不抛（读别人给的 xlsx 不能因为一个样式表就整份失败）。
 */
import { readZip, writeZip } from '../kb/zip.mjs';

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
/** 单个工作表上限（防模型一口气塞 100 万行把内存和盘撑爆）。 */
export const MAX_ROWS = 20_000;
export const MAX_COLS = 200;
export const MAX_CELL_CHARS = 32_000;

/** XML 文本转义 + 去掉 XML 1.0 不允许的控制字符（留着的话 Excel 打开就报「需要修复」）。 */
export function xmlEscape(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function xmlUnescape(value) {
  return String(value ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/** 0 起列号 → A / Z / AA / AB（xlsx 的列名）。 */
export function colName(index) {
  let n = Number(index) + 1;
  let out = '';
  while (n > 0) {
    const rest = (n - 1) % 26;
    out = String.fromCharCode(65 + rest) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** A / Z / AA → 0 起列号；认不出回 -1。 */
export function colIndex(name) {
  const text = String(name ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  if (!text) return -1;
  let n = 0;
  for (const ch of text) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** 工作表名：Excel 的硬限制（≤31 字、不许 \ / ? * [ ] :、不许首尾引号、不许重名）。 */
export function safeSheetName(raw, taken = []) {
  let name = String(raw ?? '').replace(/[\\/?*[\]:]/g, ' ').replace(/\s+/g, ' ').trim();
  name = name.replace(/^'+|'+$/g, '');
  if (!name) name = 'Sheet';
  if (name.length > 31) name = name.slice(0, 31);
  const used = new Set(taken.map((item) => String(item).toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  for (let i = 2; i < 1000; i += 1) {
    const tail = ` ${i}`;
    const cut = name.slice(0, 31 - tail.length) + tail;
    if (!used.has(cut.toLowerCase())) return cut;
  }
  return `Sheet${taken.length + 1}`;
}

/** 列宽按显示宽度估（汉字算 2 个字符宽），夹在 8–60 之间 —— 客户打开就能直接看，不用手动拉。 */
function displayWidth(text) {
  let width = 0;
  for (const ch of String(text ?? '')) width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return width;
}

function cellXml(value, rowIndex, columnIndex) {
  const ref = `${colName(columnIndex)}${rowIndex + 1}`;
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${ref}"><v>${value}</v></c>`;
  if (typeof value === 'boolean') return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
  const text = String(value).slice(0, MAX_CELL_CHARS);
  // 首行（rowIndex === 0）走 s="1" = 加粗；和 styles.xml 的 cellXfs 第 2 项对应。
  const style = rowIndex === 0 ? ' s="1"' : '';
  return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xmlEscape(text)}</t></is></c>`;
}

function sheetXml(rows, { freezeHeader = true } = {}) {
  const width = rows.reduce((max, row) => Math.max(max, Array.isArray(row) ? row.length : 0), 0);
  const cols = [];
  if (width) {
    const widths = new Array(width).fill(8);
    for (const row of rows.slice(0, 200)) {
      if (!Array.isArray(row)) continue;
      for (let i = 0; i < width; i += 1) {
        const cell = row[i];
        const text = typeof cell === 'number' ? String(cell) : String(cell ?? '');
        widths[i] = Math.max(widths[i], Math.min(60, displayWidth(text) * 1.15 + 2));
      }
    }
    for (let i = 0; i < width; i += 1) {
      cols.push(`<col min="${i + 1}" max="${i + 1}" width="${widths[i].toFixed(1)}" customWidth="1"/>`);
    }
  }
  const header = rows.length > 1 && freezeHeader
    ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    : '';
  const body = rows.map((row, rowIndex) => {
    const cells = (Array.isArray(row) ? row : [row]).map((cell, columnIndex) => cellXml(cell, rowIndex, columnIndex)).join('');
    return cells ? `<row r="${rowIndex + 1}">${cells}</row>` : '';
  }).join('');
  return `${XML_HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + header
    + (cols.length ? `<cols>${cols.join('')}</cols>` : '')
    + `<sheetData>${body}</sheetData>`
    + '</worksheet>';
}

const STYLES_XML = `${XML_HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
  + '<fonts count="2"><font><sz val="11"/><name val="等线"/><family val="2"/></font>'
  + '<font><b/><sz val="11"/><name val="等线"/><family val="2"/></font></fonts>'
  + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
  + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
  + '<cellStyles count="1"><cellStyle name="常规" xfId="0" builtinId="0"/></cellStyles>'
  + '</styleSheet>';

const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';

/**
 * 把表格打成 .xlsx 的字节。
 *
 * @param {Array<{name?:string, rows:Array<Array<any>>}>} sheets 至少一张；空表也允许（只有表头）
 * @returns {Buffer}
 */
export function buildXlsx(sheets) {
  const list = (Array.isArray(sheets) ? sheets : [])
    .map((sheet) => ({ name: sheet?.name, rows: Array.isArray(sheet?.rows) ? sheet.rows : [] }))
    .filter(Boolean);
  if (!list.length) throw new Error('没有要写进 Excel 的内容');
  if (list.length > 32) throw new Error(`一个文件最多 32 张表（给了 ${list.length} 张）`);

  const taken = [];
  const entries = [];
  const overrides = [];
  const rels = [];
  list.forEach((sheet, index) => {
    const name = safeSheetName(sheet.name || `Sheet${index + 1}`, taken);
    taken.push(name);
    if (sheet.rows.length > MAX_ROWS) throw new Error(`「${name}」有 ${sheet.rows.length} 行，超过上限 ${MAX_ROWS}`);
    const width = sheet.rows.reduce((max, row) => Math.max(max, Array.isArray(row) ? row.length : 1), 0);
    if (width > MAX_COLS) throw new Error(`「${name}」有 ${width} 列，超过上限 ${MAX_COLS}`);
    entries.push({ name: `xl/worksheets/sheet${index + 1}.xml`, data: sheetXml(sheet.rows) });
    overrides.push(`<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
    rels.push(`<Relationship Id="rId${index + 1}" Type="${REL_NS}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`);
  });

  const contentTypes = `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + overrides.join('')
    + '</Types>';

  const rootRels = `${XML_HEAD}<Relationships xmlns="${PKG_REL_NS}">`
    + `<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/>`
    + '</Relationships>';

  const sheetTags = taken.map((name, index) => `<sheet name="${xmlEscape(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('');
  const workbook = `${XML_HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL_NS}">`
    + `<sheets>${sheetTags}</sheets></workbook>`;

  const workbookRels = `${XML_HEAD}<Relationships xmlns="${PKG_REL_NS}">`
    + rels.join('')
    + `<Relationship Id="rId${taken.length + 1}" Type="${REL_NS}/styles" Target="styles.xml"/>`
    + '</Relationships>';

  return writeZip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
    { name: 'xl/styles.xml', data: STYLES_XML },
    ...entries,
  ]);
}

/** 取所有 `<t>` 里的字（sharedStrings 的一条、或 inlineStr 的一条）。 */
function textOf(xml) {
  let out = '';
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
  let match = re.exec(xml);
  while (match) {
    out += xmlUnescape(match[1]);
    match = re.exec(xml);
  }
  // 富文本里若没有 <t>（异常件），退回标签中间那点原文
  return out;
}

function parseSheetRows(xml, shared) {
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>|<row\b[^>]*\/>/g;
  let rowMatch = rowRe.exec(xml);
  while (rowMatch) {
    const inner = rowMatch[1] ?? '';
    const row = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch = cellRe.exec(inner);
    while (cellMatch) {
      const attrs = cellMatch[1] ?? '';
      const body = cellMatch[2] ?? '';
      const ref = (attrs.match(/\br="([A-Z]+)\d+"/) || [])[1];
      const type = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
      const index = ref ? colIndex(ref) : row.length;
      const raw = (body.match(/<v[^>]*>([\s\S]*?)<\/v>/) || [])[1];
      let value = null;
      if (type === 'inlineStr') value = textOf(body);
      else if (type === 's') value = shared[Number(raw)] ?? '';
      else if (type === 'b') value = raw === '1';
      else if (type === 'str') value = xmlUnescape(raw ?? '');
      else if (raw !== undefined) {
        const number = Number(raw);
        value = raw.trim() !== '' && Number.isFinite(number) ? number : xmlUnescape(raw);
      }
      if (index >= 0) row[index] = value === '' ? null : value;
      cellMatch = cellRe.exec(inner);
    }
    for (let i = 0; i < row.length; i += 1) if (row[i] === undefined) row[i] = null;
    rows.push(row);
    rowMatch = rowRe.exec(xml);
  }
  return rows;
}

/**
 * 读 .xlsx → `[{name, rows}]`。只为主调用（`file read` 验数、读别人的表）用：
 * 不计算公式、不还原样式、不认识就跳过，**绝不因为一个怪部件整份失败**。
 *
 * @param {Buffer} buffer
 * @returns {Array<{name:string, rows:Array<Array<any>>}>}
 */
export function readXlsx(buffer) {
  const entries = readZip(buffer);
  const text = (name) => (entries.has(name) ? entries.get(name).toString('utf8') : '');
  const shared = [];
  const sharedXml = text('xl/sharedStrings.xml');
  if (sharedXml) {
    const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let match = re.exec(sharedXml);
    while (match) {
      shared.push(textOf(match[1]));
      match = re.exec(sharedXml);
    }
  }

  const relTargets = new Map();
  const relsXml = text('xl/_rels/workbook.xml.rels');
  const relRe = /<Relationship\b([^>]*)\/?>/g;
  let relMatch = relRe.exec(relsXml);
  while (relMatch) {
    const attrs = relMatch[1] ?? '';
    const id = (attrs.match(/\bId="([^"]+)"/) || [])[1];
    const target = (attrs.match(/\bTarget="([^"]+)"/) || [])[1];
    if (id && target) relTargets.set(id, target.replace(/^\/?xl\//, '').replace(/^\.\//, ''));
    relMatch = relRe.exec(relsXml);
  }

  const workbook = text('xl/workbook.xml');
  const sheets = [];
  const sheetRe = /<sheet\b([^>]*?)\/?>/g;
  let sheetMatch = sheetRe.exec(workbook);
  while (sheetMatch) {
    const attrs = sheetMatch[1] ?? '';
    const name = xmlUnescape((attrs.match(/\bname="([^"]*)"/) || [])[1] ?? `Sheet${sheets.length + 1}`);
    const rid = (attrs.match(/\br:id="([^"]+)"/) || [])[1];
    const target = rid ? relTargets.get(rid) : undefined;
    const file = target ? `xl/${target}` : `xl/worksheets/sheet${sheets.length + 1}.xml`;
    if (entries.has(file)) sheets.push({ name, rows: parseSheetRows(text(file), shared) });
    sheetMatch = sheetRe.exec(workbook);
  }
  // 没有 workbook.xml（或关系表坏了）时退回按文件名顺序读，别整份失败
  if (!sheets.length) {
    for (const name of [...entries.keys()].filter((item) => /^xl\/worksheets\/sheet\d+\.xml$/.test(item)).sort()) {
      sheets.push({ name: name.replace(/^.*\//, '').replace(/\.xml$/, ''), rows: parseSheetRows(text(name), shared) });
    }
  }
  return sheets;
}

/**
 * 看一眼这是不是能解的 xlsx 字节（只有台架与 `file read` 的失败分流用得上）。
 */
export function isXlsxBuffer(buffer) {
  try {
    readZip(buffer);
    return true;
  } catch {
    return false;
  }
}
