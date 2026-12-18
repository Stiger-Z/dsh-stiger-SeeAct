/**
 * OpenAI 兼容的 chat/completions 客户端（DeepSeek / 通义 / 任何兼容端点都吃）。
 *
 * 只做四件事，别加戏：
 *   1. POST `<baseUrl>/chat/completions`，**默认流式**（0.22.1 起）：界面能边出字边显示；
 *      端点不认 `stream:true`（回 JSON、回空、回 400/404/405）就自动退回非流式，用户不用管；
 *   2. 429 / 5xx 退避重试两次（网络抖一下就失败太脆）；
 *   3. 把各家不同的 HTTP 错误翻成人话（401 = key 不对、404 = baseUrl 不对，这两个最常见）；
 *   4. 流式的空闲超时按「多久没收到新字节」算 —— 一次很长的答复不该被总时长掐断。
 *
 * 为什么不用 SDK：分发版是 SEA 单文件，**不能有 npm 依赖**（`tools\build-sealed.mjs` 会把 JS 全打进
 * bundle，node_modules 进不去）；fetch 从 Node 18 起就是内置的，够用。
 */

import { repairToolPairing } from './pairing.mjs';

export class ApiError extends Error {
  constructor(message, { status = 0, body = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `<baseUrl>` 可能人已经写到 `/v1` 或 `/chat/completions`，统一拼成完整端点。 */
export function endpointOf(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(base)) return base;
  return `${base}/chat/completions`;
}

/**
 * 拼一次请求的头（1.1.14）。
 *
 * 为什么要归一化：`config.headers` 是渠道自己带来的身份头，里面可能有 `Authorization`；
 * 这里又固定写一条 `authorization: Bearer …`。JS 对象里 `authorization` 与 `Authorization`
 * 是**两个键**，于是请求同时带两条鉴权头 —— 2026-11-24 实测：WorkBuddy 聊天网关（APISIX）
 * 只认 `authorization: Bearer <jwt>`，多一条不带 Bearer 的原 token 就回 openresty 的 HTML 401。
 * 一个活账号因此每次都「登录态被上游拒了」，用户看到的是「登录完一发消息就失效」。
 * 规矩：**鉴权头只有一条**，谁想覆盖就走 `apiKey`，别在 headers 里再写一遍。
 */
function requestHeaders(config) {
  const given = config.headers && typeof config.headers === 'object' ? config.headers : {};
  const extra = {};
  for (const [key, value] of Object.entries(given)) {
    if (/^(authorization|content-type|content-length|host)$/i.test(key)) continue;
    extra[key] = value;
  }
  const headers = { 'content-type': 'application/json', ...extra };
  // 没配 apiKey 的渠道（少数只靠 headers 里自带凭据的）不塞空 Bearer，免得盖掉它自己的头。
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
  return headers;
}

/**
 * 发一次请求（带 429/5xx/网络抖动的重试）。
 * @returns {Promise<Response>}
 */
async function postWithRetry({ url, body, config, signal }) {
  const timeout = config.timeoutMs > 0 ? config.timeoutMs : 120_000;
  let lastError = null;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) throw new ApiError('已取消');
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeout);
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: requestHeaders(config),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) throw new ApiError('已取消');
      const aborted = error?.name === 'AbortError';
      lastError = new ApiError(
        aborted ? `等模型超过 ${Math.round(timeout / 1000)} 秒没回` : `连不上模型服务（${url}）：${error?.message ?? error}`,
      );
      if (attempt < 3) {
        await sleep(attempt * 1000);
        continue;
      }
      throw lastError;
    }
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);

    if (response.ok) return response;

    const text = await response.text().catch(() => '');
    const status = response.status;
    if ((status === 429 || status >= 500) && attempt < 3) {
      lastError = new ApiError(`模型服务忙（HTTP ${status}）`, { status, body: text });
      await sleep(attempt * 1200);
      continue;
    }
    throw new ApiError(explainHttpError(status, text, url), { status, body: text });
  }
  throw lastError ?? new ApiError('调模型失败');
}

/**
 * 调一次模型（默认流式，`onDelta` 收字）。
 * @param {{config:object, messages:Array, tools?:Array, signal?:AbortSignal,
 *          onDelta?:(text:string, meta?:{reset?:boolean})=>void}} opts
 * @returns {Promise<{message:object, usage?:object, raw?:object}>}
 */
export async function chatCompletion({ config, messages, tools, signal, onDelta }) {
  // 发送前自检（0.84.4）：最后一道闸门 —— 不管 messages 是从循环来的、续跑来的还是别处拼的，
  // 只要「有 tool_calls、缺回执」，这里就地补占位 / 丢孤儿。不这么做的话，DeepSeek 这类网关
  // 会整段 400（insufficient tool messages），客户看到的就是一句英文报错。
  // `loop.mjs` 那边已经修过一次并会告诉人；这里只是兜底，正常路径上 `fixed === 0`，一个字都不改。
  const paired = repairToolPairing(messages);
  const safeMessages = paired.messages;
  // 免费池（0.82.0）：当前生效配置是「免费池」时，交给池子按顺序试各家免费源。
  // 动态 import 是为了避开 provider ↔ pool 的静态循环（pool 还要回头用本文件的 chatCompletion 发单次请求）。
  if (config?.kind === 'free') {
    const { poolChatWithFallback } = await import('../free/pool.mjs');
    return poolChatWithFallback({ config, messages: safeMessages, tools, signal, onDelta });
  }
  const base = {
    model: config.model,
    messages: safeMessages,
    temperature: Number.isFinite(config.temperature) ? config.temperature : 0,
  };
  // 推理等级（0.80.0；2026-11-27 按「这个模型真有哪些档」收口）：
  // `effortWire` 由 loop / 池子按能力表算好 —— 声明了才带；`value:''`（关思考）或 null = 不带。
  // 没给 effortWire 的调用方（CLI / 台架 / 老的直接调用）仍按老行为：有 reasoningEffort 就带。
  const effortWire = config.effortWire;
  if (effortWire === undefined) {
    if (config.reasoningEffort) base.reasoning_effort = config.reasoningEffort;
  } else if (effortWire && effortWire.field === 'reasoning_effort' && effortWire.value) {
    base.reasoning_effort = effortWire.value;
  } else if (effortWire && effortWire.field === 'reasoning' && effortWire.value) {
    // 对象形态（2026-11-27 P2）：OpenRouter 那类把档位写在 `reasoning: {effort}` 里，不是顶层字符串
    base.reasoning = { effort: effortWire.value };
  }
  // 回复上限（0.86.0 · C2）：以前**根本不发**这个字段。现在配置里有正数就带上 ——
  // 它是个刹车（默认 8192），也是个可预期性（否则每家网关的默认上限都不一样）。
  // `finish_reason:"length"` 由 loop 负责说清「被截断了」，这里只如实带出去。
  const maxTokens = Number(config.maxTokens);
  if (Number.isFinite(maxTokens) && maxTokens > 0) base.max_tokens = Math.round(maxTokens);
  if (Array.isArray(tools) && tools.length) base.tools = wireTools(tools);

  const attempt = async () => {
    if (typeof onDelta === 'function' && config.stream !== false) {
      const streamed = await tryStream({ config, body: base, signal, onDelta });
      if (streamed) return streamed;
      onDelta('', { reset: true }); // 已经流出去的字作废，界面清掉重来
    }
    return plainCompletion({ config, body: base, signal });
  };

  try {
    return await attempt();
  } catch (error) {
    // 这家接口不认 reasoning_effort（400 且点名这个字段）：去掉它重试一次，别让「一个可选项」
    // 把整轮对话打死。只认点名 reasoning 的 400 —— 其它 400（工具 schema 写坏之类）照原样抛，
    // 不然真正的错会被这次重试盖住。
    const effortKey = base.reasoning_effort ? 'reasoning_effort' : base.reasoning ? 'reasoning' : '';
    if (effortKey && isUnsupportedEffort(error)) {
      const dropped = base[effortKey];
      delete base[effortKey];
      if (typeof onDelta === 'function') onDelta('', { reset: true });
      try {
        const out = await attempt();
        // 落盘用的标签：对象形态（reasoning）没有字符串值，给 loop 一个能进日志的名字
        return { ...out, reasoningDropped: typeof dropped === 'string' ? dropped : 'reasoning' };
      } catch {
        throw error; // 去掉也没成 → 报原来那条（更像真原因）
      }
    }
    // 这家模型吃不下这么大的 max_tokens（0.90.1）：默认上限从 8192 提到 32000 之后才有的新错。
    // 退回 8192 重试一次 —— 宁可刹车紧一点，也别让「一个可选项」把整轮打死。
    if (base.max_tokens && isTooLargeMaxTokens(error) && Number(base.max_tokens) > 8192) {
      base.max_tokens = 8192;
      if (typeof onDelta === 'function') onDelta('', { reset: true });
      try {
        const out = await attempt();
        return { ...out, maxTokensDropped: true };
      } catch {
        throw error;
      }
    }
    throw error;
  }
}

/** 400 并且原文点名 max_tokens 太大（各家措辞：less than or equal / valid range / must be at most …）。 */
function isTooLargeMaxTokens(error) {
  if (!(error instanceof ApiError) || Number(error.status) !== 400) return false;
  const text = `${error.message || ''} ${error.body || ''}`.toLowerCase();
  if (!/max[_\s-]?tokens/.test(text)) return false;
  return /(greater|exceed|too large|too big|less than|at most|maximum|max value|valid range|out of range|invalid|不能大于|超出|上限)/.test(text);
}

/** 400 并且错误文本点名 reasoning_effort（各家措辞不同：unknown parameter / unrecognized / invalid / not support）。 */
function isUnsupportedEffort(error) {
  if (!(error instanceof ApiError) || Number(error.status) !== 400) return false;
  const text = `${error.message || ''} ${error.body || ''}`.toLowerCase();
  return /reasoning/.test(text) && /(unknown|unrecognized|unsupported|not support|invalid|extra|unexpected|不支持|未知)/.test(text);
}

/**
 * 400 并且原文明确说「不收非流式」。
 * WorkBuddy 网关的原文：`{"code":11101,"msg":"Non-stream chat request is currently not supported"}`。
 */
function isNonStreamUnsupported(error) {
  if (!(error instanceof ApiError) || Number(error.status) !== 400) return false;
  const text = `${error.body || ''} ${error.message || ''}`.toLowerCase();
  if (!/non[-_\s]?stream/.test(text)) return false;
  return /(support|unsupported|required|must|不支持|不接受)/.test(text);
}

/** 非流式：一次拿完整 message。 */
async function plainCompletion({ config, body, signal }) {
  const url = endpointOf(config.baseUrl);
  let response;
  try {
    response = await postWithRetry({ url, body: { ...body, stream: false }, config, signal });
  } catch (error) {
    // 这家网关明确不收非流式（WorkBuddy：400 `{"code":11101,"msg":"Non-stream chat request is currently
    // not supported"}`，2026-11-27 实测）→ 改流式再要一次，字收进 message.content。
    // 走这条路的都是后台调用（会话沉淀 / 存成技能归纳 / 看图），不需要逐字显示。
    if (isNonStreamUnsupported(error)) {
      const streamed = await tryStream({ config, body, signal, onDelta: () => {} });
      if (streamed) return streamed;
    }
    throw error;
  }
  let json;
  try {
    json = await response.json();
  } catch (error) {
    throw new ApiError(`模型回了不是 JSON 的东西：${error?.message ?? error}`, { status: response.status });
  }
  const message = json?.choices?.[0]?.message;
  if (!message) {
    throw new ApiError(`模型回了个没有 choices 的结构：${JSON.stringify(json).slice(0, 300)}`, { status: response.status });
  }
  return { message, usage: json?.usage, raw: json, finishReason: json?.choices?.[0]?.finish_reason ?? null };
}

/**
 * 流式：边读边把字交给 onDelta，最后拼成和一次性调用同形的 message。
 * 返回 null 表示「这个端点不吃流式」（调用方退回非流式）。
 */
async function tryStream({ config, body, signal, onDelta }) {
  const url = endpointOf(config.baseUrl);
  const timeout = config.timeoutMs > 0 ? config.timeoutMs : 120_000;

  let response;
  try {
    response = await postWithRetry({ url, body: { ...body, stream: true }, config, signal });
  } catch (error) {
    // 端点不认 stream（400 参数不合法 / 404 / 405）→ 退回非流式；其它错误（401/429…）照常抛
    if (error instanceof ApiError && [400, 404, 405, 501].includes(error.status)) return null;
    throw error;
  }

  const type = String(response.headers.get('content-type') || '');
  if (!response.body || type.includes('application/json')) {
    // 说了 stream 却回一个完整 JSON（有些网关就这么干）：直接当非流式结果用
    const json = await response.json().catch(() => null);
    const message = json?.choices?.[0]?.message;
    if (!message) return null;
    if (message.content) onDelta(String(message.content));
    return { message, usage: json?.usage, raw: json, finishReason: json?.choices?.[0]?.finish_reason ?? null };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  const toolCalls = [];
  let usage = null;
  let sawAny = false;
  let finishReason = null;

  // 空闲看门狗：多久没收到新字节才叫超时（长答复不该被总时长掐断）
  const watchdog = new AbortController();
  let timer = setTimeout(() => watchdog.abort(), timeout);
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => watchdog.abort(), timeout);
  };
  const onAbort = () => watchdog.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    for (;;) {
      const read = signal?.aborted ? { done: true, value: undefined } : await readWithAbort(reader, watchdog.signal);
      if (read.done) break;
      arm();
      sawAny = true;
      buffer += decoder.decode(read.value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith(':')) continue; // 心跳 / 注释
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let json;
        try {
          json = JSON.parse(payload);
        } catch {
          continue; // 半行被切开了，下一次循环会带着剩余部分重来
        }
        if (json.usage) usage = json.usage;
        const choice = json?.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const delta = choice.delta || choice.message || {};
        if (typeof delta.content === 'string' && delta.content) {
          content += delta.content;
          onDelta(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) accumulateToolCalls(toolCalls, delta.tool_calls);
      }
    }
  } catch (error) {
    if (signal?.aborted) throw new ApiError('已取消');
    if (watchdog.signal.aborted) throw new ApiError(`等模型超过 ${Math.round(timeout / 1000)} 秒没回`);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock?.();
    } catch {
      /* */
    }
  }

  if (!sawAny && !content && !toolCalls.length) return null; // 一个字节都没读到：退回非流式
  if (signal?.aborted) throw new ApiError('已取消');
  const message = { role: 'assistant', content };
  const cleaned = toolCalls.filter(Boolean);
  if (cleaned.length) message.tool_calls = cleaned;
  return { message, usage, finishReason };
}

/** 读到字节或看门狗叫停，谁先到算谁。 */
function readWithAbort(reader, abortSignal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new ApiError('已取消'));
    abortSignal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (value) => {
        abortSignal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        abortSignal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * 流式里的 tool_calls 是**碎片**：id/name 只在第一片、arguments 一片片拼。
 * 标准 OpenAI 带 `index`；有的网关不带，就按 id 或「最后一片」归位。
 */
function accumulateToolCalls(slots, parts) {
  for (const part of parts) {
    let slot = null;
    if (Number.isInteger(part?.index)) {
      slot = slots[part.index] ?? (slots[part.index] = newSlot());
    } else if (part?.id && !slots.some((item) => item && item.id === part.id)) {
      slot = newSlot();
      slots.push(slot);
    } else {
      slot = slots.length ? slots[slots.length - 1] : (slots[0] = newSlot());
    }
    if (part?.id) slot.id = String(part.id);
    const fn = part?.function || {};
    if (fn.name) slot.function.name += String(fn.name);
    if (fn.arguments) slot.function.arguments += String(fn.arguments);
    if (part?.type) slot.type = String(part.type);
  }
}

const newSlot = () => ({ id: '', type: 'function', function: { name: '', arguments: '' } });

/** 把 HTTP 错误翻成「下一步该改什么」。这两个错占 90%：key 不对、baseUrl 不对。 */
function explainHttpError(status, text, url) {
  const detail = String(text || '').slice(0, 400);
  if (status === 401 || status === 403) {
    // 401/403 不总是「key 不对」：厂商原文里往往已经写了真原因，别让通用那句把人带偏
    // （2026-11-20 用户连中两次：魔搭没绑阿里云、千帆型号过期，两次界面都说「API key 无效」）。
    const hint = vendorAuthHint(text);
    if (hint) return `${hint}（HTTP ${status}）\n${detail}`;
    return `API key 无效或没有权限（HTTP ${status}）。检查 \`SeeAct.exe config\` 里的 apiKey，或环境变量 SEEACT_API_KEY。\n${detail}`;
  }
  if (status === 404) {
    return `接口不存在（HTTP 404）：${url}\n多半是 baseUrl 写错了 —— DeepSeek 用 https://api.deepseek.com，不要带 /v1 或 /chat/completions。\n${detail}`;
  }
  if (status === 429) {
    return `请求太频繁或额度用完了（HTTP 429）。等一会再试，或检查账户余额。\n${detail}`;
  }
  if (status === 400) {
    const hint = vendorRequestBodyHint(text);
    const head = hint || '模型拒绝了这次请求（HTTP 400，多半是工具参数不合法、上下文太长，或这家接口不认推理等级）';
    return `${head}\n${detail}`;
  }
  return `模型服务返回 HTTP ${status}。\n${detail}`;
}

/**
 * 工具定义按「线上该有的形状」重写一遍：只留 `{type, function:{name, description, parameters}}`。
 *
 * 为什么（2026-11-24 现场）：`src\mcp\host.mjs` 给每个 MCP 工具挂了一个**内部**字段
 * `mcp: {server, tool, kind, mode}`（给自己派发/记 trace 看的）。以前整条定义原样发给上游，
 * 智谱 GLM 把它当成「MCP 工具定义」解析，要求 `mcp.server_label` 非空 →
 * 整轮 400 `tools[11].mcp.server_label:不得为空白`，界面上只剩一句「模型拒绝了这次请求」。
 * 各家对多余字段的容忍度不一样（DeepSeek 忽略、智谱校验），所以在出门这一处统一剥干净：
 * 模型只该看见标准的三项，别的字段一律不出门。
 */
function wireTools(tools) {
  return tools
    .filter((tool) => tool && typeof tool === 'object' && tool.function && typeof tool.function === 'object')
    .map((tool) => {
      const fn = tool.function;
      const out = {
        type: 'function',
        function: {
          name: String(fn.name || ''),
          description: String(fn.description || ''),
          parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
        },
      };
      return out;
    })
    .filter((tool) => tool.function.name);
}

/**
 * 400 的「厂商原文」→ 一句能照着做的话（认不出返回空串，退回通用那句）。
 */
function vendorRequestBodyHint(body) {
  const text = String(body || '');
  // 2026-11-24 魔搭：`/v1/models` 里挂着这个型号，但上游没挂 provider，聊天接口 400
  // `Model id : deepseek-ai/DeepSeek-V4.1-Flash , has no provider supported`。
  if (/has no provider supported/i.test(text)) {
    return '这家现在跑不了这个型号（名字在 /models 目录里，但上游没挂 provider）—— 在「设置 → 免费额度」给这家换一个型号，或点「获取模型」按真实清单重选';
  }
  if (/server_label/.test(text)) {
    return '这家要求工具定义符合它的 MCP 规范（tools[].mcp.server_label）—— 是 SeeAct 的工具清单带上了内部字段，升级到修好的版本；急着用就先在「AI 模型配置」里换一家';
  }
  return '';
}

/**
 * 401/403 的「厂商原文」→ 一句能照着做的话。只认已经实测见过的那几种，
 * 认不出就返回空串（调用方退回通用那句），不猜。
 */
function vendorAuthHint(body) {
  const text = String(body || '').toLowerCase();
  if (text.includes('bind your alibaba cloud account')) {
    return '魔搭（ModelScope）账号还没绑阿里云账号 —— 免费推理要求先绑定 + 实名（modelscope.cn → 账号设置 → 阿里云账号绑定）';
  }
  if (text.includes('invalid_model')
    || /model[^.]{0,60}(does not exist|not exist|not found|no access|not have access|未开通|不存在)/.test(text)) {
    return '型号名不对，或账号没开通这个型号 —— 照控制台（或「获取模型」列出来的）一字不差地填';
  }
  if (text.includes('insufficient_quota') || text.includes('余额不足')) {
    return '账户额度/余额不够，不是 key 的问题 —— 去控制台充值或换一家';
  }
  if (text.includes('account_overdue') || text.includes('overdue account')) {
    return '账户欠费/没有可用额度，不是 key 的问题 —— 去控制台看实名与余额（千帆欠费回 403 account_overdue）';
  }
  return '';
}
