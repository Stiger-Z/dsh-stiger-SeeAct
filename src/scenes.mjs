/**
 * 场景技能（0.38.0）—— 只装见行的客户也能「教一次、下次照做」。
 *
 * 为什么要有这一层（2026-11-16 定）：
 *   见行独立版原来只有「例程」（`routine.json`，能回放、能定时），但**模型不知道有它**：
 *   agent 的系统提示写死在 `src\agent\prompt.mjs`，`SKILL.md` 只是给人看的说明。
 *   客户做完一单活，下次还得从头教一遍 —— 这就把「经验」丢在了会话里。
 *
 * 场景包 = `<状态目录>\scenes\<名字>\`：
 *   `scene.md`    人写的规矩：frontmatter（name / description / triggers）+ 必问清单 + 口径 + 禁令
 *   `routine.json` 可选：同一场景的可执行步骤（`seeact routine run` / `schedule`）
 *
 * 注入口径（0.63.2 起；别改坏）：
 *   ① **清单只有一处**：场景 / 技能那条目录行在 `agent\context.mjs` 的 `buildSkillCatalog`
 *      （名字 + 一句说明 + 触发词）；这一段**不再另列一份** —— 0.63.1 前两段并列，
 *      16 个场景有 12 个各出现两次（实测重复 1 791 字符 = 两段 68.8%）；
 *   ② **正文按需**：用户这句话命中触发词，才把那一份正文整段注入这一次的系统提示；
 *   ③ 两条都不命中就一个字都不加 —— 没有场景的机器，提示词和以前逐字一样。
 *
 * 匹配只认**触发词子串**（大小写不敏感）：这是刻意的，不要改成让模型自己猜。
 * 猜错的代价是「没问齐就动手」，而漏配触发词只在保存时多填一次。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { SKILL_BODY_MAX_CHARS, buildSkillCatalog, readAgentsMd, skillToolGuide } from './agent/context.mjs';
import { installRoot } from './core/paths.mjs';
import { bodyOf, isSealedBody, localKeyFile, localMasterKey, openSceneText, resetLocalMasterKey } from './kb/kbcrypt.mjs';
import { stateDir } from './license/license.mjs';
import { memorySection } from './memory.mjs';
import { SKILLS_DIR, readAllSkills } from './skills.mjs';

export const SCENE_FILE = 'scene.md';
export const ROUTINE_FILE = 'routine.json';
/** 启用/停用的旁挂状态（0.49.1）：没有这份文件就是「启用」，所以已有场景目录一个字都不用改。 */
export const STATE_FILE = '.state.json';
/** 命中的正文最多注入这么多字符（步骤多的场景会很长，截断比撑爆上下文好）。 */
export const MAX_BODY = 6000;
/**
 * 一句话同时命中几条场景时，**最多贴几条正文**（2026-11-25）。
 * 以前只贴第 1 条，另一条它压根看不见 —— 于是凭想象把步骤拼出来。宁可多贴一两条。
 */
export const MAX_HIT_SCENES = 3;
/** 这几条正文加起来的预算（超过就往下截，留个「完整文件在哪」）。 */
export const MAX_HIT_TOTAL = 12000;
export const NAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;

export function scenesDir() {
  return join(stateDir(), 'scenes');
}

export function sceneNameOk(name) {
  return NAME_RE.test(String(name ?? '').trim());
}

/**
 * 读一个场景目录的状态（0.49.1 的启用 + 0.77.1 的「固定到首页」）：
 * <场景目录>\.state.json → { enabled, pinned, pinnedAt }。
 * 没有文件 / 读坏了都当「启用、没固定」—— 默认能干活，坏文件不许让场景悄悄失效。
 * @param {string} sceneDir 场景目录本身（`scenes\<名字>`），不是 scenes 的上级
 */
export function readSceneState(sceneDir) {
  const file = join(sceneDir, STATE_FILE);
  // `origin` = 这条场景从哪来（2026-11-26，用户口径：「生命周期只管会话里自己沉淀的那些」）：
  //   auto   = 会话里模型自己写的草稿 —— **只有这种参与 5 天 / 1 年生命周期**；
  //   manual = 人点「存成技能」/ 教学存的 —— 人已经拍板，不删也不归档；
  //   kb     = 知识包导入的（目录里有 `.kb.json`）—— 别人验证过的东西，一个字都不许我们动。
  // 没有 origin 的老场景：有 `.kb.json` 就 kb，否则 manual —— 都不会被扫走。
  const origin = existsSync(join(sceneDir, '.kb.json')) ? 'kb' : 'manual';
  // `status` 缺省 = active：这个字段是 2026-11-26 才加的，之前存的场景全都当正式场景，不能被扫走。
  const base = { enabled: true, pinned: false, pinnedAt: '', status: 'active', origin, createdAt: '', lastUsedAt: '', archivedAt: '' };
  if (!existsSync(file)) return base;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return {
      ...base,
      enabled: parsed?.enabled !== false,
      pinned: parsed?.pinned === true,
      pinnedAt: typeof parsed?.pinnedAt === 'string' ? parsed.pinnedAt : '',
      status: ['draft', 'active', 'archived'].includes(parsed?.status) ? parsed.status : 'active',
      origin: ['auto', 'manual', 'kb'].includes(parsed?.origin) ? parsed.origin : origin,
      createdAt: typeof parsed?.createdAt === 'string' ? parsed.createdAt : '',
      lastUsedAt: typeof parsed?.lastUsedAt === 'string' ? parsed.lastUsedAt : '',
      archivedAt: typeof parsed?.archivedAt === 'string' ? parsed.archivedAt : '',
    };
  } catch {
    return base;
  }
}

/** 写一个场景目录的启用状态；只写这一份旁挂文件，scene.md 一个字都不动。
    0.77.1：顺手把「固定到首页」那两格原样带回来 —— 停用 / 启用不该把固定位冲掉。
    2026-11-26：其余状态（status / createdAt / lastUsedAt / archivedAt）一律原样带回，别写一次就丢。 */
export function writeSceneState(sceneDir, enabled, now = new Date()) {
  const file = join(sceneDir, STATE_FILE);
  const prev = readSceneState(sceneDir);
  const state = { ...prev, enabled: Boolean(enabled), updatedAt: now.toISOString() };
  if (!prev.pinned) {
    delete state.pinned;
    delete state.pinnedAt;
  }
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  return { enabled: Boolean(enabled) };
}

// ── 场景生命周期（2026-11-26）─────────────────────────────────────────────
// 规则（用户定）：新东西先进 draft；到限没被用到就删；期内用到就沉淀成 active；
// active 到限没被用到就归档成 archived；下次又出现「一样」的草稿，直接把归档那份激活。
// 「用到」= 触发词命中并真把正文贴出去（buildGuide）、或用户/模型按名字取正文（skill 工具）。
// **凡是自动判定都有误判空间**，所以另留一条人手出口：`promote` 直接指定沉淀，不看天数。
// 两个期限都是**设置项**（2026-11-26 用户：「不是一年没用，应该是到限自动归档，5 天和 1 年你给我参数让我改」），
// 这里的常量只是默认值，真正生效的由 `sweepScenes(dir, now, { draftTtlDays, archiveAfterDays })` 传进来。
/** 草稿保留天数（默认 5 天）。 */
export const DRAFT_TTL_DAYS = 5;
/** 正式技能多久没用就归档（默认 365 天）。 */
export const ARCHIVE_AFTER_DAYS = 365;
/**
 * 「到限自动归档」默认管哪些来源（2026-11-26 用户口径：**会话技能 + 会话沉淀**）。
 * 知识包默认**不**参与（导入的东西不归机器悄悄归档）；归档只改 `.state.json` 的状态、**不删正文**，
 * 点「拉回」就回来。要放大/收窄用设置页三个勾选，或环境变量 `SEEACT_ARCHIVE_ORIGINS`、`scenes sweep --include`。
 * **草稿到期删除永远只管 auto**（草稿本来就只会是 auto）。
 */
export const ORIGINS = ['auto', 'manual', 'kb'];
export const ARCHIVE_ORIGINS_DEFAULT = ['auto', 'manual'];

/** 解析「哪些来源参与到限归档」：`all` = 三种都算；空 / 认不出 → 默认 `auto, manual`。 */
export function parseArchiveOrigins(input = process.env.SEEACT_ARCHIVE_ORIGINS) {
  const raw = String(input ?? '').trim().toLowerCase();
  if (!raw) return [...ARCHIVE_ORIGINS_DEFAULT];
  const parts = raw.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean);
  if (parts.includes('all')) return [...ORIGINS];
  const picked = [...new Set(parts.filter((item) => ORIGINS.includes(item)))];
  return picked.length ? picked : [...ARCHIVE_ORIGINS_DEFAULT];
}
const DAY_MS = 86_400_000;
const SCENE_STATUSES = ['draft', 'active', 'archived'];

/**
 * 改一个场景的生命周期状态（`draft` / `active` / `archived`）。
 * 这是**人手出口**：`promote` = 直接沉淀，不等到 5 天；`archive` = 立刻归档；`restore` = 从归档拉回 active。
 * 只写 `.state.json`，scene.md 一个字不动；目录不存在 / 不是场景回 null。
 */
export function setSceneStatus(folder, status, dir = scenesDir(), now = new Date()) {
  const name = String(folder ?? '').trim();
  if (!sceneNameOk(name)) throw new Error('场景名不合法');
  if (!SCENE_STATUSES.includes(status)) throw new Error('状态只能是 draft / active / archived');
  const target = join(dir, name);
  if (!existsSync(join(target, SCENE_FILE))) return null;
  const prev = readSceneState(target);
  const next = { ...prev, status, updatedAt: now.toISOString() };
  if (status === 'draft') {
    next.createdAt = now.toISOString();
    delete next.archivedAt;
  } else if (status === 'active') {
    delete next.archivedAt;
  } else {
    next.archivedAt = now.toISOString();
  }
  writeFileSync(join(target, STATE_FILE), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { folder: name, status };
}

/**
 * 记一次「用到了」：写 lastUsedAt；草稿被用到就当场沉淀成 active（这就是「5 天内用到就沉淀」）。
 * **永不抛错** —— 它在拼系统提示的路径上，写不了不能拖垮这一轮。
 * @returns {string|null} 写后的状态；写不了回 null
 */
export function markSceneUsed(sceneDir, now = new Date()) {
  try {
    const prev = readSceneState(sceneDir);
    const next = { ...prev, lastUsedAt: now.toISOString(), updatedAt: now.toISOString() };
    if (prev.status === 'draft') {
      next.status = 'active';
      delete next.archivedAt;
    }
    writeFileSync(join(sceneDir, STATE_FILE), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return next.status;
  } catch {
    return null;
  }
}

/**
 * 惰性清理一轮（**只做两件确定的事**，别扩）：
 *   ① draft 且有 createdAt、超过 TTL、**从没被用到** → 删目录；
 *   ② active 且有 lastUsedAt、超过归档天数 → 标 archived（不删）。
 * 没有 createdAt / lastUsedAt 的老场景一律不动（它们是这个字段出现之前存的，不能被误扫）。
 */
export function sweepScenes(dir = scenesDir(), now = new Date(), options = {}) {
  const removed = [];
  const archived = [];
  if (!existsSync(dir)) return { removed, archived };
  // 到限归档管哪些来源：默认会话技能 + 会话沉淀（用户口径 2026-11-26）；知识包要人勾才参与。
  const archiveOrigins = Array.isArray(options.archiveOrigins)
    ? options.archiveOrigins
    : parseArchiveOrigins(options.archiveOrigins);
  // 两个期限都是设置项（默认 5 / 365）；传 0 / 负数当没给，回默认 —— 清 0 天会把草稿全删，不该是误触的结果。
  const draftTtlDays = Number(options.draftTtlDays) > 0 ? Number(options.draftTtlDays) : DRAFT_TTL_DAYS;
  const archiveAfterDays = Number(options.archiveAfterDays) > 0 ? Number(options.archiveAfterDays) : ARCHIVE_AFTER_DAYS;
  for (const scene of readScenes(dir)) {
    const state = readSceneState(scene.dir);
    // 草稿到期规则：只清「会话里自己沉淀的」（知识包 / 人存的不会有草稿状态）。
    if (state.origin === 'auto' && state.status === 'draft' && state.createdAt) {
      const age = now.getTime() - Date.parse(state.createdAt);
      if (Number.isFinite(age) && age > draftTtlDays * DAY_MS && !state.lastUsedAt) {
        try {
          rmSync(scene.dir, { recursive: true, force: true });
          removed.push(scene.folder);
        } catch {
          /* 删不掉就留着，下一轮再试 */
        }
      }
      continue;
    }
    // 到限归档：来源由参数定；**没有 lastUsedAt 的一律不动**（老场景 / 从没被用到过）。
    if (!archiveOrigins.includes(state.origin)) continue;
    if (state.status === 'active' && state.lastUsedAt) {
      const age = now.getTime() - Date.parse(state.lastUsedAt);
      if (Number.isFinite(age) && age > archiveAfterDays * DAY_MS) {
        setSceneStatus(scene.folder, 'archived', dir, now);
        archived.push(scene.folder);
      }
    }
  }
  return { removed, archived };
}

/**
 * 每天最多扫一次（拼系统提示时顺手调）。目录不存在 / 刚扫过 → 回 null，一个文件都不写。
 */
export function maybeSweep(dir = scenesDir(), now = new Date(), options = {}) {
  const target = dir || scenesDir();
  if (!existsSync(target)) return null;
  const stamp = join(target, '.sweep.json');
  let last = 0;
  try {
    last = Date.parse(JSON.parse(readFileSync(stamp, 'utf8'))?.at);
  } catch {
    /* 没扫过 */
  }
  if (Number.isFinite(last) && now.getTime() - last < DAY_MS) return null;
  const result = sweepScenes(target, now, options);
  try {
    writeFileSync(stamp, `${JSON.stringify({ at: now.toISOString(), ...result }, null, 2)}\n`, 'utf8');
  } catch {
    /* 写不了就算了，下次再扫 */
  }
  return result;
}

/**
 * 设置一个场景启用/停用：先确认它真是场景（有 scene.md），否则回 null 让调用方报 404。
 * 停用 = 系统提示不再列它、也不再把正文注进去（读盘那一层过滤，不是界面上藏一下）。
 */
export function setSceneEnabled(folder, enabled, dir = scenesDir()) {
  const name = String(folder ?? '').trim();
  if (!sceneNameOk(name)) throw new Error('场景名不合法');
  const target = join(dir, name);
  if (!existsSync(join(target, SCENE_FILE))) return null;
  writeSceneState(target, enabled);
  return { folder: name, enabled: Boolean(enabled) };
}

/**
 * 固定 / 取消固定到首页「技能学习」那组（0.77.1）：首页只摆 **两张** 场景卡，
 * 固定第三张时把最早固定的那张自动取消（用户原话：「拿后面的更新前面的」）。
 * 先确认它真是场景（有 scene.md），否则回 null 让调用方报 404。
 * @returns {{folder:string, pinned:boolean, bumped:string[]}|null} bumped = 被顶掉的场景目录名
 */
export function setScenePinned(folder, pinned, dir = scenesDir(), now = new Date()) {
  const name = String(folder ?? '').trim();
  if (!sceneNameOk(name)) throw new Error('场景名不合法');
  const target = join(dir, name);
  if (!existsSync(join(target, SCENE_FILE))) return null;
  const prev = readSceneState(target);
  // 全量带回（2026-11-26）：以前只写 enabled，固定一次就把 status / origin / createdAt 冲掉了。
  const state = { ...prev, updatedAt: now.toISOString() };
  delete state.pinned;
  delete state.pinnedAt;
  if (pinned) {
    state.pinned = true;
    state.pinnedAt = now.toISOString();
  }
  writeFileSync(join(target, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  if (!pinned) return { folder: name, pinned: false, bumped: [] };
  // 首页只有两个固定位：固定第三张时，按 pinnedAt 从早到晚把多出来的顶掉。
  const others = readScenes(dir)
    .filter((scene) => scene.pinned && scene.folder !== name)
    .sort((a, b) => String(a.pinnedAt || '').localeCompare(String(b.pinnedAt || '')));
  const bumped = [];
  for (const old of others.slice(0, Math.max(0, others.length - 1))) {
    const oldTarget = join(dir, old.folder);
    const oldState = { ...readSceneState(oldTarget), updatedAt: now.toISOString() };
    delete oldState.pinned;
    delete oldState.pinnedAt;
    writeFileSync(join(oldTarget, STATE_FILE), `${JSON.stringify(oldState, null, 2)}\n`, 'utf8');
    bumped.push(old.folder);
  }
  return { folder: name, pinned: true, bumped };
}

const unquote = (value) => String(value ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');

/** 触发词：收数组或「逗号 / 顿号 / 分号」分隔的一行字；去重、去空。 */
export function parseTriggers(input) {
  const parts = Array.isArray(input) ? input : String(input ?? '').split(/[,，、;；]/);
  const out = [];
  for (const part of parts) {
    const text = String(part ?? '').trim();
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

/**
 * 自动生成的触发词里不要这几个词（2026-11-24 · 两个「存成技能 / 录屏教学」弹层不再让人填这一格）。
 *
 * 判据只有一条：**这句话里出现它，不代表要办这件事**。「直接执行 / 不用模版」是让人怎么干的，
 * 「Excel / 桌面 / 单据」是谁都会说的 —— 拿它们当触发词，等于把这份场景挂到每一句话上。
 */
const TRIGGER_STOP = new Set([
  '直接执行', '不用模版', '不用模板', '模版', '模板', '帮我', '麻烦', '请', '任务', '场景', '技能', '步骤',
  '流程', '方法', '操作', '处理', '执行', '工作', '事情', '这个', '那个', '一下', '自动', '默认', '按照',
  '照做', '演示', '教学', '录制', '示例', '例子', '测试', '刚才', '然后', '以及', '还有', '现在', '目前',
  '当前', '桌面', '单据', '数据', '表格', '文件', '界面', '窗口', '电脑', '系统', '软件', '今天',
  'excel', 'word', 'ppt', 'pdf', 'chrome', 'edge', 'browser', 'windows', 'desktop', 'http', 'https', 'html',
]);

/** 削虚词头（「把 / 将 / 先 / 当前 / 帮我」…）与虚词尾（「成 / 了 / 一下」…）：留下的才是能出口的短语。 */
const TRIGGER_HEAD = /^(?:把|将|对|在|用|从|给|为|按|照|先|再|然后|麻烦|帮我|请|我|你|它|这个|那个|这|那|当前|目前|现在|今天|直接|自动|需要|打算|准备|想|要)+/;
const TRIGGER_TAIL = /(?:成|好|完|了|的|吧|呢|吗|啊|一下|再|出来|下来|进去|上去|一遍|下)+$/;
/** 「在<哪儿>里做…」的状语：「在金蝶里录销售订单」→「录销售订单」（前面那个地名谁也不会照着说）。 */
const TRIGGER_LOC = /^[^里中内]{1,12}[里中内]/;

/**
 * 触发词自动生成（2026-11-24）：人不再填这一格，从**任务名称 / 任务说明**里切。
 *
 * 为什么从这两个字段切：那是人当场写下的话，词也在他嘴里；拿目录名（`scene-20261124-1034`）凑
 * 只是把「永远命中不了」写死。切完按三条筛：
 *   ① 削掉虚词头尾（见上两行的两条正则），留下短语本体；
 *   ② 太短的不留（纯中文 <3 字、纯英文 <4 个字母）—— 两字词到处都是，会把别的场景抢走；
 *   ③ 停用词不留（`TRIGGER_STOP`）。
 * 一个都筛不出来就回空表 —— 宁可只靠 `/任务ID` 点名，也不硬塞一个命中不了的词
 * （`buildGuide` 对空触发词的处理本来就是「不参与匹配」，不会因此多贴一次正文）。
 *
 * @param {{title?: string, description?: string, max?: number}} [opts] 任务名称 / 任务说明 / 最多几个
 * @returns {string[]} 触发词（可能为空）
 */
export function autoTriggers({ title = '', description = '', max = 5 } = {}) {
  const out = [];
  const keep = (raw) => {
    if (out.length >= max) return;
    let word = String(raw ?? '').replace(/[\s"'“”‘’《》「」『』()（）[\]【】]+/g, '');
    for (let i = 0; i < 3; i += 1) {
      const next = word.replace(TRIGGER_HEAD, '').replace(TRIGGER_LOC, '').replace(TRIGGER_TAIL, '');
      if (next === word) break;
      word = next;
    }
    if (!word || word.length > 14) return;
    const cjk = /[\u4e00-\u9fa5]/.test(word);
    if (cjk ? word.length < 3 : word.length < 4) return;
    if (TRIGGER_STOP.has(word.toLowerCase())) return;
    // 一个短语包含另一个就只留先来的那份（「即时库存导出」在，就不再塞「即时库存」）
    if (out.some((one) => one.includes(word) || word.includes(one))) return;
    out.push(word);
  };
  for (const text of [title, description]) {
    // 逗号 / 顿号 / 冒号 / 斜杠 / 反斜杠 / 句末标点 / 空白都算短语边界
    for (const part of String(text ?? '').split(/[,，、;；:：/\\|.。!！?？~～\s]+/)) keep(part);
  }
  return out;
}

/**
 * 解析一份 scene.md。缺 name 或 description 的不算场景（和随包技能同一条规矩）。
 *
 * 0.79.0：正文可能是封起来的（`kb2:` = 知识包装进来后本机重封，`kb1:` = 包里的原样）。
 * 传了 `folder` 才解，解不开就**不是崩**：`body:''` + `locked:true`，让上层说「本机未解锁」。
 * 明面那几行（name / description / triggers）永远是明文 —— 触发词匹配和清单都靠它们。
 *
 * 0.85.9：`locked` 之外还带 `lockReason` / `lockDetail` —— 以前所有失败都塌成「本机未解锁」，
 * 一次 DPAPI 超时会把 73 个场景全报成「这包是在别的机器上装的」，指错方向（2026-11-20 现场）。
 *
 * @param {string} text
 * @param {string} [folder] 场景目录名（解封时当 HKDF 的 info 用；不传 = 不去解）
 * @param {{lockFailure?: {code:string,message:string}|null}} [opts] 整批已知的失败原因（readScenes 先探过一次）
 * @returns {{name:string, description:string, triggers:string[], body:string, createdAt:string,
 *            locked:boolean, sealed:boolean, lockReason:string, lockDetail:string}|null}
 */
export function parseScene(text, folder = '', opts = {}) {
  const source = String(text ?? '');
  const m = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return null;
  const field = (key) => {
    // `[ \t]*` 而不是 `\s*`：`\s` 会吃掉换行，把 YAML 列表的第一项当成行内值（实测踩过）。
    const hit = m[1].match(new RegExp(`^${key}:[ \\t]*(.+)$`, 'm'));
    return hit ? unquote(hit[1]) : '';
  };
  const name = field('name');
  const description = field('description');
  if (!name || !description) return null;

  const triggers = [];
  const push = (value) => {
    for (const item of String(value).split(/[,，、;；]/)) {
      const text = item.trim();
      if (text && !triggers.includes(text)) triggers.push(text);
    }
  };
  const inline = field('triggers');
  if (inline) push(inline);
  // 也认 YAML 列表：triggers:\n  - 录单\n  - 建单
  const block = m[1].match(/^triggers:[ \t]*\r?\n((?:[ \t]+-\s*.+\r?\n?)+)/m);
  if (block) {
    for (const line of block[1].split(/\r?\n/)) push(line.replace(/^[ \t]*-\s*/, ''));
  }

  const rawBody = source.slice(m[0].length).trim();
  const sealed = isSealedBody(rawBody);
  let body = rawBody;
  let locked = false;
  let lockReason = '';
  let lockDetail = '';
  if (sealed) {
    body = '';
    if (folder) {
      const known = opts.lockFailure ?? null;
      if (known) {
        // 整批同一个原因（本机密钥这次读不出来）：别再逐个去解，73 次 DPAPI 会把清单拖成两分钟
        locked = true;
        lockReason = String(known.code || 'KB_CRYPT');
        lockDetail = String(known.message || '');
      } else {
        try {
          body = bodyOf(openSceneText(source, { folder }));
        } catch (error) {
          locked = true;
          lockReason = String(error?.code || 'KB_CRYPT');
          lockDetail = String(error?.message ?? error ?? '');
        }
      }
    } else {
      locked = true;
      lockReason = 'NO_FOLDER';
      lockDetail = '没给场景目录名（解 kb2 要用它当 HKDF 的 info）';
    }
  }

  return {
    name,
    description,
    triggers,
    createdAt: field('createdAt'),
    body,
    sealed,
    locked,
    lockReason,
    lockDetail,
    // 0.75.0：和 DSH 同名同义的两个开关 —— `disable-model-invocation: true` 只给用户点名用；
    // `user-invocable: false` 只给模型用。都没写 = 都能（以前的场景一个字都不用改）。
    modelInvocable: !/^true$/i.test(field('disable-model-invocation')),
    userInvocable: !/^false$/i.test(field('user-invocable')),
  };
}

/**
 * 解封失败的几种原因，各给一句「怎么办」。**别把它们塌成一句话** ——
 * 「换了机器」和「这次没跑起来」的处置完全相反（一个要重装包，一个只要重试）。
 */
export const LOCK_HINTS = {
  KB_LOCKED: '正文是用另一台机器 / 另一个 Windows 用户的密钥封的：换回那台，或在这台把同一个知识包重装一次',
  KB_NO_LOCAL_KEY: '本机密钥对不上或不见了（<状态目录>\\.kb-key）：在这台把同一个知识包重装一次，会按本机密钥重封',
  KB_KEY_UNREADABLE: '本机密钥这次没读出来（Windows 的 DPAPI 没起来 / 超时）：不是换了机器，重试一次通常就好',
  KB_BAD_CIPHER: '这一条的密文坏了（文件被改过或没拷全）：重装这个知识包',
  KB_BAD_MANIFEST: '包内密文缺盐（manifest 里没有 enc.salt）：这个包打坏了，重新出包',
  NO_FOLDER: '解析时没给场景目录名，解不了（内部调用的问题）',
  KB_CRYPT: '解不开，原因没能归类（把这条报给开发）',
};

/** 一条场景解不开时说清原因 + 处置。没锁就返回空串。 */
export function describeLock(scene) {
  if (!scene || scene.locked !== true) return '';
  const reason = scene.lockReason || 'KB_CRYPT';
  const hint = LOCK_HINTS[reason] || LOCK_HINTS.KB_CRYPT;
  const detail = String(scene.lockDetail ?? '').trim();
  return detail ? `（${reason}）${hint}。底层原因：${detail}` : `（${reason}）${hint}`;
}

/**
 * 一批场景里解不开的按原因归堆 —— 界面顶部一句话、doctor 自检、CLI 都用它。
 * 一条都没锁就返回 null（正常机器上调用方什么都不用画）。
 */
export function summarizeSceneLocks(rows = []) {
  const total = (rows ?? []).length;
  const locked = (rows ?? []).filter((row) => row.locked === true);
  if (!locked.length) return null;
  const byReason = {};
  for (const row of locked) {
    const reason = row.lockReason || 'KB_CRYPT';
    if (!byReason[reason]) byReason[reason] = { count: 0, hint: LOCK_HINTS[reason] || LOCK_HINTS.KB_CRYPT };
    byReason[reason].count += 1;
  }
  const reasons = Object.keys(byReason);
  const retryable = reasons.some((reason) => reason === 'KB_KEY_UNREADABLE');
  return {
    locked: locked.length,
    total,
    byReason,
    retryable,
    // 只有「本机密钥这次没读出来」才值得让用户点重试；其余都得重装包
    hint: reasons.length === 1
      ? byReason[reasons[0]].hint
      : `原因不止一种：${reasons.map((reason) => `${reason} ${byReason[reason].count} 个`).join('、')} —— 先把重装包这件事做完再看`,
  };
}

/**
 * 本机密钥「先探一次」的探针：整批场景共用一个结论，别每个场景都去等一次 DPAPI
 * （73 个场景 × 1.9 s = 两分钟，CD 上也说不过去）。
 *
 * 0.85.9：一次临时失败（DPAPI 那次没起来）会把所有 kb2 场景连坐标成 locked ——
 * 所以探针失败先 `resetLocalMasterKey()` 再试一次，两次都失败才认。
 * 返回函数：无参调用 → `null`（能解）或 `{code, message}`（整批同一原因）。
 */
export function createLocalKeyProbe() {
  let checked = false;
  let failure = null;
  return () => {
    if (checked) return failure;
    checked = true;
    if (!existsSync(localKeyFile())) return null; // 没有密钥文件：让 parseScene 走正常路径（会生成一份新的）
    try {
      localMasterKey();
    } catch (first) {
      resetLocalMasterKey();
      try {
        localMasterKey();
      } catch (second) {
        failure = { code: String(second?.code || 'KB_KEY_UNREADABLE'), message: String(second?.message ?? second) };
      }
    }
    return failure;
  };
}

/** 扫一个目录：每个含 `scene.md` 的子目录算一个场景；按修改时间新的在前。 */
export function readScenes(dir = scenesDir()) {
  if (!existsSync(dir)) return [];
  const rows = [];
  const ensureLocalKey = createLocalKeyProbe();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const folder = join(dir, entry.name);
    const file = join(folder, SCENE_FILE);
    if (!existsSync(file)) continue;
    let scene;
    try {
      const text = readFileSync(file, 'utf8');
      const lockFailure = isSealedBody(bodyOf(text)) ? ensureLocalKey() : null;
      scene = parseScene(text, entry.name, { lockFailure });
    } catch {
      continue;
    }
    if (!scene) continue;
    const routineFile = join(folder, ROUTINE_FILE);
    const hasRoutine = existsSync(routineFile);
    let mtime = 0;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {
      /* */
    }
    const state = readSceneState(folder);
    // 2026-11-25：装知识包时写的 `.kb.json`（哪个包/哪一版/标题）—— 技能清单按包聚合靠它。
    // 手存的场景没有这份文件（或读坏了）就当无包，清单里照旧进「其余」那一行。
    let kb = null;
    try {
      const mark = join(folder, '.kb.json');
      if (existsSync(mark)) kb = JSON.parse(readFileSync(mark, 'utf8'));
    } catch {
      kb = null;
    }
    rows.push({
      ...scene,
      folder: entry.name,
      dir: folder,
      file,
      routineFile: hasRoutine ? routineFile : '',
      hasRoutine,
      mtime,
      kbPkg: String(kb?.pkg ?? '').trim(),
      kbTitle: String(kb?.title ?? '').trim(),
      kbVersion: String(kb?.version ?? '').trim(),
      enabled: state.enabled,
      pinned: state.pinned,
      pinnedAt: state.pinnedAt,
      // 生命周期（2026-11-26）：缺省 active，老场景不受影响。
      status: state.status,
      origin: state.origin,
      createdAt: state.createdAt,
      lastUsedAt: state.lastUsedAt,
      archivedAt: state.archivedAt,
    });
  }
  return rows.sort((a, b) => b.mtime - a.mtime);
}

/** 场景的人读名字（`renderSceneMarkdown` 写在正文第一行）；解不开 / 没写就退回目录名。 */
function sceneTitle(scene) {
  const hit = String(scene.body || '').match(/^#\s+(.+)$/m);
  return hit ? hit[1].trim() : scene.name;
}

/** 给界面 / CLI 的清单（不带正文，避免把整库塞进接口）。 */
export function listScenes(dir = scenesDir()) {
  return readScenes(dir).map((scene) => ({
    name: scene.name,
    // 2026-11-24：`title` = 存场景时填的「任务名称」。定时任务那头用它当任务名（同一个词指同一件东西）。
    title: sceneTitle(scene),
    description: scene.description,
    triggers: scene.triggers,
    folder: scene.folder,
    file: scene.file,
    hasRoutine: scene.hasRoutine,
    updatedAt: scene.mtime ? new Date(scene.mtime).toISOString() : '',
    steps: countRoutineSteps(scene.routineFile),
    enabled: scene.enabled !== false,
    pinned: scene.pinned === true,
    pinnedAt: scene.pinnedAt || '',
    sealed: scene.sealed === true,
    locked: scene.locked === true,
    lockReason: scene.lockReason || '',
    lockDetail: String(scene.lockDetail || '').slice(0, 300),
    lockHint: scene.locked === true ? (LOCK_HINTS[scene.lockReason] || LOCK_HINTS.KB_CRYPT) : '',
    // T3：统一发现时靠它把知识包场景挡在 `/` 菜单与 DSH provider 之外（知识包只经 kb-<包> 出现）。
    kbPkg: scene.kbPkg || '',
    modelInvocable: scene.modelInvocable !== false,
    userInvocable: scene.userInvocable !== false,
    // 生命周期（2026-11-26）：界面靠 `status` 分开「草稿 / 正式 / 归档」三组。
    status: scene.status || 'active',
    // auto = 会话里自己沉淀的（只有它走生命周期）；manual = 人存的；kb = 知识包导入的。
    origin: scene.origin || 'manual',
    createdAt: scene.createdAt || '',
    lastUsedAt: scene.lastUsedAt || '',
    archivedAt: scene.archivedAt || '',
  }));
}

function countRoutineSteps(file) {
  if (!file || !existsSync(file)) return 0;
  try {
    const routine = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(routine.steps) ? routine.steps.length : 0;
  } catch {
    return 0;
  }
}

/** 命中：用户这句话里出现任一触发词（大小写不敏感）。没有触发词的场景不参与匹配。 */
export function matchScenes(scenes, task) {
  const hay = String(task ?? '').toLowerCase();
  if (!hay) return [];
  return scenes.filter((scene) => (scene.triggers ?? []).some((trigger) => {
    const needle = String(trigger ?? '').trim().toLowerCase();
    return needle.length > 0 && hay.includes(needle);
  }));
}

/**
 * 触发词命中强度：个数为主，词越具体（越长，最多算 8 个字）越靠前。
 * 独立版自动命中排序与知识服务端 `kb_search` 共用这一份口径（同源，别各写一套）。
 * @param {string[]} triggers 场景的触发词
 * @param {string} task 用户这句话（或检索词）
 * @returns {number}
 */
export function triggerHitScore(triggers, task) {
  const hay = String(task ?? '').toLowerCase();
  if (!hay) return 0;
  let score = 0;
  for (const trigger of triggers ?? []) {
    const needle = String(trigger ?? '').trim().toLowerCase();
    if (needle && hay.includes(needle)) score += 1 + Math.min(needle.length, 8) / 8;
  }
  return score;
}

/** 把检索词切成小写词元（知识服务端 `kb_search` 与 DSH 本地检索共用）。 */
export function searchTerms(query) {
  const parts = String(query ?? '').toLowerCase().split(/[\s,，、;；|/。.!！?？:：()（）]+/);
  return [...new Set(parts.map((item) => item.trim()).filter(Boolean))];
}

/**
 * 一条场景对 query 的命中：触发词子串沿用自动命中算法，关键词比对名称 / 说明 / 包信息。
 * 知识服务端 `kb_search` 与 DSH 本地检索共用这一份口径（同源，别各写一套）。
 * @param {{name: string, title?: string, version?: string, description?: string}} index 包级元数据
 * @param {{name: string, sceneName?: string, description?: string, triggers?: string[]}} scene 场景元数据
 * @param {string} query 检索词
 * @param {string[]} [terms] 预先切好的词元（不传则现切）
 */
export function scoreSceneForSearch(index, scene, query, terms = searchTerms(query)) {
  const matched = [];
  let score = 0;
  const triggers = Array.isArray(scene.triggers) ? scene.triggers.map((item) => String(item ?? '')) : [];
  const triggerScore = triggerHitScore(triggers, query);
  if (triggerScore > 0) {
    for (const trigger of triggers) {
      const needle = trigger.trim().toLowerCase();
      if (needle && String(query ?? '').toLowerCase().includes(needle)) {
        matched.push({ kind: 'trigger', field: 'triggers', value: trigger });
      }
    }
    score += triggerScore;
  }
  const fields = [
    ['pack.name', index.name],
    ['pack.title', index.title ?? ''],
    ['pack.description', index.description ?? ''],
    ['scene', scene.name],
    ['sceneName', scene.sceneName ?? ''],
    ['description', scene.description ?? ''],
    ['triggers', triggers.join(' ')],
  ];
  for (const term of terms) {
    for (const [field, raw] of fields) {
      if (String(raw ?? '').toLowerCase().includes(term)) {
        matched.push({ kind: 'keyword', field, value: term });
        score += 0.5;
      }
    }
  }
  if (!matched.length) return null;
  const matchedBy = [];
  if (matched.some((item) => item.kind === 'trigger')) matchedBy.push('trigger');
  if (matched.some((item) => item.kind === 'keyword')) matchedBy.push('keyword');
  return {
    pack: index.name,
    version: index.version,
    title: index.title ?? index.name,
    scene: scene.name,
    sceneName: scene.sceneName ?? '',
    description: scene.description ?? '',
    triggers,
    score: Number(score.toFixed(3)),
    matchedBy,
    matched,
  };
}

/**
 * 「当前命中场景」那一段 —— **只贴正文，不列清单**（0.63.2 起）。
 *
 * 清单只有一份，在 `agent\context.mjs` 的 `buildSkillCatalog`（名字 + 说明 + 触发词）。
 * 没有场景 / 没命中 ⇒ 返回空串（没有场景的机器，提示词与以前逐字不变）。
 * @param {Array} scenes readScenes() 的结果
 * @param {string} task 用户这句话
 * @param {object} [options]
 * @param {Date} [options.now]
 * @param {string} [options.reader] 取未贴上的场景正文的写法（独立版默认 `skill({name})`；DSH 传自己的工具）
 * @param {(scene: object) => string} [options.fullBody] 正文被截断时的全文指路（独立版默认给 scene.md 绝对路径）
 */
export function buildGuide(scenes, task, {
  now = new Date(),
  reader = 'skill({name})',
  fullBody = (scene) => `完整文件：${scene.file}`,
} = {}) {
  // 停用的场景既不算清单、也不算命中（0.49.1）—— 这是「停用」唯一的真效果，界面只是把开关摆出来。
  // 0.75.0：`disable-model-invocation: true` 的场景也不再按触发词自动贴 —— 那种场景只等用户 `/名字` 点名，
  // 不然「只给人用」这个开关等于没写。
  // 2026-11-26：**草稿也参与命中**；2026-12-16 起草稿也进模型清单（只有显式开关能关）；归档的一律不参与。
  const usable = (scenes ?? []).filter((scene) => scene.enabled !== false
    && scene.modelInvocable !== false
    && scene.status !== 'archived');
  if (!usable.length) return '';
  const matched = matchScenes(usable, task);
  if (!matched.length) return '';

  // 2026-11-25：命中几个就贴几个（最多 MAX_HIT_SCENES 个、总共 MAX_HIT_TOTAL 字符）。
  // 以前只贴第 1 个：一句话同时命中「录单」和「下推」时，模型看不见第二个，于是自己瞎拼步骤。
  // 现在把命中的都读进来，句首写清「按哪个做主」—— 多读一点正文，比让它漏掉一条强。
  const hitList = rankHits(matched, task);
  const scene = hitList[0];
  // 0.79.0：加密包里的场景在别的机器上解不开 —— 别静默贴一段空正文（模型会以为这条场景没内容），
  // 直接说清「本机未解锁」，并给一条唯一的处置：在装包的那台机器上用，或者重装这个包。
  if (scene.locked) {
    return [
      `## 当前命中场景：${scene.name}`,
      '',
      // 「本机未解锁」这四个字要留在句子里：模型（和台架）都靠它认出「不是没内容，是解不开」。
      `（这个场景本机未解锁：${describeLock(scene)}）`,
    ].join('\n');
  }
  const usableHits = [];
  let used = 0;
  for (const item of hitList.slice(0, MAX_HIT_SCENES)) {
    if (item.locked) continue;
    const room = MAX_HIT_TOTAL - used;
    if (room <= 400 && usableHits.length) break;
    // 草稿真被贴出去 = 「用到了」→ 当场沉淀（这就是「5 天内用到就沉淀」，不用等定时任务）。
    const wasDraft = item.status === 'draft';
    if (wasDraft) {
      markSceneUsed(item.dir, now);
      item.status = 'active';
    }
    const text = clipBody(item, Math.min(MAX_BODY, Math.max(400, room)), fullBody);
    usableHits.push({ scene: item, text, wasDraft });
    used += text.length;
  }
  if (!usableHits.length) return '';
  if (usableHits.length === 1) {
    const only = usableHits[0];
    const lines = [`## 当前命中场景：${only.scene.name}`, ''];
    if (only.wasDraft) lines.push('（这是**草稿**做法：第一次真实用到，已收下；照它做完不对就删掉重教。）', '');
    lines.push(only.text);
    if (matched.length > 1) {
      lines.push('');
      lines.push(`（这句话同时命中：${matched.filter((item) => item !== only.scene).map((item) => item.name).join(' / ')}`
        + ' —— 按命中顺序挑一条做主；其余只当参考，别把几条的步骤混着走。）');
    }
    return lines.join('\n');
  }
  const lines = [`## 当前命中场景（${usableHits.length} 个：${usableHits.map((item) => item.scene.name).join(' / ')}）`, ''];
  lines.push('（这句话同时命中几条 —— **按第一条做主**，其余是同一件事的旁支；步骤不要混着走。'
    + '哪条都不对就停手问人，别硬套。）');
  usableHits.forEach((item, index) => {
    lines.push('');
    lines.push(`### ${index + 1}. ${item.scene.name}${index === 0 ? '（主）' : ''}`);
    lines.push('');
    if (item.wasDraft) lines.push('（**草稿**做法：第一次真实用到，已收下。）', '');
    lines.push(item.text);
  });
  // 命中超过上限 / 被预算截掉的那几条：点名说一声，模型想用就自己 skill({name}) 取。
  const injected = new Set(usableHits.map((item) => item.scene));
  const left = hitList.filter((item) => !injected.has(item));
  if (left.length) {
    lines.push('');
    lines.push(`（还有 ${left.length} 条也命中、没贴上来：${left.map((item) => item.name).join(' / ')}`
      + ` —— 拿不准就看一眼 ${reader}，别拿现成那几条硬套。）`);
  }
  return lines.join('\n');
}

/** 命中场景的排序（2026-11-25）：命中触发词多的先贴，同分按原顺序（原顺序 = 场景 mtime）。 */
function rankHits(matched, task) {
  return [...matched].sort((a, b) => {
    // 草稿排在正式场景之后：同一句话两边都命中时，先按已经沉淀的那条做。
    const draft = (item) => (item.status === 'draft' ? 1 : 0);
    if (draft(a) !== draft(b)) return draft(a) - draft(b);
    return triggerHitScore(b?.triggers, task) - triggerHitScore(a?.triggers, task);
  });
}

/** 正文截断（2026-11-25）：单条别超过 limit，截了要留一句「完整文件在哪」。 */
function clipBody(scene, limit, fullBody = (item) => `完整文件：${item.file}`) {
  const body = String(scene.body ?? '');
  if (body.length <= limit) return body;
  return `${body.slice(0, limit)}\n\n（正文太长已截断；${fullBody(scene)}）`;
}

/**
 * `/名字` 手势（0.75.0）—— 用户点名要用哪条技能。
 *
 * 正则和 DSH 的手势**逐字一致**（小写 kebab、前面是行首或空白、后面也是空白或行尾），但**多挂一个 `i`**：
 * 见行这边大小写都认 —— `/PPT`、`/Ask-Matt` 照样点名（用户 2026-11-18 原话：「调用就直接改成 /PPT 就行了」）。
 * DSH 那边只认小写，这是**故意放宽的一档**，别为了对齐把 `/PPT` 再拒掉；匹配一律按小写比（`resolveInvoked`）。
 * `/名字，`（中文逗号紧跟）仍然不算 —— 标点不是技能名的一部分。
 */
export const SLASH_RE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/i;

/** 从这句话里取第一个被点名的技能名；没有就空串。 */
export function slashName(task) {
  const hit = SLASH_RE.exec(String(task ?? ''));
  return hit ? hit[2] : '';
}

/**
 * 把点名解析到真正的一条：场景（启用 + user-invocable）优先，其次技能（user-invocable）。
 * 找不到 / 被 `user-invocable: false` 藏起来 ⇒ null（这一轮就当没点名，按触发词走）。
 * @param {Array} scenes readScenes() 的结果
 * @param {Array} skills readAllSkills() 的结果
 * @param {string} name
 */
export function resolveInvoked(scenes, skills, name) {
  const wanted = String(name ?? '').toLowerCase();
  if (!wanted) return null;
  const scene = (scenes ?? []).find((row) => String(row?.name || row?.folder || '').toLowerCase() === wanted
    && row.enabled !== false && row.userInvocable !== false);
  if (scene) return { kind: 'scene', name: scene.name, description: scene.description || '', file: scene.file, body: scene.body };
  const skill = (skills ?? []).find((row) => String(row?.name ?? '').toLowerCase() === wanted && row.userInvocable !== false);
  if (skill) return { kind: 'skill', name: skill.name, description: skill.description || '', file: skill.file, body: skill.body };
  return null;
}

/** 用户点名那一份的正文段：`<SKILL_ROOT>` 换成真实目录，随包技能补工具对照，超长截断并说清。 */
function invokedSection(found) {
  const root = dirname(found.file);
  const body = String(found.body ?? '').replaceAll('<SKILL_ROOT>', root).trim();
  const clipped = body.length > SKILL_BODY_MAX_CHARS;
  return [
    `## 用户点名了技能：${found.name}`,
    `（用户这条消息里用 \`/${found.name}\` 点名的${found.kind === 'scene' ? '场景' : '技能'}：正文已经贴在下面，直接照它做 —— **不用再调 skill({name})**；`
      + `这一份也顶替了触发词匹配，别的场景不会再贴。${clipped ? `正文 ${body.length} 字，这里给前 ${SKILL_BODY_MAX_CHARS} 字；要看全就 file read 读 ${found.file}。` : ''}）`,
    found.description ? `说明：${found.description}` : '',
    '',
    body.slice(0, SKILL_BODY_MAX_CHARS),
    found.kind === 'skill' ? skillToolGuide(root) : '',
  ].filter(Boolean).join('\n');
}

/**
 * 教学模式（0.40.0）—— 人「教一遍」时追加的那一段。
 *
 * 为什么放在场景层而不是写进 `prompt.mjs`：只有**这一轮**是教学，写进固定正文等于每一轮都让它一步一停，
 * 干活会变慢一倍。所以它是**按轮注入**的，和场景正文走同一条路。
 *
 * 三条口径（都是为了「教完就能存成技能」）：
 *   ① 一步一停：人看得懂每一步，纠正才纠得准；
 *   ② 纠正照新的做，不猜后面；
 *   ③ 收尾把步骤列成清单 —— 那份清单就是「存成技能」时人要核对的东西。
 */
export const TEACH_GUIDE = [
  '## 这一轮是「教学模式」：本机主人正在手把手教你做一遍',
  '',
  '- **一步一停**：一次只做一步。做完一句话说清「刚点了哪个控件（用它的名字）、屏幕上出现了什么」，然后停下来等人说「对 / 下一步」或纠正。别一口气点一串。',
  '- 动手前先说打算点哪个控件（按名字），人点头再动。',
  '- 人纠正你（"不是那个按钮" / "先选仓库再选客户"）就**照新的做**，不辩解、也不顺势猜后面几步。',
  '- 这一步不成功就说清卡在哪（失败码 + 看到什么），别悄悄换一种做法重试。',
  '- 保存 / 提交 / 审核按人教到的那一步做，没教到的不要自己补；删东西、退出程序这类不可逆的动作先问人。',
  '- 收尾时把这一遍的步骤按顺序列成清单（一步一行，带控件名和填的值），最后说一句：'
    + '「这遍可以点右上角『存成技能』，下次你说触发词我就照这个来。」',
].join('\n');

/**
 * 当天日期（Asia/Shanghai）。**绝不交给模型凭记忆想** —— 2026-12-02 实测：独立版写 lessons 时
 * 把 12-02 写成 11-27，因为它只被要求「日期｜场景｜坑｜修法」，提示里根本没有今天几号。
 * 每轮现取，跨天不会旧；Intl 出错就当没有（绝不拖垮拼提示）。
 */
function todayLine() {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return `今天是 ${fmt.format(new Date())}（Asia/Shanghai）。凡是要写日期的地方（报告 / 文件名 / lessons / 场景正文 / 草稿）`
      + '一律抄这个值，不要凭记忆写。';
  } catch {
    return '';
  }
}

/**
 * 系统提示 = 固定正文 + 技能清单 + AGENTS.md + 命中场景正文 +（教学模式时）教学段。
 * 0.63.2 起顺序改成「有什么 → 这台的规矩 → 这一单怎么做」：清单只有一份（`buildSkillCatalog`），
 * 命中的正文贴在最后、紧挨这一轮。读盘失败就当没有，绝不让 agent 起不来。
 */
export function composeSystemPrompt(base, task, { dir, teach, config, knowledge = null } = {}) {
  // `config.date === false` 是给台架用的：教学段那一组断言「没开教学 ⇒ 提示逐字不变」，日期行每天都不一样，
  // 不关掉它这台架跨天必红（2026-12-02 实测：2.6.4 注入了日期行之后 teach 就一直红着）。
  const dateLine = config?.date === false ? '' : todayLine();
  const parts = [dateLine, base].filter(Boolean);
  // 每天最多扫一次场景生命周期（2026-11-26）：草稿超 5 天没用删掉、沉淀超 1 年没用归档。
  // 惰性做，不另起定时器；扫不了就跳过，绝不拖垮拼提示。
  try {
    const sceneRoot = dir || scenesDir();
    // 到限归档看哪些来源、期限多长都由设置决定（2026-11-26）：`config.archiveOrigins` / `draftTtlDays` / `archiveAfterDays`，
    // 没给就退回环境变量 / 默认（会话技能 + 会话沉淀、5 天 / 365 天）。
    if (existsSync(sceneRoot)) {
      maybeSweep(sceneRoot, new Date(), {
        archiveOrigins: config?.archiveOrigins,
        draftTtlDays: config?.draftTtlDays,
        archiveAfterDays: config?.archiveAfterDays,
      });
    }
  } catch {
    /* 扫不了就算了 */
  }
  const settings = config ?? {};
  let scenes = [];
  let skills = [];
  try {
    scenes = readScenes(dir);
  } catch {
    /* 没有场景目录 / 读不出来：只当没有场景，绝不让 agent 起不来 */
  }
  try {
    // 0.75.0：用户目录 + 随包目录一起读（同名用户那份赢）。台架用 settings.skillsDir 换来源。
    skills = readAllSkills({ bundled: settings.skillsDir || SKILLS_DIR });
  } catch {
    /* 读不出来当没有 */
  }
  // 票 11「仅远程模式」：本机知识包（带 kbPkg 的场景）不参与任何取用；手存场景与文件技能不删、不隐藏。
  if (knowledge?.remoteOnly) {
    scenes = scenes.filter((scene) => !String(scene?.kbPkg ?? '').trim());
  }
  // ① 技能清单（场景 + 技能，带触发词）。
  // **2026-12-08 消融（`00、DSH助手\reports\消融-结果-2026-12-08.md`）把详列清单从每步提示词里撤掉了**：
  //   4 300 字符的清单在 T1（修个小 bug）上零增益、在 T2（查手册口径 + 带出处）上总分反而低 1.1 ——
  //   模型看见「有 12 个知识包」就去翻 zip、翻本机安装目录，步数是另一组的 2–3 倍。
  //   现在只留「有几条、怎么取」；清单本身 `skill({action:"list"})` 按需取（一次调用，比常驻便宜 17 倍）。
  //   要临时回到老样子：`config.skillCatalog === 'inline'`（台架 / 老用户兼容）。
  try {
    if (settings.skills !== false) {
      const catalog = buildSkillCatalog({
        scenes,
        skillsDir: settings.skillsDir,
        remoteRows: knowledge?.remoteRows ?? [],
        task: String(task ?? ''),
        detailed: settings.skillDetailed,
      });
      if (catalog.count > 0) {
        if (String(settings.skillCatalog ?? '') === 'inline') {
          parts.push(catalog.text);
        } else {
          parts.push([
            `## 手上有什么技能（${catalog.count} 条）`,
            '（**清单不常驻**：不确定有没有对口的做法就先 `skill({action:"list"})` 看名字 + 一句话 + 触发词，'
              + '要正文再 `skill({name})`；用户 `/名字` 点名时正文已经贴在下面。没命中别硬套 —— 先看现场、先问，'
              + '从库里挑一条硬套比漏掉更糟。）',
          ].join('\n'));
        }
      }
    }
  } catch {
    /* 读不出来当没有 */
  }
  // ②·0 操作手册指针（2026-11-30）：口径、失败分流表、平台捷径都在包内 docs\驾驶手册.md，
  // 只在真出事时读 —— 提示词里只给路径，整份贴进来 ≈6 000 token/步。
  // `settings.manual === false` 可关掉（台架量「教学段增量」时按段隔离，跟 agents / skills 同一种开关）。
  try {
    if (settings.manual !== false) {
      const manual = join(installRoot(), 'docs', '驾驶手册.md');
      if (existsSync(manual)) {
        parts.push(`## 出事先查手册\n失败码分流 / 操作口径 / 平台捷径：\`${manual}\`（用 file read 按节读；先看 §5 失败分流表，别整份贴回上下文）。`);
      }
    }
  } catch {
    /* 找不到手册就当没有 */
  }
  // ② AGENTS.md（项目 / 用户级规矩）。按轮注入、有预算、坏文件当没有。
  if (settings.agents !== false) {
    try {
      const agents = readAgentsMd({ cwd: process.cwd(), budget: settings.agentsBudget, dataDir: dirname(dir || scenesDir()) });
      if (agents.text) parts.push(agents.text);
    } catch {
      /* 读不出来当没有 */
    }
  }
  // ②·5 跨会话记忆（2026-11-26）：引擎每轮自动带用户档案摘要 + 最近教训。
  // 与 DSH 那套「模板 + 先读约定」的区别就在这：不靠模型自觉去 read，由代码强制拼进来。
  if (settings.memory !== false) {
    try {
      const memory = memorySection({
        // 状态目录 = 场景目录的上一级（`<状态目录>\scenes`）；台架传临时 dir 就不碰真机记忆。
        base: dirname(dir || scenesDir()),
        maxUser: settings.memoryMaxUser,
        maxLessons: settings.memoryMaxLessons,
      });
      if (memory) parts.push(memory);
    } catch {
      /* 读不出来当没有 */
    }
  }
  // ③ 用户点名（`/名字`）优先：贴那一份正文，**跳过触发词匹配**（同一份正文不贴两遍）。
  let invoked = null;
  if (settings.skills !== false) {
    try {
      const name = slashName(task);
      if (name) invoked = resolveInvoked(scenes, skills, name);
    } catch {
      /* 点错了当没点名 */
    }
  }
  if (invoked) {
    parts.push(invokedSection(invoked));
  } else {
    // ④ 命中的场景正文（只贴正文，不重复清单）。
    try {
      const guide = buildGuide(scenes, task);
      if (guide) parts.push(guide);
    } catch {
      /* 同上 */
    }
  }
  // 票 11：远程自动命中 / 认证失败提示单独一段；未配置远程源时 knowledge.remoteText 为空，提示逐字不变。
  if (knowledge?.remoteText) parts.push(knowledge.remoteText);
  if (teach) parts.push(TEACH_GUIDE);
  return parts.length > 1 ? parts.join('\n\n') : base;
}

function oneLine(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 从例程里抽「录制时填过的值」：给人确认是否照旧用（不含密码步、不含模板占位符）。 */
export function recordedValues(routine) {
  const out = [];
  for (const step of routine?.steps ?? []) {
    const text = step?.args?.text;
    if (typeof text !== 'string') continue;
    const value = text.trim();
    if (!value || value.includes('{{') || step?.args?.secret) continue;
    if (out.includes(value)) continue;
    out.push(value.length > 60 ? `${value.slice(0, 60)}…` : value);
    if (out.length >= 8) break;
  }
  return out;
}

/** 写盘用的 scene.md：frontmatter + （去重标题的）技能正文 + 必问清单。 */
export function renderSceneMarkdown({ name, title, description, triggers, markdown, values = [], routineFile = ROUTINE_FILE }) {
  const body = String(markdown ?? '').replace(/^#\s+.*\r?\n+/, '').trim();
  const lines = [];
  lines.push('---');
  lines.push(`name: ${name}`);
  lines.push(`description: ${oneLine(description, 200)}`);
  lines.push(`triggers: ${triggers.join(', ')}`);
  lines.push(`createdAt: ${new Date().toISOString()}`);
  lines.push('---');
  lines.push('');
  lines.push(`# ${title || name}`);
  lines.push('');
  lines.push('## 必问（先问齐再动手；缺一项就停着问，别猜）');
  lines.push('');
  if (values.length) {
    lines.push('- 录制时用过的这些值，先确认是否照旧（换了就按新的来）：');
    for (const value of values) lines.push(`  - \`${value}\``);
    lines.push('- 这次要办的单据 / 日期 / 数量 / 金额，凡是会变的都要问一遍，别沿用上一次。');
  } else {
    lines.push('- 这份场景还没写清单：先把流程里会变的东西（单据类型 / 日期 / 客户或供应商 / 数量 / 金额）问齐再动手。');
    lines.push('- 问不齐就不动鼠标，把缺的项列出来问人。');
  }
  lines.push('');
  lines.push(body);
  lines.push('');
  lines.push('## 回放');
  lines.push('');
  lines.push(`- 同目录的 \`${routineFile}\` 就是录下来的步骤；回放：\`seeact routine run "<这个目录>"\`（参数用 \`--set\` 或 \`--params\` 补）。`);
  lines.push('- 参数（`params`）在回放前补齐；缺必填时一行都不会动。');
  lines.push('');
  return lines.join('\n');
}

/**
 * 存一个场景包。routine 可以没有（只有规矩、没有可回放步骤的场景也成立）。
 * @param {{routine?:object, markdown?:string, name?:string, title?:string, description:string,
 *          triggers:string[], dir?:string, folderName?:string}} opts
 * @returns {{dir:string, sceneFile:string, routineFile:string, name:string, title:string, steps:number}}
 */
export function saveScene({ routine, markdown, name, title, description, triggers = [], dir, folderName, status = 'active', origin = 'manual', now = new Date() }) {
  let sceneName = String(name || routine?.name || '').trim();
  if (!sceneNameOk(sceneName)) throw new Error('场景名只能用小写字母/数字/点/下划线，且以字母开头（例：kingdee-order-entry）');
  const cleanTriggers = [...new Set((triggers ?? []).map((item) => String(item).trim()).filter(Boolean))];
  // 2026-11-24：默认名是「scene-日期-时分」，同一分钟里连存两次会落进同一个目录 —— 后一次静默盖掉前一次。
  // 只给**自动生成**的那种名字让位（`-2` / `-3`…）；人自己填的 ID 撞了照旧覆盖（那是「我要更新这一条」）。
  if (!folderName && /^scene-\d{8}-\d{4}$/.test(sceneName)) {
    const base = dir || scenesDir();
    if (existsSync(join(base, sceneName))) {
      for (let n = 2; n < 100; n += 1) {
        if (!existsSync(join(base, `${sceneName}-${n}`))) { sceneName = `${sceneName}-${n}`; break; }
      }
    }
  }
  let folder = String(folderName || sceneName);
  let target = join(dir || scenesDir(), folder);
  // 草稿落盘前先看归档里有没有「一样」的：同名，或触发词有交集（用户口径：一样就直接激活）。
  // 有就直接用归档那份的目录名、把状态拉回 active —— 不再新建一份重复的，也不让它从头观察 5 天。
  let finalStatus = status === 'draft' ? 'draft' : 'active';
  let revived = false;
  if (finalStatus === 'draft') {
    try {
      const archived = readScenes(dir || scenesDir()).find((item) => item.status === 'archived'
        && (item.name === sceneName
          || (item.triggers ?? []).some((trigger) => cleanTriggers.includes(trigger))));
      if (archived) {
        finalStatus = 'active';
        revived = true;
        folder = archived.folder;
        sceneName = archived.name;
        target = join(dir || scenesDir(), folder);
      }
    } catch {
      /* 读不了归档就当没有 */
    }
  }
  mkdirSync(target, { recursive: true });

  const text = renderSceneMarkdown({
    name: sceneName,
    title: String(title || routine?.title || sceneName),
    description: String(description || '').trim(),
    triggers: cleanTriggers,
    markdown: markdown || '',
    values: routine ? recordedValues(routine) : [],
  });
  const sceneFile = join(target, SCENE_FILE);
  writeFileSync(sceneFile, text, 'utf8');

  let routineFile = '';
  if (routine) {
    routineFile = join(target, ROUTINE_FILE);
    writeFileSync(routineFile, `${JSON.stringify(routine, null, 2)}\n`, 'utf8');
  }
  // 生命周期旁挂（2026-11-26）：草稿记 createdAt（5 天 TTL 的起点）；归档复活记回 active。
  if (finalStatus === 'draft') {
    writeFileSync(join(target, STATE_FILE), `${JSON.stringify({
      enabled: true,
      status: 'draft',
      origin,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }, null, 2)}\n`, 'utf8');
  } else if (revived) {
    const prevState = readSceneState(target);
    const nextState = { ...prevState, status: 'active', origin, updatedAt: now.toISOString() };
    delete nextState.archivedAt;
    writeFileSync(join(target, STATE_FILE), `${JSON.stringify(nextState, null, 2)}\n`, 'utf8');
  } else {
    // 新建的正式场景也记一份：没有 createdAt 就没法判「沉淀超 1 年没用」。
    writeFileSync(join(target, STATE_FILE), `${JSON.stringify({
      enabled: true,
      status: 'active',
      origin,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }, null, 2)}\n`, 'utf8');
  }
  return { dir: target, sceneFile, routineFile, name: sceneName, title: String(title || sceneName), steps: routine?.steps?.length ?? 0, status: finalStatus, revived };
}

/** 删一个场景目录（只许删 scenes 下面的一层；名字不合法就拒绝）。 */
export function removeScene(name, dir = scenesDir()) {
  if (!sceneNameOk(name)) throw new Error('场景名不合法');
  const target = join(dir, name);
  if (!existsSync(target)) return false;
  rmSync(target, { recursive: true, force: true });
  return true;
}

/** 默认场景名：`scene-20261116-1530`（人可以在保存对话框里改）。 */
export function defaultSceneName(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `scene-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}
