use crate::ipc_stream::{LocalStreamHub, STREAM_TAG_WASAPI_AUDIO};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioSessionInfo {
    pub pid: u32,
    pub name: String,
    pub display_name: String,
}

#[derive(Default)]
pub struct WasapiLoopbackState {
    stop_flag: Mutex<Option<Arc<AtomicBool>>>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl WasapiLoopbackState {
    pub fn stop(&self) {
        if let Some(flag) = self.stop_flag.lock().take() {
            flag.store(true, Ordering::SeqCst);
        }
        if let Some(handle) = self.worker.lock().take() {
            let _ = handle.join();
        }
    }

    pub fn is_running(&self) -> bool {
        self.stop_flag
            .lock()
            .as_ref()
            .map(|f| !f.load(Ordering::SeqCst))
            .unwrap_or(false)
    }

    pub fn start(
        &self,
        target_pid: Option<u32>,
        channel: Channel<InvokeResponseBody>,
        stream_hub: Option<Arc<LocalStreamHub>>,
    ) -> Result<String, String> {
        self.stop();
        let stop = Arc::new(AtomicBool::new(false));
        *self.stop_flag.lock() = Some(stop.clone());

        #[cfg(windows)]
        {
            let mode_label = if let Some(pid) = target_pid {
                format!("Uygulama Sesi (PID {pid})")
            } else {
                "Tüm Sistem Sesi (WASAPI Loopback)".to_string()
            };
            let handle = std::thread::Builder::new()
                .name("hypo-wasapi-loopback".into())
                .spawn(move || {
                    if let Err(err) =
                        run_wasapi_capture_loop(target_pid, stop, channel, stream_hub)
                    {
                        eprintln!("[HYPO-WASAPI] Capture error: {err}");
                    }
                })
                .map_err(|e| format!("Ses yakalama iş parçacığı başlatılamadı: {e}"))?;
            *self.worker.lock() = Some(handle);
            Ok(mode_label)
        }
        #[cfg(not(windows))]
        {
            let _ = (target_pid, channel, stream_hub);
            Err("WASAPI Loopback yalnızca Windows'ta desteklenir".into())
        }
    }
}

/// Linear resampler converting interleaved f32 PCM from `src_rate`/`src_ch` to 48kHz stereo f32.
pub fn resample_to_48k_stereo(
    input: &[f32],
    src_ch: usize,
    src_rate: u32,
) -> Vec<f32> {
    if input.is_empty() || src_ch == 0 || src_rate == 0 {
        return Vec::new();
    }
    let src_frames = input.len() / src_ch;
    if src_frames == 0 {
        return Vec::new();
    }
    let target_rate = 48_000.0f64;
    let ratio = src_rate as f64 / target_rate;
    let out_frames = ((src_frames as f64) / ratio).round().max(1.0) as usize;
    let mut out = Vec::with_capacity(out_frames * 2);

    for i in 0..out_frames {
        let src_pos = (i as f64) * ratio;
        let idx0 = (src_pos.floor() as usize).min(src_frames - 1);
        let idx1 = (idx0 + 1).min(src_frames - 1);
        let frac = (src_pos - idx0 as f64) as f32;

        let l0 = input[idx0 * src_ch];
        let r0 = if src_ch >= 2 {
            input[idx0 * src_ch + 1]
        } else {
            l0
        };
        let l1 = input[idx1 * src_ch];
        let r1 = if src_ch >= 2 {
            input[idx1 * src_ch + 1]
        } else {
            l1
        };

        out.push(l0 + (l1 - l0) * frac);
        out.push(r0 + (r1 - r0) * frac);
    }
    out
}

#[cfg(windows)]
fn get_process_exe_name(pid: u32) -> Option<String> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = vec![0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok || len == 0 {
            return None;
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        std::path::Path::new(&full)
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.to_string())
    }
}

#[cfg(windows)]
pub fn list_audio_sessions() -> Vec<AudioSessionInfo> {
    use std::collections::HashSet;
    use windows::core::Interface;
    use windows::Win32::Media::Audio::{
        eMultimedia, eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator,
        MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    let mut result = Vec::new();
    let self_pid = std::process::id();
    let mut seen_pids = HashSet::new();

    unsafe {
        let com_initialized = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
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
                            if pid == 0 || pid == self_pid || !seen_pids.insert(pid) {
                                continue;
                            }
                            let exe = get_process_exe_name(pid)
                                .unwrap_or_else(|| format!("PID {pid}"));
                            let friendly = exe
                                .strip_suffix(".exe")
                                .or_else(|| exe.strip_suffix(".EXE"))
                                .unwrap_or(&exe)
                                .to_string();
                            result.push(AudioSessionInfo {
                                pid,
                                name: exe,
                                display_name: friendly,
                            });
                        }
                    }
                }
            }
            Ok(())
        })();
        let _ = res;
        if com_initialized {
            CoUninitialize();
        }
    }

    result.sort_by(|a, b| a.display_name.to_lowercase().cmp(&b.display_name.to_lowercase()));
    result
}

#[cfg(not(windows))]
pub fn list_audio_sessions() -> Vec<AudioSessionInfo> {
    vec![]
}

#[cfg(windows)]
fn activate_process_loopback_client(
    target_pid: u32,
) -> Result<windows::Win32::Media::Audio::IAudioClient, String> {
    use std::mem::size_of;
    use std::sync::{Condvar, Mutex as StdMutex};
    use windows::core::{implement, Interface, PROPVARIANT};
    use windows::Win32::Media::Audio::{
        ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
        IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
        IAudioClient, AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0,
        AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
    };

    #[repr(C)]
    struct RawBlobPropVariant {
        vt: u16,
        w_reserved1: u16,
        w_reserved2: u16,
        w_reserved3: u16,
        cb_size: u32,
        _pad: u32,
        p_blob_data: *mut u8,
    }

    #[implement(IActivateAudioInterfaceCompletionHandler)]
    struct CompletionHandler {
        done: Arc<(StdMutex<bool>, Condvar)>,
    }

    impl IActivateAudioInterfaceCompletionHandler_Impl for CompletionHandler_Impl {
        fn ActivateCompleted(
            &self,
            _op: Option<&IActivateAudioInterfaceAsyncOperation>,
        ) -> windows::core::Result<()> {
            let (lock, cvar) = &*self.done;
            let mut finished = lock.lock().unwrap_or_else(|e| e.into_inner());
            *finished = true;
            cvar.notify_all();
            Ok(())
        }
    }

    unsafe {
        let mut activation_params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: target_pid,
                    ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                },
            },
        };

        // VT_BLOB == 65
        let pv = RawBlobPropVariant {
            vt: 65,
            w_reserved1: 0,
            w_reserved2: 0,
            w_reserved3: 0,
            cb_size: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
            _pad: 0,
            p_blob_data: &mut activation_params as *mut _ as *mut u8,
        };

        let done = Arc::new((StdMutex::new(false), Condvar::new()));
        let handler: IActivateAudioInterfaceCompletionHandler =
            CompletionHandler { done: done.clone() }.into();

        let op = ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&pv as *const RawBlobPropVariant as *const PROPVARIANT),
            &handler,
        )
        .map_err(|e| format!("Process loopback başlatılamadı: {e}"))?;

        let (lock, cvar) = &*done;
        let mut finished = lock.lock().unwrap_or_else(|e| e.into_inner());
        let timeout = std::time::Duration::from_secs(3);
        while !*finished {
            let (guard, wait_res) = cvar
                .wait_timeout(finished, timeout)
                .unwrap_or_else(|e| e.into_inner());
            finished = guard;
            if wait_res.timed_out() {
                return Err("Process loopback zaman aşımına uğradı".into());
            }
        }

        let mut hr = windows::core::HRESULT(0);
        let mut unk = None;
        op.GetActivateResult(&mut hr, &mut unk)
            .map_err(|e| format!("ActivateResult hatası: {e}"))?;
        hr.ok().map_err(|e| format!("Process loopback HRESULT: {e}"))?;
        let unk = unk.ok_or_else(|| "IAudioClient alınamadı".to_string())?;
        unk.cast::<IAudioClient>()
            .map_err(|e| format!("IAudioClient cast hatası: {e}"))
    }
}

#[cfg(windows)]
fn run_wasapi_capture_loop(
    target_pid: Option<u32>,
    stop: Arc<AtomicBool>,
    channel: Channel<InvokeResponseBody>,
    stream_hub: Option<Arc<LocalStreamHub>>,
) -> Result<(), String> {
    use windows::Win32::Media::Audio::{
        eMultimedia, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
        MMDeviceEnumerator, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
        WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };

    const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

    unsafe {
        let com_initialized = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();

        let result = (|| -> Result<(), String> {
            let (audio_client, is_process_loopback) = if let Some(pid) = target_pid {
                match activate_process_loopback_client(pid) {
                    Ok(c) => (c, true),
                    Err(e) => {
                        eprintln!("[HYPO-WASAPI] Per-process loopback fallback to system: {e}");
                        let enumerator: IMMDeviceEnumerator =
                            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                                .map_err(|e| e.to_string())?;
                        let device = enumerator
                            .GetDefaultAudioEndpoint(eRender, eMultimedia)
                            .map_err(|e| e.to_string())?;
                        let client: IAudioClient = device
                            .Activate(CLSCTX_ALL, None)
                            .map_err(|e| e.to_string())?;
                        (client, false)
                    }
                }
            } else {
                let enumerator: IMMDeviceEnumerator =
                    CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                        .map_err(|e| e.to_string())?;
                let device = enumerator
                    .GetDefaultAudioEndpoint(eRender, eMultimedia)
                    .map_err(|e| e.to_string())?;
                let client: IAudioClient = device
                    .Activate(CLSCTX_ALL, None)
                    .map_err(|e| e.to_string())?;
                (client, false)
            };

            let (channels, sample_rate, bits_per_sample, is_float, free_ptr): (
                usize,
                u32,
                u16,
                bool,
                Option<*mut WAVEFORMATEX>,
            ) = if is_process_loopback {
                // Process loopback supports explicit 48kHz stereo f32 format directly
                let wf = WAVEFORMATEX {
                    wFormatTag: WAVE_FORMAT_IEEE_FLOAT,
                    nChannels: 2,
                    nSamplesPerSec: 48_000,
                    nAvgBytesPerSec: 48_000 * 2 * 4,
                    nBlockAlign: 8,
                    wBitsPerSample: 32,
                    cbSize: 0,
                };
                audio_client
                    .Initialize(
                        AUDCLNT_SHAREMODE_SHARED,
                        AUDCLNT_STREAMFLAGS_LOOPBACK,
                        200_000, // 20ms in 100ns units
                        0,
                        &wf,
                        None,
                    )
                    .map_err(|e| format!("Process Loopback Initialize hatası: {e}"))?;
                (2, 48_000, 32, true, None)
            } else {
                let wf_ptr = audio_client
                    .GetMixFormat()
                    .map_err(|e| format!("GetMixFormat hatası: {e}"))?;
                let wf = *wf_ptr;
                let ch = wf.nChannels as usize;
                let sr = wf.nSamplesPerSec;
                let bps = wf.wBitsPerSample;
                let is_flt = if wf.wFormatTag == WAVE_FORMAT_IEEE_FLOAT {
                    true
                } else if wf.wFormatTag == WAVE_FORMAT_EXTENSIBLE {
                    let ext = &*(wf_ptr as *const WAVEFORMATEXTENSIBLE);
                    // KSDATAFORMAT_SUBTYPE_IEEE_FLOAT data1 == 3
                    ext.SubFormat.data1 == 3
                } else {
                    false
                };
                audio_client
                    .Initialize(
                        AUDCLNT_SHAREMODE_SHARED,
                        AUDCLNT_STREAMFLAGS_LOOPBACK,
                        200_000,
                        0,
                        wf_ptr,
                        None,
                    )
                    .map_err(|e| format!("WASAPI Initialize hatası: {e}"))?;
                (ch, sr, bps, is_flt, Some(wf_ptr))
            };

            let capture: IAudioCaptureClient = audio_client
                .GetService()
                .map_err(|e| format!("IAudioCaptureClient alınamadı: {e}"))?;

            audio_client
                .Start()
                .map_err(|e| format!("WASAPI Start hatası: {e}"))?;

            let mut accum_stereo: Vec<f32> = Vec::with_capacity(4096);
            const FRAME_CHUNK_SAMPLES: usize = 960 * 2; // 20ms @ 48kHz stereo

            while !stop.load(Ordering::Relaxed) {
                std::thread::sleep(std::time::Duration::from_millis(8));
                loop {
                    let packet_len = match capture.GetNextPacketSize() {
                        Ok(l) => l,
                        Err(_) => break,
                    };
                    if packet_len == 0 {
                        break;
                    }
                    let mut data_ptr = std::ptr::null_mut();
                    let mut num_frames = 0u32;
                    let mut flags = 0u32;
                    if capture
                        .GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None)
                        .is_err()
                    {
                        break;
                    }

                    let sample_count = (num_frames as usize) * channels;
                    let is_silent = (flags & 0x2) != 0; // AUDCLNT_BUFFERFLAGS_SILENT
                    let mut f32_buf = Vec::with_capacity(sample_count);

                    if is_silent || data_ptr.is_null() {
                        f32_buf.resize(sample_count, 0.0f32);
                    } else if is_float && bits_per_sample == 32 {
                        let slice = std::slice::from_raw_parts(data_ptr as *const f32, sample_count);
                        f32_buf.extend_from_slice(slice);
                    } else if bits_per_sample == 16 {
                        let slice = std::slice::from_raw_parts(data_ptr as *const i16, sample_count);
                        for &s in slice {
                            f32_buf.push((s as f32) / 32768.0);
                        }
                    } else {
                        f32_buf.resize(sample_count, 0.0f32);
                    }

                    let _ = capture.ReleaseBuffer(num_frames);

                    let stereo_48k = if sample_rate == 48_000 && channels == 2 {
                        f32_buf
                    } else {
                        resample_to_48k_stereo(&f32_buf, channels, sample_rate)
                    };
                    accum_stereo.extend_from_slice(&stereo_48k);

                    while accum_stereo.len() >= FRAME_CHUNK_SAMPLES {
                        let chunk: Vec<f32> = accum_stereo.drain(..FRAME_CHUNK_SAMPLES).collect();
                        let mut bytes = Vec::with_capacity(chunk.len() * 4);
                        for sample in chunk {
                            bytes.extend_from_slice(&sample.to_le_bytes());
                        }
                        // Fast path: stream binary PCM over localhost WebSocket (0 eval / 0 fetch!),
                        // falling back to Tauri Channel only if WebSocket is not connected.
                        let sent_ws = stream_hub
                            .as_ref()
                            .map(|h| h.has_clients())
                            .unwrap_or(false);
                        if sent_ws {
                            if let Some(ref hub) = stream_hub {
                                hub.send_packet(STREAM_TAG_WASAPI_AUDIO, bytes, false);
                            }
                        } else if channel.send(InvokeResponseBody::Raw(bytes)).is_err() {
                            stop.store(true, Ordering::SeqCst);
                            break;
                        }
                    }
                }
            }

            let _ = audio_client.Stop();
            if let Some(ptr) = free_ptr {
                CoTaskMemFree(Some(ptr as *const _));
            }
            Ok(())
        })();

        if com_initialized {
            CoUninitialize();
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_resample_mono_44100_to_48000_stereo() {
        let mono_44k = vec![0.5f32; 441]; // 10ms mono
        let out = resample_to_48k_stereo(&mono_44k, 1, 44_100);
        // ~480 stereo frames = 960 floats
        assert!((out.len() as i32 - 960).abs() <= 4);
        assert!((out[0] - 0.5).abs() < 1e-4);
        assert!((out[1] - 0.5).abs() < 1e-4);
    }
}
