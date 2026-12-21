/**
 * schedule.mjs —— 定时任务：把 routine 或「一句自由任务」交给 Windows 计划任务（0.30.0 · G；0.68.0 加自由任务）。
 *
 * 为什么要有：0.29.0 能「抄成技能、立刻回放」，但客户要的是「每天早上 8 点自动跑一遍，人不在也跑」。
 * 0.68.0 起多了第二种活：**不要求先录成例程** —— `schedule add --task "检查今天的未审单据"` 到点就让
 * 独立 agent 自己跑一遍（spawn `run "<任务>"`），同样过空闲门槛、留运行记录、连续失败自停、失败通知。
 * 这一层只做三件事，别让它长成调度框架：
 *   ① 注册 / 查看 / 删除 计划任务（schtasks + 任务 XML，避开命令行引号地狱）；
 *   ② 跑之前先问「人走了没」—— 空闲不够就跳过这一拍（`idle.mjs`），绝不抢屏；
 *   ③ 每一拍都留一条运行记录（`runs.jsonl`）：成功/失败/第几步/为什么，出问题能查。
 *
 * 口径：
 *   · 任务是**当前用户 + 交互式登录**才跑（桌面自动化必须有人登录的会话；锁屏时 UIA 会失败，记录里会写清楚）；
 *   · 同一次任务不叠跑（`IgnoreNew`）；电池上也跑（`DisallowStartIfOnBatteries=false`），最多 2 小时（`ExecutionTimeLimit`）；
 *   · **密码框 / 验证码这类 manual 步骤在定时里不等人**：到那一步就停，记 `needs-human`，下一拍重来；
 *    自由任务走到「要人接手」也一样停，不硬等；
 *   · 自由任务**没有断点续跑**（agent 每拍从头判断），失败计数 / 自动暂停 / 失败通知与例程共用一份；
 *   · 任务名固定前缀 `SeeAct-routine-`（自由任务也用它，`schedule list` 靠元数据分 kind），
 *     `schedule list` 只认自己写的元数据，不碰别人的计划任务。
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { installRoot } from '../core/paths.mjs';
import { resolveApprovePolicy } from '../core/approval-policy.mjs';
import { stateDir } from '../license/license.mjs';
import { DEFAULT_MIN_GAP_MIN, NOTIFY_MODES } from './notify.mjs';
import { readRoutineFile, resolveParams, validateRoutine } from './routine.mjs';

export const SCHEDULE_VERSION = 1;
export const TASK_PREFIX = 'SeeAct-routine-';
/** 空闲门槛默认 0 = 不检查（0.100.3：用户「默认 0」）：到点就跑，填几就要求人离开几分钟。
 *  以前默认 5 —— 人真的不在机器旁才跑，代价是走开三分钟就白等一拍。 */
export const DEFAULT_IDLE_MIN = 0;
/** 连续几次没跑成（含停下等人）就自动暂停：别让一条坏任务每 30 分钟撞一次屏。 */
export const DEFAULT_MAX_FAILURES = 3;
export const NAME_RE = /^[A-Za-z0-9._\-\u4e00-\u9fa5]{1,60}$/;
/** 自由任务就是一段给模型的话：太短没意义，太长计划任务的命令行也装不下（CreateProcess 上限 32 767，留足余量）。 */
export const MIN_TASK_CHARS = 2;
export const MAX_TASK_CHARS = 4000;
export const KIND_ROUTINE = 'routine';
export const KIND_AGENT = 'agent';

/** 老元数据（0.30.0~0.67.0）没有 kind 字段：按例程算，别让升级把已有的定时任务弄丢。 */
export function kindOf(meta) {
  return meta?.kind === KIND_AGENT ? KIND_AGENT : KIND_ROUTINE;
}

export function schedulesDir() {
  return join(stateDir(), 'schedules');
}

export function runsFile() {
  return join(schedulesDir(), 'runs.jsonl');
}

export function stateFile(name) {
  return join(schedulesDir(), 'state', `${name}.json`);
}

/** 例程文件的指纹：例程改过就不再从中间续，从头跑（中途的步骤对不上新内容）。
 *  0.37.0 起把有效参数一起算进去：同一份例程换个账套就是另一份活，不能接着上一个人的第 N 步跑。 */
export function routineHashFile(file, params = null) {
  try {
    const hash = createHash('sha256').update(readFileSync(file));
    const keys = params && typeof params === 'object' ? Object.keys(params).sort() : [];
    for (const key of keys) hash.update(`\u0000${key}=${String(params[key])}`);
    return hash.digest('hex').slice(0, 16);
  } catch {
    return '';
  }
}

export function readRunState(name) {
  const empty = { nextStep: null, failures: 0, paused: false, pausedReason: null, pausedAt: null, done: false };
  const file = stateFile(name);
  if (!existsSync(file)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return { ...empty, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch {
    return empty; // 坏文件当没跑过：宁可从头跑一次，也别卡在坏状态上
  }
}

export function writeRunState(name, state) {
  try {
    mkdirSync(join(schedulesDir(), 'state'), { recursive: true });
    writeFileSync(stateFile(name), `${JSON.stringify({ version: SCHEDULE_VERSION, name, ...state }, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function clearRunState(name) {
  try {
    rmSync(stateFile(name), { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 回放结束后更新进度（断点续跑 + 连续失败计数 + 自动暂停）。
 *
 * 口径：
 *   · 跳过这一拍（人在用）**不算失败**，进度一个字都不动；
 *   · 成功 = 这一遍跑完了，进度清空（下一拍从头开始，例程本身就是一遍完整的活）；
 *   · 失败 / 停下等人 = 记一步进度（下一拍从这一步继续）+ `failures+1`；
 *   · `failures >= maxFailures` → `paused`，要人 `schedule resume` 才继续（别让坏例程每拍撞屏）。
 *
 * @returns {{state: object, skipped: boolean, pausedNow: boolean, resetBecauseChanged: boolean}}
 */
export function recordOutcome(meta, record, { maxFailures = DEFAULT_MAX_FAILURES, routineHash = '' } = {}) {
  const state = readRunState(meta.name);
  const phase = String(record?.phase ?? '');
  const skipped = record?.skipped === true || phase === 'idle';
  const now = new Date().toISOString();
  let resetBecauseChanged = false;

  if (routineHash && state.routineHash && routineHash !== state.routineHash) {
    state.nextStep = null;
    state.failures = 0;
    state.done = false;
    resetBecauseChanged = true;
  }

  state.routinePath = String(meta.routinePath ?? state.routinePath ?? '');
  state.routineHash = routineHash || state.routineHash || '';
  state.lastAt = now;
  state.lastPhase = phase || state.lastPhase || '';
  state.lastText = String(record?.text ?? '').slice(0, 200) || state.lastText || '';
  state.lastExitCode = Number.isFinite(Number(record?.exitCode)) ? Number(record.exitCode) : state.lastExitCode ?? null;

  if (skipped) {
    writeRunState(meta.name, state);
    return { state, skipped: true, pausedNow: false, resetBecauseChanged };
  }

  if (record?.ok === true) {
    state.failures = 0;
    state.done = true;
    state.nextStep = null;
    state.paused = false;
    state.pausedReason = null;
    state.pausedAt = null;
    writeRunState(meta.name, state);
    return { state, skipped: false, pausedNow: false, resetBecauseChanged };
  }

  state.failures = Number(state.failures ?? 0) + 1;
  state.done = false;
  // 前置条件/授权/校验这类「一步都没动」的失败：进度保持原样，别把重试点往前推。
  if (Number.isFinite(Number(record?.step)) && Number(record.step) > 0) state.nextStep = Number(record.step);
  else if (state.nextStep === undefined) state.nextStep = null;

  let pausedNow = false;
  const limit = Math.max(1, Number(maxFailures) || DEFAULT_MAX_FAILURES);
  if (state.failures >= limit && !state.paused) {
    state.paused = true;
    state.pausedAt = now;
    state.pausedReason = `${state.failures} 次没跑成（最后一次：${phase || 'unknown'}${record?.step ? ` 第 ${record.step} 步` : ''}）`;
    pausedNow = true;
  }
  writeRunState(meta.name, state);
  return { state, skipped: false, pausedNow, resetBecauseChanged };
}

/** 手动暂停（任务留着，只是每拍跳过）。 */
export function pauseSchedule(name, reason = '手动暂停') {
  const meta = findSchedule(name);
  if (!meta) return { ok: false, error: `没有这个定时任务：${name}（先看 seeact schedule list）` };
  const state = readRunState(meta.name);
  state.paused = true;
  state.pausedAt = new Date().toISOString();
  state.pausedReason = reason;
  writeRunState(meta.name, state);
  return { ok: true, meta, state };
}

/** 手动恢复：清暂停、清连续失败计数，进度保留（下一拍从上次断的地方续）。 */
export function resumeSchedule(name) {
  const meta = findSchedule(name);
  if (!meta) return { ok: false, error: `没有这个定时任务：${name}（先看 seeact schedule list）` };
  const state = readRunState(meta.name);
  const wasPaused = state.paused === true;
  state.paused = false;
  state.pausedReason = null;
  state.pausedAt = null;
  state.failures = 0;
  writeRunState(meta.name, state);
  return { ok: true, meta, state, wasPaused, fromStep: state.nextStep ?? null };
}

const WEEK_CN = ['一', '二', '三', '四', '五', '六', '日'];
const WEEK_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
/** 一条任务最多几个时间点：Windows 一个时间点要一条触发器，再多也没人看得过来。 */
export const MAX_TIMES = 24;

function timeOf(text) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(text ?? '').trim());
  return m ? `${String(m[1]).padStart(2, '0')}:${m[2]}` : null;
}

function splitList(raw) {
  return String(raw ?? '').split(/[,，、;；\s]+/).map((s) => s.trim()).filter(Boolean);
}

/** 时间点：`08:00,12:00,18:00`（认中文逗号 / 空格；去重排序）。 */
function parseTimeList(raw) {
  const list = [];
  for (const item of splitList(raw)) {
    const t = timeOf(item);
    if (!t) return { ok: false, error: `时间点要 24 小时制 HH:mm：${item}` };
    list.push(t);
  }
  const uniq = [...new Set(list)].sort();
  if (!uniq.length) return { ok: false, error: '至少要给一个时间点' };
  if (uniq.length > MAX_TIMES) return { ok: false, error: `时间点最多 ${MAX_TIMES} 个（现在 ${uniq.length} 个）` };
  return { ok: true, list: uniq };
}

/** 星期几：`mon,wed,fri` / `1,3,5` / `一三五` / `周一`。编号 1=周一 … 7=周日（和 Windows XML 一致）。 */
function parseWeekdayList(raw) {
  const list = [];
  for (const rawItem of splitList(raw)) {
    const item = rawItem.replace(/^星期|^周/, '');
    const tokens = item.length > 1 && [...item].every((ch) => WEEK_CN.includes(ch)) ? [...item] : [item];
    for (const token of tokens) {
      let idx = WEEK_KEYS.indexOf(token.toLowerCase());
      if (idx < 0) idx = WEEK_CN.indexOf(token);
      if (idx < 0 && /^[1-7]$/.test(token)) idx = Number(token) - 1;
      if (idx < 0) return { ok: false, error: `星期几看不懂：${rawItem}（例：mon,wed,fri 或 1,3,5 或 一三五）` };
      list.push(idx + 1);
    }
  }
  const uniq = [...new Set(list)].sort((a, b) => a - b);
  if (!uniq.length) return { ok: false, error: '至少要选一天' };
  return { ok: true, list: uniq };
}

/** 每月几号：`1,15`。 */
function parseMonthDayList(raw) {
  const list = [];
  for (const item of splitList(raw)) {
    if (!/^\d{1,2}$/.test(item)) return { ok: false, error: `几号要 1~31：${item}` };
    const day = Number(item);
    if (day < 1 || day > 31) return { ok: false, error: `几号只支持 1~31：${item}` };
    list.push(day);
  }
  const uniq = [...new Set(list)].sort((a, b) => a - b);
  if (!uniq.length) return { ok: false, error: '至少要选一天' };
  return { ok: true, list: uniq };
}

/** 这一天跑不跑（星期 / 日期）。`days` 为空 = 每天。 */
export function matchDays(days, date) {
  const mode = days?.mode ?? 'daily';
  if (mode === 'weekly') {
    const wd = date.getDay() === 0 ? 7 : date.getDay();
    return (days.weekdays ?? []).includes(wd);
  }
  if (mode === 'monthly') return (days.monthDays ?? []).includes(date.getDate());
  return true;
}

/** 从 `from` 那天起，第一个符合星期 / 日期的日子（触发器 StartBoundary 得落在自己限定的日子上，否则 schtasks 拒收）。 */
export function nextDayFor(days, from) {
  for (let i = 0; i < 400; i += 1) {
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i);
    if (matchDays(days, day)) return day;
  }
  return from;
}

/** 一条任务的时间点（老记录只有 `daily`，新的有 `times`）。 */
export function cadenceTimes(meta) {
  if (Array.isArray(meta?.times) && meta.times.length) return meta.times;
  return meta?.daily ? [meta.daily] : [];
}

/** 「每天 / 工作日 / 每周一、三、五 / 每月 1、15 号」—— 界面与标签共用一句人话。 */
export function daysText(days) {
  const mode = days?.mode ?? 'daily';
  if (mode === 'weekly') {
    const wd = days.weekdays ?? [];
    if (wd.length === 7) return '每天';
    if (wd.join(',') === '1,2,3,4,5') return '工作日';
    if (wd.join(',') === '6,7') return '周末';
    return `每周${wd.map((n) => WEEK_CN[n - 1]).join('、')}`;
  }
  if (mode === 'monthly') return `每月 ${(days.monthDays ?? []).join('、')} 号`;
  return '每天';
}

function cadenceLabel({ every, times, days }) {
  if (every) return every % 60 === 0 ? `每 ${every / 60} 小时` : `每 ${every} 分钟`;
  return `${daysText(days)} ${times.join('、')}`;
}

/** 界面 / HTTP 传过来的「哪几天」：`{mode:'weekly', weekdays:[1,3,5]}`。缺省 = 每天。 */
function normalizeDays(days) {
  if (!days || typeof days !== 'object' || !days.mode || days.mode === 'daily') {
    return { ok: true, days: { mode: 'daily', weekdays: [], monthDays: [] } };
  }
  if (days.mode === 'weekly') {
    const wd = (Array.isArray(days.weekdays) ? days.weekdays : []).map(Number).filter((n) => n >= 1 && n <= 7);
    if (!wd.length) return { ok: false, error: '每周跑要选星期几（1=周一 … 7=周日）' };
    return { ok: true, days: { mode: 'weekly', weekdays: [...new Set(wd)].sort((a, b) => a - b), monthDays: [] } };
  }
  if (days.mode === 'monthly') {
    const md = (Array.isArray(days.monthDays) ? days.monthDays : []).map(Number).filter((n) => n >= 1 && n <= 31);
    if (!md.length) return { ok: false, error: '每月跑要选几号（1~31）' };
    return { ok: true, days: { mode: 'monthly', weekdays: [], monthDays: [...new Set(md)].sort((a, b) => a - b) } };
  }
  return { ok: false, error: `days.mode 看不懂：${days.mode}（daily / weekly / monthly）` };
}

/**
 * 节奏：`30m` / `2h` / `90`（按间隔），或 `08:00,12:00,18:00`（按时间点，可配星期 / 日期）。
 *
 * @param {{every?:string, at?:string, times?:string, daily?:string, weekdays?:string, days?:string}} flags
 *   `daily` 是老写法（只给一个时间点），保留它是因为老脚本还在用。
 */
export function parseCadence(flags = {}) {
  const everyRaw = flags.every;
  const atRaw = flags.at ?? flags.times;
  const dailyRaw = flags.daily;
  const hasTimes = atRaw !== undefined || dailyRaw !== undefined;
  if (everyRaw !== undefined && hasTimes) return { ok: false, error: '--every 和 --at（时间点）只能给一种' };
  if (atRaw !== undefined && dailyRaw !== undefined) return { ok: false, error: '--at 和 --daily 只能给一个（--daily 等于只给一个时间点）' };
  const hasDays = flags.weekdays !== undefined || flags.days !== undefined;
  if (everyRaw !== undefined) {
    if (hasDays) return { ok: false, error: '--weekdays / --days 只在按时间点跑的时候有用' };
    const m = /^(\d{1,4})\s*(m|min|分钟|h|hour|小时)?$/i.exec(String(everyRaw).trim());
    if (!m) return { ok: false, error: `--every 看不懂：${everyRaw}（例：30m / 2h / 90）` };
    const unit = String(m[2] || 'm').toLowerCase();
    const mult = unit === 'h' || unit === 'hour' || unit === '小时' ? 60 : 1;
    const minutes = Number(m[1]) * mult;
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
      return { ok: false, error: `--every 只支持 1~1440 分钟：${everyRaw}` };
    }
    return { ok: true, every: minutes, times: [], days: null, daily: null, label: minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟` };
  }
  if (!hasTimes) {
    return { ok: false, error: '给个节奏：--every 30m（每 30 分钟）或 --at 08:00,12:00（每天这几点）' };
  }
  const parsedTimes = parseTimeList(atRaw ?? dailyRaw);
  if (!parsedTimes.ok) return parsedTimes;
  if (flags.weekdays !== undefined && flags.days !== undefined) {
    return { ok: false, error: '--weekdays（每周几）和 --days（每月几号）只能给一个' };
  }
  let days = { mode: 'daily', weekdays: [], monthDays: [] };
  if (flags.weekdays !== undefined) {
    const wd = parseWeekdayList(flags.weekdays);
    if (!wd.ok) return wd;
    days = { mode: 'weekly', weekdays: wd.list, monthDays: [] };
  } else if (flags.days !== undefined) {
    const md = parseMonthDayList(flags.days);
    if (!md.ok) return md;
    days = { mode: 'monthly', weekdays: [], monthDays: md.list };
  }
  const cadence = { every: null, times: parsedTimes.list, days };
  return { ok: true, ...cadence, daily: parsedTimes.list[0], label: cadenceLabel(cadence) };
}

/** 名字统一在这里收（任务名、文件名、记录里的 name 都用它）。 */
export function normalizeName(input) {
  const text = String(input ?? '').trim();
  if (!text) return '';
  const cleaned = text.replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return NAME_RE.test(cleaned) ? cleaned : '';
}

/**
 * 例程任务的名字：**先取例程里人填的 `title`**（存成技能 / 录屏教学那扇窗上的「任务名称」），
 * 没有才退回目录名、再退到文件名。
 *
 * 2026-11-24 对齐：两个地方都叫「任务名称」，指的就是同一个东西 —— 定时任务页上显示的那一列。
 * 以前只认 `name`（目录名，比如 `scene-20261124-1034`），人在界面上填的中文名从来进不了那一列。
 */
export function routineTaskName(routine, file) {
  return normalizeName(routine?.title || '')
    || normalizeName(routine?.name || '')
    || normalizeName(basename(String(file ?? '')).replace(/\.json$/i, ''))
    || 'routine';
}

function metaFile(name) {
  return join(schedulesDir(), `${name}.json`);
}

function taskNameOf(name) {
  return `${TASK_PREFIX}${name}`;
}

/**
 * 本进程等价的可执行命令：源码跑 → `node <root>\bin\cli.mjs`；SEA → `SeeAct.exe`。
 * 定时任务的命令行必须和「现在这条命令」等价，否则装好的 exe 上会找不到 bin\cli.mjs。
 */
export function selfCommand(args) {
  const exe = basename(process.execPath).toLowerCase();
  if (/^seeact(\.exe)?$/.test(exe)) return { command: process.execPath, args };
  return { command: process.execPath, args: [join(installRoot(), 'bin', 'cli.mjs'), ...args] };
}

/** CreateProcess 的命令行规矩：带空格 / 引号的值用双引号包起来，内部引号按 MSVCRT 规则转义。
 *  不这么做，`--set 备注=两句话` 在任务里会被拆成两个参数，回放时变成「缺必填参数」。 */
function quoteForArgs(text) {
  const value = String(text ?? '');
  if (!/[\s"]/.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** 计划任务里跑的那条命令（带参数 + 空闲检查 + 运行记录 + 失败通知 + 名字标签）。
 *
 *  两种活：
 *   · 例程（routinePath）：`routine run <routine.json> …`，带断点续跑；
 *   · 自由任务（task）：`run "<一句话的任务>" …`，每拍让 agent 自己从头判断（没有续跑点）。
 *
 *  `quote = true` 是给任务 XML 用的（`Arguments` 是一整条命令行，带空格的值必须自己加引号）；
 *  `quote = false` 是给 `spawnSync` 用的（Node 会替每个参数加引号，再套一层反而会进到子进程的 argv 里）。 */
export function scheduledArgs({
  routinePath = '',
  task = '',
  approvePolicy = '',
  name,
  idleMin,
  params = null,
  maxFailures = DEFAULT_MAX_FAILURES,
  notifyMode = 'toast',
  notifyCmd = '',
  notifyGapMin = DEFAULT_MIN_GAP_MIN,
  quote = true,
}) {
  const taskText = String(task ?? '').trim();
  if (taskText) {
    const policy = String(approvePolicy ?? '').trim();
    return [
      'run',
      quote ? quoteForArgs(taskText) : taskText,
      '--json',
      '--idle',
      String(idleMin ?? 0),
      '--max-failures',
      String(maxFailures ?? DEFAULT_MAX_FAILURES),
      '--notify',
      String(notifyMode || 'toast'),
      ...(notifyCmd ? ['--notify-cmd', String(notifyCmd)] : []),
      '--notify-gap',
      String(notifyGapMin ?? DEFAULT_MIN_GAP_MIN),
      ...(policy ? ['--approve-policy', policy] : []),
      '--run-log',
      runsFile(),
      '--schedule',
      name,
    ];
  }
  const setArgs = [];
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value === undefined || value === null) continue;
    setArgs.push('--set', quote ? quoteForArgs(`${key}=${String(value)}`) : `${key}=${String(value)}`);
  }
  return [
    'routine',
    'run',
    routinePath,
    ...setArgs,
    '--json',
    '--idle',
    String(idleMin ?? 0),
    '--max-failures',
    String(maxFailures ?? DEFAULT_MAX_FAILURES),
    '--notify',
    String(notifyMode || 'toast'),
    ...(notifyCmd ? ['--notify-cmd', String(notifyCmd)] : []),
    '--notify-gap',
    String(notifyGapMin ?? DEFAULT_MIN_GAP_MIN),
    '--run-log',
    runsFile(),
    '--schedule',
    name,
  ];
}

function xmlEscape(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function localStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:00`;
}

function atTime(day, hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0, 0);
}

/** 每个时间点自己的触发器起点：那天符合星期 / 日期，且这个点在将来（StartBoundary 落在限定之外 schtasks 会拒收）。 */
function nextStartFor(days, time, now) {
  for (let i = 0; i < 400; i += 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    if (!matchDays(days, day)) continue;
    const at = atTime(day, time);
    if (at.getTime() > now.getTime()) return at;
  }
  return atTime(nextDayFor(days, now), time);
}

/** 哪几天跑（每个时间点一条触发器，共用这一段）。 */
function dayScheduleXml(days) {
  const mode = days?.mode ?? 'daily';
  if (mode === 'weekly') {
    const names = { 1: 'Monday', 2: 'Tuesday', 3: 'Wednesday', 4: 'Thursday', 5: 'Friday', 6: 'Saturday', 7: 'Sunday' };
    return `<ScheduleByWeek><WeeksInterval>1</WeeksInterval><DaysOfWeek>${(days.weekdays ?? []).map((n) => `<${names[n]}/>`).join('')}</DaysOfWeek></ScheduleByWeek>`;
  }
  if (mode === 'monthly') {
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    return `<ScheduleByMonth><DaysOfMonth>${(days.monthDays ?? []).map((d) => `<Day>${d}</Day>`).join('')}</DaysOfMonth><Months>${months.map((m) => `<${m}/>`).join('')}</Months></ScheduleByMonth>`;
  }
  return '<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>';
}

/**
 * 计划任务 XML（UTF-16 LE + BOM）。
 *
 * 为什么不拼 `/TR "..."`：`schtasks /TR` 里的引号要按 cmd 的规矩再套一层，
 * 路径一带空格或中文就整条命令碎掉；XML 的 `Arguments` 原样进任务，没有引号地狱。
 *
 * 一个时间点一条 `<CalendarTrigger>`：Windows 没有「一个触发器多个时刻」的写法，
 * 8 点 / 12 点 / 18 点就是三条（0.100.0 起）。
 */
export function buildTaskXml({ meta, now = new Date() }) {
  let triggers;
  if (meta.every) {
    const start = new Date(now.getTime() + 60_000);
    triggers = [
      '<CalendarTrigger>',
      `<StartBoundary>${localStamp(start)}</StartBoundary>`,
      '<Enabled>true</Enabled>',
      `<Repetition><Interval>PT${meta.every}M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>`,
      '<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>',
      '</CalendarTrigger>',
    ].join('');
  } else {
    const times = cadenceTimes(meta);
    const dayXml = dayScheduleXml(meta.days);
    triggers = times
      .map(
        (t) =>
          `<CalendarTrigger><StartBoundary>${localStamp(nextStartFor(meta.days, t, now))}</StartBoundary><Enabled>true</Enabled>${dayXml}</CalendarTrigger>`,
      )
      .join('');
  }
  const command = selfCommand(meta.args);
  const kindLabel = kindOf(meta) === KIND_AGENT ? '定时任务' : '定时例程';
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `<RegistrationInfo><Description>见行${kindLabel}：${xmlEscape(meta.name)}（${xmlEscape(meta.label)}；${meta.idleMin ? `空闲 ≥${meta.idleMin} 分钟才跑` : '不查空闲'}）</Description></RegistrationInfo>`,
    `<Triggers>${triggers}</Triggers>`,
    '<Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>',
    '<Settings>',
    '<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '<AllowHardTerminate>true</AllowHardTerminate>',
    // 0.100.5：开机后补一次成了参数（默认不补）。true = 错过的拍在下次开机/登录时补跑一次。
    `<StartWhenAvailable>${meta.catchup === true ? 'true' : 'false'}</StartWhenAvailable>`,
    '<RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '<IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>',
    '<AllowStartOnDemand>true</AllowStartOnDemand>',
    '<Enabled>true</Enabled>',
    '<Hidden>false</Hidden>',
    '<RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '<WakeToRun>false</WakeToRun>',
    '<ExecutionTimeLimit>PT2H</ExecutionTimeLimit>',
    '<Priority>7</Priority>',
    '</Settings>',
    '<Actions Context="Author"><Exec>',
    `<Command>${xmlEscape(command.command)}</Command>`,
    `<Arguments>${xmlEscape(command.args.join(' '))}</Arguments>`,
    `<WorkingDirectory>${xmlEscape(installRoot())}</WorkingDirectory>`,
    '</Exec></Actions>',
    '</Task>',
  ].join('\r\n');
}

/** XML 文件按 schtasks 的要求写成 UTF-16 LE 带 BOM。 */
function writeTaskXml(file, xml) {
  writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]));
}

export function taskExists(taskName) {
  try {
    execFileSync('schtasks.exe', ['/Query', '/TN', taskName], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function registerTask(meta) {
  const dir = schedulesDir();
  mkdirSync(dir, { recursive: true });
  const xmlPath = join(dir, `.${meta.name}.task.xml`);
  try {
    writeTaskXml(xmlPath, buildTaskXml({ meta }));
    // 计划任务库偶尔会被上一进程刚删的同名任务短暂占着（`错误: 另一个程序正在使用此文件`）——
    // 实测连跑两个台架时 update 会随机吃这一下（0.71.0 收尾跑出来的）。重试两次就稳，注册本身是幂等的（/F）。
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        execFileSync('schtasks.exe', ['/Create', '/TN', meta.taskName, '/XML', xmlPath, '/F'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        return { ok: true };
      } catch (error) {
        lastError = error;
        if (attempt < 2) {
          const until = Date.now() + 300;
          while (Date.now() < until) { /* 主线程没有 sleep：忙等 300ms，注册失败本来就少见 */ }
        }
      }
    }
    throw lastError;
  } catch (error) {
    const detail = String(error?.stderr ?? error?.message ?? error).trim().split(/\r?\n/).pop();
    return { ok: false, error: `注册计划任务失败：${detail}` };
  } finally {
    try {
      rmSync(xmlPath, { force: true });
    } catch {
      /* 临时文件删不掉不挡住注册结果 */
    }
  }
}

function unregisterTask(taskName) {
  try {
    execFileSync('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    return { ok: true };
  } catch {
    return { ok: false }; // 任务不在了也算达成「别再跑」
  }
}

/**
 * 建 / 改一条定时任务时共用的设置校验（0.70.0 起 `schedule update` 也走这一份）：
 * 空闲门槛、连败上限、通知方式、审批口径。返回归一后的值或一句人话。
 */
function normalizeSettings({ idleMin, maxFailures, notifyMode, notifyCmd, notifyGapMin, approvePolicy }, kind) {
  const idle = Number(idleMin);
  if (!Number.isFinite(idle) || idle < 0 || idle > 600) return { ok: false, error: `--idle 只支持 0~600 分钟：${idleMin}` };
  const failuresLimit = Number(maxFailures);
  if (!Number.isFinite(failuresLimit) || failuresLimit < 1 || failuresLimit > 100) {
    return { ok: false, error: `--max-failures 只支持 1~100：${maxFailures}` };
  }
  const mode = String(notifyMode || 'toast').toLowerCase();
  if (!NOTIFY_MODES.includes(mode)) return { ok: false, error: `--notify 只认 ${NOTIFY_MODES.join(' / ')}：${notifyMode}` };
  const cmd = String(notifyCmd ?? '').trim();
  if (mode === 'cmd' && !cmd) return { ok: false, error: '--notify cmd 时要配 --notify-cmd "命令"' };
  const gap = Number(notifyGapMin ?? DEFAULT_MIN_GAP_MIN);
  if (!Number.isFinite(gap) || gap < 0 || gap > 1440) return { ok: false, error: `--notify-gap 只支持 0~1440 分钟：${notifyGapMin}` };
  const policy = resolveApprovePolicy(approvePolicy);
  if (policy.invalid) {
    return { ok: false, error: `--approve-policy 不认识「${policy.invalid}」：只收 deny / allow / allow:<kind,…>` };
  }
  if (kind === KIND_ROUTINE && String(approvePolicy ?? '').trim()) {
    return { ok: false, error: '--approve-policy 只对自由任务（--task）有效；例程回放按项目设置里「回放也过审批闸」的规矩走' };
  }
  const policyText = kind === KIND_AGENT && String(approvePolicy ?? '').trim() ? policy.text : '';
  return { ok: true, idle, failuresLimit, mode, cmd, gap, policyText };
}

/**
 * 下一次大概什么时候跑（界面用；计划任务真正几点跑由 Windows 定）。
 * 按时间点算：从今天起找第一个符合「星期 / 日期」、且时刻在将来的那个时间点（最多看一年多）。
 * `every`（按间隔）从 `startAt`（登记时 now+60s）往后数。
 */
export function nextRunAt(meta, now = new Date()) {
  if (!meta) return null;
  if (meta.every) {
    const minutes = Number(meta.every);
    if (!Number.isFinite(minutes) || minutes < 1) return null;
    const anchor = new Date(meta.startAt || meta.createdAt || now.getTime());
    if (Number.isNaN(anchor.getTime())) return null;
    const step = minutes * 60_000;
    let at = anchor.getTime();
    if (at <= now.getTime()) at += Math.ceil((now.getTime() - at + 1) / step) * step;
    return new Date(at).toISOString();
  }
  const times = cadenceTimes(meta);
  if (!times.length) return null;
  const at = nextTimeAfter(meta, now);
  return at ? at.toISOString() : null;
}

/** 从 `now` 往后第一个落在时间点上的时刻（times 已排序）。 */
function nextTimeAfter(meta, now) {
  const times = cadenceTimes(meta);
  for (let i = 0; i < 400; i += 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    if (!matchDays(meta.days, day)) continue;
    for (const t of times) {
      const at = atTime(day, t);
      if (at.getTime() > now.getTime()) return at;
    }
  }
  return null;
}

/**
 * 注册一条定时任务：例程（routineFile）或自由任务（task）二选一。
 *
 * @param {object} options
 * @param {string} [options.routineFile]  routine.json 的路径（与 task 二选一）
 * @param {string} [options.task]        直接给 agent 的一句话任务（与 routineFile 二选一；0.68.0）
 * @param {number} [options.every]       每 N 分钟
 * @param {string} [options.daily]       `HH:mm`（老写法：只给一个时间点）
 * @param {string[]} [options.times]     时间点列表（0.100.0）：`['08:00','12:00','18:00']`
 * @param {{mode:string, weekdays?:number[], monthDays?:number[]}} [options.days] 哪几天跑（默认每天）
 * @param {number} [options.idleMin]     要求人离开几分钟（0.100.3 起默认 0 = 不检查）
 * @param {string} [options.name]        任务名（例程默认取例程名；自由任务默认取任务头 24 字）
 * @param {boolean} [options.force]      同名覆盖
 * @param {Record<string, unknown>} [options.params] 例程参数（定时里没人填表，必须在这一步定死）
 * @param {string} [options.approvePolicy] 自由任务无人值守时写操作怎么处置（同 `run --approve-policy`）
 */
export function addSchedule({
  routineFile = '',
  task = '',
  every = null,
  daily = null,
  times = null,
  days = null,
  idleMin = DEFAULT_IDLE_MIN,
  name = '',
  force = false,
  params = null,
  approvePolicy = '',
  maxFailures = DEFAULT_MAX_FAILURES,
  notifyMode = 'toast',
  notifyCmd = '',
  notifyGapMin = DEFAULT_MIN_GAP_MIN,
  catchup = false,
} = {}) {
  const file = String(routineFile ?? '').trim();
  const taskText = String(task ?? '').trim();
  if (file && taskText) {
    return { ok: false, error: '一条定时任务只能是一种活：给 routine.json 的路径，或 --task "一句话的任务"（不能两个都给）' };
  }
  if (!file && !taskText) {
    return { ok: false, error: '要给 routine.json 的路径，或 --task "让 agent 自己跑的一句话任务"（二选一）' };
  }

  // ---- 例程那一侧：读文件 + 校验 + 参数（自由任务没有这些） ----
  let loaded = null;
  let paramValues = {};
  if (file) {
    loaded = readRoutineFile(file);
    if (!loaded.ok) return { ok: false, error: loaded.error };
    const check = validateRoutine(loaded.routine);
    if (!check.ok) {
      return { ok: false, error: `这份例程不能用：\n${(check.errors ?? []).map((e) => `  - ${e}`).join('\n')}` };
    }
    // 参数：定时任务每一拍都不会有人来填表 —— 缺必填就直接拒建，别让它每拍撞一次再触发连败自停。
    const resolved = resolveParams(loaded.routine, params ?? {});
    if (!resolved.ok) {
      const bits = [
        resolved.missing.length ? `缺必填参数：${resolved.missing.join(' / ')}` : '',
        resolved.unknown.length ? `例程里没有这些参数：${resolved.unknown.join(' / ')}` : '',
      ].filter(Boolean).join('；');
      return { ok: false, error: `参数不齐，定时任务不建（没人会在拍上填表）：${bits}\n  传值：schedule add <routine.json> --set 名字=值（可重复）` };
    }
    paramValues = { ...resolved.values };
  } else {
    if (taskText.length < MIN_TASK_CHARS) return { ok: false, error: `--task 太短（至少要 ${MIN_TASK_CHARS} 个字）：${taskText}` };
    if (taskText.length > MAX_TASK_CHARS) {
      return { ok: false, error: `--task 太长（上限 ${MAX_TASK_CHARS} 字，现在 ${taskText.length} 字）：拆成几件小事，或写成一个 .txt 交给 routine.json` };
    }
    // 命令行解析器只把 `--` 开头的令牌当参数：任务一开头就是 - 会被吃掉，宁可在这里说清楚。
    if (taskText.startsWith('-')) return { ok: false, error: `--task 不能以 - 开头（命令行会把它当成参数）：${taskText}` };
    if (params && typeof params === 'object' && Object.keys(params).length) {
      return { ok: false, error: '自由任务没有例程参数：别配 --set / --params' };
    }
  }

  // 时间点统一收成一个数组：老参数 daily 等于「只有一个时间点」。
  let timePoints = [];
  const timesRaw = Array.isArray(times) && times.length ? times.join(',') : daily;
  if (timesRaw) {
    const parsed = parseTimeList(timesRaw);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    timePoints = parsed.list;
  }
  if (!every && !timePoints.length) {
    return { ok: false, error: '给个节奏：--every 30m（每 30 分钟），或 --at 08:00,12:00（每天这几点）' };
  }
  const dayRule = normalizeDays(days);
  if (!dayRule.ok) return { ok: false, error: dayRule.error };
  const labelCadence = every ? cadenceLabel({ every, times: [], days: null }) : cadenceLabel({ every: null, times: timePoints, days: dayRule.days });
  const kind = file ? KIND_ROUTINE : KIND_AGENT;
  let finalName;
  if (file) {
    finalName = normalizeName(name) || routineTaskName(loaded.routine, file);
  } else {
    finalName = normalizeName(name) || normalizeName(taskText.slice(0, 24)) || 'agent-task';
  }
  if (!finalName) return { ok: false, error: `任务名不合规：${name}（字母 / 数字 / 中文 / . _ -，≤60 字）` };
  if (existsSync(metaFile(finalName)) && !force) {
    return { ok: false, error: `已经有同名定时任务：${finalName}（换个 --name，或加 --force 覆盖）` };
  }
  const settings = normalizeSettings({ idleMin, maxFailures, notifyMode, notifyCmd, notifyGapMin, approvePolicy }, kind);
  if (!settings.ok) return { ok: false, error: settings.error };
  const { idle, failuresLimit, mode, cmd, gap, policyText } = settings;

  const args = scheduledArgs(
    kind === KIND_AGENT
      ? {
          task: taskText,
          approvePolicy: policyText,
          name: finalName,
          idleMin: idle,
          maxFailures: failuresLimit,
          notifyMode: mode,
          notifyCmd: cmd,
          notifyGapMin: gap,
        }
      : {
          routinePath: resolve(file),
          name: finalName,
          idleMin: idle,
          params: paramValues,
          maxFailures: failuresLimit,
          notifyMode: mode,
          notifyCmd: cmd,
          notifyGapMin: gap,
        },
  );

  const meta = {
    version: SCHEDULE_VERSION,
    kind,
    name: finalName,
    taskName: taskNameOf(finalName),
    ...(kind === KIND_AGENT
      ? { task: taskText, ...(policyText ? { approvePolicy: policyText } : {}) }
      : { routinePath: resolve(file), routine: loaded.routine.name ?? '' }),
    every: every ?? null,
    times: timePoints,
    days: every ? null : dayRule.days,
    daily: every ? null : (timePoints[0] ?? null),
    label: labelCadence,
    idleMin: idle,
    maxFailures: failuresLimit,
    // 0.100.5：开机后补一次（Windows 计划任务的 StartWhenAvailable）；默认不补。
    catchup: catchup === true,
    notify: { mode, cmd, gapMin: gap },
    params: kind === KIND_AGENT ? {} : paramValues,
    args,
    // 每隔 N 分钟的任务从「登记后 60 秒」开始排；记下来，界面才能算下一次大概几点。
    startAt: every ? localStamp(new Date(Date.now() + 60_000)) : null,
    // 0.99.1：要不要解锁 —— 例程装的是界面步骤，一律 true（不用试跑）；自由任务先 null，等试跑判定。
    needsScreen: kind === KIND_ROUTINE ? true : null,
    screenProbedAt: kind === KIND_ROUTINE ? new Date().toISOString() : null,
    createdAt: new Date().toISOString(),
  };
  const registered = registerTask(meta);
  if (!registered.ok) return { ok: false, error: registered.error };
  mkdirSync(schedulesDir(), { recursive: true });
  writeFileSync(metaFile(finalName), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  return { ok: true, meta };
}

/** 所有登记过的时间表（读元数据，不碰计划任务）。 */
export function listSchedules() {
  const dir = schedulesDir();
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(readFileSync(join(dir, entry), 'utf8'));
      if (meta && meta.version === SCHEDULE_VERSION && meta.name) out.push(meta);
    } catch {
      /* 坏文件跳过：一条坏元数据不该让 list 整块失败 */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function findSchedule(name) {
  const wanted = normalizeName(name);
  return listSchedules().find((meta) => meta.name === wanted) ?? null;
}

/** 删掉一条（计划任务 + 元数据）。任务已经不在了也算成功。 */
export function removeSchedule(name) {
  const meta = findSchedule(name);
  if (!meta) return { ok: false, error: `没有这个定时任务：${name}（先看 seeact schedule list）` };
  const removed = unregisterTask(meta.taskName);
  try {
    rmSync(metaFile(meta.name), { force: true });
  } catch {
    /* 元数据删不掉时任务已经删了，下次 list 会露出来，不掩盖 */
  }
  clearRunState(meta.name);
  try {
    rmSync(runningFile(meta.name), { force: true });
  } catch {
    /* 跑的进程自己会退；标记删不掉不影响删除结果 */
  }
  return { ok: true, meta, taskRemoved: removed.ok };
}

/** 立刻按「任务那条命令」跑一次（不检查空闲：是人主动按的）。 */
export function runScheduleNow(name) {
  const meta = findSchedule(name);
  if (!meta) return { ok: false, error: `没有这个定时任务：${name}（先看 seeact schedule list）` };
  const notify = meta.notify ?? {};
  const agentTask = kindOf(meta) === KIND_AGENT;
  // quote:false —— 这条命令交给 spawnSync 直接跑，Node 会替每个参数加引号；
  // 再按 XML 的口径套一层，引号会原样进到子进程的 argv 里（自由任务会变成带引号的一句话）。
  const args = scheduledArgs({
    ...(agentTask ? { task: meta.task ?? '', approvePolicy: meta.approvePolicy ?? '' } : { routinePath: meta.routinePath, params: meta.params ?? null }),
    name: meta.name,
    idleMin: meta.idleMin,
    maxFailures: meta.maxFailures,
    notifyMode: notify.mode ?? 'toast',
    notifyCmd: notify.cmd ?? '',
    notifyGapMin: notify.gapMin ?? DEFAULT_MIN_GAP_MIN,
    quote: false,
  }).filter((part, i, all) => !(part === '--idle' || all[i - 1] === '--idle'));
  const command = selfCommand(args);
  const run = spawnSync(command.command, command.args, { stdio: 'inherit', windowsHide: true });
  return { ok: run.status === 0, meta, status: run.status };
}

/** 正在跑吗（手动补跑标记）：`state\<名>.running` 记 pid，进程还在就算在跑。 */
function runningFile(name) {
  return join(schedulesDir(), 'state', `${name}.running`);
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

/** 这条任务现在有没有一次在跑（界面用；进程早退了就把标记顺手清掉）。 */
export function runningInfo(name) {
  const file = runningFile(name);
  if (!existsSync(file)) return { running: false };
  try {
    const info = JSON.parse(readFileSync(file, 'utf8'));
    if (!isProcessAlive(info?.pid)) {
      rmSync(file, { force: true });
      return { running: false };
    }
    return { running: true, pid: info.pid, since: info.at ?? null };
  } catch {
    return { running: false };
  }
}

/**
 * 从界面「立刻跑一次」（0.70.0）：**异步**起进程，不阻塞界面服务。
 * 不走 `runScheduleNow` —— 那个是 spawnSync，跑几分钟会把整个界面卡住。
 */
export function startScheduleNow(name) {
  const meta = findSchedule(name);
  if (!meta) return { ok: false, error: `没有这个定时任务：${name}（先看 seeact schedule list）` };
  const current = runningInfo(meta.name);
  if (current.running) {
    return { ok: false, busy: true, error: `「${meta.name}」已经有一次在跑（pid ${current.pid}）；等它跑完再点` };
  }
  const notify = meta.notify ?? {};
  const agentTask = kindOf(meta) === KIND_AGENT;
  // 与 runScheduleNow 同一口径：quote:false（spawn 自己加引号）、去掉 --idle（人主动按的，不等空闲）。
  const args = scheduledArgs({
    ...(agentTask ? { task: meta.task ?? '', approvePolicy: meta.approvePolicy ?? '' } : { routinePath: meta.routinePath, params: meta.params ?? null }),
    name: meta.name,
    idleMin: meta.idleMin,
    maxFailures: meta.maxFailures,
    notifyMode: notify.mode ?? 'toast',
    notifyCmd: notify.cmd ?? '',
    notifyGapMin: notify.gapMin ?? DEFAULT_MIN_GAP_MIN,
    quote: false,
  }).filter((part, i, all) => !(part === '--idle' || all[i - 1] === '--idle'));
  const command = selfCommand(args);
  try {
    const child = spawn(command.command, command.args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: installRoot() });
    child.unref();
    if (child.pid) {
      mkdirSync(join(schedulesDir(), 'state'), { recursive: true });
      writeFileSync(runningFile(meta.name), `${JSON.stringify({ pid: child.pid, at: new Date().toISOString() })}\n`, 'utf8');
    }
    return { ok: true, pid: child.pid ?? null, meta };
  } catch (error) {
    return { ok: false, error: `启动失败：${error?.message ?? error}` };
  }
}

/**
 * 改参数（0.70.0）：节奏 / 空闲门槛 / 连败上限 / 通知方式 / 审批口径。
 *
 * 只改这几样：换活（例程↔自由任务、换任务原文）是另一条任务 —— 删了重建，别让人以为只是改了个参数。
 * 改完重写登记与计划任务 XML；运行记录与失败计数**保留**（改个节奏不该把暂停状态或跑到一半的进度清掉）。
 */
export function updateSchedule(name, patch = {}) {
  const meta = findSchedule(name);
  if (!meta) return { ok: false, error: `没有这个定时任务：${name}（先看 seeact schedule list）` };
  const input = patch && typeof patch === 'object' ? patch : {};
  if (input.task !== undefined || input.routineFile !== undefined || input.routinePath !== undefined || input.kind !== undefined) {
    return { ok: false, error: '改参数只能改节奏 / 空闲门槛 / 连败上限 / 通知 / 审批口径 / 开机后补；换活（例程↔自由任务、换任务原文）请删了重建' };
  }
  const kind = kindOf(meta);
  let every = meta.every ?? null;
  let times = cadenceTimes(meta);
  let dayRule = meta.days ?? { mode: 'daily', weekdays: [], monthDays: [] };
  let label = meta.label ?? '';
  let startAt = meta.startAt ?? null;
  const wantsCadence = ['every', 'daily', 'at', 'times', 'weekdays', 'days', 'monthDays'].some((k) => input[k] !== undefined);
  if (wantsCadence) {
    if (input.every != null) {
      const cadence = parseCadence({ every: input.every });
      if (!cadence.ok) return { ok: false, error: cadence.error };
      every = cadence.every;
      times = [];
      dayRule = null;
      label = cadence.label;
      startAt = localStamp(new Date(Date.now() + 60_000));
    } else {
      const timesRaw = Array.isArray(input.times)
        ? input.times.join(',')
        : (input.times ?? input.at ?? input.daily ?? times.join(','));
      const parsed = parseTimeList(timesRaw);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      times = parsed.list;
      const wantDays = input.days !== undefined
        ? input.days
        : input.weekdays !== undefined
          ? { mode: 'weekly', weekdays: input.weekdays }
          : input.monthDays !== undefined
            ? { mode: 'monthly', monthDays: input.monthDays }
            : dayRule;
      const nd = normalizeDays(wantDays);
      if (!nd.ok) return { ok: false, error: nd.error };
      dayRule = nd.days;
      every = null;
      startAt = null;
      label = cadenceLabel({ every: null, times, days: dayRule });
    }
  }
  const settings = normalizeSettings(
    {
      idleMin: input.idleMin === undefined ? meta.idleMin : input.idleMin,
      maxFailures: input.maxFailures === undefined ? meta.maxFailures : input.maxFailures,
      notifyMode: input.notify === undefined ? meta.notify?.mode : input.notify,
      notifyCmd: input.notifyCmd === undefined ? meta.notify?.cmd ?? '' : input.notifyCmd,
      notifyGapMin: input.notifyGapMin === undefined ? meta.notify?.gapMin : input.notifyGapMin,
      approvePolicy: input.approvePolicy === undefined ? meta.approvePolicy ?? '' : input.approvePolicy,
    },
    kind,
  );
  if (!settings.ok) return { ok: false, error: settings.error };
  const args = scheduledArgs(
    kind === KIND_AGENT
      ? {
          task: meta.task ?? '',
          approvePolicy: settings.policyText,
          name: meta.name,
          idleMin: settings.idle,
          maxFailures: settings.failuresLimit,
          notifyMode: settings.mode,
          notifyCmd: settings.cmd,
          notifyGapMin: settings.gap,
        }
      : {
          routinePath: meta.routinePath,
          params: meta.params ?? null,
          name: meta.name,
          idleMin: settings.idle,
          maxFailures: settings.failuresLimit,
          notifyMode: settings.mode,
          notifyCmd: settings.cmd,
          notifyGapMin: settings.gap,
        },
  );
  const next = {
    ...meta,
    every,
    times,
    days: every ? null : dayRule,
    daily: every ? null : (times[0] ?? null),
    label,
    startAt,
    idleMin: settings.idle,
    maxFailures: settings.failuresLimit,
    catchup: input.catchup === undefined ? meta.catchup === true : input.catchup === true,
    notify: { mode: settings.mode, cmd: settings.cmd, gapMin: settings.gap },
    args,
    updatedAt: new Date().toISOString(),
  };
  if (kind === KIND_AGENT) {
    if (settings.policyText) next.approvePolicy = settings.policyText;
    else delete next.approvePolicy;
  }
  const registered = registerTask(next);
  if (!registered.ok) return { ok: false, error: registered.error };
  writeFileSync(metaFile(meta.name), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { ok: true, meta: next, before: meta };
}

/**
 * 记下「这条任务要不要解锁」—— 由**真跑过的那一轮**判出来的（0.99.1）。
 *
 * 口径：只有 `true` / `false` 两个合法值，别的（含 null）一律拒绝，免得把「没试过」写成结论。
 * 例程任务是录下来的界面步骤，锁屏必然跑不了，所以传 `false` 会被纠正成 `true` 并在回执里说明。
 */
export function recordScreenProbe(name, { needsScreen, at, byRun = true } = {}) {
  const found = findSchedule(name);
  if (!found) return { ok: false, error: `没有这个定时任务：${name}` };
  let value = needsScreen;
  let note = '';
  if (kindOf(found) === KIND_ROUTINE && value === false) {
    value = true;
    note = '例程装的是界面步骤，一律按「需要解锁」记';
  }
  if (value !== true && value !== false) return { ok: false, error: 'needsScreen 只能是 true / false（没试过就别记）' };
  const next = {
    ...found,
    needsScreen: value,
    screenProbedAt: String(at ?? new Date().toISOString()),
    screenProbeByRun: byRun === true,
  };
  writeFileSync(metaFile(found.name), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { ok: true, meta: next, needsScreen: value, note };
}

/** 界面 / `schedule --json` 要的一份快照：每条任务 + 它自己的运行记录（新的在前）。 */
export function scheduleSnapshot({ historyLimit = 20, runsLimit = 500 } = {}) {
  const runs = readRuns(runsLimit);
  const limit = Math.max(1, Math.min(200, Number(historyLimit) || 20));
  const tasks = listSchedules().map((meta) => {
    const kind = kindOf(meta);
    const state = readRunState(meta.name);
    return {
      name: meta.name,
      kind,
      kindLabel: kind === KIND_AGENT ? '自由任务' : '例程',
      taskName: meta.taskName,
      taskExists: taskExists(meta.taskName),
      task: kind === KIND_AGENT ? meta.task ?? '' : '',
      routinePath: kind === KIND_ROUTINE ? meta.routinePath ?? '' : '',
      cadence: {
        every: meta.every ?? null,
        daily: meta.daily ?? null,
        times: cadenceTimes(meta),
        days: meta.days ?? { mode: 'daily', weekdays: [], monthDays: [] },
        label: meta.label ?? daysText(meta.days),
      },
      label: meta.label ?? '',
      idleMin: meta.idleMin ?? DEFAULT_IDLE_MIN,
      maxFailures: meta.maxFailures ?? DEFAULT_MAX_FAILURES,
      notify: meta.notify ?? { mode: 'toast', cmd: '', gapMin: DEFAULT_MIN_GAP_MIN },
      approvePolicy: meta.approvePolicy ?? '',
      // 0.99.1：这条任务要不要解锁 —— 只由「真跑过一遍」判定（见 src\core\screen-need.mjs）。
      // 例程装的是界面步骤，一律 true（老版本建的元数据里没这个字段，也得报 true）；
      // 自由任务 null = 还没试过（界面照实说，别假装知道）。
      needsScreen: kind === KIND_ROUTINE
        ? true
        : meta.needsScreen === true ? true : meta.needsScreen === false ? false : null,
      screenProbedAt: meta.screenProbedAt ?? null,
      createdAt: meta.createdAt ?? null,
      updatedAt: meta.updatedAt ?? null,
      nextAt: nextRunAt(meta),
      running: runningInfo(meta.name),
      paused: state.paused === true,
      pausedReason: state.pausedReason ?? null,
      failures: Number(state.failures ?? 0),
      nextStep: state.nextStep ?? null,
      lastPhase: state.lastPhase ?? null,
      lastAt: state.lastAt ?? null,
      lastText: state.lastText ?? null,
      done: state.done === true,
      history: runs.filter((row) => row && row.schedule === meta.name).slice(0, limit),
    };
  });
  return { dir: schedulesDir(), tasks, runs: runs.slice(0, limit) };
}

/** 追加一条运行记录（定时与手动共用同一份 `runs.jsonl`）。 */
export function appendRun(record) {
  try {
    mkdirSync(schedulesDir(), { recursive: true });
    appendFileSync(runsFile(), `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 读最近的运行记录（新的在前）。 */
export function readRuns(limit = 20) {
  const file = runsFile();
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim());
  const out = [];
  for (const line of lines.slice(-Math.max(1, limit))) {
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 半行（进程被杀）跳过 */
    }
  }
  return out.reverse();
}
