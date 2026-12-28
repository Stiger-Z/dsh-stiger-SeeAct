/**
 * 安装根目录的唯一口径。
 *
 * 三种跑法都要对：
 *   · 源码/插件（`node bin\cli.mjs`）：从本文件位置往上两级（`<root>\src\core\paths.mjs`）；
 *   · SEA 单文件（`SeeAct.exe`）：可执行文件所在目录就是根（`src\engine\scripts`、`vendor\scripts` 都在它旁边）；
 *   · 显式指定：环境变量 `SEEACT_HOME`（安装器/测试用）。
 *
 * 为什么单拎出来：0.21.0 起会打成 CJS 单文件，`import.meta.url` 在 SEA 里不再指向源码目录，
 * 各处自己算 `..\..` 会算到 exe 的父目录上去。**新增「找随包文件」的代码一律走这里。**
 */
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function installRoot() {
  const fromEnv = String(process.env.SEEACT_HOME ?? '').trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const exe = basename(process.execPath).toLowerCase();
  // SEA：exe 旁边就是安装根。名字带 seeact 才认，避免把 `node.exe` 认成安装根。
  if (/^seeact(\.exe)?$/.test(exe)) return dirname(process.execPath);
  return join(dirname(fileURLToPath(selfUrl())), '..', '..');
}

/**
 * 本模块自己的 URL。CJS 打包后 `import.meta` 是空的，构建脚本用 `--banner` 把
 * `globalThis.__SEEACT_SELF_URL__` 设成 `pathToFileURL(__filename)`；源码运行时走 `import.meta.url`。
 */
function selfUrl() {
  const injected = globalThis.__SEEACT_SELF_URL__;
  if (typeof injected === 'string' && injected) return injected;
  return import.meta.url;
}

/** 随包脚本目录：先找源码布局，再找安装布局（SEA 分发版把脚本平铺在根下）。 */
export function bundleFile(...candidates) {
  const root = installRoot();
  for (const parts of candidates) {
    const file = join(root, ...parts);
    if (existsSync(file)) return file;
  }
  return join(root, ...candidates[0]);
}
