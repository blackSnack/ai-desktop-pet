$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
# A validated hosted repository/ref check runs before dependency or tool operations.
& "$PSScriptRoot/prepare-pinned-nsis.ps1"
cargo fetch --locked --manifest-path src-tauri/Cargo.toml
$env:CARGO_NET_OFFLINE = 'true'
$graph = Join-Path $env:RUNNER_TEMP 'cargo-windows-resolve.json'
cargo metadata --format-version 1 --locked --offline --filter-platform x86_64-pc-windows-msvc --manifest-path src-tauri/Cargo.toml > $graph
$evidence = Join-Path $env:RUNNER_TEMP 'pet-license-evidence'
node scripts/windows-license-inventory.mjs $evidence $graph
node scripts/windows-frontend-modules.mjs (Join-Path $evidence 'vite-production-modules.json')
$tool = Join-Path $env:RUNNER_TEMP 'cargo-about-0.9.3'
New-Item -ItemType Directory -Path $tool | Out-Null
$archive = Join-Path $tool 'cargo-about.tgz'
curl.exe --proto '=https' --proto-redir '=https' --max-time 120 --fail --silent --show-error --location 'https://github.com/EmbarkStudios/cargo-about/releases/download/0.9.3/cargo-about-0.9.3-x86_64-pc-windows-msvc.tar.gz' -o $archive
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ine '9e2942533ef1c592c4a70bdb384cae1550a3f5fc9ae40379b6662e3d2f16fe02') {
  throw 'cargo-about binary archive digest mismatch'
}
tar -xzf $archive -C $tool
$executables = @(Get-ChildItem -LiteralPath $tool -Recurse -File -Filter 'cargo-about.exe')
if ($executables.Count -ne 1) { throw 'Expected one pinned cargo-about executable' }
$env:PATH = $executables[0].Directory.FullName + [IO.Path]::PathSeparator + $env:PATH
cargo about --version
$evidence = Join-Path $env:RUNNER_TEMP 'pet-license-evidence'
cargo about generate --fail --locked --offline --manifest-path src-tauri/Cargo.toml --config src-tauri/about.toml --output-file (Join-Path $evidence 'cargo-candidate-notices.txt') scripts/windows-cargo-license-notice.hbs
node scripts/stage-windows-notices.mjs $evidence (Join-Path $env:NSIS_PATH 'COPYING') (Join-Path $env:RUNNER_TEMP 'notice-nsis-plugin.zip')
