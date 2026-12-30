# AI见行 · AiSeeAct（DSH 插件）

> 让模型看得见、也动得了 Windows 桌面与网页：截图、OCR、UI 自动化点按输入、浏览器 DOM 级操作；
> 每个动作之后回头核对屏幕**真的变了**，把「变了没有、变在哪块」一起回给模型。

本仓库是 DeepSeek Harness（DSH）插件 `dsh-stiger-SeeAct` 的开源部分。
同一份执行核另有单文件客户端（exe）分发，不在本仓库。

## 安装

装了这个市场之后，在「插件市场」里搜 **见行** 或 **SeeAct**，点安装即可；也可以用命令行：

```sh
dsh plugin add github:Stiger-Z/dsh-stiger-SeeAct
```

装完**重启一次 DSH**（bundle 类插件要重启），然后在任意会话里就能用下面三个工具。

**更新**：在插件市场 / 插件管理里更新或重新安装即可。GitHub 安装出来的是 pnpm 拷贝、没有 `.git`，
插件页的「版本」卡只报告有没有新版、并提示去插件管理更新，不提供一键 `git pull`。

## 给模型的三个工具

| 工具 | 能做什么 |
|---|---|
| `see` | 抓桌面上**变化的那几帧**拼成一张图；`shot` 出一张按窗口裁剪的原分辨率图；`ocr` 取自绘界面里 UI Automation 看不见的文字及其屏幕坐标 |
| `act` | 用 UI Automation 找控件并操作：`find` / `click` / `type` / `key` / `scroll` / `drag` / `launch` / `close` / `wait` / `activate` …；每个写动作顺手复看一眼屏幕并回报变化区域；按 `Esc` 立刻断开控制 |
| `browser` | 走 DevTools 协议驱动系统 Edge/Chrome：按 CSS 选择器或可见文字定位元素，点击落在布局框中心（真输入事件），不拍照、不算坐标 |

`see` / `act` 管自绘桌面程序，`browser` 管网页——两者是两条通道，不是替代关系。

## 系统要求

- Windows 10 / 11
- 宿主自带 Node ≥ 22（不需要另外装）
- 不需要 Python、不需要浏览器驱动；网页通道用系统上的 Edge 或 Chrome
- **不需要 Git**：版本检查对 GitHub 安装读仓库默认分支的 `package.json`，不依赖本机 git

## 许可与收费

**这个插件免费**：没有试用期、没有机器码、没有联网校验，装上就能一直用。

付费的是另一份分发 —— 单文件客户端 `SeeAct.exe`（自带聊天界面，接任意 OpenAI 兼容模型）：
30 天试用 + 机器码授权。插件是那份客户端的执行核，**收费不在插件这层**。

## 可选运行时（不装也能用）

仓库里带了三个安装脚本，按需装；不装时对应能力会自动退回系统自带的那种：

| 需要 | 装它 | 不装的后果 |
|---|---|---|
| 更强的中文 OCR | `powershell -ExecutionPolicy Bypass -File tools\install-paddle-ocr.ps1` | `see ocr` 退回 Windows 自带 OCR |
| 视频抽帧 | `powershell -ExecutionPolicy Bypass -File tools\install-ffmpeg.ps1` | 视频相关动作报「缺 ffmpeg」 |
| 便携 Node（只给独立版用） | `powershell -ExecutionPolicy Bypass -File tools\install-node.ps1` | 插件路径用宿主自带的 Node，无影响 |

这些运行时体积大（合计 ~200 MB），所以**不进本仓库**，要用再装。

## 权限与隐私

装上之后，模型能：读屏幕像素、取窗口文字、模拟鼠标键盘、开关程序、通过 CDP 控制浏览器。
所有处理都在本机；截图和 OCR 文本作为工具结果进入**当次对话**的模型上下文，插件自己不往外发。
浏览器通道用独立的浏览器 profile，不碰你日常那个。

## 文档

- `docs/CONTRACT.md` — 三个工具的参数、返回、失败码（改插件前先读这份）
- `docs/驾驶手册.md` — 用法、失败分流、常见场景怎么走
- `docs/DETAIL.md` / `docs/DETAIL.zh.md` — 插件详情页文案
- `docs/独立执行端-CLI.md` — 不装 DSH 时用 CLI / MCP 跑同一套执行核

## 许可

MIT，见 `LICENSE`。随包的第三方代码与许可见 `third_party/`。
