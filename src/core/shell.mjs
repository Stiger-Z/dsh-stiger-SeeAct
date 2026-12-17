/**
 * shell.mjs —— 独立版 agent 的「跑本机命令」执行层（0.61.0 起）。
 *
 * 为什么要有：DSH 里模型能先 `Get-Process` 查客户端在不在、跑脚本、看环境 ——
 * 独立版以前只有 see / act / browser / file 四个工具，想干这些只能开浏览器硬点。
 * 这一层把「跑一条 PowerShell 命令」变成和 see/act 一样的普通工具。
 *
 * 四条约定（别改坏）：
 *   ① **只跑命令、不猜内容**：调用方给什么就执行什么（和 CLI 同一条原则），不在这里做危险命令黑名单 ——
 *      黑名单挡不住真危险、只会误拦正常命令。危险动作靠**审批层**（设置里 approvals 打开时 shell 先问人）与提示词口径。
 *   ② **超时必须能真停**：kill 子进程，Windows 上再 taskkill /T /F 兜底 —— 一条 `Start-Sleep 9999` 不能把会话挂死。
 *   ③ **输出截断要说明**：模型上下文有限，大输出只给前 + 后两段，中间写「省略了多少字」，绝不能静默丢。
 *   ④ **回执说清退出码**：命令失败 ≠ 工具失败（exit 3 也是「跑过了」）。ok 按退出码判，文案里带退出码，模型据此换方式。
 *
 * core 不 import agent —— 这层只认「命令 + 参数」，台架 `tools\test-agent-tools.mjs` 直接调它，不碰桌面。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { stopClause } from './stop-reason.mjs';

/** 严格 UTF-8 解码器：解不出来就抛（用来判断「这段字节到底是不是 UTF-8」）。 */
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });
/** GBK 解码器：中文 Windows 的控制台默认编码。Node 若编成 small-icu 就没有这个编码，拿不到就退回宽松 UTF-8。 */
const GBK = (() => {
  try {
    return new TextDecoder('gbk');
  } catch {
    return null;
  }
})();

/**
 * 去掉**尾部半截**的 UTF-8 序列（字节上限截断可能正好切在多字节字符中间）。
 * 只从最后 4 个字节里找首字节，找不到就整段原样返回 —— 截断永远发生在尾巴上。
 */
function trimIncompleteUtf8Tail(buf) {
  const n = buf.length;
  let i = n - 1;
  for (let seen = 0; i >= 0 && seen < 4; seen += 1, i -= 1) {
    const byte = buf[i];
    if (byte < 0x80) return buf;                    // ASCII：完整
    if ((byte & 0xc0) !== 0x80) {                   // 首字节
      const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
      return n - i >= need ? buf : buf.subarray(0, i);
    }
  }
  return n > 0 ? buf.subarray(0, Math.max(0, i + 1)) : buf;
}

/**
 * 管道输出解码（0.85.9）。
 *
 * 为什么不能一律 `toString('utf8')`：shell 在命令前面垫的那句 `[Console]::OutputEncoding=UTF8`
 * 属于**同一个被 -Command 解析的脚本** —— 脚本解析失败（ParserError）时这一行根本没执行，
 * PowerShell 就用自己的默认编码写报错（中文 Windows = GBK 936；5.1 的本地化报错也是 GBK），
 * 原生命令（ipconfig / tasklist …）的输出同样是 GBK。按 UTF-8 解这些字节，中文就变成
 * `[int]$r.��` / `��[����ȱ��…`（用户截图里那个红框：GBK 字节被逐段解成 U+FFFD）。
 *
 * 口径：先按 UTF-8 **严格**解；解不出来再按 GBK 解；GBK 也不行就退回宽松 UTF-8（不抛错）。
 * 为什么必须严格：GBK 里不少字节对**碰巧**是合法 UTF-8（一个中文字能解成 א / σ 这类），
 * 宽松解码会把这种误判当成成功，乱码就留在回执里了。
 */
export function decodeOutput(chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk ?? '');
  if (buf.length === 0) return '';
  const whole = trimIncompleteUtf8Tail(buf);
  try {
    return UTF8_STRICT.decode(whole);
  } catch {
    /* 不是 UTF-8：接着试 GBK */
  }
  if (GBK) return GBK.decode(buf);
  return buf.toString('utf8');
}

/**
 * PowerShell 的 CLIXML 错误流 → 人看得懂的纯文本（1.1.23）。
 *
 * 现象：`powershell.exe` 5.1 把 stderr 上的错误序列化成
 * `#< CLIXML …><Objs Version="1.1.0.1" …><S S="Error">_x001B_[31;1mParserError: …</S></Objs>`
 * —— 里面是**转义过的 ANSI**（`_x001B_[31;1m` 之类）与 `_x000D__x000A_` 断行。
 * 以前这坨 XML 原样进回执、原样进界面（用户截图：满屏 `<S S="Error">`，
 * 真错因「参数列表中缺少参数」被埋在里面，看着像产品崩了）。
 *
 * 现在按段取出 Error / Warning / Verbose，还原 `_xHHHH_` 与 XML 实体、剥掉颜色，
 * 拼成正常的多行错误；「退出码 N · 用时」那两行头部不动。取不到内容就返回 null（调用方保留原文）。
 *
 * @returns {{text:string, decoded:string}|null} text = 整段回执（CLIXML 已被替换成可读错误）
 */
export function decodeClixml(text) {
  const src = String(text ?? '');
  const block = /#<\s*CLIXML\s*<Objs\b[^>]*>[\s\S]*?<\/Objs>/.exec(src);
  if (!block) return null;
  const lines = [];
  const item = /<S S="(?:Error|Warning|Verbose)">([\s\S]*?)<\/S>/g;
  let m;
  while ((m = item.exec(block[0])) !== null) {
    // 先 XML 实体（&lt; 之类），再 PowerShell 自己的 _xHHHH_ —— 两者互不嵌套。
    let piece = m[1]
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/_x([0-9a-fA-F]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    lines.push(stripAnsi(piece));
  }
  const decoded = lines
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!decoded) return null;
  return { text: src.replace(block[0], () => decoded), decoded };
}

/** 默认超时 60 s（一条查进程/跑脚本的命令够用；长任务自己传 timeoutMs）。 */
export const SHELL_TIMEOUT_MS = 60_000;
/** 超时上限 10 分钟（再长就不是「一步」了，会让人以为卡死）。 */
export const SHELL_MAX_TIMEOUT_MS = 600_000;
/** 默认输出上限 32 KB（模型上下文友好；要更多自己传 maxOutput）。 */
export const SHELL_MAX_OUTPUT = 32 * 1024;
/** 输出上限的硬顶 200 KB（防止把一整份日志塞回模型）。 */
export const SHELL_OUTPUT_CAP = 200 * 1024;

/** 数字参数归一：非数字/越界都不炸，掉回默认值。 */
export function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/**
 * 剥掉 ANSI 控制序列（0.85.1）。
 *
 * 为什么：PowerShell 会把表头写成 `ESC[32;1mName ESC[0m`、把错误写成 `ESC[31;1m…`，这些字节经管道原样带到
 * 回执里 —— 模型看到的是 `[0m[32;1m` 这种噪声（白占 token，还容易误会成内容），界面上也是花花绿绿的杂字
 * （用户截图里那段 `[0m[32;1m---[0m` 就是它）。这里统一剥成纯文本。
 * 只认 CSI（`ESC [ 参数 终止符`），不碰正常文字。
 */
export function stripAnsi(text) {
  return String(text ?? '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/** cwd：没传就用当前目录；传了必须存在（否则 PowerShell 会起在怪地方，错误还很难懂）。 */
function resolveCwd(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { cwd: process.cwd() };
  const dir = resolve(text);
  if (!existsSync(dir)) return { error: `cwd 目录不存在：${dir}` };
  return { cwd: dir };
}

/** 杀进程树：先 kill，Windows 上再 taskkill /T /F（PowerShell 里跑的子进程一起收）。 */
function killTree(child) {
  try {
    child.kill();
  } catch {
    /* 已经退出了 */
  }
  if (process.platform === 'win32' && child?.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => {});
    } catch {
      /* 杀不掉就算了，超时回执已经说出去了 */
    }
  }
}

/**
 * 跑一个本机进程并收集输出（shell / run_python 共用）。
 *
 * @param {string} exe
 * @param {string[]} args
 * @param {{cwd?:string, timeoutMs?:number, maxOutput?:number, env?:object, signal?:AbortSignal}} [options]
 * @returns {Promise<{ok:boolean, text:string, meta:{ok:boolean, code?:string, exitCode?:number, durationMs:number, truncated?:number, stopped?:boolean}}>}
 */
export function runProcess(exe, args, { cwd, timeoutMs = SHELL_TIMEOUT_MS, maxOutput = SHELL_MAX_OUTPUT, env, signal } = {}) {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    const limit = clampNumber(maxOutput, 256, SHELL_OUTPUT_CAP, SHELL_MAX_OUTPUT);
    let child;
    try {
      child = spawn(exe, args, {
        cwd,
        windowsHide: true,
        env: { ...process.env, ...(env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolvePromise({
        ok: false,
        text: `命令没能启动（${String(error?.message ?? error)}）。`,
        meta: { ok: false, code: 'SPAWN_FAILED', durationMs: 0 },
      });
      return;
    }

    // 0.85.9：收原始字节、最后再解码（见 decodeOutput 的说明）。
    // 字节上限按「一个字最多 4 字节」（UTF-8）折算 —— 先截字节再解码，才不会把多字节字符从中间切断。
    const byteCap = limit * 4;
    const chunks = [];
    let bytes = 0;
    let omittedBytes = 0;
    let settled = false;
    let timer = null;
    let onAbort = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      // 0.85.1：回执一律纯文本 —— PowerShell 的颜色码不进模型上下文，也不进界面
      if (result && typeof result.text === 'string') {
        result.text = stripAnsi(result.text);
        // 1.1.23：powershell.exe 5.1 的 CLIXML 错误流还原成可读错误（见 decodeClixml）。
        const clix = decodeClixml(result.text);
        if (clix) {
          result.text = clix.text;
          result.meta = { ...(result.meta && typeof result.meta === 'object' ? result.meta : {}), clixml: true };
        }
      }
      resolvePromise(result);
    };

    const collect = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (bytes >= byteCap) {
        omittedBytes += buf.length;
        return;
      }
      const room = byteCap - bytes;
      if (buf.length <= room) {
        chunks.push(buf);
        bytes += buf.length;
        return;
      }
      chunks.push(buf.subarray(0, room));
      bytes += room;
      omittedBytes += buf.length - room;
    };

    /** 把收下的字节解成回执正文；顺带算「省略了多少字」（按这段输出自己的平均字节/字折算）。 */
    const readOutput = () => {
      const decoded = decodeOutput(Buffer.concat(chunks));
      const body = decoded.length > limit ? decoded.slice(0, limit) : decoded;
      const perChar = decoded.length > 0 ? bytes / decoded.length : 1;
      const omitted = (decoded.length - body.length) + (omittedBytes > 0 ? Math.round(omittedBytes / Math.max(1, perChar)) : 0);
      return { text: body.trim(), omitted };
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    child.on('error', (error) => {
      const code = error?.code === 'ENOENT' ? 'EXE_NOT_FOUND' : 'SPAWN_FAILED';
      finish({
        ok: false,
        text: code === 'EXE_NOT_FOUND'
          ? `找不到可执行文件「${exe}」：这台机器上没有它，换一条路（shell 用 pwsh/powershell，run_python 用 python/py）。`
          : `命令启动失败：${String(error?.message ?? error)}`,
        meta: { ok: false, code, durationMs: Date.now() - startedAt },
      });
    });

    timer = setTimeout(() => {
      killTree(child);
      const partial = readOutput().text;
      finish({
        ok: false,
        text: `命令超过 ${clampNumber(timeoutMs, 500, SHELL_MAX_TIMEOUT_MS, SHELL_TIMEOUT_MS)} ms 没结束，已终止。\n${partial ? `已收到的输出：\n${partial}` : '（终止前没有任何输出）'}`,
        meta: { ok: false, code: 'TIMEOUT', durationMs: Date.now() - startedAt },
      });
    }, clampNumber(timeoutMs, 500, SHELL_MAX_TIMEOUT_MS, SHELL_TIMEOUT_MS));

    if (signal) {
      onAbort = () => {
        killTree(child);
        finish({
          ok: false,
          stopped: true,
          // 0.81.2：为什么停的按 signal.reason 说（人按的 / 页面连接断了），别一律「你点了「停止」」。
          text: `已停止（${stopClause(signal.reason)}，这条命令被终止了；已经跑出去的副作用不会撤回）。`,
          meta: { ok: false, code: 'STOPPED', stopped: true, durationMs: Date.now() - startedAt },
        });
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('close', (code, signalName) => {
      const durationMs = Date.now() - startedAt;
      const exitCode = typeof code === 'number' ? code : -1;
      const ok = exitCode === 0;
      const head = signalName
        ? `命令被 ${signalName} 终止 · 用时 ${(durationMs / 1000).toFixed(1)} s`
        : `退出码 ${exitCode} · 用时 ${(durationMs / 1000).toFixed(1)} s`;
      const { text: body, omitted } = readOutput();
      const truncatedNote = omitted > 0 ? `（输出太长：共约 ${body.length + omitted} 字，只保留前面 ${body.length} 字，省略 ${omitted} 字）` : '';
      const text = [
        head,
        truncatedNote,
        body || '（没有任何输出）',
      ].filter(Boolean).join('\n');
      finish({
        ok,
        text,
        meta: {
          ok,
          code: ok ? undefined : (exitCode < 0 ? 'KILLED' : 'EXIT_NONZERO'),
          exitCode,
          durationMs,
          truncated: omitted || undefined,
        },
      });
    });
  });
}

/**
 * 把一段 PowerShell 脚本编成 `-EncodedCommand` 的参数（base64 / UTF-16LE）。
 * 单拎出来是为了能被台架直接验：编码 → 解码回来必须逐字相同（中文、引号、换行都不许变）。
 */
export function encodePsScript(script) {
  return Buffer.from(String(script ?? ''), 'utf16le').toString('base64');
}

/**
 * 选哪条命令行参数把脚本递进去（0.86.0 · D2）。
 * 短脚本一律 `-EncodedCommand`；超过 24 000 字符的 base64（命令行上限 32 767 的一半左右）退回 `-Command`。
 * @returns {{args: string[], transport: 'encoded'|'command'}}
 */
export function psArgsFor(script) {
  const text = String(script ?? '');
  const encoded = encodePsScript(text);
  if (encoded.length <= 24_000) {
    return { args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], transport: 'encoded' };
  }
  return { args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', text], transport: 'command' };
}

/**
 * `shell` 工具：跑一条 PowerShell 命令。
 *
 * @param {{command?:string, cmd?:string, cwd?:string, timeoutMs?:number, maxOutput?:number}} args 模型给的参数
 * @param {{signal?:AbortSignal, defaultTimeoutMs?:number, deadline?:number}} [options]
 *   `deadline` = 整轮墙钟到点的绝对时刻（`startedAt + wallClockMs`）。给就按「剩余预算」夹住单条命令 ——
 *   否则一条 `Invoke-WebRequest` 能跑 200 秒，墙钟护栏只在两步之间检查，一整轮就从 20 分钟溢出到 22 分 15 秒
 *   （2026-11-25 实测那一轮）。
 */
export async function runShell(args = {}, { signal, defaultTimeoutMs = SHELL_TIMEOUT_MS, deadline } = {}) {
  const command = String(args.command ?? args.cmd ?? '').trim();
  if (!command) {
    return { text: 'shell 缺 command：给一条 PowerShell 命令（例如 "Get-Process -Name Kingdee* | Select-Object Id,ProcessName"）。', meta: { ok: false, code: 'SHELL_NO_COMMAND' } };
  }
  const cwdInfo = resolveCwd(args.cwd);
  if (cwdInfo.error) return { text: cwdInfo.error, meta: { ok: false, code: 'SHELL_BAD_CWD' } };
  let timeoutMs = clampNumber(args.timeoutMs, 500, SHELL_MAX_TIMEOUT_MS, defaultTimeoutMs);
  // 墙钟剩余不多时，别让一条命令把它撑穿（见上面的 @param 说明）。
  if (Number.isFinite(deadline)) {
    const remaining = Math.max(1000, Number(deadline) - Date.now());
    timeoutMs = Math.min(timeoutMs, remaining);
  }
  // pwsh 7 的输出编码默认 UTF-8；powershell 5.1 中文 Windows 下是 GBK —— 开头那句把控制台/管道都纠到 UTF-8，
  // 这样正常输出两种 PowerShell 都按 utf8 解码（5.1 上实测过 `[Console]::OutputEncoding` 这条）。
  // 0.85.9：这句属于**同一个被解析的脚本**，脚本解析失败时它不执行 —— 所以报错仍是 GBK，
  // 解码端必须留 GBK 兜底（见 decodeOutput）。
  const wrapped = `$ErrorActionPreference='Continue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`;
  // PowerShell 5.1 只把 `-Command` 后面那段当**命令行文本**按当前代码页解 —— 中文 Windows 是 GBK，
  // 而 Node 传过来的是 UTF-16 转出的字符串，于是带中文的命令被 5.1 读成乱码/半截引号，直接 ParserError
  // （用户实测：同一个命令 pwsh 7 能跑、powershell.exe 5.1 报「字符串缺少终止符」）。
  // `-EncodedCommand` 收的是 base64(UTF-16LE)，整段脚本原样过去、不过代码页，也从根上免了引号转义。
  // 命令行上限 32 767 字符：base64 会膨胀到 UTF-16 长度的 2.67 倍，太长的仍退回 `-Command`
  // （那种长度的命令本来就该落成 .ps1 文件，别指望塞命令行）。
  const { args: psArgs, transport } = psArgsFor(wrapped);

  // 1.1.23：shell 里模型自己调的 python（`python xxx.py`）也让 Python 按 UTF-8 写 stdout ——
  // 和上面垫的 UTF-8 控制台编码一致，于是 `python … 2>&1 | Out-String` 这类管道里的中文不再被解成 ◆
  // （2026-11-25 实测：一条 check_prose.py 的输出整段变成 ◆，模型没法读）。
  // 原生程序（csc / sqlcmd / net …）写的是 GBK，改不了它们，那条口径不变（见下面的 encodingLoss 提示）。
  const envUtf8 = { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };

  let result = await runProcess('pwsh', psArgs, { cwd: cwdInfo.cwd, timeoutMs, maxOutput: args.maxOutput, signal, env: envUtf8 });
  if (result.meta?.code === 'EXE_NOT_FOUND') {
    result = await runProcess('powershell.exe', psArgs, { cwd: cwdInfo.cwd, timeoutMs, maxOutput: args.maxOutput, signal, env: envUtf8 });
  }
  // 递脚本的方式写进 meta：诊断包里「这条中文命令为什么没 ParserError」能一眼看到（D2）。
  if (result?.meta && typeof result.meta === 'object') result.meta = { ...result.meta, transport };
  // 0.85.1：超时只说「已终止」模型会照着原样再跑一遍（用户截图里就是这么烧步数的）。补一句为什么超、
  // 下一步怎么改小 —— 这两句都是能直接照做的动作，不是安慰。
  if (result.meta?.code === 'TIMEOUT') {
    result.text += '\n（超时多半是范围太大：整盘 -Recurse、全盘搜文件、等人工确认的命令。'
      + '把范围缩小（加 -Depth 2、限定到具体目录、用 -Filter）或拆成几条分开跑；'
      + '确实要跑久一点，先传 timeoutMs（最长 600000）再跑。）';
  }
  // 1.1.19：回执里出现 U+FFFD，几乎一定是**原生程序的中文输出被 PowerShell 的文本层解坏了**。
  // 实测（2026-11-25）：同一条 csc 报错，不接管道时字节原样回来、按 GBK 兜底解得对；
  // 一旦接 `2>&1 | Select-Object` 或 `*> 文件`，PowerShell 先按控制台编码把 GBK 字节当 UTF-8 解成 U+FFFD，
  // 之后谁也救不回来 —— 那一轮 74 步里有 3 条编译报错就这么变成 `δ���ҵ�Դ�ļ�`，模型只能靠猜。
  // 不解码口径一起改的原因：文本层改成 936 会把 emoji / 生僻字（Write-Output "◆ 😀"）反过来弄坏。
  if (typeof result.text === 'string' && result.text.includes('\uFFFD')) {
    result.text += '\n（上面的 � 是原生程序（csc / sqlcmd / appcmd / net …）的中文输出被 PowerShell 的管道解坏了：'
      + '一旦接 `| Select-Object` / `| Select-String` / `*> 文件`，PowerShell 会先按控制台编码把字节解成文本，解错就救不回来。'
      + '改法：①去掉管道重跑（字节原样回来，见行自己按 GBK 解）；'
      + '②要裁剪就先 `cmd /c "命令 > out.txt 2>&1"` 再 `file read` 读它。别用 `Get-Content` 读这种文件 —— 它按 UTF-8 解，一样坏。）';
    if (result.meta && typeof result.meta === 'object') result.meta = { ...result.meta, encodingLoss: true };
  }
  return result;
}
