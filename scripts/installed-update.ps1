param([Parameter(Mandatory)][ValidateSet('Build','Exercise')][string]$Phase)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (-not $IsWindows -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_REPOSITORY -cne 'blackSnack/ai-desktop-pet' -or
    $env:GITHUB_EVENT_NAME -ne 'push' -or $env:GITHUB_REF -cne 'refs/heads/ci/windows-notices-preflight' -or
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
Remove-Item Env:WEBVIEW2_USER_DATA_FOLDER, Env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, Env:WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER -ErrorAction SilentlyContinue
$baseConfig = Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json
$window = $baseConfig.app.windows[0]
$window | Add-Member -Force NoteProperty dataDirectory (Join-Path $root 'webview')
$window | Add-Member -Force NoteProperty additionalBrowserArgs '--remote-debugging-address=127.0.0.1 --remote-debugging-port=39221 --disable-background-networking --disable-component-update --disable-features=msWebOOUI,msPdfOOUI'
$cli = (Resolve-Path './node_modules/.bin/tauri.cmd').Path
$source = (Resolve-Path 'src-tauri/src/updater.rs').Path
$original = [IO.File]::ReadAllText($source)
$feed = 'https://127.0.0.1:38443/latest.json'
$manifest = (Resolve-Path 'src-tauri/Cargo.toml').Path
$lock = (Resolve-Path 'src-tauri/Cargo.lock').Path
$manifestText = [IO.File]::ReadAllText($manifest)
$lockText = [IO.File]::ReadAllText($lock)
function Assert-Notices {
    foreach ($src in (Get-ChildItem -LiteralPath 'src-tauri/ci-notices' -File)) {
        $installed = Join-Path $install ('notices/' + $src.Name)
        if ((Get-FileHash -LiteralPath $installed -Algorithm SHA256).Hash -cne (Get-FileHash -LiteralPath $src.FullName -Algorithm SHA256).Hash) {
            throw "Installed notice differs: $($src.Name)"
        }
    }
}
function Signer([string[]]$Arguments) {
    & $cli @Arguments *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Disposable signer failed' }
}
function Build-Package([string]$Version, [string]$Name) {
    $config = Join-Path $root 'config.json'
    $resources = @{}
    Get-ChildItem -LiteralPath 'src-tauri/ci-notices' -File | ForEach-Object {
        $resources['ci-notices/' + $_.Name] = 'notices/' + $_.Name
    }
    if ($resources.Count -lt 5) { throw 'Required preflight notices not staged' }
    @{
        productName = 'Pet Installed Update CI'
        identifier = $identifier
        version = $Version
        bundle = @{ active = $true; targets = @('nsis'); createUpdaterArtifacts = $false; resources = $resources; windows = @{ nsis = @{ compression = 'zlib' } } }
        app = @{ windows = @($window) }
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
        # Trust a temporary CA only inside the test updater. No OS trust changes.
        openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=Pet CI' -addext 'basicConstraints=critical,CA:TRUE' -keyout "$root/ca.key" -out "$root/ca.pem"
        openssl req -new -newkey rsa:2048 -nodes -subj '/CN=127.0.0.1' -keyout "$root/server.pem" -out "$root/request.csr"
        @('subjectAltName=IP:127.0.0.1','extendedKeyUsage=serverAuth','basicConstraints=CA:FALSE') | Set-Content "$root/extensions" -Encoding ascii
        openssl x509 -req -days 1 -in "$root/request.csr" -CA "$root/ca.pem" -CAkey "$root/ca.key" -CAcreateserial -extfile "$root/extensions" -out "$root/tls.pem"
        Remove-Item "$root/ca.key"
        $env:PET_CI_CA = "$root/ca.pem"
        # Expose the updater's already locked reqwest version only in this checkout.
        [IO.File]::WriteAllText($manifest, $manifestText + [Environment]::NewLine + 'reqwest = { version = "=0.13.5", default-features = false }' + [Environment]::NewLine)
        $locked = $lockText.Replace(' "pet-gateway",', (' "pet-gateway",' + [Environment]::NewLine + ' "reqwest 0.13.5",'))
        [IO.File]::WriteAllText($lock, $locked)
        # Change the pinned origin in the throwaway checkout. Keep production
        # validators, commands, UI, plugin, version binding and installer intact.
        $test = $original.Replace('https://github.com/blackSnack/ai-desktop-pet/releases/latest/download/latest.json', $feed).
            Replace('Some("github.com")', 'Some("127.0.0.1")').Replace('Some(443)', 'Some(38443)')
        if (!$test.Contains($feed) -or !$test.Contains('Some("127.0.0.1")') -or !$test.Contains('Some(38443)')) {
            throw 'Unexpected updater source'
        }
        $client = 'app.updater_builder().configure_client(|client| client.tls_certs_only([reqwest::Certificate::from_pem(include_bytes!(env!("PET_CI_CA"))).unwrap()]))'
        $test = $test.Replace('app.updater_builder()', $client)
        if (!$test.Contains($client)) { throw 'Missing test TLS pin' }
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
        [IO.File]::WriteAllText($manifest, $manifestText)
        [IO.File]::WriteAllText($lock, $lockText)
        Remove-Item "$root/*.key" -Force -ErrorAction SilentlyContinue
    }
    return
}

try {
    Move-Item "$root/server.pem" "$root/tls.key"
    python scripts/seed-update-profile.py
    $setup = Start-Process "$root/old.exe" -ArgumentList "/S /D=$install" -PassThru
    if (!$setup.WaitForExit(90000) -or $setup.ExitCode -ne 0) { throw 'Base install failed' }
    Assert-Notices
    $driver = Start-Process node -ArgumentList @('scripts/drive-installed-update.mjs', $root, $binary) -PassThru -NoNewWindow
    if (!$driver.WaitForExit(225000)) {
        $driver.Kill($true)
        throw 'Timed out exercising the installed WebView2 UI'
    }
    if ($driver.ExitCode -ne 0) { throw "Update UI driver exited with $($driver.ExitCode)" }
    if ((Get-Item $binary).VersionInfo.ProductVersion -notin @('0.1.2','0.1.2.0')) { throw 'Wrong installed binary' }
    Assert-Notices
    'Both disposable zlib versions installed exact notice bytes before and after the signed HTTPS update.' >> $env:GITHUB_STEP_SUMMARY
} finally {
    Get-Process ai-desktop-pet -ErrorAction SilentlyContinue | Where-Object Path -eq $binary | Stop-Process -Force
    Remove-Item "$root/*.key" -Force -ErrorAction SilentlyContinue
}
