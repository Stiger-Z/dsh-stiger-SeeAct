/**
 * ask-plan.mjs —— `ask` / `plan` 两个工具的**形状**：schema、校验、计划文件（2026-11-25）。
 *
 * 为什么单独一份（不塞进 tools.mjs）：
 *   · tools.mjs 已经 1200 行，塞进去以后「这两个工具要什么形状」更难找；
 *   · 校验是纯函数，可以单独测（`tools\test-ask.mjs` / `tools\test-plan-gate.mjs`）；
 *   · 独立版仓与插件仓共用执行核，这两个文件在两边逐字相同，别在别处再写一套。
 *
 * 口径（人定的）：
 *   · 一轮 1–4 问；同一条需求最多两轮（第三轮必须自己取默认值做完）—— 防审问，见 `gate.mjs`。
 *   · 每问可带选项、可标 `optional`；**可跳过 ≠ 人同意了你的默认值**，答复里要写「我按 X 做的」。
 *   · 计划：目标一句、验收标准逐条（每条要能被验）、步骤每步带「怎么验」、需要人给的、风险。
 */

export const ASK_TOOL_DEF = {
  type: 'function',
  function: {
    name: 'ask',
    description:
      '结构化提问：把要问的**列成 1–4 项**（每项可带选项），让人点选或打字，而不是在正文里散着问。'
      + '**它是这一轮的终点**：先把能查的查完、把现场和结论写在前面，最后再调它 —— 调完这一轮就停，'
      + '人答完（或明说跳过）再接着做。**有未答的问题时，改东西 / 点界面 / 跑命令会被拦成 WAITING_ANSWER**'
      + '（读文件、看屏、检索照常，但别边问边做，那是白烧步数）。'
      + '**跳过不等于他同意你的默认做法** —— 跳过之后按你的默认做，答复里写「我按 X 做的」。'
      + '同一条需求最多问两轮，第三轮就必须自己取默认值做完；用户已经给过准话（随便 / 你定 / 都行）就别问。',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          description: '1–4 问，按重要程度排；问之前先查技能 / 检索，能自己查到的别问人',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '短标识（如 scope / done），回执和答案里用它；省略就按 q1、q2 排' },
              question: { type: 'string', description: '一个问题，一句话；能给出推测的写「我猜是 X，不对你说」' },
              options: {
                type: 'array',
                items: { type: 'string' },
                description: '可选项（1–6 个，每个短到能当按钮）；不给就是自由回答',
              },
              optional: { type: 'boolean', description: 'true = 这项可以跳过（跳过之后你按默认做，并在答复里写清）' },
            },
            required: ['question'],
          },
        },
        note: { type: 'string', description: '一句话说明「为什么问这些」，会显示在问题卡上方（可选）' },
        basis: {
          type: 'string',
          description:
            '依据：你**查了什么、在哪看到什么**（只读工具 + 对象/字段/单号 + 回执里的值），最多 240 字。'
            + '问题里带效果断言（已保存 / 没有生成 / 查不到 / 不存在）时**必须**填；'
            + '没有只读读回依据就不要问，先查证。',
        },
      },
      required: ['questions'],
      additionalProperties: true,
    },
  },
};

export const PLAN_TOOL_DEF = {
  type: 'function',
  function: {
    name: 'plan',
    description:
      '先规划再动手：把「打算怎么干」写成计划文件（`plan.md`，人看得到、压缩后还在）。'
      + '**这一轮前 3 次动手不拦；第 4 次起还没计划，改东西会被拦成 NEEDS_PLAN。**'
      + '验收标准是**收口对账**的依据：做完要逐条给证据，少一条不算完。'
      + '计划有回传通道时，人点「按这个做」才放行；改计划 = 重新确认。'
      + '**只给一版方案**；steps 里点明**关键文件**（改哪几个）和**复用的现成工具**（别为小活新造轮子）。'
      + '**人能看见的动作（打开界面 / 点按钮 / 界面出现变化）排在前 3 步**，摸底、查库、备份这类看不见的往后排 —— 人点了「按这个做」，要尽快看到东西动起来。'
      + '读文件、看屏、检索不用计划。三到五步能做完、且不写盘不动界面的小活不用调它。',
    parameters: {
      type: 'object',
      properties: {
        context: { type: 'string', description: '背景一句：为什么要做、现状是什么（可选；没有就省略）' },
        goal: { type: 'string', description: '一句话目标：做完长什么样（谁、在哪、看到什么）' },
        acceptance: {
          type: 'array',
          items: { type: 'string' },
          description: '验收标准，逐条、每条都能被验（收件箱真收到 / 退出码 0 / 文件里有这一行）；2–5 条',
        },
        steps: {
          type: 'array',
          description: '步骤（1–12 步），每步都要写「怎么验」—— 写不出怎么验的步骤，说明还没想清',
          items: {
            type: 'object',
            properties: {
              do: { type: 'string', description: '这一步做什么（一句话）；写清动哪个文件 / 复用哪个现成工具（新写就写「新写」）' },
              verify: { type: 'string', description: '怎么验它成了（看什么 / 跑什么命令 / 界面出现什么）' },
            },
            required: ['do', 'verify'],
          },
        },
        needFromUser: {
          type: 'array',
          items: { type: 'string' },
          description: '需要用户提供的东西（授权码、哪个组织、哪份文件）；没有就省略',
        },
        risks: {
          type: 'array',
          items: { type: 'string' },
          description: '预判会踩的坑（平台不认识某语法、字段必录、只能后台投递）；没有就省略',
        },
      },
      required: ['goal', 'acceptance', 'steps'],
      additionalProperties: true,
    },
  },
};

/* ------------------------------------------------------------------ 校验 */

const clip = (value, limit) => String(value ?? '').trim().slice(0, limit);

/** 选项：字符串或 `{label}` 都收，统一成 `{label}`。 */
function normalizeOptions(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list.slice(0, 6)
    .map((item) => clip(item && typeof item === 'object' ? item.label ?? item.value : item, 60))
    .filter(Boolean)
    .map((label) => ({ label }));
}

/**
 * `ask` 参数 → `{ok:true, questions}` / `{ok:false, text}`。
 * 这里的错都回给模型自己改，不回给用户 —— 所以每条都要说清「怎么改」。
 */
export function normalizeAsk(args = {}) {
  const raw = Array.isArray(args?.questions) ? args.questions : [];
  if (!raw.length) return { ok: false, text: 'ask 少一个 questions 数组（1–4 问，每问一句 question）。' };
  if (raw.length > 4) {
    return { ok: false, text: `ask 一次最多 4 问（给了 ${raw.length} 问）。挑最要紧的 4 个，其余自己查或取默认值。` };
  }
  const questions = [];
  const seen = new Set();
  for (const [index, item] of raw.entries()) {
    const text = clip(item?.question, 200);
    if (!text) return { ok: false, text: `第 ${index + 1} 问缺 question（一句话问题）。` };
    let id = clip(item?.id, 32) || `q${index + 1}`;
    while (seen.has(id)) id = `${id}_`;
    seen.add(id);
    questions.push({
      id,
      question: text,
      options: normalizeOptions(item?.options),
      optional: item?.optional === true,
      status: 'pending',
    });
  }
  return { ok: true, questions, note: clip(args?.note, 160), basis: clip(args?.basis, 240) };
}

const asList = (value, limit) => (Array.isArray(value) ? value : [])
  .map((item) => clip(item, 300))
  .filter(Boolean)
  .slice(0, limit);

/**
 * `plan` 参数 → `{ok:true, plan}` / `{ok:false, text}`。
 *
 * 校验的三条硬要求不是形式主义：
 *   · goal 说不出一句 → 人看不出要做什么；
 *   · acceptance 空 → 收口时没有对账依据，又会变成「模型自己说验证通过」；
 *   · step 缺 verify → 执行到一半就没法判断这一步成没成。
 */
export function normalizePlan(args = {}) {
  const goal = clip(args?.goal, 400);
  if (!goal) return { ok: false, text: 'plan 缺 goal：一句话说清做完长什么样。' };
  const context = clip(args?.context, 600);

  const acceptance = asList(args?.acceptance, 8);
  if (!acceptance.length) {
    return { ok: false, text: 'plan 的 acceptance 至少 1 条，而且要能验（收件箱真收到 / 退出码 0 / 文件里有这一行）。' };
  }

  const rawSteps = Array.isArray(args?.steps) ? args.steps : [];
  if (!rawSteps.length) return { ok: false, text: 'plan 的 steps 至少 1 步。' };
  if (rawSteps.length > 12) return { ok: false, text: `plan 最多 12 步（给了 ${rawSteps.length} 步）：先合并成阶段，做的时候再细拆。` };
  const steps = [];
  for (const [index, item] of rawSteps.entries()) {
    const doing = clip(item?.do, 200);
    const verify = clip(item?.verify, 200);
    if (!doing) return { ok: false, text: `第 ${index + 1} 步缺 do（这一步做什么）。` };
    if (!verify) return { ok: false, text: `第 ${index + 1} 步缺 verify（怎么验它成了）—— 写不出怎么验，说明这步还没想清。` };
    steps.push({ do: doing, verify });
  }

  return {
    ok: true,
    plan: {
      goal,
      ...(context ? { context } : {}),
      acceptance,
      steps,
      needFromUser: asList(args?.needFromUser, 6),
      risks: asList(args?.risks, 6),
    },
  };
}

/* ------------------------------------------------------------------ 落盘 */

/**
 * 计划 → `plan.md`（人复核 / 交接 / 压缩后接续的唯一依据）。
 * 写得像给人看的东西，不像 JSON：先目标，再验收（带勾选框，收口时逐条填证据），再步骤。
 */
export function planToMarkdown(plan, meta = {}) {
  const lines = [];
  const title = meta.title ? `# ${meta.title}` : '# 计划';
  lines.push(title);
  lines.push('');
  lines.push(`- 版本：v${meta.version ?? plan.version ?? 1}（${meta.status === 'confirmed' ? '已确认' : '草稿'}）`);
  if (meta.at || plan.at) lines.push(`- 时间：${meta.at ?? plan.at}`);
  if (meta.session) lines.push(`- 会话：${meta.session}`);
  lines.push('');
  if (plan.context) {
    lines.push('## 背景');
    lines.push('');
    lines.push(plan.context);
    lines.push('');
  }
  lines.push('## 目标');
  lines.push('');
  lines.push(plan.goal);
  lines.push('');
  lines.push('## 验收标准（做完逐条给证据，少一条不算完）');
  lines.push('');
  for (const item of plan.acceptance ?? []) lines.push(`- [ ] ${item}`);
  lines.push('');
  lines.push('## 步骤');
  lines.push('');
  lines.push('| # | 做什么 | 怎么验 |');
  lines.push('| --- | --- | --- |');
  (plan.steps ?? []).forEach((step, index) => {
    lines.push(`| ${index + 1} | ${escapeCell(step.do)} | ${escapeCell(step.verify)} |`);
  });
  if ((plan.needFromUser ?? []).length) {
    lines.push('');
    lines.push('## 需要你给的');
    lines.push('');
    for (const item of plan.needFromUser) lines.push(`- ${item}`);
  }
  if ((plan.risks ?? []).length) {
    lines.push('');
    lines.push('## 风险');
    lines.push('');
    for (const item of plan.risks) lines.push(`- ${item}`);
  }
  lines.push('');
  return lines.join('\n');
}

function escapeCell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** 计划给人看的一行摘要（回执 / 卡片标题用）。 */
export function summarizePlan(plan) {
  const steps = (plan?.steps ?? []).length;
  const checks = (plan?.acceptance ?? []).length;
  return `${clip(plan?.goal, 60)}（${steps} 步 · ${checks} 条验收）`;
}
