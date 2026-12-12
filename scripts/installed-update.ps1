param([Parameter(Mandatory)][ValidateSet('Build','Exercise')][string]$Phase)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (-not $IsWindows -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_REPOSITORY -cne 'blackSnack/ai-desktop-pet' -or
    $env:GITHUB_EVENT_NAME -ne 'push' -or $env:GITHUB_REF -cne 'refs/heads/ci/installed-update' -or
    (git rev-parse HEAD).Trim() -cne $env:GITHUB_SHA) {
    throw 'Only the dedicated hosted CI checkout is supported.'
}
$root = Join-Path $env:RUNNER_TEMP "pet-ui-$env:GITHUB_RUN_ID"
$install = Join-Path $root 'installed'
$binary = Join-Path $install 'ai-desktop-pet.exe'
$identifier = 'io.github.blacksnack.pet-update-ci'
$env:CARGO_TARGET_DIR = Join-Path $root 'target'
$env:CARGO_NET_OFFLINE = 'true'
$env:PET_SIGNED_UPDATER = '1'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $root 'webview'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=39221 --disable-background-networking --disable-component-update'
$cli = (Resolve-Path './node_modules/.bin/tauri.cmd').Path
$source = (Resolve-Path 'src-tauri/src/updater.rs').Path
$original = [IO.File]::ReadAllText($source)
$feed = 'https://127.0.0.1:38443/latest.json'
$trusted = $null
function Signer([string[]]$Arguments) {
    & $cli @Arguments *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Disposable signer failed' }
}
function Build-Package([string]$Version, [string]$Name) {
    $config = Join-Path $root 'config.json'
    @{
        productName = 'Pet Installed Update CI'
        identifier = $identifier
        version = $Version
        bundle = @{ active = $true; targets = @('nsis'); createUpdaterArtifacts = $false }
        plugins = @{ updater = @{
            pubkey = (Get-Content "$root/test.key.pub" -Raw).Trim()
            endpoints = @($feed)
            requireSignedVersion = $true
            windows = @{ installMode = 'passive' }
        } }
    } | ConvertTo-Json -Depth 6 | Set-Content $config -Encoding utf8
    & $cli build --ci --bundles nsis --config $config -- --locked
    $files = @(Get-ChildItem "$env:CARGO_TARGET_DIR/release/bundle/nsis" -Filter "*_${Version}*_x64-setup.exe")
    if ($files.Count -ne 1) { throw "Expected one NSIS package for $Version" }
    Move-Item $files[0].FullName "$root/$Name.exe"
}
if ($Phase -eq 'Build') {
    New-Item -ItemType Directory $root | Out-Null
    try {
        # Change only the origin in this throwaway checkout. Keep the production
        # validators, commands, UI, plugin, version binding and installer intact.
        $test = $original.Replace('https://github.com/blackSnack/ai-desktop-pet/releases/latest/download/latest.json', $feed).
            Replace('Some("github.com")', 'Some("127.0.0.1")').Replace('Some(443)', 'Some(38443)')
        if (!$test.Contains($feed) -or !$test.Contains('Some("127.0.0.1")') -or !$test.Contains('Some(38443)')) {
            throw 'Unexpected updater source'
        }
        [IO.File]::WriteAllText($source, $test)
        Signer @('signer','generate','--ci','--write-keys',"$root/test.key")
        Build-Package '0.1.1' 'old'
        Build-Package '0.1.2' 'next'
        [IO.File]::WriteAllText($source, $original)
        Signer @('signer','generate','--ci','--write-keys',"$root/wrong.key")
        foreach ($key in @('wrong','test')) {
            Signer @('signer','sign','--private-key-path',"$root/$key.key",'--app-version','0.1.2',"$root/next.exe")
            Remove-Item "$root/$key.key"
            if ($key -eq 'wrong') { Move-Item "$root/next.exe.sig" "$root/wrong.sig" }
        }
        node ./scripts/assert-rehearsal-signature.mjs "$root/next.exe" "$root/next.exe.sig" "$root/test.key.pub" 0.1.2 valid
        node ./scripts/assert-rehearsal-signature.mjs "$root/next.exe" "$root/next.exe.sig" "$root/wrong.key.pub" 0.1.2 wrong-key
    } finally {
        [IO.File]::WriteAllText($source, $original)
        Remove-Item "$root/*.key" -Force -ErrorAction SilentlyContinue
    }
    return
}

try {
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' -addext 'extendedKeyUsage=serverAuth' -keyout "$root/tls.key" -out "$root/tls.pem"
    openssl x509 -in "$root/tls.pem" -outform DER -out "$root/tls.cer"
    $trusted = Import-Certificate -FilePath "$root/tls.cer" -CertStoreLocation Cert:\CurrentUser\Root
    python scripts/seed-update-profile.py
    $setup = Start-Process "$root/old.exe" -ArgumentList "/S /D=$install" -PassThru
    if (!$setup.WaitForExit(90000) -or $setup.ExitCode -ne 0) { throw 'Base install failed' }
    $driver = Start-Process node -ArgumentList @('scripts/drive-installed-update.mjs', $root, $binary) -PassThru -NoNewWindow
    if (!$driver.WaitForExit(225000)) {
        $driver.Kill($true)
        throw 'Timed out exercising the installed WebView2 UI'
    }
    if ($driver.ExitCode -ne 0) { throw "Update UI driver exited with $($driver.ExitCode)" }
    if ((Get-Item $binary).VersionInfo.ProductVersion -notin @('0.1.2','0.1.2.0')) { throw 'Wrong installed binary' }
} finally {
    if ($trusted) { Remove-Item "Cert:\CurrentUser\Root\$($trusted.Thumbprint)" }
    Get-Process ai-desktop-pet -ErrorAction SilentlyContinue | Where-Object Path -eq $binary | Stop-Process -Force
    Remove-Item "$root/*.key" -Force -ErrorAction SilentlyContinue
}
