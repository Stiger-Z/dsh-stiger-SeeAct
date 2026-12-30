/**
 * server.mjs —— MCP 独立端的业务面（tools / prompts / resources 的 MCP 语义）。
 *
 * rpc.mjs 只管分帧与生命周期，这里只管「三件套」：
 *   - `tools/list`（schema 由 `src\mcp\schema.mjs` 单点生成）与 `tools/call`（直接调 `src\core\definitions.mjs`
 *     的 execute —— 与 DSH 侧同一份代码，不复制动作实现）；
 *   - `prompts/list` + `prompts/get` 五条（when_to_use 原文照搬 `src\usage-prompt.mjs` 的 `USAGE_TEXT`；
 *     三个工具的参数细节在 `src\mcp\prompts\*.md`；troubleshooting 直接从 `docs\驾驶手册.md` §5 切出来，不另写一份）；
 *   - `resources/list` + `resources/read` 一条：`seeact://docs/driving-manual.md` = 包内 `docs\驾驶手册.md` 原文。
 *
 * 结果映射（设计 §3.4）：core 的 `{text, images, meta}` → `content[]` + `structuredContent`；
 * **执行失败用 `result.isError=true`**（协议错误里塞不进失败码与建议，客户端会当成 server 崩了）。
 *
 * 图：默认 `maxWidth` 1280、最多 1 张、`--no-images` 时只给文本 + 临时 PNG 路径、`--keep-shots` 才保留临时文件。
 * 单实例锁不在这里（进程级，见 `src\mcp\lock.mjs`）。
 *
 * 0.20.0（P4）起多一个出口：`makeSession()` 建**额外会话**（HTTP 桥用）。每个会话有自己的握手状态机
 * （era / legacyPhase / inflight）与帧出口，但共享同一份 `definitions` / `state` / `host` ——
 * 「多个客户端、一个引擎」正是 HTTP 桥要的东西。见 `src\mcp\http.mjs`。
 */
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { APP_ERR, ERR, RpcFailure, SERVER_NAME, createRpcServer } from './rpc.mjs';
import { buildMcpTools } from './schema.mjs';
import { createHost } from '../core/host.mjs';
import { createState, getEngine, plain, releaseAll } from '../core/exec.mjs';
import { installRoot } from '../core/paths.mjs';
import { defaultSettings } from '../core/settings.mjs';
import { buildToolDefinitions } from '../core/definitions.mjs';
import { decideGate } from '../agent/gate.mjs';
import { effectGateState, emptyLedger, recordToolResult } from '../agent/effect-ledger.mjs';
import { USAGE_TEXT, manualPath } from '../usage-prompt.mjs';

/**
 * 安装根：读 package.json / docs / prompts 都从它推。
 * 0.21.0 起走 `installRoot()`（SEA 单文件里就是 exe 所在目录），不再假设本文件在 `<root>\src\mcp`。
 */
export const PACKAGE_ROOT = installRoot();

/** 唯一资源：驾驶手册。URI 用 ASCII、中文放 title（设计 §3.2 的实测口径）。 */
export const MANUAL_URI = 'seeact://docs/driving-manual.md';

/** 图片口径（设计 §3.4 / §5.1）：MCP 客户端对单条 base64 更敏感，默认比 DSH 侧小。 */
export const MAX_IMAGE_WIDTH = 1280;
export const MAX_IMAGES = 1;

/** 单次调用硬超时（设计 §3.3：沿用三个工具常量）。 */
const TOOL_TIMEOUT_MS = Object.freeze({ see: 120_000, act: 60_000, browser: 120_000, routine: 600_000 });

/** MCP 独有的两条口径：追加在 `seeact.when_to_use` 后面（不另写一份判据）。 */
const MCP_ESSENTIAL = [
  '两处 MCP 差异：① 人按 Esc 只在动作时装/续期的窗口内被接收（escArmMs 默认 45 秒；静置超窗按 Esc 不停动作）；',
  '② MCP 没有「下一条用户消息」这个事件 —— 要清掉 Esc 锁存只能发 `act({action:"arm"})`；读类调用不受影响。',
].join('\n');

const PROMPT_FILES = Object.freeze({
  'seeact.see': 'see.md',
  'seeact.act': 'act.md',
  'seeact.browser': 'browser.md',
});

const logTo = (log) => (line) => log(`[seeact-mcp] ${line}`);

/** 把 MCP 侧失败包成 `result.isError`（协议错误只用于「请求本身不合法」）。 */
export function toolFailure(code, text) {
  return { content: [{ type: 'text', text: `失败码 ${code}：${text}` }], isError: true };
}

/** 从 `docs\驾驶手册.md` 里切一节（§5 = 失败分流表；不复制正文，改手册即改 prompt）。 */
export function manualSection(text, number) {
  const lines = String(text ?? '').split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^##\\s*${number}\\.`).test(line.trim()));
  if (start < 0) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^##\s/.test(line.trim()));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

/** 读包内一份文本（缺文件不抛：prompts 是增强项，不能让 server 起不来）。 */
function readText(file, fallback = '') {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
}

/**
 * 建一台见行 MCP server（不碰进程：stdio 由 `bin\mcp.mjs` 的 attach 接；台架用 feed/write）。
 *
 * @param {object} [options]
 * @param {string} [options.version]         serverInfo.version（默认从 package.json 读）
 * @param {'core'|'full'} [options.toolset]  工具面档位（默认 core：裁剪版，设计 §4.1）
 * @param {boolean} [options.images]         false = `--no-images`（图不返回，只给临时 PNG 路径）
 * @param {number}  [options.imageWidth]     shot 默认 `maxWidth`（MCP 默认 1280；DSH 侧传 0 = 引擎默认 1920）
 * @param {number}  [options.maxImages]      单次最多返回几张图（MCP 默认 1；DSH 侧传 4）
 * @param {boolean} [options.keepShots]      true = `--keep-shots`（保留 `%TEMP%\seeact\` 里的 PNG）
 * @param {boolean} [options.allowEval]      true = `--allow-eval`（browser eval 默认关，设计 §9.C）
 * @param {object} [options.settings]        覆盖 core 默认设置（`defaultSettings()` 之上）
 * @param {Function} [options.log]           日志出口（**永远不要 stdout**）
 * @param {Function} [options.write]         帧出口（台架注入；生产交给 attach）
 * @param {Function} [options.trace]         逐帧跟踪（`SEEACT_MCP_TRACE`）
 * @param {boolean}  [options.checkLicense]  默认 true；false = 不启用见行离线授权（WorkBuddy 连接器路径）
 * @param {Array}    [options.extraTools]    额外工具（`{name, description, inputSchema, execute, timeoutMs}`）：
 *                                           execute 回 core 的 `{text, images?, meta?}`。WorkBuddy 用它挂只读金蝶工具。
 * @param {string}   [options.serverName]    serverInfo.name（默认 `dsh-stiger-SeeAct`；WorkBuddy 连接器换个中性的）
 */
export function createSeeActServer(options = {}) {
  const {
    version = readPackageVersion(),
    toolset = 'core',
    images = true,
    imageWidth = MAX_IMAGE_WIDTH,
    maxImages = MAX_IMAGES,
    keepShots = false,
    allowEval = false,
    settings: settingsOverrides = {},
    log = logTo((line) => process.stderr.write(`${line}\n`)),
    write,
    trace,
    checkLicense = true,
    extraTools = [],
    serverName = SERVER_NAME,
  } = options;

  const settings = defaultSettings(settingsOverrides);
  const state = createState();
  /** 授权闸的模块按需加载：WorkBuddy 连接器不启用授权时，不把 agent/tools 那一大棵拖进运行集。 */
  let licenseGateFn = null;
  // 写后对账（2026-12-26）：MCP 直派也过 A/C。按连接 owner 各一本台账，
  // 不然两个客户端会互相拦；stdio / HTTP / 测试直调的 owner 由调用方传。
  const effectLedgers = new Map();
  const effectLedgerFor = (ctx) => {
    const owner = String(ctx?.owner ?? 'mcp:default');
    let ledger = effectLedgers.get(owner);
    if (!ledger) {
      ledger = emptyLedger();
      effectLedgers.set(owner, ledger);
    }
    return ledger;
  };

  // 宿主接口：core 只认 `saveImage`。MCP 侧的引用就是 image content（base64 + mimeType）。
  const host = createHost({
    saveImage: images
      ? async ({ data, mediaType }) => ({
          type: 'image',
          data: Buffer.isBuffer(data) ? data.toString('base64') : String(data),
          mimeType: mediaType || 'image/png',
        })
      : null,
  });

  const definitions = new Map(buildToolDefinitions({ host, state, settings }).map((definition) => [definition.name, definition]));
  for (const tool of extraTools) {
    if (!tool?.name || typeof tool.execute !== 'function') throw new Error('extraTools 每项都要有 name 与 execute');
    if (definitions.has(tool.name)) throw new Error(`extraTools 与内置工具重名：${tool.name}`);
    definitions.set(tool.name, {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.inputSchema,
      execute: tool.execute,
      timeoutMs: tool.timeoutMs,
    });
  }
  const tools = [
    ...buildMcpTools({ toolset }),
    ...extraTools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    })),
  ];

  // ---- prompts / resources（懒读盘：只在被取时读一次） --------------------------
  const prompts = [
    {
      name: 'seeact.when_to_use',
      title: '见行 · 何时该动 GUI（判据 / 三通道 / 三条硬禁）',
      description: '接上后挂进系统提示：判据只认能力不认产品、三通道分工、三条硬禁、Esc 口径。原文照搬插件常驻段。',
      arguments: [],
    },
    {
      name: 'seeact.see',
      title: '见行 · see 参数细节',
      description: '被 schema 裁掉的长尾参数、每个 action 的语义、返回字段。第一次失败或要调优时取。',
      arguments: [{ name: 'focus', description: '可选：只看某个 action（shot / wait / ocr …）', required: false }],
    },
    {
      name: 'seeact.act',
      title: '见行 · act 参数细节',
      description: '长尾参数（OCR 微调 / 投递方式 / drag 路径 / expect 判据）、动作语义、flow 与返回字段。',
      arguments: [{ name: 'focus', description: '可选：只看某个 action（find / click / type / flow …）', required: false }],
    },
    {
      name: 'seeact.browser',
      title: '见行 · browser 参数细节',
      description: '长尾参数（exactText / nth / force / eval …）、动作语义、登录与页面内容边界。',
      arguments: [{ name: 'focus', description: '可选：只看某个 action（open / query / read …）', required: false }],
    },
    {
      name: 'seeact.troubleshooting',
      title: '见行 · 失败分流表',
      description: '同一个失败码第二次出现时取一次：按码分流（换通道 / 重新定位 / 叫人）。正文就是驾驶手册 §5。',
      arguments: [],
    },
  ];

  const resources = [
    {
      uri: MANUAL_URI,
      name: 'driving-manual',
      title: '见行 · 驾驶手册',
      description: '五步法 / 自证口径 / 失败分流表 / 平台捷径 / 参数细节（包内 docs\\驾驶手册.md 原文）',
      mimeType: 'text/markdown',
    },
  ];

  const cached = new Map();
  const once = (key, build) => {
    if (!cached.has(key)) cached.set(key, build());
    return cached.get(key);
  };

  const manualText = () => once('manual', () => readText(manualPath(PACKAGE_ROOT), ''));
  const promptBody = (name) => {
    if (name === 'seeact.when_to_use') {
      return once('when_to_use', () => `${USAGE_TEXT.trim()}\n\n${MCP_ESSENTIAL}`);
    }
    if (name === 'seeact.troubleshooting') {
      return once('troubleshooting', () => {
        const section = manualSection(manualText(), 5);
        return section
          ? `# 见行 · 失败分流表（驾驶手册 §5）\n\n${section}`
          : `# 见行 · 失败分流表\n\n手册正文没读到（包内 docs\\驾驶手册.md 缺失）。资源 ${MANUAL_URI} 里应该有；读不到就按失败码首段自行判断。`;
      });
    }
    const file = PROMPT_FILES[name];
    if (!file) return '';
    return once(name, () => readText(join(PACKAGE_ROOT, 'src', 'mcp', 'prompts', file), ''));
  };

  // ---- tools/call ------------------------------------------------------------
  function prepareArgs(name, args) {
    const prepared = { ...(args ?? {}) };
    if (images && imageWidth > 0 && prepared.maxWidth === undefined) {
      // 图片上限（--image-width）对 see 与 browser shot 一视同仁；browser 的模型侧 schema 不加参数，只给默认档。
      // DSH 侧传 imageWidth=0（引擎默认），这里不注入，行为不变。
      if (name === 'see') prepared.maxWidth = imageWidth;
      else if (name === 'browser' && prepared.action === 'shot') prepared.maxWidth = imageWidth;
    }
    return prepared;
  }

  function enrichText(name, text, meta) {
    const head = typeof text === 'string' ? text : String(text ?? '');
    // --no-images：图不返回，路径是唯一的现场证据（设计 §3.4）。
    if (name === 'see' && !images && meta?.path) return `${head}\n图已落盘：${meta.path}（--no-images：不返回 image content）`;
    return head;
  }

  function mapOutput(name, output, ms) {
    const meta = plain(output ?? {})?.meta ?? {};
    const text = enrichText(name, output?.text ?? '', meta);
    const refs = Array.isArray(output?.images) ? output.images.filter(Boolean) : [];
    const content = [{ type: 'text', text }];
    const kept = images ? refs.slice(0, maxImages) : [];
    for (const ref of kept) content.push({ type: 'image', data: String(ref.data ?? ''), mimeType: ref.mimeType || 'image/png' });
    if (refs.length > kept.length && kept.length === maxImages) {
      content[0].text += `\n（另有 ${refs.length - kept.length} 张图未附：MCP 最多 ${maxImages} 张）`;
    }
    // 默认不落盘（设计 §5.1）：图已经交出去了，就撤掉临时文件；--keep-shots 才留。
    if (kept.length && !keepShots && meta?.path) {
      try {
        unlinkSync(meta.path);
      } catch {
        /* 已删 / 被占用：留着也无害 */
      }
    }
    const result = { content, structuredContent: { ok: meta.ok !== false, ms, meta } };
    if (meta.ok === false) result.isError = true;
    return result;
  }

  /** 单工具硬超时：超时按工具失败回（模型能退一步），不是协议错误。 */
  function withToolTimeout(promise, ms, name, onTimeout = null) {
    if (!Number.isFinite(ms) || ms <= 0) return promise;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error(`${name} 超过 ${ms} ms 硬超时`);
        error.appCode = APP_ERR.TIMEOUT;
        try {
          onTimeout?.(error);
        } catch {
          /* 通知取消失败也照样报超时 */
        }
        reject(error);
      }, ms);
      timer.unref?.();
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  /** 记一次工具结果（A）。台账坏了只记日志，不能让已经执行完的调用回不出结果。 */
  function recordOutcome(ledger, name, args, ok, text) {
    try {
      recordToolResult(ledger, {
        name,
        args,
        result: { ok: ok === true, text: String(text ?? '') },
        at: Date.now(),
        turn: null,
        origin: 'mcp-server',
      });
    } catch (error) {
      log(`效果台账：MCP 记账失败（不影响工具）—— ${error?.message ?? error}`);
    }
  }

  async function callTool({ name, args, signal }, ctx = null) {
    const definition = definitions.get(name);
    if (!definition) {
      throw new RpcFailure(ERR.INVALID_PARAMS, `未知工具 ${JSON.stringify(name)}：只有 ${[...definitions.keys()].join(' / ')}`);
    }
    // 0.42.2：MCP 这条路以前只在**启动时**过闸 —— server 一挂几小时，中途试用到期 / 记录被改照样干活。
    // 闸与插件/界面是同一条（含代码自校验；10 s 通过缓存 / 1 s 失败缓存，这里不会拖慢每次调用）。
    // WorkBuddy 连接器路径 checkLicense=false（spec 未决项 2：平台购买权益传不到连接器）。
    if (checkLicense) {
      if (!licenseGateFn) ({ licenseGate: licenseGateFn } = await import('../agent/tools.mjs'));
      const gate = licenseGateFn();
      if (!gate.ok) {
        return toolFailure(
          'LICENSE_BLOCKED',
          `授权没通过，这一步没有做（没有点、也没有打字）。\n${gate.text}\n（拿到注册码后：SeeAct.exe register <注册码>，下一步立即生效。）`,
        );
      }
    }
    if (name === 'browser' && args?.action === 'eval' && !allowEval) {
      return toolFailure('EVAL_DISABLED', 'browser eval 在 MCP 默认关（= 任意 JS 执行，比点/打字危险一档）：客户端给 server 加 `--allow-eval` 才开；这步要么换 query/read，要么叫人。');
    }
    const prepared = prepareArgs(name, args);
    const ledger = effectLedgerFor(ctx);
    // C（写后复核 / 拒绝即查）：MCP 没有「当前轮」概念，turn 传 null，
    // 台账里所有未读回的写都参与复核；只读调用决策恒为放行。
    const blocked = decideGate(
      { effects: effectGateState(ledger, { turn: null }) },
      { tool: name, action: typeof prepared?.action === 'string' ? prepared.action : '', args: prepared },
      { askGate: false, planGate: false },
    );
    if (blocked) return toolFailure(blocked.code, blocked.text);

    const started = Date.now();
    let output;
    const toolTimeout = definition.timeoutMs ?? TOOL_TIMEOUT_MS[name];
    // 工具硬超时与调用方取消走同一条协作信号；返回失败前先等工具自己的 promise 收尾。
    const controller = new AbortController();
    const relayAbort = () => controller.abort(signal.reason);
    if (signal?.aborted) controller.abort(signal.reason);
    else signal?.addEventListener('abort', relayAbort, { once: true });
    let work = null;
    try {
      // rpc 给的 signal 必须穿过会话 wrapper 到实际 handler；owner 与取消一起保留。
      const execCtx = { ...(ctx ?? {}), signal: controller.signal };
      work = definition.execute(prepared, execCtx);
      output = await withToolTimeout(work, toolTimeout, name, (error) => controller.abort(error));
    } catch (error) {
      if (error?.appCode === APP_ERR.TIMEOUT) {
        await work?.catch(() => {});
        recordOutcome(ledger, name, prepared, false, `${name} 超过 ${toolTimeout} ms 硬超时`);
        return toolFailure(APP_ERR.TIMEOUT, `${name} 超过 ${toolTimeout} ms 硬超时：先用 \`${name}\` 的 status 看引擎状态，别原样重试`);
      }
      recordOutcome(ledger, name, prepared, false, `${name} 执行时抛异常：${error?.message ?? error}`);
      return toolFailure('MCP_INTERNAL', `${name} 执行时抛异常：${error?.message ?? error}（这是 server 侧的 bug；先把这句话回报给用户，别重试）`);
    } finally {
      signal?.removeEventListener('abort', relayAbort);
    }
    recordOutcome(ledger, name, prepared, output?.meta?.ok !== false, output?.text ?? '');
    return mapOutput(name, output, Date.now() - started);
  }

  // ---- 方法表 ----------------------------------------------------------------
  const methods = {
    'tools/call': callTool,
    // 见行扩展方法（非 MCP 规范；插件客户端预热用）：起 UIA 后端，值 = 引擎是否已就绪。
    // 放在这里而不是借 `act status` 蹭：status 不碰引擎，预热就成了空动作。
    'seeact/warm': async () => {
      const engine = getEngine(state, settings);
      await engine.warm?.();
      return { ok: true, engine: 'warm' };
    },
    'prompts/get': async ({ params }) => {
      const name = typeof params?.name === 'string' ? params.name : '';
      const entry = prompts.find((prompt) => prompt.name === name);
      if (!entry) throw new RpcFailure(ERR.INVALID_PARAMS, `未知 prompt ${JSON.stringify(name)}：见 prompts/list`);
      const body = promptBody(name);
      const focus = params?.arguments?.focus;
      const text = focus ? `${body}\n\n（只看 ${focus}：在上表里找这个名字那几行；细节以包内手册为准）` : body;
      return {
        description: entry.description,
        messages: [{ role: 'user', content: { type: 'text', text } }],
      };
    },
    'resources/read': async ({ params }) => {
      const uri = typeof params?.uri === 'string' ? params.uri : '';
      if (uri !== MANUAL_URI) throw new RpcFailure(ERR.INVALID_PARAMS, `未知资源 ${JSON.stringify(uri)}：只有 ${MANUAL_URI}`);
      const text = manualText();
      if (!text) throw new RpcFailure(ERR.INTERNAL, `读不到包内手册（docs\\驾驶手册.md）：检查安装是否完整`);
      return { contents: [{ uri: MANUAL_URI, mimeType: 'text/markdown', text }] };
    },
    'resources/templates/list': async () => ({ resourceTemplates: [] }),
  };

  /**
   * 建一个会话（MCP 语义上「一条连接」）：共享 tools / definitions / state / host，
   * 各自一份握手状态机（era / legacyPhase / inflight）与帧出口。
   *
   * @param {object}   [io]
   * @param {Function} [io.write]          帧出口（不给 = 没接通道；HTTP 桥每次请求临时换一个）
   * @param {Function} [io.trace]          逐帧跟踪
   * @param {boolean}  [io.releaseOnClose] true = 这条会话关闭时释放引擎（只有 stdio 主会话该 true：
   *                                       客户端断开 = 没人用了；HTTP 会话断开只是某个客户端走了）
   */
  function makeSession({ write: sessionWrite = write, trace: sessionTrace = trace, releaseOnClose = false, owner: sessionOwner = '' } = {}) {
    /**
     * 会话自己的方法是「tools/call 带上本会话的身份」（0.52.0 ③）。
     *
     * 一个引擎可以同时挂几条 MCP 连接（stdio 一条 + HTTP 桥每条客户端一条）。以前它们共享
     * `state` 却没有名字，进程级桌面租约只认 pid —— 于是同一个引擎里的两条会话交错点同一个窗口，
     * 外面那道机器锁「永远是自己人」，全放行。这里把 `owner` 交下去，租约就能像跨进程那样在
     * 进程内也排一次队。
     */
    const sessionMethods = sessionOwner
      ? { ...methods, 'tools/call': async (params) => callTool(params, { owner: sessionOwner }) }
      : methods;
    return createRpcServer({
      name: serverName,
      version,
      instructions: '见行（SeeAct）：Windows 桌面执行端（看屏幕 / 动桌面 / 网页）。先取 prompt seeact.when_to_use 判断该不该用。',
      tools,
      prompts,
      resources,
      methods: sessionMethods,
      timeouts: { default: 60_000, 'tools/call': 120_000 },
      log,
      write: sessionWrite,
      trace: sessionTrace,
      onClose: releaseOnClose
        ? async () => {
            await releaseAll(state);
          }
        : undefined,
    });
  }

  // 主会话 = stdio 那条（bin\mcp.mjs 用 attach 接上）；HTTP 桥按需 makeSession。
  const rpc = makeSession({ releaseOnClose: true, owner: 'mcp:stdio' });

  log(`工具面 ${toolset} 档 · ${tools.map((tool) => tool.name).join('/')} · 图 ${images ? `返回（maxWidth ${imageWidth > 0 ? imageWidth : '引擎默认'}，最多 ${maxImages} 张）` : '不返回（--no-images）'}`);
  if (!images) log('提示：--no-images 下 shot 只给 %TEMP%\\seeact\\ 里的 PNG 路径；客户端看不到画面时让用户自己打开那张图。');

  return {
    rpc,
    makeSession,
    tools,
    prompts,
    resources,
    definitions,
    settings,
    state,
    host,
    version,
    callTool,
    effectLedgerOf: (owner = 'mcp:default') => effectLedgerFor({ owner }),
    close: () => rpc.shutdown('server.close()'),
  };
}

/** 从包根 package.json 取版本（别在两处写死）。 */
function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}
