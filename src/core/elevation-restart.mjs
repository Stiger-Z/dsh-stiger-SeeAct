/**
 * 管理员身份重启的纯逻辑与握手（第二纵切）。
 *
 * 这块只回答四个问题：见行自己现在什么权限、该不该弹 UAC、重启前的手续、
 * 新实例回来后两头权限各是什么。所有会真的起动进程 / 量进程权限 / 关旧实例的地方都
 * 从外面注入，测试里一律用假的 —— 绝不真实弹 UAC、杀 DSH 或关闭真实窗口。
 */
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const RESTART_REQUEST_FILE = 'elevation-restart.json';
export const RESTART_ACK_FILE = 'elevation-restart-ack.json';

const INTEGRITY_BY_RID = new Map([
  [0, 'Untrusted'],
  [4096, 'Low'],
  [8192, 'Medium'],
  [8448, 'MediumPlus'],
  [12288, 'High'],
  [16384, 'System'],
]);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function restartFiles(stateDir) {
  return {
    request: join(stateDir, RESTART_REQUEST_FILE),
    ack: join(stateDir, RESTART_ACK_FILE),
  };
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function removeFile(file) {
  try {
    unlinkSync(file);
  } catch {
    /* 已经不在了 */
  }
}

export function cleanupRestartFiles(stateDir) {
  const files = restartFiles(stateDir);
  removeFile(files.request);
  removeFile(files.ack);
}

/** 只保留回执里需要给界面 / 日志看的字段，不让整块原始探测结果漂出去。 */
export function sanitizeElevationTarget(target) {
  if (!target || typeof target !== 'object') return null;
  const rawPid = target.pid ?? target.processId;
  const pid = Number(rawPid);
  if (!Number.isFinite(pid) || pid <= 0) return null;
  const clean = { pid: Math.trunc(pid) };
  if (target.process) clean.process = String(target.process);
  if (target.integrity) clean.integrity = String(target.integrity);
  if (target.selfIntegrity) clean.selfIntegrity = String(target.selfIntegrity);
  if (target.elevated === true) clean.elevated = true;
  return clean;
}

/** 高权限目标出现在哪条路径：写动作被拦下、launch 时刚发现，还是按窗口绑定时发现。 */
export function normalizeElevationSource(value) {
  return value === 'launch' ? 'launch' : value === 'bind' ? 'bind' : 'blocked';
}

/** 重启后要接续的会话 id。只收会话 id 的字符集，路径分隔符、`..` 和超长值一律拒绝。 */
export function sanitizeSessionId(value) {
  const raw = String(value ?? '').trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : '';
}

function sanitizeSelf(self) {
  return {
    ok: self?.ok === true,
    elevated: self?.elevated === true,
    integrity: typeof self?.integrity === 'string' ? self.integrity : 'unknown',
    ...(self?.sid ? { sid: String(self.sid) } : {}),
    ...(self?.error ? { error: String(self.error) } : {}),
  };
}

/**
 * `whoami /groups /fo csv /nh` 里认完整性级别（SID 比中文标签稳）。
 * 只认 High / System 为管理员；MediumPlus 仍不是提权，不能拿来当"已管理员"。
 */
export function parseWhoamiIntegrity(output) {
  const match = String(output ?? '').match(/S-1-16-(\d+)/i);
  if (!match) return null;
  const rid = Number(match[1]);
  const integrity = INTEGRITY_BY_RID.get(rid) ?? `S-1-16-${rid}`;
  return {
    sid: `S-1-16-${rid}`,
    integrity,
    elevated: rid === 12288 || rid === 16384,
  };
}

function defaultExecFile(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export async function probeSelfPrivilege({
  execFileImpl = defaultExecFile,
  platform = process.platform,
  processId = process.pid,
} = {}) {
  if (platform !== 'win32') {
    return { ok: true, elevated: false, integrity: 'non-windows', processId };
  }
  try {
    const out = await execFileImpl('whoami.exe', ['/groups', '/fo', 'csv', '/nh'], {
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
    });
    const parsed = parseWhoamiIntegrity(out?.stdout ?? '');
    if (!parsed) {
      return {
        ok: false,
        elevated: false,
        integrity: 'unknown',
        processId,
        error: 'whoami 没有返回完整性级别',
      };
    }
    return { ok: true, elevated: parsed.elevated, integrity: parsed.integrity, sid: parsed.sid, processId };
  } catch (error) {
    return {
      ok: false,
      elevated: false,
      integrity: 'unknown',
      processId,
      error: String(error?.message ?? error),
    };
  }
}

/** 该不该发起重启。目标是否还活着、是否仍更高，由控制器在弹 UAC 前再量一次。 */
export function decideRestart({ self, target, force = false } = {}) {
  if (self?.ok !== true) {
    return { ok: false, code: 'SELF_UNKNOWN', message: '没能确认见行当前的权限级别，先不重启。' };
  }
  if (self?.elevated === true) {
    return { ok: false, code: 'ALREADY_ELEVATED', message: '见行已经是管理员权限，不需要再重启。' };
  }
  if (!force) {
    if (!target || !sanitizeElevationTarget(target)) {
      return { ok: false, code: 'NO_TARGET', message: '还没有要处理的高权限目标，先不重启。' };
    }
  }
  return { ok: true, code: 'START', message: '准备请求以管理员身份重启见行。' };
}

const REPORT_TEXT = {
  SELF_UNKNOWN: '没能读到重启后见行的权限级别；先不发送动作。',
  SELF_NOT_ELEVATED: '重启回来的见行仍是普通权限；先不发送动作。',
  SELF_ELEVATED: '重启后见行已是管理员权限。',
  TARGET_OK: '重启后见行已是管理员权限；目标进程仍在运行，但没有比见行更高的权限。需要继续的动作由人重新说明，系统不会自动重放。',
  TARGET_STILL_HIGHER: '重启后见行已是管理员权限，但目标进程权限仍更高；先不发送动作。',
  TARGET_GONE: '重启后见行已是管理员权限；原来的目标进程已经不在。需要操作时请重新打开目标，系统不会自动重放。',
  TARGET_UNKNOWN: '重启后见行已是管理员权限；但没能确认目标进程的权限（目标可能已关闭，或探测失败），先不发送动作。',
};

/**
 * 两端都复核：先看自己，再看目标是否还在、是否仍更高。
 * 不重放任何动作；`probeTarget` 必须返回 `{ok, elevated}`，不能拿 null 冒充"同级"。
 */
export async function verifyAfterRestart({
  self,
  target = null,
  isAlive,
  probeTarget,
  now = Date.now(),
} = {}) {
  const cleanTarget = sanitizeElevationTarget(target);
  const at = new Date(typeof now === 'function' ? now() : now).toISOString();
  const base = {
    at,
    ...(cleanTarget ? { target: cleanTarget } : {}),
    replayed: false,
  };
  let code;
  if (self?.ok !== true) {
    code = 'SELF_UNKNOWN';
  } else if (self?.elevated !== true) {
    code = 'SELF_NOT_ELEVATED';
  } else if (!cleanTarget) {
    code = 'SELF_ELEVATED';
  } else {
    let alive = true;
    if (typeof isAlive === 'function') {
      try {
        alive = await isAlive(cleanTarget.pid);
      } catch {
        alive = null;
      }
    }
    if (alive === false) {
      code = 'TARGET_GONE';
    } else {
      let probe = null;
      if (typeof probeTarget === 'function') {
        try {
          probe = await probeTarget(cleanTarget);
        } catch {
          probe = null;
        }
      }
      if (probe?.ok === false || !probe) code = 'TARGET_UNKNOWN';
      else if (probe.elevated === true) code = 'TARGET_STILL_HIGHER';
      else if (probe.elevated === false) code = 'TARGET_OK';
      else code = 'TARGET_UNKNOWN';
    }
  }
  const ok = code === 'SELF_ELEVATED' || code === 'TARGET_OK' || code === 'TARGET_GONE';
  return {
    ...base,
    ok,
    code,
    message: REPORT_TEXT[code] ?? '重启后复核没有得到明确结果；先不发送动作。',
    self: sanitizeSelf(self),
  };
}

const RESTART_VALUE_FLAGS = new Set([
  '--restart-nonce',
  '--wait-for',
  '--restart-shell-pid',
  '--restartNonce',
  '--waitFor',
  '--restartShellPid',
]);
const RESTART_BOOL_FLAGS = new Set(['--restart-elevated', '--restartElevated']);

/** 重新起进程前先把上一轮的重启参数剥掉，避免新实例还以为自己是接续进程。 */
export function stripRestartArgs(args = []) {
  const out = [];
  const list = Array.isArray(args) ? args.map(String) : [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const name = item.includes('=') ? item.slice(0, item.indexOf('=')) : item;
    if (RESTART_BOOL_FLAGS.has(name)) continue;
    if (RESTART_VALUE_FLAGS.has(name)) {
      if (!item.includes('=')) i += 1;
      continue;
    }
    out.push(item);
  }
  return out;
}

function quoteWindowsArg(value) {
  const text = String(value);
  if (!text) return '""';
  if (!/[ \t\n\v"]/.test(text)) return text;
  let out = '"';
  let backslashes = 0;
  for (const ch of text) {
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += `${'\\'.repeat(backslashes * 2 + 1)}"`;
      backslashes = 0;
    } else {
      out += `${'\\'.repeat(backslashes)}${ch}`;
      backslashes = 0;
    }
  }
  out += `${'\\'.repeat(backslashes * 2)}"`;
  return out;
}

export function windowsCommandLine(args = []) {
  return (Array.isArray(args) ? args : []).map(quoteWindowsArg).join(' ');
}

/**
 * 开发态是 `node bin\cli.mjs ui ...`，分发态是 `SeeAct.exe ...`。
 * 只改本轮重启需要的参数，其余原样保留。
 */
export function buildRelaunchCommand({
  execPath = process.execPath,
  argv = process.argv,
  cwd = process.cwd(),
  nonce,
  oldPid = process.pid,
  shellPid = 0,
} = {}) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const restArgs = ['--restart-elevated', '--restart-nonce', String(nonce), '--wait-for', String(oldPid)];
  if (shellPid) restArgs.push('--restart-shell-pid', String(shellPid));
  const isNode = /^node(?:\.exe)?$/i.test(String(execPath).split(/[\\/]/).pop() ?? '');
  let file = String(execPath);
  let args = list.slice(1);
  if (isNode) {
    const scriptAt = list.findIndex((item, index) => index > 0 && /\.(?:[cm]?js)$/i.test(item));
    if (scriptAt > 0) {
      file = String(execPath);
      args = [...list.slice(1, scriptAt + 1), ...stripRestartArgs(list.slice(scriptAt + 1))];
    } else {
      args = stripRestartArgs(list.slice(1));
    }
  } else {
    // Node SEA（单文件 SeeAct.exe）的 process.argv 是 [exe, exe, 用户参数…]：
    // argv[1] 是运行时占位，不是子命令。漏掉它会把旧 exe 路径当成通道传给新进程，
    // CLI 在进入 ui 之前就以 exit 2 退出，新实例永远不会写 ACK，旧实例只能等成 ACK_TIMEOUT。
    // 只丢「argv[1] 就是 argv[0] 或 execPath」的占位，普通原生程序的首个参数不能误伤。
    const second = list.length > 1 ? String(list[1]).toLowerCase() : '';
    const placeholder = second !== ''
      && (second === String(list[0] ?? '').toLowerCase() || second === String(execPath).toLowerCase());
    args = stripRestartArgs(list.slice(placeholder ? 2 : 1));
  }
  args = [...args, ...restArgs];
  return { file, args, cwd: String(cwd) };
}

/** 用 PowerShell 的 Start-Process -Verb RunAs 弹一次 UAC；这是唯一真正提权的出口。 */
export function launchElevatedProcess({
  file,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  spawnImpl = spawn,
  platform = process.platform,
  timeoutMs = 120000,
} = {}) {
  if (platform !== 'win32') {
    return Promise.resolve({
      ok: false,
      code: 'UAC_UNSUPPORTED',
      error: '当前系统不支持 Windows UAC 提权重启。',
    });
  }
  const payload = Buffer.from(JSON.stringify({
    file: String(file ?? ''),
    argLine: windowsCommandLine(args),
    cwd: String(cwd ?? ''),
  }), 'utf8').toString('base64');
  const script = [
    "$ErrorActionPreference='Stop'",
    "$raw=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:SEEACT_ELEV_PAYLOAD)) | ConvertFrom-Json",
    'try {',
    '  $p=Start-Process -FilePath $raw.file -ArgumentList $raw.argLine -WorkingDirectory $raw.cwd -Verb RunAs -PassThru',
    '  Write-Output ("STARTED " + $p.Id)',
    '} catch {',
    '  $code=0',
    '  if ($_.Exception.NativeErrorCode) { $code=[int]$_.Exception.NativeErrorCode }',
    '  elseif ($_.Exception.InnerException -and $_.Exception.InnerException.NativeErrorCode) { $code=[int]$_.Exception.InnerException.NativeErrorCode }',
    '  if (-not $code) { $code=1 }',
    '  [Console]::Error.WriteLine($_.Exception.Message)',
    '  exit $code',
    '}',
  ].join('\r\n');
  return new Promise((resolve) => {
    let settled = false;
    let child;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        env: { ...process.env, ...env, SEEACT_ELEV_PAYLOAD: payload },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ ok: false, code: 'UAC_FAILED', error: `没能起动 UAC 请求：${error?.message ?? error}` });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child?.kill?.(); } catch { /* 已经退出 */ }
      finish({ ok: false, code: 'UAC_TIMEOUT', error: '等待 Windows UAC 确认超时；旧实例保持原样。' });
    }, Math.max(1000, Number(timeoutMs) || 120000));
    child.stdout?.on?.('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on?.('data', (chunk) => { stderr += String(chunk); });
    child.on?.('error', (error) => {
      finish({ ok: false, code: 'UAC_FAILED', error: `没能起动 UAC 请求：${error?.message ?? error}` });
    });
    child.on?.('exit', (code) => {
      if (settled) return;
      if (Number(code) === 0) {
        const pidMatch = stdout.match(/STARTED\s+(\d+)/);
        finish({ ok: true, code: 'STARTED', processId: pidMatch ? Number(pidMatch[1]) : undefined });
        return;
      }
      const text = `${stderr}\n${stdout}`;
      if (Number(code) === 1223 || /cancel|取消|operation was canceled/i.test(text)) {
        finish({ ok: false, code: 'UAC_CANCELLED', error: '你在 Windows UAC 里取消了管理员授权；旧实例保持原样。' });
        return;
      }
      finish({
        ok: false,
        code: 'UAC_FAILED',
        error: `没能以管理员身份重启：${String(stderr || stdout || `PowerShell 退出码 ${code}`).trim()}`,
      });
    });
  });
}

export function isPidAlive(pid) {
  const value = Number(pid);
  if (!Number.isFinite(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export async function waitForProcessExit(pid, {
  timeoutMs = 30000,
  pollMs = 150,
  isAlive = isPidAlive,
  sleep = defaultSleep,
  now = Date.now,
} = {}) {
  const deadline = now() + Math.max(0, Number(timeoutMs) || 0);
  while (true) {
    let alive = true;
    try {
      alive = await isAlive(pid);
    } catch {
      alive = true;
    }
    if (alive !== true) return true;
    if (now() >= deadline) return false;
    await sleep(pollMs);
  }
}

function markAborted(file, nonce, code, now) {
  const request = readJson(file);
  if (!request || request.nonce !== nonce) return;
  request.abortedAt = new Date(now()).toISOString();
  request.abortReason = code;
  writeJson(file, request);
}

/**
 * 控制器：旧实例用它记下被拦目标、发起一次重启、等待新实例 ack，然后体面退出。
 * 新实例用它复核两端权限、保存报告，并继续提供同一个入口。
 */
export function createElevationRestart({
  stateDir,
  version = '',
  probeSelf,
  probeTarget,
  launch,
  shutdown,
  buildCommand,
  shellPid = 0,
  now = Date.now,
  sleep = defaultSleep,
  ackTimeoutMs = 30000,
  pollMs = 200,
  shutdownDelayMs = 250,
  processId = process.pid,
  targetAlive = isPidAlive,
  initialRequest = null,
  log = () => {},
} = {}) {
  const files = restartFiles(stateDir);
  const selfProbe = typeof probeSelf === 'function' ? probeSelf : () => probeSelfPrivilege();
  const targetProbe = typeof probeTarget === 'function' ? probeTarget : async () => ({ ok: false, code: 'TARGET_PROBE_UNAVAILABLE' });
  const launcher = typeof launch === 'function' ? launch : launchElevatedProcess;
  const commandBuilder = typeof buildCommand === 'function' ? buildCommand : buildRelaunchCommand;
  const stop = typeof shutdown === 'function' ? shutdown : () => Promise.resolve();
  let self = null;
  const initialTarget = sanitizeElevationTarget(initialRequest);
  let lastRequest = initialTarget
    ? {
        ...initialTarget,
        ...(initialRequest?.at ? { at: String(initialRequest.at) } : {}),
        source: normalizeElevationSource(initialRequest?.source),
      }
    : null;
  let restartReport = null;
  let inFlight = false;
  let restarting = false;
  let verifying = false;
  let lastError = '';

  async function readSelf() {
    try {
      const result = await selfProbe();
      self = result && typeof result === 'object' ? result : { ok: false, elevated: false, error: '权限探测没有回执' };
    } catch (error) {
      self = { ok: false, elevated: false, integrity: 'unknown', error: String(error?.message ?? error) };
    }
    return self;
  }

  async function probeTargetSafe(target) {
    try {
      return await targetProbe(target);
    } catch (error) {
      return { ok: false, code: 'TARGET_PROBE_FAILED', error: String(error?.message ?? error) };
    }
  }

  async function targetStillNeedsRestart(target) {
    let alive = true;
    try {
      alive = await targetAlive(target.pid);
    } catch {
      alive = null;
    }
    if (alive === false) return { ok: false, code: 'NO_LONGER_REQUIRED', message: '目标进程已经不在，不需要重启。' };
    const probe = await probeTargetSafe(target);
    if (probe?.ok === true && probe.elevated !== true) {
      return { ok: false, code: 'NO_LONGER_REQUIRED', message: '目标进程已不再比见行权限高，不需要重启。' };
    }
    return { ok: true };
  }

  function noteRequest(target, source = '') {
    const clean = sanitizeElevationTarget(target);
    if (!clean) return null;
    lastRequest = {
      ...clean,
      at: new Date(now()).toISOString(),
      source: normalizeElevationSource(source || target?.source),
    };
    // 新的一次拦截取代上一次的复核结论，否则旧报告会一直压在新请求上面。
    restartReport = null;
    return lastRequest;
  }

  async function beginRestart({ target = lastRequest, force = false, sessionId = '', source = '' } = {}) {
    const wanted = sanitizeElevationTarget(target);
    const wantedSession = sanitizeSessionId(sessionId);
    const wantedSource = normalizeElevationSource(source || target?.source || lastRequest?.source);
    if (inFlight || restarting) {
      return { ok: false, code: 'RESTART_IN_PROGRESS', message: '已经在重启中，请等 Windows UAC 提示，不要重复点。' };
    }
    inFlight = true;
    try {
      restartReport = null;
      await readSelf();
      const decided = decideRestart({ self, target: wanted, force });
      if (!decided.ok) return decided;
      if (!force && wanted) {
        const still = await targetStillNeedsRestart(wanted);
        if (!still.ok) return still;
      }
      const nonce = randomBytes(16).toString('hex');
      removeFile(files.ack);
      removeFile(files.request);
      const shellNow = typeof shellPid === 'function' ? shellPid() : shellPid;
      const request = {
        schema: 1,
        nonce,
        at: new Date(now()).toISOString(),
        oldPid: processId,
        target: wanted,
        force: force === true,
        shellPid: Number(shellNow) || 0,
        version: String(version ?? ''),
        source: wantedSource,
        ...(wantedSession ? { sessionId: wantedSession } : {}),
      };
      if (!writeJson(files.request, request)) {
        return { ok: false, code: 'REQUEST_WRITE_FAILED', message: '写不下重启请求文件；旧实例保持原样。' };
      }
      let command;
      try {
        command = await commandBuilder({
          execPath: process.execPath,
          argv: process.argv,
          cwd: process.cwd(),
          nonce,
          oldPid: processId,
          shellPid: request.shellPid,
        });
      } catch (error) {
        markAborted(files.request, nonce, 'COMMAND_FAILED', now);
        return { ok: false, code: 'COMMAND_FAILED', message: `拼不出重启命令：${error?.message ?? error}` };
      }
      let launched;
      try {
        launched = await launcher({
          file: command.file,
          args: command.args,
          cwd: command.cwd,
          env: process.env,
          processId,
        });
      } catch (error) {
        launched = { ok: false, code: 'UAC_FAILED', error: error?.message ?? String(error) };
      }
      if (!launched?.ok) {
        const code = launched?.code || 'UAC_FAILED';
        markAborted(files.request, nonce, code, now);
        return {
          ok: false,
          code,
          message: launched?.error || '没能请出管理员权限；旧实例保持原样。',
        };
      }
      const deadline = now() + Math.max(0, Number(ackTimeoutMs) || 0);
      while (true) {
        await sleep(pollMs);
        const ack = readJson(files.ack);
        if (ack && ack.nonce === nonce) {
          if (ack.self?.ok !== true || ack.self?.elevated !== true) {
            markAborted(files.request, nonce, 'NEW_NOT_ELEVATED', now);
            return {
              ok: false,
              code: 'NEW_NOT_ELEVATED',
              message: '新启动的见行没有拿到管理员权限；旧实例保持原样，没有继续操作。',
            };
          }
          restarting = true;
          const wait = Math.max(0, Number(shutdownDelayMs) || 0);
          void sleep(wait).then(() => stop()).catch((error) => log(`停止旧实例失败：${error?.message ?? error}`));
          return {
            ok: true,
            code: 'RESTARTING',
            message: '新实例已确认拿到管理员权限；旧实例马上退出，当前页面会断开。',
          };
        }
        if (now() >= deadline) {
          markAborted(files.request, nonce, 'ACK_TIMEOUT', now);
          return {
            ok: false,
            code: 'ACK_TIMEOUT',
            message: '等待新实例确认超时；旧实例保持原样，请检查是否出现了新的见行窗口。',
          };
        }
      }
    } catch (error) {
      lastError = String(error?.message ?? error);
      return { ok: false, code: 'RESTART_FAILED', message: `重启请求没有完成：${lastError}；旧实例保持原样。` };
    } finally {
      if (!restarting) inFlight = false;
    }
  }

  async function verifyAfter({ target = null } = {}) {
    verifying = true;
    try {
      await readSelf();
      const report = await verifyAfterRestart({
        self,
        target: sanitizeElevationTarget(target) ?? lastRequest,
        isAlive: async (pid) => {
          try {
            return await targetAlive(pid);
          } catch {
            return null;
          }
        },
        probeTarget: (clean) => probeTargetSafe(clean),
        now,
      });
      restartReport = report;
      return report;
    } finally {
      verifying = false;
    }
  }

  async function snapshot() {
    await readSelf();
    return {
      self: sanitizeSelf(self),
      lastRequest,
      restartReport,
      inFlight,
      restarting,
      verifying,
    };
  }

  return {
    noteRequest,
    beginRestart,
    verifyAfter,
    snapshot,
    setReport(report) {
      restartReport = report ?? null;
    },
    get lastRequest() { return lastRequest; },
    get restartReport() { return restartReport; },
    get lastError() { return lastError; },
  };
}

/**
 * 新实例启动最前面走的接续：读请求 → 写 ack → 等旧 pid 退出。
 * 任何一步不成立都返回 shouldStart:false，让新进程别再起一个服务。
 */
export async function acknowledgeRestart({
  stateDir,
  nonce,
  probeSelf,
  waitForExit = waitForProcessExit,
  timeoutMs = 30000,
  pollMs = 150,
  now = Date.now,
  processId = process.pid,
} = {}) {
  const files = restartFiles(stateDir);
  const request = readJson(files.request);
  if (!request) return { shouldStart: false, code: 'NO_REQUEST', message: '没有找到重启请求文件。' };
  if (!nonce || request.nonce !== nonce) {
    return { shouldStart: false, code: 'NONCE_MISMATCH', message: '重启请求的编号对不上；这次不起新实例。' };
  }
  if (request.abortedAt) {
    return {
      shouldStart: false,
      code: 'RESTART_ABORTED',
      message: '这次重启已经在旧实例那边取消或超时；本次不起新实例。',
      request,
    };
  }
  const selfProbe = typeof probeSelf === 'function' ? probeSelf : () => probeSelfPrivilege();
  let self;
  try {
    self = await selfProbe();
  } catch (error) {
    self = { ok: false, elevated: false, integrity: 'unknown', error: String(error?.message ?? error) };
  }
  writeJson(files.ack, {
    schema: 1,
    nonce,
    at: new Date(now()).toISOString(),
    newPid: processId,
    self,
  });
  if (self?.ok !== true || self?.elevated !== true) {
    return {
      shouldStart: false,
      code: 'SELF_NOT_ELEVATED',
      message: '新进程没有拿到管理员权限；不起服务，旧实例会保持原样。',
      self,
      request,
    };
  }
  const exited = await waitForExit(request.oldPid, { timeoutMs, pollMs });
  if (!exited) {
    return {
      shouldStart: false,
      code: 'OLD_PROCESS_STILL_RUNNING',
      message: '旧实例还没有退出；不抢它的端口，本次不起新服务。',
      self,
      request,
    };
  }
  return { shouldStart: true, code: 'READY', self, request };
}
