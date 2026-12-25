/**
 * act-helpers.mjs —— `act` 的共用零件（0.19.0 抽取第二步）。
 *
 * 内容**原样搬**自 `src\index.js`（0.18.1 的 346–1068 行）：find / action 回执渲染、元素仓库（P1#4）、
 * OCR 按字取点、expect 判据（屏幕文字 / 控件值）、dispatchAct（动作派发）。这一层宿主无关 —— 只有回执文本
 * 和 UIA 调用，不碰 DSH 的 ctx。`MUTATING` 暂时留在 index.js（回执与门禁都用它），第 3 步随 runAct 一起搬。
 * 详见 docs\独立执行端-MCP-设计.md §2.2。
 */
import { HINTS, short } from './exec.mjs';
import { envKeyFor, resolveSecret } from './secrets.mjs';
import { collectOcrHits, editDistance, lowerText, ocrTolerance, squeezeText } from '../see/ocr-match.mjs';
import { verifyText } from '../verify.mjs';
import { runPointGate } from './point-gate.mjs';

// 2026-12-14：`listActions` / `performAction` 早先只挂在 DSH 插件那份工具定义上，MCP / CLI 的动作枚举里
// 没有 —— 而 MCP 的 `act` 就是拿这份表当 action 枚举，于是「先问清单、再按名执行」在独立端根本发不出去
// （PARAM_DOC 里写着这两个动作、枚举里却没有，属于文档比能力多）。两条同名动作 core 已有分派，补进枚举即可。
// 2026-12-14（2.20.0）：`elementValue` 同理 —— 引擎有这条、回执里也早有「值「…」」，但枚举里没有，
// 于是「只读一个控件的当前值」在 MCP / CLI 上只能靠 `find withValue` 或 `wait element-value` 绕。
export const ACTIONS = ['find', 'msaa', 'element_at', 'elementValue', 'activate', 'click', 'type', 'grid', 'pick', 'key', 'scroll', 'drag', 'wait', 'launch', 'close', 'show', 'hideHost', 'restoreHost', 'listWindows', 'clipboardRead', 'clipboardWrite', 'processes', 'status', 'arm', 'flow', 'learn', 'listActions', 'performAction'];

/**
 * 「为什么只给了这么多」（B2 · 2026-12-14）：引擎截断时会给 `truncationReason`（时间预算到了 / 命中太多），
 * 以前回执只说「还有更多已截断」—— 模型不知道该加 `maxResults` 还是缩小 query，只好原样再问一次。
 * 有原因就顺手带出来，没有就什么都不加（别为了统一措辞造一句话）。
 */
function truncationWhy(result) {
  const why = String(result?.truncationReason ?? '').trim();
  return why ? ` · ${short(why, 40)}` : '';
}

/**
 * `msaa` 的回执（1.1.47）。为什么要有这条动作：DevExpress / Qt / 部分 WinForms 在 UIA 里只剩壳名
 * （BOS 的树是 `Node0`，按名字找「采购订单」0 条），真正显示的文字在 MSAA 的 accValue 里。
 * 回执里 name 与 value 都打印 —— 树行是 name=Node2 / value=采购订单，属性格是 name=元素类型 / value=单据。
 */
export function renderMsaa(result) {
  if (result?.error) {
    const hint = result.error === 'NO_WINDOW' ? ' · 先给 windowTitle / processId 钉窗口' : '';
    return `msaa ✗ ${result.error}${hint}${result.message ? ` · ${short(String(result.message), 120)}` : ''}`;
  }
  const items = result?.items ?? [];
  const head = `msaa · ${result.matched ?? items.length}/${result.nodes ?? '?'} 个${result.windows ? ` / ${result.windows} 扇窗口` : ''}${result.truncated ? `（还有更多已截断${truncationWhy(result)}）` : ''} · ${((Number(result.durationMs) || 0) / 1000).toFixed(1)}s${result.windowTitle ? ` · 窗口「${short(result.windowTitle, 20)}」` : ''}`;
  if (!items.length) {
    const panels = result?.panels ?? [];
    const extra = panels.length
      ? `\n扫过的面板（下回直接钉 hwnd：nativeWindowHandle:<编号>）：\n${panels.slice(0, 12).map((p, i) => `${i + 1}) ${p.hwnd} @${p.rect?.x ?? '?'},${p.rect?.y ?? '?'} ${p.rect?.w ?? '?'}×${p.rect?.h ?? '?'} · 读 ${p.nodes} 个节点 ${p.matched} 命中`).join('\n')}`
      : '';
    return `${head}\n没有命中：query 是**子串**匹配（name / value 都算）；空 query 回整窗清单。同名页签会先冒出来时补 controlType:"OUTLINEITEM"（或 "CELL"）只留带字那一层。${extra}`;
  }
  const lines = [head];
  items.forEach((it, i) => {
    const name = it.name && it.name !== it.value ? ` ${short(it.name, 24)}` : '';
    const value = it.value ? ` · 值「${short(it.value, 30)}」` : '';
    lines.push(`${i + 1}) ${it.role || '?'}${name}${value} @${it.center?.x ?? '?'},${it.center?.y ?? '?'} ${it.rect?.w ?? '?'}×${it.rect?.h ?? '?'}`);
  });
  lines.push('点它用回执里的 @x,y（来自 accLocation，不是估的）：click({x,y,expectAt:"<那句字>"})。');
  return lines.join('\n');
}
export function renderFind(result, args) {
  if (result?.error && !(result.items ?? []).length) {
    const extra = result.error === 'WINDOW_NOT_FOUND' && result.detail
      ? ` · ${short(String(result.detail).replace(/^WINDOW_NOT_MATCHED:\s*/i, ''), 220)}`
      : '';
    return `find ✗ ${result.error} · ${HINTS[result.error] ?? ''}${extra}`.trim();
  }
  const items = result?.items ?? [];
  if (!items.length) {
    // B2（2026-12-08）：0 命中时把「画面上最像的那一行」一起给出来（run-act 在失败路上顺手扫了一次字）。
    // 基线里 find 走 7.5~8.0 s 仍然 0 命中，接着模型又 shot + ocr + click 三步 ≈12 s —— 有了它就能直接按字点。
    const near = Array.isArray(result?.ocrNearby) && result.ocrNearby.length
      ? ` · 画面上最像的是 「${short(result.ocrNearby[0], 14)}」 —— 要点的就是它就直接 click({ocr:"这几个字"})；**只试这一个**，别再 find 一次、也别拿它的近似词再试`
      : '';
    const slow = Number(result?.ms) >= 2000 ? `（这次走了 ${(Number(result.ms) / 1000).toFixed(1)} s，原样再问一次只会再走一遍）` : '';
    return `find · 0 个${args.query ? `（query="${short(args.query, 20)}"）` : ''}${slow} · 换个 query；找的是**窗口**就 scope:"desktop" + controlType:"Window"（或直接给 windowTitle 钉窗口，query 不匹配窗口标题）；是网页就转 browser（页面内容 UIA 看不见），自绘界面用 see({action:"shot"}) 看清后 click ocr:"画面上那几个字"${near}`;
  }
  const lines = [`find · ${items.length} 个${result.truncated ? `（还有更多已截断${truncationWhy(result)}）` : ''}`];
  items.forEach((el, i) => {
    const rect = el.rect ?? {};
    // 0.18.0：withValue 时把当前值一起报（有 ValuePattern 的控件才有）—— 「读一次当前值」不用再发一次 wait。
    // 2.20.0：值改由后端一次带回，`masked` 由引擎标（valueMasked 是 0.18.0 逐条补读那条路留下的名）。
    const hasValue = typeof el.value === 'string';
    const masked = el.valueMasked === true || el.masked === true;
    // 2.20.0：密码框后端不返回值（provider 可能给明文，所以连长度都不保证），掩码只说「有值但看不见」。
    const value = masked
      ? (hasValue ? ` 值「•••• ${el.value.length} 字」` : ' 值「••••（不返回内容）」')
      : !hasValue ? '' : ` 值「${short(el.value, 24)}」`;
    lines.push(`${i + 1}) ${short(el.name)} [${el.controlType || '?'}] ${el.id} @${el.center?.x ?? '?'},${el.center?.y ?? '?'} ${rect.w ?? '?'}×${rect.h ?? '?'}${value}`);
  });
  // 元素 rect 越出窗口：这类应用的 UIA 坐标系与屏幕像素不是一套（WinUI/XAML 实测），
  // 按 rect 算出来的点击会落空 —— 宁可现在说清楚，也不要等人点三次才怀疑坐标。
  // 而且必须当场给替代路线：预警只是「别信这组数」，不给改法等于还是让人去试。
  if (result?.rectSuspect) {
    lines.push(`⚠ rectSuspect：${result.rectSuspect.note ?? '元素矩形越出窗口，UIA 坐标不可信'}（${result.rectSuspect.count}/${result.rectSuspect.total} 个）—— 别拿这些 rect 算像素，改用 click({ocr:"画面上那几个字"}) 或 see({action:"shot"}) 量真位置`);
  }
  return lines.join('\n');
}
/**
 * `find` 的 `withValue`（0.18.0）：给前 10 条读一次当前值，回执里直接看到「这个框现在是 1234.00」。
 *
 * 为什么不全量读：每次 `elementValue` 都是一次跨进程 UIA 查询（实测 10~30 ms），25 条就是近 1 s，
 * 而调用方真正要读的通常是第一条输入框。读不到的（没有 ValuePattern / 元素已没了）静默跳过 ——
 * 加值是为了省一次调用，不是为了在 find 上再加一种失败。
 *
 * 2.20.0 起 `find` 的 withValue 改由后端一次带回（扫描阶段不动，只在留下的命中上换 full 档读一次），
 * 不再走这条逐条补读的路；它留着给「后端没带值」的老路径与回归脚本用。
 */
export async function attachValues(engine, items, limit = 10) {
  for (const el of items.slice(0, limit)) {
    try {
      const info = await engine.elementValue(el.id);
      if (!info?.hasValuePattern || info.value === null) continue;
      const password = /password|密码/i.test(String(el.controlType ?? ''));
      if (info.masked || password) {
        el.valueMasked = true;
        el.value = info.value;
      } else {
        el.value = info.value;
      }
    } catch {
      /* 读不到就当这个控件没有值 */
    }
  }
}

// renderFind 导出只为回归用（tools/test-p1-improvements.mjs 注入一条 rectSuspect 的 find 结果，
// 断言渲染层真的把预警和替代路线写给模型看了 —— 现场造不出这类窗口时，这是唯一能覆盖到那一行的办法）。
// OCR 匹配的纯函数已搬到 src/see/ocr-match.mjs（0.11.10），这里不再转出口。

/**
 * 0.29.0 · D：按名字从**本机**取凭据再打字（模型只知道名字）。
 *
 * 为什么不把值交给调用方再 `type`：那样明文一定要经过 tool 参数 → 提示词/日志一定能看到。
 * 这里值只在本函数内存里过一手，交给引擎的 SendInput 路径；回执只留长度与来源。
 */
async function typeWithSecret(engine, shared, args) {
  const name = String(args.secret).trim();
  const secret = resolveSecret(name);
  if (!secret.ok) {
    return {
      ok: false,
      error: secret.error,
      detail: secret.detail,
      secret: { name, missing: true },
    };
  }
  const typed = await engine.type({
    ...shared,
    id: args.id,
    text: secret.value,
    secretName: name,
    allowPassword: true,
    verify: args.verify,
    method: args.method,
    clear: args.clear,
  });
  const out = {
    ok: typed?.ok !== false,
    error: typed?.error,
    detail: typed?.detail,
    method: typed?.method,
    passwordField: typed?.passwordField === true,
    verified: typed?.verified,
    // 只给长度：这是回执、trace、会话日志三处共用的那个数字
    secret: { name, length: secret.value.length, source: secret.source },
  };
  if (typed?.reason) out.reason = typed.reason;
  if (typed?.note) out.note = typed.note;
  if (typed?.elapsedMs !== undefined) out.elapsedMs = typed.elapsedMs;
  return out;
}

/** 「这个目标权限比见行高」的统一一句：launch、按窗口绑定、被拦下时都用同一把尺子。 */
export function elevationNotice(target) {
  if (!target?.elevated) return '';
  const who = target.process
    ? `${target.process}${Number.isFinite(target.pid) ? ` (pid ${target.pid})` : ''}`
    : '它';
  return `⚠ ${who} 是管理员权限（${target.integrity} vs 见行 ${target.selfIntegrity}）：Windows 会拦住见行发给它的鼠标/键盘，UIA 也读不到它的控件树 —— 点它必然 INPUT_BLOCKED，**先别点、不要重试**。要操作它，先停下来**向用户要管理员权限**：问用户是否同意把见行（DSH 插件里是整个 DSH）以管理员身份重启后继续；重启会走 UAC，同意后重启并复核两端权限，拒绝就结束。MCP/接口/网页端只是确实无法提权时的备选，不要先自行切换`;
}

export function renderAction(action, result, verification) {
  const parts = [`${action} ${result?.ok ? '✓' : '✗'}`];
  if (result?.error) {
    parts.push(result.error);
    // 模态挡路时，细节里**有名字**（是哪个窗口挡的）才是可用信息，别的错误贴在后面只是噪音
    if (result.error === 'TARGET_DISABLED' && result.detail) {
      parts.push(`挡路：${short(String(result.detail).replace(/^TARGET_DISABLED:\s*/i, ''), 100)}`);
    }
    if (result.error === 'WINDOW_NOT_FOUND' && result.detail) {
      // 窗口这一层没匹配上：候选清单就是全部价值（改哪个标题、钉哪扇窗），别只丢一个码
      parts.push(short(String(result.detail).replace(/^WINDOW_NOT_MATCHED:\s*/i, ''), 220));
    }
    // 0.85.1：这几类错误的**原文**本来写得很具体（「activate needs a window target
    // (windowId/pid/windowTitle) or an element 'id'」），以前只有上面两个码会把 detail 带出来，
    // 其余一律压成「参数不对，看工具说明」—— 调用方除了原样重试没别的路（2026-11-19 实测连撞两次）。
    if (['BAD_ARGS', 'NEED_TARGET', 'WINDOW_UNRESOLVED', 'HOST_NOT_FOUND', 'HOST_BAD_OP', 'NO_VISIBLE_WINDOWS', 'STALE_ID',
      // 2026-11-21：按名字填表认不出 / 认多了 —— **候选清单**才是可用信息（以前只有一句 HINTS）
      'NOT_FOUND', 'AMBIGUOUS_TARGET'].includes(result.error) && result.detail) {
      parts.push(short(String(result.detail).replace(/^[A-Z_]+:\s*/, ''), 240));
    }
    // 2026-12-14 performAction：这只元素不支持这个动作时，原文里**写着它支持哪些** ——
    // 把那句带出来，下一步就是「换其中一个」，而不是再猜一遍。只读/禁用的原文同样有信息量。
    if (['ELEMENT_ACTION_UNSUPPORTED', 'ELEMENT_READ_ONLY'].includes(result.error) && result.detail) {
      parts.push(short(String(result.detail).replace(/^[A-Z_]+:\s*/, ''), 240));
    }
    if ((result.error === 'NOT_FOUND' || result.error === 'AMBIGUOUS_TARGET') && result.note) {
      parts.push(short(String(result.note), 200));
    }
    // 0.85.2：输入被 Windows 拦下时，后端的原文里**写着是谁拦的、两边权限各是多少**
    // （「higher-integrity process Kingdee.BOS.XPF.App (pid 53996) (integrity 0x3000, this process 0x2000)」）。
    // 2026-11-19 诊断包里这三个字全被压掉了，模型只看到 ACTION_FAILED，换着坐标点了三次 ——
    // 那一段是「为什么点不动、怎么解」的唯一证据，必须原样带到回执里。
    if (result.error === 'INPUT_BLOCKED' && result.detail) {
      const detail = String(result.detail);
      const m = /higher-integrity process (.+?) \(integrity (0x[0-9A-Fa-f]+), this process (0x[0-9A-Fa-f]+)\)/.exec(detail);
      parts.push(m
        ? `目标 ${m[1]} · 它 ${m[2]} vs 见行 ${m[3]}`
        : short(detail.replace(/^COMPUTER_USE_INPUT_UNAVAILABLE:\s*/i, ''), 240));
    }
    if (result.error === 'INPUT_UNAVAILABLE' && result.detail) {
      parts.push(short(String(result.detail).replace(/^COMPUTER_USE_INPUT_UNAVAILABLE:\s*/i, ''), 200));
    }
    // 2.26.x（未发版）：权限前置硬拦截 —— 写清「是谁、两边各是什么级别、这一步根本没执行」。
    // 没有这几句，模型只会看到 ELEVATION_REQUIRED 就去换坐标重试。
    if (result.error === 'ELEVATION_REQUIRED' && result.target) {
      const t = result.target;
      const who = t.process ? `${t.process} (pid ${t.pid ?? '?'})` : `pid ${t.pid ?? '?'}`;
      parts.push(`目标 ${who} · 它 ${t.integrity || '?'} vs 见行 ${t.selfIntegrity || '?'}`);
      parts.push('这一步没有执行：没有点击、没有按键、没有发送任何输入');
    }
    // OCR 没读到：说清「重读了几次」——一次都没读到和重读三次都读花是两回事，前者可能是还没画出来，
    // 后者是光标压着字（见 HINTS：300 ms 间隔重读多数能跨过相位）。
    if (result.error === 'OCR_TEXT_NOT_FOUND' && (Number.isFinite(result.ocrScanned) || Number.isFinite(result.ocrTries))) {
      parts.push(`扫了 ${result.ocrScanned ?? '?'} 行字 · 读了 ${result.ocrTries ?? '?'} 次${result.ocrReused === true ? '（复用 3 s 内的扫描）' : ''}`);
    }
    // B1：把「最像的那一行」直接给出来 —— 模型看到这个多数会改口重试，而不是再截一张图自己找。
    // 只给一个，并写死「只试这一个」：给多个时实测它会把每个都点一遍（2026-12-08 台架 24/26 步）。
    if (result.error === 'OCR_TEXT_NOT_FOUND' && Array.isArray(result.ocrNearby) && result.ocrNearby.length) {
      parts.push(`画面里最像的是 「${short(result.ocrNearby[0], 14)}」 —— 要点的字可能被截断、换行或认错，也可能压根不在这屏；**只试这一个**，不对就换路（see.shot 看清再点），别拿近似词一个个试`);
    }
    // 1.1.36 点前核对：拦下来时必须写清「你说的是谁、这一点上其实是谁」——
    // 只给一个错误码，模型多半会原样再点一次（那正是这次事故的复现路径）。
    if ((result.error === 'POINT_MISMATCH' || result.error === 'POINT_UNVERIFIED' || result.error === 'BLIND_POINT') && result.detail) {
      parts.push(short(String(result.detail), 240));
      parts.push('这一次**一个键都没发**，屏幕没动');
    }
    // 2026-12-23 r13：按字点单号，UIA 说这一点上是另一张单的编号（OCR 认错数字）—— 拦在点之前。
    if (result.error === 'OCR_CODE_MISMATCH') {
      if (result.detail) parts.push(short(String(result.detail), 240));
      if (result.hint) parts.push(short(String(result.hint), 220));
      parts.push('这一次**一个键都没发**，屏幕没动');
    }
  }
  if (result?.element) parts.push(`${short(result.element.name)} [${result.element.controlType || '?'}]`);
  // 点前核对过了：把「认到的是什么字」写出来，模型下一轮不用再截一张图去核对刚才点在哪。
  if (result?.checkedAt) {
    const seen = result.checkedAt;
    parts.push(`点前核对 ✓ 这一点是「${short(seen.found, 20)}」${seen.source === 'ocr' ? '（OCR 认的）' : ''} —— 与说的「${short(seen.asked, 16)}」一致`);
  }
  if (result?.blind) {
    parts.push('⚠ 盲坐标点击（allowBlindPoint 显式放行）：点之前没有核对这一点是什么，下面「落在谁身上」是事后看到的');
  }
  // 0.87.0 · grid：这条回执要能自证 —— 「哪一行哪一列、写前是什么、读回是什么」，
  // 不然调用方还得再截一张图去肉眼看有没有填进去（那正是这个动作要省掉的事）。
  if (action === 'grid' && result && (result.row || result.columns || result.rows || result.values)) {
    const by = result.matchedBy && typeof result.matchedBy === 'object'
      ? Object.entries(result.matchedBy).map(([k, v]) => `${k}=${v}`).join('、')
      : '';
    const where = result.row
      ? `第 ${result.row} 行${result.column ? `「${result.column}」` : ''}${by ? `（按 ${by} 找的）` : ''}`
      : (by ? `按 ${by}` : '网格');
    if (result.ok) {
      if (result.values && typeof result.values === 'object' && !result.column) {
        // 多列读 / 整行读：一次把「列名=值」列全，省得调用方再一列一列问
        const entries = Object.entries(result.values);
        const body = entries.length > 0
          ? entries.map(([name, value]) => `${name}=${short(String(value).trim() || '(空)', 24)}`).join(' · ')
          : '（这行没读到有名字的列）';
        parts.push(`${where} 读回 ${entries.length} 列：${short(body, 360)}✓`);
      } else {
        const now = String(result.after ?? result.value ?? '');
        const via = result.viaPick
          ? '（格内放大镜 → 候选窗 pick）'
          : result.viaF7
            ? '（F7 选择窗）'
            : result.viaLookup ? '（候选窗回填）' : '';
        parts.push(`${where} 读回「${short(now || '(空)', 40)}」✓${via}`);
      }
      if (result.rowSummary) parts.push(short(result.rowSummary, 140));
    } else {
      if (result.detail) parts.push(short(result.detail, 220));
      // 列名只认精确命中（2026-12-23）：没命中时把相近的真实列名单独点出来，写全名就能中。
      if (result.near?.length) parts.push(`相近的列名：${short(result.near.join(' · '), 160)}（要用请写完整列名）`);
      if (result.columns?.length) parts.push(`列名：${short(result.columns.join(' · '), 200)}`);
      if (result.rows?.length) parts.push(`有数据的行：第 ${result.rows.join(' / ')} 行`);
    }
    if (Number(result.ms) > 0) parts.push(`${(Number(result.ms) / 1000).toFixed(1)}s`);
  }
  // launch 的真价值是「起的是哪扇窗、拿什么 id 关它」：只报「变化：有」等于把找人这步留给调用方
  // （实测有人拿不到 pid 只能按启动时间去进程表里猜，smoke-wait 2026-11-12）。
  if (action === 'launch' && result?.ok) {
    const windows = Array.isArray(result.windows) ? result.windows : [];
    const opened = windows[0];
    if (opened) {
      parts.push(`窗口「${short(opened.name || '(无标题)', 40)}」${opened.id ?? ''}`.trim());
      const pid = opened.processId;
      if (Number.isFinite(pid) && pid > 0 && !String(opened.id ?? '').includes(`pid:${pid}`)) parts.push(`pid ${pid}`);
    } else {
      parts.push('没观察到新窗口（应用可能复用了已有窗口：用 act find scope:"desktop" controlType:"Window" 找它）');
      if (Number(result.waitedForWindow) > 0) {
        parts.push(`已等 ${(Number(result.waitedForWindow) / 1000).toFixed(1)}s 仍没等到窗口 —— 冷启动慢的应用用 see wait until:{type:"window-appears",title:"…"} 接着等，别重试 launch`);
      }
    }
    if (windows.length > 1) parts.push(`另有 ${windows.length - 1} 个新窗口`);
    // 0.85.2：启动出来的程序权限比见行高（金蝶 DeskClient 的清单是 highestAvailable，从普通权限的
    // 见行启动它会升到 0x3000）—— 之后见行点它必然 INPUT_BLOCKED，UIA 也读不到它的控件树。
    // 这句统一在回执末尾由 elevationNotice 给出；launch 只是其中一种来源。
  }
  // 0.62.0 宿主窗口（收起来 / 还回去）：这条活的价值全在「收了多久、还回来时对不对」——
  // 只回一个 ✓ 的话，人看不出窗口是不是真回了原位、前台有没有交回来。
  if (action === 'hideHost' || action === 'restoreHost') {
    const secs = (ms) => `${Math.max(0, Math.round(Number(ms) / 1000))} s`;
    const boxText = (box) => (box && [box.x, box.y, box.width, box.height].every(Number.isFinite)
      ? `(${Math.round(box.x)},${Math.round(box.y)}) ${Math.round(box.width)}×${Math.round(box.height)}`
      : '');
    if (result?.ok && action === 'hideHost') {
      if (result.noop || result.alreadyHidden) {
        parts.push(`宿主窗口本来就收着（已 ${secs(result.hiddenForMs)}），什么都没做${Number(result.ttlMs) > 0 ? ` · TTL 续到 ${secs(result.ttlMs)}` : ''}`);
      } else {
        parts.push(`窗口「${short(result.title || '(无标题)', 40)}」收到任务栏（hwnd ${result.hwnd}${Number.isFinite(result.processId) ? ` · pid ${result.processId}` : ''}${result.resolvedBy ? ` · 按${result.resolvedBy === 'ancestor' ? '祖先进程链' : result.resolvedBy === 'env' ? '环境变量' : result.resolvedBy === 'pid' ? ' pid' : ' windowId'}认的` : ''}）`);
        const box = boxText(result.rect);
        if (box) parts.push(`收起前 ${box}${result.maximized ? '（最大化）' : ''}`);
        if (Number(result.ttlMs) > 0) parts.push(`${secs(result.ttlMs)} 后自动还原（人在任务栏点一下也能马上回来）`);
        if (result.foregroundHwnd) parts.push(`前台让给「${short(result.foregroundTitle || `hwnd ${result.foregroundHwnd}`, 24)}」`);
      }
    } else if (result?.ok) {
      if (result.noop || result.alreadyRestored) {
        parts.push('本来就没收着宿主窗口，什么都没做');
      } else {
        parts.push(`窗口「${short(result.title || '(无标题)', 40)}」回来了`);
        parts.push(result.visible ? '可见 ✓' : '可见 ✗');
        if (result.rectMatches) {
          parts.push('矩形与收起前一致 ✓');
        } else {
          const was = boxText(result.rectBefore);
          const now = boxText(result.rect);
          parts.push(`矩形与收起前不一致 ✗${was && now ? `（${was} → ${now}）` : ''}`);
        }
        parts.push(result.foreground ? '前台已交回 ✓' : '前台没交回（窗口回来了，焦点不在它上面）');
        parts.push(`收了 ${secs(result.hiddenForMs)}`);
        if (result.autoRestored) parts.push('（TTL 到点自动还原的）');
      }
    }
    // 某个请求顺手把「到点的旧收起」还回去了：这件事必须说一声，不然人以为自己那扇窗还收着。
    if (result?.hostAutoRestored?.ok === true) parts.push('顺带把到点的旧收起自动还原了');
  }
  // 2026-12-14 `show`：这条动作的全部价值是「看得见了，但人的前台没被打断」——
  // 所以回执要把三件事分开说：还成没还成、前台动没动（量出来的）、置顶现在是什么状态。
  if (action === 'show') {
    const hwndBox = (box) => (box && [box.x, box.y, box.width, box.height].every(Number.isFinite)
      ? `(${Math.round(box.x)},${Math.round(box.y)}) ${Math.round(box.width)}×${Math.round(box.height)}`
      : '');
    if (result?.ok) {
      parts.push(`窗口「${short(result.title || '(无标题)', 40)}」亮出来了（hwnd ${result.hwnd}${Number.isFinite(result.processId) ? ` · pid ${result.processId}` : ''}）`);
      if (result.restored) {
        parts.push(`${result.wasMinimized ? '从最小化还原' : '从不可见变回可见'} ✓（${result.route === 'placement-noactivate' ? 'SW_SHOWNOACTIVATE 没成，改用 window placement' : 'SW_SHOWNOACTIVATE，不激活'}）`);
      } else if (result.wasMinimized) {
        parts.push('还挂着最小化 ✗');
      } else {
        parts.push('本来就可见，只动了 z 序');
      }
      const rect = hwndBox(result.rect);
      if (rect) parts.push(rect);
      if (result.foregroundUnchanged === true) {
        parts.push(`前台没动 ✓（还是 hwnd ${result.foregroundBefore}${result.focusedNow ? '，恰好就是这扇窗' : ''}）`);
        if (result.targetActivatedItself === true) parts.push('还原时这扇窗自己抢了一下前台，已当场还回原来那扇');
      } else if (result.foregroundUnchanged === false) {
        if (result.targetActivatedItself === true) {
          parts.push(`前台被这扇窗自己抢走了（hwnd ${result.foregroundBefore} → ${result.foregroundAfter}，它自己的程序在还原时 Activate），还回去没成功 —— 人如果在别处打字，焦点可能已经换了，必要时请人点回去`);
        } else {
          parts.push(`前台变了（hwnd ${result.foregroundBefore} → ${result.foregroundAfter}）—— 这条动作不该动前台，如实报出来，接着看屏幕再决定下一步`);
        }
      }
      if (result.topmostNow === true) parts.push('已置顶（topmost）');
      else if (result.topmostRequested === false) parts.push('置顶已撤掉（非置顶）');
      else parts.push('非置顶，只抬到 z 序最上面');
      if (typeof result.stateCleared === 'string' && result.stateCleared) parts.push('顺带把它「收着」的状态账清掉了（窗口已经亮回来）');
    } else if (result?.error === 'SHOW_FAILED') {
      parts.push('亮不出来：ShowWindow(SW_SHOWNOACTIVATE) 与 SetWindowPlacement 都没把它从最小化里弄出来');
      parts.push('两条路：① 请人在任务栏点一下那扇窗（只有人稳）；② 真要它拿前台就用 activate（会抢前台，做完记得把人的窗口还回去）');
    }
  }
  // 2026-12-14 `listActions`：这条动作的全部价值是「动手之前就知道该用哪个动作、它现在什么状态」。
  // 所以回执要按**能照抄的形状**给：动作名 + 状态；再点明「按 id 直接 click 会走哪一条」。
  // 2026-12-14（2.20.0）`elementValue`：只读一个控件当前值。三档都要说清 ——
  // 读到了、有 ValuePattern 但值是掩码（只报长度，别把密码往提示词里带）、根本没有 ValuePattern（给替代路线）。
  if (action === 'elementValue' && result && !result.error) {
    const who = result.name ? `「${short(result.name, 30)}」` : (result.id ? short(String(result.id), 34) : '元素');
    if (result.hasValuePattern !== true) {
      parts.push(`${who} 没有 ValuePattern：读不到值 —— 要文字用 find（名字在回执里）/ msaa，要画面上的字用 see({action:"ocr"})`);
    } else if (result.masked) {
      parts.push(Number.isFinite(result.valueLength)
        ? `${who} 的值是掩码（密码 / 隐藏内容）：只报 ${result.valueLength} 个字符`
        : `${who} 是密码框：内容不返回（provider 拒绝读值，别指望用它读密码）`);
    } else if (result.value === '' || result.value === null) {
      parts.push(`${who} 现在是空的`);
    } else {
      parts.push(`${who} 值「${short(String(result.value), 60)}」`);
    }
  }
  if (action === 'listActions' && result?.ok) {
    const who = `「${short(result.name || '(无名字)', 40)}」`;
    const kind = result.controlType || '控件';
    parts.push(`${who}${kind}${result.automationId ? ` · ${result.automationId}` : ''} · ${result.elementId ?? ''}`.trim());
    if (result.isEnabled === false) parts.push('当前禁用：先让它可用（或 force:true 硬发一次）');
    if (result.isOffscreen === true) parts.push('当前不在可见区：先 scrollIntoView，不然点也点不到');
    const actions = Array.isArray(result.actions) ? result.actions : [];
    if (actions.length) {
      parts.push(`能做：${actions.map((a) => {
        const st = a?.state === undefined || a?.state === null || a?.state === '' ? '' : `=${a.state}`;
        return `${a?.name}${st}`;
      }).join(' · ')}`);
    } else {
      parts.push('它一个 pattern 都没有：只能 click（真点击）或走键盘 —— 这两种会抢前台/动鼠标，先想清楚再发');
    }
    if (result.recommended) parts.push(`按 id 直接 click 会走 ${result.recommended}（固定链先试 invoke → toggle → select → expand/collapse）`);
    else if (actions.length) parts.push('按 id 直接 click 在它身上**没有** pattern 可走，会退成真点击（坐标 + 鼠标）');
    if (typeof result.states?.value === 'string' && result.states.value) {
      parts.push(`当前值：${short(result.states.value, 40)}${result.states.isReadOnly === true ? '（只读）' : ''}`);
    }
    // 2026-12-14 有 TextPattern 的元素另外报当前选区：selectText 之前先知道「现在选着哪儿」。
    if (typeof result.states?.selection === 'string' && result.states.selection) {
      parts.push(`当前选区：${short(result.states.selection, 40)}（${result.states.selectionLength ?? 0} 字）`);
    }
  } else if (action === 'listActions' && result && !result.ok) {
    if (result.error === 'STALE_ID') parts.push('这个 id 已失效：重新 find / element_at 再问一次（窗口重建过就是这样）');
    else if (result.error === 'BAD_ARGS') parts.push('要带 id：find / element_at / msaa 回执里的那个元素 id');
  }
  // 2026-12-14 `performAction`：判据不是「发出去了」，是**读回来的状态变没变**。
  // changed:false 必须说成「没生效、别再原样重试」，不然这条动作就白加了。
  if (action === 'performAction' && result?.ok) {
    const who = result.elementName ? `「${short(result.elementName, 30)}」` : (result.elementId ? short(result.elementId, 34) : '元素');
    parts.push(`按名执行了 ${result.pattern}${who ? ` · ${who}` : ''}${result.method ? `（${result.method}）` : ''}`);
    const key = result.stateKey;
    const before = key ? result.before?.[key] : undefined;
    const after = key ? result.after?.[key] : undefined;
    // selectText 单独说：判据不是「状态变了」，是「选中的就是要求的那段」——
    // 同一段选第二次 changed 还是 false，但那也算选对了。
    if (result.pattern === 'selectText') {
      const want = short(result.requestedText ?? '', 40);
      if (result.selected === true) {
        parts.push(`选中的就是「${want}」${result.changed === false ? '（本来就选着这一段）' : ''}`
          + '：接着 type 只替换这一段，不用全选重打');
      } else {
        parts.push(`⚠ 没选到「${want}」：读回来的选区是「${short(result.after?.selection ?? '', 40)}」——`
          + ' 别接着 typing（字会落在别处）：先用 find 看这段的真文字，或改 prefix / suffix');
      }
    } else if (result.changed === true) {
      parts.push(`状态真的变了：${key} ${String(before)} → ${String(after)}`);
    } else if (result.changed === false) {
      parts.push(`⚠ 状态没变（${key} 还是 ${String(after)}）—— 动作发出去了但界面没跟：别原样重试；`
        + '先 act({action:"listActions",id}) 看它现在支持什么，或先 scrollIntoView / show 再发一次');
    } else if (key && String(before ?? '') !== String(after ?? '')) {
      parts.push(`读回：${key} ${String(before)} → ${String(after)}`);
    } else {
      parts.push('这类动作没有可读状态（invoke 就是按一下）：动没动看屏幕 —— 别把「发出去了」当成「成了」');
    }
    if (result.foreground) parts.push(`前台：${result.foreground}`);
    if (result.pointer) parts.push(`指针：${result.pointer}`);
  } else if (action === 'performAction' && result && !result.ok) {
    if (result.error === 'ELEMENT_ACTION_UNSUPPORTED') {
      parts.push('这一步**一个键一个鼠标都没发**：它不支持这个动作。别换着名字硬试同一个元素 —— 按上面那句「它支持…」挑一个，或改用 click');
    } else if (result.error === 'ELEMENT_READ_ONLY') {
      parts.push('控件是只读的，值写不进去：这条不算失败，是「这里本来就不让改」—— 找真正的编辑框，或把字打进别的字段');
    } else if (result.error === 'TEXT_NOT_UNIQUE') {
      parts.push('这段字在这里出现多次：补 prefix / suffix（紧挨着的前文 / 后文，照抄、空格都算），或把 text 写长一点'
        + ' —— 这次一段都没选，别接着 typing');
    } else if (result.error === 'TEXT_NOT_FOUND') {
      parts.push('这段字没找到（按字面比、不分大小写，不是正则）：多半是空格或换行跟控件里的不一样 ——'
        + ' 先用 find / listActions 看真文字，或改用键盘');
    }
  }
  // 0.86.0 · D4 抬前台失败：这是**产品的**一件事，不是「再试一次」——
  // 2026-11-19 的诊断包里，模型撞到前台锁之后自己去 shell 里调 ShowWindow / SetWindowPos 硬抢，
  // 把人的窗口顺序打乱了、还没真到前台。所以这三条路必须在回执里直接给全，
  // 并且明写「别用 shell 硬抢」—— 模型看得见的那句话才是行为约束。
  if (action === 'activate' && result?.error === 'NO_FOREGROUND') {
    const fg = result.foreground && typeof result.foreground === 'object' ? result.foreground : null;
    parts.push('现在**没有前台窗口**（GetForegroundWindow 为空）：桌面被锁屏 / UAC 安全桌面占着，或这个会话不是活动会话');
    if (fg?.note) parts.push(String(fg.note));
    parts.push('先把桌面恢复（解锁、在 UAC 框上点一下、回到这个会话），再重试这一步；这时换后台投递没有意义（桌面被占住时消息同样不会生效，只会得到「发了但没动」的假象）');
  } else if (action === 'activate' && result?.error === 'FOREGROUND_LOCKED') {
    const fg = result.foreground && typeof result.foreground === 'object' ? result.foreground : null;
    if (fg) {
      parts.push(`当时的前台：hwnd ${fg.hwnd}${fg.processId ? ` · pid ${fg.processId}` : ''}${fg.title ? ` · 「${short(fg.title, 30)}」` : ''}${fg.minimized ? ' · 最小化' : fg.visible ? '' : ' · 隐藏'}${fg.inputDesktop ? ` · 输入桌面 ${fg.inputDesktop}` : ''}`);
    }
    parts.push('Windows 的前台锁不让它上来（不是参数错，也不是权限不够）');
    parts.push('三条路，按顺手程度挑：'
      + '① 再调一次 activate（见行已经试过点它的标题栏）；'
      + '② 请人点一下任务栏里那扇窗，或在那扇窗上点一下 —— 这一步只有人稳；'
      + '③ 只是要读字就别要前台：find / status / element_at 带 windowId 在后台也能读');
    parts.push('别用 shell 去 ShowWindow / SetWindowPos / SetForegroundWindow 硬抢：那会打乱用户的窗口顺序，而且抢来也不是真前台');
  } else if (action === 'activate' && result?.ok) {
    // 成功也带一句「现在真在前面吗」：UIA 说没有键盘焦点时，后面打字会落到别处（前台锁的半成品状态）。
    if (result.focusedNow === false) parts.push('到前台了，但键盘焦点还不在它上面：先在这扇窗里点一下再打字');
    else if (result.via === 'titlebar-click') parts.push('（常规激活被拒，点了一下它的标题栏才上来）');
  }
  // 0.63.0 窗口清单：这条动作的全部价值是「数得清几扇窗、谁在前台、谁和谁重合」——
  // 所以每行照抄能直接当 windowId 用的 `uia:hwnd:<hwnd>`，别让人再去 find 一遍。
  if (action === 'listWindows') {
    const rows = Array.isArray(result?.windows) ? result.windows : [];
    const boxText = (r) => (r && [r.x, r.y, r.width, r.height].every(Number.isFinite)
      ? `(${Math.round(r.x)},${Math.round(r.y)}) ${Math.round(r.width)}×${Math.round(r.height)}`
      : '');
    if (result?.ok) {
      if (result.scope === 'desktop') {
        // 0.85.1：没给 pid = 数整个桌面。这一行是「我手里一个 pid 都没有，屏幕上到底有哪些窗」的答案。
        parts.push(`桌面共 ${rows.length} 个可见顶层窗口（Z 序，最上在前）`);
      } else {
        parts.push(`pid ${result.processId} 有 ${rows.length} 个可见顶层窗口（Z 序，最上在前）`);
      }
      if (rows.length) {
        const lines = rows.map((w, i) => `${i + 1}. uia:hwnd:${w.hwnd} · ${short(w.title || '(无标题)', 40)} · ${short(w.className || '?', 32)} · ${boxText(w.rect)} · pid ${w.processId} · ${w.foreground ? '前台' : '后台'}${w.minimized ? ' · 最小化' : ''}${w.self ? ' · 见行自己' : ''}${w.responsive === false ? ' · 不响应' : ''}`);
        parts.push(`\n${lines.join('\n')}`);
      }
      const selfRows = rows.filter((w) => w.self);
      if (result.scope === 'desktop') {
        parts.push(`标了「见行自己」的 ${selfRows.length} 扇别当目标程序；剩下那些里挑标题对的那扇，把它的 uia:hwnd:<号> 当 windowId 传给 act / see`);
      }
      const dups = Array.isArray(result.duplicates) ? result.duplicates : [];
      if (dups.length) {
        const total = dups.reduce((n, d) => n + (Array.isArray(d.hwnds) ? d.hwnds.length : 0), 0);
        parts.push(`有 ${dups.length} 组窗口位置完全一样（共 ${total} 个 · 典型：同一个弹层被连点出来好几个）；误开的用 act close 收掉（=取消），别接着点`);
      }
      if (rows.length && !rows.some((w) => w.foreground)) {
        const fg = result.foreground && typeof result.foreground === 'object' ? result.foreground : null;
        if (!fg || fg.isNull) {
          parts.push('⚠ 当前**没有前台窗口**（GetForegroundWindow 为空）：桌面可能锁屏 / 有 UAC 安全桌面 / 会话不是活动会话 —— 上面这些窗都在后台，先恢复桌面再操作');
        } else {
          parts.push(`⚠ 当前前台是 hwnd ${fg.hwnd}${fg.processId ? ` · pid ${fg.processId}` : ''}${fg.title ? ` · 「${short(fg.title, 30)}」` : ''}（${fg.minimized ? '最小化' : fg.visible ? '可见' : '隐藏'}，不在这批行里）；先 activate 目标窗口，或传 includeMinimized:true 看最小化的那些`);
        }
      }
    }
  }
  // 2026-12-03 剪贴板 / 进程：回执要能直接当数据用 —— 剪贴板的**内容**、查到的进程行。
  // 只回一句「clipboardRead ✓」的话，模型下一件事永远是「再读一遍」，等于这两条白做。
  if (action === 'clipboardRead' && result?.ok) {
    const text = String(result.text ?? '');
    parts.push(`${result.chars ?? text.length} 字${result.hasFiles ? ' · 还带着文件列表（只报了字，文件没搬）' : ''}`);
    parts.push(text ? `\n${short(text, 600)}` : '（剪贴板是空的）');
  }
  if (action === 'clipboardWrite' && result?.ok) {
    parts.push(`${result.chars ?? 0} 字放上剪贴板`);
    parts.push(result.verified === true
      ? `读回一致（${result.readbackChars ?? 0} 字）`
      : `⚠ 读回不一致（${result.readbackChars ?? 0} 字）—— 别直接粘，先 clipboardRead 看一眼是什么`);
    if (result.note) parts.push(short(String(result.note), 160));
  }
  if (action === 'processes' && result?.ok) {
    const rows = Array.isArray(result.processes) ? result.processes : [];
    const filter = [];
    if (result.filter?.name) filter.push(`名字含「${result.filter.name}」`);
    if (Number(result.filter?.pid) > 0) filter.push(`pid ${result.filter.pid}`);
    parts.push(`${filter.length ? `${filter.join(' · ')}：` : ''}${result.count ?? rows.length} 个${result.truncated ? `（共 ${result.total}，只列前 ${rows.length}）` : ''}`);
    if (rows.length) {
      parts.push(`\n${rows.map((p) => `${p.pid} · ${short(p.name || '?', 40)} · ${short(p.title || '(没有窗口标题)', 40)} · ${Math.round(Number(p.memoryMB) || 0)} MB · ${p.startedAt || '?'}`).join('\n')}`);
    } else {
      parts.push('一个都没匹配到（allowEmpty 放行的）：核对程序名，别当偶发失败重试');
    }
  }
  if (result?.method) parts.push(`via ${result.method}`);
  // 投给了谁（2026-12-03）：后台点击会按坐标下沉到点下的子控件，只写「消息发出去了」等于没说。
  // 只跟投递类动作（有 method 的 click/type/key/scroll）走，hideHost/launch 自己已经写过 hwnd。
  if (Number(result?.hwnd) > 0 && result?.method) parts.push(`hwnd ${result.hwnd}`);
  // 「投递没验」要在成功回执里说出来（2026-12-02 · 清单 B1）：PostMessage、以及把点击直接发给
  // 元素自己（BM_CLICK / UIA 模式），都是「消息或调用发出去了」，界面到底动没动只有验收或截图知道。
  // 以前这类 note 只进 meta，模型看见的是 `click ✓ via postmessage` 然后接着往下走。
  if (result?.ok && result?.verified === false && result?.note
    && /background|postmessage/i.test(String(result.method ?? ''))) {
    parts.push(short(String(result.note), 220));
  }
  if (result?.point) parts.push(`@${result.point.x},${result.point.y}`);
  if (result?.ocrMatch) {
    const m = result.ocrMatch;
    parts.push(`点字「${short(m.text, 14)}」${m.fuzzy ? `（${m.degraded ? '近似命中：整行相似、首字相同' : 'OCR 认错'} ${m.distance} 字：问的是「${short(m.asked, 12)}」）` : ''}${m.candidates > 1 ? `（${m.candidates} 处同名，取第 ${m.nth}）` : ''}${m.control ? ` [${m.control}]` : ''}`);
  }
  // 坐标动作落在谁身上（0.86.0 · D6）：**先说窗口名，再说窗口里那一点是什么**。
  // 2026-11-17 实测（金蝶那种自绘窗口里裸坐标猜偏）：点下没有可命名控件时原来回
  // 「落在「pid 31644」」——读起来像「点到了东西」，模型会当成功继续往下走。
  // 现在把顶层窗口标题顶出来：这一下点了哪扇窗，是能直接看出「点错了窗口」的那条信息。
  if (result?.pointOn && (result.pointOn.windowTitle || result.pointOn.name || result.pointOn.processId)) {
    const where = result.pointOn.windowTitle
      ? `「${short(result.pointOn.windowTitle, 24)}」窗口`
      : (result.pointOn.processId ? `pid ${result.pointOn.processId} 的窗口` : '');
    const what = result.pointOn.name
      ? `，落在「${short(result.pointOn.name, 16)}」${result.pointOn.controlType ? ` [${result.pointOn.controlType}]` : ''}`
      : '，这一点上没有可命名的控件或文字（坐标猜偏就用 find / ocr 定位再点，别接着猜）';
    parts.push(`这一下点在${where}${what}`);
    if (result.pointOn.differsFrom) {
      parts.push(`⚠ 不是你要操作的那个窗口（「${short(result.pointOn.differsFrom, 24)}」）：确认没点错；要它就先 activate 再动手`);
    }
  }
  // 2.6.0 · K「落点回证」：坐标 / OCR 点击没有控件身份 —— 这一句是「歪了没有」的唯一直接证据。
  // 与上一句（pointOn = 点**前**那一刻这个点归谁）配着看：点前点后不一样，说明这一下确实把画面动了；
  // 点前点后都空，或者点后是空白，就是「点歪了」，不是「点了没生效」。
  if (result?.landing) {
    const L = result.landing;
    const before = result.pointOn?.name ? String(result.pointOn.name) : '';
    if (L.name) {
      const now = `「${short(L.name, 20)}」${L.controlType ? ` [${L.controlType}]` : ''}`;
      if (before && before !== L.name) parts.push(`点后落点变成${now}（点前是「${short(before, 20)}」）`);
      else parts.push(`点后落点仍是${now}`);
    } else if (L.error) {
      parts.push(`点后落点读不出来（${L.error}）—— 别据此判断点中没点中，要用就再 find / see 一次`);
    } else if (L.controlType) {
      // 无名容器：UIA 在这一点的最深元素是窗口自己的一块 Pane（自绘界面、空白的表体区都这样）。
      // 不喊「点歪了」—— 自绘控件本来就没名字，冤枉它会让人不敢用坐标点；只把实情写清楚。
      parts.push(`点后落点上没有可命名的控件（只有 ${L.controlType} 容器${L.ownerTitle ? `，在「${short(L.ownerTitle, 20)}」里` : ''}）—— 自绘界面常见；成没成要看下一步界面有没有变，别只凭这一下当成功`);
    } else {
      const where = L.ownerTitle ? `只落在「${short(L.ownerTitle, 20)}」窗口的空白处` : '落在没有元素的空白处';
      parts.push(`⚠ 点后落点上没有控件：${where} —— 这一下没点中任何东西，别当成功继续走`);
    }
  }
  // drag 的起终点与轨迹点数（「拖到了哪」是它唯一可自证的实情）
  if (result?.from && result?.to) {
    parts.push(`${result.from.x},${result.from.y} → ${result.to.x},${result.to.y}${Number.isFinite(result.points) ? `（${result.points} 点）` : ''}${result.directionText ? ` · ${result.directionText}` : ''}`);
  }
  if (result?.ocrAnchors) {
    const { from, to } = result.ocrAnchors;
    const bits = [];
    if (from) bits.push(`起点「${short(from.text, 12)}」`);
    if (to) bits.push(`终点「${short(to.text, 12)}」`);
    if (bits.length) parts.push(`按字 ${bits.join(' / ')}`);
  }
  // type 的三段实情：焦点到底落没落上、内容读回来对不对
  if (result?.focusVia) parts.push(`焦点 ${result.focusVia}${result.targetFocused === false ? '（未确认）' : ''}`);
  // 按名字定位时点名「填进了哪个框」——选错控件的唯一可视证据就在这一句
  if (result?.typedTarget?.name) {
    parts.push(`目标「${short(result.typedTarget.name, 20)}」${result.typedTarget.controlType ? ` [${result.typedTarget.controlType}]` : ''}`);
  }
  // 0.29.0 · D：凭据打字 —— 只说「打了几位、从哪来」，值一个字都不出现
  if (result?.secret?.missing) parts.push(`凭据「${result.secret.name}」本机没有（先 secret set 或设环境变量 ${envKeyFor(result.secret.name)}）`);
  else if (result?.secret && Number.isFinite(result.secret.length)) {
    parts.push(`已输入 ${result.secret.length} 个字符（secret:${result.secret.name}，来自${result.secret.source === 'env' ? '环境变量' : '本机凭据库'}，内容不显示）`);
  }
  if (result?.passwordField) parts.push('目标是密码框');
  if (result?.cleared) parts.push('先全选替换');
  // 读回三档只对「打进字」有意义（`verifiedBy` 由 type 的读回逻辑写）。
  // click / scroll / drag / keypress 回执里的 `verified:false` 说的是**投递没验**（2026-12-02 · B1），
  // 不是「读回不一致」—— 混在一起会把「后台投出去、界面没动」念成「填错字了」。
  if (action === 'type' || result?.verifiedBy) {
    if (result?.verified === true && result?.exact === false) parts.push('读回包含（可能是叠加）');
    else if (result?.verified === true) parts.push('读回一致');
    else if (result?.verified === false) parts.push(`读回不一致（${result.valueLength ?? '?'} 字）`);
    else if (result?.verifiedBy === 'value-readback-unavailable') parts.push('读回：控件不给内容');
  }
  if (result?.elapsedMs !== undefined) parts.push(`${result.elapsedMs}ms`);
  // 0.85.2 / 2.27.0：launch 或按窗口绑定时发现目标权限更高，就在**发生那一步**说清楚，
  // 别等几次点击都失败、模型换着坐标重试之后才让人知道（2026-11-19 诊断包）。
  const elevation = elevationNotice(result?.elevatedTarget);
  if (elevation) parts.push(elevation);
  if (verification) parts.push(verifyText(verification));
  // 「变化：有」不等于「就是这件事」—— expect 是唯一能把变化归因到具体文案的判据
  if (verification?.expect) parts.push(expectText(verification.expect));
  // 0.86.0 · D4：前台锁的「怎么办」已经在上面按动作写全了（三条路 + 别硬抢），这里不再叠一遍 HINTS。
  // noGenericHint：这条错误的 detail/note 已经把「怎么办」说到点子上了（按名字找控件那两条），
  // 再叠一句通用 HINTS 只会把可用信息淹没。
  // 具体错误自带的 hint 比通用 HINTS 准（ELEMENT_NOT_FOUND 的 MenuItem 提示就是这么来的）。
  const hint = result?.ok || result?.noGenericHint || result?.error === 'FOREGROUND_LOCKED' || result?.error === 'NO_FOREGROUND' ? '' : ` · ${result?.hint || HINTS[result?.error] || ''}`.trimEnd();
  return parts.join(' · ') + hint;
}

/**
 * 「动作之后屏幕上该出现的那句话」核对结果 → 一句人话。
 * 四种状态必须分开说：出现在变化区（可归因）/ 出现了但不在变化区（可能是旧内容）/ 没出现 / 没法判断。
 */
export function expectText(expect) {
  if (!expect) return '';
  // 0.18.0：值判据（UIA ValuePattern）。像素差分看不见值的变化，这一行才是「值真的进去了」的硬证据。
  if (expect.kind === 'value') {
    const now = expect.masked ? `•••• ${String(expect.value ?? '').length} 字` : `「${short(String(expect.value ?? ''), 24)}」`;
    if (expect.found === 'changed') {
      const was = expect.beforeValue !== undefined && expect.beforeValue !== null
        ? `「${short(String(expect.beforeValue), 24)}」`
        : (expect.beforeLength !== undefined ? `${expect.beforeLength} 字` : '?');
      return `期望值变化 ✓ ${was} → ${now}`;
    }
    if (expect.found === 'unchanged') return `期望值变化 ✗ 值没变（还是 ${now}${expect.text ? '' : '；像素变了也不等于值进了'}）`;
    if (expect.found === 'contains') return `期望值含「${short(expect.text, 16)}」✓ 现在是 ${now}`;
    if (expect.found === 'absent') return `期望值含「${short(expect.text, 16)}」✗ 现在是 ${now}`;
    if (expect.found === 'unavailable') return `期望值：这套控件读不到值（${short(expect.note, 60)} · 改用 expect:"屏幕上那句话"）`;
    return `期望值 没法核对（${short(expect.note, 60)}）`;
  }
  const label = `期望「${short(expect.text, 16)}」`;
  if (expect.found === 'in-change') return `${label} ✓ 出现在变化区${expect.box ? formatBBox(expect.box) : ''}${expect.note ? `（${short(expect.note, 40)}）` : ''}`;
  if (expect.found === 'unattributed') return `${label} ✓ 出现在目标窗口${formatBBox(expect.box)}，但这次没测到屏幕变化（变化太小/太快）`;
  if (expect.found === 'found') return `${label} ✓ 出现了（没有变化区可比对，归因不上）`;
  if (expect.found === 'outside-change') return `${label} 出现了但不在变化区${formatBBox(expect.box)}（变化区 ${formatBBox(expect.changeBox) || '-'} · 可能是旧内容）`;
  if (expect.found === 'unknown') return `${label} 没法核对（${short(expect.note, 60)}）`;
  return `${label} ✗ 没出现${Number.isFinite(expect.scanned) ? `（扫了 ${expect.scanned} 行字）` : ''}`;
}

export function formatBBox(box) {
  if (!box || ![box.x, box.y, box.w, box.h].every(Number.isFinite)) return '';
  return `(${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.w)}×${Math.round(box.h)})`;
}

// ---- 变化区文字（2.9.3 · 效率：把「看一眼」并进动作回执）----
// 实测（2026-12-08 基线）：一轮 47 个动作里 19 个是 `see.shot`/`see.ocr`，其中一半是「干完再看一眼」。
// 变化框本来就算得出来，顺手认一遍框内的字，就等于替模型回答了「这块刚变成什么」。
// 只读、只认字、失败当没有（绝不改任何验证判据），所以不会让「点了没生效」被误判成生效。
const CHANGE_TEXT_MAX_CHARS = 240;
// 2026-12-08 实机（Notepad）：变化框有三种典型大小 —— 整屏 2.57 M / 2.89 M px、窗口 1.45 M px。
// 门槛取 2.0 M：**窗口级认，整屏级不认**（整屏那两例都是抬窗/切前台，认出来等于让模型再看一遍全屏）。
const CHANGE_TEXT_MAX_AREA = 2_000_000;

export async function readChangeText(engine, target, bbox, { maxChars = CHANGE_TEXT_MAX_CHARS } = {}) {
  if (!engine || !bbox || ![bbox.x, bbox.y, bbox.w, bbox.h].every(Number.isFinite)) return null;
  if (bbox.w < 12 || bbox.h < 8) return null;
  if (bbox.w * bbox.h > CHANGE_TEXT_MAX_AREA) return null;
  let raw = null;
  try {
    raw = await engine.ocr({
      ...target,
      scope: 'window',
      crop: { x: Math.round(bbox.x), y: Math.round(bbox.y), width: Math.round(bbox.w), height: Math.round(bbox.h) },
      maxLines: 60,
    });
  } catch { return null; }
  if (!raw?.ok) return null;
  const seen = new Set();
  const picked = [];
  for (const line of (Array.isArray(raw.lines) ? raw.lines : [])) {
    const text = String(line?.text ?? '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    picked.push(text);
    if (picked.join('｜').length >= maxChars) break;
  }
  if (!picked.length) return null;
  const joined = picked.join('｜');
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}…` : joined;
}

// ---- 元素仓库（P1#4）----
// 「点/填某个有名字的控件」这件事，每轮都要先是 find（全树 FindAll，0.65–1.6 s）再动手。
// 金蝶这种界面一轮里同一批控件要碰好几次（比如「保存」在 C 段被点 2 次、名称框每轮都要找），
// 所以把「窗口目标 + 控件类型 + 名字」→ UIA id 记下来，下次命中直接用 id：
// 先用 element_info 复核（元素还在、名字还对，0.2–0.4 s），比 find 便宜一半以上。
// 安全性：click 走 id 时后端按元素**当前**矩形算点，窗口挪动不会点偏；元素没了就是 STALE_ID，
// 仓库条目当场作废、回落到 find，所以最坏情况只是白付一次 element_info。
const ELEMENT_REPO = new Map();
const REPO_TTL_MS = 10 * 60 * 1000;
const REPO_MAX = 240;

function repoKey(shared, controlType, needle) {
  const scope = shared?.windowId ? `w:${shared.windowId}`
    : shared?.pid ? `p:${shared.pid}`
      : shared?.windowTitle ? `t:${shared.windowTitle}`
        : 'w:-';
  return `${scope}|${controlType}|${needle}`;
}

function repoGet(key) {
  const entry = ELEMENT_REPO.get(key);
  if (!entry) return null;
  if (Date.now() - Number(entry.at ?? 0) > REPO_TTL_MS) { ELEMENT_REPO.delete(key); return null; }
  return entry;
}

function repoSet(key, entry) {
  if (ELEMENT_REPO.size >= REPO_MAX) {
    const oldest = ELEMENT_REPO.keys().next();
    if (!oldest.done) ELEMENT_REPO.delete(oldest.value);
  }
  ELEMENT_REPO.set(key, { ...entry, at: Date.now(), hits: 0 });
}

function repoForget(key) {
  ELEMENT_REPO.delete(key);
}

export function repoStats() {
  const now = Date.now();
  let live = 0;
  let hits = 0;
  for (const entry of ELEMENT_REPO.values()) {
    if (now - Number(entry.at ?? 0) <= REPO_TTL_MS) live += 1;
    hits += Number(entry.hits ?? 0);
  }
  return { size: ELEMENT_REPO.size, live, hits };
}


/**
 * 「画面里最像的那一行」（B1，2026-12-08）：OCR 没命中时别再只说「扫了 N 行字」——
 * 模型下一句几乎总是再截一张图自己找（实测 47 步那轮里"看"占了 19 步）。
 * 这里就从**已经扫过的那批行**里挑最接近的，让它当轮就能改口（截断/换行/认错字是最常见的三因）。
 *
 * 判据：完全包含算 0；否则取「与目标等长的滑窗」里编辑距离最小的那格。
 *
 * **2026-12-08 收紧（有实测）**：原来一次给 3 个、门槛是「目标字的一半」，同题台架实测
 * B1 两轮 24/26 步、是最差的一档（对照组 14/11 步）—— 给 3 个候选等于给三条饵，
 * 模型真的会照着一个个去试。所以：**只给 1 个**，且距离必须 ≤1（目标字少于 3 个时要求完全一致）。
 * 差一个字以外的一律不给 —— 宁可让它换路（see.shot），也别让它顺着近似的字乱点。
 */
export function nearbyOcrLines(raw, needle, limit = 1) {
  const want = lowerText(squeezeText(needle));
  if (!want) return [];
  // 只认「差一个字以内」：目标字短（<3）时连一个字都不许差，否则任意单字都能挤进来
  const cutoff = want.length >= 3 ? 1 : 0;
  const scored = [];
  for (const line of Array.isArray(raw?.lines) ? raw.lines : []) {
    const text = String(line?.text ?? '').trim();
    if (!text) continue;
    const flat = lowerText(squeezeText(text));
    let distance = editDistance(want, flat);
    if (flat.includes(want)) distance = 0;
    // 屏幕上只画出了目标字的一部分（被截断 / 只剩「提交」而你要「提交审核」）：这条多半就是要找的地方，
    // 记 1 分（让完全一致的那行排在它前面），别当 0 分——0 分会让半截字压过真正的命中。
    else if (want.includes(flat) && flat.length >= 2) distance = 1;
    else {
      for (let i = 0; i + want.length <= flat.length; i += 1) {
        distance = Math.min(distance, editDistance(want, flat.slice(i, i + want.length)));
      }
    }
    if (distance > cutoff) continue;
    scored.push({ text, distance, y: Number(line?.box?.y ?? 0), x: Number(line?.box?.x ?? 0) });
  }
  scored.sort((a, b) => a.distance - b.distance || a.y - b.y || a.x - b.x);
  const seen = new Set();
  const out = [];
  for (const row of scored) {
    if (seen.has(row.text)) continue;
    seen.add(row.text);
    out.push(row.text);
    if (out.length >= limit) break;
  }
  return out;
}

// 3 s 内同一窗口 + 同一目标字的扫描结果复用（B1）：只复用「上一把没点成」的那次读 ——
// 点成了屏幕就变了，拿旧画面点新位置是事故。所以命中成功后立刻作废。
const OCR_SCAN_TTL_MS = 3000;
let lastOcrScan = null;
function ocrScanKey(target, needle) {
  const win = target?.hwnd ?? target?.pid ?? target?.windowTitle ?? target?.title ?? '';
  return `${String(win)}\u0000${String(target?.processId ?? '')}\u0000${needle}`;
}

/**
 * 用「屏幕上的字」当点击目标：OCR 一次，挑出包含 query 的**词/词组**，按 anchor 取点。
 *
 * 为什么要有它：坐标点击的输入是「我算出来的像素」。人一估算就点空（2026-11-09 金蝶单选圈
 * 连点三次没选中，就是估 y 估偏了）。这里把「算坐标」换成「报文字」——坐标由 OCR 自己给。
 *
 *   ocr: '下推'            → 点这串字自己的中心
 *   ocrAnchor: 'left'     → 点这串字左边（要点头像/单选圈这类文字左侧的控件）
 *   ocrNth: 2             → 同名有多处时点第 2 处（1 起）
 *   dx / dy               → 取点后再补一次位移（少数控件文字和热区有固定错位时用）
 */
export async function resolveOcrPoint(engine, args, target) {
  const needle = squeezeText(args.ocr);
  if (!needle) return { error: 'BAD_ARGS' };
  let raw = null;
  let lines = [];
  let tries = 0;
  // 一次没读到不算「画面上没有」：OCR 在光标/选区旁边会抖（实测同一句 ZEBRA 8 帧里 2 帧读对、
  // 6 帧读成「ZEBPuAl」），而且粘贴/重绘没落地的那几百毫秒里必然读不到。读不到就再读一次，
  // 三次都没有才报 OCR_TEXT_NOT_FOUND —— 报「找不到」比多付 1 s 贵得多（人会退回猜坐标）。
  //
  // 间隔为什么是 300 ms 而不是 150 ms（2026-11-11 实测）：光标约 530 ms 闪一个来回，
  // 150 ms 的三次重读全部落在「光标亮着」的同一相位上 → 三次结果一模一样、等于没重读；
  // 300 ms 才能跨到「光标灭」的相位（0.5 s 间隔的采样里 8 次有 2 次读对，正说明是相位问题）。
  // 代价只落在「本来就要失败」的那条路上，读得到就是一次。
  const OCR_RETRY_MS = 300;
  // 命中即停，**近似/容错命中也算命中**（0.11.11 实测，别再提「近似命中不早退」）：
  //   台架三类查询各连读 20 帧（精确/容错/近似）、记事本光标压在词上再 20 帧，共 100 帧里
  //   首帧落到 approx/fuzzy 之后**没有一帧升级成精确**，框也一个像素没变 —— 所以「再补读一次换更准的框」
  //   收益为 0，多付 300 ms 是纯亏。重读只服务「首帧空读」（重绘/粘贴还没落地那种）。
  let reads = 0;
  let reused = false;
  const scanKey = ocrScanKey(target, needle);
  if (effOn('B1') && lastOcrScan && lastOcrScan.key === scanKey && Date.now() - lastOcrScan.at < OCR_SCAN_TTL_MS) {
    // 3 s 内刚扫过同一窗口同一目标字：直接拿那批行（坐标还有效，画面没动过才会走到这里）
    raw = lastOcrScan.raw;
    lines = lastOcrScan.lines;
    reused = true;
    tries = 3;
  }
  for (; tries < 3; tries += 1) {
    reads += 1;
    // activate 必须在**认字之前**生效：点的是被别的窗口盖住的目标时，先认字再激活会让
    // WINDOW_MISMATCH 在激活前就把这次点击拦下（0.79.2 实测 installed CLI：Notepad 被 DSH 盖住，
    // click({ocr:'three', activate:true}) 仍报 WINDOW_MISMATCH——activate 只传给了后面的 engine.click）。
    raw = await engine.ocr({
      ...target,
      query: String(args.ocr),
      resolveControl: true,
      maxLines: 200,
      maxWidth: 1920,
      ...(args.activate === true ? { activate: true } : {}),
      ...(args.force === true ? { force: true } : {}),
    });
    if (!raw?.ok) return { error: raw?.error ?? 'OCR_FAILED' };
    lines = Array.isArray(raw.lines) ? raw.lines : [];
    if (collectOcrHits(raw, needle).length) break;
    if (tries < 2) await new Promise((resolve) => setTimeout(resolve, OCR_RETRY_MS));
  }
  const hits = collectOcrHits(raw, needle);
  if (!reused && raw?.ok) lastOcrScan = { key: scanKey, at: Date.now(), raw, lines };
  if (!hits.length) {
    return {
      error: 'OCR_TEXT_NOT_FOUND',
      ocrQuery: String(args.ocr),
      ocrScanned: lines.length,
      ocrTolerance: ocrTolerance(needle),
      ocrTries: reads,
      ocrNearby: effOn('B1') ? nearbyOcrLines(raw, needle) : undefined,
      ...(reused ? { ocrReused: true } : {}),
    };
  }
  // 先挑整串就是它的，再挑认错字最少的，再挑包围盒最小的（最具体的那一处），最后按屏幕位置稳定排序
  hits.sort((a, b) => Number(b.exact) - Number(a.exact)
    || Number(a.approx === true) - Number(b.approx === true)
    || Number(a.distance ?? 0) - Number(b.distance ?? 0)
    || a.box.w * a.box.h - b.box.w * b.box.h
    || a.box.y - b.box.y
    || a.box.x - b.box.x);
  const nth = Number.isFinite(Number(args.ocrNth)) && Number(args.ocrNth) > 0 ? Math.floor(Number(args.ocrNth)) : 1;
  // 越界报错要说「扫了几行字」，不是「命中了几处」：这里以前写 hits.length，
  // 于是 ocrNth:9 越界时文案成了「扫了 1 行字」（命中的那 1 处），把现场误导成「画面上只有一行」（0.11.11 修）。
  if (nth > hits.length) {
    return {
      error: 'OCR_TEXT_NOT_FOUND',
      ocrQuery: String(args.ocr),
      ocrScanned: lines.length,
      ocrTries: reads,
      ocrNearby: hits.slice(0, 3).map((h) => String(h.text ?? '')),
      ...(reused ? { ocrReused: true } : {}),
    };
  }
  const hit = hits[nth - 1];
  lastOcrScan = null; // 这一步点下去了，缓存作废（下一步再问同一句话必须重扫）
  const anchor = args.ocrAnchor === 'left' || args.ocrAnchor === 'right' ? args.ocrAnchor : 'center';
  const inset = Math.min(8, Math.max(2, Math.round(hit.box.h / 3)));
  const cx = anchor === 'left' ? hit.box.x + inset : anchor === 'right' ? hit.box.x + hit.box.w - inset : hit.box.x + hit.box.w / 2;
  const cy = hit.box.y + hit.box.h / 2;
  const dx = Number.isFinite(Number(args.dx)) ? Math.round(Number(args.dx)) : 0;
  const dy = Number.isFinite(Number(args.dy)) ? Math.round(Number(args.dy)) : 0;
  return {
    point: { x: Math.round(cx + dx), y: Math.round(cy + dy) },
    match: {
      text: hit.text,
      anchor,
      box: hit.box,
      candidates: hits.length,
      nth,
      // 按字点击的「可信度」：认错字了就直说，别让人以为 OCR 一定读对了
      fuzzy: hit.fuzzy === true || hit.approx === true,
      ...(hit.approx === true ? { degraded: 'line-approx' } : {}),
      ...(hit.fuzzy === true || hit.approx === true ? { distance: hit.distance, asked: String(args.ocr) } : {}),
      control: hit.control?.controlType ? String(hit.control.controlType) : null,
    },
  };
}

/** 两个屏幕矩形有没有交集（expect 归因用）。 */
export function boxesIntersect(a, b) {
  if (!a || !b) return false;
  if (![a.x, a.y, a.w, a.h, b.x, b.y, b.w, b.h].every(Number.isFinite)) return false;
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * `expect` 的两种形态（0.18.0）：字符串 = 屏幕上该出现的文案（OCR）；对象 `{value}` = 控件里该有的值。
 *
 * 为什么加值形态：verify 的差分只能证明「屏幕动了」，证明不了「这个框的值真的进去了」（遮挡、自绘不重绘、
 * 数字格式化都会让像素差分看不见变化）。值走 UIA `ValuePattern`，是这件事唯一的硬证据。
 */
export function parseExpect(expect) {
  if (typeof expect === 'string') return expect.trim() ? { kind: 'text', text: expect } : null;
  if (expect && typeof expect === 'object' && typeof expect.value === 'string') {
    return {
      kind: 'value',
      value: expect.value,
      id: typeof expect.id === 'string' ? expect.id.trim() : '',
      query: typeof expect.query === 'string' ? expect.query.trim() : '',
    };
  }
  return null;
}

/**
 * 读「要判值的那个控件」当前的值（0.18.0）。
 * 控件怎么定：`expect.id` > 本次动作的 `args.id` > `expect.query` / 动作的 name / query / ocr 入参 → find 取前 3 个。
 * 读不到不抛：值判据是附加证据，不能把动作结果吞掉。
 */
/**
 * 目标窗口里「第一个读得出值的输入框」（0.18.0）。没给 id / query 时的默认落点：
 * 先从 Edit 找（表单绝大多数是它），再从 Document 找（Win11 记事本/富文本编辑器是它）。
 * 找不到就读不到值 —— 那时 judgeValue 会回 `unavailable` 并说明原因，不假装「值没变」。
 */
export async function firstReadableValue(engine, target) {
  for (const controlType of ['Edit', 'Document']) {
    try {
      const found = await engine.find({ ...target, controlType, query: '', maxResults: 8 });
      for (const item of Array.isArray(found?.items) ? found.items : []) {
        try {
          const info = await engine.elementValue(item.id);
          if (info?.hasValuePattern && info.value !== null) return info;
        } catch {
          /* 元素没了就试下一个 */
        }
      }
    } catch {
      /* 这个类型查不了就换下一个类型 */
    }
  }
  return { error: 'NO_TARGET' };
}

export async function readValueWitness(engine, target, args, spec) {
  const id = spec.id || (typeof args.id === 'string' ? args.id : '');
  if (id) {
    try {
      return await engine.elementValue(id);
    } catch (error) {
      return { error: String(error?.code ?? error?.message ?? error), id };
    }
  }
  const query = spec.query || (typeof args.query === 'string' && args.query) || (typeof args.name === 'string' && args.name) || (typeof args.ocr === 'string' && args.ocr) || '';
  if (!query) return firstReadableValue(engine, target);
  try {
    const found = await engine.find({ ...target, query: String(query), maxResults: 3 });
    const items = Array.isArray(found?.items) ? found.items : [];
    let last = null;
    for (const item of items) {
      try {
        const info = await engine.elementValue(item.id);
        if (info?.hasValuePattern && info.value !== null) return info;
        if (info) last = info;
      } catch {
        /* 元素没了就试下一个 */
      }
    }
    return last ?? { error: found?.error ?? 'NO_VALUE_CANDIDATE', query };
  } catch (error) {
    return { error: String(error?.code ?? error?.message ?? error) };
  }
}

/**
 * 把「动作前 / 动作后」两次读数收敛成一个结论（0.18.0）。四种状态要说清，别混：
 * `changed`（值真的变了）/ `unchanged`（值没变）/ `contains`·`absent`（值里有没有那段字）/ `unavailable`（读不到值，不是没变化）。
 */
export function judgeValue(spec, before, after) {
  const now = after && !after.error ? after : null;
  const prev = before && !before.error ? before : null;
  const text = short(spec.value, 24);
  if (!now) {
    const why = after?.error === 'NO_TARGET' ? '没给要读的控件（补 id 或 query）' : String(after?.error ?? before?.error ?? '读不到值');
    return { kind: 'value', text: spec.value, found: 'unknown', note: why };
  }
  if (now.hasValuePattern === false) return { kind: 'value', text: spec.value, found: 'unavailable', note: '控件没有 ValuePattern（自绘界面常见：改用 expect 字符串看画面）' };
  if (now.value === null) return { kind: 'value', text: spec.value, found: 'unavailable', note: '控件现在没有值' };
  const beforeValue = prev && prev.value !== null && prev.hasValuePattern !== false ? prev.value : null;
  if (now.masked === true || prev?.masked === true) {
    // 密码框：内容读不到，只比长度 —— 「输入进了几位」是能判的，「是不是这串」判不了。
    if (spec.value) return { kind: 'value', text: spec.value, found: 'unavailable', note: '密码框只比长度', masked: true };
    const beforeLen = typeof beforeValue === 'string' ? beforeValue.length : null;
    const changed = beforeLen !== null && now.value.length !== beforeLen;
    return { kind: 'value', text: spec.value, found: changed ? 'changed' : 'unchanged', value: now.value, masked: true, beforeLength: beforeLen };
  }
  if (!spec.value) {
    const changed = beforeValue !== null ? beforeValue !== now.value : now.value.length > 0;
    return { kind: 'value', text: spec.value, found: changed ? 'changed' : 'unchanged', value: now.value, beforeValue };
  }
  const hit = squeezeText(String(now.value)).includes(squeezeText(spec.value));
  return { kind: 'value', text, found: hit ? 'contains' : 'absent', value: now.value, beforeValue };
}

/**
 * `expect:"…"` 的核对：动作之后屏幕上有没有这句话，以及它**在不在这次的变化区里**。
 *
 * 为什么要有它（P1-2）：「变化：有 (180,0,1704,84)」只能证明屏幕动了 —— 可能是宿主重绘、
 * 可能是鼠标高亮。真正想知道的「保存成功了吗」必须落到一段具体文案上。有了 expect，
 * 模型不用再做「截图 → OCR → 自己比对」那三步，第一次调用就拿到归因结论。
 *
 * 三档口径（别混着说）：`in-change` = 出现在这次变化区（可归因）；`outside-change` =
 * 屏幕上有这句话但不在变化区（很可能是动作之前的旧内容）；`absent` = 扫完了没有。
 */
export async function checkExpect(engine, target, wanted, verification) {
  const needle = squeezeText(wanted);
  if (!needle) return { text: String(wanted), found: 'absent', note: 'expect 里没有可比的字' };
  try {
    const raw = await engine.ocr({ ...target, query: String(wanted), maxLines: 200, maxWidth: 1920 });
    if (!raw?.ok) return { text: String(wanted), found: 'unknown', note: String(raw?.error ?? 'OCR 失败') };
    let hits = collectOcrHits(raw, needle);
    const scanned = Number.isFinite(Number(raw.lineCount)) ? Number(raw.lineCount) : (raw.lines?.length ?? 0);
    /**
     * 只在**目标窗口内**认这句话（0.27.3，2026-11-14）。
     *
     * 为什么：屏幕上的同名字不止一处 —— 上一次跑留下的记事本窗口、别的程序的输入框、
     * 甚至自己的界面里都有「HELLO」。全屏 OCR 取 `hits[0]` 会把别处那句当成这次的成果，
     * 于是 box 落在目标窗口之外，`found` 只能报 found/outside-change（实测 P1-2 偶发红：
     * 命中框 (208,146) 而窗口在 (54,48)，那是上一个窗口的字）。
     * 给了窗口矩形就只看窗口内；窗口内一处都没有 = 这句话没出现在该出现的地方。
     */
    const winRect = verification?.windowRect ?? null;
    if (winRect) {
      const insideWin = hits.filter((hit) => boxesIntersect(hit.box, winRect));
      if (!insideWin.length) {
        return {
          text: String(wanted),
          found: 'absent',
          scanned,
          note: `屏幕上别处有这句话，但目标窗口里没有（窗口 ${formatBBox(winRect)}）`,
          tolerance: ocrTolerance(needle),
        };
      }
      hits = insideWin;
    }
    const bbox = verification?.bbox;
    /**
     * 归因判定（0.27.3，2026-11-14）。
     *
     * 只要「变化区」和「命中框」都属于**同一个目标窗口**，就算 in-change：
     * 一次输入连带的变化常常落在别处 —— 标题栏的「*」未保存标记 (324,48,581×16)、
     * 状态栏字符计数、窗口边框重绘。它们和文字框（编辑区里那行）不相交，
     * 但确实是这次输入引起的。旧判定「两框必须相交」会把这些全判成 outside-change
     * （实测 P1-2 20 次里 4 次，变化区=标题栏而文字在编辑区）。
     * 所以：相交 → in-change（最强证据）；不相交但两块都在目标窗口内 → 也算 in-change，
     * 并在 note 里说清「变化在窗口的另一处」。
     */
    const winRectForHit = verification?.windowRect ?? null;
    const inside = bbox ? hits.find((hit) => boxesIntersect(hit.box, bbox)) : null;
    let pick = inside ?? hits[0];
    let found = inside ? 'in-change' : (bbox ? 'outside-change' : 'found');
    let extraNote = '';
    if (!inside && bbox && winRectForHit) {
      const boxInWin = boxesIntersect(bbox, winRectForHit);
      const hitInWin = hits.find((hit) => boxesIntersect(hit.box, winRectForHit));
      if (boxInWin && hitInWin) {
        pick = hitInWin;
        found = 'in-change';
        extraNote = '变化落在同一窗口的另一处（标题栏/状态栏重绘），不是文字框本身';
      }
    }
    // 没有变化区可比（这次没测到变化），但字确实出现在目标窗口里 —— 单独一档，
    // 别混说成「在变化区外」（那会让人以为文字跑到别的窗口去了）
    if (!bbox && winRectForHit && boxesIntersect(pick.box, winRectForHit)) {
      found = 'unattributed';
      extraNote = '字出现在目标窗口里，但这次没测到屏幕变化（变化太小/太快，指纹网格没抓到）';
    }
    // changeBox 一起回：judge 为什么判 outside-change 时得有依据（很多是「变化只报了一小块，字其实在里面」）
    return {
      text: String(wanted),
      found,
      box: pick.box,
      changeBox: bbox ?? null,
      matched: pick.text,
      scanned,
      tolerance: ocrTolerance(needle),
      ...(extraNote ? { note: extraNote } : {}),
    };
  } catch (error) {
    return { text: String(wanted), found: 'unknown', note: String(error?.message ?? error) };
  }
}

/**
 * 动作派发。从 runAct 里拆出来，是为了让「用户按 Esc」的停止信号能和动作赛跑：
 * 停止一到就直接回 STOPPED，不必等动作自己从 UIA 里爬回来（长动作由 interrupt 杀掉后端）。
 */
/**
 * `key` 的重复投递（2026-11-17 金蝶「列表过滤」实测）。
 *
 * 下拉/列表型控件里，**键盘走位**比按坐标点浮层选项稳：浮层随窗口移动、点慢了自己收起来，
 * 而 `Home`（回第一项）+ `↓`×N + `Enter` 只依赖「列表顺序」这一件事。
 * 每次 chord 之间留 80 ms，否则自绘控件来不及把选中项移过去。
 */
/**
 * `keys` 的三种写法都收：数组（MCP / flow 内部传给引擎）、单个字符串（CLI `--keys esc`）、
 * JSON 数组字符串（CLI `--keys '["ctrl","a"]'`）。
 *
 * 2026-12-01 修：以前这里是 `Array.isArray(args.keys) ? args.keys : []`，字符串一律被吞成空数组，
 * 于是 CLI 传什么都报「key needs a non-empty 'keys' array」—— 而引擎侧 `engine.key()`（uia.mjs）
 * 早就兼容字符串了，是这一层先把串吃掉，根本到不了引擎。**别再退回只认数组。**
 */
function normalizeKeys(raw) {
  if (Array.isArray(raw)) return raw.map((item) => String(item)).filter((item) => item !== '');
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return [];
    if (text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) return parsed.map((item) => String(item)).filter((item) => item !== '');
      } catch { /* 不是合法 JSON 数组，按单个键处理 */ }
    }
    return [text];
  }
  return [];
}

async function keyRepeated(engine, shared, args) {
  const keys = normalizeKeys(args.keys);
  const times = Math.min(Math.max(Math.trunc(Number(args.times ?? 1)) || 1, 1), 20);
  const base = { ...shared, id: args.id, keys, anyWindow: args.anyWindow === true };
  let last = null;
  for (let i = 0; i < times; i += 1) {
    last = await engine.key(base);
    if (last?.ok === false) break;
    if (i < times - 1) await new Promise((resolve) => setTimeout(resolve, 80));
  }
  return times > 1 && last ? { ...last, times } : last;
}

/**
 * `type` 失败后的下一步提示（2026-11-17 金蝶过滤条件表格实测）。
 *
 * 表格单元格（DataGrid 里那种 ComboBox/Editor）和普通编辑框不是一回事：点击只是「选中单元格」，
 * 没有进入编辑态时，剪贴板粘贴（`method:"clipboard"`）会被整条丢掉，读回还是旧值 ——
 * 现场看起来像「type 没反应」。真正的入口是 `click` 一次进编辑态，再 `click+text` 或
 * `Set-Clipboard` + `key:["ctrl","v"]`。
 */
function withTypeHint(result) {
  if (!result || result.ok === false || result.verified !== false) return result;
  const hint = '如果这是表格/下拉里的单元格：先 act click 一次让它进入编辑态（白框+光标），'
    + '再 click+text 或 Set-Clipboard 后 key:["ctrl","v"]；剪贴板粘贴对未进入编辑态的单元格会被丢掉。';
  return { ...result, hint: result.hint ? `${result.hint} ${hint}` : hint };
}

/**
 * type 的「按名字找控件」：只认**可填**的控件（Edit / Document）。
 *   ① 精确名字（find 的 query 本身就是精确名匹配）
 *   ② 一个都没有 → 拉一屏按子串再认（应用把名字截断时常见）
 *   ③ 认出不唯一 / 一个都没有 → 直接报错，**绝不**回退成「往当前焦点框里打」
 * 为什么要有：`type` 以前只认 id，模型照 click 的写法给 `query` 时参数被静默丢掉，
 * 值就落进焦点框（11-20 ZZ9 进了「申请数量」、txBill 没动），回执还写「✓ 读回一致」。
 */
const TYPEABLE_CONTROLS = new Set(['Edit', 'Document']);

function pickedTargetOf(item) {
  return {
    name: item?.name ?? '',
    controlType: item?.controlType ?? '',
    id: item?.id ?? '',
    box: item?.rect ? { x: item.rect.x, y: item.rect.y, w: item.rect.w, h: item.rect.h } : undefined,
  };
}

async function resolveTypeTarget(engine, shared, args) {
  const needle = squeezeText(args.query ?? args.name ?? '');
  const controlType = typeof args.controlType === 'string' && args.controlType ? args.controlType : '';
  const listOf = async (query) => {
    const found = await engine.find({
      ...shared,
      ...(controlType ? { controlType } : {}),
      ...(query ? { query } : {}),
      maxResults: 80,
    });
    const items = Array.isArray(found?.items) ? found.items : [];
    return controlType ? items : items.filter((it) => TYPEABLE_CONTROLS.has(String(it.controlType ?? '')));
  };
  const ambiguous = (items) => ({
    ok: false,
    error: 'AMBIGUOUS_TARGET',
    noGenericHint: true,
    detail: `按「${needle}」认出 ${items.length} 个可填控件：${items.slice(0, 4).map((it) => `${it.name || '(无名)'}[${it.id}]`).join(' · ')}`,
    note: '工具不替你在候选之间猜：挑一个用 id 填（type({id:"…", text:"…"})）；分不清就先 see 一张图看准哪个框',
  });
  const exact = await listOf(needle);
  if (exact.length === 1) return { id: exact[0].id, picked: pickedTargetOf(exact[0]) };
  if (exact.length > 1) return ambiguous(exact);
  const all = await listOf('');
  const part = all.filter((it) => squeezeText(it.name).includes(needle));
  if (part.length === 1) return { id: part[0].id, picked: pickedTargetOf(part[0]) };
  if (part.length > 1) return ambiguous(part);
  const names = all.map((it) => it.name).filter(Boolean).slice(0, 6);
  return {
    ok: false,
    error: 'NOT_FOUND',
    noGenericHint: true,
    detail: `没有名字含「${needle}」的可填控件${names.length ? `；这扇窗里可填的是：${names.join(' · ')}` : '；这扇窗里一个可填控件都没有'}`,
    note: 'type 要填哪个框就指名道姓：先用 find 核对名字（真名可能带单位/后缀），再 type({id:"…"})；'
      + '凭「当前焦点」打字就是这次踩的坑',
  };
}

/**
 * 2.6.0 · K「落点回证」：**点完**再读一次这一点是什么。
 *
 * 为什么和 point-gate（点前核对）不是同一件事：点前核对问的是「这一点**应该**是什么」，
 * 只拦「我算的坐标已经过期」；它拦不住「点下去那一下落到了没有元素的地方」——
 * 0.96.2 那类失败（金蝶列表页点「审核」落在 y=75 的空白）：坐标是从当前位置现算的、point-gate 放行，
 * 点也真的发出去了，但那个点上是空白或表头容器，回执只说「变化：有」，模型当成功继续走。
 * **只有看一眼落点才知道歪了。**
 *
 * 为什么用 elementAt 而不是截图：一次 UIA 查询（十几到几百毫秒），零图片、零 token 增量；
 * 带红圈的图留给「点到了但看不清是什么」的场合，不是每次点击都付 222 token。
 *
 * 只读：不派发输入、不动前台、不进桌面租约。
 * @returns {Promise<null|{point:{x:number,y:number},name:string,controlType:string,id:string,ownerTitle:string,error:string}>}
 */
export async function readLanding(engine, target, point) {
  const x = Math.round(Number(point?.x));
  const y = Math.round(Number(point?.y));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  let at = null;
  try {
    at = await engine.elementAt({ ...(target && typeof target === 'object' ? target : {}), x, y });
  } catch (err) {
    at = { ok: false, element: null, error: String(err?.code ?? err?.message ?? 'ELEMENT_AT_FAILED') };
  }
  const el = at?.element ?? null;
  const owner = at?.owner ?? null;
  return {
    point: { x, y },
    name: String(el?.name ?? '').trim(),
    controlType: String(el?.controlType ?? ''),
    id: el?.id ? String(el.id) : '',
    ownerTitle: typeof owner?.title === 'string' ? owner.title.trim() : '',
    error: at?.ok === false && at?.error ? String(at.error) : '',
  };
}

/**
 * 文档编号这类「字母+数字」或 6 位以上纯数字的 token。
 * 只在「按字点」与 UIA 落点两边都认得出一个编号时才拿来比对 —— 「Row 9」「2026/11/27」这类抓不出来，不误伤。
 */
export function docCodeToken(text) {
  const s = String(text ?? '');
  const m = /[A-Za-z]{1,6}\d{3,}/.exec(s) ?? /\d{6,}/.exec(s);
  return m ? m[0].toUpperCase() : '';
}
/** 金蝶明细/列表格的 UIA 名 `Row 9, Column 3: XSDD000049` —— 要比的是冒号后那个值本身。 */
export function cellValueOf(name) {
  const m = /^Row\s+\d+,\s*Column\s+\d+:\s*([\s\S]+)$/i.exec(String(name ?? '').trim());
  return m ? m[1].trim() : String(name ?? '').trim();
}
/**
 * 2026-12-23 r13：按字点（click ocr）时 OCR 可能把单号认错（r1/r7：XSDD000049 → 000048/049），
 * 容错命中就会点在相邻单那一行上、打开错单据。点之前把屏幕上那一点交给 UIA 读一回：
 * 两边都有编号且不一样 ⇒ 返回 {asked, landed}，这一次一个键都不发。
 */
export function ocrCodeMismatch(asked, elementName) {
  const want = docCodeToken(asked);
  const got = docCodeToken(cellValueOf(elementName));
  if (!want || !got || want === got) return null;
  return { asked: want, landed: got, name: String(elementName ?? '') };
}

// C1（2026-12-08）：processes / listWindows 是「开工前确认」，同一问法 5 s 内再问一次回答不会变
// （基线里这两条各被问了 2 次：3.2 s + 1.8 s）。只缓存这两个只读动作，而且**只要发生别的动作就整组作废** ——
// 刚 launch 完再问 processes 必须看到新进程，绝不能吃缓存。
const SCAN_CACHE_TTL_MS = 5000;
const scanCache = new Map();
/**
 * 效率项总开关（2026-12-08）：`SEEACT_EFF=off` 关掉 A1/B1/B2/C1 这四项省步数的改动，
 * 其余行为一字不变 —— A/B 才有对照组（同一棵树、只切这四项），不用换构建、不用动 git。
 * 只认 `off` 这个值，别写 `0` / `false`（省得两种写法各人各猜）。
 *
 * **2026-12-08 19:52 起默认关**：同题台架（`typeconf`，3 轮 × 2 侧）实测「四项全开」比「全关」
 * 多 3.3 步 / 多 2.3 个动作（13.0 → 16.3 步，49.6 → 52.2 s，每一轮都更差）。既然没站住，
 * 就默认关、要开显式 `SEEACT_EFF=on`，别把一个量出来是负收益的东西设成默认。
 * 单项开关：`SEEACT_EFF_A1/B1/B2/C1=0` 单独关某一项，用来逐项判谁有用（见 reports\方案-见行效率优化-2026-12-08.md）。
 */
const EFF_ITEMS = { A1: 'SEEACT_EFF_A1', B1: 'SEEACT_EFF_B1', B2: 'SEEACT_EFF_B2', C1: 'SEEACT_EFF_C1', F1: 'SEEACT_EFF_F1', S1: 'SEEACT_EFF_S1' };
const EFF_DEFAULT_ON = false;
export function effOn(item) {
  const all = String(process.env.SEEACT_EFF ?? '').toLowerCase();
  if (all === 'off') return false;
  const base = all === 'on' ? true : EFF_DEFAULT_ON;
  const key = item && EFF_ITEMS[item];
  if (key) {
    const one = String(process.env[key] ?? '').toLowerCase();
    if (one === 'off' || one === '0') return false;
    if (one === 'on' || one === '1') return true;
  }
  return base;
}
async function cachedScan(key, produce) {
  if (!effOn('C1')) return produce();
  const hit = scanCache.get(key);
  if (hit && Date.now() - hit.at < SCAN_CACHE_TTL_MS) return { ...hit.value, scanReused: true };
  const value = await produce();
  if (value && value.ok !== false) scanCache.set(key, { at: Date.now(), value });
  return value;
}

export async function dispatchAct(engine, action, args, target, shared, options = {}) {
  const signal = options?.signal ?? null;
  // 别的动作一律先作废扫描缓存（见 SCAN_CACHE_TTL_MS 注释：launch/click 之后必须重新查）
  if (action !== 'processes' && action !== 'listWindows' && action !== 'clipboardRead' && action !== 'status') {
    scanCache.clear();
  }
  switch (action) {
    case 'activate':
      return engine.activate({ ...target, id: args.id, force: args.force === true });
    case 'click': {
      // 四种给点方式：id（最精确）> name（UIA 名字，走元素仓库或一次 find）> ocr（按屏幕文字取点）> x/y
      let picked = null;
      let repoState = null;
      let repoKeyUsed = '';
      const controlType = typeof args.controlType === 'string' && args.controlType ? args.controlType : 'Button';
      const needle = typeof args.name === 'string' ? squeezeText(args.name) : '';
      const byName = !args.id && !Number.isFinite(args.x) && !!needle;
      // P1-6（2026-11-10 17:0x）：定位按**多信号顺序**收敛，而不是只比名字。
      //   ① AutomationId（开发给的稳定 id，只有它不受界面改版影响）
      //   ② 名称精确  ③ 名称子串（金蝶工具栏大量无名按钮，靠前面的字也不行时这条最常用）
      //   ④ LegacyIAccessible 名称（老式 MSAA 桥出来的名字，WPF 混合控件常见）
      //   命中哪一路记进结果（`hit 名称/automationId`），排障时能一眼看出是「靠什么认出来的」。
      //   ⑤ OCR 单字仍然只在调用方显式给 `ocr:` 时才走 —— 按烂字猜点击是最后手段，不能自动兜底。
      let lastSignal = '';
      const findByName = async () => {
        const found = await engine.find({ ...shared, controlType, query: String(args.name), maxResults: 25 });
        const items = Array.isArray(found?.items) ? found.items : [];
        const byAutomation = items.find((it) => needle && squeezeText(it.automationId) === needle);
        const byExact = items.find((it) => squeezeText(it.name) === needle);
        const byPart = items.find((it) => squeezeText(it.name).includes(needle));
        // ④ LegacyIAccessible 名称：find 的批量结果不带这个字段（每次跨进程读太贵），
        //    所以这一路在「元素复核」里生效（见 repo 命中分支），find 阶段拿不到就不排。
        const byLegacy = items.find((it) => {
          const legacy = squeezeText(it.legacyName);
          return legacy && (legacy === needle || legacy.includes(needle));
        });
        const pick = byAutomation ?? byExact ?? byPart ?? byLegacy ?? null;
        lastSignal = byAutomation ? 'automationId' : byExact ? '名称' : byPart ? '名称子串' : byLegacy ? 'LegacyIAccessible' : '';
        return { pick, scanned: found?.scannedNodes };
      };
      const adopt = (item) => {
        args = { ...args, id: item.id };
        picked = { name: item.name, id: item.id, box: item.rect && { x: item.rect.x, y: item.rect.y, w: item.rect.w, h: item.rect.h } };
      };
      if (byName) {
        // 元素仓库：命中就用 id 直接点（只付一次 element_info 复核），未命中才 find 并记下。
        repoKeyUsed = repoKey(shared, controlType, needle);
        const hit = repoGet(repoKeyUsed);
        if (hit) {
          try {
            const el = await engine.elementById(hit.id);
            // 名字优先；名字空时看 LegacyIAccessible（P1-6 第 ④ 路），两路都不认才作废条目
            const names = [squeezeText(el?.name), squeezeText(el?.legacyName)].filter(Boolean);
            const name = names.find((n) => n === needle || n.includes(needle));
            if (name) {
              adopt({ id: hit.id, name: el.name, rect: el.rect });
              repoState = 'hit';
              hit.hits = Number(hit.hits ?? 0) + 1;
              hit.at = Date.now();
            } else {
              repoForget(repoKeyUsed);
            }
          } catch {
            repoForget(repoKeyUsed);
          }
        }
        if (!picked) {
          const { pick, scanned } = await findByName();
          if (!pick) {
            return { ok: false, error: 'ELEMENT_NOT_FOUND', query: String(args.name), scanned, hint: '没按名字找到：控件名可能是空的（金蝶工具栏大量无名按钮），改用 ocr: 那段字 或先 find 拿 id。' };
          }
          adopt(pick);
          repoState = hit ? 'refreshed' : 'miss';
          repoSet(repoKeyUsed, { id: pick.id, name: pick.name });
        }
      }
      let point = { x: Number.isFinite(args.x) ? args.x : undefined, y: Number.isFinite(args.y) ? args.y : undefined };
      let ocrMatch = null;
      if (typeof args.ocr === 'string' && args.ocr.trim()) {
        const resolved = await resolveOcrPoint(engine, args, target);
        if (resolved.error) {
          return { ok: false, error: resolved.error, ocrQuery: resolved.ocrQuery, ocrScanned: resolved.ocrScanned, ocrTries: resolved.ocrTries, ocrNearby: resolved.ocrNearby, ocrReused: resolved.ocrReused };
        }
        point = resolved.point;
        ocrMatch = resolved.match;
        // 2026-12-23 r13：点前用 UIA 把这一点上的真文字核一遍 —— OCR 把单号认错时容错命中会落在
        // 相邻那张单上（r1 误开 XSDD000048、r7 反复 0 行）。两边编号不一样就停手，一个键都不发。
        if (ocrMatch && /[A-Za-z]{1,6}\d{3,}|\d{6,}/.test(String(args.ocr))) {
          let at = null;
          try {
            at = await engine.elementAt({ ...target, x: point.x, y: point.y });
          } catch {
            at = null;
          }
          const mis = at?.element?.name ? ocrCodeMismatch(args.ocr, at.element.name) : null;
          if (mis) {
            return {
              ok: false,
              error: 'OCR_CODE_MISMATCH',
              ocrQuery: String(args.ocr),
              ocrMatch,
              already: mis.landed,
              atName: String(at.element.name),
              detail: `这一点 UIA 读到的是「${short(String(at.element.name), 40)}」，编号 ${mis.landed}，不是你要点的 ${mis.asked} —— OCR 认错了数字`,
              hint: `这一次没点。用 act find {query:"${mis.asked}"} 找到真正的单元格、拿 id 再 click {id}`,
            };
          }
        }
      }
      // 点前核对（1.1.36）：只对**裸坐标**（x/y）要求自证 —— 见 `point-gate.mjs` 顶部那次
      // 「估的 y=365 落在销售管理上」的事故。id / name / ocr 三种点法的坐标都是提交前一刻现取的，
      // 天然不会过期，所以不拦；确实要点没有字的像素，显式 `allowBlindPoint:true`，回执会写明。
      const gate = await runPointGate(engine, target, args, point, {
        anchor: args.id ? 'element' : (ocrMatch ? 'ocr' : 'point'),
      });
      if (gate.allow !== true) return { ...gate, ok: false };
      const doClick = () => engine.click({
        ...shared,
        id: args.id,
        x: point.x,
        y: point.y,
        button: args.button,
        clickCount: Number.isFinite(args.clickCount) ? args.clickCount : undefined,
        // 坐标点击也能选投递方式：background = PostMessage（不抢前台、不等前台移交）。
        // 窗口主线程忙的时候，真实输入会挂到 act 的硬超时（2026-11-10 实测 15 s），这条是解药。
        // P1：dispatch 既可能是 background，也可能是 foreground；method 是模型常用的别名。
        // 两个都原样交给引擎，由它统一解析（显式 dispatch 优先、冲突留痕），core 层不再吞掉。
        dispatch: args.dispatch === 'background' || args.dispatch === 'foreground' ? args.dispatch : undefined,
        method: args.method,
        // 拟人轨迹（2026-12-07 · P2，默认关）：只有显式 humanize:true 才走贝塞尔，判据与落点不变。
        humanize: args.humanize === true,
        pointCheckMs: Number.isFinite(Number(args.pointCheckMs)) ? Number(args.pointCheckMs) : undefined,
        verify: args.verify,
      });
      let clicked = await doClick();
      // P1-5（2026-11-10 17:0x）：**任何**一次「元素失效」都内部重解析一次再点，不只元素仓库命中的情况。
      //   「失效」= 后端报 STALE_ID / ELEMENT_NOT_FOUND / ELEMENT_UNAVAILABLE —— 这三种都是**定位旧了**，
      //   不是「这一下没生效」。所以正确处理是「换掉定位再点一次」，而不是让调用方以为动作失败、隔 1 s 再点第二下
      //   （那才是真重复；用户这次投诉就是这类）。与「点两次」的区别写在结果里：repo/refind + 只重试一次。
      if (clicked?.ok === false && /STALE|ELEMENT_NOT_FOUND|ELEMENT_UNAVAILABLE/i.test(String(clicked.error))) {
        const canRefind = byName || (repoState === 'hit' && needle);
        if (canRefind) {
          repoForget(repoKeyUsed);
          const { pick } = await findByName();
          if (pick) {
            adopt(pick);
            clicked = await doClick();
            repoState = 'refreshed';
            if (repoKeyUsed) repoSet(repoKeyUsed, { id: pick.id, name: pick.name });
          }
        }
      }
      // 核对结果跟着回执走：点前认到的那个字写进回执，模型下一轮不必再拿一张图去猜
      // 「刚才那一下到底点在哪」；放行盲点也要留痕（放了什么、为什么放）。
      if (gate.checkedAt) clicked = { ...clicked, checkedAt: gate.checkedAt };
      if (gate.blind) clicked = { ...clicked, blind: true };
      // 2.6.0 · K「落点回证」：**坐标 / OCR 点击**的落点没有控件身份，点完再读一次这一点是什么。
      // 0.96.2 那次「点在 y=75 的空白、回执只说变化：有」就是缺这一步；有它当场就能看出点歪。
      // 只对这两种点法做：`id` / 按名字点已经有目标身份（picked），不需要再验一次「点到了谁」。
      // 一次 UIA 查询、零图片；不想要就 `landingCheck:false`（批量点同一块区域时能省这一步）。
      if (clicked?.ok !== false && gate.anchor !== 'element' && args.landingCheck !== false) {
        const landing = await readLanding(engine, target, point);
        if (landing) clicked = { ...clicked, landing };
      }
      // click + text：点完就填，省掉「再 type 一次」的往返和被点错的焦点。
      // 必须把同一个 id 交给 type：不给 id 时 type 只能往「窗口里的焦点控件」写，
      // 而点到的控件未必拿到键盘焦点（金蝶的下拉型编辑框就会把点击变成展开）——2026-11-09 实测踩过。
      if ((typeof args.text === 'string' && args.text.length > 0) || (typeof args.secret === 'string' && args.secret.trim())) {
        if (clicked?.ok === false) {
          // 没点中就别打了：往「碰巧有焦点」的框里写密码比不打更糟
        } else {
          const typed = typeof args.secret === 'string' && args.secret.trim()
            ? await typeWithSecret(engine, shared, { ...args, id: args.id })
            : await engine.type({
              ...shared,
              id: args.id,
              text: args.text,
              method: args.method ?? 'sendinput',
              verify: args.verify,
              clear: args.clear,
            });
          const merged = { ...clicked, typed: { method: typed?.method, fallback: typed?.fallback } };
          if (typed?.secret) merged.secret = typed.secret;
          if (typed?.passwordField) merged.passwordField = true;
          if (typed?.detail && typed?.ok === false) merged.secretError = typed.detail;
          if (picked) merged.picked = { ...picked, signal: lastSignal || undefined };
          if (ocrMatch) merged.ocrMatch = ocrMatch;
          if (repoState) merged.repo = repoState;
          if (typed?.ok === false) merged.typedError = typed?.error ?? 'TYPE_FAILED';
          return merged;
        }
      }
      const out = picked ? { ...clicked, picked: { ...picked, signal: lastSignal || undefined } } : clicked;
      if (repoState) out.repo = repoState;
      return ocrMatch ? { ...out, ocrMatch } : out;
    }
    case 'type':
      // 0.29.0 · D「密码不进模型」：`secret:"名字"` 时值从**本机**取（环境变量 / DPAPI 凭据库），
      // 模型给的 `text` 一律作废 —— 让模型填密码，等于密码已经进了提示词。
      // 回执只报「打了几位、从哪来」，值不进回执 / trace / 会话日志。
      if (typeof args.secret === 'string' && args.secret.trim()) {
        return typeWithSecret(engine, shared, args);
      }
      // verify 要透传给引擎：type 的读回本身是一次额外 UIA 查询（实测 0.5~1.5s），
      // 批量填表时用 verify:false 跳过，靠「保存回执」这种更硬的判据验收。
      // 2026-11-21：type 以前只认 id —— 带 query/name 时**静默**往焦点框里打。11-20 那次
      // ZZ9 就是这样进了「申请数量」而 txBill 没动，回执还写「✓ 读回一致」（读回读的正是那个错的框）。
      // 现在先按名字认控件：认准唯一一个才打，认不出 / 认多了都报错，绝不落回焦点框。
      if (!args.id && squeezeText(args.ocr)) {
        return {
          ok: false,
          error: 'BAD_ARGS',
          detail: 'type 不接受 ocr：打字要一个可填的控件，不是一个屏幕点',
          note: '要按字定位就先 click({ocr:"…"}) 聚焦，再 type({text:"…"})；或 find 一次拿 id 再按 id 填',
        };
      }
      let typeId = args.id;
      let typedTarget = null;
      if (!typeId && (squeezeText(args.query) || squeezeText(args.name))) {
        const resolved = await resolveTypeTarget(engine, shared, args);
        if (resolved.error) return resolved;
        typeId = resolved.id;
        typedTarget = resolved.picked;
      }
      const typed = await withTypeHint(await engine.type({
        ...shared,
        id: typeId,
        text: typeof args.text === 'string' ? args.text : '',
        verify: args.verify,
        method: args.method,
        clear: args.clear,
      }));
      if (typedTarget) typed.typedTarget = typedTarget;
      return typed;
    case 'grid':
      // 0.87.0：一格一格填明细网格。定位口径在 core\grid.mjs 顶部（列名找表头、取横向重叠最多的单元格），
      // 这里只把「第几行 / 列名 / 要写的字」原样交下去 —— 别再让调用方自己算列宽、估像素点。
      return engine.grid({
        ...shared,
        id: args.id,
        row: Number.isFinite(Number(args.row)) ? Number(args.row) : 1,
        column: typeof args.column === 'string' ? args.column : '',
        where: args.where,
        columns: args.columns,
        text: typeof args.text === 'string' ? args.text : '',
        lookup: args.lookup,
        clear: args.clear,
        method: args.method,
        activate: args.activate,
        // 2026-11-23：系统反应时间可调 —— 候选窗（基础资料）等多久、提交后读回等多久
        settleMs: args.settleMs,
        readbackMs: args.readbackMs,
      });
    case 'pick':
      return engine.pick({
        ...shared,
        text: typeof args.text === 'string' ? args.text : '',
        returnText: typeof args.returnText === 'string' && args.returnText.trim() ? args.returnText : undefined,
        waitMs: Number.isFinite(Number(args.waitMs)) ? Number(args.waitMs) : undefined,
      });
    case 'key':
      return keyRepeated(engine, { ...shared }, args);
    case 'scroll':
      return engine.scroll({
        ...shared,
        id: args.id,
        x: Number.isFinite(args.x) ? args.x : undefined,
        y: Number.isFinite(args.y) ? args.y : undefined,
        deltaY: Number.isFinite(args.deltaY) ? args.deltaY : -480,
        deltaX: Number.isFinite(args.deltaX) ? args.deltaX : 0,
        // 滚轮被吞时的兜底梯级：聚焦 + PageDown/PageUp（会抢前台，回执会写明）。
        pageKeys: args.pageKeys === true ? true : undefined,
      });
    case 'drag': {
      // 自绘界面的「拖」：UIA 没有这个模式，只能发真鼠标轨迹（后端按 path 逐点移动）。
      // 起终点两种给法（可混用，各取一端）：
      //   像素：x/y 与 toX/toY
      //   按字：from:{ocr,dx,dy,ocrAnchor,ocrNth} 与 to:{ocr,...}（或把 from 简写成顶层 ocr）
      // 按字那一路自己 OCR 一次拿框，省掉「先 click ocr 取 ocrMatch.box 再手算像素」这一步 ——
      // 2026-11-10 归位（0.11.7 回归）里就是这么手算的，属于工具该干的活。
      const sideArgs = (side, fallback) => {
        if (side && typeof side === 'object') return { ...fallback, ...side };
        return fallback;
      };
      const endpoint = async (side, x, y) => {
        const wantsOcr = side && typeof side === 'object' && typeof side.ocr === 'string' && squeezeText(side.ocr);
        if (wantsOcr) {
          const resolved = await resolveOcrPoint(engine, side, target);
          if (resolved.error) return { error: resolved.error, match: resolved };
          return { point: resolved.point, match: resolved.match };
        }
        if (Number.isFinite(Number(x)) && Number.isFinite(Number(y))) {
          return { point: { x: Math.round(Number(x)), y: Math.round(Number(y)) } };
        }
        return { error: 'BAD_ARGS' };
      };
      // 顶层 ocr 是「起点按字」的简写；顶层 dx/dy/ocrAnchor/ocrNth 跟着它走
      const fromSide = args.from && typeof args.from === 'object'
        ? args.from
        : (typeof args.ocr === 'string' && squeezeText(args.ocr)
          ? { ocr: args.ocr, dx: args.dx, dy: args.dy, ocrAnchor: args.ocrAnchor, ocrNth: args.ocrNth }
          : null);
      const toSide = args.to && typeof args.to === 'object' ? args.to : null;
      const start = await endpoint(sideArgs(fromSide, null), args.x, args.y);
      if (start.error) {
        return {
          ok: false,
          error: start.error === 'OCR_TEXT_NOT_FOUND' ? start.error : 'BAD_ARGS',
          ocrQuery: start.match?.ocrQuery,
          ocrTolerance: start.match?.ocrTolerance,
          ocrTries: start.match?.ocrTries,
          detail: start.error === 'OCR_TEXT_NOT_FOUND'
            ? `drag 起点 OCR 没找到「${fromSide?.ocr}」（扫了 ${start.match?.ocrScanned ?? '?'} 行字 · 读了 ${start.match?.ocrTries ?? '?'} 次），换个更显眼的词或直接用 x/y`
            : 'drag 需要起点：给 x/y 或 from:{ocr:"…"}（顶层 ocr:"…" 也算起点）',
        };
      }
      const end = await endpoint(sideArgs(toSide, null), args.toX, args.toY);
      if (end.error) {
        return {
          ok: false,
          error: end.error === 'OCR_TEXT_NOT_FOUND' ? end.error : 'BAD_ARGS',
          ocrQuery: end.match?.ocrQuery,
          ocrTolerance: end.match?.ocrTolerance,
          ocrTries: end.match?.ocrTries,
          detail: end.error === 'OCR_TEXT_NOT_FOUND'
            ? `drag 终点 OCR 没找到「${toSide?.ocr}」（扫了 ${end.match?.ocrScanned ?? '?'} 行字 · 读了 ${end.match?.ocrTries ?? '?'} 次），换个更显眼的词或直接用 toX/toY`
            : 'drag 需要终点：给 toX/toY 或 to:{ocr:"…"}',
        };
      }
      const dragged = await engine.drag({
        ...shared,
        x: start.point.x,
        y: start.point.y,
        toX: end.point.x,
        toY: end.point.y,
        steps: Number.isFinite(args.steps) ? args.steps : undefined,
        humanize: args.humanize === true,
        button: args.button,
        allowForeignWindow: args.allowForeignWindow === true,
      });
      if (fromSide || toSide) {
        dragged.ocrAnchors = {
          ...(start.match ? { from: start.match } : {}),
          ...(end.match ? { to: end.match } : {}),
        };
      }
      return dragged;
    }
    case 'wait':
      // 0.85.9：文档（含 flow 示例）一直写着 `{action:"wait", ms:600}`，但这里以前只把
      // 「等窗口/等元素/idle」那几项递给 engine.wait —— `ms` 被这一层白名单吃掉，
      // 后端收到空参数就回 BAD_ARGS（2026-11-20 同题对比里，见行 10:56:33 与 DSH 10:49:14 都踩到）。
      // 固定延时不需要目标、条件和窗口，就是睡一下，所以在这一层直接收口，别再去问 engine。
      if (args.ms !== undefined && args.ms !== null && args.ms !== '') {
        const ms = Math.min(Math.max(Math.trunc(Number(args.ms)) || 0, 0), 60000);
        const started = Date.now();
        if (ms > 0 && signal) {
          if (signal.aborted) return { ok: false, error: 'CANCELLED', cancelled: true, elapsedMs: 0, waitedMs: 0 };
          await new Promise((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              signal.removeEventListener('abort', finish);
              resolve();
            };
            const timer = setTimeout(finish, ms);
            signal.addEventListener('abort', finish, { once: true });
          });
        } else if (ms > 0) {
          await new Promise((resolve) => setTimeout(resolve, ms));
        }
        if (signal?.aborted) {
          return { ok: false, error: 'CANCELLED', cancelled: true, elapsedMs: Date.now() - started, waitedMs: Date.now() - started };
        }
        return { ok: true, elapsedMs: ms, waitedMs: ms, plainSleep: true };
      }
      return engine.wait({
        ...target,
        id: args.id,
        query: args.query,
        text: args.text,
        windowTitleNot: args.windowTitleNot,
        appear: args.appear,
        idle: args.idle === true,
        quietMs: Number.isFinite(args.quietMs) ? args.quietMs : undefined,
        timeoutMs: Number.isFinite(args.timeoutMs) ? args.timeoutMs : undefined,
      }, { signal });
    case 'launch':
      return engine.launch({ target: args.target, args: args.args, activate: args.activate === true, force: args.force === true });
    case 'close':
      // 0.86.1：windowId 也收 —— 回执里那扇窗就叫 windowId，模型照抄过来以前会白吃一条 BAD_ARGS。
      return engine.close({
        id: args.id,
        windowId: args.windowId,
        pid: Number.isFinite(args.pid) ? args.pid : undefined,
      });
    // 0.62.0：宿主窗口（见行自己那扇）收起来 / 还回去。不是输入动作：没有键鼠投递、没有读回，
    // 所以不进 MUTATING（无 verify、无 Esc 输入闸门），但**要进制程级桌面租约**（它在动真实窗口）。
    case 'hideHost':
      // 2.26.x 内部续租（DSH 执行小窗的定时器走 MCP 直调，不展出到模型可见的工具定义）：
      // 只是把「收着」的 TTL 续上。绝不能退回 engine.hideHost —— 那个在用户已把主窗还原时
      // 会再最小化一次（人点任务栏叫回来的窗又被收走，字打进小窗）。
      if (args.hostRenew === true) return engine.renewHost({ ...target });
      return engine.hideHost({ ...target, ttlMs: Number.isFinite(args.hostTtlMs) ? args.hostTtlMs : undefined });
    case 'restoreHost':
      return engine.restoreHost({ ...target });
    // 2026-12-14：不抢焦点地亮出一扇窗口（任意窗口，不只自己那扇）：还原最小化 / 抬 z 序 / 可选置顶。
    // 不是输入动作（不发键鼠、不碰前台），所以不进 MUTATING；但它动真实窗口，照样进制程级桌面租约
    // （理由同 hideHost：同一时刻两条会话一起改窗口 z 序没有意义）。
    case 'show':
      return engine.show({ ...target, topmost: typeof args.topmost === 'boolean' ? args.topmost : undefined });
    // 2026-12-14：只读问「这个元素能做哪些动作、现在什么状态」—— 只读 UIA 属性，
    // 不发键鼠、不碰前台、不改状态，所以不进 MUTATING（无 verify、无 Esc 闸门）；
    // 但要进制程级桌面租约：它按 id 由元素仓库解析，跟另一条会话正在点的那个窗口撞在一起没意义。
    case 'listActions':
      return engine.listActions({ id: args.id });
    // 2026-12-14（2.20.0）：只读一个控件的当前值。引擎那条早就有（wait element-value 与
    // find withValue 都在用），这次把它变成能单独发的一条动作 —— 回执形状对齐别的动作：
    // 成功补 ok:true（引擎原样返回时没有这个字段，回执会打成 ✗）。
    case 'elementValue': {
      const got = await engine.elementValue(args.id);
      return got && got.error ? got : { ok: true, ...got };
    }
    // 2026-12-14：按名字执行一个 pattern 动作（不猜、不退回点击/键盘，做完读回状态）。
    // 它会改界面状态 → 进 MUTATING（Esc 闸门在），verify 由调用方按需开（默认不拍图，状态读回已自证）。
    case 'performAction':
      return engine.performAction({
        id: args.id,
        pattern: args.pattern,
        value: typeof args.text === 'string' ? args.text : undefined,
        // 2026-12-14 selectText 的两个锚点：同一个词出现多次时靠它说要选哪一个。
        prefix: typeof args.prefix === 'string' ? args.prefix : undefined,
        suffix: typeof args.suffix === 'string' ? args.suffix : undefined,
        force: args.force === true,
      });
    // 0.63.0：按 pid 枚举可见顶层窗口（只读）。不是输入动作，不进 MUTATING；但要进制程级桌面租约
    // （EnumWindows 会在目标进程的窗口上摸一遍，跟另一条会话的点击撞在一起没有意义）。
    case 'listWindows':
      return cachedScan(
        `lw|${target?.pid ?? target?.hwnd ?? target?.windowTitle ?? ''}|${args.includeMinimized === true ? 1 : 0}`,
        () => engine.listWindows({ ...target, includeMinimized: args.includeMinimized === true }),
      );
    // 2026-12-03：剪贴板 / 进程查询。三条都不动键鼠、不进 MUTATING、不需要 Esc 闸门 ——
    // 它们是「数据搬运」和「开工前确认」，不是操作别人的窗口。
    case 'clipboardRead':
      return engine.clipboardRead();
    case 'clipboardWrite':
      return engine.clipboardWrite({ text: typeof args.text === 'string' ? args.text : '' });
    case 'processes':
      return cachedScan(
        `ps|${typeof args.name === 'string' ? args.name.trim() : ''}|${Number(args.pid) || 0}|${Number(args.limit) || 50}|${args.allowEmpty === true ? 1 : 0}`,
        () => engine.processList({
          name: typeof args.name === 'string' ? args.name.trim() : '',
          pid: Number.isFinite(Number(args.pid)) ? Number(args.pid) : 0,
          limit: Number.isFinite(Number(args.limit)) ? Number(args.limit) : 50,
          allowEmpty: args.allowEmpty === true,
        }),
      );
    default:
      return { __final: true, text: `act ✗ BAD_ARGS · 未知 action "${action}"（可用：${ACTIONS.join(' / ')}）`, meta: { ok: false, error: 'BAD_ARGS' } };
  }
}

/** 各动作 → 引擎调用。集中在这里，索引层保持薄。 */
/**
 * type 的值读回状态。只有 exact 才是「框里恰好就是这串字」。
 *   exact（整串相等）/ contains（含这段字，可能叠了旧值）/ mismatch（不一样）/ unavailable（控件不给值）
 * 为什么单独抽出来：`flow` 的每步行以前只写「N 字」——读回不一致被折在动作原文里丢掉，
 * 一串里某一步填错了，摘要还是「N 步全成」（2026-11-20/21 两次静默写错就是这么漏过去的）。
 */
export function readbackState(meta) {
  if (!meta) return null;
  if (meta.verified === false) return 'mismatch';
  if (meta.verified === true && meta.exact === false) return 'contains';
  if (meta.verified === true) return 'exact';
  if (meta.verifiedBy === 'value-readback-unavailable') return 'unavailable';
  return null;
}

/** 读回状态的一句话（flow 的每步行与摘要共用同一套措辞）。 */
export function readbackText(state, valueLength) {
  if (state === 'mismatch') return `读回不一致（${valueLength ?? '?'} 字）`;
  if (state === 'contains') return '读回包含（可能是叠加）';
  if (state === 'unavailable') return '读回：控件不给内容';
  return '';
}

/**
 * flow 的每步标签：把「点的是谁 / 填了什么」写进结果，事后回看日志不用去翻原始参数。
 * 只取短标识（name/ocr/id/query），不打印全文（密码不落日志）。
 */
export function fmtStepLabel(step, res) {
  if (step.action === 'click') {
    const who = res?.meta?.picked?.name ?? step.name ?? step.ocr ?? (step.id ? 'id' : '');
    // 2.6.0 · K：坐标/OCR 点击的落点回证也进步行摘要 —— 例程回执里「点了哪、落点空不空」要看得见
    const land = res?.meta?.landing;
    const blank = land && !land.name && !land.error ? ' · ⚠ 落点空白' : '';
    return `${who ? ` ${short(String(who), 24)}` : ''}${blank}`;
  }
  if (step.action === 'type') {
    const n = String(step.text ?? '').length;
    // 「填进哪个框」也要写出来：按名字填时认错了框，回执里得看得见（11-20 的 ZZ9 就是进了别的框，
    // 步行只写「3 字」，事后翻日志看不出它填错了地方）。
    const who = step.query ?? step.name ?? res?.meta?.typedTarget?.name ?? '';
    // 读回这一句不能丢：填错了却只写「6 字」，摘要照样「全成」——那正是静默写错的入口。
    const state = readbackState(res?.meta);
    const tail = state === 'exact' || state === null ? '' : ` · ${readbackText(state, res?.meta?.valueLength)}`;
    return `${who ? `「${short(String(who), 20)}」` : ''}${n ? ` ${n} 字` : ''}${tail}`;
  }
  if (step.action === 'wait') {
    if (step.query || step.text) return ` 等「${short(String(step.query ?? step.text), 20)}」`;
    if (step.windowTitle) return ` 等窗口 ${short(String(step.windowTitle), 20)}`;
    if (step.idle) return ' 等界面静下来';
    return '';
  }
  if (step.action === 'find') return ` ${res?.meta?.items?.length ?? 0} 个`;
  if (step.action === 'hideHost') return ' 收起宿主';
  if (step.action === 'restoreHost') return ' 还回宿主';
  if (step.action === 'listWindows') return ` ${res?.meta?.windows?.length ?? 0} 扇窗`;
  // 2026-12-03：剪贴板 / 进程在 flow 里也要看得见「搬了多少字 / 查了几个进程」，
  // 不能只留一行「clipboardWrite」——事后翻例程回执要能认出这一步干了什么。
  if (step.action === 'clipboardRead') return ` ${res?.meta?.chars ?? 0} 字${res?.meta?.hasFiles ? ' + 文件' : ''}`;
  if (step.action === 'clipboardWrite') return ` ${res?.meta?.chars ?? 0} 字${res?.meta?.verified === false ? ' · ⚠ 读回不一致' : ''}`;
  if (step.action === 'processes') {
    const n = res?.meta?.count ?? 0;
    return ` ${n} 个进程${res?.meta?.truncated ? `（共 ${res?.meta?.total}）` : ''}`;
  }
  if (step.action === 'drag') return ` ${step.x},${step.y}→${step.toX},${step.toY}`;
  return '';
}
