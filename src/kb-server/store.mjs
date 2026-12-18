/**
 * store.mjs —— 知识服务端的数据目录（发布、当前版本、目录元数据、租户文件）。
 *
 * 一个知识服务端 = 一个进程 + 一个数据目录：
 *   config.json                 部署方配置（allowUnsigned、auditRetentionDays）
 *   packs/<包>/<版本>.zip        发布时收进来的包，原样保存（正文仍是包内密文，不按机器密钥重封）；
 *                              同一包的旧版本全部保留，回滚时按版本号取回
 *   index/<包>.json             当前版本指针 + 目录元数据（不含正文）；撤下的包带 withdrawn: true
 *   tenants/<租户>.json         令牌哈希、用户 / 角色、包授权
 *   admin.json                  管理员令牌哈希（跨机管理用；明文只在创建时显示一次）
 *   audit/<YYYY-MM>.jsonl       取用记录（不含正文）
 *
 * 服务端不缓存这些文件：发布 / 授权 / 发令牌在进程外改完，下一次请求立即可见。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { KbError, VERSION_RE, loadEntries, readPackage, validateManifest } from '../kb/pack.mjs';
import { verifyManifest } from '../kb/kbcrypt.mjs';
import { sceneNameOk } from '../scenes.mjs';

/** 初始化时默认创建的租户。 */
export const DEFAULT_TENANT = 'default';
/** config.json 的缺省值（缺字段按这里补）。 */
export const DEFAULT_CONFIG = Object.freeze({
  allowUnsigned: false,
  /** 取用记录保留天数（默认 90 天；过期记录在启动与定期清理时删除）。 */
  auditRetentionDays: 90,
  /** 是否允许跨机访问管理接口（默认 false，只允许本机；开启后跨机还要带管理员令牌）。 */
  allowRemoteAdmin: false,
});

const SUBDIRS = ['packs', 'index', 'tenants', 'audit'];
const str = (value) => String(value ?? '').trim();

/** 同一个目录里换文件用 rename，原子写不给人看半截文件。 */
export function writeFileAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, data);
  try {
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function writeJsonFile(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJsonFile(file, fallback = null) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function resolveDataDir(dataDir) {
  const raw = str(dataDir);
  if (!raw) throw new KbError('缺 --data <数据目录>', 'KB_BAD_ARGS');
  return resolve(raw);
}

export function paths(dataDir) {
  const data = resolveDataDir(dataDir);
  return {
    data,
    config: join(data, 'config.json'),
    packs: join(data, 'packs'),
    index: join(data, 'index'),
    tenants: join(data, 'tenants'),
    audit: join(data, 'audit'),
    admin: join(data, 'admin.json'),
  };
}

export function tenantFile(dataDir, tenant) {
  const name = str(tenant);
  if (!sceneNameOk(name)) throw new KbError(`租户名不合法：${JSON.stringify(tenant)}`, 'KB_BAD_ARGS');
  return join(paths(dataDir).tenants, `${name}.json`);
}

/** 初始化空数据目录（已有内容不覆盖）：目录骨架 + config.json + 默认租户。 */
export function initStore(dataDir, now = new Date()) {
  const place = paths(dataDir);
  const created = { config: false, tenant: false };
  mkdirSync(place.data, { recursive: true });
  for (const name of SUBDIRS) mkdirSync(join(place.data, name), { recursive: true });
  if (!existsSync(place.config)) {
    writeJsonFile(place.config, { ...DEFAULT_CONFIG });
    created.config = true;
  }
  const defaultTenant = tenantFile(place.data, DEFAULT_TENANT);
  if (!existsSync(defaultTenant)) {
    writeJsonFile(defaultTenant, { tenant: DEFAULT_TENANT, tokens: [], roles: [], grants: [] });
    created.tenant = true;
  }
  return { dataDir: place.data, tenant: DEFAULT_TENANT, created, config: readConfig(place.data) };
}

export function readConfig(dataDir) {
  const raw = readJsonFile(paths(dataDir).config, null);
  const allowUnsigned = raw?.allowUnsigned === true;
  const allowRemoteAdmin = raw?.allowRemoteAdmin === true;
  const days = Number(raw?.auditRetentionDays);
  const auditRetentionDays = Number.isInteger(days) && days >= 1 ? days : DEFAULT_CONFIG.auditRetentionDays;
  return {
    ...DEFAULT_CONFIG,
    ...(raw && typeof raw === 'object' ? raw : {}),
    allowUnsigned,
    allowRemoteAdmin,
    auditRetentionDays,
  };
}

/** 改 config.json（保留期要是 ≥ 1 的整数天）。 */
export function updateConfig(dataDir, patch = {}) {
  const place = paths(dataDir);
  const raw = readJsonFile(place.config, null);
  if (!raw || typeof raw !== 'object') {
    throw new KbError(`数据目录还没初始化（找不到 ${place.config}）：先跑 kb-mcp admin init --data <目录>`, 'KB_NOT_READY');
  }
  const next = { ...raw };
  if (Object.prototype.hasOwnProperty.call(patch, 'auditRetentionDays')) {
    const days = Number(patch.auditRetentionDays);
    if (!Number.isInteger(days) || days < 1) throw new KbError('auditRetentionDays 要是 ≥ 1 的整数（默认 90）', 'KB_BAD_ARGS');
    next.auditRetentionDays = days;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'allowRemoteAdmin')) {
    const value = patch.allowRemoteAdmin;
    if (value !== true && value !== false) {
      throw new KbError('allowRemoteAdmin 要是 true 或 false', 'KB_BAD_ARGS');
    }
    next.allowRemoteAdmin = value;
  }
  writeJsonFile(place.config, next);
  return readConfig(place.data);
}

export function indexFile(dataDir, pack) {
  return join(paths(dataDir).index, `${pack}.json`);
}

/** 原始索引（包括已撤下的包；撤下后管理命令仍要看当前版本指针）。 */
export function readIndexRaw(dataDir, pack) {
  return readJsonFile(indexFile(dataDir, pack), null);
}

/** 已撤下 = 目录、检索与取用都按不存在处理；管理命令仍保留版本指针。 */
export function isWithdrawn(index) {
  return index?.withdrawn === true;
}

/** 按当前可见性读索引：已撤下的包按不存在处理。 */
export function readIndex(dataDir, pack) {
  const index = readIndexRaw(dataDir, pack);
  return isWithdrawn(index) ? null : index;
}

/** index/ 里所有可解析的索引（含已撤下），按文件名排序。 */
function allIndexRows(dataDir) {
  const dir = paths(dataDir).index;
  if (!existsSync(dir)) return [];
  const rows = [];
  for (const name of readdirSync(dir).filter((item) => item.endsWith('.json')).sort()) {
    const index = readJsonFile(join(dir, name), null);
    if (index?.name && index?.version) rows.push(index);
  }
  return rows;
}

/** 所有包当前的目录元数据（读 index/，不读 zip，不含正文；不含已撤下）。 */
export function listIndexes(dataDir) {
  return allIndexRows(dataDir).filter((index) => !isWithdrawn(index));
}

export function packZipFile(dataDir, pack, version) {
  return join(paths(dataDir).packs, pack, `${version}.zip`);
}

/** 某个包在数据目录里保留的全部版本号（旧版本也在；按字符串排序）。 */
export function packVersions(dataDir, pack) {
  const dir = join(paths(dataDir).packs, pack);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.zip'))
    .map((name) => name.slice(0, -4))
    .sort();
}

/** 管理命令列包：当前版本指针、是否已撤下、保留的全部版本。 */
export function listPackages(dataDir) {
  return allIndexRows(dataDir).map((index) => ({
    name: index.name,
    title: index.title ?? index.name,
    version: index.version,
    withdrawn: isWithdrawn(index),
    ...(index.withdrawnAt ? { withdrawnAt: index.withdrawnAt } : {}),
    versions: packVersions(dataDir, index.name),
  }));
}

/** 管理命令的包定位：统一的包名归一与存在性检查（含已撤下的包）。 */
function requirePackIndex(dataDir, pack) {
  const name = str(pack).toLowerCase();
  if (!sceneNameOk(name)) throw new KbError(`包名不合法：${JSON.stringify(pack)}`, 'KB_BAD_ARGS');
  const raw = readIndexRaw(dataDir, name);
  if (!raw) throw new KbError(`没有这个包，或还没发布过：${name}`, 'KB_NOT_FOUND');
  return { name, raw };
}

/**
 * 校验一个待发布的 zip：原始清单验签（口径同发布）→ 读包做全量校验。
 * @returns {{pkg: object, signed: boolean}}
 */
function inspectPackageForStore(sourceFile, config) {
  const { files } = loadEntries(sourceFile);
  const manifestEntry = files.get('manifest.json');
  if (!manifestEntry) throw new KbError('包里找不到 manifest.json', 'KB_NO_MANIFEST');
  let raw;
  try {
    raw = JSON.parse(manifestEntry.toString('utf8'));
  } catch (error) {
    throw new KbError(`manifest.json 不是合法 JSON：${error.message}`, 'KB_BAD_MANIFEST');
  }
  // 先把清单本身看清楚，再谈签名口径（畸形清单不该被误报成「未签名」）。
  const checked = validateManifest(raw);
  if (!checked.valid) throw new KbError(`清单不合格：\n- ${checked.errors.join('\n- ')}`, 'KB_BAD_MANIFEST');
  const hasSignature = Boolean(str(raw?.sig));
  const verdict = verifyManifest(raw);
  if (!verdict.ok && hasSignature) {
    throw new KbError(`签名校验失败：${verdict.reason}。签名对不上的包永远拒收（放宽未签名也不能放过它）`, 'KB_BAD_SIG');
  }
  if (!verdict.ok && !hasSignature && !config.allowUnsigned) {
    throw new KbError('这个包没有签名，服务端默认拒收；确实要收未签名包，把数据目录里 config.json 的 allowUnsigned 设为 true 再发布', 'KB_UNSIGNED');
  }
  // 清单 / 场景全量校验（含 format 2 正文解密）；校验不过不落盘。
  const pkg = readPackage(sourceFile);
  return { pkg, signed: verdict.ok };
}

/** 把一个包的内容整理成 index/<包>.json 的目录元数据（不含正文）。 */
function indexFromPackage(pkg, now = new Date()) {
  const { manifest, scenes } = pkg;
  return {
    name: manifest.name,
    version: manifest.version,
    title: manifest.title,
    description: manifest.description,
    scenes: scenes.map((item) => ({
      name: item.folder,
      sceneName: item.scene.name,
      description: item.scene.description ?? '',
      triggers: Array.isArray(item.scene.triggers) ? item.scene.triggers : [],
    })),
    updatedAt: now.toISOString(),
  };
}

/**
 * 发布一个包：验签（清单原文） → 全量校验清单与场景 → 原样入库 → 切当前版本。
 * 签名口径：有 sig 就按项目公钥验，验不过永远拒；无签名只有部署方在 config.json 里
 * `allowUnsigned: true` 才收。核对通过才落盘，被拒的包在数据目录里不留任何东西。
 * 旧版本 zip 不动；index 的当前版本指针切到新版本，已撤下的包重新发布后恢复可见。
 */
export function publishPackage(dataDir, source) {
  const place = paths(dataDir);
  const config = readConfig(place.data);
  const sourceFile = resolve(str(source));
  if (!existsSync(sourceFile) || !statSync(sourceFile).isFile()) {
    throw new KbError(`发布只收一个存在的 .zip 文件：${source}`, 'KB_BAD_ARGS');
  }
  const { pkg, signed } = inspectPackageForStore(sourceFile, config);
  const { manifest, scenes } = pkg;
  const target = packZipFile(place.data, manifest.name, manifest.version);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  copyFileSync(sourceFile, tmp);
  try {
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  writeJsonFile(indexFile(place.data, manifest.name), indexFromPackage(pkg));
  return {
    pack: manifest.name,
    version: manifest.version,
    title: manifest.title,
    scenes: scenes.length,
    signed,
    current: true,
  };
}

/**
 * 把当前版本切回某个保留的旧版本。
 * 只重新读包校验结构与清单里的包名 / 版本（保留的 zip 在发布时已经验过签；不按当前
 * allowUnsigned 配置重判，免得部署方收紧配置后反而回滚不了以前合法发布的版本）。切回后重新可见。
 */
export function rollbackPackage(dataDir, pack, version, now = new Date()) {
  const place = paths(dataDir);
  const { name, raw } = requirePackIndex(dataDir, pack);
  const targetVersion = str(version);
  if (!VERSION_RE.test(targetVersion)) {
    throw new KbError(`回滚目标版本号不合法：${JSON.stringify(version)}（要写成 2026.12.17.1 这样）`, 'KB_BAD_ARGS');
  }
  const zipFile = packZipFile(place.data, name, targetVersion);
  if (!existsSync(zipFile) || !statSync(zipFile).isFile()) {
    const kept = packVersions(place.data, name);
    throw new KbError(`包 ${name} 没有保留版本 ${targetVersion}（保留版本：${kept.join('、') || '无'}）`, 'KB_NOT_FOUND');
  }
  const pkg = readPackage(zipFile);
  if (pkg.manifest.name !== name || pkg.manifest.version !== targetVersion) {
    throw new KbError(`保留的包文件与版本不符：packs/${name}/${targetVersion}.zip 里是 ${pkg.manifest.name}@${pkg.manifest.version}`, 'KB_NOT_READY');
  }
  const previous = raw.version;
  writeJsonFile(indexFile(place.data, name), indexFromPackage(pkg, now));
  return { pack: name, version: targetVersion, previous, current: true };
}

/** 撤下当前版本：包不再出现在目录、检索与取用里；zip 与版本记录全部保留，回滚 / 重新发布可恢复。 */
export function withdrawPackage(dataDir, pack, now = new Date()) {
  const { name, raw } = requirePackIndex(dataDir, pack);
  if (isWithdrawn(raw)) {
    return { pack: name, version: raw.version, withdrawn: true, already: true };
  }
  writeJsonFile(indexFile(dataDir, name), { ...raw, withdrawn: true, withdrawnAt: now.toISOString() });
  return { pack: name, version: raw.version, withdrawn: true, already: false };
}

/** 读当前版本包的完整内容（含解密后的场景正文）。目录元数据说没有（没发布过或已撤下）就返回 null；有索引但 zip 缺失才报错。 */
export function loadCurrentPackage(dataDir, pack) {
  const index = readIndex(dataDir, pack);
  if (!index) return null;
  const zipFile = packZipFile(dataDir, pack, index.version);
  if (!existsSync(zipFile)) {
    throw new KbError(`包 ${pack} 的当前版本 ${index.version} 在数据目录里找不到（packs/${pack}/${index.version}.zip 不存在）`, 'KB_NOT_READY');
  }
  return readPackage(zipFile);
}
