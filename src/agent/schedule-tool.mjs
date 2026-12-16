/**
 * 「定时任务」工具（0.71.0，第十个工具）：让「每天早上 9:30 帮我查未审单据」这种话
 * 真落成 Windows 计划任务，而不是只当场做一遍。
 *
 * 为什么做成工具、不教模型拼命令行：任务原话里有中文和空格、名字要查重、节奏有两种写法，
 * 任何一处拼错就是「建上了但跑的是别的东西」。这里把校验全交给 `src\skill\schedule.mjs`
 * （和 `SeeAct.exe schedule` 同一条路），模型只填结构化参数。
 *
 * 口径（与 CLI / 侧栏「定时任务」页完全一致）：
 *   · 两种活：`task`（一句话，到点让 agent 自己判断）或 `routine`（routine.json，按步骤回放）；
 *   · 节奏二选一：`daily: "09:30"` 或 `every: "30m" / 90`；
 *   · 无人值守的写操作默认 `deny`（保存/提交/删除一律不做，记 needs-human）；
 *   · `run` 是**异步**起一次（同界面那颗「立刻跑」），不等它跑完 —— 聊天里等一次真跑会干瞪几百秒。
 */
import {
  addSchedule,
  nextRunAt,
  pauseSchedule,
  parseCadence,
  removeSchedule,
  resumeSchedule,
  scheduleSnapshot,
  startScheduleNow,
} from '../skill/schedule.mjs';

export const SCHEDULE_TOOL_ACTIONS = ['add', 'list', 'pause', 'resume', 'remove', 'run'];

const PHASE_LABEL = {
  done: '成了',
  idle: '跳过（人在用）',
  paused: '跳过（已暂停）',
  'needs-human': '停下等人',
  stopped: '被喊停',
  preconditions: '前置不满足',
  step: '中途没成',
  validate: '没开跑（例程不合规）',
  license: '没开跑（授权没过）',
  config: '没开跑（配置不对）',
};

const pad = (n) => String(n).padStart(2, '0');

/** 本地时间 `MM-DD HH:mm`（给用户看，不做时区换算）。 */
function localStamp(iso) {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function statusOf(task) {
  if (task.paused) return '已暂停';
  if (task.running?.running) return `正在跑（pid ${task.running.pid}）`;
  if (task.taskExists === false) return '计划任务不在了（只在登记里）';
  return '在排';
}

function lastRunText(task) {
  const phase = task.lastPhase;
  if (!phase) return '还没跑过';
  const label = PHASE_LABEL[phase] ?? `上次：${phase}`;
  const at = localStamp(task.lastAt);
  return `${label}${at ? `（${at}）` : ''}`;
}

function nameList(snapshot) {
  const names = snapshot.tasks.map((task) => task.name);
  return names.length ? names.join('、') : '（现在一条都没有）';
}

/** 建之前先说清「干什么、什么时候」—— 模型据此复述给用户，人点头后再调 add。 */
function drySummary({ task, routine, cadence }) {
  const what = task ? `让 agent 自己跑：「${task}」` : `按例程回放：${routine}`;
  return `${cadence.label}，${what}`;
}

function runScheduleToolInner(rawArgs = {}) {
  const args = rawArgs ?? {};
  const action = String(args.action ?? '').trim().toLowerCase();
  if (!SCHEDULE_TOOL_ACTIONS.includes(action)) {
    return { ok: false, text: `schedule 的 action 只有 ${SCHEDULE_TOOL_ACTIONS.join(' / ')}：${action || '(空)'}` };
  }
  const name = String(args.name ?? '').trim();

  // 定时拍叫起来的这一轮没有人在旁边：只许看，不许改登记表 —— 否则一条任务能自己繁殖出一堆。
  const scheduledBy = String(process.env.SEEACT_SCHEDULED ?? '').trim();
  if (scheduledBy && action !== 'list') {
    return {
      ok: false,
      text: `这一轮是定时任务「${scheduledBy}」叫起来的，旁边没有人能确认 —— 不改定时任务的登记表（建 / 停 / 删都没做）。要改请在聊天里跟我说。`,
    };
  }

  if (action === 'add') {
    const task = String(args.task ?? '').trim();
    const routine = String(args.routine ?? args.routinePath ?? '').trim();
    if (task && routine) {
      return { ok: false, text: '一条定时任务只能是一种活：给 task（一句话）或 routine（routine.json 路径），不能两个都给。' };
    }
    if (!task && !routine) {
      return { ok: false, text: '要建定时任务，得先说清到点跑什么：task 给一句话（agent 自己判断），或 routine 给 routine.json 的路径。' };
    }
    const hasTimes = Array.isArray(args.times) ? args.times.length > 0 : (args.times !== undefined && String(args.times).trim() !== '');
    const hasCadence = hasTimes
      || (args.daily !== undefined && args.daily !== null && String(args.daily).trim() !== '')
      || (args.every !== undefined && args.every !== null && String(args.every).trim() !== '');
    if (!hasCadence) {
      return { ok: false, text: '还差节奏：一天跑几个点（times:["08:00","12:00","18:00"]）、每天几点（daily:"09:30"），还是每隔多久（every:"30m" / 2h / 90）。**先问用户要哪一个**，别自己替他定。' };
    }
    const weekdays = Array.isArray(args.weekdays) ? args.weekdays.join(',') : args.weekdays;
    const monthDays = Array.isArray(args.monthDays) ? args.monthDays.join(',') : args.monthDays;
    const cadence = parseCadence({
      every: args.every,
      at: Array.isArray(args.times) ? args.times.join(',') : args.times,
      daily: hasTimes ? undefined : args.daily,
      weekdays: weekdays === undefined || weekdays === null || String(weekdays).trim() === '' ? undefined : String(weekdays),
      days: monthDays === undefined || monthDays === null || String(monthDays).trim() === '' ? undefined : String(monthDays),
    });
    if (!cadence.ok) return { ok: false, text: cadence.error };

    const approvePolicy = task ? String(args.approvePolicy ?? '').trim() || 'deny' : '';
    const result = addSchedule({
      task,
      routineFile: routine,
      every: cadence.every,
      times: cadence.times,
      days: cadence.days,
      idleMin: args.idleMinutes ?? args.idleMin ?? undefined,
      maxFailures: args.maxFailures ?? undefined,
      name: name || undefined,
      approvePolicy,
      notifyMode: args.notify ?? undefined,
      notifyCmd: args.notifyCmd ?? undefined,
      catchup: args.catchup === true,
    });
    if (!result.ok) {
      const hint = /已经有同名/.test(result.error) ? '\n（要覆盖就先 remove 再建；这次一个都没动）' : '';
      return { ok: false, text: `没有建成：${result.error}${hint}` };
    }
    const meta = result.meta ?? {};
    const next = localStamp(meta.every ? isoInMinutes(meta.every) : (nextRunAt(meta) ?? ''));
    const policyLine = task
      ? (approvePolicy === 'deny'
        ? '无人值守时**不保存、不提交**：遇到保存/提交/删除/付款这类动作就停下记「需要人」（不会挂着等人）。'
        : `无人值守时的写操作：${approvePolicy}。`)
      : '回放照样过审批闸：标了要人做的步骤会停下记「需要人」。';
    return {
      ok: true,
      text: [
        `建好了「${meta.name}」：${drySummary({ task: meta.task, routine: meta.routinePath, cadence })}。`,
        policyLine,
        meta.idleMin
          ? `人还在用键鼠就跳过这一拍（空闲门槛 ${meta.idleMin} 分钟）；下次大约 ${next}。`
          : `到点就跑（不查空闲，人在用也跑）；下次大约 ${next}。`,
        meta.catchup === true
          ? '错过的拍会在下次开机 / 登录时补跑一次（开机后补）。'
          : '错过的拍不补（默认；要补就在详情里勾「开机后补一次」）。',
        '在左侧最上面那一条「定时任务」里能暂停、改参数、看历史；想先验一次就说一声，我调 schedule run 补跑（后台跑，不等结果）。',
      ].join('\n'),
    };
  }

  if (action === 'list') {
    const snapshot = scheduleSnapshot({ historyLimit: 3 });
    if (!snapshot.tasks.length) {
      return { ok: true, text: '现在还没有定时任务。要建就说清「什么时候 + 干什么」：每天几点，或者每隔多久。' };
    }
    const lines = [`现在有 ${snapshot.tasks.length} 条定时任务：`];
    snapshot.tasks.forEach((task, index) => {
      const what = task.kind === 'agent' ? task.task : task.routinePath;
      lines.push(`${index + 1}. ${task.name}（${task.kindLabel}）· ${task.label} · ${statusOf(task)}`);
      lines.push(`   活：${what}`);
      const next = task.nextAt ? localStamp(task.nextAt) : '（暂停中，不算）';
      lines.push(`   下次：${next}；上次：${lastRunText(task)}`);
      if (task.failures) lines.push(`   连续没成：${task.failures} 次（到 ${task.maxFailures} 次自动暂停）`);
    });
    return { ok: true, text: lines.join('\n') };
  }

  // 后面四个都要名字：缺了就把现成的名字摊出来，别让模型自己编。
  if (!name) {
    const snapshot = scheduleSnapshot({ historyLimit: 1 });
    return { ok: false, text: `${action} 要哪一条？给 name。现在是：${nameList(snapshot)}` };
  }

  if (action === 'pause') {
    const result = pauseSchedule(name, '聊天里说暂停');
    if (!result.ok) return { ok: false, text: result.error };
    return { ok: true, text: `暂停了「${result.meta.name}」：计划任务还在，只是之后每一拍都跳过；要恢复就说一声（schedule resume）。` };
  }

  if (action === 'resume') {
    const result = resumeSchedule(name);
    if (!result.ok) return { ok: false, text: result.error };
    const step = result.fromStep ? `，下一拍从第 ${result.fromStep} 步接着跑` : '';
    const head = result.wasPaused ? '恢复了' : '本来就没暂停';
    return { ok: true, text: `${head}「${result.meta.name}」：连续失败计数清零${step}。` };
  }

  if (action === 'remove') {
    const result = removeSchedule(name);
    if (!result.ok) return { ok: false, text: result.error };
    return { ok: true, text: `删掉了「${result.meta.name}」：Windows 计划任务、登记、续跑进度一起清掉${result.taskRemoved ? '' : '（计划任务本来就不在了）'}。` };
  }

  // run：异步起一次，立刻回话（等真跑完会卡几分钟）。
  const started = startScheduleNow(name);
  if (!started.ok) {
    if (started.busy) return { ok: false, text: started.error };
    return { ok: false, text: started.error };
  }
  return {
    ok: true,
    text: `已经起了一次「${started.meta.name}」（pid ${started.pid ?? '?'}），后台在跑，跑完会记进历史。要结果就调 schedule list 看「上次」，或去左侧「定时任务」。`,
  };
}

/** 外层补 `meta.ok`：工具派发口按 `result.meta.ok !== false` 判成败（0.71.0 实测踩到——
 *  只回 `{ok:false}` 的话，登记失败在回执里看着像成功，所以两种口径都给）。 */
export function runScheduleTool(rawArgs = {}) {
  const result = runScheduleToolInner(rawArgs);
  return { ...result, meta: { ok: result.ok === true } };
}

/** 每隔 N 分钟的下一次大概时间（和 `nextRunAt` 同口径的粗略展示，只用于回执）。 */
function isoInMinutes(minutes) {
  const step = Math.max(1, Number(minutes) || 1) * 60_000;
  const now = Date.now();
  return new Date(Math.ceil((now + 1) / step) * step).toISOString();
}

/** 每天 HH:mm 的下一次（今天还没到就是今天，否则明天）。 */
function dailyNextIso(daily) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(daily ?? ''));
  if (!match) return null;
  const next = new Date();
  next.setSeconds(0, 0);
  next.setHours(Number(match[1]), Number(match[2]));
  if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
  return next.toISOString();
}
