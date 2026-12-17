/**
 * connector-mcp.mjs —— 「自定义 HTTP 连接器」的进程入口（0.76.0 系统集成）。
 *
 * 谁拉起它：`servers.json` 里由环境投影出来的那条 ——
 *   · 源码/插件：`node <安装根>\bin\connector-mcp.mjs`；
 *   · 分发版（SEA）：`SeeAct.exe connector-mcp`。
 * 两个位置只差启动方式，配置都从环境变量读：
 *   SEEACT_CONNECTOR_CONFIG   连接器配置 JSON（地址 / 认证方式 / 操作清单；**不含密钥**）
 *   SEEACT_CONNECTOR_TOKEN    凭据（投影时是占位符，起进程前才解开）
 *
 * 口径与 `bin\mcp.mjs` / `bin\kingdee-mcp.mjs` 一致：**stdout 只有协议帧，日志一律 stderr**。
 *
 * 手工验一遍：
 *   set SEEACT_CONNECTOR_CONFIG={"baseUrl":"http://127.0.0.1:8080","authType":"none","operations":[...]}
 *   node bin\connector-mcp.mjs --check
 *   node bin\connector-mcp.mjs --check --op query_orders --args "{\"status\":\"done\"}"   ← 真发一次请求
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { callOperation, createConnectorServer, normalizeConnectorConfig } from '../src/mcp/connector.mjs';
import { assertReadonlySql, createSqlServer, formatRows, normalizeSqlConfig, runQuery, testConnection } from '../src/mcp/sql.mjs';

const HELP = `连接器进程（见行 SeeAct）—— HTTP 接口 / 只读数据库共用这一个入口

用法：
  connector-mcp                       起 MCP server（stdio，由「系统集成」投影时配好）
  connector-mcp --check               只校验配置：HTTP 打印操作清单；数据库真连一次并查版本
  connector-mcp --check --op <名字> [--args <JSON>]   HTTP：真调一次，看通不通
  connector-mcp --check --sql "<SELECT …>"            数据库：真跑一条只读查询
  connector-mcp --config <文件>       从文件读配置（默认读 SEEACT_CONNECTOR_CONFIG）
  connector-mcp --version             版本
  connector-mcp --help                这段

环境变量：
  SEEACT_CONNECTOR_CONFIG   HTTP：地址 / 认证方式 / 操作清单
                            数据库：{"kind":"sql","dialect":"mssql"|"oracle","host":…}
  SEEACT_CONNECTOR_TOKEN    凭据（HTTP 的令牌；数据库的账号口令）
`;


const stderrLine = (text) => process.stderr.write(`[connector-mcp] ${text}\n`);

function readRawConfigFromEnv(env) {
  const raw = String(env.SEEACT_CONNECTOR_CONFIG ?? '').trim();
  if (!raw) throw new Error('没有连接器配置（SEEACT_CONNECTOR_CONFIG 是空的）—— 在「系统集成」里重新保存一次这个连接器');
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`连接器配置不是合法 JSON：${error?.message ?? error}`);
  }
}


async function readVersion() {
  try {
    return JSON.parse(readFileSync(join(await installRoot(), 'package.json'), 'utf8')).version ?? '0.0.0';
  } catch {
    return typeof __SEEACT_VERSION__ === 'string' ? __SEEACT_VERSION__ : '0.0.0';
  }
}

async function installRoot() {
  const { installRoot: root } = await import('../src/core/paths.mjs');
  return root();
}

/** 取一个参数后面跟的值（`--config x` / `--op y` / `--args z`）。 */
function argAfter(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return '';
  return argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : '';
}

async function main(argv) {
  const args = argv.filter(Boolean);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${await readVersion()}\n`);
    return 0;
  }

  const configFile = argAfter(args, '--config');
  let raw;
  let config;
  try {
    if (configFile) {
      try {
        raw = JSON.parse(readFileSync(configFile, 'utf8'));
      } catch (error) {
        throw new Error(`读不了配置文件 ${configFile}：${error?.message ?? error}`);
      }
    } else {
      raw = readRawConfigFromEnv(process.env);
    }
    config = raw && raw.kind === 'sql' ? normalizeSqlConfig(raw) : normalizeConnectorConfig(raw);
  } catch (error) {
    stderrLine(String(error?.message ?? error));
    return 1;
  }

  const token = String(process.env.SEEACT_CONNECTOR_TOKEN ?? '');
  const isSql = config.kind === 'sql';

  if (args.includes('--check')) {
    if (isSql) {
      try {
        if (args.includes('--sql')) {
          const statement = assertReadonlySql(argAfter(args, '--sql'));
          const result = await runQuery(config, token, statement);
          process.stdout.write(`${formatRows(result.columns, result.rows, { rowLimit: result.maxRows })}\n（${result.elapsedMs} ms）\n`);
          return 0;
        }
        const info = await testConnection(config, token);
        process.stdout.write(`✓ 连上了 ${info.label} ${info.host}:${info.port}/${info.database}（${info.ms} ms）\n  ${info.version || '（对方没回版本）'}\n  3 个工具：query / list_tables / describe_table（全部只读）\n`);
        return 0;
      } catch (error) {
        stderrLine(String(error?.message ?? error));
        return 1;
      }
    }
    const reads = config.operations.filter((op) => op.readonly).length;
    const auth = config.authType === 'none' ? '不需要凭据' : token ? '凭据已就位' : '凭据没解开（要重新录）';
    const opName = argAfter(args, '--op');
    if (!opName) {
      process.stdout.write(
        `配好了：${config.baseUrl} · ${config.operations.length} 个操作（读 ${reads} / 写 ${config.operations.length - reads}）· ${auth}\n`
        + `  ${config.operations.map((op) => `${op.name}（${op.method} ${op.path}）`).join('\n  ')}\n`,
      );
      return 0;
    }
    const op = config.operations.find((item) => item.name === opName);
    if (!op) {
      stderrLine(`没有这个操作：${opName}（只有 ${config.operations.map((item) => item.name).join(' / ')}）`);
      return 1;
    }
    let payload = {};
    const rawArgs = argAfter(args, '--args');
    if (rawArgs) {
      try {
        payload = JSON.parse(rawArgs);
      } catch (error) {
        stderrLine(`--args 不是合法 JSON：${error?.message ?? error}`);
        return 1;
      }
    }
    const result = await callOperation(config, token, op, payload);
    process.stdout.write(`${result.status} ${result.ok ? '通' : '失败'}：${String(result.text).slice(0, 500)}\n`);
    return result.ok ? 0 : 1;
  }

  let server;
  try {
    server = isSql
      ? createSqlServer({ config, password: token, version: await readVersion(), log: stderrLine })
      : createConnectorServer({ config, token, version: await readVersion(), log: stderrLine });
  } catch (error) {
    stderrLine(String(error?.message ?? error));
    return 1;
  }
  server.attach({ input: process.stdin, output: process.stdout, exitOnEof: true });
  stderrLine(isSql
    ? `已就绪：只读 ${config.dialect === 'oracle' ? 'Oracle' : 'SQL Server'} ${config.host}:${config.port}/${config.database}（query / list_tables / describe_table）`
    : `已就绪：${config.operations.length} 个操作（${config.operations.map((op) => op.name).join(' / ')}）`);
  return null;
}

main(process.argv.slice(2)).then((code) => {
  if (typeof code === 'number') process.exit(code);
}).catch((error) => {
  stderrLine(String(error?.message ?? error));
  process.exit(1);
});
