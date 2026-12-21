/**
 * sql.mjs —— 「系统集成 · 只读数据库」的共用内核（0.77.0）。
 *
 * 为什么要有它：客户现场最常见的一句需求是「帮我写个 SQL 报表」——数据在客户的
 * SQL Server / Oracle 里，没有现成接口。见行已经是 MCP 客户端，这里把「一个只读库账号」
 * 收成一份声明式配置，在 `bin\connector-mcp.mjs` 里编译成三个工具：
 *   query（跑单条 SELECT）/ list_tables（看有哪些表）/ describe_table（看字段）
 * 模型看到的仍是 `mcp__<环境>__query`，只读闸 / 审批 / 密钥打码全部照旧。
 *
 * 三条口径（别改坏）：
 *   · **只读是硬约束**：真正的底线是「给一个只读账号」；程序侧再加三道 ——
 *     只许单条 `SELECT` / `WITH`、写操作/改结构/改会话的关键字一律拒、结果有行数上限；
 *     Oracle 还会在会话里先 `SET TRANSACTION READ ONLY`。
 *   · **凭据只在内存**：配置里**没有**口令；`SEEACT_CONNECTOR_TOKEN` 由投影写占位符、起进程前解开。
 *   · **说不清就报错，不猜**：方言、端口、主机名、表名/字段名都按白名单校验。
 *
 * 驱动（0.77.0 选型）：
 *   · SQL Server：`tedious`（纯 JS，不依赖 ODBC / 本机装了 SQL Server）；
 *   · Oracle：`oracledb` 的 thin 模式（纯 JS，不依赖 Oracle 客户端）。
 *   两者都能被 esbuild 打进单 exe（0.77.0 实测）。
 */
import { createRpcServer } from './rpc.mjs';

export const SQL_DIALECTS = Object.freeze(['mssql', 'oracle']);

/** 方言 → 人话（界面、错误、工具描述共用这一份）。 */
export const SQL_DIALECT_LABELS = Object.freeze({
  mssql: 'SQL Server',
  oracle: 'Oracle',
});

const DEFAULT_PORTS = Object.freeze({ mssql: 1433, oracle: 1521 });
export const DEFAULT_MAX_ROWS = 2000;
export const MAX_MAX_ROWS = 5000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_SQL_CHARS = 20_000;
const MAX_TEXT = 20_000;
const MAX_CELL = 500;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$#]{0,63}$/;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** 写操作 / 改结构 / 改会话 / 危险过程 —— 一律不许出现在语句里（大小写不敏感，按整词判）。 */
const FORBIDDEN_WORDS = Object.freeze([
  'insert', 'update', 'delete', 'merge', 'upsert',
  'drop', 'alter', 'create', 'truncate', 'rename',
  'grant', 'revoke', 'deny',
  'exec', 'execute', 'call',
  'begin', 'commit', 'rollback', 'savepoint',
  'declare', 'set', 'use',
  'waitfor', 'backup', 'restore', 'dbcc', 'shutdown', 'kill', 'bulk',
  'openrowset', 'openquery', 'opendatasource', 'openxml',
  'into', 'reconfigure', 'writetext', 'updatetext',
  'sp_', 'xp_', 'dbms_', 'utl_',
]);

/** 归一一份数据库连接配置（缺什么补什么、错什么直接抛）。 */
export function normalizeSqlConfig(raw) {
  if (!isPlainObject(raw)) throw new Error('数据库连接配置必须是对象');
  const dialect = String(raw.dialect ?? '').trim().toLowerCase();
  if (!SQL_DIALECTS.includes(dialect)) {
    throw new Error(`不认识的数据库类型：${JSON.stringify(dialect)}（只有 mssql / oracle）`);
  }
  const label = SQL_DIALECT_LABELS[dialect];

  const host = String(raw.host ?? '').trim();
  if (!host) throw new Error(`要填 ${label} 的地址（主机名或 IP）`);
  if (!/^[A-Za-z0-9_.\-]{1,255}$/.test(host)) {
    throw new Error(`${label} 地址不合法：${JSON.stringify(host)}（只填主机名/IP，不要带协议、斜杠、端口）`);
  }

  const port = raw.port === undefined || raw.port === null || raw.port === '' ? DEFAULT_PORTS[dialect] : Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`端口要是 1–65535 的整数：${JSON.stringify(raw.port)}`);

  const database = String(raw.database ?? '').trim();
  if (!database) throw new Error(dialect === 'oracle' ? '要填 Oracle 的「服务名」（SERVICE_NAME）' : '要填数据库名（database）');
  if (!/^[A-Za-z0-9_.$#\-]{1,128}$/.test(database)) throw new Error(`数据库名不合法：${JSON.stringify(database)}`);

  const instance = String(raw.instance ?? '').trim();
  if (instance && !/^[A-Za-z0-9_\\$#\-]{1,64}$/.test(instance)) throw new Error(`实例名不合法：${JSON.stringify(instance)}`);

  const user = String(raw.user ?? '').trim();
  if (!user) throw new Error('要填数据库账号（强烈建议单独建一个只读账号，别用 sa / sys）');
  if (!/^[^\s'";]{1,128}$/.test(user)) throw new Error(`账号名不合法：${JSON.stringify(user)}`);

  const schema = String(raw.schema ?? '').trim();
  if (schema && !IDENT_RE.test(schema)) throw new Error(`默认架构/模式名不合法：${JSON.stringify(schema)}`);

  const maxRows = raw.maxRows === undefined || raw.maxRows === '' ? DEFAULT_MAX_ROWS : Number(raw.maxRows);
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > MAX_MAX_ROWS) {
    throw new Error(`返回行数上限要是 1–${MAX_MAX_ROWS} 的整数：${JSON.stringify(raw.maxRows)}`);
  }
  const timeoutMs = raw.timeoutMs === undefined || raw.timeoutMs === '' ? DEFAULT_TIMEOUT_MS : Number(raw.timeoutMs);
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`超时要在 ${MIN_TIMEOUT_MS / 1000}–${MAX_TIMEOUT_MS / 1000} 秒之间：${JSON.stringify(raw.timeoutMs)}`);
  }

  // Oracle 的复杂连接串（TNS / DESCRIPTION）原样收下；其它字段都不许带引号拼进去。
  const connectString = dialect === 'oracle' ? String(raw.connectString ?? '').trim() : '';
  if (connectString && connectString.length > 2000) throw new Error('Oracle 连接串太长（超过 2000 字符）');

  return {
    kind: 'sql',
    dialect,
    host,
    port,
    database,
    instance,
    user,
    schema,
    encrypt: raw.encrypt === true || raw.encrypt === 'true',
    maxRows,
    timeoutMs,
    connectString,
  };
}

/** 配置 → 投影用的 JSON（不含任何凭据）。 */
export function sqlConfigJson(config) {
  const one = normalizeSqlConfig(config);
  return JSON.stringify({
    kind: 'sql',
    dialect: one.dialect,
    host: one.host,
    port: one.port,
    database: one.database,
    instance: one.instance,
    user: one.user,
    schema: one.schema,
    encrypt: one.encrypt,
    maxRows: one.maxRows,
    timeoutMs: one.timeoutMs,
    connectString: one.connectString,
  });
}

/**
 * 去掉注释与字符串字面量，只留「结构」给人看/给正则判。
 * 注释里藏 `DROP`、字符串里带 `delete` 都不该误判 —— 这一步不做，只读闸就是形同虚设。
 */
function stripCommentsAndLiterals(sql) {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth += 1; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth -= 1; i += 2; }
        else i += 1;
      }
      if (depth > 0) throw new Error('SQL 里的块注释没有闭合（/* 少了 */）');
      out += ' ';
      continue;
    }
    if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }
        if (sql[i] === "'") { i += 1; closed = true; break; }
        i += 1;
      }
      if (!closed) throw new Error('SQL 里的引号没有闭合（少了收尾的单引号）');
      out += " '' ";
      continue;
    }
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < n) {
        if (sql[i] === '"' && sql[i + 1] === '"') { i += 2; continue; }
        if (sql[i] === '"') { i += 1; closed = true; break; }
        i += 1;
      }
      if (!closed) throw new Error('SQL 里的双引号没有闭合');
      out += ' "" ';
      continue;
    }
    if (ch === '[') {
      i += 1;
      let closed = false;
      while (i < n) {
        if (sql[i] === ']' && sql[i + 1] === ']') { i += 2; continue; }
        if (sql[i] === ']') { i += 1; closed = true; break; }
        i += 1;
      }
      if (!closed) throw new Error('SQL 里的方括号没有闭合（少了 ]）');
      out += ' [] ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 只读闸：返回可交给驱动的语句（去掉末尾分号），不合法就抛中文错误。
 * 只放行**单条** `SELECT` / `WITH`；写操作、改结构、改会话、危险存储过程一律拒。
 */
export function assertReadonlySql(sql) {
  const text = String(sql ?? '');
  if (!text.trim()) throw new Error('SQL 是空的');
  if (text.length > MAX_SQL_CHARS) throw new Error(`SQL 太长（超过 ${MAX_SQL_CHARS} 字符）：拆成几条查`);

  const cleaned = stripCommentsAndLiterals(text);
  let body = cleaned.trim();
  if (!body) throw new Error('SQL 里只有注释，没有可执行的语句');
  while (body.endsWith(';')) body = body.slice(0, -1).trimEnd();
  if (body.includes(';')) throw new Error('一次只能跑一条语句：SQL 里还有分号（写完一条就够，不要拼批处理）');
  if (!/^(select|with)\b/i.test(body)) throw new Error('只允许只读查询：语句要以 SELECT 或 WITH 开头（写操作请到对方系统里做）');

  const hit = FORBIDDEN_WORDS.find((word) => new RegExp(`\\b${word}\\b`, 'i').test(body));
  if (hit) throw new Error(`只允许只读查询：语句里出现了 ${hit.toUpperCase()}（写数据 / 改结构 / 改会话都不许）`);
  if (/\bfor\s+update\b/i.test(body)) throw new Error('只允许只读查询：FOR UPDATE 会锁行，不能跑');
  return text.trim().replace(/;+\s*$/, '').trim();
}

/** 单元格 → 一段单行文本（制表符/换行会破坏 TSV，替换掉；NULL 明确写 NULL）。 */
function cellText(value) {
  if (value === null || value === undefined) return 'NULL';
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `<binary ${value.length} B>`;
  let text;
  if (typeof value === 'object') {
    try { text = JSON.stringify(value); } catch { text = String(value); }
  } else {
    text = String(value);
  }
  text = text.replace(/[\t\r\n]+/g, ' ');
  return text.length > MAX_CELL ? `${text.slice(0, MAX_CELL)}…` : text;
}

/**
 * 查询结果 → 给模型看的表（制表符分隔 + 列名 + 行数）。
 * 文本超上限时按字符截断并说清「只显示了前几行」，别让模型把半张表当全表。
 */
export function formatRows(columns, rows, { rowLimit = 0, maxChars = MAX_TEXT } = {}) {
  const cols = (columns || []).map((name) => String(name));
  const list = Array.isArray(rows) ? rows : [];
  if (!cols.length) return `（没有结果列，${list.length} 行）`;
  const header = cols.join('\t');
  const lines = [header];
  let chars = header.length;
  let truncated = false;
  for (const row of list) {
    const line = (Array.isArray(row) ? row : cols.map((name) => row?.[name])).map(cellText).join('\t');
    if (chars + line.length + 1 > maxChars) { truncated = true; break; }
    lines.push(line);
    chars += line.length + 1;
  }
  const shown = lines.length - 1;
  const atLimit = rowLimit > 0 && list.length >= rowLimit;
  const notes = [];
  if (truncated) notes.push(`回执太长，只显示了前 ${shown} 行：加 WHERE 条件或让查询只取需要的列`);
  if (atLimit) notes.push(`已取到行数上限 ${rowLimit} 行，可能还有更多：加 WHERE 收窄，或调大连接器的「返回行数上限」`);
  return `${lines.join('\n')}\n\n共 ${list.length} 行 · ${cols.length} 列${notes.length ? `\n（${notes.join('；')}）` : ''}`;
}

/* ------------------------------------------------------------------ 驱动 */

let oraclePrepared = false;
let driversPromise = null;

/**
 * 驱动**打成一个 vendor 文件**（`vendor\sql-drivers\drivers.cjs`，由 `tools\build-sql-drivers.mjs` 生成）：
 * 单 exe / 源码插件两条路都不需要 `node_modules`，也不需要客户机器装 ODBC 或 Oracle 客户端。
 * 这里用字面量相对路径动态 import —— esbuild 打包时会把它整份并进 exe，源码跑时直接读盘。
 */
function loadDrivers() {
  if (!driversPromise) {
    driversPromise = import('../../vendor/sql-drivers/drivers.cjs')
      .then((mod) => mod.default ?? mod)
      .catch((error) => {
        driversPromise = null;
        throw new Error(
          `数据库驱动不在（vendor\\sql-drivers\\drivers.cjs）：${error?.message ?? error}`
          + ' —— 源码树跑一次 `node tools\\build-sql-drivers.mjs --from <有 tedious/oracledb 的目录>`；'
          + '分发版说明打包时漏了这份 vendor 文件',
        );
      });
  }
  return driversPromise;
}

/* 0.77.0：连不上的话术按方言分开 —— 把「SQL Server 还要确认 TCP/IP」贴到 Oracle 的失败后面，
   对方 DBA 会照着去查一个不存在的东西。 */
const CONNECT_HINTS = {
  mssql: '检查地址/端口、防火墙、账号口令；SQL Server 还要确认 TCP/IP 协议已启用（配置管理器里）',
  oracle: '检查地址/端口、防火墙、账号口令；Oracle 还要确认服务名对得上监听（lsnrctl status 里那一列）',
};

/** 连不上时给的那句话。按方言分开（导出只为台架能钉住措辞）。 */
export function connectHint(dialect, config, error) {
  const label = SQL_DIALECT_LABELS[dialect];
  const raw = String(error?.message ?? error);
  const hint = CONNECT_HINTS[dialect] ?? '检查地址/端口、防火墙、账号口令';
  return new Error(`连不上 ${label} ${config.host}:${config.port}：${raw}（${hint}）`);
}

function oracleConnectString(config) {
  if (config.connectString) return config.connectString;
  return `${config.host}:${config.port}/${config.database}`;
}

async function mssqlConnect(tedious, config, password, timeoutMs) {
  const { Connection } = tedious;
  const connection = new Connection({
    server: config.host,
    authentication: {
      type: 'default',
      options: { userName: config.user, password: String(password ?? '') },
    },
    options: {
      port: config.port,
      database: config.database,
      instanceName: config.instance || undefined,
      encrypt: config.encrypt === true,
      trustServerCertificate: true,
      connectTimeout: Math.min(timeoutMs, 20_000),
      requestTimeout: timeoutMs,
      rowCollectionOnRequestCompletion: true,
      enableArithAbort: true,
    },
  });
  await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; reject(connectHint('mssql', config, error)); } };
    connection.once('error', fail);
    connection.connect((error) => {
      if (settled) return;
      settled = true;
      if (error) reject(connectHint('mssql', config, error));
      else resolve();
    });
  });
  return connection;
}

/**
 * SQL Server：一条语句一个请求；行数上限用会话级 `SET ROWCOUNT`（不往用户 SQL 里塞 TOP，
 * 免得把带 ORDER BY 的查询改坏）。
 */
async function mssqlQuery(config, password, sql, { maxRows, timeoutMs }) {
  const { tedious } = await loadDrivers();
  const { Request } = tedious;
  const connection = await mssqlConnect(tedious, config, password, timeoutMs);
  const exec = (text) => new Promise((resolve, reject) => {
    let columns = [];
    let settled = false;
    const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    const timer = setTimeout(() => {
      finish(reject, new Error(`查询超过 ${Math.round(timeoutMs / 1000)} 秒没回：${text.slice(0, 120)}`));
      try { connection.cancel(); } catch { /* 已经断了 */ }
    }, timeoutMs + 1_000);
    const request = new Request(text, (error, rowCount, rows) => {
      clearTimeout(timer);
      if (error) return finish(reject, new Error(String(error?.message ?? error)));
      finish(resolve, {
        columns,
        rows: (rows || []).map((row) => row.map((cell) => cell.value)),
      });
    });
    request.on('columnMetadata', (meta) => { columns = (meta || []).map((one) => one.colName); });
    connection.execSql(request);
  });

  try {
    await exec(`SET ROWCOUNT ${Math.max(1, Math.floor(maxRows))}`);
    try {
      return await exec(sql);
    } finally {
      await exec('SET ROWCOUNT 0').catch(() => {});
    }
  } finally {
    connection.close();
  }
}

async function oracleQuery(config, password, sql, { maxRows, timeoutMs }) {
  const { oracledb } = await loadDrivers();
  if (!oraclePrepared) {
    // CLOB 默认回 Lob 对象，报表里直接看不到字；按字符串取（thin 模式支持）。
    try { oracledb.fetchAsString = [oracledb.CLOB]; } catch { /* 版本不支持就按默认来 */ }
    oraclePrepared = true;
  }
  let connection;
  try {
    connection = await oracledb.getConnection({
      user: config.user,
      password: String(password ?? ''),
      connectString: oracleConnectString(config),
    });
  } catch (error) {
    throw connectHint('oracle', config, error);
  }
  try {
    // 真正的硬闸：会话先切只读事务（写语句会直接被 Oracle 拒掉）。
    try { await connection.execute('SET TRANSACTION READ ONLY'); } catch { /* 只读库/老版本不认也不影响关键字闸 */ }
    const result = await connection.execute(sql, [], {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
      maxRows: Math.max(1, Math.floor(maxRows)),
      fetchArraySize: Math.min(200, Math.max(1, Math.floor(maxRows))),
      callTimeout: timeoutMs,
    });
    const columns = (result.metaData || []).map((one) => one.name);
    const rows = (result.rows || []).map((row) => columns.map((name) => row[name]));
    return { columns, rows };
  } catch (error) {
    throw new Error(`Oracle 查询失败：${error?.message ?? error}`);
  } finally {
    try { await connection.close(); } catch { /* 连接可能已经断了 */ }
  }
}

/** 真驱动（台架可注入假的）。 */
export const liveDriver = Object.freeze({
  query: (config, password, sql, opts) => (config.dialect === 'oracle'
    ? oracleQuery(config, password, sql, opts)
    : mssqlQuery(config, password, sql, opts)),
  async test(config, password) {
    if (config.dialect === 'oracle') {
      const { oracledb } = await loadDrivers();
      let connection;
      try {
        connection = await oracledb.getConnection({
          user: config.user,
          password: String(password ?? ''),
          connectString: oracleConnectString(config),
        });
        const version = String(connection.oracleServerVersionString || connection.oracleServerVersion || '');
        return { dialect: 'oracle', version };
      } catch (error) {
        throw connectHint('oracle', config, error);
      } finally {
        if (connection) { try { await connection.close(); } catch { /* 已经断了 */ } }
      }
    }
    const { tedious } = await loadDrivers();
    const connection = await mssqlConnect(tedious, config, password, config.timeoutMs);
    try {
      const { Request } = tedious;
      const version = await new Promise((resolve, reject) => {
        const request = new Request('SELECT @@VERSION AS version', (error, rowCount, rows) => {
          if (error) return reject(new Error(String(error?.message ?? error)));
          resolve(String(rows?.[0]?.[0]?.value ?? ''));
        });
        connection.execSql(request);
      });
      return { dialect: 'mssql', version };
    } finally {
      connection.close();
    }
  },
});

/** 跑一条只读查询（纯查数，供台架 / 手工验；MCP 走 createSqlServer）。 */
export async function runQuery(config, password, sql, { maxRows, driver = liveDriver } = {}) {
  const normalized = normalizeSqlConfig(config);
  const statement = assertReadonlySql(sql);
  const wanted = Number.isInteger(maxRows) && maxRows > 0 ? Math.min(maxRows, normalized.maxRows) : normalized.maxRows;
  const started = Date.now();
  const result = await driver.query(normalized, password, statement, {
    maxRows: wanted,
    timeoutMs: normalized.timeoutMs,
  });
  return {
    columns: result.columns || [],
    rows: result.rows || [],
    maxRows: wanted,
    elapsedMs: Date.now() - started,
  };
}

/** 自检：真连一次，跑 `SELECT 1`（界面上「测试连接」/ CLI `erp test`）。 */
export async function testConnection(config, password, { driver = liveDriver } = {}) {
  const normalized = normalizeSqlConfig(config);
  if (!String(password ?? '')) throw new Error('这个连接还没录数据库口令 —— 在「系统集成」里补录一次');
  const started = Date.now();
  const info = await driver.test(normalized, password);
  return {
    ok: true,
    dialect: normalized.dialect,
    label: SQL_DIALECT_LABELS[normalized.dialect],
    host: normalized.host,
    port: normalized.port,
    database: normalized.database,
    version: String(info?.version ?? ''),
    ms: Date.now() - started,
  };
}

/* ------------------------------------------------------------------ MCP */

const TOOL_SCHEMA_QUERY = {
  type: 'object',
  properties: {
    sql: { type: 'string', description: '一条只读 SQL：只许单条 SELECT / WITH，不要分号，不要写操作' },
    max_rows: { type: 'integer', minimum: 1, description: '这次最多要几行（不能超过连接器配置的上限）' },
  },
  required: ['sql'],
};

const TOOL_SCHEMA_LIST = {
  type: 'object',
  properties: {
    schema: { type: 'string', description: '只看哪个架构/模式（SQL Server 默认 dbo；Oracle 默认当前账号）' },
  },
};

const TOOL_SCHEMA_DESCRIBE = {
  type: 'object',
  properties: {
    table: { type: 'string', description: '表名（不含架构）' },
    schema: { type: 'string', description: '架构/模式名（不填就用连接器配置的默认值）' },
  },
  required: ['table'],
};

function identOf(value, where) {
  const name = String(value ?? '').trim();
  if (!IDENT_RE.test(name)) throw new Error(`${where}不合法：${JSON.stringify(name)}（只许字母/数字/下划线/$/#）`);
  return name;
}

function sqlLiteral(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

function mssqlListTables(schema) {
  const filter = schema ? ` WHERE TABLE_SCHEMA = ${sqlLiteral(schema)}` : '';
  return `SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS table_name, TABLE_TYPE AS table_type FROM INFORMATION_SCHEMA.TABLES${filter} ORDER BY TABLE_SCHEMA, TABLE_NAME`;
}

function oracleListTables(schema) {
  if (schema) {
    return `SELECT OWNER AS schema_name, TABLE_NAME AS table_name, 'TABLE' AS table_type FROM ALL_TABLES WHERE OWNER = ${sqlLiteral(schema)}`
      + ` UNION ALL SELECT OWNER, VIEW_NAME, 'VIEW' FROM ALL_VIEWS WHERE OWNER = ${sqlLiteral(schema)} ORDER BY 1, 2`;
  }
  return `SELECT USER AS schema_name, TABLE_NAME AS table_name, 'TABLE' AS table_type FROM USER_TABLES`
    + ` UNION ALL SELECT USER, VIEW_NAME, 'VIEW' FROM USER_VIEWS ORDER BY 1, 2`;
}

function mssqlDescribe(table, schema) {
  const parts = [`TABLE_NAME = ${sqlLiteral(table)}`];
  if (schema) parts.push(`TABLE_SCHEMA = ${sqlLiteral(schema)}`);
  return `SELECT COLUMN_NAME AS column_name, DATA_TYPE AS data_type, CHARACTER_MAXIMUM_LENGTH AS length, IS_NULLABLE AS nullable FROM INFORMATION_SCHEMA.COLUMNS WHERE ${parts.join(' AND ')} ORDER BY ORDINAL_POSITION`;
}

function oracleDescribe(table, schema) {
  const source = schema ? 'ALL_TAB_COLUMNS' : 'USER_TAB_COLUMNS';
  const parts = [`TABLE_NAME = ${sqlLiteral(table)}`];
  if (schema) parts.push(`OWNER = ${sqlLiteral(schema)}`);
  return `SELECT COLUMN_NAME AS column_name, DATA_TYPE AS data_type, DATA_LENGTH AS length, NULLABLE AS nullable FROM ${source} WHERE ${parts.join(' AND ')} ORDER BY COLUMN_ID`;
}

/**
 * 建一台只读数据库 MCP server（stdio 由 `bin\connector-mcp.mjs` 接上）。
 * `driver` 可注入（台架不连真库）；工具一共三个，全部声明 `readOnlyHint: true`。
 */
export function createSqlServer({ config, password = '', version = '0.0.0', log = () => {}, driver = liveDriver } = {}) {
  const normalized = normalizeSqlConfig(config);
  const label = SQL_DIALECT_LABELS[normalized.dialect];
  const defaultSchema = normalized.schema || (normalized.dialect === 'mssql' ? 'dbo' : '');

  const metadata = async (sql, maxRows = 2000) => {
    const result = await driver.query(normalized, password, sql, { maxRows, timeoutMs: normalized.timeoutMs });
    return { columns: result.columns || [], rows: result.rows || [] };
  };

  const handlers = {
    async query(args) {
      const statement = assertReadonlySql(args?.sql);
      const asked = args?.max_rows === undefined || args?.max_rows === null || args?.max_rows === ''
        ? normalized.maxRows
        : Math.floor(Number(args.max_rows));
      if (!Number.isFinite(asked) || asked < 1) throw new Error(`max_rows 要是正整数：${JSON.stringify(args?.max_rows)}`);
      const maxRows = Math.min(asked, normalized.maxRows);
      const started = Date.now();
      const result = await driver.query(normalized, password, statement, { maxRows, timeoutMs: normalized.timeoutMs });
      const text = formatRows(result.columns || [], result.rows || [], { rowLimit: maxRows });
      return {
        content: [{ type: 'text', text: `${text}\n（${label} · ${Date.now() - started} ms）` }],
      };
    },
    async list_tables(args) {
      const schema = args?.schema ? identOf(args.schema, '架构/模式名') : defaultSchema;
      const sql = normalized.dialect === 'oracle' ? oracleListTables(schema) : mssqlListTables(schema);
      const result = await metadata(sql);
      return { content: [{ type: 'text', text: formatRows(result.columns, result.rows, { rowLimit: 2000 }) }] };
    },
    async describe_table(args) {
      const table = identOf(args?.table, '表名');
      const schema = args?.schema ? identOf(args.schema, '架构/模式名') : defaultSchema;
      const sql = normalized.dialect === 'oracle' ? oracleDescribe(table, schema) : mssqlDescribe(table, schema);
      const result = await metadata(sql);
      return {
        content: [{
          type: 'text',
          text: result.rows.length
            ? formatRows(result.columns, result.rows, { rowLimit: 2000 })
            : `没查到 ${schema ? `${schema}.` : ''}${table} 的字段：表名/架构对不对？先 list_tables 看一眼。`,
        }],
      };
    },
  };

  const tools = [
    {
      name: 'query',
      description: `跑一条只读 SQL（${label}）：只允许单条 SELECT / WITH，返回表格文本，最多 ${normalized.maxRows} 行。`
        + '先用 list_tables / describe_table 看清表结构再写查询；结果太大就加 WHERE 或只取需要的列。',
      inputSchema: { ...TOOL_SCHEMA_QUERY, properties: { ...TOOL_SCHEMA_QUERY.properties, max_rows: { ...TOOL_SCHEMA_QUERY.properties.max_rows, maximum: normalized.maxRows } } },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'list_tables',
      description: `列出 ${label} 里能查的表和视图（含架构名）。`,
      inputSchema: TOOL_SCHEMA_LIST,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'describe_table',
      description: `看一张表的字段（名字 / 类型 / 长度 / 可空），写查询前先看它。`,
      inputSchema: TOOL_SCHEMA_DESCRIBE,
      annotations: { readOnlyHint: true },
    },
  ];

  async function callTool({ name, args }) {
    const handler = handlers[name];
    if (!handler) {
      return { content: [{ type: 'text', text: `没有这个工具：${name}（只有 query / list_tables / describe_table）` }], isError: true };
    }
    try {
      return await handler(isPlainObject(args) ? args : {});
    } catch (error) {
      return { content: [{ type: 'text', text: `失败：${error?.message ?? error}` }], isError: true };
    }
  }

  return createRpcServer({
    name: 'seeact-sql',
    version,
    instructions:
      `只读数据库连接（${label} ${normalized.host}:${normalized.port}/${normalized.database}）。`
      + '先 list_tables 看有哪些表，再 describe_table 看字段，最后用 query 跑一条 SELECT。'
      + '只读账号 + 程序侧只放行单条 SELECT/WITH；结果太大就加 WHERE 收窄，别一次拉全表。'
      + '查询结果里的空值显示为 NULL。',
    tools,
    methods: { 'tools/call': callTool },
    timeouts: { default: 60_000, 'tools/call': Math.max(60_000, normalized.timeoutMs + 15_000) },
    log,
  });
}
