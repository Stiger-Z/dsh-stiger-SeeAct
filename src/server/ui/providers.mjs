/**
 * 模型服务商预设与「获取模型」小工具（2026-12-28 从 `src\server\ui-server.mjs` 拆出，行为逐字不变）。
 * PRESETS 仍由 `ui-server.mjs` 转出口（老调用方不变）；这里只有静态预设与网络小函数。
 */
/**
 * 常见端点预设 —— **清一色 OpenAI 兼容**（0.34.0 起 20 条）。
 *
 * 三条规矩：
 *   ① `baseUrl` 必须能直接给 OpenAI SDK 用（不要带 `/chat/completions`，也别让人自己补 `/v1`）；
 *   ② `models` 只是**常用示例**，不是权威清单 —— 型号换得快（2026 年就换过几轮），真正的清单靠
 *      设置页「获取模型」问接口要；型号写错时选择器会提示「不在这个接口的清单里」，不会静默失败；
 *   ③ 本地服务（Ollama / LM Studio / vLLM）不填 models：装了哪个模型只有问它自己才知道。
 * 新增一家：name / baseUrl / models / note 四项齐全；`model` 保留给老客户端（取 models[0]）。
 */
export const PRESETS = [
  { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-chat'], note: '官方；key 在 platform.deepseek.com' },
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-5-mini', 'gpt-4.1-mini', 'gpt-4o-mini'], note: '国外网络；国内直连常超时，自备代理' },
  { name: '通义千问（百炼）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-plus', 'qwen-max', 'qwen-turbo'], note: '阿里云百炼；key 在 bailian.console.aliyun.com' },
  { name: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-k2.5', 'kimi-k2-thinking', 'kimi-k2.7-code'], note: 'key 在 platform.moonshot.cn' },
  { name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-4.5', 'glm-4.5-air', 'glm-4.5-flash'], note: 'key 在 open.bigmodel.cn' },
  { name: '火山方舟（豆包）', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', models: ['doubao-seed-2-1-pro-260915'], note: '模型 ID / 接入点以方舟控制台为准' },
  // 2026-11-20 实测：千帆 /v2/models 里已经没有 ernie-4.5-turbo-128k / ernie-speed-128k，聊天回
  // 401 invalid_model；真名是 5.x（ernie-5.5-flash-preview / ernie-5.1，同一把 key 都 200）。
  { name: '百度千帆（文心）', baseUrl: 'https://qianfan.baidubce.com/v2', models: ['ernie-5.5-flash-preview', 'ernie-5.1'], note: '模型名以千帆控制台为准' },
  // 2026-11-19 实测：TokenHub 发的 key（sk- 51 位）打到老端点 api.hunyuan.cloud.tencent.com 一律 401
  // invalid_api_key，老型号名 hunyuan-lite / hunyuan-turbos-latest 在 TokenHub 上也是 400「不存在」；
  // 换成 TokenHub 的 baseUrl + hy4-flash / hy3 真回 200。老平台发的 key 仍旧只认老端点 —— 所以 note 写清两条路。
  { name: '腾讯混元', baseUrl: 'https://tokenhub.tencentmaas.com/v1', models: ['hy4-flash', 'hy4', 'hy3'], note: 'TokenHub（新控制台）的 key 用这个；老混元平台的 key 走 api.hunyuan.cloud.tencent.com/v1' },
  // 2026-11-19 实测：星辰 MaaS 的 ak- key 打 spark-api-open 老地址只会 500/11200；MaaS 地址 + 型号 spark-x2.5-1.7b 才通。
  { name: '讯飞星火', baseUrl: 'https://maas-api.cn-huabei-1.xf-yun.com/v2', models: ['spark-x2.5-1.7b', 'spark-x2.6-4b'], note: '星辰 MaaS 的 ak- key；老星火平台的 APIPassword 走 spark-api-open.xf-yun.com/v1' },
  // 2026-11-19 核对：MiniMax-Text-01 是早期的型号，官网模型列表现在给的是 M3.1 Flash / M2.7 —— 换成当前的。
  { name: 'MiniMax', baseUrl: 'https://api.minimax.chat/v1', models: ['MiniMax-M3.1-Flash', 'MiniMax-M2.7'], note: '型号以控制台模型列表为准；海外站把地址换成 api.minimax.io/v1' },
  { name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V4-Flash', 'zai-org/GLM-5.3', 'moonshotai/Kimi-K2.7-Code', 'Qwen/Qwen3.8-27B'], note: '一个 key 调多家的开源模型' },
  { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', models: ['openrouter/auto'], note: '一个 key 通上百家（含国外闭源模型）' },
  { name: 'Gemini（Google）', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', models: ['gemini-2.5-flash', 'gemini-2.5-pro'], note: 'Google 的 OpenAI 兼容层；国内要代理' },
  { name: 'Grok（xAI）', baseUrl: 'https://api.x.ai/v1', models: ['grok-4.7'], note: '国内要代理' },
  { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', models: ['openai/gpt-oss-20b', 'qwen/qwen3-32b'], note: '出字极快，有免费额度；国内要代理' },
  { name: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', models: ['mistral-large-latest', 'ministral-8b-latest'], note: '' },
  { name: 'Ollama（本地）', baseUrl: 'http://127.0.0.1:11434/v1', models: ['qwen2.5:7b', 'llama3.2:3b', 'deepseek-r1:7b'], note: '本机跑，不用 key（key 随便填 ollama）' },
  { name: 'LM Studio（本地）', baseUrl: 'http://127.0.0.1:1234/v1', models: [], note: '先在 LM Studio 里加载模型，再点「获取模型」拿名字' },
  { name: 'vLLM / 自建网关', baseUrl: 'http://127.0.0.1:8000/v1', models: [], note: '任何 OpenAI 兼容服务；模型名点「获取模型」现取' },
];

// `model` 是老界面/老脚本读的字段（0.26.0–0.33.0），由 models[0] 补上，别让它变 undefined。
for (const preset of PRESETS) {
  if (preset.model === undefined) preset.model = preset.models[0] ?? '';
}

/**
 * 这一下动作叫什么（0.97.0，只给诊断分类用，不影响执行）。
 *
 * 为什么要有：`tool_result` 只带工具名（`act` / `see` / `mcp__erp__x`），而「慢在点、还是慢在看屏」
 * 恰恰要看动作名（click / shot / wait…）；动作名在调用参数里（`action`，browser 通道叫 `method`），
 * 所以 `tool_call` 时先记下、`tool_result` 时配一对。
 */
export function actionOf(args) {
  if (!args || typeof args !== 'object') return '';
  const action = args.action ?? args.method ?? '';
  return typeof action === 'string' ? action.trim() : '';
}

/**
 * 把服务商的错误报文压成「一句人话」。
 *
 * 为什么要有（0.27.0）：DeepSeek 的 401 真报文是 `{"error":{"message":"Authentication Fails (governor)
 * (request id: e75e…)","type":"authentication_error",…}}` —— 直接贴出去有 200 字、还带着 request id，
 * 客户只看到一堵墙。这里取 JSON 里的 `error.message` / `message` / `code`，剥掉 request id 这层噪音，
 * 再截到一句能读的长度；解析不出结构就当纯文本压一行。
 */
export function providerSaid(raw) {
  const collapsed = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  let said = collapsed;
  try {
    const data = JSON.parse(collapsed);
    const inner = data?.error;
    const pick = typeof inner === 'string' ? inner
      : inner?.message || inner?.code || data?.message || data?.detail || data?.code;
    if (typeof pick === 'string' && pick.trim()) said = pick.trim();
  } catch { /* 不是 JSON 就照纯文本压一行 */ }
  // `(request id: …)` 有时闭合、有时被服务商自己截断，所以括号后面的 ) 是可选的。
  said = said
    .replace(/\s*\((?:request[ _]?id|trace[ _]?id)[^)]*\)?/gi, '')
    .replace(/\s*\(governor\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[\s(]+$/, '')
    .trim();
  return said.length > 60 ? `${said.slice(0, 60)}…` : said;
}

/**
 * 问服务商要模型列表（0.26.0 设置页的「获取模型」）。
 *
 * 为什么放服务端：① 浏览器直连会被 CORS 拦；② key 在本地文件里，不该为了列个模型把它甩进页面。
 * 只认 http/https，10 秒不回就放弃 —— 列模型是顺手的功能，不该让人等。
 */
export async function fetchModelIds({ baseUrl, apiKey }) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('先填 AI 接口地址');
  if (!/^https?:\/\//i.test(base)) throw new Error('接口地址要以 http:// 或 https:// 开头');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const headers = { accept: 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    let response;
    try {
      response = await fetch(`${base}/models`, { headers, signal: controller.signal });
    } catch (error) {
      // 只有「请求根本没发出去」的错会走到这里（DNS / 拒连 / 证书 / 代理）。
      // Node 的原话是 `fetch failed`，对客户毫无信息量 —— 翻译成人话，并带上真正的原因。
      if (controller.signal.aborted) throw new Error('等模型列表超过 10 秒没回');
      const detail = error?.cause?.code || error?.cause?.message || error?.message || '网络错误';
      throw new Error(`连不上这个接口地址（${detail}）—— 检查地址对不对、网络和代理通不通`);
    }
    const text = await response.text();
    if (!response.ok) {
      const detail = providerSaid(text);
      // 界面文案规矩（docs\设计规范.md 的「文案与语气」一节）：先说是哪种问题，再给下一步；
      // 服务商那句话只放最后、只留一句，不许把整段 JSON 当正文（0.27.0 实测真报文有 200 字）。
      if (response.status === 401 || response.status === 403) {
        const hint = apiKey
          ? '这个 key 服务商不认（可能填错、过期，或者这个地址不归这个 key 用）'
          : '还没配 key —— 先把 key 填上，或者去服务商后台确认这个 key 还有效';
        throw new Error(`${hint}${detail ? `（服务商说：${detail}）` : ''}`);
      }
      if (response.status === 404) {
        throw new Error(`这个地址下没有模型列表（404）—— 多半是末尾少了或多了 /v1，照服务商文档对一下${detail ? `（服务商说：${detail}）` : ''}`);
      }
      if (response.status === 429) {
        throw new Error(`被服务商限流了（429）—— 等一会儿再点，或去后台看看额度${detail ? `（服务商说：${detail}）` : ''}`);
      }
      throw new Error(`服务商回了 ${response.status}${detail ? `：${detail}` : ''}`);
    }
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('服务商回的不是 JSON（这个地址可能不是 OpenAI 兼容端点）');
    }
    const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    const ids = rows.map((row) => (row && (row.id || row.model || row.name)) || '').filter(Boolean).map(String);
    return { baseUrl: base, models: [...new Set(ids)] };
  } catch (error) {
    if (controller.signal.aborted) throw new Error('等模型列表超过 10 秒没回');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
