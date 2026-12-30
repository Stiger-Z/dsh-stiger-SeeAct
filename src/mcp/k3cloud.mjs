/**
 * k3cloud.mjs —— 直接问金蝶要「有哪些账套」「这组凭据能不能登录」（0.41.0）。
 *
 * 为什么要有这一层：环境配置界面要在**保存之前**就回答两个问题 ——
 *   「这台服务器上选哪个账套？」「应用 Id / 密钥 / 用户名对不对？」
 * 以前这两个问题只能靠 `erp test`：它把整条 MCP server 起起来、列一遍工具，既慢，
 * 而且账号密码错了它也只会说「起不来」。金蝶这两个 WebAPI 本来就允许直接问：
 *
 *   · `Account.AccountService.GetDataCenterList` —— **免登录**，只要服务地址，
 *     返回该服务器下的账套（Id / 编号 / 名称 / 认证方式）；
 *   · `AuthService.LoginByAppSecret` —— 用账套 + 集成用户 + 应用 Id/密钥换一个会话，
 *     成功时回 `LoginResultType: 1` 和 `Context.DataCenterName / UserName`。
 *
 * 两条都**只读、不改任何业务数据**：登录只建会话，不碰单据。
 * 凭据只在内存里用完即丢（不落盘、不进日志、不进错误信息）。
 *
 * 只在 127.0.0.1 的本地界面服务里被调用；服务地址由用户自己填 —— 这是**用户自己的机器**，
 * 与「外部 MCP」允许填任意命令/地址是同一档信任。仍然只认 http/https。
 */

const GET_DATACENTERS_API = 'Kingdee.BOS.ServiceFacade.ServicesStub.Account.AccountService.GetDataCenterList.common.kdsvc';
const LOGIN_BY_APP_SECRET_API = 'Kingdee.BOS.WebApi.ServicesStub.AuthService.LoginByAppSecret.common.kdsvc';
const LOGIN_BY_PASSWORD_API = 'Kingdee.BOS.WebApi.ServicesStub.AuthService.ValidateUser.common.kdsvc';
const FORM_SERVICE = 'Kingdee.BOS.WebApi.ServicesStub.DynamicFormService';

/** 查询结果的默认/上限（金蝶 ExecuteBillQuery 的 Limit 是「最多取多少行」，一次别贪）。 */
export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 2000;

/** 金蝶会话默认活 20 分钟（客户端同口径）。到点前主动重登，别等业务调用失败再来一次。 */
export const SESSION_LIFETIME_MS = 20 * 60_000;

/**
 * 把用户填的服务地址收敛成 `<协议>://<主机>/K3Cloud/`。
 *
 * 三种常见写法都要认（客户现场三种都出现过）：
 *   `http://127.0.0.1` / `http://127.0.0.1/K3Cloud` / `http://127.0.0.1/k3cloud/`
 * 没写协议时补 `http://`（内网部署居多）；别的协议直接拒，不去猜。
 */
export function k3cloudBase(serverUrl) {
  let text = String(serverUrl ?? '').trim();
  if (!text) throw new Error('先填服务地址（金蝶 WebAPI 地址，末尾是 /K3Cloud/）');
  if (!/^https?:\/\//i.test(text)) {
    if (/^[A-Za-z0-9.-]+(?::\d+)?(?:\/|$)/.test(text)) text = `http://${text}`;
    else throw new Error(`服务地址要以 http:// 或 https:// 开头：${text}`);
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`服务地址看不懂：${text}`);
  }
  let path = url.pathname.replace(/\/+$/, '');
  if (!/\/k3cloud$/i.test(path)) path += '/K3Cloud';
  url.pathname = `${path}/`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function endpoint(base, service) {
  return `${base.replace(/\/+$/, '')}/${service}`;
}

/** 把 Node 的网络错误翻译成用户能照着改的一句话；认不出的原样带码回去，方便查。 */
const NET_REASONS = {
  ECONNREFUSED: '端口没开，或金蝶服务没起',
  ENOTFOUND: '找不到这个主机（地址或 DNS 不对）',
  EAI_AGAIN: '域名解析超时',
  ETIMEDOUT: '连接超时',
  EHOSTUNREACH: '主机不可达',
  ENETUNREACH: '网络不可达',
  UND_ERR_CONNECT_TIMEOUT: '连接超时',
  CERT_HAS_EXPIRED: 'HTTPS 证书过期',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'HTTPS 证书是自签的',
};

function netReason(error) {
  const code = error?.cause?.code || error?.cause?.errors?.[0]?.code || error?.code || '';
  if (code && NET_REASONS[code]) return `${NET_REASONS[code]}（${code}）`;
  if (code) return `网络错误（${code}）`;
  const text = error?.cause?.message || error?.message || String(error);
  if (/bad port/i.test(text)) return '这个端口号不允许访问';
  return text;
}

/**
 * POST 一个 JSON 报文，**把 HTTP 状态和 Set-Cookie 一起拿回来**（0.46.0 起要管会话）。
 *
 * 分两层：本函数只管「发出去、把回执原样带回来」，要不要当失败由调用方判 ——
 * 因为业务接口回 401 = 会话丢了（该重登重放），而登录接口回 401 = 凭据不对，两者处置不同。
 *
 * `label` 是给人看的地址（服务根），错误里不带那串 200 字的 .kdsvc 端点。
 * `sessionId` 给了就带上 `Cookie: kdservice-sessionid=<id>`（金蝶的会话就是这么传的）。
 */
async function postRaw(url, payload, timeoutMs, label, sessionId = '') {
  const where = label || url;
  const headers = { 'content-type': 'application/json' };
  if (sessionId) headers.cookie = `kdservice-sessionid=${sessionId}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? `超过 ${Math.round(timeoutMs / 1000)} 秒没应答`
      : netReason(error);
    throw new Error(`连不上 ${where} —— ${reason}。检查地址和网络`);
  }
  const text = await res.text();
  // `getSetCookie()` 是 Node 18.17+ 的标准接口；老运行时退回落单条头（够用：金蝶只发一条会话 cookie）。
  const setCookie = res.headers.getSetCookie
    ? res.headers.getSetCookie().join('\n')
    : (res.headers.get('set-cookie') || '');
  return { status: res.status, ok: res.ok, text, setCookie };
}

/** POST 一个 JSON 报文；网络错误、非 2xx、非 JSON 都转成能照着改的中文。 */
async function postJson(url, payload, timeoutMs, label) {
  const where = label || url;
  const out = await postRaw(url, payload, timeoutMs, label);
  if (!out.ok) throw new Error(`服务地址回了 HTTP ${out.status}（${where}）`);
  try {
    return JSON.parse(out.text);
  } catch {
    throw new Error(`服务地址回来的不是金蝶接口的 JSON（可能少了 /K3Cloud/，或这个地址不是 WebAPI）：${out.text.slice(0, 120)}`);
  }
}

/** 金蝶的账套条目 → 界面要的形状（只留用得到的四个字段）。 */
export function mapAccount(item) {
  const methods = Array.isArray(item?.AuthenticationMethods)
    ? item.AuthenticationMethods.map((one) => String(one?.Name ?? '').trim()).filter(Boolean)
    : [];
  return {
    id: String(item?.Id ?? '').trim(),
    number: String(item?.Number ?? '').trim(),
    name: String(item?.Name ?? '').trim(),
    auth: methods,
  };
}

/**
 * 读这台服务器上的账套列表（免登录）。
 * @returns {Promise<{serverUrl:string, accounts:Array<{id:string,number:string,name:string,auth:string[]}>}>}
 */
export async function listDataCenters({ serverUrl, timeoutMs = 8000 } = {}) {
  const base = k3cloudBase(serverUrl);
  const raw = await postJson(endpoint(base, GET_DATACENTERS_API), {}, timeoutMs, base);
  if (!Array.isArray(raw)) {
    throw new Error(`这个地址没有回账套列表（金蝶原话：${JSON.stringify(raw).slice(0, 120)}）`);
  }
  const accounts = raw.map(mapAccount).filter((one) => one.id);
  if (!accounts.length) throw new Error('金蝶回了空列表 —— 这台服务器上还没有账套');
  return { serverUrl: base, accounts };
}

/**
 * 用「应用 Id + 应用密钥」登录一次，验凭据对不对（只建会话，不改业务数据）。
 * 凭据不出这个进程；失败时把金蝶原话带回去，界面照原样显示。
 * @returns {Promise<{ok:true, serverUrl:string, acctName:string, userName:string, userId:number|string|null}>}
 */
export async function loginByAppSecret({
  serverUrl,
  acctId,
  user,
  appId,
  secret,
  lcid = 2052,
  timeoutMs = 10000,
} = {}) {
  const missing = [];
  if (!String(acctId ?? '').trim()) missing.push('账套');
  if (!String(user ?? '').trim()) missing.push('用户名');
  if (!String(appId ?? '').trim()) missing.push('应用 Id');
  if (!String(secret ?? '')) missing.push('应用密钥');
  if (missing.length) throw new Error(`还缺：${missing.join('、')}`);
  const base = k3cloudBase(serverUrl);
  const raw = await postJson(endpoint(base, LOGIN_BY_APP_SECRET_API), {
    acctID: String(acctId).trim(),
    username: String(user).trim(),
    appId: String(appId).trim(),
    appSecret: String(secret),
    lcid: Number(lcid) || 2052,
  }, timeoutMs, base);
  const type = Number(raw?.LoginResultType);
  if (type !== 1) {
    const message = String(raw?.Message ?? '').trim();
    throw new Error(message ? `登录没通过：${message}` : '登录没通过（金蝶没说是为什么）');
  }
  const context = raw?.Context ?? {};
  return {
    ok: true,
    serverUrl: base,
    acctName: String(context.DataCenterName ?? ''),
    userName: String(context.UserName ?? ''),
    userId: context.UserId ?? null,
  };
}

/**
 * 用「金蝶账号 + 登录口令」登录一次（0.46.0）—— 和客户端登录同一套凭据，
 * 不需要在「第三方系统登录授权」里申请应用 Id / 应用密钥。
 *
 * 参数形状按 2026-11-16 对真机（`http://localhost/k3cloud`）实测：
 * `ValidateUser` 收的是**一个对象**（`acctID / username / password / lcid`），
 * 不是数组 —— 传数组会被金蝶当成「一个 JSON 字符串」然后报
 * `Additional text found in JSON string after finishing deserializing object`。
 *
 * @returns {Promise<{ok:true, serverUrl:string, acctName:string, userName:string, userId:number|string|null}>}
 */
export async function loginByPassword({
  serverUrl,
  acctId,
  user,
  password,
  lcid = 2052,
  timeoutMs = 10000,
} = {}) {
  const missing = [];
  if (!String(acctId ?? '').trim()) missing.push('账套');
  if (!String(user ?? '').trim()) missing.push('用户名');
  if (!String(password ?? '')) missing.push('登录口令');
  if (missing.length) throw new Error(`还缺：${missing.join('、')}`);
  const session = createK3Session({
    serverUrl,
    acctId,
    user,
    loginType: 'password',
    secret: password,
    lcid,
    loginTimeoutMs: timeoutMs,
  });
  const info = await session.login();
  return {
    ok: true,
    serverUrl: info.serverUrl,
    acctName: info.acctName,
    userName: info.userName,
    userId: info.userId,
  };
}

/* ------------------------------------------------------------------ *
 * 会话（0.46.0）：登录一次，后面带着会话问业务接口
 *
 * 金蝶 WebAPI 分两类接口，**报文形状不一样**，这是现场最容易踩的一脚：
 *   · `AuthService.*`（登录）：body 直接是**一个带名字段的对象**；
 *   · `DynamicFormService.*`（查/看/改单据）：body 是信封
 *     `{format:1, useragent, rid:'', parameters:[…], timestamp:'', v:'1.0'}`，
 *     方法参数按位置塞进 `parameters` 数组。
 * 两种形状都按 2026-11-16 对真机实测过（错的形状会被金蝶当场回 500 反序列化错误）。
 *
 * 会话怎么带：登录回执的 `Set-Cookie` 里那条 `kdservice-sessionid`（拿不到就退回落体
 * 里的 `KDSVCSessionId`），之后每次请求放 `Cookie: kdservice-sessionid=<id>`。
 * 会话丢了（HTTP 401 / 金蝶说「会话信息已丢失」）→ **重登一次、把这次调用重放一次**，
 * 只重放一次，再失败就把原话说给人，绝不静默重试到天荒地老。
 * ------------------------------------------------------------------ */

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** 金蝶的会话 id：优先 Set-Cookie，拿不到再看落体的 KDSVCSessionId。 */
function pickSession(setCookie, body) {
  const text = String(setCookie ?? '');
  const match = /kdservice-sessionid=([^;\s]+)/i.exec(text);
  if (match) return decodeURIComponent(match[1]);
  return String(body?.KDSVCSessionId ?? '').trim();
}

/** DynamicFormService 的信封（照 EDI 那份 `KingdeeProtocol.BuildEnvelope` 的形状）。 */
function envelope(parameters) {
  return { format: 1, useragent: 'SeeAct', rid: '', parameters, timestamp: '', v: '1.0' };
}

/** 会话是不是丢了：金蝶两种说法（HTTP 401 由调用方先判）。 */
function isSessionLost(msgCode, message) {
  const text = String(message ?? '');
  if (/会话|重新登录|Logoff|Logout|session/i.test(text)) return true;
  return Number(msgCode) === 1 && !text;
}

/**
 * 把业务接口的回执读成 `{rows}` / `{body}` / `{sessionLost}` / `{error}`。
 *
 * 成功时的形状不止一种，所以逐层剥：
 *   · `ExecuteBillQuery` → 二维数组（每行一个数组，列序＝FieldKeys 的顺序）；
 *   · `View` / `QueryBusinessInfo` → `[[{"Result":{…}}]]` 这种信封；
 *   · 失败 → 同一个信封里的 `ResponseStatus`（`IsSuccess:false` + `Errors[].Message`）。
 */
function classifyFormPayload(raw, method) {
  let value = raw;
  // [[{…}]] → [{…}]：只在「全是数组、且里面确实有对象」时才剥，别把单行结果剥坏。
  for (let guard = 0; guard < 4; guard += 1) {
    if (!Array.isArray(value) || !value.length || !value.every(Array.isArray)) break;
    if (!value.some((row) => row.some(isPlainObject))) break;
    value = value.flat();
  }
  const head = Array.isArray(value) ? value[0] : value;
  if (isPlainObject(head)) {
    const result = isPlainObject(head.Result) ? head.Result : head;
    const status = isPlainObject(result.ResponseStatus)
      ? result.ResponseStatus
      : (isPlainObject(head.ResponseStatus) ? head.ResponseStatus : null);
    if (!status) return { ok: true, body: result };
    if (status.IsSuccess === true) return { ok: true, body: result };
    const errors = Array.isArray(status.Errors) ? status.Errors : [];
    const message = String(errors.find((one) => one && one.Message)?.Message ?? status.Message ?? '').trim();
    if (isSessionLost(status.MsgCode, message)) return { sessionLost: true };
    const suffix = Number(status.MsgCode) ? `（MsgCode=${status.MsgCode}）` : '';
    return { error: `${method} 没成：${message || '金蝶说失败，但没给原因'}${suffix}` };
  }
  if (Array.isArray(value)) return { ok: true, rows: value.filter(Array.isArray) };
  return { ok: true, body: value };
}

/**
 * 建一条金蝶会话（懒登录 + 会话失效自动重登重放一次）。
 *
 * @param {object}  options
 * @param {string}  options.serverUrl     服务地址（`http://主机/K3Cloud/`，只写主机也认）
 * @param {string}  options.acctId        账套 Id
 * @param {string}  options.user          金蝶用户
 * @param {string} [options.loginType]    `secret`（应用 Id + 密钥，默认）/ `password`（账号 + 口令）
 * @param {string} [options.appId]        secret 模式的应用 Id
 * @param {string} [options.secret]       密钥（secret 模式）或口令（password 模式）—— 只在内存里
 * @param {number} [options.lcid]         2052 / 1033 / 1028
 */
export function createK3Session({
  serverUrl,
  acctId = '',
  user = '',
  loginType = 'secret',
  appId = '',
  secret = '',
  lcid = 2052,
  timeoutMs = 30_000,
  loginTimeoutMs = 10_000,
  sessionLifetimeMs = SESSION_LIFETIME_MS,
} = {}) {
  const base = k3cloudBase(serverUrl);
  const mode = String(loginType).toLowerCase() === 'password' ? 'password' : 'secret';
  const acct = String(acctId ?? '').trim();
  const username = String(user ?? '').trim();
  const app = String(appId ?? '').trim();
  const credential = String(secret ?? '');
  const lang = Number(lcid) || 2052;

  let sid = '';
  let loggedAt = 0;
  let loggingIn = null;
  let who = null;

  function requireFields() {
    const missing = [];
    if (!acct) missing.push('账套');
    if (!username) missing.push('用户名');
    if (mode === 'secret' && !app) missing.push('应用 Id');
    if (!credential) missing.push(mode === 'password' ? '登录口令' : '应用密钥');
    if (missing.length) throw new Error(`还缺：${missing.join('、')}`);
  }

  async function loginOnce() {
    requireFields();
    const payload = mode === 'password'
      ? { acctID: acct, username, password: credential, lcid: lang }
      : { acctID: acct, username, appId: app, appSecret: credential, lcid: lang };
    const url = endpoint(base, mode === 'password' ? LOGIN_BY_PASSWORD_API : LOGIN_BY_APP_SECRET_API);
    const out = await postRaw(url, payload, loginTimeoutMs, base);
    if (out.status === 401) throw new Error('登录没通过：服务端回了 401（账套或凭据不对）');
    if (!out.ok) throw new Error(`登录没通过：服务地址回了 HTTP ${out.status}（${base}）`);
    let raw;
    try {
      raw = JSON.parse(out.text);
    } catch {
      throw new Error(`登录没通过：回来的不是金蝶接口的 JSON（可能少了 /K3Cloud/）：${out.text.slice(0, 120)}`);
    }
    if (Number(raw?.LoginResultType) !== 1) {
      const message = String(raw?.Message ?? '').trim();
      throw new Error(message ? `登录没通过：${message}` : '登录没通过（金蝶没说是为什么）');
    }
    const next = pickSession(out.setCookie, raw);
    if (!next) {
      throw new Error('登录通过了，但金蝶没给会话（Set-Cookie 与 KDSVCSessionId 都是空的）—— 检查网关有没有改响应头');
    }
    sid = next;
    loggedAt = Date.now();
    const context = raw?.Context ?? {};
    who = {
      serverUrl: base,
      acctId: acct,
      acctName: String(context.DataCenterName ?? ''),
      userName: String(context.UserName ?? ''),
      userId: context.UserId ?? null,
      loginType: mode,
    };
    return who;
  }

  /** 登录（并发调用共用同一次；失败不会留一个坏掉的 promise）。 */
  function login() {
    if (!loggingIn) {
      loggingIn = loginOnce().finally(() => { loggingIn = null; });
    }
    return loggingIn;
  }

  function readForm(out, method) {
    if (out.status === 401) return { sessionLost: true };
    if (!out.ok) return { error: `${method} 没成：服务地址回了 HTTP ${out.status}（${base}）` };
    let raw;
    try {
      raw = JSON.parse(out.text);
    } catch {
      return { error: `${method} 没成：回来的不是金蝶接口的 JSON（可能少了 /K3Cloud/）：${out.text.slice(0, 120)}` };
    }
    return classifyFormPayload(raw, method);
  }

  /**
   * 调一次 DynamicFormService 的方法。
   * @param {string} method      `ExecuteBillQuery` / `View` / `QueryBusinessInfo`
   * @param {Array}  parameters  按方法签名排好的参数数组
   */
  async function callForm(method, parameters, { retry = true } = {}) {
    if (!sid || Date.now() - loggedAt > sessionLifetimeMs) await login();
    const url = endpoint(base, `${FORM_SERVICE}.${method}.common.kdsvc`);
    const body = envelope(parameters);
    let parsed = readForm(await postRaw(url, body, timeoutMs, base, sid), method);
    if (parsed.sessionLost && retry) {
      sid = '';
      await login();
      parsed = readForm(await postRaw(url, body, timeoutMs, base, sid), method);
    }
    if (parsed.sessionLost) {
      throw new Error(`${method}：会话刚重建又丢了（同一用户可能在别处登录顶掉了）—— 换集成用户或稍后再试`);
    }
    if (parsed.error) throw new Error(parsed.error);
    return parsed;
  }

  /**
   * 查单据（`ExecuteBillQuery`）—— 只读。
   * @returns {Promise<Array<Array<string|number|null>>>} 二维数组，列序＝`fieldKeys` 的顺序
   */
  async function query({
    formId,
    fieldKeys,
    filterString = '',
    orderString = '',
    topRowCount = 0,
    startRow = 0,
    limit = DEFAULT_LIMIT,
  } = {}) {
    const form = String(formId ?? '').trim();
    const keys = String(fieldKeys ?? '').trim();
    if (!form) throw new Error('要查哪张单？给一个 FormId（如 BD_MATERIAL）');
    if (!/^[A-Za-z0-9_]+$/.test(form)) throw new Error(`FormId 只该有字母数字下划线：${form}`);
    if (!keys) throw new Error('要给字段（FieldKeys，逗号分隔，如 FNumber,FName）—— 不知道有哪些字段就先调 query_metadata');
    if (!/^[A-Za-z0-9_.,\s]+$/.test(keys)) throw new Error(`字段名只该有字母数字下划线逗号：${keys}`);
    const top = Math.max(0, Math.min(MAX_LIMIT, Math.trunc(Number(topRowCount) || 0)));
    const start = Math.max(0, Math.trunc(Number(startRow) || 0));
    const take = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(Number(limit) || DEFAULT_LIMIT)));
    const { rows } = await callForm('ExecuteBillQuery', [{
      FormId: form,
      FieldKeys: keys,
      FilterString: String(filterString ?? ''),
      OrderString: String(orderString ?? ''),
      TopRowCount: top,
      StartRow: start,
      Limit: take,
    }]);
    return rows ?? [];
  }

  /** 看一张单（`View`）—— 按编号或内码，只读。 */
  async function view({ formId, number = '', id = '' } = {}) {
    const form = String(formId ?? '').trim();
    if (!form) throw new Error('要看哪张单？给一个 FormId');
    const num = String(number ?? '').trim();
    const inner = String(id ?? '').trim();
    if (!num && !inner) throw new Error('要看哪一张？给编号（number）或内码（id）');
    const data = { CreateOrgId: 0, Number: num, Id: inner };
    const out = await callForm('View', [form, JSON.stringify(data)]);
    return out.body ?? out.rows ?? null;
  }

  /** 查字段结构（`QueryBusinessInfo`）—— 只读，回答「这张单有哪些字段」。 */
  async function metadata({ formId } = {}) {
    const form = String(formId ?? '').trim();
    if (!form) throw new Error('要看哪张单的字段？给一个 FormId');
    const out = await callForm('QueryBusinessInfo', [JSON.stringify({ FormId: form })]);
    return out.body ?? out.rows ?? null;
  }

  return {
    base,
    mode,
    login,
    query,
    view,
    metadata,
    get sessionId() { return sid; },
    get info() { return who; },
  };
}
