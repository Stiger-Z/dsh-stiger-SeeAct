/**
 * 远程知识源客户端（票 09 起改为账号会话模型）。
 *
 * 登录态只存在宿主的凭据库里（key `seeact-kb/remote`，grant 记录）；配置只有服务地址、账号显示名与仅远程开关。
 * 目录只保存元数据，场景正文永远按需经 MCP `kb_get` 取；令牌不进配置、日志、页面、缓存或工具结果。
 * 会话编排、地址补全、错误映射、会话状态、目录同步与缓存规则分别在 `remote-session-engine.mjs`
 * 与 `remote-core.mjs`；这里只保留 DSH 的身份（sessionStore / 配置装载 / 伪技能 / 通知）与快照形状。
 */
import { join } from 'node:path';
import { createSession } from '../mcp/host.mjs';
import { KB_INDEX_CHARS, KB_INDEX_SCENES, KB_SKILL_PREFIX, clipLine } from '../skills.mjs';
import { createAuthClient, uniqueStrings } from './remote-core.mjs';
import { createRemoteSessionEngine } from './remote-session-engine.mjs';

export { mapRemoteError } from './remote-core.mjs';

const CACHE_DIR_NAME = 'kb-remote';
const DEFAULT_TIMEOUT_MS = 10_000;

function envAtLeast20(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 20 ? raw : fallback;
}

function remoteKbSkill(pack, root) {
  const name = `${KB_SKILL_PREFIX}${pack.name}`;
  const scenes = pack.scenes ?? [];
  const shown = scenes.slice(0, KB_INDEX_SCENES);
  const triggers = uniqueStrings(scenes.flatMap((scene) => scene.triggers ?? []), 8);
  const lines = [
    `# ${name} · ${pack.title || pack.name}${pack.version ? `（v${pack.version}）` : ''}`,
    '',
    '来源：远程知识源；场景正文按需从远程知识源取，本机没有。',
    `共 ${scenes.length} 条场景。`,
    ...(triggers.length ? [`触发词：${triggers.join(' / ')}`] : []),
    `完整目录用 kb_catalog({pack:"${pack.name}"})；单条正文用 kb_scene({scene:"场景名", pack:"${pack.name}"})。`,
    '',
    '## 场景索引',
    '',
    ...shown.map((scene) => `- ${scene.scene}：${clipLine(scene.description, 40)}`
      + `${scene.triggers?.length ? `（触发词：${scene.triggers.slice(0, 5).join('、')}）` : ''}`),
  ];
  if (scenes.length > shown.length) {
    lines.push(`- ……还有 ${scenes.length - shown.length} 条；索引已截断，完整目录用 kb_catalog({pack:"${pack.name}"})。`);
  }
  let body = lines.join('\n');
  if (body.length > KB_INDEX_CHARS) {
    const note = `\n……（索引已截断；完整目录用 kb_catalog({pack:"${pack.name}"})，取正文用 kb_scene({scene:"场景名", pack:"${pack.name}"})）`;
    body = `${body.slice(0, Math.max(0, KB_INDEX_CHARS - note.length))}${note}`;
  }
  return {
    name,
    description: `${pack.title || pack.name}：${scenes.length} 条远程场景（正文按需从远程知识源取）`,
    body,
    root,
    source: 'bundled',
  };
}

/**
 * @param {object} options
 * @param {() => {url?: string, account?: string, remoteOnly?: boolean}} options.readConfig
 * @param {{load(): Promise<undefined|null|object>, save(record: object): Promise<void>, clear(): Promise<void>}} options.sessionStore
 * @param {string} options.stateDir
 * @param {(line: string) => void} [options.log]
 * @param {(reason?: string) => void} [options.onChange]
 * @param {ReturnType<typeof createAuthClient>} [options.authClient]
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs]
 * @param {number} [options.timeoutMs]
 * @param {(options: {url: string, token: string, timeoutMs?: number}) => Promise<object>} [options.createSession]
 */
export function createKbRemoteSource({
  readConfig,
  sessionStore,
  stateDir,
  log = () => {},
  onChange = () => {},
  authClient = undefined,
  now = () => Date.now(),
  ttlMs = undefined,
  timeoutMs = envAtLeast20('SEEACT_KB_REMOTE_TIMEOUT_MS', DEFAULT_TIMEOUT_MS),
  createSession: createMcpSession = (opts) => createSession({
    name: 'kb-remote',
    transport: 'http',
    url: opts.url,
    headers: { authorization: `Bearer ${opts.token}` },
    timeoutMs: opts.timeoutMs ?? timeoutMs,
  }, { log: () => {} }),
} = {}) {
  const auth = authClient ?? createAuthClient({ timeoutMs });
  const cacheDir = join(stateDir, CACHE_DIR_NAME);

  const engine = createRemoteSessionEngine({
    kind: 'dsh',
    now,
    log,
    ttlMs,
    auth,
    makeMcp: ({ url, token }) => createMcpSession({ url, token, timeoutMs }),
    readConfig,
    credential: {
      async load() {
        if (!sessionStore || typeof sessionStore.load !== 'function') return undefined;
        try { return await sessionStore.load(); } catch { return undefined; }
      },
      async save(record) {
        if (!sessionStore || typeof sessionStore.save !== 'function') throw new Error('no session store');
        await sessionStore.save(record);
      },
      async clear() {
        if (sessionStore && typeof sessionStore.clear === 'function') await sessionStore.clear();
      },
    },
    cacheDir,
    notify: onChange,
    buildSkill: (pack) => remoteKbSkill(pack, cacheDir),
  });

  function snapshotOf(state) {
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
      error: state.sessionError,
      gen: state.gen,
    };
  }

  function snapshot() {
    return snapshotOf(engine.getState());
  }

  return {
    cacheDir,
    cacheFile: engine.cacheFile,
    configured: () => engine.configured(),
    isRemoteOnly: () => engine.isRemoteOnly(),
    adoptConfig: () => engine.adoptConfig(),
    async reloadSession() {
      await engine.reloadSession();
      return snapshot();
    },
    async restore() {
      const before = await engine.restore();
      return before ? snapshotOf(before) : snapshot();
    },
    async refresh() {
      await engine.refresh();
      return snapshot();
    },
    async ensureFresh() {
      await engine.ensureFresh();
      return snapshot();
    },
    snapshot,
    pseudoSkills: () => engine.pseudoSkills(),
    verifyAccess: () => engine.verifyAccess(),
    search: (query, limit = 50) => engine.search(query, { limit }),
    getScene: (args) => engine.getScene(args ?? {}),
    testConnection: (args) => engine.testConnection(args ?? {}),
    login: (args) => engine.login(args ?? {}),
    changePassword: (args) => engine.changePassword(args ?? {}),
    logout: (args = {}) => engine.logout(args),
    dispose: () => engine.dispose(),
  };
}
