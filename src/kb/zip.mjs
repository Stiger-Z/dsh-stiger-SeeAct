/**
 * 最小 zip 读写（0.43.0 知识包用）—— 不引第三方库、不调外部命令。
 *
 * 为什么自己写：
 *   ① 客户机可能断网、也不能保证装了 7-Zip / WinRAR；`Compress-Archive` 在 PowerShell 5.1 里
 *      对大包慢且会带一堆无关文件头，还要求是 .NET 环境。
 *   ② 知识包只需要「存 + 取」，格式是标准的（Store / Deflate），三百行内写得完，比多一个依赖可靠。
 *   ③ 台架要能造夹具：`writeZip` 也一并给。
 *
 * 只认这两种压缩法（zip 规范里的 0 = 不压、8 = deflate）；其余（bzip2 / lzma / zip64 / 加密）一律拒绝 ——
 * 知识包是我们自己打的，用不上，拒绝比装作支持好。
 *
 * **安全**：条目名一律过 `safeEntryName()`，拒绝对路径、盘符、`..`、反斜杠（Windows 上 `\` 也是分隔符，
 * 解压时会被当成目录穿越的跳板）。所以导入端拿到的名字永远是 `<包内相对路径>`。
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib';

/** 条目名上限（防 zip 炸弹里的超长名）。 */
const MAX_NAME = 1024;
/** 整个包解压后的上限（知识包是文本，32 MB 已经荒谬地宽）。 */
export const MAX_UNPACKED = 32 * 1024 * 1024;
/** 条目数上限。 */
export const MAX_ENTRIES = 500;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

export function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

export class ZipError extends Error {
  constructor(message, code = 'ZIP_ERROR') {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

/** 条目名过一遍：只留 `a/b/c.txt` 这种相对路径；其余直接拒（不是「清洗」，是「不许」）。 */
export function safeEntryName(raw) {
  const text = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!text) throw new ZipError('包里有一个空文件名的条目', 'ZIP_BAD_NAME');
  if (text.length > MAX_NAME) throw new ZipError(`包里有个条目名太长（>${MAX_NAME}）`, 'ZIP_BAD_NAME');
  if (text.startsWith('/') || /^[a-zA-Z]:/.test(text)) {
    throw new ZipError(`包里有个条目是绝对路径：${text}`, 'ZIP_BAD_NAME');
  }
  const parts = text.split('/');
  for (const part of parts) {
    if (part === '..') throw new ZipError(`包里有个条目想往上跳目录：${text}`, 'ZIP_BAD_NAME');
    if (part === '.') throw new ZipError(`包里有个条目带 . 段：${text}`, 'ZIP_BAD_NAME');
  }
  return parts.filter((part) => part !== '').join('/');
}

const isDirectoryEntry = (name) => name.endsWith('/');

/**
 * 读一个 zip。
 * @param {Buffer} buffer
 * @returns {Map<string, Buffer>} 条目名（已过 safeEntryName）→ 内容；目录条目跳过
 */
export function readZip(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new ZipError('不是一个 zip 文件（太短）', 'ZIP_NOT_ZIP');
  // EOCD：'PK\5\6'，注释最长 65535，所以只在尾部 65557 字节里找
  const tailStart = Math.max(0, buffer.length - 65557);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= tailStart; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('不是一个 zip 文件（找不到目录区）', 'ZIP_NOT_ZIP');

  const count = buffer.readUInt16LE(eocd + 10);
  const dirSize = buffer.readUInt32LE(eocd + 12);
  const dirOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirOffset === 0xffffffff) throw new ZipError('不支持 zip64 格式的包', 'ZIP_UNSUPPORTED');
  if (count > MAX_ENTRIES) throw new ZipError(`包里条目太多（${count} > ${MAX_ENTRIES}）`, 'ZIP_TOO_BIG');
  if (dirOffset + dirSize > buffer.length) throw new ZipError('zip 目录区越界（文件被截断了？）', 'ZIP_TRUNCATED');

  const out = new Map();
  let total = 0;
  let at = dirOffset;
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new ZipError('zip 目录区结构不对', 'ZIP_BAD_DIR');
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const compSize = buffer.readUInt32LE(at + 20);
    const rawSize = buffer.readUInt32LE(at + 24);
    const nameLen = buffer.readUInt16LE(at + 28);
    const extraLen = buffer.readUInt16LE(at + 30);
    const commentLen = buffer.readUInt16LE(at + 32);
    const localOffset = buffer.readUInt32LE(at + 42);
    const name = buffer.slice(at + 46, at + 46 + nameLen).toString('utf8');
    at += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x1) throw new ZipError('这个包加密了，见行不解密（知识包不该带密码）', 'ZIP_ENCRYPTED');
    if (method !== 0 && method !== 8) {
      throw new ZipError(`包里用了不支持的压缩法（method=${method}；只认 store / deflate）`, 'ZIP_UNSUPPORTED');
    }
    const safe = safeEntryName(name);
    if (isDirectoryEntry(safe)) continue;

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new ZipError(`条目 ${safe} 的本地头坏了`, 'ZIP_BAD_LOCAL');
    }
    const lNameLen = buffer.readUInt16LE(localOffset + 26);
    const lExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buffer.length) throw new ZipError(`条目 ${safe} 越界（文件被截断了？）`, 'ZIP_TRUNCATED');
    const raw = buffer.slice(dataStart, dataStart + compSize);
    let data;
    try {
      data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw);
    } catch {
      throw new ZipError(`条目 ${safe} 解压失败（包坏了）`, 'ZIP_BAD_DATA');
    }
    if (data.length !== rawSize) throw new ZipError(`条目 ${safe} 大小不符（包坏了）`, 'ZIP_BAD_DATA');
    total += data.length;
    if (total > MAX_UNPACKED) throw new ZipError(`解开后超过 ${MAX_UNPACKED / 1024 / 1024} MB，拒绝导入`, 'ZIP_TOO_BIG');
    out.set(safe, data);
  }
  if (!out.size) throw new ZipError('包是空的', 'ZIP_EMPTY');
  return out;
}

const dosDateTime = (date = new Date()) => {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time: time & 0xffff, day: day & 0xffff };
};

/**
 * 打一个 zip（deflate）。条目按给定顺序写入。
 * @param {Array<{name:string, data:Buffer|string}>} entries
 * @returns {Buffer}
 */
export function writeZip(entries) {
  const list = (entries ?? []).map((entry) => {
    const name = safeEntryName(entry.name);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    return { name: Buffer.from(name, 'utf8'), data };
  });
  if (!list.length) throw new ZipError('没有要写进包里的文件', 'ZIP_EMPTY');
  if (list.length > MAX_ENTRIES) throw new ZipError(`条目太多（>${MAX_ENTRIES}）`, 'ZIP_TOO_BIG');
  const { time, day } = dosDateTime();

  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of list) {
    const crc = crc32(entry.data);
    const compressed = deflateRawSync(entry.data, { level: 9 });
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0x0800, 6); // UTF-8 名字
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(day, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(entry.data.length, 22);
    header.writeUInt16LE(entry.name.length, 26);
    header.writeUInt16LE(0, 28);
    const local = Buffer.concat([header, entry.name, compressed]);
    locals.push(local);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(entry.name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, entry.name]));

    offset += local.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(list.length, 8);
  eocd.writeUInt16LE(list.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDir, eocd]);
}
