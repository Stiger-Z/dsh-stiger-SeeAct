/**
 * keyword-hint.mjs — 「词表只 inject 一句提示」的可选分支（0.11.18 加，**默认关**）
 *
 * 定位（2026-11-11 第四轮决定 Q3 的后半句）：判定者仍然是**模型**，词表不做开关、不注册工具、不调 `gui open`。
 * 它只做一件很小的事：这一步的用户输入里出现了「要看屏幕 / 点别人的窗口」这类能力词时，在**这一步**的口径段尾巴
 * 追加一句约 15 token 的提示，让模型别忘了有这道门；下一步重新判，不累积。
 *
 * 为什么默认关（同一轮实测结论，见 00、DSH助手\reports\正向设计复审-2026-12-26\卷宗\SeeAct自动触发-设计.md §2）：
 *   扫 530 会话 / 13 361 条 user/message，能力词命中 119 条 = 1.3%，抽 10 条看还多半是「委派提示 / 提了一句浏览器」，
 *   不是「这步必须动 GUI」。所以它换来的是**每命中一次多付约 15 token** —— 便宜，但也没便宜到值得默认开；
 *   先跑两周 `gui status` 的开门日志，确实出现「该开没开」再在插件页把它打开（配置项 `keywordHint`）。
 *
 * 误报成本为什么可以被接受：不命中判据时模型照旧不开门；写词表的钱只有那句提示本身，**不动工具面**，
 * 因此不会触发「工具列表变化 → 提示词前缀失效」（那一次 ≈¥0.13）。
 *
 * 接缝（宿主 `app.asar` 插件开发文档原文）：`agent/pre-step` 是 waterfall，payload 形如
 *   `{ agent, messages, step, signal, modelSelection }`，监听器 `async (payload, next) => { const decision = await next(); … }`
 *   可以在返回前改写 `decision.messages`。本模块**不改 decision**，只给「自己的提示段」留一个 per-agent 的一次性标记 ——
 *   段的正文本来就是函数（每轮现算），比改消息稳。
 */

/** 关态提示后面追加的那一句（只在命中且关着时出现）。 */
export const HINT_PREFIX = '提示：这步可能要看屏幕/点窗口';

/** 能力词表：判据是能力，不是产品名。中英混排，大小写不敏感。 */
export const HINT_WORDS = Object.freeze([
  // 看
  '截屏', '截图', '截个屏', '截一下', '发张图', '屏幕', '画面', '长啥样', '长什么样', '看一下界面', '界面上的',
  // 别人的窗口里点 / 打字
  '窗口', '弹窗', '对话框', '安装向导', '系统模态', '鼠标', '点击', '点一下', '点开', '按钮', '右键',
  // 自绘界面 / 网页 / OCR
  '坐标', 'OCR', '识别文字', '浏览器', '网页', '登录页',
  // 英文（用户或工具描述里常见）
  'screenshot', 'screen', 'click', 'browser', 'dialog', 'window',
]);

const PATTERN = new RegExp(HINT_WORDS.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i');

/** 在文本里找第一个能力词；没有就返回 null。 */
export function matchCapability(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const hit = text.match(PATTERN);
  return hit ? hit[0] : null;
}

/** 命中的提示句（按命中词现拼，方便事后从日志里查是哪句把提示勾出来的）。 */
export function hintLine(word) {
  return `${HINT_PREFIX}（命中「${word}」）。判据命中就先 gui({action:"open"})；不命中就当没看见，别为这句话开门。`;
}

const TEXT_KEYS = new Set(['text', 'content', 'parts', 'value', 'message']);

/** 从 payload.messages 里把可见文本捞出来（结构可能变，所以递归 + 只走已知的文本键）。 */
export function stepText(payload) {
  const out = [];
  const walk = (value, depth) => {
    if (value === null || value === undefined || depth > 6) return;
    if (typeof value === 'string') {
      out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (TEXT_KEYS.has(key)) walk(child, depth + 1);
      }
    }
  };
  walk(payload?.messages, 0);
  const joined = out.join('\n');
  return joined.length > 20000 ? joined.slice(0, 20000) : joined;
}

/**
 * 一次性提示的账本：**每个 agent 一份、每个 step 重算**。
 * `observe()` 在 `agent/pre-step` 里跑（先清掉这一步的旧标记，再按这一步的输入决定要不要挂提示）；
 * 提示段的正文函数再通过 `lineFor(agent)` 取。这样一来：
 *   · 同一句话不会被反复计费（第二步没命中就自动消失，不累积）；
 *   · 不需要改 `decision.messages`，也就不存在「改坏宿主 waterfall」的风险；
 *   · `enabled()` 每步现读配置，插件页开关即时生效，不用重挂。
 *
 * @param {{enabled?: () => boolean, log?: (text: string) => void}} [options]
 */
export function createKeywordHint({ enabled = () => false, log = () => {} } = {}) {
  /** @type {Map<any, string>} agent → 这一步命中的词 */
  const pending = new Map();

  const observe = (payload) => {
    try {
      const agent = payload?.agent;
      if (agent === null || typeof agent !== 'object') return null;
      pending.delete(agent); // 上一步的提示到此为止
      if (!enabled()) return null;
      const text = stepText(payload);
      if (!text) return null;
      const word = matchCapability(text);
      if (!word) return null;
      pending.set(agent, word);
      log(`词表提示：命中「${word}」（仅提示，不自动开门）`);
      return word;
    } catch (error) {
      log(`词表提示：这一步判断失败（不影响工具）—— ${error?.message ?? error}`);
      return null;
    }
  };

  return {
    observe,
    /** 这个 agent 这一步要不要带提示句（不命中返回空串）。 */
    lineFor(agent) {
      const word = pending.get(agent);
      return word ? hintLine(word) : '';
    },
    /** 命中的词；null = 这一步没有提示（自证/自检用）。 */
    wordFor: (agent) => pending.get(agent) ?? null,
    forget(agent) {
      pending.delete(agent);
    },
    /** 当前挂着提示的 agent 数（自证用）。 */
    size: () => pending.size,
  };
}
