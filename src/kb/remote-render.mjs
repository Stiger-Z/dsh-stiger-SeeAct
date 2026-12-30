/**
 * 远程知识源自动命中与渲染的共用口径（F4-render）。
 *
 * DSH（`dsh-scenes.mjs`，工具 `kb_scene` / `kb_search`）与独立版（`remote-knowledge.mjs`，
 * 工具 `skill`）的模型可见文案逐字不同，这里只收「算法同一份、工具名由调用方给」的部分：
 * 2 秒命中预算、正文 TTL、仅远程提示、触发词命中排序，以及降级 / 命中指南文本的骨架。
 * 工具写法（reader / readerCall / leftHint）与截断函数（clip）由调用方传入，输出逐字沿用各自原口径。
 */
import { MAX_BODY, MAX_HIT_TOTAL, triggerHitScore } from '../scenes.mjs';

/** 票 08：远程知识源自动命中的整体预算（毫秒）—— 同一步里所有远程正文取回合计不超过它。 */
export const KB_REMOTE_HIT_BUDGET_MS = 2000;
/** 票 08：同会话正文内存缓存的 TTL（毫秒，默认 5 分钟）；台架可用环境变量缩短。 */
export const KB_REMOTE_BODY_TTL_MS = 5 * 60 * 1000;
export const REMOTE_ONLY_TEXT = '已开启「仅远程模式」，本机知识包不参与取用；关闭这个开关后本机包会恢复。';

export function remoteBodyTtlMs() {
  const raw = Number(process.env.SEEACT_KB_REMOTE_BODY_TTL_MS);
  return Number.isFinite(raw) && raw >= 20 ? raw : KB_REMOTE_BODY_TTL_MS;
}

/** 给一个 Promise 套上共享截止时间与取消信号；只返回状态，不抛错。 */
export function raceBudget(promise, deadline, signal) {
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
export function sortRemoteHits(hits) {
  return hits.sort((a, b) => b.score - a.score
    || String(a.pack).localeCompare(String(b.pack), 'en')
    || String(a.scene).localeCompare(String(b.scene), 'en'));
}

/** 用远程目录元数据做触发词匹配。 */
export function remoteHitList(snapshot, task) {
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

/**
 * 在整体预算内取回 `items` 缺的正文，结果写回 `item.selected`。
 * 状态：`ok` / `aborted`（取消）/ `degraded`（超时或取用失败，`detail` 是给模型的原因文案）。
 */
export async function fetchHitScenes({ remote, items, deadline, signal }) {
  const settled = await raceBudget(
    Promise.allSettled(items.map((item) => remote.getScene({ scene: item.hit.scene, pack: item.hit.pack }))),
    deadline,
    signal,
  );
  if (settled.status === 'aborted') return { status: 'aborted' };
  if (settled.status !== 'ok') {
    return { status: 'degraded', detail: '远程知识源超时（这次自动命中等待超过了 2 秒，已放弃等待）。' };
  }
  for (let index = 0; index < items.length; index += 1) {
    const result = settled.value[index];
    if (!result || result.status !== 'fulfilled' || !result.value?.ok) {
      const error = result?.value?.error ?? result?.reason?.kbError
        ?? { code: 'KB_REMOTE_UNAVAILABLE', message: '远程知识源暂时不可用。' };
      return { status: 'degraded', detail: error.message };
    }
    items[index].selected = result.value.scene;
  }
  return { status: 'ok' };
}

/** 按 `MAX_HIT_TOTAL` / `MAX_BODY` 预算把取回的正文拼成可注入的条目；`callForHit` 是超长截断提示里的调用样式。 */
export function buildUsableBodies(items, { callForHit }) {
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
      ? `${body.slice(0, limit)}\n\n（正文太长已截断；要看全文再调 ${callForHit(item.hit)}）`
      : body;
    usable.push({ hit: item.hit, title, version, text: shown });
    used += shown.length;
  }
  return usable;
}

/** 命中但没取回正文时的降级文本；`readerCall` 是各端「按场景名 + 包名取正文」的调用样式。 */
export function buildRemoteDegradedText(hits, detail, { readerCall, clip }) {
  return [
    '<system-reminder>',
    `以下远程知识源场景按这句话的触发词命中，但本轮没有取回正文：${detail}`,
    ...hits.map((hit) => `- ${hit.pack} / ${hit.scene}${hit.description ? `：${clip(hit.description, 80)}` : ''}`),
    '',
    `要正文就用 ${readerCall} 逐条取；这轮对话照常继续，别被这个失败挡住。`,
    '</system-reminder>',
  ].join('\n');
}

/**
 * 自动命中成功时的上下文文本。`reader` 是各端「工具入口」的写法（DSH 只写工具名），
 * `leftHint` 是结尾「其余命中怎么看」这一句的前半段。
 */
export function buildRemoteGuideText(usable, allHits, { reader, leftHint }) {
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
      + ` —— ${leftHint}，别拿现成那几条硬套。）`);
  }
  return [
    '<system-reminder>',
    `以下是远程知识源按这句话的触发词自动命中的场景正文，照它执行；要别的场景正文用 ${reader}：`,
    '',
    lines.join('\n'),
    '</system-reminder>',
  ].join('\n');
}
