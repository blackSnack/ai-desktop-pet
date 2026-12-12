$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_REPOSITORY -cne 'blackSnack/ai-desktop-pet' -or
    $env:GITHUB_REF -cne 'refs/heads/ci/windows-notices-preflight' -or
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
$files = @(Get-ChildItem -LiteralPath $dest -Recurse -Filter 'makensis.exe' -File)
if ($files.Count -ne 1) { throw 'Unexpected pinned NSIS archive shape' }
$env:NSIS_PATH = $files[0].Directory.FullName
if (-not (Test-Path -LiteralPath (Join-Path $env:NSIS_PATH 'COPYING') -PathType Leaf)) { throw 'Pinned NSIS archive lacked COPYING' }
$plugin = Join-Path $env:RUNNER_TEMP 'notice-nsis-plugin.zip'
Get-Pinned 'https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v0.6.1/nsis_tauri_utils.zip' $plugin '83aede92017ac290a7f2bd606b01950cab2c0e88093d5f2dc9d2ae83bd94db96'
"NSIS_PATH=$env:NSIS_PATH" >> $env:GITHUB_ENV
