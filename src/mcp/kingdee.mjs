/**
 * kingdee.mjs —— 见行自带的「金蝶云星空 ERP」MCP server（0.46.0）。
 *
 * 为什么自己写一个，而不用 `uvx kingdee-k3cloud-mcp`：
 * 那个包**只认应用 Id + 应用密钥**（KV 里的 `KD_APP_SEC`），而客户最熟的登录方式是
 * 「账套 + 用户名 + 密码」——和云星空客户端登录窗一模一样。金蝶的 `ValidateUser`
 * 这条路只有自己实现才能走通；顺便也免了客户机上装 Python / uv 的麻烦。
 *
 * 守住的几条：
 *   · **只读**：这里只挂查询/看单/看字段四个工具，一个写操作都没有（save/submit/audit 不进来，
 *     要写请用「密钥登录」那种环境配 `uvx` 的包，或者直接走金蝶客户端）；
 *   · **凭据不进日志、不进回执**：口令只在内存里，`whoami` 只回账套/用户/登录方式；
 *   · **失败说人话**：网络错、会话丢、金蝶业务错都翻成中文，附上金蝶原话；
 *   · **不猜字段**：查不到就让模型先 `query_metadata`，别硬编 FBillNo 撞运气。
 *
 * 传输层（分帧 / 握手 / 生命周期）复用 `src\mcp\rpc.mjs`，与 `seeact-mcp` 同一份实现。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createK3Session, DEFAULT_LIMIT, MAX_LIMIT } from './k3cloud.mjs';
import { createRpcServer } from './rpc.mjs';
import { installRoot } from '../core/paths.mjs';

/** serverInfo.name（客户端在工具名前缀里看到的就是它）。 */
export const SERVER_NAME = 'seeact-kingdee';

/** 单条回执的正文上限（超了截断并说清怎么缩小范围；别把整张单的明细灌进上下文）。 */
const MAX_TEXT = 20_000;

/** 环境变量前缀：投影 servers.json 时写的就是这几个键（`secret` 那格放占位符，起进程前才解开）。 */
export const ENV_KEYS = Object.freeze({
  serverUrl: 'SEEACT_KD_SERVER_URL',
  acctId: 'SEEACT_KD_ACCT_ID',
  user: 'SEEACT_KD_USERNAME',
  loginType: 'SEEACT_KD_LOGIN',
  appId: 'SEEACT_KD_APP_ID',
  secret: 'SEEACT_KD_SECRET',
  lcid: 'SEEACT_KD_LCID',
  concurrency: 'SEEACT_KD_CONCURRENCY',
});

/**
 * 从环境变量读连接参数（`bin\kingdee-mcp.mjs` 与台架都走这里）。
 * 缺项一次性列全 —— 起不来的时候要让人一眼看出该补哪几个格子。
 */
export function readConfig(env = process.env) {
  const pick = (key) => String(env[key] ?? '').trim();
  // 默认「账号密码」：客户手里最常见的就是金蝶账号 + 口令，这条路要填的格子最少。
  // 投影出来的环境一定显式带 SEEACT_KD_LOGIN，所以这个默认值只影响人手跑 --check 的时候。
  const loginType = (pick(ENV_KEYS.loginType) || 'password').toLowerCase();
  const config = {
    serverUrl: pick(ENV_KEYS.serverUrl),
    acctId: pick(ENV_KEYS.acctId),
    user: pick(ENV_KEYS.user),
    loginType: loginType === 'password' ? 'password' : 'secret',
    appId: pick(ENV_KEYS.appId),
    secret: String(env[ENV_KEYS.secret] ?? ''),
    lcid: Number(pick(ENV_KEYS.lcid)) || 2052,
  };
  const missing = [];
  if (!config.serverUrl) missing.push(`服务地址（${ENV_KEYS.serverUrl}）`);
  if (!config.acctId) missing.push(`账套 Id（${ENV_KEYS.acctId}）`);
  if (!config.user) missing.push(`用户名（${ENV_KEYS.user}）`);
  if (config.loginType === 'secret' && !config.appId) missing.push(`应用 Id（${ENV_KEYS.appId}）`);
  if (!config.secret) missing.push(config.loginType === 'password' ? `登录口令（${ENV_KEYS.secret}）` : `应用密钥（${ENV_KEYS.secret}）`);
  if (missing.length) {
    const hint = config.loginType === 'secret'
      ? ''
      : `（现在按「账号密码登录」算；要走应用 Id + 密钥，加 SEEACT_KD_LOGIN=secret）`;
    throw new Error(`金蝶环境没配齐，缺：${missing.join('、')}。在界面「系统集成」里补齐，或 \`seeact erp save\` 的时候一起给。${hint}`);
  }
  return config;
}

/** 文本回执：超长截断并说清怎么收窄（别让模型读半张单还以为读完了）。 */
export function clampReply(text) {
  const body = String(text ?? '');
  if (body.length <= MAX_TEXT) return body;
  return `${body.slice(0, MAX_TEXT)}\n…（回执 ${body.length} 字符，超上限截断了：把 fieldKeys 收窄、加 filterString、或把 limit 调小再看）`;
}

const FORM_ID_HINT = 'FormId 是金蝶的单据/基础资料标识，如 `SAL_SaleOrder`（销售订单）、`BD_MATERIAL`（物料）、`BD_Customer`（客户）；不知道就先 `query_metadata`。';

/** 四个只读工具 + 一个自我介绍（同样不含凭据）。 */
export function buildTools(config = {}) {
  const loginText = config.loginType === 'password' ? '账号密码登录' : '应用密钥登录';
  const where = config.acctId || config.user
    ? `账套 ${config.acctId} · 用户 ${config.user} · ${loginText}`
    : '尚未配置金蝶凭据（在连接器的「连接」里填好服务地址 / 账套 Id / 用户名 / 口令后可用）';
  return [
    {
      name: 'query_bill',
      description: `只读查询金蝶单据/基础资料，返回二维数组（列序＝fieldKeys 的顺序）。当前环境：${where}。${FORM_ID_HINT} 字段名要 F 前缀；filterString 用金蝶语法，字符串值加单引号（如 FDate>='2026-01-01'）。limit 默认 ${DEFAULT_LIMIT}、最多 ${MAX_LIMIT}。`,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: '单据标识，如 SAL_SaleOrder' },
          fieldKeys: { type: 'string', description: '要哪些字段，逗号分隔，如 FBillNo,FDate,FQty' },
          filterString: { type: 'string', description: '过滤条件（金蝶语法），可空' },
          orderString: { type: 'string', description: '排序，如 FDate DESC，可空' },
          topRowCount: { type: 'integer', description: '取前 N 行（0 = 不限，默认 0）' },
          startRow: { type: 'integer', description: '从第几行开始（分页用，默认 0）' },
          limit: { type: 'integer', description: `这次最多取多少行（默认 ${DEFAULT_LIMIT}，上限 ${MAX_LIMIT}）` },
        },
        required: ['formId', 'fieldKeys'],
      },
    },
    {
      name: 'query_bill_json',
      description: `和 query_bill 一样是只读查询，但每行是一个以字段名为键的对象（读起来更直接，也更容易挑字段）。当前环境：${where}。`,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: '单据标识，如 BD_MATERIAL' },
          fieldKeys: { type: 'string', description: '要哪些字段，逗号分隔' },
          filterString: { type: 'string', description: '过滤条件（金蝶语法），可空' },
          orderString: { type: 'string', description: '排序，可空' },
          topRowCount: { type: 'integer', description: '取前 N 行（0 = 不限）' },
          startRow: { type: 'integer', description: '起始行，默认 0' },
          limit: { type: 'integer', description: `最多多少行（默认 ${DEFAULT_LIMIT}）` },
        },
        required: ['formId', 'fieldKeys'],
      },
    },
    {
      name: 'view_bill',
      description: `看一张单的完整内容（只读）。给编号或内码其中一个。当前环境：${where}。`,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: '单据标识，如 SAL_SaleOrder' },
          number: { type: 'string', description: '单据编号（BillNo）' },
          id: { type: 'string', description: '内码（FID），与编号二选一' },
        },
        required: ['formId'],
      },
    },
    {
      name: 'query_metadata',
      description: `看一张单有哪些字段（只读）。不知道字段名时先调这个，别猜。返回金蝶原样的字段清单结构，可能较大：要挑着看。当前环境：${where}。`,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: '单据标识，如 SAL_SaleOrder' },
        },
        required: ['formId'],
      },
    },
    {
      name: 'whoami',
      description: `当前连的是哪个金蝶环境（服务地址 / 账套 / 用户 / 登录方式）。只读，不含口令。`,
      inputSchema: { type: 'object', properties: {} },
    },
  ];
}

/** 工具名 → 实现（返回纯文本；抛错的话由 `tools/call` 包成 isError）。 */
export function buildHandlers(session, config) {
  return {
    async query_bill(args = {}) {
      const rows = await session.query(args);
      return clampReply(JSON.stringify(rows));
    },
    async query_bill_json(args = {}) {
      const rows = await session.query(args);
      const keys = String(args.fieldKeys ?? '').split(',').map((one) => one.trim()).filter(Boolean);
      const objects = rows.map((row) => {
        const out = {};
        keys.forEach((key, index) => { out[key] = row[index] ?? null; });
        return out;
      });
      return clampReply(JSON.stringify(objects));
    },
    async view_bill(args = {}) {
      const data = await session.view(args);
      return clampReply(JSON.stringify(data, null, 2));
    },
    async query_metadata(args = {}) {
      const data = await session.metadata(args);
      return clampReply(JSON.stringify(data, null, 2));
    },
    async whoami() {
      const info = session.info;
      const lines = [
        `服务地址：${session.base}`,
        `账套：${info?.acctName || config.acctId}（${config.acctId}）`,
        `用户：${info?.userName || config.user}`,
        `登录方式：${session.mode === 'password' ? '账号密码登录' : '应用密钥登录'}`,
        '权限：只读（这个 server 没有写操作）',
      ];
      return lines.join('\n');
    },
  };
}

/** 读包内版本（别在两处写死）。 */
function readVersion() {
  try {
    return JSON.parse(readFileSync(join(installRoot(), 'package.json'), 'utf8')).version ?? '0.0.0';
  } catch {
    // 单 exe（SEA）里没有 package.json，退回构建时烤进去的那份（与 bin\mcp.mjs 同一口径）。
    return typeof __SEEACT_VERSION__ === 'string' ? __SEEACT_VERSION__ : '0.0.0';
  }
}

/**
 * 建一台金蝶 MCP server（不碰进程：stdio 由 `bin\kingdee-mcp.mjs` 接上，台架直接喂行）。
 *
 * @param {object}   [options]
 * @param {object}   [options.env]      读配置用的环境变量（台架用它指到假金蝶）
 * @param {string}   [options.version]  serverInfo.version
 * @param {Function} [options.log]      日志出口（默认 stderr —— stdout 只许协议帧）
 */
export function createKingdeeServer({ env = process.env, version = readVersion(), log } = {}) {
  const config = readConfig(env);
  const session = createK3Session(config);
  const handlers = buildHandlers(session, config);

  async function callTool({ name, args }) {
    const handler = handlers[name];
    if (!handler) {
      return { content: [{ type: 'text', text: `没有这个工具：${name}（只有 ${Object.keys(handlers).join(' / ')}）` }], isError: true };
    }
    try {
      const text = await handler(args);
      return { content: [{ type: 'text', text: clampReply(text) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `失败：${error?.message ?? error}` }], isError: true };
    }
  }

  return createRpcServer({
    name: SERVER_NAME,
    version,
    instructions:
      '金蝶云星空 ERP（只读）：query_bill / query_bill_json / view_bill / query_metadata / whoami。'
      + '查数是只读的；不知道字段名先 query_metadata。写单据不在这里，别拿它当万能接口。',
    tools: buildTools(config),
    methods: { 'tools/call': callTool },
    timeouts: { default: 60_000, 'tools/call': 120_000 },
    log,
  });
}
