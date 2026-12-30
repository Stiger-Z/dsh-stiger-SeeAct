# 装「随包认字件」（PP-OCRv6_small 的 ONNX 模型 + ONNX Runtime）到 vendor\paddle-ocr\。
#
# 为什么不在 git 仓里带二进制：模型 29.7 MB + ORT 31.5 MB ≈ 61 MB，每次 clone 都多拉 61 MB；
# 厂商仓库也放不下（独立版仓只收源码）。改成「从别人机器上拿一份拷过来」：
#   仓库里保留 vendor\paddle-ocr\README.md（来源 / 版本 / 许可 / 怎么来的），二进制 gitignore。
# 用户拍板（2026-11-16）：**离线模型一律随包，不做首跑下载** —— 所以本脚本没有联网那条路，
# 只认 -From 指的现成目录；打包脚本（tools\build-sealed.mjs）会把 vendor\ 整份拷进分发包。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File tools\install-paddle-ocr.ps1 -Check
#   powershell -ExecutionPolicy Bypass -File tools\install-paddle-ocr.ps1 -From D:\somewhere\paddle-ocr
#   powershell -ExecutionPolicy Bypass -File tools\install-paddle-ocr.ps1 -From <目录> -Dest <另一个 vendor\paddle-ocr>
#
# 源目录要长这样（就是另一台机器上的 vendor\paddle-ocr）：
#   models\PP-OCRv6_det_small.onnx
#   models\PP-OCRv6_rec_small.onnx
#   models\ppocrv6_dict.txt
#   runtime\node_modules\onnxruntime-node\...   （含 bin\napi-v6\win32\x64\*.node + onnxruntime.dll）
#   runtime\node_modules\onnxruntime-common\...
#   runtime\node_modules\adm-zip\...
#   runtime\node_modules\global-agent\...
param(
    [string]$From,
    [string]$Dest,
    [switch]$Check
)

$ErrorActionPreference = 'Stop'

if (-not $Dest) { $Dest = Join-Path (Split-Path -Parent $PSScriptRoot) 'vendor\paddle-ocr' }
$Dest = [IO.Path]::GetFullPath($Dest)

$need = @(
    'models\PP-OCRv6_det_small.onnx',
    'models\PP-OCRv6_rec_small.onnx',
    'models\ppocrv6_dict.txt',
    'runtime\node_modules\onnxruntime-node\package.json',
    'runtime\node_modules\onnxruntime-node\bin\napi-v6\win32\x64\onnxruntime_binding.node',
    'runtime\node_modules\onnxruntime-node\bin\napi-v6\win32\x64\onnxruntime.dll',
    'runtime\node_modules\onnxruntime-common\package.json'
)

function Get-Missing([string]$Root) {
    $out = @()
    foreach ($rel in $need) {
        if (-not (Test-Path (Join-Path $Root $rel))) { $out += $rel }
    }
    return $out
}

function Get-TotalMb([string]$Root) {
    $sum = (Get-ChildItem $Root -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
    if (-not $sum) { return 0 }
    return [math]::Round($sum / 1MB, 2)
}

# ---- 1) 现状 ----
$missing = Get-Missing $Dest
if ($missing.Count -eq 0) {
    Write-Output "已装：$Dest（$((Get-TotalMb $Dest)) MB）"
    Write-Output '自查：node tools\test-ocr-paddle.mjs'
    exit 0
}
if ($Check) {
    Write-Output "不完整：$Dest"
    foreach ($rel in $missing) { Write-Output "  缺 $rel" }
    Write-Output '装法：拿另一台机器上的 vendor\paddle-ocr 过来，跑本脚本 -From <那个目录>'
    exit 1
}

# ---- 2) 装 ----
if (-not $From) {
    throw "缺 -From：本脚本不联网（离线模型一律随包）。把另一台机器上的 vendor\paddle-ocr 拷来，或从发布包里取。"
}
if (-not (Test-Path $From)) { throw "找不到 $From" }

# 源目录有两种给法：直接就是 paddle-ocr 目录；或者给的是上层目录（在下面找一份完整的）
$src = $null
if ((Get-Missing ([IO.Path]::GetFullPath($From))).Count -eq 0) {
    $src = [IO.Path]::GetFullPath($From)
} else {
    foreach ($cand in (Get-ChildItem $From -Recurse -Directory -Filter 'paddle-ocr' -ErrorAction SilentlyContinue)) {
        if ((Get-Missing $cand.FullName).Count -eq 0) { $src = $cand.FullName; break }
    }
}
if (-not $src) {
    $m = Get-Missing ([IO.Path]::GetFullPath($From))
    $list = ($m | Select-Object -First 3) -join '、'
    throw "这个目录不像 paddle-ocr 的随包件（缺 $list 等 $($m.Count) 项）：$From"
}

Write-Output "源：$src（$((Get-TotalMb $src)) MB）"
Write-Output "目标：$Dest"

# 模型 + 运行时：整体复制（先删再拷，免得残留旧版本的 .node 被先加载）
if (Test-Path $Dest) { Remove-Item -Recurse -Force $Dest }
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
# 只拷用得上的三块：models\ 与 runtime\，README / 许可由仓里那份管
foreach ($part in @('models', 'runtime')) {
    $fromPart = Join-Path $src $part
    if (-not (Test-Path $fromPart)) { throw "源里没有 $part\：$src" }
    Copy-Item -Recurse -Force $fromPart (Join-Path $Dest $part)
}

$missing = Get-Missing $Dest
if ($missing.Count -gt 0) {
    throw ("拷完还是不完整：" + (($missing | Select-Object -First 3) -join '、'))
}
Write-Output "装好：$Dest（$((Get-TotalMb $Dest)) MB）"
Write-Output '生效：不用重装插件 —— ocr 每次按 vendor 目录现找；模型在内存里缓存，改完重启服务端或 gui close → gui open。'
Write-Output '自查：node tools\test-ocr-paddle.mjs'
