/**
 * audit.mjs —— 取用记录（按月轮转的 JSONL，只记谁取了哪条，不记正文）。
 *
 * 成功 / 被拒绝（401/403）/ 不存在（404/409）都各落一行；字段白名单在这里固定死，
 * 调用方就算多传了正文也不会写进文件。
 * 保留期默认 90 天、可在 config.json 的 auditRetentionDays 配置；cleanupAudit 按月文件清理过期记录，
 * 全部过期就删掉整个文件，未过期记录原样保留。
 * 写入与清理共用 audit 目录下的锁文件，避免清理回写时吞掉同时追加的新记录。
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { paths, readConfig, writeFileAtomic } from './store.mjs';

/** 允许进取用记录的字段（顺序就是落盘顺序）。 */
const AUDIT_FIELDS = Object.freeze(['at', 'tenant', 'tokenId', 'user', 'pack', 'scene', 'version', 'result']);
const DAY_MS = 86_400_000;
const LOCK_FILE = '.audit.lock';
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_PAUSE = new Int32Array(new SharedArrayBuffer(4));

function pauseBriefly(ms = 5) {
  Atomics.wait(LOCK_PAUSE, 0, 0, ms);
}

/** 取用记录是跨进程追加的：写与清理都先拿同一把文件锁，超过 30 秒的锁当作进程崩溃留下的。 */
function withAuditLock(dataDir, action) {
  const dir = paths(dataDir).audit;
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, LOCK_FILE);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let fd = null;
    try {
      fd = openSync(lock, 'wx');
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue;
        throw statError;
      }
      if (Date.now() >= deadline) throw new Error(`取用记录正在被另一个进程写入或清理（${lock}）`);
      pauseBriefly();
      continue;
    }
    try {
      writeFileSync(fd, `${process.pid}\n`, 'utf8');
    } finally {
      closeSync(fd);
    }
    try {
      return action();
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        /* 锁已被别的进程按过期移除 */
      }
    }
  }
}

export function auditFile(dataDir, at) {
  const month = String(at).slice(0, 7);
  return join(paths(dataDir).audit, `${month}.jsonl`);
}

/**
 * @param {object} entry {tenant, tokenId, user, pack, scene, version, result, at?}
 * @returns {object} 实际落盘的那一行（字段已按白名单裁剪）
 */
export function appendAudit(dataDir, entry, now = new Date()) {
  const at = entry.at ?? now.toISOString();
  const row = {};
  for (const field of AUDIT_FIELDS) row[field] = field === 'at' ? at : String(entry[field] ?? '');
  const file = auditFile(dataDir, at);
  withAuditLock(dataDir, () => appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8'));
  return row;
}

/**
 * 清理过期取用记录。
 * @param {object} options {now?: Date, retentionDays?: number}；不传 retentionDays 就用 config.json 的（默认 90）
 * @returns {{retentionDays:number, cutoff:string, filesScanned:number, filesRemoved:number, recordsKept:number, recordsRemoved:number}}
 */
export function cleanupAudit(dataDir, { now = new Date(), retentionDays } = {}) {
  const place = paths(dataDir);
  const config = readConfig(place.data);
  const days = Number.isInteger(retentionDays) && retentionDays >= 1 ? retentionDays : config.auditRetentionDays;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const cutoffMs = nowMs - days * DAY_MS;
  const summary = {
    retentionDays: days,
    cutoff: new Date(cutoffMs).toISOString(),
    filesScanned: 0,
    filesRemoved: 0,
    recordsKept: 0,
    recordsRemoved: 0,
  };
  if (!existsSync(place.audit)) return summary;
  return withAuditLock(dataDir, () => {
    for (const name of readdirSync(place.audit).filter((item) => item.endsWith('.jsonl')).sort()) {
      summary.filesScanned += 1;
      const file = join(place.audit, name);
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim());
      const kept = [];
      for (const line of lines) {
        let row = null;
        try {
          row = JSON.parse(line);
        } catch {
          row = null;
        }
        const at = Date.parse(row?.at ?? '');
        // 解析不了的行保留：宁可多留，也不把审计证据静默删掉。
        if (!Number.isFinite(at) || at >= cutoffMs) {
          kept.push(line);
          summary.recordsKept += 1;
        } else {
          summary.recordsRemoved += 1;
        }
      }
      if (lines.length && !kept.length) {
        rmSync(file, { force: true });
        summary.filesRemoved += 1;
      } else if (kept.length && kept.length !== lines.length) {
        writeFileAtomic(file, `${kept.join('\n')}\n`);
      }
    }
    return summary;
  });
}
