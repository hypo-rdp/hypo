use parking_lot::Mutex;
use std::collections::HashMap;

#[derive(Default)]
pub struct AudioDuckingState {
    active: Mutex<bool>,
    saved_volumes: Mutex<HashMap<u32, f32>>,
}

impl AudioDuckingState {
    pub fn set_active(&self, enabled: bool, duck_percent: u8) -> Result<(), String> {
        let mut is_active = self.active.lock();
        if *is_active == enabled {
            return Ok(());
        }
        *is_active = enabled;

        #[cfg(windows)]
        {
            let mut saved = self.saved_volumes.lock();
            apply_windows_ducking(enabled, duck_percent, &mut saved)?;
        }
        #[cfg(not(windows))]
        {
            let _ = duck_percent;
        }
        Ok(())
    }
}

#[cfg(windows)]
fn apply_windows_ducking(
    enabled: bool,
    duck_percent: u8,
    saved: &mut HashMap<u32, f32>,
) -> Result<(), String> {
    use windows::core::Interface;
    use windows::Win32::Media::Audio::{
        eMultimedia, eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator,
        ISimpleAudioVolume, MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    let self_pid = std::process::id();
    let factor = (100.0 - duck_percent.clamp(10, 95) as f32) / 100.0;

    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let res = (|| -> windows::core::Result<()> {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let device = enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
            let mgr: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
            let session_enum = mgr.GetSessionEnumerator()?;
            let count = session_enum.GetCount()?;

            for i in 0..count {
                if let Ok(ctrl) = session_enum.GetSession(i) {
                    if let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() {
                        if let Ok(pid) = ctrl2.GetProcessId() {
                            if pid == 0 || pid == self_pid {
                                continue;
                            }
                            if let Ok(vol) = ctrl.cast::<ISimpleAudioVolume>() {
                                if enabled {
                                    if let Ok(cur) = vol.GetMasterVolume() {
                                        saved.entry(pid).or_insert(cur);
                                        let target = (cur * factor).clamp(0.02, 1.0);
                                        let _ = vol.SetMasterVolume(target, std::ptr::null());
                                    }
                                } else if let Some(orig) = saved.remove(&pid) {
                                    let _ = vol.SetMasterVolume(orig.clamp(0.0, 1.0), std::ptr::null());
                                }
                            }
                        }
                    }
                }
            }
            if !enabled {
                saved.clear();
            }
            Ok(())
        })();
        CoUninitialize();
        res.map_err(|e| format!("WASAPI ducking hatası: {e}"))
    }
}
