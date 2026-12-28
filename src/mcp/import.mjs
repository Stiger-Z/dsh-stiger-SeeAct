/**
 * import.mjs —— 从别的 AI 编程工具的配置里**搬** MCP 接入（B3 · 2026-12-14）。
 *
 * 为什么要这一个：客户机上常常已经配好了 Claude Code / Codex / Cursor 的 MCP server（金蝶、内部系统都在里面），
 * 让人照着抄一遍命令 + 环境变量最容易抄错（少一个 `--arg`、环境变量写错一个字符就连不上）。所以给两条：
 *   · `seeact mcp import <文件>` —— 读它们那份配置，逐条搬进来（**先 dry-run 打印要写什么**，加 `--yes` 才落盘）；
 *   · 界面上「系统集成」里那份 MCP 列表照旧能用（搬进来的条目跟手写的完全一样）。
 *
 * 三种来路，认得出就搬、认不出就说清哪一行没认：
 *   ① Claude Code / Cursor / 大多数工具：JSON `{ "mcpServers": { "<名字>": {...} } }`
 *   ② Codex：TOML `[mcp_servers.<名字>]`（`command` / `args` / `env` / `url`）
 *   ③ 见行自己的 `servers.json`：`{ "servers": [...] }`（换机器 / 备份还原用）
 *
 * 口径三条：
 *   · **不猜**：命令、参数、环境变量照原样搬，一个字节都不加工；
 *   · **不进来就报错**：名字不合法的（`server 名只许字母开头…`）跳过并点名，不静默丢；
 *   · **默认只搬只读**：搬进来的条目 `mode: 'read'`（跟手写一致），要写由人显式改。
 */

import { readFileSync } from 'node:fs';

import { normalizeServer } from './servers.mjs';

/** 三条来路的名字（CLI 提示与测试共用）。 */
export const IMPORT_FORMATS = Object.freeze({
  claude: 'Claude Code / Cursor（JSON：mcpServers）',
  codex: 'Codex（TOML：[mcp_servers.<名字>]）',
  seeact: '见行自己（JSON：servers[]）',
});

/** 认一份文本是什么来路；认不出回 `''`。 */
export function detectFormat(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  if (/^\s*\[mcp_servers\./m.test(raw) || /^\s*\[mcp_servers\]/m.test(raw)) return 'codex';
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object') {
      if (Array.isArray(data.servers)) return 'seeact';
      if (data.mcpServers && typeof data.mcpServers === 'object') return 'claude';
      // 有的工具把 MCP 挂在 `mcp.servers` 下（VSCode 系）
      if (data.mcp?.servers && typeof data.mcp.servers === 'object') return 'claude';
    }
  } catch {
    // 落到下面：JSON 坏了但像 TOML 的已经先认过了
  }
  return '';
}

/** TOML 的极简读法：只认 `[mcp_servers.<名字>]` 段里的 `key = value`（字符串 / 字符串数组 / 内联表都认）。 */
export function parseCodexToml(text) {
  const servers = {};
  const lines = String(text ?? '').split(/\r?\n/);
  let current = null;
  let bucket = null;   // 'env' / null —— 子表 `[mcp_servers.x.env]`
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const table = trimmed.match(/^\[([^\]]+)\]\s*$/);
    if (table) {
      const path = table[1].trim().split('.').map((part) => part.trim().replace(/^["']|["']$/g, ''));
      if (path[0] === 'mcp_servers' && path.length >= 2) {
        current = path[1];
        bucket = path[2] === 'env' ? 'env' : null;
        if (!servers[current]) servers[current] = { name: current };
      } else {
        current = null;
        bucket = null;
      }
      continue;
    }
    if (!current) continue;
    const pair = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!pair) continue;
    const key = pair[1];
    const value = parseTomlValue(pair[2]);
    if (bucket === 'env') {
      servers[current].env = { ...(servers[current].env ?? {}), [key]: String(value ?? '') };
      continue;
    }
    if (key === 'env' && value && typeof value === 'object' && !Array.isArray(value)) {
      servers[current].env = { ...(servers[current].env ?? {}), ...value };
      continue;
    }
    if (key === 'headers' && value && typeof value === 'object' && !Array.isArray(value)) {
      servers[current].headers = { ...(servers[current].headers ?? {}), ...value };
      continue;
    }
    servers[current][key] = value;
  }
  return servers;
}

/** TOML 值：`"x"` / `['a','b']` / `{ K = "V" }` / 布尔 / 数字。认不出就原样回字符串。 */
function parseTomlValue(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner).map((item) => unquote(item.trim()));
  }
  if (raw.startsWith('{') && raw.endsWith('}')) {
    const out = {};
    for (const item of splitTopLevel(raw.slice(1, -1))) {
      const at = item.indexOf('=');
      if (at <= 0) continue;
      out[unquote(item.slice(0, at).trim())] = unquote(item.slice(at + 1).trim());
    }
    return out;
  }
  return unquote(raw);
}

/** 按逗号切，但别切进引号里。 */
function splitTopLevel(text) {
  const out = [];
  let buf = '';
  let quote = '';
  for (const ch of String(text ?? '')) {
    if (quote) {
      if (ch === quote) quote = '';
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === ',') {
      out.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf);
  return out;
}

function unquote(text) {
  const raw = String(text ?? '').trim();
  if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
    return raw.slice(1, -1);
  }
  return raw;
}

/**
 * 把一份配置文本折成**能直接 upsert 的 server 条目**。
 *
 * @param {string} text
 * @param {{format?:string}} [options] 不给 format 就自己认
 * @returns {{format:string, items:Array<object>, skipped:Array<{name:string,error:string}>}}
 */
export function parseImport(text, { format = '' } = {}) {
  const kind = String(format ?? '').trim().toLowerCase() || detectFormat(text);
  if (!kind) {
    throw new Error('认不出这份配置是什么来路（认 Claude Code / Cursor 的 mcpServers、Codex 的 [mcp_servers.x]、见行的 servers[]）');
  }
  const items = [];
  const skipped = [];

  const push = (name, raw) => {
    const source = { ...raw };
    if (source.args !== undefined && !Array.isArray(source.args)) source.args = [String(source.args)];
    if (source.args) source.args = source.args.map((arg) => String(arg));
    if (source.command !== undefined) source.command = String(source.command);
    if (source.url !== undefined) source.url = String(source.url);
    try {
      // 搬进来的条目默认只读：跟 `mcp add` 手写一条的口径一样，别让「顺手搬一份」等于顺手开了写权限。
      const spec = normalizeServer({ ...source, name, mode: source.mode ?? 'read' });
      items.push(spec);
    } catch (error) {
      skipped.push({ name: String(name), error: String(error?.message ?? error) });
    }
  };

  if (kind === 'seeact') {
    const data = JSON.parse(text);
    for (const raw of Array.isArray(data?.servers) ? data.servers : []) {
      if (!raw || typeof raw !== 'object') continue;
      const { name, ...rest } = raw;
      push(String(name ?? '').trim(), rest);
    }
    return { format: kind, items, skipped };
  }

  if (kind === 'claude') {
    const data = JSON.parse(text);
    const table = data?.mcpServers ?? data?.mcp?.servers ?? {};
    for (const [name, raw] of Object.entries(table)) {
      if (!raw || typeof raw !== 'object') continue;
      push(name, raw);
    }
    return { format: kind, items, skipped };
  }

  if (kind === 'codex') {
    const table = parseCodexToml(text);
    for (const [name, raw] of Object.entries(table)) push(name, raw);
    return { format: kind, items, skipped };
  }

  throw new Error(`不认识的来路：${kind}`);
}

/** 读文件 + 解析（CLI 那一层不自己拼逻辑，一次读错就报清是文件问题还是内容问题）。 */
export function readImportFile(file, { format = '' } = {}) {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`读不了 ${file}：${error?.message ?? error}`);
  }
  return parseImport(text, { format });
}
