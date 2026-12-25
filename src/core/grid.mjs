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

/**
 * 找行时报的键值相等：只去掉首尾空白后**逐字相等**。
 * 2026-12-25 口径：不猜、不做包含、不做数值近似（"10" 不等于 "10.0000"，"XSDD000067" 不等于 "XSDD0000670"）——
 * 定错行再去写，比报 ROW_NOT_FOUND 贵得多；找不到时把真实行号和 `ROW_NOT_UNIQUE` 给回去，让人把条件写全。
 */
export function cellValueEquals(cellValue, wanted) {
  if (cellValue == null || wanted == null) return false;
  return String(cellValue).trim() === String(wanted).trim();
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
 * 列名 → 单元格。**只认精确列名**（去掉首尾空白后逐字相等）。
 *
 * 2026-12-23 口径（金蝶 r11 基线）：以前找不到精确列名就按「包含」去猜（写「数量」落到
 * 「申请数量」），回执写的又是被猜中的那个列名 —— 调用方以为写的是「数量」，其实写进了别的列，
 * 接着就保存了。写错列比报错更贵，所以现在**不猜**：不精确命中就回 COLUMN_NOT_FOUND，
 * 把真实列名清单和「相近的列名」（near）一起给回去，让调用方写全名重发。
 * 同名表头出现两份（冻结列 + 滚动区各画一份）仍算命中：取最左那份并如实报 ambiguous。
 * 返回 `{ cell, header, ambiguous }` 或 `{ error, columns, near }`。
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
  const near = [...new Set(
    headers
      .map((h) => h.header.name)
      .filter((name) => name && name !== want && (name.includes(want) || want.includes(name))),
  )];
  return { error: "COLUMN_NOT_FOUND", columns, near };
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

/** 日期/时间列名判据（只用来决定输入要不要压成紧凑数字，不用于判定是不是日期值）。 */
function isDateLikeColumn(name) {
  return /(?:日期|时间|date|time)/i.test(String(name ?? "").trim());
}

/**
 * 日期值解析。金蝶的日期时间列读回 `2026/12/29 00:00:00`，而用户/模型也可能写紧凑的
 * `20261229` 或 `20261229000000`。两边先换成同一个 `YYYYMMDDHHmmss` 再比，才不会把
 * 「写 20261229、读回 2026/12/29 00:00:00」误判成不一致。
 */
function parseDateValue(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const pad = (v) => String(v).padStart(2, "0");
  let y;
  let mo;
  let d;
  let h = 0;
  let mi = 0;
  let s = 0;
  let hasTime = false;
  let m = /^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (m) {
    y = Number(m[1]);
    mo = Number(m[2]);
    d = Number(m[3]);
    if (m[4] !== undefined) {
      hasTime = true;
      h = Number(m[4]);
      mi = Number(m[5]);
      s = m[6] === undefined ? 0 : Number(m[6]);
    }
  } else {
    m = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2}))?$/.exec(text);
    if (!m) return null;
    y = Number(m[1]);
    mo = Number(m[2]);
    d = Number(m[3]);
    if (m[4] !== undefined) {
      hasTime = true;
      h = Number(m[4]);
      mi = Number(m[5]);
      s = Number(m[6]);
    }
  }
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return null;
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (d > days) return null;
  const date = `${String(y).padStart(4, "0")}${pad(mo)}${pad(d)}`;
  const time = `${pad(h)}${pad(mi)}${pad(s)}`;
  return { date, time, key: `${date}${time}`, hasTime };
}

/**
 * 日期列写入前的格式规范化。
 *
 * 2026-12-22 真机：往采购申请单的「到货日期」打 `2026/12/22`（两种时间写法都试了），
 * 控件读回 `2026/12/12 22:00:00`；打紧凑的 `20261229` 才正确读回 `2026/12/29 00:00:00`。
 * 所以只有「表头像日期/时间列」或「这一格原来是日期值」时才压成紧凑数字，避免改坏
 * 备注里的普通日期文字。已经紧凑的输入原样保留；未识别的输入一字不动。
 */
export function normalizeGridDateInput(text, { column = "", before = "" } = {}) {
  const original = String(text ?? "");
  const parsed = parseDateValue(original);
  if (!parsed) return { text: original, changed: false };
  if (!isDateLikeColumn(column) && !parseDateValue(before)) return { text: original, changed: false };
  const compact = parsed.hasTime && parsed.time !== "000000" ? `${parsed.date}${parsed.time}` : parsed.date;
  return { text: compact, changed: compact !== original };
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
 * 日期同理：写 `20261229`、读回 `2026/12/29 00:00:00` 是同一个时刻，不能按字面判失败；
 * 但 `2026/12/12 22:00:00` 和 `2026/12/22` 仍是两个不同时刻（真的写错就继续报 other）。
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
  const dateGot = parseDateValue(got);
  const dateWant = parseDateValue(want);
  if (dateGot && dateWant) return dateGot.key === dateWant.key ? "replaced" : "other";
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

/**
 * 单元格局内的查找放大镜（金蝶基础资料列 / 明细物料编码格右侧那个无名 Button）。
 *
 * 2026-12-22 真机：物料编码格输入 `TEST01` 后，格内出现一个 18×18 的无名 Button；
 * 点它才打开「物料列表」。它不在格子的 UIT 树外面，UIA 只按矩形报；这里按
 * 「整个按钮落在这一格 ±4 px 内」找，多个时取最靠右的（放大镜永远贴在右边缘）。
 * 名字不强制为空：金蝶不同版本会给它「查询 / 选择」之类的名字，也可能是空。
 */
export function findCellMagnifier(buttons, cellRect, pad = 4) {
  const box = rectOf({ rect: cellRect });
  if (!box) return null;
  const hits = [];
  for (const item of Array.isArray(buttons) ? buttons : []) {
    const r = rectOf(item);
    if (!r || r.w <= 0 || r.h <= 0) continue;
    if (r.w > Math.max(72, box.w * 0.6) || r.h > box.h + pad * 2) continue;
    if (r.x < box.x - pad || r.y < box.y - pad) continue;
    if (r.x + r.w > box.x + box.w + pad || r.y + r.h > box.y + box.h + pad) continue;
    const name = String(item?.name ?? "").trim();
    if (name && !/放大|查询|选择|查找|浏览|lookup|search|select/i.test(name)) continue;
    hits.push({ item, r });
  }
  hits.sort((a, b) => (b.r.x + b.r.w) - (a.r.x + a.r.w) || (a.r.y - b.r.y));
  return hits[0]?.item ?? null;
}
