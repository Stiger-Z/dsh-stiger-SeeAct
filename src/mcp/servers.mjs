/**
 * servers.mjs —— ERP / 外部 MCP 接入的**配置面**（0.23.0 · D）。
 *
 * 为什么要它：EDI 那套「金蝶云星空 MCP」是手写进 DSH 的 `cordis.patch.yml` 的 —— 换台机器就得再摸一遍 YAML，
 * 凭据还得塞在别人的配置文件里。见行自己也要能连 ERP（用接口查单建单，比点 GUI 快且可复核），
 * 所以把「连哪个 MCP、怎么连、能不能写」收成一份自己的配置：`<状态目录>\mcp\servers.json`。
 *
 * 三条口径（别改坏）：
 *   · **默认只读**（`mode: "read"`）：写类工具默认**根本不暴露**给模型 —— 这是「不保存不提交」的部分机制化。
 *     要写，得人显式把某个 server 的 mode 改成 `write`；那时再叠审批层（B）。
 *   · **凭据只在本地**：整份文件在状态目录（`%LOCALAPPDATA%\SeeAct` / 安装目录 `data\`），不进仓库、不进包；
 *     给人看的时候走 `maskServer()`，env / headers / url 里的密钥一律打码。
 *   · **认不出来就报错，不猜**：缺命令、名字不合法、`${VAR}` 没值 —— 都直接抛清楚的中文错误。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { stateDir } from '../license/license.mjs';

/** server 名会进工具名（`mcp__<server>__<tool>`），所以只许字母数字下划线连字符。 */
export const SERVER_NAME_RE = /^[a-z][a-z0-9_-]{0,30}$/i;
export const SERVER_MODES = Object.freeze(['read', 'write']);
const SECRET_KEY_RE = /(sec|secret|token|pass|pwd|key|credential|auth)/i;
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_TIMEOUT_MS = 600_000;

/** 配置目录（`file` 传了就取它所在目录，主要给台架隔离用）。 */
export function mcpDir(file) {
  return file ? dirname(file) : join(stateDir(), 'mcp');
}

/** 配置文件路径：`SEEACT_MCP_FILE` 可覆盖（台架 / 多套 ERP 环境）。 */
export function serversFile() {
  const override = String(process.env.SEEACT_MCP_FILE ?? '').trim();
  if (override) return override;
  return join(mcpDir(), 'servers.json');
}

/** 展开 `${VAR}`：ERP 凭据常写成引用本机环境变量，免得配置文件里落明文。 */
export function expandVars(value) {
  return String(value ?? '').replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name) => {
    const got = process.env[name];
    if (got === undefined || got === '') throw new Error(`环境变量 ${name} 没有值（配置里写了 ${whole}）`);
    return got;
  });
}

function asStringMap(raw, field, name) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${name} 的 ${field} 必须是对象（键值对）`);
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    out[String(key)] = expandVars(value);
  }
  return out;
}

function clampTimeout(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.round(ms)));
}

/**
 * 归一一条 server 配置（缺什么补什么、错什么直接抛）。
 * @returns {{name:string, transport:'stdio'|'http', command?:string, args:string[], env:object, cwd?:string,
 *            url?:string, headers:object, mode:'read'|'write', enabled:boolean, timeoutMs:number, note?:string}}
 */
export function normalizeServer(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('server 配置必须是对象');
  const name = String(raw.name ?? '').trim();
  if (!SERVER_NAME_RE.test(name)) throw new Error(`server 名不合法：${JSON.stringify(name)}（只许字母开头的字母/数字/下划线/连字符，≤31 字符）`);

  const command = raw.command === undefined ? undefined : String(raw.command).trim();
  const url = raw.url === undefined ? undefined : String(raw.url).trim();
  const transport = String(raw.transport ?? (command ? 'stdio' : url ? 'http' : '')).trim();
  if (transport !== 'stdio' && transport !== 'http') throw new Error(`${name}：transport 只能是 stdio 或 http（或给出 command / url）`);
  if (transport === 'stdio' && !command) throw new Error(`${name}：stdio 需要 command（如 uvx / node）`);
  if (transport === 'http' && !/^https?:\/\//i.test(url ?? '')) throw new Error(`${name}：http 需要 http(s) 的 url`);

  const args = raw.args === undefined ? [] : raw.args;
  if (!Array.isArray(args) || args.some((a) => typeof a === 'number' ? false : typeof a !== 'string')) {
    throw new Error(`${name}：args 必须是字符串数组`);
  }

  const mode = String(raw.mode ?? 'read').trim().toLowerCase();
  if (!SERVER_MODES.includes(mode)) throw new Error(`${name}：mode 只能是 read 或 write（默认 read）`);

  return {
    name,
    transport,
    command: transport === 'stdio' ? command : undefined,
    args: args.map((a) => String(a)),
    env: asStringMap(raw.env, 'env', name),
    cwd: raw.cwd ? String(raw.cwd) : undefined,
    url: transport === 'http' ? url : undefined,
    headers: asStringMap(raw.headers, 'headers', name),
  mode,
  enabled: raw.enabled === undefined ? true : raw.enabled !== false,
  // 按需加载（B3 · 2026-12-14）：接进来的 server 动辄几十上百个工具，全塞进上下文每一步都在付钱。
  // 打开它只暴露两颗门工具（list_tools / call_tool），工具名与参数由模型自己问 —— 见 host.mjs `lazySession()`。
  lazy: raw.lazy === undefined ? false : raw.lazy === true || String(raw.lazy).trim() === '1' || String(raw.lazy).trim().toLowerCase() === 'true',
  timeoutMs: clampTimeout(raw.timeoutMs),
  note: raw.note ? String(raw.note) : undefined,
};
}

/**
 * 读配置。单个条目坏了**不拖累其它条目**：errors 里带上名字与原因，调用方决定是警告还是失败。
 * @returns {{file:string, servers:object[], errors:Array<{name:string,error:string}>}}
 */
export function readServers({ file } = {}) {
  const target = file ?? serversFile();
  if (!existsSync(target)) return { file: target, servers: [], errors: [] };
  let doc;
  try {
    doc = JSON.parse(readFileSync(target, 'utf8'));
  } catch (error) {
    return { file: target, servers: [], errors: [{ name: '(整份文件)', error: `解析失败：${error?.message ?? error}` }] };
  }
  const list = Array.isArray(doc) ? doc : Array.isArray(doc?.servers) ? doc.servers : null;
  if (!list) return { file: target, servers: [], errors: [{ name: '(整份文件)', error: '要有 servers 数组（或直接给数组）' }] };
  const servers = [];
  const errors = [];
  const seen = new Set();
  for (const raw of list) {
    try {
      const spec = normalizeServer(raw);
      if (seen.has(spec.name.toLowerCase())) throw new Error('server 名重复');
      seen.add(spec.name.toLowerCase());
      servers.push(spec);
    } catch (error) {
      errors.push({ name: String(raw?.name ?? '(无名)'), error: String(error?.message ?? error) });
    }
  }
  return { file: target, servers, errors };
}

function writeDoc(file, servers) {
  mkdirSync(mcpDir(file), { recursive: true });
  const body = `${JSON.stringify({ version: 1, servers }, null, 2)}\n`;
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, body, 'utf8');
  renameSync(tmp, file);
}

/**
 * 加/改一条 server（同名覆盖）。返回归一后的配置。
 * @param {object} raw
 * @param {{file?:string}} [options]
 */
export function upsertServer(raw, { file } = {}) {
  const target = file ?? serversFile();
  const spec = normalizeServer(raw);
  const { servers } = readServers({ file: target });
  const rest = servers.filter((item) => item.name.toLowerCase() !== spec.name.toLowerCase());
  rest.push(spec);
  rest.sort((a, b) => a.name.localeCompare(b.name));
  writeDoc(target, rest);
  return spec;
}

/** 删一条 server；不存在返回 false。 */
export function removeServer(name, { file } = {}) {
  const target = file ?? serversFile();
  const { servers } = readServers({ file: target });
  const wanted = String(name ?? '').trim().toLowerCase();
  const rest = servers.filter((item) => item.name.toLowerCase() !== wanted);
  if (rest.length === servers.length) return false;
  writeDoc(target, rest);
  return true;
}

/** 打码：env / headers 里像密钥的键、url 里的 user:pass、命令里的 `--token=xxx` 都换成 ***。 */
export function maskServer(spec) {
  const maskMap = (map) => {
    const out = {};
    for (const [key, value] of Object.entries(map ?? {})) {
      out[key] = SECRET_KEY_RE.test(key) ? '***' : String(value).length > 120 ? `${String(value).slice(0, 120)}…` : value;
    }
    return out;
  };
  const maskUrl = (url) => String(url ?? '').replace(/\/\/([^/@\s]+)@/, '//***@');
  const maskArgs = (args) => args.map((arg) => (/^--?(?:token|key|secret|password)=/i.test(arg) ? arg.replace(/=.*/, '=***') : arg));
  return {
    ...spec,
    env: maskMap(spec.env),
    headers: maskMap(spec.headers),
    url: spec.url ? maskUrl(spec.url) : spec.url,
    args: maskArgs(spec.args ?? []),
  };
}

/** trace / 日志用：把参数里像密钥的字段打码，长文本截断。 */
export function redactArgs(args, { limit = 80 } = {}) {
  const out = {};
  for (const [key, value] of Object.entries(args ?? {})) {
    if (SECRET_KEY_RE.test(key)) {
      out[key] = '***';
      continue;
    }
    if (typeof value === 'string') {
      out[key] = value.length > limit ? `${value.slice(0, limit)}…` : value;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** 给人看的一行摘要（CLI / 界面共用）。 */
export function describeServer(spec, { tools = null } = {}) {
  const masked = maskServer(spec);
  const how = spec.transport === 'stdio' ? [masked.command, ...masked.args].join(' ') : masked.url;
  const toolPart = tools === null ? '' : ` · ${tools} 个工具`;
  const lazyPart = spec.lazy ? ' · 按需（只给 list_tools / call_tool）' : '';
  return `${spec.name}${spec.enabled ? '' : '（停用）'} · ${spec.mode}${lazyPart} · ${how}${toolPart}`;
}

/**
 * 常见系统的接入预设 —— **CLI 与界面共用这一份**（0.23.2 起）。
 * 各写一套的结果就是「界面里连上了、命令行连不上」这种没法解释的偏差。
 *
 * `build(env)` 返回 `{spec, missing}`：`missing` 是真正缺的凭据（有默认值的键不算缺）。
 */
export const PRESETS = Object.freeze({
  kingdee: Object.freeze({
    id: 'kingdee',
    label: '金蝶云星空（K3Cloud WebAPI）',
    note: '需要本机有 uv（uvx 自动拉 kingdee-k3cloud-mcp）；凭据读 KD_* 环境变量',
    build(env = process.env) {
      const wanted = ['KD_SERVER_URL', 'KD_ACCT_ID', 'KD_USERNAME', 'KD_APP_ID', 'KD_APP_SEC', 'KD_LCID'];
      const found = {};
      for (const key of wanted) {
        const value = env[key];
        if (value !== undefined && value !== '') found[key] = value;
      }
      const spec = {
        name: 'kingdee',
        transport: 'stdio',
        command: 'uvx',
        args: ['kingdee-k3cloud-mcp'],
        env: {
          KD_SERVER_URL: found.KD_SERVER_URL ?? 'http://localhost/k3cloud',
          KD_LCID: found.KD_LCID ?? '2052',
          ...found,
        },
        mode: 'read',
        timeoutMs: 180000,
        note: '金蝶云星空（K3Cloud WebAPI）',
      };
      const missing = wanted.filter((key) => spec.env[key] === undefined || spec.env[key] === '');
      return { spec, missing };
    },
  }),

  // 飞书 / 钉钉（B3 · 2026-12-14）：官方与社区都发了 MCP server，工具动辄几十上百 —— 所以默认按需加载。
  // 命令与参数名照各自 README（lark-mcp 读 APP_ID/APP_SECRET，dingtalk-mcp 读 DINGTALK_Client_ID/…），
  // 凭据一律走 env，别写进 args（`-s yyy` 那种会原样出现在界面「命令行」那一行）。
  feishu: Object.freeze({
    id: 'feishu',
    label: '飞书 / Lark（文档 · 消息 · 日历）',
    note: '需要本机有 Node（npx 自动拉 @larksuiteoapi/lark-mcp）；凭据读 LARK_APP_ID / LARK_APP_SECRET',
    build(env = process.env) {
      const found = {};
      for (const key of ['LARK_APP_ID', 'LARK_APP_SECRET', 'LARK_DOMAIN']) {
        const value = env[key];
        if (value !== undefined && value !== '') found[key] = value;
      }
      const spec = {
        name: 'feishu',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@larksuiteoapi/lark-mcp', 'mcp'],
        env: {
          APP_ID: found.LARK_APP_ID ?? '',
          APP_SECRET: found.LARK_APP_SECRET ?? '',
          LARK_DOMAIN: found.LARK_DOMAIN ?? 'https://open.feishu.cn',
        },
        mode: 'read',
        lazy: true,
        timeoutMs: 180000,
        note: '飞书 / Lark（文档 · 消息 · 日历）',
      };
      const missing = ['APP_ID', 'APP_SECRET'].filter((key) => spec.env[key] === '');
      return { spec, missing };
    },
  }),

  dingtalk: Object.freeze({
    id: 'dingtalk',
    label: '钉钉（通讯录 · 消息 · 待办 · 日程）',
    note: '需要本机有 Node（npx 自动拉 dingtalk-mcp）；凭据读 DINGTALK_CLIENT_ID / DINGTALK_CLIENT_SECRET',
    build(env = process.env) {
      const found = {};
      for (const key of ['DINGTALK_CLIENT_ID', 'DINGTALK_CLIENT_SECRET', 'DINGTALK_PROFILES']) {
        const value = env[key];
        if (value !== undefined && value !== '') found[key] = value;
      }
      const spec = {
        name: 'dingtalk',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'dingtalk-mcp@latest'],
        env: {
          DINGTALK_Client_ID: found.DINGTALK_CLIENT_ID ?? '',
          DINGTALK_Client_Secret: found.DINGTALK_CLIENT_SECRET ?? '',
          ...(found.DINGTALK_PROFILES ? { ACTIVE_PROFILES: found.DINGTALK_PROFILES } : {}),
        },
        mode: 'read',
        lazy: true,
        timeoutMs: 180000,
        note: '钉钉（通讯录 · 消息 · 待办 · 日程）',
      };
      const missing = ['DINGTALK_Client_ID', 'DINGTALK_Client_Secret'].filter((key) => spec.env[key] === '');
      return { spec, missing };
    },
  }),
});

/** 预设列表（界面下拉用；不含函数）。 */
export function listPresets() {
  return Object.values(PRESETS).map(({ id, label, note }) => ({ id, label, note }));
}

/** 按 id 造一条预设配置；不认识的 id 直接抛（不猜）。 */
export function buildPreset(id, env = process.env) {
  const preset = PRESETS[String(id ?? '').trim().toLowerCase()];
  if (!preset) throw new Error(`不认识的预设：${JSON.stringify(id)}（只有 ${Object.keys(PRESETS).join(' / ')}）`);
  return preset.build(env);
}
