// 见行（SeeAct）· PPT 审阅组件 · 页面桥。
//
// 审阅页面（`skills\ppt\assets\page-select.html`）只认 `window.ReviewBridge`：
// `connect / asset / read / readText / write / draft / wake`。宿主在吐 HTML 时把
// 注入点 `{{REVIEW_BRIDGE}}` 换成这一段，桥自己用同源 fetch 打回宿主的 `/file`、
// `/write`、`/draft` 路由 —— 页面和宿主同源，不用 postMessage，也不用另一个端口。
//
// 为什么不用 postMessage：页面可能被单独在新标签里打开（人自己拖出去的），
// 那时没有父窗口可问；同源 fetch 两种情形都一样能用。

/** 页面认的版本号（`page-select.html` 里只做存在性判断，这一行留给以后升级）。 */
export const BRIDGE_VERSION = '2.0.0';

/**
 * 生成注入用的桥源码。
 *
 * @param {{base: string, id: string}} options `base` 是路由前缀，`id` 是 deck id
 * @returns {string} 可直接塞进 `<script>` 的源码（不含 script 标签）
 */
export function bridgeSource({ base, id }) {
  if (typeof base !== 'string' || base === '') throw new Error('bridgeSource: 缺 base');
  if (typeof id !== 'string' || id === '') throw new Error('bridgeSource: 缺 id');
  const cfg = JSON.stringify({ base, id, version: BRIDGE_VERSION });
  return [
    '(function () {',
    '  "use strict";',
    `  var CFG = ${cfg};`,
    '  function query(params) {',
    '    var out = [];',
    '    for (var key in params) {',
    '      if (!Object.prototype.hasOwnProperty.call(params, key)) continue;',
    '      var value = params[key];',
    '      if (value === undefined || value === null) continue;',
    '      out.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));',
    '    }',
    '    return out.length === 0 ? "" : "?" + out.join("&");',
    '  }',
    '  function url(path, params) { return CFG.base + path + query(params); }',
    '  function parse(text) {',
    '    try { return JSON.parse(text); } catch (error) { return null; }',
    '  }',
    '  function explain(body, status) {',
    '    var data = parse(body);',
    '    var reason = data && (data.error || data.message);',
    '    return typeof reason === "string" && reason !== "" ? reason : "宿主回了 HTTP " + status;',
    '  }',
    '  async function textOf(path, params) {',
    '    var response = await fetch(url(path, params), { credentials: "same-origin", cache: "no-store" });',
    '    if (!response.ok) throw new Error(explain(await response.text(), response.status));',
    '    return await response.text();',
    '  }',
    '  async function jsonPost(path, body) {',
    '    var response = await fetch(url(path), {',
    '      method: "POST",',
    '      credentials: "same-origin",',
    '      cache: "no-store",',
    '      headers: { "content-type": "application/json; charset=utf-8" },',
    '      body: JSON.stringify(body),',
    '    });',
    '    var text = await response.text();',
    '    if (!response.ok) throw new Error(explain(text, response.status));',
    '    var data = parse(text);',
    '    if (data === null) throw new Error("宿主回的不是 JSON");',
    '    return data;',
    '  }',
    '  var bridge = {',
    '    VERSION: CFG.version,',
    '    deckId: CFG.id,',
    '    connect: function () { return Promise.resolve(bridge); },',
    '    asset: function (rel, opts) {',
    '      var stamp = opts && opts.v !== undefined ? String(opts.v) : "";',
    '      return Promise.resolve(url("/file", { deck: CFG.id, rel: rel, v: stamp }));',
    '    },',
    '    readText: function (rel) { return textOf("/file", { deck: CFG.id, rel: rel }); },',
    '    read: async function (rel) {',
    '      var response = await fetch(url("/file", { deck: CFG.id, rel: rel }), { credentials: "same-origin", cache: "no-store" });',
    '      if (!response.ok) throw new Error(explain(await response.text(), response.status));',
    '      return await response.arrayBuffer();',
    '    },',
    '    write: function (payload) { return jsonPost("/write", { deck: CFG.id, payload: payload }); },',
    '    draft: function (payload) { return jsonPost("/draft", { deck: CFG.id, payload: payload }); },',
    '    wake: function (opts) {',
    '      var unit = opts && opts.unit !== undefined ? String(opts.unit) : "";',
    '      var text = opts && opts.text !== undefined ? String(opts.text) : "";',
    '      return jsonPost("/wake", { deck: CFG.id, unit: unit, text: text });',
    '    },',
    '    command: function () { return Promise.reject(new Error("这个审阅面不接受外部命令")); },',
    '    upload: function () { return Promise.reject(new Error("这个审阅面不接受上传（没有声明 asset-upload）")); },',
    '    on: function () { return function () {}; },',
    '  };',
    '  window.ReviewBridge = bridge;',
    '})();',
  ].join('\n');
}

/** 注入点（页面模板里留的那一行）。 */
export const BRIDGE_SLOT = '{{REVIEW_BRIDGE}}';

/**
 * 注入点候选，按优先级：模板自己留的 `{{REVIEW_BRIDGE}}` → `</head>` 之前 →
 * `<body …>` 开头 → `<html …>` 之后 → `<!doctype …>` 之后 → 整段最前面。
 *
 * 为什么要这么一串：实际收到（AI 生成、手写、截取片段）的页面常常没有 `</head>`，
 * 有的连 `<html>` 都没有（`<html><body>…` 或干脆一整段 `<div>`）。旧逻辑「没有
 * 注入点、也没有 `</head>` 就抛」等于把这些页面一律判死，弹窗里只剩一坨 JSON。
 * 桥只要在页面自己的脚本之前落地就行，落点往后排都是安全的；排到 `</head>` 之前
 * 是因为那里在 `<body>` 之前，页面脚本一定还没跑。
 */
const SLOTS = [
  { re: /<\/head\s*>/i, before: true },
  { re: /<body\b[^>]*>/i, before: false },
  { re: /<html\b[^>]*>/i, before: false },
  { re: /<!doctype[^>]*>/i, before: false },
];

/**
 * 把桥塞进页面 HTML。
 *
 * 永远返回可用页面：注入点被换掉，否则按 {@link SLOTS} 依次退，最后一个都不中
 * （比如整份文件就是一个 `<div>` 片段）就放在整段最前面 —— 浏览器照常把它塞进
 * body 前部，桥仍然先于页面脚本执行。
 *
 * @param {string} html 页面原文
 * @param {{base: string, id: string}} options
 * @returns {string}
 */
export function injectBridge(html, options) {
  const source = bridgeSource(options);
  const tag = `<script>\n${source}\n</script>`;
  const text = typeof html === 'string' ? html : '';
  if (text.includes(BRIDGE_SLOT)) {
    return text.split(BRIDGE_SLOT).join(tag);
  }
  for (const slot of SLOTS) {
    const found = slot.re.exec(text);
    if (found === null) continue;
    const at = slot.before === true ? found.index : found.index + found[0].length;
    return `${text.slice(0, at)}\n${tag}${text.slice(at)}`;
  }
  return `${tag}\n${text}`;
}
