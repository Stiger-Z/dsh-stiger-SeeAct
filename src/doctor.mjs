/**
 * doctor.mjs —— 「见行」的一键体检：把「到底哪里坏了」量一遍再回答。
 *
 * 为什么在 `src\` 而不是 `tools\`（0.20.2）：两个入口要同一份口径 ——
 *   ① `node tools\doctor.mjs`（仓库里 / 插件用户）；
 *   ② `SeeAct.exe doctor`（分发版客户，机器上没有 node、没有仓库）。
 * SEA 单文件只把 `bin\cli.mjs` → `src\core|see|mcp|license` 的 import 闭包打进 exe，**`tools\` 不进包**，
 * 所以逻辑必须落在这里；`tools\doctor.mjs` 退成薄壳。
 *
 * 0.82.2 拆成 `collectDoctor()`（只回一份数据）+ `runDoctor()`（印给人看）：
 * `SeeAct.exe support` 要把同一份体检塞进诊断包，不能再照抄一遍采集逻辑（口径分叉就是两套真相）。
 *
 * 口径：只报**能量到的**东西，量不到说「没量到」，不猜。退出码 0 = 没发现阻塞，1 = 有阻塞。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { ffmpegStatus } from './usage-prompt.mjs';
import { paddleStatus } from './engine/ocr-paddle.mjs';
import { defaultSettings } from './core/settings.mjs';
import { readSkills } from './skills.mjs';
import { describeProbe, probeDesktop } from './probe.mjs';
import { experiencePath, summarizeExperience } from './experience.mjs';
import { liveLock, lockPath } from './mcp/lock.mjs';
import { licenseStatus } from './license/license.mjs';
import { listScenes, scenesDir, summarizeSceneLocks } from './scenes.mjs';
import { localKeyFile } from './kb/kbcrypt.mjs';

/**
 * 是不是**分发版**（装好的一整个文件夹）。
 * 判据：包根有 `seal.json` —— 只有 `tools\build-sealed.mjs` 的产物有它；仓库里没有，独立执行端源码树也没有。
 */
export const isDist = (root) => existsSync(join(root, 'seal.json'));

/** 缺 ffmpeg 时给的那条命令（分发版里脚本随包，路径写绝对路径才点得动）。 */
export const ffmpegInstallHint = (root) => join(root, 'tools', 'install-ffmpeg.ps1');

/**
 * 体检数据（给 `SeeAct.exe doctor --json` 与 `SeeAct.exe support` 共用）。
 * @param {{root:string, version:string, probeTimeoutMs?:number}} options
 * @returns {Promise<object>} 与 `doctor --json` 的返回同形（多一个 `experienceFile`）
 */
export async function collectDoctor({ root, version, probeTimeoutMs = 12000 } = {}) {
  const dist = isDist(root);
  const blocking = [];
  const warnings = [];

  // ① ffmpeg（see 抓屏的唯一硬依赖；shot/ocr 走 printwindow 不需要它，watch/peek 才需要）
  const ffmpeg = ffmpegStatus(undefined);
  let ffmpegVersion = '';
  if (ffmpeg.ok) {
    try {
      const run = spawnSync(ffmpeg.path, ['-version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      ffmpegVersion = (run.stdout ?? '').split('\n')[0].slice(0, 80);
    } catch {
      ffmpegVersion = '';
    }
  }
  if (!ffmpeg.ok) blocking.push('ffmpeg 缺失 → `see watch` / `see peek`（抓变化帧）不可用；`see shot` / `see ocr` / `act` / `browser` 不受影响、照常能用');

  // ② 随包技能（0.69.0 起独立版分发物也带 `skills\`：17 个 Matt Pocock 精选 + 金蝶 2 个 = 19 个；
  // 以前分发版不带、这里写「不适用」，现在分发版跟仓库报同一份清单）
  let skills = [];
  try {
    skills = readSkills();
  } catch {
    skills = [];
  }

  // ③ 经验记录（0.13.1）
  const expPath = experiencePath();
  let exp = null;
  if (existsSync(expPath)) {
    try {
      exp = summarizeExperience({ path: expPath });
    } catch {
      exp = null;
    }
  }

  // ④ MCP 独立端（0.20.0 P4）：锁里有没有活的 server、HTTP 桥答不答、版本对不对得上
  const lockFile = lockPath();
  const { lock, stale } = liveLock(lockFile);
  const binPath = dist ? null : join(root, 'bin', 'mcp.mjs');
  let bridge = null;
  if (lock?.http && Number.isInteger(lock.port) && lock.port > 0) {
    try {
      const response = await fetch(`http://127.0.0.1:${lock.port}/health`, { signal: AbortSignal.timeout(2500) });
      const body = await response.json();
      bridge = { ok: body?.ok === true, version: body?.version, pid: body?.pid, sessions: body?.sessions, error: null };
    } catch (error) {
      bridge = { ok: false, error: String(error?.message ?? error).slice(0, 120) };
    }
  }
  const mcp = {
    bin: binPath && existsSync(binPath) ? binPath : null,
    lockFile,
    lock: lock ? { pid: lock.pid, version: lock.version, toolset: lock.toolset, http: lock.http, port: lock.port } : null,
    staleLockRemoved: stale === true,
    bridge,
  };
  if (!dist && !mcp.bin) blocking.push('bin\\mcp.mjs 缺失 → MCP 独立端 / 插件客户端都起不来（包不完整）');

  // ⑤ .ps1 必须 UTF-8 带 BOM（2026-12-04 又踩一次：edit 工具改 ps1 会丢 BOM，5.1 按 GBK 读 C# 里的中文常量
  // → 屏幕上横幅文字乱码、回执乱码，严重时 ENGINE_DOWN。源码树才查，分发版由打包流程保证）
  if (!dist) {
    const noBom = [];
    for (const dir of ['src/engine/scripts', 'vendor/scripts', 'installer']) {
      const full = join(root, dir);
      if (!existsSync(full)) continue;
      for (const name of readdirSync(full)) {
        if (!name.toLowerCase().endsWith('.ps1')) continue;
        const head = readFileSync(join(full, name)).subarray(0, 3);
        if (!(head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf)) noBom.push(`${dir}/${name}`);
      }
    }
    if (noBom.length) {
      blocking.push(
        `.ps1 缺 UTF-8 BOM（${noBom.length} 个：${noBom.slice(0, 3).join('、')}${noBom.length > 3 ? ' 等' : ''}）→ 5.1 会按 GBK 读中文 → 横幅/回执乱码或 ENGINE_DOWN；修：node tools\\check-ps1-bom.mjs --fix`,
      );
    }
  }
  if (lock && bridge && !bridge.ok) {
    warnings.push(`锁里的 HTTP 桥（pid ${lock.pid} · 127.0.0.1:${lock.port}）不答 /health → 插件会退回本地引擎；关掉那个进程再开新会话`);
  }
  if (lock && lock.version && lock.version !== version) {
    warnings.push(`锁里的 server 版本 ${lock.version} ≠ 本包 ${version}（多版本共装 / 升级后没重启）`);
  }

  // ⑤ 桌面探针：UIA 能不能枚举窗口 + 主屏缩放（只读、永不抛）
  // 12 s 不是随手加的：收件人机器第一次跑要冷启 PowerShell + 加载 UIA + 编译 DPI 探针，本机热态实测 4.5–5.5 s，
  // 6 s 在冷机器上会误报「没量到」——体检自己误报比不体检更坏。
  const probe = await probeDesktop({ timeoutMs: Number(probeTimeoutMs) || 12000 });

  if (probe && probe.locked === true) {
    blocking.push('桌面已锁屏 → 截图是锁屏、前台激活被拒；GUI 台架与需要抢焦点的 act 动作都会失败（先解锁）');
  } else if (probe && typeof probe.uiaWindows === 'number' && typeof probe.windowHandles === 'number' && probe.windowHandles >= 3 && probe.uiaWindows <= 1) {
    blocking.push('这个桌面会话的 UIA 坏了 → act 会报 WINDOW_NOT_FOUND / 空树；期间用 see（截图 + OCR）');
  }

  // ⑥ 授权（分发版客户最常问的就是「还剩几天」）
  let license = null;
  try {
    const status = licenseStatus();
    license = { state: status.state, daysLeft: status.trial?.daysLeft ?? null, machine: status.machine, message: status.message ?? null };
  } catch (error) {
    license = { state: 'unknown', error: String(error?.message ?? error).slice(0, 120) };
  }

  // ⑦ 认字引擎（0.51.0）：随包 PP-OCR 齐不齐、现在这张桌子会用哪条路。缺件不阻塞 —— 系统 OCR 还在，
  // `see ocr` 照样能用，只是认中文的准确率掉一档（35/47 vs 47/47，见 reports 里的实测）。
  let ocr = null;
  try {
    const status = paddleStatus();
    const mode = defaultSettings().ocrEngine;
    const active = mode === 'system' ? 'system' : status.ok ? 'paddle' : mode === 'paddle' ? 'paddle（缺件，会报错）' : 'system';
    ocr = { engine: mode, active, paddle: status };
    if (!status.ok) {
      warnings.push(`随包认字件不齐（缺 ${status.missing.join('、')}）→ 现在走系统 OCR；装：${status.installHint}`);
    }
    if (mode === 'paddle' && !status.ok) {
      warnings.push('ocrEngine=paddle 但随包件不齐 → `see ocr` 会直接报 ENGINE_DOWN（这是显式设置，不静默降级）');
    }
  } catch (error) {
    ocr = { engine: defaultSettings().ocrEngine, active: 'system', error: String(error?.message ?? error).slice(0, 120) };
  }

  // ⑧ 场景 / 知识包（0.85.9）：装了几个、正文解不解得开、解不开是哪一种。
  // 以前只有一句「本机未解锁」，一次 DPAPI 超时就能把整库报成「在别的机器上装的」——
  // 这里按原因报，并把「重试就好」和「得重装包」分开写。
  let scenes = null;
  try {
    const rows = listScenes();
    const sum = summarizeSceneLocks(rows);
    const reasons = sum ? Object.keys(sum.byReason).map((reason) => `${reason}×${sum.byReason[reason].count}`) : [];
    scenes = {
      dir: scenesDir(),
      total: rows.length,
      sealed: rows.filter((row) => row.sealed === true).length,
      locked: rows.filter((row) => row.locked === true).length,
      keyFile: localKeyFile(),
      keyFileExists: existsSync(localKeyFile()),
      locks: sum ? { reasons, retryable: sum.retryable, hint: sum.hint } : null,
    };
    if (scenes.locked > 0) {
      warnings.push(`${scenes.locked}/${scenes.total} 个场景的正文打不开（${reasons.join('、')}）→ ${sum.hint}`);
    }
  } catch (error) {
    scenes = { error: String(error?.message ?? error).slice(0, 160) };
  }

  return {
    version,
    root,
    dist,
    license,
    ffmpeg: { ok: ffmpeg.ok, path: ffmpeg.path, source: ffmpeg.source, version: ffmpegVersion, install: ffmpeg.ok ? null : ffmpegInstallHint(root) },
    skills: skills.map((s) => s.name),
    experience: exp ? { total: exp.total, fails: exp.fails, topCode: exp.byCode[0]?.name ?? null, topCodeCount: exp.byCode[0]?.n ?? 0 } : null,
    experienceFile: expPath,
    mcp,
    ocr,
    scenes,
    probe: probe ?? null,
    blocking,
    warnings,
  };
}

/**
 * 体检。
 * @param {{root:string, version:string, json?:boolean, probeTimeoutMs?:number, write?:(text:string)=>void}} options
 * @returns {Promise<number>} 退出码（0 无阻塞 / 1 有阻塞）
 */
export async function runDoctor({ root, version, json = false, probeTimeoutMs = 12000, write = (text) => process.stdout.write(text) } = {}) {
  const payload = await collectDoctor({ root, version, probeTimeoutMs });
  const { blocking, warnings } = payload;

  if (json) {
    write(`${JSON.stringify(payload, null, 2)}\n`);
    return blocking.length === 0 ? 0 : 1;
  }

  const ffmpeg = payload.ffmpeg;
  const skills = payload.skills;
  const exp = payload.experience;
  const expPath = payload.experienceFile;
  const mcp = payload.mcp;
  const probeText = describeProbe(payload.probe);
  const license = payload.license;
  const ocr = payload.ocr;

  const line = (text = '') => write(`${text}\n`);
  line(`见行（SeeAct）体检 · ${version}${payload.dist ? '（分发版）' : ''}`);
  line(`${payload.dist ? '安装目录' : '插件目录'}：${payload.root}`);
  line('');
  line(`① ffmpeg：${ffmpeg.ok ? `就绪（${ffmpeg.source === 'bundled' ? '随包' : ffmpeg.source}）` : '缺失'}`);
  if (ffmpeg.ok) {
    line(`   路径：${ffmpeg.path}`);
    if (ffmpeg.version) line(`   版本：${ffmpeg.version}`);
  } else {
    line(`   装法：powershell -NoProfile -File "${ffmpeg.install}"`);
    line('         （离线：加 -From <ffmpeg.exe>；只体检：-Check；装到 %USERPROFILE%\\.dsh\\tools\\ffmpeg）');
    line('   `see watch` / `peek` 不可用；`see shot` / `ocr` / `act` / `browser` 照常。装完不用重装，直接再跑一次。');
  }
  line('');
  line(`② 随包技能：${skills.length
    ? `${skills.length} 个（${skills.join('、')}）`
    : (payload.dist ? '一个都没读到 —— 分发版应当带 31 个，包不完整' : '一个都没有 —— 检查包是否完整')}`);
  line('');
  line(
    `③ 经验记录：${exp ? `${exp.total} 条 · 失败 ${exp.fails}${exp.topCode ? ` · 首码 ${exp.topCode}×${exp.topCodeCount}` : ''}` : '还没有（跑过 see/act/browser 才会出现）'}`,
  );
  line(`   文件：${expPath}`);
  line('');
  const lock = mcp.lock;
  const mcpState = !lock
    ? '没有实例（第一次动工具时会自己起一个 --http 实例）'
    : lock.http
      ? `HTTP 桥 · pid ${lock.pid} · 127.0.0.1:${lock.port} · ${lock.toolset || 'core'} 档${mcp.bridge?.ok ? ` · health ✓（${mcp.bridge.sessions ?? '?'} 会话 · v${mcp.bridge.version ?? '?'}）` : ` · health ✗（${mcp.bridge?.error ?? '未答'}）`}`
      : `stdio 实例 · pid ${lock.pid} · ${lock.toolset || 'core'} 档`;
  line(`④ MCP 独立端：${mcpState}`);
  if (mcp.staleLockRemoved) line('   · 清掉了一个死进程留下的锁（上一次是硬杀 / 崩溃退出的）');
  line(`   ${payload.dist ? '入口：见行内置（不用另跑 node）' : `bin：${mcp.bin ? `✓ ${mcp.bin}` : '✗ 缺失'}`}`);
  line(`   锁：${mcp.lockFile}${lock ? '' : '（不存在）'}`);
  line('');
  line(`⑤ 桌面探针：${probeText.line}`);
  for (const note of probeText.notes) line(`   · ${note}`);
  line('');
  const licenseLine = !license
    ? '未知'
    : license.state === 'licensed'
      ? `已注册${license.message ? ` · ${license.message}` : ''}`
      : license.state === 'trial'
        ? `试用中 · 剩余 ${license.daysLeft ?? '?'} 天`
        : license.state === 'expired'
          ? '已到期（需要注册码）'
          : `状态 ${license.state}${license.error ? ` · ${license.error}` : ''}`;
  line(`⑥ 授权：${licenseLine}`);
  if (license?.machine) line(`   机器码：${license.machine}`);
  if (payload.dist) line(`   入口：${join(payload.root, 'SeeAct.exe')}（自带 Node，不用另装）`);
  line('');
  const ocrLabel = ocr?.active === 'paddle' ? 'PP-OCRv6（随包）' : '系统 OCR（Windows.Media.Ocr）';
  line(`⑦ 认字引擎：${ocrLabel} · 设置 ocrEngine=${ocr?.engine ?? 'auto'}`);
  if (ocr?.paddle?.ok) {
    line(`   随包件：${ocr.paddle.dir}（模型 ${(ocr.paddle.modelBytes / 1048576).toFixed(1)} MiB）`);
  } else if (ocr?.paddle) {
    line(`   随包件不齐：缺 ${ocr.paddle.missing.join('、')}`);
    line(`   装法：${ocr.paddle.installHint}`);
    line('   （缺件只掉准确率，不阻塞：`see ocr` 仍走系统 OCR；中文实测 35/47 vs 47/47）');
  } else if (ocr?.error) {
    line(`   读不出来：${ocr.error}`);
  }
  line('');
  const scenesInfo = payload.scenes;
  const scenesLine = !scenesInfo
    ? '没量到'
    : scenesInfo.error
      ? `读不出来：${scenesInfo.error}`
      : scenesInfo.total === 0
        ? '一个场景都没装（导入知识包，或 `skill save` 存一个）'
        : `${scenesInfo.total} 个（正文封着的 ${scenesInfo.sealed} 个 · 打不开 ${scenesInfo.locked} 个）`;
  line(`⑧ 场景 / 知识包：${scenesLine}`);
  if (scenesInfo && !scenesInfo.error) {
    line(`   目录：${scenesInfo.dir}`);
    line(`   本机密钥：${scenesInfo.keyFileExists ? `✓ ${scenesInfo.keyFile}` : `✗ 还没有（${scenesInfo.keyFile}）—— 装第一个知识包时会生成`}`);
    if (scenesInfo.locks) {
      line(`   打不开的原因：${scenesInfo.locks.reasons.join('、')}`);
      line(`   该怎么办：${scenesInfo.locks.hint}`);
      if (scenesInfo.locks.retryable) line('       这次是「本机密钥没读出来」—— 设置页点「重试解锁」，或重跑一次体检就会再解一遍');
    }
  }
  line('');
  if (blocking.length === 0) {
    line('结论：没发现阻塞。');
  } else {
    line('结论：有阻塞 ——');
    for (const item of blocking) line(`   ✗ ${item}`);
  }
  for (const item of warnings) line(`   ! ${item}`);
  return blocking.length === 0 ? 0 : 1;
}
