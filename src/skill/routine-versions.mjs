/**
 * routine-versions.mjs —— 例程的版本化与「坏一版退旧版」（自进化学路移植 · D1/D3）。
 *
 * 为什么要有这一层：见行原来的例程是一份 `routine.json`，**改坏就是改坏** —— 回放失败只能让人/模型
 * 现场重做一遍，然后把重做的那条盖上去；一旦新版只适配了「新版页面」而这台机器还是旧版，就整条路作废。
 * 自进化那套的做法是：保存时把**被替换的那一份**留成 `routine.v<n>.json`（只留最近 2 份），
 * 回放先试最新版，失败且**没有任何一步向外发过**时自动试旧版，回执明说「你最新那版坏了，刚才用的是 v2」。
 *
 * 三条口径（对应设计稿 §2.2，别在这里松）：
 *   · 只留最近 `KEEP_VERSIONS` 份 —— 修得勤的时候不至于把目录塞满；
 *   · **已发出就不退**：某一步带 `outward:true` 并成功之后，这次运行就进入「已向外发」状态；
 *     之后再失败一律不退旧版、也不提议整条重跑（重复提交是真事故，对应 D3）；
 *   · 参数表对不上的旧版跳过（新版的参数已经变了，旧版拿去跑等于拿错的模板点屏幕）。
 *
 * 纯函数 + 文件系统，不依赖引擎：保存/保留/选择各是一条可单测的口径（`tools\test-routine-versions.mjs`）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 保留几份被替换的版本（新版之外）。ec 也是 2：跑一次不会试超过 2 个旧版。 */
export const KEEP_VERSIONS = 2;

/** 例程主文件名，与 `src\skill\routine.mjs` / `src\kb\scenes.mjs` 同一份（别另立）。 */
export const ROUTINE_FILE = 'routine.json';

const VERSION_RE = /^routine\.v(\d+)\.json$/;

/** 某号的版本文件路径。 */
export function versionPath(dir, n) {
  return join(dir, `routine.v${Math.max(1, Math.trunc(Number(n) || 1))}.json`);
}

/** 读一份 JSON，坏了返回 null（旧版坏了不该让整条路报错）。 */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 键排序后的规范串：比较「内容有没有变」，不比较属性顺序。 */
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

/**
 * 比较用的内容：抹掉 `createdAt` —— 每次保存都会重写它，不抹掉的话「内容没变」永远判成变了，
 * 于是每保存一次就多一个版本，把 2 份的额度吃光。
 */
function comparable(routine) {
  if (!routine || typeof routine !== 'object') return routine;
  const copy = { ...routine };
  delete copy.createdAt;
  return copy;
}

/** 目录里已有的版本号（升序）。 */
export function versionNumbers(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const match = VERSION_RE.exec(name);
    if (match) out.push(Number(match[1]));
  }
  return out.sort((a, b) => a - b);
}

/**
 * 被替换的版本，新→旧，最多 `KEEP_VERSIONS` 份。
 * 解析不了、或与更新的一份完全相同的，跳过 —— 它们只是兜底，缺一份不该让回放失败。
 *
 * @param {string} dir 例程所在目录
 * @returns {Array<{version: number, routine: object, path: string}>}
 */
export function keptVersions(dir) {
  const newestFirst = versionNumbers(dir).reverse();
  const out = [];
  const seen = new Set();
  for (const version of newestFirst) {
    if (out.length >= KEEP_VERSIONS) break;
    const path = versionPath(dir, version);
    const routine = readJson(path);
    if (!routine) continue;
    const key = canonical(comparable(routine));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ version, routine, path });
  }
  return out;
}

/**
 * 保存一份例程：内容有变化才生成新版本，并只留最近 `KEEP_VERSIONS` 份。
 *
 * @param {string} dir 例程所在目录（场景目录那一层）
 * @param {object} routine 已校验过的例程对象
 * @param {{validate?: (routine: object) => ({ok: boolean, errors?: string[]})}} [options]
 * @returns {{ok: boolean, changed: boolean, version: number, kept: number[], errors?: string[]}}
 */
export function saveVersioned(dir, routine, { validate } = {}) {
  if (typeof validate === 'function') {
    const check = validate(routine);
    if (!check?.ok) return { ok: false, changed: false, version: 0, kept: [], errors: check?.errors ?? ['例程不合格'] };
  }
  mkdirSync(dir, { recursive: true });
  const mainFile = join(dir, ROUTINE_FILE);

  // 1) 内容没变：什么都不写（否则每存一次就吃一份版本额度）。
  if (existsSync(mainFile)) {
    const current = readJson(mainFile);
    if (current && canonical(comparable(current)) === canonical(comparable(routine))) {
      return { ok: true, changed: false, version: 0, kept: versionNumbers(dir) };
    }
  }

  // 2) 把现有那份退成版本文件：号 = 现有最大号 + 1（保留原文件里的内容，不再改写它）。
  let kept = versionNumbers(dir);
  if (existsSync(mainFile)) {
    const next = (kept.length ? kept[kept.length - 1] : 0) + 1;
    try {
      renameSync(mainFile, versionPath(dir, next));
      kept = [...kept, next];
    } catch {
      // 名字被占 / 文件被占：复制一份再覆盖（复制失败就算了，主文件照写，别把保存挡住）
      try {
        writeFileSync(versionPath(dir, next), readFileSync(mainFile, 'utf8'), 'utf8');
        kept = [...kept, next];
      } catch { /* 旧版留不下，但不挡新保存 */ }
    }
  }

  // 3) 写新版，并把超额的老版本删掉（从最老的删起）。
  writeFileSync(mainFile, `${JSON.stringify(routine, null, 2)}\n`, 'utf8');
  kept.sort((a, b) => a - b);
  while (kept.length > KEEP_VERSIONS) {
    const oldest = kept.shift();
    try {
      rmSync(versionPath(dir, oldest), { force: true });
    } catch { /* 删不掉也不挡 */ }
  }
  return { ok: true, changed: true, version: kept.length ? kept[kept.length - 1] : 0, kept };
}

/** 参数表里的名字（`params` 可以是对象或数组两种写法，见 routine.mjs 的 paramFields）。 */
function paramNames(routine) {
  const raw = routine?.params;
  if (Array.isArray(raw)) return raw.map((item) => String(item?.name ?? '')).filter(Boolean).sort();
  if (raw && typeof raw === 'object') return Object.keys(raw).sort();
  return [];
}

/** 旧版还能不能接这次的调用：参数名必须与最新版一致（不一致就跳过，别拿错的模板点屏幕）。 */
export function paramsFit(newest, kept) {
  const a = paramNames(newest);
  const b = paramNames(kept);
  if (a.length !== b.length) return false;
  return a.every((name, index) => name === b[index]);
}

/**
 * 先跑最新版；失败且**还没有一步向外发过**时，按新→旧试保留的版本（最多 `KEEP_VERSIONS` 份）。
 *
 * @param {object} options
 * @param {object} options.newest 最新版例程
 * @param {Array<{version: number, routine: object}>} [options.kept] `keptVersions()` 的返回
 * @param {(routine: object) => Promise<object>} options.run 回放一个版本的函数（通常包 `runRoutine`）
 * @returns {Promise<{result: object, ran: object, fallback?: {version: number, newest: object}}>}
 */
export async function runWithFallback({ newest, kept = [], run }) {
  const first = await run(newest);
  if (first?.ok) return { result: first, ran: newest };
  // D3：已经向外发过 —— 绝不退旧版（旧版会把同一次提交再发一遍）。
  if (first?.outwardDone === true) return { result: first, ran: newest };

  for (const item of kept) {
    if (!item?.routine) continue;
    if (!paramsFit(newest, item.routine)) continue;
    if (item.routine === newest) continue;
    const next = await run(item.routine);
    if (next?.ok) return { result: next, ran: item.routine, fallback: { version: item.version, newest: first } };
    if (next?.outwardDone === true) return { result: next, ran: item.routine };
  }
  return { result: first, ran: newest };
}

/**
 * 最新版失败时的那句「怎么修」（ec 的 `REPAIR_NOW`）：只说「坏了」等于让人原样重跑。
 * 三步——先用手做完看现场 → 用原名存新版 → 存完再跑一次确认（新版不会自动「替好」，得有人存）。
 *
 * @param {{result?: object}} [options] `result` 是最新那次失败的返回值（用 `step` / `text` 说清坏在哪）
 * @returns {string}
 */
export function repairText({ result } = {}) {
  const step = Number(result?.step) || 0;
  const where = step ? `第 ${step} 步` : '回放里';
  const why = String(result?.text ?? result?.detail ?? '').trim().slice(0, 160);
  return '现在就修（别让这条一直坏着）：① 先用手把这件事做一遍，看现场哪一步跟例程不一样；'
    + '② 用**原来的名字**把这遍步骤存成新版（会多一个版本，旧版仍留着）；③ 存完再跑一次确认。'
    + (why ? `\n坏在${where}：${why}` : '');
}

/**
 * 用到旧版时要说的那句话（跟着结果一起回给人/模型）—— 不说清「用的是旧版」，人会以为新版修好了。
 *
 * @param {{version: number, newest: object}} fallback
 * @returns {string}
 */
export function fallbackText(fallback) {
  const step = Number(fallback?.newest?.step) || 0;
  const where = step ? `第 ${step} 步` : '回放中';
  const why = String(fallback?.newest?.text ?? '').trim().slice(0, 200) || '没留下原因';
  return `⚠ 这次跑的是 v${fallback?.version}（旧版）：你最新的那版在${where}坏了——${why}。`
    + '要修就在这条旧版跑通的基础上改，再用同一个名字存成新版（会再生成一个版本，旧的仍留着）。';
}

/**
 * 保存后回给人/模型的一句话（版本号与「旧版还留着」都说清）。
 *
 * @param {{changed: boolean, version: number, kept: number[]}} saved `saveVersioned()` 的返回
 * @returns {string}
 */
export function savedText(saved) {
  if (!saved?.changed) return '例程内容没变，没有生成新版本（旧版仍在）。';
  const kept = (saved.kept ?? []).filter((n) => n < saved.version);
  const tail = kept.length ? `；上一版留作 v${kept[kept.length - 1]}` : '';
  return `已保存，本版记为 v${saved.version}${tail}。以后这版回放失败、且还没向外发过时，会自动试旧版。`;
}
