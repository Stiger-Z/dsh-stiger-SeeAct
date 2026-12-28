/**
 * effect-ledger.mjs —— A（效果台账）+ B（无证据断言守卫）第一刀（2026-12-26）。
 *
 * 解决的是 P1 受控对照（会话 `20261226-171615-1b98`）暴露的一类缺陷：
 * 模型对「世界现在是什么样」的信念没有可对账的东西；写成功回执被当成生效证明；
 * 否定断言（没有生成 / 不存在 / 全程只读）可以不带只读查证就出口。
 *
 * 两份口径（改之前先读）：
 *   ① **写回执 ≠ 生效**。UI 保存点击 / MCP 写工具成功，只让台账记 `uncertain`（待读回）；
 *      只有之后**另一个**只读调用的回执读到同一个对象（单号 / 表单+字段）才升 `confirmed`。
 *      失败的写记 `rejected`，**不推翻**之前已经确认过的写。
 *   ② **只读证据有硬门槛**：ok=true、确实只读、不是无权限/屏外/空结果、对象对得上。
 *      `query_metadata` 必须 `Entrys` 非空；`Entrys:[]`、红条提示、界面成功字样都不算证据。
 *
 * 另外，`run_python` / `shell` 这类脚本写不猜：脚本显式打印
 *   SEEACT-EFFECT: {"op":"save","target":{"kind":"bill","id":"CGSQ000049"}}
 *   SEEACT-EVIDENCE: {"target":{"kind":"bill","id":"CGSQ000049"},"status":"present"}
 * 才记账；同一次调用里同时声明写和证据的，证据被忽略（读回必须是单独的调用）。
 *
 * 文件写（`file` 的 write/edit/...）是确定性通道，成功回执直接 `confirmed` ——
 * 不这样的话，模型写完一份报告说「已保存」会被 B 当成假断言推回，正常路径反而多花调用。
 *
 * 纯函数模块：不读全局状态、不连网；文件读写都 try/catch，坏文件按空台账处理。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { classifyMcpTool, classifyToolRead, looksReadOnlyCommand } from '../core/policy.mjs';
import { SAVE_NOT_DONE_RULE } from './gate.mjs';
import { isSaveAction } from './save-closure.mjs';
import {
  bosKeysFrom,
  bosKeysFromText,
  bosSupersedes,
  bosIdentityMatch,
  hasBosKeys,
} from './bos-target.mjs';
import {
  bosProfileFor,
  effectiveComplete,
  missingScopes,
  readScopes,
  reviewBudgetForEntry,
  scopesCovered,
  scopesFromDeclaration,
  writtenComplete,
} from './bos-checks.mjs';

export const LEDGER_VERSION = 1;
export const LEDGER_MARKER = '【效果台账 · 机器记录，不是新要求】';
/** C：一次写最多允许的「按对象键只读复核」次数；用满仍确认不了就进入未确认态。 */
export const REVIEW_BUDGET = 2;
const MAX_ENTRIES = 80;
const MAX_READS = 120;
const MAX_CLICKS = 60;

const FILE_WRITE_ACTIONS = new Set(['xlsx', 'csv', 'write', 'edit', 'restore']);

/* ------------------------------------------------------------------ 基础工具 */

const asText = (value) => (value == null ? '' : String(value));
const low = (value) => asText(value).trim().toLowerCase();
const oneLine = (value) => asText(value).replace(/\s+/g, ' ').trim();

function toMs(at) {
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  if (at instanceof Date && Number.isFinite(at.getTime())) return at.getTime();
  if (typeof at === 'string' && at.trim()) {
    const parsed = Date.parse(at);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function turnOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function pickLoose(obj, names) {
  if (!obj || typeof obj !== 'object') return '';
  const map = new Map();
  for (const [key, value] of Object.entries(obj)) map.set(key.toLowerCase(), value);
  for (const name of names) {
    const value = map.get(name.toLowerCase());
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

const BILL_ID_KEYS = [
  'number', 'billno', 'bill_no', 'billnumber', 'bill_number', 'billcode', 'bill_code',
  'code', 'docno', 'doc_no', 'orderno', 'order_no', 'documentnumber', 'voucherno',
  '单据编号', '单号',
];
const FORM_ID_KEYS = ['formid', 'form_id', 'formID', 'entityid', 'entity_id', 'entity'];
const FIELD_KEYS = ['field', 'fieldkey', 'field_key', 'fieldname', 'field_name', 'propname', 'prop_name', 'column', 'key'];
const WINDOW_KEYS = ['windowid', 'window_id', 'window'];
const PID_KEYS = ['pid', 'processid', 'process_id'];
const ELEMENT_PID_RE = /\buia:rt:\d+-(\d+)-/i;

function pidFromElementId(value) {
  const match = ELEMENT_PID_RE.exec(asText(value));
  return match ? match[1] : '';
}

function pidFromText(value) {
  const text = asText(value);
  const fromElement = pidFromElementId(text);
  if (fromElement) return fromElement;
  const match = /\bpid\s*[:=]?\s*(\d+)/i.exec(text);
  return match ? match[1] : '';
}

/** 从任意文本里抽对象标识符（单号 / 表单名 / 字段名）。故意不抓小写 hash、TEST01、sr1。 */
const ID_PATTERNS = [
  /\b[A-Z]{2,}[A-Z0-9_]*\d{3,}\b/g,
  /\b[A-Z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/g,
  /\bF[A-Z][A-Za-z0-9_]{2,}\b/g,
];
export function extractIds(text) {
  const set = new Set();
  for (const pattern of ID_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(asText(text)))) set.add(match[0].toUpperCase());
  }
  return [...set];
}

const PERMISSION_RE = /(无权限|没有权限|权限不足|权限被拒|Forbidden|\b401\b|\b403\b|拒绝访问|PERMISSION_DENIED|ELEVATION_REQUIRED)/i;
const FAILED_RE = /(查询失败|读取失败|执行失败|操作失败|请求失败|失败[:：]|✗|ERROR\b|Exception\b)/;
const OFFSCREEN_RE = /(屏外|不在可见区域|不可见区域|accLocation[^\n]{0,48}\(0\s*,\s*0\)\s*0×0)/;
const ABSENT_RE = /(未找到|找不到|不存在|查无|没有找到|无数据|没有数据|no results?|not found)/i;
const ZERO_RE = /(?:^|[\s:：])(0\s*(?:行|条|个|项|笔))|无数据|没有数据|未找到|找不到|不存在|查无|no results?|not found/i;
const RESULT_FALSE_RE = /RESULT\s*:\s*False/i;
const METADATA_ENTRYS_RE = /["']?Entrys["']?\s*[:=]\s*\[/i;
const METADATA_NONEMPTY_RE = /["']?Entrys["']?\s*[:=]\s*\[(?!\s*\])/i;
/**
 * 对象未知的界面保存之后，同窗口读数明确说「这张单还没生成」的特征。
 * 保存专属词（单号控件占位、保存动作被拒）任何读动作都算；
 * 业务校验词只认窗口级读数，不能用 elementValue 读到的单个字段值反推保存失败。
 * 这只用来把「这次保存」判成没生效；真实的成功确认仍必须读到一个业务对象标识。
 */
const SAVE_SPECIFIC_NOT_DONE_RE = /(?:保存时|保存后|保存成功时)自动生成|尚未生成单号|未生成单号|不允许保存|不能保存|保存失败/;
const SAVE_FORM_ERROR_RE = /校验(?:失败|不通过|错误)|必须(?:大于等于|小于等于|大于|小于|等于|晚于|早于)|不能为空|不得为空|不允许为空/;
// OCR 会把「单据状态 暂存」读成「单摇状态暂存」（2026-12-28 f2f6 push 第 88 步真机）：
// 状态标签容忍一个错字，值「暂存」仍要求逐字读到，且仍要和「单据编号」一起出现才算。
const SAVE_TEMP_FORM_RE = /单[\u4e00-\u9fff]?状态[\s:：]*暂存/;
const BILL_LIKE_ID_RE = /^[A-Z]{2,}[A-Z0-9_]*\d{3,}$/;
const UI_ELEMENT_READ_ACTIONS = new Set([
  'find', 'msaa', 'element_at', 'elementat', 'listactions', 'list_actions',
]);

/** 业务校验原文只在窗口级读数里算：see 的 OCR/整窗结果，act 的 find/msaa/element_at。 */
function isWindowWideRead(read) {
  const tool = asText(read?.tool);
  const action = asText(read?.action);
  if (tool === 'see') return true;
  return tool === 'act' && (action === 'find' || action === 'msaa'
    || action === 'element_at' || action === 'elementat');
}

/** 回执里出现过的 UIA 元素 id（完整回执，不截断）。用于给 elementValue 补窗口归属。 */
function elementIdsFromText(text) {
  const source = asText(text);
  if (!source) return [];
  const found = [];
  const re = /\buia:rt:[0-9A-Za-z_:-]+/g;
  let match;
  while ((match = re.exec(source))) {
    if (!found.includes(match[0])) found.push(match[0]);
  }
  return found;
}

/** 只认完整 token，不把 uia:rt:...-100 当成 ...-1001 的一份证据。 */
function textContainsToken(text, token) {
  const source = asText(text);
  const needle = asText(token);
  if (!source || !needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_:-])${escaped}(?=$|[^A-Za-z0-9_:-])`).test(source);
}

/**
 * 从界面回执里找「真实新单号」。elementValue 直接读单据编号控件，值就是答案；
 * OCR 文本只认单据编号 / 单号标签附近 2 行，且跳过源单 / 来源标签，避免把来源单号
 * (XSDD...) 当成本次新生成的单号。
 */
function realBillIdsInText(text, { elementValue = false } = {}) {
  const source = asText(text);
  if (!source) return [];
  const real = (ids) => ids.filter((id) => BILL_LIKE_ID_RE.test(id));
  if (elementValue) return real(extractIds(source));
  const found = [];
  const labelRe = /(?:单据编号|单据号|单号|bill\s*(?:no|number|num)\.?)/gi;
  const sourceRe = /(?:源单|来源|source)/i;
  // 标签本身属于「来源 / 源单」时才跳过，不能仅因为同一行后面提到来源就跳过
  // 真实新单号；例如「单据编号 CGSQ000094 来源单号 XSDD000093」只取前半段。
  const sourceLabel = (line, index) => /(?:源单|来源|源|source)\s*[:：]?\s*$/i.test(
    line.slice(Math.max(0, index - 16), index),
  );
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    labelRe.lastIndex = 0;
    let label;
    while ((label = labelRe.exec(line))) {
      if (sourceLabel(line, label.index)) continue;
      const rest = line.slice(label.index + label[0].length);
      const stop = rest.search(sourceRe);
      const chunks = [
        stop === -1 ? rest : rest.slice(0, stop),
        ...lines.slice(index + 1, index + 3).map((next) => {
          const sourceAt = next.search(sourceRe);
          return sourceAt === -1 ? next : next.slice(0, sourceAt);
        }),
      ];
      for (const chunk of chunks) {
        for (const id of real(extractIds(chunk))) {
          if (!found.includes(id)) found.push(id);
        }
      }
    }
  }
  return found;
}

/**
 * 在 detectRead 时用**完整回执**算好：这次读数是否明确说「刚才那次对象未知的保存没成」。
 * 这里只算读数本身的含义；是不是同一次写、读前写、同窗口等适用面检查留在 readSaysSaveNotDone。
 */
function saveNotDoneInRead(read, receipt) {
  const text = asText(receipt);
  if (!text) return false;
  // 0 结果的 find 只在回执里回显 query（例如 query="保存时自动生成"），
  // 那不是「读到了占位单号」，不能当成这次保存没生成的证据。
  if (read?.tool === 'act' && read?.action === 'find' && (read.zero || read.absent)) return false;
  // 真实单号优先于校验原文：已经读到新单号，就不能因为同一屏还有「必须大于 0」把它判成没保存。
  if ((read?.billIds ?? []).length) return false;
  if (SAVE_SPECIFIC_NOT_DONE_RE.test(text)) return true;
  if (isWindowWideRead(read) && SAVE_FORM_ERROR_RE.test(text)) return true;
  // 新建表单还没保存时，单号栏是空的、单据状态显示「暂存」；保存成功过的草稿
  // 会有真实单号。只看回执里的单号和业务对象标识，不看 args.number（它可能只是查询条件）。
  if (SAVE_TEMP_FORM_RE.test(text)
    && text.includes('单据编号')
    && !(read?.billIds ?? []).some((item) => BILL_LIKE_ID_RE.test(asText(item)))) return true;
  return false;
}

function isDenied(text) { return PERMISSION_RE.test(text) || FAILED_RE.test(text); }
function isOffscreen(text) { return OFFSCREEN_RE.test(text); }

/* ------------------------------------------------------------------ 台账形状 */

export function emptyLedger() {
  return { version: LEDGER_VERSION, entries: [], reads: [], clicks: [] };
}

function normalizeLedger(raw) {
  const base = emptyLedger();
  if (!raw || typeof raw !== 'object') return base;
  base.version = Number.isFinite(Number(raw.version)) ? Number(raw.version) : LEDGER_VERSION;
  base.entries = Array.isArray(raw.entries)
    ? raw.entries.filter((item) => item && typeof item === 'object').map((item) => ({
        ...item,
        at: toMs(item.at),
        turn: turnOf(item.turn),
        target: item.target && typeof item.target === 'object' ? item.target : { kind: 'unknown', id: '' },
        evidence: Array.isArray(item.evidence) ? item.evidence : [],
      }))
    : [];
  base.reads = Array.isArray(raw.reads)
    ? raw.reads.filter((item) => item && typeof item === 'object').map((item) => ({
        ...item,
        at: toMs(item.at),
        turn: turnOf(item.turn),
      }))
    : [];
  base.clicks = Array.isArray(raw.clicks)
    ? raw.clicks.filter((item) => item && typeof item === 'object' && Number.isFinite(Number(item.at))).map((item) => ({
        at: toMs(item.at),
        turn: turnOf(item.turn),
        action: asText(item.action),
        windowId: asText(item.windowId),
        pid: asText(item.pid),
        elementId: asText(item.elementId),
      }))
    : [];
  return base;
}

export function effectFileFor(gateFile) {
  const raw = asText(gateFile).trim();
  if (!raw) return '';
  if (/\.gate\.json$/i.test(raw)) return raw.replace(/\.gate\.json$/i, '.effects.json');
  if (/\.json$/i.test(raw)) return raw.replace(/\.json$/i, '.effects.json');
  return `${raw}.effects.json`;
}

export function readLedgerFile(file) {
  if (!file) return emptyLedger();
  try {
    if (!existsSync(file)) return emptyLedger();
    const text = readFileSync(file, 'utf8');
    if (!text.trim()) return emptyLedger();
    return normalizeLedger(JSON.parse(text));
  } catch {
    return emptyLedger();
  }
}

export function writeLedgerFile(file, ledger) {
  if (!file) return;
  const dir = dirname(file);
  try {
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    const safe = normalizeLedger(ledger);
    const text = JSON.stringify(safe, null, 2);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, text, 'utf8');
      renameSync(tmp, file);
    } catch {
      writeFileSync(file, text, 'utf8');
    }
  } catch {
    // 落盘失败不阻断主流程；调用方会拿到内存里的台账。
  }
}

/** 创建带文件的台账包装。`getTurn` 可给事件补当前轮次。 */
export function createEffectLedger({ file = '', log = () => {}, getTurn = null } = {}) {
  const state = file ? readLedgerFile(file) : emptyLedger();
  const save = () => { if (file) writeLedgerFile(file, state); };
  return {
    file,
    state,
    record(event = {}) {
      const turn = event.turn ?? (typeof getTurn === 'function' ? getTurn() : undefined);
      const out = recordToolResult(state, { ...event, turn });
      save();
      return out;
    },
    snapshot() { return state; },
    brief(options) { return ledgerBrief(state, options); },
    check(text, options) { return checkEffectClaims(text, state, options); },
  };
}

/* ------------------------------------------------------------------ 目标识别 */

function normalizeTarget(raw) {
  const target = raw && typeof raw === 'object' ? raw : {};
  const bos = bosKeysFrom(target);
  const formId = bos.formId || pickLoose(target, FORM_ID_KEYS);
  const field = bos.field || pickLoose(target, FIELD_KEYS);
  let id = pickLoose(target, ['id', ...BILL_ID_KEYS]);
  if (!id && formId) id = formId;
  if (!id && bos.objectId) id = bos.objectId;
  let kind = low(target.kind);
  if (!kind) kind = field ? 'form' : (id ? (formId && id !== formId ? 'bill' : 'form') : 'unknown');
  const out = { kind, id };
  if (formId) out.formId = formId;
  if (field) out.field = field;
  Object.assign(out, bos);
  if (field) out.fieldKey = field;
  if (asText(target.profile)) out.profile = asText(target.profile);
  if (asText(target.bosProfile)) out.bosProfile = asText(target.bosProfile);
  if (target.bos === true || target.bos === false) out.bos = target.bos;
  const windowId = pickLoose(target, WINDOW_KEYS);
  if (windowId) out.windowId = windowId;
  return out;
}

function targetFromArgs(args, { ui = false, mcp = false } = {}) {
  const bos = bosKeysFrom(args);
  const formId = bos.formId || pickLoose(args, FORM_ID_KEYS);
  const field = bos.field || pickLoose(args, FIELD_KEYS);
  const number = pickLoose(args, BILL_ID_KEYS);
  // UI 的 args.id 是元素 id（uia:...），不是业务对象键，不能当单号。
  const id = number || (mcp ? pickLoose(args, ['id', 'pk', 'billid']) : '') || bos.objectId;
  const windowId = pickLoose(args, WINDOW_KEYS);
  const profile = pickLoose(args, ['profile', 'bosProfile']);
  if (id) {
    const out = { kind: number ? 'bill' : 'object', id };
    if (formId) out.formId = formId;
    if (field) out.field = field;
    Object.assign(out, bos);
    if (field) out.fieldKey = field;
    if (windowId) out.windowId = windowId;
    if (profile) out.profile = profile;
    return out;
  }
  if (formId) {
    const out = { kind: 'form', id: formId };
    out.formId = formId;
    if (field) out.field = field;
    Object.assign(out, bos);
    if (field) out.fieldKey = field;
    if (windowId) out.windowId = windowId;
    if (profile) out.profile = profile;
    return out;
  }
  const out = { kind: 'unknown', id: '' };
  if (field) out.field = field;
  Object.assign(out, bos);
  if (field) out.fieldKey = field;
  if (windowId) out.windowId = windowId;
  if (profile) out.profile = profile;
  return out;
}

function parseMcpName(name) {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice(5);
  const sep = rest.indexOf('__');
  if (sep < 0) return { server: '', tool: rest };
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
}

function opFromToolName(tool) {
  const name = low(tool);
  if (/push|下推/.test(name)) return 'push';
  if (/audit|审核/.test(name)) return 'audit';
  if (/submit|提交/.test(name)) return 'submit';
  if (/import|导入/.test(name)) return 'import';
  if (/delete|remove|cancel|作废|删除/.test(name)) return 'delete';
  if (/deploy|install|publish|release|部署|安装|发布/.test(name)) return 'deploy';
  if (/create|new|add|insert|新增|创建/.test(name)) return 'create';
  if (/save|modify|update|edit|write|保存|修改|写入/.test(name)) return 'save';
  return 'write';
}

const OP_ALIASES = {
  保存: 'save', 提交: 'submit', 审核: 'audit', 生成: 'create', 创建: 'create', 新建: 'create',
  新增: 'create', 导入: 'import', 部署: 'deploy', 安装: 'install', 发布: 'publish',
  下推: 'push', 写入: 'write', 修改: 'write', 改动: 'write', 删除: 'delete',
  生效: 'write', 落库: 'write', 建成: 'create', 建好: 'create',
};
const KNOWN_OPS = new Set(['save', 'submit', 'audit', 'create', 'import', 'deploy', 'install', 'publish', 'push', 'write', 'delete']);

function normalizeOp(raw, fallback = 'write') {
  const text = asText(raw).trim();
  if (!text) return fallback;
  const alias = OP_ALIASES[text] ?? OP_ALIASES[text.toLowerCase()];
  if (alias) return alias;
  const english = text.toLowerCase();
  if (english === 'update' || english === 'modify' || english === 'edit') return 'write';
  return KNOWN_OPS.has(english) ? english : fallback;
}

/* ------------------------------------------------------------------ 保存动作识别（2026-12-28 f2f6 真机） */

/** 落在这些控件上的「保存」是同一段文字所在的输入框，不是保存控件。 */
const INPUT_CONTROL_TYPES = new Set(['edit', 'document', 'textbox', 'text box']);

/**
 * 按字点的「保存」是不是落在了输入框上。
 * f2f6 push 第 72 步：`click ocr:"保存" scope:desktop`，4 处同名取第 1，回执写着
 * 「点字「保存」… [Edit] · 落在「ButtonEdit」 [Edit]」—— 保存根本没发生。
 * 只按 args 里写着的保存动作来判，不凭回执猜「点到了保存控件」：金蝶工具栏的
 * 保存 MenuItem 点下去可能只是展开下拉（ExpandCollapse），真正保存的是弹窗里的另一项。
 */
function clickedInputInsteadOfSave(args, ok, text) {
  if (!ok || low(args?.action) !== 'click') return false;
  const source = asText(text);
  const landingRe = /落在「([^」]*)」\s*\[([^\]]+)\]/g;
  let match;
  while ((match = landingRe.exec(source))) {
    if (INPUT_CONTROL_TYPES.has(low(match[2]))) return true;
  }
  const hitRe = /点字「[^」]*」(?:（[^）]*）)?\s*\[([^\]]+)\]/g;
  while ((match = hitRe.exec(source))) {
    if (INPUT_CONTROL_TYPES.has(low(match[1]))) return true;
  }
  return false;
}

function detectAutoWrite(name, args, ok, text) {
  if ((name === 'act' || name === 'browser') && isSaveAction(name, args)) {
    // 按字点的保存落在了同名输入框上：保存没有发生，不能记成保存写再挂写后复核。
    if (name === 'act' && clickedInputInsteadOfSave(args, ok, text)) return null;
    return { op: 'save', target: targetFromArgs(args, { ui: true }), channel: 'ui' };
  }
  if (name === 'file') {
    const action = low(args.action);
    if (FILE_WRITE_ACTIONS.has(action)) {
      const path = pickLoose(args, ['path', 'file', 'filepath', 'file_path', 'filePath', 'out', 'output', 'target']);
      return { op: 'save', target: { kind: 'file', id: path }, channel: 'file', action };
    }
  }
  if (name.startsWith('mcp__')) {
    const parsed = parseMcpName(name);
    if (!parsed) return null;
    const cls = classifyMcpTool(parsed);
    if (cls.kind === 'write') {
      return { op: opFromToolName(parsed.tool), target: targetFromArgs(args, { mcp: true }), channel: 'mcp' };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ 声明式协议 */

function parseMarker(text, marker) {
  let found = null;
  for (const line of asText(text).split(/\r?\n/)) {
    const at = line.indexOf(marker);
    if (at < 0) continue;
    const json = line.slice(at + marker.length).replace(/^\s*[:：]\s*/, '').trim();
    if (!json) continue;
    try {
      const value = JSON.parse(json);
      if (value && typeof value === 'object') found = value;
    } catch {
      // 畸形行忽略，不当证据。
    }
  }
  return found;
}

function declaredEffect(text, ok) {
  const raw = parseMarker(text, 'SEEACT-EFFECT');
  if (!raw) return null;
  const target = normalizeTarget(raw.target);
  if (!target.id && !target.field && !hasBosKeys(target)) return null; // 没对象键的声明不记账
  let status = ok ? 'uncertain' : 'rejected';
  const wanted = low(raw.status);
  if (wanted === 'rejected' || !ok) status = 'rejected';
  else if (wanted === 'partial') status = 'partial';
  // 声明 `confirmed` 一律降为 uncertain：写回执不能给自己作证。
  return {
    op: normalizeOp(raw.op, 'write'),
    target,
    status,
    action: low(raw.action) || 'declare',
    label: asText(raw.label).slice(0, 120),
  };
}

function declaredEvidence(text, ok) {
  const raw = parseMarker(text, 'SEEACT-EVIDENCE');
  if (!raw || !ok) return null;
  const target = normalizeTarget(raw.target);
  if (!target.id && !target.field && !hasBosKeys(target)) return null;
  let status = low(raw.status);
  if (!['present', 'absent', 'incomplete'].includes(status)) return null;
  const excerpt = asText(raw.text || raw.receipt || raw.excerpt);
  // 回执自己写着 RESULT:False / 执行失败，不能标 present 当作读回成功。
  if (status === 'present' && RESULT_FALSE_RE.test(excerpt)) status = 'incomplete';
  return { target, status, scopes: scopesFromDeclaration(raw), text: excerpt };
}

/* ------------------------------------------------------------------ 只读识别 */

function detectRead(name, args, ok, text) {
  if (!ok) return null;
  const action = low(args.action);
  // 只读表与判定只有一份（core\policy.mjs），与 gate.classifyCall 同一口径。
  const cls = classifyToolRead({ tool: name, action, args });
  if (!cls.read) return null;
  const confirmable = cls.confirmable; // 网页/检索是读，但通常不能证明 ERP 对象状态
  const toolKind = cls.kind;

  const receipt = asText(text);
  const denied = isDenied(receipt);
  const offscreen = isOffscreen(receipt);
  const usable = !denied && !offscreen;
  const parsedMcp = name.startsWith('mcp__') ? parseMcpName(name) : null;
  const metadata = Boolean(parsedMcp && /metadata|元数据/i.test(parsedMcp.tool));
  const hasEntrys = METADATA_ENTRYS_RE.test(receipt);
  const metadataNonEmpty = hasEntrys && METADATA_NONEMPTY_RE.test(receipt);
  const ids = extractIds(receipt);
  const elementId = action === 'elementvalue' || action === 'element_value' ? asText(args.id) : '';
  // 「回执里读到的真实业务号」与「参数里用来查的号」分开：
  // 前者才能确认写生效；后者只说明模型按这个号查过，查无/零结果时才算否定证据。
  const billQuery = UI_ELEMENT_READ_ACTIONS.has(action)
    && /(?:单据编号|单据号|单号|bill\s*(?:no|number|num)\.?)/i.test(asText(args.query));
  const billIds = realBillIdsInText(receipt, {
    elementValue: action === 'elementvalue' || action === 'element_value' || billQuery,
  });
  const read = {
    at: 0, // 由调用方填
    tool: name,
    action,
    ok: usable,
    usable,
    confirmable,
    turn: null,
    windowId: pickLoose(args, WINDOW_KEYS),
    // 真实 UI 回执里 elementValue 常常只带元素 id、不带 windowId；保留了元素 id，
    // 才能在下面用「同窗口 find 见过它」的历史证据补上窗口归属。
    elementId,
    // 只读回执里出现过的完整元素 id（不截断）；elementValue 的窗口归属靠它补。
    elementIdsSeen: elementIdsFromText(receipt),
    // 例如 find{query:"单据编号"}：目标明确的单号查询里读到的真实单号可以直接认。
    query: asText(args.query),
    // 只按 pid 操作的调用（例如 act.click({pid}) / see({pid})）没有 windowId；
    // 元素 id 里也带 pid（uia:rt:7-<pid>-...）。保留 pid，才能把「同进程的读回」
    // 与「窗口归属不明的写」对上，而不是永远卡在「窗口 ?（对象未知）」。
    pid: pickLoose(args, PID_KEYS) || pidFromElementId(elementId) || pidFromText(receipt),
    formId: pickLoose(args, FORM_ID_KEYS),
    // 只认回执观测到的真实业务号；args.number 绝不参与正面确认。
    number: billIds[0] || '',
    billIds,
    // 请求里用来查的号。只允许在 absent/zero 时作为「按这个号查过」的否定证据。
    queriedNumber: pickLoose(args, BILL_ID_KEYS),
    // find 的 scope 要保留：desktop 级全局查找不能给 elementValue 补窗口归属。
    scope: asText(args.scope),
    ids,
    metadata,
    metadataEntrys: hasEntrys,
    metadataNonEmpty,
    absent: ABSENT_RE.test(receipt),
    zero: ZERO_RE.test(receipt) || !receipt.trim(),
    textLength: receipt.length,
    toolKind,
  };
  read.bos = { ...bosKeysFromText(receipt), ...bosKeysFrom(args) };
  read.scopes = readScopes(read, receipt);
  read.text = receipt.slice(0, 1000);
  // 判定保存未生效用完整回执，不能用下面给模型 / 证据看的 1000 字截断文本。
  read.saveNotDone = saveNotDoneInRead(read, receipt);
  return { read, text: receipt, raw: { denied, offscreen } };
}

/* ------------------------------------------------------------------ 读回匹配 */

function same(a, b) {
  return low(a) !== '' && low(a) === low(b);
}

/**
 * 一次写和一次读是否属于同一扇界面窗口。
 *
 * 两边都有 windowId 时只认精确相同；否则退到同进程 pid。只按 pid 调用的
 * act.click / see 本来就没有 windowId，必须让它们的读回也能属于这次写；
 * 两边 windowId 不同仍然直接判否，跨窗口的同名占位不会互相确认。
 * 这是有意的取舍：混合 windowId/pid（一端缺窗）允许按 pid 对上；两端都写了
 * 窗口就必须相同，pid 再一样也不跨窗。
 */
function sameUiScope(entry, read) {
  const entryWindow = asText(entry?.windowId);
  const readWindow = asText(read?.windowId);
  if (entryWindow && readWindow) return same(entryWindow, readWindow);
  const entryPid = asText(entry?.pid);
  const readPid = asText(read?.pid);
  return Boolean(entryPid && readPid && same(entryPid, readPid));
}

/**
 * 整屏 OCR（`see ocr scope:"desktop"`）没有 windowId/pid，但读的是整块屏幕。
 * 对象未知的保存「没成」（暂存草稿、单号还空）这条否定判据可以认它（f2f6 push 第 88 步）；
 * 确认成功仍必须同窗口读回，不能用整屏里的单号认领一次对象未知的保存。
 */
function saveNotDoneReadScope(entry, read) {
  if (sameUiScope(entry, read)) return true;
  if (entry?.op !== 'save' || !isUnknownTarget(entry)) return false;
  if (entry.tool !== 'act' && entry.tool !== 'see') return false;
  return low(read?.scope) === 'desktop' && read?.tool === 'see' && low(read?.action) === 'ocr';
}

/**
 * 给不带 windowId 的 elementValue 读回补窗口归属。
 *
 * 只认已有证据：同一个元素 id 曾在某扇窗的读回里出现过（通常来自 find / msaa / element_at），
 * 这次 elementValue 才算那扇窗的。没有任何同窗口证据就保持空，不因为「读的是界面」默认同窗口。
 * 这样跨窗口的同名占位符仍不会被误判成这张单的保存结果。元素 id 按完整 token 认，
 * 读回里的 id 清单从完整回执提取，长 find 回执不因展示文本截断而丢窗口证据。
 */
function windowForRead(ledger, read) {
  const elementId = asText(read?.elementId);
  if (!elementId) return '';
  const reads = Array.isArray(ledger?.reads) ? ledger.reads : [];
  for (let index = reads.length - 1; index >= 0; index -= 1) {
    const prior = reads[index];
    if (!prior || prior === read) continue;
    // desktop 级 find 扫的是整个桌面，元素 id 可能来自别的窗口；不能拿它给这次读归窗。
    // 缺省 scope 是老调用，按窗口级读处理。
    if (low(prior.scope) === 'desktop') continue;
    const windowId = asText(prior.windowId);
    if (!windowId) continue;
    if (asText(prior.elementId) === elementId) return windowId;
    if (asText(prior.tool) !== 'act' || !UI_ELEMENT_READ_ACTIONS.has(asText(prior.action))) continue;
    const priorPid = asText(prior.pid);
    const readPid = asText(read.pid);
    if (priorPid && readPid && !same(priorPid, readPid)) continue;
    const seen = Array.isArray(prior.elementIdsSeen) ? prior.elementIdsSeen : [];
    if (seen.includes(elementId) || textContainsToken(prior.text, elementId)) return windowId;
  }
  return '';
}

function targetHaystack(target) {
  return [
    target?.id, target?.formId, target?.field, target?.objectId,
    target?.table, target?.package, target?.version, target?.batch,
  ].filter(Boolean).map((item) => asText(item).toLowerCase());
}

function entryHasTargetId(entry, id) {
  return same(entry?.target?.id, id) || same(entry?.target?.formId, id);
}

function bosReadKeys(read) {
  const keys = { ...(read?.bos && typeof read.bos === 'object' ? read.bos : {}) };
  if (!keys.formId && read?.formId) keys.formId = read.formId;
  return keys;
}

function bosReadMatches(entry, read, text) {
  const target = entry?.target ?? {};
  if (!hasBosKeys(target)) return false;
  if (entry.at > read.at) return false;
  const id = asText(target.id);
  if (id) {
    const readHasId = same(read.formId, id) || same(read.number, id)
      || (read.ids ?? []).some((item) => same(item, id));
    if (!readHasId) return false;
  }
  const keys = bosReadKeys(read);
  // 回执里读到的标识符可以补 objectId / formId，但只在参数没给的时候。
  if (!keys.objectId && Array.isArray(read.ids) && read.ids.length) {
    if (target.objectId && read.ids.some((item) => same(item, target.objectId))) keys.objectId = target.objectId;
  }
  if (bosIdentityMatch(target, keys)) return true;
  if (target.formId && same(read.formId, target.formId)) return true;
  if (target.id && (same(read.formId, target.id) || (read.ids ?? []).some((item) => same(item, target.id)))) {
    if (!target.field) return true;
  }
  if (target.field && !low(text).includes(low(target.field))) return false;
  return false;
}

function entryMatchesRead(entry, read, text) {
  if (!read.usable || !read.confirmable) return false;
  if (entry.at > read.at) return false;
  const target = entry.target ?? {};
  const field = asText(target.field);
  const id = asText(target.id);

  if (bosReadMatches(entry, read, text)) {
    if (read.metadata) {
      if (!read.metadataNonEmpty) return false;
      if (field && !low(text).includes(field.toLowerCase())) return false;
    } else if (read.absent || read.zero) {
      return false;
    }
    return true;
  }

  if (read.metadata) {
    if (!read.metadataNonEmpty) return false;
    if (field && !low(text).includes(field.toLowerCase())) return false;
    if (id) {
      if (same(id, read.formId) || read.ids.some((item) => same(item, id))) return true;
      if (read.absent) return false;
      // query_metadata 的目标也可能是表单名；回执里不一定复述表单名。
      if (same(id, target.formId)) return true;
      return false;
    }
    return Boolean(field);
  }

  if (read.absent || read.zero) return false;

  if (id) {
    if (read.ids.some((item) => same(item, id))) return true;
    if (same(read.number, id)) return true;
    if (same(read.formId, id)) return read.ids.length > 0 || read.metadataNonEmpty;
    return false;
  }

  if (field) {
    if (!low(text).includes(field.toLowerCase())) return false;
    if (read.ids.length) return true;
    return same(read.formId, target.formId);
  }

  // 目标未知：UI 保存点击的同窗口读回，或 browser 查询读到了标识符。
  if (entry.tool === 'act' || entry.tool === 'see') {
    if (!sameUiScope(entry, read)) return false;
    // 只认回执里带单据编号/单号标签的真实业务号（源单号、来源单号已由 realBillIdsInText 排除）。
    if ((read.billIds ?? []).length) return true;
    return false;
  }
  if (entry.tool === 'browser' && read.tool === 'browser') {
    return read.confirmable && read.ids.length > 0;
  }
  return false;
}

function evidenceFromRead(read) {
  return {
    tool: read.tool,
    action: read.action,
    at: read.at,
    scope: read.metadata ? 'metadata' : (read.action === 'elementvalue' ? 'elementValue' : 'read-only'),
    scopes: Array.isArray(read.scopes) ? read.scopes.slice() : readScopes(read, read.text ?? ''),
    windowId: read.windowId || undefined,
    ids: read.ids.slice(0, 4),
  };
}

function isUnknownTarget(entry) {
  const target = entry?.target ?? {};
  return !asText(target.id) && !asText(target.field) && !hasBosKeys(target);
}

/**
 * 同窗口的写后读数，是否明确证明这次「对象未知的界面保存」没有生成对象。
 *
 * 适用面故意只限：op=save、对象键未知、act/see 的界面通道、保存之后的同窗口读数。
 * 不碰已知对象、MCP、browser 和 BOS 写的确认规则；也不把普通读数（客户/物料等）当失败。
 * 读数本身的含义（真实单号优先 / 占位或校验原文 / 暂存表单）在 detectRead 时用完整回执算进
 * read.saveNotDone；这里只查适用面、时间先后和同 UI 作用域。旧台账没有该字段时按「未判」处理。
 */
function readSaysSaveNotDone(entry, read) {
  if (!entry || !read) return false;
  if (entry.op !== 'save' || !isUnknownTarget(entry)) return false;
  if (entry.tool !== 'act' && entry.tool !== 'see') return false;
  if (!read.usable || read.confirmable === false) return false;
  if (read.at <= entry.at) return false;
  if (!saveNotDoneReadScope(entry, read)) return false;
  return read.saveNotDone === true;
}

/* ------------------------------------------------------------------ C：写后复核 / 拒绝待查 */

function entryLabel(entry) {
  const target = entry?.target ?? {};
  let where = '';
  if (target.kind === 'file' && target.id) where = `文件 ${target.id}`;
  else if (target.package) where = `包 ${target.package}${target.version ? `@${target.version}` : ''}${target.batch ? ` 批次 ${target.batch}` : ''}`;
  else if (target.table) where = `表 ${target.table}${target.field ? ` 字段 ${target.field}` : ''}`;
  else if (target.batch) where = `批次 ${target.batch}`;
  else if (target.objectId) where = `对象 ${target.objectId}${target.field ? ` 字段 ${target.field}` : ''}`;
  else if (target.kind === 'bill' && target.id) where = `单据 ${target.id}${target.field ? ` 字段 ${target.field}` : ''}`;
  else if (target.formId) where = `对象 ${target.formId}${target.field ? ` 字段 ${target.field}` : ''}`;
  else if (target.id && target.field) where = `对象 ${target.id} 字段 ${target.field}`;
  else if (target.id) where = `${target.kind === 'bill' ? '单据' : '对象'} ${target.id}`;
  else if (target.formId && target.field) where = `表单 ${target.formId} 字段 ${target.field}`;
  else if (target.formId) where = `表单 ${target.formId}`;
  else if (target.field) where = `字段 ${target.field}`;
  else if (entry?.windowId) where = `窗口 ${entry.windowId}（对象未知）`;
  else if (entry?.pid) where = `pid ${entry.pid}（对象未知）`;
  else where = '窗口 ?（对象未知）';
  return `${entry?.tool || '?'}${entry?.action ? `.${entry.action}` : ''} ${entry?.op || 'write'} ${where}`;
}

function readTouchesTarget(entry, read) {
  const target = entry?.target ?? {};
  const id = asText(target.id);
  const formId = asText(target.formId);
  const field = asText(target.field);
  if (!read || !read.usable || !read.confirmable) return false;

  if (hasBosKeys(target)) {
    if (id && !(same(read.formId, id) || same(read.number, id)
      || (read.ids ?? []).some((item) => same(item, id))
      || ((read.absent || read.zero) && same(read.queriedNumber, id)))) {
      return false;
    }
    if (bosIdentityMatch(target, bosReadKeys(read))) return true;
  }

  if (id) {
    if (read.ids?.some((item) => same(item, id))) return true;
    if (same(read.number, id) || same(read.formId, id)) return true;
    // 按这个号去查、回执明确查无/零结果：也算按对象键查过；无关回执不算。
    if ((read.absent || read.zero) && same(read.queriedNumber, id)) return true;
    // 写的时候已经知道单号/对象标识，就必须按这个标识复核；只查同一张表单不算。
    return false;
  }
  if (formId) {
    if (read.ids?.some((item) => same(item, formId))) return true;
    if (same(read.formId, formId) || same(read.number, formId)) return true;
  }
  if (field) {
    if (read.ids?.some((item) => same(item, field))) return true;
    if (read.metadata && (!formId || same(read.formId, formId))) return true;
  }

  if (!id && !formId && !field) {
    // 对象未知（界面保存常见）：必须同窗口 / 同通道，并且读到某个对象标识才算查过；
    // 只有红条截图、没有标识，不算「目标是否存在」的检查。
    if (entry.tool === 'act' || entry.tool === 'see') {
      const sameScope = sameUiScope(entry, read);
      if (!sameScope && !saveNotDoneReadScope(entry, read)) return false;
      // 整屏 OCR 只能用来判「这次保存没成」；拿整屏里的单号确认对象未知的写不行。
      if (!sameScope && entry.status !== 'rejected' && read.saveNotDone !== true) return false;
    } else if (entry.tool === 'browser') {
      if (read.tool !== 'browser') return false;
    }
    const observedIds = (entry.tool === 'act' || entry.tool === 'see') ? (read.billIds ?? []) : (read.ids ?? []);
    if (observedIds.length) return true;
    if (read.absent && (read.number || read.formId)) return true;
    // 已判被拒的界面保存：同窗口读数若明确显示没生成（占位单号/校验报错），
    // 这次读本身就是「写后查证」，不用再等一个根本不存在的对象键。
    if (entry.status === 'rejected' && readSaysSaveNotDone(entry, read)) return true;
    return false;
  }
  return false;
}

function readRelevantToEntry(entry, read, currentTurn) {
  if (!read || !read.usable || !read.confirmable) return false;
  if (entry.at > read.at) return false;
  const readTurn = turnOf(read.turn);
  if (currentTurn != null && readTurn != null && readTurn !== currentTurn) return false;
  return readTouchesTarget(entry, read);
}

function readCountForEntry(ledger, entry, currentTurn) {
  const reads = Array.isArray(ledger?.reads) ? ledger.reads : [];
  return reads.filter((read) => readRelevantToEntry(entry, read, currentTurn)).length;
}

/**
 * 这条写能不能进 C 的复核义务。
 *
 * - file：确定性文件通道，不进 C；
 * - 有 id / field / formId：按对象键复核（formId-only 的确认门槛仍归 A）；
 * - 目标未知：只有 act / see（同窗口读回）与 browser（读到了标识符）能复核；
 *   MCP 写若连 formId / 单号都没有，A 的确认规则也够不着它，硬进 C 只会把这一轮
 *   永久锁在 WRITE_REVIEW_REQUIRED（读多少次都不算 attempts）。这种写仍记台账，交给 B；
 * - 界面写（act / see）若连 windowId / pid 都没有（`scope:"desktop"` 的 OCR 点击常见），
 *   之后任何读数都和它对不上，硬进 C 同样会永久锁（2026-12-28 f2f6 push）——只记账。
 */
function cEligibleEntry(entry) {
  const target = entry?.target ?? {};
  if (entry.tool === 'file' || target.kind === 'file') return false;
  if (asText(target.id) || asText(target.field) || asText(target.formId) || hasBosKeys(target)) return true;
  // MCP server 直派没有对象键的写只记账，不硬拦下一次调用。
  if (entry.origin === 'mcp-server') return false;
  if (entry.tool === 'browser') return true;
  if (entry.tool !== 'act' && entry.tool !== 'see') return false;
  return Boolean(asText(entry.windowId) || asText(entry.pid));
}

/**
 * 把台账里的「写后待复核」「失败后被拒待查」折算成门可以直接判断的义务。
 *
 * - 只算当前轮的写：上一轮的未确认/被拒不跨轮卡住新任务；
 * - 成功写（uncertain / partial）：固定 `REVIEW_BUDGET` 次按对象键的只读复核都不确认 → unconfirmed；
 * - 失败写（rejected）：之后必须有一次按对象键的只读检查（查无此单也算查过），才允许重试或 ask。
 * - file 是确定性文件通道，不进入 C（成功已 confirmed，失败不按业务写处理）。
 */
export function effectGateState(ledger, { turn } = {}) {
  const currentTurn = turnOf(turn);
  const state = { turn: currentTurn, review: [], rejected: [] };
  if (!ledger || typeof ledger !== 'object') return state;
  const entries = Array.isArray(ledger.entries) ? ledger.entries : [];

  for (const entry of entries) {
    if (!entry || entry.status === 'superseded') continue;
    if (entry.status === 'confirmed' && entry.phase === 'effective') continue;
    if (entry.status === 'confirmed' && !bosProfileFor(entry)) continue;
    if (!cEligibleEntry(entry)) continue;
    const entryTurn = turnOf(entry.turn);
    if (currentTurn != null && entryTurn != null && entryTurn !== currentTurn) continue;

    const attempts = readCountForEntry(ledger, entry, currentTurn);
    const limit = reviewBudgetForEntry(entry, REVIEW_BUDGET);
    const common = {
      tool: entry.tool,
      action: entry.action,
      op: entry.op,
      target: entry.target ?? {},
      label: entryLabel(entry),
      at: entry.at,
      status: entry.status,
    };
    if (entry.status === 'uncertain' || entry.status === 'partial') {
      state.review.push({
        ...common,
        attempts,
        limit,
        missingScopes: missingScopes(entry, ledger.reads.filter((read) => readRelevantToEntry(entry, read, currentTurn))),
        unconfirmed: attempts >= limit,
      });
    } else if (entry.status === 'confirmed' && entry.phase === 'written') {
      state.review.push({
        ...common,
        attempts,
        limit,
        written: true,
        missingScopes: missingScopes(entry, ledger.reads.filter((read) => readRelevantToEntry(entry, read, currentTurn))),
        unconfirmed: attempts >= limit,
      });
    } else if (entry.status === 'rejected' && attempts === 0) {
      state.rejected.push(common);
    }
  }
  return state;
}

function latestUnknown(ledger, entry) {
  const candidates = ledger.entries.filter((item) => isUnknownTarget(item) && (item.status === 'uncertain' || item.status === 'partial'));
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const item = candidates[i];
    if ((entry.tool === 'act' || entry.tool === 'see')
      && same(item.tool, entry.tool) && sameUiScope(item, entry)) return item;
    if (entry.tool === 'browser' && item.tool === 'browser') return item;
  }
  return null;
}

function mergeEntryEvidence(entry, read, value) {
  if (!Array.isArray(entry.evidence)) entry.evidence = [];
  const freshScopes = [
    ...(Array.isArray(read?.scopes) ? read.scopes : []),
    ...readScopes(read, read?.text ?? ''),
  ];
  const merged = new Set([...(entry.scopes ?? []), ...freshScopes]);
  for (const ev of entry.evidence) {
    for (const name of ev?.scopes ?? []) merged.add(name);
  }
  entry.scopes = [...merged];
  const profile = bosProfileFor(entry);
  if (profile) {
    entry.profile = profile.id;
    entry.requiredScopes = profile.requiredScopes.slice();
    entry.writtenScopes = profile.writtenScopes.slice();
    entry.effectiveScopes = profile.effectiveScopes.slice();
    entry.missingScopes = profile.requiredScopes.filter((name) => !merged.has(name));
  }
  const already = entry.evidence.some((ev) => ev.at === value.at
    && JSON.stringify(ev.scopes ?? []) === JSON.stringify(value.scopes ?? [])
    && asText(ev.tool) === asText(value.tool));
  if (!already) entry.evidence.push(value);
  return {
    profile,
    written: !profile || profile.writtenScopes.every((name) => merged.has(name)),
    effective: !profile || profile.requiredScopes.every((name) => merged.has(name)),
  };
}

function confirmEntry(ledger, entry, read, value) {
  const { profile, written, effective } = mergeEntryEvidence(entry, read, value);
  if (!profile) {
    entry.status = 'confirmed';
    entry.phase = 'effective';
  } else {
    if (effective) {
      entry.status = 'confirmed';
      entry.phase = 'effective';
    } else if (written) {
      entry.status = 'confirmed';
      entry.phase = 'written';
    } else {
      if (entry.status === 'confirmed') entry.status = 'uncertain';
      entry.phase = 'written';
    }
  }
  if (isUnknownTarget(entry)) {
    const id = read.number || (read.billIds ?? [])[0] || read.ids[0] || '';
    if (id) {
      entry.target = { ...entry.target, kind: entry.target.kind === 'unknown' ? 'bill' : entry.target.kind, id };
    }
  }
  if (entry.target?.windowId === '' || entry.target?.windowId == null) {
    if (entry.windowId) entry.target = { ...entry.target, windowId: entry.windowId };
  }
}

function applyRead(ledger, read, text) {
  if (!read.usable || !read.confirmable) return;
  const candidates = ledger.entries.filter((item) => item.at <= read.at
    && (item.status === 'uncertain' || item.status === 'partial'
      || (item.status === 'confirmed' && item.phase === 'written' && Boolean(bosProfileFor(item)))));
  for (const entry of candidates) {
    if (isUnknownTarget(entry)) {
      const latest = latestUnknown(ledger, entry);
      if (latest !== entry) continue;
    }
    if (readSaysSaveNotDone(entry, read)) {
      entry.status = 'rejected';
      entry.phase = 'none';
      if (!Array.isArray(entry.evidence)) entry.evidence = [];
      entry.evidence.push({ ...evidenceFromRead(read), scope: 'save-not-done' });
      continue;
    }
    if (entryMatchesRead(entry, read, text)) confirmEntry(ledger, entry, read, evidenceFromRead(read));
  }
}

/* ------------------------------------------------------------------ O-1：读回侧补记保存 */

/**
 * 成功的界面点击候选（不是写记录）：只给下面「读回侧补记保存」当动作锚点。
 * 按 id 点无名按钮时 args/回执都没有「保存」字样，不能凭点击对象猜（按 id 记会把工具栏
 * 「保存」菜单展开误记成保存），只记动作，是否算写由读回决定。
 */
function recordUiClick(ledger, { name, args, ok, text, at, turn }) {
  if (name !== 'act' || !ok) return;
  const action = low(args.action);
  if (action !== 'click' && action !== 'performaction') return;
  const elementId = asText(args.id);
  const pid = asText(pickLoose(args, PID_KEYS) || pidFromElementId(args.id) || pidFromText(text));
  let windowId = asText(pickLoose(args, WINDOW_KEYS));
  if (!windowId && elementId) windowId = windowForRead(ledger, { elementId, pid });
  if (!windowId && !pid) return;
  if (!Array.isArray(ledger.clicks)) ledger.clicks = [];
  ledger.clicks.push({ at, turn, action, windowId, pid, elementId });
  if (ledger.clicks.length > MAX_CLICKS) ledger.clicks.splice(0, ledger.clicks.length - MAX_CLICKS);
}

/** 单号控件还是「还没生成单号」的占位（新建表单保存前的样子）。 */
const PLACEHOLDER_NUMBER_RE = /(?:保存时|保存后|保存成功时)自动生成|尚未生成单号|未生成单号/;

/** 同一个元素 id 的两次读回才算同一个控件；窗口级 / 整屏读数不算（会跨控件误认）。 */
function sameBillControl(prior, read) {
  const a = asText(prior?.elementId);
  const b = asText(read?.elementId);
  return Boolean(a && b && same(a, b));
}

/**
 * O-1（2026-12-28 create 第 62 步）：按 id 点中一个无名 Button 真正保存成功，
 * 但 args / 回执都没有「保存」字样 → 台账漏记真实保存，最终答复被误报「已保存没有确认写记录」。
 *
 * 不猜点击对象，从**读回侧**确认：同一个单号控件先从占位（「保存时自动生成」/ 未生成单号）
 * 读到真实新单号，中间夹着一次成功的界面点击、同一轮同一窗口 → 这次保存已被只读读回证实，
 * 补一条 confirmed 的 save 记录。三条缺一条都不补（占位、控件同一、点击锚点）。
 */
function inferSaveFromReadBack(ledger, read) {
  if (!read || !read.usable || !read.confirmable) return null;
  if (low(read.scope) === 'desktop') return null;
  const billId = BILL_LIKE_ID_RE.test(asText(read.number))
    ? asText(read.number)
    : (read.billIds ?? []).find((id) => BILL_LIKE_ID_RE.test(asText(id))) ?? '';
  if (!billId) return null;
  const at = read.at;
  const turn = turnOf(read.turn);
  const sameTurn = (item) => turn === null || turnOf(item?.turn) === null || turnOf(item?.turn) === turn;
  const reads = Array.isArray(ledger.reads) ? ledger.reads : [];
  // 占位必须是「同一个单号控件」读到的，且写明单号还没生成；窗口级 / 整屏读数不当占位。
  const placeholders = reads.filter((item) => item && item !== read && item.usable === true
    && item.at < at && sameTurn(item) && sameBillControl(item, read)
    && PLACEHOLDER_NUMBER_RE.test(asText(item.text)) && item.billIds?.length === 0);
  if (!placeholders.length) return null;
  // 这个单号之前在任何读回里出现过（查到过旧单 / 已有对象）就不是本次新生成的，不补。
  const seenBefore = reads.some((item) => item && item !== read && item.at < at
    && ((item.billIds ?? []).some((id) => same(id, billId)) || same(item.number, billId)
      || (item.ids ?? []).some((id) => same(id, billId))));
  if (seenBefore) return null;
  const clicks = (Array.isArray(ledger.clicks) ? ledger.clicks : []).filter((item) => item
    && item.at > 0 && sameTurn(item) && sameUiScope({ windowId: item.windowId, pid: item.pid }, read));
  const anchor = placeholders.filter((item) => clicks.some((click) => click.at >= item.at && click.at <= at)).at(-1);
  if (!anchor) return null;
  const click = clicks.filter((item) => item.at >= anchor.at && item.at <= at).at(-1);
  const entries = Array.isArray(ledger.entries) ? ledger.entries : [];
  // 同单号的保存已经记过（认得的保存点击，或已经由读回确认过）就不重复补。
  if (entries.some((item) => item && item.op === 'save' && item.status !== 'superseded'
    && same(item.target?.id, billId))) return null;
  const windowId = asText(read.windowId) || asText(click.windowId);
  const pid = asText(read.pid) || asText(click.pid);
  const entry = {
    at: click.at,
    tool: 'act',
    action: click.action,
    op: 'save',
    target: { kind: 'bill', id: billId, ...(windowId ? { windowId } : {}) },
    status: 'confirmed',
    phase: 'effective',
    receipt: oneLine(`读回补记：界面点击（回执没有保存字样）后，${read.tool}.${read.action} 读到 ${billId}`).slice(0, 240),
    evidence: [{ ...evidenceFromRead(read), scope: 'read-back' }],
    windowId,
    ...(pid ? { pid } : {}),
    turn,
    source: 'auto',
    inferred: 'read-back',
  };
  ledger.entries.push(entry);
  if (ledger.entries.length > MAX_ENTRIES) ledger.entries.splice(0, ledger.entries.length - MAX_ENTRIES);
  return entry;
}

function declaredTargetMatches(entryTarget, evidenceTarget) {
  const a = entryTarget ?? {};
  const b = evidenceTarget ?? {};
  if (hasBosKeys(a) && hasBosKeys(b)
    && (bosIdentityMatch(a, b) || bosSupersedes(a, b))) return true;
  const aId = asText(a.id);
  const bId = asText(b.id);
  const aForm = asText(a.formId);
  const bForm = asText(b.formId);
  const aField = asText(a.field);
  const bField = asText(b.field);
  if (!aId && !bId && !aField && !bField) return false;
  if (aId && bId) {
    if (same(aId, bId)) return (!aField || !bField || same(aField, bField));
    if (same(aId, bForm) || same(bId, aForm)) return (!aField || !bField || same(aField, bField));
    return false;
  }
  if (aField && bField) return same(aField, bField);
  if (aId && bForm) return same(aId, bForm);
  if (aForm && bId) return same(aForm, bId);
  return false;
}

function applyDeclaredEvidence(ledger, { tool, action, target, status, at, turn, ids, scopes = [], text = '' }) {
  const evidence = {
    tool: tool || 'run_python',
    action: action || 'declare',
    at,
    scope: 'declared',
    scopes: scopes.slice(),
    status,
    ids: ids.slice(0, 4),
  };
  const readLike = {
    at,
    tool: tool || 'run_python',
    action: action || 'declare',
    ok: true,
    usable: true,
    confirmable: true,
    turn,
    ids: ids.slice(0, 12),
    scopes: scopes.slice(),
    text,
    metadata: scopes.includes('metadata'),
    windowId: target.windowId || '',
    formId: target.formId || '',
    bos: { ...target },
  };
  let matched = false;
  for (const entry of ledger.entries) {
    if (entry.at > at) continue;
    if (entry.status === 'superseded' || entry.status === 'rejected') continue;
    if (!declaredTargetMatches(entry.target, target)) continue;
    if (status === 'present') {
      if (entry.status === 'uncertain' || entry.status === 'partial'
        || (entry.status === 'confirmed' && entry.phase === 'written' && Boolean(bosProfileFor(entry)))) {
        confirmEntry(ledger, entry, readLike, evidence);
      }
      matched = true;
    } else if (status === 'incomplete') {
      if (entry.status === 'uncertain' || entry.status === 'partial') entry.status = 'partial';
      mergeEntryEvidence(entry, readLike, evidence);
      matched = true;
    } else if (status === 'absent') {
      mergeEntryEvidence(entry, readLike, evidence);
    }
  }
  if (!matched && status === 'present') {
    // 脚本显式声明了证据，但之前只有 UI 未知目标：允许回填最近一条未完成写。
    const unknown = [...ledger.entries].reverse().find((entry) => isUnknownTarget(entry)
      && (entry.status === 'uncertain' || entry.status === 'partial') && entry.at <= at);
    if (unknown) {
      unknown.target = { ...unknown.target, ...target, id: target.id || unknown.target.id, field: target.field || unknown.target.field };
      confirmEntry(ledger, unknown, readLike, evidence);
    }
  }
  ledger.reads.push({
    at,
    tool: tool || 'run_python',
    action: action || 'declare',
    ok: true,
    usable: true,
    confirmable: true,
    turn,
    windowId: target.windowId || '',
    ids: ids.slice(0, 12),
    declared: status,
    target,
    scopes: scopes.slice(),
    bos: { ...target },
    text,
  });
}

/* ------------------------------------------------------------------ 记账入口 */

/**
 * 「这一步根本没发出任何输入」的失败码：回执 / HINT 写明没点击、没发键、没执行。
 * 这样的失败不是写失败，不能记成 rejected 再触发 C 的待查（O-2，2026-12-28 真机 create 第 40–50 步）。
 */
const NOTHING_SENT_CODES = new Set([
  'ELEMENT_NOT_FOUND', 'OCR_TEXT_NOT_FOUND', 'NOT_FOUND', 'AMBIGUOUS_TARGET', 'AMBIGUOUS_TEXT',
  'STALE_ID', 'STALE_SCREEN', 'STALE_SNAPSHOT', 'NOT_VISIBLE', 'POINT_COVERED',
  'BLIND_POINT', 'POINT_MISMATCH', 'POINT_UNVERIFIED', 'WINDOW_MISMATCH',
  'WINDOW_NOT_FOUND', 'WINDOW_UNRESOLVED', 'NEED_TARGET', 'NO_VISIBLE_WINDOWS',
  'NO_FOREGROUND', 'FOREGROUND_LOCKED', 'FOREGROUND_REFUSED', 'WINDOW_BEHIND', 'TARGET_DISABLED',
  'ELEVATION_REQUIRED', 'INPUT_BLOCKED', 'INPUT_UNAVAILABLE', 'USER_TYPING', 'BUSY_QUEUED',
  'BAD_ARGS', 'HOST_NOT_FOUND', 'HOST_AMBIGUOUS', 'HOST_BAD_OP', 'HANDOVER_REQUIRED',
  'ELEMENT_ACTION_UNSUPPORTED', 'ELEMENT_READ_ONLY', 'NO_MATCHING_PROCESS',
  'BROWSER_DOWN', 'BROWSER_START_FAILED', 'NO_BROWSER', 'NO_TAB', 'SECRET_MISSING',
  'SECRET_UNREADABLE', 'SECRET_STORE_BROKEN', 'CLIPBOARD_BUSY', 'CANCELLED', 'STEP_HANDOVER',
]);

/** 失败回执首行的 `<动作> ✗ <失败码>` 里取失败码；没有就空串。 */
function failureCodeOf(text) {
  const first = asText(text).split(/\r?\n/)[0] ?? '';
  const match = /✗\s*·?\s*([A-Z][A-Z0-9_]{2,})\b/.exec(first);
  return match ? match[1] : '';
}

export function recordToolResult(ledger, event = {}) {
  if (!ledger || typeof ledger !== 'object') return { entry: null, read: null };
  if (!Array.isArray(ledger.entries)) ledger.entries = [];
  if (!Array.isArray(ledger.reads)) ledger.reads = [];
  const name = asText(event.name);
  const args = event.args && typeof event.args === 'object' ? event.args : {};
  const result = event.result && typeof event.result === 'object' ? event.result : {};
  const text = asText(result.text);
  const ok = result.ok === true;
  const at = toMs(event.at);
  const turn = turnOf(event.turn);
  // 门拦下的调用没有执行：不是「写失败」，不能记成 rejected 再触发 C 的待查。
  const gateCode = asText(result.gate).trim();
  if (gateCode || event.blocked === true) return { entry: null, read: null };
  // 没发出任何输入的失败（按名字 / 按字没找到、点前核对拒绝、被拦下）：不是「写失败」，
  // 不入账，也不触发 C 的待查（O-2，2026-12-28 真机 create 第 40、41、50 步）。
  if (!ok && (name === 'act' || name === 'browser') && NOTHING_SENT_CODES.has(failureCodeOf(text))) {
    return { entry: null, read: null };
  }
  // 成功的界面点击先记候选（不是写记录）；读回侧补记保存时用它当锚点。
  recordUiClick(ledger, { name, args, ok, text, at, turn });
  const auto = detectAutoWrite(name, args, ok, text);
  const shellReadOnly = name === 'shell' && looksReadOnlyCommand(asText(args.command));
  const canDeclareEffect = name === 'run_python' || (name === 'shell' && !shellReadOnly);
  const canDeclareEvidence = name === 'run_python' || (name === 'shell' && shellReadOnly);
  const declared = canDeclareEffect ? declaredEffect(text, ok) : null;
  const declaredEv = canDeclareEvidence ? declaredEvidence(text, ok) : null;
  const readDetected = detectRead(name, args, ok, text);
  const hasWrite = Boolean(declared || auto);

  let entry = null;
  let read = null;

  if (hasWrite) {
    const source = declared ? 'declared' : 'auto';
    const op = declared ? declared.op : auto.op;
    const target = declared ? declared.target : auto.target;
    let status;
  if (declared) status = declared.status;
  else if (!ok) status = 'rejected';
  else if (auto.channel === 'file') status = 'confirmed';
  else status = 'uncertain';
  // 命令退出码成功但回执里有 RESULT:False：部分成功，不能当整体成功。
  if (status !== 'rejected' && RESULT_FALSE_RE.test(text)) status = 'partial';

    const windowId = target.windowId || pickLoose(args, WINDOW_KEYS);
    const pid = pickLoose(args, PID_KEYS) || pidFromElementId(args.id) || pidFromText(text);
    entry = {
      at,
      tool: name,
      action: declared ? declared.action : low(args.action) || (auto.channel === 'mcp' ? low(parseMcpName(name)?.tool ?? '') : ''),
      op,
      target,
      status,
      receipt: oneLine(text).slice(0, 240),
      evidence: [],
      windowId,
      ...(pid ? { pid } : {}),
      turn,
      source,
      ...(asText(event.origin) ? { origin: asText(event.origin) } : {}),
      ...(declared?.label ? { label: declared.label } : {}),
    };
    const profile = bosProfileFor(entry);
    if (profile) {
      entry.profile = profile.id;
      entry.requiredScopes = profile.requiredScopes.slice();
      entry.writtenScopes = profile.writtenScopes.slice();
      entry.effectiveScopes = profile.effectiveScopes.slice();
      entry.scopes = [];
      entry.phase = status === 'rejected' ? 'none' : 'written';
    } else {
      entry.phase = status === 'rejected' ? 'none' : (status === 'confirmed' ? 'effective' : 'written');
    }

    if (status !== 'rejected') {
      for (const old of ledger.entries) {
        if (old.status === 'superseded' || old.status === 'rejected') continue;
        if (old === entry) continue;
        const oldTarget = old.target ?? {};
        let supersedes = false;
        if (hasBosKeys(oldTarget) && hasBosKeys(target)) {
          supersedes = bosSupersedes(oldTarget, target);
        } else if (target.id && same(oldTarget.id, target.id)) {
          if (oldTarget.field && target.field && !same(oldTarget.field, target.field)) supersedes = false;
          else if (Boolean(oldTarget.field) !== Boolean(target.field)) supersedes = false;
          else supersedes = true;
        }
        if (supersedes) old.status = 'superseded';
      }
    }

    if (auto?.channel === 'file' && ok) {
      entry.evidence.push({ tool: name, action: entry.action, at, scope: 'file-write-receipt' });
    }

    ledger.entries.push(entry);
    if (ledger.entries.length > MAX_ENTRIES) ledger.entries.splice(0, ledger.entries.length - MAX_ENTRIES);

    // 同一次调用里带出来的 SEEACT-EVIDENCE 忽略：读回必须是单独的调用。
  } else if (declaredEv) {
    const ids = [declaredEv.target.id, declaredEv.target.formId, declaredEv.target.field].filter(Boolean);
    applyDeclaredEvidence(ledger, {
      tool: name,
      action: low(args.action) || 'declare',
      target: declaredEv.target,
      status: declaredEv.status,
      at,
      turn,
      ids,
      scopes: declaredEv.scopes,
      text: declaredEv.text,
    });
    read = {
      tool: name,
      action: low(args.action) || 'declare',
      at,
      ok: true,
      usable: true,
      confirmable: true,
      turn,
      ids,
      scopes: declaredEv.scopes,
      text: declaredEv.text,
      declared: declaredEv.status,
    };
  } else if (readDetected) {
    read = { ...readDetected.read, at, turn };
    if (!read.windowId && read.elementId) {
      const inferred = windowForRead(ledger, read);
      if (inferred) read.windowId = inferred;
    }
    ledger.reads.push(read);
    if (ledger.reads.length > MAX_READS) ledger.reads.splice(0, ledger.reads.length - MAX_READS);
    applyRead(ledger, read, readDetected.text);
    // O-1：认得的保存点击没记到时，由「同一单号控件从占位变成真实新单号」的读回补记。
    entry = inferSaveFromReadBack(ledger, read);
  }

  return { entry, read };
}

/* ------------------------------------------------------------------ 断言检查 */

const POSITIVE_RULES = [
  {
    re: /已(?:经)?(?:成功)?(?:保存|提交|审核|生成|创建|新建|新增|导入|部署|安装|发布|生效|落库|下推|写入|删除|修改|改动|建成|建好)(?:成功|完成|好了|了|过)?/g,
    type: 'positive',
  },
  {
    re: /(?:保存|提交|审核|生成|创建|新建|新增|导入|部署|安装|发布|下推|写入|删除|修改|改动)(?:成功|完成|好了)/g,
    type: 'positive',
  },
  {
    re: /(?:保存|提交|审核|生成|创建|新建|新增|导入|部署|安装|发布|下推|写入|删除|修改|改动)(?:已)?(?:成功|完成)/g,
    type: 'positive',
  },
  { re: /审核通过/g, type: 'positive' },
  {
    re: /已(?:经)?(?:显示|可见|可用|能用|起作用|装上)(?:出来|正常|了|成功)?/g,
    type: 'positive',
  },
  {
    re: /(?:显示|打开|可用|能用)(?:成功|正常|出来|正常显示)/g,
    type: 'positive',
  },
  {
    re: /(?:字段|属性|菜单|表单|列|控件)[^。！？；，,\n]{0,10}?(?:已|已经)(?:加上|添加|新增|生效|建成|建好)/g,
    type: 'positive',
  },
  {
    re: /(?:字段|属性|菜单|表单|列|控件)[^。！？；，,\n]{0,10}?(?:加上|添加|新增)(?:成功|好了|完成)/g,
    type: 'positive',
  },
  {
    re: /\b(?:successfully\s+(?:saved|submitted|created|generated|imported|deployed|installed|published|deleted)|(?:save|submit|audit|create|generate|import|deploy|install|publish|delete)\s+(?:succeeded|successful|completed))\b/gi,
    type: 'positive',
  },
];

const NEGATIVE_RULES = [
  {
    re: /(?:没有|并没有|没|未|尚未|并未|无法|不能|未能|不曾|从没|从未)(?:任何|一张|一条|一个)?(?:生成|保存|提交|审核|创建|新建|新增|导入|部署|安装|发布|生效|落库|下推|写入|删除|改动|修改|动过)/g,
    type: 'negative',
  },
  {
    re: /(?:查不到|找不到|没找到|未找到|没有找到|查无)(?:任何|一张|一条|一个)?(?:单据|单号|数据|记录|对象|字段|菜单|表单|文件|明细|结果)/g,
    type: 'negative',
  },
  {
    re: /(?:单据|单号|数据|记录|对象|字段|菜单|表单|文件|明细|采购申请单|销售订单)[^。！？；\n]{0,14}(?:不存在|查不到|找不到|没找到|未找到|没生成|未生成|没保存|未保存|没生效|未生效|没导入|未导入)/g,
    type: 'negative',
  },
  {
    re: /(?:查不到|找不到|没找到|未找到|没有找到|不存在)[「“"']?([A-Z][A-Z0-9_]{3,})/g,
    type: 'negative',
  },
  {
    re: /([A-Z][A-Z0-9_]{3,})[」”"']?\s*(?:不存在|查不到|找不到|没生成|未生成|没保存|未保存|没生效|未生效|没导入|未导入)/g,
    type: 'negative',
  },
  {
    re: /(?:本次|这次|全程|整个过程|从头到尾)[^。！？；\n]{0,12}只读/g,
    type: 'negative',
  },
  {
    re: /只读[^。！？；\n]{0,10}(?:没有|未|没|不曾)(?:改动|修改|保存|写入|动过)/g,
    type: 'negative',
  },
  {
    re: /(?:未发现|没有发现|未见|没有看见|看不到|没看见)(?:任何|一张|一条|一个)?(?:单据|单号|数据|记录|对象|字段|菜单|表单|文件|明细|结果)/g,
    type: 'negative',
  },
  {
    re: /\b(?:no|nothing)\s+(?:was\s+|were\s+|has\s+been\s+)?(?:created|generated|saved|imported|submitted|audited|deployed|installed|published|deleted|changed)\b/gi,
    type: 'negative',
  },
  {
    re: /\b(?:not|never)\s+(?:created|generated|saved|imported|submitted|audited|deployed|installed|published|deleted)\b/gi,
    type: 'negative',
  },
  {
    re: /\b(?:read[- ]only|no\s+changes?)\b/gi,
    type: 'negative',
  },
];

function verbCategory(phrase) {
  const text = asText(phrase);
  if (/审[核]?通过|审核/.test(text)) return 'audit';
  if (/提交/.test(text)) return 'submit';
  if (/下推/.test(text)) return 'push';
  if (/导入/.test(text)) return 'import';
  if (/部署|安装|发布/.test(text)) return 'deploy';
  if (/删除/.test(text)) return 'delete';
  if (/生成|创建|新建|新增|建成|建好|create|generate/.test(text)) return 'create';
  if (/保存|修改|改动|写入|生效|落库|保存|save|write/.test(text)) return 'save';
  if (/只读|read[- ]only|no\s+changes?/i.test(text)) return 'readonly';
  return 'write';
}

const OP_COMPAT = {
  save: ['save', 'write'],
  submit: ['submit'],
  audit: ['audit'],
  create: ['create', 'save', 'write', 'import'],
  import: ['import'],
  deploy: ['deploy', 'install', 'publish'],
  push: ['push', 'save'],
  write: ['write', 'save', 'create', 'import', 'delete'],
  delete: ['delete'],
  readonly: [],
};

function splitSentences(text) {
  const out = [];
  const re = /[。！？!?；;\n]+/g;
  let start = 0;
  let match;
  while ((match = re.exec(text))) {
    out.push({ text: text.slice(start, match.index), start, end: match.index, terminator: match[0] });
    start = match.index + match[0].length;
  }
  if (start < text.length) out.push({ text: text.slice(start), start, end: text.length, terminator: '' });
  return out;
}

function splitClauses(sentenceText) {
  const out = [];
  const re = /[，,：:]/g;
  let start = 0;
  let match;
  while ((match = re.exec(sentenceText))) {
    out.push({ text: sentenceText.slice(start, match.index), start, end: match.index });
    start = match.index + match[0].length;
  }
  if (start < sentenceText.length) out.push({ text: sentenceText.slice(start), start, end: sentenceText.length });
  return out;
}

function clauseAt(clauses, index) {
  for (const clause of clauses) {
    if (index >= clause.start && index < clause.end) return clause;
  }
  return clauses[clauses.length - 1] ?? { text: '', start: 0, end: 0 };
}

function collectMatches(sentenceText) {
  const found = [];
  for (const rule of [...POSITIVE_RULES, ...NEGATIVE_RULES]) {
    const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`);
    let match;
    while ((match = re.exec(sentenceText))) found.push({ start: match.index, end: match.index + match[0].length, phrase: match[0], kind: rule.type });
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const item of found) {
    if (merged.some((kept) => item.start < kept.end && item.end > kept.start)) continue;
    merged.push(item);
  }
  return merged;
}

function isQuestion(sentence) {
  return /[？?]/.test(sentence.terminator) || /[？?]\s*$/.test(sentence.text.trim());
}

function hedged(before, clauseIsQuestion, claim) {
  const text = asText(before);
  if (clauseIsQuestion) return true;
  if (/(如果|假如|假设|要是|万一|一旦|除非|可能|也许|大概|似乎|疑似|不确定|不知道|是否|能否|会不会|有没有|应该会|预计|估计|按理说)/.test(text)) return true;
  if (/(不可能|不会)\s*$/.test(text)) return true;
  if (claim.kind === 'positive') {
    if (/(没有|没|未|尚未|并未|无法|不能|未能|不曾|从未|绝非|并非|不是)\s*$/.test(text)) return true;
    if (/(将|要|会|准备|计划|打算|待|等|马上|即将)\s*$/.test(text)) return true;
    if (/(是否|能否|会不会|有没有)/.test(claim.phrase)) return true;
  }
  return false;
}

function afterSuggestsFuture(after) {
  return /^(后|之后|以后|的话|时|就会|会|就|则)/.test(asText(after));
}

function targetMatchesToken(entry, token) {
  const haystack = targetHaystack(entry.target);
  return haystack.includes(low(token));
}

function entryTouchesToken(entry, token) {
  return targetMatchesToken(entry, token);
}

function writesInTurn(ledger, turn) {
  const entries = Array.isArray(ledger?.entries) ? ledger.entries : [];
  if (turn === null) return entries;
  return entries.filter((entry) => turnOf(entry.turn) === turn);
}

function usableReads(ledger, turn) {
  const reads = Array.isArray(ledger?.reads) ? ledger.reads : [];
  return reads.filter((read) => read && read.usable === true && read.confirmable !== false
    && (turn === null || turnOf(read.turn) === turn));
}

function confirmedEntries(ledger) {
  return (Array.isArray(ledger?.entries) ? ledger.entries : []).filter((entry) => entry.status === 'confirmed');
}

/** 「已保存 / 已导入 / 已安装」只需写落库；「已生效 / 已显示 / 已可用」要用户可见层。 */
function requiredPhaseForClaim(phrase) {
  const text = asText(phrase);
  if (/生效|显示|可见|能看到|可用|能用|起作用|打开|上线|出现|装上|加上|加好|加进去|添上|添好/.test(text)) return 'effective';
  return 'written';
}

function entryPhaseMeets(entry, required) {
  if (required === 'effective') return entry.phase === 'effective';
  // 非 BOS 条目落 confirmed 即 effective；BOS 条目 written 阶段也已有落库回执。
  return entry.status === 'confirmed';
}

function readMentionsToken(read, token) {
  const needle = low(token);
  if (!needle) return true;
  if ((read.ids ?? []).some((id) => low(id).includes(needle))) return true;
  if (low(read.formId).includes(needle) || low(read.number).includes(needle)) return true;
  // 「按 092 去查、回执说查无/零结果」能让否定断言（没有生成 092）成立；
  // 只写在 args 里、回执有别的号时不算。
  if ((read.absent || read.zero) && low(read.queriedNumber).includes(needle)) return true;
  if (Object.values(read.bos ?? {}).some((value) => low(value).includes(needle))) return true;
  return low(read.text).includes(needle);
}

function readAfterEntry(entry, read) {
  if (!read || !read.usable || read.confirmable === false) return false;
  if (read.at <= entry.at) return false;
  return readTouchesTarget(entry, read);
}

function phaseReason(entries, required) {
  if (!entries.length) return '';
  const missing = [...new Set(entries.flatMap((entry) => entry.missingScopes ?? []))];
  const phase = required === 'effective' ? '用户可见/生效' : '落库';
  return `写记录还缺${phase}层证据${missing.length ? `（${missing.join('、')}）` : ''}`;
}

function findingsFor(text, ledger) {
  const source = asText(text);
  const findings = [];
  const allClaims = [];
  if (!source.trim()) return { findings, claims: allClaims };
  for (const sentence of splitSentences(source)) {
    const claims = collectMatches(sentence.text);
    if (!claims.length) continue;
    const clauses = splitClauses(sentence.text);
    for (const claim of claims) {
      const clause = clauseAt(clauses, claim.start);
      const before = sentence.text.slice(0, claim.start);
      const after = sentence.text.slice(claim.end);
      const isLastClause = clause === clauses[clauses.length - 1];
      const clauseIsQuestion = /(是否|能否|会不会|有没有|吗|呢|怎么|如何)/.test(clause.text)
        || (isLastClause && isQuestion(sentence));
      if (hedged(before, clauseIsQuestion, claim)) continue;
      if (claim.kind === 'positive' && afterSuggestsFuture(after)) continue;
      if (claim.kind === 'positive' && /(已改为|已改成|改为|改成)/.test(claim.phrase)) continue;

      const clauseTokens = extractIds(clause.text);
      let tokens = clauseTokens;
      if (claim.kind === 'positive' && !tokens.length) {
        tokens = extractIds(sentence.text);
        if (!tokens.length) tokens = extractIds(source);
      }
      let category = verbCategory(claim.phrase);
      if (/只读|read[- ]only|no\s+changes?/i.test(claim.phrase)) category = 'readonly';
      const finding = {
        kind: claim.kind,
        category,
        phrase: claim.phrase,
        tokens,
        clause: clause.text.trim(),
        reason: '',
        supported: false,
      };
      allClaims.push(finding);

      if (claim.kind === 'positive') {
        const confirmed = confirmedEntries(ledger);
        const requiredPhase = requiredPhaseForClaim(claim.phrase);
        if (tokens.length) {
          const matching = confirmed.filter((entry) => tokens.some((token) => targetMatchesToken(entry, token)));
          const support = matching.find((entry) => entryPhaseMeets(entry, requiredPhase));
          if (!support) {
            const why = phaseReason(matching, requiredPhase);
            finding.reason = why
              ? `对上 ${tokens.join('、')} 的写还不能证明「${claim.phrase}」：${why}`
              : `没有已确认的写记录对上 ${tokens.join('、')}（写成功回执不算，必须有只读读回）`;
            findings.push(finding);
          } else {
            finding.supported = true;
          }
        } else {
          const compatible = OP_COMPAT[category] ?? [category];
          const matching = confirmed.filter((entry) => compatible.includes(low(entry.op)));
          const support = matching.find((entry) => entryPhaseMeets(entry, requiredPhase));
          if (!support) {
            const why = phaseReason(matching, requiredPhase);
            finding.reason = why
              ? `这一类（${category}）的写还不能证明「${claim.phrase}」：${why}`
              : `没有这一类（${category}）的已确认写记录`;
            findings.push(finding);
          } else {
            finding.supported = true;
          }
        }
        continue;
      }

      // 否定断言
      if (category === 'readonly') {
        const writes = writesInTurn(ledger, ledger?.__turn ?? null).filter((entry) => entry.status !== 'rejected' && entry.status !== 'superseded');
        if (writes.length) {
          finding.reason = '这一轮/本会话有写记录，不能说「全程只读」';
          findings.push(finding);
          continue;
        }
        if (!usableReads(ledger, ledger?.__turn ?? null).length) {
          finding.reason = '说「只读」前要有一次成功的只读查证';
          findings.push(finding);
        } else {
          finding.supported = true;
        }
        continue;
      }

      if (tokens.length) {
        const all = Array.isArray(ledger?.entries) ? ledger.entries : [];
        const writes = all.filter((entry) => entry.status !== 'rejected' && entry.status !== 'superseded'
          && tokens.some((token) => entryTouchesToken(entry, token)));
        if (writes.length) {
          const settledWrite = writes.find((entry) => entry.status === 'confirmed' || entry.status === 'partial');
          if (settledWrite) {
            finding.reason = `台账里对 ${tokens.join('、')} 有${settledWrite.status === 'partial' ? '部分成功' : '确认'}写记录，不能再说没有`;
            findings.push(finding);
            continue;
          }
          const latest = writes.reduce((a, b) => (b.at > a.at ? b : a));
          const reads = usableReads(ledger, ledger?.__turn ?? null)
            .filter((read) => read.at > latest.at
              && (tokens.some((token) => readMentionsToken(read, token)) || readTouchesTarget(latest, read)));
          if (!reads.length) {
            finding.reason = `对 ${tokens.join('、')} 有未确认的写记录，否定前要先做一次写后的同目标只读查证`;
            findings.push(finding);
          } else {
            finding.supported = true;
          }
          continue;
        }
        const reads = usableReads(ledger, ledger?.__turn ?? null)
          .filter((read) => tokens.some((token) => readMentionsToken(read, token)));
        if (!reads.length) {
          finding.reason = `否定 ${tokens.join('、')} 之前要有一次成功的、提到同一对象的只读查证`;
          findings.push(finding);
        } else {
          finding.supported = true;
        }
        continue;
      }

      const scopeTurn = ledger?.__turn ?? null;
      const turnWrites = writesInTurn(ledger, scopeTurn).filter((entry) => entry.status !== 'rejected' && entry.status !== 'superseded');
      // 只拿和这类否定断言冲突的写来判（OP_COMPAT 同正断言口径）：一条已确认的 save 不能把
      // 「未提交、未审核」判成假话（2026-12-28 f2f6 push 重跑 / create 答复都被这条误报过【自检】）。
      const compatible = OP_COMPAT[category] ?? [category];
      const writes = compatible.length
        ? turnWrites.filter((entry) => compatible.includes(low(entry.op)))
        : turnWrites;
      if (writes.length) {
        if (writes.some((entry) => entry.status === 'confirmed' || entry.status === 'partial')) {
          finding.reason = '这一轮/本会话已有确认/部分成功的写，不能再说「没有生成/没有保存」';
          findings.push(finding);
          continue;
        }
        const latest = writes.reduce((a, b) => (b.at > a.at ? b : a));
        const reads = usableReads(ledger, scopeTurn).filter((read) => readAfterEntry(latest, read));
        if (!reads.length) {
          finding.reason = '这一轮/本会话有写记录，不能在没读回时说「没有生成/没有保存」';
          findings.push(finding);
          continue;
        }
      }
      if (!usableReads(ledger, scopeTurn).length) {
        finding.reason = '否定断言前要有一次成功的只读查证（本轮没有）';
        findings.push(finding);
      } else {
        finding.supported = true;
      }
    }
  }
  return { findings, claims: allClaims };
}

/**
 * 检查一段候选答复/ask 文本里的效果断言。
 * @returns {{findings: Array<object>, claims: Array<object>}}
 */
export function checkEffectClaims(text, ledger, { turn } = {}) {
  const state = ledger && typeof ledger === 'object' ? { ...ledger, __turn: turnOf(turn) } : { entries: [], reads: [], __turn: turnOf(turn) };
  return findingsFor(text, state);
}

/* ------------------------------------------------------------------ 提示语 */

function describeFindings(findings) {
  const list = Array.isArray(findings) ? findings : [];
  return list.slice(0, 6).map((item) => `「${item.phrase}」${item.reason ? `：${item.reason}` : ''}`).join('；');
}

export function answerNudge(findings) {
  const detail = describeFindings(findings);
  return '（系统：上面这段答复里有效果断言，没有对应的只读读回证据。'
    + (detail ? `问题：${detail}。` : '')
    + '先别把话说完：立刻用只读动作查证（按单号查单 / 读回同一个表单字段 / 看本单据列表），'
    + '读到同一个对象或字段后再下结论。写工具成功只是「可能已保存」，不是生效证明；'
    + '否定断言（没有生成 / 查不到）也必须先有一次成功的只读查证，不许凭红条或读不到就推断。';
}

export function answerCorrection(findings) {
  const detail = describeFindings(findings);
  return `【自检】上面有 ${Array.isArray(findings) ? findings.length : 0} 处效果断言没有只读读回证据，请先核实再采信`
    + (detail ? `：${detail}` : '') + '。';
}

export function askNudge(findings, { hasBasis = false } = {}) {
  const detail = describeFindings(findings);
  const parts = ['（系统：这条 ask 里的效果断言还没有只读证据支撑，不能就这样问人。'];
  if (!hasBasis) {
    parts.push('带效果断言的 ask 必须在 basis 里写清查了什么、在哪看到什么（只读回执）。');
  }
  if (detail) parts.push(`问题：${detail}。`);
  parts.push('先做只读查证（按单号查单 / 读回同一个对象或字段 / 看本单据列表），'
    + '再在 basis 里写清依据；没有确认前不要问「没有生成怎么办」这类问题。）');
  return parts.join('');
}

export function ledgerBrief(ledger, { limit = 8 } = {}) {
  const entries = (Array.isArray(ledger?.entries) ? ledger.entries : [])
    .filter((entry) => entry && entry.status !== 'superseded')
    .slice(-Math.max(1, Number(limit) || 8));
  if (!entries.length) return '';
  const statusLabel = { confirmed: '已确认', uncertain: '待读回', partial: '部分成功', rejected: '被拒' };
  const lines = entries.map((entry) => {
    const time = new Date(entry.at).toISOString().slice(11, 19);
    const target = entry.target ?? {};
    const isFile = entry.tool === 'file' || target.kind === 'file';
    let where = '';
    if (target.kind === 'file' && target.id) where = `文件 ${target.id}`;
    else if (target.field) where = `表单 ${target.id || target.formId || '?'} 字段 ${target.field}`;
    else if (target.id) where = `${target.kind === 'bill' ? '单据' : '对象'} ${target.id}`;
    else if (entry.windowId) where = `窗口 ${entry.windowId}（对象未知）`;
    else if (entry.pid) where = `pid ${entry.pid}（对象未知）`;
    else where = '窗口 ?（对象未知）';
    const extra = entry.source === 'declared' ? '，脚本声明' : '';
    let label = statusLabel[entry.status] ?? entry.status;
    let cNote = '';
    if (!isFile && entry.profile) {
      const limit = reviewBudgetForEntry(entry, REVIEW_BUDGET);
      const attempts = readCountForEntry(ledger, entry, null);
      if (entry.status === 'confirmed') {
        label = entry.phase === 'effective' ? '已确认·生效' : '已落库·待生效';
      } else if (entry.status === 'partial') {
        label = '部分成功·待生效';
      } else if (entry.status === 'uncertain') {
        label = '待读回';
      }
      if (entry.status === 'rejected') {
        label = attempts > 0 ? '被拒·已查' : '被拒·待查';
      } else if (entry.phase !== 'effective') {
        const missing = Array.isArray(entry.missingScopes) && entry.missingScopes.length
          ? `，缺 ${entry.missingScopes.join('、')}` : '';
        cNote = `，清单 ${attempts}/${limit}${missing}`;
      }
    } else if (!isFile && (entry.status === 'uncertain' || entry.status === 'partial')) {
      const attempts = readCountForEntry(ledger, entry, null);
      if (attempts >= REVIEW_BUDGET) {
        label = entry.status === 'partial' ? '部分成功·未确认' : '未确认';
      } else {
        label = entry.status === 'partial' ? '部分成功·待读回' : '待读回';
      }
      cNote = `，复核 ${attempts}/${REVIEW_BUDGET}`;
    } else if (!isFile && entry.status === 'rejected') {
      const attempts = readCountForEntry(ledger, entry, null);
      label = attempts > 0 ? '被拒·已查' : '被拒·待查';
    } else if (isFile && entry.status === 'rejected') {
      label = '已失败';
    }
    return `- [${label}] ${entry.op} ${where}（${time}${extra}${cNote}）`;
  });
  const reads = (Array.isArray(ledger?.reads) ? ledger.reads : [])
    .filter((read) => read && read.usable)
    .slice(-3);
  const readLine = reads.length
    ? `最近只读检查：${reads.map((read) => `${read.tool}${read.action ? `.${read.action}` : ''}${Array.isArray(read.ids) && read.ids.length ? ` 读到 ${read.ids.slice(0, 2).join('、')}` : ''}${read.declared ? ` ${read.declared}` : ''}`).join('；')}`
    : '';
  return [
    LEDGER_MARKER,
    '下面是本会话由程序记下的写效果（模型改不掉）；写成功只代表「可能已保存」，标 [待读回] / [未确认] 的不能当已生效。',
    ...lines,
    readLine,
    `写后要在 ${REVIEW_BUDGET} 次按对象键读回内复核；复核不到标 [未确认]，不许当失败重试、不许当没发生、不许据此 ask。${SAVE_NOT_DONE_RULE}`,
    `被拒的写先只读查「前次是否生效 / 目标是否存在」才能重试或 ask（查无此单也算查过）；读回带对象身份，不用「当前行」。`,
    '断言效果前要读到同一个对象/字段；否定断言（没有生成/查不到）要先有一次本轮只读查证；ask 带这类断言时写 basis。',
  ].filter(Boolean).join('\n');
}
