/**
 * host.mjs —— 通用 MCP 客户端（0.23.0 · D）：把外部 MCP server（ERP / 金蝶云星空等）的工具接进见行自己的 agent。
 *
 * 和 `client.mjs` 的分工，别混：
 *   · `client.mjs` 是**插件连见行自己的 server**（本机、锁 + Bearer、专有方法），只服务 see/act/browser；
 *   · 本文件是**见行连别人的 MCP server**（标准 MCP 协议），用来接 ERP、数据库、内部系统。
 *
 * 两条 transport：
 *   · `stdio`：spawn 一个命令（`uvx kingdee-k3cloud-mcp` / `node xxx.mjs`），MCP 规范的行分隔 JSON-RPC；
 *   · `http`：MCP streamable HTTP（POST JSON-RPC，回 `application/json` 或 `text/event-stream`），带 `Mcp-Session-Id`。
 *
 * 三条规矩：
 *   1. **默认只读**：`mode: "read"` 的 server，写类工具在 `loadMcpTools()` 就被滤掉，模型**根本看不到**；
 *   2. **不污染别人的进程**：dispose 先 `stdin.end()` 让它自己退，等不到才 kill —— 不留孤儿；
 *   3. **永不把凭据写进回执/trace**：错误信息里禁掉 env 值（`redact()`），调用方要展示时走 `maskServer()`。
 */
import { spawn } from 'node:child_process';

import { classifyMcpTool } from '../core/policy.mjs';
import { maskServer, redactArgs } from './servers.mjs';

export const MCP_TOOL_PREFIX = 'mcp__';
/**
 * 按需加载（B3 · 2026-12-14）只给模型两颗门工具：先问有哪些、再挑一个调。
 * 名字带下划线是有意的 —— `parseToolName()` 只按 `__` 切，工具名里带下划线不会切错。
 */
export const LAZY_LIST_TOOL = 'list_tools';
export const LAZY_CALL_TOOL = 'call_tool';
const PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_TIMEOUT_MS = 180_000;
const STDERR_TAIL = 20;

/** 工具名 → 归一名（server 名和工具名里只留安全字符）。 */
export function toolNameFor(server, tool) {
  return `${MCP_TOOL_PREFIX}${String(server).replace(/[^\w-]+/g, '_')}__${String(tool).replace(/[^\w.-]+/g, '_')}`;
}

/** `mcp__kingdee__query_bill` → `{server:'kingdee', tool:'query_bill'}`；不是这个名字返回 null。 */
export function parseToolName(name) {
  const text = String(name ?? '');
  if (!text.startsWith(MCP_TOOL_PREFIX)) return null;
  const rest = text.slice(MCP_TOOL_PREFIX.length);
  const at = rest.indexOf('__');
  if (at <= 0 || at >= rest.length - 2) return null;
  return { server: rest.slice(0, at), tool: rest.slice(at + 2) };
}

/** 回执里不该出现凭据：把 env 值挨个抹掉（长的先抹，免得抹一半）。 */
function redact(text, spec) {
  let out = String(text ?? '');
  const secrets = Object.values(spec?.env ?? {}).concat(Object.values(spec?.headers ?? {}))
    .filter((value) => typeof value === 'string' && value.length >= 6)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) out = out.split(secret).join('***');
  return out;
}

function clampTimeout(spec) {
  const fromEnv = Number(process.env.SEEACT_MCP_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return Number.isFinite(spec?.timeoutMs) ? spec.timeoutMs : DEFAULT_TIMEOUT_MS;
}

/* ------------------------------------------------------------------ stdio */

function createStdioTransport(spec, { log = () => {} } = {}) {
  const child = spawn(spec.command, spec.args ?? [], {
    env: { ...process.env, ...(spec.env ?? {}) },
    cwd: spec.cwd || undefined,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const listeners = new Set();
  const errors = [];
  let tail = [];
  let exitCode = null;
  let buf = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    for (;;) {
      const at = buf.indexOf('\n');
      if (at < 0) break;
      const line = buf.slice(0, at).replace(/\r$/, '').trim();
      buf = buf.slice(at + 1);
      if (!line) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        // 有的 server 会往 stdout 打日志；不能当协议错误炸掉，留进 stderr 尾巴里排障。
        tail = [...tail, line.slice(0, 300)].slice(-STDERR_TAIL);
        log(`stdout 非协议行：${line.slice(0, 200)}`);
        continue;
      }
      for (const listener of listeners) {
        try {
          listener(frame);
        } catch (error) {
          log(`处理响应出错：${error?.message ?? error}`);
        }
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      const text = line.trim();
      if (!text) continue;
      tail = [...tail, text.slice(0, 300)].slice(-STDERR_TAIL);
      log(`server: ${text.slice(0, 200)}`);
    }
  });
  child.once('error', (error) => {
    const message = `MCP server 起不来：${error?.message ?? error}`;
    errors.push(message);
    tail = [...tail, message].slice(-STDERR_TAIL);
    // 关键：spawn 失败时不会再有 'exit'，必须在这里把挂起的请求结掉 —— 否则调用方永远等下去。
    for (const listener of listeners) {
      try {
        listener({ __exit: true, code: -1, message });
      } catch {
        /* */
      }
    }
  });
  child.once('exit', (code) => {
    exitCode = code;
    for (const listener of listeners) {
      try {
        listener({ __exit: true, code });
      } catch {
        /* */
      }
    }
  });

  return {
    kind: 'stdio',
    send(frame) {
      if (exitCode !== null) throw new Error(`MCP server 已退出（exit ${exitCode}）`);
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get exitCode() {
      return exitCode;
    },
    /** 子进程的 stderr 尾巴（出错时贴给用户，别让他们猜）。 */
    stderrTail: () => tail.slice(-8),
    async dispose({ graceMs = 1500 } = {}) {
      const waitExit = (ms) => new Promise((resolve) => {
        if (child.exitCode !== null) return resolve(true);
        const timer = setTimeout(() => resolve(false), ms);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      try {
        child.stdin.end();
      } catch {
        /* */
      }
      let dead = await waitExit(graceMs);
      if (!dead) {
        try {
          child.kill('SIGTERM');
        } catch {
          /* */
        }
        dead = await waitExit(800);
      }
      // 0.88.1（2026-11-21）：跟 `ps-bridge` 的 0.79.1 同一个病 —— 子进程杀了，但这根 ChildProcess 的
      // 进程/管道句柄还攥着宿主。之后 `process.exit()` 会卡在 Windows 的内核收尾里：`Get-Process` 说
      // 不存在、`Get-CimInstance` 还能查到，`taskkill /F` 回「没有运行实例」，只能重启清。
      // 这里 unref + destroy 三条 stdio，别把僵尸句柄留给调用方。
      try {
        child.unref();
      } catch {
        /* 已经退了 */
      }
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        try {
          stream?.destroy?.();
        } catch {
          /* 已经关了 */
        }
      }
    },
  };
}

/* ------------------------------------------------------------------- http */

function postJsonRpc(spec, body, { sessionId, timeoutMs, signal } = {}) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(spec.headers ?? {}),
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`MCP HTTP 超时（${timeoutMs} ms）`)), timeoutMs);
    if (signal) signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
    fetch(spec.url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal })
      .then(async (res) => {
        const nextSession = res.headers.get('mcp-session-id') ?? undefined;
        const type = String(res.headers.get('content-type') ?? '');
        const raw = await res.text();
        if (!res.ok) {
          const error = new Error(`HTTP ${res.status}：${raw.slice(0, 200)}`);
          error.statusCode = res.status;
          // 企业知识服务端把业务错误放在 JSON-RPC error.data 里（code / message / candidates）。
          // 保留原来的错误文本给已有调用方，同时把结构挂出来，客户端不必再解析 message 字符串。
          try {
            const parsed = JSON.parse(raw);
            if (parsed?.error && typeof parsed.error === 'object') error.rpcError = parsed.error;
          } catch {
            /* 不是 JSON 的 HTTP 错误保持原样 */
          }
          throw error;
        }
        // Streamable HTTP：通知 / 客户端回包按规范回 202 / 204 且没有 body（合法的"没有回复"）。
        // 只对通知（没有 id）放行；带 id 的请求收到空应答仍按协议错误立即报，别拖到超时。
        if (!raw.trim() && (res.status === 202 || res.status === 204)) {
          if (!Object.prototype.hasOwnProperty.call(body, 'id')) return resolve({ frame: null, sessionId: nextSession });
          throw new Error(`响应不是 JSON：HTTP ${res.status} 空 body`);
        }
        if (type.includes('text/event-stream')) {
          // SSE：取最后一条带 result/error 的 data 行
          let found = null;
          for (const line of raw.split(/\r?\n/)) {
            const text = line.startsWith('data:') ? line.slice(5).trim() : '';
            if (!text) continue;
            try {
              const frame = JSON.parse(text);
              if (frame?.result !== undefined || frame?.error !== undefined) found = frame;
            } catch {
              /* 片段不是完整 JSON，跳过 */
            }
          }
          if (!found) throw new Error('SSE 响应里没有 JSON-RPC 结果');
          return resolve({ frame: found, sessionId: nextSession });
        }
        let frame;
        try {
          frame = JSON.parse(raw);
        } catch {
          throw new Error(`响应不是 JSON：${raw.slice(0, 200)}`);
        }
        resolve({ frame, sessionId: nextSession });
      })
      .catch((error) => reject(error?.message ? error : new Error(String(error))))
      .finally(() => clearTimeout(timer));
  });
}

function createHttpTransport(spec, { log = () => {} } = {}) {
  const listeners = new Set();
  let sessionId;
  return {
    kind: 'http',
    get sessionId() {
      return sessionId;
    },
    async send(frame) {
      const { frame: reply, sessionId: next } = await postJsonRpc(spec, frame, { sessionId, timeoutMs: clampTimeout(spec) });
      if (next) sessionId = next;
      if (reply) for (const listener of listeners) listener(reply);
    },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stderrTail: () => [],
    async dispose() {
      /* 无独立进程，连接随请求结束 */
    },
  };
}

/* ---------------------------------------------------------------- session */

/**
 * 建一条会话（还没连）。
 * @param {object} spec normalizeServer() 的结果
 * @param {{log?:Function}} [options]
 */
export function createSession(spec, { log = () => {} } = {}) {
  const state = { transport: null, ready: null, tools: null, nextId: 1, pending: new Map(), closed: false };

  function transport() {
    if (state.transport) return state.transport;
    state.transport = spec.transport === 'http' ? createHttpTransport(spec, { log }) : createStdioTransport(spec, { log });
    state.transport.onMessage((frame) => {
      if (frame?.__exit) {
        for (const { reject } of state.pending.values()) {
          reject(new Error(frame.message ? `${frame.message}（exit ${frame.code}）` : `MCP server 退出了（exit ${frame.code}）`));
        }
        state.pending.clear();
        return;
      }
      const key = frame?.id;
      if (key === undefined || key === null) return;
      const waiter = state.pending.get(String(key));
      if (!waiter) return;
      state.pending.delete(String(key));
      if (frame.error) {
        waiter.reject(Object.assign(new Error(String(frame.error.message ?? 'MCP 协议错误')), { rpcError: frame.error }));
        return;
      }
      waiter.resolve(frame.result ?? null);
    });
    return state.transport;
  }

  function request(method, params, { timeoutMs = clampTimeout(spec) } = {}) {
    const port = transport();
    const id = state.nextId++;
    const frame = { jsonrpc: '2.0', id, method, params: params ?? {} };
    return new Promise((resolve, reject) => {
      const key = String(id);
      const timer = setTimeout(() => {
        state.pending.delete(key);
        reject(new Error(`MCP 调用超时（${method} · ${timeoutMs} ms）`));
      }, timeoutMs);
      timer.unref?.();
      state.pending.set(key, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      Promise.resolve()
        .then(() => port.send(frame))
        .catch((error) => {
          state.pending.delete(key);
          clearTimeout(timer);
          reject(error);
        });
    });
  }

  function notify(method, params) {
    const frame = { jsonrpc: '2.0', method, params: params ?? {} };
    Promise.resolve()
      .then(() => transport().send(frame))
      .catch((error) => log(`通知发不出去（${method}）：${error?.message ?? error}`));
  }

  async function ensure() {
    if (state.closed) throw new Error('会话已关闭');
    if (!state.ready) {
      state.ready = (async () => {
        const info = await request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'seeact', version: '0.23.0' },
        });
        notify('notifications/initialized', {});
        return info;
      })().catch((error) => {
        state.ready = null;
        throw error;
      });
    }
    return state.ready;
  }

  async function listTools() {
    const info = await ensure();
    const result = await request('tools/list', {});
    const tools = (Array.isArray(result?.tools) ? result.tools : []).map((tool) => ({
      name: String(tool?.name ?? ''),
      description: String(tool?.description ?? ''),
      inputSchema: tool?.inputSchema && typeof tool.inputSchema === 'object'
        ? { type: 'object', ...tool.inputSchema, properties: tool.inputSchema.properties ?? {} }
        : { type: 'object', properties: {} },
      kind: classifyMcpTool({
        server: spec.name,
        tool: String(tool?.name ?? ''),
        // 0.76.0：连接器会带 MCP 标准的 `annotations.readOnlyHint`（操作名靠人起，名字正则猜不准读写）。
        readOnlyHint: typeof tool?.annotations?.readOnlyHint === 'boolean' ? tool.annotations.readOnlyHint : undefined,
      }).kind,
    }));
    state.tools = tools;
    return { info, tools };
  }

  async function callTool(name, args = {}) {
    await ensure();
    const result = await request('tools/call', { name, arguments: args ?? {} });
    const parts = [];
    for (const item of Array.isArray(result?.content) ? result.content : []) {
      if (item?.type === 'text') parts.push(String(item.text ?? ''));
      else if (item?.type === 'image') parts.push('[图片内容已省略：模型看不了图]');
      else if (item?.type === 'resource') parts.push(`[资源 ${item?.resource?.uri ?? ''}]`);
      else parts.push(JSON.stringify(item).slice(0, 400));
    }
    // structuredContent 与 text 常常是同一份数据（金蝶的 query_bill 就是）：有文本就别再贴一遍。
    if (!parts.length && result?.structuredContent !== undefined) {
      parts.push(JSON.stringify(result.structuredContent).slice(0, 20_000));
    }
    const text = redact(parts.join('\n').trim() || '(没有返回内容)', spec);
    return { ok: result?.isError !== true, text, raw: result };
  }

  async function dispose() {
    state.closed = true;
    const port = state.transport;
    state.transport = null;
    state.ready = null;
    for (const { reject } of state.pending.values()) reject(new Error('会话已关闭'));
    state.pending.clear();
    if (port) await port.dispose().catch(() => {});
  }

  return {
    spec,
    ensure,
    listTools,
    callTool,
    dispose,
    // 0.76.0：按 server 自己报的那份工具（含 annotations.readOnlyHint）回它的读写类别 ——
    // 调用时用它判只读闸，免得「装载时按声明、调用时按名字」两套口径打架。
    kindOf: (tool) => (state.tools ?? []).find((item) => item.name === String(tool ?? ''))?.kind ?? '',
    stderrTail: () => state.transport?.stderrTail?.() ?? [],
  };
}

/**
 * 一次性描述一条 server（`seeact mcp test <name>` 用）：连上、列工具、断开。
 * @returns {Promise<{server:object, info:object|null, tools:Array, error?:string, stderr?:string[]}>}
 */
export async function probeServer(spec, { log = () => {} } = {}) {
  const session = createSession(spec, { log });
  try {
    const { info, tools } = await session.listTools();
    return { server: spec, info, tools };
  } catch (error) {
    return { server: spec, info: null, tools: [], error: String(error?.message ?? error), stderr: session.stderrTail() };
  } finally {
    await session.dispose();
  }
}

/**
 * 按需加载的门面（B3 · `servers.json` 里 `lazy: true` 的 server 走这条）。
 *
 * 动机：金蝶那类 server 动辄几十个工具，全量塞进 `tools[]` 的话每一步都要为这份清单付钱，
 * 而一轮里真用到的常常只有一两个。改成只暴露两颗门工具：
 *   · `list_tools {query?}` —— 报有哪些工具（带一句说明，问到具体一两个时连参数一起给）；
 *   · `call_tool {tool, args}` —— 调其中一个。
 *
 * 三条不能丢的语义：
 *   1. **只读闸还在**：`mode: 'read'` 时 `callTool()` 自己拦写工具（判断用真会话的 `kindOf`，不靠名字猜）；
 *   2. **审批闸还在**：`kindOf(tool, args)` 把门工具的类别**透传成里面那个真工具的类别**，
 *      上层 `classifyMcpTool()` 因此照旧给写操作要审批（`tools.mjs` 里传 args 就是为了这个）；
 *   3. **不额外连一次**：真工具名单在第一次 `listTools()` 时取，之后缓存。
 *
 * @param {object} spec    已归一的 server 配置（`lazy: true`）
 * @param {object} session `createSession()` 造的真会话
 */
export function lazySession(spec, session) {
  let cache = null;

  async function innerTools() {
    if (!cache) cache = (await session.listTools()).tools;
    return cache;
  }

  function paramNames(schema) {
    const props = schema?.properties ?? {};
    const names = Object.keys(props);
    if (!names.length) return '';
    return names.join(', ');
  }

  async function callTool(name, args = {}) {
    const all = await innerTools();
    if (name === LAZY_LIST_TOOL) {
      const query = String(args?.query ?? '').trim().toLowerCase();
      const hits = query
        ? all.filter((tool) => `${tool.name} ${tool.description}`.toLowerCase().includes(query))
        : all;
      const readCount = all.filter((tool) => tool.kind === 'read').length;
      const head = `「${spec.name}」有 ${all.length} 个工具（读 ${readCount} / 写 ${all.length - readCount}）。`
        + `${query ? `按「${args.query}」筛出 ${hits.length} 个。` : ''}`
        + `调其中一个：call_tool {tool:"<工具名>", args:{…}}。`;
      if (!hits.length) {
        return { ok: true, text: `${head}\n没有匹配的工具 —— 换个词，或去掉 query 看全量。` };
      }
      const detail = query && hits.length <= 6;
      const lines = hits.slice(0, 40).map((tool) => {
        const kind = tool.kind === 'write' ? '写' : '读';
        const params = paramNames(tool.inputSchema);
        const one = `- ${tool.name}（${kind}）${tool.description ? ` — ${tool.description.slice(0, 120)}` : ''}`
          + `${params ? `\n    参数：${params}` : ''}`;
        if (!detail) return one;
        const schema = JSON.stringify(tool.inputSchema ?? {});
        return `${one}\n    参数定义：${schema.length > 900 ? `${schema.slice(0, 900)}…` : schema}`;
      });
      const tail = hits.length > 40 ? `\n…… 还有 ${hits.length - 40} 个没列（用 query 收窄）。` : '';
      const readonly = spec.mode === 'read' ? '\n（只读接入：写类工具就算用 call_tool 也叫不动。）' : '';
      return { ok: true, text: `${head}\n${lines.join('\n')}${tail}${readonly}` };
    }

    if (name === LAZY_CALL_TOOL) {
      const inner = String(args?.tool ?? '').trim();
      if (!inner) {
        return { ok: false, text: `call_tool 要写清调哪个工具：{tool:"<工具名>", args:{…}}（先 list_tools 看有哪些）。` };
      }
      const found = all.find((tool) => tool.name === inner);
      if (!found) {
        return {
          ok: false,
          text: `「${spec.name}」没有叫 ${inner} 的工具 —— 先调 list_tools 看它的工具名（别自己拼名字）。`,
        };
      }
      if (spec.mode === 'read' && found.kind !== 'read') {
        return {
          ok: false,
          text: `「${spec.name}」是**只读**接入，${inner} 属写操作，**没有执行**。要改数据，得让人把该 server 的 mode 改成 write 并重启会话。`,
        };
      }
      const innerArgs = args?.args && typeof args.args === 'object' && !Array.isArray(args.args) ? args.args : {};
      return session.callTool(inner, innerArgs);
    }

    return { ok: false, text: `「${spec.name}」是按需加载的，只有 list_tools / call_tool 两颗工具（收到的是 ${name}）。` };
  }

  return {
    spec,
    lazy: true,
    ensure: () => session.ensure(),
    availableCount: async () => (await innerTools()).length,
    async listTools() {
      const info = await session.ensure();
      await innerTools();
      return {
        info,
        tools: [
          {
            name: LAZY_LIST_TOOL,
            kind: 'read',
            description: `[${spec.name}] 按需接入：先看这个 server 上有哪些工具（可带 query 过滤；问到具体工具时连参数一起给）`,
            inputSchema: {
              type: 'object',
              properties: { query: { type: 'string', description: '按名字 / 说明筛，如 "bill"；不给就列全部' } },
            },
          },
          {
            name: LAZY_CALL_TOOL,
            kind: 'read',
            description: `[${spec.name}] 按需接入：调这个 server 上的一个工具（先 list_tools 拿工具名与参数）`,
            inputSchema: {
              type: 'object',
              properties: {
                tool: { type: 'string', description: 'list_tools 里看到的工具名（不带 server 前缀）' },
                args: { type: 'object', description: '那个工具自己的参数' },
              },
              required: ['tool'],
            },
          },
        ],
      };
    },
    callTool,
    dispose: () => session.dispose(),
    // 门工具的类别透传成里面那个真工具的类别；不知道就空着（上层按名字正则兜底）。
    kindOf: (tool, args) => {
      if (tool === LAZY_LIST_TOOL) return 'read';
      if (tool === LAZY_CALL_TOOL) return cache ? (cache.find((item) => item.name === String(args?.tool ?? '').trim())?.kind ?? '') : '';
      return typeof session.kindOf === 'function' ? session.kindOf(tool) : '';
    },
    stderrTail: () => (typeof session.stderrTail === 'function' ? session.stderrTail() : []),
  };
}

/**
 * 把配置里的 server 全部连上，折成「模型能调的工具」。
 *
 * 只读 server 的写工具在这里被**过滤掉**（模型看不到，也就不会去调）；`errors` 里带坏条目与连不上的原因。
 * `lazy: true` 的 server 走 `lazySession()`，只贡献两颗门工具（工具名与参数由模型自己问）。
 *
 * @param {{servers:object[], errors?:Array, file?:string}} config readServers() 的结果
 * @param {{log?:Function, only?:string[]}} [options]
 * @returns {Promise<{tools:Array, sessions:Map<string,object>, summaries:Array}>}
 */
export async function loadMcpTools(config, { log = () => {}, only = null } = {}) {
  const tools = [];
  const sessions = new Map();
  const summaries = [];
  const wanted = only ? new Set(only.map((name) => String(name).toLowerCase())) : null;

  for (const spec of config?.servers ?? []) {
    if (!spec.enabled) {
      summaries.push({ name: spec.name, ok: true, skipped: '停用', tools: 0 });
      continue;
    }
    if (wanted && !wanted.has(spec.name.toLowerCase())) continue;
    const session = createSession(spec, { log });
    try {
      // 按需加载：换成「只回两颗门工具」的门面，调用时再按工具名转发给真会话。
      const eff = spec.lazy ? lazySession(spec, session) : session;
      const { tools: list } = await eff.listTools();
      sessions.set(spec.name, eff);
      let exposed = 0;
      for (const tool of list) {
        if (!tool.name) continue;
        if (spec.mode === 'read' && tool.kind !== 'read') continue;
        exposed += 1;
        // 只放**模型该看见**的三项。这里曾经多挂一个 `mcp: {server, tool, kind, mode}` 当内部标注，
        // 结果整条定义随 tools[] 发到上游：智谱 GLM 把它当 MCP 工具规范校验，要求 `mcp.server_label`
        // 非空，整轮 400（2026-11-24 现场 `tools[11].mcp.server_label:不得为空白`）。
        // 派发只认名字（`parseToolName`），要看 server/tool/mode 从 `spec` 和 `mcpSpecs` 拿，不需要这个字段。
        tools.push({
          type: 'function',
          function: {
            name: toolNameFor(spec.name, tool.name),
            description: `[${spec.name}] ${tool.description || tool.name}`.slice(0, 900),
            parameters: tool.inputSchema,
          },
        });
      }
      summaries.push({
        name: spec.name,
        ok: true,
        tools: exposed,
        hidden: list.length - exposed,
        lazy: spec.lazy === true,
        available: spec.lazy ? await eff.availableCount?.() ?? 0 : list.length,
      });
    } catch (error) {
      await session.dispose().catch(() => {});
      summaries.push({
        name: spec.name,
        ok: false,
        tools: 0,
        error: redact(String(error?.message ?? error), spec),
        stderr: session.stderrTail().map((line) => redact(line, spec)),
      });
    }
  }
  return { tools, sessions, summaries };
}

export { maskServer, redactArgs };
