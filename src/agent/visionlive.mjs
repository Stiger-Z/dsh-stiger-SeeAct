/**
 * 「我这个端点/这个模型到底看不看得见图」—— 一条能跑出结论的检查（0.58.0）。
 *
 * 由来：0.57.0 在文档里写死过「DeepSeek 的模型不收图」，那是照公开文档猜的、一次请求都没发。
 * 用户反问「deepseek-v4-flash 不是有多模态么？DSH 为什么可以？」→ 真发一次，答对「左蓝右红」。
 * 所以这条检查存在的意义就一条：**让「看不看得见图」永远是个能被推翻的实测结论，而不是谁的推断。**
 *
 * 两头共用：`SeeAct.exe vision-check`（装机后没源码也能验）与 `tools\test-vision-live.mjs --real`。
 */
import { chatCompletion } from './provider.mjs';
import { looksLikeVisionRejection } from './vision.mjs';

const QUESTION = '这张图左半边是什么颜色、右半边是什么颜色？只回一行：左X右Y';

/**
 * 240×120、左半边纯蓝右半边纯红的 PNG（309 字节）—— **内置**，不靠 ffmpeg、不写临时文件。
 *
 * 一开始是拿 ffmpeg 现造，结果在受限环境里 ffmpeg 写不了临时目录（`Permission denied`），
 * 检查就报「缺 ffmpeg」，把「端点看不看得见图」误报成环境问题。内置一张图没有这个面。
 */
const PROBE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAPAAAAB4CAIAAABD1OhwAAAA/ElEQVR42u3SwQ0AMAjEsKP77wxTUPGwR4hSSYd9nRLhgycBhgZDg6HB0BgaDA2GBkODoTE0GBoMDYYGQ2NoMDQYGgwNhsbQYGgwNBgaDI2hwdBgaDA0GBpDg6HB0GBoMDSGBkODocHQGBoMDYYGQ4OhMTQYGgwNhgZDY2gwNBgaDA2GxtBgaDA0GBoMjaHB0GBoMDQYGkODocHQYGgwNIYGQ4OhwdBgaAwNhgZDg6ExNBgaDA2GBkNjaDA0GBoMDYbG0GBoMDQYGgyNocHQYGgwNBgaQ4OhwdBgaDA0hgZDg6HB0GBoDA2GBkODoTE0GBoMDYYGQ2NoMDTcMiEQAu+B1zThAAAAAElFTkSuQmCC';

/** 内置测试图 → 直接拼成内容块（不落盘，也没有「造不出来」这条路）。 */
export function probeImagePart() {
  return { type: 'image_url', image_url: { url: `data:image/png;base64,${PROBE_PNG_BASE64}`, detail: 'auto' } };
}

/** 从模型那句话里判：看没看见。 @returns {'ok'|'partial'|'blind'|'empty'} */
export function judgeVisionAnswer(answer) {
  const text = String(answer || '').trim();
  if (!text) return 'empty';
  const blue = /蓝/.test(text);
  const red = /红/.test(text);
  const sides = /左/.test(text) && /右/.test(text);
  if (blue && red && sides) return 'ok';
  if (blue || red) return 'partial';
  return 'blind';
}

/**
 * 真发一次，看模型认不认得出颜色。
 * @param {{config:object, statePath?:string, workDir:string, log?:(line:string)=>void, keep?:boolean}} options
 * @returns {Promise<{ok:boolean, answer:string, verdict:string, reason?:string, status?:number, file?:string}>}
 */
export async function checkVision({ config, log = () => {} }) {
  // 内置图：连「造图」这一步都没有，所以这条检查只会因为**端点/模型**而失败，不会被环境带偏。
  const part = probeImagePart();
  log('测试图：内置 240×120 PNG（左半边纯蓝、右半边纯红）');
  const url = String(part?.image_url?.url || '');
  // 别写 Math.round(url.length/1024)：309 字节的图会显示成「0 KB」，读起来像没发东西。
  log(`发出去的是：${url.slice(0, 32)}…（图 ${Math.max(1, Math.round((url.length * 3) / 4 / 1024))} KB，base64 ${url.length} 字符）`);

  let answer = '';
  try {
    const { message } = await chatCompletion({
      config: { ...config, stream: false, maxTokens: 200 },
      messages: [{ role: 'user', content: [{ type: 'text', text: QUESTION }, part] }],
    });
    answer = String(message?.content ?? '').trim();
  } catch (error) {
    const status = error?.status;
    const detail = String(error?.message ?? error).slice(0, 300);
    if (looksLikeVisionRejection(error)) {
      return { ok: false, answer: '', verdict: 'blind', status, reason: `这个端点/模型不收图片（HTTP ${status ?? '?'}）：${detail}` };
    }
    return { ok: false, answer: '', verdict: 'blind', status, reason: `请求失败（HTTP ${status ?? '?'}）：${detail}` };
  }

  const verdict = judgeVisionAnswer(answer);
  return { ok: verdict === 'ok', answer, verdict };
}
