#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod native;
mod package_store;
mod updater;
mod overlay_follow;
mod tray;
#[cfg(windows)]
mod windows_cursor;

fn main() {
    tauri::Builder::default()
        .manage(native::Native::default())
        .manage(updater::ReleaseUpdater::default())
        .manage(overlay_follow::FollowState::default())
        .on_window_event(|window, event| {
            tray::handle_window_event(window, event);
            overlay_follow::handle_window_event(window, event);
        })
        .setup(|app| { updater::setup(app)?; tray::setup(app); Ok(()) })
        .invoke_handler(tauri::generate_handler![
            native::set_image_profile, native::clear_image_profile, native::abort_image_job, native::list_image_models,
            native::confirm_native_master, native::discard_native_master,
            native::request_native_master, native::request_native_action,
            native::confirm_native_action, native::publish_native_package, native::load_native_package,
            updater::installed_version, updater::check_desktop_update, updater::install_desktop_update,
            tray::desktop_management_state, tray::set_desktop_pet_visible, tray::hide_desktop_panel,
            overlay_follow::set_desktop_follow, overlay_follow::desktop_follow_mode,
            overlay_follow::set_overlay_motion_reserved, overlay_follow::tick_desktop_follow
        ])
        .run(tauri::generate_context!())
        .expect("AI Desktop Pet failed to launch");
}
