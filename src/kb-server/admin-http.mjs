/**
 * admin-http.mjs —— 管理 HTTP 接口（`/admin/*`）。
 *
 * 与命令行管理子命令同一效果：发布、回滚、撤下、删除已撤下的包、令牌管理、授权与撤销、列出包 / 令牌 / 授权。
 * 传输边界：默认只收本机（回环地址且 Origin 也是本机）请求；跨机必须在 data 目录的 config.json 里
 * 显式开启 allowRemoteAdmin，并配置网络监听。跨机管理必须经过登记在 trustedProxies 里的可信反向代理
 * 使用 HTTPS（服务本身不终止 TLS）；来源按 socket 地址 + 可信代理送来的转发头判定，不可信来源伪造
 * 转发头无效，可信代理后真实来源为外机时即使 socket 落在回环也按跨机处理。开关与可信代理每次请求实时读。
 * 认证边界：所有管理操作都要带管理员会话（kbas_）或程序化管理员令牌（kba_），不再本机免认证；
 * 登录 / 状态 / 测试连接是公开端点，但仍受传输边界约束。改密 / 退出另认受限的改密凭据（kbcp_）。
 * 数据目录只存管理员令牌与管理会话的 sha256 哈希，管理员口令只存加盐慢哈希。
 * 响应与错误都不含任何口令、令牌的哈希或明文（创建令牌的成功响应除外，明文只显示这一次）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveAuthorizationUser } from './authorization-subjects.mjs';
import {
  addRoleMember,
  bindToken,
  createRole,
  createToken,
  disableToken,
  grantPack,
  listGrants,
  listTokens,
  migrationReport,
  removeRoleMember,
  revokePack,
  revokePackGrants,
  revokeToken,
  verifyAdminToken,
} from './auth.mjs';
import {
  KB_SERVICE_VERSION,
  changeAdminPassword,
  createAdminAccount,
  isServiceInitialized,
  listAdmins,
  loginAdmin,
  logoutAdminSession,
  resetAdminPassword,
  serviceOverview,
  setAdminDisabled,
  testAdminAccount,
  verifyAdminSession,
} from './accounts.mjs';
import { queryAudit } from './audit.mjs';
import {
  HttpError,
  JSON_MAX_BYTES,
  KB_STATUS_BY_CODE,
  authorizeByAccess,
  bearerOf,
  createHttpHandler,
  readBody,
  readJsonObject,
  requireField,
  requireQuery,
  requireSecret,
  sessionFailure,
  str,
} from './http-common.mjs';
import {
  deletePackage,
  listPackages,
  previewPackage,
  publishPackage,
  readConfig,
  resolveDataDir,
  rollbackPackage,
  withdrawPackage,
} from './store.mjs';
import {
  createUserAccount,
  listUsers,
  resetUserPassword,
  setUserDisabled,
} from './user-accounts.mjs';
import {
  USER_CSV_CONTENT_TYPE,
  USER_CSV_FILENAME,
  importUserCsv,
  previewUserImport,
  userImportTemplate,
} from './user-csv.mjs';
import {
  isLoopbackIp,
  isTrustedProxy,
  normalizeIp,
  resolveForwarded,
} from './transport.mjs';

/** 管理接口的 JSON 请求体上限。 */
export const ADMIN_JSON_MAX_BYTES = JSON_MAX_BYTES;
/** 管理接口发布上传的 zip 上限。 */
export const ADMIN_ZIP_MAX_BYTES = 64 * 1024 * 1024;

/** 回环地址（IPv4 127/8、IPv6 ::1、IPv4-mapped IPv6）。 */
export function isLoopbackAddress(address) {
  return isLoopbackIp(address);
}

const TRANSPORT_MESSAGES = Object.freeze({
  LOCAL_ONLY: '该服务未开启跨机管理；请在服务所在机器上开启后重试',
  HTTPS_REQUIRED: '跨机管理必须使用 HTTPS；请在服务所在机器前配置可信反向代理',
  BAD_FORWARDED: '请求来源的转发头不合法',
});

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

/** 传输边界：按实际来源 + 可信代理转发头判定；本机放行，跨机要开关打开且经可信代理 HTTPS。 */
function checkTransport(req, dataDir) {
  let config = null;
  try {
    config = readConfig(dataDir);
  } catch {
    config = null;
  }
  const socketAddress = normalizeIp(req.socket?.remoteAddress);
  const trustedProxy = isTrustedProxy(socketAddress, config?.trustedProxies);
  let sourceAddress = socketAddress;
  let proto = '';
  if (trustedProxy) {
    const forwarded = resolveForwarded(req, socketAddress, config?.trustedProxies);
    if (forwarded.error) {
      throw new HttpError(400, 'KB_ADMIN_BAD_FORWARDED', TRANSPORT_MESSAGES.BAD_FORWARDED);
    }
    sourceAddress = forwarded.address;
    proto = forwarded.proto;
  }
  const sourceLocal = isLoopbackAddress(sourceAddress);
  // 本机浏览器页面若带着外站 Origin，不能借用「本机」：按跨机规则校验，防 CSRF / DNS 重绑定。
  const originLocal = isLoopbackOrigin(req);
  const forwardedHeaderPresent = Boolean(
    str(req.headers?.['x-forwarded-for']).trim() || str(req.headers?.['x-forwarded-proto']).trim(),
  );
  const crossMachine = !sourceLocal || !originLocal || (config === null && forwardedHeaderPresent);
  if (!crossMachine) return;
  if (config?.allowRemoteAdmin !== true) {
    throw new HttpError(403, 'KB_ADMIN_LOCAL_ONLY', TRANSPORT_MESSAGES.LOCAL_ONLY);
  }
  if (!(trustedProxy && proto === 'https')) {
    throw new HttpError(403, 'KB_ADMIN_HTTPS_REQUIRED', TRANSPORT_MESSAGES.HTTPS_REQUIRED);
  }
}

/** 管理认证：管理员令牌或管理会话；公开端点不走这里。默认不接受「必须改密」的受限凭据。 */
function requireAdminCredential(req, dataDir, { allowChange = false } = {}) {
  const token = bearerOf(req);
  if (!isServiceInitialized(dataDir)) {
    if (token && verifyAdminToken(dataDir, token)) return { type: 'token', token };
    throw new HttpError(503, 'KB_NOT_INITIALIZED', '该服务还没初始化，请部署方在服务所在机器上初始化');
  }
  if (!token) throw new HttpError(401, 'KB_UNAUTHORIZED', '需要管理员会话或管理员令牌（Authorization: Bearer <凭据>）');
  if (token.startsWith('kba_')) {
    if (verifyAdminToken(dataDir, token)) return { type: 'token', token };
    throw new HttpError(401, 'KB_UNAUTHORIZED', '管理员令牌不对或已失效');
  }
  if (token.startsWith('kbus_') || token.startsWith('kbuc_')) {
    throw new HttpError(401, 'KB_UNAUTHORIZED', '使用者会话不能访问管理接口');
  }
  if (token.startsWith('kbt_')) {
    throw new HttpError(401, 'KB_UNAUTHORIZED', '访问令牌只用于 MCP 取用，不能访问管理接口');
  }
  const session = verifyAdminSession(dataDir, token, { allowChange });
  if (!session.ok) {
    const failure = sessionFailure(session.reason, 'admin');
    throw new HttpError(failure.status, failure.code, failure.message);
  }
  return { type: session.kind === 'change' ? 'change' : 'session', token, session };
}

/** 只认管理会话（退出登录、查看当前登录）。 */
function requireAdminSession(req, dataDir, { allowChange = false } = {}) {
  const credential = requireAdminCredential(req, dataDir, { allowChange });
  if (credential.type === 'token') throw new HttpError(401, 'KB_UNAUTHORIZED', '这里需要管理会话，不能用管理员令牌');
  if (credential.type === 'change' && !allowChange) {
    throw new HttpError(403, 'KB_CHANGE_ONLY', '请先设置新密码');
  }
  return credential;
}

/** 读取原始 zip、落到临时文件交给预览 / 发布处理，结束后删临时目录；两条路由共用。 */
async function withUploadedZip(req, dataDir, action, handle) {
  const body = await readBody(req, ADMIN_ZIP_MAX_BYTES);
  if (!body.length) throw new HttpError(400, 'KB_BAD_ARGS', `${action} 要带 zip 文件内容（请求体为 zip 二进制）`);
  const work = mkdtempSync(join(tmpdir(), `seeact-kb-${action}-`));
  const file = join(work, 'package.zip');
  try {
    writeFileSync(file, body);
    return handle(dataDir, file);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function previewRoute({ req, dataDir }) {
  return withUploadedZip(req, dataDir, 'preview', previewPackage);
}

async function publishRoute({ req, dataDir }) {
  return withUploadedZip(req, dataDir, 'publish', publishPackage);
}

async function rollbackRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'rollback');
  const pack = requireField(body, 'pack');
  const to = str(body.to ?? body.version);
  if (!to) throw new HttpError(400, 'KB_BAD_ARGS', '缺 to（回滚目标版本）');
  return rollbackPackage(dataDir, pack, to);
}

async function withdrawRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'withdraw');
  const pack = requireField(body, 'pack');
  return withdrawPackage(dataDir, pack);
}

async function deleteRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'delete');
  const pack = requireField(body, 'pack');
  const result = deletePackage(dataDir, pack);
  const revoked = revokePackGrants(dataDir, result.pack);
  return { ...result, revokedGrants: revoked.removed, tenants: revoked.tenants };
}

async function tokenAddRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'token/add');
  const tenant = requireField(body, 'tenant');
  const account = str(body.account);
  const user = str(body.user);
  return createToken(dataDir, { tenant, account, user, label: str(body.label) });
}

async function tokenRevokeRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'token/revoke');
  const tenant = requireField(body, 'tenant');
  const id = requireField(body, 'id');
  return revokeToken(dataDir, { tenant, id });
}

async function tokenBindRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'token/bind');
  const tenant = requireField(body, 'tenant');
  const id = requireField(body, 'id');
  return bindToken(dataDir, { tenant, id, account: str(body.account), user: str(body.user) });
}

async function tokenDisableRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'token/disable');
  const tenant = requireField(body, 'tenant');
  const id = requireField(body, 'id');
  return disableToken(dataDir, { tenant, id });
}

async function migrationRoute({ url, dataDir }) {
  return migrationReport(dataDir, requireQuery(url, 'tenant'));
}

async function grantRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'grant');
  const tenant = requireField(body, 'tenant');
  const pack = requireField(body, 'pack');
  const user = resolveAuthorizationUser(dataDir, body.account ?? body.user);
  return grantPack(dataDir, { tenant, pack, user, role: str(body.role) });
}

async function revokeRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'revoke');
  const tenant = requireField(body, 'tenant');
  const pack = requireField(body, 'pack');
  const user = resolveAuthorizationUser(dataDir, body.account ?? body.user, { rejectAdmin: false, allowUnknown: true });
  return revokePack(dataDir, { tenant, pack, user, role: str(body.role) });
}

async function roleAddRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'role/add');
  const tenant = requireField(body, 'tenant');
  const role = requireField(body, 'role');
  const user = str(body.account ?? body.user);
  return addRoleMember(dataDir, { tenant, role, user: resolveAuthorizationUser(dataDir, user) });
}

async function roleCreateRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'role/create');
  const tenant = requireField(body, 'tenant');
  const role = requireField(body, 'role');
  return createRole(dataDir, { tenant, role });
}

async function roleRemoveRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'role/remove');
  const tenant = requireField(body, 'tenant');
  const role = requireField(body, 'role');
  const user = str(body.account ?? body.user);
  return removeRoleMember(dataDir, { tenant, role, user: resolveAuthorizationUser(dataDir, user, { rejectAdmin: false, allowUnknown: true }) });
}

async function loginRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'login');
  const username = requireField(body, 'username');
  const password = requireSecret(body, 'password');
  return loginAdmin(dataDir, { username, password });
}

async function authTestRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'auth/test');
  const username = requireField(body, 'username');
  const password = requireSecret(body, 'password');
  return testAdminAccount(dataDir, { username, password });
}

async function logoutRoute({ dataDir, credential }) {
  return logoutAdminSession(dataDir, credential.token);
}

async function changePasswordRoute({ req, dataDir, credential }) {
  const body = await readJsonObject(req, 'auth/change-password');
  const currentPassword = requireSecret(body, 'currentPassword');
  const newPassword = requireSecret(body, 'newPassword');
  const confirmPassword = requireSecret(body, 'confirmPassword');
  return changeAdminPassword(dataDir, {
    token: credential.token,
    currentPassword,
    newPassword,
    confirmPassword,
  });
}

async function meRoute({ credential }) {
  return {
    admin: credential.session.admin,
    createdAt: credential.session.createdAt,
    expiresAt: credential.session.expiresAt,
  };
}

async function userAddRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'user/add');
  const username = requireField(body, 'username');
  const password = requireSecret(body, 'password');
  return createUserAccount(dataDir, {
    username,
    displayName: str(body.displayName),
    password,
  });
}

async function userDisableRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'user/disable');
  const username = requireField(body, 'username');
  return setUserDisabled(dataDir, { username, disabled: true });
}

async function userEnableRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'user/enable');
  const username = requireField(body, 'username');
  return setUserDisabled(dataDir, { username, disabled: false });
}

async function userResetPasswordRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'user/reset-password');
  const username = requireField(body, 'username');
  const password = requireSecret(body, 'password');
  return resetUserPassword(dataDir, { username, password });
}

/** CSV 文本原样交给导入模块；空串也走模块的「CSV 是空的」提示，不在这里 trim 或改写。 */
function requireCsvText(body) {
  const csv = body?.csv;
  if (typeof csv !== 'string') throw new HttpError(400, 'KB_BAD_ARGS', 'csv 要是 CSV 文本（字符串）');
  return csv;
}

async function userImportTemplateRoute() {
  return {
    raw: {
      contentType: USER_CSV_CONTENT_TYPE,
      filename: USER_CSV_FILENAME,
      body: userImportTemplate(),
    },
  };
}

async function userImportPreviewRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'user/import/preview');
  return previewUserImport(dataDir, requireCsvText(body));
}

async function userImportCommitRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'user/import/commit');
  return importUserCsv(dataDir, requireCsvText(body));
}

async function adminAddRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'admin/add');
  const username = requireField(body, 'username');
  const password = requireSecret(body, 'password');
  return createAdminAccount(dataDir, { username, password });
}

async function adminDisableRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'admin/disable');
  const username = requireField(body, 'username');
  return setAdminDisabled(dataDir, { username, disabled: true });
}

async function adminEnableRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'admin/enable');
  const username = requireField(body, 'username');
  return setAdminDisabled(dataDir, { username, disabled: false });
}

async function adminResetPasswordRoute({ req, dataDir, credential }) {
  const body = await readJsonObject(req, 'admin/reset-password');
  const username = requireField(body, 'username');
  const password = requireSecret(body, 'password');
  // 操作者自己的口令走「修改密码」（要当前口令、保留当前会话）；这里只重置别的管理员。
  if (credential?.type === 'session'
    && str(credential.session?.username).toLowerCase() === str(username).toLowerCase()) {
    throw new HttpError(400, 'KB_BAD_ARGS', '重置自己的口令请使用「修改密码」');
  }
  return resetAdminPassword(dataDir, { username, password });
}

const ROUTES = Object.freeze({
  '/admin/status': {
    GET: async ({ dataDir }) => ({
      initialized: isServiceInitialized(dataDir),
      version: KB_SERVICE_VERSION,
    }),
  },
  '/admin/auth/login': {
    POST: loginRoute,
  },
  '/admin/auth/test': {
    POST: authTestRoute,
  },
  '/admin/auth/logout': {
    POST: logoutRoute,
  },
  '/admin/auth/change-password': {
    POST: changePasswordRoute,
  },
  '/admin/auth/me': {
    GET: meRoute,
  },
  '/admin/overview': {
    GET: async ({ dataDir }) => serviceOverview(dataDir),
  },
  '/admin/packs': {
    GET: async ({ dataDir }) => ({ packs: listPackages(dataDir) }),
  },
  '/admin/audit': {
    GET: async ({ url, dataDir }) => queryAudit(dataDir, {
      account: url.searchParams.get('account') ?? '',
      pack: url.searchParams.get('pack') ?? '',
      result: url.searchParams.get('result') ?? '',
      from: url.searchParams.get('from') ?? '',
      to: url.searchParams.get('to') ?? '',
      limit: url.searchParams.get('limit') ?? '',
      offset: url.searchParams.get('offset') ?? '',
    }),
  },
  '/admin/preview': {
    POST: previewRoute,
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
  '/admin/delete': {
    POST: deleteRoute,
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
  '/admin/token/bind': {
    POST: tokenBindRoute,
  },
  '/admin/token/disable': {
    POST: tokenDisableRoute,
  },
  '/admin/migration': {
    GET: migrationRoute,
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
  '/admin/role/create': {
    POST: roleCreateRoute,
  },
  '/admin/role/remove': {
    POST: roleRemoveRoute,
  },
  '/admin/users': {
    GET: async ({ dataDir }) => listUsers(dataDir),
  },
  '/admin/user/add': {
    POST: userAddRoute,
  },
  '/admin/user/disable': {
    POST: userDisableRoute,
  },
  '/admin/user/enable': {
    POST: userEnableRoute,
  },
  '/admin/user/reset-password': {
    POST: userResetPasswordRoute,
  },
  '/admin/user/import/template': {
    GET: userImportTemplateRoute,
  },
  '/admin/user/import/preview': {
    POST: userImportPreviewRoute,
  },
  '/admin/user/import/commit': {
    POST: userImportCommitRoute,
  },
  '/admin/admins': {
    GET: async ({ dataDir }) => listAdmins(dataDir),
  },
  '/admin/admin/add': {
    POST: adminAddRoute,
  },
  '/admin/admin/disable': {
    POST: adminDisableRoute,
  },
  '/admin/admin/enable': {
    POST: adminEnableRoute,
  },
  '/admin/admin/reset-password': {
    POST: adminResetPasswordRoute,
  },
});

/**
 * 每个路由的认证档：
 *   public           公开（登录 / 状态 / 测试连接），仍受传输边界约束
 *   admin            管理员会话或管理员令牌
 *   session-or-change 管理会话或「必须改密」的改密凭据
 *   session-only     只认正常管理会话
 */
const ACCESS = Object.freeze({
  '/admin/status': 'public',
  '/admin/auth/login': 'public',
  '/admin/auth/test': 'public',
  '/admin/auth/logout': 'session-or-change',
  '/admin/auth/change-password': 'session-or-change',
  '/admin/auth/me': 'session-only',
  '/admin/audit': 'session-only',
});

const authorize = (req, dataDir, pathname) => authorizeByAccess(req, dataDir, pathname, {
  access: ACCESS,
  defaultKind: 'admin',
  handlers: {
    admin: (wantedReq, place) => requireAdminCredential(wantedReq, place),
    'session-only': (wantedReq, place) => requireAdminSession(wantedReq, place, { allowChange: false }),
    'session-or-change': (wantedReq, place) => {
      const credential = requireAdminCredential(wantedReq, place, { allowChange: true });
      if (credential.type === 'token') {
        throw new HttpError(401, 'KB_UNAUTHORIZED', '这里需要管理会话，不能用管理员令牌');
      }
      return credential;
    },
  },
});

export const handleAdminRequest = createHttpHandler({
  apiLabel: '管理接口',
  routes: ROUTES,
  authorize,
  precheck: checkTransport,
  resolveDir: resolveDataDir,
  kbErrorStatus: (code) => KB_STATUS_BY_CODE[code],
  logPrefix: 'kb-mcp 管理接口内部错误：',
});
