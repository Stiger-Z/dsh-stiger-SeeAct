/**
 * 代码自校验（0.42.2）——封条验的是**磁盘上的文件**，这里验的是**跑起来的那几段函数**。
 *
 * 为什么要多这一层（口径见 `00、DSH助手\reports\正向设计复审-2026-12-26\卷宗\CONTRACT-版本流水.md` §5.64）：封条（`seal.json`）只证明「exe 的字节没变」，
 * 而破解要做的就是让「变了的那份」也能跑起来 —— 一旦有人把 blob 抠出来改完再换回去，封条要么被一起改掉，
 * 要么 exe 哈希对不上被拒。自校验补的是另一半：**授权判断本身的那几段源码文本，必须和出包时烤进去的哈希一致**。
 *
 * 怎么烤进去的（`tools\build-sealed.mjs` 的两遍构建）：
 *   ① 先打一版**没有**期望哈希表的 bundle，跑 `--print-integrity` 把哈希打出来；
 *   ② 用这串哈希当 `__SEEACT_INTEGRITY__` 再打一版正式 bundle，并**再跑一次** `--print-integrity` 复核，
 *      两遍不一致就让构建失败（minify 换名字导致哈希漂移时，宁可不出包）。
 *
 * 诚实口径：这**不是**不可绕过的东西 —— 换掉 `Function.prototype.toString`、或者把这里整段注释掉再重打，
 * 都能过。成本从「改一处 if」变成「找到并改掉 3–4 处、还不能让哈希表自己露馅」。目标是抬高成本，不是密不透风。
 */
import { createHash } from 'node:crypto';

/** `Function.prototype.toString` 的原始引用：模块加载时就抓住，后面用自己这份算哈希。 */
const captureToString = Function.prototype.toString;

/**
 * 出包时烤进来的期望哈希表（`{ 名字: 16 位 hex }`）。
 * 源码运行 / 从源码重打时这个常量是 `null` → 整层检查跳过（插件与台架不受影响）。
 */
const BAKED = (() => {
  try {
    const raw = typeof __SEEACT_INTEGRITY__ === 'string' ? __SEEACT_INTEGRITY__ : '';
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
})();

/** 这份程序有没有把期望哈希表烤进去（只有 `build-sealed.mjs` 会）。 */
export const INTEGRITY_ARMED = BAKED !== null;
export const INTEGRITY_EXPECTED = BAKED;

/** 一段函数文本的指纹。`name` 一起进哈希，防止两段同文本的函数互换。 */
export function digestOf(name, fn) {
  return createHash('sha256').update(`${name}|${captureToString.call(fn)}`).digest('hex').slice(0, 16);
}

/** 按 `{ 名字: 函数 }` 算出一份哈希表（构建时的 `--print-integrity` 与运行期共用这一份算法）。 */
export function computeIntegrity(map) {
  const out = {};
  for (const name of Object.keys(map).sort()) {
    out[name] = typeof map[name] === 'function' ? digestOf(name, map[name]) : 'not-a-function';
  }
  return out;
}

/**
 * 纯比较（不读环境，方便台架直接喂两串哈希）。
 * @returns {{ok:boolean, bad?:string[], reason?:string}}
 */
export function compareIntegrity(expected, map) {
  const got = computeIntegrity(map);
  const bad = Object.keys(expected ?? {}).filter((name) => got[name] !== expected[name]);
  // 被盯住的函数在运行期不见了（比如整段被删掉再补一个同名空壳）也算 mismatch。
  for (const name of Object.keys(got)) {
    if (!(name in (expected ?? {}))) bad.push(name);
  }
  return bad.length ? { ok: false, reason: 'mismatch', bad } : { ok: true };
}

/**
 * 运行期检查：没烤进哈希（源码运行）直接放行；烤了就必须逐段对得上。
 * @param {{[name:string]: Function}} map 被盯住的函数，必须与构建时那张表同名、同顺序无关。
 */
export function checkIntegrity(map) {
  if (!INTEGRITY_ARMED) return { ok: true, skipped: 'not-armed' };
  // toString 被换过 = 有人在藏代码：这时候算出来的哈希本身就是假的，直接判不过。
  if (Function.prototype.toString !== captureToString) {
    return { ok: false, reason: 'tostring', bad: ['Function.prototype.toString'] };
  }
  // 有人在**本模块加载之前**就换掉了 toString：抓到的这份就不是原生的，同样判不过。
  if (!String(captureToString.call(captureToString)).includes('[native code]')) {
    return { ok: false, reason: 'tostring', bad: ['Function.prototype.toString'] };
  }
  const result = compareIntegrity(INTEGRITY_EXPECTED, map);
  if (result.ok) return { ok: true, checked: Object.keys(INTEGRITY_EXPECTED).length };
  return { ...result, message: `关键函数被改过：${result.bad.join('、')}` };
}
