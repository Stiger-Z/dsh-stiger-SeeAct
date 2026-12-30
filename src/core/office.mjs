/**
 * 从 Office / PDF 里把文字抽出来（0.59.0）。
 *
 * 由来：2026-11-17 用户问「**文件发过去能读的吧。**」—— 实测（真端点、真模型）结果是
 * `txt` / `csv` / `xlsx` 读得出，`docx` 与 `pdf` 一律回「读不出文字，请另存成 txt」，
 * 因为 `file read` 只认那三种。可人真正发过来要读的，多半正是 Word 和 PDF。
 * 这一版自己解，不引 npm 依赖（SEA 里也能跑）：
 *
 * - `.docx` / `.pptx` 本来就是 zip + XML：用仓库里已有的 `readZip` 解开，取正文文字。
 * - `.pdf` 自己扫对象与内容流：`FlateDecode` 解压 → 取 `/Contents` →
 *   按 `Tj` / `TJ` / `Td` / `T*` 这些操作符还原成行；字到字的映射走字体自己的
 *   `/ToUnicode` CMap（中文 PDF 基本靠它），没有 CMap 的退回 WinAnsi/单字节。
 * - **扫描版 PDF**（整页就是图）字面层没有字，抽出来是空 —— 这种情况如实说，
 *   并指向 `see ocr` 认字，不装懂、不猜内容。
 *
 * 边界（明说）：不做排版还原（表格只是按制表符/换行摊开）、不取批注与页眉页脚、
 * `.doc` / `.xls`（97-2003 老二进制格式）与 `.rtf` 仍读不出（那要给老格式写解析器）。
 */
import { inflateRawSync, inflateSync } from 'node:zlib';

import { readZip } from '../kb/zip.mjs';
import { xmlUnescape } from './xlsx.mjs';

/** 抽出来的正文最多留这么多字（再多对模型也没用，反而挤掉上下文）。 */
export const MAX_DOC_CHARS = 60_000;

/**
 * PDF 里为了两端对齐，常在两个汉字之间塞负的 TJ 位移 —— 摊出来就是「这 些 活」。
 * 中文本来不靠空格分词，所以把「汉字 / 汉字」「汉字 / 中文标点」之间的空格收掉；
 * 英文词之间的空格是真空格（字面里就有），不动。
 */
function despaceCjk(text) {
  return String(text ?? '')
    .replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, '$1$2')
    .replace(/([\u4e00-\u9fa5])\s+([\u3001\u3002\uff0c\uff1a\uff1b\uff01\uff1f\uff08\uff09\u300a\u300b])/g, '$1$2')
    .replace(/([\u3001\u3002\uff0c\uff1a\uff1b\uff01\uff1f\uff08\u300a\u300b])\s+([\u4e00-\u9fa5])/g, '$1$2')
    .replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, '$1$2');
}

function tidyText(raw) {
  const text = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length > MAX_DOC_CHARS ? `${text.slice(0, MAX_DOC_CHARS)}\n…（后面还有内容，只给了前 ${MAX_DOC_CHARS} 字）` : text;
}

/* ------------------------------- docx / pptx ------------------------------- */

/**
 * Word（.docx / .docm）的正文：zip 里的 `word/document.xml`。
 *
 * 段落 `</w:p>` → 换行，表格格 `</w:tc>` → 制表符，行 `</w:tr>` → 换行；
 * 修订里删掉的文字（`<w:del>`）与域代码（`<w:instrText>`）不算正文，先摘掉。
 */
export function docxText(buffer) {
  const entries = readZip(buffer);
  const body = entries.get('word/document.xml');
  if (!body) throw new Error('这不是 Word 文档（zip 里缺 word/document.xml）');
  let xml = body.toString('utf8');
  xml = xml
    .replace(/<w:del\b[\s\S]*?<\/w:del>/g, '')
    .replace(/<w:instrText\b[\s\S]*?<\/w:instrText>/g, '')
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    // 单元格里的段落结尾先吞掉：不然一格占两行，表格摊不成「A<TAB>B」
    .replace(/<\/w:p>(?=\s*<\/w:tc>)/g, '')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:(?:p|tr)>/g, '\n')
    .replace(/<[^>]*>/g, '');
  return tidyText(xmlUnescape(xml));
}

/** 每页几张幻灯片、各写了什么；按页码顺序。 */
export function pptxText(buffer) {
  const entries = readZip(buffer);
  const slides = [...entries.keys()]
    .map((name) => ({ name, index: Number((name.match(/^ppt\/slides\/slide(\d+)\.xml$/) || [])[1] || 0) }))
    .filter((item) => item.index > 0)
    .sort((a, b) => a.index - b.index);
  if (!slides.length) throw new Error('这不是 PowerPoint 文件（zip 里缺 ppt/slides）');
  const parts = [];
  for (const slide of slides) {
    const xml = entries.get(slide.name).toString('utf8')
      .replace(/<a:br\b[^>]*\/>/g, '\n')
      .replace(/<\/a:p>/g, '\n')
      .replace(/<[^>]*>/g, '');
    const text = tidyText(xmlUnescape(xml));
    if (text) parts.push(`【第 ${slide.index} 页】\n${text}`);
  }
  return { slides: slides.length, text: parts.join('\n\n') };
}

/* ---------------------------------- pdf ---------------------------------- */

function inflateMaybe(raw, dict) {
  if (!/\/Filter\s*(?:\/\w+|\[[^\]]*\])/.test(dict)) return raw;
  if (!/FlateDecode/.test(dict)) return null;
  try {
    return inflateSync(raw);
  } catch {
    try {
      return inflateRawSync(raw);
    } catch {
      return null;
    }
  }
}

/** 把 PDF 里所有 `N 0 obj … endobj` 摊成 map（num → {dict, stream}）。 */
function collectObjects(buffer, latin) {
  const out = new Map();
  const re = /(?:^|[\s>\]])(\d+)\s+(\d+)\s+obj\b/g;
  let match = re.exec(latin);
  while (match) {
    const number = Number(match[1]);
    const bodyStart = match.index + match[0].length;
    const endObj = latin.indexOf('endobj', bodyStart);
    const bodyEnd = endObj < 0 ? latin.length : endObj;
    const body = latin.slice(bodyStart, bodyEnd);
    const streamAt = body.search(/\bstream\r?\n/);
    let dict = body;
    let stream = null;
    if (streamAt >= 0) {
      dict = body.slice(0, streamAt);
      const head = body.slice(streamAt).match(/^stream\r?\n/)[0];
      const dataStart = bodyStart + streamAt + head.length;
      const endStream = latin.indexOf('endstream', dataStart);
      let dataEnd = endStream < 0 ? bodyEnd : endStream;
      // /Length 常是间接引用（`/Length 12 0 R`），只在它跟 endstream 对得上时才信
      const explicit = dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/);
      if (explicit) {
        const guess = dataStart + Number(explicit[1]);
        if (guess <= latin.length && Math.abs(guess - dataEnd) <= 2) dataEnd = guess;
      }
      stream = inflateMaybe(buffer.subarray(dataStart, dataEnd), dict);
    }
    if (!out.has(number)) out.set(number, { dict, stream });
    match = re.exec(latin);
  }
  return out;
}

/** 取 `/Name N 0 R` 这种引用里的对象号。 */
function refOf(dict, key) {
  const match = String(dict || '').match(new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R`));
  return match ? Number(match[1]) : 0;
}

function hexToCode(hex) {
  const clean = String(hex || '').replace(/[^0-9A-Fa-f]/g, '');
  return clean ? clean.toUpperCase().padStart(2, '0') : '';
}

function codeToString(hex) {
  const clean = String(hex || '').replace(/[^0-9A-Fa-f]/g, '');
  if (clean.length <= 2) return String.fromCharCode(parseInt(clean || '0', 16));
  let out = '';
  for (let i = 0; i + 4 <= clean.length; i += 4) {
    out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
  }
  return out;
}

/** 解一个字体的 `/ToUnicode` CMap；没有就返回空表（后面按单字节 WinAnsi 兜）。 */
function parseToUnicode(text) {
  const map = new Map();
  let width = 1;
  const bfchar = /beginbfchar([\s\S]*?)endbfchar/g;
  let block = bfchar.exec(text);
  while (block) {
    const pairs = block[1].match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g) || [];
    for (const pair of pairs) {
      const [, src, dst] = pair.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/);
      const code = hexToCode(src);
      if (code.length > 2) width = 2;
      map.set(code, codeToString(dst));
    }
    block = bfchar.exec(text);
  }
  const bfrange = /beginbfrange([\s\S]*?)endbfrange/g;
  block = bfrange.exec(text);
  while (block) {
    const rows = block[1].match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/g) || [];
    for (const row of rows) {
      const parts = row.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/);
      const lo = parseInt(parts[1], 16);
      const hi = parseInt(parts[2], 16);
      if (parts[1].length > 2) width = 2;
      if (hi < lo || hi - lo > 0xffff) continue;
      if (parts[4]) {
        const list = parts[4].match(/<([0-9A-Fa-f]+)>/g) || [];
        list.forEach((item, index) => {
          map.set(hexToCode((lo + index).toString(16).padStart(parts[1].length, '0')), codeToString(item.slice(1, -1)));
        });
      } else {
        const base = parseInt(parts[3], 16);
        const baseHex = parts[3];
        for (let code = lo; code <= hi; code += 1) {
          const next = (base + (code - lo)).toString(16).padStart(baseHex.length, '0');
          map.set(hexToCode(code.toString(16).padStart(parts[1].length, '0')), codeToString(next));
        }
      }
    }
    block = bfrange.exec(text);
  }
  return { map, width };
}

/** 一个页面的字体表：`/F1` → {map,width}。 */
function pageFonts(dict, objects) {
  const fonts = new Map();
  let resourceDict = dict;
  const indirect = dict.match(/\/Resources\s+(\d+)\s+\d+\s+R/);
  if (indirect) resourceDict = objects.get(Number(indirect[1]))?.dict || '';
  const block = resourceDict.match(/\/Font\s*<<([\s\S]*?)>>/);
  if (!block) return fonts;
  const refs = block[1].match(/\/([A-Za-z0-9#+.\-_]+)\s+(\d+)\s+\d+\s+R/g) || [];
  for (const ref of refs) {
    const [, name, number] = ref.match(/\/([A-Za-z0-9#+.\-_]+)\s+(\d+)\s+\d+\s+R/);
    const font = objects.get(Number(number));
    if (!font) continue;
    const toUnicode = refOf(font.dict, 'ToUnicode');
    const cmap = toUnicode ? objects.get(toUnicode)?.stream?.toString('latin1') || '' : '';
    fonts.set(name, parseToUnicode(cmap));
  }
  return fonts;
}

/**
 * 一个内容流里的文字：认 `Tj` / `'` / `"` / `TJ` 取字，认 `Td` / `TD` / `T*` / `Tm` / `ET` 断行。
 * 这不是排版引擎，只是把字面层的字按大致顺序摊平。
 */
function contentText(content, fonts) {
  const out = [];
  let line = '';
  let font = null;
  let width = 1;
  let lastName = '';
  const pending = [];
  const tokenRe = /\/([A-Za-z0-9#+.\-_]+)|<([0-9A-Fa-f\s]*)>|\((?:[^()\\]|\\.)*\)|\[|\]|(-?\d+(?:\.\d+)?)|([A-Za-z*'"]+)/g;
  const decode = (bytes) => {
    const map = font?.map;
    let text = '';
    if (width === 2) {
      for (let i = 0; i + 4 <= bytes.length; i += 4) {
        const code = bytes.slice(i, i + 4).toUpperCase();
        text += map?.get(code) ?? '';
      }
    } else {
      for (let i = 0; i < bytes.length; i += 2) {
        const code = bytes.slice(i, i + 2).toUpperCase();
        text += map?.get(code) ?? (map?.size ? '' : String.fromCharCode(parseInt(code, 16)));
      }
    }
    return text;
  };
  const flushLine = () => {
    if (line.trim()) out.push(line.trim());
    line = '';
  };
  let match = tokenRe.exec(content);
  while (match) {
    const [whole, name, hex, number, operator] = match;
    if (name) {
      lastName = name;
    } else if (hex !== undefined) {
      pending.push({ kind: 'hex', value: hex.replace(/\s+/g, '') });
    } else if (whole.startsWith('(')) {
      const body = whole.slice(1, -1);
      const bytes = body
        .replace(/\\([nrtbf])/g, (_, ch) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[ch]))
        .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
        .replace(/\\(.)/g, '$1');
      pending.push({ kind: 'raw', value: Buffer.from(bytes, 'latin1').toString('hex') });
    } else if (number !== undefined) {
      pending.push({ kind: 'num', value: Number(number) });
    } else if (operator) {
      if (operator === 'Tf') {
        font = fonts.get(lastName) || null;
        width = font?.width || 1;
      } else if (operator === 'Tj' || operator === "'" || operator === '"') {
        if (operator !== 'Tj') flushLine();
        for (const item of pending) {
          if (item.kind === 'hex' || item.kind === 'raw') line += decode(item.value);
        }
      } else if (operator === 'TJ') {
        for (const item of pending) {
          if (item.kind === 'num' && item.value <= -120) line += ' ';
          else if (item.kind === 'hex' || item.kind === 'raw') line += decode(item.value);
        }
      } else if (operator === 'Td' || operator === 'TD' || operator === 'T*' || operator === 'Tm' || operator === 'ET') {
        flushLine();
      }
      pending.length = 0;
    }
    match = tokenRe.exec(content);
  }
  flushLine();
  return out.join('\n');
}

/**
 * PDF 字面层的文字。
 * @returns {{pages:number, text:string, empty:boolean}}
 */
export function pdfText(buffer) {
  const latin = buffer.toString('latin1');
  if (latin.slice(0, 5) !== '%PDF-') throw new Error('不像 PDF 文件（缺 %PDF 头）');
  const objects = collectObjects(buffer, latin);
  const pageNums = [...objects.entries()]
    .filter(([, obj]) => /\/Type\s*\/Page(?![s])/.test(obj.dict))
    .map(([number]) => number);
  const texts = [];
  for (const number of pageNums) {
    const page = objects.get(number);
    const fonts = pageFonts(page.dict, objects);
    let content = '';
    const direct = page.dict.match(/\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/);
    if (direct) {
      const refs = direct[1].match(/(\d+)\s+\d+\s+R/g) || [];
      for (const ref of refs) {
        const stream = objects.get(Number(ref.match(/(\d+)/)[1]))?.stream;
        if (stream) content += `${stream.toString('latin1')}\n`;
      }
    }
    const text = contentText(content, fonts);
    if (text.trim()) texts.push(text.trim());
  }
  const text = tidyText(despaceCjk(texts.join('\n\n')));
  return { pages: pageNums.length, text, empty: !text };
}
