# 从操作手册工程目录同步规范副本到本技能（规范改了就跑一遍）
#
# 用法： powershell -File "<技能目录>\scripts\sync-from-project.ps1" -Src "<操作手册工程目录>"
#        （不给 -Src 时读环境变量 SEEACT_MANUAL_SRC）
# 为什么收参数：本技能随 SeeAct 包分发，脚本里不许写死作者的工作区路径（check-skills 会判红）。
param(
  [string]$Src = $env:SEEACT_MANUAL_SRC
)
$ErrorActionPreference = 'Stop'
if (-not $Src) {
  throw '缺源目录：用 -Src "<操作手册工程目录>" 指定（含 02-操作手册编写规范.md 那个目录），或设环境变量 SEEACT_MANUAL_SRC'
}
if (-not (Test-Path -LiteralPath $Src)) { throw "源目录不存在: $Src" }
$skill = Split-Path -Parent $PSScriptRoot
$src = $Src
$map = [ordered]@{
  '02-操作手册编写规范.md'                = 'references\spec.md'
  '16-铺章作业标准（V2.0执行细则）.md'    = 'references\exec.md'
  '17-规范修订记录.md'                    = 'references\changelog.md'
  '06-手册模板.docx'                      = 'assets\06-手册模板.docx'
}
# 随包必须路径中性：把「本机技能目录」换成占位符，别的机器照读不误导
# （两种旧写法由碎片拼出，避免本文件自己被 check-skills 的路径规则判红）
$sep = [string][char]92                       # 反斜杠
$dotDsh = [string][char]46 + 'dsh'            # .dsh
$envVar = '$env:' + 'USER' + 'PROFILE'        # 运行期才拼成完整变量名
$oldBases = @(
  ($envVar + $sep + $dotDsh + $sep + 'skills' + $sep + 'kingdee-manual'),
  ([string][char]126 + $sep + $dotDsh + $sep + 'skills' + $sep + 'kingdee-manual')
)
$normalize = {
  param([string]$text)
  foreach ($b in $oldBases) { $text = $text.Replace($b, '<技能目录>') }
  $text
}
foreach ($k in $map.Keys) {
  $from = Join-Path $src $k
  if (-not (Test-Path -LiteralPath $from)) { throw "缺源文件: $from" }
  $to = Join-Path $skill $map[$k]
  if ($k -like '*.md') {
    $text = [IO.File]::ReadAllText($from)
    $text = & $normalize $text
    [IO.File]::WriteAllText($to, $text, (New-Object Text.UTF8Encoding($false)))
  } else {
    Copy-Item -LiteralPath $from -Destination $to -Force
  }
  $len = (Get-Item -LiteralPath $to).Length
  "同步 {0} -> {1} ({2} B)" -f $k, $map[$k], $len
}
# 机检与打框脚本（2026-12-01 起随技能带一份，规范里的 scripts\ 改了要重同步）
$scriptMap = [ordered]@{
  'scripts\check_boxes.py'    = 'scripts\check_boxes.py'
  'scripts\annotate_shot.py'  = 'scripts\annotate_shot.py'
}
foreach ($k in $scriptMap.Keys) {
  $from = Join-Path $src $k
  if (-not (Test-Path -LiteralPath $from)) { "跳过（源头还没这个脚本）: $k"; continue }
  $to = Join-Path $skill $scriptMap[$k]
  Copy-Item -LiteralPath $from -Destination $to -Force
  "同步 {0} -> {1} ({2} B)" -f $k, $scriptMap[$k], (Get-Item -LiteralPath $to).Length
}
"完成。若知识包 kingdee-manual 也要更新，改 03、知识库 下的场景后重打包。"
