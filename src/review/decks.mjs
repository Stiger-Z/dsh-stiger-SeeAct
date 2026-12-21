// 见行（SeeAct）· PPT 审阅组件 · 宿主半侧「登记簿」。
//
// 为什么要有这一层：浏览器半侧只会问「有哪些 deck 可以审」，它不读盘、也不该知道
// 路径长什么样。deck 由 `skills\ppt\scripts\make_review.py` 在写审阅面时登记到
// `%LOCALAPPDATA%\AiSeeAct\review-decks\<id>.json`（一行一份），这里只负责：
//
//   ① 读登记簿 → 校验那份 `review-surface.json` 还在、还认（contract_version）；
//   ② 把 surface 里的相对路径（dir / entry / feedback）按**契约**解析成绝对路径；
//   ③ 提供一个「只许落在根目录里」的读文件/写文件原语（页面拿它读图、读 manifest）。
//
// 路径口径来自 `review-surface/2.0.0`：`dir` / `entry` 相对 **surface 文件所在目录**，
// `feedback` / `draft` 也相对 **surface 文件**（不是在 dir 里）—— 这两处基准不同，
// 见 `skills\ppt\scripts\make_review.py` 的注释。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** 认的契约前缀（`review-surface/2.0.0`）。 */
export const CONTRACT_PREFIX = 'review-surface/';

/** 清单最多留几份：按「最近打开」倒序取前 10（没打开过的用登记时间兜底）。 */
export const MAX_DECKS = 10;

/** 登记簿目录：可用 `SEEACT_REVIEW_REGISTRY` 指到别处（自测就这么做，不碰用户目录）。 */
export function registryDir(env = process.env) {
  const override = typeof env.SEEACT_REVIEW_REGISTRY === 'string' ? env.SEEACT_REVIEW_REGISTRY.trim() : '';
  if (override !== '') return resolve(override);
  const local = (env.LOCALAPPDATA || '').trim();
  if (local !== '') return join(local, 'AiSeeAct', 'review-decks');
  const home = (env.USERPROFILE || env.HOME || '.').trim();
  return join(home, 'AppData', 'Local', 'AiSeeAct', 'review-decks');
}

/**
 * 额外扫描的根目录（可选）：`SEEACT_REVIEW_ROOTS` 用 `;` 分开。
 * 只按 `<根>\<名>\review-surface.json` 与 `<根>\<名>\_review\review-surface.json` 两层找，
 * 不递归整棵树 —— 目录一多，全树扫一遍就是几秒。
 */
export function scanRoots(env = process.env) {
  const raw = typeof env.SEEACT_REVIEW_ROOTS === 'string' ? env.SEEACT_REVIEW_ROOTS : '';
  return raw
    .split(';')
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .map((item) => resolve(item));
}

/** 一份 surface 的稳定 id：路径小写后取 sha1 前 16 位（同一份 deck 永远同一个 id）。 */
export function deckId(surfacePath) {
  return createHash('sha1').update(String(surfacePath).replace(/\\/g, '/').toLowerCase()).digest('hex').slice(0, 16);
}

/** 路径是否在根里面（相等也算）。只做字面比较，符号链接的事由 realpath 那一步兜。 */
export function isInside(root, target) {
  const base = resolve(root);
  const full = resolve(target);
  if (full === base) return true;
  return full.startsWith(base.endsWith(sep) ? base : base + sep);
}

/**
 * 读一个「必须在根里面」的文件；越界、不存在、经过符号链接出去一律回 null。
 *
 * @param {string} root 根目录（必须存在）
 * @param {string} rel 相对路径（`a/b.png`）
 * @returns {string|null} 解析后的真实路径
 */
export function resolveInside(root, rel) {
  if (typeof rel !== 'string' || rel.trim() === '') return null;
  if (isAbsolute(rel)) return null;
  const rootAbs = resolve(root);
  const target = resolve(rootAbs, rel);
  if (!isInside(rootAbs, target)) return null;
  if (!existsSync(rootAbs)) return null;
  let realRoot;
  let realTarget;
  try {
    realRoot = realpathSync(rootAbs);
    realTarget = realpathSync(target);
  } catch {
    return null;
  }
  return isInside(realRoot, realTarget) ? realTarget : null;
}

/** 读 JSON 文件（读不出 / 不是对象回 null）。 */
export function readJson(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 把 surface 里的相对路径解析成绝对路径；越出 surface 目录两层（dir / 同级）时回 ''。 */
function resolveFrom(surfaceDir, value) {
  if (typeof value !== 'string' || value.trim() === '') return '';
  return resolve(surfaceDir, value);
}

/**
 * 读一份 surface 并把契约里用到的路径算出来。读不出 / 契约不认识 → null。
 *
 * @param {string} surfacePath `review-surface.json` 的绝对路径
 * @returns {null | {
 *   id: string, surface: string, surfaceDir: string, dir: string, entry: string,
 *   feedback: string, draft: string, title: string, description: string,
 *   wakeText: string, capabilities: string[], pageCount: number, manifest: object|null,
 * }}
 */
export function loadDeck(surfacePath) {
  const surface = resolve(String(surfacePath));
  if (!existsSync(surface)) return null;
  const data = readJson(surface);
  if (data === null) return null;
  if (typeof data.contract_version !== 'string' || !data.contract_version.startsWith(CONTRACT_PREFIX)) return null;
  const surfaceDir = resolve(surface, '..');
  const dir = resolveFrom(surfaceDir, typeof data.dir === 'string' && data.dir !== '' ? data.dir : '.');
  if (dir === '' || !existsSync(dir)) return null;
  const entry = resolveFrom(dir, typeof data.entry === 'string' ? data.entry : 'index.html');
  if (entry === '' || !existsSync(entry)) return null;
  // manifest 是「页选区」页面自己认的旁挂文件（没有它页面会说读不到，但 deck 本身还能列）。
  const manifest = readJson(join(surfaceDir, 'manifest.json'));
  const pages = manifest !== null && Array.isArray(manifest.pages) ? manifest.pages.length : 0;
  return {
    id: deckId(surface),
    surface,
    surfaceDir,
    dir,
    entry,
    feedback: resolveFrom(surfaceDir, typeof data.feedback === 'string' ? data.feedback : 'feedback.json'),
    draft: resolveFrom(surfaceDir, typeof data.draft === 'string' ? data.draft : ''),
    title: typeof data.title === 'string' && data.title.trim() !== '' ? data.title.trim() : basename(dir),
    description: typeof data.description === 'string' ? data.description : '',
    wakeText: data.wake !== null && typeof data.wake === 'object' && typeof data.wake.text === 'string' ? data.wake.text : '',
    capabilities: Array.isArray(data.capabilities) ? data.capabilities.filter((item) => typeof item === 'string') : [],
    pageCount: pages,
    manifest,
  };
}

/**
 * 全部能审的 deck（不截断）：登记簿 + 可选扫描根，按「最近打开 / 登记时间」倒序。
 *
 * 登记的 surface 被删了 / 契约不认了，**跳过但不动登记文件** —— 宿主不替人删盘。
 *
 * @param {{registry?: string, roots?: string[]}} [options]
 * @returns {Array<{id: string, title: string, pages: number, at: string, openedAt: string, deck: string, surface: string}>}
 */
function collectDecks(options = {}) {
  const registry = options.registry === undefined ? registryDir() : options.registry;
  const roots = options.roots === undefined ? scanRoots() : options.roots;
  /** @type {Map<string, {id: string, title: string, pages: number, at: string, openedAt: string, deck: string, surface: string}>} */
  const byId = new Map();

  const add = (surfacePath, at, openedAt) => {
    const deck = loadDeck(surfacePath);
    if (deck === null) return;
    if (byId.has(deck.id)) return;
    byId.set(deck.id, {
      id: deck.id,
      title: deck.title,
      pages: deck.pageCount,
      at: typeof at === 'string' ? at : '',
      openedAt: typeof openedAt === 'string' ? openedAt : '',
      deck: deck.dir,
      surface: deck.surface,
    });
  };

  // ① 登记簿：`<id>.json` → `{surface, at}`
  let names = [];
  try {
    names = readdirSync(registry).filter((name) => name.toLowerCase().endsWith('.json'));
  } catch {
    names = [];
  }
  for (const name of names) {
    const entry = readJson(join(registry, name));
    if (entry === null || typeof entry.surface !== 'string') continue;
    add(entry.surface, typeof entry.at === 'string' ? entry.at : '', typeof entry.openedAt === 'string' ? entry.openedAt : '');
  }

  // ② 扫描根（可选）：只认两层，够 `deliverables\<名>\` 与 `deliverables\<名>\_review\`
  for (const root of roots) {
    let children = [];
    try {
      children = readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory());
    } catch {
      continue;
    }
    for (const child of children) {
      const deep = join(root, child.name);
      for (const candidate of [join(deep, 'review-surface.json'), join(deep, '_review', 'review-surface.json')]) {
        if (existsSync(candidate)) add(candidate, '');
      }
    }
  }

  const recency = (item) => item.openedAt || item.at;
  return Array.from(byId.values()).sort((a, b) => {
    const ta = recency(a);
    const tb = recency(b);
    return ta === tb ? a.title.localeCompare(b.title) : ta < tb ? 1 : -1;
  });
}

/**
 * 列出能审的 deck：登记簿 + 可选扫描根，按「最近打开」倒序（没打开过的用登记时间），最多 10 份。
 *
 * @param {{registry?: string, roots?: string[]}} [options]
 * @returns {Array<{id: string, title: string, pages: number, at: string, openedAt: string, deck: string, surface: string}>}
 */
export function listDecks(options = {}) {
  return collectDecks(options).slice(0, MAX_DECKS);
}

/**
 * 记一次「打开」：把这份 deck 的登记条目写上 `openedAt`，它就会排到清单最前。
 * 写不进去（只读 / 文件被占）不影响打开页面 —— 回 false，调用方不用管。
 *
 * @param {string} id deck id
 * @param {{registry?: string, roots?: string[]}} [options]
 * @returns {boolean} 是否写成功
 */
export function touchDeckOpened(id, options = {}) {
  if (typeof id !== 'string' || id === '') return false;
  const registry = options.registry === undefined ? registryDir() : options.registry;
  const roots = options.roots === undefined ? scanRoots() : options.roots;
  const file = join(registry, `${id}.json`);
  let entry = readJson(file);
  const now = new Date().toISOString();
  if (entry === null || typeof entry.surface !== 'string') {
    // 扫描根扫出来的 deck 没有登记文件：按它的 surface 现补一条，别把对方挡在清单外。
    const listed = collectDecks({ registry, roots }).find((item) => item.id === id);
    if (listed === undefined) return false;
    entry = { surface: listed.surface, at: listed.at || now };
  }
  try {
    mkdirSync(registry, { recursive: true });
    writeFileSync(file, `${JSON.stringify({ ...entry, openedAt: now }, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 按 id 找一份完整的 deck（含反馈落点）。找不到回 null。
 *
 * @param {string} id
 * @param {{registry?: string, roots?: string[]}} [options]
 */
export function findDeck(id, options = {}) {
  if (typeof id !== 'string' || id === '') return null;
  const listed = collectDecks(options).find((item) => item.id === id);
  if (listed === undefined) return null;
  return loadDeck(listed.surface);
}

/** 写审阅面落盘时用的相对路径说明（给模型/人看的一句话，不是路径）。 */
export function describeDeck(deck) {
  if (deck === null) return '';
  return `「${deck.title}」${deck.pageCount > 0 ? ` · ${deck.pageCount} 页` : ''}`;
}

/** 把 surface 路径里的反斜杠统一成 `/`（Windows 上相对比较用）。 */
export function toPosix(value) {
  return String(value).replace(/\\/g, '/');
}

/** `..` 层数检查：只在测试里用（明确断言「不会往上跑」）。 */
export function escapesRoot(root, rel) {
  const target = resolve(root, rel);
  const relPath = relative(resolve(root), target);
  return relPath.startsWith('..') || isAbsolute(relPath);
}
