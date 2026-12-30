/**
 * 截图证据：`GET /api/shot?path=`（2026-12-28 从 `src\server\ui-server.mjs` 拆出，行为逐字不变）。
 * 只发本机 `<状态目录>\shots\` 里的图片（realpath 越界即拒；见函数上方的边界说明）。
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { stateDir } from '../../license/license.mjs';
import { json } from './http.mjs';

/**
 * 截图证据（0.29.0 · F）：`GET /api/shot?path=<绝对路径>`，只发**本机截图目录**里的图片。
 *
 * 边界（这是一个把本地文件读给页面看的口子，宽一点就是任意文件读取）：
 *   · 先 realpath（防 `..` 与符号链接/junction 绕路），再要求落点确实在 `<状态目录>\shots\` 里面；
 *   · 只认 png/jpg/webp 后缀（不按 content-type 猜，猜错也没关系 —— 它只是拒绝的理由变了）；
 *   · 仍然要 token（在路由前面统一校验过），`no-store` 不进缓存。
 */
export function handleShot(req, res, url) {
  const file = String(url.searchParams.get('path') || '');
  if (!file) return json(res, 400, { error: '缺少 path（要一张截图的绝对路径）' });
  const root = join(stateDir(), 'shots');
  let real;
  try {
    real = realpathSync(resolve(file));
  } catch {
    return json(res, 404, { error: '截图不存在（可能已被清理）' });
  }
  if (!real.startsWith(root + sep)) {
    return json(res, 403, { error: '只允许看 AI见行自己的截图（shots 目录）' });
  }
  if (!/\.(png|jpe?g|webp)$/i.test(real)) return json(res, 415, { error: '只发图片' });
  if (!existsSync(real)) return json(res, 404, { error: '截图不存在（可能已被清理）' });
  const data = readFileSync(real);
  res.writeHead(200, {
    'content-type': real.toLowerCase().endsWith('.png') ? 'image/png' : (real.toLowerCase().endsWith('.webp') ? 'image/webp' : 'image/jpeg'),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': data.length,
  });
  res.end(data);
}
