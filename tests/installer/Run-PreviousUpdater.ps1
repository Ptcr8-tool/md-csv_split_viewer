param(
    [Parameter(Mandatory = $true)][string] $OldSetup,
    [Parameter(Mandatory = $true)][string] $CandidateSetup,
    [Parameter(Mandatory = $true)][string] $CandidateProof,
    [Parameter(Mandatory = $true)][string] $CandidateVersion,
    [ValidateSet('1.0.3', '1.1.0', '1.1.1', '1.1.4')][string] $OldVersion = '1.0.3',
    [switch] $AssumeOlderForTest
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:OS -ne 'Windows_NT' -or -not $env:RUNNER_TEMP) { throw 'An isolated GitHub-hosted Windows runner is required.' }
$old = (Resolve-Path -LiteralPath $OldSetup).Path
$candidate = (Resolve-Path -LiteralPath $CandidateSetup).Path
$proof = (Resolve-Path -LiteralPath $CandidateProof).Path
$expectedOldSha = @{
    '1.0.3' = '172cf4a064cbdd3016241403d64762ad6ea3a420560c85ad5df639873a5aa24a'
    '1.1.0' = '882eb35b0d7bf89d59c45eeac7cccc0e5a31199d9015b6acd6617ddc3c90da30'
    '1.1.1' = 'd128adc0d52376bf7265bf082b97e0501c706b6eacec66c2fdbb5a94038cce0f'
    '1.1.4' = 'b94f926dec0212dccbec7643faa7504395c436e37d86c7f4cd3b94b8903a8e3f'
}[$OldVersion]
if ((Get-FileHash -LiteralPath $old -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expectedOldSha) { throw "The old setup does not match published v$OldVersion." }
if ($CandidateVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid candidate version.' }
$root = Join-Path $env:RUNNER_TEMP ('md-split-legacy-updater-' + [guid]::NewGuid().ToString('N'))
$app = Join-Path $root 'Application'
[void][IO.Directory]::CreateDirectory($root)
$setup = Start-Process -FilePath $old -ArgumentList @('/S', "/D=$app") -PassThru
if (-not $setup.WaitForExit(900000) -or $setup.ExitCode -ne 0) { throw "Could not install the verified v$OldVersion setup." }
if (-not (Test-Path -LiteralPath (Join-Path $app 'MD-Split.dll') -PathType Leaf)) { throw 'The old application DLL is missing.' }
& dotnet publish tests/legacy-updater/LegacyUpdaterProbe.csproj -c Release -o $app
if ($LASTEXITCODE -ne 0) { throw 'Could not build the updater compatibility probe.' }
$override = if ($AssumeOlderForTest) { '0.0.0' } else { '-' }
& dotnet (Join-Path $app 'LegacyUpdaterProbe.dll') $candidate $proof $CandidateVersion (Join-Path $root 'Updates') $override $OldVersion
if ($LASTEXITCODE -ne 0) { throw "The shipped v$OldVersion updater rejected the candidate or its provenance." }

# Each probe installs into its own directory on the same disposable runner.
# Since v1.1.1, a fresh install claims Explorer verbs by default. Leaving an
# earlier install behind can open a modal conflict dialog even in silent setup.
$uninstaller = Start-Process -FilePath (Join-Path $app 'Uninstall.exe') -ArgumentList '/S' -PassThru
if (-not $uninstaller.WaitForExit(180000) -or $uninstaller.ExitCode -ne 0) { throw "Could not uninstall the v$OldVersion probe." }
$deadline = [DateTime]::UtcNow.AddMinutes(3)
while ((Test-Path -LiteralPath $app) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Seconds 1 }
if (Test-Path -LiteralPath $app) { throw "The v$OldVersion probe installation was not removed." }
Write-Output "PASS: removed the isolated v$OldVersion installation before the next updater check."
