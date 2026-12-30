/**
 * 会话存储（0.22.0）：见行 UI 的聊天记录。
 *
 * 一节一文件：`<状态目录>\sessions\<会话id>.jsonl`，一行一条事件 —— 用记事本就能看，
 * 整个文件夹拷走就是一份完整历史。不引数据库：SEA 单文件分发里没有 npm 依赖的位置。
 *
 * 事件类型（type）：
 *   user        用户发的话            {type:'user', content, attachments?}（附件 0.51.0：`[{name,path,size,from?}]`）
 *   assistant   模型最终答复          {type:'assistant', content}
 *   summary     一轮收尾（0.97.0）    {type:'summary', ok, stopped, steps, toolCalls, elapsedMs, toolMs, modelMs, tools}
 *   tool_call   要调 see/act/browser  {type:'tool_call', name, args, summary}
 *   tool_result 工具回执              {type:'tool_result', name, ok, text}
 *   approval    审批层拦下一个写动作  {type:'approval', name, args, approval, text}（0.24.0 问人链路）
 *   approval_pending 挂起等确认       {type:'approval_pending', id, approval}
 *   approval_decision 人点了什么      {type:'approval_decision', id, decision, at}（谁批的 = 人；落盘可回看）
 *   stopped     这一轮被停了（0.50.2）{type:'stopped', by?}（不是跑完；0.81.2 起 by = 'user' 人按的 / 'client' 页面连接断了，老文件没有这个字段）
 *   error       报错                  {type:'error', message}
 *   usage       一次模型调用的用量     {type:'usage', turn:{input,output,cacheHit,cacheMiss,total}, cost, currency, provider, model, window}（0.64.0 费用）
 *   title       会话标题（取第一句）   {type:'title', title}
 *   archive     归档 / 取回（0.39.0）  {type:'archive', archived:true|false}
 *   model       这条会话固定哪套模型 {type:'model', profileId, kind, model, effort}
 *               （2.0.3，2026-11-27：全局换模型只改新会话的默认，**已经在跑的老会话按自己这一行**；
 *                会话里第一次跑 / 点胶囊换模型时写一行，后写的覆盖先写的）
 *   permission  这条会话的操作权限   {type:'permission', mode:'read'|'full'|'auto'}
 *               （2026-12-03：新会话首次发言钉当时的默认档；老会话没有这一行 = 完全权限）
 *               （老版本写过 `workdir` 行的那几条会话照样读得动：认不出的类型直接跳过，不炸）
 *
 * 归档是**一条事件**，不是搬家：文件不动、内容和导出照旧，只是列表默认不显示。
 * 这样「取回」不用记它原来在哪儿，也不会有两份历史。
 *
 * 没做成的事：不做分支、不做消息编辑（那是另一套账）；这里只保证「历史读得回来」。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';

import { stateDir } from '../license/license.mjs';
import { stopClause } from '../core/stop-reason.mjs';
import { effectFileFor } from '../agent/effect-ledger.mjs';
import { readResume, resumeFileOf } from './resume.mjs';

export function sessionsDir() {
  return join(stateDir(), 'sessions');
}

function fileOf(id) {
  return join(sessionsDir(), `${id}.jsonl`);
}

/**
 * 两道门的状态（2026-11-25）：`<会话>.gate.json` —— 没答完的问题、计划的版本、这一轮动手几次。
 * **必须和会话放一起**：审批 / 接手续跑会新起一个 runner，状态只在内存里等于每次挂起都清零。
 */
export function gateFileOf(id) {
  return join(sessionsDir(), `${id}.gate.json`);
}

/** 计划本体：`<会话>.plan.md`，人用记事本能打开、压缩后也还在。 */
export function planFileOf(id) {
  return join(sessionsDir(), `${id}.plan.md`);
}

/** 会话 id：`20261113-101530-a1b2` —— 按时间排得开，人肉也好认。 */
export function newSessionId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${randomBytes(2).toString('hex')}`;
}

/** 读一个会话：messages 给界面渲染，events 给调试/导出。文件不存在返回空会话。 */
export function loadSession(id) {
  const out = {
    id,
    title: '',
    messages: [],
    events: [],
    archived: false,
    // 2.0.3：这条会话固定用哪套模型（没有这一行 = 老会话 / 还没固定，服务端按当前默认算）。
    model: null,
    // 2026-12-03：这条会话的操作权限（没有 permission 行 = 老会话，按完全权限算）。
    permission: '',
    // 2026-12-14 断点（A2）：`<id>.resume.json` 里的机械事实 —— 界面据此画「上一轮停在…」，
    // 下一轮开跑时服务端据此给模型喂一段断点（人在别处 / 进程被杀之后也接得上）。
    resume: readResume(id),
    // 0.64.0 费用：把 jsonl 里每条 usage 累起来，重开会话时顶栏还能显示这次一共花了多少。
    usage: { input: 0, output: 0, cacheHit: 0, cacheMiss: 0, total: 0, calls: 0, cost: 0, unknownCosts: 0, currency: null },
  };
  const file = fileOf(id);
  if (!existsSync(file)) return out;
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  // 0.98.0：**执行过程也回放**。以前这里只把 user / assistant / 审批 / 接手 / 提示读成 messages，
  // 切到别的会话再切回来，「它做过哪几步、每步成没成」就全没了（客户 2026-11-23：
  // 「切换会话以后，当时会话执行的全过程就都不显示了，能加个按钮让它显示么」）。
  // 现在把 tool_call 与紧随的 tool_result 配成一条 `role:'tool'`，每轮收尾的 `summary` 配成
  // 一条 `role:'turn'` —— 界面能把跑动时那套「执行步骤」折叠块原样画回来。
  let pendingTool = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    out.events.push(row);
    // 用量（0.64.0）：一行一笔模型调用，重开会话时累成会话账本。
    if (row.type === 'usage' && row.turn) {
      const turn = row.turn;
      const usage = out.usage;
      usage.input += Number(turn.input) || 0;
      usage.output += Number(turn.output) || 0;
      usage.cacheHit += Number(turn.cacheHit) || 0;
      usage.cacheMiss += Number(turn.cacheMiss) || 0;
      usage.total += Number(turn.total) || (Number(turn.input) || 0) + (Number(turn.output) || 0);
      usage.calls += 1;
      if (Number.isFinite(Number(row.cost)) && row.cost !== null) usage.cost += Number(row.cost);
      else usage.unknownCosts += 1;
      if (typeof row.currency === 'string' && row.currency) usage.currency = row.currency;
    }
    if (row.type === 'title') out.title = String(row.title || '');
    if (row.type === 'user') {
      // 附件（0.51.0）：只认名字 / 路径 / 大小这几样，老会话没有这个字段就照旧只有 content。
      const files = Array.isArray(row.attachments)
        ? row.attachments
          .map((file) => ({
            name: String(file?.name ?? ''),
            path: String(file?.path ?? ''),
            size: Number(file?.size) || 0,
            ...(file?.from ? { from: String(file.from) } : {}),
          }))
          .filter((file) => file.path)
        : [];
      out.messages.push({ role: 'user', content: String(row.content ?? ''), ...(files.length ? { attachments: files } : {}) });
    }
    if (row.type === 'assistant') out.messages.push({ role: 'assistant', content: String(row.content ?? '') });
    // 工具调用（0.98.0）：先记下，等紧随的 tool_result 合成一条 `role:'tool'`。
    // 只有调用、没有回执（会话被截断 / 进程崩了）的那一步留着 `ok:null` —— 界面画「中断」，
    // 不冒充「成功」也不冒充「失败」。
    if (row.type === 'tool_call') {
      pendingTool = {
        role: 'tool',
        name: String(row.name ?? ''),
        args: row.args ?? {},
        summary: String(row.summary ?? ''),
        ok: null,
        text: '',
        ms: null,
      };
    }
    if (row.type === 'tool_result') {
      const tool = pendingTool ?? { role: 'tool', name: String(row.name ?? ''), args: {}, summary: '', ms: null };
      pendingTool = null;
      tool.ok = row.ok !== false;
      tool.text = String(row.text ?? '');
      tool.ms = Number.isFinite(Number(row.ms)) ? Number(row.ms) : null;
      // 门拦下 ≠ 做失败（2026-11-25）：回放时也照实画「已拦下」，别让历史里留一串红字。
      if (row.gate) tool.gate = String(row.gate);
      if (row.elevation?.target) {
        tool.elevation = {
          target: row.elevation.target,
        ...(row.elevation.source === 'launch'
          ? { source: 'launch' }
          : row.elevation.source === 'bind'
            ? { source: 'bind' }
            : row.elevation.source === 'blocked' ? { source: 'blocked' } : {}),
        };
      }
      out.messages.push(tool);
    }
    // 一轮收尾（0.98.0）：把「完成 · N 步 · M 次动作 · 用时 X」带回会话里 —— 与当时
    // #progressBar 上那一句同一份文案（流式时它只活在界面上，切会话就没了）。
    if (row.type === 'summary') {
      out.messages.push({
        role: 'turn',
        ok: row.ok === true,
        stopped: row.stopped === true,
        steps: Number(row.steps) || 0,
        toolCalls: Number(row.toolCalls) || 0,
        elapsedMs: Number(row.elapsedMs) || 0,
      });
    }
    // 审批卡也回放（`readonly:true`）：让人事后能看见「当时这一步是等过确认的」。
    // 不回放按钮 —— 旧卡片的 id 早就作废了，画成能点等于骗人。
    if (row.type === 'approval') {
      out.messages.push({
        role: 'approval',
        readonly: true,
        name: String(row.name ?? ''),
        args: row.args ?? {},
        approval: row.approval ?? {},
        content: String(row.text ?? ''),
      });
    }
    // 计划卡（2026-11-25）：回放时画成只读卡 —— 正文在事件里，人切回来还看得到当时那版。
    // 已确认 / 只是草稿都照当时的状态说，别把没点头的写成「已确认」。
    if (row.type === 'plan' && row.plan) {
      out.messages.push({
        role: 'plan',
        readonly: true,
        plan: row.plan,
        submitted: row.submitted === true,
        content: String(row.text ?? ''),
      });
    }
    // 接手卡同理（0.29.0 · D）：回看时能看到「这一步当时是交给人做的、做没做」。
    if (row.type === 'handover') {
      out.messages.push({
        role: 'handover',
        readonly: true,
        name: String(row.name ?? ''),
        handover: row.handover ?? {},
        content: String(row.text ?? ''),
      });
    }
    if (row.type === 'handover_decision') {
      out.messages.push({
        role: 'note',
        content: row.decision === 'done' ? '（人接手把这一步做完了）' : '（人放弃了这一步）',
      });
    }
    // 停止（0.50.2）：重开会话也看得见「这一轮是停的」，别让人以为它自己跑完了。
    // 0.81.2：按落盘时记的 `by` 说清是谁停的（人按的 / 页面连接断了）；老文件没有 by，沿用老那句。
    if (row.type === 'stopped') {
      out.messages.push({ role: 'note', content: `（${stopClause(row.by)}，这一轮停在这里；已经做过的操作没撤回）` });
    }
    // 普通提示条（0.38.0）：如「已存成场景技能 …」。界面按 note 渲染，重开会话也看得见。
    if (row.type === 'note' && row.content) {
      out.messages.push({ role: 'note', content: String(row.content) });
    }
    // 后写的覆盖先写的：归档、取回、再归档都以最后一条为准（同一份 jsonl 里可能有多次来回）。
    if (row.type === 'archive') out.archived = row.archived !== false;
    // 会话固定的模型（2.0.3）：同样后写的覆盖先写的 —— 人在这条会话里换过几次，最后那次算数。
    if (row.type === 'model') {
      out.model = {
        profileId: String(row.profileId ?? ''),
        kind: row.kind === 'free' ? 'free' : 'api',
        model: String(row.model ?? ''),
        effort: String(row.effort ?? ''),
      };
    }
    // 会话权限（2026-12-03）：后写的覆盖先写的；权限值这里不做归一（认不出的当没设）。
    if (row.type === 'permission' && row.mode) out.permission = String(row.mode);
  }
  // 最后一步只有调用、没有回执（会话截断）：也带回去，界面画「中断」。
  if (pendingTool) out.messages.push(pendingTool);
  if (!out.title) {
    const first = out.messages.find((m) => m.role === 'user');
    // 只发了文件、没打字的那种消息（0.51.0）：标题用第一个附件的名字，别空着。
    if (first) out.title = (first.content || first.attachments?.[0]?.name || '').replace(/\s+/g, ' ').slice(0, 40);
  }
  return out;
}

/**
 * 从一条 tool_call 里认出「这次动的是哪个目录」（2.8.0，给「代码版本」用）。
 *
 * 为什么从历史里认、而不是让用户先选一个工作目录：见行的用户是操作金蝶与办公软件的人，
 * 「工作区」是 DSH 的概念（用户 2026-12-03 明确否掉过）。这里只认**绝对路径**：
 * 相对路径（比如默认落到「文档\见行导出」）不往仓库上猜，猜错了会让界面显示别人的仓库。
 */
function touchedDirOf(row) {
  const name = String(row.name || '');
  const args = row.args && typeof row.args === 'object' ? row.args : {};
  if (name === 'file') {
    const action = String(args.action || '').toLowerCase();
    const raw = String(args.dir || args.path || '').trim();
    if (!raw || !isAbsolute(raw)) return '';
    // 看目录的那几个动作，path 本身就是目录；读写文件的取它所在的目录。
    if (['list', 'glob', 'grep', 'open'].includes(action)) return raw;
    return dirname(raw);
  }
  if (name === 'shell' || name === 'run_python') {
    const raw = String(args.cwd || '').trim();
    return isAbsolute(raw) ? raw : '';
  }
  return '';
}

/**
 * 只取这条会话的「操作权限」与「最近碰过的目录」（2026-12-03 / 2.8.0）。
 *
 * 为什么单独一个读法：`loadSession` 会把整份历史拆成消息（切会话 / 回放用），
 * 但 runner 建起来、切一档、判一步都只要这一个字段 —— 每次都全量拆一遍太重。
 * 仍然是**现读文件**（不缓存）：界面上切一档，下一步就能生效；文件没了就回空。
 */
export function readSessionSettings(id) {
  const out = { permission: '', lastPath: '' };
  let text = '';
  try {
    text = readFileSync(fileOf(id), 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.type === 'permission' && row.mode) out.permission = String(row.mode);
    // 代码版本（2.8.0）：最近一次真动过的目录，后写的覆盖先写的。
    if (row.type === 'tool_call') {
      const dir = touchedDirOf(row);
      if (dir) out.lastPath = dir;
    }
  }
  return out;
}

/** 会话列表：新的在前；空会话不列。 */
export function listSessions() {
  const dir = sessionsDir();
  if (!existsSync(dir)) return [];
  const rows = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const id = name.slice(0, -'.jsonl'.length);
    const session = loadSession(id);
    if (!session.events.length) continue;
    // 排序用「最后一条**对话/动作**事件」的时间：归档事件也会进 jsonl，不能把老会话顶回第一位。
    const lastTalk = [...session.events].reverse().find((row) => row.type !== 'archive') ?? {};
    rows.push({
      id,
      title: session.title || '（未命名）',
      messages: session.messages.length,
      updatedAt: String(lastTalk.at || ''),
      archived: session.archived === true,
    });
  }
  return rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/** 追加一条事件并落盘（失败不抛 —— 界面不能因为存不了盘就崩）。 */
export function appendEvent(id, event) {
  const dir = sessionsDir();
  try {
    mkdirSync(dir, { recursive: true });
    const row = { at: new Date().toISOString(), ...event };
    appendFileSync(fileOf(id), `${JSON.stringify(row)}\n`, 'utf8');
    return row;
  } catch {
    return null;
  }
}

/**
 * 归档 / 取回（0.39.0）：只追加一条事件，不搬文件、不动内容。
 * 会话不存在（文件不在）回 `null` —— 调用方据此回 404，不偷偷替人建一个空会话。
 */
export function setArchived(id, archived) {
  if (!existsSync(fileOf(id))) return null;
  const row = appendEvent(id, { type: 'archive', archived: Boolean(archived) });
  if (!row) return null;
  return row.archived === true;
}

export function deleteSession(id) {
  const file = fileOf(id);
  try {
    if (existsSync(file)) unlinkSync(file);
    // 门状态、效果台账、计划、断点跟着会话一起删：留着它们，下一个会话万一撞了同一个 id 会带着别人的问题/效果/计划/断点开局。
    const gateFile = gateFileOf(id);
    for (const side of [gateFile, effectFileFor(gateFile), planFileOf(id), resumeFileOf(id)]) {
      try {
        if (existsSync(side)) unlinkSync(side);
      } catch {
        /* 删不掉就算了，别让「删会话」因为一个边车文件失败 */
      }
    }
    return true;
  } catch {
    return false;
  }
}
