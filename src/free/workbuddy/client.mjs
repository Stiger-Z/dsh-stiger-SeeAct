/**
 * client.mjs —— WorkBuddy 账号渠道的上游客户端（0.82.0）。
 *
 * 只做「跟上游说话」：登录、续期、模型目录、签到，以及给 `provider.mjs` 拼一份
 * 能直接发的 chat 配置。**不碰落盘**（落盘在 accounts.mjs）—— 这样单测可以只起一个
 * 假服务器就把整条链路跑通，不用碰真账号。
 *
 * 端点与请求头口径来自两份长期在用的插件（dsh-connect-workbuddy 5.24 / dsh-xdpool 2.7）
 * 的实测记录：
 *   - 登录：POST /v2/plugin/auth/state?platform=workbuddy-ai → {state, authUrl}
 *     用户在浏览器里登完，插件轮询 /v2/plugin/auth/token?state=… 换 token，
 *     再 /v2/plugin/login/account?state=… 取昵称/企业/uid；
 *   - 续期：POST /v2/plugin/auth/token/refresh（X-Refresh-Token 头）；
 *   - 目录：GET /v3/config（data.models[] + data.agents[].models[]）；
 *   - 对话：POST <chatBase>/v2/chat/completions，标准 OpenAI SSE；
 *   - 签到：POST /v2/billing/meter/checkin-activity-status 与 …/daily-checkin。
 *
 * 纪律：**不打印/不存明文 token**；错误里只带状态码与上游 message。
 */

import { randomUUID } from 'node:crypto';

export class WbError extends Error {
  constructor(message, { status = 0, code = 0 } = {}) {
    super(message);
    this.name = 'WbError';
    this.status = status;
    this.code = code;
  }
}

/** token 还没准备好 / 账号信息还没准备好：这不是错误，是"继续等"。 */
export const CODE_TOKEN_NOT_READY = 11217;
export const CODE_ACCOUNT_NOT_READY = 12151;

const REQUEST_TIMEOUT_MS = 30_000;

/** 带超时 + 可被调用方中止的 fetch；网络错统一翻成 WbError（别把 fetch 的原始英文抛给界面）。 */
async function call(method, url, { headers, body, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const own = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, own]) : own;
  let response;
  try {
    response = await fetch(url, { method, headers, body, signal: combined });
  } catch (error) {
    if (signal?.aborted) throw new WbError('已取消');
    throw new WbError(`连不上 WorkBuddy（${new URL(url).host}）：${error?.message || error}`);
  }
  let json = null;
  const text = await response.text().catch(() => '');
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 上游偶尔回纯文本错误 */
  }
  return { status: response.status, ok: response.ok, json, text };
}

/** 所有请求共用的身份头：伪造成 WorkBuddy 桌面端自己（上游按这几项认客户端）。 */
function commonHeaders(product) {
  return {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: product.endpoint,
    Referer: `${product.endpoint}/`,
    'User-Agent': product.userAgent,
  };
}

/** 需要登录态的请求头：token + 用户/企业/域 + 产品码。 */
export function authHeaders(product, credential) {
  const headers = {
    ...commonHeaders(product),
    'X-Domain': credential.domain || product.domain,
    Authorization: `Bearer ${credential.accessToken}`,
    'X-Product': 'SaaS',
    'X-Product-Code': product.productCode,
  };
  headers[credential.uid ? 'X-User-Id' : 'X-No-User-Id'] = credential.uid || '1';
  headers[credential.enterpriseId ? 'X-Enterprise-Id' : 'X-No-Enterprise-Id'] = credential.enterpriseId || '1';
  return headers;
}

function envelope(json) {
  const body = json && typeof json === 'object' ? json : {};
  return {
    code: typeof body.code === 'number' ? body.code : 0,
    message: typeof body.message === 'string' ? body.message : '',
    data: body.data && typeof body.data === 'object' ? body.data : undefined,
  };
}

function str(record, key) {
  const value = record?.[key];
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function num(record, key) {
  const value = record?.[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value);
  return undefined;
}

/** JWT 里取个字段，取不到给空串（token 不是 JWT 时上游也可能正常工作，别在这里抛）。 */
function jwtField(token, key) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return '';
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const value = payload?.[key];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

/** 过期时刻统一成毫秒：上游给绝对时间（秒或毫秒）或 expiresIn 秒，三种都收。 */
function expiryMs(tokenData, accessToken) {
  const absolute = str(tokenData, 'expiresAt');
  if (absolute) {
    const asNumber = /^\d+$/.test(absolute) ? Number(absolute) : Date.parse(absolute);
    if (Number.isFinite(asNumber)) return asNumber > 1e12 ? asNumber : asNumber * 1e3;
  }
  const relative = num(tokenData, 'expiresIn');
  if (relative !== undefined) {
    const issuedAt = Number(jwtPayloadNumber(accessToken, 'iat'));
    return (Number.isFinite(issuedAt) ? issuedAt * 1000 : Date.now()) + relative * 1000;
  }
  const exp = Number(jwtPayloadNumber(accessToken, 'exp'));
  return Number.isFinite(exp) ? exp * 1000 : 0;
}

function jwtPayloadNumber(token, key) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload?.[key] === 'number' ? payload[key] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 第一步：申请一个登录会话。
 * @returns {Promise<{state:string, authUrl:string}>} authUrl 要给用户用浏览器打开。
 */
export async function startLogin(product, { fetcher = fetch, signal } = {}) {
  const url = `${product.endpoint}/v2/plugin/auth/state?platform=${encodeURIComponent('workbuddy-ai')}`;
  const headers = {
    'X-Domain': product.domain,
    'X-No-Authorization': 'true',
    'X-No-User-Id': 'true',
    'X-No-Enterprise-Id': 'true',
    'X-No-Department-Info': 'true',
    'User-Agent': product.userAgent,
  };
  const { status, json, text } = await callWith(fetcher, 'POST', url, { headers, signal, timeoutMs: 15_000 });
  const { code, message, data } = envelope(json);
  if (status !== 200) throw new WbError(`申请登录失败（HTTP ${status}）：${message || text.slice(0, 120)}`, { status, code });
  const state = str(data, 'state');
  const authUrl = str(data, 'authUrl');
  if (!state) throw new WbError(`上游没给登录 state：${text.slice(0, 160)}`);
  if (!authUrl) throw new WbError(`上游没给登录地址：${text.slice(0, 160)}`);
  return { state, authUrl };
}

/**
 * 第二步之一：拿 token（用户还没登完时回 `{status:'pending'}`，别当成错误）。
 * @returns {Promise<{status:'pending'}|{status:'ready', credential:object}>}
 */
export async function pollToken(product, state, { fetcher = fetch, signal } = {}) {
  const url = `${product.endpoint}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`;
  const headers = { 'X-No-Authorization': 'true', 'User-Agent': product.userAgent };
  const { status, json, text } = await callWith(fetcher, 'GET', url, { headers, signal });
  const { code, message, data } = envelope(json);
  if (status === 200 && data) {
    const accessToken = str(data, 'accessToken');
    if (!accessToken) throw new WbError('上游的 token 响应里没有 accessToken');
    return {
      status: 'ready',
      credential: {
        accessToken,
        refreshToken: str(data, 'refreshToken'),
        expiresAt: expiryMs(data, accessToken),
        domain: str(data, 'domain') || product.domain,
        uid: '',
        nickname: '',
        enterpriseId: '',
      },
    };
  }
  if (status === 200 || code === CODE_TOKEN_NOT_READY) return { status: 'pending' };
  throw new WbError(`登录拿到 token 失败（HTTP ${status}，code ${code}）：${message || text.slice(0, 120)}`, { status, code });
}

/**
 * 第二步之二：补账号信息（昵称/uid/企业），失败不影响能不能聊天 —— 只影响界面好不好看。
 * @returns {Promise<{status:'pending'}|{status:'ready', account:object}>}
 */
export async function pollAccount(product, state, credential, { fetcher = fetch, signal } = {}) {
  const url = `${product.endpoint}/v2/plugin/login/account?state=${encodeURIComponent(state)}`;
  const headers = {
    'X-Domain': credential.domain || product.domain,
    Authorization: `Bearer ${credential.accessToken}`,
    'X-No-User-Id': 'true',
    'X-No-Enterprise-Id': 'true',
    'User-Agent': product.userAgent,
  };
  const { status, json, text } = await callWith(fetcher, 'GET', url, { headers, signal });
  const { code, message, data } = envelope(json);
  if (status === 200 && data) {
    return {
      status: 'ready',
      account: {
        uid: str(data, 'uid') || jwtField(credential.accessToken, 'sub'),
        nickname: str(data, 'nickname'),
        enterpriseId: str(data, 'enterpriseId'),
        accountType: str(data, 'type') || 'personal',
      },
    };
  }
  if (status === 200 || code === CODE_ACCOUNT_NOT_READY) return { status: 'pending' };
  throw new WbError(`登录拿到账号信息失败（HTTP ${status}，code ${code}）：${message || text.slice(0, 120)}`, { status, code });
}

/** 续期：refresh_token 失效时抛 WbError（调用方据此让用户重登，而不是反复重试）。 */
export async function refreshCredential(product, credential, { fetcher = fetch, signal } = {}) {
  if (!credential.refreshToken) throw new WbError('这个账号没有 refresh_token，需要重新登录', { status: 401 });
  const url = `${product.endpoint}/v2/plugin/auth/token/refresh`;
  const headers = {
    ...commonHeaders(product),
    'X-Domain': credential.domain || product.domain,
    Authorization: `Bearer ${credential.accessToken}`,
    'X-Refresh-Token': credential.refreshToken,
    // 上游按这个值区分"谁来续期"；插件与桌面端用的都是 workbuddy。
    'X-Auth-Refresh-Source': 'workbuddy',
  };
  if (credential.enterpriseId) headers['X-Enterprise-Id'] = credential.enterpriseId;
  const { status, json, text } = await callWith(fetcher, 'POST', url, { headers, signal });
  const { code, message, data } = envelope(json);
  if (status !== 200 || !data) {
    const expired = status === 401 || status === 403 || /expired|invalid/i.test(message);
    throw new WbError(
      expired ? '登录已失效：这个账号需要重新登录' : `续期失败（HTTP ${status}，code ${code}）：${message || text.slice(0, 120)}`,
      { status, code },
    );
  }
  const accessToken = str(data, 'accessToken');
  if (!accessToken) throw new WbError('续期响应里没有 accessToken');
  return {
    ...credential,
    accessToken,
    refreshToken: str(data, 'refreshToken') || credential.refreshToken,
    expiresAt: expiryMs(data, accessToken),
    domain: str(data, 'domain') || credential.domain,
  };
}

/**
 * 模型目录：拿 `/v3/config` 里 App 自己下发的那份清单。
 * 只挑**能对话**的（跟上游判据一致）：排除自动别名与生图/补全这类非对话模型。
 * 拿不到就抛 —— 没有型号没法发请求，静默用猜的型号只会得到 400。
 */
export async function fetchCatalog(product, credential, { fetcher = fetch, signal } = {}) {
  const url = `${product.endpoint}/v3/config`;
  const { status, json, text } = await callWith(fetcher, 'GET', url, {
    headers: authHeaders(product, credential),
    signal,
  });
  const { data } = envelope(json);
  if (status !== 200 || !data) {
    throw new WbError(`读模型目录失败（HTTP ${status}）：${text.slice(0, 120)}`, { status });
  }
  const meta = new Map();
  for (const item of Array.isArray(data.models) ? data.models : []) {
    if (item && typeof item === 'object' && typeof item.id === 'string') meta.set(item.id, item);
  }
  const ids = [];
  const push = (id) => {
    if (typeof id !== 'string' || !id || id === 'auto' || id === 'default') return;
    if (ids.includes(id)) return;
    if (id.startsWith('nes-') || id.startsWith('completion-') || id.startsWith('codewise-')) return;
    const info = meta.get(id);
    if (info?.supportsExtra === true) return;
    if (Array.isArray(info?.tags) && info.tags.includes('text-to-image')) return;
    ids.push(id);
  };
  // 优先取 agent 白名单（App 里那个 "cli" agent 的清单才是用户真正能选的）
  for (const wanted of ['cli', 'craft']) {
    const agent = (Array.isArray(data.agents) ? data.agents : []).find((item) => item?.name === wanted);
    if (agent && Array.isArray(agent.models)) {
      for (const id of agent.models) push(id);
      if (ids.length) break;
    }
  }
  if (!ids.length) for (const id of meta.keys()) push(id);
  if (!ids.length) throw new WbError('上游的模型目录是空的 —— 稍后重试，或改用国内/国际另一个区的账号');
  return ids.map((id) => ({
    id,
    name: typeof meta.get(id)?.name === 'string' && meta.get(id).name ? meta.get(id).name : id,
    supportsImages: meta.get(id)?.supportsImages === true,
    // 2026-11-27：目录里带推理档位就一起收回来（DSH 官方 dsh-connect-workbuddy 就是从 `/v3/config`
    // 的 `reasoning.supportedEfforts / defaultEffort / canDisableThinking` 拿的）。
    // 解析不出就 undefined —— 未知和「不支持」必须分开，未知的照旧走兜底四档。
    reasoning: parseReasoning(meta.get(id) || {}),
  }));
}

/** 见行界面只认这四档；上游多出来的档名折叠到最近的（不做跨厂商词汇表，只做「能不能表达」）。 */
const EFFORT_FOLD = {
  off: 'none', none: 'none', disabled: 'none',
  minimal: 'low', low: 'low',
  medium: 'high', high: 'high', default: 'high',
  xhigh: 'max', 'x-high': 'max', max: 'max', maximum: 'max',
};

function foldEffort(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return EFFORT_FOLD[text] || '';
}

/**
 * 目录里的 reasoning 声明 → 见行能力表的一条（2026-11-27）。
 *
 * 两个坑都照 xdpool 的口径处理：
 *   ① 上游有的版本只给 `effort`（单值），没给 `supportedEfforts` —— **单值 = 默认档，不是唯一档**，
 *      展开成可见的档位集合（canDisableThinking 为真才带 none），默认用它；
 *   ② 字段非法/拿不到就返回 undefined（未知 = 走兜底），别降级成「不支持」把菜单藏了。
 */
function parseReasoning(info) {
  const raw = info && typeof info === 'object' ? info : {};
  const r = raw.reasoning && typeof raw.reasoning === 'object' ? raw.reasoning : raw;
  const plural = r.supportedEfforts ?? r.supported_efforts;
  const efforts = [];
  if (Array.isArray(plural)) {
    for (const item of plural) {
      const name = item && typeof item === 'object'
        ? (item.id ?? item.value ?? item.name)
        : item;
      const id = foldEffort(name);
      if (id && !efforts.includes(id)) efforts.push(id);
    }
  }
  const singular = foldEffort(r.effort ?? r.defaultEffort ?? r.default_effort);
  if (!efforts.length) {
    if (!singular) return undefined;
    // 单值：只说明「默认档」，不是「只有这一档」—— 展开成它周围能用的集合
    const canDisable = r.canDisableThinking === true || r.can_disable_thinking === true;
    const ladder = ['none', 'low', 'high', 'max'].filter((id) => canDisable || id !== 'none');
    return { efforts: ladder, defaultEffort: singular, canDisable: ladder.includes('none'), field: 'reasoning_effort', source: 'declared' };
  }
  const canDisable = r.canDisableThinking === true || r.can_disable_thinking === true;
  return {
    efforts,
    defaultEffort: efforts.includes(singular) ? singular : '',
    canDisable: efforts.includes('none') && (canDisable || r.canDisableThinking === undefined),
    field: 'reasoning_effort',
    source: 'declared',
  };
}

/** 今天签到过没有（只读，不发写请求）。 */
export async function checkinStatus(product, credential, { fetcher = fetch, signal } = {}) {
  if (!product.checkin) return { supported: false, checkedIn: false };
  const url = `${product.endpoint}/v2/billing/meter/checkin-activity-status`;
  const { status, json, text } = await callWith(fetcher, 'POST', url, {
    headers: { ...authHeaders(product, credential), 'Content-Type': 'application/json' },
    body: '{}',
    signal,
  });
  const { code, message, data } = envelope(json);
  if (status !== 200) throw new WbError(`读签到状态失败（HTTP ${status}）：${message || text.slice(0, 120)}`, { status, code });
  // 上游字段名各版本见过 checkedIn / checkin / signed；认得出哪个用哪个，认不出当"没签"
  const flag = data?.checkedIn ?? data?.checkin ?? data?.signed ?? data?.isCheckin;
  return { supported: true, checkedIn: flag === true, data };
}

/** 领取今天的签到积分（写操作；只能由用户点一下触发，不做定时自动签）。 */
export async function claimCheckin(product, credential, { fetcher = fetch, signal } = {}) {
  if (!product.checkin) throw new WbError('国际版没有签到');
  const url = `${product.endpoint}/v2/billing/meter/daily-checkin`;
  const { status, json, text } = await callWith(fetcher, 'POST', url, {
    headers: { ...authHeaders(product, credential), 'Content-Type': 'application/json' },
    body: '{}',
    signal,
  });
  const { code, message, data } = envelope(json);
  if (status !== 200 || code !== 0) {
    throw new WbError(`签到失败（HTTP ${status}，code ${code}）：${message || text.slice(0, 120)}`, { status, code });
  }
  return { credit: num(data, 'credit'), streakDays: num(data, 'streak_days'), isStreakDay: data?.is_streak_day === true };
}

/**
 * 聊天身份头（1.1.14）：对齐 dsh-connect-workbuddy 5.31.2 的 `chatHeaders`（balanced 档）。
 *
 * 为什么改这一处：2026-11-24 17:11–17:15 现场，同一条 token、同一台机器，
 * 目录 `/v3/config` 200 而 `/v2/chat/completions` 连吃三次 openresty HTML 401；
 * 事后用同一 token 手工打聊天又 200 —— 说明不是登录失效，而是**聊天这一跳被边缘层挑中**。
 * 参照插件在同一上游长期可用的形状是：UA 跟客户端版本一致、`X-IDE-Name/Type/Version`
 * 与 `X-Product` 同值、带 `X-Agent-Purpose` / `X-CodeBuddy-Request` / `Accept-Language`，
 * 外加会话三连头（CN 侧今天不强制，但两条路径都不缺它，缺了只会让同一 token 看起来像两种客户端）。
 *
 * 只加在**聊天**这一跳：目录/续期/签到目前都通，别为了统一把已经好的路径也改掉。
 */
function chatIdentityHeaders() {
  const id = () => randomUUID();
  const conversationRequestId = id();
  return {
    'User-Agent': 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0',
    'X-CodeBuddy-Request': '1',
    'Accept-Language': 'zh-CN',
    'X-Product': 'WorkBuddy',
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': '5.8.3',
    'X-Conversation-ID': id(),
    'X-Conversation-Request-ID': conversationRequestId,
    'X-Root-Request-ID': conversationRequestId,
    'X-Conversation-Message-ID': id(),
  };
}

/**
 * 拼一份可以直接交给 `provider.mjs` 的配置：baseUrl 到 `/v2` 为止，
 * provider 自己会补 `/chat/completions`，于是落到 `/v2/chat/completions`。
 *
 * ⚠ 聊天这一跳**不能带 `Authorization: <原 token>`**（1.1.14 实测）：`copilot.tencent.com`
 * 的 APISIX 只认 `authorization: Bearer <jwt>`；多一条不带 Bearer 的同名头就是 openresty
 * 的 HTML 401。目录/续期/签到在 `www.codebuddy.cn`，那边认原 token，所以 `authHeaders` 原样保留。
 */
export function chatConfig(product, credential, model) {
  const { Authorization: _unauthorized, ...identity } = authHeaders(product, credential);
  return {
    baseUrl: `${product.chatBase}/v2`,
    apiKey: credential.accessToken,
    model,
    headers: {
      ...identity,
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
      ...chatIdentityHeaders(),
    },
  };
}

/**
 * 测试缝：`call` 用的是全局 fetch；单测起假服务器时用 `fetcher` 参数传进来，
 * 这里包一层让所有函数都能用同一个 fetcher。
 */
async function callWith(fetcher, method, url, options) {
  if (!fetcher || fetcher === globalThis.fetch) return call(method, url, options);
  // 自定义 fetcher：只按 (url, init) 形状调用，超时仍由它自己决定
  const own = AbortSignal.timeout(options.timeoutMs || REQUEST_TIMEOUT_MS);
  const combined = options.signal ? AbortSignal.any([options.signal, own]) : own;
  let response;
  try {
    response = await fetcher(url, { method, headers: options.headers, body: options.body, signal: combined });
  } catch (error) {
    if (options.signal?.aborted) throw new WbError('已取消');
    throw new WbError(`连不上 WorkBuddy：${error?.message || error}`);
  }
  let json = null;
  const text = await response.text().catch(() => '');
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* */
  }
  return { status: response.status, ok: response.ok, json, text };
}

/** 台架用（tools\selftest-effort.mjs）：目录 reasoning 的归一逻辑单独可测，不用起网络。 */
export const __internal = { parseReasoning };
