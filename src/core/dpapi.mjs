/**
 * dpapi.mjs —— 「本机加密存放」的唯一实现（0.29.0 从 `src\mcp\envs.mjs` 抽出来共用）。
 *
 * 为什么抽：以前只有 ERP 应用密钥用它；0.29.0 起**打字用的凭据**（`act type secret:"名字"` 的那份值）
 * 也要落盘加密，两个地方各写一套 DPAPI/AES 的话，换算法那天会漏改一边。
 *
 * 口径（别改坏）：
 *   · **DPAPI（CurrentUser）优先**：密文只有**同一台机器、同一个 Windows 用户**解得开 —— 配置能拷走，密码拷不走；
 *   · **AES-256-GCM 兜底**：DPAPI 不可用的极简环境退回「本机随机密钥文件」（文件权限本身就是边界），
 *     密文带 `aes1:` 前缀，两种格式可共存，解的时候按前缀分派；
 *   · **失败就说清**：解不开就是解不开（换机器 / 换用户 / 文件被动过），不返回空串冒充成功。
 */
import { execFile, execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { stateDir } from '../license/license.mjs';

/** 默认的 AES 兜底密钥文件（agent 凭据用；ERP 那边自己指到 mcp 目录）。 */
export function defaultKeyFile() {
  return join(stateDir(), 'secret.key');
}

function powershell(script, env) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'], // 失败时的 stderr 是 PowerShell 红字，别吐到界面上；我们自己报中文
  }).trim();
}

const DPAPI_PROTECT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Security',
  '$raw = [Text.Encoding]::UTF8.GetBytes([Environment]::GetEnvironmentVariable("SEEACT_PLAIN"))',
  '$enc = [Security.Cryptography.ProtectedData]::Protect($raw, $null, "CurrentUser")',
  '[Convert]::ToBase64String($enc)',
].join('; ');

let protectorKind = null; // 'dpapi' | 'aes1'

/**
 * 进程内明文缓存（0.84.5）：密文 → 明文。
 *
 * 为什么非要有：DPAPI 这一档每次解密都要起一个 `powershell.exe`（本机实测 1.5–1.9 秒）。
 * 免费池三把 key → 一次 `freeView()` 5.7 秒、`/api/config` 11.6 秒 —— 用户看到的
 * 「打开模型菜单特别慢 / 设置打开很慢 / 免费额度加载很慢 / 切模型很慢」全是它。
 * 明文只在内存里、不落盘；用户换了 key 就是新密文，旧条目自然再也不命中。
 */
const plainCache = new Map();
const PLAIN_CACHE_MAX = 64;

function rememberPlain(token, plain) {
  if (typeof plain !== 'string') return;
  if (plainCache.size >= PLAIN_CACHE_MAX) plainCache.delete(plainCache.keys().next().value);
  plainCache.set(token, plain);
}

/**
 * 一次 PowerShell 解 N 条（stdin 收 JSON 数组，一行一条结果，解不开的那条写 `-`）。
 * 批量是刚需：N 条各起一次 PowerShell 是 N × 1.9 秒，一次装进去是 1 × 1.9 秒。
 */
const DPAPI_REVEAL_MANY = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Security',
  '$all = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  'foreach ($b64 in @($all)) {',
  '  try {',
  '    $enc = [Convert]::FromBase64String([string]$b64)',
  '    $dec = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, "CurrentUser")',
  '    [Console]::Out.WriteLine([Convert]::ToBase64String($dec))',
  '  } catch { [Console]::Out.WriteLine("-") }',
  '}',
].join('\n');

/**
 * 批量解 DPAPI 密文（入参是**去掉 `dpapi:` 前缀**的那段 base64）。解不开的位置是 null。
 *
 * 0.85.9：多回一个 `ran` ——「PowerShell 根本没跑起来」和「跑了、DPAPI 明确说解不开」
 * 是两件完全不同的事：前者是临时故障（该重试、别吓人），后者才是换机器/换用户。
 * 以前两种情况都塌成 null，上层于是把一次超时报成「这包是在别的机器上装的」（2026-11-20 现场：
 * 73 个场景全被标成 locked，其实 73/73 都能解）。
 *
 * @returns {{plains:(string|null)[], ran:boolean}}
 */
function dpapiRevealMany(payloads) {
  if (!payloads.length) return { plains: [], ran: false };
  let stdout = '';
  try {
    stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', DPAPI_REVEAL_MANY], {
      input: JSON.stringify(payloads),
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    return { plains: payloads.map(() => null), ran: false }; // 整段 PowerShell 都没起来：不是「解不开」，是「没跑成」
  }
  const lines = String(stdout).split(/\r?\n/);
  const plains = payloads.map((_, index) => {
    const line = String(lines[index] ?? '').trim();
    if (!line || line === '-') return null;
    try { return Buffer.from(line, 'base64').toString('utf8'); } catch { return null; }
  });
  // 一行结果都没有（连 `-` 都没有）= 脚本没跑到输出，当没跑成；有 `-` 才是 DPAPI 真拒了
  const ran = lines.some((line) => String(line ?? '').trim().length > 0);
  return { plains, ran };
}

/** `aes1:` 那一档的解法（本机密钥文件，不经 PowerShell，本来就是毫秒级）。 */
function revealAes(token, keyFile) {
  const rest = token.slice('aes1:'.length);
  const [ivB64, tagB64, bodyB64] = rest.split(':');
  if (!ivB64 || !tagB64 || !bodyB64) throw new Error('密钥格式不对（aes1 段不全）');
  const decipher = createDecipheriv('aes-256-gcm', aesKey(keyFile || defaultKeyFile()), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(bodyB64, 'base64')), decipher.final()]).toString('utf8');
}

/**
 * 一次解很多把（0.84.5）：先看内存里解过的，剩下的**合并成一次** PowerShell。
 *
 * @param {string[]} tokens 密文（带算法前缀）
 * @returns {Map<string,string>} 解出来的那些；解不开的不在表里（调用方自己判，别把失败当空串）
 */
export function revealSecrets(tokens) {
  const out = new Map();
  const dpapi = [];
  for (const raw of tokens || []) {
    const token = String(raw ?? '');
    if (!token) continue;
    if (plainCache.has(token)) { out.set(token, plainCache.get(token)); continue; }
    if (token.startsWith('dpapi:')) { dpapi.push(token); continue; }
    if (token.startsWith('aes1:')) {
      try {
        const plain = revealAes(token);
        rememberPlain(token, plain);
        out.set(token, plain);
      } catch { /* 坏密文：留给调用方当「解不开」 */ }
    }
  }
  if (dpapi.length) {
    const { plains } = dpapiRevealMany(dpapi.map((token) => token.slice('dpapi:'.length)));
    dpapi.forEach((token, index) => {
      const plain = plains[index];
      if (typeof plain !== 'string') return;
      rememberPlain(token, plain);
      out.set(token, plain);
    });
  }
  return out;
}

/**
 * 异步预热（0.84.5）：服务一启动就把要用的密文解进内存。
 *
 * **为什么是异步**：同步的 `execFileSync` 会把事件循环占住 2 秒 —— 窗口首帧、接口全都跟着等。
 * 这里用 `execFile`，界面该怎么起怎么起；万一请求先到了，它自己同步解一次（多花一次，结论一样）。
 *
 * @param {string[]} tokens
 * @returns {Promise<number>} 这次解出来几条
 */
export function warmSecrets(tokens) {
  const todo = [];
  for (const raw of tokens || []) {
    const token = String(raw ?? '');
    if (!token || plainCache.has(token)) continue;
    if (!token.startsWith('dpapi:')) continue;
    if (!todo.includes(token)) todo.push(token);
  }
  if (!todo.length) return Promise.resolve(0);
  const payloads = todo.map((token) => token.slice('dpapi:'.length));
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', DPAPI_REVEAL_MANY], {
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      }, (error, stdout) => {
        if (error) return resolve(0);
        const lines = String(stdout || '').split(/\r?\n/);
        let got = 0;
        todo.forEach((token, index) => {
          const line = String(lines[index] ?? '').trim();
          if (!line || line === '-') return;
          try {
            rememberPlain(token, Buffer.from(line, 'base64').toString('utf8'));
            got += 1;
          } catch { /* 这条没解出来就留空 */ }
        });
        resolve(got);
      });
    } catch {
      return resolve(0);
    }
    // stdin 提前关掉（子进程起不来时的 EPIPE）只该当"没解出来"，别变成未捕获异常
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payloads));
  });
}

function aesKey(file) {
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, randomBytes(32).toString('hex'), 'utf8');
  }
  const hex = readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(`本机密钥文件坏了：${file}（应是 64 位十六进制）`);
  return Buffer.from(hex, 'hex');
}

/** 本机能不能用 DPAPI（缓存一次，失败就永久走 AES，不再每次等 PowerShell）。 */
export function secretProtector() {
  if (protectorKind) return protectorKind;
  try {
    const out = powershell(DPAPI_PROTECT, { SEEACT_PLAIN: 'seeact' });
    if (!out) throw new Error('DPAPI 没有返回密文');
    protectorKind = 'dpapi';
  } catch {
    protectorKind = 'aes1';
  }
  return protectorKind;
}

/**
 * 明文 → 可落盘的密文（带算法前缀）。
 *
 * @param {string} plain
 * @param {{keyFile?: string}} [options]  AES 兜底时的密钥文件位置
 */
export function protectSecret(plain, { keyFile } = {}) {
  const text = String(plain ?? '');
  if (!text) throw new Error('要加密的内容是空的');
  if (secretProtector() === 'dpapi') {
    const token = `dpapi:${powershell(DPAPI_PROTECT, { SEEACT_PLAIN: text })}`;
    rememberPlain(token, text); // 刚填进来的 key 立刻能用，不用再起一次 PowerShell 解回来
    return token;
  }
  const key = aesKey(keyFile || defaultKeyFile());
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const token = `aes1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${body.toString('base64')}`;
  rememberPlain(token, text);
  return token;
}

/**
 * 密文 → 明文；解不开时抛（换机器、DPAPI 用户变了、文件被改）。
 *
 * 0.85.9：两种失败分开报 —— `DPAPI_UNAVAILABLE`（这次没跑起来，重试一次再判）与
 * `DPAPI_REJECTED`（跑了、明确拒绝 = 真不是本机的）。上层据此决定说「重试」还是说「换机器了」。
 *
 * @param {string} token
 * @param {{keyFile?: string}} [options]
 */
export function revealSecret(token, { keyFile } = {}) {
  const raw = String(token ?? '');
  const cached = plainCache.get(raw);
  if (cached !== undefined) return cached;
  const at = raw.indexOf(':');
  if (at <= 0) throw new Error('密钥格式不对（缺算法前缀）');
  const kind = raw.slice(0, at);
  if (kind === 'dpapi') {
    // 「没跑起来」重试一次：一次超时/被杀不能让人以为整库都换了机器
    let ran = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = dpapiRevealMany([raw.slice(at + 1)]);
      const plain = res.plains[0];
      if (typeof plain === 'string') {
        rememberPlain(raw, plain);
        return plain;
      }
      ran = res.ran;
      if (ran) break; // DPAPI 明确拒了，再来一次也一样
    }
    const error = new Error(ran
      ? '解不开（换了机器 / 换了 Windows 用户 / 文件被改过）—— 重新录一次'
      : 'Windows 的 DPAPI 这次没跑起来（powershell 起不来 / 超时 / 被杀软拦了）—— 这不是换了机器，重试通常就好');
    error.code = ran ? 'DPAPI_REJECTED' : 'DPAPI_UNAVAILABLE';
    throw error;
  }
  if (kind === 'aes1') {
    const plain = revealAes(raw, keyFile);
    rememberPlain(raw, plain);
    return plain;
  }
  throw new Error(`不认识的密钥算法：${kind}`);
}
