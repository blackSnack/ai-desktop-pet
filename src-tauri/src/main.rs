#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod native;
mod package_store;

fn main() {
    tauri::Builder::default()
        .manage(native::Native::default())
        .invoke_handler(tauri::generate_handler![
            native::set_image_profile, native::clear_image_profile, native::abort_image_job,
            native::confirm_native_master, native::discard_native_master,
            native::request_native_master, native::request_native_action,
            native::confirm_native_action, native::publish_native_package, native::load_native_package
        ])
        .run(tauri::generate_context!())
        .expect("AI Desktop Pet failed to launch");
}
