/**
 * 知识包（0.43.0）—— 「我这边打包，客户点一下导入」的那一层。
 *
 * 为什么知识做成**包**而不是塞进程序（2026-11-16 定）：
 *   抓取和清洗是「要人判断、会因论坛改版而变」的活，放开发侧只改一侧；客户机只需要「装 / 更新」。
 *   而客户机上最终真能起作用的知识形态就是**场景包**（`scenes\<名字>\scene.md`，0.38.0 那套：
 *   清单常驻（技能目录那段）+ 触发词命中才附正文）。所以知识包 = 一堆场景包 + 一份清单，别搞向量库
 *   （客户机装不了 embedding，检索也不如触发词准）。
 *
 * 形态：
 *   金蝶用法-采购订单-2026.11.1.zip
 *   ├─ manifest.json   {format,name,version,title,description,minSeeAct,source[],license,createdAt,updatedAt?,scenes[]}
 *   ├─ scenes\<名字>\scene.md
 *   │                └routine.json（可选，能回放的才带）
 *   └─ README.md（可选，给人看）
 *
 * 三条硬口径：
 *   ① **导入前全部校验**：清单 / 场景正文 / 例程都过一遍，一条不合就整包不收（不留半装的包）；
 *      只有 `--force` 才放行「minSeeAct 比本机高」这一条（其余永远是硬拒）。
 *   ② **不覆盖人的东西**：同名场景先整目录挪到 `scenes\.backup\<名字>-<时间>`，再写新的 —— 人的改动能找回。
 *   ③ **来源可查**：每个装进去的场景写一份 `.kb.json`（来自哪个包 / 哪一版 / 什么时候装的 / 出处），
 *      `kb list` 和设置页都显示它；没有这份标记的就是「人自己存的技能」。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

import { stateDir } from '../license/license.mjs';
import { LOCK_HINTS, createLocalKeyProbe, parseScene, readSceneState, SCENE_FILE, ROUTINE_FILE, sceneNameOk, scenesDir, writeSceneState } from '../scenes.mjs';
import { ROUTINE_VERSION, validateRoutine } from '../skill/routine.mjs';
import { loadKbPrivateKey, openSceneText, sealSceneText, newSalt, signManifest, verifyManifest } from './kbcrypt.mjs';
import { readZip, ZipError, writeZip } from './zip.mjs';

export const KB_MANIFEST = 'manifest.json';
export const KB_MARK = '.kb.json';
export const KB_README = 'README.md';
/** 清单格式版本（变了就是新一轮 schema；导入端只认 1）。 */
export const KB_FORMAT = 1;
/** 加密包（format 2）只有这一版起才读得懂：清单没写 minSeeAct 就按这条底线写（工坊侧同名常量同一口径）。 */
export const KB_MIN_SEEACT_ENCRYPTED = '0.79.0';
/** 清单里 scene.md 正文上限（场景正文本来就限 6000 字注入，这里只防畸形包）。 */
const MAX_SCENE_BYTES = 512 * 1024;

export class KbError extends Error {
  constructor(message, code = 'KB_ERROR') {
    super(message);
    this.name = 'KbError';
    this.code = code;
  }
}

/** 放待装知识包的收件箱：`<状态目录>\知识包\*.zip`。客户把收到的 zip 拖进去就行，不用打字填路径。 */
export function inboxDir() {
  return join(stateDir(), '知识包');
}

export const VERSION_RE = /^\d+(?:\.\d+){1,3}$/;

/** `2026.11.1` 这种版本号比较：只按数字逐段比，缺的段当 0。 */
export function compareVersion(a, b) {
  const left = String(a ?? '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const right = String(b ?? '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

const str = (value) => String(value ?? '').trim();
const slugList = (input) => {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/[,，、;；\s]+/);
  return [...new Set(list.map((item) => str(item)).filter(Boolean))];
};

/**
 * 校验清单。字段少一半也不许「猜」—— 报错要能照着改。
 * @param {object} input
 * @returns {{valid:boolean, errors:string[], warnings:string[], manifest:object|null}}
 */
export function validateManifest(input) {
  const errors = [];
  const warnings = [];
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  if (!raw) return { valid: false, errors: ['manifest.json 不是一个对象'], warnings, manifest: null };

  const format = Number(raw.format ?? KB_FORMAT);
  // 0.79.0：format 2 = 正文加密（+ 可选签名）。老包（1）照旧，别把客户手里的旧包拦掉。
  if (!Number.isInteger(format) || (format !== 1 && format !== 2)) {
    errors.push(`format 只能是 1（明文老包）或 2（加密包），读到 ${JSON.stringify(raw.format)}`);
  }
  let enc = null;
  if (format === 2) {
    const rawEnc = raw.enc && typeof raw.enc === 'object' ? raw.enc : null;
    if (!rawEnc) errors.push('format 是 2（加密包）就必须有 enc：{v:2, alg:"aes-256-gcm", kdf:"hkdf-sha256", salt:"<base64 16 字节>"}');
    else if (Number(rawEnc.v) !== 2) errors.push(`enc.v 只认 2（读到 ${JSON.stringify(rawEnc.v)}）`);
    else if (rawEnc.alg !== 'aes-256-gcm' || rawEnc.kdf !== 'hkdf-sha256') {
      errors.push('enc.alg 只能是 aes-256-gcm、enc.kdf 只能是 hkdf-sha256');
    } else if (Buffer.from(str(rawEnc.salt), 'base64').length !== 16) {
      errors.push('enc.salt 要是 16 字节的 base64（打加密包时自动生成，别手写）');
    } else {
      enc = { v: 2, alg: 'aes-256-gcm', kdf: 'hkdf-sha256', salt: str(rawEnc.salt) };
    }
  }
  const sig = str(raw.sig);
  const name = str(raw.name);
  if (!sceneNameOk(name)) errors.push('name 要是小写字母/数字/点/下划线，且以字母开头（例：kingdee-purchase-order）');
  const version = str(raw.version);
  if (!VERSION_RE.test(version)) errors.push(`version 要写成 2026.11.1 这样（读到 ${JSON.stringify(raw.version)}）`);
  const title = str(raw.title) || name;
  const description = str(raw.description);
  if (!description) errors.push('缺 description：一句话说这份知识包讲什么（会显示在设置页）');
  const minSeeAct = str(raw.minSeeAct);
  if (minSeeAct && !VERSION_RE.test(minSeeAct)) {
    errors.push(`minSeeAct 要写成 0.43.0 这样（读到 ${JSON.stringify(raw.minSeeAct)}）`);
  }
  const scenes = slugList(raw.scenes);
  for (const folder of scenes) {
    if (!sceneNameOk(folder)) errors.push(`scenes[] 里的 ${folder} 不是合法目录名（小写字母/数字/点/下划线）`);
  }
  if (!scenes.length) warnings.push('清单没写 scenes[]：按包里 scenes\\ 下的目录全装');

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    manifest: errors.length ? null : {
      format,
      name,
      version,
      title,
      description,
      minSeeAct,
      source: slugList(raw.source),
      license: str(raw.license),
      createdAt: str(raw.createdAt),
      // 工坊 0.8.3 起会写 updatedAt 并把它算进签名；规范化时丢掉这一项，
      // 重算的 canonicalJson 就跟签名原文不一致，合法包也会被判成 KB_BAD_SIG。
      // 没有就不写（与工坊 `src/kb/pack.mjs` 的 validateManifest 同一口径）。
      ...(str(raw.updatedAt) ? { updatedAt: str(raw.updatedAt) } : {}),
      scenes,
      enc,
      sig: format === 2 ? sig : '',
    },
  };
}

const readEntriesFromDir = (root) => {
  const files = new Map();
  const walk = (rel) => {
    const abs = join(root, rel);
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childRel);
      else if (entry.isFile()) files.set(childRel, readFileSync(join(root, childRel)));
    }
  };
  walk('');
  return files;
};

/**
 * 把「zip 或目录」读成条目表，并把可能的多套一层目录剥掉
 * （Windows 资源管理器压缩 / `Compress-Archive` 常带一个顶层目录）。
 * @returns {{files:Map<string,Buffer>, root:string, kind:'zip'|'dir'}}
 */
/** 把 zip 层那些错误码翻成「知识包这一层」的话：客户看到的是「这个包装不了，因为…」，
 *  而不是 `ZIP_BAD_DIR` 这种内部码。装不了就是装不了，一律 KbError（HTTP 面据此回 400，不再漏成 500）。*/
function readZipSafe(buffer, label = '') {
  try {
    return readZip(buffer);
  } catch (error) {
    if (error instanceof ZipError) {
      const what = label ? `${basename(label)} ` : '这个文件';
      throw new KbError(`${what}不是能识别的知识包（zip 读不开：${error.message}）`, 'KB_BAD_ZIP');
    }
    throw error;
  }
}

export function loadEntries(source) {
  let files;
  let kind;
  if (Buffer.isBuffer(source)) {
    files = readZipSafe(source);
    kind = 'zip';
  } else {
    const path = resolve(String(source ?? ''));
    if (!existsSync(path)) throw new KbError(`找不到知识包：${path}`, 'KB_NOT_FOUND');
    if (statSync(path).isDirectory()) {
      files = readEntriesFromDir(path);
      kind = 'dir';
    } else {
      files = readZipSafe(readFileSync(path), path);
      kind = 'zip';
    }
  }
  if (!files.size) throw new KbError('这个包里没有文件', 'KB_EMPTY');

  const atRoot = files.has(KB_MANIFEST);
  let root = '';
  if (!atRoot) {
    // 找一个「唯一一层」的根目录：<前缀>/manifest.json 只出现一次
    const candidates = [...files.keys()].filter((name) => name.endsWith(`/${KB_MANIFEST}`));
    if (!candidates.length) throw new KbError(`包里找不到 ${KB_MANIFEST}（知识包根上要有它）`, 'KB_NO_MANIFEST');
    if (candidates.length > 1) {
      throw new KbError(`包里有 ${candidates.length} 份 ${KB_MANIFEST}，不知道该用哪份：${candidates.join(' / ')}`, 'KB_NO_MANIFEST');
    }
    root = candidates[0].slice(0, -KB_MANIFEST.length).replace(/\/$/, '');
  }
  const trimmed = new Map();
  for (const [name, data] of files) {
    if (root) {
      if (!name.startsWith(`${root}/`)) continue; // 根目录外的（__MACOSX 之类）直接忽略
      trimmed.set(name.slice(root.length + 1), data);
    } else {
      trimmed.set(name, data);
    }
  }
  return { files: trimmed, root, kind };
}

/**
 * 读 + 全量校验，不落盘。UI 的「先看再装」和 CLI 的 `--dry-run` 都走它。
 *
 * 0.79.0：`format: 2` 的包会在这里把正文（`kb1:`）解成明文，交给上层再决定怎么落盘；
 * 签名对不上**当场整包拒**（`KB_BAD_SIG`），`--force` 也不放行。没签名的 v2 包只警告一句。
 *
 * @param {string|Buffer} source
 * @param {{requireSigned?:boolean}} [opts] `requireSigned` 只给「我们自己的包」用（预置 seed / 发版自检）
 * @returns {{manifest:object, scenes:Array<{folder:string, sceneFile:string, routineFile:string, scene:object,
 *            routine:object|null, text:string}>, files:Map<string,Buffer>, warnings:string[], signed:boolean}}
 */
export function readPackage(source, { requireSigned = false } = {}) {
  const { files } = loadEntries(source);
  const manifestText = files.get(KB_MANIFEST);
  if (!manifestText) throw new KbError(`包里找不到 ${KB_MANIFEST}`, 'KB_NO_MANIFEST');
  let parsed;
  try {
    parsed = JSON.parse(manifestText.toString('utf8'));
  } catch (error) {
    throw new KbError(`${KB_MANIFEST} 不是合法 JSON：${error.message}`, 'KB_BAD_MANIFEST');
  }
  const check = validateManifest(parsed);
  if (!check.valid) throw new KbError(`清单不合格：\n- ${check.errors.join('\n- ')}`, 'KB_BAD_MANIFEST');
  const manifest = check.manifest;
  const warnings = [...check.warnings];

  // 签名：有就必须过（篡改过 / 伪造的当场拒，不给 --force 留后门）；没有只警告一句。
  let signed = false;
  if (manifest.format === 2) {
    const verdict = verifyManifest(manifest);
    if (verdict.ok) {
      signed = true;
    } else if (manifest.sig) {
      throw new KbError(`这个包${verdict.reason} —— 整包不收（签名不过的包一个字都不装）`, 'KB_BAD_SIG');
    } else if (requireSigned) {
      throw new KbError('这个包没有签名，而这里只收签名包（预置 / 发版自检）', 'KB_BAD_SIG');
    } else {
      warnings.push('这个包没有签名：装得上，但没法证明它是我们出的（自己打的包可以不管）');
    }
  }

  const folders = manifest.scenes.length
    ? manifest.scenes
    : [...new Set([...files.keys()]
      .filter((name) => name.startsWith('scenes/') && name.endsWith(`/${SCENE_FILE}`))
      .map((name) => name.slice('scenes/'.length, -(`/${SCENE_FILE}`).length)))];

  if (!folders.length) throw new KbError('包里一个场景都没有（要有 scenes\\<名字>\\scene.md）', 'KB_NO_SCENES');

  const scenes = [];
  for (const folder of folders) {
    if (!sceneNameOk(folder)) throw new KbError(`场景目录名不合法：${folder}`, 'KB_BAD_SCENE');
    const sceneBuf = files.get(`scenes/${folder}/${SCENE_FILE}`);
    if (!sceneBuf) throw new KbError(`场景 ${folder} 缺 ${SCENE_FILE}`, 'KB_BAD_SCENE');
    if (sceneBuf.length > MAX_SCENE_BYTES) throw new KbError(`场景 ${folder} 的 ${SCENE_FILE} 太大`, 'KB_BAD_SCENE');
    // format 2：正文是包内层密文，这里解成明文，交给上层决定怎么落盘（导入时再按本机密钥重封）。
    const rawText = sceneBuf.toString('utf8');
    let text = rawText;
    if (manifest.format === 2) {
      try {
        text = openSceneText(rawText, { folder, salt: manifest.enc.salt, pkgName: manifest.name });
      } catch (error) {
        throw new KbError(`场景 ${folder} 的正文解不开：${error.message}`, 'KB_BAD_SCENE');
      }
    }
    const scene = parseScene(text, folder);
    if (!scene) throw new KbError(`场景 ${folder} 的 ${SCENE_FILE} 缺 frontmatter（name / description）`, 'KB_BAD_SCENE');
    if (scene.locked) throw new KbError(`场景 ${folder} 的正文是用「本机密钥」封的（别人的 data\\scenes 里拷出来的）：知识包不能这么打`, 'KB_BAD_SCENE');
    if (!sceneNameOk(scene.name)) throw new KbError(`场景 ${folder} 里的 name 不合法（${scene.name}）`, 'KB_BAD_SCENE');
    if (scene.name !== folder) {
      warnings.push(`场景目录 ${folder} 里写的 name 是 ${scene.name}：清单按目录名装，正文按 name 匹配，别混`);
    }
    let routine = null;
    const routineBuf = files.get(`scenes/${folder}/${ROUTINE_FILE}`);
    if (routineBuf) {
      try {
        routine = JSON.parse(routineBuf.toString('utf8'));
      } catch (error) {
        throw new KbError(`场景 ${folder} 的 ${ROUTINE_FILE} 不是合法 JSON：${error.message}`, 'KB_BAD_SCENE');
      }
      const routineCheck = validateRoutine(routine);
      if (!routineCheck.ok) {
        throw new KbError(`场景 ${folder} 的 ${ROUTINE_FILE} 不合格：\n- ${routineCheck.errors.join('\n- ')}`, 'KB_BAD_SCENE');
      }
      if (Number(routine.version) !== ROUTINE_VERSION) {
        throw new KbError(`场景 ${folder} 的例程版本是 ${routine.version}，本机只认 ${ROUTINE_VERSION}`, 'KB_BAD_SCENE');
      }
    }
    scenes.push({ folder, scene, routine, text, sceneFile: `scenes/${folder}/${SCENE_FILE}`, routineFile: routine ? `scenes/${folder}/${ROUTINE_FILE}` : '' });
  }
  return { manifest, scenes, files, warnings, signed };
}

const stamp = (now = new Date()) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
};

/** 同名场景先整目录挪进 `scenes\.backup\<名字>-<时间>`（不删 —— 人的改动能找回）。
 *  同一秒里连做两次（导入完马上撤掉 / 连装两版）会让目录名撞车，撞了就加 `-2`、`-3`，
 *  绝不让 rename 覆盖掉上一份备份（Windows 上会直接 EPERM/ENOTEMPTY）。*/
function backupScene(folder, dir, now = new Date()) {
  const target = join(dir, folder);
  if (!existsSync(target)) return '';
  const backupRoot = join(dir, '.backup');
  mkdirSync(backupRoot, { recursive: true });
  const base = `${folder}-${stamp(now)}`;
  let dest = join(backupRoot, base);
  for (let n = 2; existsSync(dest); n += 1) {
    dest = join(backupRoot, `${base}-${n}`);
    if (n > 99) throw new KbError(`备份目录 ${base} 已经撞了 99 次，先清一下 ${backupRoot}`, 'KB_BACKUP');
  }
  renameSync(target, dest);
  return dest;
}

/**
 * 导入一个知识包。
 * @param {{source:string|Buffer, dir?:string, dryRun?:boolean, force?:boolean, currentVersion?:string, now?:Date}} opts
 * @returns {{ok:boolean, package:{name:string,version:string,title:string}, installed:Array, replaced:Array,
 *            backupDir:string, warnings:string[], dryRun:boolean}}
 */
export function importPackage({ source, dir, dryRun = false, force = false, currentVersion = '', requireSigned = false, now = new Date() }) {
  const target = dir || scenesDir();
  const pkg = readPackage(source, { requireSigned });
  const { manifest } = pkg;

  const warnings = [...pkg.warnings];
  if (manifest.minSeeAct && currentVersion && compareVersion(currentVersion, manifest.minSeeAct) < 0) {
    const message = `这个知识包要见行 ${manifest.minSeeAct} 以上（本机 ${currentVersion}）：先升级见行再装`;
    if (!force) throw new KbError(message, 'KB_VERSION');
    warnings.push(`${message}（--force 强行装了）`);
  }
  // 同一份包里重复的目录名 = 清单写重了，直接拒（否则会自己覆盖自己）
  const seen = new Set();
  for (const item of pkg.scenes) {
    if (seen.has(item.folder)) throw new KbError(`清单里 ${item.folder} 出现了两次`, 'KB_BAD_MANIFEST');
    seen.add(item.folder);
  }

  const plan = pkg.scenes.map((item) => {
    const exists = existsSync(join(target, item.folder));
    return { folder: item.folder, exists, name: item.scene.name, steps: item.routine?.steps?.length ?? 0 };
  });
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      package: { name: manifest.name, version: manifest.version, title: manifest.title },
      installed: plan,
      replaced: plan.filter((row) => row.exists).map((row) => row.folder),
      backupDir: '',
      warnings,
    };
  }

  mkdirSync(target, { recursive: true });
  const installed = [];
  const replaced = [];
  let backupDir = '';
  for (const item of pkg.scenes) {
    // 启用/停用是人的选择，不属于包内容（0.49.1）：覆盖前记下来，装完原样写回 ——
    // 否则升一版知识包，人明明停用过的场景会自己又活了。
    const keepEnabled = readSceneState(join(target, item.folder)).enabled;
    const backup = backupScene(item.folder, target, now);
    if (backup) {
      replaced.push(item.folder);
      backupDir = backupDir || dirname(backup);
    }
    const folderDir = join(target, item.folder);
    mkdirSync(folderDir, { recursive: true });
    // format 2 的包在这里「落盘即换钥匙」：正文用包内层解出来后，立刻换成本机密钥（kb2）再写。
    // 于是 `data\scenes` 整个拷到别的机器 / 别的 Windows 用户 —— 解不开。format 1 老包照旧写明文。
    const onDisk = pkg.manifest.format === 2
      ? sealSceneText(item.text, { mode: 'local', folder: item.folder })
      : pkg.files.get(item.sceneFile);
    writeFileSync(join(folderDir, SCENE_FILE), onDisk);
    if (item.routineFile) writeFileSync(join(folderDir, ROUTINE_FILE), pkg.files.get(item.routineFile));
    writeFileSync(join(folderDir, KB_MARK), `${JSON.stringify({
      pkg: manifest.name,
      version: manifest.version,
      title: manifest.title,
      source: manifest.source,
      license: manifest.license,
      format: manifest.format,
      enc: pkg.manifest.format === 2 ? 'local' : 'none',
      signed: pkg.signed === true,
      importedAt: now.toISOString(),
    }, null, 2)}\n`, 'utf8');
    if (!keepEnabled) writeSceneState(folderDir, false, now);
    installed.push({
      folder: item.folder,
      name: item.scene.name,
      description: item.scene.description,
      steps: item.routine?.steps?.length ?? 0,
      replaced: Boolean(backup),
    });
  }
  return {
    ok: true,
    dryRun: false,
    package: { name: manifest.name, version: manifest.version, title: manifest.title },
    installed,
    replaced,
    backupDir,
    warnings,
  };
}

/** 读一个场景目录里的来源标记（没有 = 人自己存的技能）。 */
export function readMark(folder, dir = scenesDir()) {
  const file = join(dir, folder, KB_MARK);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 已装的清单（给设置页 / `kb list`）：每个场景带来源、版本、来源链接。
 * 只列磁盘上真有的场景目录，标记读不出来就当「自己存的」。
 */
export function listInstalled(dir = scenesDir()) {
  if (!existsSync(dir)) return [];
  const rows = [];
  // 和 readScenes 同一套：本机密钥先探一次，探失败整批记同一原因（0.85.9）
  const ensureLocalKey = createLocalKeyProbe();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '.backup') continue;
    const folder = entry.name;
    const sceneFile = join(dir, folder, SCENE_FILE);
    if (!existsSync(sceneFile)) continue;
    let scene = null;
    try {
      const text = readFileSync(sceneFile, 'utf8');
      scene = parseScene(text, folder, { lockFailure: ensureLocalKey() });
    } catch {
      /* 坏文件不列，和 listScenes 一致 */
    }
    if (!scene) continue;
    const mark = readMark(folder, dir);
    const routineFile = join(dir, folder, ROUTINE_FILE);
    let steps = 0;
    if (existsSync(routineFile)) {
      try {
        const routine = JSON.parse(readFileSync(routineFile, 'utf8'));
        steps = Array.isArray(routine.steps) ? routine.steps.length : 0;
      } catch {
        /* */
      }
    }
    let mtime = 0;
    try {
      mtime = statSync(sceneFile).mtimeMs;
    } catch {
      /* */
    }
    rows.push({
      folder,
      name: scene.name,
      description: scene.description,
      triggers: scene.triggers,
      steps,
      managed: Boolean(mark),
      pkg: mark?.pkg ?? '',
      version: mark?.version ?? '',
      title: mark?.title ?? '',
      source: Array.isArray(mark?.source) ? mark.source : [],
      license: mark?.license ?? '',
      format: Number(mark?.format ?? 0),
      enc: mark?.enc ?? 'none',
      signed: mark?.signed === true,
      locked: scene.locked === true,
      // 0.85.9：解不开要分清是哪一种（换了机器 / 本机密钥这次没读出来 / 文件坏了）——
      // 以前一律「本机未解锁」，一次 DPAPI 超时就把整库报成「在别的机器上装的」
      lockReason: scene.lockReason || '',
      lockHint: (scene.locked === true && scene.lockReason) ? (LOCK_HINTS[scene.lockReason] || LOCK_HINTS.KB_CRYPT) : '',
      lockDetail: String(scene.lockDetail || '').slice(0, 300),
      importedAt: mark?.importedAt ?? '',
      updatedAt: mtime ? new Date(mtime).toISOString() : '',
      enabled: readSceneState(join(dir, folder)).enabled,
    });
  }
  return rows.sort((a, b) => String(b.importedAt || b.updatedAt).localeCompare(String(a.importedAt || a.updatedAt)));
}

/** 撤掉一个场景（知识包装的、人自己存的都走这条；人自己存的没有标记，删了没有备份）。 */
export function removeInstalled(folder, dir = scenesDir()) {
  const name = str(folder);
  if (!sceneNameOk(name)) throw new KbError('场景名不合法', 'KB_BAD_NAME');
  const target = join(dir, name);
  if (!existsSync(target)) return { ok: true, removed: false, backup: '' };
  const mark = readMark(name, dir);
  let backup = '';
  if (mark) backup = backupScene(name, dir) || '';
  else rmSync(target, { recursive: true, force: true });
  return { ok: true, removed: true, backup };
}

/**
 * 收件箱里有哪些包（设置页「导入知识包」用）：只**读清单**报名字和版本，不导入。
 * 坏包也列出来并带上原因 —— 客户最需要看到的是「这个 zip 不行，为什么」。
 */
export function listInbox(dir = inboxDir()) {
  if (!existsSync(dir)) return [];
  // 收件箱本该是个文件夹。若同名位置上是个文件（客户改名/解压解错时很常见），
  // 直接 readdirSync 会抛 ENOTDIR 把整条命令崩掉 —— 这里当成「空收件箱」，让上层自己去建目录。
  let stat = null;
  try {
    stat = statSync(dir);
  } catch {
    /* 读不到就当没有 */
  }
  if (!stat?.isDirectory()) return [];
  const rows = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (extname(entry.name).toLowerCase() !== '.zip') continue;
    const file = join(dir, entry.name);
    const row = {
      file, name: entry.name, size: 0, mtime: '', ok: false, error: '',
      pkg: '', version: '', title: '', description: '', minSeeAct: '', source: [], scenes: 0, warning: '',
      format: 0, encrypted: false, signed: false,
    };
    try {
      const info = statSync(file);
      row.size = info.size;
      row.mtime = info.mtime.toISOString();
    } catch {
      /* */
    }
    try {
      const pkg = readPackage(file);
      row.ok = true;
      row.pkg = pkg.manifest.name;
      row.version = pkg.manifest.version;
      row.title = pkg.manifest.title;
      row.description = pkg.manifest.description ?? '';
      row.minSeeAct = pkg.manifest.minSeeAct ?? '';
      row.source = Array.isArray(pkg.manifest.source)
        ? pkg.manifest.source.filter((url) => typeof url === 'string')
        : (typeof pkg.manifest.source === 'string' && pkg.manifest.source ? [pkg.manifest.source] : []);
      row.scenes = pkg.scenes.length;
      row.warning = pkg.warnings[0] ?? '';
      row.format = pkg.manifest.format;
      row.encrypted = pkg.manifest.format === 2;
      row.signed = pkg.signed === true;
    } catch (error) {
      row.error = error?.message ?? String(error);
    }
    rows.push(row);
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 收件箱每一行补上「这台机器上已装这个包的哪一版」（设置页要据此说「能更新 / 已装同版本 / 比已装旧」）。
 * 已装版本按包名取最高那一版 —— 场景是被多个版本的包陆陆续续装进来的，取最低会误报成「有新版本」。
 */
export function withInstalledVersions(rows, installed = []) {
  const have = new Map();
  for (const scene of installed) {
    if (!scene?.pkg) continue;
    const prev = have.get(scene.pkg);
    if (!prev || compareVersion(scene.version, prev) > 0) have.set(scene.pkg, String(scene.version ?? ''));
  }
  return rows.map((row) => ({ ...row, installedVersion: row.pkg ? (have.get(row.pkg) ?? '') : '' }));
}

/**
 * 把一个「已经校验过的包目录（或现成的 zip）」打成 zip（开发侧打包 / 工坊那边同一套口径）。
 *
 * 0.79.0：
 *   · `encrypt:true` → 正文换成 `kb1:` 密文 + manifest 加 `enc`（新盐）；源本来就是加密包时**强制保持加密**
 *     （绝不可能「读密文、写明文」这种静默解密）。
 *   · `sign:true` → 用知识包私钥签 manifest（私钥见 `kbcrypt.loadKbPrivateKey`）。
 *
 * @param {{from:string, to:string, encrypt?:boolean, sign?:boolean, privateKeyPem?:string, minSeeAct?:string}} opts
 */
export function packPackage({ from, to, encrypt = false, sign = false, privateKeyPem = '', minSeeAct = '' }) {
  const pkg = readPackage(from);
  const source = pkg.files.get(KB_MANIFEST);
  if (!source) throw new KbError(`少了 ${KB_MANIFEST}`, 'KB_NO_MANIFEST');

  // 源是加密包 → 产物也必须加密（否则一次「重打」就把内容摊成明文了）
  const wantEncrypt = encrypt || pkg.manifest.format === 2;
  const salt = wantEncrypt ? newSalt() : '';
  // 加密包只有 0.79.0+ 读得懂（format 2 / kb1 是这一版才有的），清单里没写或写得比底线还低就按底线抬上去 ——
  // 与工坊 `KB_MIN_SEEACT_ENCRYPTED` 同一口径；明文老包不动（客户手里的旧包照旧能装）。
  let nextMinSeeAct = str(minSeeAct) || str(pkg.manifest.minSeeAct) || '';
  if (wantEncrypt && (!nextMinSeeAct || compareVersion(nextMinSeeAct, KB_MIN_SEEACT_ENCRYPTED) < 0)) {
    nextMinSeeAct = KB_MIN_SEEACT_ENCRYPTED;
  }
  const outManifest = {
    ...pkg.manifest,
    format: wantEncrypt ? 2 : 1,
    minSeeAct: nextMinSeeAct,
    enc: wantEncrypt ? { v: 2, alg: 'aes-256-gcm', kdf: 'hkdf-sha256', salt } : null,
    sig: '',
  };

  const entries = [];
  for (const item of pkg.scenes) {
    const text = wantEncrypt
      ? sealSceneText(item.text, { mode: 'pkg', folder: item.folder, salt, pkgName: outManifest.name })
      : item.text;
    entries.push({ name: item.sceneFile, data: Buffer.from(text, 'utf8') });
    if (item.routineFile) entries.push({ name: item.routineFile, data: pkg.files.get(item.routineFile) });
  }
  const signed = Boolean(sign);
  if (signed) {
    outManifest.sig = signManifest(outManifest, loadKbPrivateKey(privateKeyPem));
  } else {
    delete outManifest.sig;
  }
  // manifest 要排在最前面（人解压先看到它）
  entries.unshift({ name: KB_MANIFEST, data: Buffer.from(`${JSON.stringify(outManifest, null, 2)}\n`, 'utf8') });
  if (pkg.files.has(KB_README)) entries.splice(1, 0, { name: KB_README, data: pkg.files.get(KB_README) });

  const target = resolve(String(to));
  mkdirSync(dirname(target), { recursive: true });
  const buffer = writeZip(entries);
  writeFileSync(target, buffer);

  // 打完自检一遍：加密包必须真的读得回来（盐写错 / 场景漏封 在这里当场炸，而不是到客户机上）
  readPackage(target, { requireSigned: signed });

  return {
    ok: true,
    file: target,
    bytes: buffer.length,
    package: { name: outManifest.name, version: outManifest.version, title: outManifest.title },
    scenes: pkg.scenes.length,
    format: outManifest.format,
    encrypted: Boolean(wantEncrypt),
    signed,
    // 与 zip 同名的说明文件，客户双击就能看
    readme: baseEntriesHint(outManifest),
  };
}

const baseEntriesHint = (manifest) => `${manifest.title}（${manifest.version}）`;

export { ZipError };
