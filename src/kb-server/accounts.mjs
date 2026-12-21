/**
 * accounts.mjs —— 知识服务的管理员账号、口令与会话。
 *
 * 口径（票 01）：
 *   · 管理员账号与知识服务账号是两套命名空间；这里只放管理员账号（admins.json）。
 *   · 口令只以「按账号加盐的 scrypt 慢哈希」落盘，明文只在初始化 / 修改时存在于内存与请求里，
 *     不写日志、不进命令行参数。
 *   · 管理会话是随机不透明令牌（kbas_ 前缀），数据目录只存 sha256；默认 12 小时**绝对**有效期，
 *     不以请求顺延；同一管理员可以有多个会话。
 *   · 「必须改密」的账号登录后只发受限改密凭据（kbcp_ 前缀），它不能调管理接口；改密成功后才换发正常会话。
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';

import { KbError } from '../kb/pack.mjs';
import { listPackages, paths, readConfig, readJsonFile, writeJsonFile } from './store.mjs';

/** 知识服务协议版本（/mcp serverInfo 与管理概览共用同一份数字）。 */
export const KB_SERVICE_VERSION = '1.0.0';

export const ADMIN_SESSION_PREFIX = 'kbas_';
export const ADMIN_CHANGE_PREFIX = 'kbcp_';

const DEFAULT_SESSION_SECONDS = 12 * 60 * 60;
const CHANGE_TOKEN_SECONDS = 15 * 60;
const SESSION_PRUNE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

const SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 });
const DUMMY_SALT = Buffer.from('kb-admin-dummy-salt-000000000000', 'utf8');
const DUMMY_HASH = scryptSync('not-a-real-password', DUMMY_SALT, SCRYPT.keylen, SCRYPT);

const str = (value) => String(value ?? '').trim();

export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

/** 管理员账号：非空、不含空白；字母 / 数字 / 中文开头，可带 . _ @ -，最长 64。 */
export function normalizeAdminUsername(value) {
  const name = str(value);
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._@-]{0,63}$/u.test(name)) {
    throw new KbError('管理员账号要以字母、数字或中文开头，只能含字母、数字、中文和 . _ @ -，最长 64 个字符', 'KB_BAD_ARGS');
  }
  return name;
}

/** 同一账号的大小写视为同一个人（登录与唯一性都比对小写形式）。 */
function accountKey(name) {
  return str(name).toLowerCase();
}

/** 统一口令策略：默认至少 8 个字符、拒绝空白；部署方可通过 passwordMinLength 收紧。 */
export function checkPasswordPolicy(password, config = {}) {
  const value = typeof password === 'string' ? password : '';
  const minimum = Number.isInteger(Number(config.passwordMinLength)) && Number(config.passwordMinLength) >= 1
    ? Number(config.passwordMinLength)
    : 8;
  if (!value.trim()) throw new KbError(`口令不能是空白；请设置至少 ${minimum} 个字符的新口令`, 'KB_BAD_PASSWORD');
  if (value.length < minimum) throw new KbError(`口令至少 ${minimum} 个字符`, 'KB_BAD_PASSWORD');
  return true;
}

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, SCRYPT);
  return {
    algo: 'scrypt',
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    keylen: SCRYPT.keylen,
    salt: salt.toString('base64'),
    hash: hash.toString('base64'),
  };
}

export function passwordMatches(record, password) {
  const stored = record?.passwordHash;
  if (!stored || stored.algo !== 'scrypt' || typeof stored.salt !== 'string' || typeof stored.hash !== 'string') {
    scryptSync(password, DUMMY_SALT, SCRYPT.keylen, SCRYPT);
    return false;
  }
  const N = Number(stored.N);
  const r = Number(stored.r);
  const p = Number(stored.p);
  const keylen = Number(stored.keylen);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || !Number.isInteger(keylen)) {
    scryptSync(password, DUMMY_SALT, SCRYPT.keylen, SCRYPT);
    return false;
  }
  let expected;
  let actual;
  try {
    expected = Buffer.from(stored.hash, 'base64');
    actual = scryptSync(password, Buffer.from(stored.salt, 'base64'), keylen, { N, r, p, maxmem: SCRYPT.maxmem });
  } catch {
    return false;
  }
  return expected.length > 0 && expected.length === actual.length && timingSafeEqual(expected, actual);
}

function readAdmins(dataDir) {
  let raw = null;
  try {
    raw = readJsonFile(paths(dataDir).admins, null);
  } catch {
    throw new KbError('管理员账号文件损坏，请联系部署方管理员', 'KB_NOT_INITIALIZED');
  }
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.admins) ? raw.admins : [];
  return list.filter((item) => item && typeof item === 'object' && str(item.username));
}

function writeAdmins(dataDir, list) {
  writeJsonFile(paths(dataDir).admins, { admins: list });
}

function findAdmin(admins, username) {
  const key = accountKey(username);
  if (!key) return null;
  return admins.find((item) => accountKey(item.username) === key) ?? null;
}

/** 服务是否已初始化：配置存在且至少建过一个管理员账号。 */
export function isServiceInitialized(dataDir) {
  if (!existsSync(paths(dataDir).config)) return false;
  try {
    return readAdmins(dataDir).length > 0;
  } catch {
    return false;
  }
}

/** 已建的管理员账号名（初始化命令据此判断要不要读口令）；文件损坏时按没有账号处理。 */
export function adminUsernames(dataDir) {
  try {
    return readAdmins(dataDir).map((item) => str(item.username));
  } catch {
    return [];
  }
}

/**
 * 首次初始化：建第一个管理员（不强制改密）。已有管理员时不覆盖口令，返回已有账号。
 * @returns {{created:boolean, username:string}}
 */
export function initFirstAdmin(dataDir, { username, password, displayName = '', now = new Date() } = {}) {
  if (!existsSync(paths(dataDir).config)) {
    throw new KbError('数据目录还没初始化：先跑 kb-mcp admin init --data <目录>', 'KB_NOT_READY');
  }
  const admins = readAdmins(dataDir);
  if (admins.length) {
    return { created: false, username: str(admins[0].username) };
  }
  const name = normalizeAdminUsername(username);
  if (typeof password !== 'string' || !password) {
    throw new KbError('口令不能为空', 'KB_BAD_PASSWORD');
  }
  checkPasswordPolicy(password, readConfig(dataDir));
  const at = now.toISOString();
  admins.push({
    username: name,
    displayName: str(displayName) || name,
    passwordHash: hashPassword(password),
    mustChangePassword: false,
    disabled: false,
    createdAt: at,
    passwordChangedAt: at,
  });
  writeAdmins(dataDir, admins);
  return { created: true, username: name };
}

/** 读会话文件；损坏按「没有会话」处理（失败即关闭）。 */
function readSessions(dataDir) {
  let raw = null;
  try {
    raw = readJsonFile(paths(dataDir).adminSessions, null);
  } catch {
    return [];
  }
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.sessions) ? raw.sessions : [];
  return list.filter((item) => item && typeof item === 'object' && typeof item.tokenHash === 'string');
}

function writeSessions(dataDir, sessions, now = new Date()) {
  const cutoff = now.getTime() - SESSION_PRUNE_GRACE_MS;
  const kept = sessions.filter((item) => {
    const expires = Date.parse(item.expiresAt);
    return !Number.isFinite(expires) || expires >= cutoff;
  });
  writeJsonFile(paths(dataDir).adminSessions, { sessions: kept });
  return kept;
}

/** 会话绝对有效期：adminSessionTtlSeconds 优先（短 TTL 测试用），否则 adminSessionTtlHours（默认 12 小时）。 */
export function adminSessionTtlMs(config = {}) {
  const seconds = Number(config.adminSessionTtlSeconds);
  if (Number.isInteger(seconds) && seconds >= 1) return seconds * 1000;
  const hours = Number(config.adminSessionTtlHours);
  if (Number.isFinite(hours) && hours > 0) return Math.round(hours * 60 * 60 * 1000);
  return DEFAULT_SESSION_SECONDS * 1000;
}

function createSessionRecord(dataDir, admin, { prefix, kind, ttlMs, now }) {
  const token = `${prefix}${randomBytes(32).toString('base64url')}`;
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const sessions = readSessions(dataDir);
  sessions.push({
    id: `s_${randomBytes(8).toString('hex')}`,
    admin: str(admin.username),
    tokenHash: hashToken(token),
    kind,
    createdAt,
    expiresAt,
  });
  writeSessions(dataDir, sessions, now);
  return { token, createdAt, expiresAt };
}

function findSession(sessions, token) {
  const raw = str(token);
  if (!raw) return null;
  const hash = hashToken(raw);
  const expected = Buffer.from(hash, 'hex');
  return sessions.find((item) => {
    const actual = Buffer.from(String(item.tokenHash), 'hex');
    return actual.length === expected.length && actual.length > 0 && timingSafeEqual(expected, actual);
  }) ?? null;
}

function readConfigSafe(dataDir) {
  try {
    return readConfig(dataDir);
  } catch {
    return {};
  }
}

/**
 * 校验账号口令并签发凭据（登录）。成功登录更新 lastLoginAt；需要改密的账号只发改密凭据。
 * @returns {{ok:true, mustChangePassword:boolean, sessionToken?:string, changeToken?:string, expiresAt?:string, admin:object}}
 */
export function loginAdmin(dataDir, { username, password, now = new Date() } = {}) {
  assertInitialized(dataDir);
  const name = str(username);
  const secret = typeof password === 'string' ? password : '';
  if (!name || !secret) throw new KbError('要填管理员账号和口令', 'KB_BAD_ARGS');
  const admins = readAdmins(dataDir);
  const admin = findAdmin(admins, name);
  const matched = passwordMatches(admin, secret);
  if (!admin || !matched) throw new KbError('账号或密码不对', 'KB_BAD_CREDENTIALS');
  if (admin.disabled === true) throw new KbError('账号已停用', 'KB_ACCOUNT_DISABLED');
  admin.lastLoginAt = now.toISOString();
  writeAdmins(dataDir, admins);
  if (admin.mustChangePassword === true) {
    const change = createSessionRecord(dataDir, admin, {
      prefix: ADMIN_CHANGE_PREFIX,
      kind: 'change',
      ttlMs: CHANGE_TOKEN_SECONDS * 1000,
      now,
    });
    return {
      ok: true,
      mustChangePassword: true,
      changeToken: change.token,
      expiresAt: change.expiresAt,
      admin: publicAdmin(admin),
    };
  }
  const ttlMs = adminSessionTtlMs(readConfigSafe(dataDir));
  const session = createSessionRecord(dataDir, admin, {
    prefix: ADMIN_SESSION_PREFIX,
    kind: 'admin',
    ttlMs,
    now,
  });
  return {
    ok: true,
    mustChangePassword: false,
    sessionToken: session.token,
    expiresAt: session.expiresAt,
    admin: publicAdmin(admin),
  };
}

/** 测试连接用：只校验账号口令，不创建 / 替换会话，不更新最近登录，不写任何文件。 */
export function testAdminAccount(dataDir, { username, password } = {}) {
  assertInitialized(dataDir);
  const name = str(username);
  const secret = typeof password === 'string' ? password : '';
  const admin = findAdmin(readAdmins(dataDir), name);
  const matched = passwordMatches(admin, secret);
  if (!admin || !matched) throw new KbError('账号或密码不对', 'KB_BAD_CREDENTIALS');
  if (admin.disabled === true) throw new KbError('账号已停用', 'KB_ACCOUNT_DISABLED');
  return { ok: true, admin: publicAdmin(admin), mustChangePassword: admin.mustChangePassword === true };
}

function publicAdmin(admin) {
  return {
    username: str(admin.username),
    displayName: str(admin.displayName) || str(admin.username),
    mustChangePassword: admin.mustChangePassword === true,
    disabled: admin.disabled === true,
    createdAt: str(admin.createdAt),
    lastLoginAt: str(admin.lastLoginAt) || null,
  };
}

function assertInitialized(dataDir) {
  if (!isServiceInitialized(dataDir)) {
    throw new KbError('该服务还没初始化，请部署方在服务所在机器上初始化', 'KB_NOT_INITIALIZED');
  }
}

/** 校验一个管理会话 / 改密凭据；不改文件、不顺延有效期。 */
export function verifyAdminSession(dataDir, token, { now = new Date(), allowChange = false } = {}) {
  assertInitialized(dataDir);
  const sessions = readSessions(dataDir);
  const record = findSession(sessions, token);
  if (!record) return { ok: false, reason: 'unknown' };
  if (record.kind !== 'admin' && record.kind !== 'change') return { ok: false, reason: 'unknown' };
  const expires = Date.parse(record.expiresAt);
  if (!Number.isFinite(expires) || expires <= now.getTime()) {
    return { ok: false, reason: 'expired', admin: str(record.admin), expiresAt: str(record.expiresAt) };
  }
  const admin = findAdmin(readAdmins(dataDir), record.admin);
  if (!admin) return { ok: false, reason: 'unknown' };
  if (admin.disabled === true) return { ok: false, reason: 'disabled' };
  if (record.revokedAt) return { ok: false, reason: 'revoked', admin: str(admin.username) };
  if (record.kind === 'change' && !allowChange) return { ok: false, reason: 'change_only' };
  return {
    ok: true,
    kind: record.kind,
    admin: publicAdmin(admin),
    username: str(admin.username),
    createdAt: str(record.createdAt),
    expiresAt: str(record.expiresAt),
  };
}

/** 撤销当前会话（退出登录）；未知令牌按已撤销处理。 */
export function logoutAdminSession(dataDir, token) {
  const sessions = readSessions(dataDir);
  const record = findSession(sessions, token);
  if (!record) return { revoked: false };
  const next = sessions.filter((item) => item !== record);
  writeSessions(dataDir, next);
  return { revoked: true, username: str(record.admin) };
}

/** 用当前会话 / 改密凭据改口令：当前会话保留，同账号其他会话与改密凭据全部失效。 */
export function changeAdminPassword(dataDir, { token, currentPassword, newPassword, confirmPassword, now = new Date() } = {}) {
  assertInitialized(dataDir);
  const sessions = readSessions(dataDir);
  const record = findSession(sessions, token);
  if (!record) throw new KbError('登录已失效，请重新登录', 'KB_UNAUTHORIZED');
  const expires = Date.parse(record.expiresAt);
  if (!Number.isFinite(expires) || expires <= now.getTime()) {
    throw new KbError('登录已过期，请重新登录', 'KB_SESSION_EXPIRED');
  }
  if (record.kind !== 'admin' && record.kind !== 'change') {
    throw new KbError('登录已失效，请重新登录', 'KB_UNAUTHORIZED');
  }
  if (record.revokedAt) throw new KbError('会话已失效，请重新登录', 'KB_SESSION_REVOKED');
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || typeof confirmPassword !== 'string') {
    throw new KbError('要填当前口令、新口令和确认新口令', 'KB_BAD_ARGS');
  }
  if (newPassword !== confirmPassword) throw new KbError('两次输入的新口令不一致', 'KB_PASSWORD_MISMATCH');
  const config = readConfigSafe(dataDir);
  checkPasswordPolicy(newPassword, config);
  const admins = readAdmins(dataDir);
  const admin = findAdmin(admins, record.admin);
  if (!admin) throw new KbError('登录已失效，请重新登录', 'KB_UNAUTHORIZED');
  if (admin.disabled === true) throw new KbError('账号已停用', 'KB_ACCOUNT_DISABLED');
  if (!passwordMatches(admin, currentPassword)) {
    throw new KbError('当前密码不对', 'KB_BAD_CURRENT_PASSWORD');
  }
  admin.passwordHash = hashPassword(newPassword);
  admin.mustChangePassword = false;
  admin.passwordChangedAt = now.toISOString();
  writeAdmins(dataDir, admins);
  // 保留当前正常会话；当前是改密凭据时它会被删掉，下面换发正常会话。
  const currentIsSession = record.kind === 'admin';
  const next = sessions.filter((item) => {
    if (item === record) return currentIsSession;
    return accountKey(item.admin) !== accountKey(admin.username);
  });
  writeSessions(dataDir, next, now);
  if (currentIsSession) {
    return { ok: true, changed: true, sessionKept: true, expiresAt: str(record.expiresAt), admin: publicAdmin(admin) };
  }
  const ttlMs = adminSessionTtlMs(config);
  const fresh = createSessionRecord(dataDir, admin, {
    prefix: ADMIN_SESSION_PREFIX,
    kind: 'admin',
    ttlMs,
    now,
  });
  return {
    ok: true,
    changed: true,
    sessionKept: false,
    sessionToken: fresh.token,
    expiresAt: fresh.expiresAt,
    admin: publicAdmin(admin),
  };
}

/** 列管理员账号（供管理面）：只含公开字段，绝无口令与哈希。 */
export function listAdmins(dataDir) {
  assertInitialized(dataDir);
  return { admins: readAdmins(dataDir).map(publicAdmin) };
}

/** 新建管理员账号：必须改密，初始口令不随响应返回。 */
export function createAdminAccount(dataDir, { username, password, now = new Date() } = {}) {
  assertInitialized(dataDir);
  const name = normalizeAdminUsername(username);
  const secret = typeof password === 'string' ? password : '';
  checkPasswordPolicy(secret, readConfigSafe(dataDir));
  const admins = readAdmins(dataDir);
  if (findAdmin(admins, name)) throw new KbError('这个管理员账号已经存在', 'KB_BAD_ARGS');
  const at = now.toISOString();
  const record = {
    username: name,
    displayName: name,
    passwordHash: hashPassword(secret),
    mustChangePassword: true,
    disabled: false,
    createdAt: at,
    passwordChangedAt: at,
  };
  admins.push(record);
  writeAdmins(dataDir, admins);
  return { admin: publicAdmin(record) };
}

function requireAdmin(admins, username) {
  const admin = findAdmin(admins, username);
  if (!admin) throw new KbError('没有这个管理员账号', 'KB_NOT_FOUND');
  return admin;
}

/** 撤销某管理员全部会话与改密凭据：保留撤销记录，之后被撤销的凭据不会再复活。 */
function revokeAdminSessions(dataDir, username, now, reason) {
  const sessions = readSessions(dataDir);
  let revoked = 0;
  for (const item of sessions) {
    if (accountKey(item.admin) !== accountKey(username)) continue;
    if (item.revokedAt) continue;
    item.revokedAt = now.toISOString();
    item.revokedReason = reason;
    revoked += 1;
  }
  if (revoked) writeSessions(dataDir, sessions, now);
  return revoked;
}

/**
 * 停用 / 启用管理员账号。
 * 停用时：如果这是最后一个启用中的管理员，拒绝停用（KB_LAST_ADMIN），账号保持启用、会话不动。
 * 否则立即撤销该账号全部会话与改密凭据，旧会话不会在重新启用后复活。
 */
export function setAdminDisabled(dataDir, { username, disabled, now = new Date() } = {}) {
  assertInitialized(dataDir);
  const admins = readAdmins(dataDir);
  const admin = requireAdmin(admins, username);
  const wantDisabled = disabled === true;
  if (wantDisabled && admin.disabled !== true) {
    const enabledCount = admins.filter((item) => item.disabled !== true).length;
    if (enabledCount <= 1) {
      throw new KbError('不能停用最后一个启用中的管理员：至少保留一个可用管理员，否则将没有人能管理知识服务', 'KB_LAST_ADMIN');
    }
  }
  admin.disabled = wantDisabled;
  admin.updatedAt = now.toISOString();
  writeAdmins(dataDir, admins);
  const sessionsRevoked = wantDisabled
    ? revokeAdminSessions(dataDir, admin.username, now, 'account_disabled')
    : 0;
  return { admin: publicAdmin(admin), sessionsRevoked };
}

/** 管理员重置另一个管理员的口令：下次登录必须改密，并撤销目标全部会话与改密凭据。 */
export function resetAdminPassword(dataDir, { username, password, now = new Date() } = {}) {
  assertInitialized(dataDir);
  const admins = readAdmins(dataDir);
  const admin = requireAdmin(admins, username);
  const secret = typeof password === 'string' ? password : '';
  checkPasswordPolicy(secret, readConfigSafe(dataDir));
  admin.passwordHash = hashPassword(secret);
  admin.mustChangePassword = true;
  admin.passwordChangedAt = now.toISOString();
  admin.updatedAt = now.toISOString();
  writeAdmins(dataDir, admins);
  const sessionsRevoked = revokeAdminSessions(dataDir, admin.username, now, 'password_reset');
  return { admin: publicAdmin(admin), sessionsRevoked };
}

/** 管理概览（只读）：版本、当前可见的已发布包数、使用者数（全部已建账号，含停用）、默认租户。 */
export function serviceOverview(dataDir) {
  assertInitialized(dataDir);
  const packages = listPackages(dataDir).filter((item) => item.withdrawn !== true);
  let users = 0;
  try {
    const raw = readJsonFile(paths(dataDir).users, null);
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.users) ? raw.users : [];
    users = list.filter((item) => item && typeof item === 'object' && str(item.username)).length;
  } catch {
    users = 0;
  }
  return {
    ok: true,
    version: KB_SERVICE_VERSION,
    tenant: 'default',
    publishedPacks: packages.length,
    users,
    defaultTenant: 'default',
  };
}
