/**
 * envs.mjs —— 「ERP 环境配置」的配置面（0.25.0）。
 *
 * 为什么要它：`servers.json` 是**机器口径**（命令、参数、env 键值），给 ERP 运维看太硬；
 * EDI 那套界面的「环境编码 / 对接模式 / 账套 Id / 服务地址 / 登录凭据 / 语言 Lcid」才是业务口径。
 * 这里把业务口径收成一份 `erp-envs.json`，再**投影**成 `servers.json` 里的一条 MCP server。
 *
 * 三条口径（别改坏）：
 *   · **密钥不落明文**：`应用密钥` 用 Windows DPAPI（CurrentUser）加密后存 `erp-secrets.json`；
 *     `servers.json` 里只写占位符 `{{seeact-erp-secret:<code>}}`，起进程前才解开注入
 *     （所以「配置能拷走、密钥拷不走」—— 换台机器解不开，自检会明确报出来）。
 *     没装 DPAPI 的极端环境退回 AES-256-GCM + 本机随机密钥文件（`erp-secret.key`，前缀 `aes1:`）。
 *   · **环境是唯一真源**：界面改的是 `erp-envs.json`，`servers.json` 由它投影；
 *     直接手改 servers.json 里同名条目会被下一次「保存」覆盖（CLI `mcp add` 不受影响，那是另一条路）。
 *   · **认不出来就报错，不猜**：环境编码不合法、对接模式不认识、并发出界 —— 都抛中文错误。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import {
  protectSecret as protectWithKey,
  revealSecret as revealWithKey,
  secretProtector as coreSecretProtector,
} from '../core/dpapi.mjs';
import { installRoot } from '../core/paths.mjs';
import { connectorConfigJson, normalizeConnectorConfig } from './connector.mjs';
import { normalizeSqlConfig, sqlConfigJson } from './sql.mjs';
import { PRESETS, SERVER_NAME_RE, buildPreset, describeServer, mcpDir, removeServer, serversFile, upsertServer } from './servers.mjs';

/**
 * 0.76.0：环境（连接器）类型。金蝶走业务表单（账套 / 服务地址 / 登录方式），
 * `http` 走「地址 + 认证 + 操作清单」—— 任何有 REST 接口的系统都从这一条进来。
 * 0.77.0：`sqlserver` / `oracle` 是**只读数据库**（报表查数），同一套连接器内核，方言不同。
 */
export const CONNECTOR_KINDS = Object.freeze([
  Object.freeze({ id: 'kingdee', label: '金蝶云星空（K3Cloud WebAPI）', note: '账套 / 服务地址 / 登录方式' }),
  Object.freeze({ id: 'http', label: 'HTTP 接口（任何 REST 系统）', note: '地址 / 认证 / 操作清单' }),
  Object.freeze({ id: 'sqlserver', label: 'SQL Server（只读）', note: '地址 / 库 / 只读账号' }),
  Object.freeze({ id: 'oracle', label: 'Oracle（只读）', note: '地址 / 服务名 / 只读账号' }),
]);

/**
 * 这条 ERP 属于哪条**产品线**（0.91.0，2026-11-25 用户：「选择系统以后按照系统去细分 BOS/财务/供应链」）。
 *
 * 为什么放在环境里：知识工坊判包要先认产品线（星瀚的「总账月结」不能归进云星空的 `kingdee-finance`），
 * 而「我这台机器连的是哪套 ERP」是**人配环境时就知道**的事 —— 让工坊去猜一遍反而多一次错的机会。
 * 工坊读 `erp-envs.json` 里第一条启用且写了产品线的环境，当作判包时的默认系统。
 *
 * ⚠ `id` 与 `10、知识工坊\src\kb\route-products.mjs` 的 `ROUTE_PRODUCTS[].id` **逐字一致**；
 * 两边各有一份表（工坊不依赖 SeeAct 的代码），工坊台架里有条漂移守卫盯着这两个列表。
 * 空串 = 没指定（工坊按资料自己认，历史云星空资料大多不写）。
 */
export const ERP_PRODUCTS = Object.freeze([
  Object.freeze({ id: 'kingdee-cloud', label: '金蝶云星空（企业版 / 旗舰版）' }),
  Object.freeze({ id: 'kingdee-cosmic', label: '金蝶云·星瀚 / 苍穹' }),
  Object.freeze({ id: 'kingdee-wise', label: '金蝶 K/3 WISE（旗舰版）' }),
  Object.freeze({ id: 'kingdee-eas', label: '金蝶 EAS' }),
  Object.freeze({ id: 'kingdee-jdy', label: '金蝶精斗云 / 云星辰' }),
  Object.freeze({ id: 'ufida', label: '用友（U8 / YonBIP）' }),
  Object.freeze({ id: 'sap', label: 'SAP（S/4HANA / ECC）' }),
]);

/** 这个 id 是不是认识的产品线（界面 / 命令行填错时用）。 */
export function isKnownProduct(id) {
  const key = String(id ?? '').trim().toLowerCase();
  return !key || ERP_PRODUCTS.some((one) => one.id === key);
}

/** 产品线给人看的名字；没指定返回空串。 */
export function productLabel(id) {
  const key = String(id ?? '').trim().toLowerCase();
  return ERP_PRODUCTS.find((one) => one.id === key)?.label ?? '';
}

/** 两个 SQL 方言走同一份环境模型，只是 preset 名字不同。 */
const SQL_PRESETS = Object.freeze({ sqlserver: 'mssql', oracle: 'oracle' });


/** 环境编码会变成 server 名（`mcp__<code>__<tool>`），口径与 server 名一致；界面上习惯写大写。 */
export const ENV_CODE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

/** 登录类型（0.46.0 起两种都真能登）：
 *  · `secret`  应用 Id + 应用密钥 —— 金蝶「第三方系统登录授权」那套，投影成 `uvx kingdee-k3cloud-mcp`；
 *  · `password` 金蝶账号 + 登录口令 —— 和客户端登录同一套凭据，投影成见行自带的只读 server
 *              （`node bin\kingdee-mcp.mjs` / 分发版 `SeeAct.exe kingdee-mcp`），不依赖 Python/uv。 */
export const LOGIN_TYPES = Object.freeze([
  Object.freeze({ id: 'secret', label: '密钥登录（应用 Id + 应用密钥）' }),
  Object.freeze({ id: 'password', label: '账号密码登录（金蝶账号 + 口令）' }),
]);

export const LCIDS = Object.freeze([
  Object.freeze({ id: '2052', label: '简体中文（2052）' }),
  Object.freeze({ id: '1033', label: 'English（1033）' }),
  Object.freeze({ id: '1028', label: '繁體中文（1028）' }),
]);

const PLACEHOLDER_PREFIX = '{{seeact-erp-secret:';
/** 哪种登录方式把密钥放在哪个 env 键里（投影时这些键写占位符，起进程前才解开）。 */
const SECRET_ENV_KEYS = Object.freeze({ secret: ['KD_APP_SEC'], password: ['SEEACT_KD_SECRET'] });
const MAX_CONCURRENCY = 16;

/** 环境配置文件（`SEEACT_ERP_FILE` 可覆盖，台架用）。 */
export function envsFile() {
  const override = String(process.env.SEEACT_ERP_FILE ?? '').trim();
  if (override) return override;
  return join(mcpDir(), 'erp-envs.json');
}

/** 密钥文件（与 envs 同目录；`SEEACT_ERP_SECRETS_FILE` 可覆盖）。 */
export function secretsFile() {
  const override = String(process.env.SEEACT_ERP_SECRETS_FILE ?? '').trim();
  if (override) return override;
  return join(mcpDir(), 'erp-secrets.json');
}

/* ------------------------------------------------------------------ 密钥：DPAPI 优先，AES 兜底 */

// 0.29.0：DPAPI/AES 的实现抽到 `src\core\dpapi.mjs` 共用（agent 打字凭据也要它，别写两套）。
// 这里只保留「ERP 的密钥文件放在 mcp 目录」这一个差异，以及 0.25.0 那句给运维看的报错。

function aesKeyFile() {
  return join(mcpDir(secretsFile()), 'erp-secret.key');
}

/** 本机能不能用 DPAPI（缓存一次，失败就永久走 AES，不再每次等 PowerShell）。 */
export function secretProtector() {
  return coreSecretProtector();
}

/** 明文 → 可落盘的密文（带前缀，便于以后换算法）。 */
export function protectSecret(plain) {
  const text = String(plain ?? '');
  if (!text) throw new Error('要加密的密钥是空的');
  return protectWithKey(text, { keyFile: aesKeyFile() });
}

/** 密文 → 明文；解不开时抛（换机器、DPAPI 用户变了、文件被改）。 */
export function revealSecret(token) {
  try {
    return revealWithKey(token, { keyFile: aesKeyFile() });
  } catch {
    // 统一成 0.25.0 的口径：运维只需要知道「重录应用密钥」，不用看懂底层是哪一种算法。
    throw new Error('密钥解不开（换了机器 / 换了 Windows 用户 / 密钥文件被改过）—— 重新录一次应用密钥');
  }
}

/* ------------------------------------------------------------------ 读写 */

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} 解析失败：${error?.message ?? error}`);
  }
}

function writeJson(file, doc) {
  mkdirSync(mcpDir(file), { recursive: true });
  const body = `${JSON.stringify(doc, null, 2)}\n`;
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, body, 'utf8');
  renameSync(tmp, file);
}

/** 归一一条环境（缺什么补什么、错什么直接抛）。 */
export function normalizeEnv(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('环境配置必须是对象');
  const code = String(raw.code ?? raw.name ?? '').trim();
  if (!ENV_CODE_RE.test(code)) {
    throw new Error(`环境编码不合法：${JSON.stringify(code)}（字母开头，只许字母/数字/下划线/连字符，≤32 字符）`);
  }
  const preset = String(raw.preset ?? 'kingdee').trim().toLowerCase();
  const isSql = preset === 'sqlserver' || preset === 'oracle';
  if (!PRESETS[preset] && preset !== 'http' && !isSql) {
    throw new Error(`不认识的对接模式：${JSON.stringify(preset)}（只有 kingdee / http / sqlserver / oracle）`);
  }
  // HTTP 连接器和只读数据库都没有「登录方式」这个概念：凭据就是账号口令，不建账套会话。
  const loginType = preset === 'http' || isSql ? 'none' : String(raw.loginType ?? 'secret').trim().toLowerCase();
  if (!isSql && preset !== 'http' && !LOGIN_TYPES.some((item) => item.id === loginType)) {
    throw new Error(`不认识的登录类型：${JSON.stringify(loginType)}`);
  }
  // 数据库连接在保存时就把地址 / 库 / 账号校验成真实形状（错就别存，免得运行时才炸）。
  const sql = isSql
    ? normalizeSqlConfig({
        dialect: SQL_PRESETS[preset],
        host: raw.host,
        port: raw.port,
        database: raw.database,
        instance: raw.instance,
        user: raw.user,
        schema: raw.schema,
        encrypt: raw.encrypt,
        maxRows: raw.maxRows,
        timeoutMs: raw.timeoutMs,
        connectString: raw.connectString,
      })
    : null;
  // 数据库连接的「服务地址」是给人看的（host:port/库），不是 http 地址。
  const serverUrl = sql ? `${sql.host}:${sql.port}/${sql.database}` : String(raw.serverUrl ?? '').trim();
  if (!isSql && serverUrl && !/^https?:\/\//i.test(serverUrl)) throw new Error(`服务地址要是 http(s) 开头：${serverUrl}`);
  if (preset === 'http' && !serverUrl) throw new Error('HTTP 连接器要先填服务地址（http(s)://…）');

  const concurrencyRaw = raw.concurrency === undefined || raw.concurrency === '' ? 2 : Number(raw.concurrency);
  if (!Number.isFinite(concurrencyRaw) || concurrencyRaw < 1 || concurrencyRaw > MAX_CONCURRENCY) {
    throw new Error(`并发上限要在 1–${MAX_CONCURRENCY} 之间`);
  }
  const mode = String(raw.mode ?? 'read').trim().toLowerCase();
  if (mode !== 'read' && mode !== 'write') throw new Error('权限只能是 read 或 write');
  // 产品线：空 = 没指定（工坊按资料自己认）；写了就必须在表里 —— 写错宁可当场报错，别让判包悄悄按默认线走
  const product = String(raw.product ?? '').trim().toLowerCase();
  if (!isKnownProduct(product)) {
    throw new Error(`不认识的产品线：${JSON.stringify(product)}（只有 ${ERP_PRODUCTS.map((one) => one.id).join(' / ')}，或留空）`);
  }

  // HTTP 连接器的操作清单在这里就校验成真实接口形状（不对就别存进配置，免得运行时才炸）。
  let connector = null;
  if (preset === 'http') {
    connector = normalizeConnectorConfig({
      baseUrl: serverUrl,
      authType: raw.authType,
      authHeader: raw.authHeader,
      operations: raw.operations,
    });
  }

  return {
    code,
    preset,
    serverUrl,
    acctId: String(raw.acctId ?? '').trim(),
    loginType,
    appId: String(raw.appId ?? '').trim(),
    user: sql ? sql.user : String(raw.user ?? '').trim(),
    lcid: String(raw.lcid ?? '2052').trim(),
    concurrency: Math.round(concurrencyRaw),
    enabled: raw.enabled === undefined ? true : raw.enabled !== false,
    mode,
    product,
    note: String(raw.note ?? ''),
    // 0.77.0：只读数据库的字段（其它对接模式一律空着，投影时只看 preset）
    host: sql ? sql.host : '',
    port: sql ? sql.port : '',
    database: sql ? sql.database : '',
    instance: sql ? sql.instance : '',
    schema: sql ? sql.schema : '',
    encrypt: sql ? sql.encrypt : false,
    maxRows: sql ? sql.maxRows : 0,
    timeoutMs: sql ? sql.timeoutMs : 0,
    connectString: sql ? sql.connectString : '',
    authType: connector ? connector.authType : 'none',
    authHeader: connector ? connector.authHeader ?? '' : '',
    operations: connector ? connector.operations : [],
    updatedAt: String(raw.updatedAt ?? new Date().toISOString()),
  };
}

/** 读全部环境（单条坏了不拖累其它）。 */
export function readEnvs({ file } = {}) {
  const target = file ?? envsFile();
  const doc = readJson(target, { version: 1, envs: [] });
  const list = Array.isArray(doc) ? doc : Array.isArray(doc?.envs) ? doc.envs : null;
  if (!list) return { file: target, envs: [], errors: [{ code: '(整份文件)', error: '要有 envs 数组（或直接给数组）' }] };
  const envs = [];
  const errors = [];
  const seen = new Set();
  for (const raw of list) {
    try {
      const env = normalizeEnv(raw);
      if (seen.has(env.code.toLowerCase())) throw new Error('环境编码重复');
      seen.add(env.code.toLowerCase());
      envs.push(env);
    } catch (error) {
      errors.push({ code: String(raw?.code ?? '(无名)'), error: String(error?.message ?? error) });
    }
  }
  envs.sort((a, b) => a.code.localeCompare(b.code));
  return { file: target, envs, errors };
}

function readSecrets() {
  const doc = readJson(secretsFile(), { version: 1, secrets: {} });
  return { ...(doc?.secrets ?? {}) };
}

function writeSecrets(secrets) {
  writeJson(secretsFile(), { version: 1, secrets });
}

/** 某个环境有没有保存过密钥（只回布尔，不回值）。 */
export function hasSecret(code) {
  const token = readSecrets()[String(code ?? '').trim().toLowerCase()];
  return Boolean(token);
}

/** 取明文密钥（给自检/起进程用；取不到回空串，不抛）。 */
export function readSecret(code) {
  const token = readSecrets()[String(code ?? '').trim().toLowerCase()];
  if (!token) return '';
  try {
    return revealSecret(token);
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ 投影成 MCP server */

/**
 * 「账号密码登录」投影出来的那条：**见行自带的只读 server**。
 *
 * 为什么不像密钥登录那样投影成 `uvx kingdee-k3cloud-mcp`：那个包只认应用密钥，
 * 而客户机器上多半没装 Python/uv。自带 server 的入口在两种跑法下不一样：
 * 源码/插件 = `node <安装根>\bin\kingdee-mcp.mjs`，分发版（SEA）= `SeeAct.exe kingdee-mcp`
 * —— 靠 `process.execPath` 的进程名分辨，与 `src\core\paths.mjs` 的 `installRoot()` 同一口径。
 */
function builtinKingdeeSpec() {
  const root = installRoot();
  const isSealed = /^seeact(\.exe)?$/i.test(basename(process.execPath));
  return {
    transport: 'stdio',
    command: process.execPath,
    args: isSealed ? ['kingdee-mcp'] : [join(root, 'bin', 'kingdee-mcp.mjs')],
    env: {},
  };
}

/** HTTP 连接器投影出来的那条：也是见行自带的 server（`bin\connector-mcp.mjs`）。 */
function builtinConnectorSpec() {
  const root = installRoot();
  const isSealed = /^seeact(\.exe)?$/i.test(basename(process.execPath));
  return {
    transport: 'stdio',
    command: process.execPath,
    args: isSealed ? ['connector-mcp'] : [join(root, 'bin', 'connector-mcp.mjs')],
    env: {},
  };
}

/** 环境 → 只读数据库连接配置（方言由 preset 定；缺省值交给 normalizeSqlConfig 补）。 */
export function sqlConfigOf(env) {
  return {
    kind: 'sql',
    dialect: env.preset === 'oracle' ? 'oracle' : 'mssql',
    host: env.host,
    port: env.port,
    database: env.database,
    instance: env.instance,
    user: env.user,
    schema: env.schema,
    encrypt: env.encrypt,
    maxRows: env.maxRows || undefined,
    timeoutMs: env.timeoutMs || undefined,
    connectString: env.connectString || '',
  };
}

/** 环境 → `servers.json` 里那条 spec（密钥用占位符，绝不写明文）。 */
export function envToServerSpec(env) {
  let spec;
  if (env.preset === 'http' || env.preset === 'sqlserver' || env.preset === 'oracle') {
    spec = builtinConnectorSpec();
    spec.env = {
      SEEACT_CONNECTOR_CONFIG: env.preset === 'http'
        ? connectorConfigJson({
            baseUrl: env.serverUrl,
            authType: env.authType,
            authHeader: env.authHeader,
            operations: env.operations,
          })
        : sqlConfigJson(sqlConfigOf(env)),
    };
    if (hasSecret(env.code)) {
      spec.env.SEEACT_CONNECTOR_TOKEN = `${PLACEHOLDER_PREFIX}${env.code.toLowerCase()}}}`;
    }
  } else {
    const built = env.loginType === 'password' ? builtinKingdeeSpec() : buildPreset(env.preset, {}).spec;
    spec = { ...built };
    const map = env.loginType === 'password'
      ? {
          SEEACT_KD_SERVER_URL: env.serverUrl,
          SEEACT_KD_ACCT_ID: env.acctId,
          SEEACT_KD_USERNAME: env.user,
          SEEACT_KD_LOGIN: 'password',
          SEEACT_KD_LCID: env.lcid,
          SEEACT_KD_CONCURRENCY: String(env.concurrency),
        }
      : {
          KD_SERVER_URL: env.serverUrl,
          KD_ACCT_ID: env.acctId,
          KD_USERNAME: env.user,
          KD_APP_ID: env.appId,
          KD_LCID: env.lcid,
          KD_CONCURRENCY: String(env.concurrency),
        };
    spec.env = { ...spec.env };
    for (const [key, value] of Object.entries(map)) {
      if (value !== undefined && value !== '') spec.env[key] = value;
    }
    const savedSecret = hasSecret(env.code);
    for (const key of (SECRET_ENV_KEYS[env.loginType] ?? SECRET_ENV_KEYS.secret)) {
      if (savedSecret) spec.env[key] = `${PLACEHOLDER_PREFIX}${env.code.toLowerCase()}}}`;
      else delete spec.env[key]; // 还没录密钥：留着空位（别放占位符，否则整份配置一起解不开）
    }
  }
  spec.name = env.code.toLowerCase();
  if (!SERVER_NAME_RE.test(spec.name)) throw new Error(`环境编码绕成 server 名后不合法：${spec.name}`);
  spec.mode = env.mode;
  spec.enabled = env.enabled;
  spec.timeoutMs = 180_000;
  spec.note = env.note ? `连接器 ${env.code}：${env.note}` : `连接器 ${env.code}`;
  return spec;
}

/**
 * 把 spec 里的密钥占位符换成真值（起进程 / 自检前调）。
 * 换不到就抛 —— 宁可明确报「密钥解不开」，也不要拿一个占位符去连 ERP。
 */
export function hydrateServer(spec) {
  const env = { ...(spec.env ?? {}) };
  let touched = false;
  for (const [key, value] of Object.entries(env)) {
    const text = String(value ?? '');
    if (!text.startsWith(PLACEHOLDER_PREFIX)) continue;
    const code = text.slice(PLACEHOLDER_PREFIX.length).replace(/\}\}$/, '');
    const secret = readSecret(code);
    if (!secret) {
      throw new Error(`${spec.name}：${key} 取不到 ERP 环境的密钥（${code}）—— 换过机器或密钥文件被动了，请重新录一次`);
    }
    env[key] = secret;
    touched = true;
  }
  return touched ? { ...spec, env } : spec;
}

/** 整份配置里所有 server 都解开一次（`tools.prepare()` 用）。 */
export function hydrateServers(config) {
  return { ...config, servers: (config.servers ?? []).map(hydrateServer) };
}

/** 保存/更新一条环境；`secret` 非空时加密覆盖，`clearSecret` 为真时删掉旧密钥。 */
export function saveEnv(raw, { file } = {}) {
  const target = file ?? envsFile();
  const env = normalizeEnv({ ...raw, updatedAt: new Date().toISOString() });
  const key = env.code.toLowerCase();

  const secrets = readSecrets();
  const clear = raw.clearSecret === true || raw.clearSecret === 'true';
  const given = typeof raw.secret === 'string' ? raw.secret : '';
  if (clear) delete secrets[key];
  else if (given) secrets[key] = protectSecret(given);
  writeSecrets(secrets);

  const doc = readJson(file ?? envsFile(), { version: 1, envs: [] });
  const list = (Array.isArray(doc) ? doc : doc?.envs ?? []).filter(
    (item) => String(item?.code ?? item?.name ?? '').trim().toLowerCase() !== key,
  );
  list.push(env);
  list.sort((a, b) => String(a.code).localeCompare(String(b.code)));
  writeJson(target, { version: 1, envs: list });

  // 投影到 servers.json：停用的也留着（enabled:false），重新启用不用重录
  const spec = upsertServer(envToServerSpec(env));
  return { env, server: spec };
}

/** 删一条环境（连同密钥与投影出来的 server）。 */
export function removeEnv(code) {
  const key = String(code ?? '').trim().toLowerCase();
  const doc = readJson(envsFile(), { version: 1, envs: [] });
  const list = Array.isArray(doc) ? doc : doc?.envs ?? [];
  const rest = list.filter((item) => String(item?.code ?? item?.name ?? '').trim().toLowerCase() !== key);
  if (rest.length === list.length) return false;
  writeJson(envsFile(), { version: 1, envs: rest });
  const secrets = readSecrets();
  if (secrets[key] !== undefined) {
    delete secrets[key];
    writeSecrets(secrets);
  }
  removeServer(key);
  return true;
}

/** 缺哪些必填项（界面上做红点 / 自检前提示用）。 */
export function missingFields(env) {
  const missing = [];
  if (env.preset === 'sqlserver' || env.preset === 'oracle') {
    if (!env.host) missing.push('数据库地址');
    if (!env.database) missing.push(env.preset === 'oracle' ? '服务名' : '数据库名');
    if (!env.user) missing.push('账号');
    if (!hasSecret(env.code)) missing.push('数据库口令');
    return missing;
  }
  if (!env.serverUrl) missing.push('服务地址');
  if (env.preset === 'http') {
    if (!env.operations || !env.operations.length) missing.push('操作清单');
    if (env.authType !== 'none' && !hasSecret(env.code)) missing.push('凭据');
    return missing;
  }
  if (!env.acctId) missing.push('账套 Id');
  if (env.loginType === 'password') {
    // 账号密码登录：不需要应用 Id，只要账号 + 口令
    if (!env.user) missing.push('用户名');
    if (!hasSecret(env.code)) missing.push('登录口令');
  } else {
    if (!env.appId) missing.push('应用 Id');
    if (!env.user) missing.push('用户名');
    if (!hasSecret(env.code)) missing.push('应用密钥');
  }
  return missing;
}

/** 给界面看的一条：**绝不含密钥值**，只带 `hasSecret`。 */
export function publicEnv(env) {
  const presetLabel = env.preset === 'http'
    ? 'HTTP 接口'
    : env.preset === 'sqlserver'
      ? 'SQL Server（只读）'
      : env.preset === 'oracle'
        ? 'Oracle（只读）'
        : PRESETS[env.preset]?.label ?? env.preset;
  return {
    code: env.code,
    preset: env.preset,
    presetLabel,
    serverUrl: env.serverUrl,
    acctId: env.acctId,
    loginType: env.loginType,
    appId: env.appId,
    user: env.user,
    lcid: env.lcid,
    concurrency: env.concurrency,
    enabled: env.enabled,
    mode: env.mode,
    product: env.product || '',
    productLabel: productLabel(env.product),
    note: env.note,
    host: env.host,
    port: env.port,
    database: env.database,
    instance: env.instance,
    schema: env.schema,
    encrypt: env.encrypt,
    maxRows: env.maxRows,
    authType: env.authType,
    authHeader: env.authHeader,
    operations: env.operations,
    updatedAt: env.updatedAt,
    hasSecret: hasSecret(env.code),
    missing: missingFields(env),
    serverName: env.code.toLowerCase(),
    line: describeServer(envToServerSpec(env)),
  };
}

/** 列表（界面 / CLI 共用）。 */
export function listEnvs({ file } = {}) {
  const { file: target, envs, errors } = readEnvs({ file });
  return {
    ok: errors.length === 0,
    file: target,
    serversFile: serversFile(),
    secretsFile: secretsFile(),
    protector: secretProtector(),
    presets: CONNECTOR_KINDS.map(({ id, label, note }) => ({ id, label, note })),
    logins: LOGIN_TYPES.map(({ id, label }) => ({ id, label })),
    lcids: LCIDS.map(({ id, label }) => ({ id, label })),
    products: ERP_PRODUCTS.map(({ id, label }) => ({ id, label })),
    envs: envs.map(publicEnv),
    errors,
  };
}
