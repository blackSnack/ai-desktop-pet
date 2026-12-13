$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

# Shared pre-bundle checks. This file must never receive signing secrets.
rustup default stable-x86_64-pc-windows-msvc
rustc --version
node --version
node --test scripts/windows-release.test.mjs
npm ci --no-audit --no-fund
npm run lint
npm test
& '.\node_modules\.bin\playwright.cmd' install chromium
npm run test:ui
if (Test-Path crates/pet-gateway/Cargo.toml) {
  cargo test --locked --manifest-path crates/pet-gateway/Cargo.toml
}
cargo test --locked --manifest-path src-tauri/Cargo.toml
