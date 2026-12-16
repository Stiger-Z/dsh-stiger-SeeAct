/**
 * 完整性封条（只对受保护分发物生效）。
 *
 * 分发物根目录有一份 `seal.json`：
 *   `{ "body": "<一串 JSON 文本>", "sig": "<Ed25519 签名（base64）>" }`
 * body 里是 `{ v, exe: {size, sha256}, files: { "<相对路径>": "<sha256>" } }`。
 *
 * 启动时（`__SEEACT_SEALED__` 由构建注入）：
 *   1. 用内置公钥验 `sig` —— 改 `seal.json` 里任何一个字节都验不过；
 *   2. 算 `SeeAct.exe` 自己的 sha256 与 size —— 换掉/打了补丁的 exe 立刻暴露；
 *   3. 逐个校验随包脚本（PowerShell）与 prompts 的 sha256 —— 换脚本同样暴露。
 *
 * 失败就**拒绝启动**（exit 5）并给中文提示。这挡不住「会改程序的人」，但能把「改一下就用」
 * 变成「要改二进制、还要重算签名（没有私钥做不到）」；口径见 `docs\分发版-开箱即用与注册.md`。
 */
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { installRoot } from '../core/paths.mjs';
import { PUBLIC_KEY_PEM } from './license.mjs';

/** 只有受保护分发物才校验：插件（link: 源码）与自检一律跳过。 */
export const SEALED = typeof __SEEACT_SEALED__ === 'boolean' ? __SEEACT_SEALED__ : false;

const sha256File = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

export class SealError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SealError';
    this.exitCode = 5;
  }
}

/**
 * 校验封条。通过返回 `{ ok:true, files }`；不通过抛 `SealError`。
 * `SEEACT_SKIP_SEAL=1` 可跳过（仅排障用，写在文档里但不写进安装器）。
 */
export function verifySeal() {
  if (!SEALED) return { ok: true, skipped: 'not-sealed' };
  if (process.env.SEEACT_SKIP_SEAL === '1') return { ok: true, skipped: 'env' };

  const root = installRoot();
  const sealFile = join(root, 'seal.json');
  let seal;
  try {
    seal = JSON.parse(readFileSync(sealFile, 'utf8'));
  } catch {
    throw new SealError(
      `安装不完整：缺 ${sealFile}。\n请重新运行安装程序（或直接跑分发包里的 安装.cmd）。`,
    );
  }
  if (typeof seal?.body !== 'string' || typeof seal?.sig !== 'string') {
    throw new SealError('安装不完整：seal.json 格式不对，请重新运行安装程序。');
  }
  let body;
  try {
    body = JSON.parse(seal.body);
  } catch {
    throw new SealError('安装不完整：seal.json 内容解不开，请重新运行安装程序。');
  }

  // 1) 签名
  let good = false;
  try {
    const key = createPublicKey({ key: PUBLIC_KEY_PEM, format: 'pem' });
    good = edVerify(null, Buffer.from(seal.body, 'utf8'), key, Buffer.from(seal.sig, 'base64'));
  } catch {
    good = false;
  }
  if (!good) {
    throw new SealError('程序文件被改动过（封条签名对不上）。请重新安装，别用改过的副本。');
  }

  // 2) 主程序
  const exe = process.execPath;
  const expect = body?.exe ?? {};
  let size = -1;
  let hash = '';
  try {
    size = statSync(exe).size;
    hash = sha256File(exe);
  } catch {
    throw new SealError('读不到主程序文件，无法校验完整性。请重新安装。');
  }
  if (Number(expect.size) !== size || String(expect.sha256) !== hash) {
    throw new SealError(
      '主程序被替换或打补丁了（sha256 与封条不符）。\n请重新运行安装程序；若是我们自己发的更新，请装上原版。',
    );
  }

  // 3) 随包文件（脚本 / prompts / 文档）
  const problems = [];
  for (const [relative, want] of Object.entries(body?.files ?? {})) {
    const file = join(root, relative);
    try {
      if (sha256File(file) !== String(want)) problems.push(`${relative}（内容不符）`);
    } catch {
      problems.push(`${relative}（缺失）`);
    }
  }
  if (problems.length) {
    throw new SealError(
      `安装文件不完整或被改动：\n  ${problems.slice(0, 8).join('\n  ')}${problems.length > 8 ? `\n  …共 ${problems.length} 项` : ''}\n请重新运行安装程序。`,
    );
  }
  return { ok: true, files: Object.keys(body.files ?? {}).length };
}
