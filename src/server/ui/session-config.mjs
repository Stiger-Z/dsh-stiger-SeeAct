/**
 * 会话固定的模型与权限档（2.0.3，2026-11-27；2026-12-28 从 `src\server\ui-server.mjs` 闭包拆出，行为逐字不变）。
 *
 * 用户当天的口径（原话）：「我切换了这个模型，后面的所有会话都默认按照当前模型加载，直到我下次再
 * 切换其他模型为止；**之前会话的模型不应该跟着我切换而改变**，除非我重新在该会话中切换。」
 *
 * 所以 agent.json 里那套（顶层 kind/baseUrl/model + profileId）只是**新会话的默认**：
 *   · 每条会话第一次跑之前，把「当时用的那一套 / 那个型号」写成一行 `model` 事件固定住；
 *   · 之后全局怎么换都不动它 —— 只有人**在这条会话里**点胶囊换，才再写一行（后写的算数）；
 *   · 2.0.3 之前跑过的老会话没有这一行：服务端启动时按**当时的默认**补一行（见 backfillSessionModels），
 *     补完就固定住，不会因为之后换模型而变。
 *
 * 钉的那套被删掉 / 改成空地址了 → 退回当前默认（能干活比「守住一个已经不存在的型号」重要）。
 */
import { normalizeProfiles, readConfig } from '../../agent/config.mjs';
import { createAutoReviewer } from '../../agent/review.mjs';
import { DEFAULT_PERMISSION, PERMISSION_LABEL, normalizePermissionMode } from '../../core/permission-modes.mjs';
import { appendEvent, listSessions, loadSession, readSessionSettings } from '../sessions.mjs';

/** 会话自己固定的模型（没有 = null）。 */
export function sessionPin(sessionId) {
  if (!sessionId) return null;
  try {
    return loadSession(sessionId).model || null;
  } catch {
    return null;
  }
}

/** 把一份配置收成 `model` 事件的形状。 */
export function pinOf(config) {
  return {
    profileId: String(config?.profileId || ''),
    kind: config?.kind === 'free' ? 'free' : 'api',
    model: String(config?.model || ''),
    effort: String(config?.reasoningEffort || ''),
  };
}

/** 全局配置 + 这条会话的固定项 → 这一轮真正该用的配置。 */
export function configForSession(sessionId) {
  const base = readConfig();
  const pin = sessionPin(sessionId);
  if (!pin) return base;
  const profiles = normalizeProfiles(base.profiles);
  const hit = pin.profileId ? profiles.find((p) => p.id === pin.profileId) : null;
  // 钉的那套被删了：退回当前默认，别抱着一个不存在的配置报错。
  if (pin.profileId && !hit) return base;
  if (!hit) {
    // 没有 profileId（老的自定义档）：只按会话记的型号 / 等级走，连接信息仍取当前默认。
    return {
      ...base,
      model: pin.model || base.model,
      reasoningEffort: pin.effort !== '' ? pin.effort : base.reasoningEffort,
    };
  }
  // 免费池那套：地址 / key 恒为空，聊天按 kind='free' 走池子（池子用哪个型号是 free.json 的事）。
  if (hit.kind === 'free') {
    return {
      ...base,
      profileId: hit.id,
      kind: 'free',
      baseUrl: '',
      apiKey: '',
      model: pin.model || 'auto',
      reasoningEffort: pin.effort !== '' ? pin.effort : (hit.effort || base.reasoningEffort),
    };
  }
  // 普通那套：地址 / key 取**这套现在的**（人换了 key 立刻生效），型号 / 等级取会话固定的。
  return {
    ...base,
    profileId: hit.id,
    kind: 'api',
    baseUrl: hit.baseUrl || base.baseUrl,
    apiKey: hit.apiKey || base.apiKey,
    model: pin.model || hit.model || base.model,
    reasoningEffort: pin.effort !== '' ? pin.effort : (hit.effort || base.reasoningEffort),
  };
}

/** 还没有固定项的会话：把「现在这份配置」固定进去（已有就不动）。 */
export function pinSessionIfNew(sessionId, config) {
  if (!sessionId || sessionPin(sessionId)) return false;
  return Boolean(appendEvent(sessionId, { type: 'model', ...pinOf(config) }));
}

/** 改会话的固定项（人在胶囊里换模型就是这条）。 */
export function pinSession(sessionId, pin) {
  return appendEvent(sessionId, { type: 'model', ...(pin || {}) });
}

/**
 * 这条会话现在按哪一档权限走（2026-12-03）。
 * 有 `permission` 事件 → 按它（认不出的按完全权限，别让一个坏值把工具全憋死）；
 * 没有 → 老会话，按**完全权限**（不是按当前默认：默认只影响新会话，老会话的壳子不能凭空收紧）。
 */
export function sessionPermissionOf(sessionId) {
  return normalizePermissionMode(readSessionSettings(sessionId).permission) || 'full';
}

/**
 * 新会话钉默认档：第一次发言时把「设置里那一档」写进会话，从此不受全局默认变动影响。
 * `preferred` = 页面带来的那一档（人空桌面上先挑过）：只有它合法才用它，否则按设置里的默认。
 * 已经有 `permission` 事件（人切过、或早就钉过）就一个字节都不动。
 */
export function pinPermissionIfNew(sessionId, preferred = '') {
  if (!sessionId) return false;
  if (normalizePermissionMode(readSessionSettings(sessionId).permission)) return false;
  const mode = normalizePermissionMode(preferred)
    || normalizePermissionMode(readConfig().permissionDefault)
    || DEFAULT_PERMISSION;
  return Boolean(appendEvent(sessionId, { type: 'permission', mode, at: new Date().toISOString() }));
}

/** 改这条会话的权限档（人点胶囊就是这条）。 */
export function setSessionPermission(sessionId, mode) {
  return appendEvent(sessionId, { type: 'permission', mode, at: new Date().toISOString() });
}

/**
 * 同一份口径的 `/api/permission` 处理（两条路由共用：`/api/permission` 与 `/api/chat` 里的先挑值）。
 * 只认三档；不合法 → 400 且一个字节都不写。
 */
export function applyPermission(sessionId, raw) {
  const mode = normalizePermissionMode(raw);
  if (!mode) return { ok: false, status: 400, error: '操作权限只认 read / full / auto 三档' };
  if (!setSessionPermission(sessionId, mode)) {
    return { ok: false, status: 500, error: '没存下来：会话文件写不动（磁盘满了 / 被占用）' };
  }
  return { ok: true, permission: mode, label: PERMISSION_LABEL[mode] };
}

/**
 * 自动审查（2026-12-03）：审阅员用**这条会话当前那套模型**（同一把 key / 同一地址）；
 * 用户这句话与已确认的计划由 runner 每次现传（见 `createToolRunner` 的 `reviewGoal` / 审查调用）。
 * 只在「自动审查」这一档被 tools 调；别的档一个请求都不多发。
 */
export function reviewerForSession(sessionId) {
  return createAutoReviewer({ config: configForSession(sessionId) });
}

/**
 * 老会话补固定项（2.0.3 升级时跑一次）：没有 `model` 行的会话，按**当前默认**补一行。
 * 语义就是「按你眼前这一份固定住」—— 2.0.3 之前跑过的会话本来就在用当前默认，
 * 补这一行只是让它们从今往后不再跟着全局换模型走。已经有固定项的会话一个字节都不动。
 */
export function backfillSessionModels() {
  const base = pinOf(readConfig());
  let touched = 0;
  for (const row of listSessions()) {
    if (sessionPin(row.id)) continue;
    if (appendEvent(row.id, { type: 'model', ...base })) touched += 1;
  }
  return touched;
}
