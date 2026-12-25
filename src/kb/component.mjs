// 见行（SeeAct）· 组件「知识包」的宿主半侧入口（2.15.0）。
//
// 知识包是 `kb\<包名>\` 下面的场景索引，DSH 里合成伪技能 `kb-<包名>`（正文 = 包目录 + 场景索引，
// 单条正文由 kb_scene 工具解出；磁盘 scene.md 是密文）。它们以前跟着主插件行一起列，12 条全列在清单里；
// 2.15.0 起单独成一行：不用知识包的人关掉，清单少 12 条，命中时也没有「列了却用不上」的噪音。
//
// 关掉之后：`kb-kingdee-*` 全部从清单里整块消失。**没有文件技能**（`SKILL_COMPONENTS.kb` 是空数组），
// 所以这一行 `kbOnly: true` —— 只列伪技能，一条随包技能都不碰。
// 2026-12-16：组件内再加两件随组件开关一起消失的能力 ——
//   ① `agent/pre-step` 触发词命中知识包场景时自动贴解密正文；
//   ② `kb_scene` 工具按场景名取单条明文正文 / 按包名列场景。
// 2026-12-17（票 07）：组件可配远程知识源（MCP Streamable HTTP）。远程目录只落元数据缓存，
// 远程伪技能与本地并列；kb_catalog / kb_search 只在配置了远程源时注册，正文仍由 kb_scene 按需取。
// 票 09：远程源改成「真实账号登录」——登录态存 DSH 凭据库（key `seeact-kb/remote`），
// 配置只留服务地址、账号显示名、仅远程开关；设置页经下面 5 条路由操作会话，密码与会话令牌不进配置/日志/响应。
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { unwrapConfigValue } from '../config.js';
import { stateDir } from '../license/license.mjs';
import { registerSkills, COMPONENT_PROVIDERS } from '../skills.mjs';
import {
  buildKbCatalogToolDefinition,
  buildKbSceneToolDefinition,
  buildKbSearchToolDefinition,
  createKbPreStep,
} from './dsh-scenes.mjs';
import { createKbRemoteSource } from './remote.mjs';
import { KB_REMOTE_RECORD_KEY } from './remote-core.mjs';

/** 组件名（插件页/日志用它区分是谁挂的；与 patch 的 `id` 同一个词）。 */
export const name = 'seeact-kb';

/** 组件说明（插件页在没有 locale 时兜底用）。 */
export const description = '知识包：金蝶云星空的 12 个场景索引（单据 / BOS / 客户端操作 / 财务 / 制造 / 供应链 / 零售 / 许可 / kdpkg / 手册出图 …）；触发词命中自动贴解密正文，单条正文用 kb_scene 取（scene.md 是密文）';

/** 远程知识源配置。登录凭据只存 DSH 凭据库，配置里不放密码或令牌。 */
export const Config = z.object({
  remoteUrl: z.string().default('')
    .description('远程知识源服务地址（企业知识服务端 MCP Streamable HTTP，如 http://host:port 或 https://host:port/mcp）；留空只用本机知识包')
    .volatile(),
  remoteAccount: z.string().default('')
    .description('最近一次登录的账号显示名（只读展示用；真正登录态在 DSH 凭据库）')
    .volatile(),
  remoteOnly: z.boolean().default(false)
    .description('仅远程模式：配置远程服务地址后只列出和使用远程知识包，本机知识包（含预置包）不进伪技能清单、不被工具与触发词自动命中取用；本地文件不删除，关闭后恢复。未配置服务地址时不生效，按本地行为运行')
    .volatile(),
});

/** 技能服务就绪后才 apply。 */
export const inject = ['skills'];

/** 设置页操作远程知识源的 5 条路由前缀。 */
export const KB_REMOTE_API_BASE = '/dsh-stiger-SeeAct/kb/remote';

function writeJson(response, status, payload) {
  let body;
  try {
    body = JSON.stringify(payload);
  } catch {
    body = JSON.stringify({ ok: false, error: { code: 'KB_REMOTE_INTERNAL', message: '结果序列化失败' } });
  }
  const buffer = Buffer.from(body, 'utf8');
  try {
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': buffer.length,
      'x-content-type-options': 'nosniff',
    });
    response.end(buffer);
  } catch { /* 连接已断开 */ }
}

function readJsonBody(request, limit = 4096) {
  return new Promise((resolve) => {
    let size = 0;
    let done = false;
    const chunks = [];
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    try {
      request.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          finish({ ok: false, status: 413, message: '请求体太大' });
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (text === '') return finish({ ok: true, value: {} });
        try {
          const value = JSON.parse(text);
          if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            return finish({ ok: false, status: 400, message: '请求体必须是一个对象' });
          }
          return finish({ ok: true, value });
        } catch {
          return finish({ ok: false, status: 400, message: '请求体不是合法 JSON' });
        }
      });
      request.on('error', () => finish({ ok: false, status: 400, message: '请求体读取失败' }));
    } catch {
      finish({ ok: false, status: 400, message: '请求体读取失败' });
    }
  });
}

/**
 * 注册知识包伪技能。
 * @param {object} ctx Cordis 上下文
 * @param {object} [config] 组件配置（volatile：每次用时取当前值）
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const log = (line) => {
    try { process.stderr.write(`${line}\n`); } catch { /* 日志失败不影响对话 */ }
  };
  const root = stateDir();
  const scenesDir = join(root, 'scenes');
  let skillControl = null;
  let toolsCtx = null;
  let preStepHandler = null;
  let lastGen = null;
  let disposed = false;
  let writingCredentials = 0;
  const toolDisposers = new Map();
  const routeDisposers = [];

  function readRemoteConfig() {
    return {
      url: String(unwrapConfigValue(config?.remoteUrl) ?? '').trim(),
      account: String(unwrapConfigValue(config?.remoteAccount) ?? '').trim(),
      remoteOnly: unwrapConfigValue(config?.remoteOnly) === true,
    };
  }

  function credentialsNow() {
    try {
      const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined;
      if (!credentials || typeof credentials.readRecord !== 'function' || typeof credentials.modifyRecord !== 'function') return null;
      return credentials;
    } catch {
      return null;
    }
  }

  // DSH 凭据库是异步就绪的：load 返回 undefined 表示「还不能读」，null 表示「确实没登录」。
  const sessionStore = {
    async load() {
      const credentials = credentialsNow();
      if (!credentials) return undefined;
      try {
        const raw = await credentials.readRecord(KB_REMOTE_RECORD_KEY);
        if (raw === undefined || raw === null) return null;
        return raw.payload ?? null;
      } catch {
        return undefined;
      }
    },
    async save(record) {
      const credentials = credentialsNow();
      if (!credentials) throw new Error('credentials unavailable');
      writingCredentials += 1;
      try {
        await credentials.modifyRecord(KB_REMOTE_RECORD_KEY, async () => ({ kind: 'grant', payload: record }));
      } finally {
        const timer = setTimeout(() => { writingCredentials = Math.max(0, writingCredentials - 1); }, 0);
        timer.unref?.();
      }
    },
    async clear() {
      const credentials = credentialsNow();
      if (!credentials) throw new Error('credentials unavailable');
      if (typeof credentials.deleteRecord !== 'function') throw new Error('credentials deleteRecord unavailable');
      writingCredentials += 1;
      try {
        await credentials.deleteRecord(KB_REMOTE_RECORD_KEY);
      } finally {
        const timer = setTimeout(() => { writingCredentials = Math.max(0, writingCredentials - 1); }, 0);
        timer.unref?.();
      }
    },
  };

  function disposeTool(toolName) {
    if (!toolDisposers.has(toolName)) return;
    const dispose = toolDisposers.get(toolName);
    toolDisposers.delete(toolName);
    if (typeof dispose === 'function') {
      try { dispose(); } catch { /* 宿主工具回收失败不挡后续 */ }
    }
  }

  function ensureTool(toolName, definition) {
    if (!toolsCtx?.tools?.register || toolDisposers.has(toolName)) return;
    try {
      const dispose = toolsCtx.tools.register(definition);
      toolDisposers.set(toolName, typeof dispose === 'function' ? dispose : true);
    } catch (error) {
      log(`[seeact-kb] ${toolName} 工具注册失败：${error?.message ?? error}`);
    }
  }

  const remote = createKbRemoteSource({
    readConfig: readRemoteConfig,
    sessionStore,
    stateDir: root,
    log,
    onChange: (reason) => {
      try { skillControl?.invalidate?.(); } catch { /* 宿主缓存失效失败不影响后续 */ }
      try {
        const gen = remote.snapshot().gen;
        if (lastGen !== null && gen !== lastGen) preStepHandler?.clearBodyCache?.();
        lastGen = gen;
      } catch { /* */ }
      if (reason === 'session-reset' || reason === 'config') {
        try { preStepHandler?.clearBodyCache?.(); } catch { /* */ }
      }
      reconcileTools();
    },
  });

  function reconcileTools() {
    if (!toolsCtx) return;
    ensureTool('kb_scene', buildKbSceneToolDefinition({ dir: scenesDir, remote }));
    if (remote.configured()) {
      ensureTool('kb_catalog', buildKbCatalogToolDefinition({ dir: scenesDir, remote }));
      ensureTool('kb_search', buildKbSearchToolDefinition({ dir: scenesDir, remote }));
    } else {
      disposeTool('kb_catalog');
      disposeTool('kb_search');
    }
  }

  function publicState() {
    const snap = remote.snapshot();
    return {
      configured: snap.configured,
      url: snap.url,
      account: snap.account,
      remoteOnly: snap.remoteOnly,
      state: snap.state,
      user: snap.user,
      expiresAt: snap.expiresAt,
      error: snap.error,
      syncedAt: snap.syncedAt,
      gen: snap.gen,
      packs: (snap.packs ?? []).map((pack) => ({
        name: pack.name,
        title: pack.title || pack.name,
        version: pack.version || '',
        scenes: Array.isArray(pack.scenes) ? pack.scenes.length : 0,
      })),
    };
  }

  function publicConfig(overrides = {}) {
    const current = readRemoteConfig();
    return {
      remoteUrl: overrides.remoteUrl ?? current.url,
      remoteAccount: overrides.remoteAccount ?? current.account,
      remoteOnly: current.remoteOnly,
    };
  }

  function makeRouteHandler(action) {
    return async (request, response) => {
      let body = {};
      try {
        if (action === 'state') {
          if (request.method !== 'GET' && request.method !== 'HEAD') {
            writeJson(response, 405, { ok: false, error: { code: 'KB_METHOD_NOT_ALLOWED', message: '查看登录状态只接受 GET' } });
            return;
          }
        } else {
          if (request.method !== 'POST') {
            writeJson(response, 405, { ok: false, error: { code: 'KB_METHOD_NOT_ALLOWED', message: '这项操作只接受 POST' } });
            return;
          }
          const parsed = await readJsonBody(request);
          if (!parsed.ok) {
            writeJson(response, parsed.status ?? 400, { ok: false, error: { code: 'KB_BAD_REQUEST', message: parsed.message } });
            return;
          }
          body = parsed.value;
        }
        if (action === 'state') {
          writeJson(response, 200, { ok: true, state: publicState(), config: publicConfig() });
          return;
        }
        if (action === 'test') {
          const result = await remote.testConnection({
            url: body.url,
            username: body.username,
            password: body.password,
          });
          if (!result.ok) {
            writeJson(response, 200, { ok: false, error: result.error, config: publicConfig() });
            return;
          }
          writeJson(response, 200, { ok: true, ...result, config: publicConfig() });
          return;
        }
        if (action === 'login') {
          const result = await remote.login({
            url: body.url,
            username: body.username,
            password: body.password,
          });
          if (!result.ok) {
            writeJson(response, 200, { ok: false, error: result.error, state: publicState(), config: publicConfig() });
            return;
          }
          writeJson(response, 200, {
            ok: true,
            state: publicState(),
            user: result.user,
            mustChangePassword: result.mustChangePassword,
            expiresAt: result.expiresAt,
            error: result.error ?? null,
            config: publicConfig(result.config),
          });
          return;
        }
        if (action === 'change-password') {
          const result = await remote.changePassword({
            currentPassword: body.currentPassword,
            newPassword: body.newPassword,
            confirmPassword: body.confirmPassword,
          });
          if (!result.ok) {
            writeJson(response, 200, { ok: false, error: result.error, state: publicState(), config: publicConfig() });
            return;
          }
          writeJson(response, 200, {
            ok: true,
            state: publicState(),
            user: result.user,
            expiresAt: result.expiresAt,
            error: result.error ?? null,
            config: publicConfig(),
          });
          return;
        }
        if (action === 'logout') {
          const result = await remote.logout({ url: body.url });
          if (!result.ok) {
            writeJson(response, 200, { ok: false, error: result.error, state: publicState(), config: publicConfig() });
            return;
          }
          writeJson(response, 200, { ok: true, revoked: result.revoked, reachable: result.reachable, state: publicState(), config: publicConfig() });
          return;
        }
        writeJson(response, 404, { ok: false, error: { code: 'KB_NOT_FOUND', message: '没有这个操作' } });
      } catch (error) {
        log(`[seeact-kb] 远程知识源路由 ${action} 失败：${error?.stack ?? error}`);
        writeJson(response, 500, { ok: false, error: { code: 'KB_REMOTE_INTERNAL', message: '服务内部错误' } });
      }
    };
  }

  // 先装载已保存的配置与上一次的目录缓存；随后再挂技能 / 工具。
  const initial = remote.adoptConfig();

  registerSkills(ctx, {
    kbOnly: true,
    provider: COMPONENT_PROVIDERS.kb,
    extraKbSkills: () => remote.pseudoSkills(),
    includeLocalKb: () => !remote.isRemoteOnly(),
    onProvider: (control) => { skillControl = control; },
  });
  if (typeof ctx.on === 'function') {
    preStepHandler = createKbPreStep({
      dir: scenesDir,
      log,
      remote,
    });
    ctx.on('agent/pre-step', preStepHandler);
    const onConfig = () => {
      try {
        const info = remote.adoptConfig();
        reconcileTools();
        if (info.connectionChanged && info.configured && remote.snapshot().state === 'user') {
          void remote.ensureFresh();
        }
      } catch (error) {
        log(`[seeact-kb] 远程配置更新失败：${error?.message ?? error}`);
      }
    };
    ctx.on('loader/volatile-update', onConfig);
    ctx.on('agent/created', () => {
      try {
        remote.adoptConfig();
        reconcileTools();
        void remote.restore().catch(() => {});
      } catch (error) {
        log(`[seeact-kb] 会话启动同步失败：${error?.message ?? error}`);
      }
    });
    ctx.on('credentials/record-updated', (key) => {
      if (key !== KB_REMOTE_RECORD_KEY) return;
      if (writingCredentials > 0) return;
      void remote.reloadSession().catch(() => {});
    });
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['tools'], (toolCtx) => {
        toolsCtx = toolCtx;
        reconcileTools();
      });
    } catch (error) {
      log(`[seeact-kb] 知识包工具注册失败：${error?.message ?? error}`);
    }
    // 凭据服务可能晚于本组件就绪（实测宿主启动时约 1 秒后才挂上）。
    // 晚到时补读凭据库里的登录记录，远程目录与会话才能恢复。
    try {
      ctx.inject(['credentials'], () => {
        void remote.restore().catch(() => {});
      });
    } catch (error) {
      log(`[seeact-kb] 凭据服务监听失败：${error?.message ?? error}`);
    }
    // 设置页的远程会话操作路由。webServer 也可能晚就绪，等注入回调再挂。
    try {
      ctx.inject(['webServer'], (webCtx) => {
        let webServer;
        try { webServer = webCtx.get('webServer'); } catch { webServer = undefined; }
        if (!webServer || typeof webServer.register !== 'function') return;
        const actions = ['state', 'test', 'login', 'change-password', 'logout'];
        for (const action of actions) {
          try {
            const dispose = webServer.register({
              kind: 'exact',
              path: `${KB_REMOTE_API_BASE}/${action}`,
              handler: makeRouteHandler(action),
            });
            if (typeof dispose === 'function') routeDisposers.push(dispose);
          } catch (error) {
            log(`[seeact-kb] 远程知识源路由 ${action} 注册失败：${error?.message ?? error}`);
          }
        }
      });
    } catch (error) {
      log(`[seeact-kb] 远程知识源路由挂载失败：${error?.message ?? error}`);
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      disposed = true;
      try { remote.dispose(); } catch { /* */ }
      for (const dispose of routeDisposers.splice(0)) {
        try { dispose(); } catch { /* */ }
      }
      for (const toolName of [...toolDisposers.keys()]) disposeTool(toolName);
    });
  }
  if (initial.configured) void remote.restore().catch(() => {});
}
