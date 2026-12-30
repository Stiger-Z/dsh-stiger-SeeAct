/**
 * workbuddy.mjs —— WorkBuddy 连接器用的 MCP 服务面（WorkBuddy 上架 · 票 02）。
 *
 * 与 `src\mcp\server.mjs` 的关系：
 *   · 同一份执行核（see / act / browser / routine），不复制任何动作实现；
 *   · 另加 5 个**只读**金蝶工具（query_bill / query_bill_json / view_bill / query_metadata / whoami），
 *     与 `bin\kingdee-mcp.mjs` 同一份 schema 与实现（`kingdee.mjs` 的 buildTools / buildHandlers）。
 *   · **不启用**见行离线授权（spec 未决项 2：WorkBuddy 的购买权益传不到连接器；独立版 / 企业授权不变）。
 *
 * 金蝶凭据来自 token-schema 注入的环境变量（`SEEACT_KD_*`，与独立版同一套名字，见 `kingdee.mjs` 的 ENV_KEYS）。
 * 凭据缺失 / 没填全时：**服务照常启动**，5 个金蝶工具各自回一段可读中文提示；see / act / browser / routine 照常可用。
 * 凭据不写日志、不回执；只进内存里的 K3 会话。
 */
import { createSeeActServer } from './server.mjs';
import { buildHandlers, buildTools, readConfig, ENV_KEYS } from './kingdee.mjs';
import { createK3Session } from './k3cloud.mjs';

/** WorkBuddy 连接器里的用户可读提示（不要出现「界面系统集成 / seeact erp save」这类独立版话术）。 */
export const CREDENTIAL_HINT = [
  '金蝶云星空凭据还没填齐，这个只读查询没有发出去。',
  '请在 WorkBuddy 里打开本连接器的「连接 / 配置」表单，填写：服务地址（如 http://主机/K3Cloud/）、账套 Id、用户名、登录口令；',
  '如果走「应用 Id + 应用密钥」登录，再填应用 Id 与应用密钥（登录方式会自动按应用 Id 识别）。',
  '填好保存后再试一次。桌面工具 see / act / browser / routine 不受影响，可以照常用。',
].join('');

/** 空值 / 未替换的占位符 `${VAR}` 一律当「没填」。 */
function pick(env, key) {
  const raw = String(env?.[key] ?? '').trim();
  if (!raw) return '';
  if (/^\$\{[A-Za-z0-9_]+\}$/.test(raw)) return '';
  return raw;
}

/**
 * 把环境变量归一成 `readConfig` 认的形状：
 *   · `SEEACT_KD_LOGIN` 没填时：填了应用 Id 就当 secret，否则 password（表单只收文本/口令，少让用户选一项）；
 *   · 空串与未替换的 `${VAR}` 占位符清掉。
 */
export function normalizeKingdeeEnv(env = process.env) {
  const out = { ...env };
  for (const key of Object.values(ENV_KEYS)) out[key] = pick(env, key);
  if (!out[ENV_KEYS.loginType]) out[ENV_KEYS.loginType] = out[ENV_KEYS.appId] ? 'secret' : 'password';
  return out;
}

/** 缺什么（中文名，按表单顺序）。仅用于给用户看的提示。 */
function missingLabels(env) {
  const missing = [];
  if (!env[ENV_KEYS.serverUrl]) missing.push('服务地址');
  if (!env[ENV_KEYS.acctId]) missing.push('账套 Id');
  if (!env[ENV_KEYS.user]) missing.push('用户名');
  if (String(env[ENV_KEYS.loginType]).toLowerCase() === 'secret' && !env[ENV_KEYS.appId]) missing.push('应用 Id');
  if (!env[ENV_KEYS.secret]) missing.push(env[ENV_KEYS.loginType] === 'secret' ? '应用密钥' : '登录口令');
  return missing;
}

/**
 * 建一台 WorkBuddy 连接器 MCP server（不碰进程：stdio 由 `bin\workbuddy-mcp.mjs` 接）。
 *
 * @param {object}   [options]
 * @param {object}   [options.env]          读金蝶凭据用的环境变量（默认 process.env；台架指向假金蝶）
 * @param {boolean}  [options.checkLicense] 永远按 false 处理（WorkBuddy 路径不启用离线授权）
 * @param {object}   [options.settings]     见 `createSeeActServer`
 * @param {Function} [options.log]          日志出口（**永远不要 stdout**）
 */
export function createWorkBuddyServer({ env = process.env, settings = {}, log, ...rest } = {}) {
  const kingdeeEnv = normalizeKingdeeEnv(env);
  let session = null;
  let config = null;

  /** 第一次真正调金蝶工具时才建会话（凭据缺失只影响金蝶工具，不挡启动）。 */
  function ensureSession() {
    if (session) return session;
    let cfg;
    try {
      cfg = readConfig(kingdeeEnv);
    } catch {
      const missing = missingLabels(kingdeeEnv);
      throw new Error(`${CREDENTIAL_HINT}${missing.length ? ` 目前还缺：${missing.join('、')}。` : ''}`);
    }
    const created = createK3Session(cfg);
    config = cfg;
    session = created;
    return session;
  }

  /** 给描述用：凭据没配齐时只报「尚未配置」，别把半截配置当已配置。 */
  function describeConfig() {
    try {
      return readConfig(kingdeeEnv);
    } catch {
      return {
        serverUrl: '',
        acctId: '',
        user: '',
        loginType: kingdeeEnv[ENV_KEYS.loginType] === 'secret' ? 'secret' : 'password',
      };
    }
  }

  // whoami 要读 config 的兜底字段（未登录时）；config 是懒建的，所以用 getter。
  const configView = {
    get serverUrl() { return config?.serverUrl ?? kingdeeEnv[ENV_KEYS.serverUrl] ?? ''; },
    get acctId() { return config?.acctId ?? kingdeeEnv[ENV_KEYS.acctId] ?? ''; },
    get user() { return config?.user ?? kingdeeEnv[ENV_KEYS.user] ?? ''; },
    get loginType() { return config?.loginType ?? (kingdeeEnv[ENV_KEYS.loginType] === 'secret' ? 'secret' : 'password'); },
  };

  // 会话代理：buildHandlers 不直接拿真会话，每次调用才触发 ensureSession —— 凭据缺失在调用处报错。
  const sessionView = {
    get base() { return ensureSession().base; },
    get mode() { return ensureSession().mode; },
    get info() { return session?.info ?? null; },
    get sessionId() { return session?.sessionId ?? ''; },
    login: () => ensureSession().login(),
    query: (args) => ensureSession().query(args),
    view: (args) => ensureSession().view(args),
    metadata: (args) => ensureSession().metadata(args),
  };

  const handlers = buildHandlers(sessionView, configView);
  const toolDefs = buildTools(describeConfig());
  const extraTools = toolDefs.map((tool) => ({
    ...tool,
    timeoutMs: 120_000,
    execute: async (args = {}) => {
      try {
        const text = await handlers[tool.name](args);
        return { text, meta: { ok: true } };
      } catch (error) {
        // 失败走 `meta.ok:false` → MCP 侧 result.isError（不是 server 崩溃，模型能退一步）。
        return { text: `金蝶只读工具 ${tool.name} 没有执行：${error?.message ?? error}`, meta: { ok: false } };
      }
    },
  }));

  return createSeeActServer({
    ...rest,
    settings,
    log,
    checkLicense: false,
    extraTools,
    serverName: 'seeact-workbuddy-mcp',
  });
}
