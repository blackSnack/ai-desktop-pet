use serde::Serialize;

#[cfg(windows)]
use {
    crate::overlay_follow::{management_mode, set_desktop_pet_visible_native},
    tauri::{
        menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
        Emitter, Manager,
    },
};

#[derive(Clone, Copy, Default, Serialize)]
pub struct DesktopManagementState {
    visible: bool,
    following: bool,
    tray: bool,
}

#[cfg(windows)]
struct TrayState {
    visibility_item: CheckMenuItem<tauri::Wry>,
}

#[cfg(windows)]
fn view(app: &tauri::AppHandle) -> DesktopManagementState {
    let (visible, following) = management_mode(app);
    DesktopManagementState { visible, following, tray: app.try_state::<TrayState>().is_some() }
}

#[cfg(windows)]
pub(crate) fn sync(app: &tauri::AppHandle) {
    let state = view(app);
    if let Some(tray) = app.try_state::<TrayState>() {
        let _ = tray.visibility_item.set_checked(state.visible);
    }
    let _ = app.emit_to("main", "desktop-management-state", state);
}

#[cfg(windows)]
fn show_panel(app: &tauri::AppHandle) {
    if let Some(panel) = app.get_webview_window("main") {
        let _ = panel.unminimize();
        let _ = panel.show();
        let _ = panel.set_focus();
    }
}

pub fn setup(app: &mut tauri::App) {
    #[cfg(not(windows))]
    let _ = app;
    #[cfg(windows)]
    {
        fit_panel_in_work_area(app);
        // A tray registration failure must not make the main window unreachable.
        if let Err(error) = try_setup(app) { eprintln!("Desktop pet tray unavailable: {error}"); }
    }
}

#[cfg(windows)]
fn fit_panel_in_work_area(app: &tauri::App) {
    use tauri::{PhysicalPosition, PhysicalSize};
    let Some(window) = app.get_webview_window("main") else { return; };
    let monitor = window.current_monitor().ok().flatten().or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return; };
    let scale = monitor.scale_factor();
    if !scale.is_finite() || !(0.5..=8.0).contains(&scale) { return; }
    let area = monitor.work_area();
    let margin = (16.0 * scale).ceil() as u32;
    let usable = |n: u32| n.saturating_sub(margin.saturating_mul(2));
    let width = ((1120.0 * scale).round() as u32).min(usable(area.size.width));
    let caption_allowance = (24.0 * scale).ceil() as u32;
    let content_height = ((760.0 * scale).round() as u32).min(usable(area.size.height).saturating_sub(caption_allowance));
    let height = content_height.saturating_add(caption_allowance);
    if width == 0 || height == 0 { return; }
    // Outer frame/caption also consume work area; reserve 24 logical px in
    // addition to margins so the content viewport never hides a primary action.

    if content_height == 0 { return; }
    let x = i64::from(area.position.x) + i64::from(area.size.width.saturating_sub(width) / 2);
    let y = i64::from(area.position.y) + i64::from(area.size.height.saturating_sub(height) / 2);
    let (Ok(x), Ok(y)) = (i32::try_from(x), i32::try_from(y)) else { return; };
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let _ = window.set_min_size(Some(PhysicalSize::new(width.min((400.0 * scale) as u32), content_height.min((320.0 * scale) as u32))));
    let _ = window.set_size(PhysicalSize::new(width, content_height));
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

#[cfg(windows)]
fn try_setup(app: &mut tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "pet-open-panel", "打开面板", true, None::<&str>)?;
    let display = CheckMenuItem::with_id(app, "pet-display", "显示桌宠", true, false, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "pet-quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &display, &sep, &quit])?;
    let mut builder = TrayIconBuilder::with_id("desktop-pet")
        .tooltip("AI 桌宠")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "pet-open-panel" => show_panel(app),
            "pet-display" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let visible = management_mode(&app).0;
                    let result = set_desktop_pet_visible_native(&app, !visible);
                    // Reconcile the native checkbox even on failure. The app
                    // never reports visibility from the menu's optimistic bit.
                    if result.is_err() { sync(&app); }
                });
            }
            "pet-quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(event, TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. }) {
                show_panel(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() { builder = builder.icon(icon.clone()); }
    builder.build(app)?;
    app.manage(TrayState { visibility_item: display });
    sync(app.handle());
    Ok(())
}

pub fn handle_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    #[cfg(not(windows))]
    let _ = (window, event);
    #[cfg(windows)]
    if window.label() == "main" && window.try_state::<TrayState>().is_some() {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            if window.hide().is_ok() { api.prevent_close(); }
        }
        // Native minimize changes the focus state. If it loses focus while
        // actually minimized, keep it in the tray rather than the taskbar.
        if matches!(event, tauri::WindowEvent::Focused(false) | tauri::WindowEvent::Resized(_)) && window.is_minimized().unwrap_or(false) {
            let _ = window.hide();
        }
    }
}

#[tauri::command]
pub fn desktop_management_state(window: tauri::WebviewWindow, app: tauri::AppHandle) -> Result<DesktopManagementState, &'static str> {
    if window.label() != "main" { return Err("desktop-panel-unavailable"); }
    #[cfg(not(windows))]
    { let _ = app; Ok(DesktopManagementState::default()) }
    #[cfg(windows)]
    { Ok(view(&app)) }
}

#[tauri::command]
pub async fn set_desktop_pet_visible(window: tauri::WebviewWindow, app: tauri::AppHandle, visible: bool) -> Result<DesktopManagementState, &'static str> {
    if window.label() != "main" { return Err("desktop-panel-unavailable"); }
    #[cfg(not(windows))]
    { let _ = (app, visible); Err("desktop-pet-unavailable") }
    #[cfg(windows)]
    {
        set_desktop_pet_visible_native(&app, visible)?;
        Ok(view(&app))
    }
}

#[tauri::command]
pub fn hide_desktop_panel(window: tauri::WebviewWindow) -> Result<(), &'static str> {
    if window.label() != "main" { return Err("desktop-panel-unavailable"); }
    #[cfg(not(windows))]
    { Err("desktop-tray-unavailable") }
    #[cfg(windows)]
    {
        if window.try_state::<TrayState>().is_none() { return Err("desktop-tray-unavailable"); }
        window.hide().map_err(|_| "desktop-panel-unavailable")
    }
}