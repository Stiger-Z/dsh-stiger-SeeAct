# kd-launch.ps1 —— 产品自己起金蝶云星空主客户端时的**内部优化**（不是用户推荐）
#
# 为什么要有这个脚本（2026-11-20 实测）：
#   金蝶桌面客户端有两个入口，权限行为完全不同：
#     · Kingdee.BOS.DeskClient.Shell.exe（开始菜单/桌面快捷方式走的就是它）清单里是
#       level="highestAvailable" —— 从普通权限进程启动它会**升到管理员**（0x3000）。
#       之后 Windows 的 UIPI 既不让见行给它发鼠标/键盘，也不让它读它的控件树。
#     · K3CloudClient\Kingdee.BOS.XPF.App.exe 清单里是 level="asInvoker" —— 从普通权限进程
#       启动它拿到的是 0x2000，见行能点、能读。（本机 2026-11-20 13:17 实测：pid 19216 = 0x2000）
#   所以「客户端没开」时内部用这个脚本挑入口；起完让人自己登录（密码只有人有）。
#   目标权限比见行高（含报表设计器 Kingdee.BOS.KDSReport.exe）时：停下来向用户要管理员权限，
#   同意后以管理员身份重启见行 / DSH（走 UAC）并复核两端权限；拒绝就结束。不要重试、不要给目标降权。
#
# 0.96.2（2026-11-23 诊断包）两条实测修正：
#   ① **别按窗口认「有没有客户端在跑」**：XPF.App 起来后有几十秒只有「装载中」窗、甚至还没有窗口。
#      旧版按 MainWindowHandle 过滤 → 判成「现在没有客户端在跑」→ 又起一份，
#      12:35 实测就这么留下了两个登录窗（pid 32332 / 29160），后开的那个还把先开的盖住。
#      现在先认**进程**：普通权限的客户端在起就等它，绝不起第二个。
#   ② 回出去的窗口 id 带 pid（`uia:hwnd:<h>:pid:<p>`）：装载中那扇窗随后会被销毁换成登录窗，
#      旧版只回 hwnd，调用方拿着已死的 hwnd 去 see 就 WINDOW_NOT_FOUND（12:35:53 实测）。
#      所以装载中的窗口照报，但必须提醒「按 pid 认，别钉 hwnd」。
#
# 用法：
#   pwsh -File kd-launch.ps1                 # 找客户端，没有就以 asInvoker 起一个，回 pid/权限/窗口
#   pwsh -File kd-launch.ps1 -ProbeOnly      # 只看现在开着什么，不起
#   pwsh -File kd-launch.ps1 -Exe "D:\...\Kingdee.BOS.XPF.App.exe"   # 指定入口（装在别处时）
#   pwsh -File kd-launch.ps1 -TimeoutSec 60
#
# 退出码：0 有可用客户端（普通的）；3 只有管理员权限的（见行点不动）；4 没找到/起不来/还在装载

param(
  [string]$Exe = "",
  [switch]$ProbeOnly,
  [int]$TimeoutSec = 45,
  [switch]$Json
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class KdLaunchNative {
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, int a, out IntPtr t);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr t, int c, IntPtr i, int l, out int r);
  [DllImport("advapi32.dll", SetLastError = true)] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(int a, bool i, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);

  public static int LevelOf(int pid) {
    IntPtr proc = OpenProcess(0x1000, false, pid);
    if (proc == IntPtr.Zero) return -1;
    IntPtr tok = IntPtr.Zero;
    try {
      if (!OpenProcessToken(proc, 0x0008, out tok)) return -1;
      int need = 0; GetTokenInformation(tok, 25, IntPtr.Zero, 0, out need);
      if (need <= 0) return -1;
      IntPtr buf = Marshal.AllocHGlobal(need);
      try {
        int got = 0;
        if (!GetTokenInformation(tok, 25, buf, need, out got)) return -1;
        IntPtr sid = Marshal.ReadIntPtr(buf);
        if (sid == IntPtr.Zero) return -1;
        int count = Marshal.ReadByte(sid, 1);
        if (count <= 0) return -1;
        IntPtr rid = GetSidSubAuthority(sid, (uint)(count - 1));
        if (rid == IntPtr.Zero) return -1;
        return Marshal.ReadInt32(rid);
      } finally { Marshal.FreeHGlobal(buf); }
    } finally {
      if (tok != IntPtr.Zero) CloseHandle(tok);
      CloseHandle(proc);
    }
  }
  public static int SelfLevel() { return LevelOf(System.Diagnostics.Process.GetCurrentProcess().Id); }
}
'@

$script:selfLevel = [KdLaunchNative]::SelfLevel()

function Say($msg) { if (-not $Json) { Write-Host $msg } }

function Get-ClientProcs {
  # 按**进程**认客户端（不按窗口）：见文件头 ① 的说明。
  # asInvoker 那条入口的进程名是 Kingdee.BOS.XPF.App；快捷方式/门户那条是 Kingdee.BOS.DeskClient.Shell。
  $out = New-Object System.Collections.Generic.List[object]
  foreach ($procName in @('Kingdee.BOS.XPF.App', 'Kingdee.BOS.DeskClient.Shell')) {
    foreach ($p in @(Get-Process -Name $procName -ErrorAction SilentlyContinue)) {
      $lvl = [KdLaunchNative]::LevelOf($p.Id)
      $hwnd = [int64]0
      $title = ''
      try {
        $hwnd = $p.MainWindowHandle.ToInt64()
        $title = [string]$p.MainWindowTitle
      } catch { }
      $out.Add([pscustomobject]@{
        pid = $p.Id
        name = $p.ProcessName
        hwnd = $hwnd
        title = $title
        # 带 pid 的 id 才经得起窗口重建：装载中 → 登录 换的是 hwnd，不是 pid
        windowId = $(if ($hwnd -gt 0) { "uia:hwnd:$hwnd:pid:$($p.Id)" } else { '' })
        level = $lvl
        levelText = $(if ($lvl -ge 0) { '0x' + $lvl.ToString('X') } else { '0x?' })
        usable = ($lvl -ge 0 -and $lvl -le $script:selfLevel)
        loading = ($title -match '装载|加载|Loading|启动中')
        ready = ($hwnd -gt 0 -and -not ($title -match '装载|加载|Loading|启动中'))
        asInvoker = ($p.ProcessName -eq 'Kingdee.BOS.XPF.App')
      })
    }
  }
  return ,$out
}

function Describe($c) {
  ('pid={0} {1} {2} 窗口=''{3}''{4}{5}' -f $c.pid, $c.name, $c.levelText, $c.title,
    $(if ($c.windowId) { " $($c.windowId)" } else { '' }),
    $(if ($c.usable) { '' } else { ' ← 比见行高，点不动' }))
}

function ExplainWindow($c, [string]$prefix = '窗口') {
  Say ("{0}：'{1}' 权限={2} {3}" -f $prefix, $c.title, $c.levelText, $c.windowId)
  if ($c.title -match '装载|加载|Loading|启动中') {
    Say '→ 还在装载：这扇窗随后会被销毁换成登录窗，别把 hwnd 钉住 —— 按 pid 认（see shot pid <p> / act listWindows pid <p>）。'
  } elseif ($c.title -match '登录|login') {
    Say '→ 这是登录窗：账号密码由人来输（见行不输不读不存）。登录完再跑 -ProbeOnly 应看到主界面。'
  }
}

Say ("见行这份进程权限：0x{0:X}" -f $script:selfLevel)

$clients = Get-ClientProcs
$xpf = @($clients | Where-Object { $_.asInvoker })
$shell = @($clients | Where-Object { -not $_.asInvoker })
foreach ($c in $clients) { Say ('已在跑：' + (Describe $c)) }

# ① 已经有能点的窗口：直接用这个
$ready = @($xpf | Where-Object { $_.usable -and $_.ready })
if ($ready.Count -gt 0) {
  $use = $ready[0]
  if ($Json) { ($use | ConvertTo-Json -Compress) } else { ExplainWindow $use '可用（普通权限），就用这个' }
  exit 0
}

# ② 普通权限的客户端已经在起（装载中 / 还没窗口）：等它，**绝不再起第二个**
$pending = @($xpf | Where-Object { $_.usable })
if ($pending.Count -gt 0) {
  $ids = @($pending | ForEach-Object { $_.pid })
  Say ("普通权限的客户端已经在起：pid={0} —— 等它的窗口（最多 {1} 秒），不再起第二个。" -f ($ids -join '、'), $TimeoutSec)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $found = $null
  $lastSeen = $null
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 700
    $now = @(Get-ClientProcs) | Where-Object { $ids -contains $_.pid -and $_.asInvoker }
    if (-not $now) { break }
    $lastSeen = @($now)[0]
    $hit = @($now | Where-Object { $_.usable -and $_.ready }) | Select-Object -First 1
    if ($hit) { $found = $hit; break }
  }
  if ($found) {
    if ($Json) { ($found | ConvertTo-Json -Compress) } else { ExplainWindow $found '可用（普通权限）' }
    exit 0
  }
  if ($lastSeen -and $lastSeen.hwnd -gt 0) {
    if ($Json) { ($lastSeen | ConvertTo-Json -Compress) } else { ExplainWindow $lastSeen '还在装载' }
    Say ("→ 别重起（它就在起）：用 pid 认窗口 —— see shot pid {0}" -f $lastSeen.pid)
    exit 4
  }
  Say '✗ 客户端进程在，但一直没窗口。别重起：act listWindows pid <p> 看它有没有窗口，或等人看一眼。'
  exit 4
}

# ③ 只剩管理员权限的入口（门户 Shell.exe）：说清它点不动，但它不用关
if ($shell.Count -gt 0) {
  Say '✗ 开着的只有管理员权限的入口（Kingdee.BOS.DeskClient.Shell）：见行点它一律被 Windows 拦（UIPI），读不到它的控件树。'
  Say '  不用关它 —— 不带 -ProbeOnly 跑一次本脚本，会用 asInvoker 入口再起一个普通权限的客户端（这才点得动）。'
}

if ($ProbeOnly) {
  Say '现在没有可用的（普通权限）客户端在跑（-ProbeOnly 不起）。'
  if ($shell.Count -gt 0) { exit 3 }
  exit 4
}

# 找 asInvoker 入口
$candidates = @()
if ($Exe) { $candidates += $Exe } else {
  $roots = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Kingdee\K3Cloud\DeskClient'),
    (Join-Path $env:ProgramFiles 'Kingdee\K3Cloud\DeskClient'),
    (Join-Path $env:LOCALAPPDATA 'Kingdee\K3Cloud\DeskClient')
  )
  foreach ($root in $roots) {
    if (-not (Test-Path $root)) { continue }
    $candidates += @(Get-ChildItem $root -Recurse -Filter 'Kingdee.BOS.XPF.App.exe' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName)
  }
}
$exe = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $exe) {
  Say '✗ 找不到 Kingdee.BOS.XPF.App.exe；用 -Exe 指定路径（一般在 <安装盘>\Kingdee\K3Cloud\DeskClient\K3CloudClient\ 下）。'
  exit 4
}
Say "以 asInvoker 入口启动：$exe"
$started = Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) -PassThru
Say ("已起：pid={0}（等窗口出现，最多 {1} 秒）" -f $started.Id, $TimeoutSec)

$deadline = (Get-Date).AddSeconds($TimeoutSec)
$found = $null
$lastSeen = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 700
  $me = @(Get-ClientProcs) | Where-Object { $_.pid -eq $started.Id } | Select-Object -First 1
  if (-not $me) { break }
  $lastSeen = $me
  if ($me.hwnd -gt 0 -and -not $me.loading) { $found = $me; break }
}

if (-not $found) {
  if ($lastSeen -and $lastSeen.hwnd -gt 0) {
    if ($Json) { ($lastSeen | ConvertTo-Json -Compress) } else { ExplainWindow $lastSeen '还在装载' }
    Say ("→ 它已经在起，别再起第二个：用 pid 认窗口 —— see shot pid {0}" -f $lastSeen.pid)
    exit 4
  }
  Say ("✗ 客户端起来了（pid={0}）但没等到窗口（可能还在初始化）；别再起第二个 —— 跑 -ProbeOnly 看，或用 pid {0} 认。" -f $started.Id)
  exit 4
}

if (-not $found.usable) {
  Say '✗ 起出来的还是管理员权限（这个入口在这台机器上也被升级了）。'
  Say '  停下来向用户要管理员权限：同意后将见行（DSH 插件里是整个 DSH）以管理员身份重启（走 UAC）并复核两端权限；拒绝就结束。不要重试、不要给目标降权。'
  exit 3
}
if ($Json) { ($found | ConvertTo-Json -Compress) } else { ExplainWindow $found '可用（普通权限）' }
exit 0
