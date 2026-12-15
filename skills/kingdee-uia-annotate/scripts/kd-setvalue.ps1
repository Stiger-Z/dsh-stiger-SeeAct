#requires -Version 7.0
<#
  kd-setvalue.ps1 —— 把金蝶里某个 Edit 的值批量改成指定值（走 UIA ValuePattern，不需要点击/键盘）。

  用法：
    # 把 y 在 180~200、当前值=0 的 Edit 都设成 2026
    pwsh -NoProfile -File kd-setvalue.ps1 -WhereValue '0' -YMin 180 -YMax 200 -Value '2026'
    # 按 AutomationId 设值
    pwsh -NoProfile -File kd-setvalue.ps1 -AutomationId 'FYear' -Value '2026'
#>
[CmdletBinding()]
param(
  [string]$WhereValue,
  [string]$AutomationId,
  [int]$YMin = -99999,
  [int]$YMax = 99999,
  [Parameter(Mandatory = $true)][string]$Value,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$proc = Get-Process -Name 'Kingdee.BOS.XPF.App' -ErrorAction Stop | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$cond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)
$win = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
  [System.Windows.Automation.TreeScope]::Children, $cond)
if ($null -eq $win) { Write-Host 'WINDOW_NOT_FOUND'; exit 2 }

$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants,
  [System.Windows.Automation.Condition]::TrueCondition)
$n = 0
foreach ($el in $all) {
  try {
    if ($el.Current.ControlType.ProgrammaticName -notmatch 'Edit') { continue }
    $r = $el.Current.BoundingRectangle
    if ($r.Y -lt $YMin -or $r.Y -gt $YMax) { continue }
    if ($r.X -lt -10000) { continue }
    $vp = $null
    if (-not $el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) { continue }
    $cur = $vp.Current.Value
    if ($WhereValue -and $cur -ne $WhereValue) { continue }
    if ($AutomationId -and $el.Current.AutomationId -ne $AutomationId) { continue }
    $n++
    Write-Host ("SET '{0}' aid={1} rect={2},{3},{4},{5} old='{6}' -> '{7}'" -f $el.Current.Name, $el.Current.AutomationId,
      [int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height, $cur, $Value)
    if (-not $DryRun) { $vp.SetValue($Value) }
  } catch { }
}
if ($n -eq 0) { Write-Host 'NO_MATCH'; exit 4 }
Write-Host "DONE $n"
