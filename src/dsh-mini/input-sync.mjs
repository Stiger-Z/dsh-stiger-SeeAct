// 小窗与 DSH 主窗输入框之间的共享草稿中转。
//
// 这里只做状态机，不碰 webServer / 浏览器 / 会话服务，便于单测。
// 约定：
// - 小窗只拿 token，永远看不到 sessionId；DSH 客户端半侧只走本机已认证路由。
// - 文本以“小窗 seq”与“DSH 客户端 ackSeq”对齐：小窗改一个字 seq+1，
//   客户端把 setDraft 真正落进 DSH 输入框后才 ack。
// - 附件按上传操作排队，客户端还原 File 后交给 conversation.createDrafts()。
// - 提交只叫客户端调用 input.submit()，主机不绕过 DSH 自己发消息。

export const INPUT_SYNC_DEFAULTS = Object.freeze({
  MAX_DRAFT_TEXT: 100000,
  MAX_UPLOAD_BYTES: 12 * 1024 * 1024,
  MAX_BODY_BYTES: 20 * 1024 * 1024,
  MAX_PENDING_UPLOADS: 6,
  MAX_PENDING_BYTES: 24 * 1024 * 1024,
  CLIENT_POLL_WAIT_MS: 800,
  CLIENT_IDLE_POLL_WAIT_MS: 2000,
  CLIENT_STALE_MS: 15000,
  SUBMIT_READY_WAIT_MS: 4000,
  SUBMIT_ACK_WAIT_MS: 8000,
  SUBMIT_GRACE_MS: 12000,
  REPLACED_RETRY_MS: 3000,
});

const TOO_LARGE = { ok: false, error: 'TOO_LARGE', message: '内容太大了，小窗发不出去。' };
const CLIENT_UNAVAILABLE = { ok: false, error: 'CLIENT_UNAVAILABLE', message: 'DSH 主窗还没连上；请在 DSH 里打开这个会话（客户端半侧要加载）后再试。' };
const NOT_BOUND = { ok: false, error: 'NOT_BOUND', message: '小窗现在没连着执行中的会话。' };
const BUSY = { ok: false, error: 'BUSY', message: 'DSH 主窗的输入框正忙，稍等一下再试。' };
const NO_TEXT = { ok: false, error: 'NO_TEXT', message: '草稿是空的，没有可发送的内容。' };
const DRAFT_NOT_SYNCED = { ok: false, error: 'DRAFT_NOT_SYNCED', message: 'DSH 主窗还没同步到这份草稿，请确认主窗开着后再试。' };
const SUBMIT_TIMEOUT = { ok: false, error: 'SUBMIT_TIMEOUT', message: '没等到 DSH 的发送回执，可能还在处理；请回主窗确认，别连续重试。' };
const SUBMIT_REJECTED = { ok: false, error: 'SUBMIT_REJECTED', message: 'DSH 没有接收这条消息，草稿还在主窗里。' };
const SUBMIT_UNCONFIRMED = { ok: false, error: 'SUBMIT_UNCONFIRMED', message: 'DSH 还没确认这条消息，草稿可能还在主窗里；请回主窗看一眼。' };

const fail = (base, message) => ({ ...base, ...(message ? { message } : {}) });

/** Data-URL 负载的纯文本估算：只校验形状并算字节数，不在宿主解码。 */
export function base64Bytes(data) {
  if (typeof data !== 'string' || !data) return -1;
  if (data.length % 4 !== 0) return -1;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return -1;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

function cleanId(value, max = 200) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length > max ? text.slice(0, max) : text;
}

function cleanName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return (name || '附件').slice(0, 200);
}

function cleanText(value) {
  return typeof value === 'string' ? value : '';
}

/** 只保留页面需要的字段，别把 File / DSH 内部对象透出去。 */
function cleanAttachments(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const id = cleanId(item.id);
    if (!id) continue;
    out.push({
      id,
      originId: cleanId(item.originId),
      kind: item.kind === 'image' ? 'image' : 'file',
      name: cleanName(item.name),
      type: cleanText(item.type),
      size: Number.isFinite(Number(item.size)) ? Math.max(0, Number(item.size)) : 0,
      uploading: item.uploading === true,
      error: cleanText(item.error),
    });
  }
  return out;
}

export function createInputSync({ bridge, now = () => Date.now(), log = () => {}, config = {} } = {}) {
  if (!bridge) throw new Error('createInputSync 需要 bridge');
  const C = { ...INPUT_SYNC_DEFAULTS, ...config };

  let disposed = false;
  let boundSessionId = null;
  let active = false;

  // 小窗侧：epoch 在会话切换时递增，避免旧客户端的 ackSeq 误伤新会话。
  const mini = { epoch: 1, text: '', seq: 0 };
  let client = null;
  const uploads = [];
  const removes = [];
  let uploadSeq = 0;
  let submit = null;
  let submitSeq = 0;
  let fileError = '';
  const waiters = new Set();
  let releaseWindowOpen = null;

  function staleEpoch(body) {
    if (!body || body.epoch === undefined || body.epoch === null || body.epoch === '') return false;
    const epoch = Number(body.epoch);
    return !Number.isFinite(epoch) || epoch !== mini.epoch;
  }

  function failStaleEpoch() {
    return {
      ok: false,
      error: 'STALE_EPOCH',
      message: '会话已经切换，这条操作没落到新会话。',
      staleEpoch: true,
      epoch: mini.epoch,
    };
  }

  const logError = (message, error) => {
    try { log(message, error); } catch { /* 日志不能影响主流程 */ }
  };

  function notify() {
    for (const waiter of [...waiters]) {
      waiters.delete(waiter);
      try { waiter(); } catch { /* 唤醒失败不影响状态 */ }
    }
  }

  function waitForChange(ms) {
    const timeout = Math.max(0, Number(ms) || 0);
    return new Promise((resolve) => {
      let finish;
      const timer = setTimeout(() => { waiters.delete(finish); resolve(); }, timeout);
      finish = () => { clearTimeout(timer); resolve(); };
      waiters.add(finish);
    });
  }

  function ackNow() {
    return client && client.miniEpoch === mini.epoch ? client.ackSeq : 0;
  }

  function isFresh() {
    return Boolean(client) && now() - client.lastSeen <= C.CLIENT_STALE_MS;
  }

  function isConnected() {
    return Boolean(active && client && client.connected && isFresh());
  }

  // 小窗关了或刚重开时，上一扇窗里宿主缓存的 DSH 文本不能当成当前草稿展示。
  // 只作废“连接 + 客户端 DSH 文本”；mini 本地草稿、未 ack 的编辑和 ack 位置保留：
  // DSH 客户端重连后会重新 push，保住 ack 才不会把小窗已同步的旧文本再灌回主窗。
  function invalidateClientDraft() {
    if (!client) return;
    client.connected = false;
    client.sessionId = null;
    client.text = '';
  }

  /* ---------- 状态重置 ---------- */

  function resetAll(nextSessionId) {
    boundSessionId = nextSessionId;
    mini.epoch += 1;
    mini.text = '';
    mini.seq = 0;
    client = null;
    uploads.length = 0;
    removes.length = 0;
    uploadSeq = 0;
    fileError = '';
    if (submit) {
      const pending = submit;
      submit = null;
      if (pending.resolve) pending.resolve({ ok: false, error: 'NOT_BOUND', message: '小窗换了会话，上一条提交没有发出去。' });
    }
    notify();
  }

  function syncState() {
    if (disposed) return;
    const sid = bridge.boundSessionId || null;
    const nextActive = Boolean(sid && bridge.windowOpen);
    if (sid !== boundSessionId) resetAll(sid);
    if (active && !nextActive) invalidateClientDraft();
    active = nextActive;
  }

  function onWindowOpened() {
    if (disposed) return;
    syncState();
    invalidateClientDraft();
    notify();
  }

  function createClient(clientId) {
    return {
      id: clientId,
      sessionId: null,
      connected: false,
      lastSeen: now(),
      miniEpoch: 0,
      ackSeq: 0,
      text: '',
      draftRev: 0,
      phase: 'plain',
      attachments: [],
    };
  }

  function ensureOwner(clientId) {
    if (!clientId) return { ok: false, error: 'BAD_CLIENT', message: '客户端标识缺失。' };
    if (client && client.id === clientId) {
      client.lastSeen = now();
      return { ok: true, client };
    }
    if (client && isFresh()) {
      return { ok: false, replaced: true, retryMs: C.REPLACED_RETRY_MS };
    }
    // 第一次连接，或旧持有者已过期：接管。
    const previous = client;
    client = createClient(clientId);
    // 旧持有者过期时把已经同步到的位置带过来：客户端刷新/重连后不会再把
    // 小窗里已经 ack 的旧文本重新灌进 DSH，盖掉人后来在主窗里改的字。
    if (previous && previous.miniEpoch === mini.epoch) {
      client.miniEpoch = previous.miniEpoch;
      client.ackSeq = previous.ackSeq;
      client.text = previous.text;
      client.draftRev = previous.draftRev;
      client.phase = previous.phase;
      client.attachments = previous.attachments;
    }
    return { ok: true, client, tookOver: true };
  }

  function hasWorkForClient() {
    if (!active) return false;
    if (!client || client.sessionId !== boundSessionId) return true;
    if (mini.seq > ackNow()) return true;
    if (uploads.length > 0 || removes.length > 0) return true;
    return Boolean(submit);
  }

  function pollPayload() {
    if (!active) return { ok: true, idle: true, sessionId: null };
    return {
      ok: true,
      idle: false,
      sessionId: boundSessionId,
      miniEpoch: mini.epoch,
      mini: mini.seq > ackNow() ? { epoch: mini.epoch, seq: mini.seq, text: mini.text } : null,
      uploads: uploads.map((item) => ({
        id: item.id,
        name: item.name,
        type: item.type,
        size: item.bytes,
        lastModified: item.lastModified,
        data: item.data,
      })),
      removes: removes.map((item) => item.id),
      submit: submit && submit.ready ? { id: submit.id, mode: submit.mode, source: submit.source } : null,
    };
  }

  /* ---------- 小窗路由处理 ---------- */

  function stateForMini() {
    syncState();
    const connected = isConnected();
    const visible = ackNow() < mini.seq
      ? mini.text
      : (connected && client ? client.text : '');
    const attachments = client ? client.attachments : [];
    return {
      connected,
      ready: connected && client.phase === 'plain',
      phase: client ? client.phase : 'disconnected',
      text: visible,
      epoch: mini.epoch,
      seq: mini.seq,
      ackSeq: ackNow(),
      attachments,
      pendingFiles: uploads.map((item) => ({ id: item.id, name: item.name, type: item.type, size: item.bytes })),
      removing: removes.map((item) => item.id),
      submitting: Boolean(submit && !submit.settled),
      busy: Boolean(connected && client.phase !== 'plain')
        || uploads.length > 0
        || removes.length > 0
        || attachments.some((item) => item.uploading)
        || Boolean(submit && !submit.settled),
      fileError,
    };
  }

  function setDraft(body) {
    syncState();
    if (!active) return fail(NOT_BOUND);
    if (staleEpoch(body)) return failStaleEpoch();
    const text = cleanText(body?.text);
    if (text.length > C.MAX_DRAFT_TEXT) return fail(TOO_LARGE, `草稿太长了（上限约 ${Math.floor(C.MAX_DRAFT_TEXT / 1000)}000 字）。`);
    if (text === mini.text) return { ok: true, seq: mini.seq, epoch: mini.epoch, changed: false };
    mini.text = text;
    mini.seq += 1;
    notify();
    return { ok: true, seq: mini.seq, epoch: mini.epoch, changed: true };
  }

  function addUpload(body) {
    syncState();
    if (!active) return fail(NOT_BOUND);
    if (staleEpoch(body)) return failStaleEpoch();
    const name = cleanName(body?.name);
    const type = cleanText(body?.type).slice(0, 200);
    const data = cleanText(body?.data);
    const bytes = base64Bytes(data);
    if (bytes <= 0) return fail({ ok: false, error: 'UPLOAD_BAD', message: '附件内容读不出来。' });
    if (bytes > C.MAX_UPLOAD_BYTES) {
      return fail({ ok: false, error: 'UPLOAD_TOO_LARGE', message: `附件「${name}」太大了（单个上限 ${Math.floor(C.MAX_UPLOAD_BYTES / 1024 / 1024)} MB）。` });
    }
    if (uploads.length >= C.MAX_PENDING_UPLOADS) {
      return fail({ ok: false, error: 'TOO_MANY_FILES', message: `一次最多带 ${C.MAX_PENDING_UPLOADS} 个附件，等发送完再传。` });
    }
    const total = uploads.reduce((sum, item) => sum + item.bytes, bytes);
    if (total > C.MAX_PENDING_BYTES) {
      return fail({ ok: false, error: 'UPLOAD_TOO_MUCH', message: `附件合计太大了（上限 ${Math.floor(C.MAX_PENDING_BYTES / 1024 / 1024)} MB）。` });
    }
    uploadSeq += 1;
    const id = `u${uploadSeq}`;
    uploads.push({
      id,
      name,
      type,
      bytes,
      data,
      lastModified: Number.isFinite(Number(body?.lastModified)) ? Number(body.lastModified) : 0,
      createdAt: now(),
    });
    fileError = '';
    notify();
    return { ok: true, id, name, size: bytes };
  }

  function removeAttachment(body) {
    syncState();
    if (!active) return fail(NOT_BOUND);
    if (staleEpoch(body)) return failStaleEpoch();
    const id = cleanId(body?.id);
    if (!id) return fail({ ok: false, error: 'BAD_ID', message: '不知道要删哪个附件。' });
    const index = uploads.findIndex((item) => item.id === id);
    if (index >= 0) {
      uploads.splice(index, 1);
      notify();
      return { ok: true, pending: true };
    }
    if (!client || !client.attachments.some((item) => item.id === id)) {
      return { ok: true, missing: true };
    }
    if (!removes.some((item) => item.id === id)) removes.push({ id });
    notify();
    return { ok: true };
  }

  async function submitDraft(body) {
    syncState();
    if (!active) return fail(NOT_BOUND);
    if (staleEpoch(body)) return failStaleEpoch();
    if (!isConnected()) return fail(CLIENT_UNAVAILABLE);
    if (submit && !submit.settled) return fail(BUSY, '上一条还在确认，稍等一下再点。');
    const text = cleanText(body?.text);
    const afterSeq = Math.max(0, Math.floor(Number(body?.afterSeq) || 0));
    const targetSeq = Math.max(afterSeq, mini.seq);
    // 等草稿/附件就绪期间也可能换会话；这时 submit 还没创建，resetAll 无从取消它。
    // 所以必须自己记住发起时的 epoch，每轮醒来都复核，不能把旧草稿送进新会话。
    const startEpoch = mini.epoch;
    if (text.length > C.MAX_DRAFT_TEXT) return fail(TOO_LARGE);
    if (text.trim() === '' && uploads.length === 0 && client.attachments.length === 0) return fail(NO_TEXT);
    const mode = body?.mode === 'steer' ? 'steer' : 'queue';
    const source = body?.source === 'enter' ? 'enter' : 'click';

    // 先等最后一次文本 / 附件删除 / 上传落到 DSH，避免“提交了旧草稿”。
    const readyDeadline = now() + C.SUBMIT_READY_WAIT_MS;
    for (;;) {
      syncState();
      if (!active) return fail(NOT_BOUND);
      if (mini.epoch !== startEpoch) return failStaleEpoch();
      if (!isConnected()) return fail(CLIENT_UNAVAILABLE);
      const badAttachment = client.attachments.find((item) => item.error);
      if (badAttachment) {
        return fail({ ok: false, error: 'FILE_ERROR', message: `附件「${badAttachment.name}」没传上去：${badAttachment.error}` });
      }
      if (client.phase !== 'plain') {
        if (now() >= readyDeadline) return fail(BUSY);
      } else if (uploads.length === 0 && removes.length === 0 && ackNow() >= targetSeq) {
        if (!client.attachments.some((item) => item.uploading)) break;
        if (now() >= readyDeadline) {
          return fail({ ok: false, error: 'UPLOAD_WAIT', message: '附件还在上传，等它传完再发送。' });
        }
      } else if (now() >= readyDeadline) {
        return fail(DRAFT_NOT_SYNCED);
      }
      await waitForChange(Math.min(250, Math.max(1, readyDeadline - now())));
    }

    submitSeq += 1;
    const op = {
      id: `s${submitSeq}`,
      mode,
      source,
      ready: true,
      settled: false,
      createdAt: now(),
      resolve: null,
    };
    submit = op;
    const settled = new Promise((resolve) => { op.resolve = resolve; });
    try { bridge.noteInputSubmit?.(C.SUBMIT_GRACE_MS); } catch (error) { logError('记录提交宽限期失败', error); }
    notify();

    let timer;
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timeout: true }), C.SUBMIT_ACK_WAIT_MS);
    });
    let result;
    try {
      result = await Promise.race([settled, timedOut]);
    } finally {
      clearTimeout(timer);
    }
    if (result?.timeout) {
      if (submit === op) op.timedOut = true;
      return fail(SUBMIT_TIMEOUT);
    }
    if (submit === op) submit = null;
    return result;
  }

  /* ---------- DSH 客户端路由处理 ---------- */

  async function poll(body) {
    syncState();
    const clientId = cleanId(body?.clientId);
    const owner = ensureOwner(clientId);
    if (!owner.ok || owner.replaced) {
      return {
        ok: true,
        idle: true,
        replaced: true,
        retryMs: owner.retryMs ?? C.REPLACED_RETRY_MS,
      };
    }
    const waitMs = Math.max(0, Math.min(Number(body?.waitMs) || 0, C.CLIENT_IDLE_POLL_WAIT_MS));
    if (waitMs > 0 && (!active || !hasWorkForClient())) {
      const limit = active ? Math.min(waitMs, C.CLIENT_POLL_WAIT_MS) : waitMs;
      await waitForChange(limit);
      syncState();
    }
    // 等完可能被别的客户端接管了。
    if (!client || client.id !== clientId) {
      return { ok: true, idle: true, replaced: true, retryMs: C.REPLACED_RETRY_MS };
    }
    client.lastSeen = now();
    return pollPayload();
  }

  function push(body) {
    syncState();
    const clientId = cleanId(body?.clientId);
    const owner = ensureOwner(clientId);
    if (!owner.ok || owner.replaced) {
      return { ok: true, replaced: true, retryMs: owner.retryMs ?? C.REPLACED_RETRY_MS };
    }
    const c = owner.client;
    c.lastSeen = now();
    if (!active || !boundSessionId) {
      return { ok: true, idle: true, sessionId: null };
    }
    if (cleanId(body?.sessionId) !== boundSessionId) {
      return { ok: true, wrongSession: true, sessionId: boundSessionId };
    }
    const epoch = Number.isFinite(Number(body?.miniEpoch)) ? Number(body.miniEpoch) : c.miniEpoch;
    if (epoch !== mini.epoch) {
      // 旧 epoch 的 ack（尤其 uploads/removes 的 id）不能落到新一版小窗状态上。
      return { ok: true, staleEpoch: true, sessionId: boundSessionId, miniEpoch: mini.epoch };
    }
    c.sessionId = boundSessionId;
    c.connected = true;
    c.text = cleanText(body?.text);
    c.draftRev = Number.isFinite(Number(body?.draftRev)) ? Number(body.draftRev) : 0;
    c.phase = typeof body?.phase === 'string' ? body.phase : 'plain';
    c.attachments = cleanAttachments(body?.attachments);
    if (epoch !== c.miniEpoch) {
      c.miniEpoch = epoch;
      c.ackSeq = 0;
    }
    const incomingAck = Math.max(0, Math.floor(Number(body?.ackSeq) || 0));
    if (incomingAck > c.ackSeq && incomingAck <= mini.seq) c.ackSeq = incomingAck;

    const uploadAck = Array.isArray(body?.uploadAck) ? body.uploadAck.map((id) => cleanId(id)).filter(Boolean) : [];
    for (const id of uploadAck) {
      const index = uploads.findIndex((item) => item.id === id);
      if (index >= 0) uploads.splice(index, 1);
    }
    const uploadErrors = Array.isArray(body?.uploadErrors) ? body.uploadErrors : [];
    for (const item of uploadErrors) {
      const id = cleanId(item?.id);
      const index = uploads.findIndex((entry) => entry.id === id);
      if (index >= 0) uploads.splice(index, 1);
      const message = cleanText(item?.message);
      if (message) fileError = `附件没传上去：${message}`;
    }
    const removeAck = Array.isArray(body?.removeAck) ? body.removeAck.map((id) => cleanId(id)).filter(Boolean) : [];
    for (const id of removeAck) {
      const index = removes.findIndex((item) => item.id === id);
      if (index >= 0) removes.splice(index, 1);
    }

    const ack = body?.submitAck;
    if (ack && submit && ack.id === submit.id && !submit.settled) {
      submit.settled = true;
      let result;
      if (ack.ok === true && ack.cleared === true) {
        result = { ok: true, dispatched: true };
      } else if (ack.ok === true) {
        result = fail(SUBMIT_UNCONFIRMED);
      } else {
        result = fail(SUBMIT_REJECTED, cleanText(ack.message) || undefined);
      }
      if (submit.resolve) submit.resolve(result);
      // 等 submitDraft 自己收尾；若请求已超时，晚到的回执仍把它清掉。
      submit = null;
    }
    notify();
    return {
      ok: true,
      idle: false,
      sessionId: boundSessionId,
      miniEpoch: mini.epoch,
      ackSeq: ackNow(),
      hasWork: hasWorkForClient(),
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (typeof releaseWindowOpen === 'function') {
      try { releaseWindowOpen(); } catch { /* 取消订阅失败不影响清理 */ }
      releaseWindowOpen = null;
    }
    if (submit?.resolve) {
      const pending = submit;
      submit = null;
      pending.resolve({ ok: false, error: 'DISPOSED', message: '小窗已经收了，上一条提交没有发出去。' });
    }
    for (const waiter of [...waiters]) {
      waiters.delete(waiter);
      try { waiter(); } catch { /* 清理不抛 */ }
    }
  }

  if (typeof bridge.onWindowOpen === 'function') {
    releaseWindowOpen = bridge.onWindowOpen(onWindowOpened);
  }

  return {
    stateForMini,
    setDraft,
    addUpload,
    removeAttachment,
    submitDraft,
    /**
     * 队列动作也归属发起时的小窗 epoch。先同步一次状态，再给出拒绝回执（或 null）。
     * 与草稿/提交沿用同一口径：没带 epoch 的旧页面保持兼容，新页面必须带。
     */
    checkEpoch(body) {
      syncState();
      return staleEpoch(body) ? failStaleEpoch() : null;
    },
    poll,
    push,
    dispose,
    // 测试用只读探针。
    get active() { syncState(); return active; },
    get sessionId() { syncState(); return boundSessionId; },
    get clientId() { return client?.id ?? null; },
    get pendingUploads() { return uploads.length; },
    get pendingRemoves() { return removes.length; },
    get pendingSubmit() { return submit ? { ...submit, resolve: undefined } : null; },
  };
}
