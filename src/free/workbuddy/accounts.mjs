/**
 * accounts.mjs —— WorkBuddy 账号的落盘与取用（0.82.0）。
 *
 * 账号存在 `free.json` 的 `workbuddy` 一节里（和免费 key 同一个文件，整份 data 目录拷走就全带着）：
 *   workbuddy: {
 *     enabled: true,                        // 账号渠道总开关
 *     accounts: [{ id, region, nickname, uid, enterpriseId, domain,
 *                  accessToken, refreshToken,   // ← 都是密文（dpapi:/aes1: 前缀）
 *                  expiresAt, models: [], model, enabled, cooldownUntil, lastError, addedAt }],
 *     checkin: { enabled, at, lastAt, lastResult, lastAccountId }   // 手点，不自动
 *   }
 *
 * 三条规矩：
 *   ① **token 一律加密再落盘**，读出来也不往日志/界面里放明文（界面只给打码与过期时间）；
 *   ② **续期和"取用"绑在一起**：`resolveAccountCredential()` 发现快过期就先续，
 *      续失败才把"要重新登录"写回条目 —— 上层不用各自记得续期；
 *   ③ **失败进冷却**：429/5xx 冷 10 分钟，401/403 先标"登录失效"（重试没用），但池子会用
 *      `reviveParkedAccounts()` 定期探活把它救回来 —— 不是永久死刑（2026-11-24）。
 */
import { WbError } from './client.mjs';
import { fetchCatalog, refreshCredential } from './client.mjs';
import { productOf, regionOfDomain } from './products.mjs';
import { decryptSecret, encryptSecret, readFree, updateFree } from '../store.mjs';

/** 快到期就续：留 5 分钟余量，别卡在"请求发出去刚好过期"。 */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const COOLDOWN_BUSY_MS = 10 * 60 * 1000;
/**
 * 「登录态活着、聊天被拒」的冷却（1.1.14）：2 分钟。
 * 比持续故障的 10 分钟短 —— 2026-11-24 现场那种边缘层连拒是分钟级的，
 * 让人等 10 分钟等于让整条会话停摆。
 */
const TRANSIENT_COOLDOWN_MS = 2 * 60 * 1000;

/** 解出来的凭据只在内存留一份（DPAPI 每解一次要起一次 PowerShell）。 */
const credentialCache = new Map();

function cryptoId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 界面上认人的名字：昵称 → uid 尾号 → 区域。空昵称是正常状态（上游有时不给）。 */
function displayName(account) {
  const nickname = String(account.nickname || '').trim();
  if (nickname) return nickname;
  const uid = String(account.uid || '').trim();
  if (uid) return `账号 …${uid.slice(-6)}`;
  return productOf(account.region).label;
}

function isExpired(account, now = Date.now()) {
  return Number(account.expiresAt || 0) > 0 && Number(account.expiresAt) <= now;
}

/** 正在冷却/失效的账号不参与轮换（"从没试过"的照常参与，别凭空怀疑新登录的账号）。 */
export function accountUsable(account, now = Date.now()) {
  if (!account || account.enabled === false) return false;
  if (account.needsLogin === true) return false;
  return !(Number(account.cooldownUntil || 0) > now);
}

/** 界面上能看见的那份账号表（**没有 token**）。 */
export function wbView(now = Date.now()) {
  const state = readFree();
  const wb = state.workbuddy;
  return {
    enabled: wb.enabled === true,
    accounts: (wb.accounts || []).map((account) => ({
      id: account.id,
      label: displayName(account),
      nickname: account.nickname || '',
      region: account.region,
      regionLabel: productOf(account.region).label,
      enterpriseId: account.enterpriseId || '',
      expired: isExpired(account, now),
      expiresAt: Number(account.expiresAt || 0),
      needsLogin: account.needsLogin === true,
      enabled: account.enabled !== false,
      cooling: Number(account.cooldownUntil || 0) > now,
      cooldownUntil: Number(account.cooldownUntil || 0),
      models: Array.isArray(account.models) ? account.models : [],
      model: account.model || '',
      /** 聊天里显示哪些型号（1.1.7）：null = 没配过（全显示）；数组 = 只显示勾中的 */
      picked: Array.isArray(account.picked) ? (account.models || []).filter((m) => account.picked.includes(m)) : null,
      lastError: account.lastError || '',
      addedAt: Number(account.addedAt || 0),
    })),
    checkin: wb.checkin || {},
  };
}

export function setWorkbuddyEnabled(enabled) {
  return updateFree((state) => {
    state.workbuddy.enabled = enabled === true;
  });
}

/**
 * 登录成功后落一个账号。同一个账号（同区 + 同 uid）再登一次是**更新**，不新增一份。
 * @param {{region?:string, credential:object, account?:object, models:Array<{id:string,name?:string}>}} input
 */
export function addAccount({ region, credential, account = {}, models = [] }) {
  const zone = region || regionOfDomain(credential.domain);
  let id = '';
  const next = updateFree((state) => {
    const list = state.workbuddy.accounts;
    const identity = account.uid || credential.uid || '';
    const existing = list.find((item) => item.region === zone && identity && (item.uid === identity));
    const modelsIds = models.map((model) => (typeof model === 'string' ? model : model.id)).filter(Boolean);
    // 2026-11-27：目录里的推理档位单独存一张表（`models` 仍是字符串数组 —— 勾选/轮换几十处都在用，
    // 不为档位把它改成对象数组）。目录这次没给 reasoning 就保留上一次那份，别拿空表清掉已知档位。
    const reasoningMap = {};
    for (const model of models) {
      if (model && typeof model === 'object' && typeof model.id === 'string' && model.reasoning) {
        reasoningMap[model.id] = model.reasoning;
      }
    }
    const fields = {
      region: zone,
      nickname: account.nickname || credential.nickname || '',
      uid: identity,
      enterpriseId: account.enterpriseId || credential.enterpriseId || '',
      domain: credential.domain || productOf(zone).domain,
      accessToken: encryptSecret(credential.accessToken),
      refreshToken: encryptSecret(credential.refreshToken || ''),
      expiresAt: Number(credential.expiresAt || 0),
      models: modelsIds,
      // 档位表：命中就换，没命中就留旧的（账上可能还是老版本格式）
      modelReasoning: Object.keys(reasoningMap).length ? reasoningMap : (existing?.modelReasoning || {}),
      needsLogin: false,
      lastError: '',
      cooldownUntil: 0,
    };
    if (existing) {
      id = existing.id;
      // 目录不是每次都拿得到（登录时上游可能抽风）：这次没给就留上次那份，
      // 别拿空数组把用户已经能用的型号清掉。老条目里用户自己挑的默认型号同理。
      if (!modelsIds.length) fields.models = existing.models || [];
      const keepModel = existing.model && fields.models.includes(existing.model) ? existing.model : '';
      Object.assign(existing, fields, { model: keepModel, enabled: existing.enabled !== false });
      // 勾选（1.1.7）跟着新目录走：只剩目录里还认得的名字
      if (Array.isArray(existing.picked)) existing.picked = existing.picked.filter((m) => (existing.models || []).includes(m));
      return;
    }
    id = cryptoId('wb');
    list.push({
      id,
      ...fields,
      model: '',
      enabled: true,
      addedAt: Date.now(),
    });
  });
  return { id, state: next };
}

export function removeAccount(id) {
  return updateFree((state) => {
    state.workbuddy.accounts = state.workbuddy.accounts.filter((account) => account.id !== id);
  });
}

export function setAccountEnabled(id, enabled) {
  return updateFree((state) => {
    const account = state.workbuddy.accounts.find((item) => item.id === id);
    if (account) account.enabled = enabled === true;
  });
}

export function setAccountModel(id, model) {
  return updateFree((state) => {
    const account = state.workbuddy.accounts.find((item) => item.id === id);
    if (!account) return;
    const text = String(model || '').trim();
    account.model = (account.models || []).includes(text) ? text : '';
  });
}

/**
 * 「聊天里显示哪些型号」（1.1.7，用户：「这个地方加个勾选，这个地方只显示已经勾选的模型」）。
 *
 * 只收目录里真有的、按目录顺序落盘。它是**显示用的白名单**，跟「这个账号参不参与轮换」是两件事；
 * 空数组 = 一个都不显示（合法），字段不存在 = 没配过（全显示，老账号照旧）。
 */
export function setAccountPicked(id, models) {
  const wanted = (Array.isArray(models) ? models : []).map((m) => String(m || '').trim());
  return updateFree((state) => {
    const account = state.workbuddy.accounts.find((item) => item.id === id);
    if (!account) return;
    account.picked = (account.models || []).filter((m) => wanted.includes(m));
  });
}

/** 点过「测试 / 刷新模型」后把上游那份目录写回去（模型名会随活动变，每次都以最新的为准）。 */
export function setAccountModels(id, models) {
  const list = (Array.isArray(models) ? models : [])
    .filter((model) => model && (typeof model === 'string' ? model : typeof model.id === 'string'))
    .slice(0, 60);
  const ids = list
    .map((model) => (typeof model === 'string' ? model : model.id))
    .filter((id) => typeof id === 'string' && id.length > 0)
    .slice(0, 60);
  // 2026-11-27：目录里的 reasoning 声明（每个型号支持哪些档）单独落一张表
  const reasoningMap = {};
  for (const model of list) {
    if (model && typeof model === 'object' && typeof model.id === 'string' && ids.includes(model.id) && model.reasoning) {
      reasoningMap[model.id] = model.reasoning;
    }
  }
  return updateFree((state) => {
    const account = state.workbuddy.accounts.find((item) => item.id === id);
    if (!account) return;
    account.models = ids;
    // 这次目录没带 reasoning（上游抽风/旧版接口）就保留旧的 —— 别拿空表把已知档位清掉
    account.modelReasoning = Object.keys(reasoningMap).length ? reasoningMap : (account.modelReasoning || {});
    if (account.model && !ids.includes(account.model)) account.model = '';
    // 目录换代：勾选里已经不存在的型号收掉（白名单别拿着旧名字；新型号照老规矩：没配过勾选才显示）
    if (Array.isArray(account.picked)) account.picked = account.picked.filter((m) => ids.includes(m));
  });
}

/**
 * 「测一下 / 刷新模型」：拿一次上游目录，**成功就当场把账号复活**（0.86.1）。
 *
 * 为什么必须在这一步复活（2026-11-20 现场，用户原话「为什么 workbuddy 还是不能用」）：
 * `needsLogin` 一旦被一次 401 置上，就只剩「重新登录」能清；而「测一下」明明刚证明 token 还能用，
 * 旧代码只更新了模型单 —— 界面照旧「登录失效，请重新登录」、池子照旧跳过它，用户看到的就是
 * 「测了还是不能用」。目录拿到 = 登录态是活的，这就是最直接的验活凭据。
 */
export async function probeAccount(id, { fetcher, signal } = {}) {
  const { product, credential } = await resolveAccountCredential(id, { fetcher, signal });
  const models = await fetchCatalog(product, credential, { fetcher, signal });
  setAccountModels(id, models);
  recordAccountSuccess(id);
  return models;
}

/** 上移/下移一个账号（轮换顺序 = 这里的顺序）。 */export function moveAccount(id, delta) {
  return updateFree((state) => {
    const list = state.workbuddy.accounts;
    const at = list.findIndex((item) => item.id === id);
    const to = at + (Number(delta) >= 0 ? 1 : -1);
    if (at < 0 || to < 0 || to >= list.length) return;
    [list[at], list[to]] = [list[to], list[at]];
  });
}

/**
 * 取一个账号的凭据（必要时先续期）。
 *
 * 为什么在这里续、而不是由池子续：续期要写回 `accessToken`/`expiresAt`/`refreshToken`，
 * 落盘只在这一个模块里做，池子只拿到一份能用的凭据。
 * @returns {Promise<{product:object, credential:object}>}
 */
export async function resolveAccountCredential(id, { fetcher, signal } = {}) {
  const state = readFree();
  const account = state.workbuddy.accounts.find((item) => item.id === id);
  if (!account) throw new WbError('这个 WorkBuddy 账号已经被删了');
  const product = productOf(account.region);

  const cached = credentialCache.get(account.accessToken);
  let credential = cached;
  if (!credential) {
    try {
      credential = {
        accessToken: decryptSecret(account.accessToken),
        refreshToken: account.refreshToken ? decryptSecret(account.refreshToken) : '',
        expiresAt: Number(account.expiresAt || 0),
        domain: account.domain || product.domain,
        uid: account.uid || '',
        enterpriseId: account.enterpriseId || '',
        nickname: account.nickname || '',
      };
    } catch {
      const error = new WbError('token 解不开（换机器/换 Windows 用户了），请重新登录这个账号');
      recordAccountFailure(id, error.message, 401);
      throw error;
    }
    if (credentialCache.size > 16) credentialCache.clear();
    credentialCache.set(account.accessToken, credential);
  }

  const expiring = credential.expiresAt > 0 && credential.expiresAt <= Date.now() + REFRESH_MARGIN_MS;
  if (expiring && credential.refreshToken) {
    const refreshed = await refreshCredential(product, credential, { fetcher, signal });
    credentialCache.set(account.accessToken, refreshed);
    updateFree((next) => {
      const target = next.workbuddy.accounts.find((item) => item.id === id);
      if (!target) return;
      target.accessToken = encryptSecret(refreshed.accessToken);
      target.refreshToken = encryptSecret(refreshed.refreshToken || '');
      target.expiresAt = Number(refreshed.expiresAt || 0);
      target.needsLogin = false;
      target.lastError = '';
    });
    return { product, credential: refreshed };
  }
  if (expiring) {
    // 没有 refresh_token 又过期了：只能让人重登，别拿死 token 去撞 401
    const error = new WbError('这个账号的登录已经过期，需要重新登录');
    recordAccountFailure(id, error.message, 401);
    throw error;
  }
  return { product, credential };
}

export function recordAccountFailure(id, message, status = 0) {
  const needsLogin = status === 401 || status === 403;
  return updateFree((state) => {
    const account = state.workbuddy.accounts.find((item) => item.id === id);
    if (!account) return;
    account.lastError = String(message || '').slice(0, 200);
    if (needsLogin) account.needsLogin = true;
    else account.cooldownUntil = Date.now() + COOLDOWN_BUSY_MS;
  });
}

/**
 * 「登录态已经被证明有效，但上游聊天侧还是拒」→ 只短冷却，**不动 `needsLogin`**（1.1.14）。
 *
 * 2026-11-24 现场：目录 `/v3/config` 200（= 登录活着），聊天却连吃三次 HTML 401。
 * 旧口径把这类 401 和「token 真死了」一样处理，账号当场变「登录失效」：
 * 用户看到的就是「刚登录完，发一句话账号就失效了」，而且不点「测一下」永远回不来。
 * 既然探活已经证伪了「失效」，就没理由要求人重登 —— 冷却两分钟，让轮换自己再试。
 */
export function recordAccountTransientFailure(id, message, ms = TRANSIENT_COOLDOWN_MS) {
  return updateFree((state) => {
    const account = state.workbuddy.accounts.find((item) => item.id === id);
    if (!account) return;
    account.lastError = String(message || '').slice(0, 200);
    account.cooldownUntil = Date.now() + Math.max(5_000, Number(ms) || TRANSIENT_COOLDOWN_MS);
  });
}

export function recordAccountSuccess(id) {
  return updateFree((state) => {
    const account = state.workbuddy.accounts.find((item) => item.id === id);
    if (!account) return;
    account.lastError = '';
    account.cooldownUntil = 0;
    account.needsLogin = false;
  });
}

/** 签到结果写回文件：界面上要能看见"今天签过没有、拿到多少"，关掉窗口再开也还在。 */
export function recordCheckin({ accountId, result, error } = {}) {
  return updateFree((state) => {
    const checkin = state.workbuddy.checkin || {};
    state.workbuddy.checkin = {
      ...checkin,
      enabled: checkin.enabled !== false,
      lastAt: new Date().toISOString(),
      lastAccountId: accountId || '',
      lastResult: error ? '' : JSON.stringify(result || {}),
      lastError: error ? String(error).slice(0, 200) : '',
    };
  });
}

/** 池子用：账号渠道现在能不能顶上（不联网）。 */
export function wbReady(now = Date.now()) {
  const wb = readFree().workbuddy;
  if (wb.enabled !== true) return false;
  return (wb.accounts || []).some((account) => accountUsable(account, now));
}

/** 复活探活的频控：同一进程 10 分钟内最多一次（一次只读目录，成本可忽略，但不必每轮都打）。 */
const REVIVE_GAP_MS = 10 * 60 * 1000;
let lastReviveAt = 0;

/**
 * 把被一次 401 钉住的账号救回来（2026-11-24，照原插件 dsh-xdpool 3.0.2 的 `reviveBenched`）。
 *
 * 为什么要有这一步：401/403 会把账号写成 `needsLogin:true`，而 `needsLogin` **只有重新登录或
 * 手点「测一下」能清**。可那一记 401 常常只是网关/边缘节点抖了一下 —— 2026-11-24 实测同一条 token
 * 手工打 `GET www.codebuddy.cn/v3/config` 是 200、对话端点带鉴权也是 400（缺 body）而不是 401，
 * 用户却卡在「1 家都不通」直到重登。原插件靠 `reviveBenched(probe)` 解决同一个问题：
 * **用一次成功的只读探活当证据**，不用等冷却、也不要求人操作。
 *
 * 规矩（与原插件一致）：
 *   · 只有**探活真的成功**才改状态（`probeAccount` 内部就是「拿一次目录 + recordAccountSuccess」）；
 *   · 探活失败**什么都不动** —— 不改 `lastError`、不延 `cooldownUntil`：探活不能变成惩罚；
 *   · 频控 10 分钟，避免每轮对话都多打一次上游。
 *
 * @returns {Promise<string[]>} 真被救回来的账号 id
 */
export async function reviveParkedAccounts({ fetcher, signal, now = Date.now() } = {}) {
  if (now - lastReviveAt < REVIVE_GAP_MS) return [];
  const state = readFree();
  if (state.workbuddy?.enabled !== true) return [];
  const parked = (state.workbuddy.accounts || []).filter(
    (account) => account.enabled !== false && account.needsLogin === true,
  );
  if (!parked.length) return [];
  lastReviveAt = now;
  const revived = [];
  for (const account of parked) {
    if (signal?.aborted) break;
    try {
      await probeAccount(account.id, { fetcher, signal });
      revived.push(account.id);
    } catch {
      /* 证明不了还活着就原样留着（不动状态、不延冷却） */
    }
  }
  return revived;
}

/** 自测用：把频控时钟清零，别让上一条用例把下一条挡住。 */
export function __resetReviveClock() {
  lastReviveAt = 0;
}

/** 给自测/诊断用：绕开内存缓存，强制重解一遍（换机器后能当场暴露"解不开"）。 */
export function __clearCredentialCache() {
  credentialCache.clear();
}
