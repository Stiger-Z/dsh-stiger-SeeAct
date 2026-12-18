/**
 * connector.mjs —— 「自定义连接器（HTTP）」的共用内核（0.76.0 系统集成）。
 *
 * 为什么要有它：见行已经是 MCP 客户端，但 MCP server 是**代码** —— 客户现场的系统
 * （自研、二开代理接口、边缘 ERP）大多没有现成 server，让人写一个不现实。
 * 这个文件把「任何 REST 接口」收成一份**声明式配置**（地址 + 认证 + 操作清单），
 * 再在 `bin\connector-mcp.mjs` 里编译成 MCP 工具：模型看到的仍是 `mcp__<环境>__<操作>`，
 * 只读闸 / 审批 / 密钥打码全部照旧，一行不用改。
 *
 * 三条口径（别改坏）：
 *   · **默认只读**：`readonly` 缺省按方法判（GET/HEAD 读，其余写）；写工具在装载阶段就被滤掉。
 *   · **凭据只在内存**：配置里**没有**密钥；`SEEACT_CONNECTOR_TOKEN` 由投影写占位符、起进程前解开。
 *   · **认不出来就报错，不猜**：方法、路径、参数类型、操作名都按白名单校验。
 */
import { createRpcServer } from './rpc.mjs';

/** 操作名会进工具名（`mcp__<环境>__<操作>`），只许字母开头。 */
export const OPERATION_NAME_RE = /^[a-z][a-z0-9_-]{0,40}$/i;
export const AUTH_TYPES = Object.freeze(['none', 'bearer', 'basic', 'apikey']);
export const HTTP_METHODS = Object.freeze(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const PARAM_TYPES = new Set(['string', 'number', 'integer', 'boolean']);
const MAX_OPERATIONS = 40;
const MAX_CONFIG_CHARS = 24_000;
const MAX_TEXT = 20_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** 一个参数声明：`{name, type, required, description}`。 */
export function normalizeParam(raw, where) {
  if (!isPlainObject(raw)) throw new Error(`${where} 的参数必须是对象：${JSON.stringify(raw)}`);
  const name = String(raw.name ?? '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
    throw new Error(`${where} 参数名不合法：${JSON.stringify(name)}（字母/下划线开头，只许字母数字下划线）`);
  }
  const type = String(raw.type ?? 'string').trim().toLowerCase();
  if (!PARAM_TYPES.has(type)) throw new Error(`${where} 参数 ${name} 的类型只能是 string / number / integer / boolean`);
  return {
    name,
    type,
    required: raw.required === true,
    description: String(raw.description ?? '').slice(0, 200),
  };
}

/** 一条操作：`{name, method, path, description, query[], body[], pathVars[], readonly}`。 */
export function normalizeOperation(raw, index = 0) {
  const where = `第 ${index + 1} 个操作`;
  if (!isPlainObject(raw)) throw new Error(`${where} 必须是对象`);
  const name = String(raw.name ?? '').trim();
  if (!OPERATION_NAME_RE.test(name)) {
    throw new Error(`${where} 的操作名不合法：${JSON.stringify(name)}（字母开头，只许字母/数字/下划线/连字符，≤41 字符）`);
  }
  const method = String(raw.method ?? 'GET').trim().toUpperCase();
  if (!HTTP_METHODS.includes(method)) throw new Error(`${where}（${name}）的方法只能是 ${HTTP_METHODS.join(' / ')}`);
  const path = String(raw.path ?? '').trim();
  if (!/^\/[^\s]*$/.test(path)) throw new Error(`${where}（${name}）的路径要以 / 开头：${JSON.stringify(path)}`);

  const names = new Set();
  const collect = (list, field) => {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) throw new Error(`${where}（${name}）的 ${field} 必须是数组`);
    return list.map((item, i) => {
      const param = normalizeParam(item, `${where}（${name}）${field}[${i}]`);
      if (names.has(param.name)) throw new Error(`${where}（${name}）参数重名：${param.name}`);
      names.add(param.name);
      return param;
    });
  };
  const query = collect(raw.query, 'query');
  const body = collect(raw.body, 'body');
  const pathVars = collect(raw.pathVars, 'pathVars');
  // 路径里的 {x} 必须都声明过，声明过的也必须真在路径里（两个方向都查，免得少填一个悄悄丢掉）
  const inPath = new Set([...path.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]));
  for (const key of inPath) {
    if (!pathVars.some((param) => param.name === key)) {
      throw new Error(`${where}（${name}）路径里有 {${key}}，但 pathVars 没声明它`);
    }
  }
  for (const param of pathVars) {
    if (!inPath.has(param.name)) throw new Error(`${where}（${name}）pathVars 声明了 ${param.name}，但路径里没有 {${param.name}}`);
    if (param.type !== 'string') param.type = 'string'; // 路径参数一律按字符串编码
    param.required = true;
  }
  if (method === 'GET' && body.length) throw new Error(`${where}（${name}）是 GET，不该有 body 参数（改成 query）`);

  return {
    name,
    method,
    path,
    description: String(raw.description ?? '').slice(0, 300),
    query,
    body,
    pathVars,
    readonly: raw.readonly === undefined ? (method === 'GET' || method === 'HEAD') : raw.readonly !== false,
  };
}

/**
 * 归一一份连接器配置。
 * @returns {{baseUrl:string, authType:string, authHeader:string, operations:object[]}}
 */
export function normalizeConnectorConfig(raw) {
  if (!isPlainObject(raw)) throw new Error('连接器配置必须是对象');
  const baseUrl = String(raw.baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error(`服务地址要是 http(s) 开头：${JSON.stringify(baseUrl)}`);
  const authType = String(raw.authType ?? 'none').trim().toLowerCase();
  if (!AUTH_TYPES.includes(authType)) throw new Error(`认证方式只能是 ${AUTH_TYPES.join(' / ')}`);
  const authHeader = String(raw.authHeader ?? 'X-API-Key').trim();
  if (authType === 'apikey' && !HEADER_NAME_RE.test(authHeader)) throw new Error(`API Key 的请求头名不合法：${JSON.stringify(authHeader)}`);

  const list = Array.isArray(raw.operations) ? raw.operations : null;
  if (!list || !list.length) throw new Error('至少要登记一个操作（operations 数组）');
  if (list.length > MAX_OPERATIONS) throw new Error(`操作最多 ${MAX_OPERATIONS} 个（每个操作都会变成一个工具，太多会撑爆提示词）`);
  const operations = list.map((item, i) => normalizeOperation(item, i));
  const seen = new Set();
  for (const op of operations) {
    const key = op.name.toLowerCase();
    if (seen.has(key)) throw new Error(`操作名重复：${op.name}`);
    seen.add(key);
  }
  const config = { baseUrl, authType, authHeader: authType === 'apikey' ? authHeader : undefined, operations };
  if (JSON.stringify(config).length > MAX_CONFIG_CHARS) throw new Error(`连接器配置太大（超过 ${MAX_CONFIG_CHARS} 字符）：操作拆少一点`);
  return config;
}

/** 配置 → 投影用的 JSON（不含任何凭据）。 */
export function connectorConfigJson(config) {
  return JSON.stringify({
    baseUrl: config.baseUrl,
    authType: config.authType,
    authHeader: config.authHeader,
    operations: config.operations,
  });
}

/** 认证头（token 只在内存里；没有 token 就明确报，不静默发匿名请求）。 */
export function resolveAuthHeader(config, token) {
  if (config.authType === 'none') return { name: '', value: '' };
  const secret = String(token ?? '');
  if (!secret) throw new Error(`这个连接器要凭据（${config.authType}），但本机没有解开它 —— 在「系统集成」里重新录一次`);
  if (config.authType === 'bearer') return { name: 'Authorization', value: `Bearer ${secret}` };
  if (config.authType === 'basic') {
    if (!secret.includes(':')) throw new Error('basic 认证的凭据要写成「用户名:口令」');
    return { name: 'Authorization', value: `Basic ${Buffer.from(secret, 'utf8').toString('base64')}` };
  }
  return { name: config.authHeader || 'X-API-Key', value: secret };
}

/** 公开给模型看的参数表（JSON Schema）。 */
export function inputSchemaOf(op) {
  const properties = {};
  const required = [];
  for (const param of [...op.pathVars, ...op.query, ...op.body]) {
    properties[param.name] = {
      type: param.type,
      description: param.description || (param.type === 'integer' ? '整数' : ''),
    };
    if (param.required) required.push(param.name);
  }
  if (!Object.keys(properties).length) return { type: 'object', properties: {} };
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}

function stringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** 回执截断：超长要让人知道怎么收窄，别读半张表还以为读完了。 */
function clamp(text) {
  const body = String(text ?? '');
  if (body.length <= MAX_TEXT) return body;
  return `${body.slice(0, MAX_TEXT)}\n…（回执 ${body.length} 字符，超上限截断了：把 query 条件写得更窄，或让接口少返回一些字段）`;
}

/**
 * 真正发一次请求（纯函数，台架直接调，不经过 MCP）。
 * @returns {Promise<{status:number, ok:boolean, text:string}>}
 */
export async function callOperation(config, token, op, args = {}, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const input = isPlainObject(args) ? args : {};
  let path = op.path;
  for (const param of op.pathVars) {
    const value = input[param.name];
    if (value === undefined || value === null || value === '') throw new Error(`缺路径参数 ${param.name}（接口地址里的 {${param.name}}）`);
    path = path.split(`{${param.name}}`).join(encodeURIComponent(String(value)));
  }
  const url = new URL(`${config.baseUrl}${path}`);
  for (const param of op.query) {
    const value = input[param.name];
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(param.name, String(value));
  }
  const body = {};
  let hasBody = false;
  for (const param of op.body) {
    const value = input[param.name];
    if (value === undefined || value === null) continue;
    body[param.name] = value;
    hasBody = true;
  }
  for (const param of [...op.query, ...op.body]) {
    if (param.required && (input[param.name] === undefined || input[param.name] === null || input[param.name] === '')) {
      throw new Error(`缺参数 ${param.name}`);
    }
  }

  const headers = {};
  const auth = resolveAuthHeader(config, token);
  if (auth.name) headers[auth.name] = auth.value;
  if (hasBody) headers['Content-Type'] = 'application/json';

  let response;
  try {
    response = await fetchImpl(url, {
      method: op.method,
      headers,
      body: hasBody ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new Error(`接口 ${timeoutMs / 1000} 秒没回：${op.method} ${url.pathname}`);
    throw new Error(`连不上 ${config.baseUrl}：${error?.message ?? error}（地址、端口、内网/VPN 先查一遍）`);
  }
  const text = await response.text();
  return { status: response.status, ok: response.ok, text };
}

/**
 * 建一台连接器 MCP server（stdio 由 `bin\connector-mcp.mjs` 接上，台架直接喂行）。
 */
export function createConnectorServer({ config, token = '', version = '0.0.0', log = () => {}, fetchImpl = globalThis.fetch } = {}) {
  const normalized = normalizeConnectorConfig(config);
  const handlers = {};
  const tools = normalized.operations.map((op) => {
    handlers[op.name] = async (args) => {
      const result = await callOperation(normalized, token, op, args, { fetchImpl });
      if (!result.ok) {
        return { content: [{ type: 'text', text: `HTTP ${result.status}（${op.method} ${op.path}）：${clamp(result.text.slice(0, 4000)) || '（空回执）'}` }], isError: true };
      }
      let body = result.text;
      try {
        body = stringify(JSON.parse(result.text));
      } catch {
        // 不是 JSON 就原样交回（CSV / HTML / 纯文本都见过）
      }
      return { content: [{ type: 'text', text: clamp(body) }] };
    };
    return {
      name: op.name,
      description: `${op.description || op.name}（${op.method} ${op.path}）${op.readonly ? ' · 只读' : ' · 会改数据'}`,
      inputSchema: inputSchemaOf(op),
      // MCP 标准的只读标注（0.76.0）：操作名是人起的（query_orders / price_lookup …），
      // 光靠名字正则猜读写会猜错，这里把**声明**交出去，装载阶段按它决定只读模式露不露。
      annotations: { readOnlyHint: op.readonly === true },
    };
  });

  async function callTool({ name, args }) {
    const handler = handlers[name];
    if (!handler) {
      return { content: [{ type: 'text', text: `没有这个操作：${name}（只有 ${Object.keys(handlers).join(' / ')}）` }], isError: true };
    }
    try {
      return await handler(isPlainObject(args) ? args : {});
    } catch (error) {
      return { content: [{ type: 'text', text: `失败：${error?.message ?? error}` }], isError: true };
    }
  }

  return createRpcServer({
    name: 'seeact-connector',
    version,
    instructions:
      '自定义 HTTP 连接器：把登记的 REST 操作当工具用。只读操作可以随意查；写操作会改对方系统，先问人。'
      + '参数按工具自己的 inputSchema 给，别自己拼 URL。',
    tools,
    methods: { 'tools/call': callTool },
    timeouts: { default: 60_000, 'tools/call': 120_000 },
    log,
  });
}
