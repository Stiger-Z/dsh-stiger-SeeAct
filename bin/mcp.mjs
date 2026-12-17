#!/usr/bin/env node
/**
 * bin\mcp.mjs —— 见行（SeeAct）MCP 独立端入口。
 *
 * 它不是「双击出来的应用」，是客户端拉起的子进程（设计 §3.1）：客户端把 stdin/stdout 接成管道，
 * 我们逐行读 JSON-RPC、只往 stdout 写协议帧；日志一律 stderr。客户端退出 → stdin EOF → 收尾 → exit 0。
 *
 * 用法：
 *   node bin\mcp.mjs                     # 默认 stdio + 工具集 core（裁剪版）
 *   node bin\mcp.mjs --toolset full      # 与 DSH 侧等价的完整参数（≈4 450 token）
 *   node bin\mcp.mjs --no-images         # 不返回 image content，shot 只给临时 PNG 路径
 *   node bin\mcp.mjs --keep-shots        # 保留 %TEMP%\seeact\ 里的 PNG
 *   node bin\mcp.mjs --allow-eval        # 打开 browser eval（默认关）
 *   node bin\mcp.mjs --http --port 0     # 本机 HTTP 桥（第二个客户端读锁 attach，共享同一个引擎）
 *   node bin\mcp.mjs --version / --help
 *
 * 单实例（设计 §3.3）：`%TEMP%\seeact\server.lock` 里有活的 pid 就回 ALREADY_RUNNING 并 exit 3 ——
 * 桌面只有一个输入源，第二个 server 抢 UIA 后端会两败俱伤。多客户端共享 = 0.20.0 的 HTTP 桥：
 * 第一个客户端用 `--http` 起，锁里写 port+token；后面的客户端（插件、别的 MCP 宿主）读锁直接 POST，
 * 不再 spawn 第二个 server。锁的读写单点在 `src\mcp\lock.mjs`。
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { liveLock, lockPath, releaseLock, writeLock } from '../src/mcp/lock.mjs';
import { installRoot } from '../src/core/paths.mjs';
import { machineId, requireLicense } from '../src/license/license.mjs';

// ⚠ 必须在 import server 之前重定向：任何库里的 console.log 都会污染 stdout，
// 一条脏帧就让客户端解析失败（设计 §7 第 10 条）。console.warn/error 本来就写 stderr，不动。
const stderrLine = (text) => process.stderr.write(`[seeact-mcp] ${text}\n`);
console.log = (...args) => stderrLine(args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' '));
console.info = console.log;
console.debug = console.log;
console.trace = console.log;

// ⚠ 这两个模块在 main() 里用 `await import` 现加载：偏晚一点也无所谓，但不能写在顶层 ——
// 0.21.0 起要能打成 CJS 单文件（SEA exe，防源码落盘），顶层 await 在 CJS 里直接编不过。
// 语义不变：仍然在 console 重定向之后才加载，库里的 console.log 照样进 stderr。

const HELP = `见行（SeeAct）MCP server

用法：node bin\\mcp.mjs [选项]

  --toolset <core|full>  工具面档位（默认 core：裁剪版 ≈1 900 token；full ≈4 450）
  --no-images            不返回 image content（shot 只给 %TEMP%\\seeact\\ 的 PNG 路径）
  --keep-shots           保留临时 PNG（默认交出去就删）
  --image-width <n>      shot 默认 maxWidth（默认 1280；0 = 引擎默认 1920）
  --max-images <n>       单次最多几张图（默认 1）
  --allow-eval           打开 browser eval（默认关：任意 JS 执行比点/打字危险一档）
  --http                 本机 HTTP 桥（只绑 127.0.0.1 + Bearer token；第二个客户端共享同一引擎）
  --port <n>             --http 的端口（默认 0 = 系统分配）
  --settings <json>      覆盖 core 设置（普通 JSON 对象；也可用环境变量 SEEACT_MCP_SETTINGS）
  --version              只打印版本
  --help                 这张表

客户端配置（各宿主同构，以「命令 + 参数」为准，不写死绝对路径）：
  { "mcpServers": { "seeact": { "command": "node", "args": ["<包目录>\\\\bin\\\\mcp.mjs"] } } }

行为口径：stdout 只有协议帧；日志全在 stderr；退出用 stdin EOF / SIGINT / SIGTERM（exit 0）。
--http 模式下没有 stdio 通道：靠 SIGINT / SIGTERM 收尾，锁里带端口与 token 给后续客户端。
`;

function parseArgs(argv) {
  const options = {
    toolset: 'core',
    images: true,
    keepShots: false,
    allowEval: false,
    imageWidth: 1280,
    maxImages: 1,
    http: false,
    port: 0,
    settingsJson: '',
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--toolset':
        options.toolset = argv[i + 1] === 'full' ? 'full' : 'core';
        i += 1;
        break;
      case '--toolset=full':
        options.toolset = 'full';
        break;
      case '--no-images':
        options.images = false;
        break;
      case '--keep-shots':
        options.keepShots = true;
        break;
      case '--allow-eval':
        options.allowEval = true;
        break;
      case '--image-width':
        options.imageWidth = Math.max(0, Number(argv[i + 1]) || 0);
        i += 1;
        break;
      case '--max-images':
        options.maxImages = Math.max(1, Number(argv[i + 1]) || 1);
        i += 1;
        break;
      case '--http':
        options.http = true;
        break;
      case '--port':
        options.port = Number(argv[i + 1]) || 0;
        i += 1;
        break;
      case '--settings':
        options.settingsJson = String(argv[i + 1] ?? '');
        i += 1;
        break;
      case '--version':
        options.version = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`不认识的参数 ${arg}（--help 看用法）`);
    }
  }
  return options;
}

function readVersionSafely() {
  try {
    return JSON.parse(readFileSync(join(installRoot(), 'package.json'), 'utf8')).version ?? '0.0.0';
  } catch {
    // SEA 单文件里没有 package.json：用构建时注入的版本号（`tools\build-sealed.mjs` 的 --define）
    return typeof __SEEACT_VERSION__ === 'string' ? __SEEACT_VERSION__ : '0.0.0';
  }
}

/** 设置覆盖：环境变量（台架/插件）优先，其次 `--settings` 的 JSON；坏 JSON 只警告不拦启动。 */
function settingsOverrides(options) {
  const overrides = {};
  const fromEnv = String(process.env.SEEACT_MCP_SETTINGS ?? '').trim();
  for (const [label, text] of [
    ['SEEACT_MCP_SETTINGS', fromEnv],
    ['--settings', options.settingsJson],
  ]) {
    if (!text) continue;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') Object.assign(overrides, parsed);
      else stderrLine(`${label} 不是 JSON 对象，已忽略`);
    } catch (error) {
      stderrLine(`${label} 解析失败（已忽略）：${error?.message ?? error}`);
    }
  }
  // 台架用：指定隔离的浏览器 profile（跟用户那份分开，并行跑/清理时不互相锁）。生产不设这个变量。
  const browserProfile = (process.env.SEEACT_MCP_BROWSER_PROFILE || '').trim();
  if (browserProfile) overrides.browserProfile = browserProfile;
  return overrides;
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    stderrLine(error.message);
    process.exit(2);
  }

  if (options.version) {
    process.stdout.write(`${readVersionSafely()}\n`);
    return;
  }
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }

  // ---- 授权执法（0.21.0）：试用到期 / 试用记录被改 ⇒ 起不来 ----
  // 走 stderr + exit 4：MCP 客户端看到的是「server 启动失败」并展示这段中文，比静默不回应好排查。
  try {
    requireLicense({ touch: true });
  } catch (error) {
    stderrLine(error?.message ?? String(error));
    stderrLine(`机器码：${machineId()}`);
    process.exit(error?.exitCode ?? 4);
  }

  const version = readVersionSafely();
  const { lock: held } = liveLock();
  if (held) {
    stderrLine(`ALREADY_RUNNING：已经有一个见行 MCP server 在跑（pid ${held.pid}，起于 ${held.startedAt ?? '?'}）—— 不抢桌面。`);
    if (held.http && held.port) {
      stderrLine(`它在 HTTP 桥上听 127.0.0.1:${held.port}（token 在 ${lockPath()} 里）：客户端读锁直接 attach，别再 spawn 第二个。`);
    } else {
      stderrLine('那个实例只有 stdio 通道：让现有 client 复用，或先关掉它（要共享引擎就用 --http 起）。');
    }
    process.exit(3);
  }

  const [{ createSeeActServer }, { createHttpBridge }] = await Promise.all([
    import('../src/mcp/server.mjs'),
    import('../src/mcp/http.mjs'),
  ]);

  const server = createSeeActServer({
    version,
    toolset: options.toolset,
    images: options.images,
    imageWidth: options.imageWidth,
    maxImages: options.maxImages,
    keepShots: options.keepShots,
    allowEval: options.allowEval,
    settings: settingsOverrides(options),
    log: (line) => stderrLine(line.replace(/^\[seeact-mcp\]\s*/, '')),
  });

  const traceTarget = process.env.SEEACT_MCP_TRACE;
  // 台架用：先把 stderr 灌满，再验「stdout 逐行都是合法 JSON」（设计 §7 第 10 条）。
  const noise = Number(process.env.SEEACT_MCP_NOISE) || 0;
  for (let i = 0; i < noise; i += 1) stderrLine(`噪声 ${i + 1}/${noise}：这条只许出现在 stderr（stdout 只放协议帧）`);

  if (!options.http) {
    writeLock({ pid: process.pid, version, toolset: options.toolset, http: false });
    process.on('exit', () => releaseLock());
    stderrLine(
      `启动 pid ${process.pid} · v${version} · 工具面 ${options.toolset} · 图 ${options.images ? 'on' : 'off'}` +
        ` · 锁 ${lockPath()}` +
        (traceTarget ? ` · 逐帧跟踪 ${traceTarget}` : ''),
    );
    server.rpc.attach({ input: process.stdin, output: process.stdout, exitOnEof: true });
    return;
  }

  // ---- HTTP 桥（P4）--------------------------------------------------------
  const token = randomBytes(24).toString('hex');
  const bridge = createHttpBridge({
    server,
    token,
    port: options.port,
    log: (line) => stderrLine(line.replace(/^\[seeact-http\]\s*/, '')),
    // 跨平台优雅退出：Windows 的 SIGTERM 是 TerminateProcess（处理器收不到），所以客户端用 POST /shutdown。
    onShutdown: () => shutdown('HTTP /shutdown'),
  });
  let info;
  try {
    info = await bridge.listen();
  } catch (error) {
    stderrLine(`HTTP 桥起不来（端口 ${options.port}）：${error?.message ?? error}`);
    process.exit(2);
  }
  // listen 之后再看一眼锁：极端情况下两个进程同时通过了上面的检查（先起后写）。
  const race = liveLock();
  if (race.lock) {
    stderrLine(`ALREADY_RUNNING：pid ${race.lock.pid} 抢先了（起于 ${race.lock.startedAt ?? '?'}）—— 本进程让位。`);
    await bridge.close();
    process.exit(3);
  }
  writeLock({ pid: process.pid, version, toolset: options.toolset, http: true, port: info.port, token });
  process.on('exit', () => releaseLock());

  let closing = false;
  async function shutdown(why) {
    if (closing) return;
    closing = true;
    stderrLine(`收尾（${why}）：关 HTTP 桥 → 停动作 → 关 overlay / UIA 后端 / 浏览器`);
    try {
      await bridge.close();
    } catch (error) {
      stderrLine(`关桥失败：${error?.message ?? error}`);
    }
    // rpc.shutdown 会 releaseAll；它的 5 s 兜底会 process.exit(0)。
    await server.rpc.shutdown(`http ${why}`).catch(() => {});
  }
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  stderrLine(
    `启动 pid ${process.pid} · v${version} · 工具面 ${options.toolset} · 图 ${options.images ? 'on' : 'off'}` +
      ` · 锁 ${lockPath()} · HTTP 桥 127.0.0.1:${info.port}（token ${token.slice(0, 8)}…）` +
      (traceTarget ? ` · 逐帧跟踪 ${traceTarget}` : ''),
  );
}

process.on('uncaughtException', (error) => {
  stderrLine(`未捕获异常：${error?.stack ?? error}`);
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  stderrLine(`未处理的 Promise 拒绝：${error?.stack ?? error}`);
  process.exit(1);
});

main().catch((error) => {
  stderrLine(`启动失败：${error?.stack ?? error}`);
  process.exit(1);
});
