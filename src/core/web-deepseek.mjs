/**
 * web-deepseek.mjs —— DeepSeek 官方「搜索 / 抓取」两个接口的执行层（0.81.0 起）。
 *
 * 为什么单开一份：见行原来那两条（Bing 的 RSS、自己发 HTTP）都是**不要 key、不要钱**的路，
 * 这两条是**要 key、按次计费**的路。混在同一个文件里，以后谁改一手都不容易看清「哪条在花钱」。
 *
 * 两个接口（都是普通 POST，没有 SDK）：
 *   · POST https://api.deepseek.com/v1/tools/search   {query, count} → {results:[{url,title,snippet,summary,date}]}
 *   · POST https://api.deepseek.com/v1/tools/fetch    {url}         → {title, content(Markdown)}
 *
 * 三条边界（DeepSeek 自己的说明，改代码前先认这三条）：
 *   ① **按次计费** —— 所以默认不是「一律走它」，而是「有 key 才走、纯 HTTP 拿不到正文才升级」；
 *   ② **访问不了内网 / 本机地址** —— localhost、127.x、10.x、192.168.x 这些送过去只会白花一次钱，
 *      调用方先过 `isPrivateUrl()` 挡掉；
 *   ③ **5 QPS、搜索 count 上限 50** —— 这里把 count 收到 20（见行一次也用不了那么多）。
 *
 * 本文件不读设置、不读 agent.json：key 由调用方按 `resolveDeepSeekKey()` 算好传进来，
 * 纯函数好测（台架直接喂假 fetch，不联网）。
 */

/** 接口根（与 DSH 侧 `@deepseek-ai/dsh-web-deepseek-api` 的 `TOOLS_PATH` 同一个）。 */
export const DEEPSEEK_WEB_BASE = 'https://api.deepseek.com/v1/tools';

/** 搜索默认几条：`summary` 一条几百字，多了撑上下文（Bing 那条默认 6 不变）。 */
export const DEEPSEEK_SEARCH_DEFAULT_COUNT = 4;
export const DEEPSEEK_SEARCH_MAX_COUNT = 20;

/** 摘要给多少字：默认 500（够判断「这条要不要点开」），detail=true 放到 2000。 */
export const DEEPSEEK_SUMMARY_CHARS = 500;
export const DEEPSEEK_SUMMARY_DETAIL_CHARS = 2000;

export const DEEPSEEK_SEARCH_TIMEOUT_MS = 15_000;
export const DEEPSEEK_SEARCH_MAX_TIMEOUT_MS = 45_000;
export const DEEPSEEK_FETCH_TIMEOUT_MS = 25_000;
export const DEEPSEEK_FETCH_MAX_TIMEOUT_MS = 60_000;
export const DEEPSEEK_FETCH_DEFAULT_CHARS = 8000;
export const DEEPSEEK_FETCH_MAX_CHARS = 100_000;

const USER_AGENT = 'SeeAct/1.0 (windows)';

/** 底站是不是 DeepSeek 官方（决定「能不能白捡模型那把 key」）。 */
export function isDeepSeekBase(baseUrl) {
  const text = String(baseUrl ?? '').trim();
  if (!text) return false;
  try {
    return new URL(text).hostname.toLowerCase() === 'api.deepseek.com';
  } catch {
    return false;
  }
}

/**
 * 算这次用哪把 key。顺序：
 *   ① 设置里的 `deepseekWebKey`（DSH 配置 / 显式传的）
 *   ② 环境变量 `DEEPSEEK_API_KEY`（和 DSH 那边同一把，换机器也认）
 *   ③ 模型配置里的 apiKey —— **仅当模型底站就是 api.deepseek.com**（DeepSeek 用户不用再填一次）
 *
 * @param {{explicit?:string, baseUrl?:string, apiKey?:string, env?:object}} [input]
 * @returns {string} 没配就回空串（调用方据此退回免 key 的路）
 */
export function resolveDeepSeekKey({ explicit = '', baseUrl = '', apiKey = '', env = process.env } = {}) {
  const given = String(explicit ?? '').trim();
  if (given) return given;
  const fromEnv = String(env?.DEEPSEEK_API_KEY ?? '').trim();
  if (fromEnv) return fromEnv;
  const modelKey = String(apiKey ?? '').trim();
  if (modelKey && isDeepSeekBase(baseUrl)) return modelKey;
  return '';
}

/**
 * 这个网址是不是「DeepSeek 那边够不着」的（本机 / 内网 / 局域网主机名）。
 * 抢在花钱之前挡掉：送过去只会超时或报错，还照样计费。
 */
export function isPrivateUrl(url) {
  let host = '';
  try {
    host = new URL(String(url ?? '')).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  // IPv6 回环 / 链路本地
  if (host === '::1' || host === '[::1]' || host.startsWith('fe80:') || host.startsWith('[fe80:')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // 运营商级 NAT
  return false;
}

/** 把一段摘要压成一行（换行会破坏「一条结果一段」的排版）。 */
function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/** 从响应里抠出正文以外的错误信息（不把整段 HTML 塞进回执）。 */
function shortBody(text) {
  return oneLine(text).slice(0, 160);
}

/**
 * 发一次 POST。返回 `{ status, ms, json, text }` 或 `{ status: 0, ms, error }`。
 * 抽出来是为了搜索 / 抓取两条路共用同一套超时与错误口径。
 */
async function postJson(path, body, { key, timeoutMs, signal }) {
  const started = Date.now();
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetch(`${DEEPSEEK_WEB_BASE}${path}`, {
      method: 'POST',
      redirect: 'error',
      signal: combined,
      headers: {
        // key 不进日志、不进 trace：这里只在请求头上出现一次。
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': USER_AGENT,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, ms: Date.now() - started, json, text };
  } catch (error) {
    const name = String(error?.name ?? '');
    if (name === 'AbortError' || name === 'TimeoutError' || /aborted|timeout/i.test(String(error?.message ?? ''))) {
      return { status: 0, ms: Date.now() - started, timeout: true, error: String(error?.message ?? error) };
    }
    return { status: 0, ms: Date.now() - started, error: String(error?.message ?? error) };
  }
}

/** 401 / 403 这类要单独说清（不然人会以为是网络问题，一直重试）。 */
function authHint(status) {
  if (status === 401 || status === 403) {
    return 'key 可能不对或已过期（搜索按次计费，余额不足也可能被拒）—— 到「模型配置」里核一下 DeepSeek 的 key，或先退回免 key 的 Bing。';
  }
  if (status === 429) return '被限流了（账号级 5 QPS），过几秒再试。';
  return '';
}

/**
 * `web_search` 的 DeepSeek 通道。
 *
 * @param {{query?:string, count?:number, detail?:boolean, timeoutMs?:number}} args
 * @param {{key?:string, signal?:AbortSignal}} [options]
 */
export async function deepseekSearch(args = {}, { key = '', signal } = {}) {
  const query = String(args.query ?? '').trim();
  if (!query) {
    return { text: 'web_search 缺 query：要给搜什么（一句话或几个关键词）。', meta: { ok: false, code: 'SEARCH_BAD_QUERY' } };
  }
  if (!key) {
    return { text: '没有 DeepSeek 的 key：搜索没法走 DeepSeek（要免 key 的用 Bing）。', meta: { ok: false, code: 'SEARCH_NO_KEY', provider: 'deepseek' } };
  }

  const count = Math.max(1, Math.min(Number(args.count) || DEEPSEEK_SEARCH_DEFAULT_COUNT, DEEPSEEK_SEARCH_MAX_COUNT));
  const timeoutMs = Math.max(1000, Math.min(Number(args.timeoutMs) || DEEPSEEK_SEARCH_TIMEOUT_MS, DEEPSEEK_SEARCH_MAX_TIMEOUT_MS));
  const summaryChars = args.detail === true ? DEEPSEEK_SUMMARY_DETAIL_CHARS : DEEPSEEK_SUMMARY_CHARS;

  const out = await postJson('/search', { query, count }, { key, timeoutMs, signal });
  if (out.timeout) {
    return {
      text: `搜索超时：${timeoutMs} ms 内 DeepSeek 没响应。换个关键词再试；要查某一个已知网址就直接 web_fetch。`,
      meta: { ok: false, code: 'SEARCH_TIMEOUT', provider: 'deepseek' },
    };
  }
  if (out.status === 0) {
    return {
      text: `搜索失败（DeepSeek）：${out.error}\n网络不通或被拦时就这样；已知网址请直接 web_fetch，或退回免 key 的 Bing。`,
      meta: { ok: false, code: 'SEARCH_FAILED', provider: 'deepseek' },
    };
  }
  if (out.status < 200 || out.status >= 300) {
    const hint = authHint(out.status);
    return {
      text: `搜索没返回结果：DeepSeek HTTP ${out.status}（${out.ms} ms）。${hint || `响应：${shortBody(out.text)}`}`,
      meta: { ok: false, code: 'SEARCH_HTTP_ERROR', status: out.status, provider: 'deepseek' },
    };
  }
  if (!out.json || !Array.isArray(out.json.results)) {
    return {
      text: `搜索结果读不出来（DeepSeek 回的不是约定格式）：${shortBody(out.text)}`,
      meta: { ok: false, code: 'SEARCH_BAD_BODY', status: out.status, provider: 'deepseek' },
    };
  }

  const items = out.json.results
    .map((raw) => ({
      title: oneLine(raw?.title).slice(0, 200),
      link: String(raw?.url ?? '').trim(),
      snippet: oneLine(raw?.snippet).slice(0, 300),
      summary: oneLine(raw?.summary),
      date: oneLine(raw?.date).slice(0, 40),
    }))
    .filter((item) => /^https?:\/\//i.test(item.link))
    .slice(0, count);

  if (items.length === 0) {
    return {
      text: `「${query}」一条都没搜到（DeepSeek 回了 HTTP ${out.status}，${out.ms} ms，但条目是空的）。\n换个说法，或把关键词拆短；已知网址请直接 web_fetch。`,
      meta: { ok: false, code: 'SEARCH_EMPTY', status: out.status, ms: out.ms, provider: 'deepseek' },
    };
  }

  const lines = items.map((item, index) => {
    const when = item.date ? ` · ${item.date.slice(0, 10)}` : '';
    const head = `${index + 1}. ${item.title || item.link}${when}`;
    const body = item.summary || item.snippet;
    if (!body) return `${head}\n   ${item.link}`;
    const clipped = body.length > summaryChars;
    const cut = body.slice(0, summaryChars);
    const tail = clipped ? `…（摘要共 ${body.length} 字，这里给了前 ${summaryChars} 字；要全的传 detail: true）` : '';
    return `${head}\n   ${item.link}\n   ${cut}${tail}`;
  });
  const more = out.json.results.length > items.length
    ? `\n（一共 ${out.json.results.length} 条，这里给了前 ${items.length} 条；要看更多把 count 加大）`
    : '';

  return {
    text: `DeepSeek · 「${query}」· ${items.length} 条 · ${out.ms} ms\n${lines.join('\n')}${more}\n摘要来自 DeepSeek（没读过原页）—— 要正文就用 web_fetch 抓上面某个 link。`,
    meta: { ok: true, count: items.length, ms: out.ms, status: out.status, provider: 'deepseek' },
  };
}

/**
 * `web_fetch` 的 DeepSeek 通道：拿到渲染后的正文（Markdown）。
 *
 * @param {{url?:string, maxChars?:number, timeoutMs?:number}} args
 * @param {{key?:string, signal?:AbortSignal}} [options]
 */
export async function deepseekFetch(args = {}, { key = '', signal } = {}) {
  const url = String(args.url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return { text: `web_fetch 缺 url：要给完整网址（http:// 或 https:// 开头）。收到的是「${url || '(空)'}」。`, meta: { ok: false, code: 'FETCH_BAD_URL' } };
  }
  if (!key) {
    return { text: '没有 DeepSeek 的 key：抓取没法走 DeepSeek（纯 HTTP 能抓的照旧走它）。', meta: { ok: false, code: 'FETCH_NO_KEY', provider: 'deepseek' } };
  }
  if (isPrivateUrl(url)) {
    return {
      text: `「${url}」是本机 / 内网地址：DeepSeek 那边够不着（它只抓公网页面），这次没有送过去。内网页面请用 web_fetch 的纯 HTTP 或 browser。`,
      meta: { ok: false, code: 'FETCH_PRIVATE_URL', provider: 'deepseek' },
    };
  }

  const maxChars = Math.max(200, Math.min(Number(args.maxChars) || DEEPSEEK_FETCH_DEFAULT_CHARS, DEEPSEEK_FETCH_MAX_CHARS));
  const timeoutMs = Math.max(1000, Math.min(Number(args.timeoutMs) || DEEPSEEK_FETCH_TIMEOUT_MS, DEEPSEEK_FETCH_MAX_TIMEOUT_MS));

  const out = await postJson('/fetch', { url }, { key, timeoutMs, signal });
  if (out.timeout) {
    return {
      text: `抓取超时：${timeoutMs} ms 内 DeepSeek 没抓完「${url}」。这页可能太大或要登录；要登录 / 要点的页面改用 browser。`,
      meta: { ok: false, code: 'FETCH_TIMEOUT', provider: 'deepseek' },
    };
  }
  if (out.status === 0) {
    return { text: `抓取失败（DeepSeek，${url}）：${out.error}`, meta: { ok: false, code: 'FETCH_FAILED', provider: 'deepseek' } };
  }
  if (out.status < 200 || out.status >= 300) {
    const hint = authHint(out.status);
    return {
      text: `DeepSeek 没抓到这一页（HTTP ${out.status}，${out.ms} ms）。${hint || `响应：${shortBody(out.text)}`}`,
      meta: { ok: false, code: 'FETCH_HTTP_ERROR', status: out.status, provider: 'deepseek' },
    };
  }
  const body = typeof out.json?.content === 'string' ? out.json.content.trim() : '';
  if (!body) {
    return {
      text: `DeepSeek 抓到了「${url}」但正文是空的（${out.ms} ms）。可能整页是脚本渲染 / 要登录 / 被反爬拦了；要它请用 browser 打开。`,
      meta: { ok: false, code: 'FETCH_EMPTY', status: out.status, provider: 'deepseek' },
    };
  }

  const title = oneLine(out.json?.title).slice(0, 120);
  const clipped = body.length > maxChars;
  const head = [
    `DeepSeek · ${(out.ms / 1000).toFixed(1)} s`,
    title ? `标题：${title}` : '',
    `${body.length} 字`,
  ].filter(Boolean).join(' · ');
  return {
    text: `${head}\n${clipped ? `（正文共 ${body.length} 字，下面给前 ${maxChars} 字；要看全的换 maxChars）\n` : ''}${body.slice(0, maxChars)}`,
    meta: { ok: true, status: out.status, chars: body.length, provider: 'deepseek' },
  };
}
