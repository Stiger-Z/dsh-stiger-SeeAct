/**
 * products.mjs —— WorkBuddy 两个区的产品常量（0.82.0）。
 *
 * 为什么要按「区」分成两份：国内版与国际版**是两套上游**，登录态、模型目录、计费域都不同，
 * 一个 token 只在它那个区有效。区域由 token 自己的 `domain` 字段决定（登录后才知道），
 * 所以两边的账号可以同时在线、互相不覆盖。
 *
 * 与 `dsh-connect-workbuddy` / `dsh-xdpool` 的实测口径对齐（2026-11 这两份插件的注释里
 * 都记了同一组端点）：
 *   - 登录/续期/模型目录/计费都走**计费域**（国内 www.codebuddy.cn，国际 www.workbuddy.ai）；
 *   - 对话走**对话域**（国内 copilot.tencent.com，国际 www.workbuddy.ai）；
 *   - 平台标识固定 `workbuddy-ai`，产品码固定 `workbuddy`（CodeBuddy 是另一个产品码，别串）。
 */

/** 登录时的 platform 参数：WorkBuddy 自己的 app 用的就是它。 */
export const WB_PLATFORM = 'workbuddy-ai';

const BASE_PRODUCTS = {
  cn: {
    id: 'cn',
    label: 'WorkBuddy 国内版',
    // 计费域：登录、续期、模型目录、签到
    endpoint: 'https://www.codebuddy.cn',
    // 这一份 X-Domain 要跟 endpoint 对得上，否则网关按「域名不认识」拒
    domain: 'www.codebuddy.cn',
    // 对话域：与桌面端 App 自己的请求一致
    chatBase: 'https://copilot.tencent.com',
    productCode: 'workbuddy',
    userAgent: 'WorkBuddy/5.5.2 WorkBuddy/5.5.2 CLI/5.5.2',
    checkin: true,
  },
  intl: {
    id: 'intl',
    label: 'WorkBuddy 国际版',
    endpoint: 'https://www.workbuddy.ai',
    domain: 'www.workbuddy.ai',
    chatBase: 'https://www.workbuddy.ai',
    productCode: 'workbuddy',
    userAgent: 'WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2',
    // 海外区没有签到（上游自己就没有这个入口）
    checkin: false,
  },
};

export const WB_REGION_IDS = ['cn', 'intl'];

/**
 * 域名的逃生口（真需求，不是测试专用）：少数公司网络按 TLS SNI 过滤
 * `copilot.tencent.com` / `codebuddy.cn`，但 HTTP 代理能出网。设这两个环境变量
 * 就把请求改道到自己的网关，四条链路（登录、目录、对话、签到）一起走，
 * 别只改一条 —— 半套改道比不改更容易出现"登录成功、聊天 401"。
 */
function withOverrides(product) {
  const cloud = String(process.env.SEEACT_WB_CLOUD_ENDPOINT || '').trim().replace(/\/+$/, '');
  const chat = String(process.env.SEEACT_WB_CHAT_ENDPOINT || '').trim().replace(/\/+$/, '');
  if (!cloud && !chat) return product;
  return {
    ...product,
    ...(cloud ? { endpoint: cloud, domain: new URL(cloud).host } : {}),
    ...(chat ? { chatBase: chat } : {}),
  };
}

/** 拿一个区的常量；认不出就退回国内版（绝大多数用户是这个区）。 */
export function productOf(region) {
  return withOverrides(BASE_PRODUCTS[region] || BASE_PRODUCTS.cn);
}

/**
 * token 的 `domain` 属于哪个区。
 *
 * 判据来自上游：`workbuddy.ai` / `codebuddy.ai` 是国际版，其余（codebuddy.cn 等）是国内版。
 * 用**后缀匹配**而不是 includes —— 域名里可能出现 `notworkbuddy.ai` 这种恶意/杂域名。
 */
export function regionOfDomain(domain) {
  const text = String(domain || '').trim().toLowerCase();
  if (/(^|\.)(workbuddy|codebuddy)\.ai$/.test(text)) return 'intl';
  return 'cn';
}
