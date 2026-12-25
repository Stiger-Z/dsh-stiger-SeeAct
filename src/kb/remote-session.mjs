/**
 * 独立版的远程知识源「设置 + 登录会话」（票 10）。
 *
 * 这里只做三件事：把本机凭据存储接上、把 DSH 那边同一套登录规则（地址补全 / 会话状态 /
 * 错误映射 / 强制改密 / 退出与撤销）复用到独立版、并把公开展示面收敛成不含任何凭据的快照。
 * 远程目录、技能呈现、自动命中、正文取用与「仅远程模式」的实际隐藏都由票 11 完成。
 *
 * 共用真源：`src/kb/remote-core.mjs`
 *   - `normalizeServiceUrl`：跨机必须 HTTPS、回环可用 HTTP，旧地址带 `/mcp` 也接受
 *   - `sessionState` / `normalizeSessionRecord` / `sessionRecordFromLogin` / `sessionRecordFromPasswordChange`
 *   - `mapRemoteError` / `isAuthInvalidationCode` / `createAuthClient`
 * 上面这些一行都不在这里重写；提示文案也走它们给出的固定中文。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { protectSecret, revealSecret } from '../core/dpapi.mjs';
import { stateDir as defaultStateDir } from '../license/license.mjs';
import { createSession as openMcpSession } from '../mcp/host.mjs';
import { clearRemoteBodyCache } from './remote-knowledge.mjs';
import {
  KB_REMOTE_TEXT,
  catalogCacheDoc,
  createAuthClient,
  fetchRemoteCatalog,
  isAuthInvalidationCode,
  mapRemoteError,
  normalizeServiceUrl,
  normalizeSessionRecord,
  parseCatalogCache,
  projectHit,
  selectedScene,
  sessionRecordFromLogin,
  sessionRecordFromPasswordChange,
  sessionState as recordSessionState,
} from './remote-core.mjs';

/** 会话凭据在本机状态目录里的文件名（只放密文；不要把文件名写进页面/日志）。 */
const CREDENTIAL_FILE = 'kb-remote-session.dat';
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CATALOG_TIMEOUT_MS = 5_000;
const RETRY_FLOOR_MS = 30_000;

/**
 * 票 11：权限拒绝（403）也要作废当前登录态 —— 旧目录和技能不能继续当作当前授权。
 * 这与 DSH 只保留元数据的做法不同，是本票明确要求的独立版口径；错误码与文案仍沿用 DSH 的分类。
 */
function shouldInvalidateAuth(code) {
  return isAuthInvalidationCode(code) || String(code ?? '') === 'KB_FORBIDDEN';
}

function authInvalidationError(code, message) {
  if (String(code ?? '') === 'KB_FORBIDDEN') {
    return { code: 'KB_FORBIDDEN', message: String(message || KB_REMOTE_TEXT.FORBIDDEN) };
  }
  if (String(code ?? '') === 'KB_ACCOUNT_DISABLED') {
    return { code: 'KB_ACCOUNT_DISABLED', message: KB_REMOTE_TEXT.ACCOUNT_DISABLED };
  }
  return { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
}

function envAtLeast20(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 20 ? raw : fallback;
}

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
}

function authFailureForState(remoteState) {
  if (remoteState === 'expired') return { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
  if (remoteState === 'change') return { code: 'KB_CHANGE_ONLY', message: KB_REMOTE_TEXT.CHANGE_PASSWORD_REQUIRED };
  if (remoteState === 'user') return null;
  return { code: 'KB_REMOTE_NOT_SIGNED_IN', message: KB_REMOTE_TEXT.NOT_SIGNED_IN };
}

function toolFailure(result, fallbackCode, fallbackMessage, extra = {}) {
  let doc = null;
  try { doc = JSON.parse(String(result?.text ?? '')); } catch { doc = null; }
  if (doc && typeof doc === 'object' && doc.error && typeof doc.error === 'object') {
    return { ok: false, error: { ...doc.error, ...extra } };
  }
  if (doc && typeof doc === 'object' && doc.code) {
    return { ok: false, error: { code: String(doc.code), message: String(doc.message ?? fallbackMessage), ...extra } };
  }
  return fail(fallbackCode, fallbackMessage, extra);
}

function safeLog(log, line) {
  try { log(line); } catch { /* 日志失败不影响主流程 */ }
}

/**
 * 生产用凭据存储：文件里是 `protectSecret(JSON)` 的密文（Windows 上 DPAPI，解不开才回落本机 AES 密钥）。
 *
 * 真机 DPAPI 的加解密走 `src/core/dpapi.mjs`（与授权、free key 同一套）；票 16 做真机验证，
 * 票 10 的测试一律通过 `createUiServer({ kbRemoteCredentialStore })` 注入内存存储，不碰真系统凭据库。
 *
 * @param {{file?: string, dir?: string, protect?: (plain: string) => string, reveal?: (token: string) => string}} [options]
 */
export function createProtectedCredentialStore({
  file = join(defaultStateDir(), CREDENTIAL_FILE),
  protect = protectSecret,
  reveal = revealSecret,
} = {}) {
  return {
    async read() {
      let text;
      try {
        text = readFileSync(file, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
      }
      if (!String(text || '').trim()) return null;
      try {
        return await reveal(text);
      } catch (error) {
        // DPAPI 这次没跑起来（powershell 起不来/超时）不是换机器：保留文件，让下一次再试。
        if (error?.code === 'DPAPI_UNAVAILABLE') throw error;
        // 换了 Windows 用户 / 换了机器 / 文件被改坏：解不开就当没有登录态，并清掉坏文件，
        // 绝不能把它伪装成「已登录」继续用。
        try { rmSync(file, { force: true }); } catch { /* 清不掉也读不出明文 */ }
        return null;
      }
    },
    async write(plainText) {
      const text = String(plainText ?? '');
      if (!text) throw new Error('要保存的登录状态是空的');
      const token = await protect(text);
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, String(token), { encoding: 'utf8', mode: 0o600 });
      try {
        renameSync(tmp, file);
      } catch (error) {
        try { rmSync(tmp, { force: true }); } catch { /* */ }
        throw error;
      }
    },
    async clear() {
      try { rmSync(file, { force: true }); } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    },
  };
}

/**
 * @param {object} options
 * @param {() => object} options.readConfig
 * @param {(patch: object) => string} options.saveConfig
 * @param {{read(): Promise<string|object|null>, write(text: string): Promise<void>, clear(): Promise<void>}} options.credentialStore
 * @param {ReturnType<typeof createAuthClient>} [options.authClient]
 * @param {() => number} [options.now]
 * @param {(line: string) => void} [options.log]
 * @param {string} [options.cacheDir] 目录缓存目录（只存元数据）；不给则只在内存里
 * @param {number} [options.ttlMs] 目录 TTL；默认 5 分钟（测试可用环境变量缩短）
 * @param {number} [options.catalogTimeoutMs] 同步目录的超时
 * @param {(options: {url: string, token: string, timeoutMs?: number}) => Promise<object>} [options.createSession]
 */
export function createKbRemoteSession({
  readConfig,
  saveConfig,
  credentialStore,
  authClient = undefined,
  fetchImpl = undefined,
  now = () => Date.now(),
  log = () => {},
  timeoutMs = 15_000,
  cacheDir = '',
  ttlMs = envAtLeast20('SEEACT_KB_REMOTE_TTL_MS', DEFAULT_TTL_MS),
  catalogTimeoutMs = DEFAULT_CATALOG_TIMEOUT_MS,
  createSession: createSessionImpl = undefined,
} = {}) {
  if (typeof readConfig !== 'function') throw new Error('缺少 readConfig');
  if (typeof saveConfig !== 'function') throw new Error('缺少 saveConfig');
  if (!credentialStore || typeof credentialStore.read !== 'function' || typeof credentialStore.write !== 'function' || typeof credentialStore.clear !== 'function') {
    throw new Error('缺少本机凭据存储');
  }
  const auth = authClient ?? createAuthClient({ fetchImpl, timeoutMs });
  const catalogTtlMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 20 ? Number(ttlMs) : DEFAULT_TTL_MS;
  const catalogTimeout = Number.isFinite(Number(catalogTimeoutMs)) && Number(catalogTimeoutMs) >= 50
    ? Number(catalogTimeoutMs) : DEFAULT_CATALOG_TIMEOUT_MS;
  const catalogFile = cacheDir ? join(String(cacheDir), 'catalog.json') : '';

  let record = null;
  let user = null;
  let state = 'none';
  let error = null;
  let expiresAt = 0;
  let restored = false;
  let restoring = null;
  // 票 11：远程目录只存元数据；正文永远按需取、只在内存里做 5 分钟缓存（那部分在 remote-knowledge.mjs）。
  let packs = [];
  let syncedAt = 0;
  let catalogError = null;
  let lastAttempt = 0;
  let gen = 0;
  let inflight = null;
  let inflightKey = '';
  let sessionIdentity = '';
  let disposed = false;
  let timer = null;

  function configured() {
    return Boolean(effectiveUrl());
  }

  function snapshot() {
    return {
      configured: configured(),
      url: effectiveUrl(),
      account: record?.displayName || user?.displayName || configFields().remoteAccount || '',
      // 「仅远程」只在确实配置了远程源时生效；没有地址时按本地行为运行（spec 票 11）。
      remoteOnly: configFields().remoteOnly === true && configured(),
      state,
      user: user ? { username: user.username, displayName: user.displayName } : null,
      expiresAt,
      packs,
      syncedAt,
      error: catalogError,
      gen,
    };
  }

  function deleteCatalogFile() {
    if (!catalogFile) return;
    try { rmSync(catalogFile, { force: true }); } catch { /* 清不掉元数据缓存也不能让状态留在内存里 */ }
  }

  function clearCatalogMemory() {
    packs = [];
    syncedAt = 0;
    catalogError = null;
    lastAttempt = 0;
  }

  function resetCatalog({ file = true } = {}) {
    clearCatalogMemory();
    // 票 11：换账号 / 换源 / 退出 / 登录失效时，正文内存副本一起作废，别留给下一条会话。
    clearRemoteBodyCache();
    gen += 1;
    sessionIdentity = '';
    if (file) deleteCatalogFile();
  }

  function loadCatalogCache(baseUrl) {
    clearCatalogMemory();
    if (!catalogFile) return;
    let raw;
    try { raw = readFileSync(catalogFile, 'utf8'); } catch { return; }
    const cached = parseCatalogCache(raw, baseUrl);
    if (!cached) {
      deleteCatalogFile();
      return;
    }
    packs = cached.packs;
    syncedAt = cached.syncedAt;
  }

  function writeCatalogCache(baseUrl, list, stamp) {
    if (!catalogFile) return;
    try {
      mkdirSync(dirname(catalogFile), { recursive: true });
      const doc = catalogCacheDoc({ source: baseUrl, syncedAt: stamp, packs: list });
      const tmp = `${catalogFile}.${process.pid}.${now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(doc), { encoding: 'utf8', mode: 0o600 });
      try { renameSync(tmp, catalogFile); } catch (renameError) {
        try { rmSync(tmp, { force: true }); } catch { /* */ }
        throw renameError;
      }
    } catch (writeError) {
      safeLog(log, `[seeact-kb] 写远程知识源目录缓存失败（${String(writeError?.name ?? 'Error')}）`);
    }
  }

  function catalogIdentity(rec) {
    return `${rec?.baseUrl ?? ''}\u0000${rec?.username ?? ''}\u0000${rec?.token ?? ''}`;
  }

  function adoptIdentity(nextRecord) {
    if (!nextRecord) {
      resetCatalog();
      return;
    }
    const identity = catalogIdentity(nextRecord);
    if (identity === sessionIdentity) return;
    if (sessionIdentity) {
      // 已有一个身份又换成别的（换账号 / 重新登录 / 改密换令牌）：旧目录与缓存文件都不能再用。
      clearCatalogMemory();
      deleteCatalogFile();
    } else {
      clearCatalogMemory();
    }
    loadCatalogCache(nextRecord.baseUrl);
    gen += 1;
    sessionIdentity = identity;
    lastAttempt = 0;
  }

  function makeMcp({ url, token } = {}) {
    if (typeof createSessionImpl === 'function') return createSessionImpl({ url, token, timeoutMs: catalogTimeout });
    return openMcpSession({
      name: 'kb-remote',
      transport: 'http',
      url,
      headers: { authorization: `Bearer ${token}` },
      timeoutMs: catalogTimeout,
    }, { log: () => {} });
  }

  async function beginRefresh() {
    if (disposed || !record || state !== 'user') return snapshot();
    const runBase = record.baseUrl;
    const runToken = record.token;
    const runKey = `${runBase}\u0000${runToken}`;
    if (inflight && inflightKey === runKey) return inflight;
    lastAttempt = now();
    let promise;
    promise = (async () => {
      try {
        const nextPacks = await fetchRemoteCatalog({
          mcpUrl: `${runBase}/mcp`,
          token: runToken,
          createSession: (options) => makeMcp({ url: options.url, token: options.token }),
          timeoutMs: catalogTimeout,
        });
        if (disposed || !record || record.baseUrl !== runBase || record.token !== runToken || state !== 'user') return;
        const stamp = now();
        packs = nextPacks;
        syncedAt = stamp;
        catalogError = null;
        writeCatalogCache(runBase, packs, stamp);
      } catch (syncError) {
        if (disposed || !record || record.baseUrl !== runBase || record.token !== runToken || state !== 'user') return;
        const mapped = mapRemoteError(syncError, { context: 'client' });
        if (shouldInvalidateAuth(mapped.code)) {
          await invalidateAuth(authInvalidationError(mapped.code, mapped.message));
          return;
        }
        // 网络失败沿用内存里已有的目录（启动时可能刚从仅元数据缓存读进来）。
        catalogError = mapped;
      } finally {
        if (inflight === promise) {
          inflight = null;
          inflightKey = '';
        }
      }
    })();
    inflight = promise;
    inflightKey = runKey;
    return promise;
  }

  async function ensureFresh() {
    await ensureRestored();
    if (state !== 'user' || !record) return snapshot();
    if (inflight) {
      try { await inflight; } catch { /* 失败由 beginRefresh 记进 catalogError */ }
      return snapshot();
    }
    const stamp = now();
    const stale = syncedAt <= 0 || stamp - syncedAt >= catalogTtlMs;
    if (!stale) return snapshot();
    if (lastAttempt > 0 && stamp - lastAttempt < RETRY_FLOOR_MS && (catalogError || syncedAt <= 0)) return snapshot();
    try { await beginRefresh(); } catch { /* 记进 catalogError */ }
    return snapshot();
  }

  async function refresh() {
    await ensureRestored();
    try { await beginRefresh(); } catch { /* 记进 catalogError */ }
    return snapshot();
  }

  async function invalidateAuth(reason = null) {
    forget();
    state = 'expired';
    error = reason ?? { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
    restored = true;
    resetCatalog();
    await clearCredentialQuietly();
  }

  function authFailureNow() {
    if (!configured()) return fail('KB_REMOTE_UNCONFIGURED', '还没配置远程知识源。');
    if (!record || state !== 'user') return { ok: false, error: authFailureForState(state) };
    return null;
  }

  function noteFailure(mapped) {
    if (mapped && mapped.code !== 'KB_FORBIDDEN') catalogError = mapped;
  }

  function configFields() {
    const raw = readConfig?.() ?? {};
    return {
      remoteUrl: String(raw.remoteUrl ?? '').trim(),
      remoteAccount: String(raw.remoteAccount ?? '').trim(),
      remoteOnly: raw.remoteOnly === true,
    };
  }

  const effectiveUrl = () => {
    if (record?.baseUrl) return record.baseUrl;
    try { return normalizeServiceUrl(configFields().remoteUrl).baseUrl; } catch { return configFields().remoteUrl; }
  };

  function publicConfig() {
    return configFields();
  }

  function publicState() {
    const cfg = configFields();
    const catalogCount = packs.reduce((sum, pack) => sum + (pack.scenes?.length ?? 0), 0);
    return {
      configured: Boolean(effectiveUrl()),
      url: effectiveUrl(),
      account: record?.displayName || user?.displayName || cfg.remoteAccount || '',
      remoteOnly: cfg.remoteOnly === true && configured(),
      state,
      user: user ? { username: user.username, displayName: user.displayName } : null,
      expiresAt,
      error,
      catalog: {
        packs,
        syncedAt,
        error: catalogError,
        count: packs.length,
        scenes: catalogCount,
        empty: Boolean(state === 'user' && syncedAt > 0 && packs.length === 0 && !catalogError),
        syncing: Boolean(inflight),
      },
    };
  }

  function remember(nextRecord, nextState) {
    record = nextRecord;
    user = nextRecord ? { username: nextRecord.username, displayName: nextRecord.displayName } : null;
    expiresAt = nextRecord ? nextRecord.expiresAt : 0;
    state = nextState;
  }

  function forget() {
    remember(null, 'none');
  }

  /** 清本机凭据；失败只记日志，不把「没清掉」说成成功。返回值给 logout 用来如实回报。 */
  async function clearCredentialQuietly() {
    try {
      await credentialStore.clear();
      return true;
    } catch (clearError) {
      safeLog(log, `[seeact-kb] 清除本机远程知识源登录状态失败（${String(clearError?.name ?? 'Error')}）`);
      return false;
    }
  }

  /**
   * 从凭据存储读一次。返回 false 表示凭据存储这次没读出来（保持未恢复，下次再试）；
   * 读到了（包括明确没有记录）返回 true。
   */
  async function doRestore() {
    let raw;
    try {
      raw = await credentialStore.read();
    } catch (readError) {
      safeLog(log, `[seeact-kb] 读取本机远程知识源登录状态失败（${String(readError?.name ?? 'Error')}）`);
      return false;
    }
    if (raw === null || raw === undefined || raw === '') {
      forget();
      error = null;
      resetCatalog();
      return true;
    }
    let parsed = raw;
    if (typeof raw === 'string') {
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
    }
    const normalized = normalizeSessionRecord(parsed);
    if (!normalized) {
      await clearCredentialQuietly();
      forget();
      error = null;
      resetCatalog();
      return true;
    }
    const cfg = configFields();
    let configBase = '';
    if (cfg.remoteUrl) {
      try { configBase = normalizeServiceUrl(cfg.remoteUrl).baseUrl; } catch { configBase = ''; }
    }
    if (configBase && configBase !== normalized.baseUrl) {
      // 配置里的服务地址已经换成别家：旧来源的会话不能继续用。
      await clearCredentialQuietly();
      forget();
      error = null;
      resetCatalog();
      return true;
    }
    const stateNow = recordSessionState(normalized, now());
    if (stateNow === 'expired') {
      forget();
      state = 'expired';
      error = { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
      await clearCredentialQuietly();
      resetCatalog();
      return true;
    }
    remember(normalized, stateNow === 'change' ? 'change' : 'user');
    error = null;
    if (state === 'user') adoptIdentity(normalized);
    else resetCatalog();
    return true;
  }

  async function ensureRestored() {
    if (!restored) {
      if (!restoring) {
        restoring = doRestore()
          .then((done) => { if (done) restored = true; })
          .finally(() => { restoring = null; });
      }
      await restoring;
    }
    if (restored) {
      const stateNow = record ? recordSessionState(record, now()) : 'none';
      if (stateNow === 'expired') {
        forget();
        state = 'expired';
        error = { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
        await clearCredentialQuietly();
        resetCatalog();
      } else if (record && stateNow === 'none') {
        await clearCredentialQuietly();
        forget();
        resetCatalog();
      }
    }
  }

  async function view() {
    await ensureRestored();
    return { state: publicState(), config: publicConfig() };
  }

  /** 当前是否有未结束（包括待改密）的远程会话；/api/config 拒绝绕过页面换源用它。 */
  async function isActive() {
    await ensureRestored();
    return Boolean(record);
  }

  async function testConnection({ url, username = '', password = '' } = {}) {
    await ensureRestored();
    let base;
    try { base = normalizeServiceUrl(url).baseUrl; } catch (e) { return { ok: false, error: mapRemoteError(e) }; }
    const name = String(username ?? '').trim();
    const secret = typeof password === 'string' ? password : '';
    try {
      if (name && secret) {
        const tested = await auth.test(base, { username: name, password: secret });
        return {
          ok: true,
          initialized: tested.initialized !== false,
          checkedAccount: true,
          user: tested.user ? { username: tested.user.username, displayName: tested.user.displayName || tested.user.username } : null,
          mustChangePassword: tested.mustChangePassword === true,
        };
      }
      if (!name && !secret && record && base === record.baseUrl) {
        const me = await auth.me(base, record.token);
        return {
          ok: true,
          checkedAccount: true,
          user: me.user ? { username: me.user.username, displayName: me.user.displayName || me.user.username } : null,
          mustChangePassword: state === 'change',
        };
      }
      const status = await auth.status(base);
      return { ok: true, initialized: status.initialized !== false, checkedAccount: false };
    } catch (e) {
      return { ok: false, error: mapRemoteError(e, { context: 'client' }) };
    }
  }

  async function login({ url, username, password } = {}) {
    await ensureRestored();
    let base;
    try { base = normalizeServiceUrl(url).baseUrl; } catch (e) { return { ok: false, error: mapRemoteError(e) }; }
    const name = String(username ?? '').trim();
    const secret = typeof password === 'string' ? password : '';
    if (!name || !secret) return { ok: false, error: { code: 'KB_BAD_ARGS', message: '要填服务地址、账号和密码' } };
    if (record && state !== 'expired') {
      return { ok: false, error: { code: 'KB_REMOTE_SESSION_ACTIVE', message: KB_REMOTE_TEXT.ACTIVE_SESSION } };
    }
    if (record || state === 'expired') {
      forget();
      await clearCredentialQuietly();
    }
    resetCatalog();
    let doc;
    try {
      doc = await auth.login(base, { username: name, password: secret });
    } catch (e) {
      return { ok: false, error: mapRemoteError(e, { context: 'client' }) };
    }
    let nextRecord;
    try {
      nextRecord = sessionRecordFromLogin(base, doc);
    } catch (e) {
      return { ok: false, error: mapRemoteError(e, { context: 'client' }) };
    }
    try {
      await credentialStore.write(JSON.stringify(nextRecord));
    } catch {
      return {
        ok: false,
        error: {
          code: 'KB_REMOTE_CREDENTIALS_UNAVAILABLE',
          message: '登录状态没能写入本机凭据库，请检查本机凭据服务后再试',
        },
      };
    }
    // 持久配置只留服务地址与账号显示名（口令与 token 只在凭据存储里）。
    try {
      saveConfig({ remoteUrl: nextRecord.baseUrl, remoteAccount: nextRecord.displayName });
    } catch {
      safeLog(log, '[seeact-kb] 远程知识源登录成功但本机配置写入失败');
      // 本机配置写不下就别假装登录成功：尽快撤销刚拿到的会话，并清掉凭据。
      try { await auth.logout(nextRecord.baseUrl, nextRecord.token); } catch { /* 服务不可达也照清 */ }
      await clearCredentialQuietly();
      forget();
      return {
        ok: false,
        error: { code: 'KB_REMOTE_CREDENTIALS_UNAVAILABLE', message: '登录状态没能保存到本机配置，请稍后重试' },
      };
    }
    remember(nextRecord, nextRecord.kind === 'change' ? 'change' : 'user');
    restored = true;
    error = null;
    if (nextRecord.kind === 'user') {
      adoptIdentity(nextRecord);
      try { await beginRefresh(); } catch { /* 目录同步失败不影响登录结果 */ }
    } else {
      resetCatalog();
    }
    return {
      ok: true,
      state: state,
      mustChangePassword: state === 'change',
      baseUrl: nextRecord.baseUrl,
      user: { username: nextRecord.username, displayName: nextRecord.displayName },
      expiresAt: nextRecord.expiresAt,
      error: null,
    };
  }

  async function changePassword({ currentPassword, newPassword, confirmPassword } = {}) {
    await ensureRestored();
    if (!record) {
      if (state === 'expired') return { ok: false, error: { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED } };
      return { ok: false, error: { code: 'KB_REMOTE_NOT_SIGNED_IN', message: KB_REMOTE_TEXT.NOT_SIGNED_IN } };
    }
    const previous = record;
    if (previous.expiresAt <= now()) {
      forget();
      state = 'expired';
      error = { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
      await clearCredentialQuietly();
      resetCatalog();
      return { ok: false, error: { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED } };
    }
    const wasChange = previous.kind === 'change';
    let result;
    try {
      result = await auth.changePassword(previous.baseUrl, previous.token, {
        ...(wasChange ? {} : { currentPassword: typeof currentPassword === 'string' ? currentPassword : '' }),
        newPassword,
        confirmPassword,
      });
    } catch (e) {
      const mapped = mapRemoteError(e, { context: 'client' });
      if (isAuthInvalidationCode(mapped.code)) {
        forget();
        state = 'expired';
        error = { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
        await clearCredentialQuietly();
        resetCatalog();
        return { ok: false, error: { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED } };
      }
      return { ok: false, error: mapped };
    }
    let nextRecord;
    try {
      nextRecord = sessionRecordFromPasswordChange(previous, result);
    } catch (e) {
      return { ok: false, error: mapRemoteError(e, { context: 'client' }) };
    }
    try {
      await credentialStore.write(JSON.stringify(nextRecord));
    } catch {
      return {
        ok: false,
        error: { code: 'KB_REMOTE_CREDENTIALS_UNAVAILABLE', message: '新口令已生效，但登录状态没能保存；请退出后重新登录' },
      };
    }
    remember(nextRecord, 'user');
    restored = true;
    error = null;
    const identityChanged = wasChange || nextRecord.token !== previous.token;
    if (identityChanged) resetCatalog();
    adoptIdentity(nextRecord);
    if (identityChanged) {
      try { await beginRefresh(); } catch { /* 目录同步失败不影响改密结果 */ }
    }
    if (nextRecord.displayName !== previous.displayName || nextRecord.username !== previous.username) {
      try { saveConfig({ remoteAccount: nextRecord.displayName }); } catch {
        safeLog(log, '[seeact-kb] 远程知识源改密成功但账号显示名写入配置失败');
      }
    }
    return {
      ok: true,
      state,
      user: { username: nextRecord.username, displayName: nextRecord.displayName },
      expiresAt: nextRecord.expiresAt,
      error: null,
    };
  }

  async function logout() {
    await ensureRestored();
    const previous = record;
    let reachable = false;
    let revoked = false;
    if (previous) {
      const base = previous.baseUrl || (() => {
        try { return normalizeServiceUrl(configFields().remoteUrl).baseUrl; } catch { return ''; }
      })();
      if (base) {
        try {
          const doc = await auth.logout(base, previous.token);
          reachable = true;
          revoked = doc?.revoked === true;
        } catch { reachable = false; }
      }
    }
    try {
      await credentialStore.clear();
    } catch {
      return {
        ok: false,
        error: { code: 'KB_REMOTE_CREDENTIALS_UNAVAILABLE', message: '本机登录状态没能清除，请稍后重试' },
      };
    }
    forget();
    restored = true;
    error = null;
    resetCatalog();
    return { ok: true, revoked, reachable };
  }

  /** 启动时后台恢复（不阻塞首帧）；状态接口自己也会等这一次恢复。 */
  async function restore() {
    await ensureRestored();
    if (state === 'user' && record) {
      try { await beginRefresh(); } catch { /* 启动同步失败只记录在目录错误里 */ }
    }
  }

  async function callRemoteTool(name, args) {
    const session = await makeMcp({ url: `${record.baseUrl}/mcp`, token: record.token });
    try {
      return await session.callTool(name, args);
    } finally {
      try { session.dispose?.(); } catch { /* */ }
    }
  }

  function remoteFailure(result, fallbackCode, fallbackMessage, extra = {}) {
    const failed = toolFailure(result, fallbackCode, fallbackMessage, extra);
    if (shouldInvalidateAuth(failed?.error?.code)) {
      return { authInvalid: true, failed };
    }
    return { authInvalid: false, failed };
  }

  async function handleRemoteFailure(result, fallbackCode, fallbackMessage, extra = {}) {
    const { authInvalid, failed } = remoteFailure(result, fallbackCode, fallbackMessage, extra);
    if (authInvalid) {
      const reason = authInvalidationError(failed.error.code, failed.error.message);
      await invalidateAuth(reason);
      return { ok: false, error: reason };
    }
    noteFailure(failed.error);
    return failed;
  }

  async function search(query, { limit = 50 } = {}) {
    await ensureRestored();
    const gate = authFailureNow();
    if (gate) return gate;
    await ensureFresh();
    const again = authFailureNow();
    if (again) return again;
    let result;
    try {
      result = await callRemoteTool('kb_search', { query: String(query ?? ''), limit: Math.max(1, Math.min(50, Number(limit) || 50)) });
    } catch (searchError) {
      const mapped = mapRemoteError(searchError, { context: 'client' });
      if (shouldInvalidateAuth(mapped.code)) {
        const reason = authInvalidationError(mapped.code, mapped.message);
        await invalidateAuth(reason);
        return { ok: false, error: reason };
      }
      noteFailure(mapped);
      return { ok: false, error: mapped };
    }
    if (!result?.ok) {
      return handleRemoteFailure(result, 'KB_REMOTE_UNAVAILABLE', '远程知识源没有返回检索结果。');
    }
    let doc = null;
    try { doc = JSON.parse(String(result.text ?? '')); } catch { doc = null; }
    if (!doc || typeof doc !== 'object') {
      return fail('KB_REMOTE_BAD_RESPONSE', '远程知识源没有返回检索结果。');
    }
    const hits = Array.isArray(doc.hits) ? doc.hits.map(projectHit).filter(Boolean) : [];
    return { ok: true, hits };
  }

  async function getScene({ scene, pack } = {}) {
    await ensureRestored();
    const unconfigured = authFailureNow();
    if (unconfigured?.error?.code === 'KB_REMOTE_UNCONFIGURED') return unconfigured;
    const sceneName = String(scene ?? '').trim();
    const packName = String(pack ?? '').trim().replace(/^kb-/i, '').toLowerCase();
    if (!sceneName) return fail('KB_SCENE_INVALID_ARGS', 'skill 取正文要带场景名。');
    if (unconfigured) return unconfigured;
    await ensureFresh();
    const authNow = authFailureNow();
    if (authNow) return authNow;
    if (!packName) {
      const matches = [];
      for (const item of packs) {
        for (const row of item.scenes ?? []) {
          if (String(row.scene).toLowerCase() === sceneName.toLowerCase()
            || String(row.sceneName ?? '').toLowerCase() === sceneName.toLowerCase()) {
            matches.push({ pack: item.name, scene: row.scene });
          }
        }
      }
      if (matches.length > 1) {
        return fail('KB_SCENE_AMBIGUOUS', `场景名「${sceneName}」在多个包里重名，加上 pack 再调一次。`, { candidates: matches });
      }
      if (matches.length === 0) {
        return fail('KB_SCENE_NOT_FOUND', `远程知识源的目录里没找到场景「${sceneName}」。`);
      }
    }
    let result;
    try {
      result = await callRemoteTool('kb_get', { scene: sceneName, pack: packName });
    } catch (getError) {
      const mapped = mapRemoteError(getError, { context: 'client' });
      if (shouldInvalidateAuth(mapped.code)) {
        const reason = authInvalidationError(mapped.code, mapped.message);
        await invalidateAuth(reason);
        return { ok: false, error: reason };
      }
      noteFailure(mapped);
      return { ok: false, error: mapped };
    }
    if (!result?.ok) {
      return handleRemoteFailure(result, 'KB_SCENE_UNAVAILABLE', '远程知识源没有返回这个场景的正文。', { pack: packName, scene: sceneName });
    }
    let doc = null;
    try { doc = JSON.parse(String(result.text ?? '')); } catch { doc = null; }
    const selected = selectedScene(doc, packName, sceneName);
    if (!selected) return fail('KB_REMOTE_BAD_RESPONSE', '远程知识源没有返回这个场景的正文。', { pack: packName, scene: sceneName });
    if (!String(selected.body ?? '').trim()) {
      return fail('KB_SCENE_EMPTY', `远程场景「${selected.scene ?? sceneName}」没有正文。`, { pack: packName, scene: sceneName });
    }
    return { ok: true, scene: selected };
  }

  function isRemoteOnly() {
    try { return configFields().remoteOnly === true && configured(); } catch { return false; }
  }

  function dispose() {
    disposed = true;
    if (timer) {
      try { clearInterval(timer); } catch { /* */ }
      timer = null;
    }
  }

  if (catalogTtlMs > 0) {
    timer = setInterval(() => {
      if (disposed || state !== 'user' || !record || inflight) return;
      if (now() - syncedAt < catalogTtlMs) return;
      beginRefresh().catch(() => {});
    }, Math.max(20, Math.min(catalogTtlMs, 5 * 60 * 1000)));
    timer.unref?.();
  }

  return {
    view,
    isActive,
    restore,
    testConnection,
    login,
    changePassword,
    logout,
    configured,
    snapshot,
    isRemoteOnly,
    ensureFresh,
    refresh,
    search,
    getScene,
    dispose,
    cacheFile: catalogFile,
  };
}
