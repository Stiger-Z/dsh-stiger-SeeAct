/**
 * notify.mjs —— 定时例程失败时的通知（0.31.0）。
 *
 * 为什么要有：`runs.jsonl` 只有人去查的时候才有用；客户要的是「它半夜失败了，早上我能看见」。
 * 这一层只做三件事，不接邮件服务器、不建告警平台：
 *   ① 每条该通知的失败都落一行 `<状态目录>\schedules\alerts.jsonl`（永远有账）；
 *   ② 可选弹一条 Windows 通知（WinRT toast，不需要装模块）；
 *   ③ 可选跑一条自己的命令（`--notify-cmd "powershell -File notify.ps1"`，告警 JSON 路径当最后一个参数）。
 *
 * 口径：
 *   · **不刷屏**：同一条定时任务 `minGapMin`（默认 30 分钟）内只通知一次；升级成「已暂停」时一定通知；
 *   · **通知失败不影响回放结论**：toast 弹不出来只是 `{ok:false}`，退出码仍按回放本身算；
 *   · **不偷偷发数据**：通知正文只有任务名、阶段、第几步、一句原因（已在 `runs.jsonl` 里的东西）；
 *   · 自检/客户机不让弹窗时走 `SEEACT_NOTIFY_DRY=1`：只记账、返回 `dryRun:true`。
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_MIN_GAP_MIN = 30;
export const NOTIFY_MODES = Object.freeze(['toast', 'cmd', 'off']);

function stateRoot() {
  // 与 schedule.mjs 同一个状态目录：这里不 import 它，避免循环依赖（schedule → notify → schedule）。
  const custom = String(process.env.SEEACT_STATE_DIR ?? '').trim();
  if (custom) return custom;
  const local = String(process.env.LOCALAPPDATA ?? '').trim();
  return local ? join(local, 'SeeAct') : join(process.cwd(), 'data');
}

export function alertsFile() {
  return join(stateRoot(), 'schedules', 'alerts.jsonl');
}

/** 落一行告警账。写不进去不抛（通知不该把回放搞挂）。 */
export function appendAlert(record) {
  try {
    mkdirSync(join(stateRoot(), 'schedules'), { recursive: true });
    appendFileSync(alertsFile(), `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 回填「到底发出去了没有」（同一条告警先落账、再外发 —— cmd 那档的命令要能读到告警文件本身，
 * 所以发送只能在落账之后；发完把 delivery 补进最后一行，台账才是完整的）。
 */
export function updateLastAlertDelivery(at, delivery) {
  const file = alertsFile();
  if (!existsSync(file) || !at) return false;
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim());
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let record;
      try {
        record = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (record?.at !== at) continue;
      record.delivery = delivery;
      lines[i] = JSON.stringify(record);
      writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
      return true;
    }
  } catch {
    /* 台账回填失败不影响回放结论 */
  }
  return false;
}

/** 读最近告警（新的在前）。 */
export function readAlerts(limit = 20) {
  const file = alertsFile();
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim());
  const out = [];
  for (const line of lines.slice(-Math.max(1, limit))) {
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 半行跳过 */
    }
  }
  return out.reverse();
}

/** 上一次给这条定时任务发的告警（用来算间隔）。 */
export function lastAlertFor(name) {
  const wanted = String(name ?? '').trim();
  if (!wanted) return null;
  return readAlerts(200).find((alert) => alert?.schedule === wanted) ?? null;
}

/**
 * 该不该通知。
 *
 * @param {{lastAlert?: object|null, now?: number, minGapMin?: number, escalated?: boolean}} input
 *        `escalated` = 这次是「连续失败到暂停」，跳过间隔限制，一定通知。
 */
export function shouldNotify({ lastAlert = null, now = Date.now(), minGapMin = DEFAULT_MIN_GAP_MIN, escalated = false } = {}) {
  if (escalated) return true;
  if (!lastAlert) return true;
  const at = Date.parse(String(lastAlert.at ?? ''));
  if (!Number.isFinite(at)) return true;
  const gap = Math.max(0, Number(minGapMin) || 0) * 60_000;
  return now - at >= gap;
}

function xmlEscape(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 弹一条 Windows 通知（WinRT toast）。
 *
 * 用 PowerShell 的 AUMID（`{1AC14E77-…}\WindowsPowerShell\v1.0\powershell.exe`）：这样不注册 AppUserModelID
 * 也能弹出来；注册自己的 AUMID 要写开始菜单快捷方式，为一个失败提示不值得。
 * 返回 `{ok, error?}`，**不抛**。
 */
export function toast(title, body, { timeoutMs = 15_000 } = {}) {
  if (String(process.env.SEEACT_NOTIFY_DRY ?? '') === '1') return { ok: true, dryRun: true };
  const safeTitle = xmlEscape(title);
  const safeBody = xmlEscape(body);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
    '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
    `$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>${safeTitle}</text><text>${safeBody}</text></binding></visual></toast>')`,
    '$toast = New-Object Windows.UI.Notifications.ToastNotification $xml',
    "$aumid = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)",
  ].join('\r\n');
  const run = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', timeout: timeoutMs, windowsHide: true },
  );
  if (run.status === 0) return { ok: true };
  const detail = String(run.stderr ?? run.error?.message ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
  return { ok: false, error: detail || `exit ${run.status ?? run.signal ?? '?'}` };
}

/** 跑用户自己的通知命令（`cmd /c`，告警 JSON 路径追加在末尾）。 */
export function runNotifyCmd(cmd, alertPath, { timeoutMs = 60_000 } = {}) {
  const text = String(cmd ?? '').trim();
  if (!text) return { ok: false, error: '--notify-cmd 是空的' };
  if (String(process.env.SEEACT_NOTIFY_DRY ?? '') === '1') return { ok: true, dryRun: true };
  const run = spawnSync('cmd.exe', ['/d', '/s', '/c', text, alertPath], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  if (run.status === 0) return { ok: true };
  const detail = String(run.stderr ?? run.error?.message ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
  return { ok: false, error: detail || `exit ${run.status ?? run.signal ?? '?'}` };
}

/** 通知正文一行：任务名 · 阶段 · 第几步 · 原因。 */
export function alertLine({ name, phase, step, text, streak }) {
  const parts = [`「${name}」`];
  if (phase === 'needs-human') parts.push('停下等人');
  else if (phase === 'paused') parts.push('已暂停');
  else parts.push('失败了');
  if (step) parts.push(`第 ${step} 步`);
  if (streak) parts.push(`连续 ${streak} 次`);
  const reason = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (reason) parts.push(`：${reason}`);
  return parts.join(' ');
}
