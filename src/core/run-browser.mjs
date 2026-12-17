/**
 * run-browser.mjs —— `browser` 通道的执行体（0.19.0 抽取第三步）。
 *
 * 内容**原样搬**自 `src\index.js`（0.18.1）：浏览器懒起（getBrowser）、回执渲染（fmtRect / describeEl /
 * coverLine / BROWSER_HINTS）、runBrowser。唯一改动是宿主接口：`ctx` → `host`，截图附件走
 * `attachPng(host, …)`（原来自己 buildHost(ctx)）。Esc 门禁与断开判定已搬进 core\exec.mjs。
 * 详见 docs\独立执行端-MCP-设计.md §2.2。
 */
import { BrowserError, createBrowser, defaultProfileDir } from '../engine/browser.mjs';
import { STOPPED_CODE } from '../engine/esc.mjs';
import { attachPng } from './host.mjs';
import { approvalText, classifyBrowserAction } from './policy.mjs';
import { desktopBusyText, ownerIdentity, ownerLine, withDesktopLease } from './desktop-lease.mjs';
import { escAcceptInjected, getEngine, readStop, short, stoppedText } from './exec.mjs';
import { plain, pruneJson } from './exec.mjs';

/** 浏览器通道：会改页面/进程的动作（Esc 门禁恒拦这些）。
 *  `eval` 不在此列（0.67.0 明确）：模型拿 eval 读值是常态，Esc 断开期间还得能读；它的前台复核在引擎里单独做。 */
const BROWSER_MUTATING = new Set(['launch', 'attach', 'open', 'click', 'type', 'keys', 'close', 'shutdown', 'annotate']);

export const BROWSER_ACTIONS = ['launch', 'attach', 'open', 'tabs', 'use', 'snapshot', 'query', 'hover', 'click', 'type', 'keys', 'read', 'context', 'annotate', 'wait', 'shot', 'eval', 'network', 'console', 'close', 'shutdown', 'status'];

/**
 * 浏览器通道：懒起。配置项全走函数 = 活设置，插件页改完下一次调用就生效。
 * `browserProfile` 留空才用插件默认目录 —— 不碰系统默认 profile（Chromium ≥136 不许它开调试端口）。
 */
function getBrowser(state, settings) {
  state.browser ??= createBrowser({
    browserPath: () => settings.browserPath,
    port: () => settings.browserPort,
    profile: () => settings.browserProfile || defaultProfileDir(),
    timeoutMs: () => settings.browserTimeoutMs,
    // 打字守卫（0.95.0）：人在输入框里打字时不抬浏览器窗口（click/type/keys/open/eval 的前台复核）。
    typingGuard: () => settings.typingGuard !== false,
    typingGuardWaitMs: () => settings.typingGuardWaitMs,
    typingGuardQuietMs: () => settings.typingGuardQuietMs,
  });
  return state.browser;
}

function fmtRect(rect) {
  if (!rect) return '';
  const f = (n) => (Number.isFinite(n) ? n.toFixed(1) : '?');
  return `${Math.round(rect.w)}×${Math.round(rect.h)} @(${f(rect.x)},${f(rect.y)})`;
}

/** 元素描述 → 「button#go 「推送」 26×16 @(317.8,52.0)」。rect 省略时只报身份。 */
function describeEl(desc, rect) {
  if (!desc) return '(没有元素)';
  const bits = [desc.tag || '?'];
  if (desc.id) bits.push(`#${desc.id}`);
  if (desc.role) bits.push(`[role=${desc.role}]`);
  if (desc.type) bits.push(`[type=${desc.type}]`);
  const label = desc.text || desc.aria || desc.name || '';
  const head = bits.join('');
  const tail = rect ? ` ${fmtRect(rect)}` : '';
  return label ? `${head} 「${short(label, 40)}」${tail}` : `${head}${tail}`;
}

/** 落点归谁：query 时就先说清楚「点下去会不会落到别人身上」，省掉一次点了才知道。 */
function coverLine(info) {
  if (!info || !info.relation || info.relation === 'none') return '';
  if (info.relation === 'self') return ' · 落点就是它本身';
  if (info.relation === 'descendant') return ` · 落点是它自己的子节点（${describeEl(info.hit, null)}），可以直接 click`;
  if (info.relation === 'ancestor') return ` · **落点会被祖先容器接走**（${describeEl(info.hit, null)}）：click 会被拒，先关浮层`;
  return ` · **落点被别的元素盖住**（${describeEl(info.hit, null)}）：click 会报 POINT_COVERED`;
}

/** 浏览器通道的失败码 → 下一步建议。 */
const BROWSER_HINTS = {
  // 0.95.0 打字守卫：不是失败，是「用户在打字，按规矩没抬窗/没点」——别重试，等人停手；他明确要现在做就传 force:true。
  USER_TYPING: '你正在输入，浏览器这一步**没抬窗、也没点任何东西**（默认不抢焦点）。别原样重试：等你停手约 1 秒再做；确实要现在抬/现在点，那一次传 force:true。',
  BROWSER_DOWN: '浏览器没起或调试端口掉了：先 browser({action:"launch"})。',
  BROWSER_START_FAILED: '浏览器起来就退了：多半是 profile 目录被另一个浏览器实例占着；先关掉那个窗口，或换配置 browserProfile。',
  NO_BROWSER: '找不到 Edge/Chrome：配置里填 browserPath 指定可执行文件。',
  NO_TAB: '没有可用标签页：先 browser({action:"open", url:"..."})。',
  NOT_FOUND: '页面上没这个元素：先用 browser({action:"query", all:true, selector:"..."}) 或 text 按可见文字看有什么；元素可能在 iframe 里；如果是浏览器原生弹窗/下载框/文件选择（不在页面 DOM 里），browser 看不见，改用 act / see。',
  POINT_COVERED: '要点的元素被别的元素盖住了：先关掉浮层/弹窗，或传 force:true 硬点。覆盖者是目标自己的子节点（<a> 里的 <span> 这类）已经会自动放行，报这个错说明点下去真会落到别人身上。',
  NO_EFFECT: '点了但页面没任何反应（URL/标题/节点数/文本/勾选状态/对话框数 1.2 秒内全没变）：先 see 一眼（browser 没有截图就用 act/see 看窗口，或 query 看 DOM 有没有变），确认是浮层挡住、按钮没绑定、还是表单校验在拦（那种通常是按钮闪一下）。别接着 wait——等的是一个不会发生的变化。',
  AMBIGUOUS_TEXT: '这段文字没有整条相等的元素，子串命中多个，工具不再替你挑：用 exactText:true（整条相等）、selector、或 nth（第几个）；也可以先 query({all:true}) 把候选列出来看清再点。',
  TIMEOUT: '等超时了：加大 timeoutMs，或先 browser({action:"wait"}) 确认元素出现。',
  PAGE_ERROR: '页面里的脚本报错了：检查 selector/expression 是否存在。',
  NODE_TOO_OLD: '运行插件的 Node 没有内置 WebSocket（需要 22+）。',
  STALE_SNAPSHOT: '编号失效了（页面跳转过，或之后又 snapshot 过）：重新 browser({action:"snapshot"})，用新编号再点。别拿旧编号猜 —— 那可能点到另一个元素。',
  NOT_VISIBLE: '这个元素当前不可见（折叠 / 隐藏 / 被浮层盖住）：重新 snapshot 看现在的编号，或改用 selector + force。',
  WINDOW_BEHIND: '浏览器窗口没能提到前台，所以这步没做（见行不在用户看不见的窗口里动手）：① 屏幕是不是锁着；② 浏览器是不是最小化/在托盘里；③ 是不是在别的虚拟桌面上；④ 有没有别的程序一直占着前台。把浏览器点一下（让它到最前）再重试；实在不行 shutdown 后重新 launch。',
}

/**
 * 桌面租约门（0.52.0）：会派发输入 / 抢前台的浏览器动作才排队（与 Esc 门禁同一套集合）。
 *
 * `query` / `read` / `snapshot` / `wait` / `shot` / `network` / `console` / `tabs` / `use` 都只读 DOM，
 * 不派发输入 —— 让它们排队等于一个 agent 只看一眼就得等 20 秒，没道理。
 */
export async function runBrowser(host, state, settings, args, ctx = null) {
  const action = typeof args?.action === 'string' && args.action ? args.action : 'status';
  if (!BROWSER_MUTATING.has(action)) return runBrowserCore(host, state, settings, args, ctx);
  try {
    return await withDesktopLease({
      tool: 'browser',
      action,
      owner: ownerLine('见行 browser', ctx),
      ownerKey: ownerIdentity(ctx),
      mode: settings?.desktopLease,
      waitMs: settings?.desktopLeaseWaitMs,
      idleMs: settings?.desktopLeaseIdleMs,
    }, () => runBrowserCore(host, state, settings, args, ctx));
  } catch (error) {
    if (error?.code !== 'BUSY_QUEUED') throw error;
    return {
      text: `browser ✗ BUSY_QUEUED · ${desktopBusyText(error)}`,
      meta: { ok: false, error: 'BUSY_QUEUED', holder: error.holder ?? null },
    };
  }
}

async function runBrowserCore(host, state, settings, args, ctx = null) {
  const action = typeof args.action === 'string' && args.action ? args.action : 'status';
  if (ctx?.signal?.aborted) {
    return { text: 'browser 已取消（失败码 SEEACT_CANCELLED）：收到调用时这一轮已经取消。', meta: { ok: false, error: 'SEEACT_CANCELLED', cancelled: true } };
  }
  if (!BROWSER_ACTIONS.includes(action)) {
    return {
      text: `browser ✗ 没有这个动作：${action}\n可选：${BROWSER_ACTIONS.join(' / ')}`,
      meta: { ok: false, error: 'BAD_ARGS' },
    };
  }

  // 0.67.0：无头/后台模式撤掉了。参数还传 true 就当场拒 —— 这一层先给模型一句人话
  // （引擎里也有同一道闸，防的是绕过工具层直接调引擎的路径）。
  if (args?.headless === true) {
    return {
      text: 'browser ✗ BAD_ARGS · 浏览器通道一律带可见窗口跑：headless 参数已撤掉（0.67.0）。删掉它再调一次 —— 每个会改页面的动作都会先把窗口抬到前台并复核。',
      meta: { ok: false, error: 'BAD_ARGS' },
    };
  }

  // status 不建实例：查状态本身不该有副作用。
  if (action === 'status') {
    const profile = settings.browserProfile || defaultProfileDir();
    if (!state.browser) {
      return {
        text: `浏览器通道：未启动（懒起）\n默认 profile：${profile}\n第一次用 browser({action:"launch"})。Chromium ≥136 不许在系统默认 profile 上开调试端口，所以用插件自己的一份 —— **登录由你自己填表完成**（open → query 找输入框 → type 账号/密码 → click 登录），登录态就留在这份 profile 里；只有验证码/短信/扫码这类必须人的环节才交给用户。`,
        meta: { ok: true, running: false, profile },
      };
    }
    const st = await state.browser.status();
    const frontLine = st.front
      ? st.front.ok
        ? `窗口前台复核：✓ ${short(st.front.title || '(无标题)', 40)}（${st.front.already ? '本来就在前台' : st.front.restored ? '刚从最小化还原并抬到前台' : '已抬到前台'}）`
        : `窗口前台复核：✗ ${short(st.front.error || '抬不到前台', 80)} —— 下一步动手会被拒（WINDOW_BEHIND）`
      : '窗口前台复核：还没复核过（第一次点击/输入前会自动抬到前台并复核）';
    const lines = [
      `浏览器通道：${st.running ? '在跑' : '没在跑'}${st.attached ? '（接管的外部浏览器）' : ''} · 端口 ${st.port ?? '?'}${st.pid ? ` · pid ${st.pid}` : ''} · 前台可见（0.67.0 起固定）`,
      `版本：${st.version ?? '未知'} · profile：${st.profile}`,
      frontLine,
      st.url ? `当前页：${short(st.title || '(无标题)', 60)}\n${short(st.url, 160)}` : '当前页：（没有标签页）',
    ];
    if (st.tabs) lines.push(`标签页：${st.tabs.length} 个`);
    if (st.lastError) lines.push(`最近错误：${st.lastError}`);
    return { text: lines.join('\n'), meta: { ok: true, ...st } };
  }

  // 审批层（0.24.0 · ③）：网页上点「保存 / 删除 / 付款」= 桌面里点同一个按钮，判据共用一套
  // （`classifyBrowserAction` 只把「可见文字」换成了标签来源，没放宽）。放在 Esc 门禁**之前**：
  // 「被审批拦下」要比「没 arm」更早说话，否则回执会误导成 Esc 的问题。
  // 模型自己写的 `approved` 到不了这里 —— `src\agent\tools.mjs` 已经剥掉，宿主放行走 options.approved。
  if (settings.approvals) {
    // 快照编号 e12 本身看不出是「保存」还是「删除」：审批文案用快照记下的标签，别让审批卡只显示一个编号。
    const labelArgs = { ...args };
    const snapLabel = labelArgs.id ? state.browser?.snapshotInfo?.labels?.[String(labelArgs.id)] : '';
    if (snapLabel && !labelArgs.name) labelArgs.name = snapLabel;
    const policy = classifyBrowserAction({ action, args: labelArgs });
    if (policy.needsApproval && args.approved !== true) {
      return { text: approvalText(policy), meta: { ok: false, error: 'NEEDS_APPROVAL', approval: policy } };
    }
  }

  const browser = getBrowser(state, settings);
  const mutating = BROWSER_MUTATING.has(action);
  let guard = null;

  // Esc 门禁和 act 一致：断开期间写动作一律拒；动作期间和停止信号赛跑（装/续期监听走同一个提示层进程）。
  if (mutating && settings.esc) {
    const latch = readStop(state, settings);
    if (latch) {
      return {
        text: stoppedText(latch),
        meta: { ok: false, error: STOPPED_CODE, stopped: true, stoppedAt: latch.at, reason: latch.reason },
      };
    }
    const engine = getEngine(state, settings);
    await engine.armEsc?.({ ttlMs: settings.escArmMs, draw: settings.overlay, injected: escAcceptInjected(), bannerTtlMs: settings.escBannerMs });
    guard = state.esc.begin();
  }

  const run = async () => {
    switch (action) {
      case 'launch': {
        const info = await browser.launch({
          port: Number(args.port) || 0,
          url: args.url,
        });
        const profile = info.profile ?? (settings.browserProfile || defaultProfileDir());
        const lines = [
          `launch ✓ ${info.reused ? '接管了已经起着的浏览器' : '起来了'} · 端口 ${info.port}${info.version ? ` · ${info.version}` : ''}${info.pid ? ` · pid ${info.pid}` : ''} · 可见窗口（不跑无头）`,
          `profile：${profile}`,
        ];
        lines.push(info.front?.ok
          ? `窗口：已抬到前台并复核${info.front.already ? '（本来就在前台）' : info.front.restored ? '（刚从最小化还原）' : ''}`
          : `窗口：**没能抬到前台**（${short(info.front?.error ?? '未知原因', 120)}）—— 浏览器在跑，但下一步点击/输入会被拒（WINDOW_BEHIND）。先把浏览器点一下或解锁屏幕。`);
        if (!info.reused) lines.push('这份 profile 是新起的（系统默认 profile 不能开调试端口，所以单独一份）：**遇到登录页就自己填** —— query 找输入框 → type 账号/密码 → click 登录 → wait({urlContains}) 或 wait({text}) 验收；登录态留在这份 profile 里，之后一直复用。**只有验证码/短信/扫码/硬件钥匙才需要叫用户**。');
        lines.push('下一步：open → query（先看清楚有什么）→ click/type。');
        return { text: lines.join('\n'), meta: { ok: true, ...info, profile } };
      }
      case 'attach': {
        const info = await browser.attach({ port: Number(args.port) || 0 });
        const frontNote = info.front?.ok
          ? ` · 窗口已在前台${info.front.already ? '（本来就在）' : ''}`
          : ` · **窗口没抬到前台**（${short(info.front?.error ?? '未知原因', 100)}），动手前先把它点出来，否则会被拒`;
        return { text: `attach ✓ 接管端口 ${info.port} 上的浏览器${info.version ? `（${info.version}）` : ''} · ${info.tabs} 个标签页${frontNote}`, meta: { ok: true, ...info } };
      }
      case 'open': {
        const info = await browser.open({
          url: args.url,
          newTab: args.newTab === true,
          timeoutMs: Number(args.timeoutMs) || 0,
        });
        return {
          text: `open ✓ ${short(info.title || '(无标题)', 60)}\n${short(info.url, 200)}\n${info.readyState === 'complete' ? '加载完成' : `没等到加载完成（${info.readyState ?? '?'}）`} · ${info.elapsedMs}ms · tabId ${info.tabId ?? '?'}`,
          meta: { ok: true, ...info },
        };
      }
      case 'tabs': {
        const list = await browser.tabs();
        const lines = list.map((t, i) => `${i}) ${t.active ? '▶ ' : '  '}${short(t.title || '(无标题)', 50)} · ${short(t.url, 90)} · ${t.id}`);
        return {
          text: list.length ? `tabs ✓ ${list.length} 个\n${lines.join('\n')}` : 'tabs · 没有标签页（open 一个）',
          meta: { ok: true, count: list.length, tabs: list },
        };
      }
      case 'use': {
        const info = await browser.useTab({ tabId: args.tabId, index: args.index, urlContains: args.urlContains });
        return { text: `use ✓ ${short(info.title || '(无标题)', 60)}\n${short(info.url, 200)}`, meta: { ok: true, ...info } };
      }
      case 'query': {
        const info = await browser.query({
          selector: args.selector,
          text: args.text,
          id: args.id,
          exactText: args.exactText === true,
          nth: Number(args.nth) || 0,
          limit: Number(args.limit) || 20,
          all: args.all === true,
        });
        const where = `页面：${short(info?.title ?? '', 50)} · ${short(info?.url ?? '', 90)}`;
        if (args.all === true) {
          const items = info?.items ?? [];
          const lines = items.map((it, i) => `${i + 1}) ${describeEl(it.desc, it.rect)}`);
          return {
            text: `query ✓ 共 ${info?.total ?? 0} 个可见匹配${info?.truncated ? `（只列前 ${items.length} 个，limit 可调）` : ''}\n${lines.join('\n') || '(没有可见的匹配)'}\n${where}`,
            meta: { ok: true, ...info },
          };
        }
        if (!info?.found) {
          return { text: `query ✗ NOT_FOUND · 没有可见匹配\n${where}\n${BROWSER_HINTS.NOT_FOUND}`, meta: { ok: false, error: 'NOT_FOUND', total: info?.total ?? 0 } };
        }
        return {
          text: `query ✓ ${describeEl(info.desc, info.rect)}${info.total > 1 ? ` · 共 ${info.total} 个匹配（nth 选第几个）` : ''}${info.inViewport === false ? ' · 已滚进视野' : ''}${coverLine(info)}\n${where}`,
          meta: { ok: true, ...info },
        };
      }
      case 'snapshot': {
        // budget 要转给引擎，否则 snapshot({budget:60}) 会被吞掉：正文照旧全文、回执也不说截断
        // （2026-12-07 实测踩到，与 read/context 的口径不一致）。老调用的 limit 仍认。
        const budget = Number(args.budget) || Number(args.limit) || 0;
        const info = await browser.snapshot({ budget, limit: budget, max: Number(args.max) || 0 });
        const items = info.items ?? [];
        const fmt = (it) => {
          const bits = [it.tag || '?'];
          if (it.domId) bits.push(`#${it.domId}`);
          if (it.type) bits.push(`[type=${it.type}]`);
          if (it.role) bits.push(`[role=${it.role}]`);
          const label = it.label || it.text || it.name || '';
          const extra = [];
          if (it.disabled) extra.push('禁用');
          if (it.checked === true) extra.push('已勾选');
          if (it.value) extra.push(`值「${short(it.value, 30)}」`);
          return `${it.id} ${bits.join('')}${label ? ` 「${short(label, 40)}」` : ''} ${fmtRect(it.rect)}${extra.length ? ` · ${extra.join(' · ')}` : ''}`;
        };
        const head = [
          `snapshot ✓ ${short(info.title || '(无标题)', 60)} · ${short(info.url ?? '', 120)}`,
          `交互元素 ${info.count} 个${info.truncated ? `（只列前 ${items.length} 个 —— 页面元素太多，先用 text/selector 缩小范围）` : ''} · 正文 ${info.textLength} 字${info.textTruncated ? '（截断：要全文用 read，或 read({id}) 读某一块）' : ''}`,
        ];
        const tail = [
          '编号 e1..eN **只在下一次 snapshot / 页面跳转前有效**；下一步直接 click({id:"e12"}) / type({id:"e3", value:"…"})，不必再写 selector。',
          '核对某个元素：query({id:"e12"})；读它的字：read({id:"e12"})。',
        ];
        return {
          text: `${head.join('\n')}\n${items.map(fmt).join('\n') || '(没有可交互元素)'}\n${tail.join('\n')}\n--- 正文（前 ${info.text.length} 字）---\n${info.text}`,
          meta: { ok: true, count: info.count, total: info.count, url: info.url, title: info.title, textLength: info.textLength },
        };
      }
      case 'hover': {
        const info = await browser.hover({ selector: args.selector, text: args.text, id: args.id, exactText: args.exactText === true, nth: Number(args.nth) || 0 });
        return { text: `hover ✓ ${describeEl(info.desc, info.rect)} · 移到 (${info.point.x.toFixed(1)}, ${info.point.y.toFixed(1)})`, meta: { ok: true, ...info } };
      }
      case 'click': {
        const info = await browser.click({
          selector: args.selector,
          text: args.text,
          id: args.id,
          exactText: args.exactText === true,
          nth: Number(args.nth) || 0,
          dx: Number(args.dx) || 0,
          dy: Number(args.dy) || 0,
          force: args.force === true,
          button: args.button,
          clickCount: Number(args.clickCount) || 1,
        });
        if (!info.ok) {
          const detail = info.error === 'NO_EFFECT'
            ? String(info.note ?? '')
            : `盖住它的是 ${describeEl(info.coveredBy, null)}${info.relation ? ` · 关系=${info.relation}` : ''}${info.note ? `\n${info.note}` : ''}`;
          return {
            text: `click ✗ ${info.error} · ${describeEl(info.desc, info.rect)}${info.matchedBy ? ` · 匹配=${info.matchedBy}` : ''}\n${detail}`,
            meta: { ok: false, ...info },
          };
        }
        const bits = [`click ✓ ${describeEl(info.desc, info.rect)}`, `落在 (${info.point.x.toFixed(1)}, ${info.point.y.toFixed(1)})`];
        if (info.matchedBy && info.matchedBy.startsWith('substring')) bits.push(`⚠ 按子串匹配到的（${info.matchedBy}），要保险就加 exactText:true`);
        if (info.autoForced) bits.push(`落点归它自己（关系=${info.relation}，自动放行，不需要 force）`);
        if (info.navigated) bits.push(`页面跳转 → ${short(info.url ?? '', 120)}`);
        else bits.push(`地址没变（${short(info.url ?? '', 90)}）`);
        if (info.effect === true) bits.push(`有反应：${(info.effectChanged ?? []).join('/')} 变了（${info.effectWaitedMs}ms）`);
        else if (info.effect === false) bits.push(`**点了没反应**（${info.effectWaitedMs}ms 内哪儿都没变，NO_EFFECT 级别看元素类型）`);
        if (info.echo?.checked === true || info.echo?.checked === false) bits.push(`checked=${info.echo.checked}`);
        if (info.echo?.value) bits.push(`值「${short(info.echo.value, 40)}」`);
        if (info.focus) bits.push(`焦点 ${describeEl(info.focus, null)}`);
        return { text: bits.join(' · '), meta: { ok: true, ...info } };
      }
      case 'type': {
        const info = await browser.type({
          selector: args.selector,
          id: args.id,
          text: String(args.value ?? ''),
          clear: args.clear !== false,
          commit: args.commit !== false,
        });
        const bits = [`type ✓ ${describeEl(info.desc, null)}`, `写入 ${info.typed.length} 字`];
        if (info.secret) bits.push('密码框（内容已打码）');
        if (info.verified === true) bits.push(`读回一致「${short(info.value ?? '', 40)}」`);
        else if (info.verified === false) bits.push(`**读回不一致**「${short(info.value ?? '', 40)}」`);
        else bits.push('没有 readback（焦点可能不在输入框）');
        if (info.committed === true) {
          const ci = info.commitInfo ?? null;
          if (ci?.blurred) bits.push(`已失焦提交（change 已触发，焦点交给 ${short(String(ci.activeAfter ?? '?'), 20)}）`);
          else if (ci && ci.editable === false) bits.push('不是输入控件，没失焦');
          else bits.push('失焦提交没拿到元素（`commit:false` 可关）');
        } else {
          bits.push('**没失焦**（`commit:false`）：框架字段的模型可能还没收到值');
        }
        if (info.url) bits.push(short(info.url, 90));
        return { text: bits.join(' · '), meta: { ok: true, ...info } };
      }
      case 'keys': {
        const info = await browser.keys({ keys: Array.isArray(args.keys) ? args.keys : [] });
        const bits = [`keys ✓ ${info.chord.join('+')}`];
        if (info.focus) bits.push(`焦点 ${describeEl(info.focus, null)}`);
        if (info.url) bits.push(short(info.url, 90));
        return { text: bits.join(' · '), meta: { ok: true, ...info } };
      }
      case 'read': {
        const info = await browser.read({
          selector: args.selector,
          text: args.text,
          id: args.id,
          exactText: args.exactText === true,
          nth: Number(args.nth) || 0,
          html: args.html === true,
          budget: Number(args.budget) || Number(args.limit) || 8000,
        });
        const head = info.selector
          ? `read ✓ ${describeEl(info.desc, null)} · ${info.text.length} 字${info.truncated ? '（截断：budget 调大）' : ''}`
          : `read ✓ ${short(info.title ?? '', 60)} · ${short(info.url ?? '', 100)} · ${info.text.length} 字${info.truncated ? '（截断：budget 调大）' : ''}`;
        const extra = info.value != null ? `\n值：「${short(info.value, 80)}」` : '';
        return { text: `${head}${extra}\n---\n${info.text}`, meta: { ok: true, ...info } };
      }
      case 'context': {
        const info = await browser.context({ budget: Number(args.budget) || 8000 });
        const lines = [
          `context ✓ ${short(info.title ?? '', 60)}`,
          `地址：${short(info.url ?? '', 140)}`,
          `正文 ${info.textLength} 字，预算 ${info.budget} 字${info.textTruncated ? '（有截断：budget 调大，或 read 指定 selector）' : ''} · 可交互元素 ${info.elementCount} 个`,
          `指纹 identity ${info.identity}（判「还是这一页」：结构没变就不变）· content ${info.content}（判「内容改没改」）`,
          '---',
          info.text,
        ];
        return { text: lines.join('\n'), meta: { ok: true, ...info, elements: info.elements } };
      }
      case 'annotate': {
        const info = await browser.annotate({ regions: args.regions, clear: args.clear === true });
        if (info.cleared) return { text: 'annotate ✓ 批注已擦掉', meta: { ok: true, ...info } };
        return {
          text: `annotate ✓ 画了 ${info.drawn} 个红框（编号 + 标签，坐标 = 视口）\n下一步 browser({action:"shot"}) 截图看效果；擦掉传 clear:true。`,
          meta: { ok: true, ...info },
        };
      }
      case 'network': {
        const info = await browser.network({
          enable: args.enable === true ? true : args.enable === false ? false : undefined,
          clear: args.clear === true,
          filter: typeof args.filter === 'string' ? args.filter : '',
          limit: Number(args.limit) || 0,
        });
        if (args.enable === true) {
          return {
            text: 'network ✓ 开始记网络请求（默认不抓，只记这一次进程里的最近 120 条；响应体只留前 2 KB）\n做你要做的操作，再 browser({action:"network"}) 看请求、状态码、失败原因。',
            meta: { ok: true, enabled: true },
          };
        }
        if (args.enable === false) return { text: 'network ✓ 停止记录，缓冲已清空', meta: { ok: true, enabled: false } };
        if (!info.enabled) {
          return {
            text: 'network ✓ 网络证据没开（默认关：不给每个会话加抓包开销）\n要先 browser({action:"network", enable:true})，再操作，再回来看。',
            meta: { ok: true, enabled: false, total: 0 },
          };
        }
        const fmt = (e) => {
          const status = e.status != null ? String(e.status) : e.failed ? `失败（${e.failed}）` : '进行中';
          const head = `${e.method} ${short(e.url, 120)} → ${status}${e.mime ? ` · ${short(e.mime, 30)}` : ''}${e.size ? ` · ${Math.round(e.size / 1024)} KB` : ''}`;
          if (!e.body) return head;
          const body = String(e.body).replace(/\s+/g, ' ').trim();
          return `${head}\n   ${short(body, 240)}${e.bodyTruncated ? ' …' : ''}`;
        };
        return {
          text: `network ✓ 共 ${info.total} 条${info.cleared ? '（已清空）' : ''}${info.entries.length ? `，最近 ${info.entries.length} 条：` : '（还没有请求）'}\n${info.entries.map(fmt).join('\n') || '(空)'}`,
          meta: { ok: true, enabled: true, total: info.total, entries: info.entries.map((e) => ({ method: e.method, url: e.url, status: e.status, failed: e.failed, mime: e.mime, size: e.size })) },
        };
      }
      case 'console': {
        const info = await browser.console({
          enable: args.enable === true ? true : args.enable === false ? false : undefined,
          clear: args.clear === true,
          level: typeof args.level === 'string' ? args.level : '',
          limit: Number(args.limit) || 0,
        });
        if (args.enable === true) {
          return {
            text: 'console ✓ 开始记控制台输出（默认不抓；记 console.* 与未捕获异常，最近 120 条）\n复现一次问题，再 browser({action:"console"}) 看。',
            meta: { ok: true, enabled: true },
          };
        }
        if (args.enable === false) return { text: 'console ✓ 停止记录，缓冲已清空', meta: { ok: true, enabled: false } };
        if (!info.enabled) {
          return {
            text: 'console ✓ 控制台证据没开（默认关）\n要先 browser({action:"console", enable:true})，再操作，再回来看。',
            meta: { ok: true, enabled: false, total: 0 },
          };
        }
        const fmt = (m) => `[${m.level}] ${short(String(m.text).replace(/\s+/g, ' '), 300)}${m.truncated ? ' …' : ''}`;
        return {
          text: `console ✓ 共 ${info.total} 条${info.cleared ? '（已清空）' : ''}${info.entries.length ? `，最近 ${info.entries.length} 条：` : '（还没有输出）'}\n${info.entries.map(fmt).join('\n') || '(空)'}`,
          meta: { ok: true, enabled: true, total: info.total },
        };
      }
      case 'wait': {
        const absent = args.absent === true;
        const info = await browser.waitFor({
          selector: args.selector,
          text: args.text,
          expression: args.expression,
          urlContains: args.urlContains,
          absent,
          timeoutMs: Number(args.timeoutMs) || 0,
        });
        const what = args.selector
          ? `selector ${args.selector}`
          : args.text
            ? `文字「${args.text}」`
            : args.urlContains
              ? `URL 含「${args.urlContains}」`
              : `表达式 ${short(args.expression ?? '', 60)}`;
        if (absent) {
          // 0.33.0：等它消失 —— 回执必须说清「等的是没了」，别让人以为在等出现
          return {
            text: info.ok
              ? `wait ✓ 等 ${what} 消失 · ${info.waitedMs}ms · 页面 ${short(info.url ?? '', 90)}`
              : `wait ✗ 超时 ${info.waitedMs}ms，${what} 还在：它可能一直留着（换成等具体状态，或 shot 看一眼）`,
            meta: { ok: Boolean(info.ok), ...info },
          };
        }
        return {
          text: info.ok ? `wait ✓ ${what} · ${info.waitedMs}ms` : `wait ✗ 超时 ${info.waitedMs}ms 还没出现：${what}`,
          meta: { ok: Boolean(info.ok), ...info },
        };
      }
      case 'shot': {
        const info = await browser.shot({
          selector: args.selector,
          text: args.text,
          id: args.id,
          exactText: args.exactText === true,
          nth: Number(args.nth) || 0,
          fullPage: args.fullPage === true,
        });
        const images = await attachPng(host, info.file, 'browser');
        const clip = info.clip ? ` · 裁剪 ${Math.round(info.clip.width)}×${Math.round(info.clip.height)} @(${info.clip.x.toFixed(1)},${info.clip.y.toFixed(1)})` : '';
        return { text: `shot ✓ ${Math.round(info.bytes / 1024)} KB${clip}\n${info.file}`, meta: { ok: true, ...info }, images };
      }
      case 'eval': {
        const info = await browser.evaluate({ expression: args.expression, userGesture: args.userGesture === true });
        const body = typeof info.value === 'string' ? info.value : JSON.stringify(info.value);
        return { text: `eval ✓${info.truncated ? '（截断）' : ''}\n${body}`, meta: { ok: true, ...info } };
      }
      case 'close': {
        const info = await browser.closeTab();
        return { text: `close ✓ 关掉了标签页 ${info.closed ?? ''}`, meta: { ok: true, ...info } };
      }
      case 'shutdown': {
        const info = await browser.shutdown({ keep: args.keep === true });
        return { text: `shutdown ✓ ${info.closed ? '浏览器进程已结束' : '没有要结束的进程（外部接管的浏览器不杀）'}`, meta: { ok: true, ...info } };
      }
      default:
        return { text: `browser ✗ 没实现的动作 ${action}`, meta: { ok: false, error: 'BAD_ARGS' } };
    }
  };

  let result;
  try {
    result = guard ? await Promise.race([run(), guard.promise.then((info) => ({ __stopped: info }))]) : await run();
  } catch (error) {
    const code = error instanceof BrowserError ? error.code : (error?.code ?? 'BROWSER_ERROR');
    const hint = BROWSER_HINTS[code];
    // detail 里带着诊断（候选列表、命中数）：模型要靠它决定用 selector 还是 nth
    const extra = error?.detail && typeof error.detail === 'object' ? plain(error.detail) : null;
    return {
      text: `browser ${action} ✗ ${code} · ${short(error?.message ?? String(error), 400)}${hint ? `\n${hint}` : ''}`,
      meta: { ok: false, error: code, detail: short(error?.message ?? String(error), 400), ...(extra ?? {}) },
    };
  } finally {
    guard?.done();
  }

  if (result?.__stopped) {
    const info = result.__stopped;
    return {
      text: stoppedText({ at: info?.at }),
      meta: { ok: false, error: STOPPED_CODE, stopped: true, stoppedAt: info?.at ?? null, reason: info?.reason ?? 'escape' },
    };
  }
  return result;
}
