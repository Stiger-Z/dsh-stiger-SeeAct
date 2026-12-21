/**
 * user-accounts.mjs —— 知识服务「使用者账号」、口令与账号会话。
 *
 * 口径（票 02）：
 *   · 使用者账号与管理员账号是两个独立命名空间：users.json 与 admins.json 分开，允许同名，
 *     登录入口和会话前缀也不同，互不收对方的凭据。
 *   · 口令只存加盐 scrypt 慢哈希；响应与列表永不返回口令或哈希。
 *   · 会话是随机不透明凭据（kbus_ 正常会话 / kbuc_ 受限改密凭据），数据目录只存 sha256；
 *     默认绝对有效期 30 天，不随请求顺延；同一账号可有多个会话。
 *   · 新建 / 重置后的账号必须先改密：登录只发受限改密凭据，它不能取用或管理。
 *   · 停用、重置都会撤销该账号全部交互式会话；重置**不**动租户文件里的程序化访问令牌。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';

import { KbError } from '../kb/pack.mjs';
import { accessOfRecord, readTenant } from './auth.mjs';
import {
  checkPasswordPolicy,
  hashPassword,
  hashToken,
  isServiceInitialized,
  passwordMatches,
} from './accounts.mjs';
import { paths, readConfig, readJsonFile, writeJsonFile } from './store.mjs';

export const USER_SESSION_PREFIX = 'kbus_';
export const USER_CHANGE_PREFIX = 'kbuc_';

const DEFAULT_SESSION_SECONDS = 30 * 24 * 60 * 60;
const CHANGE_TOKEN_SECONDS = 15 * 60;
const SESSION_PRUNE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_TENANT = 'default';

const str = (value) => String(value ?? '').trim();
const accountKey = (name) => str(name).toLowerCase();

/** 使用者账号：非空、不含空白；字母 / 数字 / 中文开头，可带 . _ @ -，最长 64。 */
export function normalizeUserUsername(value) {
  const name = str(value);
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._@-]{0,63}$/u.test(name)) {
    throw new KbError(
      '使用者账号要以字母、数字或中文开头，只能含字母、数字、中文和 . _ @ -，最长 64 个字符',
      'KB_BAD_ARGS',
    );
  }
  return name;
}

/**
 * 新建使用者时的统一校验（票 04）：逐条新建与 CSV 批量导入共用同一套规则。
 * 顺序：账号格式 → 显示名 → 口令策略 → 账号是否已存在（由 existingKeys 提供，可省）。
 * 口令原样返回，不 trim、不做任何改写。
 */
export function validateNewUserDraft({
  username, displayName, password, config = {}, existingKeys,
} = {}) {
  const name = normalizeUserUsername(username);
  const shown = str(displayName);
  if (!shown) throw new KbError('要填显示名', 'KB_BAD_ARGS');
  const secret = typeof password === 'string' ? password : '';
  checkPasswordPolicy(secret, config);
  if (existingKeys) {
    const keys = new Set(Array.from(existingKeys, accountKey));
    if (keys.has(accountKey(name))) throw new KbError('这个账号已经存在', 'KB_BAD_ARGS');
  }
  return { username: name, displayName: shown, password: secret };
}

function assertInitialized(dataDir) {
  if (!isServiceInitialized(dataDir)) {
    throw new KbError('该服务还没初始化，请部署方在服务所在机器上初始化', 'KB_NOT_INITIALIZED');
  }
}

function readUsers(dataDir) {
  let raw = null;
  try {
    raw = readJsonFile(paths(dataDir).users, null);
  } catch {
    throw new KbError('使用者账号文件损坏，请联系部署方管理员', 'KB_NOT_READY');
  }
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.users) ? raw.users : [];
  return list.filter((item) => item && typeof item === 'object' && str(item.username));
}

function writeUsers(dataDir, list) {
  writeJsonFile(paths(dataDir).users, { users: list });
}

function findUser(users, username) {
  const key = accountKey(username);
  if (!key) return null;
  return users.find((item) => accountKey(item.username) === key) ?? null;
}

/** 读会话文件；损坏按「没有会话」处理（失败即关闭）。 */
function readSessions(dataDir) {
  let raw = null;
  try {
    raw = readJsonFile(paths(dataDir).userSessions, null);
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
  writeJsonFile(paths(dataDir).userSessions, { sessions: kept });
  return kept;
}

function readConfigSafe(dataDir) {
  try {
    return readConfig(dataDir);
  } catch {
    return {};
  }
}

/** 使用者会话绝对有效期：userSessionTtlSeconds 优先（短 TTL 测试用），否则 userSessionTtlDays（默认 30 天）。 */
export function userSessionTtlMs(config = {}) {
  const seconds = Number(config.userSessionTtlSeconds);
  if (Number.isInteger(seconds) && seconds >= 1) return seconds * 1000;
  const days = Number(config.userSessionTtlDays);
  if (Number.isFinite(days) && days > 0) return Math.round(days * 24 * 60 * 60 * 1000);
  return DEFAULT_SESSION_SECONDS * 1000;
}

function createSessionRecord(dataDir, user, { prefix, kind, ttlMs, now }) {
  const token = `${prefix}${randomBytes(32).toString('base64url')}`;
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const sessions = readSessions(dataDir);
  const record = {
    id: `us_${randomBytes(8).toString('hex')}`,
    user: str(user.username),
    tokenHash: hashToken(token),
    kind,
    createdAt,
    expiresAt,
  };
  sessions.push(record);
  writeSessions(dataDir, sessions, now);
  return { token, createdAt, expiresAt, id: record.id };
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

/**
 * 给账号名下的会话写撤销标记（保留记录，便于区分「已撤销」与「从未存在」）。
 * 会话记录到期后仍按 writeSessions 的宽限期清理。
 */
function revokeSessionsIn(sessions, username, now, reason, exceptId = '') {
  const key = accountKey(username);
  const at = now.toISOString();
  let revoked = 0;
  for (const item of sessions) {
    if (exceptId && str(item.id) === exceptId) continue;
    if (accountKey(item.user) !== key || item.revokedAt) continue;
    item.revokedAt = at;
    item.revokedReason = reason;
    revoked += 1;
  }
  return revoked;
}

function revokeSessionsOf(dataDir, username, now = new Date(), reason = 'revoked') {
  const sessions = readSessions(dataDir);
  const revoked = revokeSessionsIn(sessions, username, now, reason);
  if (revoked > 0) writeSessions(dataDir, sessions, now);
  return revoked;
}

export function publicUser(user) {
  return {
    username: str(user.username),
    displayName: str(user.displayName) || str(user.username),
    disabled: user.disabled === true,
    mustChangePassword: user.mustChangePassword === true,
    createdAt: str(user.createdAt),
    lastLoginAt: str(user.lastLoginAt) || null,
  };
}

/** 租户文件里的角色与直接授权摘要（只读；缺租户文件按无授权处理）。 */
function accessOf(dataDir, username) {
  let record = null;
  try {
    record = readTenant(dataDir, DEFAULT_TENANT);
  } catch {
    record = null;
  }
  const access = accessOfRecord(record, username);
  return {
    roles: [...new Set(access.roles)].sort(),
    grants: [...new Set(access.grants)].sort(),
    grantedPacks: [...new Set(access.grantedPacks)].sort(),
  };
}

/** 列使用者账号（供管理面）：只含公开字段与角色 / 授权摘要，绝无口令与哈希。 */
export function listUsers(dataDir) {
  assertInitialized(dataDir);
  const users = readUsers(dataDir).map((user) => ({
    ...publicUser(user),
    ...accessOf(dataDir, user.username),
  }));
  return { tenant: DEFAULT_TENANT, users };
}

/**
 * 只读一个账号的停用状态（供绑定令牌的停用检查）：
 * 不逐用户计算租户授权摘要；没有同名账号返回 null，由调用方按旧口径处理。
 */
export function userAccountStatus(dataDir, username) {
  assertInitialized(dataDir);
  const user = findUser(readUsers(dataDir), username);
  if (!user) return null;
  return { username: str(user.username), disabled: user.disabled === true };
}

/** 新建使用者账号：必须先改密，初始口令不随响应返回。 */
export function createUserAccount(dataDir, { username, displayName, password, now = new Date() } = {}) {
  assertInitialized(dataDir);
  const config = readConfigSafe(dataDir);
  const draft = validateNewUserDraft({ username, displayName, password, config });
  const users = readUsers(dataDir);
  if (findUser(users, draft.username)) throw new KbError('这个账号已经存在', 'KB_BAD_ARGS');
  const at = now.toISOString();
  const record = buildUserRecord(draft, at);
  users.push(record);
  writeUsers(dataDir, users);
  return { user: publicUser(record) };
}

/** 已有使用者账号名（原样），供 CSV 批量导入做重复检查（只看使用者命名空间）。 */
export function listUserAccountKeys(dataDir) {
  assertInitialized(dataDir);
  return readUsers(dataDir).map((user) => user.username);
}

function buildUserRecord(draft, at) {
  return {
    username: draft.username,
    displayName: draft.displayName,
    passwordHash: hashPassword(draft.password),
    mustChangePassword: true,
    disabled: false,
    createdAt: at,
    passwordChangedAt: at,
  };
}

/**
 * 一次写入一批已校验的新使用者（CSV 部分导入）：每个账号都标记首次登录必须改密。
 * 写入前按统一规则再校验一遍（含命名空间内重复），只写一次文件；绝不返回口令。
 */
export function appendUserAccounts(dataDir, drafts = [], { now = new Date() } = {}) {
  assertInitialized(dataDir);
  const users = readUsers(dataDir);
  const existing = new Set(users.map((user) => user.username));
  const config = readConfigSafe(dataDir);
  const at = now.toISOString();
  const records = [];
  for (const draft of drafts) {
    const checked = validateNewUserDraft({
      username: draft?.username,
      displayName: draft?.displayName,
      password: draft?.password,
      config,
      existingKeys: existing,
    });
    existing.add(checked.username);
    records.push(buildUserRecord(checked, at));
  }
  if (records.length) {
    users.push(...records);
    writeUsers(dataDir, users);
  }
  return records.map((record) => publicUser(record));
}

function requireUser(users, username) {
  const user = findUser(users, username);
  if (!user) throw new KbError('没有这个使用者账号', 'KB_NOT_FOUND');
  return user;
}

/** 停用 / 启用使用者账号；停用时撤销该账号全部交互式会话，角色与授权关系保留。 */
export function setUserDisabled(dataDir, { username, disabled, now = new Date() } = {}) {
  assertInitialized(dataDir);
  const users = readUsers(dataDir);
  const user = requireUser(users, username);
  const wantDisabled = disabled === true;
  user.disabled = wantDisabled;
  user.updatedAt = now.toISOString();
  writeUsers(dataDir, users);
  // 停用不删除会话记录：请求仍能认出「这个账号被停用了」而不是笼统的凭据无效；
  // 重新启用后这些记录保持已撤销，旧会话不会复活。
  const sessionsRevoked = wantDisabled
    ? revokeSessionsOf(dataDir, user.username, now, 'account_disabled')
    : 0;
  return { user: { ...publicUser(user), ...accessOf(dataDir, user.username) }, sessionsRevoked };
}

/** 管理员重置使用者口令：设新哈希、下次登录必须改密、撤销该账号全部交互式会话（不吊销访问令牌）。 */
export function resetUserPassword(dataDir, { username, password, now = new Date() } = {}) {
  assertInitialized(dataDir);
  const users = readUsers(dataDir);
  const user = requireUser(users, username);
  const secret = typeof password === 'string' ? password : '';
  checkPasswordPolicy(secret, readConfigSafe(dataDir));
  user.passwordHash = hashPassword(secret);
  user.mustChangePassword = true;
  user.passwordChangedAt = now.toISOString();
  user.updatedAt = now.toISOString();
  writeUsers(dataDir, users);
  const sessionsRevoked = revokeSessionsOf(dataDir, user.username, now, 'password_reset');
  return { user: { ...publicUser(user), ...accessOf(dataDir, user.username) }, sessionsRevoked };
}

/**
 * 使用者密码登录：成功才更新最近登录；必须改密时只签发受限改密凭据。
 * @returns {{ok:true, mustChangePassword:boolean, sessionToken?:string, changeToken?:string, expiresAt:string, user:object}}
 */
export function loginUser(dataDir, { username, password, now = new Date() } = {}) {
  assertInitialized(dataDir);
  const name = str(username);
  const secret = typeof password === 'string' ? password : '';
  if (!name || !secret) throw new KbError('要填账号和口令', 'KB_BAD_ARGS');
  const users = readUsers(dataDir);
  const user = findUser(users, name);
  const matched = passwordMatches(user, secret);
  if (!user || !matched) throw new KbError('账号或密码不对', 'KB_BAD_CREDENTIALS');
  if (user.disabled === true) throw new KbError('账号已停用', 'KB_ACCOUNT_DISABLED');
  user.lastLoginAt = now.toISOString();
  writeUsers(dataDir, users);
  if (user.mustChangePassword === true) {
    const change = createSessionRecord(dataDir, user, {
      prefix: USER_CHANGE_PREFIX,
      kind: 'change',
      ttlMs: CHANGE_TOKEN_SECONDS * 1000,
      now,
    });
    return {
      ok: true,
      mustChangePassword: true,
      changeToken: change.token,
      expiresAt: change.expiresAt,
      user: publicUser(user),
    };
  }
  const session = createSessionRecord(dataDir, user, {
    prefix: USER_SESSION_PREFIX,
    kind: 'user',
    ttlMs: userSessionTtlMs(readConfigSafe(dataDir)),
    now,
  });
  return {
    ok: true,
    mustChangePassword: false,
    sessionToken: session.token,
    expiresAt: session.expiresAt,
    user: publicUser(user),
  };
}

/** 客户端「测试连接」用：只校验账号口令，不创建会话、不更新最近登录、不写文件。 */
export function testUserAccount(dataDir, { username, password } = {}) {
  assertInitialized(dataDir);
  const name = str(username);
  const secret = typeof password === 'string' ? password : '';
  const user = findUser(readUsers(dataDir), name);
  const matched = passwordMatches(user, secret);
  if (!user || !matched) throw new KbError('账号或密码不对', 'KB_BAD_CREDENTIALS');
  if (user.disabled === true) throw new KbError('账号已停用', 'KB_ACCOUNT_DISABLED');
  return { ok: true, user: publicUser(user), mustChangePassword: user.mustChangePassword === true };
}

/** 校验使用者会话 / 改密凭据；不改文件、不顺延有效期。 */
export function verifyUserSession(dataDir, token, { now = new Date(), allowChange = false } = {}) {
  assertInitialized(dataDir);
  const sessions = readSessions(dataDir);
  const record = findSession(sessions, token);
  if (!record) return { ok: false, reason: 'unknown' };
  if (record.kind !== 'user' && record.kind !== 'change') return { ok: false, reason: 'unknown' };
  const expires = Date.parse(record.expiresAt);
  if (!Number.isFinite(expires) || expires <= now.getTime()) {
    return {
      ok: false,
      reason: 'expired',
      username: str(record.user),
      sessionId: str(record.id),
      expiresAt: str(record.expiresAt),
    };
  }
  const user = findUser(readUsers(dataDir), record.user);
  if (!user) return { ok: false, reason: 'unknown' };
  if (user.disabled === true) {
    return { ok: false, reason: 'disabled', username: str(user.username), sessionId: str(record.id) };
  }
  if (record.revokedAt) {
    return { ok: false, reason: 'revoked', username: str(user.username), sessionId: str(record.id) };
  }
  if (record.kind === 'change' && !allowChange) {
    return { ok: false, reason: 'change_only', username: str(record.user), sessionId: str(record.id) };
  }
  return {
    ok: true,
    kind: record.kind,
    sessionId: str(record.id),
    user: publicUser(user),
    username: str(user.username),
    createdAt: str(record.createdAt),
    expiresAt: str(record.expiresAt),
  };
}

/** 撤销当前会话（退出登录）；未知令牌按已撤销处理。 */
export function logoutUserSession(dataDir, token) {
  const sessions = readSessions(dataDir);
  const record = findSession(sessions, token);
  if (!record) return { revoked: false };
  if (!record.revokedAt) {
    record.revokedAt = new Date().toISOString();
    record.revokedReason = 'logout';
    writeSessions(dataDir, sessions);
  }
  return { revoked: true, username: str(record.user) };
}

/**
 * 使用者改密：
 *   · 正常会话：必须带当前口令；成功后保留当前会话，同账号其他会话立即失效。
 *   · 受限改密凭据：不需要当前口令；成功后撤销全部旧会话并换发正常会话。
 * 失败时什么都不改，受限凭据保持改密状态。
 */
export function changeUserPassword(
  dataDir,
  { token, currentPassword, newPassword, confirmPassword, now = new Date() } = {},
) {
  assertInitialized(dataDir);
  const sessions = readSessions(dataDir);
  const record = findSession(sessions, token);
  if (!record) throw new KbError('登录已失效，请重新登录', 'KB_UNAUTHORIZED');
  const expires = Date.parse(record.expiresAt);
  if (!Number.isFinite(expires) || expires <= now.getTime()) {
    throw new KbError('登录已过期，请重新登录', 'KB_SESSION_EXPIRED');
  }
  if (record.kind !== 'user' && record.kind !== 'change') {
    throw new KbError('登录已失效，请重新登录', 'KB_UNAUTHORIZED');
  }
  if (record.revokedAt) {
    throw new KbError('会话已退出或被撤销，请重新登录', 'KB_SESSION_REVOKED');
  }
  const currentIsSession = record.kind === 'user';
  if (typeof newPassword !== 'string' || typeof confirmPassword !== 'string') {
    throw new KbError(
      currentIsSession ? '要填当前口令、新口令和确认新口令' : '要填新口令和确认新口令',
      'KB_BAD_ARGS',
    );
  }
  if (currentIsSession && (typeof currentPassword !== 'string' || !currentPassword)) {
    throw new KbError('要填当前口令、新口令和确认新口令', 'KB_BAD_ARGS');
  }
  if (newPassword !== confirmPassword) throw new KbError('两次输入的新口令不一致', 'KB_PASSWORD_MISMATCH');
  const config = readConfigSafe(dataDir);
  checkPasswordPolicy(newPassword, config);
  const users = readUsers(dataDir);
  const user = findUser(users, record.user);
  if (!user) throw new KbError('登录已失效，请重新登录', 'KB_UNAUTHORIZED');
  if (user.disabled === true) throw new KbError('账号已停用', 'KB_ACCOUNT_DISABLED');
  if (currentIsSession && !passwordMatches(user, currentPassword)) {
    throw new KbError('当前密码不对', 'KB_BAD_CURRENT_PASSWORD');
  }
  user.passwordHash = hashPassword(newPassword);
  user.mustChangePassword = false;
  user.passwordChangedAt = now.toISOString();
  user.updatedAt = now.toISOString();
  writeUsers(dataDir, users);
  // 保留撤销记录而不是删除：旧凭据再次出现时能明确回「已撤销」。
  // 正常会话改密只保留当前会话；改密凭据本身也要撤销，随后换发正常会话。
  revokeSessionsIn(sessions, user.username, now, 'password_changed', currentIsSession ? str(record.id) : '');
  writeSessions(dataDir, sessions, now);
  if (currentIsSession) {
    return {
      ok: true,
      changed: true,
      sessionKept: true,
      expiresAt: str(record.expiresAt),
      user: publicUser(user),
    };
  }
  const fresh = createSessionRecord(dataDir, user, {
    prefix: USER_SESSION_PREFIX,
    kind: 'user',
    ttlMs: userSessionTtlMs(config),
    now,
  });
  return {
    ok: true,
    changed: true,
    sessionKept: false,
    sessionToken: fresh.token,
    expiresAt: fresh.expiresAt,
    user: publicUser(user),
  };
}
