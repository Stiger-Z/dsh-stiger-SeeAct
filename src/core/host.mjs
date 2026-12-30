/**
 * host.mjs —— core 与宿主之间唯一的接口面（0.19.0 抽取）。
 *
 * core 只要求一件事：`saveImage({ data, mediaType, name }) -> ref`（把 PNG 交给宿主，返回它的引用）。
 *   - DSH 侧：ref = 附件库的附件对象（`ctx.attachments.saveImage`，适配层在 `src\index.js`）；
 *   - MCP 侧：ref = `{ type:'image', data:<base64>, mimeType:'image/png' }`。
 * 别的宿主能力（日志、事件、配置）一律不进 core —— 日志走 server 自己的 stderr，配置是普通参数传进来。
 * `saveImage` 可以不给（自检 / 纯进程台架里不需要图）：那就一个附件都拿不到，和「宿主没声明 attachments」同形。
 * 详见 docs\独立执行端-MCP-设计.md §2.2。
 */

/** 建立 core 用的宿主接口。 */
export function createHost({ saveImage } = {}) {
  return { saveImage: typeof saveImage === 'function' ? saveImage : null };
}

/** 把一张拼图交给宿主（core 不认识「附件库」，只认 host.saveImage）。 */
export async function attachSheet(host, sheet, extraName = '') {
  if (!host?.saveImage || !sheet?.png) return [];
  try {
    const ref = await host.saveImage({
      data: sheet.png,
      mediaType: 'image/png',
      name: `seeact-${Date.now()}${extraName}.png`,
    });
    return ref ? [ref] : [];
  } catch {
    return [];
  }
}

/** 把磁盘上的 PNG 交给宿主（一次成像 / OCR 的图走这条路，不经过拼图管线）。 */
export async function attachPng(host, filePath, nameBase = 'shot') {
  if (!host?.saveImage || !filePath) return [];
  try {
    const { readFile } = await import('node:fs/promises');
    const data = await readFile(filePath);
    const ref = await host.saveImage({
      data,
      mediaType: 'image/png',
      name: `seeact-${nameBase}.png`,
    });
    return ref ? [ref] : [];
  } catch {
    return [];
  }
}
