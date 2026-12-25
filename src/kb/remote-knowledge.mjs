/**
 * 独立版远程知识（票 11）：远程目录 → 现有技能/知识目录、自动命中、显式取用与「仅远程模式」。
 *
 * 这里只依赖发布树里已有的模块（`scenes.mjs` / `skills.mjs`；`remote-session.mjs` 反向引用本模块清缓存），
 * 不引入管理端、`kb-server` 或 `src/mcp/client.mjs`。远程正文只在内存里按 5 分钟 TTL 缓存，
 * 任何函数都不写正文进磁盘。
 */

import { MAX_BODY, MAX_HIT_SCENES, MAX_HIT_TOTAL, triggerHitScore } from '../scenes.mjs';
import { KB_INDEX_CHARS, KB_INDEX_SCENES } from '../skills.mjs';

export const KB_REMOTE_HIT_BUDGET_MS = 2000;
export const KB_REMOTE_BODY_TTL_MS = 5 * 60 * 1000;

export const REMOTE_ONLY_TEXT = '已开启「仅远程模式」，本机知识包不参与取用；关闭这个开关后本机包会恢复。';

function envAtLeast20(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 20 ? raw : fallback;
}

export function remoteBodyTtlMs() {
  return envAtLeast20('SEEACT_KB_REMOTE_BODY_TTL_MS', KB_REMOTE_BODY_TTL_MS);
}

function oneLine(value, max = 110) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function cleanText(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function packTriggers(pack, max = 8) {
  const seen = new Set();
  const out = [];
  for (const scene of pack?.scenes ?? []) {
    for (const item of scene?.triggers ?? []) {
      const trigger = String(item ?? '').trim();
      if (!trigger || seen.has(trigger)) continue;
      seen.add(trigger);
      out.push(trigger);
      if (out.length >= max) return out;
    }
  }
  return out;
}

function packTitle(pack) {
  return String(pack?.title ?? '').trim() || String(pack?.name ?? '').trim();
}

function packDescription(pack) {
  const count = (pack?.scenes ?? []).length;
  const version = String(pack?.version ?? '').trim();
  const title = packTitle(pack);
  return `远程知识包「${title}」${version ? ` v${version}` : ''} · ${count} 条场景（正文按需从远程知识源取，本机没有）`;
}

/** 远程包在 `skill({action:"list"})` / 系统提示里的目录行（只拿元数据）。 */
export function remotePackRows(packs = []) {
  return (packs ?? []).map((pack) => ({
    name: `@${pack.name}`,
    description: packDescription(pack),
    triggers: packTriggers(pack),
    kind: 'remote',
    remote: true,
    pack: pack.name,
  }));
}

/** `skill({name:"@包名"})`：包目录 + 场景索引（60 条 / 9000 字符，与 DSH 同口径）。 */
export function remotePackBody(pack, { maxScenes = KB_INDEX_SCENES, maxChars = KB_INDEX_CHARS } = {}) {
  const name = String(pack?.name ?? '').trim();
  const title = packTitle(pack);
  const version = String(pack?.version ?? '').trim();
  const scenes = Array.isArray(pack?.scenes) ? pack.scenes : [];
  const triggers = packTriggers(pack);
  const head = [
    `# 远程知识包「${title}」${version ? `（v${version}）` : ''}`,
    `包名：${name} · 来源：远程知识源 · 共 ${scenes.length} 条场景`,
    '正文按需从远程知识源取回，本机没有。',
    ...(triggers.length ? [`触发词：${triggers.join('、')}`] : []),
    '',
    `完整目录：skill({name:"@${name}"})；单条正文：skill({name:"场景名", pack:"${name}"})。`,
    '',
    '## 场景索引',
  ];
  const lines = scenes.slice(0, maxScenes).map((scene) => {
    const sceneName = String(scene?.scene ?? '').trim();
    const description = oneLine(scene?.description ?? '', 40);
    const sceneTriggers = (scene?.triggers ?? []).map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 5);
    const tail = [description, sceneTriggers.length ? `触发：${sceneTriggers.join(' / ')}` : ''].filter(Boolean).join('；');
    return `- ${sceneName}${tail ? `：${tail}` : ''}`;
  });
  if (scenes.length > maxScenes) {
    lines.push(`- ……还有 ${scenes.length - maxScenes} 条；索引最多列 ${maxScenes} 条，完整目录用 skill({name:"@${name}"})`);
  }
  const footer = '\n\n（索引受目录尺寸上限约束；要正文用 skill({name:"场景名", pack:"包名"}) 按需取。）';
  let text = `${head.join('\n')}\n${lines.join('\n')}`;
  if (text.length + footer.length > maxChars) {
    const room = Math.max(0, maxChars - footer.length);
    text = `${text.slice(0, room)}${footer}`;
  } else {
    text += footer;
  }
  return text;
}

/** 逐条取回的远程场景正文（明文只在当前响应/内存里）。 */
export function renderRemoteSceneBody(scene) {
  const sceneName = String(scene?.scene ?? '').trim();
  const pack = String(scene?.pack ?? '').trim();
  const title = String(scene?.title ?? '').trim();
  const version = String(scene?.version ?? '').trim();
  const body = cleanText(scene?.body ?? '');
  return [
    `# 远程场景「${title || sceneName}」`,
    `知识包：${pack}${version ? ` · v${version}` : ''} · 场景：${sceneName}`,
    '来源：远程知识源（正文按需取回，本机没有落盘）',
    '',
    body,
  ].join('\n');
}

export function remoteAuthMessage(snapshot) {
  if (snapshot?.state === 'expired') return '登录已过期，请重新登录。';
  if (snapshot?.state === 'change') return '首次登录（或管理员重置后）需要先设置新密码，设置好之后再取远程知识。';
  return '还没登录远程知识源；先到「设置 → 场景技能 → 远程知识源」登录。';
}

/** 与 DSH 侧同一个错误码口径：过期 / 必须改密 / 未登录三种分开。 */
function remoteAuthError(snapshot) {
  const code = snapshot?.state === 'expired'
    ? 'KB_SESSION_EXPIRED'
    : (snapshot?.state === 'change' ? 'KB_CHANGE_ONLY' : 'KB_REMOTE_NOT_SIGNED_IN');
  return { code, message: remoteAuthMessage(snapshot) };
}

function remoteCall(args) {
  const name = String(args?.name ?? '').trim();
  const pack = String(args?.pack ?? '').trim();
  return pack ? `skill({name:"${name}", pack:"${pack}"})` : `skill({name:"${name}"})`;
}

/** 内存正文缓存：键 = 来源/目录代/会话/包/场景；退出、换号、换源、目录刷新后 gen 会变，旧副本自然作废。 */
const bodyCache = new Map();

export function clearRemoteBodyCache() {
  bodyCache.clear();
}

function pruneCache(now, ttl) {
  for (const [key, item] of bodyCache) {
    if (!item || now - item.at >= ttl) bodyCache.delete(key);
  }
}

function raceBudget(promise, deadline, signal) {
  if (signal?.aborted) return Promise.resolve({ status: 'aborted' });
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { signal?.removeEventListener?.('abort', onAbort); } catch { /* */ }
      resolve(value);
    };
    const onAbort = () => finish({ status: 'aborted' });
    timer = setTimeout(() => finish({ status: 'timeout' }), Math.max(0, deadline - Date.now()));
    timer.unref?.();
    try { signal?.addEventListener?.('abort', onAbort, { once: true }); } catch { /* */ }
    Promise.resolve(promise).then(
      (value) => finish({ status: 'ok', value }),
      (error) => finish({ status: 'error', error }),
    );
  });
}

function buildDegradedText(hits, detail) {
  return [
    '<system-reminder>',
    `以下远程知识源场景按这句话的触发词命中，但本轮没有取回正文：${detail}`,
    ...hits.map((hit) => `- ${hit.pack} / ${hit.scene}${hit.description ? `：${oneLine(hit.description, 80)}` : ''}`),
    '',
    '要正文就用 skill({name:"场景名", pack:"包名"}) 逐条取；这轮对话照常继续，别被这个失败挡住。',
    '</system-reminder>',
  ].join('\n');
}

function buildGuideText(usable, allHits) {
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
    lines.push('（这句话同时命中几条 —— 按第一条做主，其余是同一件事的旁支；步骤不要混着走。'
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
      + ' —— 拿不准就用 skill({name:"场景名", pack:"包名"}) 再看一眼，别拿现成那几条硬套。）');
  }
  return [
    '<system-reminder>',
    '以下是远程知识源按这句话的触发词自动命中的场景正文，照它执行；要别的场景正文用 skill({name:"场景名", pack:"包名"})：',
    '',
    lines.join('\n'),
    '</system-reminder>',
  ].join('\n');
}

function hitList(snapshot, task) {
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
        packTitle: packTitle(pack),
        packVersion: String(pack?.version ?? '').trim(),
        scene: sceneName,
        description: String(scene?.description ?? '').trim(),
        triggers,
        score,
      });
    }
  }
  return hits.sort((a, b) => b.score - a.score
    || String(a.pack).localeCompare(String(b.pack), 'en')
    || String(a.scene).localeCompare(String(b.scene), 'en'));
}

/**
 * 真实用户消息的远程自动命中（工具里由 `tools.prepareKnowledge` 调，loop 只调一次）。
 * 返回一段可直接拼进系统提示的文本；未配置且非仅远程返回 ''（本地行为逐字不变）。
 */
export async function buildRemoteKnowledgeText(remote, task, {
  signal = undefined,
  sessionKey = 'default',
  now = () => Date.now(),
} = {}) {
  if (!remote || typeof remote.configured !== 'function') return '';
  const textTask = String(task ?? '');
  if (!textTask.trim()) return '';
  let snapshot;
  try {
    await remote.view?.();
    snapshot = remote.snapshot();
  } catch {
    snapshot = { configured: false, packs: [] };
  }
  if (!snapshot?.configured) {
    if (remote.isRemoteOnly?.()) {
      return [
        '<system-reminder>',
        `${REMOTE_ONLY_TEXT}当前还没有配置远程知识源；请先配置远程知识源，或关闭「仅远程模式」后重试。`,
        '</system-reminder>',
      ].join('\n');
    }
    return '';
  }
  if (snapshot.state !== 'user') {
    return [
      '<system-reminder>',
      `远程知识源：${remoteAuthMessage(snapshot)}`,
      '要取正文先用 skill({action:"list"}) 看远程目录，再用 skill({name:"场景名", pack:"包名"}) 逐条取；这轮对话照常继续，别被这个失败挡住。',
      '</system-reminder>',
    ].join('\n');
  }
  const deadline = now() + KB_REMOTE_HIT_BUDGET_MS;
  if (typeof remote.ensureFresh === 'function') {
    const fresh = await raceBudget(remote.ensureFresh(), deadline, signal);
    if (fresh.status === 'aborted') return '';
  }
  snapshot = remote.snapshot();
  if (snapshot.state !== 'user') {
    return [
      '<system-reminder>',
      `远程知识源：${remoteAuthMessage(snapshot)}`,
      '要取正文先用 skill({action:"list"}) 看远程目录，再用 skill({name:"场景名", pack:"包名"}) 逐条取；这轮对话照常继续，别被这个失败挡住。',
      '</system-reminder>',
    ].join('\n');
  }
  const ttl = remoteBodyTtlMs();
  const stamp = now();
  pruneCache(stamp, ttl);
  const allHits = hitList(snapshot, textTask);
  if (!allHits.length) return '';
  const top = allHits.slice(0, MAX_HIT_SCENES);
  const cacheKey = (hit) => `${snapshot.url ?? ''}\u0000${snapshot.gen ?? 0}\u0000${sessionKey}\u0000${hit.pack}\u0000${hit.scene}`;
  const items = top.map((hit) => {
    const cached = bodyCache.get(cacheKey(hit));
    if (cached && stamp - cached.at < ttl) return { hit, selected: cached.selected };
    if (cached) bodyCache.delete(cacheKey(hit));
    return { hit, selected: null };
  });
  const need = items.filter((item) => !item.selected);
  if (need.length) {
    const settled = await raceBudget(
      Promise.allSettled(need.map((item) => remote.getScene({ scene: item.hit.scene, pack: item.hit.pack }))),
      deadline,
      signal,
    );
    if (settled.status === 'aborted') return '';
    if (settled.status !== 'ok') {
      return buildDegradedText(top, '远程知识源超时（这次自动命中等待超过了 2 秒，已放弃等待）。');
    }
    for (let index = 0; index < need.length; index += 1) {
      const result = settled.value[index];
      if (!result || result.status !== 'fulfilled' || !result.value?.ok) {
        const error = result?.value?.error ?? result?.reason?.kbError
          ?? { code: 'KB_REMOTE_UNAVAILABLE', message: '远程知识源暂时不可用。' };
        return buildDegradedText(top, error.message || '远程知识源暂时不可用。');
      }
      need[index].selected = result.value.scene;
      bodyCache.set(cacheKey(need[index].hit), { selected: result.value.scene, at: now() });
    }
  }
  if (signal?.aborted) return '';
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
      ? `${body.slice(0, limit)}\n\n（正文太长已截断；要看全文再调 ${remoteCall({ name: item.hit.scene, pack: item.hit.pack })}）`
      : body;
    usable.push({ hit: item.hit, title, version, text: shown });
    used += shown.length;
  }
  if (!usable.length) {
    return buildDegradedText(top, '远程知识源返回的正文是空的。');
  }
  return buildGuideText(usable, allHits);
}

/**
 * 显式取用（`skill` 工具用）。返回：
 *   null                         → 不归远程管（本地照旧）
 *   {ok:true, text, scene}      → 远程包目录或远程场景正文
 *   {ok:false, error}           → 远程认证/找不到/不可用（中文文案）
 */
export async function readRemoteSkill(remote, args, { remoteOnly = false } = {}) {
  if (!remote || typeof remote.configured !== 'function') return null;
  let configured = false;
  let remoteOnlyNow = remoteOnly;
  try {
    await remote.view?.();
    configured = Boolean(remote.configured());
    remoteOnlyNow = remoteOnly || remote.isRemoteOnly?.() === true;
  } catch {
    configured = false;
  }
  if (!configured) return null;
  let snapshot = remote.snapshot();
  if (snapshot.state !== 'user') {
    return { ok: false, error: remoteAuthError(snapshot) };
  }
  const requested = String(args?.name ?? '').trim();
  if (!requested) return null;
  let packName = String(args?.pack ?? '').trim().replace(/^kb-/i, '').toLowerCase();
  if (requested.startsWith('@')) {
    const wanted = requested.slice(1).trim().toLowerCase();
    let pack = null;
    let current = snapshot;
    pack = (current.packs ?? []).find((item) => String(item?.name ?? '').toLowerCase() === wanted) ?? null;
    if (!pack && typeof remote.ensureFresh === 'function') {
      try { await remote.ensureFresh(); } catch { /* 失败按当前目录 */ }
      current = remote.snapshot();
      if (current.state !== 'user') {
        return { ok: false, error: remoteAuthError(current) };
      }
      pack = (current.packs ?? []).find((item) => String(item?.name ?? '').toLowerCase() === wanted) ?? null;
    }
    if (!pack) {
      if (remoteOnlyNow) {
        return { ok: false, error: { code: 'KB_REMOTE_NOT_FOUND', message: `远程知识源里没有叫「@${wanted}」的知识包。` } };
      }
      return null;
    }
    return { ok: true, text: remotePackBody(pack), pack: pack.name };
  }
  const sceneName = requested;
  const matchInSnapshot = (current) => {
    for (const pack of current.packs ?? []) {
      if (packName && String(pack?.name ?? '').toLowerCase() !== packName) continue;
      for (const scene of pack?.scenes ?? []) {
        if (String(scene?.scene ?? '').toLowerCase() === sceneName.toLowerCase()) return pack;
      }
    }
    return null;
  };
  let pack = matchInSnapshot(snapshot);
  if (!pack && typeof remote.ensureFresh === 'function') {
    // 取用前刷新；目录里找不到也可能刚被撤下，先刷新一次再判定。
    try { await remote.ensureFresh(); } catch { /* */ }
    snapshot = remote.snapshot();
    if (snapshot.state !== 'user') {
      return { ok: false, error: remoteAuthError(snapshot) };
    }
    pack = matchInSnapshot(snapshot);
  }
  if (!pack) return null;
  const result = await remote.getScene({ scene: sceneName, pack: pack.name });
  if (!result?.ok) {
    const error = result?.error ?? { code: 'KB_REMOTE_UNAVAILABLE', message: '远程知识源暂时不可用。' };
    return { ok: false, error };
  }
  const normalizedScene = { ...result.scene, pack: result.scene?.pack || pack.name };
  return { ok: true, text: renderRemoteSceneBody(normalizedScene), scene: normalizedScene };
}
