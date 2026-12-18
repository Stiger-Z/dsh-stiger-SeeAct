/**
 * admin-http.mjs —— 管理 HTTP 接口（`/admin/*`）。
 *
 * 与命令行管理子命令同一效果：发布、回滚、撤下、令牌管理、授权与撤销、列出包 / 令牌 / 授权。
 * 默认只允许本机（回环地址）访问；来自非本机地址的请求一律拒绝。
 * 跨机管理要在 data 目录的 config.json 里显式开启 allowRemoteAdmin，并带
 * `Authorization: Bearer <管理员令牌>`（数据目录 admin.json 里只存管理员令牌的 sha256 哈希）。
 * 管理接口的响应与错误都不含任何令牌的哈希或明文（创建令牌的成功响应除外，明文只显示这一次）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KbError } from '../kb/pack.mjs';
import {
  addRoleMember,
  createToken,
  grantPack,
  listGrants,
  listTokens,
  removeRoleMember,
  revokePack,
  revokeToken,
  verifyAdminToken,
} from './auth.mjs';
import {
  listPackages,
  publishPackage,
  readConfig,
  resolveDataDir,
  rollbackPackage,
  withdrawPackage,
} from './store.mjs';

/** 管理接口的 JSON 请求体上限。 */
export const ADMIN_JSON_MAX_BYTES = 1024 * 1024;
/** 管理接口发布上传的 zip 上限。 */
export const ADMIN_ZIP_MAX_BYTES = 64 * 1024 * 1024;

const str = (value) => String(value ?? '').trim();

class AdminHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'AdminHttpError';
    this.status = status;
    this.code = code;
  }
}

function isLoopbackIPv4(address) {
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  return Boolean(match) && match.slice(1).every((part) => Number(part) <= 255);
}

/** 回环地址（IPv4 127/8、IPv6 ::1、IPv4-mapped IPv6）。 */
export function isLoopbackAddress(address) {
  const value = str(address).toLowerCase();
  if (!value) return false;
  if (value === '::1' || value === '0:0:0:0:0:0:0:1') return true;
  if (value.startsWith('::ffff:')) return isLoopbackIPv4(value.slice(7));
  return isLoopbackIPv4(value);
}

/** 浏览器请求的 Origin 是否属于本机（无 Origin 的非浏览器请求放行；`null` / 畸形 Origin 不放行）。 */
function isLoopbackOrigin(req) {
  const origin = str(req.headers?.origin);
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || isLoopbackAddress(host);
  } catch {
    return false;
  }
}

const STATUS_BY_CODE = Object.freeze({
  KB_BAD_ARGS: 400,
  KB_BAD_REQUEST: 400,
  KB_UNAUTHORIZED: 401,
  KB_FORBIDDEN: 403,
  KB_ADMIN_LOCAL_ONLY: 403,
  KB_NOT_FOUND: 404,
  KB_TENANT_NOT_FOUND: 404,
  KB_METHOD_NOT_ALLOWED: 405,
  KB_UNSIGNED: 422,
  KB_BAD_SIG: 422,
  KB_BAD_MANIFEST: 422,
  KB_NO_MANIFEST: 422,
  KB_NOT_READY: 503,
});

function sendAdminJson(res, status, payload, headers = {}) {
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

function readAdminBody(req, limit) {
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
        reject(new AdminHttpError(413, 'KB_BAD_REQUEST', `请求体超过上限 ${limit} 字节`));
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

async function readJsonObject(req, label) {
  const raw = await readAdminBody(req, ADMIN_JSON_MAX_BYTES);
  if (!raw.length) throw new AdminHttpError(400, 'KB_BAD_ARGS', `${label} 要带 JSON 请求体`);
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new AdminHttpError(400, 'KB_BAD_REQUEST', '请求体不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AdminHttpError(400, 'KB_BAD_REQUEST', '请求体要是 JSON 对象');
  }
  return parsed;
}

function requireField(body, name) {
  const value = str(body?.[name]);
  if (!value) throw new AdminHttpError(400, 'KB_BAD_ARGS', `缺 ${name}`);
  return value;
}

function requireQuery(url, name) {
  const value = str(url.searchParams.get(name));
  if (!value) throw new AdminHttpError(400, 'KB_BAD_ARGS', `缺查询参数 ${name}`);
  return value;
}

/** 访问边界：本机放行；非本机必须显式开启跨机管理，且管理员令牌正确。 */
function checkAdminAccess(req, dataDir) {
  // 本机浏览器页面若带着外站 Origin，不能借用「本机免令牌」：按跨机规则校验，防 CSRF / DNS 重绑定。
  if (isLoopbackAddress(req.socket?.remoteAddress) && isLoopbackOrigin(req)) return;
  const config = readConfig(dataDir);
  if (!config.allowRemoteAdmin) {
    throw new AdminHttpError(
      403,
      'KB_ADMIN_LOCAL_ONLY',
      '管理接口默认只允许本机访问；要跨机管理，请在服务端 config.json 里把 allowRemoteAdmin 设为 true，并带 Authorization: Bearer <管理员令牌>',
    );
  }
  const match = /^Bearer\s+(.+)$/i.exec(str(req.headers?.authorization));
  if (!match || !verifyAdminToken(dataDir, match[1])) {
    throw new AdminHttpError(401, 'KB_UNAUTHORIZED', '跨机管理需要正确的管理员令牌（Authorization: Bearer <管理员令牌>）');
  }
}

async function publishRoute({ req, dataDir }) {
  const body = await readAdminBody(req, ADMIN_ZIP_MAX_BYTES);
  if (!body.length) throw new AdminHttpError(400, 'KB_BAD_ARGS', 'publish 要带 zip 文件内容（请求体为 zip 二进制）');
  const work = mkdtempSync(join(tmpdir(), 'seeact-kb-publish-'));
  const file = join(work, 'package.zip');
  try {
    writeFileSync(file, body);
    return publishPackage(dataDir, file);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function rollbackRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'rollback');
  const pack = requireField(body, 'pack');
  const to = str(body.to ?? body.version);
  if (!to) throw new AdminHttpError(400, 'KB_BAD_ARGS', '缺 to（回滚目标版本）');
  return rollbackPackage(dataDir, pack, to);
}

async function withdrawRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'withdraw');
  const pack = requireField(body, 'pack');
  return withdrawPackage(dataDir, pack);
}

async function tokenAddRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'token/add');
  const tenant = requireField(body, 'tenant');
  const user = requireField(body, 'user');
  return createToken(dataDir, { tenant, user, label: str(body.label) });
}

async function tokenRevokeRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'token/revoke');
  const tenant = requireField(body, 'tenant');
  const id = requireField(body, 'id');
  return revokeToken(dataDir, { tenant, id });
}

async function grantRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'grant');
  const tenant = requireField(body, 'tenant');
  const pack = requireField(body, 'pack');
  return grantPack(dataDir, { tenant, pack, user: str(body.user), role: str(body.role) });
}

async function revokeRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'revoke');
  const tenant = requireField(body, 'tenant');
  const pack = requireField(body, 'pack');
  return revokePack(dataDir, { tenant, pack, user: str(body.user), role: str(body.role) });
}

async function roleAddRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'role/add');
  const tenant = requireField(body, 'tenant');
  const role = requireField(body, 'role');
  const user = requireField(body, 'user');
  return addRoleMember(dataDir, { tenant, role, user });
}

async function roleRemoveRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'role/remove');
  const tenant = requireField(body, 'tenant');
  const role = requireField(body, 'role');
  const user = requireField(body, 'user');
  return removeRoleMember(dataDir, { tenant, role, user });
}

const ROUTES = Object.freeze({
  '/admin/packs': {
    GET: async ({ dataDir }) => ({ packs: listPackages(dataDir) }),
  },
  '/admin/publish': {
    POST: publishRoute,
  },
  '/admin/rollback': {
    POST: rollbackRoute,
  },
  '/admin/withdraw': {
    POST: withdrawRoute,
  },
  '/admin/tokens': {
    GET: async ({ url, dataDir }) => listTokens(dataDir, requireQuery(url, 'tenant')),
  },
  '/admin/token/add': {
    POST: tokenAddRoute,
  },
  '/admin/token/revoke': {
    POST: tokenRevokeRoute,
  },
  '/admin/grants': {
    GET: async ({ url, dataDir }) => listGrants(dataDir, requireQuery(url, 'tenant')),
  },
  '/admin/grant': {
    POST: grantRoute,
  },
  '/admin/revoke': {
    POST: revokeRoute,
  },
  '/admin/role/add': {
    POST: roleAddRoute,
  },
  '/admin/role/remove': {
    POST: roleRemoveRoute,
  },
});

export async function handleAdminRequest(req, res, { dataDir, log = () => {} } = {}) {
  try {
    const place = resolveDataDir(dataDir);
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    checkAdminAccess(req, place);
    const route = ROUTES[url.pathname];
    if (!route) throw new AdminHttpError(404, 'KB_NOT_FOUND', `管理接口没有 ${url.pathname}`);
    const handler = route[req.method];
    if (!handler) {
      throw new AdminHttpError(
        405,
        'KB_METHOD_NOT_ALLOWED',
        `管理接口 ${url.pathname} 不支持 ${req.method}（支持 ${Object.keys(route).join(' / ')}）`,
      );
    }
    const result = await handler({ req, url, dataDir: place });
    sendAdminJson(res, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof AdminHttpError) {
      sendAdminJson(res, error.status, { ok: false, code: error.code, message: error.message });
      return;
    }
    if (error instanceof KbError) {
      const status = STATUS_BY_CODE[error.code];
      if (status) {
        sendAdminJson(res, status, { ok: false, code: error.code, message: error.message });
        return;
      }
    }
    log(`kb-mcp 管理接口内部错误：${error?.stack ?? error}`);
    sendAdminJson(res, 500, { ok: false, code: 'KB_INTERNAL', message: '服务端内部错误' });
  }
}
