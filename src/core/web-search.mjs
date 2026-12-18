/**
 * web-search.mjs —— 独立版 agent 的「搜一下」执行层（0.63.0 起；0.81.0 起两条通道）。
 *
 * 两条通道，默认自己选：
 *   · **DeepSeek**（0.81.0）：`POST /v1/tools/search`，有 key 就走。每条结果带 `summary`（正文摘要 1 000–2 500 字）
 *     和 `date`，比只剩一句摘要的 RSS 强得多；代价是按次计费、5 QPS。
 *   · **Bing 的 RSS**（0.63.0）：不要 key、不要钱。当初选它就是因为独立版没 key、DuckDuckGo 的 html 端
 *     在本机 20 s 超时，而 `https://www.bing.com/search?q=…&format=rss` 实测 200 / 742 ms / 10 条。
 *
 * 选路（`provider`）：
 *   `auto`（默认）= 有 key 先 DeepSeek，它失败才退回 Bing，**回执第一行写明这次走的是哪家**；
 *   `deepseek`   = 只走 DeepSeek，失败就如实报（不回退，方便人判断 key / 计费出了什么事）；
 *   `bing`       = 只走 Bing（不花钱的那条，断网/没配 key 时的兜底）。
 *
 * 三条约定（两条通道都一样）：
 *   ① 只给「标题 + 网址 + 摘要」，**正文还得 web_fetch 去抓** —— 搜索不该假装读过页面；
 *   ② 失败 / 零结果**如实说**，绝不编条目；
 *   ③ 摘要去标签、压缩（Bing 240 字；DeepSeek 的 summary 给前 500 字，`detail: true` 放到 2 000 字）。
 */
import { decodeEntities, htmlToText } from './web-fetch.mjs';
import { deepseekSearch } from './web-deepseek.mjs';

/** Bing 那条的默认条数（DeepSeek 那条是 4：`summary` 一条几百字，见 web-deepseek.mjs）。 */
export const WEB_SEARCH_DEFAULT_COUNT = 6;
export const WEB_SEARCH_MAX_COUNT = 20;
export const WEB_SEARCH_TIMEOUT_MS = 15_000;
export const WEB_SEARCH_MAX_TIMEOUT_MS = 45_000;
export const WEB_SEARCH_ENDPOINT = 'https://www.bing.com/search';
/** 允许的选路值（设置里写别的都按 auto 处理，不因为拼错就静默不搜）。 */
export const WEB_SEARCH_PROVIDERS = ['auto', 'deepseek', 'bing'];

function normalizeProvider(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return WEB_SEARCH_PROVIDERS.includes(text) ? text : 'auto';
}

function stripCdata(value) {
  return String(value ?? '').replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '');
}

/**
 * 从 Bing 的 RSS 里抠条目（纯函数：不联网，台架直接钉）。
 *
 * @param {string} xml
 * @returns {{title:string, link:string, snippet:string}[]}
 */
export function parseBingRss(xml) {
  const text = String(xml ?? '');
  const items = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRe.exec(text)) !== null) {
    const body = match[1];
    const pick = (tag) => {
      const found = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(body);
      return found ? decodeEntities(stripCdata(found[1])) : '';
    };
    const title = htmlToText(pick('title')).replace(/\s+/g, ' ').trim().slice(0, 200);
    const link = pick('link').trim();
    if (!title || !/^https?:\/\//i.test(link)) continue;
    const snippet = htmlToText(pick('description')).replace(/\s+/g, ' ').trim().slice(0, 240);
    items.push({ title, link, snippet });
  }
  return items;
}

/** Bing 那条：不花钱，失败就说清失败（不吞成空列表）。 */
async function bingSearch(args, { signal } = {}) {
  const query = String(args.query ?? '').trim();
  const count = Math.max(1, Math.min(Number(args.count) || WEB_SEARCH_DEFAULT_COUNT, WEB_SEARCH_MAX_COUNT));
  const timeoutMs = Math.max(1000, Math.min(Number(args.timeoutMs) || WEB_SEARCH_TIMEOUT_MS, WEB_SEARCH_MAX_TIMEOUT_MS));
  // 实测可用的是这一条（不带 mkt / cc 也能返回中文结果，别乱加参数改变排序）。
  const url = `${WEB_SEARCH_ENDPOINT}?q=${encodeURIComponent(query)}&format=rss`;

  const started = Date.now();
  let response;
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    response = await fetch(url, {
      redirect: 'follow',
      signal: combined,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) SeeAct/1.0',
        accept: 'application/rss+xml,application/xml;q=0.9,text/xml;q=0.8,*/*;q=0.1',
      },
    });
  } catch (error) {
    const name = String(error?.name ?? '');
    if (name === 'AbortError' || name === 'TimeoutError' || /aborted|timeout/i.test(String(error?.message ?? ''))) {
      return {
        text: `搜索超时：${timeoutMs} ms 内 Bing 没响应。换个关键词再试；要查某一个已知网址就直接 web_fetch。`,
        meta: { ok: false, code: 'SEARCH_TIMEOUT', provider: 'bing' },
      };
    }
    return {
      text: `搜索失败（Bing）：${String(error?.message ?? error)}\n网络不通或被拦时就这样；已知网址请直接 web_fetch。`,
      meta: { ok: false, code: 'SEARCH_FAILED', provider: 'bing' },
    };
  }

  const ms = Date.now() - started;
  const status = response.status;
  if (!response.ok) {
    return {
      text: `搜索没返回结果：Bing HTTP ${status}（${ms} ms）。可能是被限流，过一会儿再试；已知网址请直接 web_fetch。`,
      meta: { ok: false, code: 'SEARCH_HTTP_ERROR', status, provider: 'bing' },
    };
  }

  let xml = '';
  try {
    xml = await response.text();
  } catch (error) {
    return { text: `读搜索结果失败：${String(error?.message ?? error)}`, meta: { ok: false, code: 'SEARCH_BODY_FAILED', status, provider: 'bing' } };
  }

  const all = parseBingRss(xml);
  const items = all.slice(0, count);
  if (items.length === 0) {
    return {
      text: `「${query}」一条都没搜到（Bing 回了 HTTP ${status}，${ms} ms，但条目是空的）。\n换个说法，或把关键词拆短；已知网址请直接 web_fetch。`,
      meta: { ok: false, code: 'SEARCH_EMPTY', status, ms, provider: 'bing' },
    };
  }

  const lines = items.map((it, index) => {
    const head = `${index + 1}. ${it.title}`;
    return it.snippet ? `${head}\n   ${it.link}\n   ${it.snippet}` : `${head}\n   ${it.link}`;
  });
  const more = all.length > items.length ? `\n（一共 ${all.length} 条，这里给了前 ${items.length} 条；要看更多把 count 加大）` : '';
  return {
    text: `Bing · 「${query}」· ${items.length} 条 · ${ms} ms\n${lines.join('\n')}\n只有标题和摘要 —— 要正文就用 web_fetch 抓上面某个 link。${more}`,
    meta: { ok: true, count: items.length, ms, status, provider: 'bing' },
  };
}

/** 回执第一行（失败原因压成一句，拼进「退回 Bing」那句里用）。 */
function firstLine(text) {
  return String(text ?? '').split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 160);
}

/**
 * `web_search` 工具：搜一次，给条目列表。
 *
 * @param {{query?:string, count?:number, detail?:boolean, timeoutMs?:number}} args
 * @param {{signal?:AbortSignal, provider?:string, deepseekKey?:string}} [options]
 */
export async function runWebSearch(args = {}, { signal, provider = 'auto', deepseekKey = '' } = {}) {
  const query = String(args.query ?? '').trim();
  if (!query) {
    return { text: 'web_search 缺 query：要给搜什么（一句话或几个关键词）。', meta: { ok: false, code: 'SEARCH_BAD_QUERY' } };
  }
  const via = normalizeProvider(provider);

  // 指定只走 DeepSeek 却没 key：直说，别偷偷用 Bing（人会以为自己的 key 生效了）。
  if (via === 'deepseek' && !deepseekKey) {
    return {
      text: '这次指定走 DeepSeek 搜索，但没配 key：去「模型配置」核一下 DeepSeek 的 key（模型本来就用 DeepSeek 的直接能复用），或把搜索通道改成 auto / bing。',
      meta: { ok: false, code: 'SEARCH_NO_KEY', provider: 'deepseek' },
    };
  }

  // 默认条数两家不同：DeepSeek 的 summary 一条几百字，它那边默认 4（`deepseekSearch` 自己兜底）；Bing 照旧 6。
  if (via !== 'bing' && deepseekKey) {
    const result = await deepseekSearch(args, { key: deepseekKey, signal });
    if (result.meta?.ok === true) return result;
    if (via === 'deepseek') {
      return {
        ...result,
        text: `${result.text}\n（这次指定走 DeepSeek，所以没有退回 Bing；要免 key 的兜底就把搜索通道改成 auto 或 bing。）`,
      };
    }
    // auto：DeepSeek 没成，退回 Bing —— 但把原因摆在最前面，别让人以为结果来自 DeepSeek。
    const fallback = await bingSearch(args, { signal });
    return {
      text: `（DeepSeek 搜索没成：${firstLine(result.text)}；这次退回 Bing。）\n${fallback.text}`,
      meta: { ...fallback.meta, fellBackFrom: 'deepseek' },
    };
  }

  return await bingSearch(args, { signal });
}
