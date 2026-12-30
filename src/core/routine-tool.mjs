/**
 * routine-tool.mjs —— `routine` 这一个模型入口工具（移植设计 §2.6 / D6）。
 *
 * 为什么合成一个工具而不是加四个：工具面是每轮请求的稳定前缀，见行现在三个工具已经 2 541 token/步；
 * 「跑例程 / 看有哪些例程 / 补一句说明」是同一件事的三个面，合成 `routine(action, …)` 才划算。
 *
 * 口径（与 CLI `seeact routine run` 逐条对齐，别在这里另立一套）：
 *   · 跑之前先 `validateRoutine`；不合格就报错，**别拿半截例程去点屏幕**；
 *   · 新版失败且**还没向外发过**才退旧版（`routine-versions.runWithFallback`），回执必须说清「用的是 v<k>」；
 *   · 无人值守（定时任务 / 显式 unattended）跑到 `outward` 步就停，交给人；
 *   · 取数步抓到的行随回执返回（`captured`），最多带 200 行/步，别把整张表塞进上下文。
 *
 * 不做 `save`：保存例程走 `act learn` / 界面（那里有录制的原始事件与截图坐标），
 * 让模型凭几行步骤手写出一个「像样」的例程，最容易埋一颗会在半夜自己跑偏的雷。
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { createState, getEngine, releaseAll } from './exec.mjs';
import { runAct } from './run-act.mjs';
import { runBrowser } from './run-browser.mjs';
import { defaultSettings } from './settings.mjs';
import { readRoutineFile, renderSkillMarkdown, resolveParams, runRoutine, validateRoutine } from '../skill/routine.mjs';
import * as versions from '../skill/routine-versions.mjs';
import { scenesDir } from '../scenes.mjs';
import { SKILLS_DIR, userSkillsDir } from '../skills.mjs';

export const ROUTINE_TOOL = 'routine';
export const ROUTINE_ACTIONS = Object.freeze(['run', 'list', 'note']);
const MAX_CAPTURED_ROWS = 200;
const TOOL_TIMEOUT_MS = 600_000;

function trim(text, max = 4000) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** 例程根目录按顺序去重：场景根在前，用户技能 / 随包技能在后（同名场景优先）。 */
function routineRoots(dir, extraDirs = []) {
  const roots = [];
  for (const candidate of [dir, ...(Array.isArray(extraDirs) ? extraDirs : [])]) {
    const root = String(candidate ?? '').trim();
    if (!root || roots.includes(root)) continue;
    roots.push(root);
  }
  return roots;
}

/**
 * 扫所有根目录里带 `routine.json` 的文件夹。
 * 同一个文件夹名只取第一个根（场景根 → 用户技能 → 随包），所以同名场景优先。
 * 头部优先读 `scene.md`，没有就读 `SKILL.md`（T3：CLI 草稿落在用户技能目录，也要能按名发现）。
 */
function scanRoutines({ dir, extraDirs = [] } = {}) {
  const roots = routineRoots(dir || scenesDir(), extraDirs);
  const routines = [];
  const seen = new Set();
  for (const root of roots) {
    let entries = [];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const folder = entry.name;
      if (seen.has(folder)) continue;
      const folderDir = join(root, folder);
      const file = join(folderDir, versions.ROUTINE_FILE);
      if (!existsSync(file)) continue;
      const loaded = readRoutineFile(file);
      let head = '';
      let source = 'skill';
      for (const [headName, kind] of [['scene.md', 'scene'], ['SKILL.md', 'skill']]) {
        const headFile = join(folderDir, headName);
        if (!existsSync(headFile)) continue;
        try {
          head = readFileSync(headFile, 'utf8').split('\n').slice(0, 40).join('\n');
        } catch {
          head = '';
        }
        source = kind;
        break;
      }
      const field = (key) => head.match(new RegExp(`^${key}:[ \\t]*(.+)$`, 'm'))?.[1]?.trim() ?? '';
      routines.push({
        root,
        folder,
        folderDir,
        file,
        source,
        loaded,
        name: folder,
        title: loaded.ok ? String(loaded.routine?.title ?? '') : '',
        routineName: loaded.ok ? String(loaded.routine?.name ?? '') : '',
        frontName: field('name'),
        frontTitle: field('title'),
        triggers: field('triggers').split(/[,，、;；]/).map((item) => item.trim()).filter(Boolean).join(' / '),
      });
      seen.add(folder);
    }
  }
  return routines;
}

/**
 * 按名字找例程文件。
 *
 * 认三种写法：① 绝对/相对路径（含 `.json`）；② 场景目录名（`scenes\<名>\routine.json`）；
 * ③ 场景里写的名字或标题（`parseScenes` 用的同一批字段，这里只读 front matter 的第一段，够用且不引依赖）。
 */
export function resolveRoutinePath(target, { dir = scenesDir(), extraDirs = [] } = {}) {
  const wanted = String(target ?? '').trim();
  if (!wanted) return { ok: false, text: '要给 name 或 path：名字是场景或用户技能名（`seeact scene list` 里那列），path 是 routine.json 的路径' };
  if (wanted.endsWith('.json') || isAbsolute(wanted) || wanted.includes('/') || wanted.includes('\\')) {
    const file = resolve(wanted);
    if (!existsSync(file)) return { ok: false, text: `找不到例程文件：${file}` };
    const folderDir = dirname(file);
    const source = existsSync(join(folderDir, 'scene.md')) ? 'scene' : 'skill';
    return { ok: true, file, scene: basename(folderDir), dir: dirname(folderDir), source };
  }
  const routines = scanRoutines({ dir: dir || scenesDir(), extraDirs });
  const direct = routines.find((item) => item.folder === wanted);
  if (direct) return { ok: true, file: direct.file, scene: direct.folder, dir: direct.root, source: direct.source };
  // 再按场景/技能头部或 routine.json 里的名字/标题找。
  const hit = routines.find((item) => [item.folder, item.frontName, item.frontTitle, item.routineName, item.title]
    .filter(Boolean)
    .includes(wanted));
  if (hit) return { ok: true, file: hit.file, scene: hit.folder, dir: hit.root, source: hit.source };
  const names = routines.map((item) => item.folder);
  return {
    ok: false,
    text: `没有叫「${wanted}」的例程。现在有 routine.json 的场景/技能：${names.length ? names.slice(0, 20).join(' / ') : '（一个都没有）'}`,
  };
}

/** 跑一份例程（含版本回退）。**不在这里写盘、不发通知** —— 那是 CLI/定时任务的活。
 *
 * `runner` 只给台架用（换成假回放，免得真去点屏幕）；生产路径一律用真的 `runRoutine`。 */
export async function runRoutineOnce({ host = null, state, settings, engine = null, args = {}, log = () => {}, runner = null, dir = scenesDir(), extraDirs = [] } = {}) {
  const resolved = resolveRoutinePath(args.path || args.name, { dir: dir || scenesDir(), extraDirs });
  if (!resolved.ok) return { ok: false, text: resolved.text };
  const loaded = readRoutineFile(resolved.file);
  if (!loaded.ok) return { ok: false, text: loaded.error };
  const checked = validateRoutine(loaded.routine);
  if (!checked.ok) {
    return { ok: false, text: `例程不合格，先修再跑：\n- ${checked.errors.join('\n- ')}` };
  }
  const dryRun = args.dryRun === true;
  const startAt = Number.isFinite(Number(args.startAt)) ? Math.max(0, Math.floor(Number(args.startAt))) : 0;
  const unattended = args.unattended === true;
  const resolvedParams = resolveParams(loaded.routine, args.params ?? {});
  if (!resolvedParams.ok) {
    const why = [
      resolvedParams.missing?.length ? `缺参数：${resolvedParams.missing.join(' / ')}` : '',
      resolvedParams.unknown?.length ? `不认识的参数：${resolvedParams.unknown.join(' / ')}` : '',
    ].filter(Boolean).join('；');
    return { ok: false, text: `这份例程要参数，先给全再跑（没填参数就去点屏幕等于拿空值去填单）：${why}` };
  }
  const effectiveParams = resolvedParams.values;
  const runOnce = (oneOf) => (runner ?? runRoutine)(oneOf, {
    runAct,
    runBrowser,
    host,
    state,
    settings,
    engine,
    log,
    dryRun,
    startAt: oneOf === loaded.routine ? startAt : 0,
    params: effectiveParams,
    unattended,
  });

  let result;
  let usedVersion = null;
  let newestFail = null;
  if (dryRun) {
    result = await runOnce(loaded.routine);
  } else {
    const routineDir = dirname(resolved.file);
    const kept = basename(resolved.file) === versions.ROUTINE_FILE ? versions.keptVersions(routineDir) : [];
    const ran = await versions.runWithFallback({ newest: loaded.routine, kept, run: runOnce });
    result = ran.result;
    if (ran.fallback) {
      usedVersion = ran.fallback.version;
      newestFail = ran.fallback.newest ?? null;
      log(versions.fallbackText(ran.fallback));
    }
  }
  const captured = (result?.captured ?? []).map((item) => ({
    step: item.n,
    count: item.count,
    truncated: item.truncated === true,
    rows: (item.rows ?? []).slice(0, MAX_CAPTURED_ROWS),
  }));
  const steps = (result?.steps ?? []).map((step) => {
    const mark = step.skipped ? '↷' : step.ok ? '✓' : '✗';
    return `${step.n}. ${mark} ${step.action}${step.text ? ` — ${trim(step.text, 160)}` : ''}`;
  });
  // 欠账 2（ec 的 REPAIR_NOW）：最新版没跑通时告诉人「怎么修」，别只说「坏了」让人原样重跑。
  // 退到旧版跑通了也算「最新版坏了」——修的对象是那版，不是这次跑通的那版。
  const failForRepair = usedVersion ? newestFail : (result?.ok === false ? result : null);
  const repair = failForRepair && !dryRun ? versions.repairText({ result: failForRepair }) : '';
  return {
    ok: result?.ok === true,
    phase: result?.phase ?? null,
    step: result?.step ?? null,
    outwardDone: result?.outwardDone === true,
    empty: result?.empty === true,
    usedVersion,
    captured,
    runsFile: result?.runsFile ?? null,
    file: resolved.file,
    routine: checked.routine?.name ?? loaded.routine?.name ?? '',
    text: trim([
      result?.ok === true ? `例程 ✓ ${checked.routine?.name ?? loaded.routine?.name ?? ''}（${resolved.file}）` : `例程 ✗ ${result?.phase ?? ''}`,
      usedVersion ? `⚠ 这次用的是旧版 v${usedVersion}（新版没跑通，东西还没发出去才退的）` : '',
      result?.ok === false ? (result?.text ?? result?.detail ?? '（没有回执）') : '',
      result?.outwardDone === true ? '注意：这次已经把东西发出去了。失败不代表没发出去 —— 先看现场，别重试、别整条重跑。' : '',
      captured.length ? `取到：${captured.map((item) => `第${item.step}步 ${item.count} 行`).join(' · ')}` : '',
      result?.runsFile ? `取数全文落盘：${result.runsFile}（回执只贴前 20 行，核对/汇总看这个文件）` : '',
      result?.runsError ? `⚠ 取数结果没能落盘（${result.runsError}）—— 回执里只有前 20 行，结果没留底` : '',
      repair,
      steps.length ? `步骤：\n${steps.join('\n')}` : '',
    ].filter(Boolean).join('\n')),
    meta: {
      ok: result?.ok === true,
      code: result?.ok === true ? undefined : (result?.phase === 'needs-human' ? 'NEEDS_HUMAN' : 'ROUTINE_FAILED'),
      usedVersion,
      outwardDone: result?.outwardDone === true,
      captured,
      runsFile: result?.runsFile ?? null,
      steps: result?.steps ?? [],
    },
  };
}

/** 列出现在有哪些例程（模型挑一个来跑）。 */
export function listRoutines({ dir = scenesDir(), extraDirs = [] } = {}) {
  const scanned = scanRoutines({ dir: dir || scenesDir(), extraDirs });
  const routines = scanned.map((item) => ({
    name: item.name,
    source: item.source,
    title: item.loaded.ok ? (item.loaded.routine?.title ?? '') : '',
    steps: item.loaded.ok ? (item.loaded.routine?.steps ?? []).length : 0,
    channel: item.loaded.ok ? (item.loaded.routine?.channel ?? 'act') : '',
    triggers: item.triggers,
    params: item.loaded.ok ? (item.loaded.routine?.params ?? []).map((param) => param.name ?? param).filter(Boolean) : [],
    versions: versions.keptVersions(dirname(item.file)).length,
    ok: item.loaded.ok,
  }));
  if (!routines.length) return { ok: true, text: '还没有任何例程（一个 routine.json 都没找到）', meta: { ok: true, routines } };
  const text = [
    `共 ${routines.length} 条例程：`,
    ...routines.map((item) => `· ${item.name}${item.title ? `（${item.title}）` : ''} — ${item.steps} 步 · ${item.channel}${item.params.length ? ` · 参数 ${item.params.join('/')}` : ''}${item.ok ? '' : ' · ⚠ 文件坏'}${item.triggers ? ` · ${trim(item.triggers, 60)}` : ''}`),
    '要跑：routine{action:"run", name:"<名字>"}；要带参数：params:{键:值}',
  ].join('\n');
  return { ok: true, text, meta: { ok: true, routines } };
}

/** 给一条例程补一句人话说明（模型下次靠这句挑，不靠猜文件名）。 */
export function noteRoutine({ name = '', text = '', dir = scenesDir(), extraDirs = [] } = {}) {
  const body = String(text ?? '').trim();
  if (!body) return { ok: false, text: 'note 要给 text：一句话写清这条例程干什么、什么时候用' };
  const resolved = resolveRoutinePath(name, { dir: dir || scenesDir(), extraDirs });
  if (!resolved.ok) return resolved;
  const folderDir = dirname(resolved.file);
  const sceneFile = join(folderDir, 'scene.md');
  const skillFile = join(folderDir, 'SKILL.md');
  const target = existsSync(sceneFile) ? sceneFile : (existsSync(skillFile) ? skillFile : '');
  const line = `- ${new Date().toISOString().slice(0, 10)} ${body}`;
  if (!target) {
    return {
      ok: true,
      text: `这条例程没有 scene.md / SKILL.md（${folderDir}），说明记在这里会丢 —— 先用界面/act learn 保存一次，再补说明`,
      meta: { ok: true, skipped: true },
    };
  }
  const current = readFileSync(target, 'utf8');
  const heading = '## 说明';
  const next = current.includes(heading)
    ? `${current.trimEnd()}\n${line}\n`
    : `${current.trimEnd()}\n\n${heading}\n${line}\n`;
  try {
    writeFileSync(target, next, 'utf8');
  } catch (error) {
    return { ok: false, text: `写不进 ${target}：${error?.message ?? error}` };
  }
  return { ok: true, text: `已把说明补进 ${target}：${body}`, meta: { ok: true, file: target, source: resolved.source } };
}

/**
 * 三个动作的唯一派发口（插件、独立版 agent、MCP 都走这里；别在别处再写一份 switch）。
 *
 * 引擎只为真跑（`run` 且非空跑）才拉：`list` / `note` 不该为「看一眼有什么」起一个后台进程。
 * 自己起的引擎自己收（`state` 是外面给的就别收 —— 那是会长住的会话）。
 */
export async function runRoutineAction({ host = null, state = null, settings = null, args = {}, log = () => {} } = {}) {
  const action = String(args.action ?? '').trim();
  // T3：模型/界面能按名找到场景 + 用户技能（CLI `skill draft` 的产物）+ 随包技能里的例程。
  // 测试直接调 list/note/resolve 时仍默认只扫场景目录，不碰真实用户目录。
  const extraDirs = [userSkillsDir(), SKILLS_DIR];
  if (action === 'list') return listRoutines({ extraDirs });
  if (action === 'note') return noteRoutine({ name: args.name ?? args.path ?? '', text: args.text ?? '', extraDirs });
  if (action !== 'run') {
    return { ok: false, text: `routine 不认 action=${JSON.stringify(args.action)}（只有 ${ROUTINE_ACTIONS.join(' / ')}）`, meta: { ok: false, code: 'BAD_ACTION' } };
  }
  const sessionState = state ?? createState();
  const sessionSettings = settings ?? defaultSettings();
  const engine = args.dryRun === true ? null : getEngine(sessionState, sessionSettings);
  try {
    return await runRoutineOnce({ host, state: sessionState, settings: sessionSettings, engine, args, log, extraDirs });
  } finally {
    if (!state) {
      try { await releaseAll(sessionState); } catch { /* 引擎早退了：不算失败 */ }
    }
  }
}

/** 工具定义（三端共用：插件、独立版 agent、MCP）。 */
export function buildRoutineDefinition({ host = null, state = null, settings = null } = {}) {
  return {
    name: ROUTINE_TOOL,
    description: 'Run a routine the user taught earlier (a scene or user skill; a recorded GUI/web path) with no model per step — the cheap repeat for "do that same thing again". '
      + 'run / list / note. A failed newest version falls back to the previous one only if nothing went outward, and names it. '
      + 'Outward steps (submit / pay / declare) are NOT sent when unattended: needs-human, data prepared.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: [...ROUTINE_ACTIONS], description: 'run | list | note.' },
        name: { type: 'string', description: 'routine folder name (scene or user skill; from list).' },
        path: { type: 'string', description: 'run: routine.json path.' },
        params: { type: 'object', additionalProperties: true, description: 'run: values; a missing required one fails before touching the screen.' },
        dryRun: { type: 'boolean', description: 'run: walk the steps without touching the screen.' },
        startAt: { type: 'integer', description: 'run: resume at this step (current version only).' },
        unattended: { type: 'boolean', description: 'run: nobody watching — outward steps stop for a human.' },
        text: { type: 'string', description: 'note: one line on what it does and when to use it.' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' }, meta: { type: 'object' } },
      },
      render(_args, value) {
        return [{ type: 'text', text: value?.text ?? '' }];
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe() { return false; },
    execute(args = {}) {
      return runRoutineAction({ host, state, settings, args });
    },
  };
}
