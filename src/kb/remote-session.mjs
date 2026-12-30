/**
 * 独立版的远程知识源「设置 + 登录会话」（票 10）。
 *
 * 这里只做三件事：把本机凭据存储接上、把 DSH 那边同一套登录规则（地址补全 / 会话状态 /
 * 错误映射 / 强制改密 / 退出与撤销）复用到独立版、并把公开展示面收敛成不含任何凭据的快照。
 * 会话编排（登录 / 改密 / 退出 / 恢复 / 目录刷新 / 检索 / 取正文）在 `remote-session-engine.mjs`。
 * 远程目录、技能呈现、自动命中、正文取用与「仅远程模式」的实际隐藏都由票 11 完成。
 *
 * 共用真源：`src/kb/remote-core.mjs`
 *   - `normalizeServiceUrl`：跨机必须 HTTPS、回环可用 HTTP，旧地址带 `/mcp` 也接受
 *   - `sessionState` / `normalizeSessionRecord` / `sessionRecordFromLogin` / `sessionRecordFromPasswordChange`
 *   - `mapRemoteError` / `isAuthInvalidationCode` / `createAuthClient`
 * 上面这些一行都不在这里重写；提示文案也走它们给出的固定中文。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { protectSecret, revealSecret } from '../core/dpapi.mjs';
import { stateDir as defaultStateDir } from '../license/license.mjs';
import { createSession as openMcpSession } from '../mcp/host.mjs';
import { clearRemoteBodyCache } from './remote-knowledge.mjs';
import { createAuthClient } from './remote-core.mjs';
import { createRemoteSessionEngine } from './remote-session-engine.mjs';

/** 会话凭据在本机状态目录里的文件名（只放密文；不要把文件名写进页面/日志）。 */
const CREDENTIAL_FILE = 'kb-remote-session.dat';

/**
 * 生产用凭据存储：文件里是 `protectSecret(JSON)` 的密文（Windows 上 DPAPI，解不开才回落本机 AES 密钥）。
 *
 * 真机 DPAPI 的加解密走 `src/core/dpapi.mjs`（与授权、free key 同一套）；票 16 做真机验证，
 * 票 10 的测试一律通过 `createUiServer({ kbRemoteCredentialStore })` 注入内存存储，不碰真系统凭据库。
 *
 * @param {{file?: string, dir?: string, protect?: (plain: string) => string, reveal?: (token: string) => string}} [options]
 */
export function createProtectedCredentialStore({
  file = join(defaultStateDir(), CREDENTIAL_FILE),
  protect = protectSecret,
  reveal = revealSecret,
} = {}) {
  return {
    async read() {
      let text;
      try {
        text = readFileSync(file, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
      }
      if (!String(text || '').trim()) return null;
      try {
        return await reveal(text);
      } catch (error) {
        // DPAPI 这次没跑起来（powershell 起不来/超时）不是换机器：保留文件，让下一次再试。
        if (error?.code === 'DPAPI_UNAVAILABLE') throw error;
        // 换了 Windows 用户 / 换了机器 / 文件被改坏：解不开就当没有登录态，并清掉坏文件，
        // 绝不能把它伪装成「已登录」继续用。
        try { rmSync(file, { force: true }); } catch { /* 清不掉也读不出明文 */ }
        return null;
      }
    },
    async write(plainText) {
      const text = String(plainText ?? '');
      if (!text) throw new Error('要保存的登录状态是空的');
      const token = await protect(text);
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, String(token), { encoding: 'utf8', mode: 0o600 });
      try {
        renameSync(tmp, file);
      } catch (error) {
        try { rmSync(tmp, { force: true }); } catch { /* */ }
        throw error;
      }
    },
    async clear() {
      try { rmSync(file, { force: true }); } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    },
  };
}

/**
 * @param {object} options
 * @param {() => object} options.readConfig
 * @param {(patch: object) => string} options.saveConfig
 * @param {{read(): Promise<string|object|null>, write(text: string): Promise<void>, clear(): Promise<void>}} options.credentialStore
 * @param {ReturnType<typeof createAuthClient>} [options.authClient]
 * @param {() => number} [options.now]
 * @param {(line: string) => void} [options.log]
 * @param {string} [options.cacheDir] 目录缓存目录（只存元数据）；不给则只在内存里
 * @param {number} [options.ttlMs] 目录 TTL；默认 5 分钟（测试可用环境变量缩短）
 * @param {number} [options.catalogTimeoutMs] 同步目录的超时
 * @param {(options: {url: string, token: string, timeoutMs?: number}) => Promise<object>} [options.createSession]
 */
export function createKbRemoteSession({
  readConfig,
  saveConfig,
  credentialStore,
  authClient = undefined,
  fetchImpl = undefined,
  now = () => Date.now(),
  log = () => {},
  timeoutMs = 15_000,
  cacheDir = '',
  ttlMs = undefined,
  catalogTimeoutMs = undefined,
  createSession: createSessionImpl = undefined,
} = {}) {
  if (typeof readConfig !== 'function') throw new Error('缺少 readConfig');
  if (typeof saveConfig !== 'function') throw new Error('缺少 saveConfig');
  if (!credentialStore || typeof credentialStore.read !== 'function' || typeof credentialStore.write !== 'function' || typeof credentialStore.clear !== 'function') {
    throw new Error('缺少本机凭据存储');
  }
  const auth = authClient ?? createAuthClient({ fetchImpl, timeoutMs });

  const engine = createRemoteSessionEngine({
    kind: 'standalone',
    now,
    log,
    ttlMs,
    auth,
    makeMcp: ({ url, token, timeoutMs: mcpTimeoutMs }) => {
      const timeout = Number.isFinite(Number(mcpTimeoutMs)) ? Number(mcpTimeoutMs) : catalogTimeoutMs;
      if (typeof createSessionImpl === 'function') return createSessionImpl({ url, token, timeoutMs: timeout });
      return openMcpSession({
        name: 'kb-remote',
        transport: 'http',
        url,
        headers: { authorization: `Bearer ${token}` },
        timeoutMs: timeout,
      }, { log: () => {} });
    },
    readConfig: () => {
      const raw = readConfig?.() ?? {};
      return {
        url: String(raw.remoteUrl ?? '').trim(),
        account: String(raw.remoteAccount ?? '').trim(),
        remoteOnly: raw.remoteOnly === true,
      };
    },
    credential: {
      async load() {
        const raw = await credentialStore.read();
        if (raw === null || raw === undefined || raw === '') return null;
        if (typeof raw === 'string') {
          try {
            const parsed = JSON.parse(raw);
            return parsed === null ? {} : parsed;
          } catch {
            return {};
          }
        }
        return raw;
      },
      async save(record) {
        await credentialStore.write(JSON.stringify(record));
      },
      async clear() {
        await credentialStore.clear();
      },
    },
    cacheDir,
    clearBodyCache: clearRemoteBodyCache,
    saveConfig,
    catalogTimeoutMs,
  });

  function configFields() {
    const cfg = engine.getConfig();
    return {
      remoteUrl: cfg.url ?? '',
      remoteAccount: cfg.account ?? '',
      remoteOnly: cfg.remoteOnly === true,
    };
  }

  function snapshot() {
    const state = engine.getState();
    return {
      configured: state.configured,
      url: state.url,
      account: state.account,
      remoteOnly: state.remoteOnly,
      state: state.state,
      user: state.user,
      expiresAt: state.expiresAt,
      packs: state.packs,
      syncedAt: state.syncedAt,
      error: state.catalogError,
      gen: state.gen,
    };
  }

  function publicConfig() {
    return configFields();
  }

  function publicState() {
    const state = engine.getState();
    const catalogCount = state.packs.reduce((sum, pack) => sum + (pack.scenes?.length ?? 0), 0);
    return {
      configured: state.configured,
      url: state.url,
      account: state.account,
      remoteOnly: state.remoteOnly,
      state: state.state,
      user: state.user,
      expiresAt: state.expiresAt,
      error: state.sessionError,
      catalog: {
        packs: state.packs,
        syncedAt: state.syncedAt,
        error: state.catalogError,
        count: state.packs.length,
        scenes: catalogCount,
        empty: Boolean(state.state === 'user' && state.syncedAt > 0 && state.packs.length === 0 && !state.catalogError),
        syncing: Boolean(state.inflight),
      },
    };
  }

  async function view() {
    await engine.ensureRestored();
    return { state: publicState(), config: publicConfig() };
  }

  /** 当前是否有未结束（包括待改密）的远程会话；/api/config 拒绝绕过页面换源用它。 */
  async function isActive() {
    await engine.ensureRestored();
    return Boolean(engine.getState().record);
  }

  return {
    view,
    isActive,
    restore: () => engine.restore(),
    testConnection: (args) => engine.testConnection(args ?? {}),
    login: (args) => engine.login(args ?? {}),
    changePassword: (args) => engine.changePassword(args ?? {}),
    logout: () => engine.logout(),
    configured: () => engine.configured(),
    snapshot,
    isRemoteOnly: () => engine.isRemoteOnly(),
    async ensureFresh() {
      await engine.ensureFresh();
      return snapshot();
    },
    async refresh() {
      await engine.refresh();
      return snapshot();
    },
    search: (query, { limit = 50 } = {}) => engine.search(query, { limit }),
    getScene: (args) => engine.getScene(args ?? {}),
    dispose: () => engine.dispose(),
    cacheFile: engine.cacheFile,
  };
}
