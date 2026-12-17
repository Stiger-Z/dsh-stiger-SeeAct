/**
 * support.mjs —— 「问题诊断」一键诊断包（0.82.2 叫「出问题了」，0.82.3 改名）。
 *
 * 为什么要有：客户报障时最缺的不是描述，而是**机器上那份现场**。以前要人肉交接
 * 「记时间 + 抄错误码 + 找日志目录」，一句「点了没反应」根本对不上盘上的记录。
 * 这条命令把 doctor 体检 + 出事那段时间的工具日志（经验回流 / 会话 / trace）+ 引擎锁 + 进程
 * 打成一个 zip，客户点一下、发过来，支持这边直接读。
 *
 * 边界（写死，别在别处放开）：
 *   · **不读** `secrets.json`、`license.key`、`agent.json` 的 key —— 包只放日志与状态，不放凭据；
 *   · 锁文件里的 `token` 一律换成 `<redacted>`；
 *   · 会话 jsonl 里可能有业务数据（窗口标题、界面文字），所以默认收、但 `--no-sessions` 能去掉，
 *     summary 里也明写这一条；
 *   · 不碰桌面、不跑动作、不改任何文件（除了往输出目录写这一个 zip）。
 *
 * 口径：窗口内没有失败就退回「最近 200 条」，别给一个空包；窗口最多 24 小时，防止把整月塞进去。
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { writeZip } from './kb/zip.mjs';
import { stateDir } from './license/license.mjs';
import { experiencePath } from './experience.mjs';
import { traceDir } from './core/trace.mjs';
import { lockPath } from './mcp/lock.mjs';
import { desktopLeasePath } from './core/desktop-lease.mjs';
import { collectDoctor } from './doctor.mjs';
import { installRoot } from './core/paths.mjs';
// 环境（1.1.18）：站点通不通 / IIS 队列挂没挂 / w3wp 崩没崩 / 编译目录还在不在动。
// `decodeConsole` 也搬过去了（原生程序的 GBK 输出），这里再导出一次给老调用方。
import { collectEnv, decodeConsole, renderEnv, summarizeEnv } from './support-env.mjs';
import { readEnvs } from './mcp/envs.mjs';

export { decodeConsole };

/** 包里最多放多少字节（真机实测正常一份 5–300 KB；超过 8 MB 就只留最新几份）。 */
export const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
/** 时间窗上限：客户把 `--since` 写成上个月也别把整月日志塞进来。 */
export const MAX_WINDOW_MS = 24 * 3600_000;
/** 经验回流窗口内最多收多少行（一条一次工具调用，几百行就够复现）。 */
const MAX_EXPERIENCE = 3000;
/** 一个会话 / trace 文件最多收多少行（取尾部）。 */
const MAX_LINES_PER_FILE = 400;
/** 最多收几份会话 / trace。 */
const MAX_FILES = 5;

/** 诊断包默认落点：`<主目录>\Documents\见行诊断\`（和「见行导出」同一种摆法）。 */
export function defaultSupportDir(env = process.env) {
  const override = String(env.SEEACT_SUPPORT_DIR ?? '').trim();
  if (override) return override;
  const home = env.USERPROFILE || homedir();
  for (const name of ['Documents', '文档']) {
    const candidate = join(home, name);
    if (existsSync(candidate)) return join(candidate, '见行诊断');
  }
  return join(home, '见行诊断');
}

/** `11:18` / `2026-11-19 10:30` / ISO → Date；认不出就回 fallback。 */
export function parseMoment(text, fallback) {
  if (text instanceof Date) return text;
  const raw = String(text ?? '').trim();
  if (!raw) return fallback;
  const hm = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (hm) {
    const date = new Date(fallback);
    date.setHours(Number(hm[1]), Number(hm[2]), Number(hm[3] || 0), 0);
    return date;
  }
  const parsed = new Date(raw.replace(' ', 'T'));
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function readLines(file) {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function inWindow(iso, from, to) {
  const at = Date.parse(iso);
  return Number.isFinite(at) && at >= from.getTime() && at <= to.getTime();
}

/** 条目名进 zip 前过一遍（会话/轨迹文件名是外部来的，别让怪字符把整包弄失败）。 */
function safeName(name) {
  return String(name).replace(/[^\w.\-]+/g, '_').slice(0, 80) || 'file';
}

function stampOf(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function collectExperience(from, to) {
  const file = experiencePath();
  const rows = readLines(file).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
  const hits = rows.filter((row) => inWindow(row.t, from, to));
  const picked = hits.length ? hits.slice(-MAX_EXPERIENCE) : rows.slice(-200);
  return { file, total: hits.length, picked, fallback: hits.length === 0 };
}

function collectSessions(from, to) {
  const dir = join(stateDir(), 'sessions');
  if (!existsSync(dir)) return { dir, files: [] };
  const since = from.getTime() - 3600_000;
  const files = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const file = join(dir, name);
    let stat;
    try { stat = statSync(file); } catch { continue; }
    if (stat.mtimeMs < since) continue;
    const lines = readLines(file);
    const touched = lines.some((line) => {
      try { return inWindow(JSON.parse(line).at, from, to); } catch { return false; }
    });
    if (!touched && stat.mtimeMs < from.getTime()) continue;
    files.push({ name, file, kept: lines.slice(-MAX_LINES_PER_FILE) });
    if (files.length >= MAX_FILES) break;
  }
  return { dir, files };
}

function collectTraces(from, to) {
  const dir = traceDir();
  if (!existsSync(dir)) return { dir, files: [] };
  const since = from.getTime() - 3600_000;
  const files = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const file = join(dir, name);
    let stat;
    try { stat = statSync(file); } catch { continue; }
    if (stat.mtimeMs < since) continue;
    const lines = readLines(file).filter((line) => {
      try { return inWindow(JSON.parse(line).ts, from, to); } catch { return false; }
    });
    if (!lines.length) continue;
    files.push({ name, file, kept: lines.slice(-MAX_LINES_PER_FILE) });
    if (files.length >= MAX_FILES) break;
  }
  return { dir, files };
}

/* ------------------------------------------------------------------ 用时（0.97.0） */

/** 一段时长写成「38 秒 / 2 分 35 秒 / 1 小时 5 分」（诊断页给人读，不给毫秒）。 */
export function fmtSpan(ms) {
  const raw = Number(ms);
  if (!Number.isFinite(raw)) return '?';
  const sec = Math.max(0, Math.round(raw / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rest = sec % 60;
  if (min < 60) return rest ? `${min} 分 ${rest} 秒` : `${min} 分`;
  const hour = Math.floor(min / 60);
  const tail = min % 60;
  return tail ? `${hour} 小时 ${tail} 分` : `${hour} 小时`;
}

/**
 * 会话里的一轮收尾（`{type:'summary'}`，0.97.0 起落盘）。
 *
 * 为什么读会话而不是只读经验回流：经验回流是**一次工具调用一行**，回答得了「哪个动作慢」，
 * 回答不了「这一轮一共多久、模型占多少」；`summary` 是每轮一行，两者合起来才能针对优化。
 */
function collectRuns(sessions, from, to) {
  const runs = [];
  for (const file of sessions.files) {
    for (const line of file.kept) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.type !== 'summary') continue;
      const at = typeof row.at === 'string' ? row.at : '';
      if (at && !inWindow(at, from, to)) continue;
      runs.push({
        at,
        session: file.name,
        ok: row.ok === true,
        stopped: row.stopped === true,
        steps: Number(row.steps) || 0,
        toolCalls: Number(row.toolCalls) || 0,
        elapsedMs: Math.max(0, Number(row.elapsedMs) || 0),
        toolMs: Math.max(0, Number(row.toolMs) || 0),
        modelMs: Math.max(0, Number(row.modelMs) || 0),
      });
    }
  }
  runs.sort((left, right) => String(left.at).localeCompare(String(right.at)));
  return runs;
}

/** 按「工具/动作」把经验回流里的耗时归堆（中位 / p90 / 最长都是给优化看的口径）。 */
function aggregateTools(rows) {
  const buckets = new Map();
  for (const row of rows) {
    const key = `${row?.tool || '?'}/${row?.action || '-'}`;
    const bucket = buckets.get(key) ?? {
      tool: String(row?.tool || '?'),
      action: String(row?.action || ''),
      n: 0,
      fail: 0,
      totalMs: 0,
      samples: [],
    };
    bucket.n += 1;
    if (row?.ok === false) bucket.fail += 1;
    const ms = Number(row?.ms);
    if (Number.isFinite(ms) && ms >= 0) {
      bucket.totalMs += ms;
      bucket.samples.push(ms);
    }
    buckets.set(key, bucket);
  }
  const percentile = (samples, p) => {
    if (!samples.length) return 0;
    const sorted = [...samples].sort((left, right) => left - right);
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  };
  return [...buckets.values()]
    .map((bucket) => ({
      tool: bucket.tool,
      action: bucket.action,
      n: bucket.n,
      fail: bucket.fail,
      totalMs: Math.round(bucket.totalMs),
      p50Ms: Math.round(percentile(bucket.samples, 50)),
      p90Ms: Math.round(percentile(bucket.samples, 90)),
      maxMs: Math.round(Math.max(0, ...bucket.samples)),
    }))
    .sort((left, right) => right.totalMs - left.totalMs);
}

/** 最慢的几次调用（「到底慢在哪一下」常常就看这几行）。 */
function slowestCalls(rows, limit = 8) {
  return rows
    .filter((row) => Number.isFinite(Number(row?.ms)))
    .slice()
    .sort((left, right) => Number(right.ms) - Number(left.ms))
    .slice(0, limit)
    .map((row) => ({
      at: String(row.t ?? ''),
      tool: String(row.tool ?? '?'),
      action: String(row.action ?? ''),
      ok: row.ok !== false,
      ms: Math.round(Number(row.ms)),
    }));
}

function readLock(file) {
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && 'token' in data) data.token = '<redacted>';
    return data;
  } catch {
    return { unreadable: true };
  }
}

/** 已配置的 ERP/HTTP 环境：它们的服务地址也要探一下（「环境本来就不通」最常见）。 */
function configuredEnvs() {
  try {
    return readEnvs().envs ?? [];
  } catch {
    return [];
  }
}

/** 当时在跑的见行进程（tasklist 在哪台 Windows 上都有；量不到就空着，不装）。 */
function collectProcesses() {
  const list = [];
  for (const image of ['SeeAct.exe', 'SeeActShell.exe']) {
    try {
      const run = spawnSync('tasklist.exe', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { timeout: 5000, windowsHide: true });
      const text = decodeConsole(run?.stdout).trim();
      if (!text) continue;
      // 没在跑的时候 tasklist 会打一行「信息: 没有运行的任务…」（GBK），别把这句话当进程写进包
      if (/没有运行的任务|No tasks are running|^信息|^INFO:/i.test(text)) continue;
      list.push(text);
    } catch {
      /* 量不到就算了，不是诊断包的硬依赖 */
    }
  }
  return list.join('\n');
}

/** 在资源管理器里定位这个 zip（客户拿到路径之后的一步，别让人自己翻目录）。 */
export function revealFile(file) {
  if (process.platform !== 'win32' || !existsSync(file)) return false;
  try {
    const child = spawn('explorer.exe', [`/select,${file}`], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * 打一份诊断包。
 *
 * @param {object} [options]
 * @param {string} [options.root]            安装目录（默认 installRoot()）
 * @param {string} [options.version]         版本号（默认读 package.json / 注入的 __SEEACT_VERSION__）
 * @param {Date|string} [options.since]      从几点起（`11:18` / ISO / Date）
 * @param {Date|string} [options.until]      到几点止（默认现在）
 * @param {number} [options.lastMinutes]     没给 since 时用「最近几分钟」，默认 30
 * @param {boolean} [options.sessions]       收不收会话 jsonl（默认收）
 * @param {string} [options.outDir]          落点（默认「文档\见行诊断」）
 * @param {object|false|undefined} [options.doctor]  false = 不跑体检；对象 = 现成 payload；不传 = 现跑
 * @param {number} [options.probeTimeoutMs]  体检里桌面探针的超时（默认 8000）
 * @param {object|false} [options.env]       环境快照：false = 不采；对象 = 现成的一份（默认现采）
 * @param {object[]} [options.envs]          要探的已配置环境（默认读 erp-envs.json）
 * @param {object} [options.envDeps]         注入环境的采集通道（`exec` / `probe`），台架用
 * @returns {Promise<{path:string,size:number,at:string,window:{from:string,to:string},counts:object,fallback:boolean}>}
 */
export async function buildSupportBundle(options = {}) {
  const root = options.root || installRoot();
  const version = options.version || readVersion(root);
  const now = options.now instanceof Date ? options.now : new Date();
  const until = parseMoment(options.until, now);
  let since = parseMoment(options.since, null);
  if (!since) since = new Date(until.getTime() - (Number(options.lastMinutes) > 0 ? Number(options.lastMinutes) : 30) * 60_000);
  if (since.getTime() > until.getTime()) throw new Error('--since 比 --until 还晚：时间窗是反的');
  if (until.getTime() - since.getTime() > MAX_WINDOW_MS) since = new Date(until.getTime() - MAX_WINDOW_MS);
  const from = since;
  const to = until;

  // 先读锁再跑体检：doctor 会顺手清掉死进程留下的锁，而**那把锁正是要诊断的证据**。
  const lock = {
    server: readLock(lockPath()),
    desktop: readLock(desktopLeasePath()),
  };
  const processes = collectProcesses();

  let doctor = options.doctor;
  if (doctor === undefined) {
    try {
      doctor = await collectDoctor({ root, version, probeTimeoutMs: Number(options.probeTimeoutMs) || 8000 });
    } catch (error) {
      doctor = { error: String(error?.message ?? error).slice(0, 200) };
    }
  }

  const exp = collectExperience(from, to);
  const sessions = options.sessions === false ? { dir: join(stateDir(), 'sessions'), files: [] } : collectSessions(from, to);
  const traces = collectTraces(from, to);
  // 环境（1.1.18）：2026-11-25 那轮 74 步 / 22 分 15 秒里，有 6 分 20 秒全在等一个早就崩掉重起的
  // K3Cloud 站点（w3wp 每 4 分钟 CLR20r3 一次），而包里没有一条证据能证明「它在我动手之前就坏了」。
  let env = options.env;
  if (env === undefined) {
    try {
      env = await collectEnv({
        from,
        to,
        now,
        texts: sessions.files.map((file) => file.kept.join('\n')),
        envs: Array.isArray(options.envs) ? options.envs : configuredEnvs(),
        deps: options.envDeps,
        timeoutMs: Number(options.envTimeoutMs) || undefined,
      });
    } catch (error) {
      // 采不到照常出包：诊断包不能因为探针失败就不出
      env = { at: now.toISOString(), errors: [`采环境失败：${String(error?.message ?? error).slice(0, 120)}`], probes: [], queues: { total: 0, busy: [] }, workers: [], crashes: {}, aspnet: null, sites: [] };
    }
  }
  // 用时（0.97.0，用户：「诊断包带上用时，到时候可以针对优化」）：
  //   runs  = 每轮一行（会话里的 `summary`，含「动作多久 / 模型多久」）
  //   tools = 每个「工具/动作」的耗时分布（经验回流里的 ms）
  const runs = collectRuns(sessions, from, to);
  const tools = aggregateTools(exp.picked);
  const slowest = slowestCalls(exp.picked);
  const timing = {
    at: now.toISOString(),
    window: { from: from.toISOString(), to: to.toISOString() },
    runs,
    tools,
    slowest,
    totals: {
      runs: runs.length,
      elapsedMs: runs.reduce((sum, run) => sum + run.elapsedMs, 0),
      toolMs: runs.reduce((sum, run) => sum + run.toolMs, 0),
      modelMs: runs.reduce((sum, run) => sum + run.modelMs, 0),
      calls: tools.reduce((sum, item) => sum + item.n, 0),
      callsFail: tools.reduce((sum, item) => sum + item.fail, 0),
      callMs: tools.reduce((sum, item) => sum + item.totalMs, 0),
    },
    note: 'runs 来自会话里的 summary 行（0.97.0 起落盘；人看审批卡 / 亲手接手的那段时间不算）；'
      + 'tools / slowest 来自经验回流（一次工具调用一行）。两端都量不到 ms 的调用不计入。',
  };

  const entries = [];
  const push = (name, data) => entries.push({ name, data: Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8') });

  if (doctor !== false) push('doctor.json', `${JSON.stringify(doctor ?? null, null, 2)}\n`);
  push('timing.json', `${JSON.stringify(timing, null, 2)}\n`);
  push('experience.jsonl', `${exp.picked.map((row) => JSON.stringify(row)).join('\n')}${exp.picked.length ? '\n' : ''}`);
  if (env !== false && env) push('env.json', `${JSON.stringify(env, null, 2)}\n`);
  for (const file of sessions.files) push(`sessions/${safeName(file.name)}`, `${file.kept.join('\n')}\n`);
  for (const file of traces.files) push(`traces/${safeName(file.name)}`, `${file.kept.join('\n')}\n`);
  push('lock.json', `${JSON.stringify(lock, null, 2)}\n`);
  if (processes) push('processes.txt', `${processes}\n`);
  push('meta.json', `${JSON.stringify({
    at: now.toISOString(),
    version,
    root,
    window: { from: from.toISOString(), to: to.toISOString() },
    counts: {
      experience: exp.total,
      sessions: sessions.files.length,
      traces: traces.files.length,
      runs: runs.length,
      env: summarizeEnv(env),
    },
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    stateDir: stateDir(),
    experienceFile: exp.file,
  }, null, 2)}\n`);

  // summary 放最前（人先看它），但它要列出真正进包的文件名 —— 所以最后写、再插到队头。
  const summary = renderSummary({
    version, root, from, to, doctor, exp, sessions, traces, lock, processes, timing, env,
    files: entries.map((entry) => entry.name),
  });
  entries.unshift({ name: 'summary.md', data: Buffer.from(summary, 'utf8') });

  // 兜底：超过上限时，先丢会话、再丢 trace（体检与经验最值钱）
  let total = entries.reduce((sum, entry) => sum + entry.data.length, 0);
  for (const prefix of ['sessions/', 'traces/']) {
    while (total > MAX_BUNDLE_BYTES) {
      const index = entries.findIndex((entry) => entry.name.startsWith(prefix) && entry.name !== `${prefix}`);
      if (index < 0) break;
      total -= entries[index].data.length;
      entries.splice(index, 1);
    }
  }

  const outDir = options.outDir || defaultSupportDir();
  mkdirSync(outDir, { recursive: true });
  let file = join(outDir, `见行诊断-${stampOf(now)}.zip`);
  for (let i = 2; existsSync(file) && i < 100; i += 1) file = join(outDir, `见行诊断-${stampOf(now)}-${i}.zip`);
  const buffer = writeZip(entries);
  writeFileSync(file, buffer);

  return {
    path: file,
    size: buffer.length,
    at: now.toISOString(),
    window: { from: from.toISOString(), to: to.toISOString() },
    counts: {
      experience: exp.total,
      sessions: sessions.files.length,
      traces: traces.files.length,
      runs: runs.length,
      env: summarizeEnv(env),
    },
    // 环境（1.1.18）：CLI 文本模式直接报「站点几个不通、崩了几次」，不用人再翻 env.json。
    env: summarizeEnv(env),
    // 用时（0.97.0）：CLI 的 `support` 文本模式直接把这几个数读出来，不用自己再算一遍。
    timing: {
      runs: runs.length,
      elapsedMs: timing.totals.elapsedMs,
      toolMs: timing.totals.toolMs,
      modelMs: timing.totals.modelMs,
      calls: timing.totals.calls,
      callMs: timing.totals.callMs,
      slowestTool: tools[0] ? { name: `${tools[0].tool}/${tools[0].action || '-'}`, p50Ms: tools[0].p50Ms, maxMs: tools[0].maxMs, n: tools[0].n } : null,
    },
    fallback: exp.fallback,
  };
}

/** 读版本：源码读 package.json，SEA 用构建时注入的 `__SEEACT_VERSION__`。 */
function readVersion(root) {
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  } catch {
    return typeof __SEEACT_VERSION__ === 'string' ? __SEEACT_VERSION__ : '0.0.0';
  }
}

function fmt(date) {
  return new Date(date).toLocaleString('zh-CN', { hour12: false });
}

/** `summary.md`：客户/支持先看这一页，再看 jsonl。 */
function renderSummary({ version, root, from, to, doctor, exp, sessions, traces, lock, processes, timing, env, files = [] }) {
  const lines = [];
  const p = (text = '') => lines.push(text);
  const fails = exp.picked.filter((row) => row?.ok === false);
  const machine = [process.env.COMPUTERNAME, process.env.USERNAME].filter(Boolean).join(' / ');
  p('# 见行诊断包');
  p();
  p(`- 生成时间：${fmt(new Date())}`);
  p(`- 时间窗：${fmt(from)} → ${fmt(to)}${exp.fallback ? '（窗口内没有记录，附最近 200 条）' : ''}`);
  p(`- 版本：${version}${doctor?.dist ? '（分发版）' : ''}`);
  p(`- 安装目录：${root}`);
  if (machine) p(`- 机器：${machine} / ${process.platform} ${process.arch}`);
  p();
  p('## 体检');
  if (!doctor) {
    p('- 没跑体检（只看这次的工具日志）');
  } else if (doctor.error) {
    p(`- 体检没跑成：${doctor.error}`);
  } else {
    p(`- 阻塞：${(doctor.blocking || []).length ? doctor.blocking.join('；') : '无'}`);
    for (const warning of doctor.warnings || []) p(`- 警告：${warning}`);
    const license = doctor.license;
    if (license) {
      p(`- 授权：${license.state === 'licensed' ? `已注册${license.message ? ` · ${license.message}` : ''}` : license.state === 'trial' ? `试用中 · 剩余 ${license.daysLeft ?? '?'} 天` : license.state === 'expired' ? '已到期' : license.state}${license.machine ? ` · 机器码 ${license.machine}` : ''}`);
    }
    const probe = doctor.probe;
    if (probe && typeof probe.uiaWindows === 'number' && typeof probe.windowHandles === 'number') {
      p(`- 桌面：UIA ${probe.uiaWindows} 个顶层窗口 · 系统 ${probe.windowHandles} 个带主窗口的进程 · 缩放 ${Math.round((probe.displayScale || 0) * 100)}% · 锁屏 ${probe.locked ? '是' : '否'}`);
    }
    const server = doctor.mcp?.lock;
    if (server) p(`- 引擎：pid ${server.pid} · v${server.version} · ${server.toolset || 'core'} 档`);
    if (doctor.mcp?.bridge) p(`- 桥：${doctor.mcp.bridge.ok ? '健康' : `不答（${doctor.mcp.bridge.error || '未知'}）`}`);
  }
  p();
  // 环境（1.1.18）：排在「体检」后面 —— 体检说的是见行自己好不好，这一节说的是**目标机器能不能干活**。
  for (const line of renderEnv(env, { now: new Date() })) p(line);
  p('## 这段时间发生了什么');
  p(`- 工具调用：${exp.total} 条窗口内记录（包内 ${exp.picked.length} 条）`);
  p(`- 会话：${sessions.files.length ? `${sessions.files.length} 份（每份最后 ${MAX_LINES_PER_FILE} 行）` : '0 份（这段时间没碰会话；要连更早的一起看就加 --since 11:18）'}`);
  p(`- trace：${traces.files.length ? `${traces.files.length} 份（每份最后 ${MAX_LINES_PER_FILE} 行）` : '0 份'}`);
  if (lock.server) p(`- 引擎锁：pid ${lock.server.pid ?? '?'} · v${lock.server.version ?? '?'} · ${lock.server.toolset ?? '?'}（token 已打掉）`);
  if (lock.desktop) p(`- 桌面租约：pid ${lock.desktop.pid ?? '?'} · ${lock.desktop.owner ?? '?'}${lock.desktop.tool ? ` · ${lock.desktop.tool}/${lock.desktop.action || ''}` : ''}`);
  if (processes) p(`- 进程：\n\`\`\`\n${processes}\n\`\`\``);
  p();
  // 用时（0.97.0）：用户要拿这一节针对优化 —— 先给「每轮多久、动作 vs 模型」，再给「哪个动作慢」。
  p('## 用时');
  if (!timing || (!timing.runs.length && !timing.tools.length)) {
    p('- 这段时间没有可用的用时记录（会话里没有 `summary` 行、经验回流里也没有耗时）。');
  } else {
    if (timing.runs.length) {
      p(`- 跑完的轮次：${timing.runs.length} 轮 · 合计 ${fmtSpan(timing.totals.elapsedMs)}（动作 ${fmtSpan(timing.totals.toolMs)} / 模型与传输 ${fmtSpan(timing.totals.modelMs)}）`);
      for (const run of timing.runs.slice(-10)) {
        p(`  - ${run.at ? fmt(run.at) : '?'} · ${run.steps} 步 · ${run.toolCalls} 次动作 · 用时 ${fmtSpan(run.elapsedMs)}（动作 ${fmtSpan(run.toolMs)} / 模型 ${fmtSpan(run.modelMs)}）· ${run.stopped ? '已停止' : run.ok ? '完成' : '没做完'}${run.session ? ` · ${run.session}` : ''}`);
      }
      if (timing.runs.length > 10) p('- （只列最近 10 轮；全在 `timing.json` 的 `runs` 里）');
    } else {
      p('- 跑完的轮次：会话里没有 `summary` 行（0.97.0 起才落盘，老会话只有下面的工具耗时）');
    }
    if (timing.tools.length) {
      p(`- 工具耗时：${timing.totals.calls} 次调用，其中失败 ${timing.totals.callsFail} 次`);
      for (const item of timing.tools.slice(0, 8)) {
        p(`  - ${item.tool}/${item.action || '-'} · ${item.n} 次${item.fail ? `（失败 ${item.fail}）` : ''} · 合计 ${fmtSpan(item.totalMs)} · 中位 ${fmtSpan(item.p50Ms)} · p90 ${fmtSpan(item.p90Ms)} · 最长 ${fmtSpan(item.maxMs)}`);
      }
      if (timing.tools.length > 8) p('- （只列最费时的 8 类；全在 `timing.json` 的 `tools` 里）');
      if (timing.slowest.length) {
        p('- 最慢的几次：');
        for (const item of timing.slowest.slice(0, 5)) {
          p(`  - ${item.at ? fmt(item.at) : '?'} · ${item.tool}/${item.action || '-'} · ${fmtSpan(item.ms)}${item.ok ? '' : ' · 失败'}`);
        }
      }
    }
    p('- 怎么用：慢在「动作」看那一类的中位 / p90（一次点击、一次等各有一份固定开销）；慢在「模型与传输」就往步数、上下文和重试上找。');
  }
  p();
  p('## 窗口内的失败');
  if (!fails.length) {
    p('- 这段时间没有失败记录。');
  } else {
    for (const row of fails.slice(-40)) {
      p(`- ${fmt(row.t)} · ${row.tool}/${row.action} · ${row.code || '?'} · ${row.ms ?? '?'} ms`);
    }
    if (fails.length > 40) p(`- （只列最近 40 条；另外 ${fails.length - 40} 条全在 experience.jsonl 里）`);
  }
  p();
  p('## 隐私');
  p('- 不含 secrets.json / license.key / agent.json 里的 key；锁里的 token 已换成 `<redacted>`。');
  p('- 会话 jsonl 和窗口标题里可能有业务数据；发出去之前自己看一眼，不放心就重跑一次加 `--no-sessions`。');
  p();
  p('## 这一份包里');
  p(`- summary.md（这一页）`);
  for (const name of files) p(`- ${name}`);
  p();
  p('## 包里有什么');
  p('```');
  p('summary.md        这一份');
  p('doctor.json       体检原样（版本 / 授权 / 引擎 / 桌面 / 认字件 / 阻塞与警告）');
  p('timing.json       用时（每轮多久、动作 vs 模型、每个工具/动作的中位与最慢几次）');
  p('env.json          环境（站点可达性 / IIS 请求队列 / 进程崩溃 / 编译目录 / 站点日志新鲜度）');
  p('experience.jsonl  窗口内的工具调用（工具·动作·成败·失败码·耗时）');
  p('sessions/         窗口内碰过的会话（每份最后 400 行）');
  p('traces/           审计 trace 的窗口内片段（不含打字正文）');
  p('lock.json         引擎锁 + 桌面租约（token 已打掉）');
  p('processes.txt     当时在跑的 SeeAct 进程（量不到就没有这个文件）');
  p('meta.json         版本 / 状态目录 / 计数（给程序读）');
  p('```');
  return `${lines.join('\n')}\n`;
}
