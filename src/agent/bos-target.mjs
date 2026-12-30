/**
 * bos-target.mjs —— BOS 写的对象键（2026-12-26）。
 *
 * 金蝶 BOS 的写回执常常没有新单号：可能是设计器「保存操作结束」、一段 SQL、一次
 * .dym 导入或一个部署包。这里只做一件事：从调用参数 / 声明里抽出稳定的对象键，
 * 并判断两个键是不是同一个对象、后一次写是否推翻前一次确认。
 *
 * 键不是「当前设计面 / 当前行」这类会漂移的显示名。取不到就返回空键，交给台账
 * 记 uncertain，不猜。
 */

const asText = (value) => (value == null ? '' : String(value).trim());
const low = (value) => asText(value).toLowerCase();

function pickLoose(obj, names) {
  if (!obj || typeof obj !== 'object') return '';
  const map = new Map();
  for (const [key, value] of Object.entries(obj)) map.set(key.toLowerCase(), value);
  for (const name of names) {
    const value = map.get(name.toLowerCase());
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value === 'boolean') return String(value);
  }
  return '';
}

const FORM_ID_KEYS = ['formid', 'form_id', 'formID', 'entityid', 'entity_id', 'entity'];
const FIELD_KEYS = [
  'field', 'fieldkey', 'field_key', 'fieldname', 'field_name', 'propname', 'prop_name', 'column', 'key',
];
const TABLE_KEYS = ['table', 'tablename', 'table_name', 'tableid', 'table_id', 't_table'];
const PACKAGE_KEYS = ['package', 'packagename', 'package_name', 'pkg', 'kdpkg', 'packageid', 'package_id'];
const VERSION_KEYS = ['version', 'pkgversion', 'pkg_version', 'packageversion', 'package_version'];
const BATCH_KEYS = ['batch', 'batchid', 'batch_id', 'batchno', 'batch_no', 'importbatch', 'import_batch'];
const OBJECT_ID_KEYS = ['objectid', 'object_id', 'objid', 'obj_id'];
const OBJECT_TYPE_KEYS = ['objecttype', 'object_type', 'objectkind', 'object_kind', 'itemtype', 'item_type', 'metatype', 'meta_type'];
const OP_KEYS = ['op', 'operation', 'writeop', 'write_op'];

export const BOS_KEY_FIELDS = Object.freeze([
  'objectType', 'objectId', 'formId', 'field', 'fieldKey', 'table', 'package', 'version', 'batch', 'operation',
]);

/**
 * 从参数 / 声明目标里抽稳定键。`id` 不算 BOS 对象键：它是业务单号或 UI 元素 id，
 * 不能拿来当表单 / 表 / 包的标识。
 */
export function bosKeysFrom(raw) {
  const target = raw && typeof raw === 'object' ? raw : {};
  const formId = pickLoose(target, FORM_ID_KEYS);
  const field = pickLoose(target, FIELD_KEYS);
  const objectId = pickLoose(target, OBJECT_ID_KEYS);
  const table = pickLoose(target, TABLE_KEYS);
  const packageName = pickLoose(target, PACKAGE_KEYS);
  const version = pickLoose(target, VERSION_KEYS);
  const batch = pickLoose(target, BATCH_KEYS);
  let objectType = pickLoose(target, OBJECT_TYPE_KEYS);
  if (!objectType) {
    const kind = pickLoose(target, ['kind']);
    if (/^(?:form|bill|field|table|package|batch|object|metadata|deploy|data)$/i.test(kind)) objectType = kind;
  }
  const operation = pickLoose(target, OP_KEYS);
  const out = {};
  if (objectType) out.objectType = objectType;
  if (objectId) out.objectId = objectId;
  if (formId) out.formId = formId;
  if (field) out.field = field;
  if (field) out.fieldKey = field;
  if (table) out.table = table;
  if (packageName) out.package = packageName;
  if (version) out.version = version;
  if (batch) out.batch = batch;
  if (operation) out.operation = operation;
  return out;
}

/** 有没有任何足以定位一个 BOS 对象的键（objectType 单独不算）。 */
export function hasBosKeys(keys) {
  const k = keys && typeof keys === 'object' ? keys : {};
  return Boolean(k.objectId || k.formId || k.field || k.table || k.package || k.batch);
}

export function bosIdentityFields(keys) {
  const k = keys && typeof keys === 'object' ? keys : {};
  return ['objectId', 'formId', 'field', 'table', 'package', 'batch'].filter((name) => asText(k[name]));
}

/**
 * 从回执 / SQL / 回查文本里补抽 BOS 键。只抓带名字的赋值，不抓裸哈希。
 * 参数里已经有的键优先，文本只补缺。
 */
export function bosKeysFromText(text) {
  const raw = asText(text);
  const out = {};
  const add = (name, value) => {
    const clean = asText(value);
    if (clean && !out[name]) out[name] = clean;
  };
  const patterns = [
    ['formId', /(?:formId|formid|FormId|form_id|FEntity|entityId|entityid)\s*["']?\s*[:=]\s*["']?([A-Za-z_][\w.]*)/i],
    ['field', /(?:fieldKey|fieldkey|field_id|field|FieldName|PropName)\s*["']?\s*[:=]\s*["']?([A-Za-z_][\w.]*)/i],
    ['table', /(?:tableName|tablename|table|TableName|T_Table)\s*["']?\s*[:=]\s*["']?([A-Za-z_][\w.]*)/i],
    ['package', /(?:packageName|packagename|package|kdpkg|KDPkg)\s*["']?\s*[:=]\s*["']?([A-Za-z_][\w.-]*)/i],
    ['version', /(?:packageVersion|version|pkgVersion)\s*["']?\s*[:=]\s*["']?([A-Za-z0-9_.-]+)/i],
    ['batch', /(?:batchId|batchid|batchNo|batchno|batch|importBatch)\s*["']?\s*[:=]\s*["']?([A-Za-z0-9_.:-]+)/i],
  ];
  for (const [name, pattern] of patterns) {
    const match = pattern.exec(raw);
    if (match) add(name, match[1]);
  }
  // SQL / 回执里常见的标识符：FKERNELXML 的 Id、表名 T_META_OBJECTTYPE、sys.columns 的列。
  const idMatch = /FKERNELXML[\s\S]{0,80}?(?:id|Id|FID)\s*["']?\s*[:=]\s*["']?([A-Za-z_][\w.-]*)/i.exec(raw);
  if (idMatch) add('objectId', idMatch[1]);
  const table = /\b(T_[A-Z][A-Z0-9_]{2,})\b/.exec(raw);
  if (table) add('table', table[1]);
  return out;
}

function valuesOf(keys) {
  const k = keys && typeof keys === 'object' ? keys : {};
  return ['objectId', 'formId', 'field', 'table', 'package', 'batch', 'version'].map((name) => low(k[name])).filter(Boolean);
}

function has(keys, value) {
  const wanted = low(value);
  if (!wanted) return false;
  return valuesOf(keys).includes(wanted);
}

/**
 * 这条只读回查是否指向同一个 BOS 对象。
 *
 * 规则偏保守：写前已知的每个主键都要能在回查键里找到（同名键或回执抽出的标识）。
 * 读回没有某个键 ≠ 不匹配，只要不是明显冲突：查询工具通常只复述一部分参数。
 * 但至少要有共同键，否则「当前表单/当前行」不能算同一对象。
 */
export function bosIdentityMatch(entryKeys, readKeys) {
  const entry = entryKeys && typeof entryKeys === 'object' ? entryKeys : {};
  const read = readKeys && typeof readKeys === 'object' ? readKeys : {};
  const fields = bosIdentityFields(entry);
  if (!fields.length) return false;
  let matched = 0;
  for (const name of fields) {
    const wanted = asText(entry[name]);
    if (!wanted) continue;
    const explicit = asText(read[name]);
    if (explicit && low(explicit) === low(wanted)) {
      matched += 1;
      continue;
    }
    if (!explicit && has(read, wanted)) {
      matched += 1;
      continue;
    }
    // 写前键是单号/字段之类，回查工具可能换一个键名复述；只要回查键里有同值即可。
    if (has(read, wanted)) {
      matched += 1;
      continue;
    }
    // 有明确冲突（同一个键名但值不同）直接不匹配。
    if (explicit && low(explicit) !== low(wanted)) return false;
  }
  if (!matched) return false;
  // 版本是身份的一部分，但只读回查经常不带版本；带了就必须相等。
  if (asText(entry.version) && asText(read.version)) {
    if (low(entry.version) !== low(read.version)) return false;
  }
  return true;
}

/**
 * 后一次写是否推翻前一次的成功确认。
 *
 * BOS 对象是「整对象写回」：设计器保存、SQL、导入都可能覆盖同一对象的旧版本。
 * 因此同一对象（objectId/formId/table/package/batch 任一主键对齐）再写一次，
 * 旧条目的 confirmed 只能作为「截至某时」；字段写只推翻同字段或整对象写。
 */
export function bosSupersedes(olderKeys, newerKeys) {
  const older = olderKeys && typeof olderKeys === 'object' ? olderKeys : {};
  const newer = newerKeys && typeof newerKeys === 'object' ? newerKeys : {};
  if (!hasBosKeys(older) || !hasBosKeys(newer)) return false;

  // 批次是导入的边界：不同批次不能互相覆盖。
  if (asText(older.batch) && asText(newer.batch) && low(older.batch) !== low(newer.batch)) return false;
  // 包名不同不是同一个部署对象。
  if (asText(older.package) && asText(newer.package) && low(older.package) !== low(newer.package)) return false;

  let sameObject = false;
  for (const name of ['objectId', 'formId', 'table', 'package']) {
    if (asText(older[name]) && asText(newer[name]) && low(older[name]) === low(newer[name])) {
      sameObject = true;
      break;
    }
  }
  if (!sameObject && asText(older.batch) && asText(newer.batch) && low(older.batch) === low(newer.batch)) sameObject = true;
  if (!sameObject) {
    // 表单/对象标识可以互相复述；表与表单也常同名。
    const olderValues = valuesOf(older).filter((value) => value !== low(older.version) && value !== low(older.field));
    const newerValues = valuesOf(newer).filter((value) => value !== low(newer.version) && value !== low(newer.field));
    sameObject = olderValues.some((value) => newerValues.includes(value));
  }
  if (!sameObject) return false;

  const oldField = asText(older.field);
  const newField = asText(newer.field);
  if (oldField && newField && low(oldField) !== low(newField)) return false;
  // 后写不带字段 = 整对象保存，推翻这个对象上所有字段的旧确认。
  return true;
}
