# 装 ffmpeg 到本机 DSH 工具目录（SeeAct 的 see 通道用它抓屏：gdigrab）。
#
# 为什么不在 git 仓里带二进制：essentials 构建的 ffmpeg.exe 单个 100.5 MB、GPLv3；
# 塞进仓 = 每次 clone/装插件都多拉 100 MB，公开时还要背 GPL 的分发义务。
# 改成「装的时候一条命令下载」，仓库保持几 MB。
#
# 用法：
#   pwsh -File tools\install-ffmpeg.ps1                  # 在线装（BtbN → gyan.dev 兜底；连接真死掉才换源）
#   pwsh -File tools\install-ffmpeg.ps1 -FromZip <zip>    # 离线：拿别人给的 ffmpeg zip（含 bin\ffmpeg.exe）
#   pwsh -File tools\install-ffmpeg.ps1 -From D:\xxx\ffmpeg.exe   # 离线：直接放一个 exe（最省事）
#   pwsh -File tools\install-ffmpeg.ps1 -Check            # 只体检
#
# 装完不用重装插件：see 每次开采集时现找 ffmpeg（findFfmpeg），gui close → gui open 即生效。
param(
    [string]$From,
    [string]$FromZip,
    [switch]$Check,
    [string]$Dest = (Join-Path $env:USERPROFILE '.dsh\tools\ffmpeg')
)

$ErrorActionPreference = 'Stop'
$ffmpeg = Join-Path $Dest 'bin\ffmpeg.exe'
# 镜像顺序（2026-11-12 实测，同一台机器同一个 100 MB 文件）：
#   BtbN(GitHub) 962 KB/s ≈ 105 s；gyan.dev 74–134 KB/s ≈ 22 min。
# 所以 BtbN 在前。速度护栏**只挡真死掉的连接**（见下面 curl 参数为什么是 30 KB/s / 60 s —— 阈值不能收紧，
# 收紧会把「能下但慢」判死，2026-11-12 线上实测就是这么翻车的）。
$mirrors = @(
    @{ Name = 'BtbN (GitHub)';      Url = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip' },
    @{ Name = 'gyan.dev essentials'; Url = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' }
)

function Test-Ffmpeg {
    param([string]$Path)
    if (-not (Test-Path $Path)) { return $null }
    $v = & $Path -hide_banner -version 2>&1 | Select-Object -First 1
    return "$v"
}

# 解压 zip。**不用 Expand-Archive**：它的 `-Force` 走
# `[IO.Compression.ZipFileExtensions]::ExtractToDirectory($zip, $dest, $true)` 三参数重载，
# 而从某些父进程继承来的 PowerShell 5.1 会话里该重载加载不到（宿主加载的模块版本不同）→
# `Expand-Archive : 找不到 ExtractToDirectory 的重载，参数数目为: 3`（MethodCountCouldNotFindBest），
# 但同一脚本手动跑却正常。2026-11-12 实测复现：安装器用
# `Start-Process -WindowStyle Hidden -RedirectStandardOutput` 调本脚本时必炸。
# 改用 2 参数的 ZipFile::ExtractToDirectory：所有 .NET 4.x 都有，快且不依赖 PS 模块。
function Expand-Zip([string]$Zip, [string]$Destination) {
    if (Test-Path $Destination) { Remove-Item -Recurse -Force $Destination -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Force -Path $Destination | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
    [System.IO.Compression.ZipFile]::ExtractToDirectory($Zip, $Destination)
}

# ---- 1) 已在位？ ----
$have = Test-Ffmpeg $ffmpeg
if ($have) {
    Write-Output "已装：$ffmpeg"
    Write-Output "版本：$have"
    if ($Check) { exit 0 }
    Write-Output '（要覆盖/重装，先删掉这个目录再跑本脚本）'
    exit 0
}
if ($Check) {
    Write-Output "没有 ffmpeg：$ffmpeg"
    Write-Output 'see 通道会报 ENOENT；跑本脚本（不加 -Check）装它。'
    exit 1
}

# ---- 2b) 离线：别人给的 zip（离线包 payload 就是这条路） ----
if ($FromZip) {
    if (-not (Test-Path $FromZip)) { throw "找不到 $FromZip" }
    $tmp2 = Join-Path $env:TEMP ('ffmpeg-zip-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    Expand-Zip $FromZip $tmp2
    $found2 = Get-ChildItem $tmp2 -Recurse -Filter 'ffmpeg.exe' -File | Select-Object -First 1
    if (-not $found2) { throw "压缩包里没找到 ffmpeg.exe：$FromZip" }
    New-Item -ItemType Directory -Force -Path (Join-Path $Dest 'bin') | Out-Null
    Copy-Item -Force $found2.FullName (Join-Path $Dest 'bin\ffmpeg.exe')
    $probe2 = Get-ChildItem $tmp2 -Recurse -Filter 'ffprobe.exe' -File | Select-Object -First 1
    if ($probe2) { Copy-Item -Force $probe2.FullName (Join-Path $Dest 'bin\ffprobe.exe') }
    Remove-Item -Recurse -Force $tmp2 -ErrorAction SilentlyContinue
    $v = Test-Ffmpeg (Join-Path $Dest 'bin\ffmpeg.exe')
    if (-not $v) { throw '解压过去跑不起来，检查杀软是否拦了' }
    Write-Output "装好（离线 zip）：$Dest\bin\ffmpeg.exe"
    Write-Output "版本：$v"
    exit 0
}

# ---- 2) 离线：直接放一个别人给的 exe ----
if ($From) {
    if (-not (Test-Path $From)) { throw "找不到 $From" }
    New-Item -ItemType Directory -Force -Path (Join-Path $Dest 'bin') | Out-Null
    Copy-Item -Force $From $ffmpeg
    $v = Test-Ffmpeg $ffmpeg
    if (-not $v) { throw "拷过去跑不起来：$ffmpeg（可能不是 Windows 版 ffmpeg.exe）" }
    Write-Output "装好：$ffmpeg"
    Write-Output "版本：$v"
    exit 0
}

# ---- 3) 在线下载（按镜像顺序试） ----
$tmp = Join-Path $env:TEMP ('ffmpeg-dl-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$zip = Join-Path $tmp 'ffmpeg.zip'
$ok = $null
foreach ($m in $mirrors) {
    Write-Output "下载：$($m.Name) → $($m.Url)"
    try {
        # 100 MB 级文件：走 curl（PS 5.1 的 Invoke-WebRequest 慢且吃内存）
        # 护栏 = --speed-limit 30000 --speed-time 60：连续 60 s 平均低于 30 KB/s 才判死换源。
        # **别收紧**：11-12 线上实测设成 150 KB/s / 20 s 后，gyan 正落在 74–134 KB/s 区间被判死（curl exit 28），
        # BtbN 的网络抖动也被判死 —— 「慢一点但能下」远好过「干脆不下」；真慢到 20 分钟该由人决定换离线包。
        $curl = (Get-Command curl.exe -ErrorAction SilentlyContinue).Source
        if (-not $curl) { $curl = 'curl.exe' }
        & $curl -L --fail --retry 2 --connect-timeout 20 --speed-limit 30000 --speed-time 60 -o $zip $m.Url
        if ($LASTEXITCODE -ne 0) { throw "curl exit $LASTEXITCODE" }
        if ((Get-Item $zip).Length -lt 10MB) { throw '下载到的文件太小，可能不是压缩包' }
        $ok = $m; break
    } catch {
        Write-Output "  失败：$($_.Exception.Message)"
        Remove-Item -Force $zip -ErrorAction SilentlyContinue
    }
}
if (-not $ok) {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    throw '两个源都下载失败（国内网络常见）。改用离线：把别人机器上的 ffmpeg.exe 拷来，跑 -From <路径>。'
}

# ---- 4) 解压 + 摊平：包里是 ffmpeg-*/bin/ffmpeg.exe ----
Write-Output '解压…'
$ex = Join-Path $tmp 'x'
Expand-Zip $zip $ex
$found = Get-ChildItem $ex -Recurse -Filter 'ffmpeg.exe' -File | Select-Object -First 1
if (-not $found) { throw '压缩包里没找到 bin\ffmpeg.exe' }
New-Item -ItemType Directory -Force -Path (Join-Path $Dest 'bin') | Out-Null
Copy-Item -Force $found.FullName (Join-Path $Dest 'bin\ffmpeg.exe')
# ffprobe 有用就顺带（不是必须）
$probe = Get-ChildItem $ex -Recurse -Filter 'ffprobe.exe' -File | Select-Object -First 1
if ($probe) { Copy-Item -Force $probe.FullName (Join-Path $Dest 'bin\ffprobe.exe') }
Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue

$v = Test-Ffmpeg (Join-Path $Dest 'bin\ffmpeg.exe')
if (-not $v) { throw '装完跑不起来，检查杀软是否拦了' }
Write-Output "装好：$Dest\bin\ffmpeg.exe"
Write-Output "版本：$v"
Write-Output '生效：gui close → gui open（不用重装插件）'
