/**
 * 远程知识源共用核心（票 09）。
 *
 * 与宿主无关：不引用 DSH 凭据、Cordis 或页面状态。独立版（票 10/11）可直接复用这里的
 * 地址补全、错误映射、账号认证请求、会话状态、目录同步与仅元数据缓存规则。
 * 模块里只有纯函数、一个可注入 fetch 的认证客户端，以及由调用方注入 MCP session 工厂的目录同步。
 */
import { ensureSystemTrust } from './system-ca.mjs';

export const KB_REMOTE_TEXT = Object.freeze({
  UNREACHABLE: '连不上服务：请检查地址、网络或端口',
  CERT: '服务证书不受信任，请联系部署方管理员处理服务证书',
  NOT_INITIALIZED: '该服务还没初始化，请部署方在服务所在机器上初始化',
  BAD_CREDENTIALS: '账号或密码不对',
  ACCOUNT_DISABLED: '账号已停用',
  CHANGE_PASSWORD_REQUIRED: '登录后请先设置新密码',
  SESSION_EXPIRED: '登录已过期，请重新登录',
  ADMIN_SESSION_EXPIRED: '登录已过期',
  ADMIN_DISABLED: '该服务未开启跨机管理；请在服务所在机器上开启后重试',
  HTTPS_REQUIRED: '跨机管理必须使用 HTTPS；请在服务所在机器前配置可信反向代理',
  BAD_FORWARDED: '请求来源的转发头不合法',
  NO_PACKS: '请联系管理员授权',
  ACCOUNT_HINT: '账号由知识服务管理员开通',
  BAD_CURRENT_PASSWORD: '当前密码不对',
  PASSWORD_MISMATCH: '两次输入的新口令不一致',
  BAD_PASSWORD: '口令不符合要求',
  NOT_SIGNED_IN: '还没有登录远程知识源，请先在知识包设置里登录',
  ACTIVE_SESSION: '当前已登录，请先退出登录后再换账号或服务',
  FORBIDDEN: '账号没有访问该知识包的权限',
  NOT_FOUND: '远程知识源里没有这个包或场景',
  EMPTY: '远程知识源目前没有已授权的知识包',
});

/** DSH 凭据库的 record key（`credentialKey('seeact-kb','remote')`）与授权记录版本。 */
export const KB_REMOTE_RECORD_KEY = 'seeact-kb/remote';
export const KB_REMOTE_RECORD_VERSION = 1;
export const KB_REMOTE_CACHE_VERSION = 1;

const CERT_CODES = /^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|CERT_UNTRUSTED|ERR_TLS_CERT_SIGNATURE_ALGORITHM_MISMATCH|ERR_SSL_TLSV1_ALERT_UNKNOWN_CA|ERR_SSL_CERTIFICATE_VERIFY_FAILED)$/i;
const AUTH_INVALID_CODES = new Set(['KB_SESSION_EXPIRED', 'KB_SESSION_REVOKED', 'KB_UNAUTHORIZED', 'KB_ACCOUNT_DISABLED', 'KB_CHANGE_ONLY']);

export function kbRemoteError(code, message, extra = {}) {
  const error = new Error(message);
  error.kbError = { code, message, ...extra };
  return error;
}

export function isAuthInvalidationCode(code) {
  return AUTH_INVALID_CODES.has(String(code ?? ''));
}

export function uniqueStrings(values, limit) {
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    const text = String(value ?? '').trim();
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

export function isLoopbackHost(hostname) {
  const host = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/**
 * 规范化服务地址：接受基址或带 `/mcp` 的旧地址，跨机必须 https，回环可用 http。
 * 返回 `{ baseUrl, mcpUrl }`（baseUrl 不带尾斜杠、不带 `/mcp`）。
 */
export function normalizeServiceUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw kbRemoteError('KB_REMOTE_BAD_URL', KB_REMOTE_TEXT.UNREACHABLE);
  let parsed;
  try { parsed = new URL(text); } catch { throw kbRemoteError('KB_REMOTE_BAD_URL', KB_REMOTE_TEXT.UNREACHABLE); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw kbRemoteError('KB_REMOTE_BAD_URL', KB_REMOTE_TEXT.UNREACHABLE);
  }
  if (parsed.username || parsed.password) throw kbRemoteError('KB_REMOTE_BAD_URL', KB_REMOTE_TEXT.UNREACHABLE);
  if (parsed.search || parsed.hash) throw kbRemoteError('KB_REMOTE_BAD_URL', KB_REMOTE_TEXT.UNREACHABLE);
  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname === '/mcp') pathname = '';
  if (pathname !== '') throw kbRemoteError('KB_REMOTE_BAD_URL', KB_REMOTE_TEXT.UNREACHABLE);
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw kbRemoteError('KB_REMOTE_BAD_URL', KB_REMOTE_TEXT.UNREACHABLE);
  }
  const baseUrl = `${parsed.protocol}//${parsed.host}`;
  return { baseUrl, mcpUrl: `${baseUrl}/mcp` };
}

/** 从错误链里找证书 / 网络原因码。 */
function causeCodes(error) {
  const codes = [];
  let cursor = error;
  for (let depth = 0; cursor && depth < 6; depth += 1) {
    for (const key of ['code', 'errno', 'name']) {
      if (cursor[key]) codes.push(String(cursor[key]));
    }
    cursor = cursor.cause;
  }
  const text = codes.join(' ') + ' ' + String(error?.message ?? '');
  return { text, codes };
}

function serverInfo(error) {
  const status = Number(error?.statusCode ?? error?.status ?? 0) || 0;
  const rpc = error?.rpcError && typeof error.rpcError === 'object' ? error.rpcError : null;
  const rpcData = rpc?.data && typeof rpc.data === 'object' ? rpc.data : null;
  const code = String(rpcData?.code ?? rpc?.code ?? error?.kbError?.code ?? '').trim();
  const message = String(rpcData?.message ?? rpc?.message ?? error?.kbError?.message ?? error?.message ?? '').trim();
  const candidates = Array.isArray(rpcData?.candidates)
    ? rpcData.candidates.map((item) => String(item ?? '')).filter(Boolean)
    : [];
  return { status, code, message, candidates };
}

/**
 * 把传输 / 服务端错误映射成固定中文分类。`context:'admin'` 时管理员会话过期用短句。
 * @param {unknown} error
 * @param {{context?: 'client'|'admin'}} [options]
 * @returns {{code: string, message: string, candidates?: string[]}}
 */
export function mapRemoteError(error, { context = 'client' } = {}) {
  if (error?.kbError && typeof error.kbError === 'object' && error.kbError.code) {
    return mapCode(error.kbError.code, error.kbError.message, {
      context, candidates: error.kbError.candidates, status: 0,
    });
  }
  const { status, code, message, candidates } = serverInfo(error);
  if (code) {
    return mapCode(code, message, { context, candidates, status });
  }
  if (status) return mapStatus(status, message, { context, candidates });
  const { text, codes } = causeCodes(error);
  if (codes.some((item) => CERT_CODES.test(item)) || /certificate|self[- ]signed|CERT_|DEPTH_ZERO|UNABLE_TO_VERIFY|TLS|SSL/i.test(text)) {
    return { code: 'KB_REMOTE_CERT', message: KB_REMOTE_TEXT.CERT };
  }
  if (/timeout|超时/i.test(text) || codes.some((item) => /ABORT_ERR|TimeoutError|ETIMEDOUT/i.test(item))) {
    return { code: 'KB_REMOTE_UNAVAILABLE', message: KB_REMOTE_TEXT.UNREACHABLE };
  }
  return { code: 'KB_REMOTE_UNAVAILABLE', message: KB_REMOTE_TEXT.UNREACHABLE };
}

function mapStatus(status, message, { context, candidates }) {
  if (status === 401) {
    return { code: context === 'admin' ? 'KB_UNAUTHORIZED' : 'KB_SESSION_EXPIRED', message: context === 'admin' ? KB_REMOTE_TEXT.ADMIN_SESSION_EXPIRED : KB_REMOTE_TEXT.SESSION_EXPIRED };
  }
  if (status === 403) {
    return { code: 'KB_FORBIDDEN', message: message || KB_REMOTE_TEXT.FORBIDDEN, ...(candidates.length ? { candidates } : {}) };
  }
  if (status === 404) return { code: 'KB_NOT_FOUND', message: message || KB_REMOTE_TEXT.NOT_FOUND };
  if (status === 409) {
    return { code: 'KB_AMBIGUOUS', message: message || '远程知识源里同名场景在多个包里重名，需要带 pack 指定。', candidates };
  }
  if (status === 400) return { code: 'KB_BAD_ARGS', message: message || '请求参数不对。' };
  return { code: 'KB_REMOTE_UNAVAILABLE', message: KB_REMOTE_TEXT.UNREACHABLE };
}

function mapCode(code, message, { context, candidates, status }) {
  switch (code) {
    case 'KB_BAD_CREDENTIALS': return { code, message: KB_REMOTE_TEXT.BAD_CREDENTIALS };
    case 'KB_ACCOUNT_DISABLED': return { code, message: KB_REMOTE_TEXT.ACCOUNT_DISABLED };
    case 'KB_CHANGE_ONLY': return { code, message: KB_REMOTE_TEXT.CHANGE_PASSWORD_REQUIRED };
    case 'KB_SESSION_EXPIRED':
    case 'KB_SESSION_REVOKED':
    case 'KB_UNAUTHORIZED':
      if (context === 'admin' && code === 'KB_SESSION_EXPIRED') return { code, message: KB_REMOTE_TEXT.ADMIN_SESSION_EXPIRED };
      if (context === 'client' && (code === 'KB_SESSION_EXPIRED' || code === 'KB_SESSION_REVOKED' || code === 'KB_UNAUTHORIZED')) {
        return { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
      }
      return { code, message: context === 'admin' ? KB_REMOTE_TEXT.ADMIN_SESSION_EXPIRED : KB_REMOTE_TEXT.SESSION_EXPIRED };
    case 'KB_ADMIN_LOCAL_ONLY': return { code, message: KB_REMOTE_TEXT.ADMIN_DISABLED };
    case 'KB_ADMIN_HTTPS_REQUIRED': return { code, message: KB_REMOTE_TEXT.HTTPS_REQUIRED };
    case 'KB_ADMIN_BAD_FORWARDED': return { code, message: KB_REMOTE_TEXT.BAD_FORWARDED };
    case 'KB_NOT_INITIALIZED': return { code, message: KB_REMOTE_TEXT.NOT_INITIALIZED };
    case 'KB_NOT_READY': return { code: 'KB_REMOTE_UNAVAILABLE', message: KB_REMOTE_TEXT.UNREACHABLE };
    case 'KB_BAD_CURRENT_PASSWORD': return { code, message: KB_REMOTE_TEXT.BAD_CURRENT_PASSWORD };
    case 'KB_PASSWORD_MISMATCH': return { code, message: KB_REMOTE_TEXT.PASSWORD_MISMATCH };
    case 'KB_BAD_PASSWORD': return { code, message: message || KB_REMOTE_TEXT.BAD_PASSWORD };
    case 'KB_BAD_ARGS': return { code, message: message || '请求参数不对。' };
    case 'KB_FORBIDDEN': return { code, message: message || KB_REMOTE_TEXT.FORBIDDEN };
    case 'KB_NOT_FOUND': return { code, message: message || KB_REMOTE_TEXT.NOT_FOUND };
    case 'KB_AMBIGUOUS': return { code, message: message || '远程知识源里同名场景在多个包里重名，需要带 pack 指定。', candidates: candidates ?? [] };
    case 'KB_REMOTE_BAD_URL':
    case 'KB_REMOTE_UNREACHABLE':
      return { code, message };
    case 'KB_REMOTE_CERT':
      return { code, message: KB_REMOTE_TEXT.CERT };
    case 'KB_REMOTE_UNAVAILABLE':
      return { code, message: KB_REMOTE_TEXT.UNREACHABLE };
    default:
      if (status) return mapStatus(status, message, { context, candidates: candidates ?? [] });
      return { code: code || 'KB_REMOTE_UNAVAILABLE', message: message || KB_REMOTE_TEXT.UNREACHABLE };
  }
}

/* ------------------------------------------------------------ 目录投影 / 缓存 */

export function projectScene(raw) {
  const scene = String(raw?.scene ?? raw?.name ?? '').trim();
  if (!scene) return null;
  return {
    scene,
    sceneName: String(raw?.sceneName ?? '').trim(),
    description: String(raw?.description ?? '').trim(),
    triggers: uniqueStrings(raw?.triggers, 20),
  };
}

export function projectPack(raw) {
  const name = String(raw?.name ?? '').trim();
  if (!/^[a-z][a-z0-9._-]{0,63}$/.test(name)) return null;
  return {
    name,
    title: String(raw?.title ?? name).trim() || name,
    version: String(raw?.version ?? '').trim(),
    description: String(raw?.description ?? '').trim(),
    scenes: (Array.isArray(raw?.scenes) ? raw.scenes : []).map(projectScene).filter(Boolean),
  };
}

export function projectHit(raw) {
  const pack = String(raw?.pack ?? '').trim();
  const scene = String(raw?.scene ?? '').trim();
  if (!pack || !scene) return null;
  const matched = (Array.isArray(raw?.matched) ? raw.matched : []).slice(0, 40).map((item) => ({
    kind: String(item?.kind ?? ''),
    field: String(item?.field ?? ''),
    value: String(item?.value ?? ''),
  }));
  return {
    pack,
    version: String(raw?.version ?? '').trim(),
    title: String(raw?.title ?? pack).trim() || pack,
    scene,
    sceneName: String(raw?.sceneName ?? '').trim(),
    description: String(raw?.description ?? '').trim(),
    triggers: uniqueStrings(raw?.triggers, 20),
    score: Number.isFinite(Number(raw?.score)) ? Number(raw.score) : 0,
    matchedBy: uniqueStrings(raw?.matchedBy, 4),
    matched,
  };
}

export function selectedScene(raw, fallbackPack, fallbackScene) {
  return {
    pack: String(raw?.pack ?? fallbackPack ?? '').trim(),
    version: String(raw?.version ?? '').trim(),
    title: String(raw?.title ?? raw?.pack ?? fallbackPack ?? '').trim(),
    scene: String(raw?.scene ?? fallbackScene ?? '').trim(),
    sceneName: String(raw?.sceneName ?? '').trim(),
    description: String(raw?.description ?? '').trim(),
    triggers: uniqueStrings(raw?.triggers, 40),
    body: String(raw?.body ?? ''),
    truncated: raw?.truncated === true,
  };
}

/** 目录缓存文档：只有元数据。 */
export function catalogCacheDoc({ source, syncedAt, packs }) {
  return {
    version: KB_REMOTE_CACHE_VERSION,
    source: String(source ?? ''),
    syncedAt: Number(syncedAt) || 0,
    packs: (Array.isArray(packs) ? packs : []).map((pack) => ({
      name: String(pack?.name ?? ''),
      title: String(pack?.title ?? ''),
      version: String(pack?.version ?? ''),
      description: String(pack?.description ?? ''),
      scenes: (Array.isArray(pack?.scenes) ? pack.scenes : []).map((scene) => ({
        scene: String(scene?.scene ?? ''),
        sceneName: String(scene?.sceneName ?? ''),
        description: String(scene?.description ?? ''),
        triggers: uniqueStrings(scene?.triggers, 20),
      })),
    })),
  };
}

/** 读缓存：版本 / 来源必须一致，只收投影后的元数据。 */
export function parseCatalogCache(raw, source) {
  let doc;
  try { doc = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
  if (!doc || typeof doc !== 'object') return null;
  if (Number(doc.version) !== KB_REMOTE_CACHE_VERSION) return null;
  if (String(doc.source ?? '') !== String(source ?? '')) return null;
  if (!Array.isArray(doc.packs)) return null;
  const packs = doc.packs.map(projectPack).filter(Boolean);
  return { syncedAt: Number(doc.syncedAt) || 0, packs };
}

/* ---------------------------------------------------------- 会话记录 / 状态 */

/** 校验从凭据库读出的授权记录；只认白名单字段，坏记录当没有。 */
export function normalizeSessionRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Number(raw.version) !== KB_REMOTE_RECORD_VERSION) return null;
  const baseUrl = String(raw.baseUrl ?? '').trim();
  const username = String(raw.username ?? '').trim();
  const displayName = String(raw.displayName ?? '').trim() || username;
  const token = typeof raw.token === 'string' ? raw.token : '';
  const kind = raw.kind === 'change' || raw.kind === 'user' ? raw.kind : '';
  const expiresAt = Number(raw.expiresAt);
  if (!baseUrl || !username || !token || !kind || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
  return { version: KB_REMOTE_RECORD_VERSION, baseUrl, username, displayName, token, kind, expiresAt };
}

/** 会话状态：没有记录 / 过期 / 待改密 / 已登录。 */
export function sessionState(record, now = Date.now()) {
  const normalized = normalizeSessionRecord(record);
  if (!normalized) return 'none';
  if (normalized.expiresAt <= Number(now)) return 'expired';
  if (normalized.kind === 'change') return 'change';
  return 'user';
}

/** 登录响应 → 凭据库记录（不改对象形状：JSON 可往返）。 */
export function sessionRecordFromLogin(baseUrl, login) {
  const user = login?.user ?? {};
  const username = String(user.username ?? '').trim();
  const displayName = String(user.displayName ?? '').trim() || username;
  const mustChange = login?.mustChangePassword === true;
  const token = mustChange ? login?.changeToken : login?.sessionToken;
  const expiresAt = Date.parse(String(login?.expiresAt ?? ''));
  if (!username || !token || !Number.isFinite(expiresAt)) {
    throw kbRemoteError('KB_REMOTE_BAD_RESPONSE', '登录响应不完整，没有保存登录状态。');
  }
  return normalizeSessionRecord({
    version: KB_REMOTE_RECORD_VERSION,
    baseUrl,
    username,
    displayName,
    token: String(token),
    kind: mustChange ? 'change' : 'user',
    expiresAt,
  });
}

/** 受限改密成功后：换成正式会话记录。 */
export function sessionRecordFromPasswordChange(previous, result) {
  const user = result?.user ?? {};
  const previousName = String(previous?.username ?? '').trim();
  const username = String(user.username ?? previousName).trim();
  const displayName = String(user.displayName ?? '').trim() || previous?.displayName || username;
  if (result?.sessionKept === true && !result?.sessionToken) {
    const expiresAt = Date.parse(String(result?.expiresAt ?? ''));
    return normalizeSessionRecord({
      ...previous,
      username,
      displayName,
      kind: 'user',
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : previous?.expiresAt,
    });
  }
  const token = result?.sessionToken;
  const expiresAt = Date.parse(String(result?.expiresAt ?? ''));
  if (!username || !token || !Number.isFinite(expiresAt)) {
    throw kbRemoteError('KB_REMOTE_BAD_RESPONSE', '改密响应不完整，请重新登录。');
  }
  return normalizeSessionRecord({
    version: KB_REMOTE_RECORD_VERSION,
    baseUrl: previous?.baseUrl,
    username,
    displayName,
    token: String(token),
    kind: 'user',
    expiresAt,
  });
}

/* ---------------------------------------------------------------- 认证客户端 */

function certFailure(error) {
  const { text, codes } = causeCodes(error);
  return codes.some((item) => CERT_CODES.test(item)) || /certificate|self[- ]signed|DEPTH_ZERO|UNABLE_TO_VERIFY/i.test(text);
}

/**
 * 认证 HTTP 客户端。默认用全局 fetch（并入系统信任证书，不提供忽略证书开关），测试可注入 fetchImpl。
 * 所有失败都抛带 `kbError` 的 Error，文案走固定映射。
 */
export function createAuthClient({ fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  if (fetchImpl === globalThis.fetch) ensureSystemTrust();
  async function request(method, baseUrl, path, { body, token } = {}) {
    const { baseUrl: base } = normalizeServiceUrl(baseUrl);
    const headers = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
    } catch (error) {
      if (certFailure(error)) throw kbRemoteError('KB_REMOTE_CERT', KB_REMOTE_TEXT.CERT);
      throw kbRemoteError('KB_REMOTE_UNAVAILABLE', KB_REMOTE_TEXT.UNREACHABLE);
    }
    let text = '';
    try { text = await response.text(); } catch { text = ''; }
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (!response.ok) {
      const code = String(parsed?.code ?? '').trim();
      const mapped = mapCode(code, String(parsed?.message ?? '').trim(), {
        context: 'client', candidates: Array.isArray(parsed?.candidates) ? parsed.candidates : [], status: response.status,
      });
      throw kbRemoteError(mapped.code, mapped.message, mapped.candidates ? { candidates: mapped.candidates } : {});
    }
    if (parsed && typeof parsed === 'object' && parsed.ok === false) {
      const mapped = mapCode(String(parsed.code ?? ''), String(parsed.message ?? '').trim(), { context: 'client', status: response.status });
      throw kbRemoteError(mapped.code, mapped.message);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw kbRemoteError('KB_REMOTE_BAD_RESPONSE', '服务返回的内容格式不对。');
    }
    return parsed;
  }

  return {
    async status(baseUrl) {
      const doc = await request('GET', baseUrl, '/auth/status');
      return { initialized: doc.initialized === true, version: String(doc.version ?? '') };
    },
    async test(baseUrl, { username = '', password = '' } = {}) {
      const name = String(username ?? '').trim();
      const secret = typeof password === 'string' ? password : '';
      if (!name || !secret) {
        // 只填一部分时不做账号校验（仍校验地址 / TLS / 可达 / 初始化）。
        const status = await this.status(baseUrl);
        return { ok: true, checkedAccount: false, initialized: status.initialized };
      }
      const doc = await request('POST', baseUrl, '/auth/test', { body: { username: name, password: secret } });
      return {
        ok: true,
        checkedAccount: true,
        user: doc.user ?? null,
        mustChangePassword: doc.mustChangePassword === true,
      };
    },
    async login(baseUrl, { username = '', password = '' } = {}) {
      const doc = await request('POST', baseUrl, '/auth/login', {
        body: { username: String(username ?? '').trim(), password: typeof password === 'string' ? password : '' },
      });
      return doc;
    },
    async changePassword(baseUrl, token, { currentPassword, newPassword, confirmPassword } = {}) {
      const body = { newPassword, confirmPassword };
      if (currentPassword !== undefined) body.currentPassword = currentPassword;
      return request('POST', baseUrl, '/auth/change-password', { body, token });
    },
    async logout(baseUrl, token) {
      return request('POST', baseUrl, '/auth/logout', { token });
    },
    async me(baseUrl, token) {
      return request('GET', baseUrl, '/auth/me', { token });
    },
  };
}

/* ---------------------------------------------------------------- 目录同步 */

function parseDoc(text, what) {
  let doc;
  try { doc = JSON.parse(text); } catch { throw kbRemoteError('KB_REMOTE_BAD_RESPONSE', `远程知识源返回的${what}不是 JSON。`); }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw kbRemoteError('KB_REMOTE_BAD_RESPONSE', `远程知识源返回的${what}格式不对。`);
  }
  return doc;
}

/**
 * 通过 MCP 取远程目录（只投影元数据）。createSession 由调用方注入，核心不依赖 MCP host。
 * @returns {Promise<Array<object>>} 投影后的知识包目录
 */
export async function fetchRemoteCatalog({ mcpUrl, token, createSession, timeoutMs = undefined }) {
  if (!createSession) throw new Error('fetchRemoteCatalog 需要注入 createSession');
  const session = await createSession({ url: mcpUrl, token, timeoutMs });
  try {
    const listed = await session.callTool('kb_catalog', {});
    if (!listed?.ok) throw kbRemoteError('KB_REMOTE_BAD_RESPONSE', '远程知识源没有返回目录。');
    const doc = parseDoc(listed.text, '目录');
    const rows = Array.isArray(doc.packs) ? doc.packs : [];
    const result = [];
    for (const row of rows) {
      const name = String(row?.name ?? '').trim();
      if (!name) continue;
      let full = row;
      try {
        const detail = await session.callTool('kb_catalog', { pack: name });
        if (detail?.ok) {
          const packDoc = parseDoc(detail.text, '目录');
          const found = (Array.isArray(packDoc.packs) ? packDoc.packs : [])
            .find((item) => String(item?.name ?? '').trim() === name);
          if (found) full = found;
        }
      } catch (detailError) {
        const status = Number(detailError?.statusCode ?? 0);
        if (status !== 403 && status !== 404) throw detailError;
      }
      const projected = projectPack(full);
      if (projected) result.push(projected);
    }
    return result;
  } finally {
    try { await session.dispose(); } catch { /* */ }
  }
}

/** 凭据探活：只列工具，不取目录、不写记录。 */
export async function probeRemoteTools({ mcpUrl, token, createSession }) {
  if (!createSession) throw new Error('probeRemoteTools 需要注入 createSession');
  const session = await createSession({ url: mcpUrl, token });
  try {
    const tools = await session.listTools();
    return { tools: (Array.isArray(tools) ? tools : []).map((tool) => String(tool?.name ?? tool)).filter(Boolean) };
  } finally {
    try { await session.dispose(); } catch { /* */ }
  }
}
