/**
 * support-env.mjs —— 诊断包的「环境」一节（1.1.18）。
 *
 * 为什么要有（2026-11-25 诊断包 20261125-094921）：那一轮 74 步 / 22 分 15 秒没做完，
 * 包里能看到的只有「哪个动作慢、哪一步失败」，看不到**机器上真正的病灶** ——
 * K3Cloud 的 w3wp 每 4 分钟崩一次（CLR20r3 · Kingdee.BOS.Web · System.AccessViolationException），
 * 应用池请求队列里挂着 9 个请求、worker 的 CPU 却是 0。这些都得人一条条敲 netsh 和事件查看器
 * 才看得见，而它们恰恰解释了「为什么那 6 分钟全在等 HTTP」。
 *
 * 口径（写死，别在别处放开）：
 *   · **只读**：`netsh http show servicestate`、一段 PowerShell（进程性能 / 应用日志 / 编译目录时间）、
 *     对**会话里出现过的 http(s) 地址**各做一次 GET（4 秒超时、不带凭据、不跟登录）；
 *   · **量不到就写「量不到」**，绝不抛 —— 诊断包不能因为探针失败就出不来；
 *   · 探测只发 GET，不读 secrets.json；地址里的 userinfo（user:pass@）先打掉再探。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 探针超时：一个地址最多等多久（并行探，所以总时长≈这一个）。 */
export const ENV_PROBE_TIMEOUT_MS = 4000;
/** 最多探几个地址（会话里出现的 + 已配置环境，按出现次数取前几个）。 */
export const ENV_URL_LIMIT = 6;
/** 崩溃事件最多留几条（24 小时内）。 */
const MAX_CRASH_EVENTS = 120;

/**
 * 解原生程序的输出。**不能一律按 GBK**：本机实测 `netsh` 打的是 UTF-8（控制台代码页 65001），
 * 按 gb18030 读会把「请求队列名称」变成「璇锋眰闃熷垪鍚嶇О」。UTF-8 是自校验编码，先严格试它、
 * 不合法再退 gb18030 —— 两个方向都能覆盖。
 */
export function decodeConsole(buffer) {
  if (!buffer || !buffer.length) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buffer);
    } catch {
      return Buffer.from(buffer).toString('utf8');
    }
  }
}

function runCapture(file, args, timeoutMs = 8000) {
  try {
    const run = spawnSync(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    return {
      ok: run?.status === 0,
      status: Number.isFinite(run?.status) ? run.status : null,
      text: decodeConsole(run?.stdout).trim(),
      error: run?.error ? String(run.error.message) : '',
    };
  } catch (error) {
    return { ok: false, status: null, text: '', error: String(error?.message ?? error) };
  }
}

/* ---------------------------------------------------------------- 网址 */

/**
 * 从会话正文里捞 http(s) 地址（那篇会话里 `Invoke-WebRequest 'http://127.0.0.1/K3Cloud/'`
 * 就藏在一行 shell 参数里，这是唯一能自动知道「这轮到底在等哪个网站」的线索）。
 */
export function harvestUrls({ texts = [], envs = [] } = {}) {
  const seen = new Map();
  const bump = (url, from) => {
    const clean = String(url).replace(/[.,;:，。；、）)\]】"'<>]+$/, '');
    if (!clean || clean.length > 300) return;
    if (!/^https?:\/\//i.test(clean)) return;
    if (/\/\/[^/]*@/.test(clean)) return; // 带 userinfo 的不探（凭据不进包）
    const key = clean.replace(/\/+$/, '').toLowerCase();
    const row = seen.get(key) ?? { url: clean.replace(/\/+$/, ''), from, count: 0 };
    row.count += 1;
    seen.set(key, row);
  };
  for (const env of envs) {
    const url = String(env?.serverUrl ?? env?.baseUrl ?? '').trim();
    if (url) bump(url, `环境 ${env?.code ?? '?'}`);
  }
  for (const text of texts) {
    for (const match of String(text ?? '').matchAll(/https?:\/\/[^\s"'`<>\\)\]}]+/gi)) bump(match[0], '会话');
  }
  const rows = [...seen.values()].sort((left, right) => {
    const leftEnv = left.from.startsWith('环境') ? 1 : 0;
    const rightEnv = right.from.startsWith('环境') ? 1 : 0;
    if (leftEnv !== rightEnv) return rightEnv - leftEnv;
    return right.count - left.count;
  });
  return rows.slice(0, ENV_URL_LIMIT);
}

/** 单个地址探一次：GET、4 秒超时、跟随跳转、不带任何凭据。 */
export async function fetchProbe(url, timeoutMs = ENV_PROBE_TIMEOUT_MS) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'SeeAct-support/1' },
    });
    // 5xx 算「不通」：连得上但服务端在报错，和「没人处理」一样干不了活
    return { url, ok: true, status: response.status, ms: Date.now() - started, timeout: false, bad: response.status >= 500 };
  } catch (error) {
    const ms = Date.now() - started;
    const name = String(error?.name ?? '');
    const timedOut = name === 'TimeoutError' || name === 'AbortError' || /aborted|timeout/i.test(String(error?.message ?? ''));
    return {
      url,
      ok: false,
      status: null,
      ms,
      timeout: timedOut,
      bad: true,
      error: timedOut ? `超时（${Math.round(timeoutMs / 1000)} 秒没响应）` : String(error?.message ?? error).slice(0, 120),
    };
  }
}

/* ---------------------------------------------------------------- IIS */

/**
 * 解 `netsh http show servicestate view=requestq`：每个请求队列挂了几单、挂了多久、归哪个 worker。
 * 这就是「站点看起来活着、其实一单也没处理」的现场。
 *
 * 标签有中英两套（中文 Windows 和英文 Windows 各打各的），都得认 —— 本机实测是：
 * `请求队列名称:` / `活动请求:` / `排队的请求:` / `排队请求的最大期限: 80s`。
 */
export function parseServiceState(text) {
  const source = String(text ?? '');
  // 只按**顶格**的队列名切分：队列正文里还有一行缩进的同名行（`URL 组` 那段），切了会出现重复条目
  const parts = source.split(/^(?:Request queue name|请求队列名称)\s*[:：]\s*/m).slice(1);
  const queues = [];
  for (const part of parts) {
    const lines = part.split(/\r?\n/);
    const name = String(lines[0] ?? '').trim();
    if (!name) continue;
    const num = (re) => {
      const match = part.match(re);
      return match ? Number(match[1]) : null;
    };
    queues.push({
      name,
      state: (part.match(/^\s*(?:State|状态)\s*[:：]\s*(\S+)/m) ?? [])[1] ?? null,
      active: num(/(?:Active requests|活动请求)\s*[:：]\s*(\d+)/),
      queued: num(/(?:Queued requests|排队的请求)\s*[:：]\s*(\d+)/),
      maxQueuedAgeS: num(/(?:Max queued request age|排队请求的最大期限)\s*[:：]\s*(\d+)\s*s/i),
      workers: [...part.matchAll(/^\s*ID\s*[:：]\s*(\d+)\s*,\s*(?:image|图像|映像)\s*[:：]/gim)].map((match) => Number(match[1])),
    });
  }
  return { total: queues.length, queues };
}

/** PowerShell 拉回来的 worker 性能数据（pid / CPU / 线程 / 工作集）。 */
export function parseWorkers(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => ({
      name: String(row?.name ?? 'w3wp'),
      pid: Number(row?.pid) || 0,
      cpu: Number(row?.cpu) || 0,
      threads: Number(row?.threads) || 0,
      wsMB: Number(row?.wsMB) || 0,
    }))
    .filter((row) => row.pid > 0)
    .sort((left, right) => right.wsMB - left.wsMB);
}

/* ---------------------------------------------------------------- 崩溃 */

/** `.NET` 的 `ToString('o')` 给 7 位小数（`...10.5822972+08:00`），收敛成 3 位再交给 Date.parse。 */
export function iso(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  const normalized = raw.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : raw;
}

/**
 * 解应用日志里的 WER 报告。正文是中文的，但 `P1:`…`P9:` 这套标签是稳定的：
 * P1=程序名 P2=版本 P4=出错模块 P5=模块版本 P7=异常代码（APPCRASH）P9=异常类型（CLR20r3）。
 * 本机实测两类都会出现，所以「异常」这一列要能同时装下 `0xc0000005` 和 `System.AccessViolationException`。
 */
export function parseWerCrashes(events) {
  const rows = [];
  for (const event of Array.isArray(events) ? events : []) {
    const msg = String(event?.msg ?? event?.message ?? '');
    if (!msg) continue;
    const fields = {};
    for (const match of msg.matchAll(/^\s*P(\d+):\s*(.*)$/gm)) {
      const value = match[2].trim();
      if (/^P\d+\s*:/.test(value)) continue; // 换行被吃掉时会把下一段标签塞进来
      fields[Number(match[1])] = value.slice(0, 80);
    }
    const app = String(fields[1] ?? '');
    if (!/\.exe$/i.test(app)) continue; // 「StoreAgentScanForUpdatesFailure0」这类不是进程崩溃
    const eventName = (msg.match(/(?:事件名称|Event Name)\s*[:：]\s*(\S+)/) ?? [])[1] ?? null;
    const p9 = fields[9] ?? null;
    const typed = p9 && /[A-Za-z_][\w`]*\.[\w.`+]+/.test(p9) ? p9 : null; // 只有 CLR 那种类型名才算「异常类型」
    rows.push({
      at: iso(event?.at),
      app,
      appVersion: fields[2] ?? null,
      module: fields[4] ?? null,
      moduleVersion: fields[5] ?? null,
      code: fields[7] ?? null,
      exception: typed,
      eventName,
    });
  }
  rows.sort((left, right) => String(left.at).localeCompare(String(right.at)));
  return rows;
}

/** 一小时内几次、平均隔多久（「每 4 分钟崩一次」比一个总数更能说明它在反复重启）。 */
export function crashRhythm(rows) {
  const times = (Array.isArray(rows) ? rows : [])
    .map((row) => Date.parse(row?.at))
    .filter((ms) => Number.isFinite(ms))
    .sort((left, right) => left - right);
  if (times.length < 3) return { n: times.length, medianGapS: null };
  const gaps = [];
  for (let i = 1; i < times.length; i += 1) gaps.push((times[i] - times[i - 1]) / 1000);
  gaps.sort((left, right) => left - right);
  return { n: times.length, medianGapS: Math.round(gaps[Math.floor(gaps.length / 2)]) };
}

/* ---------------------------------------------------------------- 应用域 / 日志 */

/**
 * ASP.NET 临时编译目录最近一次写入：还在动 = 正在编译（该等），不动 = 卡死（别等）。
 * 返回数组（按最后写入倒序）—— 一台机器上常有多个应用域各有一个临时目录，
 * 只报「最新的那个」会让人误以为坏掉的那个正在编译。
 */
export function parseAspnet(rows) {
  if (!Array.isArray(rows)) return [];
  const list = [];
  for (const row of rows) {
    const at = Date.parse(iso(row?.at));
    if (!Number.isFinite(at)) continue;
    list.push({ dir: String(row?.dir ?? ''), name: String(row?.name ?? ''), at: new Date(at).toISOString() });
  }
  return list.sort((left, right) => Date.parse(right.at) - Date.parse(left.at));
}

/**
 * 从 IIS 的 applicationHost.config 里认出**每个应用**（站点下的 application，不是一个站点一条）：
 * 名称 / 应用池 / 物理路径 / 本机访问地址。非管理员也读得到这份文件。
 *
 * 为什么要到「应用」这一级：本机实测 K3Cloud 不是独立站点，而是 Default Web Site 下的
 * `/K3Cloud`、`/K3CloudApp` 两个应用 —— 只探站点根（`http://127.0.0.1/` 回 200）会得出
 * 「站点是好的」这个错误结论，而真正卡死的是 `/K3Cloud` 那个应用域。
 */
export function parseSites(configText) {
  const expand = (path) => String(path ?? '').replace(/%(\w+)%/g, (all, name) => process.env[name] ?? all);
  const apps = [];
  for (const block of String(configText ?? '').matchAll(/<site\b[\s\S]*?<\/site>/g)) {
    const body = block[0];
    const site = (body.match(/<site\b[^>]*\bname="([^"]+)"/) ?? [])[1];
    if (!site) continue;
    const bases = [];
    for (const binding of body.matchAll(/<binding\b[^>]*\bprotocol="(http|https)"[^>]*\bbindingInformation="([^"]*)"/g)) {
      const protocol = binding[1];
      const port = (binding[2].match(/:(\d+):/) ?? [])[1] ?? (protocol === 'https' ? '443' : '80');
      const base = `${protocol}://127.0.0.1${port === (protocol === 'https' ? '443' : '80') ? '' : `:${port}`}`;
      if (!bases.includes(base)) bases.push(base);
    }
    for (const app of body.matchAll(/<application\b([^>]*)>([\s\S]*?)<\/application>/g)) {
      const attrs = app[1];
      const rawPath = (attrs.match(/\bpath="([^"]*)"/) ?? [])[1] ?? '/';
      const clean = rawPath === '/' ? '/' : `/${rawPath.replace(/^\/+|\/+$/g, '')}`;
      const physicalPath = (app[2].match(/<virtualDirectory\b[^>]*\bphysicalPath="([^"]+)"/) ?? [])[1];
      if (!physicalPath) continue;
      apps.push({
        site,
        appPool: (attrs.match(/\bapplicationPool="([^"]*)"/) ?? [])[1] ?? null,
        path: clean,
        name: clean === '/' ? site : `${site}${clean}`,
        physicalPath: expand(physicalPath).replace(/&quot;/g, '"'),
        urls: bases.map((base) => `${base}${clean === '/' ? '/' : `${clean}/`}`),
      });
    }
  }
  return apps;
}

/** 站点自己的日志最后写到几点：停写了多久，和「应用域卡在启动」是一对证据。 */
export function newestLogWrite(logDir) {
  if (!logDir || !existsSync(logDir)) return null;
  let newest = 0;
  const walk = (dir, depth) => {
    let names;
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of names) {
      const full = join(dir, entry.name);
      try {
        if (entry.isDirectory()) {
          if (depth > 1) continue;
          walk(full, depth + 1);
          continue;
        }
        const stat = statSync(full);
        if (stat.mtimeMs > newest) newest = stat.mtimeMs;
      } catch {
        /* 单个文件读不到不影响结论 */
      }
    }
  };
  walk(logDir, 0);
  return newest || null;
}

/* ---------------------------------------------------------------- 采集 */

const PS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$out = [ordered]@{ workers = @(); crashes = @(); aspnet = @() }
$out.workers = @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process |
  Where-Object { $_.Name -like 'w3wp*' } |
  ForEach-Object { [ordered]@{ name = $_.Name; pid = [int]$_.IDProcess; cpu = [int]$_.PercentProcessorTime; threads = [int]$_.ThreadCount; wsMB = [int]([math]::Round($_.WorkingSet / 1MB)) } })
$since = (Get-Date).AddHours(-24)
$out.crashes = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = 'Windows Error Reporting'; StartTime = $since } -MaxEvents ${MAX_CRASH_EVENTS} |
  ForEach-Object { [ordered]@{ at = $_.TimeCreated.ToString('o'); msg = [string]$_.Message } })
foreach ($t in @("$env:WINDIR\\Microsoft.NET\\Framework64\\v4.0.30319\\Temporary ASP.NET Files", "$env:WINDIR\\Microsoft.NET\\Framework\\v4.0.30319\\Temporary ASP.NET Files")) {
  if (Test-Path $t) {
    $newest = Get-ChildItem $t -Directory | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($newest) { $out.aspnet += [ordered]@{ dir = $t; name = $newest.Name; at = $newest.LastWriteTime.ToString('o') } }
  }
}
$out | ConvertTo-Json -Depth 6 -Compress
`;

/** 跑那段 PowerShell（-EncodedCommand：脚本里的引号、中文都不用转义，最长也安全）。 */
export function runEnvPowershell(script = PS_SCRIPT, timeoutMs = 15000) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const run = runCapture('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], timeoutMs);
  if (!run.ok) return { ok: false, error: run.error || `powershell 退出码 ${run.status}`, workers: [], crashes: [], aspnet: [] };
  const text = run.text.replace(/^\uFEFF/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, error: 'powershell 没吐 JSON', workers: [], crashes: [], aspnet: [] };
  try {
    const doc = JSON.parse(text.slice(start, end + 1));
    return { ok: true, workers: doc?.workers ?? [], crashes: doc?.crashes ?? [], aspnet: doc?.aspnet ?? [] };
  } catch (error) {
    return { ok: false, error: `powershell 的 JSON 解不开：${String(error?.message ?? error).slice(0, 80)}`, workers: [], crashes: [], aspnet: [] };
  }
}

function iisConfigPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return join(root, 'System32', 'inetsrv', 'config', 'applicationHost.config');
}

/**
 * 采一节「环境」。
 *
 * @param {object} [options]
 * @param {Date} [options.from]  时间窗起（崩溃按它数「窗口内」）
 * @param {Date} [options.to]    时间窗止
 * @param {string[]} [options.texts]   会话正文（捞地址用）
 * @param {object[]} [options.envs]    已配置的环境（ERP 等，取 serverUrl）
 * @param {Date} [options.now]
 * @param {number} [options.timeoutMs] 单个地址的探测超时
 * @param {object} [options.deps]      注入（exec / probe），台架用，生产别传
 */
export async function collectEnv(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const from = options.from instanceof Date ? options.from : new Date(now.getTime() - 30 * 60_000);
  const to = options.to instanceof Date ? options.to : now;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : ENV_PROBE_TIMEOUT_MS;
  const deps = options.deps ?? {};
  const exec = typeof deps.exec === 'function' ? deps.exec : runCapture;
  const powershell = typeof deps.powershell === 'function' ? deps.powershell : runEnvPowershell;
  const probe = typeof deps.probe === 'function' ? deps.probe : fetchProbe;
  const readIisConfig = typeof deps.iisConfig === 'function' ? deps.iisConfig : () => readFileSync(iisConfigPath(), 'utf8');

  const env = {
    at: now.toISOString(),
    platform: process.platform,
    window: { from: from.toISOString(), to: to.toISOString() },
    urls: [],
    probes: [],
    queues: { total: 0, busy: [] },
    workers: [],
    crashes: { inWindow: 0, total24h: 0, byApp: [], latest: null },
    aspnet: [],
    sites: [],
    errors: [],
  };
  if (process.platform !== 'win32') {
    env.errors.push('非 Windows：IIS / 崩溃 / 编译目录都不采');
    return env;
  }

  /* ① 站点配置先读：它既给探测地址（本机 IIS 的每个站点），也给日志新鲜度 */
  let sites = [];
  try {
    sites = parseSites(readIisConfig()).slice(0, 8);
  } catch (error) {
    env.errors.push(`站点配置读不到：${String(error?.message ?? error).slice(0, 80)}`);
  }

  /* ② 探哪些地址：会话里出现的 → 已配置环境 → 本机 IIS 站点（按这个顺序占名额，去重） */
  const candidates = [];
  const addCandidate = (url, from, site) => {
    const clean = String(url ?? '').replace(/\/+$/, '');
    if (!clean) return;
    if (candidates.some((row) => row.url.toLowerCase() === clean.toLowerCase())) return;
    candidates.push({ url: clean, from, site: site ?? null });
  };
  try {
    for (const row of harvestUrls({ texts: options.texts ?? [], envs: options.envs ?? [] })) addCandidate(row.url, row.from);
  } catch (error) {
    env.errors.push(`捞地址失败：${String(error?.message ?? error).slice(0, 80)}`);
  }
  for (const site of sites) {
    // 每个应用探一个地址就够了，优先 http：https 在自签证书的机器上只会给出一堆「证书不对」的噪音
    const url = (site.urls ?? []).find((row) => row.startsWith('http://')) ?? (site.urls ?? [])[0];
    if (url) addCandidate(url, `站点 ${site.name}`, site.name);
  }
  env.urls = candidates.slice(0, ENV_URL_LIMIT);
  if (env.urls.length) {
    try {
      const rows = await Promise.all(env.urls.map((row) => probe(row.url, timeoutMs)));
      env.probes = rows.map((row, index) => ({ ...row, from: env.urls[index].from, site: env.urls[index].site }));
    } catch (error) {
      env.errors.push(`探测地址失败：${String(error?.message ?? error).slice(0, 80)}`);
    }
  }

  /* ② IIS 请求队列 */
  try {
    const run = exec('netsh.exe', ['http', 'show', 'servicestate', 'view=requestq'], 8000);
    if (run?.ok || run?.text) {
      const parsed = parseServiceState(run.text);
      env.queues = {
        total: parsed.total,
        busy: parsed.queues.filter((queue) => (queue.active ?? 0) > 0 || (queue.queued ?? 0) > 0),
      };
    } else {
      env.errors.push(`netsh 量不到：${run?.error || '没输出'}`);
    }
  } catch (error) {
    env.errors.push(`netsh 失败：${String(error?.message ?? error).slice(0, 80)}`);
  }

  /* ③ worker 性能 / 崩溃 / 编译目录（一段 PowerShell） */
  try {
    const run = powershell(undefined, 15000);
    if (run.ok) {
      env.workers = parseWorkers(run.workers);
      const crashes = parseWerCrashes(run.crashes);
      const inWindow = crashes.filter((row) => {
        const at = Date.parse(row.at);
        return Number.isFinite(at) && at >= from.getTime() && at <= to.getTime();
      });
      env.crashes = {
        inWindow: inWindow.length,
        total24h: crashes.length,
        rhythm: crashRhythm(inWindow),
        byApp: summarizeByApp(inWindow),
        latest: crashes.length ? crashes[crashes.length - 1] : null,
        // 只在窗口内一条都没有时，补上「近 24 小时最近一次」—— 不然一个总量看不出是几点的
        recent: crashes.slice(-5),
      };
      env.aspnet = parseAspnet(run.aspnet);
    } else {
      env.errors.push(`崩溃/进程性能量不到：${run.error}`);
      // 量不到就写「量不到」，别渲染成「一次都没崩」——那是两句完全相反的话
      env.crashes = { inWindow: null, total24h: null, byApp: [], latest: null, recent: [], unknown: true };
    }
  } catch (error) {
    env.errors.push(`PowerShell 失败：${String(error?.message ?? error).slice(0, 80)}`);
  }

  /* ④ 站点自己的日志新鲜度 */
  for (const site of sites) {
    const logDir = join(site.physicalPath, 'App_Data', 'Log');
    const lastWrite = newestLogWrite(logDir);
    env.sites.push({
      name: site.name,
      physicalPath: site.physicalPath,
      logDir: existsSync(logDir) ? logDir : null,
      logLastWrite: lastWrite ? new Date(lastWrite).toISOString() : null,
      logAgeMs: lastWrite ? Math.max(0, now.getTime() - lastWrite) : null,
    });
  }

  return env;
}

function summarizeByApp(rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const bucket = map.get(row.app) ?? { app: row.app, n: 0, module: row.module ?? null, exception: row.exception ?? null, code: row.code ?? null, latest: row.at, times: [] };
    bucket.n += 1;
    bucket.module = row.module ?? bucket.module;
    bucket.exception = row.exception ?? bucket.exception;
    bucket.code = row.code ?? bucket.code;
    bucket.times.push(row.at);
    if (String(row.at) > String(bucket.latest)) bucket.latest = row.at;
    map.set(row.app, bucket);
  }
  // 节奏按进程各算各的：整窗口混算会被「Edge 更新程序每 20 秒崩一次」带成一句废话
  return [...map.values()]
    .map((bucket) => {
      const { times, ...rest } = bucket;
      return { ...rest, rhythm: crashRhythm(times.map((at) => ({ at }))) };
    })
    .sort((left, right) => right.n - left.n);
}

/* ---------------------------------------------------------------- 给人看 */

function clock(iso) {
  const ms = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(ms)) return '?';
  const date = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function since(iso, now = new Date()) {
  const ms = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(ms)) return '?';
  const sec = Math.max(0, Math.round((now.getTime() - ms) / 1000));
  if (sec < 90) return `${sec} 秒前`;
  const min = Math.round(sec / 60);
  if (min < 90) return `${min} 分钟前`;
  return `${Math.round(min / 60)} 小时前`;
}

function fmtSpanShort(ms) {
  const sec = Math.max(0, Math.round(Number(ms) / 1000));
  if (sec < 1) return '<1 秒';
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分`;
  return `${Math.floor(min / 60)} 小时`;
}

/** 「每 4 分钟一次」用（比 fmtSpanShort 少一点缩写歧义）。 */
function fmtEvery(ms) {
  const sec = Math.max(0, Math.round(Number(ms) / 1000));
  if (sec < 90) return `${Math.max(1, sec)} 秒`;
  const min = Math.round(sec / 60);
  if (min < 90) return `${min} 分钟`;
  return `${Math.round(min / 60)} 小时`;
}

/** 给 CLI / meta 一句话结论（不渲染长文本）。 */
export function summarizeEnv(env) {
  if (!env || env === false) return null;
  const probes = Array.isArray(env.probes) ? env.probes : [];
  const down = probes.filter((row) => row.bad ?? !row.ok);
  const busy = env.queues?.busy?.length ?? 0;
  // 崩溃只报 worker 那类：本机实测 2 小时里 Edge 更新程序崩了 75 次，会把 w3wp 盖掉
  const byApp = env.crashes?.byApp ?? [];
  const worker = byApp.find((row) => /w3wp|wasw3wp/i.test(String(row?.app ?? ''))) ?? null;
  return {
    probes: probes.length,
    probesDown: down.length,
    probesDownUrls: down.slice(0, 3).map((row) => row.url),
    busyQueues: busy,
    crashes: env.crashes?.inWindow ?? 0,
    crashes24h: env.crashes?.total24h ?? 0,
    crashWorker: worker?.app ?? null,
    crashWorkerN: worker?.n ?? 0,
    crashApp: worker?.app ?? byApp[0]?.app ?? env.crashes?.latest?.app ?? null,
    errors: env.errors?.length ?? 0,
  };
}

/**
 * summary.md 里的「## 环境」一节。返回行数组（调用方负责接进大文档）。
 * 这里的每一句都要能独立回答「这台机器当时到底能不能干活」。
 */
export function renderEnv(env, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const lines = [];
  const p = (text = '') => lines.push(text);
  if (!env || env === false) {
    p('## 环境');
    p('- 没采（这次只要日志）');
    p();
    return lines;
  }
  p('## 环境（能不能干活：站点 / 队列 / 崩溃 / 编译）');

  /* 站点可达性 */
  const probes = Array.isArray(env.probes) ? env.probes : [];
  if (!probes.length) {
    p('- 站点可达性：没探（会话里没出现 http 地址、没有已配置的环境、也没读到本机站点）');
  } else {
    const down = probes.filter((row) => row.bad ?? !row.ok);
    p(`- 站点可达性：${probes.length} 个地址，${down.length ? `${down.length} 个不通` : '都能连'}（GET，不带凭据）`);
    for (const row of probes.slice(0, 6)) {
      const state = row.ok ? (row.status ? `HTTP ${row.status}` : '连上了') : row.timeout ? '超时' : '连不上';
      const why = row.ok
        ? (row.status >= 500 ? ' · 服务端报错' : '')
        : ` · ${row.error ?? '原因未知'}`;
      const label = row.site ? `${row.site} · ` : row.from && row.from !== '会话' ? `${row.from} · ` : '';
      p(`  - ${label}${row.url} · ${state} · ${fmtSpanShort(row.ms)}${why}`);
    }
  }

  /* IIS 请求队列：挂住 = 请求进来了没人处理 */
  const busy = env.queues?.busy ?? [];
  if (!env.queues || !env.queues.total) {
    p('- IIS 请求队列：量不到（这台机器可能没跑 IIS）');
  } else if (!busy.length) {
    p(`- IIS 请求队列：${env.queues.total} 个队列都空着（站点处理完就没单了）`);
  } else {
    p(`- IIS 请求队列：${busy.length} 个队列有活请求挂着`);
    const byPid = new Map((env.workers ?? []).map((row) => [row.pid, row]));
    for (const queue of busy.slice(0, 4)) {
      const worker = (queue.workers ?? []).map((pid) => byPid.get(pid)).filter(Boolean);
      const workerText = worker.length
        ? worker.map((row) => `pid ${row.pid}（${row.wsMB} MB · ${row.threads} 线程 · CPU ${row.cpu}%）`).join(' / ')
        : (queue.workers ?? []).length ? `pid ${(queue.workers ?? []).join(' / ')}` : '没有 worker';
      const age = queue.maxQueuedAgeS ? `（最久的一单等了 ${queue.maxQueuedAgeS} 秒）` : '';
      p(`  - ${queue.name} · ${queue.state ?? '?'} · 挂住 ${queue.active ?? 0} 单 / 排队 ${queue.queued ?? 0} 单${age} · ${workerText}`);
    }
  }

  /* 进程崩溃：worker 优先 —— 75 次 MicrosoftEdgeUpdate 的更新失败（本机实测）会盖掉真正要看的 w3wp */
  const crashes = env.crashes ?? {};
  const rankCrash = (row) => (/w3wp|wasw3wp/i.test(String(row?.app ?? '')) ? 1 : 0);
  if (crashes.unknown) {
    p('- 进程崩溃：量不到（应用日志读不到，可能是策略挡了）');
  } else if (!crashes.total24h && !(crashes.recent ?? []).length) {
    p('- 进程崩溃：近 24 小时应用日志里没有 WER 崩溃报告');
  } else {
    const apps = (crashes.byApp ?? []).slice().sort((left, right) => rankCrash(right) - rankCrash(left) || right.n - left.n);
    const rhythm = crashes.rhythm?.medianGapS;
    if (!apps.length) {
      p(`- 进程崩溃：窗口内 0 次（近 24 小时 ${crashes.total24h} 次${crashes.latest?.at ? `，最近 ${clock(crashes.latest.at)}` : ''}）`);
    } else {
      p(`- 进程崩溃：窗口内 ${crashes.inWindow} 次${crashes.inWindow > 2 ? '（下面按进程分开数，节奏各算各的）' : ''}`);
      for (const row of apps.slice(0, 4)) {
        const rhythm = row.rhythm?.medianGapS;
        const each = rhythm && row.n > 2 ? `（每 ${fmtEvery(rhythm * 1000)}一次）` : '';
        const detail = [row.module, row.exception ?? row.code].filter(Boolean).join(' · ') || '未记模块 / 异常';
        p(`  - ${row.app} · ${row.n} 次${each} · ${detail}${row.latest ? ` · 最近 ${clock(row.latest)}` : ''}`);
      }
      if (crashes.total24h > crashes.inWindow) {
        p(`  - （近 24 小时合计 ${crashes.total24h} 次；这里只数窗口内的，是为了和这一轮对上）`);
      }
    }
  }

  /* 编译目录：还在动 = 正在编译（该等），不动 = 卡死（别等） */
  const aspnet = Array.isArray(env.aspnet) ? env.aspnet : env.aspnet ? [env.aspnet] : [];
  if (aspnet.length) {
    p(`- ASP.NET 编译：${aspnet.length} 个应用域的临时目录（每个应用各有一个，别拿别人的「正在编译」当自己的借口）`);
    for (const row of aspnet.slice(0, 3)) {
      const ageMin = (now.getTime() - Date.parse(row.at)) / 60000;
      const state = ageMin < 10 ? '正在编译（可以再等等）' : '不是正在编译（等下去也不会好）';
      p(`  - ${row.name || row.dir} · 最后写入 ${since(row.at, now)} —— ${state}`);
    }
  }

  /* 站点日志停写：和应用域卡住是一对证据 */
  const sites = (env.sites ?? []).filter((site) => site.logLastWrite);
  if (sites.length) {
    const worst = sites
      .slice()
      .sort((left, right) => Number(right.logAgeMs) - Number(left.logAgeMs))
      .slice(0, 3);
    p(`- 应用日志（App_Data\\Log）：${sites.length} 个应用有，停得最久的三个 ——`);
    for (const site of worst) {
      p(`  - ${site.name} · 最后写入 ${since(site.logLastWrite, now)}`);
    }
  }

  if (env.errors?.length) {
    p(`- 量不到的项（不影响其它证据）：${env.errors.slice(0, 3).join('；')}`);
  }

  /* 怎么读：把「看起来像坏了」和「其实在编译」分开 —— 这一条正是 11-25 那轮最缺的 */
  p('- 怎么读：**队列里挂着请求 + worker 的 CPU 近 0 + 编译目录没在动** ⇒ 应用域卡死或正在重启，'
    + '这时候点、请求都只会超时，等它自己好不了 —— 要回收那个应用池（管理员）。'
    + '反过来「编译目录刚写过」就是还在编译，等一会儿再看。');
  p();
  return lines;
}
