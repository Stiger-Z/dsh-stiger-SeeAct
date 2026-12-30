/**
 * 更新状态 / 运行状态面板（只读聚合）与更新快照刷新（2026-12-28 从 `src\server\ui-server.mjs` 闭包拆出）。
 *
 * updateView 只读盘上那份快照、一次网络都不发；panelView 全程只读（每块自己兜底）；
 * refreshUpdateLater 开场后后台刷一次。`version` 与 `liveLicense` 由 createUiServer 传入，
 * 与原闭包取值同一份（授权状态每次现算）。
 */
import { missingConfig, readConfig } from '../../agent/config.mjs';
import { UPDATE_SNAPSHOT_TTL_MS, fetchSnapshot, readSnapshot, refreshNeeded, updateStatus } from '../../agent/update.mjs';
import { desktopLeaseStatus } from '../../core/desktop-lease.mjs';
import { readSleepState } from '../../core/power.mjs';
import { stateDir } from '../../license/license.mjs';
import { readServers } from '../../mcp/servers.mjs';
import { scheduleSnapshot } from '../../skill/schedule.mjs';
import { listSessions } from '../sessions.mjs';

export function createViews({ version = '', liveLicense = () => null } = {}) {
  /**
   * 更新状态（B5）：**只读盘上那份快照**，一次网络都不发。
   * 「检查更新」是另一条动作（`POST /api/update/check`）—— 打开设置页不该顺手出网。
   */
  function updateView(config) {
    const cfg = config || readConfig();
    const snap = readSnapshot();
    const status = updateStatus({
      version,
      channel: cfg.updateChannel,
      snapshot: snap.snapshot,
      fetchedAt: snap.fetchedAt,
    });
    return {
      state: status.state,
      text: status.text,
      channel: status.channel,
      channelName: status.channelName,
      current: status.current,
      latest: status.latest
        ? { version: status.latest.version, date: status.latest.date, url: status.latest.url, notes: status.latest.notes }
        : null,
      mismatch: status.mismatch,
      fetchedAt: status.fetchedAt,
      snapshotUrl: snap.url,
      canCheck: Boolean(String(cfg.updateUrl || '').trim()),
    };
  }

  /**
   * 运行状态面板（B6 · 2026-12-14 · 照 DSH 0.3.0 的 Session Status Panel）。
   *
   * **只读聚合**：把已经在盘上 / 已经在进程里的东西拼成一张表，一处算清「这一刻在跑什么、连着谁」。
   * 三条硬口径：
   * ① 不碰桌面、不发网络、不读模型 key 明文 —— 全部走既有函数（`readConfig` / `readServers` /
   *    `scheduleSnapshot` / `listSessions` / `desktopLeaseStatus` / `liveLicense`）；
   * ② 每一块自己 try/catch：某一块读坏了只写 `error`，别让整张面板变 500（面板坏了比没有更糟）；
   * ③ 只说事实，不猜 —— 没装定时任务就是 0，MCP 没连过就等于没连过（这里也**不去连**）。
   *
   * DSH 那份面板还聚合「子智能体 / 侧栏对话」；见行是「一条会话一个执行核」，没有子智能体，
   * 对应的是「会话」那一块（最近几条 + 当前会话由页面自己补上）。
   */
  function panelView() {
    const guard = (fn, fallback) => {
      try {
        const out = fn();
        return out === undefined ? fallback : out;
      } catch (error) {
        return { error: String((error && error.message) || error) };
      }
    };
    const cfg = guard(() => readConfig(), {});
    const lic = guard(() => liveLicense(), {});
    const lease = guard(() => desktopLeaseStatus(), {});
    const mcp = guard(() => readServers(), { servers: [], errors: [] });
    const sched = guard(() => scheduleSnapshot({ historyLimit: 5 }), { tasks: [], runs: [] });
    const sessions = guard(() => listSessions(), []);

    const mcpServers = Array.isArray(mcp.servers) ? mcp.servers : [];
    const mcpErrors = Array.isArray(mcp.errors) ? mcp.errors : [];
    const tasks = Array.isArray(sched.tasks) ? sched.tasks : [];
    const runs = Array.isArray(sched.runs) ? sched.runs : [];
    const sessionRows = Array.isArray(sessions) ? sessions : [];
    const alive = sessionRows.filter((row) => !row.archived);
    const next = tasks
      .filter((task) => task.nextAt)
      .sort((a, b) => String(a.nextAt).localeCompare(String(b.nextAt)))[0] ?? null;
    const lastRun = runs.length ? runs[runs.length - 1] : null;

    return {
      ok: true,
      at: Date.now(),
      engine: {
        version,
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        dataDir: stateDir(),
        model: String((cfg && cfg.model) || ''),
        kind: String((cfg && cfg.kind) || 'api'),
        pool: Boolean(cfg && cfg.pool),
        configured: guard(() => !missingConfig(cfg), null),
        frozen: Boolean(cfg && cfg.frozen),
      },
      license: {
        state: String((lic && lic.state) || ''),
        daysLeft: typeof lic?.daysLeft === 'number' ? lic.daysLeft : null,
        message: String((lic && lic.message) || ''),
      },
      desktop: {
        enabled: lease && lease.enabled !== false,
        held: Boolean(lease && lease.held),
        mine: Boolean(lease && lease.mine),
        holderPid: Number(lease && lease.holder && lease.holder.pid) || 0,
        holderTool: String((lease && lease.holder && (lease.holder.tool || lease.holder.owner)) || ''),
        queued: Number(lease && lease.queued) || 0,
        watchdogMaxMs: Number(lease && lease.watchdog && lease.watchdog.maxMs) || 0,
      },
      noSleep: guard(() => {
        const st = readSleepState();
        return { mode: String((st && st.mode) || ''), text: String((st && st.text) || '') };
      }, {}),
      mcp: {
        count: mcpServers.length,
        lazy: mcpServers.filter((spec) => spec && spec.lazy === true).length,
        errors: mcpErrors.map((row) => String((row && row.name) || '') + '：' + String((row && row.error) || '')),
      },
      schedule: {
        count: tasks.length,
        paused: tasks.filter((task) => task.paused).length,
        running: tasks.filter((task) => task.running).length,
        nextAt: next ? String(next.nextAt) : '',
        nextName: next ? String(next.name) : '',
        lastRun: lastRun
          ? {
            name: String(lastRun.name || ''),
            ok: lastRun.ok === true,
            at: String(lastRun.at || ''),
            reason: String(lastRun.reason || ''),
          }
          : null,
      },
      sessions: {
        count: alive.length,
        archived: sessionRows.length - alive.length,
        recent: alive
          .slice()
          .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
          .slice(0, 5)
          .map((row) => ({ id: String(row.id), title: String(row.title || ''), messages: Number(row.messages) || 0, updatedAt: String(row.updatedAt || '') })),
      },
      update: guard(() => {
        const view = updateView(cfg);
        return { state: view.state, text: view.text, channel: view.channelName };
      }, {}),
    };
  }

  /**
   * 启动时读旧快照、旧了后台刷一次（B5，照 DSH 0.3.0 的「启动先读已有快照，再后台刷新」）。
   * 窗口先开、网络后头跑；地址空着（默认）就整段跳过 —— 一个字节都不出网。失败不打扰人。
   */
  function refreshUpdateLater() {
    const cfg = readConfig();
    const url = String(cfg.updateUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) return;
    const snap = readSnapshot();
    if (!refreshNeeded({ fetchedAt: snap.fetchedAt, ttlMs: UPDATE_SNAPSHOT_TTL_MS })) return;
    const timer = setTimeout(() => {
      fetchSnapshot({ url, save: true }).catch(() => {});
    }, 3000);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  return { updateView, panelView, refreshUpdateLater };
}
