/**
 * 同会话 warm 缓存（2026-12-28 从 `src\server\ui-server.mjs` 闭包拆出，行为逐字不变）。
 *
 * 0.96.0 缓存复用：同一会话上一轮的 live messages 只放内存、按会话建一份（每个 createUiServer 实例各一份，
 * 与拆分前闭包里的 Map 同生命周期）；上限 8 条会话。判定在 `agent\warm.mjs`（canWarm / seedFromWarm）。
 */
import { seedFromWarm } from '../../agent/warm.mjs';

export function createWarmCache() {
  /**
   * 0.96.0 缓存复用：同一会话的上一轮 live messages。
   *
   * 为什么只放内存、不落盘：这些消息里有 tool_calls / tool 回执 / 图片内容块，
   * 落盘再读回来既大又容易和端点校验打架；丢了的代价只是回到旧的 `buildChatHistory` 回放，
   * 不会改变语义。重启进程 = 缓存清零，下一轮自动回退。
   *
   * 上限 8 条会话：每条的 messages 里可能有几十张图（20 MB 图预算），不设上限会把内存吃光。
   */
  const warmRuns = new Map();
  const WARM_SESSIONS_MAX = 8;
  /** live 上下文纯文字超过这个数就回退（约 45k token）；图片另有 20 MB 预算，不在这里重复算。 */
  const WARM_TEXT_MAX = 180_000;
  /**
   * 多长的话还算「同一件事的纠正」，可以直接接 live 上下文。
   * 更长的多半是新任务 / 新场景：系统提示里的技能排序和「当前命中场景」会变，
   * 沿用上一轮那份会把模型往旧场景带，宁可回退重拼。
   */
  const WARM_TASK_MAX = 600;

  function forgetWarm(id) {
    warmRuns.delete(id);
  }

  /**
   * 一轮干净收尾后才记：ok、没停、没挂起。挂起/停止/出错的 messages 末尾可能是
   * `tool_calls` 没有回执，直接接下一句会被端点拒；这类一律不记，下一轮回退历史回放。
   *
   * 计划收住（`waiting:'plan'`）是**例外**：它是主动停，loop 已经把 plan 的 tool 回执推进了
   * messages，所以也能接 —— 判定收在 `agent\warm.mjs` 的 `canWarm` 里（2026-11-26）。
   */
  function rememberWarm(id, messages, teach) {
    if (!Array.isArray(messages) || messages.length < 2) return;
    const system = messages[0]?.role === 'system' ? String(messages[0].content ?? '') : '';
    if (!system) return;
    warmRuns.delete(id);
    warmRuns.set(id, { messages, teach: teach === true, system, at: Date.now() });
    while (warmRuns.size > WARM_SESSIONS_MAX) {
      const oldest = warmRuns.keys().next().value;
      warmRuns.delete(oldest);
    }
  }

  /**
   * 看图关掉后，warm 里不能再带着上一轮的图片块：`visionOn=false` 时 `runAgent` 不会新发图，
   * 但 seed 里已有的图片仍会原样进请求体（文本模型会 400、多模态端点也会白算 token）。
   * 只把图片块换成一个文字占位，其余内容一字不动 —— 缓存前缀本来就要变，语义不丢。
   */
  function stripImagesForWarm(messages) {
    let touched = false;
    const out = messages.map((message) => {
      if (!Array.isArray(message?.content)) return message;
      const parts = message.content;
      if (!parts.some((part) => part?.type === 'image_url')) return message;
      touched = true;
      const text = parts
        .filter((part) => part?.type === 'text')
        .map((part) => String(part.text ?? ''))
        .join('\n');
      return {
        ...message,
        content: `${text}${text ? '\n' : ''}（上一轮的图片已省略：看图已关）`,
      };
    });
    return touched ? out : messages;
  }

  /**
   * 给新用户轮次生成 warm seed；返回 null = 不满足条件，走原来的 history 回放。
   *
   * 为什么**沿用**上一轮的系统提示，而不是按新任务重算：系统提示里带任务相关的技能排序和
   * 「当前命中场景」。人插一句纠正时，重算会把整段系统提示换掉，前缀缓存全断 —— 正是这次
   * 22.8% 花费的来源。同一会话的短纠正沿用原提示，语义上更对：原任务和原场景没变。
   * 新任务（长句 / 换场景）仍然回退重算，别为了缓存把模型带到旧场景里。
   */
  function warmSeedFor(id, { teach, config, task, visionOn }) {
    const last = warmRuns.get(id);
    if (!last) return null;
    // 判定收在 agent\warm.mjs（纯函数、能单测）。这里只负责把「看图关掉时剥图片」这一层接上。
    return seedFromWarm(last, {
      teach,
      task,
      historyOff: config.history === false,
      textMax: WARM_TEXT_MAX,
      taskMax: WARM_TASK_MAX,
      prepare: (messages) => (visionOn ? messages : stripImagesForWarm(messages)),
    });
  }

  return { forgetWarm, rememberWarm, warmSeedFor };
}
