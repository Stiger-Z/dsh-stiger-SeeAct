// DSH 执行小窗的宿主接线：
//   · withMiniWindow 把 see / act / browser 的真实执行包一层，只喂给小窗桥；
//   · createDshMiniWindow 把桥、壳子窗口、本机 HTTP 路由和 DSH 事件接起来；
//   · 所有小窗副作用都只记日志，绝不影响真实工具。
//
// 窗口壳子与路由都是 DSH 侧的东西：独立版不用这里，独立版自己的小窗在 src/web。

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isLocalRequest } from '../version-check.js';
import { toCoreOutput } from '../core/client-definitions.mjs';
import { closeMiniShellWindows, openMiniShellWindow } from '../server/shell.mjs';
import {
  assistantTextFromEvent,
  isApprovalNeeded,
  isMiniAction,
  lastAssistantText,
  sessionIdOf,
} from './actions.mjs';
import { createDshMiniBridge } from './bridge.mjs';
import { createInputSync, INPUT_SYNC_DEFAULTS } from './input-sync.mjs';
import { renderMiniPage } from './page.mjs';

export const MINI_ROUTE_BASE = '/dsh-stiger-SeeAct/mini';
export const INPUT_SYNC_CLIENT_BASE = '/dsh-stiger-SeeAct/input-sync';
export const MINI_CONTROL_CLIENT_BASE = '/dsh-stiger-SeeAct/mini-control';

const MAX_BODY_BYTES = 16 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_TEXT = 4000;
const CSP = (nonce) =>
  `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

function shortError(error, max = 200) {
  const text = String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function report(log, message, detail) {
  try {
    if (typeof log !== 'function') return;
    const suffix = detail == null || detail === '' ? '' : `：${shortError(detail)}`;
    log(`小窗：${message}${suffix}`);
  } catch {
    /* 日志失败也不能影响小窗或工具 */
  }
}

function normalizeBase(base) {
  const text = typeof base === 'string' && base ? base : MINI_ROUTE_BASE;
  const trimmed = text.replace(/\/+$/, '');
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function tokenEquals(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function requestToken(request, path) {
  let url;
  try {
    url = new URL(String(request?.url ?? ''), 'http://127.0.0.1');
  } catch {
    return null;
  }
  if (url.pathname !== path) return null;
  const token = url.searchParams.get('t');
  return typeof token === 'string' ? token : null;
}

function authorized(request, path, token) {
  try {
    if (!isLocalRequest(request)) return false;
  } catch {
    return false;
  }
  return tokenEquals(token, requestToken(request, path));
}

function writeJson(response, status, body, extra = {}) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  response.end(text);
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    request.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.length;
      if (size > limit) {
        finish(reject, Object.assign(new Error('TOO_LARGE'), { code: 'TOO_LARGE' }));
        return;
      }
      chunks.push(buffer);
    });
    request.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')));
    request.on('error', (error) => finish(reject, error));
    request.on('aborted', () => finish(reject, Object.assign(new Error('ABORTED'), { code: 'ABORTED' })));
  });
}

/** 读 JSON 请求体；出错时已回响应并返回 null。 */
async function readJsonRequest(request, response, limit = MAX_JSON_BYTES, tooLargeMessage = '这一条内容太大了。') {
  let raw;
  try {
    raw = await readBody(request, limit);
  } catch (error) {
    if (error?.code === 'TOO_LARGE') {
      writeJson(response, 413, { ok: false, error: 'TOO_LARGE', message: tooLargeMessage }, { connection: 'close' });
    } else {
      writeJson(response, 400, { ok: false, error: 'BAD_BODY', message: '没读完请求内容。' });
    }
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw || '{}');
  } catch {
    writeJson(response, 400, { ok: false, error: 'BAD_JSON', message: '发来的内容不是有效的 JSON。' });
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    writeJson(response, 400, { ok: false, error: 'BAD_JSON', message: '发来的内容不是有效的 JSON 对象。' });
    return null;
  }
  return parsed;
}

/**
 * 给宿主路由用的处理函数（纯函数，方便单测）。
 * 旧宿主只拿到六条；传入 inputSync 后多出共享草稿的五条。
 */
export function buildMiniHandlers({
  bridge,
  token,
  inputSync = null,
  renderPage = renderMiniPage,
  base = MINI_ROUTE_BASE,
  log = () => {},
} = {}) {
  if (!bridge) throw new Error('buildMiniHandlers 需要 bridge');
  if (!token) throw new Error('buildMiniHandlers 需要 token');
  const root = normalizeBase(base);

  function deny(response) {
    writeJson(response, 403, { ok: false, error: 'FORBIDDEN', message: '这条小窗请求不被接受。' });
  }

  function guard(request, response, path, method) {
    if (!authorized(request, path, token)) {
      deny(response);
      return false;
    }
    if (String(request?.method ?? '').toUpperCase() !== method) {
      writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED', message: '这个地址只收 ' + method + '。' }, { allow: method });
      return false;
    }
    return true;
  }

  const page = {
    path: root,
    handler(request, response) {
      if (!guard(request, response, root, 'GET')) return;
      const nonce = randomBytes(18).toString('base64url');
      let html;
      try {
        html = renderPage({ token, nonce, base: root });
      } catch (error) {
        report(log, '渲染页面失败', error);
        writeJson(response, 500, { ok: false, error: 'PAGE_FAILED', message: '小窗页面没画出来。' });
        return;
      }
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': CSP(nonce),
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
      });
      response.end(html);
    },
  };

  const state = {
    path: `${root}/state`,
    async handler(request, response) {
      if (!guard(request, response, state.path, 'GET')) return;
      try {
        const snap = await bridge.snapshot();
        const payload = snap && typeof snap === 'object' ? { ...snap } : {};
        if (inputSync) {
          try {
            payload.input = await inputSync.stateForMini();
          } catch (error) {
            report(log, '读取共享草稿状态失败', error);
            payload.input = {
              connected: false, ready: false, phase: 'error', text: '',
              epoch: 0, seq: 0, ackSeq: 0, attachments: [], pendingFiles: [],
              removing: [], submitting: false, busy: false, fileError: '共享草稿暂时不可用。',
            };
          }
        }
        writeJson(response, 200, payload);
      } catch (error) {
        report(log, '读取状态失败', error);
        writeJson(response, 500, { ok: false, error: 'STATE_FAILED', message: '小窗没读到执行状态。' });
      }
    },
  };

  const send = {
    path: `${root}/send`,
    async handler(request, response) {
      if (!guard(request, response, send.path, 'POST')) return;
      let raw;
      try {
        raw = await readBody(request, MAX_BODY_BYTES);
      } catch (error) {
        if (error?.code === 'TOO_LARGE') {
          writeJson(response, 413, { ok: false, error: 'TOO_LARGE', message: '这一条太长了。' }, { connection: 'close' });
        } else {
          writeJson(response, 400, { ok: false, error: 'BAD_BODY', message: '没读完小窗发来的内容。' });
        }
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw || '{}');
      } catch {
        writeJson(response, 400, { ok: false, error: 'BAD_JSON', message: '小窗发来的内容不是有效的 JSON。' });
        return;
      }
      const text = typeof parsed?.text === 'string' ? parsed.text : '';
      try {
        writeJson(response, 200, await bridge.send(text));
      } catch (error) {
        report(log, '发送失败', error);
        writeJson(response, 500, { ok: false, error: 'SEND_FAILED', message: '没发出去。' });
      }
    },
  };

  const stop = {
    path: `${root}/stop`,
    async handler(request, response) {
      if (!guard(request, response, stop.path, 'POST')) return;
      try {
        writeJson(response, 200, await bridge.stop());
      } catch (error) {
        report(log, '停止失败', error);
        writeJson(response, 500, { ok: false, error: 'STOP_FAILED', message: '没停成。' });
      }
    },
  };

  const queue = {
    path: `${root}/queue`,
    async handler(request, response) {
      if (!guard(request, response, queue.path, 'POST')) return;
      const parsed = await readJsonRequest(request, response, MAX_JSON_BYTES, '这一条太长了。');
      if (!parsed) return;
      const id = typeof parsed?.id === 'string' ? parsed.id.trim() : '';
      const action = parsed?.action === 'remove' || parsed?.action === 'steer' || parsed?.action === 'edit'
        ? parsed.action
        : '';
      if (!id || !action) {
        writeJson(response, 400, { ok: false, error: 'BAD_REQUEST', message: '没认准要动哪一条排队。' });
        return;
      }
      const stale = typeof inputSync?.checkEpoch === 'function' ? inputSync.checkEpoch(parsed) : null;
      if (stale) {
        writeJson(response, 200, stale);
        return;
      }
      let payload = action;
      if (action === 'edit') {
        const text = typeof parsed?.text === 'string' ? parsed.text : '';
        if (!text.trim()) {
          writeJson(response, 400, { ok: false, error: 'EMPTY_EDIT', message: '编辑内容不能是空的。' });
          return;
        }
        payload = { kind: 'edit', text };
      }
      try {
        writeJson(response, 200, await bridge.updateQueue(id, payload));
      } catch (error) {
        report(log, '队列操作失败', error);
        writeJson(response, 500, { ok: false, error: 'QUEUE_FAILED', message: '没改成。' });
      }
    },
  };

  const expand = {
    path: `${root}/expand`,
    async handler(request, response) {
      if (!guard(request, response, expand.path, 'POST')) return;
      try {
        writeJson(response, 200, await bridge.expand());
      } catch (error) {
        report(log, '展开失败', error);
        writeJson(response, 500, { ok: false, error: 'EXPAND_FAILED', message: '没展开成。' });
      }
    },
  };

  if (!inputSync) return { page, state, send, queue, stop, expand };

  const draft = {
    path: `${root}/draft`,
    async handler(request, response) {
      if (!guard(request, response, draft.path, 'POST')) return;
      const parsed = await readJsonRequest(request, response, MAX_JSON_BYTES, '草稿太长了。');
      if (!parsed) return;
      try {
        writeJson(response, 200, inputSync.setDraft(parsed));
      } catch (error) {
        report(log, '同步草稿失败', error);
        writeJson(response, 500, { ok: false, error: 'DRAFT_FAILED', message: '草稿没同步上。' });
      }
    },
  };

  const upload = {
    path: `${root}/upload`,
    async handler(request, response) {
      if (!guard(request, response, upload.path, 'POST')) return;
      // base64 会把 12 MB 撑到约 16 MB，留一点 JSON 外壳的余量。
      const parsed = await readJsonRequest(
        request,
        response,
        INPUT_SYNC_DEFAULTS.MAX_BODY_BYTES,
        '这个附件太大了。',
      );
      if (!parsed) return;
      try {
        writeJson(response, 200, inputSync.addUpload(parsed));
      } catch (error) {
        report(log, '接收附件失败', error);
        writeJson(response, 500, { ok: false, error: 'UPLOAD_FAILED', message: '附件没传上。' });
      }
    },
  };

  const remove = {
    path: `${root}/remove`,
    async handler(request, response) {
      if (!guard(request, response, remove.path, 'POST')) return;
      const parsed = await readJsonRequest(request, response, MAX_JSON_BYTES, '请求太大了。');
      if (!parsed) return;
      try {
        writeJson(response, 200, inputSync.removeAttachment(parsed));
      } catch (error) {
        report(log, '删除附件失败', error);
        writeJson(response, 500, { ok: false, error: 'REMOVE_FAILED', message: '附件没删成。' });
      }
    },
  };

  const submit = {
    path: `${root}/submit`,
    async handler(request, response) {
      if (!guard(request, response, submit.path, 'POST')) return;
      const parsed = await readJsonRequest(request, response, MAX_JSON_BYTES, '草稿太长了。');
      if (!parsed) return;
      try {
        writeJson(response, 200, await inputSync.submitDraft(parsed));
      } catch (error) {
        report(log, '提交共享草稿失败', error);
        writeJson(response, 500, { ok: false, error: 'SUBMIT_FAILED', message: '提交没送出去。' });
      }
    },
  };

  const steerQueue = {
    path: `${root}/steer-queue`,
    async handler(request, response) {
      if (!guard(request, response, steerQueue.path, 'POST')) return;
      let parsed = {};
      if (inputSync) {
        parsed = await readJsonRequest(request, response, MAX_JSON_BYTES, '请求太大了。');
        if (!parsed) return;
        const stale = typeof inputSync.checkEpoch === 'function' ? inputSync.checkEpoch(parsed) : null;
        if (stale) {
          writeJson(response, 200, stale);
          return;
        }
      }
      if (typeof bridge.steerQueued !== 'function') {
        writeJson(response, 200, { ok: false, error: 'UNSUPPORTED', message: '当前宿主还不能全部插话，请到主窗处理。' });
        return;
      }
      try {
        writeJson(response, 200, await bridge.steerQueued());
      } catch (error) {
        report(log, '全部插话失败', error);
        writeJson(response, 500, { ok: false, error: 'STEER_FAILED', message: '没插成。' });
      }
    },
  };

  return { page, state, send, queue, stop, expand, draft, upload, remove, submit, steerQueue };
}

/**
 * 在一个已经就绪的 webServer 上挂小窗路由；注册到一半失败会清掉前面已挂的。
 * 六条基础路由是必选的；共享草稿的五条只有 handlers 里带了才挂。
 */
export function mountMiniRoutes(webServer, handlers) {
  if (!webServer || typeof webServer.register !== 'function') {
    throw new Error('webServer 不可用');
  }
  const disposers = [];
  try {
    const keys = ['page', 'state', 'send', 'queue', 'stop', 'expand'];
    for (const key of ['draft', 'upload', 'remove', 'submit', 'steerQueue']) {
      if (handlers?.[key]) keys.push(key);
    }
    for (const key of keys) {
      const item = handlers?.[key];
      if (!item || typeof item.handler !== 'function') throw new Error(`缺少小窗路由 ${key}`);
      disposers.push(webServer.register({ kind: 'exact', path: item.path, auth: 'anonymous', handler: item.handler }));
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try { dispose?.(); } catch { /* 已经清掉 */ }
    }
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const dispose of disposers.reverse()) {
      try { dispose?.(); } catch { /* 已经清掉 */ }
    }
  };
}

/**
 * DSH 客户端半侧用的两条本机路由（默认 auth + isLocalRequest，不带小窗 token）。
 * 客户端只可读写“当前执行中的那条会话”的草稿；sessionId 由宿主从绑定里给。
 */
export function mountInputSyncClientRoutes(webServer, inputSync, { base = INPUT_SYNC_CLIENT_BASE, log = () => {} } = {}) {
  if (!webServer || typeof webServer.register !== 'function') throw new Error('webServer 不可用');
  if (!inputSync || typeof inputSync.poll !== 'function' || typeof inputSync.push !== 'function') {
    throw new Error('inputSync 不可用');
  }
  const root = normalizeBase(base);
  const routes = [
    { path: `${root}/client`, run: (body) => inputSync.poll(body) },
    { path: `${root}/client/push`, run: (body) => inputSync.push(body) },
  ];
  const disposers = [];
  try {
    for (const item of routes) {
      const handler = async (request, response) => {
        let local = false;
        try { local = isLocalRequest(request); } catch { local = false; }
        if (!local) {
          writeJson(response, 403, { ok: false, error: 'FORBIDDEN', message: '这条请求只接受本机 DSH 客户端。' });
          return;
        }
        if (String(request?.method ?? '').toUpperCase() !== 'POST') {
          writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED', message: '这个地址只收 POST。' }, { allow: 'POST' });
          return;
        }
        const parsed = await readJsonRequest(request, response, MAX_JSON_BYTES, '请求太大了。');
        if (!parsed) return;
        try {
          const result = await item.run(parsed);
          if (!response.writableEnded) writeJson(response, 200, result);
        } catch (error) {
          report(log, '共享草稿客户端路由失败', error);
          if (!response.writableEnded) {
            writeJson(response, 500, { ok: false, error: 'INPUT_SYNC_FAILED', message: '共享草稿没处理成。' });
          }
        }
      };
      // 不写 auth：沿用宿主默认的登录态校验；路由内再加本机地址校验。
      disposers.push(webServer.register({ kind: 'exact', path: item.path, handler }));
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try { dispose?.(); } catch { /* 已经清掉 */ }
    }
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const dispose of disposers.reverse()) {
      try { dispose?.(); } catch { /* 已经清掉 */ }
    }
  };
}

/**
 * 输入栏三态控件（关 / 自动 / 开）的本机路由：
 *   GET  ?sessionId=…  读当前档位 + 这个会话的小窗是否开着（不回传 sessionId）；
 *   POST {action:'mode', mode:'auto'|'off'} 换档并尽力落盘；
 *   POST {action:'open', sessionId:'…'}      一次性手动开窗（不改档位）。
 * 沿用宿主默认登录态校验；路由内再要求本机地址。三态控件挂不上不影响工具与小窗本身。
 */
export function buildMiniControlHandlers({
  bridge,
  mode = () => 'auto',
  setMode = null,
  modeState = () => ({}),
  base = MINI_CONTROL_CLIENT_BASE,
  log = () => {},
} = {}) {
  if (!bridge || typeof bridge.isOpenFor !== 'function') {
    throw new Error('buildMiniControlHandlers 需要 bridge');
  }
  const root = normalizeBase(base);

  const readMode = () => {
    try {
      const value = typeof mode === 'function' ? mode() : mode;
      return value === 'off' ? 'off' : 'auto';
    } catch {
      return 'auto';
    }
  };
  const readState = () => {
    let state = null;
    try { state = typeof modeState === 'function' ? modeState() : modeState; } catch { state = null; }
    return {
      persisted: state?.persisted === true ? true : state?.persisted === false ? false : null,
      message: typeof state?.error === 'string' && state.error ? state.error : null,
    };
  };
  const openFor = (sessionId) => {
    try { return Boolean(sessionId) && bridge.isOpenFor(sessionId) === true; } catch { return false; }
  };
  const urlOf = (request) => {
    try { return new URL(String(request?.url ?? ''), 'http://127.0.0.1'); } catch { return null; }
  };

  const handler = async (request, response) => {
    try {
      let local = false;
      try { local = isLocalRequest(request); } catch { local = false; }
      if (!local) {
        writeJson(response, 403, { ok: false, error: 'FORBIDDEN', message: '这条请求只接受本机 DSH 客户端。' });
        return;
      }
      const method = String(request?.method ?? 'GET').toUpperCase();
      const url = urlOf(request);
      const sessionId = url?.searchParams.get('sessionId') ?? '';
      if (method === 'GET') {
        writeJson(response, 200, {
          ok: true,
          mode: readMode(),
          open: openFor(sessionId),
          ...readState(),
        });
        return;
      }
      if (method !== 'POST') {
        writeJson(response, 405, {
          ok: false,
          error: 'METHOD_NOT_ALLOWED',
          message: '读状态用 GET，换档或开窗用 POST。',
        }, { allow: 'GET, POST' });
        return;
      }
      const parsed = await readJsonRequest(request, response, MAX_BODY_BYTES, '这次请求太大了。');
      if (!parsed) return;
      if (parsed.action === 'mode') {
        const target = parsed.mode === 'auto' || parsed.mode === 'off' ? parsed.mode : null;
        if (!target) {
          writeJson(response, 400, { ok: false, error: 'BAD_MODE', message: '只认关（off）和自动（auto）。' });
          return;
        }
        if (typeof setMode !== 'function') {
          const state = readState();
          writeJson(response, 200, {
            ok: true,
            mode: readMode(),
            open: openFor(sessionId),
            persisted: false,
            message: state.message || '这个宿主不让插件改配置：这次运行有效，重启后回到默认。',
          });
          return;
        }
        let result;
        try {
          result = await setMode(target);
        } catch (error) {
          report(log, '保存三态开关失败', error);
          writeJson(response, 500, { ok: false, error: 'MODE_FAILED', message: '开关没保存成。' });
          return;
        }
        if (result && result.ok === false) {
          writeJson(response, 400, {
            ok: false,
            error: result.error || 'BAD_MODE',
            message: result.message || '这个档位没换成。',
          });
          return;
        }
        const state = readState();
        const resultMode = result?.mode === 'off' ? 'off' : result?.mode === 'auto' ? 'auto' : readMode();
        const persisted = result?.persisted === true ? true : result?.persisted === false ? false : state.persisted;
        writeJson(response, 200, {
          ok: true,
          mode: resultMode,
          open: openFor(sessionId),
          persisted,
          message: typeof result?.message === 'string' && result.message
            ? result.message
            : state.message,
        });
        return;
      }
      if (parsed.action === 'open') {
        const target = typeof parsed.sessionId === 'string' ? parsed.sessionId.trim() : '';
        if (!target) {
          writeJson(response, 400, { ok: false, error: 'BAD_SESSION', message: '没认准要开窗的会话。' });
          return;
        }
        let result;
        try {
          result = await bridge.openManual(target);
        } catch (error) {
          report(log, '手动开窗失败', error);
          writeJson(response, 500, { ok: false, error: 'OPEN_FAILED', message: '执行小窗没打开。' });
          return;
        }
        const state = readState();
        if (!result || result.ok === false) {
          writeJson(response, 200, {
            ok: false,
            error: result?.error || 'OPEN_FAILED',
            message: result?.message || '执行小窗没打开。',
            mode: readMode(),
            open: openFor(target),
          });
          return;
        }
        writeJson(response, 200, {
          ok: true,
          mode: readMode(),
          open: openFor(target),
          ...(result.pending === true ? { pending: true } : {}),
          ...(result.alreadyOpen === true ? { alreadyOpen: true } : {}),
          ...state,
        });
        return;
      }
      writeJson(response, 400, { ok: false, error: 'BAD_ACTION', message: '只认换档（mode）和开窗（open）。' });
    } catch (error) {
      report(log, '三态控件路由失败', error);
      if (!response.writableEnded) {
        writeJson(response, 500, { ok: false, error: 'CONTROL_FAILED', message: '三态控件没处理成。' });
      }
    }
  };

  return { path: root, handler };
}

/**
 * 挂三态控件的本机路由（默认 auth + 路由内 isLocalRequest，不带小窗 token）。
 */
export function mountMiniControlClientRoutes(webServer, control, { log = () => {} } = {}) {
  if (!webServer || typeof webServer.register !== 'function') throw new Error('webServer 不可用');
  if (!control || typeof control.handler !== 'function' || typeof control.path !== 'string') {
    throw new Error('三态控件路由不可用');
  }
  try {
    const dispose = webServer.register({ kind: 'exact', path: control.path, handler: control.handler });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try { dispose?.(); } catch { /* 已经清掉 */ }
    };
  } catch (error) {
    report(log, '挂三态控件路由失败', error);
    throw error;
  }
}

/**
 * 把工具包一层，让真实执行前后只通知小窗桥。
 * `log` 是单参数日志函数；`tracked` 不成立时和原定义完全一样。
 * `enabled` 是每次执行前现读的开关（函数可收 sessionId 或布尔，默认开）；
 * 关闭时完全不触达桥，工具照常执行。调用方可以让「已经手动开着的小窗」继续被跟踪。
 */
export function withMiniWindow(definition, {
  bridge = null,
  log = () => {},
  enabled = true,
  settleTimeoutMs = 4000,
} = {}) {
  if (!definition || typeof definition.execute !== 'function') return definition;
  if (!bridge) return definition;
  const waitLimit = Number.isFinite(settleTimeoutMs) && settleTimeoutMs > 0 ? settleTimeoutMs : 4000;
  const isEnabled = (sessionId) => {
    try {
      const value = typeof enabled === 'function' ? enabled(sessionId) : enabled;
      return value !== false;
    } catch (error) {
      report(log, '读取 dshMiniWindow 开关失败，按默认开处理', error);
      return true;
    }
  };
  const invoke = (method, ...args) => {
    try {
      const fn = bridge?.[method];
      if (typeof fn !== 'function') return;
      const result = fn(...args);
      if (result && typeof result.catch === 'function') {
        result.catch((error) => report(log, `桥接 ${method} 失败`, error));
      }
    } catch (error) {
      report(log, `桥接 ${method} 失败`, error);
    }
  };
  // 真实动作和桥的收主窗走同一条串行 MCP 会话：先发先跑。动作发出前先等「收主窗」落定，
  // 否则小窗已经弹出来、主窗还在屏上（直到收主窗排到动作后面才执行）。桥没有这个钩子、
  // 或者等失败/等太久，都只记日志，绝不拦真实工具。
  const waitForHostSettled = async (sid) => {
    let settle = null;
    try {
      const fn = bridge?.settleHostForAction;
      if (typeof fn !== 'function') return;
      settle = fn(sid);
    } catch (error) {
      report(log, '等待收起主窗失败', error);
      return;
    }
    if (!settle || typeof settle.then !== 'function') return;
    let timer = null;
    try {
      await Promise.race([
        settle.catch((error) => report(log, '等待收起主窗失败', error)),
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitLimit);
        }),
      ]);
    } catch (error) {
      report(log, '等待收起主窗失败', error);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  return {
    ...definition,
    async execute(args, exec) {
      let tracked = false;
      let sessionId = null;
      try {
        sessionId = sessionIdOf(exec);
        tracked = Boolean(isEnabled(sessionId) && sessionId && isMiniAction(definition.name, args));
        if (tracked) invoke('onToolStart', sessionId, { tool: definition.name, args });
      } catch (error) {
        tracked = false;
        report(log, '识别动作失败', error);
      }

      if (tracked) await waitForHostSettled(sessionId);

      let output;
      try {
        output = await definition.execute.call(definition, args, exec);
      } catch (error) {
        if (tracked) invoke('onToolEnd', sessionId, { tool: definition.name, args, ok: false, code: error?.code ?? 'THROW' });
        throw error;
      }

      if (tracked) {
        try {
          const meta = output?.meta && typeof output.meta === 'object' ? output.meta : {};
          const code = meta.code ?? meta.error ?? null;
          const ok = meta.ok !== false && !code;
          invoke('onToolEnd', sessionId, { tool: definition.name, args, ok, code, output });
          if (isApprovalNeeded(output)) invoke('onApprovalRequired', sessionId);
        } catch (error) {
          report(log, '更新动作结果失败', error);
        }
      }
      return output;
    },
  };
}

function resolveOrigin(webServer) {
  if (!webServer) return '';
  if (typeof webServer.getOrigin === 'function') {
    try {
      const origin = webServer.getOrigin();
      if (typeof origin === 'string' && origin) return origin.replace(/\/+$/, '');
    } catch {
      /* 还没 listen 绑定端口：下一轮再问 */
    }
  }
  try {
    const port = Number(webServer.port);
    if (Number.isInteger(port) && port > 0 && typeof webServer.host === 'string' && webServer.host) {
      let host = webServer.host;
      if (host === '0.0.0.0') host = '127.0.0.1';
      else if (host === '::') host = '::1';
      if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
      const protocol = webServer.protocol === 'https:' ? 'https:' : 'http:';
      return `${protocol}//${host}:${port}`;
    }
  } catch {
    /* 读不到就不开窗 */
  }
  return '';
}

function serviceFrom(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const value = ctx.get(name);
      if (value) return value;
    }
  } catch {
    /* 服务还没就绪 */
  }
  return null;
}

function targetHostId() {
  const pid = Number(process.ppid);
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

function subscribe(ctx, event, handler, log) {
  try {
    if (!ctx || typeof ctx.on !== 'function') return null;
    const off = ctx.on(event, handler);
    if (typeof off === 'function') return off;
    if (off && typeof off.dispose === 'function') return () => off.dispose();
  } catch (error) {
    report(log, `订阅 ${event} 失败`, error);
  }
  return null;
}

/**
 * DSH 执行小窗的宿主实例。
 * 传入的依赖都可替换（测试用）；默认用真实 webServer、sessionController、壳子与 MCP 通道。
 */
export function createDshMiniWindow({
  ctx = null,
  surface = null,
  log = () => {},
  renderPage = renderMiniPage,
  openWindow = openMiniShellWindow,
  closeWindows = closeMiniShellWindows,
  base = MINI_ROUTE_BASE,
  timeoutMs = 3000,
  now = () => Date.now(),
  newRequestId = () => randomUUID(),
  subscribeEvents = true,
  enabled = true,
  mode = () => 'auto',
  setMode = null,
  modeState = () => ({}),
} = {}) {
  const token = randomBytes(24).toString('base64url');
  const root = normalizeBase(base);
  let sessionController = null;
  let webServer = null;
  let lastOrigin = '';
  let routesMounted = false;
  let releaseRoutes = null;
  let stopInject = null;
  let handlers = null;
  let controlHandlers = null;
  let disposed = false;
  const offs = [];

  function currentController() {
    if (!sessionController) sessionController = serviceFrom(ctx, 'sessionController');
    return sessionController;
  }

  function currentWebServer() {
    if (!webServer) webServer = serviceFrom(ctx, 'webServer');
    return webServer;
  }

  function timeoutSignal() {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(timeoutMs);
    }
    return undefined;
  }

  const session = {
    async state(sessionId) {
      const controller = currentController();
      if (!controller || typeof controller.state !== 'function') throw new Error('会话服务还没就绪');
      const state = await controller.state({ sessionId }, timeoutSignal());
      const running = typeof state?.running === 'boolean'
        ? state.running
        : state?.active === true;
      const pendingInput = Array.isArray(state?.pendingInput)
        ? state.pendingInput
        : state?.pendingInput == null || state.pendingInput === ''
          ? []
          : [state.pendingInput];
      return { running, queue: state?.queue ?? null, pendingInput };
    },
    async recentAssistantText(sessionId) {
      const controller = currentController();
      if (!controller || typeof controller.events !== 'function') return '';
      const page = await controller.events(
        { address: { kind: 'session', sessionId }, maxMessages: 8 },
        timeoutSignal(),
      );
      const records = Array.isArray(page)
        ? page
        : page?.records ?? page?.items ?? page?.events ?? [];
      return lastAssistantText(records);
    },
    async sendText(sessionId, text, { requestId } = {}) {
      const controller = currentController();
      if (!controller || typeof controller.prompt !== 'function') {
        return { ok: false, error: '会话服务还没就绪' };
      }
      const result = await controller.prompt(
        {
          requestId: requestId ?? newRequestId(),
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        },
        timeoutSignal(),
      );
      if (result && result.accepted === false) return { ok: false, error: '宿主没有接受这条消息' };
      return result ?? { ok: true };
    },
    async cancel(sessionId) {
      const controller = currentController();
      if (!controller || typeof controller.cancel !== 'function') {
        return { ok: false, error: '会话服务还没就绪' };
      }
      // sessionController.cancel 是同步的，而且没有 signal 参数。
      const result = controller.cancel({ sessionId });
      if (result && result.accepted === false) return { ok: false, error: '宿主没能停下这一轮' };
      return result ?? { ok: true };
    },
    async updateQueue(sessionId, itemId, action) {
      const controller = currentController();
      if (!controller || typeof controller.updateQueue !== 'function') {
        return { ok: false, error: '会话服务还没就绪' };
      }
      const result = await controller.updateQueue({ sessionId, itemId, action });
      if (result && result.accepted === false) return { ok: false, error: '宿主没有接受这次排队修改' };
      return result ?? { ok: true };
    },
  };

  async function hostAction(action, extra) {
    const transport = surface?.transport;
    if (!transport || typeof transport.callTool !== 'function') {
      return { ok: false, error: '没有可用的动作通道' };
    }
    const args = { action, ...(extra && typeof extra === 'object' ? extra : {}) };
    const pid = targetHostId();
    if (pid) args.pid = pid;
    const result = await transport.callTool('act', args);
    const output = await toCoreOutput('act', result, null);
    return output?.meta && typeof output.meta === 'object' ? output.meta : {};
  }

  function miniUrl() {
    const ws = currentWebServer();
    const origin = resolveOrigin(ws);
    if (origin) lastOrigin = origin;
    const useOrigin = origin || lastOrigin;
    if (!useOrigin || !routesMounted) return '';
    return `${useOrigin}${root}?t=${encodeURIComponent(token)}`;
  }

  async function openShell(url) {
    if (disposed || !routesMounted) {
      report(log, '路由还没挂好，暂不开窗');
      return { ok: false, error: '路由还没挂好，暂不开窗' };
    }
    if (!url) {
      report(log, '还拿不到本机地址，暂不开窗');
      return { ok: false, error: '还拿不到本机地址，暂不开窗' };
    }
    let started;
    try {
      started = openWindow(url);
    } catch (error) {
      report(log, '启动小窗失败', error);
      return { ok: false, error: shortError(error) || '启动小窗失败' };
    }
    if (!started || started.ok === false) {
      report(log, `启动小窗失败：${shortError(started?.error ?? '没有回执')}`);
      return { ok: false, error: shortError(started?.error ?? '没有回执') };
    }
    if (started.ready && typeof started.ready.then === 'function') {
      try {
        if ((await started.ready) === false) {
          report(log, '没等到小窗就绪信号（窗口没起来，或 WebView2 初始化失败）');
          return { ok: false, error: '没等到小窗就绪信号（窗口没起来，或 WebView2 初始化失败）' };
        }
      } catch (error) {
        report(log, '等待小窗启动失败', error);
        return { ok: false, error: shortError(error) || '等待小窗启动失败' };
      }
    }
    return { ok: true, exited: started.exited };
  }

  const bridge = createDshMiniBridge({
    session,
    window: { open: openShell },
    host: {
      hide: () => hostAction('hideHost'),
      restore: () => hostAction('restoreHost'),
      // 60s 续租走 hideHost 的内部参数 `hostRenew`：只续 TTL，不再收回用户已还原的主窗。
      // 不新增模型可见的动作名/参数（工具定义没变，模型看不到这个内部开关）。
      renew: () => hostAction('hideHost', { hostRenew: true }),
    },
    url: miniUrl,
    log: (message, detail) => report(log, message, detail),
    now,
    newRequestId,
  });
  const inputSync = createInputSync({
    bridge,
    now,
    log: (message, error) => report(log, message, error),
  });

  function ensureHandlers() {
    if (!handlers) {
      handlers = buildMiniHandlers({ bridge, inputSync, token, renderPage, base: root, log });
    }
    return handlers;
  }

  function ensureControlHandlers() {
    if (!controlHandlers) {
      controlHandlers = buildMiniControlHandlers({ bridge, mode, setMode, modeState, log });
    }
    return controlHandlers;
  }

  function wireServices() {
    if (disposed) return;
    try {
      if (releaseRoutes) {
        const previous = releaseRoutes;
        releaseRoutes = null;
        routesMounted = false;
        previous();
      }
      const ws = currentWebServer();
      if (!ws) return;
      const disposeRoutes = mountMiniRoutes(ws, ensureHandlers());
      let disposeClientRoutes = null;
      let disposeControlRoutes = null;
      try {
        disposeClientRoutes = mountInputSyncClientRoutes(ws, inputSync, { log });
        disposeControlRoutes = mountMiniControlClientRoutes(ws, ensureControlHandlers(), { log });
      } catch (error) {
        try { disposeClientRoutes?.(); } catch { /* 已经清掉 */ }
        try { disposeRoutes?.(); } catch { /* 已经清掉 */ }
        throw error;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try { disposeControlRoutes?.(); } catch { /* 已卸下 */ }
        try { disposeClientRoutes?.(); } catch { /* 已卸下 */ }
        try { disposeRoutes?.(); } catch { /* 已卸下 */ }
        if (releaseRoutes === release) {
          releaseRoutes = null;
          routesMounted = false;
        }
      };
      releaseRoutes = release;
      routesMounted = true;
      const origin = resolveOrigin(ws);
      if (origin) lastOrigin = origin;
    } catch (error) {
      routesMounted = false;
      report(log, '挂路由失败（工具照常可用）', error);
    }
  }

  if (ctx && typeof ctx.inject === 'function') {
    try {
      const fiber = ctx.inject(['webServer', 'sessionController'], (webCtx) => {
        if (disposed) return;
        sessionController = webCtx.get?.('sessionController') ?? serviceFrom(webCtx, 'sessionController');
        webServer = webCtx.get?.('webServer') ?? serviceFrom(webCtx, 'webServer');
        // 路由的清理交给 Cordis；effect 先执行回调（拿到返回值）再在卸载时调用它。
        wireServices();
        if (releaseRoutes && webCtx && typeof webCtx.effect === 'function') {
          webCtx.effect(() => releaseRoutes);
        }
      });
      if (typeof fiber === 'function') stopInject = fiber;
      else if (fiber && typeof fiber.dispose === 'function') stopInject = () => fiber.dispose();
      else if (fiber && typeof fiber.stop === 'function') stopInject = () => fiber.stop();
    } catch (error) {
      report(log, '注入服务失败（工具照常可用）', error);
    }
  } else {
    // 没有 Cordis 注入时（测试或命令行宿主），直接尝试读已有服务。
    wireServices();
  }

  if (subscribeEvents && ctx && typeof ctx.on === 'function') {
    const offMessage = subscribe(ctx, 'session/event', (sessionValue, event) => {
      try {
        if (!sessionValue || typeof sessionValue.id !== 'string') return;
        if (!event) return;
        if (event.type === 'tool/call') {
          const toolName = typeof event.data?.name === 'string' ? event.data.name : '';
          if (toolName) bridge.onOtherToolCall(sessionValue.id, toolName);
          return;
        }
        if (event.type !== 'assistant/message') return;
        const text = assistantTextFromEvent(event);
        if (text) bridge.onAssistantMessage(sessionValue.id, text);
      } catch (error) {
        report(log, '处理会话事件失败', error);
      }
    }, log);
    if (offMessage) offs.push(offMessage);

    const offApiStatus = subscribe(ctx, 'api-session/status', function (sessionId, running) {
      try {
        if (typeof sessionId !== 'string' || !sessionId) return;
        if (typeof running !== 'boolean') return;
        bridge.onAgentStatus(sessionId, running ? 'running' : 'idle');
      } catch (error) {
        report(log, '处理会话状态失败', error);
      }
    }, log);
    if (offApiStatus) offs.push(offApiStatus);

    const offAgentStatus = subscribe(ctx, 'agent/status', (payload) => {
      try {
        if (!payload || typeof payload !== 'object') {
          if (typeof payload === 'string') return;
          return;
        }
        const id = payload.agent?.id ?? payload.sessionId ?? null;
        if (typeof id !== 'string' || !id) return;
        const status = payload.status;
        if (status === 'running' || status === 'idle' || status === 'stopped') {
          bridge.onAgentStatus(id, status);
        }
      } catch (error) {
        report(log, '处理代理状态失败', error);
      }
    }, log);
    if (offAgentStatus) offs.push(offAgentStatus);
  }

  const wrapped = (definition) => withMiniWindow(definition, { bridge, log, enabled });

  async function dispose() {
    if (disposed) return;
    disposed = true;
    try {
      // ctx.inject() 返回 Cordis Fiber，它的 dispose() 是异步的；必须等完，否则卸载后的
      // 清理会被丢在后面，拒绝还会变成未处理的 Promise。
      await Promise.resolve(stopInject?.());
    } catch (error) {
      report(log, '停止服务注入失败', error);
    }
    stopInject = null;
    try { releaseRoutes?.(); } catch (error) { report(log, '卸下小窗路由失败', error); }
    releaseRoutes = null;
    for (const off of offs.splice(0)) {
      try { off(); } catch { /* 已经退订 */ }
    }
    try { inputSync.dispose(); } catch (error) { report(log, '收尾共享草稿失败', error); }
    try { await bridge.dispose(); } catch (error) { report(log, '收尾小窗桥失败', error); }
    try { closeWindows(); } catch (error) { report(log, '关小窗壳子失败', error); }
  }

  return {
    bridge,
    inputSync,
    base: root,
    withMiniWindow: wrapped,
    wrap: wrapped,
    dispose,
    // 只读诊断（测试/排障用），不参与业务。
    get mounted() { return routesMounted; },
    get origin() { return lastOrigin || resolveOrigin(currentWebServer()); },
  };
}
