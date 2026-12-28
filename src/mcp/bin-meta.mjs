/**
 * src\mcp\bin-meta.mjs —— 三个 MCP 入口共用的「进程外壳」小助手（F6-bin）：
 * 带前缀写 stderr、安全读版本、`--help`/`--version`。协议逻辑仍留在各自入口。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { installRoot } from '../core/paths.mjs';

/** 带前缀写 stderr：`[<prefix>] <text>\n`。 */
export function createStderrLine(prefix) {
  return (text) => process.stderr.write(`[${prefix}] ${text}\n`);
}

/** 读安装根 package.json 的版本；读不到退回构建注入的 `__SEEACT_VERSION__`，再不行 fallback。 */
export function readVersionSafely(fallback = '0.0.0') {
  try {
    return JSON.parse(readFileSync(join(installRoot(), 'package.json'), 'utf8')).version ?? fallback;
  } catch {
    return typeof __SEEACT_VERSION__ === 'string' ? __SEEACT_VERSION__ : fallback;
  }
}

/**
 * 命中信息类开关就写 stdout 并返回 0，否则返回 null。
 * 传 `args` 按 `args.includes` 认（connector / kingdee）；传布尔直接用（mcp 已由 parseArgs 消费过参数）。
 * prefer：`help`（默认）或 `version`（mcp 原来版本优先）。
 */
export function handleInfoFlags({ args = [], help: helpWanted, version: versionWanted }, { helpText, readVersion, prefer = 'help' } = {}) {
  const help = helpWanted ?? (args.includes('--help') || args.includes('-h'));
  const version = versionWanted ?? (args.includes('--version') || args.includes('-v'));
  const checks = prefer === 'version' ? [['version', version], ['help', help]] : [['help', help], ['version', version]];
  for (const [kind, wanted] of checks) {
    if (!wanted) continue;
    process.stdout.write(kind === 'help' ? helpText : `${readVersion()}\n`);
    return 0;
  }
  return null;
}
