/**
 * kingdee-mcp.mjs —— 金蝶云星空只读 MCP server 的进程入口（0.46.0）。
 *
 * 谁拉起它：`servers.json` 里那条投影（登录方式 = 账号密码的环境）——
 *   · 源码/插件跑法：`node <安装根>\bin\kingdee-mcp.mjs`；
 *   · 分发版（SEA 单文件）：`SeeAct.exe kingdee-mcp`（见 `tools\secure\entry.mjs`）。
 * 两种跑法配置都从 `SEEACT_KD_*` 环境变量读（投影时写进去的），口令那格是占位符，起进程前才解开。
 *
 * 口径与 `bin\mcp.mjs` 完全一致：**stdout 只有协议帧，日志一律 stderr**；
 * 客户端把 stdin 一关 → 收尾 → exit 0。
 *
 * 手工验一遍（不接客户端）：
 *   set SEEACT_KD_SERVER_URL=http://127.0.0.1/K3Cloud/ & set SEEACT_KD_ACCT_ID=… & …
 *   node bin\kingdee-mcp.mjs --check   ← 登录一次、看一个账套，通了 exit 0
 */
import { createKingdeeServer, readConfig } from '../src/mcp/kingdee.mjs';
import { createK3Session } from '../src/mcp/k3cloud.mjs';

const HELP = `金蝶云星空只读 MCP server（见行 SeeAct）

用法：
  kingdee-mcp              起 MCP server（stdio，给客户端配这条）
  kingdee-mcp --check      只做一次连通性检查：登录 + 看一张基础资料，然后退出
  kingdee-mcp --version    版本
  kingdee-mcp --help       这段

配置全在环境变量里（界面「系统集成」保存时自动写好）：
  SEEACT_KD_SERVER_URL   服务地址，如 http://127.0.0.1/K3Cloud/
  SEEACT_KD_ACCT_ID      账套 Id
  SEEACT_KD_USERNAME     金蝶用户
  SEEACT_KD_LOGIN        password（账号密码）| secret（应用 Id + 密钥，默认）
  SEEACT_KD_APP_ID       应用 Id（secret 模式要）
  SEEACT_KD_SECRET       登录口令 / 应用密钥（投影时是占位符，起进程前解开）
  SEEACT_KD_LCID         2052 / 1033 / 1028
`;

const stderrLine = (text) => process.stderr.write(`[kingdee-mcp] ${text}\n`);

/** 连通性检查：登录一次 + 用一个最省的基础资料探一下会话（不改任何业务数据）。 */
async function runCheck(env) {
  const config = readConfig(env);
  const session = createK3Session(config);
  const info = await session.login();
  const rows = await session.query({ formId: 'BD_MATERIAL', fieldKeys: 'FNumber,FName', limit: 1 });
  const head = rows[0] ? `物料样例 ${rows[0][0] ?? ''}` : '物料表可查（空表）';
  process.stdout.write(
    `连上了：${info.acctName || config.acctId} · ${info.userName || config.user} · `
    + `${session.mode === 'password' ? '账号密码登录' : '应用密钥登录'} · ${head}\n`,
  );
}

async function main(argv) {
  const args = argv.filter(Boolean);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.includes('--version') || args.includes('-v')) {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { installRoot } = await import('../src/core/paths.mjs');
    let version = '0.0.0';
    try {
      version = JSON.parse(readFileSync(join(installRoot(), 'package.json'), 'utf8')).version ?? '0.0.0';
    } catch {
      version = typeof __SEEACT_VERSION__ === 'string' ? __SEEACT_VERSION__ : '0.0.0';
    }
    process.stdout.write(`${version}\n`);
    return 0;
  }
  if (args.includes('--check')) {
    try {
      await runCheck(process.env);
      return 0;
    } catch (error) {
      stderrLine(`检查没通过：${error?.message ?? error}`);
      return 1;
    }
  }

  let server;
  try {
    server = createKingdeeServer({ env: process.env, log: stderrLine });
  } catch (error) {
    // 配置不全就别假装起来了：让「自检」这一步直接说清缺哪个格子。
    stderrLine(String(error?.message ?? error));
    return 1;
  }
  server.attach({ input: process.stdin, output: process.stdout, exitOnEof: true });
  stderrLine('已就绪：只读工具 query_bill / query_bill_json / view_bill / query_metadata / whoami');
  return null; // 交给 attach 的生命周期
}

main(process.argv.slice(2)).then((code) => {
  if (typeof code === 'number') process.exit(code);
}).catch((error) => {
  stderrLine(String(error?.message ?? error));
  process.exit(1);
});
