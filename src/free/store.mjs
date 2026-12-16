/**
 * store.mjs —— 免费渠道的落盘、读取与打码（0.82.0）。
 *
 * 存哪儿：`<状态目录>\free.json`（分发版 = `<安装目录>\data\`，源码/插件 = `%LOCALAPPDATA%\SeeAct`），
 * 和 `agent.json` / `license.key` 放一起 —— 整个 data 目录拷走，配置跟着走。
 *
 * 两条纪律（照 agent.json 的教训）：
 *   ① **key 不在明文里**：值用 `src\core\dpapi.mjs` 加密后存 `apiKey`（DPAPI 优先，AES 兜底）；
 *      拷到别的机器/别的 Windows 用户下解不开，就当作没配（回 `key=''`），不静默串用；
 *   ② **读盘一定要归一**：文件可能被手改、被老版本写坏；任何字段坏了都退回默认，不让一个坏 JSON 把聊天打死。
 *
 * 形状：
 *   {
 *     version: 1,
 *     enabled: true,                // 整个免费池的开关（关掉 = 聊天接口不轮换）
 *     order: ['zhipu', ...],        // 轮换顺序（用户可上移/下移）
 *     sources: { <id>: { apiKey, enabled, model, cooldownUntil, lastError } },
 *     workbuddy: { enabled, accounts: [{ id, region, nickname, uid, enterpriseId, domain,
 *       accessToken, refreshToken, expiresAt, models, model, enabled, needsLogin,
 *       cooldownUntil, lastError, addedAt }], checkin: { enabled, at, lastAt, … } },   // 账号渠道
 *     updatedAt: '<iso>'
 *   }
 *
 * 测试缝：`__setCipherForTest()` 让单测绕开 DPAPI（真机不调用，别在别处用）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { protectSecret, revealSecret, revealSecrets, warmSecrets } from '../core/dpapi.mjs';
import { backUp } from '../core/durable-state.mjs';
import { stateDir } from '../license/license.mjs';
import { FREE_SOURCE_IDS, FREE_SOURCES, findFreeSource } from './sources.mjs';

/** 冷却：401/403 是 key 的问题，重试也没用 —— 冷久一点；429/5xx 是临时忙，冷 10 分钟。 */
const COOLDOWN_AUTH_MS = 6 * 60 * 60 * 1000;
const COOLDOWN_BUSY_MS = 10 * 60 * 1000;

let cipher = {
  encrypt: (plain) => protectSecret(plain),
  decrypt: (token) => revealSecret(token),
  // 一次解多把（0.84.5）：DPAPI 每次要起一个 PowerShell，几把 key 各起一次就是几秒
  decryptMany: (tokens) => revealSecrets(tokens),
};

/** 解出来的明文只在内存里留一份（DPAPI 每次要起一次 PowerShell，约 1.5–1.9 秒，别每轮都解）。 */
const keyCache = new Map();

/** 只给自测用：换成假加密，别让 `node tools\test-free.mjs` 去等 PowerShell。 */
export function __setCipherForTest(next) {
  keyCache.clear();
  if (next) {
    cipher = {
      ...next,
      decryptMany: next.decryptMany || ((tokens) => {
        const out = new Map();
        for (const token of tokens || []) {
          try { out.set(String(token), next.decrypt(String(token))); } catch { /* 解不开就不放进去 */ }
        }
        return out;
      }),
    };
  } else {
    cipher = {
      encrypt: (plain) => protectSecret(plain),
      decrypt: (token) => revealSecret(token),
      decryptMany: (tokens) => revealSecrets(tokens),
    };
  }
}

/**
 * 给 WorkBuddy 账号用的加密缝（0.82.0）：token 和免费 key 用同一套保护，
 * 但走同一份 `cipher`，这样 `__setCipherForTest()` 一次就同时绕开两边。
 */
export function encryptSecret(plain) {
  return cipher.encrypt(String(plain || ''));
}

export function decryptSecret(token) {
  return cipher.decrypt(String(token || ''));
}

/**
 * 一次解很多把密文（0.84.5）：内存里解过的直接用，没解过的**合并成一次** PowerShell。
 * 口径：只在真的要用明文时才解；失败的不进表（别拿空串冒充"解开了"）。
 * @param {string[]} tokens
 * @returns {Map<string,string>} 密文 → 明文
 */
function revealMany(tokens) {
  const out = new Map();
  const todo = [];
  for (const raw of tokens || []) {
    const token = String(raw || '');
    if (!token) continue;
    if (keyCache.has(token)) out.set(token, keyCache.get(token));
    else if (!todo.includes(token)) todo.push(token);
  }
  if (!todo.length) return out;
  let got;
  try {
    got = cipher.decryptMany(todo);
  } catch {
    got = new Map();
  }
  for (const token of todo) {
    const plain = got instanceof Map ? got.get(token) : undefined;
    if (typeof plain !== 'string') continue;
    if (keyCache.size > 32) keyCache.clear();
    keyCache.set(token, plain);
    out.set(token, plain);
  }
  return out;
}

let warmPromise = null;

/**
 * 开机预热（0.84.5）：服务一启动就把 free.json 里的 key 一次解进内存（异步，不挡首帧）。
 * 不预热的话，用户第一次点开模型菜单/设置页仍要等一次 PowerShell（约 2 秒）。
 * 失败一律吞掉 —— 预热是提速，不是启动的前置条件。同一进程只解一次（结果留在内存缓存里）。
 * @returns {Promise<number>} 预热解出来几条
 */
export function warmKeys({ force = false } = {}) {
  if (!force && warmPromise) return warmPromise;
  try {
    const state = readFree();
    const tokens = [];
    for (const id of state.order) {
      const token = state.sources[id]?.apiKey;
      if (token) tokens.push(token);
    }
    for (const account of state.workbuddy?.accounts || []) {
      if (account.accessToken) tokens.push(account.accessToken);
      if (account.refreshToken) tokens.push(account.refreshToken);
    }
    warmPromise = warmSecrets(tokens).catch(() => 0);
  } catch {
    warmPromise = Promise.resolve(0);
  }
  return warmPromise;
}

/**
 * 等预热解完（最多等 timeoutMs）。
 * 为什么要等：第一条 /api/config 若在预热途中到达，它自己会再起一个 PowerShell 解同样的密文 ——
 * 白花 2 秒。这里只等（有上限），不重做。
 */
export function awaitWarm(timeoutMs = 2500) {
  if (!warmPromise) return Promise.resolve(0);
  return Promise.race([
    warmPromise,
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(0), timeoutMs);
      if (timer.unref) timer.unref();
    }),
  ]);
}

export function freeFile() {
  return join(stateDir(), 'free.json');
}

function defaults() {
  return {
    version: 1,
    enabled: true,
    order: [...FREE_SOURCE_IDS],
    sources: {},
    // 池子层面挑的型号（0.84.1）：空 = 自动（每家用自己的免费档 / 账号自己选的），
    // 非空 = 只用目录里有这个型号的源和账号。存在这里而不是 agent.json：它是"池子的偏好"，
    // 那套配置本身仍然只是 kind=free / model=auto。
    model: '',
    workbuddy: { enabled: false, accounts: [], checkin: { enabled: true, at: '10:05' } },
    updatedAt: '',
  };
}

function bool(value, fallback) {
  if (value === true || value === 'true' || value === 1) return true;
  if (value === false || value === 'false' || value === 0) return false;
  return fallback;
}

/**
 * 一条 WorkBuddy 账号。token 只认带方案前缀的密文（`dpapi:` / `aes1:`，自测里是 `t:`）——
 * 裸 token 是手改或旧版写的，留着等于把凭据摊在文件里，宁可让用户重登一次。
 * 判据用「前 8 个字符里有个冒号」而不是写死前缀：换加密方案时不用跟着改这里，
 * 而 JWT 形如 `eyJhbGci…` 不含冒号，不会被误认。
 * 没有密文 token 的条目直接丢掉（留着只会在轮换里撞 401）。
 */
function normalizeAccount(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const isCipher = (value) => typeof value === 'string' && /^[a-z0-9]{1,8}:/.test(value);
  if (!isCipher(raw.accessToken)) return null;
  const models = Array.isArray(raw.models) ? raw.models.map((id) => String(id || '').trim()).filter(Boolean).slice(0, 60) : [];
  const model = String(raw.model || '').trim();
  // 勾选（1.1.7）：undefined = 没配过（全显示）；数组 = 只显示这几款，空数组 = 一个都不显示
  const picked = Array.isArray(raw.picked)
    ? raw.picked.map((id) => String(id || '').trim()).filter((id) => models.includes(id))
    : undefined;
  return {
    id: String(raw.id || '').trim().slice(0, 60) || `wb-${Math.random().toString(36).slice(2, 10)}`,
    region: raw.region === 'intl' ? 'intl' : 'cn',
    nickname: String(raw.nickname || '').slice(0, 80),
    uid: String(raw.uid || '').slice(0, 120),
    enterpriseId: String(raw.enterpriseId || '').slice(0, 120),
    domain: String(raw.domain || '').slice(0, 120),
    accessToken: raw.accessToken,
    refreshToken: isCipher(raw.refreshToken) ? raw.refreshToken : '',
    expiresAt: Number.isFinite(Number(raw.expiresAt)) ? Number(raw.expiresAt) : 0,
    models,
    model: models.includes(model) ? model : '',
    picked,
    enabled: bool(raw.enabled, true),
    needsLogin: raw.needsLogin === true,
    cooldownUntil: Number.isFinite(Number(raw.cooldownUntil)) ? Number(raw.cooldownUntil) : 0,
    lastError: String(raw.lastError || '').slice(0, 200),
    addedAt: Number.isFinite(Number(raw.addedAt)) ? Number(raw.addedAt) : 0,
  };
}

/** 把磁盘上那份收成能用的形状：不认识的 id 丢掉、坏字段退回默认。 */
/**
 * 免费源「这家发不发推理档位」的用户声明（2026-11-27 P1）。
 *
 * `sources.mjs` 的静态声明是「已知的」（目前 8 家全是空 = 不发）；用户在这台机器上说不支持/支持哪几档，
 * 存进 free.json 跟着 data 目录走。空集合 = 不声明（回到静态那份），**不是**「声明了不支持」——
 * 免费池没有「声明空」的概念，要停就删掉这条。
 */
function normalizeReasoning(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const efforts = [];
  for (const id of Array.isArray(raw.efforts) ? raw.efforts : []) {
    const eff = String(id || '').trim();
    if (['none', 'low', 'high', 'max'].includes(eff) && !efforts.includes(eff)) efforts.push(eff);
  }
  if (!efforts.length) return undefined;
  const def = efforts.includes(String(raw.defaultEffort || '')) ? String(raw.defaultEffort) : '';
  return def ? { efforts, defaultEffort: def } : { efforts };
}

function normalize(raw) {
  const base = defaults();
  const file = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {
    version: 1,
    enabled: bool(file.enabled, true),
    order: [],
    sources: {},
    model: String(file.model || '').trim().slice(0, 120),
    workbuddy: { ...base.workbuddy },
    updatedAt: String(file.updatedAt || ''),
  };
  // 顺序：只收认识的 id、去重；清单里没写到的补在后面（新增一家时不会因为老文件里没有就漏掉）
  const rawOrder = Array.isArray(file.order) ? file.order : [];
  for (const id of rawOrder) {
    const text = String(id || '').trim();
    if (!findFreeSource(text) || out.order.includes(text)) continue;
    out.order.push(text);
  }
  for (const id of FREE_SOURCE_IDS) if (!out.order.includes(id)) out.order.push(id);

  const rawSources = file.sources && typeof file.sources === 'object' ? file.sources : {};
  for (const source of FREE_SOURCES) {
    const entry = rawSources[source.id];
    if (!entry || typeof entry !== 'object') continue;
    // 没 key 的那家也要留着 —— 「先关掉这家，回头再填 key」是一种正常状态，
    // 旧版这里用 `if (!apiKey) continue` 把它丢了，重启后开关自己又开了。
    const apiKey = String(entry.apiKey || '').trim();
    out.sources[source.id] = {
      apiKey,
      enabled: bool(entry.enabled, true),
      model: String(entry.model || '').trim().slice(0, 120),
      cooldownUntil: Number.isFinite(Number(entry.cooldownUntil)) ? Number(entry.cooldownUntil) : 0,
      lastError: String(entry.lastError || '').slice(0, 200),
      // 「聊天里显示哪些型号」（1.1.7）：没这个字段 = 没配过（全显示）；写了就只显示勾中的。
      // 只认目录里真有的 —— 上游换代后老勾选里剩下的野名字在这里被收掉。
      picked: Array.isArray(entry.picked)
        ? entry.picked.map((id) => String(id || '').trim()).filter((id) => id && source.models.includes(id))
        : undefined,
      // 这家发不发推理档位（2026-11-27 P1）：界面上的声明存这里；没存 = 用 sources.mjs 的静态那份
      reasoning: normalizeReasoning(entry.reasoning),
    };
  }

  const wb = file.workbuddy && typeof file.workbuddy === 'object' ? file.workbuddy : {};
  out.workbuddy = {
    enabled: bool(wb.enabled, false),
    // 账号条目逐个归一：坏字段退回默认、token 只认密文（明文 token 是手改/旧版写的，丢掉等重登）
    accounts: Array.isArray(wb.accounts) ? wb.accounts.slice(0, 8).map(normalizeAccount).filter(Boolean) : [],
    checkin: {
      enabled: bool(wb.checkin?.enabled, true),
      at: /^\d{1,2}:\d{2}$/.test(String(wb.checkin?.at || '')) ? String(wb.checkin.at) : '10:05',
      lastAt: String(wb.checkin?.lastAt || ''),
      lastAccountId: String(wb.checkin?.lastAccountId || ''),
      lastResult: String(wb.checkin?.lastResult || ''),
      lastError: String(wb.checkin?.lastError || '').slice(0, 200),
    },
  };
  return out;
}

export function readFree() {
  try {
    const raw = JSON.parse(readFileSync(freeFile(), 'utf8'));
    return normalize(raw);
  } catch {
    return normalize({});
  }
}

export function writeFree(next) {
  const state = normalize(next);
  state.updatedAt = new Date().toISOString();
  const file = freeFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  // 0.85.3：安装目录被删/被清之后这份还能从 %LOCALAPPDATA% 的镜像补回来（见 core\durable-state.mjs）
  backUp(stateDir(), 'free.json');
  return state;
}

/** 读 → 改 → 写（所有写操作都走它，避免两个页面各写一份把对方抹掉）。 */
export function updateFree(mutate) {
  const state = readFree();
  mutate(state);
  return writeFree(state);
}

/** 存一个源的 key（空串 = 清掉这一家，连"启用"一起关）。 */
export function setSourceKey(id, plain) {
  return updateFree((state) => {
    const text = String(plain || '').trim();
    if (!text) {
      delete state.sources[id];
      return;
    }
    state.sources[id] = {
      ...(state.sources[id] || { enabled: true, model: '', cooldownUntil: 0, lastError: '' }),
      apiKey: cipher.encrypt(text),
      lastError: '',
      cooldownUntil: 0,
    };
  });
}

export function setSourceEnabled(id, enabled) {
  return updateFree((state) => {
    // 还没填 key 的那家也要能先关掉（开关本身是一种偏好，不该要求先有 key）
    if (!state.sources[id]) state.sources[id] = { apiKey: '', enabled: true, model: '', cooldownUntil: 0, lastError: '' };
    state.sources[id].enabled = enabled === true;
  });
}

export function setSourceModel(id, model) {
  return updateFree((state) => {
    const entry = state.sources[id];
    if (!entry) return;
    entry.model = String(model || '').trim().slice(0, 120);
  });
}

/**
 * 「聊天里显示哪些型号」（1.1.7，用户：「这个地方加个勾选，这个地方只显示已经勾选的模型」）。
 *
 * 只收目录里真有的、按目录顺序落盘 —— 勾选列表是**显示用的白名单**，不是"这家能不能用"：
 * 一家关了勾也不影响池子在「自动」时拿它自己的默认型号；要停用这一家请用启用开关。
 * 空数组是合法的（＝一个都不显示），跟"从没配过"（字段不存在＝全显示）是两回事。
 */
export function setSourcePicked(id, models) {
  const def = findFreeSource(id);
  if (!def) return;
  const wanted = (Array.isArray(models) ? models : []).map((m) => String(m || '').trim());
  return updateFree((state) => {
    if (!state.sources[id]) state.sources[id] = { apiKey: '', enabled: true, model: '', cooldownUntil: 0, lastError: '' };
    state.sources[id].picked = def.models.filter((m) => wanted.includes(m));
  });
}

/**
 * 免费源声明档位（2026-11-27 P1）：用户说「这家其实支持 high」就发；传空 = 删掉声明、回到不发。
 * 只收见行四档；默认取 high（在集合里才行），没有 high 就用第一档。
 */
export function setSourceReasoning(id, efforts) {
  if (!findFreeSource(id)) return;
  const wanted = [];
  for (const raw of Array.isArray(efforts) ? efforts : []) {
    const eff = String(raw || '').trim();
    if (['none', 'low', 'high', 'max'].includes(eff) && !wanted.includes(eff)) wanted.push(eff);
  }
  return updateFree((state) => {
    if (!state.sources[id]) state.sources[id] = { apiKey: '', enabled: true, model: '', cooldownUntil: 0, lastError: '' };
    if (!wanted.length) {
      delete state.sources[id].reasoning;
      return;
    }
    state.sources[id].reasoning = { efforts: wanted, defaultEffort: wanted.includes('high') ? 'high' : wanted[0] };
  });
}

/** 上移/下移一家：`delta = -1` 上移，`+1` 下移；到边界就不动。 */
export function moveSource(id, delta) {
  return updateFree((state) => {
    const at = state.order.indexOf(id);
    const to = at + (Number(delta) >= 0 ? 1 : -1);
    if (at < 0 || to < 0 || to >= state.order.length) return;
    [state.order[at], state.order[to]] = [state.order[to], state.order[at]];
  });
}

export function setPoolEnabled(enabled) {
  return updateFree((state) => { state.enabled = enabled === true; });
}

/**
 * 池子挑的型号（0.84.1）：空串 / `auto` = 自动（每家用自己的免费档、账用自己的号），
 * 否则只用**目录里有这个型号**的源和账号 —— 这样聊天里选「kimi-k3.1-pro」就真落到那一家，
 * 而不是像以前那样只能去设置里一个账号一个账号地改。
 */
export function setPoolModel(model) {
  const text = String(model || '').trim().slice(0, 120);
  return updateFree((state) => {
    state.model = text === 'auto' ? '' : text;
  });
}

/** 解出某一家的 key；解不开（换机器/换用户/文件坏了）当作没配，并把原因记在 lastError 上。 */
export function resolveKey(id) {
  const state = readFree();
  const entry = state.sources[id];
  if (!entry?.apiKey) return '';
  const cached = keyCache.get(entry.apiKey);
  if (cached) return cached;
  const got = revealMany([entry.apiKey]).get(entry.apiKey);
  if (typeof got === 'string') return got;
  // 批量那条路解不开：单解一次把真原因取出来（只在这一步慢，正常路径不会走到）
  try {
    const plain = cipher.decrypt(entry.apiKey);
    if (keyCache.size > 32) keyCache.clear();
    keyCache.set(entry.apiKey, plain);
    return plain;
  } catch (error) {
    updateFree((next) => {
      const target = next.sources[id];
      if (target) target.lastError = `key 解不开：${error?.message || error}`;
    });
    return '';
  }
}

/** 某一家刚失败：记原因 + 进冷却（401/403 冷久一点，其它冷 10 分钟）。 */
export function recordSourceFailure(id, message, status = 0) {
  const auth = status === 401 || status === 403;
  return updateFree((state) => {
    const entry = state.sources[id];
    if (!entry) return;
    entry.lastError = String(message || '').slice(0, 200);
    entry.cooldownUntil = Date.now() + (auth ? COOLDOWN_AUTH_MS : COOLDOWN_BUSY_MS);
  });
}

/** 某一家刚成功：清掉错误与冷却。 */
export function recordSourceSuccess(id) {
  return updateFree((state) => {
    const entry = state.sources[id];
    if (!entry) return;
    entry.lastError = '';
    entry.cooldownUntil = 0;
  });
}

function mask(key) {
  const text = String(key || '');
  if (!text) return '';
  return text.length <= 8 ? '****' : `${text.slice(0, 4)}…${text.slice(-4)}`;
}

/**
 * 界面要的那份（**不含明文 key**）：每家的状态、打码 key、当前型号、冷却到什么时候。
 * key 解不开的也照实标出来，别让人以为"配过了"。
 */
export function freeView() {
  const state = readFree();
  const now = Date.now();
  // 这一页要打码 key，就得把明文解出来；一次解全部（0.84.5），别每家各起一个 PowerShell。
  const sealed = state.order.map((id) => state.sources[id]?.apiKey || '');
  const plain = revealMany(sealed);
  const sources = state.order.map((id) => {
    const def = findFreeSource(id);
    const entry = state.sources[id];
    let keyMasked = '';
    let keyBroken = false;
    if (entry?.apiKey) {
      const clear = plain.get(entry.apiKey);
      if (typeof clear === 'string') keyMasked = mask(clear);
      else keyBroken = true; // 解不开（换机器/换用户/文件被改）：照实标，别让人以为"配过了"
    }
    return {
      id,
      label: def.label,
      baseUrl: def.baseUrl,
      models: def.models,
      keyPage: def.keyPage,
      freeNote: def.freeNote,
      hasKey: Boolean(entry?.apiKey) && !keyBroken,
      keyBroken,
      keyMasked,
      enabled: bool(entry?.enabled, true),
      model: entry?.model || '',
      /** 聊天里显示哪些型号（1.1.7）：null = 没配过（全显示）；数组 = 只显示勾中的 */
      picked: Array.isArray(entry?.picked) ? entry.picked : null,
      /** 用户给这家声明的推理档位（null = 用 sources.mjs 的静态那份；空数组不落盘） */
      reasoning: entry?.reasoning || null,
      cooling: Number(entry?.cooldownUntil || 0) > now,
      cooldownUntil: Number(entry?.cooldownUntil || 0),
      lastError: entry?.lastError || '',
    };
  });
  return {
    enabled: state.enabled,
    order: state.order,
    sources,
    /** 池子挑的型号：'' = 自动（每家自己挑），否则只用有这个型号的源/账号 */
    model: state.model || '',
    ready: sources.filter((s) => s.hasKey && s.enabled).length,
    workbuddy: {
      enabled: state.workbuddy.enabled,
      accounts: state.workbuddy.accounts.length,
      checkin: state.workbuddy.checkin,
    },
    updatedAt: state.updatedAt,
    file: freeFile(),
  };
}

/** 这家现在能不能用：有 key、启用、不在冷却（冷却里的由池子在"全冷却"时兜底挑最早恢复的）。 */
export function isReady(source, now = Date.now()) {
  if (!source.hasKey || !source.enabled) return false;
  return !(source.cooldownUntil > now);
}

export { COOLDOWN_AUTH_MS, COOLDOWN_BUSY_MS };
