use std::{
    collections::{HashMap, HashSet},
    io,
    os::unix::net::UnixStream,
    sync::{mpsc, Arc, Mutex},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use rustix::event::{poll, PollFd, PollFlags, Timespec};
use tauri::{AppHandle, Emitter, EventTarget};
use x11rb::{
    connection::Connection,
    protocol::{
        xinput::{
            ChangeReason, ConnectionExt, Device, DeviceClass, DeviceClassData, DeviceId, EventMask,
            HierarchyMask, KeyEventFlags, RawMotionEvent, ValuatorMode, XIEventMask,
        },
        Event,
    },
    rust_connection::RustConnection,
};

use super::PetAction;

const READY_INTERVAL: Duration = Duration::from_millis(33);
const MAX_TAPS_PER_READ: usize = 2;
const X11_EVENTS_PER_POLL: usize = 64;

pub struct PetInput {
    state: Arc<Mutex<InputState>>,
    worker: Mutex<Option<Worker>>,
}

struct Worker {
    thread: JoinHandle<()>,
    wake: UnixStream,
    finished: mpsc::Receiver<()>,
}

impl PetInput {
    pub fn start(app: AppHandle, enabled: bool) -> io::Result<Self> {
        let state = Arc::new(Mutex::new(InputState {
            enabled,
            ..InputState::default()
        }));
        let worker_state = Arc::clone(&state);
        let (wake, shutdown) = UnixStream::pair()?;
        let (done, finished) = mpsc::channel();
        let thread = thread::Builder::new()
            .name("pet-input".into())
            .spawn(move || {
                if let Err(error) = listen(&app, &worker_state, &shutdown) {
                    eprintln!("Linux X11 background input unavailable: {error}");
                    let mut state = worker_state.lock().unwrap();
                    if !state.stopped {
                        state.reset();
                        state.wake_reader(&app, true);
                    }
                }
                let _ = done.send(());
            })?;
        Ok(Self {
            state,
            worker: Mutex::new(Some(Worker {
                thread,
                wake,
                finished,
            })),
        })
    }

    pub fn set_enabled(&self, app: &AppHandle, enabled: bool) {
        let mut state = self.state.lock().unwrap();
        state.set_enabled(enabled);
        let _ = app.emit_to("main", "pet-input-enabled", enabled);
        state.wake_reader(app, true);
    }

    pub(super) fn take_actions(&self) -> Vec<PetAction> {
        self.state.lock().unwrap().take_actions()
    }

    pub fn stop(&self, app: &AppHandle) {
        let Some(Worker {
            thread,
            wake,
            finished,
        }) = self.worker.lock().unwrap().take()
        else {
            return;
        };
        {
            let mut state = self.state.lock().unwrap();
            state.stopped = true;
            state.reset();
            state.wake_reader(app, true);
        }
        drop(wake);
        // The socket wakes the event loop. Bound the wait even if the X server
        // stalls during connection setup or while answering an XI2 request.
        match finished.recv_timeout(Duration::from_millis(100)) {
            Err(mpsc::RecvTimeoutError::Timeout) => {
                eprintln!("timed out stopping the Linux X11 input listener");
            }
            _ => {
                if thread.join().is_err() {
                    eprintln!("Linux X11 input listener panicked");
                }
            }
        }
    }
}

fn listen(
    app: &AppHandle,
    state: &Mutex<InputState>,
    shutdown: &UnixStream,
) -> Result<(), Box<dyn std::error::Error>> {
    if std::env::var("XDG_SESSION_TYPE").as_deref() == Ok("wayland") {
        return Err(io::Error::other("an X11 session is required").into());
    }
    let (connection, screen) = RustConnection::connect(None)?;
    let version = connection.xinput_xi_query_version(2, 1)?.reply()?;
    if (version.major_version, version.minor_version) < (2, 1) {
        return Err(io::Error::other("XInput 2.1 or newer is required").into());
    }

    // Master devices receive one copy of each event from an attached physical device.
    // XI2 requires a separate XIAllDevices mask for hierarchy notifications.
    let masks = [
        EventMask {
            deviceid: Device::ALL_MASTER.into(),
            mask: vec![
                XIEventMask::RAW_KEY_PRESS
                    | XIEventMask::RAW_KEY_RELEASE
                    | XIEventMask::RAW_MOTION
                    | XIEventMask::RAW_BUTTON_PRESS
                    | XIEventMask::RAW_BUTTON_RELEASE
                    | XIEventMask::DEVICE_CHANGED,
            ],
        },
        EventMask {
            deviceid: Device::ALL.into(),
            mask: vec![XIEventMask::HIERARCHY],
        },
    ];
    let root = connection.setup().roots[screen].root;
    connection.xinput_xi_select_events(root, &masks)?.check()?;

    let mut axes: HashMap<DeviceId, MotionAxes> = connection
        .xinput_xi_query_device(Device::ALL)?
        .reply()?
        .infos
        .into_iter()
        .map(|device| (device.deviceid, MotionAxes::from_classes(&device.classes)))
        .collect();
    let mut descriptors = [
        PollFd::new(connection.stream(), PollFlags::IN),
        PollFd::new(shutdown, PollFlags::IN),
    ];
    loop {
        // A busy X connection must still give the wake deadline and shutdown
        // socket a turn. Do not block if x11rb may have buffered more events.
        let mut exhausted = false;
        for _ in 0..X11_EVENTS_PER_POLL {
            let Some(event) = connection.poll_for_event()? else {
                exhausted = true;
                break;
            };
            let mut state = state.lock().unwrap();
            if state.stopped {
                return Ok(());
            }
            handle_event(&event, &mut axes, &mut state);
        }
        let wait = {
            let mut state = state.lock().unwrap();
            if state.stopped {
                return Ok(());
            }
            state.wake_reader(app, false);
            state.wake_delay(Instant::now())
        };
        let timeout = if exhausted {
            wait
        } else {
            Some(Duration::ZERO)
        }
        .map(|wait| Timespec {
            tv_sec: 0,
            tv_nsec: wait.as_nanos() as _,
        });
        match poll(&mut descriptors, timeout.as_ref()) {
            Ok(_) | Err(rustix::io::Errno::INTR) => {}
            Err(error) => return Err(error.into()),
        }
        if !descriptors[1].revents().is_empty() {
            return Ok(());
        }
    }
}

fn handle_event(event: &Event, axes: &mut HashMap<DeviceId, MotionAxes>, state: &mut InputState) {
    match event {
        Event::XinputHierarchy(event) => {
            let removed = HierarchyMask::SLAVE_REMOVED | HierarchyMask::MASTER_REMOVED;
            for info in &event.infos {
                if u32::from(info.flags & removed) != 0 {
                    axes.remove(&info.deviceid);
                }
            }
            state.reset();
        }
        Event::XinputDeviceChanged(event) => {
            let source = event.sourceid;
            axes.insert(source, MotionAxes::from_classes(&event.classes));
            if event.reason == ChangeReason::DEVICE_CHANGE {
                state.reset();
            } else {
                state.absolute.remove(&source);
            }
        }
        _ if !state.enabled => {}
        Event::XinputRawKeyPress(event) => {
            let repeat = u32::from(event.flags & KeyEventFlags::KEY_REPEAT) != 0;
            state.queue_key(event.sourceid, event.detail, true, repeat);
        }
        Event::XinputRawKeyRelease(event) => {
            state.queue_key(event.sourceid, event.detail, false, false);
        }
        Event::XinputRawMotion(event) => {
            state.motion(event, axes.get(&event.sourceid));
        }
        // XI2 also reports legacy scroll as buttons 4 through 7.
        Event::XinputRawButtonPress(_) | Event::XinputRawButtonRelease(_) => {
            state.pending.mouse.push([0.0; 2], true);
        }
        _ => {}
    }
}

#[derive(Default)]
struct MotionAxes {
    absolute: [bool; 2],
    scroll: HashSet<usize>,
}

impl MotionAxes {
    fn from_classes(classes: &[DeviceClass]) -> Self {
        let mut axes = Self::default();
        for class in classes {
            match &class.data {
                DeviceClassData::Valuator(axis) if axis.number < 2 => {
                    axes.absolute[usize::from(axis.number)] = axis.mode == ValuatorMode::ABSOLUTE;
                }
                DeviceClassData::Scroll(axis) => {
                    axes.scroll.insert(usize::from(axis.number));
                }
                _ => {}
            }
        }
        axes
    }
}

#[derive(Default)]
struct InputState {
    enabled: bool,
    stopped: bool,
    pressed_keys: HashMap<u32, HashSet<DeviceId>>,
    pending: InputBatch,
    last_ready: Option<Instant>,
    absolute: HashMap<DeviceId, [Option<f64>; 2]>,
}

impl InputState {
    fn reset(&mut self) {
        self.pressed_keys.clear();
        self.pending = InputBatch {
            reset: true,
            notified: self.pending.notified,
            ..InputBatch::default()
        };
        self.absolute.clear();
    }

    fn set_enabled(&mut self, enabled: bool) -> bool {
        if self.enabled == enabled {
            return false;
        }
        self.enabled = enabled;
        self.reset();
        true
    }

    fn key(&mut self, source: DeviceId, keycode: u32, down: bool, repeat: bool) -> bool {
        if keycode > u32::from(u8::MAX) {
            return false;
        }
        if down {
            if repeat {
                return false;
            }
            let sources = self.pressed_keys.entry(keycode).or_default();
            let first = sources.is_empty();
            sources.insert(source);
            if !first {
                return false;
            }
        } else {
            let Some(sources) = self.pressed_keys.get_mut(&keycode) else {
                return false;
            };
            if !sources.remove(&source) || !sources.is_empty() {
                return false;
            }
            self.pressed_keys.remove(&keycode);
        }
        true
    }

    fn queue_key(&mut self, source: DeviceId, keycode: u32, down: bool, repeat: bool) {
        if !self.key(source, keycode, down, repeat) {
            return;
        }
        if let Some(code) = dom_code(keycode) {
            self.pending.push_key(code, down);
        } else if down {
            self.pending.mouse.push([0.0; 2], true);
        }
    }

    fn wake_delay(&self, now: Instant) -> Option<Duration> {
        if self.pending.notified || !self.pending.has_actions() {
            return None;
        }
        Some(self.last_ready.map_or(Duration::ZERO, |last| {
            READY_INTERVAL.saturating_sub(now.saturating_duration_since(last))
        }))
    }

    fn notify(&mut self, now: Instant, immediate: bool, emit: impl FnOnce() -> bool) {
        if self
            .wake_delay(now)
            .is_some_and(|delay| immediate || delay.is_zero())
        {
            self.last_ready = Some(now);
            self.pending.notified = emit();
        }
    }

    fn wake_reader(&mut self, app: &AppHandle, immediate: bool) {
        self.notify(Instant::now(), immediate, || {
            app.emit_to(
                EventTarget::window("main"),
                "pet-input",
                PetAction::InputReady,
            )
            .is_ok()
        });
    }

    fn take_actions(&mut self) -> Vec<PetAction> {
        // Disarm under the same lock used by the producer, so the next
        // input wakes WebKit even if it arrives while this reply is in flight.
        let pending = std::mem::take(&mut self.pending);
        let mut actions = Vec::with_capacity(3);
        if pending.reset {
            actions.push(PetAction::Reset);
        }
        // Also send the snapshot on an explicit read with no new edges. An
        // IPC reply that was dropped or invalidated may have contained a release.
        let mut pressed: Vec<_> = self
            .pressed_keys
            .keys()
            .filter_map(|&code| dom_code(code))
            .collect();
        pressed.sort_unstable();
        pressed.dedup();
        actions.push(PetAction::KeyState {
            pressed,
            taps: pending.taps,
            edges: pending.key_edges,
        });
        actions.extend(pending.mouse.into_action());
        actions
    }

    fn motion(&mut self, event: &RawMotionEvent, axes: Option<&MotionAxes>) {
        let mut delta = [0.0; 2];
        let mut scrolled = false;
        for (axis, value) in set_bits(&event.valuator_mask).zip(&event.axisvalues_raw) {
            if axes.is_some_and(|axes| axes.scroll.contains(&axis)) {
                scrolled = true;
            } else if axis < 2 {
                let value = f64::from(value.integral) + f64::from(value.frac) / 4_294_967_296.0;
                delta[axis] = if axes.is_some_and(|axes| axes.absolute[axis]) {
                    let previous = &mut self.absolute.entry(event.sourceid).or_default()[axis];
                    previous
                        .replace(value)
                        .map_or(0.0, |previous| value - previous)
                } else {
                    value
                };
            }
        }
        self.pending.mouse.push(delta, scrolled);
    }
}

fn set_bits(mask: &[u32]) -> impl Iterator<Item = usize> + '_ {
    mask.iter().enumerate().flat_map(|(word, &bits)| {
        let mut bits = bits;
        std::iter::from_fn(move || {
            if bits == 0 {
                return None;
            }
            let bit = bits.trailing_zeros();
            bits &= bits - 1;
            Some(word * u32::BITS as usize + bit as usize)
        })
    })
}

#[derive(Default)]
struct InputBatch {
    key_edges: u32,
    taps: Vec<&'static str>,
    mouse: MouseBatch,
    reset: bool,
    notified: bool,
}

impl InputBatch {
    fn push_key(&mut self, code: &'static str, down: bool) {
        self.key_edges = self.key_edges.saturating_add(1);
        if !down {
            return;
        }
        if let Some(index) = self.taps.iter().position(|&tap| tap == code) {
            self.taps.remove(index);
        } else if self.taps.len() == MAX_TAPS_PER_READ {
            self.taps.remove(0);
        }
        self.taps.push(code);
    }

    fn has_actions(&self) -> bool {
        self.reset || self.key_edges > 0 || self.mouse.activity
    }
}

#[derive(Default)]
struct MouseBatch {
    delta: [f64; 2],
    moved: bool,
    activity: bool,
}

impl MouseBatch {
    fn push(&mut self, [dx, dy]: [f64; 2], activity: bool) {
        let moved = dx != 0.0 || dy != 0.0;
        if !moved && !activity {
            return;
        }
        self.moved |= moved;
        self.activity = true;
        self.delta[0] += dx;
        self.delta[1] += dy;
    }

    fn into_action(self) -> Option<PetAction> {
        if self.moved {
            let [dx, dy] = self.delta;
            Some(PetAction::Mouse { dx, dy })
        } else if self.activity {
            Some(PetAction::Activity)
        } else {
            None
        }
    }
}

fn dom_code(x11_keycode: u32) -> Option<&'static str> {
    if x11_keycode > u32::from(u8::MAX) {
        return None;
    }
    // Xorg's evdev keymap adds 8 to Linux's physical key codes.
    Some(match x11_keycode.checked_sub(8)? {
        1 => "Escape",
        2 => "Digit1",
        3 => "Digit2",
        4 => "Digit3",
        5 => "Digit4",
        6 => "Digit5",
        7 => "Digit6",
        8 => "Digit7",
        9 => "Digit8",
        10 => "Digit9",
        11 => "Digit0",
        12 => "Minus",
        13 => "Equal",
        14 => "Backspace",
        15 => "Tab",
        16 => "KeyQ",
        17 => "KeyW",
        18 => "KeyE",
        19 => "KeyR",
        20 => "KeyT",
        21 => "KeyY",
        22 => "KeyU",
        23 => "KeyI",
        24 => "KeyO",
        25 => "KeyP",
        26 => "BracketLeft",
        27 => "BracketRight",
        28 => "Enter",
        29 => "ControlLeft",
        30 => "KeyA",
        31 => "KeyS",
        32 => "KeyD",
        33 => "KeyF",
        34 => "KeyG",
        35 => "KeyH",
        36 => "KeyJ",
        37 => "KeyK",
        38 => "KeyL",
        39 => "Semicolon",
        40 => "Quote",
        41 => "Backquote",
        42 => "ShiftLeft",
        43 => "Backslash",
        44 => "KeyZ",
        45 => "KeyX",
        46 => "KeyC",
        47 => "KeyV",
        48 => "KeyB",
        49 => "KeyN",
        50 => "KeyM",
        51 => "Comma",
        52 => "Period",
        53 => "Slash",
        54 => "ShiftRight",
        55 => "NumpadMultiply",
        56 => "AltLeft",
        57 => "Space",
        58 => "CapsLock",
        59 => "F1",
        60 => "F2",
        61 => "F3",
        62 => "F4",
        63 => "F5",
        64 => "F6",
        65 => "F7",
        66 => "F8",
        67 => "F9",
        68 => "F10",
        69 => "NumLock",
        70 => "ScrollLock",
        71 => "Numpad7",
        72 => "Numpad8",
        73 => "Numpad9",
        74 => "NumpadSubtract",
        75 => "Numpad4",
        76 => "Numpad5",
        77 => "Numpad6",
        78 => "NumpadAdd",
        79 => "Numpad1",
        80 => "Numpad2",
        81 => "Numpad3",
        82 => "Numpad0",
        83 => "NumpadDecimal",
        85 => "Lang5",
        86 => "IntlBackslash",
        87 => "F11",
        88 => "F12",
        89 => "IntlRo",
        90 => "Lang3",
        91 => "Lang4",
        92 => "Convert",
        93 => "KanaMode",
        94 => "NonConvert",
        95 | 121 => "NumpadComma",
        96 => "NumpadEnter",
        97 => "ControlRight",
        98 => "NumpadDivide",
        99 => "PrintScreen",
        100 => "AltRight",
        102 => "Home",
        103 => "ArrowUp",
        104 => "PageUp",
        105 => "ArrowLeft",
        106 => "ArrowRight",
        107 => "End",
        108 => "ArrowDown",
        109 => "PageDown",
        110 => "Insert",
        111 => "Delete",
        113 => "AudioVolumeMute",
        114 => "AudioVolumeDown",
        115 => "AudioVolumeUp",
        117 => "NumpadEqual",
        119 => "Pause",
        122 => "Lang1",
        123 => "Lang2",
        124 => "IntlYen",
        125 => "MetaLeft",
        126 => "MetaRight",
        127 | 139 => "ContextMenu",
        158 => "BrowserBack",
        159 => "BrowserForward",
        163 => "MediaTrackNext",
        164 => "MediaPlayPause",
        165 => "MediaTrackPrevious",
        166 => "MediaStop",
        179 => "NumpadParenLeft",
        180 => "NumpadParenRight",
        183 => "F13",
        184 => "F14",
        185 => "F15",
        186 => "F16",
        187 => "F17",
        188 => "F18",
        189 => "F19",
        190 => "F20",
        191 => "F21",
        192 => "F22",
        193 => "F23",
        194 => "F24",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use x11rb::protocol::xinput::Fp3232;

    #[test]
    fn maps_evdev_keyboard_rows_to_dom_codes() {
        for (first, row) in [(24, "QWERTYUIOP"), (38, "ASDFGHJKL"), (52, "ZXCVBNM")] {
            for (offset, letter) in row.chars().enumerate() {
                assert_eq!(
                    dom_code(first + offset as u32).unwrap(),
                    format!("Key{letter}")
                );
            }
        }
        for (offset, digit) in "1234567890".chars().enumerate() {
            assert_eq!(
                dom_code(10 + offset as u32).unwrap(),
                format!("Digit{digit}")
            );
        }
        for (first, range) in [(67, 1..=10), (95, 11..=12), (191, 13..=24)] {
            for (offset, number) in range.enumerate() {
                assert_eq!(
                    dom_code(first + offset as u32).unwrap(),
                    format!("F{number}")
                );
            }
        }
    }

    #[test]
    fn maps_modifiers_navigation_punctuation_and_numpad() {
        for (keycode, code) in [
            (9, "Escape"),
            (22, "Backspace"),
            (23, "Tab"),
            (34, "BracketLeft"),
            (36, "Enter"),
            (37, "ControlLeft"),
            (47, "Semicolon"),
            (49, "Backquote"),
            (50, "ShiftLeft"),
            (51, "Backslash"),
            (59, "Comma"),
            (61, "Slash"),
            (62, "ShiftRight"),
            (64, "AltLeft"),
            (65, "Space"),
            (66, "CapsLock"),
            (77, "NumLock"),
            (79, "Numpad7"),
            (82, "NumpadSubtract"),
            (86, "NumpadAdd"),
            (90, "Numpad0"),
            (91, "NumpadDecimal"),
            (94, "IntlBackslash"),
            (104, "NumpadEnter"),
            (105, "ControlRight"),
            (106, "NumpadDivide"),
            (107, "PrintScreen"),
            (108, "AltRight"),
            (110, "Home"),
            (111, "ArrowUp"),
            (112, "PageUp"),
            (113, "ArrowLeft"),
            (114, "ArrowRight"),
            (115, "End"),
            (116, "ArrowDown"),
            (117, "PageDown"),
            (118, "Insert"),
            (119, "Delete"),
            (133, "MetaLeft"),
            (134, "MetaRight"),
            (135, "ContextMenu"),
        ] {
            assert_eq!(dom_code(keycode), Some(code), "X11 keycode {keycode}");
        }
        for unknown in [0, 7, 8, 255, 256, u32::MAX] {
            assert_eq!(dom_code(unknown), None);
        }
    }

    #[test]
    fn key_repeat_is_suppressed_and_same_key_can_be_held_by_two_devices() {
        let mut state = InputState::default();
        assert!(!state.key(1, 38, true, true));
        assert!(state.key(1, 38, true, false));
        assert!(!state.key(1, 38, true, false));
        assert!(!state.key(1, 38, true, true));
        assert!(!state.key(2, 38, true, false));
        assert!(!state.key(1, 38, false, false));
        assert!(state.key(2, 38, false, false));
        assert!(!state.key(2, 38, false, false));
        state.queue_key(2, 255, true, false);
        state.queue_key(2, 255, false, false);
        assert!(matches!(
            state.take_actions().last(),
            Some(PetAction::Activity)
        ));
    }

    #[test]
    fn gating_and_reset_drop_held_keys_and_pending_motion() {
        let mut state = InputState::default();
        assert!(state.set_enabled(true));
        assert!(matches!(
            state.take_actions().as_slice(),
            [PetAction::Reset, PetAction::KeyState { pressed, edges: 0, .. }] if pressed.is_empty()
        ));
        state.queue_key(1, 38, true, false);
        state.pending.mouse.push([3.0, 2.0], false);
        state.notify(Instant::now(), false, || true);
        state.absolute.insert(1, [Some(10.0), None]);
        assert!(!state.set_enabled(true));
        assert!(state.set_enabled(false));
        assert!(state.absolute.is_empty());
        assert!(state.pending.notified);
        assert!(matches!(
            state.take_actions().as_slice(),
            [PetAction::Reset, PetAction::KeyState { pressed, edges: 0, .. }] if pressed.is_empty()
        ));
        assert!(state.set_enabled(true));
        state.queue_key(1, 38, false, false);
        state.queue_key(1, 38, true, true);
        state.queue_key(1, 38, true, false);
        assert_eq!(
            serde_json::to_value(state.take_actions()).unwrap(),
            serde_json::json!([
                {"kind": "reset"},
                {"kind": "keyState", "pressed": ["KeyA"], "taps": ["KeyA"], "edges": 1}
            ])
        );
        state.reset();
        assert!(!state.key(1, 38, false, false));
    }

    #[test]
    fn closing_shutdown_socket_wakes_idle_poll() {
        let (wake, shutdown) = UnixStream::pair().unwrap();
        let mut descriptors = [PollFd::new(&shutdown, PollFlags::IN)];
        let timeout = Timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        assert_eq!(poll(&mut descriptors, Some(&timeout)).unwrap(), 0);
        drop(wake);
        assert_eq!(poll(&mut descriptors, Some(&timeout)).unwrap(), 1);
        assert!(!descriptors[0].revents().is_empty());
    }

    #[test]
    fn motion_and_short_taps_share_one_wake_until_the_webview_reads_them() {
        let mut state = InputState::default();
        let now = Instant::now();
        state.pending.mouse.push([0.0, 0.0], false);
        state.notify(now, false, || panic!("empty batches must not notify"));
        state.pending.mouse.push([1.0, -2.0], false);
        state.notify(now, false, || true);
        for _ in 0..8_000 {
            state.pending.mouse.push([0.5, -0.25], true);
            state.notify(now + READY_INTERVAL, false, || {
                panic!("producer already notified")
            });
        }
        state.queue_key(1, 38, true, false);
        state.queue_key(1, 39, true, false);
        state.queue_key(1, 38, false, false);
        state.queue_key(1, 39, false, false);
        assert_eq!(
            serde_json::to_value(state.take_actions()).unwrap(),
            serde_json::json!([
                {"kind": "keyState", "pressed": [], "taps": ["KeyA", "KeyS"], "edges": 4},
                {"kind": "mouse", "dx": 4001.0, "dy": -2002.0}
            ])
        );

        state.pending.mouse.push([4.0, -0.5], false);
        state.pending.mouse.push([-1.0, 3.0], false);
        assert_eq!(state.wake_delay(now), Some(READY_INTERVAL));
        state.notify(now + READY_INTERVAL, false, || true);
        assert!(state.pending.notified);
        assert!(matches!(
            state.take_actions().last(),
            Some(PetAction::Mouse { dx: 3.0, dy: 2.5 })
        ));
        assert_eq!(state.wake_delay(now + READY_INTERVAL), None);
        state.pending.mouse.push([0.0, 0.0], true);
        state.pending.mouse.push([0.0, 0.0], true);
        assert!(matches!(
            state.take_actions().last(),
            Some(PetAction::Activity)
        ));
    }

    #[test]
    fn stalled_reader_still_gets_recent_taps_and_exact_held_keys() {
        let mut state = InputState::default();
        state.queue_key(1, 38, true, false);
        assert_eq!(
            serde_json::to_value(state.take_actions()).unwrap(),
            serde_json::json!([{"kind": "keyState", "pressed": ["KeyA"], "taps": ["KeyA"], "edges": 1}])
        );
        state.queue_key(1, 38, false, false);
        for _ in 0..8_000 {
            state.queue_key(1, 39, true, false);
            state.queue_key(1, 39, false, false);
            assert_eq!(state.pending.taps, ["KeyS"]);
        }
        state.queue_key(1, 40, true, false);
        state.queue_key(2, 40, true, false);
        state.queue_key(1, 40, false, false);
        assert_eq!(
            serde_json::to_value(state.take_actions()).unwrap(),
            serde_json::json!([{"kind": "keyState", "pressed": ["KeyD"], "taps": ["KeyS", "KeyD"], "edges": 16002}])
        );
        state.queue_key(2, 40, false, false);
        let lost_reply = state.take_actions();
        assert!(matches!(
            lost_reply.as_slice(),
            [PetAction::KeyState { pressed, edges: 1, .. }] if pressed.is_empty()
        ));
        assert!(matches!(
            state.take_actions().as_slice(),
            [PetAction::KeyState { pressed, edges: 0, .. }] if pressed.is_empty()
        ));
    }

    #[test]
    fn sustained_250_edges_per_second_rate_limits_wakes_and_delivers_the_quiet_release() {
        let mut state = InputState::default();
        let start = Instant::now();
        let mut wakes = 0;
        let mut actual_edges = 0;
        state.queue_key(2, 38, true, false);
        for ms in 0..1_000 {
            if ms % 4 == 0 {
                state.queue_key(1, 39, ms % 8 == 0, false);
            }
            state.notify(start + Duration::from_millis(ms), false, || {
                wakes += 1;
                true
            });
            if !state.pending.notified {
                continue;
            }
            let actions = state.take_actions();
            let [PetAction::KeyState {
                pressed,
                taps,
                edges,
            }] = actions.as_slice()
            else {
                panic!("expected one key snapshot");
            };
            assert!(pressed.contains(&"KeyA"));
            assert!(taps.len() <= MAX_TAPS_PER_READ);
            actual_edges += edges;
        }
        assert_eq!(wakes, 31);
        assert_eq!(actual_edges, 249);

        let last_input = start + Duration::from_millis(1_000);
        state.queue_key(2, 38, false, false);
        let wait = state
            .wake_delay(last_input)
            .expect("release needs a timed wake");
        assert!(wait > Duration::ZERO);
        state.notify(last_input + wait, false, || true);
        assert!(state.pending.notified);
        assert!(matches!(
            state.take_actions().as_slice(),
            [PetAction::KeyState { pressed, edges: 3, .. }] if pressed.is_empty()
        ));
        assert_eq!(state.wake_delay(last_input + wait), None);
    }

    #[test]
    fn a_failed_wake_can_be_retried_without_dropping_opposing_motion() {
        let mut state = InputState::default();
        let now = Instant::now();
        state.pending.mouse.push([8.0, -4.0], false);
        state.notify(now, false, || false);
        assert!(!state.pending.notified);
        state.pending.mouse.push([-8.0, 4.0], false);
        assert_eq!(state.wake_delay(now), Some(READY_INTERVAL));
        state.notify(now + READY_INTERVAL, false, || true);
        assert!(state.pending.notified);
        assert!(matches!(
            state.take_actions().last(),
            Some(PetAction::Mouse { dx: 0.0, dy: 0.0 })
        ));
    }

    #[test]
    fn smooth_scroll_and_sparse_motion_valuators_are_decoded_separately() {
        let mut state = InputState::default();
        let axes = MotionAxes {
            absolute: [false, true],
            scroll: HashSet::from([37]),
        };
        let mut motion = RawMotionEvent {
            response_type: 0,
            extension: 0,
            sequence: 0,
            length: 0,
            event_type: 0,
            deviceid: 2,
            sourceid: 6,
            time: 0,
            detail: 0,
            flags: 0u8.into(),
            valuator_mask: vec![0b10, 1 << 5],
            axisvalues: vec![],
            axisvalues_raw: vec![
                Fp3232 {
                    integral: 20,
                    frac: 0,
                },
                Fp3232 {
                    integral: -1,
                    frac: 0x8000_0000,
                },
            ],
        };
        state.motion(&motion, Some(&axes));
        assert!(matches!(
            state.take_actions().last(),
            Some(PetAction::Activity)
        ));

        motion.valuator_mask = vec![0b11];
        motion.axisvalues_raw = vec![
            Fp3232 {
                integral: -2,
                frac: 0x8000_0000,
            },
            Fp3232 {
                integral: 23,
                frac: 0,
            },
        ];
        state.motion(&motion, Some(&axes));
        assert!(matches!(
            state.take_actions().last(),
            Some(PetAction::Mouse { dx: -1.5, dy: 3.0 })
        ));
    }
}
