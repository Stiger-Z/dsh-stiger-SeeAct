/**
 * admin.mjs —— kb-mcp 命令行：管理子命令 + 启动服务。
 *
 *   kb-mcp admin init    --data <目录>
 *   kb-mcp admin publish <zip> --data <目录>
 *   kb-mcp admin list    --data <目录> [packs | tokens | grants] [--tenant <租户>]
 *   kb-mcp admin rollback <包名> --to <版本> --data <目录>
 *   kb-mcp admin withdraw <包名> --data <目录>
 *   kb-mcp admin token add --data <目录> --tenant <租户> --user <用户> [--label <备注>]
 *   kb-mcp admin token revoke <令牌标识> --data <目录> --tenant <租户>
 *   kb-mcp admin grant   --data <目录> --tenant <租户> --pack <包名> (--user <用户> | --role <角色>)
 *   kb-mcp admin revoke  --data <目录> --tenant <租户> --pack <包名> (--user <用户> | --role <角色>)
 *   kb-mcp admin role add <角色> --data <目录> --tenant <租户> --user <用户>
 *   kb-mcp admin role remove <角色> --data <目录> --tenant <租户> --user <用户>
 *   kb-mcp admin admin-token --data <目录>
 *   kb-mcp admin config  --data <目录> [--audit-retention-days <天数>] [--allow-remote-admin true|false]
 *   kb-mcp admin audit cleanup --data <目录>
 *   kb-mcp serve         --data <目录> [--port 8730] [--host 127.0.0.1]
 *
 * 所有管理命令都支持 `--json`（stdout 单行 JSON，方便脚本 / 台架解析）；失败写 stderr，退出码 1。
 */
import { existsSync } from 'node:fs';

import { KbError } from '../kb/pack.mjs';
import { cleanupAudit } from './audit.mjs';
import {
  addRoleMember,
  createToken,
  ensureAdminToken,
  grantPack,
  listGrants,
  listTokens,
  removeRoleMember,
  rotateAdminToken,
  revokePack,
  revokeToken,
} from './auth.mjs';
import { startKbServer } from './mcp.mjs';
import {
  initStore,
  listPackages,
  paths,
  publishPackage,
  readConfig,
  resolveDataDir,
  rollbackPackage,
  updateConfig,
  withdrawPackage,
} from './store.mjs';

const USAGE = `用法：
  kb-mcp admin init    --data <数据目录> [--json]
  kb-mcp admin publish <知识包.zip> --data <数据目录> [--json]
  kb-mcp admin list    --data <数据目录> [packs | tokens | grants] [--tenant <租户>] [--json]
  kb-mcp admin rollback <包名> --to <版本> --data <数据目录> [--json]
  kb-mcp admin withdraw <包名> --data <数据目录> [--json]
  kb-mcp admin token add --data <数据目录> --tenant <租户> --user <用户> [--label <备注>] [--json]
  kb-mcp admin token revoke <令牌标识> --data <数据目录> --tenant <租户> [--json]
  kb-mcp admin grant   --data <数据目录> --tenant <租户> --pack <包名> (--user <用户> | --role <角色>) [--json]
  kb-mcp admin revoke  --data <数据目录> --tenant <租户> --pack <包名> (--user <用户> | --role <角色>) [--json]
  kb-mcp admin role add <角色> --data <数据目录> --tenant <租户> --user <用户> [--json]
  kb-mcp admin role remove <角色> --data <数据目录> --tenant <租户> --user <用户> [--json]
  kb-mcp admin admin-token --data <数据目录> [--json]
  kb-mcp admin config  --data <数据目录> [--audit-retention-days <天数>] [--allow-remote-admin true|false] [--json]
  kb-mcp admin audit cleanup --data <数据目录> [--json]
  kb-mcp serve         --data <数据目录> [--port 8730] [--host 127.0.0.1]

所有管理命令（除 serve）都支持 --json（stdout 单行 JSON）。
令牌明文只在 token add 时显示一次；数据目录里只保存 sha256 哈希。
授权对象是用户或角色：角色成员自动获得角色上的授权包，离开角色即失去；改完下一次请求立即生效。
取用记录保留期默认 90 天（config.json 的 auditRetentionDays，用 admin config 改）；清理删过期、留未过期。
管理 HTTP 接口默认只允许本机访问；跨机要显式 admin config --allow-remote-admin true，并带管理员令牌。
管理员令牌由 admin init 首次生成并只显示一次；admin admin-token 重置换新（旧令牌立即失效）。
同一包的旧版本全部保留；rollback 切回任一保留版本，withdraw 撤下后包不再出现在目录、检索与取用里。`;

const str = (value) => String(value ?? '').trim();

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
      continue;
    }
    positional.push(arg);
  }
  return { flags, positional };
}

function requireFlag(flags, name) {
  const value = flags[name];
  if (value === true || value === undefined || str(value) === '') {
    throw new KbError(`缺 --${name} <值>`, 'KB_BAD_ARGS');
  }
  return str(value);
}

function optionalFlag(flags, name) {
  return typeof flags[name] === 'string' ? flags[name] : '';
}

function print(flags, value, human) {
  if (flags.json) process.stdout.write(`${JSON.stringify(value)}\n`);
  else process.stdout.write(`${human}\n`);
}

function runAdminInit(flags) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const result = initStore(dataDir);
  const admin = ensureAdminToken(dataDir);
  const payload = {
    ok: true,
    dataDir: result.dataDir,
    tenant: result.tenant,
    created: result.created,
    config: result.config,
    adminTokenCreated: admin.created,
    ...(admin.created ? { adminToken: admin.token } : {}),
  };
  print(
    flags,
    payload,
    `知识服务端数据目录：${result.dataDir}\n默认租户：${result.tenant}（${result.created.tenant ? '本次创建' : '已存在，未改动'}）`
      + `\n配置文件：${result.created.config ? '本次创建' : '已存在，未改动'}（allowUnsigned=${result.config.allowUnsigned}）`
      + (admin.created
        ? `\n管理员令牌（跨机管理用，明文只显示这一次，请立即保存）：\n  ${admin.token}`
        : '\n管理员令牌：已存在，未改动（明文不在这里显示；要重置换新令牌用 admin admin-token）'),
  );
  return 0;
}

function runAdminPublish(flags, positional) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const source = positional[0];
  if (!source) throw new KbError('缺要发布的知识包 zip 路径：kb-mcp admin publish <知识包.zip> --data <目录>', 'KB_BAD_ARGS');
  if (!existsSync(source)) throw new KbError(`找不到文件：${source}`, 'KB_BAD_ARGS');
  const result = publishPackage(dataDir, source);
  print(
    flags,
    { ok: true, ...result },
    `已发布 ${result.pack}@${result.version}（${result.signed ? '签名已验证' : '未签名，按 allowUnsigned 放行'}）\n场景数：${result.scenes}；当前版本已切到 ${result.version}`,
  );
  return 0;
}

function runAdminList(flags, positional) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const scope = str(positional[0]) || 'packs';
  if (scope === 'packs') {
    const packs = listPackages(dataDir);
    const human = packs.length
      ? packs
        .map((item) => `${item.name}：当前 ${item.version}${item.withdrawn ? '（已撤下）' : ''}；保留版本：${item.versions.join('、') || '无'}`)
        .join('\n')
      : '还没有发布过任何知识包。';
    print(flags, { ok: true, packs }, human);
    return 0;
  }
  if (scope === 'tokens') {
    const tenant = requireFlag(flags, 'tenant');
    const result = listTokens(dataDir, tenant);
    const human = result.tokens.length
      ? result.tokens
        .map((item) => `${item.id}：用户 ${item.user}${item.label ? `（${item.label}）` : ''}；创建 ${item.createdAt}${item.revokedAt ? `；已吊销 ${item.revokedAt}` : '；有效'}`)
        .join('\n')
      : `租户 ${tenant} 里还没有令牌。`;
    print(flags, { ok: true, ...result }, human);
    return 0;
  }
  if (scope === 'grants') {
    const tenant = requireFlag(flags, 'tenant');
    const result = listGrants(dataDir, tenant);
    const grants = result.grants.length
      ? result.grants
        .map((item) => `${item.pack} → ${item.user ? `用户 ${item.user}` : `角色 ${item.role}`}（授予于 ${item.grantedAt}）`)
        .join('\n')
      : `租户 ${tenant} 里还没有包授权。`;
    const roles = result.roles.length
      ? `\n角色成员：\n${result.roles.map((item) => `  ${item.name}：${item.members.join('、') || '无成员'}`).join('\n')}`
      : '';
    print(flags, { ok: true, ...result }, `${grants}${roles}`);
    return 0;
  }
  throw new KbError('admin list 只支持 packs / tokens / grants（默认 packs）', 'KB_BAD_ARGS');
}

function runAdminRollback(flags, positional) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const pack = str(positional[0]);
  if (!pack) throw new KbError('缺要回滚的包名：kb-mcp admin rollback <包名> --to <版本> --data <目录>', 'KB_BAD_ARGS');
  const target = requireFlag(flags, 'to');
  const result = rollbackPackage(dataDir, pack, target);
  print(
    flags,
    { ok: true, ...result },
    `已回滚 ${result.pack}：${result.previous} → ${result.version}（当前版本已切到 ${result.version}；旧版本仍保留）`,
  );
  return 0;
}

function runAdminWithdraw(flags, positional) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const pack = str(positional[0]);
  if (!pack) throw new KbError('缺要撤下的包名：kb-mcp admin withdraw <包名> --data <目录>', 'KB_BAD_ARGS');
  const result = withdrawPackage(dataDir, pack);
  print(
    flags,
    { ok: true, ...result },
    `${result.already ? '该包的当前版本此前已撤下' : '已撤下'}：${result.pack}@${result.version}（不再出现在目录、检索与取用里；旧版本仍保留）`,
  );
  return 0;
}

function runAdminToken(flags, positional) {
  const action = positional[0];
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const tenant = requireFlag(flags, 'tenant');
  if (action === 'add') {
    const user = requireFlag(flags, 'user');
    const label = typeof flags.label === 'string' ? flags.label : '';
    const result = createToken(dataDir, { tenant, user, label });
    print(
      flags,
      { ok: true, ...result },
      `令牌已创建（明文只显示这一次，请立即保存）：\n  id：${result.id}\n  租户：${result.tenant}\n  用户：${result.user}${result.label ? `\n  备注：${result.label}` : ''}\n  令牌：${result.token}`,
    );
    return 0;
  }
  if (action === 'revoke') {
    const id = str(positional[1]);
    if (!id) throw new KbError('缺要吊销的令牌标识：kb-mcp admin token revoke <令牌标识> --tenant <租户> --data <目录>', 'KB_BAD_ARGS');
    const result = revokeToken(dataDir, { tenant, id });
    print(
      flags,
      { ok: true, ...result },
      `${result.already ? '该令牌此前已吊销' : '令牌已吊销'}：${result.id}（租户 ${result.tenant}，吊销时间 ${result.revokedAt}；下一次请求立即失效）`,
    );
    return 0;
  }
  throw new KbError('只支持：admin token add ... / admin token revoke <令牌标识> ...', 'KB_BAD_ARGS');
}

function runAdminGrant(flags) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const tenant = requireFlag(flags, 'tenant');
  const pack = requireFlag(flags, 'pack');
  const result = grantPack(dataDir, { tenant, pack, user: optionalFlag(flags, 'user'), role: optionalFlag(flags, 'role') });
  print(
    flags,
    { ok: true, ...result },
    result.role
      ? `已授权：角色 ${result.role} → ${result.pack}（租户 ${result.tenant}）`
      : `已授权：${result.user} → ${result.pack}（租户 ${result.tenant}）`,
  );
  return 0;
}

function runAdminRevoke(flags) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const tenant = requireFlag(flags, 'tenant');
  const pack = requireFlag(flags, 'pack');
  const result = revokePack(dataDir, { tenant, pack, user: optionalFlag(flags, 'user'), role: optionalFlag(flags, 'role') });
  print(
    flags,
    { ok: true, ...result },
    `${result.removed ? '已撤销' : '原本就没有这条授权'}：${result.role ? `角色 ${result.role}` : result.user} → ${result.pack}（租户 ${result.tenant}）`,
  );
  return 0;
}

function runAdminRole(flags, positional) {
  const action = positional[0];
  const role = str(positional[1]);
  if (!['add', 'remove'].includes(action)) throw new KbError('只支持：admin role add <角色> --user <用户> / admin role remove <角色> --user <用户>', 'KB_BAD_ARGS');
  if (!role) throw new KbError(`缺角色名：admin role ${action} <角色> --data <目录> --tenant <租户> --user <用户>`, 'KB_BAD_ARGS');
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const tenant = requireFlag(flags, 'tenant');
  const user = requireFlag(flags, 'user');
  const result = action === 'add'
    ? addRoleMember(dataDir, { tenant, role, user })
    : removeRoleMember(dataDir, { tenant, role, user });
  const changed = result.added ?? result.removed;
  print(
    flags,
    { ok: true, ...result },
    action === 'add'
      ? `${changed ? '已加入角色' : '原本就在角色里'}：${result.user} → ${result.role}（租户 ${result.tenant}）`
      : `${changed ? '已移出角色' : '原本就不在角色里'}：${result.user} ← ${result.role}（租户 ${result.tenant}）`,
  );
  return 0;
}

function runAdminConfig(flags) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const patch = {};
  if (flags['audit-retention-days'] !== undefined) {
    const value = flags['audit-retention-days'];
    if (value === true || value === '') throw new KbError('缺 --audit-retention-days <天数>', 'KB_BAD_ARGS');
    patch.auditRetentionDays = value;
  }
  if (flags['allow-remote-admin'] !== undefined) {
    const value = flags['allow-remote-admin'];
    if (value === true || value === '') throw new KbError('缺 --allow-remote-admin <true|false>', 'KB_BAD_ARGS');
    const text = str(value).toLowerCase();
    if (text !== 'true' && text !== 'false') {
      throw new KbError('--allow-remote-admin 要是 true 或 false', 'KB_BAD_ARGS');
    }
    patch.allowRemoteAdmin = text === 'true';
  }
  const changed = Object.keys(patch).length > 0;
  const config = changed ? updateConfig(dataDir, patch) : readConfig(dataDir);
  print(
    flags,
    { ok: true, changed, config },
    changed
      ? `已更新配置：取用记录保留 ${config.auditRetentionDays} 天；allowUnsigned=${config.allowUnsigned}；allowRemoteAdmin=${config.allowRemoteAdmin}`
      : `当前配置：取用记录保留 ${config.auditRetentionDays} 天；allowUnsigned=${config.allowUnsigned}；allowRemoteAdmin=${config.allowRemoteAdmin}`,
  );
  return 0;
}

function runAdminAudit(flags, positional) {
  const action = positional[0];
  if (action !== 'cleanup') throw new KbError('只支持：admin audit cleanup --data <目录>', 'KB_BAD_ARGS');
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const result = cleanupAudit(dataDir);
  print(
    flags,
    { ok: true, ...result },
    `取用记录清理完成（保留 ${result.retentionDays} 天）：删除 ${result.recordsRemoved} 条过期记录，留下 ${result.recordsKept} 条；移除 ${result.filesRemoved} 个整月过期的文件`,
  );
  return 0;
}

function runAdminAdminToken(flags) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const result = rotateAdminToken(dataDir);
  print(
    flags,
    { ok: true, ...result },
    `管理员令牌已轮换（旧令牌立即失效，创建于 ${result.createdAt}）：\n${result.token}\n管理员令牌明文只显示这一次，请现在保存。`,
  );
  return 0;
}

function runAdmin(args) {
  const { flags, positional } = parseFlags(args);
  if (flags.help || flags.h) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const sub = positional.shift();
  if (sub === 'init') return runAdminInit(flags);
  if (sub === 'publish') return runAdminPublish(flags, positional);
  if (sub === 'list') return runAdminList(flags, positional);
  if (sub === 'rollback') return runAdminRollback(flags, positional);
  if (sub === 'withdraw') return runAdminWithdraw(flags, positional);
  if (sub === 'token') return runAdminToken(flags, positional);
  if (sub === 'grant') return runAdminGrant(flags);
  if (sub === 'revoke') return runAdminRevoke(flags);
  if (sub === 'role') return runAdminRole(flags, positional);
  if (sub === 'admin-token') return runAdminAdminToken(flags);
  if (sub === 'config') return runAdminConfig(flags);
  if (sub === 'audit') return runAdminAudit(flags, positional);
  throw new KbError(`不认识的管理子命令：${sub ?? '(空)'}\n\n${USAGE}`, 'KB_BAD_ARGS');
}

function parsePort(value) {
  if (value === undefined || value === true) return 8730;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new KbError(`--port 要是 0–65535 的整数（读到 ${JSON.stringify(value)}）`, 'KB_BAD_ARGS');
  }
  return port;
}

async function runServe(flags) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const configFile = paths(dataDir).config;
  if (!existsSync(configFile)) {
    throw new KbError(`数据目录还没初始化（找不到 ${configFile}）：先跑 kb-mcp admin init --data <目录>`, 'KB_NOT_READY');
  }
  const host = typeof flags.host === 'string' && flags.host ? flags.host : '127.0.0.1';
  const port = parsePort(flags.port);
  const running = await startKbServer({
    dataDir,
    host,
    port,
    log: (line) => process.stderr.write(`${line}\n`),
  });
  process.stdout.write(`kb-mcp listening on ${running.url}\n`);
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    running.close().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return undefined;
}

/**
 * 入口。
 * @param {string[]} argv 不含 node / 脚本名
 * @returns {Promise<number|undefined>} 管理命令返回退出码；serve 启动后不返回（保持进程活着）
 */
export async function main(argv = []) {
  const args = [...argv];
  if (!args.length || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const command = args.shift();
  if (command === 'admin') return runAdmin(args);
  if (command === 'serve') {
    const { flags, positional } = parseFlags(args);
    if (flags.help || flags.h) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (positional.length) throw new KbError(`serve 不收位置参数：${positional.join(' ')}`, 'KB_BAD_ARGS');
    return runServe(flags);
  }
  // 也接受直接写管理子命令（`kb-mcp init` 等同 `kb-mcp admin init`）
  if (['init', 'publish', 'list', 'rollback', 'withdraw', 'token', 'grant', 'revoke', 'role', 'config', 'audit'].includes(command)) return runAdmin([command, ...args]);
  throw new KbError(`不认识的命令：${command}\n\n${USAGE}`, 'KB_BAD_ARGS');
}
