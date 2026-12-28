/**
 * 界面里的「系统集成」（ERP 环境配置）数据面（2026-12-28 从 `src\server\ui-server.mjs` 拆出）。
 * 返回永远不含密钥值，只带 `hasSecret`；保存后由 `envs.mjs` 投影成一条 server。
 */
import { classifyMcpTool } from '../../core/policy.mjs';
import { envToServerSpec, hydrateServer, listEnvs, missingFields, publicEnv, readEnvs, readSecret, removeEnv,
  saveEnv, sqlConfigOf } from '../../mcp/envs.mjs';
import { probeServer } from '../../mcp/host.mjs';
import { listDataCenters, loginByAppSecret, loginByPassword } from '../../mcp/k3cloud.mjs';
import { describeServer } from '../../mcp/servers.mjs';
import { json } from './http.mjs';
import { publicServer } from './mcp.mjs';

/**
 * 界面里的「系统集成」（0.25.0 起叫 ERP 环境配置，0.70.0 起改这一页）：列、存、删、自检。
 *
 * 与 `/api/mcp` 的分工：那边是**机器口径**（命令 / URL / 权限），这边是**业务口径**
 * （环境编码 / 账套 / 服务地址 / 登录凭据），保存后由 `envs.mjs` 投影成一条 server。
 * 返回永远**不含密钥值**，只带 `hasSecret`。
 */

export async function handleErp(res, action, body) {
  try {
    if (action === 'list') {
      return json(res, 200, listEnvs());
    }

    if (action === 'save') {
      const { env, server } = saveEnv(body);
      const view = publicEnv(env);
      return json(res, 200, {
        ok: true,
        env: view,
        server: publicServer(server),
        missing: view.missing,
        line: describeServer(server),
      });
    }

    if (action === 'remove') {
      return json(res, 200, { ok: removeEnv(body.code) });
    }

    if (action === 'toggle') {
      const { envs } = readEnvs();
      const found = envs.find((item) => item.code.toLowerCase() === String(body.code ?? '').toLowerCase());
      if (!found) return json(res, 404, { ok: false, error: `没有这个环境：${body.code}` });
      const { env, server } = saveEnv({ ...found, enabled: body.enabled !== false });
      return json(res, 200, { ok: true, env: publicEnv(env), line: describeServer(server) });
    }

    // 0.41.0：编辑对话框里的「读取账套」与「测试登录」。
    // 两条都**不落盘**：账套列表只读；登录只用表单里这一份凭据（编辑已有环境时允许用已存的密钥）。
    if (action === 'datacenters') {
      try {
        return json(res, 200, { ok: true, ...(await listDataCenters({ serverUrl: body.serverUrl })) });
      } catch (error) {
        return json(res, 200, { ok: false, error: String(error?.message ?? error) });
      }
    }

    if (action === 'login') {
      try {
        let secret = typeof body.secret === 'string' ? body.secret : '';
        if (!secret && body.code) secret = readSecret(body.code);
        // 0.46.0：两种登录方式各走各的接口（密钥 = LoginByAppSecret；账号密码 = ValidateUser）。
        if (String(body.loginType ?? '').toLowerCase() === 'password') {
          return json(res, 200, await loginByPassword({
            serverUrl: body.serverUrl,
            acctId: body.acctId,
            user: body.user,
            password: secret,
            lcid: body.lcid,
          }));
        }
        return json(res, 200, await loginByAppSecret({
          serverUrl: body.serverUrl,
          acctId: body.acctId,
          user: body.user,
          appId: body.appId,
          secret,
          lcid: body.lcid,
        }));
      } catch (error) {
        return json(res, 200, { ok: false, error: String(error?.message ?? error) });
      }
    }

    // 0.77.0：只读数据库的「测试连接」—— 表单里这份配置（还没保存也能测），密钥用表单的或已存的。
    if (action === 'sql-test') {
      const preset = String(body.preset ?? '').toLowerCase();
      if (preset !== 'sqlserver' && preset !== 'oracle') {
        return json(res, 400, { ok: false, error: 'sql-test 只支持 sqlserver / oracle' });
      }
      try {
        const { normalizeSqlConfig, testConnection } = await import('../../mcp/sql.mjs');
        const config = normalizeSqlConfig({
          dialect: preset === 'oracle' ? 'oracle' : 'mssql',
          host: body.host,
          port: body.port,
          database: body.database,
          instance: body.instance,
          user: body.user,
          schema: body.schema,
          encrypt: body.encrypt,
          maxRows: body.maxRows,
        });
        let secret = typeof body.secret === 'string' ? body.secret : '';
        if (!secret && body.code) secret = readSecret(body.code);
        const info = await testConnection(config, secret);
        return json(res, 200, { ok: true, ...info });
      } catch (error) {
        return json(res, 200, { ok: false, error: String(error?.message ?? error) });
      }
    }

    if (action === 'test') {
      const { envs } = readEnvs();
      const env = envs.find((item) => item.code.toLowerCase() === String(body.code ?? '').toLowerCase());
      if (!env) return json(res, 404, { ok: false, error: `没有这个环境：${body.code}` });
      const missing = missingFields(env);
      if (missing.length) return json(res, 200, { ok: false, code: env.code, error: `还缺：${missing.join('、')}`, stderr: [] });
      // 只读数据库：握手只能证明进程起得来，这里要真连一次（网络 / 账号 / 库名都得通）。
      if (env.preset === 'sqlserver' || env.preset === 'oracle') {
        try {
          const { testConnection } = await import('../../mcp/sql.mjs');
          const info = await testConnection(sqlConfigOf(env), readSecret(env.code));
          return json(res, 200, {
            ok: true,
            code: env.code,
            mode: 'read',
            tools: 3,
            read: 3,
            write: 0,
            exposed: 3,
            hidden: 0,
            toolNames: ['query', 'list_tables', 'describe_table'],
            ...info,
            error: '',
            stderr: [],
          });
        } catch (error) {
          return json(res, 200, { ok: false, code: env.code, error: String(error?.message ?? error), stderr: [] });
        }
      }
      let spec;
      try {
        spec = hydrateServer(envToServerSpec(env));
      } catch (error) {
        return json(res, 200, { ok: false, code: env.code, error: String(error?.message ?? error), stderr: [] });
      }
      const result = await probeServer(spec, { log: () => {} });
      const kindOf = (tool) => classifyMcpTool({ server: spec.name, tool: tool.name }).kind;
      const read = result.tools.filter((tool) => kindOf(tool) === 'read').length;
      const write = result.tools.length - read;
      const exposed = env.mode === 'read' ? read : result.tools.length;
      const peer = result.info?.serverInfo ?? {};
      return json(res, 200, {
        ok: !result.error,
        code: env.code,
        mode: env.mode,
        peer: peer.name ? `${peer.name} ${peer.version ?? ''}`.trim() : '',
        tools: result.tools.length,
        read,
        write,
        exposed,
        hidden: result.tools.length - exposed,
        toolNames: result.tools.map((tool) => `${tool.name}${env.mode === 'read' && kindOf(tool) !== 'read' ? '（不暴露）' : ''}`),
        error: result.error ?? '',
        stderr: (result.stderr ?? []).slice(-4),
      });
    }

    return json(res, 404, { ok: false, error: `不认识的 ERP 操作：${action}` });
  } catch (error) {
    return json(res, 400, { ok: false, error: String(error?.message ?? error) });
  }
}
