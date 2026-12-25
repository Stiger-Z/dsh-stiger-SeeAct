/**
 * memory.mjs —— 独立版的「跨会话记忆」（2026-11-26）。
 *
 * 为什么放在独立版自己这边：DSH 那边靠的是 AGENTS.md 注入 + 模型自己记得 read；独立版没有宿主，
 * 只有 `src\agent\prompt.mjs` 这一份写死的系统提示。**靠模型自觉去读文件不算机制** —— 它下一轮就可能忘。
 * 所以做成引擎级的：每轮 `composeSystemPrompt()` 都调一次 `memorySection()`，把用户档案摘要和最近教训
 * 直接拼进系统提示。模型不需要「记得读」，它一定看得见。
 *
 * 两份文件（都落在状态目录下）：
 *   `memory\user.md`    用户档案：来路 / 习惯 / 口味 / 雷区 —— 只写事实与偏好，**不写规矩**（规矩在系统提示里）
 *   `memory\lessons.md` 经验夹：一行一条「日期｜场景｜坑｜修法」，同类坑第二次出现前先读全文件
 *
 * 三条硬口径（别改松）：
 *   ① **读绝不失败**：文件不存在 / 读坏 / 写不了，一律当没有，绝不让 agent 起不来；
 *   ② **首次只建模板、绝不覆盖**：用户改过的记忆不能被一次启动冲掉；
 *   ③ **base 可注入**：默认状态目录；台架传临时目录，别读写真机记忆。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { stateDir } from './license/license.mjs';

/** 首次运行建这两份。刻意写清「只写事实与偏好 / 一行一条」，免得模型往里灌规矩。 */
export const USER_TEMPLATE = `# 用户档案（user.md）

> 只写事实与偏好，不写规矩。≤2 KB，过时先删再加。
> 这份文件由引擎每轮自动注入系统提示；有新的稳定偏好就写回来。

## 来路

## 工作习惯

## 口味与雷区

## 常用路径
`;

export const LESSONS_TEMPLATE = `# 经验夹（lessons.md）

> 一行一条：日期｜场景｜坑｜修法。同类坑第二次出现时先读这里，别再踩。
> 这份文件最近几条由引擎每轮自动带进系统提示；只写「换会话也成立」的教训，项目细节留在场景里。

`;

/** `<状态目录>\memory\`（分发版 = 安装目录 data\memory；源码 = %LOCALAPPDATA%\\SeeAct\\memory）。 */
export function memoryDir(base = stateDir()) {
  return join(base, 'memory');
}

export function userFile(base = stateDir()) {
  return join(memoryDir(base), 'user.md');
}

export function lessonsFile(base = stateDir()) {
  return join(memoryDir(base), 'lessons.md');
}

/**
 * 首次运行建模板；已有就一个字不动。写不了（只读安装目录）返回 false，调用方当没有记忆。
 */
export function ensureMemoryFiles(base = stateDir()) {
  try {
    mkdirSync(memoryDir(base), { recursive: true });
    if (!existsSync(userFile(base))) writeFileSync(userFile(base), USER_TEMPLATE, 'utf8');
    if (!existsSync(lessonsFile(base))) writeFileSync(lessonsFile(base), LESSONS_TEMPLATE, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function readIf(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * 用户档案摘要：去掉标题行与引用行（`#` / `>`），压成短文本。
 * 只截不断句：超了加省略号，模型知道要去读全文。
 */
export function summarizeUser(text, max = 420) {
  const kept = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('>')) continue;
    kept.push(t);
  }
  const flat = kept.join('\n');
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

/** 经验夹最近 N 条（只认 `- ` 开头的条目，模板说明行不算）。 */
export function recentLessons(text, max = 8) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '));
  return lines.slice(-Math.max(1, Number(max) || 8));
}

/**
 * 拼进系统提示的那一段。返回 `''` = 没有记忆（全新机器第一轮之前 / 模板还没填）—— 调用方一个字都不加。
 *
 * @param {{base?:string, maxUser?:number, maxLessons?:number}} [options]
 */
export function memorySection({ base = stateDir(), maxUser = 420, maxLessons = 8 } = {}) {
  ensureMemoryFiles(base);
  const user = summarizeUser(readIf(userFile(base)), maxUser);
  const lessons = recentLessons(readIf(lessonsFile(base)), maxLessons);
  if (!user && !lessons.length) return '';
  const parts = ['## 我记着的（跨会话记忆，引擎每轮自动带上）'];
  if (user) parts.push('### 用户档案（事实与偏好）', user);
  if (lessons.length) {
    parts.push(
      `### 踩过的坑（最近 ${lessons.length} 条；同类第二次出现前先读全文件）`,
      lessons.join('\n'),
    );
  }
  parts.push(
    '（要更新：新的稳定偏好 → `file edit` 改 user.md；新的坑 → 在 lessons.md 追加一行「日期｜场景｜坑｜修法」。'
      + `路径：${userFile(base)} / ${lessonsFile(base)}）`,
  );
  return parts.join('\n');
}

/**
 * 追加一条教训（代码侧入口，台架/界面用）。**永不抛错**，返回是否写成。
 * 模型侧不走这里 —— 它用 `file edit` 追加即可；这里给的是「不依赖模型也知道怎么记」的兜底。
 */
export function appendLesson({ base = stateDir(), date = '', scene = '', pit = '', fix = '' } = {}) {
  const day = String(date || new Date().toISOString().slice(0, 10)).trim();
  const line = `- ${day}｜${String(scene).trim()}｜${String(pit).trim()}｜${String(fix).trim()}`;
  try {
    ensureMemoryFiles(base);
    const file = lessonsFile(base);
    const prev = readIf(file);
    const tail = prev.endsWith('\n') || !prev ? '' : '\n';
    writeFileSync(file, `${prev}${tail}${line}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}
