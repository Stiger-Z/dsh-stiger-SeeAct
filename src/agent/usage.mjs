/**
 * 见行 0.64.0 — 用量与费用（agent 费用）。
 *
 * 来源是 DSH 插件 `@dougen/dsh-deepseek-usage` 0.20.0（MIT）的三块能力：
 *   ① 价目快照与峰谷判定（逐字移植进 `pricing.mjs`）；
 *   ② 把各家 OpenAI 兼容响应里的 usage 归一成同一组字段；
 *   ③ 按 baseUrl 认供应商，给 DeepSeek / Kimi / 智谱 / OpenRouter 查一次余额。
 *
 * 见行不是 Cordis 宿主，**装不了那个侧边栏插件**（它要 DSH 的 Web UI 与凭据服务）。
 * 这里做的是把它的「用量/费用」内核接进见行自己的 agent 循环与聊天界面：
 *   · 每次调模型后累计 token、按公开价目算 estimated cost；
 *   · 界面顶栏显示「¥0.0031 · 3.4k tok」，点开看明细与余额；
 *   · 价目表里没有的模型/网关一律 known=false —— 只显示 token，不编一个与账单无关的金额。
 *
 * 三条口径（与插件一致，别改坏）：
 *   · **只按 provider + 模型 id 精确查表**，不做家族猜测（第三方路由上的同名 deepseek-* 不套官方价）；
 *   · DeepSeek 峰谷按北京时间、工作日 9–12 / 14–18、法定节假日全天空闲；
 *   · 费用是**估算**：按公开价目算，实际以账单为准；余额接口只有部分厂商有。
 */
import { quoteAt } from './pricing.mjs';

const MILLION = 1_000_000;

/** 一次调用 / 一段会话的用量账本；字段都是整数 token（cost 是金额）。 */
export function emptyTotals() {
  return { input: 0, output: 0, cacheHit: 0, cacheMiss: 0, total: 0, calls: 0, cost: 0, unknownCosts: 0, currency: null };
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * 把各家响应里的 usage 归一。
 *
 * 认三种写法：
 *   · OpenAI / DeepSeek：prompt_tokens / completion_tokens / total_tokens；
 *   · 缓存命中：DeepSeek 的 prompt_cache_hit_tokens / miss，或
 *     OpenAI 的 prompt_tokens_details.cached_tokens（Anthropic 兼容层的 cache_read_input_tokens 也认）；
 *   · 一些网关只给 input_tokens / output_tokens。
 *
 * `cacheMiss` 在只有 input 与 cacheHit 时按 `input - cacheHit` 补出来 —— 计费时
 * 「命中缓存的那部分」和「没命中的」单价不同，不能把 input 全按一个价算。
 */
export function normalizeUsage(raw) {
  const usage = raw && typeof raw === 'object' ? raw : {};
  const input = num(usage.prompt_tokens ?? usage.input_tokens);
  const output = num(usage.completion_tokens ?? usage.output_tokens);
  const total = num(usage.total_tokens) || input + output;
  const cacheHit = num(
    usage.prompt_cache_hit_tokens
      ?? usage.cache_read_input_tokens
      ?? usage.prompt_tokens_details?.cached_tokens
      ?? usage.input_tokens_details?.cached_tokens,
  );
  const cacheMiss = num(usage.prompt_cache_miss_tokens)
    || Math.max(0, input - cacheHit);
  return { input, output, cacheHit, cacheMiss, total };
}

/**
 * baseUrl → 价目表里的 provider id（认不出返回 ''）。
 *
 * 只认官方端点或明确哪一家的域名；中转站 / 自建网关 / 本地服务一律认不出 ——
 * 它们可以起任意名字、指向任意上游，按名字猜价会算出一个与账单无关的数字。
 */
export function providerForBaseUrl(baseUrl) {
  let host = '';
  try {
    host = new URL(String(baseUrl || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
  if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek';
  if (host.includes('moonshot')) return 'moonshotai';
  if (host === 'api.z.ai' || host === 'z.ai' || host.includes('bigmodel.cn')) return 'zai';
  if (host.includes('minimax')) {
    return host.includes('minimaxi.com') || host.endsWith('.minimax.cn') || host === 'minimax.cn'
      ? 'minimax-cn'
      : 'minimax';
  }
  if (host.includes('openrouter.ai')) return 'openrouter';
  return '';
}

/**
 * 当前模型的单价（每百万 tokens，币种见返回的 currency）。
 *
 * `known:false` = 这个 baseUrl/模型没有价目快照：调用方只显示 token，不显示金额。
 * `window` 为 'peak' / 'idle' / null（全天一价）；`next` 是下一次峰谷翻转。
 */
export function quoteNow({ baseUrl, model, at = Date.now() } = {}) {
  const provider = providerForBaseUrl(baseUrl);
  const q = quoteAt(String(model || ''), Number.isFinite(at) ? at : Date.now(), provider);
  if (!q.known) {
    return {
      known: false,
      provider: provider || '',
      requested: String(model || ''),
      model: null,
      currency: null,
      window: null,
      next: null,
      price: null,
      reason: provider
        ? '这个模型不在价目快照里'
        : '这个接口不是已知的官方端点（中转 / 自建 / 本地），不按模型名猜价',
    };
  }
  return {
    known: true,
    provider,
    requested: q.requested,
    model: q.model,
    currency: q.currency || 'CNY',
    window: q.window ?? null,
    next: q.next ?? null,
    price: { input: q.input, cacheRead: q.cacheRead, cacheWrite: q.cacheWrite, output: q.output },
  };
}

/**
 * 按当前单价算一次调用的预计费用。
 *
 * 命中缓存的那部分按 cacheRead 计（没给 cacheRead 就按 input 原价），其余输入按 input，
 * 输出按 output。`known:false` 返回 null —— 不知道就是不知道。
 */
export function costOf(quote, turn) {
  if (!quote || quote.known !== true || !quote.price) return null;
  const price = quote.price;
  const cached = num(turn?.cacheHit);
  const miss = num(turn?.cacheMiss) || Math.max(0, num(turn?.input) - cached);
  // 单价不能走 num()：它是「正整数 token」的归一，会把 0.04 这种单价四舍五入成 0。
  const inputPrice = Number(price.input) || 0;
  const cachePrice = price.cacheRead == null ? inputPrice : (Number(price.cacheRead) || 0);
  const outputPrice = Number(price.output) || 0;
  const inputCost = (miss * inputPrice + cached * cachePrice) / MILLION;
  const outputCost = num(turn?.output) * outputPrice / MILLION;
  const cost = inputCost + outputCost;
  return Number.isFinite(cost) ? cost : null;
}

/** 把一次调用累进账本（会改 totals，返回同一对象）。 */
export function addTurn(totals, turn, cost, currency) {
  const dst = totals || emptyTotals();
  dst.input += num(turn?.input);
  dst.output += num(turn?.output);
  dst.cacheHit += num(turn?.cacheHit);
  dst.cacheMiss += num(turn?.cacheMiss);
  dst.total += num(turn?.total) || (num(turn?.input) + num(turn?.output));
  dst.calls += 1;
  if (typeof cost === 'number' && Number.isFinite(cost)) dst.cost += cost;
  else dst.unknownCosts += 1;
  if (typeof currency === 'string' && currency) dst.currency = currency;
  return dst;
}

const BALANCE_PATHS = {
  deepseek: '/user/balance',
  moonshotai: '/v1/users/me/balance',
  zai: '/api/biz/account/query-customer-account-report',
  openrouter: '/api/v1/key',
};

function balanceBase(provider, baseUrl) {
  const raw = String(baseUrl || '').trim().replace(/\/+$/, '');
  let host = '';
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    host = '';
  }
  if (provider === 'deepseek') return 'https://api.deepseek.com';
  if (provider === 'moonshotai') return host.includes('moonshot.cn') ? 'https://api.moonshot.cn' : 'https://api.moonshot.ai';
  if (provider === 'zai') return host.includes('bigmodel.cn') ? 'https://open.bigmodel.cn' : 'https://api.z.ai';
  if (provider === 'openrouter') return 'https://openrouter.ai';
  return raw;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function finiteOrNull(value) {
  // null / undefined / 空串都是「字段没给」，不能当 0 —— OpenRouter 的 limit_remaining
  // 为 null 表示「这个 Key 没限额」，当成 0 会显示「余额 0」。
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseBalance(provider, body) {
  if (!body || typeof body !== 'object') {
    return { supported: true, provider, ok: false, error: '余额接口回了不是 JSON 的东西' };
  }
  if (provider === 'deepseek') {
    const info = Array.isArray(body.balance_infos) ? body.balance_infos[0] : null;
    const total = finiteOrNull(info?.total_balance);
    if (total === null) return { supported: true, provider, ok: false, error: '余额接口里没有 total_balance' };
    return {
      supported: true,
      provider,
      ok: true,
      currency: String(info?.currency || 'CNY'),
      total,
      isAvailable: body.is_available !== false,
      source: 'deepseek /user/balance',
    };
  }
  if (provider === 'moonshotai') {
    const data = body.data || {};
    const total = finiteOrNull(data.available_balance);
    if (total === null) return { supported: true, provider, ok: false, error: '余额接口里没有 available_balance' };
    return { supported: true, provider, ok: true, currency: 'CNY', total, isAvailable: true, source: 'moonshot /v1/users/me/balance' };
  }
  if (provider === 'zai') {
    const data = body.data || {};
    const total = finiteOrNull(data.availableBalance ?? data.balance);
    if (total === null) return { supported: true, provider, ok: false, error: '余额接口里没有 availableBalance' };
    return { supported: true, provider, ok: true, currency: 'CNY', total, isAvailable: true, source: 'zai account report' };
  }
  if (provider === 'openrouter') {
    const data = body.data || {};
    const remaining = finiteOrNull(data.limit_remaining);
    if (remaining === null) {
      // 单 Key 没有限额：调用方再查一次 credits（那个接口要 management key）。
      return { supported: true, provider, ok: true, currency: 'USD', total: null, unlimited: true, source: 'openrouter /api/v1/key' };
    }
    return { supported: true, provider, ok: true, currency: 'USD', total: remaining, isAvailable: true, source: 'openrouter /api/v1/key' };
  }
  return { supported: true, provider, ok: false, error: '这家没有余额接口' };
}

/**
 * 查一次账户余额。只支持有公开「用 API Key 查余额」接口的四家：
 * DeepSeek、Moonshot/Kimi、智谱 Z.ai、OpenRouter。
 *
 * 其它端点（OpenAI、Gemini、本地模型、中转站）返回 `supported:false` ——
 * 界面上只显示「这家没有余额接口」，不假装查过。订阅制（Kimi Coding / MiniMax /
 * Claude Code / Codex）也不在这一版：它们要 OAuth 令牌或订阅专用接口。
 */
export async function balanceFor({ baseUrl, apiKey, fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const key = String(apiKey || '').trim();
  const provider = providerForBaseUrl(baseUrl);
  if (!provider) {
    return { supported: false, provider: '', ok: false, reason: '这个接口不是已知的官方端点，没有公开的余额接口' };
  }
  if (!BALANCE_PATHS[provider]) {
    return { supported: false, provider, ok: false, reason: '这家没有「用 API Key 查余额」的接口' };
  }
  if (!key) return { supported: true, provider, ok: false, error: '没配 API key' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 10_000));
  const base = balanceBase(provider, baseUrl);
  const url = `${base}${BALANCE_PATHS[provider]}`;
  const headers = { accept: 'application/json' };
  if (provider === 'zai' && base.includes('bigmodel.cn')) headers.authorization = key;
  else headers.authorization = `Bearer ${key}`;

  try {
    const response = await fetchImpl(url, { headers, signal: controller.signal });
    const text = await response.text();
    if (!response.ok) {
      return {
        supported: true,
        provider,
        ok: false,
        error: `HTTP ${response.status}`,
        detail: String(text || '').slice(0, 200),
      };
    }
    const parsed = parseBalance(provider, parseJson(text));
    // OpenRouter 的单 Key 没限额时再查账户 credits（普通 Key 会 403，失败就照实报）。
    if (provider === 'openrouter' && parsed.ok && parsed.unlimited) {
      try {
        const second = await fetchImpl('https://openrouter.ai/api/v1/credits', { headers, signal: controller.signal });
        const body = parseJson(await second.text());
        const credits = body?.data || {};
        const total = finiteOrNull(credits.total_credits);
        const used = finiteOrNull(credits.total_usage);
        if (second.ok && total !== null) {
          return {
            supported: true,
            provider,
            ok: true,
            currency: 'USD',
            total: total - (used || 0),
            isAvailable: true,
            source: 'openrouter /api/v1/credits',
          };
        }
      } catch {
        /* 回落失败就保留「无限额」那条 */
      }
    }
    return parsed;
  } catch (error) {
    const reason = error?.name === 'AbortError' ? `超过 ${Math.round(timeoutMs / 1000)} 秒没回` : String(error?.message ?? error);
    return { supported: true, provider, ok: false, error: reason };
  } finally {
    clearTimeout(timer);
  }
}
