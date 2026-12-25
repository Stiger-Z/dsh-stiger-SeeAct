/**
 * admin.mjs —— kb-mcp 命令行：管理子命令 + 启动服务。
 *
 *   kb-mcp admin init    --data <目录> --admin <首管理员账号>   （口令从交互或标准输入读，绝不进参数）
 *   kb-mcp admin reset-password --data <目录> --admin <管理员账号> （口令从交互或标准输入读，绝不进参数）
 *   kb-mcp admin publish <zip> --data <目录>
 *   kb-mcp admin list    --data <目录> [packs | tokens | grants] [--tenant <租户>]
 *   kb-mcp admin rollback <包名> --to <版本> --data <目录>
 *   kb-mcp admin withdraw <包名> --data <目录>
 *   kb-mcp admin delete <包名> --data <目录>      （仅已撤下的包；连同保留版本与包授权一并删除）
 *   kb-mcp admin token add --data <目录> --tenant <租户> --account <知识服务账号> [--label <备注>]
 *   kb-mcp admin token bind <令牌标识> --data <目录> --tenant <租户> --account <知识服务账号>
 *   kb-mcp admin token disable <令牌标识> --data <目录> --tenant <租户>
 *   kb-mcp admin token revoke <令牌标识> --data <目录> --tenant <租户>
 *   kb-mcp admin migrate --data <目录> --tenant <租户>      （只读：列出未绑定旧令牌与未迁移旧主体）
 *   kb-mcp admin grant   --data <目录> --tenant <租户> --pack <包名> (--user <用户> | --role <角色>)
 *   kb-mcp admin revoke  --data <目录> --tenant <租户> --pack <包名> (--user <用户> | --role <角色>)
 *   kb-mcp admin role add <角色> --data <目录> --tenant <租户> --user <用户>
 *   kb-mcp admin role remove <角色> --data <目录> --tenant <租户> --user <用户>
 *   kb-mcp admin admin-token --data <目录>
 *   kb-mcp admin config  --data <目录> [--audit-retention-days <天数>] [--allow-remote-admin true|false]
 *                        [--trusted-proxies "127.0.0.1,10.0.0.0/8"]
 *                        [--password-min-length <长度>] [--admin-session-ttl-hours <小时>] [--admin-session-ttl-seconds <秒>]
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
  bindToken,
  createToken,
  disableToken,
  grantPack,
  listGrants,
  listTokens,
  migrationReport,
  removeRoleMember,
  rotateAdminToken,
  revokePack,
  revokePackGrants,
  revokeToken,
} from './auth.mjs';
import { adminUsernames, initFirstAdmin, normalizeAdminUsername, resetAdminPassword } from './accounts.mjs';
import { resolveAuthorizationUser } from './authorization-subjects.mjs';
import { startKbServer } from './mcp.mjs';
import {
  deletePackage,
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
  kb-mcp admin init    --data <数据目录> --admin <首管理员账号> [--json]
                        （口令只能交互输入或从标准输入读；不接受 --password）
  kb-mcp admin reset-password --data <数据目录> --admin <管理员账号> [--json]
                        （口令只能交互输入或从标准输入读；不接受 --password；重置后下次登录必须改密）
  kb-mcp admin publish <知识包.zip> --data <数据目录> [--json]
  kb-mcp admin list    --data <数据目录> [packs | tokens | grants] [--tenant <租户>] [--json]
  kb-mcp admin rollback <包名> --to <版本> --data <数据目录> [--json]
  kb-mcp admin withdraw <包名> --data <数据目录> [--json]
  kb-mcp admin delete <包名> --data <数据目录> [--json]
                        （仅已撤下的包；连同全部保留版本与包授权一并删除，不可恢复）
  kb-mcp admin token add --data <数据目录> --tenant <租户> --account <知识服务账号> [--label <备注>] [--json]
                        （--user 可作 --account 的旧别名；账号必须已存在，不会自动建号）
  kb-mcp admin token bind <令牌标识> --data <数据目录> --tenant <租户> --account <知识服务账号> [--json]
  kb-mcp admin token disable <令牌标识> --data <数据目录> --tenant <租户> [--json]
  kb-mcp admin token revoke <令牌标识> --data <数据目录> --tenant <租户> [--json]
  kb-mcp admin migrate --data <数据目录> --tenant <租户> [--json]
                        （只读：列出未绑定旧令牌与旧授权 / 角色成员，不建账号、不改数据）
  kb-mcp admin grant   --data <数据目录> --tenant <租户> --pack <包名> (--user <用户> | --role <角色>) [--json]
  kb-mcp admin revoke  --data <数据目录> --tenant <租户> --pack <包名> (--user <用户> | --role <角色>) [--json]
  kb-mcp admin role add <角色> --data <数据目录> --tenant <租户> --user <用户> [--json]
  kb-mcp admin role remove <角色> --data <数据目录> --tenant <租户> --user <用户> [--json]
  kb-mcp admin admin-token --data <数据目录> [--json]
  kb-mcp admin config  --data <数据目录> [--audit-retention-days <天数>] [--allow-remote-admin true|false]
                        [--trusted-proxies "127.0.0.1,10.0.0.0/8"]
                        [--password-min-length <长度>] [--admin-session-ttl-hours <小时>] [--admin-session-ttl-seconds <秒>] [--json]
  kb-mcp admin audit cleanup --data <数据目录> [--json]
  kb-mcp serve         --data <数据目录> [--port 8730] [--host 127.0.0.1]

所有管理命令（除 serve）都支持 --json（stdout 单行 JSON）。
访问令牌只能绑定已有的知识服务账号，明文只在 token add 时显示一次；数据目录里只保存 sha256 哈希。
旧令牌（只有用户字符串、未显式绑定账号）在绑定前不能取用；旧 grant.user / role.members 不再生效。
迁移用 admin migrate 查看，用 admin token bind 显式绑定到已有账号，或用 admin token disable 永久停用。
授权对象是用户或角色：角色成员自动获得角色上的授权包，离开角色即失去；改完下一次请求立即生效。
取用记录保留期默认 90 天（config.json 的 auditRetentionDays，用 admin config 改）；清理删过期、留未过期。
管理 HTTP 接口默认只收本机请求；跨机要显式 admin config --allow-remote-admin true 并带管理员会话或管理员令牌；
跨机管理必须 HTTPS（在服务前配置可信反向代理，用 --trusted-proxies 登记代理地址）；本机与跨机同样要认证。
管理员账号在 admin init 时创建（首管理员不强制改密）；口令只以加盐慢哈希落盘，
不写参数、日志或明文文件。管理员令牌另用 admin admin-token 生成 / 轮换（旧令牌立即失效）。
管理 HTTP 接口的所有操作都要带管理员会话或管理员令牌；登录 / 状态 / 测试连接是公开端点。
同一包的旧版本全部保留；rollback 切回任一保留版本，withdraw 撤下后包不再出现在目录、检索与取用里；
delete 只删已撤下的包，连同全部保留版本与包授权一起清掉，不可恢复（取用记录保留）。`;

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

/** 读标准输入全部内容（非交互初始化用）。 */
function readStdinAll() {
  return new Promise((resolve, reject) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', reject);
    process.stdin.resume();
  });
}

/** 交互式读取一行明文（账号名用）。 */
function askPlain(question) {
  return new Promise((resolve, reject) => {
    process.stderr.write(question);
    let raw = '';
    const cleanup = () => {
      process.stdin.off('data', onData);
      process.stdin.pause();
    };
    const onData = (chunk) => {
      raw += chunk;
      const at = raw.search(/\r?\n/);
      if (at < 0) return;
      cleanup();
      resolve(raw.slice(0, at));
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('error', (error) => { cleanup(); reject(error); });
    process.stdin.resume();
  });
}

/** 交互式读取口令：不回显、不打印到任何日志。 */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(question);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    let value = '';
    let done = false;
    const cleanup = () => {
      stdin.off('data', onData);
      try { stdin.setRawMode(false); } catch { /* 终端已关 */ }
      stdin.pause();
    };
    const finish = (fn) => {
      if (done) return;
      done = true;
      cleanup();
      fn();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          process.stderr.write('\n');
          finish(() => reject(new KbError('已取消', 'KB_CANCELLED')));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          process.stderr.write('\n');
          finish(() => resolve(value));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
    stdin.on('error', (error) => finish(() => reject(error)));
  });
}

function initAccountFromFlags(flags) {
  for (const key of ['password', 'admin-password', 'passwd']) {
    if (flags[key] !== undefined) {
      throw new KbError('口令不能写在命令行参数里：请用交互输入或标准输入（口令须符合服务端口令策略）', 'KB_BAD_ARGS');
    }
  }
  return str(optionalFlag(flags, 'admin') || optionalFlag(flags, 'admin-user') || optionalFlag(flags, 'account'));
}

async function runAdminInit(flags) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const wanted = initAccountFromFlags(flags);
  const result = initStore(dataDir);
  const minimum = Number(result.config?.passwordMinLength) || 8;
  const existing = adminUsernames(dataDir);
  let admin = { created: false, username: existing[0] ?? '' };
  if (!existing.length) {
    let username = wanted;
    if (!username) {
      if (process.stdin.isTTY) username = str(await askPlain('首管理员账号：'));
      else throw new KbError('首次初始化要指定首管理员账号：--admin <账号>', 'KB_BAD_ARGS');
    }
    username = normalizeAdminUsername(username);
    let password;
    if (process.stdin.isTTY) {
      password = await askHidden(`设置管理员口令（至少 ${minimum} 个字符，不回显）：`);
      const confirm = await askHidden('再输入一次口令：');
      if (password !== confirm) throw new KbError('两次输入的口令不一致', 'KB_BAD_PASSWORD');
    } else {
      const raw = await readStdinAll();
      const lines = raw.split(/\r?\n/);
      password = lines[0] ?? '';
      if (lines.length >= 2 && lines[1] !== '' && lines[1] !== password) {
        throw new KbError('两次输入的口令不一致', 'KB_BAD_PASSWORD');
      }
    }
    admin = initFirstAdmin(dataDir, { username, password });
  }
  const payload = {
    ok: true,
    dataDir: result.dataDir,
    tenant: result.tenant,
    created: result.created,
    config: result.config,
    adminCreated: admin.created,
    admin: { username: admin.username },
  };
  print(
    flags,
    payload,
    `知识服务端数据目录：${result.dataDir}\n默认租户：${result.tenant}（${result.created.tenant ? '本次创建' : '已存在，未改动'}）`
      + `\n配置文件：${result.created.config ? '本次创建' : '已存在，未改动'}（allowUnsigned=${result.config.allowUnsigned}）`
      + (admin.created
        ? `\n首管理员：${admin.username}（口令已按加盐慢哈希保存，明文不落盘）`
        : `\n首管理员：${admin.username}（已存在，未改动；口令不在这里显示）`)
      + '\n管理员令牌不随初始化创建；程序化跨机管理需要时用 admin admin-token 生成。',
  );
  return 0;
}

/**
 * 重置管理员口令：口令只从交互或标准输入读，绝不出现在命令行、输出与日志里。
 * 走 accounts.resetAdminPassword：撤销目标管理员全部会话与改密凭据，下次登录必须改密。
 */
async function runAdminResetPassword(flags) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const username = normalizeAdminUsername(initAccountFromFlags(flags));
  if (!username) {
    throw new KbError('缺要重置口令的管理员账号：--admin <账号>', 'KB_BAD_ARGS');
  }
  let password;
  if (process.stdin.isTTY) {
    password = await askHidden('设置新的管理员口令（不回显）：');
    const confirm = await askHidden('再输入一次口令：');
    if (password !== confirm) throw new KbError('两次输入的口令不一致', 'KB_BAD_PASSWORD');
  } else {
    const raw = await readStdinAll();
    const lines = raw.split(/\r?\n/);
    password = lines[0] ?? '';
    if (lines.length >= 2 && lines[1] !== '' && lines[1] !== password) {
      throw new KbError('两次输入的口令不一致', 'KB_BAD_PASSWORD');
    }
  }
  const result = resetAdminPassword(dataDir, { username, password });
  print(
    flags,
    { ok: true, admin: result.admin, sessionsRevoked: result.sessionsRevoked },
    `已重置管理员 ${result.admin.username} 的口令（明文不落盘、不显示）；`
      + `已撤销 ${result.sessionsRevoked} 个既有会话；下次登录必须先改密。`,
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
        .map((item) => {
          const subject = item.bound
            ? `账号 ${item.account}`
            : `旧主体 ${item.legacyUser || item.user}（未绑定）`;
          const status = item.disabled
            ? `已停用 ${item.disabledAt}`
            : item.revoked
              ? `已吊销 ${item.revokedAt}`
              : item.bound ? '有效' : '未绑定（不能取用）';
          return `${item.id}：${subject}${item.label ? `（${item.label}）` : ''}；创建 ${item.createdAt}；${status}`;
        })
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
        .map((item) => `${item.pack} → ${item.role
          ? `角色 ${item.role}${item.legacy ? '（旧角色授权，按角色名生效）' : ''}`
          : item.account
            ? `账号 ${item.account}`
            : `旧主体 ${item.legacyUser}（旧按用户授权，不生效）`}（授予于 ${item.grantedAt}）`)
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

function runAdminDelete(flags, positional) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const pack = str(positional[0]);
  if (!pack) throw new KbError('缺要删除的包名：kb-mcp admin delete <包名> --data <目录>', 'KB_BAD_ARGS');
  const result = deletePackage(dataDir, pack);
  const revoked = revokePackGrants(dataDir, result.pack);
  print(
    flags,
    { ok: true, ...result, revokedGrants: revoked.removed, tenants: revoked.tenants },
    `已删除知识包 ${result.pack}：${result.versions.length} 个保留版本与 ${revoked.removed} 条包授权一并清掉，不可恢复；取用记录仍保留`,
  );
  return 0;
}

function runAdminToken(flags, positional) {
  const action = positional[0];
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const tenant = requireFlag(flags, 'tenant');
  if (action === 'add') {
    const account = optionalFlag(flags, 'account');
    const user = optionalFlag(flags, 'user');
    const label = typeof flags.label === 'string' ? flags.label : '';
    const result = createToken(dataDir, { tenant, account, user, label });
    print(
      flags,
      { ok: true, ...result },
      `令牌已创建（明文只显示这一次，请立即保存）：\n  id：${result.id}\n  租户：${result.tenant}\n  绑定账号：${result.account}${result.label ? `\n  备注：${result.label}` : ''}\n  令牌：${result.token}`,
    );
    return 0;
  }
  if (action === 'bind') {
    const id = str(positional[1]);
    if (!id) throw new KbError('缺要绑定的令牌标识：kb-mcp admin token bind <令牌标识> --tenant <租户> --account <账号> --data <目录>', 'KB_BAD_ARGS');
    const result = bindToken(dataDir, {
      tenant,
      id,
      account: optionalFlag(flags, 'account'),
      user: optionalFlag(flags, 'user'),
    });
    print(
      flags,
      { ok: true, ...result },
      `${result.already ? '该令牌此前已绑定同一账号' : '令牌已绑定'}：${result.id} → 账号 ${result.account}（租户 ${result.tenant}；下一次请求立即按该账号当前授权生效）`,
    );
    return 0;
  }
  if (action === 'disable') {
    const id = str(positional[1]);
    if (!id) throw new KbError('缺要停用的令牌标识：kb-mcp admin token disable <令牌标识> --tenant <租户> --data <目录>', 'KB_BAD_ARGS');
    const result = disableToken(dataDir, { tenant, id });
    print(
      flags,
      { ok: true, ...result },
      `${result.already ? '该令牌此前已停用' : '令牌已停用'}：${result.id}（租户 ${result.tenant}，停用时间 ${result.disabledAt}；永久不可用，不能再绑定）`,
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
  throw new KbError('只支持：admin token add ... / admin token bind <令牌标识> ... / admin token disable <令牌标识> ... / admin token revoke <令牌标识> ...', 'KB_BAD_ARGS');
}

function runAdminGrant(flags) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const tenant = requireFlag(flags, 'tenant');
  const pack = requireFlag(flags, 'pack');
  const rawUser = optionalFlag(flags, 'user') ?? optionalFlag(flags, 'account');
  const user = rawUser ? resolveAuthorizationUser(dataDir, rawUser) : undefined;
  const result = grantPack(dataDir, { tenant, pack, user, role: optionalFlag(flags, 'role') });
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
  const rawUser = optionalFlag(flags, 'user') ?? optionalFlag(flags, 'account');
  const user = rawUser ? resolveAuthorizationUser(dataDir, rawUser, { rejectAdmin: false, allowUnknown: true }) : undefined;
  const result = revokePack(dataDir, { tenant, pack, user, role: optionalFlag(flags, 'role') });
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
  const user = resolveAuthorizationUser(
    dataDir,
    optionalFlag(flags, 'user') ?? optionalFlag(flags, 'account'),
    { rejectAdmin: action === 'add', allowUnknown: action === 'remove' },
  );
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
  if (flags['trusted-proxies'] !== undefined) {
    const value = flags['trusted-proxies'];
    if (value === true) throw new KbError('缺 --trusted-proxies <IP 或 CIDR 列表>（传空串表示清空）', 'KB_BAD_ARGS');
    const text = str(value);
    if (!text) {
      patch.trustedProxies = [];
    } else {
      const items = text.split(',').map((item) => item.trim());
      if (items.some((item) => !item)) {
        throw new KbError('--trusted-proxies 里有空条目：用逗号分隔 IP 或 CIDR，例如 "127.0.0.1,10.0.0.0/8"', 'KB_BAD_ARGS');
      }
      patch.trustedProxies = items;
    }
  }
  if (flags['password-min-length'] !== undefined) {
    const value = flags['password-min-length'];
    if (value === true || value === '') throw new KbError('缺 --password-min-length <长度>', 'KB_BAD_ARGS');
    patch.passwordMinLength = value;
  }
  if (flags['admin-session-ttl-hours'] !== undefined) {
    const value = flags['admin-session-ttl-hours'];
    if (value === true || value === '') throw new KbError('缺 --admin-session-ttl-hours <小时>', 'KB_BAD_ARGS');
    patch.adminSessionTtlHours = value;
  }
  if (flags['admin-session-ttl-seconds'] !== undefined) {
    const value = flags['admin-session-ttl-seconds'];
    if (value === true || value === '') throw new KbError('缺 --admin-session-ttl-seconds <秒>', 'KB_BAD_ARGS');
    patch.adminSessionTtlSeconds = value;
  }
  const changed = Object.keys(patch).length > 0;
  const config = changed ? updateConfig(dataDir, patch) : readConfig(dataDir);
  print(
    flags,
    { ok: true, changed, config },
    changed
      ? `已更新配置：取用记录保留 ${config.auditRetentionDays} 天；allowUnsigned=${config.allowUnsigned}；allowRemoteAdmin=${config.allowRemoteAdmin}；trustedProxies=${config.trustedProxies.join(',') || '（无）'}`
        + `；口令最短 ${config.passwordMinLength} 个字符；管理会话 ${config.adminSessionTtlSeconds || `${config.adminSessionTtlHours} 小时`}`
      : `当前配置：取用记录保留 ${config.auditRetentionDays} 天；allowUnsigned=${config.allowUnsigned}；allowRemoteAdmin=${config.allowRemoteAdmin}；trustedProxies=${config.trustedProxies.join(',') || '（无）'}`
        + `；口令最短 ${config.passwordMinLength} 个字符；管理会话 ${config.adminSessionTtlSeconds || `${config.adminSessionTtlHours} 小时`}`,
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

function runAdminMigrate(flags) {
  const dataDir = resolveDataDir(requireFlag(flags, 'data'));
  const tenant = requireFlag(flags, 'tenant');
  const result = migrationReport(dataDir, tenant);
  const lines = [
    `迁移报告（只读，不创建账号 / 管理员 / 密码 / 会话；租户 ${result.tenant}）：`,
    `  未绑定旧令牌：${result.summary.unboundTokens}`,
    `  旧按用户授权（grant.user）：${result.summary.legacyGrants}`,
    `  旧角色成员（role.members）：${result.summary.legacyRoleMembers}`,
    `  旧角色授权（无 model）：${result.summary.legacyRoleGrants}`,
    `  角色里已不存在的账号：${result.summary.unknownRoleAccounts}`,
  ];
  for (const item of result.tokens) {
    lines.push(`  令牌 ${item.id}：旧主体 ${item.legacyUser}（${item.status}）`);
  }
  for (const item of result.grants) {
    lines.push(`  旧授权 ${item.pack} → 旧主体 ${item.legacyUser}${item.accountExists ? '（有同名账号，可显式重新授权）' : '（没有同名账号）'}`);
  }
  for (const item of result.roleMembers) {
    lines.push(`  旧角色成员 ${item.role} ← ${item.legacyMember}${item.accountExists ? '（有同名账号，可显式加回）' : '（没有同名账号）'}`);
  }
  for (const item of result.roleGrants) {
    lines.push(`  旧角色授权 ${item.pack} → 角色 ${item.role}（${item.roleExists ? '角色存在，仍生效' : '角色不存在，不生效'}）`);
  }
  for (const item of result.unknownRoleAccounts) {
    lines.push(`  角色 ${item.role} 里的未知账号：${item.account}（不生效）`);
  }
  print(flags, { ok: true, ...result }, lines.join('\n'));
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

async function runAdmin(args) {
  const { flags, positional } = parseFlags(args);
  if (flags.help || flags.h) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const sub = positional.shift();
  if (sub === 'init') return await runAdminInit(flags);
  if (sub === 'reset-password') return await runAdminResetPassword(flags);
  if (sub === 'publish') return runAdminPublish(flags, positional);
  if (sub === 'list') return runAdminList(flags, positional);
  if (sub === 'rollback') return runAdminRollback(flags, positional);
  if (sub === 'withdraw') return runAdminWithdraw(flags, positional);
  if (sub === 'delete') return runAdminDelete(flags, positional);
  if (sub === 'token') return runAdminToken(flags, positional);
  if (sub === 'grant') return runAdminGrant(flags);
  if (sub === 'revoke') return runAdminRevoke(flags);
  if (sub === 'role') return runAdminRole(flags, positional);
  if (sub === 'migrate') return runAdminMigrate(flags);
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
  // 未初始化的数据目录也允许起服务：/admin/status 返回 initialized:false，
  // 其他管理操作返回 KB_NOT_INITIALIZED，工坊「测试连接」才能把「未初始化」和「不可达」分开。
  if (!existsSync(paths(dataDir).config)) {
    process.stderr.write('kb-mcp 提示：数据目录还没初始化；/admin/status 会报告 initialized=false，请先跑 kb-mcp admin init。\n');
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
  // Windows 服务控制管理器（SCM）的停止信号送不到 Node；服务宿主经 stdin 写 `shutdown` 行，
  // 走与 SIGINT/SIGTERM 相同的优雅关闭路径。只在收到明确行时关闭，标准输入 EOF 不关服务。
  if (!process.stdin.isTTY) {
    let buffered = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buffered += chunk;
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim().toLowerCase() === 'shutdown') shutdown();
      }
    });
    process.stdin.on('error', () => { /* 父进程已关闭管道：服务继续跑，由 SCM/操作者停止 */ });
    process.stdin.resume();
  }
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
  if (command === 'admin') return await runAdmin(args);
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
  if (['init', 'publish', 'list', 'rollback', 'withdraw', 'delete', 'token', 'migrate', 'grant', 'revoke', 'role', 'config', 'audit'].includes(command)) return await runAdmin([command, ...args]);
  throw new KbError(`不认识的命令：${command}\n\n${USAGE}`, 'KB_BAD_ARGS');
}
