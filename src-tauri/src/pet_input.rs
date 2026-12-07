use serde::Serialize;
#[cfg(any(windows, target_os = "macos"))]
use tauri::{AppHandle, Emitter, EventTarget};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub use self::linux::PetInput;
#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use self::windows::PetInput;

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum PetAction {
    #[cfg(target_os = "macos")]
    Key {
        code: String,
        down: bool,
    },
    #[cfg(windows)]
    BackgroundKey {
        code: String,
        down: bool,
    },
    Mouse {
        dx: f64,
        dy: f64,
    },
    #[cfg(target_os = "linux")]
    InputReady,
    #[cfg(target_os = "linux")]
    KeyState {
        pressed: Vec<&'static str>,
        taps: Vec<&'static str>,
        edges: u32,
    },
    Activity,
    Reset,
}

#[cfg(any(windows, target_os = "macos"))]
impl PetAction {
    fn emit(&self, app: &AppHandle) {
        let _ = app.emit_to(EventTarget::window("main"), "pet-input", self);
    }
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn take_x11_pet_input(window: tauri::WebviewWindow) -> Vec<PetAction> {
    use tauri::Manager;

    if window.label() != "main" {
        return Vec::new();
    }
    window
        .try_state::<PetInput>()
        .map_or_else(Vec::new, |input| input.take_actions())
}
