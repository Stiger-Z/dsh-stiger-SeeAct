/**
 * ui-server 的 HTTP 小工具（2026-12-28 从 `src\server\ui-server.mjs` 拆出，行为逐字不变）。
 *
 * 读请求体（文本 / 二进制）、读 JSON（解析失败统一收口）、回 JSON、知识包上传上限、
 * zip 文件名与收件箱去重。只跟 node:http 的 req/res 打交道，不碰任何业务状态。
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const readBody = (req, limit = 2_000_000) =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体太大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

/**
 * 读 JSON 请求体并收口「解析失败」这一步（F6-json）。
 * · 空 body → {}（与原来 `|| '{}'` 一致）；
 * · 非法 JSON：传了 failBody 就按调用点原来那句 `json(res, 400, failBody)` 回答并回 undefined（调用点 `if (body === undefined) return;`）；
 *   不传 failBody（`handlePptPick`，故意吞掉坏 body）就静默回 {}，不报错。
 * 路由里没有本地 try/catch 的裸解析点不走这里 —— 它们抛到外层是 500，不是 400，保持原样。
 */
export const readJson = async (req, res, failBody) => {
  try {
    return JSON.parse((await readBody(req)) || '{}');
  } catch {
    if (failBody !== undefined) {
      json(res, 400, failBody);
      return undefined;
    }
    return {};
  }
};

/** 知识包上传上限：解压后 32 MB / 500 条目的包，压缩后一般 1–10 MB；给到 40 MB 足够还留余量。 */
export const KB_UPLOAD_MAX = 40 * 1024 * 1024;

/**
 * 二进制版 readBody（0.48.2 知识包上传用）。
 * readBody 一律转 utf8 字符串 —— zip 字节这样一转就废了，所以单开一条只拼 Buffer。
 */
export const readBodyBuffer = (req, limit = KB_UPLOAD_MAX) =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error('请求体太大');
        error.code = 'BODY_TOO_LARGE';
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

/** 上传进来的文件名：只留最后一段、去掉 Windows 非法字符、必须以 .zip 结尾（防路径穿越）。 */
export const safeZipName = (raw) => {
  const flat = String(raw || '')
    .split(/[\\/]/)
    .pop()
    .trim();
  const cleaned = flat.replace(/[\u0000-\u001f<>:"|?*]/g, '').slice(-120);
  return /\.zip$/i.test(cleaned) ? cleaned : '';
};

/** 收件箱里同名就往后编号 —— 覆盖掉上一个人传的包，等于悄悄换文件。 */
export const uniqueInboxPath = (dir, name) => {
  mkdirSync(dir, { recursive: true });
  const stem = name.replace(/\.zip$/i, '');
  let candidate = join(dir, name);
  let n = 1;
  while (existsSync(candidate)) {
    if (n > 200) throw new Error('收件箱里同名文件太多了，先清一清');
    candidate = join(dir, `${stem}-${n}.zip`);
    n += 1;
  }
  return candidate;
};

export const json = (res, status, data) => {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
};
