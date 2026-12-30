/**
 * ui.lock —— 「本机谁在跑见行界面」（0.84.0 起，0.86.0 从 `bin\cli.mjs` 抽出来）。
 *
 * 为什么抽出来：版本对不上的红条（0.86.0 · D1）要在**界面里**判，界面服务（`src\server\ui-server.mjs`）
 * 也得读这把锁；锁的读写口径只能有一份，不然「cli 写、server 读」迟早对不上（比如加了字段一边忘了加）。
 *
 * 锁只在真开了窗口时写（`--no-open` 的不写）；锁坏了 / pid 死了 / 文件读不出，一律当「没有界面在跑」——
 * 宁可多起一个服务，也别让一个死锁挡住人双击。
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * @param {string} file `ui.lock` 路径
 * @returns {{pid:number, url:string, port:number, version:string, startedAt:string}|null}
 */
export function readLiveUiLock(file) {
  try {
    if (!existsSync(file)) return null;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const pid = Number(data?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    process.kill(pid, 0); // 只探活，不发信号
    return {
      pid,
      url: typeof data?.url === 'string' ? data.url : '',
      port: Number(data?.port) || 0,
      // 0.86.0 · D1：锁里从这一版起带版本号；老锁没有就是空串（不当成错配，只是不知道）
      version: typeof data?.version === 'string' ? data.version : '',
      startedAt: typeof data?.startedAt === 'string' ? data.startedAt : '',
    };
  } catch {
    return null;
  }
}

export function writeUiLock(file, value) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  } catch {
    /* 写不了锁不拦启动：最坏是第二次双击多起一个服务 */
  }
}

export function dropUiLock(file) {
  try {
    unlinkSync(file);
  } catch {
    /* 已经不在了 */
  }
}

/**
 * 只删还是自己这一版的锁。旧实例退出前可能已经有新实例写好锁了：
 * 那时候旧进程的 exit handler 若还把锁整个删掉，新窗口就再也叫不回来了。
 */
export function dropUiLockIfPid(file, pid) {
  const wanted = Number(pid);
  if (!Number.isInteger(wanted) || wanted <= 0) return false;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (Number(data?.pid) !== wanted) return false;
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}
