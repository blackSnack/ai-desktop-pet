#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod native;
mod package_store;
mod updater;
mod overlay_follow;
#[cfg(windows)]
mod windows_cursor;

fn main() {
    tauri::Builder::default()
        .manage(native::Native::default())
        .manage(updater::ReleaseUpdater::default())
        .manage(overlay_follow::FollowState::default())
        .on_window_event(overlay_follow::handle_window_event)
        .setup(updater::setup)
        .invoke_handler(tauri::generate_handler![
            native::list_image_models, native::set_image_profile, native::clear_image_profile, native::abort_image_job,
            native::confirm_native_master, native::discard_native_master,
            native::request_native_master, native::request_native_action,
            native::confirm_native_action, native::publish_native_package, native::load_native_package,
            updater::installed_version, updater::check_desktop_update, updater::install_desktop_update,
            overlay_follow::set_desktop_follow, overlay_follow::desktop_follow_mode,
            overlay_follow::set_overlay_motion_reserved, overlay_follow::tick_desktop_follow
        ])
        .run(tauri::generate_context!())
        .expect("AI Desktop Pet failed to launch");
}
