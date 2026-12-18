/**
 * 远程知识源客户端（票 07）：目录元数据同步、磁盘缓存、远程伪技能与显式取用。
 *
 * 这里只做「元数据」：同步时只把包 / 场景的标题、版本、说明、触发词落盘，
 * 场景正文永远按需从远程 `kb_get` 取，绝不写进缓存。令牌由宿主的 `credentials.resolve(引用名)`
 * 当场解析，不落配置、不写日志、不进缓存文件。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSession } from '../mcp/host.mjs';
import { KB_INDEX_CHARS, KB_INDEX_SCENES, KB_SKILL_PREFIX, clipLine } from '../skills.mjs';

const KB_REMOTE_PACK_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const CACHE_VERSION = 1;
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10_000;
const RETRY_FLOOR_MS = 30_000;
const CACHE_DIR_NAME = 'kb-remote';
const CACHE_FILE_NAME = 'catalog.json';

function envAtLeast20(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 20 ? raw : fallback;
}

function uniqueStrings(values, limit) {
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    const text = String(value ?? '').trim();
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function projectScene(raw) {
  const scene = String(raw?.scene ?? raw?.name ?? '').trim();
  if (!scene) return null;
  return {
    scene,
    sceneName: String(raw?.sceneName ?? '').trim(),
    description: String(raw?.description ?? '').trim(),
    triggers: uniqueStrings(raw?.triggers, 20),
  };
}

/** 只投影白名单字段：服务端即使多给正文 / 未知字段，也不会被带进内存或缓存。 */
function projectPack(raw) {
  const name = String(raw?.name ?? '').trim();
  if (!KB_REMOTE_PACK_RE.test(name)) return null;
  return {
    name,
    title: String(raw?.title ?? name).trim() || name,
    version: String(raw?.version ?? '').trim(),
    description: String(raw?.description ?? '').trim(),
    scenes: (Array.isArray(raw?.scenes) ? raw.scenes : []).map(projectScene).filter(Boolean),
  };
}

function projectHit(raw) {
  const pack = String(raw?.pack ?? '').trim();
  const scene = String(raw?.scene ?? '').trim();
  if (!pack || !scene) return null;
  const matched = (Array.isArray(raw?.matched) ? raw.matched : []).slice(0, 40).map((item) => ({
    kind: String(item?.kind ?? ''),
    field: String(item?.field ?? ''),
    value: String(item?.value ?? ''),
  }));
  return {
    pack,
    version: String(raw?.version ?? '').trim(),
    title: String(raw?.title ?? pack).trim() || pack,
    scene,
    sceneName: String(raw?.sceneName ?? '').trim(),
    description: String(raw?.description ?? '').trim(),
    triggers: uniqueStrings(raw?.triggers, 20),
    score: Number.isFinite(Number(raw?.score)) ? Number(raw.score) : 0,
    matchedBy: uniqueStrings(raw?.matchedBy, 4),
    matched,
  };
}

function selectedScene(raw, fallbackPack, fallbackScene) {
  return {
    pack: String(raw?.pack ?? fallbackPack ?? '').trim(),
    version: String(raw?.version ?? '').trim(),
    title: String(raw?.title ?? raw?.pack ?? fallbackPack ?? '').trim(),
    scene: String(raw?.scene ?? fallbackScene ?? '').trim(),
    sceneName: String(raw?.sceneName ?? '').trim(),
    description: String(raw?.description ?? '').trim(),
    triggers: uniqueStrings(raw?.triggers, 40),
    body: String(raw?.body ?? ''),
    truncated: raw?.truncated === true,
  };
}

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
}

function kbError(code, message, extra = {}) {
  const error = new Error(message);
  error.kbError = { code, message, ...extra };
  return error;
}

function parseJsonObject(text, what) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw kbError('KB_REMOTE_BAD_RESPONSE', `远程知识源返回的 ${what} 不是 JSON。`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw kbError('KB_REMOTE_BAD_RESPONSE', `远程知识源返回的 ${what} 格式不对。`);
  }
  return value;
}

function mapRemoteError(error, tokenRef) {
  if (error?.kbError) return error.kbError;
  const status = Number(error?.statusCode ?? error?.status ?? 0) || 0;
  const rpc = error?.rpcError && typeof error.rpcError === 'object' ? error.rpcError : null;
  const rpcData = rpc?.data && typeof rpc.data === 'object' ? rpc.data : null;
  const rpcCode = String(rpcData?.code ?? rpc?.code ?? '').trim();
  const serverMessage = String(rpcData?.message ?? rpc?.message ?? '').trim();
  if (status === 401 || rpcCode === 'KB_UNAUTHORIZED') {
    return { code: 'KB_UNAUTHORIZED', message: '远程知识源鉴权失败：令牌缺失、无效或已吊销。' };
  }
  if (status === 403 || rpcCode === 'KB_FORBIDDEN') {
    return {
      code: 'KB_FORBIDDEN',
      message: `远程知识源未授权：${serverMessage || '这个令牌没有访问该知识包的权限。'}`,
    };
  }
  if (status === 404 || rpcCode === 'KB_NOT_FOUND') {
    return {
      code: 'KB_NOT_FOUND',
      message: `远程知识源没找到请求的包或场景：${serverMessage || '它可能不存在或已被撤下。'}`,
    };
  }
  if (status === 409 || rpcCode === 'KB_AMBIGUOUS') {
    const candidates = Array.isArray(rpcData?.candidates)
      ? rpcData.candidates.map((item) => String(item ?? '')).filter(Boolean)
      : [];
    return {
      code: 'KB_AMBIGUOUS',
      message: serverMessage || '远程知识源里同名场景在多个包里重名，需要带 pack 指定。',
      candidates,
    };
  }
  if (status) {
    const unavailable = [502, 503, 504].includes(status) || rpcCode === 'KB_NOT_READY';
    if (unavailable) {
      return {
        code: 'KB_REMOTE_UNAVAILABLE',
        message: `远程知识源现在不可用：服务端未就绪（HTTP ${status}${rpcCode ? ` / ${rpcCode}` : ''}）${serverMessage ? `：${serverMessage}` : ''}。`,
      };
    }
    return {
      code: 'KB_REMOTE_HTTP',
      message: `远程知识源返回 HTTP ${status}${rpcCode ? `（${rpcCode}）` : ''}。`,
    };
  }
  const text = String(error?.message ?? error ?? '');
  if (/超时|timeout/i.test(text)) {
    return { code: 'KB_REMOTE_UNAVAILABLE', message: '远程知识源超时（本次请求没有按时返回）。' };
  }
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|network/i.test(text)) {
    return { code: 'KB_REMOTE_UNAVAILABLE', message: '连不上远程知识源（服务不可达或地址不对）。' };
  }
  return {
    code: 'KB_REMOTE_UNAVAILABLE',
    message: tokenRef ? `远程知识源暂时不可用（凭据引用「${tokenRef}」）。` : '远程知识源暂时不可用。',
  };
}

function remoteKbSkill(pack, root) {
  const name = `${KB_SKILL_PREFIX}${pack.name}`;
  const scenes = pack.scenes ?? [];
  const shown = scenes.slice(0, KB_INDEX_SCENES);
  const triggers = uniqueStrings(scenes.flatMap((scene) => scene.triggers ?? []), 8);
  const lines = [
    `# ${name} · ${pack.title || pack.name}${pack.version ? `（v${pack.version}）` : ''}`,
    '',
    '来源：远程知识源；场景正文按需从远程知识源取，本机没有。',
    `共 ${scenes.length} 条场景。`,
    ...(triggers.length ? [`触发词：${triggers.join(' / ')}`] : []),
    `完整目录用 kb_catalog({pack:"${pack.name}"})；单条正文用 kb_scene({scene:"场景名", pack:"${pack.name}"})。`,
    '',
    '## 场景索引',
    '',
    ...shown.map((scene) => `- ${scene.scene}：${clipLine(scene.description, 40)}`
      + `${scene.triggers?.length ? `（触发词：${scene.triggers.slice(0, 5).join('、')}）` : ''}`),
  ];
  if (scenes.length > shown.length) {
    lines.push(`- ……还有 ${scenes.length - shown.length} 条；索引已截断，完整目录用 kb_catalog({pack:"${pack.name}"})。`);
  }
  let body = lines.join('\n');
  if (body.length > KB_INDEX_CHARS) {
    const note = `\n……（索引已截断；完整目录用 kb_catalog({pack:"${pack.name}"})，取正文用 kb_scene({scene:"场景名", pack:"${pack.name}"})）`;
    body = `${body.slice(0, Math.max(0, KB_INDEX_CHARS - note.length))}${note}`;
  }
  const description = `远程知识源：${pack.title || pack.name}${pack.version ? `（v${pack.version}）` : ''}：${scenes.length} 条场景`
    + `${triggers.length ? `；触发词：${triggers.join(' / ')}` : ''}`
    + '（正文按需从远程知识源取，本机没有）';
  return {
    name,
    description: clipLine(description, 220),
    body,
    dir: root,
    file: '',
    folder: name,
    modelInvocable: true,
    userInvocable: true,
    source: 'bundled',
  };
}

/**
 * @param {{readConfig?: () => {url?: string, tokenRef?: string, remoteUrl?: string, remoteTokenRef?: string, remoteOnly?: boolean},
 *          resolveToken?: (ref: string) => Promise<string|{value?: string}|undefined>|string|{value?: string}|undefined,
 *          stateDir: string, ttlMs?: number, timeoutMs?: number,
 *          log?: (line: string) => void, onChange?: () => void}} options
 */
export function createKbRemoteSource({
  readConfig = () => ({}),
  resolveToken = async () => undefined,
  stateDir,
  ttlMs = envAtLeast20('SEEACT_KB_REMOTE_TTL_MS', DEFAULT_TTL_MS),
  timeoutMs = envAtLeast20('SEEACT_KB_REMOTE_TIMEOUT_MS', DEFAULT_TIMEOUT_MS),
  log = () => {},
  onChange = () => {},
} = {}) {
  const cacheDir = join(stateDir, CACHE_DIR_NAME);
  const cacheFile = join(cacheDir, CACHE_FILE_NAME);
  let cfg = { url: '', tokenRef: '', remoteOnly: false };
  let key = '';
  let packs = [];
  let syncedAt = 0;
  let error = null;
  let lastAttempt = 0;
  let inflight = null;
  let inflightKey = '';
  let disposed = false;

  function readConfigNow() {
    const raw = readConfig() ?? {};
    return {
      url: String(raw.url ?? raw.remoteUrl ?? '').trim(),
      tokenRef: String(raw.tokenRef ?? raw.remoteTokenRef ?? '').trim(),
      remoteOnly: raw.remoteOnly === true,
    };
  }

  function notifyChange() {
    try {
      onChange();
    } catch {
      /* 宿主缓存失效失败不能影响同步 */
    }
  }

  /** 取用 / 检索 / 探活失败也记进共享错误，后续 kb_catalog 能说明「远程最近为什么失败」；只有目录同步成功才清掉。 */
  function noteFailure(mapped, what = '访问失败') {
    error = mapped;
    try { log(`[seeact-kb] 远程知识源${what}（${mapped.code}）：${mapped.message}`); } catch { /* */ }
  }

  function loadCache(url) {
    packs = [];
    syncedAt = 0;
    let doc;
    try {
      doc = JSON.parse(readFileSync(cacheFile, 'utf8'));
    } catch {
      return;
    }
    if (!doc || Number(doc.version) !== CACHE_VERSION || String(doc.source ?? '') !== url || !Array.isArray(doc.packs)) {
      return;
    }
    packs = doc.packs.map(projectPack).filter(Boolean);
    syncedAt = Number(doc.syncedAt) > 0 ? Number(doc.syncedAt) : Date.now();
  }

  function writeCache(url, packList, stamp) {
    mkdirSync(cacheDir, { recursive: true });
    const doc = {
      version: CACHE_VERSION,
      source: url,
      syncedAt: stamp,
      packs: packList.map(projectPack).filter(Boolean),
    };
    const tmp = `${cacheFile}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
      renameSync(tmp, cacheFile);
    } catch (writeError) {
      try { rmSync(tmp, { force: true }); } catch { /* */ }
      throw writeError;
    }
  }

  function adoptConfig() {
    const next = readConfigNow();
    const nextKey = next.url ? `${next.url}\u0000${next.tokenRef}` : '';
    if (nextKey === key && next.remoteOnly === cfg.remoteOnly) {
      return { changed: false, configured: Boolean(next.url), connectionChanged: false };
    }
    const connectionChanged = nextKey !== key;
    cfg = next;
    key = nextKey;
    if (connectionChanged) {
      packs = [];
      syncedAt = 0;
      error = null;
      lastAttempt = 0;
      if (next.url) loadCache(next.url);
    }
    notifyChange();
    return { changed: true, configured: Boolean(next.url), connectionChanged };
  }

  async function tokenFor(ref) {
    if (!ref) {
      throw kbError('KB_REMOTE_NO_CREDENTIAL', '没有配置令牌凭据引用（remoteTokenRef），所以不能访问远程知识源。');
    }
    let resolved;
    try {
      resolved = await resolveToken(ref);
    } catch {
      throw kbError('KB_REMOTE_NO_CREDENTIAL', `凭据引用「${ref}」解析失败（本机凭据服务不可用或没有这个引用）。`);
    }
    const value = typeof resolved === 'string' ? resolved : resolved?.value;
    if (!value) {
      throw kbError('KB_REMOTE_NO_CREDENTIAL', `凭据引用「${ref}」没有对应的令牌。`);
    }
    return String(value);
  }

  function checkedUrl(raw) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw kbError('KB_REMOTE_BAD_URL', '远程知识源地址不是有效的 http(s) 地址。');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw kbError('KB_REMOTE_BAD_URL', '远程知识源地址不是有效的 http(s) 地址。');
    }
    return parsed.toString();
  }

  async function makeSession(url, token) {
    return createSession({
      name: 'kb-remote',
      transport: 'http',
      url,
      headers: { authorization: `Bearer ${token}` },
      timeoutMs,
    }, { log: () => {} });
  }

  async function fetchCatalog(runCfg) {
    const url = checkedUrl(runCfg.url);
    const token = await tokenFor(runCfg.tokenRef);
    const session = await makeSession(url, token);
    try {
      const listed = await session.callTool('kb_catalog', {});
      if (!listed.ok) throw kbError('KB_REMOTE_BAD_RESPONSE', '远程知识源没有返回目录。');
      const doc = parseJsonObject(listed.text, '目录');
      const rows = Array.isArray(doc.packs) ? doc.packs : [];
      const result = [];
      for (const row of rows) {
        const name = String(row?.name ?? '').trim();
        if (!name) continue;
        let full = row;
        try {
          const detail = await session.callTool('kb_catalog', { pack: name });
          if (detail.ok) {
            const packDoc = parseJsonObject(detail.text, '目录');
            const found = (Array.isArray(packDoc.packs) ? packDoc.packs : [])
              .find((item) => String(item?.name ?? '').trim() === name);
            if (found) full = found;
          }
        } catch (detailError) {
          const status = Number(detailError?.statusCode ?? 0);
          if (status !== 403 && status !== 404) throw detailError;
        }
        const projected = projectPack(full);
        if (projected) result.push(projected);
      }
      return result;
    } finally {
      try { await session.dispose(); } catch { /* */ }
    }
  }

  function refresh() {
    if (disposed) return Promise.resolve();
    adoptConfig();
    if (!cfg.url) return Promise.resolve();
    if (inflight && inflightKey === key) return inflight;
    const runKey = key;
    const runCfg = { ...cfg };
    lastAttempt = Date.now();
    let promise;
    promise = (async () => {
      try {
        const nextPacks = await fetchCatalog(runCfg);
        if (disposed || key !== runKey) return;
        const stamp = Date.now();
        packs = nextPacks;
        syncedAt = stamp;
        error = null;
        try {
          writeCache(runCfg.url, packs, stamp);
        } catch (writeError) {
          try { log(`[seeact-kb] 远程目录缓存写盘失败：${writeError?.message ?? writeError}`); } catch { /* */ }
        }
        notifyChange();
      } catch (syncError) {
        if (disposed || key !== runKey) return;
        noteFailure(mapRemoteError(syncError, runCfg.tokenRef), '同步失败');
      } finally {
        if (inflight === promise) {
          inflight = null;
          inflightKey = '';
        }
      }
    })();
    inflight = promise;
    inflightKey = key;
    return promise;
  }

  function snapshot() {
    return {
      configured: Boolean(cfg.url),
      url: cfg.url,
      packs,
      syncedAt,
      error,
    };
  }

  async function ensureFresh() {
    adoptConfig();
    if (!cfg.url) return snapshot();
    const now = Date.now();
    const hasCatalog = packs.length > 0 || syncedAt > 0;
    if (hasCatalog) {
      const retryMs = Math.min(ttlMs, RETRY_FLOOR_MS);
      if (now - syncedAt >= ttlMs && !(lastAttempt > 0 && now - lastAttempt < retryMs)) refresh();
      return snapshot();
    }
    if (inflight && inflightKey === key) {
      await inflight;
      return snapshot();
    }
    const retryMs = Math.min(ttlMs, RETRY_FLOOR_MS);
    if (lastAttempt > 0 && now - lastAttempt < retryMs) return snapshot();
    await refresh();
    return snapshot();
  }

  async function pseudoSkills() {
    adoptConfig();
    if (!cfg.url) return [];
    await ensureFresh();
    return packs.map((pack) => remoteKbSkill(pack, cacheDir));
  }

  async function search(query, limit = 50) {
    adoptConfig();
    if (!cfg.url) return fail('KB_REMOTE_UNCONFIGURED', '还没配置远程知识源。');
    try {
      const url = checkedUrl(cfg.url);
      const token = await tokenFor(cfg.tokenRef);
      const session = await makeSession(url, token);
      try {
        const result = await session.callTool('kb_search', {
          query,
          limit: Math.min(50, Math.max(1, Number(limit) || 50)),
        });
        if (!result.ok) {
          const mapped = { code: 'KB_REMOTE_UNAVAILABLE', message: '远程知识源没有返回检索结果。' };
          noteFailure(mapped);
          return fail('KB_REMOTE_UNAVAILABLE', mapped.message);
        }
        const doc = parseJsonObject(result.text, '检索结果');
        const hits = (Array.isArray(doc.hits) ? doc.hits : []).map(projectHit).filter(Boolean);
        return { ok: true, hits };
      } finally {
        try { await session.dispose(); } catch { /* */ }
      }
    } catch (searchError) {
      const mapped = mapRemoteError(searchError, cfg.tokenRef);
      noteFailure(mapped);
      return { ok: false, error: mapped };
    }
  }

  async function getScene({ scene, pack } = {}) {
    adoptConfig();
    if (!cfg.url) return fail('KB_REMOTE_UNCONFIGURED', '还没配置远程知识源。');
    const sceneName = String(scene ?? '').trim();
    let packName = String(pack ?? '').trim().replace(/^kb-/, '').toLowerCase();
    if (!sceneName) return fail('KB_SCENE_INVALID_ARGS', 'kb_scene 要带场景名。');
    if (!packName) {
      const needle = sceneName.toLowerCase();
      const matches = [];
      for (const item of packs) {
        for (const row of item.scenes ?? []) {
          if (row.scene.toLowerCase() === needle || (row.sceneName && row.sceneName.toLowerCase() === needle)) {
            matches.push({ pack: item.name, scene: row.scene });
          }
        }
      }
      if (matches.length > 1) {
        return fail('KB_SCENE_AMBIGUOUS', `场景名「${sceneName}」在多个包里重名，加上 pack 再调一次。`, { candidates: matches });
      }
      if (!matches.length) {
        return fail('KB_SCENE_NOT_FOUND', `远程知识源的目录里没找到场景「${sceneName}」。`);
      }
      packName = matches[0].pack;
    }
    try {
      const url = checkedUrl(cfg.url);
      const token = await tokenFor(cfg.tokenRef);
      const session = await makeSession(url, token);
      try {
        const result = await session.callTool('kb_get', { scene: sceneName, pack: packName });
        if (!result.ok) {
          const mapped = { code: 'KB_REMOTE_UNAVAILABLE', message: '远程知识源没有返回这个场景的正文。' };
          noteFailure(mapped);
          return fail('KB_SCENE_UNAVAILABLE', mapped.message, { pack: packName, scene: sceneName });
        }
        const doc = parseJsonObject(result.text, '场景正文');
        const selected = selectedScene(doc, packName, sceneName);
        if (!selected.body.trim()) {
          return fail('KB_SCENE_EMPTY', `远程场景「${sceneName}」没有正文。`, { pack: packName, scene: sceneName });
        }
        return { ok: true, scene: selected };
      } finally {
        try { await session.dispose(); } catch { /* */ }
      }
    } catch (getError) {
      const mapped = mapRemoteError(getError, cfg.tokenRef);
      noteFailure(mapped);
      return { ok: false, error: mapped };
    }
  }

  /**
   * 轻量鉴权探活：只建 MCP 会话做 initialize / tools/list，不取目录、不写取用记录。
   * 显式 kb_catalog 在渲染缓存目录前调用，令牌失效 / 服务不可达才能在下一次 kb_catalog 直接说明原因；
   * 目录元数据仍按 TTL 走 ensureFresh，失败只记共享错误、不清缓存。
   */
  async function verifyAccess() {
    adoptConfig();
    if (!cfg.url) return fail('KB_REMOTE_UNCONFIGURED', '还没配置远程知识源。');
    try {
      const url = checkedUrl(cfg.url);
      const token = await tokenFor(cfg.tokenRef);
      const session = await makeSession(url, token);
      try {
        await session.listTools();
        return { ok: true };
      } finally {
        try { await session.dispose(); } catch { /* */ }
      }
    } catch (probeError) {
      const mapped = mapRemoteError(probeError, cfg.tokenRef);
      noteFailure(mapped);
      return { ok: false, error: mapped };
    }
  }

  const timer = setInterval(() => {
    try {
      if (disposed) return;
      const adopted = adoptConfig();
      if (adopted.configured) refresh();
    } catch {
      /* 定时刷新出错也不能抛到宿主 */
    }
  }, Math.max(50, ttlMs));
  timer.unref?.();

  return {
    cacheDir,
    cacheFile,
    configured: () => Boolean(cfg.url),
    isRemoteOnly() {
      try { adoptConfig(); } catch { /* 读不到配置时沿用上一次已知模式 */ }
      return cfg.remoteOnly === true;
    },
    adoptConfig,
    refresh,
    ensureFresh,
    snapshot,
    pseudoSkills,
    verifyAccess,
    search,
    getScene,
    dispose() {
      disposed = true;
      clearInterval(timer);
    },
  };
}

export const KB_REMOTE_DEFAULT_TTL_MS = DEFAULT_TTL_MS;
