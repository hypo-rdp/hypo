use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct IceServerConfig {
    pub urls: String,
    pub username: Option<String>,
    pub credential: Option<String>,
}

impl Default for IceServerConfig {
    fn default() -> Self {
        Self {
            urls: "stun:stun.l.google.com:19302".to_string(),
            username: None,
            credential: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct HotkeyBinding {
    pub device: String,
    pub code: String,
    pub modifiers: Vec<String>,
}

impl Default for HotkeyBinding {
    fn default() -> Self {
        Self {
            device: "keyboard".into(),
            code: "KeyV".into(),
            modifiers: vec![],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct HotkeysConfig {
    pub ptt: HotkeyBinding,
    pub whisper: HotkeyBinding,
    pub toggle_mute: HotkeyBinding,
    pub toggle_deafen: HotkeyBinding,
    pub toggle_clutch: HotkeyBinding,
    pub toggle_overlay: HotkeyBinding,
}

impl Default for HotkeysConfig {
    fn default() -> Self {
        Self {
            ptt: HotkeyBinding {
                device: "keyboard".into(),
                code: "KeyV".into(),
                modifiers: vec![],
            },
            whisper: HotkeyBinding {
                device: "keyboard".into(),
                code: "KeyG".into(),
                modifiers: vec![],
            },
            toggle_mute: HotkeyBinding {
                device: "keyboard".into(),
                code: "F9".into(),
                modifiers: vec!["Ctrl".into()],
            },
            toggle_deafen: HotkeyBinding {
                device: "mouse".into(),
                code: "XButton2".into(),
                modifiers: vec![],
            },
            toggle_clutch: HotkeyBinding {
                device: "keyboard".into(),
                code: "KeyC".into(),
                modifiers: vec!["Alt".into()],
            },
            toggle_overlay: HotkeyBinding {
                device: "keyboard".into(),
                code: "KeyO".into(),
                modifiers: vec!["Alt".into()],
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AudioSettings {
    pub input_device_id: String,
    pub output_device_id: String,
    pub input_mode: String, // "vad" | "ptt"
    pub input_gain: f32,
    pub output_volume: f32,
    pub vad_threshold: f32,
    pub ptt_release_ms: u32,
    /// "off" | "browser" | "speex" | "rnnoise" | "gtcrn"
    pub ai_denoiser: String,
    pub noise_suppression: bool,
    pub echo_cancellation: bool,
    pub auto_gain_control: bool,
    pub noise_gate_enabled: bool,
    pub noise_gate_threshold_db: f32,
    pub noise_gate_hold_ms: u32,
    pub highpass_enabled: bool,
    pub highpass_freq_hz: u32,
    pub presence_boost_db: f32,
    pub limiter_enabled: bool,
    pub compressor_threshold_db: f32,
    pub compressor_ratio: f32,
    pub spatial_enabled: bool,
    pub ducking_enabled: bool,
    pub ducking_percent: u8,
}

impl Default for AudioSettings {
    fn default() -> Self {
        Self {
            input_device_id: "default".into(),
            output_device_id: "default".into(),
            input_mode: "vad".into(),
            input_gain: 1.0,
            output_volume: 1.0,
            vad_threshold: 0.025,
            ptt_release_ms: 180,
            ai_denoiser: "rnnoise".into(),
            noise_suppression: true,
            echo_cancellation: true,
            auto_gain_control: true,
            noise_gate_enabled: true,
            noise_gate_threshold_db: -48.0,
            noise_gate_hold_ms: 160,
            highpass_enabled: true,
            highpass_freq_hz: 95,
            presence_boost_db: 2.0,
            limiter_enabled: true,
            compressor_threshold_db: -18.0,
            compressor_ratio: 6.0,
            spatial_enabled: true,
            ducking_enabled: false,
            ducking_percent: 35,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct RdpSettings {
    pub require_consent: bool,
    pub allow_clipboard: bool,
    pub auto_clipboard_sync: bool,
    pub allow_drag_drop_files: bool,
    pub show_active_banner: bool,
    pub default_fps: u32,
    /// "webrtc" (native Rust capture -> WebRTC GPU codec)
    pub capture_mode: String,
    /// "auto" | "h265" | "av1" | "h264" | "vp9" | "vp8"
    pub preferred_video_codec: String,
    /// "sharp" | "smooth" | "best_motion" | "gaming" | "ultra" | "eco"
    pub quality_preset: String,
    pub auto_optimize_network: bool,
    /// Experimental Win32 child D3D11 Flip-Model HWND presenter (OFF by default to prevent
    /// NVIDIA GeForce Experience / NVIDIA App Overlay & G-SYNC hooks from locking the window).
    pub use_native_d3d11_presenter: bool,
}

impl Default for RdpSettings {
    fn default() -> Self {
        Self {
            require_consent: true,
            allow_clipboard: true,
            auto_clipboard_sync: true,
            allow_drag_drop_files: true,
            show_active_banner: true,
            default_fps: 60,
            capture_mode: "webrtc".into(),
            preferred_video_codec: "auto".into(),
            quality_preset: "smooth".into(),
            auto_optimize_network: true,
            use_native_d3d11_presenter: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct UiSettings {
    /// "cyan" | "emerald" | "violet" | "amber" | "rose"
    pub accent_theme: String,
    /// "compact" | "comfortable" | "spacious"
    pub density: String,
    /// 85 | 100 | 115 | 125
    pub font_scale: u16,
    /// "left" | "right"
    pub sidebar_position: String,
    pub sidebar_collapsed: bool,
    pub sidebar_width: u16,
    /// "side_by_side" | "stacked" | "grid"
    pub multi_screen_layout: String,
    /// Viewers must click "Approve / Watch" before any incoming screen share renders
    pub require_watch_approval: bool,
    /// UI language: "en" (default) | "tr"
    pub language: String,
}

impl Default for UiSettings {
    fn default() -> Self {
        Self {
            accent_theme: "violet".into(),
            density: "comfortable".into(),
            font_scale: 100,
            sidebar_position: "left".into(),
            sidebar_collapsed: false,
            sidebar_width: 256,
            multi_screen_layout: "side_by_side".into(),
            require_watch_approval: true,
            language: "en".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct FileShareSettings {
    pub download_dir: String,
    pub auto_accept_under_mb: u32,
}

impl Default for FileShareSettings {
    fn default() -> Self {
        let dl = dirs::desktop_dir()
            .or_else(dirs::download_dir)
            .unwrap_or_else(|| PathBuf::from("."));
        Self {
            download_dir: dl.to_string_lossy().to_string(),
            auto_accept_under_mb: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct SecuritySettings {
    pub totp_enabled: bool,
    /// DPAPI-encrypted 160-bit secret stored only on host disk (redacted before sending to frontend)
    pub totp_secret_enc: String,
    pub allow_unattended_screen: bool,
    pub allow_unattended_rdp: bool,
    pub allow_unattended_room_join: bool,
}

impl Default for SecuritySettings {
    fn default() -> Self {
        Self {
            totp_enabled: false,
            totp_secret_enc: String::new(),
            allow_unattended_screen: true,
            allow_unattended_rdp: true,
            allow_unattended_room_join: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct SavedSharedPort {
    pub port: u16,
    pub label: String,
    pub protocol: String,
}

impl Default for SavedSharedPort {
    fn default() -> Self {
        Self {
            port: 22,
            label: "SSH".into(),
            protocol: "tcp".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    pub schema_version: u32,
    pub nickname: String,
    pub nickname_configured: bool,
    pub last_room: String,
    pub room_password: String,
    pub signaling_strategy: String,
    pub auto_failover: bool,
    /// Launch HYPO automatically when Windows starts (HKCU\...\Run\HYPO)
    pub auto_start_with_windows: bool,
    /// Automatically connect to `last_room` on app launch (sends waiting-room request if peers are present)
    pub auto_join_last_room: bool,
    /// Tracks whether the user has explicitly joined at least one room (prevents auto-joining default placeholder on first install)
    pub has_joined_room: bool,
    /// Automatically re-share `saved_shared_ports` once admitted to a room
    pub auto_share_last_ports: bool,
    /// Persisted list of shared local ports (e.g. SSH :22) for unattended auto-sharing
    pub saved_shared_ports: Vec<SavedSharedPort>,
    pub ice_servers: Vec<IceServerConfig>,
    pub audio: AudioSettings,
    pub hotkeys: HotkeysConfig,
    pub rdp: RdpSettings,
    pub ui: UiSettings,
    pub files: FileShareSettings,
    pub security: SecuritySettings,
}

impl AppSettings {
    /// Returns a copy safe to expose to WebView JS (never sends DPAPI TOTP blob over IPC).
    pub fn redacted_for_frontend(&self) -> Self {
        let mut copy = self.clone();
        copy.security.totp_secret_enc.clear();
        copy
    }
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            schema_version: 7,
            nickname: "User".into(),
            nickname_configured: false,
            last_room: "hypo-lobby".into(),
            room_password: String::new(),
            signaling_strategy: "nostr".into(),
            auto_failover: true,
            auto_start_with_windows: false,
            auto_join_last_room: true,
            has_joined_room: false,
            auto_share_last_ports: true,
            saved_shared_ports: Vec::new(),
            ice_servers: vec![
                IceServerConfig {
                    urls: "stun:stun.cloudflare.com:3478".into(),
                    username: None,
                    credential: None,
                },
                IceServerConfig {
                    urls: "stun:stun.l.google.com:19302".into(),
                    username: None,
                    credential: None,
                },
                IceServerConfig {
                    urls: "stun:stun1.l.google.com:19302".into(),
                    username: None,
                    credential: None,
                },
                IceServerConfig {
                    urls: "stun:stun2.l.google.com:19302".into(),
                    username: None,
                    credential: None,
                },
            ],
            audio: AudioSettings::default(),
            hotkeys: HotkeysConfig::default(),
            rdp: RdpSettings::default(),
            ui: UiSettings::default(),
            files: FileShareSettings::default(),
            security: SecuritySettings::default(),
        }
    }
}

pub struct SettingsStore {
    path: PathBuf,
    inner: RwLock<AppSettings>,
}

impl SettingsStore {
    pub fn load_default() -> Self {
        let dir = dirs::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("HYPO");
        Self::load_from_path(dir.join("settings.json"))
    }

    pub fn load_from_path(path: PathBuf) -> Self {
        let mut settings = fs::read_to_string(&path)
            .ok()
            .and_then(|txt| serde_json::from_str::<AppSettings>(&txt).ok())
            .unwrap_or_default();

        // Migrate older pre-v7 settings to the redesigned HYPO Violet default theme once
        let mut migrated = false;
        if settings.schema_version < 7 {
            settings.ui.accent_theme = "violet".into();
            settings.schema_version = 7;
            migrated = true;
        }

        // Treat previously customized non-default nicknames as already configured
        if !settings.nickname_configured
            && !settings.nickname.trim().is_empty()
            && settings.nickname.trim() != "Oyuncu"
            && settings.nickname.trim() != "User"
        {
            settings.nickname_configured = true;
        }
        // Migrate existing users who already joined a custom room before schema v6
        if !settings.has_joined_room
            && ((!settings.last_room.trim().is_empty()
                && settings.last_room.trim() != "hypo-genel"
                && settings.last_room.trim() != "hypo-lobby")
                || !settings.room_password.is_empty())
        {
            settings.has_joined_room = true;
        }

        // Import username entered during NSIS installation (supports UTF-16LE & UTF-8)
        let installer_nick_path = path
            .parent()
            .unwrap_or_else(|| std::path::Path::new("."))
            .join("installer_nickname.txt");
        let imported = read_installer_nickname(&installer_nick_path);
        let store = Self {
            path,
            inner: RwLock::new(settings),
        };
        if migrated && store.path.exists() {
            let guard = store.inner.read();
            let _ = store.save_atomic(&guard);
        }
        if let Some(nick) = imported {
            let mut guard = store.inner.write();
            guard.nickname = nick;
            guard.nickname_configured = true;
            let _ = store.save_atomic(&guard);
            let _ = fs::remove_file(&installer_nick_path);
        }
        store
    }

    pub fn get(&self) -> AppSettings {
        self.inner.read().clone()
    }

    pub fn patch(&self, patch_val: serde_json::Value) -> Result<AppSettings, String> {
        let prev = self.inner.read().clone();
        let mut current_val = serde_json::to_value(prev.clone()).map_err(|e| e.to_string())?;
        merge_json(&mut current_val, patch_val);
        let mut updated: AppSettings =
            serde_json::from_value(current_val).map_err(|e| format!("Geçersiz ayar: {e}"))?;
        // Never allow arbitrary frontend patch to overwrite or wipe the DPAPI-protected TOTP secret
        updated.security.totp_secret_enc = prev.security.totp_secret_enc;
        updated.security.totp_enabled = prev.security.totp_enabled;
        if !updated.nickname.trim().is_empty() && updated.nickname.trim() != prev.nickname.trim() {
            updated.nickname = updated.nickname.trim().chars().take(32).collect();
            updated.nickname_configured = true;
        }
        self.save_atomic(&updated)?;
        *self.inner.write() = updated.clone();
        Ok(updated)
    }

    pub fn set_totp_secret(&self, enabled: bool, encrypted_secret: String) -> Result<AppSettings, String> {
        let mut updated = self.inner.read().clone();
        updated.security.totp_enabled = enabled;
        updated.security.totp_secret_enc = encrypted_secret;
        self.save_atomic(&updated)?;
        *self.inner.write() = updated.clone();
        Ok(updated)
    }

    pub fn reset(&self) -> Result<AppSettings, String> {
        let defaults = AppSettings::default();
        self.save_atomic(&defaults)?;
        *self.inner.write() = defaults.clone();
        Ok(defaults)
    }

    fn save_atomic(&self, settings: &AppSettings) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let tmp = self.path.with_extension("json.tmp");
        let data = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
        fs::write(&tmp, data).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &self.path).map_err(|e| e.to_string())?;
        Ok(())
    }
}

fn read_installer_nickname(path: &std::path::Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    if bytes.is_empty() {
        return None;
    }
    let decoded = if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        // UTF-16LE with BOM
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else if bytes.len() >= 2 && bytes.len() % 2 == 0 && bytes.iter().skip(1).step_by(2).any(|&b| b == 0) {
        // UTF-16LE without BOM (NSIS FileWriteUTF16LE)
        let u16s: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else {
        String::from_utf8_lossy(&bytes).into_owned()
    };
    let clean: String = decoded
        .trim_matches(|c: char| c.is_whitespace() || c == '\0' || c == '\u{feff}')
        .chars()
        .take(32)
        .collect();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

/// Formats the quoted executable command line for `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`.
pub fn format_windows_run_command(exe_path: &std::path::Path) -> String {
    format!("\"{}\"", exe_path.to_string_lossy())
}

#[cfg(windows)]
pub fn sync_windows_autostart(enabled: bool) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
        KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    let subkey_w: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Run\0"
        .encode_utf16()
        .collect();
    let val_name_w: Vec<u16> = "HYPO\0".encode_utf16().collect();

    unsafe {
        let mut hkey = HKEY::default();
        let res = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey_w.as_ptr()),
            0,
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            None,
            &mut hkey,
            None,
        );
        if res.is_err() {
            return Err(format!("Windows başlangıç kayıt defteri açılamadı: {res:?}"));
        }

        let op_res = if enabled {
            let exe = std::env::current_exe()
                .map_err(|e| format!("Uygulama yolu okunamadı: {e}"))?;
            let cmd = format_windows_run_command(&exe);
            let mut cmd_w: Vec<u16> = cmd.encode_utf16().collect();
            cmd_w.push(0);
            let bytes = std::slice::from_raw_parts(
                cmd_w.as_ptr() as *const u8,
                cmd_w.len() * std::mem::size_of::<u16>(),
            );
            let wr = RegSetValueExW(
                hkey,
                PCWSTR(val_name_w.as_ptr()),
                0,
                REG_SZ,
                Some(bytes),
            );
            if wr.is_err() {
                Err(format!("Windows başlangıç kaydı yazılamadı: {wr:?}"))
            } else {
                Ok(())
            }
        } else {
            let del = RegDeleteValueW(hkey, PCWSTR(val_name_w.as_ptr()));
            if del.is_err() && del != ERROR_FILE_NOT_FOUND {
                Err(format!("Windows başlangıç kaydı silinemedi: {del:?}"))
            } else {
                Ok(())
            }
        };

        let _ = RegCloseKey(hkey);
        op_res
    }
}

#[cfg(not(windows))]
pub fn sync_windows_autostart(_enabled: bool) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
pub fn is_windows_autostart_enabled() -> bool {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE,
    };

    let subkey_w: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Run\0"
        .encode_utf16()
        .collect();
    let val_name_w: Vec<u16> = "HYPO\0".encode_utf16().collect();

    unsafe {
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey_w.as_ptr()),
            0,
            KEY_QUERY_VALUE,
            &mut hkey,
        )
        .is_err()
        {
            return false;
        }
        let mut size = 0u32;
        let exists = RegQueryValueExW(
            hkey,
            PCWSTR(val_name_w.as_ptr()),
            None,
            None,
            None,
            Some(&mut size),
        )
        .is_ok()
            && size > 2;
        let _ = RegCloseKey(hkey);
        exists
    }
}

#[cfg(not(windows))]
pub fn is_windows_autostart_enabled() -> bool {
    false
}

fn merge_json(target: &mut serde_json::Value, patch: serde_json::Value) {
    match (target, patch) {
        (serde_json::Value::Object(t_map), serde_json::Value::Object(p_map)) => {
            for (k, v) in p_map {
                if v.is_null() {
                    continue;
                }
                if let Some(existing) = t_map.get_mut(&k) {
                    merge_json(existing, v);
                } else {
                    t_map.insert(k, v);
                }
            }
        }
        (t, p) => {
            *t = p;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_settings_patch_and_atomic_persistence() {
        let tmp_dir = std::env::temp_dir().join(format!("hypo_test_{}", uuid::Uuid::new_v4()));
        let path = tmp_dir.join("settings.json");
        let store = SettingsStore::load_from_path(path.clone());

        assert_eq!(store.get().signaling_strategy, "nostr");
        assert_eq!(store.get().audio.ai_denoiser, "rnnoise");
        assert!(store.get().auto_join_last_room);
        assert!(store.get().auto_share_last_ports);
        assert!(!store.get().has_joined_room);
        let updated = store
            .patch(json!({
                "nickname": "Murat",
                "signaling_strategy": "mqtt",
                "last_room": "evpc-oda",
                "has_joined_room": true,
                "saved_shared_ports": [{ "port": 22, "label": "SSH", "protocol": "tcp" }],
                "audio": { "ducking_enabled": true, "ducking_percent": 60, "ai_denoiser": "gtcrn" }
            }))
            .expect("patch should succeed");

        assert_eq!(updated.nickname, "Murat");
        assert_eq!(updated.signaling_strategy, "mqtt");
        assert!(updated.has_joined_room);
        assert_eq!(updated.saved_shared_ports.len(), 1);
        assert_eq!(updated.saved_shared_ports[0].port, 22);
        assert!(updated.audio.ducking_enabled);
        assert_eq!(updated.audio.ducking_percent, 60);
        assert_eq!(updated.audio.ai_denoiser, "gtcrn");
        assert!(updated.audio.noise_suppression);

        let reloaded = SettingsStore::load_from_path(path);
        assert_eq!(reloaded.get().nickname, "Murat");
        assert!(reloaded.get().nickname_configured);
        assert!(reloaded.get().has_joined_room);
        assert_eq!(reloaded.get().saved_shared_ports.len(), 1);
        assert_eq!(reloaded.get().audio.ai_denoiser, "gtcrn");

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_windows_run_command_quoting_and_legacy_room_migration() {
        let cmd = format_windows_run_command(std::path::Path::new("C:\\Program Files\\HYPO\\hypo.exe"));
        assert_eq!(cmd, "\"C:\\Program Files\\HYPO\\hypo.exe\"");

        // Legacy settings.json without `has_joined_room` field but with custom `last_room`
        let tmp_dir = std::env::temp_dir().join(format!("hypo_mig_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp_dir).unwrap();
        let path = tmp_dir.join("settings.json");
        fs::write(&path, r#"{"nickname":"evpc","last_room":"asd","room_password":"123"}"#).unwrap();
        let loaded = SettingsStore::load_from_path(path);
        assert!(loaded.get().has_joined_room);
        assert!(loaded.get().auto_join_last_room);
        assert!(loaded.get().auto_share_last_ports);
        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_installer_nickname_utf16le_import_and_cleanup() {
        let tmp_dir = std::env::temp_dir().join(format!("hypo_nsis_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp_dir).unwrap();
        let nick_file = tmp_dir.join("installer_nickname.txt");
        // Write Turkish UTF-16LE bytes exactly like NSIS FileWriteUTF16LE
        let utf16_bytes: Vec<u8> = "Çağrı Şahin"
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        fs::write(&nick_file, utf16_bytes).unwrap();

        let settings_path = tmp_dir.join("settings.json");
        let store = SettingsStore::load_from_path(settings_path.clone());
        assert_eq!(store.get().nickname, "Çağrı Şahin");
        assert!(store.get().nickname_configured);
        assert!(!nick_file.exists(), "installer_nickname.txt should be consumed & deleted");

        // Reloading persists the imported nickname from settings.json
        let reloaded = SettingsStore::load_from_path(settings_path);
        assert_eq!(reloaded.get().nickname, "Çağrı Şahin");
        assert!(reloaded.get().nickname_configured);

        let _ = fs::remove_dir_all(&tmp_dir);
    }
}
