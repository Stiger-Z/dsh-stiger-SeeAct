# 见行 CLI（独立执行端）

> 0.19.0 起，`see` / `act` / `browser` 三个通道的执行体已经从 DSH 插件里抽成**宿主无关**的 `src\core\**`，
> 所以「只装了 Windows + Node + ffmpeg 的机器」也能直接跑同一个动作 —— 不用装 DSH、不用插件、不用开关。
> 这份文档是 CLI 的对外契约（冻结版见 `00、DSH助手\temp\s0-extract\cli-spec.md`，验收脚本 `tools\test-cli-acceptance.mjs`）。
> 设计背景与 MCP 服务器（同一套 core）见 `docs\独立执行端-MCP-设计.md`。

## 1. 怎么跑

```bat
node bin\cli.mjs <see|act|browser> <动作> [参数...] [--json] [--out <目录>] [--setting key=value]
```

- 入口只有 `bin\cli.mjs`；`package.json` 里注册了 `bin: { "seeact": "bin/cli.mjs" }`，`npm i -g` 后可直接 `seeact act click --ocr 确定`。
- **只 import `src\core\**` + Node 内建**：不碰 `src\index.js`（它依赖 `@deepseek-ai/schemastery` / cordis），
  所以从任意目录 `node <插件目录>\bin\cli.mjs …` 都能跑，不需要 `npm install`（插件没有运行时依赖）。
  抓屏要的 ffmpeg **0.50.0 起插件包自带**（`vendor\ffmpeg\ffmpeg.exe`）；独立版发布仓不带二进制，打封条包时拷。
- 例：

```bat
node bin\cli.mjs see shot --json
node bin\cli.mjs see ocr --query 确定
node bin\cli.mjs act find --query 保存 --with-value
node bin\cli.mjs act click --ocr 确定 --expect "{\"value\":\"ZEBRA-1234\"}"
node bin\cli.mjs act type --ocr 输入框 --text 你好 --clear
node bin\cli.mjs browser open --url https://example.com --json
```

## 2. 参数口径

| DSH 里传的 | 命令行写 | 说明 |
| --- | --- | --- |
| `{ action: 'click', ocr: '确定' }` | `act click --ocr 确定` | 通道 + 动作是**位置参数**，其余按 kebab-case |
| `withValue: true` | `--with-value` | 布尔量：`--xxx` = true，`--no-xxx` = false |
| `x: 100` / `toX: 300` | `--x 100 --to-x 300` | 数字参数按名字认（见下），值必须是纯数字 |
| `expect: { value: '1234' }` | `--expect "{\"value\":\"1234\"}"` | 对象/数组参数（`until` / `within` / `from` / `to` / `expect` / `region` / `regions` / `steps`）按 JSON 解，解不动就当字符串 |
| `text: '007'` | `--text 007` | **不认识的名字一律当字符串** —— 宁可让 core 报错，也不猜类型 |

- 数字参数：`x y toX toY dx dy deltaX deltaY clickCount ocrNth nth steps timeoutMs verifyMs waitWindowMs
  pointCheckMs pollMs intervalMs maxLines maxWidth pid quietMs fps limit times maxSheets budget`
  （`maxSheets` = `see watch` 多帧抽取上限；`budget` = `browser context` / `browser read` 的页面上下文预算字符数）。
- **可重复参数**：`--arg` / `--env` / `--header` / `--set` / `--keys` 可以写多次并**累积成数组**
  （其余参数照旧「后一个覆盖前一个」）。`--keys` 还会把 JSON 数组展开，所以下面三种写法等价：
  `--keys '["ctrl","a"]'` ≡ `--keys ctrl --keys a` ≡ `--keys ctrl+a`。
  **数组是「同时按下」的一个组合键，不是依次按** —— 要依次按请分多次 `act key`。
  （2026-12-01 修：此前 `keys` 既不在 JSON 表也不在可重复表，core 里又被吞成空数组，
  CLI 三种写法全报 `key needs a non-empty 'keys' array`。）
- **不会重复解析**：`--ocr 1234` 是字符串 `"1234"`（OCR 要找的文字），`--x 1234` 是数字。
- 设置覆盖：`--setting ffmpegPath=D:\tools\ffmpeg.exe`（可重复），值按「真/假 / 数字 / 字符串」自动归类，
  其余没给的走 `defaultSettings()`（`src\core\settings.mjs`，与插件设置页同一份归一表）。

## 3. 输出与退出码

文本模式（默认）：先打 core 的 `text`，有图片再逐行 `图片：<绝对路径>`。

`--json`：stdout **只有一行** JSON（不 pretty-print —— 逐行读、管道接管都直接吃）：

```json
{ "ok": true, "text": "…", "images": [{ "path": "C:\\Users\\…\\Temp\\seeact-cli-1234\\01-seeact-shot.png" }], "meta": {} }
```
（上面为了可读拆了行，实际输出是一行。）

- 图片**落盘**（默认 `<临时目录>\seeact-cli-<pid>\`，`--out` 可改；文件是原样 PNG，不重编码），
  stdout 里不给 base64 —— 大图 base64 会把终端和上下文撑爆。
- `meta.ok === false` 的失败也照常打印 text / meta（模型能按 `meta` 分支），只是退出码非 0。

| 退出码 | 含义 |
| --- | --- |
| 0 | 成功（`meta.ok !== false`） |
| 1 | 工具报错（`meta.ok === false` 或抛异常）；`routine run` 回放没走完也用它 |
| 2 | 用法错（通道/动作缺失、`--setting` 没写 `=`） |
| 3 | 环境问题（非 Windows、缺 ffmpeg / 引擎起不来）；**`routine run --idle` 因「人在用」跳过也是 3** |
| 4 | 授权问题（试用到期 / 没注册） |
| 5 | 停在「要人做」的步骤（`needs-human`）：`routine run` 与定时里的 `run` 都用它，人做完再跑一次，不会自己重试 |
| 6 | 这条定时任务**已暂停**（连续失败到上限或手动 pause）：这一拍直接跳过、不动作，要 `schedule resume` 才继续（0.31.0；例程与自由任务共用） |

## 4. 验收（S0 的定义）

在一台**只有 Windows + Node + ffmpeg、没装 DSH** 的机器上，`tools\test-cli-acceptance.mjs` 跑 8 条断言：

1. `--help` / `--version` 通；
2. import 闭包里没有 `@deepseek-ai/`、`cordis`、`schemastery`、`src\index.js`；
3. `see shot --json` 给出 PNG（魔数 `89 50 4E 47`）且文件存在；
4. `act find` 在探针窗里看到「确定 / 取消」两个按钮；
5. `act click --ocr 确定` 后探针自己写出的 `clicked.json` 变成 `确定`；
6. `act find --edit --with-value` 读回输入框的值 `ZEBRA-1234`；
7. `act click --ocr 取消` 后 `clicked.json` 变成 `取消`；
8. 收尾：探针进程按 PID 杀掉、临时目录删掉、无残留。

探针窗 `tools\click-probe.ps1` 是 WinForms 小窗（标题 `SeeAct 独立端台架`，TextBox 初始 `ZEBRA-1234`，
两个按钮只写 `<StateDir>\clicked.json`，不关窗）—— 这样「点到了没有」由探针自己留证据，不靠模型自述。

**2026-11-12 本机实测：8/8 · exit 0 · 30.4 s（连跑三次 8/8）。** 第一次真机是 5/8，两条根因都不在 CLI：
① 台架只取 stdout 最后一行解析，而当时 `--json` 是 pretty-print 多行 → CLI 收紧成单行，台架同时改成「整体优先、最后一行兜底」；
② 探针 12 pt 中文被 Windows OCR 读花（`OCR_TEXT_NOT_FOUND · 扫了 0 行字`）→ 探针字号提到 28 pt 微软雅黑
（20 pt 时「取消」会被拆成「取 氵 肖」）。**教训：小字号中文 OCR 不可靠是探针的前提条件，不是判据能放宽的地方。**

## 5. 与 DSH 插件的关系

- 同一份执行体：DSH 侧 `src\index.js` 只负责工具定义、宿主适配（`buildHost`）、门（胶囊 / 会话级收起）、口径与版本卡，
  执行全部走 `src\core\**`；CLI 只换了个宿主（`createHost({ saveImage })` 把 PNG 写盘）。
- Esc 门禁、验证、元素仓库、OCR 判定这些**行为一字不差**（抽取脚本 `tools\verify-core-extract.mjs` 钉着逐字一致）。
- CLI 是**一次性**进程：跑完自动 `releaseAll(state)`（停采集、退浏览器、退引擎），不常驻、不预热。

## 6. 分发版里怎么用（S1）

装完之后（见 [`分发版-打包与安装.md`](分发版-打包与安装.md)）**不用系统 Node、不用自己装 ffmpeg**：

```bat
cd /d %LOCALAPPDATA%\SeeAct
seeact act status                 :: = runtime\node\node.exe bin\cli.mjs act status
seeact see shot --json            :: 图落盘，stdout 只有一行 JSON
seeact see ocr --query 确定 --lines  :: 带行框（每行文字 + 屏幕像素框 + score），技能定位吃这份
seeact see template --template C:\t\icon.png --region 1600,560,40,40
                                  :: 图标 + 区域框的 NCC 粗匹配（1.1.50）：命中给屏幕坐标 + 分数，
                                  :: 不到阈值回 TEMPLATE_NO_MATCH 且不给坐标（--threshold 默认 0.9）
seeact doctor                     :: 体检（同一套参数，--json 可脚本读）
seeact probe --title 一部分标题     :: 新程序先探一次选路（1.1.49）：MSAA / UIA / OCR 哪档能用，只读
seeact probe --pid 1234 --json --out 台账.json
                                   :: 也可给 --hwnd <句柄>；--skip-ocr 快 0.3 s；只读，不激活不点不打字
seeact support                    :: 出诊断包（0.82.2）：最近 30 分钟日志+体检 打成一个 zip 发回来
seeact support --last 2h --no-sessions --out D:\临时
                                  :: 换时间窗 / 不带会话正文 / 换落点；--json 给程序读
seeact version                    :: 版本 / 装在哪 / 用的是随包运行时还是系统 Node
seeact update                     :: 当前版本 + 精确升级步骤（tarball 无 .git，不做原地检查更新）
seeact mcp-config --client cherry :: 出客户端 MCP 配置（cherry/claude/cursor/cline/continue/raw）
seeact learn --export 回流.md      :: 经验回流导出（失败码/耗时，无截图）
```

- `version` / `update` / `mcp-config` / `learn` 是本包新增的**薄子命令**（只做参数转发，不碰执行核）：
  `doctor` / `mcp-config` / `learn` 都剥掉子命令本身再把其余参数原样传给对应脚本。

- **`probe`（1.1.49）是新程序的第一条命令**：对一扇窗口依次量 MSAA / UIA / OCR，出「这个程序属于哪一档」
  （① MSAA / ② UIA / ③ 键盘 / ④ OCR / ⑤ 截图 / ⑥ 叫人）+ 下一步该用哪条工具命令；每档有硬超时
  （25/20/30 s），目标程序卡死也不会把探路拖住。只读：不激活窗口、不点、不打字，客户机上可直接跑。
  退出码：0 = 探完（结论可能是「只能看像素」）/ 1 = 引擎起不来 / 2 = 参数或窗口找不到。档位口径见
  [`驾驶手册.md`](驾驶手册.md) §2b；探完把结论记一行 `00、DSH助手\reports\程序选路台账.md`。

- **`see template`（1.1.50）只做「图标 + 区域框」的粗匹配**：`--template <png>` + `--region "x,y,w,h"` 必给，
  `--threshold` 默认 0.9、`--maxMatches` 默认 3。边界：不旋转 / 不缩放 / 不带透明通道（模板按屏幕原尺寸截）；
  没到阈值 = `ok:false` + `TEMPLATE_NO_MATCH`（只有 `best`，没有坐标）。口径与分流见
  [`驾驶手册.md`](驾驶手册.md) §4 / §5 / §9。

- **`support`（0.82.2）是客户报障时那一条**：`SeeAct.exe support` 不用装 Node、不用管仓库，默认把**最近 30 分钟**的
  工具日志（`experience.jsonl`）、窗口内的会话与审计 trace、体检（与 `doctor` 同一份 `collectDoctor`）、
  引擎锁 / 桌面租约（token 打掉）、当时在跑的 SeeAct 进程打成一个 zip，落在 **`<文档>\见行诊断`**，
  回执一行「诊断包已生成：<路径>」。`--last 30m|2h|1d` / `--since 11:18` 换时间窗（上限 24 h），
  `--no-sessions` 不带会话正文，`--out <目录>` 换落点，`--json` 给程序读。
  包里**不含** `secrets.json` / `license.key` / `agent.json` 的 key；窗口内 0 条记录时退回最近 200 条并在
  `summary.md` 里标明。客户机器上会打字的那位可以让他先看 `summary.md` 再发。

- `seeact.cmd` 把包内 `runtime\node`、`runtime\ffmpeg\bin` 放进 PATH，并在 ffmpeg 真存在时才设
  `FFMPEG_PATH` / `DSH_FFMPEG_PATH`；runtime 缺则退回系统 `node` 并 warning。
- 参数、输出、退出码与本文件 §2 / §3 一字不差 —— 分发版只是「换个 node 跑同一个 `bin\cli.mjs`」。

## 7. 独立 agent：`run`（0.21.0）

`run` 让 exe **自己干活**，机器上不用装 DSH / Claude Desktop 或任何客户端：配一次模型 API，之后
`SeeAct.exe run "任务"` 就是「模型先看、再决定 see/act/browser、跑完给一句话结论」。

```bat
SeeAct.exe config set --api-key sk-xxxx           :: DeepSeek 的 key（platform.deepseek.com 拿）
SeeAct.exe config                                  :: 看当前配置（key 打码）+ 配置文件在哪
SeeAct.exe config path                             :: 只打印配置文件的绝对路径
SeeAct.exe run "打开记事本，输入 hello，告诉我窗口标题"
SeeAct.exe run --file task.txt --steps 40          :: 任务写文件里；最多 40 步（默认 200，1.1.16 起）
SeeAct.exe run "…" --json                          :: 结果给程序读
```

- 配置存 `<安装目录>\data\agent.json`（源码/插件侧是 `%LOCALAPPDATA%\SeeAct\agent.json`）；
  **环境变量优先**：`SEEACT_API_KEY` / `SEEACT_BASE_URL` / `SEEACT_MODEL`（临时机器上不想落盘就用这个）。
- 任何 OpenAI 兼容端点都行：`--base-url` 写**根**（`https://api.deepseek.com`），代码自己补
  `/chat/completions`；写成带 `/v1` 或已带 `/chat/completions` 都会被纠正/直用。401/403/404/429/400
  各给一句人话 + 下一步（404 专门写「DeepSeek 不要带 /v1」）。
- 两条道分开管：`config` **不碰授权也不碰 GUI**（试用到期也能改配置）；`run` 会真的动鼠标键盘，
  **和 `see` / `act` 走同一道授权门**（试用到期 exit 4）。
- 上下文里**看图的模型能直接看截图**（0.56.0 起 `see shot` 的图会随下一轮补发）；要逐字文字仍走 `see ocr`
  （模型不支持视觉时图会被忽略，`ocr` 是保底）。
- `--steps` / `--timeout` / `--temperature` 都在 `config set` 里改并持久化；`--steps` 只在本次生效。
- **定时那一拍的记账口**（0.68.0）：`--idle 5`（人还在用就跳过，exit 3；默认 0 = 不查空闲）、`--run-log <jsonl>`（每拍落一条）、
  `--schedule <名>` + `--max-failures` + `--notify toast|cmd|off` + `--notify-cmd` + `--notify-gap`
  （失败计数到顶自动暂停、该通知就通知）、`--approve-policy deny|allow|allow:<kind,…>`（无人值守时写操作怎么处置）。
  这些是 `schedule add`（例程与 `--task` 两种）自己在计划任务命令行里带上的，手敲 `run` 只在前台补跑时用；
  `--json` 回执里多 `state`（这一拍之后的失败计数/暂停）与 `notified`（发了什么、发没发出去）。
- 实现只要 Node 内置模块 + `src\core\**`（SEA 单文件装不下 npm 依赖），HTTP 走 `fetch`：
  `src\agent\config.mjs`（配置）/ `provider.mjs`（OpenAI 兼容客户端 + 错误翻译）/ `prompt.mjs`（见行身份 + 十三条干活规矩）/
  `tools.mjs`（**十一个工具** see/act/browser/**file**/**shell**/**run_python**/**web_fetch**/**web_search**/**skill**/**todo**/**schedule**，直连
  `runSee`/`runAct`/`runBrowser`/`runFileTool`/`runShell`/`runPython`/`runWebFetch`/`runWebSearch`/`loadSkillBody`/`runTodoTool`/`runScheduleTool`）/
  `loop.mjs`（tool_calls 串行执行 + 回执回填 + 步数预算 —— **预算数的是动作数**，模型轮次另给「动作预算 + 12」的上限；
  模型只回一段「我打算这样做：1. … 2. …」而没有工具调用时，这一轮**不再当成答复收工**，推回去让它真的动手，最多推两次）。
- **`schedule` 是给聊天用的（0.71.0）**：用户说「每天 9:30 帮我查未审单据」，模型调
  `schedule({action:"add", task:"…", daily:"09:30"})` 就落成一条计划任务（也可 `routine:"…routine.json"`、`every:"30m"`）——
  与 `SeeAct.exe schedule add` / 侧栏「定时任务」页**同一份登记表**（`state\schedules\`），不是另一套。
  `list` 看下次与上次、`pause`/`resume` 停排、`remove` 删、`run` 后台补跑一次。校验全在 `src\skill\schedule.mjs`
  （同名、太短、节奏写坏、例程路径不在都当场拒），模型只填结构化参数、不拼命令行；新建默认
  `approvePolicy=deny`（无人值守不保存不提交）。**提示词口径**：add 之前先把「什么时候 + 干什么」复述给用户、
  等点头再建；被定时拍叫起来的那一轮只许 `list`（`SEEACT_SCHEDULED` 置位时建/停/删一律拒，防止任务自己繁殖）。
- **`file` 只在自带 agent 这一层（0.50.0）**：写 xlsx / csv / md 走 `src\core\files.mjs`（默认落「文档\见行导出」、
  同名不覆盖、写完读回自证）；**0.61.0 起多了 edit（改一处）/ glob（按通配符找）/ grep（搜内容）**。
  插件与 MCP 的工具面**没加**（仍是 see/act/browser 三个），避免客户机多背一份常驻定义。
- **`shell` / `run_python` / `web_fetch` 是独立版的（0.61.0）**：以前独立版只会「看和点」，
  「客户端在不在 / 装没装 Python / 把这份数据算一算」这类活做不了，只能去点界面。
  现在 `shell` 跑一条 PowerShell（`src\core\shell.mjs`，pwsh 优先，退出码/超时/截断都进回执）、
  `run_python` 跑一段 Python（`src\core\run-python.mjs`，`python` 或 `py -3`，UTF-8 环境已设）、
  `web_fetch` 抓网页正文（`src\core\web-fetch.mjs`，只取文字，二进制/空页会指路 browser）。
  安全靠两道：`--approvals on`（或 `config set --approvals on`）时这三个动作先问人，回执是
  `NEEDS_APPROVAL · 审批层拦下了…（屏幕一点没动）`；提示词口径写明「危险动作先问人、不许为重置杀进程、
  业务单据用户明确要求才保存/提交/审核（他要就做，没要求不主动动数据）」。**工具层不做命令黑名单** —— 黑名单挡不住也只会误拦，和 DSH 同一取舍。
- 三层回执与人话：`→ 1/24 see {"action":"ocr"}` / `← ✓ …` / `← ✗ …`，模型看的是回执文本（不是对象），
  失败回执里带原生 detail 前 160 字 —— 所以「点错了」它下一步会换方式，不会原地重试。


## 8. 凭据：`secret`（0.29.0）

```bat
SeeAct.exe secret set erp.password              :: 交互输入两遍（不回显）
SeeAct.exe secret set erp.password --value ***  :: 脚本里用（会进命令历史，慎用）
echo *** | SeeAct.exe secret set erp.password --stdin
SeeAct.exe secret list                          :: 只有名字 + 来源，没有值
SeeAct.exe secret rm erp.password
```

- 库在 `<状态目录>\secrets.json`，值 AES-256-GCM 加密、密钥由 **DPAPI（当前 Windows 用户）** 包住；换机器/换用户解不开就
  报 `SECRET_UNREADABLE`，**不会退回明文**。`SEEACT_SECRETS_FILE` 可改路径（台架用临时目录）。
- 环境变量 `SEEACT_SECRET_<名字大写、点换下划线>` 优先于库，适合计划任务 / 服务（别把密码写进 .bat）。
- agent 侧只写名字：`act({action:"type", name:"密码", secret:"erp.password"})`；回执只有「已输入 N 个字符」。
- 密码框 / 验证码框会被后端拦成 `HANDOVER_REQUIRED`：`run --ask` 在终端里停下等人（回车继续 / `n` 放弃）。见 §7 的
  `--ask` 与 `docs\CONTRACT.md` §5.43。

## 9. 技能草稿与回放：`skill draft` / `routine run`（0.29.0；0.32.0 加 browser 通道）

```bat
SeeAct.exe skill draft --from 20261114-101530-a1b2 --name erp-login --title "登录金蝶"
SeeAct.exe skill draft --from .\sessions\x.jsonl --out D:\skills\erp-login
SeeAct.exe skill draft --from .\sessions\x.jsonl --channel browser --name web-login  :: 抄网页动作（DOM）
SeeAct.exe routine run D:\skills\erp-login\routine.json --dry-run   :: 只校验 + 打印，不动桌面
SeeAct.exe routine run D:\skills\erp-login\routine.json             :: 真回放
SeeAct.exe routine run routine.json --json                          :: 给程序读
```

- **两条通道**（0.32.0）：默认 `act`（桌面：UIA 名字 / OCR）；`--channel browser` 抄网页动作（`channel:"browser"`，
  DOM 定位：`selector` / 可见 `text` / `wait` 条件），两种口径不混用，`SKILL.md` 顶部写明通道。
- 草稿只抄会话里**成功**的 `act`（browser 通道就只抄成功的 `browser`）：丢 `id`/坐标/`tabId`，
  密码只留名字、网页密码框连 `value` 一起删并标 `manual`；识别到密码框/验证码的步骤标 `manual`。
  产物 `routine.json`（`version:1`：preconditions / steps / postconditions）+ `SKILL.md`
  （带 `name`/`description`、可被独立版技能扫描器发现的技能草稿；回放仍以 `routine.json` 为准）。
- 回放先校验（version/name/action 一处不对就拒跑并一次列全）→ 前置（窗口标题包含 / 文件存在；不满足**一步不动**）→
  逐步执行；桌面按名字找不到时**降级 OCR 一次**（网页不降级：选择器找不到就是找不到）；`manual` 步骤停下等人；任何失败即停并报第几步。
- 与 GUI 授权同级：`routine run` 会真的动鼠标键盘，所以也要过授权门（试用到期 exit 4）；`--dry-run` 不碰桌面。
- 台架：`node tools\test-routine.mjs`（49 条，含 browser 通道 19 条）/ `--desktop`（53 条：记事本回放 3 次、中间挪窗）。

## 10. 定时任务：`schedule`（0.30.0 起；0.31.0 加续跑 / 自停 / 通知；0.68.0 加自由任务；0.70.0 加管理页；0.71.0 聊天里一句话就能建；0.72.0 管理页从设置搬到侧栏；0.73.0 管理页改成状态页签 + 检索 + 左右两栏）

```bat
SeeAct.exe schedule add D:\skills\erp-login\routine.json --daily 08:30 --idle 5 --name erp-login
SeeAct.exe schedule add routine.json --every 2h --idle 10          :: 每 2 小时；人离开 ≥10 分钟才跑
SeeAct.exe schedule add routine.json --daily 02:00 --notify cmd --notify-cmd "powershell -File D:\notify.ps1"
                                                                  :: 失败时跑自己的告警脚本（告警文件路径在最后）
SeeAct.exe schedule add --task "检查今天的未审单据，列出单号" --daily 09:30
                                                                  :: 自由任务：不用先录例程，到点让 agent 自己跑一遍
SeeAct.exe schedule add routine.json --daily 02:00 --catchup       :: 错过的那拍在下次开机/登录时补跑一次（默认不补）
SeeAct.exe schedule add --task "把昨天导出的对账单核对一遍，差异写成 md" --every 6h --approve-policy deny
                                                                  :: 无人值守时不保存/不提交（默认 deny；也会停在 needs-human）
SeeAct.exe schedule list                                          :: 看有哪些、计划任务还在不在、暂停/续跑点
SeeAct.exe schedule status --limit 10                             :: 最近几拍 + 每条任务当前进度
SeeAct.exe schedule run erp-login                                 :: 立刻按任务那条命令跑一次（不查空闲）
SeeAct.exe schedule pause erp-login                               :: 暂停（计划任务留着，每拍跳过）
SeeAct.exe schedule resume erp-login                              :: 恢复（清暂停与失败计数，从断点续跑）
SeeAct.exe schedule rm erp-login                                  :: 删计划任务 + 登记 + 进度文件
```

- 底层是 **Windows 计划任务**（任务名 `SeeAct-routine-<名>`，当前用户 + 交互式登录才跑）：`schtasks /Create /XML`，
  XML 直写（UTF-16 LE + BOM），不拼 `/TR` 的引号。装成服务 / SYSTEM 任务不在范围内。
- **两种活，怎么选**（0.68.0）：**例程**（`schedule add <routine.json>`，按录好的步骤回放、带断点续跑）
  或 **自由任务**（`schedule add --task "一句话的任务"`，到点起 `run "<任务>"` 让 agent 自己判断）。二选一，
  不能同时给，也不给 `--set`（自由任务没有例程参数）。命令行这一侧不用挑模式：**给路径 = 例程，给 `--task` = 自由任务**
  （界面上是「新建一条」里那两个单选，同一个意思，见本页 §10 末「界面上也能管」）。系统**不替你判断**：它只做校验（两种都给、
  一种都不给都拒），选哪种由下命令的人定。两条路都行：人自己在终端敲；或者在见行会话里说「每天早上 9:30
  检查未审单据」，让 agent 用 `shell` 替你敲（`--approvals on` 时它会先问你，回执里能看见它选了哪种）。
  判据：
  - 走**例程**：步骤固定、每次一样；要断点续跑（跑到第 3 步断了，下一拍从第 3 步接）；要每一步都能被人核对
    （步骤来自录屏教学 / 场景里的 `routine.json`，或 `skill draft` 从会话抄下来的）。
  - 走**自由任务**：活要现场判断（该查哪张单、差异在哪、报告怎么写）、步骤不固定，或者还不值得先录一遍。
    代价是每拍从头判断、**没有续跑点**，也更容易被界面变化带偏。
  - 拿不准：先用 `--task` 跑几拍看它做对没有（`schedule run <名>` 手动补跑），稳定了再把那一遍
    录成例程（`skill draft --from <会话>`）换过去 —— 例程每次走同一步，最可预测。
  - 一眼分辨：`schedule list` 里显示「任务：…」的是自由任务、显示 `routine.json` 路径的是例程；
    `schedule status` 里「下一拍从第 N 步续跑」只会出现在例程上。
- **自由任务的写操作**：计划任务里没有终端，`run` 一律按 `--approve-policy`（缺省 `deny`）处置，
  遇到保存/提交/删除/付款这类动作**不执行、记 `needs-human`（exit 5）**并计一次失败；要自动提交就显式
  `--approve-policy allow:submit`（建任务时定死，随元数据保存）。密码框/验证码需要人接手时同样停下记 `needs-human`，
  **不会挂着等人**。语法/路径这类要先看任务写得对不对：建完 `schedule run <名>` 手动跑一次。
- **空闲门槛**（默认 0 = 不检查；填 N 分钟就要求人离开 ≥N 分钟才跑）：`GetLastInputInfo` 量键鼠空闲，人还在用就**跳过这一拍**（exit 3，不碰桌面）；
  量不到也按不跑处理。这是「别抢屏」的硬闸，不是建议。
- **每一拍都留痕**：`<状态目录>\schedules\runs.jsonl`（定时与手动 `--run-log` 共用）。字段：
  `at / schedule / kind / task 或 routine / ok / phase / step / exitCode / idleMs / ms / text`。
  `kind` 是 `routine` / `agent`（老元数据没有这个字段，按 `routine` 算）。
  `phase` 取值：`done`（全过）· `idle`（跳过，人在用）· `paused`（跳过，已暂停，exit 6）·
  `preconditions`（前置不满足，一步没动）· `step`（第几步失败）· `needs-human`（停下等人）·
  `stopped`（被喊停：Esc / Ctrl+C / 宿主收轮，**不算这一拍没跑成**、不动失败计数）· `validate` / `license` / `config`（没开跑）。
- **不等人**：例程里标了 `manual` 的步骤（密码框 / 验证码 / 该人点的终点）在定时里停下、记 `needs-human`，
  下一拍重来。0.31.0 起这类失败会计入连续失败，并**外发通知**（见下）。
- **断点续跑**（0.31.0，只对例程）：进度存 `<状态目录>\schedules\state\<名>.json`。失败停在第几步，下一拍就从那一步接着做
  （前面几步不重复点）；成功后进度清空，下一拍仍从头跑一遍完整的活。例程文件改过（内容指纹变了）就从第 1 步重跑
  并在日志里说明；`--fresh` 强制定从头。跳过这一拍不算失败、不动进度。**自由任务没有续跑点** ——
  它的「进度」只有成功/失败计数，每一拍重新判断。
- **连续失败自动暂停**（0.31.0）：失败 / `needs-human` / 前置不满足都计一次，连续 `--max-failures`（默认 3）次到顶
  就自动暂停 —— 计划任务留着，但之后每拍直接跳过（exit 6、`phase:paused`），不再每拍撞一次坏例程/坏任务。
  自由任务同样计（成功一次清零）；跳过这一拍（人在用 / 已暂停）不算失败。
  `schedule resume <名>` 清暂停 + 计数、从断点续跑；`schedule pause <名>` 手动停。
- **失败通知**（0.31.0）：只对登记过的定时任务、只对没跑成的拍。`--notify toast`（默认，Windows 通知）/
  `cmd`（跑 `--notify-cmd` 的命令，告警文件路径追加在最后）/ `off`。同一任务最短间隔 `--notify-gap` 分钟（默认 30），
  但升级成「已暂停」那次一定发；每次该发的另落 `<状态目录>\schedules\alerts.jsonl`。通知发不出去不影响回放结论，
  回执里写明原因。
- **回放也过审批闸**：开着审批（`config set --approvals on`）时，例程里「保存 / 提交 / 删除 / 付款 / 退出」这类步骤直接停下记 `needs-human`，一次都不出手；定时任务里没人点头就不做。
- 边界：不给别人的计划任务改名/删除；`--force` 才覆盖同名登记；`rm` 时任务已经不在也算成功。
- **界面上也能管**（0.70.0 起有页面；0.72.0 从设置页搬到侧栏；0.73.0 照 DSH 改成页签 + 检索 + 左右两栏）：见行客户端侧栏
  「最上面那一条「定时任务」（时钟图标 + 两个字）」，跟 CLI 读写**同一份**登记表（`<状态目录>\schedules\`：
  `*.json` + `runs.jsonl` + `state\<名>.json`），所以命令行建的在这里看得见，这里暂停的 `schedule status` 也认：
  - 四个状态页签 **已开启 / 已暂停 / 已结束 / 全部**（各带计数，互斥：已结束 > 已暂停 > 已开启，加起来等于全部；
    **默认落在「已开启」**），右边一个检索框认名字 / 任务原文 / 例程路径 / 节奏 / 类型。
  - 左边一行一条：类型（自由任务 / 例程）、名字、状态（还没跑过 / 上次成了 / 上次没成 / 上次跳过 / 已暂停 / 正在跑 /
    已结束）、一句话、`节奏 · 下次时间`。**行上不挂按钮**。没选中时右边抽屉收起、列表铺满；点一条才摊开。
  - 「已结束」= 登记还在、系统里那条计划任务已经查不到了（`taskExists=false`）：它不会再被叫醒，
    点右边「删除」清掉登记，或「保存修改」重新登记一次。
  - 右边抽屉：任务内容、什么时候跑（节奏 / 几点 / 空闲门槛 / 连败上限 —— 真参数）、没跑成（通知方式；
    自由任务还有写操作口径）、执行位置（只读「本机桌面 · 每次新起一轮」）、最近 6 次运行
    （时间 · 成了/跳过/没成 · phase · 第几步 · 一句话原因）。头上有 **暂停 / 启动**（只改「跑不跑」，计划任务留着）
    与 **立刻跑**（异步起进程、不挡界面，已经有一次在跑就回 409 说清 pid）。
  - **改一半能反悔**：动一下页脚 `放弃` / `保存修改` 才放开；放弃回原值不落盘，保存只发改得动的项
    （`POST /api/schedule/update`：节奏 / 空闲 / 连败 / 通知 / 通知命令 / 审批口径）。切页签、搜别的都不丢右栏。
  - **删除**（页脚）：删计划任务 + 登记 + 进度；点一次变「确定删」，4 秒内再点才真删。
  - 新建走同一个抽屉（`＋ 新建`）：自由任务填一句话 / 例程填 `routine.json` 路径，节奏选「每天 HH:mm」或「每隔 N 分钟」。
  - **改参数不能「换活」**：换类型（例程↔自由任务）或换任务原文会被拒并提示「删了重建」—— 两者共用一套运行状态，
    原地改会让「从第几步续跑」「连败计数」对不上。改节奏/门槛不动已有进度与失败计数。
  - 「立刻跑」走的是同一条 `schedule run <名>`，只是由服务端 `spawn` 拉起；界面不等它跑完，结果进历史。
- **聊天里一句话就能建**（0.71.0）：`run "每天早上 9:30 把未审单据列出来"` —— 模型先复述「什么时候 + 干什么」，
  用户点头后调 `schedule` 工具建（与 CLI `schedule add --task` / 侧栏「定时任务」页**同一份**登记表），回执给名字、下次时间、去哪管。
  没给节奏它会问一句（每天几点 / 每隔多久），同名不覆盖（换名或先删）；新建默认 `approvePolicy=deny`；
  被定时拍叫起来的那一轮只许 `list`，建 / 停 / 删一律拒（`SEEACT_SCHEDULED` 置位，防任务自己繁殖）。
  换「活」仍然只能删了重建（工具层没有 update）。
- 台架：`node tools\test-schedule-tool.mjs`（**49 条**：工具面与提示词口径、12 条参数闸、真登记（每天 / 每隔）、
  list、暂停/恢复/在跑 409/删除、审批层要点头、定时拍里只许看）。
  `node tools\test-schedule.mjs`（**123 条**；含状态机 12 / 续跑 3 / 通知 12 / 真任务端到端 18 / 自由任务 28：
  真注册两条探针任务再删掉（自由任务复用同一个任务名，不在这台机器上多造新名）、连续两次失败真的自动暂停再 `resume`、
  无人值守不代按保存；自由任务那组钉住 `run "<任务>"` 的引号口径、XML 描述、几条拒建、`--approve-policy` 随行、
  人在用时 exit 3 / 已暂停 exit 6、手动 `schedule run` 走同一条命令）。
  `node tools\test-schedule-ui.mjs`（**59 条**：`nextRunAt` 每天/每隔、`updateSchedule` 四条拒改、7 个
  `/api/schedule*` 路由（含在跑时 409、缺 name 400）、页面标记（D 段 0.73.0 第三次重写、0.74.2 换成四页签 + 抽屉开合、
  0.75.0 补入口位置与弱化样式：侧栏最上面一条 `#schedBtn`、无边框 / fs-2 / muted / 悬停 `--line-soft`、
  检索、抽屉看/建两态、`data-f` 七件、dirty 决定按钮可用、八颗动作、
  设置里那个 tab 已撤、旧的行内表单一个新 id 都不许留）；用临时状态目录 + 固定探针名，收尾自删）。
  真页面另有无头 Edge 探针：0.72.0 搬家 26 条（`00、DSH助手\temp\verify-072\`：入口位置与尺寸、独立页、三关闭法、设置 5 tab 且搜不到、两条深链）；
  **0.73.0 照 DSH 重做 31 条**（`00、DSH助手\temp\verify-073\`：真注册两条（一条暂停）+ 一条孤儿元数据，收尾自删；
  量了面板 1000×780、左 340 / 右 640+ 自滚、页签计数 3/1/1/1、三档筛选与三种检索、默认选第一条、点行换抽屉、
  没改动两颗按住 / 动了放开 / 放弃回原值、保存后服务端真落盘、新建抽屉聚焦与建成选中、抽屉里暂停、Enter 选行、Esc 关页、0 JS 错）。
