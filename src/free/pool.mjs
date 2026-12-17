/**
 * pool.mjs —— 「免费额度」的轮换（0.82.0）。
 *
 * 一句话：**同一个请求，按顺序把几家免费源挨个试，谁先回话就用谁**。
 *
 * 三条规矩（都是被真实故障逼出来的）：
 *   ① **只在"还没出字"时换源**：流式已经吐了半句再换，前面的字就白丢了（界面会看到两段拼接）——
 *      所以 `onDelta` 只要真发过字，出错就原样抛，不换；
 *   ② **失败进冷却**：某家 429/5xx 冷 10 分钟、401/403 冷 6 小时（key 的问题重试也没用），
 *      状态落盘，下次启动也记得 —— 别每轮都先撞一遍死掉的源；
 *      WorkBuddy 账号这一路例外：401/403 会先用一次只读目录探活**证伪**，通了就复活并原地重试一次
 *      （2026-11-24 那边一记网关 401 曾把好账号永久钉死，见 `accounts.reviveParkedAccounts`）；
 *      探活通了、重试还是 401/403（1.1.14）→ 只记 2 分钟冷却，**不标「登录失效」**：
 *      上游拒了聊天这一跳（这次的例子是鉴权头重复）跟"token 死了"是两回事，不该逼人重登；
 *   ③ **冷却只是排序，不是禁用**：全部源都在冷却时仍按"最早恢复"的顺序试一遍，
 *      否则用户会卡在"明明配了 key 却一直说没有可用源"。
 *
 * 图片：这一档全是文本模型，消息里带图时直接说清（别让它静默失败）。
 */
import { chatCompletion } from '../agent/provider.mjs';
import { effortWireFor } from '../agent/config.mjs';
import { freeView, recordSourceFailure, recordSourceSuccess, resolveKey } from './store.mjs';
import { findFreeSource } from './sources.mjs';
import { chatConfig } from './workbuddy/client.mjs';
import {
  accountUsable,
  probeAccount,
  recordAccountFailure,
  recordAccountSuccess,
  recordAccountTransientFailure,
  resolveAccountCredential,
  reviveParkedAccounts,
  wbView,
} from './workbuddy/accounts.mjs';

/** 免费池的「自动」型号：每个源自己去挑"免费档第一个"；要指定型号在模型菜单里挑（存 free.json 的 `model`）。 */
export const AUTO_MODEL = 'auto';

/**
 * 「登录活着、聊天被上游拒」时给用户看的话（1.1.14）。
 * 要点是别让人以为要重登：探活已经证伪了「登录失效」，两分钟后池子自己会再试。
 */
const CHAT_REJECTED_TEXT = '上游暂时拒了这次聊天（目录能读，登录态仍有效），约 2 分钟后自动重试，不用重新登录';

/** 消息里有没有图（多模态 content 数组里的 image_url / input_image）。 */
export function hasImage(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => Array.isArray(message?.content)
    && message.content.some((part) => part && (part.type === 'image_url' || part.type === 'input_image')));
}

/** 按用户排的顺序切出可试的源：就绪的在前（顺序不变），冷却中的按"最早恢复"接在后面。 */
export function orderSources(view, now = Date.now()) {
  const usable = view.sources.filter((source) => source.hasKey && source.enabled);
  const ready = usable.filter((source) => !(source.cooldownUntil > now));
  const cooling = usable
    .filter((source) => source.cooldownUntil > now)
    .sort((a, b) => a.cooldownUntil - b.cooldownUntil);
  return [...ready, ...cooling];
}

/** 这一家这次用哪个型号：界面没指定（auto）就取免费档第一个。 */
export function modelFor(source) {
  return source.model || source.models[0];
}

/**
 * 账号渠道的失败话（0.90.1）：401/403 别照搬普通源那句「检查 config 里的 apiKey」——
 * WorkBuddy 账号**根本没有 apiKey**，它有的是登录态，照搬只会把人指到错的地方。
 */
function accountFailureText(error, status) {
  if (status === 401 || status === 403) {
    return `登录态被上游拒了（HTTP ${status}）：这条 token 没被接受。去「设置 → 免费额度」点一次「测一下」，还不行就重新登录这个账号`;
  }
  return error?.message || String(error);
}

/**
 * 探活：拿一次上游目录（只读、不花积分）。成功返回盘上最新那份账号（目录/勾选可能刚更新），
 * 失败返回 null —— **不动任何状态**，探活不能变成惩罚（照原插件 dsh-xdpool 的 reviveBenched）。
 */
async function proveAlive(account, signal) {
  try {
    await probeAccount(account.id, { signal });
  } catch {
    return null;
  }
  return wbAccounts().find((item) => item.id === account.id) || null;
}

/**
 * 走免费池发一次 chat/completions。
 *
 * 顺序：先按用户排的免费 key 源挨个试，再试 WorkBuddy 账号（两个渠道各有自己的开关，
 * 所以"只配了账号、没填任何 key"也能用）。
 *
 * 型号（0.84.1）：`free.json` 的 `model` 为空 = 自动（每家用自己的免费档 / 账号自己在设置页选的型号）；
 * 写了型号 = 只用**目录里有这个型号**的源和账号，并把型号钉成它 —— 模型菜单里选「kimi-k3.1-pro」
 * 就是这个意思，不会先拿别家凑一句再换。
 * @param {{config:object, messages:Array, tools?:Array, signal?:AbortSignal,
 *          onDelta?:(text:string, meta?:{reset?:boolean})=>void}} opts
 */
/**
 * 免费源这一家发不发推理档位（2026-11-27）：按 `sources.mjs` 的静态声明算，不把全局那套带进来。
 * 没声明 / 声明为空 → 整家不发（提前省掉一次 400）。
 */
function sourceEffortWire(config, source) {
  const declared = source?.reasoning;
  const ability = declared && Array.isArray(declared.efforts)
    ? { ...declared, source: 'builtin' }
    : { efforts: [], field: 'none', source: 'builtin' };
  return effortWireFor(config, { ability });
}

/** WorkBuddy 账号的目录声明（`modelReasoning` 表）→ 这个型号发不发档位；没有声明就整家不发。 */
function accountEffortWire(config, account, model) {
  const declared = account?.modelReasoning?.[model];
  if (!declared || !Array.isArray(declared.efforts) || !declared.efforts.length) return null;
  return effortWireFor(config, { ability: { ...declared, source: 'declared' } });
}

export async function poolChat({ config, messages, tools, signal, onDelta }) {
  const view = freeView();
  const pinned = poolPinned(view);
  let accounts = pinAccounts(wbAccounts(), pinned);
  // 之前被一次 401 钉成「登录失效」的账号：先便宜地探一次活（只读目录，10 分钟最多一次），
  // 通了当场复活 —— 一次网关抖动不该让人等到重新登录才恢复（原插件 dsh-xdpool 的 reviveBenched 同一口径）。
  // 只在「一个可用账号都没有」时才探，健康账号在手时不额外打上游。
  if (!accounts.length) {
    const revived = await reviveParkedAccounts({ signal }).catch(() => []);
    if (revived.length) accounts = pinAccounts(wbAccounts(), pinned);
  }
  if (hasImage(messages) && !accounts.length) {
    // 有 WorkBuddy 账号时先放行：它的型号目录里多数支持看图，真不支持会由上游给 400，
    // 那条错误比在这里一刀切更有用（也不会把能看图的账号误杀）。
    const why = pinned ? `当前钉在「${pinned}」，这个型号只能走文本源` : '';
    throw new Error(`${why ? `${why}；` : ''}免费池里的源都是文本模型，这条消息带图看不了 —— 在「免费额度」里登录一个 WorkBuddy 账号，或把「AI 模型配置」切到支持看图的模型`);
  }
  const sources = pinSources(view.enabled ? orderSources(view) : [], pinned);
  if (!view.enabled && !accounts.length) {
    throw new Error('免费池被关掉了：设置 → 免费额度 里打开，或切回普通模型配置');
  }
  if (!sources.length && !accounts.length) {
    if (pinned) {
      throw new Error(`免费池里没有能跑「${pinned}」的源${blockedHint(pinned)}：设置 → 免费额度 里给这家填 key，或登录一个目录里有这个型号的账号；也可以在模型菜单里选回「自动轮换」`);
    }
    throw new Error('免费池里还没有可用的源：设置 → 免费额度，先给一家填 key，或登录一个 WorkBuddy 账号（也可以切回普通模型配置）');
  }

  const failures = [];
  let emitted = false;
  const wrapped = (text, meta) => {
    if (typeof text === 'string' && text) emitted = true;
    if (typeof onDelta === 'function') onDelta(text, meta);
  };

  for (const source of sources) {
    if (signal?.aborted) throw new Error('已取消');
    const apiKey = resolveKey(source.id);
    if (!apiKey) {
      failures.push(`${source.label}：key 解不开（换机器/换 Windows 用户了，重新录一次）`);
      continue;
    }
    const def = findFreeSource(source.id);
    const model = pinned || modelFor(source);
    try {
      const result = await chatCompletion({
        // 这一层对下就是"普通的一家"：kind 收成 api，避免再绕回池子
        // 2026-11-27：推理档位按**这一家源**的声明算（sources.mjs），不把全局那套带下来
        config: { ...config, kind: 'api', baseUrl: def.baseUrl, apiKey, model, effortWire: sourceEffortWire(config, def) },
        messages,
        tools,
        signal,
        onDelta: wrapped,
      });
      recordSourceSuccess(source.id);
      return result;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (emitted) throw error; // 已经出过字，换源会把半句话拼坏
      recordSourceFailure(source.id, error?.message || String(error), error?.status || 0);
      failures.push(`${source.label}：${shorten(error?.message || String(error))}`);
    }
  }

  for (const account of accounts) {
    if (signal?.aborted) throw new Error('已取消');

    /**
     * 取凭据 + 定型号 + 发一次。型号按**盘上最新那份账号**算（复活/刷新目录之后要对得上），
     * 免得重试还在用旧目录里的名字。
     * @returns {Promise<{result?:object, skip?:string}>}
     */
    const sendOnce = async () => {
      const live = wbAccounts().find((item) => item.id === account.id) || account;
      // 1.1.7：勾过型号就用**第一个勾中的**当这个账号的默认（跟菜单列出来的第一项一致）；
      // 没勾过（老账号）仍按老规矩：账号级偏好 → 目录第一个。
      const picked = Array.isArray(live.picked) ? shownModels(live) : [];
      const model = pinned || (picked.length ? picked[0] : '') || live.model || live.models[0];
      if (!model) return { skip: '这个账号还没拿到模型目录，去设置页点一次「刷新模型」' };
      const { product, credential } = await resolveAccountCredential(account.id);
      const result = await chatCompletion({
        // 2026-11-27：这个账号目录里这个型号的档位声明（没声明就整家不发，提前省掉 400）
        config: { ...config, kind: 'api', ...chatConfig(product, credential, model), effortWire: accountEffortWire(config, live, model) },
        messages,
        tools,
        signal,
        onDelta: wrapped,
      });
      return { result };
    };

    try {
      const first = await sendOnce();
      if (first.skip) {
        failures.push(`${account.label}：${first.skip}`);
        continue;
      }
      recordAccountSuccess(account.id);
      return first.result;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (emitted) throw error;
      const status = Number(error?.status) || 0;
      // 401/403 先别急着判死刑：一次只读目录探活就能证伪「登录失效」。
      // 2026-11-24 现场那记 401 是网关抖动（同一条 token 手工打目录 200），旧代码却把账号永久标成
      // needsLogin，用户从此卡在「1 家都不通」直到重登。探活了就复活并**原地重试一次** —— 一次点击就能过。
      if (status === 401 || status === 403) {
        const alive = await proveAlive(account, signal);
        if (signal?.aborted) throw error;
        if (alive && !emitted) {
          try {
            const again = await sendOnce();
            if (again.skip) {
              failures.push(`${account.label}：${again.skip}`);
              continue;
            }
            recordAccountSuccess(account.id);
            return again.result;
          } catch (retryError) {
            if (signal?.aborted) throw retryError;
            if (emitted) throw retryError;
            const retryStatus = Number(retryError?.status) || 0;
            // 1.1.14：目录刚刚证明登录态是活的，那这次 401/403 是上游**聊天这一跳**的拒绝，
            // 不是「token 死了」。2026-11-24 17:11–17:15 现场：同一账号连吃三次 HTML 401，
            // 同一条 token 手工打聊天却 200 —— 旧口径把它当登录失效钉死，用户看到的就是
            // 「刚登录完，发一句话账号就失效了」，还得手点「测一下」才回得来。
            if (retryStatus === 401 || retryStatus === 403) {
              recordAccountTransientFailure(account.id, CHAT_REJECTED_TEXT);
              failures.push(`WorkBuddy ${account.label}：${CHAT_REJECTED_TEXT}`);
              continue;
            }
            recordAccountFailure(account.id, accountFailureText(retryError, retryStatus), retryStatus);
            failures.push(`WorkBuddy ${account.label}：${shorten(accountFailureText(retryError, retryStatus))}`);
            continue;
          }
        }
      }
      recordAccountFailure(account.id, accountFailureText(error, status), status);
      failures.push(`WorkBuddy ${account.label}：${shorten(accountFailureText(error, status))}`);
    }
  }

  const tried = sources.length + accounts.length;
  throw new Error(`免费池里的 ${tried} 家都不通：${failures.join('；')}。去「设置 → 免费额度」看一眼 key、登录状态和冷却`);
}

/**
 * 起跑前探活（S2，2026-11-27）：池子一家都不通时，别让人在里面白等。
 *
 * 现场：开跑 8 秒才报「整池都不通」，人又要等约 2 分钟才进下一轮重试 —— 而这时另一条
 * 直连档（`config.fallback`）明明配着 key、闲着没用。所以先花几百毫秒把免费源点一遍，
 * 一家都不通就直接改走直连，不陪冷却。
 *
 * 只对**填了 key 的源**打一次 `GET <baseUrl>/models`（只读、不花积分）；WorkBuddy 账号不在这里重复
 * （它有自己的目录探活）。判定：401/403 = key 不通；429 = 当前限速；5xx = 上游故障；超时/连不上 = 这次用不了；
 * 其余（2xx / 404 / 405）= 通 —— 路径不支持 `/models` 也算服务在。
 * **这不等于 key 一定好**：2026-11-27 实测魔搭的 `/models` 不带 key 也回 200，假 key 照样判「通」——
 * 所以 key 错在聊天那一跳的表现，交给 `poolChatWithFallback` 的第二条路（池子抛错且没吐过字 → 走兜底）接住。
 * **探活不写任何状态**（照 `proveAlive` 那条：探活不能变成惩罚）。结果按「源清单 + 冷却状态」缓存 60 秒，
 * 免得每一轮都多打一次上游。
 * @param {{timeoutMs?:number, signal?:AbortSignal}} [opts]
 * @returns {Promise<{ok:boolean|null, alive:string[], dead:string[], detail:string, ms:number}>}
 *          `ok:null` = 没有可探的源（交给 `poolChat` 说它那句更具体的话）。
 */
export async function preflightPool({ timeoutMs = 3000, signal } = {}) {
  const now = Date.now();
  const view = freeView();
  const sources = (view.enabled ? orderSources(view, now) : [])
    .filter((source) => source.hasKey && source.enabled);
  if (!sources.length) {
    return { ok: null, alive: [], dead: [], detail: '没有填 key 的免费源可探', ms: 0 };
  }
  const cacheKey = sources.map((source) => `${source.id}@${source.cooldownUntil || 0}`).join('|');
  if (probeCache.key === cacheKey && now - probeCache.at < PROBE_TTL_MS) {
    return { ...probeCache.result, cached: true };
  }

  const startedAt = Date.now();
  const results = await Promise.all(sources.map(async (source) => {
    const label = source.label || source.id;
    const def = findFreeSource(source.id);
    const apiKey = resolveKey(source.id);
    if (!def?.baseUrl || !apiKey) return { label, ok: false, why: '没配地址或 key' };
    try {
      const res = await probeFetch(`${String(def.baseUrl).replace(/\/+$/, '')}/models`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: signal ?? AbortSignal.timeout(timeoutMs),
      });
      void res.text().catch(() => '');
      return probeVerdict(label, res.status);
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      return { label, ok: false, why: timedOut ? `超过 ${timeoutMs} ms` : shorten(error?.message || String(error)) };
    }
  }));
  const alive = results.filter((item) => item.ok);
  const dead = results.filter((item) => !item.ok);
  const result = {
    ok: alive.length > 0,
    alive: alive.map((item) => item.label),
    dead: dead.map((item) => `${item.label}：${item.why}`),
    detail: alive.length
      ? `${alive.length}/${results.length} 家通（${alive.map((item) => item.label).join('、')}）`
      : `全都不通（${dead.map((item) => `${item.label} ${item.why}`).join('；')}）`,
    ms: Date.now() - startedAt,
  };
  probeCache = { key: cacheKey, at: now, result };
  return result;
}

/** 探活怎么判（拆出来是为了台架能对每一种状态码逐个断言）。 */
export function probeVerdict(label, status) {
  if (status === 401 || status === 403) return { label, ok: false, why: `key 被拒（HTTP ${status}）` };
  if (status === 429) return { label, ok: false, why: 'HTTP 429（当前限速）' };
  if (status >= 500) return { label, ok: false, why: `HTTP ${status}（上游故障）` };
  return { label, ok: true, why: '' };
}

/**
 * 走免费池发一次；池子不通就**自动改走直连档**（S2，2026-11-27）。
 *
 * 两条路：
 *   ① 起跑前探活判「全都不通」→ 一次都不往池子里发，直接走 `config.fallback`；
 *   ② 池子真发了但最终抛错（且**还没吐过字**）→ 也用兜底档重发这一次。
 * 已经吐过字的绝不换档：换档会把两段回答拼在一起（池子内部同一条规矩）。
 *
 * 兜底档从哪来：`config.mjs` 在「当前是免费池」时挑一条填了 key 的普通档塞进 `config.fallback`；
 * 没有就是 null，行为与老版一字不差。
 * @returns {Promise<object>} 模型回复；真走了兜底时多带一个 `poolFallback: string`（给人看的原因）
 */
export async function poolChatWithFallback({ config, messages, tools, signal, onDelta }) {
  const fallback = config?.fallback?.apiKey && config.fallback.baseUrl && config.fallback.model
    ? config.fallback
    : null;
  if (!fallback) return poolChat({ config, messages, tools, signal, onDelta });

  let emitted = false;
  const wrapped = typeof onDelta === 'function'
    ? (text, meta) => {
      if (typeof text === 'string' && text) emitted = true;
      onDelta(text, meta);
    }
    : undefined;
  const direct = async (why) => {
    const out = await chatCompletion({
      config: {
        ...config,
        kind: 'api',
        baseUrl: fallback.baseUrl,
        apiKey: fallback.apiKey,
        model: fallback.model,
        fallback: null,
      },
      messages,
      tools,
      signal,
      onDelta: wrapped,
    });
    return { ...out, poolFallback: why };
  };

  const pre = await preflightPool({ signal }).catch(() => null);
  if (pre && pre.ok === false) {
    return direct(`免费池探活 ${pre.ms} ms 判定${pre.detail}，改走「${fallback.label}」`);
  }
  try {
    return await poolChat({ config, messages, tools, signal, onDelta: wrapped });
  } catch (error) {
    if (signal?.aborted || emitted) throw error;
    return direct(`免费池没走通（${shorten(error?.message || String(error))}），改走「${fallback.label}」`);
  }
}

/** 探活结果缓存（同一份源清单 + 同样的冷却状态，60 秒内只探一次）。 */
const PROBE_TTL_MS = 60_000;
let probeCache = { key: '', at: 0, result: null };
// 探活用哪个 fetch：正常就是全局那个；台架用 `__setProbeFetchForTest()` 换掉，
// 否则免费源的真实地址是写死的，测试没法把 401 / 超时这些分支都走一遍。
let probeFetch = (url, init) => fetch(url, init);

/**
 * 测试缝（只在台架里用，真机别调）：换掉探活用的 fetch，并清掉缓存。
 * @param {((url:string, init:object)=>Promise<{status:number, text:()=>Promise<string>}>)|null} next
 */
export function __setProbeFetchForTest(next) {
  probeFetch = typeof next === 'function' ? next : ((url, init) => fetch(url, init));
  probeCache = { key: '', at: 0, result: null };
}

/**
 * 0 家候选时，把「其实配过、只是被挡住了」说清楚（1.1.14）。
 *
 * 现场（2026-11-24 17:14）：账号因为一次网关 401 被标成登录失效，界面只报
 * 「没有能跑『deepseek-v4.1-flash』的源」——用户读起来是「根本没配」，实际点一下「测一下」就回来了。
 * 所以这里把被挡的那几个账号点名，并写清怎么恢复。
 */
function blockedHint(pinned) {
  const now = Date.now();
  const accounts = wbView(now).accounts || [];
  const relevant = pinned ? accounts.filter((account) => (account.models || []).includes(pinned)) : accounts;
  const parts = [];
  const benched = relevant.filter((account) => account.needsLogin === true);
  if (benched.length) {
    parts.push(`${benched.map((account) => account.label).join('、')} 被标成「登录失效」—— 去「免费额度」点一次「测一下」，通了就当场复活`);
  }
  const cooling = relevant.filter((account) => account.needsLogin !== true && account.cooling);
  if (cooling.length) {
    const soonest = Math.min(...cooling.map((account) => Number(account.cooldownUntil || 0)));
    parts.push(`${cooling.map((account) => account.label).join('、')} 刚被上游拒过一次，约 ${Math.max(1, Math.ceil((soonest - now) / 1000))} 秒后自动重试`);
  }
  return parts.length ? `（${parts.join('；')}）` : '';
}

/** 池子钉的型号（'' = 自动）。`auto` 也当自动 —— 老版本/手写配置里可能存的是它。 */
export function poolPinned(view = freeView()) {
  const text = String(view?.model || '').trim();
  return text && text !== AUTO_MODEL ? text : '';
}

/**
 * 「聊天里显示哪些型号」（1.1.7）：没配过勾选（picked 不是数组）= 全显示；配过就只留勾中的。
 * 只管**菜单里列什么**，不影响池子「自动」时用哪一家、哪个型号 —— 勾错一个不该让这家整个失联。
 */
export function shownModels(entity) {
  const all = Array.isArray(entity?.models) ? entity.models : [];
  if (!Array.isArray(entity?.picked)) return all;
  return all.filter((id) => entity.picked.includes(id));
}

/** 按型号筛源：没拿到目录的（理论上不会）留着，让上游自己判。 */
function pinSources(sources, pinned) {
  if (!pinned) return sources;
  return sources.filter((source) => !source.models?.length || source.models.includes(pinned));
}

function pinAccounts(accounts, pinned) {
  if (!pinned) return accounts;
  return accounts.filter((account) => !account.models?.length || account.models.includes(pinned));
}

/**
 * 池子里现在能跑哪些型号（给聊天里的模型菜单列；不联网、不出网）。
 * 顺序与真正发的顺序一致：免费 key 源在前，WorkBuddy 账号在后，重复的只留第一次。
 *
 * 0.84.5（用户 2026-11-19 截图圈着模型菜单：「免费池选择模型也只要展示填了key的部分。」）：
 * 清单里**只留填了 key 的免费源**的型号 —— 没填 key 的那几家本来就被 orderSources 挡掉了。
 *
 * 0.100.1（2026-11-23，用户「workbuddy 还是选不到啊，只有免费池和 deepseek」）：
 * 0.84.5 那次顺手把 WorkBuddy 账号也踢出了这张单，于是在聊天里选不到账号目录里的任何型号，
 * 只剩「自动」—— 而账号渠道自己在设置页钉的那一款是**账号级**偏好，聊天里没有对应的选择项。
 * 现在把**已登录、没失效、没禁用**的账号型号加回来（冷却中的也算，冷却只是排序）；
 * 选它们时 poolChat 的 pinSources / pinAccounts 会只剩有这个型号的账号来发（见 test-free 那条）。
 * 「没填 key 的免费源不列」照旧。
 */
export function poolModels(now = Date.now()) {
  const out = [];
  for (const section of poolModelSections(now)) section.models.forEach((id) => {
    if (!out.includes(id)) out.push(id);
  });
  return out;
}

/**
 * 同一份型号单，按「谁给的」分段（0.100.1）：聊天里的模型菜单拿它把免费 key 源和 WorkBuddy 账号
 * 分成两节画 —— 名字都长得像型号，不标出处人分不清哪个要花谁的额度。
 * 顺序与 poolModels 完全一致（先源后账号，跨段去重：前面的段占住同名型号）。
 */
export function poolModelSections(now = Date.now()) {
  const seen = new Set();
  const take = (raw) => {
    const out = [];
    for (const id of raw || []) {
      const text = String(id || '').trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      out.push(text);
    }
    return out;
  };
  const sections = [];
  const view = freeView();
  if (view.enabled) {
    const sourceModels = [];
    // 1.1.7：每家自己的勾选 —— 设置页「免费额度」里勾中的才进聊天菜单（没配过勾选＝全列，老配置照旧）
    for (const source of orderSources(view, now)) sourceModels.push(...shownModels(source));
    const models = take(sourceModels);
    // 0.100.4（用户：「'填了key的源'删掉」）：小节标题就叫「免费额度」，跟设置页那一栏同名。
    if (models.length) sections.push({ id: 'free-keys', label: '免费额度', models });
  }
  for (const account of wbAccounts(now)) {
    const models = take(shownModels(account));
    if (models.length) sections.push({ id: `wb-${account.id}`, label: `WorkBuddy · ${account.label}`, models });
  }
  return sections;
}

/** WorkBuddy 账号里的候选人（按用户排的顺序；冷却的排在最后当兜底，"要重登"的直接不试）。 */
function wbAccounts(now = Date.now()) {
  const wb = wbView(now);
  if (!wb.enabled) return [];
  const usable = wb.accounts.filter((account) => account.enabled !== false && account.needsLogin !== true);
  const ready = usable.filter((account) => accountUsable(account, now));
  const cooling = usable
    .filter((account) => !accountUsable(account, now))
    .sort((a, b) => Number(a.cooldownUntil || 0) - Number(b.cooldownUntil || 0));
  return [...ready, ...cooling];
}

function shorten(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > 80 ? `${clean.slice(0, 80)}…` : clean;
}

/** 聊天的「推理等级 / 温度 / 超时」照用上层配置；只有 baseUrl / apiKey / model 被池子替换。 */

/** 给界面/自检用：池子当前能不能用（不联网）。 */
export function poolReady() {
  if (wbAccounts().length) return true;
  const view = freeView();
  return view.enabled && view.sources.some((source) => source.hasKey && source.enabled);
}
