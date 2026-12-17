/**
 * 授权（注册）核心 —— 机器码 + Ed25519 签名的注册码 + 30 天试用。
 *
 * 为什么这么设计（0.21.0）：
 *   · 离线激活：客户机器上生成机器码，我方用私钥签发注册码，贴回来即可，不用部署激活服务器；
 *   · 签名不可伪造：注册码 = `SA1-<payload>.<签名>`，公钥嵌在程序里，改一位就验不过；
 *     **私钥只在发码机器上**（`99、SeeAct授权\密钥\private-key.pem`，2026-11-12 从 `00、DSH助手\backup\seeact-license\` 迁来），永远不进仓库与分发物；
 *   · 试用记录带 HMAC（密钥由机器码派生）：改 trial.json 的文件时间、把 first 改小，都会验签失败；
 *     再把「见过的最大时间」记在注册表里，回滚系统时间也能看出来。
 *
 * 边界（如实说）：本文件是**防白用与伪造**，不是防逆向；绕过它需要改程序，而程序被改由完整性自检发现
 * （`docs\分发版-开箱即用与注册.md` 有完整口径）。
 */
import { createHash, createHmac, createPublicKey, generateKeyPairSync, sign as edSign, timingSafeEqual, verify as edVerify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { installRoot } from '../core/paths.mjs';
import { backUp } from '../core/durable-state.mjs';

/** 公钥：与 `99、SeeAct授权\密钥\public-key.pem` 同一把。换钥匙＝换版本，别在发版后改。 */
export const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEACCrKpQfxNg1voBuQv9aeiTVbG2jhm+Xbfw5SItHGcMo=
-----END PUBLIC KEY-----`;

/** 试用天数（口径：30 天，全功能）。 */
export const TRIAL_DAYS = 30;

/** 打包成受保护分发物（SEA exe）时由构建脚本 `--define:__SEEACT_SEALED__=true` 注入；源码运行永远 false。 */
const SEALED = typeof __SEEACT_SEALED__ === 'boolean' ? __SEEACT_SEALED__ : false;

/** 是否强制执法：受保护分发物，或显式 `SEEACT_ENFORCE=1`（自检/验收用）。 */
export function enforced() {
  return SEALED || process.env.SEEACT_ENFORCE === '1';
}

/**
 * 授权状态目录。
 *
 * **分发版（SEA 单文件）＝ `<安装目录>\data\`**：整个程序就是一个文件夹，授权、试用记录、锁全在里头，
 * 和 EDI 系统一样——拷走文件夹就是一份完整安装（机器码/注册码仍绑这台机器）。装到只读位置时可用
 * `SEEACT_STATE_DIR` 指到别处。
 *
 * 从源码跑的 DSH 插件不许往仓库里写状态，仍旧用 `%LOCALAPPDATA%\SeeAct`。
 */
export function stateDir() {
  if (process.env.SEEACT_STATE_DIR) return process.env.SEEACT_STATE_DIR;
  if (SEALED) {
    const dir = join(installRoot(), 'data');
    if (dataWritable(dir)) return dir;
    // 装在只读位置（Program Files / 只读盘）：退回用户目录，否则每次启动都拿不到旧记录、试用永远数不完
    return join(homedir(), 'AppData', 'Local', 'SeeAct');
  }
  const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(base, 'SeeAct');
}

let writableCache = null;

/** `data\` 能不能写（只探一次）。判据是真写一个探针文件再删，别信权限位。 */
function dataWritable(dir) {
  if (writableCache !== null) return writableCache;
  const probe = join(dir, '.write-probe');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(probe, String(Date.now()), 'utf8');
    rmSync(probe, { force: true });
    writableCache = true;
  } catch {
    writableCache = false;
  }
  return writableCache;
}

/** 老版本（授权在 `%LOCALAPPDATA%\SeeAct`）的状态目录，只用于一次性搬迁。 */
function legacyStateDir() {
  const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(base, 'SeeAct');
}

let adoptedLegacy = false;

/**
 * 把老位置里的 `trial.json` / `license.key` 搬进安装目录的 `data\`（只搬一次，不覆盖已有的）。
 * 不做这一步，用户升级到单文件夹版之后试用会从 30 天重新数、已激活的注册码也会"消失"。
 */
function adoptLegacyState() {
  if (adoptedLegacy || process.env.SEEACT_STATE_DIR) return;
  adoptedLegacy = true;
  const target = stateDir();
  const legacy = legacyStateDir();
  if (!SEALED || resolve(legacy) === resolve(target)) return;
  for (const name of ['trial.json', 'license.key']) {
    try {
      const from = join(legacy, name);
      const to = join(target, name);
      if (existsSync(to) || !existsSync(from)) continue;
      mkdirSync(target, { recursive: true });
      copyFileSync(from, to);
    } catch {
      /* 搬不动就照常跑：新机器会在 data\ 里从头记 */
    }
  }
}

const licenseFile = () => join(stateDir(), 'license.key');
const trialFile = () => join(stateDir(), 'trial.json');

// ---------------------------------------------------------------------------
// 机器码
// ---------------------------------------------------------------------------

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function base32(buffer, length) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out.slice(0, length);
}

/** Windows 安装 GUID（每台机器一份，重装系统会变；这是「换机要重发」的锚点）。 */
function machineGuid() {
  try {
    const out = execFileSync('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{20,})/.exec(out);
    if (match) return match[1].toLowerCase();
  } catch {
    /* 没权限/不是 Windows：走兜底 */
  }
  return '';
}

/**
 * 系统盘卷序列号（形如 `0062-BCDA`）。`vol` 的输出里只有这一段是 ASCII，按 latin1 解不会被中文代码页带歪。
 * 读不到（非 Windows / 被拦）返回空串 —— 机器码照样算得出来，只是少一项。
 */
function volumeSerial() {
  try {
    const drive = String(process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
    const out = execFileSync('cmd.exe', ['/c', 'vol', drive], {
      encoding: 'latin1',
      windowsHide: true,
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = /\b([0-9A-F]{4}-[0-9A-F]{4})\b/i.exec(String(out));
    return match ? match[1].toUpperCase() : '';
  } catch {
    return '';
  }
}

/** 同一套算法：sha256 → 20 位 Crockford base32 → 四组五位。换算法等于换一代机器码，别顺手改。 */
function digestId(material) {
  const digest = createHash('sha256').update(`seeact-machine|${material}`).digest();
  const raw = base32(digest, 20);
  return [0, 5, 10, 15].map((at) => raw.slice(at, at + 5)).join('-');
}

let cachedMachineId = '';
let cachedLegacyId = '';

/**
 * 机器码：`XXXXX-XXXXX-XXXXX-XXXXX`（20 位 Crockford base32，去掉了 I/L/O/U，手抄不容易错）。
 *
 * 组成（0.42.1 起）：MachineGuid｜**系统盘卷序列号**｜CPU 型号。
 * · 为什么把主机名换掉：主机名用户随手能改，改一次授权就丢一次（纯支持成本）；卷序列号在硬件/分区一侧。
 * · 为什么不加主板 UUID（2026-11-16 复测）：从 Node 起 PowerShell 读 CIM **实测 1.8–2.0 s**，而这个函数每个进程
 *   启动都要算；注册表 `mssmbios\SMBiosData` 那条便宜路（0.03 ms）在本机读到全 0，跨机型不可靠。
 *   **代价结论：这一项卡在「原生下沉」之前，不是加 10 行代码**（见 docs\分发版-打包与安装.md §4.1）。
 * · 已知残余风险：整盘镜像克隆会把上面三项一起带走 ⇒ 机器码不变、授权照用；目前靠台账事后审计
 *   （99、SeeAct授权\授权软件\ledger-audit.cmd）+ 合同约束，不是靠客户端加料。
 */
export function machineId() {
  if (cachedMachineId) return cachedMachineId;
  const cpu = cpus()[0]?.model ?? '';
  cachedMachineId = digestId([machineGuid(), volumeSerial(), cpu].join('|'));
  return cachedMachineId;
}

/**
 * 旧算法（含主机名，0.42.0 及以前）。只为「已经发出去的码还能验过」保留，
 * 新发的码一律按 `machineId()`；两代码都认的那段在 `verifyLicenseCode`。
 */
export function legacyMachineId() {
  if (cachedLegacyId) return cachedLegacyId;
  const cpu = cpus()[0]?.model ?? '';
  cachedLegacyId = digestId([machineGuid(), hostname(), cpu].join('|'));
  return cachedLegacyId;
}

// ---------------------------------------------------------------------------
// 注册码：SA1-<base64url(payload)>.<base64url(sig)>
// ---------------------------------------------------------------------------

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (text) => Buffer.from(text, 'base64url');

/** 日期口径一律 `YYYY-MM-DD`（本地时区，按自然日算，不按小时）。 */
export function today(now = Date.now()) {
  const date = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function dayNumber(ymd) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd ?? '').trim());
  if (!match) return null;
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isFinite(time) ? Math.floor(time / 86400000) : null;
}

/**
 * 校验注册码。返回 `{ ok, payload, reason }`，**不抛异常**（调用方要能拿到机器码去提示）。
 * 检查顺序：格式 → 签名 → 机器码 → 到期日。先把密码学校验做完再看字段，避免「改字段就绕过」。
 *
 * `machine` 可以是字符串，也可以是**一组**（0.42.1 起默认同时认新旧两代机器码）：
 * 换算法不该让已经发出去的码立刻作废。
 */
export function verifyLicenseCode(code, { machine, now = Date.now() } = {}) {
  const text = String(code ?? '').replace(/\s+/g, '');
  const match = /^SA1-([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(text);
  if (!match) return { ok: false, reason: 'format', message: '注册码格式不对（应为 SA1-…）' };
  let payload;
  try {
    payload = JSON.parse(unb64u(match[1]).toString('utf8'));
  } catch {
    return { ok: false, reason: 'format', message: '注册码内容解不开' };
  }
  let good = false;
  try {
    const key = createPublicKey({ key: PUBLIC_KEY_PEM, format: 'pem' });
    good = edVerify(null, Buffer.from(match[1]), key, unb64u(match[2]));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, reason: 'signature', message: '注册码签名不对（被改过或不是本产品的码）' };
  if (String(payload?.p ?? '') !== 'SeeAct') return { ok: false, reason: 'product', message: '这不是 SeeAct 的注册码' };
  const accepted = (machine === undefined ? [machineId(), legacyMachineId()] : Array.isArray(machine) ? machine : [machine])
    .map((one) => String(one ?? '').toUpperCase())
    .filter(Boolean);
  if (!accepted.length) accepted.push(machineId().toUpperCase());
  const got = String(payload?.m ?? '').toUpperCase();
  if (!got || !accepted.includes(got)) {
    return {
      ok: false,
      reason: 'machine',
      message: `注册码不是这台机器的（码绑定 ${got || '?'}，本机 ${accepted[0]}）`,
      machine: accepted[0],
    };
  }
  const expDay = dayNumber(payload?.e);
  if (expDay === null) return { ok: false, reason: 'expiry', message: '注册码没有有效期' };
  if (dayNumber(today(now)) > expDay) {
    return { ok: false, reason: 'expired', message: `注册码已于 ${payload.e} 到期`, payload };
  }
  // 永久授权 = 码里写 9999-12-31（发码工具「永久授权」那一档，见 99、SeeAct授权\授权软件\keygen-gui.mjs）。
  // 执行核不另加字段：老版本照样认，显示成本机人话而不是一个夸张的日期。
  const perpetual = payload.e === '9999-12-31';
  return {
    ok: true,
    payload,
    message: `已注册（${payload.n || '客户'} · ${perpetual ? '永久授权' : `有效期至 ${payload.e}`}）`,
  };
}

/** 已安装的注册码（没装回空串）。 */
export function installedCode() {
  adoptLegacyState();
  try {
    return readFileSync(licenseFile(), 'utf8').trim();
  } catch {
    return '';
  }
}

/** 写入注册码（先验一遍，验不过不写，免得把好码覆盖成坏码）。 */
export function saveLicenseCode(code) {
  const result = verifyLicenseCode(code);
  if (!result.ok) return result;
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(licenseFile(), String(code).replace(/\s+/g, '') + '\n', 'utf8');
  // 0.85.3：注册码也镜像一份 —— 重装 / 安装目录被清之后不用再去发行那里找码
  backUp(stateDir(), 'license.key');
  return result;
}

// ---------------------------------------------------------------------------
// 试用：文件 + 注册表「见过的最大时间」双保险
// ---------------------------------------------------------------------------

const REG_PATH = 'HKCU\\Software\\SeeAct';
const REG_VALUE = 'trialSeen';

/** 自检用：`SEEACT_NO_REGISTRY=1` 时完全不碰注册表（否则测「首次试用」会被本机真实记录干扰）。 */
const useRegistry = () => process.env.SEEACT_NO_REGISTRY !== '1';

function trialSignature(record) {
  const secret = createHash('sha256').update(`seeact-trial|${record.m}`).digest();
  const canonical = `${record.v}|${record.m}|${record.first}|${record.last}|${record.n}`;
  return createHmac('sha256', secret).update(canonical).digest('hex');
}

function readSeenTrialDay() {
  if (!useRegistry()) return '';
  try {
    const out = execFileSync('reg.exe', ['query', REG_PATH, '/v', REG_VALUE], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = /trialSeen\s+REG_SZ\s+(\d{4}-\d{2}-\d{2})/.exec(out);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

function writeSeenTrialDay(day) {
  if (!useRegistry()) return;
  try {
    execFileSync('reg.exe', ['add', REG_PATH, '/v', REG_VALUE, '/t', 'REG_SZ', '/d', day, '/f'], {
      windowsHide: true,
      timeout: 5000,
      stdio: 'ignore',
    });
  } catch {
    /* 注册表写不进去（受限账户）：文件里仍有 last，够用 */
  }
}

/**
 * 读试用状态。返回 `{ state, first, last, daysLeft, runs }`：
 *   · `ready`  —— 从来没跑过（首次运行会落盘成 30 天）；
 *   · `active` —— 试用期内；
 *   · `expired`—— 到期；
 *   · `tampered`—— trial.json 验签失败（被改过）；
 *   · `clock`  —— 系统时间被往回调过（比见过的最大时间早一天以上）。
 */
export function trialStatus(now = Date.now()) {
  adoptLegacyState();
  const machine = machineId();
  let record = null;
  try {
    record = JSON.parse(readFileSync(trialFile(), 'utf8'));
  } catch {
    record = null;
  }
  const seenDay = readSeenTrialDay();
  const todayStr = today(now);

  if (!record) {
    // 文件丢了但注册表里有记录 = 有人删了文件，按注册表那天算起
    if (seenDay) {
      const resumed = { v: 1, m: machine, first: dayNumber(seenDay) * 86400000, last: now, n: 1 };
      return finishTrial(resumed, now, seenDay, 'active');
    }
    return { state: 'ready', first: now, last: now, runs: 0, daysLeft: TRIAL_DAYS };
  }
  if (record?.v !== 1) {
    return { state: 'tampered', message: '试用记录的格式不对', daysLeft: 0, runs: Number(record?.n) || 0 };
  }
  if (String(record?.m ?? '') !== machine) {
    // 整个文件夹被拷到另一台机器（单文件夹分发的正常用法）：对这台机器而言是全新试用，
    // 不是「文件被改过」。旧记录留成 trial.json.other，谁想查都看得到。
    try {
      renameSync(trialFile(), `${trialFile()}.other`);
    } catch {
      /* 改不了名也无所谓：下面照样按新试用记 */
    }
    return { state: 'ready', first: now, last: now, runs: 0, daysLeft: TRIAL_DAYS, movedFrom: String(record.m) };
  }
  const sig = trialSignature(record);
  if (String(record.sig ?? '') !== sig) {
    return { state: 'tampered', message: '试用记录验签失败（文件被改过）', daysLeft: 0, runs: Number(record.n) || 0 };
  }
  // 时间回拨：现在比见过的最新时间还早一天以上
  const lastTs = Number(record.last) || 0;
  if (Number.isFinite(lastTs) && lastTs > 0 && now + 86400000 < lastTs) {
    return { state: 'clock', message: '系统时间被往回调过', daysLeft: Math.max(0, daysLeft(record.first, now)), runs: Number(record.n) || 0 };
  }
  return finishTrial(record, now, seenDay, null);
}

function daysLeft(first, now) {
  const elapsed = Math.max(0, now - Number(first || now));
  return Math.max(0, TRIAL_DAYS - Math.floor(elapsed / 86400000));
}

function finishTrial(record, now, seenDay, forceState) {
  // 注册表里见过的日子比文件里的更晚 ⇒ 文件被回滚过，用更早的那个 first 与更晚的 last 重算
  let first = Number(record.first) || now;
  const seenStart = seenDay ? dayNumber(seenDay) * 86400000 : 0;
  if (seenStart && seenStart - first > 86400000 * 31) first = Math.min(first, seenStart - (TRIAL_DAYS - 1) * 86400000);
  const left = daysLeft(first, now);
  const state = forceState ?? (left > 0 ? 'active' : 'expired');
  return { state, first, last: Math.max(Number(record.last) || 0, now), runs: Number(record.n) || 0, daysLeft: left };
}

/** 落盘/推进试用记录（每次启动调用一次）。返回推进后的状态。 */
export function touchTrial(now = Date.now()) {
  let status = trialStatus(now);
  if (status.state === 'tampered' || status.state === 'clock') return status;
  const record = {
    v: 1,
    m: machineId(),
    first: status.state === 'ready' ? now : status.first,
    last: Math.max(status.last || 0, now),
    n: (status.runs || 0) + 1,
  };
  record.sig = trialSignature(record);
  try {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(trialFile(), JSON.stringify(record, null, 2), 'utf8');
  } catch {
    /* 写不进去就不推进（比如只读盘）：状态照常返回 */
  }
  writeSeenTrialDay(today(now));
  // 首次运行落盘后就从 `ready` 进 `active`：调用方拿到的是「推进之后」的状态，不是落盘前那份
  status = { ...status, state: status.state === 'ready' ? 'active' : status.state, runs: record.n, last: record.last, first: record.first };
  return status;
}

// ---------------------------------------------------------------------------
// 对外：状态 + 执法
// ---------------------------------------------------------------------------

/**
 * 当前授权状态（只读，不改盘）：
 *   `{ state: 'licensed'|'trial'|'expired'|'tampered'|'clock'|'unlicensed', ... }`
 */
export function licenseStatus({ now = Date.now() } = {}) {
  const code = installedCode();
  if (code) {
    const result = verifyLicenseCode(code, { now });
    if (result.ok) {
      return { state: 'licensed', machine: machineId(), payload: result.payload, message: result.message };
    }
    // 装了但验不过（到期/换机/被改）：继续看试用，交付里两句话都说清
    const trial = trialStatus(now);
    return { state: trial.state === 'active' ? 'trial' : 'unlicensed', machine: machineId(), trial, licenseError: result, message: result.message };
  }
  const trial = trialStatus(now);
  return { state: trial.state === 'active' || trial.state === 'ready' ? 'trial' : trial.state, machine: machineId(), trial };
}

export class LicenseError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'LicenseError';
    this.detail = detail;
    this.exitCode = 4;
  }
}

/** 人看的提示（CLI / MCP 都用这一份，别两处各写一句）。 */
export function licenseBanner(detail = {}) {
  const machine = detail.machine ?? machineId();
  const lines = [];
  lines.push('────────────────────────────────────────────');
  if (detail.state === 'expired') lines.push(`见行（SeeAct）试用已到期（${TRIAL_DAYS} 天试用结束）。`);
  else if (detail.state === 'tampered') lines.push('见行（SeeAct）试用记录验签失败（文件被改过）。');
  else if (detail.state === 'clock') lines.push('见行（SeeAct）检测到系统时间被往回调过，试用按最宽口径算已结束。');
  else lines.push('见行（SeeAct）尚未注册。');
  if (detail.licenseError?.message) lines.push(`已安装的注册码无效：${detail.licenseError.message}`);
  lines.push(`本机机器码：${machine}`);
  lines.push('换注册码：把上面这行发给提供方，拿到 SA1-… 的码后运行');
  lines.push('  SeeAct.exe register <注册码>        （或  seeact register <注册码>）');
  lines.push('查看状态：SeeAct.exe license');
  lines.push('────────────────────────────────────────────');
  return lines.join('\n');
}

/**
 * 执法入口：通过返回状态；不通过抛 `LicenseError`（exitCode 4）。
 * `options.banner=false` 时不带长提示（MCP 自己拼）。
 */
export function requireLicense({ now = Date.now(), touch = false } = {}) {
  let status = licenseStatus({ now });
  if (status.state === 'licensed') return status;
  if (status.state === 'trial') {
    if (touch) touchTrial(now);
    return status;
  }
  if (!enforced()) return { ...status, state: status.state === 'unlicensed' ? 'unlicensed' : status.state, dev: true };
  throw new LicenseError(licenseBanner(status), status);
}

// ---------------------------------------------------------------------------
// 发码（内部工具用；分发物里也能验，但签不出新码）
// ---------------------------------------------------------------------------

/** 只给 `tools\keygen.mjs` 用：用私钥签发。私钥永远不随包。 */
export function signLicense(payload, privateKeyPem) {
  const body = b64u(JSON.stringify(payload));
  const signature = edSign(null, Buffer.from(body), privateKeyPem);
  return `SA1-${body}.${b64u(signature)}`;
}

/** 只给自检/发码工具用：造一对新钥匙（别拿它替换上面的公钥，除非要换代）。 */
export function generateKeypair() {
  return generateKeyPairSync('ed25519');
}

export const __internal = { licenseFile, trialFile, trialSignature, PUBLIC_KEY_PEM, SEALED };
