use crate::rdp::RdpSessionGuard;
use crate::settings::{HotkeyBinding, HotkeysConfig};
use parking_lot::RwLock;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
struct PressedPayload {
    pressed: bool,
}

#[derive(Debug, Clone, Serialize)]
struct ActionPayload {
    action: String,
}

#[derive(Debug, Clone, Serialize)]
struct CapturedPayload {
    device: String,
    code: String,
    modifiers: Vec<String>,
}

pub struct HotkeyManager {
    bindings: Arc<RwLock<HotkeysConfig>>,
    capture_next: Arc<AtomicBool>,
}

impl HotkeyManager {
    pub fn start(
        app: AppHandle,
        initial: HotkeysConfig,
        rdp_guard: Arc<RdpSessionGuard>,
    ) -> Self {
        let bindings = Arc::new(RwLock::new(initial));
        let capture_next = Arc::new(AtomicBool::new(false));

        #[cfg(windows)]
        {
            let b = bindings.clone();
            let c = capture_next.clone();
            let _ = std::thread::Builder::new()
                .name("hypo-raw-input".into())
                .spawn(move || {
                    run_raw_input_loop(app, b, c, rdp_guard);
                });
        }
        #[cfg(not(windows))]
        {
            let _ = (app, rdp_guard);
        }

        Self {
            bindings,
            capture_next,
        }
    }

    pub fn update_bindings(&self, next: HotkeysConfig) {
        *self.bindings.write() = next;
    }

    pub fn arm_capture_next(&self) {
        self.capture_next.store(true, Ordering::SeqCst);
    }
}

#[cfg(windows)]
fn vk_to_js_code(vk: u16) -> Option<String> {
    let s = match vk {
        0x1B => "Escape",
        0x20 => "Space",
        0x09 => "Tab",
        0x0D => "Enter",
        0x08 => "Backspace",
        0x30..=0x39 => return Some(format!("Digit{}", (vk as u8) as char)),
        0x41..=0x5A => return Some(format!("Key{}", (vk as u8) as char)),
        0x70..=0x7B => return Some(format!("F{}", vk - 0x6F)),
        0xC0 => "Backquote",
        0xBD => "Minus",
        0xBB => "Equal",
        _ => return None,
    };
    Some(s.to_string())
}

#[cfg(windows)]
fn modifiers_match(required: &[String], ctrl: bool, alt: bool, shift: bool) -> bool {
    let req_ctrl = required.iter().any(|m| m.eq_ignore_ascii_case("Ctrl"));
    let req_alt = required.iter().any(|m| m.eq_ignore_ascii_case("Alt"));
    let req_shift = required.iter().any(|m| m.eq_ignore_ascii_case("Shift"));
    req_ctrl == ctrl && req_alt == alt && req_shift == shift
}

#[cfg(windows)]
fn binding_matches(
    binding: &HotkeyBinding,
    device: &str,
    code: &str,
    ctrl: bool,
    alt: bool,
    shift: bool,
) -> bool {
    binding.device.eq_ignore_ascii_case(device)
        && binding.code.eq_ignore_ascii_case(code)
        && modifiers_match(&binding.modifiers, ctrl, alt, shift)
}

#[cfg(windows)]
fn run_raw_input_loop(
    app: AppHandle,
    bindings: Arc<RwLock<HotkeysConfig>>,
    capture_next: Arc<AtomicBool>,
    rdp_guard: Arc<RdpSessionGuard>,
) {
    use std::mem::size_of;
    use windows::core::w;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Input::{
        GetRawInputData, RegisterRawInputDevices, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE,
        RAWINPUTHEADER, RIDEV_INPUTSINK, RID_INPUT, RIM_TYPEKEYBOARD, RIM_TYPEMOUSE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, RegisterClassW,
        TranslateMessage, HWND_MESSAGE, MSG, RI_KEY_BREAK, RI_MOUSE_BUTTON_4_DOWN,
        RI_MOUSE_BUTTON_4_UP, RI_MOUSE_BUTTON_5_DOWN, RI_MOUSE_BUTTON_5_UP, WINDOW_EX_STYLE,
        WINDOW_STYLE, WM_INPUT, WNDCLASSW,
    };

    struct LoopCtx {
        app: AppHandle,
        bindings: Arc<RwLock<HotkeysConfig>>,
        capture_next: Arc<AtomicBool>,
        rdp_guard: Arc<RdpSessionGuard>,
        ctrl_down: bool,
        alt_down: bool,
        shift_down: bool,
        ptt_active: bool,
        whisper_active: bool,
    }

    static mut CTX_PTR: *mut LoopCtx = std::ptr::null_mut();

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_INPUT && !CTX_PTR.is_null() {
            let ctx = &mut *CTX_PTR;
            let mut size = 0u32;
            let hdr_size = size_of::<RAWINPUTHEADER>() as u32;
            let _ = GetRawInputData(
                HRAWINPUT(lparam.0 as *mut _),
                RID_INPUT,
                None,
                &mut size,
                hdr_size,
            );
            if size > 0 && size <= 1024 {
                let mut buf = vec![0u8; size as usize];
                let copied = GetRawInputData(
                    HRAWINPUT(lparam.0 as *mut _),
                    RID_INPUT,
                    Some(buf.as_mut_ptr() as *mut _),
                    &mut size,
                    hdr_size,
                );
                if copied != u32::MAX {
                    let raw = &*(buf.as_ptr() as *const RAWINPUT);
                    // Ignore synthetic SendInput() events (hDevice == NULL) so remote RDP keystrokes
                    // can NEVER corrupt Host modifier state or falsely trigger the Host emergency kill-switch!
                    if raw.header.hDevice.is_invalid() {
                        return DefWindowProcW(hwnd, msg, wparam, lparam);
                    }
                    if raw.header.dwType == RIM_TYPEKEYBOARD.0 {
                        let kb = raw.data.keyboard;
                        let is_up = (kb.Flags as u32 & RI_KEY_BREAK) != 0;
                        let is_down = !is_up;
                        let vk = kb.VKey;

                        match vk {
                            0x11 | 0xA2 | 0xA3 => {
                                ctx.ctrl_down = is_down;
                                return DefWindowProcW(hwnd, msg, wparam, lparam);
                            }
                            0x12 | 0xA4 | 0xA5 => {
                                ctx.alt_down = is_down;
                                return DefWindowProcW(hwnd, msg, wparam, lparam);
                            }
                            0x10 | 0xA0 | 0xA1 => {
                                ctx.shift_down = is_down;
                                return DefWindowProcW(hwnd, msg, wparam, lparam);
                            }
                            _ => {}
                        }

                        // Hardwired RDP Emergency Kill-Switch: Physical Ctrl + Alt + Escape
                        if is_down && vk == 0x1B && ctx.ctrl_down && ctx.alt_down {
                            use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
                            let real_ctrl = (GetAsyncKeyState(0x11) as u16 & 0x8000) != 0;
                            let real_alt = (GetAsyncKeyState(0x12) as u16 & 0x8000) != 0;
                            if real_ctrl && real_alt && ctx.rdp_guard.is_active() {
                                let status = ctx.rdp_guard.revoke_all();
                                let _ = ctx.app.emit("rdp://killswitch", status);
                            }
                            return DefWindowProcW(hwnd, msg, wparam, lparam);
                        }

                        if let Some(code) = vk_to_js_code(vk) {
                            handle_input_event(ctx, "keyboard", &code, is_down);
                        }
                    } else if raw.header.dwType == RIM_TYPEMOUSE.0 {
                        let m = raw.data.mouse;
                        let flags = m.Anonymous.Anonymous.usButtonFlags as u32;
                        if (flags & RI_MOUSE_BUTTON_4_DOWN) != 0 {
                            handle_input_event(ctx, "mouse", "XButton1", true);
                        }
                        if (flags & RI_MOUSE_BUTTON_4_UP) != 0 {
                            handle_input_event(ctx, "mouse", "XButton1", false);
                        }
                        if (flags & RI_MOUSE_BUTTON_5_DOWN) != 0 {
                            handle_input_event(ctx, "mouse", "XButton2", true);
                        }
                        if (flags & RI_MOUSE_BUTTON_5_UP) != 0 {
                            handle_input_event(ctx, "mouse", "XButton2", false);
                        }
                    }
                }
            }
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    fn handle_input_event(ctx: &mut LoopCtx, device: &str, code: &str, is_down: bool) {
        if is_down && ctx.capture_next.swap(false, Ordering::SeqCst) {
            let mut mods = Vec::new();
            if ctx.ctrl_down {
                mods.push("Ctrl".into());
            }
            if ctx.alt_down {
                mods.push("Alt".into());
            }
            if ctx.shift_down {
                mods.push("Shift".into());
            }
            let _ = ctx.app.emit(
                "hotkey://captured",
                CapturedPayload {
                    device: device.into(),
                    code: code.into(),
                    modifiers: mods,
                },
            );
            return;
        }

        let cfg = ctx.bindings.read().clone();

        // Hold-style: PTT
        if cfg.ptt.device.eq_ignore_ascii_case(device) && cfg.ptt.code.eq_ignore_ascii_case(code) {
            if is_down
                && modifiers_match(&cfg.ptt.modifiers, ctx.ctrl_down, ctx.alt_down, ctx.shift_down)
                && !ctx.ptt_active
            {
                ctx.ptt_active = true;
                let _ = ctx.app.emit("ptt://state", PressedPayload { pressed: true });
            } else if !is_down && ctx.ptt_active {
                ctx.ptt_active = false;
                let _ = ctx.app.emit("ptt://state", PressedPayload { pressed: false });
            }
        }

        // Hold-style: Whisper
        if cfg.whisper.device.eq_ignore_ascii_case(device)
            && cfg.whisper.code.eq_ignore_ascii_case(code)
        {
            if is_down
                && modifiers_match(
                    &cfg.whisper.modifiers,
                    ctx.ctrl_down,
                    ctx.alt_down,
                    ctx.shift_down,
                )
                && !ctx.whisper_active
            {
                ctx.whisper_active = true;
                let _ = ctx
                    .app
                    .emit("whisper://state", PressedPayload { pressed: true });
            } else if !is_down && ctx.whisper_active {
                ctx.whisper_active = false;
                let _ = ctx
                    .app
                    .emit("whisper://state", PressedPayload { pressed: false });
            }
        }

        // Toggle actions on key down
        if is_down {
            let pairs = [
                (&cfg.toggle_mute, "toggle_mute"),
                (&cfg.toggle_deafen, "toggle_deafen"),
                (&cfg.toggle_clutch, "toggle_clutch"),
                (&cfg.toggle_overlay, "toggle_overlay"),
            ];
            for (binding, action) in pairs {
                if binding_matches(
                    binding,
                    device,
                    code,
                    ctx.ctrl_down,
                    ctx.alt_down,
                    ctx.shift_down,
                ) {
                    let _ = ctx.app.emit(
                        "hotkey://action",
                        ActionPayload {
                            action: action.into(),
                        },
                    );
                }
            }
        }
    }

    unsafe {
        let mut ctx = Box::new(LoopCtx {
            app,
            bindings,
            capture_next,
            rdp_guard,
            ctrl_down: false,
            alt_down: false,
            shift_down: false,
            ptt_active: false,
            whisper_active: false,
        });
        CTX_PTR = &mut *ctx as *mut LoopCtx;

        let hinstance = GetModuleHandleW(None).unwrap_or_default();
        let class_name = w!("HypoRawInputSink");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinstance.into(),
            lpszClassName: class_name,
            ..Default::default()
        };
        RegisterClassW(&wc);

        let Ok(hwnd) = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class_name,
            w!("HYPO RawInput"),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            None,
            hinstance,
            None,
        ) else {
            return;
        };

        let devices = [
            RAWINPUTDEVICE {
                usUsagePage: 0x01,
                usUsage: 0x06, // Keyboard
                dwFlags: RIDEV_INPUTSINK,
                hwndTarget: hwnd,
            },
            RAWINPUTDEVICE {
                usUsagePage: 0x01,
                usUsage: 0x02, // Mouse
                dwFlags: RIDEV_INPUTSINK,
                hwndTarget: hwnd,
            },
        ];
        let _ = RegisterRawInputDevices(&devices, size_of::<RAWINPUTDEVICE>() as u32);

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        CTX_PTR = std::ptr::null_mut();
    }
}
