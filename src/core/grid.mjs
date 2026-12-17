/**
 * grid.mjs —— `act grid` 的**纯逻辑**（不碰屏幕、不碰 UIA 后端）。
 *
 * 为什么单独一层：金蝶（XPF/WPF）的明细网格在 UIA 里长这样 ——
 *   单元格：`Custom`，名字是 `Row 3, Column 2: TEST01`（列号是**视觉顺序 0 起**，含隐藏列）
 *   表头：  `Text`，名字就是列名（「物料编码」），矩形在行上方约 40 px
 * 两侧矩形**同一个坐标系**（2026-11-20 实测：表头 物料编码 @352,654 72×24，第 1 行 Column 2 @320,696 150×35）。
 * 于是「列名 → 单元格」这件事不需要坐标换算、也不需要数序号：找一个表头文字，取**与它横向重叠最多**的单元格。
 * 这一层全是纯函数，台架 `tools\test-grid.mjs` 直接喂假数据钉死；引擎那层只负责取数与点击。
 */

/** 单元格名字解析：`Row 3, Column 2: TEST01` → { row:3, column:2, value:'TEST01', hasValue:true } */
export function parseCellName(name) {
  const text = String(name ?? "");
  const m = /^Row\s+(\d+)\s*,\s*Column\s+(\d+)\s*(?::\s?([\s\S]*))?$/.exec(text);
  if (!m) return null;
  const rest = m[3];
  return {
    row: Number(m[1]),
    column: Number(m[2]),
    value: typeof rest === "string" ? rest : "",
    // 「有没有值」和「值是不是空串」不是一回事：冒号都没有 = 这一格从来没赋过值
    hasValue: typeof rest === "string",
  };
}

/** 一行的单元格（按列号排；列号重复的只留第一个 —— 网格重绘时会短暂出现两份） */
export function cellsOfRow(items, row) {
  const wanted = Number(row) - 1;
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const parsed = parseCellName(item?.name);
    if (!parsed || parsed.row !== wanted) continue;
    if (seen.has(parsed.column)) continue;
    seen.add(parsed.column);
    out.push({ ...item, cell: parsed });
  }
  return out.sort((a, b) => a.cell.column - b.cell.column);
}

/** 网格里一共出现过哪些行号（0 起），升序 —— 找不到某一列/行时报给调用方看。 */
export function rowsOf(items) {
  const rows = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    const parsed = parseCellName(item?.name);
    if (parsed) rows.add(parsed.row);
  }
  return [...rows].sort((a, b) => a - b);
}

function rectOf(item) {
  const r = item?.rect;
  if (!r || ![r.x, r.y, r.w, r.h].every((v) => Number.isFinite(Number(v)))) return null;
  return { x: Number(r.x), y: Number(r.y), w: Number(r.w), h: Number(r.h) };
}

function overlapX(a, b) {
  const left = Math.max(a.x, b.x);
  const right = Math.min(a.x + a.w, b.x + b.w);
  return Math.max(0, right - left);
}

/** rect 是否落在 box 里（box 外扩 pad px 容差）—— 用来认「这是单元格里画出来的值文字」。 */
function insideRect(rect, box, pad = 3) {
  return rect.x >= box.x - pad
    && rect.y >= box.y - pad
    && rect.x + rect.w <= box.x + box.w + pad * 2
    && rect.y + rect.h <= box.y + box.h + pad * 2;
}

/**
 * 表头候选：在行上方 maxGap 之内、且与**某个单元格**横向重叠的文字元素，只留**离行最近的那一带**。
 *
 * 为什么必须「与某个单元格横向重叠」：同一个界面里还有工具栏（新增行/删除行/批量填充）、
 * 汇总行（10 / 10）、单元格里渲染出来的值文字（金蝶把值也画成 Text，y 比单元格低几十像素）。
 * 用「落不落在某列上」这一条就能把工具栏和汇总行全部筛掉，不用认那几个字。
 * 为什么还要「只留最近那一带」（2026-11-20 15:2x 真机改）：光靠固定间距切不准 —— 老单表头底边离行顶
 * 39 px、工具栏 89 px（70 正好夹在中间，够用），可**新建单**布局更紧：表头离行顶 14 px、工具栏 64 px，
 * 70 把「删除行 / 批量填充 / 推荐供应商」全带进来，回执的列名清单里就混进了工具栏按钮。
 * 现在按带子取（同一带 ±20 px），最近那一带就是表头；工具栏/页签都在更上面，天然被挡。
 * maxGap 仍留作上限（表头离得特别远的界面用 `{maxGap:220}`），但选带规则优先。
 *
 * `cellRects`（2026-11-23 补）：网格里**所有行**的单元格矩形。金蝶把单元格里的值也画成一个 `Text`，
 * 上面的行一旦填了值，那些值文字离目标行比真表头更近，会被当成表头 —— 实测第 3 行写值时列名清单
 * 变成「2 · 测试物料 · ¥0.00」。判据：值文字**落在某个单元格矩形里**，真表头不会。
 */
export function headerCandidates(textItems, cells, { maxGap = 70, minOverlap = 4, bandTolerance = 20, cellRects = [] } = {}) {
  const spans = cells.map(rectOf).filter(Boolean);
  if (spans.length === 0) return [];
  const boxes = (Array.isArray(cellRects) ? cellRects : []).map((r) => rectOf({ rect: r })).filter(Boolean);
  const rowTop = Math.min(...spans.map((r) => r.y));
  const out = [];
  for (const item of Array.isArray(textItems) ? textItems : []) {
    const rect = rectOf(item);
    if (!rect) continue;
    const name = String(item?.name ?? "").trim();
    if (!name) continue;
    // 单元格里画出来的值文字，不是表头
    if (boxes.length > 0 && boxes.some((box) => insideRect(rect, box))) continue;
    // 表头必须在行上方（含紧贴上沿），且不能高得太离谱（那是上一块面板的字）
    const bottom = rect.y + rect.h;
    if (bottom > rowTop + 2) continue;
    if (rowTop - bottom > maxGap) continue;
    const best = spans
      .map((span, index) => ({ index, overlap: overlapX(rect, span) }))
      .sort((a, b) => b.overlap - a.overlap)[0];
    if (!best || best.overlap < minOverlap) continue;
    if (/\*\s*$/.test(name) || name === "*") continue; // 必录星号是单独一个 Text，不是列名
    out.push({ ...item, header: { name, rect, overlap: best.overlap } });
  }
  if (out.length === 0) return [];
  // 只留离行最近的那一带（同一带 ±bandTolerance）：表头就是它；工具栏、页签、面板标题都在更上面。
  const nearest = Math.max(...out.map((item) => item.header.rect.y));
  const band = out.filter((item) => nearest - item.header.rect.y <= bandTolerance);
  return band.sort((a, b) => a.header.rect.x - b.header.rect.x);
}

/**
 * 列名 → 单元格。精确匹配优先，其次包含（「申请数量」命中「申请数量 *」这种）。
 * 返回 `{ cell, header, ambiguous }` 或 `{ error, columns }`。
 */
export function locateColumn(headers, cells, columnName) {
  const want = String(columnName ?? "").trim();
  const spans = cells.map((c) => ({ cell: c, rect: rectOf(c) })).filter((x) => x.rect);
  const columns = describeColumns(headers);
  if (!want) return { error: "COLUMN_REQUIRED", columns };
  if (spans.length === 0) return { error: "ROW_NOT_FOUND", columns };

  const pickFor = (header) => {
    const best = spans
      .map((span) => ({ span, overlap: overlapX(header.header.rect, span.rect) }))
      .sort((a, b) => b.overlap - a.overlap)[0];
    return best && best.overlap > 0 ? { cell: best.span.cell, header } : null;
  };

  const exact = headers.filter((h) => h.header.name === want);
  if (exact.length === 1) {
    const hit = pickFor(exact[0]);
    if (hit) return { ...hit, ambiguous: false };
  }
  if (exact.length > 1) {
    // 同名表头出现两次（冻结列 + 滚动区各画一份）：取最左那份，并如实报 ambiguous
    const hit = pickFor(exact[0]);
    if (hit) return { ...hit, ambiguous: true };
  }
  const fuzzy = headers.filter((h) => h.header.name.includes(want));
  if (fuzzy.length >= 1) {
    const hit = pickFor(fuzzy[0]);
    if (hit) return { ...hit, ambiguous: fuzzy.length > 1 };
  }
  return { error: "COLUMN_NOT_FOUND", columns };
}

/** 列名清单（按 x 排序、去重；同一列被画了两份也只在清单里出现一次）。 */
export function describeColumns(headers) {
  const out = [];
  for (const h of Array.isArray(headers) ? headers : []) {
    const name = h?.header?.name ?? String(h?.name ?? "").trim();
    if (!name || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}

/**
 * 写完之后的判定（纯函数，台架钉死四种结局）：
 *   replaced —— 读回的就是要写的那串字（唯一算成功的）
 *   appended —— 读回里含新值、但还有别的字（典型的「旧值没清就往上叠」）
 *   empty    —— 读回是空的（没进去 / 被必录校验吞了 / 在等 F7）
 *   other    —— 读回是另一串字（基础资料编码被解析成了别的，或写到隔壁列了）
 *
 * 数字要按数比，不能按字比：金蝶的数量列写 10 读回是 `10.0000000000`（真机实测），
 * 按字符串比会判成「旧值没清就叠上去了」，于是一张填对了的单被报成失败、还白按一次 F7。
 */
export function judgeGridValue(after, typed) {
  const want = String(typed ?? "");
  const got = String(after ?? "");
  if (got === want) return "replaced";
  if (got.length === 0) return "empty";
  const num = (s) => {
    const t = String(s).replace(/[,\s]/g, "");
    if (!t) return null;
    const v = Number(t);
    return Number.isFinite(v) ? v : null;
  };
  const a = num(got);
  const b = num(want);
  if (a !== null && b !== null) return a === b ? "replaced" : "other"; // 两边都是数：按数比，不等就是真不等
  if (want.length > 0 && got.includes(want)) return "appended";
  return "other";
}

/** 界面上有什么可写的（回执里那句「这一行有这些列：…」） */
export function summarizeRow(cells, limit = 8) {
  const filled = [];
  for (const c of Array.isArray(cells) ? cells : []) {
    const v = c?.cell?.hasValue ? String(c.cell.value).trim() : "";
    if (v) filled.push(`${c.cell.column}=${v}`);
  }
  if (filled.length === 0) return "这一行还都是空的";
  const shown = filled.slice(0, Math.max(1, limit));
  return `这一行已有 ${filled.length} 格有值：${shown.join(" · ")}${filled.length > shown.length ? " …" : ""}`;
}
