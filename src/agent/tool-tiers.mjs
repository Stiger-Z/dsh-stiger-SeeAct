/**
 * 工具闸门（5.2，2026-11-30；2026-12-08 起 browser / routine 也进闸门）
 *
 * 为什么要有这一层：
 *   `tools[]` 13 个 / 19 557 字符 ≈ 7.8k token/步，每步都付；其中 `act` 一个就 5 200 字符。
 *   单步小活（点两下记事本 / 读一个文件）用不到 `schedule`（1 622 字符）、`web_search`、`run_python`、`browser`（2 455）、`routine`（1 000）。
 *   量法与档位设计见 `00、DSH助手\docs\5.2-工具闸门-任务卡.md`；browser / routine 降档的实测见
 *   `00、DSH助手\reports\独立端常驻文本审计-2026-12-08.md` §3 #3。
 *
 * 四条设计口径（别改坏）：
 *   1. **判定只认机器看得懂的信号**：任务文本里的关键词（`/名字`、靠技能、要算数、多步、每天、链接）。
 *      **不让模型自己报档位** —— 它懒得说就等于没闸门（任务卡里已写这个失败码）。
 *   2. **判不准就往上加，不往下减**：这一轮一旦升级，后面不再降回小档 —— 模型中途发现要联网，
 *      它说的那句话（「我没法联网」）会触发升档，下一步工具就到手；降档只会把它的手又收回去。
 *   3. **只闸内置 13 个**：MCP / ERP 工具（`mcp__*`）原样全给 —— 它们按客户现场配置，
 *      名字与数量都不固定，闸门不替客户猜哪几个有用。
 *
 * 开关：`SEEACT_TOOLS=full`（或 `agent.json` 的 `tools:"full"`）强制全量，排障与台架对照用；
 *      用户说「开全档 / 全部工具」也当场全量（人在与模型说了算）。
 *
 * 回滚：删掉 `loop.mjs` 里 import + 装配点那几行即可，`TOOL_DEFS` 与执行派发一字不动。
 */

/** 默认档（永远给）：桌面四件 + skill + 两道门。
 *  - ask / plan 必须常驻 —— 去掉它们，WAITING_ANSWER / NEEDS_PLAN 两道门当场失效。
 *  - skill 必须常驻 —— 系统提示里挂着技能指针 + 知识包清单，「照它的步骤做」是随时可能发生的；
 *    「录一张销售订单」这种话不含「技能」二字，关键词判不出来，靠判据加档就会让模型知道该取正文、却没有手。
 *    它只有 1 227 字符，比漏掉一次技能正文（模型凭记忆瞎点）便宜得多。
 *  - browser（2 455 字符）与 routine（1 000 字符）**不在默认档**（2026-12-08 起）：它们是整份工具面里最贵的两块，
 *    而「点两下记事本 / 读一个文件」永远用不到。网页活走扩展档、例程活走例程档，都有关键词兜着，
 *    判漏了还有 `liftFromAnswer`（模型说「没法开网页」就把档补上）。 */
export const CORE_TOOLS = ['see', 'act', 'file', 'shell', 'skill', 'ask', 'plan'];

/** 浏览器档：话里有链接 / 网址 / 网页 / 浏览器时加（跟扩展档一起开）。 */
export const BROWSER_TOOLS = ['browser'];

/** 例程档：话里提到「例程 / 按上次那样 / 再来一遍」时加。 */
export const ROUTINE_TOOLS = ['routine'];

/** 知识档：要算数或批处理 / 说是多步活 / 说「每天·到点」时加。 */
export const KNOWLEDGE_TOOLS = ['run_python', 'todo', 'schedule'];

/** 扩展档：话里有链接、网址、「查一下 / 搜一下」时加。 */
export const WEB_TOOLS = ['web_search', 'web_fetch'];

/** 闸门管的全部内置工具（名字必须与 `tools.mjs` 的 TOOL_DEFS 一一对上，台架会断言）。 */
export const GATED_TOOLS = new Set([...CORE_TOOLS, ...BROWSER_TOOLS, ...ROUTINE_TOOLS, ...KNOWLEDGE_TOOLS, ...WEB_TOOLS]);

/* 判定词表。中文任务为主，英文只收会跟工具名一起出现的少量词。
   宁可多加一档（≈2.3k 字符/步），也不能让它「不知道有那件工具」—— 见任务卡 §三档。 */
const RE_SKILL = /(^|\s)\/[a-z][\w-]{1,24}(\s|$)|技能|知识包|场景|手册|按.{0,6}(流程|规范|清单|步骤)走|照.{0,6}(流程|规范|手册)/i;
const RE_COMPUTE = /算一?下|统计|汇总|求和|平均|占比|公式|正则|JSON|python|脚本|批处理|批量|转换格式|解析|清洗|排序|去重|合并|拆分|编码|base64|\b(xlsx|csv|docx|pptx|pdf|excel|word|ppt)\b|表格|报告|文档/;
const RE_MULTI = /多步|分几步|一步一步|计划|待办|todo|清单|依次|先.{0,30}再.{0,30}(然后|最后)|流程|步骤/;
const RE_SCHEDULE = /每天|每日|每周|每月|每隔|定时|到点|提醒|计划任务|schedule/i;
/* 能力名（中英文都收）：prompt 教模型「说一声『要开 X』」，X 是**工具名** ——
   只认中文能力词时，`要开 web_search` 判不出来（2026-11-30 复核实测），文案与闸门就打架。
   `python` / `schedule` / `todo` 原本侥幸命中，web_search / web_fetch 两个名字没有任何关键词 —— 所以单列这一组。 */
const CAPS = '联网|上网|搜索|网页|浏览|浏览器|browser|例程|routine|脚本|python|技能|知识包|定时|工具|计划任务|web_?search|web_?fetch|run_?python|schedule|todo';
const RE_WEB = /https?:\/\/|www\.|\.(com|cn|net|org|io|ai)\b|网址|链接|网页|网站|官网|搜索|搜一下|百度|谷歌|google|bing|联网|上网|浏览器|browser|查一下.{0,8}(网上|网页|官网)|最新(版本|新闻|消息|行情|价格)|新闻|行情|web_?search|web_?fetch/i;
const RE_ROUTINE = /例程|routine|按上次|像上次|上次那样|上次怎么|跟上回(一样)?|再来一遍|再跑一遍|重跑一遍/i;
const RE_FULL = /开全档|全量工具|全部工具|放开工具|全开/;

/** 这一轮要哪几档（按任务文本判；返回 `{knowledge, web, routine}` 布尔）。 */
export function tiersFor(text) {
  const s = String(text ?? '');
  const knowledge = RE_SKILL.test(s) || RE_COMPUTE.test(s) || RE_MULTI.test(s) || RE_SCHEDULE.test(s);
  const web = RE_WEB.test(s);
  const routine = RE_ROUTINE.test(s);
  return { knowledge, web, routine };
}

/** 闸门是不是被强制关掉（全量）。 */
export function gateDisabled(opts = {}) {
  const env = opts.env ?? process.env;
  if (String(env?.SEEACT_TOOLS ?? '').trim().toLowerCase() === 'full') return true;
  if (String(opts.config?.tools ?? '').trim().toLowerCase() === 'full') return true;
  return false;
}

/** 用户明确说「开全档」：这一轮全量（和 `SEEACT_TOOLS=full` 同一条出口）。 */
export function asksFull(text) {
  return RE_FULL.test(String(text ?? ''));
}

/**
 * 从全量 defs 里挑这一轮要发的那些。
 * @param {Array} defs  `tools.defs`（可能已含 MCP 工具）
 * @param {string} text 判据文本（本轮用户话 + 最近一句历史）
 * @param {object} [opts] `{env, config}`
 * @returns {{defs: Array, full: boolean, tiers: {knowledge:boolean, web:boolean}, enabled: string[], removed: number, savedChars: number}}
 */
export function selectToolDefs(defs, text, opts = {}) {
  const list = Array.isArray(defs) ? defs : [];
  const full = gateDisabled(opts) || asksFull(text);
  const tiers = full ? { knowledge: true, web: true, routine: true } : tiersFor(text);
  const wanted = new Set(CORE_TOOLS);
  if (tiers.knowledge) for (const name of KNOWLEDGE_TOOLS) wanted.add(name);
  if (tiers.web) for (const name of [...WEB_TOOLS, ...BROWSER_TOOLS]) wanted.add(name);
  if (tiers.routine) for (const name of ROUTINE_TOOLS) wanted.add(name);

  let removed = 0;
  let savedChars = 0;
  const out = [];
  for (const def of list) {
    const name = String(def?.function?.name ?? '');
    // 非内置工具（`mcp__*`、以后外挂的）原样给：闸门只认自己管的 13 个名字。
    if (!GATED_TOOLS.has(name) || wanted.has(name)) {
      out.push(def);
      continue;
    }
    removed += 1;
    try {
      savedChars += JSON.stringify(def).length;
    } catch {
      /* 算不出就不算，别为一行日志把工具面拖垮 */
    }
  }
  return {
    defs: out,
    full,
    tiers,
    enabled: [...wanted],
    removed,
    savedChars,
  };
}

/**
 * 模型答完之后、收工之前再看一眼：它是不是在说「这轮缺某样能力」。
 * 只认明确的「没有 / 没开 / 无法 + 能力名」或「需要你给我开 + 能力名」，
 * 并且排除否定句（「不需要联网」不算）。命中就返回要补的档，`loop` 推它一步接着做。
 * @returns {string[]|null} 例如 `['web']`
 */
export function liftFromAnswer(answer, currentTiers = {}) {
  const s = String(answer ?? '');
  if (!s) return null;
  if (new RegExp(`(不用|不需要|无需|不必)[^。\\n]{0,12}(${CAPS})`, 'i').test(s)) return null;
  const blocked = new RegExp(`(没有|没开|未开|没法|无法|不能|做不到|缺少|缺)[^。\\n]{0,24}(${CAPS})`, 'i').test(s)
    || new RegExp(`(需要|请|得|要)[^。\\n]{0,10}(开|打开|给我)[^。\\n]{0,10}(${CAPS})`, 'i').test(s);
  if (!blocked) return null;
  const want = tiersFor(s);
  const add = [];
  if (want.knowledge && !currentTiers.knowledge) add.push('knowledge');
  if (want.web && !currentTiers.web) add.push('web');
  if (want.routine && !currentTiers.routine) add.push('routine');
  return add.length ? add : null;
}

/** 一行日志：给了哪些 + 省了多少（给终端 / 诊断包看）。 */
export function describeGate(state) {
  const saved = state?.savedChars > 0 ? `，省 ${state.savedChars} 字符 ≈${Math.round(state.savedChars / 2.5)} token/步` : '';
  const tiers = [state?.tiers?.knowledge ? '知识档' : '', state?.tiers?.web ? '扩展档' : '', state?.tiers?.routine ? '例程档' : '']
    .filter(Boolean).join('+') || '默认档';
  return `${tiers}：${(state?.enabled ?? []).join(' / ')}${state?.full ? '（全量）' : saved}`;
}
