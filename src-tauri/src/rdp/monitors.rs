use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MonitorRect {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MonitorInfo {
    pub id: String,
    pub name: String,
    pub is_primary: bool,
    pub rect: MonitorRect,
    pub scale_factor: f64,
    #[serde(default)]
    pub thumbnail_data_url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VirtualDesktopRect {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

/// Maps normalized [0.0..1.0] coordinates inside a target monitor to Win32
/// MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_ABSOLUTE coordinates in [0..65535].
pub fn map_normalized_to_virtual_absolute(
    nx: f64,
    ny: f64,
    monitor: &MonitorRect,
    vdesk: VirtualDesktopRect,
) -> (i32, i32) {
    let cx = nx.clamp(0.0, 1.0);
    let cy = ny.clamp(0.0, 1.0);

    let px = monitor.left as f64 + cx * (monitor.width.max(1) - 1) as f64;
    let py = monitor.top as f64 + cy * (monitor.height.max(1) - 1) as f64;

    let v_w = (vdesk.width.max(1) - 1).max(1) as f64;
    let v_h = (vdesk.height.max(1) - 1).max(1) as f64;

    let abs_x = (((px - vdesk.left as f64) / v_w) * 65535.0)
        .round()
        .clamp(0.0, 65535.0) as i32;
    let abs_y = (((py - vdesk.top as f64) / v_h) * 65535.0)
        .round()
        .clamp(0.0, 65535.0) as i32;

    (abs_x, abs_y)
}

#[cfg(windows)]
pub fn get_virtual_desktop_rect() -> VirtualDesktopRect {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };
    unsafe {
        VirtualDesktopRect {
            left: GetSystemMetrics(SM_XVIRTUALSCREEN),
            top: GetSystemMetrics(SM_YVIRTUALSCREEN),
            width: GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1),
            height: GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1),
        }
    }
}

#[cfg(not(windows))]
pub fn get_virtual_desktop_rect() -> VirtualDesktopRect {
    VirtualDesktopRect {
        left: 0,
        top: 0,
        width: 1920,
        height: 1080,
    }
}

#[cfg(windows)]
pub fn list_monitors() -> Vec<MonitorInfo> {
    use std::mem::size_of;
    use windows::Win32::Foundation::{BOOL, LPARAM, RECT};
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW,
    };
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};

    unsafe extern "system" fn enum_proc(
        hmon: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        let list = &mut *(data.0 as *mut Vec<MonitorInfo>);
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(hmon, &mut info.monitorInfo as *mut _ as *mut _).as_bool() {
            let r = info.monitorInfo.rcMonitor;
            let is_primary = (info.monitorInfo.dwFlags & 1) != 0;
            let raw_name = &info.szDevice;
            let end = raw_name.iter().position(|&c| c == 0).unwrap_or(raw_name.len());
            let device_name = String::from_utf16_lossy(&raw_name[..end]);

            let mut dpi_x = 96u32;
            let mut dpi_y = 96u32;
            let _ = GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y);
            let scale_factor = (dpi_x as f64) / 96.0;

            let idx = list.len() + 1;
            let width = (r.right - r.left).max(1);
            let height = (r.bottom - r.top).max(1);
            list.push(MonitorInfo {
                id: format!("mon_{idx}"),
                name: if is_primary {
                    format!("Birincil Ekran ({width}x{height}) — {device_name}")
                } else {
                    format!("Ekran {idx} ({width}x{height}) — {device_name}")
                },
                is_primary,
                rect: MonitorRect {
                    left: r.left,
                    top: r.top,
                    width,
                    height,
                },
                scale_factor,
                thumbnail_data_url: None,
            });
        }
        BOOL(1)
    }

    let mut monitors: Vec<MonitorInfo> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            HDC::default(),
            None,
            Some(enum_proc),
            LPARAM(&mut monitors as *mut Vec<MonitorInfo> as isize),
        );
    }

    if monitors.is_empty() {
        let vd = get_virtual_desktop_rect();
        monitors.push(MonitorInfo {
            id: "mon_1".into(),
            name: format!("Birincil Ekran ({}x{})", vd.width, vd.height),
            is_primary: true,
            rect: MonitorRect {
                left: vd.left,
                top: vd.top,
                width: vd.width,
                height: vd.height,
            },
            scale_factor: 1.0,
            thumbnail_data_url: None,
        });
    }
    monitors
}

#[cfg(not(windows))]
pub fn list_monitors() -> Vec<MonitorInfo> {
    vec![MonitorInfo {
        id: "mon_1".into(),
        name: "Primary Display (1920x1080)".into(),
        is_primary: true,
        rect: MonitorRect {
            left: 0,
            top: 0,
            width: 1920,
            height: 1080,
        },
        scale_factor: 1.0,
        thumbnail_data_url: None,
    }]
}

#[cfg(windows)]
pub fn get_window_rect(hwnd_val: isize) -> Option<MonitorRect> {
    use std::mem::size_of;
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsWindow};

    if hwnd_val == 0 {
        return None;
    }
    let hwnd = HWND(hwnd_val as *mut core::ffi::c_void);
    unsafe {
        if !IsWindow(hwnd).as_bool() {
            return None;
        }
        let mut r = RECT::default();
        let ok = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut r as *mut RECT as *mut core::ffi::c_void,
            size_of::<RECT>() as u32,
        )
        .is_ok();
        if !ok && GetWindowRect(hwnd, &mut r).is_err() {
            return None;
        }
        let width = r.right - r.left;
        let height = r.bottom - r.top;
        if width < 16 || height < 16 {
            return None;
        }
        Some(MonitorRect {
            left: r.left,
            top: r.top,
            width,
            height,
        })
    }
}

#[cfg(not(windows))]
pub fn get_window_rect(_hwnd_val: isize) -> Option<MonitorRect> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_single_monitor_mapping() {
        let mon = MonitorRect {
            left: 0,
            top: 0,
            width: 1920,
            height: 1080,
        };
        let vd = VirtualDesktopRect {
            left: 0,
            top: 0,
            width: 1920,
            height: 1080,
        };
        assert_eq!(map_normalized_to_virtual_absolute(0.0, 0.0, &mon, vd), (0, 0));
        assert_eq!(
            map_normalized_to_virtual_absolute(1.0, 1.0, &mon, vd),
            (65535, 65535)
        );
        let (mx, my) = map_normalized_to_virtual_absolute(0.5, 0.5, &mon, vd);
        assert!((mx - 32768).abs() <= 1);
        assert!((my - 32768).abs() <= 1);
    }

    #[test]
    fn test_dual_monitor_with_negative_left_offset() {
        // Left monitor at [-1920, 0], Primary monitor at [0, 0], total virtual desktop 3840x1080
        let left_mon = MonitorRect {
            left: -1920,
            top: 0,
            width: 1920,
            height: 1080,
        };
        let right_mon = MonitorRect {
            left: 0,
            top: 0,
            width: 1920,
            height: 1080,
        };
        let vd = VirtualDesktopRect {
            left: -1920,
            top: 0,
            width: 3840,
            height: 1080,
        };

        assert_eq!(
            map_normalized_to_virtual_absolute(0.0, 0.0, &left_mon, vd),
            (0, 0)
        );
        let (rx_start, _) = map_normalized_to_virtual_absolute(0.0, 0.5, &right_mon, vd);
        assert!((rx_start - 32776).abs() < 30);
        assert_eq!(
            map_normalized_to_virtual_absolute(1.0, 1.0, &right_mon, vd),
            (65535, 65535)
        );
        // Out of range inputs clamp safely
        assert_eq!(
            map_normalized_to_virtual_absolute(-5.0, 99.0, &left_mon, vd),
            (0, 65535)
        );
    }
}
