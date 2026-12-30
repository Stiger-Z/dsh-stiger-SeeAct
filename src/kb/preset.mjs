/**
 * 系统预置知识包（0.63.0）—— 「装好就带着，首跑装上，人删了不复活」。
 *
 * 为什么放 `preset\知识包\*.zip` 而不是把场景写进 `src\`（2026-11-17 定）：
 *   插件壳、独立客户端、CLI/MCP 三条身份跑的是**同一份 src**，所以「预置」不能靠安装器脚本塞文件；
 *   把 zip 随包发出去、首跑走一遍 `importPackage()`，三条身份都生效，校验/备份/覆盖也全是现成那一套。
 *
 * 三条硬口径：
 *   ① **同版本不再动**：marker 里已经记过这个包名 + 这个版本 → 一个文件都不写（用户 `kb rm` 掉的也不复活）。
 *   ② **版本变了才升级**：新 zip 版本不同 → 走 `importPackage()` 覆盖，旧场景自动进 `scenes\.backup\`。
 *   ③ **seed 永不弄坏启动**：任何异常都吞成一条 `warnings`（预置失败不该让人打不开见行），
 *      但会如实回在 `{seeded:[], skipped:[], failed:[{zip, reason}]}` 里。
 *
 * marker：`<状态目录>\preset.json` → `{ "packages": { "<包名>": { version, sha256, at } } }`
 *   —— 记的是「这个包的这一版已经落到状态目录过」，与人后来删不删无关（这正是「删了不复活」的判据）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { installRoot } from '../core/paths.mjs';
import { stateDir } from '../license/license.mjs';
import { compareVersion, importPackage, readMark, readPackage } from './pack.mjs';
import { resetLocalMasterKey } from './kbcrypt.mjs';

export const PRESET_MARK = 'preset.json';

/** 随包的预置目录：`<安装根>\preset\知识包`（源码树里是 `01、程序\preset\知识包`）。 */
export function presetDir() {
  const fromEnv = String(process.env.SEEACT_PRESET_DIR ?? '').trim();
  if (fromEnv) return fromEnv;
  return join(installRoot(), 'preset', '知识包');
}

function readMarker(state) {
  const file = join(state, PRESET_MARK);
  if (!existsSync(file)) return { packages: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const packages = parsed && typeof parsed.packages === 'object' && parsed.packages ? parsed.packages : {};
    return { packages };
  } catch {
    return { packages: {} };
  }
}

function writeMarker(state, data) {
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, PRESET_MARK), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** 这个包是不是已经以「同一版本」落在状态目录里（人自己手动装过也算，别再备份一遍）。 */
function alreadyInstalled(manifest, dir) {
  const folders = manifest.scenes?.length ? manifest.scenes : [];
  if (!folders.length) return false;
  return folders.every((folder) => {
    const mark = readMark(folder, dir);
    return Boolean(mark) && mark.pkg === manifest.name && String(mark.version) === String(manifest.version);
  });
}

/**
 * 首跑把 `preset\知识包\*.zip` 装进状态目录。
 * @param {{presetDir?:string, stateDir?:string, dir?:string, dryRun?:boolean, now?:Date}} [opts]
 * @returns {{seeded:Array, skipped:Array, failed:Array, warnings:string[], marker:object}}
 */
export function seedPresetPackages(opts = {}) {
  const preset = opts.presetDir || presetDir();
  const state = opts.stateDir || stateDir();
  const target = opts.dir || join(state, 'scenes');
  const now = opts.now || new Date();
  const out = { seeded: [], skipped: [], failed: [], warnings: [], marker: { packages: {} } };
  if (!existsSync(preset)) return out; // 没有随包预置：正常路径（开发树里没打过 zip）

  const files = readdirSync(preset).filter((name) => /\.zip$/i.test(name)).sort();
  if (!files.length) return out;

  const marker = readMarker(state);
  out.marker = marker;

  // 2026-11-25：把包预置到**别的**状态目录（`opts.stateDir` / `opts.dir` 指到别处）时，封盘必须用
  // 那个目录的 `.kb-key`。importPackage 的钥匙取自进程的 `stateDir()`，不取自 `dir` ——
  // 只把 dir 指过去而不改 env，整包会被封成**当前进程**那把钥匙（11-24 21:19 现场：
  // 真安装版 69 个场景全部 KB_LOCKED，因为 node 是从源码跑的，钥匙落在 `%LOCALAPPDATA%\SeeAct`）。
  const keyState = opts.dir ? dirname(target) : state;
  const prevState = process.env.SEEACT_STATE_DIR;
  const scoped = keyState !== stateDir();
  if (scoped) {
    process.env.SEEACT_STATE_DIR = keyState;
    resetLocalMasterKey();
  }

  try {
    for (const name of files) {
      const file = join(preset, name);
      try {
        const pkg = readPackage(file); // 校验清单 + 场景 + 例程（一条不合整包不收）
        const manifest = pkg.manifest;
        if (manifest.format === 2 && !pkg.signed) {
          // 不拦启动（干净克隆的开发机构建没有签名私钥），但要说出来：这种包能证明「被加密了」，无法证明「是我们出的」。
          out.warnings.push(`预置知识包 ${name} 没有签名：内容仍是加密的，但没法证明来源`);
        }
        const hash = sha256(file);
        const seen = marker.packages[manifest.name];
        if (seen && String(seen.version) === String(manifest.version)) {
          out.skipped.push({ zip: name, name: manifest.name, version: manifest.version, why: '同版本已经预置过（人删掉的不复活）' });
          continue;
        }
        if (seen && compareVersion(manifest.version, seen.version) < 0) {
          // 状态目录里已经装过更新的版本（比如人手动装过新版，随包还是旧版）：倒着装回去等于降级，跳过。
          out.skipped.push({ zip: name, name: manifest.name, version: manifest.version, why: `本地已经是 ${seen.version}，不拿旧版覆盖` });
          continue;
        }
        if (!seen && alreadyInstalled(manifest, target)) {
          marker.packages[manifest.name] = { version: manifest.version, sha256: hash, at: now.toISOString() };
          if (!opts.dryRun) writeMarker(state, marker);
          out.skipped.push({ zip: name, name: manifest.name, version: manifest.version, why: '同版本已经装在状态目录里（不再备份）' });
          continue;
        }
        if (opts.dryRun) {
          out.seeded.push({ zip: name, name: manifest.name, version: manifest.version, dryRun: true });
          continue;
        }
        const result = importPackage({ source: file, dir: target, now });
        marker.packages[manifest.name] = { version: manifest.version, sha256: hash, at: now.toISOString() };
        writeMarker(state, marker);
        out.seeded.push({
          zip: name,
          name: manifest.name,
          version: manifest.version,
          scenes: result.installed.map((row) => row.folder),
          replaced: result.replaced,
          backupDir: result.backupDir,
        });
      } catch (error) {
        // 预置坏包不该拦启动：记下来，人 `kb list` 时看不到它、后台也不崩。
        out.failed.push({ zip: name, reason: String(error?.message ?? error), code: error?.code ?? '' });
        out.warnings.push(`预置知识包 ${name} 没装上：${String(error?.message ?? error)}`);
      }
    }
  } finally {
    if (scoped) {
      if (prevState === undefined) delete process.env.SEEACT_STATE_DIR;
      else process.env.SEEACT_STATE_DIR = prevState;
      resetLocalMasterKey();
    }
  }
  return out;
}

/** 给人看的一行摘要（CLI / 客户端启动横幅用）。没有动作时回空串。 */
export function describeSeed(result) {
  const parts = [];
  for (const row of result.seeded || []) parts.push(`装上「${row.name}」${row.version}（${row.scenes?.length ?? 0} 个场景）`);
  for (const row of result.failed || []) parts.push(`「${row.zip}」没装上：${row.reason}`);
  return parts.join('；');
}
