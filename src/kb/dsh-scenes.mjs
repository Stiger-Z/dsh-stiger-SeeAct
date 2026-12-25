/**
 * DSH 侧知识包场景的读取、自动命中与 `kb_scene` 工具（2026-12-16）。
 *
 * 独立版从 `scenes.mjs` 拿的是解密后的 `scene.body`；DSH 这边过去只把包合成 `kb-*` 索引，
 * 让人 `file read scene.md` —— 磁盘上那是 `kb1:` / `kb2:` 密文。这里统一走 `readScenes()`：
 *   - 自动命中：`agent/pre-step` 里只扫 `source.kind === 'user'` 的真实用户消息，命中后把正文作为
 *     instructions 上下文追加到本轮，措辞沿用独立版 `buildGuide()`（最多 3 条 / 12000 字符）。
 *   - 显式入口：`kb_scene({scene})` 返回那一条的明文正文；`kb_scene({pack})` 列出包内可用场景。
 * 只处理 `kbPkg` 合法的知识包场景；普通场景仍由主插件行的 `skill` 工具负责。
 */
import { randomUUID } from 'node:crypto';
import {
  MAX_BODY,
  MAX_HIT_SCENES,
  MAX_HIT_TOTAL,
  buildGuide,
  describeLock,
  readScenes,
  scoreSceneForSearch,
  searchTerms,
  triggerHitScore,
} from '../scenes.mjs';
import { KB_INDEX_CHARS, KB_INDEX_SCENES, KB_SCENE_TOOL, KB_SKILL_PREFIX, clipLine } from '../skills.mjs';

const KB_PACK_RE = /^[a-z][a-z0-9._-]{0,63}$/;
/** 与 `skills.mjs` 的索引缓存同档：场景多时一次读盘约 0.8 秒，短缓存避免每步重复付。 */
const KB_SCENE_CACHE_MS = 30_000;
/** `kb_scene({scene})` 的单条正文上限；本机现有知识包最大一条约 6.5k 字，16k 不会截到。 */
export const KB_SCENE_BODY_MAX_CHARS = 16_000;
/** `kb_scene({pack})` 的整包名单上限；现有最大包 73 条，约 8k 字。 */
export const KB_PACK_LIST_MAX_CHARS = 12_000;
const CANDIDATE_LIMIT = 20;
/** 票 08：远程知识源自动命中的整体预算（毫秒）—— 同一步里所有远程正文取回合计不超过它。 */
export const KB_REMOTE_HIT_BUDGET_MS = 2000;
/** 票 08：同会话正文内存缓存的 TTL（毫秒，默认 5 分钟）；台架可用环境变量缩短。 */
export const KB_REMOTE_BODY_TTL_MS = 5 * 60 * 1000;

function remoteBodyTtlMs() {
  const raw = Number(process.env.SEEACT_KB_REMOTE_BODY_TTL_MS);
  return Number.isFinite(raw) && raw >= 20 ? raw : KB_REMOTE_BODY_TTL_MS;
}

let sceneCache = null;

/** 测试 / 重装知识包后拿最新一份时调用。 */
export function clearKbSceneCache() {
  sceneCache = null;
}

/**
 * 读本机所有知识包场景（已解密；只留 `kbPkg` 合法的）。读盘失败当没有场景，不让它挡着对话。
 * @param {string} [dir] 场景根目录，默认 `<状态目录>\scenes`
 * @returns {Array}
 */
export function readKbScenes(dir = undefined) {
  const key = dir ?? '';
  const now = Date.now();
  if (sceneCache && sceneCache.key === key && now - sceneCache.at < KB_SCENE_CACHE_MS) return sceneCache.rows;
  let rows;
  try {
    rows = (readScenes(dir) ?? []).filter((scene) => KB_PACK_RE.test(String(scene?.kbPkg ?? '').trim()));
  } catch {
    return [];
  }
  sceneCache = { key, at: now, rows };
  return rows;
}

function modelVisible(scene) {
  return scene?.enabled !== false && scene.modelInvocable !== false && scene.status !== 'archived';
}

function packNameOf(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  return (raw.startsWith(KB_SKILL_PREFIX) ? raw.slice(KB_SKILL_PREFIX.length) : raw).toLowerCase();
}

function triggerLine(scene) {
  const triggers = (scene.triggers ?? []).map((item) => String(item ?? '').trim()).filter(Boolean);
  return triggers.length ? `（触发词：${triggers.slice(0, 5).join('、')}）` : '';
}

function availablePacks(rows) {
  return [...new Set(rows.map((scene) => scene.kbPkg))].sort((a, b) => String(a).localeCompare(String(b), 'en'));
}

function failure(text, code, extra = {}) {
  return { text, meta: { ok: false, code, ...extra } };
}

const REMOTE_ONLY_TEXT = '已开启「仅远程模式」，本机知识包不参与取用；关闭这个开关后本机包会恢复。';

/** 仅远程模式打开时，本机知识包对技能 / 工具 / 自动命中一律不可见。 */
function localKbAllowed(remote) {
  if (!remote || typeof remote.isRemoteOnly !== 'function') return true;
  try {
    return remote.isRemoteOnly() !== true;
  } catch {
    return true;
  }
}

function remoteOnlyNote(localAllowed) {
  return localAllowed ? '' : `\n（${REMOTE_ONLY_TEXT}）`;
}

function sceneNoRemoteSourceFailure() {
  return failure(
    `${REMOTE_ONLY_TEXT}当前还没有配置远程知识源；请先配置远程知识源，或关闭「仅远程模式」后重试。`,
    'KB_SCENE_NO_PACKS',
  );
}

/**
 * 用户消息的正文（只认 DSH 标成 `source.kind === 'user'` 的消息；插件注入的不算）。
 * @param {Array} messages
 * @returns {string}
 */
export function humanTaskText(messages) {
  const parts = [];
  for (const message of messages ?? []) {
    if (message?.role !== 'user' || message?.source?.kind !== 'user') continue;
    for (const block of message?.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text) parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

/**
 * 给 DSH 的自动命中文本：沿用独立版 `buildGuide()`，只把「拿不准再看什么」改成 `kb_scene`。
 * 不注入空串（没命中就不占上下文）。
 * @param {string} task 用户消息正文
 * @param {{dir?: string, rows?: Array}} [options]
 * @returns {string}
 */
export function buildKbGuideText(task, { dir = undefined, rows = undefined } = {}) {
  const guide = buildGuide(rows ?? readKbScenes(dir), task, {
    reader: `${KB_SCENE_TOOL}({scene:"名字"})`,
    fullBody: (scene) => `要看全文再调 ${KB_SCENE_TOOL}({scene:"${scene.name}"})`,
  });
  if (!guide) return '';
  return [
    '<system-reminder>',
    `以下是本机知识包按这句话的触发词自动命中的场景正文（已解密），照它执行；要别的场景正文用 ${KB_SCENE_TOOL}：`,
    '',
    guide,
    '</system-reminder>',
  ].join('\n');
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** 构造一条 DSH UserMessage 形状的只读上下文（不依赖宿主 `@deepseek-ai/dsh-llm` 包）。 */
export function createKbContextMessage(text) {
  return deepFreeze({
    role: 'user',
    id: randomUUID(),
    content: [{ type: 'text', text: String(text) }],
    source: { kind: 'seeact-kb', form: 'instructions' },
  });
}

/**
 * 远程知识源自动命中（票 08）：用跟本地同一套触发词口径匹配远程目录元数据，
 * 同一轮的远程正文取回共享一个整体 2 秒预算；超时 / 失败时降级为「命中的场景名 + 调 kb_scene 的提示」，
 * 取回的正文只留在会话内存里（TTL 5 分钟），不写盘。
 */
function remoteSceneCall(hit) {
  return `${KB_SCENE_TOOL}({scene:"${hit.scene}", pack:"${hit.pack}"})`;
}

const anonymousAgentKeys = new WeakMap();
let anonymousAgentSeq = 0;

function sessionCacheKey(agent) {
  if (agent && (typeof agent === 'object' || typeof agent === 'function')) {
    const id = agent.id ?? agent.session?.id;
    if (typeof id === 'string' && id) return `id:${id}`;
    let key = anonymousAgentKeys.get(agent);
    if (!key) {
      anonymousAgentSeq += 1;
      key = `obj:${anonymousAgentSeq}`;
      anonymousAgentKeys.set(agent, key);
    }
    return key;
  }
  if (typeof agent === 'string' && agent) return `id:${agent}`;
  return 'default';
}

/** 给一个 Promise 套上共享截止时间与取消信号；只返回状态，不抛错。 */
function raceBudget(promise, deadline, signal) {
  if (signal?.aborted) return Promise.resolve({ status: 'aborted' });
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { signal?.removeEventListener?.('abort', onAbort); } catch { /* 忽略 */ }
      resolve(value);
    };
    const onAbort = () => finish({ status: 'aborted' });
    timer = setTimeout(() => finish({ status: 'timeout' }), Math.max(0, deadline - Date.now()));
    timer.unref?.();
    try { signal?.addEventListener?.('abort', onAbort, { once: true }); } catch { /* 忽略 */ }
    Promise.resolve(promise).then(
      (value) => finish({ status: 'ok', value }),
      (error) => finish({ status: 'error', error }),
    );
  });
}

/** 远程命中排序口径与本地 buildGuide 一致（命中多的先，同分按包名 / 场景名稳定排序）。 */
function sortRemoteHits(hits) {
  return hits.sort((a, b) => b.score - a.score
    || String(a.pack).localeCompare(String(b.pack), 'en')
    || String(a.scene).localeCompare(String(b.scene), 'en'));
}

/** 正文缓存键：包名 + 场景名。 */
function sceneCacheKey(pack, scene) {
  return `${pack}\u0000${scene}`;
}

/** 用远程目录元数据做触发词匹配。 */
function remoteHitList(snapshot, task) {
  const hits = [];
  for (const pack of snapshot?.packs ?? []) {
    const name = String(pack?.name ?? '').trim();
    if (!name) continue;
    for (const scene of pack.scenes ?? []) {
      const sceneName = String(scene?.scene ?? '').trim();
      if (!sceneName) continue;
      const triggers = (scene.triggers ?? []).map((item) => String(item ?? '').trim()).filter(Boolean);
      const score = triggerHitScore(triggers, task);
      if (!(score > 0)) continue;
      hits.push({
        pack: name,
        packTitle: String(pack.title ?? '').trim() || name,
        packVersion: String(pack.version ?? '').trim(),
        scene: sceneName,
        sceneName: String(scene.sceneName ?? '').trim(),
        description: String(scene.description ?? '').trim(),
        triggers,
        score,
      });
    }
  }
  return sortRemoteHits(hits);
}

function buildRemoteDegradedText(hits, detail) {
  return [
    '<system-reminder>',
    `以下远程知识源场景按这句话的触发词命中，但本轮没有取回正文：${detail}`,
    ...hits.map((hit) => `- ${hit.pack} / ${hit.scene}${hit.description ? `：${clipLine(hit.description, 80)}` : ''}`),
    '',
    `要正文就用 ${KB_SCENE_TOOL}({scene:"场景名", pack:"包名"}) 逐条取；这轮对话照常继续，别被这个失败挡住。`,
    '</system-reminder>',
  ].join('\n');
}

function buildRemoteGuideText(usable, allHits) {
  const lines = [];
  if (usable.length === 1) {
    const only = usable[0];
    lines.push(`## 当前命中场景：${only.hit.scene}`);
    lines.push(`知识源：${only.hit.pack} · ${only.title}${only.version ? `（v${only.version}）` : ''}`);
    lines.push('');
    lines.push(only.text);
    if (allHits.length > 1) {
      lines.push('');
      lines.push(`（这句话同时命中：${allHits.filter((item) => item !== only.hit).map((item) => item.scene).join(' / ')}`
        + ' —— 按命中顺序挑一条做主；其余只当参考，别把几条的步骤混着走。）');
    }
  } else {
    lines.push(`## 当前命中场景（${usable.length} 个：${usable.map((item) => item.hit.scene).join(' / ')}）`, '');
    lines.push('（这句话同时命中几条 —— **按第一条做主**，其余是同一件事的旁支；步骤不要混着走。'
      + '哪条都不对就停手问人，别硬套。）');
    usable.forEach((item, index) => {
      lines.push('', `### ${index + 1}. ${item.hit.scene}${index === 0 ? '（主）' : ''}`, '');
      lines.push(`知识源：${item.hit.pack} · ${item.title}${item.version ? `（v${item.version}）` : ''}`, '');
      lines.push(item.text);
    });
  }
  const injected = new Set(usable.map((item) => item.hit));
  const left = allHits.filter((item) => !injected.has(item));
  if (left.length) {
    lines.push('');
    lines.push(`（还有 ${left.length} 条也命中、没贴上来：${left.map((item) => `${item.scene}（${item.pack}）`).join(' / ')}`
      + ` —— 拿不准就看一眼 ${KB_SCENE_TOOL}，别拿现成那几条硬套。）`);
  }
  return [
    '<system-reminder>',
    `以下是远程知识源按这句话的触发词自动命中的场景正文，照它执行；要别的场景正文用 ${KB_SCENE_TOOL}：`,
    '',
    lines.join('\n'),
    '</system-reminder>',
  ].join('\n');
}

/**
 * `agent/pre-step` 的 waterfall 监听器。先 `await next()`，只在决策是 enter、这一批确实有真实用户消息、
 * 并且知识包命中时才追加；读盘、拼文本或远程取正文出错都原样放行，不能让知识包故障挡住用户对话。
 * 本地命中按原规则照旧；远程命中另追加一条，远程超时 / 失败也不影响本地那条。
 * @param {{dir?: string, log?: (line: string) => void, remote?: object}} [options]
 */
export function createKbPreStep({ dir = undefined, log = undefined, remote = undefined } = {}) {
  /** 会话键 -> Map(`包\0场景` -> {hit, selected, at})；只在内存里，不落盘。命中元数据一并留着，
   *  目录刷新把包移除后，同会话未过期的缓存仍能按原触发词命中（票 09）。 */
  const bodyCache = new Map();

  function pruneCache(now, ttl) {
    for (const [session, entries] of bodyCache) {
      for (const [key, item] of entries) {
        if (now - item.at >= ttl) entries.delete(key);
      }
      if (!entries.size) bodyCache.delete(session);
    }
  }

  async function remoteTextFor({ task, agent, signal }) {
    if (!remote || typeof remote.configured !== 'function' || !remote.configured()) return { text: '' };
    const deadline = Date.now() + KB_REMOTE_HIT_BUDGET_MS;
    let snapshot = typeof remote.snapshot === 'function' ? remote.snapshot() : { packs: [] };
    if (typeof remote.ensureFresh === 'function') {
      const fresh = await raceBudget(remote.ensureFresh(), deadline, signal);
      if (fresh.status === 'aborted') return { aborted: true };
      if (fresh.status === 'ok' && fresh.value) snapshot = fresh.value;
    }
    // 有地址但会话无效：不伪装成「没有命中」；自动命中仍在，并明确告知认证问题。
    const authEarly = snapshotAuthFailure(snapshot);
    if (authEarly) {
      return {
        text: [
          '<system-reminder>',
          `远程知识源：${authEarly.message}。`,
          `要取正文先用 ${KB_SCENE_TOOL}({scene:"场景名", pack:"包名"}) 逐条取；这轮对话照常继续，别被这个失败挡住。`,
          '</system-reminder>',
        ].join('\n'),
      };
    }
    const ttl = remoteBodyTtlMs();
    const now = Date.now();
    pruneCache(now, ttl);
    const sessionKey = `${snapshot.url ?? ''}\u0000${snapshot.gen ?? 0}\u0000${sessionCacheKey(agent)}`;
    const allHits = remoteHitList(snapshot, task);
    const seen = new Set(allHits.map((hit) => sceneCacheKey(hit.pack, hit.scene)));
    const sessionCache = bodyCache.get(sessionKey);
    for (const item of sessionCache?.values() ?? []) {
      const hit = item?.hit;
      if (!hit) continue;
      const key = sceneCacheKey(hit.pack, hit.scene);
      if (seen.has(key)) continue;
      const score = triggerHitScore(hit.triggers ?? [], task);
      if (!(score > 0)) continue;
      seen.add(key);
      allHits.push({ ...hit, score });
    }
    if (!allHits.length) return { text: '' };
    sortRemoteHits(allHits);
    const top = allHits.slice(0, MAX_HIT_SCENES);
    let cache = sessionCache;
    if (!cache) {
      cache = new Map();
      bodyCache.set(sessionKey, cache);
    }
    const items = top.map((hit) => ({ hit, selected: null }));
    const need = [];
    for (const item of items) {
      const key = sceneCacheKey(item.hit.pack, item.hit.scene);
      const entry = cache.get(key);
      if (entry && now - entry.at < ttl) item.selected = entry.selected;
      else {
        if (entry) cache.delete(key);
        need.push(item);
      }
    }
    if (need.length) {
      const settled = await raceBudget(
        Promise.allSettled(need.map((item) => remote.getScene({ scene: item.hit.scene, pack: item.hit.pack }))),
        deadline,
        signal,
      );
      if (settled.status === 'aborted') return { aborted: true };
      if (settled.status !== 'ok') {
        return {
          text: buildRemoteDegradedText(top, '远程知识源超时（这次自动命中等待超过了 2 秒，已放弃等待）。'),
        };
      }
      for (let index = 0; index < need.length; index += 1) {
        const result = settled.value[index];
        if (!result || result.status !== 'fulfilled' || !result.value?.ok) {
          const mapped = result?.value?.error ?? result?.reason?.kbError
            ?? { code: 'KB_REMOTE_UNAVAILABLE', message: '远程知识源暂时不可用。' };
          return { text: buildRemoteDegradedText(top, mapped.message) };
        }
        need[index].selected = result.value.scene;
        cache.set(sceneCacheKey(need[index].hit.pack, need[index].hit.scene), {
          hit: need[index].hit,
          selected: result.value.scene,
          at: Date.now(),
        });
      }
    }
    if (signal?.aborted) return { aborted: true };
    const usable = [];
    let used = 0;
    for (const item of items) {
      const room = MAX_HIT_TOTAL - used;
      if (room <= 400 && usable.length) break;
      const selected = item.selected ?? {};
      const body = String(selected.body ?? '');
      if (!body.trim()) continue;
      const title = String(selected.title ?? '').trim() || item.hit.packTitle || item.hit.pack;
      const version = String(selected.version ?? '').trim() || item.hit.packVersion;
      const limit = Math.min(MAX_BODY, Math.max(400, room));
      const shown = body.length > limit
        ? `${body.slice(0, limit)}\n\n（正文太长已截断；要看全文再调 ${remoteSceneCall(item.hit)}）`
        : body;
      usable.push({ hit: item.hit, title, version, text: shown });
      used += shown.length;
    }
    if (!usable.length) return { text: '' };
    return { text: buildRemoteGuideText(usable, allHits) };
  }

  const handler = async ({ messages, signal, agent }, next) => {
    const decision = await next();
    if (decision?.kind === 'reject' || signal?.aborted || !Array.isArray(decision?.messages)) return decision;
    const task = humanTaskText(messages);
    if (!task) return decision;
    let localText = '';
    if (localKbAllowed(remote)) {
      try {
        localText = buildKbGuideText(task, { dir });
      } catch (error) {
        try { log?.(`[seeact-kb] 自动命中读取失败：${error?.message ?? error}`); } catch { /* 日志也不能挡对话 */ }
      }
    }
    let remoteText = '';
    try {
      const remoteResult = await remoteTextFor({ task, agent, signal });
      if (remoteResult?.aborted) return decision;
      remoteText = remoteResult?.text ?? '';
    } catch (error) {
      try { log?.(`[seeact-kb] 远程自动命中失败：${error?.message ?? error}`); } catch { /* 日志也不能挡对话 */ }
    }
    if (signal?.aborted) return decision;
    const additions = [];
    if (localText) additions.push(createKbContextMessage(localText));
    if (remoteText) additions.push(createKbContextMessage(remoteText));
    if (!additions.length) return decision;
    return { ...decision, messages: [...decision.messages, ...additions] };
  };
  handler.clearBodyCache = () => bodyCache.clear();
  return handler;
}

function sceneCandidates(rows, limit = CANDIDATE_LIMIT) {
  const shown = rows.filter(modelVisible).slice(0, limit);
  if (!shown.length) return '(没有可用的候选)';
  return shown.map((scene) => `- ${scene.kbPkg} / ${scene.name}：${clipLine(scene.description, 60)}`
    + `${triggerLine(scene)}${scene.locked ? '（本机未解锁）' : ''}`).join('\n');
}

function renderSceneBody(scene) {
  if (scene.locked) {
    return failure(
      `知识包场景「${scene.name}」本机未解锁：${describeLock(scene)}。`,
      'KB_SCENE_LOCKED',
      { pack: scene.kbPkg, scene: scene.name },
    );
  }
  if (!modelVisible(scene)) {
    return failure(
      `知识包场景「${scene.name}」现在不对模型开放（已停用、禁止模型调用或已归档）。`,
      'KB_SCENE_UNAVAILABLE',
      { pack: scene.kbPkg, scene: scene.name },
    );
  }
  const body = String(scene.body ?? '');
  if (!body.trim()) {
    return failure(`知识包场景「${scene.name}」没有正文。`, 'KB_SCENE_EMPTY', { pack: scene.kbPkg, scene: scene.name });
  }
  const header = [
    `# ${scene.name}`,
    `知识包：${scene.kbPkg}${scene.kbTitle ? ` · ${scene.kbTitle}` : ''}${scene.kbVersion ? `（v${scene.kbVersion}）` : ''}`,
  ];
  if (scene.description) header.push(`说明：${clipLine(scene.description, 160)}`);
  if (scene.triggers?.length) header.push(`触发词：${scene.triggers.join('、')}`);
  const shown = body.length > KB_SCENE_BODY_MAX_CHARS
    ? `${body.slice(0, KB_SCENE_BODY_MAX_CHARS)}\n\n（正文超过 ${KB_SCENE_BODY_MAX_CHARS} 字符，已截断。）`
    : body;
  return {
    text: [...header, '', shown].join('\n'),
    meta: { ok: true, code: 'KB_SCENE', pack: scene.kbPkg, scene: scene.name, chars: body.length },
  };
}

function renderPackList(rows, pack) {
  const all = rows.filter((scene) => scene.kbPkg === pack);
  const visible = all.filter(modelVisible);
  if (!visible.length) {
    return failure(`知识包「${pack}」没有对模型开放的场景。`, 'KB_PACK_EMPTY', { pack });
  }
  const first = visible[0];
  const locked = visible.filter((scene) => scene.locked).length;
  const lines = [
    `# ${KB_SKILL_PREFIX}${pack}${first.kbTitle ? ` · ${first.kbTitle}` : ''}${first.kbVersion ? `（v${first.kbVersion}）` : ''}`,
    `共 ${visible.length} 条可见场景${locked ? `，其中 ${locked} 条本机未解锁` : ''}。`,
    '',
    ...visible.map((scene) => `- ${scene.name}：${clipLine(scene.description, 60)}${triggerLine(scene)}`
      + `${scene.locked ? '（本机未解锁）' : ''}`),
    '',
    `用 ${KB_SCENE_TOOL}({scene:"场景名", pack:"${pack}"}) 读单条正文。`,
  ];
  let text = lines.join('\n');
  if (text.length > KB_PACK_LIST_MAX_CHARS) {
    text = `${text.slice(0, KB_PACK_LIST_MAX_CHARS)}\n……（名单已截断；可按已知场景名直接调 ${KB_SCENE_TOOL}({scene:"场景名"})）`;
  }
  return { text, meta: { ok: true, code: 'KB_PACK', pack, count: visible.length } };
}

/**
 * `kb_scene` 的执行体（与宿主解耦，台架直接调）。
 * @param {{scene?: string, pack?: string}} [args]
 * @param {{dir?: string}} [options]
 */
export async function runKbScene(args = {}, { dir = undefined, remote = undefined } = {}) {
  const configured = Boolean(remote && typeof remote.configured === 'function' && remote.configured());
  if (!configured) {
    if (remote && !localKbAllowed(remote)) {
      return sceneNoRemoteSourceFailure();
    }
    return runKbSceneLocal(args, { dir });
  }
  return runKbSceneWithRemote(args, { dir, remote });
}

function runKbSceneLocal(args = {}, { dir = undefined } = {}) {
  const sceneArg = String(args?.scene ?? '').trim();
  const packArg = packNameOf(args?.pack);
  if (!sceneArg && !packArg) {
    return failure(
      `用法：${KB_SCENE_TOOL}({scene:"场景名"}) 读单条正文，或 ${KB_SCENE_TOOL}({pack:"包名"}) 列包内场景。`,
      'KB_SCENE_INVALID_ARGS',
    );
  }
  const rows = readKbScenes(dir);
  const packs = availablePacks(rows);
  if (!rows.length) {
    return failure('本机没有可用的知识包场景（还没安装知识包，或场景没有装进本机）。', 'KB_SCENE_NO_PACKS');
  }
  if (packArg && !rows.some((scene) => scene.kbPkg === packArg)) {
    return failure(
      `没找到知识包「${packArg}」。本机可用包：${packs.join(' / ') || '（无）'}。`,
      'KB_PACK_NOT_FOUND',
    );
  }
  if (!sceneArg) return renderPackList(rows, packArg);

  const pool = packArg ? rows.filter((scene) => scene.kbPkg === packArg) : rows;
  const needle = sceneArg.toLowerCase();
  const exact = pool.filter((scene) => String(scene.name ?? '').toLowerCase() === needle
    || String(scene.folder ?? '').toLowerCase() === needle);
  if (exact.length === 1) return renderSceneBody(exact[0]);
  if (exact.length > 1) {
    const where = exact.map((scene) => `${scene.kbPkg} / ${scene.name}`).join('；');
    return failure(`场景名「${sceneArg}」在多个包里重名：${where}。加上 pack 再调一次。`, 'KB_SCENE_AMBIGUOUS', {
      candidates: exact.map((scene) => ({ pack: scene.kbPkg, scene: scene.name })),
    });
  }
  const partial = pool.filter((scene) => {
    const name = String(scene.name ?? '').toLowerCase();
    const folder = String(scene.folder ?? '').toLowerCase();
    return name.includes(needle) || folder.includes(needle);
  });
  const packInfo = packArg ? `在知识包「${packArg}」里` : '在任何知识包里';
  let text = `没找到场景「${sceneArg}」${packInfo}。`;
  text += partial.length
    ? `相近的候选：\n${sceneCandidates(partial)}`
    : `可用包：${packs.join(' / ') || '（无）'}。`;
  return failure(text, 'KB_SCENE_NOT_FOUND');
}

function localMergedPacks(rows) {
  const map = new Map();
  for (const row of rows) {
    const packName = String(row.kbPkg ?? '').trim();
    if (!KB_PACK_RE.test(packName)) continue;
    if (!map.has(packName)) {
      map.set(packName, {
        name: packName,
        title: String(row.kbTitle ?? '').trim() || packName,
        version: String(row.kbVersion ?? '').trim(),
        description: '',
        source: 'local',
        scenes: [],
      });
    }
    const pack = map.get(packName);
    const triggers = Array.isArray(row.triggers) ? row.triggers.map((item) => String(item ?? '').trim()).filter(Boolean) : [];
    pack.scenes.push({
      source: 'local',
      pack: packName,
      scene: String(row.name ?? ''),
      sceneName: String(row.folder ?? ''),
      description: String(row.description ?? ''),
      triggers,
      locked: row.locked === true,
      visible: modelVisible(row),
      row,
    });
  }
  return map;
}

function remoteMergedPacks(snapshot) {
  const map = new Map();
  for (const pack of snapshot?.packs ?? []) {
    const name = String(pack?.name ?? '').trim();
    if (!KB_PACK_RE.test(name)) continue;
    map.set(name, {
      name,
      title: String(pack.title ?? '').trim() || name,
      version: String(pack.version ?? '').trim(),
      description: String(pack.description ?? '').trim(),
      source: 'remote',
      scenes: (Array.isArray(pack.scenes) ? pack.scenes : []).map((scene) => ({
        source: 'remote',
        pack: name,
        scene: String(scene?.scene ?? ''),
        sceneName: String(scene?.sceneName ?? ''),
        description: String(scene?.description ?? ''),
        triggers: Array.isArray(scene?.triggers) ? scene.triggers.map((item) => String(item ?? '')).filter(Boolean) : [],
        locked: false,
        visible: true,
        row: null,
      })),
    });
  }
  return map;
}

function mergePacks(rows, snapshot) {
  const merged = localMergedPacks(rows);
  for (const [name, pack] of remoteMergedPacks(snapshot)) merged.set(name, pack);
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

function mergedPackNames(packs) {
  return packs.map((pack) => pack.name);
}

function mergedSceneCandidates(entries, limit = CANDIDATE_LIMIT) {
  const shown = entries.filter((entry) => entry.visible).slice(0, limit);
  if (!shown.length) return '(没有可用的候选)';
  return shown.map((entry) => `- ${entry.pack} / ${entry.scene}：${clipLine(entry.description, 60)}`
    + `${triggerLine(entry)}${entry.locked ? '（本机未解锁）' : ''}${entry.source === 'remote' ? '（远程）' : ''}`).join('\n');
}

function renderRemoteSceneBody(entry, selected) {
  const body = String(selected?.body ?? '');
  const title = String(selected?.title ?? '').trim() || entry.packTitle || entry.pack;
  const version = String(selected?.version ?? '').trim() || entry.packVersion || '';
  const header = [
    `# ${String(selected?.scene ?? entry.scene ?? '')}`,
    `知识包：${String(selected?.pack ?? entry.pack ?? '')} · ${title}${version ? `（v${version}）` : ''}（来源：远程知识源）`,
  ];
  const description = String(selected?.description ?? entry.description ?? '');
  if (description) header.push(`说明：${clipLine(description, 160)}`);
  const triggers = Array.isArray(selected?.triggers) ? selected.triggers : entry.triggers;
  if (triggers?.length) header.push(`触发词：${triggers.join('、')}`);
  const shown = body.length > KB_SCENE_BODY_MAX_CHARS
    ? `${body.slice(0, KB_SCENE_BODY_MAX_CHARS)}\n\n（正文超过 ${KB_SCENE_BODY_MAX_CHARS} 字符，已截断。）`
    : body;
  return {
    text: [...header, '', shown].join('\n'),
    meta: {
      ok: true,
      code: 'KB_SCENE',
      pack: String(selected?.pack ?? entry.pack ?? ''),
      scene: String(selected?.scene ?? entry.scene ?? ''),
      source: 'remote',
      chars: body.length,
    },
  };
}

function renderRemotePackList(pack) {
  const visible = pack.scenes;
  if (!visible.length) {
    return failure(`知识包「${pack.name}」没有对模型开放的场景。`, 'KB_PACK_EMPTY', { pack: pack.name });
  }
  const lines = [
    `# ${KB_SKILL_PREFIX}${pack.name} · ${pack.title}${pack.version ? `（v${pack.version}）` : ''}`,
    `来源：远程知识源；共 ${visible.length} 条场景。场景正文按需从远程知识源取，本机没有。`,
    ...(pack.description ? [`说明：${clipLine(pack.description, 160)}`] : []),
    '',
    ...visible.map((scene) => `- ${scene.scene}：${clipLine(scene.description, 60)}${triggerLine(scene)}`),
    '',
    `用 ${KB_SCENE_TOOL}({scene:"场景名", pack:"${pack.name}"}) 取单条正文。`,
  ];
  let text = lines.join('\n');
  if (text.length > KB_PACK_LIST_MAX_CHARS) {
    text = `${text.slice(0, KB_PACK_LIST_MAX_CHARS)}\n……（名单已截断；可按已知场景名直接调 ${KB_SCENE_TOOL}({scene:"场景名", pack:"${pack.name}"})）`;
  }
  return { text, meta: { ok: true, code: 'KB_PACK', pack: pack.name, count: visible.length, source: 'remote' } };
}

const AUTH_ERROR_CODES = new Set([
  'KB_REMOTE_NOT_SIGNED_IN',
  'KB_SESSION_EXPIRED',
  'KB_SESSION_REVOKED',
  'KB_CHANGE_ONLY',
  'KB_ACCOUNT_DISABLED',
  'KB_REMOTE_BAD_CREDENTIALS',
  'KB_REMOTE_BAD_CURRENT_PASSWORD',
  'KB_REMOTE_PASSWORD_MISMATCH',
  'KB_REMOTE_BAD_PASSWORD',
]);

/** 会话无效（未登录 / 过期 / 强制改密 / 停用）时的固定错误；有效会话返回 null。 */
function snapshotAuthFailure(snapshot) {
  const error = snapshot?.error;
  if (snapshot?.state === 'expired') {
    return {
      code: 'KB_SESSION_EXPIRED',
      message: error?.code === 'KB_SESSION_EXPIRED' ? error.message : '登录已过期，请重新登录',
    };
  }
  if (snapshot?.state === 'change') {
    return { code: 'KB_CHANGE_ONLY', message: '请先设置新口令，再使用远程知识源' };
  }
  if (snapshot?.state === 'none') {
    if (error?.code === 'KB_REMOTE_NOT_SIGNED_IN' || error?.code === 'KB_ACCOUNT_DISABLED') return error;
    return { code: 'KB_REMOTE_NOT_SIGNED_IN', message: '还没有登录远程知识源，请先在知识包设置里登录' };
  }
  return null;
}

/** 地址与会话相关的失败码原样透给模型；只有服务端内部错误才收成 KB_SCENE_UNAVAILABLE。 */
function kbSceneRemoteCode(code) {
  const value = String(code ?? '').trim();
  if (value === 'KB_NOT_FOUND' || value === 'KB_SCENE_NOT_FOUND') return 'KB_SCENE_NOT_FOUND';
  if (value === 'KB_AMBIGUOUS' || value === 'KB_SCENE_AMBIGUOUS') return 'KB_SCENE_AMBIGUOUS';
  if (value === 'KB_SCENE_EMPTY' || value === 'KB_SCENE_INVALID_ARGS') return value;
  if (AUTH_ERROR_CODES.has(value)) return value;
  // 网络/TLS/地址/服务未初始化统一收成场景取用失败码，具体原因保留在 message 里。
  if (value === 'KB_FORBIDDEN' || value === 'KB_ACCOUNT_DISABLED' || value === 'KB_REMOTE_EMPTY'
    || value === 'KB_REMOTE_UNCONFIGURED') return value;
  return 'KB_SCENE_UNAVAILABLE';
}

async function runKbSceneWithRemote(args, { dir, remote }) {
  const sceneArg = String(args?.scene ?? '').trim();
  const packArg = packNameOf(args?.pack);
  if (!sceneArg && !packArg) {
    return failure(
      `用法：${KB_SCENE_TOOL}({scene:"场景名"}) 读单条正文，或 ${KB_SCENE_TOOL}({pack:"包名"}) 列包内场景。`,
      'KB_SCENE_INVALID_ARGS',
    );
  }
  let snapshot;
  try {
    snapshot = await remote.ensureFresh();
  } catch {
    snapshot = remote.snapshot?.() ?? { configured: true, packs: [], error: null };
  }
  const localAllowed = localKbAllowed(remote);
  if (!snapshot?.configured) {
    if (!localAllowed) {
      return sceneNoRemoteSourceFailure();
    }
    return runKbSceneLocal(args, { dir });
  }
  const rows = localAllowed ? readKbScenes(dir) : [];
  const packs = mergePacks(rows, snapshot);
  const names = mergedPackNames(packs);
  // 会话无效时，只有本机确实有的场景 / 包照常走本地；远程请求一律明确报认证错误，
  // 不能因为本机包还在就退成「没找到场景」。
  const auth = snapshotAuthFailure(snapshot);
  if (auth && localAllowed) {
    const needle = sceneArg.toLowerCase();
    const localMatch = packArg || sceneArg
      ? rows.some((row) => {
        if (packArg && String(row.kbPkg ?? '').toLowerCase() !== packArg) return false;
        if (!sceneArg) return true;
        return String(row.name ?? '').toLowerCase() === needle
          || String(row.folder ?? '').toLowerCase() === needle
          || String(row.name ?? '').toLowerCase().includes(needle)
          || String(row.folder ?? '').toLowerCase().includes(needle);
      })
      : false;
    if (!localMatch) return failure(`${auth.message}。`, auth.code);
  }
  if (!packs.length) {
    const auth = snapshotAuthFailure(snapshot);
    if (auth && (!localAllowed || snapshot.state !== 'none')) {
      return failure(`${localAllowed ? REMOTE_ONLY_TEXT : ''}${auth.message}。`, auth.code);
    }
    if (!localAllowed) {
      if (snapshot.error) {
        return failure(`${REMOTE_ONLY_TEXT}远程知识源最近一次访问失败（${snapshot.error.message}），目录缓存不可用。`, snapshot.error.code ?? 'KB_REMOTE_UNAVAILABLE');
      }
      return failure(`${REMOTE_ONLY_TEXT}远程知识源没有已授权的知识包，请联系管理员授权。`, 'KB_REMOTE_EMPTY');
    }
    const why = snapshot.error
      ? `；远程知识源也还没有可用的目录（${snapshot.error.message}）`
      : '；远程知识源没有已授权的知识包，请联系管理员授权。';
    return failure(`还没有可用的知识包场景（本机没有装知识包${why}）`, 'KB_SCENE_NO_PACKS');
  }
  if (!localAllowed && snapshot.state !== 'user') {
    const auth = snapshotAuthFailure(snapshot);
    if (auth) return failure(`${auth.message}。`, auth.code);
  }
  if (packArg && !packs.some((pack) => pack.name === packArg)) {
    return failure(
      `没找到知识包「${packArg}」。可用包：${names.join(' / ') || '（无）'}。${remoteOnlyNote(localAllowed)}`,
      'KB_PACK_NOT_FOUND',
    );
  }
  if (!sceneArg) {
    const pack = packs.find((item) => item.name === packArg);
    if (pack.source === 'local') return renderPackList(rows, packArg);
    return renderRemotePackList(pack);
  }

  const pool = packArg ? packs.filter((pack) => pack.name === packArg) : packs;
  const entries = [];
  for (const pack of pool) {
    for (const scene of pack.scenes) {
      entries.push({ ...scene, packTitle: pack.title, packVersion: pack.version });
    }
  }
  const needle = sceneArg.toLowerCase();
  const exact = entries.filter((entry) => String(entry.scene ?? '').toLowerCase() === needle
    || String(entry.sceneName ?? '').toLowerCase() === needle);
  if (exact.length === 1) {
    const entry = exact[0];
    if (entry.source !== 'remote') return renderSceneBody(entry.row);
    const loaded = await remote.getScene({ scene: entry.scene, pack: entry.pack });
    if (!loaded?.ok) {
      const mapped = loaded?.error ?? { code: 'KB_REMOTE_UNAVAILABLE', message: '远程知识源暂时不可用。' };
      return failure(
        `远程知识源取场景「${entry.scene}」（包 ${entry.pack}）失败：${mapped.message}`,
        kbSceneRemoteCode(mapped.code),
        { pack: entry.pack, scene: entry.scene, source: 'remote', remoteCode: mapped.code },
      );
    }
    return renderRemoteSceneBody(entry, loaded.scene);
  }
  if (exact.length > 1) {
    const where = exact.map((entry) => `${entry.pack} / ${entry.scene}`).join('；');
    return failure(`场景名「${sceneArg}」在多个包里重名：${where}。加上 pack 再调一次。`, 'KB_SCENE_AMBIGUOUS', {
      candidates: exact.map((entry) => ({ pack: entry.pack, scene: entry.scene })),
    });
  }
  const partial = entries.filter((entry) => {
    const name = String(entry.scene ?? '').toLowerCase();
    const folder = String(entry.sceneName ?? '').toLowerCase();
    return name.includes(needle) || folder.includes(needle);
  });
  const packInfo = packArg ? `在知识包「${packArg}」里` : '在任何知识包里';
  let text = `没找到场景「${sceneArg}」${packInfo}。`;
  text += partial.length
    ? `相近的候选：\n${mergedSceneCandidates(partial)}`
    : `可用包：${names.join(' / ') || '（无）'}。`;
  text += remoteOnlyNote(localAllowed);
  if (snapshot.error) text += `\n（远程知识源最近一次访问失败：${snapshot.error.message}）`;
  return failure(text, 'KB_SCENE_NOT_FOUND');
}

function catalogSceneLine(scene) {
  return `- ${scene.scene}：${clipLine(scene.description, 60)}${triggerLine(scene)}`
    + `${scene.source === 'remote' ? '（远程）' : ''}`;
}

function renderCatalog(packs) {
  const hint = `\n\n……（目录已截断：最多列 ${KB_INDEX_SCENES} 条场景 / ${KB_INDEX_CHARS} 字符；`
    + `用 ${KB_SCENE_TOOL} 或 kb_search({query:"关键词"}) 找场景，kb_scene({pack:"包名"}) 看某个包的完整目录。）`;
  const budget = KB_INDEX_CHARS - hint.length;
  const headers = packs.map((pack) => {
    const rows = [
      `## ${KB_SKILL_PREFIX}${pack.name} · ${clipLine(pack.title, 100)}${pack.version ? `（v${pack.version}）` : ''}`,
      `来源：${pack.source === 'remote' ? '远程知识源（正文按需远程取，本机没有）' : '本机知识包'}；共 ${pack.scenes.length} 条场景。`,
      ...(pack.description ? [`说明：${clipLine(pack.description, 120)}`] : []),
    ];
    return { pack, rows, size: rows.reduce((sum, row) => sum + row.length + 1, 0) };
  });
  const allHeadersSize = headers.reduce((sum, item) => sum + item.size, 0);
  let selected = headers;
  let omitted = [];
  const omittedReserve = 220;
  if (allHeadersSize > budget) {
    selected = [];
    let used = 0;
    for (const item of headers) {
      if (used + item.size > budget - omittedReserve) break;
      selected.push(item);
      used += item.size;
    }
    omitted = headers.slice(selected.length);
  }
  const selectedHeaderSize = selected.reduce((sum, item) => sum + item.size, 0);
  const scenesBudget = Math.max(0, budget - selectedHeaderSize - (omitted.length ? omittedReserve : 0));
  const lines = [];
  let sceneCount = 0;
  let sceneChars = 0;
  let truncated = omitted.length > 0;
  for (const { pack, rows } of selected) {
    lines.push(...rows);
    let added = 0;
    for (const scene of pack.scenes) {
      if (sceneCount >= KB_INDEX_SCENES) {
        truncated = true;
        break;
      }
      const line = catalogSceneLine(scene);
      if (sceneChars + line.length + 1 > scenesBudget) {
        truncated = true;
        break;
      }
      lines.push(line);
      sceneChars += line.length + 1;
      sceneCount += 1;
      added += 1;
    }
    if (added < pack.scenes.length) {
      truncated = true;
      const remaining = pack.scenes.length - added;
      const line = `- ……本包还有 ${remaining} 条未列出（已截断）`;
      if (sceneChars + line.length + 1 <= scenesBudget) {
        lines.push(line);
        sceneChars += line.length + 1;
      }
    }
  }
  if (omitted.length) {
    const names = omitted.map((item) => item.pack.name).join(' / ');
    lines.push(clipLine(`- ……还有 ${omitted.length} 个包未列出（已截断）：${names}`, omittedReserve - 1));
  }
  let text = lines.join('\n');
  if (truncated) {
    if (text.length + hint.length <= KB_INDEX_CHARS) {
      text += hint;
    } else {
      text = `${text.slice(0, Math.max(0, KB_INDEX_CHARS - hint.length))}${hint}`;
    }
  }
  return { text, meta: { ok: true, code: 'KB_CATALOG', packs: packs.length, scenes: sceneCount, truncated } };
}

/**
 * `kb_catalog`：当前可用的本地 + 远程知识包目录（只列元数据，不带正文）。
 * 场景最多 ${KB_INDEX_SCENES} 条、全文最多 ${KB_INDEX_CHARS} 字符，超了给截断提示。
 * @param {{pack?: string}} [args]
 * @param {{dir?: string, remote?: object}} [options]
 */
export async function runKbCatalog(args = {}, { dir = undefined, remote = undefined } = {}) {
  if (!remote || typeof remote.ensureFresh !== 'function') {
    return failure('还没配置远程知识源；kb_catalog 只在配置了远程知识源时可用。', 'KB_REMOTE_UNCONFIGURED');
  }
  const packArg = packNameOf(args?.pack);
  let snapshot;
  try {
    snapshot = await remote.ensureFresh();
  } catch {
    snapshot = remote.snapshot?.() ?? { configured: false, packs: [], error: null };
  }
  if (!snapshot?.configured) {
    return failure('还没配置远程知识源；kb_catalog 只在配置了远程知识源时可用。', 'KB_REMOTE_UNCONFIGURED');
  }
  let accessError = null;
  if (typeof remote.verifyAccess === 'function') {
    let access = null;
    try {
      access = await remote.verifyAccess();
    } catch {
      access = null;
    }
    snapshot = remote.snapshot?.() ?? snapshot;
    if (access && access.ok === false && access.error) {
      accessError = access.error;
      snapshot = accessError.code === 'KB_SESSION_EXPIRED'
        ? { ...snapshot, state: snapshot.state === 'user' ? 'expired' : snapshot.state, error: accessError }
        : (snapshot.error ? snapshot : { ...snapshot, error: accessError });
    }
  }
  if (accessError && (AUTH_ERROR_CODES.has(accessError.code)
    || accessError.code === 'KB_REMOTE_SESSION_ACTIVE')) {
    return failure(`${accessError.message}。`, accessError.code, { remoteError: accessError });
  }
  const authProblem = snapshotAuthFailure(snapshot);
  if (authProblem) {
    return failure(`${authProblem.message}。`, authProblem.code);
  }
  const localAllowed = localKbAllowed(remote);
  const rows = localAllowed ? readKbScenes(dir) : [];
  const packs = mergePacks(rows, snapshot);
  const names = mergedPackNames(packs);
  if (packArg && !packs.some((pack) => pack.name === packArg)) {
    return failure(
      `没找到知识包「${packArg}」。可用包：${names.join(' / ') || '（无）'}。${remoteOnlyNote(localAllowed)}`,
      'KB_PACK_NOT_FOUND',
    );
  }
  if (!packs.length) {
    if (!localAllowed) {
      if (snapshot.error) {
        return failure(
          `${REMOTE_ONLY_TEXT}远程知识源最近一次访问失败（${snapshot.error.message}），目录缓存不可用。`,
          snapshot.error.code ?? 'KB_REMOTE_UNAVAILABLE',
        );
      }
      return failure(`${REMOTE_ONLY_TEXT}远程知识源没有已授权的知识包，请联系管理员授权。`, 'KB_REMOTE_EMPTY');
    }
    const why = snapshot.error
      ? `远程知识源先还没连上：${snapshot.error.message}`
      : '远程知识源没有已授权的知识包，请联系管理员授权。';
    return failure(
      `还没有可用的知识包目录（本机没有装知识包；${why}）`,
      'KB_REMOTE_EMPTY',
    );
  }
  const targets = packArg ? packs.filter((pack) => pack.name === packArg) : packs;
  const result = renderCatalog(targets);
  if (snapshot.error) {
    const notice = `\n\n（远程知识源最近一次访问失败：${snapshot.error.message}；上面远程包的元数据来自上一次保存的缓存。）`;
    if (result.text.length + notice.length <= KB_INDEX_CHARS) {
      result.text += notice;
    } else {
      result.text = `${result.text.slice(0, Math.max(0, KB_INDEX_CHARS - notice.length))}${notice}`;
    }
  }
  if (snapshot.error) result.meta.remoteError = snapshot.error;
  return result;
}

function localSearchHit(pack, scene, query, terms) {
  const hit = scoreSceneForSearch(
    { name: pack.name, title: pack.title, version: pack.version, description: pack.description },
    { name: scene.scene, sceneName: scene.sceneName, description: scene.description, triggers: scene.triggers },
    query,
    terms,
  );
  return hit ? { ...hit, source: 'local' } : null;
}

function renderSearchHits(hits) {
  return hits.map((hit) => {
    const triggerText = hit.triggers?.length ? hit.triggers.join('、') : '（无）';
    const matchedText = (hit.matched ?? []).slice(0, 6)
      .map((item) => `${item.field}=${item.value}`).join('；');
    return `- ${hit.source === 'remote' ? '[远程]' : '[本机]'} ${hit.pack} / ${hit.scene}`
      + `${hit.version ? `（v${hit.version}）` : ''}：${clipLine(hit.description, 120)}\n`
      + `  包：${hit.title || hit.pack}；触发词：${triggerText}`
      + `${hit.matchedBy?.length ? `；命中：${hit.matchedBy.join(' / ')}` : ''}`
      + `${matchedText ? `；匹配：${matchedText}` : ''}`;
  }).join('\n');
}

/**
 * `kb_search`：在已授权远程包与本机知识包里按触发词 / 关键词找场景，只回元数据。
 * @param {{query?: string, limit?: number}} [args]
 * @param {{dir?: string, remote?: object}} [options]
 */
export async function runKbSearch(args = {}, { dir = undefined, remote = undefined } = {}) {
  if (!remote || typeof remote.ensureFresh !== 'function') {
    return failure('还没配置远程知识源；kb_search 只在配置了远程知识源时可用。', 'KB_REMOTE_UNCONFIGURED');
  }
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  if (!query) {
    return failure('kb_search 要带 query（关键词或触发词）。', 'KB_SEARCH_INVALID_ARGS');
  }
  let limit = 10;
  if (args?.limit !== undefined) {
    if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1) {
      return failure('kb_search 的 limit 要是正整数（默认 10，最多 50）。', 'KB_SEARCH_INVALID_ARGS');
    }
    limit = Math.min(args.limit, 50);
  }
  let snapshot;
  try {
    snapshot = await remote.ensureFresh();
  } catch {
    snapshot = remote.snapshot?.() ?? { configured: false, packs: [], error: null };
  }
  if (!snapshot?.configured) {
    return failure('还没配置远程知识源；kb_search 只在配置了远程知识源时可用。', 'KB_REMOTE_UNCONFIGURED');
  }
  const auth = snapshotAuthFailure(snapshot);
  if (auth) return failure(`${auth.message}。`, auth.code);
  const localAllowed = localKbAllowed(remote);
  const rows = localAllowed ? readKbScenes(dir) : [];
  const earlier = mergePacks(rows, snapshot);
  const terms = searchTerms(query);
  const all = [];
  let order = 0;
  for (const pack of earlier) {
    if (pack.source !== 'local') continue;
    for (const scene of pack.scenes) {
      if (!scene.visible) continue;
      const hit = localSearchHit(pack, scene, query, terms);
      if (hit) all.push({ hit, order: order++ });
    }
  }
  const remoteResult = await remote.search(query, 50);
  let remoteError = null;
  if (remoteResult?.ok) {
    for (const hit of remoteResult.hits ?? []) {
      all.push({ hit: { ...hit, source: 'remote' }, order: order++ });
    }
  } else {
    remoteError = remoteResult?.error ?? { code: 'KB_REMOTE_UNAVAILABLE', message: '远程知识源暂时不可用。' };
    // 仅远程模式下认证类失败仍要明确报认证错误（没有被隐藏成「没查到」）；
    // 网络类失败沿用既有口径：hits 0 + 说明这次没有查询本机知识包。
    if (!localAllowed && AUTH_ERROR_CODES.has(remoteError.code)) {
      return failure(`${remoteError.message}。`, remoteError.code ?? 'KB_REMOTE_UNAVAILABLE', { remoteError });
    }
  }
  all.sort((a, b) => b.hit.score - a.hit.score
    || String(a.hit.pack).localeCompare(String(b.hit.pack), 'en')
    || a.order - b.order);
  const hits = all.slice(0, limit).map((item) => item.hit);
  let text = hits.length
    ? `在 ${all.length} 条命中里取前 ${hits.length} 条（只列元数据；正文用 kb_scene）：\n${renderSearchHits(hits)}`
    : `没有找到匹配「${query}」的知识包场景。可以换一个词，或先用 kb_catalog 看有哪些包。`;
  text += remoteNoticeText(remoteError, !localAllowed);
  return {
    text,
    meta: {
      ok: true,
      code: 'KB_SEARCH',
      query,
      limit,
      hits: hits.length,
      total: all.length,
      ...(remoteError ? { remoteError } : {}),
    },
  };
}

function remoteNoticeText(remoteError, remoteOnly = false) {
  if (!remoteError) {
    return remoteOnly ? `\n\n（${REMOTE_ONLY_TEXT}这次没有查询本机知识包。）` : '';
  }
  return `\n\n（远程知识源最近一次访问失败：${remoteError.message}；${remoteOnly ? '已开启仅远程模式，这次没有查询本机知识包。' : '这次只查了本机知识包。'}）`;
}

/** DSH `ctx.tools.register()` 用的工具定义。读-only，返回 `{text, meta}`。 */
export function buildKbSceneToolDefinition({ dir = undefined, remote = undefined } = {}) {
  return {
    name: KB_SCENE_TOOL,
    description: '取 SeeAct 知识包场景的正文（本机知识包解密读取；配置了远程知识源时也可按需取远程场景正文；「仅远程模式」打开时只取远程场景）。传 scene 返回该条正文；只传 pack 列出该包的全部可用场景。磁盘 scene.md 是密文，别用文件读取。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scene: {
          type: 'string',
          description: '场景名（场景索引里 `- ` 后面的名字）；返回该条解密后的正文。可配 pack 指定同名场景所属包。',
        },
        pack: {
          type: 'string',
          description: '知识包名，如 kingdee-bos-full（可带 kb- 前缀）；不给 scene 时列出这个包的全部可用场景。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
          meta: { type: 'object' },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: value?.text ?? '' }];
      },
    },
    timeoutMs: 15_000,
    isConcurrencySafe() {
      return true;
    },
    async execute(args) {
      return runKbScene(args ?? {}, { dir, remote });
    },
  };
}

function kbToolOutput() {
  return {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string' },
        meta: { type: 'object' },
      },
    },
    render(_args, value) {
      return [{ type: 'text', text: value?.text ?? '' }];
    },
  };
}

/** `kb_catalog` 工具定义：只在配置了远程知识源时注册。 */
export function buildKbCatalogToolDefinition({ dir = undefined, remote = undefined } = {}) {
  return {
    name: 'kb_catalog',
    description: '列出当前可用的知识包目录（本机 + 远程知识源的元数据；「仅远程模式」打开时只列远程；不含场景正文）。不传 pack 时一次列全部包，受 60 条场景 / 9000 字符上限约束；传 pack 看该包场景。正文用 kb_scene 按需取。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        pack: {
          type: 'string',
          description: '知识包名，如 remotealpha（可带 kb- 前缀）；不给时列所有可用包。',
        },
      },
    },
    output: kbToolOutput(),
    timeoutMs: 20_000,
    isConcurrencySafe() {
      return true;
    },
    async execute(args) {
      return runKbCatalog(args ?? {}, { dir, remote });
    },
  };
}

/** `kb_search` 工具定义：只在配置了远程知识源时注册；只回元数据。 */
export function buildKbSearchToolDefinition({ dir = undefined, remote = undefined } = {}) {
  return {
    name: 'kb_search',
    description: '在已授权的远程知识包与本机知识包里按触发词 / 关键词找场景（「仅远程模式」打开时只搜远程），只返回元数据（包、标题、版本、场景名、说明、触发词），不返回正文。正文用 kb_scene 按需取。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: '关键词或触发词；按空白 / 标点切成多个词分别匹配。',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: '最多返回多少条命中（默认 10，最多 50）。',
        },
      },
      required: ['query'],
    },
    output: kbToolOutput(),
    timeoutMs: 20_000,
    isConcurrencySafe() {
      return true;
    },
    async execute(args) {
      return runKbSearch(args ?? {}, { dir, remote });
    },
  };
}
