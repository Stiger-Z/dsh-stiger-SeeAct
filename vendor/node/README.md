# vendor\node —— 随包 Node 运行时

> 2026-12-03。客户机上不一定有 Node，而账本 MCP server（`servers.json` 里的 `ledger`）、审阅台、
> 外部 `.mjs` 脚本都要一个能跑的运行时，所以随包带一份。

## 这是什么

| 项 | 值 |
| --- | --- |
| 文件 | `node.exe`（单个自包含可执行文件，x64） |
| 版本 | **v22.23.2**（与打包机 `C:\Program Files\nodejs\node.exe` 同版本） |
| 体积 | 87 MB |
| 谁用 | 账本 MCP server（`vendor\node\node.exe vendor\ledger\bin\mcp-server.mjs`）、审阅台、外部 `.mjs` |

`node.exe` **不进 git**（`.gitignore` 的 `vendor/node/node.exe`）。从 clone 的机器重建：

```powershell
pwsh -File tools\install-node.ps1 -From 'C:\Program Files\nodejs\node.exe'
pwsh -File tools\install-node.ps1 -Check        # 只体检
vendor\node\node.exe --version                  # 期望 v22.23.2
```

## 进包路径

- `tools\build-sealed.mjs` 的 `copy('vendor','vendor')` 自动拷进 `dist\`；
- 封条 `walk` 已排除 `vendor/node/`（第三方可替换件，不每次启动算 sha256）；
- Inno `[Files]` 是 `recursesubdirs`，自动进安装包，**不用改 `SeeAct.iss`**。

## 许可

Node.js 是 MIT（含其依赖的许可，完整清单见 <https://github.com/nodejs/node/blob/main/LICENSE>）。
分发时保留以下版权与许可声明：

```
Copyright Node.js contributors. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.
```
