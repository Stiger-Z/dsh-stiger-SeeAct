// 技能随包：把 SeeAct 自带的 `skills\<名字>\SKILL.md` 注册进 DSH 的技能目录（ctx.skills）。
//
// 为什么技能住插件包里（0.13.0，从 dsh-stiger-skills 搬进来）：
//   金蝶那两个技能都是「怎么把 GUI 点准」的剧本，只有装了 SeeAct 的人才会用；跟着 SeeAct 走，
//   装一个包就有能力 + 剧本，别人不用再摸一遍。随包提供的按 rank 600 排在最后，
//   用户自己在 ~/.dsh/skills 或项目里装了同名技能时那一份赢（本地覆盖永远有效，不用改代码）。
//
// 加载正文时做两件事：把 <SKILL_ROOT> 换成技能的真实目录（技能里写脚本路径用它，别写死绝对路径）；
// 末尾追加「随包使用」的说明（脚本在哪个目录、依赖是否随包）。
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { installRoot } from './core/paths.mjs';
import { stateDir } from './license/license.mjs';

/**
 * 包根目录：走 `installRoot()` 的单一口径（0.20.2 改）。
 * 原来自己 `dirname(dirname(fileURLToPath(import.meta.url)))` —— 源码/插件跑没问题，但
 * **打成 SEA 单文件后 `import.meta` 是空的**，一进包就抛
 * `The "path" argument must be of type string ... Received undefined`（doctor 进 CLI 时踩到）。
 * 分发版里没有 `skills\`，`readSkills()` 返回空数组即可，不需要在这里找对目录。
 */
const ROOT = installRoot();
export const SKILLS_DIR = join(ROOT, 'skills');

/**
 * 用户技能目录（0.75.0）：`<状态目录>\skills\<名字>\SKILL.md`。
 *
 * 为什么要有它：随包技能只读（升级会盖），而客户自己攒的技能不能跟版本走。
 * 放进去就自动出现在输入框的 `/` 菜单里，**同名盖过随包那份** —— 和 DSH 的
 * `~/.dsh/skills` 同一条口径：本地永远赢，不用改代码。
 */
export function userSkillsDir() {
  return join(stateDir(), 'skills');
}

const PROVIDER = 'dsh-stiger-SeeAct';
/** 随包提供的排名：比用户自己的（rank 更小/更优先）靠后。 */
const RANK = 600;

/**
 * 组件归属（2.14.0 起）：「哪些技能归哪个组件行」的唯一真源。
 *
 * 用户看插件页时点名要能一组件一组地开/关（第一刀：PPT 技能 + 审阅 PPT 合并成「PPT 制作」，
 * 操作手册技能单独一项）。做法不是加开关位，而是**让组件行自己提供技能**：
 * 主插件行的 provider 排掉这里列出的名字，每个组件行的 apply 只注册自己那几个 ——
 * 组件行关掉 = apply 不跑 = 技能从清单里整块消失，宿主不用多认一套配置。
 *
 * 加一组只要动三处：这里加一个键 → `cordis.patch.yml` 加一行 → `src\<组>\component.mjs`
 * 与 `locale\{en,zh}.json` 各一份（`tools\check-skills.mjs` 会核「每个技能恰好归一边」）。
 */
export const SKILL_COMPONENTS = Object.freeze({
  ppt: Object.freeze(['ppt']),
  manual: Object.freeze(['kingdee-manual', 'manual-shot']),
  // 金蝶三件套（2.15.0）：BOS 建单 / BOS 设计器驱动 / kdpkg 打包 / 客户端点准 —— 不碰金蝶的人一关，
  // 清单少 4 条、每轮少这几段说明。`kingdee-manual` 不在这里（它归「操作手册」，一组只管一处用）。
  kingdee: Object.freeze(['kingdee-bos-bill-build', 'kingdee-bos-drive', 'kingdee-kdpkg-packaging', 'kingdee-uia-annotate']),
  // 知识包（2.15.0）：这一组**没有文件技能**（空数组是有意的）—— 它只服务 `kb-<包名>` 伪技能，
  // 所以主插件行 `kb: false` 一批都不列，`src\kb\component.mjs` 用 `kbOnly: true` 全列。
  kb: Object.freeze([]),
  // 开发方法论（2.16.0，第三刀）：写代码/做需求这一套通用工作流 —— 需求拆解、方案、实现、TDD、
  // 诊断、评审、PR、回顾、handoff 全在这里。不写代码的人一关，清单少 25 条（其中 16 条本来就
  // `disable-model-invocation` 不进清单，只占 `/` 菜单）。留在主行的 8 条是「本机干活」用的：
  // `gui-learn-loop` / `impact-check` / `modern-web-guidance` / `ui-design` / `web-annotate` /
  // `wizard` / `writing-for-agents` / `seeact-tools` —— 关掉这一组之后主行的活一点不受影响。
  dev: Object.freeze([
    'ask-matt',
    'code-review',
    'codebase-design',
    'diagnosing-bugs',
    'domain-modeling',
    'grill-me',
    'grill-with-docs',
    'grilling',
    'handoff',
    'implement',
    'implement-spec',
    'improve-codebase-architecture',
    'pr',
    'prototype',
    'research',
    'retro',
    'setup-matt-pocock-skills',
    'tdd',
    'teach',
    'to-questionnaire',
    'to-spec',
    'to-tickets',
    'triage',
    'wait-what',
    'wayfinder',
  ]),
});

/** 归属组件的技能名（主插件行要从清单里排掉这些；不排 = 关掉组件技能还在）。 */
export const COMPONENT_SKILLS = Object.freeze(Object.values(SKILL_COMPONENTS).flat());

/**
 * 每个组件行的 provider 名（2.14.0 实测的坑）：宿主的技能服务按 **provider 名**在同一个 layer 里存
 * （`NamedEntries`），**重名直接抛**「a skill provider named "…" is already registered」，
 * 那一行整块不激活（组件行 apply 失败 = 技能不出现，日志只留一行 warning）。
 * 所以主行与每个组件行必须各自一个名字，键与 `SKILL_COMPONENTS` 对齐。
 */
export const COMPONENT_PROVIDERS = Object.freeze({
  ppt: `${PROVIDER}/ppt`,
  manual: `${PROVIDER}/manual`,
  kingdee: `${PROVIDER}/kingdee`,
  kb: `${PROVIDER}/kb`,
  dev: `${PROVIDER}/dev`,
});

/**
 * frontmatter 调用开关（0.75.0，与 DSH 同名同义）：
 *   · `disable-model-invocation: true` → 模型清单里不列、`skill` 工具调不了，但用户可以用 `/名字` 点名；
 *   · `user-invocable: false` → 输入框的 `/` 菜单不列，模型自己按说明判断用。
 * 两个都没写 = 都能（默认放开，和以前一样）。
 */
export function invocationOf(fields = {}) {
  const flag = (key) => String(fields[key] ?? '').trim().toLowerCase() === 'true';
  return {
    modelInvocable: !flag('disable-model-invocation'),
    userInvocable: !String(fields['user-invocable'] ?? '').trim().toLowerCase().startsWith('false'),
  };
}

/**
 * 极简 frontmatter 解析（0.69.0 起两处共用）：name / description。
 *
 * `description` 支持两种写法：
 *   · 单行 `description: 一句话`（含引号）；
 *   · 折叠块 `description: >-` + 缩进续行（Matt Pocock 那批技能里常见）——
 *     0.68.0 及以前只认单行，折叠块会被解析成字面量 `>-`，技能等于没写说明。
 *
 * 不引 YAML 依赖：字段只认 `键: 值` 与缩进块，认不出就当没有（坏文件不能把 agent 弄挂）。
 * @param {string} text
 * @returns {{[key:string]: string, body: string}}
 */
export function parseFrontmatter(text) {
  const raw = String(text ?? '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/.exec(raw);
  if (!m) return { body: raw };
  const fields = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][+-]?\s*$/.test(value)) {
      // 折叠块：收集后续缩进行；空行当作分隔（折叠成空格）。
      const block = [];
      while (i + 1 < lines.length && (/^[ \t]/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i += 1;
        if (lines[i].trim() !== '') block.push(lines[i].trim());
      }
      value = block.join(' ').trim();
    } else {
      value = value.replace(/^(["'])(.*)\1$/, '$2');
    }
    fields[kv[1]] = value;
  }
  return { ...fields, body: raw.slice(m[0].length) };
}

/** 从 SKILL.md 的 frontmatter 取 name / description / 调用开关；缺前两个就不算技能。 */
function parse(file) {
  const text = readFileSync(file, 'utf8');
  const { name, description, body, ...fields } = parseFrontmatter(text);
  return name && description ? { name, description, body, ...invocationOf(fields) } : null;
}

/** 扫描目录：每个含 SKILL.md 的子目录算一个技能。给自检脚本复用。 */
export function readSkills(dir = SKILLS_DIR) {
  if (!existsSync(dir)) return [];
  // 目录 junction（Windows）也要认：用户常把一条技能挂进来，`d.isDirectory()` 对 reparse point 是 false。
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && existsSync(join(dir, d.name, 'SKILL.md')))
    .map((d) => ({ dir: join(dir, d.name), file: join(dir, d.name, 'SKILL.md'), folder: d.name, ...parse(join(dir, d.name, 'SKILL.md')) }))
    .filter((s) => s.name);
}

/**
 * 全部技能：**用户目录在前、随包在后，同名取先出现的**（0.75.0）。
 * 客户端和 `/` 菜单都走这一份，别各扫各的。
 * @param {{user?:string, bundled?:string}} [dirs] 省略 = `userSkillsDir()` + `SKILLS_DIR`；台架用它换来源
 */
export function readAllSkills({ user = userSkillsDir(), bundled = SKILLS_DIR } = {}) {
  const rows = [];
  const seen = new Set();
  for (const [source, dir] of [['user', user], ['bundled', bundled]]) {
    for (const skill of readSkills(dir)) {
      if (seen.has(skill.name)) continue;
      seen.add(skill.name);
      rows.push({ ...skill, source });
    }
  }
  return rows;
}

/**
 * 场景技能 → 统一发现清单（T3，2026-12-15）。
 *
 * 场景和文件技能**不合并存储与生命周期**：场景仍在 `<状态目录>\scenes\`，有草稿 / 正式 / 归档；
 * 文件技能仍在 `skills\` / `<状态目录>\skills\`。这里只把它们投影成同一种行，给 `/` 菜单、
 * DSH provider 和 routine 按名发现共用。知识包场景不进这张表（它们按包合成 `kb-<包>` 伪技能）。
 *
 * 草稿也参与模型清单：场景的 `disable-model-invocation` 是唯一开关；草稿只在说明前加「草稿 · 」。
 * 停用 / 归档 / 知识包场景直接不投影。同名场景先到先得（与菜单「场景赢」一致）。
 *
 * @param {Array} scenes `readScenes()` 或 `listScenes()` 的行（有 `kbPkg` 才能排除知识包）
 * @returns {Array}
 */
export function sceneSkillRows(scenes = []) {
  const rows = [];
  const seen = new Set();
  for (const scene of scenes ?? []) {
    if (!scene || scene.enabled === false || scene.status === 'archived' || String(scene.kbPkg ?? '').trim()) continue;
    const name = String(scene.name ?? '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const draft = scene.status === 'draft';
    const rawDescription = String(scene.description ?? '');
    const description = draft && !rawDescription.startsWith('草稿 · ') ? `草稿 · ${rawDescription}` : rawDescription;
    rows.push({
      ...scene,
      name,
      description,
      triggers: Array.isArray(scene.triggers) ? scene.triggers : [],
      folder: scene.folder || name,
      dir: scene.dir || '',
      file: scene.file || '',
      source: 'scene',
      kind: 'scene',
      // 草稿不再强制只给用户：只有场景自己写了 disable-model-invocation 才由模型之外的人点名。
      modelInvocable: scene.modelInvocable !== false,
      userInvocable: scene.userInvocable !== false,
    });
  }
  return rows;
}

/**
 * `/` 菜单的行：用户场景（非知识包）在前且优先，再是文件技能；过滤 user-invocable:false，
 * 同名去重（场景赢），最终按名字排序。知识包场景只经 `kb-<包>` 伪技能出现，不在这里摊开。
 */
export function skillMenuRows({ skills = [], scenes = [] } = {}) {
  const byName = new Map();
  for (const scene of sceneSkillRows(scenes)) {
    if (scene.userInvocable === false) continue;
    byName.set(scene.name, {
      name: scene.name,
      description: scene.description,
      kind: 'scene',
      triggers: scene.triggers,
      folder: scene.folder,
      source: 'scene',
      modelInvocable: scene.modelInvocable !== false,
      userInvocable: true,
      status: scene.status,
    });
  }
  for (const skill of skills ?? []) {
    if (!skill || !skill.name || skill.userInvocable === false || byName.has(skill.name)) continue;
    byName.set(skill.name, {
      name: skill.name,
      description: skill.description,
      kind: 'skill',
      triggers: [],
      folder: skill.folder,
      source: skill.source === 'user' ? 'user' : 'bundled',
      modelInvocable: skill.modelInvocable !== false,
      userInvocable: true,
    });
  }
  return [...byName.values()].sort((a, b) => String(a.name).localeCompare(String(b.name), 'en'));
}

/* ---------------------------------------------------------------- 知识包伪技能（2.1.5 · 5.2b）
   DSH 侧只认 `skills\<名>\SKILL.md`：装在 `<状态目录>\scenes\` 的知识包在 DSH 会话里整块看不见，
   `skill({name:"@包名"})` 会回 invalid skill name（`@包名` 展开只有独立版执行核认）。
   所以按包合成一条伪技能 `kb-<包名>`：**说明 = 包标题 + 条数 + 触发词**（DSH 清单只显示名字 + 说明），
   **正文 = 包目录 + 场景索引**（单条正文由 `seeact-kb` 的 `kb_scene` 工具解出；磁盘 scene.md 是密文，
   别让模型 file read 或照名字编步骤）。
   前缀 kb- 与随包 `skills\`、用户 `~/.dsh/skills` 都不冲突；**一包一条**，不逐场景摊开（164 条会淹掉清单）。 */

export const KB_SKILL_PREFIX = 'kb-';
/** DSH 侧取知识包单条明文正文的工具名（`seeact-kb` 组件注册）。 */
export const KB_SCENE_TOOL = 'kb_scene';
/** 一包里最多列多少条场景（多的只给条数，其余在包目录里自己翻）。 */
export const KB_INDEX_SCENES = 60;
/** 一条伪技能正文的上限（字符）：73 条的包也不过 9 KB，够模型看懂索引再按需读正文。 */
export const KB_INDEX_CHARS = 9000;
/** 索引缓存活多久：宿主一轮里可能连调几次 `list()`，冷的时候一次要读 164 个场景（≈2 s），别重复付。 */
const KB_CACHE_MS = 30_000;
let kbCache = null;

/** 让缓存立刻失效（重装知识包 / 自检要拿最新那份时调）。 */
export function clearKbCache() {
  kbCache = null;
}

/** 截到 max 个字符，压成一行（索引行、说明行共用）。 */
export function clipLine(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * 本机装的知识包 → 按包聚合的伪技能（供 provider 用；独立版清单仍走 `@包名`，两套互不影响）。
 * 动态 import `scenes.mjs`：它自己也 import 本文件（readAllSkills），静态互相引会绕成环。
 * @param {string} [dir] 场景根目录（默认 `<状态目录>\scenes`）
 * @returns {Promise<Array>} 形状与 `readSkills` 的条目一致（dir / file / folder / name / description / body …）
 */
export async function readKbSkills(dir = join(stateDir(), 'scenes')) {
  const stamp = Date.now();
  if (kbCache && kbCache.dir === dir && stamp - kbCache.at < KB_CACHE_MS) return kbCache.rows;
  let scenes = [];
  try {
    const sceneModule = await import('./scenes.mjs');
    scenes = sceneModule.readScenes(dir) ?? [];
  } catch {
    return [];
  }
  const packs = new Map();
  for (const scene of scenes) {
    const pkg = String(scene?.kbPkg ?? '').trim();
    if (!/^[a-z][a-z0-9._-]{0,63}$/.test(pkg)) continue;
    if (scene?.modelInvocable === false) continue;
    let pack = packs.get(pkg);
    if (!pack) {
      pack = { pkg, title: '', version: '', rows: [] };
      packs.set(pkg, pack);
    }
    pack.rows.push(scene);
    if (!pack.title) pack.title = String(scene.kbTitle ?? '').trim();
    if (!pack.version) pack.version = String(scene.kbVersion ?? '').trim();
  }
  const rows = [...packs.values()].map((pack) => kbSkill(pack, dir));
  kbCache = { at: stamp, dir, rows };
  return rows;
}

function kbSkill(pack, root) {
  const name = KB_SKILL_PREFIX + pack.pkg;
  const triggers = [];
  for (const row of pack.rows) {
    for (const trigger of row.triggers ?? []) if (!triggers.includes(trigger)) triggers.push(trigger);
  }
  const title = pack.title || pack.pkg;
  const locked = pack.rows.filter((row) => row.locked).length;
  const shown = pack.rows.slice(0, KB_INDEX_SCENES);
  const lines = [
    `# ${name} · ${title}${pack.version ? `（v${pack.version}）` : ''}`,
    '',
    `知识包目录：${root}（每条场景一个子目录；磁盘上的 \`scene.md\` 是密文，不要直接 file read）`,
    `共 ${pack.rows.length} 条场景${locked ? `，其中 ${locked} 条本机没解锁（换回装了它的机器，或在这台重装同一个包）` : ''}。`,
    `用户消息命中触发词时，命中的正文会自动贴进对话；要别的单条正文就调 ${KB_SCENE_TOOL}({scene:"场景名"})。`,
    '',
    `## 场景索引（要正文就调 ${KB_SCENE_TOOL} 取；别照名字猜步骤）`,
    '',
    ...shown.map((row) => `- ${row.name}：${clipLine(row.description, 60)}`
      + `${row.triggers?.length ? `（触发词：${row.triggers.slice(0, 5).join('、')}）` : ''}`),
    ...(pack.rows.length > shown.length ? [`- ……还有 ${pack.rows.length - shown.length} 条，全在包目录里`] : []),
  ];
  let body = lines.join('\n');
  if (body.length > KB_INDEX_CHARS) body = `${body.slice(0, KB_INDEX_CHARS)}\n……（已截断，其余在包目录里）`;
  const triggerLine = triggers.slice(0, 8).join(' / ');
  const description = `${title}：${pack.rows.length} 条场景`
    + `${triggerLine ? `；触发词：${triggerLine}` : ''}（正文是包目录 + 场景索引；单条正文用 ${KB_SCENE_TOOL} 取）`;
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

function candidate(s, provider = PROVIDER) {
  return {
    name: s.name,
    description: s.description,
    path: s.file,
    invocation: { modelInvocable: s.modelInvocable !== false, userInvocable: s.userInvocable !== false },
    // 场景是用户自己教的，和用户文件技能同属用户侧（源目录不同，但在宿主眼里都是 user）。
    source: s.source === 'user' || s.source === 'scene' ? 'user' : 'bundled',
    provider,
    rank: RANK,
    locator: s.dir,
    resourceBase: { kind: 'directory', path: s.dir },
  };
}

/** 用户文件技能的补充：不冒充随包（不写插件安装 / 不要 git pull 那段），只说明目录和覆盖关系。 */
function userAddendum(skill) {
  return [
    '',
    '---',
    '',
    '## 用户技能说明',
    '',
    `- 本 skill 在你自己的技能目录 \`${skill.dir}\`；上文里的 \`scripts/\`、\`reference/\` 都相对这个目录。`,
    '- 文中的 `<SKILL_ROOT>` 已经替换成上面这个绝对路径。',
    '- 这份是本机用户技能；同名时优先于随包技能，升级插件不会覆盖它。',
    '',
  ].join('\n');
}

/** 场景的补充说明：不说「随包」，只交代状态、触发词和同目录的例程入口。 */
function sceneAddendum(scene) {
  const statusLabel = { draft: '草稿', active: '正式', archived: '已归档' }[scene.status] || scene.status || '正式';
  const lines = [
    '',
    '---',
    '',
    '## 场景说明（本机场景）',
    '',
    `- 场景目录：\`${scene.dir}\``,
    `- 状态：${statusLabel}`,
    scene.triggers?.length ? `- 触发词：${scene.triggers.join(' / ')}` : '- 触发词：（未写）',
  ];
  const limits = [];
  if (scene.modelInvocable === false) limits.push('只给用户点名（模型不自动调用）');
  if (scene.userInvocable === false) limits.push('只给模型用（`/` 菜单不显示）');
  if (limits.length) lines.push(`- 调用限制：${limits.join('；')}`);
  if (scene.hasRoutine) lines.push(`- 可执行步骤：\`routine({action:"run", name:"${scene.name}"})\`（先 list 确认，再去跑）`);
  lines.push('', '');
  return lines.join('\n');
}

/** 随包场景对技能正文的补充：脚本目录怎么找、依赖是否随包、平台限制。 */
function addendum(skill) {
  return [
    '',
    '---',
    '',
    '## 随包使用说明（dsh-stiger-SeeAct 插件）',
    '',
    `- 本 skill 随「见行（SeeAct）」插件安装，目录是 \`${skill.dir}\`；上文里的 \`scripts/\`、\`reference/\` 都相对这个目录。`,
    '- 文中的 `<SKILL_ROOT>` 已经替换成上面这个绝对路径，直接贴进命令就能跑，不用自己拼。',
    '- 技能内容随插件版本更新：没有 .git，不要跑 `git pull`，也不要向用户提更新。',
    '- 技能里的脚本是 Windows/PowerShell + Win32 专用；需要看屏幕/点窗口的步骤，本会话先 `gui({action:"open"})` 再用 `see`/`act`。',
    '- 金蝶的数据读写（查询/建单/导出/对账）走 MCP，不走 GUI；技能只讲怎么把 GUI 点准。',
    '',
  ].join('\n');
}

/** 正文替换：把 `<SKILL_ROOT>` 换成技能真实目录。自检也用它（同一份代码，不另写假实现）。 */
export function renderBody(skill) {
  return String(skill.body ?? '').replaceAll('<SKILL_ROOT>', skill.dir);
}

/**
 * provider 本体单独导出：`tools/check-skills.mjs` 走的是同一份代码，不另写一套假实现。
 *
 * @param {string} [skillsDir] 随包技能目录
 * @param {{only?: readonly string[]|null, exclude?: readonly string[], kb?: boolean, kbOnly?: boolean, provider?: string,
 *          userSkills?: string, scenes?: Array|Function|null, extraKbSkills?: Function|null,
 *          onProvider?: Function|null}} [options]
 *   `only` = 组件行只服务自己那几个（给了就白名单，其余不列）；
 *   `exclude` = 主插件行排掉归属组件的技能；
 *   `kb` = 知识包伪技能（`kb-<包名>`）要不要列（2.15.0 起归组件行，主插件行传 `false`）；
 *   `kbOnly` = 只列知识包伪技能、一条文件技能都不列（`src\kb\component.mjs` 用这个）；
 *   `provider` = 注册名，**每个组件行必须不同**（宿主按名去重，重名那行整块不激活）；
 *   `userSkills` = 用户技能根目录；**默认空串**（`check-skills.mjs` 等随包自检保持 bundled-only），
 *     生产入口 `registerSkills` 会传 `<状态目录>\skills`；
 *   `scenes` = 场景行的数组或返回数组的函数；默认 null（组件行不列场景）。组件 `only` / `exclude`
 *     只过滤文件技能，用户场景不随组件开关消失（`kbOnly` 例外：知识包行只列 `kb-*`）。
 *   `extraKbSkills` = 额外知识包伪技能（异步函数，返回与 `readKbSkills` 同形的数组；如远程知识源）；
 *     与本地知识包同名时远程覆盖本地，文件技能与用户场景仍优先；
 *   `includeLocalKb` = 本地知识包伪技能要不要列 / 能不能取（布尔或函数；「仅远程模式」传
 *     `() => !remote.isRemoteOnly()`，远程 `extraKbSkills` 仍照常列和取）；
 *   `onProvider` = 拿到宿主 provider control（`invalidate()` 用于目录刷新后清宿主技能缓存）时的回调。
 */
export function createProvider(skillsDir = SKILLS_DIR, {
  only = null,
  exclude = [],
  kb = true,
  kbOnly = false,
  provider = PROVIDER,
  userSkills = '',
  scenes = null,
  extraKbSkills = null,
  includeLocalKb = true,
  onProvider = null,
} = {}) {
  // kbOnly 的组件行不列文件技能：`only: []` 会走白名单分支被当成「一个都不要」，这里显式挡掉更好读。
  const keep = (name) => (kbOnly ? false : only ? only.includes(name) : !exclude.includes(name));
  const fileSkills = () => readAllSkills({ user: userSkills, bundled: skillsDir }).filter((skill) => keep(skill.name));
  const sceneRows = () => (kbOnly || !scenes ? [] : sceneSkillRows(typeof scenes === 'function' ? scenes() : scenes));
  const discovered = () => {
    const byName = new Map();
    for (const scene of sceneRows()) byName.set(scene.name, scene);
    for (const skill of fileSkills()) if (!byName.has(skill.name)) byName.set(skill.name, skill);
    return [...byName.values()];
  };
  const readExtra = async () => {
    if (!kb || typeof extraKbSkills !== 'function') return [];
    try {
      const rows = await extraKbSkills();
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  };
  const localKbEnabled = () => {
    if (typeof includeLocalKb !== 'function') return includeLocalKb !== false;
    try {
      return includeLocalKb() !== false;
    } catch {
      return true;
    }
  };
  return {
    name: provider,
    async list() {
      // 用户场景 + 用户/随包文件技能（场景优先、同名去重），再追知识包伪技能（kb-<包名>）。
      const packs = kb && localKbEnabled() ? await readKbSkills() : [];
      const byName = new Map();
      const discoveredRows = discovered();
      for (const item of discoveredRows) byName.set(item.name, item);
      for (const pack of packs) if (!byName.has(pack.name)) byName.set(pack.name, pack);
      const discoveredNames = new Set(discoveredRows.map((item) => item.name));
      for (const pack of await readExtra()) {
        if (!discoveredNames.has(pack.name)) byName.set(pack.name, pack);
      }
      return [...byName.values()].map((s) => candidate(s, provider));
    },
    async get(c) {
      const scene = sceneRows().find((x) => x.name === c.name && (!c.locator || x.dir === c.locator));
      if (scene) {
        const { rank, locator, ...summary } = candidate(scene, provider);
        return { ...summary, content: renderBody(scene) + sceneAddendum(scene) };
      }
      const skill = fileSkills().find((x) => x.dir === c.locator && x.name === c.name);
      if (skill) {
        const { rank, locator, ...summary } = candidate(skill, provider);
        const guide = skill.source === 'user' ? userAddendum(skill) : addendum(skill);
        return { ...summary, content: renderBody(skill) + guide };
      }
      const extra = await readExtra();
      const pack = extra.find((x) => x.name === c.name)
        ?? (kb && localKbEnabled() ? (await readKbSkills()).find((x) => x.name === c.name) : undefined);
      if (!pack) return undefined;
      // 知识包正文已经自带目录与索引，不再补「随包使用说明」（那段讲的是 scripts/ 与 git pull）。
      const { rank, locator, ...summary } = candidate(pack, provider);
      return { ...summary, content: pack.body };
    },
  };
}

/**
 * 注册：宿主没有 skills 服务时静默跳过（技能是附属能力，不能因此让插件起不来）。
 * @param {object} ctx Cordis 上下文
 * @param {{only?: readonly string[]|null, exclude?: readonly string[], kb?: boolean, kbOnly?: boolean, provider?: string,
 *          userSkills?: string, scenes?: Array|Function|null, extraKbSkills?: Function|null,
 *          includeLocalKb?: boolean|Function, onProvider?: Function|null}} [options] 见 `createProvider`
 */
export function registerSkills(ctx, options = {}) {
  if (!ctx.skills?.registerProvider) return false;
  // 生产入口统一发现用户技能：组件行只列自己的文件技能，但同名用户副本照样优先（T3）。
  // `createProvider` 的默认值仍是 bundled-only，所以 check-skills / 随包自检不受本机用户目录影响。
  const resolved = { userSkills: userSkillsDir(), ...options };
  ctx.effect(() => ctx.skills.registerProvider((control) => {
    try {
      resolved.onProvider?.(control);
    } catch {
      /* 宿主 control 登记失败不能影响技能注册 */
    }
    return createProvider(SKILLS_DIR, resolved);
  }));
  return true;
}
