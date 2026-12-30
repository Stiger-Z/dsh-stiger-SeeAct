/**
 * rpc.mjs —— MCP stdio 传输层与生命周期（0.19.0 独立执行端，S2 的第一步）。
 *
 * 只做四件事，**业务一律不进这里**（tools / prompts / resources 的语义在 `src\mcp\server.mjs`，用 methods 表注入）：
 *   ① 分帧：stdin 每行一条 JSON-RPC 2.0；stdout **只许**协议帧，日志一律 stderr（一条误打的 console.log
 *      就能让客户端解析失败 —— 台架把这条钉成断言）；
 *   ② 生命周期：legacy（`initialize` → `notifications/initialized` → 受理）与 modern（`server/discover`，
 *      per-request `_meta` 声明版本，不要求握手）；
 *   ③ 错误码：JSON-RPC 标准码 + MCP 的 -32002（未初始化）/ -32022（版本不支持）；
 *   ④ 并发：所有请求串行（桌面只有一个输入源，UIA 后端也是单进程），队列深度超限回 BUSY；单请求超时。
 *
 * 口径与键名不是猜的：DSH 的 MCP 客户端（`dsh-mcp-client`）用的就是 `@modelcontextprotocol/client` 2.0.0，
 * 2026-11-12 从本机那个包（`00、DSH助手\temp\profile-resolve-test\v4\node_modules`）里核过：
 *   - `_meta` 键：`io.modelcontextprotocol/{protocolVersion,clientInfo,clientCapabilities,serverInfo}`；
 *   - modern 起始版本 `2026-07-28`（版本串按 ISO 日期字典序比较，够用）；
 *   - `server/discover` 的结果字段是 `supportedVersions`（**不是** `supportedProtocolVersions`），
 *     `serverInfo` 从结果体挪到了 `_meta['io.modelcontextprotocol/serverInfo']`（spec PR #3002）；
 *   - modern 的列表/发现结果是「可缓存结果」：`ttlMs` + `cacheScope` + `resultType` —— 缺了 zod 校验会红，
 *     所以 `eraResult()` 在 modern 档统一补上（ttlMs 0 = 实时数据不缓存）；
 *   - 版本不认识的错误码是 **-32022**，`data: { requested, supported }`。
 * 设计文档 `docs\独立执行端-MCP-设计.md` §3.2 里「回 supportedProtocolVersions」那句按实测更正（见 §3.2 注）。
 *
 * 为什么不用 SDK：① 独立端「装完就能跑」，不新增依赖；② 协议面只有 9 个请求 + 2 个通知，
 * 自己实现约 300 行且**协议漂移的改动面只有一个文件**（设计文档 §3.2 同意这个取舍）。
 */
import { createInterface } from 'node:readline';

/** 服务器身份（initialize / discover 回给客户端）。 */
export const SERVER_NAME = 'dsh-stiger-SeeAct';

/** JSON-RPC 2.0 标准错误码 + MCP 扩展码。 */
export const ERR = Object.freeze({
  PARSE: -32700, // 帧不是 JSON
  INVALID_REQUEST: -32600, // 不是合法请求（批处理、jsonrpc 版本不对、id 不合法、重复 initialize）
  METHOD_NOT_FOUND: -32601, // 不认识的方法
  INVALID_PARAMS: -32602, // 参数不合法
  INTERNAL: -32603, // 服务端自己的 bug
  NOT_INITIALIZED: -32002, // legacy 没握手 / modern 没 discover
  UNSUPPORTED_VERSION: -32022, // 版本不认识（data 里列 supported，别回 -32601）
});

/** 应用级失败码：走 `result.isError`，**不是**协议错误（协议错误客户端会当成 server 崩了）。 */
export const APP_ERR = Object.freeze({
  BUSY: 'BUSY', // 队列满了（设计文档 §3.3：深度 >8 让模型退一步）
  TIMEOUT: 'ACT_TIMEOUT', // 单次调用硬超时
  CANCELLED: 'SEEACT_CANCELLED', // 客户端取消；已发出的输入不回收
});

/** `_meta` 保留键（照抄 SDK 2.0.0，别自己拼）。 */
export const META = Object.freeze({
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientInfo: 'io.modelcontextprotocol/clientInfo',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
});

/** 版本：modern 一条，legacy 是我们真能服务的两条（设计文档 §3.2：在 2025-06-18 / 2025-11-25 里取客户端要的那个）。 */
export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18']);

/** 单请求超时（沿用 src\index.js 的三个工具常量；独立端也照这套口径）。 */
const DEFAULT_TIMEOUTS = Object.freeze({ 'tools/call': 120_000, default: 60_000 });

/** 可缓存结果的方法：modern 档必须带 ttlMs + cacheScope（ttlMs 0 = 实时数据不缓存）。 */
const CACHEABLE_METHODS = new Set(['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list']);

const isVersionString = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
/** 版本串是 ISO 日期，字典序就是时间序（SDK 2.0.0 也这么做）。 */
export const isModernVersion = (v) => isVersionString(v) && v >= MODERN_VERSION;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 只响应、不通知：id 存在且不是 null。 */
const isRequest = (msg) => Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && msg.id !== undefined;
const isValidId = (id) => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

/**
 * 协议层失败（带 JSON-RPC 错误码）。业务面（`server.mjs`）要回 -32602 这类错误时抛它；
 * 不要自己拼 `{error:{code}}` —— 出口只有 `sendError`。
 */
export class RpcFailure extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'RpcFailure';
    this.code = code;
    this.data = data;
  }
}

/**
 * 建立一台 MCP server（不碰进程：stdio 由 `attach()` 接，台架直接 `feed()` 喂行）。
 *
 * @param {object} options
 * @param {string} [options.name]            serverInfo.name，默认 `dsh-stiger-SeeAct`
 * @param {string} [options.version]         serverInfo.version（从 package.json 传进来，别写死）
 * @param {string} [options.instructions]    服务器说明（客户端会拼进系统提示；可空）
 * @param {Array}  [options.tools]           tools/list 的返回（server.mjs 提供）
 * @param {Array}  [options.prompts]         prompts/list 的返回
 * @param {Array}  [options.resources]       resources/list 的返回
 * @param {Record<string, Function>} [options.methods] 业务方法表，键是 MCP 方法名（含 `tools/call`）
 * @param {object} [options.capabilities]    覆盖默认三项 capabilities
 * @param {number} [options.maxQueue]        并发上限（含在跑的），默认 8
 * @param {Record<string, number>} [options.timeouts] 方法与超时毫秒
 * @param {(line: string) => void} [options.log] 日志出口（默认写 stderr；**永远不要写 stdout**）
 * @param {(frame: string) => void} [options.write] 帧出口（默认交给 attach 的 output；台架用它收帧）
 * @param {() => Promise<void>|void} [options.onClose] 收尾（停动作、关子进程）；attach 模式下 EOF/信号时调
 */
export function createRpcServer(options = {}) {
  const {
    name = SERVER_NAME,
    version = '0.0.0',
    instructions = '',
    tools = [],
    prompts = [],
    resources = [],
    methods = {},
    capabilities = null,
    maxQueue = 8,
    timeouts = {},
    log = (line) => process.stderr.write(`[seeact-mcp] ${line}\n`),
    onClose = null,
  } = options;

  const timeoutOf = (method) => {
    if (Number.isFinite(timeouts[method])) return timeouts[method];
    if (Number.isFinite(timeouts.default)) return timeouts.default;
    return DEFAULT_TIMEOUTS[method] ?? DEFAULT_TIMEOUTS.default;
  };

  /** 逐帧跟踪（接线调试用：`SEEACT_MCP_TRACE=<文件>`）；不接就是零成本。 */
  const trace = typeof options.trace === 'function' ? options.trace : null;

  const caps = capabilities ?? {
    // 三件都实现（tools/prompts/resources），所以三件都声明 —— 声明了就必须能答（本文件有默认列表实现）。
    tools: { listChanged: false },
    prompts: { listChanged: false },
    resources: { listChanged: false },
  };

  const state = {
    /** null | 'legacy' | 'modern'：一旦定档就不再翻（modern 请求带 _meta 才会定成 modern）。 */
    era: null,
    /** legacy 状态机：new → initialized（回过 initialize）→ ready（收到 initialized 通知） */
    legacyPhase: 'new',
    /** modern 是否被 `server/discover` 通知过；design §3.3：discover 调过就直接受理 */
    modernReady: false,
    /** 客户端声明的现代版本（discover/_meta 里来的），status 里带出去 */
    peerVersion: null,
    shuttingDown: false,
    inflight: new Map(), // id -> { signal, cancelled }
  };
  const stats = { frames: 0, requests: 0, notifications: 0, errors: 0, busy: 0, cancelled: 0, toolCalls: 0 };
  /** 取消通知比请求先到时先记一笔（有界、只保留短窗）；请求登记 inflight 时立刻认领。 */
  const pendingCancels = new Map();

  let write = typeof options.write === 'function' ? options.write : null;
  let closeStream = null;
  let hardExitTimer = null;

  // ---------------------------------------------------------------------------
  // 出口：只有 `send()` 能写 stdout
  // ---------------------------------------------------------------------------

  function send(frame) {
    trace?.('out', frame.trim());
    if (!write) {
      log(`丢弃一帧（没有出口；台架请传 write，生产请 attach）：${frame.slice(0, 120)}`);
      return;
    }
    try {
      write(frame);
    } catch (error) {
      log(`写 stdout 失败：${error?.message ?? error}`);
    }
  }

  const sendResult = (id, result) => send(serialize({ jsonrpc: '2.0', id, result }));
  const sendError = (id, code, message, data) => {
    stats.errors += 1;
    const error = { code, message };
    if (data !== undefined) error.data = data;
    send(serialize({ jsonrpc: '2.0', id: id ?? null, error }));
  };

  /**
   * 结果按「当前档」补协议要求的字段。
   * modern（2026-07-28 起）所有结果都带 `resultType`；列表/发现这类可缓存结果**必须**带 ttlMs + cacheScope
   * （SDK 的 zod schema 里是 required，缺了客户端会当成服务端坏了）。实时数据用 ttlMs 0 / private。
   */
  function eraResult(body, { cacheable = false } = {}) {
    const out = isPlainObject(body) ? { ...body } : {};
    if (state.era === 'modern') {
      out.resultType = 'complete';
      if (cacheable) {
        out.ttlMs = 0;
        out.cacheScope = 'private';
      }
      // servers SHOULD 在每条结果的 _meta 里带 serverInfo（spec PR #3002）
      out._meta = { ...(isPlainObject(out._meta) ? out._meta : {}), [META.serverInfo]: serverInfo() };
    }
    return out;
  }

  function toolError(code, text) {
    // 失败走 result.isError（模型要拿到「失败码 + 下一步建议」，协议错误里塞不进去）
    return eraResult({ content: [{ type: 'text', text: `失败码 ${code}：${text}` }], isError: true });
  }

  const serverInfo = () => ({ name, version });

  // ---------------------------------------------------------------------------
  // 生命周期
  // ---------------------------------------------------------------------------

  /** 取请求上的 `_meta`：规范放 `params._meta`，也容忍顶层 `_meta`（手写客户端常见）。 */
  function metaOf(msg) {
    const p = msg.params;
    if (isPlainObject(p) && isPlainObject(p._meta)) return p._meta;
    if (isPlainObject(msg._meta)) return msg._meta;
    return null;
  }

  /** 用 `_meta` 定档；版本不认识直接 -32022（列 supported，别回 -32601）。 */
  function eraFromMeta(meta) {
    if (!meta) return null;
    const requested = meta[META.protocolVersion];
    if (requested === undefined) return null;
    if (!isVersionString(requested) || !isKnownVersion(requested)) {
      throw new RpcFailure(ERR.UNSUPPORTED_VERSION, 'Unsupported protocol version', {
        requested: String(requested),
        supported: allVersions(),
      });
    }
    state.peerVersion = requested;
    return isModernVersion(requested) ? 'modern' : 'legacy';
  }

  const allVersions = () => [MODERN_VERSION, ...LEGACY_VERSIONS];
  const isKnownVersion = (v) => isVersionString(v) && allVersions().includes(v);

  function initializeResult(msg) {
    const requested = msg?.params?.protocolVersion;
    const picked = LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
    const result = { protocolVersion: picked, capabilities: caps, serverInfo: serverInfo() };
    if (instructions) result.instructions = instructions;
    return result;
  }

  function discoverResult() {
    // 2026-07-28 起 MUST；字段名照 SDK：supportedVersions（老名字 supportedProtocolVersions 一并带上，兼容设计文档措辞）
    const body = {
      supportedVersions: [MODERN_VERSION],
      supportedProtocolVersions: allVersions(),
      capabilities: caps,
      serverInfo: serverInfo(),
    };
    if (instructions) body.instructions = instructions;
    return eraResult(body, { cacheable: true });
  }

  // ---------------------------------------------------------------------------
  // 串行队列 + 超时 + 取消
  // ---------------------------------------------------------------------------

  let tail = Promise.resolve();
  let queued = 0;

  function serialized(task) {
    if (state.shuttingDown) return Promise.reject(new RpcFailure(ERR.INTERNAL, '见行 MCP server 正在退出'));
    if (queued >= maxQueue) {
      stats.busy += 1;
      return Promise.reject(new RpcFailure(APP_ERR.BUSY, `并发队列已满（${queued}/${maxQueue}）：上一个动作还没跑完，退一步再调`));
    }
    queued += 1;
    const run = tail.then(() => task()).finally(() => {
      queued -= 1;
    });
    tail = run.catch(() => {}); // 一个失败不拖死队列
    return run;
  }

  function withTimeout(promise, ms, method) {
    if (!Number.isFinite(ms) || ms <= 0) return promise;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new RpcFailure(APP_ERR.TIMEOUT, `${method} 超过 ${ms} ms 硬超时：先用 status 看引擎状态，别原样重试`));
      }, ms);
      // 不 unref：这个 timer 必须能把事件循环撑到这里触发（否则只剩一个永不 resolve 的处理器时进程会直接退出）
      promise.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  }

  // ---------------------------------------------------------------------------
  // 分发
  // ---------------------------------------------------------------------------

  /** 业务前置门：legacy 要 initialized 通知；modern 要 discover 调过。 */
  function assertReady(method) {
    if (state.era === 'modern') {
      if (!state.modernReady) {
        throw new RpcFailure(ERR.NOT_INITIALIZED, `Server not initialized：modern 客户端先调 server/discover 再调 ${method}`);
      }
      return;
    }
    if (state.era === 'legacy') {
      if (state.legacyPhase !== 'ready') {
        throw new RpcFailure(ERR.NOT_INITIALIZED, `Server not initialized：先发 initialize，再发 notifications/initialized 才能调 ${method}`);
      }
      return;
    }
    throw new RpcFailure(ERR.NOT_INITIALIZED, `Server not initialized：先 initialize（legacy）或 server/discover（modern）再调 ${method}`);
  }

  /** 方法实现：methods 表优先，其次内建的三个清单方法。 */
  async function invoke(method, msg, meta) {
    const handler = methods[method];
    if (typeof handler === 'function') {
      if (method === 'tools/call') {
        const params = isPlainObject(msg.params) ? msg.params : {};
        if (typeof params.name !== 'string' || !params.name) {
          throw new RpcFailure(ERR.INVALID_PARAMS, 'tools/call 需要 params.name');
        }
        const ctrl = state.inflight.get(msg.id);
        const args = isPlainObject(params.arguments) ? params.arguments : {};
        stats.toolCalls += 1;
        return await handler({ id: msg.id, name: params.name, args, meta, signal: ctrl?.signal });
      }
      return await handler({ id: msg.id, params: msg.params ?? {}, meta, signal: state.inflight.get(msg.id)?.signal });
    }
    switch (method) {
      case 'tools/list':
        return { tools };
      case 'prompts/list':
        return { prompts };
      case 'resources/list':
        return { resources };
      default:
        throw new RpcFailure(ERR.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  async function handleRequest(msg) {
    const { id, method } = msg;
    if (typeof method !== 'string' || !method) throw new RpcFailure(ERR.INVALID_REQUEST, 'method 必须是字符串');
    if (!isValidId(id)) throw new RpcFailure(ERR.INVALID_REQUEST, 'id 必须是字符串或整数');

    const meta = metaOf(msg);
    const metaEra = eraFromMeta(meta); // 版本不认识会在这里抛 -32022

    // modern 档没有握手：每个请求自带 `_meta` 版本信封，**这就是握手本身**。
    // 2026-11-12 实测（真 SDK 客户端 + versionNegotiation auto）：探针在临时兄弟进程里调 server/discover，
    // 会话进程连上后**不再调 discover**，直接 `tools/list`（信封带 2026-07-28）。所以 discover 不是前置条件。
    if (metaEra === 'modern') {
      if (state.era !== 'modern') log(`modern 档：per-request _meta 声明版本 ${state.peerVersion}，不握手直接受理`);
      state.era = 'modern';
      state.modernReady = true;
    }

    // 生命周期方法：不排队（只是状态机），也不受「未初始化」门限制
    if (method === 'initialize') {
      if (metaEra === 'modern' || state.era === 'modern') {
        throw new RpcFailure(ERR.INVALID_REQUEST, 'modern 档（2026-07-28+）不握手：不要再发 initialize');
      }
      if (state.legacyPhase !== 'new') {
        throw new RpcFailure(ERR.INVALID_REQUEST, '重复 initialize');
      }
      state.era = 'legacy';
      state.legacyPhase = 'initialized';
      log(`legacy 握手：客户端要 ${msg.params?.protocolVersion ?? '(未声明)'}`);
      sendResult(id, initializeResult(msg));
      return;
    }

    if (method === 'ping') {
      sendResult(id, eraResult({}));
      return;
    }

    if (method === 'server/discover') {
      if (metaEra === 'legacy') log('警告：legacy 客户端调了 server/discover（按 modern 结果回，不影响它）');
      if (state.era === 'legacy') log('警告：已按 legacy 定档又收到 server/discover，按 modern 结果回');
      state.era ??= 'modern';
      state.modernReady = true;
      log(`modern 发现：客户端声明版本 ${state.peerVersion ?? '(未声明)'}`);
      sendResult(id, discoverResult());
      return;
    }

    assertReady(method);
    const queuedRun = serialized(() => invoke(method, msg, meta));
    const result = await withTimeout(queuedRun, timeoutOf(method), method);
    if (state.inflight.get(id)?.cancelled) {
      // 取消后仍然回一帧：模型要看到「这轮被撤了」，而不是静默消失
      sendResult(id, toolError(APP_ERR.CANCELLED, '客户端取消了这轮调用（已经发出的输入不回收；要继续就 arm 后重试）'));
      return;
    }
    // 处理器只负责业务结果体；协议字段（resultType / serverInfo / 缓存提示）在这里统一补
    sendResult(id, isPlainObject(result) ? eraResult(result, { cacheable: CACHEABLE_METHODS.has(method) }) : result);
  }

  function handleNotification(msg) {
    const method = msg.method;
    if (method === 'notifications/initialized') {
      if (state.legacyPhase === 'initialized') {
        state.legacyPhase = 'ready';
        log('legacy 就绪（initialized）');
      }
      return;
    }
    if (method === 'notifications/cancelled') {
      const target = msg.params?.requestId;
      const entry = state.inflight.get(target);
      if (entry) {
        entry.cancelled = true;
        stats.cancelled += 1;
        try {
          entry.controller.abort();
        } catch {
          /* 已 abort 过 */
        }
        log(`取消请求 ${JSON.stringify(target)}（动作在下一步边界收尾）`);
      } else if (typeof target === 'string' || typeof target === 'number') {
        if (pendingCancels.size >= 256) {
          const oldest = pendingCancels.keys().next().value;
          pendingCancels.delete(oldest);
        }
        pendingCancels.set(target, Date.now());
        log(`取消请求 ${JSON.stringify(target)} 早于请求到达，已记下待认领`);
      }
      return;
    }
    // 其它通知（logging/progress/roots 变更…）我们不发请求给客户端，静默忽略即可
    log(`忽略通知 ${method}`);
  }

  /** 处理一帧（对象）。返回 Promise：请求 = 响应写完，通知 = 处理完。 */
  async function handleMessage(msg) {
    if (Array.isArray(msg)) {
      // MCP 从 2025-06-18 起不支持 JSON-RPC 批处理：整批拒掉，别猜
      sendError(null, ERR.INVALID_REQUEST, 'MCP 不支持批量请求（一次一行一条）');
      return;
    }
    if (!isPlainObject(msg)) {
      sendError(null, ERR.INVALID_REQUEST, '帧必须是 JSON 对象');
      return;
    }
    if (msg.jsonrpc !== '2.0') {
      sendError(isRequest(msg) ? msg.id : null, ERR.INVALID_REQUEST, 'jsonrpc 必须是 "2.0"');
      return;
    }
    if (typeof msg.method === 'string') {
      if (!isRequest(msg)) {
        stats.notifications += 1;
        handleNotification(msg);
        return;
      }
      stats.requests += 1;
      const ctrl = new AbortController();
      const early = pendingCancels.delete(msg.id);
      state.inflight.set(msg.id, { controller: ctrl, signal: ctrl.signal, cancelled: early === true, method: msg.method });
      if (early === true) {
        stats.cancelled += 1;
        ctrl.abort();
      }
      try {
        await handleRequest(msg);
      } catch (error) {
        if (error instanceof RpcFailure) {
          if (error.code === APP_ERR.BUSY || error.code === APP_ERR.TIMEOUT) {
            // 这两条是「模型能自己退一步」的失败，按工具失败回（isError），不按协议错误
            sendResult(msg.id, toolError(error.code, error.message));
          } else {
            sendError(msg.id, error.code, error.message, error.data);
          }
        } else {
          log(`方法 ${msg.method} 未捕获异常：${error?.stack ?? error}`);
          sendError(msg.id, ERR.INTERNAL, `服务端内部错误：${error?.message ?? error}`);
        }
      } finally {
        state.inflight.delete(msg.id);
      }
      return;
    }
    if ('result' in msg || 'error' in msg) {
      // 我们没有 server→client 的请求（MVP：不问 sampling / roots），收到就当噪声
      log('忽略客户端发来的响应帧（MVP 不发 server→client 请求）');
      return;
    }
    sendError(isRequest(msg) ? msg.id : null, ERR.INVALID_REQUEST, '既没有 method 也没有 result/error');
  }

  /** 处理一行原始文本（台架与 attach 共用）。返回 handleMessage 的 Promise。 */
  function feed(line) {
    stats.frames += 1;
    const text = typeof line === 'string' ? line.replace(/\r$/, '') : String(line);
    if (!text.trim()) return Promise.resolve();
    trace?.('in', text);
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (error) {
      sendError(null, ERR.PARSE, `Parse error：${error?.message ?? error}`);
      return Promise.resolve();
    }
    return handleMessage(msg).catch((error) => {
      log(`帧处理异常：${error?.stack ?? error}`);
    });
  }

  // ---------------------------------------------------------------------------
  // 收尾
  // ---------------------------------------------------------------------------

  /** stdin EOF / SIGINT / SIGTERM / 显式调用：停动作、关子进程，5 s 没退干净就硬退（设计文档 §3.3）。 */
  async function shutdown(why = 'shutdown') {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    log(`收尾（${why}）：停当前动作 → 关 overlay / ffmpeg / UIA 后端 / 浏览器`);
    hardExitTimer = setTimeout(() => {
      log('5 s 没退干净，硬退');
      process.exit(0);
    }, 5000);
    hardExitTimer.unref?.();
    try {
      await onClose?.();
    } catch (error) {
      log(`收尾时出错：${error?.message ?? error}`);
    } finally {
      if (hardExitTimer) clearTimeout(hardExitTimer);
      try {
        closeStream?.();
      } catch {
        /* 已关 */
      }
      if (typeof options.write !== 'function') process.exit(0);
    }
  }

  /**
   * 接上真实 stdio：读 stdin 逐行、写 stdout。
   * 生产入口（bin\mcp.mjs）用它；台架用 `feed` + `write`，不走进程。
   * @param {object} [io]
   * @param {NodeJS.ReadableStream} [io.input]  默认 process.stdin
   * @param {NodeJS.WritableStream} [io.output] 默认 process.stdout
   * @param {boolean} [io.exitOnEof]            默认 true（生产）；台架式调用传 false
   */
  function attach(io = {}) {
    const input = io.input ?? process.stdin;
    const output = io.output ?? process.stdout;
    const exitOnEof = io.exitOnEof !== false;
    write = (frame) => output.write(frame);
    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      void feed(line);
    });
    rl.on('close', () => {
      closeStream = () => rl.close();
      if (exitOnEof) void shutdown('stdin EOF');
    });
    if (exitOnEof) {
      for (const signal of ['SIGINT', 'SIGTERM']) {
        process.once(signal, () => void shutdown(signal));
      }
    }
    return rl;
  }

  return {
    /** 状态机快照（status 工具 / 台架断言用） */
    state: () => ({ ...state, queued }),
    stats: () => ({ ...stats }),
    feed,
    attach,
    shutdown,
    /** 台架直接注入出口（不接进程时用） */
    setWriter: (fn) => {
      write = fn;
    },
    serverInfo,
    capabilities: () => caps,
  };
}

function serialize(obj) {
  // MCP stdio：一行一条，帧内不许有裸换行（JSON.stringify 天然保证）
  return `${JSON.stringify(obj)}\n`;
}
