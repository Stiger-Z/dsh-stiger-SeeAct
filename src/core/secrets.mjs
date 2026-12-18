/**
 * secrets.mjs —— 打字用的凭据（0.29.0 · D：「密码不进模型」）。
 *
 * 为什么需要它：`act type` 的 `text` 是**模型给的**。让模型填密码，就等于把密码抄进
 * 提示词、回执、trace 和会话日志里 —— 这是 Grok Bot 反面教材里最常被客户问的一条。
 * 这里的做法是「模型只知道名字，值由本机给」：
 *
 *   模型：`act({action:"type", id:"e12", secret:"erp.password"})`
 *   本机：`SEEACT_SECRET_ERP_PASSWORD`（环境变量，计划任务/服务场景）或凭据库（DPAPI 密文）
 *   回执：`已输入 12 个字符（secret:erp.password，内容不显示）`
 *
 * 口径：
 *   · **值只在内存里过一手**：解析出来的明文直接交给引擎（SendInput 路径），不写日志、不进 trace、不回执；
 *   · **查不到就失败，不猜**：`SECRET_MISSING` 说清「名字叫什么、两种录入办法」；
 *   · **名字有规矩**：小写字母开头，`[a-z0-9._-]{0,63}` —— 因为它要能一对一映射成环境变量名；
 *   · **落盘只有密文**：`<状态目录>\secrets.json` 里存 `dpapi:`/`aes1:` 前缀的密文（见 `dpapi.mjs`）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { revealSecret, protectSecret } from './dpapi.mjs';
import { stateDir } from '../license/license.mjs';

export const SECRET_NAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;

/** 凭据库文件（`SEEACT_SECRETS_FILE` 可覆盖，台架用）。 */
export function secretsFile() {
  const override = String(process.env.SEEACT_SECRETS_FILE ?? '').trim();
  if (override) return override;
  return join(stateDir(), 'secrets.json');
}

/** 凭据名 → 环境变量名：`erp.password` → `SEEACT_SECRET_ERP_PASSWORD`。 */
export function envKeyFor(name) {
  return `SEEACT_SECRET_${String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

/** 名字不合法就抛中文（CLI / 工具两条路共用同一套报错）。 */
export function assertSecretName(name) {
  const text = String(name ?? '').trim();
  if (!SECRET_NAME_RE.test(text)) {
    throw new Error(`凭据名字不合法：${JSON.stringify(text)}（小写字母开头，只许 a-z 0-9 . _ -，≤64 字符，例如 erp.password）`);
  }
  return text;
}

function readDoc() {
  const file = secretsFile();
  if (!existsSync(file)) return { version: 1, secrets: [] };
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    return { version: 1, secrets: Array.isArray(doc?.secrets) ? doc.secrets : [] };
  } catch (error) {
    throw new Error(`${file} 解析失败：${error?.message ?? error}`);
  }
}

function writeDoc(doc) {
  const file = secretsFile();
  mkdirSync(join(file, '..'), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

/** 库里有哪些名字（只给名字/标签/时间，**永不返回值**）。 */
export function listSecrets() {
  return readDoc().secrets.map((item) => ({
    name: item.name,
    label: item.label ?? '',
    savedAt: item.savedAt ?? '',
    kind: String(item.cipher ?? '').split(':')[0] || 'unknown',
  }));
}

export function hasSecret(name) {
  const key = String(name ?? '');
  try {
    return readDoc().secrets.some((item) => item.name === key);
  } catch {
    return false;
  }
}

/** 存一份（同名的覆盖）。值立刻加密，函数结束时明文不留在模块里。 */
export function saveSecret(name, value, { label } = {}) {
  const key = assertSecretName(name);
  const text = String(value ?? '');
  if (!text) throw new Error('要存的凭据是空的');
  const doc = readDoc();
  const cipher = protectSecret(text);
  const next = doc.secrets.filter((item) => item.name !== key);
  next.push({ name: key, label: String(label ?? '').slice(0, 60), cipher, savedAt: new Date().toISOString() });
  writeDoc({ version: 1, secrets: next });
  return { name: key, length: text.length };
}

export function removeSecret(name) {
  const key = assertSecretName(name);
  const doc = readDoc();
  const next = doc.secrets.filter((item) => item.name !== key);
  if (next.length === doc.secrets.length) return false;
  writeDoc({ version: 1, secrets: next });
  return true;
}

/**
 * 按名字取明文。返回 `{ok, value?, source?, error?, detail?}`，**不抛**（工具层好处理）。
 *
 * 查的顺序：环境变量（计划任务/服务场景，密钥不落盘）→ 凭据库（DPAPI 密文）。
 */
export function resolveSecret(name) {
  const key = String(name ?? '').trim();
  if (!SECRET_NAME_RE.test(key)) {
    return {
      ok: false,
      error: 'BAD_SECRET_NAME',
      detail: `凭据名字不合法：${JSON.stringify(key)}（小写字母开头，只许 a-z 0-9 . _ -，例如 erp.password）`,
    };
  }
  const envKey = envKeyFor(key);
  const fromEnv = String(process.env[envKey] ?? '');
  if (fromEnv) return { ok: true, value: fromEnv, source: 'env' };
  let doc;
  try {
    doc = readDoc();
  } catch (error) {
    return { ok: false, error: 'SECRET_STORE_BROKEN', detail: String(error?.message ?? error) };
  }
  const entry = doc.secrets.find((item) => item.name === key);
  if (!entry) {
    return {
      ok: false,
      error: 'SECRET_MISSING',
      detail:
        `本机没有凭据「${key}」。两种录法：① 界面上「设置 → 运行参数 → 凭据」，或命令行 ` +
        `SeeAct.exe secret set ${key}；② 设环境变量 ${envKey}（适合计划任务）。`,
    };
  }
  try {
    return { ok: true, value: revealSecret(entry.cipher), source: 'store' };
  } catch (error) {
    return { ok: false, error: 'SECRET_UNREADABLE', detail: `凭据「${key}」解不开：${error?.message ?? error}` };
  }
}

/**
 * 回执上说的那句话（**只有长度，没有内容**）。
 *
 * 单独抽出来是因为它要出现在三处（工具回执 / 会话记录 / 界面步骤条），
 * 三处必须一字不差，否则「有一处漏了明文」这类事故查不出来。
 */
export function secretReceipt(name, length, source) {
  const via = source === 'env' ? '环境变量' : '本机凭据库';
  return `已输入 ${length} 个字符（secret:${name}，来自${via}，内容不显示）`;
}
