// 见行（SeeAct）· PPT 审阅组件 · 宿主半侧路由。
//
// 浏览器半侧的「审阅 PPT」弹窗和审阅页面都用**同源 fetch** 打这几条路由
// （不从另一个端口进来）：宿主把路由挂在 DSH 自己的 webServer 上，页面就与
// DSH 主界面同源，cookie / 认证由宿主统一管，也省掉一处 CORS 和一处端口。
//
//   GET  <base>/decks              有哪些 deck 能审（登记簿，见 ./decks.mjs）
//   GET  <base>/page?deck=<id>     审阅页（HTML，注入桥）
//   GET  <base>/file?deck=&rel=    页面要读的文件（图 / manifest / layout），只许在 deck 里
//   POST <base>/upload             「选择文件…」：收下一份本地 HTML 审阅页，注入桥、登记成 deck
//   POST <base>/write              写 feedback.json（人点「提交」）
//   POST <base>/draft              写 draft.json（页面自动存草稿，可不用）
//   POST <base>/wake               记一行唤醒日志；见下面对「为什么只落盘」的说明
//
// 关于唤醒：DSH 的 `sessionController.prompt` 要一个 session id，而输入框下方的
// `conversation.composer.dock` 槽位拿到的 props 是空对象（宿主渲染时传 `{}`），
// 所以浏览器半侧此刻拿不到 session id。**没证据就说没叫醒**：这里只落盘、回
// `state: "file-only"`，页面照实说「回到对话里说一声」。以后拿到 session id 再接。

import { mkdirSync, readFileSync, statSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deckId, escapesRoot, findDeck, listDecks, loadDeck, resolveInside, registryDir, scanRoots, touchDeckOpened } from './decks.mjs';
import { BRIDGE_SLOT, injectBridge } from './bridge.mjs';

/** 路由前缀（浏览器半侧 `src/client.js` 的常量必须与它逐字一致）。 */
export const REVIEW_ROUTE_BASE = '/dsh-stiger-SeeAct/review';

/** 一次提交最多收这么多字节（页面上是几十条短句，1 MiB 绰绰有余）。 */
export const MAX_BODY_BYTES = 1024 * 1024;

/** 「选择文件…」传进来的单文件审阅页会把十几二十张预览图内嵌成 base64，给到 16 MiB（别的提交仍按 1 MiB）。 */
export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;

/** 扩展名 → content-type。页面只用到前几种，多列几个免得以后加图就哑。 */
const TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
});

/** 当成「网页文件」的扩展名。 */
const HTML_EXT = new Set(['.html', '.htm', '.xhtml']);

/**
 * 「这份 HTML 自己带批注层吗」：只有 `page-select.html` 那套审阅页同时认
 * `window.ReviewBridge` 并读 `_review/manifest.json`。成品 `deck.html` 只有幻灯片本身，
 * 桥注进去也只会多一个数据接口，页面上没有可点可写的意见栏（2026-12-17 现场：
 * 用户点「选择文件…」选了 deck.html，问「怎么没有写审批意见那个界面了」）。
 */
function looksLikeReviewPage(html) {
  return /window\.ReviewBridge/.test(html) && /_review\/manifest\.json/.test(html);
}

/**
 * `make_review.py` 会把 `skills\ppt\assets\page-select.html` 拷进每个 deck 的 `_review\index.html`，
 * 模板升级后（例如加缩放 / 全屏）旧 deck 里那份拷贝还是旧的。模板拷贝留着 `{{REVIEW_BRIDGE}}`
 * 注入点（用户自己上传 / 手写的页面没有这个记号）——认出它就直接送包内最新模板，
 * 旧 deck 不必重跑 make_review.py；读不到模板就退回旧拷贝，不耽误打开。
 */
const PAGE_TEMPLATE = fileURLToPath(new URL('../../skills/ppt/assets/page-select.html', import.meta.url));

function latestTemplatePage(html) {
  if (!html.includes(BRIDGE_SLOT)) return html;
  try {
    return readFileSync(PAGE_TEMPLATE, 'utf8');
  } catch {
    return html;
  }
}

/**
 * 「像网页」的样子：整份文档、只有 body、或干脆一段 div 都算。
 * 片段是现实里最常见的一种（AI 生成、从页面里截一段），浏览器渲染它毫无问题。
 */
const HTML_SNIFF =
  /<!doctype\s+html|<(?:html|head|body|meta|title|style|script|div|section|article|header|footer|main|nav|table|ul|ol|li|p|h[1-6]|br|hr|img|svg|a|span|iframe|pre|code|blockquote|canvas)\b/i;

/** 文本里夹 NUL 就按二进制处理（`file.text()` 把图片/压缩包解出来的样子）。 */
function isBinary(text) {
  return text.slice(0, 4096).includes('\u0000');
}/** 内容像不像网页（不要求是完整文档）。 */
function looksLikeHtml(text) {
  return HTML_SNIFF.test(text);
}

/** 一次响应，永远 JSON（不让异常冒到宿主，宿主会回 400 + warning）。 */
function json(response, status, payload) {
  let body;
  try {
    body = JSON.stringify(payload);
  } catch {
    body = JSON.stringify({ ok: false, error: '结果序列化失败' });
  }
  const buffer = Buffer.from(body, 'utf8');
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': buffer.length,
    'x-content-type-options': 'nosniff',
  });
  response.end(buffer);
}

/**
 * 浏览器里打开页面失败时给一页人话。
 *
 * iframe 是**导航**（`accept: text/html`），回 JSON 只会在窗格里显示一坨
 * `{"ok":false,…}`（2026-12-10 现场截图就是这样）。fetch 调用不带这个头，
 * 仍旧拿 JSON —— 两种调用方各拿各的，互不影响。
 */
function htmlError(response, status, message) {
  const text = String(message === undefined || message === null || message === '' ? '原因不明' : message);
  const body = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<title>审阅页打不开</title>',
    '<style>html,body{height:100%}body{margin:0;padding:36px;background:#171a1f;color:#e6e8eb;font:14px/1.7 "Microsoft YaHei",system-ui,sans-serif}h1{font-size:16px;margin:0 0 10px}p{margin:0;color:#9aa0a6}</style>',
    '</head><body>',
    '<h1>这份审阅页打不开</h1>',
    `<p>${escapeHtml(text)}</p>`,
    '<p style="margin-top:14px">在弹窗里点「重载」再试，或用「选择文件…」另开一份。</p>',
    '</body></html>',
  ].join('\n');
  const buffer = Buffer.from(body, 'utf8');
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': buffer.length,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
  });
  response.end(buffer);
  return undefined;
}

/** 页面文案进 HTML 前的转义（错误信息里可能带路径和引号）。 */
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 跨站请求一律拒。
 *
 * 路由挂在 DSH 的 webServer 上，带 cookie 就能用；本地其它程序（curl）拿不到
 * 我们的 cookie 也没关系，但要挡「随便一个网页 fetch 一下就把意见写进去」。
 * 从别的网站点链接进来是 `cross-site`，这里拒；本机直连（没有这个头）放行。
 */
function isCrossSite(request) {
  return request.headers !== undefined && request.headers['sec-fetch-site'] === 'cross-site';
}

/** 读请求体（JSON），超限 / 不是对象都回 null。 */
function readJsonBody(request, limit = MAX_BODY_BYTES) {
  return new Promise((resolveBody) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    request.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        resolveBody(null);
        return;
      }
      chunks.push(chunk);
    });
    request.on('error', () => {
      if (!failed) {
        failed = true;
        resolveBody(null);
      }
    });
    request.on('end', () => {
      if (failed) return;
      if (chunks.length === 0) return resolveBody(null);
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolveBody(value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null);
      } catch {
        resolveBody(null);
      }
    });
  });
}

/** 把一段 JSON 写到 `file`（必要时建目录），返回字节数。 */
function writeJsonFile(file, payload) {
  mkdirSync(dirname(file), { recursive: true });
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  writeFileSync(file, body, 'utf8');
  return Buffer.byteLength(body);
}

/**
 * 「选择文件…」收下来的审阅页放哪儿：默认 `<登记簿的上级>\review-uploads`，
 * 可用 `SEEACT_REVIEW_UPLOADS` 指到别处（自测就这么做，不碰用户目录）。
 */
export function uploadsDir(env = process.env) {
  const override = typeof env.SEEACT_REVIEW_UPLOADS === 'string' ? env.SEEACT_REVIEW_UPLOADS.trim() : '';
  if (override !== '') return resolve(override);
  return resolve(join(registryDir(env), '..', 'review-uploads'));
}

/** 上传文件的显示名：去掉路径、控制字符，只留一句人看得懂的名字。 */
function sanitizeName(raw) {
  const flat = basename(String(raw == null ? '' : raw).replace(/[\\/]+/g, '/')).replace(/[\u0000-\u001f]/g, '').trim();
  const cut = flat.length > 80 ? flat.slice(0, 77) + '…' : flat;
  return cut;
}

/** 页面要的那个文件：先按 deck.dir 找，再按 surface 目录找；越界回 null。 */
function findPageFile(deck, rel) {
  const fromDir = resolveInside(deck.dir, rel);
  if (fromDir !== null) return fromDir;
  return resolveInside(deck.surfaceDir, rel);
}

/** 一条 URL 的查询参数。 */
function queryOf(request) {
  try {
    return new URL(request.url || '/', 'http://127.0.0.1').searchParams;
  } catch {
    return new URLSearchParams();
  }
}

/**
 * 挂路由。
 *
 * @param {object} ctx cordis 上下文
 * @param {{base?: string, log?: (text: string) => void, registry?: string, roots?: string[]}} [options]
 * @returns {(() => void) | null} 注销函数（确定没挂上回 null）
 */
export function registerReviewRoutes(ctx, options = {}) {
  const base = typeof options.base === 'string' && options.base !== '' ? options.base : REVIEW_ROUTE_BASE;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const registry = typeof options.registry === 'string' ? options.registry : registryDir();
  const roots = Array.isArray(options.roots) ? options.roots : scanRoots();
  const uploads = typeof options.uploads === 'string' ? options.uploads : uploadsDir();

  /** 每条路由共用的门禁 + 异常兜底。 */
  const wrap = (kind, handle) => (request, response) => {
    const fail = (status, message) => json(response, status, { ok: false, error: message });
    try {
      if (isCrossSite(request)) return fail(403, '不接别的网站发来的请求');
      return Promise.resolve(handle({ request, response, fail })).catch((error) => {
        log(`review ${kind} failed: ${error instanceof Error ? error.message : String(error)}`);
        return fail(500, error instanceof Error ? error.message : String(error));
      });
    } catch (error) {
      log(`review ${kind} failed: ${error instanceof Error ? error.message : String(error)}`);
      return fail(500, error instanceof Error ? error.message : String(error));
    }
  };

  const handlers = {
    decks: wrap('decks', ({ request, response, fail }) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') return fail(405, '清单只接受 GET');
      const decks = listDecks({ registry, roots }).map((deck) => ({
        id: deck.id,
        title: deck.title,
        pages: deck.pages,
        // 弹窗里显示的是「最近打开」时间；没打开过的用登记时间兜底。
        at: deck.openedAt || deck.at,
      }));
      return json(response, 200, { ok: true, decks });
    }),

    page: wrap('page', ({ request, response, fail }) => {
      // iframe 是导航（accept 里有 text/html）：失败要给人话，不是一坨 JSON。
      const wantsHtml = /\btext\/html\b/i.test(String((request.headers || {}).accept || ''));
      const pageFail = (status, message) => (wantsHtml ? htmlError(response, status, message) : fail(status, message));
      if (request.method !== 'GET') return pageFail(405, '审阅页只接受 GET');
      const id = queryOf(request).get('deck') || '';
      const deck = id === '' ? null : findDeck(id, { registry, roots });
      if (deck === null) {
        return pageFail(404, '这份 PPT 没有登记（先让模型生成审阅面，或重开弹窗刷新清单）');
      }
      // 这次页面被打开 = 记一次「最近打开」，清单按它排序并只留最近 10 份。
      // 写不进去只是排序不更新，不能因此打不开页面。
      touchDeckOpened(deck.id, { registry, roots });
      if (extname(deck.entry).toLowerCase() !== '.html' && extname(deck.entry).toLowerCase() !== '.htm') {
        return pageFail(409, `审阅面的入口不是 HTML：${deck.entry}`);
      }
      let html;
      try {
        html = readFileSync(deck.entry, 'utf8');
      } catch (error) {
        return pageFail(500, `读不到审阅页：${error instanceof Error ? error.message : String(error)}`);
      }
      // 模板拷贝（旧 deck 里那份）用包内最新模板：缩放 / 全屏这类页面升级不用逐个重生成。
      html = latestTemplatePage(html);
      let body;
      try {
        body = injectBridge(html, { base, id: deck.id });
      } catch (error) {
        return pageFail(500, error instanceof Error ? error.message : String(error));
      }
      const buffer = Buffer.from(body, 'utf8');
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': buffer.length,
        // 审阅页只在自己这一页里跑，不许被别的站套 iframe（同源 iframe 不受影响）。
        'x-frame-options': 'SAMEORIGIN',
        'x-content-type-options': 'nosniff',
      });
      response.end(buffer);
      return undefined;
    }),

    file: wrap('file', ({ request, response, fail }) => {
      if (request.method !== 'GET') return fail(405, '文件只接受 GET');
      const params = queryOf(request);
      const deck = findDeck(params.get('deck') || '', { registry, roots });
      if (deck === null) return fail(404, '没有这份 PPT');
      const rel = params.get('rel') || '';
      const target = findPageFile(deck, rel);
      if (target === null) {
        // 分清「想读目录外的文件」和「这个名字本来就没有」：前者是坏请求，后者只是缺文件。
        const escaped = escapesRoot(deck.dir, rel) || escapesRoot(deck.surfaceDir, rel);
        return escaped ? fail(403, `这个文件不在 PPT 目录里，拒绝读：${rel}`) : fail(404, `没有这个文件：${rel}`);
      }
      let info;
      try {
        info = statSync(target);
      } catch (error) {
        return fail(404, `读不到 ${rel}：${error instanceof Error ? error.message : String(error)}`);
      }
      if (!info.isFile()) return fail(403, `不是文件：${rel}`);
      let buffer;
      try {
        buffer = readFileSync(target);
      } catch (error) {
        return fail(500, `读不到 ${rel}：${error instanceof Error ? error.message : String(error)}`);
      }
      const type = TYPES[extname(target).toLowerCase()] || 'application/octet-stream';
      response.writeHead(200, {
        'content-type': type,
        'content-length': buffer.length,
        // 图会随重编译换，用 v 参数强刷；这里一律不缓存，宁可多读一次。
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      response.end(buffer);
      return undefined;
    }),

    upload: wrap('upload', async ({ request, response, fail }) => {
      if (request.method !== 'POST') return fail(405, '上传只接受 POST');
      const body = await readJsonBody(request, MAX_UPLOAD_BYTES);
      if (body === null) return fail(400, `请求体不是合法 JSON，或超过 ${MAX_UPLOAD_BYTES} 字节`);
      const html = typeof body.html === 'string' ? body.html : '';
      if (html.trim() === '') return fail(400, '文件是空的');
      const name = sanitizeName(body.name) || '审阅页.html';
      // 收不收这份文件：只看「像不像网页」，不再要求它是一份完整文档。
      // 2026-12-10 现场：`<html><body>…` 和整段 `<div>…` 这类片段被 `/<html[\s>]/`
      // 判成「不是 HTML」，人点了半天弹窗只回一句「只接受 HTML 文件」。
      // 现在按扩展名或内容任一条命中就收（片段浏览器照样能渲染），二进制才拒。
      if (!HTML_EXT.has(extname(name).toLowerCase()) && !looksLikeHtml(html)) {
        return fail(400, `只接受 HTML 文件（.html / .htm）：这份是「${name}」，内容不像网页`);
      }
      if (isBinary(html)) {
        return fail(400, `这份是二进制文件，不是网页：${name}`);
      }
      // 同一份文件落同一个目录：内容一样就不重复占地方，反馈也接着上一次的落点写。
      const dir = join(uploads, createHash('sha1').update(`${name}\n${html}`).digest('hex').slice(0, 16));
      const entry = join(dir, 'index.html');
      const surface = join(dir, 'review-surface.json');
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(entry, html, 'utf8');
        writeJsonFile(surface, {
          contract_version: 'review-surface/2.0.0',
          id: 'seeact/upload',
          title: name,
          description: '从「选择文件…」收上来的审阅页；意见落在本目录 feedback.json。',
          dir: '.',
          entry: 'index.html',
          feedback: 'feedback.json',
          draft: 'draft.json',
          capabilities: ['write', 'draft'],
        });
        const id = deckId(surface);
        mkdirSync(registry, { recursive: true });
        writeJsonFile(join(registry, `${id}.json`), { surface, title: name, at: new Date().toISOString() });
        const reviewable = looksLikeReviewPage(html);
        return json(response, 200, {
          ok: true,
          deckId: id,
          title: name,
          reviewable,
          feedback: join(dir, 'feedback.json'),
          note: reviewable
            ? '页面存在本机审阅目录，提交的意见落在同目录的 feedback.json'
            : '这份只有页面本体，没有批注层（缺意见栏和 manifest）；要写意见先让模型跑 make_review.py 生成「PPT 页选区」，再从清单里打开',
        });
      } catch (error) {
        return fail(500, `收不下这份文件：${error instanceof Error ? error.message : String(error)}`);
      }
    }),

    write: wrap('write', async ({ request, response, fail }) => {
      if (request.method !== 'POST') return fail(405, '提交只接受 POST');
      const body = await readJsonBody(request);
      if (body === null) return fail(400, `请求体不是合法 JSON，或超过 ${MAX_BODY_BYTES} 字节`);
      const deck = findDeck(typeof body.deck === 'string' ? body.deck : '', { registry, roots });
      if (deck === null) return fail(404, '没有这份 PPT');
      if (deck.feedback === '') return fail(409, '这份审阅面没有声明反馈落点（feedback）');
      const payload = body.payload !== null && typeof body.payload === 'object' ? body.payload : null;
      if (payload === null) return fail(400, 'payload 不是对象');
      const written = { ...payload, receivedAt: new Date().toISOString(), deck: deck.dir };
      let bytes;
      try {
        bytes = writeJsonFile(deck.feedback, written);
      } catch (error) {
        return fail(500, `写反馈失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return json(response, 200, { ok: true, path: deck.feedback, bytes });
    }),

    draft: wrap('draft', async ({ request, response, fail }) => {
      if (request.method !== 'POST') return fail(405, '草稿只接受 POST');
      const body = await readJsonBody(request);
      if (body === null) return fail(400, `请求体不是合法 JSON，或超过 ${MAX_BODY_BYTES} 字节`);
      const deck = findDeck(typeof body.deck === 'string' ? body.deck : '', { registry, roots });
      if (deck === null) return fail(404, '没有这份 PPT');
      if (deck.draft === '') return fail(409, '这份审阅面没有声明草稿落点（draft）');
      const payload = body.payload !== null && typeof body.payload === 'object' ? body.payload : {};
      let bytes;
      try {
        bytes = writeJsonFile(deck.draft, { ...payload, savedAt: new Date().toISOString() });
      } catch (error) {
        return fail(500, `存草稿失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return json(response, 200, { ok: true, path: deck.draft, bytes });
    }),

    wake: wrap('wake', async ({ request, response, fail }) => {
      if (request.method !== 'POST') return fail(405, '唤醒只接受 POST');
      const body = await readJsonBody(request);
      if (body === null) return fail(400, `请求体不是合法 JSON，或超过 ${MAX_BODY_BYTES} 字节`);
      const deck = findDeck(typeof body.deck === 'string' ? body.deck : '', { registry, roots });
      if (deck === null) return fail(404, '没有这份 PPT');
      const unit = typeof body.unit === 'string' ? body.unit : '';
      const text = typeof body.text === 'string' ? body.text : '';
      const at = new Date().toISOString();
      // 记一行在反馈文件旁边：人回头想知道「那条意见到底交出去没有」时有据可查。
      if (deck.feedback !== '') {
        try {
          appendFileSync(
            join(dirname(deck.feedback), 'wake-log.jsonl'),
            `${JSON.stringify({ at, kind: 'wake', unit, text, delivered: false })}\n`,
            'utf8',
          );
        } catch {
          /* 记不上不影响提交：文件已经落了 */
        }
      }
      return json(response, 200, {
        ok: true,
        state: 'file-only',
        text,
        note: '已落盘；这个宿主没有会话 id，不假装叫醒了模型',
      });
    }),
  };

  /** 在某个上下文的 webServer 上挂全部路由；拿不到服务 / 注册失败回 null。 */
  const mount = (target) => {
    let webServer;
    try {
      webServer = target !== null && typeof target === 'object' && typeof target.get === 'function' ? target.get('webServer') : undefined;
    } catch {
      webServer = undefined;
    }
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return null;
    const disposers = [];
    try {
      for (const [name, handler] of Object.entries(handlers)) {
        disposers.push(webServer.register({ kind: 'exact', path: `${base}/${name}`, handler }));
      }
    } catch (error) {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* 已经没了 */
        }
      }
      log(`register review routes failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* 已经没了 */
        }
      }
    };
  };

  // 与 version-check 同样的启动顺序：webServer 可能晚于插件 apply 就绪。
  if (typeof ctx.inject === 'function') {
    let disposeRoutes = null;
    try {
      ctx.inject(['webServer'], (webCtx) => {
        disposeRoutes = mount(webCtx);
        if (disposeRoutes !== null && typeof webCtx.effect === 'function') {
          try {
            webCtx.effect(() => disposeRoutes);
          } catch {
            /* 注销不了就留给进程退出 */
          }
        }
      });
    } catch (error) {
      log(`inject webServer failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return () => {
      if (disposeRoutes !== null) disposeRoutes();
    };
  }
  const direct = mount(ctx);
  return direct;
}

/** 只读探测：这份 deck 的入口在不在（自测与排障用）。 */
export function inspectDeck(surfacePath) {
  const deck = loadDeck(surfacePath);
  if (deck === null) return null;
  return {
    id: deck.id,
    title: deck.title,
    dir: deck.dir,
    entry: deck.entry,
    entryExists: existsSync(deck.entry),
    feedback: deck.feedback,
    pages: deck.pageCount,
  };
}
