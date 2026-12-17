#requires -Version 7.0
<#
  kd-invoke.ps1 —— 用 UI Automation 直接触发控件（不需要前台、不抢焦点）。
  适用于有 Invoke / SelectionItem / ExpandCollapse 模式的按钮、菜单项、列表行。
  自绘的页签/工具栏没有 Pattern，仍需 kd-click*.ps1。

  用法：
    pwsh -NoProfile -File kd-invoke.ps1 -Name '收款退款单列表'
    pwsh -NoProfile -File kd-invoke.ps1 -Name '收款退款单列表' -DryRun
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Name,
  [switch]$Contains,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$proc = Get-Process -Name 'Kingdee.BOS.XPF.App' | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$cond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)
$wins = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
  [System.Windows.Automation.TreeScope]::Children, $cond)

$target = $null
foreach ($win in $wins) {
  if ($target) { break }
  try {
    $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants,
      [System.Windows.Automation.Condition]::TrueCondition)
  } catch { continue }
  foreach ($el in $all) {
    try {
      $n = $el.Current.Name
      if (-not $n) { continue }
      $ok = if ($Contains) { $n.Contains($Name) } else { $n -eq $Name }
      if (-not $ok) { continue }
      $r = $el.Current.BoundingRectangle
      if ($r.Width -le 0 -or $r.Height -le 0) { continue }
      if ($r.X -lt -10000) { continue }
      $target = $el
      break
    } catch { }
  }
}

if (-not $target) { Write-Host "NOT_FOUND $Name"; exit 4 }
$r = $target.Current.BoundingRectangle
Write-Host ("HIT '{0}' {1} rect={2},{3},{4},{5}" -f $target.Current.Name,
  $target.Current.ControlType.ProgrammaticName, [int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height)

$patterns = @(
  [System.Windows.Automation.InvokePattern]::Pattern,
  [System.Windows.Automation.SelectionItemPattern]::Pattern,
  [System.Windows.Automation.ExpandCollapsePattern]::Pattern
)
foreach ($p in $patterns) {
  $obj = $null
  if ($target.TryGetCurrentPattern($p, [ref]$obj)) {
    $pname = $p.ProgrammaticName
    Write-Host "PATTERN $pname"
    if ($DryRun) { exit 0 }
    if ($p -eq $patterns[0]) { $obj.Invoke() }
    elseif ($p -eq $patterns[1]) { $obj.Select() }
    else { $obj.Expand() }
    Start-Sleep -Milliseconds 700
    Write-Host 'INVOKED'
    exit 0
  }
}
Write-Host 'NO_PATTERN (需要坐标点击)'
exit 5
