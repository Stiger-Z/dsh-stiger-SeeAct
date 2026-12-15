// dsh-stiger-SeeAct — 宿主半侧的「版本检查」。
//
// 背景：宿主自带的插件页「版本」卡只对**注册表安装**的组合包渲染（宿主判定
// `updatable` 才显示），本包是 `link:` 依赖，永远不会出现那块卡。也不存在能复用的
// 宿主接口 —— `pluginManager.listVersions()` 对非 updatable 的包直接拒绝，
// `pluginManager.inspect()` 对 git 地址只回答形态、不回答版本，两个包也没发布到 npm。
//
// 所以这里自己实现一份：**当前版本**读插件目录的 package.json，**最新版本**取远端 git
// 仓库里最大的 semver tag（本包在华为 CodeHub，tag 与 package.json 版本同步）。
// 例外是 GitHub 开源安装：`github:` 装出来的是 pnpm 硬链拷贝、没有 `.git`，开源仓库也不打
// tag（GitHub 用户按 README 不需要装 Git）⇒ 这类副本直接读默认分支的 package.json（HTTPS），
// 不 spawn git，并回报 `canUpdate:false` + `updateHint`（不能 git pull，请去插件管理更新）。
// 由宿主通过 `webServer` 暴露两条精确路由给浏览器半侧用：
//
//   GET  <BASE>/check   只读：比版本，不动磁盘
//   POST <BASE>/update  执行 `git pull --ff-only`（只快进，脏工作区/分叉一律拒绝）
//
// 安全边界：只服务本机。socket 对端必须是回环地址，`Host` 也必须是回环 authority
// （防「远程访问」把 LAN/公网请求转进来触发一次源码 pull），跨站标记直接拒。

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// 版本比较下沉到 core（2026-11-20）：`core\version-drift.mjs` 也要用它，而本文件是插件侧、
// 不进独立版仓。这里只 re-export，保持 `tools\release.mjs` / `test-version.mjs` 的旧 import 不变。
import { compareParsed, compareVersions, parseTag } from './core/version-compare.mjs';
export { compareParsed, compareVersions, parseTag };

/** 回环地址（IPv4 / IPv6 / IPv4-mapped）。 */
function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/**
 * `Host` 头是不是回环 authority。
 *
 * 只认 `127.0.0.1[:端口]`、`localhost[:端口]`、`[::1][:端口]`。远程访问（LAN/隧道）
 * 转发进来时 Host 是外部 authority，这里会拒掉——update 会写磁盘，不能给外部触发。
 */
export function isLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) return false;
  let url;
  try {
    url = new URL(`http://${hostHeader}`);
  } catch {
    return false;
  }
  const name = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return name === '127.0.0.1' || name === 'localhost' || name === '::1';
}

/** 请求是否来自本机浏览器（回环 socket + 回环 Host + 非跨站）。 */
export function isLocalRequest(request) {
  const socket = request.socket || {};
  if (!isLoopbackAddress(socket.remoteAddress)) return false;
  if (!isLoopbackHost(request.headers ? request.headers.host : undefined)) return false;
  if (request.headers && request.headers['sec-fetch-site'] === 'cross-site') return false;
  return true;
}

/** git 子进程默认超时（毫秒）：ls-remote 正常 1~3 秒，20 秒足够，且不会把宿主卡死。 */
const GIT_TIMEOUT_MS = 20_000;

/**
 * 本包「版本」路由前缀（`<base>/check`、`<base>/update`）。
 *
 * **唯一权威定义**：`src/index.js` 挂路由用它，浏览器半侧 `src/client.js` 的 `VERSION_API`
 * 必须与它逐字一致（`tools/selftest-version.mjs` 会断言这一点）。
 */
export const VERSION_ROUTE_BASE = '/dsh-stiger-SeeAct/version';

/** 干净环境下的 git 参数：结构化输出、不要颜色、不要分页。 */
const GIT_BASE_ARGS = ['-c', 'color.ui=false', '-c', 'core.pager=cat'];

/**
 * 从 `git ls-remote --tags --refs` 的输出里挑出最大的 semver tag。
 * @param {string} stdout - 每行 `<sha>\trefs/tags/v1.2.3`。
 * @returns {{tag: string, version: string, count: number, newer: string[]} | null}
 */
export function pickLatestTag(stdout) {
  const all = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const index = line.indexOf('refs/tags/');
    if (index < 0) continue;
    const parsed = parseTag(line.slice(index + 'refs/tags/'.length));
    if (parsed !== null) all.push(parsed);
  }
  if (all.length === 0) return null;
  all.sort(compareParsed);
  const latest = all[all.length - 1];
  return { tag: latest.tag, version: latest.version, count: all.length, all: all.map((item) => item.version) };
}

/** 干净环境跑 git：剥掉本插件自己注入的 `GIT_CONFIG_*`，禁止交互式凭据提示。 */
function gitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_CONFIG_')) continue;
    if (key === 'GIT_DIR' || key === 'GIT_WORK_TREE' || key === 'GIT_INDEX_FILE') continue;
    env[key] = value;
  }
  // 没有终端可交互：凭据缺失时让 git 立刻失败，而不是挂住宿主等用户点弹窗。
  env.GIT_TERMINAL_PROMPT = '0';
  // Git Credential Manager：禁止弹交互窗（旧变量名与新变量名都写，Windows 上实测有效的是前者）。
  env.GCM_INTERACTIVE = 'never';
  env.GCM_ALLOW_INTERACTIVITY = 'false';
  return env;
}

/**
 * Windows 上常见的 Git 安装位置（按优先级）。
 *
 * 只做兜底：宿主进程的 PATH 没带上 Git（Git 后装，或宿主从旧环境启动）时，
 * `execFile('git')` 会直接 ENOENT。先把 PATH 走完，再在这些位置里找存在的 git.exe。
 */
export function gitExecutableCandidates(env = process.env) {
  if (process.platform !== 'win32') return [];
  const candidates = [];
  const add = (file) => {
    if (typeof file !== 'string' || file.length === 0) return;
    if (!candidates.some((item) => item.toLowerCase() === file.toLowerCase())) candidates.push(file);
  };
  const roots = [];
  for (const value of [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)'], env.LOCALAPPDATA]) {
    if (typeof value === 'string' && value.length > 0) roots.push(value);
  }
  if (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.length > 0) roots.push(join(env.LOCALAPPDATA, 'Programs'));
  for (const root of roots) {
    add(join(root, 'Git', 'cmd', 'git.exe'));
    add(join(root, 'Git', 'bin', 'git.exe'));
  }
  if (typeof env.ChocolateyInstall === 'string' && env.ChocolateyInstall.length > 0) add(join(env.ChocolateyInstall, 'bin', 'git.exe'));
  if (typeof env.ProgramData === 'string' && env.ProgramData.length > 0) add(join(env.ProgramData, 'chocolatey', 'bin', 'git.exe'));
  if (typeof env.USERPROFILE === 'string' && env.USERPROFILE.length > 0) {
    add(join(env.USERPROFILE, 'scoop', 'apps', 'git', 'current', 'cmd', 'git.exe'));
    add(join(env.USERPROFILE, 'scoop', 'apps', 'git', 'current', 'bin', 'git.exe'));
  }
  return candidates;
}

/** 在常见安装位置找一个存在的 git.exe（找不到返回 null）。 */
export function findGitExecutable(env = process.env) {
  for (const candidate of gitExecutableCandidates(env)) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      /* 不可读的候选路径直接跳过 */
    }
  }
  return null;
}

/** 跑一次 git，永不 throw（把失败折成结果对象，调用方按 problem 分类）。 */
function spawnGit(file, args, options) {
  return new Promise((resolve) => {
    execFile(
      file,
      [...GIT_BASE_ARGS, ...args],
      {
        cwd: options.cwd,
        env: gitEnv(),
        timeout: options.timeoutMs === undefined ? GIT_TIMEOUT_MS : options.timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        resolve({
          error: error === null || error === undefined ? null : error,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
        });
      },
    );
  });
}

/** PATH 找不到 git 时，在 Windows 常见安装位置找一个（找到后缓存）。 */
let resolvedGit = null;

async function runGit(args, options = {}) {
  const firstFile = resolvedGit === null ? 'git' : resolvedGit;
  const first = await spawnGit(firstFile, args, options);
  if (first.error === null || first.error.code !== 'ENOENT') return first;
  // 缓存的绝对路径失效：清掉缓存，先把 PATH 再试一次。
  if (resolvedGit !== null) {
    resolvedGit = null;
    if (firstFile !== 'git') {
      const viaPath = await spawnGit('git', args, options);
      if (viaPath.error === null) return viaPath;
    }
  }
  const fallback = findGitExecutable();
  if (fallback === null || fallback === firstFile) return first;
  const retried = await spawnGit(fallback, args, options);
  if (retried.error === null) resolvedGit = fallback;
  return retried;
}

/** 最后一行非空文本（git 的报错通常把原因放最后一行）。 */
function lastLine(text, limit = 400) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const line = lines.length === 0 ? '' : lines[lines.length - 1];
  return line.length > limit ? line.slice(0, limit) : line;
}

/**
 * 把 git 失败折成 `problem` 代码 + 中文人话。
 *
 * 分类顺序有讲究：`unable to access ... 403` 既是网络关键字也是鉴权问题，先认鉴权；
 * `not a git repository` 必须在 dirty/diverged 之前认，否则会被 "would be overwritten" 抢走。
 */
export function classifyGitFailure(result, action) {
  const error = result.error;
  const stderr = String(result.stderr || '');
  const stdout = String(result.stdout || '');
  const detail = lastLine(stderr) || lastLine(stdout);
  if (error && error.code === 'ENOENT') {
    return { problem: 'no-git', message: '找不到 git：装好 Git 后重启 DSH，或把 Git 的 cmd 目录加进 PATH' };
  }
  if (error && (error.killed === true || error.code === 'ETIMEDOUT')) {
    return { problem: 'timeout', message: '操作超时（仓库没响应或网络太慢）' };
  }
  if (/not a git repository/i.test(stderr)) {
    return { problem: 'not-a-repo', message: '这个插件目录不是 git 仓库，无法检查/更新' };
  }
  if (
    /could not read Username|Authentication failed|terminal prompts disabled|Permission denied \(publickey\)|HTTP 401|HTTP 403|Access denied|repository not found/i.test(
      stderr,
    )
  ) {
    return { problem: 'auth', message: detail || '安装源鉴权失败（凭据过期或没有权限）' };
  }
  if (/Local changes|Please commit your changes|would be overwritten|not possible to fast-forward|refusing to merge|overwritten by merge|Your branch and .* have diverged/i.test(stderr)) {
    return { problem: action === 'update' ? 'dirty' : 'diverged', message: detail || '本地有未提交改动或分支已分叉，不能快进' };
  }
  if (/no tracking information|There is no tracking information|no upstream branch|not currently on a branch/i.test(stderr)) {
    return { problem: 'no-upstream', message: detail || '当前分支没有跟踪上游分支，请手动 git pull' };
  }
  if (/Could not resolve host|unable to access|Failed to connect|Connection (timed out|refused|reset)|TLS|SSL|RPC failed|early EOF|network/i.test(stderr)) {
    return { problem: 'network', message: detail || '无法连接安装源' };
  }
  return { problem: 'unknown', message: detail || (error && error.message) || '未知错误' };
}

/** 读插件目录的 package.json（每次现读：更新后必须反映新版本）。 */
export function readPackage(dir) {
  try {
    const text = readFileSync(join(dir, 'package.json'), 'utf8');
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** `repository.url` 里能直接喂给 git 的地址（去掉 npm 的 `git+` 前缀与 `git@` 变体）。 */
export function repositoryUrl(pkg) {
  if (pkg === null || typeof pkg !== 'object') return null;
  const repository = pkg.repository;
  const raw = typeof repository === 'string' ? repository : repository && typeof repository.url === 'string' ? repository.url : null;
  if (raw === null || raw.length === 0) return null;
  return raw.replace(/^git\+/, '');
}

/**
 * 远端地址：优先仓库自己的 `origin`（更新用的就是它），退到 package.json 的 `repository`。
 * @returns {Promise<string | null>}
 */
async function resolveRemote(git, dir, pkg) {
  const origin = await git(['remote', 'get-url', 'origin'], { cwd: dir });
  if (origin.error === null && origin.stdout.trim().length > 0) return origin.stdout.trim();
  return repositoryUrl(pkg);
}

/** 当前分支名（detached 时返回 null）。 */
async function resolveBranch(git, dir) {
  const result = await git(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: dir });
  if (result.error !== null) return null;
  const name = result.stdout.trim();
  return name.length === 0 ? null : name;
}

/** 测试接缝：默认走真实 git，自检可以塞一个假的（离线跑完整状态机）。 */
const gitRunner = (options) => (typeof options.git === 'function' ? options.git : runGit);

/**
 * GitHub 仓库地址 → { owner, repo }；不是 GitHub 返回 null。
 *
 * 认 https / git+https / git@ / ssh 四种写法（开源安装的 repository 与 origin 可能是任意一种）。
 */
export function githubRepository(remote) {
  if (typeof remote !== 'string' || remote.trim().length === 0) return null;
  const text = remote.trim().replace(/^git\+/, '').replace(/\/+$/, '');
  let match = text.match(/^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)$/i);
  if (match === null) match = text.match(/^(?:git@|ssh:\/\/git@)github\.com[:/]([^/\s]+)\/([^/\s]+)$/i);
  if (match === null) return null;
  const owner = match[1];
  const repo = match[2].replace(/\.git$/i, '');
  if (owner.length === 0 || repo.length === 0) return null;
  return { owner, repo };
}

/**
 * 不开 git 的版本检查：读 GitHub 默认分支的 package.json。
 *
 * 开源安装（`dsh plugin add github:…` / 插件市场一键安装）是 pnpm 硬链拷贝、没有 `.git`，
 * GitHub 仓库也没有打 tag；`git ls-remote --tags` 这条路对它们不成立。GitHub 的 raw 地址
 * 支持 `HEAD` 指默认分支，所以一次 HTTPS GET 就能拿到最新版本，不需要宿主 PATH 里有 git。
 *
 * @param {{remote: string, current: string, checkedAt: number, name?: string, canUpdate: boolean, fetchImpl?: Function}} input
 */
async function checkGithubManifest(input) {
  const { remote, current, checkedAt, name, canUpdate, fetchImpl } = input;
  const repo = githubRepository(remote);
  const fetcher = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const base = { ok: false, repo: remote, current, checkedAt };
  if (repo === null) return { ...base, problem: 'no-repo', message: '安装源不是 GitHub 仓库' };
  if (typeof fetcher !== 'function') return { ...base, problem: 'network', message: '当前环境不能发起 HTTPS 请求' };
  const url = `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/HEAD/package.json`;
  let response;
  try {
    response = await fetcher(url, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-stiger-SeeAct' },
      signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return {
      ...base,
      problem: timedOut ? 'timeout' : 'network',
      message: timedOut ? '读取版本清单超时' : '连不上 GitHub 读取版本清单',
    };
  }
  if (!response || response.ok !== true) {
    const status = response ? response.status : '无响应';
    return {
      ...base,
      problem: response && response.status === 404 ? 'no-manifest' : 'network',
      message: response && response.status === 404 ? '安装源默认分支读不到 package.json（仓库可能不公开）' : `读取版本清单失败（HTTP ${status}）`,
    };
  }
  let manifest = null;
  try {
    manifest = await response.json();
  } catch {
    manifest = null;
  }
  const latest = manifest !== null && typeof manifest === 'object' && typeof manifest.version === 'string' ? manifest.version.trim() : '';
  if (latest.length === 0) return { ...base, problem: 'no-manifest', message: '安装源的 package.json 里没有 version' };
  const order = compareVersions(latest, current);
  return {
    ok: true,
    name,
    current,
    latest,
    upToDate: order <= 0,
    ahead: order < 0,
    branch: null,
    repo: remote,
    source: 'github-manifest',
    canUpdate: canUpdate === true,
    ...(canUpdate === true ? {} : { updateHint: '这份副本不能 git pull；请在插件管理里更新（或重新安装）' }),
    checkedAt,
  };
}

/**
 * 检查更新（只读）。
 *
 * @param {{dir: string, name: string, git?: Function, fetch?: Function}} options - `dir` 是包根目录；`fetch` 是测试接缝。
 * @returns {Promise<object>} 见 `docs\插件页版本区块-实现方案.md` 的响应契约。
 */
export async function checkUpdate(options) {
  const dir = options.dir;
  const git = gitRunner(options);
  const checkedAt = Date.now();
  const pkg = readPackage(dir);
  if (pkg === null) return { ok: false, problem: 'no-package', message: '读不到这个插件的 package.json', checkedAt };
  const current = typeof pkg.version === 'string' ? pkg.version.trim() : '';
  if (current.length === 0) return { ok: false, problem: 'no-package', message: 'package.json 里没有 version', checkedAt };
  // GitHub 安装副本（pnpm 硬链，没有自己的 .git）：remote 就是 package.json 的仓库，直接走 HTTPS，
  // 连「git remote get-url origin」都不 spawn —— 开源用户机器上可以完全没有 git。
  const ownGit = typeof dir === 'string' && dir.length > 0 ? existsSync(join(dir, '.git')) : false;
  const pkgRepo = repositoryUrl(pkg);
  if (!ownGit && githubRepository(pkgRepo) !== null) {
    return checkGithubManifest({ remote: pkgRepo, current, checkedAt, name: options.name, canUpdate: false, fetchImpl: options.fetch });
  }
  const remote = await resolveRemote(git, dir, pkg);
  if (remote === null) return { ok: false, problem: 'no-repo', message: '没有配置远端仓库（package.json 缺 repository）', checkedAt };
  // origin 可能指到 GitHub（比如 clone 源码后从目录安装）：远端没有 tag 或本机没 git 时也走 HTTPS 清单。
  const github = githubRepository(remote) !== null;
  if (github && !ownGit) {
    return checkGithubManifest({ remote, current, checkedAt, name: options.name, canUpdate: false, fetchImpl: options.fetch });
  }
  const listed = await git(['ls-remote', '--tags', '--refs', remote], { cwd: dir });
  if (listed.error !== null) {
    const failure = classifyGitFailure(listed, 'check');
    // GitHub 仓库用 git 走不通（宿主没装 git）：改用 HTTPS 清单，不把「找不到 git」甩给开源用户。
    if (github && failure.problem === 'no-git') {
      return checkGithubManifest({ remote, current, checkedAt, name: options.name, canUpdate: false, fetchImpl: options.fetch });
    }
    return { ok: false, problem: failure.problem, message: failure.message, repo: remote, current, checkedAt };
  }
  const latest = pickLatestTag(listed.stdout);
  if (latest === null) {
    if (github) {
      return checkGithubManifest({ remote, current, checkedAt, name: options.name, canUpdate: ownGit, fetchImpl: options.fetch });
    }
    return { ok: false, problem: 'no-tags', message: '远端仓库还没有版本 tag（打一个 vX.Y.Z 才认）', repo: remote, current, checkedAt };
  }
  const order = compareVersions(latest.version, current);
  const branch = await resolveBranch(git, dir);
  return {
    ok: true,
    name: options.name,
    current,
    latest: latest.version,
    latestTag: latest.tag,
    upToDate: order <= 0,
    ahead: order < 0,
    tagCount: latest.count,
    branch,
    repo: remote,
    source: 'git-tags',
    checkedAt,
  };
}

/**
 * 执行更新：`git pull --ff-only`。
 *
 * 只快进：本地有未提交改动、分支分叉、没有上游，git 会拒绝，我们把原因翻译成中文交回去。
 *
 * @param {{dir: string, name: string, git?: Function}} options
 * @returns {Promise<object>}
 */
export async function runUpdate(options) {
  const dir = options.dir;
  const git = gitRunner(options);
  const before = readPackage(dir);
  const from = before !== null && typeof before.version === 'string' ? before.version : '';
  const pulled = await git(['pull', '--ff-only', '--no-edit'], { cwd: dir, timeoutMs: 120_000 });
  if (pulled.error !== null) {
    const failure = classifyGitFailure(pulled, 'update');
    // 「没有 .git」= 用 git 地址装出来的副本（pnpm 从 store 硬链，不带 .git），pull 永远做不了。
    // 这类机器想让更新按钮可用，只能改成「git clone 源码 → 从目录安装」，所以把出路直接写进原因里。
    const message =
      failure.problem === 'not-a-repo'
        ? '这个副本没有 .git，git pull 做不了；要先 git clone 源码再从目录安装本插件'
        : failure.message;
    return { ok: false, problem: failure.problem, message, from };
  }
  const after = readPackage(dir);
  const to = after !== null && typeof after.version === 'string' ? after.version : from;
  const unchanged = to === from;
  return {
    ok: true,
    name: options.name,
    from,
    to,
    unchanged,
    restartRequired: true,
    message: unchanged ? '已是最新版本，源码没有变化' : `已从 v${from} 更新到 v${to}`,
    checkedAt: Date.now(),
  };
}

/** 统一 JSON 响应（no-store：卡片每次都是新结果）。 */
function writeJson(response, status, payload) {
  let body;
  try {
    body = JSON.stringify(payload);
  } catch {
    body = JSON.stringify({ ok: false, problem: 'unknown', message: '结果序列化失败' });
  }
  const buffer = Buffer.from(body, 'utf8');
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': buffer.length,
    'x-content-type-options': 'nosniff',
  });
  response.end(buffer);
}

/** 路由处理：门禁 → 分派 → 永远回 JSON（不让异常冒到宿主，宿主会回 400 + warning）。 */
function makeHandler(action, options) {
  return (request, response) => {
    const fail = (status, problem, message) => writeJson(response, status, { ok: false, problem, message });
    try {
      if (!isLocalRequest(request)) return fail(403, 'forbidden', '只允许本机访问（远程访问进来的请求不能检查/更新源码）');
      if (action === 'check') {
        if (request.method !== 'GET' && request.method !== 'HEAD') return fail(405, 'method', '检查只接受 GET');
      } else if (request.method !== 'POST') {
        return fail(405, 'method', '更新只接受 POST');
      }
      const task = action === 'check' ? checkUpdate(options) : runUpdate(options);
      task.then(
        (payload) => writeJson(response, 200, payload),
        (error) => writeJson(response, 500, { ok: false, problem: 'unknown', message: error instanceof Error ? error.message : String(error) }),
      );
    } catch (error) {
      writeJson(response, 500, { ok: false, problem: 'unknown', message: error instanceof Error ? error.message : String(error) });
    }
  };
}

/**
 * 把两条路由挂到宿主 webServer 上。
 *
 * ⚠ 启动顺序（2026-11-09 实测，台式机 STIGER_PC）：`webServer` 是宿主里的服务，**插件 apply 时它可能
 * 还没注册**。旧写法 `ctx.get('webServer')` 这时取不到 → 静默 return null → 浏览器侧请求
 * `/dsh-stiger-SeeAct/version/check` 落到宿主默认的非 JSON 404，卡片显示「无法检查更新（HTTP 404）」；
 * 手动 toggle 一次插件能救回来（那时服务已就绪），但重启又复发。
 * 所以优先用 cordis 的 `ctx.inject(['webServer'], …)`：服务就绪才回调（已就绪则当场回调），
 * 两种启动顺序都覆盖；没有 inject 的上下文退回「当场试一次」。
 *
 * @param {object} ctx - cordis 上下文。
 * @param {{base: string, dir: string, name: string, log?: (text: string) => void}} options
 *   `base` 是路由前缀（含前导 `/`），两条路由是 `<base>/check` 与 `<base>/update`。
 * @returns {(() => void) | null} 注销函数（确定没挂上返回 null）。
 */
export function registerVersionRoutes(ctx, options) {
  const log = typeof options.log === 'function' ? options.log : () => {};

  /** 在某个上下文的 webServer 上挂两条路由；拿不到服务 / 注册失败返回 null。 */
  const mount = (target) => {
    let webServer;
    try {
      webServer = target !== null && typeof target === 'object' && typeof target.get === 'function' ? target.get('webServer') : undefined;
    } catch {
      webServer = undefined;
    }
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return null;
    const disposers = [];
    try {
      disposers.push(webServer.register({ kind: 'exact', path: `${options.base}/check`, handler: makeHandler('check', options) }));
      disposers.push(webServer.register({ kind: 'exact', path: `${options.base}/update`, handler: makeHandler('update', options) }));
    } catch (error) {
      // 路径撞车（另一个插件占了同一路径）不该连累插件加载：撤掉已注册的、返回 null。
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* 已经没了 */
        }
      }
      log(`register version routes failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* 已经没了 */
        }
      }
    };
  };

  // 首选：等 webServer 服务就绪再挂（cordis 的 inject；服务已就绪时当场回调，所以行为与旧写法一致）。
  if (typeof ctx.inject === 'function') {
    let disposeRoutes = null;
    let fiber = null;
    try {
      fiber = ctx.inject(['webServer'], (webCtx) => {
        disposeRoutes = mount(webCtx);
        if (disposeRoutes !== null && typeof webCtx.effect === 'function') {
          try {
            webCtx.effect(() => disposeRoutes);
          } catch {
            /* 注销不了就留给进程退出 */
          }
        }
      });
    } catch (error) {
      log(`inject webServer failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // cordis 的 ctx.inject 返回的是 **fiber**（thenable + dispose()），不是函数；两种形状都认，
    // 否则真机上拿不到注销器（自检里若只喂函数式假 ctx，就测不出这个差异 —— 见 V18 的 fiber 形态）。
    const stopInject =
      typeof fiber === 'function'
        ? fiber
        : fiber !== null && typeof fiber === 'object' && typeof fiber.dispose === 'function'
          ? () => fiber.dispose()
          : null;
    if (stopInject !== null || disposeRoutes !== null) {
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        try {
          if (stopInject !== null) stopInject();
        } catch {
          /* 已经停了 */
        }
        try {
          if (disposeRoutes !== null) disposeRoutes();
        } catch {
          /* 已经没了 */
        }
      };
    }
    // inject 不可用（抛错 / 返回不了注销器）：退到下面的当场挂一次。
  }

  const disposeAll = mount(ctx);
  if (disposeAll === null) return null;
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => disposeAll);
    } catch {
      /* effect 不可用时退化为不注销（进程退出自然消失） */
    }
  }
  return disposeAll;
}

/** 自检用内部句柄（loader 只读 apply/inject/name，多余导出无副作用）。 */
export const versionInternals = {
  GIT_TIMEOUT_MS,
  VERSION_ROUTE_BASE,
  isLoopbackAddress,
  isLoopbackHost,
  isLocalRequest,
  parseTag,
  compareParsed,
  compareVersions,
  pickLatestTag,
  classifyGitFailure,
  githubRepository,
  gitExecutableCandidates,
  findGitExecutable,
  readPackage,
  repositoryUrl,
  checkUpdate,
  runUpdate,
  registerVersionRoutes,
  makeHandler,
  writeJson,
};
