/**
 * 回执裁剪（0.86.0 · C1「回执统一裁剪」）。
 *
 * 为什么要有这一层：模型每读一次回执就付一次钱、等一次往返。实测（2026-11-20 同题对比）
 * 见行在 shell / ocr / browser read 上把整屏文字（一条命令 32 KB 输出、一页 4000 字正文）
 * 原样塞回去，一场活下来光回执就是几万 token —— 而模型真正用到的常常是头几行（有没有报错、
 * 退出码、第一屏数据）和最后几行（总和 / 最后一条 / 结论）。
 *
 * 口径三条（和 shell 那边的规则一致，别各搞一套）：
 *   ① **头 + 尾**：中间省略，绝不静默丢（省略多少字、总共多少字都写出来）；
 *   ② **说清怎么拿全文**：每个工具给一句可执行的建议（写文件再 read / 缩小范围 / 调 limit）；
 *   ③ **只裁展示，不改事实**：`omitted` 由正文长度算出来，不是猜的。
 */

/** 各工具的回执上限（字符）。给得松一点：这是刹车，不是阈值。 */
export const RECEIPT_CAPS = {
  // 一条命令的输出：8 千字符 ≈ 2–3 千 token。够看清报错和头几屏数据。
  shell: 8000,
  // 跑 Python 的回执常常是数据表：同上。
  run_python: 8000,
  // 读文件：给宽一点（人常常就是要整份内容），但也不是无限。
  file: 9000,
  // 网页正文：一屏正文 4000 字那种，再多也读不完。
  browser: 5000,
  // 认字：一次几百行坐标，超过这个数模型也挑不出东西来。
  see: 7000,
  // 别的工具（skill / web_fetch / schedule / todo…）很少超，超了也按这个兜底。
  default: 12000,
};

/** 每个工具「要全文怎么办」的一句话（写进省略行，模型照着做就能拿到）。 */
const FULL_HINTS = {
  shell: '让命令把输出写进文件（`… | Out-File -Encoding utf8 D:\\temp\\out.txt`），再用 file read 分段看',
  run_python: '把结果写进文件再 file read 分段看，或只 print 摘要',
  file: 'file read 带 offset / limit 分段看（大文件别一次全读）',
  browser: 'read 带 selector 或 id 只读那一块，或者 limit 调大',
  see: '缩小范围（指定 windowId / 区域）或把 maxLines 调小',
  default: '缩小范围再调一次，或先写进文件再用 file read 分段看',
};

export function receiptCap(tool) {
  const key = String(tool ?? '');
  return RECEIPT_CAPS[key] ?? RECEIPT_CAPS.default;
}

export function fullHint(tool) {
  return FULL_HINTS[String(tool ?? '')] ?? FULL_HINTS.default;
}

/**
 * 头部留 65%、尾巴留 30%，中间一行说明（比例按行切，尽量不把一行切两半）。
 *
 * @param {string} text 原始回执
 * @param {{cap?:number, tool?:string, hint?:string}} [options]
 * @returns {{text:string, trimmed:boolean, omitted:number, total:number}}
 */
export function trimReceipt(text, { cap, tool = '', hint } = {}) {
  const body = String(text ?? '');
  const limit = Number.isFinite(Number(cap)) && Number(cap) > 0 ? Math.floor(Number(cap)) : receiptCap(tool);
  const total = body.length;
  if (total <= limit) return { text: body, trimmed: false, omitted: 0, total };

  const headBudget = Math.floor(limit * 0.65);
  const tailBudget = Math.floor(limit * 0.30);
  const lines = body.split('\n');
  const headLines = [];
  let headChars = 0;
  for (const line of lines) {
    if (headChars + line.length + 1 > headBudget) break;
    headLines.push(line);
    headChars += line.length + 1;
  }
  const tailLines = [];
  let tailChars = 0;
  for (let i = lines.length - 1; i >= headLines.length; i -= 1) {
    const line = lines[i];
    if (tailChars + line.length + 1 > tailBudget) break;
    tailLines.unshift(line);
    tailChars += line.length + 1;
  }
  // 切成 0 行时（一行就比整份预算还长）退回按字符切，别把回执裁成空。
  if (!headLines.length) headLines.push(body.slice(0, headBudget));
  if (!tailLines.length) tailLines.push(body.slice(-tailBudget));

  const kept = `${headLines.join('\n')}\n${tailLines.join('\n')}`.length;
  const omitted = Math.max(0, total - kept);
  const how = hint || fullHint(tool);
  return {
    text: [
      headLines.join('\n'),
      `…（中间省略 ${omitted} 字 / 原文共 ${total} 字 —— 要全文：${how}）…`,
      tailLines.join('\n'),
    ].join('\n'),
    trimmed: true,
    omitted,
    total,
  };
}
