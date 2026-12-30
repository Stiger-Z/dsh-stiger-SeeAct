/**
 * web-fetch.mjs —— 独立版 agent 的「直接抓网页正文」执行层（0.61.0 起；0.81.0 起三档）。
 *
 * 和 browser 的分工（和 DSH 的口径一致）：
 *   · web_fetch：只要**这一页的文字**（读文档 / 看新闻 / 抓接口返回）—— 不开浏览器、比 browser 快得多；
 *   · browser：要登录、要点击、要 JS 渲染、要翻页 / 填表 —— 那些才值得开一个真浏览器。
 *
 * 三档（0.81.0，按「贵不贵」排）：
 *   ① **纯 HTTP**（本文件的老路，免费、最快，大多数页面够用）；
 *   ② **DeepSeek 的 /v1/tools/fetch**（要 key、按次计费、约 0.2–4 s）—— **只在第①档明显没拿到正文时**才升级：
 *      正文空 / 超时 / 403·429·451 / HTML 只有 < 400 字（典型是 JS 壳）；二进制、8 MB 超限、404 不升级（再试也白试）；
 *      **本机 / 内网地址不升级** —— DeepSeek 够不着，送过去只会白花一次钱（`isPrivateUrl`）。
 *   ③ **browser**：第②档还不成，回执里明说要它（要登录 / 要点的页面只能这样）。
 *
 * 四条约定：
 *   ① **只取文字**：HTML 去 script/style/注释、标签拆成文本、实体解码；JSON / 纯文本原样给。
 *   ② **二进制不猜**：图片 / PDF / zip 这类回一句「这是二进制，要它用 browser 或 file 下载」，不瞎转码。
 *   ③ **编码按页面声明**：Content-Type 的 charset → HTML 里的 meta charset → utf8（中文站点 GBK 不少见）。
 *   ④ **截断要说清**：默认给前 8000 字，超了标「一共约 N 字，只给了前 8000 字」。
 *
 * 回执第一行永远写明这次是哪一档给的（`HTTP 200 · …` 还是 `DeepSeek · …`）——
 * 花钱的那档不能悄悄发生，人看回执就得知道。
 */
import { deepseekFetch, isPrivateUrl } from './web-deepseek.mjs';
export const WEB_FETCH_DEFAULT_CHARS = 8000;
export const WEB_FETCH_MAX_CHARS = 100_000;
export const WEB_FETCH_TIMEOUT_MS = 15_000;
export const WEB_FETCH_MAX_TIMEOUT_MS = 60_000;
export const WEB_FETCH_MAX_BYTES = 8 * 1024 * 1024;
/** 允许的选路值（设置里写别的都按 auto 处理）。 */
export const WEB_FETCH_VIAS = ['auto', 'http', 'deepseek'];
/** HTML 正文少到这个数以下，就当「只拿到 JS 壳」，值得让 DeepSeek 再抓一次（与知识工坊 400 字门槛同口径）。 */
export const WEB_FETCH_JS_SHELL_CHARS = 400;

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', mdash: '—', ndash: '–',
  hellip: '…', middot: '·', copy: '©', reg: '®', trade: '™', times: '×', divide: '÷',
};

/** 把 HTML 实体解回字符（数字实体与常见命名实体；认不出的原样留着）。 */
export function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi, (match, body) => {
    const raw = String(body);
    if (raw[0] === '#') {
      const hex = raw[1] === 'x' || raw[1] === 'X';
      const num = Number.parseInt(hex ? raw.slice(2) : raw.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(num) || num <= 0 || num > 0x10ffff) return match;
      try {
        return String.fromCodePoint(num);
      } catch {
        return match;
      }
    }
    const named = NAMED_ENTITIES[raw.toLowerCase()];
    return named === undefined ? match : named;
  });
}

/** HTML → 可读文本（去脚本/样式/注释，块级标签换行，压缩空白）。 */
export function htmlToText(html) {
  const full = String(html ?? '');
  // 优先只取 <body>：<title> / <meta> 在 <head> 里，不去掉的话标题会在正文开头重复一遍。
  const bodyMatch = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(full);
  const source = bodyMatch ? bodyMatch[1] : full.replace(/<head\b[\s\S]*?<\/head>/gi, '');
  const text = source
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article|\/header|\/footer|\/nav|\/blockquote|\/pre)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(text)
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 从 HTML / Content-Type 里认字符集（认不出回 utf-8）。 */
export function detectCharset(buffer, contentType = '') {
  const fromHeader = /charset\s*=\s*["']?([\w-]+)/i.exec(String(contentType || ''));
  if (fromHeader) return fromHeader[1].toLowerCase();
  const head = Buffer.from(buffer.subarray(0, 4096)).toString('latin1');
  const fromMeta = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head);
  if (fromMeta) return fromMeta[1].toLowerCase();
  return 'utf-8';
}

function decodeBody(buffer, contentType) {
  const charset = detectCharset(buffer, contentType);
  try {
    return new TextDecoder(charset, { fatal: false }).decode(buffer);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  }
}

function pageTitle(html) {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html ?? ''));
  return match ? decodeEntities(match[1].replace(/\s+/g, ' ').trim()).slice(0, 120) : '';
}

/**
 * `web_fetch` 工具：抓一个网址并返回它的文字。
 *
 * @param {{url?:string, maxChars?:number, timeoutMs?:number}} args
 * @param {{signal?:AbortSignal}} [options]
 */
/** 第①档：纯 HTTP（免费、最快）。回执形状与 0.61.0 逐字一样。 */
async function httpFetch(args, { signal } = {}) {
  const url = String(args.url ?? '').trim();
  const maxChars = Math.max(200, Math.min(Number(args.maxChars) || WEB_FETCH_DEFAULT_CHARS, WEB_FETCH_MAX_CHARS));
  const timeoutMs = Math.max(1000, Math.min(Number(args.timeoutMs) || WEB_FETCH_TIMEOUT_MS, WEB_FETCH_MAX_TIMEOUT_MS));

  let response;
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    response = await fetch(url, {
      redirect: 'follow',
      signal: combined,
      headers: {
        // 不少站默认把非浏览器 UA 的请求拦成 403；这里只取公开文字，不伪装登录态。
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) SeeAct/1.0',
        accept: 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.1',
      },
    });
  } catch (error) {
    const name = String(error?.name ?? '');
    if (name === 'AbortError' || name === 'TimeoutError' || /aborted|timeout/i.test(String(error?.message ?? ''))) {
      return { text: `抓取超时：${timeoutMs} ms 内「${url}」没响应。网络慢 / 站点慢 / 被墙都可能；要登录或要 JS 的页面改用 browser。`, meta: { ok: false, code: 'FETCH_TIMEOUT' } };
    }
    return { text: `抓取失败（${url}）：${String(error?.message ?? error)}`, meta: { ok: false, code: 'FETCH_FAILED' } };
  }

  const type = String(response.headers.get('content-type') ?? '').toLowerCase();
  let buffer;
  try {
    buffer = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    return { text: `读响应体失败（${url}）：${String(error?.message ?? error)}`, meta: { ok: false, code: 'FETCH_BODY_FAILED', status: response.status } };
  }
  if (buffer.length > WEB_FETCH_MAX_BYTES) {
    return { text: `页面太大（${(buffer.length / 1048576).toFixed(1)} MB > 8 MB）：web_fetch 只适合读文字页。要整份文件用 browser 或 shell 下载。`, meta: { ok: false, code: 'FETCH_TOO_LARGE', status: response.status } };
  }

  const isHtml = type.includes('text/html') || type.includes('application/xhtml');
  const isText = isHtml || type.startsWith('text/') || type.includes('json') || type.includes('xml') || type.includes('javascript');
  if (!isText) {
    return {
      text: `这是二进制内容（Content-Type: ${type || '未知'}）：web_fetch 只取文字。要图片 / PDF / 文件请用 browser 打开或 shell 下载。`,
      meta: { ok: false, code: 'FETCH_BINARY', status: response.status },
    };
  }

  const raw = decodeBody(buffer, type);
  const title = isHtml ? pageTitle(raw) : '';
  const body = isHtml ? htmlToText(raw) : raw.trim();
  const status = response.status;
  const ok = status >= 200 && status < 400;
  const head = [
    `HTTP ${status}${ok ? '' : '（这一页没正常返回）'} · ${(buffer.length / 1024).toFixed(1)} KB`,
    title ? `标题：${title}` : '',
    body ? '' : '（正文是空的）',
  ].filter(Boolean).join(' · ');

  if (!body) {
    // 没正文时先看状态码：403 / 404 的「空」不能一律说成「JS 壳或要登录」。
    return {
      text: ok
        ? `${head}\n正文里没有可读文字：可能整页是 JS 渲染 / 需要登录 / 被反爬拦了。要它请用 browser 打开这个网址。`
        : `${head}\n这一页没正常返回，正文也是空的。要它请用 browser 打开这个网址。`,
      meta: { ok: false, code: ok ? 'FETCH_EMPTY' : 'FETCH_HTTP_ERROR', status, chars: 0, kind: isHtml ? 'html' : 'text' },
    };
  }
  const clipped = body.length > maxChars;
  const text = body.slice(0, maxChars);
  return {
    text: `${head}\n${clipped ? `（正文共约 ${body.length} 字，下面给前 ${maxChars} 字；要看全的换 maxChars 或改用 browser）\n` : ''}${text}`,
    meta: { ok, code: ok ? undefined : 'FETCH_HTTP_ERROR', status, chars: body.length, kind: isHtml ? 'html' : 'text' },
  };
}

function normalizeVia(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return WEB_FETCH_VIAS.includes(text) ? text : 'auto';
}

/** 第①档失败后，值不值得再花钱让 DeepSeek 抓一次（判据写死，不让模型猜）。 */
export function shouldEscalate(result) {
  const meta = result?.meta ?? {};
  const code = String(meta.code ?? '');
  const kind = String(meta.kind ?? '');
  // 只对 HTML 升级：JSON / 纯文本拿到多少就是多少，再渲染一次也不会更多。
  if (kind !== 'html') return false;
  if (code === 'FETCH_EMPTY') return true;
  if (code === 'FETCH_TIMEOUT') return true;
  if (code === 'FETCH_HTTP_ERROR' && [403, 429, 405, 451].includes(Number(meta.status))) return true;
  // 200 但只有几百字 = 典型 JS 壳（金蝶 /article、单页应用都这样）。
  return meta.ok === true && Number(meta.chars ?? 0) < WEB_FETCH_JS_SHELL_CHARS;
}

/** 一句话说清第①档「怎么没成」（拼进「已转 DeepSeek」那句里）。 */
function httpWhy(result) {
  const meta = result?.meta ?? {};
  if (meta.code === 'FETCH_TIMEOUT') return '超时';
  if (meta.code === 'FETCH_EMPTY') return '正文是空的';
  if (meta.code === 'FETCH_HTTP_ERROR') return `HTTP ${meta.status}`;
  return `只拿到 ${meta.chars ?? 0} 字`;
}

function firstLine(text) {
  return String(text ?? '').split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 160);
}

/**
 * `web_fetch` 工具：抓一页正文，按「贵不贵」三档自动升级。
 *
 * @param {{url?:string, maxChars?:number, timeoutMs?:number}} args
 * @param {{signal?:AbortSignal, via?:string, deepseekKey?:string}} [options]
 *   `via`：`auto`（默认，①→②按需升级）/ `http`（只走免费的）/ `deepseek`（只走 DeepSeek，失败就报）。
 */
export async function runWebFetch(args = {}, { signal, via = 'auto', deepseekKey = '' } = {}) {
  const url = String(args.url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return { text: `web_fetch 缺 url：要给完整网址（http:// 或 https:// 开头）。收到的是「${url || '(空)'}」。`, meta: { ok: false, code: 'FETCH_BAD_URL' } };
  }
  const tier = normalizeVia(via);

  // 指定只走 DeepSeek：不再先花那一下纯 HTTP（也免得本地 JS 页面白跑一遍）。
  if (tier === 'deepseek') return await deepseekFetch(args, { key: deepseekKey, signal });

  const httpResult = { ...(await httpFetch(args, { signal })) };
  httpResult.meta = { ...httpResult.meta, provider: 'http' };
  if (tier === 'http' || !deepseekKey) return httpResult;
  if (isPrivateUrl(url) || !shouldEscalate(httpResult)) return httpResult;

  // 第②档：DeepSeek 渲染。花钱的那一下必须让回执看得出来。
  const upgraded = await deepseekFetch(args, { key: deepseekKey, signal });
  if (upgraded.meta?.ok === true) {
    // 升级成功也要说实话：它如果也只拿到几百字，那多半还是壳（要登录 / 要点的页面只能上 browser）。
    const chars = Number(upgraded.meta.chars ?? 0);
    const thin = chars > 0 && chars < WEB_FETCH_JS_SHELL_CHARS;
    return {
      text: `（纯 HTTP ${httpWhy(httpResult)}，已转 DeepSeek 抓渲染后的正文）\n${upgraded.text}`
        + (thin ? `\n（DeepSeek 也只拿到 ${chars} 字，多半还是壳或要登录 —— 这一页请用 browser 打开。）` : ''),
      meta: { ...upgraded.meta, escalatedFrom: 'http' },
    };
  }
  return {
    text: `${httpResult.text}\n（DeepSeek 也没抓成：${firstLine(upgraded.text)}）\n要它请用 browser 打开这个网址。`,
    meta: { ...httpResult.meta, deepseekTried: true },
  };
}
