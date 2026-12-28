/**
 * mcp.mjs —— 知识服务端的 Streamable HTTP 入口（`POST /mcp`）。
 *
 * 暴露三颗只读工具：`kb_get`（取正文）、`kb_catalog`（目录元数据）、`kb_search`（关键词 / 触发词检索）。
 * MCP 帧走 JSON-RPC 2.0；initialize / tools/list / tools/call
 * 之外的通知（notifications/initialized）按 Streamable HTTP 回 202 空 body。
 *
 * 鉴权与授权：
 *   · 缺令牌 / 令牌无效 / 已吊销 → HTTP 401 KB_UNAUTHORIZED
 *   · 令牌有效但没被授权这个包 → HTTP 403 KB_FORBIDDEN（响应里绝不带正文）
 *   · 场景找不到 → 404 KB_NOT_FOUND；同名跨包且没带 pack → 409 KB_AMBIGUOUS
 * 每次成功 kb_get 先落一条不含正文的取用记录再回正文（记录写不进去就不发正文，回 500）；
 * kb_get 按当前版本实时读包，发布新版本 / 回滚后下一次取用立即拿到新的当前版本；
 * 撤下的包按不存在处理：kb_get / 按包拉目录回 404 KB_NOT_FOUND，kb_catalog / kb_search 不再列出。
 * 每次 kb_search 也写取用记录（每个返回命中一行 result=ok，无命中一行 result=not_found），都不含正文。
 * 找不到场景或包（含已撤下）写一行 result=not_found；同名场景跨包（409）也写 not_found。
 * 拒绝（401/403）写一行 result=denied；401 仍能从令牌哈希认出已吊销令牌时，照样记下租户 / 令牌标识 / 用户。
 * kb_catalog 的任何路径（成功、被拒绝、找不到）都不写取用记录：目录浏览不是取用事件。
 * 过期记录清理在服务启动时执行一次，之后每小时检查一次（保留期默认 90 天，可由 config.json 配置）。
 */
import { createServer } from 'node:http';

import { KbError } from '../kb/pack.mjs';
import { scoreSceneForSearch, searchTerms } from '../scenes.mjs';
import { handleAdminRequest } from './admin-http.mjs';
import { KB_SERVICE_VERSION } from './accounts.mjs';
import { appendAudit, cleanupAudit } from './audit.mjs';
import { authenticate, checkPackName, findToken, grantedPacks } from './auth.mjs';
import { bearerOf, sessionFailure } from './http-common.mjs';
import { isWithdrawn, loadCurrentPackage, listIndexes, paths, readIndexRaw } from './store.mjs';
import { handleUserAuthRequest } from './user-http.mjs';
import {
  USER_CHANGE_PREFIX,
  USER_SESSION_PREFIX,
  userAccountStatus,
  verifyUserSession,
} from './user-accounts.mjs';

/** 服务端名（MCP initialize 的 serverInfo）。 */
export const KB_SERVER_NAME = 'knowledge-mcp';
/** 单条正文最多返回这么多字符（与本地 kb_scene 同一上限）。 */
export const KB_GET_BODY_MAX_CHARS = 16_000;
/** 目录 / 检索返回的元数据列表上限（与本地知识包名单的 12 000 字符上限同档）。 */
export const KB_CATALOG_MAX_CHARS = 12_000;
/** kb_search 不传 limit 时返回的条数。 */
export const KB_SEARCH_DEFAULT_LIMIT = 10;
/** kb_search 的 limit 上限（接口说明里写明，工具描述保持静态）。 */
export const KB_SEARCH_MAX_LIMIT = 50;
const REQUEST_BODY_MAX_BYTES = 1024 * 1024;

export const KB_GET_TOOL = Object.freeze({
  name: 'kb_get',
  description: '从企业知识服务端取一个场景的完整正文，并附包名、场景名、版本、标题、描述与触发词。场景名要精确；同名场景跨包时必须带 pack。',
  inputSchema: {
    type: 'object',
    properties: {
      scene: { type: 'string', description: '场景名（小写字母 / 数字 / 点 / 下划线），按场景目录名或场景内 name 精确匹配，不分大小写' },
      pack: { type: 'string', description: '包名；不写就在已授权的包里找，重名时报 KB_AMBIGUOUS' },
    },
    required: ['scene'],
  },
  annotations: { readOnlyHint: true },
});

export const KB_CATALOG_TOOL = Object.freeze({
  name: 'kb_catalog',
  description: '列出已授权知识包的目录元数据：包名、标题、版本、描述，以及每个场景的场景名、说明与触发词；不含场景正文。按 pack 拉取时返回该包全部场景元数据；不指定包时单次目录响应有 12000 字符上限，超过时会截断并提示按包拉取。',
  inputSchema: {
    type: 'object',
    properties: {
      pack: { type: 'string', description: '只列这个包的目录元数据；不写就列全部已授权包' },
    },
  },
  annotations: { readOnlyHint: true },
});

export const KB_SEARCH_TOOL = Object.freeze({
  name: 'kb_search',
  description: '按关键词或触发词检索已授权知识包里的场景，只返回场景元数据（包、场景、版本、标题、描述、触发词）与排序依据，不含正文；要正文再用 kb_get。limit 默认 10，最多 50。',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '检索词：关键词、触发词或用户原话（多个关键词用空格或标点分隔；原话中出现触发词也会命中）' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回几条命中，默认 10，最多 50（超过按 50 计）' },
    },
    required: ['query'],
  },
  annotations: { readOnlyHint: true },
});

/** tools/list 的静态清单（不随场景数或版本变化）。 */
export const KB_TOOLS = Object.freeze([KB_GET_TOOL, KB_CATALOG_TOOL, KB_SEARCH_TOOL]);

const str = (value) => String(value ?? '').trim();
const lower = (value) => str(value).toLowerCase();

class HttpProblem extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'HttpProblem';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function sendJson(res, status, payload, headers = {}) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function rpcErrorBody(id, code, message, extra) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code: -32000, message: `${code}: ${message}`, data: { code, message, ...extra } },
  };
}

function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        reject(new HttpProblem(413, 'KB_BAD_REQUEST', `请求体超过 ${limit} 字节`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (!tooLarge) reject(error);
    });
  });
}

function sceneFieldMatches(item, needle) {
  return lower(item.name) === needle || lower(item.sceneName) === needle;
}

function findScene(pkg, needle) {
  return pkg.scenes.find((item) => lower(item.folder) === needle || lower(item.scene.name) === needle) ?? null;
}

function scenePayload(pkg, match) {
  const manifest = pkg.manifest;
  const rawBody = String(match.text ?? '');
  const truncated = rawBody.length > KB_GET_BODY_MAX_CHARS;
  const body = truncated
    ? `${rawBody.slice(0, KB_GET_BODY_MAX_CHARS)}\n\n（正文超过 ${KB_GET_BODY_MAX_CHARS} 字符，已截断。）`
    : rawBody;
  return {
    pack: manifest.name,
    version: manifest.version,
    title: manifest.title,
    scene: match.folder,
    sceneName: match.scene.name,
    description: match.scene.description ?? '',
    triggers: Array.isArray(match.scene.triggers) ? match.scene.triggers : [],
    body,
    ...(truncated ? { truncated: true } : {}),
  };
}

function writeAccessRecord(dataDir, identity, { pack, scene, version, result }) {
  appendAudit(dataDir, {
    tenant: identity?.tenant ?? '',
    tokenId: identity?.tokenId ?? '',
    user: identity?.user ?? '',
    pack,
    scene,
    version,
    result,
  });
}

function recordSuccess(dataDir, identity, { pack, scene, version }) {
  // 成功取用必须留下记录：写不进去就抛出，正文不会发出去。
  writeAccessRecord(dataDir, identity, { pack, scene, version, result: 'ok' });
}

/**
 * 取用授权判定（kb_get / kb_search / kb_catalog 共用同一处）。
 * 默认「一包未授权」直接 403；kb_catalog 传 allowEmpty 自行回空目录 + 提示，
 * 但带了 pack 时仍按「没有这个包的授权」报。
 */
function requireGranted(dataDir, identity, packName = '', { allowEmpty = false } = {}) {
  const granted = grantedPacks(dataDir, identity.tenant, identity.user);
  if (!granted.length && !allowEmpty) {
    throw new HttpProblem(403, 'KB_FORBIDDEN', '这个账号还没有被授权任何知识包');
  }
  if (packName && !granted.includes(packName)) {
    throw new HttpProblem(403, 'KB_FORBIDDEN', `凭据有效，但没有包 ${packName} 的授权`);
  }
  return granted;
}

function safePackForAudit(value) {
  const raw = str(value);
  if (!raw) return '';
  try {
    return checkPackName(raw);
  } catch {
    return '';
  }
}

function safeSceneForAudit(value) {
  return lower(str(value)).slice(0, 64);
}

/** 失败尝试的版本：错误里带了就用；否则按包当前索引补上（能确定时）。 */
function versionForAudit(dataDir, pack) {
  if (!pack) return '';
  try {
    return str(readIndexRaw(dataDir, pack)?.version);
  } catch {
    return '';
  }
}

/**
 * 写失败尝试的记录（denied / not_found）。审计写失败只记日志，不掩盖原来的错误响应。
 * 记录里只有包 / 场景 / 版本；检索词与正文一律不进来。
 */
function recordFailure(dataDir, { identity = null, toolName = '', args = {}, error = null, result, log = () => {} }) {
  const requestedPack = toolName === 'kb_get' || toolName === 'kb_catalog' ? safePackForAudit(args?.pack) : '';
  const pack = safePackForAudit(error?.extra?.pack) || requestedPack;
  const scene = toolName === 'kb_get' ? safeSceneForAudit(args?.scene) : '';
  const version = str(error?.extra?.version) || versionForAudit(dataDir, pack);
  try {
    writeAccessRecord(dataDir, identity, { pack, scene, version, result });
  } catch (auditError) {
    log(`kb-mcp 失败取用记录写入失败：${auditError?.message ?? auditError}`);
  }
}

function readGrantedIndexes(dataDir, granted) {
  try {
    return listIndexes(dataDir).filter((item) => granted.includes(item.name));
  } catch (error) {
    throw new HttpProblem(503, 'KB_NOT_READY', `目录索引暂时读不了：${error.message}`);
  }
}

function readIndexOrThrow(dataDir, packName) {
  let raw;
  try {
    raw = readIndexRaw(dataDir, packName);
  } catch (error) {
    throw new HttpProblem(503, 'KB_NOT_READY', `包 ${packName} 的目录元数据暂时读不了：${error.message}`);
  }
  if (!raw) {
    throw new HttpProblem(404, 'KB_NOT_FOUND', `没有这个包，或还没发布过：${packName}`, { pack: packName });
  }
  if (isWithdrawn(raw)) {
    throw new HttpProblem(404, 'KB_NOT_FOUND', `包 ${packName} 已撤下，当前不可取用`, { pack: packName, version: raw.version });
  }
  return raw;
}

function lookupScene({ dataDir, identity, packName, sceneName, asked }) {
  readIndexOrThrow(dataDir, packName);
  let pkg;
  try {
    pkg = loadCurrentPackage(dataDir, packName);
  } catch (error) {
    throw new HttpProblem(503, 'KB_NOT_READY', `包 ${packName} 的当前版本暂时取不到：${error.message}`);
  }
  if (!pkg) {
    throw new HttpProblem(404, 'KB_NOT_FOUND', `包 ${packName} 已撤下或当前不可取用`, { pack: packName });
  }
  const match = findScene(pkg, sceneName);
  if (!match) {
    throw new HttpProblem(404, 'KB_NOT_FOUND', `包 ${packName} 里没有场景 ${asked}`, { pack: packName, version: pkg.manifest.version });
  }
  recordSuccess(dataDir, identity, { pack: pkg.manifest.name, scene: match.folder, version: pkg.manifest.version });
  return scenePayload(pkg, match);
}

function resolveKbGet({ dataDir, identity, args }) {
  const sceneName = lower(args.scene);
  if (!sceneName) throw new HttpProblem(400, 'KB_BAD_ARGS', 'kb_get 要带 scene（场景名）');
  const requestedPack = str(args.pack) ? checkPackName(args.pack) : '';
  const asked = args.scene;
  const granted = requireGranted(dataDir, identity, requestedPack);

  if (requestedPack) {
    return lookupScene({ dataDir, identity, packName: requestedPack, sceneName, asked });
  }

  const indexes = readGrantedIndexes(dataDir, granted);
  const matches = indexes.filter((index) => (index.scenes ?? []).some((item) => sceneFieldMatches(item, sceneName)));
  if (!matches.length) {
    // 被撤下的包不在 listIndexes 里；这里补一句「已撤下」并带上可确定的版本，便于审计时看出原因。
    const withdrawn = [];
    for (const name of granted) {
      let raw = null;
      try {
        raw = readIndexRaw(dataDir, name);
      } catch {
        raw = null;
      }
      if (isWithdrawn(raw)) withdrawn.push({ name, version: raw.version });
    }
    if (withdrawn.length) {
      const label = withdrawn.map((item) => `${item.name}@${item.version}`).join('、');
      const extra = withdrawn.length === 1 ? { pack: withdrawn[0].name, version: withdrawn[0].version } : {};
      throw new HttpProblem(404, 'KB_NOT_FOUND', `已授权的包里没有场景 ${args.scene}；${label} 已撤下，当前不可取用`, extra);
    }
    throw new HttpProblem(404, 'KB_NOT_FOUND', `已授权的包里没有场景 ${args.scene}`);
  }
  if (matches.length > 1) {
    const candidates = matches.map((item) => item.name);
    throw new HttpProblem(409, 'KB_AMBIGUOUS', `场景 ${args.scene} 在多个已授权包里都有：${candidates.join('、')}；请带 pack 参数指定`, { candidates });
  }
  return lookupScene({ dataDir, identity, packName: matches[0].name, sceneName, asked });
}

function sceneMetadata(item) {
  return {
    scene: item.name,
    sceneName: item.sceneName ?? '',
    description: item.description ?? '',
    triggers: Array.isArray(item.triggers) ? item.triggers : [],
  };
}

function packMetadata(index) {
  return {
    name: index.name,
    title: index.title ?? index.name,
    version: index.version,
    description: index.description ?? '',
    scenes: (Array.isArray(index.scenes) ? index.scenes : []).map(sceneMetadata),
  };
}

/**
 * 未指定包时的目录响应受单次上限约束：保留全部可见包的包级元数据，场景按顺序填到上限，
 * 并提示用 pack 逐包拉取（按包拉取返回该包全部场景，不受此上限约束）。
 */
export function fitCatalog(packs) {
  const kept = packs.map((pack) => ({ ...pack, scenes: [] }));
  const hint = `目录超过 ${KB_CATALOG_MAX_CHARS} 字符上限，已截断；请用 pack 参数逐包拉取完整场景元数据。`;
  for (let i = 0; i < packs.length; i += 1) kept[i].scenes.push(...packs[i].scenes);
  if (JSON.stringify({ packs: kept }).length <= KB_CATALOG_MAX_CHARS) return { packs: kept };

  // 预算要把 truncated / hint 也算进去；从后面的场景开始裁，保住所有包的包级元数据。
  const payload = { packs: kept, truncated: true, hint };
  for (let i = kept.length - 1; i >= 0 && JSON.stringify(payload).length > KB_CATALOG_MAX_CHARS; i -= 1) {
    while (kept[i].scenes.length && JSON.stringify(payload).length > KB_CATALOG_MAX_CHARS) kept[i].scenes.pop();
  }
  // 包数极多时连包级元数据都放不下，只能保留能放下的包。
  while (kept.length && JSON.stringify(payload).length > KB_CATALOG_MAX_CHARS) kept.pop();
  return payload;
}

function resolveKbCatalog({ dataDir, identity, args }) {
  const requestedPack = str(args.pack) ? checkPackName(args.pack) : '';
  const granted = requireGranted(dataDir, identity, requestedPack, { allowEmpty: true });
  if (!granted.length) {
    // 账号有效但一包未授权：目录为空并提示找管理员授权，不伪装成服务里没有知识包。
    return {
      packs: [],
      hint: '这个账号还没有被授权任何知识包，请联系管理员授权。',
    };
  }
  if (requestedPack) {
    return { packs: [packMetadata(readIndexOrThrow(dataDir, requestedPack))] };
  }
  return fitCatalog(readGrantedIndexes(dataDir, granted).map(packMetadata));
}

function parseSearchLimit(value) {
  if (value === undefined) return KB_SEARCH_DEFAULT_LIMIT;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new HttpProblem(400, 'KB_BAD_ARGS', `kb_search 的 limit 要是正整数（默认 ${KB_SEARCH_DEFAULT_LIMIT}，最多 ${KB_SEARCH_MAX_LIMIT}）`);
  }
  return Math.min(value, KB_SEARCH_MAX_LIMIT);
}

function resolveKbSearch({ dataDir, identity, args }) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) throw new HttpProblem(400, 'KB_BAD_ARGS', 'kb_search 要带 query（关键词或触发词）');
  const limit = parseSearchLimit(args.limit);
  const granted = requireGranted(dataDir, identity);
  const indexes = readGrantedIndexes(dataDir, granted);
  const terms = searchTerms(query);
  const all = [];
  let order = 0;
  for (const index of indexes) {
    for (const scene of Array.isArray(index.scenes) ? index.scenes : []) {
      const hit = scoreSceneForSearch(index, scene, query, terms);
      if (hit) all.push({ hit, order: order++ });
    }
  }
  all.sort((a, b) => b.hit.score - a.hit.score || a.hit.pack.localeCompare(b.hit.pack, 'en') || a.order - b.order);
  const hits = all.slice(0, limit).map((item) => item.hit);
  if (hits.length) {
    for (const hit of hits) {
      writeAccessRecord(dataDir, identity, {
        pack: hit.pack,
        scene: hit.scene,
        version: hit.version,
        result: 'ok',
      });
    }
  } else {
    writeAccessRecord(dataDir, identity, { pack: '', scene: '', version: '', result: 'not_found' });
  }
  return { query, limit, total: all.length, hits };
}

/**
 * 处理一个 MCP HTTP 请求（也方便单测直接调用）。
 */
export async function handleKbRequest(req, res, { dataDir, log = () => {} }) {
  try {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname !== '/mcp') {
      sendJson(res, 404, { error: { code: 'KB_NOT_FOUND', message: '只有 POST /mcp' } });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: { code: 'KB_METHOD_NOT_ALLOWED', message: 'MCP Streamable HTTP 入口只收 POST /mcp' } }, { allow: 'POST' });
      return;
    }
    let frame;
    try {
      const raw = await readRequestBody(req, REQUEST_BODY_MAX_BYTES);
      frame = raw ? JSON.parse(raw) : null;
    } catch (error) {
      if (error instanceof HttpProblem) {
        sendJson(res, error.status, { jsonrpc: '2.0', id: null, error: { code: -32700, message: `${error.code}: ${error.message}`, data: { code: error.code, message: error.message } } }, error.status === 413 ? { connection: 'close' } : {});
        return;
      }
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'KB_BAD_REQUEST: 请求体不是合法 JSON', data: { code: 'KB_BAD_REQUEST', message: '请求体不是合法 JSON' } } });
      return;
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'KB_BAD_REQUEST: 请求要是单个 JSON-RPC 对象', data: { code: 'KB_BAD_REQUEST', message: '请求要是单个 JSON-RPC 对象' } } });
      return;
    }
    const id = frame.id;
    const method = str(frame.method);
    const params = frame.params && typeof frame.params === 'object' && !Array.isArray(frame.params) ? frame.params : {};

    const bearer = bearerOf(req);
    let identity = null;
    let failedIdentity = null;
    let authProblem = null;
    if (!bearer) {
      authProblem = {
        status: 401,
        code: 'KB_UNAUTHORIZED',
        message: '缺少账号会话凭据或访问令牌（Authorization: Bearer <凭据>）',
      };
    } else if (bearer.startsWith('kba_') || bearer.startsWith('kbas_') || bearer.startsWith('kbcp_')) {
      authProblem = {
        status: 401,
        code: 'KB_UNAUTHORIZED',
        message: '管理员凭据不能用于 MCP 取用',
      };
    } else if (bearer.startsWith(USER_SESSION_PREFIX) || bearer.startsWith(USER_CHANGE_PREFIX)) {
      const session = verifyUserSession(dataDir, bearer, { allowChange: false });
      if (session.ok) {
        identity = { tenant: 'default', tokenId: session.sessionId, user: session.username };
      } else {
        authProblem = sessionFailure(session.reason, 'mcp');
      }
      if (session.username) failedIdentity = { tenant: 'default', tokenId: session.sessionId, user: session.username };
    } else {
      identity = authenticate(dataDir, bearer);
      if (identity) {
        // 令牌必须绑定一个当前仍存在的知识服务账号；账号停用对绑定它的令牌同样立即生效。
        let account = null;
        try {
          account = userAccountStatus(dataDir, identity.user);
        } catch (error) {
          // 账号文件损坏 / 不可读时不能回落旧口径放行：绑定账号的令牌必须失败关闭。
          failedIdentity = identity;
          identity = null;
          authProblem = {
            status: 503,
            code: 'KB_NOT_READY',
            message: error?.message || '使用者账号文件不可读',
          };
        }
        if (!identity) {
          // 上面已经给出 503。
        } else if (!account) {
          identity = null;
          authProblem = {
            status: 401,
            code: 'KB_UNAUTHORIZED',
            message: '访问令牌绑定的知识服务账号不存在（请让管理员重新绑定到已有账号）',
          };
        } else if (account.disabled === true) {
          failedIdentity = identity;
          identity = null;
          authProblem = { status: 403, code: 'KB_ACCOUNT_DISABLED', message: '账号已停用' };
        }
      }
      if (!identity && !authProblem) {
        const found = bearer ? findToken(dataDir, bearer) : null;
        let message = '缺少或无效的访问令牌（Authorization: Bearer <token>）';
        if (found?.revoked) message = '访问令牌已吊销，不能再取用';
        else if (found?.disabled) message = '访问令牌已停用，永久不可再用';
        else if (found?.legacy) message = '这个旧访问令牌还没有绑定知识服务账号，不能取用（请让管理员显式绑定或停用）';
        authProblem = { status: 401, code: 'KB_UNAUTHORIZED', message };
      }
    }
    if (!identity) {
      // 取用尝试被 401 拒绝也留记录：已吊销的令牌仍可按哈希认出原身份，但绝不回正文。
      if (method === 'tools/call') {
        const deniedTool = str(params.name);
        if (deniedTool === 'kb_get' || deniedTool === 'kb_search') {
          const deniedArgs = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
          recordFailure(dataDir, {
            identity: failedIdentity ?? (bearer ? findToken(dataDir, bearer) : null),
            toolName: deniedTool,
            args: deniedArgs,
            result: 'denied',
            log,
          });
        }
      }
      sendJson(
        res,
        authProblem.status,
        rpcErrorBody(id, authProblem.code, authProblem.message),
      );
      return;
    }

    // 通知没有 id：Streamable HTTP 回 202 Accepted + 空 body（JSON-RPC 通知本来就不该有响应）。
    if (!Object.prototype.hasOwnProperty.call(frame, 'id')) {
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === 'initialize') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: KB_SERVER_NAME, version: KB_SERVICE_VERSION },
          instructions: '这是企业知识服务端。先用 tools/list 看工具；kb_catalog 看已授权知识包与场景目录，kb_search 按关键词或触发词找场景，kb_get 按精确场景名取正文（同名场景跨包时带 pack）。',
        },
      });
      return;
    }
    if (method === 'tools/list') {
      sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: KB_TOOLS } });
      return;
    }
    if (method === 'ping') {
      sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method !== 'tools/call') {
      sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `不认识的 MCP 方法：${method}` } });
      return;
    }
    const toolName = str(params.name);
    if (!KB_TOOLS.some((tool) => tool.name === toolName)) {
      sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: `没有这个工具：${toolName || '(空)'}` } });
      return;
    }
    const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
    try {
      let data;
      if (toolName === 'kb_get') data = resolveKbGet({ dataDir, identity, args });
      else if (toolName === 'kb_catalog') data = resolveKbCatalog({ dataDir, identity, args });
      else data = resolveKbSearch({ dataDir, identity, args });
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data) }], isError: false },
      });
    } catch (error) {
      if (error instanceof HttpProblem) {
        if (toolName !== 'kb_catalog') {
          if (error.code === 'KB_FORBIDDEN') {
            recordFailure(dataDir, { identity, toolName, args, error, result: 'denied', log });
          } else if (error.code === 'KB_NOT_FOUND' || error.code === 'KB_AMBIGUOUS') {
            recordFailure(dataDir, { identity, toolName, args, error, result: 'not_found', log });
          }
        }
        sendJson(res, error.status, rpcErrorBody(id, error.code, error.message, error.extra));
        return;
      }
      if (error instanceof KbError) {
        // 参数类错误（比如包名不合法）回 400；数据目录损坏之类回 503，不把栈给客户端。
        const status = error.code === 'KB_BAD_ARGS' ? 400 : 503;
        const code = error.code === 'KB_BAD_ARGS' ? 'KB_BAD_ARGS' : 'KB_NOT_READY';
        sendJson(res, status, rpcErrorBody(id, code, error.message));
        return;
      }
      throw error;
    }
  } catch (error) {
    log(`kb-mcp 请求处理失败：${error?.stack ?? error}`);
    if (!res.headersSent) {
      sendJson(res, 500, rpcErrorBody(null, 'KB_INTERNAL', '服务端内部错误'));
    } else {
      res.end();
    }
  }
}

/** 建一个知识服务端 HTTP server（还没 listen）。 */
export function createKbHttpServer({ dataDir, log = () => {} }) {
  const place = paths(dataDir);
  return createServer((req, res) => {
    const pathname = (() => {
      try {
        return new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      } catch {
        return '';
      }
    })();
    const isAdmin = pathname === '/admin' || pathname.startsWith('/admin/');
    const isAuth = pathname === '/auth' || pathname.startsWith('/auth/');
    const handler = isAdmin ? handleAdminRequest : isAuth ? handleUserAuthRequest : handleKbRequest;
    handler(req, res, { dataDir: place.data, log }).catch((error) => {
      log(`kb-mcp 未捕获错误：${error?.stack ?? error}`);
      if (!res.headersSent) {
        if (isAdmin || isAuth) {
          const body = Buffer.from(JSON.stringify({ ok: false, code: 'KB_INTERNAL', message: '服务端内部错误' }), 'utf8');
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length });
          res.end(body);
        } else {
          sendJson(res, 500, rpcErrorBody(null, 'KB_INTERNAL', '服务端内部错误'));
        }
      }
    });
  });
}

/**
 * 启动知识服务端（独立进程用）。
 * @returns {Promise<{server:object, host:string, port:number, url:string, close:Function}>}
 */
export async function startKbServer({ dataDir, host = '127.0.0.1', port = 8730, log = () => {} }) {
  const place = paths(dataDir);
  const runCleanup = () => {
    try {
      const summary = cleanupAudit(place.data);
      if (summary.filesScanned || summary.filesRemoved) {
        log(`kb-mcp 取用记录清理：删除 ${summary.recordsRemoved} 条过期记录，留下 ${summary.recordsKept} 条（保留 ${summary.retentionDays} 天）`);
      }
    } catch (error) {
      log(`kb-mcp 取用记录清理失败：${error?.message ?? error}`);
    }
  };
  // 启动先清一次（配置直接读数据目录，改完下一次清理就生效）；之后每小时检查一次，月末跨月后的文件也会及时清掉。
  runCleanup();
  const cleanupTimer = setInterval(runCleanup, 60 * 60 * 1000);
  cleanupTimer.unref?.();
  const server = createKbHttpServer({ dataDir: place.data, log });
  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      server.once('error', onError);
      server.listen(port, host, () => {
        server.off('error', onError);
        resolve();
      });
    });
  } catch (error) {
    clearInterval(cleanupTimer);
    throw error;
  }
  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return {
    server,
    host,
    port: actualPort,
    url: `http://${shownHost}:${actualPort}/mcp`,
    close: () =>
      new Promise((resolve) => {
        clearInterval(cleanupTimer);
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
