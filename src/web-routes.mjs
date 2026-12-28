/**
 * web-routes.mjs —— 「等 webServer 就绪再挂路由」的共同样板（F2 顶层模块归并）。
 *
 * 插件 apply 时宿主 `webServer` 可能还没就绪：版本卡 / 审批卡 / 审阅面各自写过一份
 * `ctx.inject(['webServer'], …)` + cordis fiber 形态兼容 + 注销器的代码（版本卡与审批卡
 * 逐字相同）。这里只收拢「等注入 → 调 mount(webCtx) → 拿注销器」这一段；
 * 挂哪些路由、注册失败怎么记账、拿不到服务时退到什么，仍由各调用方决定。
 */

/**
 * 等 `webServer` 注入后调用 `mount(webCtx)`。
 *
 * @param {object} ctx 插件上下文（可能有 `inject`）
 * @param {(webCtx: object) => (Function|null)} mount 挂路由；拿不到服务 / 注册失败回 null
 * @param {{log?: Function, label?: string}} [options]
 * @returns {Function|null} 注销器；未能经注入挂载时回 null（调用方决定是否当场挂一次）
 */
export function mountOnWebServer(ctx, mount, { log = () => {}, label = 'webServer routes' } = {}) {
  if (typeof ctx?.inject !== 'function') return null;
  let disposeRoutes = null;
  let fiber = null;
  try {
    fiber = ctx.inject(['webServer'], (webCtx) => {
      disposeRoutes = mount(webCtx);
      if (disposeRoutes !== null && typeof webCtx.effect === 'function') {
        try {
          webCtx.effect(() => disposeRoutes);
        } catch {
          /* 注销不了就留给进程退出 */
        }
      }
    });
  } catch (error) {
    log(`inject webServer failed (${label}): ${error instanceof Error ? error.message : String(error)}`);
  }
  // cordis 的 ctx.inject 返回的是 **fiber**（thenable + dispose()），不是函数；两种形状都认，
  // 否则真机上拿不到注销器（见 tools\test-version.mjs 的 V18）。
  const stopInject =
    typeof fiber === 'function'
      ? fiber
      : fiber !== null && typeof fiber === 'object' && typeof fiber.dispose === 'function'
        ? () => fiber.dispose()
        : null;
  if (stopInject === null && disposeRoutes === null) return null;
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    try {
      stopInject?.();
    } catch {
      /* 已经停了 */
    }
    try {
      disposeRoutes?.();
    } catch {
      /* 已经没了 */
    }
  };
}
