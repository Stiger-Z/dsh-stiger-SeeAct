/**
 * bos-checks.mjs —— BOS 逐类验收清单与只读证据 scope（2026-12-26）。
 *
 * 一类写对应一张清单：设计器保存、SQL 表单元数据、.dym 元数据导入、业务数据导入、
 * kdpkg 部署、生效类动作。台账的 status 只表示「写通道给过回执」，本模块决定
 * 这个回执到 `written`（写已经落到存储）还是 `effective`（用户真的能看到/用上）。
 *
 * 清单是稳定的 scope 名，模型 / 技能用 SEEACT-EVIDENCE 声明自己覆盖了哪几项；
 * 自动探测只做补充，不把「查到了某个字符串」当成整张清单。
 */

const KNOWN_SCOPES = new Set([
  'metadata', 'structure', 'columns', 'canvas', 'cache', 'process', 'visible',
  'batch', 'count', 'fields', 'patchsql', 'objects', 'dll', 'menu',
]);

const PROFILES = {
  'designer-save': {
    label: 'BOS 设计器保存',
    writtenScopes: ['metadata', 'structure', 'columns'],
    effectiveScopes: ['canvas', 'cache', 'process', 'visible'],
  },
  'sql-metadata': {
    label: 'SQL 直写表单元数据',
    writtenScopes: ['structure', 'columns', 'metadata'],
    effectiveScopes: ['canvas', 'cache', 'process', 'visible'],
  },
  'metadata-import': {
    label: '元数据导入（.dym）',
    writtenScopes: ['structure', 'metadata'],
    effectiveScopes: ['canvas', 'cache', 'visible'],
  },
  'data-import': {
    label: '业务数据导入',
    writtenScopes: ['batch', 'count', 'fields'],
    effectiveScopes: ['visible'],
  },
  deploy: {
    label: '部署包（kdpkg）',
    writtenScopes: ['patchsql', 'objects', 'dll'],
    effectiveScopes: ['menu', 'cache', 'visible'],
  },
  effect: {
    label: '生效类动作（缓存 / 应用池 / 权限 / 重登）',
    writtenScopes: [],
    effectiveScopes: ['cache', 'process', 'visible'],
  },
  'bos-generic': {
    label: 'BOS 写（未细分）',
    writtenScopes: ['metadata'],
    effectiveScopes: ['visible'],
  },
};

function asText(value) {
  return value == null ? '' : String(value).trim();
}

function low(value) {
  return asText(value).toLowerCase();
}

function scopesOf(profile) {
  if (!profile) return [];
  const out = [];
  for (const name of [...(profile.writtenScopes ?? []), ...(profile.effectiveScopes ?? [])]) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function withList(id) {
  const base = PROFILES[id];
  if (!base) return null;
  const requiredScopes = scopesOf(base);
  return { id, ...base, requiredScopes };
}

/** 从一个台账条目判断它属于哪张 BOS 验收清单；不是 BOS 写返回 null。 */
export function bosProfileFor(entry) {
  const target = entry?.target ?? {};
  const explicit = asText(entry?.profile || target.profile || target.bosProfile);
  if (explicit && PROFILES[explicit]) return withList(explicit);
  if (target.bos === false) return null;

  const tool = low(entry?.tool);
  const action = low(entry?.action);
  const op = low(entry?.op);
  const objectType = low(target.objectType);
  const nameHint = `${tool} ${action} ${op}`;

  const isBosTool = /(?:^|__)(?:query_metadata|import_metadata|import_dym|deploy_kdpkg|install_kdpkg|patchsql|bos_)/i.test(nameHint);
  const markedBos = target.bos === true || Boolean(target.profile || target.bosProfile)
    || Boolean(target.table || target.package || target.batch || target.objectId);
  if (!markedBos && !isBosTool) {
    // 显式声明了对象类型（不是普通表单保存）也算；普通 bill 保存 / 表单字段保存不在此列。
    if (!/^(?:table|package|batch|metadata|deploy|data|object)$/.test(objectType)) return null;
  }

  if (target.package || /deploy|install|publish/.test(op) || /kdpkg|deploy/i.test(nameHint)) return withList('deploy');
  if (target.batch) return withList('data-import');
  if (target.table) return withList('sql-metadata');
  if (objectType === 'data') return withList('data-import');
  if (objectType === 'metadata' || /\.dym|dym|metadata-import|import_metadata/i.test(nameHint)) return withList('metadata-import');
  if (/cache|refresh|recycle|iis|permission|login|relogin/.test(`${op} ${action} ${tool}`)) return withList('effect');
  if (objectType === 'table') return withList('sql-metadata');
  if (objectType === 'package') return withList('deploy');
  if (objectType === 'field' || objectType === 'form' || objectType === 'object') return withList('designer-save');
  return withList('bos-generic');
}

export function isBosProfile(entry) {
  return Boolean(bosProfileFor(entry));
}

/** 已知 scope 名（技能脚本声明时用）。 */
export function isKnownScope(name) {
  return KNOWN_SCOPES.has(low(name));
}

/** 把 SEEACT-EVIDENCE 里的 scope / scopes / covers 规范成数组。 */
export function scopesFromDeclaration(raw) {
  const out = [];
  const add = (value) => {
    const name = low(value);
    if (KNOWN_SCOPES.has(name) && !out.includes(name)) out.push(name);
  };
  if (Array.isArray(raw)) for (const item of raw) add(item);
  else if (typeof raw === 'string') {
    for (const part of raw.split(/[\s,，;；+]+/)) add(part);
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const value of [raw.scope, raw.scopes, raw.covers]) {
      if (Array.isArray(value)) for (const item of value) add(item);
      else add(value);
    }
  }
  return out;
}

/**
 * 一次只读回执覆盖了哪些 scope。自动判据只认明确的文本特征，不把「查到了对象」
 * 当成布局 / 缓存 / 菜单都验过；技能脚本可以用 SEEACT-EVIDENCE 显式补 scope。
 */
export function readScopes(read, text = '') {
  const out = new Set();
  const add = (name) => {
    const key = low(name);
    if (KNOWN_SCOPES.has(key)) out.add(key);
  };
  for (const name of scopesFromDeclaration(read)) add(name);
  if (Array.isArray(read?.scopes)) for (const name of read.scopes) add(name);
  const body = asText(text);
  const lower = low(body);

  if (read?.metadata || /query_metadata|["']?Entrys["']?\s*[:=]/.test(body)) add('metadata');
  if (/FKERNELXML|HeadEntity|Appearances|KERNELXML/i.test(body)) add('structure');
  if (/sys\.columns|列数|列结构|column_count|columns\s*[:=]/i.test(body)) add('columns');
  if (/canvas|画布|设计器控件|控件数/i.test(body)) add('canvas');
  if (/FVERSION|缓存版本|cache\s*version|元数据缓存/i.test(body)) add('cache');
  if (/w3wp|iisreset|应用池|回收应用池|进程启动时间|process\s*start/i.test(body)) add('process');
  if (/截图|可见|已显示|显示正常|界面|OCR|窗口|screenshot/i.test(body)) add('visible');
  if (/批次|batch\s*(?:id|no|name)?\s*[:=]/i.test(body)) add('batch');
  if (/(?:行数|条数|总数|count)\s*[:=]?\s*\d+|\d+\s*(?:行|条|个)/i.test(lower)) add('count');
  if (/字段|field\s*[:=]/i.test(body)) add('fields');
  if (/T_SYS_PatchSQLScri|PatchSQL/i.test(body)) add('patchsql');
  if (/sys\.objects|sys\.columns|对象数|modify_date/i.test(body)) add('objects');
  if (/\.dll|DLL\s*版本|DLL\s*时间戳/i.test(body)) add('dll');
  if (/菜单|按钮|权限对象|授权/.test(body)) add('menu');

  // 没有明确特征就不给 scope：普通查单回执不等于「用户已经看见」。
  return [...out];
}

export function scopesCovered(reads) {
  const out = new Set();
  for (const read of Array.isArray(reads) ? reads : []) {
    for (const name of readScopes(read, read?.text ?? '')) out.add(name);
  }
  return [...out];
}

/** 验收清单里还没覆盖的 scope。 */
export function missingScopes(entry, reads) {
  const profile = bosProfileFor(entry);
  if (!profile) return [];
  const covered = new Set(scopesCovered(reads));
  return profile.requiredScopes.filter((name) => !covered.has(name));
}

/** 写通道回执已经落到存储层：written scope 都覆盖了。 */
export function writtenComplete(entry, reads) {
  const profile = bosProfileFor(entry);
  if (!profile) return true;
  const covered = new Set(scopesCovered(reads));
  return profile.writtenScopes.every((name) => covered.has(name));
}

/** 用户可见 / 可用的 effective scope 都覆盖了。 */
export function effectiveComplete(entry, reads) {
  const profile = bosProfileFor(entry);
  if (!profile) return true;
  const covered = new Set(scopesCovered(reads));
  return profile.requiredScopes.every((name) => covered.has(name));
}

/** 按清单长度给复核预算：至少 base，复杂 BOS 写允许每一项一次只读回查。 */
export function reviewBudgetForEntry(entry, base = 2) {
  const profile = bosProfileFor(entry);
  const floor = Number.isFinite(Number(base)) ? Math.max(0, Number(base)) : 2;
  if (!profile) return floor;
  return Math.max(floor, profile.requiredScopes.length);
}
