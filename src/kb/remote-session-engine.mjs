/**
 * 远程知识源会话编排共享层（F4）。
 *
 * `remote.mjs`（DSH：凭据在宿主 sessionStore）与 `remote-session.mjs`（独立版：DPAPI 文件）
 * 的登录 / 改密 / 退出 / 目录刷新 / 检索 / 取正文规则收在这里；两边只注入身份、配置读写、
 * 凭据存取与对外快照形状。
 *
 * 两套实现有意保留的差异（不要合并掉）：
 *   - 配置：DSH 走 `adoptConfig()` 装载并通知；独立版每次读当前配置。
 *   - 403：独立版连 `KB_FORBIDDEN` 一并作废会话，DSH 只认 auth invalidation 码。
 *   - 凭据：DSH 的 sessionStore 缺失 / 读失败当“暂不可用，保持现状”；独立版读失败留待重试。
 *   - 目录缓存：DSH 清整个缓存目录、不删坏缓存文件；独立版只删 catalog.json、坏文件删掉。
 *   - 恢复：DSH 每次 reload 都读凭据；独立版只在首次读，之后只查过期。
 *   - 错误字段：DSH 单 `error`；独立版分 `sessionError` 与 `catalogError`。
 *
 * 共用真源仍是 `remote-core.mjs`（地址 / 错误映射 / 会话状态 / 目录同步 / 缓存格式）。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  KB_REMOTE_TEXT,
  catalogCacheDoc,
  fetchRemoteCatalog,
  isAuthInvalidationCode,
  kbRemoteError,
  mapRemoteError,
  normalizeServiceUrl,
  normalizeSessionRecord,
  parseCatalogCache,
  probeRemoteTools,
  projectHit,
  selectedScene,
  sessionRecordFromLogin,
  sessionRecordFromPasswordChange,
  sessionState,
} from './remote-core.mjs';

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CATALOG_TIMEOUT_MS = 5_000;
const RETRY_FLOOR_MS = 30_000;
const CACHE_FILE_NAME = 'catalog.json';

function envAtLeast20(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 20 ? raw : fallback;
}

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
}

function safeLog(log, line) {
  try { log(line); } catch { /* 日志失败不影响主流程 */ }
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

/**
 * @param {object} options
 * @param {'dsh'|'standalone'} options.kind
 * @param {() => number} [options.now]
 * @param {(line: string) => void} [options.log]
 * @param {number} [options.ttlMs]
 * @param {ReturnType<import('./remote-core.mjs').createAuthClient>} options.auth
 * @param {(options: {url: string, token: string, timeoutMs?: number}) => Promise<object>} options.makeMcp
 * @param {() => {url?: string, account?: string, remoteOnly?: boolean}} options.readConfig
 * @param {{load(): Promise<unknown>, save(record: object): Promise<void>, clear(): Promise<void>}} options.credential
 * @param {string} [options.cacheDir]
 * @param {() => void} [options.clearBodyCache]
 * @param {(patch: object) => unknown} [options.saveConfig]
 * @param {(reason?: string) => void} [options.notify]
 * @param {number} [options.catalogTimeoutMs]
 * @param {(pack: object) => object} [options.buildSkill]
 */
export function createRemoteSessionEngine({
  kind,
  now = () => Date.now(),
  log = () => {},
  ttlMs = undefined,
  auth,
  makeMcp,
  readConfig,
  credential,
  cacheDir = '',
  clearBodyCache = () => {},
  saveConfig = undefined,
  notify = () => {},
  catalogTimeoutMs = undefined,
  buildSkill = undefined,
} = {}) {
  if (kind !== 'dsh' && kind !== 'standalone') throw new Error('未知的远程会话实现');
  if (typeof readConfig !== 'function') throw new Error('缺少 readConfig');
  if (!auth) throw new Error('缺少 auth');
  if (typeof makeMcp !== 'function') throw new Error('缺少 makeMcp');
  if (!credential || typeof credential.load !== 'function' || typeof credential.save !== 'function' || typeof credential.clear !== 'function') {
    throw new Error('缺少凭据存储');
  }
  if (kind === 'standalone' && typeof saveConfig !== 'function') throw new Error('缺少 saveConfig');

  const standalone = kind === 'standalone';
  let catalogTtlMs;
  if (ttlMs === undefined) {
    const fromEnv = envAtLeast20('SEEACT_KB_REMOTE_TTL_MS', DEFAULT_TTL_MS);
    catalogTtlMs = standalone && !(Number.isFinite(fromEnv) && fromEnv >= 20) ? DEFAULT_TTL_MS : fromEnv;
  } else if (standalone) {
    const raw = Number(ttlMs);
    catalogTtlMs = Number.isFinite(raw) && raw >= 20 ? raw : DEFAULT_TTL_MS;
  } else {
    catalogTtlMs = ttlMs;
  }
  const catalogTimeout = Number.isFinite(Number(catalogTimeoutMs)) && Number(catalogTimeoutMs) >= 50
    ? Number(catalogTimeoutMs) : DEFAULT_CATALOG_TIMEOUT_MS;
  const cacheFile = cacheDir ? join(String(cacheDir), CACHE_FILE_NAME) : '';

  let disposed = false;
  let timer = null;
  let cfg = { url: '', account: '', remoteOnly: false };
  let adopted = false;
  let sourceKey = null;
  let record = null;
  let user = null;
  let state = 'none';
  let expiresAt = 0;
  let sessionError = null;
  let catalogError = null;
  let packs = [];
  let syncedAt = 0;
  let lastAttempt = 0;
  let gen = 0;
  let inflight = null;
  let inflightKey = '';
  let sessionIdentity = '';
  let restored = false;
  let restoring = null;

  /* ------------------------------------------------------------ 配置 / 状态 */

  function readNormalizedConfig() {
    const raw = readConfig?.() ?? {};
    return {
      url: String(raw.url ?? '').trim(),
      account: String(raw.account ?? '').trim(),
      remoteOnly: raw.remoteOnly === true,
    };
  }

  function currentConfig() {
    return standalone ? readNormalizedConfig() : cfg;
  }

  function effectiveUrl() {
    if (record?.baseUrl) return record.baseUrl;
    const current = currentConfig();
    try { return normalizeServiceUrl(current.url).baseUrl; } catch { return String(current.url ?? '').trim(); }
  }

  function configured() {
    return Boolean(effectiveUrl());
  }

  function connectionKey() {
    return `${effectiveUrl()}\u0000${record?.username ?? ''}`;
  }

  function getState() {
    const current = currentConfig();
    const url = effectiveUrl();
    return {
      configured: Boolean(url),
      url,
      account: record?.displayName || user?.displayName || current.account || '',
      // 「仅远程」只在确实配置了远程源时生效；没有地址时按本地行为运行。
      remoteOnly: current.remoteOnly === true && Boolean(url),
      state,
      user: user ? { username: user.username, displayName: user.displayName } : null,
      expiresAt,
      packs,
      syncedAt,
      sessionError,
      catalogError,
      error: sessionError,
      gen,
      inflight,
      record,
      config: current,
      restored,
    };
  }

  function getConfig() {
    return currentConfig();
  }

  function emit(reason) {
    try { notify(reason); } catch (e) { safeLog(log, `[seeact-kb] 通知失败：${e?.message ?? e}`); }
  }

  function shouldInvalidateAuth(code) {
    return isAuthInvalidationCode(code) || (standalone && String(code ?? '') === 'KB_FORBIDDEN');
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

  function remember(nextRecord, nextState) {
    record = nextRecord;
    user = nextRecord ? { username: nextRecord.username, displayName: nextRecord.displayName } : null;
    expiresAt = nextRecord ? nextRecord.expiresAt : 0;
    state = nextState;
  }

  function forget() {
    remember(null, 'none');
  }

  /* ------------------------------------------------------------ 目录缓存 */

  function clearCacheDir() {
    if (!cacheDir) return;
    try { rmSync(cacheDir, { recursive: true, force: true }); } catch { /* 清缓存失败不影响内存状态 */ }
  }

  function deleteCatalogFile() {
    if (!cacheFile) return;
    try { rmSync(cacheFile, { force: true }); } catch { /* 清不掉元数据缓存也不能让状态留在内存里 */ }
  }

  function clearLocalCatalogDsh() {
    packs = [];
    syncedAt = 0;
    lastAttempt = 0;
    sessionError = null;
    catalogError = null;
    clearCacheDir();
  }

  function clearCatalogMemoryStandalone() {
    packs = [];
    syncedAt = 0;
    catalogError = null;
    lastAttempt = 0;
  }

  function resetCatalogStandalone({ file = true } = {}) {
    clearCatalogMemoryStandalone();
    try { clearBodyCache(); } catch { /* 正文缓存失效失败不影响目录状态 */ }
    gen += 1;
    sessionIdentity = '';
    if (file) deleteCatalogFile();
  }

  function loadCatalogCache(baseUrl) {
    if (standalone) clearCatalogMemoryStandalone();
    else {
      packs = [];
      syncedAt = 0;
    }
    if (standalone && !cacheFile) return;
    let raw;
    try { raw = readFileSync(cacheFile, 'utf8'); } catch { return; }
    const cached = parseCatalogCache(raw, baseUrl);
    if (!cached) {
      if (standalone) deleteCatalogFile();
      return;
    }
    packs = cached.packs;
    syncedAt = cached.syncedAt;
  }

  function writeCache(baseUrl, list, stamp) {
    if (standalone) {
      if (!cacheFile) return;
      try {
        mkdirSync(dirname(cacheFile), { recursive: true });
        const doc = catalogCacheDoc({ source: baseUrl, syncedAt: stamp, packs: list });
        const tmp = `${cacheFile}.${process.pid}.${now()}.tmp`;
        writeFileSync(tmp, JSON.stringify(doc), { encoding: 'utf8', mode: 0o600 });
        try { renameSync(tmp, cacheFile); } catch (renameError) {
          try { rmSync(tmp, { force: true }); } catch { /* */ }
          throw renameError;
        }
      } catch (writeError) {
        safeLog(log, `[seeact-kb] 写远程知识源目录缓存失败（${String(writeError?.name ?? 'Error')}）`);
      }
      return;
    }
    try {
      mkdirSync(cacheDir, { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(catalogCacheDoc({ source: baseUrl, syncedAt: stamp, packs: list })), 'utf8');
      renameSync(tmp, cacheFile);
    } catch (writeError) {
      safeLog(log, `[seeact-kb] 远程目录缓存写盘失败：${writeError?.message ?? writeError}`);
    }
  }

  /* ------------------------------------------------------------ 凭据 */

  async function clearCredentialQuietly() {
    try {
      await credential.clear();
      return true;
    } catch (clearError) {
      safeLog(log, standalone
        ? `[seeact-kb] 清除本机远程知识源登录状态失败（${String(clearError?.name ?? 'Error')}）`
        : `[seeact-kb] 清除远程会话凭据失败：${clearError?.message ?? clearError}`);
      return false;
    }
  }

  /**
   * 作废会话：DSH 还允许 `nextState='none'`（读不到/不匹配记录），独立版固定成过期并带 reason。
   * 两边的目录清理、代次、凭据清除口径在本函数里按身份分支，调用方只表达“为什么作废”。
   */
  async function invalidateAuth(nextState = 'expired', nextError = null, reason = undefined) {
    if (standalone) {
      forget();
      state = 'expired';
      sessionError = reason ?? { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
      restored = true;
      resetCatalogStandalone();
      await clearCredentialQuietly();
      return;
    }
    record = null;
    user = null;
    expiresAt = 0;
    state = nextState;
    sourceKey = connectionKey();
    clearLocalCatalogDsh();
    sessionError = nextError;
    gen += 1;
    sessionIdentity = '';
    await clearCredentialQuietly();
    emit('session-reset');
  }

  /* ------------------------------------------------------------ 配置装载（DSH） */

  function adoptConfig() {
    const next = readNormalizedConfig();
    const changed = next.url !== cfg.url || next.account !== cfg.account || next.remoteOnly !== cfg.remoteOnly;
    const wasAdopted = adopted;
    adopted = true;
    const prevKey = sourceKey;
    cfg = next;

    // 外部把服务地址改成另一个来源：旧来源的会话与目录不能继续用。
    let configBase = '';
    if (next.url) {
      try { configBase = normalizeServiceUrl(next.url).baseUrl; } catch { configBase = ''; }
    }
    if (record && configBase && configBase !== record.baseUrl) {
      record = null;
      user = null;
      expiresAt = 0;
      state = 'none';
      sessionIdentity = '';
      clearLocalCatalogDsh();
      gen += 1;
      try { void Promise.resolve(credential.clear?.()).catch(() => {}); } catch { /* 凭据清除失败下一次读取再收紧 */ }
    }

    sourceKey = connectionKey();
    const connectionChanged = wasAdopted && prevKey !== null && prevKey !== sourceKey;
    if (connectionChanged) {
      clearLocalCatalogDsh();
      gen += 1;
    }
    if (changed || connectionChanged) emit('config');
    return { changed: changed || !wasAdopted, configured: configured(), connectionChanged: connectionChanged || !wasAdopted && Boolean(configured()) };
  }

  function isRemoteOnly() {
    if (!standalone) {
      try { adoptConfig(); } catch { /* 读不到配置时沿用上一次已知模式 */ }
    }
    try { return currentConfig().remoteOnly === true && configured(); } catch { return false; }
  }

  /* ------------------------------------------------------------ 恢复 */

  async function reloadSessionDsh() {
    if (disposed) return getState();
    let loaded;
    try { loaded = await credential.load(); } catch { loaded = undefined; }
    if (loaded === undefined) return getState(); // 凭据服务还没就绪：保持现状，等注入回调再恢复
    if (loaded === null) {
      if (record || state !== 'none' || packs.length || syncedAt) {
        record = null;
        user = null;
        expiresAt = 0;
        state = 'none';
        clearLocalCatalogDsh();
        gen += 1;
        sessionIdentity = '';
        emit('session-reset');
      }
      return getState();
    }
    const normalized = normalizeSessionRecord(loaded);
    if (!normalized) {
      await invalidateAuth('none', null);
      return getState();
    }
    let configBase = '';
    if (cfg.url) {
      try { configBase = normalizeServiceUrl(cfg.url).baseUrl; } catch { configBase = ''; }
    }
    if (configBase && configBase !== normalized.baseUrl) {
      await invalidateAuth('none', null);
      return getState();
    }
    const stateNow = sessionState(normalized, now());
    if (stateNow === 'expired') {
      record = null;
      user = null;
      expiresAt = 0;
      state = 'expired';
      clearLocalCatalogDsh();
      sessionError = { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
      gen += 1;
      sessionIdentity = '';
      await clearCredentialQuietly();
      emit('session-reset');
      return getState();
    }
    const identity = `${normalized.baseUrl}\u0000${normalized.username}\u0000${normalized.token}`;
    const identityChanged = identity !== sessionIdentity;
    if (identityChanged) {
      // 启动/从凭据库恢复时只重读磁盘目录缓存，不能删缓存；已有一个身份再换成别的才按换账号清掉。
      if (sessionIdentity) clearLocalCatalogDsh();
      else {
        packs = [];
        syncedAt = 0;
        lastAttempt = 0;
        sessionError = null;
        catalogError = null;
      }
      loadCatalogCache(normalized.baseUrl);
      gen += 1;
      sessionIdentity = identity;
    }
    record = normalized;
    user = { username: normalized.username, displayName: normalized.displayName };
    sourceKey = connectionKey();
    expiresAt = normalized.expiresAt;
    state = stateNow === 'change' ? 'change' : 'user';
    if (state === 'user') {
      sessionError = null;
      lastAttempt = 0;
    }
    emit('session');
    return getState();
  }

  async function doRestoreStandalone() {
    let raw;
    try {
      raw = await credential.load();
    } catch (readError) {
      safeLog(log, `[seeact-kb] 读取本机远程知识源登录状态失败（${String(readError?.name ?? 'Error')}）`);
      return false;
    }
    if (raw === null || raw === undefined || raw === '') {
      forget();
      sessionError = null;
      resetCatalogStandalone();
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
      sessionError = null;
      resetCatalogStandalone();
      return true;
    }
    const current = readNormalizedConfig();
    let configBase = '';
    if (current.url) {
      try { configBase = normalizeServiceUrl(current.url).baseUrl; } catch { configBase = ''; }
    }
    if (configBase && configBase !== normalized.baseUrl) {
      // 配置里的服务地址已经换成别家：旧来源的会话不能继续用。
      await clearCredentialQuietly();
      forget();
      sessionError = null;
      resetCatalogStandalone();
      return true;
    }
    const stateNow = sessionState(normalized, now());
    if (stateNow === 'expired') {
      forget();
      state = 'expired';
      sessionError = { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
      await clearCredentialQuietly();
      resetCatalogStandalone();
      return true;
    }
    remember(normalized, stateNow === 'change' ? 'change' : 'user');
    sessionError = null;
    if (state === 'user') adoptIdentityStandalone(normalized);
    else resetCatalogStandalone();
    return true;
  }

  async function ensureRestored() {
    if (!standalone) return getState();
    if (!restored) {
      if (!restoring) {
        restoring = doRestoreStandalone()
          .then((done) => { if (done) restored = true; })
          .finally(() => { restoring = null; });
      }
      await restoring;
    }
    if (restored) {
      const stateNow = record ? sessionState(record, now()) : 'none';
      if (stateNow === 'expired') {
        forget();
        state = 'expired';
        sessionError = { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
        await clearCredentialQuietly();
        resetCatalogStandalone();
      } else if (record && stateNow === 'none') {
        await clearCredentialQuietly();
        forget();
        resetCatalogStandalone();
      }
    }
    return getState();
  }

  function adoptIdentityStandalone(nextRecord) {
    if (!nextRecord) {
      resetCatalogStandalone();
      return;
    }
    const identity = `${nextRecord.baseUrl}\u0000${nextRecord.username}\u0000${nextRecord.token}`;
    if (identity === sessionIdentity) return;
    if (sessionIdentity) {
      // 已有一个身份又换成别的（换账号 / 重新登录 / 改密换令牌）：旧目录与缓存文件都不能再用。
      clearCatalogMemoryStandalone();
      deleteCatalogFile();
    } else {
      clearCatalogMemoryStandalone();
    }
    loadCatalogCache(nextRecord.baseUrl);
    gen += 1;
    sessionIdentity = identity;
    lastAttempt = 0;
  }

  /* ------------------------------------------------------------ 目录刷新 */

  function makeMcpFromOptions(options) {
    return makeMcp({ url: options.url, token: options.token, timeoutMs: catalogTimeout });
  }

  function beginRefresh() {
    if (disposed) return Promise.resolve(getState());
    if (!record || state !== 'user') return Promise.resolve(getState());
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
          createSession: makeMcpFromOptions,
          ...(standalone ? { timeoutMs: catalogTimeout } : {}),
        });
        if (disposed || !record || record.baseUrl !== runBase || record.token !== runToken || state !== 'user') return;
        const stamp = now();
        packs = nextPacks;
        syncedAt = stamp;
        if (standalone) {
          catalogError = null;
        } else {
          sessionError = null;
          catalogError = null;
        }
        writeCache(runBase, packs, stamp);
        if (!standalone) emit('catalog');
      } catch (syncError) {
        if (disposed || !record || record.baseUrl !== runBase || record.token !== runToken || state !== 'user') return;
        const mapped = mapRemoteError(syncError, { context: 'client' });
        if (standalone) {
          if (shouldInvalidateAuth(mapped.code)) {
            await invalidateAuth('expired', null, authInvalidationError(mapped.code, mapped.message));
            return;
          }
          // 网络失败沿用内存里已有的目录（启动时可能刚从仅元数据缓存读进来）。
          catalogError = mapped;
        } else {
          if (isAuthInvalidationCode(mapped.code)) {
            await invalidateAuth('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
            return;
          }
          sessionError = mapped;
          emit('catalog-failure');
        }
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

  async function refresh() {
    if (standalone) {
      await ensureRestored();
      try { await beginRefresh(); } catch { /* 记进 catalogError */ }
    } else {
      await beginRefresh();
    }
    return getState();
  }

  async function ensureFresh() {
    if (standalone) {
      await ensureRestored();
      if (state !== 'user' || !record) return getState();
      if (inflight) {
        try { await inflight; } catch { /* 失败由 beginRefresh 记进 catalogError */ }
        return getState();
      }
      const stamp = now();
      const stale = syncedAt <= 0 || stamp - syncedAt >= catalogTtlMs;
      if (!stale) return getState();
      if (lastAttempt > 0 && stamp - lastAttempt < RETRY_FLOOR_MS && (catalogError || syncedAt <= 0)) return getState();
      try { await beginRefresh(); } catch { /* 记进 catalogError */ }
      return getState();
    }
    if (disposed) return getState();
    if (state !== 'user' || !record) return getState();
    const stamp = now();
    const hasCatalog = packs.length > 0 || syncedAt > 0;
    const retryMs = Math.min(catalogTtlMs, RETRY_FLOOR_MS);
    if (hasCatalog) {
      if (stamp - syncedAt >= catalogTtlMs && !(lastAttempt > 0 && stamp - lastAttempt < retryMs)) {
        void beginRefresh();
      }
      return getState();
    }
    if (inflight) {
      await inflight;
      return getState();
    }
    if (lastAttempt > 0 && stamp - lastAttempt < retryMs) return getState();
    await beginRefresh();
    return getState();
  }

  function noteFailureDsh(mapped) {
    sessionError = mapped;
  }

  function noteFailureStandalone(mapped) {
    if (mapped && mapped.code !== 'KB_FORBIDDEN') catalogError = mapped;
  }

  async function pseudoSkills() {
    if (!configured()) return [];
    try { adoptConfig(); } catch { /* */ }
    if (state !== 'user') return [];
    await ensureFresh();
    if (state !== 'user') return [];
    return packs.map((pack) => buildSkill(pack));
  }

  async function verifyAccess() {
    if (!standalone) {
      try { adoptConfig(); } catch { /* */ }
    }
    if (!configured()) return fail('KB_REMOTE_UNCONFIGURED', '还没配置远程知识源。');
    if (!record || state !== 'user') return { ok: false, error: authFailureForState(state) };
    try {
      const result = await probeRemoteTools({
        mcpUrl: `${record.baseUrl}/mcp`,
        token: record.token,
        createSession: makeMcpFromOptions,
      });
      if (!standalone && sessionError && sessionError.code === 'KB_REMOTE_UNAVAILABLE') {
        sessionError = null;
        catalogError = null;
        emit('catalog');
      }
      return { ok: true, tools: result.tools };
    } catch (probeError) {
      const mapped = mapRemoteError(probeError, { context: 'client' });
      if (shouldInvalidateAuth(mapped.code)) {
        if (standalone) {
          const reason = authInvalidationError(mapped.code, mapped.message);
          await invalidateAuth('expired', null, reason);
          return { ok: false, error: reason };
        }
        await invalidateAuth('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
        return { ok: false, error: { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED } };
      }
      if (standalone) {
        noteFailureStandalone(mapped);
      } else {
        noteFailureDsh(mapped);
        emit('catalog-failure');
      }
      return { ok: false, error: mapped };
    }
  }

  /* ------------------------------------------------------------ 登录 / 改密 / 退出 / 测连 */

  async function testConnection({ url, username = '', password = '' } = {}) {
    if (standalone) await ensureRestored();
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
    if (standalone) await ensureRestored();
    let base;
    try { base = normalizeServiceUrl(url).baseUrl; } catch (e) { return { ok: false, error: mapRemoteError(e) }; }
    const name = String(username ?? '').trim();
    const secret = typeof password === 'string' ? password : '';
    if (!name || !secret) return { ok: false, error: { code: 'KB_BAD_ARGS', message: '要填服务地址、账号和密码' } };
    if (record && state !== 'expired') {
      return { ok: false, error: { code: 'KB_REMOTE_SESSION_ACTIVE', message: KB_REMOTE_TEXT.ACTIVE_SESSION } };
    }
    if (standalone) {
      if (record || state === 'expired') {
        forget();
        await clearCredentialQuietly();
      }
      resetCatalogStandalone();
    } else if (record || state === 'expired') {
      record = null;
      user = null;
      expiresAt = 0;
      state = 'none';
      clearLocalCatalogDsh();
      gen += 1;
      await clearCredentialQuietly();
    }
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
      await credential.save(nextRecord);
    } catch {
      return {
        ok: false,
        error: {
          code: 'KB_REMOTE_CREDENTIALS_UNAVAILABLE',
          message: standalone
            ? '登录状态没能写入本机凭据库，请检查本机凭据服务后再试'
            : '登录状态没能写入本机凭据库，请检查 DSH 凭据服务后再试',
        },
      };
    }
    if (!standalone) {
      if (disposed) return { ok: false, error: { code: 'KB_REMOTE_UNAVAILABLE', message: KB_REMOTE_TEXT.UNREACHABLE } };
      clearLocalCatalogDsh();
      record = nextRecord;
      user = { username: nextRecord.username, displayName: nextRecord.displayName };
      expiresAt = nextRecord.expiresAt;
      state = nextRecord.kind === 'change' ? 'change' : 'user';
      sourceKey = connectionKey();
      sessionIdentity = `${nextRecord.baseUrl}\u0000${nextRecord.username}\u0000${nextRecord.token}`;
      gen += 1;
      sessionError = null;
      lastAttempt = 0;
      emit('session');
      if (state === 'user') await beginRefresh();
      const snap = getState();
      return {
        ok: true,
        state: snap.state,
        mustChangePassword: snap.state === 'change',
        baseUrl: nextRecord.baseUrl,
        user: { username: nextRecord.username, displayName: nextRecord.displayName },
        expiresAt: nextRecord.expiresAt,
        config: { remoteUrl: nextRecord.baseUrl, remoteAccount: nextRecord.displayName },
        error: snap.error,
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
    sessionError = null;
    if (nextRecord.kind === 'user') {
      adoptIdentityStandalone(nextRecord);
      try { await beginRefresh(); } catch { /* 目录同步失败不影响登录结果 */ }
    } else {
      resetCatalogStandalone();
    }
    return {
      ok: true,
      state,
      mustChangePassword: state === 'change',
      baseUrl: nextRecord.baseUrl,
      user: { username: nextRecord.username, displayName: nextRecord.displayName },
      expiresAt: nextRecord.expiresAt,
      error: null,
    };
  }

  async function changePassword({ currentPassword, newPassword, confirmPassword } = {}) {
    if (standalone) await ensureRestored();
    if (!record) {
      if (state === 'expired') return { ok: false, error: { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED } };
      return { ok: false, error: { code: 'KB_REMOTE_NOT_SIGNED_IN', message: KB_REMOTE_TEXT.NOT_SIGNED_IN } };
    }
    const previous = record;
    if (previous.expiresAt <= now()) {
      if (standalone) await invalidateAuth();
      else await invalidateAuth('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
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
        if (standalone) await invalidateAuth();
        else await invalidateAuth('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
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
      await credential.save(nextRecord);
    } catch {
      return {
        ok: false,
        error: { code: 'KB_REMOTE_CREDENTIALS_UNAVAILABLE', message: '新口令已生效，但登录状态没能保存；请退出后重新登录' },
      };
    }
    if (standalone) {
      remember(nextRecord, 'user');
      restored = true;
      sessionError = null;
      const identityChanged = wasChange || nextRecord.token !== previous.token;
      if (identityChanged) resetCatalogStandalone();
      adoptIdentityStandalone(nextRecord);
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
    const tokenChanged = wasChange || nextRecord.token !== previous.token;
    record = nextRecord;
    user = { username: nextRecord.username, displayName: nextRecord.displayName };
    expiresAt = nextRecord.expiresAt;
    state = 'user';
    sourceKey = connectionKey();
    sessionError = null;
    if (tokenChanged) {
      sessionIdentity = `${nextRecord.baseUrl}\u0000${nextRecord.username}\u0000${nextRecord.token}`;
      gen += 1;
    }
    emit('session');
    if (tokenChanged) {
      clearLocalCatalogDsh();
      await beginRefresh();
    }
    const snap = getState();
    return {
      ok: true,
      state: snap.state,
      user: { username: nextRecord.username, displayName: nextRecord.displayName },
      expiresAt: nextRecord.expiresAt,
      error: snap.error,
    };
  }

  async function logout({ url = undefined } = {}) {
    if (standalone) await ensureRestored();
    const previous = record;
    let reachable = false;
    let revoked = false;
    if (previous) {
      const base = previous.baseUrl || (() => {
        try {
          const fallback = standalone ? readNormalizedConfig().url : (url ?? cfg.url);
          return normalizeServiceUrl(fallback).baseUrl;
        } catch { return ''; }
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
      await credential.clear();
    } catch {
      return {
        ok: false,
        error: { code: 'KB_REMOTE_CREDENTIALS_UNAVAILABLE', message: '本机登录状态没能清除，请稍后重试' },
      };
    }
    if (standalone) {
      forget();
      restored = true;
      sessionError = null;
      resetCatalogStandalone();
    } else {
      record = null;
      user = null;
      expiresAt = 0;
      state = 'none';
      sourceKey = connectionKey();
      sessionIdentity = '';
      clearLocalCatalogDsh();
      gen += 1;
      emit('session-reset');
    }
    return { ok: true, revoked, reachable };
  }

  /* ------------------------------------------------------------ 检索 / 取正文 */

  async function callRemoteTool(name, args, runRecord) {
    const session = await makeMcp({ url: `${runRecord.baseUrl}/mcp`, token: runRecord.token, timeoutMs: catalogTimeout });
    try {
      return await session.callTool(name, args);
    } finally {
      if (standalone) {
        try { session.dispose?.(); } catch { /* */ }
      } else {
        try { await session.dispose(); } catch { /* */ }
      }
    }
  }

  function authFailureNowStandalone() {
    if (!configured()) return fail('KB_REMOTE_UNCONFIGURED', '还没配置远程知识源。');
    if (!record || state !== 'user') return { ok: false, error: authFailureForState(state) };
    return null;
  }

  async function search(query, { limit = 50 } = {}) {
    if (standalone) {
      await ensureRestored();
      const gate = authFailureNowStandalone();
      if (gate) return gate;
      await ensureFresh();
      const again = authFailureNowStandalone();
      if (again) return again;
    } else {
      try { adoptConfig(); } catch { /* */ }
      if (!configured()) return fail('KB_REMOTE_UNCONFIGURED', '还没配置远程知识源。');
      if (!record || state !== 'user') return { ok: false, error: authFailureForState(state) };
      await ensureFresh();
      if (!record || state !== 'user') return { ok: false, error: authFailureForState(state) };
    }
    const runRecord = record;
    let result;
    try {
      result = await callRemoteTool('kb_search', {
        query: standalone ? String(query ?? '') : query,
        limit: Math.min(50, Math.max(1, Number(limit) || 50)),
      }, runRecord);
    } catch (searchError) {
      const mapped = mapRemoteError(searchError, { context: 'client' });
      if (shouldInvalidateAuth(mapped.code)) {
        if (standalone) {
          const reason = authInvalidationError(mapped.code, mapped.message);
          await invalidateAuth('expired', null, reason);
          return { ok: false, error: reason };
        }
        await invalidateAuth('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
        return { ok: false, error: { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED } };
      }
      if (standalone) noteFailureStandalone(mapped);
      else { noteFailureDsh(mapped); emit('catalog-failure'); }
      return { ok: false, error: mapped };
    }
    if (!result?.ok) {
      if (standalone) return handleRemoteFailureStandalone(result, 'KB_REMOTE_UNAVAILABLE', '远程知识源没有返回检索结果。');
      const failure = toolFailure(result, 'KB_REMOTE_UNAVAILABLE', '远程知识源没有返回检索结果。');
      noteFailureDsh(failure.error);
      return failure;
    }
    let doc = null;
    if (standalone) {
      try { doc = JSON.parse(String(result.text ?? '')); } catch { doc = null; }
      if (!doc || typeof doc !== 'object') {
        return fail('KB_REMOTE_BAD_RESPONSE', '远程知识源没有返回检索结果。');
      }
    } else {
      try {
        doc = JSON.parse(String(result.text ?? ''));
      } catch {
        const mapped = mapRemoteError(kbRemoteError('KB_REMOTE_BAD_RESPONSE', '远程知识源返回的检索结果不是 JSON。'), { context: 'client' });
        noteFailureDsh(mapped);
        emit('catalog-failure');
        return { ok: false, error: mapped };
      }
    }
    const hits = (Array.isArray(doc?.hits) ? doc.hits : []).map(projectHit).filter(Boolean);
    return { ok: true, hits };
  }

  function sceneMatches(packsNow, sceneName, { stringifyScene }) {
    const needle = sceneName.toLowerCase();
    const matches = [];
    for (const item of packsNow) {
      for (const row of item.scenes ?? []) {
        const rowScene = stringifyScene ? String(row.scene).toLowerCase() : row.scene.toLowerCase();
        const rowName = stringifyScene
          ? String(row.sceneName ?? '').toLowerCase()
          : (row.sceneName && row.sceneName.toLowerCase());
        if (rowScene === needle || rowName === needle) {
          matches.push({ pack: item.name, scene: row.scene });
        }
      }
    }
    return matches;
  }

  async function getScene({ scene, pack } = {}) {
    let sceneName;
    let packName;
    if (standalone) {
      await ensureRestored();
      const unconfigured = authFailureNowStandalone();
      if (unconfigured?.error?.code === 'KB_REMOTE_UNCONFIGURED') return unconfigured;
      sceneName = String(scene ?? '').trim();
      packName = String(pack ?? '').trim().replace(/^kb-/i, '').toLowerCase();
      if (!sceneName) return fail('KB_SCENE_INVALID_ARGS', 'skill 取正文要带场景名。');
      if (unconfigured) return unconfigured;
      await ensureFresh();
      const authNow = authFailureNowStandalone();
      if (authNow) return authNow;
    } else {
      try { adoptConfig(); } catch { /* */ }
      if (!configured()) return fail('KB_REMOTE_UNCONFIGURED', '还没配置远程知识源。');
      sceneName = String(scene ?? '').trim();
      packName = String(pack ?? '').trim().replace(/^kb-/, '').toLowerCase();
      if (!sceneName) return fail('KB_SCENE_INVALID_ARGS', 'kb_scene 要带场景名。');
      if (!record || state !== 'user') return { ok: false, error: authFailureForState(state) };
      if (!packName && !packs.length) {
        await ensureFresh();
        if (!record || state !== 'user') return { ok: false, error: authFailureForState(state) };
      }
    }
    if (!packName) {
      const matches = sceneMatches(packs, sceneName, { stringifyScene: standalone });
      if (matches.length > 1) {
        return fail('KB_SCENE_AMBIGUOUS', `场景名「${sceneName}」在多个包里重名，加上 pack 再调一次。`, { candidates: matches });
      }
      if (!matches.length) {
        return fail('KB_SCENE_NOT_FOUND', `远程知识源的目录里没找到场景「${sceneName}」。`);
      }
      if (!standalone) packName = matches[0].pack;
    }
    let result;
    try {
      result = await callRemoteTool('kb_get', { scene: sceneName, pack: packName }, record);
    } catch (getError) {
      const mapped = mapRemoteError(getError, { context: 'client' });
      if (shouldInvalidateAuth(mapped.code)) {
        if (standalone) {
          const reason = authInvalidationError(mapped.code, mapped.message);
          await invalidateAuth('expired', null, reason);
          return { ok: false, error: reason };
        }
        await invalidateAuth('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
        return { ok: false, error: { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED } };
      }
      if (standalone) noteFailureStandalone(mapped);
      else { noteFailureDsh(mapped); emit('catalog-failure'); }
      return { ok: false, error: mapped };
    }
    if (!result?.ok) {
      if (standalone) return handleRemoteFailureStandalone(result, 'KB_SCENE_UNAVAILABLE', '远程知识源没有返回这个场景的正文。', { pack: packName, scene: sceneName });
      const failure = toolFailure(result, 'KB_SCENE_UNAVAILABLE', '远程知识源没有返回这个场景的正文。', { pack: packName, scene: sceneName });
      noteFailureDsh(failure.error);
      return failure;
    }
    let doc = null;
    if (standalone) {
      try { doc = JSON.parse(String(result.text ?? '')); } catch { doc = null; }
      const selected = selectedScene(doc, packName, sceneName);
      if (!selected) return fail('KB_REMOTE_BAD_RESPONSE', '远程知识源没有返回这个场景的正文。', { pack: packName, scene: sceneName });
      if (!String(selected.body ?? '').trim()) {
        return fail('KB_SCENE_EMPTY', `远程场景「${selected.scene ?? sceneName}」没有正文。`, { pack: packName, scene: sceneName });
      }
      return { ok: true, scene: selected };
    }
    let parsed;
    try {
      parsed = JSON.parse(String(result.text ?? ''));
    } catch {
      const mapped = mapRemoteError(kbRemoteError('KB_REMOTE_BAD_RESPONSE', '远程知识源返回的场景正文不是 JSON。'), { context: 'client' });
      noteFailureDsh(mapped);
      emit('catalog-failure');
      return { ok: false, error: mapped };
    }
    const selected = selectedScene(parsed, packName, sceneName);
    if (!selected.body.trim()) {
      return fail('KB_SCENE_EMPTY', `远程场景「${sceneName}」没有正文。`, { pack: packName, scene: sceneName });
    }
    return { ok: true, scene: selected };
  }

  /* ------------------------------------------------------------ 生命周期 */

  async function restore() {
    if (standalone) {
      await ensureRestored();
      if (state === 'user' && record) {
        try { await beginRefresh(); } catch { /* 启动同步失败只记录在目录错误里 */ }
      }
      return undefined;
    }
    if (disposed) return getState();
    const result = await reloadSessionDsh();
    if (state === 'user') {
      // 启动 / 会话开始必须主动同步一次（不受 5 分钟 TTL 限制）；失败沿用磁盘目录缓存。
      try { await beginRefresh(); } catch { /* 启动同步失败只记错误，不挡宿主 */ }
    }
    return result;
  }

  function dispose() {
    disposed = true;
    if (timer) {
      try { clearInterval(timer); } catch { /* */ }
      timer = null;
    }
  }

  if (standalone) {
    if (catalogTtlMs > 0) {
      timer = setInterval(() => {
        if (disposed || state !== 'user' || !record || inflight) return;
        if (now() - syncedAt < catalogTtlMs) return;
        beginRefresh().catch(() => {});
      }, Math.max(20, Math.min(catalogTtlMs, 5 * 60 * 1000)));
      timer.unref?.();
    }
  } else {
    timer = setInterval(() => {
      try {
        if (disposed) return;
        adoptConfig();
        if (state === 'user') void ensureFresh();
      } catch { /* 定时刷新出错也不能抛到宿主 */ }
    }, Math.max(50, catalogTtlMs));
    timer.unref?.();
  }

  return {
    cacheFile,
    configured,
    isRemoteOnly,
    adoptConfig,
    reloadSession: reloadSessionDsh,
    restore,
    refresh,
    ensureFresh,
    ensureRestored,
    getState,
    getConfig,
    pseudoSkills,
    verifyAccess,
    search,
    getScene,
    testConnection,
    login,
    changePassword,
    logout,
    dispose,
  };
}
