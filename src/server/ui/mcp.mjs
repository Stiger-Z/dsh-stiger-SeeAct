/**
 * 界面里的「系统集成 → 自定义连接器」数据面与打码视图（2026-12-28 从 `src\server\ui-server.mjs` 拆出）。
 * 写盘走 `upsertServer`，返回永远经过 `publicServer` 打码；试连是真起进程 / 发请求。
 */
import { classifyMcpTool } from '../../core/policy.mjs';
import { hydrateServer } from '../../mcp/envs.mjs';
import { probeServer } from '../../mcp/host.mjs';
import { buildPreset, describeServer, maskServer, readServers, removeServer, upsertServer } from '../../mcp/servers.mjs';
import { json } from './http.mjs';

/**
 * 给界面看的一条 server：**不含任何凭据值**（env 只给键名），并附一行给人看的摘要。
 */
export function publicServer(spec) {
  const masked = maskServer(spec);
  return {
    name: masked.name,
    mode: masked.mode,
    enabled: masked.enabled,
    // B3：按需加载开着时界面要知道（那颗按钮是「改成按需 / 改回全量」）
    lazy: masked.lazy === true,
    transport: masked.transport,
    how: masked.transport === 'stdio' ? [masked.command, ...masked.args].join(' ') : masked.url,
    envKeys: Object.keys(spec.env ?? {}),
    note: masked.note ?? '',
    line: describeServer(spec),
  };
}

/** `KEY=VALUE` 多行 → 对象（界面里的环境变量框）。 */
export function parsePairs(text) {
  const out = {};
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at <= 0) throw new Error(`环境变量要写成 KEY=VALUE：${line}`);
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

/** 参数框 → 数组（支持 "带 空格"、'带 空格'）。 */
export function splitArgs(text) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let hit;
  while ((hit = re.exec(String(text ?? '')))) out.push(hit[1] ?? hit[2] ?? hit[3]);
  return out;
}

/**
 * 界面里的「系统集成 → 自定义连接器」（原「外部 MCP」）：列、加、删、试连、改只读/可写。
 *
 * 统一口径：**写盘走 `upsertServer`（同一份配置面），返回永远经过 `publicServer` 打码**；
 * 「试连」是真起进程/发请求（`probeServer`），因为它要证明的是「这台机器上现在连得上」。
 */
export async function handleMcp(res, action, body) {
  try {
    if (action === 'add') {
      let spec;
      let missing = [];
      if (body.preset) {
        const built = buildPreset(body.preset, process.env);
        spec = built.spec;
        missing = built.missing;
        if (body.name) spec.name = String(body.name).trim();
        if (body.mode) spec.mode = body.mode;
        // 预设读本机环境变量；界面上再补一份（客户不想去设系统环境变量时用）
        const extra = parsePairs(body.env);
        spec.env = { ...spec.env, ...extra };
        if (Object.keys(extra).length) missing = missing.filter((key) => spec.env[key]);
      } else {
        spec = {
          name: body.name,
          transport: body.transport || (body.url ? 'http' : 'stdio'),
          command: body.command,
          args: Array.isArray(body.args) ? body.args : splitArgs(body.args),
          url: body.url,
          env: parsePairs(body.env),
          mode: body.mode || 'read',
          note: body.note,
        };
      }
      const saved = upsertServer(spec);
      return json(res, 200, { ok: true, server: publicServer(saved), missing, line: describeServer(saved) });
    }

    if (action === 'remove') {
      if (!body.name) return json(res, 400, { ok: false, error: '要删哪个？（name）' });
      return json(res, 200, { ok: removeServer(body.name) });
    }

    const { servers } = readServers();
    const name = String(body.name ?? '').toLowerCase();
    const found = servers.find((item) => item.name.toLowerCase() === name);
    if (!found) return json(res, 404, { ok: false, error: `没有这个 server：${body.name}` });

    if (action === 'mode') {
      const saved = upsertServer({ ...found, mode: body.mode });
      return json(res, 200, { ok: true, server: publicServer(saved), line: describeServer(saved) });
    }

    // B3 · 按需加载开关：工具多的 server 只给模型两颗门（list_tools / call_tool），别每步都为整份清单付钱。
    if (action === 'lazy') {
      const saved = upsertServer({ ...found, lazy: body.lazy === undefined ? !found.lazy : body.lazy === true });
      return json(res, 200, { ok: true, server: publicServer(saved), line: describeServer(saved) });
    }

    if (action === 'test') {
      let target = found;
      try {
        // ERP 环境投影出来的 server 里密钥是占位符：试连前解开（解不开就明确报出来）
        target = hydrateServer(found);
      } catch (error) {
        return json(res, 200, { ok: false, name: found.name, error: String(error?.message ?? error), stderr: [] });
      }
      const result = await probeServer(target, { log: () => {} });
      const kindOf = (tool) => classifyMcpTool({ server: found.name, tool: tool.name }).kind;
      const read = result.tools.filter((tool) => kindOf(tool) === 'read').length;
      const write = result.tools.length - read;
      const exposed = found.mode === 'read' ? read : result.tools.length;
      const peer = result.info?.serverInfo ?? {};
      return json(res, 200, {
        ok: !result.error,
        name: found.name,
        mode: found.mode,
        peer: peer.name ? `${peer.name} ${peer.version ?? ''}`.trim() : '',
        tools: result.tools.length,
        read,
        write,
        exposed,
        hidden: result.tools.length - exposed,
        toolNames: result.tools.map((tool) => `${tool.name}${found.mode === 'read' && kindOf(tool) !== 'read' ? '（不暴露）' : ''}`),
        error: result.error ?? '',
        stderr: (result.stderr ?? []).slice(-4),
      });
    }

    return json(res, 404, { ok: false, error: `不认识的 MCP 操作：${action}` });
  } catch (error) {
    return json(res, 400, { ok: false, error: String(error?.message ?? error) });
  }
}
