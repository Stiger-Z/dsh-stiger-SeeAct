/**
 * kbcrypt.mjs —— 知识包「签名 + 加密」的唯一实现（2026-11-18，0.79.0）。
 *
 * 口径见 `00、DSH助手\reports\知识包加密-B档-设计-2026-11-18.md`，别凭记忆改这里：
 *
 *   · **包内层 `kb1:`** —— 正文用 `HKDF(pepper, salt, info=包/场景)` 加密。pepper 编进程序，
 *     这一层只做到「拿到 zip 的人不能解压就读正文」，**不承诺**防住有心人（逆向总能拿到 pepper）。
 *   · **落盘层 `kb2:`** —— 导入时立刻用**本机密钥**重新封一遍。本机密钥是 32 字节随机数，
 *     用 `protectSecret()`（DPAPI 优先 / AES 兜底）封在 `<状态目录>\.kb-key`。
 *     于是 `data\scenes` 整个拷到别的机器、或换一个 Windows 用户，正文就解不开（`locked`）。
 *     这一层才是「防扩散」真正起作用的那层。
 *   · **签名** —— manifest 去掉 `sig` 后的规范化 JSON 交 Ed25519 签；客户端只认内置公钥，
 *     对不上整包拒。挡「客户改口径」与「伪造官方包」。
 *
 * 三条硬口径：
 *   ① 明文 = 人自己写的场景（`kb save`）；`kb2:` = 包带来的。导出/列表必须分得清。
 *   ② 解不开不许崩：回 `locked`，让上层说「本机未解锁（这包是在别的机器上装的）」。
 *   ③ 不静默降级：签名对不上永远拒；`--force` 也不放行。
 */
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign as edSign, verify as edVerify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { protectSecret, revealSecret } from '../core/dpapi.mjs';
import { stateDir } from '../license/license.mjs';
import { KB_PUBLIC_PEMS } from './kbkey.mjs';

/** 包内层前缀（pepper 派生，跟包走）。 */
export const PKG_PREFIX = 'kb1';
/** 落盘层前缀（本机密钥派生，跟机器/用户走）。 */
export const LOCAL_PREFIX = 'kb2';

/**
 * 包内层 pepper：32 字节常量，工坊侧有一份**逐字相同**的拷贝（`10、知识工坊\src\kb\kbcrypt.mjs`）。
 * 两边不一致 → 工坊打的加密包客户端装不上（台架第 8 条钉住这件事）。
 */
export const KB_PEPPER = Buffer.from('937a49fa8e4459e463958a6e13c7e9cb53b318a09e392235c8fd89fab7dfc77b', 'hex');

const ALG = 'aes-256-gcm';
const IV_BYTES = 12;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
/** frontmatter 块（与 `parseScene` 的判据逐字同源，别各写一套）。 */
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const SEALED_RE = /^(kb1|kb2):/;

export class KbCryptError extends Error {
  constructor(message, code = 'KB_CRYPT') {
    super(message);
    this.name = 'KbCryptError';
    this.code = code;
  }
}

/** 规范化 JSON：键名升序、无空白。签名与验签都用它，换写法等于换协议。 */
export function canonicalJson(value) {
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = {};
      for (const key of Object.keys(node).sort()) {
        if (node[key] === undefined) continue;
        out[key] = walk(node[key]);
      }
      return out;
    }
    return node;
  };
  return JSON.stringify(walk(value));
}

const derive = (ikm, salt, info) => Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(info, 'utf8'), KEY_BYTES));

/** 新包的盐（16 字节 base64）。 */
export function newSalt() {
  return randomBytes(SALT_BYTES).toString('base64');
}

const pkgInfo = (pkgName, folder) => `seeact-kb/pkg/${pkgName}/${folder}`;
const localInfo = (folder) => `seeact-kb/local/${folder}`;

function seal(key, plain, info) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALG, key, iv);
  cipher.setAAD(Buffer.from(info, 'utf8'));
  const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${body.toString('base64')}`;
}

function open(key, token, info) {
  const [ivB64, tagB64, bodyB64] = String(token).split(':');
  if (!ivB64 || !tagB64 || !bodyB64) throw new KbCryptError('密文段不全', 'KB_BAD_CIPHER');
  const decipher = createDecipheriv(ALG, key, Buffer.from(ivB64, 'base64'));
  decipher.setAAD(Buffer.from(info, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  try {
    return Buffer.concat([decipher.update(Buffer.from(bodyB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new KbCryptError('解不开（换了机器 / 换了 Windows 用户 / 文件被改过）', 'KB_LOCKED');
  }
}

/* ---------------------------------------------------------------- 本机密钥 */

/** 本机密钥文件：`<状态目录>\.kb-key`（内容是 protectSecret 的 token，不是密钥本身）。 */
export function localKeyFile(dir = stateDir()) {
  return join(dir, '.kb-key');
}

let masterCache = null;
let masterFrom = '';

/**
 * 取本机主密钥（32 字节），没有就生成一份。进程内缓存 —— DPAPI 一次要起一次 PowerShell，
 * 每个场景都去解一次会把 `readScenes` 拖成十几秒。
 */
export function localMasterKey({ keyFile, reset = false } = {}) {
  const file = keyFile || localKeyFile();
  if (!reset && masterCache && masterFrom === file) return masterCache;
  if (masterCache && masterFrom !== file) {
    masterCache = null;
    masterFrom = '';
  }
  let key;
  if (existsSync(file)) {
    const token = readFileSync(file, 'utf8').trim();
    if (!token) throw new KbCryptError(`本机密钥文件是空的：${file}`, 'KB_NO_LOCAL_KEY');
    // 0.85.9：读不出来要分清「这次没读成」和「这不是本机的密钥」——
    // 前者重试就好，后者只能重装包。塌成一句「解不开」会把人引向完全错误的处置。
    let plain;
    try {
      plain = revealSecret(token);
    } catch (error) {
      const transient = error?.code === 'DPAPI_UNAVAILABLE';
      throw new KbCryptError(
        `本机密钥读不出来：${file} —— ${error?.message ?? error}`,
        transient ? 'KB_KEY_UNREADABLE' : 'KB_NO_LOCAL_KEY',
      );
    }
    key = Buffer.from(plain, 'base64');
    if (key.length !== KEY_BYTES) throw new KbCryptError(`本机密钥长度不对（${key.length}）`, 'KB_NO_LOCAL_KEY');
  } else {
    key = randomBytes(KEY_BYTES);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${protectSecret(key.toString('base64'))}\n`, 'utf8');
  }
  masterCache = key;
  masterFrom = file;
  return key;
}

/** 台架用：丢掉缓存（模拟「另一台机器」时换 keyFile）。 */
export function resetLocalMasterKey() {
  masterCache = null;
  masterFrom = '';
}

/* ---------------------------------------------------------------- 正文封装 */

export const isSealedBody = (body) => SEALED_RE.test(String(body ?? '').trim());

/**
 * 把一个场景文件的正文封起来，返回新的整份文件文本。
 * @param {string} text 完整 scene.md 文本
 * @param {{mode:'pkg'|'local', folder:string, salt?:string, pkgName?:string, keyFile?:string}} opts
 */
export function sealSceneText(text, opts) {
  const source = String(text ?? '');
  const m = source.match(FRONTMATTER_RE);
  if (!m) throw new KbCryptError('这份 scene.md 没有 frontmatter，封不了', 'KB_BAD_SCENE');
  const body = source.slice(m[0].length).trim();
  if (!body) return source; // 空正文不封（封了也没内容，反而让「有没有正文」的检查失真）
  if (isSealedBody(body)) return source;
  const { mode, folder } = opts;
  const token = mode === 'pkg'
    ? seal(derive(KB_PEPPER, Buffer.from(String(opts.salt ?? ''), 'base64'), pkgInfo(opts.pkgName, folder)), body, pkgInfo(opts.pkgName, folder))
    : seal(derive(localMasterKey({ keyFile: opts.keyFile }), Buffer.alloc(0), localInfo(folder)), body, localInfo(folder));
  return `${m[0]}\n${mode === 'pkg' ? PKG_PREFIX : LOCAL_PREFIX}:${token}\n`;
}

/**
 * 解一份场景文件的正文。明文原样返回；解不开抛 `KB_LOCKED`。**不在这里吞异常** ——
 * 由调用方决定是「标 locked」还是「整包拒」。
 */
export function openSceneText(text, opts = {}) {
  const source = String(text ?? '');
  const m = source.match(FRONTMATTER_RE);
  if (!m) return source;
  const body = source.slice(m[0].length).trim();
  if (!isSealedBody(body)) return source;
  const at = body.indexOf(':');
  const kind = body.slice(0, at);
  const token = body.slice(at + 1);
  const folder = String(opts.folder ?? '');
  let plain;
  if (kind === LOCAL_PREFIX) {
    plain = open(derive(localMasterKey({ keyFile: opts.keyFile }), Buffer.alloc(0), localInfo(folder)), token, localInfo(folder));
  } else {
    const salt = Buffer.from(String(opts.salt ?? ''), 'base64');
    if (!salt.length) throw new KbCryptError('包内密文缺盐（manifest 里没有 enc.salt）', 'KB_BAD_MANIFEST');
    const pkgName = String(opts.pkgName ?? '');
    plain = open(derive(KB_PEPPER, salt, pkgInfo(pkgName, folder)), token, pkgInfo(pkgName, folder));
  }
  return `${m[0]}\n${plain}\n`;
}

/** 只取正文（不解封），给「要不要封」的判断用。 */
export function bodyOf(text) {
  const source = String(text ?? '');
  const m = source.match(FRONTMATTER_RE);
  return m ? source.slice(m[0].length).trim() : source.trim();
}

/**
 * 取签名私钥（打包时用）。私钥**不在仓库里**，本模块也**不猜路径**（`src` 里按 `..` 爬去找工作区
 * 是 2026-11-12 记过的坑，`tools\check-paths.mjs` 会红）：只认两处 ——
 *   ① 调用方直接给的 pem 文本（`packPackage({ privateKeyPem })`，发版脚本 / CLI `--key` 走这条）；
 *   ② 环境变量 `SEEACT_KB_KEY` 指向的 pem（CI 或临时用）。
 * 找不到就抛，别静默打成「未签名包」—— 发布包漏签是事故，不是降级。
 */
export function loadKbPrivateKey(explicitPem = '') {
  if (explicitPem) return String(explicitPem);
  const fromEnv = process.env.SEEACT_KB_KEY;
  if (fromEnv && existsSync(fromEnv)) return readFileSync(fromEnv, 'utf8');
  throw new KbCryptError(
    '找不到知识包签名私钥：用 --key <pem> 指定，或设环境变量 SEEACT_KB_KEY（发版脚本会自动带上）；'
      + '不想签名就明确不签（encrypt 仍可用）',
    'KB_NO_PRIVATE_KEY',
  );
}

/* ---------------------------------------------------------------- 签名 */
export function signManifest(manifest, privateKeyPem) {
  const { sig: _ignored, ...rest } = manifest ?? {};
  const key = createPrivateKey(privateKeyPem);
  return edSign(null, Buffer.from(canonicalJson(rest), 'utf8'), key).toString('base64');
}

/**
 * 验签。`pems` 默认取内置公钥（`kbkey.mjs`）。
 * @returns {{ok:boolean, reason:string}}
 */
export function verifyManifest(manifest, pems = KB_PUBLIC_PEMS) {
  const sig = manifest?.sig;
  if (!sig || typeof sig !== 'string') return { ok: false, reason: '没签名' };
  const { sig: _ignored, ...rest } = manifest;
  const data = Buffer.from(canonicalJson(rest), 'utf8');
  const raw = Buffer.from(sig, 'base64');
  for (const pem of Array.isArray(pems) ? pems : [pems]) {
    try {
      if (edVerify(null, data, createPublicKey(pem), raw)) return { ok: true, reason: '' };
    } catch {
      /* 这把公钥形状不对，试下一把 */
    }
  }
  return { ok: false, reason: '签名对不上（这包被改过，或者不是我们出的）' };
}
