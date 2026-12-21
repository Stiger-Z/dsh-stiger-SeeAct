#requires -Version 7.0
<#
  kd-filter.ps1 —— 金蝶「列表过滤」方案：另存 / 改条件 / 选复合框 / 数行，四件事一次说清。

  为什么单独一个脚本：这套流程 2026-11-17 实测走了十几轮才通，卡点全在
  「表格单元格没进编辑态」「浮层下拉点不准」「方案存成空的所以没过滤」这三类，
  每次重来一遍太贵。下面的动作把每一步的前台保障、等待、校验都钉死。

  用法（坐标一律是屏幕坐标，UIA 的 rect x,y 直接可用）：

    # 1) 另存一个个人过滤方案（系统预设方案不允许改）
    pwsh -NoProfile -File kd-filter.ps1 -Action saveAs -Name '采购订单-采购日期本周'

    # 2) 条件表里一个单元格：点进编辑态 → 粘贴字段名（分两步，别一次做完）
    pwsh -NoProfile -File kd-filter.ps1 -Action field -Text '采购日期' -CellX 911 -CellY 455
    #    看到候选弹出后，量出候选中心，再点它：
    pwsh -NoProfile -File kd-filter.ps1 -Action candidate -CandX 912 -CandY 521

    # 3) 复合框按键盘选第 N 项（Home → ↓×(N-1) → Enter）
    pwsh -NoProfile -File kd-filter.ps1 -Action combo -Steps 5 -CellX 1082 -CellY 492

    # 4) 读列表状态栏「共 N 行」：裁一张小图，用 read_image 看
    pwsh -NoProfile -File kd-filter.ps1 -Action rows

  所有动作先打印 HIT 行（命中什么、点在哪个像素），加 -DryRun 只打印不动手。
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('saveAs', 'field', 'candidate', 'combo', 'rows')][string]$Action,

  # 目标窗口 hwnd：省略 = 金蝶主窗口（用于过滤对话框，把对话框 hwnd 传进来）
  [int]$Hwnd = 0,

  # saveAs / field
  [string]$Name = '',
  [string]$Text = '',

  # field / combo：要操作的单元格（屏幕坐标，中心点）
  [int]$CellX = 0,
  [int]$CellY = 0,

  # field：候选列表里那一条（不给就只粘贴，不动鼠标）
  [int]$CandX = 0,
  [int]$CandY = 0,

  # combo：第几项（1 起，与下拉列表的显示顺序一致）
  [int]$Steps = 1,

  # rows：屏幕右下角裁多宽多高
  [int]$Width = 900,
  [int]$Height = 44,

  [int]$SettleMs = 400,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes -ErrorAction SilentlyContinue
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KdFilter {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@

$VK = @{ 'ctrl' = 0x11; 'a' = 0x41; 'v' = 0x56; 'home' = 0x24; 'down' = 0x28; 'up' = 0x26; 'enter' = 0x0D; 'esc' = 0x1B }

function Get-KdWindow {
  $proc = Get-Process -Name 'Kingdee.BOS.XPF.App' -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if (-not $proc) { return $null }
  return $proc
}

# 前置：图标化先恢复；抢不到前台就抬 Z 序再抢。返回 $true 表示确实在前台。
# 2026-11-20：原来的「最小化(6) → 还原(9)」会把**已最大化**的窗口还原成普通大小，
# 而脚本照样返回成功 —— 用户的最大化被他看不见的一步改掉了。现在只抬 Z 序，
# 并保证原本最大的窗口走的时候还是最大化。
function Assert-Foreground([IntPtr]$h) {
  $zoomBefore = [KdFilter]::IsZoomed($h)
  if ([KdFilter]::IsIconic($h)) { [void][KdFilter]::ShowWindow($h, 9); Start-Sleep -Milliseconds 200 }
  [void][KdFilter]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 250
  if ([KdFilter]::GetForegroundWindow() -ne $h) {
    [void][KdFilter]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, 0x13)  # HWND_TOP, NOSIZE|NOMOVE|NOACTIVATE
    Start-Sleep -Milliseconds 120
    [void][KdFilter]::SetForegroundWindow($h); Start-Sleep -Milliseconds 250
  }
  if ($zoomBefore -and -not [KdFilter]::IsZoomed($h)) {
    [void][KdFilter]::ShowWindow($h, 3); Start-Sleep -Milliseconds 200
  }
  return ([KdFilter]::GetForegroundWindow() -eq $h)
}

function Invoke-Click([int]$x, [int]$y) {
  [void][KdFilter]::SetCursorPos($x, $y)
  Start-Sleep -Milliseconds 60
  [KdFilter]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [KdFilter]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
}

# 按键：只用 keybd_event（SendKeys 会被剪贴板管理器之类抢走，2026-11-17 实测踩过）
function Send-Vk([string]$name, [switch]$DownOnly) {
  $vk = $VK[$name.ToLower()]
  if (-not $vk) { throw "unknown key $name" }
  [KdFilter]::keybd_event([byte]$vk, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 35
  if (-not $DownOnly) { [KdFilter]::keybd_event([byte]$vk, 0, 2, [IntPtr]::Zero) }
  Start-Sleep -Milliseconds 35
}

$proc = Get-KdWindow
if (-not $proc) { Write-Host 'NO_KINGDEE_WINDOW'; exit 2 }
$winHwnd = if ($Hwnd -ne 0) { [IntPtr]$Hwnd } else { $proc.MainWindowHandle }
Write-Host ("TARGET hwnd={0} pid={1} title='{2}'" -f $winHwnd, $proc.Id, $proc.MainWindowTitle)

switch ($Action) {

  # ---------------------------------------------------------------- 另存过滤方案
  'saveAs' {
    if (-not $Name) { Write-Host 'NEED -Name（方案名）'; exit 1 }
    if (-not (Assert-Foreground $winHwnd)) { Write-Host 'FOREGROUND_FAIL'; exit 3 }
    Write-Host "STEP 1/4 点「另存」（过滤对话框工具条左侧）"
    # 「另存」在过滤对话框左上，靠名字找比坐标稳；找不到再退回坐标
    $cond = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)
    $dlg = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
      [System.Windows.Automation.TreeScope]::Children, $cond)
    $hit = $null
    if ($dlg) {
      $btns = $dlg.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      foreach ($b in $btns) {
        try {
          $n = $b.Current.Name
          if ($n -eq '另存' -and $b.Current.ControlType.ProgrammaticName -eq 'ControlType.Button') {
            $r = $b.Current.BoundingRectangle
            if ($r.Width -gt 0) { $hit = [pscustomobject]@{ X = [int]$r.X; Y = [int]$r.Y; W = [int]$r.Width; H = [int]$r.Height }; break }
          }
        } catch { }
      }
    }
    if (-not $hit) { Write-Host 'NOT_FOUND 另存（先确认「列表过滤」对话框在前台）'; exit 4 }
    $cx = $hit.X + [int]($hit.W / 2); $cy = $hit.Y + [int]($hit.H / 2)
    Write-Host ("HIT 另存 rect={0},{1},{2},{3} center={4},{5}" -f $hit.X, $hit.Y, $hit.W, $hit.H, $cx, $cy)
    if ($DryRun) { break }
    Invoke-Click $cx $cy
    Start-Sleep -Milliseconds 900
    Write-Host "STEP 2/4 在新对话框里填方案名（先点输入框，再 ctrl+v）"
    Write-Host '  提示：新对话框的输入框坐标用 act find 拿（windowTitle:"过滤方案另存"），这里用 -DryRun 先看现场'
    Write-Host '  ⚠ 名字输入完成后，用 act({action:"click",name:"确定",windowTitle:"过滤方案另存"}) 收尾'
  }

  # ---------------------------------------------------------------- 条件表格里填字段
  'field' {
    if (-not $Text) { Write-Host 'NEED -Text（字段名，如 采购日期）'; exit 1 }
    if ($CellX -le 0 -or $CellY -le 0) { Write-Host 'NEED -CellX -CellY（字段单元格中心，屏幕坐标）'; exit 1 }
    Write-Host ("HIT 字段单元格 {0},{1} 文本='{2}'" -f $CellX, $CellY, $Text)
    if (-not (Assert-Foreground $winHwnd)) { Write-Host 'FOREGROUND_FAIL'; exit 3 }
    if ($DryRun) { break }
    Invoke-Click $CellX $CellY          # ① 进编辑态（白框 + 光标）
    Start-Sleep -Milliseconds 350
    Send-Vk 'ctrl' -DownOnly
    Send-Vk 'a'
    [KdFilter]::keybd_event(0x11, 0, 2, [IntPtr]::Zero)   # 松 ctrl
    Set-Clipboard -Value $Text          # ② 粘贴：act type 的粘贴对未进编辑态的单元格会被丢掉
    Start-Sleep -Milliseconds 150
    Send-Vk 'ctrl' -DownOnly
    Send-Vk 'v'
    [KdFilter]::keybd_event(0x11, 0, 2, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 800       # ③ 等检索下拉出来（浮层是独立窗口，别急着判定失败）
    Write-Host 'PASTED —— 检索候选应已弹出；看它用 see({action:"shot",scope:"desktop"})'
    Write-Host '  下一步：-Action candidate -CandX <候选中心x> -CandY <y>（别再点一次单元格：'
    Write-Host '  候选弹层开着时再点单元格，金蝶会当成「新行插入」，条件表就多一条空条件）'
    Write-Host '  反例：按 Enter 会把没绑定的字段名清掉，别按'
  }

  # ---------------------------------------------------------------- 点掉检索候选
  'candidate' {
    if ($CandX -le 0 -or $CandY -le 0) { Write-Host 'NEED -CandX -CandY（候选那一条的中心，屏幕坐标，可以用 see shot scope:desktop 量）'; exit 1 }
    Write-Host ("HIT 候选点 {0},{1}（只点这一下，不重复碰单元格）" -f $CandX, $CandY)
    if (-not (Assert-Foreground $winHwnd)) { Write-Host 'FOREGROUND_FAIL'; exit 3 }
    if ($DryRun) { break }
    Invoke-Click $CandX $CandY
    Start-Sleep -Milliseconds ($SettleMs + 300)
    Write-Host ("CLICKED_CANDIDATE {0},{1} —— 看单元格文字确认字段绑上了" -f $CandX, $CandY)
  }

  # ---------------------------------------------------------------- 复合框键盘选值
  'combo' {
    if ($Steps -lt 1 -or $Steps -gt 20) { Write-Host 'NEED -Steps 1..20（列表第几项）'; exit 1 }
    if ($CellX -le 0 -or $CellY -le 0) { Write-Host 'NEED -CellX -CellY（复合框单元格中心，屏幕坐标）'; exit 1 }
    Write-Host ("HIT 复合框单元格 {0},{1} → 选第 {2} 项" -f $CellX, $CellY, $Steps)
    if (-not (Assert-Foreground $winHwnd)) { Write-Host 'FOREGROUND_FAIL'; exit 3 }
    if ($DryRun) { break }
    Invoke-Click $CellX $CellY          # ① 点开下拉
    Start-Sleep -Milliseconds 400
    Send-Vk 'home'                      # ② 回第一项：↓ 从当前值开始走，当前值在列表中部时步数会错
    Start-Sleep -Milliseconds 120
    for ($i = 1; $i -lt $Steps; $i++) { Send-Vk 'down' }
    Start-Sleep -Milliseconds 150
    Send-Vk 'enter'                     # ③ 确认
    Start-Sleep -Milliseconds $SettleMs
    Write-Host ("CHOSEN 第 {0} 项（看单元格文字确认；不对就 -Steps 换个值重来）" -f $Steps)
  }

  # ---------------------------------------------------------------- 读状态栏行数
  'rows' {
    # 最小化的窗口 GetWindowRect 回的是 -32000 那种哨兵坐标，先恢复再量
    if ([KdFilter]::IsIconic($winHwnd)) { [void][KdFilter]::ShowWindow($winHwnd, 9); Start-Sleep -Milliseconds 400 }
    $r = New-Object KdFilter+RECT
    if (-not [KdFilter]::GetWindowRect($winHwnd, [ref]$r)) { Write-Host 'GET_RECT_FAIL'; exit 4 }
    if ($r.Left -lt -10000 -or $r.Bottom -le $r.Top) {
      Start-Sleep -Milliseconds 600
      if (-not [KdFilter]::GetWindowRect($winHwnd, [ref]$r)) { Write-Host 'GET_RECT_FAIL'; exit 4 }
    }
    if ($r.Left -lt -10000) { Write-Host 'WINDOW_OFFSCREEN（窗口最小化/移出屏幕了，先 kd-dlg-click -RaiseOnly 抬到前台）'; exit 5 }
    $w = [Math]::Min($Width, $r.Right - $r.Left)
    $x = $r.Right - $w
    $y = $r.Bottom - $Height - 2
    $out = Join-Path ([System.IO.Path]::GetTempPath()) ("kd-rows-{0}.png" -f (Get-Date -Format 'HHmmss'))
    $bmp = New-Object System.Drawing.Bitmap($w, $Height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $Height)))
    $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    Write-Host ("ROWS_IMAGE {0} region={1},{2},{3}x{4}" -f $out, $x, $y, $w, $Height)
    Write-Host '  用 read_image 看这张图；判据是状态栏的「共 N 行」——过滤前 10 行、过滤后 1 行，数字对不上就是方案没生效'
  }
}
