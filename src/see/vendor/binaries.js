/**
 * binaries.js — 找 ffmpeg 在哪。
 *
 * 为什么需要：DSH 桌面版把媒体工具装在 `~/.dsh/tools/ffmpeg/bin/`，**不进 PATH**
 * （和 dsh-video-storyboard 用的是同一份）。插件里写裸 `'ffmpeg'`，在 Windows 上
 * 可能刚好能用（OBS 之类会往 PATH 里塞），在 macOS 上就是 ENOENT —— 而这一个
 * ENOENT 会伪装成"插件坏了"。
 *
 * 优先级（0.20.3 起第一格是随包）：
 *  1. 显式环境变量（DSH_FFMPEG_PATH / FFMPEG_PATH / DSH_FFMPEG_DIR）—— 要换版本就指这里
 *  2. **随包**：`<安装目录>\vendor\ffmpeg\ffmpeg(.exe)`（分发版 zip 里带着，离线机器开箱可用）
 *  3. $DSH_HOME/tools/ffmpeg/bin/ffmpeg
 *  4. $DSH_HOME/bin/ffmpeg
 *  5. 裸 `ffmpeg`，交给 PATH —— 找不到时由 ffmpeg 自己报 ENOENT，错误信息原样保留
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { installRoot } from '../../core/paths.mjs';

const exe = (platform) => (platform === 'win32' ? '.exe' : '');

/**
 * @param {{env?:NodeJS.ProcessEnv, platform?:NodeJS.Platform}} [opts]
 * @returns {{path:string, source:string}}
 */
export function resolveFfmpeg({ env = process.env, platform = process.platform } = {}) {
  const name = `ffmpeg${exe(platform)}`;
  const explicit = env.DSH_FFMPEG_PATH || env.FFMPEG_PATH || '';
  if (explicit) return { path: explicit, source: 'env' };

  const dir = env.DSH_FFMPEG_DIR;
  if (dir) return { path: join(dir, name), source: 'DSH_FFMPEG_DIR' };

  // 2. 随包（分发版 zip 里带着）：`<安装目录>\vendor\ffmpeg\ffmpeg.exe`。装在只读位置也不影响 —— 只是读。
  try {
    const bundled = join(installRoot(), 'vendor', 'ffmpeg', name);
    if (existsSync(bundled)) return { path: bundled, source: 'bundled' };
  } catch {
    /* 拿不到安装根（老版本/非常规启动）→ 继续往下找，别让 ffmpeg 解析把整个工具拖垮 */
  }

  const home = env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  const candidates = [
    join(home, 'tools', 'ffmpeg', 'bin', name),
    join(home, 'bin', name),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return { path, source: path };
  }
  return { path: name, source: 'PATH' };
}
