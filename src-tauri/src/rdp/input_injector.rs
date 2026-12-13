use crate::rdp::monitors::{
    get_virtual_desktop_rect, get_window_rect, list_monitors, map_normalized_to_virtual_absolute,
    MonitorRect,
};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RdpPermissions {
    pub allow_mouse: bool,
    pub allow_keyboard: bool,
    pub allow_clipboard: bool,
}

impl Default for RdpPermissions {
    fn default() -> Self {
        Self {
            allow_mouse: true,
            allow_keyboard: true,
            allow_clipboard: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RdpGuardStatus {
    pub active: bool,
    pub controller_peer_id: Option<String>,
    pub controller_name: Option<String>,
    pub monitor_id: Option<String>,
    pub permissions: RdpPermissions,
    #[serde(default)]
    pub host_is_admin: bool,
    #[serde(default)]
    pub uipi_blocked: bool,
    #[serde(default)]
    pub uipi_window_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RdpInjectResult {
    pub uipi_blocked: bool,
    pub uipi_window_title: Option<String>,
    pub host_is_admin: bool,
}

/// Short-lived one-time resume ticket persisted across a Host UAC Admin relaunch
/// so an active RDP session automatically reconnects, auto-admits, re-shares, and re-grants control.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RdpResumeTicket {
    pub resume_token: String,
    pub room_id: String,
    pub signaling_strategy: String,
    pub controller_name: String,
    pub monitor_id: Option<String>,
    pub permissions: RdpPermissions,
    pub include_audio: bool,
    pub share_target_kind: String,
    pub share_monitor_id: Option<String>,
    pub share_hwnd: Option<isize>,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
}

fn resume_ticket_path() -> std::path::PathBuf {
    let base = dirs::config_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    base.join("HYPO").join("rdp_resume.json")
}

pub fn save_resume_ticket(ticket: &RdpResumeTicket) -> Result<(), String> {
    let path = resume_ticket_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("RDP devam klasörü oluşturulamadı: {e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_string(ticket)
        .map_err(|e| format!("RDP devam bileti serileştirilemedi: {e}"))?;
    std::fs::write(&tmp, json).map_err(|e| format!("RDP devam bileti yazılamadı: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("RDP devam bileti kaydedilemedi: {e}"))?;
    Ok(())
}

pub fn consume_resume_ticket() -> Option<RdpResumeTicket> {
    let path = resume_ticket_path();
    let raw = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    let ticket: RdpResumeTicket = serde_json::from_str(&raw).ok()?;
    let now = now_epoch_ms();
    if ticket.resume_token.trim().is_empty() || ticket.expires_at_ms < now {
        return None;
    }
    Some(ticket)
}

fn cached_host_is_admin() -> bool {
    static IS_ADMIN: OnceLock<bool> = OnceLock::new();
    *IS_ADMIN.get_or_init(crate::vnet::is_running_as_admin)
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub struct RdpSessionGuard {
    active_peer_id: RwLock<Option<String>>,
    active_peer_name: RwLock<Option<String>>,
    monitor_id: RwLock<Option<String>>,
    target_monitor: RwLock<Option<MonitorRect>>,
    monitors_map: RwLock<HashMap<String, MonitorRect>>,
    held_buttons: Mutex<HashSet<String>>,
    held_keys: Mutex<HashSet<String>>,
    allow_mouse: AtomicBool,
    allow_keyboard: AtomicBool,
    allow_clipboard: AtomicBool,
    ctrl_held: AtomicBool,
    alt_held: AtomicBool,
    uipi_blocked: AtomicBool,
    uipi_window_title: RwLock<Option<String>>,
    last_uipi_check_ms: AtomicU64,
}

impl Default for RdpSessionGuard {
    fn default() -> Self {
        Self {
            active_peer_id: RwLock::new(None),
            active_peer_name: RwLock::new(None),
            monitor_id: RwLock::new(None),
            target_monitor: RwLock::new(None),
            monitors_map: RwLock::new(HashMap::new()),
            held_buttons: Mutex::new(HashSet::new()),
            held_keys: Mutex::new(HashSet::new()),
            allow_mouse: AtomicBool::new(false),
            allow_keyboard: AtomicBool::new(false),
            allow_clipboard: AtomicBool::new(false),
            ctrl_held: AtomicBool::new(false),
            alt_held: AtomicBool::new(false),
            uipi_blocked: AtomicBool::new(false),
            uipi_window_title: RwLock::new(None),
            last_uipi_check_ms: AtomicU64::new(0),
        }
    }
}

impl RdpSessionGuard {
    pub fn grant(
        &self,
        peer_id: String,
        peer_name: String,
        monitor_id: Option<String>,
        perms: RdpPermissions,
    ) -> RdpGuardStatus {
        let monitors = list_monitors();
        let mut mon_map = HashMap::with_capacity(monitors.len());
        for m in &monitors {
            mon_map.insert(m.id.clone(), m.rect.clone());
        }

        let (chosen_id, chosen_rect) = if monitor_id.as_deref() == Some("all") {
            let vd = get_virtual_desktop_rect();
            (
                Some("all".to_string()),
                Some(MonitorRect {
                    left: vd.left,
                    top: vd.top,
                    width: vd.width,
                    height: vd.height,
                }),
            )
        } else if let Some(hwnd) = monitor_id
            .as_deref()
            .and_then(|id| id.strip_prefix("win:"))
            .and_then(|s| s.parse::<isize>().ok())
        {
            (monitor_id.clone(), get_window_rect(hwnd))
        } else {
            let chosen = monitor_id
                .as_deref()
                .and_then(|id| monitors.iter().find(|m| m.id == id))
                .or_else(|| monitors.iter().find(|m| m.is_primary))
                .or_else(|| monitors.first())
                .cloned();
            (chosen.as_ref().map(|m| m.id.clone()), chosen.map(|m| m.rect))
        };

        // Ensure any leftover held buttons/keys from a previous session are cleanly released first
        self.release_held_inputs();

        *self.monitors_map.write() = mon_map;
        *self.active_peer_id.write() = Some(peer_id);
        *self.active_peer_name.write() = Some(peer_name);
        *self.monitor_id.write() = chosen_id;
        *self.target_monitor.write() = chosen_rect;
        self.allow_mouse.store(perms.allow_mouse, Ordering::SeqCst);
        self.allow_keyboard
            .store(perms.allow_keyboard, Ordering::SeqCst);
        self.allow_clipboard
            .store(perms.allow_clipboard, Ordering::SeqCst);
        self.ctrl_held.store(false, Ordering::SeqCst);
        self.alt_held.store(false, Ordering::SeqCst);
        self.refresh_uipi_status(None, true);

        self.status()
    }

    #[cfg(test)]
    pub fn set_test_monitors(&self, map: HashMap<String, MonitorRect>) {
        *self.monitors_map.write() = map;
    }

    /// Releases every currently tracked remote mouse button and key so a dropped packet,
    /// focus change, or disconnect can NEVER leave Windows stuck with a held button/modifier!
    pub fn release_held_inputs(&self) {
        let buttons: Vec<String> = self.held_buttons.lock().drain().collect();
        let keys: Vec<String> = self.held_keys.lock().drain().collect();
        self.ctrl_held.store(false, Ordering::SeqCst);
        self.alt_held.store(false, Ordering::SeqCst);
        if !buttons.is_empty() || !keys.is_empty() {
            send_platform_release_inputs(&buttons, &keys);
        }
    }

    /// Detects whether Windows UIPI (User Interface Privilege Isolation) is currently blocking
    /// `SendInput` because a non-admin HYPO process is targeting an elevated `[Administrator]` window.
    pub fn refresh_uipi_status(&self, point_px: Option<(i32, i32)>, force: bool) -> (bool, Option<String>) {
        if cached_host_is_admin() {
            if self.uipi_blocked.swap(false, Ordering::Relaxed) {
                *self.uipi_window_title.write() = None;
            }
            return (false, None);
        }
        let now = now_epoch_ms();
        if !force {
            let prev = self.last_uipi_check_ms.load(Ordering::Relaxed);
            if now.saturating_sub(prev) < 350 {
                return (
                    self.uipi_blocked.load(Ordering::Relaxed),
                    self.uipi_window_title.read().clone(),
                );
            }
        }
        self.last_uipi_check_ms.store(now, Ordering::Relaxed);
        let blocked_title = detect_uipi_blocked_window(point_px);
        let is_blocked = blocked_title.is_some();
        self.uipi_blocked.store(is_blocked, Ordering::Relaxed);
        *self.uipi_window_title.write() = blocked_title.clone();
        (is_blocked, blocked_title)
    }

    /// Resolves the exact physical MonitorRect (or live Window rect) for an incoming pointer event.
    /// Auto-refreshes cached monitor topology if an unknown `monitor_id` arrives (e.g. after monitor wake/hotplug).
    pub fn resolve_monitor_rect(&self, requested_id: Option<&str>) -> Option<MonitorRect> {
        if let Some(id) = requested_id {
            if let Some(hwnd_str) = id.strip_prefix("win:") {
                if let Ok(hwnd) = hwnd_str.parse::<isize>() {
                    if let Some(r) = get_window_rect(hwnd) {
                        return Some(r);
                    }
                }
            }
            if id != "all" {
                if let Some(rect) = self.monitors_map.read().get(id).cloned() {
                    return Some(rect);
                }
                // Self-healing refresh if monitor layout changed mid-session
                let fresh = list_monitors();
                let mut found = None;
                let mut next_map = HashMap::with_capacity(fresh.len());
                for m in fresh {
                    if m.id == id {
                        found = Some(m.rect.clone());
                    }
                    next_map.insert(m.id, m.rect);
                }
                *self.monitors_map.write() = next_map;
                if let Some(rect) = found {
                    return Some(rect);
                }
            }
        }
        self.target_monitor.read().clone()
    }

    /// Immediately revokes any active remote control session (also called directly
    /// from the native Win32 RawInput thread on Ctrl+Alt+Esc kill-switch).
    pub fn revoke_all(&self) -> RdpGuardStatus {
        self.release_held_inputs();
        *self.active_peer_id.write() = None;
        *self.active_peer_name.write() = None;
        *self.monitor_id.write() = None;
        *self.target_monitor.write() = None;
        self.monitors_map.write().clear();
        self.allow_mouse.store(false, Ordering::SeqCst);
        self.allow_keyboard.store(false, Ordering::SeqCst);
        self.allow_clipboard.store(false, Ordering::SeqCst);
        self.ctrl_held.store(false, Ordering::SeqCst);
        self.alt_held.store(false, Ordering::SeqCst);
        self.uipi_blocked.store(false, Ordering::Relaxed);
        *self.uipi_window_title.write() = None;
        self.status()
    }

    pub fn is_authorized_peer(&self, peer_id: &str) -> bool {
        self.active_peer_id
            .read()
            .as_deref()
            .map(|p| p == peer_id)
            .unwrap_or(false)
    }

    pub fn is_active(&self) -> bool {
        self.active_peer_id.read().is_some()
    }

    pub fn status(&self) -> RdpGuardStatus {
        let peer = self.active_peer_id.read().clone();
        RdpGuardStatus {
            active: peer.is_some(),
            controller_peer_id: peer,
            controller_name: self.active_peer_name.read().clone(),
            monitor_id: self.monitor_id.read().clone(),
            permissions: RdpPermissions {
                allow_mouse: self.allow_mouse.load(Ordering::SeqCst),
                allow_keyboard: self.allow_keyboard.load(Ordering::SeqCst),
                allow_clipboard: self.allow_clipboard.load(Ordering::SeqCst),
            },
            host_is_admin: cached_host_is_admin(),
            uipi_blocked: self.uipi_blocked.load(Ordering::Relaxed),
            uipi_window_title: self.uipi_window_title.read().clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RdpInputEvent {
    MouseMove {
        nx: f64,
        ny: f64,
        #[serde(default)]
        monitor_id: Option<String>,
    },
    MouseDown {
        button: String,
        nx: f64,
        ny: f64,
        #[serde(default)]
        monitor_id: Option<String>,
    },
    MouseUp {
        button: String,
        nx: f64,
        ny: f64,
        #[serde(default)]
        monitor_id: Option<String>,
    },
    MouseWheel {
        dx: f64,
        dy: f64,
    },
    KeyDown {
        code: String,
    },
    KeyUp {
        code: String,
    },
    /// Atomically releases all currently held mouse buttons & keyboard keys (e.g. viewer blur/cancel).
    ReleaseAll,
}

/// Maps standard W3C KeyboardEvent.code to PC-AT Set-1 hardware scancode + extended flag.
/// Using hardware scancodes ensures Turkish Q/F and other layouts behave consistently.
pub fn js_code_to_scancode(code: &str) -> Option<(u16, bool)> {
    let pair = match code {
        "Escape" => (0x01, false),
        "Digit1" => (0x02, false),
        "Digit2" => (0x03, false),
        "Digit3" => (0x04, false),
        "Digit4" => (0x05, false),
        "Digit5" => (0x06, false),
        "Digit6" => (0x07, false),
        "Digit7" => (0x08, false),
        "Digit8" => (0x09, false),
        "Digit9" => (0x0A, false),
        "Digit0" => (0x0B, false),
        "Minus" => (0x0C, false),
        "Equal" => (0x0D, false),
        "Backspace" => (0x0E, false),
        "Tab" => (0x0F, false),
        "KeyQ" => (0x10, false),
        "KeyW" => (0x11, false),
        "KeyE" => (0x12, false),
        "KeyR" => (0x13, false),
        "KeyT" => (0x14, false),
        "KeyY" => (0x15, false),
        "KeyU" => (0x16, false),
        "KeyI" => (0x17, false),
        "KeyO" => (0x18, false),
        "KeyP" => (0x19, false),
        "BracketLeft" => (0x1A, false),
        "BracketRight" => (0x1B, false),
        "Enter" => (0x1C, false),
        "ControlLeft" => (0x1D, false),
        "KeyA" => (0x1E, false),
        "KeyS" => (0x1F, false),
        "KeyD" => (0x20, false),
        "KeyF" => (0x21, false),
        "KeyG" => (0x22, false),
        "KeyH" => (0x23, false),
        "KeyJ" => (0x24, false),
        "KeyK" => (0x25, false),
        "KeyL" => (0x26, false),
        "Semicolon" => (0x27, false),
        "Quote" => (0x28, false),
        "Backquote" => (0x29, false),
        "ShiftLeft" => (0x2A, false),
        "Backslash" => (0x2B, false),
        "KeyZ" => (0x2C, false),
        "KeyX" => (0x2D, false),
        "KeyC" => (0x2E, false),
        "KeyV" => (0x2F, false),
        "KeyB" => (0x30, false),
        "KeyN" => (0x31, false),
        "KeyM" => (0x32, false),
        "Comma" => (0x33, false),
        "Period" => (0x34, false),
        "Slash" => (0x35, false),
        "ShiftRight" => (0x36, false),
        "NumpadMultiply" => (0x37, false),
        "AltLeft" => (0x38, false),
        "Space" => (0x39, false),
        "CapsLock" => (0x3A, false),
        "F1" => (0x3B, false),
        "F2" => (0x3C, false),
        "F3" => (0x3D, false),
        "F4" => (0x3E, false),
        "F5" => (0x3F, false),
        "F6" => (0x40, false),
        "F7" => (0x41, false),
        "F8" => (0x42, false),
        "F9" => (0x43, false),
        "F10" => (0x44, false),
        "NumLock" => (0x45, false),
        "ScrollLock" => (0x46, false),
        "Numpad7" => (0x47, false),
        "Numpad8" => (0x48, false),
        "Numpad9" => (0x49, false),
        "NumpadSubtract" => (0x4A, false),
        "Numpad4" => (0x4B, false),
        "Numpad5" => (0x4C, false),
        "Numpad6" => (0x4D, false),
        "NumpadAdd" => (0x4E, false),
        "Numpad1" => (0x4F, false),
        "Numpad2" => (0x50, false),
        "Numpad3" => (0x51, false),
        "Numpad0" => (0x52, false),
        "NumpadDecimal" => (0x53, false),
        "IntlBackslash" => (0x56, false),
        "F11" => (0x57, false),
        "F12" => (0x58, false),
        // Extended keys
        "NumpadEnter" => (0x1C, true),
        "ControlRight" => (0x1D, true),
        "NumpadDivide" => (0x35, true),
        "AltRight" => (0x38, true),
        "Home" => (0x47, true),
        "ArrowUp" => (0x48, true),
        "PageUp" => (0x49, true),
        "ArrowLeft" => (0x4B, true),
        "ArrowRight" => (0x4D, true),
        "End" => (0x4F, true),
        "ArrowDown" => (0x50, true),
        "PageDown" => (0x51, true),
        "Insert" => (0x52, true),
        "Delete" => (0x53, true),
        "MetaLeft" => (0x5B, true),
        "MetaRight" => (0x5C, true),
        "ContextMenu" => (0x5D, true),
        _ => return None,
    };
    Some(pair)
}

pub fn check_and_track_key_safety(
    guard: &RdpSessionGuard,
    code: &str,
    is_down: bool,
) -> Result<(), String> {
    if code == "ControlLeft" || code == "ControlRight" {
        guard.ctrl_held.store(is_down, Ordering::SeqCst);
    }
    if code == "AltLeft" || code == "AltRight" {
        guard.alt_held.store(is_down, Ordering::SeqCst);
    }
    // Block dangerous OS-level combinations from remote peers
    if is_down
        && code == "Delete"
        && guard.ctrl_held.load(Ordering::SeqCst)
        && guard.alt_held.load(Ordering::SeqCst)
    {
        return Err("Ctrl+Alt+Delete uzaktan engellenmiştir".into());
    }
    Ok(())
}

pub fn inject_input(
    guard: &RdpSessionGuard,
    peer_id: &str,
    event: &RdpInputEvent,
) -> Result<RdpInjectResult, String> {
    if !guard.is_authorized_peer(peer_id) {
        return Err("RDP kontrol izni aktif değil veya yetkisiz eş".into());
    }

    if matches!(event, RdpInputEvent::ReleaseAll) {
        guard.release_held_inputs();
        let (uipi_blocked, uipi_window_title) = guard.refresh_uipi_status(None, false);
        return Ok(RdpInjectResult {
            uipi_blocked,
            uipi_window_title,
            host_is_admin: cached_host_is_admin(),
        });
    }

    let req_monitor_id = match event {
        RdpInputEvent::MouseMove { monitor_id, .. }
        | RdpInputEvent::MouseDown { monitor_id, .. }
        | RdpInputEvent::MouseUp { monitor_id, .. } => {
            if !guard.allow_mouse.load(Ordering::SeqCst) {
                return Err("Fare kontrol izni kapalı".into());
            }
            monitor_id.as_deref()
        }
        RdpInputEvent::MouseWheel { .. } => {
            if !guard.allow_mouse.load(Ordering::SeqCst) {
                return Err("Fare kontrol izni kapalı".into());
            }
            None
        }
        RdpInputEvent::KeyDown { code } => {
            if !guard.allow_keyboard.load(Ordering::SeqCst) {
                return Err("Klavye kontrol izni kapalı".into());
            }
            check_and_track_key_safety(guard, code, true)?;
            None
        }
        RdpInputEvent::KeyUp { code } => {
            if !guard.allow_keyboard.load(Ordering::SeqCst) {
                return Err("Klavye kontrol izni kapalı".into());
            }
            check_and_track_key_safety(guard, code, false)?;
            None
        }
        RdpInputEvent::ReleaseAll => unreachable!(),
    };

    let monitor = guard
        .resolve_monitor_rect(req_monitor_id)
        .ok_or_else(|| "Hedef monitör veya pencere bulunamadı".to_string())?;

    // Track held mouse buttons & keys so stuck states auto-heal and release cleanly on blur/revoke.
    let mut release_stuck_btn_first = false;
    match event {
        RdpInputEvent::MouseDown { button, .. } => {
            let mut held = guard.held_buttons.lock();
            if !held.insert(button.clone()) {
                // Previous MouseUp was missed -> auto-release before pressing again so Windows never ignores clicks!
                release_stuck_btn_first = true;
            }
        }
        RdpInputEvent::MouseUp { button, .. } => {
            guard.held_buttons.lock().remove(button);
        }
        RdpInputEvent::KeyDown { code } => {
            guard.held_keys.lock().insert(code.clone());
        }
        RdpInputEvent::KeyUp { code } => {
            guard.held_keys.lock().remove(code);
        }
        _ => {}
    }

    // Check UIPI elevation state on clicks/keys (and throttled on move) so Host & Viewer get live diagnostics!
    let target_px = match event {
        RdpInputEvent::MouseDown { nx, ny, .. } => {
            let px = (monitor.left as f64 + nx.clamp(0.0, 1.0) * (monitor.width.max(1) - 1) as f64)
                .round() as i32;
            let py = (monitor.top as f64 + ny.clamp(0.0, 1.0) * (monitor.height.max(1) - 1) as f64)
                .round() as i32;
            Some((px, py))
        }
        _ => None,
    };
    let force_uipi_check = matches!(
        event,
        RdpInputEvent::MouseDown { .. } | RdpInputEvent::KeyDown { .. }
    );

    send_platform_input(&monitor, event, release_stuck_btn_first)?;
    let (uipi_blocked, uipi_window_title) = guard.refresh_uipi_status(target_px, force_uipi_check);
    Ok(RdpInjectResult {
        uipi_blocked,
        uipi_window_title,
        host_is_admin: cached_host_is_admin(),
    })
}

#[cfg(windows)]
fn get_hwnd_title(hwnd: windows::Win32::Foundation::HWND) -> String {
    use windows::Win32::UI::WindowsAndMessaging::GetWindowTextW;
    let mut buf = [0u16; 256];
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if len > 0 {
        let title = String::from_utf16_lossy(&buf[..len as usize])
            .trim()
            .to_string();
        if !title.is_empty() {
            return title;
        }
    }
    "Yönetici Penceresi".into()
}

#[cfg(windows)]
fn is_hwnd_elevated(hwnd: windows::Win32::Foundation::HWND) -> Option<String> {
    use std::mem::size_of;
    use windows::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, HANDLE};
    use windows::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows::Win32::System::Threading::{
        GetCurrentProcessId, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

    if hwnd.0.is_null() {
        return None;
    }
    let mut pid = 0u32;
    unsafe {
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    if pid == 0 || pid == unsafe { GetCurrentProcessId() } {
        return None;
    }

    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Err(err) => {
                // Protected / SYSTEM / UAC process that rejects even PROCESS_QUERY_LIMITED_INFORMATION
                if err.code() == ERROR_ACCESS_DENIED.to_hresult() {
                    return Some(get_hwnd_title(hwnd));
                }
                None
            }
            Ok(h_proc) => {
                let mut h_tok = HANDLE::default();
                let open_res = OpenProcessToken(h_proc, TOKEN_QUERY, &mut h_tok);
                let _ = CloseHandle(h_proc);
                match open_res {
                    Err(_) => {
                        // From a Medium-IL (Standard) process, OpenProcessToken on a High-IL (Admin) process
                        // fails with ERROR_ACCESS_DENIED — definitive proof UIPI blocks SendInput!
                        Some(get_hwnd_title(hwnd))
                    }
                    Ok(()) => {
                        let mut elev = TOKEN_ELEVATION::default();
                        let mut ret_len = 0u32;
                        let ok = GetTokenInformation(
                            h_tok,
                            TokenElevation,
                            Some(&mut elev as *mut _ as *mut _),
                            size_of::<TOKEN_ELEVATION>() as u32,
                            &mut ret_len,
                        )
                        .is_ok();
                        let _ = CloseHandle(h_tok);
                        if ok && elev.TokenIsElevated != 0 {
                            Some(get_hwnd_title(hwnd))
                        } else {
                            None
                        }
                    }
                }
            }
        }
    }
}

#[cfg(windows)]
fn detect_uipi_blocked_window(point_px: Option<(i32, i32)>) -> Option<String> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetForegroundWindow, WindowFromPoint, GA_ROOT,
    };

    unsafe {
        if let Some((x, y)) = point_px {
            let under = WindowFromPoint(POINT { x, y });
            if !under.0.is_null() {
                let root = GetAncestor(under, GA_ROOT);
                let target = if !root.0.is_null() { root } else { under };
                if let Some(title) = is_hwnd_elevated(target) {
                    return Some(title);
                }
            }
        }
        let fg = GetForegroundWindow();
        if let Some(title) = is_hwnd_elevated(fg) {
            return Some(title);
        }
    }
    None
}

#[cfg(not(windows))]
fn detect_uipi_blocked_window(_point_px: Option<(i32, i32)>) -> Option<String> {
    None
}

#[cfg(windows)]
fn send_platform_release_inputs(buttons: &[String], keys: &[String]) {
    use std::mem::size_of;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
        KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEUP,
        MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_XUP, MOUSEINPUT, VIRTUAL_KEY,
    };

    let mut inputs: Vec<INPUT> = Vec::with_capacity(buttons.len() + keys.len());
    for btn in buttons {
        let (btn_flag, mdata) = match btn.as_str() {
            "left" => (MOUSEEVENTF_LEFTUP, 0u32),
            "right" => (MOUSEEVENTF_RIGHTUP, 0u32),
            "middle" => (MOUSEEVENTF_MIDDLEUP, 0u32),
            "x1" => (MOUSEEVENTF_XUP, 1u32),
            "x2" => (MOUSEEVENTF_XUP, 2u32),
            _ => continue,
        };
        inputs.push(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: mdata,
                    dwFlags: btn_flag,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        });
    }
    for code in keys {
        let Some((scan, extended)) = js_code_to_scancode(code) else {
            continue;
        };
        let mut flags = KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP;
        if extended {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        inputs.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        });
    }
    if !inputs.is_empty() {
        unsafe {
            let _ = SendInput(&inputs, size_of::<INPUT>() as i32);
        }
    }
}

#[cfg(not(windows))]
fn send_platform_release_inputs(_buttons: &[String], _keys: &[String]) {}

#[cfg(windows)]
fn send_platform_input(
    monitor: &MonitorRect,
    event: &RdpInputEvent,
    release_stuck_btn_first: bool,
) -> Result<(), String> {
    use std::mem::size_of;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
        KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
        MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
        MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
        MOUSEEVENTF_WHEEL, MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, MOUSEINPUT, VIRTUAL_KEY,
    };

    let vdesk = get_virtual_desktop_rect();
    let mut inputs: Vec<INPUT> = Vec::with_capacity(3);

    match event {
        RdpInputEvent::MouseMove { nx, ny, .. } => {
            let (ax, ay) = map_normalized_to_virtual_absolute(*nx, *ny, monitor, vdesk);
            inputs.push(INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: ax,
                        dy: ay,
                        mouseData: 0,
                        dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }
        RdpInputEvent::MouseDown { button, nx, ny, .. } => {
            let (ax, ay) = map_normalized_to_virtual_absolute(*nx, *ny, monitor, vdesk);
            let (down_flag, up_flag, mdata) = match button.as_str() {
                "left" => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 0u32),
                "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, 0u32),
                "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, 0u32),
                "x1" => (MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, 1u32),
                "x2" => (MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, 2u32),
                _ => return Ok(()),
            };
            // Self-heal: if a previous MouseUp was dropped, release first so Windows never ignores this press!
            if release_stuck_btn_first {
                inputs.push(INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: 0,
                            dy: 0,
                            mouseData: mdata,
                            dwFlags: up_flag,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                });
            }
            // Atomic 2-step batch [MOVE, BTN_DOWN] guarantees cursor lands at (ax, ay) BEFORE hit-testing!
            inputs.push(INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: ax,
                        dy: ay,
                        mouseData: 0,
                        dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
            inputs.push(INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: mdata,
                        dwFlags: down_flag,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }
        RdpInputEvent::MouseUp { button, nx, ny, .. } => {
            let (ax, ay) = map_normalized_to_virtual_absolute(*nx, *ny, monitor, vdesk);
            let (btn_flag, mdata) = match button.as_str() {
                "left" => (MOUSEEVENTF_LEFTUP, 0u32),
                "right" => (MOUSEEVENTF_RIGHTUP, 0u32),
                "middle" => (MOUSEEVENTF_MIDDLEUP, 0u32),
                "x1" => (MOUSEEVENTF_XUP, 1u32),
                "x2" => (MOUSEEVENTF_XUP, 2u32),
                _ => return Ok(()),
            };
            inputs.push(INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: ax,
                        dy: ay,
                        mouseData: 0,
                        dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
            inputs.push(INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: mdata,
                        dwFlags: btn_flag,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }
        RdpInputEvent::MouseWheel { dx, dy } => {
            if dy.abs() > 0.01 {
                let delta = (-dy * 120.0).clamp(-2400.0, 2400.0) as i32 as u32;
                inputs.push(INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: 0,
                            dy: 0,
                            mouseData: delta,
                            dwFlags: MOUSEEVENTF_WHEEL,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                });
            }
            if dx.abs() > 0.01 {
                let delta = (*dx * 120.0).clamp(-2400.0, 2400.0) as i32 as u32;
                inputs.push(INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: 0,
                            dy: 0,
                            mouseData: delta,
                            dwFlags: MOUSEEVENTF_HWHEEL,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                });
            }
        }
        RdpInputEvent::KeyDown { code } | RdpInputEvent::KeyUp { code } => {
            let Some((scan, extended)) = js_code_to_scancode(code) else {
                return Ok(());
            };
            let is_up = matches!(event, RdpInputEvent::KeyUp { .. });
            let mut flags = KEYEVENTF_SCANCODE;
            if extended {
                flags |= KEYEVENTF_EXTENDEDKEY;
            }
            if is_up {
                flags |= KEYEVENTF_KEYUP;
            }
            inputs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(0),
                        wScan: scan,
                        dwFlags: flags,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
        }
        RdpInputEvent::ReleaseAll => {}
    }

    if !inputs.is_empty() {
        unsafe {
            let sent = SendInput(&inputs, size_of::<INPUT>() as i32);
            if sent == 0 {
                return Err("Win32 SendInput başarısız oldu (UIPI veya izin kısıtlaması)".into());
            }
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn send_platform_input(
    _monitor: &MonitorRect,
    _event: &RdpInputEvent,
    _release_stuck_btn_first: bool,
) -> Result<(), String> {
    Ok(())
}

/// Returns Windows OS clipboard change sequence counter without locking the clipboard.
/// Used for instant, zero-overhead automatic bidirectional clipboard sync during RDP.
pub fn clipboard_sequence_number() -> u32 {
    #[cfg(windows)]
    unsafe {
        windows::Win32::System::DataExchange::GetClipboardSequenceNumber()
    }
    #[cfg(not(windows))]
    {
        0
    }
}

pub fn clipboard_read(guard: &RdpSessionGuard) -> Result<String, String> {
    if !guard.allow_clipboard.load(Ordering::SeqCst) {
        return Err("Pano paylaşım izni kapalı".into());
    }
    clipboard_read_local()
}

pub fn clipboard_read_local() -> Result<String, String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    cb.get_text().map_err(|e| e.to_string())
}

pub fn clipboard_write(guard: &RdpSessionGuard, peer_id: &str, text: &str) -> Result<(), String> {
    if !guard.is_authorized_peer(peer_id) || !guard.allow_clipboard.load(Ordering::SeqCst) {
        return Err("Pano yazma izni yok".into());
    }
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    cb.set_text(text.to_string()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rdp_guard_blocks_unauthorized_and_killswitch_revokes() {
        let guard = RdpSessionGuard::default();
        assert!(!guard.is_active());

        let err = inject_input(
            &guard,
            "peer_evil",
            &RdpInputEvent::MouseMove {
                nx: 0.5,
                ny: 0.5,
                monitor_id: None,
            },
        );
        assert!(err.is_err());

        guard.grant(
            "peer_friend".into(),
            "Can".into(),
            None,
            RdpPermissions {
                allow_mouse: true,
                allow_keyboard: false,
                allow_clipboard: false,
            },
        );
        assert!(guard.is_authorized_peer("peer_friend"));
        assert!(!guard.is_authorized_peer("peer_evil"));

        // Keyboard disabled -> must reject even for authorized peer
        let kb_err = inject_input(
            &guard,
            "peer_friend",
            &RdpInputEvent::KeyDown {
                code: "KeyA".into(),
            },
        );
        assert!(kb_err.is_err());

        // Kill-switch revokes immediately
        guard.revoke_all();
        assert!(!guard.is_active());
        assert!(!guard.is_authorized_peer("peer_friend"));
    }

    #[test]
    fn test_dual_monitor_per_monitor_id_input_routing() {
        let guard = RdpSessionGuard::default();
        let mut map = HashMap::new();
        map.insert(
            "mon_1".into(),
            MonitorRect {
                left: 0,
                top: 0,
                width: 1920,
                height: 1080,
            },
        );
        map.insert(
            "mon_2".into(),
            MonitorRect {
                left: 1920,
                top: 0,
                width: 2560,
                height: 1440,
            },
        );
        guard.set_test_monitors(map);

        let r1 = guard.resolve_monitor_rect(Some("mon_1")).unwrap();
        let r2 = guard.resolve_monitor_rect(Some("mon_2")).unwrap();
        assert_eq!(r1.left, 0);
        assert_eq!(r1.width, 1920);
        assert_eq!(r2.left, 1920);
        assert_eq!(r2.width, 2560);
    }

    #[test]
    fn test_clipboard_sequence_number_callable() {
        let _seq = clipboard_sequence_number();
    }

    #[test]
    fn test_ctrl_alt_delete_is_blocked() {
        let guard = RdpSessionGuard::default();
        assert!(check_and_track_key_safety(&guard, "ControlLeft", true).is_ok());
        assert!(check_and_track_key_safety(&guard, "AltLeft", true).is_ok());
        assert!(check_and_track_key_safety(&guard, "Delete", true).is_err());
        assert!(check_and_track_key_safety(&guard, "AltLeft", false).is_ok());
        assert!(check_and_track_key_safety(&guard, "Delete", true).is_ok());
    }

    #[test]
    fn test_scancode_mapping() {
        assert_eq!(js_code_to_scancode("KeyA"), Some((0x1E, false)));
        assert_eq!(js_code_to_scancode("ArrowUp"), Some((0x48, true)));
        assert_eq!(js_code_to_scancode("Enter"), Some((0x1C, false)));
        assert_eq!(js_code_to_scancode("UnknownKeyXYZ"), None);
    }

    #[test]
    fn test_release_all_and_revoke_clear_held_buttons_and_keys() {
        let guard = RdpSessionGuard::default();
        let st = guard.grant(
            "peer_ctrl".into(),
            "evpc".into(),
            None,
            RdpPermissions::default(),
        );
        assert!(st.active);

        // Simulate stuck mouse button & held modifier keys
        guard.held_buttons.lock().insert("left".into());
        guard.held_keys.lock().insert("AltLeft".into());
        guard.ctrl_held.store(true, Ordering::SeqCst);
        guard.alt_held.store(true, Ordering::SeqCst);

        let res = inject_input(&guard, "peer_ctrl", &RdpInputEvent::ReleaseAll)
            .expect("ReleaseAll should succeed for authorized peer");
        assert!(guard.held_buttons.lock().is_empty());
        assert!(guard.held_keys.lock().is_empty());
        assert!(!guard.ctrl_held.load(Ordering::SeqCst));
        assert!(!guard.alt_held.load(Ordering::SeqCst));
        assert_eq!(res.host_is_admin, cached_host_is_admin());

        // Revoke also cleans up any held state cleanly
        guard.held_buttons.lock().insert("right".into());
        guard.held_keys.lock().insert("ControlLeft".into());
        let rev = guard.revoke_all();
        assert!(!rev.active);
        assert!(!rev.uipi_blocked);
        assert!(guard.held_buttons.lock().is_empty());
        assert!(guard.held_keys.lock().is_empty());
    }

    #[test]
    fn test_rdp_resume_ticket_roundtrip_one_time_consume_and_ttl() {
        let now = now_epoch_ms();
        let valid_ticket = RdpResumeTicket {
            resume_token: "tok_abc123456789".into(),
            room_id: "test-room".into(),
            signaling_strategy: "nostr".into(),
            controller_name: "evpc".into(),
            monitor_id: Some("all".into()),
            permissions: RdpPermissions::default(),
            include_audio: true,
            share_target_kind: "all".into(),
            share_monitor_id: None,
            share_hwnd: None,
            created_at_ms: now,
            expires_at_ms: now + 60_000,
        };
        save_resume_ticket(&valid_ticket).expect("save ticket");
        let first = consume_resume_ticket().expect("first consume returns ticket");
        assert_eq!(first.resume_token, "tok_abc123456789");
        assert_eq!(first.room_id, "test-room");
        // Strictly one-time consume: second call must return None!
        assert!(consume_resume_ticket().is_none());

        // Expired ticket must be discarded and return None
        let expired = RdpResumeTicket {
            expires_at_ms: now.saturating_sub(1000),
            ..valid_ticket
        };
        save_resume_ticket(&expired).expect("save expired");
        assert!(consume_resume_ticket().is_none());
    }
}
