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
import { buildGuide, describeLock, readScenes } from '../scenes.mjs';
import { KB_SCENE_TOOL, KB_SKILL_PREFIX } from '../skills.mjs';

const KB_PACK_RE = /^[a-z][a-z0-9._-]{0,63}$/;
/** 与 `skills.mjs` 的索引缓存同档：场景多时一次读盘约 0.8 秒，短缓存避免每步重复付。 */
const KB_SCENE_CACHE_MS = 30_000;
/** `kb_scene({scene})` 的单条正文上限；本机现有知识包最大一条约 6.5k 字，16k 不会截到。 */
export const KB_SCENE_BODY_MAX_CHARS = 16_000;
/** `kb_scene({pack})` 的整包名单上限；现有最大包 73 条，约 8k 字。 */
export const KB_PACK_LIST_MAX_CHARS = 12_000;
const CANDIDATE_LIMIT = 20;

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

function oneLine(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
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
 * `agent/pre-step` 的 waterfall 监听器。先 `await next()`，只在决策是 enter、这一批确实有真实用户消息、
 * 并且知识包命中时才追加一条；读盘或拼文本出错都原样放行，不能让知识包故障挡住用户对话。
 * @param {{dir?: string, log?: (line: string) => void}} [options]
 */
export function createKbPreStep({ dir = undefined, log = undefined } = {}) {
  return async ({ messages, signal }, next) => {
    const decision = await next();
    if (decision?.kind === 'reject' || signal?.aborted || !Array.isArray(decision?.messages)) return decision;
    const task = humanTaskText(messages);
    if (!task) return decision;
    let text = '';
    try {
      text = buildKbGuideText(task, { dir });
    } catch (error) {
      try { log?.(`[seeact-kb] 自动命中读取失败：${error?.message ?? error}`); } catch { /* 日志也不能挡对话 */ }
      return decision;
    }
    if (!text || signal?.aborted) return decision;
    return { ...decision, messages: [...decision.messages, createKbContextMessage(text)] };
  };
}

function sceneCandidates(rows, limit = CANDIDATE_LIMIT) {
  const shown = rows.filter(modelVisible).slice(0, limit);
  if (!shown.length) return '(没有可用的候选)';
  return shown.map((scene) => `- ${scene.kbPkg} / ${scene.name}：${oneLine(scene.description, 60)}`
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
  if (scene.description) header.push(`说明：${oneLine(scene.description, 160)}`);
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
    ...visible.map((scene) => `- ${scene.name}：${oneLine(scene.description, 60)}${triggerLine(scene)}`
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
export async function runKbScene(args = {}, { dir = undefined } = {}) {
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

/** DSH `ctx.tools.register()` 用的工具定义。读-only，返回 `{text, meta}`。 */
export function buildKbSceneToolDefinition({ dir = undefined } = {}) {
  return {
    name: KB_SCENE_TOOL,
    description: '取 SeeAct 本机知识包场景的解密正文。传 scene 返回该条正文；只传 pack 列出该包的全部可用场景。磁盘 scene.md 是密文，别用文件读取。',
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
      return runKbScene(args ?? {}, { dir });
    },
  };
}
