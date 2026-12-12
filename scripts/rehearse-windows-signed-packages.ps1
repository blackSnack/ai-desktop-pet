[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_EVENT_NAME -ne 'pull_request' -or
    $env:GITHUB_REPOSITORY -cne 'blackSnack/ai-desktop-pet' -or
    [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) {
    throw 'Only run a reviewed rehearsal on disposable GitHub-hosted Windows.'
}

$event = Get-Content -LiteralPath $env:GITHUB_EVENT_PATH -Raw | ConvertFrom-Json
$pr = $event.pull_request
if ($pr.head.repo.full_name -cne 'blackSnack/ai-desktop-pet' -or
    $pr.base.repo.full_name -cne 'blackSnack/ai-desktop-pet' -or
    $pr.head.ref -cne 'ci/windows-first-preview' -or $pr.base.ref -cne 'main' -or
    (git rev-parse HEAD).Trim() -cne $pr.head.sha) {
    throw 'Rehearsal is restricted to the exact reviewed preview PR head in the canonical repository.'
}

$root = Join-Path $env:RUNNER_TEMP ("pet-rehearsal-" + [Guid]::NewGuid().ToString('N'))
$env:CARGO_TARGET_DIR = Join-Path $root 'target'
$env:CARGO_NET_OFFLINE = 'true'
$identifier = 'io.github.blacksnack.ai-desktop-pet-rehearsal'
$installDir = Join-Path $root 'installed'
$profileDir = Join-Path $env:LOCALAPPDATA $identifier
$privateKey = Join-Path $root 'rehearsal.key'
$wrongKey = Join-Path $root 'different.key'
$cli = (Resolve-Path './node_modules/.bin/tauri.cmd').Path
$lower = '0.1.1'
$higher = '0.1.2'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $profileDir 'webview-profile'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--disable-background-networking --disable-component-update'

# The rehearsal intentionally tests exact NSIS bytes and direct installer replacement;
# it cannot contact the production feed or exercise the native HTTPS update path.
Remove-Item Env:PET_SIGNED_UPDATER, Env:TAURI_SIGNING_PRIVATE_KEY, Env:TAURI_SIGNING_PRIVATE_KEY_PATH, Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue

function New-RehearsalInstaller([string]$Version) {
    $out = Join-Path $env:CARGO_TARGET_DIR 'release/bundle/nsis'
    if (Test-Path -LiteralPath $out) { Remove-Item -LiteralPath $out -Recurse -Force }
    $config = Join-Path $root 'rehearsal-config.json'
    @{
        productName = 'AI Desktop Pet Signing Rehearsal'
        identifier = $identifier
        version = $Version
        bundle = @{ active = $true; targets = @('nsis'); createUpdaterArtifacts = $false }
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $config -Encoding utf8
    & $cli build --ci --bundles nsis --config $config -- --locked | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "NSIS package build failed for $Version." }
    $packages = @(Get-ChildItem -LiteralPath $out -File -Filter '*-setup.exe')
    if ($packages.Count -ne 1 -or $packages[0].Name -notlike "*_${Version}*_x64-setup.exe") {
        throw "Expected exactly one versioned x64 NSIS installer for $Version."
    }
    $dest = Join-Path $root "rehearsal-$Version-setup.exe"
    Copy-Item -LiteralPath $packages[0].FullName -Destination $dest
    return $dest
}

function Invoke-SensitiveSigner([string[]]$SignerArgs) {
    # Never emit signer output, regardless of CLI implementation or exit status.
    & $cli @SignerArgs *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Disposable signer command failed; output suppressed.' }
}

function Assert-Verifier([string]$Package, [string]$Key, [string]$Version, [string]$Expected) {
    # Use a regular JS wrapper for negative assertions: compare the expected error,
    # not a generic nonzero exit (which could mean the verification tool itself broke).
    & node ./scripts/assert-rehearsal-signature.mjs $Package "$Package.sig" $Key $Version $Expected
    if ($LASTEXITCODE -ne 0) { throw 'Signed installer assertion failed.' }
}

function Install-And-Launch([string]$Package, [string]$Version) {
    $installer = $null
    $app = $null
    try {
        $installer = Start-Process -FilePath $Package -ArgumentList "/S /D=$installDir" -PassThru
        if (-not $installer.WaitForExit(90000)) { throw "NSIS install $Version timed out." }
        if ($installer.ExitCode -ne 0) { throw "NSIS install $Version returned $($installer.ExitCode)." }
        $appBinary = Join-Path $installDir 'ai-desktop-pet.exe'
        $actual = (Get-Item -LiteralPath $appBinary).VersionInfo.ProductVersion
        if ($actual -notin @($Version, "$Version.0")) { throw "Wrong installed version: $actual, expected $Version." }
        $app = Start-Process -FilePath $appBinary -WorkingDirectory $installDir -PassThru
        $deadline = (Get-Date).AddSeconds(30)
        do {
            $app.Refresh()
            if ($app.HasExited) { throw "Version $Version exited before opening a native window." }
            if ($app.MainWindowHandle -ne 0) { break }
            Start-Sleep -Milliseconds 250
        } while ((Get-Date) -lt $deadline)
        if ($app.MainWindowHandle -eq 0) { throw "No native window for version $Version." }
        Start-Sleep -Seconds 2
        if ($app.HasExited) { throw "Version $Version did not stay running." }
        "Installed NSIS $Version and confirmed its executable version and native window." >> $env:GITHUB_STEP_SUMMARY
    } finally {
        if ($app -and -not $app.HasExited) {
            [void]$app.CloseMainWindow()
            if (-not $app.WaitForExit(5000)) { $app.Kill($true); [void]$app.WaitForExit(5000) }
        }
        if ($installer -and -not $installer.HasExited) {
            $installer.Kill($true)
            [void]$installer.WaitForExit(5000)
        }
    }
}

if (Test-Path -LiteralPath $profileDir) { throw 'Rehearsal profile already exists; refusing to alter it.' }
New-Item -ItemType Directory -Force $root | Out-Null
try {
    $oldPackage = New-RehearsalInstaller $lower
    $newPackage = New-RehearsalInstaller $higher
    Invoke-SensitiveSigner @('signer', 'generate', '--ci', '--write-keys', $privateKey)
    Invoke-SensitiveSigner @('signer', 'generate', '--ci', '--write-keys', $wrongKey)
    Invoke-SensitiveSigner @('signer', 'sign', '--private-key-path', $privateKey, '--app-version', $lower, $oldPackage)
    Invoke-SensitiveSigner @('signer', 'sign', '--private-key-path', $privateKey, '--app-version', $higher, $newPackage)
    # The next phase never needs any secret material.
    Remove-Item -LiteralPath $privateKey, $wrongKey -Force
    Assert-Verifier $oldPackage "$privateKey.pub" $lower 'valid'
    Assert-Verifier $newPackage "$privateKey.pub" $higher 'valid'
    Assert-Verifier $newPackage "$wrongKey.pub" $higher 'wrong-key'
    Assert-Verifier $oldPackage "$privateKey.pub" $higher 'replay'
    'Real package signatures passed for both versions; wrong-key and replay-as-newer were rejected.' >> $env:GITHUB_STEP_SUMMARY

    Install-And-Launch $oldPackage $lower
    New-Item -ItemType Directory -Force $profileDir | Out-Null
    $sentinel = Join-Path $profileDir 'synthetic-rehearsal-marker.json'
    '{"synthetic":true,"rehearsal":"profile-retention"}' | Set-Content -LiteralPath $sentinel -Encoding utf8
    $before = (Get-FileHash -LiteralPath $sentinel -Algorithm SHA256).Hash
    Install-And-Launch $newPackage $higher
    if ((Get-FileHash -LiteralPath $sentinel -Algorithm SHA256).Hash -cne $before) {
        throw 'Direct NSIS replacement did not retain the synthetic profile marker.'
    }
    'Direct NSIS replacement retained a synthetic profile marker. Native updater TLS, install, and role-package restoration were NOT exercised.' >> $env:GITHUB_STEP_SUMMARY
} finally {
    $uninstaller = Join-Path $installDir 'uninstall.exe'
    if (Test-Path -LiteralPath $uninstaller) {
        $cleanup = Start-Process -FilePath $uninstaller -ArgumentList '/S' -PassThru
        if (-not $cleanup.WaitForExit(45000)) {
            $cleanup.Kill($true)
            [void]$cleanup.WaitForExit(5000)
        }
    }
    Remove-Item -LiteralPath $privateKey, $wrongKey -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $root, $profileDir -Recurse -Force -ErrorAction SilentlyContinue
}
