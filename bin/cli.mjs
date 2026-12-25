#!/usr/bin/env node
/**
 * cli.mjs —— AI见行的**独立执行端**（0.19.0）：只装 Node 的机器上直接跑 see / act / browser，不用 DSH。
 *
 *   node bin\cli.mjs see shot --json
 *   node bin\cli.mjs act click --ocr 确定
 *   node bin\cli.mjs act find --edit --with-value
 *
 * 契约见 `docs\独立执行端-CLI.md`（冻结版在 temp 里，正式版随 0.19.0 进 docs）。
 * 三条硬约束（别破坏）：
 *   ① 只 import `src\core\**`、`src\mcp\servers|host`（0.23.0 的 ERP 接入）+ Node 内建 —— 不碰 `src\index.js`、
 *      `src\config.js`、`@deepseek-ai/*`、`cordis`；
 *   ② 工具参数从 kebab-case 转回 core 的 camelCase，**不认识的一律当字符串**（宁可让 core 报错，也别猜类型）；
 *   ③ 图片落盘到临时目录（`--out` 可改），stdout 只给人看的文本 / 一份 JSON，不打印 base64。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHost } from '../src/core/host.mjs';
import { createState, getEngine, releaseAll } from '../src/core/exec.mjs';
import { defaultSettings } from '../src/core/settings.mjs';
import { runSee } from '../src/core/run-see.mjs';
import { runAct } from '../src/core/run-act.mjs';
import { runBrowser } from '../src/core/run-browser.mjs';
import { installRoot } from '../src/core/paths.mjs';
import { dropUiLock, dropUiLockIfPid, readLiveUiLock, writeUiLock } from '../src/core/ui-lock.mjs';
import {
  acknowledgeRestart,
  cleanupRestartFiles,
  createElevationRestart,
  isPidAlive,
  probeSelfPrivilege,
  sanitizeSessionId,
} from '../src/core/elevation-restart.mjs';
import * as scheduleModule from '../src/skill/schedule.mjs';
import { describeScreenNeed, judgeScreenNeed } from '../src/core/screen-need.mjs';
import { readDesktopLocked } from '../src/core/desktop-lock.mjs';
import { licenseBanner, licenseStatus, machineId, requireLicense, saveLicenseCode, touchTrial, TRIAL_DAYS } from '../src/license/license.mjs';
import { ffmpegInstallHint, runDoctor } from '../src/doctor.mjs';
import { buildSupportBundle, fmtSpan } from '../src/support.mjs';

const ROOT = installRoot();
/**
 * 版本号：源码运行读 package.json；打成 SEA 单文件后没有 package.json，用构建时注入的
 * `__SEEACT_VERSION__`（`tools\build-sealed.mjs` 的 --define）。
 */
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return typeof __SEEACT_VERSION__ === 'string' ? __SEEACT_VERSION__ : '0.0.0';
  }
})();

/** 不碰授权、不碰 GUI 的子命令：机器码 / 注册 / 状态。 */
const LICENSE_COMMANDS = new Set(['machine-id', 'license', 'register', 'trial']);

/** 体检（0.20.2）：不碰授权 —— 试用到期了也要能跑，这是客户自救的第一步。 */
const DOCTOR_COMMAND = 'doctor';

/** 诊断包（0.82.2）：也不碰授权 —— 客户报障时可能正好是到期/锁屏/装坏了。 */
const SUPPORT_COMMAND = 'support';

/** 选路探测（1.1.49）：新程序先探一次「MSAA / UIA / OCR 哪档能用」，只读，同 doctor 不查授权。 */
const PROBE_COMMAND = 'probe';

const TOOLS = ['see', 'act', 'browser'];

/** JSON 形式的参数（对象/数组）：值先按 JSON 解，解不动就当字符串（和 DSH 里传参同一个形状）。 */
const JSON_FIELDS = new Set(['until', 'within', 'from', 'to', 'expect', 'region', 'regions', 'steps', 'matches', 'params']);

/** 数字参数：只有这些名字才把「看起来像数字」的值转成 number，别的（如 --ocr 1234、--text 007）保持字符串。 */
const NUMBER_FIELDS = new Set([
  'x', 'y', 'toX', 'toY', 'dx', 'dy', 'deltaX', 'deltaY', 'clickCount', 'ocrNth', 'nth', 'steps', 'row',
  'timeoutMs', 'verifyMs', 'verifyTimeoutMs', 'waitWindowMs', 'pointCheckMs', 'pollMs', 'intervalMs',
  'maxLines', 'maxWidth', 'pid', 'quietMs', 'fps', 'deltaY', 'deltaX', 'limit', 'minChars', 'idle',
  'maxFailures', 'notifyGap', 'hwnd', 'threshold', 'maxMatches', 'times',
  // 2026-12-07 新增：盯屏多帧抽取数、浏览器页面上下文预算（DSH 侧同名参数已在 definitions.mjs 里）。
  'maxSheets', 'budget',
]);

const USAGE = `AI见行 CLI ${VERSION} —— 独立执行端（只装 Node 的机器也能跑 see / act / browser）

用法：
  node bin\\cli.mjs <see|act|browser> <动作> [参数...] [--json] [--out <目录>]

全局参数：
  --json                打印一份 JSON：{"ok":<bool>,"text":"…","images":[{"path":"…"}],"meta":{…}}
  --out <目录>          图片落盘目录（默认 <临时目录>\\seeact-cli-<pid>）
  --setting key=value   覆盖一项设置，可重复（如 --setting ffmpegPath=D:\\tools\\ffmpeg.exe）
  --version / --help    版本 / 这段帮助

授权（离线，不碰 GUI）：
  machine-id            打印本机机器码（发给提供方换注册码）
  register <注册码>      写入 SA1-… 注册码（先验签名、机器码、到期日，验不过不覆盖）
  license               看授权状态（试用剩余天数 / 已到期 / 已注册）；加 --json 给程序读
  trial                 开始 30 天试用（安装向导点「先试用」时用它；到期后回退出码 4）
  没注册时从首次运行起给 30 天全功能试用；到期或试用记录被改 ⇒ see/act/browser 一律拒绝启动（退出码 4）。

体检（不碰授权，试用到期也能跑）：
  doctor                一键体检：授权 / ffmpeg（缺了给装法）/ 桌面 UIA 与缩放 / 锁屏 / MCP 单实例锁
                        加 --json 给程序读；--probe-timeout <毫秒> 改探针耐心（默认 12000）
  support               出「诊断包」（0.82.2）：把**出事那段时间**的工具日志（经验回流 / 会话 / trace）+
                        体检 + 引擎锁 + 环境（站点可达性 / IIS 请求队列 / 进程崩溃 / 编译目录，1.1.18）
                        打成一个 zip，默认最近 30 分钟、落「文档\\见行诊断」。
                        客户报障时先跑这条，把生成的 zip 发过来；不含 key / 注册码。
                        --since 11:18（或 2026-11-19 10:30）/ --last 2h 换时间窗；--no-sessions 不带会话正文；
                        --out <目录> 换落点；加 --json 给程序读
  vision-check          「我这个端点/模型到底看不看得见图」：造一张左蓝右红的小图真发一次，
                        答对才算能看（0.58.0；会花一次请求的钱）。加 --json 给程序读
  probe                 新程序先探一次选路（1.1.49）：对一扇窗口依次量 MSAA / UIA / OCR，出「属于哪一档」+ 下一步命令
                        --title <标题一部分> | --pid <进程号> | --hwnd <句柄>（给一个即可）
                        --skip-ocr 跳过认字那一档（快 0.3 s）；--out <文件.json> 存一份给台账；加 --json 给程序读
                        只读：不激活、不点、不打字。换客户现场/新程序第一个跑的就是它（驾驶手册 §2b）

界面（0.22.0 起：双击 exe / 不带参数就进这里；0.24.0 起是**窗口**，不借浏览器）：
  ui                    打开 AI见行自己的图形界面 —— 配模型接口、在聊天里派活、看它一步步动电脑
                        --port <端口> 换端口（默认 17890，占用则自动换）；关掉窗口就退出
                        --browser 用默认浏览器打开（壳子渲染出问题时的退路）；--no-open 不自动打开
  say "话"               往**已经开着的**窗口里补一句（0.93.0）：走界面自己那条 POST /api/chat，
                        不碰键盘鼠标 —— 壳子是 WebView2，外部模拟输入进不去它的输入框
                        --session <id> 指定会话；--new 先开一条；--url <带 ?t= 的地址> 不读锁直连
                        --steps <n> 这一次的任务最多做几个动作（不传 = 用设置里的「单次任务最大步数」）
                        --quiet 只打答复；--json 末行给 {ok,sessionId,steps,toolCalls}

独立 agent（不依赖任何 AI 客户端：配好 API，程序自己看屏幕、点、打字、跑命令）：
  config                看当前配置（apiKey 打码，并显示配置文件在哪）
  config set --api-key sk-xxx [--base-url https://api.deepseek.com] [--model deepseek-chat] [--steps 40] [--approvals on]
  config path           只打印配置文件路径
  run "任务"             直接干活。例：run "打开记事本，输入 hello，告诉我窗口标题"
  run --file task.txt   任务很长就写文件里
  run ... --steps 40    改最大步数（默认 200）；--json 输出结果 JSON
  run ... --ask         写操作（保存/提交/改 ERP 数据）先在这个终端问你 y/N（0.24.0 问人链路）；
                        碰到密码框 / 验证码时停在这里等你接手，弄好回车即继续（0.29.0）
  run ... --approve-policy deny|allow|allow:submit,file-write
                        没有人在键盘前（stdin 不是终端：计划任务、管道、子进程）时，写操作怎么处置（0.62.1）：
                        deny（默认）=一律拒绝；allow=一律放行；allow:<kind,…>=只放行这几类
                        （payment / delete / security / submit / exit / shell / process / file-write / erp-write）。
                        以前这种情况是「审批层不装」= 静默全放行，这条开关就是修它。
  run ... --idle 5 --run-log <jsonl> --schedule <名>
                        定时那一拍用的记账口（0.68.0）：人还在用机器就跳过（exit 3）、结果写运行记录、
                        连续失败自停、失败按 --notify 通知。一般由「schedule add --task」自动带上，不用手敲。
  run ... --teach       分步教学（0.40.0，内部仍叫教学模式）：一步一停等你回话、你纠正它当场改；走完这遍
                        用「ui → 存成技能」存成场景（下次说触发词直接照做），或「skill draft」存成用户技能（/名字 点名）
  工具面（0.61.0 起七个，0.63.0 起九个）：see / act / browser / file /
                        shell（跑一条 PowerShell：查进程、看环境、跑脚本）/
                        run_python（跑 Python 代码）/ web_fetch（抓网页正文，不用开浏览器）/
                        web_search（联网查）/ skill（按名取场景正文）
  --approvals on        shell / run_python / 改文件前先问人（在界面里弹确认卡；默认关）
  配置存 <安装目录>\\data\\agent.json（源码运行是 %LOCALAPPDATA%\\SeeAct）；
  环境变量 SEEACT_API_KEY / SEEACT_BASE_URL / SEEACT_MODEL 优先于文件。
  看图的模型能直接看 see shot 的截图；要逐字文字用 see ocr。

凭据（0.29.0：密码不进模型 —— 模型只说名字，值由本机给）：
  secret set erp.password          存一份凭据（回车后输入值，终端**不回显**；DPAPI 加密）
        [--value <值>] [--stdin] [--from-env SEEACT_K3_PWD] [--label 说明]
  secret list                      看有哪些名字（值永远不打印）
  secret rm erp.password           删一份
  → 模型侧用法：act({action:"type", id:"e12", secret:"erp.password"})，回执只报「已输入 N 个字符」；
    计划任务/服务场景可改用环境变量 SEEACT_SECRET_ERP_PASSWORD（优先于库里的值）。
  → 密码框 / 验证码框不让模型代打：命中就停下来交给人（界面弹「需要你接手」卡，CLI 等你回车）。

技能 / 例程（0.29.0 · E：教一次 → 存成技能草稿 → 可回放）：
  scenes list [--json]            看场景生命周期：草稿 / 正式 / 归档（2026-11-26）
  scenes promote <名>             **直接指定沉淀**（草稿立刻收成正式，不用等 5 天）
  scenes archive <名> / restore <名>   手动归档 / 从归档拉回
  scenes sweep [--json]           立刻清一轮（草稿超 5 天没用删掉、正式超 1 年没用归档）
  skill draft --from <会话 id | .jsonl 路径> [--name erp-login] [--title 说明] [--out 目录] [--channel act|browser]
                         把一次跑通的会话抄成 routine.json + SKILL.md（默认落 <状态目录>\\skills\\<name>）
                         SKILL.md 带 name/description，可被技能扫描器发现（/名字 点名）
                         只抄跑通的 act 步骤；坐标不抄、密码不抄（识别出密码框/验证码的步骤标「要人做」）
  routine params <routine.json> [--json]
                         只读地把这份例程的参数表吐出来（名字/默认值/必填/说明）—— 给「运行前表单」用
  routine run <routine.json> [--dry-run] [--json] [--no-ocr-fallback]
                         回放：前置条件不满足就一步不动；某步按名字找不着再降级 OCR 试一次；
                         任何一步失败就停在现场（不继续点后面）；遇到标了「要人做」的步骤停下等你
  routine run ... --set 账套=K3 --set 日期=2026-11  给参数传值（可重复）；也可 --params '{"账套":"K3"}'
                         缺必填就在终端里逐项问（--no-prompt 关掉；--json / 管道时不问，直接回缺失清单）
  routine run ... --dry-run        只走校验 + 前置检查 + 打印每步要做什么（参数已替换），不动桌面
  routine run ... --idle 5         人离开这台机器 ≥5 分钟才跑（默认不查空闲）；还在用就跳过（exit 3），不抢屏
  routine run ... --schedule <名>  记到这条定时任务名下（自动断点续跑：从上次断的步骤接着做）
  routine run ... --fresh          清掉进度，从头跑一遍
  routine run ... --max-failures 3 连续几次没跑成就自动暂停（默认 3）
  routine run ... --notify toast   失败时弹 Windows 通知（cmd = 跑 --notify-cmd 的命令；off = 只记账）
        [--notify-cmd "powershell -File C:\notify.ps1"] [--notify-gap 30]   最短间隔（分钟），防刷屏

 演示录制（0.41.0 · A：你在里面自己操作一遍，它在旁边只看不点）：
  teach                 录屏教学（默认按设置里的「录屏教学时长」，出厂 300 秒 = 5 分钟）：你照平常那样点、打字，
                        它每 350 ms 记一拍焦点控件+鼠标+前台窗口，结束时推成一份步骤草稿（可删、可核对，**不自动存**）
  teach --seconds 120   这次只录 120 秒（临时覆盖设置，不设上限）
  teach --save 录单 --triggers 录单,新增  看完了顺手存成场景技能（同目录写 scene.md + routine.json）
  teach --samples 拍.json   不录制，直接拿一份采样文件重新推一遍步骤（调规则 / 复盘用）
  teach --write-samples 拍.json  这一遍的原始采样落盘（之后再推、再核对都用它）
  teach --json          打印结构化结果（步骤 / 备注 / 窗口 / 存到哪）
  只认得出：点一下 / 双击 / 输入框里打一段字 / 换窗口。悬停、快捷键、拖动、自绘控件里没有名字的
  点击都会进「没抄到」清单 —— 那是草稿的口径，存之前自己补，别让它猜。

 知识包（0.43.0：装 / 更新。0.48.0 起「做包」搬到 10、知识工坊，这里只剩装与删）：
  kb list                       看已经装了什么（场景 · 来自哪个包 · 哪一版 · 出处），--json 给程序看
  kb import <zip | 目录>         装一个知识包：先全量校验（清单/场景/例程），一条不合就整包不收；
                                同名场景先备份到 scenes\.backup\，再覆盖；--dry-run 只看不装，--force 放行版本差，
                                --require-signed 只收签名包（签名包一律验签，签不过整包拒，--force 也放不过）
  kb rm <场景目录名>             删除一个场景（知识包装的会先备份；人自己存的直接删）
  kb inbox                      看收件箱 <状态目录>\\知识包\\ 里有哪些 zip、能不能装（界面「导入知识包」同一份实现）
  kb pack <目录 | zip>           重打一份包（0.79.0）：--encrypt 正文加密、--sign 用知识包私钥签名、
                                --out <zip> 指定产物、--min-seeact 0.79.0 卡旧版客户端；不加参数 = 原样重打
                                （源本来是加密包，产物一定还是加密的 —— 不做静默解密）

 定时任务（0.30.0 · G：Windows 计划任务，人不在也跑；0.31.0 起断点续跑 + 失败通知；0.68.0 起可排自由任务）：
  schedule add <routine.json> --every 30m     每 30 分钟（也可 2h / 90）
  schedule add <routine.json> --daily 09:30   每天一次
  schedule add <routine.json> --at 08:00,12:00,18:00
                                              一天多次（0.100.0）：--at 后面逗号分隔；
                                              [--weekdays mon,wed,fri] 只在每周这几天跑
                                              [--days 1,15]            只在每月这几号跑
      [--idle 5] [--catchup] [--name erp-对账] [--force]  空闲门槛（默认 0 = 不检查；填 5 = 人离开 ≥5 分钟才跑）、开机后补一次（默认不补）、任务名、同名覆盖
      [--set 账套=K3 --set 日期=2026-11]      例程参数：定时里没人填表，缺必填直接拒建
      [--max-failures 3] [--notify toast|cmd|off] [--notify-cmd 命令] [--notify-gap 30]
  schedule add --task "检查今天的未审单据，列出单号" --daily 09:30
                                              自由任务（0.68.0）：不用先录例程，到点让 agent 自己跑一遍；
                                              --idle / --name / --max-failures / --notify 同上；
                                              [--approve-policy deny|allow|allow:submit] 无人值守时写操作怎么处置
                                              （默认 deny：没人点头就不保存 / 不提交；每拍没有断点，从头判断）
  schedule list [--json]                      看有哪些定时任务、计划任务还在不在、有没有暂停/续跑点
  schedule status [--json] [--limit 10]       最近几拍：成功 / 跳过（人在用）/ 停下等人 / 失败 / 已暂停
  schedule run <名字>                         立刻按任务那条命令跑一次（不查空闲；自由任务也先手跑一次看对没）
  pause <名字> / resume <名字>                手动暂停 / 恢复（恢复后从断点续跑）
  schedule rm <名字>                          删掉计划任务 + 登记
  怎么选：步骤固定、要留续跑点、能让人核对 → 例程（<routine.json>，录屏教学/场景或 skill draft 存下来的）；
          活要现场判断（哪张单、差异在哪、写什么）、步骤不固定、还不值得录 → 自由任务（--task …）。
          拿不准就先用 --task 跑几拍，稳定了把那一遍录成例程再换（例程每次走同一步，最好预测）。
  每一拍的记录都写 <状态目录>\schedules\runs.jsonl，该通知的失败另落 alerts.jsonl（定时与手动共用）。

系统集成（0.23.0 起是「连 ERP / 外部 MCP」；默认只读）：
  mcp list [--json]     看已接入哪些系统（凭据打码）
  mcp add --preset kingdee
                        一步接金蝶云星空：uvx kingdee-k3cloud-mcp + 本机 KD_* 环境变量，mode=read
  mcp add --name erp2 --command uvx --arg some-mcp --env K=V --arg … --mode read
  mcp add --name remote --url https://erp.example.com/mcp --header "Authorization: Bearer xxx"
  mcp remove --name kingdee
  mcp lazy --name erp2 --on|--off  按需加载：只给模型 list_tools / call_tool 两颗门（工具多时省上下文）
  mcp import <配置文件> [--yes]     从 Claude Code / Cursor 的 mcpServers、Codex 的 [mcp_servers.x] 搬过来（先 dry-run）
  mcp test [--name kingdee]      握手 + tools/list（连不上会贴 server 的 stderr 尾巴）
  mcp tools --name kingdee       同上，并把工具名（mcp__kingdee__query_bill 这种）列出来
  mcp call --name kingdee --tool query_bill --args '{"form_id":"BD_MATERIAL","limit":3}'
  mcp call … --allow-write       写类工具必须显式加这个（不会默认放行）
  配置存 <状态目录>\\mcp\\servers.json；连上以后 run / ui 里的模型就能直接调 ERP 工具。

连接（0.25.0 起是「ERP 环境」，0.76.0 起同一份配置也能接 HTTP 接口；界面「系统集成」用的是同一份配置）：
  erp list [--json]               看连接列表（口令/密钥只显示「已保存」）
  erp save --code KD-TEST --acct-id <账套> --user ZXH --login-type password --secret <登录口令>
      （密钥登录就写 --login-type secret --app-id <应用Id> --secret <应用密钥>；默认 secret）
      [--url http://127.0.0.1/K3Cloud/] [--preset kingdee] [--lcid 2052]
      [--concurrency 2] [--mode read|write] [--disable] [--note 说明]
      [--clear-secret]
      HTTP 接口（任何 REST 系统）：
  erp save --code CRM --preset http --url https://crm.example.com --auth-type bearer --secret <令牌>
      --operations '[{"name":"query_orders","method":"GET","path":"/api/orders"}]'
      （--auth-type none|bearer|basic|apikey；apikey 再给 --auth-header X-API-Key；basic 的 --secret 写「用户名:口令」）
      只读数据库（0.77.0，SQL Server / Oracle）：
  erp save --code AIS --preset sqlserver --host 10.0.0.5 --database AIS202401 --user reader --secret <口令>
      [--port 1433] [--instance SQLEXPRESS] [--schema dbo] [--max-rows 500] [--encrypt]
  erp save --code ORCL --preset oracle --host 10.0.0.6 --database ORCL --user reader --secret <口令>
      [--port 1521] [--connect-string "(DESCRIPTION=…)"]   （--database 是服务名；--max-rows 1–5000）
      → 写 <状态目录>\mcp\erp-envs.json（凭据 DPAPI 加密存 erp-secrets.json），并投影成 servers.json 的一条
  erp test --code KD-TEST         自检：握手 + tools/list（连不上会贴 server 的 stderr 尾巴）
  erp rm --code KD-TEST           删环境（连密钥、连投影出来的 server 一起删）

工具参数（camelCase → kebab-case；布尔量写 --xxx 或 --no-xxx；对象/数组直接写 JSON）：
  --query 保存 --name 确定        →  query / name（字符串）
  --edit --with-value             →  edit / withValue = true
  --ocr 确定 --click-count 2      →  ocr / clickCount
  --expect '{"value":"1234"}'     →  expect（JSON）
  --until '{"type":"text-appears","text":"完成"}'   →  until（JSON）
  --x 100 --y 200 --to-x 300 --to-y 400             →  x / y / toX / toY
  --keys esc --times 3                              →  keys:["esc"] / times:3（把同一个键按 3 次）
  --keys ctrl+a                                     →  keys:["ctrl","a"]（一个**组合键**；也可 --keys '["ctrl","a"]' 或 --keys ctrl --keys a）
                                                    ⚠ keys 数组是**同时按下的一个组合**，不是依次按；要依次按请分多次 act key

例：
  node bin\\cli.mjs see shot --json
  node bin\\cli.mjs see ocr --query 确定
  node bin\\cli.mjs see ocr --pid 1234 --lines --maxLines 400 --json   → 带行框（技能定位用）
  node bin\\cli.mjs see template --template C:\\t\\icon.png --region 1600,560,40,40 --json
  node bin\\cli.mjs act find --query 保存 --with-value
  node bin\\cli.mjs act click --ocr 确定 --expect '{"value":"ZEBRA-1234"}'
  node bin\\cli.mjs act type --ocr 输入框 --text 你好 --clear
  node bin\\cli.mjs act key --keys ctrl+a --pid 1234 --json
  node bin\\cli.mjs act key --keys '["ctrl","shift","esc"]' --window-title 金蝶云星空 --json
  node bin\\cli.mjs act clipboardRead --json                     → 剪贴板文字（+ 有没有文件）
  node bin\\cli.mjs act clipboardWrite --text "TEST01"           → 写字 + 读回自证（空串不写）
  node bin\\cli.mjs act processes --name Kingdee --json          → 客户端在不在、哪几个 pid、窗口标题
  node bin\\cli.mjs act processes --name 没有这个 --allowEmpty --json   → 查不到也算正常（count 0）
  node bin\\cli.mjs browser open --url https://example.com --json

退出码：0 成功 · 1 工具报错（meta.ok=false）· 2 用法错 · 3 环境问题（非 Windows / 缺 ffmpeg）
`;

/**
 * 可重复的参数（0.23.0 · D，`mcp add` 用）：`--arg a --arg b`、`--env K=V --env K2=V2`。
 * 其它参数照旧「后一个覆盖前一个」—— 只有这里需要累积。
 */
const REPEATABLE_FLAGS = new Set(['arg', 'env', 'header', 'set', 'keys']);

const kebabToCamel = (s) => s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());

/** 把设置值从命令行字符串变成设置表认的类型（数字 / 布尔 / 字符串）。 */
function coerceSetting(raw) {
  if (/^(true|false)$/i.test(raw)) return raw.toLowerCase() === 'true';
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

/** 解析命令行：位置参数 + `--kebab` 参数 + 全局参数。 */
function parseArgv(argv) {
  const positionals = [];
  const flags = {};
  const settings = {};
  let json = false;
  let out = '';
  let wantHelp = false;
  let wantVersion = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') { positionals.push(...argv.slice(i + 1)); break; }
    if (token === '-h' || token === '--help') { wantHelp = true; continue; }
    if (token === '-v' || token === '--version') { wantVersion = true; continue; }
    // `-o` 是 `--out` 的短写：解析器只认 `--` 开头的令牌，不补这条就会把 `-o` 当成位置参数（0.43.0 实测踩过）。
    // 现在「做包」搬去 `10、知识工坊`，但短写习惯留在这里，别再让文档和实现各说一套。
    if (token === '-o') { out = String(argv[++i] ?? ''); continue; }
    if (!token.startsWith('--')) { positionals.push(token); continue; }
    const raw = token.slice(2);
    const hasNextValue = i + 1 < argv.length && !argv[i + 1].startsWith('--');
    // --no-xxx = 布尔 false（只有没跟值时才这么认，避免和真名叫 no-xxx 的参数打架）
    if (raw.startsWith('no-') && !hasNextValue) { flags[kebabToCamel(raw.slice(3))] = false; continue; }
    const value = hasNextValue ? argv[++i] : true;
    const key = kebabToCamel(raw);
    if (key === 'json') { json = value !== 'false'; continue; }
    if (key === 'out') { out = String(value); continue; }
    if (key === 'setting') {
      const text = String(value);
      const at = text.indexOf('=');
      if (at <= 0) throw new UsageError(`--setting 要写成 key=value：${text}`);
      settings[text.slice(0, at)] = coerceSetting(text.slice(at + 1));
      continue;
    }
    // 可重复参数（mcp add 的 --env / --arg / --header）：收集成数组，别让后一个把前一个覆盖掉。
    if (REPEATABLE_FLAGS.has(key)) {
      const prev = Array.isArray(flags[key]) ? flags[key] : [];
      if (key === 'keys') {
        // `keys` 是要按下的键，三种写法都收：
        //   --keys esc                 单个键
        //   --keys ctrl --keys a       可重复累积 —— 拼成**一个组合键**（同时按），等价于 --keys ctrl+a。
        //                              2026-12-01 实测：--keys c --keys d 发出的是 c+d 同时按（记事本里出了 `'`），
        //                              不是「先 c 后 d」；要依次按就分多次 act key。
        //   --keys '["ctrl","a"]'      JSON 数组（和 MCP 同一个形状，脚本里复制粘贴过来的那种）
        // 别把整个 JSON 串当一个键塞进去：引擎会去按一个叫 '["ctrl","a"]' 的键。
        const text = String(value).trim();
        let list = [text];
        if (text.startsWith('[')) {
          try {
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed)) list = parsed.map(String);
          } catch { /* 不是合法 JSON 数组，按单个键处理 */ }
        }
        flags[key] = [...prev, ...list.map((item) => item.trim()).filter(Boolean)];
      } else {
        flags[key] = [...prev, String(value)];
      }
      continue;
    }
    if (value === true) { flags[key] = true; continue; }
    if (value === false) { flags[key] = false; continue; }
    if (JSON_FIELDS.has(key)) {
      try { flags[key] = JSON.parse(value); } catch { flags[key] = value; }
      continue;
    }
    if (NUMBER_FIELDS.has(key) && /^-?\d+(\.\d+)?$/.test(value)) { flags[key] = Number(value); continue; }
    flags[key] = value;
  }
  return { positionals, flags, settings, json, out, wantHelp, wantVersion };
}

class UsageError extends Error {}

/** 把 PNG 写进本地目录，返回 CLI 自己的引用（JSON 里只给路径，不给 base64）。 */
function makeHost(outDirRef) {
  let seq = 0;
  return createHost({
    async saveImage({ data, name }) {
      mkdirSync(outDirRef.dir, { recursive: true });
      seq += 1;
      const base = String(name || 'image').replace(/[^\w.-]+/g, '_').replace(/\.png$/i, '');
      const file = join(outDirRef.dir, `${String(seq).padStart(2, '0')}-${base}.png`);
      const buf = Buffer.isBuffer(data) ? data : typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.from(data ?? '');
      writeFileSync(file, buf);
      return { path: file };
    },
  });
}

const envIssue = (text, error) => /ffmpeg|ENOENT|not supported|不是 Windows|只支持 Windows/i.test(`${text ?? ''} ${error?.message ?? ''}`);

/**
 * `vision-check`：我这个端点/模型到底看不看得见图（0.58.0）。
 *
 * 一个请求就能回答，别再用「文档上写着不支持」当结论 —— 0.57.0 就是这么写错的：
 * 照公开文档断言「DeepSeek 的模型不收图」，用户反问「deepseek-v4-flash 不是有多模态么」，
 * 真发一次，答对「左蓝右红」。所以这条命令存在的唯一目的是**把判断交还给实测**。
 */
async function visionCheckCommand(parsed) {
  const { readConfig, missingConfig } = await import('../src/agent/config.mjs');
  const { checkVision } = await import('../src/agent/visionlive.mjs');
  const { stateDir } = await import('../src/license/license.mjs');

  const config = readConfig();
  const missing = missingConfig(config);
  if (missing) {
    const text = `${missing} —— 先在界面「设置」里填好模型接口（或用 SEEACT_API_KEY / SEEACT_BASE_URL / SEEACT_MODEL）`;
    process.stderr.write(parsed.json ? `${JSON.stringify({ ok: false, reason: text })}\n` : `${text}\n`);
    return 1;
  }

  const lines = [];
  const result = await checkVision({ config, log: (line) => lines.push(line) });

  if (parsed.json) {
    process.stdout.write(`${JSON.stringify({
      ok: result.ok,
      verdict: result.verdict,
      answer: result.answer,
      reason: result.reason ?? '',
      status: result.status ?? null,
      baseUrl: config.baseUrl,
      model: config.model,
      steps: lines,
    })}\n`);
    return result.ok ? 0 : 1;
  }

  const out = [...lines];
  if (result.answer) out.push(`模型原话：${result.answer.replace(/\s+/g, ' ').slice(0, 120)}`);
  if (result.ok) {
    out.push('✓ 看得见图：左蓝右红，答对了 —— 这张图真进了请求体，模型真看了像素');
    out.push(`  端点 ${config.baseUrl} · 模型 ${config.model}`);
  } else {
    out.push(`✗ ${result.reason || (result.verdict === 'partial' ? '像是看见了一部分（只认出一个颜色）' : '答得不对：多半根本没收到图')}`);
    out.push(`  端点 ${config.baseUrl} · 模型 ${config.model}`);
    out.push('  → 换支持 image_url 的模型（gpt-4o / qwen-vl-max / glm-4v / gemini 之类），或设 SEEACT_VISION=0 关掉看图。');
  }
  process.stdout.write(`${out.join('\n')}\n`);
  return result.ok ? 0 : 1;
}

/**
 * `probe` —— 新程序先探一次选路（1.1.49）：MSAA → UIA → OCR，只读。
 *
 * 为什么不做成 see/act 的一个动作：它一次要跑三档、且要出「这个程序属于哪一档」的结论给人和台账看；
 * 塞进工具面会占每一步的提示词预算，而它一段活里只该跑一次。
 */
async function probeCommand(parsed) {
  const { runAppProbe } = await import('../src/app-probe.mjs');
  const { code } = await runAppProbe({
    root: ROOT,
    version: VERSION,
    title: typeof parsed.flags.title === 'string' ? parsed.flags.title : '',
    pid: Number(parsed.flags.pid) > 0 ? Number(parsed.flags.pid) : 0,
    hwnd: Number(parsed.flags.hwnd) > 0 ? Number(parsed.flags.hwnd) : 0,
    json: parsed.json === true,
    skipOcr: parsed.flags.skipOcr === true,
    out: typeof parsed.flags.out === 'string' ? parsed.flags.out : '',
  });
  return code;
}


/**
 * 授权子命令：`machine-id` / `register <码>` / `license`。
 * 单独一段是因为它们**不需要 GUI、不需要 ffmpeg**，也别被「未注册拒绝启动」挡住（否则用户没法自救）。
 */
function licenseCommand(command, first, rest, parsed) {
  if (command === 'machine-id') {
    const id = machineId();
    process.stdout.write(parsed.json ? `${JSON.stringify({ machine: id })}\n` : `${id}\n`);
    return 0;
  }
  if (command === 'trial') {
    const status = touchTrial();
    if (status.state === 'expired') {
      process.stderr.write(`试用已到期（共 ${TRIAL_DAYS} 天）—— 需要注册码。机器码：${machineId()}\n`);
      return 4;
    }
    if (status.state === 'tampered' || status.state === 'clock') {
      process.stderr.write(`试用记录不可信（${status.state === 'tampered' ? '文件被改过' : '日期被往回调过'}）—— 需要注册码。机器码：${machineId()}\n`);
      return 4;
    }
    process.stdout.write(`试用已开始：剩余 ${status.daysLeft ?? TRIAL_DAYS} 天（共 ${TRIAL_DAYS} 天；到期后拒绝启动）\n机器码：${machineId()}\n`);
    return 0;
  }
  if (command === 'register') {
    const code = first || rest[0] || '';
    if (!code) {
      process.stderr.write('用法：seeact register <SA1-…注册码>\n');
      return 2;
    }
    const result = saveLicenseCode(code);
    if (!result.ok) {
      process.stderr.write(`注册失败：${result.message}\n机器码：${machineId()}\n`);
      return 4;
    }
    process.stdout.write(`注册成功：${result.message}\n`);
    return 0;
  }
  // license：人看一行行；--json 给程序读
  const status = licenseStatus();
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(status)}\n`);
    return 0;
  }
  if (status.state === 'licensed') {
    process.stdout.write(`${status.message}\n机器码：${status.machine}\n`);
    return 0;
  }
  const trial = status.trial ?? {};
  const lines = [`未注册 · 机器码：${status.machine}`];
  if (trial.state === 'active' || trial.state === 'ready') {
    lines.push(`试用剩余 ${trial.daysLeft ?? TRIAL_DAYS} 天（共 ${TRIAL_DAYS} 天；到期后拒绝启动）`);
  } else if (trial.state === 'tampered') {
    lines.push('试用记录验签失败（文件被改过）—— 需要注册码');
  } else if (trial.state === 'clock') {
    lines.push('日期被往回调过 —— 需要注册码');
  } else {
    lines.push('试用已到期 —— 需要注册码');
  }
  if (status.licenseError?.message) lines.push(`已安装的码无效：${status.licenseError.message}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

/**
 * 环境类失败的下一步（0.20.2）：缺 ffmpeg 时把「装它的一条命令」直接贴在错误后面。
 * 客户机器上没有仓库、也不该翻文档找 `tools\install-ffmpeg.ps1` —— 错误里就得能照抄。
 */
function withEnvHint(text) {
  if (!/ffmpeg/i.test(text)) return text;
  const script = ffmpegInstallHint(ROOT);
  if (!existsSync(script)) return `${text}\n（这台机器上没有随包的 tools\\install-ffmpeg.ps1；把 ffmpeg.exe 放到 %USERPROFILE%\\.dsh\\tools\\ffmpeg\\bin\\，或设 DSH_FFMPEG_PATH 指过去）`;
  return `${text}\n（在这台机器上装：powershell -NoProfile -File "${script}"；离线加 -From <ffmpeg.exe>；只体检加 -Check）`;
}

/**
 * agent 配置（0.21.0）：`config` / `config set` / `config path`。
 * 不碰授权也不碰 GUI —— 试用到期了照样要能改 API 配置。
 */
async function configCommand(parsed) {
  const { configFile, readConfig, saveConfig, maskKey, missingConfig, AGENT_DEFAULTS } = await import('../src/agent/config.mjs');
  const sub = parsed.positionals[1] ?? 'show';

  if (sub === 'path') {
    process.stdout.write(`${configFile()}\n`);
    return 0;
  }

  if (sub === 'set') {
    const patch = {};
    if (parsed.flags.apiKey !== undefined) patch.apiKey = String(parsed.flags.apiKey);
    if (parsed.flags.baseUrl !== undefined) patch.baseUrl = String(parsed.flags.baseUrl);
    if (parsed.flags.model !== undefined) patch.model = String(parsed.flags.model);
    if (parsed.flags.temperature !== undefined) patch.temperature = Number(parsed.flags.temperature);
    if (parsed.flags.steps !== undefined) patch.maxSteps = Number(parsed.flags.steps) || AGENT_DEFAULTS.maxSteps;
    if (parsed.flags.timeout !== undefined) patch.timeoutMs = (Number(parsed.flags.timeout) || 0) * 1000 || AGENT_DEFAULTS.timeoutMs;
    // 审批层（0.24.0 问人链路）：`--approvals on` = 写操作先问人（界面弹确认卡、`run --ask` 在终端问）。
    if (parsed.flags.approvals !== undefined) {
      const raw = String(parsed.flags.approvals).toLowerCase();
      const on = raw === 'on' || raw === 'true' || raw === '1' || raw === 'yes';
      const off = raw === 'off' || raw === 'false' || raw === '0' || raw === 'no';
      if (!on && !off) {
        process.stderr.write('--approvals 只认 on / off\n');
        return 2;
      }
      patch.approvals = on;
    }
    if (!Object.keys(patch).length) {
      process.stderr.write('用法：AI见行 config set --api-key sk-xxx [--base-url …] [--model …] [--steps 24] [--approvals on|off]\n');
      return 2;
    }
    const file = saveConfig(patch);
    process.stdout.write(`已写入 ${file}\n`);
  } else if (sub !== 'show') {
    process.stderr.write(`不认识的 config 子命令：${sub}（只有 show / set / path）\n`);
    return 2;
  }

  const config = readConfig();
  const lines = [
    `配置文件：${configFile()}${existsSync(configFile()) ? '' : '（还没建）'}`,
    `接口：${config.baseUrl}`,
    `模型：${config.model}`,
    `API key：${maskKey(config.apiKey)}`,
    `最大步数：${config.maxSteps}`,
    `写操作先问人：${config.approvals ? '开（界面弹确认卡 / run --ask 在终端问）' : '关'}`,
    `等模型超时：${Math.round(config.timeoutMs / 1000)} 秒`,
  ];
  const missing = missingConfig(config);
  if (missing) {
    lines.push('');
    lines.push(`⚠ ${missing} —— 先跑：`);
    lines.push('  AI见行 config set --api-key sk-xxxx（DeepSeek 的 key 在 platform.deepseek.com 拿）');
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

/**
 * `mcp` —— 连外部 MCP server（ERP / 金蝶云星空等）的配置与试连（0.23.0 · D）。
 *
 * 为什么不塞进 `config`：那是**模型接口**（key / baseUrl / model），这是**业务系统接入**；
 * 两件事的失败面、凭据、要不要权限都不一样。这里一律不碰 GUI，所以也不查授权（和 doctor 同口径）。
 *
 * 子命令：list / add / remove / test / tools / call / path。
 * 写类工具在 `call` 里要显式 `--allow-write` —— 人在命令行里也得说清楚「我知道这是写」。
 */
async function mcpCommand(parsed) {
  const { readServers, upsertServer, removeServer, describeServer, maskServer, serversFile, normalizeServer, buildPreset } = await import('../src/mcp/servers.mjs');
  const { probeServer, createSession, toolNameFor } = await import('../src/mcp/host.mjs');
  const { classifyMcpTool } = await import('../src/core/policy.mjs');

  const sub = String(parsed.positionals[1] ?? 'list').toLowerCase();
  const file = serversFile();
  const nameFlag = parsed.flags.name === true ? '' : String(parsed.flags.name ?? '').trim();

  if (sub === 'path') {
    process.stdout.write(`${file}\n`);
    return 0;
  }

  if (sub === 'list') {
    const { servers, errors } = readServers({ file });
    if (parsed.json) {
      const payload = servers.map((spec) => ({ ...maskServer(spec), enabled: spec.enabled }));
      process.stdout.write(`${JSON.stringify({ file, servers: payload, errors })}\n`);
      return errors.length ? 1 : 0;
    }
    const lines = [`配置：${file}`];
    if (!servers.length) lines.push('（还没有接入 —— 例：seeact mcp add --preset kingdee）');
    for (const spec of servers) {
      lines.push(`· ${describeServer(spec)}`);
      const envKeys = Object.keys(spec.env ?? {});
      if (envKeys.length) lines.push(`    环境变量：${envKeys.join('、')}（值已打码）`);
    }
    for (const item of errors) lines.push(`⚠ ${item.name}：${item.error}`);
    process.stdout.write(`${lines.join('\n')}\n`);
    return errors.length ? 1 : 0;
  }

  if (sub === 'add') {
    const presetName = parsed.flags.preset === true ? '' : String(parsed.flags.preset ?? '').trim();
    let spec;
    let missing = [];
    if (presetName) {
      let built;
      try {
        built = buildPreset(presetName, process.env);
      } catch (error) {
        process.stderr.write(`${error?.message ?? error}\n`);
        return 2;
      }
      missing = built.missing ?? [];
      spec = built.spec;
    } else {
      const env = {};
      for (const pair of Array.isArray(parsed.flags.env) ? parsed.flags.env : []) {
        const at = pair.indexOf('=');
        if (at <= 0) {
          process.stderr.write(`--env 要写成 KEY=VALUE：${pair}\n`);
          return 2;
        }
        env[pair.slice(0, at)] = pair.slice(at + 1);
      }
      const headers = {};
      for (const pair of Array.isArray(parsed.flags.header) ? parsed.flags.header : []) {
        const at = pair.indexOf(':');
        if (at <= 0) {
          process.stderr.write(`--header 要写成 "Name: value"：${pair}\n`);
          return 2;
        }
        headers[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
      }
      spec = {
        name: nameFlag,
        transport: parsed.flags.url ? 'http' : 'stdio',
        command: parsed.flags.command === true ? '' : parsed.flags.command,
        args: Array.isArray(parsed.flags.arg) ? parsed.flags.arg : [],
        env,
        url: parsed.flags.url === true ? '' : parsed.flags.url,
        headers,
        mode: parsed.flags.mode === true ? 'read' : parsed.flags.mode,
        timeoutMs: parsed.flags.timeout,
        note: parsed.flags.note === true ? undefined : parsed.flags.note,
      };
    }
    if (nameFlag) spec.name = nameFlag;
    try {
      const saved = upsertServer(spec, { file });
      process.stdout.write(`已写入 ${file}\n${describeServer(saved)}\n`);
      if (saved.mode === 'read') process.stdout.write('（只读接入：ERP 的写工具不会暴露给模型。要写就把 mode 改成 write。）\n');
      for (const key of missing) process.stdout.write(`⚠ 环境变量 ${key} 没有值 —— 连之前先设好（或写进 --env ${key}=…）。\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`写入失败：${error?.message ?? error}\n`);
      return 2;
    }
  }

  if (sub === 'remove') {
    if (!nameFlag) {
      process.stderr.write('用法：seeact mcp remove --name <名字>\n');
      return 2;
    }
    const removed = removeServer(nameFlag, { file });
    process.stdout.write(removed ? `已删除 ${nameFlag}\n` : `没有这个 server：${nameFlag}\n`);
    return removed ? 0 : 1;
  }

  // 按需加载开关（B3 · 2026-12-14）：接进来的 server 工具一多，全塞进上下文每一步都在付钱。
  // 打开只暴露 list_tools / call_tool 两颗门，工具名与参数由模型自己问。
  if (sub === 'lazy') {
    const on = parsed.flags.on === true && parsed.flags.off !== true;
    const off = parsed.flags.off === true;
    if (!nameFlag || (!on && !off)) {
      process.stderr.write('用法：seeact mcp lazy --name <名字> --on|--off\n');
      return 2;
    }
    const { servers } = readServers({ file });
    const found = servers.find((item) => item.name.toLowerCase() === nameFlag.toLowerCase());
    if (!found) {
      process.stderr.write(`没有这个 server：${nameFlag}（先 mcp list 看看）\n`);
      return 1;
    }
    try {
      const saved = upsertServer({ ...found, lazy: off ? false : true }, { file });
      process.stdout.write(`${describeServer(saved)}\n`);
      process.stdout.write(saved.lazy
        ? '（按需加载：模型只看到 list_tools / call_tool；要完整工具清单就 mcp tools --name ' + saved.name + '）\n'
        : '（已恢复：所有只读工具都直接给模型看）\n');
      return 0;
    } catch (error) {
      process.stderr.write(`写入失败：${error?.message ?? error}\n`);
      return 2;
    }
  }

  // 从别的 AI 工具搬配置过来（B3）：Claude Code / Cursor 的 mcpServers、Codex 的 [mcp_servers.x]、见行自己的 servers[]。
  if (sub === 'import') {
    const target = parsed.positionals[2] === undefined ? '' : String(parsed.positionals[2]).trim();
    const { readImportFile, IMPORT_FORMATS } = await import('../src/mcp/import.mjs');
    if (!target) {
      process.stderr.write('用法：seeact mcp import <配置文件> [--format claude|codex|seeact] [--yes]\n');
      process.stderr.write(`认得的来路：${Object.entries(IMPORT_FORMATS).map(([id, label]) => `${id}（${label}）`).join('；')}\n`);
      return 2;
    }
    let parsedImport;
    try {
      parsedImport = readImportFile(target, { format: parsed.flags.format === true ? '' : String(parsed.flags.format ?? '') });
    } catch (error) {
      process.stderr.write(`${error?.message ?? error}\n`);
      return 2;
    }
    const lines = [`来路：${parsedImport.format} · ${target}`, `认出 ${parsedImport.items.length} 条、跳过 ${parsedImport.skipped.length} 条`];
    for (const spec of parsedImport.items) lines.push(`  + ${describeServer(spec)}`);
    for (const item of parsedImport.skipped) lines.push(`  ⚠ ${item.name}：${item.error}`);
    if (!parsed.flags.yes) {
      lines.push('（还没写。确认这份清单没问题，加 --yes 再跑一次就落盘。）');
      process.stdout.write(`${lines.join('\n')}\n`);
      return parsedImport.items.length ? 0 : 1;
    }
    let written = 0;
    for (const spec of parsedImport.items) {
      try {
        upsertServer(spec, { file });
        written += 1;
      } catch (error) {
        lines.push(`  ✗ ${spec.name}：${error?.message ?? error}`);
      }
    }
    lines.push(`已写入 ${written} 条 → ${file}`);
    if (written) lines.push('（搬进来的都是 mode=read；要写就把那条的 mode 改成 write。）');
    process.stdout.write(`${lines.join('\n')}\n`);
    return written === parsedImport.items.length ? 0 : 1;
  }

  const { servers, errors } = readServers({ file });
  const pick = nameFlag ? servers.find((item) => item.name.toLowerCase() === nameFlag.toLowerCase()) : null;
  if (nameFlag && !pick) {
    const detail = errors.find((item) => item.name.toLowerCase() === nameFlag.toLowerCase());
    process.stderr.write(`没有这个 server：${nameFlag}${detail ? `（${detail.error}）` : ''}\n`);
    return 1;
  }

  if (sub === 'test' || sub === 'tools') {
    const targets = pick ? [pick] : servers;
    if (!targets.length) {
      process.stderr.write(`还没有配置 server —— 先跑 seeact mcp add --preset kingdee\n`);
      return 1;
    }
    let failed = 0;
    for (const spec of targets) {
      const result = await probeServer(spec, { log: () => {} });
      if (result.error) {
        failed += 1;
        process.stdout.write(`✗ ${spec.name}：${result.error}\n`);
        for (const line of result.stderr ?? []) process.stdout.write(`    server: ${line}\n`);
        continue;
      }
      const info = result.info?.serverInfo ?? {};
      const readCount = result.tools.filter((tool) => tool.kind === 'read').length;
      process.stdout.write(`✓ ${spec.name}（${info.name ?? '?'} ${info.version ?? ''}）· ${result.tools.length} 个工具`
        + `（读 ${readCount} / 写 ${result.tools.length - readCount}）· mode=${spec.mode}\n`);
      if (sub === 'tools' || spec.mode === 'read') {
        for (const tool of result.tools) {
          const hidden = spec.mode === 'read' && tool.kind !== 'read' ? '  ← 只读接入下不暴露' : '';
          process.stdout.write(`  - ${toolNameFor(spec.name, tool.name)}${hidden}\n`);
        }
      }
    }
    return failed ? 1 : 0;
  }

  if (sub === 'call') {
    const toolName = parsed.flags.tool === true ? '' : String(parsed.flags.tool ?? '').trim();
    if (!pick || !toolName) {
      process.stderr.write('用法：seeact mcp call --name kingdee --tool query_bill --args \'{"form_id":"BD_MATERIAL","limit":3}\'\n');
      return 2;
    }
    const policy = classifyMcpTool({ server: pick.name, tool: toolName });
    if (pick.mode === 'read' && policy.kind === 'write') {
      process.stderr.write(`「${pick.name}」是只读接入，${toolName} 属写操作 —— 没执行。改成 mode=write 再来。\n`);
      return 1;
    }
    if (policy.kind === 'write' && parsed.flags.allowWrite !== true) {
      process.stderr.write(`${toolName} 是**写操作**（会改 ERP 数据）。确实要执行就加 --allow-write。\n`);
      return 1;
    }
    let args = {};
    if (typeof parsed.flags.args === 'string') {
      try {
        args = JSON.parse(parsed.flags.args);
      } catch (error) {
        process.stderr.write(`--args 不是合法 JSON：${error?.message ?? error}\n`);
        return 2;
      }
    }
    if (!parsed.json) process.stdout.write(`调用 ${pick.name}/${toolName} …\n`);
    const session = createSession(pick, { log: () => {} });
    try {
      const out = await session.callTool(toolName, args);
      process.stdout.write(parsed.json ? `${JSON.stringify({ ok: out.ok, text: out.text })}\n` : `${out.text}\n`);
      return out.ok ? 0 : 1;
    } catch (error) {
      process.stderr.write(`${pick.name}/${toolName} 失败：${error?.message ?? error}\n`);
      for (const line of session.stderrTail()) process.stderr.write(`server: ${line}\n`);
      return 1;
    } finally {
      await session.dispose();
    }
  }

  process.stderr.write(`不认识的 mcp 子命令：${sub}（list / add / remove / test / tools / call / path）\n`);
  return 2;
}

/**
 * `erp`：业务口径的「ERP 环境」（0.25.0）。
 *
 * 与 `mcp` 的分工：`mcp` 是机器口径（命令 / URL / env）；`erp` 是运维口径（环境编码 / 账套 / 凭据），
 * 存进 erp-envs.json 后投影成一条 MCP server —— 界面「系统集成」走的是同一份。
 */
async function erpCommand(parsed) {
  const envs = await import('../src/mcp/envs.mjs');
  const { serversFile } = await import('../src/mcp/servers.mjs');
  const { probeServer } = await import('../src/mcp/host.mjs');
  const { classifyMcpTool } = await import('../src/core/policy.mjs');

  const sub = String(parsed.positionals[1] ?? 'list').toLowerCase();
  const flag = (name, fallback = '') => {
    const value = parsed.flags[name];
    return value === undefined || value === true ? fallback : String(value);
  };
  const code = flag('code') || flag('name');

  if (sub === 'list') {
    const view = envs.listEnvs();
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(view)}\n`);
      return view.errors.length ? 1 : 0;
    }
    const lines = [`环境配置：${view.file}`, `密钥：${view.secretsFile}（${view.protector === 'dpapi' ? 'DPAPI' : 'AES-256-GCM 兜底'} 加密）`];
    if (!view.envs.length) lines.push('（还没有环境 —— 例：node bin\\cli.mjs erp save --code KD-TEST --acct-id … --user … --app-id … --secret …）');
    for (const env of view.envs) {
      const isSql = env.preset === 'sqlserver' || env.preset === 'oracle';
      lines.push(
        `· ${env.code}${env.enabled ? '' : '（停用）'} · ${env.mode} · ${env.serverUrl || '(没填服务地址)'}` +
          (isSql
            ? ` · 只读库 · 账号 ${env.user || '—'} · 行数上限 ${env.maxRows || '—'}`
            : ` · 账套 ${env.acctId || '—'}`) +
          ` · 密钥 ${env.hasSecret ? '已保存' : '没录'}`,
      );
      if (env.missing.length) lines.push(`    还缺：${env.missing.join('、')}`);
    }
    for (const item of view.errors) lines.push(`⚠ ${item.code}：${item.error}`);
    process.stdout.write(`${lines.join('\n')}\n`);
    return view.errors.length ? 1 : 0;
  }

  if (sub === 'save') {
    if (!code) {
      process.stderr.write('要给 --code（环境编码，如 KD-TEST）\n');
      return 2;
    }
    // 改一条已有环境时**只覆盖这次给到的字段**（`erp save --code KD-TEST --mode write` 不该把服务地址冲掉）
    const { envs: known } = envs.readEnvs();
    const existing = known.find((item) => item.code.toLowerCase() === code.toLowerCase());
    // 0.77.0：给了 --host 又没显式 --preset 时按 SQL Server 起（写报表最常见的一档）。
    const guessedPreset = parsed.flags.preset
      ? String(parsed.flags.preset)
      : parsed.flags.operations !== undefined || parsed.flags.authType
        ? 'http'
        : parsed.flags.host !== undefined
          ? 'sqlserver'
          : 'kingdee';
    const body = existing
      ? { ...existing }
      : { code, preset: guessedPreset, lcid: '2052', concurrency: 2, mode: 'read', enabled: true };
    const fields = [
      ['preset', 'preset'],
      ['url', 'serverUrl'],
      ['acctId', 'acctId'],
      ['loginType', 'loginType'],
      ['appId', 'appId'],
      ['user', 'user'],
      ['lcid', 'lcid'],
      ['concurrency', 'concurrency'],
      ['mode', 'mode'],
      ['note', 'note'],
      ['authType', 'authType'],
      ['authHeader', 'authHeader'],
      ['host', 'host'],
      ['port', 'port'],
      ['database', 'database'],
      ['instance', 'instance'],
      ['schema', 'schema'],
      ['maxRows', 'maxRows'],
      // Oracle 整段 TNS（(DESCRIPTION=…)）：有它就不用 host/port/服务名那三个框
      ['connectString', 'connectString'],
      ['timeoutMs', 'timeoutMs'],
    ];
    for (const [flagName, key] of fields) {
      const value = parsed.flags[flagName];
      if (value !== undefined && value !== true) body[key] = String(value);
    }
    if (parsed.flags.encrypt === true) body.encrypt = true;
    if (parsed.flags.encrypt === false) body.encrypt = false;
    // 操作清单是数组：`--operations '[...]'` 写 JSON（解析器默认按字符串给，这里自己解一次；解不开就明确报，不猜）
    if (parsed.flags.operations !== undefined && parsed.flags.operations !== true) {
      let ops = parsed.flags.operations;
      if (typeof ops === 'string') {
        try {
          ops = JSON.parse(ops);
        } catch {
          ops = null;
        }
      }
      if (!Array.isArray(ops)) {
        process.stderr.write('--operations 要写 JSON 数组（例：[{"name":"query_orders","method":"GET","path":"/api/orders"}]）\n');
        return 2;
      }
      body.operations = ops;
    }
    if (parsed.flags.disable === true) body.enabled = false;
    if (parsed.flags.enable === true) body.enabled = true;
    if (typeof parsed.flags.secret === 'string' && parsed.flags.secret) body.secret = parsed.flags.secret;
    if (parsed.flags.clearSecret === true) body.clearSecret = true;
    try {
      const { env, server } = envs.saveEnv(body);
      const view = envs.publicEnv(env);
      const lines = [`已保存 ${env.code} → ${server.name}（${env.mode}）`];
      if (view.missing.length) lines.push(`⚠ 还缺：${view.missing.join('、')}（补齐后再 erp test）`);
      lines.push(`环境配置：${envs.envsFile()}`);
      lines.push(`MCP 配置：已投影进 ${serversFile()}`);
      process.stdout.write(`${lines.join('\n')}\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`没保存上：${error?.message ?? error}\n`);
      return 2;
    }
  }

  if (sub === 'test') {
    const { envs: list } = envs.readEnvs();
    const found = list.find((item) => item.code.toLowerCase() === code.toLowerCase());
    if (!found) {
      process.stderr.write(`没有这个环境：${code || '(没给 --code)'}\n`);
      return 2;
    }
    const missing = envs.missingFields(found);
    if (missing.length) {
      process.stderr.write(`还缺：${missing.join('、')}\n`);
      return 2;
    }
    // 只读数据库：自检要**真连一次**（光握手拿三个工具证明不了网络和账号通）
    if (found.preset === 'sqlserver' || found.preset === 'oracle') {
      const { testConnection } = await import('../src/mcp/sql.mjs');
      let info;
      try {
        info = await testConnection(envs.sqlConfigOf(found), envs.readSecret(found.code));
      } catch (error) {
        if (parsed.json) {
          process.stdout.write(`${JSON.stringify({ ok: false, code: found.code, error: String(error?.message ?? error) })}\n`);
        } else {
          process.stderr.write(`连不上：${error?.message ?? error}\n`);
        }
        return 1;
      }
      const payload = { ok: true, code: found.code, mode: 'read', ...info, tools: 3, read: 3, write: 0 };
      if (parsed.json) {
        process.stdout.write(`${JSON.stringify(payload)}\n`);
      } else {
        process.stdout.write(
          `✓ ${info.label} ${info.host}:${info.port}/${info.database} · ${info.ms} ms\n`
          + `  ${info.version || '（对方没回版本）'}\n`
          + '  3 个工具（全部只读）：query / list_tables / describe_table\n',
        );
      }
      return 0;
    }
    let spec;
    try {
      spec = envs.hydrateServer(envs.envToServerSpec(found));
    } catch (error) {
      process.stderr.write(`${error?.message ?? error}\n`);
      return 1;
    }
    if (!parsed.json) process.stdout.write(`自检 ${found.code}（${spec.name}）…\n`);
    const result = await probeServer(spec, { log: () => {} });
    const kindOf = (tool) => classifyMcpTool({ server: spec.name, tool: tool.name }).kind;
    const read = result.tools.filter((tool) => kindOf(tool) === 'read').length;
    const write = result.tools.length - read;
    const peer = result.info?.serverInfo ?? {};
    const payload = {
      ok: !result.error,
      code: found.code,
      mode: found.mode,
      peer: peer.name ? `${peer.name} ${peer.version ?? ''}`.trim() : '',
      tools: result.tools.length,
      read,
      write,
      error: result.error ?? '',
      stderr: (result.stderr ?? []).slice(-4),
      toolNames: result.tools.map((tool) => `${tool.name}${found.mode === 'read' && kindOf(tool) !== 'read' ? '（不暴露）' : ''}`),
    };
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    } else if (payload.ok) {
      process.stdout.write(
        `✓ ${payload.peer ? payload.peer + ' · ' : ''}${payload.tools} 个工具（读 ${read} / 写 ${write}）` +
          (found.mode === 'read' ? ` · 只读接入：${write} 个写工具不暴露给模型` : ' · ⚠ 可写') +
          `\n${payload.toolNames.join('\n')}\n`,
      );
    } else {
      process.stderr.write(`连不上：${payload.error}\n${(payload.stderr ?? []).join('\n')}\n`);
    }
    return payload.ok ? 0 : 1;
  }

  if (sub === 'rm' || sub === 'remove') {
    const ok = envs.removeEnv(code);
    process.stdout.write(ok ? `已删除 ${code}（连同密钥与投影出来的 server）\n` : `没有这个环境：${code}\n`);
    return ok ? 0 : 1;
  }

  process.stderr.write(`不认识的 erp 子命令：${sub}（list / save / test / rm）\n`);
  return 2;
}

/**
 * `secret`：打字用的凭据（0.29.0 · D「密码不进模型」）。
 *
 *   secret set <名字> [--value <值> | --stdin | --from-env <环境变量名>]
 *   secret list         只看名字/标签/保存时间，**不打印值**
 *   secret rm <名字>
 *
 * 没给值的 TTY 场景走**不回显**输入（终端里连屏上都不留）。
 */
async function secretCommand(parsed) {
  const { listSecrets, removeSecret, saveSecret, secretsFile, SECRET_NAME_RE } = await import('../src/core/secrets.mjs');
  const sub = String(parsed.positionals[1] || 'list').toLowerCase();
  const name = String(parsed.positionals[2] || '').trim();

  if (sub === 'list' || sub === 'ls') {
    let items;
    try {
      items = listSecrets();
    } catch (error) {
      process.stderr.write(`${error?.message ?? error}\n`);
      return 1;
    }
    if (!items.length) {
      process.stdout.write(`还没有凭据。例：seeact secret set erp.password（值不回显）\n库：${secretsFile()}\n`);
      return 0;
    }
    process.stdout.write(`凭据（只列名字，值不打印）：${items.length} 条 · ${secretsFile()}\n`);
    for (const item of items) {
      const when = item.savedAt ? item.savedAt.slice(0, 16).replace('T', ' ') : '?';
      process.stdout.write(`  ${item.name}${item.label ? `（${item.label}）` : ''} · ${item.kind} · ${when}\n`);
    }
    process.stdout.write('别名：环境变量 SEEACT_SECRET_<名字大写、点换下划线> 优先于库里的值（适合计划任务）。\n');
    return 0;
  }

  if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
    if (!name) {
      process.stderr.write('用法：seeact secret rm <名字>\n');
      return 2;
    }
    let removed = false;
    try {
      removed = removeSecret(name);
    } catch (error) {
      process.stderr.write(`${error?.message ?? error}\n`);
      return 2;
    }
    process.stdout.write(removed ? `已删除凭据「${name}」\n` : `库里没有「${name}」\n`);
    return removed ? 0 : 1;
  }

  if (sub === 'set' || sub === 'add') {
    if (!name) {
      process.stderr.write('用法：seeact secret set <名字>   （名字例：erp.password；回车后输入值，不回显）\n');
      return 2;
    }
    if (!SECRET_NAME_RE.test(name)) {
      process.stderr.write(`凭据名字不合法：${name}（小写字母开头，只许 a-z 0-9 . _ -，≤64 字符）\n`);
      return 2;
    }
    let value = '';
    if (typeof parsed.flags.value === 'string') value = parsed.flags.value;
    else if (typeof parsed.flags.fromEnv === 'string') value = String(process.env[parsed.flags.fromEnv] ?? '');
    else if (parsed.flags.stdin === true) value = await readAllStdin();
    else if (process.stdin.isTTY) value = (await askHidden(`输入「${name}」的值（不回显）：`)) ?? '';
    if (!value) {
      process.stderr.write('没拿到值。可以：直接回车后输入（TTY），或 --value <值> / --stdin / --from-env <环境变量名>\n');
      return 2;
    }
    try {
      // 终端输入的尾部换行不算值的一部分（--stdin 常带一个 \r\n）
      saveSecret(name, value.replace(/\r?\n$/, ''), { label: typeof parsed.flags.label === 'string' ? parsed.flags.label : '' });
      process.stdout.write(`已保存凭据「${name}」（${value.replace(/\r?\n$/, '').length} 个字符，DPAPI 加密；值不会显示、不会进日志）\n库：${secretsFile()}\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`没保存上：${error?.message ?? error}\n`);
      return 1;
    }
  }

  process.stderr.write(`不认识的 secret 子命令：${sub}（set / list / rm）\n`);
  return 2;
}

/** 读干 stdin（`secret set --stdin`）。 */
async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

/** 终端里不回显地读一行（密码输入；输入的字连屏上都不留）。 */
async function askHidden(question) {
  const { createInterface } = await import('node:readline');
  process.stdout.write(question);
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const mutable = rl;
  const original = mutable._writeToOutput;
  mutable._writeToOutput = () => {};
  try {
    const answer = await new Promise((resolve) => {
      rl.once('close', () => resolve(null));
      rl.question('', resolve);
    });
    return answer;
  } finally {
    mutable._writeToOutput = original;
    rl.close();
    process.stdout.write('\n');
  }
}

/**
 * `skill draft`（0.29.0 · E）：把一次跑通的会话抄成技能草稿。
 * 只读会话 jsonl，不碰桌面 —— 所以试用授权照查不误（写盘到状态目录）。
 */
async function skillCommand(parsed) {
  const { draftFromEvents, writeRoutine, ROUTINE_CHANNELS } = await import('../src/skill/routine.mjs');
  const { stateDir } = await import('../src/license/license.mjs');
  const sub = String(parsed.positionals[1] || 'draft').toLowerCase();
  if (sub !== 'draft') {
    process.stderr.write(`不认识的 skill 子命令：${sub}（只有 draft）\n`);
    return 2;
  }
  const from = String(parsed.flags.from || '').trim();
  if (!from) {
    process.stderr.write('用法：seeact skill draft --from <会话 id | .jsonl 路径> [--name 名字] [--out 目录] [--channel act|browser]\n');
    return 2;
  }
  const draftChannel = String(parsed.flags.channel || 'act').toLowerCase();
  if (!ROUTINE_CHANNELS.includes(draftChannel)) {
    process.stderr.write(`--channel 只支持 ${ROUTINE_CHANNELS.join(' / ')}（读到 ${JSON.stringify(parsed.flags.channel)}）\n`);
    return 2;
  }
  const candidates = [from, join(stateDir(), 'sessions', `${from}.jsonl`), join(stateDir(), 'traces', `${from}.jsonl`)];
  const file = candidates.find((c) => existsSync(c));
  if (!file) {
    process.stderr.write(`找不到会话：${from}\n试过：\n${candidates.map((c) => `  ${c}`).join('\n')}\n（界面里的会话文件在 <状态目录>\\sessions\\<id>.jsonl）\n`);
    return 2;
  }
  const events = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      events.push(JSON.parse(text));
    } catch {
      /* 坏行跳过：草稿不该因为一行坏 JSON 整份失败 */
    }
  }
  const sessionId = file.replace(/\.jsonl$/i, '').replace(/^.*[\\/]/, '');
  const name = String(parsed.flags.name || `routine-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${sessionId.slice(-4)}`);
  const { routine, markdown } = draftFromEvents(events, {
    name,
    title: typeof parsed.flags.title === 'string' ? parsed.flags.title : '',
    session: sessionId,
    channel: draftChannel,
  });
  if (!routine.steps.length) {
    process.stderr.write(`这份会话里没有能抄的 ${draftChannel} 步骤（${draftChannel === 'browser' ? '跑通的 open/click/type/wait/read' : '跑通的点击/打字/按键'}）：${file}\n`);
    return 1;
  }
  const outDir = String(parsed.out || parsed.flags.out || join(stateDir(), 'skills', name));
  const written = writeRoutine(routine, markdown, outDir);
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, name, steps: routine.steps.length, ...written })}\n`);
    return 0;
  }
  process.stdout.write(`技能草稿：${routine.title}（${routine.steps.length} 步，${draftChannel} 通道，源 ${sessionId}）\n`);
  process.stdout.write(`  ${written.routineFile}\n  ${written.skillFile}\n`);
  process.stdout.write('回放前先读一眼 SKILL.md：目标名、顺序、该不该加确认。回放：seeact routine run <routine.json>\n');
  return 0;
}

/**
 * `--set 名字=值`（可重复）+ `--params {json}`：两处都收，`--params` 覆盖 `--set`
 * （`--set` 是给人和计划任务用的短写法，`--params` 是给程序调的）。
 */
function readParamFlags(parsed) {
  const values = {};
  const problems = [];
  const raw = parsed.flags.set;
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  for (const item of list) {
    const text = String(item);
    const at = text.indexOf('=');
    if (at <= 0) { problems.push(`--set 要写成 名字=值：${text}`); continue; }
    values[text.slice(0, at).trim()] = text.slice(at + 1);
  }
  if (parsed.flags.params !== undefined) {
    const given = parsed.flags.params;
    if (!given || typeof given !== 'object' || Array.isArray(given)) {
      problems.push(`--params 要写成一份 JSON 对象：--params '{"账套":"K3"}'`);
    } else {
      for (const [key, value] of Object.entries(given)) {
        values[key] = value === undefined || value === null ? '' : String(value);
      }
    }
  }
  return { values, problems };
}

/** 缺必填时在终端逐项问（只在这台机器前、且没要 JSON 的时候；Ctrl+C 就退出，不回放）。 */
async function promptParams(fields, values) {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const field of fields) {
      if (String(values[field.name] ?? '') !== '') continue;
      const tag = field.label && field.label !== field.name ? `${field.name}（${field.label}）` : field.name;
      const hint = field.default ? `，回车用默认 ${field.default}` : field.required ? '，必填' : '，可留空';
      for (;;) {
        const answer = (await rl.question(`  ${tag}${hint}：`)).trim();
        values[field.name] = answer || field.default || '';
        if (values[field.name] !== '' || !field.required) break;
        process.stdout.write('    这一项必须有值（不想填就 Ctrl+C 退出）。\n');
      }
    }
  } finally {
    rl.close();
  }
  return values;
}

/** `routine params`（0.37.0）：参数表 = 运行前表单的数据面。只读：不碰授权、不动桌面。 */
async function routineParamsCommand(parsed, mod) {
  const file = String(parsed.positionals[2] || '').trim();
  if (!file) {
    process.stderr.write('用法：seeact routine params <routine.json> [--json]\n');
    return 2;
  }
  const loaded = mod.readRoutineFile(file);
  if (!loaded.ok) {
    process.stderr.write(`${loaded.error}\n`);
    return 2;
  }
  const check = mod.validateRoutine(loaded.routine);
  if (!check.ok) {
    if (parsed.json) process.stdout.write(`${JSON.stringify({ ok: false, phase: 'validate', errors: check.errors })}\n`);
    else process.stderr.write(`这份例程不能用（version ${mod.ROUTINE_VERSION}）：\n${check.errors.map((e) => `  - ${e}`).join('\n')}\n`);
    return 2;
  }
  const fields = mod.paramFields(loaded.routine);
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, routine: loaded.routine.name, title: loaded.routine.title, file, fields, warnings: check.warnings ?? [] })}\n`);
    return 0;
  }
  process.stdout.write(`例程：${loaded.routine.title || loaded.routine.name}（${file}）\n`);
  if (!fields.length) {
    process.stdout.write('  没有参数，直接回放：seeact routine run <routine.json>\n');
    return 0;
  }
  for (const field of fields) {
    const bits = [field.required ? '必填' : '可选'];
    if (field.default) bits.push(`默认 ${field.default}`);
    if (field.label && field.label !== field.name) bits.push(field.label);
    if (field.description) bits.push(field.description);
    process.stdout.write(`  ${field.name}：${bits.join(' · ')}\n`);
  }
  const example = fields.map((f) => `--set ${f.name}=${f.default || '…'}`).join(' ');
  process.stdout.write(`回放：seeact routine run "${file}" ${example}\n`);
  return 0;
}

/**
 * `routine run`（0.29.0 · E）：回放技能。
 * 授权与 see/act 同级（它会真的动鼠标键盘）；`--dry-run` 只校验 + 打印。
 * 0.30.0（G）加三样：`--idle <分钟>` 人不在才跑、`--run-log <jsonl>` 每拍留痕、`--schedule <名>` 记录归属。
 * 0.31.0 加两样：断点续跑（`--schedule` 时自动从上次断的步骤续，`--fresh` 从头）与失败通知
 * （`--notify toast|cmd|off`，连续 `--max-failures` 次没跑成自动暂停）。
 * 0.32.0 起例程可以走 browser 通道（`channel:"browser"`，按 DOM 选择器/可见文字/等待条件回放，和 act 两套口径）。
 * 0.37.0 起收参数：`--set 名字=值` / `--params {json}`，缺必填先问人（或把表单交出去），一步都不动。
 * 自进化学路移植起：新版回放失败且**还没向外发过**时自动退上一版（回执写明用的是 v<n>）；
 * 无人值守（`--schedule` 的定时回放）碰到 `outward` 步一律停在现场等人点，不替人提交/申报；
 * 取数步走通却拿到空，按失败算（`allowEmpty:true` 除外）。
 */
async function routineCommand(parsed) {
  const mod = await import('../src/skill/routine.mjs');
  const { readRoutineFile, runRoutine, validateRoutine, ROUTINE_VERSION, resolveParams } = mod;
  const versions = await import('../src/skill/routine-versions.mjs');
  const sub = String(parsed.positionals[1] || '').trim().toLowerCase();
  if (sub === 'params' || sub === 'form') return routineParamsCommand(parsed, mod);
  const file = String(parsed.positionals[2] || '').trim();
  if (!file) {
    process.stderr.write('用法：seeact routine run <routine.json> [--set 名字=值 ...] [--dry-run] [--json] [--no-ocr-fallback] [--unattended] [--idle 5] [--run-log <jsonl>] [--schedule <名>] [--fresh] [--max-failures 3] [--notify toast|cmd|off] [--notify-cmd <命令>] [--notify-gap 30]\n');
    return 2;
  }
  const dryRun = parsed.flags.dryRun === true;
  const idleMin = parsed.flags.idle === undefined ? 0 : Number(parsed.flags.idle);
  const runLog = String(parsed.flags.runLog || '').trim();
  const scheduleName = String(parsed.flags.schedule || '').trim();
  const fresh = parsed.flags.fresh === true;
  const maxFailures = parsed.flags.maxFailures === undefined ? scheduleModule.DEFAULT_MAX_FAILURES : Number(parsed.flags.maxFailures);
  const notifyMode = String(parsed.flags.notify ?? 'toast').toLowerCase();
  const notifyCmd = String(parsed.flags.notifyCmd ?? '').trim();
  const notifyGapMin = parsed.flags.notifyGap === undefined ? 30 : Number(parsed.flags.notifyGap);
  const startedAt = Date.now();
  const record = (fields) => {
    if (!runLog) return;
    scheduleModule.appendRun({
      at: new Date().toISOString(),
      startAt: new Date(startedAt).toISOString(),
      kind: dryRun ? 'routine-dry' : 'routine',
      schedule: scheduleName || null,
      routine: file,
      ms: Date.now() - startedAt,
      ...fields,
    });
  };
  try {
    const license = requireLicense({ touch: true });
    if (license.state === 'trial' && Number(license.daysLeft) <= 3) {
      process.stderr.write(`[seeact] 试用还剩 ${license.daysLeft} 天；到期后 AI见行会拒绝启动。\n`);
    }
  } catch (error) {
    record({ ok: false, phase: 'license', text: String(error.message ?? error) });
    process.stderr.write(`${error.message}\n`);
    return error.exitCode ?? 4;
  }

  const loaded = readRoutineFile(file);
  if (!loaded.ok) {
    record({ ok: false, phase: 'validate', text: loaded.error });
    process.stderr.write(`${loaded.error}\n`);
    return 2;
  }
  const check = validateRoutine(loaded.routine);
  const warn = check.warnings ?? [];
  if (!check.ok) {
    const text = `这份例程不能用（version ${ROUTINE_VERSION}）：${(check.errors ?? []).join('；')}`;
    record({ ok: false, phase: 'validate', text });
    process.stderr.write(`这份例程不能用（version ${ROUTINE_VERSION}）：\n${check.errors.map((e) => `  - ${e}`).join('\n')}\n`);
    return 2;
  }

  // 参数（0.37.0）：先把值凑齐再谈续跑/空闲 —— 缺必填就停下来问人（或把表单交出去），一步都不动。
  const flagParams = readParamFlags(parsed);
  if (flagParams.problems.length) {
    const text = flagParams.problems.join('；');
    record({ ok: false, phase: 'params', text });
    if (parsed.json) process.stdout.write(`${JSON.stringify({ ok: false, phase: 'params', exitCode: 2, errors: flagParams.problems })}\n`);
    else process.stderr.write(`${text}\n`);
    return 2;
  }
  let resolved = resolveParams(loaded.routine, flagParams.values);
  // 只有「人坐在终端前、没要 JSON、没明确关掉提问」才逐项问；管道/计划任务里绝不阻塞等人。
  if (!resolved.ok && !resolved.unknown.length && !parsed.json && process.stdin.isTTY === true && parsed.flags.prompt !== false) {
    await promptParams(resolved.fields, resolved.values);
    resolved = resolveParams(loaded.routine, resolved.values);
  }
  if (!resolved.ok) {
    const text = [
      resolved.missing.length ? `缺必填参数：${resolved.missing.join(' / ')}` : '',
      resolved.unknown.length ? `例程里没有这些参数：${resolved.unknown.join(' / ')}` : '',
    ].filter(Boolean).join('；');
    record({ ok: false, phase: 'params', text });
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, phase: 'params', exitCode: 2, missing: resolved.missing, unknown: resolved.unknown, fields: resolved.fields, text })}\n`);
    } else {
      process.stderr.write(`参数不齐，一步都没动：${text}\n`);
      for (const field of resolved.fields) {
        const bits = [field.required ? '必填' : '可选'];
        if (field.default) bits.push(`默认 ${field.default}`);
        process.stderr.write(`  ${field.name}${field.label && field.label !== field.name ? `（${field.label}）` : ''}：${bits.join(' · ')}${field.description ? ` · ${field.description}` : ''}\n`);
      }
      process.stderr.write(`传值：--set 名字=值（可重复）或 --params '{"名字":"值"}'；坐在这台机器前直接回放会在终端里逐项问你。\n`);
    }
    return 2;
  }
  const effectiveParams = { ...resolved.values };

  // 断点续跑：只看这条定时任务自己的进度文件；暂停了就跳过这一拍（别每拍撞一次坏例程）。
  let planned = null;
  if (scheduleName && !dryRun) {
    const meta = scheduleModule.findSchedule(scheduleName);
    const state = scheduleModule.readRunState(scheduleName);
    if (fresh) {
      scheduleModule.clearRunState(scheduleName);
      state.nextStep = null;
      state.failures = 0;
      state.paused = false;
    } else if (state.paused) {
      const text = `已暂停：${state.pausedReason ?? '连续失败到上限'}（seeact schedule resume ${scheduleName} 继续）`;
      record({ ok: false, phase: 'paused', skipped: true, exitCode: 6, text });
      if (parsed.json) process.stdout.write(`${JSON.stringify({ ok: false, phase: 'paused', skipped: true, exitCode: 6, text })}\n`);
      else process.stdout.write(`跳过这一拍：${text}\n`);
      return 6;
    }
    // 指纹含参数：换账套/换日期 = 换一份活，不能接着上一个人的第 N 步跑。
    const hash = scheduleModule.routineHashFile(file, effectiveParams);
    let startAt = Number(state.nextStep) > 1 ? Number(state.nextStep) : 0;
    let resetBecauseChanged = false;
    if (startAt && state.routineHash && hash && state.routineHash !== hash) {
      startAt = 0;
      resetBecauseChanged = true;
    }
    planned = { meta, state, startAt, hash, resetBecauseChanged };
  }

  // 人还在这台机器上就不跑（定时任务每一拍都会走这里）—— 抢屏比晚一拍糟得多。
  let idleInfo = null;
  if (idleMin > 0 && !dryRun) {
    const { idleReady, describeIdle } = await import('../src/core/idle.mjs');
    idleInfo = idleReady(idleMin);
    if (!idleInfo.ok) {
      const text = `${idleInfo.reason}（空闲门槛 ${idleMin} 分钟）`;
      record({ ok: false, phase: 'idle', skipped: true, exitCode: 3, idleMs: idleInfo.idleMs, text });
      if (parsed.json) process.stdout.write(`${JSON.stringify({ ok: false, phase: 'idle', skipped: true, exitCode: 3, idleMs: idleInfo.idleMs, text })}\n`);
      else process.stdout.write(`跳过这一拍：${describeIdle(idleInfo.idleMs)}，要求空闲 ≥${idleMin} 分钟。\n`);
      return 3;
    }
  }
  // 例程装的全是界面步骤，锁着屏一步也点不动（0.99.1）：到点先问一句，锁着就跳过这一拍、不算失败。
  if (!dryRun) {
    const lock = readDesktopLocked();
    if (lock.locked === true) {
      const text = '桌面已锁屏，这一拍没跑（例程要点界面；解锁后会按计划补跑）';
      record({ ok: false, phase: 'locked', skipped: true, exitCode: 7, text });
      if (parsed.json) process.stdout.write(`${JSON.stringify({ ok: false, phase: 'locked', skipped: true, exitCode: 7, text })}\n`);
      else process.stdout.write(`跳过这一拍：${text}\n`);
      return 7;
    }
  }
  const settings = defaultSettings(parsed.settings);
  const state = createState();
  const engine = dryRun ? null : getEngine(state, settings);
  const lines = [];
  const log = (line) => {
    lines.push(line);
    if (!parsed.json) process.stdout.write(`${line}\n`);
  };
  if (planned?.resetBecauseChanged) log('例程文件改过了，这次从头跑（不接着上次的步骤）。');
  const paramSummary = Object.entries(effectiveParams)
    .filter(([, value]) => String(value) !== '')
    .map(([key, value]) => `${key}=${String(value).length > 40 ? `${String(value).slice(0, 40)}…` : String(value)}`);
  if (paramSummary.length) log(`参数：${paramSummary.join(' · ')}`);
  // 无人值守：定时回放（`--schedule`）本来就没人在跟前；手动跑除非显式 `--unattended` 才算。
  const unattended = parsed.flags.unattended === true || Boolean(scheduleName);
  const runOnce = (routine) => runRoutine(routine, {
    runAct,
    runBrowser,
    state,
    settings,
    engine,
    log,
    dryRun,
    allowOcrFallback: parsed.flags.ocrFallback !== false,
    // 续跑只对「本版」成立：旧版的步骤号未必对得上，所以退旧版一律从头跑。
    startAt: routine === loaded.routine ? (planned?.startAt ?? 0) : 0,
    params: effectiveParams,
    unattended,
  });
  let result;
  let usedVersion = null;
  try {
    if (dryRun) {
      result = await runOnce(loaded.routine);
    } else {
      // 新版失败且还没向外发过 → 按新→旧试保留的旧版（只在 `routine.json` 上成立；别的文件名没有版本这回事）。
      const dir = dirname(file);
      const kept = basename(file) === versions.ROUTINE_FILE ? versions.keptVersions(dir) : [];
      const ran = await versions.runWithFallback({ newest: loaded.routine, kept, run: runOnce });
      result = ran.result;
      if (ran.fallback) {
        usedVersion = ran.fallback.version;
        log(versions.fallbackText(ran.fallback));
      }
    }
  } finally {
    await releaseAll(state);
  }
  const failedText = [
    result.text,
    result.detail,
    (result.failures ?? []).map((f) => f?.detail ?? String(f)).join('；'),
    (result.errors ?? []).join('；'),
  ]
    .map((value) => String(value ?? '').trim())
    .find(Boolean)?.slice(0, 500) ?? '';
  const exitCode = result.ok ? 0 : result.phase === 'needs-human' ? 5 : 1;
  record({ ok: result.ok, phase: result.phase, step: result.step ?? null, exitCode, idleMs: idleInfo?.idleMs ?? null, text: failedText, version: usedVersion });

  // 进度 + 暂停 + 通知（只对登记过的定时任务做；手动跑一份临时例程不打扰台账）
  let outcome = null;
  let notified = null;
  if (scheduleName && !dryRun) {
    const meta = planned?.meta ?? scheduleModule.findSchedule(scheduleName) ?? { name: scheduleName, routinePath: file };
    outcome = scheduleModule.recordOutcome(
      meta,
      { ok: result.ok, phase: result.phase, step: result.step ?? null, exitCode, text: failedText },
      { maxFailures, routineHash: planned?.hash ?? scheduleModule.routineHashFile(file, effectiveParams) },
    );
    if (!result.ok && notifyMode !== 'off') {
      const notify = await import('../src/skill/notify.mjs');
      const escalated = outcome?.pausedNow === true;
      const lastAlert = notify.lastAlertFor(scheduleName);
      if (notify.shouldNotify({ lastAlert, minGapMin: notifyGapMin, escalated })) {
        const line = notify.alertLine({
          name: scheduleName,
          phase: escalated ? 'paused' : result.phase,
          step: result.step,
          text: escalated ? `${failedText}；已暂停（连续 ${outcome?.state?.failures} 次没跑成）` : failedText,
          streak: outcome?.state?.failures,
        });
        const alertAt = new Date().toISOString();
        notify.appendAlert({
          at: alertAt,
          schedule: scheduleName,
          phase: result.phase,
          step: result.step ?? null,
          exitCode,
          streak: outcome?.state?.failures ?? null,
          paused: escalated,
          text: failedText,
        });
        let delivery = { mode: 'off' };
        if (notifyMode === 'toast') delivery = { mode: 'toast', ...notify.toast('AI见行：定时例程没跑成', line) };
        else if (notifyMode === 'cmd') delivery = { mode: 'cmd', ...notify.runNotifyCmd(notifyCmd, notify.alertsFile()) };
        notify.updateLastAlertDelivery(alertAt, delivery);
        notified = { line, delivery };
      }
    }
  }

  if (parsed.json) {
    process.stdout.write(
      `${JSON.stringify({ ok: result.ok, phase: result.phase, steps: result.steps, warnings: warn, exitCode, fromStep: result.fromStep ?? 1, state: outcome?.state ?? null, notified, usedVersion, ...result }, null, 0)}\n`,
    );
  } else {
    if (warn.length) process.stdout.write(`提醒：${warn.join('；')}\n`);
    if (result.ok) process.stdout.write(dryRun ? '演练完成：没动桌面。去掉 --dry-run 就真跑。\n' : `回放完成：${result.steps.length} 步全过。\n`);
    else process.stdout.write(`回放没完成（${result.phase}，第 ${result.step ?? '?'} 步）：${failedText}\n`);
    if (outcome?.pausedNow) {
      process.stdout.write(`连续 ${outcome.state.failures} 次没跑成，已自动暂停（seeact schedule resume ${scheduleName} 继续）。\n`);
    } else if (outcome && !result.ok && Number.isFinite(Number(outcome.state.nextStep)) && outcome.state.nextStep) {
      process.stdout.write(`下一拍从第 ${outcome.state.nextStep} 步续跑（--fresh 从头）。\n`);
    }
    if (notified) {
      process.stdout.write(`已通知：${notified.line}\n`);
      if (notified.delivery && notified.delivery.ok === false) process.stdout.write(`通知没发出去（${notified.delivery.mode}）：${notified.delivery.error}\n`);
    }
  }
  return exitCode;
}

/** `schedule`（0.30.0 · G）：定时例程的增删查跑。 */
async function scheduleCommand(parsed) {
  const schedule = scheduleModule;
  const sub = String(parsed.positionals[1] || 'list').toLowerCase();
  const rest = parsed.positionals.slice(2);
  const json = parsed.json === true;
  const printError = (text) => {
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: text })}\n`);
    else process.stderr.write(`${text}\n`);
  };
  const oneLine = (text, limit = 120) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);

  if (sub === 'add') {
    const file = String(rest[0] || '').trim();
    const taskText = typeof parsed.flags.task === 'string' ? String(parsed.flags.task).trim() : '';
    if (!file && !taskText) {
      return printError(
        '用法：seeact schedule add <routine.json> [--set 名字=值 ...] --at 08:00,12:00,18:00 [--weekdays mon,wed,fri | --days 1,15] [--idle 5] [--catchup] [--name 名字] [--force]\n' +
          '  或：seeact schedule add --task "检查今天的未审单据，列出单号" --at 09:30 [--idle 5] [--catchup] [--name 名字] [--approve-policy deny|allow|allow:submit]\n' +
          '  节奏三种写法（三选一）：--at 08:00,12:00,18:00（一天多次）· --daily 09:30（一天一次）· --every 30m（按间隔）\n' +
          '  开机后补：默认不补；加 --catchup 才是「错过的拍，下次开机 / 登录时补跑一次」\n' +
          '  （routine.json 是录好的步骤；--task 是每拍让 agent 自己判断的自由任务，二选一）',
      ), 2;
    }
    if (file && taskText) return printError('routine.json 和 --task 只能给一个：前者按录好的步骤回放，后者每拍让 agent 自己判断'), 2;
    // 定时任务里没人填表：参数必须在这一步定死，缺必填就拒建（见 addSchedule）。
    const flagParams = readParamFlags(parsed);
    if (flagParams.problems.length) return printError(flagParams.problems.join('；')), 2;
    if (taskText && Object.keys(flagParams.values).length) return printError('自由任务没有例程参数：别配 --set / --params'), 2;
    const cadence = schedule.parseCadence({
      every: parsed.flags.every,
      at: parsed.flags.at ?? parsed.flags.times,
      daily: parsed.flags.at !== undefined || parsed.flags.times !== undefined ? undefined : parsed.flags.daily,
      weekdays: parsed.flags.weekdays,
      days: parsed.flags.days,
    });
    if (!cadence.ok) return printError(cadence.error), 2;
    const added = schedule.addSchedule({
      routineFile: file,
      task: taskText,
      every: cadence.every,
      times: cadence.times,
      days: cadence.days,
      idleMin: parsed.flags.idle === undefined ? schedule.DEFAULT_IDLE_MIN : Number(parsed.flags.idle),
      name: parsed.flags.name,
      force: parsed.flags.force === true,
      params: flagParams.values,
      approvePolicy: parsed.flags.approvePolicy === undefined ? '' : String(parsed.flags.approvePolicy),
      maxFailures: parsed.flags.maxFailures === undefined ? schedule.DEFAULT_MAX_FAILURES : Number(parsed.flags.maxFailures),
      notifyMode: parsed.flags.notify === undefined ? 'toast' : String(parsed.flags.notify),
      notifyCmd: String(parsed.flags.notifyCmd ?? ''),
      notifyGapMin: parsed.flags.notifyGap === undefined ? 30 : Number(parsed.flags.notifyGap),
      catchup: parsed.flags.catchup === true,
    });
    if (!added.ok) return printError(added.error), 2;
    const { meta } = added;
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: true, ...meta, runsFile: schedule.runsFile() })}\n`);
    } else {
      const agentTask = schedule.kindOf(meta) === 'agent';
      process.stdout.write(`已登记定时${agentTask ? '任务' : '例程'}「${meta.name}」：${meta.label}（${meta.taskName}）\n`);
      if (agentTask) {
        process.stdout.write(`  任务：${oneLine(meta.task, 200)}\n`);
        process.stdout.write(
          `  无人值守：写操作按 --approve-policy ${meta.approvePolicy ?? 'deny'} 处置（${meta.approvePolicy ? '建任务时定死的' : '默认 deny：没人点头就不保存/不提交'}）\n`,
        );
      } else {
        process.stdout.write(`  例程：${meta.routinePath}\n`);
        const paramBits = Object.entries(meta.params ?? {}).filter(([, value]) => String(value) !== '');
        if (paramBits.length) process.stdout.write(`  参数：${paramBits.map(([key, value]) => `${key}=${value}`).join(' · ')}\n`);
      }
      process.stdout.write(`  空闲门槛：${meta.idleMin ? `≥${meta.idleMin} 分钟才跑` : '不检查（人可能在用机器）'}；开机后补：${meta.catchup === true ? '补一次（错过的拍，下次开机/登录补跑）' : '不补（默认）'}\n`);
      const notifyInfo = meta.notify ?? {};
      process.stdout.write(
        `  失败通知：${notifyInfo.mode === 'off' ? '不发（只记账）' : notifyInfo.mode === 'cmd' ? `跑命令（${notifyInfo.cmd}）` : '弹 Windows 通知'}，最短间隔 ${notifyInfo.gapMin ?? 30} 分钟；连续 ${meta.maxFailures ?? 3} 次没跑成自动暂停\n`,
      );
      process.stdout.write(`  运行记录：${schedule.runsFile()}\n`);
      process.stdout.write(`  先手动跑一次看它做对没有：seeact schedule run ${meta.name} · 停掉：seeact schedule rm ${meta.name}\n`);
    }
    return 0;
  }

  if (sub === 'list') {
    const list = schedule.listSchedules();
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: true, schedules: list, runsFile: schedule.runsFile() })}\n`);
      return 0;
    }
    if (!list.length) {
      process.stdout.write('还没有定时任务。加一条：seeact schedule add <routine.json> --daily 09:30（或 add --task "一句话的任务" --daily 09:30）\n');
      return 0;
    }
    for (const meta of list) {
      const alive = schedule.taskExists(meta.taskName) ? '在' : '计划任务不见了（重新 add --force）';
      const st = schedule.readRunState(meta.name);
      const flag = st.paused ? '【已暂停】' : st.nextStep ? `【下次从第 ${st.nextStep} 步续】` : '';
      process.stdout.write(`${meta.name}  ${meta.label}  ${meta.idleMin ? `空闲≥${meta.idleMin}分` : '不查空闲'}  ${alive}${flag ? `  ${flag}` : ''}\n`);
      if (schedule.kindOf(meta) === 'agent') process.stdout.write(`  任务：${oneLine(meta.task, 160)}\n`);
      else process.stdout.write(`  ${meta.routinePath}\n`);
      const paramBits = Object.entries(meta.params ?? {}).filter(([, value]) => String(value) !== '');
      if (paramBits.length) process.stdout.write(`  参数：${paramBits.map(([key, value]) => `${key}=${value}`).join(' · ')}\n`);
    }
    process.stdout.write(`运行记录：${schedule.runsFile()}（seeact schedule status 看最近几拍）\n`);
    return 0;
  }

  if (sub === 'rm' || sub === 'remove') {
    const name = String(rest[0] || '').trim();
    if (!name) return printError('用法：seeact schedule rm <名字>'), 2;
    const removed = schedule.removeSchedule(name);
    if (!removed.ok) return printError(removed.error), 2;
    if (json) process.stdout.write(`${JSON.stringify({ ok: true, name: removed.meta.name, taskRemoved: removed.taskRemoved })}\n`);
    else process.stdout.write(`已删除定时任务「${removed.meta.name}」${removed.taskRemoved ? '' : '（计划任务本来就不在了）'}\n`);
    return 0;
  }

  if (sub === 'run') {
    const name = String(rest[0] || '').trim();
    if (!name) return printError('用法：seeact schedule run <名字>'), 2;
    const run = schedule.runScheduleNow(name);
    if (run.error) return printError(run.error), 2;
    if (json) process.stdout.write(`${JSON.stringify({ ok: run.ok, status: run.status, name: run.meta.name })}\n`);
    return run.ok ? 0 : 1;
  }

  if (sub === 'pause') {
    const name = String(rest[0] || '').trim();
    if (!name) return printError('用法：seeact schedule pause <名字> [--reason 一句话]'), 2;
    const paused = schedule.pauseSchedule(name, String(parsed.flags.reason ?? '手动暂停'));
    if (!paused.ok) return printError(paused.error), 2;
    if (json) process.stdout.write(`${JSON.stringify({ ok: true, name: paused.meta.name, paused: true, state: paused.state })}\n`);
    else process.stdout.write(`已暂停定时任务「${paused.meta.name}」（计划任务还在，只是每拍跳过；seeact schedule resume ${paused.meta.name} 继续）\n`);
    return 0;
  }

  if (sub === 'resume') {
    const name = String(rest[0] || '').trim();
    if (!name) return printError('用法：seeact schedule resume <名字>'), 2;
    const resumed = schedule.resumeSchedule(name);
    if (!resumed.ok) return printError(resumed.error), 2;
    const from = resumed.state.nextStep;
    if (json) process.stdout.write(`${JSON.stringify({ ok: true, name: resumed.meta.name, paused: false, fromStep: from ?? null, state: resumed.state })}\n`);
    else {
      process.stdout.write(`已恢复定时任务「${resumed.meta.name}」${resumed.wasPaused ? '' : '（本来就没暂停）'}`);
      process.stdout.write(from ? `，下一拍从第 ${from} 步续跑（--fresh 从头）\n` : '，下一拍从头跑\n');
    }
    return 0;
  }

  if (sub === 'status') {
    const list = schedule.listSchedules();
    const runs = schedule.readRuns(Number(parsed.flags.limit) || 10);
    const states = Object.fromEntries(list.map((meta) => [meta.name, schedule.readRunState(meta.name)]));
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: true, schedules: list, states, runs, runsFile: schedule.runsFile() })}\n`);
      return 0;
    }
    process.stdout.write(`定时任务 ${list.length} 条 · ${schedule.runsFile()}\n`);
    for (const meta of list) {
      const st = states[meta.name];
      if (st?.paused) {
        process.stdout.write(`  ${meta.name}  已暂停：${st.pausedReason ?? ''}（seeact schedule resume ${meta.name} 继续）\n`);
      } else if (st?.nextStep) {
        process.stdout.write(`  ${meta.name}  下一拍从第 ${st.nextStep} 步续跑（--fresh 从头）\n`);
      }
    }
    if (!runs.length) {
      process.stdout.write('  还没有运行记录。\n');
      return 0;
    }
    for (const run of runs) {
      const when = String(run.at ?? '').replace('T', ' ').slice(0, 19);
      const label = run.ok
        ? '成功'
        : run.phase === 'idle'
          ? '跳过（人在用）'
          : run.phase === 'paused'
            ? '跳过（已暂停）'
            : run.phase === 'needs-human'
              ? '停下等人'
              : '失败';
      const step = run.step ? ` 第${run.step}步` : '';
      const text = String(run.text ?? '').slice(0, 80);
      process.stdout.write(`  ${when}  ${run.schedule ?? '-'}  ${label}${step}${text ? `  ${text}` : ''}\n`);
    }
    return 0;
  }

  return printError(`不认识的 schedule 子命令：${sub}（只有 add / list / rm / run / status / pause / resume）`), 2;
}


/**
 * `run`：独立 agent 入口（0.21.0）。
 * 和 see/act/browser 一样受授权管 —— 它会真的动鼠标键盘。
 */
async function runCommand(parsed) {
  const { readConfig, missingConfig } = await import('../src/agent/config.mjs');
  const { runAgent } = await import('../src/agent/loop.mjs');

  let task = parsed.positionals.slice(1).join(' ').trim();
  if (parsed.flags.file) {
    try {
      task = readFileSync(String(parsed.flags.file), 'utf8').trim();
    } catch (error) {
      process.stderr.write(`读不到任务文件 ${parsed.flags.file}：${error?.message ?? error}\n`);
      return 2;
    }
  }
  if (!task) {
    process.stderr.write('没给任务。例：AI见行 run "打开记事本，输入 hello，告诉我窗口标题"\n');
    return 2;
  }

  // 定时任务记账口（0.68.0）：`schedule add --task` 到点调用的就是这条命令。没有人看 stdout，
  // 所以每一拍都落 runs.jsonl、更新状态、该通知就通知 —— 与 `routine run` 共用同一份台账。
  const scheduleName = String(parsed.flags.schedule ?? '').trim();
  // 0.71.0：定时拍叫起来的这一轮，`schedule` 工具据此拒绝改登记表（只许看）—— 没有人能在旁边点确认。
  if (scheduleName) process.env.SEEACT_SCHEDULED = scheduleName;
  const runLog = String(parsed.flags.runLog ?? '').trim();
  const idleMin = parsed.flags.idle === undefined ? 0 : Number(parsed.flags.idle);
  const maxFailures = parsed.flags.maxFailures === undefined ? scheduleModule.DEFAULT_MAX_FAILURES : Number(parsed.flags.maxFailures);
  const notifyMode = String(parsed.flags.notify ?? 'toast').toLowerCase();
  const notifyCmd = String(parsed.flags.notifyCmd ?? '').trim();
  const notifyGapMin = parsed.flags.notifyGap === undefined ? 30 : Number(parsed.flags.notifyGap);
  const startedAt = Date.now();
  const taskLine = task.replace(/\s+/g, ' ').slice(0, 120);
  // 0.99.1：这一轮到底调了哪些工具 —— 只有真跑过才知道这条任务要不要解锁（不猜自然语言）。
  // 试跑与定时拍共用这份记录，所以界面点「试跑一次」之后标签就有了。
  const usedTools = new Map();
  const probeScreenNeed = () => judgeScreenNeed([...usedTools.keys()]);
  const logRun = (fields) => {
    if (!runLog) return;
    scheduleModule.appendRun({
      at: new Date().toISOString(),
      startAt: new Date(startedAt).toISOString(),
      kind: 'agent',
      schedule: scheduleName || null,
      task: taskLine,
      ms: Date.now() - startedAt,
      tools: [...usedTools.keys()],
      needsScreen: probeScreenNeed(),
      ...fields,
    });
  };
  // 只对登记过的定时任务做（手动跑一句 `run --run-log` 不惊动通知与暂停计数）。
  const notifyFailure = async (fields, outcome) => {
    if (!scheduleName || notifyMode === 'off') return null;
    const notify = await import('../src/skill/notify.mjs');
    const escalated = outcome?.pausedNow === true;
    const lastAlert = notify.lastAlertFor(scheduleName);
    if (!notify.shouldNotify({ lastAlert, minGapMin: notifyGapMin, escalated })) return null;
    const failedText = String(fields.text ?? '').slice(0, 500);
    const line = notify.alertLine({
      name: scheduleName,
      phase: escalated ? 'paused' : fields.phase,
      step: null,
      text: escalated ? `${failedText}；已暂停（连续 ${outcome?.state?.failures} 次没跑成）` : failedText,
      streak: outcome?.state?.failures,
    });
    const alertAt = new Date().toISOString();
    notify.appendAlert({
      at: alertAt,
      schedule: scheduleName,
      phase: fields.phase,
      step: null,
      exitCode: fields.exitCode,
      streak: outcome?.state?.failures ?? null,
      paused: escalated,
      text: failedText,
    });
    let delivery = { mode: 'off' };
    if (notifyMode === 'toast') delivery = { mode: 'toast', ...notify.toast('AI见行：定时任务没跑成', line) };
    else if (notifyMode === 'cmd') delivery = { mode: 'cmd', ...notify.runNotifyCmd(notifyCmd, notify.alertsFile()) };
    notify.updateLastAlertDelivery(alertAt, delivery);
    return { line, delivery };
  };
  // 这一轮跑完，把「要不要解锁」落到任务上（0.99.1）：只在真做过动作时才写（null 不覆盖旧结论）。
  const rememberScreenNeed = () => {
    if (!scheduleName) return null;
    const value = probeScreenNeed();
    if (value === null) return null;
    try {
      return scheduleModule.recordScreenProbe(scheduleName, { needsScreen: value, at: new Date().toISOString() });
    } catch {
      return null;  // 记不上不影响这一拍（别为了标签把任务判失败）
    }
  };
  const settle = async (fields) => {
    logRun(fields);
    if (!scheduleName) return null;
    const meta = scheduleModule.findSchedule(scheduleName) ?? { name: scheduleName };
    const outcome = scheduleModule.recordOutcome(meta, fields, { maxFailures });
    const probed = rememberScreenNeed();
    const notified = fields.ok === true || fields.skipped === true ? null : await notifyFailure(fields, outcome);
    return { outcome, notified, probed };
  };

  try {
    const license = requireLicense({ touch: true });
    if (license.state === 'trial' && Number(license.daysLeft) <= 3) {
      process.stderr.write(`[seeact] 试用还剩 ${license.daysLeft} 天（机器码 ${license.machine}）；到期后 AI见行会拒绝启动。\n`);
    }
  } catch (error) {
    logRun({ ok: false, phase: 'license', exitCode: error.exitCode ?? 4, text: String(error.message ?? error) });
    process.stderr.write(`${error.message}\n`);
    return error.exitCode ?? 4;
  }

  const config = readConfig();
  const missing = missingConfig(config);
  if (missing) {
    const text = `${missing} —— 先跑：AI见行 config set --api-key sk-xxxx（或者设环境变量 SEEACT_API_KEY）`;
    logRun({ ok: false, phase: 'config', exitCode: 2, text });
    process.stderr.write(`${missing} —— 先跑：AI见行 config set --api-key sk-xxxx\n（或者设环境变量 SEEACT_API_KEY）\n`);
    return 2;
  }

  // 定时那一拍：已暂停就跳过（exit 6）；人还在用这台机器就跳过（exit 3）—— 跟例程同一套闸。
  if (scheduleName) {
    const st = scheduleModule.readRunState(scheduleName);
    if (st.paused) {
      const text = `已暂停：${st.pausedReason ?? '连续失败到上限'}（seeact schedule resume ${scheduleName} 继续）`;
      logRun({ ok: false, phase: 'paused', skipped: true, exitCode: 6, text });
      if (parsed.json) process.stdout.write(`${JSON.stringify({ ok: false, phase: 'paused', skipped: true, exitCode: 6, text })}\n`);
      else process.stdout.write(`跳过这一拍：${text}\n`);
      return 6;
    }
  }
  let idleInfo = null;
  if (idleMin > 0) {
    const { idleReady, describeIdle } = await import('../src/core/idle.mjs');
    idleInfo = idleReady(idleMin);
    if (!idleInfo.ok) {
      const text = `${idleInfo.reason}（空闲门槛 ${idleMin} 分钟）`;
      logRun({ ok: false, phase: 'idle', skipped: true, exitCode: 3, idleMs: idleInfo.idleMs, text });
      if (parsed.json) process.stdout.write(`${JSON.stringify({ ok: false, phase: 'idle', skipped: true, exitCode: 3, idleMs: idleInfo.idleMs, text })}\n`);
      else process.stdout.write(`跳过这一拍：${describeIdle(idleInfo.idleMs)}，要求空闲 ≥${idleMin} 分钟。\n`);
      return 3;
    }
  }

  // 0.99.1：到点先问一句「桌面锁没锁」。锁着就别白跑 —— `see` 拿到的是锁屏、`act` 的点击被系统拒绝，
  // 跑下去只会把动作耗光、记一次失败、再往「连续失败自动暂停」上撞。
  // 只有任务自己**试跑验证过不需要解锁**（needsScreen === false）才免检；没试过的按「要解锁」保守处理。
  if (scheduleName) {
    const meta = scheduleModule.findSchedule(scheduleName);
    if (meta && meta.needsScreen !== false) {
      const lock = readDesktopLocked();
      if (lock.locked === true) {
        const text = '桌面已锁屏，这一拍没跑（解锁后会按计划补跑；不需要界面的任务可在详情里试跑一次，验证后不再被这道闸拦）';
        logRun({ ok: false, phase: 'locked', skipped: true, exitCode: 7, text });
        if (parsed.json) process.stdout.write(`${JSON.stringify({ ok: false, phase: 'locked', skipped: true, exitCode: 7, text })}\n`);
        else process.stdout.write(`跳过这一拍：${text}\n`);
        return 7;
      }
    }
  }

  const maxSteps = Number(parsed.flags.steps) || config.maxSteps;
  const controller = new AbortController();
  const onSigint = () => {
    process.stderr.write('\n[seeact] 收到中断，收尾中…\n');
    controller.abort();
  };
  process.once('SIGINT', onSigint);

  // 问人链路（0.24.0）：`run --ask` 在终端里问。
  // `config set --approvals on` 是**持久**口径（界面/终端都算），`--ask` 是这一条命令口径；
  // 两者都给「要问」时，跟 TTY：没有人在键盘前就**不硬等**（打印拦下来的那一步，exit 1）。
  const askWanted = parsed.flags.ask === true || config.approvals === true;
  const ask = askWanted && Boolean(process.stdin.isTTY);
  // 0.62.1：非 TTY（重定向 / 计划任务 / 子进程）时的自动处置，三态 deny | allow | allow:<kind,…>。
  // 以前没有第三态：非 TTY 时**连审批层都不装** —— 人明明写了 `--ask`，代码却静默全放行
  // （实测 `$null | SeeAct.exe run --ask --file …` 把 shell 命令执行了）。默认 deny。
  const { resolveApprovePolicy, decideApproval, denyReceipt } = await import('../src/core/approval-policy.mjs');
  const approvePolicy = resolveApprovePolicy(parsed.flags.approvePolicy ?? parsed.flags['approve-policy']);
  if (approvePolicy.invalid) {
    process.stderr.write(`[seeact] --approve-policy 不认识「${approvePolicy.invalid}」：只收 deny / allow / allow:<kind,kind>（按默认 deny 处理）。\n`);
  }
  // 教学模式（0.40.0）：`run --teach` 让它一步一停等你回话（口径与界面「分步教学」同一份 TEACH_GUIDE）。
  const teach = parsed.flags.teach === true;
  const { defaultSettings } = await import('../src/core/settings.mjs');
  const { createToolRunner } = await import('../src/agent/tools.mjs');
  // 审批层**只要开关开着就装配**（0.62.1）：装配了它，动作层才会回 needsApproval，
  // 非交互那一侧才有机会按策略处置；以前跟 `ask`（TTY）绑死，非 TTY 就绕过了整层。
  const runner = askWanted ? createToolRunner({ settings: defaultSettings({ approvals: true }) }) : undefined;

  // 教学模式（0.40.0）：CLI 也留一条会话记录 —— 教完这一遍能 `skill draft --from <id>` 直接存成场景。
  // 只记这一种模式的会话：日常 `run` 还是零落盘（不留痕、不占盘），别顺手改成全都记。
  let teachSession = null;
  let record = null;
  if (teach) {
    const { newSessionId, appendEvent, loadSession } = await import('../src/server/sessions.mjs');
    teachSession = newSessionId();
    const title = task.replace(/\s+/g, ' ').slice(0, 40);
    if (!loadSession(teachSession).title) appendEvent(teachSession, { type: 'title', title });
    appendEvent(teachSession, { type: 'user', content: task });
    record = (event) => {
      if (!teachSession) return;
      if (event.type === 'tool_call') appendEvent(teachSession, { type: 'tool_call', name: event.name, args: event.args, summary: event.summary });
      else if (event.type === 'tool_result') appendEvent(teachSession, { type: 'tool_result', name: event.name, ok: event.ok, text: event.text });
      else if (event.type === 'answer') appendEvent(teachSession, { type: 'assistant', content: event.content });
      else if (event.type === 'approval') appendEvent(teachSession, { type: 'approval', name: event.name, args: event.args, approval: event.approval, text: event.text });
      else if (event.type === 'handover') appendEvent(teachSession, { type: 'handover', name: event.name, handover: event.handover, text: event.text });
    };
  }

  process.stdout.write(`AI见行 · ${config.model} · 最多 ${maxSteps} 步${ask ? ' · 写操作先问你' : askWanted ? ` · 没有人在键盘前，写操作按 ${approvePolicy.text} 处置` : ''}\n任务：${task.replace(/\s+/g, ' ').slice(0, 120)}\n`);
  try {
    let messages;
    let result;
    let allowed = 0;
    let denied = 0;
    // 2026-12-09 效率量测：每次调模型的 token 逐轮记下来（`usage` 事件本来就发，只是以前没人收）。
    // 端到端慢在哪只有两个可能：次数（步数）× 每次多大（prompt）。以前只量了次数，没量过大小。
    const usageRows = [];
    // 非交互口径下的写操作账（0.62.1）：人不在场时，这是唯一能自证「它动过什么」的地方。
    const audit = [];
    // 每轮最多「问一次、续跑一次」；问超过 maxSteps 次一定是我们自己出了错，别再循环。
    for (let round = 0; round <= maxSteps; round += 1) {
      result = await runAgent({
        task,
        config,
        maxSteps,
        signal: controller.signal,
        runner,
        messages,
        teach,
        // 模型在调工具之前说的话（「状态：…」那一行就在这里）要打出来 ——
        // 以前这些只在教学模式里记进会话，终端里一个字都看不见（2026-11-21 实测：run 里状态行被吞）。
        onEvent: (event) => {
          record?.(event);
          // 2026-12-09：每次调模型的 token（输入 / 输出 / 缓存命中）—— 效率量测用，不改行为。
          if (event.type === 'usage' && event.turn) {
            usageRows.push({ step: event.step ?? null, ...event.turn });
          }
          // 0.99.1：记下这一轮调过哪些工具（名字够了，参数不必留）—— 试跑之后就靠它判「要不要解锁」。
          if (event.type === 'tool_call' && event.name) {
            usedTools.set(String(event.name), (usedTools.get(String(event.name)) ?? 0) + 1);
          }
          if (event.type === 'assistant' && String(event.content ?? '').trim()) {
            process.stdout.write(`\n${String(event.content).trim()}\n`);
          }
        },
      });
      // 停止（0.50.2）：Ctrl+C / 宿主喊停之后这一轮就到此为止 —— 说话要像人按了停，别像它自己跑砸了。
      if (result.stopped === true) {
        process.stderr.write('\n[seeact] 已停止：这一轮按你的意思停在这里（已经做过的操作不会撤回）。再跑一次就是新的一轮。\n');
        break;
      }
      // 交给人接手（0.29.0 · D）：密码框 / 验证码 —— 人自己去做那一步，回来按一下回车继续。
      if (result.pendingHandover) {
        if (!ask) {
          const why = String(result.pendingHandover.handover?.detail || result.pendingHandover.handover?.reason || '');
          const settled = await settle({ ok: false, phase: 'needs-human', exitCode: 5, text: `这一步要你接手：${why}` });
          process.stderr.write(`\n[seeact] 这一步要你接手（${why}）：\n${result.answer}\n`);
          process.stderr.write('在终端里跑就加 --ask；或在界面里点「我弄好了」。\n');
          if (settled?.outcome?.pausedNow) {
            process.stderr.write(`连续 ${settled.outcome.state.failures} 次没跑成，已自动暂停（seeact schedule resume ${scheduleName} 继续）。\n`);
          }
          return scheduleName ? 5 : 1;
        }
        const done = await askHandover(result.pendingHandover);
        if (done === null) {
          process.stderr.write('\n[seeact] 没等到你（输入被关了），这一步先停在这里。\n');
          return 1;
        }
        messages = [
          ...result.messages,
          {
            role: 'tool',
            tool_call_id: result.pendingHandover.toolCallId,
            content: done
              ? '人已经接手把那一步做完了（他自己在目标程序里操作过）。**别重复刚才那一步**：从下一步继续；要确认结果先 see 看一眼再动手。'
              : '人放弃了这个任务：不要再动手，把已经做完的部分总结成一句话告诉我，然后停。',
          },
        ];
        if (!done) break;
        continue;
      }
      if (!result.pendingApproval) {
        if (!teach) break;
        // 教学模式（0.40.0）：它一步做完会停下来（没有更多调用）。这里把「下一步 / 纠正」读进来，
        // 接在同一条对话里继续 —— 教完按 q，最后给出存成技能的命令。
        process.stdout.write(`\n${result.answer}\n`);
        const next = await askNextStep();
        if (!next) break;
        if (teachSession) {
          const { appendEvent } = await import('../src/server/sessions.mjs');
          appendEvent(teachSession, { type: 'user', content: next });
        }
        messages = [...result.messages, { role: 'user', content: next }];
        continue;
      }
      if (!ask) {
        // 0.62.1：没有人在键盘前 —— 按 --approve-policy 自动处置（默认 deny）。
        // 以前这里 return 1，但那时 runner 没装、needsApproval 根本回不出来，所以这段是死代码：
        // 实际走的是「审批层不存在 → 动作直接执行」。现在两条路都通了：能处置、也能记账。
        const cut = decideApproval(approvePolicy, result.pendingApproval);
        const label = result.pendingApproval.approval?.label || result.pendingApproval.approval?.kind || '写操作';
        audit.push({
          kind: String(result.pendingApproval.approval?.kind ?? ''),
          label,
          name: result.pendingApproval.name,
          allowed: cut.allowed,
          why: cut.why,
        });
        process.stdout.write(`\n[seeact] ${cut.why}\n`);
        if (!cut.allowed) {
          denied += 1;
          messages = [
            ...result.messages,
            {
              role: 'tool',
              tool_call_id: result.pendingApproval.toolCallId,
              content: denyReceipt(cut.why),
            },
          ];
          continue;
        }
        allowed += 1;
        const out = await runner.run(result.pendingApproval.name, result.pendingApproval.args, { approved: true });
        messages = [
          ...result.messages,
          {
            role: 'tool',
            tool_call_id: result.pendingApproval.toolCallId,
            content: `${out.text}\n（0.62.1 审批：没有人放行，按 --approve-policy ${approvePolicy.text} 自动执行的）`,
          },
        ];
        continue;
      }
      const decision = await askApprove(result.pendingApproval);
      if (decision === null) {
        process.stderr.write('\n[seeact] 没等到确认（输入被关了），这一步没有执行。\n');
        return 1;
      }
      let receipt;
      if (decision) {
        allowed += 1;
        const out = await runner.run(result.pendingApproval.name, result.pendingApproval.args, { approved: true });
        receipt = `${out.text}\n（0.24.0 审批：这一步是你确认后才执行的）`;
      } else {
        denied += 1;
        receipt = '用户拒绝了这一步，**没有执行**。别重试同一个调用，先问人想怎么改。';
      }
      messages = [
        ...result.messages,
        { role: 'tool', tool_call_id: result.pendingApproval.toolCallId, content: receipt },
      ];
    }
    // 定时那一拍的结果（0.68.0）：成功清计数；失败 / 停下等人计一次，到顶自动暂停，按 mode 通知。
    // 被喊停（Esc / Ctrl+C / 宿主收轮）不算这一拍没跑成 —— 跟「人在用跳过这一拍」同一个口径，不动失败计数。
    const stopped = result.stopped === true;
    const settled = await settle({
      ok: result.ok === true,
      phase: stopped ? 'stopped' : result.ok === true ? 'done' : 'error',
      skipped: stopped,
      exitCode: result.ok === true ? 0 : 1,
      idleMs: idleInfo?.idleMs ?? null,
      text: result.ok === true ? '' : String(result.answer ?? '').replace(/\s+/g, ' ').slice(0, 500),
    });
    // 0.62.1：没有人在键盘前时，把「哪些写操作被自动放行/拒绝」摊出来。
    // 人不在场，这份清单就是唯一的账 —— 以前只有一句「完成（N 步）」，看不出它动过什么。
    if (!ask && audit.length && !parsed.json) {
      process.stdout.write(`\n没人在键盘前，写操作按 ${approvePolicy.text} 处置：\n${
        audit.map((item, i) => `  ${i + 1}. ${item.allowed ? '放行' : '拒绝'} · ${item.label}${item.name ? ` · ${item.name}` : ''}`).join('\n')}\n`);
    }
    if (settled?.outcome?.pausedNow) {
      process.stdout.write(`\n连续 ${settled.outcome.state.failures} 次没跑成，已自动暂停（seeact schedule resume ${scheduleName} 继续）。\n`);
    }
    if (settled?.notified) {
      process.stdout.write(`已通知：${settled.notified.line}\n`);
      if (settled.notified.delivery?.ok === false) {
        process.stdout.write(`通知没发出去（${settled.notified.delivery.mode}）：${settled.notified.delivery.error}\n`);
      }
    }
    if (parsed.json) {
      // 2026-12-09：把 token 账随结果一起交出去（字段都是现成的，只是以前丢了）。
      const tokenSum = usageRows.reduce((acc, row) => ({
        input: acc.input + (row.input || 0),
        output: acc.output + (row.output || 0),
        cacheHit: acc.cacheHit + (row.cacheHit || 0),
        cacheMiss: acc.cacheMiss + (row.cacheMiss || 0),
      }), { input: 0, output: 0, cacheHit: 0, cacheMiss: 0 });
      const usage = usageRows.length ? { ...tokenSum, calls: usageRows.length, perCall: usageRows } : null;
      process.stdout.write(`${JSON.stringify({ ok: result.ok, stopped: result.stopped === true, answer: result.answer, steps: result.steps, toolCalls: result.toolCalls, usage, allowed, denied, state: settled?.outcome?.state ?? null, notified: settled?.notified ?? null, approvals: askWanted ? { policy: ask ? 'ask' : approvePolicy.text, audit } : null })}\n`);
    } else {
      process.stdout.write(`\n${stopped ? '已停止' : result.ok ? '完成' : '没完成'}（${result.steps} 步 · ${result.toolCalls} 次动作${allowed ? ` · 你放行 ${allowed} 次` : ''}${denied ? ` · 你拒绝 ${denied} 次` : ''}）\n${result.answer}\n`);
    }
    if (teach && !parsed.json && teachSession) {
      process.stdout.write(`\n这一遍记在会话 ${teachSession} 里。存成场景技能（下次说触发词就直接来）：\n`
        + `  seeact skill draft --from ${teachSession} --channel act\n`);
    }
    exitTrace('run：结果已打印，准备返回');
    return result.ok ? 0 : 1;
  } catch (error) {
    await settle({ ok: false, phase: 'error', exitCode: 1, text: String(error?.message ?? error).slice(0, 500) }).catch(() => {});
    process.stderr.write(`AI见行出错：${error?.message ?? error}\n`);
    return 1;
  } finally {
    process.off('SIGINT', onSigint);
    exitTrace('finally：开始 dispose');
    const t0 = Date.now();
    await runner?.dispose?.().catch(() => {});
    exitTrace(`finally：dispose 完成（${Date.now() - t0} ms）`);
  }
}

/**
 * 教学模式（0.40.0）里读「下一步 / 纠正」。
 *   回车（空）= 这步对了，继续下一步；`q` / `结束` = 教完了；其它文字 = 当成纠正发回给模型。
 * 没有人在键盘前（stdin 不是 TTY）就返回空串 = 到这里停，别硬等。
 */
async function askNextStep() {
  if (!process.stdin.isTTY) return '';
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise((resolve) => {
      rl.once('close', () => resolve(''));
      rl.question('回车=这步对了继续 · 直接说纠正/下一步 · q=教完了：', resolve);
    });
    const raw = String(answer).trim();
    if (!raw) return '对，这一步对了，继续下一步。';
    if (/^(q|quit|exit|结束|完了|好了)$/i.test(raw)) return '';
    return raw;
  } finally {
    rl.close();
  }
}

/**
 * 终端里问一句「做不做这一步」（0.24.0 问人链路 · CLI 侧）。
 * 默认拒绝：直接回车 / 乱输入 / stdin 关了，都不动手。
 * @returns {Promise<boolean|null>} true=允许，false=拒绝，null=问不到人
 */
async function askApprove(pending) {
  const { createInterface } = await import('node:readline');
  const approval = pending.approval ?? {};
  process.stdout.write('\n──────────────────────────────────────\n');
  process.stdout.write(`要你点头：${approval.label || '写操作'}\n`);
  if (approval.reason) process.stdout.write(`原因：${approval.reason}\n`);
  process.stdout.write(`动作：${pending.name} ${JSON.stringify(approval.args ?? pending.args ?? {})}\n`);
  process.stdout.write('──────────────────────────────────────\n');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise((resolve) => {
      rl.once('close', () => resolve(''));
      rl.question('执行这一步吗？[y/N] ', resolve);
    });
    return /^(y|yes|是|对)$/i.test(String(answer).trim());
  } finally {
    rl.close();
  }
}

/**
 * 终端里请人接手一步（0.29.0 · D，密码框 / 验证码 / 扫码）。
 * 和 askApprove 的区别：这里**不问「做不做」**，只问「你弄好了吗」——
 * 动手的人是人，AI见行不替你做、也拿不到你输的东西。
 * @returns {Promise<boolean|null>} true=弄好了，false=放弃，null=问不到人
 */
async function askHandover(pending) {
  const { createInterface } = await import('node:readline');
  const handover = pending.handover ?? {};
  process.stdout.write('\n──────────────────────────────────────\n');
  process.stdout.write(`要你接手：${handover.control || handover.reason || '这一步只有人能过'}\n`);
  if (handover.detail) process.stdout.write(`为什么：${handover.detail}\n`);
  process.stdout.write('请自己在那扇窗口里把这一步做完（密码 / 验证码 AI见行不会看、不会记）。\n');
  process.stdout.write('──────────────────────────────────────\n');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise((resolve) => {
      rl.once('close', () => resolve(''));
      rl.question('弄好了就回车，输入 n 表示放弃这个任务：', resolve);
    });
    return !/^(n|no|否|放弃|不做了)$/i.test(String(answer).trim());
  } finally {
    rl.close();
  }
}

/**
 * `teach`：演示录制（0.41.0 · A）—— 「你在里面自己操作一遍，它在旁边看」。
 *
 * 与 `run --teach`（0.40.0 教学模式）的分工：那边是你指挥、它动手；这边是**你动手、它只看**。
 * 所以这条命令一次都不派发输入（只读 `focused_element` 采样），也就没有「它抢鼠标」的风险。
 *
 * 出口只有两条，都不自作主张：
 *   · 默认：打印推出来的步骤草稿 + 「没抄到」清单，**不落盘**；
 *   · `--save 名字`：人才决定存 —— 存成场景（scene.md + routine.json），下次说触发词就能回放。
 * `--samples` 是给「复盘 / 调规则」用的：拿一份采样文件重新推一遍，不碰鼠标。
 */
async function teachCommand(parsed) {
  const { deriveSteps, buildRoutine, summarizeSteps, recordTeach, DEFAULT_MS, SAMPLE_MS } = await import('../src/teach.mjs');
  const { saveScene, sceneNameOk, parseTriggers, scenesDir } = await import('../src/scenes.mjs');
  const { renderSkillMarkdown } = await import('../src/skill/routine.mjs');
  const { readConfig } = await import('../src/agent/config.mjs');
  // 默认时长跟设置走（0.49.0）：agent.json 的 recordSeconds（设置 → 运行参数「录屏教学时长」），
  // 读不到才退回 DEFAULT_MS。--seconds 仍是这次的临时覆盖；0.96.1 起不再夹到 600 秒。
  const configuredSec = Number(readConfig().recordSeconds) || DEFAULT_MS / 1000;
  const seconds = parsed.flags.seconds === undefined ? configuredSec : Number(parsed.flags.seconds);
  const everyMs = parsed.flags.every === undefined ? SAMPLE_MS : Number(parsed.flags.every);
  const samplesFile = String(parsed.flags.samples || '').trim();
  const writeSamples = String(parsed.flags.writeSamples || '').trim();
  const saveName = String(parsed.flags.save || '').trim();
  const title = String(parsed.flags.title || '').trim();
  const description = String(parsed.flags.desc || '').trim();
  const triggers = parseTriggers(parsed.flags.triggers);

  let samples = [];
  let stopReason = '';
  if (samplesFile) {
    if (!existsSync(samplesFile)) {
      process.stderr.write(`找不到采样文件：${samplesFile}\n`);
      return 2;
    }
    try {
      const raw = JSON.parse(readFileSync(samplesFile, 'utf8'));
      samples = Array.isArray(raw) ? raw : Array.isArray(raw.samples) ? raw.samples : [];
    } catch (error) {
      process.stderr.write(`采样文件读不了（要 JSON 数组或 {"samples":[...]}）：${error?.message ?? error}\n`);
      return 2;
    }
    if (!samples.length) {
      process.stderr.write(`${samplesFile} 里没有采样（空数组）\n`);
      return 2;
    }
    stopReason = 'file';
  } else {
    let license = null;
    try {
      license = requireLicense({ touch: true });
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      return error.exitCode ?? 4;
    }
    if (license.state === 'trial' && Number(license.daysLeft) <= 3) {
      process.stderr.write(`[seeact] 试用还剩 ${license.daysLeft} 天；到期后 AI见行会拒绝启动。\n`);
    }
    const total = Math.max(Number.isFinite(seconds) ? seconds : DEFAULT_MS / 1000, 1);
    if (!parsed.json) {
      process.stdout.write(`AI见行 · 演示录制 ${total} 秒 —— 现在照你平常那样操作，它只在旁边看（不点、不抢前台）\n`);
      process.stdout.write('  不用找 AI见行的窗口：你在哪个程序里做，它就记哪个程序。Ctrl+C 提前结束。\n\n');
    }
    const { createEngine } = await import('../src/engine/uia.mjs');
    const engine = createEngine({});
    let interrupted = false;
    const onSigint = () => { interrupted = true; };
    process.once('SIGINT', onSigint);
    let lastHint = '';
    try {
      const recorded = await recordTeach({
        sample: () => engine.focusedElement(),
        // 真有点击时才补一次 hit-test：名字要从「光标底下那个控件」来，不能只看焦点
        hitTest: async ({ x, y }) => {
          const hit = await engine.elementAt({ x, y });
          return hit?.element ?? null;
        },
        // D5b：UIA 认不出名字的那一下，补一张窗口图，把光标位置换算成「图内坐标」——
        // 换算公式与 src\skill\routine.mjs 的 mapStepPoint 是同一套（屏幕 = bounds + 图内/scale）。
        capture: async ({ x, y }) => {
          const shot = await engine.screenshot({ maxWidth: 1280 });
          const bounds = shot?.bounds;
          const scale = Number(shot?.imageScale) || 1;
          if (!bounds || !(Number(bounds.w) > 0) || !(Number(shot?.width) > 0)) return null;
          const px = Math.round((x - Number(bounds.x)) * scale);
          const py = Math.round((y - Number(bounds.y)) * scale);
          if (px < 0 || py < 0 || px > Number(shot.width) || py > Number(shot.height)) return null;
          return { x: px, y: py, width: Number(shot.width), height: Number(shot.height) };
        },
        ms: total * 1000,
        everyMs,
        shouldStop: () => interrupted,
        onTick: parsed.json ? null : (tick) => {
          const hint = `${tick.hint}`;
          if (hint !== lastHint) {
            lastHint = hint;
            process.stdout.write(`  ${(tick.elapsedMs / 1000).toFixed(1)}s · ${hint}\n`);
          }
        },
      });
      samples = recorded.samples;
      stopReason = recorded.stopReason;
      for (const message of recorded.errors) process.stderr.write(`  ⚠ ${message}\n`);
    } finally {
      process.removeListener('SIGINT', onSigint);
      try { await engine.dispose?.(); } catch { /* 收尾失败不影响已经采到的样本 */ }
    }
    if (writeSamples) {
      try {
        writeFileSync(writeSamples, `${JSON.stringify({ recordedAt: new Date().toISOString(), samples }, null, 2)}\n`, 'utf8');
        if (!parsed.json) process.stdout.write(`原始采样：${writeSamples}（${samples.length} 拍）\n`);
      } catch (error) {
        process.stderr.write(`采样没能落盘（${writeSamples}）：${error?.message ?? error}\n`);
      }
    }
  }

  const derived = deriveSteps(samples);
  let saved = null;
  if (saveName) {
    if (!sceneNameOk(saveName)) {
      process.stderr.write(`--save 的名字只能用小写字母/数字/点/下划线且以字母开头（例：erp-order-entry），读到 ${JSON.stringify(saveName)}\n`);
      return 2;
    }
    if (!derived.steps.length) {
      process.stderr.write('这一遍一步都没抄到，存了也是空壳 —— 不存。先确认录制时真的在目标程序里点了/打了字。\n');
      return 1;
    }
    const routine = buildRoutine({
      name: saveName,
      title: title || saveName,
      steps: derived.steps,
      windows: derived.windows,
    });
    const markdown = `${renderSkillMarkdown(routine)}${derived.notes.length ? `\n## 录制时没抄到的（存之前自己补）\n\n${derived.notes.map((note) => `- ${note}`).join('\n')}\n` : ''}`;
    const written = saveScene({
      routine,
      markdown,
      name: saveName,
      title: title || saveName,
      description: description || `演示录制：在「${derived.windows[0] || '桌面'}」里照做的 ${derived.steps.length} 步（0.41.0）。`,
      triggers,
      dir: scenesDir(),
    });
    saved = { ...written, routine };
  }

  if (parsed.json) {
    process.stdout.write(`${JSON.stringify({
      ok: true,
      stopReason,
      samples: samples.length,
      steps: derived.steps,
      notes: derived.notes,
      windows: derived.windows,
      truncated: derived.truncated,
      saved: saved ? { dir: saved.dir, sceneFile: saved.sceneFile, routineFile: saved.routineFile, name: saved.name, steps: saved.steps } : null,
    })}\n`);
    return 0;
  }

  process.stdout.write(`\n抄到 ${derived.steps.length} 步（采了 ${samples.length} 拍，${stopReason === 'time' ? '录满' : stopReason === 'stopped' ? '手动停' : stopReason === 'error' ? '采样出错提前停' : '来自文件'}）\n`);
  for (const step of derived.steps) {
    const where = step.target?.name || step.target?.windowTitle || '';
    const text = typeof step.args?.text === 'string' ? ` ← ${step.args.text.length > 30 ? `${step.args.text.slice(0, 30)}…` : step.args.text}` : '';
    process.stdout.write(`  ${String(step.n).padStart(2, ' ')}. ${step.action}${where ? ` → 「${where}」` : ''}${text}${step.manual ? '（要人做）' : ''}\n`);
  }
  const summary = summarizeSteps(derived);
  process.stdout.write(`\n${summary}\n`);
  if (saved) {
    process.stdout.write(`\n已存成场景「${saved.name}」（${saved.steps} 步）：\n  ${saved.sceneFile}\n  ${saved.routineFile}\n`);
    process.stdout.write(`回放：seeact routine run "${saved.routineFile}" --dry-run（先演练一遍），去掉 --dry-run 才真动。\n`);
  } else if (derived.steps.length) {
    process.stdout.write('\n这是草稿，没存。看清楚了就加 --save 名字 --triggers 触发词,第二个 存成场景技能；\n');
    process.stdout.write('要改规则/复盘就加 --write-samples 拍.json 把原始采样留下，再用 --samples 拍.json 重推。\n');
  }
  return derived.steps.length ? 0 : 1;
}

/**
 * `scenes`：场景生命周期（2026-11-26）—— 草稿 / 正式 / 归档，以及**人手指定沉淀**。
 *
 * 自动规则：草稿 5 天没用到删掉、5 天内用到沉淀、正式 1 年没用到归档、归档同名/同触发词再出现直接激活。
 * 人不用记天数：`promote` 直接把草稿收成正式，`archive` / `restore` 手动起落。
 */
async function scenesCommand(parsed) {
  const [sub, name] = parsed.positionals.slice(1);
  const { listScenes, parseArchiveOrigins, sceneNameOk, scenesDir, setSceneStatus, sweepScenes } = await import('../src/scenes.mjs');
  const label = { draft: '草稿', active: '正式', archived: '归档' };
  const originLabel = { auto: '会话沉淀', manual: '会话技能', kb: '知识包' };
  if (!sub || sub === 'list') {
    const rows = listScenes();
    if (parsed.json === true) {
      process.stdout.write(`${JSON.stringify({ ok: true, dir: scenesDir(), scenes: rows })}\n`);
      return 0;
    }
    if (!rows.length) {
      process.stdout.write(`还没有场景技能（${scenesDir()} 是空的）。\n教一遍：seeact teach，或在界面里「存成技能」。\n`);
      return 0;
    }
    for (const row of rows) {
      process.stdout.write(`  ${label[row.status] ?? row.status}  [${originLabel[row.origin] ?? row.origin}]  ${row.name}  ${row.title || ''}\n`);
    }
    process.stdout.write(`\n共 ${rows.length} 条 · ${scenesDir()}\n`);
    return 0;
  }
  if (sub === 'sweep') {
    // `--include`：1 年归档管哪些来源。默认 auto,manual,kb（用户口径：默认参与）；
    // 想只归档会话沉淀那份就 `--include auto`。5 天草稿规则不受它影响（永远只管 auto）。
    const include = parseArchiveOrigins(parsed.flags.include);
    const result = sweepScenes(scenesDir(), new Date(), { archiveOrigins: include });
    if (parsed.json === true) {
      process.stdout.write(`${JSON.stringify({ ok: true, archiveOrigins: include, ...result })}\n`);
      return 0;
    }
    process.stdout.write(`清了一轮：删掉 ${result.removed.length} 条草稿${result.removed.length ? `（${result.removed.join(' / ')}）` : ''}，`
      + `归档 ${result.archived.length} 条${result.archived.length ? `（${result.archived.join(' / ')}）` : ''}`
      + `；1 年归档看的是 ${include.map((item) => originLabel[item] || item).join(' / ')}。\n`);
    return 0;
  }
  const status = { promote: 'active', archive: 'archived', restore: 'active', draft: 'draft' }[sub];
  if (!status) {
    process.stderr.write('scenes 的动作只有 list / promote / archive / restore / draft / sweep。\n');
    return 2;
  }
  const target = String(name || '').trim();
  if (!sceneNameOk(target)) {
    process.stderr.write(`scenes ${sub} 要一个场景名。例：seeact scenes ${sub} kingdee-order-entry\n`);
    return 2;
  }
  let result;
  try {
    result = setSceneStatus(target, status);
  } catch (error) {
    process.stderr.write(`${error?.message || error}\n`);
    return 2;
  }
  if (!result) {
    process.stderr.write(`没有这个场景：${target}（先在 scenes list 里看一眼准确名字）\n`);
    return 1;
  }
  process.stdout.write(`✓ ${result.folder} → ${label[result.status] ?? result.status}\n`);
  return 0;
}

/**
 * `kb`：知识包（0.43.0）—— 开发侧打包、客户机「装 / 更新」。
 *
 * 口径（与 docs\CONTRACT.md §5.63 同一份）：
 *   ① `kb import` 先全量校验再落盘，一条不合就整包不收（宁可装不上，不装半个）；
 *   ② 同名场景先备份到 `scenes\.backup\`，再覆盖 —— 人自己改过的东西能找回来；
 *   ③ 只读的 `list` / `inbox` 不写盘；`pack` 是开发侧把包目录打 zip。
 */
async function kbCommand(parsed) {
  const {
    importPackage, inboxDir, KbError, listInbox, listInstalled, packPackage, removeInstalled,
  } = await import('../src/kb/pack.mjs');
  const { scenesDir } = await import('../src/scenes.mjs');
  const sub = String(parsed.positionals[1] || 'list').toLowerCase();
  // 系统预置（0.63.0）：随包 `preset\知识包\*.zip` 首跑装一次，同版本不再动、人删了不复活。
  // 放在 kb 命令这一层：真跑 `kb list` 的人一定看得到它；装不上只提示一句，不拦命令。
  // 走 **stderr**：`kb list --json` 的 stdout 是给机器读的（知识工坊/脚本都在解它），
  // 往里掺一句中文提示会让 JSON.parse 直接炸 —— 实测踩过一次（test-kb I 段红）。
  try {
    const { seedPresetPackages, describeSeed } = await import('../src/kb/preset.mjs');
    const seeded = seedPresetPackages();
    const line = describeSeed(seeded);
    if (line) process.stderr.write(`预置知识包：${line}\n`);
  } catch (error) {
    process.stderr.write(`预置知识包没装上：${error?.message ?? error}\n`);
  }
  const fail = (message, code = 1) => {
    process.stderr.write(`${message}\n`);
    return code;
  };

  if (sub === 'list' || sub === 'inbox') {
    const rows = sub === 'list' ? listInstalled() : listInbox();
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, dir: sub === 'list' ? scenesDir() : inboxDir(), rows })}\n`);
      return 0;
    }
    if (sub === 'list') {
      if (!rows.length) {
        process.stdout.write(`还没有场景技能（${scenesDir()} 是空的）。\n装个知识包：seeact kb import <zip>，或在界面「设置 → 场景技能 → 导入知识包」。\n`);
        return 0;
      }
      const managed = rows.filter((row) => row.managed).length;
      process.stdout.write(`已装 ${rows.length} 个场景（知识包 ${managed} 个 / 自己存的 ${rows.length - managed} 个）：\n\n`);
      for (const row of rows) {
        const from = row.managed ? `来自 ${row.pkg} ${row.version}` : '自己存的';
        const steps = row.steps ? ` · ${row.steps} 步` : '';
        const triggers = row.triggers.length ? ` · 触发：${row.triggers.join(' / ')}` : '';
        const off = row.enabled === false ? ' · 已停用（不进系统提示，界面里点「启用」就回来）' : '';
        // 0.79.0：加密包在别的机器上解不开 —— 别让人以为「正文就是这么短」
        const sec = row.locked
          ? ' · 本机未解锁（这包是在别的机器上装的：换回那台，或重装同一份包）'
          : (row.enc && row.enc !== 'none' ? ' · 已加密' : '');
        const sig = row.signed ? ' · 已签名' : '';
        process.stdout.write(`  ${row.folder}\n    ${row.name}${steps} · ${from}${triggers}${off}${sec}${sig}\n    ${row.description}\n`);
        if (row.source.length) process.stdout.write(`    出处：${row.source.slice(0, 3).join(' / ')}\n`);
      }
      return 0;
    }
    if (!rows.length) {
      process.stdout.write(`收件箱是空的：${inboxDir()}\n把收到的知识包 zip 放进这个文件夹，再跑 seeact kb inbox 或点界面「导入知识包」。\n`);
      return 0;
    }
    process.stdout.write(`收件箱 ${inboxDir()}：\n\n`);
    for (const row of rows) {
      const size = row.size ? `${Math.round(row.size / 1024)} KB` : '大小不明';
      if (row.ok) {
        const marks = [row.encrypted ? '加密' : '', row.signed ? '已签名' : '未签名'].filter(Boolean).join(' · ');
        process.stdout.write(`  ✓ ${row.name}（${size}）→ ${row.pkg} ${row.version} · ${row.scenes} 个场景 · ${marks}\n      ${row.title}\n`);
        if (row.warning) process.stdout.write(`      ⚠ ${row.warning}\n`);
      } else {
        process.stdout.write(`  ✗ ${row.name}（${size}）装不了：${row.error.split('\n')[0]}\n`);
      }
    }
    process.stdout.write('\n装：seeact kb import "<zip 路径>"；只看不装加 --dry-run。\n');
    return 0;
  }

  if (sub === 'import') {
    const source = String(parsed.positionals[2] || parsed.flags.from || '').trim();
    if (!source) return fail('用法：seeact kb import <zip 路径 | 包目录> [--dry-run] [--force] [--json]', 2);
    try {
      const result = importPackage({
        source,
        dir: scenesDir(),
        dryRun: parsed.flags['dry-run'] === true || parsed.flags.dryRun === true,
        force: parsed.flags.force === true,
        requireSigned: parsed.flags['require-signed'] === true || parsed.flags.requireSigned === true,
        currentVersion: VERSION,
      });
      if (parsed.json) {
        process.stdout.write(`${JSON.stringify(result)}\n`);
        return 0;
      }
      const tag = result.dryRun ? '（演练，没装）' : '';
      process.stdout.write(`知识包：${result.package.title}（${result.package.name} ${result.package.version}）${tag}\n`);
      for (const item of result.installed) {
        process.stdout.write(`  ${item.replaced ? '↻' : '+'} ${item.folder} · ${item.name}${item.steps ? ` · ${item.steps} 步` : ''}\n`);
      }
      if (result.replaced.length) {
        process.stdout.write(`  替换了 ${result.replaced.length} 个同名场景；旧的一整份在 ${result.backupDir}\n`);
      }
      for (const warning of result.warnings) process.stdout.write(`  ⚠ ${warning}\n`);
      if (!result.dryRun) {
        process.stdout.write('已生效：下次说触发词它就会照这份做。删除：seeact kb rm <场景目录名>\n');
      }
      return 0;
    } catch (error) {
      if (error instanceof KbError) return fail(`知识包装不上：${error.message}`, error.code === 'KB_VERSION' ? 3 : 1);
      throw error;
    }
  }

  // 打包（0.79.0）—— 客户自己改过的包 / 从别处拿到的明文包，都能在这里重打一份加密签名版。
  // 日常发版不需要它（`tools\build-sealed.mjs` 会用同一套函数现打预置包），它主要是给人手动用的。
  if (sub === 'pack') {
    const from = String(parsed.positionals[2] || parsed.flags.from || '').trim();
    if (!from) return fail('用法：seeact kb pack <包目录 | zip> [--encrypt] [--sign] [--out <zip>] [--key <pem>] [--min-seeact 0.79.0] [--json]', 2);
    const keyFile = String(parsed.flags.key || '').trim();
    if (keyFile && !existsSync(keyFile)) return fail(`找不到私钥：${keyFile}`, 2);
    const to = String(parsed.out || parsed.flags.out || parsed.flags.to || '').trim()
      || join(inboxDir(), `${basename(from).replace(/\.zip$/i, '')}${parsed.flags.encrypt ? '-enc' : ''}.zip`);
    try {
      const result = packPackage({
        from,
        to,
        encrypt: parsed.flags.encrypt === true,
        sign: parsed.flags.sign === true,
        privateKeyPem: keyFile ? readFileSync(keyFile, 'utf8') : '',
        minSeeAct: String(parsed.flags.minSeeact || parsed.flags['min-seeact'] || parsed.flags.minSeeAct || ''),
      });
      if (parsed.json) {
        process.stdout.write(`${JSON.stringify(result)}\n`);
        return 0;
      }
      const marks = [result.encrypted ? '正文已加密' : '正文明文', result.signed ? '已签名' : '未签名'].join(' · ');
      process.stdout.write(`打好：${result.file}\n  ${result.package.title}（${result.package.name} ${result.package.version}）· ${result.scenes} 个场景 · ${marks} · ${Math.round(result.bytes / 1024)} KB\n`);
      process.stdout.write(`装：seeact kb import "${result.file}"\n`);
      return 0;
    } catch (error) {
      if (error instanceof KbError) return fail(`打不了包：${error.message}`, 1);
      throw error;
    }
  }

  if (sub === 'rm') {
    const folder = String(parsed.positionals[2] || parsed.flags.name || '').trim();
    if (!folder) return fail('用法：seeact kb rm <场景目录名>（先 seeact kb list 看名字）', 2);
    try {
      const result = removeInstalled(folder, scenesDir());
      if (parsed.json) {
        process.stdout.write(`${JSON.stringify(result)}\n`);
        return 0;
      }
      if (!result.removed) {
        process.stdout.write(`没有这个场景：${folder}\n`);
        return 1;
      }
      process.stdout.write(result.backup
        ? `已删除 ${folder}；旧的一整份备份在 ${result.backup}\n`
        : `已删除 ${folder}（人自己存的场景不留备份）\n`);
      return 0;
    } catch (error) {
      if (error instanceof KbError) return fail(error.message, 2);
      throw error;
    }
  }

  return fail(`不认识的 kb 子命令：${sub}（只有 list / import / rm / inbox）`, 2);
}

/**
 * `ui`：AI见行自己的图形界面（0.22.0）。
 * 双击 exe / 不带参数就进这里：本地起服务 + 开界面。
 * 0.24.0 起默认开**壳子窗口**（WebView2），不再借默认浏览器；没装 WebView2 运行时才回退浏览器。
 * 0.84.0 起点 × 不再退出：窗口缩进通知区（壳子那边的事），**服务继续跑**；再双击一次见行
 * 不会起第二个服务，只把已有窗口叫回来（`<状态目录>\ui.lock` + 壳子的 `--show`）。
 * 和 run 一样受授权管 —— 界面里它真的会动鼠标键盘。
 */
async function uiCommand(parsed) {
  const { createUiServer } = await import('../src/server/ui-server.mjs');
  const { resolveShell, openShellWindow, showShellWindow, closeShellWindow, getOwnedShellPid } = await import('../src/server/shell.mjs');
  const { stateDir } = await import('../src/license/license.mjs');

  /*
   * 管理员重启的接续进程（第二纵切）：必须在"已有界面就叫回窗口"和服务启动之前。
   * 先写 ack，让旧实例知道新进程拿到了管理员权限；等旧 pid 退出后才起服务。
   * 请求缺失 / 编号不对 / 旧实例已取消 / 新进程没提权，一律不起第二个服务。
   */
  let restartContinuation = null;
  if (parsed.flags.restartElevated === true) {
    const nonce = String(parsed.flags.restartNonce || '').trim();
    if (!nonce) {
      process.stderr.write('这个进程是来接续管理员重启的，但命令行里缺 --restart-nonce；本次不启动。\n');
      return 1;
    }
    const ack = await acknowledgeRestart({
      stateDir: stateDir(),
      nonce,
      probeSelf: () => probeSelfPrivilege(),
    });
    if (!ack.shouldStart) {
      process.stderr.write(`管理员重启接续没有通过（${ack.code}）：${ack.message}\n`);
      return 1;
    }
    restartContinuation = ack.request;
    const restartShellPid = Number(parsed.flags.restartShellPid) || 0;
    if (restartShellPid > 0) {
      // 旧实例退出前应该已经关掉自己的壳子；这里只做可核验的兜底，绝不按名字杀别的进程。
      try {
        const closed = await closeShellWindow({ pid: restartShellPid, title: 'AI见行' });
        if (!closed.ok) process.stderr.write(`旧窗口没能确认关闭：${closed.error || closed.code}\n`);
      } catch (error) {
        process.stderr.write(`旧窗口没能确认关闭：${error?.message ?? error}\n`);
      }
    }
    cleanupRestartFiles(stateDir());
    process.stdout.write(`管理员重启接续已通过；旧进程 ${restartContinuation.oldPid} 已退出。\n`);
  }

  let license = null;
  try {
    const status = licenseStatus();
    license = {
      state: status.state,
      daysLeft: status.trial?.daysLeft,
      machine: status.machine,
    };
  } catch {
    license = null;
  }

  const ui = createUiServer({ version: VERSION, license });
  const port = Number(parsed.flags.port) || 17890;
  const open = parsed.flags.open !== false;
  // `--browser` 是给人留的退路：壳子渲染不对、要 DevTools、或远程桌面上 WebView2 起不来时用。
  const wantWindow = open && parsed.flags.browser !== true;

  /*
   * 已经开着一个界面（0.84.0）：窗口可能正藏在通知区。这时第二次双击只该把那个窗口叫回来，
   * 不能再起一个服务 —— 两个服务同写一个状态目录，预置知识包和设置会互相踩。
   *
   * 只拦「要窗口 + 没显式指定 --port」这种正常双击；`--port` 是给人做多实例/测试留的口子，
   * `--no-open` 也不拦（它本来就不开窗口）。锁里的 pid 死了、文件坏了，都当没有锁。
   */
  const lockFile = join(stateDir(), 'ui.lock');
  let live = readLiveUiLock(lockFile);
  if (restartContinuation) {
    // 接续进程只清掉旧 pid 那一把锁；若另一个活着的实例已经占了锁，绝不去抢端口。
    dropUiLockIfPid(lockFile, restartContinuation.oldPid);
    live = readLiveUiLock(lockFile);
    if (live) {
      process.stderr.write(`已经有另一个见行实例在运行（进程 ${live.pid}）；这次不抢它的端口。\n`);
      return 1;
    }
  }
  if (live && live.port) {
    /* 2026-12-09：锁里 pid 活着，不代表那个服务还活着。前一夜关机前写的锁，第二天 pid 被
       别的程序（claude.exe）复用 → 误判「界面已经开着」→ 壳子被指到死端口 → 浏览器报
       ERR_CONNECTION_REFUSED，还叫不回来。所以再问一次端口：能应答才算它活着。 */
    let alive = false;
    try {
      const res = await fetch(`http://127.0.0.1:${live.port}/api/health`, { signal: AbortSignal.timeout(800) });
      alive = res.status < 500; // 401/403 也算它在应答（缺 token 就是这个）
    } catch {
      alive = false;
    }
    if (!alive) {
      try { dropUiLock(lockFile); } catch { /* 锁删不掉也不影响往下起服务 */ }
      live = null;
    }
  }
  if (live && wantWindow && !parsed.flags.port && resolveShell() && !restartContinuation) {
    const shown = await showShellWindow();
    if (shown.ok) {
      process.stdout.write(`AI见行已经开着（进程 ${live.pid}），窗口叫回来了。\n`);
      return 0;
    }
    if (live.url) {
      // 已经有服务但没窗口（上次是 --no-open 起的）：给它补一个窗口，服务还是那一个。
      process.stdout.write(`AI见行已经开着（进程 ${live.pid}），补一个窗口。\n`);
      const closed = await openShellWindow({ url: live.url });
      return closed.ok ? 0 : 1;
    }
    process.stdout.write(`AI见行已经开着（进程 ${live.pid}），但窗口没叫回来 —— 先看右下角通知区有没有图标。\n`);
    return 0;
  }

  /* 2.9.8：`--ppt <目录>` —— 见行生成/改完源稿后一条命令把预览推到人面前，不用人去挑文件
     （用户口径「用户自己打开源稿的方式不是常用方式」）。目录里没有 deck.json 就照常开界面，不报错。 */
  let pptDir = '';
  {
    const raw = String(parsed.flags.ppt || '').trim();
    if (raw && raw !== true) {
      try {
        const { existsSync: ex, statSync: st } = await import('node:fs');
        const { join: jn, dirname: dn } = await import('node:path');
        const dir = st(raw).isFile() ? dn(raw) : raw;
        if (ex(jn(dir, 'deck.json'))) pptDir = dir;
      } catch { pptDir = ''; }
    }
  }

  let started;
  try {
    // 要开壳子时先不让服务自己去开浏览器 —— 否则会同时冒出两个窗口。
    started = await ui.start({
      port,
      open: open && !wantWindow,
      ppt: pptDir,
      session: sanitizeSessionId(restartContinuation?.sessionId),
    });
  } catch (error) {
    process.stderr.write(`界面起不来（端口 ${port}）：${error?.message ?? error}\n`);
    return 1;
  }

  process.stdout.write(`AI见行 UI：${started.url}\n`);

  const useWindow = wantWindow && Boolean(resolveShell());
  let shellPromise = null;
  if (useWindow) {
    // 锁只在「真开了窗口」时写：别人的第二次双击靠它找到这里。
    // 0.86.0 · D1：锁里必须带**版本**——另一个窗口 / 插件引擎靠它判「你眼前这份和干活那份是不是同一版」。
    writeUiLock(lockFile, { pid: process.pid, version: VERSION, port: started.port, url: started.url, startedAt: new Date().toISOString() });
    // 只删自己这一版的锁：旧实例退出时，新实例可能已经先写好它自己的锁了。
    process.on('exit', () => dropUiLockIfPid(lockFile, process.pid));

    process.stdout.write('（点 × 会缩到右下角通知区，服务继续跑；右键通知区图标 →「退出」才真正结束；--browser 改用浏览器打开）\n');
    shellPromise = openShellWindow({ url: started.url });
  }

  /*
   * 管理员重启控制器：两个实例都挂同一份入口。旧实例等新实例 ack 后才关自己；
   * 新实例启动后先复核两端权限，不自动重放任何动作。
   */
  let stopResolve = null;
  const stopRequested = new Promise((resolve) => { stopResolve = resolve; });
  const requestStop = () => {
    if (!stopResolve) return;
    const resolve = stopResolve;
    stopResolve = null;
    resolve();
  };
  let controlledStopping = false;
  const controlledStop = async () => {
    if (controlledStopping) return;
    controlledStopping = true;
    try {
      const ownedPid = getOwnedShellPid();
      if (useWindow && ownedPid) {
        const closed = await closeShellWindow({ pid: ownedPid, title: 'AI见行', owned: true });
        if (!closed.ok) process.stderr.write(`旧窗口没能确认关闭：${closed.error || closed.code}\n`);
      }
    } finally {
      requestStop();
    }
  };
  const controller = createElevationRestart({
    stateDir: stateDir(),
    version: VERSION,
    probeSelf: () => probeSelfPrivilege(),
    probeTarget: (target) => ui.probeTargetPrivilege(target),
    shutdown: controlledStop,
    buildCommand: undefined,
    launch: undefined,
    shellPid: () => getOwnedShellPid(),
    targetAlive: isPidAlive,
    initialRequest: restartContinuation?.target
      ? {
          ...restartContinuation.target,
          at: restartContinuation.at,
          source: restartContinuation.source,
        }
      : null,
  });
  ui.setElevation(controller);
  if (restartContinuation) {
    // 复核可能要去起后端量目标令牌；不让它挡住窗口先出来，结果写进控制器供设置页/顶栏读。
    void controller.verifyAfter({ target: restartContinuation.target }).catch(() => {});
  }

  if (useWindow) {
    const closed = await Promise.race([
      shellPromise,
      stopRequested.then(() => ({ ok: true, code: 0, forced: true })),
    ]);
    if (!closed.ok && closed.code !== 0) {
      if (closed.error) process.stderr.write(`窗口没起来：${closed.error}\n`);
      process.stdout.write('改用浏览器打开（装一次 Microsoft Edge WebView2 Runtime 就能用窗口：https://go.microsoft.com/fwlink/p/?LinkId=2124703）\n');
      const { spawn } = await import('node:child_process');
      try {
        spawn('rundll32', ['url.dll,FileProtocolHandler', started.url], { stdio: 'ignore', detached: true }).unref();
      } catch {
        /* 打不开浏览器不是致命错误：URL 已经打印在控制台 */
      }
      await Promise.race([waitForSignal(), stopRequested]);
    }
  } else {
    process.stdout.write('（Ctrl+C 退出；--port 换端口；--no-open 不自动打开）\n');
    if (!open) process.stdout.write(`在浏览器打开：${started.url}\n`);
    if (wantWindow) process.stdout.write('（没找到窗口壳子：SeeActShell.exe 缺失，这次用浏览器打开）\n');
    await Promise.race([waitForSignal(), stopRequested]);
  }
  await ui.close();
  return 0;
}

/**
 * `say`（0.93.0）：把一句话投给**已经开着的**见行窗口，让它接着干。
 *
 * 为什么需要它：窗口是 WebView2 壳子，外部模拟点击 / 打字进不去它的输入框
 * （2026-11-21 同题对比实测：置前台、按 1:1 截图校准坐标、SendKeys 粘贴，连试 6 次全丢）。
 * 界面自己发消息走的是 `POST /api/chat`（SSE），所以「另一个身份给见行补一句话」也走同一条通道，
 * 不依赖人的手 —— 对比台架、脚本、DSH 插件都能用。
 *
 * 找窗口：默认读 `<状态目录>\ui.lock`（只在真开了窗口时写）；也可以 --url 直接给地址
 * （地址里的 `?t=<token>` 就是鉴权，复制浏览器地址栏那一条即可）。
 */
async function sayCommand(parsed) {
  const { readLiveUiLock } = await import('../src/core/ui-lock.mjs');
  const { stateDir } = await import('../src/license/license.mjs');
  const flags = parsed.flags || {};
  const text = parsed.positionals.slice(1).join(' ').trim() || String(flags.text || '').trim();
  if (!text) {
    process.stderr.write('用法：node bin\\cli.mjs say "要跟见行说的话" [--session <id>|--new] [--url <界面地址>] [--steps <n>] [--quiet] [--json]\n');
    return 2;
  }

  let url = String(flags.url || '').trim();
  if (!url) {
    const lockFile = String(flags.lock || '').trim() || join(stateDir(), 'ui.lock');
    const live = readLiveUiLock(lockFile);
    if (!live?.url) {
      process.stderr.write(`找不到开着的见行界面（${lockFile} 里没有活的锁）。先双击见行，或者用 --url 直接给地址。\n`);
      return 1;
    }
    url = live.url;
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    process.stderr.write(`--url 不是个地址：${url}\n`);
    return 2;
  }
  const token = parsedUrl.searchParams.get('t') || String(flags.token || '');
  const auth = token ? `?t=${encodeURIComponent(token)}` : '';
  const base = `${parsedUrl.protocol}//${parsedUrl.host}`;

  // 会话：--session > --new > 最近一条未归档（界面刚打开时默认就是它）
  let sessionId = String(flags.session || '').trim();
  try {
    if (!sessionId && flags.new) {
      const created = await (await fetch(`${base}/api/sessions${auth}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })).json();
      sessionId = String(created?.id || '');
    }
    if (!sessionId) {
      const list = await (await fetch(`${base}/api/sessions${auth}`)).json();
      const row = (list?.sessions || []).find((s) => !s.archived);
      sessionId = String(row?.id || '');
    }
  } catch (error) {
    process.stderr.write(`界面没答话（${base}）：${error?.message ?? error}\n`);
    return 1;
  }
  if (!sessionId) {
    process.stderr.write('界面里一条会话都没有，加 --new 开一条。\n');
    return 1;
  }
  if (!flags.quiet) process.stdout.write(`→ 会话 ${sessionId}\n`);

  // 单次任务的动作预算（r13）：只在给了正整数时才写进 body；不传/0/不合法 → 不写，
  // 由界面回落设置里的 maxSteps（和以前一样）。
  const stepsRaw = Number(flags.steps);
  const maxSteps = Number.isFinite(stepsRaw) && stepsRaw > 0 ? Math.floor(stepsRaw) : 0;

  let res;
  try {
    res = await fetch(`${base}/api/chat${auth}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(maxSteps > 0 ? { sessionId, task: text, maxSteps } : { sessionId, task: text }),
    });
  } catch (error) {
    process.stderr.write(`发不出去：${error?.message ?? error}\n`);
    return 1;
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 300); } catch { /* 没正文 */ }
    process.stderr.write(`界面回 ${res.status}：${detail || res.statusText}\n`);
    return 1;
  }

  let final = null;
  let last = '';
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data: ')) continue;
      let ev;
      try { ev = JSON.parse(line.slice(6)); } catch { continue; }
      if (ev.type === 'tool_call') {
        if (!flags.quiet) process.stdout.write(`  · ${ev.name} ${String(ev.summary || '').slice(0, 120)}\n`);
      } else if (ev.type === 'assistant') {
        // 走工具的那几轮：每一步模型先说话（可能为空）
        const said = String(ev.content || '').trim();
        if (said && said !== last) { last = said; process.stdout.write(`${said}\n`); }
      } else if (ev.type === 'answer' || ev.type === 'done') {
        // 最后那句话在这里：`answer` 是正文，`done` 的 answer 是同一份（防重复打印）
        const said = String(ev.content ?? ev.answer ?? '').trim();
        if (said && said !== last) { last = said; process.stdout.write(`${said}\n`); }
      } else if (ev.type === 'result') {
        final = ev;
      }
    }
  }
  if (parsed.json === true) {
    process.stdout.write(`${JSON.stringify({ ok: final?.ok === true, sessionId, steps: final?.steps ?? 0, toolCalls: final?.toolCalls ?? 0 })}\n`);
  } else {
    process.stdout.write(`\n${final?.ok ? '完成' : '没做完'} · ${final?.steps ?? 0} 步 · ${final?.toolCalls ?? 0} 次动作（会话 ${sessionId}）\n`);
  }
  return final?.ok === true ? 0 : 1;
}

/**
 * `ui.lock` 的读写（0.86.0 挪进 `src\core\ui-lock.mjs`）：界面服务也要拿它判版本错配（D1），
 * 锁的口径只能有一份。
 */

/** 前台等 Ctrl+C / SIGTERM（窗口模式关窗走的是另一条路：等壳子进程退出）。 */
function waitForSignal() {
  return new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
}

/** `--last 30m / 2h / 1d` → 分钟（认不出就抛，别静默退回 30 分钟）。 */
function parseLastWindow(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return 30;
  const match = text.match(/^(\d+)\s*([mhd]?)$/);
  if (!match) throw new UsageError(`--last 写法是 30m / 2h / 1d（默认 30 分钟），收到：${raw}`);
  const n = Number(match[1]);
  return match[2] === 'h' ? n * 60 : match[2] === 'd' ? n * 1440 : n;
}

/**
 * `support`：出「诊断包」（0.82.2）。
 *
 * 客户报障时人肉描述对不上盘上的记录（「点了没反应」），所以把出事那段时间的现场打成一个 zip：
 * 体检 + 经验回流 + 会话 + trace + 引擎锁。不读凭据、不碰桌面。
 */
async function supportCommand(parsed) {
  const flags = parsed.flags;
  let info;
  try {
    info = await buildSupportBundle({
      root: ROOT,
      version: VERSION,
      since: flags.since,
      until: flags.until,
      lastMinutes: parseLastWindow(flags.last),
      sessions: flags.sessions !== false,
      outDir: parsed.out || undefined,
      probeTimeoutMs: Number(flags.probeTimeout) || 8000,
    });
  } catch (error) {
    process.stderr.write(`出诊断包失败：${error?.message ?? error}\n`);
    return 1;
  }
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...info })}\n`);
    return 0;
  }
  const when = (iso) => new Date(iso).toLocaleString('zh-CN', { hour12: false });
  const size = info.size >= 1024 * 1024 ? `${(info.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(info.size / 1024))} KB`;
  process.stdout.write(`诊断包已生成：${info.path}\n`);
  process.stdout.write(`  ${size} · ${when(info.window.from)} → ${when(info.window.to)} · 工具调用 ${info.counts.experience} 条 · 会话 ${info.counts.sessions} 份 · trace ${info.counts.traces} 份\n`);
  // 用时（0.97.0）：不只在包里的 timing.json / summary.md 有，命令行这一行也直接给 —— 「慢不慢」当场看得出来。
  if (info.timing?.runs) {
    process.stdout.write(`  用时：${info.timing.runs} 轮 · 合计 ${fmtSpan(info.timing.elapsedMs)}（动作 ${fmtSpan(info.timing.toolMs)} / 模型 ${fmtSpan(info.timing.modelMs)}）\n`);
  }
  if (info.timing?.slowestTool) {
    const item = info.timing.slowestTool;
    process.stdout.write(`  最费时的动作：${item.name} · ${item.n} 次 · 中位 ${fmtSpan(item.p50Ms)} · 最长 ${fmtSpan(item.maxMs)}\n`);
  }
  if (info.fallback) process.stdout.write('  这段时间没有记录，包里放的是最近 200 条；把时间窗写准更省事：--since 11:18\n');
  // 环境（1.1.18）：站点通不通、IIS 有没有挂着不处理的请求、w3wp 崩没崩 —— 这几样才解释「为什么要等那么久」。
  const envBits = [];
  if (info.env?.probes) envBits.push(info.env.probesDown ? `站点 ${info.env.probes} 个 · ${info.env.probesDown} 个不通` : `站点 ${info.env.probes} 个都通`);
  if (info.env?.busyQueues) envBits.push(`IIS ${info.env.busyQueues} 个队列挂着请求`);
  // 只报 worker 的崩溃：本机 2 小时里 Edge 更新程序崩了 75 次，报出来只会盖掉真正要看的那个
  if (info.env?.crashWorker && info.env.crashWorkerN) envBits.push(`${info.env.crashWorker} 在窗口内崩了 ${info.env.crashWorkerN} 次`);
  if (envBits.length) process.stdout.write(`  环境：${envBits.join(' · ')}（详见 summary.md 的「环境」一节）\n`);
  process.stdout.write('  发出去之前可以自己打开看一眼；不想带会话正文就加 --no-sessions 再跑一次。\n');
  return 0;
}

async function main(argv) {
  // 0.85.3：先把「配置的备份」补回来再干正事 —— 装丢/删丢的那次就是全新空状态，人得从头配一遍。
  // 只在状态目录里没有 agent.json 时才动（新装 / 被删 / 被清），不缺就一份都不碰。
  try {
    const [{ restoreState, backUpState, describeRestore }, { stateDir }] = await Promise.all([
      import('../src/core/durable-state.mjs'),
      import('../src/license/license.mjs'),
    ]);
    const restored = restoreState(stateDir());
    if (restored.length) process.stderr.write(`${describeRestore(restored, stateDir())}\n`);
    // 老用户第一次跑到 0.85.3：镜像还是空的 —— 用手上这份先铺一遍，下次丢了才有得补
    backUpState(stateDir());
  } catch {
    /* 备份这一层永远不挡启动 */
  }

  // 出包用（只给 `tools\build-sealed.mjs` 的两遍构建调）：把「自校验盯住的几段函数」的哈希打出来。
  // 不是给人用的命令，也别写进文档 —— 它只回一串 JSON，没有任何动作。
  if (argv.includes('--print-integrity')) {
    const [{ INTEGRITY_SURFACE }, { computeIntegrity }] = await Promise.all([
      import('../src/agent/tools.mjs'),
      import('../src/license/integrity.mjs'),
    ]);
    process.stdout.write(`${JSON.stringify(computeIntegrity(INTEGRITY_SURFACE))}\n`);
    return 0;
  }

  let parsed;
  try {
    parsed = parseArgv(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.wantVersion) { process.stdout.write(`${VERSION}\n`); return 0; }
  if (parsed.wantHelp) { process.stdout.write(USAGE); return 0; }
  if (process.platform !== 'win32') {
    process.stderr.write('AI见行 CLI 只能在 Windows 上跑（UI Automation + ffmpeg 抓屏）。\n');
    return 3;
  }

  const [tool, action] = parsed.positionals;
  // 双击 exe / 不带参数：打开 AI见行自己的图形界面（0.22.0 起）
  if (!tool) return uiCommand(parsed);
  if (tool === 'ui') return uiCommand(parsed);
  if (tool === DOCTOR_COMMAND) {
    return runDoctor({ root: ROOT, version: VERSION, json: parsed.json === true, probeTimeoutMs: Number(parsed.flags.probeTimeout) || 12000 });
  }
  if (tool === PROBE_COMMAND) return probeCommand(parsed);
  if (tool === SUPPORT_COMMAND) return supportCommand(parsed);
  if (tool === 'vision-check') return visionCheckCommand(parsed);
  if (LICENSE_COMMANDS.has(tool)) {
    return licenseCommand(tool, action, parsed.positionals.slice(2), parsed);
  }
  if (tool === 'config') return configCommand(parsed);
  if (tool === 'mcp') return mcpCommand(parsed);
  if (tool === 'erp') return erpCommand(parsed);
  if (tool === 'secret') return secretCommand(parsed);
  if (tool === 'skill') return skillCommand(parsed);
  if (tool === 'teach') return teachCommand(parsed);
  if (tool === 'kb') return kbCommand(parsed);
  if (tool === 'scenes') return scenesCommand(parsed);
  if (tool === 'routine') return routineCommand(parsed);
  if (tool === 'schedule') return scheduleCommand(parsed);
  if (tool === 'say') return sayCommand(parsed);
  if (tool === 'run') return runCommand(parsed);
  if (tool === 'ui') return uiCommand(parsed);
  if (!TOOLS.includes(tool)) {
    process.stderr.write(`不认识的通道：${tool}。只有 see / act / browser / run / say / config / mcp / erp / secret / skill / teach / kb / scenes / routine / schedule / doctor / support / vision-check / ui。\n\n${USAGE}`);
    return 2;
  }
  if (!action) {
    process.stderr.write(`${tool} 少一个动作。例如：node bin\\cli.mjs ${tool} ${tool === 'see' ? 'shot' : tool === 'act' ? 'find --query 确定' : 'tabs'}\n\n${USAGE}`);
    return 2;
  }

  // ---- 授权执法（0.21.0）：试用到期/记录被改 ⇒ 拒绝启动，退出码 4 ----
  try {
    const license = requireLicense({ touch: true });
    if (license.state === 'trial' && Number(license.daysLeft) <= 3) {
      process.stderr.write(
        `[seeact] 试用还剩 ${license.daysLeft} 天（机器码 ${license.machine}）；到期后 AI见行会拒绝启动，请提前换注册码。\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return error.exitCode ?? 4;
  }

  const settings = defaultSettings(parsed.settings);
  const state = createState();
  const outDir = parsed.out || join(tmpdir(), `seeact-cli-${process.pid}`);
  const host = makeHost({ dir: outDir });
  const args = { action, ...parsed.flags };
  /** 桌面租约上的归属（0.52.0 ③）：命令行这棵树在 `act status` / BUSY_QUEUED 里要能认出是谁。 */
  const CLI_CTX = { owner: `seeact CLI（pid ${process.pid}）` };

  let result;
  let failed = null;
  try {
    if (tool === 'see') result = await runSee(host, state, settings, args, CLI_CTX);
    else if (tool === 'act') result = await runAct(state, settings, args, CLI_CTX);
    else result = await runBrowser(host, state, settings, args, CLI_CTX);
  } catch (error) {
    failed = error;
  } finally {
    await releaseAll(state);
  }

  // 缺 ffmpeg 的提示对「抛异常」与「ok:false 的普通回执」都要加 —— `see watch` 抓不到画面时是后者（0.20.2）。
  const text = withEnvHint(failed ? `${tool} 出错：${failed?.message ?? failed}` : result?.text ?? '');
  const ok = !failed && result?.meta?.ok !== false;
  const images = (failed ? [] : result?.images ?? []).map((ref) => ({ path: ref?.path ?? String(ref) }));

  if (parsed.json) {
    // 契约（docs\独立执行端-CLI.md §3）：`--json` 时 stdout **只有一行** JSON —— 管道/逐行读都能直接吃，别改成 pretty-print。
    const payload = failed ? { ok: false, text, images: [], meta: { ok: false, error: String(failed?.message ?? failed) } } : { ok, text, images, meta: result?.meta ?? {} };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } else {
    const parts = [text];
    for (const image of images) parts.push(`图片：${image.path}`);
    process.stdout.write(`${parts.join('\n')}\n`);
  }

  if (failed) return envIssue(text, failed) ? 3 : 1;
  return ok ? 0 : 1;
}

/**
 * 收尾阶段的时间戳（`SEEACT_DEBUG_EXIT=1`）：只写 stderr，平时零开销。
 *
 * 为什么要这么细：2026-11-20 19:02 那跑，日志末尾整个答复都写完了，进程还活了 4 分钟以上
 * （脚本到点 taskkill 才收掉）——说明它**没走到** `process.exit`，是卡在「打印完 → main resolve」
 * 中间那一段（`finally` 里的 `runner.dispose()`）。靠这三行就能定位是「没 dispose 完」还是「dispose 完不退」。
 */
const EXIT_DEBUG = process.env.SEEACT_DEBUG_EXIT === '1';
function exitTrace(text) {
  if (!EXIT_DEBUG) return;
  process.stderr.write(`[exit] ${new Date().toISOString().slice(11, 23)} ${text}\n`);
}

/**
 * 排障用（`SEEACT_DEBUG_HANDLES=1`）：把收尾时还活着的 handle / request 摊到 stderr。
 * 只读，不改任何东西 —— 目的是回答「进程为什么不退」时不用猜：列出来的就是攥着事件循环的那几个。
 */
function dumpActiveHandles() {
  const describe = (h) => {
    const kind = h?.constructor?.name ?? typeof h;
    const file = h?.spawnfile ? ` spawnfile=${h.spawnfile}` : '';
    const pid = h?.pid ? ` pid=${h.pid}` : '';
    const addr = h?.address ? ` addr=${h.address?.address ?? h.address}:${h.address?.port ?? ''}` : '';
    return `${kind}${file}${pid}${addr}`;
  };
  const handles = process._getActiveHandles().map(describe);
  process.stderr.write(`[seeact] 收尾时还活着：handle ${handles.length} 个${handles.length ? `（${handles.join(' | ')}）` : ''} · request ${process._getActiveRequests().length} 个\n`);
}

/**
 * 收尾退出（2026-11-20 夜）。
 *
 * 为什么要有这一段：`run` 把结果打完、`没完成（…）` 都写进日志了，进程却不时赖在任务列表里不退
 * （13:26 / 13:40 两跑；`taskkill` 回「没有运行实例」，tasklist 里还挂着）。今天直接探过
 * 「MCP 会话 + 执行核 + 桌面租约」三条路，`dispose()` 之后都是干净退出的，所以不再猜是哪个 handle ——
 * 命令行该有的收尾是**排完 stdout 就走**，不能把「某个 handle 忘了放」变成「整台机器上多一个僵尸」。
 *
 * 顺序（两条老坑都要避开）：
 *   ① 先 `write('')` 等排空回调 —— 直接 `process.exit` 会把管道里的大 JSON 截断（老注释那条）；
 *   ② 再串 stderr，最后 `process.exit(code)`；
 *   ③ 兜底 2 s：管道对端不读、回调不来，也不陪着一直挂。
 * 只有真的退不出去时才看得出差别（2 s 上限），正常路径上跟以前一字不差。
 */
/**
 * 退出看门狗（0.88.1，2026-11-21）。
 *
 * 为什么需要它：`finishAndExit` 之后仍然有「进程打完了、`要 process.exit 了` 也打了、就是在任务列表里不走」这一层。
 * **根因已在 2026-11-21 下午查清（证据见 `00、DSH助手\reports\cli-run退出挂死-根因-onnxruntime收尾-2026-11-21.md`）**：
 * 不是我们的 JS 没排空，也不是句柄忘了放 —— 是 `vendor\paddle-ocr` 的 `onnxruntime-node`：**建过 InferenceSession
 * 且它活过约 9 s** 之后，`process.exit()` 走到 CRT/DLL 收尾时会死等（线程栈落在 `onnxruntime.dll`，最后只剩 1 个线程、
 * 卡在 `WaitOnAddress`）。最小复现：建 det session → 等 9 s → `process.exit(0)` 必挂，等 8 s 干净退出；
 * `session.release()`、`intraOpNumThreads=1`、每 2 s 喂一次推理都救不回来（只 require 不建 session 则不挂）。
 * 这条从 JS 侧改不动，所以只能用外部收尾。
 *
 * 做法（就是当初列的候选②）：退出前先挂一个**跟本进程无关的**看门狗 —— 独立 powershell，
 * 等 `SEEACT_EXIT_WATCHDOG_MS`（默认 4 s），若本进程还在，就用 `TerminateProcess(本进程, 期望退出码)` 收掉。
 * 关键点是**期望退出码**：`taskkill /F` 会把退出码变成 1，调用方就分不清「失败」和「被收掉」；这里原样传 0/1/3。
 *
 * 别用 `taskkill` 判「杀不动」：那种卡住的进程 `taskkill /F` 会报「没有此任务实例运行」，但
 * `OpenProcess(PROCESS_TERMINATE)` + `TerminateProcess` 自始至终都能把它收掉（2026-11-21 实测：卡了 30 s 的进程一杀就没），
 * 所以这个 helper 不需要跟时间赛跑。
 *
 * 三个细节：
 *   - 句柄泄漏：`detached` + `stdio:'ignore'` + `unref()`，它不攥着我们的事件循环，我们也不等它。
 *   - pid 复用误杀：把「本进程启动时刻」也传过去，看门狗再核一遍运行时长（±3 s），对不上就自己走。
 *   - 关掉它：`SEEACT_EXIT_WATCHDOG=0`（测试里要干净进程时用）。
 */
function armExitWatchdog(code) {
  if (process.env.SEEACT_EXIT_WATCHDOG === '0') return;
  const graceMs = Number(process.env.SEEACT_EXIT_WATCHDOG_MS ?? 4000);
  if (!Number.isFinite(graceMs) || graceMs <= 0) return;
  const targetPid = process.pid;
  const startedAt = Math.round(Date.now() - process.uptime() * 1000);
  // 为什么要落一个 .ps1 再 `-File`：`-Command` 把整串脚本塞进一个命令行参数，里面的双引号会被引号规则吃掉，
  // 症状是「powershell 起来就退、日志里一个字都没有」（2026-11-21 实测）。落成文件最稳，出事也能直接打开看。
  const scriptPath = join(tmpdir(), `seeact-exit-watchdog-${targetPid}.ps1`);
  // 顺手扫一遍 %TEMP%：pid 已经不在了的看门狗脚本没人会删，攒着碍眼（DSH 的 job 里父进程一退，
  // 这个 helper 会被连带杀掉，脚本就留下来了 —— 那是 job 的行为，不是看门狗的 bug）。
  try {
    for (const name of readdirSync(tmpdir())) {
      const m = /^seeact-exit-watchdog-(\d+)\.ps1$/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      // 只按「pid 还活着」判活会漏：pid 会被复用，别人的进程顶着这个号，这份脚本就永远删不掉
      // （2026-11-21 实测 %TEMP% 里躺着 11:05 那份）。所以再加一条年龄线 —— 看门狗只活几秒，
      // 超过一天的一定是没人管的残留。
      let aged = false;
      try { aged = Date.now() - statSync(join(tmpdir(), name)).mtimeMs > 24 * 60 * 60 * 1000; } catch { aged = false; }
      if (!alive || aged) { try { unlinkSync(join(tmpdir(), name)); } catch { /* 被占用就算了 */ } }
    }
  } catch { /* 扫不到不影响主流程 */ }
  const script = `param([int]$TargetPid, [int]$ExitCode, [int64]$StartedAt, [int]$GraceMs)
# AI见行 CLI 的退出看门狗（0.88.1）：父进程打完结果后若卡在收尾里，用 TerminateProcess 把它按期望退出码收掉。
# 整段套 try/finally：不管走哪条路（自己退了 / pid 复用 / OpenProcess 失败 / 真动手），落下的这份 .ps1 都要删掉。
$log = Join-Path $env:TEMP 'seeact-exit-watchdog.log'
# 日志一律 -Encoding UTF8：PS 5.1 的 Add-Content 不带这个参数时按**系统 ANSI（本机 GBK）**落盘，
# 用 UTF-8 打开就是一片乱码（2026-11-21 实测；机器判据见 tools\test-run-exit.mjs ⑦）。
# 只追加不轮转会一直长（每次退出 3 行），过 200 KB 就改名 .old，重开一份。
try {
  Start-Sleep -Milliseconds $GraceMs
  if ((Test-Path $log) -and ((Get-Item $log).Length -gt 204800)) { Move-Item -Force -Path $log -Destination ($log + '.old') -ErrorAction SilentlyContinue }
  Add-Content -Path $log -Encoding UTF8 -Value ('[' + (Get-Date -Format HH:mm:ss.fff) + '] 到点 target=' + $TargetPid + ' 期望码=' + $ExitCode)
  $p = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
  if (-not $p) { Add-Content -Path $log -Encoding UTF8 -Value '  已经自己退了'; exit 0 }
  $ranMs = [int64]((Get-Date) - $p.StartTime).TotalMilliseconds
  $expectMs = [int64](([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) - $StartedAt)
  Add-Content -Path $log -Encoding UTF8 -Value ('  已跑 ' + $ranMs + ' ms / 应该 ' + $expectMs + ' ms')
  if ([Math]::Abs($ranMs - $expectMs) -gt 3000) { Add-Content -Path $log -Encoding UTF8 -Value '  pid 复用，不动它'; exit 0 }
  Add-Type -Namespace SeeActW -Name Exit -MemberDefinition '[DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(int access, bool inherit, int pid); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateProcess(IntPtr handle, int code);'
  $h = [SeeActW.Exit]::OpenProcess(0x0001, $false, $TargetPid)
  if ($h -eq [IntPtr]::Zero) { Add-Content -Path $log -Encoding UTF8 -Value ('  OpenProcess 失败 err=' + [Runtime.InteropServices.Marshal]::GetLastWin32Error()); exit 1 }
  $result = [SeeActW.Exit]::TerminateProcess($h, $ExitCode)
  Add-Content -Path $log -Encoding UTF8 -Value ('  TerminateProcess -> ' + $result)
  exit 0
} finally {
  Remove-Item $PSCommandPath -Force -ErrorAction SilentlyContinue
}
`;
  try {
    // 必须带 BOM：PowerShell 5.1 读没有 BOM 的 UTF-8 会按 ANSI 解，中文注释变乱码、引号错位 → 整份脚本解析失败
    // （2026-11-21 实测：看门狗「起来了、一声不响就退了」，就是这个）。本机约定也写着 .ps1 一律 UTF-8 带 BOM。
    writeFileSync(scriptPath, `\uFEFF${script}`, 'utf8');
    // 不要 `detached: true`：本机实测（2026-11-21）desktop 版 Node + powershell.exe 这一组，
    // `detached` 出去的 powershell 会「起来就退、exit=0、一行日志都不写」（4 种写法全中，非 detached 全过）。
    // 我们只需要它不攥着事件循环 → `stdio:'ignore'` + `unref()` 就够，父进程卡死它也照跑。
    const helper = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
      '-File', scriptPath,
      '-TargetPid', String(targetPid), '-ExitCode', String(code), '-StartedAt', String(startedAt), '-GraceMs', String(Math.round(graceMs)),
    ], { stdio: 'ignore', windowsHide: true });
    helper.on('error', (error) => exitTrace(`退出看门狗起不来：${error?.message ?? error}`));
    helper.unref();
    exitTrace(`退出看门狗已就位：${graceMs} ms 后若还活着就 TerminateProcess(${targetPid}, ${code})（脚本 ${scriptPath}）`);
  } catch (error) {
    exitTrace(`退出看门狗起不来：${error?.message ?? error}`);
  }
}

function finishAndExit(code) {
  exitTrace(`main 已 resolve（code=${code}），开始收尾`);
  process.exitCode = code;
  if (process.env.SEEACT_DEBUG_HANDLES === '1') dumpActiveHandles();
  armExitWatchdog(code);
  // 自测用：故意留一个定时器，验「就算有东西攥着事件循环，2 s 兜底也得把它拖走」那条真的生效
  // （`tools\test-run-exit.mjs` 第 ⑤ 项）。平时不设这个变量。
  if (process.env.SEEACT_TEST_HOLD === '1') setInterval(() => {}, 500);
  // 自测用：把主线程真卡死（模拟「`process.exit` 里卡住的原生收尾」），验看门狗真的把退出码原样收回来
  // （`tools\test-run-exit.mjs` 第 ⑥ 项）。平时不设这个变量。
  if (process.env.SEEACT_TEST_STUCK_EXIT === '1') for (;;) { /* 卡死，等人从外面 TerminateProcess */ }
  let exited = false;
  const leave = () => {
    if (exited) return;
    exited = true;
    exitTrace('要 process.exit 了');
    process.exit(code);
  };
  const flush = (stream, next) => {
    try {
      stream.write('', () => next());
    } catch {
      next();
    }
  };
  flush(process.stdout, () => flush(process.stderr, leave));
  setTimeout(() => {
    exitTrace('stdout/stderr 排空回调没来，走 2 s 兜底');
    leave();
  }, 2000).unref();
}

main(process.argv.slice(2)).then((code) => {
  finishAndExit(code);
}).catch((error) => {
  process.stderr.write(`AI见行 CLI 崩了：${error?.stack ?? error}\n`);
  finishAndExit(1);
});
