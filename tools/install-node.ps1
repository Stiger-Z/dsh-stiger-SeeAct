# 装随包 Node 到 vendor\node\node.exe
#
# 为什么不在 git 仓里带 node.exe：官方 win-x64 单文件 87 MB，一进历史每次 clone 都多拉；
# 与 ffmpeg / paddle-ocr 同一条口径：**留在包内、不进 git**，装的时候一条命令。
#
# 用法：
#   pwsh -File tools\install-node.ps1                       # 从本机 node 拷（PATH 或 Program Files）
#   pwsh -File tools\install-node.ps1 -From D:\x\node.exe   # 离线：拿别人给的 node.exe
#   pwsh -File tools\install-node.ps1 -Check                # 只体检
param(
    [string]$From,
    [switch]$Check
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path $PSScriptRoot -Parent
$Dest = Join-Path $Root 'vendor\node'
$nodeExe = Join-Path $Dest 'node.exe'

function Test-Node {
    param([string]$Path)
    if (-not (Test-Path $Path)) { return $null }
    try { return (& $Path --version 2>&1 | Select-Object -First 1) } catch { return $null }
}

$have = Test-Node $nodeExe
if ($have) {
    Write-Output "已装：$nodeExe"
    Write-Output "版本：$have"
    if ($Check) { exit 0 }
    Write-Output '（要换版本，删掉 vendor\node\node.exe 再跑本脚本）'
    exit 0
}
if ($Check) {
    Write-Output "没有随包 Node：$nodeExe"
    Write-Output '账本 MCP / 审阅台会缺运行时；跑本脚本（不加 -Check）装它。'
    exit 1
}

if (-not $From) {
    $c = Get-Command node -ErrorAction SilentlyContinue
    if ($c) { $From = $c.Source }
    elseif (Test-Path 'C:\Program Files\nodejs\node.exe') { $From = 'C:\Program Files\nodejs\node.exe' }
}
if (-not $From -or -not (Test-Path $From)) {
    throw '找不到源 node.exe：用 -From <node.exe> 指过去（本机常见 C:\Program Files\nodejs\node.exe）'
}

New-Item -ItemType Directory -Force -Path $Dest | Out-Null
Copy-Item -Force $From $nodeExe
$v = Test-Node $nodeExe
if (-not $v) { throw "拷过去跑不起来：$nodeExe（可能不是 Windows 版 node.exe）" }
Write-Output "装好：$nodeExe"
Write-Output "版本：$v"
