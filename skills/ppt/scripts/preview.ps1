param(
    [Parameter(Mandatory = $true)][string]$Pptx,
    [Parameter(Mandatory = $true)][string]$Out,
    [int]$Width = 1600,
    [int]$Height = 900
)

$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path $Out | Out-Null

$app = $null
$doc = $null
$engine = ""
try {
    $app = New-Object -ComObject PowerPoint.Application
    $engine = "PowerPoint"
}
catch {
    try {
        $app = New-Object -ComObject KWPP.Application
        $engine = "WPS"
    }
    catch {
        throw "Neither PowerPoint nor WPS COM is available."
    }
}

$issues = [System.Collections.Generic.List[object]]::new()
$slidesOut = [System.Collections.Generic.List[object]]::new()
$available = $true

# 2.11.0：文字框之外的对象（图表 / 图片 / 表格 / 组 / 形状）也要报，见行面板才能直接点它，
# 不用拿框选截图凑。文字仍只进 boxes：QA 的溢出 / 重叠检查只看 boxes，别把两种东西搅在一起。
function Get-ShapeKind($Shape) {
    try { if ($Shape.HasChart) { return 'chart' } } catch { }
    try { if ($Shape.HasTable) { return 'table' } } catch { }
    try { if ($Shape.HasSmartArt) { return 'smartart' } } catch { }
    try {
        switch ([int]$Shape.Type) {
            13 { return 'picture' }   # msoPicture
            12 { return 'picture' }   # msoLinkedPicture
            6 { return 'group' }      # msoGroup
            9 { return 'line' }       # msoLine：装饰线，点它没意义
            5 { return 'freeform' }
        }
    } catch { }
    return 'shape'
}

function Get-SlideObject($Shape, $SlideW, $SlideH, $Counters) {
    $names = @{ chart = '图表'; picture = '图片'; table = '表格'; group = '形状组'; smartart = '图示'; freeform = '形状'; shape = '形状' }
    $kind = Get-ShapeKind $Shape
    if ($kind -eq 'line') { return $null }
    try { if ($Shape.Visible -eq 0) { return $null } } catch { }
    $w = [double]$Shape.Width
    $h = [double]$Shape.Height
    if ($w -lt 12 -or $h -lt 12) { return $null }        # 小装饰块 / 图标点
    $left = [double]$Shape.Left
    $top = [double]$Shape.Top
    if ($left -gt $SlideW - 6 -or $top -gt $SlideH - 6) { return $null }
    if (-not $Counters.ContainsKey($kind)) { $Counters[$kind] = 0 }
    $Counters[$kind] = [int]$Counters[$kind] + 1
    return [pscustomobject]@{
        kind   = $kind
        label  = ('{0}{1}' -f $names[$kind], $Counters[$kind])
        name   = [string]$Shape.Name
        left   = [math]::Round($left, 2)
        top    = [math]::Round($top, 2)
        width  = [math]::Round($w, 2)
        height = [math]::Round($h, 2)
    }
}

try {
    $doc = $app.Presentations.Open($Pptx, $true, $false, $false)
    $slideW = $doc.PageSetup.SlideWidth
    $slideH = $doc.PageSetup.SlideHeight
    $i = 1
    foreach ($slide in $doc.Slides) {
        $file = Join-Path $Out ("{0:d2}.png" -f $i)
        $slide.Export($file, "PNG", $Width, $Height)

        $boxes = [System.Collections.Generic.List[object]]::new()
        $objects = [System.Collections.Generic.List[object]]::new()
        $objectNo = @{}
        foreach ($sh in $slide.Shapes) {
            try {
                $hasText = $false
                try { if ($sh.HasTextFrame -and $sh.TextFrame.HasText) { $hasText = $true } } catch { $hasText = $false }
                if (-not $hasText) {
                    # 有文本框却空着的 = 占位符，属版式留白，不算可点对象
                    if ($sh.HasTextFrame) { continue }
                    try {
                        $obj = Get-SlideObject $sh $slideW $slideH $objectNo
                        if ($null -ne $obj) { $objects.Add($obj) }
                    } catch { }
                    continue
                }
                $tr = $sh.TextFrame2.TextRange
                $text = [string]$tr.Text
                if ([string]::IsNullOrWhiteSpace($text)) { continue }

                $expected = 0
                $expectedSize = 0.0
                $expectedLeading = 1.0
                $alt = [string]$sh.AlternativeText
                $m = [regex]::Match($alt, 'layout-lines:(\d+);size:([\d.]+);line:([\d.]+)')
                if ($m.Success) {
                    $expected = [int]$m.Groups[1].Value
                    $expectedSize = [double]$m.Groups[2].Value
                    $expectedLeading = [double]$m.Groups[3].Value
                }
                $lines = $tr.Lines().Count
                $estimated = 0
                if ($expected -gt 0 -and $expectedSize -gt 0 -and $expectedLeading -gt 0) {
                    $lineHeight = $expectedSize * $expectedLeading
                    $estimated = [int][math]::Floor(($tr.BoundHeight + 4.0) / $lineHeight)
                    if ($estimated -lt 1) { $estimated = 1 }
                }

                $box = [pscustomobject]@{
                    text = $text
                    expected_lines = $expected
                    estimated_lines = $estimated
                    lines = $lines
                    left = [math]::Round($tr.BoundLeft, 2)
                    top = [math]::Round($tr.BoundTop, 2)
                    width = [math]::Round($tr.BoundWidth, 2)
                    height = [math]::Round($tr.BoundHeight, 2)
                    shape_left = [math]::Round($sh.Left, 2)
                    shape_top = [math]::Round($sh.Top, 2)
                    shape_width = [math]::Round($sh.Width, 2)
                    shape_height = [math]::Round($sh.Height, 2)
                }
                $boxes.Add($box)

                if ($expected -gt 0 -and $tr.BoundWidth -gt $sh.Width + 2.0) {
                    $issues.Add([pscustomobject]@{
                        page = $i
                        kind = "text_overflow"
                        text = $text
                        detail = "文字宽 $([math]::Round($tr.BoundWidth,1))pt，框宽 $([math]::Round($sh.Width,1))pt；行可能被右边界裁掉"
                    })
                }
                if ($tr.BoundLeft -lt -2.0 -or $tr.BoundTop -lt -2.0 -or
                    ($tr.BoundLeft + $tr.BoundWidth) -gt $slideW + 2.0 -or
                    ($tr.BoundTop + $tr.BoundHeight) -gt $slideH + 2.0) {
                    $issues.Add([pscustomobject]@{
                        page = $i
                        kind = "out_of_slide"
                        text = $text
                        detail = "文字边界超出页面"
                    })
                }
            }
            catch {
                $available = $false
                $issues.Add([pscustomobject]@{
                    page = $i
                    kind = "text_api"
                    text = ""
                    detail = "PowerPoint 文本边界接口不可用：$($_.Exception.Message)"
                })
            }
        }

        # Text should never sit on top of other text. Small intersections from
        # line-box padding are ignored; a real collision is > 0.12 sq in.
        for ($a = 0; $a -lt $boxes.Count; $a++) {
            for ($b = $a + 1; $b -lt $boxes.Count; $b++) {
                $x1 = [math]::Max($boxes[$a].left, $boxes[$b].left)
                $y1 = [math]::Max($boxes[$a].top, $boxes[$b].top)
                $x2 = [math]::Min($boxes[$a].left + $boxes[$a].width, $boxes[$b].left + $boxes[$b].width)
                $y2 = [math]::Min($boxes[$a].top + $boxes[$a].height, $boxes[$b].top + $boxes[$b].height)
                $ow = $x2 - $x1
                $oh = $y2 - $y1
                if ($ow -gt 6.0 -and $oh -gt 6.0) {
                    $area = ($ow * $oh) / 5184.0
                    if ($area -gt 0.12) {
                        $issues.Add([pscustomobject]@{
                            page = $i
                            kind = "text_overlap"
                            text = "$($boxes[$a].text) / $($boxes[$b].text)"
                            detail = ("两块文字重叠 {0:N2} 平方英寸" -f $area)
                        })
                    }
                }
            }
        }

        # 动画条数（2026-12-07）：render.json 声明了几条，这里就读出几条来比。读不到记 -1（引擎不支持）。
        $animCount = -1
        try { $animCount = [int]$slide.TimeLine.MainSequence.Count } catch { $animCount = -1 }

        $slidesOut.Add([pscustomobject]@{
            page = $i
            animations = $animCount
            boxes = @($boxes)
            objects = @($objects)
        })
        $i++
    }

    $layout = [pscustomobject]@{
        engine = $engine
        available = $available
        issues = @($issues)
        slides = @($slidesOut)
    }
    $layout | ConvertTo-Json -Depth 8 | Set-Content -Path (Join-Path $Out "layout.json") -Encoding utf8
    Write-Output ("engine={0}; exported={1}; layout_issues={2}; out={3}" -f $engine, ($i - 1), $issues.Count, $Out)
}
finally {
    if ($null -ne $doc) { $doc.Close() }
    if ($null -ne $app) { $app.Quit() }
}
