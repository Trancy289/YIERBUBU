use std::{fs, io, path::PathBuf, sync::Mutex, time::Duration};

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(any(windows, target_os = "linux"))]
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
#[cfg(any(windows, target_os = "linux"))]
use tauri::menu::{MenuBuilder, MenuEvent, MenuItem};
#[cfg(windows)]
use tauri::tray::TrayIcon;
#[cfg(target_os = "linux")]
use tauri::tray::TrayIconBuilder;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use tauri::LogicalPosition;
use tauri::{
    async_runtime::{self, JoinHandle},
    App, AppHandle, Emitter, LogicalSize, Manager, Monitor, PhysicalPosition, State, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_autostart::ManagerExt;

#[cfg(target_os = "macos")]
use crate::pet_input::macos::{self, InputStatus};

const SCALE_RANGE: std::ops::RangeInclusive<u16> = 25..=150;
const OPACITY_RANGE: std::ops::RangeInclusive<u16> = 10..=100;

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
pub enum Character {
    #[default]
    一二,
    布布,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Preferences {
    character: Character,
    scale: u16,
    opacity: u16,
    always_on_top: bool,
    key_projection: bool,
    devices_face_pet: bool,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            character: Character::一二,
            scale: 100,
            opacity: 100,
            always_on_top: true,
            key_projection: false,
            devices_face_pet: false,
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum PreferenceChange {
    Character(Character),
    Scale(u16),
    Opacity(u16),
    AlwaysOnTop(bool),
    KeyProjection(bool),
    DevicesFacePet(bool),
    Autostart(bool),
}

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
struct Position {
    x: i32,
    y: i32,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct SavedSettings {
    preferences: Preferences,
    position: Option<Position>,
    #[cfg(target_os = "macos")]
    macos_input_paused: bool,
}

struct SettingsFile {
    path: PathBuf,
    saved: SavedSettings,
    pending_save: Option<JoinHandle<()>>,
}

impl SettingsFile {
    fn load(path: PathBuf) -> Self {
        let mut saved = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                eprintln!("failed to read pet settings: {error}");
                SavedSettings::default()
            }),
            Err(error) => {
                if error.kind() != io::ErrorKind::NotFound {
                    eprintln!("failed to open pet settings: {error}");
                }
                SavedSettings::default()
            }
        };
        if !SCALE_RANGE.contains(&saved.preferences.scale) {
            saved.preferences.scale = 100;
        }
        if !OPACITY_RANGE.contains(&saved.preferences.opacity) {
            saved.preferences.opacity = 100;
        }
        Self {
            path,
            saved,
            pending_save: None,
        }
    }

    fn save(&self) -> io::Result<()> {
        if let Some(directory) = self.path.parent() {
            fs::create_dir_all(directory)?;
        }
        let temp = self
            .path
            .with_extension(format!("{}.tmp", std::process::id()));
        fs::write(&temp, serde_json::to_vec(&self.saved)?)?;
        fs::rename(&temp, &self.path)
    }
}

pub struct Desktop {
    file: Mutex<SettingsFile>,
    base_size: LogicalSize<f64>,
    settings_window: Mutex<()>,
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    visible: AtomicBool,
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    paused: AtomicBool,
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    click_through: AtomicBool,
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    settings_focused: AtomicBool,
    #[cfg(any(windows, target_os = "linux"))]
    tray_items: OnceLock<TrayItems>,
}

impl Desktop {
    fn size(&self, scale: u16) -> LogicalSize<f64> {
        let factor = f64::from(scale) / 100.0;
        LogicalSize::new(
            self.base_size.width * factor,
            self.base_size.height * factor,
        )
    }

    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    pub fn input_enabled(&self) -> bool {
        self.visible.load(Ordering::Relaxed)
            && !self.paused.load(Ordering::Relaxed)
            && !self.settings_focused.load(Ordering::Relaxed)
    }

    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    fn input_enabled(&self) -> bool {
        true
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PetSettings {
    preferences: Preferences,
    input_enabled: bool,
    autostart: bool,
    #[cfg(target_os = "linux")]
    x11_window_drag: bool,
    #[cfg(target_os = "macos")]
    macos_input: InputStatus,
}

#[tauri::command]
pub fn get_pet_settings(app: AppHandle, desktop: State<'_, Desktop>) -> PetSettings {
    #[cfg(target_os = "macos")]
    let macos_input = {
        let paused = desktop.file.lock().unwrap().saved.macos_input_paused;
        macos::sync(&app, paused)
    };
    PetSettings {
        preferences: get_pet_preferences(desktop.clone()),
        input_enabled: desktop.input_enabled(),
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
        #[cfg(target_os = "linux")]
        x11_window_drag: app
            .get_webview_window("main")
            .and_then(|window| window.gtk_window().ok())
            .is_some_and(|window| is_x11(&window)),
        #[cfg(target_os = "macos")]
        macos_input,
    }
}

#[tauri::command]
pub fn get_pet_preferences(desktop: State<'_, Desktop>) -> Preferences {
    desktop.file.lock().unwrap().saved.preferences
}

#[cfg(target_os = "linux")]
fn is_x11(window: &gtk::ApplicationWindow) -> bool {
    use gtk::prelude::{ObjectExt, WidgetExt};

    window.display().type_().name() == "GdkX11Display"
}

#[cfg(target_os = "linux")]
fn configure_x11_pet_compositing(window: &WebviewWindow) -> tauri::Result<()> {
    use gtk::glib::{EnumClass, Object};
    use gtk::prelude::ObjectExt;

    if !is_x11(&window.gtk_window()?) {
        return Ok(());
    }
    window.with_webview(|view| {
        // Prefer software compositing for the moving transparent X11 surface.
        // Use WebKitGTK's GObject property through Tauri's native WebView.
        let webview = view.inner();
        let Some(spec) = webview.find_property("settings") else {
            return;
        };
        if !spec.flags().contains(gtk::glib::ParamFlags::READABLE) {
            return;
        }
        let settings = webview.property::<Object>("settings");
        let property = "hardware-acceleration-policy";
        if let Some(never) = settings
            .find_property(property)
            .and_then(|spec| EnumClass::with_type(spec.value_type()))
            .and_then(|policy| policy.to_value_by_nick("never"))
        {
            settings.set_property_from_value(property, &never);
        } else {
            eprintln!("WebKitGTK does not expose the software compositing policy");
        }
    })
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub fn move_x11_pet(window: WebviewWindow, x: i32, y: i32) -> Result<(), String> {
    use gtk::prelude::GtkWindowExt;

    if window.label() != "main" {
        return Err("请从桌宠窗口拖动".into());
    }
    let native = window.gtk_window().map_err(|error| error.to_string())?;
    if !is_x11(&native) {
        return Err("桌宠窗口未使用 X11".into());
    }
    // Keep the original pointer sequence in WebKit. An asynchronous Tao drag
    // would release GTK's grab and ask the WM to grab a button that can be up.
    native.move_(x, y);
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn set_macos_input(
    window: WebviewWindow,
    desktop: State<'_, Desktop>,
    enabled: bool,
) -> Result<InputStatus, String> {
    if window.label() != "settings" {
        return Err("请从桌宠设置调整键鼠同步".into());
    }
    let app = window.app_handle();
    let paused = !enabled;
    {
        let mut file = desktop.file.lock().unwrap();
        let previous = file.saved.macos_input_paused;
        if previous != paused {
            file.saved.macos_input_paused = paused;
            if let Err(error) = file.save() {
                file.saved.macos_input_paused = previous;
                return Err(error.to_string());
            }
            if let Some(task) = file.pending_save.take() {
                task.abort();
            }
        }
    }
    if enabled {
        macos::request_permission();
    }
    Ok(macos::sync(app, paused))
}

#[tauri::command]
pub fn set_pet_preference(
    app: AppHandle,
    desktop: State<'_, Desktop>,
    change: PreferenceChange,
) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("找不到桌宠窗口")?;
    match change {
        PreferenceChange::Scale(scale) => {
            if !SCALE_RANGE.contains(&scale) {
                return Err("不支持这个尺寸".into());
            }
            if scale == desktop.file.lock().unwrap().saved.preferences.scale {
                return Ok(());
            }
            resize_window(&window, desktop.size(scale)).map_err(|error| error.to_string())?;
        }
        PreferenceChange::AlwaysOnTop(value) => {
            window
                .set_always_on_top(value)
                .map_err(|error| error.to_string())?;
        }
        PreferenceChange::Autostart(enabled) => {
            let manager = app.autolaunch();
            let result = if enabled {
                manager.enable()
            } else {
                manager.disable()
            };
            return result.map_err(|error| error.to_string());
        }
        _ => {}
    }
    let mut file = desktop.file.lock().unwrap();
    let previous_character = file.saved.preferences.character;
    match change {
        PreferenceChange::Character(value) => file.saved.preferences.character = value,
        PreferenceChange::Scale(value) => file.saved.preferences.scale = value,
        PreferenceChange::Opacity(value) => {
            if !OPACITY_RANGE.contains(&value) {
                return Err("透明度需在 10% 到 100% 之间".into());
            }
            if file.saved.preferences.opacity == value {
                return Ok(());
            }
            file.saved.preferences.opacity = value;
        }
        PreferenceChange::AlwaysOnTop(value) => file.saved.preferences.always_on_top = value,
        PreferenceChange::KeyProjection(value) => file.saved.preferences.key_projection = value,
        PreferenceChange::DevicesFacePet(value) => file.saved.preferences.devices_face_pet = value,
        PreferenceChange::Autostart(_) => unreachable!(),
    }
    let saved = if matches!(change, PreferenceChange::Scale(_) | PreferenceChange::Opacity(_)) {
        schedule_settings_save(&app, &mut file);
        Ok(())
    } else {
        let saved = file.save();
        if saved.is_ok() {
            if let Some(task) = file.pending_save.take() {
                task.abort();
            }
        }
        saved
    };
    if let (PreferenceChange::Character(_), Err(error)) = (change, &saved) {
        file.saved.preferences.character = previous_character;
        return Err(error.to_string());
    }
    drop(file);
    if matches!(
        change,
        PreferenceChange::Character(_)
            | PreferenceChange::Opacity(_)
            | PreferenceChange::KeyProjection(_)
            | PreferenceChange::DevicesFacePet(_)
    ) {
        app
            .emit_to("main", "pet-preferences", ())
            .map_err(|error| error.to_string())?;
    }
    saved.map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn open_pet_settings(app: AppHandle) -> Result<(), String> {
    async_runtime::spawn_blocking(move || show_settings(&app))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

fn show_settings(app: &AppHandle) -> tauri::Result<()> {
    let desktop = app.state::<Desktop>();
    let _opening = desktop.settings_window.lock().unwrap();
    if let Some(window) = app.get_webview_window("settings") {
        #[cfg(not(target_os = "linux"))]
        window.unminimize()?;
        #[cfg(target_os = "linux")]
        app.emit_to("settings", "settings-reopened", ())?;
        return show_focused(&window);
    }

    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "settings")
        .expect("desktop settings window is configured");
    let builder = WebviewWindowBuilder::from_config(app, config)?;
    #[cfg(windows)]
    let builder = {
        let tray = app
            .tray_by_id("pet-tray")
            .expect("Windows tray is configured");
        // Set the owner at creation so the shell never sees an independent taskbar window.
        builder.owner_raw(tray_owner(&tray)?)
    };
    let window = builder.build()?;
    #[cfg(target_os = "linux")]
    watch_linux_settings_focus(&window)?;
    show_focused(&window)
}

#[cfg(target_os = "linux")]
fn watch_linux_settings_focus(window: &WebviewWindow) -> tauri::Result<()> {
    use gtk::prelude::{GtkWindowExt, ObjectExt, WidgetExt};

    let app = window.app_handle();
    let window = window.clone();
    app.run_on_main_thread(move || {
        let native = match window.gtk_window() {
            Ok(native) => native,
            Err(error) => {
                eprintln!("failed to observe Settings focus: {error}");
                return;
            }
        };
        let app = window.app_handle().clone();
        let sync_focus = move |native: &gtk::ApplicationWindow| {
            let native = native.downgrade();
            let app = app.clone();
            defer_linux_settings_focus(
                move || {
                    native
                        .upgrade()
                        .is_some_and(|native| native.is_mapped() && native.is_active())
                },
                move |focused| set_settings_focus(&app, focused),
            );
        };
        sync_focus(&native);
        native.connect_is_active_notify(sync_focus.clone());
        native.connect_map(sync_focus.clone());
        native.connect_unmap(sync_focus);
    })
}

#[cfg(target_os = "linux")]
fn defer_linux_settings_focus(
    read_focus: impl FnOnce() -> bool + 'static,
    apply_focus: impl FnOnce(bool) + 'static,
) {
    // GTK signals can run inside a Tauri window-store borrow. Publishing input
    // evaluates JavaScript in the pet webview and borrows that store again.
    gtk::glib::idle_add_local_once(move || apply_focus(read_focus()));
}

fn show_focused(window: &WebviewWindow) -> tauri::Result<()> {
    #[cfg(not(target_os = "linux"))]
    {
        window.show()?;
        window.set_focus()
    }
    #[cfg(target_os = "linux")]
    present_linux(window, None)
}

#[cfg(target_os = "linux")]
fn present_linux(
    window: &WebviewWindow,
    position: Option<LogicalPosition<f64>>,
) -> tauri::Result<()> {
    use gtk::prelude::{GtkWindowExt, WidgetExt};

    let app = window.app_handle();
    let window = window.clone();
    app.run_on_main_thread(move || match window.gtk_window() {
        Ok(native) => {
            if let Some(at) = position {
                native.move_(at.x.round() as i32, at.y.round() as i32);
            }
            // Tao queues show(), and set_focus() skips hidden windows. Map and present
            // in order on GTK's thread, including the first show of an unfocused window.
            native.set_accept_focus(true);
            native.show_all();
            native.present();
        }
        Err(error) => eprintln!("failed to present GTK window {}: {error}", window.label()),
    })
}

#[cfg(windows)]
fn tray_owner(tray: &TrayIcon) -> tauri::Result<windows::Win32::Foundation::HWND> {
    let owner = tray.with_inner_tray_icon(|icon| icon.window_handle() as usize)?;
    Ok(windows::Win32::Foundation::HWND(owner as *mut _))
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
pub fn set_settings_focus(app: &AppHandle, focused: bool) {
    let Some(desktop) = app.try_state::<Desktop>() else {
        return;
    };
    if desktop.settings_focused.swap(focused, Ordering::Relaxed) != focused {
        publish_input_enabled(app, &desktop);
    }
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn publish_input_enabled(app: &AppHandle, desktop: &Desktop) {
    let enabled = desktop.input_enabled();
    #[cfg(target_os = "linux")]
    if let Some(input) = app.try_state::<crate::pet_input::PetInput>() {
        input.set_enabled(app, enabled);
        return;
    }
    let _ = app.emit_to("main", "pet-input-enabled", enabled);
}

pub fn setup(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .expect("desktop pet window is configured")
        .clone();
    let file = SettingsFile::load(app.path().app_config_dir()?.join("desktop.json"));
    let initial = file.saved.preferences;
    let position = file.saved.position;
    #[cfg(target_os = "macos")]
    let macos_input_paused = file.saved.macos_input_paused;
    app.manage(Desktop {
        file: Mutex::new(file),
        base_size: LogicalSize::new(config.width, config.height),
        settings_window: Mutex::new(()),
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        visible: AtomicBool::new(true),
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        paused: AtomicBool::new(false),
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        click_through: AtomicBool::new(false),
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        settings_focused: AtomicBool::new(false),
        #[cfg(any(windows, target_os = "linux"))]
        tray_items: OnceLock::new(),
    });

    let size = app.state::<Desktop>().size(initial.scale);
    config.width = size.width;
    config.height = size.height;
    config.always_on_top = initial.always_on_top;
    config.visible = false;
    #[cfg(target_os = "linux")]
    {
        config.skip_taskbar = true;
    }
    let builder = WebviewWindowBuilder::from_config(app, &config)?;
    #[cfg(windows)]
    let (builder, tray) = {
        let tray = app
            .tray_by_id("pet-tray")
            .expect("Windows tray is configured");
        // The tray owns the pet window, including while it has keyboard focus.
        (builder.owner_raw(tray_owner(&tray)?), tray)
    };
    let window = builder.build()?;
    #[cfg(target_os = "linux")]
    configure_x11_pet_compositing(&window)?;
    #[cfg(windows)]
    if let Ok(hwnd) = window.hwnd() {
        use windows::Win32::Graphics::Dwm::{
            DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
        };
        let color = DWMWA_COLOR_NONE;
        // Windows 11 can draw a DWM border even on an undecorated pet window.
        // Older versions ignore this attribute.
        let _ = unsafe {
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR,
                std::ptr::from_ref(&color).cast(),
                std::mem::size_of_val(&color) as u32,
            )
        };
    }
    if let Some(position) = position {
        let result = if let Some(monitor) = reachable_monitor(&window, position, size) {
            set_monitor_position(
                &window,
                &monitor,
                PhysicalPosition::new(position.x, position.y),
            )
        } else {
            reset_position(&window, size)
        };
        if let Err(error) = result {
            eprintln!("failed to restore pet position: {error}");
        }
    }
    #[cfg(windows)]
    setup_tray(app, &tray)?;
    #[cfg(target_os = "linux")]
    setup_tray(app)?;
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    {
        let config = app
            .config()
            .app
            .windows
            .iter()
            .find(|w| w.label == "pet-menu")
            .expect("pet menu config");
        let builder = WebviewWindowBuilder::from_config(app, config)?;
        #[cfg(windows)]
        let builder = builder.owner(&window)?;
        #[cfg(target_os = "linux")]
        let builder = builder.transient_for(&window)?;
        builder.build()?;
    }
    #[cfg(target_os = "macos")]
    crate::dock_menu::install(app.handle());
    window.show()?;
    #[cfg(windows)]
    match crate::pet_input::PetInput::start(app.handle().clone()) {
        Ok(input) => {
            app.manage(input);
        }
        Err(error) => eprintln!("failed to start Windows background input: {error}"),
    }
    #[cfg(target_os = "linux")]
    match crate::pet_input::PetInput::start(
        app.handle().clone(),
        app.state::<Desktop>().input_enabled(),
    ) {
        Ok(input) => {
            app.manage(input);
        }
        Err(error) => eprintln!("failed to start Linux X11 background input: {error}"),
    }
    #[cfg(target_os = "macos")]
    macos::sync(app.handle(), macos_input_paused);
    #[cfg(not(target_os = "linux"))]
    if let Ok(position) = window.outer_position() {
        remember_position(app.handle(), position);
    }
    Ok(())
}

fn reachable_monitor(
    window: &WebviewWindow,
    position: Position,
    size: LogicalSize<f64>,
) -> Option<Monitor> {
    window
        .available_monitors()
        .ok()?
        .into_iter()
        .find(|monitor| {
            let area = monitor.work_area();
            let size = size.to_physical::<i32>(monitor.scale_factor());
            let margin = (50.0 * monitor.scale_factor()).round() as i32;
            visible_axis(
                position.x,
                size.width,
                area.position.x,
                area.size.width as i32,
            ) >= margin
                && visible_axis(
                    position.y,
                    size.height,
                    area.position.y,
                    area.size.height as i32,
                ) >= margin
        })
}

fn visible_axis(position: i32, size: i32, start: i32, span: i32) -> i32 {
    position
        .saturating_add(size)
        .min(start.saturating_add(span))
        .saturating_sub(position.max(start))
}

fn set_monitor_position(
    window: &WebviewWindow,
    _monitor: &Monitor,
    position: PhysicalPosition<i32>,
) -> tauri::Result<()> {
    // On X11, GTK places toplevels in logical screen coordinates. Use the target
    // monitor's scale even when the window is hidden or currently on another monitor.
    #[cfg(target_os = "linux")]
    let position = position.to_logical::<f64>(_monitor.scale_factor());
    window.set_position(position)
}

fn reset_position(window: &WebviewWindow, size: LogicalSize<f64>) -> tauri::Result<()> {
    let monitor = window
        .primary_monitor()?
        .or_else(|| window.current_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        set_monitor_position(window, &monitor, bottom_right(&monitor, size))?;
    }
    Ok(())
}

fn resize_window(window: &WebviewWindow, size: LogicalSize<f64>) -> tauri::Result<()> {
    window.set_size(size)?;
    if let (Ok(Some(monitor)), Ok(position)) = (window.current_monitor(), window.outer_position()) {
        let area = monitor.work_area();
        let size = size.to_physical::<i32>(monitor.scale_factor());
        let target = PhysicalPosition::new(
            clamp_window_axis(
                position.x,
                size.width,
                area.position.x,
                area.size.width as i32,
            ),
            clamp_window_axis(
                position.y,
                size.height,
                area.position.y,
                area.size.height as i32,
            ),
        );
        if target != position {
            if let Err(error) = set_monitor_position(window, &monitor, target) {
                eprintln!("failed to keep resized pet on screen: {error}");
            }
        }
    }
    Ok(())
}

fn clamp_window_axis(position: i32, size: i32, start: i32, span: i32) -> i32 {
    position.clamp(
        start,
        start.saturating_add(span.saturating_sub(size).max(0)),
    )
}

fn bottom_right(monitor: &Monitor, size: LogicalSize<f64>) -> PhysicalPosition<i32> {
    let area = monitor.work_area();
    let size = size.to_physical::<i32>(monitor.scale_factor());
    let margin = (16.0 * monitor.scale_factor()).round() as i32;
    PhysicalPosition::new(
        area.position.x + (area.size.width as i32 - size.width - margin).max(0),
        area.position.y + (area.size.height as i32 - size.height - margin).max(0),
    )
}

pub fn remember_position(app: &AppHandle, at: PhysicalPosition<i32>) {
    let Some(desktop) = app.try_state::<Desktop>() else {
        return;
    };
    let mut file = desktop.file.lock().unwrap();
    let position = Position { x: at.x, y: at.y };
    if file.saved.position == Some(position) {
        return;
    }
    file.saved.position = Some(position);
    schedule_settings_save(app, &mut file);
}

fn schedule_settings_save(app: &AppHandle, file: &mut SettingsFile) {
    if let Some(task) = file.pending_save.take() {
        task.abort();
    }
    let app = app.clone();
    file.pending_save = Some(async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(250)).await;
        flush_settings(&app);
    }));
}

#[cfg(target_os = "macos")]
pub fn pet_needs_recovery(app: &AppHandle) -> bool {
    app.try_state::<Desktop>().is_some_and(|desktop| {
        !desktop.visible.load(Ordering::Relaxed) || desktop.click_through.load(Ordering::Relaxed)
    })
}

pub fn focus_existing(app: &AppHandle) {
    #[cfg(target_os = "linux")]
    {
        let handle = app.clone();
        if let Err(error) = app.run_on_main_thread(move || recover_existing(&handle)) {
            eprintln!("failed to recover the pet window: {error}");
        }
    }
    #[cfg(not(target_os = "linux"))]
    recover_existing(app);
}

fn recover_existing(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    if let Some(desktop) = app.try_state::<Desktop>() {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        if desktop.click_through.load(Ordering::Relaxed) {
            if let Err(error) = run_menu_action(app, MenuAction::DisablePassThrough) {
                eprintln!("恢复桌宠点击失败: {error}");
            }
        }
        let _ = set_visible(&window, &desktop, true);
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    let _ = window.show();
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    #[cfg(target_os = "linux")]
    if let Err(error) = present_linux(&window, None) {
        eprintln!("failed to focus the pet window: {error}");
    }
}

pub fn flush_settings(app: &AppHandle) {
    if let Some(desktop) = app.try_state::<Desktop>() {
        let mut file = desktop.file.lock().unwrap();
        if file.pending_save.take().is_some() {
            if let Err(error) = file.save() {
                eprintln!("failed to save pet settings: {error}");
            }
        }
    }
}

#[cfg(any(windows, target_os = "linux"))]
struct TrayItems {
    visibility: MenuItem<tauri::Wry>,
    pause: MenuItem<tauri::Wry>,
    click_through: MenuItem<tauri::Wry>,
}

#[cfg(any(windows, target_os = "linux"))]
fn setup_tray(app: &App, #[cfg(windows)] tray: &TrayIcon) -> tauri::Result<()> {
    let item = |id: &str, label: &str| MenuItem::with_id(app, id, label, true, None::<&str>);
    let items = TrayItems {
        visibility: item("visibility", "隐藏桌宠")?,
        pause: item("pause-input", "暂停键鼠响应")?,
        click_through: item("click-through", "开启鼠标穿透")?,
    };
    let menu = MenuBuilder::new(app)
        .text("settings", "设置…")
        .separator()
        .items(&[&items.visibility, &items.pause, &items.click_through])
        .text("reset-position", "重置位置")
        .separator()
        .text("quit", "退出")
        .build()?;
    #[cfg(windows)]
    tray.set_menu(Some(menu))?;
    #[cfg(target_os = "linux")]
    TrayIconBuilder::with_id("pet-tray")
        .icon(tauri::include_image!("icons/yier-tray.png"))
        .menu(&menu)
        .on_menu_event(handle_tray_action)
        .build(app)?;
    let _ = app.state::<Desktop>().tray_items.set(items);
    #[cfg(windows)]
    tray.on_menu_event(handle_tray_action);
    Ok(())
}

#[cfg(any(windows, target_os = "linux"))]
fn handle_tray_action(app: &AppHandle, event: MenuEvent) {
    let desktop = app.state::<Desktop>();
    let action = match event.id().as_ref() {
        "settings" => MenuAction::Settings,
        "visibility" if desktop.visible.load(Ordering::Relaxed) => MenuAction::Hide,
        "visibility" => MenuAction::Show,
        "pause-input" if desktop.paused.load(Ordering::Relaxed) => MenuAction::Resume,
        "pause-input" => MenuAction::Pause,
        "click-through" if desktop.click_through.load(Ordering::Relaxed) => {
            MenuAction::DisablePassThrough
        }
        "click-through" => MenuAction::EnablePassThrough,
        "reset-position" => MenuAction::Reset,
        "quit" => MenuAction::Quit,
        _ => return,
    };
    if let Err(error) = run_menu_action(app, action) {
        eprintln!("failed to apply tray action: {error}");
    }
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn set_visible(window: &WebviewWindow, desktop: &Desktop, visible: bool) -> tauri::Result<()> {
    if visible {
        window.show()?;
    } else {
        window.hide()?;
    }
    desktop.visible.store(visible, Ordering::Relaxed);
    #[cfg(not(target_os = "linux"))]
    let _ = window.emit("pet-input-enabled", desktop.input_enabled());
    #[cfg(target_os = "linux")]
    publish_input_enabled(window.app_handle(), desktop);
    #[cfg(any(windows, target_os = "linux"))]
    if let Some(items) = desktop.tray_items.get() {
        items.visibility.set_text(if visible {
            "隐藏桌宠"
        } else {
            "显示桌宠"
        })?;
    }
    Ok(())
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MenuAction {
    Settings,
    Hide,
    Show,
    Pause,
    Resume,
    EnablePassThrough,
    DisablePassThrough,
    Reset,
    Quit,
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
pub fn run_menu_action(app: &AppHandle, action: MenuAction) -> Result<(), String> {
    if matches!(action, MenuAction::Quit) {
        static EXITING: AtomicBool = AtomicBool::new(false);
        if !EXITING.swap(true, Ordering::Relaxed) {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.emit("pet-exit", ());
            }
            let handle = app.clone();
            async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(2850)).await;
                handle.exit(0);
            });
        }
        return Ok(());
    }
    let window = app.get_webview_window("main").ok_or("找不到桌宠窗口")?;
    let desktop = app.state::<Desktop>();
    let apply = || -> tauri::Result<()> {
        match action {
            MenuAction::Settings => {
                let app = app.clone();
                async_runtime::spawn(async move {
                    if let Err(error) = open_pet_settings(app).await {
                        eprintln!("打开设置失败: {error}");
                    }
                });
            }
            MenuAction::Hide | MenuAction::Show => {
                set_visible(&window, &desktop, matches!(action, MenuAction::Show))?;
            }
            MenuAction::Pause | MenuAction::Resume => {
                let paused = matches!(action, MenuAction::Pause);
                desktop.paused.store(paused, Ordering::Relaxed);
                #[cfg(not(target_os = "linux"))]
                let _ = window.emit("pet-input-enabled", desktop.input_enabled());
                #[cfg(target_os = "linux")]
                publish_input_enabled(app, &desktop);
                #[cfg(any(windows, target_os = "linux"))]
                if let Some(items) = desktop.tray_items.get() {
                    items.pause.set_text(if paused {
                        "恢复键鼠响应"
                    } else {
                        "暂停键鼠响应"
                    })?;
                }
            }
            MenuAction::EnablePassThrough | MenuAction::DisablePassThrough => {
                let enabled = matches!(action, MenuAction::EnablePassThrough);
                window.set_ignore_cursor_events(enabled)?;
                desktop.click_through.store(enabled, Ordering::Relaxed);
                #[cfg(any(windows, target_os = "linux"))]
                if let Some(items) = desktop.tray_items.get() {
                    items.click_through.set_text(if enabled {
                        "关闭鼠标穿透"
                    } else {
                        "开启鼠标穿透"
                    })?;
                }
            }
            MenuAction::Reset => {
                let scale = desktop.file.lock().unwrap().saved.preferences.scale;
                reset_position(&window, desktop.size(scale))?;
                set_visible(&window, &desktop, true)?;
            }
            MenuAction::Quit => unreachable!(),
        }
        Ok(())
    };
    apply().map_err(|e| e.to_string())
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
#[tauri::command]
pub fn open_pet_menu(window: WebviewWindow, x: f64, y: f64) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请从桌宠打开菜单".into());
    }
    let menu = window
        .get_webview_window("pet-menu")
        .ok_or("找不到桌宠菜单")?;
    let place = || -> tauri::Result<()> {
        let scale = window.scale_factor()?;
        let anchor = menu_anchor(window.inner_position()?, scale, x, y);

        // Windows uses physical pixels, while CoreGraphics and GTK use logical coordinates.
        #[cfg(windows)]
        let point = anchor.to_physical::<f64>(scale);
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        let point = anchor;

        let mut left = point.x;
        let mut top = point.y;
        #[cfg(target_os = "linux")]
        let (monitor_x, monitor_y) = (left.floor(), top.floor());
        #[cfg(not(target_os = "linux"))]
        let (monitor_x, monitor_y) = (left, top);
        if let Some(monitor) = window
            .monitor_from_point(monitor_x, monitor_y)?
            .or(window.current_monitor()?)
        {
            let config = window
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "pet-menu")
                .unwrap();
            let area = monitor.work_area();
            let dpi = monitor.scale_factor();
            #[cfg(windows)]
            let (start, span, size) = (
                area.position.cast::<f64>(),
                area.size.cast::<f64>(),
                LogicalSize::new(config.width, config.height).to_physical::<f64>(dpi),
            );
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            let (start, span, size) = (
                area.position.to_logical::<f64>(dpi),
                area.size.to_logical::<f64>(dpi),
                LogicalSize::new(config.width, config.height),
            );
            left = fit_menu_axis(left, size.width, start.x, span.width);
            top = fit_menu_axis(top, size.height, start.y, span.height);
        }
        #[cfg(windows)]
        menu.set_position(PhysicalPosition::new(
            left.round() as i32,
            top.round() as i32,
        ))?;
        #[cfg(not(target_os = "linux"))]
        {
            #[cfg(target_os = "macos")]
            menu.set_position(LogicalPosition::new(left, top))?;
            show_focused(&menu)
        }
        #[cfg(target_os = "linux")]
        present_linux(&menu, Some(LogicalPosition::new(left, top)))
    };
    place().map_err(|e| e.to_string())
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn menu_anchor(origin: PhysicalPosition<i32>, scale: f64, x: f64, y: f64) -> LogicalPosition<f64> {
    let origin = origin.to_logical::<f64>(scale);
    LogicalPosition::new(origin.x + x, origin.y + y)
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn fit_menu_axis(anchor: f64, size: f64, start: f64, span: f64) -> f64 {
    let end = start + span;
    let origin = if anchor + size > end {
        anchor - size
    } else {
        anchor
    };
    origin.clamp(start, (end - size).max(start))
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
#[tauri::command]
pub async fn open_pet_menu(app: AppHandle) -> Result<(), String> {
    open_pet_settings(app).await
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
#[tauri::command]
pub fn pet_menu_paused(desktop: State<'_, Desktop>) -> bool {
    desktop.paused.load(Ordering::Relaxed)
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
#[tauri::command]
pub fn close_pet_menu(window: WebviewWindow, action: Option<MenuAction>) -> Result<(), String> {
    if window.label() != "pet-menu" {
        return Err("请从桌宠菜单操作".into());
    }
    window.hide().map_err(|e| e.to_string())?;
    if let Some(action) = action {
        run_menu_action(window.app_handle(), action)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(target_os = "linux")]
    fn gtk_focus_sync_publishes_current_state_after_the_signal_returns() {
        use std::{cell::RefCell, rc::Rc};

        let context = gtk::glib::MainContext::default();
        let _guard = context.acquire().unwrap();
        let focus = Rc::new(RefCell::new(true));
        let published = Rc::new(RefCell::new(None));
        // Simulate a signal emitted while the runtime is mutating its window store.
        let mut changing_focus = focus.borrow_mut();
        defer_linux_settings_focus(
            {
                let focus = Rc::clone(&focus);
                move || *focus.borrow()
            },
            {
                let published = Rc::clone(&published);
                move |focused| *published.borrow_mut() = Some(focused)
            },
        );
        assert_eq!(*published.borrow(), None);
        *changing_focus = false;
        drop(changing_focus);

        while published.borrow().is_none() {
            assert!(context.iteration(false));
        }
        assert_eq!(*published.borrow(), Some(false));
    }

    #[test]
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    fn popup_moves_inward_near_work_area_edges() {
        assert_eq!(fit_menu_axis(400.0, 180.0, 0.0, 1_920.0), 400.0);
        assert_eq!(fit_menu_axis(1_910.0, 180.0, 0.0, 1_920.0), 1_730.0);
        assert_eq!(fit_menu_axis(-12.0, 180.0, -1_280.0, 1_280.0), -192.0);
        assert_eq!(fit_menu_axis(-1_300.0, 180.0, -1_280.0, 1_280.0), -1_280.0);
        assert_eq!(fit_menu_axis(60.0, 206.0, 32.0, 100.0), 32.0);
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn x11_popup_anchor_uses_gtk_logical_coordinates_at_high_dpi() {
        let anchor = menu_anchor(PhysicalPosition::new(-400, 1_400), 2.0, 110.5, 90.0);
        assert_eq!(anchor, LogicalPosition::new(-89.5, 790.0));
        assert_eq!(fit_menu_axis(anchor.x, 180.0, -1_280.0, 1_280.0), -269.5);
        assert_eq!(fit_menu_axis(anchor.y, 206.0, 32.0, 800.0), 584.0);
    }

    #[test]
    fn resized_pet_stays_inside_physical_work_area() {
        assert_eq!(clamp_window_axis(3_000, 672, 1_920, 1_600), 2_848);
        assert_eq!(clamp_window_axis(-2_600, 672, -2_560, 2_560), -2_560);
        assert_eq!(clamp_window_axis(500, 560, 48, 300), 48);
        assert_eq!(visible_axis(-2_620, 160, -2_560, 2_560), 100);
        assert_eq!(visible_axis(20, 280, 48, 1_032), 252);
    }
}
