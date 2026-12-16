/**
 * version-drift —— 「你眼前这个见行，跟真正在干活的那个引擎不是同一版」的检测（0.86.0 · D1）。
 *
 * 真实事故（P2-10）：客户端是 0.85.8，但界面连的引擎 / 插件那条链还是 0.85.4。用户在**新**界面里
 * 按新提示词、发新参数，引擎按**旧**代码解释 —— 于是「明明提示里有 `flow`，它却说没有」这种怪事，
 * 人只会以为程序坏了。以前这件事只有 `doctor` 里那句 warning（得主动去跑才知道），
 * 现在做成**启动就能看见的一条红条**。
 *
 * 判据：拿「本包版本」跟两处现成的真源比 ——
 *   ① MCP/插件引擎的锁（`server.lock` 里的 `version`，插件与 CLI 共用的那一个引擎）；
 *   ② 另一个在自己的窗口/服务里跑着的见行（`ui.lock` 里的 `version`）。
 * 只报**不一样**的；两边都空（老锁没写版本）不算错配 —— 不知道就不吓人。
 *
 * 为什么不比「文件 mtime / 构建时间」：版本号本来就是为了这件事存在的；mtime 在拷贝/解压后全乱。
 */
import { compareVersions } from './version-compare.mjs';

/**
 * @param {object} options
 * @param {string} options.version 本包版本（客户端自己）
 * @param {Array<{label:string, version?:string, pid?:number}>} [options.peers] 其它在跑的东西
 * @returns {{ok:boolean, client:string, rows:Array<{label:string,version:string,pid:number|null,side:'old'|'new'}>, text:string}}
 */
export function collectVersionDrift({ version, peers = [] } = {}) {
  const client = String(version ?? '').trim();
  const rows = [];
  for (const peer of Array.isArray(peers) ? peers : []) {
    const other = String(peer?.version ?? '').trim();
    if (!client || !other || other === client) continue;
    const label = String(peer?.label ?? '').trim() || '另一个见行进程';
    // `side` 只用来换一句话：旧的意味着「新功能在它身上没有」，新的意味着「新功能在你手上这份里没有」。
    const side = compareVersions(other, client) > 0 ? 'new' : 'old';
    rows.push({ label, version: other, pid: Number.isInteger(peer?.pid) ? peer.pid : null, side });
  }
  if (!rows.length) return { ok: true, client, rows: [], text: '' };
  const detail = rows.map((row) => `${row.label} ${row.version}${row.pid ? `（进程 ${row.pid}）` : ''}`).join('、');
  const hasOld = rows.some((row) => row.side === 'old');
  const hasNew = rows.some((row) => row.side === 'new');
  const tail = hasOld
    ? '那个是更早的版本：提示词、参数、工具面都按旧代码解释，新功能在它身上不生效。'
    : '那个是更新的版本：你手上这份还是旧的，新功能要装新版才有。';
  const text = `版本对不上：这个客户端是 ${client}，而 ${detail}${hasNew && hasOld ? '（新旧都有）' : ''}。\n`
    + `${tail}\n`
    + '怎么办：把旧的那个关掉再重开（右下角通知区图标 → 退出；插件是「重启 DSH 会话」），让本机只剩一套见行。';
  return { ok: false, client, rows, text };
}
