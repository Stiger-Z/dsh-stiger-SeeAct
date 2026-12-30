#requires -Version 7.0
<#
  uia-locate.ps1 - 按控件名批量取矩形（只读，不点任何东西）。
  够用就用于标注：给一组名字，返回每个名字第一个「屏幕内」控件的矩形。

  用法：
    pwsh -NoProfile -File uia-locate.ps1 -Names '单据类型,单据编号,业务日期' -OutFile D:\Temp\rects.json
    pwsh -NoProfile -File uia-locate.ps1 -Names '单据类型' -WindowTitlePattern '列表过滤' -OutFile x.json
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Names,
  [string]$ProcessName = 'Kingdee.BOS.XPF.App',
  [string]$WindowTitlePattern = '',
  [string]$OutFile = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$sig = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class LW {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static string Title(IntPtr h) { var sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
}
'@
if (-not ('LW' -as [type])) { Add-Type -TypeDefinition $sig }

$wanted = $Names -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }
$proc = Get-Process -Name $ProcessName | Select-Object -First 1

$roots = New-Object System.Collections.ArrayList
if ($WindowTitlePattern) {
  $hit = New-Object System.Collections.ArrayList
  $script:want = $hit
  $script:procId = $proc.Id
  $script:pat = $WindowTitlePattern
  $cb = [LW+EnumProc]{
    param($h, $l)
    if (-not [LW]::IsWindowVisible($h)) { return $true }
    $wp = [uint32]0
    [void][LW]::GetWindowThreadProcessId($h, [ref]$wp)
    if ($wp -ne $script:procId) { return $true }
    if ([LW]::Title($h) -match $script:pat) { [void]$script:want.Add($h) }
    return $true
  }
  [void][LW]::EnumWindows($cb, [IntPtr]::Zero)
  foreach ($h in $hit) { [void]$roots.Add([System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$h)) }
} else {
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)
  $wins = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
    [System.Windows.Automation.TreeScope]::Children, $cond)
  foreach ($w in $wins) { [void]$roots.Add($w) }
}

$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$found = @{}
$script:n = 0
function Walk($el, $d) {
  if ($null -eq $el -or $script:n -gt 9000) { return }
  $script:n++
  try {
    $nm = $el.Current.Name
    if ($nm -and ($script:wantedSet.Contains($nm)) -and (-not $script:found.ContainsKey($nm))) {
      $r = $el.Current.BoundingRectangle
      if ($r.Width -gt 2 -and $r.Height -gt 2 -and $r.X -ge 0 -and $r.Y -ge 0) {
        $script:found[$nm] = [pscustomobject]@{
          name = $nm
          type = $el.Current.ControlType.ProgrammaticName -replace 'ControlType\.', ''
          x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height
        }
      }
    }
  } catch { }
  if ($d -ge 25) { return }
  $c = $walker.GetFirstChild($el)
  while ($null -ne $c) { Walk $c ($d + 1); $c = $walker.GetNextSibling($c) }
}
$script:wantedSet = New-Object 'System.Collections.Generic.HashSet[string]'
foreach ($w in $wanted) { [void]$script:wantedSet.Add($w) }
$script:found = $found
foreach ($r in $roots) { Walk $r 0 }

$out = @()
foreach ($n in $wanted) {
  if ($found.ContainsKey($n)) { $out += $found[$n] }
  else { $out += [pscustomobject]@{ name = $n; type = 'MISS'; x = -1; y = -1; w = 0; h = 0 } }
}
$json = $out | ConvertTo-Json -Depth 4
if ($OutFile) { $json | Set-Content -Path $OutFile -Encoding UTF8; Write-Host "WROTE $OutFile" }
$json
