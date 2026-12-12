[CmdletBinding()]
param([Parameter(Mandatory)][string]$ArtifactDirectory, [switch]$VerifySyntheticWizard)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) {
    throw 'The preview installation smoke is restricted to disposable GitHub-hosted Windows runners.'
}

$root = Join-Path $env:RUNNER_TEMP ("pet-install-smoke-" + [Guid]::NewGuid().ToString('N'))
$installDir = Join-Path $root 'install'
$installer = Join-Path $ArtifactDirectory 'ai-desktop-pet-unsigned-preview-windows-x64.exe'
$provenance = Get-Content -Raw (Join-Path $ArtifactDirectory 'package-provenance.json') | ConvertFrom-Json
$expected = (Get-Content -Raw (Join-Path $PSScriptRoot '../src-tauri/tauri.conf.json') | ConvertFrom-Json).version
if ($provenance.mode -ne 'preview' -or $null -ne $provenance.signatureSha256 -or $provenance.sha -ne $env:GITHUB_SHA) {
    throw 'Expected the unsigned preview artifact for this exact workflow checkout.'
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
    "Installed unsigned NSIS preview $expected, opened its native window, and stayed up through the smoke interval." >> $env:GITHUB_STEP_SUMMARY
    if ($VerifySyntheticWizard) {
        [void]$app.CloseMainWindow()
        if (-not $app.WaitForExit(5000)) { $app.Kill($true); [void]$app.WaitForExit(5000) }
        node (Join-Path $PSScriptRoot 'smoke-native-magpie.mjs') $binary
        if ($LASTEXITCODE -ne 0) { throw 'Installed synthetic MAGPIE wizard smoke failed.' }
        'Installed WebView2 and Rust: loopback MAGPIE fixture, four approved actions and offline restart. No real provider or signed update.' >> $env:GITHUB_STEP_SUMMARY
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
