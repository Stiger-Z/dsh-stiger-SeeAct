/**
 * http-common.mjs —— 管理接口（`/admin/*`）与使用者账号接口（`/auth/*`）共用的 HTTP 骨架。
 *
 * 只收拢同形的传输细节：JSON 请求体读取、Bearer 解析、路由分发、认证档位调度与错误响应。
 * 两面的命名空间隔离、凭据校验与传输边界仍由各自模块决定：
 *   · 管理面只认管理员令牌 / 管理会话 / 受限改密凭据；
 *   · 数据面只认使用者会话 / 受限改密凭据，管理员凭据明确拒绝；
 *   · 管理面未知 KbError 落到 500，数据面未知 KbError 按 400；
 *   · 管理面多一道本机传输边界。
 */
import { KbError } from '../kb/pack.mjs';

/** 管理接口与数据面共用的 JSON 请求体上限。 */
export const JSON_MAX_BYTES = 1024 * 1024;

export const str = (value) => String(value ?? '').trim();

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

/**
 * 服务端 KB 错误码 → HTTP 状态码（服务端唯一来源）。
 * 工坊 service.mjs 是独立程序，固定中文与状态由 10、知识工坊/tools/check-kb-error-status.mjs 对齐核对。
 */
export const KB_STATUS_BY_CODE = Object.freeze({
  KB_BAD_ARGS: 400,
  KB_BAD_REQUEST: 400,
  KB_UNAUTHORIZED: 401,
  KB_BAD_CREDENTIALS: 401,
  KB_BAD_CURRENT_PASSWORD: 401,
  KB_SESSION_EXPIRED: 401,
  KB_SESSION_REVOKED: 401,
  KB_FORBIDDEN: 403,
  KB_ADMIN_LOCAL_ONLY: 403,
  KB_ADMIN_HTTPS_REQUIRED: 403,
  KB_ADMIN_BAD_FORWARDED: 400,
  KB_ACCOUNT_DISABLED: 403,
  KB_CHANGE_ONLY: 403,
  KB_BAD_PASSWORD: 400,
  KB_PASSWORD_MISMATCH: 400,
  KB_BAD_ZIP: 400,
  KB_LAST_ADMIN: 409,
  KB_NOT_FOUND: 404,
  KB_TENANT_NOT_FOUND: 404,
  KB_METHOD_NOT_ALLOWED: 405,
  KB_UNSIGNED: 422,
  KB_BAD_SIG: 422,
  KB_BAD_MANIFEST: 422,
  KB_NO_MANIFEST: 422,
  KB_NO_SCENES: 422,
  KB_BAD_SCENE: 422,
  KB_EMPTY: 422,
  KB_NOT_READY: 503,
  KB_NOT_INITIALIZED: 503,
});

/**
 * 数据面（`/auth/*`）沿用的错误码子集（与重构前一致）：这些码按
 * `KB_STATUS_BY_CODE` 取状态，其余 KbError 仍按 400。状态值从唯一表派生，
 * 不另写一份数字；管理面则使用完整的 `KB_STATUS_BY_CODE`。
 */
const USER_STATUS_CODES = new Set([
  'KB_BAD_ARGS',
  'KB_BAD_REQUEST',
  'KB_BAD_CREDENTIALS',
  'KB_BAD_CURRENT_PASSWORD',
  'KB_UNAUTHORIZED',
  'KB_SESSION_EXPIRED',
  'KB_SESSION_REVOKED',
  'KB_ACCOUNT_DISABLED',
  'KB_CHANGE_ONLY',
  'KB_FORBIDDEN',
  'KB_BAD_PASSWORD',
  'KB_PASSWORD_MISMATCH',
  'KB_NOT_FOUND',
  'KB_METHOD_NOT_ALLOWED',
  'KB_NOT_READY',
  'KB_NOT_INITIALIZED',
]);
export const USER_STATUS_BY_CODE = Object.freeze(
  Object.fromEntries(Object.entries(KB_STATUS_BY_CODE).filter(([code]) => USER_STATUS_CODES.has(code))),
);

export function sendJson(res, status, payload, headers = {}) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(body);
}

/** 原样输出附件（CSV 模板）；不走 JSON 包装。 */
export function sendRaw(res, { contentType, filename, body }) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const buffer = Buffer.from(body, 'utf8');
  res.writeHead(200, {
    'content-type': contentType,
    'content-disposition': `attachment; filename="${filename}"`,
    'content-length': buffer.length,
    'cache-control': 'no-store',
  });
  res.end(buffer);
}

export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        chunks.length = 0;
        reject(new HttpError(413, 'KB_BAD_REQUEST', `请求体超过上限 ${limit} 字节`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

export async function readJsonObject(req, label) {
  const raw = await readBody(req, JSON_MAX_BYTES);
  if (!raw.length) throw new HttpError(400, 'KB_BAD_ARGS', `${label} 要带 JSON 请求体`);
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'KB_BAD_REQUEST', '请求体不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'KB_BAD_REQUEST', '请求体要是 JSON 对象');
  }
  return parsed;
}

export function requireField(body, name) {
  const value = str(body?.[name]);
  if (!value) throw new HttpError(400, 'KB_BAD_ARGS', `缺 ${name}`);
  return value;
}

/** 口令类字段不 trim、不回显；只检查是不是非空字符串。 */
export function requireSecret(body, name) {
  const value = body?.[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpError(400, 'KB_BAD_ARGS', `缺 ${name}`);
  }
  return value;
}

export function requireQuery(url, name) {
  const value = str(url.searchParams.get(name));
  if (!value) throw new HttpError(400, 'KB_BAD_ARGS', `缺查询参数 ${name}`);
  return value;
}

export function bearerOf(req) {
  const match = /^Bearer\s+(.+)$/i.exec(str(req.headers?.authorization));
  return match ? match[1] : '';
}

/**
 * 会话失败 reason → 错误（全服务唯一一处定义）。
 * 过期、吊销、停用、仅可改密、无效五类判定分开；三入口各自保留既有文案与状态码：
 *   admin —— 管理接口（`/admin/*`）
 *   user  —— 使用者账号接口（`/auth/*`）
 *   mcp   —— MCP 取用入口（`/mcp`）
 */
const SESSION_FAILURE = Object.freeze({
  expired: Object.freeze({
    status: 401,
    code: 'KB_SESSION_EXPIRED',
    messages: Object.freeze({ admin: '登录已过期，请重新登录', user: '登录已过期，请重新登录', mcp: '登录已过期，请重新登录' }),
  }),
  revoked: Object.freeze({
    status: 401,
    code: 'KB_SESSION_REVOKED',
    messages: Object.freeze({ admin: '会话已失效，请重新登录', user: '会话已退出或被撤销，请重新登录', mcp: '会话已退出或被撤销，请重新登录' }),
  }),
  disabled: Object.freeze({
    status: 403,
    code: 'KB_ACCOUNT_DISABLED',
    messages: Object.freeze({ admin: '账号已停用', user: '账号已停用', mcp: '账号已停用' }),
  }),
  change_only: Object.freeze({
    status: 403,
    code: 'KB_CHANGE_ONLY',
    messages: Object.freeze({ admin: '请先设置新密码', user: '请先设置新密码', mcp: '请先设置新密码' }),
  }),
  invalid: Object.freeze({
    status: 401,
    code: 'KB_UNAUTHORIZED',
    messages: Object.freeze({ admin: '登录已失效，请重新登录', user: '会话凭据无效或已退出', mcp: '会话凭据无效或已退出' }),
  }),
});

/** 把 verifyAdminSession / verifyUserSession 的 reason 翻成对应入口的错误。 */
export function sessionFailure(reason, surface) {
  const rule = SESSION_FAILURE[reason] ?? SESSION_FAILURE.invalid;
  return { status: rule.status, code: rule.code, message: rule.messages[surface] };
}

/**
 * 按 ACCESS 表把公开 / 受保护路由分给各面的凭据校验。
 * 默认档由各面给定（管理面默认 admin，数据面默认 session-only），凭据实现留在各自模块。
 */
export function authorizeByAccess(req, dataDir, pathname, { access, defaultKind, handlers }) {
  const kind = access[pathname] ?? defaultKind;
  if (kind === 'public') return null;
  return handlers[kind](req, dataDir);
}

/**
 * 同形 HTTP 路由骨架：URL 解析 → 传输前置检查 → 路由查找 → 认证 → 方法检查 → 处理器 → 错误分流。
 * 未知 KbError 的去向由各面给定（管理面只发已知码、其余 500；数据面未知码按 400）。
 */
export function createHttpHandler({
  apiLabel,
  routes,
  authorize,
  precheck = () => {},
  resolveDir = (value) => value,
  kbErrorStatus,
  logPrefix,
}) {
  return async function handle(req, res, { dataDir, log = () => {} } = {}) {
    try {
      const place = resolveDir(dataDir);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      precheck(req, place);
      const route = routes[url.pathname];
      if (!route) throw new HttpError(404, 'KB_NOT_FOUND', `${apiLabel}没有 ${url.pathname}`);
      const credential = authorize(req, place, url.pathname);
      const handler = route[req.method];
      if (!handler) {
        throw new HttpError(
          405,
          'KB_METHOD_NOT_ALLOWED',
          `${apiLabel} ${url.pathname} 不支持 ${req.method}（支持 ${Object.keys(route).join(' / ')}）`,
        );
      }
      const result = await handler({ req, url, dataDir: place, credential });
      if (result && result.raw && typeof result.raw.body === 'string') {
        sendRaw(res, result.raw);
        return;
      }
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { ok: false, code: error.code, message: error.message });
        return;
      }
      if (error instanceof KbError) {
        const status = kbErrorStatus(error.code);
        if (status) {
          sendJson(res, status, { ok: false, code: error.code, message: error.message });
          return;
        }
      }
      log(`${logPrefix}${error?.stack ?? error}`);
      sendJson(res, 500, { ok: false, code: 'KB_INTERNAL', message: '服务端内部错误' });
    }
  };
}
