/**
 * run-python.mjs —— 独立版 agent 的「跑 Python 代码」执行层（0.61.0 起；0.86.0 · D3 加能力探测）。
 *
 * 为什么单独一个工具、不让模型用 shell 拼 `python -c "…"`：
 *   · 引号 / 中文 / JSON / 正则进了 PowerShell 字符串就要转义两次，模型十次有三次拼坏；
 *   · 代码走 stdin 之外的独立参数更稳（`-c <code>` 由 spawn 原样传，不经过 shell）。
 *
 * 口径：
 *   · 解释器：先 `python`，没有就试 `py -3`（Windows 上两种装法都常见）；都没有就如实说「没装 Python」。
 *   · 编码：`-X utf8` + `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8` —— 中文 print 不出乱码（0.61.0 实测）。
 *   · 超时 / 截断 / 停止与 shell 同一条路（`runProcess`），不另写一份。
 *   · **不装包、不改环境**：这一步只跑代码；要装东西让模型用 shell 并先问人（审批层拦）。
 *   · **不谎称有什么包（0.86.0 · D3）**：单 exe 分发里没有内置 numpy/Pillow 这回事，装没装取决于
 *     用户机器上的那个 Python。所以缺包时**当场探一次**（`import numpy` 这类），把「谁、哪一版、
 *     有没有 numpy/PIL/pandas…」写进回执 —— 模型据此决定是 `pip install`（先问人）还是改写。
 */
import { existsSync } from 'node:fs';

import { bundleFile } from './paths.mjs';
import { runProcess, SHELL_MAX_OUTPUT, SHELL_MAX_TIMEOUT_MS, SHELL_TIMEOUT_MS, clampNumber } from './shell.mjs';

/**
 * 候选解释器：**随包优先**（`vendor\python\python.exe`），其次系统 `python` / `py -3`。
 * 为什么随包优先：客户机上可能没装 Python，而 run_python 是独立版的主力执行面 ——
 * 代码不经过 shell，引号 / 中文 / JSON 都不用转义两次。随包那份与见行同版本、同编码口径。
 * `py -3` 是一个命令两段，所以每项都是 `[命令, 前置参数]`。
 */
export function pythonCandidates() {
  const bundled = bundleFile(['vendor', 'python', 'python.exe']);
  return [
    ...(existsSync(bundled) ? [[bundled, []]] : []),
    ['python', []],
    ['py', ['-3']],
  ];
}

/** 值得探的第三方包（写报告/看表格/算数这几类活最常要的）。名字就是 `import` 名。 */
export const PROBE_PACKAGES = Object.freeze(['numpy', 'PIL', 'pandas', 'openpyxl', 'docx', 'pptx']);

/** 探测脚本：输出一行 JSON，解析失败就是空（探测失败不该影响主流程）。 */
const PROBE_CODE = [
  'import json, sys',
  'probe = {"exe": sys.executable, "version": sys.version.split()[0], "packages": {}}',
  `for name in ${JSON.stringify(PROBE_PACKAGES)}:`,
  '    try:',
  '        __import__(name)',
  '        probe["packages"][name] = True',
  '    except BaseException:',
  '        probe["packages"][name] = False',
  'print(json.dumps(probe, ensure_ascii=False))',
].join('\n');

/** 每个解释器只探一次（进程内缓存；探失败也缓存，免得每条失败回执都重探一遍）。 */
const probeCache = new Map();

/**
 * 探这台机器上某个解释器「是哪一版、有哪些包」。永不抛：探不出来回 null。
 * @returns {Promise<{exe:string, version:string, packages:Record<string, boolean>}|null>}
 */
export async function probePython(exe, prefix = [], { signal } = {}) {
  const key = `${exe} ${prefix.join(' ')}`.trim();
  if (probeCache.has(key)) return probeCache.get(key);
  const pending = (async () => {
    const result = await runProcess(exe, [...prefix, '-X', 'utf8', '-c', PROBE_CODE], {
      timeoutMs: 10_000,
      maxOutput: 4096,
      env: { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      signal,
    });
    if (result.meta?.ok !== true) return null;
    const line = String(result.text ?? '').split('\n').reverse().find((row) => row.trim().startsWith('{'));
    if (!line) return null;
    try {
      const parsed = JSON.parse(line.trim());
      const packages = {};
      for (const name of PROBE_PACKAGES) packages[name] = parsed?.packages?.[name] === true;
      return { exe: String(parsed?.exe ?? exe), version: String(parsed?.version ?? ''), packages };
    } catch {
      return null;
    }
  })();
  probeCache.set(key, pending);
  return pending;
}

/** 从回执正文里挑出「缺了哪个包」：`ModuleNotFoundError: No module named 'numpy'`（兼容旧式 `ImportError` 的同一句话）。 */
export function missingModules(text) {
  const found = new Set();
  const source = String(text ?? '');
  // 只认这一句：它同时覆盖 `ModuleNotFoundError` 与老式 `ImportError` 的写法。
  // （别再按 `ModuleNotFoundError:` 后面的词抓 —— 那抓到的是 "No" 这个词，不是包名。）
  for (const match of source.matchAll(/No module named ['"]([A-Za-z_][\w.]*)['"]/g)) {
    const name = String(match[1] ?? '').split('.')[0];
    if (name) found.add(name);
  }
  return [...found];
}

/**
 * 缺包时补的那句话（0.86.0 · D3）。探不到就只说实话：不编造有哪些包。
 */
export function missingPackageHint({ missing = [], probe = null } = {}) {
  const names = missing.length ? missing : ['某个第三方包'];
  const list = names.join('、');
  const head = `这台机器上的 Python 没有 ${list}。`;
  if (!probe) {
    return `${head}\n（这个工具只跑代码、不装包；要装就用 shell 跑 pip install ${names[0]}，装包会先问人。）`;
  }
  const have = Object.entries(probe.packages).filter(([, ok]) => ok).map(([name]) => name);
  const lack = Object.entries(probe.packages).filter(([, ok]) => !ok).map(([name]) => name);
  const where = `${probe.exe || 'python'}${probe.version ? ` · Python ${probe.version}` : ''}`;
  const lines = [
    `${head}（这台机器用的是 ${where}）`,
    `已经能 import 的：${have.length ? have.join('、') : '无（只有标准库）'}；没有的：${lack.length ? lack.join('、') : '无'}。`,
    `要装：shell 跑 \`pip install ${names[0]}\`（装包会先问人）；不想装就改写成标准库或上面已有的包。`,
  ];
  return lines.join('\n');
}

/**
 * `run_python` 工具：跑一段 Python 代码。
 *
 * @param {{code?:string, script?:string, cwd?:string, timeoutMs?:number, maxOutput?:number}} args 模型给的参数
 * @param {{signal?:AbortSignal, defaultTimeoutMs?:number}} [options]
 */
export async function runPython(args = {}, { signal, defaultTimeoutMs = SHELL_TIMEOUT_MS } = {}) {
  const code = String(args.code ?? args.script ?? '').trim();
  if (!code) {
    return { text: 'run_python 缺 code：给一段 Python 代码（例如 "print(1 + 1)"）。', meta: { ok: false, code: 'PYTHON_NO_CODE' } };
  }
  const cwd = String(args.cwd ?? '').trim() || undefined;
  const timeoutMs = clampNumber(args.timeoutMs, 500, SHELL_MAX_TIMEOUT_MS, defaultTimeoutMs);
  const maxOutput = clampNumber(args.maxOutput, 256, 200 * 1024, SHELL_MAX_OUTPUT);
  const env = { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };

  for (const [exe, prefix] of pythonCandidates()) {
    const result = await runProcess(exe, [...prefix, '-X', 'utf8', '-c', code], {
      cwd,
      timeoutMs,
      maxOutput,
      env,
      signal,
    });
    // 只有「这台机器根本没有 python」才换下一个候选；解释器在、代码跑挂了就照实返回。
    if (result.meta?.code === 'EXE_NOT_FOUND') continue;
    if (result.meta?.ok === true) return result;
    // 缺包（D3）：探一次这台机器有什么，再把「谁/哪版/有哪些包/怎么装」补在回执后面。
    const missing = missingModules(result.text);
    if (!missing.length) return result;
    const probe = await probePython(exe, prefix, { signal });
    const hint = missingPackageHint({ missing, probe });
    const patched = { ...result, text: `${String(result.text ?? '').trimEnd()}\n${hint}` };
    patched.meta = { ...(result.meta ?? {}), missingPackages: missing, python: probe ? { exe: probe.exe, version: probe.version } : null };
    return patched;
  }
  return {
    text: '没找到 Python：随包解释器（vendor\\python\\python.exe）与系统的 `python` / `py -3` 都不在。装一个 Python，或改用 shell 跑别的方式。',
    meta: { ok: false, code: 'PYTHON_NOT_FOUND' },
  };
}
