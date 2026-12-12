use serde::Serialize;

#[cfg(windows)]
use {
    base64::{engine::general_purpose::STANDARD, Engine},
    std::sync::{atomic::{AtomicBool, Ordering}, Mutex},
    std::time::Duration,
    tauri::Manager,
    tauri_plugin_updater::{Update, UpdaterExt},
};

#[cfg(windows)]
const FEED: &str = "https://github.com/blackSnack/ai-desktop-pet/releases/latest/download/latest.json";
#[cfg(windows)]
const ASSET_PATH: &str = "/blackSnack/ai-desktop-pet/releases/download/";
#[cfg(windows)]
const INSTALLER_NAME: &str = "ai-desktop-pet-windows-x64-setup.exe";

#[derive(Default)]
pub struct ReleaseUpdater {
    #[cfg(windows)]
    armed: AtomicBool,
    #[cfg(windows)]
    working: AtomicBool,
    #[cfg(windows)]
    pending: Mutex<Option<Update>>,
}

#[cfg(windows)]
impl ReleaseUpdater {
    fn enter(&self) -> Result<UpdaterPermit<'_>, &'static str> {
        self.working.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "update-busy")?;
        Ok(UpdaterPermit(&self.working))
    }
}
#[cfg(windows)]
struct UpdaterPermit<'a>(&'a AtomicBool);
#[cfg(windows)]
impl Drop for UpdaterPermit<'_> {
    fn drop(&mut self) { self.0.store(false, Ordering::Release); }
}

#[cfg(windows)]
fn valid_pubkey(encoded: &str) -> bool {
    if encoded.len() > 4096 { return false; }
    let Ok(bytes) = STANDARD.decode(encoded) else { return false; };
    let Ok(decoded) = std::str::from_utf8(&bytes) else { return false; };
    let mut lines = decoded.lines();
    lines.next().is_some_and(|line| line.starts_with("untrusted comment:"))
        && lines.next().and_then(|line| STANDARD.decode(line).ok())
            .is_some_and(|key| key.len() == 42 && key.starts_with(b"Ed"))
        && lines.next().is_none()
}

pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(not(windows))]
    let _ = app;
    #[cfg(windows)]
    if option_env!("PET_SIGNED_UPDATER") == Some("1") {
        let config = app.config().plugins.0.get("updater").and_then(|v| v.as_object());
        let safe = config.is_some_and(|cfg| {
            cfg.keys().all(|key| matches!(key.as_str(), "pubkey" | "endpoints" | "windows" | "requireSignedVersion"))
                && cfg.get("pubkey").and_then(|key| key.as_str()).is_some_and(valid_pubkey)
                && cfg.get("endpoints").and_then(|v| v.as_array()).is_some_and(|list| {
                    list.len() == 1 && list[0].as_str() == Some(FEED)
                })
                && cfg.get("requireSignedVersion").and_then(|v| v.as_bool()) == Some(true)
                && cfg.get("windows").and_then(|v| v.as_object()).is_some_and(|windows| {
                    windows.len() == 1 && windows.get("installMode").and_then(|m| m.as_str()) == Some("passive")
                })
        });
        if !safe || cfg!(debug_assertions) {
            return Err(std::io::Error::other("signed update configuration missing or invalid").into());
        }
        app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
        app.state::<ReleaseUpdater>().armed.store(true, Ordering::Release);
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledVersion { version: String, updates_enabled: bool }

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum UpdateInfo {
    Disabled,
    Current,
    Available { version: String, notes: String },
}

fn main_window(window: &tauri::WebviewWindow) -> Result<(), &'static str> {
    if window.label() != "main" { return Err("update-disabled"); }
    Ok(())
}

#[tauri::command]
pub fn installed_version(window: tauri::WebviewWindow, app: tauri::AppHandle,
    state: tauri::State<'_, ReleaseUpdater>) -> Result<InstalledVersion, &'static str>
{
    main_window(&window)?;
    #[cfg(not(windows))]
    let updates_enabled = { let _ = state; false };
    #[cfg(windows)]
    let updates_enabled = state.armed.load(Ordering::Acquire);
    Ok(InstalledVersion { version: app.package_info().version.to_string(), updates_enabled })
}

#[tauri::command]
pub async fn check_desktop_update(window: tauri::WebviewWindow, app: tauri::AppHandle,
    state: tauri::State<'_, ReleaseUpdater>) -> Result<UpdateInfo, &'static str>
{
    main_window(&window)?;
    #[cfg(not(windows))]
    { let _ = (app, state); Ok(UpdateInfo::Disabled) }
    #[cfg(windows)]
    {
        if !state.armed.load(Ordering::Acquire) { return Ok(UpdateInfo::Disabled); }
        let _permit = state.enter()?;
        *state.pending.lock().map_err(|_| "update-unavailable")? = None;
        let found = app.updater_builder().timeout(Duration::from_secs(120)).build()
            .map_err(|_| "update-unavailable")?.check().await.map_err(|_| "update-check-failed")?;
        let Some(update) = found else { return Ok(UpdateInfo::Current); };
        let url = &update.download_url;
        if url.scheme() != "https" || url.host_str() != Some("github.com")
            || url.port_or_known_default() != Some(443) || !url.username().is_empty()
            || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
            || url.path() != format!("{ASSET_PATH}v{}/{INSTALLER_NAME}", update.version) || update.signature.trim().is_empty()
        {
            return Err("update-channel-invalid");
        }
        let info = UpdateInfo::Available {
            version: update.version.clone(),
            notes: update.body.as_deref().unwrap_or("").chars().take(6_000).collect(),
        };
        *state.pending.lock().map_err(|_| "update-unavailable")? = Some(update);
        Ok(info)
    }
}

#[tauri::command]
pub async fn install_desktop_update(window: tauri::WebviewWindow, version: String,
    state: tauri::State<'_, ReleaseUpdater>, native: tauri::State<'_, crate::native::Native>) -> Result<(), &'static str>
{
    main_window(&window)?;
    #[cfg(not(windows))]
    { let _ = (version, state, native); Err("update-disabled") }
    #[cfg(windows)]
    {
        if !state.armed.load(Ordering::Acquire) { return Err("update-disabled"); }
        let _permit = state.enter()?;
        if native.blocks_desktop_update() { return Err("update-work-in-progress"); }
        let update = {
            let mut slot = state.pending.lock().map_err(|_| "update-unavailable")?;
            if !slot.as_ref().is_some_and(|value| value.version == version) {
                return Err("update-check-required");
            }
            slot.take().ok_or("update-check-required")?
        };
        // Tauri checks the installer signature and the signed version against the advertised
        // version before launch. The Windows installer owns exit + restart; don't fake success.
        let bytes = update.download(|_, _| {}, || {}).await.map_err(|_| "update-install-failed")?;
        let _native_install = native.reserve_desktop_install()?;
        update.install(bytes).map_err(|_| "update-install-failed")
    }
}
