<#
.SYNOPSIS
使用当前 Codex ChatGPT 登录运行模型指纹检测。
.EXAMPLE
.\codex模型指纹检测.ps1
.EXAMPLE
.\codex模型指纹检测.ps1 -Model gpt-6.1-sol -Effort xhigh
.EXAMPLE
.\codex模型指纹检测.ps1 -Model gpt-6.1-terra -Effort high -Rounds 2 -Output .\result.json
#>
[CmdletBinding()]
param(
    [ValidateNotNullOrEmpty()][string]$Model = 'gpt-6.1-sol',
    [ValidateNotNullOrEmpty()][string]$Effort = 'xhigh',
    [ValidateRange(1, 3)][int]$Count = 3,
    [ValidateRange(1, 100)][int]$Rounds = 1,
    [ValidateRange(1, 3)][int]$Parallel = 3,
    [ValidateRange(1, 3600)][int]$TimeoutSeconds = 180,
    [string]$NodeVersion,
    [string]$Output,
    [switch]$Json,
    [switch]$Interactive,
    [switch]$Install
)

$script:Esc = [char]27
$script:IsOutputRedirected = $false
$script:IsInputRedirected = $false
$script:IsErrorRedirected = $false
try { $script:IsOutputRedirected = [Console]::IsOutputRedirected } catch {}
try { $script:IsInputRedirected = [Console]::IsInputRedirected } catch {}
try { $script:IsErrorRedirected = [Console]::IsErrorRedirected } catch {}

$script:IsInteractiveTty = (-not $Json) -and (-not $script:IsInputRedirected) -and (-not $script:IsOutputRedirected)
$script:UseColor = (-not $Json) -and (-not $script:IsOutputRedirected) -and ([string]::IsNullOrEmpty($env:NO_COLOR))
$script:WizardActive = $false
$script:LastFrame = $null
$script:PendingKey = $null
$script:SampleRetries = 1
$script:PauseRequested = ($env:CODEX_FPD_PAUSE -eq '1') -and (-not $Json) -and (-not $script:IsOutputRedirected)

function New-AnsiStyle {
    param([string]$Code)
    if ($script:UseColor) { return "$($script:Esc)[$($Code)m" }
    return ''
}

$script:Theme = @{
    Reset      = New-AnsiStyle '0'
    Bold       = New-AnsiStyle '1'
    Accent     = New-AnsiStyle '38;2;56;189;248'
    AccentDeep = New-AnsiStyle '38;2;14;165;233'
    Border     = New-AnsiStyle '38;2;51;65;85'
    Text       = New-AnsiStyle '38;2;241;245;249'
    Subtle     = New-AnsiStyle '38;2;148;163;184'
    Muted      = New-AnsiStyle '38;2;100;116;139'
    Success    = New-AnsiStyle '38;2;52;211;153'
    Warn       = New-AnsiStyle '38;2;251;191;36'
    Error      = New-AnsiStyle '38;2;248;113;113'
    RowFocusBg = New-AnsiStyle '48;2;20;36;52'
    PillBg     = New-AnsiStyle '48;2;18;44;62'
}

$script:EffortHints = @{
    'none'       = '关闭思考'
    'minimal'    = '极简思考'
    'low'        = '轻度思考'
    'medium'     = '标准思考'
    'high'       = '深度思考'
    'xhigh'      = '极高思考'
    'max'        = '最大思考'
    'ultra'      = '超高思考'
    'persistent' = '持久思考'
}

function Get-TerminalSize {
    $width = 100
    $height = 36
    try {
        $size = $Host.UI.RawUI.WindowSize
        if ($size.Width -gt 0) { $width = $size.Width }
        if ($size.Height -gt 0) { $height = $size.Height }
    } catch {}
    return @{ Width = $width; Height = $height }
}

function Get-CardLayout {
    $size = Get-TerminalSize
    $indent = if ($size.Width -ge 62) { '  ' } else { '' }
    $boxWidth = [Math]::Max(12, [Math]::Min($size.Width - 1 - $indent.Length, 84))
    return @{
        TermWidth  = $size.Width
        TermHeight = $size.Height
        Indent     = $indent
        BoxWidth   = $boxWidth
        InnerWidth = $boxWidth - 4
    }
}

function Read-WizardKey {
    param([hashtable]$Layout)
    # 窗口缩放时返回菜单重排，保留选中项和输入缓冲。
    while ($null -eq $script:PendingKey -and -not [Console]::KeyAvailable) {
        $size = Get-TerminalSize
        if ($size.Width -ne $Layout.TermWidth -or $size.Height -ne $Layout.TermHeight) {
            return $null
        }
        Start-Sleep -Milliseconds 10
    }
    $key = $script:PendingKey
    $script:PendingKey = $null
    if ($null -eq $key) { $key = [Console]::ReadKey($true) }
    $steps = 1
    # 只合并已排队的同向滚动，回车、反向和文本输入留到下一帧。
    if ($key.Key -in 'UpArrow', 'DownArrow', 'LeftArrow', 'RightArrow') {
        while ([Console]::KeyAvailable) {
            $next = [Console]::ReadKey($true)
            if ($next.Key -ne $key.Key) {
                $script:PendingKey = $next
                break
            }
            $steps++
        }
    }
    return @{ Key = $key.Key; KeyChar = $key.KeyChar; Steps = $steps }
}

function Remove-AnsiSequences {
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $noOsc = [regex]::Replace($Text, '\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)', '')
    return [regex]::Replace($noOsc, '\x1b\[[0-9;?]*[ -/]*[@-~]', '')
}

# 整行测宽和截断共用同一套字符宽度，避免滚动时逐字调用 PowerShell 函数。
$script:ZeroWidth = [regex]'[\x00-\x1f\x7f-\x9f\u0300-\u036f\u200b-\u200d\ufe00-\ufe0f\ufeff]'
$script:DoubleWidth = [regex]'[\u1100-\u115f\u2e80-\u303e\u3041-\u4dbf\u4e00-\u9fff\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]'

function Get-CodePointWidth {
    param([int]$CodePoint)
    if ($CodePoint -gt 0xffff) {
        if ($CodePoint -ge 0x20000 -and $CodePoint -le 0x3fffd) { return 2 }
        return 1
    }
    $ch = [string][char]$CodePoint
    if ($script:ZeroWidth.IsMatch($ch)) { return 0 }
    if ($script:DoubleWidth.IsMatch($ch)) { return 2 }
    return 1
}

function Get-DisplayWidth {
    param([string]$Text)
    $plain = Remove-AnsiSequences $Text
    if ([string]::IsNullOrEmpty($plain)) { return 0 }
    $width = $plain.Length + $script:DoubleWidth.Matches($plain).Count - $script:ZeroWidth.Matches($plain).Count
    foreach ($pair in [regex]::Matches($plain, '[\ud800-\udbff][\udc00-\udfff]')) {
        $width += (Get-CodePointWidth ([char]::ConvertToUtf32($pair.Value, 0))) - 2
    }
    return $width
}

function Format-TruncatePlain {
    param([string]$Text, [int]$MaxWidth)
    if ([string]::IsNullOrEmpty($Text) -or $MaxWidth -le 0) { return '' }
    if ((Get-DisplayWidth $Text) -le $MaxWidth) { return $Text }
    if ($MaxWidth -le 3) { return '.' * $MaxWidth }
    $limit = $MaxWidth - 3
    $sb = [System.Text.StringBuilder]::new()
    $width = 0
    $i = 0
    while ($i -lt $Text.Length) {
        $ch = $Text[$i]
        if ([char]::IsHighSurrogate($ch) -and ($i + 1) -lt $Text.Length -and [char]::IsLowSurrogate($Text[$i + 1])) {
            $cp = [char]::ConvertToUtf32($ch, $Text[$i + 1])
            $cw = Get-CodePointWidth $cp
            if (($width + $cw) -gt $limit) { break }
            [void]$sb.Append($ch)
            [void]$sb.Append($Text[$i + 1])
            $width += $cw
            $i += 2
        } else {
            $cw = Get-CodePointWidth ([int][char]$ch)
            if (($width + $cw) -gt $limit) { break }
            [void]$sb.Append($ch)
            $width += $cw
            $i += 1
        }
    }
    [void]$sb.Append('...')
    return $sb.ToString()
}

function Format-ClampAnsiLine {
    param([string]$Text, [int]$MaxWidth)
    if ([string]::IsNullOrEmpty($Text) -or $MaxWidth -le 0) { return '' }
    if ((Get-DisplayWidth $Text) -le $MaxWidth) { return $Text }
    if ($MaxWidth -le 3) { return '.' * $MaxWidth }
    $limit = $MaxWidth - 3
    $sb = [System.Text.StringBuilder]::new()
    $width = 0
    $sawAnsi = $false
    $done = $false
    $tokenRe = [regex]'\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~])'
    $lastIdx = 0
    foreach ($m in $tokenRe.Matches($Text)) {
        if ($done) { break }
        if ($m.Index -gt $lastIdx) {
            $seg = $Text.Substring($lastIdx, $m.Index - $lastIdx)
            $i = 0
            while ($i -lt $seg.Length) {
                $ch = $seg[$i]
                if ([char]::IsHighSurrogate($ch) -and ($i + 1) -lt $seg.Length -and [char]::IsLowSurrogate($seg[$i + 1])) {
                    $cw = Get-CodePointWidth ([char]::ConvertToUtf32($ch, $seg[$i + 1]))
                    if (($width + $cw) -gt $limit) { $done = $true; break }
                    [void]$sb.Append($ch)
                    [void]$sb.Append($seg[$i + 1])
                    $width += $cw
                    $i += 2
                } else {
                    $cw = Get-CodePointWidth ([int][char]$ch)
                    if (($width + $cw) -gt $limit) { $done = $true; break }
                    [void]$sb.Append($ch)
                    $width += $cw
                    $i += 1
                }
            }
        }
        if (-not $done) {
            [void]$sb.Append($m.Value)
            $sawAnsi = $true
        }
        $lastIdx = $m.Index + $m.Length
    }
    if (-not $done -and $lastIdx -lt $Text.Length) {
        $seg = $Text.Substring($lastIdx)
        $i = 0
        while ($i -lt $seg.Length) {
            $ch = $seg[$i]
            if ([char]::IsHighSurrogate($ch) -and ($i + 1) -lt $seg.Length -and [char]::IsLowSurrogate($seg[$i + 1])) {
                $cw = Get-CodePointWidth ([char]::ConvertToUtf32($ch, $seg[$i + 1]))
                if (($width + $cw) -gt $limit) { break }
                [void]$sb.Append($ch)
                [void]$sb.Append($seg[$i + 1])
                $width += $cw
                $i += 2
            } else {
                $cw = Get-CodePointWidth ([int][char]$ch)
                if (($width + $cw) -gt $limit) { break }
                [void]$sb.Append($ch)
                $width += $cw
                $i += 1
            }
        }
    }
    [void]$sb.Append('...')
    if ($sawAnsi) { [void]$sb.Append($script:Theme.Reset) }
    return $sb.ToString()
}

function Format-CardTop {
    param([int]$BoxWidth, [string]$Title, [string]$RightTag = '', [string]$BorderColor, [string]$TitleColor)
    $t = $script:Theme
    $bc = if ($BorderColor) { $BorderColor } else { $t.Border }
    $tc = if ($TitleColor) { $TitleColor } else { $t.Accent }
    $titleText = Format-TruncatePlain $Title ([Math]::Max(8, $BoxWidth - 10))
    $titleW = Get-DisplayWidth $titleText
    $tagText = $RightTag
    $tagW = Get-DisplayWidth $tagText
    if ($tagW -gt 0 -and ($BoxWidth - 8 - $titleW - $tagW) -lt 2) {
        $avail = $BoxWidth - 10 - $titleW
        if ($avail -ge 6) {
            $tagText = Format-TruncatePlain $tagText $avail
            $tagW = Get-DisplayWidth $tagText
        } else {
            $tagText = ''
            $tagW = 0
        }
    }
    if ($tagW -gt 0) {
        $fill = [Math]::Max(1, $BoxWidth - 8 - $titleW - $tagW)
        return "$($bc)╭─ $($tc)$($t.Bold)$titleText$($t.Reset)$($bc) $('─' * $fill) $($t.Muted)$tagText$($t.Reset)$($bc) ─╮$($t.Reset)"
    }
    $fill = [Math]::Max(1, $BoxWidth - 6 - $titleW)
    return "$($bc)╭─ $($tc)$($t.Bold)$titleText$($t.Reset)$($bc) $('─' * $fill)─╮$($t.Reset)"
}

function Format-CardRow {
    param([int]$InnerWidth, [string]$Content, [string]$BorderColor, [string]$RowBg = '')
    $t = $script:Theme
    $bc = if ($BorderColor) { $BorderColor } else { $t.Border }
    $safeContent = $Content
    $w = Get-DisplayWidth $Content
    if ($w -gt $InnerWidth) {
        $safeContent = Format-ClampAnsiLine $Content $InnerWidth
        $w = Get-DisplayWidth $safeContent
    }
    $pad = [Math]::Max(0, $InnerWidth - $w)
    if ($RowBg) {
        return "$($bc)│$($t.Reset)$($RowBg) $safeContent$($RowBg)$(' ' * $pad) $($t.Reset)$($bc)│$($t.Reset)"
    }
    return "$($bc)│$($t.Reset) $safeContent$(' ' * $pad) $($bc)│$($t.Reset)"
}

function Format-CardBottom {
    param([int]$BoxWidth, [string]$BorderColor)
    $t = $script:Theme
    $bc = if ($BorderColor) { $BorderColor } else { $t.Border }
    return "$($bc)╰$('─' * ($BoxWidth - 2))╯$($t.Reset)"
}

function Format-StepHeaderLines {
    param([hashtable]$Layout, [int]$ActiveStep, [string[]]$SummaryParts = @())
    $t = $script:Theme
    $indent = $Layout.Indent
    $w = $Layout.BoxWidth

    $brand = "$($t.Accent)$($t.Bold)◈ CODEX 模型指纹检测$($t.Reset)"
    $meta = "$($t.Muted)ChatGPT 官方端点 · SSE$($t.Reset)"
    if ($w -lt 44) { $meta = "$($t.Muted)ChatGPT · SSE$($t.Reset)" }
    if ($w -lt 35) { $meta = "$($t.Muted)SSE$($t.Reset)" }
    $gap = [Math]::Max(2, $w - (Get-DisplayWidth $brand) - (Get-DisplayWidth $meta))

    $steps = @(
        @{ Num = 1; Label = '模型' }
        @{ Num = 2; Label = '思考强度' }
        @{ Num = 3; Label = '轮次' }
        @{ Num = 4; Label = '采样次数' }
    )
    $railParts = @()
    $compact = $w -lt 59
    foreach ($s in $steps) {
        $label = if ($compact) { $s.Label } else { "$($s.Num). $($s.Label)" }
        if ($s.Num -lt $ActiveStep) {
            $railParts += "$($t.Success)✓$($t.Reset) $($t.Subtle)$label$($t.Reset)"
        } elseif ($s.Num -eq $ActiveStep) {
            $railParts += "$($t.Accent)$($t.Bold)● $label$($t.Reset)"
        } else {
            $railParts += "$($t.Muted)○ $label$($t.Reset)"
        }
    }
    $railSep = if ($compact) { '  ' } else { "  $($t.Border)·$($t.Reset)  " }

    $lines = [System.Collections.Generic.List[string]]::new()
    [void]$lines.Add('')
    [void]$lines.Add("$indent$brand$(' ' * $gap)$meta")
    [void]$lines.Add("$indent$($t.Border)$('─' * $w)$($t.Reset)")
    if ($w -lt 38) {
        [void]$lines.Add("$indent$($railParts[0..1] -join $railSep)")
        [void]$lines.Add("$indent$($railParts[2..3] -join $railSep)")
    } else {
        [void]$lines.Add("$indent$($railParts -join $railSep)")
    }
    [void]$lines.Add('')
    $summary = "$($t.Muted)已选$($t.Reset)"
    if (-not $SummaryParts.Count) { $summary += "$($t.Muted)  —$($t.Reset)" }
    $sep = '  '
    foreach ($part in $SummaryParts) {
        if ((Get-DisplayWidth "$summary$sep$part") -gt $w) {
            [void]$lines.Add("$indent$summary")
            $summary = '      '
            $sep = ''
        }
        $summary += "$sep$part"
        $sep = if ($compact) { '  ' } else { $railSep }
    }
    [void]$lines.Add("$indent$summary")
    [void]$lines.Add('')
    return ,$lines
}

function Write-ScreenFrame {
    param([System.Collections.Generic.List[string]]$Lines, [hashtable]$Layout)
    $esc = $script:Esc
    if ($Lines.Count -gt $Layout.TermHeight) {
        $Lines = $Lines.GetRange($Lines.Count - $Layout.TermHeight, $Layout.TermHeight)
    }
    $maxLineCols = [Math]::Max(1, $Layout.TermWidth - 1)
    $last = $script:LastFrame
    $repaint = -not $last -or $last.Width -ne $Layout.TermWidth -or $last.Height -ne $Layout.TermHeight
    $sb = [System.Text.StringBuilder]::new()
    [void]$sb.Append("$esc[?2026h")
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        if (-not $repaint -and $i -lt $last.Lines.Count -and $Lines[$i].Equals($last.Lines[$i])) { continue }
        [void]$sb.Append("$esc[$($i + 1);1H")
        [void]$sb.Append((Format-ClampAnsiLine $Lines[$i] $maxLineCols))
        [void]$sb.Append("$esc[K")
    }
    if (($repaint -or $last.Lines.Count -gt $Lines.Count) -and $Lines.Count -lt $Layout.TermHeight) {
        [void]$sb.Append("$esc[$($Lines.Count + 1);1H$esc[J")
    }
    [void]$sb.Append("$esc[?2026l")
    [Console]::Write($sb.ToString())
    $script:LastFrame = @{ Lines = $Lines; Width = $Layout.TermWidth; Height = $Layout.TermHeight }
}

function Close-WizardScreen {
    if (-not $script:WizardActive) { return }
    [Console]::Write("$($script:Esc)[?1049l$($script:Esc)[?25h")
    $script:WizardActive = $false
}

function Exit-Wizard {
    $t = $script:Theme
    Close-WizardScreen
    if ($script:IsInteractiveTty) {
        $layout = Get-CardLayout
        $lines = [System.Collections.Generic.List[string]]::new()
        $brand = "$($t.Accent)$($t.Bold)◈ CODEX 模型指纹检测$($t.Reset)"
        $meta = "$($t.Muted)ChatGPT 官方端点 · SSE$($t.Reset)"
        $gap = [Math]::Max(2, $layout.BoxWidth - (Get-DisplayWidth $brand) - (Get-DisplayWidth $meta))
        [void]$lines.Add('')
        [void]$lines.Add("$($layout.Indent)$brand$(' ' * $gap)$meta")
        [void]$lines.Add("$($layout.Indent)$($t.Border)$('─' * $layout.BoxWidth)$($t.Reset)")
        [void]$lines.Add('')
        [void]$lines.Add("$($layout.Indent)$($t.Warn)○$($t.Reset) $($t.Text)已退出，未执行检测。$($t.Reset)")
        [void]$lines.Add('')
        [Console]::WriteLine(($lines -join [Environment]::NewLine))
    } else {
        Write-Host '已退出，未执行检测。'
    }
    exit 0
}

function Write-ErrorPanel {
    param([string]$Message)
    if ($Json -or $script:IsErrorRedirected -or (-not $script:UseColor)) {
        [Console]::Error.WriteLine($Message)
        return
    }
    $t = $script:Theme
    $layout = Get-CardLayout
    $indent = $layout.Indent
    $w = $layout.BoxWidth
    $inner = $layout.InnerWidth
    $cleanMsg = ($Message -replace "`r?`n", ' ').Trim()
    $wrapped = [System.Collections.Generic.List[string]]::new()
    $remaining = $cleanMsg
    while ($remaining.Length -gt 0) {
        if ((Get-DisplayWidth $remaining) -le ($inner - 2)) {
            [void]$wrapped.Add($remaining)
            break
        }
        $lineSb = [System.Text.StringBuilder]::new()
        $lw = 0
        $idx = 0
        while ($idx -lt $remaining.Length) {
            $ch = $remaining[$idx]
            if ([char]::IsHighSurrogate($ch) -and ($idx + 1) -lt $remaining.Length -and [char]::IsLowSurrogate($remaining[$idx + 1])) {
                $cw = Get-CodePointWidth ([char]::ConvertToUtf32($ch, $remaining[$idx + 1]))
                if (($lw + $cw) -gt ($inner - 2)) { break }
                [void]$lineSb.Append($ch)
                [void]$lineSb.Append($remaining[$idx + 1])
                $lw += $cw
                $idx += 2
            } else {
                $cw = Get-CodePointWidth ([int][char]$ch)
                if (($lw + $cw) -gt ($inner - 2)) { break }
                [void]$lineSb.Append($ch)
                $lw += $cw
                $idx += 1
            }
        }
        if ($idx -eq 0) { break }
        [void]$wrapped.Add($lineSb.ToString())
        $remaining = $remaining.Substring($idx)
    }

    $out = [System.Collections.Generic.List[string]]::new()
    [void]$out.Add('')
    [void]$out.Add("$indent$(Format-CardTop -BoxWidth $w -Title '✕ 无法启动检测' -RightTag '配置检查' -BorderColor $t.Error -TitleColor $t.Error)")
    [void]$out.Add("$indent$(Format-CardRow -InnerWidth $inner -Content '' -BorderColor $t.Error)")
    foreach ($wl in $wrapped) {
        [void]$out.Add("$indent$(Format-CardRow -InnerWidth $inner -Content " $($t.Error)$wl$($t.Reset)" -BorderColor $t.Error)")
    }
    [void]$out.Add("$indent$(Format-CardRow -InnerWidth $inner -Content '' -BorderColor $t.Error)")
    [void]$out.Add("$indent$(Format-CardBottom -BoxWidth $w -BorderColor $t.Error)")
    [void]$out.Add('')
    [Console]::Error.WriteLine(($out -join [Environment]::NewLine))
}

function Read-MenuChoice {
    param(
        [int]$Step,
        [string]$Title,
        [string]$RightTag = '',
        [string[]]$Options,
        [string]$Default,
        [hashtable]$Hints = @{},
        [string[]]$SummaryParts = @()
    )

    $defaultIndex = [Array]::IndexOf($Options, $Default)
    if ($defaultIndex -lt 0) { $defaultIndex = 0 }

    if (-not $script:IsInteractiveTty) {
        Write-Host "`n$Step/4 $Title"
        for ($i = 0; $i -lt $Options.Count; $i++) {
            $marker = if ($i -eq $defaultIndex) { '（默认）' } else { '' }
            Write-Host "$($i + 1). $($Options[$i])$marker"
        }
        while ($true) {
            $answer = (Read-Host "输入编号或名称，回车选择 $($defaultIndex + 1)，0 退出").Trim()
            if ($answer -eq '0') { Write-Host '已退出，未执行检测。'; exit 0 }
            if (-not $answer) { return $Options[$defaultIndex] }
            $number = 0
            if ([int]::TryParse($answer, [ref]$number) -and $number -ge 1 -and $number -le $Options.Count) {
                return $Options[$number - 1]
            }
            foreach ($option in $Options) {
                if ($answer -eq $option) { return $option }
            }
            Write-Host '输入无效，请选择列表中的编号或名称。'
        }
    }

    $t = $script:Theme
    $selectedIndex = $defaultIndex
    $inputBuffer = ''
    $errorMsg = ''
    $scrollOffset = 0
    while ($true) {
        $layout = Get-CardLayout
        $indent = $layout.Indent
        $w = $layout.BoxWidth
        $inner = $layout.InnerWidth
        $lines = Format-StepHeaderLines -Layout $layout -ActiveStep $Step -SummaryParts $SummaryParts
        $maxVisible = [Math]::Max(1, [Math]::Min($Options.Count, $layout.TermHeight - $lines.Count - 9))

        $highlightIndex = $selectedIndex
        $trimmedBuf = $inputBuffer.Trim()
        if ($trimmedBuf) {
            $parsedNum = 0
            if ([int]::TryParse($trimmedBuf, [ref]$parsedNum) -and $parsedNum -ge 1 -and $parsedNum -le $Options.Count) {
                $highlightIndex = $parsedNum - 1
            } else {
                for ($i = 0; $i -lt $Options.Count; $i++) {
                    if ($Options[$i] -eq $trimmedBuf) {
                        $highlightIndex = $i
                        break
                    }
                }
            }
        }

        if ($highlightIndex -lt $scrollOffset) { $scrollOffset = $highlightIndex }
        if ($highlightIndex -ge ($scrollOffset + $maxVisible)) { $scrollOffset = $highlightIndex - $maxVisible + 1 }
        $maxScroll = [Math]::Max(0, $Options.Count - $maxVisible)
        if ($scrollOffset -gt $maxScroll) { $scrollOffset = $maxScroll }

        $tag = if ($RightTag) { $RightTag } else { "$($Options.Count) 项可选" }
        if ($w -lt 44) { $tag = "$($Options.Count) 项" }
        [void]$lines.Add("$indent$(Format-CardTop -BoxWidth $w -Title "$Step/4  $Title" -RightTag $tag -BorderColor $t.AccentDeep)")
        if ($scrollOffset -gt 0) {
            [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content "  $($t.Muted)▲ 上方还有 $scrollOffset 项$($t.Reset)" -BorderColor $t.AccentDeep)")
        } else {
            [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content '' -BorderColor $t.AccentDeep)")
        }

        $numDigits = ([string]$Options.Count).Length
        $endIndex = [Math]::Min($Options.Count, $scrollOffset + $maxVisible)
        for ($i = $scrollOffset; $i -lt $endIndex; $i++) {
            $opt = $Options[$i]
            $isFocused = ($i -eq $highlightIndex)
            $isDefault = ($i -eq $defaultIndex)
            $numStr = ([string]($i + 1)).PadLeft($numDigits)
            $hintText = ''
            if ($inner -ge 34 -and $Hints -and $Hints.ContainsKey($opt)) { $hintText = [string]$Hints[$opt] }

            $rightPlainParts = @()
            $rightStyledParts = @()
            if ($isDefault) {
                $rightPlainParts += '默认'
                $rightStyledParts += "$($t.Accent)默认$($t.Reset)"
            }
            if ($hintText) {
                $rightPlainParts += $hintText
                $rightStyledParts += "$($t.Muted)$hintText$($t.Reset)"
            }
            $rightPlain = $rightPlainParts -join ' · '
            $rightWidth = Get-DisplayWidth $rightPlain
            $rightStyled = if ($rightStyledParts.Count -gt 0) {
                $sep = if ($isFocused) { "$($t.RowFocusBg)$($t.Muted) · $($t.Reset)" } else { "$($t.Border) · $($t.Reset)" }
                if ($isFocused) {
                    ($rightStyledParts | ForEach-Object { "$($t.RowFocusBg)$_" }) -join $sep
                } else {
                    $rightStyledParts -join $sep
                }
            } else { '' }

            $prefixPlainWidth = 3 + $numDigits + 3
            $maxOptWidth = [Math]::Max(10, $inner - $prefixPlainWidth - $rightWidth - 3)
            $optDisplay = Format-TruncatePlain $opt $maxOptWidth
            $optWidth = Get-DisplayWidth $optDisplay
            $gapSpaces = [Math]::Max(1, $inner - $prefixPlainWidth - $optWidth - $rightWidth - 1)

            if ($isFocused) {
                $rowContent = "$($t.RowFocusBg)$($t.Accent)$($t.Bold) ▸ $($numStr).  $($t.Text)$($t.Bold)$optDisplay$($t.Reset)$($t.RowFocusBg)$(' ' * $gapSpaces)$rightStyled$($t.RowFocusBg) "
                [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content $rowContent -BorderColor $t.AccentDeep -RowBg $t.RowFocusBg)")
            } else {
                $rowContent = "   $($t.Muted)$($numStr).$($t.Reset)  $($t.Text)$optDisplay$($t.Reset)$(' ' * $gapSpaces)$rightStyled "
                [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content $rowContent -BorderColor $t.AccentDeep)")
            }
        }

        $belowCount = $Options.Count - $endIndex
        if ($belowCount -gt 0) {
            [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content "  $($t.Muted)▼ 下方还有 $belowCount 项$($t.Reset)" -BorderColor $t.AccentDeep)")
        } else {
            [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content '' -BorderColor $t.AccentDeep)")
        }
        [void]$lines.Add("$indent$(Format-CardBottom -BoxWidth $w -BorderColor $t.AccentDeep)")
        [void]$lines.Add('')

        $confirmNum = $highlightIndex + 1
        $prompt = if ($w -lt 48) { "编号或名称 [$confirmNum]" } else { "输入编号或名称 [回车选 $confirmNum]" }
        $bufDisplay = Format-TruncatePlain $inputBuffer ($w - (Get-DisplayWidth $prompt) - 5)
        [void]$lines.Add("$indent$($t.Accent)▸$($t.Reset) $($t.Subtle)${prompt}:$($t.Reset) $($t.Text)$($t.Bold)$bufDisplay$($t.Reset)$($t.Accent)_$($t.Reset)")
        if ($errorMsg) {
            [void]$lines.Add("$indent  $($t.Error)✕ $errorMsg$($t.Reset)")
        } elseif ($w -lt 64) {
            [void]$lines.Add("$indent$($t.Muted)↑↓ 切换  回车确认  0/Esc 退出$($t.Reset)")
        } else {
            [void]$lines.Add("$indent  $($t.Muted)↑/↓ 切换 · 直接输入编号或名称 · Enter 确认 · 0 或 Esc 退出$($t.Reset)")
        }

        Write-ScreenFrame -Lines $lines -Layout $layout

        $key = Read-WizardKey $layout
        if ($null -eq $key) { continue }
        switch ($key.Key) {
            'UpArrow' {
                $inputBuffer = ''
                $errorMsg = ''
                $selectedIndex = ($highlightIndex + $Options.Count - ($key.Steps % $Options.Count)) % $Options.Count
            }
            'DownArrow' {
                $inputBuffer = ''
                $errorMsg = ''
                $selectedIndex = ($highlightIndex + $key.Steps) % $Options.Count
            }
            'Home' {
                $inputBuffer = ''
                $errorMsg = ''
                $selectedIndex = 0
            }
            'End' {
                $inputBuffer = ''
                $errorMsg = ''
                $selectedIndex = $Options.Count - 1
            }
            'PageUp' {
                $inputBuffer = ''
                $errorMsg = ''
                $selectedIndex = [Math]::Max(0, $highlightIndex - $maxVisible)
            }
            'PageDown' {
                $inputBuffer = ''
                $errorMsg = ''
                $selectedIndex = [Math]::Min($Options.Count - 1, $highlightIndex + $maxVisible)
            }
            'Escape' {
                Exit-Wizard
            }
            'Backspace' {
                $errorMsg = ''
                if ($inputBuffer.Length -gt 0) {
                    $inputBuffer = $inputBuffer.Substring(0, $inputBuffer.Length - 1)
                }
            }
            'Enter' {
                $answer = $inputBuffer.Trim()
                if ($answer -eq '0') { Exit-Wizard }
                if (-not $answer) { return $Options[$selectedIndex] }
                $number = 0
                if ([int]::TryParse($answer, [ref]$number) -and $number -ge 1 -and $number -le $Options.Count) {
                    return $Options[$number - 1]
                }
                foreach ($option in $Options) {
                    if ($answer -eq $option) { return $option }
                }
                $errorMsg = '输入无效，请选择列表中的编号或名称。'
            }
            default {
                if ($key.KeyChar -ne [char]0 -and (-not [char]::IsControl($key.KeyChar))) {
                    $errorMsg = ''
                    if ($inputBuffer.Length -lt 64) {
                        $inputBuffer += $key.KeyChar
                    }
                }
            }
        }
    }
}

function Read-NumberInput {
    param(
        [int]$Step,
        [string]$Title,
        [string]$Description,
        [int]$Default,
        [int]$Minimum,
        [int]$Maximum,
        [string]$Unit,
        [string[]]$SummaryParts = @(),
        [int]$RoundsForPreview = 0
    )

    if (-not $script:IsInteractiveTty) {
        while ($true) {
            $answer = (Read-Host "$Step/4 $Title（$Minimum–$Maximum，回车默认 $Default，q 退出）").Trim()
            if ($answer -eq 'q') { Write-Host '已退出，未执行检测。'; exit 0 }
            if (-not $answer) { return $Default }
            $number = 0
            if ([int]::TryParse($answer, [ref]$number) -and $number -ge $Minimum -and $number -le $Maximum) {
                return $number
            }
            Write-Host "请输入 $Minimum 到 $Maximum 之间的整数。"
        }
    }

    $t = $script:Theme
    $currentVal = $Default
    $inputBuffer = ''
    $errorMsg = ''
    while ($true) {
        $layout = Get-CardLayout
        $indent = $layout.Indent
        $w = $layout.BoxWidth
        $inner = $layout.InnerWidth

        $previewVal = $currentVal
        $trimmedBuf = $inputBuffer.Trim()
        if ($trimmedBuf) {
            $parsedNum = 0
            if ([int]::TryParse($trimmedBuf, [ref]$parsedNum) -and $parsedNum -ge $Minimum -and $parsedNum -le $Maximum) {
                $previewVal = $parsedNum
            }
        }

        $lines = Format-StepHeaderLines -Layout $layout -ActiveStep $Step -SummaryParts $SummaryParts
        $compact = $w -lt 59
        $range = if ($w -lt 40) { "$Minimum-$Maximum" } else { "范围 $Minimum-$Maximum" }
        [void]$lines.Add("$indent$(Format-CardTop -BoxWidth $w -Title "$Step/4  $Title" -RightTag $range -BorderColor $t.AccentDeep)")
        [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content '' -BorderColor $t.AccentDeep)")
        $descriptionText = $Description
        if ((Get-DisplayWidth $Description) + 2 -gt $inner) {
            $descriptionText = if ($Step -eq 3) { '每轮独立采样并评分' } else { '每轮 3 条可计算置信度' }
        }
        [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content "  $($t.Subtle)$descriptionText$($t.Reset)" -BorderColor $t.AccentDeep)")
        [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content '' -BorderColor $t.AccentDeep)")

        if ($Maximum -le 3) {
            $pills = @()
            for ($v = $Minimum; $v -le $Maximum; $v++) {
                $defMark = if ($v -eq $Default -and $inner -ge 35) { ' (默认)' } else { '' }
                if ($v -eq $previewVal) {
                    $pills += "$($t.PillBg)$($t.Accent)$($t.Bold) ● $v $Unit$defMark $($t.Reset)"
                } else {
                    $pills += "$($t.Muted)[ $v $Unit$defMark ]$($t.Reset)"
                }
            }
            $pillGap = if ($inner -lt 39) { ' ' } else { '   ' }
            [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content "  $($pills -join $pillGap)" -BorderColor $t.AccentDeep)")
            [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content '' -BorderColor $t.AccentDeep)")
            if ($previewVal -lt 3) {
                $hint = if ($compact) { '仅显示排名，无置信度' } else { '精简采样 · 仅显示候选排名，不提供参考置信度' }
                [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content "  $($t.Warn)▲ $hint$($t.Reset)" -BorderColor $t.AccentDeep)")
            } else {
                $hint = if ($compact) { '显示排名及参考置信度' } else { '完整采样 · 输出候选排名与参考置信度' }
                [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content "  $($t.Success)✓ $hint$($t.Reset)" -BorderColor $t.AccentDeep)")
            }
            if ($RoundsForPreview -gt 0) {
                $totalReq = $previewVal * $RoundsForPreview
                $maxReq = $totalReq * (1 + $script:SampleRetries)
                $plan = "计划采样 $totalReq 条"
                $retry = "每条最多重试 $script:SampleRetries 次"
                $limit = "最多请求 $maxReq 次"
                $budget = "$plan · $retry · $limit"
                $budgetLines = if ((Get-DisplayWidth $budget) + 2 -le $inner) {
                    $budget
                } elseif ($inner -ge 30) {
                    $plan, "重试 ≤ $script:SampleRetries 次/条 · 最多 $maxReq 次"
                } else {
                    $plan, $retry, $limit
                }
                foreach ($line in $budgetLines) {
                    [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content "  $($t.Text)$line$($t.Reset)" -BorderColor $t.AccentDeep)")
                }
            }
        } else {
            $defBadge = if ($previewVal -eq $Default) { "  $($t.Accent)默认$($t.Reset)" } else { '' }
            $valueLine = "  $($t.Muted)当前设定$($t.Reset)   $($t.PillBg)$($t.Accent)$($t.Bold)  $previewVal $Unit  $($t.Reset)$defBadge"
            [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content $valueLine -BorderColor $t.AccentDeep)")
            [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content '' -BorderColor $t.AccentDeep)")
            $roundHint = if ($previewVal -eq 1) {
                "单轮快速检测 · 适合常规验证"
            } elseif ($compact) {
                "多轮检测 · 统计领先轮次"
            } else {
                "多轮连续检测 · 统计各候选模型领先的轮次"
            }
            [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content "  $($t.Subtle)$roundHint$($t.Reset)" -BorderColor $t.AccentDeep)")
        }

        [void]$lines.Add("$indent$(Format-CardRow -InnerWidth $inner -Content '' -BorderColor $t.AccentDeep)")
        [void]$lines.Add("$indent$(Format-CardBottom -BoxWidth $w -BorderColor $t.AccentDeep)")
        [void]$lines.Add('')

        $prompt = if ($w -lt 40) { "输入整数 [$previewVal]" } else { "输入整数 [回车确认 $previewVal]" }
        $bufDisplay = Format-TruncatePlain $inputBuffer ($w - (Get-DisplayWidth $prompt) - 5)
        [void]$lines.Add("$indent$($t.Accent)▸$($t.Reset) $($t.Subtle)${prompt}:$($t.Reset) $($t.Text)$($t.Bold)$bufDisplay$($t.Reset)$($t.Accent)_$($t.Reset)")
        if ($errorMsg) {
            [void]$lines.Add("$indent  $($t.Error)✕ $errorMsg$($t.Reset)")
        } elseif ($w -lt 64) {
            [void]$lines.Add("$indent$($t.Muted)←→ 调整  回车确认  q/Esc 退出$($t.Reset)")
        } else {
            [void]$lines.Add("$indent  $($t.Muted)←/→ 或 ↑/↓ 调整 · 直接输入数字 · Enter 确认 · q 或 Esc 退出$($t.Reset)")
        }

        Write-ScreenFrame -Lines $lines -Layout $layout

        $key = Read-WizardKey $layout
        if ($null -eq $key) { continue }
        switch ($key.Key) {
            { $_ -eq 'LeftArrow' -or $_ -eq 'DownArrow' } {
                $inputBuffer = ''
                $errorMsg = ''
                $currentVal = [Math]::Max($Minimum, $previewVal - $key.Steps)
            }
            { $_ -eq 'RightArrow' -or $_ -eq 'UpArrow' } {
                $inputBuffer = ''
                $errorMsg = ''
                $currentVal = [Math]::Min($Maximum, $previewVal + $key.Steps)
            }
            'Home' {
                $inputBuffer = ''
                $errorMsg = ''
                $currentVal = $Minimum
            }
            'End' {
                $inputBuffer = ''
                $errorMsg = ''
                $currentVal = $Maximum
            }
            'Escape' {
                Exit-Wizard
            }
            'Backspace' {
                $errorMsg = ''
                if ($inputBuffer.Length -gt 0) {
                    $inputBuffer = $inputBuffer.Substring(0, $inputBuffer.Length - 1)
                }
            }
            'Enter' {
                $answer = $inputBuffer.Trim()
                if ($answer -eq 'q') { Exit-Wizard }
                if (-not $answer) { return $currentVal }
                $number = 0
                if ([int]::TryParse($answer, [ref]$number) -and $number -ge $Minimum -and $number -le $Maximum) {
                    return $number
                }
                $errorMsg = "请输入 $Minimum 到 $Maximum 之间的整数。"
            }
            default {
                if ($key.KeyChar -ne [char]0 -and (-not [char]::IsControl($key.KeyChar))) {
                    $errorMsg = ''
                    if ($inputBuffer.Length -lt 12) {
                        $inputBuffer += $key.KeyChar
                    }
                }
            }
        }
    }
}

$ErrorActionPreference = 'Stop'
$savedEnv = @{
    NodeVersion = $env:CODEX_FPD_NODE_VERSION
    NodeSource  = $env:CODEX_FPD_NODE_SOURCE
    FromPs      = $env:CODEX_FPD_FROM_PS
}

try {
    if (-not $Json -and -not $script:IsOutputRedirected) {
        try {
            [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
            [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
        } catch {}
    }

    $nodeSource = 'PATH'
    $node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    $requested = if ($NodeVersion) { [version]($NodeVersion -replace '^v', '') }
    if ($env:NVM_HOME -and (Test-Path -LiteralPath $env:NVM_HOME -PathType Container)) {
        $installed = Get-ChildItem -LiteralPath $env:NVM_HOME -Directory |
            Where-Object { $_.Name -match '^v\d+\.\d+\.\d+$' } |
            Where-Object {
                $v = [version]$_.Name.Substring(1)
                $v.Major -ge 22 -and (-not $requested -or $v -eq $requested) -and (Test-Path -LiteralPath (Join-Path $_.FullName 'node.exe'))
            } |
            Sort-Object { [version]$_.Name.Substring(1) } -Descending |
            Select-Object -First 1
        if ($installed) {
            $node = Join-Path $installed.FullName 'node.exe'
            $nodeSource = 'nvm'
        }
    }
    if (-not $node) { throw '未找到 Node.js，请安装 Node.js 24 LTS 后重新打开终端。' }
    $version = [version](& $node -p 'process.versions.node')
    if ($version.Major -lt 22) { throw "当前 Node.js $version 过旧，需要 22 或更高版本。" }
    if ($requested -and $requested -ne $version) { throw "未找到指定的 Node.js $requested。" }

    if ($Install) {
        $npm = Join-Path (Split-Path -Parent $node) 'npm.cmd'
        if (-not (Test-Path -LiteralPath $npm -PathType Leaf)) {
            throw '所选 Node.js 旁未找到 npm.cmd，请安装包含 npm 的 Node.js。'
        }
        Write-Host "使用 Node $version 安装锁定的项目依赖，不访问 Codex 登录。"
        & $npm ci --prefix (Join-Path $PSScriptRoot '.runtime') --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw '安装失败，请检查 npm 网络配置后重试。' }
        Write-Host '安装完成。双击 Start.cmd 进入检测菜单。'
        exit 0
    }
    $cli = Join-Path $PSScriptRoot '.runtime\node_modules\lmfpd\bin\fpd.js'
    if (-not (Test-Path -LiteralPath $cli)) { throw '尚未安装检测引擎，请先双击 Install.cmd。' }

    if ($Interactive -or $PSBoundParameters.Count -eq 0) {
        if ($script:IsInteractiveTty) {
            # 四步共用备用屏幕，避免 Windows Terminal 把旧菜单留在滚动记录中。
            $script:WizardActive = $true
            [Console]::Write("$($script:Esc)[?1049h$($script:Esc)[?25l")
            $layout = Get-CardLayout
            $loadingLines = Format-StepHeaderLines -Layout $layout -ActiveStep 1
            [void]$loadingLines.Add("$($layout.Indent)$($script:Theme.Muted)正在读取本机 Codex 模型目录...$($script:Theme.Reset)")
            Write-ScreenFrame -Lines $loadingLines -Layout $layout
        } else {
            Write-Host 'Codex 模型指纹检测'
        }

        $codex = (Get-Command codex.exe,codex.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if (-not $codex) { throw '未找到 Codex CLI，请先安装并使用自己的 ChatGPT 账号登录。' }
        $rawCatalog = & $codex debug models -c "model_provider='openai'"
        if ($LASTEXITCODE -ne 0) { throw '读取 Codex 模型目录失败。' }
        $catalog = $rawCatalog | ConvertFrom-Json
        $models = @($catalog.models | Where-Object { $_.visibility -eq 'list' -and $_.slug })
        if ($models.Count -eq 0) { throw 'Codex 模型目录中没有可选择的模型。' }

        if (-not $PSBoundParameters.ContainsKey('Model')) {
            $configDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
            $configPath = Join-Path $configDir 'config.toml'
            if (Test-Path -LiteralPath $configPath -PathType Leaf) {
                foreach ($line in [System.IO.File]::ReadLines($configPath)) {
                    if ($line -match '^\s*\[') { break }
                    if ($line -match '^\s*model\s*=\s*(["''])(?<slug>[^"'']+)\1\s*(?:#.*)?$') {
                        if ($models.slug -contains $Matches.slug) { $Model = $Matches.slug }
                        break
                    }
                }
            }
        }

        $Model = Read-MenuChoice `
            -Step 1 `
            -Title '选择模型' `
            -RightTag '本机 Codex 模型目录' `
            -Options @($models.slug) `
            -Default $Model

        $selectedModel = $models | Where-Object { $_.slug -eq $Model } | Select-Object -First 1
        $efforts = @($selectedModel.supported_reasoning_levels | ForEach-Object { $_.effort } | Where-Object { $_ })
        if ($efforts.Count -eq 0) { throw "模型 $Model 未提供可选的思考强度。" }
        $defaultEffort = if ($efforts -contains $Effort) { $Effort } else { $selectedModel.default_reasoning_level }

        $t = $script:Theme
        $Effort = Read-MenuChoice `
            -Step 2 `
            -Title '选择思考强度' `
            -RightTag "$($efforts.Count) 项可选" `
            -Options $efforts `
            -Default $defaultEffort `
            -Hints $script:EffortHints `
            -SummaryParts @("$($t.Text)$($t.Bold)$Model$($t.Reset)")

        $Rounds = Read-NumberInput `
            -Step 3 `
            -Title '输入检测轮次' `
            -Description '连续执行多少轮独立指纹采样（每轮独立抽取题目并评分）' `
            -Default $Rounds `
            -Minimum 1 `
            -Maximum 100 `
            -Unit '轮' `
            -SummaryParts @(
                "$($t.Text)$($t.Bold)$Model$($t.Reset)",
                "$($t.Accent)$Effort$($t.Reset)"
            )

        $Count = Read-NumberInput `
            -Step 4 `
            -Title '输入每轮采样次数' `
            -Description '每轮并发发送的独立采样条数（3 条可计算参考置信度）' `
            -Default $Count `
            -Minimum 1 `
            -Maximum 3 `
            -Unit '条' `
            -RoundsForPreview $Rounds `
            -SummaryParts @(
                "$($t.Text)$($t.Bold)$Model$($t.Reset)",
                "$($t.Accent)$Effort$($t.Reset)",
                "$($t.Text)共 $Rounds 轮$($t.Reset)"
            )

        Close-WizardScreen
    }

    $cliArgs = @('-m', $Model, '-e', $Effort, '--count', "$Count", '-n', "$Rounds", '-p', "$([Math]::Min($Parallel, $Count))", '--timeout', "$TimeoutSeconds")
    $cliArgs += @('--retries', "$script:SampleRetries")
    if ($Output) { $cliArgs += @('--output', $Output) }
    if ($Json) { $cliArgs += '--json' }

    if (-not $Json -and (-not $script:IsInteractiveTty)) {
        Write-Host "Node $version ($nodeSource) | $Model | $Effort | 每轮 $Count 条，共 $Rounds 轮"
        $planned = $Count * $Rounds * @($Model.Split(',') | Where-Object { $_.Trim() }).Count
        Write-Host "计划采样 $planned 条，每条最多重试 $script:SampleRetries 次，最多请求 $($planned * (1 + $script:SampleRetries)) 次。"
        Write-Host '使用当前 Codex ChatGPT 登录，访问官方端点。'
        if ($Count -lt 3) { Write-Host '每轮少于 3 条时仅显示候选排名，不提供置信度。' }
        if (-not $Output) { Write-Host '结果仅显示在终端，不保存报告。' }
    }

    $nodeArgs = @()
    if ($version -ge [version]'24.5' -or ($version.Major -eq 22 -and $version.Minor -ge 21)) {
        $nodeArgs += '--use-env-proxy'
    }

    $env:CODEX_FPD_NODE_VERSION = "$version"
    $env:CODEX_FPD_NODE_SOURCE = $nodeSource
    $env:CODEX_FPD_FROM_PS = '1'

    & $node @nodeArgs (Join-Path $PSScriptRoot 'codex-fingerprint.mjs') @cliArgs
    exit $LASTEXITCODE
} catch {
    Close-WizardScreen
    Write-ErrorPanel $_.Exception.Message
    exit 1
} finally {
    Close-WizardScreen
    if ($null -eq $savedEnv.NodeVersion) { Remove-Item Env:CODEX_FPD_NODE_VERSION -ErrorAction SilentlyContinue } else { $env:CODEX_FPD_NODE_VERSION = $savedEnv.NodeVersion }
    if ($null -eq $savedEnv.NodeSource) { Remove-Item Env:CODEX_FPD_NODE_SOURCE -ErrorAction SilentlyContinue } else { $env:CODEX_FPD_NODE_SOURCE = $savedEnv.NodeSource }
    if ($null -eq $savedEnv.FromPs) { Remove-Item Env:CODEX_FPD_FROM_PS -ErrorAction SilentlyContinue } else { $env:CODEX_FPD_FROM_PS = $savedEnv.FromPs }
    if ($script:PauseRequested) {
        $layout = Get-CardLayout
        $t = $script:Theme
        [Console]::Write("`r`n$($layout.Indent)$($t.Muted)按任意键关闭窗口...$($t.Reset) ")
    }
}
