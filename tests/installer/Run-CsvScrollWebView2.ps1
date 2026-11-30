param([Parameter(Mandatory=$true)][string] $Payload)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $env:RUNNER_TEMP) { throw 'An isolated GitHub-hosted Windows runner is required.' }
if ((Get-Process -Name 'MD-Split' -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'MD Split'))) { throw 'Existing application data or processes found.' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class UnlimitedScrollMouse {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, int data, UIntPtr extra);
}
'@

$root = Join-Path $env:RUNNER_TEMP ('mdsplit-unlimited-scroll-' + [Guid]::NewGuid().ToString('N'))
$app = Join-Path $root 'Application'
$null = [IO.Directory]::CreateDirectory($root)
Copy-Item -LiteralPath (Resolve-Path -LiteralPath $Payload).Path -Destination $app -Recurse
foreach ($sid in @('*S-1-15-2-2:(OI)(CI)(RX)', '*S-1-15-2-1:(OI)(CI)(RX)')) {
    & (Join-Path $env:WINDIR 'System32\icacls.exe') (Join-Path $app 'WebView2Runtime') /grant $sid /T /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not grant temporary runtime access.' }
}
$data = Join-Path $app 'Data'
$null = [IO.Directory]::CreateDirectory($data)
[IO.File]::WriteAllText((Join-Path $data 'settings.json'), '{"language":"ja","welcomeShown":true,"updateCheckDays":-1,"openPolicy":"tabs","sessionPolicy":"clear"}', [Text.UTF8Encoding]::new($false))
$exe = Join-Path $app 'MD-Split.exe'
$fixtures = @{}
foreach ($count in @(5000,10000)) {
    $path = Join-Path $root ("scroll-$count.csv")
    $text = [Text.StringBuilder]::new()
    $null = $text.AppendLine('ID,Name,Value')
    for ($i=1; $i -lt $count; $i++) { $null = $text.AppendLine("row$i,value,$i") }
    [IO.File]::WriteAllText($path,$text.ToString(),[Text.UTF8Encoding]::new($false))
    $fixtures[$count] = @{path=$path; hash=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash}
}
$process = $null
function Get-Window {
    $cond = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty,$process.Id)
    return [Windows.Automation.AutomationElement]::RootElement.FindFirst([Windows.Automation.TreeScope]::Children,$cond)
}
function Find-Name([string]$Name) {
    $window = Get-Window
    if ($null -eq $window) { return $null }
    try {
        $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Name)
        return $window.FindFirst([Windows.Automation.TreeScope]::Descendants,$condition)
    } catch [Windows.Automation.ElementNotAvailableException] { return $null }
}
function Wait-Name([string]$Name,[int]$Seconds=90) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        $process.Refresh()
        if ($process.HasExited) { throw 'The application exited before the expected element appeared.' }
        $element = Find-Name $Name
        if ($null -ne $element) {
            try { if ($element.Current.IsEnabled -and -not $element.Current.IsOffscreen) { return $element } } catch [Windows.Automation.ElementNotAvailableException] { }
        }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Element was not visible: $Name"
}
function Cell-Name([int]$Row) { return "$Row" + '行 1列を編集' }
function Get-Box($Element) {
    if ($null -eq $Element) { return $null }
    try {
        $box = $Element.Current.BoundingRectangle
        if ($box.IsEmpty -or $box.Width -le 0 -or $box.Height -le 0 -or [double]::IsInfinity($box.Top)) { return $null }
        return $box
    } catch [Windows.Automation.ElementNotAvailableException] { return $null }
}
function Wait-Moved([int]$Row,[double]$PreviousTop,[int]$Direction,[int]$Seconds=15) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        $box = Get-Box (Find-Name (Cell-Name $Row))
        if ($null -ne $box -and ($box.Top-$PreviousTop)*$Direction -gt 3) { return $box }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    $actual = if ($null -eq $box) { 'unavailable' } else { $box.Top }
    throw "Row $Row did not move in direction $Direction. Before=$PreviousTop after=$actual"
}
function Place-Pointer($Element) {
    $window = Get-Window
    [void][UnlimitedScrollMouse]::SetForegroundWindow([IntPtr]$window.Current.NativeWindowHandle)
    $point = $Element.GetClickablePoint()
    if (-not [UnlimitedScrollMouse]::SetCursorPos([int]$point.X,[int]$point.Y)) { throw 'Could not move the pointer.' }
}
function Click($Element) {
    Place-Pointer $Element
    [UnlimitedScrollMouse]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    [UnlimitedScrollMouse]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
}
function Wheel([int]$Delta) {
    [UnlimitedScrollMouse]::mouse_event(2048,0,0,$Delta,[UIntPtr]::Zero)
}
try {
    foreach ($count in @(5000,10000)) {
        $process = Start-Process -FilePath $exe -ArgumentList ('"' + $fixtures[$count].path + '"') -PassThru
        $button = Wait-Name '⚠️ 無制限で表示'
        Click $button
        $null = Wait-Name (Cell-Name 6)
        $first = Wait-Name (Cell-Name 6)
        $before = Get-Box $first
        if ($null -eq $before) { throw 'Could not inspect the first row rectangle.' }
        # Move one notch while keeping this cell visible, then compare actual
        # coordinates. IsOffscreen alone is unreliable for large WebView2 tables.
        Place-Pointer $first
        Wheel (-120)
        $down = Wait-Moved 6 $before.Top (-1)
        Write-Output "PASS: unlimited $count rows wheel-down moved row 6 from $($before.Top) to $($down.Top)."
        # Check the reverse motion from actual UIA rectangle coordinates.
        Wheel 120
        $up = Wait-Moved 6 $down.Top 1
        Write-Output "PASS: unlimited $count rows wheel-up moved row 6 from $($down.Top) to $($up.Top)."
        # Large, repeated wheel events emulate fast travel. Require an actual
        # clickable point inside the window for the final row.
        $reached = $false
        for ($i=0; $i -lt 60; $i++) {
            Wheel (-12000)
            Start-Sleep -Milliseconds 250
            $last = Find-Name (Cell-Name $count)
            if ($null -eq $last) { continue }
            try {
                $point = $last.GetClickablePoint()
                $windowBox = (Get-Window).Current.BoundingRectangle
                if ($point.X -ge $windowBox.Left -and $point.X -lt $windowBox.Right -and $point.Y -ge $windowBox.Top -and $point.Y -lt $windowBox.Bottom) { $reached = $true; break }
            } catch [System.Exception] { }
        }
        if (-not $reached) { throw "Wheel scrolling did not expose a clickable point in final row $count." }
        Write-Output "PASS: unlimited $count rows reached the final row after $($i+1) wheel events."
        if ((Get-FileHash -LiteralPath $fixtures[$count].path -Algorithm SHA256).Hash -cne $fixtures[$count].hash) { throw 'The benchmark changed the source CSV.' }
        if (-not $process.CloseMainWindow() -or -not $process.WaitForExit(45000) -or $process.ExitCode -ne 0) { throw 'Application did not close normally.' }
        $process = $null
    }
} finally {
    if ($process -and -not $process.HasExited) {
        try { $null=$process.CloseMainWindow() } catch {}
        if (-not $process.WaitForExit(3000)) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue }
    }
}
