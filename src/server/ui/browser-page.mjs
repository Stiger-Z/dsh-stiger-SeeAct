/**
 * 浏览器页引用（2026-12-28 从 `src\server\ui-server.mjs` 闭包拆出，行为逐字不变）。
 *
 * 输入框里 `@` → 「当前浏览器页」把这一页读成一段文字插进框里；只调 browser 工具的现成动作
 * （context / shot），不新增执行核能力。直接调 runBrowser 拿完整 meta；
 * 第一次调用先 attach —— 只接管已经在跑的浏览器，不新开浏览器。
 */
import { createState as createExecState } from '../../core/exec.mjs';
import { createHost } from '../../core/host.mjs';
import { runBrowser } from '../../core/run-browser.mjs';
import { json, readJson } from './http.mjs';

export function createBrowserPage({ runSettings = () => ({}) } = {}) {
  /* ---------------- 浏览器页引用（2026-12-07 · P1） ----------------
   * 输入框里 `@` → 「当前浏览器页」把这一页读成一段文字插进框里。只调 `browser` 工具的现成动作
   * （context / shot），不新增执行核能力。
   *
   * 2026-12-08：「标注当前页」那扇窗连同它的界面入口一起撤了（只能在带 --remote-debugging-port 的
   * Edge 上跑，本机默认浏览器是华为浏览器 → 基本用不上）。annotate / clear 两条分支留着 ——
   * 执行核与随包技能 `skills\web-annotate\SKILL.md` 还在用这个口，删了它们就少一只脚。
   *
   * 为什么要自己一套 runner、而不是借 `active.runner`：`@` 在「没在跑任务」时也要能用，
   * 那时没有 active。第一次调用先 attach —— 只接管**已经在跑**的那个浏览器（配置端口 →
   * profile 里的 seeact-port → 9222/9223/9224/9333 依次探），**不新开浏览器**：没有浏览器
   * 就是没有页面可引用，界面据此显示灰态与原因，不替人开一个空窗口。
   * `esc:false`：只读页面 / 画几个框，不值得为它弹 Esc 横幅，也不该抢正在跑那一轮的停止信号。
   */
  /* 为什么真正干活的地方不走 createToolRunner（2026-12-07 实测纠正）：
     `createToolRunner().run()` 的返回是**给模型看的回执** `{ok, text}` —— 它把核心的 `meta` 丢掉了
     （`src\agent\tools.mjs` 出口只拼 ok/text/changed/images）。界面要的恰恰是 meta：标题、地址、
     指纹、正文、视口宽高、截图文件路径。一开始按 `out.meta.ok` 判断，于是**每一次成功的 attach 都被
     当成 BROWSER_DOWN**，`@` 永远灰着。所以这几条路由直接调执行核的同一个函数 `runBrowser`，
     拿完整的 `{text, meta}`；桌面租约、Esc、审批、总闸这些核里的老路一条都没绕开。
     `esc:false`：读页面 / 画几个框不值得弹 Esc 横幅，也不该抢正在跑那一轮的停止信号。 */
  const uiBrowserState = createExecState();
  function uiBrowserRun(args) {
    const settings = { ...runSettings(), esc: false };
    return runBrowser(createHost(), uiBrowserState, settings, args, { owner: '见行界面' });
  }

  /** 失败回执 → 一句人话原因（优先核心给的 `meta.detail`，其次第一行里 `· ` 后面那段）。
   *  顺带把回执里的 markdown 记号摘掉 —— 菜单那行是纯文本，`**别重试**` 会原样显示成星号。 */
  function browserReason(out, fallback) {
    const clean = (s) => {
      const one = String(s).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
      return one.length > 160 ? `${one.slice(0, 160)}…` : one;
    };
    const detail = clean(out?.meta?.detail ?? '');
    if (detail) return detail;
    const head = String(out?.text ?? '').split('\n')[0];
    if (head.includes(' ✓ ')) return fallback; // 成功那行的尾巴不是原因（别把「1 个标签页」当报错）
    const cut = head.indexOf(' · ');
    return clean(cut >= 0 ? head.slice(cut + 3) : head) || fallback;
  }

  /** 还没连上就 attach 一次；接不上就把原因交给界面（灰态），不抛。 */
  async function uiBrowserReady() {
    const st = await uiBrowserRun({ action: 'status' });
    if (st?.meta?.ok && st.meta.running) return { ok: true };
    const at = await uiBrowserRun({ action: 'attach' });
    if (at?.meta?.ok) return { ok: true };
    return { ok: false, error: at?.meta?.error || st?.meta?.error || 'BROWSER_DOWN', reason: browserReason(at, '浏览器没开') };
  }

  /** `POST /api/browser/page`：读当前页 / 提交批注 / 擦批注。 */
  async function handleBrowserPage(req, res) {
    const body = await readJson(req, res, { ok: false, error: 'BAD_ARGS', reason: '请求不是合法 JSON' });
    if (body === undefined) return;
    const action = String(body?.action || '');
    if (action !== 'context' && action !== 'annotate' && action !== 'clear') {
      return json(res, 400, { ok: false, error: 'BAD_ARGS', reason: '不认识的动作' });
    }
    const ready = await uiBrowserReady();
    if (!ready.ok) return json(res, 200, { ok: false, error: ready.error, reason: ready.reason });

    if (action === 'context') {
      const budget = Math.min(20_000, Math.max(500, Number(body?.budget) || 8000));
      const out = await uiBrowserRun({ action: 'context', budget });
      if (!out?.meta?.ok) {
        return json(res, 200, { ok: false, error: out?.meta?.error || 'BROWSER_ERROR', reason: browserReason(out, '页面没读到') });
      }
      return json(res, 200, { ok: true, ...out.meta });
    }

    if (action === 'clear') {
      const out = await uiBrowserRun({ action: 'annotate', clear: true });
      if (!out?.meta?.ok) {
        return json(res, 200, { ok: false, error: out?.meta?.error || 'BROWSER_ERROR', reason: browserReason(out, '批注没擦掉') });
      }
      return json(res, 200, { ok: true, cleared: true });
    }

    // annotate：坐标 = 视口 CSS 像素；执行核自己也是「最多 20 处、label 截 60 字」，这里先夹一遍，
    // 界面传坏了也不会把一屏红框糊满。
    const raw = Array.isArray(body?.regions) ? body.regions : [];
    const regions = raw.slice(0, 20).map((r) => ({
      x: Math.max(0, Math.round(Number(r?.x) || 0)),
      y: Math.max(0, Math.round(Number(r?.y) || 0)),
      w: Math.max(1, Math.round(Number(r?.w) || 0)),
      h: Math.max(1, Math.round(Number(r?.h) || 0)),
      label: String(r?.label ?? '').slice(0, 60),
    }));
    if (!regions.length) return json(res, 400, { ok: false, error: 'BAD_ARGS', reason: '没有要标注的位置' });
    const out = await uiBrowserRun({ action: 'annotate', regions });
    if (!out?.meta?.ok) {
      return json(res, 200, { ok: false, error: out?.meta?.error || 'BROWSER_ERROR', reason: browserReason(out, '批注没画上') });
    }
    return json(res, 200, { ok: true, drawn: Number(out.meta.drawn) || regions.length });
  }

  return { handleBrowserPage };
}
