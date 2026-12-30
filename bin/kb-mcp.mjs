#!/usr/bin/env node
/**
 * kb-mcp.mjs —— 企业知识服务端（远程知识源）入口。
 * 用法见 src/kb-server/admin.mjs 的 USAGE；启动后监听 `POST /mcp`（Streamable HTTP）。
 */
import { main } from '../src/kb-server/admin.mjs';

try {
  const code = await main(process.argv.slice(2));
  if (typeof code === 'number') process.exitCode = code;
} catch (error) {
  process.stderr.write(`${error?.code ? `${error.code}: ` : ''}${error?.message ?? error}\n`);
  process.exitCode = 1;
}
