use serde::Serialize;

#[cfg(windows)]
use {
    crate::windows_cursor::{sample_follow_window, FollowGate},
    std::sync::{atomic::{AtomicBool, AtomicU64, Ordering::SeqCst}, Mutex},
    std::time::{Duration, Instant},
    tauri::{Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder},
};

const OVERLAY: &str = "pet-overlay";

#[derive(Default)]
pub struct FollowState {
    #[cfg(windows)]
    enabled: AtomicBool,
    #[cfg(windows)]
    visible: AtomicBool,
    #[cfg(windows)]
    reserved: AtomicBool,
    #[cfg(windows)]
    transition: AtomicBool,
    #[cfg(windows)]
    generation: AtomicU64,
    #[cfg(windows)]
    mode_epoch: AtomicU64,
    #[cfg(windows)]
    last_tick: Mutex<Option<Instant>>,
}

#[cfg(windows)]
impl FollowState {
    fn set_enabled(&self, on: bool) {
        self.enabled.store(false, SeqCst);
        self.reserved.store(false, SeqCst);
        self.generation.fetch_add(1, SeqCst);
        self.mode_epoch.fetch_add(1, SeqCst);
        self.enabled.store(on, SeqCst);
        if let Ok(mut last) = self.last_tick.lock() { *last = None; }
    }

    fn mode(&self) -> FollowMode {
        FollowMode { visible: self.visible.load(SeqCst), enabled: self.enabled.load(SeqCst), epoch: self.mode_epoch.load(SeqCst) }
    }

    fn gate(&self) -> FollowGate {
        FollowGate {
            explicitly_enabled: self.enabled.load(SeqCst),
            motion_reserved: self.reserved.load(SeqCst),
        }
    }

    fn is_current(&self, generation: u64) -> bool {
        self.generation.load(SeqCst) == generation && self.gate().permits_sample()
    }

    fn step_elapsed(&self) -> Result<Option<Duration>, &'static str> {
        let mut last = self.last_tick.lock().map_err(|_| "follow-unavailable")?;
        let now = Instant::now();
        let elapsed = last.map(|old| now.saturating_duration_since(old))
            .unwrap_or(Duration::from_millis(50));
        if elapsed < Duration::from_millis(45) { return Ok(None); }
        *last = Some(now);
        Ok(Some(elapsed))
    }
}

#[cfg(windows)]
struct Transition<'a>(&'a AtomicBool);
#[cfg(windows)]
impl Drop for Transition<'_> {
    fn drop(&mut self) { self.0.store(false, SeqCst); }
}

#[cfg(windows)]
fn place_overlay(overlay: &tauri::WebviewWindow, shell: &tauri::WebviewWindow) -> Result<(), &'static str> {
    let monitor = shell.current_monitor().map_err(|_| "follow-placement-unavailable")?
        .ok_or("follow-placement-unavailable")?;
    let work = monitor.work_area();
    let size = overlay.outer_size().map_err(|_| "follow-placement-unavailable")?;
    // Only the padding is converted from logical to physical. Windows may
    // update actual outer size on WM_DPICHANGED; the first motion then holds
    // if the new rectangle cannot fit the active work area.
    let scale = monitor.scale_factor();
    if !scale.is_finite() || !(0.5..=8.0).contains(&scale) {
        return Err("follow-placement-unavailable");
    }
    let overlay_scale = overlay.scale_factor().map_err(|_| "follow-placement-unavailable")?;
    if !overlay_scale.is_finite() || !(0.5..=8.0).contains(&overlay_scale) {
        return Err("follow-placement-unavailable");
    }
    let padding = (20.0 * scale).ceil() as i64;
    let scaled = |n: u32| ((f64::from(n) * (scale / overlay_scale).max(1.0)).ceil()) as i64;
    let dx = i64::from(work.size.width) - scaled(size.width) - padding;
    let dy = i64::from(work.size.height) - scaled(size.height) - padding;
    if size.width == 0 || size.height == 0 || dx < 0 || dy < 0 {
        return Err("follow-placement-unavailable");
    }
    let x = i32::try_from(i64::from(work.position.x) + dx).map_err(|_| "follow-placement-unavailable")?;
    let y = i32::try_from(i64::from(work.position.y) + dy).map_err(|_| "follow-placement-unavailable")?;
    overlay.set_position(PhysicalPosition::new(x, y)).map_err(|_| "follow-placement-unavailable")
}

#[cfg(windows)]
fn clear_follow(app: &tauri::AppHandle, state: &FollowState) {
    state.set_enabled(false);
    let _ = app.emit_to("main", "pet-follow-stopped", ());
    publish_mode(app, state);
}

#[cfg(windows)]
fn native_clickthrough(overlay: &tauri::WebviewWindow) -> bool {
    use std::ffi::c_void;

    // Tao's implementation needs both styles for a layered top-level window
    // to pass mouse input to windows belonging to other processes. Read back
    // the real HWND instead of treating a dispatched Tauri message as proof.
    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_TRANSPARENT: u32 = 0x20;
    const WS_EX_LAYERED: u32 = 0x80000;
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongW(hwnd: *mut c_void, index: i32) -> i32;
    }

    let Ok(handle) = overlay.hwnd() else { return false; };
    let required = WS_EX_TRANSPARENT | WS_EX_LAYERED;
    // SAFETY: HWND originates from this Tauri overlay. GetWindowLongW only
    // reads Win32 styles and safely reports zero for an invalid HWND.
    let style = unsafe { GetWindowLongW(handle.0, GWL_EXSTYLE) } as u32;
    style & required == required
}

#[cfg(windows)]
fn hide_overlay(overlay: &tauri::WebviewWindow) -> Result<(), &'static str> {
    if overlay.hide().is_ok() { return Ok(()); }
    overlay.destroy().map_err(|_| "follow-hide-failed")
}

/// A local, explicit UI control. Follow is transient and never restored from
/// app data. The separate Windows overlay is display-only, not a drag target.
#[tauri::command]
pub async fn set_desktop_follow(window: tauri::WebviewWindow, app: tauri::AppHandle,
    state: tauri::State<'_, FollowState>, enabled: bool) -> Result<bool, &'static str> {
    if window.label() != "main" { return Err("follow-unavailable"); }
    #[cfg(not(windows))]
    { let _ = (app, state, enabled); Err("follow-unavailable") }
    #[cfg(windows)]
    { let _ = state; set_desktop_follow_native(&app, enabled) }
}

/// For a native tray callback; call from a worker, not inside a Win32
/// event callback, because first use lazily creates a WebView2 window.
#[cfg(windows)]
pub(crate) fn set_desktop_follow_native(app: &tauri::AppHandle, enabled: bool) -> Result<bool, &'static str> {
    let window = app.get_webview_window("main").ok_or("follow-unavailable")?;
    change_follow(app, &window, &app.state::<FollowState>(), enabled)
}

#[cfg(windows)]
pub(crate) fn management_mode(app: &tauri::AppHandle) -> (bool, bool) {
    let mode = app.state::<FollowState>().mode();
    (mode.visible, mode.enabled)
}

#[cfg(windows)]
fn publish_mode(app: &tauri::AppHandle, state: &FollowState) {
    let _ = app.emit_to(OVERLAY, "pet-follow-mode", state.mode());
    crate::tray::sync(app);
}

#[cfg(windows)]
pub(crate) fn set_desktop_pet_visible_native(app: &tauri::AppHandle, visible: bool) -> Result<(), &'static str> {
    let panel = app.get_webview_window("main").ok_or("follow-unavailable")?;
    let state = app.state::<FollowState>();
    state.transition.compare_exchange(false, true, SeqCst, SeqCst).map_err(|_| "follow-busy")?;
    let _transition = Transition(&state.transition);
    if !visible {
        state.visible.store(false, SeqCst);
        clear_follow(app, &state);
        if let Some(overlay) = app.get_webview_window(OVERLAY) { hide_overlay(&overlay)?; }
        return Ok(());
    }
    if state.visible.load(SeqCst) { return Ok(()); }
    prepare_overlay(app, &panel, &state)?;
    state.visible.store(true, SeqCst);
    state.set_enabled(false);
    publish_mode(app, &state);
    Ok(())
}

#[cfg(windows)]
fn change_follow(app: &tauri::AppHandle, window: &tauri::WebviewWindow,
    state: &FollowState, enabled: bool) -> Result<bool, &'static str> {
    state.transition.compare_exchange(false, true, SeqCst, SeqCst)
        .map_err(|_| "follow-busy")?;
    let _transition = Transition(&state.transition);
    if !enabled {
        // Stopping motion leaves a shown pet at its last position. Visibility
        // belongs to the separate tray/management checkbox.
        clear_follow(app, state);
        return Ok(false);
    }
    if !state.visible.load(SeqCst) { return Err("follow-unavailable"); }
    let overlay = app.get_webview_window(OVERLAY).ok_or("follow-unavailable")?;
    if !overlay.is_visible().unwrap_or(false) || !native_clickthrough(&overlay) {
        state.visible.store(false, SeqCst);
        clear_follow(app, state);
        hide_overlay(&overlay)?;
        return Err("follow-input-unavailable");
    }
    // Ensure the controlling panel still exists; it need not be visible.
    if window.label() != "main" { return Err("follow-unavailable"); }
    state.set_enabled(true);
    publish_mode(app, state);
    Ok(true)
}

#[cfg(windows)]
fn prepare_overlay(app: &tauri::AppHandle, panel: &tauri::WebviewWindow, state: &FollowState) -> Result<(), &'static str> {
    let overlay = match app.get_webview_window(OVERLAY) {
        Some(window) => window,
        None => {
            let mut builder = WebviewWindowBuilder::new(app, OVERLAY, WebviewUrl::App("pet-overlay.html".into()))
                .title("AI 桌宠 · 桌面")
                .inner_size(156.0, 144.0)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .resizable(false)
                .visible(false)
                .skip_taskbar(true)
                .focused(false)
                .focusable(false)
                .always_on_top(true);
            // WebView2 requires matching settings for WebViews using one browser
            // profile (otherwise ERROR_INVALID_STATE). Match only immutable,
            // application-defined options. No renderer-supplied args; both
            // overrides are absent in the normal production configuration.
            if let Some(main) = app.config().app.windows.iter().find(|cfg| cfg.label == "main") {
                if let Some(args) = main.additional_browser_args.as_deref() {
                    builder = builder.additional_browser_args(args);
                }
                if let Some(directory) = main.data_directory.as_ref() {
                    builder = builder.data_directory(directory.clone());
                }
            }
            builder.build().map_err(|_| "follow-overlay-create-failed")?
        }
    };
    let start = || {
        // Idle and following surfaces both pass through. Do not rely on CSS
        // pointer-events or top-level translucent pixels to route Win32 clicks.
        overlay.set_ignore_cursor_events(true).map_err(|_| "follow-input-unavailable")?;
        if !native_clickthrough(&overlay) { return Err("follow-input-unavailable"); }
        place_overlay(&overlay, panel)?;
        overlay.show().map_err(|_| "follow-overlay-show-failed")?;
        if !overlay.is_visible().unwrap_or(false) || !native_clickthrough(&overlay) {
            return Err("follow-input-unavailable");
        }
        Ok(())
    };
    if let Err(error) = start() {
        state.visible.store(false, SeqCst);
        clear_follow(app, state);
        hide_overlay(&overlay)?;
        return Err(error);
    }
    Ok(())
}

#[derive(Clone, Copy, Default, Serialize)]
pub struct FollowMode { visible: bool, enabled: bool, epoch: u64 }

#[tauri::command]
pub fn desktop_follow_mode(window: tauri::WebviewWindow, state: tauri::State<'_, FollowState>) -> FollowMode {
    #[cfg(not(windows))]
    { let _ = (window, state); FollowMode::default() }
    #[cfg(windows)]
    { if window.label() == OVERLAY { state.mode() } else { FollowMode::default() } }
}

#[tauri::command]
pub fn set_overlay_motion_reserved(window: tauri::WebviewWindow, state: tauri::State<'_, FollowState>,
    reserved: bool, mode_epoch: u64) -> Result<(), &'static str> {
    if window.label() != OVERLAY { return Err("follow-unavailable"); }
    #[cfg(not(windows))]
    { let _ = (state, reserved, mode_epoch); Err("follow-unavailable") }
    #[cfg(windows)]
    {
        if state.enabled.load(SeqCst) && mode_epoch == state.mode_epoch.load(SeqCst) {
            state.reserved.store(reserved, SeqCst);
            state.generation.fetch_add(1, SeqCst);
        }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum FollowReply {
    Stopped,
    Idle,
    Hold,
    Move { facing: i8 },
}

/// No raw coordinates cross the WebView boundary. The native sampler and
/// placement are reachable only while this visible overlay is opted in.
#[tauri::command]
pub async fn tick_desktop_follow(window: tauri::WebviewWindow, app: tauri::AppHandle,
    state: tauri::State<'_, FollowState>, mode_epoch: u64) -> Result<FollowReply, &'static str> {
    if window.label() != OVERLAY { return Err("follow-unavailable"); }
    #[cfg(not(windows))]
    { let _ = (app, state, mode_epoch); Ok(FollowReply::Stopped) }
    #[cfg(windows)]
    {
        if !state.enabled.load(SeqCst) || mode_epoch != state.mode_epoch.load(SeqCst) {
            return Ok(FollowReply::Stopped);
        }
        if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(true)
            || !native_clickthrough(&window)
        {
            state.visible.store(false, SeqCst);
            clear_follow(&app, &state);
            let _ = hide_overlay(&window);
            return Ok(FollowReply::Stopped);
        }
        let epoch = state.generation.load(SeqCst);
        if !state.is_current(epoch) { return Ok(FollowReply::Hold); }
        let Some(elapsed) = state.step_elapsed()? else { return Ok(FollowReply::Hold); };
        let movement = match sample_follow_window(&window, state.gate(), elapsed) {
            Ok(movement) => movement,
            Err(_) => {
                state.visible.store(false, SeqCst);
                clear_follow(&app, &state);
                let _ = hide_overlay(&window);
                return Ok(FollowReply::Stopped);
            }
        };
        let Some(movement) = movement else { return Ok(FollowReply::Idle); };
        if !state.is_current(epoch) || !window.is_visible().unwrap_or(false) {
            return Ok(FollowReply::Hold);
        }
        if window.set_position(movement.position).is_err() {
            state.visible.store(false, SeqCst);
            clear_follow(&app, &state);
            let _ = hide_overlay(&window);
            return Ok(FollowReply::Stopped);
        }
        Ok(FollowReply::Move { facing: movement.facing })
    }
}

pub fn handle_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    #[cfg(not(windows))]
    let _ = (window, event);
    #[cfg(windows)]
    {
        let app = window.app_handle();
        match event {
            tauri::WindowEvent::Destroyed if window.label() == "main" => {
                let state = app.state::<FollowState>();
                state.visible.store(false, SeqCst);
                clear_follow(app, &state);
                if let Some(overlay) = app.get_webview_window(OVERLAY) { let _ = overlay.close(); }
            }
            tauri::WindowEvent::Destroyed if window.label() == OVERLAY => {
                let state = app.state::<FollowState>();
                state.visible.store(false, SeqCst);
                clear_follow(app, &state);
            }
            _ => {}
        }
    }
}
