/**
 * update —— 「更新渠道三档 + 远程配置快照」（B5，照 DSH 0.3.0 的桌面版更新渠道与远程配置缓存）。
 *
 * 来路：DSH 0.3.0 两条 —— ① 桌面版支持更新渠道（正式版 / 开发版 / 每日构建）② 远程配置的获取与持久缓存
 * （启动先读已有快照，再在后台刷新）。
 *
 * 为什么见行要这两条：现在「有没有新版」只有插件半侧（`src\version-check.js`）能回答，靠 git tag，
 * 独立版装了之后**根本不知道外面有没有新版**；而客户现场又常是断网 / 内网，不能每次启动都指望连得上。
 * 所以做成：**快照落盘 + 启动读旧的 + 后台刷新**，网络挂了也只是「可能不是最新」，界面照常开。
 *
 * 边界（老实说清）：
 *   · 没配 `updateUrl` 就**一个字节都不出网**（默认空）。
 *   · 快照只描述「外面有什么」；**不会自己下载、不会自己装**（装不装是人的决定，独立版还跟授权走）。
 *   · 快照里的字段白名单校验，超长 / 非 http(s) 地址 / 缺版本号整条丢掉并说清哪条不合格。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from '../license/license.mjs';
import { compareVersions } from '../core/version-compare.mjs';

/** 三条渠道。`id` 进配置，别改名（老配置里存的是这个）。 */
export const UPDATE_CHANNELS = [
  { id: 'stable', name: '正式版', hint: '只跟正式发布：版本号不带 -beta / -rc / -dev 后缀的那一版' },
  { id: 'dev', name: '开发版', hint: '预发布也算：-beta / -rc 会出现在候选里' },
  { id: 'daily', name: '每日构建', hint: '跟最新的每日构建；比正式版更早拿到新东西，也更容易撞上没测完的地方' },
];

/** 快照多久算「旧」。6 小时：一天里开几次窗口，最多刷两三次，不常打扰上游。 */
export const UPDATE_SNAPSHOT_TTL_MS = 6 * 60 * 60 * 1000;
/** 手动「检查更新」的冷却：连点时别把上游打穿（也避免一次误点刷一串日志）。 */
export const UPDATE_MIN_INTERVAL_MS = 60 * 1000;
/** 快照体积上限：一份快照正常几 KB，超 64 KB 一定不是我们要的东西。 */
export const UPDATE_MAX_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 8000;

/** 渠道 id 归一：认不出的（拼错、老值、空）一律回正式版，别回空串让下游各判各的。 */
export function normalizeChannel(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return UPDATE_CHANNELS.some((c) => c.id === v) ? v : 'stable';
}

/** 渠道显示名（界面 / 日志共用一份）。 */
export function channelName(value) {
  const id = normalizeChannel(value);
  const one = UPDATE_CHANNELS.find((c) => c.id === id);
  return one ? one.name : '正式版';
}

/** 版本号看起来像不像 semver（`2.19.0` 或 `2.20.0-beta.3`）。 */
function isVersionLike(text) {
  return /^\d+\.\d+\.\d+([.-][0-9A-Za-z.-]+)?$/.test(String(text ?? '').trim());
}

/** 预发布标记：`-beta` / `-rc` / `-dev` / `-daily` 都算；纯数字三段的才是正式版。 */
function isPrerelease(version) {
  return /-(beta|rc|dev|daily|alpha)/i.test(String(version ?? ''));
}

/**
 * 本地这一版与所选渠道对不对得上。
 * 为什么要有：装的是 `2.20.0-rc.1` 却选「正式版」，人会一直看到「已是最新」—— 他其实在渠道**前面**。
 */
export function channelMismatch(channel, version) {
  const id = normalizeChannel(channel);
  const pre = isPrerelease(version);
  if (id === 'stable' && pre) return '你这一版是预发布（' + String(version) + '），选「正式版」会一直显示已是最新 —— 想看新东西就切「开发版」。';
  if (id !== 'stable' && !pre) return '你这一版是正式版（' + String(version) + '），' + channelName(id) + '的更新会停在预发布上，切到它不会带来变化。';
  return '';
}

/** 快照目录：跟试用 / 授权记录同一个数据目录（`%LOCALAPPDATA%\SeeAct` 或安装目录下的 data）。 */
export function updateDir(dir) {
  return join(dir || stateDir(), 'update');
}

export function snapshotPath(dir) {
  return join(updateDir(dir), 'config.json');
}

export function snapshotMetaPath(dir) {
  return join(updateDir(dir), 'meta.json');
}

/** 只留我们认识的字段；URL 只认 http(s)，长度封顶 —— 远程给的东西不能直接当渲染素材。 */
function normalizeRelease(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const version = String(raw.version ?? '').trim();
  if (!isVersionLike(version)) return null;
  const url = String(raw.url ?? '').trim();
  const safeUrl = /^https?:\/\/[^\s]+$/i.test(url) ? url.slice(0, 400) : '';
  const date = String(raw.date ?? '').trim().slice(0, 32);
  const notes = Array.isArray(raw.notes)
    ? raw.notes.map((n) => String(n ?? '').trim().slice(0, 200)).filter(Boolean).slice(0, 5)
    : [];
  return { version, url: safeUrl, date, notes };
}

/**
 * 解析远程快照文本。坏掉时**说清哪一条不合格**（「版本号不像版本号」比「格式错误」有用得多）。
 * @returns {{ok:true, snapshot:object}|{ok:false, why:string}}
 */
export function parseSnapshot(text) {
  const body = String(text ?? '').trim();
  if (!body) return { ok: false, why: '快照是空的' };
  let raw;
  try {
    raw = JSON.parse(body);
  } catch {
    return { ok: false, why: '快照不是合法 JSON' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, why: '快照最外层要是一个对象' };
  const releasesIn = raw.releases;
  if (!releasesIn || typeof releasesIn !== 'object' || Array.isArray(releasesIn)) {
    return { ok: false, why: '快照里要有 releases（按渠道分的三档）' };
  }
  const releases = {};
  const bad = [];
  for (const channel of UPDATE_CHANNELS) {
    const entry = releasesIn[channel.id];
    if (entry === undefined) continue;
    const one = normalizeRelease(entry);
    if (!one) {
      bad.push(channel.name + '（版本号不像版本号，或那一项不是对象）');
      continue;
    }
    releases[channel.id] = one;
  }
  if (!Object.keys(releases).length) {
    return { ok: false, why: '快照里一条能用的版本都没有' + (bad.length ? '：' + bad.join('、') : '') };
  }
  const notice = String(raw.notice ?? '').trim().slice(0, 400);
  const updatedAt = String(raw.updatedAt ?? '').trim().slice(0, 32);
  return { ok: true, snapshot: { schema: 1, updatedAt, notice, releases }, skipped: bad };
}

/**
 * 读本地那份快照（启动就看它，不问网络）。
 * @returns {{ok:boolean, snapshot:object|null, fetchedAt:number, url:string, stale:boolean, why:string}}
 */
export function readSnapshot({ dir, now = Date.now(), ttlMs = UPDATE_SNAPSHOT_TTL_MS } = {}) {
  let snapshot = null;
  let meta = {};
  try {
    const parsed = parseSnapshot(readFileSync(snapshotPath(dir), 'utf8'));
    if (parsed.ok) snapshot = parsed.snapshot;
  } catch {
    /* 没有快照就是没有：第一次装完必然是这样，不算错 */
  }
  try {
    meta = JSON.parse(readFileSync(snapshotMetaPath(dir), 'utf8')) || {};
  } catch {
    meta = {};
  }
  const fetchedAt = Number(meta.fetchedAt) > 0 ? Number(meta.fetchedAt) : 0;
  const stale = !fetchedAt || now - fetchedAt > ttlMs;
  return { ok: !!snapshot, snapshot, fetchedAt, url: String(meta.url ?? ''), stale, why: snapshot ? '' : '本机还没有快照' };
}

/** 落盘（先写 .tmp 再改名：断电 / 被杀时不会留下半份 JSON 让下次启动解析失败）。 */
export function writeSnapshot({ dir, snapshot, url = '', fetchedAt = Date.now() } = {}) {
  const target = updateDir(dir);
  mkdirSync(target, { recursive: true });
  const write = (path, data) => {
    const tmp = path + '.tmp';
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, path);
  };
  write(snapshotPath(dir), snapshot);
  write(snapshotMetaPath(dir), { url: String(url ?? '').slice(0, 400), fetchedAt });
  return snapshotPath(dir);
}

/**
 * 真去拉一次快照。**不抛**：网络 / 格式 / 体积 全部折成 `{ok:false, error}`，
 * 由调用方决定「用上次的」还是「就说拿不到」。
 */
export async function fetchSnapshot({ url, fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS, dir, now = Date.now(), save = false } = {}) {
  const target = String(url ?? '').trim();
  if (!/^https?:\/\/[^\s]+$/i.test(target)) return { ok: false, error: '更新地址要以 http:// 或 https:// 开头', status: 0 };
  if (typeof fetchImpl !== 'function') return { ok: false, error: '这个环境没有 fetch', status: 0 };
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(target, {
      method: 'GET',
      redirect: 'follow',
      headers: { accept: 'application/json', 'user-agent': 'SeeAct-update' },
      signal: controller ? controller.signal : undefined,
    });
    if (!res || !res.ok) {
      const status = res ? Number(res.status) || 0 : 0;
      const why = status === 404 ? '这个地址上没有快照（404）'
        : status === 401 || status === 403 ? '这个地址要授权才能读（' + status + '）'
          : status >= 500 ? '对端在出错（' + status + '）'
            : status ? '被拒了（' + status + '）' : '没拿到响应';
      return { ok: false, error: why, status };
    }
    const text = await res.text();
    if (text.length > UPDATE_MAX_BYTES) return { ok: false, error: '快照太大（超过 64 KB），不像是一份配置', status: 0 };
    const parsed = parseSnapshot(text);
    if (!parsed.ok) return { ok: false, error: parsed.why, status: 0 };
    if (save) writeSnapshot({ dir, snapshot: parsed.snapshot, url: target, fetchedAt: now });
    return { ok: true, snapshot: parsed.snapshot, fetchedAt: now, skipped: parsed.skipped || [] };
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || /abort/i.test(String(error.message || '')));
    return { ok: false, error: aborted ? '等太久了（8 秒没回）' : '连不上（' + String((error && error.message) || error).slice(0, 120) + '）', status: 0 };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 这一档该看哪一条版本。跟所选渠道绑死，不在渠道之间串（预发布不能混进正式版看）。 */
export function pickRelease(snapshot, channel) {
  const id = normalizeChannel(channel);
  const releases = snapshot && snapshot.releases ? snapshot.releases : {};
  const same = releases[id];
  if (!same || !isVersionLike(same.version)) return null;
  return Object.assign({}, same, { channel: id });
}

/** 快照该不该现在刷（启动用：旧了才刷，不旧就省一次出网）。 */
export function refreshNeeded({ fetchedAt = 0, now = Date.now(), ttlMs = UPDATE_SNAPSHOT_TTL_MS } = {}) {
  if (!fetchedAt) return true;
  return now - fetchedAt > ttlMs;
}

/**
 * 界面 / 接口共用的「更新状态」：一句话说清「你现在是什么版本、这条渠道上是什么、要不要动」。
 *
 * state 的五个值（改之前先数一遍下游；「没配更新地址」不在这里 —— 那是视图的 `canCheck`）：
 *   never     还没有可用快照（第一次装完必然是这样）
 *   offline   这次没拉到，用的是本机那份旧快照
 *   current   已是最新
 *   newer     有新版本
 *   ahead     本机比快照里的还新（快照过时了，或者这是内测包）
 */
export function updateStatus({ version = '', channel = 'stable', snapshot = null, fetchedAt = 0, now = Date.now(), error = '', ttlMs = UPDATE_SNAPSHOT_TTL_MS } = {}) {
  const id = normalizeChannel(channel);
  const current = String(version ?? '').trim();
  const mismatch = channelMismatch(id, current);
  const when = fetchedAt ? new Date(fetchedAt) : null;
  const ageText = when ? '本机快照来自 ' + when.toLocaleString('zh-CN', { hour12: false }) : '';
  const latest = pickRelease(snapshot, id);
  const base = { channel: id, channelName: channelName(id), current, latest, fetchedAt, mismatch, error };

  if (!latest) {
    return Object.assign(base, {
      state: error ? 'offline' : 'never',
      text: error
        ? '这次没拿到远程配置（' + error + '）' + (when ? '，' + ageText : '')
        : '还没拿到过远程配置：' + (when ? ageText : '本机没有快照') + '。',
    });
  }
  const cmp = compareVersions(latest.version, current);
  const stale = refreshNeeded({ fetchedAt, now, ttlMs });
  const staleText = stale ? '（' + ageText + '，可能不是最新）' : '';
  // 这一次拉失败、手里有旧快照：状态是 offline（用上次那份），版本比较照旧摆出来
  if (error) {
    const tail = cmp > 0 ? channelName(id) + '上写的是 ' + latest.version + '（你在 ' + current + '）。'
      : cmp < 0 ? '本机 ' + current + ' 比' + channelName(id) + '上的 ' + latest.version + ' 还新。'
        : '本机 ' + current + ' 跟快照里一致。';
    return Object.assign(base, {
      state: 'offline',
      text: '这次没拿到远程配置（' + error + '）。' + (when ? ageText + '，' : '') + tail,
    });
  }
  if (cmp > 0) {
    return Object.assign(base, {
      state: 'newer',
      text: channelName(id) + '有新版 ' + latest.version + '（你在 ' + current + '）。' + (latest.date ? '发布于 ' + latest.date + '。' : '') + staleText,
    });
  }
  if (cmp < 0) {
    return Object.assign(base, {
      state: 'ahead',
      text: '你这一版 ' + current + ' 比' + channelName(id) + '上的 ' + latest.version + ' 还新' + (stale ? '：' + ageText + '，可能快照过时了' : '') + '。',
    });
  }
  return Object.assign(base, { state: 'current', text: '已经是' + channelName(id) + '最新（' + current + '）。' + staleText });
}

/** 手动「检查更新」的冷却判断（返回还需等几秒，0 = 可以刷了）。 */
export function cooldownLeft({ fetchedAt = 0, now = Date.now(), minIntervalMs = UPDATE_MIN_INTERVAL_MS } = {}) {
  if (!fetchedAt) return 0;
  const left = minIntervalMs - (now - fetchedAt);
  return left > 0 ? Math.ceil(left / 1000) : 0;
}
