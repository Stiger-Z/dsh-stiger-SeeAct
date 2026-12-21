/**
 * build-host.mjs —— 票 12：Windows 服务宿主编译与离线安装包构建。
 *
 * 全部离线：
 *   1. 用 Windows 自带的 .NET Framework 4.x csc 编译 service/host/KbServiceHost.cs；
 *   2. 暂存出一套自包含安装材料（宿主 exe + Node 运行时 + 服务本体 app/）；
 *   3. 用 Inno Setup 6 的 ISCC 打离线安装包（安装时不联网、不启动服务、不初始化数据目录）。
 *
 * 构建产物（stage 与 setup exe）放调用方给的 outDir，默认在仓库的 dist/ 下（.gitignore 已忽略）。
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const SERVICE_DIR = import.meta.dirname;
const ROOT = join(SERVICE_DIR, '..');
const HOST_SRC = join(SERVICE_DIR, 'host', 'KbServiceHost.cs');
const ISS_SRC = join(SERVICE_DIR, 'installer', 'KbService.iss');

export function hostVersion() {
  const source = readFileSync(HOST_SRC, 'utf8');
  const match = source.match(/HostVersion\s*=\s*"([^"]+)"/);
  return match ? match[1] : '1.0.0';
}

export function findCsc() {
  const env = String(process.env.SEEACT_CSC ?? '').trim();
  const candidates = [
    env,
    join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 .NET Framework 4.x 的 csc.exe：需要 Windows 自带的 Framework64\\v4.0.30319\\csc.exe（或设置 SEEACT_CSC）');
}

/**
 * 编译服务宿主 exe。
 * @param {{ outDir?: string, source?: string, csc?: string }} [options]
 * @returns {{ exe: string, csc: string, version: string }}
 */
export function buildHost({ outDir = join(ROOT, 'dist', 'kb-service'), source = HOST_SRC, csc = findCsc() } = {}) {
  if (!existsSync(source)) throw new Error(`找不到服务宿主源码：${source}`);
  if (!existsSync(csc)) throw new Error(`找不到 C# 编译器：${csc}`);
  const hostDir = join(outDir, 'host');
  mkdirSync(hostDir, { recursive: true });
  const exe = join(hostDir, 'KbServiceHost.exe');
  const framework = dirname(csc); // ...\Framework64\v4.0.30319\csc.exe -> ...\v4.0.30319 (System*.dll live here)
  const refs = ['System.dll', 'System.Core.dll', 'System.ServiceProcess.dll', 'System.Web.Extensions.dll']
    .map((name) => `/reference:${join(framework, name)}`);
  const args = [
    '/nologo',
    '/target:exe',
    '/optimize+',
    '/platform:anycpu',
    '/codepage:65001',
    `/out:${exe}`,
    ...refs,
    source,
  ];
  const result = spawnSync(csc, args, {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`服务宿主编译失败（csc exit ${result.status}）：\n${detail}`);
  }
  if (!existsSync(exe) || statSync(exe).size === 0) throw new Error(`服务宿主编译后没有产物：${exe}`);
  return { exe, csc, version: hostVersion() };
}

/**
 * 找本机 Inno Setup 6 的 ISCC.exe；找不到返回 null（stage-only 仍可用）。
 * @returns {string | null}
 */
export function findInnoCompiler() {
  const env = String(process.env.SEEACT_ISCC ?? '').trim();
  const candidates = [
    env,
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
    'C:\\ProgramData\\chocolatey\\bin\\ISCC.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const where = spawnSync('where', ['ISCC.exe'], { encoding: 'utf8', windowsHide: true });
  if (where.status === 0) {
    for (const line of String(where.stdout ?? '').split(/\r?\n/)) {
      const candidate = line.trim();
      if (candidate && existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function copyFile(src, dst) {
  if (!existsSync(src)) throw new Error(`暂存缺少源文件：${src}`);
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
}

// 不用 fs.cpSync：本机 Node 22.23.2 复制仓库 src\ 时进程会以 0xC0000409 崩溃；
// 逐文件 copyFileSync 稳定。
function copyTree(src, dst) {
  if (!existsSync(src)) throw new Error(`暂存缺少源目录：${src}`);
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) copyFileSync(from, to);
  }
}

/**
 * 暂存一套离线安装材料：
 *   <stage>/KbServiceHost.exe
 *   <stage>/runtime/node.exe
 *   <stage>/app/bin/kb-mcp.mjs + app/src/**
 * 不包含任何数据目录、管理员、口令、配置或会话；安装时只写机器配置并注册服务。
 * @returns {{ stageDir: string, hostExe: string, nodePath: string, appDir: string, version: string }}
 */
export function stageInstallFiles({
  stageDir = join(ROOT, 'dist', 'kb-service', 'stage'),
  outDir = join(ROOT, 'dist', 'kb-service'),
  nodePath = process.execPath,
  appSource = ROOT,
  csc = findCsc(),
} = {}) {
  const host = buildHost({ outDir, csc });
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  const stagedHost = join(stageDir, 'KbServiceHost.exe');
  copyFile(host.exe, stagedHost);

  if (!existsSync(nodePath)) throw new Error(`找不到 Node 运行时：${nodePath}`);
  const stagedNode = join(stageDir, 'runtime', 'node.exe');
  copyFile(nodePath, stagedNode);

  const appDir = join(stageDir, 'app');
  copyFile(join(appSource, 'bin', 'kb-mcp.mjs'), join(appDir, 'bin', 'kb-mcp.mjs'));
  const srcDir = join(appSource, 'src');
  if (!existsSync(srcDir)) throw new Error(`找不到服务本体源码目录：${srcDir}`);
  copyTree(srcDir, join(appDir, 'src'));

  return { stageDir, hostExe: stagedHost, nodePath: stagedNode, appDir, version: host.version };
}

/**
 * 构建离线安装包（stage-only 时只暂存，不调用 ISCC）。
 * @param {{ outDir?: string, stageDir?: string, nodePath?: string, appSource?: string, stageOnly?: boolean }} [options]
 * @returns {{ ok: true, stageOnly: boolean, stageDir: string, hostExe: string, nodePath: string, appDir: string, version: string, installer: string | null, iscc: string | null }}
 */
export function buildInstaller({
  outDir = join(ROOT, 'dist', 'kb-service-installer'),
  stageDir,
  nodePath = process.execPath,
  appSource = ROOT,
  stageOnly = false,
} = {}) {
  if (!existsSync(ISS_SRC)) throw new Error(`找不到 Inno 安装脚本：${ISS_SRC}`);
  const effectiveStageDir = stageDir ?? join(outDir, 'stage');
  const staged = stageInstallFiles({ stageDir: effectiveStageDir, outDir, nodePath, appSource });
  if (stageOnly) {
    return { ok: true, stageOnly: true, ...staged, installer: null, iscc: null };
  }
  const iscc = findInnoCompiler();
  if (!iscc) {
    throw new Error('找不到 Inno Setup 6 的 ISCC.exe（可设置 SEEACT_ISCC）；stage-only 构建仍可用 buildInstaller({ stageOnly: true })');
  }
  mkdirSync(outDir, { recursive: true });
  const args = [
    '/Qp',
    `/DSourceDir=${staged.stageDir}`,
    `/DOutputDir=${outDir}`,
    `/DAppVersion=${staged.version}`,
    ISS_SRC,
  ];
  const result = spawnSync(iscc, args, {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`Inno Setup 构建失败（ISCC exit ${result.status}）：\n${detail}`);
  }
  const installer = join(outDir, `SeeAct-KnowledgeService-Setup-${staged.version}.exe`);
  if (!existsSync(installer) || statSync(installer).size === 0) {
    throw new Error(`Inno Setup 构建后没有找到安装包：${installer}`);
  }
  return { ok: true, stageOnly: false, ...staged, installer, iscc };
}
