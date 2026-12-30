/**
 * user-csv.mjs —— 使用者账号 CSV 批量导入（票 04）。
 *
 * 口径：
 *   · 模板三列：账号、显示名、初始密码；UTF-8（带 BOM 或不带）、CRLF / LF / CR 均可，
 *     引号按 RFC 4180（`""` 转义、引号内可含逗号与换行）。表头按列名映射，顺序可不同，多余列忽略。
 *   · 预览与导入用同一套校验（normalizeUserUsername / checkPasswordPolicy 等逐条新建同一套规则）。
 *     与已有使用者重复只看使用者命名空间、大小写不敏感；与文件里前面**通过**的行重复算无效。
 *   · 无效行只留在结果里，不建账号；有效行一次写入，全部标记首次登录必须改密。部分有效就部分导入。
 *   · 口令始终是普通文本：不 trim、不当公式、不改写、不计算。响应 / 错误 / 日志 / 数据文件都不出现明文口令。
 */
import { KbError } from '../kb/pack.mjs';
import { readConfig } from './store.mjs';
import {
  appendUserAccounts,
  listUserAccountKeys,
  validateNewUserDraft,
} from './user-accounts.mjs';

export const USER_CSV_HEADERS = Object.freeze(['账号', '显示名', '初始密码']);
export const USER_CSV_FILENAME = 'user-import-template.csv';
export const USER_CSV_CONTENT_TYPE = 'text/csv; charset=utf-8';

const EMPTY_CSV_MESSAGE = 'CSV 是空的，请先下载模板并填写';
const HEADER_MESSAGE = 'CSV 表头要有「账号」「显示名」「初始密码」三列，每列只能出现一次；请先下载模板再填写';
const QUOTE_MESSAGE = 'CSV 格式不正确：有一处引号没有闭合';

const accountKey = (value) => String(value ?? '').trim().toLowerCase();

/** 模板 CSV：只有三列表头（UTF-8 BOM + CRLF），不带宽网资源，不依赖外网。 */
export function userImportTemplate() {
  return `\uFEFF${USER_CSV_HEADERS.join(',')}\r\n`;
}

/**
 * 极简 RFC 4180 解析：返回非空记录 [{ line, fields }]，line 是记录起始的物理行号（从 1 起）。
 * 错误消息只说格式，不含任何单元格内容。
 */
export function parseUserCsv(csv) {
  if (typeof csv !== 'string') throw new KbError('csv 要是 CSV 文本（字符串）', 'KB_BAD_ARGS');
  const text = csv.startsWith('\uFEFF') ? csv.slice(1) : csv;
  if (!text.trim()) throw new KbError(EMPTY_CSV_MESSAGE, 'KB_BAD_ARGS');
  const records = [];
  let fields = [];
  let field = '';
  let inQuotes = false;
  let recordTouched = false;
  let line = 1;
  let recordLine = 1;
  const endRecord = () => {
    fields.push(field);
    records.push({ line: recordLine, fields });
    fields = [];
    field = '';
    recordTouched = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      recordTouched = true;
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else if (ch === '\r' && text[i + 1] === '\n') {
        field += '\r\n';
        i += 1;
        line += 1;
      } else if (ch === '\n' || ch === '\r') {
        field += ch;
        line += 1;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
      recordTouched = true;
      continue;
    }
    if (ch === ',') {
      fields.push(field);
      field = '';
      recordTouched = true;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      endRecord();
      line += 1;
      recordLine = line;
      continue;
    }
    field += ch;
    recordTouched = true;
  }
  if (inQuotes) throw new KbError(QUOTE_MESSAGE, 'KB_BAD_ARGS');
  if (recordTouched) endRecord();
  const rows = records.filter((record) => record.fields.some((value) => String(value).trim() !== ''));
  if (!rows.length) throw new KbError(EMPTY_CSV_MESSAGE, 'KB_BAD_ARGS');
  return rows;
}

function headerIndexes(rows) {
  const cells = rows[0].fields.map((cell) => String(cell).trim());
  const indexes = {};
  for (const required of USER_CSV_HEADERS) {
    const found = [];
    cells.forEach((cell, index) => {
      if (cell === required) found.push(index);
    });
    if (found.length !== 1) throw new KbError(HEADER_MESSAGE, 'KB_BAD_ARGS');
    indexes[required] = found[0];
  }
  return indexes;
}

function readConfigSafe(dataDir) {
  try {
    return readConfig(dataDir);
  } catch {
    return {};
  }
}

/** 内部：逐行校验，返回带 password（仅有效行）的条目；绝不直接对外返回。 */
function inspectUserImport(dataDir, csv) {
  const records = parseUserCsv(csv);
  const indexes = headerIndexes(records);
  const existing = new Set(listUserAccountKeys(dataDir).map(accountKey));
  const config = readConfigSafe(dataDir);
  const passed = new Set();
  const entries = [];
  for (const record of records.slice(1)) {
    const cell = (column) => {
      const value = record.fields[indexes[column]];
      return value === undefined ? '' : String(value);
    };
    const username = cell('账号').trim();
    const displayName = cell('显示名').trim();
    const password = cell('初始密码');
    let valid = true;
    let reason = '';
    let checked = null;
    const reject = (message) => {
      valid = false;
      reason = message;
    };
    if (!username) {
      reject('要填账号');
    } else if (!displayName) {
      reject('要填显示名');
    } else if (!password) {
      reject('要填初始密码');
    } else {
      try {
        checked = validateNewUserDraft({ username, displayName, password, config });
      } catch (error) {
        if (!(error instanceof KbError)) throw error;
        reject(error.message);
      }
    }
    if (valid) {
      const key = accountKey(checked.username);
      if (existing.has(key)) reject('这个账号已经存在');
      else if (passed.has(key)) reject('与本文件前面已通过的行重复');
      else passed.add(key);
    }
    entries.push({
      line: record.line,
      username: checked?.username ?? username,
      displayName: checked?.displayName ?? displayName,
      password: valid ? checked.password : '',
      valid,
      reason: valid ? '' : reason,
    });
  }
  return entries;
}

const publicRow = (entry) => ({
  line: entry.line,
  username: entry.username,
  displayName: entry.displayName,
  valid: entry.valid,
  reason: entry.reason,
});

/** 预览：逐行给账号 / 显示名 / 有效性 / 无效原因，绝不返回口令，也不创建任何账号。 */
export function previewUserImport(dataDir, csv) {
  const entries = inspectUserImport(dataDir, csv);
  const rows = entries.map(publicRow);
  const validCount = rows.filter((row) => row.valid).length;
  return { rows, total: rows.length, validCount, invalidCount: rows.length - validCount };
}

/** 确认导入：只写有效行，返回每行是否导入与原因；无效行不建账号。 */
export function importUserCsv(dataDir, csv) {
  const entries = inspectUserImport(dataDir, csv);
  const valid = entries.filter((entry) => entry.valid);
  appendUserAccounts(
    dataDir,
    valid.map((entry) => ({
      username: entry.username,
      displayName: entry.displayName,
      password: entry.password,
    })),
  );
  const rows = entries.map((entry) => ({
    line: entry.line,
    username: entry.username,
    displayName: entry.displayName,
    valid: entry.valid,
    imported: entry.valid,
    reason: entry.reason,
  }));
  const imported = rows.filter((row) => row.imported).length;
  return { rows, total: rows.length, imported, failed: rows.length - imported };
}
