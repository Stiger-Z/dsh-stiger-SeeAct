#requires -Version 7.0
<#
  uia-dump.ps1 - dump the UI Automation tree of a native app window, with bounding
  rectangles (physical px). Used to judge whether a client app exposes usable
  structure for precise annotation / automation.

  Usage: pwsh -NoProfile -File uia-dump.ps1 -ProcessName Kingdee.BOS.XPF.App
  Output: <TEMP>\uia-dump.txt (tab separated: depth, type, name, aid, class, L,T,W,H)
#>
[CmdletBinding()]
param(
  [string]$ProcessName = 'Kingdee.BOS.XPF.App',
  [int]$MaxNodes = 4000,
  [string]$OutFile
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

if (-not $OutFile) { $OutFile = Join-Path $env:TEMP 'uia-dump.txt' }

$proc = Get-Process -Name $ProcessName -ErrorAction Stop | Select-Object -First 1
Write-Host "PID $($proc.Id) $($proc.MainWindowTitle)"

$cond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)
$win = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
  [System.Windows.Automation.TreeScope]::Children, $cond)
if ($null -eq $win) { Write-Host 'WINDOW_NOT_FOUND'; exit 2 }

$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$lines = New-Object System.Collections.Generic.List[string]
$count = 0

function Walk($el, $depth) {
  if ($null -eq $el -or $script:count -ge $MaxNodes) { return }
  $script:count++
  try {
    $name = $el.Current.Name
    $type = $el.Current.ControlType.ProgrammaticName -replace 'ControlType\.', ''
    $aid = $el.Current.AutomationId
    $cls = $el.Current.ClassName
    $r = $el.Current.BoundingRectangle
    $line = '{0}`t{1}`t{2}`t{3}`t{4}`t{5},{6},{7},{8}' -f $depth, $type, ($name -replace '[\t\r\n]', ' '), $aid, $cls,
      [int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height
    $script:lines.Add($line)
  } catch { }

  if ($depth -ge 30) { return }
  $child = $walker.GetFirstChild($el)
  while ($null -ne $child) {
    Walk $child ($depth + 1)
    if ($script:count -ge $MaxNodes) { break }
    $child = $walker.GetNextSibling($child)
  }
}

Walk $win 0
$lines | Set-Content -Path $OutFile -Encoding UTF8
Write-Host ("NODES {0} -> {1}" -f $count, $OutFile)
