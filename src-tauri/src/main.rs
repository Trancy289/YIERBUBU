#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::Manager;

mod desktop;
#[cfg(target_os = "macos")]
mod dock_menu;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
mod pet_input;

fn hide_on_close(label: &str) -> bool {
    label == "pet-menu" || (cfg!(target_os = "linux") && label == "settings")
}

fn main() {
    // WebKitGTK's DMA-BUF / SkiaGPUWorker path on NVIDIA + X11 can deadlock the
    // main thread in futex_do_wait while spinning at 100% CPU under rapid canvas
    // updates. Default to disabling it on Linux unless the user overrides it.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            desktop::focus_existing(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ));
    #[cfg(windows)]
    let builder = builder.device_event_filter(tauri::DeviceEventFilter::Always);

    builder
        .setup(desktop::setup)
        .invoke_handler(tauri::generate_handler![
            desktop::get_pet_settings,
            desktop::get_pet_preferences,
            desktop::set_pet_preference,
            desktop::open_pet_settings,
            desktop::open_pet_menu,
            #[cfg(target_os = "linux")]
            desktop::move_x11_pet,
            #[cfg(target_os = "linux")]
            pet_input::take_x11_pet_input,
            #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
            desktop::pet_menu_paused,
            #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
            desktop::close_pet_menu,
            #[cfg(target_os = "macos")]
            desktop::set_macos_input,
        ])
        .on_window_event(|window, event| {
            let label = window.label();
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if label == "main" {
                    window.app_handle().exit(0);
                } else if hide_on_close(label) {
                    api.prevent_close();
                    #[cfg(target_os = "linux")]
                    if label == "settings" {
                        desktop::set_settings_focus(window.app_handle(), false);
                    }
                    let _ = window.hide();
                }
                return;
            }
            match (label, event) {
                ("pet-menu", tauri::WindowEvent::Focused(false)) => {
                    let _ = window.hide();
                }
                ("main", tauri::WindowEvent::Moved(position)) => {
                    desktop::remember_position(window.app_handle(), *position);
                }
                #[cfg(any(windows, target_os = "macos"))]
                ("settings", tauri::WindowEvent::Focused(focused)) => {
                    desktop::set_settings_focus(window.app_handle(), *focused);
                }
                #[cfg(any(windows, target_os = "macos"))]
                ("settings", tauri::WindowEvent::Destroyed) => {
                    desktop::set_settings_focus(window.app_handle(), false);
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build YIERBUBU")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } = &event
            {
                if !has_visible_windows || desktop::pet_needs_recovery(app) {
                    desktop::focus_existing(app);
                }
            }
            if matches!(event, tauri::RunEvent::Exit) {
                #[cfg(windows)]
                if let Some(input) = app.try_state::<pet_input::PetInput>() {
                    input.stop();
                }
                #[cfg(target_os = "linux")]
                if let Some(input) = app.try_state::<pet_input::PetInput>() {
                    input.stop(app);
                }
                #[cfg(target_os = "macos")]
                pet_input::macos::stop();
                desktop::flush_settings(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::hide_on_close;

    #[test]
    fn only_auxiliary_windows_can_hide_on_close() {
        assert!(hide_on_close("pet-menu"));
        assert_eq!(hide_on_close("settings"), cfg!(target_os = "linux"));
        assert!(!hide_on_close("main"));
        assert!(!hide_on_close("other"));
    }
}
