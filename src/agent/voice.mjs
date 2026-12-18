/**
 * 云端语音转写（B4 · 2026-12-14，照 DSH 0.3.0 的「本地为主、云端兜底」）。
 *
 * 为什么要这一层：听写本来是壳子（installer\shell）用 Windows 自带 zh-CN 引擎做的 —— 离线、不要 key，
 * 代价是**术语多、句子长时认不准**，而且认不出的时候就干脆没有字。真按那种句子去改代码，人得重说三遍。
 * 所以留一条兜底：本地没出字（或出了但明显不对）时，把这一段的录音丢给一个 OpenAI 兼容的
 * `/audio/transcriptions` 接口再转一遍 —— 页面录、服务端转，密钥不出服务端。
 *
 * 三条口径（改这里之前先看）：
 *   1. **默认关**：没配就不该有任何一次上传（离线机器上连点都不该点）。
 *   2. **密钥复用模型配置的思路**：`voiceApiKey` 空 → 用主模型的 apiKey；`voiceBaseUrl` 空 → 用主模型 baseUrl。
 *      但**语音模型名必须显式填**（`whisper-1` / `FunAudioLLM/SenseVoiceSmall` 这种各家不同），不猜。
 *   3. **错误说人话**：401 / 404 / 429 / 断网各有一句，别把服务商原文整坨丢给人。
 */

export const VOICE_DEFAULTS = Object.freeze({
  /** 开不开云端兜底 */
  voiceCloud: false,
  /** 转写接口的 baseUrl（空 = 用主模型那套）；填到 `/v1` 或整个 `/audio/transcriptions` 都认 */
  voiceBaseUrl: '',
  /** 转写的 key（空 = 用主模型的 apiKey） */
  voiceApiKey: '',
  /** 转写模型名（必填，各家不同，不猜） */
  voiceModel: '',
});

/** 一段话录最长多少字节（12 MB ≈ opus 32kbps 的 50 分钟，够用了）。 */
export const VOICE_MAX_BYTES = 12 * 1024 * 1024;

/** 把配置里的四项规整成能直接用的形状（写坏/写空都回落默认）。 */
export function normalizeVoiceConfig(config = {}) {
  const source = config && typeof config === 'object' ? config : {};
  return {
    voiceCloud: source.voiceCloud === true || source.voiceCloud === 'true',
    voiceBaseUrl: String(source.voiceBaseUrl || '').trim().replace(/\/+$/, ''),
    voiceApiKey: String(source.voiceApiKey || '').trim(),
    voiceModel: String(source.voiceModel || '').trim(),
  };
}

/**
 * 转写接口的完整地址。
 * 认三种填法：整个接口地址（原样用）· 到 `/v1`（补 `/audio/transcriptions`）· 只到域名（补 `/v1/...`）。
 */
export function transcribeUrl(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (/\/audio\/transcriptions$/i.test(base)) return base;
  if (/\/v\d+$/i.test(base)) return `${base}/audio/transcriptions`;
  return `${base}/v1/audio/transcriptions`;
}

/** 录音的 mime → 上传时的文件名（接口按扩展名认容器，别一律叫 audio.bin）。 */
export function audioFileName(mime) {
  const type = String(mime || '').toLowerCase();
  if (type.includes('ogg')) return 'audio.ogg';
  if (type.includes('mp4') || type.includes('m4a') || type.includes('aac')) return 'audio.m4a';
  if (type.includes('wav') || type.includes('wave')) return 'audio.wav';
  if (type.includes('mpeg') || type.includes('mp3')) return 'audio.mp3';
  return 'audio.webm';
}

/**
 * 这一项配全了没有。返回值要么 `{ ok: true, url, model, key }`，要么 `{ ok: false, why }`
 * —— `why` 直接能给页面 display（「设置 → 语音识别 → 转写模型」这种指路话）。
 */
export function voiceReady(config) {
  const v = normalizeVoiceConfig(config);
  if (!v.voiceCloud) return { ok: false, why: '云端语音转写没开（设置 → 语音识别）' };
  const base = v.voiceBaseUrl || config?.baseUrl || '';
  const key = v.voiceApiKey || config?.apiKey || '';
  const url = transcribeUrl(base);
  if (!url) return { ok: false, why: '没填转写地址（设置 → 语音识别 → 转写地址）' };
  if (!key) return { ok: false, why: '没填转写密钥（设置 → 语音识别 → 转写密钥）' };
  if (!v.voiceModel) return { ok: false, why: '没填转写模型名（设置 → 语音识别 → 转写模型，如 whisper-1）' };
  return { ok: true, url, model: v.voiceModel, key };
}

/** 服务商回的错误码 → 一句人话。 */
export function voiceErrorText(status, body) {
  const text = String(body || '').trim().replace(/\s+/g, ' ');
  const short = text.length > 160 ? `${text.slice(0, 160)}…` : text;
  if (status === 401 || status === 403) return '转写密钥不对或被拒（401）—— 核对「设置 → 语音识别 → 转写密钥」';
  if (status === 404) return '这个地址没有转写接口（404）—— 填到 /v1 或直接填整个 /audio/transcriptions';
  if (status === 413) return '这段录音太大，服务端不收（413）—— 分短一点说';
  if (status === 429) return '转写接口在限流（429）—— 等几秒再说，或换一个 key';
  if (status >= 500) return `转写服务出错了（${status}）${short ? `：${short}` : ''}`;
  return `转写没成（${status || '网络'}）${short ? `：${short}` : ''}`;
}

/** multipart/form-data 手工拼（不依赖 FormData / Blob 的版本差异，也好看清到底发了什么）。 */
export function buildTranscribeBody({ model, audio, mime, language = 'zh' }) {
  const boundary = `----seeact${Math.random().toString(16).slice(2)}`;
  const parts = [];
  const push = (text) => parts.push(Buffer.from(text, 'utf8'));
  push(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n`);
  if (language) push(`--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\n${language}\r\n`);
  push(`--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\njson\r\n`);
  push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${audioFileName(mime)}"\r\n`
    + `Content-Type: ${mime || 'audio/webm'}\r\n\r\n`);
  parts.push(Buffer.isBuffer(audio) ? audio : Buffer.from(audio || ''));
  push(`\r\n--${boundary}--\r\n`);
  return { boundary, body: Buffer.concat(parts) };
}

/**
 * 真转一次。返回 `{ ok, text }` 或 `{ ok: false, error }` —— **不抛**：页面那边只想知道成没成。
 *
 * `audio` 是一段录音的字节；`mime` 是录它的容器（webm / ogg / m4a / wav）。
 */
export async function transcribeAudio({ audio, mime = 'audio/webm', config = {}, fetchImpl = fetch, timeoutMs = 60_000, language = 'zh' } = {}) {
  const ready = voiceReady(config);
  if (!ready.ok) return { ok: false, error: ready.why };
  const bytes = Buffer.isBuffer(audio) ? audio : Buffer.from(audio || []);
  if (!bytes.length) return { ok: false, error: '这段录音是空的（点一下麦克风就开始录，别上来就停）' };
  if (bytes.length > VOICE_MAX_BYTES) return { ok: false, error: '这段录音太大（超过 12 MB）' };

  const { boundary, body } = buildTranscribeBody({ model: ready.model, audio: bytes, mime, language });
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), Math.max(1000, timeoutMs)) : null;
  try {
    const response = await fetchImpl(ready.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ready.key}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(body.length),
      },
      body,
      ...(controller ? { signal: controller.signal } : {}),
    });
    const raw = await response.text();
    if (!response.ok) return { ok: false, status: response.status, error: voiceErrorText(response.status, raw) };
    let text = '';
    try {
      const parsed = JSON.parse(raw);
      text = String(parsed.text ?? parsed.transcription ?? '').trim();
    } catch {
      text = String(raw || '').trim();
    }
    if (!text) return { ok: false, status: response.status, error: '转过来了，但是一个字都没有 —— 这段可能没人声' };
    return { ok: true, text };
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
    return { ok: false, error: aborted ? '转写超时了（连不上或太慢）' : `连不上转写地址：${String(error?.message || error)}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
