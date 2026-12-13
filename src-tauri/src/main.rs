#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
struct WebViewProfileLock(windows::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl Drop for WebViewProfileLock {
    fn drop(&mut self) {
        unsafe {
            if !self.0.is_invalid() {
                let _ = windows::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

/// Ensures WebView2 NEVER crashes with HRESULT 0x8007139F (ERROR_INVALID_STATE) when:
/// 1) An older HYPO instance is still running in the system tray holding EBWebView with different flags, or
/// 2) A user launches multiple HYPO instances simultaneously on the same PC, or
/// 3) Multiple windows (main + overlay) initialize on the same environment.
#[cfg(windows)]
fn configure_isolated_webview2_env() -> Option<WebViewProfileLock> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;

    let mut args = String::from(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --autoplay-policy=no-user-gesture-required --enable-features=WebRtcAllowH265Send,WebRtcAllowH265Receive,PlatformHEVCEncoderSupport,PlatformHEVCDecoderSupport --force-fieldtrials=WebRTC-Video-H26xPacketBuffer/Enabled --enable-gpu-rasterization --enable-zero-copy",
    );
    if let Ok(port_str) = std::env::var("HYPO_CDP_PORT") {
        if let Ok(port) = port_str.trim().parse::<u16>() {
            if port >= 1024 {
                args.push_str(&format!(" --remote-debugging-port={port}"));
            }
        }
    }
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", &args);

    let base_dir = dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("com.rtsa.hypo");
    let _ = std::fs::create_dir_all(&base_dir);

    let mutex_name: Vec<u16> = "Local\\HYPO_WebViewProfile_v1\0".encode_utf16().collect();
    let (lock, is_primary) = unsafe {
        match CreateMutexW(None, false, PCWSTR(mutex_name.as_ptr())) {
            Ok(h) => {
                let already = GetLastError() == ERROR_ALREADY_EXISTS;
                (Some(WebViewProfileLock(h)), !already)
            }
            Err(_) => (None, false),
        }
    };

    let profile_dir = if is_primary {
        // Primary instance: persistent profile (preserves IndexedDB whiteboard history & cache)
        // Also lazily prune stale multi-instance temp profiles from earlier sessions
        if let Ok(rd) = std::fs::read_dir(&base_dir) {
            for entry in rd.flatten() {
                if let Some(name) = entry.file_name().to_str() {
                    if name.starts_with("webview-v5-inst-") {
                        let _ = std::fs::remove_dir_all(entry.path());
                    }
                }
            }
        }
        base_dir.join("webview-v5")
    } else {
        // Secondary instance (e.g. testing 2 windows side-by-side or old tray instance running)
        base_dir.join(format!("webview-v5-inst-{}", std::process::id()))
    };

    let _ = std::fs::create_dir_all(&profile_dir);
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &profile_dir);
    lock
}

fn main() {
    #[cfg(windows)]
    let _wv2_lock = {
        // Enable Per-Monitor DPI Awareness v2 so multi-monitor coordinates, DXGI capture,
        // and Win32 SendInput RDP mouse mapping always operate in exact 1:1 physical pixels.
        unsafe {
            let _ = windows::Win32::UI::HiDpi::SetProcessDpiAwarenessContext(
                windows::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            );
        }
        configure_isolated_webview2_env()
    };

    hypo_lib::run()
}
