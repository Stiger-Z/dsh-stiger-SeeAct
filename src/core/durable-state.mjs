/**
 * 配置在**状态目录之外**留一份副本 —— 安装目录被删掉也能自己长回来。
 *
 * 为什么要这一层（2026-11-19 真实事故，别删）：
 *   分发版的配置就在 `<安装目录>\data\`（整个文件夹拷走、配置跟着走，这是有意的特性），
 *   所以**卸载、误删、第三方清理工具**会把它们一起带走。那天一次就把用户配好的东西全丢了：
 *   两套模型 profile、免费池（8 个源 + 智谱 key + workbuddy 账号）、注册码、24 个会话、467 个场景。
 *   装回来是全新空状态，人得从头配一遍 —— 用户原话「不能每次都要我重新部署一遍吧」。
 *
 * 现在：每次写配置都顺手在 `%LOCALAPPDATA%\AiSeeAct\config-backup\` 留一份；启动时发现状态目录里的
 * 配置不见了（= 新装 / 被删 / 被清），就**只补缺的、绝不覆盖已有的**，并把补回来的名单说清。
 *
 * 为什么不放在状态目录里：它必须活过「状态目录被整个删掉」，只能放在外面。
 * 为什么不镜像 `trial.json`：那是这台机器的试用计数，不是用户的配置；补回去反而像在改试用期。
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** 需要镜像的文件（相对状态目录）。都是「丢了要人重新配」的那些。 */
export const MIRRORED_FILES = ['agent.json', 'free.json', 'license.key', '.kb-key', 'preset.json'];

/**
 * 镜像根目录：`%LOCALAPPDATA%\AiSeeAct\config-backup\`。
 *
 * 名字里不带版本、也不进安装目录 —— 升级、重装、卸载都不动它。
 * `SEEACT_BACKUP_DIR` 只给台架/排障用（和 `SEEACT_STATE_DIR` 一个套路）。
 */
export function backupRoot() {
  const fromEnv = String(process.env.SEEACT_BACKUP_DIR ?? '').trim();
  if (fromEnv) return fromEnv;
  const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(base, 'AiSeeAct', 'config-backup');
}

/**
 * 一份状态目录对应的镜像子目录：`<镜像根>\<状态目录路径的短哈希>\`。
 *
 * 为什么按状态目录分开（2026-11-19 实测踩到）：同一台机器上至少有三份状态目录 ——
 * 装机版 `<安装目录>\data`、源码/插件 `%LOCALAPPDATA%\SeeAct`、台架临时目录。共用一个镜像目录时
 * **后写的把先写的顶掉**：台架跑一遍 `saveConfig` 就能把装机版那份好配置换成一份残缺的，
 * 下次真丢了再「恢复」回来的就是那份残缺的。按目录分家之后各存各的，谁也不碰谁。
 *
 * 目录里额外写一份 `where.json` 记原始路径，事后看得出这份备份是哪个状态目录的。
 */
export function mirrorDir(stateDir) {
  const key = createHash('sha1').update(resolve(String(stateDir || '')).toLowerCase()).digest('hex').slice(0, 10);
  return join(backupRoot(), key);
}

function manifestFile(stateDir) {
  return join(mirrorDir(stateDir), 'manifest.json');
}

/** 读镜像目录的账（记着每份备份是什么时候、从哪来的）——坏了就当空的，别挡启动。 */
function readManifest(stateDir) {
  try {
    const raw = JSON.parse(readFileSync(manifestFile(stateDir), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeManifest(stateDir, manifest) {
  try {
    mkdirSync(mirrorDir(stateDir), { recursive: true });
    writeFileSync(manifestFile(stateDir), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    // 这份镜像对应哪个状态目录：只写一次，事后排障用
    const where = join(mirrorDir(stateDir), 'where.json');
    if (!existsSync(where)) writeFileSync(where, `${JSON.stringify({ stateDir: resolve(String(stateDir || '')) }, null, 2)}\n`, 'utf8');
  } catch {
    /* 账写不进去不影响备份本身 */
  }
}


/**
 * 把状态目录里的一个文件备份到镜像目录（文件不在就什么都不做）。
 *
 * 静默失败是有意的：备份是「多一层保险」，不能因为盘满/权限问题把保存配置本身搞成报错。
 */
export function backUp(stateDir, name = '') {
  const from = join(stateDir, name);
  if (!name || !existsSync(from)) return false;
  try {
    mkdirSync(mirrorDir(stateDir), { recursive: true });
    copyFileSync(from, join(mirrorDir(stateDir), name));
    const manifest = readManifest(stateDir);
    const st = statSync(from);
    manifest[name] = { bytes: st.size, savedAt: new Date().toISOString(), from: from };
    writeManifest(stateDir, manifest);
    return true;
  } catch {
    return false;
  }
}

/** 把状态目录里该镜像的几份都过一遍（保存后 / 启动后都可以调）。 */
export function backUpState(stateDir) {
  const done = [];
  for (const name of MIRRORED_FILES) if (backUp(stateDir, name)) done.push(name);
  return done;
}

/**
 * 启动时补配置：**只在 `agent.json` 不见的时候动**（那才是「这地方是新的/空的」的信号）。
 *
 * 三种情况各走各的：
 *   · `agent.json` 在 —— 什么都不做（正常启动，也避免把用户刚改的东西盖回旧备份）；
 *   · 不在、镜像里有 —— 补回来，返回补了哪几份；
 *   · 不在、镜像里也没有 —— 返回空数组（第一次装、从没配过）。
 *
 * 只补缺的：镜像里有、状态目录里也有的那份**不覆盖**（用户手上的永远优先）。
 */
export function restoreState(stateDir) {
  if (!stateDir) return [];
  if (existsSync(join(stateDir, 'agent.json'))) return [];
  const restored = [];
  for (const name of MIRRORED_FILES) {
    const from = join(mirrorDir(stateDir), name);
    const to = join(stateDir, name);
    if (existsSync(to) || !existsSync(from)) continue;
    try {
      mkdirSync(stateDir, { recursive: true });
      copyFileSync(from, to);
      restored.push(name);
    } catch {
      /* 补不回来就照常跑：空配置也能用，只是要重新填 */
    }
  }
  return restored;
}

/** 恢复话术（给人看的一行，别把路径整串糊上去；点名哪几份回来了）。 */
export function describeRestore(restored, stateDir) {
  const names = (restored || []).map((name) => String(name).replace(/^\./, ''));
  if (!names.length) return '';
  const what = names.includes('agent.json') || names.includes('free.json') ? '模型 / 免费池配置' : '配置';
  return `已从备份恢复${what}（${names.join(' · ')}）— ${stateDir ? mirrorDir(stateDir) : backupRoot()}`;
}
