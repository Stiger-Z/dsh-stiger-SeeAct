/**
 * power.mjs —— 「到点它真能跑吗」的电源前提（0.99.0 · 定时任务用）。
 *
 * 为什么要有：定时任务落到 Windows 计划任务，XML 里 `WakeToRun=false`（`skill\schedule.mjs` 的
 * `buildTaskXml`）—— **睡着的电脑不会被叫醒**，那一拍直接跳过；`StartWhenAvailable=true` 只保证
 * 下次开机后**补跑一次**，时间已经不是人选的那个了。所以：
 *   · 人选了夜间的时间，界面要当场把这件事说清（别让他第二天来问「为什么没跑」）；
 *   · 要有一条「到点别睡」的路，一点就设好，不用他去翻电源计划。
 *
 * 口径（改实现前先看这四条）：
 *   ① 读走**注册表**，不走 `powercfg /q`：后者的中文/英文输出格式不同，解析会随系统语言坏掉；
 *      注册表里就是 GUID + 秒数，跟语言无关。读的是**当前方案**（`ActivePowerScheme`）。
 *   ② 写走 `powercfg /change <设置名>-ac <分钟>`：普通用户就能改当前方案，**不要提权**（提权会弹 UAC，
 *      定时任务这种后台功能不该让人点一次管理员确认）。
 *   ③ **只动插电（AC）那一档**，电池档（DC）一个字不动 —— 拔了电还跑整夜的任务会把电池耗干，
 *      那比漏跑一拍更糟。所以对外文案只说「插电时不睡」。
 *   ④ 改之前把旧值记到 `<状态目录>\power.json`，「恢复」按记录还原；记不到就用 30 / 60 分钟兜底。
 *
 * 台架缝（只在测试里用，别在生产路径上依赖）：
 *   · `SEEACT_POWER_STATE` = 一段 JSON，直接当读到的状态用（不碰注册表）；
 *   · `SEEACT_POWER_DRYRUN=1` = 不真跑 powercfg，只把要跑的命令回给调用方。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** SUB_SLEEP（睡眠）子组。 */
export const SUB_SLEEP = '238C9FA8-0AAD-41ED-83F4-97BE242C8F20';
/** 「在此时间后睡眠」。 */
export const STANDBY_IDLE = '29F6C1DB-86DA-48C5-9FDB-F2B67B1F44DA';
/** 「在此时间后休眠」。 */
export const HIBERNATE_IDLE = '9D7815A6-7EE4-497E-8888-515A05F02364';
/** 当前方案 + 各设置的注册表根（HKLM，普通用户可读）。 */
export const SCHEMES_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes';
/** 恢复时兜底的旧值（分钟）：记不到记录才用。 */
const FALLBACK = { sleep: 30, hibernate: 60 };

/** 跑一条命令，返回 stdout（失败返回 null，不抛 —— 探不到不等于出错）。 */
function runQuiet(file, args, timeout = 15_000) {
  try {
    return execFileSync(file, args, {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

/** `ActivePowerScheme    REG_SZ    <guid>` → guid；没有返回 ''。 */
export function parseRegSz(text, name) {
  const m = new RegExp(`${name}\\s+REG_SZ\\s+(\\S+)`, 'i').exec(String(text || ''));
  return m ? m[1].trim() : '';
}

/** `ACSettingIndex    REG_DWORD    0x1e` → 30；没有返回 null。 */
export function parseRegDword(text, name) {
  const m = new RegExp(`${name}\\s+REG_DWORD\\s+0x([0-9a-fA-F]+)`, 'i').exec(String(text || ''));
  if (!m) return null;
  const n = Number.parseInt(m[1], 16);
  return Number.isFinite(n) ? n : null;
}

/** 秒 → 分钟（向上取整：60 秒要读成 1 分钟，别读成 0 分钟 = 永不）。0 = 永不，原样保留。 */
export function secToMin(seconds) {
  if (seconds === null || seconds === undefined) return null;
  if (seconds <= 0) return 0;
  return Math.ceil(seconds / 60);
}

/** 读一个方案里某个设置的 AC / DC 秒数 → `{acSec, dcSec}`；读不到给 null。 */
function readSetting(scheme, group, setting) {
  const out = runQuiet('reg.exe', ['query', `${SCHEMES_KEY}\\${scheme}\\${group}\\${setting}`]);
  if (!out) return { acSec: null, dcSec: null };
  return { acSec: parseRegDword(out, 'ACSettingIndex'), dcSec: parseRegDword(out, 'DCSettingIndex') };
}

/**
 * 读当前电源方案里「睡眠 / 休眠」的空闲时间。
 *
 * @returns {{ok: boolean, source: string, scheme: string,
 *            sleepAcMin: number|null, sleepDcMin: number|null,
 *            hibernateAcMin: number|null, hibernateDcMin: number|null, error?: string}}
 *   `ok:false` = 探不到（非 Windows / 注册表读不到）；调用方按「不知道」处理，别当「不睡眠」。
 */
export function readSleepState() {
  const injected = String(process.env.SEEACT_POWER_STATE ?? '').trim();
  if (injected) {
    try {
      const parsed = JSON.parse(injected);
      return { ok: true, source: 'env', scheme: String(parsed.scheme || ''), ...parsed, source: 'env' };
    } catch {
      return { ok: false, source: 'env', scheme: '', sleepAcMin: null, sleepDcMin: null, hibernateAcMin: null, hibernateDcMin: null, error: 'SEEACT_POWER_STATE 不是合法 JSON' };
    }
  }
  if (process.platform !== 'win32') {
    return { ok: false, source: 'platform', scheme: '', sleepAcMin: null, sleepDcMin: null, hibernateAcMin: null, hibernateDcMin: null, error: '只有 Windows 有这套电源设置' };
  }
  const schemeOut = runQuiet('reg.exe', ['query', SCHEMES_KEY, '/v', 'ActivePowerScheme']);
  const scheme = schemeOut ? parseRegSz(schemeOut, 'ActivePowerScheme') : '';
  if (!scheme) {
    return { ok: false, source: 'registry', scheme: '', sleepAcMin: null, sleepDcMin: null, hibernateAcMin: null, hibernateDcMin: null, error: '读不到当前电源方案' };
  }
  const sleep = readSetting(scheme, SUB_SLEEP, STANDBY_IDLE);
  const hibernate = readSetting(scheme, SUB_SLEEP, HIBERNATE_IDLE);
  if (sleep.acSec === null && hibernate.acSec === null) {
    return { ok: false, source: 'registry', scheme, sleepAcMin: null, sleepDcMin: null, hibernateAcMin: null, hibernateDcMin: null, error: '读不到睡眠设置' };
  }
  return {
    ok: true,
    source: 'registry',
    scheme,
    sleepAcMin: secToMin(sleep.acSec),
    sleepDcMin: secToMin(sleep.dcSec),
    hibernateAcMin: secToMin(hibernate.acSec),
    hibernateDcMin: secToMin(hibernate.dcSec),
  };
}

/** 人话：`接通电源后 30 分钟进入睡眠` / `接通电源时不进入睡眠` / `探不到`。 */
export function describeSleep(state) {
  if (!state || state.ok !== true) return '未能读取电源设置';
  const ac = state.sleepAcMin;
  if (ac === null || ac === undefined) return '未能读取睡眠设置';
  if (ac === 0) return '接通电源时不进入睡眠';
  const hb = state.hibernateAcMin;
  if (hb !== null && hb !== undefined && hb > 0 && hb < ac) return `接通电源后 ${hb} 分钟进入休眠`;
  return `接通电源后 ${ac} 分钟进入睡眠`;
}

/** `<状态目录>\power.json`：改之前的旧值，恢复时按它还原。 */
export function powerRecordPath(stateDirPath) {
  return join(stateDirPath || '.', 'power.json');
}

function readPowerRecord(stateDirPath) {
  const file = powerRecordPath(stateDirPath);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 一键「到点别睡」/「恢复」。
 *
 * @param {{enable: boolean, stateDirPath: string, run?: Function}} options
 * @returns {{ok: boolean, enabled: boolean, commands: string[], before: object|null,
 *            after: object|null, note: string, error?: string}}
 */
export function setNoSleep({ enable = true, stateDirPath = '', run = null } = {}) {
  const exec = typeof run === 'function'
    ? run
    : (args) => runQuiet('powercfg.exe', args);
  const dryRun = String(process.env.SEEACT_POWER_DRYRUN ?? '').trim() === '1';
  const before = readSleepState();
  const record = readPowerRecord(stateDirPath);
  const commands = [];

  if (enable) {
    const old = before.ok
      ? { sleep: before.sleepAcMin, hibernate: before.hibernateAcMin, scheme: before.scheme, at: new Date().toISOString() }
      : { sleep: null, hibernate: null, scheme: '', at: new Date().toISOString(), unknown: true };
    if (stateDirPath) {
      try {
        writeFileSync(powerRecordPath(stateDirPath), `${JSON.stringify(old, null, 2)}\n`, 'utf8');
      } catch { /* 记不下就记不下：恢复走兜底值，不挡这次设置 */ }
    }
    commands.push(['/change', 'standby-timeout-ac', '0']);
    commands.push(['/change', 'hibernate-timeout-ac', '0']);
  } else {
    const sleepMin = Number.isFinite(record?.sleep) && record.sleep > 0 ? record.sleep : FALLBACK.sleep;
    const hibernateMin = Number.isFinite(record?.hibernate) && record.hibernate > 0 ? record.hibernate : FALLBACK.hibernate;
    commands.push(['/change', 'standby-timeout-ac', String(sleepMin)]);
    commands.push(['/change', 'hibernate-timeout-ac', String(hibernateMin)]);
  }

  if (dryRun) return { ok: true, enabled: enable, commands: commands.map((c) => c.join(' ')), before, after: before, note: 'dry-run（没真改）' };
  for (const args of commands) {
    const out = exec(args);
    if (out === null) {
      return {
        ok: false,
        enabled: !enable,
        commands: commands.map((c) => c.join(' ')),
        before,
        after: null,
        note: '',
        error: 'powercfg 没跑成（多半是被策略拦住了），电源设置没改',
      };
    }
  }
  const after = readSleepState();
  return {
    ok: true,
    enabled: enable,
    commands: commands.map((c) => c.join(' ')),
    before,
    after,
    note: enable
      ? '插电时不再睡眠（电池档没动）；要它点界面的话还得别锁屏'
      : '已按改之前的值恢复',
  };
}
