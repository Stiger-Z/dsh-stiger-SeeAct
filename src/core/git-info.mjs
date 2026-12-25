/**
 * git-info.mjs —— 「代码版本」的读与三个动作（2.8.0，2026-12-03）。
 *
 * 定位：见行**不自己管版本**。版本由仓库里的 git 管，这一层只把 git 的四个结果搬到界面 / 回执上：
 *   ① 这是不是一个仓库、哪个分支、脏了哪几个文件（`repoStatus`）；
 *   ② 某个文件改了哪几行（`filePatch`）；
 *   ③ 存一版（`commitAll`）；
 *   ④ 把单个文件退回上一次提交的样子（`restorePath`）。
 *
 * 四条硬规矩（别改坏）：
 *   · **不引工作区概念**：路径从「这次动到哪儿」自动认（界面按会话最近碰过的路径传进来），
 *     没有「先选一个工作目录」这一步 —— 那是 DSH 的概念，见行的用户在操作金蝶与办公软件。
 *   · **一律 `spawnSync('git', [args], { shell:false })`**：路径里有空格、中文、`&` 都不拼进命令行。
 *   · **必须带 `-c core.quotepath=false`**：不带的话中文文件名会被转义成 `"\346\226\207..."`，
 *     界面上就是一串乱码（2026-12-03 踩过）。
 *   · **只读的那几个都要能快速失败**：不是仓库、没装 git、仓库锁着 —— 一律回 `{ok:false, reason}`，
 *     绝不让界面因为「这儿不是仓库」而卡住或报错。
 *
 * 不做的事：不做 worktree、不做分支、不做 PR（那是 forge 那一套，见行没有仓库/分支语义）；
 * 也不替人猜提交信息 —— 消息由调用方给，`defaultCommitMessage()` 只是一个不丢人的兜底。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { backupFile } from './file-backup.mjs';

/** git 输出的是正斜杠（`D:/a/b`），Windows 上要换成反斜杠，否则界面里一条路径两种写法。 */
function normPath(text) {
  const raw = String(text || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  return process.platform === 'win32' ? raw.replace(/\//g, '\\') : raw;
}

/** git 单次调用最多等多久（毫秒）。仓库很大时 `status` 也慢，但再慢就不该卡着界面。 */
const GIT_TIMEOUT_MS = 8000;
/** 一次最多列多少个改动文件（再多界面也看不过来）。 */
const MAX_FILES = 200;
/** diff 最多回多少个字符（超了就截断并说明）。 */
const MAX_PATCH_CHARS = 20000;

/**
 * 跑一条 git。`cwd` 是仓库目录（不是文件）。
 * @returns {{ok:boolean, out:string, err:string, code:number|null}}
 */
function git(cwd, args, { timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', '-C', cwd, ...args], {
    timeout: timeoutMs,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    shell: false,
  });
  if (result.error) return { ok: false, out: '', err: String(result.error.message || result.error), code: null };
  const out = String(result.stdout || '');
  const err = String(result.stderr || '');
  return { ok: result.status === 0, out, err, code: result.status };
}

/** git 在不在（进程里问一次就够，别每次动作都 `git --version`）。 */
let gitReady = null;
export function gitAvailable() {
  if (gitReady !== null) return gitReady;
  const probe = spawnSync('git', ['--version'], { timeout: 4000, encoding: 'utf8', windowsHide: true, shell: false });
  gitReady = !probe.error && probe.status === 0;
  return gitReady;
}

/**
 * 从任意路径往上找仓库根。
 *
 * @param {string} startPath 文件或目录都行
 * @returns {string} 仓库根（绝对路径）；不是仓库 / 没装 git → 空串
 */
export function findRepo(startPath) {
  const start = String(startPath || '').trim();
  if (!start) return '';
  if (!gitAvailable()) return '';
  let dir = start;
  try {
    if (existsSync(start) && statSync(start).isFile()) dir = dirname(start);
  } catch {
    /* 路径不存在就按目录试 */
  }
  const probe = git(dir, ['rev-parse', '--show-toplevel'], { timeoutMs: 4000 });
  if (!probe.ok) return '';
  return normPath(probe.out);
}

/** 从状态码（porcelain 的 XY）给一句中文。 */
function describeCode(code, untracked) {
  if (untracked) return { code: 'new', letter: '新', text: '新文件（还没进版本库）' };
  const xy = String(code || '');
  const x = xy[0] || ' ';
  const y = xy[1] || ' ';
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return { code: 'conflict', letter: '冲', text: '合并冲突' };
  if (xy === 'R ' || xy === 'RM' || x === 'R') return { code: 'renamed', letter: '改', text: '改名' };
  if (x === 'D' || y === 'D') return { code: 'deleted', letter: '删', text: '已删除' };
  if (x === 'A') return { code: 'added', letter: '加', text: '新增（已暂存）' };
  if (x === 'M' && y === 'M') return { code: 'modified', letter: '改', text: '改了又改' };
  if (x === 'M') return { code: 'modified', letter: '改', text: '改了（已暂存）' };
  if (y === 'M') return { code: 'modified', letter: '改', text: '改了' };
  return { code: 'modified', letter: '改', text: `状态 ${xy.trim() || '?'}` };
}

/** 一个文件几行增删：优先用 `git diff HEAD --numstat` 的数，新文件自己数行。 */
function lineCountOf(absPath) {
  try {
    const info = statSync(absPath);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return null;
    const text = readFileSync(absPath, 'utf8');
    if (text.includes('\u0000')) return null; // 二进制：不数
    return text.split(/\r?\n/).length;
  } catch {
    return null;
  }
}

/** 解析 `--numstat`（`12\t3\tpath`），中文路径原样。 */
function parseNumstat(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const added = parts[0] === '-' ? null : Number(parts[0]);
    const deleted = parts[1] === '-' ? null : Number(parts[1]);
    const path = parts.slice(2).join('\t');
    map.set(path, { added, deleted });
  }
  return map;
}

/**
 * 这个目录所在的仓库现在什么样。
 *
 * @param {string} startPath 文件或目录
 * @returns {{ok:true, root:string, name:string, branch:string, head:string, clean:boolean,
 *   files:Array<{path:string, code:string, letter:string, text:string, added:number|null, deleted:number|null, untracked:boolean}>,
 *   truncated:boolean, ahead:number|null, behind:number|null}
 *   |{ok:false, reason:string}}
 */
export function repoStatus(startPath) {
  const start = String(startPath || '').trim();
  if (!start) return { ok: false, reason: 'NO_PATH' };
  if (!gitAvailable()) return { ok: false, reason: 'NO_GIT' };
  const root = findRepo(start);
  if (!root) return { ok: false, reason: 'NOT_REPO' };

  const head = git(root, ['rev-parse', '--short', 'HEAD'], { timeoutMs: 4000 });
  // 空仓库（还没第一个提交）时 `rev-parse --abbrev-ref HEAD` 会报 fatal，`symbolic-ref` 却给得出来 ——
  // 界面上「刚 init 的仓库」不该显示成没有分支。
  const symbolic = git(root, ['symbolic-ref', '--short', 'HEAD'], { timeoutMs: 4000 });
  const branchName = symbolic.ok ? symbolic : git(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 4000 });
  const branch = branchName.ok ? branchName.out.trim() : '';
  const headSha = head.ok ? head.out.trim() : '';

  const status = git(root, ['status', '--porcelain=v1', '-uall', '--no-renames']);
  if (!status.ok) return { ok: false, reason: `GIT_STATUS_FAILED:${status.err.trim().slice(0, 200)}` };

  // 增删行数：`diff HEAD` = 已暂存 + 未暂存，一次算全；新文件不在里面，自己数。
  const numstat = git(root, ['diff', 'HEAD', '--numstat']);
  const nums = numstat.ok ? parseNumstat(numstat.out) : new Map();

  const files = [];
  let truncated = false;
  for (const line of status.out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const rawPath = line.slice(3);
    const untracked = code === '??';
    if (files.length >= MAX_FILES) { truncated = true; break; }
    const absPath = join(root, rawPath);
    const info = describeCode(code, untracked);
    const stat = nums.get(rawPath) || {};
    let added = untracked ? lineCountOf(absPath) : (typeof stat.added === 'number' ? stat.added : null);
    let deleted = untracked ? 0 : (typeof stat.deleted === 'number' ? stat.deleted : null);
    if (untracked && added !== null) deleted = 0;
    files.push({ path: rawPath, code: code.trim(), letter: info.letter, text: info.text, added, deleted, untracked });
  }

  // 和上游差几个提交（没有上游就 null，不报错）
  let ahead = null;
  let behind = null;
  const counts = git(root, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], { timeoutMs: 4000 });
  if (counts.ok) {
    const [behindText, aheadText] = counts.out.trim().split(/\s+/);
    ahead = Number.isFinite(Number(aheadText)) ? Number(aheadText) : null;
    behind = Number.isFinite(Number(behindText)) ? Number(behindText) : null;
  }

  return {
    ok: true,
    root,
    name: basename(root),
    branch: branch || (headSha ? `${headSha}（游离）` : ''),
    head: headSha,
    clean: files.length === 0,
    files,
    truncated,
    ahead,
    behind,
  };
}

/**
 * 单个文件相对上一次提交改了什么（新文件给前若干行正文，因为 git diff 看不见它）。
 *
 * @returns {{ok:true, path:string, patch:string, truncated:boolean}|{ok:false, reason:string}}
 */
export function filePatch(startPath, file, { maxChars = MAX_PATCH_CHARS } = {}) {
  const root = findRepo(startPath);
  if (!root) return { ok: false, reason: 'NOT_REPO' };
  const rel = String(file || '').trim();
  if (!rel) return { ok: false, reason: 'NO_FILE' };
  const diff = git(root, ['diff', 'HEAD', '--', rel]);
  let patch = diff.ok ? diff.out : '';
  if (!patch.trim()) {
    // 新文件 / 未跟踪：diff HEAD 是空的，直接把正文前 200 行当「补丁」给人看
    const absPath = join(root, rel);
    try {
      const info = statSync(absPath);
      if (info.isFile() && info.size <= 2 * 1024 * 1024) {
        const text = readFileSync(absPath, 'utf8');
        if (!text.includes('\u0000')) {
          const lines = text.split(/\r?\n/);
          const head = lines.slice(0, 200).map((line) => `+ ${line}`).join('\n');
          patch = `（新文件，还没提交过；下面是它前 ${Math.min(lines.length, 200)} 行）\n${head}`;
        }
      }
    } catch {
      /* 文件没了就回空 */
    }
  }
  if (!patch.trim()) return { ok: false, reason: 'NO_DIFF' };
  const truncated = patch.length > maxChars;
  return { ok: true, path: rel, patch: truncated ? `${patch.slice(0, maxChars)}\n…（还有 ${patch.length - maxChars} 个字符没显示）` : patch, truncated };
}

/** 默认提交信息（人不给就用这个 —— 看得出是哪次会话、改了哪些文件，够回溯了）。 */
export function defaultCommitMessage(status) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const when = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  const count = status?.files?.length || 0;
  const names = (status?.files || []).slice(0, 6).map((file) => file.path).join('、');
  return `见行：${count} 个文件（${when}）${names ? `\n\n${names}` : ''}`;
}

/**
 * 把当前所有改动存成一版。
 *
 * @param {string} startPath 仓库里的任意路径
 * @param {string} message 提交信息（空 = 用默认那句）
 * @returns {{ok:true, root:string, sha:string, short:string, summary:string, files:number}
 *   |{ok:false, reason:string, hint?:string}}
 */
export function commitAll(startPath, message = '') {
  const status = repoStatus(startPath);
  if (!status.ok) return { ok: false, reason: status.reason };
  if (status.clean) return { ok: false, reason: 'NOTHING_TO_COMMIT', hint: '这个仓库没有未提交的改动，不用存。' };

  const add = git(status.root, ['add', '-A']);
  if (!add.ok) {
    return { ok: false, reason: 'GIT_ADD_FAILED', hint: add.err.trim().slice(0, 400) || 'git add 失败' };
  }
  const text = String(message || '').trim() || defaultCommitMessage(status);
  // `-m` 只认一条参数：正文里的换行由 git 自己保留，不需要再拼 shell。
  const commit = git(status.root, ['commit', '-m', text]);
  if (!commit.ok) {
    const err = (commit.err || commit.out).trim();
    if (/user\.name|user\.email|请告诉我你是谁|Please tell me who you are/i.test(err)) {
      return {
        ok: false,
        reason: 'GIT_IDENTITY_MISSING',
        hint: '这台机器的 git 还没配「你是谁」：在命令行跑一次 git config --global user.name "你的名字" 和 git config --global user.email "邮箱"，再存一版。',
      };
    }
    return { ok: false, reason: 'GIT_COMMIT_FAILED', hint: err.slice(0, 400) };
  }
  const sha = git(status.root, ['rev-parse', '--short', 'HEAD']);
  const short = sha.ok ? sha.out.trim() : '';
  return {
    ok: true,
    root: status.root,
    sha: short,
    short,
    summary: text.split('\n')[0],
    files: status.files.length,
  };
}

/**
 * 把**一个文件**退回上一次提交的样子。
 *
 * 三种情形分别处理（都先留底，见 `file-backup.mjs`）：
 *   · 新文件（没进过版本库）→ 先留底，再挪进回收目录（不留在工作区里假装修回去了）；
 *   · 已删除的 → `git checkout HEAD --` 拿回来；
 *   · 其余（改过 / 暂存过）→ `git checkout HEAD --` 覆盖回去。
 *
 * @returns {{ok:true, path:string, action:'restored'|'removed', backup:string}|{ok:false, reason:string, hint?:string}}
 */
export function restorePath(startPath, file) {
  const root = findRepo(startPath);
  if (!root) return { ok: false, reason: 'NOT_REPO' };
  const rel = String(file || '').trim();
  if (!rel) return { ok: false, reason: 'NO_FILE' };
  const absPath = join(root, rel);

  // 先留个底：哪怕这一步之后 git 里还有历史，工作区这一份也不再有了。
  const kept = backupFile(absPath);

  // 判断这个文件在不在版本库里
  const tracked = git(root, ['ls-files', '--error-unmatch', '--', rel]);
  if (!tracked.ok) {
    // 新文件：从工作区移走（已经留底），并把暂存区那一笔也撤掉
    git(root, ['rm', '--cached', '-f', '--quiet', '--', rel]);
    try {
      if (existsSync(absPath)) rmSync(absPath, { force: true });
    } catch (error) {
      return { ok: false, reason: 'REMOVE_FAILED', hint: String(error?.message ?? error) };
    }
    return { ok: true, path: rel, action: 'removed', backup: kept.ok ? kept.path : '' };
  }

  const checkout = git(root, ['checkout', 'HEAD', '--', rel]);
  if (!checkout.ok) {
    return { ok: false, reason: 'GIT_CHECKOUT_FAILED', hint: (checkout.err || checkout.out).trim().slice(0, 300) };
  }
  return { ok: true, path: rel, action: 'restored', backup: kept.ok ? kept.path : '' };
}

/**
 * 回执尾巴那句：`〔版本：见行 · master · 3 个文件未提交（改动前先看「存一版」）〕`。
 * **不是仓库就回空串** —— 大多数活是写报表，不该被这行噪音干扰。
 */
export function repoNote(startPath) {
  const status = repoStatus(startPath);
  if (!status.ok) return '';
  if (status.clean) return `〔版本：${status.name} · ${status.branch} · 没有未提交的改动〕`;
  return `〔版本：${status.name} · ${status.branch} · ${status.files.length} 个文件未提交（改动前先看「存一版」）〕`;
}

/** 路径是不是绝对路径（界面传进来的路径要判一下，相对路径不往仓库上猜）。 */
export function absoluteOrEmpty(value) {
  const text = String(value || '').trim();
  return isAbsolute(text) ? text : '';
}
