/**
 * http.mjs —— 本机 HTTP 桥（0.20.0 P4，设计 §9.B）。
 *
 * 为什么要有它：单实例锁保证「一个引擎」，但两个 MCP 客户端（例如 DSH 插件 + 别的 IDE 插件）都想用同一个引擎时，
 * 不能各自 spawn 一个 server。桥就是那个「同一个引擎」的第二个入口：
 *
 *   客户端 A（第一个）spawn `bin\mcp.mjs --http` → 拿到端口与 token 写进锁；
 *   客户端 B 读锁 → POST 到 127.0.0.1:<port> → 共享 A 的引擎，不抢桌面。
 *
 * 三条安全口径（设计 §9.B 的 B 选项）：
 *   1. **只绑 127.0.0.1**：不对局域网开口子（桌面输入是「谁在本机谁就能动」的东西，不能裸奔）。
 *   2. **Bearer token**：token 只存在 `%TEMP%\seeact\server.lock`（本机用户可读），每次请求校验；
 *      没有 token 的请求一律 401 —— 防的是同机其它进程随手 POST，不是防本机用户（本机用户本来就能读锁）。
 *   3. **一个引擎、多条会话**：每条 HTTP 客户端（`x-seeact-session`）用 `server.makeSession()` 建自己的
 *      MCP 会话（各自的握手状态机），但 tools / definitions / state / host 是同一份 —— MCP 语义正确，
 *      引擎也只有一个。
 *
 * 帧的对应关系：一个 POST = 一条 JSON-RPC 消息。请求回 200 + 那条响应帧；通知回 202（没有响应帧，MCP 语义如此）。
 * 同一个会话的请求串行处理（rpc 层自己也有队列），不会把别人的响应帧串错。
 */
import { createServer } from 'node:http';

const BODY_LIMIT = 8 * 1024 * 1024; // 8 MB：base64 截图（1280 宽 PNG ≈ 1–3 MB）要过得去
// 闲置回收阈值：默认 10 分钟。给一个环境变量口子，是为了让小到几百毫秒的用例能验证
// 「会话被回收之后，客户端还能自己接回来」（台架 test-mcp-http 第 11 条）。它只改会话寿命，
// 不改任何工具行为。
const SESSION_IDLE_MS =
  Number(process.env.SEEACT_MCP_SESSION_IDLE_MS) > 0 ? Number(process.env.SEEACT_MCP_SESSION_IDLE_MS) : 10 * 60 * 1000;
const IDLE_SWEEP_MS = Math.min(60_000, Math.max(100, Math.round(SESSION_IDLE_MS / 4)));

/** 读请求体（超限直接 413；HTTP 桥只收 JSON-RPC 帧，没有多段/文件）。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

/**
 * 起一座 HTTP 桥。
 *
 * @param {object} options
 * @param {object} options.server   `createSeeActServer()` 的返回值（要 makeSession）
 * @param {string} options.token    随机 token（写在锁里给客户端）
 * @param {number} [options.port]   0 = 系统分配（默认）
 * @param {Function} [options.log]  日志出口（**永远不要 stdout**）
 * @param {Function} [options.onShutdown] `POST /shutdown` 通过后调它（跨平台优雅退出：
 *   Windows 上 SIGTERM 是 TerminateProcess，收不到信号处理器，进程会被硬杀、锁文件留垃圾）
 * @returns {{listen: Function, close: Function, port: number, token: string, sessions: Function, stats: object}}
 */
export function createHttpBridge({ server, token, port = 0, log = (line) => process.stderr.write(`[seeact-http] ${line}\n`), onShutdown = null }) {
  const sessions = new Map();
  const stats = { requests: 0, unauthorized: 0, sessions: 0, rejected: 0 };
  let httpServer = null;
  let listeningPort = 0;
  let idleTimer = null;

  function sessionFor(id) {
    let session = sessions.get(id);
    if (!session) {
      const holder = { write: null };
      const rpc = server.makeSession({
        // 每条 HTTP 客户端一个名字：同一个引擎里的两条连接在桌面租约上也是两个人（0.52.0 ③）。
        owner: `mcp:http:${id}`,
        write: (frame) => {
          if (holder.write) holder.write(frame);
          else log(`会话 ${id} 没有等待中的请求，丢弃一帧（${String(frame).slice(0, 80)}）`);
        },
      });
      session = { id, rpc, holder, lastSeen: Date.now(), tail: Promise.resolve() };
      sessions.set(id, session);
      stats.sessions += 1;
      log(`新会话 ${id}（共 ${sessions.size} 条；引擎仍是同一个 pid ${process.pid}）`);
    }
    session.lastSeen = Date.now();
    return session;
  }

  /** 一条消息喂给会话，取回它产生的那一帧（通知没有帧 → null）。同一会话串行。 */
  function feedSession(session, text) {
    const task = async () => {
      const frames = [];
      session.holder.write = (frame) => frames.push(frame);
      try {
        await session.rpc.feed(text);
      } finally {
        session.holder.write = null;
      }
      return frames.length ? frames[frames.length - 1] : null;
    };
    const run = session.tail.then(task, task);
    session.tail = run.catch(() => {});
    return run;
  }

  /** 通知（无 id 的合法 JSON-RPC 帧）不参与请求串行：取消必须能在长 tools/call 进行中送达。 */
  function isNotification(text) {
    try {
      const msg = JSON.parse(text);
      return !!msg && typeof msg === 'object' && !Array.isArray(msg) && typeof msg.method === 'string' && !('id' in msg);
    } catch {
      return false;
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        name: 'seeact-http-bridge',
        version: server.version,
        pid: process.pid,
        sessions: sessions.size,
        uptimeMs: Math.round(process.uptime() * 1000),
      });
      return;
    }
    if (url.pathname !== '/rpc') {
      if (url.pathname === '/shutdown' && req.method === 'POST') {
        const auth = String(req.headers.authorization ?? '');
        if (auth !== `Bearer ${token}`) {
          stats.unauthorized += 1;
          sendJson(res, 401, { error: 'unauthorized', hint: 'Authorization: Bearer <server.lock 里的 token>' });
          return;
        }
        sendJson(res, 202, { shuttingDown: true });
        // 先回 202 再收尾：客户端要知道「请求收到了」，收尾可能要几秒（停动作、关后端）。
        setTimeout(() => {
          Promise.resolve(onShutdown?.()).catch((error) => log(`/shutdown 收尾失败：${error?.message ?? error}`));
        }, 10);
        return;
      }
      sendJson(res, 404, { error: 'not found', hint: '只有 POST /rpc、POST /shutdown 与 GET /health' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed', hint: '用 POST /rpc' });
      return;
    }
    const auth = String(req.headers.authorization ?? '');
    if (auth !== `Bearer ${token}`) {
      stats.unauthorized += 1;
      sendJson(res, 401, { error: 'unauthorized', hint: 'Authorization: Bearer <server.lock 里的 token>' });
      return;
    }
    let text;
    try {
      text = await readBody(req);
    } catch (error) {
      stats.rejected += 1;
      sendJson(res, error?.statusCode === 413 ? 413 : 400, { error: 'bad request', detail: String(error?.message ?? error) });
      return;
    }
    stats.requests += 1;
    const sessionId = String(req.headers['x-seeact-session'] ?? 'default').slice(0, 64) || 'default';
    const session = sessionFor(sessionId);
    if (isNotification(text)) {
      // rpc.feed 的通知路径同步进入 handleNotification，立即 abort 对应 inflight；
      // 不把 HTTP 请求本身排在等待原 tools/call 响应的 session.tail 后面。
      await session.rpc.feed(text);
      sendJson(res, 202, { accepted: true });
      return;
    }
    const frame = await feedSession(session, text);
    if (frame === null) {
      sendJson(res, 202, { accepted: true });
      return;
    }
    sendJson(res, 200, frame);
  }

  function startIdleSweep() {
    idleTimer = setInterval(() => {
      const now = Date.now();
      for (const [id, session] of sessions) {
        if (now - session.lastSeen < SESSION_IDLE_MS) continue;
        sessions.delete(id);
        Promise.resolve(session.rpc.shutdown?.('http idle')).catch(() => {});
        const life = SESSION_IDLE_MS >= 60_000 ? `${Math.round(SESSION_IDLE_MS / 60_000)} 分钟` : `${Math.round(SESSION_IDLE_MS / 1000)} 秒`;
        log(`会话 ${id} 闲置 ${life}，已回收（共 ${sessions.size} 条）`);
      }
    }, IDLE_SWEEP_MS);
    idleTimer.unref?.();
  }

  return {
    token,
    get port() {
      return listeningPort;
    },
    sessions: () => sessions.size,
    stats,
    listen() {
      return new Promise((resolve, reject) => {
        httpServer = createServer((req, res) => {
          handle(req, res).catch((error) => {
            log(`处理请求失败：${error?.stack ?? error}`);
            try {
              sendJson(res, 500, { error: 'internal', detail: String(error?.message ?? error) });
            } catch {
              /* 已经回过 */
            }
          });
        });
        // MCP 的 tools/call 最长 120 s，HTTP 这层别比它先掐（默认 requestTimeout 300 s 兜底就够）。
        httpServer.requestTimeout = 330_000;
        httpServer.headersTimeout = 30_000;
        httpServer.once('error', reject);
        httpServer.listen(port, '127.0.0.1', () => {
          listeningPort = httpServer.address().port;
          startIdleSweep();
          log(`听在 http://127.0.0.1:${listeningPort}（只本机；Bearer token 校验；每客户端一条 MCP 会话）`);
          resolve({ port: listeningPort, url: `http://127.0.0.1:${listeningPort}` });
        });
      });
    },
    async close() {
      if (idleTimer) clearInterval(idleTimer);
      idleTimer = null;
      for (const [id, session] of sessions) {
        sessions.delete(id);
        try {
          await session.rpc.shutdown?.('http.close');
        } catch {
          /* 收尾失败不影响主流程 */
        }
      }
      await new Promise((resolve) => {
        if (!httpServer) return resolve();
        httpServer.close(() => resolve());
        // 有 keep-alive 连接时 close 要等它们断：10 s 兜底直接断
        const timer = setTimeout(() => resolve(), 10_000);
        timer.unref?.();
      });
      log(`已关闭（累计 ${stats.requests} 请求 / ${stats.sessions} 会话 / 拒绝 ${stats.unauthorized + stats.rejected}）`);
    },
  };
}
