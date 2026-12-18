/**
 * auth.mjs —— 租户文件里的访问令牌与包授权。
 *
 * 令牌随机生成，只在创建时把明文交给命令行；服务端数据目录里只落 sha256 哈希。
 * 一条令牌属于一个租户、一个用户（标识）、可选 label；可吊销（revokedAt 非空即失效）。
 * 授权按「包 → 用户 | 角色」给，场景随包继承；角色成员自动继承角色上的授权，离开即失去。
 * 服务端每个请求实时读文件，改完立即生效。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { KbError } from '../kb/pack.mjs';
import { sceneNameOk } from '../scenes.mjs';
import { paths, readJsonFile, tenantFile, writeJsonFile } from './store.mjs';

const str = (value) => String(value ?? '').trim();

export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

const ADMIN_TOKEN_PREFIX = 'kba_';

function readAdminAuth(dataDir) {
  const raw = readJsonFile(paths(dataDir).admin, null);
  if (!raw || typeof raw !== 'object' || typeof raw.tokenHash !== 'string' || !raw.tokenHash) return null;
  return raw;
}

/** 管理员令牌：数据目录里只存 sha256 哈希；没有就创建（已有不覆盖），明文只在创建一个时返回。 */
export function ensureAdminToken(dataDir, now = new Date()) {
  const existing = readAdminAuth(dataDir);
  if (existing) return { created: false, createdAt: str(existing.createdAt) };
  const token = `${ADMIN_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const createdAt = now.toISOString();
  writeJsonFile(paths(dataDir).admin, { tokenHash: hashToken(token), createdAt, updatedAt: createdAt });
  return { created: true, token, createdAt };
}

/** 重新生成管理员令牌（旧令牌立即失效）。明文只返回这一次。 */
export function rotateAdminToken(dataDir, now = new Date()) {
  const token = `${ADMIN_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const createdAt = now.toISOString();
  writeJsonFile(paths(dataDir).admin, { tokenHash: hashToken(token), createdAt, updatedAt: createdAt });
  return { token, createdAt, rotated: true };
}

export function verifyAdminToken(dataDir, token) {
  const record = readAdminAuth(dataDir);
  const raw = str(token);
  if (!record || !raw) return false;
  const expected = Buffer.from(record.tokenHash, 'hex');
  const actual = Buffer.from(hashToken(raw), 'hex');
  return expected.length > 0 && expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function readTenant(dataDir, tenant) {
  const file = tenantFile(dataDir, tenant);
  const raw = readJsonFile(file, null);
  if (!raw) throw new KbError(`租户 ${tenant} 不存在（先 admin init，或确认 --tenant 写对了）`, 'KB_TENANT_NOT_FOUND');
  return {
    tenant: str(raw.tenant) || tenant,
    tokens: Array.isArray(raw.tokens) ? raw.tokens : [],
    roles: Array.isArray(raw.roles) ? raw.roles : [],
    grants: Array.isArray(raw.grants) ? raw.grants : [],
  };
}

function writeTenant(dataDir, tenant, value) {
  writeJsonFile(tenantFile(dataDir, tenant), value);
}

export function listTenants(dataDir) {
  const dir = paths(dataDir).tenants;
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => readJsonFile(join(dir, name), null))
      .filter((item) => item?.tenant);
  } catch {
    return [];
  }
}

/**
 * 创建访问令牌。
 * @returns {{id:string, token:string, tenant:string, user:string, label:string}} token 明文只在这里出现
 */
export function createToken(dataDir, { tenant, user, label = '', now = new Date() }) {
  const tenantName = str(tenant) || 'default';
  const userName = str(user);
  if (!userName) throw new KbError('缺 --user <用户标识>', 'KB_BAD_ARGS');
  const record = readTenant(dataDir, tenantName);
  const id = newTokenId(record.tokens);
  const token = `kbt_${randomBytes(32).toString('base64url')}`;
  record.tokens.push({
    id,
    hash: hashToken(token),
    user: userName,
    label: str(label),
    createdAt: now.toISOString(),
    revokedAt: null,
  });
  writeTenant(dataDir, tenantName, record);
  return { id, token, tenant: tenantName, user: userName, label: str(label) };
}

function newTokenId(existing) {
  for (;;) {
    const id = `tk_${randomBytes(6).toString('hex')}`;
    if (!existing.some((item) => item.id === id)) return id;
  }
}

/** 按哈希找令牌记录（含已吊销，供取用记录填「谁」）；找不到返回 null。 */
export function findToken(dataDir, token) {
  const raw = str(token);
  if (!raw) return null;
  const hash = hashToken(raw);
  for (const tenant of listTenants(dataDir)) {
    const hit = tenant.tokens.find((item) => item.hash === hash);
    if (hit) {
      return {
        tenant: tenant.tenant,
        tokenId: hit.id,
        user: str(hit.user),
        label: str(hit.label),
        revokedAt: hit.revokedAt ?? null,
        revoked: Boolean(hit.revokedAt),
      };
    }
  }
  return null;
}

/** 用令牌换身份；缺失 / 无效 / 已吊销都返回 null（调用方回 401）。 */
export function authenticate(dataDir, token) {
  const found = findToken(dataDir, token);
  if (!found || found.revoked) return null;
  const { revoked, revokedAt, ...identity } = found;
  return identity;
}

/** 吊销令牌（幂等；已吊销再吊销返回 already: true，revokedAt 不变）。 */
export function revokeToken(dataDir, { tenant, id, now = new Date() }) {
  const tenantName = str(tenant) || 'default';
  const tokenId = str(id);
  if (!tokenId) throw new KbError('缺要吊销的令牌标识：kb-mcp admin token revoke <令牌标识> --tenant <租户> --data <目录>', 'KB_BAD_ARGS');
  const record = readTenant(dataDir, tenantName);
  const hit = record.tokens.find((item) => item.id === tokenId);
  if (!hit) throw new KbError(`租户 ${tenantName} 里没有令牌 ${tokenId}`, 'KB_NOT_FOUND');
  if (hit.revokedAt) {
    return { tenant: tenantName, id: tokenId, revokedAt: hit.revokedAt, already: true };
  }
  hit.revokedAt = now.toISOString();
  writeTenant(dataDir, tenantName, record);
  return { tenant: tenantName, id: tokenId, revokedAt: hit.revokedAt, already: false };
}

const ROLE_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u;

export function checkRoleName(role) {
  const name = str(role);
  if (!ROLE_RE.test(name)) {
    throw new KbError(`角色名不合法：${JSON.stringify(role)}（字母 / 数字开头，可含点、下划线、连字符，最长 64 字符）`, 'KB_BAD_ARGS');
  }
  return name;
}

/** 授权对象二选一：--user 或 --role。 */
function targetOf({ user, role }) {
  const userName = str(user);
  const roleName = str(role);
  if (userName && roleName) throw new KbError('授权对象只能二选一：--user 或 --role', 'KB_BAD_ARGS');
  if (userName) return { kind: 'user', id: userName };
  if (roleName) return { kind: 'role', id: checkRoleName(roleName) };
  throw new KbError('缺授权对象：--user <用户标识> 或 --role <角色>', 'KB_BAD_ARGS');
}

function sameGrant(item, packName, target) {
  if (item.pack !== packName) return false;
  return target.kind === 'user' ? item.user === target.id : item.role === target.id;
}

function grantEntry(packName, target, now) {
  return { pack: packName, [target.kind]: target.id, grantedAt: now.toISOString() };
}

function grantReply(tenantName, packName, target, extra = {}) {
  return { tenant: tenantName, pack: packName, [target.kind]: target.id, ...extra };
}

function requirePackArg(pack) {
  const packName = normalizePackArg(pack);
  if (!packName) throw new KbError('缺 --pack <包名>', 'KB_BAD_ARGS');
  return packName;
}

function ensureRole(record, roleName, now) {
  let entry = record.roles.find((item) => item.name === roleName);
  if (!entry) {
    entry = { name: roleName, members: [], createdAt: now.toISOString() };
    record.roles.push(entry);
  }
  if (!Array.isArray(entry.members)) entry.members = [];
  return entry;
}

/** 把包授权给某用户或某角色（重复授权幂等）。 */
export function grantPack(dataDir, { tenant, pack, user, role, now = new Date() }) {
  const tenantName = str(tenant) || 'default';
  const packName = requirePackArg(pack);
  const target = targetOf({ user, role });
  const record = readTenant(dataDir, tenantName);
  if (target.kind === 'role') ensureRole(record, target.id, now);
  const already = record.grants.find((item) => sameGrant(item, packName, target));
  if (!already) {
    record.grants.push(grantEntry(packName, target, now));
    writeTenant(dataDir, tenantName, record);
  }
  return grantReply(tenantName, packName, target);
}

/** 撤销某用户或某角色上的包授权（幂等，removed 表示是否真的删掉一条）。 */
export function revokePack(dataDir, { tenant, pack, user, role }) {
  const tenantName = str(tenant) || 'default';
  const packName = requirePackArg(pack);
  const target = targetOf({ user, role });
  const record = readTenant(dataDir, tenantName);
  const before = record.grants.length;
  record.grants = record.grants.filter((item) => !sameGrant(item, packName, target));
  const removed = record.grants.length !== before;
  if (removed) writeTenant(dataDir, tenantName, record);
  return grantReply(tenantName, packName, target, { removed });
}

/** 角色加上一个成员（成员是用户标识；幂等，added 表示是否真的新加）。 */
export function addRoleMember(dataDir, { tenant, role, user, now = new Date() }) {
  const tenantName = str(tenant) || 'default';
  const roleName = checkRoleName(role);
  const userName = str(user);
  if (!userName) throw new KbError('缺 --user <用户标识>', 'KB_BAD_ARGS');
  const record = readTenant(dataDir, tenantName);
  const entry = ensureRole(record, roleName, now);
  const added = !entry.members.includes(userName);
  if (added) {
    entry.members.push(userName);
    writeTenant(dataDir, tenantName, record);
  }
  return { tenant: tenantName, role: roleName, user: userName, added };
}

/** 角色移出一个成员（幂等；角色不存在报 KB_NOT_FOUND）。 */
export function removeRoleMember(dataDir, { tenant, role, user }) {
  const tenantName = str(tenant) || 'default';
  const roleName = checkRoleName(role);
  const userName = str(user);
  if (!userName) throw new KbError('缺 --user <用户标识>', 'KB_BAD_ARGS');
  const record = readTenant(dataDir, tenantName);
  const entry = record.roles.find((item) => item.name === roleName);
  if (!entry) throw new KbError(`租户 ${tenantName} 里没有角色 ${roleName}`, 'KB_NOT_FOUND');
  const members = Array.isArray(entry.members) ? entry.members : [];
  const removed = members.includes(userName);
  if (removed) {
    entry.members = members.filter((item) => item !== userName);
    writeTenant(dataDir, tenantName, record);
  }
  return { tenant: tenantName, role: roleName, user: userName, removed };
}

/** 这个用户在当前租户里被授权了哪些包：用户直接授权 ∪ 所在角色上的授权。 */
export function grantedPacks(dataDir, tenant, user) {
  const userName = str(user);
  const record = readTenant(dataDir, tenant);
  const roles = new Set(
    record.roles
      .filter((item) => Array.isArray(item.members) && item.members.map(str).includes(userName))
      .map((item) => str(item.name))
      .filter(Boolean),
  );
  const packs = new Set();
  for (const item of record.grants) {
    const pack = str(item.pack);
    if (!pack) continue;
    if (str(item.user) === userName || (str(item.role) && roles.has(str(item.role)))) packs.add(pack);
  }
  return [...packs];
}

/** 列出某租户的令牌（只给标识 / 用户 / 备注 / 时间 / 吊销状态；永不含明文或哈希）。 */
export function listTokens(dataDir, tenant) {
  const tenantName = str(tenant);
  if (!tenantName) throw new KbError('缺 --tenant <租户>', 'KB_BAD_ARGS');
  const record = readTenant(dataDir, tenantName);
  return {
    tenant: tenantName,
    tokens: record.tokens.map((item) => ({
      id: str(item.id),
      user: str(item.user),
      label: str(item.label),
      createdAt: str(item.createdAt),
      revokedAt: item.revokedAt ?? null,
      revoked: Boolean(item.revokedAt),
    })),
  };
}

/** 列出某租户的授权与角色成员（不含任何令牌）。 */
export function listGrants(dataDir, tenant) {
  const tenantName = str(tenant);
  if (!tenantName) throw new KbError('缺 --tenant <租户>', 'KB_BAD_ARGS');
  const record = readTenant(dataDir, tenantName);
  return {
    tenant: tenantName,
    grants: record.grants.map((item) => ({
      pack: str(item.pack),
      ...(str(item.user) ? { user: str(item.user) } : {}),
      ...(str(item.role) ? { role: str(item.role) } : {}),
      grantedAt: str(item.grantedAt),
    })),
    roles: record.roles.map((item) => ({
      name: str(item.name),
      members: Array.isArray(item.members) ? item.members.map(str) : [],
      createdAt: str(item.createdAt),
    })),
  };
}

/** 包名统一小写；`kb-` 前缀不在这里剥（有的包名本身就以 kb- 开头，剥了反而找不到）。 */
export function normalizePackArg(value) {
  return str(value).toLowerCase();
}

export function checkPackName(pack) {
  const name = normalizePackArg(pack);
  if (!sceneNameOk(name)) throw new KbError(`包名不合法：${JSON.stringify(pack)}`, 'KB_BAD_ARGS');
  return name;
}
