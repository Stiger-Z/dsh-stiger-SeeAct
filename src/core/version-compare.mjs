/**
 * version-compare —— semver 比较（`1.2.3[-rc.1]`）。
 *
 * 从 `src\version-check.js` 下沉到 core（2026-11-20）：独立版执行核里
 * `src\core\version-drift.mjs` 要判「客户端与引擎是不是同一版」，而 `version-check.js`
 * 是**插件侧**文件（DSH 版本卡的路由与 git 拉取），不进独立版仓 —— 下沉到 core 之后
 * 两边都从这一份取，别再各写一套。
 *
 * 口径不变：主版本按数字比；同主版本的预发布小于正式版；预发布之间数字段按数值、
 * 字母段按字典序，数字段小于字母段。
 */

/** 只认真的版本标签：`v1.2.3` / `1.2.3` / 可带预发布（`-rc.1`）与构建元数据（`+sha`）。 */
export const TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** 解析一行 tag 里的版本；不是版本标签返回 null。 */
export function parseTag(tag) {
  const match = TAG_RE.exec(String(tag).trim());
  if (match === null) return null;
  const core = `${match[1]}.${match[2]}.${match[3]}`;
  return {
    tag: String(tag).trim(),
    // 展示用版本带上预发布后缀（否则远端 v2.0.0-rc.1 会被显示成 v2.0.0，误导用户）
    version: match[4] === undefined ? core : `${core}-${match[4]}`,
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] === undefined ? [] : match[4].split('.'),
  };
}

/**
 * 半 semver 比较：返回负数/0/正数。
 *
 * 主版本按数字比；有预发布标识的一律小于同主版本的正式版；预发布之间按 semver 的
 * 标识规则比（数字段按数值、其余按字典序，数字段小于字母段）。
 */
export function compareParsed(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const limit = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < limit; i += 1) {
    const left = a.pre[i];
    const right = b.pre[i];
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) {
      if (Number(left) !== Number(right)) return Number(left) > Number(right) ? 1 : -1;
      continue;
    }
    if (leftNum !== rightNum) return leftNum ? -1 : 1;
    if (left !== right) return left > right ? 1 : -1;
  }
  if (a.pre.length === b.pre.length) return 0;
  return a.pre.length > b.pre.length ? 1 : -1;
}

/** `1.2.3[-rc.1]` 字符串比较（任一侧解析不了按 0 处理，调用方自行兜底）。 */
export function compareVersions(left, right) {
  const a = parseTag(left);
  const b = parseTag(right);
  if (a === null || b === null) return 0;
  return compareParsed(a, b);
}
