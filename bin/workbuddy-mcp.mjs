#!/usr/bin/env node
/**
 * bin\workbuddy-mcp.mjs —— WorkBuddy 连接器（source `seeact-desktop`）的 MCP stdio 入口（票 02）。
 *
 * 与 `bin\mcp.mjs` 的三处不同（都是 WorkBuddy 上架口径，不是给 DSH / 独立版用的）：
 *   1. 工具面 = see / act / browser / routine（core 档）+ 5 个只读金蝶工具（见 `src\mcp\workbuddy.mjs`）；
 *   2. **不启用**见行离线授权（spec 未决项 2：WorkBuddy 的购买权益传不到连接器；独立版 / 企业授权不变）；
 *   3. **不抢** `%TEMP%\seeact\server.lock` 单实例锁 —— 连接器可能被 WorkBuddy 按会话拉起多个实例，
 *      抢锁会让第二个会话直接 exit 3；跨进程的桌面动作仍由引擎的桌面租约串行。
 *
 * 行为口径与 `bin\mcp.mjs` 相同：**stdout 只有协议帧，日志一律 stderr**；stdin EOF → 收尾 → exit 0。
 *
 * 金蝶凭据来自环境变量（WorkBuddy 连接器的 token-schema 注入，名字与独立版一致）：
 *   SEEACT_KD_SERVER_URL / SEEACT_KD_ACCT_ID / SEEACT_KD_USERNAME / SEEACT_KD_SECRET
 *   （可选 SEEACT_KD_APP_ID、SEEACT_KD_LOGIN=password|secret、SEEACT_KD_LCID）
 * 未配置时服务照常启动：see / act / browser / routine 可用，5 个金蝶工具回可读中文提示。
 */
import { createStderrLine, handleInfoFlags, readVersionSafely } from '../src/mcp/bin-meta.mjs';

// ⚠ 与 bin\mcp.mjs 同一条：在 import server 之前重定向 console，别让库里的 console.log 污染 stdout。
const stderrLine = createStderrLine('seeact-workbuddy-mcp');
console.log = (...args) => stderrLine(args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' '));
console.info = console.log;
console.debug = console.log;
console.trace = console.log;

const HELP = `见行（SeeAct）· WorkBuddy 连接器 MCP server（Windows 本机）

用法：node bin\\workbuddy-mcp.mjs [选项]

  --no-images            不返回 image content（shot 只给临时 PNG 路径）
  --image-width <n>      shot 默认 maxWidth（默认 1280；0 = 引擎默认）
  --max-images <n>       单次最多几张图（默认 1）
  --settings <json>      覆盖 core 设置（普通 JSON 对象；也可用环境变量 SEEACT_MCP_SETTINGS）
  --list-tools           只打印工具名（JSON）后退出，方便自检，不起 stdio
  --version              只打印版本
  --help                 这张表

金蝶云星空凭据（由 WorkBuddy 连接器表单注入，环境变量）：
  SEEACT_KD_SERVER_URL   服务地址（http://主机/K3Cloud/）
  SEEACT_KD_ACCT_ID      账套 Id
  SEEACT_KD_USERNAME     用户名
  SEEACT_KD_SECRET       登录口令 / 应用密钥
  SEEACT_KD_APP_ID       应用 Id（应用密钥登录才要）
  SEEACT_KD_LOGIN        password | secret（不填：有应用 Id 走 secret，否则 password）
  SEEACT_KD_LCID         2052 / 1033 / 1028（默认 2052）

工具面：see / act / browser / routine（core 档）+ 只读金蝶 query_bill / query_bill_json / view_bill / query_metadata / whoami。
本入口不启用见行离线授权，也不抢单实例锁（WorkBuddy 路径口径，见 docs\\adr\\0002-workbuddy-listing-shape.md）。
`;

function parseArgs(argv) {
  const options = {
    images: true,
    imageWidth: 1280,
    maxImages: 1,
    settingsJson: '',
    listTools: false,
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--no-images': options.images = false; break;
      case '--image-width': options.imageWidth = Math.max(0, Number(argv[i + 1]) || 0); i += 1; break;
      case '--max-images': options.maxImages = Math.max(1, Number(argv[i + 1]) || 1); i += 1; break;
      case '--settings': options.settingsJson = String(argv[i + 1] ?? ''); i += 1; break;
      case '--list-tools': options.listTools = true; break;
      case '--version': options.version = true; break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (arg.startsWith('-')) throw new Error(`不认识的参数 ${arg}（--help 看用法）`);
    }
  }
  return options;
}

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
  const browserProfile = (process.env.SEEACT_MCP_BROWSER_PROFILE || '').trim();
  if (browserProfile) overrides.browserProfile = browserProfile;
  return overrides;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    stderrLine(error.message);
    process.exit(2);
  }

  if (handleInfoFlags({ help: options.help, version: options.version }, { helpText: HELP, readVersion: readVersionSafely, prefer: 'version' }) !== null) return;

  const version = readVersionSafely();
  const { createWorkBuddyServer, normalizeKingdeeEnv } = await import('../src/mcp/workbuddy.mjs');

  if (options.listTools) {
    const probe = createWorkBuddyServer({ version, settings: {}, log: () => {} });
    process.stdout.write(`${JSON.stringify({ version, tools: probe.tools.map((tool) => tool.name) })}\n`);
    await probe.close().catch(() => {});
    return;
  }

  const server = createWorkBuddyServer({
    version,
    images: options.images,
    imageWidth: options.imageWidth,
    maxImages: options.maxImages,
    settings: settingsOverrides(options),
    log: (line) => stderrLine(line.replace(/^\[seeact-mcp\]\s*/, '')),
  });

  const kingdeeEnv = normalizeKingdeeEnv(process.env);
  const hasServerUrl = Boolean(kingdeeEnv.SEEACT_KD_SERVER_URL);
  stderrLine(
    `启动 pid ${process.pid} · v${version} · 工具面 see/act/browser/routine + 只读金蝶 5 工具` +
      ` · 图 ${options.images ? 'on' : 'off'} · 金蝶凭据 ${hasServerUrl ? '已注入' : '未配置（金蝶工具会回中文提示；桌面工具照常）'}`,
  );
  server.rpc.attach({ input: process.stdin, output: process.stdout, exitOnEof: true });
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
