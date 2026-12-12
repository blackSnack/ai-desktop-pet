$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_REPOSITORY -cne 'blackSnack/ai-desktop-pet' -or
    -not (($env:GITHUB_EVENT_NAME -eq 'pull_request' -and $env:GITHUB_REF -cmatch '^refs/pull/[1-9][0-9]*/merge -or
    (git rev-parse HEAD).Trim() -cne $env:GITHUB_SHA) {
    throw 'Only the dedicated hosted nonrelease checkout is supported.'
}
function Get-Pinned([string]$Url, [string]$Path, [string]$Hash) {
    curl.exe --proto '=https' --proto-redir '=https' --max-time 120 --fail --silent --show-error --location $Url -o $Path
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ine $Hash) { throw 'Pinned tool archive digest mismatch' }
}
$nsis = Join-Path $env:RUNNER_TEMP 'notice-nsis-dist.zip'
Get-Pinned 'https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip' $nsis 'ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8'
$dest = Join-Path $env:RUNNER_TEMP 'notice-nsis'
Expand-Archive -LiteralPath $nsis -DestinationPath $dest
$env:NSIS_PATH = Join-Path $dest 'nsis-3.13'
$makensis = Join-Path $env:NSIS_PATH 'makensis.exe'
if (-not (Test-Path -LiteralPath $makensis -PathType Leaf)) { throw 'Pinned top-level makensis launcher missing' }
$nsisExe = Join-Path $env:NSIS_PATH 'NSIS.exe'
if ((Get-FileHash -LiteralPath $nsisExe -Algorithm SHA1).Hash -ine '6d45d4e8ccf18fe1fdac9164058f356102a2ecf2') {
    throw 'Pinned Tauri NSIS.exe fingerprint mismatch'
}
if (-not (Test-Path -LiteralPath (Join-Path $env:NSIS_PATH 'COPYING') -PathType Leaf)) { throw 'Pinned NSIS archive lacked COPYING' }
$plugin = Join-Path $env:RUNNER_TEMP 'notice-nsis-plugin.zip'
Get-Pinned 'https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v0.6.1/nsis_tauri_utils.zip' $plugin '83aede92017ac290a7f2bd606b01950cab2c0e88093d5f2dc9d2ae83bd94db96'
"NSIS_PATH=$env:NSIS_PATH" >> $env:GITHUB_ENV

# Download exact sources identified by the upstream binary publication job.
# See docs/WINDOWS-NOTICES-AUDIT.md; assets and license bodies are not guessed.
$legal = Join-Path $env:RUNNER_TEMP 'notice-nsis-plugin-legal'
New-Item -ItemType Directory -Path $legal | Out-Null
$git = '0e7fc3e4bb8abef88a58c2f8a0644c75bf4334ab'
$official = "https://raw.githubusercontent.com/tauri-apps/nsis-tauri-utils/$git"
foreach ($file in @('LICENSE_MIT','LICENSE_APACHE-2.0')) {
    curl.exe --proto '=https' --proto-redir '=https' --max-time 120 --fail --silent --show-error --location "$official/$file" -o (Join-Path $legal "upstream-$file.txt")
}
$dependencies = @(
    @('nsis-plugin','0.1.2','0e852f681af8063801d7cc4d611e95eec8129e80987c038c4fb96e205a6e5e04'),
    @('semver','1.0.28','8a7852d02fc848982e0c167ef163aaff9cd91dc640ba85e263cb1ce46fae51cd'),
    @('windows-sys','0.61.2','ae137229bcbd6cdf0f7b80a31df61766145077ddf49416a728b02cb3921ff3fc'),
    @('windows-link','0.2.1','f0805222e57f7521d6a62e36fa9163bc891acd422f971defe97d64e70d0a4fe5')
)
$provenance = Join-Path $legal 'provenance.txt'
@(
    "Tagged source: https://github.com/tauri-apps/nsis-tauri-utils/tree/$git",
    'Publisher pipeline: https://github.com/tauri-apps/nsis-tauri-utils/actions/runs/44782491012/job/136448554597',
    'Published ZIP: sha256 83aede92017ac290a7f2bd606b01950cab2c0e88093d5f2dc9d2ae83bd94db96',
    'X86 Unicode DLL: sha256 fc918620b9b0cf5166bf2d341e961c60a10b27161f668225e6bff41e5371a8b9',
    'Publisher log identifies all four exact compiled third-party crates for its three architectures; crates.io index records the archive checksums:'
) | Set-Content -LiteralPath $provenance -Encoding utf8
foreach ($dep in $dependencies) {
    $name,$version,$hash = $dep
    $stem = "$name-$version"
    $archive = Join-Path $env:RUNNER_TEMP "$stem-notice.crate"
    $url = "https://static.crates.io/crates/$name/$stem.crate"
    Get-Pinned $url $archive $hash
    $unpack = Join-Path $env:RUNNER_TEMP "$stem-notice-unpack"
    New-Item -ItemType Directory -Path $unpack | Out-Null
    tar -xzf $archive -C $unpack
    $files = @(Get-ChildItem -LiteralPath (Join-Path $unpack $stem) -File | Where-Object Name -Match '^(license|copying|notice|copyright)([-_. ].*)?$')
    if ($files.Count -eq 0) { throw "Exact primary notice materials missing: $stem" }
    foreach ($f in $files) {
        Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $legal "$stem-$($f.Name).txt")
    }
    "$url sha256 $hash" >> $provenance
}
) -or
    ($env:GITHUB_EVENT_NAME -eq 'push' -and $env:GITHUB_REF -ceq 'refs/heads/main')) -or
    (git rev-parse HEAD).Trim() -cne $env:GITHUB_SHA) {
    throw 'Only the dedicated hosted nonrelease checkout is supported.'
}
function Get-Pinned([string]$Url, [string]$Path, [string]$Hash) {
    curl.exe --proto '=https' --proto-redir '=https' --max-time 120 --fail --silent --show-error --location $Url -o $Path
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ine $Hash) { throw 'Pinned tool archive digest mismatch' }
}
$nsis = Join-Path $env:RUNNER_TEMP 'notice-nsis-dist.zip'
Get-Pinned 'https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip' $nsis 'ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8'
$dest = Join-Path $env:RUNNER_TEMP 'notice-nsis'
Expand-Archive -LiteralPath $nsis -DestinationPath $dest
$env:NSIS_PATH = Join-Path $dest 'nsis-3.13'
$makensis = Join-Path $env:NSIS_PATH 'makensis.exe'
if (-not (Test-Path -LiteralPath $makensis -PathType Leaf)) { throw 'Pinned top-level makensis launcher missing' }
$nsisExe = Join-Path $env:NSIS_PATH 'NSIS.exe'
if ((Get-FileHash -LiteralPath $nsisExe -Algorithm SHA1).Hash -ine '6d45d4e8ccf18fe1fdac9164058f356102a2ecf2') {
    throw 'Pinned Tauri NSIS.exe fingerprint mismatch'
}
if (-not (Test-Path -LiteralPath (Join-Path $env:NSIS_PATH 'COPYING') -PathType Leaf)) { throw 'Pinned NSIS archive lacked COPYING' }
$plugin = Join-Path $env:RUNNER_TEMP 'notice-nsis-plugin.zip'
Get-Pinned 'https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v0.6.1/nsis_tauri_utils.zip' $plugin '83aede92017ac290a7f2bd606b01950cab2c0e88093d5f2dc9d2ae83bd94db96'
"NSIS_PATH=$env:NSIS_PATH" >> $env:GITHUB_ENV

# Download exact sources identified by the upstream binary publication job.
# See docs/WINDOWS-NOTICES-AUDIT.md; assets and license bodies are not guessed.
$legal = Join-Path $env:RUNNER_TEMP 'notice-nsis-plugin-legal'
New-Item -ItemType Directory -Path $legal | Out-Null
$git = '0e7fc3e4bb8abef88a58c2f8a0644c75bf4334ab'
$official = "https://raw.githubusercontent.com/tauri-apps/nsis-tauri-utils/$git"
foreach ($file in @('LICENSE_MIT','LICENSE_APACHE-2.0')) {
    curl.exe --proto '=https' --proto-redir '=https' --max-time 120 --fail --silent --show-error --location "$official/$file" -o (Join-Path $legal "upstream-$file.txt")
}
$dependencies = @(
    @('nsis-plugin','0.1.2','0e852f681af8063801d7cc4d611e95eec8129e80987c038c4fb96e205a6e5e04'),
    @('semver','1.0.28','8a7852d02fc848982e0c167ef163aaff9cd91dc640ba85e263cb1ce46fae51cd'),
    @('windows-sys','0.61.2','ae137229bcbd6cdf0f7b80a31df61766145077ddf49416a728b02cb3921ff3fc'),
    @('windows-link','0.2.1','f0805222e57f7521d6a62e36fa9163bc891acd422f971defe97d64e70d0a4fe5')
)
$provenance = Join-Path $legal 'provenance.txt'
@(
    "Tagged source: https://github.com/tauri-apps/nsis-tauri-utils/tree/$git",
    'Publisher pipeline: https://github.com/tauri-apps/nsis-tauri-utils/actions/runs/44782491012/job/136448554597',
    'Published ZIP: sha256 83aede92017ac290a7f2bd606b01950cab2c0e88093d5f2dc9d2ae83bd94db96',
    'X86 Unicode DLL: sha256 fc918620b9b0cf5166bf2d341e961c60a10b27161f668225e6bff41e5371a8b9',
    'Publisher log identifies all four exact compiled third-party crates for its three architectures; crates.io index records the archive checksums:'
) | Set-Content -LiteralPath $provenance -Encoding utf8
foreach ($dep in $dependencies) {
    $name,$version,$hash = $dep
    $stem = "$name-$version"
    $archive = Join-Path $env:RUNNER_TEMP "$stem-notice.crate"
    $url = "https://static.crates.io/crates/$name/$stem.crate"
    Get-Pinned $url $archive $hash
    $unpack = Join-Path $env:RUNNER_TEMP "$stem-notice-unpack"
    New-Item -ItemType Directory -Path $unpack | Out-Null
    tar -xzf $archive -C $unpack
    $files = @(Get-ChildItem -LiteralPath (Join-Path $unpack $stem) -File | Where-Object Name -Match '^(license|copying|notice|copyright)([-_. ].*)?$')
    if ($files.Count -eq 0) { throw "Exact primary notice materials missing: $stem" }
    foreach ($f in $files) {
        Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $legal "$stem-$($f.Name).txt")
    }
    "$url sha256 $hash" >> $provenance
}
