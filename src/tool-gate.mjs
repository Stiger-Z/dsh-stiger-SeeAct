/**
 * tool-gate.mjs — 「工具级门」：插件常开，三个 GUI 工具可收可放（0.11.17 加，0.18.0 默认常开）
 *
 * 为什么改架构（2026-11-11 用户拍板「按推荐来」）：
 *   旧做法是「bundle 默认关 → 命中 toggle 开 → 会话结束 toggle 关」。问题是关着的插件**不执行任何代码**，
 *   于是「自动想起它」只能靠 ~/.dsh/AGENTS.md 里 1 823 字符（≈508 token/步，每轮都在付）的散文，
 *   而且每次 toggle 都要 reload 插件表、整段提示词前缀失效（实测一次 ≈¥0.13）。
 *   宿主自带插件开发文档写明了两件我们原来没用上的事：
 *     ① `ctx.tools.restrict({allow, deny})` 只在**某个 agent 的 scoped ctx** 上生效，返回「解除这一个限制」的
 *        disposer（`tools.restrict() requires a scoped context (agent.ctx)`）—— 也就是「把工具从某个 agent
 *        的工具面里拿掉，但不卸载插件」；
 *     ② `ctx.systemPrompt.section({ text: () => ... })` 的正文可以是**函数**（每轮现算），per-agent 的口径段
 *        用 `agent.ctx.systemPrompt.section` 挂。
 *   于是「开/关」不必再是 bundle 级：插件一直 enabled（代码常驻、事件可听），三个重工具默认对每个 agent
 *   `restrict({deny})` 藏起来，只留一个 ~150 token 的入口工具 `gui`；模型判「这步必须动 GUI」时调它，
 *   解除 restrict，三个工具下一步就在；会话结束原 agent 被 dispose，新会话的新 agent 一创建就是关的。
 *
 * 与旧路径的关系：`restrict` 拿不到（命令行宿主 / 旧宿主）时整套退回 0.11.16 的行为 —— 静态口径段 +
 * 会话级 `set_bundle false`；本模块不参与，绝不让「门」把工具带崩。
 *
 * 口径上仍然认死理：**判据是能力级的**（下一步必须看屏幕像素 / 在别人窗口里点打字，而 MCP、接口、CLI、
 * 文件、导出导入都做不到），不认产品；金蝶的查询/建单/导出/对账一律不开。
 */

/** 入口工具名。短、好记、不和任何宿主工具重名（宿主内建工具里没有 `gui`）。 */
export const OPEN_TOOL_NAME = 'gui';

/** 被门收起来的三个重工具（注册名见 index.js 的 SEE_TOOL / ACT_TOOL / BROWSER_TOOL）。 */
export const GATED_TOOL_NAMES = Object.freeze(['see', 'act', 'browser']);

/**
 * 门关闭时挂在提示词里的常驻段（0.12.0 起 = 原 `skill seeact-drive` 的核心：判据 + 通道分工 + 硬禁）。
 *
 * 为什么关着也要给这么多（≈420 字 ≈ 117 token/步）：用户 2026-11-11 定的架构是「插件（判据/路由）常开，
 * 触发后启动 SeeAct（重工具）」。判据只住在技能里 = 模型得先想起来加载技能才可能开门，等于没常开；
 * 而工具定义（4 391 token）不放进来才是省钱的真正位置。所以常驻的是**判断**，按需的是**细节**（手册）。
 */
export const CLOSED_HINT_TEXT = `见行（SeeAct）现在收着（胶囊切到了「自动」或「强制关」）：要用先 gui({action:"open"})，开了就用到这段活结束（每次开关都让提示词重新计费，别反复开关）。
该不该用（唯一判据，认能力不认产品）：下一步必须看屏幕像素，或在别人的窗口里点 / 打字，而 MCP / HTTP / CLI / 读写文件 / 导出导入都做不到。能用 MCP、接口、命令行、文件、导出报表做完的优先走那些。
例外（用户有选择权）：操作类（打开 / 新建 / 查询 / 下推 / 单据动作）动手前先问用户走哪条通道：MCP / 见行 / 其他，附推荐 + 一句理由，等选定再执行；这段活里选过就别反复问。纯看屏 / 截图 / 排障，或别的通道明确做不到时，直接开见行。
开了选一条通道，别混用：browser 走网页（按 CSS 选择器或可见文字定位，不拍照不算坐标）；act 走自绘桌面 / 原生对话框 / 系统模态框（元素由 UIA 给，UIA 认不出的字用 ocr 按字点）；see 只看不点（截图 / OCR / 变化检测，点之前先确认位置，别凭记忆）。
三条硬禁（跳过细节也必须守）：退出类确认框永不按 Enter（Enter 常等于「是」）；永不为「重置」去 Stop-Process 别人的客户端；业务单据用户明确要求就保存/提交/审核（他要就做），没要求不主动动数据。
第一次碰屏幕前告诉用户：随时按 Esc 终止（只停这一轮）。失败先读返回里的 code 与提示，按它换通道或重新定位，别原样重试。`;

/**
 * 宿主这一版有没有 `tools.restrict`。**只能在插件自己的 ctx 上看「有没有这个方法」**，
 * 不能拿它试调：文档写明在非 scoped ctx 上调用会抛错（正是为了避免把全局工具对所有 agent 一起藏掉）。
 */
export function toolGateSupported(ctx) {
  try {
    return typeof ctx?.tools?.restrict === 'function';
  } catch {
    return false;
  }
}

/**
 * 建一个门。状态是「每个 agent 一份」：谁开谁关互不影响（主会话与子代理各自算）。
 *
 * `policy`（0.16.0）：用户侧硬开关读进来的当前模式（`auto` / `on` / `off`）。门自己不做判断，
 * 只在这个函数里问一次 —— 关掉时等于回到 0.15.0 的行为，所以默认 `() => 'auto'`。
 *
 * @param {{log?: (text: string) => void, gatedNames?: readonly string[], policy?: () => string}} [options]
 */
export function createToolGate({ log = () => {}, gatedNames = GATED_TOOL_NAMES, policy = () => 'auto' } = {}) {
  const deny = Object.freeze([...gatedNames]);
  /** 读用户侧模式；调用方抛错也不能让门崩掉（读不到就当 auto）。 */
  const policyOf = () => {
    try {
      const mode = policy();
      return mode === 'on' || mode === 'off' ? mode : 'auto';
    } catch {
      return 'auto';
    }
  };
  /** @type {Map<any, {supported: boolean, lift: (() => void) | null, open: boolean, opens: number, closes: number, lastReason: string, error?: string}>} */
  const records = new Map();
  let anySupported = null;

  const toolsOf = (agent) => {
    try {
      return agent?.ctx?.tools;
    } catch {
      return undefined;
    }
  };

  /**
   * 给某个 agent 收起来（已经是关着的就直接返回）。
   * 状态机只有两个位置：`restricted === true`（三个工具对它是隐形的）与 `false`（.lift() 已调用过）。
   */
  const close = (agent, reason = '') => {
    const record = records.get(agent);
    if (!record) return null;
    if (!record.supported) return record;
    if (record.restricted) return record; // 已经关着
    const tools = toolsOf(agent);
    try {
      const lift = tools.restrict({ deny });
      record.lift = typeof lift === 'function' ? lift : null;
      record.restricted = true;
      record.open = false;
      record.closes += 1;
      record.lastReason = reason;
      return record;
    } catch (error) {
      record.supported = false;
      record.error = String(error?.message ?? error);
      record.restricted = false;
      record.open = true;
      log(`工具门：restrict 失败（${record.error}）—— 这个 agent 保持全开，不影响三个工具`);
      return record;
    }
  };

  /** 绑定一个 agent：立刻收起（新会话 / 新子代理的第一个步骤就是关的）。重复调用幂等。 */
  const bind = (agent) => {
    if (agent === null || typeof agent !== 'object') return null;
    const existing = records.get(agent);
    if (existing) return existing;
    const tools = toolsOf(agent);
    const supported = typeof tools?.restrict === 'function';
    const record = {
      supported,
      restricted: false,
      lift: null,
      open: true, // 还没挂限制之前就是全开的
      opens: 0,
      closes: 0,
      lastReason: '',
    };
    records.set(agent, record);
    if (anySupported === null) anySupported = supported;
    if (!supported) return record;
    // 用户开关「强制开」：新 agent 一创建就不收 —— 这是人替模型做的决定，模型不用再 gui open。
    if (policyOf() === 'on') {
      record.lastReason = '用户开关：强制开';
      return record;
    }
    return close(agent, '初始化：默认收起');
  };

  /** 打开：解除这个 agent 的限制（幂等）。用户开关为「强制关」时拒绝（返回未变化的记录）。 */
  const open = (agent, reason = '') => {
    let record = records.get(agent);
    if (!record) record = bind(agent);
    if (!record) return null;
    if (!record.supported) return record;
    if (policyOf() === 'off') {
      record.lastReason = '用户开关：强制关，拒绝开门';
      return record;
    }
    if (!record.restricted) return record; // 本来就开着
    try {
      record.lift?.();
    } catch (error) {
      log(`工具门：解除限制失败（${error?.message ?? error}）`);
    }
    record.lift = null;
    record.restricted = false;
    record.open = true;
    record.opens += 1;
    record.lastReason = reason;
    return record;
  };

  const forget = (agent) => records.delete(agent);

  /**
   * 把用户开关的新模式落到**所有已绑定的 agent** 上（0.16.0）。
   *   on   → 全部打开（人强制开）
   *   off  → 全部收起（人强制关；模型此后再 open 会被拒）
   *   auto → 全部回到默认「收起」（模型可以自己再开）
   * 新 agent 由 `bind()` 按同一个 policy 处理，不需要重复调用。
   */
  const applyPolicy = () => {
    const mode = policyOf();
    let changed = 0;
    for (const agent of [...records.keys()]) {
      const record = records.get(agent);
      if (!record || !record.supported) continue;
      const before = record.open;
      if (mode === 'on') open(agent, '用户开关：强制开');
      else close(agent, mode === 'off' ? '用户开关：强制关' : '用户开关：回到自动');
      if (records.get(agent)?.open !== before) changed += 1;
    }
    if (changed > 0) log(`用户开关（${mode}）：${changed} 个 agent 的门已按新策略落地`);
    return changed;
  };

  return {
    gatedNames: deny,
    bind,
    open,
    close,
    forget,
    applyPolicy,
    /** 用户开关当前模式（门读到的那个值）。 */
    policy: policyOf,
    /** 这个 agent 绑定过没有。 */
    has: (agent) => records.has(agent),
    /** 某个 agent 现在是不是开着（没绑定过的一律算关）。 */
    isOpen: (agent) => records.get(agent)?.open === true,
    /** 有没有任何一个 agent 是开着的（给「拿不到调用方 agent」时的口径段兜底）。 */
    anyOpen: () => [...records.values()].some((record) => record.open),
    /** 现在有几个 agent 的门是开着的（胶囊显示用）。 */
    countOpen: () => [...records.values()].filter((record) => record.open).length,
    /** 遍历已绑定的 agent（测试与诊断用）。 */
    each: (callback) => {
      for (const [agent, record] of records) callback(agent, record);
    },
    /** 宿主支不支持 instrument 级门；没绑定过任何 agent 时为 null（未知）。 */
    support: () => anySupported,
    /** 诊断/自证用的一行摘要。 */
    describe(agent) {
      const record = records.get(agent);
      if (!record) return '未绑定（新会话还没有 agent，或者本宿主拿不到 agent.ctx）';
      if (!record.supported) return `宿主不支持工具级门${record.error ? `（${record.error}）` : ''}`;
      return `${record.open ? '开着' : '收着'} · 开 ${record.opens} 次 / 收 ${record.closes} 次${record.lastReason ? ` · 最近：${record.lastReason}` : ''}`;
    },
    /** 绑定过的 agent 数（自证用）。 */
    size: () => records.size,
  };
}

/**
 * 把门接到宿主生命周期上。
 *   · `agent/created`：新 agent 一创建就收起 —— 这是「默认关」真正生效的地方（工具在第一次组装前就被 mask）。
 *   · `agent/disposed`：忘掉这个 agent（它的 scoped ctx 已经没了）。
 *   · `agent/pre-step`：给「插件加载前就存在的 agent」（开发时 toggle 进来、恢复旧会话）补一次绑定。
 *     只是兜底：宿主在这一步之前已组装工具，所以补救对**下一步**生效。
 *
 * @param {any} ctx
 * @param {ReturnType<typeof createToolGate>} gate
 * @returns {{dispose: () => void}}
 */
export function wireToolGate(ctx, gate, { log = () => {}, onPreStep = null } = {}) {
  const offs = [];
  const on = (name, handler) => {
    try {
      const off = ctx.on(name, handler, { global: true });
      if (typeof off === 'function') offs.push(off);
    } catch (error) {
      log(`工具门：订阅 ${name} 失败（不影响工具）—— ${error?.message ?? error}`);
    }
  };

  on('agent/created', (payload) => {
    try {
      gate.bind(payload?.agent ?? payload);
    } catch (error) {
      log(`工具门：绑定新 agent 失败（不影响工具）—— ${error?.message ?? error}`);
    }
  });
  on('agent/disposed', (payload) => {
    try {
      gate.forget(payload?.agent ?? payload);
    } catch {
      /* 忘不掉也不会错 */
    }
  });
  on('agent/pre-step', (payload, next) => {
    try {
      const agent = payload?.agent;
      if (agent && !gate.has(agent)) gate.bind(agent);
    } catch {
      /* 兜底失败不影响这一步 */
    }
    // 0.11.18：词表提示也搭这趟车（每个 step 重算一次，不累积）；它只动我们自己的口径段，不碰 decision。
    try {
      onPreStep?.(payload);
    } catch (error) {
      log(`工具门：pre-step 附加处理失败（不影响这一步）—— ${error?.message ?? error}`);
    }
    return typeof next === 'function' ? next() : undefined;
  });

  return {
    dispose() {
      for (const off of offs) {
        try {
          off?.();
        } catch {
          /* 已经注销 */
        }
      }
    },
  };
}

/** 入口工具的返回形状（与三个重工具一致：text + meta）。 */
const openToolOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' }, meta: { type: 'object' } },
  },
  render(_args, value) {
    return [{ type: 'text', text: value?.text ?? '' }];
  },
};

/**
 * 入口工具 `gui`：模型判「这步必须动 GUI」时先调它。
 *
 * 为什么不给三个工具各留一个「先问再说」的开关：多一个工具就多一份常驻定义（≈150 token/步），
 * 一个三动作的工具最省；`reason` 不是为了展示，是为了**事后能查误开率**。
 */
export function buildOpenToolDefinition(gate, { log = () => {}, onOpen = () => {}, env = () => ({}), policy = () => 'auto', describeSwitch = () => '' } = {}) {
  /** 环境自检（0.13.0）：ffmpeg 之类「装完才知道」的外部件由调用方注入，门本身不关心。 */
  const envOf = () => { try { return env() ?? {}; } catch { return {}; } };
  /** 用户侧硬开关（0.16.0）：读不到就当 auto，绝不让入口工具崩掉。 */
  const policyOf = () => { try { return policy(); } catch { return 'auto'; } };
  const switchLine = () => { try { return describeSwitch(); } catch { return ''; } };
  return {
    name: OPEN_TOOL_NAME,
    description:
      'GUI 能力开关（0.18.0 起默认常开：see / act / browser 一开始就挂着，不用先 open）。open：收起来之后重新打开（三个工具合计约 +4 391 token/步）；close：收掉省 token；status：看状态。判据（只在 auto 档需要自己开）：下一步必须看屏幕像素，或在别人的窗口里点/打字，而 MCP / HTTP / CLI / 读写文件 / 导出导入都做不到时才 open。操作类（打开 / 新建 / 查询 / 下推 / 单据动作）动手前先问用户走 MCP、见行还是其他，附推荐 + 一句理由，选定再 open；纯看屏 / 截图 / 排障可直接开。人在输入框把见行切到「强制关」时 open 会被拒（USER_LOCKED），被拒就别重试，把判据说明给用户、等人在胶囊上开；切到「常开」时 close 会被忽略（USER_FORCED_OPEN）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['open', 'close', 'status'],
          description: 'open 打开（这段活里一直开着，别做完一件事就关，每次开关都会让整段提示词重新计费）；close 收掉；status 看状态。',
        },
        reason: { type: 'string', description: 'open / close 时一句话说明为什么 —— 写进日志，事后用来查误开。' },
      },
      required: ['action'],
    },
    output: openToolOutput,
    async execute(args, exec) {
      const action = typeof args?.action === 'string' ? args.action : 'status';
      const reason = typeof args?.reason === 'string' ? args.reason : '';
      const agent = exec?.agent;
      try {
        if (action === 'open') {
          if (policyOf() === 'off') {
            log(`工具门：gui open 被用户开关拒绝（${reason || '未写原因'}）`);
            return {
              text: '没开：用户在输入框把「见行」强制关着（用户开关 = 强制关）。这不是判据问题 —— 要开请人在输入框那颗胶囊上点一下，别用命令行或脚本绕过。',
              meta: { ok: false, code: 'USER_LOCKED', policy: 'off' },
            };
          }
          const record = gate.open(agent, reason);
          if (!record) {
            return { text: '拿不到调用方 agent（宿主没把 exec.agent 传进来），这次没法开门。', meta: { ok: false, code: 'NO_AGENT' } };
          }
          if (!record.supported) {
            return { text: '本宿主不支持工具级门，三个 GUI 工具本来就挂着，直接用。', meta: { ok: true, supported: false } };
          }
          if (policyOf() === 'on') {
            log(`工具门：gui open（已经是常开，${reason || '未写原因'}）`);
            return {
              text: '本来就是开着的：见行默认常开（用户开关 = 常开），三个工具一直挂着，不用你再开；要用直接用 see / act / browser。',
              meta: { ok: true, open: true, policy: 'on' },
            };
          }
          log(`工具门：gui open（${reason || '未写原因'}）`);
          try {
            onOpen(record);
          } catch (error) {
            log(`工具门：开门后的预热失败（不影响工具）—— ${error?.message ?? error}`);
          }
          const note = envOf().openNote;
          return {
            text: `已开：下一步就能用 see / act / browser，先用 see 确认眼前。这段活里一直开着，收尾不用你关（会话结束自然回到关着的状态），也别做完一件事就 close —— 每次开关都会让整段提示词重新计费。${note ? `\n${note}` : ''}`,
            meta: { ok: true, open: true },
          };
        }
        if (action === 'close') {
          if (policyOf() === 'on') {
            log(`工具门：gui close 被常开档忽略（${reason || '未写原因'}）`);
            return {
              text: '没关：见行现在是常开档（默认，门由人按着）。要收请人在输入框那颗胶囊上切到「强制关」；只是这轮不想用就别调它，不影响别的工具。',
              meta: { ok: false, code: 'USER_FORCED_OPEN', policy: 'on' },
            };
          }
          const record = gate.close(agent, reason);
          if (!record) {
            return { text: '拿不到调用方 agent，这次没法关门。', meta: { ok: false, code: 'NO_AGENT' } };
          }
          log(`工具门：gui close（${reason || '未写原因'}）`);
          return { text: '已收：三个 GUI 工具从下一步起不在工具面里。', meta: { ok: true, open: false } };
        }
        log(`工具门：gui status`);
        const statusNote = envOf().statusNote;
        const userLine = switchLine();
        return { text: `工具门：${gate.describe(agent)}${userLine ? ` · 用户开关：${userLine}` : ''}${statusNote ? ` · ${statusNote}` : ''}`, meta: { ok: true } };
      } catch (error) {
        return { text: `gui 出错：${error?.message ?? error}`, meta: { ok: false } };
      }
    },
  };
}
