// experience.mjs — 「经验回流」的第一段：把每次工具调用的结果落一条结构化记录（0.13.1 加）。
//
// 为什么只做「记录」不做「自动改写技能」：技能正文是**口径**（坐标系、模态框、最大化才成立），
// 让模型自动回写等于让偶发当规律 —— 一条一次性的 OCR 抖动会被写成「这条通道不可用」。
// 所以分两段：① 插件自动记录（本文件，零提示词成本）② 人/agent 定期归纳成技能补丁（要人确认）。
// 记录字段刻意只放「可复核的事实」：工具、动作、成功与否、失败码、耗时、窗口标题；不放截图、不放 OCR 全文。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** 记录文件：默认 `%USERPROFILE%\.dsh\seeact\experience.jsonl`；`DSH_SEEACT_HOME` 可改根目录（台架/自检用）。 */
export function experiencePath(env = process.env, home = homedir()) {
  const base = env.DSH_SEEACT_HOME || join(home, '.dsh', 'seeact');
  return join(base, 'experience.jsonl');
}

/** 单个文件上限：超过就把旧的转成 `.1`（只留一份历史），避免无限增长。 */
const MAX_BYTES = 2 * 1024 * 1024;

/** 参数摘要里能出现的键：**目标是谁**、**怎么做的**、**做多大范围**。 */
const SAFE_ARG_KEYS = [
  'id', 'windowId', 'pid', 'windowTitle', 'name', 'ocr', 'query', 'label',
  'x', 'y', 'button', 'dispatch', 'scope', 'controlType', 'direction', 'times',
  'ms', 'timeoutMs', 'count', 'maxResults', 'modifiers',
];

/** 只记长度、不记内容的键：一切「人写的字」和「按键 / hotkey」都不进经验库。 */
const TEXT_ARG_KEYS = ['text', 'value', 'content', 'command', 'cmd', 'code', 'script', 'keys', 'secret'];

/** 单个字符串字段上限（标签 / 标题这类，太长也没人看）。 */
const ARG_LABEL_MAX = 80;

/**
 * 把模型给的参数折成**能落盘**的一行摘要（0.86.0 · D5）。
 *
 * 以前一条都不记：`experience.jsonl` 只有 `tool/action/ok/code/ms`，回答不了
 * 「它当时到底在点什么、给了什么参数」—— 复盘只能靠模型自己的说法（而模型会忘、会记错）。
 * 也不能整个 args 照抄：里面可能有密码框里打的字（`text`）、shell 命令里的凭据（`command`）、
 * 热键序列（`keys`）；经验库是**长期留档、还会被打进诊断包**的东西，明文进去就收不回来。
 * 口径：白名单键 + 文本类只留长度 + `path` 只留文件名（目录名常常就是客户名）。
 *
 * @param {object} args 模型给的参数
 * @returns {Record<string, unknown>|undefined} 没有可记的就 undefined（行里就不出现 args 字段）
 */
export function summarizeArgs(args = {}) {
  if (!args || typeof args !== 'object') return undefined;
  const out = {};
  for (const key of SAFE_ARG_KEYS) {
    const value = args[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'string') out[key] = value.length > ARG_LABEL_MAX ? `${value.slice(0, ARG_LABEL_MAX)}…` : value;
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      out[key] = value.map((item) => (item.length > 24 ? `${item.slice(0, 24)}…` : item)).slice(0, 8);
    }
  }
  // 人写的字 / 热键 / 凭据：**只留长度**（「打了 18 个字」「按了 3 个键」够复盘用了）。
  for (const key of TEXT_ARG_KEYS) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (!text) continue;
    out[`${key}Len`] = text.length;
  }
  if (typeof args.path === 'string' && args.path.trim()) {
    // 只留文件名：目录名常常就是客户名 / 项目名。
    const base = args.path.trim().split(/[\\/]/).filter(Boolean).pop() ?? '';
    out.pathName = base.length > ARG_LABEL_MAX ? `${base.slice(0, ARG_LABEL_MAX)}…` : base;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * 追加一条记录。**永不抛错**（记录失败不能影响工具本身），返回是否写成。
 * @param {Record<string, unknown>} entry
 * @param {{path?: string}} [options]
 */
export function recordExperience(entry, { path = experiencePath() } = {}) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path) && statSync(path).size > MAX_BYTES) {
      try { renameSync(path, `${path}.1`); } catch { /* 转不了就直接往后写 */ }
    }
    appendFileSync(path, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 汇总最近记录（给 `tools\learn.mjs` 和自检用）：按失败码 / 工具 / 动作聚类，附最近失败样本。
 * @param {{path?: string, limit?: number, tail?: number}} [options]
 */
export function summarizeExperience({ path = experiencePath(), limit = 5000, tail = 10 } = {}) {
  const empty = { total: 0, fails: 0, byCode: [], byTool: [], recentFails: [] };
  if (!existsSync(path)) return empty;
  let lines = [];
  try {
    lines = readFileSync(path, 'utf8').split('\n').filter(Boolean).slice(-limit);
  } catch {
    return empty;
  }
  const rows = lines.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  const count = (key) => {
    const map = new Map();
    for (const row of rows) {
      const value = key(row);
      if (!value) continue;
      map.set(value, (map.get(value) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n }));
  };
  const fails = rows.filter((row) => row.ok === false);
  return {
    total: rows.length,
    fails: fails.length,
    byCode: count((row) => (row.ok === false ? row.code || 'UNKNOWN' : null)),
    byTool: count((row) => row.tool),
    recentFails: fails.slice(-tail).reverse(),
  };
}
