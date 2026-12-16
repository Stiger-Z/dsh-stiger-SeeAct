/**
 * sources.mjs —— 「免费额度」里能填 key 的那些官方免费 API（0.82.0）。
 *
 * 口径（照 0.81.0 的 PRESETS 一脉）：
 *   ① 全部是**官方**的 OpenAI 兼容地址，不抄接口、不伪装客户端 —— 这一档是产品能公开卖的；
 *   ② `models` 只是**免费档里值得先试的型号**，不是权威清单；点「获取模型」问接口才知道真实清单；
 *   ③ `freeNote` 写清「凭什么免费」（每天多少次 / 哪个型号免费 / 有免费额度），别让人以为全免费；
 *   ④ 想接清单外的（OpenRouter、自建网关）走正常「AI 模型配置」，不往这里塞 —— 这一页只放"开箱能白嫖的"。
 *
 * 新增一家：id / label / baseUrl / models / keyPage / freeNote 六项齐全；`model` 由 models[0] 补。
 */
export const FREE_SOURCES = [
  {
    id: 'zhipu',
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-4.5-flash', 'glm-4.5-air'],
    keyPage: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    freeNote: 'GLM-4.5-Flash 长期免费；Air 有免费额度',
  },
  {
    id: 'modelscope',
    label: '魔搭 ModelScope',
    baseUrl: 'https://api-inference.modelscope.cn/v1',
    // 2026-11-20 实测：`deepseek-ai/DeepSeek-V4-Flash` 这个名字已经不在 /v1/models 里了（只有带日期的
    // `-0731` 和 `V4.1-Flash`），换成一个真在清单里的；`Qwen/Qwen3.8-27B` 仍在。
    // 2026-11-24 实测：**目录里有 ≠ 跑得动** —— `/v1/models` 列出 38 个，但 `deepseek-ai/DeepSeek-V4.1-Flash`
    // （不带日期）、`-V4-Flash-0731`、`-V4-Pro` 聊天接口一律 400 `has no provider supported`；
    // 真能出字的是 `Qwen/Qwen3.8-27B`（3.1 s）、`Qwen/Qwen3.8-Flash-Next`（0.9 s）、
    // `deepseek-ai/DeepSeek-V4.1-Flash-1017`（0.6 s）。所以这里只放实测能跑的，别放"目录里看着有"的。
    models: ['Qwen/Qwen3.8-27B', 'Qwen/Qwen3.8-Flash-Next', 'deepseek-ai/DeepSeek-V4.1-Flash-1017'],
    keyPage: 'https://modelscope.cn/my/myaccesstoken',
    freeNote: '每天约 2000 次免费调用（单个模型另有上限；账号要先绑阿里云 + 实名）',
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: ['Qwen/Qwen3.8-27B', 'deepseek-ai/DeepSeek-V4-Flash'],
    keyPage: 'https://cloud.siliconflow.cn/account/ak',
    freeNote: '部分开源模型有免费额度（按控制台为准）',
  },
  {
    // 2026-11-19 实测（用户先报 11200 AppIdNoAuthError）：讯飞的 key 现在分两套 —— 老星火是
    // 「APIPassword + spark-api-open.xf-yun.com/v1」，星辰 MaaS 是「ak- 开头的 API Key + maas-api」。
    // 两套互不通用：ak- key 打老地址一律 500/11200。官方文档也写了新地址就是 maas-api…/v2。
    id: 'spark',
    label: '讯飞星火',
    baseUrl: 'https://maas-api.cn-huabei-1.xf-yun.com/v2',
    models: ['spark-x2.5-1.7b', 'spark-x2.6-4b'],
    keyPage: 'https://maas.xfyun.cn/',
    freeNote: '星辰 MaaS 的 ak- key；现在 0 元/百万 tokens，额度以控制台为准',
  },
  {
    // 2026-11-20 实测（用户「百度呢？」）：老名字 ernie-4.5-turbo-128k / ernie-speed-128k 在千帆 /v2/models
    // 里已经没有了，聊天一律回 401 invalid_model「does not exist or you do not have access」——
    // key 本身是好的（同一把 key 拉得到 31 个型号）。换成 5.x 的真名（ernie-5.5-flash-preview / ernie-5.1）后 200。
    // 同一账号当天稍后又回 403 account_overdue（欠费/没额度）；能列型号 ≠ 能聊天，报错照原文说。
    id: 'qianfan',
    label: '百度千帆',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    models: ['ernie-5.5-flash-preview', 'ernie-5.1'],
    keyPage: 'https://console.bce.baidu.com/qianfan/ais/console/applicationConsole/application',
    freeNote: '有免费额度（以千帆控制台为准；旧 4.5 / 速度版型号已下线）',
  },
  {
    // 2026-11-19 实测（用户报「混元报错」，界面回 401 invalid_api_key）：TokenHub 控制台发的 key 打
    // 老端点 api.hunyuan.cloud.tencent.com 一定 401 —— 那边的 key 页在 /hunyuan/start；TokenHub 的
    // key 只认 https://tokenhub.tencentmaas.com/v1，型号也换了名（hunyuan-lite → hy4-flash / hy3）。
    id: 'hunyuan',
    label: '腾讯混元',
    baseUrl: 'https://tokenhub.tencentmaas.com/v1',
    models: ['hy4-flash', 'hy3'],
    keyPage: 'https://console.cloud.tencent.com/tokenhub',
    freeNote: 'TokenHub 接入；型号 hy4-flash / hy3，额度以控制台为准',
  },
  {
    id: 'gemini',
    label: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: ['gemini-2.5-flash'],
    keyPage: 'https://aistudio.google.com/apikey',
    freeNote: '免费档有每日额度；国内直连要代理',
  },
  {
    id: 'groq',
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    models: ['openai/gpt-oss-20b', 'qwen/qwen3-32b'],
    keyPage: 'https://console.groq.com/keys',
    freeNote: '有免费额度、出字快；国内直连要代理',
  },
];

/** `model` 字段：老界面/老脚本读它，取第一个型号补上，别让它变 undefined。 */
for (const source of FREE_SOURCES) {
  if (source.model === undefined) source.model = source.models[0] ?? '';
}

/**
 * 推理档位声明（2026-11-27）：这 8 家官方免费接口对 `reasoning_effort` 的叫法/是否受理各不相同
 * （智谱认 `thinking`、Gemini 只收 low/medium/high、Groq 的 gpt-oss 收 low/medium/high……），
 * **拿不准就不发**：`efforts: []` = 这一家不显示档位行、请求里也不带这个字段，
 * 省掉以前「先 400、再删字段重试」的那一次往返。确认某家支持后，在它那一项里写
 * `reasoning: { efforts: ['low','high','max'], defaultEffort: 'high' }` 即可（菜单会立刻按它列）。
 */
for (const source of FREE_SOURCES) {
  if (!source.reasoning) source.reasoning = { efforts: [], field: 'none' };
}

export const FREE_SOURCE_IDS = FREE_SOURCES.map((source) => source.id);

export function findFreeSource(id) {
  return FREE_SOURCES.find((source) => source.id === id);
}
