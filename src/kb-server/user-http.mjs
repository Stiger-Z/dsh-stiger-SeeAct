/**
 * user-http.mjs —— 客户端用的使用者账号接口（`/auth/*`）。
 *
 * 与 `/admin/*` 不同：这是给跨机客户端登录 / 改密 / 退出用的数据面入口，
 * 不受 allowRemoteAdmin 与回环传输边界限制（监听地址与 TLS 由部署方负责）。
 * 这里只认使用者会话（kbus_）与受限改密凭据（kbuc_）；管理员令牌 / 会话不能从这里登录或改密。
 */
import {
  KB_SERVICE_VERSION,
  isServiceInitialized,
} from './accounts.mjs';
import {
  changeUserPassword,
  loginUser,
  logoutUserSession,
  testUserAccount,
  verifyUserSession,
} from './user-accounts.mjs';
import {
  HttpError,
  USER_STATUS_BY_CODE,
  authorizeByAccess,
  bearerOf,
  createHttpHandler,
  readJsonObject,
  requireField,
  requireSecret,
  sessionFailure,
} from './http-common.mjs';

/** 数据面认证：只认使用者会话 / 改密凭据；管理员凭据明确拒绝。 */
function requireUserCredential(req, dataDir, { allowChange = false } = {}) {
  const token = bearerOf(req);
  if (!token) {
    throw new HttpError(401, 'KB_UNAUTHORIZED', '需要使用者账号凭据（Authorization: Bearer <凭据>）');
  }
  if (token.startsWith('kba_') || token.startsWith('kbas_') || token.startsWith('kbcp_')) {
    throw new HttpError(401, 'KB_UNAUTHORIZED', '管理员凭据不能用于客户端取用');
  }
  const session = verifyUserSession(dataDir, token, { allowChange });
  if (!session.ok) {
    const failure = sessionFailure(session.reason, 'user');
    throw new HttpError(failure.status, failure.code, failure.message);
  }
  return { type: session.kind === 'change' ? 'change' : 'session', token, session };
}

async function loginRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'login');
  const username = requireField(body, 'username');
  const password = requireSecret(body, 'password');
  return loginUser(dataDir, { username, password });
}

async function testRoute({ req, dataDir }) {
  const body = await readJsonObject(req, 'auth/test');
  const username = requireField(body, 'username');
  const password = requireSecret(body, 'password');
  return testUserAccount(dataDir, { username, password });
}

async function changePasswordRoute({ req, dataDir, credential }) {
  const body = await readJsonObject(req, 'auth/change-password');
  const newPassword = requireSecret(body, 'newPassword');
  const confirmPassword = requireSecret(body, 'confirmPassword');
  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : undefined;
  return changeUserPassword(dataDir, {
    token: credential.token,
    currentPassword,
    newPassword,
    confirmPassword,
  });
}

async function logoutRoute({ dataDir, credential }) {
  return logoutUserSession(dataDir, credential.token);
}

async function meRoute({ credential }) {
  return {
    user: credential.session.user,
    createdAt: credential.session.createdAt,
    expiresAt: credential.session.expiresAt,
  };
}

const ROUTES = Object.freeze({
  '/auth/status': {
    GET: async ({ dataDir }) => ({
      initialized: isServiceInitialized(dataDir),
      version: KB_SERVICE_VERSION,
    }),
  },
  '/auth/login': { POST: loginRoute },
  '/auth/test': { POST: testRoute },
  '/auth/logout': { POST: logoutRoute },
  '/auth/change-password': { POST: changePasswordRoute },
  '/auth/me': { GET: meRoute },
});

const ACCESS = Object.freeze({
  '/auth/status': 'public',
  '/auth/login': 'public',
  '/auth/test': 'public',
  '/auth/logout': 'session-or-change',
  '/auth/change-password': 'session-or-change',
  '/auth/me': 'session-only',
});

const authorize = (req, dataDir, pathname) => authorizeByAccess(req, dataDir, pathname, {
  access: ACCESS,
  defaultKind: 'session-only',
  handlers: {
    'session-or-change': (wantedReq, place) => requireUserCredential(wantedReq, place, { allowChange: true }),
    'session-only': (wantedReq, place) => requireUserCredential(wantedReq, place, { allowChange: false }),
  },
});

export const handleUserAuthRequest = createHttpHandler({
  apiLabel: '账号接口',
  routes: ROUTES,
  authorize,
  kbErrorStatus: (code) => USER_STATUS_BY_CODE[code] ?? 400,
  logPrefix: 'kb-mcp 账号接口失败：',
});
