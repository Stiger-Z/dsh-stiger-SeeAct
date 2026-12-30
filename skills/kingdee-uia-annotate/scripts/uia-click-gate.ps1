#requires -Version 7.0
<#
  uia-click-gate.ps1 - 带命中校验的点击闸门（支持金蝶弹出的独立对话框）

  找目标：默认遍历该进程的所有顶层窗口；给 -WindowTitlePattern 时，
          用 EnumWindows 按标题找到那个窗口，再 AutomationElement.FromHandle 进去找。
          （金蝶的弹出对话框在 UIA 里不一定作为桌面顶层窗口出现，所以需要这条路径。）

  放行条件（任一不满足即中止，绝不盲点）：
    1. 控件名精确匹配，且矩形在屏幕内
    2. click_at 坐标下 FromPoint 反查到的控件链里包含目标名
    3. -Execute 时：目标所在顶层窗口必须真的拿到前台
    4. 激活后重新取矩形、重新命中校验

  默认 dry-run（只校验不点），加 -Execute 才点。
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Name,
  [string]$ProcessName = 'Kingdee.BOS.XPF.App',
  [string]$WindowTitlePattern = '',
  [switch]$Execute
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$sig = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class MG {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  public static string Title(IntPtr h) { var sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
  public static void Click(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(60);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(30);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
  }
}
'@
if (-not ('MG' -as [type])) { Add-Type -TypeDefinition $sig }

$proc = Get-Process -Name $ProcessName | Select-Object -First 1

$rep = [ordered]@{ target = $Name }

# ---- 确定搜索根：要么按标题找到的窗口，要么进程的所有顶层窗口 ----
$roots = New-Object System.Collections.ArrayList
$forcedHwnd = $null
if ($WindowTitlePattern) {
  $want = New-Object System.Collections.ArrayList
  $cb = [MG+EnumProc]{
    param($h, $l)
    if (-not [MG]::IsWindowVisible($h)) { return $true }
    $wp = [uint32]0
    [void][MG]::GetWindowThreadProcessId($h, [ref]$wp)
    if ($wp -ne $script:procId) { return $true }
    $t = [MG]::Title($h)
    if ($t -match $script:titlePat) { [void]$script:want.Add($h) }
    return $true
  }
  $script:procId = $proc.Id
  $script:titlePat = $WindowTitlePattern
  $script:want = $want
  [void][MG]::EnumWindows($cb, [IntPtr]::Zero)
  if ($want.Count -eq 0) { $rep.verdict = 'WINDOW_NOT_FOUND'; $rep | ConvertTo-Json -Compress; exit 2 }
  foreach ($h in $want) { [void]$roots.Add([System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$h)) }
  $forcedHwnd = [IntPtr]$want[0]
  $rep.window = [MG]::Title([IntPtr]$want[0])
} else {
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)
  $wins = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
    [System.Windows.Automation.TreeScope]::Children, $cond)
  foreach ($w in $wins) { [void]$roots.Add($w) }
  $rep.windows = $wins.Count
}

$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$hits = New-Object System.Collections.ArrayList
$script:n = 0
function Walk($el, $d) {
  if ($null -eq $el -or $script:n -gt 8000) { return }
  $script:n++
  try { if ($el.Current.Name -eq $Name) { [void]$script:hits.Add($el) } } catch { }
  if ($d -ge 25) { return }
  $c = $walker.GetFirstChild($el)
  while ($null -ne $c) { Walk $c ($d + 1); $c = $walker.GetNextSibling($c) }
}
foreach ($r in $roots) { Walk $r 0 }

$rep.found = $hits.Count
if ($hits.Count -eq 0) { $rep.verdict = 'NOT_FOUND'; $rep | ConvertTo-Json -Compress; exit 0 }

$t = $null
foreach ($h in $hits) {
  $r0 = $h.Current.BoundingRectangle
  if ($r0.Width -gt 2 -and $r0.Height -gt 2 -and $r0.X -ge 0 -and $r0.Y -ge 0) { $t = $h; break }
}
if ($null -eq $t) { $t = $hits[0] }

function Get-TopWindow($el) {
  $cur = $el
  for ($i = 0; $i -lt 30; $i++) {
    $p = $walker.GetParent($cur)
    if ($null -eq $p) { return $cur }
    $cur = $p
  }
  return $cur
}

function Get-HitChain($x, $y) {
  $pt = New-Object System.Windows.Point($x, $y)
  $under = [System.Windows.Automation.AutomationElement]::FromPoint($pt)
  $chain = @()
  $cur = $under
  for ($i = 0; $i -lt 6 -and $null -ne $cur; $i++) {
    try {
      $nm = $cur.Current.Name
      $ty = $cur.Current.ControlType.ProgrammaticName -replace 'ControlType\.', ''
      if ($nm) { $chain += "${ty}:$nm" }
      if ($nm -eq $Name) { break }
    } catch { }
    $cur = $walker.GetParent($cur)
  }
  return ($chain -join ' < ')
}

$r = $t.Current.BoundingRectangle
$cx = [int]($r.X + $r.Width / 2)
$cy = [int]($r.Y + $r.Height / 2)
$rep.type = $t.Current.ControlType.ProgrammaticName -replace 'ControlType\.', ''
$rep.rect = "$([int]$r.X),$([int]$r.Y),$([int]$r.Width),$([int]$r.Height)"
$rep.click_at = "$cx,$cy"

$top = Get-TopWindow $t
# UIA 元素的 NativeWindowHandle 可能只是子 HWND，统一归一化到顶层窗口
$hwnd = [MG]::GetAncestor([IntPtr]$top.Current.NativeWindowHandle, 2)
if ($hwnd -eq [IntPtr]::Zero) { $hwnd = [IntPtr]$proc.MainWindowHandle }
# 指定了 -WindowTitlePattern 时，期望的前台窗口就是那个对话框本身
if ($null -ne $forcedHwnd) { $hwnd = $forcedHwnd }
$rep.top_window = $top.Current.Name
$rep.top_hwnd = ('0x{0:X}' -f $hwnd.ToInt64())
$rep.foreground = ([MG]::GetForegroundWindow() -eq $hwnd)
$rep.hit_chain = Get-HitChain $cx $cy
$ok = $rep.hit_chain -match [regex]::Escape($Name)

if (-not $Execute) {
  # dry-run：窗口不在前台时，命中链反映的是"当前最上层"的窗口，仅供参考
  $rep.verdict = if ($ok) { 'PASS' } elseif (-not $rep.foreground) { 'NOT_FOREGROUND' } else { 'MISMATCH' }
  $rep.mode = 'dry-run (no click)'
  $rep | ConvertTo-Json -Compress
  exit 0
}

# ---- 先把目标窗口抬到前台，再校验前台是否真的成功 ----
[void][MG]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 350
$fg = [MG]::GetForegroundWindow()
if ($fg -ne $hwnd) {
  $rep.mode = 'aborted'
  $rep.verdict = 'FOREGROUND_FAIL'
  $rep.foreground_now = ('0x{0:X}' -f $fg.ToInt64())
  $rep | ConvertTo-Json -Compress
  exit 4
}

# ---- 前台确认后重新取矩形、重新命中校验 ----
$r2 = $t.Current.BoundingRectangle
$cx = [int]($r2.X + $r2.Width / 2)
$cy = [int]($r2.Y + $r2.Height / 2)
$rep.click_at2 = "$cx,$cy"
$rep.hit_chain2 = Get-HitChain $cx $cy
if ($rep.hit_chain2 -notmatch [regex]::Escape($Name)) {
  $rep.mode = 'aborted'
  $rep.verdict = 'MISMATCH'
  $rep | ConvertTo-Json -Compress
  exit 5
}
$rep.verdict = 'PASS'

[MG]::Click($cx, $cy)
$rep.mode = 'clicked'
$rep | ConvertTo-Json -Compress
