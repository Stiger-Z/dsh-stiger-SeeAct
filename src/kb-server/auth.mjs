/**
 * auth.mjs —— 租户文件里的访问令牌与包授权。
 *
 * 令牌随机生成，只在创建时把明文交给命令行；服务端数据目录里只落 sha256 哈希。
 * 票 15 起访问令牌必须显式绑定一个已有的知识服务账号（记录里的 account）；主体是该账号，
 * 权限按该账号当前的直接授权与角色授权实时判定。旧令牌（没有 account、只有 user）在显式
 * 绑定前一律不能取用；可停用（disabledAt 非空即永久不可用）或吊销（revokedAt 非空即失效）。
 * 授权按「包 → 使用者账号 | 角色」给，场景随包继承；角色成员自动继承角色上的授权，离开即失去。
 * 新写入只认 users.json 里的使用者账号（角色不存在时自动新建）：
 *   直接授权 {pack, account, grantedAt}
 *   角色授权 {pack, role, model: 'account', grantedAt}
 *   角色     {name, accounts: [], createdAt}
 * 旧文件里的 grant.user、role.members 不再生效：迁移报告会列出它们，管理员在账号或角色授权中
 * 重新授权后才生效。旧的无 model 角色授权仍按角色名生效（角色本身必须存在），报告里会列出。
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

/** 使用者账号命名空间（users.json）里的全部账号，大小写不敏感查找；管理员命名空间不参与。
 *  这里直接读文件，避免 auth.mjs 与 user-accounts.mjs 互相 import 形成环。 */
function userAccounts(dataDir) {
  let raw = null;
  try {
    raw = readJsonFile(paths(dataDir).users, null);
  } catch {
    throw new KbError('使用者账号文件损坏，请联系部署方管理员', 'KB_NOT_READY');
  }
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.users) ? raw.users : [];
  return list.filter((item) => item && typeof item === 'object' && str(item.username));
}

/** 把授权 / 成员对象解析为 users.json 里的真实账号（返回文件里的规范写法）。 */
function resolveAccount(dataDir, value, { missing = '缺 --user <使用者账号>', absent } = {}) {
  const name = str(value);
  if (!name) throw new KbError(missing, 'KB_BAD_ARGS');
  const key = name.toLowerCase();
  const found = userAccounts(dataDir).find((item) => str(item.username).toLowerCase() === key);
  if (!found) {
    throw new KbError(
      absent
        ? absent(name)
        : `没有这个知识服务使用者账号：${name}（授权对象只能是已存在的使用者账号；管理员账号不能作为授权对象）`,
      'KB_NOT_FOUND',
    );
  }
  return str(found.username);
}

/** 角色的有效成员：只认 accounts 且必须是 users.json 里仍存在的账号；旧 members 已不再自动生效。 */
const roleAccounts = (dataDir, entry) => {
  const accounts = Array.isArray(entry?.accounts) ? entry.accounts.map(str) : [];
  const known = new Set(userAccounts(dataDir).map((item) => str(item.username).toLowerCase()));
  return [...new Set(accounts.filter((item) => item && known.has(item.toLowerCase())))];
};

const accountIn = (list, name) => {
  const key = str(name).toLowerCase();
  return list.some((item) => str(item).toLowerCase() === key);
};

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
    // 保留顶层未知字段（例如数据目录维护者自己记的备注），改令牌 / 授权 / 角色时不能顺手丢掉。
    ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}),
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
 * 创建访问令牌：必须显式指定一个已有的知识服务账号。
 * @returns {{id:string, token:string, tenant:string, account:string, user:string, label:string}} token 明文只在这里出现
 */
export function createToken(dataDir, { tenant, user, account, label = '', now = new Date() }) {
  const tenantName = str(tenant) || 'default';
  const wanted = str(account) || str(user);
  const accountName = resolveAccount(dataDir, wanted, {
    missing: '缺要绑定的知识服务账号：--account <账号>（或 --user <账号>）',
    absent: (name) => `没有这个知识服务使用者账号：${name}（访问令牌只能绑定已存在的账号；账号要先在账号管理里建立）`,
  });
  const record = readTenant(dataDir, tenantName);
  const id = newTokenId(record.tokens);
  const token = `kbt_${randomBytes(32).toString('base64url')}`;
  record.tokens.push({
    id,
    hash: hashToken(token),
    account: accountName,
    label: str(label),
    createdAt: now.toISOString(),
    revokedAt: null,
  });
  writeTenant(dataDir, tenantName, record);
  return { id, token, tenant: tenantName, account: accountName, user: accountName, label: str(label) };
}

function newTokenId(existing) {
  for (;;) {
    const id = `tk_${randomBytes(6).toString('hex')}`;
    if (!existing.some((item) => item.id === id)) return id;
  }
}

/** 按哈希找令牌记录（含已吊销 / 已停用 / 未绑定，供取用记录填「谁」与迁移）；找不到返回 null。 */
export function findToken(dataDir, token) {
  const raw = str(token);
  if (!raw) return null;
  const hash = hashToken(raw);
  for (const tenant of listTenants(dataDir)) {
    const hit = tenant.tokens.find((item) => item.hash === hash);
    if (hit) {
      const account = str(hit.account);
      const legacyUser = str(hit.legacyUser) || (account ? '' : str(hit.user));
      return {
        tenant: tenant.tenant,
        tokenId: hit.id,
        // user 只放已绑定账号；未绑定的旧主体单独放 legacyUser，认证失败时不会冒充账号写进取用记录。
        user: account,
        account,
        legacyUser,
        label: str(hit.label),
        createdAt: str(hit.createdAt),
        revokedAt: hit.revokedAt ?? null,
        revoked: Boolean(hit.revokedAt),
        disabledAt: hit.disabledAt ?? null,
        disabled: Boolean(hit.disabledAt),
        bound: Boolean(account),
        legacy: !account,
      };
    }
  }
  return null;
}

/** 用令牌换身份；缺失 / 无效 / 已吊销 / 已停用 / 未绑定都返回 null（调用方回 401）。 */
export function authenticate(dataDir, token) {
  const found = findToken(dataDir, token);
  if (!found || found.revoked || found.disabled || !found.bound) return null;
  return {
    tenant: found.tenant,
    tokenId: found.tokenId,
    user: found.account,
    account: found.account,
  };
}

/** 把一条旧访问令牌显式绑定到已有的知识服务账号（不能改绑、不能绑定已停用 / 已吊销的令牌）。 */
export function bindToken(dataDir, { tenant, id, account, user, now = new Date() }) {
  const tenantName = str(tenant) || 'default';
  const tokenId = str(id);
  if (!tokenId) throw new KbError('缺要绑定的令牌标识：kb-mcp admin token bind <令牌标识> --tenant <租户> --account <账号> --data <目录>', 'KB_BAD_ARGS');
  const accountName = resolveAccount(dataDir, str(account) || str(user), {
    missing: '缺要绑定的知识服务账号：--account <账号>',
    absent: (name) => `没有这个知识服务使用者账号：${name}（旧令牌只能绑定已存在的账号；不会自动创建账号或初始密码）`,
  });
  const record = readTenant(dataDir, tenantName);
  const hit = record.tokens.find((item) => item.id === tokenId);
  if (!hit) throw new KbError(`租户 ${tenantName} 里没有令牌 ${tokenId}`, 'KB_NOT_FOUND');
  if (hit.disabledAt) throw new KbError('这个令牌已停用，不能再绑定', 'KB_BAD_ARGS');
  if (hit.revokedAt) throw new KbError('这个令牌已吊销，不能再绑定', 'KB_BAD_ARGS');
  const existing = str(hit.account);
  if (existing) {
    if (existing.toLowerCase() === accountName.toLowerCase()) {
      return { tenant: tenantName, id: tokenId, account: existing, boundAt: str(hit.boundAt) || null, bound: true, already: true };
    }
    throw new KbError(`这个令牌已经绑定账号 ${existing}，不能改绑到 ${accountName}`, 'KB_BAD_ARGS');
  }
  const legacyUser = str(hit.legacyUser) || str(hit.user);
  hit.account = accountName;
  hit.boundAt = now.toISOString();
  if (legacyUser) hit.legacyUser = legacyUser;
  delete hit.user;
  writeTenant(dataDir, tenantName, record);
  return { tenant: tenantName, id: tokenId, account: accountName, boundAt: hit.boundAt, bound: true, already: false };
}

/** 停用一条访问令牌（永久不可用；幂等）。 */
export function disableToken(dataDir, { tenant, id, now = new Date() }) {
  const tenantName = str(tenant) || 'default';
  const tokenId = str(id);
  if (!tokenId) throw new KbError('缺要停用的令牌标识：kb-mcp admin token disable <令牌标识> --tenant <租户> --data <目录>', 'KB_BAD_ARGS');
  const record = readTenant(dataDir, tenantName);
  const hit = record.tokens.find((item) => item.id === tokenId);
  if (!hit) throw new KbError(`租户 ${tenantName} 里没有令牌 ${tokenId}`, 'KB_NOT_FOUND');
  if (hit.disabledAt) {
    return { tenant: tenantName, id: tokenId, disabledAt: hit.disabledAt, disabled: true, already: true };
  }
  hit.disabledAt = now.toISOString();
  writeTenant(dataDir, tenantName, record);
  return { tenant: tenantName, id: tokenId, disabledAt: hit.disabledAt, disabled: true, already: false };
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

/** 授权对象二选一：--user 或 --role；账号必须是 users.json 里的真实账号。 */
function targetOf(dataDir, { user, role }) {
  const userName = str(user);
  const roleName = str(role);
  if (userName && roleName) throw new KbError('授权对象只能二选一：--user 或 --role', 'KB_BAD_ARGS');
  if (userName) return { kind: 'account', id: resolveAccount(dataDir, userName) };
  if (roleName) return { kind: 'role', id: checkRoleName(roleName) };
  throw new KbError('缺授权对象：--user <用户标识> 或 --role <角色>', 'KB_BAD_ARGS');
}

function sameGrant(item, packName, target) {
  if (item.pack !== packName) return false;
  if (target.kind === 'role') return str(item.role) === target.id;
  // 旧字段 grant.user 已不生效；重新授权必须真正写一条 account 授权，不能把旧记录当成已有授权。
  return str(item.account).toLowerCase() === target.id.toLowerCase();
}

function grantEntry(packName, target, now) {
  const entry = { pack: packName, [target.kind]: target.id, grantedAt: now.toISOString() };
  if (target.kind === 'role') entry.model = 'account';
  return entry;
}

function grantReply(tenantName, packName, target, extra = {}) {
  return {
    tenant: tenantName,
    pack: packName,
    [target.kind]: target.id,
    // user 保留为兼容输出：直接授权时等于账号名；角色授权没有 user。
    ...(target.kind === 'account' ? { user: target.id } : {}),
    ...(target.kind === 'role' ? { model: 'account' } : {}),
    ...extra,
  };
}

function requirePackArg(pack) {
  const packName = normalizePackArg(pack);
  if (!packName) throw new KbError('缺 --pack <包名>', 'KB_BAD_ARGS');
  return packName;
}

function ensureRole(record, roleName, now) {
  let entry = record.roles.find((item) => item.name === roleName);
  if (!entry) {
    entry = { name: roleName, accounts: [], createdAt: now.toISOString() };
    record.roles.push(entry);
  }
  if (!Array.isArray(entry.accounts)) entry.accounts = [];
  return entry;
}

/** 显式新建角色（重复新建幂等，不覆盖已有成员与创建时间）。 */
export function createRole(dataDir, { tenant, role, now = new Date() }) {
  const tenantName = str(tenant) || 'default';
  const roleName = checkRoleName(role);
  const record = readTenant(dataDir, tenantName);
  const existing = record.roles.find((item) => item.name === roleName);
  if (existing) {
    if (!Array.isArray(existing.accounts)) existing.accounts = [];
    return {
      tenant: tenantName,
      role: roleName,
      created: false,
      createdAt: str(existing.createdAt),
    };
  }
  const entry = { name: roleName, accounts: [], createdAt: now.toISOString() };
  record.roles.push(entry);
  writeTenant(dataDir, tenantName, record);
  return {
    tenant: tenantName,
    role: roleName,
    created: true,
    createdAt: entry.createdAt,
  };
}

/** 把包授权给某使用者账号或某角色（重复授权幂等）。角色不存在时自动新建。 */
export function grantPack(dataDir, { tenant, pack, user, role, now = new Date() }) {
  const tenantName = str(tenant) || 'default';
  const packName = requirePackArg(pack);
  const target = targetOf(dataDir, { user, role });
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
  const target = targetOf(dataDir, { user, role });
  const record = readTenant(dataDir, tenantName);
  const before = record.grants.length;
  record.grants = record.grants.filter((item) => !sameGrant(item, packName, target));
  const removed = record.grants.length !== before;
  if (removed) writeTenant(dataDir, tenantName, record);
  return grantReply(tenantName, packName, target, { removed });
}

/** 删除只针对知识包：把所有租户里指向这个包的授权一并清掉（直接授权与角色授权都清）。
 *  包名已不存在时调用方应先校验；这里只改 grants，角色、成员与令牌都不动。返回清掉的条数。 */
export function revokePackGrants(dataDir, pack) {
  const packName = checkPackName(pack);
  let removed = 0;
  const tenants = [];
  for (const raw of listTenants(dataDir)) {
    const tenantName = str(raw?.tenant);
    if (!tenantName) continue;
    const record = readTenant(dataDir, tenantName);
    const before = record.grants.length;
    record.grants = record.grants.filter((item) => normalizePackArg(item?.pack) !== packName);
    const count = before - record.grants.length;
    if (count > 0) {
      writeTenant(dataDir, tenantName, record);
      removed += count;
      tenants.push(tenantName);
    }
  }
  return { pack: packName, removed, tenants };
}

/** 角色加上一个成员（成员是账号；幂等，added 表示是否真的新加）。 */
export function addRoleMember(dataDir, { tenant, role, user, now = new Date() }) {
  const tenantName = str(tenant) || 'default';
  const roleName = checkRoleName(role);
  const userName = resolveAccount(dataDir, user);
  const record = readTenant(dataDir, tenantName);
  const entry = ensureRole(record, roleName, now);
  const added = !accountIn(roleAccounts(dataDir, entry), userName);
  if (added) {
    if (!Array.isArray(entry.accounts)) entry.accounts = [];
    entry.accounts.push(userName);
    writeTenant(dataDir, tenantName, record);
  }
  return { tenant: tenantName, role: roleName, account: userName, user: userName, added };
}

/** 角色移出一个成员（幂等；角色不存在报 KB_NOT_FOUND）。 */
export function removeRoleMember(dataDir, { tenant, role, user }) {
  const tenantName = str(tenant) || 'default';
  const roleName = checkRoleName(role);
  const userName = resolveAccount(dataDir, user);
  const record = readTenant(dataDir, tenantName);
  const entry = record.roles.find((item) => item.name === roleName);
  if (!entry) throw new KbError(`租户 ${tenantName} 里没有角色 ${roleName}`, 'KB_NOT_FOUND');
  const accounts = Array.isArray(entry.accounts) ? entry.accounts : [];
  // 旧 role.members 是留在文件里等迁移的旧数据（不生效，迁移报告要列出），
  // 移出新角色成员时只动新的 accounts，不能顺手把旧数据删掉。
  const removed = accountIn(accounts, userName);
  if (removed) {
    entry.accounts = accounts.filter((item) => !accountIn([item], userName));
    writeTenant(dataDir, tenantName, record);
  }
  return { tenant: tenantName, role: roleName, account: userName, user: userName, removed };
}

/**
 * 从一条租户记录算出账号的角色、直接授权与有效授权并集。
 * 只认新字段（grant.account / role.accounts）；旧字段 grant.user / role.members 不生效。
 * 账号名按大小写不敏感识别；角色名仍按原样精确匹配。
 */
export function accessOfRecord(record, user) {
  const userName = str(user).toLowerCase();
  const roles = [];
  if (record) {
    for (const role of record.roles) {
      const accounts = Array.isArray(role?.accounts) ? role.accounts.map((item) => str(item).toLowerCase()) : [];
      if (accounts.includes(userName)) roles.push(str(role.name));
    }
  }
  const roleSet = new Set(roles);
  const grants = [];
  const packs = new Set();
  if (record) {
    for (const grant of record.grants) {
      const pack = str(grant.pack);
      if (!pack) continue;
      if (str(grant.account).toLowerCase() === userName && str(grant.account)) {
        grants.push(pack);
        packs.add(pack);
      }
      if (grant.role && roleSet.has(str(grant.role))) {
        packs.add(pack);
      }
    }
  }
  return { roles, grants, grantedPacks: [...packs] };
}

/** 这个账号在当前租户里被授权了哪些包：账号直接授权 ∪ 所在角色上的授权。 */
export function grantedPacks(dataDir, tenant, user) {
  // 并集口径只维护在 accessOfRecord 一处，避免与取用判定两套实现漂移。
  return accessOfRecord(readTenant(dataDir, tenant), user).grantedPacks;
}

/** 令牌的状态与主体字段（令牌记录 → 对外的安全视图；永不含明文或哈希）。 */
function tokenView(item) {
  const account = str(item.account);
  const legacyUser = str(item.legacyUser) || (account ? '' : str(item.user));
  const bound = Boolean(account);
  const revoked = Boolean(item.revokedAt);
  const disabled = Boolean(item.disabledAt);
  return {
    id: str(item.id),
    // user 保留为兼容字段：已绑定令牌等于账号名；未绑定旧令牌回旧主体字符串。
    user: account || legacyUser,
    account,
    legacyUser,
    bound,
    legacy: !bound,
    label: str(item.label),
    createdAt: str(item.createdAt),
    boundAt: str(item.boundAt) || null,
    revokedAt: item.revokedAt ?? null,
    revoked,
    disabledAt: item.disabledAt ?? null,
    disabled,
    status: disabled ? 'disabled' : revoked ? 'revoked' : bound ? 'active' : 'unbound',
  };
}

/** 列出某租户的令牌（标识 / 绑定账号或旧主体 / 备注 / 时间 / 状态；永不含明文或哈希）。 */
export function listTokens(dataDir, tenant) {
  const tenantName = str(tenant);
  if (!tenantName) throw new KbError('缺 --tenant <租户>', 'KB_BAD_ARGS');
  const record = readTenant(dataDir, tenantName);
  return {
    tenant: tenantName,
    tokens: record.tokens.map(tokenView),
  };
}

/** 列出某租户的授权与角色成员（不含任何令牌）。 */
export function listGrants(dataDir, tenant) {
  const tenantName = str(tenant);
  if (!tenantName) throw new KbError('缺 --tenant <租户>', 'KB_BAD_ARGS');
  const record = readTenant(dataDir, tenantName);
  const known = new Set(userAccounts(dataDir).map((item) => str(item.username).toLowerCase()));
  const roleNames = new Set(record.roles.map((item) => str(item.name)));
  return {
    tenant: tenantName,
    grants: record.grants.map((item) => {
      const account = str(item.account);
      const legacyUser = str(item.user);
      return {
        pack: str(item.pack),
        ...(account ? { account, user: account } : {}),
        ...(!account && legacyUser ? { legacyUser } : {}),
        ...(str(item.role) ? { role: str(item.role), model: str(item.model) } : {}),
        legacy: item.role ? !str(item.model) : !account && Boolean(legacyUser),
        effective: item.role
          ? roleNames.has(str(item.role))
          : Boolean(account) && known.has(account.toLowerCase()),
        grantedAt: str(item.grantedAt),
      };
    }),
    roles: record.roles.map((item) => {
      const accounts = roleAccounts(dataDir, item);
      return {
        name: str(item.name),
        accounts,
        // members 保留为兼容输出：现在是有效账号成员（旧 role.members 已不再生效）。
        members: accounts,
        legacy: !Array.isArray(item.accounts) || (Array.isArray(item.members) && item.members.length > 0),
        createdAt: str(item.createdAt),
      };
    }),
  };
}

/**
 * 旧数据迁移报告（只读，不写盘、不创建任何账号 / 密码 / 会话）：
 *   · tokens            未绑定的旧访问令牌及其旧主体（含已吊销 / 已停用的状态）
 *   · grants            不生效的按用户授权（grant.user）
 *   · roleMembers       不生效的旧角色成员（role.members）
 *   · roleGrants        无 model 的角色授权（按角色名仍生效，仅提示；角色不存在则不生效）
 *   · unknownRoleAccounts 角色 accounts 里已不存在的账号（不生效）
 */
export function migrationReport(dataDir, tenant) {
  const tenantName = str(tenant);
  if (!tenantName) throw new KbError('缺 --tenant <租户>', 'KB_BAD_ARGS');
  const record = readTenant(dataDir, tenantName);
  const known = new Set(userAccounts(dataDir).map((item) => str(item.username).toLowerCase()));
  const roleNames = new Set(record.roles.map((item) => str(item.name)));

  const tokens = record.tokens.filter((item) => !str(item.account)).map(tokenView);
  const grants = record.grants
    .filter((item) => !str(item.account) && !str(item.role) && str(item.user))
    .map((item) => ({
      pack: str(item.pack),
      legacyUser: str(item.user),
      accountExists: known.has(str(item.user).toLowerCase()),
      grantedAt: str(item.grantedAt),
    }));
  const roleMembers = [];
  const unknownRoleAccounts = [];
  for (const role of record.roles) {
    const roleName = str(role.name);
    if (Array.isArray(role.members)) {
      for (const member of role.members.map(str).filter(Boolean)) {
        roleMembers.push({
          role: roleName,
          legacyMember: member,
          accountExists: known.has(member.toLowerCase()),
        });
      }
    }
    if (Array.isArray(role.accounts)) {
      for (const account of role.accounts.map(str).filter(Boolean)) {
        if (!known.has(account.toLowerCase())) unknownRoleAccounts.push({ role: roleName, account });
      }
    }
  }
  const roleGrants = record.grants
    .filter((item) => str(item.role) && !str(item.model))
    .map((item) => ({
      pack: str(item.pack),
      role: str(item.role),
      roleExists: roleNames.has(str(item.role)),
      effective: roleNames.has(str(item.role)),
      grantedAt: str(item.grantedAt),
    }));

  return {
    tenant: tenantName,
    summary: {
      unboundTokens: tokens.length,
      legacyGrants: grants.length,
      legacyRoleMembers: roleMembers.length,
      legacyRoleGrants: roleGrants.length,
      unknownRoleAccounts: unknownRoleAccounts.length,
    },
    tokens,
    grants,
    roleMembers,
    roleGrants,
    unknownRoleAccounts,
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
