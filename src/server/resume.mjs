/**
 * 会话断点（A2 · 照 DSH 0.3.0 的「续跑」做）：`<状态目录>\sessions\<会话id>.resume.json`。
 *
 * 病在哪：见行的历史在 jsonl 里，但**「这一轮做到第几步、卡在哪」只活在内存**。进程被杀、
 * 机器重启、人切走再回来，模型下一轮只会看到一串消息，得自己重新读出来；人更是只能凭记忆复述。
 *
 * 做法：每一条事件落地时顺手把机械事实抄进旁车文件（`applyEvent` 是纯函数，写盘只有几百字节）：
 *   · 这一轮的原始要求（ask）
 *   · 走到第几步 / 第几次动作、最近几个动作、动过哪些文件
 *   · 最近一次失败的工具与失败码（卡点）
 *   · 状态：working（干着）/ waiting（等人点）/ done（干净收尾）/ stopped（被停）/ error（报错）
 *
 * 三条口径：
 *   ① **只记机械事实，不记推断**：「下一步该干什么」由模型看到断点后自己判，这里不替它编。
 *   ② **断点只是提示，不是新要求**：喂给模型的那段话开头就写明「不是新要求」，免得它把断点当成人的新指令。
 *   ③ **写盘永不抛**：旁车坏了不能让这一轮停下来（与 trace / experience 同一条纪律）。
 *
 * 与既有文件的分工：`<id>.jsonl` 是全文（人翻旧账看它）；`<id>.gate.json` 是两道门的状态；
 * `<id>.plan.md` 是计划本体；这里只放「断点」这一件事，缺了它会话照样读得回来。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { stateDir } from '../license/license.mjs';
import { markTreeStale, markTreeWaiting, normalizeTree, treeHeadline, treeLines } from '../agent/tree.mjs';

export const RESUME_VERSION = 1;

/** 断点文件：与 jsonl / gate.json / plan.md 放在同一个 sessions 目录里。 */
export function resumeFileOf(id) {
  return join(stateDir(), 'sessions', `${id}.resume.json`);
}

/** 空断点（状态机起点）：没写过文件、或文件读坏了，都退到这里。 */
export function emptyResume(id = '') {
  return {
    version: RESUME_VERSION,
    sessionId: id,
    updatedAt: null,
    ask: '',
    state: 'idle',
    waiting: null,
    steps: 0,
    actions: 0,
    lastTool: null,
    recent: [],
    failures: [],
    files: [],
    tree: [],
    stoppedBy: null,
    error: null,
    completedAt: null,
  };
}

/** 读断点：没有 / 读坏了 / 版本不认识 → 空断点（**永不抛**）。 */
export function readResume(id) {
  const file = resumeFileOf(id);
  if (!existsSync(file)) return emptyResume(id);
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || raw.version !== RESUME_VERSION) return emptyResume(id);
    return { ...emptyResume(id), ...raw, sessionId: id };
  } catch {
    return emptyResume(id);
  }
}

/** 写断点：先写 `.tmp` 再改名（半个文件不会被读到）。**永不抛** —— 返回写成功与否。 */
export function writeResume(id, state) {
  const file = resumeFileOf(id);
  const tmp = `${file}.tmp`;
  const body = { ...state, version: RESUME_VERSION, sessionId: id, updatedAt: new Date().toISOString() };
  try {
    mkdirSync(join(stateDir(), 'sessions'), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
    return true;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 删不掉就算了 */
    }
    return false;
  }
}

/** 读-改-写：给人点按钮、改档位这类「只动一两个字段」的场合。 */
export function patchResume(id, patch) {
  const next = { ...readResume(id), ...patch };
  writeResume(id, next);
  return next;
}

export function clearResume(id) {
  try {
    rmSync(resumeFileOf(id), { force: true });
    return true;
  } catch {
    return false;
  }
}

const clip = (text, n) => {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** 「动过的文件」只认写类动作（读文件不算改动，记了只会把清单灌满）。 */
const WRITE_ACTIONS = new Set(['write', 'edit', 'patch', 'append', 'create', 'save']);

/**
 * 一条事件 → 断点增量（**纯函数**，不碰盘、不改入参）。
 *
 * 返回 `{ state, changed }`：`changed:false` 表示这条事件与断点无关，调用方可以跳过写盘。
 * 落盘侧只需 `writeResume(id, applyEvent(readResume(id), event).state)`。
 */
export function applyEvent(state, event) {
  const row = event && typeof event === 'object' ? event : {};
  const type = String(row.type ?? '');
  const base = { ...emptyResume(state?.sessionId ?? ''), ...(state && typeof state === 'object' ? state : {}) };
  const next = { ...base, recent: [...(base.recent ?? [])], failures: [...(base.failures ?? [])], files: [...(base.files ?? [])] };
  const touch = () => {
    next.updatedAt = new Date().toISOString();
  };

  if (type === 'user') {
    // 人发新消息 = 新一件事：上一轮的断点作废，从头记。
    next.ask = clip(row.content, 300);
    next.state = 'working';
    next.waiting = null;
    next.steps = 0;
    next.actions = 0;
    next.lastTool = null;
    next.recent = [];
    next.failures = [];
    next.files = [];
    next.tree = [];
    next.stoppedBy = null;
    next.error = null;
    next.completedAt = null;
    touch();
    return { state: next, changed: true };
  }

  if (type === 'tool_call') {
    next.state = 'working';
    next.actions = Number(next.actions) + 1;
    next.lastTool = { name: String(row.name ?? ''), summary: clip(row.summary, 120), ok: null, code: null };
    next.recent.push({ name: String(row.name ?? ''), summary: clip(row.summary, 120) });
    if (next.recent.length > 6) next.recent = next.recent.slice(-6);
    const args = row.args && typeof row.args === 'object' ? row.args : {};
    if (String(row.name) === 'file' && WRITE_ACTIONS.has(String(args.action ?? 'write')) && args.path) {
      const path = String(args.path);
      if (!next.files.includes(path)) {
        next.files.push(path);
        if (next.files.length > 8) next.files = next.files.slice(-8);
      }
    }
    // 进度树（A3）：模型每更新一次树，就把整张树抄进断点 —— 压缩 / 重启后界面那一行、喂给模型的断点都靠它。
    if (String(row.name) === 'todo' && Array.isArray(args.todos)) {
      const checked = normalizeTree(args.todos);
      if (checked.ok) next.tree = checked.items;
    }
    touch();
    return { state: next, changed: true };
  }

  if (type === 'tool_result') {
    const ok = row.ok !== false;
    const code = row.gate ? String(row.gate) : null;
    if (next.lastTool) next.lastTool = { ...next.lastTool, ok, code };
    if (!ok) {
      next.failures.unshift({ name: String(row.name ?? next.lastTool?.name ?? ''), summary: clip(row.text, 140), code });
      if (next.failures.length > 3) next.failures = next.failures.slice(0, 3);
    }
    touch();
    return { state: next, changed: true };
  }

  if (type === 'step') {
    if (Number.isFinite(Number(row.step))) next.steps = Number(row.step);
    touch();
    return { state: next, changed: true };
  }

  if (type === 'plan') {
    if (row.submitted === true) {
      next.state = 'waiting';
      next.waiting = 'plan';
      next.tree = markTreeWaiting(next.tree, 'plan');
    }
    touch();
    return { state: next, changed: true };
  }

  if (type === 'approval_pending' || type === 'handover_pending') {
    next.state = 'waiting';
    next.waiting = type === 'approval_pending' ? 'approval' : 'handover';
    next.tree = markTreeWaiting(next.tree, next.waiting);
    touch();
    return { state: next, changed: true };
  }

  if (type === 'stopped') {
    next.state = 'stopped';
    next.waiting = null;
    next.tree = markTreeStale(next.tree, '被人按停了，这一步没做完');
    next.stoppedBy = row.by ? String(row.by) : null;
    touch();
    return { state: next, changed: true };
  }

  if (type === 'error') {
    next.state = 'error';
    next.error = clip(row.message, 200);
    touch();
    return { state: next, changed: true };
  }

  if (type === 'summary') {
    const waiting = row.waiting ? String(row.waiting) : null;
    const ok = row.ok === true;
    const stopped = row.stopped === true;
    // 四种收尾分清楚：做完了 / 停下来等人 / 被人按停 / 预算用满但没做完（不是人停的，别写成「被停了」）。
    next.state = ok && !stopped ? 'done' : waiting ? 'waiting' : stopped ? 'stopped' : 'unfinished';
    next.waiting = waiting;
    // 收尾时把「正在做」那条落成卡住：waiting 记清在等谁，其余记「没跑完就停在这」。
    if (waiting) next.tree = markTreeWaiting(next.tree, waiting);
    else if (!ok && !stopped) next.tree = markTreeStale(next.tree);
    next.completedAt = new Date().toISOString();
    if (Number.isFinite(Number(row.elapsedMs))) next.elapsedMs = Number(row.elapsedMs);
    touch();
    return { state: next, changed: true };
  }

  // compact / usage / note / tool_progress / title / archive / model / permission…：与断点无关。
  return { state: base, changed: false };
}

/** 还没干净收尾？（working / waiting / stopped / error / idle 都算「还欠一件事」） */
export function isUnfinished(state) {
  const s = String(state?.state ?? 'idle');
  return s !== 'done';
}

const STATE_WORD = {
  idle: '还没跑过',
  working: '干到一半',
  waiting: '停下来等人',
  stopped: '被停了',
  unfinished: '没做完',
  error: '报错停的',
  done: '干净收尾',
};

export function stateWord(state) {
  return STATE_WORD[String(state?.state ?? 'idle')] ?? '状态不明';
}

/** 一句话（界面卡片头 / CLI 列表用）。 */
export function resumeHeadline(state) {
  const s = state ?? {};
  const bits = [stateWord(s)];
  if (Number(s.steps) > 0) bits.push(`${Number(s.steps)} 步`);
  if (Number(s.actions) > 0) bits.push(`${Number(s.actions)} 次动作`);
  if ((s.tree ?? []).length) bits.push(treeHeadline(s.tree));
  if (s.ask) bits.push(`要求：${clip(s.ask, 60)}`);
  return bits.join(' · ');
}

/**
 * 喂给模型的那段「断点」（**当作提示，不当新要求**）。
 *
 * 只写机械事实：要求、走到哪、最近动作、动过哪些文件、卡在哪。空断点返回空串（调用方便于判空）。
 */
export function resumeNote(state) {
  const s = state ?? {};
  if (!isUnfinished(s) || !s.ask) return '';
  const lines = [];
  lines.push('〔上一轮的断点，见行自动记的机械事实 —— 这不是新要求，也不是人在催你〕');
  lines.push(`上一轮要办的事：${clip(s.ask, 300)}`);
  const where = [];
  if (Number(s.steps) > 0) where.push(`走到第 ${Number(s.steps)} 步`);
  if (Number(s.actions) > 0) where.push(`${Number(s.actions)} 次动作`);
  if (where.length) lines.push(`停在哪：${where.join('，')}（${stateWord(s)}）`);
  // 进度树（A3）：整张树抄给模型 —— 它不用再从消息里数做过几步；卡住的那条连原因一起给。
  const tree = Array.isArray(s.tree) ? s.tree : [];
  if (tree.length) {
    lines.push(`上一轮的进度树（${treeHeadline(tree)}）：`);
    lines.push(treeLines(tree));
  }
  const recent = (s.recent ?? []).slice(-4).map((item) => item.summary || item.name).filter(Boolean);
  if (recent.length) lines.push(`最近做的：${recent.join(' → ')}`);
  const files = (s.files ?? []).slice(-5);
  if (files.length) lines.push(`动过的文件：${files.join('、')}`);
  const fails = (s.failures ?? []).slice(0, 2);
  if (fails.length) {
    lines.push(`卡在：${fails.map((item) => `${item.name}${item.code ? `（${item.code}）` : ''} · ${item.summary}`).join('；')}`);
  }
  if (s.error) lines.push(`报错原文：${clip(s.error, 160)}`);
  if (s.stoppedBy === 'user') lines.push('（上一轮是人按的停止，不是它自己判断做完的。）');
  else if (s.state === 'unfinished') lines.push('（上一轮是用完步数 / 预算收的尾，不是做完了。）');
  lines.push(tree.length
    ? '接着把这件事做完：从树里那条没做完 / 卡住的继续，做完一条回头改状态；已经定过的事不用再问一遍。'
    : '接着把这件事做完；已经定过的事不用再问一遍。');
  return lines.join('\n');
}
