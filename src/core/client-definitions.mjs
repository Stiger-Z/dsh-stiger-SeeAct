/**
 * client-definitions.mjs —— 插件侧（DSH）的三个工具定义：**schema 用 MCP core 档，执行走 MCP 客户端**（0.20.0 P4）。
 *
 * 为什么不再用 `src\core\definitions.mjs` 的完整参数：插件从「持引擎的执行端」退成「客户端」之后，
 * 它展给模型的那份 schema 没必要再和 server 各写一套 —— 直接复用 `src\mcp\schema.mjs` 的裁剪版（core 档），
 * 单一真源，成本从 ≈4 449 token/步 降到 ≈1 900 token/步（设计 §4.1 / §9.A）。
 * 长尾参数不展出但照样能传（`additionalProperties: true`，server 侧全收）——
 * 需要长尾时读 prompt `seeact.see/act/browser`，与 MCP 客户端同一套用法。
 *
 * 执行映射（设计 §3.4 的反向）：MCP 的 `content[] + structuredContent` → core 的 `{ text, images, meta }`；
 * image content 的 base64 交给宿主附件库（`host.saveImage`）换回引用，DSH 侧渲染才有图。
 * `isError` → `meta.ok=false`（DSH 侧的工具失败是「返回值里说失败」，不是抛异常）。
 *
 * 宿主没有附件库 / 图交不出去时：文本里已经写了「图在哪」（server 侧 `--keep-shots`），不因为图丢了就整条失败。
 */
import { buildMcpTools } from '../mcp/schema.mjs';
import { plain } from './exec.mjs';
import { markUntrusted } from './untrusted.mjs';

const TOOL_TIMEOUT_MS = Object.freeze({ see: 120_000, act: 60_000, browser: 120_000, routine: 600_000 });

/** 宿主取消了这一轮：是协作停止的回执，别报成 MCP 连接故障。 */
function cancelledOutput(name, reason) {
  return {
    text: `${name} 已取消（失败码 SEEACT_CANCELLED）：${reason ?? '宿主停止了这一轮，插件已等执行端收尾'}。`,
    images: [],
    meta: { ok: false, code: 'SEEACT_CANCELLED', cancelled: true },
  };
}

/** 失败码从 server 给的文本里抠出来（`失败码 XXX：...`）：经验回流要按码计数。 */
function failureCodeOf(text) {
  const match = /失败码\s+([A-Z][A-Z0-9_]+)/.exec(String(text ?? ''));
  return match ? match[1] : undefined;
}

/** MCP result → core 的 `{ text, images, meta }`（图换宿主引用）。 */
export async function toCoreOutput(name, result, host) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const texts = [];
  const images = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text') {
      texts.push(String(item.text ?? ''));
      continue;
    }
    if (item.type === 'image' && item.data && host?.saveImage) {
      try {
        const ref = await host.saveImage({
          data: Buffer.from(String(item.data), 'base64'),
          mediaType: item.mimeType || 'image/png',
          name: `seeact-${name}-${Date.now()}.png`,
        });
        if (ref) images.push(ref);
      } catch {
        /* 图交不出去：文本里已有落盘路径，别让整条调用失败 */
      }
    }
  }
  const text = texts.filter((part) => part !== '').join('\n');
  // 注入防线（0.23.0 · A）：see/browser 回来的文字是屏幕/网页内容 —— 标「仅数据」，可疑时带 injectionSuspect。
  const receipt =
    !result?.isError && (name === 'see' || name === 'browser')
      ? markUntrusted(text, { source: name === 'browser' ? '网页' : '屏幕' })
      : { text, injectionSuspect: false, hits: [] };
  const structured = result?.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : {};
  const meta = { ...(structured.meta ?? {}) };
  if (result?.isError) {
    meta.ok = false;
    const code = failureCodeOf(text);
    if (code && !meta.code) meta.code = code;
  } else if (meta.ok === undefined) {
    meta.ok = structured.ok !== false;
  }
  if (structured.ms !== undefined && meta.ms === undefined) meta.ms = structured.ms;
  if (receipt.injectionSuspect) {
    meta.injectionSuspect = true;
    meta.injectionHits = receipt.hits.slice(0, 3);
  }
  return plain({ text: receipt.text, images, meta });
}

/**
 * 建插件侧三个工具定义。
 *
 * @param {object} options
 * @param {{callTool: Function}} options.transport  `src\mcp\client.mjs` 的客户端（或台架替身）
 * @param {object} [options.host]                  core 宿主（要 saveImage）
 * @param {Function} [options.log]                 失败日志（stderr）
 */
export function buildClientToolDefinitions({ transport, host = null, log = () => {} }) {
  const tools = buildMcpTools({ toolset: 'core' });
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
          images: { type: 'array' },
          meta: { type: 'object' },
        },
      },
      render(_args, value) {
        const parts = [];
        for (const attachment of value?.images ?? []) parts.push({ type: 'image', attachment });
        parts.push({ type: 'text', text: value?.text ?? '' });
        return parts;
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS[tool.name] ?? 120_000,
    isConcurrencySafe() {
      return false;
    },
    async execute(args, exec = null) {
      const signal = exec?.signal;
      if (signal?.aborted) return cancelledOutput(tool.name, '收到调用时这轮已经取消，没有发给执行端');
      try {
        // DSH tools 契约：把宿主 signal 交给真正的工作，并且等它收尾后才返回。
        // transport 的第三个参数是 { signal }；它把取消送到同一 RPC 请求，等取消回执再 settle。
        const result = await transport.callTool(tool.name, args ?? {}, signal ? { signal } : undefined);
        return await toCoreOutput(tool.name, result, host);
      } catch (error) {
        if (signal?.aborted) {
          log(`${tool.name} 已协作取消：${error?.message ?? error}`);
          return cancelledOutput(tool.name, '执行端已结束这次调用');
        }
        log(`${tool.name} MCP 调用失败：${error?.message ?? error}`);
        return {
          text: `${tool.name} 出错（MCP 客户端）：${error?.message ?? error}。检查见行 server 是否还活着（%TEMP%\\seeact\\server.lock），必要时重启会话。`,
          meta: { ok: false, code: 'MCP_CLIENT' },
        };
      }
    },
  }));
}
