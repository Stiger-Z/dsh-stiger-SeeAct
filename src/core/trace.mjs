/**
 * trace.mjs —— 审计 trace（0.23.0 · C）：从「经验计数」升级到**动作级证据链**。
 *
 * 为什么要有它：`experience.jsonl` 只记「工具/动作/成败/码/耗时」，回答不了三个真正要命的问题：
 *   ① 第几步点了保存？② 当时的单据编号/窗口是什么？③ 证据是什么（值读回、变化区、谁批的）？
 * 客户问「它到底动了我哪张单」时，没有这份东西就只能靠猜。
 *
 * 口径（照 Grok Bot 的 Action Recording 抄作业，**隐私优先**）：
 *   · **不录屏幕文字、不录键击明文**：只记目标标签（控件名/OCR 命中的那行 ≤80 字）、`secret:name` 形式；
 *     `type` 的正文一个字都不进 trace（那是业务数据，可能含密码）。
 *   · 一行一事件，JSONL，落在 `<状态目录>\traces\<会话>.jsonl`；**永不抛异常**（trace 坏了不能影响干活）。
 *   · 单文件到 20 MB 自动转 `.1`（只留一份旧的），防止跑定时任务把盘写满。
 *   · `SEEACT_NO_TRACE=1` 可整体关掉（客户嫌多、或想省 IO）。
 *
 * 谁写：`src\agent\tools.mjs` 每次工具调用结束后写一条（见 `traceToolCall()`）；core 不自己写，
 * 免得 CLI / MCP / 插件 / 自带 agent 各写一份不同结构。
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { stateDir } from '../license/license.mjs';

const MAX_BYTES = 20 * 1024 * 1024;
const LABEL_MAX = 80;

/** trace 目录：`<状态目录>\traces\`。 */
export function traceDir() {
  return join(stateDir(), 'traces');
}

/** 本进程的会话名：环境变量优先（宿主/界面注入），否则用 pid（至少能对上进程）。 */
export function traceSession() {
  const fromEnv = String(process.env.SEEACT_SESSION ?? '').trim();
  if (fromEnv) return fromEnv.replace(/[^\w.-]+/g, '_').slice(0, 60);
  return `pid-${process.pid}`;
}

/** 只留能帮人认出来的目标标签；长文本截断，绝不把整段屏幕内容写进去。 */
function cleanLabel(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > LABEL_MAX ? `${text.slice(0, LABEL_MAX)}…` : text;
}

function rotateIfNeeded(file) {
  try {
    if (existsSync(file) && statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`);
  } catch {
    /* 转不动就算了，别影响 trace 本身 */
  }
}

/**
 * 写一条 trace。永不抛。
 *
 * @param {object} event 见 `traceToolCall()` 的组装（字段：tool/action/ok/error/target/risk/approval/evidence/durationMs/step）
 * @param {{session?: string, dir?: string}} [options] 台架可传临时目录
 * @returns {{written: boolean, file?: string, error?: string}}
 */
export function recordTrace(event, { session, dir } = {}) {
  if (String(process.env.SEEACT_NO_TRACE ?? '') === '1') return { written: false, error: 'disabled' };
  try {
    const target = dir ?? traceDir();
    mkdirSync(target, { recursive: true });
    const file = join(target, `${session ?? traceSession()}.jsonl`);
    rotateIfNeeded(file);
    const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
    appendFileSync(file, `${line}\n`, 'utf8');
    return { written: true, file };
  } catch (error) {
    return { written: false, error: String(error?.message ?? error) };
  }
}

/**
 * 把一次工具调用的结果折成 trace 行（字段固定、隐私过滤在这里做，调用方别自己拼）。
 *
 * @param {object} input
 * @param {string} input.tool  see / act / browser / file
 * @param {string} input.action
 * @param {object} input.args  模型给的参数（**只取目标标签**，不取 text/value；file 取 path = 文件名，便于查「它往哪写了东西」）
 * @param {object} input.result  core 的 `{text, meta}`
 * @param {number} [input.durationMs]
 * @param {number} [input.step]  第几步（agent 循环里传）
 */
export function traceToolCall({ tool, action, args = {}, result = {}, durationMs, step, risk, mcp, approvedBy }) {
  const meta = result?.meta ?? {};
  const target = {
    id: cleanLabel(args.id),
    window: cleanLabel(meta.window?.name ?? args.windowTitle),
    label: cleanLabel(args.name ?? args.ocr ?? args.query ?? args.label ?? args.path),
    // 0.29.0 · D：凭据打字只记**名字**（`secret:erp.password`），值永远不进 trace。
    secret: cleanLabel(args.secret),
  };
  for (const key of Object.keys(target)) if (target[key] === undefined) delete target[key];

  const verification = meta.verification ?? null;
  const evidence = {};
  if (verification) {
    if (verification.changed !== undefined) evidence.changed = verification.changed;
    if (verification.bbox) evidence.changeBox = verification.bbox;
    if (verification.expect) {
      evidence.expect = {
        text: cleanLabel(verification.expect.text),
        found: verification.expect.found ?? null,
        box: verification.expect.box ?? null,
      };
    }
  }
  if (meta.approval || approvedBy) {
    evidence.approval = {
      kind: meta.approval?.kind,
      approved: meta.approval?.approved === true || approvedBy === 'user' ? true : false,
      label: meta.approval?.label,
      // 0.24.0 问人链路：谁放行的。目前只有 `user`（人在界面/对话里点过确认），
      // 以后要加「自动策略放行」时在这里写第二个值，别改字段名（台账/审计按它筛）。
      by: approvedBy ?? undefined,
    };
  }

  return {
    step: Number.isFinite(step) ? step : undefined,
    tool,
    action,
    ok: meta.ok !== false,
    error: meta.error ?? undefined,
    code: meta.code ?? undefined,
    risk: risk ?? meta.risk ?? undefined,
    mcp: mcp && typeof mcp === 'object' ? { server: mcp.server, tool: mcp.tool, mode: mcp.mode } : undefined,
    target: Object.keys(target).length ? target : undefined,
    evidence: Object.keys(evidence).length ? evidence : undefined,
    durationMs: Number.isFinite(durationMs) ? durationMs : undefined,
  };
}
