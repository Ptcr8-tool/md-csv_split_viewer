param(
    [Parameter(Mandatory=$true)][Alias('BaselinePayload')][string]$NormalPayload,
    [Parameter(Mandatory=$true)][Alias('CandidatePayload')][string]$ReadyToRunPayload,
    [Parameter(Mandatory=$true)][string]$Runtime,
    [Parameter(Mandatory=$true)][string]$ReportPath,
    [ValidateRange(3,10)][int]$Samples = 5,
    [switch]$CompareRevisions
)
$ErrorActionPreference = 'Stop'
# Never run this benchmark against a user's machine or installation.
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:OS -ne 'Windows_NT' -or -not $env:RUNNER_TEMP) { throw 'An isolated GitHub-hosted Windows runner is required.' }
if ((Get-Process -Name 'MD-Split' -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'MD Split')) -or (Test-Path -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\MD Split')) { throw 'Existing application or installation found; refusing the benchmark.' }
$variants = if ($CompareRevisions) { @('baseline','candidate') } else { @('normal','r2r') }
$formats = if ($CompareRevisions) { @('welcome','blank','md','csv') } else { @('txt','log','py','md') }
$payloads = @{}
$payloads[$variants[0]] = (Resolve-Path -LiteralPath $NormalPayload).Path
$payloads[$variants[1]] = (Resolve-Path -LiteralPath $ReadyToRunPayload).Path
$runtimePath = (Resolve-Path -LiteralPath $Runtime).Path
foreach ($payload in $payloads.Values) {
    if (-not (Test-Path -LiteralPath (Join-Path $payload 'MD-Split.exe') -PathType Leaf) -or -not (Test-Path -LiteralPath (Join-Path $payload 'wwwroot/index.html') -PathType Leaf)) { throw 'A complete published payload is required.' }
    if ((Test-Path -LiteralPath (Join-Path $payload 'Data')) -or (Test-Path -LiteralPath (Join-Path $payload 'WebView2Runtime'))) { throw 'Payload must not contain a profile or runtime.' }
}
if (-not (Test-Path -LiteralPath (Join-Path $runtimePath 'msedgewebview2.exe') -PathType Leaf)) { throw 'A complete fixed WebView2 runtime is required.' }

$root = Join-Path $env:RUNNER_TEMP ('mdsplit-native-compare-' + [Guid]::NewGuid().ToString('N'))
$app = Join-Path $root 'Application'
$data = Join-Path $app 'Data'
$report = [IO.Path]::GetFullPath($ReportPath)
$process = $null
$completed = $false
[void][IO.Directory]::CreateDirectory($root)
try {
    # Determine exactly which published bytes differ. Keep runtime and profile in
    # one fixed location, and replace only build differences after clean shutdown.
    $inventories = @{}
    foreach ($variant in $variants) {
        $base = $payloads[$variant]
        $map = @{}
        foreach ($file in @(Get-ChildItem -LiteralPath $base -File -Recurse)) {
            $relative = [IO.Path]::GetRelativePath($base, $file.FullName)
            $map[$relative] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
        }
        $inventories[$variant] = $map
    }
    $left = $inventories[$variants[0]]
    $right = $inventories[$variants[1]]
    $different = @((@($left.Keys) + @($right.Keys)) | Sort-Object -Unique | Where-Object {
        -not $left.ContainsKey($_) -or -not $right.ContainsKey($_) -or $left[$_] -ne $right[$_]
    })
    if ($different.Count -eq 0) { throw 'The two published payloads are identical; no comparison is possible.' }
    if (-not $CompareRevisions -and @($different | Where-Object { $_ -match '^wwwroot[\\/]' }).Count -gt 0) { throw 'The web assets differ between variants.' }

    Copy-Item -LiteralPath $payloads[$variants[0]] -Destination $app -Recurse
    Copy-Item -LiteralPath $runtimePath -Destination (Join-Path $app 'WebView2Runtime') -Recurse
    foreach ($sid in @('*S-1-15-2-2:(OI)(CI)(RX)', '*S-1-15-2-1:(OI)(CI)(RX)')) {
        & (Join-Path $env:WINDIR 'System32/icacls.exe') (Join-Path $app 'WebView2Runtime') /grant $sid /T /Q | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not grant runtime read access.' }
    }
    $active = $variants[0]
    function Select-Variant([string]$Variant) {
        if ($script:active -eq $Variant) { return }
        if (Get-Process -Name 'MD-Split' -ErrorAction SilentlyContinue) { throw 'Editor is still running before variant switch.' }
        foreach ($relative in $different) {
            $source = Join-Path $payloads[$Variant] $relative
            $destination = Join-Path $app $relative
            if (Test-Path -LiteralPath $source -PathType Leaf) {
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
                Copy-Item -LiteralPath $source -Destination $destination -Force
                if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $inventories[$Variant][$relative]) { throw 'Variant file copy did not match its published hash.' }
            } elseif (Test-Path -LiteralPath $destination -PathType Leaf) { Remove-Item -LiteralPath $destination -Force }
        }
        $script:active = $Variant
    }
    function Wait-WebViewExit {
        $prefix = (Join-Path $app 'WebView2Runtime') + [IO.Path]::DirectorySeparatorChar
        $deadline = [DateTime]::UtcNow.AddSeconds(45)
        do {
            $remaining = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { -not $_.ExecutablePath -or $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
            if ($remaining.Count -eq 0) { return }
            Start-Sleep -Milliseconds 200
        } while ([DateTime]::UtcNow -lt $deadline)
        throw 'Fixed WebView2 runtime did not exit after closing the editor.'
    }
    function Move-TestProfile([string]$Source, [string]$Destination) {
        # After shutdown Windows may briefly retain handles to the cache.
        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        while ($true) {
            try { [IO.Directory]::Move($Source, $Destination); return }
            catch {
                if ([DateTime]::UtcNow -ge $deadline) { throw }
                Start-Sleep -Milliseconds 200
            }
        }
    }
    function Measure-Forward([string]$Path) {
        # Use the ordinary launch path (no diagnostics on the second process).
        $name = [IO.Path]::GetFileName($Path)
        if ($process.MainWindowTitle.Contains($name)) { throw 'Forwarded file was already active.' }
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $sender = Start-Process -FilePath (Join-Path $app 'MD-Split.exe') -ArgumentList ('"' + $Path + '"') -PassThru
        do {
            $process.Refresh()
            if ($process.HasExited) { throw 'Primary process exited during file forwarding.' }
            if ($process.MainWindowTitle.Contains($name)) {
                $elapsed = [Math]::Round($clock.Elapsed.TotalMilliseconds,2)
                if (-not $sender.WaitForExit(10000) -or $sender.ExitCode -ne 0 -or -not $process.Responding) { throw 'File forwarding did not complete normally.' }
                return $elapsed
            }
            Start-Sleep -Milliseconds 5
        } while ($clock.Elapsed.TotalSeconds -lt 20)
        throw 'The forwarded document did not become the active tab.'
    }
    function Measure-One([string]$Variant, [string]$Format, [string]$File, [bool]$Warmup, [int]$Round) {
        if (Get-Process -Name 'MD-Split' -ErrorAction SilentlyContinue) { throw 'Editor was not fully stopped before measurement.' }
        Select-Variant $Variant
        $welcome = $Format -eq 'welcome'
        $blank = $Format -eq 'blank'
        $arguments = @('--startup-trace')
        # Keep separate warm WebView caches at the same path for each revision.
        # Every welcome run instead starts with only the installer language.
        $savedProfile = Join-Path $root "profile-$Variant"
        if ($welcome) {
            [void][IO.Directory]::CreateDirectory($data)
            [IO.File]::WriteAllText((Join-Path $data 'install-language.txt'), 'ja')
        } else {
            if ($CompareRevisions -and (Test-Path -LiteralPath $savedProfile)) { Move-TestProfile $savedProfile $data }
            if (-not (Test-Path -LiteralPath $data)) {
                [void][IO.Directory]::CreateDirectory($data)
                $settings = @{welcomeShown=$true; updateCheckDays=-1; sessionPolicy='clear'; openPolicy='tabs'}
                if ($CompareRevisions) { $settings.language = 'ja'; $settings.startupFormat = 'md' }
                [IO.File]::WriteAllText((Join-Path $data 'settings.json'), ($settings | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
            }
            if (-not $blank) { $arguments += '"' + $File + '"' }
        }
        # The root is unique to this disposable hosted-runner test.
        Get-ChildItem -LiteralPath $data -Filter 'startup-trace-*.json' -File | Remove-Item -Force
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $script:process = Start-Process -FilePath (Join-Path $app 'MD-Split.exe') -ArgumentList $arguments -PassThru
        $deadline = [DateTime]::UtcNow.AddSeconds(90)
        $trace = $null
        $observed = $null
        do {
            $process.Refresh()
            if ($process.HasExited) { throw 'Editor exited before the trace was written.' }
            $traces = @(Get-ChildItem -LiteralPath $data -Filter 'startup-trace-*.json' -File)
            if ($traces.Count -gt 1) { throw 'Expected exactly one trace for the new process.' }
            if ($traces.Count -eq 1) {
                try {
                    $candidate = [IO.File]::ReadAllText($traces[0].FullName) | ConvertFrom-Json
                    if ($null -ne $candidate.elapsedFromMainMs.EditorRendered) { $trace = $candidate; $observed = [Math]::Round($clock.Elapsed.TotalMilliseconds,2); break }
                } catch [IO.IOException] { }
            }
            Start-Sleep -Milliseconds 50
        } while ([DateTime]::UtcNow -lt $deadline)
        if (-not $trace) { throw 'Editor did not render within the timeout.' }
        if ($trace.schemaVersion -ne 1 -or $trace.windowScope -ne 'first-created' -or $null -eq $trace.processToMainMs -or $trace.processToMainMs -lt 0 -or $trace.elapsedFromMainMs.PSObject.Properties['SecondaryInstance'] -or $trace.elapsedFromMainMs.PSObject.Properties['RestoredWindowPresent']) { throw 'Trace does not describe a new primary window.' }
        $required = @('MainEntry','WindowCreated','WindowShown','WebEnvironmentStart','WebEnvironmentReady','WebControllerReady','NavigationStart','BootstrapReady','EditorRendered')
        if ($welcome -or $blank) { $required += 'NoCommandFile' }
        else { $required += @('SingleCommandFile','CommandFileInTracedWindow','FileReadStart','FileReadComplete') }
        foreach ($stage in $required) {
            $entry = $trace.elapsedFromMainMs.PSObject.Properties[$stage]
            if (-not $entry -or $entry.Value -isnot [ValueType] -or [double]::IsNaN([double]$entry.Value) -or [double]::IsInfinity([double]$entry.Value) -or $entry.Value -lt 0) { throw "Invalid or missing trace stage: $stage" }
        }
        # Rendered is a two-frame signal, not proof of actual input latency.
        # Verify the visible native window and responsiveness separately.
        $responsive = $false
        $uiDeadline = [DateTime]::UtcNow.AddSeconds(10)
        do {
            $process.Refresh()
            if ($process.HasExited) { throw 'Editor exited after rendering.' }
            $expected = if ($welcome) { 'の使い方.md' } elseif ($blank) { '無題.md' } else { [IO.Path]::GetFileName($File) }
            if ($process.MainWindowHandle -ne [IntPtr]::Zero -and $process.MainWindowTitle.Contains($expected) -and $process.Responding) { $responsive = $true; break }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $uiDeadline)
        if (-not $responsive) { throw 'Editor window was absent, unresponsive or did not display the requested file.' }
        $result = [ordered]@{ variant=$Variant; format=$Format; warmup=$Warmup; round=$Round; processToMainMs=$trace.processToMainMs; editorRenderedFromMainMs=$trace.elapsedFromMainMs.EditorRendered; estimatedProcessToRenderedMs=[Math]::Round($trace.processToMainMs + $trace.elapsedFromMainMs.EditorRendered,2); observedLaunchToTraceMs=$observed; stages=$trace.elapsedFromMainMs }
        if ($CompareRevisions -and $Format -eq 'md') { $result.forwardToTitleMs = Measure-Forward $secondFile }
        Write-Host ('STARTUP_SAMPLE ' + ($result | ConvertTo-Json -Depth 8 -Compress))
        if (-not $process.CloseMainWindow() -or -not $process.WaitForExit(45000) -or $process.ExitCode -ne 0) { throw 'Editor did not close normally.' }
        $script:process = $null
        if (Get-Process -Name 'MD-Split' -ErrorAction SilentlyContinue) { throw 'Editor process remains after close.' }
        Wait-WebViewExit
        if ($welcome) { Move-TestProfile $data (Join-Path $root "welcome-$Variant-$Round") }
        elseif ($CompareRevisions) { Move-TestProfile $data $savedProfile }
        return $result
    }

    $results = [Collections.Generic.List[object]]::new()
    $secondFile = Join-Path $root 'second document.md'
    if ($CompareRevisions) { [IO.File]::WriteAllText($secondFile, "# Second document`r`nAnother tab.`r`n") }
    foreach ($format in $formats) {
        $file = Join-Path $root ("startup.$format")
        if ($format -eq 'csv') {
            $rows = @(1..100 | ForEach-Object { "$_,Example $_,ok" })
            [IO.File]::WriteAllLines($file, (@('id,name,status') + $rows), [Text.UTF8Encoding]::new($false))
        } elseif ($format -notin @('welcome','blank')) {
            [IO.File]::WriteAllText($file, "Example startup document`r`nSecond line`r`n", [Text.UTF8Encoding]::new($false))
        }
        # One excluded warmup per variant and format; alternate order each round.
        for ($round = 0; $round -le $Samples; $round++) {
            $order = if ($round % 2 -eq 0) { $variants } else { $variants[1,0] }
            foreach ($variant in $order) {
                $entry = Measure-One $variant $format $file ($round -eq 0) $round
                $results.Add($entry)
            }
        }
    }
    if ($CompareRevisions) { $formats += 'secondary-md' }
    $summaries = foreach ($format in $formats) {
        $sourceFormat = if ($format -eq 'secondary-md') { 'md' } else { $format }
        $metric = if ($format -eq 'secondary-md') { 'forwardToTitleMs' } else { 'estimatedProcessToRenderedMs' }
        foreach ($variant in $variants) {
            $values = @($results | Where-Object { $_.format -eq $sourceFormat -and $_.variant -eq $variant -and -not $_.warmup } | ForEach-Object { $_[$metric] } | Sort-Object)
            if ($values.Count -ne $Samples) { throw 'Incorrect number of benchmark samples.' }
            $middle = [int][Math]::Floor($values.Count / 2)
            $median = if ($values.Count % 2 -eq 1) { $values[$middle] } else { ($values[$middle - 1] + $values[$middle]) / 2 }
            [ordered]@{ format=$format; variant=$variant; metric=$metric; medianMs=[Math]::Round($median,2); samplesMs=$values }
        }
    }
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($report))
    [IO.File]::WriteAllText($report, ([ordered]@{ schemaVersion=1; measurement='processToMainMs + EditorRendered'; processToMainIsWallClockEstimate=$true; launchToTraceIncludesPollingAndTraceWrite=$true; inputReadinessNotMeasured=$true; warmupRunsPerVariantAndFormat=1; samplesPerVariantAndFormat=$Samples; order='alternating'; summaries=@($summaries); results=$results.ToArray() } | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
    foreach ($summary in $summaries) { Write-Output ('STARTUP_SUMMARY ' + ($summary | ConvertTo-Json -Compress)) }
    $completed = $true
} finally {
    if ($process -and -not $process.HasExited) { try { $null = $process.CloseMainWindow() } catch { }; if (-not $process.WaitForExit(3000)) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue; $null = $process.WaitForExit(10000) } }
    if ($completed -and (Test-Path -LiteralPath $root)) {
        $deadline = [DateTime]::UtcNow.AddSeconds(45)
        do { try { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction Stop } catch { Start-Sleep -Milliseconds 500 } } while ((Test-Path -LiteralPath $root) -and [DateTime]::UtcNow -lt $deadline)
    }
}
