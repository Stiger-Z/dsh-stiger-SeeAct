/**
 * 配置视图、版本错配、运行参数与会话级换模型（2026-12-28 从 `src\server\ui-server.mjs` 闭包拆出，行为逐字不变）。
 *
 * configView 的 apiKey 只出打码后的；versionDriftView 现读 server.lock/ui.lock；
 * runSettings 每次现读 agent.json；deskLockedNow 每步现读（人按红后这一步就停）；
 * switchSessionModel 只改这一条会话的固定项（配置视图由 createUiServer 里的 updateView 生成）。
 */
import { join } from 'node:path';

import { PROFILES_MAX, abilityFor, configFile, defaultEffortFor, effortChoicesFor, maskKey, normalizeEffort,
  normalizeProfiles, normalizeWebChannel, readConfig, resolveEffortForModel, webFetchVia, webSearchProvider } from '../../agent/config.mjs';
import { UPDATE_CHANNELS, updateStatus } from '../../agent/update.mjs';
import { voiceReady } from '../../agent/voice.mjs';
import { DEFAULT_PERMISSION, PERMISSION_LABEL, normalizePermissionMode } from '../../core/permission-modes.mjs';
import { defaultSettings } from '../../core/settings.mjs';
import { readLiveUiLock } from '../../core/ui-lock.mjs';
import { collectVersionDrift } from '../../core/version-drift.mjs';
import { AUTO_MODEL, poolModelSections, poolModels, poolReady } from '../../free/pool.mjs';
import { freeView, setPoolModel } from '../../free/store.mjs';
import { stateDir } from '../../license/license.mjs';
import { liveLock } from '../../mcp/lock.mjs';
import { json } from './http.mjs';
import { PRESETS } from './providers.mjs';
import { configForSession, pinOf, pinSession, sessionPin } from './session-config.mjs';

export function createConfigView({ version = '', updateView = () => null } = {}) {
  /**
   * 设置页 / 聊天菜单共用的配置视图（0.80.0 多套模型配置）。
   * **apiKey 只出打码后的**：页面不需要明文，也就不该有。
   */
  function configView(config) {
    // 免费池那套本来就没有自己的 key（0.82.4）：有没有 key 要看池子里有没有可用源。
    // 以前只按 apiKey 判 → 「免费池」永远标成「没填 key（去设置里填）」，用户明明填了、试通了也照样红字。
    const poolReadyNow = poolReady();
    const profiles = (config.profiles || []).map((p) => ({
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      model: p.model,
      kind: p.kind || 'api',
      effort: p.effort || '',
      hasKey: (p.kind || 'api') === 'free' ? poolReadyNow : Boolean(p.apiKey),
      apiKeyMasked: maskKey(p.apiKey),
    }));
    return {
      kind: config.kind || 'api',
      // 免费池（0.84.5）：顶层 baseUrl 存的是空串，readConfig 会拿默认值（DeepSeek 地址）补上 ——
      // 设置页照着它填，点「免费池」就跳出一张 DeepSeek 的表单（用户 2026-11-19 截图问
      // 「为什么跳出来的也是填写 deepseek 的页面？」）。这里对 free 恒报空串，页面才知道该画免费池的说明。
      baseUrl: (config.kind || 'api') === 'free' ? '' : config.baseUrl,
      model: config.model,
      apiKeyMasked: maskKey(config.apiKey),
      hasKey: (config.kind || 'api') === 'free' ? poolReadyNow : Boolean(config.apiKey),
      reasoningEffort: config.reasoningEffort || '',
      /**
       * 推理档位（2026-11-27）：**这个模型真有哪些档**，由能力表/内置表/兜底算出来。
       * 页面据 `effortChoices` 画菜单（空数组 = 这家不显示推理等级行），据 `effortAbility.source`
       * 说明「是目录声明、内置认的，还是兜底猜的」。
       */
      effortChoices: effortChoicesFor(abilityFor(config)),
      effortAbility: ((a) => ({ source: a.source || 'fallback', canDisable: a.canDisable === true, defaultEffort: a.defaultEffort || '' }))(abilityFor(config)),
      /** 型号级等级记忆（0.80.4）：切回某个型号时用它把用户设过的等级还给他 */
      modelEfforts: config.modelEfforts || {},
      profiles,
      profileId: config.profileId || '',
      profilesMax: PROFILES_MAX,
      /**
       * 免费池的型号（0.84.1）：模型菜单里「免费池」那一组列的就是这些。
       * 以前这一组按 profile.baseUrl 的模板列（被写脏成 DeepSeek 地址 → 列出 DeepSeek 三款，
       * 用户截图「免费池的模型错了」）；WorkBuddy 的 15 个型号也因此根本选不到。
       */
      freeModels: poolModels(),
      /**
       * 同一份单按出处分段（0.100.1）：模型菜单里「免费池」展开后分「免费额度（填了 key 的源）」
       * 与「WorkBuddy · 赵小虎」两节 —— 用户 2026-11-23「workbuddy 还是选不到啊，只有免费池和 deepseek」，
       * 光把型号混进一张单里，他分不出哪个是 WorkBuddy 的。
       */
      freeModelSections: poolModelSections(),
      /** 池子钉的型号：'' 当「自动」 */
      freeModel: freeView().model || '',
      maxSteps: config.maxSteps,
      temperature: config.temperature,
      timeoutMs: config.timeoutMs,
      /** 整轮墙钟预算（1.1.36）：毫秒；0 = 不限。界面按分钟摆 */
      wallClockMs: config.wallClockMs,
      approvals: config.approvals === true,
      /** 操作权限的**新会话默认档**（2026-12-03）：设置页四档下拉读它；只影响新会话 */
      permissionDefault: normalizePermissionMode(config.permissionDefault) || DEFAULT_PERMISSION,
      /** 四档的中文短名（界面直接拿来画菜单，别在页面里再抄一份） */
      permissionLabels: { ...PERMISSION_LABEL },
      /** 人侧总闸（1.1.21）：顶栏那盏灯读它 —— true = 能动键鼠，false = 人按住了 */
      deskSwitch: config.deskSwitch !== false,
      /** 联网通道（0.81.0）：auto = 有 key 走 DeepSeek；free = 只用免费那条 */
      webSearch: normalizeWebChannel(config.webSearch),
      webFetch: normalizeWebChannel(config.webFetch),
      voiceHotkey: config.voiceHotkey,
      /**
       * 云端语音转写（B4，2026-12-14）：开关 / 地址 / 模型名直给，密钥只出打码后的
       * —— 页面要能显示「填了没」「这一项配全了没」，但不该拿到明文。
       */
      voiceCloud: config.voiceCloud === true,
      voiceBaseUrl: config.voiceBaseUrl || '',
      voiceModel: config.voiceModel || '',
      voiceApiKeyMasked: maskKey(config.voiceApiKey),
      // 只报「配全了没 + 地址 + 模型名」—— 解出来的**密钥绝不出服务端**（`voiceReady()` 内部那份带 key）
      voiceReady: ((ready) => (ready.ok ? { ok: true, url: ready.url, model: ready.model } : { ok: false, why: ready.why }))(voiceReady(config)),
      /**
       * 更新渠道 + 远程配置快照（B5，2026-12-14）：三档渠道、要不要出网（地址空 = 不出网），
       * 以及一句现算的状态话。**不在这里出网** —— 只读盘上那份快照，「检查更新」是另一条动作。
       */
      updateChannel: config.updateChannel || 'stable',
      updateUrl: config.updateUrl || '',
      updateChannels: UPDATE_CHANNELS.map((one) => ({ id: one.id, name: one.name, hint: one.hint })),
      updateStatus: updateView(config),
      // 远程知识源（票 10）：持久配置只回这三项；口令/会话 token 绝不在配置里。
      remoteUrl: config.remoteUrl || '',
      remoteAccount: config.remoteAccount || '',
      remoteOnly: config.remoteOnly === true,
      // 打字守卫三项（2026-12-04）：设置页「运行参数」里那三行读它。
      // 以前这三项只在插件侧配置里，独立版页面根本拿不到 —— 摆一个改了不生效的输入框比不摆更糟。
      typingGuard: config.typingGuard !== false,
      typingGuardQuietMs: config.typingGuardQuietMs,
      typingGuardWaitMs: config.typingGuardWaitMs,
      recordSeconds: config.recordSeconds,
      /** 场景技能「到限自动归档」看哪些来源（2026-11-26）：['auto','manual'] 默认，可加 'kb'；空数组 = 都不自动归档 */
      archiveOrigins: config.archiveOrigins,
      /** 两个期限（天）：草稿到期清掉 / 正式技能到期归档 */
      draftTtlDays: config.draftTtlDays,
      archiveAfterDays: config.archiveAfterDays,
      presets: PRESETS,
      /** 「关于 / 本机」页要用：配置落在哪个文件，别让人猜 */
      configPath: configFile(),
      version,
    };
  }

  /**
   * 版本错配的真源（0.86.0 · D1）：两把现成的锁 ——
   * ① `server.lock`：MCP / DSH 插件共用的那个引擎（`writeLock` 里本来就写了 version）；
   * ② `ui.lock`：另一个还活着的见行窗口（0.86.0 起才写 version，老锁没写就当不知道）。
   * 每次 `/api/health` 现读：旧引擎可能是**界面起来之后**才被别的入口启动的，缓存住就看不见了。
   */
  function versionDriftView() {
    const peers = [];
    try {
      const { lock } = liveLock();
      if (lock && lock.version) peers.push({ label: 'DSH 插件 / CLI 的引擎', version: lock.version, pid: lock.pid });
    } catch {
      /* 锁坏了不该让健康检查红：只是不知道而已 */
    }
    try {
      const other = readLiveUiLock(join(stateDir(), 'ui.lock'));
      if (other && other.pid !== process.pid) peers.push({ label: '另一个见行窗口', version: other.version, pid: other.pid });
    } catch {
      /* 同上 */
    }
    return collectVersionDrift({ version, peers });
  }

  /**
   * 一轮 / 一次批复活要用的设置（0.81.0）：把 `agent.json` 里那几项带进 core。
   * 每次都现读 —— 设置页存完，下一轮就按新值走，不用重启。
   */
  function runSettings() {
    const config = readConfig();
    return defaultSettings({
      approvals: config.approvals === true,
      deskSwitch: config.deskSwitch !== false,
      webSearchProvider: webSearchProvider(config),
      webFetchVia: webFetchVia(config),
      // 打字守卫三项（2026-12-04）：以前这里没接 —— 所以设置页上改这三个数，独立版根本不看，
      // 用户当场指出「摆着没生效」。core 的 SETTINGS_READERS 会再夹一次范围，这里原样传即可。
      typingGuard: config.typingGuard !== false,
      typingGuardQuietMs: config.typingGuardQuietMs,
      typingGuardWaitMs: config.typingGuardWaitMs,
    });
  }

  /**
   * 人侧总闸（1.1.21）：每一轮**每一步**现读 `agent.json` —— 人把灯按红之后，正在跑的这一轮
   * 下一步就停，不用等它自己收尾。读的是同一份小 JSON（几百字节），一次几毫秒，不值得缓存
   * （缓存了另一个窗口 / 命令行改的就看不见，而「按住了」不该有延迟）。
   */
  function deskLockedNow() {
    try {
      return readConfig().deskSwitch === false;
    } catch {
      return false;
    }
  }

  /** 新一套的 id（只是配置里的字符串，不落成路径）。 */
  function newProfileId() {
    return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  /** 没起名字时按模板给一个（重名就加序号）。 */
  function defaultProfileName(profiles, baseUrl) {
    const preset = PRESETS.find((p) => p.baseUrl === baseUrl);
    const base = preset?.name || '自定义';
    if (!profiles.some((p) => p.name === base)) return base;
    for (let i = 2; i < 100; i += 1) {
      const name = `${base} ${i}`;
      if (!profiles.some((p) => p.name === name)) return name;
    }
    return base;
  }


  /**
   * 会话级换模型（2.0.3）：带 `sessionId` 的 POST /api/config 走这里 —— **只改这一条会话的固定项**，
   * 全局（agent.json 里的默认 / profileId）一个字节都不动。
   *
   * 免费池那套特殊：池子「挑哪个型号」是池子的设置（free.json，所有走池子的会话共用），
   * 所以 `poolModel:true` 那一项照旧写 free.json —— 「换一套」与「换池子里用哪家」是两件事。
   */
  function switchSessionModel(res, body) {
    const sid = String(body.sessionId || '').trim();
    if (!sid || !/^[\w-]+$/.test(sid)) return json(res, 400, { ok: false, error: '会话 id 不合法' });
    const base = readConfig();
    const profiles = normalizeProfiles(base.profiles);
    const current = sessionPin(sid);
    const explicitProfile = body.profileId !== undefined;
    const wantId = explicitProfile ? String(body.profileId || '').trim() : String(current?.profileId || base.profileId || '');
    const target = wantId ? profiles.find((p) => p.id === wantId) : null;
    if (wantId && !target) {
      return json(res, 400, { ok: false, error: '没有这一套模型配置（可能已被删掉，重新打开菜单看看）' });
    }
    const givenEffort = body.reasoningEffort !== undefined;
    const givenModel = body.model !== undefined ? String(body.model || '').trim() : '';
    const modelEfforts = { ...(base.modelEfforts || {}) };
    let pin;
    if (!target) {
      // 没有「一套」可挂（手写配置 / 自定义那格）：把型号与等级记在会话上，连接信息仍取当前默认。
      pin = pinOf({
        ...base,
        model: givenModel || base.model,
        reasoningEffort: givenEffort ? normalizeEffort(body.reasoningEffort) : base.reasoningEffort,
      });
    } else if (target.kind === 'free') {
      if (body.poolModel === true) {
        if (givenModel && givenModel !== AUTO_MODEL) {
          if (!poolModels().includes(givenModel)) {
            return json(res, 400, {
              ok: false,
              error: `免费池里没有「${givenModel}」这个型号：先在「设置 → 免费额度」给这家填 key / 登录一个目录里有它的账号，或选回「自动轮换」`,
            });
          }
          setPoolModel(givenModel);
        } else {
          setPoolModel('');
        }
      }
      pin = {
        profileId: target.id,
        kind: 'free',
        model: AUTO_MODEL,
        effort: givenEffort ? normalizeEffort(body.reasoningEffort) : (target.effort || defaultEffortFor()),
      };
    } else {
      const switching = Boolean(current?.profileId) && current.profileId !== target.id;
      const prevModel = current?.model || target.model || '';
      const model = givenModel || (switching ? target.model : prevModel) || base.model;
      const modelChanged = Boolean(model) && model !== prevModel;
      // 等级口径与全局切那一套一致（见 ⑤）：显式选了就听人的，换了型号就用这个型号自己的默认。
      const effort = givenEffort
        ? normalizeEffort(body.reasoningEffort)
        : modelChanged
          ? resolveEffortForModel({ modelEfforts }, model)
          : (current?.effort || target.effort || defaultEffortFor());
      pin = { profileId: target.id, kind: 'api', model, effort };
    }
    if (!pinSession(sid, pin)) return json(res, 500, { ok: false, error: '没存下来：会话文件写不动（磁盘满了 / 被占用）' });
    return json(res, 200, { ok: true, ...configView(configForSession(sid)), sessionId: sid, sessionPinned: true });
  }

  return { configView, versionDriftView, runSettings, deskLockedNow, newProfileId, defaultProfileName, switchSessionModel };
}
