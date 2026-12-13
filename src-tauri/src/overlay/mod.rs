use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OverlayPeer {
    pub id: String,
    pub nickname: String,
    pub speaking: bool,
    pub muted: bool,
    pub sharing_audio: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OverlaySnapshot {
    pub room_name: String,
    pub peers: Vec<OverlayPeer>,
    pub rdp_active: bool,
    pub rdp_controller: Option<String>,
    pub clutch_active: bool,
}

pub fn set_overlay_visible(app: &AppHandle, visible: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("overlay") {
        let _ = win.set_ignore_cursor_events(true);
        if visible {
            win.show().map_err(|e| e.to_string())?;
        } else {
            win.hide().map_err(|e| e.to_string())?;
        }
        let _ = app.emit(
            "overlay://visibility",
            serde_json::json!({ "visible": visible }),
        );
    }
    Ok(())
}

pub fn sync_overlay_state(app: &AppHandle, snapshot: OverlaySnapshot) -> Result<(), String> {
    // Overlay must NEVER auto-open; visibility is strictly controlled by explicit user toggle.
    app.emit("overlay://state", snapshot)
        .map_err(|e| e.to_string())
}
