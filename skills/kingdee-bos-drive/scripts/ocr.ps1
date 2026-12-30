param(
  [Parameter(Mandatory=$true)][string]$Path,
  [string]$Lang = "zh-Hans",
  [int]$MinWordLen = 1
)
# Windows.Media.Ocr wrapper: PNG/JPG/... -> JSON {lines:[{t,x,y,w,h}], words:[...]}
# Coordinates are pixels of the input image (top-left origin).
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($op, $type) {
  $task = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  return $task.Result
}

$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]

$file    = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream  = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap  = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

$engine = $null
try {
  $language = New-Object Windows.Globalization.Language $Lang
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
} catch { $engine = $null }
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $engine) { Write-Output '{"error":"no-ocr-engine"}'; exit 2 }

$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

$lines = @()
foreach ($line in $result.Lines) {
  $xs = @(); $ys = @(); $xe = @(); $ye = @()
  foreach ($w in $line.Words) {
    $r = $w.BoundingRect
    $xs += $r.X; $ys += $r.Y; $xe += ($r.X + $r.Width); $ye += ($r.Y + $r.Height)
  }
  if ($xs.Count -eq 0) { continue }
  $lines += [pscustomobject]@{
    t = $line.Text
    x = [int](($xs | Measure-Object -Minimum).Minimum)
    y = [int](($ys | Measure-Object -Minimum).Minimum)
    w = [int]((($xe | Measure-Object -Maximum).Maximum) - (($xs | Measure-Object -Minimum).Minimum))
    h = [int]((($ye | Measure-Object -Maximum).Maximum) - (($ys | Measure-Object -Minimum).Minimum))
  }
}

$words = @()
foreach ($line in $result.Lines) {
  foreach ($w in $line.Words) {
    if ($w.Text.Length -lt $MinWordLen) { continue }
    $r = $w.BoundingRect
    $words += [pscustomobject]@{ t = $w.Text; x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
  }
}

$out = [pscustomobject]@{
  path = $Path
  width = $decoder.PixelWidth
  height = $decoder.PixelHeight
  lines = $lines
  words = $words
}
$out | ConvertTo-Json -Depth 5 -Compress
