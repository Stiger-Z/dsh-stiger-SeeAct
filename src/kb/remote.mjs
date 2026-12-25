/**
 * 远程知识源客户端（票 09 起改为账号会话模型）。
 *
 * 登录态只存在宿主的凭据库里（key `seeact-kb/remote`，grant 记录）；配置只有服务地址、账号显示名与仅远程开关。
 * 目录只保存元数据，场景正文永远按需经 MCP `kb_get` 取；令牌不进配置、日志、页面、缓存或工具结果。
 * 与宿主无关的地址补全、错误映射、会话状态、目录同步与缓存规则在 `remote-core.mjs`（票 10/11 复用）。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSession } from '../mcp/host.mjs';
import { KB_INDEX_CHARS, KB_INDEX_SCENES, KB_SKILL_PREFIX, clipLine } from '../skills.mjs';
import {
  KB_REMOTE_TEXT,
  catalogCacheDoc,
  createAuthClient,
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

export { mapRemoteError } from './remote-core.mjs';

const CACHE_DIR_NAME = 'kb-remote';
const CACHE_FILE_NAME = 'catalog.json';
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10_000;
const RETRY_FLOOR_MS = 30_000;

function envAtLeast20(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 20 ? raw : fallback;
}

function uniqueStrings(values, limit) {
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    const text = String(value ?? '').trim();
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function remoteKbSkill(pack, root) {
  const name = `${KB_SKILL_PREFIX}${pack.name}`;
  const scenes = pack.scenes ?? [];
  const shown = scenes.slice(0, KB_INDEX_SCENES);
  const triggers = uniqueStrings(scenes.flatMap((scene) => scene.triggers ?? []), 8);
  const lines = [
    `# ${name} · ${pack.title || pack.name}${pack.version ? `（v${pack.version}）` : ''}`,
    '',
    '来源：远程知识源；场景正文按需从远程知识源取，本机没有。',
    `共 ${scenes.length} 条场景。`,
    ...(triggers.length ? [`触发词：${triggers.join(' / ')}`] : []),
    `完整目录用 kb_catalog({pack:"${pack.name}"})；单条正文用 kb_scene({scene:"场景名", pack:"${pack.name}"})。`,
    '',
    '## 场景索引',
    '',
    ...shown.map((scene) => `- ${scene.scene}：${clipLine(scene.description, 40)}`
      + `${scene.triggers?.length ? `（触发词：${scene.triggers.slice(0, 5).join('、')}）` : ''}`),
  ];
  if (scenes.length > shown.length) {
    lines.push(`- ……还有 ${scenes.length - shown.length} 条；索引已截断，完整目录用 kb_catalog({pack:"${pack.name}"})。`);
  }
  let body = lines.join('\n');
  if (body.length > KB_INDEX_CHARS) {
    const note = `\n……（索引已截断；完整目录用 kb_catalog({pack:"${pack.name}"})，取正文用 kb_scene({scene:"场景名", pack:"${pack.name}"})）`;
    body = `${body.slice(0, Math.max(0, KB_INDEX_CHARS - note.length))}${note}`;
  }
  return {
    name,
    description: `${pack.title || pack.name}：${scenes.length} 条远程场景（正文按需从远程知识源取）`,
    body,
    root,
    source: 'bundled',
  };
}

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
}

function authFailureForState(state) {
  if (state === 'expired') return { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
  if (state === 'change') return { code: 'KB_CHANGE_ONLY', message: KB_REMOTE_TEXT.CHANGE_PASSWORD_REQUIRED };
  if (state === 'user') return null;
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
 * @param {() => {url?: string, account?: string, remoteOnly?: boolean}} options.readConfig
 * @param {{load(): Promise<undefined|null|object>, save(record: object): Promise<void>, clear(): Promise<void>}} options.sessionStore
 * @param {string} options.stateDir
 * @param {(line: string) => void} [options.log]
 * @param {(reason?: string) => void} [options.onChange]
 * @param {ReturnType<typeof createAuthClient>} [options.authClient]
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs]
 * @param {number} [options.timeoutMs]
 * @param {(options: {url: string, token: string, timeoutMs?: number}) => Promise<object>} [options.createSession]
 */
export function createKbRemoteSource({
  readConfig,
  sessionStore,
  stateDir,
  log = () => {},
  onChange = () => {},
  authClient = undefined,
  now = () => Date.now(),
  ttlMs = envAtLeast20('SEEACT_KB_REMOTE_TTL_MS', DEFAULT_TTL_MS),
  timeoutMs = envAtLeast20('SEEACT_KB_REMOTE_TIMEOUT_MS', DEFAULT_TIMEOUT_MS),
  createSession: createMcpSession = (opts) => createSession({
    name: 'kb-remote',
    transport: 'http',
    url: opts.url,
    headers: { authorization: `Bearer ${opts.token}` },
    timeoutMs: opts.timeoutMs ?? timeoutMs,
  }, { log: () => {} }),
} = {}) {
  const auth = authClient ?? createAuthClient({ timeoutMs });
  const cacheDir = join(stateDir, CACHE_DIR_NAME);
  const cacheFile = join(cacheDir, CACHE_FILE_NAME);
  const safeLog = (line) => { try { log(line); } catch { /* 日志失败不影响主流程 */ } };

  let disposed = false;
  let cfg = { url: '', account: '', remoteOnly: false };
  let adopted = false;
  let sourceKey = null;
  let packs = [];
  let syncedAt = 0;
  let error = null;
  let lastAttempt = 0;
  let record = null;
  let state = 'none';
  let user = null;
  let expiresAt = 0;
  let gen = 0;
  let inflight = null;
  let inflightKey = '';
  let sessionIdentity = '';

  const effectiveUrl = () => {
    if (record?.baseUrl) return record.baseUrl;
    try { return normalizeServiceUrl(cfg.url).baseUrl; } catch { return String(cfg.url ?? '').trim(); }
  };
  const configured = () => Boolean(effectiveUrl());
  const connectionKey = () => `${effectiveUrl()}\u0000${record?.username ?? ''}`;

  function snapshot() {
    return {
      configured: configured(),
      url: effectiveUrl(),
      account: record?.displayName || user?.displayName || cfg.account || '',
      // 「仅远程」只在确实配置了远程源时生效；没有地址时按本地行为运行（spec 票 11）。
      remoteOnly: cfg.remoteOnly === true && configured(),
      state,
      user: user ? { username: user.username, displayName: user.displayName } : null,
      expiresAt,
      packs,
      syncedAt,
      error,
      gen,
    };
  }

  function notify(reason) {
    try { onChange(reason); } catch (e) { safeLog(`[seeact-kb] 通知失败：${e?.message ?? e}`); }
  }

  function clearCacheFile() {
    try { rmSync(cacheDir, { recursive: true, force: true }); } catch { /* 清缓存失败不影响内存状态 */ }
  }

  function loadCache(baseUrl) {
    packs = [];
    syncedAt = 0;
    try {
      const raw = readFileSync(cacheFile, 'utf8');
      const parsed = parseCatalogCache(raw, baseUrl);
      if (parsed) {
        packs = parsed.packs;
        syncedAt = parsed.syncedAt;
      }
    } catch { /* 没有缓存或读不出来当空 */ }
  }

  function writeCache(baseUrl, nextPacks, stamp) {
    try {
      mkdirSync(cacheDir, { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(catalogCacheDoc({ source: baseUrl, syncedAt: stamp, packs: nextPacks })), 'utf8');
      renameSync(tmp, cacheFile);
    } catch (writeError) {
      safeLog(`[seeact-kb] 远程目录缓存写盘失败：${writeError?.message ?? writeError}`);
    }
  }

  function clearLocalCatalog() {
    packs = [];
    syncedAt = 0;
    lastAttempt = 0;
    error = null;
    clearCacheFile();
  }

  /** 当前地址变化（外部改配置）时连接键变化，需要清目录并递增代次。 */
  function adoptConfig() {
    const nextRaw = readConfig?.() ?? {};
    const nextUrl = String(nextRaw.url ?? '').trim();
    const nextAccount = String(nextRaw.account ?? '').trim();
    const nextOnly = nextRaw.remoteOnly === true;
    const changed = nextUrl !== cfg.url || nextAccount !== cfg.account || nextOnly !== cfg.remoteOnly;
    const wasAdopted = adopted;
    adopted = true;
    const prevKey = sourceKey;
    cfg = { url: nextUrl, account: nextAccount, remoteOnly: nextOnly };

    // 外部把服务地址改成另一个来源：旧来源的会话与目录不能继续用。
    let configBase = '';
    if (nextUrl) {
      try { configBase = normalizeServiceUrl(nextUrl).baseUrl; } catch { configBase = ''; }
    }
    if (record && configBase && configBase !== record.baseUrl) {
      record = null;
      user = null;
      expiresAt = 0;
      state = 'none';
      sessionIdentity = '';
      clearLocalCatalog();
      gen += 1;
      try { void Promise.resolve(sessionStore?.clear?.()).catch(() => {}); } catch { /* 凭据清除失败下一次读取再收紧 */ }
    }

    sourceKey = connectionKey();
    const connectionChanged = wasAdopted && prevKey !== null && prevKey !== sourceKey;
    if (connectionChanged) {
      clearLocalCatalog();
      gen += 1;
    }
    if (changed || connectionChanged) notify('config');
    return { changed: changed || !wasAdopted, configured: configured(), connectionChanged: connectionChanged || !wasAdopted && Boolean(configured()) };
  }

  async function clearCredential() {
    try { await sessionStore?.clear?.(); } catch (e) { safeLog(`[seeact-kb] 清除远程会话凭据失败：${e?.message ?? e}`); }
  }

  /** 会话失效（过期 / 被撤销 / 停用）：清记录、目录、缓存、伪技能与正文代次。 */
  async function invalidateSession(nextState = 'expired', nextError = null) {
    record = null;
    user = null;
    expiresAt = 0;
    state = nextState;
    sourceKey = connectionKey();
    clearLocalCatalog();
    error = nextError;
    gen += 1;
    sessionIdentity = '';
    await clearCredential();
    notify('session-reset');
  }

  async function reloadSession() {
    if (disposed) return snapshot();
    if (!sessionStore || typeof sessionStore.load !== 'function') return snapshot();
    let loaded;
    try { loaded = await sessionStore.load(); } catch { loaded = undefined; }
    if (loaded === undefined) return snapshot(); // 凭据服务还没就绪：保持现状，等注入回调再恢复
    if (loaded === null || loaded === undefined) {
      if (record || state !== 'none' || packs.length || syncedAt) {
        record = null;
        user = null;
        expiresAt = 0;
        state = 'none';
        clearLocalCatalog();
        gen += 1;
        sessionIdentity = '';
        notify('session-reset');
      }
      return snapshot();
    }
    const normalized = normalizeSessionRecord(loaded);
    if (!normalized) {
      await invalidateSession('none', null);
      return snapshot();
    }
    let configBase = '';
    if (cfg.url) {
      try { configBase = normalizeServiceUrl(cfg.url).baseUrl; } catch { configBase = ''; }
    }
    if (configBase && configBase !== normalized.baseUrl) {
      await invalidateSession('none', null);
      return snapshot();
    }
    const stateNow = sessionState(normalized, now());
    if (stateNow === 'expired') {
      record = null;
      user = null;
      expiresAt = 0;
      state = 'expired';
      clearLocalCatalog();
      error = { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED };
      gen += 1;
      sessionIdentity = '';
      await clearCredential();
      notify('session-reset');
      return snapshot();
    }
    const identity = `${normalized.baseUrl}\u0000${normalized.username}\u0000${normalized.token}`;
    const identityChanged = identity !== sessionIdentity;
    if (identityChanged) {
      // 启动/从凭据库恢复时只重读磁盘目录缓存，不能删缓存；已有一个身份再换成别的才按换账号清掉。
      if (sessionIdentity) clearLocalCatalog();
      else {
        packs = [];
        syncedAt = 0;
        lastAttempt = 0;
        error = null;
      }
      loadCache(normalized.baseUrl);
      gen += 1;
      sessionIdentity = identity;
    }
    record = normalized;
    user = { username: normalized.username, displayName: normalized.displayName };
    sourceKey = connectionKey();
    expiresAt = normalized.expiresAt;
    state = stateNow === 'change' ? 'change' : 'user';
    if (state === 'user') {
      error = null;
      lastAttempt = 0;
    }
    notify('session');
    return snapshot();
  }

  async function restore() {
    if (disposed) return snapshot();
    const result = await reloadSession();
    if (state === 'user') {
      // 启动 / 会话开始必须主动同步一次（不受 5 分钟 TTL 限制）；失败沿用磁盘目录缓存。
      try { await beginRefresh(); } catch { /* 启动同步失败只记错误，不挡宿主 */ }
    }
    return result;
  }

  function makeMcp(mcpUrl, token) {
    return createMcpSession({ url: mcpUrl, token, timeoutMs });
  }

  /** remote-core 的会话工厂收一个 {url, token} 对象；这里转给按位置传参的 makeMcp。 */
  function makeMcpFromOptions(options) {
    return makeMcp(options.url, options.token);
  }

  function beginRefresh() {
    if (disposed) return Promise.resolve(snapshot());
    if (!record || state !== 'user') return Promise.resolve(snapshot());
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
        });
        if (disposed || !record || record.baseUrl !== runBase || record.token !== runToken || state !== 'user') return;
        const stamp = now();
        packs = nextPacks;
        syncedAt = stamp;
        error = null;
        writeCache(runBase, packs, stamp);
        notify('catalog');
      } catch (syncError) {
        if (disposed || !record || record.baseUrl !== runBase || record.token !== runToken || state !== 'user') return;
        const mapped = mapRemoteError(syncError, { context: 'client' });
        if (isAuthInvalidationCode(mapped.code)) {
          await invalidateSession('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
          return;
        }
        error = mapped;
        notify('catalog-failure');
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
    await beginRefresh();
    return snapshot();
  }

  function noteFailure(mapped) {
    error = mapped;
  }

  async function ensureFresh() {
    if (disposed) return snapshot();
    if (state !== 'user' || !record) return snapshot();
    const stamp = now();
    const hasCatalog = packs.length > 0 || syncedAt > 0;
    const retryMs = Math.min(ttlMs, RETRY_FLOOR_MS);
    if (hasCatalog) {
      if (stamp - syncedAt >= ttlMs && !(lastAttempt > 0 && stamp - lastAttempt < retryMs)) {
        void beginRefresh();
      }
      return snapshot();
    }
    if (inflight) {
      await inflight;
      return snapshot();
    }
    if (lastAttempt > 0 && stamp - lastAttempt < retryMs) return snapshot();
    await beginRefresh();
    return snapshot();
  }

  async function pseudoSkills() {
    if (!configured()) return [];
    try { adoptConfig(); } catch { /* */ }
    if (state !== 'user') return [];
    await ensureFresh();
    if (state !== 'user') return [];
    return packs.map((pack) => remoteKbSkill(pack, cacheDir));
  }

  async function testConnection({ url, username = '', password = '' } = {}) {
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
    let base;
    try { base = normalizeServiceUrl(url).baseUrl; } catch (e) { return { ok: false, error: mapRemoteError(e) }; }
    const name = String(username ?? '').trim();
    const secret = typeof password === 'string' ? password : '';
    if (!name || !secret) return { ok: false, error: { code: 'KB_BAD_ARGS', message: '要填服务地址、账号和密码' } };
    if (record && state !== 'expired') {
      return { ok: false, error: { code: 'KB_REMOTE_SESSION_ACTIVE', message: KB_REMOTE_TEXT.ACTIVE_SESSION } };
    }
    if (record || state === 'expired') {
      record = null;
      user = null;
      expiresAt = 0;
      state = 'none';
      clearLocalCatalog();
      gen += 1;
      await clearCredential();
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
      if (typeof sessionStore?.save !== 'function') throw new Error('no session store');
      await sessionStore.save(nextRecord);
    } catch {
      return {
        ok: false,
        error: { code: 'KB_REMOTE_CREDENTIALS_UNAVAILABLE', message: '登录状态没能写入本机凭据库，请检查 DSH 凭据服务后再试' },
      };
    }
    if (disposed) return { ok: false, error: { code: 'KB_REMOTE_UNAVAILABLE', message: KB_REMOTE_TEXT.UNREACHABLE } };
    clearLocalCatalog();
    record = nextRecord;
    user = { username: nextRecord.username, displayName: nextRecord.displayName };
    expiresAt = nextRecord.expiresAt;
    state = nextRecord.kind === 'change' ? 'change' : 'user';
    sourceKey = connectionKey();
    sessionIdentity = `${nextRecord.baseUrl}\u0000${nextRecord.username}\u0000${nextRecord.token}`;
    gen += 1;
    error = null;
    lastAttempt = 0;
    notify('session');
    if (state === 'user') await beginRefresh();
    const snap = snapshot();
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

  async function changePassword({ currentPassword, newPassword, confirmPassword } = {}) {
    if (!record) {
      if (state === 'expired') return { ok: false, error: { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED } };
      return { ok: false, error: { code: 'KB_REMOTE_NOT_SIGNED_IN', message: KB_REMOTE_TEXT.NOT_SIGNED_IN } };
    }
    const previous = record;
    if (previous.expiresAt <= now()) {
      await invalidateSession('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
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
        await invalidateSession('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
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
      if (typeof sessionStore?.save !== 'function') throw new Error('no session store');
      await sessionStore.save(nextRecord);
    } catch {
      return {
        ok: false,
        error: { code: 'KB_REMOTE_CREDENTIALS_UNAVAILABLE', message: '新口令已生效，但登录状态没能保存；请退出后重新登录' },
      };
    }
    const tokenChanged = wasChange || nextRecord.token !== previous.token;
    record = nextRecord;
    user = { username: nextRecord.username, displayName: nextRecord.displayName };
    expiresAt = nextRecord.expiresAt;
    state = 'user';
    sourceKey = connectionKey();
    error = null;
    if (tokenChanged) {
      sessionIdentity = `${nextRecord.baseUrl}\u0000${nextRecord.username}\u0000${nextRecord.token}`;
      gen += 1;
    }
    notify('session');
    if (tokenChanged) {
      clearLocalCatalog();
      await beginRefresh();
    }
    const snap = snapshot();
    return {
      ok: true,
      state: snap.state,
      user: { username: nextRecord.username, displayName: nextRecord.displayName },
      expiresAt: nextRecord.expiresAt,
      error: snap.error,
    };
  }

  async function logout({ url = undefined } = {}) {
    const previous = record;
    let reachable = false;
    let revoked = false;
    if (previous) {
      const base = previous.baseUrl || (() => { try { return normalizeServiceUrl(url ?? cfg.url).baseUrl; } catch { return ''; } })();
      if (base) {
        try {
          const doc = await auth.logout(base, previous.token);
          reachable = true;
          revoked = doc?.revoked === true;
        } catch { reachable = false; }
      }
    }
    if (sessionStore && typeof sessionStore.clear === 'function') {
      try { await sessionStore.clear(); } catch {
        return { ok: false, error: { code: 'KB_REMOTE_CREDENTIALS_UNAVAILABLE', message: '本机登录状态没能清除，请稍后重试' } };
      }
    }
    record = null;
    user = null;
    expiresAt = 0;
    state = 'none';
    sourceKey = connectionKey();
    sessionIdentity = '';
    clearLocalCatalog();
    gen += 1;
    notify('session-reset');
    return { ok: true, revoked, reachable };
  }

  async function verifyAccess() {
    try { adoptConfig(); } catch { /* */ }
    if (!configured()) return fail('KB_REMOTE_UNCONFIGURED', '还没配置远程知识源。');
    if (!record || state !== 'user') {
      const authError = authFailureForState(state);
      return { ok: false, error: authError };
    }
    try {
      const result = await probeRemoteTools({
        mcpUrl: `${record.baseUrl}/mcp`,
        token: record.token,
        createSession: makeMcpFromOptions,
      });
      if (error && error.code === 'KB_REMOTE_UNAVAILABLE') {
        error = null;
        notify('catalog');
      }
      return { ok: true, tools: result.tools };
    } catch (probeError) {
      const mapped = mapRemoteError(probeError, { context: 'client' });
      if (isAuthInvalidationCode(mapped.code)) {
        await invalidateSession('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
        return { ok: false, error: { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED } };
      }
      noteFailure(mapped);
      notify('catalog-failure');
      return { ok: false, error: mapped };
    }
  }

  async function search(query, limit = 50) {
    try { adoptConfig(); } catch { /* */ }
    if (!configured()) return fail('KB_REMOTE_UNCONFIGURED', '还没配置远程知识源。');
    if (!record || state !== 'user') return { ok: false, error: authFailureForState(state) };
    await ensureFresh();
    if (!record || state !== 'user') return { ok: false, error: authFailureForState(state) };
    const runRecord = record;
    try {
      const session = await makeMcp(`${runRecord.baseUrl}/mcp`, runRecord.token);
      try {
        const result = await session.callTool('kb_search', {
          query,
          limit: Math.min(50, Math.max(1, Number(limit) || 50)),
        });
        if (!result?.ok) {
          const failure = toolFailure(result, 'KB_REMOTE_UNAVAILABLE', '远程知识源没有返回检索结果。');
          noteFailure(failure.error);
          return failure;
        }
        let doc;
        try { doc = JSON.parse(String(result.text ?? '')); } catch { throw kbRemoteError('KB_REMOTE_BAD_RESPONSE', '远程知识源返回的检索结果不是 JSON。'); }
        const hits = (Array.isArray(doc?.hits) ? doc.hits : []).map(projectHit).filter(Boolean);
        return { ok: true, hits };
      } finally {
        try { await session.dispose(); } catch { /* */ }
      }
    } catch (searchError) {
      const mapped = mapRemoteError(searchError, { context: 'client' });
      if (isAuthInvalidationCode(mapped.code)) {
        await invalidateSession('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
        return { ok: false, error: { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED } };
      }
      noteFailure(mapped);
      notify('catalog-failure');
      return { ok: false, error: mapped };
    }
  }

  async function getScene({ scene, pack } = {}) {
    try { adoptConfig(); } catch { /* */ }
    if (!configured()) return fail('KB_REMOTE_UNCONFIGURED', '还没配置远程知识源。');
    const sceneName = String(scene ?? '').trim();
    let packName = String(pack ?? '').trim().replace(/^kb-/, '').toLowerCase();
    if (!sceneName) return fail('KB_SCENE_INVALID_ARGS', 'kb_scene 要带场景名。');
    if (!record || state !== 'user') return { ok: false, error: authFailureForState(state) };
    if (!packName && !packs.length) {
      await ensureFresh();
      if (!record || state !== 'user') return { ok: false, error: authFailureForState(state) };
    }
    if (!packName) {
      const needle = sceneName.toLowerCase();
      const matches = [];
      for (const item of packs) {
        for (const row of item.scenes ?? []) {
          if (row.scene.toLowerCase() === needle || (row.sceneName && row.sceneName.toLowerCase() === needle)) {
            matches.push({ pack: item.name, scene: row.scene });
          }
        }
      }
      if (matches.length > 1) {
        return fail('KB_SCENE_AMBIGUOUS', `场景名「${sceneName}」在多个包里重名，加上 pack 再调一次。`, { candidates: matches });
      }
      if (!matches.length) {
        return fail('KB_SCENE_NOT_FOUND', `远程知识源的目录里没找到场景「${sceneName}」。`);
      }
      packName = matches[0].pack;
    }
    const runRecord = record;
    try {
      const session = await makeMcp(`${runRecord.baseUrl}/mcp`, runRecord.token);
      try {
        const result = await session.callTool('kb_get', { scene: sceneName, pack: packName });
        if (!result?.ok) {
          const failure = toolFailure(result, 'KB_SCENE_UNAVAILABLE', '远程知识源没有返回这个场景的正文。', { pack: packName, scene: sceneName });
          noteFailure(failure.error);
          return failure;
        }
        let doc;
        try { doc = JSON.parse(String(result.text ?? '')); } catch { throw kbRemoteError('KB_REMOTE_BAD_RESPONSE', '远程知识源返回的场景正文不是 JSON。'); }
        const selected = selectedScene(doc, packName, sceneName);
        if (!selected.body.trim()) {
          return fail('KB_SCENE_EMPTY', `远程场景「${sceneName}」没有正文。`, { pack: packName, scene: sceneName });
        }
        return { ok: true, scene: selected };
      } finally {
        try { await session.dispose(); } catch { /* */ }
      }
    } catch (getError) {
      const mapped = mapRemoteError(getError, { context: 'client' });
      if (isAuthInvalidationCode(mapped.code)) {
        await invalidateSession('expired', { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED });
        return { ok: false, error: { code: 'KB_SESSION_EXPIRED', message: KB_REMOTE_TEXT.SESSION_EXPIRED } };
      }
      noteFailure(mapped);
      notify('catalog-failure');
      return { ok: false, error: mapped };
    }
  }

  const timer = setInterval(() => {
    try {
      if (disposed) return;
      adoptConfig();
      if (state === 'user') void ensureFresh();
    } catch { /* 定时刷新出错也不能抛到宿主 */ }
  }, Math.max(50, ttlMs));
  timer.unref?.();

  return {
    cacheDir,
    cacheFile,
    configured,
    isRemoteOnly() {
      try { adoptConfig(); } catch { /* 读不到配置时沿用上一次已知模式 */ }
      return cfg.remoteOnly === true && configured();
    },
    adoptConfig,
    reloadSession,
    restore,
    refresh,
    ensureFresh,
    snapshot,
    pseudoSkills,
    verifyAccess,
    search,
    getScene,
    testConnection,
    login,
    changePassword,
    logout,
    dispose() {
      disposed = true;
      clearInterval(timer);
    },
  };
}

export const KB_REMOTE_DEFAULT_TTL_MS = DEFAULT_TTL_MS;
