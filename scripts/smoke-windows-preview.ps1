[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ArtifactDirectory,
    [switch]$VerifyBundledNotices,
    [switch]$ReleaseCandidate
)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) {
    throw 'The preview installation smoke is restricted to disposable GitHub-hosted Windows runners.'
}

$root = Join-Path $env:RUNNER_TEMP ("pet-install-smoke-" + [Guid]::NewGuid().ToString('N'))
$installDir = Join-Path $root 'install'
$installerName = if ($ReleaseCandidate) { 'ai-desktop-pet-windows-x64-setup.exe' } else { 'ai-desktop-pet-unsigned-preview-windows-x64.exe' }
$installer = Join-Path $ArtifactDirectory $installerName
$provenance = Get-Content -Raw (Join-Path $ArtifactDirectory 'package-provenance.json') | ConvertFrom-Json
$expected = (Get-Content -Raw (Join-Path $PSScriptRoot '../src-tauri/tauri.conf.json') | ConvertFrom-Json).version
$mode = if ($ReleaseCandidate) { 'release-candidate' } else { 'preview' }
if ($provenance.mode -cne $mode -or $null -ne $provenance.signatureSha256 -or $provenance.sha -cne $env:GITHUB_SHA) {
    throw 'Expected this exact workflow checkout unsigned installer.'
}
if ($ReleaseCandidate) {
    $expected = node scripts/windows-release.mjs version
    if ($LASTEXITCODE -ne 0 -or $env:GITHUB_REPOSITORY -cne 'blackSnack/ai-desktop-pet' -or
        $env:GITHUB_EVENT_NAME -cne 'push' -or $env:GITHUB_REF -cne 'refs/heads/main' -or
        $provenance.version -cne $expected -or $provenance.runId -cne $env:GITHUB_RUN_ID -or
        $provenance.runAttempt -cne $env:GITHUB_RUN_ATTEMPT -or -not $VerifyBundledNotices) {
        throw 'Release smoke requires the candidate for this main run/attempt and verified installed notices.'
    }
}
if ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ine $provenance.digest) {
    throw 'Installer is not the package recorded in staging.'
}

New-Item -ItemType Directory -Force $root | Out-Null
$setup = $null
$app = $null
try {
    # NSIS reads /D as the rest of the command line; the path must be
    # last and bare, even when runner paths contain spaces.
    $setup = Start-Process -FilePath $installer -ArgumentList "/S /D=$installDir" -PassThru
    if (-not $setup.WaitForExit(90000)) { throw 'Silent NSIS install timed out.' }
    if ($setup.ExitCode -ne 0) { throw "Silent NSIS install returned $($setup.ExitCode)." }

    if ($VerifyBundledNotices) {
        $targetNotices = Join-Path $installDir 'notices'
        $notices = @(Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot '../src-tauri/release-notices') -File)
        $installed = @(Get-ChildItem -LiteralPath $targetNotices -File)
        if ($notices.Count -ne 9 -or $installed.Count -ne $notices.Count) { throw 'Installed notice set is incomplete.' }
        foreach ($notice in $notices) {
            $candidate = Join-Path $targetNotices $notice.Name
            if ((Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash -cne (Get-FileHash -LiteralPath $notice.FullName -Algorithm SHA256).Hash) {
                throw "Installed notice differs: $($notice.Name)"
            }
            "Verified installed local notice: notices/$($notice.Name)" >> $env:GITHUB_STEP_SUMMARY
        }
    }
    $binary = Join-Path $installDir 'ai-desktop-pet.exe'
    $file = Get-Item -LiteralPath $binary
    if ($file.VersionInfo.ProductVersion -notin @($expected, "$expected.0")) {
        throw "Installed executable has unexpected product version: $($file.VersionInfo.ProductVersion)."
    }
    # New profile, no gateway profile/credentials and no armed updater.
    # Limit browser housekeeping; this is not a network-isolation assertion.
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $root 'webview-profile'
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--disable-background-networking --disable-component-update'
    $app = Start-Process -FilePath $binary -WorkingDirectory $installDir -PassThru
    $deadline = (Get-Date).AddSeconds(30)
    do {
        $app.Refresh()
        if ($app.HasExited) { throw "Installed process exited before showing a window (exit $($app.ExitCode))." }
        if ($app.MainWindowHandle -ne 0) { break }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)
    if ($app.MainWindowHandle -eq 0) { throw 'Installed process did not create its main window in 30 seconds.' }
    Start-Sleep -Seconds 2
    $app.Refresh()
    if ($app.HasExited) { throw 'Installed process exited during the stability interval.' }
    "Installed unsigned NSIS ($mode) $expected, opened its native window, and stayed up through the smoke interval." >> $env:GITHUB_STEP_SUMMARY
    # Reuse the exact PR preview installation; no extra build, signing or
    # updates. The helper produces evidence only through real shell input.
    if (!$ReleaseCandidate -and $env:GITHUB_EVENT_NAME -ceq 'pull_request') {
        $fixtureScript=Join-Path $PSScriptRoot 'smoke-native-magpie.mjs'
        $fixtureOutput=Join-Path $root 'fixture-native.stdout'
        $fixtureErrors=Join-Path $root 'fixture-native.stderr'
        $fixtureProc=Start-Process -FilePath 'node' -ArgumentList ('"{0}" --installed-fixture "{1}"' -f $fixtureScript,$root) -WindowStyle Hidden -RedirectStandardOutput $fixtureOutput -RedirectStandardError $fixtureErrors -PassThru
        try {
            $deadline=(Get-Date).AddSeconds(10)
            while (!(Test-Path -LiteralPath (Join-Path $root 'fixture-port.txt'))) {
                if ($fixtureProc.HasExited -or (Get-Date) -ge $deadline){throw 'Synthetic fixture failed to bind'}
                Start-Sleep -Milliseconds 100
            }
            & (Join-Path $PSScriptRoot 'smoke-windows-tray.ps1') -App $app -FixtureDirectory $root -FixtureProcessId $fixtureProc.Id
        } finally {
            if (!$fixtureProc.HasExited) { $fixtureProc.Kill($true); [void]$fixtureProc.WaitForExit(5000) }
        }
        "Installed native tray and WebView2 interaction used a synthetic fixture only; no real provider or signed update used." >> $env:GITHUB_STEP_SUMMARY
    } else {
        "No real provider, signed update, or WebView2 interaction used." >> $env:GITHUB_STEP_SUMMARY
    }
} finally {
    if ($null -ne $app -and -not $app.HasExited) {
        [void]$app.CloseMainWindow()
        if (-not $app.WaitForExit(5000)) { $app.Kill($true); [void]$app.WaitForExit(5000) }
    }
    if ($null -ne $setup -and -not $setup.HasExited) {
        $setup.Kill($true); [void]$setup.WaitForExit(5000)
    }
}
