/**
 * point-gate.mjs —— 坐标点击的「**点前**核对」（1.1.36）。
 *
 * 为什么要有（2026-11-26 实测事故，用户当场追问「这个怎么能保证它不重复犯错？」）：
 * 金蝶「采购订单新增」右侧菜单是**异步填充**的。模型先点了一次「供应链」，列表跟着变了一版；
 * 第二次它按**自己估的 y=365** 又点了一下想要的「供应链」，实际落在了「销售管理」上 ——
 * 回执照旧「变化：有」，它就当成功了继续往下走。那次错的不是「忘了上一次的教训」，
 * 是**动作的输入（我算出来的像素）在提交那一刻没有任何自证**：坐标从算出来就在过期，
 * 而工具原来只会在**点完之后**告诉它「这一点是谁」（`pointOn`，0.86.0 · D6）。事后信息拦不住人。
 *
 * 所以这里把它反过来，三条口径：
 *   ① 给 x/y 就必须说「这一点现在应该是什么」（`expectAt`）：点之前先认一遍，认不上就**一个键都不发**；
 *   ② 不想说就用锚点（`ocr` 文字 / `name` / `id`）—— 那几种点法的坐标是提交那一刻现取的，天然不过期；
 *   ③ 确实要点一块**没有字**的地方（画布、空白格、拖拽起点），显式 `allowBlindPoint:true`，
 *      回执会写明「这一下没有点前核对」—— 放行可以，但必须留痕。
 *      2026-12-28 起：盲点前仍做一次 UIA 归属核对；落在带名字的交互控件（或它的无名图标）上
 *      直接拒（`BLIND_POINT`，一个键都不发）—— 金蝶搜索框旁点了「消息」那颗按钮就是这么漏的。
 *
 * 认这一点是什么，两条来源，UIA 优先：
 *   · UIA 控件名（自绘界面常常是空的，或者只有列头名，不是这一行的字）；
 *   · OCR（自绘界面靠它）—— 只在 UIA 认不出/对不上时才多付这一次，约 0.5–1 s。
 */

import { squeezeText } from '../see/ocr-match.mjs';

/**
 * 2026-12-28 加的一道「盲点也不盲」：`allowBlindPoint` 以前完全不看 UIA，点歪到哪都放行。
 * 金蝶顶栏「消息（0）」MenuItem 与搜索框只隔十几 px，模型按截图估的盲点落进那颗按钮下的
 * 无名 Image：门放行、回执只写「落点空白」，一整天点错几十次也看不出。现在盲点前多花一次
 * UIA 查询（预算 1500 ms）：这一点自己或父级链上有**带名字的交互控件**就拒（一个键都不发）。
 */
const BLIND_PROBE_BUDGET_MS = 1500;
/** 带名字且「点它是有意为之」的控件类型。Document / Text / Pane / Window / Image 不算 ——
 *  记事本编辑区是 Document、容器与图标本来就没名字，盲点仍得能过。 */
const NAMED_TARGET_TYPES = new Set([
  'Button', 'MenuItem', 'TabItem', 'Tab', 'Hyperlink', 'CheckBox', 'RadioButton',
  'ListItem', 'TreeItem', 'SplitButton', 'ComboBox', 'Edit', 'Slider',
]);

/**
 * 从「这一点自己的元素 + 父级链」里找第一个**带名字的交互控件**。
 * 自身优先；自身无名时看父级 —— 金蝶消息图标就是（无名）Image 挂在「消息（0）」MenuItem 下。
 * @returns {{name:string,controlType:string,self:boolean}|null}
 */
export function namedControlAt(element) {
  if (!element || typeof element !== 'object') return null;
  const chain = [{ name: element.name, controlType: element.controlType, self: true }];
  if (Array.isArray(element.ancestors)) {
    for (const a of element.ancestors) {
      if (a && typeof a === 'object') chain.push({ name: a.name, controlType: a.controlType, self: false });
    }
  }
  for (const c of chain) {
    const type = String(c.controlType ?? '').trim();
    if (!type || !NAMED_TARGET_TYPES.has(type)) continue;
    const name = String(c.name ?? '').trim();
    if (name) return { name, controlType: type, self: c.self === true };
  }
  return null;
}

/**
 * 最近的**有名字**的父级（跳过 Window：每样东西都属于某一扇窗，报它等于没说）。
 * 回执用它说「这一点属于『消息（0）』[MenuItem]」，而不是「落点空白」。
 * @returns {{name:string,controlType:string}|null}
 */
export function nearestNamedAncestor(element) {
  const ancestors = Array.isArray(element?.ancestors) ? element.ancestors : [];
  for (const a of ancestors) {
    if (!a || typeof a !== 'object') continue;
    const type = String(a.controlType ?? '').trim();
    const name = String(a.name ?? '').trim();
    if (name && type !== 'Window') return { name, controlType: type };
  }
  return null;
}

/** 盲点的 UIA 归属查询：超时 / 后端报错 / 没有元素都返回 null（放行，和 pointCheck 的超时口径一致）。 */
async function blindPointElement(engine, at) {
  let timer;
  try {
    const raw = await Promise.race([
      engine.elementAt({ x: at.x, y: at.y }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ __timeout: true }), BLIND_PROBE_BUDGET_MS);
        timer.unref?.();
      }),
    ]);
    if (!raw || raw.__timeout === true || raw.ok === false) return null;
    return { element: raw.element ?? null, owner: raw.owner && typeof raw.owner === 'object' ? raw.owner : null };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 盲点落的那扇窗口是不是这次点击指定的那扇。**不指定窗口**（target 空）算「当前窗口」，返回 true；
 * 指定了条件但 owner 缺那一项、对不上时返回 false —— 那种情况不在这里拒，交给引擎的归属检查
 * （WINDOW_MISMATCH 会把「不属于目标窗口」单独报出来），别把两种拒因混在一起。
 * @returns {boolean}
 */
export function ownerMatchesTarget(owner, target = {}) {
  if (!owner || typeof owner !== 'object') return false;
  const ownerHwnd = Number(owner.nativeWindowHandle);
  const targetHwnd = Number(target?.nativeWindowHandle);
  if (Number.isFinite(targetHwnd) && targetHwnd > 0) return ownerHwnd > 0 && ownerHwnd === targetHwnd;
  const ownerPid = Number(owner.processId);
  const targetPid = Number(target?.processId);
  if (Number.isFinite(targetPid) && targetPid > 0) return ownerPid > 0 && ownerPid === targetPid;
  const ownerTitle = String(owner.title ?? '').trim();
  const wanted = String(target?.windowTitle ?? '').trim();
  if (wanted) return Boolean(ownerTitle) && (ownerTitle === wanted || ownerTitle.includes(wanted) || wanted.includes(ownerTitle));
  return true;
}

/** OCR 行的包围盒容差（px）：点在行框边缘一点点不算「不在这一行」。 */
const OCR_LINE_PAD = 4;
/**
 * OCR 核对的预算：认字这条路慢，超时就当「没认出」，**不点**。
 * 2026-11-26 实测（记事本，`measure-cost.mjs`）：**冷启动第一次 4.4 s**（含识别器初始化），
 * 之后 0.68 / 0.96 s。所以预算要压住冷启动，否则第一次核对会被误判成「核对不了」而拒掉
 * 一次本来正确的点击 —— 假拒的代价是一整轮往返，比多等 3 s 贵得多。
 */
const OCR_BUDGET_MS = 6000;

/**
 * 两段文字是不是「同一件事」：归一（去空白、小写）后相等或一方包含另一方。
 *
 * 为什么用包含而不是相等：OCR 给的是**整行**（「供应链 采购管理 应付管理…」），
 * UIA 给的是控件名（「供应链」或「名称 第 4 行」），两边粒度不一样。相等太严 = 全被误拒。
 */
export function textAtMatches(asked, found) {
  const a = squeezeText(asked).toLowerCase();
  const f = squeezeText(found).toLowerCase();
  if (!a || !f) return false;
  return f === a || f.includes(a) || a.includes(f);
}

/**
 * OCR 结果里，哪一个行框盖住了这个点（多个嵌套时取面积最小的那个）。
 * @returns {{text:string, box:{x:number,y:number,w:number,h:number}}|null}
 */
export function ocrLineAt(lines, point, pad = OCR_LINE_PAD) {
  const px = Number(point?.x);
  const py = Number(point?.y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  const hits = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    const b = line?.boundingBox;
    if (!b) continue;
    const x = Number(b.x);
    const y = Number(b.y);
    const w = Number(b.width);
    const h = Number(b.height);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
    if (px < x - pad || px > x + w + pad || py < y - pad || py > y + h + pad) continue;
    hits.push({ text: String(line.text ?? ''), area: w * h, box: { x, y, w, h } });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => a.area - b.area);
  return { text: hits[0].text, box: hits[0].box };
}

/**
 * 这一点上 UIA 能读到的名字（自绘界面常常没有，或者只给出「列表」「名称 第 4 行」这种壳名）。
 * @returns {Promise<{text:string, control?:object}>}
 */
export async function uiaTextAt(engine, target = {}, point) {
  let control = null;
  try {
    const at = await engine.elementAt({ ...target, x: Number(point.x), y: Number(point.y) });
    control = at?.element ?? null;
  } catch {
    control = null;
  }
  const name = String(control?.name ?? '').trim();
  if (!name) return { text: '', control: control ? { name: '', controlType: control.controlType } : undefined };
  return { text: name, control: { id: control.id, name, controlType: control.controlType } };
}

/**
 * 这一点上认出来的字（按 OCR 行框把点落回某一行）。
 *
 * 为什么要单独一步、而且**必须在 UIA 名字对不上之后**才做：自绘列表的 UIA 名字往往
 * 是列头/容器名（不是这一行的内容），直接拿它比对会把**正确**的点击也拒掉；
 * 反过来 UIA 名字已经对得上时就不必再付这 0.5–1 s。
 *
 * @returns {Promise<{text:string, source:'ocr', box?:object, control?:object, error?:string}>}
 */
export async function ocrTextAt(engine, target = {}, point) {
  let timer;
  let raw;
  try {
    raw = await Promise.race([
      engine.ocr({ ...target, maxWidth: 1920, maxLines: 200 }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ __timeout: true }), OCR_BUDGET_MS);
        timer.unref?.();
      }),
    ]);
  } catch (err) {
    return { text: '', source: 'ocr', error: String(err?.code ?? 'OCR_FAILED') };
  } finally {
    clearTimeout(timer);
  }
  if (raw?.__timeout) return { text: '', source: 'ocr', error: 'OCR_TIMEOUT' };
  if (raw && raw.ok === false) return { text: '', source: 'ocr', error: String(raw.error ?? 'OCR_FAILED') };
  const line = ocrLineAt(raw?.lines ?? [], point);
  if (line) return { text: line.text, source: 'ocr', box: line.box };
  return { text: '', source: 'ocr' };
}

/**
 * 点前核对。返回 `{ allow:true, ... }` 或 `{ allow:false, error, detail, ... }`。
 *
 * `anchor`：
 *   · `'element'` —— 这次点的是 find / name 给出的控件 id（提交前刚解析过）；
 *   · `'ocr'`     —— 这次点的是刚按屏上文字取的点（分辨率、坐标都是这一瞬的）；
 *   · `'point'`   —— 裸 x/y，唯一需要核对的输入。
 */
export async function runPointGate(engine, target = {}, args = {}, point = null, options = {}) {
  const anchor = options.anchor ?? 'point';
  if (anchor === 'element' || anchor === 'ocr') return { allow: true, anchor };

  const hasPoint = Number.isFinite(Number(point?.x)) && Number.isFinite(Number(point?.y));
  if (!hasPoint) return { allow: true, anchor }; // 没给点：后面按 BAD_ARGS 报，不在这里编原因
  const at = { x: Math.round(Number(point.x)), y: Math.round(Number(point.y)) };
  const want = typeof args?.expectAt === 'string' ? args.expectAt.trim() : '';

  if (!want) {
    if (args?.allowBlindPoint === true) {
      // 2026-12-28：盲点先做一次 UIA 归属核对（不再直接放行）。命中带名字的交互控件或其无名图标 → 拒。
      const hit = await blindPointElement(engine, at);
      const named = namedControlAt(hit?.element);
      if (named && hit.owner && ownerMatchesTarget(hit.owner, target)) {
        const what = named.self
          ? `「${named.name}」[${named.controlType}]`
          : `（无名）[${hit.element?.controlType || '控件'}]，属于「${named.name}」[${named.controlType}]`;
        return {
          allow: false,
          error: 'BLIND_POINT',
          point: at,
          foundAt: named.name,
          controlType: named.controlType,
          ancestor: !named.self,
          detail: `盲坐标 (${at.x},${at.y}) 不是空白：UIA 在这儿是${what}。`,
          hint: '这一点落在有名字的交互控件上（或它的无名图标），盲点不放行：改用 click({name:"控件名"}) / click({ocr:"那里的字"})，或先 find 拿 id；确认是「既没名字、父级也没有具名交互控件」的无名控件才用 allowBlindPoint（先用 element_at 看回执里的「属于 …」）',
        };
      }
      return { allow: true, anchor, blind: true };
    }
    return {
      allow: false,
      error: 'BLIND_POINT',
      point: at,
      detail: `点 (${at.x},${at.y}) 没有点前核对：x/y 是算出来的像素，交出去那一刻就可能已经过期（列表重排、异步填充）。`,
    };
  }

  // ① UIA 名字：对得上就放行（此路最便宜，且最不会误判）
  const uia = await uiaTextAt(engine, target, at);
  if (uia.text && textAtMatches(want, uia.text)) {
    return { allow: true, anchor, checkedAt: { asked: want, found: uia.text, source: 'uia' } };
  }
  // ② 对不上才认字：自绘界面的 UIA 名字常常是列头/容器名，不能拿它当「这一点是什么」的终审
  const ocr = await ocrTextAt(engine, target, at);
  if (ocr.text && textAtMatches(want, ocr.text)) {
    return { allow: true, anchor, checkedAt: { asked: want, found: ocr.text, source: 'ocr' } };
  }
  // ③ 两边都对不上（或都读不出）：报「此刻这一点上是什么」——UIA 有名字就报它（更像控件），否则报 OCR 行
  const found = uia.text ? { text: uia.text, source: 'uia' } : { text: ocr.text, source: 'ocr' };
  if (!found.text) {
    return {
      allow: false,
      error: 'POINT_UNVERIFIED',
      point: at,
      expectAt: want,
      foundSource: ocr.source,
      detail: `你说这一点是「${want}」，但 (${at.x},${at.y}) 这一点读不出字${ocr.error ? `（${ocr.error}）` : ''}`
        + `${uia.control?.controlType ? `，只有一个没有名字的 [${uia.control.controlType}]` : ''}。`,
    };
  }
  return {
    allow: false,
    error: 'POINT_MISMATCH',
    point: at,
    expectAt: want,
    foundAt: found.text,
    foundSource: found.source,
    detail: `你说这一点是「${want}」，但此刻 (${at.x},${at.y}) 上是「${found.text}」`
      + `${found.source === 'ocr' ? '（OCR 认的）' : '（UIA 控件名）'}。`,
  };
}
