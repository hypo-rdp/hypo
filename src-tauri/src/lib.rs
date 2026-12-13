pub mod audio;
pub mod files;
pub mod input;
pub mod ipc_stream;
pub mod overlay;
pub mod rdp;
pub mod security;
pub mod settings;
pub mod vnet;

use crate::audio::{list_audio_sessions, AudioDuckingState, AudioSessionInfo, WasapiLoopbackState};
use crate::files::{
    guess_mime_type, open_external_url as open_url_native, reveal_in_explorer, FileTransferIoState,
    PreparedReceiveFile, PreparedSendFile,
};
use crate::input::HotkeyManager;
use crate::ipc_stream::{IpcStreamInfo, LocalStreamHub, STREAM_TAG_NATIVE_DECODE};
use crate::overlay::{set_overlay_visible, sync_overlay_state, OverlaySnapshot};
use crate::rdp::{
    capture_screenshot_jpeg, clipboard_read, clipboard_read_local, clipboard_sequence_number,
    clipboard_write, consume_resume_ticket, inject_input, list_capturable_windows, list_monitors,
    list_monitors_with_thumbnails, probe_gpu_codecs, probe_native_decoders, save_resume_ticket,
    CapturableWindowInfo, CapturedStreamInfo, GpuCodecProbeResult, GpuEncoderState, GpuStreamInfo,
    MonitorInfo, NativeDecoderProbeResult, NativePlayerState, NativeSlotStats, NativeSurfaceRect,
    RdpGuardStatus, RdpInjectResult, RdpInputEvent, RdpPermissions, RdpResumeTicket,
    RdpSessionGuard, ScreenCaptureState, UdpEndpointOffer, UdpMediaState, UdpMediaStats,
};
use crate::security::{TotpGuardState, TotpSetupPayload, TotpStatus};
use crate::settings::{
    is_windows_autostart_enabled, sync_windows_autostart, AppSettings, HotkeysConfig,
    SettingsStore,
};
use crate::vnet::{
    is_running_as_admin, relaunch_as_admin, ExposedPortInfo, LocalForwardInfo, VirtualNicState,
    VirtualNicStatus, VirtualNetworkState, VnetStatus,
};
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody, Response};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State};

pub struct AppState {
    pub settings: SettingsStore,
    pub loopback: WasapiLoopbackState,
    pub ducking: AudioDuckingState,
    pub rdp_guard: Arc<RdpSessionGuard>,
    pub screen_capture: Arc<ScreenCaptureState>,
    pub gpu_encoder: Arc<GpuEncoderState>,
    pub recorder_capture: Arc<ScreenCaptureState>,
    pub file_io: FileTransferIoState,
    pub vnet: VirtualNetworkState,
    pub vnic: VirtualNicState,
    pub totp: TotpGuardState,
    pub hotkeys: HotkeyManager,
    pub stream_hub: Arc<LocalStreamHub>,
    pub native_player: Arc<NativePlayerState>,
    pub udp_media: Arc<UdpMediaState>,
}

// --- System paths & High-Speed Localhost Binary WebSocket Hub ---

#[tauri::command]
fn ipc_stream_info(state: State<'_, AppState>) -> IpcStreamInfo {
    state.stream_hub.info()
}

#[tauri::command]
fn system_get_desktop_dir() -> String {
    dirs::desktop_dir()
        .or_else(dirs::home_dir)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| ".".into())
}

// --- Settings & Hotkeys ---

#[tauri::command]
fn settings_get(state: State<'_, AppState>) -> AppSettings {
    let mut s = state.settings.get().redacted_for_frontend();
    #[cfg(windows)]
    {
        s.auto_start_with_windows = is_windows_autostart_enabled();
    }
    s
}

#[tauri::command]
fn settings_patch(
    state: State<'_, AppState>,
    patch: serde_json::Value,
) -> Result<AppSettings, String> {
    let want_autostart = patch
        .get("auto_start_with_windows")
        .and_then(|v| v.as_bool());
    if let Some(enabled) = want_autostart {
        sync_windows_autostart(enabled)?;
    }
    let updated = state.settings.patch(patch)?;
    state.hotkeys.update_bindings(updated.hotkeys.clone());
    Ok(updated.redacted_for_frontend())
}

#[tauri::command]
fn settings_reset(state: State<'_, AppState>) -> Result<AppSettings, String> {
    let _ = sync_windows_autostart(false);
    let defaults = state.settings.reset()?;
    state.totp.reset_guard();
    state.hotkeys.update_bindings(defaults.hotkeys.clone());
    Ok(defaults.redacted_for_frontend())
}

// --- Google Authenticator (RFC 6238 TOTP) Unattended Access ---

fn build_totp_status(state: &AppState) -> TotpStatus {
    let sec = state.settings.get().security;
    TotpStatus {
        enabled: sec.totp_enabled && !sec.totp_secret_enc.is_empty(),
        allow_unattended_screen: sec.allow_unattended_screen,
        allow_unattended_rdp: sec.allow_unattended_rdp,
        allow_unattended_room_join: sec.allow_unattended_room_join,
        locked_remaining_secs: state.totp.locked_remaining_secs(),
    }
}

#[tauri::command]
fn totp_get_status(state: State<'_, AppState>) -> TotpStatus {
    build_totp_status(&state)
}

#[tauri::command]
fn totp_begin_setup(
    state: State<'_, AppState>,
    account_label: Option<String>,
) -> Result<TotpSetupPayload, String> {
    let label = account_label
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| state.settings.get().nickname);
    state.totp.begin_setup(&label)
}

#[tauri::command]
fn totp_confirm_setup(state: State<'_, AppState>, code: String) -> Result<TotpStatus, String> {
    let enc = state.totp.confirm_setup(&code)?;
    state.settings.set_totp_secret(true, enc)?;
    Ok(build_totp_status(&state))
}

#[tauri::command]
fn totp_disable(state: State<'_, AppState>, code: Option<String>) -> Result<TotpStatus, String> {
    let sec = state.settings.get().security;
    if let Some(c) = code.filter(|s| !s.trim().is_empty()) {
        if sec.totp_enabled && !sec.totp_secret_enc.is_empty() {
            state.totp.verify_remote(&sec.totp_secret_enc, &c)?;
        }
    }
    state.totp.reset_guard();
    state.settings.set_totp_secret(false, String::new())?;
    Ok(build_totp_status(&state))
}

#[tauri::command]
fn totp_verify_remote(
    state: State<'_, AppState>,
    code: String,
    mode: String,
) -> Result<(), String> {
    let sec = state.settings.get().security;
    if !sec.totp_enabled || sec.totp_secret_enc.is_empty() {
        return Err("Bu bilgisayarda Google Authenticator bağlı değil.".into());
    }
    match mode.as_str() {
        "screen" if !sec.allow_unattended_screen => {
            return Err("Gözetimsiz ekran paylaşımı bu bilgisayarda kapalı.".into());
        }
        "rdp" if !sec.allow_unattended_rdp => {
            return Err("Gözetimsiz RDP kontrolü bu bilgisayarda kapalı.".into());
        }
        "room_join" if !sec.allow_unattended_room_join => {
            return Err("Gözetimsiz oda girişi bu bilgisayarda kapalı.".into());
        }
        _ => {}
    }
    state.totp.verify_remote(&sec.totp_secret_enc, &code)
}

#[tauri::command]
fn hotkeys_capture_next(state: State<'_, AppState>) {
    state.hotkeys.arm_capture_next();
}

#[tauri::command]
fn hotkeys_set_bindings(
    state: State<'_, AppState>,
    bindings: HotkeysConfig,
) -> Result<AppSettings, String> {
    let patch = serde_json::json!({ "hotkeys": bindings });
    let updated = state.settings.patch(patch)?;
    state.hotkeys.update_bindings(updated.hotkeys.clone());
    Ok(updated)
}

// --- Audio: WASAPI Loopback & Ducking ---

#[tauri::command]
fn audio_list_sessions() -> Vec<AudioSessionInfo> {
    list_audio_sessions()
}

#[tauri::command]
fn audio_start_loopback(
    state: State<'_, AppState>,
    target_pid: Option<u32>,
    on_pcm: Channel<InvokeResponseBody>,
) -> Result<String, String> {
    state
        .loopback
        .start(target_pid, on_pcm, Some(state.stream_hub.clone()))
}

#[tauri::command]
fn audio_stop_loopback(state: State<'_, AppState>) {
    state.loopback.stop();
}

#[tauri::command]
fn ducking_set_active(state: State<'_, AppState>, active: bool) -> Result<(), String> {
    let pct = state.settings.get().audio.ducking_percent;
    state.ducking.set_active(active, pct)
}

// --- RDP: Monitors, Native Parallel Capture, Guard, Win32 SendInput, Clipboard ---

#[tauri::command]
async fn rdp_list_monitors(include_thumbnails: Option<bool>) -> Result<Vec<MonitorInfo>, String> {
    if include_thumbnails.unwrap_or(false) {
        tauri::async_runtime::spawn_blocking(list_monitors_with_thumbnails)
            .await
            .map_err(|e| format!("Monitör önizleme görevi başarısız: {e}"))
    } else {
        Ok(list_monitors())
    }
}

#[tauri::command]
async fn rdp_list_windows() -> Result<Vec<CapturableWindowInfo>, String> {
    tauri::async_runtime::spawn_blocking(list_capturable_windows)
        .await
        .map_err(|e| format!("Pencere listeleme görevi başarısız: {e}"))
}

#[tauri::command]
async fn rdp_capture_start_monitors(
    state: State<'_, AppState>,
    monitor_ids: Vec<String>,
    fps: u32,
    max_width: u32,
    quality: u8,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<Vec<CapturedStreamInfo>, String> {
    let cap = state.screen_capture.clone();
    let hub = Some(state.stream_hub.clone());
    tauri::async_runtime::spawn_blocking(move || {
        cap.start_monitors(monitor_ids, fps, max_width, quality, on_frame, hub)
    })
    .await
    .map_err(|e| format!("Ekran yakalama görevi başarısız: {e}"))?
}

#[tauri::command]
async fn rdp_capture_start_window(
    state: State<'_, AppState>,
    hwnd: isize,
    fps: u32,
    max_width: u32,
    quality: u8,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<CapturedStreamInfo, String> {
    let cap = state.screen_capture.clone();
    let hub = Some(state.stream_hub.clone());
    tauri::async_runtime::spawn_blocking(move || {
        cap.start_window(hwnd, fps, max_width, quality, on_frame, hub)
    })
    .await
    .map_err(|e| format!("Pencere yakalama görevi başarısız: {e}"))?
}

#[tauri::command]
async fn rdp_capture_stop(state: State<'_, AppState>) -> Result<(), String> {
    let cap = state.screen_capture.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || cap.stop()).await;
    Ok(())
}

#[tauri::command]
fn rdp_capture_update_params(state: State<'_, AppState>, fps: u32, max_width: u32, quality: u8) {
    state.screen_capture.update_params(fps, max_width, quality);
}

#[tauri::command]
async fn rdp_gpu_probe_codecs() -> Result<GpuCodecProbeResult, String> {
    tauri::async_runtime::spawn_blocking(probe_gpu_codecs)
        .await
        .map_err(|e| format!("GPU codec algılama görevi başarısız: {e}"))
}

#[tauri::command]
async fn rdp_gpu_start_monitors(
    state: State<'_, AppState>,
    monitor_ids: Vec<String>,
    codec: String,
    fps: u32,
    max_width: u32,
    bitrate_kbps: u32,
    on_packet: Channel<InvokeResponseBody>,
) -> Result<Vec<GpuStreamInfo>, String> {
    let gpu = state.gpu_encoder.clone();
    let hub = Some(state.stream_hub.clone());
    let np = Some(state.native_player.clone());
    let udp = Some(state.udp_media.clone());
    tauri::async_runtime::spawn_blocking(move || {
        gpu.start_monitors(
            monitor_ids,
            codec,
            fps,
            max_width,
            bitrate_kbps,
            on_packet,
            hub,
            np,
            udp,
        )
    })
    .await
    .map_err(|e| format!("GPU ekran kodlayıcı görevi başarısız: {e}"))?
}

#[tauri::command]
async fn rdp_gpu_start_window(
    state: State<'_, AppState>,
    hwnd: isize,
    codec: String,
    fps: u32,
    max_width: u32,
    bitrate_kbps: u32,
    on_packet: Channel<InvokeResponseBody>,
) -> Result<GpuStreamInfo, String> {
    let gpu = state.gpu_encoder.clone();
    let hub = Some(state.stream_hub.clone());
    let np = Some(state.native_player.clone());
    let udp = Some(state.udp_media.clone());
    tauri::async_runtime::spawn_blocking(move || {
        gpu.start_window(
            hwnd,
            codec,
            fps,
            max_width,
            bitrate_kbps,
            on_packet,
            hub,
            np,
            udp,
        )
    })
    .await
    .map_err(|e| format!("GPU pencere kodlayıcı görevi başarısız: {e}"))?
}

#[tauri::command]
async fn rdp_gpu_stop(state: State<'_, AppState>) -> Result<(), String> {
    let gpu = state.gpu_encoder.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || gpu.stop()).await;
    Ok(())
}

#[tauri::command]
fn rdp_gpu_update_params(
    state: State<'_, AppState>,
    fps: u32,
    max_width: u32,
    bitrate_kbps: u32,
) {
    state.gpu_encoder.update_params(fps, max_width, bitrate_kbps);
}

#[tauri::command]
fn rdp_gpu_force_keyframe(state: State<'_, AppState>, stream_idx: Option<u8>) {
    state.gpu_encoder.force_keyframe(stream_idx);
}

#[tauri::command]
fn rdp_gpu_set_active_streams(state: State<'_, AppState>, mask: u32) {
    state.gpu_encoder.set_active_stream_mask(mask);
}

// --- Hybrid Native Rust D3D11 Flip-Model Video Presenter & Direct Encrypted UDP Media ---
// CRITICAL: All commands that dispatch `app.run_on_main_thread(...)` or join worker threads MUST be
// `async fn` + `spawn_blocking` so they NEVER run on (and self-deadlock!) the Tauri Main UI Thread!

#[tauri::command]
async fn rdp_native_probe_decoders() -> Result<NativeDecoderProbeResult, String> {
    tauri::async_runtime::spawn_blocking(probe_native_decoders)
        .await
        .map_err(|e| format!("Native decoder algılama görevi başarısız: {e}"))
}

#[tauri::command]
async fn rdp_native_sync_surface(
    app: AppHandle,
    state: State<'_, AppState>,
    stream_idx: u8,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    visible: bool,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let main_win = app
            .get_webview_window("main")
            .ok_or("Ana pencere bulunamadı")?;
        let hwnd = main_win
            .hwnd()
            .map_err(|e| format!("Ana pencere HWND okunamadı: {e}"))?;
        let hwnd_raw = hwnd.0 as isize;
        let rect = NativeSurfaceRect {
            x,
            y,
            width,
            height,
            visible,
        };
        let np = state.native_player.clone();
        tauri::async_runtime::spawn_blocking(move || {
            np.sync_surface(&app, hwnd_raw, stream_idx, rect)
        })
        .await
        .map_err(|e| format!("Native yüzey eşitleme görevi başarısız: {e}"))?
    }
    #[cfg(not(windows))]
    {
        let _ = (app, state, stream_idx, x, y, width, height, visible);
        Err("Native D3D11 sunucu yalnızca Windows üzerinde desteklenir".into())
    }
}

#[tauri::command]
fn rdp_native_set_local_preview(state: State<'_, AppState>, enabled: bool) {
    state.native_player.set_local_preview_enabled(enabled);
}

#[tauri::command]
async fn rdp_native_hide_all(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let np = state.native_player.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || np.hide_all(&app)).await;
    Ok(())
}

#[tauri::command]
async fn rdp_native_destroy_slot(
    app: AppHandle,
    state: State<'_, AppState>,
    stream_idx: u8,
) -> Result<(), String> {
    let np = state.native_player.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || np.destroy_slot(&app, stream_idx)).await;
    Ok(())
}

#[tauri::command]
async fn rdp_native_destroy_all(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let np = state.native_player.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || np.destroy_all(&app)).await;
    Ok(())
}

#[tauri::command]
fn rdp_native_get_stats(state: State<'_, AppState>) -> Vec<NativeSlotStats> {
    state.native_player.get_stats()
}

#[tauri::command]
async fn rdp_udp_start(
    state: State<'_, AppState>,
    key_hex: Option<String>,
    session_id: Option<u32>,
) -> Result<UdpEndpointOffer, String> {
    let udp = state.udp_media.clone();
    let np = state.native_player.clone();
    tauri::async_runtime::spawn_blocking(move || udp.start_endpoint(np, key_hex, session_id))
        .await
        .map_err(|e| format!("UDP medya başlatma görevi başarısız: {e}"))?
}

#[tauri::command]
async fn rdp_udp_probe(
    state: State<'_, AppState>,
    candidates: Vec<String>,
    port: u16,
) -> Result<bool, String> {
    let udp = state.udp_media.clone();
    tauri::async_runtime::spawn_blocking(move || udp.probe_remote_candidates(&candidates, port))
        .await
        .map_err(|e| format!("UDP probe görevi başarısız: {e}"))
}

#[tauri::command]
fn rdp_udp_stats(state: State<'_, AppState>) -> UdpMediaStats {
    state.udp_media.stats()
}

#[tauri::command]
async fn rdp_udp_stop(state: State<'_, AppState>) -> Result<(), String> {
    let udp = state.udp_media.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || udp.stop()).await;
    Ok(())
}

#[tauri::command]
async fn rdp_capture_screenshot(
    monitor_id: Option<String>,
    hwnd: Option<isize>,
) -> Result<Response, String> {
    let jpeg = tauri::async_runtime::spawn_blocking(move || capture_screenshot_jpeg(monitor_id, hwnd))
        .await
        .map_err(|e| format!("Ekran görüntüsü görevi başarısız: {e}"))??;
    Ok(Response::new(jpeg))
}

#[tauri::command]
async fn recorder_capture_start_monitors(
    state: State<'_, AppState>,
    monitor_ids: Vec<String>,
    fps: u32,
    max_width: u32,
    quality: u8,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<Vec<CapturedStreamInfo>, String> {
    let rec = state.recorder_capture.clone();
    tauri::async_runtime::spawn_blocking(move || {
        rec.start_monitors(monitor_ids, fps, max_width, quality, on_frame, None)
    })
    .await
    .map_err(|e| format!("Kayıt ekran yakalama görevi başarısız: {e}"))?
}

#[tauri::command]
async fn recorder_capture_start_window(
    state: State<'_, AppState>,
    hwnd: isize,
    fps: u32,
    max_width: u32,
    quality: u8,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<CapturedStreamInfo, String> {
    let rec = state.recorder_capture.clone();
    tauri::async_runtime::spawn_blocking(move || {
        rec.start_window(hwnd, fps, max_width, quality, on_frame, None)
    })
    .await
    .map_err(|e| format!("Kayıt pencere yakalama görevi başarısız: {e}"))?
}

#[tauri::command]
async fn recorder_capture_stop(state: State<'_, AppState>) -> Result<(), String> {
    let rec = state.recorder_capture.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || rec.stop()).await;
    Ok(())
}

#[tauri::command]
fn rdp_clipboard_seq() -> u32 {
    clipboard_sequence_number()
}

#[tauri::command]
fn rdp_get_status(state: State<'_, AppState>) -> RdpGuardStatus {
    state.rdp_guard.status()
}

#[tauri::command]
fn rdp_grant_control(
    state: State<'_, AppState>,
    peer_id: String,
    peer_name: String,
    monitor_id: Option<String>,
    permissions: RdpPermissions,
) -> RdpGuardStatus {
    state
        .rdp_guard
        .grant(peer_id, peer_name, monitor_id, permissions)
}

#[tauri::command]
fn rdp_revoke_control(state: State<'_, AppState>) -> RdpGuardStatus {
    state.rdp_guard.revoke_all()
}

#[tauri::command]
fn rdp_inject_input(
    state: State<'_, AppState>,
    peer_id: String,
    event: RdpInputEvent,
) -> Result<RdpInjectResult, String> {
    inject_input(&state.rdp_guard, &peer_id, &event)
}

#[tauri::command]
fn rdp_save_resume_ticket(ticket: RdpResumeTicket) -> Result<(), String> {
    save_resume_ticket(&ticket)
}

#[tauri::command]
fn rdp_consume_resume_ticket() -> Option<RdpResumeTicket> {
    consume_resume_ticket()
}

#[tauri::command]
fn rdp_clipboard_read(state: State<'_, AppState>) -> Result<String, String> {
    clipboard_read(&state.rdp_guard)
}

#[tauri::command]
fn rdp_clipboard_read_local() -> Result<String, String> {
    clipboard_read_local()
}

#[tauri::command]
fn rdp_clipboard_write(
    state: State<'_, AppState>,
    peer_id: String,
    text: String,
) -> Result<(), String> {
    clipboard_write(&state.rdp_guard, &peer_id, &text)
}

#[tauri::command]
fn rdp_clipboard_write_local(text: String) -> Result<(), String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    cb.set_text(text).map_err(|e| e.to_string())
}

// --- Virtual Network & Custom Port Opener ---

#[tauri::command]
fn vnet_status(state: State<'_, AppState>) -> VnetStatus {
    state.vnet.status()
}

#[tauri::command]
fn vnet_expose_port(
    state: State<'_, AppState>,
    port: u16,
    label: String,
    protocol: Option<String>,
) -> Result<ExposedPortInfo, String> {
    state.vnet.expose_port(port, label, protocol)
}

#[tauri::command]
fn vnet_unexpose_port(state: State<'_, AppState>, port: u16) {
    state.vnet.unexpose_port(port);
}

#[tauri::command]
async fn vnet_open_local_forward(
    state: State<'_, AppState>,
    local_port: u16,
    bind_all: bool,
    remote_peer_id: String,
    remote_port: u16,
    protocol: Option<String>,
    label: String,
    on_event: Channel<InvokeResponseBody>,
) -> Result<LocalForwardInfo, String> {
    state
        .vnet
        .open_local_forward(
            local_port,
            bind_all,
            remote_peer_id,
            remote_port,
            protocol,
            label,
            on_event,
        )
        .await
}

#[tauri::command]
async fn vnet_client_confirm_open(
    app: AppHandle,
    state: State<'_, AppState>,
    conn_id: u32,
    peer_id: Option<String>,
) -> Result<(), String> {
    state.vnet.client_confirm_open(conn_id, peer_id, Some(app))
}

#[tauri::command]
fn vnet_close_local_forward(state: State<'_, AppState>, local_port: u16) {
    state.vnet.close_local_forward(local_port);
}

#[tauri::command]
async fn vnet_host_dial(
    app: AppHandle,
    state: State<'_, AppState>,
    conn_id: u32,
    target_port: u16,
    peer_id: String,
    on_event: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    state
        .vnet
        .host_dial(conn_id, target_port, peer_id, on_event, app)
        .await
}

#[tauri::command]
fn vnet_write_ordered(
    state: State<'_, AppState>,
    conn_id: u32,
    seq: u32,
    data: Vec<u8>,
    peer_id: Option<String>,
) -> Result<(), String> {
    state.vnet.write_ordered(conn_id, seq, data, peer_id)
}

#[tauri::command]
fn vnet_close_conn(
    state: State<'_, AppState>,
    conn_id: u32,
    final_seq: Option<u32>,
    peer_id: Option<String>,
) {
    state.vnet.close_conn(conn_id, final_seq, peer_id);
}

// --- Real Windows Virtual Ethernet Adapter (Wintun L3 TUN) ---

#[tauri::command]
fn vnic_get_status(state: State<'_, AppState>) -> VirtualNicStatus {
    state.vnic.status()
}

#[tauri::command]
fn vnic_is_admin() -> bool {
    is_running_as_admin()
}

#[tauri::command]
fn vnic_relaunch_as_admin(app: AppHandle) -> Result<(), String> {
    relaunch_as_admin()?;
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn vnic_create_adapter(
    state: State<'_, AppState>,
    network_name: String,
    ip_address: String,
    on_packet: Channel<InvokeResponseBody>,
) -> Result<VirtualNicStatus, String> {
    state
        .vnic
        .create_adapter(&network_name, &ip_address, on_packet)
}

#[tauri::command]
fn vnic_destroy_adapter(state: State<'_, AppState>) -> VirtualNicStatus {
    state.vnic.destroy_adapter();
    state.vnic.status()
}

#[tauri::command]
fn vnic_inject_packet(state: State<'_, AppState>, packet: Vec<u8>) -> Result<(), String> {
    state.vnic.inject_ip_packet(&packet)
}

// --- P2P File Streaming Disk I/O ---

#[tauri::command]
async fn file_prepare_send(
    state: State<'_, AppState>,
    path: String,
    chunk_size: Option<usize>,
) -> Result<PreparedSendFile, String> {
    state.file_io.prepare_send(&path, chunk_size).await
}

#[tauri::command]
async fn file_read_chunk(
    state: State<'_, AppState>,
    transfer_id: String,
    chunk_index: u64,
) -> Result<Response, String> {
    let bytes = state.file_io.read_chunk(&transfer_id, chunk_index).await?;
    Ok(Response::new(bytes))
}

#[tauri::command]
async fn file_prepare_receive(
    state: State<'_, AppState>,
    transfer_id: String,
    filename: String,
    expected_sha256: String,
    chunk_size: Option<usize>,
    dest_dir: Option<String>,
) -> Result<PreparedReceiveFile, String> {
    let dir = match dest_dir.as_deref() {
        Some("desktop") => system_get_desktop_dir(),
        Some(custom) if !custom.trim().is_empty() => custom.to_string(),
        _ => state.settings.get().files.download_dir,
    };
    state
        .file_io
        .prepare_receive(transfer_id, &filename, expected_sha256, chunk_size, &dir)
        .await
}

#[tauri::command]
async fn file_write_chunk(
    state: State<'_, AppState>,
    transfer_id: String,
    chunk_index: u64,
    data: Vec<u8>,
) -> Result<(), String> {
    state
        .file_io
        .write_chunk(&transfer_id, chunk_index, &data)
        .await
}

#[tauri::command]
async fn file_finalize_receive(
    state: State<'_, AppState>,
    transfer_id: String,
) -> Result<String, String> {
    state.file_io.finalize_receive(&transfer_id).await
}

#[tauri::command]
async fn file_cancel_transfer(
    state: State<'_, AppState>,
    transfer_id: String,
) -> Result<(), String> {
    state.file_io.cancel_transfer(&transfer_id).await;
    Ok(())
}

#[tauri::command]
fn file_reveal_in_explorer(path: String) -> Result<(), String> {
    reveal_in_explorer(&path)
}

#[tauri::command]
async fn file_prepare_send_bytes(
    state: State<'_, AppState>,
    filename: String,
    data: Vec<u8>,
    chunk_size: Option<usize>,
) -> Result<PreparedSendFile, String> {
    state
        .file_io
        .prepare_send_bytes(&filename, &data, chunk_size)
        .await
}

#[tauri::command]
async fn file_save_bytes(path: String, data: Vec<u8>) -> Result<String, String> {
    FileTransferIoState::save_bytes_to_path(&path, &data).await
}

#[tauri::command]
fn file_register_media_path(state: State<'_, AppState>, path: String) -> Result<String, String> {
    state.file_io.register_media_path(&path)
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    open_url_native(&url)
}

// --- Overlay & Window Controls ---

#[tauri::command]
fn overlay_set_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    set_overlay_visible(&app, visible)
}

#[tauri::command]
fn overlay_sync_state(app: AppHandle, snapshot: OverlaySnapshot) -> Result<(), String> {
    sync_overlay_state(&app, snapshot)
}

#[tauri::command]
fn window_minimize(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.minimize();
    }
}

#[tauri::command]
fn window_toggle_maximize(app: AppHandle) -> bool {
    if let Some(w) = app.get_webview_window("main") {
        let max = w.is_maximized().unwrap_or(false);
        if max {
            let _ = w.unmaximize();
            return false;
        } else {
            let _ = w.maximize();
            return true;
        }
    }
    false
}

#[tauri::command]
fn window_is_maximized(app: AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|w| w.is_maximized().ok())
        .unwrap_or(false)
}

#[tauri::command]
fn window_close(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
}

#[tauri::command]
fn window_start_dragging(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.start_dragging();
    }
}

#[cfg(windows)]
fn configure_webview2_permissions(win: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::PermissionRequestedEventHandler;

    let _ = win.with_webview(|wv| unsafe {
        if let Ok(core) = wv.controller().CoreWebView2() {
            let mut token = 0i64;
            let handler = PermissionRequestedEventHandler::create(Box::new(|_sender, args| {
                if let Some(args) = args {
                    let mut kind = std::mem::zeroed();
                    if args.PermissionKind(&mut kind).is_ok() {
                        if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                            || kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA
                            || kind == COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ
                            || kind.0 >= 10
                        {
                            let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                        }
                    }
                }
                Ok(())
            }));
            let _ = core.add_PermissionRequested(&handler, &mut token);
        }
    });
}

fn serve_hypo_media_protocol(
    app: &AppHandle,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    use tauri::http::{header, Response as HttpResponse, StatusCode};

    let build_err = |status: StatusCode, msg: &str| {
        HttpResponse::builder()
            .status(status)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(msg.as_bytes().to_vec())
            .unwrap()
    };

    let path_str = request.uri().path();
    let mut segs = path_str.trim_start_matches('/').split('/');
    let prefix = segs.next().unwrap_or("");
    let media_id = segs.next().unwrap_or("");
    if prefix != "media" || media_id.is_empty() {
        return build_err(StatusCode::NOT_FOUND, "Not found");
    }

    let Some(state) = app.try_state::<AppState>() else {
        return build_err(StatusCode::INTERNAL_SERVER_ERROR, "State unavailable");
    };
    let Some(file_path) = state.file_io.resolve_media_path(media_id) else {
        return build_err(StatusCode::NOT_FOUND, "Media ID not registered");
    };
    let Ok(mut file) = std::fs::File::open(&file_path) else {
        return build_err(StatusCode::NOT_FOUND, "File open error");
    };
    let Ok(meta) = file.metadata() else {
        return build_err(StatusCode::INTERNAL_SERVER_ERROR, "Metadata error");
    };
    let file_len = meta.len();
    let mime = guess_mime_type(&file_path);

    if let Some(range_val) = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(spec) = range_val.strip_prefix("bytes=") {
            let parts: Vec<&str> = spec.split('-').collect();
            if parts.len() == 2 && file_len > 0 {
                let start = parts[0].trim().parse::<u64>().unwrap_or(0);
                let max_chunk: u64 = 2 * 1024 * 1024;
                let req_end = if parts[1].trim().is_empty() {
                    (start + max_chunk - 1).min(file_len - 1)
                } else {
                    parts[1]
                        .trim()
                        .parse::<u64>()
                        .unwrap_or(file_len - 1)
                        .min(file_len - 1)
                };
                if start >= file_len || start > req_end {
                    return build_err(StatusCode::RANGE_NOT_SATISFIABLE, "Invalid range");
                }
                let end = req_end.min(start + max_chunk - 1).min(file_len - 1);
                let len = (end - start + 1) as usize;
                let mut buf = vec![0u8; len];
                if file.seek(SeekFrom::Start(start)).is_ok() && file.read_exact(&mut buf).is_ok() {
                    return HttpResponse::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(header::CONTENT_TYPE, mime)
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(header::CONTENT_LENGTH, len.to_string())
                        .header(
                            header::CONTENT_RANGE,
                            format!("bytes {start}-{end}/{file_len}"),
                        )
                        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                        .body(buf)
                        .unwrap();
                }
            }
        }
    }

    let mut buf = Vec::with_capacity(file_len.min(32 * 1024 * 1024) as usize);
    if file.read_to_end(&mut buf).is_err() {
        return build_err(StatusCode::INTERNAL_SERVER_ERROR, "Read error");
    }
    HttpResponse::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, buf.len().to_string())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(buf)
        .unwrap()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .register_uri_scheme_protocol("hypo-media", |ctx, request| {
            serve_hypo_media_protocol(ctx.app_handle(), request)
        })
        .setup(|app| {
            let settings = SettingsStore::load_default();
            let rdp_guard = Arc::new(RdpSessionGuard::default());
            let hotkeys = HotkeyManager::start(
                app.handle().clone(),
                settings.get().hotkeys,
                rdp_guard.clone(),
            );
            let stream_hub = Arc::new(
                LocalStreamHub::start().expect("Localhost binary WebSocket hub başlatılamadı"),
            );
            let native_player = Arc::new(NativePlayerState::default());
            let udp_media = Arc::new(UdpMediaState::default());

            // Wire full-duplex binary WS inbound frames (STREAM_TAG_NATIVE_DECODE = 0x04) straight to Native D3D11 Player!
            let np_inbound = native_player.clone();
            stream_hub.set_inbound_handler(Arc::new(move |tag, payload| {
                if tag == STREAM_TAG_NATIVE_DECODE {
                    np_inbound.feed_packet(&payload);
                }
            }));

            app.manage(AppState {
                settings,
                loopback: WasapiLoopbackState::default(),
                ducking: AudioDuckingState::default(),
                rdp_guard,
                screen_capture: Arc::new(ScreenCaptureState::default()),
                gpu_encoder: Arc::new(GpuEncoderState::default()),
                recorder_capture: Arc::new(ScreenCaptureState::default()),
                file_io: FileTransferIoState::default(),
                vnet: VirtualNetworkState::default(),
                vnic: VirtualNicState::default(),
                totp: TotpGuardState::default(),
                hotkeys,
                stream_hub,
                native_player,
                udp_media,
            });

            if let Some(main_win) = app.get_webview_window("main") {
                #[cfg(windows)]
                configure_webview2_permissions(&main_win);
            }
            if let Some(ovl) = app.get_webview_window("overlay") {
                let _ = ovl.set_ignore_cursor_events(true);
                let _ = ovl.hide();
            }

            let show_item =
                MenuItem::with_id(app, "tray_show", "Show HYPO", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "tray_quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("hypo-tray")
                .menu(&menu)
                .tooltip("HYPO — P2P Voice · RDP · Virtual LAN · Files")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "tray_show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                    "tray_quit" => {
                        if let Some(st) = app.try_state::<AppState>() {
                            st.loopback.stop();
                            st.screen_capture.stop();
                            st.gpu_encoder.stop();
                            st.udp_media.stop();
                            st.native_player.destroy_all(app);
                            st.recorder_capture.stop();
                            st.rdp_guard.revoke_all();
                            st.vnet.shutdown_all();
                            st.vnic.destroy_adapter();
                            st.stream_hub.shutdown();
                            let _ = st.ducking.set_active(false, 0);
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ipc_stream_info,
            system_get_desktop_dir,
            settings_get,
            settings_patch,
            settings_reset,
            totp_get_status,
            totp_begin_setup,
            totp_confirm_setup,
            totp_disable,
            totp_verify_remote,
            hotkeys_capture_next,
            hotkeys_set_bindings,
            audio_list_sessions,
            audio_start_loopback,
            audio_stop_loopback,
            ducking_set_active,
            rdp_list_monitors,
            rdp_list_windows,
            rdp_capture_start_monitors,
            rdp_capture_start_window,
            rdp_capture_stop,
            rdp_capture_update_params,
            rdp_gpu_probe_codecs,
            rdp_gpu_start_monitors,
            rdp_gpu_start_window,
            rdp_gpu_stop,
            rdp_gpu_update_params,
            rdp_gpu_force_keyframe,
            rdp_gpu_set_active_streams,
            rdp_native_probe_decoders,
            rdp_native_sync_surface,
            rdp_native_set_local_preview,
            rdp_native_hide_all,
            rdp_native_destroy_slot,
            rdp_native_destroy_all,
            rdp_native_get_stats,
            rdp_udp_start,
            rdp_udp_probe,
            rdp_udp_stats,
            rdp_udp_stop,
            rdp_capture_screenshot,
            recorder_capture_start_monitors,
            recorder_capture_start_window,
            recorder_capture_stop,
            rdp_clipboard_seq,
            rdp_get_status,
            rdp_grant_control,
            rdp_revoke_control,
            rdp_inject_input,
            rdp_save_resume_ticket,
            rdp_consume_resume_ticket,
            rdp_clipboard_read,
            rdp_clipboard_read_local,
            rdp_clipboard_write,
            rdp_clipboard_write_local,
            vnet_status,
            vnet_expose_port,
            vnet_unexpose_port,
            vnet_open_local_forward,
            vnet_client_confirm_open,
            vnet_close_local_forward,
            vnet_host_dial,
            vnet_write_ordered,
            vnet_close_conn,
            vnic_get_status,
            vnic_is_admin,
            vnic_relaunch_as_admin,
            vnic_create_adapter,
            vnic_destroy_adapter,
            vnic_inject_packet,
            file_prepare_send,
            file_read_chunk,
            file_prepare_receive,
            file_write_chunk,
            file_finalize_receive,
            file_cancel_transfer,
            file_reveal_in_explorer,
            file_prepare_send_bytes,
            file_save_bytes,
            file_register_media_path,
            open_external_url,
            overlay_set_visible,
            overlay_sync_state,
            window_minimize,
            window_toggle_maximize,
            window_is_maximized,
            window_close,
            window_start_dragging,
        ])
        .run(tauri::generate_context!())
        .expect("Failed to run HYPO");
}
