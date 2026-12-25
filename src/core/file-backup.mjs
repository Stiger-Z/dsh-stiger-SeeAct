/**
 * file-backup.mjs —— 「改动前留底」（2.8.0，2026-12-03）。
 *
 * 为什么要有：见行自己的客户端里，`file edit` 与 `file write`（带 overwrite）是**原地改**，
 * 写坏了没有撤销、没有回收站。版控（git）能兜住「仓库里的代码」，但客户现场更多是
 * `D:\某客户\脚本\` 这种**不在仓库里**的目录 —— 那一类只能靠这里。
 *
 * 三条口径（别改坏）：
 *   ① **写之前先拷一份**，拷成功才继续写；拷失败就**不写**（宁可这一步失败，也不做没留底的覆盖）。
 *   ② 留底放**状态目录外面**：`%LOCALAPPDATA%\AiSeeAct\file-backup\`。装/卸/删 `data\` 都不带走它，
 *      和 `durable-state.mjs` 的配置镜像同一个理由。
 *   ③ 按文件分家、时间戳排序，**不做增量/去重**：一次覆盖一份，最多留 20 份，人翻得着、不用理解格式。
 *
 * 目录形状（看一眼就懂，不建索引 —— 索引坏一次就等于全丢）：
 *   `<根>\<目标路径短哈希>\<yyyyMMdd-HHmmss-SSS>.bak`
 *   `<根>\<目标路径短哈希>\where.txt`   ← 原始绝对路径（只有这一行）
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

/** 单个文件超过这个大小就不留底（拷一份太贵，也不算「一份代码」）。 */
export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
/** 每个文件最多留几份（多了没用，还会把盘吃满）。 */
export const KEEP_PER_FILE = 20;

/**
 * 留底根目录：`%LOCALAPPDATA%\AiSeeAct\file-backup\`。
 * `SEEACT_FILE_BACKUP_DIR` 只给台架 / 排障用（和 `SEEACT_BACKUP_DIR` 一个套路）。
 */
export function fileBackupRoot() {
  const fromEnv = String(process.env.SEEACT_FILE_BACKUP_DIR ?? '').trim();
  if (fromEnv) return fromEnv;
  const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(base, 'AiSeeAct', 'file-backup');
}

function keyOf(absPath) {
  return createHash('sha1').update(String(absPath).toLowerCase()).digest('hex').slice(0, 12);
}

/** 这个文件留底的目录（不建）。 */
export function backupDirOf(absPath) {
  return join(fileBackupRoot(), keyOf(absPath));
}

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

/**
 * 把 `absPath` 当前的样子拷进留底目录。
 *
 * @returns {{ok:true, path:string, at:string, size:number}|{ok:false, reason:string}}
 *   `ok:false` 有两种：文件本来就不存在（没什么可留，**不算失败**，调用方照常继续）、拷贝失败（调用方应当**停下**）。
 */
export function backupFile(absPath) {
  const target = String(absPath || '');
  if (!target) return { ok: false, reason: '没有路径' };
  let info;
  try {
    info = statSync(target);
  } catch {
    // 文件不存在 = 这是「新建」，没有什么会被覆盖，照常往下走。
    return { ok: false, reason: 'NEW_FILE', missing: true };
  }
  if (!info.isFile()) return { ok: false, reason: 'NOT_FILE', missing: true };
  if (info.size > MAX_BACKUP_BYTES) return { ok: false, reason: 'TOO_BIG' };

  const dir = backupDirOf(target);
  try {
    mkdirSync(dir, { recursive: true });
    // where.txt 记的是「这份备份是谁的」：哈希目录看不出原文，事后要人能认。
    const whereFile = join(dir, 'where.txt');
    if (!existsSync(whereFile)) writeFileSync(whereFile, target, 'utf8');
    const name = `${stamp()}.bak`;
    const dest = join(dir, name);
    copyFileSync(target, dest);
    pruneOld(dir);
    return { ok: true, path: dest, at: name.slice(0, 15), size: info.size };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), broke: true };
  }
}

function backupsOf(absPath) {
  const dir = backupDirOf(absPath);
  let names = [];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.bak'));
  } catch {
    return [];
  }
  // 名字本身就是时间戳（可排序），新的在前。
  names.sort((a, b) => b.localeCompare(a));
  return names.map((name) => ({ name, path: join(dir, name), at: name.slice(0, 15) }));
}

function pruneOld(dir) {
  try {
    const names = readdirSync(dir).filter((name) => name.endsWith('.bak')).sort();
    for (const name of names.slice(0, Math.max(0, names.length - KEEP_PER_FILE))) {
      try { rmSync(join(dir, name), { force: true }); } catch { /* 删不掉就算了 */ }
    }
  } catch {
    /* 清理失败不影响这次留底 */
  }
}

/** 这个文件留过几份、最后一份是什么时候（列表 / 回执用）。 */
export function backupInfo(absPath) {
  const list = backupsOf(absPath);
  return {
    count: list.length,
    latest: list[0]?.at || '',
    dir: backupDirOf(absPath),
    original: String(absPath || ''),
  };
}

/** 这个文件所有留底，新的在前（工具台架 / 界面「历史版本」以后要用）。 */
export function listBackups(absPath) {
  return backupsOf(absPath).map((row) => {
    let size = 0;
    try { size = statSync(row.path).size; } catch { /* 读不到就 0 */ }
    return { path: row.path, at: row.at, size };
  });
}

/**
 * 用留底把这个文件恢复回去（覆盖当前内容）。
 *
 * `from` 不给 = 用**最近一份**；给了就用那一条 `.bak` 的完整路径。
 * 为什么要能指定：`file restore` 在退回前会先把「现在这一份」也留底，那一来最近一份就变成了它自己，
 * 不给 `from` 就会「把文件恢复成它自己」——看着成功、其实什么都没退（2026-12-03 台架抓到的）。
 *
 * @returns {{ok:true, from:string, at:string, size:number}|{ok:false, reason:string}}
 */
export function restoreFile(absPath, from = '') {
  const target = String(absPath || '');
  if (!target) return { ok: false, reason: '没有路径' };
  const picked = String(from || '').trim();
  if (picked && !existsSync(picked)) return { ok: false, reason: 'NO_BACKUP' };
  const latest = picked
    ? { path: picked, at: basename(picked).replace(/\.bak$/i, '').slice(0, 15) }
    : backupsOf(target)[0];
  if (!latest) return { ok: false, reason: 'NO_BACKUP' };
  try {
    const dir = backupDirOf(target);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    copyFileSync(latest.path, target);
    const size = statSync(target).size;
    return { ok: true, from: latest.path, at: latest.at, size };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

/** 人读的一句话：`改动前的原样已留底：<路径>（2026-12-03 20:31:05）`。不成功就回空串。 */
export function backupLine(result) {
  if (!result || !result.ok) return '';
  return `改动前的原样已留底：${result.path}（要退回就用 file restore）`;
}

/** 给回执用的一句短话：`（本文件已留 3 份底）`。没有就是空串。 */
export function backupCountLine(absPath) {
  try {
    const info = backupInfo(absPath);
    if (!info.count) return '';
    return `（这个文件已留 ${info.count} 份底，最近一份 ${info.at}）`;
  } catch {
    return '';
  }
}

/** 留底目录里这个文件的名字（排障用；台架也拿它对账）。 */
export function backupNameOf(absPath) {
  return basename(backupDirOf(absPath));
}
