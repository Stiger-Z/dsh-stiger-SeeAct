/**
 * http-json.mjs —— 插件侧本机 HTTP 数据面共用的 JSON 响应（F2 顶层模块归并）。
 *
 * 版本卡 / 审批卡 / 知识包设置页原本各写一份 `writeJson`（版本卡与审批卡逐字相同，
 * 知识包那份只多了「连接已断开不抛」的护栏）。这里只收拢「序列化 → no-store 头 → 写出」
 * 这一段传输细节；路由、鉴权、错误码与文案仍由各数据面自己决定 —— **数据面刻意不复用**。
 */

/** 统一的 JSON 响应（no-store：卡片 / 设置页每次轮询都要新结果）。 */
export function writeJson(response, status, payload, { fallback, guard = false } = {}) {
  let body;
  try {
    body = JSON.stringify(payload);
  } catch {
    body = JSON.stringify(fallback ?? { ok: false, problem: 'unknown', message: '结果序列化失败' });
  }
  const buffer = Buffer.from(body, 'utf8');
  const write = () => {
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': buffer.length,
      'x-content-type-options': 'nosniff',
    });
    response.end(buffer);
  };
  if (guard) {
    try {
      write();
    } catch {
      /* 连接已断开 */
    }
    return;
  }
  write();
}
