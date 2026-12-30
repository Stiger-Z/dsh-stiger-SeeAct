/**
 * dsh-effect-hooks.mjs —— DSH 插件直派时的写后对账 A/C/B。
 *
 * 为什么要有这一层：DSH 里工具是宿主直接派发的，不经过 SeeAct 自己的
 * `tools.mjs`；只把台账接在本地 agent runner 上，会漏掉「插件直派」这条
 * 最常用的路径。这里只订阅宿主已有事件，不新增事件类型：
 *
 *   · tools/pre-execute  —— C：写之前先看上一个写有没有读回；读与 file 写放行。
 *   · tools/result       —— A：把调用与回执记进 per-agent 台账；写后注入摘要。
 *   · agent/turn-stopping —— B：答复收尾时检查效果断言，用 steer 推回，最多两次。
 *
 * 三条边界（别改坏）：
 *   ① 门拦下的调用没有执行，不进台账（否则一次拦截会被记成写失败，触发 C 的待查）。
 *   ② 台账按 agent.id 隔离；agent 销毁就忘掉，不串会话。
 *   ③ 任何回调失败都只记日志，不能让宿主的事件链断掉（pre-execute 失败时放行）。
 */

import { randomUUID } from 'node:crypto';

import { decideGate } from './gate.mjs';
import {
  answerCorrection,
  answerNudge,
  checkEffectClaims,
  effectGateState,
  emptyLedger,
  ledgerBrief,
  recordToolResult,
} from './effect-ledger.mjs';

/** 单次回执最多记这些字符；台账只需要判读关键行，不需整段输出。 */
const RESULT_TEXT_LIMIT = 32_000;
/** 最多把多少条台账摘要塞进模型上下文，防止长会话越滚越大。 */
const BRIEF_LIMIT = 8;
/** 同一轮最多推回两次（第一次查证，第二次自检并要求停手）。 */
const MAX_STEER_PER_TURN = 2;

/**
 * @param {object} ctx 宿主插件上下文
 * @param {{log?: Function, now?: Function}} [options]
 * @returns {{dispose: Function, ledgerOf?: Function}}
 */
export function wireDshEffectHooks(ctx, { log = () => {}, now = () => Date.now() } = {}) {
  const offs = [];
  /** @type {Map<string, object>} agent.id -> effect ledger */
  const ledgers = new Map();
  /** 被本层 C 门拦下的 callId；它们的 tools/result 不入账。 */
  const denied = new Map();
  /** agent.id -> 上一次注入的摘要文本（去重）。 */
  const lastBrief = new Map();
  /** `${agent.id}:${turn}` -> 已 steer 次数。 */
  const steered = new Map();

  const on = (name, handler) => {
    try {
      const off = ctx.on(name, handler, { global: true });
      if (typeof off === 'function') offs.push(off);
    } catch (error) {
      log(`效果台账：订阅 ${name} 失败（不影响工具）—— ${error?.message ?? error}`);
    }
  };

  const ledgerFor = (agent) => {
    const id = String(agent?.id ?? '');
    if (!id) return null;
    let ledger = ledgers.get(id);
    if (!ledger) {
      ledger = emptyLedger();
      ledgers.set(id, ledger);
    }
    return ledger;
  };

  const pruneDenied = () => {
    if (denied.size < 256) return;
    const cutoff = now() - 600_000;
    for (const [key, at] of denied) if (at < cutoff) denied.delete(key);
  };

  on('agent/disposed', (payload) => {
    const id = String((payload?.agent ?? payload)?.id ?? '');
    if (!id) return;
    ledgers.delete(id);
    lastBrief.delete(id);
    for (const key of [...steered.keys()]) if (key.startsWith(`${id}:`)) steered.delete(key);
  });

  on('tools/pre-execute', async (exec, next) => {
    try {
      const agent = exec?.agent;
      const ledger = ledgerFor(agent);
      if (!ledger || exec?.signal?.aborted) return typeof next === 'function' ? next() : { kind: 'allow' };

      pruneDenied();
      const args = parseArgs(exec?.arguments);
      const turn = currentTurnOf(agent);
      const state = { effects: effectGateState(ledger, { turn }) };
      const blocked = decideGate(
        state,
        { tool: exec?.name, action: typeof args.action === 'string' ? args.action : '', args },
        { askGate: false, planGate: false },
      );
      if (!blocked) return typeof next === 'function' ? next() : { kind: 'allow' };

      const callId = String(exec?.callId ?? '');
      if (callId) denied.set(callId, now());
      return {
        kind: 'deny',
        reason: blocked.text,
        info: { name: 'SeeActEffectGate', code: blocked.code },
      };
    } catch (error) {
      log(`效果台账：写前门失败（这一步放行）—— ${error?.message ?? error}`);
      return typeof next === 'function' ? next() : { kind: 'allow' };
    }
  });

  on('tools/result', (exec, result) => {
    try {
      const agent = exec?.agent;
      const ledger = ledgerFor(agent);
      if (!ledger) return;
      const callId = String(exec?.callId ?? '');
      if (callId && denied.has(callId)) {
        denied.delete(callId);
        return;
      }

      const name = String(exec?.name ?? '');
      const args = parseArgs(exec?.arguments);
      const text = resultText(result);
      const turn = currentTurnOf(agent);
      const recorded = recordToolResult(ledger, {
        name,
        args,
        result: {
          ok: result?.isError !== true &&
            // 宿主偶尔会把失败写成布尔标记；只认明确的 false/未给。
            (result?.ok !== false),
          text,
        },
        at: now(),
        turn,
      });

      const entry = recorded?.entry;
      if (!entry || entry.target?.kind === 'file' || name === 'file') return;
      const brief = ledgerBrief(ledger, { limit: BRIEF_LIMIT });
      if (!brief) return;
      const id = String(agent?.id ?? '');
      if (lastBrief.get(id) === brief) return;
      lastBrief.set(id, brief);
      const message = userMessage(brief);
      // Agent 的 inject / steer 是原型方法（内部读 this），必须按方法调用。
      if (typeof agent?.inject === 'function') agent.inject(message);
    } catch (error) {
      log(`效果台账：写后记账失败（不影响工具）—— ${error?.message ?? error}`);
    }
  });

  on('agent/turn-stopping', (payload) => {
    try {
      const agent = payload?.agent;
      const ledger = ledgerFor(agent);
      if (!ledger || payload?.signal?.aborted) return;
      const turn = Number(payload?.turn);
      if (!Number.isFinite(turn)) return;

      const text = lastAssistantText(agent, turn);
      if (!text.trim()) return;
      const checked = checkEffectClaims(text, ledger, { turn });
      const findings = Array.isArray(checked?.findings) ? checked.findings : [];
      if (!findings.length) return;

      const key = `${String(agent?.id ?? '')}:${turn}`;
      const count = steered.get(key) ?? 0;
      if (count >= MAX_STEER_PER_TURN) return;
      steered.set(key, count + 1);

      const nudge = count === 0
        ? answerNudge(findings)
        : `${answerCorrection(findings)} 本轮已第二次提醒：请停止再重复未证实的断言；除非马上只读查证，否则如实写明“未确认”，然后结束本轮。`;
      if (typeof agent?.steer === 'function') agent.steer(userMessage(nudge));
    } catch (error) {
      log(`效果台账：答复检查失败（不影响收尾）—— ${error?.message ?? error}`);
    }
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
      ledgers.clear();
      denied.clear();
      lastBrief.clear();
      steered.clear();
    },
    /** 只读快照，主要给离线测试看台账有没有记对；宿主不依赖它。 */
    ledgerOf(agent) {
      return ledgerFor(agent);
    },
  };
}

function parseArgs(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function blockText(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  if (value.type === 'text' && typeof value.text === 'string') return value.text;
  if (typeof value.text === 'string') return value.text;
  return '';
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(blockText).filter(Boolean).join('\n');
}

/**
 * 只取用户可见的答复文本。
 * assistant/message 的 content 还有 reasoning / tool-call 块（2026-12-26 真机实测），
 * 它们不是「答复」：把思考里的引用或假设当断言会误推回，同一条还会被列成多条 finding。
 */
function answerText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (!block || typeof block !== 'object') return '';
      if (block.type !== undefined && block.type !== 'text') return '';
      return blockText(block);
    })
    .filter(Boolean)
    .join('\n');
}

function resultText(result) {
  let text = contentText(result?.content);
  if (!text && result?.value !== undefined) {
    try {
      text = JSON.stringify(result.value);
    } catch {
      text = '';
    }
  }
  if (result?.isError && result?.error) {
    let reason = '';
    if (typeof result.error === 'string') reason = result.error;
    else if (typeof result.error?.message === 'string') reason = result.error.message;
    else if (typeof result.error?.reason === 'string') reason = result.error.reason;
    if (reason) text = `${text}\n${reason}`;
  }
  return text.slice(0, RESULT_TEXT_LIMIT);
}

function sessionEvents(agent) {
  try {
    const session = agent?.session;
    if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents() ?? [];
    if (Array.isArray(session?.events)) return session.events;
  } catch {
    /* 读不到就当作没有 */
  }
  return [];
}

/** 最近一次 turn/start 的号；读不到返回 null（调用方按未知轮处理）。 */
export function currentTurnOf(agent) {
  const events = sessionEvents(agent);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type !== 'turn/start') continue;
    const turn = Number(event?.data?.turn);
    return Number.isFinite(turn) ? turn : null;
  }
  return null;
}

function lastAssistantText(agent, turn) {
  const events = sessionEvents(agent);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type !== 'assistant/message') continue;
    if (Number(event?.data?.turn) !== turn) continue;
    const text = answerText(event?.data?.message?.content);
    if (text.trim()) return text;
  }
  return '';
}

function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text ?? '') }],
    source: { kind: 'seeact-effect' },
  };
}
