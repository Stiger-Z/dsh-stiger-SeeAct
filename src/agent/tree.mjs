/**
 * tree.mjs —— 「进度树」的形状与纯函数（2026-12-14 · A3 · 照 DSH 0.3.0 的时间线做）。
 *
 * 病在哪：见行只有一次性「规划卡」（`plan.md` 写完就沉底）和一条只看三态的清单（`todo`）。
 * 长活跑到第 7 步、卡在等一个 F7 字段时，人只看见「执行步骤」，模型只看见一串消息 ——
 * 谁都说不出「第几步、卡在哪、这步做成了什么」。
 *
 * 做法：**不新增工具**，把 `todo` 扩成一张带状态的树（叶子 = 一步）：
 *   · 四态 `pending / in_progress / completed / blocked`（卡住要一句话说清卡在哪）；
 *   · 每条可带一句 `note`（这步的结果 / 阻塞原因）—— 收尾时它就是工作记录；
 *   · 初值来自已确认的 `plan.md` 步骤（计划是人的契约，树是它的推进器，不改计划本体）。
 *
 * 为什么纯函数：树要同时喂三方 —— 模型（回执）、断点（`resume.json`）、界面（折叠面板）。
 * 三处各写一遍必然对不上号，所以形状、计数、文案都在这里定死，谁用谁取。
 */

/** 一张树的叶子数上限（与 `plan` 的 12 步对齐：树是计划的推进器，不该比计划长半截）。 */
export const TREE_MAX = 12;

export const TREE_STATUSES = ['pending', 'in_progress', 'completed', 'blocked'];

/** 纯文字标记（回执 / 断点用；界面另有自己的点样式）。 */
export const TREE_MARKS = { pending: '·', in_progress: '▸', completed: '✓', blocked: '⊘' };

export const TREE_WORDS = { pending: '没开始', in_progress: '正在做', completed: '做完', blocked: '卡住' };

const clip = (text, n) => {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** 一条叶子的标准形状（多余字段一律丢掉：树存在断点里，别塞没用的东西进去）。 */
export function emptyItem(content = '', status = 'pending', note = '') {
  return { content: clip(content, 200), status: TREE_STATUSES.includes(status) ? status : 'pending', note: clip(note, 160) };
}

/**
 * 校验并规整模型给的树（**纯函数**）。返回 `{ ok, items, text }`：
 * `ok:false` 时 `text` 是要回给模型的那句话（这一下不算改了树）。
 */
export function normalizeTree(raw) {
  if (!Array.isArray(raw)) {
    return { ok: false, items: [], text: 'todos 要给数组：[{content:"…", status:"pending", note:"可选一句结果"}, …]，一条一句话。' };
  }
  if (raw.length > TREE_MAX) {
    return { ok: false, items: [], text: `树最多 ${TREE_MAX} 条（给了 ${raw.length} 条）：先合并成阶段，做的时候再细拆。` };
  }
  const items = [];
  let doing = 0;
  for (const [index, item] of raw.entries()) {
    const source = typeof item === 'string' ? { content: item } : item ?? {};
    const content = clip(source.content, 200);
    if (!content) return { ok: false, items: [], text: `第 ${index + 1} 条没有 content（每一条都要一句话）；这次没有改树。` };
    const status = TREE_STATUSES.includes(String(source.status ?? '')) ? String(source.status) : 'pending';
    const note = clip(source.note, 160);
    // 卡住必须说清卡在哪：只写 blocked、不说原因，人看到的就是一个红点，模型下轮也判不出能不能继续。
    if (status === 'blocked' && !note) {
      return { ok: false, items: [], text: `第 ${index + 1} 条标了 blocked（卡住），要补一句 note 说清卡在哪（等谁 / 等哪个字段 / 什么挡住了）；这次没有改树。` };
    }
    if (status === 'in_progress') doing += 1;
    items.push({ content, status, note });
  }
  // 多条「正在做」不拦（老提示词里可能就写着两三条并行），只在回执里点一句 —— 拦下来会让人以为工具坏了。
  const warn = doing > 1 ? `同时有 ${doing} 条「正在做」：一条活一次只推进一步，其余该是 pending 或 completed。` : '';
  return { ok: true, items, text: '', warn };
}

/** 计数 + 当前那一步（第一条没做完的）。空树返回全 0 / null。 */
export function treeStats(items = []) {
  const list = Array.isArray(items) ? items : [];
  const total = list.length;
  const done = list.filter((item) => item?.status === 'completed').length;
  const doing = list.filter((item) => item?.status === 'in_progress').length;
  const blocked = list.filter((item) => item?.status === 'blocked').length;
  const index = list.findIndex((item) => item?.status !== 'completed');
  const next = index >= 0 ? list[index] : null;
  return { total, done, doing, blocked, next, nextIndex: index };
}

/** 进度百分比（只有 total>0 才有意义；界面的细条用它）。 */
export function treePercent(items = []) {
  const { total, done } = treeStats(items);
  return total ? Math.round((done / total) * 100) : 0;
}

/**
 * 一行摘要：`7/12 · 第 8 步 打开 F7 选客户` / 卡住时 `7/12 · 卡在第 8 步 …` / 全做完 `12/12 · 全部做完`。
 * 界面那一行和断点那一行都用它 —— 两处说法一致，人才不会以为在看两件事。
 */
export function treeHeadline(items = []) {
  const { total, done, next, nextIndex } = treeStats(items);
  if (!total) return '';
  if (!next) return `${done}/${total} · 全部做完`;
  const word = next.status === 'blocked' ? '卡在第' : '第';
  return `${done}/${total} · ${word} ${nextIndex + 1} 步 ${clip(next.content, 40)}`;
}

/** 计划 → 全 pending 的树（`plan.steps[].do` 是一句话，正好当叶子标题）。 */
export function treeFromPlan(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  return steps
    .slice(0, TREE_MAX)
    .map((step) => {
      const content = clip(step?.do, 200);
      return content ? { content, status: 'pending', note: '' } : null;
    })
    .filter(Boolean);
}

/** 树 → 文字（回执、断点、报告共用）。`compact:true` 只留标记 + 标题，不带 note。 */
export function treeLines(items = [], { compact = false } = {}) {
  return (Array.isArray(items) ? items : [])
    .map((item, index) => {
      const mark = TREE_MARKS[item?.status] ?? '·';
      const head = `${mark} ${index + 1}. ${clip(item?.content, 120)}`;
      if (compact || !item?.note) return head;
      return `${head}\n   ${clip(item.note, 160)}`;
    })
    .join('\n');
}

/**
 * 「等人」收尾时把正在做的那条标成卡住（**机械动作**：不猜原因，只记「上一轮就停在这一步」）。
 *
 * 为什么不让模型自己写：等人是引擎侧的收尾，模型这时候已经不在跑了；留下一个 `▸ 正在做`
 * 会让人以为它还在推进，下次接着干时也会以为这步已经有结论。
 */
export function markTreeWaiting(items = [], waiting = '') {
  const word = { approval: '等审批', handover: '等接手', plan: '等确认计划', answer: '等回答' }[String(waiting)] ?? '等人';
  return (Array.isArray(items) ? items : []).map((item) =>
    item?.status === 'in_progress'
      ? { ...item, status: 'blocked', note: clip(item.note || `上一轮收尾时还停在这一步（${word}）`, 160) }
      : item,
  );
}

/**
 * 没跑完就断了（被停 / 预算用满 / 报错）时，把在推的那条标成卡住 —— 同样只记机械事实。
 * 理由与 `markTreeWaiting` 相同：留一个 `▸ 正在做` 会让人以为它还在跑。
 */
export function markTreeStale(items = [], note = '上一轮没跑完就停在这一步') {
  return (Array.isArray(items) ? items : []).map((item) =>
    item?.status === 'in_progress' ? { ...item, status: 'blocked', note: clip(item.note || note, 160) } : item,
  );
}

/** 树是不是「全做完了」（收尾/界面自动折叠用）。 */
export function treeAllDone(items = []) {
  const list = Array.isArray(items) ? items : [];
  return list.length > 0 && list.every((item) => item?.status === 'completed');
}
