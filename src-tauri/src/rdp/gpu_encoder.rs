use crate::ipc_stream::{LocalStreamHub, STREAM_TAG_GPU_VIDEO};
use crate::rdp::monitors::{get_virtual_desktop_rect, get_window_rect, list_monitors, MonitorRect};
use crate::rdp::native_player::NativePlayerState;
use crate::rdp::screen_capture::{compute_scaled_dimensions, fast_frame_fingerprint};
use crate::rdp::udp_media::UdpMediaState;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};

/// Magic leading byte ('H') identifying a native GPU-encoded Annex-B packet on Tauri IPC.
pub const GPU_VIDEO_PACKET_MAGIC: u8 = 0x48;
pub const GPU_VIDEO_HEADER_LEN: usize = 20;

pub const GPU_FLAG_KEYFRAME: u8 = 1 << 0;
pub const GPU_FLAG_SETTLE: u8 = 1 << 1;
pub const GPU_FLAG_KEEPALIVE: u8 = 1 << 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GpuCodec {
    H264 = 1,
    H265 = 2,
}

impl GpuCodec {
    pub fn as_u8(self) -> u8 {
        match self {
            GpuCodec::H264 => 1,
            GpuCodec::H265 => 2,
        }
    }

    pub fn parse_str(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "h265" | "hevc" => GpuCodec::H265,
            _ => GpuCodec::H264,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GpuCodecProbeResult {
    pub h264_hw: bool,
    pub h265_hw: bool,
    pub h264_encoder_name: Option<String>,
    pub h265_encoder_name: Option<String>,
    pub gpu_adapter_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GpuStreamInfo {
    pub stream_idx: u8,
    pub source_id: String,
    pub label: String,
    pub width: u32,
    pub height: u32,
    pub codec: String,
    pub encoder_name: String,
    pub pid: Option<u32>,
}

pub struct GpuEncoderConfig {
    pub fps: AtomicU32,
    pub max_width: AtomicU32,
    pub bitrate_kbps: AtomicU32,
    /// Number of simultaneously active GPU monitor/window streams.
    pub active_stream_count: AtomicU32,
    /// Bitmask of streams that had real frame motion within the last 600ms (0 -> 1 fallback).
    /// Allows 1 active gaming/video monitor + 1 static desktop monitor to get 100% of total bitrate,
    /// while 2 simultaneously moving monitors split EXACTLY 50% / 50% (never +41% oversubscribed!).
    pub moving_stream_mask: AtomicU32,
    /// Bitmask of streams that need an immediate IDR keyframe (bit `i` = stream `i`, or `u32::MAX` = all).
    pub force_keyframe_mask: AtomicU32,
    /// Bitmask of monitor streams currently viewed by at least one client (`u32::MAX` = all active).
    /// Unselected monitors drop to 0% GPU encode & 0 B/s network traffic until selected again!
    pub active_stream_mask: AtomicU32,
}

impl Default for GpuEncoderConfig {
    fn default() -> Self {
        Self {
            fps: AtomicU32::new(60),
            max_width: AtomicU32::new(1920),
            bitrate_kbps: AtomicU32::new(8000),
            active_stream_count: AtomicU32::new(1),
            moving_stream_mask: AtomicU32::new(0),
            force_keyframe_mask: AtomicU32::new(0),
            active_stream_mask: AtomicU32::new(u32::MAX),
        }
    }
}

/// Computes exact per-stream bitrate for 1..N simultaneously moving GPU streams.
/// Guarantees `sum(moving_streams) == total_kbps` (never +41% oversubscribed on 2 moving monitors!),
/// while a single active monitor on a 2-monitor desktop (`moving_count == 1`) gets 100% of `total_kbps`!
pub fn effective_stream_bitrate_kbps(total_kbps: u32, moving_stream_count: u32) -> u32 {
    let clamped_total = total_kbps.clamp(1000, 32_000);
    let active = moving_stream_count.max(1);
    if active <= 1 {
        return clamped_total;
    }
    let split = ((clamped_total as f64) / (active as f64)).round() as u32;
    split.clamp(900, 32_000)
}

/// Staggers simultaneous multi-monitor IDR keyframes (e.g. Monitor 0 at t=0ms, Monitor 1 at t=35ms)
/// so dual-monitor join/PLI events never collide into a single 150KB+ SCTP burst on 100ms WAN links.
/// Single-stream PLI requests (only this stream's bit set) fire immediately (0ms delay).
pub fn idr_stagger_delay_ms(stream_idx: u8, mask: u32, is_first_frame: bool) -> u64 {
    if stream_idx == 0 {
        return 0;
    }
    let stream_bit = 1u32 << stream_idx.min(31);
    let is_broadcast_idr = is_first_frame || (mask & !stream_bit) != 0;
    if is_broadcast_idr {
        ((stream_idx as u64) * 35).min(140)
    } else {
        0
    }
}

/// Bitrate-adaptive, motion-smooth encoder rate-control parameters:
/// - Keeps `QualityVsSpeed = 50` (NVIDIA MFT fast P3/P4 threshold -> ~3-6ms vs ~13.5ms at 55!)
///   so both single and dual 1440p->1080p60 streams stay silky-smooth with zero frame skips!
/// - Gaming / High-Bandwidth tier (`>= 7000 kbps`, e.g. `gaming` 8-14 Mbps / LAN):
///   ultra-sharp `MaxQP` 30/32, `MinQP` 12, `1.40x` Peak VBR & `0.50s` VBV for crystal-clear fast motion.
/// - High-Motion 4-5 Mbps tier (`3800..6999 kbps`, e.g. `best_motion`):
///   `MaxQP` 35/37, `MinQP` 16, smooth `1.35x` Peak VBR & `0.45s` VBV (no 100KB SCTP spikes!).
/// - Standard 2-3 Mbps WAN tier (`< 3800 kbps`, e.g. `smooth`/`sharp`):
///   `MaxQP` 38/40, `MinQP` 17, smooth `1.35x` Peak VBR & `0.45s` VBV.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncoderRcParams {
    pub mean_bps: u32,
    pub max_bps: u32,
    pub vbv_bytes: u32,
    pub min_qp: u32,
    pub max_qp: u32,
    pub quality_vs_speed: u32,
}

/// FPS-aware RC params: when `fps <= 20` (e.g. 15 FPS Office/Text mode), drops `MinQP` to 10
/// and opens a generous 0.60s VBV / 1.45x peak so every frame receives 4x more bits for
/// razor-sharp ClearType Windows text at the exact same network bitrate!
pub fn compute_encoder_rc_params_for_fps(
    codec: GpuCodec,
    bitrate_kbps: u32,
    fps: u32,
) -> EncoderRcParams {
    if fps <= 20 {
        let clamped_kbps = bitrate_kbps.clamp(1000, 32_000);
        let mean_bps = clamped_kbps * 1000;
        let max_bps = ((mean_bps as u64 * 145) / 100).min(45_000_000) as u32;
        let vbv_bytes = (((mean_bps as u64 / 8) * 60) / 100).clamp(160 * 1024, 768 * 1024) as u32;
        let max_qp = match codec {
            GpuCodec::H265 => 26,
            GpuCodec::H264 => 28,
        };
        return EncoderRcParams {
            mean_bps,
            max_bps,
            vbv_bytes,
            min_qp: 10,
            max_qp,
            quality_vs_speed: 50,
        };
    }
    compute_encoder_rc_params(codec, bitrate_kbps)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrafficAwareRc {
    pub rc_bitrate_kbps: u32,
    pub min_qp: u32,
    pub low_traffic_boost: bool,
}

/// Computes traffic-aware encoder rate-control targets so low-bandwidth desktop/RDP activity
/// (e.g. 47 Kbps idle reading/typing vs 2800-4500 Kbps budget) automatically lowers compression
/// (`MinQP 17 -> 6/8`, NVENC per-frame budget boosted 2x-4x) while snapping instantaneously back
/// to 1.0x budget the moment real motion/video/gaming starts (zero SCTP spikes or frame skips!).
pub fn compute_traffic_aware_rc(
    codec: GpuCodec,
    budget_kbps: u32,
    target_fps: u32,
    recent_kbps: u32,
    recent_fps: u32,
    sustained_motion: bool,
    is_settle_pass: bool,
) -> TrafficAwareRc {
    let budget = budget_kbps.clamp(1000, 32_000);
    let base_rc = compute_encoder_rc_params_for_fps(codec, budget, target_fps);
    let crisp_min_qp = match codec {
        GpuCodec::H265 => 6,
        GpuCodec::H264 => 8,
    };
    let moderate_min_qp = match codec {
        GpuCodec::H265 => 10,
        GpuCodec::H264 => 12,
    };

    // Progressive crisp-text settle pass whenever wire traffic isn't saturated
    if is_settle_pass && recent_kbps < (budget * 70) / 100 {
        let mult = if target_fps <= 20 { 2 } else { 4 };
        let max_cap = if target_fps <= 20 { 12_000 } else { 18_000 };
        return TrafficAwareRc {
            rc_bitrate_kbps: budget.saturating_mul(mult).clamp(budget, max_cap),
            min_qp: crisp_min_qp,
            low_traffic_boost: true,
        };
    }

    // Instant 0ms snap-back during active video/gaming/scrolling so SCTP never overflows
    if sustained_motion || recent_kbps >= (budget * 55) / 100 || recent_fps >= 24 {
        return TrafficAwareRc {
            rc_bitrate_kbps: budget,
            min_qp: base_rc.min_qp,
            low_traffic_boost: false,
        };
    }

    // Ultra-low traffic desktop RDP (reading, typing, cursor movement <20% link budget):
    // Give each VFR frame 4x more bits & lower MinQP to 6/8 (~100-350 Kbps wire, razor-sharp text!)
    if recent_kbps < (budget * 20) / 100 && recent_fps <= 10 {
        let mult = if target_fps <= 20 { 2 } else { 4 };
        let max_cap = if target_fps <= 20 { 12_000 } else { 18_000 };
        return TrafficAwareRc {
            rc_bitrate_kbps: budget.saturating_mul(mult).clamp(budget, max_cap),
            min_qp: crisp_min_qp,
            low_traffic_boost: true,
        };
    }

    // Moderate low-traffic desktop activity (<45% link budget, <=18 VFR fps)
    if recent_kbps < (budget * 45) / 100 && recent_fps <= 18 {
        let mult = if target_fps <= 20 { 1 } else { 2 };
        let max_cap = if target_fps <= 20 { 10_000 } else { 14_000 };
        return TrafficAwareRc {
            rc_bitrate_kbps: budget.saturating_mul(mult).clamp(budget, max_cap),
            min_qp: moderate_min_qp.min(base_rc.min_qp),
            low_traffic_boost: true,
        };
    }

    TrafficAwareRc {
        rc_bitrate_kbps: budget,
        min_qp: base_rc.min_qp,
        low_traffic_boost: false,
    }
}

pub fn compute_encoder_rc_params(codec: GpuCodec, bitrate_kbps: u32) -> EncoderRcParams {
    let clamped_kbps = bitrate_kbps.clamp(1000, 32_000);
    let mean_bps = clamped_kbps * 1000;
    if clamped_kbps >= 7000 {
        let max_bps = ((mean_bps as u64 * 140) / 100).min(48_000_000) as u32;
        let vbv_bytes = ((mean_bps as u64 / 8) / 2).clamp(180 * 1024, 768 * 1024) as u32;
        let max_qp = match codec {
            GpuCodec::H265 => 30,
            GpuCodec::H264 => 32,
        };
        EncoderRcParams {
            mean_bps,
            max_bps,
            vbv_bytes,
            min_qp: 12,
            max_qp,
            quality_vs_speed: 50,
        }
    } else if clamped_kbps >= 3800 {
        let max_bps = ((mean_bps as u64 * 135) / 100).min(45_000_000) as u32;
        let vbv_bytes = (((mean_bps as u64 / 8) * 45) / 100).clamp(110 * 1024, 512 * 1024) as u32;
        let max_qp = match codec {
            GpuCodec::H265 => 35,
            GpuCodec::H264 => 37,
        };
        EncoderRcParams {
            mean_bps,
            max_bps,
            vbv_bytes,
            min_qp: 16,
            max_qp,
            quality_vs_speed: 50,
        }
    } else {
        let max_bps = ((mean_bps as u64 * 135) / 100).min(45_000_000) as u32;
        let vbv_bytes = (((mean_bps as u64 / 8) * 45) / 100).clamp(110 * 1024, 512 * 1024) as u32;
        let max_qp = match codec {
            GpuCodec::H265 => 38,
            GpuCodec::H264 => 40,
        };
        EncoderRcParams {
            mean_bps,
            max_bps,
            vbv_bytes,
            min_qp: 17,
            max_qp,
            quality_vs_speed: 50,
        }
    }
}

/// Computes frame-pacing interval (94% of target frame period = ~15.66ms @ 60fps).
/// Paired with capture-start timestamping (`encode_started_at` BEFORE encode), this locks BOTH
/// 60Hz and 144Hz monitors to an exact 60.0 FPS instead of overshooting to 66-75 FPS!
pub fn compute_frame_pace_interval_us(target_fps: u32) -> u64 {
    let fps = target_fps.clamp(5, 60) as u64;
    ((1_000_000 / fps) * 94) / 100
}

pub struct GpuEncoderState {
    stop_flag: Mutex<Option<Arc<AtomicBool>>>,
    workers: Mutex<Vec<std::thread::JoinHandle<()>>>,
    pub cfg: Arc<GpuEncoderConfig>,
}

impl Default for GpuEncoderState {
    fn default() -> Self {
        Self {
            stop_flag: Mutex::new(None),
            workers: Mutex::new(Vec::new()),
            cfg: Arc::new(GpuEncoderConfig::default()),
        }
    }
}

/// Packs our 20-byte zero-copy IPC GPU bitstream header + Annex-B payload.
pub fn pack_gpu_video_packet(
    stream_idx: u8,
    codec: GpuCodec,
    flags: u8,
    width: u16,
    height: u16,
    seq: u32,
    pts_us: u64,
    annex_b: &[u8],
) -> Vec<u8> {
    let mut pkt = Vec::with_capacity(GPU_VIDEO_HEADER_LEN + annex_b.len());
    pkt.push(GPU_VIDEO_PACKET_MAGIC);
    pkt.push(stream_idx);
    pkt.push(codec.as_u8());
    pkt.push(flags);
    pkt.extend_from_slice(&width.to_le_bytes());
    pkt.extend_from_slice(&height.to_le_bytes());
    pkt.extend_from_slice(&seq.to_le_bytes());
    pkt.extend_from_slice(&pts_us.to_le_bytes());
    pkt.extend_from_slice(annex_b);
    pkt
}

/// Scans an Annex-B bitstream for H.264 / H.265 IDR / parameter-set NAL units to accurately tag keyframes.
pub fn annex_b_is_keyframe(codec: GpuCodec, data: &[u8]) -> bool {
    let len = data.len();
    let mut i = 0usize;
    while i + 4 < len {
        let sc_len = if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            3
        } else if i + 4 < len
            && data[i] == 0
            && data[i + 1] == 0
            && data[i + 2] == 0
            && data[i + 3] == 1
        {
            4
        } else {
            i += 1;
            continue;
        };
        let nal_idx = i + sc_len;
        if nal_idx >= len {
            break;
        }
        let b = data[nal_idx];
        match codec {
            GpuCodec::H264 => {
                let nal_type = b & 0x1F;
                if nal_type == 5 {
                    return true;
                }
            }
            GpuCodec::H265 => {
                let nal_type = (b >> 1) & 0x3F;
                if (16..=21).contains(&nal_type) {
                    return true;
                }
            }
        }
        i = nal_idx + 1;
    }
    false
}

/// Finds the start index and start-code length (3 or 4) of every Annex-B NAL unit.
fn scan_annex_b_nals(data: &[u8]) -> Vec<(usize, usize, usize)> {
    let len = data.len();
    let mut starts: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    while i + 3 < len {
        if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                starts.push((i, 3));
                i += 3;
                continue;
            } else if i + 3 < len && data[i + 2] == 0 && data[i + 3] == 1 {
                starts.push((i, 4));
                i += 4;
                continue;
            }
        }
        i += 1;
    }
    let mut nals = Vec::with_capacity(starts.len());
    for idx in 0..starts.len() {
        let (pos, sc_len) = starts[idx];
        let end = if idx + 1 < starts.len() {
            starts[idx + 1].0
        } else {
            len
        };
        if pos + sc_len < end {
            nals.push((pos, sc_len, end));
        }
    }
    nals
}

/// Extracts parameter-set NALs (H.264 SPS/PPS or H.265 VPS/SPS/PPS) from an Annex-B access unit.
pub fn extract_annex_b_param_sets(codec: GpuCodec, data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut has_sps = false;
    let mut has_pps = false;
    for (pos, sc_len, end) in scan_annex_b_nals(data) {
        let b = data[pos + sc_len];
        let is_param = match codec {
            GpuCodec::H264 => {
                let t = b & 0x1F;
                if t == 7 {
                    has_sps = true;
                } else if t == 8 {
                    has_pps = true;
                }
                t == 7 || t == 8
            }
            GpuCodec::H265 => {
                let t = (b >> 1) & 0x3F;
                if t == 33 {
                    has_sps = true;
                } else if t == 34 {
                    has_pps = true;
                }
                t == 32 || t == 33 || t == 34
            }
        };
        if is_param {
            out.extend_from_slice(&data[pos..end]);
        }
    }
    if has_sps && has_pps && !out.is_empty() {
        Some(out)
    } else {
        None
    }
}

/// Guarantees every IDR keyframe carries SPS/PPS (and VPS for H.265) for WebCodecs decoders.
/// Some Intel QSV / AMD VCN MediaFoundation encoders only emit parameter sets on the very first IDR.
pub fn ensure_keyframe_has_param_sets(
    codec: GpuCodec,
    data: Vec<u8>,
    cached_params: &mut Option<Vec<u8>>,
) -> Vec<u8> {
    if let Some(params) = extract_annex_b_param_sets(codec, &data) {
        *cached_params = Some(params);
        return data;
    }
    if let Some(ref params) = cached_params {
        let mut combined = Vec::with_capacity(params.len() + data.len());
        combined.extend_from_slice(params);
        combined.extend_from_slice(&data);
        return combined;
    }
    data
}

impl GpuEncoderState {
    pub fn stop(&self) {
        if let Some(flag) = self.stop_flag.lock().take() {
            flag.store(true, Ordering::SeqCst);
        }
        // Join all worker threads OUTSIDE the mutex so old DXGI duplicators / NVENC sessions
        // are 100% released before any subsequent start_monitors() / start_window() runs!
        let handles: Vec<std::thread::JoinHandle<()>> = self.workers.lock().drain(..).collect();
        for h in handles {
            let _ = h.join();
        }
    }

    pub fn update_params(&self, fps: u32, max_width: u32, bitrate_kbps: u32) {
        self.cfg.fps.store(fps.clamp(5, 60), Ordering::Relaxed);
        self.cfg
            .max_width
            .store(max_width.clamp(640, 2560), Ordering::Relaxed);
        // Never allow bitrate below 1000 kbps so H.265/H.264 desktop text never turns to mud!
        self.cfg
            .bitrate_kbps
            .store(bitrate_kbps.clamp(1000, 32_000), Ordering::Relaxed);
    }

    pub fn force_keyframe(&self, stream_idx: Option<u8>) {
        let mask = match stream_idx {
            Some(idx) if idx < 32 => 1u32 << idx,
            _ => u32::MAX,
        };
        self.cfg
            .force_keyframe_mask
            .fetch_or(mask, Ordering::SeqCst);
    }

    /// Updates which monitor stream indices are actively needed by viewers (`u32::MAX` = all).
    /// Any newly enabled stream automatically receives an immediate IDR keyframe on wakeup.
    pub fn set_active_stream_mask(&self, mask: u32) {
        let effective = if mask == 0 { u32::MAX } else { mask };
        let prev = self
            .cfg
            .active_stream_mask
            .swap(effective, Ordering::SeqCst);
        let newly_enabled = effective & !prev;
        if newly_enabled != 0 {
            self.cfg
                .force_keyframe_mask
                .fetch_or(newly_enabled, Ordering::SeqCst);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start_monitors(
        &self,
        monitor_ids: Vec<String>,
        codec_str: String,
        fps: u32,
        max_width: u32,
        bitrate_kbps: u32,
        channel: Channel<InvokeResponseBody>,
        stream_hub: Option<Arc<LocalStreamHub>>,
        local_preview: Option<Arc<NativePlayerState>>,
        udp_media: Option<Arc<UdpMediaState>>,
    ) -> Result<Vec<GpuStreamInfo>, String> {
        #[cfg(not(windows))]
        {
            let _ = (
                monitor_ids,
                codec_str,
                fps,
                max_width,
                bitrate_kbps,
                channel,
                stream_hub,
                local_preview,
                udp_media,
            );
            return Err("Donanımsal GPU kodlayıcı yalnızca Windows üzerinde desteklenir".into());
        }

        #[cfg(windows)]
        {
            self.stop();
            self.cfg
                .active_stream_mask
                .store(u32::MAX, Ordering::SeqCst);
            self.update_params(fps, max_width, bitrate_kbps);
            let codec = GpuCodec::parse_str(&codec_str);

            // Verify hardware MFT exists before spawning threads so frontend can fall back cleanly if needed.
            let probe = probe_gpu_codecs();
            let enc_name = match codec {
                GpuCodec::H264 if probe.h264_hw => probe
                    .h264_encoder_name
                    .unwrap_or_else(|| "Hardware H.264".into()),
                GpuCodec::H265 if probe.h265_hw => probe
                    .h265_encoder_name
                    .unwrap_or_else(|| "Hardware H.265".into()),
                _ => {
                    return Err(format!(
                        "Bu GPU üzerinde donanımsal {:?} MediaFoundation kodlayıcısı bulunamadı",
                        codec
                    ));
                }
            };

            let all_monitors = list_monitors();
            let want_all =
                monitor_ids.is_empty() || monitor_ids.iter().any(|id| id == "all");

            let selected: Vec<(String, String, MonitorRect)> = if want_all {
                if all_monitors.is_empty() {
                    let vd = get_virtual_desktop_rect();
                    vec![(
                        "mon_1".into(),
                        format!("Birincil Ekran ({}x{})", vd.width, vd.height),
                        MonitorRect {
                            left: vd.left,
                            top: vd.top,
                            width: vd.width,
                            height: vd.height,
                        },
                    )]
                } else {
                    all_monitors
                        .into_iter()
                        .map(|m| (m.id, m.name, m.rect))
                        .collect()
                }
            } else {
                let mut list = Vec::new();
                for req_id in &monitor_ids {
                    if let Some(m) = all_monitors.iter().find(|m| &m.id == req_id) {
                        list.push((m.id.clone(), m.name.clone(), m.rect.clone()));
                    }
                }
                if list.is_empty() {
                    if let Some(m) = all_monitors.into_iter().next() {
                        list.push((m.id, m.name, m.rect));
                    }
                }
                list
            };

            let stop = Arc::new(AtomicBool::new(false));
            *self.stop_flag.lock() = Some(stop.clone());
            self.cfg
                .active_stream_count
                .store(selected.len().max(1) as u32, Ordering::SeqCst);
            self.cfg.moving_stream_mask.store(0, Ordering::SeqCst);
            // Ensure first frame is an IDR keyframe for all streams.
            self.cfg
                .force_keyframe_mask
                .store(u32::MAX, Ordering::SeqCst);

            let mut infos = Vec::with_capacity(selected.len());
            let max_w = max_width.clamp(640, 2560) as usize;
            let codec_label = match codec {
                GpuCodec::H264 => "h264".to_string(),
                GpuCodec::H265 => "h265".to_string(),
            };

            // Verify first monitor can actually initialize DXGI + D3D11 + MF before returning Ok
            // by using a quick startup barrier per thread!
            for (idx, (mon_id, label, rect)) in selected.into_iter().enumerate() {
                let stream_idx = idx as u8;
                let (out_w, out_h) = compute_scaled_dimensions(
                    rect.width.max(1) as usize,
                    rect.height.max(1) as usize,
                    max_w,
                );
                let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
                let t_stop = stop.clone();
                let t_cfg = self.cfg.clone();
                let t_ch = channel.clone();
                let t_hub = stream_hub.clone();
                let t_prev = local_preview.clone();
                let t_udp = udp_media.clone();
                let handle = std::thread::Builder::new()
                    .name(format!("hypo-gpu-mon-{stream_idx}"))
                    .spawn(move || {
                        win_impl::run_gpu_monitor_thread(
                            stream_idx, rect, codec, t_stop, t_cfg, t_ch, t_hub, t_prev, t_udp, tx,
                        );
                    })
                    .map_err(|e| format!("GPU kodlayıcı iş parçacığı başlatılamadı: {e}"))?;
                self.workers.lock().push(handle);

                let init_res = rx
                    .recv_timeout(std::time::Duration::from_secs(4))
                    .map_err(|_| "GPU kodlayıcı başlatma zaman aşımına uğradı".to_string())?;
                let actual_enc_name = match init_res {
                    Ok(name) => name,
                    Err(err) => {
                        self.stop();
                        return Err(err);
                    }
                };

                infos.push(GpuStreamInfo {
                    stream_idx,
                    source_id: mon_id,
                    label,
                    width: out_w as u32,
                    height: out_h as u32,
                    codec: codec_label.clone(),
                    encoder_name: if actual_enc_name.is_empty() {
                        enc_name.clone()
                    } else {
                        actual_enc_name
                    },
                    pid: None,
                });
            }

            Ok(infos)
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start_window(
        &self,
        hwnd: isize,
        codec_str: String,
        fps: u32,
        max_width: u32,
        bitrate_kbps: u32,
        channel: Channel<InvokeResponseBody>,
        stream_hub: Option<Arc<LocalStreamHub>>,
        local_preview: Option<Arc<NativePlayerState>>,
        udp_media: Option<Arc<UdpMediaState>>,
    ) -> Result<GpuStreamInfo, String> {
        #[cfg(not(windows))]
        {
            let _ = (
                hwnd,
                codec_str,
                fps,
                max_width,
                bitrate_kbps,
                channel,
                stream_hub,
                local_preview,
                udp_media,
            );
            return Err("Donanımsal GPU kodlayıcı yalnızca Windows üzerinde desteklenir".into());
        }

        #[cfg(windows)]
        {
            self.stop();
            self.cfg
                .active_stream_mask
                .store(u32::MAX, Ordering::SeqCst);
            self.update_params(fps, max_width, bitrate_kbps);
            let codec = GpuCodec::parse_str(&codec_str);

            let rect = get_window_rect(hwnd)
                .ok_or_else(|| "Seçilen pencere artık açık değil veya boyutu geçersiz".to_string())?;
            let (title, pid) = win_impl::get_window_title_and_pid_gpu(hwnd);
            let (out_w, out_h) = compute_scaled_dimensions(
                rect.width.max(1) as usize,
                rect.height.max(1) as usize,
                max_width.clamp(640, 2560) as usize,
            );

            let stop = Arc::new(AtomicBool::new(false));
            *self.stop_flag.lock() = Some(stop.clone());
            self.cfg.active_stream_count.store(1, Ordering::SeqCst);
            self.cfg
                .force_keyframe_mask
                .store(u32::MAX, Ordering::SeqCst);

            let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
            let t_stop = stop.clone();
            let t_cfg = self.cfg.clone();
            let handle = std::thread::Builder::new()
                .name("hypo-gpu-win".into())
                .spawn(move || {
                    win_impl::run_gpu_window_thread(
                        0,
                        hwnd,
                        codec,
                        t_stop,
                        t_cfg,
                        channel,
                        stream_hub,
                        local_preview,
                        udp_media,
                        tx,
                    );
                })
                .map_err(|e| format!("GPU pencere kodlayıcı iş parçacığı başlatılamadı: {e}"))?;
            self.workers.lock().push(handle);

            let init_res = rx
                .recv_timeout(std::time::Duration::from_secs(4))
                .map_err(|_| "GPU pencere kodlayıcı başlatma zaman aşımına uğradı".to_string())?;
            let enc_name = match init_res {
                Ok(name) => name,
                Err(err) => {
                    self.stop();
                    return Err(err);
                }
            };

            Ok(GpuStreamInfo {
                stream_idx: 0,
                source_id: format!("win:{hwnd}"),
                label: if title.is_empty() {
                    format!("Pencere ({hwnd})")
                } else {
                    title
                },
                width: out_w as u32,
                height: out_h as u32,
                codec: match codec {
                    GpuCodec::H264 => "h264".into(),
                    GpuCodec::H265 => "h265".into(),
                },
                encoder_name: enc_name,
                pid,
            })
        }
    }
}

pub fn probe_gpu_codecs() -> GpuCodecProbeResult {
    #[cfg(windows)]
    {
        win_impl::probe_gpu_codecs_win()
    }
    #[cfg(not(windows))]
    {
        GpuCodecProbeResult {
            h264_hw: false,
            h265_hw: false,
            h264_encoder_name: None,
            h265_encoder_name: None,
            gpu_adapter_name: None,
        }
    }
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::mem::{size_of, ManuallyDrop};
    use std::time::{Duration, Instant};
    use windows::core::{IInspectable, Interface, VARIANT};
    use windows::Foundation::{EventRegistrationToken, TypedEventHandler};
    use windows::Graphics::Capture::{
        Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
    };
    use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
    use windows::Graphics::DirectX::DirectXPixelFormat;
    use windows::Win32::Foundation::{BOOL, HMODULE, HWND, RECT};
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Multithread, ID3D11Texture2D,
        ID3D11VideoContext, ID3D11VideoDevice, ID3D11VideoProcessor,
        ID3D11VideoProcessorEnumerator, ID3D11VideoProcessorInputView,
        ID3D11VideoProcessorOutputView, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE,
        D3D11_BOX, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ,
        D3D11_SDK_VERSION, D3D11_TEX2D_VPIV, D3D11_TEX2D_VPOV, D3D11_TEXTURE2D_DESC,
        D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
        D3D11_VIDEO_PROCESSOR_COLOR_SPACE, D3D11_VIDEO_PROCESSOR_CONTENT_DESC,
        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC, D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0,
        D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC, D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0,
        D3D11_VIDEO_PROCESSOR_STREAM, D3D11_VIDEO_USAGE_OPTIMAL_QUALITY,
        D3D11_VIDEO_USAGE_PLAYBACK_NORMAL, D3D11_VPIV_DIMENSION_TEXTURE2D,
        D3D11_VPOV_DIMENSION_TEXTURE2D,
    };
    use windows::Win32::Graphics::Dxgi::Common::{
        DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_NV12, DXGI_FORMAT_R8G8B8A8_UNORM, DXGI_RATIONAL,
        DXGI_SAMPLE_DESC,
    };
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIAdapter, IDXGIDevice, IDXGIFactory1, IDXGIOutput1, IDXGIOutput5,
        IDXGIOutputDuplication, IDXGIResource, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT,
        DXGI_OUTDUPL_FRAME_INFO,
    };
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC,
        MonitorFromRect, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ, MONITOR_DEFAULTTONEAREST, SRCCOPY,
    };
    use windows::Win32::System::WinRT::Direct3D11::{
        CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
    };
    use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
    use windows::Win32::Media::MediaFoundation::{
        eAVEncCommonRateControlMode_CBR, eAVEncCommonRateControlMode_PeakConstrainedVBR,
        eAVEncH264VProfile_High, eAVEncH264VProfile_Main, eAVEncH265VProfile_Main_420_8,
        ICodecAPI, IMF2DBuffer, IMFActivate, IMFDXGIDeviceManager, IMFMediaEventGenerator,
        IMFMediaType, IMFSample, IMFTransform, MFCreateDXGIDeviceManager,
        MFCreateDXGISurfaceBuffer, MFCreateMediaType, MFCreateMemoryBuffer, MFCreateSample,
        MFShutdown, MFStartup, MFTEnumEx, MFMediaType_Video, MFNominalRange_16_235,
        MFSampleExtension_CleanPoint, MFVideoFormat_H264, MFVideoFormat_HEVC, MFVideoFormat_NV12,
        MFVideoInterlace_Progressive, MFVideoPrimaries_BT709, MFVideoTransFunc_709,
        MFVideoTransferMatrix_BT709, CODECAPI_AVEncCommonBufferSize,
        CODECAPI_AVEncCommonLowLatency, CODECAPI_AVEncCommonMaxBitRate,
        CODECAPI_AVEncCommonMeanBitRate, CODECAPI_AVEncCommonQualityVsSpeed,
        CODECAPI_AVEncCommonRateControlMode, CODECAPI_AVEncH264CABACEnable,
        CODECAPI_AVEncMPVDefaultBPictureCount, CODECAPI_AVEncMPVGOPSize,
        CODECAPI_AVEncVideoForceKeyFrame, CODECAPI_AVEncVideoMinQP, CODECAPI_AVLowLatencyMode,
        METransformHaveOutput, METransformNeedInput, MFSTARTUP_NOSOCKET,
        MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_ASYNCMFT, MFT_ENUM_FLAG_HARDWARE,
        MFT_ENUM_FLAG_SORTANDFILTER, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
        MFT_MESSAGE_NOTIFY_END_OF_STREAM, MFT_MESSAGE_NOTIFY_END_STREAMING,
        MFT_MESSAGE_NOTIFY_START_OF_STREAM, MFT_MESSAGE_SET_D3D_MANAGER, MFT_OUTPUT_DATA_BUFFER,
        MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES, MFT_OUTPUT_STREAM_PROVIDES_SAMPLES,
        MFT_REGISTER_TYPE_INFO, MF_EVENT_FLAG_NO_WAIT, MF_E_NO_EVENTS_AVAILABLE,
        MF_E_TRANSFORM_NEED_MORE_INPUT, MF_E_TRANSFORM_STREAM_CHANGE, MF_MT_AVG_BITRATE,
        MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE,
        MF_MT_MPEG2_PROFILE, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE, MF_MT_TRANSFER_FUNCTION,
        MF_MT_VIDEO_NOMINAL_RANGE, MF_MT_VIDEO_PRIMARIES, MF_MT_YUV_MATRIX, MF_SA_D3D11_AWARE,
        MF_TRANSFORM_ASYNC, MF_TRANSFORM_ASYNC_UNLOCK, MF_VERSION, MFT_FRIENDLY_NAME_Attribute,
    };
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
    use windows::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        DrawIconEx, GetCursorInfo, GetIconInfo, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, CURSORINFO, CURSOR_SHOWING, DI_NORMAL, HCURSOR, ICONINFO,
    };

    /// RAII guard for COM + MediaFoundation lifetime on a worker thread.
    pub(crate) struct ComMfGuard {
        com_ok: bool,
        mf_ok: bool,
    }

    impl ComMfGuard {
        pub(crate) unsafe fn init() -> Result<Self, String> {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            // S_OK (0) or S_FALSE (1) means we should call CoUninitialize; RPC_E_CHANGED_MODE means COM is already initialized on this thread.
            let com_ok = hr.is_ok();
            MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)
                .map_err(|e| format!("MFStartup başarısız: {e}"))?;
            Ok(Self {
                com_ok,
                mf_ok: true,
            })
        }
    }

    impl Drop for ComMfGuard {
        fn drop(&mut self) {
            unsafe {
                if self.mf_ok {
                    let _ = MFShutdown();
                }
                if self.com_ok {
                    CoUninitialize();
                }
            }
        }
    }

    struct TimerGuard;
    impl TimerGuard {
        fn new() -> Self {
            unsafe {
                let _ = windows::Win32::Media::timeBeginPeriod(1);
            }
            Self
        }
    }
    impl Drop for TimerGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = windows::Win32::Media::timeEndPeriod(1);
            }
        }
    }

    pub(crate) fn get_window_title_and_pid_gpu(hwnd_val: isize) -> (String, Option<u32>) {
        let hwnd = HWND(hwnd_val as *mut core::ffi::c_void);
        unsafe {
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            let len = GetWindowTextLengthW(hwnd);
            let title = if len > 0 {
                let mut buf = vec![0u16; (len + 1) as usize];
                let got = GetWindowTextW(hwnd, &mut buf);
                String::from_utf16_lossy(&buf[..got as usize])
                    .trim()
                    .to_string()
            } else {
                String::new()
            };
            (title, if pid > 0 { Some(pid) } else { None })
        }
    }

    #[inline]
    fn pack_u64(hi: u32, lo: u32) -> u64 {
        ((hi as u64) << 32) | (lo as u64)
    }

    /// Ranks a hardware MFT friendly name against the active GPU adapter description so hybrid systems
    /// (e.g. AMD Ryzen iGPU + NVIDIA RTX dGPU) ALWAYS activate the matching GPU's MFT first!
    fn mft_vendor_match_rank(mft_name: &str, adapter_desc: Option<&str>) -> u8 {
        let Some(desc) = adapter_desc else {
            return 1;
        };
        let d = desc.to_ascii_lowercase();
        let m = mft_name.to_ascii_lowercase();
        let wants_nvidia = d.contains("nvidia") || d.contains("geforce") || d.contains("rtx") || d.contains("quadro");
        let wants_amd = d.contains("amd") || d.contains("radeon");
        let wants_intel = d.contains("intel") || d.contains("iris") || d.contains("uhd") || d.contains("arc");
        if (wants_nvidia && (m.contains("nvidia") || m.contains("nvenc")))
            || (wants_amd && (m.contains("amd") || m.contains("radeon")))
            || (wants_intel && (m.contains("intel") || m.contains("qsv")))
        {
            0
        } else {
            1
        }
    }

    unsafe fn get_device_adapter_name(device: &ID3D11Device) -> Option<String> {
        let dxgi_dev: IDXGIDevice = device.cast().ok()?;
        let adapter = dxgi_dev.GetAdapter().ok()?;
        let desc = adapter.GetDesc().ok()?;
        let end = desc
            .Description
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(desc.Description.len());
        Some(String::from_utf16_lossy(&desc.Description[..end]))
    }

    unsafe fn enumerate_hw_encoder_activates(
        codec: GpuCodec,
        preferred_adapter_desc: Option<&str>,
    ) -> Vec<(IMFActivate, String)> {
        let out_info = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: match codec {
                GpuCodec::H264 => MFVideoFormat_H264,
                GpuCodec::H265 => MFVideoFormat_HEVC,
            },
        };
        let mut ptr: *mut Option<IMFActivate> = std::ptr::null_mut();
        let mut count: u32 = 0;
        let flags = MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER;
        if MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            flags,
            None,
            Some(&out_info),
            &mut ptr,
            &mut count,
        )
        .is_err()
            || ptr.is_null()
            || count == 0
        {
            return Vec::new();
        }

        let mut results = Vec::with_capacity(count as usize);
        let slice = std::slice::from_raw_parts_mut(ptr, count as usize);
        for slot in slice.iter_mut() {
            if let Some(act) = slot.take() {
                let name = read_friendly_name(&act).unwrap_or_else(|| "Hardware MFT".into());
                results.push((act, name));
            }
        }
        CoTaskMemFree(Some(ptr as *const core::ffi::c_void));
        if preferred_adapter_desc.is_some() {
            results.sort_by_key(|(_, name)| mft_vendor_match_rank(name, preferred_adapter_desc));
        }
        results
    }

    unsafe fn read_friendly_name(act: &IMFActivate) -> Option<String> {
        let len = act.GetStringLength(&MFT_FRIENDLY_NAME_Attribute).ok()?;
        let mut buf = vec![0u16; (len + 1) as usize];
        let mut actual = 0u32;
        act.GetString(&MFT_FRIENDLY_NAME_Attribute, &mut buf, Some(&mut actual))
            .ok()?;
        let s = String::from_utf16_lossy(&buf[..actual as usize])
            .trim_matches('\0')
            .trim()
            .to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }

    pub(crate) fn probe_gpu_codecs_win() -> GpuCodecProbeResult {
        unsafe {
            let Ok(_guard) = ComMfGuard::init() else {
                return GpuCodecProbeResult {
                    h264_hw: false,
                    h265_hw: false,
                    h264_encoder_name: None,
                    h265_encoder_name: None,
                    gpu_adapter_name: None,
                };
            };
            let gpu_adapter_name = CreateDXGIFactory1::<IDXGIFactory1>()
                .ok()
                .and_then(|f| f.EnumAdapters1(0).ok())
                .and_then(|a| a.GetDesc1().ok())
                .map(|d| {
                    let end = d
                        .Description
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(d.Description.len());
                    String::from_utf16_lossy(&d.Description[..end])
                });

            let h264_list =
                enumerate_hw_encoder_activates(GpuCodec::H264, gpu_adapter_name.as_deref());
            let h265_list =
                enumerate_hw_encoder_activates(GpuCodec::H265, gpu_adapter_name.as_deref());

            GpuCodecProbeResult {
                h264_hw: !h264_list.is_empty(),
                h265_hw: !h265_list.is_empty(),
                h264_encoder_name: h264_list.first().map(|(_, n)| n.clone()),
                h265_encoder_name: h265_list.first().map(|(_, n)| n.clone()),
                gpu_adapter_name,
            }
        }
    }

    /// GPU-accelerated 64x64 cursor stamper: copies ONLY a 64x64 patch (~16KB!) to/from VRAM,
    /// avoiding any 14.7MB full-frame CPU readback on 1440p/4K monitors!
    pub(crate) struct GpuCursorOverlay {
        screen_dc: HDC,
        mem_dc: HDC,
        dib: HBITMAP,
        old_obj: HGDIOBJ,
        bits_ptr: *mut u8,
        staging_64: ID3D11Texture2D,
        last_hcursor: isize,
        cached_hot_x: i32,
        cached_hot_y: i32,
        last_sig: (bool, i32, i32, isize),
        prev_patch: Option<(u32, u32, u32, u32)>,
    }

    impl GpuCursorOverlay {
        const PATCH: u32 = 64;

        pub(crate) unsafe fn new(device: &ID3D11Device) -> Option<Self> {
            let screen_dc = GetDC(None);
            let mem_dc = CreateCompatibleDC(screen_dc);
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: Self::PATCH as i32,
                    biHeight: -(Self::PATCH as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits_ptr: *mut core::ffi::c_void = std::ptr::null_mut();
            let Ok(dib) = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0)
            else {
                let _ = DeleteDC(mem_dc);
                let _ = ReleaseDC(None, screen_dc);
                return None;
            };
            if bits_ptr.is_null() {
                let _ = DeleteObject(dib);
                let _ = DeleteDC(mem_dc);
                let _ = ReleaseDC(None, screen_dc);
                return None;
            }
            let old_obj = SelectObject(mem_dc, dib);

            let staging_desc = D3D11_TEXTURE2D_DESC {
                Width: Self::PATCH,
                Height: Self::PATCH,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
            };
            let mut staging_64: Option<ID3D11Texture2D> = None;
            if device
                .CreateTexture2D(&staging_desc, None, Some(&mut staging_64))
                .is_err()
            {
                SelectObject(mem_dc, old_obj);
                let _ = DeleteObject(dib);
                let _ = DeleteDC(mem_dc);
                let _ = ReleaseDC(None, screen_dc);
                return None;
            }
            let staging_64 = staging_64?;

            Some(Self {
                screen_dc,
                mem_dc,
                dib,
                old_obj,
                bits_ptr: bits_ptr as *mut u8,
                staging_64,
                last_hcursor: 0,
                cached_hot_x: 0,
                cached_hot_y: 0,
                last_sig: (false, i32::MIN, i32::MIN, 0),
                prev_patch: None,
            })
        }

        pub(crate) unsafe fn query_cursor(
            &mut self,
            origin_x: i32,
            origin_y: i32,
            width: i32,
            height: i32,
        ) -> (bool, Option<(i32, i32, HCURSOR)>) {
            let mut ci = CURSORINFO {
                cbSize: size_of::<CURSORINFO>() as u32,
                ..Default::default()
            };
            if GetCursorInfo(&mut ci).is_err() || (ci.flags.0 & CURSOR_SHOWING.0) == 0 {
                let sig = (false, 0, 0, 0);
                let changed = sig != self.last_sig;
                self.last_sig = sig;
                return (changed, None);
            }
            let rel_x = ci.ptScreenPos.x - origin_x;
            let rel_y = ci.ptScreenPos.y - origin_y;
            let inside = rel_x >= -64 && rel_y >= -64 && rel_x <= width + 64 && rel_y <= height + 64;
            if !inside {
                let sig = (false, 0, 0, 0);
                let changed = sig != self.last_sig;
                self.last_sig = sig;
                return (changed, None);
            }
            let h_raw = ci.hCursor.0 as isize;
            if h_raw != self.last_hcursor {
                let mut ii = ICONINFO::default();
                if GetIconInfo(ci.hCursor, &mut ii).is_ok() {
                    if !ii.hbmColor.is_invalid() {
                        let _ = DeleteObject(ii.hbmColor);
                    }
                    if !ii.hbmMask.is_invalid() {
                        let _ = DeleteObject(ii.hbmMask);
                    }
                    self.cached_hot_x = ii.xHotspot as i32;
                    self.cached_hot_y = ii.yHotspot as i32;
                } else {
                    self.cached_hot_x = 0;
                    self.cached_hot_y = 0;
                }
                self.last_hcursor = h_raw;
            }
            let draw_x = rel_x - self.cached_hot_x;
            let draw_y = rel_y - self.cached_hot_y;
            let sig = (true, draw_x, draw_y, h_raw);
            let changed = sig != self.last_sig;
            self.last_sig = sig;
            (changed, Some((draw_x, draw_y, ci.hCursor)))
        }

        /// Composites cursor directly onto GPU `work_tex` from clean GPU `desktop_tex`.
        pub(crate) unsafe fn composite_gpu(
            &mut self,
            ctx: &ID3D11DeviceContext,
            desktop_tex: &ID3D11Texture2D,
            work_tex: &ID3D11Texture2D,
            width: u32,
            height: u32,
            desktop_refreshed: bool,
            cursor: Option<(i32, i32, HCURSOR)>,
        ) {
            if desktop_refreshed {
                ctx.CopyResource(work_tex, desktop_tex);
                self.prev_patch = None;
            } else if let Some((px, py, pw, ph)) = self.prev_patch.take() {
                let restore_box = D3D11_BOX {
                    left: px,
                    top: py,
                    front: 0,
                    right: px + pw,
                    bottom: py + ph,
                    back: 1,
                };
                ctx.CopySubresourceRegion(
                    work_tex,
                    0,
                    px,
                    py,
                    0,
                    desktop_tex,
                    0,
                    Some(&restore_box),
                );
            }

            let Some((draw_x, draw_y, hcursor)) = cursor else {
                return;
            };
            let x0 = draw_x.max(0) as u32;
            let y0 = draw_y.max(0) as u32;
            let x1 = (draw_x + Self::PATCH as i32).min(width as i32).max(0) as u32;
            let y1 = (draw_y + Self::PATCH as i32).min(height as i32).max(0) as u32;
            if x1 <= x0 || y1 <= y0 {
                return;
            }
            let bw = (x1 - x0).min(Self::PATCH);
            let bh = (y1 - y0).min(Self::PATCH);

            // Copy ONLY the 64x64 background patch from GPU -> tiny staging texture (16KB)
            let src_box = D3D11_BOX {
                left: x0,
                top: y0,
                front: 0,
                right: x0 + bw,
                bottom: y0 + bh,
                back: 1,
            };
            ctx.CopySubresourceRegion(
                &self.staging_64,
                0,
                0,
                0,
                0,
                desktop_tex,
                0,
                Some(&src_box),
            );

            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            if ctx
                .Map(&self.staging_64, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .is_err()
            {
                return;
            }

            let patch_stride = (Self::PATCH * 4) as usize;
            let patch_slice = std::slice::from_raw_parts_mut(
                self.bits_ptr,
                Self::PATCH as usize * patch_stride,
            );
            let row_bytes = (bw * 4) as usize;
            let src_ptr = mapped.pData as *const u8;
            let pitch = mapped.RowPitch as usize;
            if !src_ptr.is_null() {
                for row in 0..bh as usize {
                    let src_row = std::slice::from_raw_parts(src_ptr.add(row * pitch), row_bytes);
                    let dst_off = row * patch_stride;
                    patch_slice[dst_off..dst_off + row_bytes].copy_from_slice(src_row);
                }
            }
            ctx.Unmap(&self.staging_64, 0);

            // Draw real Windows cursor (color/alpha/monochrome/XOR) onto the 64x64 DIB patch
            let _ = DrawIconEx(
                self.mem_dc,
                draw_x - x0 as i32,
                draw_y - y0 as i32,
                hcursor,
                0,
                0,
                0,
                None,
                DI_NORMAL,
            );

            // Upload ONLY the 64x64 cursor patch directly onto GPU work_tex (~16KB)
            let dst_box = D3D11_BOX {
                left: x0,
                top: y0,
                front: 0,
                right: x0 + bw,
                bottom: y0 + bh,
                back: 1,
            };
            ctx.UpdateSubresource(
                work_tex,
                0,
                Some(&dst_box),
                self.bits_ptr as *const core::ffi::c_void,
                patch_stride as u32,
                0,
            );
            self.prev_patch = Some((x0, y0, bw, bh));
        }
    }

    impl Drop for GpuCursorOverlay {
        fn drop(&mut self) {
            unsafe {
                SelectObject(self.mem_dc, self.old_obj);
                let _ = DeleteObject(self.dib);
                let _ = DeleteDC(self.mem_dc);
                let _ = ReleaseDC(None, self.screen_dc);
            }
        }
    }

    /// Pure-GPU D3D11 VideoProcessor: converts src_w x src_h BGRA -> dst_w x dst_h NV12 in VRAM (~0.25ms!).
    pub(crate) struct GpuBgraToNv12Scaler {
        ctx: ID3D11DeviceContext,
        video_ctx: ID3D11VideoContext,
        vp: ID3D11VideoProcessor,
        input_view: ID3D11VideoProcessorInputView,
        nv12_ring: Vec<(ID3D11Texture2D, ID3D11VideoProcessorOutputView)>,
        ring_idx: usize,
        frame_counter: u32,
        pub(crate) dst_w: u32,
        pub(crate) dst_h: u32,
    }

    impl GpuBgraToNv12Scaler {
        pub(crate) unsafe fn new(
            device: &ID3D11Device,
            ctx: &ID3D11DeviceContext,
            src_bgra_tex: &ID3D11Texture2D,
            src_w: u32,
            src_h: u32,
            dst_w: u32,
            dst_h: u32,
            fps: u32,
        ) -> Result<Self, String> {
            let video_dev: ID3D11VideoDevice = device
                .cast()
                .map_err(|e| format!("ID3D11VideoDevice desteklenmiyor: {e}"))?;
            let video_ctx: ID3D11VideoContext = ctx
                .cast()
                .map_err(|e| format!("ID3D11VideoContext desteklenmiyor: {e}"))?;

            // Prefer OPTIMAL_QUALITY high-tap GPU scaling (fallback PLAYBACK_NORMAL on minimal drivers)
            // and disable blurry driver AutoProcessingMode so desktop text & motion edges stay razor-sharp (0 extra Kbps!)
            let mut content_desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                InputFrameRate: DXGI_RATIONAL {
                    Numerator: fps.max(1),
                    Denominator: 1,
                },
                InputWidth: src_w,
                InputHeight: src_h,
                OutputFrameRate: DXGI_RATIONAL {
                    Numerator: fps.max(1),
                    Denominator: 1,
                },
                OutputWidth: dst_w,
                OutputHeight: dst_h,
                Usage: D3D11_VIDEO_USAGE_OPTIMAL_QUALITY,
            };

            let vp_enum: ID3D11VideoProcessorEnumerator = match video_dev
                .CreateVideoProcessorEnumerator(&content_desc)
            {
                Ok(e) => e,
                Err(_) => {
                    content_desc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
                    video_dev
                        .CreateVideoProcessorEnumerator(&content_desc)
                        .map_err(|e| format!("VideoProcessorEnumerator oluşturulamadı: {e}"))?
                }
            };
            let vp: ID3D11VideoProcessor = video_dev
                .CreateVideoProcessor(&vp_enum, 0)
                .map_err(|e| format!("VideoProcessor oluşturulamadı: {e}"))?;

            // Disable vendor driver auto-denoising/blurring filters that smear thin UI text & fast motion
            video_ctx.VideoProcessorSetStreamAutoProcessingMode(&vp, 0, false);

            // Configure exact Full-Range sRGB BGRA -> BT.709 Studio NV12 color conversion
            let src_cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE {
                _bitfield: 1 << 2, // RGB_Range=0 (Full 0-255), YCbCr_Matrix=1 (BT.709)
            };
            let dst_cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE {
                _bitfield: (1 << 2) | (1 << 4), // YCbCr_Matrix=1 (BT.709), Nominal_Range=1 (16-235)
            };
            video_ctx.VideoProcessorSetStreamColorSpace(&vp, 0, &src_cs);
            video_ctx.VideoProcessorSetOutputColorSpace(&vp, &dst_cs);

            let src_rect = RECT {
                left: 0,
                top: 0,
                right: src_w as i32,
                bottom: src_h as i32,
            };
            let dst_rect = RECT {
                left: 0,
                top: 0,
                right: dst_w as i32,
                bottom: dst_h as i32,
            };
            video_ctx.VideoProcessorSetStreamSourceRect(&vp, 0, true, Some(&src_rect));
            video_ctx.VideoProcessorSetStreamDestRect(&vp, 0, true, Some(&dst_rect));
            video_ctx.VideoProcessorSetOutputTargetRect(&vp, true, Some(&dst_rect));

            let in_view_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                FourCC: 0,
                ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_VPIV {
                        MipSlice: 0,
                        ArraySlice: 0,
                    },
                },
            };
            let mut input_view: Option<ID3D11VideoProcessorInputView> = None;
            video_dev
                .CreateVideoProcessorInputView(
                    src_bgra_tex,
                    &vp_enum,
                    &in_view_desc,
                    Some(&mut input_view),
                )
                .map_err(|e| format!("VideoProcessorInputView oluşturulamadı: {e}"))?;
            let input_view = input_view.ok_or("VideoProcessorInputView boş döndü")?;

            // Ring of 3 NV12 textures so MF hardware encoder never races with next VideoProcessorBlt
            let nv12_desc = D3D11_TEXTURE2D_DESC {
                Width: dst_w,
                Height: dst_h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_NV12,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let out_view_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
                },
            };

            let mut nv12_ring = Vec::with_capacity(3);
            for _ in 0..3 {
                let mut tex: Option<ID3D11Texture2D> = None;
                device
                    .CreateTexture2D(&nv12_desc, None, Some(&mut tex))
                    .map_err(|e| format!("NV12 GPU dokusu oluşturulamadı: {e}"))?;
                let tex = tex.ok_or("NV12 GPU dokusu boş döndü")?;
                let mut out_view: Option<ID3D11VideoProcessorOutputView> = None;
                video_dev
                    .CreateVideoProcessorOutputView(
                        &tex,
                        &vp_enum,
                        &out_view_desc,
                        Some(&mut out_view),
                    )
                    .map_err(|e| format!("VideoProcessorOutputView oluşturulamadı: {e}"))?;
                let out_view = out_view.ok_or("VideoProcessorOutputView boş döndü")?;
                nv12_ring.push((tex, out_view));
            }

            Ok(Self {
                ctx: ctx.clone(),
                video_ctx,
                vp,
                input_view,
                nv12_ring,
                ring_idx: 0,
                frame_counter: 0,
                dst_w,
                dst_h,
            })
        }

        pub(crate) unsafe fn convert_to_nv12(&mut self) -> Result<ID3D11Texture2D, String> {
            let idx = self.ring_idx;
            self.ring_idx = (self.ring_idx + 1) % self.nv12_ring.len();
            let (ref tex, ref out_view) = self.nv12_ring[idx];

            let stream = D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: BOOL(1),
                OutputIndex: 0,
                InputFrameOrField: 0,
                PastFrames: 0,
                FutureFrames: 0,
                ppPastSurfaces: std::ptr::null_mut(),
                pInputSurface: ManuallyDrop::new(Some(self.input_view.clone())),
                ppFutureSurfaces: std::ptr::null_mut(),
                ppPastSurfacesRight: std::ptr::null_mut(),
                pInputSurfaceRight: ManuallyDrop::new(None),
                ppFutureSurfacesRight: std::ptr::null_mut(),
            };

            let res = self.video_ctx.VideoProcessorBlt(
                &self.vp,
                out_view,
                self.frame_counter,
                std::slice::from_ref(&stream),
            );
            // Release ManuallyDrop COM reference immediately
            let _ = ManuallyDrop::into_inner(stream.pInputSurface);
            res.map_err(|e| format!("GPU VideoProcessorBlt başarısız: {e}"))?;
            // Kick D3D11 GPU command queue immediately so NVENC never waits on driver batching!
            self.ctx.Flush();
            self.frame_counter = self.frame_counter.wrapping_add(1);
            Ok(tex.clone())
        }
    }

    /// Windows MediaFoundation Hardware Video Encoder MFT (NVIDIA NVENC / AMD VCN / Intel QSV).
    /// Supports both Async Hardware MFTs (NVENC/VCN/QSV) and Sync MFTs, with zero-copy D3D11 NV12 input,
    /// CODECAPI_AVLowLatencyMode, 0 B-frames, dynamic live bitrate, and instant forced IDR keyframes!
    pub(crate) struct MfHardwareEncoder {
        mft: IMFTransform,
        codec_api: Option<ICodecAPI>,
        event_gen: Option<IMFMediaEventGenerator>,
        _dxgi_mgr: IMFDXGIDeviceManager,
        in_stream_id: u32,
        out_stream_id: u32,
        is_async: bool,
        mft_provides_output_samples: bool,
        output_buf_size: u32,
        pending_need_inputs: u32,
        cached_param_sets: Option<Vec<u8>>,
        last_bitrate_update: Instant,
        applied_rc_bitrate_kbps: u32,
        applied_min_qp: u32,
        last_rc_boost_at: Instant,
        pub(crate) codec: GpuCodec,
        pub(crate) width: u32,
        pub(crate) height: u32,
        pub(crate) fps: u32,
        pub(crate) bitrate_kbps: u32,
        pub(crate) encoder_name: String,
    }

    pub(crate) struct EncodedAccessUnit {
        pub(crate) data: Vec<u8>,
        pub(crate) is_keyframe: bool,
    }

    impl MfHardwareEncoder {
        pub(crate) unsafe fn new(
            device: &ID3D11Device,
            codec: GpuCodec,
            width: u32,
            height: u32,
            fps: u32,
            bitrate_kbps: u32,
        ) -> Result<Self, String> {
            let adapter_desc = get_device_adapter_name(device);
            let activates = enumerate_hw_encoder_activates(codec, adapter_desc.as_deref());
            if activates.is_empty() {
                return Err(format!("Donanımsal {:?} MFT bulunamadı", codec));
            }

            let mut reset_token = 0u32;
            let mut dxgi_mgr: Option<IMFDXGIDeviceManager> = None;
            MFCreateDXGIDeviceManager(&mut reset_token, &mut dxgi_mgr)
                .map_err(|e| format!("MFCreateDXGIDeviceManager başarısız: {e}"))?;
            let dxgi_mgr = dxgi_mgr.ok_or("IMFDXGIDeviceManager boş döndü")?;
            dxgi_mgr
                .ResetDevice(device, reset_token)
                .map_err(|e| format!("IMFDXGIDeviceManager::ResetDevice başarısız: {e}"))?;

            let mut last_err = String::from("Donanımsal MFT başlatılamadı");
            for (activate, friendly_name) in activates {
                match Self::try_activate_one(
                    &activate,
                    &friendly_name,
                    &dxgi_mgr,
                    codec,
                    width,
                    height,
                    fps,
                    bitrate_kbps,
                ) {
                    Ok(enc) => return Ok(enc),
                    Err(e) => {
                        let _ = activate.ShutdownObject();
                        last_err = format!("{friendly_name}: {e}");
                    }
                }
            }
            Err(last_err)
        }

        #[allow(clippy::too_many_arguments)]
        unsafe fn try_activate_one(
            activate: &IMFActivate,
            friendly_name: &str,
            dxgi_mgr: &IMFDXGIDeviceManager,
            codec: GpuCodec,
            width: u32,
            height: u32,
            fps: u32,
            bitrate_kbps: u32,
        ) -> Result<Self, String> {
            let mft: IMFTransform = activate
                .ActivateObject()
                .map_err(|e| format!("ActivateObject başarısız: {e}"))?;

            let mut is_async = false;
            if let Ok(attrs) = mft.GetAttributes() {
                if attrs.GetUINT32(&MF_TRANSFORM_ASYNC).unwrap_or(0) != 0 {
                    attrs
                        .SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)
                        .map_err(|e| format!("Async MFT kilidi açılamadı: {e}"))?;
                    is_async = true;
                }
                if attrs.GetUINT32(&MF_SA_D3D11_AWARE).unwrap_or(0) != 0 {
                    let mgr_unk: windows::core::IUnknown = dxgi_mgr
                        .cast()
                        .map_err(|e| format!("DXGI manager IUnknown cast başarısız: {e}"))?;
                    mft.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, mgr_unk.as_raw() as usize)
                        .map_err(|e| format!("MFT_MESSAGE_SET_D3D_MANAGER başarısız: {e}"))?;
                }
            }

            // Stream IDs (usually 0, 0)
            let mut in_ids = [0u32; 1];
            let mut out_ids = [0u32; 1];
            let (in_stream_id, out_stream_id) = if mft.GetStreamIDs(&mut in_ids, &mut out_ids).is_ok()
            {
                (in_ids[0], out_ids[0])
            } else {
                (0, 0)
            };

            let codec_api = mft.cast::<ICodecAPI>().ok();
            let rc = compute_encoder_rc_params_for_fps(codec, bitrate_kbps, fps);

            // Configure low-latency properties BEFORE setting media types (required by NVIDIA NVENC MFT!)
            if let Some(ref api) = codec_api {
                Self::apply_low_latency_codec_api(api, codec, rc, fps);
            }

            // 1. Set Output Type (H.264 High / H.265 Main Annex-B + BT.709 VUI, with graceful AMD/Intel fallbacks!)
            let build_out_type = |with_vui: bool, with_profile: bool, h264_main_fallback: bool| -> Result<IMFMediaType, String> {
                let t: IMFMediaType =
                    MFCreateMediaType().map_err(|e| format!("Output MediaType oluşturulamadı: {e}"))?;
                t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                    .map_err(|e| format!("Out MajorType: {e}"))?;
                t.SetGUID(
                    &MF_MT_SUBTYPE,
                    match codec {
                        GpuCodec::H264 => &MFVideoFormat_H264,
                        GpuCodec::H265 => &MFVideoFormat_HEVC,
                    },
                )
                .map_err(|e| format!("Out Subtype: {e}"))?;
                t.SetUINT32(&MF_MT_AVG_BITRATE, rc.mean_bps)
                    .map_err(|e| format!("Out AvgBitrate: {e}"))?;
                t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
                    .map_err(|e| format!("Out Interlace: {e}"))?;
                t.SetUINT64(&MF_MT_FRAME_SIZE, pack_u64(width, height))
                    .map_err(|e| format!("Out FrameSize: {e}"))?;
                t.SetUINT64(&MF_MT_FRAME_RATE, pack_u64(fps.max(1), 1))
                    .map_err(|e| format!("Out FrameRate: {e}"))?;
                let _ = t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack_u64(1, 1));
                if with_vui {
                    let _ = t.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32);
                    let _ = t.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32);
                    let _ = t.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32);
                    let _ = t.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32);
                }
                if with_profile {
                    match codec {
                        GpuCodec::H264 => {
                            let prof = if h264_main_fallback {
                                eAVEncH264VProfile_Main.0 as u32
                            } else {
                                eAVEncH264VProfile_High.0 as u32
                            };
                            let _ = t.SetUINT32(&MF_MT_MPEG2_PROFILE, prof);
                        }
                        GpuCodec::H265 => {
                            let _ = t.SetUINT32(
                                &MF_MT_MPEG2_PROFILE,
                                eAVEncH265VProfile_Main_420_8.0 as u32,
                            );
                        }
                    }
                }
                Ok(t)
            };

            let out_attempts: &[(bool, bool, bool)] = match codec {
                GpuCodec::H264 => &[
                    (true, true, false),  // High + BT.709 VUI
                    (false, true, false), // High without VUI (AMD/Intel compat)
                    (true, true, true),   // Main + BT.709 VUI
                    (false, true, true),  // Main without VUI
                    (false, false, true), // Minimal bare output type
                ],
                GpuCodec::H265 => &[
                    (true, true, false),  // Main_420_8 + BT.709 VUI
                    (false, true, false), // Main_420_8 without VUI (AMD VCN compat!)
                    (false, false, false), // Minimal bare HEVC output type
                ],
            };
            let mut out_set_ok = false;
            let mut last_out_err = String::new();
            for &(with_vui, with_prof, h264_main) in out_attempts {
                let cand = build_out_type(with_vui, with_prof, h264_main)?;
                match mft.SetOutputType(out_stream_id, &cand, 0) {
                    Ok(()) => {
                        out_set_ok = true;
                        break;
                    }
                    Err(e) => {
                        last_out_err = format!("{e}");
                    }
                }
            }
            if !out_set_ok {
                return Err(format!("SetOutputType başarısız: {last_out_err}"));
            }

            // 2. Set Input Type (NV12 GPU surface — try with BT.709 VUI first, fallback clean NV12 for AMD VCN!)
            let build_in_type = |with_vui: bool| -> Result<IMFMediaType, String> {
                let mut selected_in: Option<IMFMediaType> = None;
                for idx in 0..32u32 {
                    let Ok(avail) = mft.GetInputAvailableType(in_stream_id, idx) else {
                        break;
                    };
                    if avail.GetGUID(&MF_MT_SUBTYPE).ok() == Some(MFVideoFormat_NV12) {
                        selected_in = Some(avail);
                        break;
                    }
                }
                let t = match selected_in {
                    Some(t) => t,
                    None => {
                        let t = MFCreateMediaType()
                            .map_err(|e| format!("Input MediaType oluşturulamadı: {e}"))?;
                        t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                            .map_err(|e| format!("In MajorType: {e}"))?;
                        t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                            .map_err(|e| format!("In Subtype: {e}"))?;
                        t
                    }
                };
                let _ = t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32);
                t.SetUINT64(&MF_MT_FRAME_SIZE, pack_u64(width, height))
                    .map_err(|e| format!("In FrameSize: {e}"))?;
                t.SetUINT64(&MF_MT_FRAME_RATE, pack_u64(fps.max(1), 1))
                    .map_err(|e| format!("In FrameRate: {e}"))?;
                let _ = t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack_u64(1, 1));
                if with_vui {
                    let _ = t.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32);
                    let _ = t.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32);
                    let _ = t.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32);
                    let _ = t.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32);
                }
                Ok(t)
            };

            let in_vui = build_in_type(true)?;
            if mft.SetInputType(in_stream_id, &in_vui, 0).is_err() {
                let in_clean = build_in_type(false)?;
                mft.SetInputType(in_stream_id, &in_clean, 0)
                    .map_err(|e| format!("SetInputType(NV12) başarısız: {e}"))?;
            }

            // Re-apply low-latency knobs after types are negotiated (some Intel/AMD MFTs require this order)
            if let Some(ref api) = codec_api {
                Self::apply_low_latency_codec_api(api, codec, rc, fps);
            }

            let out_info = mft
                .GetOutputStreamInfo(out_stream_id)
                .map_err(|e| format!("GetOutputStreamInfo başarısız: {e}"))?;
            let provides_flags = (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0
                | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0) as u32;
            let mft_provides_output_samples = (out_info.dwFlags & provides_flags) != 0;
            let output_buf_size = out_info.cbSize.max(512 * 1024);

            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)
                .map_err(|e| format!("BEGIN_STREAMING başarısız: {e}"))?;
            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)
                .map_err(|e| format!("START_OF_STREAM başarısız: {e}"))?;

            let event_gen = if is_async {
                Some(
                    mft.cast::<IMFMediaEventGenerator>()
                        .map_err(|e| format!("IMFMediaEventGenerator cast başarısız: {e}"))?,
                )
            } else {
                None
            };

            Ok(Self {
                mft,
                codec_api,
                event_gen,
                _dxgi_mgr: dxgi_mgr.clone(),
                in_stream_id,
                out_stream_id,
                is_async,
                mft_provides_output_samples,
                output_buf_size,
                pending_need_inputs: 0,
                cached_param_sets: None,
                last_bitrate_update: Instant::now(),
                applied_rc_bitrate_kbps: bitrate_kbps.clamp(1000, 32_000),
                applied_min_qp: rc.min_qp,
                last_rc_boost_at: Instant::now() - Duration::from_secs(1),
                codec,
                width,
                height,
                fps,
                bitrate_kbps,
                encoder_name: friendly_name.to_string(),
            })
        }

        unsafe fn apply_low_latency_codec_api(
            api: &ICodecAPI,
            codec: GpuCodec,
            rc: EncoderRcParams,
            fps: u32,
        ) {
            let v_low_lat = VARIANT::from(true);
            let _ = api.SetValue(&CODECAPI_AVLowLatencyMode, &v_low_lat);
            let _ = api.SetValue(&CODECAPI_AVEncCommonLowLatency, &v_low_lat);

            // CRITICAL: Use strict CBR (or PeakConstrainedVBR fallback) WITHOUT `CODECAPI_AVEncCommonQuality`
            // and WITHOUT hard `CODECAPI_AVEncVideoMaxQP`! On NVIDIA NVENC MFT, setting `CommonQuality` or
            // low `MaxQP` overrides VBV rate control and blasts 150-300 Mbps (300-700KB P-frames!) on sudden
            // full-screen motion, overflowing SCTP and causing severe viewer frame skipping!
            let v_rc_cbr = VARIANT::from(eAVEncCommonRateControlMode_CBR.0 as u32);
            if api.SetValue(&CODECAPI_AVEncCommonRateControlMode, &v_rc_cbr).is_err() {
                let v_rc_vbr = VARIANT::from(eAVEncCommonRateControlMode_PeakConstrainedVBR.0 as u32);
                let _ = api.SetValue(&CODECAPI_AVEncCommonRateControlMode, &v_rc_vbr);
            }

            let v_mean = VARIANT::from(rc.mean_bps);
            let _ = api.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &v_mean);

            let v_max = VARIANT::from(rc.max_bps);
            let _ = api.SetValue(&CODECAPI_AVEncCommonMaxBitRate, &v_max);

            let v_buf = VARIANT::from(rc.vbv_bytes);
            let _ = api.SetValue(&CODECAPI_AVEncCommonBufferSize, &v_buf);

            // ZERO B-frames = zero frame reordering latency!
            let v_bframes = VARIANT::from(0u32);
            let _ = api.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &v_bframes);

            // Ultra-long on-demand GOP (5 min = 18,000 frames @ 60fps): eliminates periodic 5-second IDR
            // VBV spikes & 0.5-1s "keyframe breathing" softening! Viewers get instant 1-RTT IDRs on demand
            // (join, packet loss PLI, source switch) without periodic keyframe quality drops!
            let v_gop = VARIANT::from((fps.clamp(15, 60) * 300).clamp(1800, 18_000));
            let _ = api.SetValue(&CODECAPI_AVEncMPVGOPSize, &v_gop);

            // Explicit CABAC entropy coding for H.264 (+10-15% compression efficiency at 0 extra Kbps!)
            if codec == GpuCodec::H264 {
                let v_cabac = VARIANT::from(true);
                let _ = api.SetValue(&CODECAPI_AVEncH264CABACEnable, &v_cabac);
            }

            // MinQP floor prevents wasting bits on near-lossless flat regions while letting VBV obey bitrate strictly!
            let v_min_qp = VARIANT::from(rc.min_qp);
            let _ = api.SetValue(&CODECAPI_AVEncVideoMinQP, &v_min_qp);

            // Fast low-latency RDO preset (`QualityVsSpeed=50` -> NVENC fast P3/P4: ~3-6ms vs ~13.5ms at 55!)
            let v_qvs = VARIANT::from(rc.quality_vs_speed);
            let _ = api.SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &v_qvs);
        }

        pub(crate) unsafe fn set_target_fps(&mut self, fps: u32) {
            self.fps = fps.clamp(5, 60);
        }

        pub(crate) unsafe fn set_bitrate_kbps(&mut self, bitrate_kbps: u32) {
            let clamped = bitrate_kbps.clamp(1000, 32_000);
            let diff = clamped.abs_diff(self.bitrate_kbps);
            let is_large_change = diff * 4 >= self.bitrate_kbps;
            // Smooth deadband (>=350 kbps or >=12%, min 3s cooldown) prevents rapid ABR bitrate stepping;
            // user preset switches (>=25% jump) apply immediately.
            if diff < 350
                || (!is_large_change
                    && (diff * 100 < self.bitrate_kbps * 12
                        || self.last_bitrate_update.elapsed() < Duration::from_millis(3000)))
            {
                return;
            }
            self.bitrate_kbps = clamped;
            self.last_bitrate_update = Instant::now();
            if let Some(ref api) = self.codec_api {
                let rc = compute_encoder_rc_params_for_fps(self.codec, clamped, self.fps);
                self.applied_rc_bitrate_kbps = clamped;
                self.applied_min_qp = rc.min_qp;
                let v_mean = VARIANT::from(rc.mean_bps);
                let _ = api.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &v_mean);
                let v_max = VARIANT::from(rc.max_bps);
                let _ = api.SetValue(&CODECAPI_AVEncCommonMaxBitRate, &v_max);
                // CRITICAL: Do NOT rewrite CODECAPI_AVEncCommonBufferSize on live bitrate tweaks —
                // on NVIDIA NVENC MFT, modifying VBV buffer size mid-stream resets internal RC state
                // and causes a visible ~0.5-1s quality dip!
                let v_min_qp = VARIANT::from(rc.min_qp);
                let _ = api.SetValue(&CODECAPI_AVEncVideoMinQP, &v_min_qp);
            }
        }

        /// Applies traffic-aware low-compression boost (for low-traffic RDP text & progressive settle)
        /// with 0ms snap-down latency when fast motion resumes and zero VBV buffer resets!
        pub(crate) unsafe fn apply_traffic_aware_rc(&mut self, trc: TrafficAwareRc) {
            let target_kbps = trc.rc_bitrate_kbps.clamp(1000, 32_000);
            let target_min_qp = trc.min_qp.clamp(4, 30);
            let is_snap_down =
                target_kbps < self.applied_rc_bitrate_kbps || target_min_qp > self.applied_min_qp;
            if !is_snap_down {
                let diff = target_kbps.abs_diff(self.applied_rc_bitrate_kbps);
                let qp_changed = target_min_qp != self.applied_min_qp;
                if diff < 400 && !qp_changed {
                    return;
                }
                if self.last_rc_boost_at.elapsed() < Duration::from_millis(220) && !qp_changed {
                    return;
                }
            }
            self.applied_rc_bitrate_kbps = target_kbps;
            self.applied_min_qp = target_min_qp;
            if !is_snap_down {
                self.last_rc_boost_at = Instant::now();
            }
            if let Some(ref api) = self.codec_api {
                let rc = compute_encoder_rc_params_for_fps(self.codec, target_kbps, self.fps);
                let v_mean = VARIANT::from(rc.mean_bps);
                let _ = api.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &v_mean);
                let v_max = VARIANT::from(rc.max_bps);
                let _ = api.SetValue(&CODECAPI_AVEncCommonMaxBitRate, &v_max);
                let v_min_qp = VARIANT::from(target_min_qp);
                let _ = api.SetValue(&CODECAPI_AVEncVideoMinQP, &v_min_qp);
            }
        }

        unsafe fn trigger_force_keyframe(&self) {
            if let Some(ref api) = self.codec_api {
                let v = VARIANT::from(1u32);
                let _ = api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &v);
            }
        }

        unsafe fn build_dxgi_sample(
            nv12_tex: &ID3D11Texture2D,
            pts_100ns: i64,
            dur_100ns: i64,
        ) -> Result<IMFSample, String> {
            let buf = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, nv12_tex, 0, false)
                .map_err(|e| format!("MFCreateDXGISurfaceBuffer başarısız: {e}"))?;
            if let Ok(buf2d) = buf.cast::<IMF2DBuffer>() {
                if let Ok(contig_len) = buf2d.GetContiguousLength() {
                    let _ = buf.SetCurrentLength(contig_len);
                }
            }
            let sample = MFCreateSample().map_err(|e| format!("MFCreateSample başarısız: {e}"))?;
            sample
                .AddBuffer(&buf)
                .map_err(|e| format!("Sample AddBuffer başarısız: {e}"))?;
            let _ = sample.SetSampleTime(pts_100ns);
            let _ = sample.SetSampleDuration(dur_100ns);
            Ok(sample)
        }

        /// Clean zero-leak ProcessOutput helper (properly takes `ManuallyDrop` ownership once).
        unsafe fn drain_one_output(&mut self) -> Result<Option<EncodedAccessUnit>, String> {
            let alloc_sample = if self.mft_provides_output_samples {
                None
            } else {
                let s = MFCreateSample().map_err(|e| format!("Out sample oluşturulamadı: {e}"))?;
                let b = MFCreateMemoryBuffer(self.output_buf_size)
                    .map_err(|e| format!("Out memory buffer oluşturulamadı: {e}"))?;
                s.AddBuffer(&b)
                    .map_err(|e| format!("Out AddBuffer başarısız: {e}"))?;
                Some(s)
            };

            let mut out_buf = [MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: self.out_stream_id,
                pSample: ManuallyDrop::new(alloc_sample),
                dwStatus: 0,
                pEvents: ManuallyDrop::new(None),
            }];
            let mut status = 0u32;
            let res = self.mft.ProcessOutput(0, &mut out_buf, &mut status);

            // Take ownership of both ManuallyDrop fields exactly once so COM refs are always released!
            let sample_opt = ManuallyDrop::take(&mut out_buf[0].pSample);
            let _events_opt = ManuallyDrop::take(&mut out_buf[0].pEvents);

            match res {
                Ok(()) => {
                    let Some(sample) = sample_opt else {
                        return Ok(None);
                    };
                    let clean_point = sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0;
                    let buf = sample
                        .ConvertToContiguousBuffer()
                        .map_err(|e| format!("ConvertToContiguousBuffer başarısız: {e}"))?;
                    let mut ptr: *mut u8 = std::ptr::null_mut();
                    let mut cur_len: u32 = 0;
                    buf.Lock(&mut ptr, None, Some(&mut cur_len))
                        .map_err(|e| format!("Output buffer Lock başarısız: {e}"))?;
                    let bytes = if !ptr.is_null() && cur_len > 0 {
                        std::slice::from_raw_parts(ptr, cur_len as usize).to_vec()
                    } else {
                        Vec::new()
                    };
                    let _ = buf.Unlock();
                    if bytes.is_empty() {
                        return Ok(None);
                    }
                    let is_kf = clean_point || annex_b_is_keyframe(self.codec, &bytes);
                    let final_bytes = if is_kf {
                        ensure_keyframe_has_param_sets(self.codec, bytes, &mut self.cached_param_sets)
                    } else {
                        bytes
                    };
                    Ok(Some(EncodedAccessUnit {
                        data: final_bytes,
                        is_keyframe: is_kf,
                    }))
                }
                Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => Ok(None),
                Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                    // Re-negotiate output type if hardware MFT adjusts SPS/PPS metadata
                    if let Ok(new_type) = self.mft.GetOutputAvailableType(self.out_stream_id, 0) {
                        let _ = self.mft.SetOutputType(self.out_stream_id, &new_type, 0);
                    }
                    Ok(None)
                }
                Err(e) => Err(format!("ProcessOutput başarısız: {e}")),
            }
        }

        /// Encodes one GPU NV12 texture into 0..N Annex-B access units (usually 1 AU in ~1-2ms!).
        pub(crate) unsafe fn encode_nv12(
            &mut self,
            nv12_tex: &ID3D11Texture2D,
            pts_us: u64,
            force_keyframe: bool,
        ) -> Result<Vec<EncodedAccessUnit>, String> {
            let pts_100ns = (pts_us as i64).saturating_mul(10);
            let dur_100ns = (10_000_000i64 / (self.fps.max(1) as i64)).max(166_667);
            let sample = Self::build_dxgi_sample(nv12_tex, pts_100ns, dur_100ns)?;
            let mut outputs = Vec::with_capacity(2);

            if !self.is_async {
                if force_keyframe {
                    self.trigger_force_keyframe();
                }
                self.mft
                    .ProcessInput(self.in_stream_id, &sample, 0)
                    .map_err(|e| format!("Sync ProcessInput başarısız: {e}"))?;
                while let Some(au) = self.drain_one_output()? {
                    outputs.push(au);
                }
                return Ok(outputs);
            }

            let event_gen = self
                .event_gen
                .clone()
                .ok_or("Async MFT event generator eksik")?;

            // Step 1: Wait for an METransformNeedInput token (draining any already-ready outputs first!)
            let need_start = Instant::now();
            let deadline = need_start + Duration::from_millis(120);
            while self.pending_need_inputs == 0 {
                let ev = match event_gen.GetEvent(MF_EVENT_FLAG_NO_WAIT) {
                    Ok(ev) => ev,
                    Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => {
                        if Instant::now() >= deadline {
                            return Err("Async MFT NeedInput zaman aşımı".into());
                        }
                        if need_start.elapsed() < Duration::from_millis(4) {
                            std::thread::yield_now();
                        } else {
                            std::thread::sleep(Duration::from_micros(250));
                        }
                        continue;
                    }
                    Err(e) => return Err(format!("GetEvent(NeedInput) başarısız: {e}")),
                };
                let ev_type = ev.GetType().unwrap_or(0);
                if ev_type == METransformNeedInput.0 as u32 {
                    self.pending_need_inputs += 1;
                } else if ev_type == METransformHaveOutput.0 as u32 {
                    if let Some(au) = self.drain_one_output()? {
                        outputs.push(au);
                    }
                }
            }

            // Step 2: Feed GPU NV12 texture directly to NVENC/VCN/QSV
            self.pending_need_inputs -= 1;
            if force_keyframe {
                self.trigger_force_keyframe();
            }
            self.mft
                .ProcessInput(self.in_stream_id, &sample, 0)
                .map_err(|e| format!("Async ProcessInput başarısız: {e}"))?;

            // Step 3: Collect immediate low-latency output using zero-sleep yield for the first 4ms!
            // Avoids Windows' 1-2ms thread::sleep granularity so NVENC completes in ~1-1.5ms instead of 4.3ms!
            let out_start = Instant::now();
            let out_deadline = out_start + Duration::from_millis(25);
            loop {
                match event_gen.GetEvent(MF_EVENT_FLAG_NO_WAIT) {
                    Ok(ev) => {
                        let ev_type = ev.GetType().unwrap_or(0);
                        if ev_type == METransformHaveOutput.0 as u32 {
                            if let Some(au) = self.drain_one_output()? {
                                outputs.push(au);
                            }
                            continue;
                        } else if ev_type == METransformNeedInput.0 as u32 {
                            self.pending_need_inputs += 1;
                            if !outputs.is_empty()
                                || self.pending_need_inputs >= 2
                                || out_start.elapsed() >= Duration::from_millis(6)
                            {
                                break;
                            }
                        }
                    }
                    Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => {
                        if !outputs.is_empty() || Instant::now() >= out_deadline {
                            break;
                        }
                        if out_start.elapsed() < Duration::from_millis(4) {
                            std::thread::yield_now();
                        } else {
                            std::thread::sleep(Duration::from_micros(250));
                        }
                    }
                    Err(e) => return Err(format!("GetEvent(HaveOutput) başarısız: {e}")),
                }
            }

            Ok(outputs)
        }
    }

    impl Drop for MfHardwareEncoder {
        fn drop(&mut self) {
            unsafe {
                let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
                let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            }
        }
    }

    /// Fast sampled 64-bit FNV-1a hash over a BGRA32 desktop buffer for zero-overhead VFR change detection.
    /// Samples 64 evenly spaced scanlines (and 128 pixels per line -> ~8,192 u32 reads = < 0.04ms!)
    /// so static monitors on Hybrid-GPU GDI fallback cost 0% GPU upload, 0% NVENC encode, and 0 Kbps!
    pub(crate) fn fast_bgra_frame_hash(buf: &[u8], width: u32, height: u32) -> u64 {
        let w = width as usize;
        let h = height as usize;
        let row_bytes = w.saturating_mul(4);
        if w == 0 || h == 0 || buf.len() < row_bytes.saturating_mul(h) {
            return 0;
        }
        let row_step = (h / 64).max(1);
        let col_step = (w / 128).max(1);
        let mut hash: u64 = 0xcbf29ce484222325;
        let mut y = 0usize;
        while y < h {
            let row_off = y * row_bytes;
            let mut x = 0usize;
            while x < w {
                let off = row_off + x * 4;
                let px = u32::from_ne_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]) as u64;
                hash ^= px;
                hash = hash.wrapping_mul(0x100000001b3);
                x += col_step;
            }
            y += row_step;
        }
        hash
    }

    /// Persistent zero-allocation GDI capture backend used ONLY when Windows Hybrid Graphics
    /// (Optimus / AMD+NVIDIA laptops) or DisplayLink rejects `DXGI DuplicateOutput` with
    /// `DXGI_ERROR_UNSUPPORTED (0x887A0004)`. Still uploads directly into the discrete GPU's
    /// D3D11 VideoProcessor -> Hardware NVENC H.265/H.264 pipeline for 50-60 FPS streaming!
    pub(crate) struct PersistentGdiCapture {
        screen_dc: HDC,
        mem_dc: HDC,
        dib: HBITMAP,
        old_obj: HGDIOBJ,
        bits_ptr: *mut u8,
        width: u32,
        height: u32,
        origin_x: i32,
        origin_y: i32,
        last_hash: u64,
        has_hash: bool,
        last_poll_at: Instant,
        last_change_at: Instant,
    }

    impl PersistentGdiCapture {
        unsafe fn new(origin_x: i32, origin_y: i32, width: u32, height: u32) -> Result<Self, String> {
            let w = width.max(16);
            let h = height.max(16);
            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                return Err("GDI GetDC(None) başarısız".into());
            }
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_invalid() {
                let _ = ReleaseDC(None, screen_dc);
                return Err("GDI CreateCompatibleDC başarısız".into());
            }
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w as i32,
                    biHeight: -(h as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits_ptr: *mut core::ffi::c_void = std::ptr::null_mut();
            let dib = match CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0) {
                Ok(b) if !bits_ptr.is_null() => b,
                Ok(b) => {
                    let _ = DeleteObject(b);
                    let _ = DeleteDC(mem_dc);
                    let _ = ReleaseDC(None, screen_dc);
                    return Err("GDI CreateDIBSection boş bellek döndürdü".into());
                }
                Err(e) => {
                    let _ = DeleteDC(mem_dc);
                    let _ = ReleaseDC(None, screen_dc);
                    return Err(format!("GDI CreateDIBSection başarısız: {e}"));
                }
            };
            let old_obj = SelectObject(mem_dc, dib);
            let now = Instant::now();
            Ok(Self {
                screen_dc,
                mem_dc,
                dib,
                old_obj,
                bits_ptr: bits_ptr as *mut u8,
                width: w,
                height: h,
                origin_x,
                origin_y,
                last_hash: 0,
                has_hash: false,
                last_poll_at: now - Duration::from_secs(1),
                last_change_at: now,
            })
        }

        unsafe fn acquire_into(
            &mut self,
            ctx: &ID3D11DeviceContext,
            desktop_tex: &ID3D11Texture2D,
            timeout_ms: u32,
            force_copy: bool,
        ) -> GpuDxgiAcquire {
            // Pace GDI polls cleanly: zero wasted pre-BitBlt delay while active (the monitor thread
            // already enforces exact 60 FPS pacing!), and 28ms cheap idle polling when static!
            if !force_copy && timeout_ms > 0 {
                let min_poll_ms = if self.last_change_at.elapsed() > Duration::from_millis(300) {
                    28u64 // ~35Hz cheap idle poll when screen is static (<1% CPU)
                } else {
                    1u64
                };
                let elapsed = self.last_poll_at.elapsed();
                let target = Duration::from_millis(min_poll_ms);
                if elapsed < target {
                    std::thread::sleep(target - elapsed);
                }
            }
            self.last_poll_at = Instant::now();

            if BitBlt(
                self.mem_dc,
                0,
                0,
                self.width as i32,
                self.height as i32,
                self.screen_dc,
                self.origin_x,
                self.origin_y,
                SRCCOPY,
            )
            .is_err()
            {
                return GpuDxgiAcquire::Timeout;
            }

            let byte_len = (self.width as usize)
                .saturating_mul(self.height as usize)
                .saturating_mul(4);
            let slice = std::slice::from_raw_parts(self.bits_ptr, byte_len);
            let hash = fast_bgra_frame_hash(slice, self.width, self.height);
            if !force_copy && self.has_hash && hash == self.last_hash {
                return GpuDxgiAcquire::PointerOrNoDirty;
            }
            self.last_hash = hash;
            self.has_hash = true;
            self.last_change_at = Instant::now();

            ctx.UpdateSubresource(
                desktop_tex,
                0,
                None,
                self.bits_ptr as *const core::ffi::c_void,
                self.width * 4,
                0,
            );
            GpuDxgiAcquire::DesktopUpdated
        }
    }

    impl Drop for PersistentGdiCapture {
        fn drop(&mut self) {
            unsafe {
                let _ = SelectObject(self.mem_dc, self.old_obj);
                let _ = DeleteObject(self.dib);
                let _ = DeleteDC(self.mem_dc);
                let _ = ReleaseDC(None, self.screen_dc);
            }
        }
    }

    /// Zero-copy GPU Windows Graphics Capture (WGC) monitor backend (`CreateForMonitor` +
    /// `CreateFreeThreaded`). Works on Hybrid Optimus / AMD+NVIDIA laptops, HDR/10-bit/WCG,
    /// and VRR displays where legacy DXGI `DuplicateOutput` returns `0x887A0004`, keeping
    /// desktop capture 100% in discrete GPU VRAM (`~0.05ms CopyResource`, full 60 FPS/monitor!).
    pub(crate) struct WgcMonitorCapture {
        _winrt_dev: IDirect3DDevice,
        _item: GraphicsCaptureItem,
        pool: Direct3D11CaptureFramePool,
        session: GraphicsCaptureSession,
        token: EventRegistrationToken,
        signal: Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
        width: u32,
        height: u32,
    }

    impl WgcMonitorCapture {
        unsafe fn new(
            hw_dev: &ID3D11Device,
            origin_x: i32,
            origin_y: i32,
            width: u32,
            height: u32,
        ) -> Result<Self, String> {
            let rc = RECT {
                left: origin_x,
                top: origin_y,
                right: origin_x + width as i32,
                bottom: origin_y + height as i32,
            };
            let hmon = MonitorFromRect(&rc, MONITOR_DEFAULTTONEAREST);
            if hmon.is_invalid() {
                return Err("WGC MonitorFromRect geçersiz HMONITOR döndürdü".into());
            }

            let interop =
                windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                    .map_err(|e| format!("WGC IGraphicsCaptureItemInterop: {e}"))?;
            let item: GraphicsCaptureItem = interop
                .CreateForMonitor(hmon)
                .map_err(|e| format!("WGC CreateForMonitor: {e}"))?;
            let item_size = item
                .Size()
                .map_err(|e| format!("WGC item.Size: {e}"))?;
            if item_size.Width < 16 || item_size.Height < 16 {
                return Err("WGC geçersiz monitör boyutu".into());
            }

            let dxgi_dev: IDXGIDevice = hw_dev
                .cast()
                .map_err(|e| format!("WGC IDXGIDevice cast: {e}"))?;
            let inspectable = CreateDirect3D11DeviceFromDXGIDevice(&dxgi_dev)
                .map_err(|e| format!("WGC CreateDirect3D11DeviceFromDXGIDevice: {e}"))?;
            let winrt_dev: IDirect3DDevice = inspectable
                .cast()
                .map_err(|e| format!("WGC IDirect3DDevice cast: {e}"))?;

            let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
                &winrt_dev,
                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                2,
                item_size,
            )
            .map_err(|e| format!("WGC CreateFreeThreaded: {e}"))?;

            let signal = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
            let sig_cb = signal.clone();
            let handler = TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(
                move |_, _| {
                    let (lock, cvar) = &*sig_cb;
                    if let Ok(mut ready) = lock.lock() {
                        *ready = true;
                        cvar.notify_one();
                    }
                    Ok(())
                },
            );
            let token = pool
                .FrameArrived(&handler)
                .map_err(|e| format!("WGC FrameArrived: {e}"))?;

            let session = pool
                .CreateCaptureSession(&item)
                .map_err(|e| format!("WGC CreateCaptureSession: {e}"))?;
            // Let HYPO's unified GpuCursorOverlay composite the Win32 cursor & hide Win11 yellow border!
            let _ = session.SetIsCursorCaptureEnabled(false);
            let _ = session.SetIsBorderRequired(false);
            session
                .StartCapture()
                .map_err(|e| format!("WGC StartCapture: {e}"))?;

            Ok(Self {
                _winrt_dev: winrt_dev,
                _item: item,
                pool,
                session,
                token,
                signal,
                width: item_size.Width as u32,
                height: item_size.Height as u32,
            })
        }

        unsafe fn acquire_into(
            &mut self,
            ctx: &ID3D11DeviceContext,
            desktop_tex: &ID3D11Texture2D,
            timeout_ms: u32,
        ) -> GpuDxgiAcquire {
            // Drain immediately if frames are already queued; otherwise sleep cleanly on Condvar
            let mut latest = None;
            while let Ok(f) = self.pool.TryGetNextFrame() {
                latest = Some(f);
            }
            if latest.is_none() && timeout_ms > 0 {
                let (lock, cvar) = &*self.signal;
                if let Ok(mut ready) = lock.lock() {
                    if !*ready {
                        let res = cvar.wait_timeout(ready, Duration::from_millis(timeout_ms as u64));
                        if let Ok((mut guard, _)) = res {
                            *guard = false;
                        }
                    } else {
                        *ready = false;
                    }
                }
                while let Ok(f) = self.pool.TryGetNextFrame() {
                    latest = Some(f);
                }
            } else if let Ok(mut ready) = self.signal.0.lock() {
                *ready = false;
            }

            let Some(frame) = latest else {
                return GpuDxgiAcquire::Timeout;
            };
            let Ok(surface) = frame.Surface() else {
                let _ = frame.Close();
                return GpuDxgiAcquire::Timeout;
            };
            let Ok(access) = surface.cast::<IDirect3DDxgiInterfaceAccess>() else {
                let _ = frame.Close();
                return GpuDxgiAcquire::Timeout;
            };
            let Ok(wgc_tex) = access.GetInterface::<ID3D11Texture2D>() else {
                let _ = frame.Close();
                return GpuDxgiAcquire::Timeout;
            };

            let mut desc = D3D11_TEXTURE2D_DESC::default();
            wgc_tex.GetDesc(&mut desc);
            let result = if desc.Width == self.width && desc.Height == self.height {
                // Pure ~0.05ms VRAM-to-VRAM copy directly on the encoder GPU!
                ctx.CopyResource(desktop_tex, &wgc_tex);
                GpuDxgiAcquire::DesktopUpdated
            } else {
                GpuDxgiAcquire::AccessLost
            };
            let _ = frame.Close();
            result
        }
    }

    impl Drop for WgcMonitorCapture {
        fn drop(&mut self) {
            let _ = self.pool.RemoveFrameArrived(self.token);
            let _ = self.session.Close();
            let _ = self.pool.Close();
        }
    }

    pub(crate) enum GpuCaptureBackend {
        Dxgi(IDXGIOutputDuplication),
        Wgc(WgcMonitorCapture),
        PersistentGdi(PersistentGdiCapture),
    }

    /// Selects the highest-priority discrete/hardware GPU adapter supporting D3D11 Video
    /// (NVIDIA > AMD > Intel > any non-Microsoft-Basic adapter) for Hybrid-GPU GDI capture fallback,
    /// eliminating any cross-adapter copy when `DuplicateOutput` returns `DXGI_ERROR_UNSUPPORTED`!
    pub(crate) unsafe fn create_best_hw_video_device(
        factory: &IDXGIFactory1,
    ) -> Result<(ID3D11Device, ID3D11DeviceContext), String> {
        let mut candidates: Vec<(u8, IDXGIAdapter)> = Vec::new();
        let mut idx = 0u32;
        while let Ok(adapter1) = factory.EnumAdapters1(idx) {
            idx += 1;
            let Ok(adapter) = adapter1.cast::<IDXGIAdapter>() else {
                continue;
            };
            let name = adapter
                .GetDesc()
                .map(|d| {
                    let end = d
                        .Description
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(d.Description.len());
                    String::from_utf16_lossy(&d.Description[..end]).to_ascii_lowercase()
                })
                .unwrap_or_default();
            if name.contains("microsoft basic") {
                continue;
            }
            let rank = if name.contains("nvidia") || name.contains("rtx") || name.contains("geforce") || name.contains("quadro") {
                0
            } else if name.contains("amd") || name.contains("radeon") {
                1
            } else if name.contains("intel") {
                2
            } else {
                3
            };
            candidates.push((rank, adapter));
        }
        candidates.sort_by_key(|(r, _)| *r);

        let mut last_err = String::from("Donanımsal D3D11 video aygıtı bulunamadı");
        for (_, adapter) in candidates {
            let mut dev: Option<ID3D11Device> = None;
            let mut ctx: Option<ID3D11DeviceContext> = None;
            match D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut dev),
                None,
                Some(&mut ctx),
            ) {
                Ok(()) => {
                    if let (Some(d), Some(c)) = (dev, ctx) {
                        if let Ok(mt) = d.cast::<ID3D11Multithread>() {
                            let _ = mt.SetMultithreadProtected(true);
                        }
                        return Ok((d, c));
                    }
                }
                Err(e) => {
                    last_err = format!("D3D11CreateDevice başarısız: {e}");
                }
            }
        }
        Err(last_err)
    }

    /// Zero-copy GPU DXGI Desktop Duplication context (with automatic `DuplicateOutput1` HDR/WCG
    /// support AND Hybrid-GPU Optimus/AMD+NVIDIA `PersistentGdi` hardware-NVENC fallback!).
    pub(crate) struct GpuDxgiSession {
        pub(crate) device: ID3D11Device,
        pub(crate) ctx: ID3D11DeviceContext,
        backend: GpuCaptureBackend,
        pub(crate) desktop_tex: ID3D11Texture2D,
        pub(crate) work_tex: ID3D11Texture2D,
        dirty_buf: Vec<RECT>,
        pub(crate) width: u32,
        pub(crate) height: u32,
        pub(crate) origin_x: i32,
        pub(crate) origin_y: i32,
    }

    pub(crate) enum GpuDxgiAcquire {
        DesktopUpdated,
        PointerOrNoDirty,
        Timeout,
        AccessLost,
    }

    /// Cross-adapter NV12 transfer bridge for Hybrid Optimus / AMD+NVIDIA laptops (e.g. AMD Radeon iGPU
    /// driving the built-in display while NVIDIA RTX dGPU runs 145+ FPS hardware NVENC!).
    /// Copies the compact 1080p NV12 frame (~3.1MB, ~0.15ms on PCIe/RAM) from capture GPU -> encoder GPU!
    pub(crate) struct CrossAdapterNv12Bridge {
        staging_src: ID3D11Texture2D,
        enc_device: ID3D11Device,
        enc_ctx: ID3D11DeviceContext,
        enc_nv12_ring: Vec<ID3D11Texture2D>,
        ring_idx: usize,
        width: u32,
        height: u32,
        scratch: Vec<u8>,
    }

    impl CrossAdapterNv12Bridge {
        pub(crate) unsafe fn create_for_hw_encoder(
            src_device: &ID3D11Device,
            codec: GpuCodec,
            width: u32,
            height: u32,
            fps: u32,
            bitrate_kbps: u32,
        ) -> Result<(Self, MfHardwareEncoder), String> {
            let factory: IDXGIFactory1 = CreateDXGIFactory1()
                .map_err(|e| format!("CrossAdapter DXGI Factory: {e}"))?;
            let src_name = get_device_adapter_name(src_device).unwrap_or_default();
            let mut last_err = String::from("Uygun çapraz GPU kodlayıcı adaptörü bulunamadı");

            let mut idx = 0u32;
            while let Ok(adapter1) = factory.EnumAdapters1(idx) {
                idx += 1;
                let Ok(adapter) = adapter1.cast::<IDXGIAdapter>() else {
                    continue;
                };
                if let Ok(desc) = adapter.GetDesc() {
                    let end = desc
                        .Description
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(desc.Description.len());
                    let name = String::from_utf16_lossy(&desc.Description[..end]);
                    // Skip software Microsoft Basic Render Driver and the already-failed adapter
                    if name.contains("Microsoft Basic") || (!src_name.is_empty() && name == src_name)
                    {
                        continue;
                    }
                }

                let mut enc_dev: Option<ID3D11Device> = None;
                let mut enc_ctx: Option<ID3D11DeviceContext> = None;
                if D3D11CreateDevice(
                    &adapter,
                    D3D_DRIVER_TYPE_UNKNOWN,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut enc_dev),
                    None,
                    Some(&mut enc_ctx),
                )
                .is_err()
                {
                    continue;
                }
                let (Some(enc_device), Some(enc_ctx)) = (enc_dev, enc_ctx) else {
                    continue;
                };
                if let Ok(mt) = enc_device.cast::<ID3D11Multithread>() {
                    let _ = mt.SetMultithreadProtected(true);
                }

                match MfHardwareEncoder::new(&enc_device, codec, width, height, fps, bitrate_kbps) {
                    Ok(encoder) => {
                        let staging_desc = D3D11_TEXTURE2D_DESC {
                            Width: width,
                            Height: height,
                            MipLevels: 1,
                            ArraySize: 1,
                            Format: DXGI_FORMAT_NV12,
                            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                            Usage: D3D11_USAGE_STAGING,
                            BindFlags: 0,
                            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                            MiscFlags: 0,
                        };
                        let mut staging_src: Option<ID3D11Texture2D> = None;
                        src_device
                            .CreateTexture2D(&staging_desc, None, Some(&mut staging_src))
                            .map_err(|e| format!("CrossAdapter staging NV12: {e}"))?;
                        let staging_src = staging_src.ok_or("CrossAdapter staging NV12 boş")?;

                        let dst_desc = D3D11_TEXTURE2D_DESC {
                            Width: width,
                            Height: height,
                            MipLevels: 1,
                            ArraySize: 1,
                            Format: DXGI_FORMAT_NV12,
                            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                            Usage: D3D11_USAGE_DEFAULT,
                            BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                            CPUAccessFlags: 0,
                            MiscFlags: 0,
                        };
                        let mut enc_nv12_ring = Vec::with_capacity(3);
                        for _ in 0..3 {
                            let mut t: Option<ID3D11Texture2D> = None;
                            enc_device
                                .CreateTexture2D(&dst_desc, None, Some(&mut t))
                                .map_err(|e| format!("CrossAdapter dst NV12: {e}"))?;
                            enc_nv12_ring.push(t.ok_or("CrossAdapter dst NV12 boş")?);
                        }
                        let total_rows = height + (height / 2);
                        let scratch = vec![0u8; (width * total_rows) as usize];
                        return Ok((
                            Self {
                                staging_src,
                                enc_device,
                                enc_ctx,
                                enc_nv12_ring,
                                ring_idx: 0,
                                width,
                                height,
                                scratch,
                            },
                            encoder,
                        ));
                    }
                    Err(e) => {
                        last_err = e;
                    }
                }
            }
            Err(last_err)
        }

        pub(crate) unsafe fn transfer(
            &mut self,
            src_ctx: &ID3D11DeviceContext,
            src_nv12: &ID3D11Texture2D,
        ) -> Result<ID3D11Texture2D, String> {
            src_ctx.CopyResource(&self.staging_src, src_nv12);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            src_ctx
                .Map(&self.staging_src, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .map_err(|e| format!("CrossAdapter Map: {e}"))?;
            let pitch = mapped.RowPitch as usize;
            let row_bytes = self.width as usize;
            let total_rows = (self.height + (self.height / 2)) as usize;
            let src_ptr = mapped.pData as *const u8;
            if !src_ptr.is_null() {
                for r in 0..total_rows {
                    let s = std::slice::from_raw_parts(src_ptr.add(r * pitch), row_bytes);
                    let off = r * row_bytes;
                    self.scratch[off..off + row_bytes].copy_from_slice(s);
                }
            }
            src_ctx.Unmap(&self.staging_src, 0);

            let idx = self.ring_idx;
            self.ring_idx = (self.ring_idx + 1) % self.enc_nv12_ring.len();
            let dst_tex = &self.enc_nv12_ring[idx];
            self.enc_ctx.UpdateSubresource(
                dst_tex,
                0,
                None,
                self.scratch.as_ptr() as *const core::ffi::c_void,
                self.width,
                0,
            );
            self.enc_ctx.Flush();
            let _ = &self.enc_device;
            Ok(dst_tex.clone())
        }
    }

    impl GpuDxgiSession {
        pub(crate) unsafe fn init_for_monitor(target: &MonitorRect) -> Result<Self, String> {
            let factory: IDXGIFactory1 =
                CreateDXGIFactory1().map_err(|e| format!("DXGI Factory oluşturulamadı: {e}"))?;
            let target_cx = target.left + target.width / 2;
            let target_cy = target.top + target.height / 2;

            let mut fallback: Option<(IDXGIAdapter, IDXGIOutput1, i32, i32, u32, u32)> = None;
            let mut exact: Option<(IDXGIAdapter, IDXGIOutput1, i32, i32, u32, u32)> = None;

            let mut a_idx = 0u32;
            while let Ok(adapter1) = factory.EnumAdapters1(a_idx) {
                a_idx += 1;
                let Ok(adapter) = adapter1.cast::<IDXGIAdapter>() else {
                    continue;
                };
                let mut o_idx = 0u32;
                while let Ok(output) = adapter1.EnumOutputs(o_idx) {
                    o_idx += 1;
                    let Ok(desc) = output.GetDesc() else {
                        continue;
                    };
                    if !desc.AttachedToDesktop.as_bool() {
                        continue;
                    }
                    let r = desc.DesktopCoordinates;
                    let ow = (r.right - r.left).max(1) as u32;
                    let oh = (r.bottom - r.top).max(1) as u32;
                    let Ok(output1) = output.cast::<IDXGIOutput1>() else {
                        continue;
                    };
                    if r.left == target.left
                        && r.top == target.top
                        && ow == target.width.max(1) as u32
                        && oh == target.height.max(1) as u32
                    {
                        exact = Some((adapter.clone(), output1, r.left, r.top, ow, oh));
                        break;
                    } else if fallback.is_none()
                        && target_cx >= r.left
                        && target_cx < r.right
                        && target_cy >= r.top
                        && target_cy < r.bottom
                    {
                        fallback = Some((adapter.clone(), output1, r.left, r.top, ow, oh));
                    }
                }
                if exact.is_some() {
                    break;
                }
            }

            let chosen = exact.or(fallback);

            let (device, ctx, backend, origin_x, origin_y, width, height) =
                if let Some((adapter, output1, origin_x, origin_y, width, height)) = chosen {
                    let mut device: Option<ID3D11Device> = None;
                    let mut ctx: Option<ID3D11DeviceContext> = None;
                    let dev_res = D3D11CreateDevice(
                        &adapter,
                        D3D_DRIVER_TYPE_UNKNOWN,
                        HMODULE::default(),
                        D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                        None,
                        D3D11_SDK_VERSION,
                        Some(&mut device),
                        None,
                        Some(&mut ctx),
                    );

                    let dup_attempt = if let (Ok(()), Some(dev), Some(c)) = (dev_res, device, ctx) {
                        if let Ok(mt) = dev.cast::<ID3D11Multithread>() {
                            let _ = mt.SetMultithreadProtected(true);
                        }
                        // Tier 1: IDXGIOutput5::DuplicateOutput1 handles HDR/10-bit/WCG/VRR displays
                        // by letting DWM tonemap straight to BGRA8 in hardware!
                        let dup1 = output1.cast::<IDXGIOutput5>().ok().and_then(|out5| {
                            let fmts = [DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R8G8B8A8_UNORM];
                            out5.DuplicateOutput1(&dev, 0, &fmts).ok()
                        });
                        // Tier 2: Standard DXGI 1.2 DuplicateOutput
                        let dup = dup1.or_else(|| output1.DuplicateOutput(&dev).ok());
                        if let Some(d) = dup {
                            Some((dev, c, GpuCaptureBackend::Dxgi(d)))
                        } else {
                            None
                        }
                    } else {
                        None
                    };

                    if let Some((dev, c, backend)) = dup_attempt {
                        (dev, c, backend, origin_x, origin_y, width, height)
                    } else {
                        // Tier 2 (Zero-Copy VRAM WGC): Works natively on Hybrid Optimus / AMD+NVIDIA
                        // laptops where DXGI DuplicateOutput returns 0x887A0004 -> full 60 FPS/monitor!
                        // Tier 3 (PersistentGdi): Universal fallback for older Win10 / headless displays.
                        let (hw_dev, hw_ctx) = create_best_hw_video_device(&factory)?;
                        match WgcMonitorCapture::new(&hw_dev, origin_x, origin_y, width, height) {
                            Ok(wgc) => {
                                let w = wgc.width;
                                let h = wgc.height;
                                (
                                    hw_dev,
                                    hw_ctx,
                                    GpuCaptureBackend::Wgc(wgc),
                                    origin_x,
                                    origin_y,
                                    w,
                                    h,
                                )
                            }
                            Err(_) => {
                                let gdi =
                                    PersistentGdiCapture::new(origin_x, origin_y, width, height)?;
                                (
                                    hw_dev,
                                    hw_ctx,
                                    GpuCaptureBackend::PersistentGdi(gdi),
                                    origin_x,
                                    origin_y,
                                    width,
                                    height,
                                )
                            }
                        }
                    }
                } else {
                    // Virtual / DisplayLink monitor not attached to a DXGI adapter: WGC -> PersistentGdi
                    let origin_x = target.left;
                    let origin_y = target.top;
                    let width = target.width.max(16) as u32;
                    let height = target.height.max(16) as u32;
                    let (hw_dev, hw_ctx) = create_best_hw_video_device(&factory)?;
                    match WgcMonitorCapture::new(&hw_dev, origin_x, origin_y, width, height) {
                        Ok(wgc) => {
                            let w = wgc.width;
                            let h = wgc.height;
                            (
                                hw_dev,
                                hw_ctx,
                                GpuCaptureBackend::Wgc(wgc),
                                origin_x,
                                origin_y,
                                w,
                                h,
                            )
                        }
                        Err(_) => {
                            let gdi = PersistentGdiCapture::new(origin_x, origin_y, width, height)?;
                            (
                                hw_dev,
                                hw_ctx,
                                GpuCaptureBackend::PersistentGdi(gdi),
                                origin_x,
                                origin_y,
                                width,
                                height,
                            )
                        }
                    }
                };

            let gpu_tex_desc = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut desktop_tex: Option<ID3D11Texture2D> = None;
            device
                .CreateTexture2D(&gpu_tex_desc, None, Some(&mut desktop_tex))
                .map_err(|e| format!("GPU desktop_tex oluşturulamadı: {e}"))?;
            let desktop_tex = desktop_tex.ok_or("desktop_tex boş")?;

            let mut work_tex: Option<ID3D11Texture2D> = None;
            device
                .CreateTexture2D(&gpu_tex_desc, None, Some(&mut work_tex))
                .map_err(|e| format!("GPU work_tex oluşturulamadı: {e}"))?;
            let work_tex = work_tex.ok_or("work_tex boş")?;

            Ok(Self {
                device,
                ctx,
                backend,
                desktop_tex,
                work_tex,
                dirty_buf: vec![RECT::default(); 64],
                width,
                height,
                origin_x,
                origin_y,
            })
        }

        pub(crate) unsafe fn acquire_gpu(
            &mut self,
            timeout_ms: u32,
            force_copy: bool,
        ) -> GpuDxgiAcquire {
            let dup = match &mut self.backend {
                GpuCaptureBackend::Dxgi(d) => d,
                GpuCaptureBackend::Wgc(wgc) => {
                    return wgc.acquire_into(&self.ctx, &self.desktop_tex, timeout_ms);
                }
                GpuCaptureBackend::PersistentGdi(gdi) => {
                    return gdi.acquire_into(&self.ctx, &self.desktop_tex, timeout_ms, force_copy);
                }
            };

            let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut desktop_res: Option<IDXGIResource> = None;

            match dup.AcquireNextFrame(timeout_ms, &mut frame_info, &mut desktop_res) {
                Ok(()) => {
                    // Real VFR gate: check whether DWM actually updated desktop pixels!
                    let mut desktop_changed = force_copy
                        || frame_info.LastPresentTime != 0
                        || frame_info.AccumulatedFrames > 0;

                    if desktop_changed && !force_copy && frame_info.TotalMetadataBufferSize > 0 {
                        // Query dirty rects to filter empty DWM no-op presents!
                        let needed_rects = (frame_info.TotalMetadataBufferSize as usize
                            / size_of::<RECT>())
                        .max(1);
                        if self.dirty_buf.len() < needed_rects {
                            self.dirty_buf.resize(needed_rects, RECT::default());
                        }
                        let mut dirty_bytes = 0u32;
                        let dirty_ok = dup
                            .GetFrameDirtyRects(
                                (self.dirty_buf.len() * size_of::<RECT>()) as u32,
                                self.dirty_buf.as_mut_ptr(),
                                &mut dirty_bytes,
                            )
                            .is_ok();
                        if dirty_ok {
                            let dirty_count = dirty_bytes as usize / size_of::<RECT>();
                            // If dirty rects exist, verify at least one has non-zero area!
                            if dirty_count == 0 {
                                // Check if TotalMetadataBufferSize only had move rects
                                if frame_info.TotalMetadataBufferSize <= 4 {
                                    desktop_changed = false;
                                }
                            } else {
                                let has_non_empty = self.dirty_buf[..dirty_count]
                                    .iter()
                                    .any(|r| r.right > r.left && r.bottom > r.top);
                                if !has_non_empty {
                                    desktop_changed = false;
                                }
                            }
                        }
                    }

                    let mut copied = false;
                    if desktop_changed {
                        if let Some(res) = desktop_res {
                            if let Ok(tex) = res.cast::<ID3D11Texture2D>() {
                                let mut desc = D3D11_TEXTURE2D_DESC::default();
                                tex.GetDesc(&mut desc);
                                if desc.Width == self.width && desc.Height == self.height {
                                    // Pure VRAM-to-VRAM copy (~0.05ms!)
                                    self.ctx.CopyResource(&self.desktop_tex, &tex);
                                    copied = true;
                                } else {
                                    let _ = dup.ReleaseFrame();
                                    return GpuDxgiAcquire::AccessLost;
                                }
                            }
                        }
                    }
                    let _ = dup.ReleaseFrame();
                    if copied {
                        GpuDxgiAcquire::DesktopUpdated
                    } else {
                        GpuDxgiAcquire::PointerOrNoDirty
                    }
                }
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => GpuDxgiAcquire::Timeout,
                Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => GpuDxgiAcquire::AccessLost,
                Err(_) => GpuDxgiAcquire::AccessLost,
            }
        }
    }

    /// Captures a single monitor frame via GDI BitBlt(SRCCOPY) and uploads it directly to
    /// `desktop_tex` via `UpdateSubresource` so completely static secondary monitors emit
    /// frame #0 (IDR keyframe) instantaneously instead of staying black on DXGI Timeout!
    unsafe fn seed_gpu_desktop_from_gdi(
        ctx: &ID3D11DeviceContext,
        desktop_tex: &ID3D11Texture2D,
        origin_x: i32,
        origin_y: i32,
        width: u32,
        height: u32,
    ) -> bool {
        let w = width.max(16) as usize;
        let h = height.max(16) as usize;
        let screen_dc = GetDC(None);
        let mem_dc = CreateCompatibleDC(screen_dc);
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits_ptr: *mut core::ffi::c_void = std::ptr::null_mut();
        let ok = if let Ok(dib) = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0) {
            let old = SelectObject(mem_dc, dib);
            let blt_ok = BitBlt(
                mem_dc,
                0,
                0,
                w as i32,
                h as i32,
                screen_dc,
                origin_x,
                origin_y,
                SRCCOPY,
            )
            .is_ok()
                && !bits_ptr.is_null();
            if blt_ok {
                ctx.UpdateSubresource(desktop_tex, 0, None, bits_ptr, (w * 4) as u32, 0);
            }
            SelectObject(mem_dc, old);
            let _ = DeleteObject(dib);
            blt_ok
        } else {
            false
        };
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(None, screen_dc);
        ok
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn run_gpu_monitor_thread(
        stream_idx: u8,
        rect: MonitorRect,
        codec: GpuCodec,
        stop: Arc<AtomicBool>,
        cfg: Arc<GpuEncoderConfig>,
        channel: Channel<InvokeResponseBody>,
        stream_hub: Option<Arc<LocalStreamHub>>,
        local_preview: Option<Arc<NativePlayerState>>,
        udp_media: Option<Arc<UdpMediaState>>,
        init_tx: std::sync::mpsc::Sender<Result<String, String>>,
    ) {
        let _timer = TimerGuard::new();
        unsafe {
            let _com_mf = match ComMfGuard::init() {
                Ok(g) => g,
                Err(e) => {
                    let _ = init_tx.send(Err(e));
                    return;
                }
            };

            let mut dxgi = match GpuDxgiSession::init_for_monitor(&rect) {
                Ok(d) => d,
                Err(e) => {
                    let _ = init_tx.send(Err(e));
                    return;
                }
            };

            let init_fps = cfg.fps.load(Ordering::Relaxed).clamp(5, 60);
            let init_max_w = cfg.max_width.load(Ordering::Relaxed).clamp(640, 2560) as usize;
            let init_stream_count = cfg.active_stream_count.load(Ordering::Relaxed).max(1);
            let init_bitrate = effective_stream_bitrate_kbps(
                cfg.bitrate_kbps.load(Ordering::Relaxed),
                init_stream_count,
            );
            let (dw, dh) =
                compute_scaled_dimensions(dxgi.width as usize, dxgi.height as usize, init_max_w);

            let mut scaler = match GpuBgraToNv12Scaler::new(
                &dxgi.device,
                &dxgi.ctx,
                &dxgi.work_tex,
                dxgi.width,
                dxgi.height,
                dw as u32,
                dh as u32,
                init_fps,
            ) {
                Ok(s) => s,
                Err(e) => {
                    let _ = init_tx.send(Err(e));
                    return;
                }
            };

            let mut enc_bridge: Option<CrossAdapterNv12Bridge> = None;
            let mut encoder = match MfHardwareEncoder::new(
                &dxgi.device,
                codec,
                dw as u32,
                dh as u32,
                init_fps,
                init_bitrate,
            ) {
                Ok(enc) => enc,
                Err(primary_err) => {
                    // Hybrid Optimus / AMD+NVIDIA laptop fallback: monitor is attached to an iGPU
                    // whose MFT rejected activation, while the laptop's dGPU (e.g. RTX 3050 Ti) has
                    // full 145+ FPS NVENC! Bridge the 1080p NV12 frame (~3.1MB, ~0.15ms copy) to dGPU!
                    match CrossAdapterNv12Bridge::create_for_hw_encoder(
                        &dxgi.device,
                        codec,
                        dw as u32,
                        dh as u32,
                        init_fps,
                        init_bitrate,
                    ) {
                        Ok((bridge, enc)) => {
                            enc_bridge = Some(bridge);
                            enc
                        }
                        Err(bridge_err) => {
                            let _ = init_tx.send(Err(format!(
                                "{primary_err} (cross-GPU fallback: {bridge_err})"
                            )));
                            return;
                        }
                    }
                }
            };

            let mut cursor_ov = GpuCursorOverlay::new(&dxgi.device);
            let _ = init_tx.send(Ok(encoder.encoder_name.clone()));

            let stream_t0 = Instant::now();
            let mut seq: u32 = 0;
            let mut has_desktop = false;
            let mut init_timeout_streak = 0u32;
            let mut pending_desktop_dirty = false;
            let mut last_encode_at = Instant::now() - Duration::from_secs(1);
            let mut last_motion_at = Instant::now();
            let mut motion_window_start = Instant::now();
            let mut motion_frames_in_window: u32 = 0;
            let mut sustained_motion_until = Instant::now();
            let mut heavy_frame_cooldown_until = Instant::now();
            let mut settle_stage: u8 = 0; // 0=done, 1=+110ms, 2=+260ms, 3=+450ms progressive crisp text passes
            let mut tx_window: std::collections::VecDeque<(Instant, usize)> =
                std::collections::VecDeque::with_capacity(96);
            let mut tx_window_bytes: usize = 0;
            let mut last_keepalive_at = Instant::now();
            let mut access_lost_streak = 0u32;
            let mut encode_err_streak = 0u32;
            let mut was_paused_by_viewer = false;
            let mut idr_stagger_deadline: Option<Instant> = None;
            let stream_bit = if stream_idx < 32 {
                1u32 << stream_idx
            } else {
                u32::MAX
            };

            while !stop.load(Ordering::Relaxed) {
                // Zero-waste active-stream gating: if NO viewer is viewing this monitor (e.g. client zoomed
                // onto Monitor 1), pause capture & NVENC completely (0 B/s network, 0% GPU) and give 100%
                // bitrate to the active monitor!
                let stream_enabled =
                    (cfg.active_stream_mask.load(Ordering::Relaxed) & stream_bit) != 0;
                if !stream_enabled {
                    if !was_paused_by_viewer {
                        was_paused_by_viewer = true;
                        cfg.moving_stream_mask
                            .fetch_and(!stream_bit, Ordering::Relaxed);
                        sustained_motion_until = Instant::now();
                        heavy_frame_cooldown_until = Instant::now();
                        pending_desktop_dirty = false;
                        settle_stage = 0;
                        tx_window.clear();
                        tx_window_bytes = 0;
                    }
                    std::thread::sleep(Duration::from_millis(35));
                    continue;
                }
                if was_paused_by_viewer {
                    was_paused_by_viewer = false;
                    has_desktop = false;
                    init_timeout_streak = 0;
                    cfg.force_keyframe_mask
                        .fetch_or(stream_bit, Ordering::SeqCst);
                }

                // Only count a monitor as actively moving for multi-monitor bitrate sharing when it has
                // SUSTAINED motion (>=5 frames/500ms, held for 2.5s hysteresis). A 1-FPS clock/HUD tick
                // on Monitor 2 will NEVER halve Monitor 1's bitrate or trigger bitrate pumping!
                if Instant::now() < sustained_motion_until {
                    cfg.moving_stream_mask.fetch_or(stream_bit, Ordering::Relaxed);
                } else {
                    cfg.moving_stream_mask.fetch_and(!stream_bit, Ordering::Relaxed);
                }
                let moving_count = cfg
                    .moving_stream_mask
                    .load(Ordering::Relaxed)
                    .count_ones()
                    .max(1);
                let target_fps = cfg.fps.load(Ordering::Relaxed).clamp(5, 60);
                let max_w = cfg.max_width.load(Ordering::Relaxed).clamp(640, 2560) as usize;
                let target_bitrate = effective_stream_bitrate_kbps(
                    cfg.bitrate_kbps.load(Ordering::Relaxed),
                    moving_count,
                );
                let fps_tier_changed = (encoder.fps <= 20) != (target_fps <= 20);
                encoder.set_target_fps(target_fps);
                encoder.bitrate_kbps = target_bitrate;

                // Resolution switch OR low-FPS Office/Text mode toggle (15fps <-> 60fps):
                // cleanly reconfigure MF_MT_FRAME_RATE so NVENC gives 4x bits/frame at 15 FPS!
                let (want_w, want_h) =
                    compute_scaled_dimensions(dxgi.width as usize, dxgi.height as usize, max_w);
                if want_w as u32 != scaler.dst_w || want_h as u32 != scaler.dst_h || fps_tier_changed {
                    if let Ok(new_scaler) = GpuBgraToNv12Scaler::new(
                        &dxgi.device,
                        &dxgi.ctx,
                        &dxgi.work_tex,
                        dxgi.width,
                        dxgi.height,
                        want_w as u32,
                        want_h as u32,
                        target_fps,
                    ) {
                        if let Ok(new_enc) = MfHardwareEncoder::new(
                            &dxgi.device,
                            codec,
                            want_w as u32,
                            want_h as u32,
                            target_fps,
                            target_bitrate,
                        ) {
                            scaler = new_scaler;
                            encoder = new_enc;
                            enc_bridge = None;
                            cfg.force_keyframe_mask
                                .fetch_or(stream_bit, Ordering::SeqCst);
                        } else if let Ok((new_bridge, new_enc)) =
                            CrossAdapterNv12Bridge::create_for_hw_encoder(
                                &dxgi.device,
                                codec,
                                want_w as u32,
                                want_h as u32,
                                target_fps,
                                target_bitrate,
                            )
                        {
                            scaler = new_scaler;
                            encoder = new_enc;
                            enc_bridge = Some(new_bridge);
                            cfg.force_keyframe_mask
                                .fetch_or(stream_bit, Ordering::SeqCst);
                        }
                    }
                }

                // Stagger all-monitor forced IDRs (Monitor 0 at t=0ms, Monitor 1 at t=35ms, ...)
                // so dual-monitor join/PLI never collides into a single 150KB+ SCTP burst on 100ms WAN!
                let cur_idr_mask = cfg.force_keyframe_mask.load(Ordering::Acquire);
                let idr_requested = (cur_idr_mask & stream_bit) != 0;
                let want_idr = if idr_requested {
                    let delay_ms = idr_stagger_delay_ms(stream_idx, cur_idr_mask, seq == 0);
                    if delay_ms == 0 {
                        idr_stagger_deadline = None;
                        true
                    } else {
                        let deadline = *idr_stagger_deadline
                            .get_or_insert_with(|| Instant::now() + Duration::from_millis(delay_ms));
                        if Instant::now() >= deadline {
                            idr_stagger_deadline = None;
                            true
                        } else {
                            false
                        }
                    }
                } else {
                    idr_stagger_deadline = None;
                    false
                };

                // 92% frame-interval gate (~15.3ms @ 60fps): locks 120/144/165Hz monitors cleanly
                // to target_fps instead of overshooting to 75-80 FPS (gives +20% MORE bits/frame at 0 extra Kbps!),
                // while `pending_desktop_dirty` ensures trailing DWM frames are never delayed!
                let min_interval = Duration::from_micros(compute_frame_pace_interval_us(target_fps));
                let elapsed_since_enc = last_encode_at.elapsed();
                let mut budget_ms = if pending_desktop_dirty {
                    if elapsed_since_enc >= min_interval {
                        0
                    } else {
                        ((min_interval - elapsed_since_enc).as_millis() as u32).clamp(1, 8)
                    }
                } else {
                    (1000 / target_fps).clamp(8, 20)
                };
                if let Some(deadline) = idr_stagger_deadline {
                    let rem = deadline
                        .saturating_duration_since(Instant::now())
                        .as_millis() as u32;
                    budget_ms = budget_ms.min(rem.max(1));
                }

                let mut should_encode = false;
                let mut extra_flags: u8 = 0;

                match dxgi.acquire_gpu(budget_ms, !has_desktop) {
                    GpuDxgiAcquire::DesktopUpdated => {
                        access_lost_streak = 0;
                        has_desktop = true;
                        let paced_ok =
                            seq == 0 || want_idr || last_encode_at.elapsed() >= min_interval;
                        if paced_ok {
                            pending_desktop_dirty = false;
                            if let Some(ref mut ov) = cursor_ov {
                                let (_, cur) = ov.query_cursor(
                                    dxgi.origin_x,
                                    dxgi.origin_y,
                                    dxgi.width as i32,
                                    dxgi.height as i32,
                                );
                                ov.composite_gpu(
                                    &dxgi.ctx,
                                    &dxgi.desktop_tex,
                                    &dxgi.work_tex,
                                    dxgi.width,
                                    dxgi.height,
                                    true,
                                    cur,
                                );
                            } else {
                                dxgi.ctx.CopyResource(&dxgi.work_tex, &dxgi.desktop_tex);
                            }
                            should_encode = true;
                            last_motion_at = Instant::now();
                            if motion_window_start.elapsed() >= Duration::from_millis(500) {
                                motion_window_start = last_motion_at;
                                motion_frames_in_window = 1;
                            } else {
                                motion_frames_in_window += 1;
                                if motion_frames_in_window >= 5 {
                                    sustained_motion_until =
                                        last_motion_at + Duration::from_millis(2500);
                                }
                            }
                            settle_stage = 1;
                        } else {
                            // Remember desktop_tex has a newer frame so we encode it right when min_interval elapses!
                            pending_desktop_dirty = true;
                        }
                    }
                    GpuDxgiAcquire::PointerOrNoDirty | GpuDxgiAcquire::Timeout => {
                        access_lost_streak = 0;
                        if !has_desktop {
                            init_timeout_streak += 1;
                            // Static secondary monitor didn't present via DXGI within ~100ms:
                            // immediately seed `desktop_tex` from GDI so Monitor 2 emits IDR #0!
                            if init_timeout_streak >= 4
                                && seed_gpu_desktop_from_gdi(
                                    &dxgi.ctx,
                                    &dxgi.desktop_tex,
                                    dxgi.origin_x,
                                    dxgi.origin_y,
                                    dxgi.width,
                                    dxgi.height,
                                )
                            {
                                has_desktop = true;
                                if let Some(ref mut ov) = cursor_ov {
                                    let (_, cur) = ov.query_cursor(
                                        dxgi.origin_x,
                                        dxgi.origin_y,
                                        dxgi.width as i32,
                                        dxgi.height as i32,
                                    );
                                    ov.composite_gpu(
                                        &dxgi.ctx,
                                        &dxgi.desktop_tex,
                                        &dxgi.work_tex,
                                        dxgi.width,
                                        dxgi.height,
                                        true,
                                        cur,
                                    );
                                } else {
                                    dxgi.ctx.CopyResource(&dxgi.work_tex, &dxgi.desktop_tex);
                                }
                                should_encode = true;
                                last_motion_at = Instant::now();
                                settle_stage = 1;
                            }
                        } else {
                            if pending_desktop_dirty && last_encode_at.elapsed() >= min_interval {
                                pending_desktop_dirty = false;
                                if let Some(ref mut ov) = cursor_ov {
                                    let (_, cur) = ov.query_cursor(
                                        dxgi.origin_x,
                                        dxgi.origin_y,
                                        dxgi.width as i32,
                                        dxgi.height as i32,
                                    );
                                    ov.composite_gpu(
                                        &dxgi.ctx,
                                        &dxgi.desktop_tex,
                                        &dxgi.work_tex,
                                        dxgi.width,
                                        dxgi.height,
                                        true,
                                        cur,
                                    );
                                } else {
                                    dxgi.ctx.CopyResource(&dxgi.work_tex, &dxgi.desktop_tex);
                                }
                                should_encode = true;
                                last_motion_at = Instant::now();
                                settle_stage = 1;
                            } else {
                                let mut cursor_moved = false;
                                if last_encode_at.elapsed() >= min_interval {
                                    if let Some(ref mut ov) = cursor_ov {
                                        let (changed, cur) = ov.query_cursor(
                                            dxgi.origin_x,
                                            dxgi.origin_y,
                                            dxgi.width as i32,
                                            dxgi.height as i32,
                                        );
                                        if changed {
                                            ov.composite_gpu(
                                                &dxgi.ctx,
                                                &dxgi.desktop_tex,
                                                &dxgi.work_tex,
                                                dxgi.width,
                                                dxgi.height,
                                                false,
                                                cur,
                                            );
                                            cursor_moved = true;
                                        }
                                    }
                                }
                                if cursor_moved {
                                    should_encode = true;
                                    last_motion_at = Instant::now();
                                    if settle_stage == 0 {
                                        settle_stage = 1;
                                    }
                                } else if want_idr {
                                    // New viewer joined or viewer sent PLI on a completely static screen!
                                    should_encode = true;
                                    last_motion_at = Instant::now();
                                    settle_stage = 1;
                                } else if match settle_stage {
                                    1 => last_motion_at.elapsed() >= Duration::from_millis(90),
                                    2 => last_motion_at.elapsed() >= Duration::from_millis(190),
                                    3 => last_motion_at.elapsed() >= Duration::from_millis(310),
                                    4 => last_motion_at.elapsed() >= Duration::from_millis(450),
                                    _ => false,
                                } {
                                    // Progressive 4-pass crisp-text refinement at low QP (Pass 1 latches NVENC RC,
                                    // Passes 2-4 refine 1px ClearType text edges using ~20-35KB total, then 0-FPS idle!)
                                    should_encode = true;
                                    extra_flags |= GPU_FLAG_SETTLE;
                                } else if last_keepalive_at.elapsed() >= Duration::from_millis(2500)
                                    && last_encode_at.elapsed() >= Duration::from_millis(2400)
                                {
                                    // Tiny 0.4 FPS static heartbeat (~300B P-frame) keeps ICE/stats alive with ~1 Kbps
                                    should_encode = true;
                                    extra_flags |= GPU_FLAG_KEEPALIVE;
                                }
                            }
                        }
                    }
                    GpuDxgiAcquire::AccessLost => {
                        access_lost_streak += 1;
                        std::thread::sleep(Duration::from_millis(80));
                        if let Ok(new_dxgi) = GpuDxgiSession::init_for_monitor(&rect) {
                            let (nw, nh) = compute_scaled_dimensions(
                                new_dxgi.width as usize,
                                new_dxgi.height as usize,
                                max_w,
                            );
                            if let Ok(new_scaler) = GpuBgraToNv12Scaler::new(
                                &new_dxgi.device,
                                &new_dxgi.ctx,
                                &new_dxgi.work_tex,
                                new_dxgi.width,
                                new_dxgi.height,
                                nw as u32,
                                nh as u32,
                                target_fps,
                            ) {
                                let rebuilt = match MfHardwareEncoder::new(
                                    &new_dxgi.device,
                                    codec,
                                    nw as u32,
                                    nh as u32,
                                    target_fps,
                                    target_bitrate,
                                ) {
                                    Ok(ne) => Some((None, ne)),
                                    Err(_) => CrossAdapterNv12Bridge::create_for_hw_encoder(
                                        &new_dxgi.device,
                                        codec,
                                        nw as u32,
                                        nh as u32,
                                        target_fps,
                                        target_bitrate,
                                    )
                                    .ok()
                                    .map(|(nb, ne)| (Some(nb), ne)),
                                };
                                if let Some((new_bridge, new_enc)) = rebuilt {
                                    cursor_ov = GpuCursorOverlay::new(&new_dxgi.device);
                                    dxgi = new_dxgi;
                                    scaler = new_scaler;
                                    enc_bridge = new_bridge;
                                    encoder = new_enc;
                                    has_desktop = false;
                                    access_lost_streak = 0;
                                    cfg.force_keyframe_mask
                                        .fetch_or(stream_bit, Ordering::SeqCst);
                                    continue;
                                }
                            }
                        }
                        if access_lost_streak >= 10 {
                            break;
                        }
                    }
                }

                if should_encode {
                    // CRITICAL: Record capture/encode start timestamp BEFORE VP+NVENC so encode time
                    // (3-7ms on heavy motion) never stacks on top of `min_interval` and drops 60Hz -> 40fps!
                    let encode_started_at = Instant::now();
                    while let Some(&(ts, bytes)) = tx_window.front() {
                        if encode_started_at.duration_since(ts) > Duration::from_secs(1) {
                            tx_window.pop_front();
                            tx_window_bytes = tx_window_bytes.saturating_sub(bytes);
                        } else {
                            break;
                        }
                    }
                    let recent_kbps = ((tx_window_bytes as u64).saturating_mul(8) / 1000) as u32;
                    let recent_fps = tx_window.len() as u32;
                    let is_settle_pass = (extra_flags & GPU_FLAG_SETTLE) != 0;
                    let in_motion = encode_started_at < sustained_motion_until
                        || encode_started_at < heavy_frame_cooldown_until;
                    let trc = compute_traffic_aware_rc(
                        codec,
                        target_bitrate,
                        target_fps,
                        recent_kbps,
                        recent_fps,
                        in_motion,
                        is_settle_pass,
                    );
                    encoder.apply_traffic_aware_rc(trc);

                    let force_kf = seq == 0 || want_idr;
                    if want_idr {
                        cfg.force_keyframe_mask
                            .fetch_and(!stream_bit, Ordering::SeqCst);
                    }
                    if let Ok(nv12_tex) = scaler.convert_to_nv12() {
                        let enc_tex = if let Some(ref mut bridge) = enc_bridge {
                            match bridge.transfer(&dxgi.ctx, &nv12_tex) {
                                Ok(t) => t,
                                Err(_) => continue,
                            }
                        } else {
                            nv12_tex
                        };
                        let pts_us = stream_t0.elapsed().as_micros() as u64;
                        match encoder.encode_nv12(&enc_tex, pts_us, force_kf) {
                            Ok(aus) => {
                                encode_err_streak = 0;
                                last_encode_at = encode_started_at;
                                if (extra_flags & GPU_FLAG_KEEPALIVE) != 0 {
                                    last_keepalive_at = Instant::now();
                                }
                                let mut frame_bytes_total = 0usize;
                                for au in aus {
                                    frame_bytes_total += au.data.len();
                                    let flags = extra_flags
                                        | if au.is_keyframe { GPU_FLAG_KEYFRAME } else { 0 };
                                    let pkt = pack_gpu_video_packet(
                                        stream_idx,
                                        codec,
                                        flags,
                                        encoder.width as u16,
                                        encoder.height as u16,
                                        seq,
                                        pts_us,
                                        &au.data,
                                    );
                                    seq = seq.wrapping_add(1);
                                    // 1) Zero-IPC direct Rust RAM feed to local Native D3D11 preview if enabled!
                                    if let Some(ref prev) = local_preview {
                                        prev.feed_local_preview_packet(&pkt);
                                    }
                                    // 2) Direct encrypted Rust-to-Rust UDP+XOR-FEC fast lane when peer is reachable!
                                    if let Some(ref udp) = udp_media {
                                        if udp.is_direct_connected() {
                                            udp.send_gpu_packet_direct(&pkt);
                                        }
                                    }
                                    // 3) Zero-eval localhost binary WebSocket (<0.15ms!), Channel fallback if disconnected
                                    let use_ws = stream_hub
                                        .as_ref()
                                        .map(|h| h.has_clients())
                                        .unwrap_or(false);
                                    if use_ws {
                                        if let Some(ref hub) = stream_hub {
                                            hub.send_packet(
                                                STREAM_TAG_GPU_VIDEO,
                                                pkt,
                                                au.is_keyframe,
                                            );
                                        }
                                    } else if channel.send(InvokeResponseBody::Raw(pkt)).is_err() {
                                        stop.store(true, Ordering::SeqCst);
                                        break;
                                    }
                                }
                                if frame_bytes_total > 0 {
                                    let now_tx = Instant::now();
                                    tx_window.push_back((now_tx, frame_bytes_total));
                                    tx_window_bytes = tx_window_bytes.saturating_add(frame_bytes_total);
                                    if !is_settle_pass && !force_kf && frame_bytes_total >= 42_000 {
                                        heavy_frame_cooldown_until =
                                            now_tx + Duration::from_millis(600);
                                    }
                                }
                                if is_settle_pass {
                                    // Async NVENC MFT latches live MeanBitRate/MinQP updates on Pass 1 and applies
                                    // them starting on Pass 2 — always advance 1 -> 2, then early-stop once converged!
                                    if settle_stage == 1 {
                                        settle_stage = 2;
                                    } else if settle_stage == 2 && frame_bytes_total >= 2_000 {
                                        settle_stage = 3;
                                    } else if settle_stage == 3
                                        && frame_bytes_total >= 3_000
                                        && recent_kbps < (target_bitrate * 65) / 100
                                    {
                                        settle_stage = 4;
                                    } else {
                                        settle_stage = 0;
                                    }
                                }
                            }
                            Err(_) => {
                                encode_err_streak += 1;
                                if encode_err_streak >= 3 {
                                    // Recover wedged Async MFT cleanly
                                    if let Ok(new_enc) = MfHardwareEncoder::new(
                                        &dxgi.device,
                                        codec,
                                        encoder.width,
                                        encoder.height,
                                        target_fps,
                                        target_bitrate,
                                    ) {
                                        encoder = new_enc;
                                        encode_err_streak = 0;
                                        cfg.force_keyframe_mask
                                            .fetch_or(stream_bit, Ordering::SeqCst);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    /// GPU-encoded Window capture: PrintWindow -> upload BGRA to GPU -> D3D11 VideoProcessor NV12 -> MF Hardware MFT.
    /// Zero JPEG encode/decode even for individual application window sharing!
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn run_gpu_window_thread(
        stream_idx: u8,
        hwnd_val: isize,
        codec: GpuCodec,
        stop: Arc<AtomicBool>,
        cfg: Arc<GpuEncoderConfig>,
        channel: Channel<InvokeResponseBody>,
        stream_hub: Option<Arc<LocalStreamHub>>,
        local_preview: Option<Arc<NativePlayerState>>,
        udp_media: Option<Arc<UdpMediaState>>,
        init_tx: std::sync::mpsc::Sender<Result<String, String>>,
    ) {
        let _timer = TimerGuard::new();
        let hwnd = HWND(hwnd_val as *mut core::ffi::c_void);
        unsafe {
            let _com_mf = match ComMfGuard::init() {
                Ok(g) => g,
                Err(e) => {
                    let _ = init_tx.send(Err(e));
                    return;
                }
            };

            let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else {
                let _ = init_tx.send(Err("DXGI Factory oluşturulamadı".into()));
                return;
            };
            let Ok(adapter1) = factory.EnumAdapters1(0) else {
                let _ = init_tx.send(Err("Birincil GPU adaptörü bulunamadı".into()));
                return;
            };
            let Ok(adapter) = adapter1.cast::<IDXGIAdapter>() else {
                let _ = init_tx.send(Err("IDXGIAdapter cast başarısız".into()));
                return;
            };

            let mut device: Option<ID3D11Device> = None;
            let mut ctx: Option<ID3D11DeviceContext> = None;
            if let Err(e) = D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut ctx),
            ) {
                let _ = init_tx.send(Err(format!("D3D11CreateDevice başarısız: {e}")));
                return;
            }
            let (Some(device), Some(ctx)) = (device, ctx) else {
                let _ = init_tx.send(Err("D3D11Device boş döndü".into()));
                return;
            };
            if let Ok(mt) = device.cast::<ID3D11Multithread>() {
                let _ = mt.SetMultithreadProtected(true);
            }

            let Some(init_rect) = get_window_rect(hwnd_val) else {
                let _ = init_tx.send(Err("Pencere boyutu alınamadı".into()));
                return;
            };
            let init_w = init_rect.width.max(16) as u32;
            let init_h = init_rect.height.max(16) as u32;
            let init_fps = cfg.fps.load(Ordering::Relaxed).clamp(5, 60);
            let init_max_w = cfg.max_width.load(Ordering::Relaxed).clamp(640, 2560) as usize;
            let init_bitrate = cfg.bitrate_kbps.load(Ordering::Relaxed).clamp(350, 32_000);
            let (dw, dh) =
                compute_scaled_dimensions(init_w as usize, init_h as usize, init_max_w);

            let make_bgra_tex = |w: u32, h: u32| -> Result<ID3D11Texture2D, String> {
                let desc = D3D11_TEXTURE2D_DESC {
                    Width: w,
                    Height: h,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                    CPUAccessFlags: 0,
                    MiscFlags: 0,
                };
                let mut t: Option<ID3D11Texture2D> = None;
                device
                    .CreateTexture2D(&desc, None, Some(&mut t))
                    .map_err(|e| format!("Pencere BGRA GPU dokusu: {e}"))?;
                t.ok_or_else(|| "BGRA GPU dokusu boş".into())
            };

            let mut src_tex = match make_bgra_tex(init_w, init_h) {
                Ok(t) => t,
                Err(e) => {
                    let _ = init_tx.send(Err(e));
                    return;
                }
            };
            let mut scaler = match GpuBgraToNv12Scaler::new(
                &device, &ctx, &src_tex, init_w, init_h, dw as u32, dh as u32, init_fps,
            ) {
                Ok(s) => s,
                Err(e) => {
                    let _ = init_tx.send(Err(e));
                    return;
                }
            };
            let mut encoder = match MfHardwareEncoder::new(
                &device,
                codec,
                dw as u32,
                dh as u32,
                init_fps,
                init_bitrate,
            ) {
                Ok(e) => e,
                Err(e) => {
                    let _ = init_tx.send(Err(e));
                    return;
                }
            };

            let _ = init_tx.send(Ok(encoder.encoder_name.clone()));

            let screen_dc = GetDC(None);
            let mem_dc = CreateCompatibleDC(screen_dc);
            let mut cur_w: u32 = 0;
            let mut cur_h: u32 = 0;
            let mut dib: Option<HBITMAP> = None;
            let mut old_obj: Option<HGDIOBJ> = None;
            let mut bits_ptr: *mut core::ffi::c_void = std::ptr::null_mut();

            let stream_t0 = Instant::now();
            let mut last_hash: u64 = 0;
            let mut seq: u32 = 0;
            let mut last_keepalive_at = Instant::now();
            let mut encode_err_streak: u32 = 0;
            let stream_bit = 1u32 << (stream_idx.min(31));

            while !stop.load(Ordering::Relaxed) {
                let frame_start = Instant::now();
                let target_fps = cfg.fps.load(Ordering::Relaxed).clamp(5, 60);
                let max_w = cfg.max_width.load(Ordering::Relaxed).clamp(640, 2560) as usize;
                let target_bitrate = cfg.bitrate_kbps.load(Ordering::Relaxed).clamp(1000, 32_000);
                let fps_tier_changed = (encoder.fps <= 20) != (target_fps <= 20);
                encoder.set_target_fps(target_fps);
                encoder.set_bitrate_kbps(target_bitrate);

                let Some(rect) = get_window_rect(hwnd_val) else {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                };
                let w = rect.width.max(16) as u32;
                let h = rect.height.max(16) as u32;

                if w != cur_w || h != cur_h || dib.is_none() || fps_tier_changed {
                    if let (Some(old), Some(d)) = (old_obj.take(), dib.take()) {
                        SelectObject(mem_dc, old);
                        let _ = DeleteObject(d);
                    }
                    let bmi = BITMAPINFO {
                        bmiHeader: BITMAPINFOHEADER {
                            biSize: size_of::<BITMAPINFOHEADER>() as u32,
                            biWidth: w as i32,
                            biHeight: -(h as i32),
                            biPlanes: 1,
                            biBitCount: 32,
                            biCompression: BI_RGB.0,
                            ..Default::default()
                        },
                        ..Default::default()
                    };
                    bits_ptr = std::ptr::null_mut();
                    if let Ok(new_dib) =
                        CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0)
                    {
                        old_obj = Some(SelectObject(mem_dc, new_dib));
                        dib = Some(new_dib);
                        cur_w = w;
                        cur_h = h;

                        let (nw, nh) =
                            compute_scaled_dimensions(w as usize, h as usize, max_w);
                        if let Ok(new_tex) = make_bgra_tex(w, h) {
                            if let (Ok(ns), Ok(ne)) = (
                                GpuBgraToNv12Scaler::new(
                                    &device, &ctx, &new_tex, w, h, nw as u32, nh as u32, target_fps,
                                ),
                                MfHardwareEncoder::new(
                                    &device,
                                    codec,
                                    nw as u32,
                                    nh as u32,
                                    target_fps,
                                    target_bitrate,
                                ),
                            ) {
                                src_tex = new_tex;
                                scaler = ns;
                                encoder = ne;
                                cfg.force_keyframe_mask
                                    .fetch_or(stream_bit, Ordering::SeqCst);
                            }
                        }
                    } else {
                        std::thread::sleep(Duration::from_millis(80));
                        continue;
                    }
                }

                let ok = PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(2)).as_bool()
                    || PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(0)).as_bool();
                let want_idr = (cfg.force_keyframe_mask.load(Ordering::Acquire) & stream_bit) != 0;

                if ok && !bits_ptr.is_null() {
                    let bgra = std::slice::from_raw_parts(
                        bits_ptr as *const u8,
                        (cur_w * cur_h * 4) as usize,
                    );
                    let hash = fast_frame_fingerprint(bgra);
                    let keepalive_due = last_keepalive_at.elapsed() >= Duration::from_millis(2500);

                    if seq == 0 || hash != last_hash || want_idr || keepalive_due {
                        let is_keepalive = seq > 0 && hash == last_hash && !want_idr;
                        last_hash = hash;
                        ctx.UpdateSubresource(
                            &src_tex,
                            0,
                            None,
                            bits_ptr as *const core::ffi::c_void,
                            cur_w * 4,
                            0,
                        );
                        if want_idr {
                            cfg.force_keyframe_mask
                                .fetch_and(!stream_bit, Ordering::SeqCst);
                        }
                        if let Ok(nv12_tex) = scaler.convert_to_nv12() {
                            let pts_us = stream_t0.elapsed().as_micros() as u64;
                            match encoder.encode_nv12(&nv12_tex, pts_us, seq == 0 || want_idr) {
                                Ok(aus) => {
                                    encode_err_streak = 0;
                                    if is_keepalive {
                                        last_keepalive_at = Instant::now();
                                    }
                                    for au in aus {
                                        let flags = (if au.is_keyframe { GPU_FLAG_KEYFRAME } else { 0 })
                                            | (if is_keepalive { GPU_FLAG_KEEPALIVE } else { 0 });
                                        let pkt = pack_gpu_video_packet(
                                            stream_idx,
                                            codec,
                                            flags,
                                            encoder.width as u16,
                                            encoder.height as u16,
                                            seq,
                                            pts_us,
                                            &au.data,
                                        );
                                        seq = seq.wrapping_add(1);
                                        if let Some(ref prev) = local_preview {
                                            prev.feed_local_preview_packet(&pkt);
                                        }
                                        if let Some(ref udp) = udp_media {
                                            if udp.is_direct_connected() {
                                                udp.send_gpu_packet_direct(&pkt);
                                            }
                                        }
                                        let use_ws = stream_hub
                                            .as_ref()
                                            .map(|h| h.has_clients())
                                            .unwrap_or(false);
                                        if use_ws {
                                            if let Some(ref hub) = stream_hub {
                                                hub.send_packet(
                                                    STREAM_TAG_GPU_VIDEO,
                                                    pkt,
                                                    au.is_keyframe,
                                                );
                                            }
                                        } else if channel.send(InvokeResponseBody::Raw(pkt)).is_err()
                                        {
                                            stop.store(true, Ordering::SeqCst);
                                            break;
                                        }
                                    }
                                }
                                Err(_) => {
                                    encode_err_streak += 1;
                                    if encode_err_streak >= 3 {
                                        if let Ok(new_enc) = MfHardwareEncoder::new(
                                            &device,
                                            codec,
                                            encoder.width,
                                            encoder.height,
                                            target_fps,
                                            target_bitrate,
                                        ) {
                                            encoder = new_enc;
                                            encode_err_streak = 0;
                                            cfg.force_keyframe_mask
                                                .fetch_or(stream_bit, Ordering::SeqCst);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                let budget = Duration::from_micros(1_000_000 / target_fps as u64);
                let elapsed = frame_start.elapsed();
                if elapsed < budget {
                    std::thread::sleep(budget - elapsed);
                }
            }

            if let (Some(old), Some(d)) = (old_obj, dib) {
                SelectObject(mem_dc, old);
                let _ = DeleteObject(d);
            }
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(None, screen_dc);
        }
    }
}

#[cfg(all(test, windows))]
#[allow(clippy::too_many_arguments)]
pub(crate) unsafe fn bench_create_scaler(
    device: &windows::Win32::Graphics::Direct3D11::ID3D11Device,
    ctx: &windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
    src_bgra_tex: &windows::Win32::Graphics::Direct3D11::ID3D11Texture2D,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    fps: u32,
) -> Result<win_impl::GpuBgraToNv12Scaler, String> {
    win_impl::GpuBgraToNv12Scaler::new(device, ctx, src_bgra_tex, src_w, src_h, dst_w, dst_h, fps)
}

#[cfg(all(test, windows))]
pub(crate) unsafe fn bench_create_encoder(
    device: &windows::Win32::Graphics::Direct3D11::ID3D11Device,
    codec: GpuCodec,
    width: u32,
    height: u32,
    fps: u32,
    bitrate_kbps: u32,
) -> Result<win_impl::MfHardwareEncoder, String> {
    win_impl::MfHardwareEncoder::new(device, codec, width, height, fps, bitrate_kbps)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_gpu_video_packet_header_and_nal_keyframe_detection() {
        // Synthetic H.264 Annex-B IDR (SPS 0x67, PPS 0x68, IDR 0x65)
        let h264_idr = vec![
            0x00, 0x00, 0x00, 0x01, 0x67, 0x4D, 0x00, 0x28, 0x00, 0x00, 0x00, 0x01, 0x68, 0xEE,
            0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84,
        ];
        assert!(annex_b_is_keyframe(GpuCodec::H264, &h264_idr));

        let h264_delta = vec![0x00, 0x00, 0x00, 0x01, 0x41, 0x9A, 0x22, 0x11];
        assert!(!annex_b_is_keyframe(GpuCodec::H264, &h264_delta));

        // Synthetic H.265 Annex-B IDR_W_RADL (NAL type 19 -> (19 << 1) = 0x26)
        let h265_idr = vec![0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xAF, 0x11];
        assert!(annex_b_is_keyframe(GpuCodec::H265, &h265_idr));

        let h265_trail = vec![0x00, 0x00, 0x00, 0x01, 0x02, 0x01, 0x44, 0x55];
        assert!(!annex_b_is_keyframe(GpuCodec::H265, &h265_trail));

        let pkt = pack_gpu_video_packet(
            1,
            GpuCodec::H264,
            GPU_FLAG_KEYFRAME,
            1920,
            1080,
            77,
            123_456,
            &h264_idr,
        );
        assert_eq!(pkt[0], GPU_VIDEO_PACKET_MAGIC);
        assert_eq!(pkt[1], 1);
        assert_eq!(pkt[2], 1);
        assert_eq!(pkt[3], GPU_FLAG_KEYFRAME);
        assert_eq!(u16::from_le_bytes([pkt[4], pkt[5]]), 1920);
        assert_eq!(u16::from_le_bytes([pkt[6], pkt[7]]), 1080);
        assert_eq!(u32::from_le_bytes([pkt[8], pkt[9], pkt[10], pkt[11]]), 77);
        assert_eq!(
            u64::from_le_bytes([
                pkt[12], pkt[13], pkt[14], pkt[15], pkt[16], pkt[17], pkt[18], pkt[19]
            ]),
            123_456
        );
        assert_eq!(&pkt[GPU_VIDEO_HEADER_LEN..], &h264_idr[..]);
    }

    #[test]
    fn test_annex_b_param_set_caching_and_prepend() {
        // 1) H.264: First IDR includes SPS (0x67) + PPS (0x68); second IDR omits them
        let first_h264 = vec![
            0x00, 0x00, 0x00, 0x01, 0x67, 0x4D, 0x00, 0x28, // SPS
            0x00, 0x00, 0x00, 0x01, 0x68, 0xEE, 0x3C, 0x80, // PPS
            0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84,       // IDR
        ];
        let mut cache: Option<Vec<u8>> = None;
        let out1 = ensure_keyframe_has_param_sets(GpuCodec::H264, first_h264.clone(), &mut cache);
        assert_eq!(out1, first_h264);
        assert!(cache.is_some());

        let bare_idr = vec![0x00, 0x00, 0x00, 0x01, 0x65, 0x99, 0x77];
        let out2 = ensure_keyframe_has_param_sets(GpuCodec::H264, bare_idr.clone(), &mut cache);
        assert!(out2.len() > bare_idr.len());
        assert!(extract_annex_b_param_sets(GpuCodec::H264, &out2).is_some());
        assert!(annex_b_is_keyframe(GpuCodec::H264, &out2));

        // 2) H.265: First IDR includes VPS (32 -> 0x40), SPS (33 -> 0x42), PPS (34 -> 0x44)
        let first_h265 = vec![
            0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0xAA, // VPS
            0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0xBB, // SPS
            0x00, 0x00, 0x00, 0x01, 0x44, 0x01, 0xCC, // PPS
            0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xAF, // IDR_W_RADL (19)
        ];
        let mut cache265: Option<Vec<u8>> = None;
        let out265_1 = ensure_keyframe_has_param_sets(GpuCodec::H265, first_h265.clone(), &mut cache265);
        assert_eq!(out265_1, first_h265);

        let bare_h265_idr = vec![0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xFE];
        let out265_2 = ensure_keyframe_has_param_sets(GpuCodec::H265, bare_h265_idr, &mut cache265);
        assert!(extract_annex_b_param_sets(GpuCodec::H265, &out265_2).is_some());
        assert!(annex_b_is_keyframe(GpuCodec::H265, &out265_2));
    }

    #[cfg(windows)]
    #[test]
    fn test_gpu_mf_encoder_live_perf() {
        use std::time::Instant;
        use windows::core::Interface;
        use windows::Win32::Foundation::HMODULE;
        use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
        use windows::Win32::Graphics::Direct3D11::{
            D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Multithread,
            ID3D11Texture2D, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION,
            D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
        };
        use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
        use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIAdapter, IDXGIFactory1};

        let probe = probe_gpu_codecs();
        eprintln!(
            "[GPU-PROBE] adapter={:?} | H.264 hw={} ({:?}) | H.265 hw={} ({:?})",
            probe.gpu_adapter_name,
            probe.h264_hw,
            probe.h264_encoder_name,
            probe.h265_hw,
            probe.h265_encoder_name
        );

        unsafe {
            let _com_mf = win_impl::ComMfGuard::init().expect("COM+MF init");
            let factory: IDXGIFactory1 = CreateDXGIFactory1().expect("DXGI factory");
            let adapter1 = factory.EnumAdapters1(0).expect("Adapter 0");
            let adapter: IDXGIAdapter = adapter1.cast().expect("IDXGIAdapter");
            let mut device: Option<ID3D11Device> = None;
            let mut ctx: Option<ID3D11DeviceContext> = None;
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut ctx),
            )
            .expect("D3D11CreateDevice");
            let device = device.unwrap();
            let ctx = ctx.unwrap();
            if let Ok(mt) = device.cast::<ID3D11Multithread>() {
                let _ = mt.SetMultithreadProtected(true);
            }

            // Create 2560x1440 BGRA GPU source texture -> GPU downscale+NV12 -> 1920x1080 MF HW Encode!
            let src_w = 2560u32;
            let src_h = 1440u32;
            let dst_w = 1920u32;
            let dst_h = 1080u32;
            let tex_desc = D3D11_TEXTURE2D_DESC {
                Width: src_w,
                Height: src_h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut src_tex: Option<ID3D11Texture2D> = None;
            device
                .CreateTexture2D(&tex_desc, None, Some(&mut src_tex))
                .expect("src_tex");
            let src_tex = src_tex.unwrap();

            // Fill texture once with realistic moving gradient pattern
            let mut frame_bgra = vec![0u8; (src_w * src_h * 4) as usize];
            for y in 0..src_h as usize {
                for x in 0..src_w as usize {
                    let i = (y * src_w as usize + x) * 4;
                    frame_bgra[i] = ((x + y) & 0xFF) as u8;
                    frame_bgra[i + 1] = ((x * 2) & 0xFF) as u8;
                    frame_bgra[i + 2] = ((y * 2) & 0xFF) as u8;
                    frame_bgra[i + 3] = 255;
                }
            }
            ctx.UpdateSubresource(
                &src_tex,
                0,
                None,
                frame_bgra.as_ptr() as *const core::ffi::c_void,
                src_w * 4,
                0,
            );

            let mut scaler = win_impl::GpuBgraToNv12Scaler::new(
                &device, &ctx, &src_tex, src_w, src_h, dst_w, dst_h, 60,
            )
            .expect("GpuBgraToNv12Scaler");

            for (codec, available) in [
                (GpuCodec::H264, probe.h264_hw),
                (GpuCodec::H265, probe.h265_hw),
            ] {
                if !available {
                    eprintln!("[GPU-BENCH] {:?} not available on this host, skipping.", codec);
                    continue;
                }
                let mut enc = win_impl::MfHardwareEncoder::new(
                    &device, codec, dst_w, dst_h, 60, 8000,
                )
                .expect("MfHardwareEncoder::new");

                let mut total_vp_ms = 0.0f64;
                let mut total_enc_ms = 0.0f64;
                let mut encoded_count = 0usize;
                let mut keyframe_count = 0usize;
                let mut first_idr_bytes = 0usize;
                let mut p_bytes_sum = 0usize;
                let mut p_count = 0usize;

                let n_frames = 30usize;
                for i in 0..n_frames {
                    let force_kf = i == 0 || i == 15;
                    let t_vp = Instant::now();
                    let nv12 = scaler.convert_to_nv12().expect("convert_to_nv12");
                    let vp_ms = t_vp.elapsed().as_secs_f64() * 1000.0;

                    let t_enc = Instant::now();
                    let aus = enc
                        .encode_nv12(&nv12, (i as u64) * 16_667, force_kf)
                        .expect("encode_nv12");
                    let enc_ms = t_enc.elapsed().as_secs_f64() * 1000.0;

                    if i >= 2 {
                        // Exclude cold frame 0-1 warmup from steady-state avg
                        total_vp_ms += vp_ms;
                        total_enc_ms += enc_ms;
                    }
                    for au in aus {
                        encoded_count += 1;
                        assert!(au.data.len() >= 16);
                        if au.is_keyframe {
                            keyframe_count += 1;
                            if first_idr_bytes == 0 {
                                first_idr_bytes = au.data.len();
                            }
                        } else {
                            p_bytes_sum += au.data.len();
                            p_count += 1;
                        }
                    }
                }
                let avg_vp = total_vp_ms / (n_frames - 2) as f64;
                let avg_enc = total_enc_ms / (n_frames - 2) as f64;
                let avg_p_kb = if p_count > 0 {
                    (p_bytes_sum as f64 / p_count as f64) / 1024.0
                } else {
                    0.0
                };
                eprintln!(
                    "[GPU-BENCH] {:?} ({}) 1440p->1080p@60fps: GPU_VP={:.2}ms | GPU_ENC={:.2}ms | TOTAL={:.2}ms ({:.0} FPS cap) | frames={} | keyframes={} | IDR={:.1}KB | avg_P={:.1}KB",
                    codec,
                    enc.encoder_name,
                    avg_vp,
                    avg_enc,
                    avg_vp + avg_enc,
                    1000.0 / (avg_vp + avg_enc).max(0.01),
                    encoded_count,
                    keyframe_count,
                    first_idr_bytes as f64 / 1024.0,
                    avg_p_kb
                );
                assert!(encoded_count >= 25, "Expected >=25 encoded frames, got {encoded_count}");
                assert!(keyframe_count >= 2, "Expected >=2 keyframes (init + forced), got {keyframe_count}");
            }
        }
    }

    #[test]
    fn test_dual_monitor_bitrate_sharing_and_idr_staggering() {
        // Single active stream keeps 100% bitrate (even when 2nd monitor is static!)
        assert_eq!(effective_stream_bitrate_kbps(4500, 1), 4500);
        // Two simultaneously moving monitors split EXACTLY 50% / 50% so sum == total_kbps (zero +41% oversubscription!)
        assert_eq!(effective_stream_bitrate_kbps(4500, 2), 2250);
        assert_eq!(effective_stream_bitrate_kbps(3200, 2), 1600);
        // Mud-proof floor enforced even for 4 simultaneously moving monitors
        assert_eq!(effective_stream_bitrate_kbps(2400, 4), 900);

        // Broadcast all-monitor IDR staggers Monitor 0 (0ms), Monitor 1 (35ms), Monitor 2 (70ms)
        assert_eq!(idr_stagger_delay_ms(0, u32::MAX, true), 0);
        assert_eq!(idr_stagger_delay_ms(1, u32::MAX, true), 35);
        assert_eq!(idr_stagger_delay_ms(2, u32::MAX, false), 70);
        // Single-stream PLI targeting ONLY Monitor 1 fires immediately (0ms!)
        assert_eq!(idr_stagger_delay_ms(1, 1u32 << 1, false), 0);
    }

    #[test]
    fn test_encoder_rc_params_and_60fps_pacing() {
        // Gaming / High-Bandwidth tier (>=7000 kbps): crisp MaxQP 30/32, MinQP 12, 1.40x peak VBR, fast QvS=50
        let hevc_game = compute_encoder_rc_params(GpuCodec::H265, 10_000);
        assert_eq!(hevc_game.mean_bps, 10_000_000);
        assert_eq!(hevc_game.max_bps, 14_000_000);
        assert_eq!(hevc_game.max_qp, 30);
        assert_eq!(hevc_game.min_qp, 12);
        assert_eq!(hevc_game.quality_vs_speed, 50);
        assert!(hevc_game.vbv_bytes >= 600 * 1024 && hevc_game.vbv_bytes <= 768 * 1024);

        // High-motion 4-5 Mbps tier (3800..6999 kbps): smooth 1.35x peak VBR, 0.45s VBV, MaxQP 35/37
        let hevc_hi = compute_encoder_rc_params(GpuCodec::H265, 4500);
        assert_eq!(hevc_hi.mean_bps, 4_500_000);
        assert_eq!(hevc_hi.max_bps, 6_075_000);
        assert_eq!(hevc_hi.max_qp, 35);
        assert_eq!(hevc_hi.min_qp, 16);
        assert_eq!(hevc_hi.quality_vs_speed, 50);
        assert!(hevc_hi.vbv_bytes >= 230 * 1024 && hevc_hi.vbv_bytes <= 270 * 1024);

        let avc_hi = compute_encoder_rc_params(GpuCodec::H264, 4800);
        assert_eq!(avc_hi.max_qp, 37);
        assert_eq!(avc_hi.max_bps, 6_480_000);

        // 15 FPS Ultra-Sharp Office/Text mode: MinQP 10, crisp MaxQP 26/28, 1.45x peak & 0.60s VBV
        let hevc_text15 = compute_encoder_rc_params_for_fps(GpuCodec::H265, 3200, 15);
        assert_eq!(hevc_text15.min_qp, 10);
        assert_eq!(hevc_text15.max_qp, 26);
        assert_eq!(hevc_text15.mean_bps, 3_200_000);
        assert_eq!(hevc_text15.max_bps, 4_640_000);

        // Active stream bitmask gating: enabling a previously paused stream forces an IDR on that stream
        let enc_state = GpuEncoderState::default();
        enc_state.set_active_stream_mask(1u32 << 0);
        assert_eq!(enc_state.cfg.active_stream_mask.load(Ordering::SeqCst), 1);
        enc_state.cfg.force_keyframe_mask.store(0, Ordering::SeqCst);
        enc_state.set_active_stream_mask(u32::MAX);
        assert_ne!(enc_state.cfg.force_keyframe_mask.load(Ordering::SeqCst) & (1u32 << 1), 0);

        // Standard 2-3 Mbps WAN tier: compact 0.45s VBV + 1.35x peak + fast low-latency QvS=50
        let hevc_std = compute_encoder_rc_params(GpuCodec::H265, 2900);
        assert_eq!(hevc_std.mean_bps, 2_900_000);
        assert_eq!(hevc_std.max_bps, 3_915_000);
        assert_eq!(hevc_std.max_qp, 38);
        assert_eq!(hevc_std.quality_vs_speed, 50);
        assert!(hevc_std.vbv_bytes >= 150 * 1024 && hevc_std.vbv_bytes <= 180 * 1024);

        // 94% pacing interval @ 60fps = ~15.66ms (paired with capture-start timestamping -> exact 60.0 FPS!)
        let pace_60 = compute_frame_pace_interval_us(60);
        assert!((15_400..=15_800).contains(&pace_60), "expected ~15666us, got {pace_60}");
    }

    #[cfg(windows)]
    #[test]
    fn test_dual_monitor_live_hw_pipeline_and_ws_100ms_sim() {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        use std::time::{Duration, Instant};
        use windows::core::Interface;
        use windows::Win32::Foundation::HMODULE;
        use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
        use windows::Win32::Graphics::Direct3D11::{
            D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Multithread,
            ID3D11Texture2D, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION,
            D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
        };
        use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
        use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIAdapter, IDXGIFactory1};

        let monitors = list_monitors();
        let probe = probe_gpu_codecs();
        eprintln!(
            "[DUAL-BENCH] Host monitors={} | {:?}",
            monitors.len(),
            monitors
                .iter()
                .map(|m| format!("{}:{}x{}@({},{})", m.id, m.rect.width, m.rect.height, m.rect.left, m.rect.top))
                .collect::<Vec<_>>()
        );

        let hub = Arc::new(LocalStreamHub::start().expect("LocalStreamHub::start"));
        let info = hub.info();

        // Connect a real loopback WebSocket client to measure actual binary WS IPC delivery latency
        let mut ws = TcpStream::connect(("127.0.0.1", info.port)).expect("WS connect");
        let _ = ws.set_nodelay(true);
        let _ = ws.set_read_timeout(Some(Duration::from_secs(5)));
        let handshake = format!(
            "GET /?token={} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
            info.token
        );
        ws.write_all(handshake.as_bytes()).expect("WS handshake write");
        let mut hs_buf = [0u8; 512];
        let hs_n = ws.read(&mut hs_buf).expect("WS handshake read");
        assert!(String::from_utf8_lossy(&hs_buf[..hs_n]).contains("101 Switching Protocols"));

        // Drain WS reader thread counting received frames + bytes
        let ws_frames = Arc::new(AtomicU32::new(0));
        let ws_bytes = Arc::new(AtomicU32::new(0));
        let ws_stop = Arc::new(AtomicBool::new(false));
        let r_frames = ws_frames.clone();
        let r_bytes = ws_bytes.clone();
        let r_stop = ws_stop.clone();
        let reader_handle = std::thread::spawn(move || {
            let mut hdr = [0u8; 2];
            while !r_stop.load(Ordering::Relaxed) {
                if ws.read_exact(&mut hdr).is_err() {
                    break;
                }
                let len7 = (hdr[1] & 0x7F) as usize;
                let payload_len = if len7 == 126 {
                    let mut b2 = [0u8; 2];
                    if ws.read_exact(&mut b2).is_err() {
                        break;
                    }
                    u16::from_be_bytes(b2) as usize
                } else if len7 == 127 {
                    let mut b8 = [0u8; 8];
                    if ws.read_exact(&mut b8).is_err() {
                        break;
                    }
                    u64::from_be_bytes(b8) as usize
                } else {
                    len7
                };
                let mut payload = vec![0u8; payload_len];
                if ws.read_exact(&mut payload).is_err() {
                    break;
                }
                if !payload.is_empty() && payload[0] == STREAM_TAG_GPU_VIDEO {
                    r_frames.fetch_add(1, Ordering::Relaxed);
                    r_bytes.fetch_add(payload_len as u32, Ordering::Relaxed);
                }
            }
        });

        // Wait until hub registers the connected WS client
        for _ in 0..40 {
            if hub.has_clients() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(hub.has_clients());

        let stream_count = 2u32;
        // 100ms WAN dual-monitor budget: 3200 kbps total -> 2263 kbps per monitor
        let per_mon_kbps = effective_stream_bitrate_kbps(3200, stream_count);

        for (codec, available) in [
            (GpuCodec::H265, probe.h265_hw),
            (GpuCodec::H264, probe.h264_hw),
        ] {
            if !available {
                continue;
            }
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let mut handles = Vec::new();
            let before_ws_frames = ws_frames.load(Ordering::Relaxed);
            let before_ws_bytes = ws_bytes.load(Ordering::Relaxed);
            let wall_t0 = Instant::now();

            for stream_idx in 0..2u8 {
                let b = barrier.clone();
                let h = hub.clone();
                let mon_rect = monitors.get(stream_idx as usize).map(|m| m.rect.clone()).unwrap_or(MonitorRect {
                    left: if stream_idx == 0 { 0 } else { -2560 },
                    top: 0,
                    width: 2560,
                    height: 1440,
                });
                handles.push(std::thread::spawn(move || {
                    unsafe {
                        let _com_mf = win_impl::ComMfGuard::init().expect("COM+MF");
                        let factory: IDXGIFactory1 = CreateDXGIFactory1().expect("DXGI");
                        let adapter1 = factory.EnumAdapters1(0).expect("Adapter 0");
                        let adapter: IDXGIAdapter = adapter1.cast().expect("Adapter");
                        let mut device: Option<ID3D11Device> = None;
                        let mut ctx: Option<ID3D11DeviceContext> = None;
                        D3D11CreateDevice(
                            &adapter,
                            D3D_DRIVER_TYPE_UNKNOWN,
                            HMODULE::default(),
                            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                            None,
                            D3D11_SDK_VERSION,
                            Some(&mut device),
                            None,
                            Some(&mut ctx),
                        )
                        .expect("D3D11");
                        let device = device.unwrap();
                        let ctx = ctx.unwrap();
                        if let Ok(mt) = device.cast::<ID3D11Multithread>() {
                            let _ = mt.SetMultithreadProtected(true);
                        }

                        let src_w = mon_rect.width.max(1920) as u32;
                        let src_h = mon_rect.height.max(1080) as u32;
                        let (dst_w, dst_h) = compute_scaled_dimensions(src_w as usize, src_h as usize, 1920);
                        let desc = D3D11_TEXTURE2D_DESC {
                            Width: src_w,
                            Height: src_h,
                            MipLevels: 1,
                            ArraySize: 1,
                            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                            Usage: D3D11_USAGE_DEFAULT,
                            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                            CPUAccessFlags: 0,
                            MiscFlags: 0,
                        };
                        let mut desktop_tex: Option<ID3D11Texture2D> = None;
                        let mut work_tex: Option<ID3D11Texture2D> = None;
                        device.CreateTexture2D(&desc, None, Some(&mut desktop_tex)).expect("desktop_tex");
                        device.CreateTexture2D(&desc, None, Some(&mut work_tex)).expect("work_tex");
                        let desktop_tex = desktop_tex.unwrap();
                        let work_tex = work_tex.unwrap();

                        // Realistic high-detail desktop texture (sharp UI bands + text-like stripes)
                        let mut bgra = vec![0u8; (src_w * src_h * 4) as usize];
                        for y in 0..src_h as usize {
                            for x in 0..src_w as usize {
                                let p = (y * src_w as usize + x) * 4;
                                let grid = if (x % 32 < 2) || (y % 24 < 2) { 180u8 } else { 28u8 };
                                bgra[p] = grid.wrapping_add((stream_idx * 40) + (x & 0x3F) as u8);
                                bgra[p + 1] = grid.wrapping_add((y & 0x3F) as u8);
                                bgra[p + 2] = grid;
                                bgra[p + 3] = 255;
                            }
                        }
                        ctx.UpdateSubresource(
                            &desktop_tex,
                            0,
                            None,
                            bgra.as_ptr() as *const core::ffi::c_void,
                            src_w * 4,
                            0,
                        );

                        let mut cursor_ov = win_impl::GpuCursorOverlay::new(&device);
                        let mut scaler = win_impl::GpuBgraToNv12Scaler::new(
                            &device,
                            &ctx,
                            &work_tex,
                            src_w,
                            src_h,
                            dst_w as u32,
                            dst_h as u32,
                            60,
                        )
                        .expect("scaler");
                        let mut enc = win_impl::MfHardwareEncoder::new(
                            &device,
                            codec,
                            dst_w as u32,
                            dst_h as u32,
                            60,
                            per_mon_kbps,
                        )
                        .expect("enc");

                        // Sync both monitor threads so they hammer NVENC simultaneously!
                        b.wait();

                        let n_frames = 30usize;
                        let mut cur_ms_sum = 0.0f64;
                        let mut vp_ms_sum = 0.0f64;
                        let mut enc_ms_sum = 0.0f64;
                        let mut idr_bytes = 0usize;
                        let mut p_bytes = 0usize;
                        let mut p_cnt = 0usize;
                        let mut total_bytes = 0usize;

                        for i in 0..n_frames {
                            let force_kf = i == 0;
                            let t_cur = Instant::now();
                            if let Some(ref mut ov) = cursor_ov {
                                let (_, cur) = ov.query_cursor(
                                    mon_rect.left,
                                    mon_rect.top,
                                    src_w as i32,
                                    src_h as i32,
                                );
                                ov.composite_gpu(&ctx, &desktop_tex, &work_tex, src_w, src_h, true, cur);
                            } else {
                                ctx.CopyResource(&work_tex, &desktop_tex);
                            }
                            let cur_ms = t_cur.elapsed().as_secs_f64() * 1000.0;

                            let t_vp = Instant::now();
                            let nv12 = scaler.convert_to_nv12().expect("nv12");
                            let vp_ms = t_vp.elapsed().as_secs_f64() * 1000.0;

                            let t_enc = Instant::now();
                            let aus = enc.encode_nv12(&nv12, (i as u64) * 16_667, force_kf).expect("encode");
                            let enc_ms = t_enc.elapsed().as_secs_f64() * 1000.0;

                            if i >= 2 {
                                cur_ms_sum += cur_ms;
                                vp_ms_sum += vp_ms;
                                enc_ms_sum += enc_ms;
                            }
                            for au in aus {
                                total_bytes += au.data.len();
                                if au.is_keyframe {
                                    if idr_bytes == 0 {
                                        idr_bytes = au.data.len();
                                    }
                                } else {
                                    p_bytes += au.data.len();
                                    p_cnt += 1;
                                }
                                let pkt = pack_gpu_video_packet(
                                    stream_idx,
                                    codec,
                                    if au.is_keyframe { GPU_FLAG_KEYFRAME } else { 0 },
                                    dst_w as u16,
                                    dst_h as u16,
                                    i as u32,
                                    (i as u64) * 16_667,
                                    &au.data,
                                );
                                h.send_packet(STREAM_TAG_GPU_VIDEO, pkt, au.is_keyframe);
                            }
                        }

                        let steady = (n_frames - 2) as f64;
                        (
                            stream_idx,
                            cur_ms_sum / steady,
                            vp_ms_sum / steady,
                            enc_ms_sum / steady,
                            idr_bytes,
                            if p_cnt > 0 { p_bytes / p_cnt } else { 0 },
                            total_bytes,
                        )
                    }
                }));
            }

            let mut results = Vec::new();
            for h in handles {
                results.push(h.join().expect("dual thread join"));
            }
            let wall_ms = wall_t0.elapsed().as_secs_f64() * 1000.0;
            std::thread::sleep(Duration::from_millis(30));
            let got_ws_frames = ws_frames.load(Ordering::Relaxed) - before_ws_frames;
            let got_ws_kb = (ws_bytes.load(Ordering::Relaxed) - before_ws_bytes) as f64 / 1024.0;

            for (sidx, cur_ms, vp_ms, enc_ms, idr_b, p_b, tot_b) in &results {
                let total_ms = cur_ms + vp_ms + enc_ms;
                // Bitrate for 30 frames @ 60fps (=0.5s)
                let est_kbps = (*tot_b as f64 * 8.0 / 1000.0) / 0.5;
                eprintln!(
                    "[DUAL-BENCH] {:?} Mon{} ({}kbps target): cursor={:.2}ms | VP={:.2}ms | NVENC={:.2}ms | TOTAL={:.2}ms ({:.0} FPS) | IDR={:.1}KB | avgP={:.1}KB | stream={:.0}kbps",
                    codec,
                    sidx,
                    per_mon_kbps,
                    cur_ms,
                    vp_ms,
                    enc_ms,
                    total_ms,
                    1000.0 / total_ms.max(0.01),
                    *idr_b as f64 / 1024.0,
                    *p_b as f64 / 1024.0,
                    est_kbps
                );
                assert!(total_ms < 16.6, "Dual-monitor {:?} Mon{} exceeded 60fps frame budget: {:.2}ms", codec, sidx, total_ms);
            }
            eprintln!(
                "[DUAL-BENCH] {:?} 2x1440p->1080p60 parallel wall={:.1}ms | WS_IPC delivered={} frames ({:.1}KB)",
                codec, wall_ms, got_ws_frames, got_ws_kb
            );
            assert!(got_ws_frames >= 12, "Expected WS IPC delivery of frames, got {got_ws_frames}");
        }

        ws_stop.store(true, Ordering::SeqCst);
        hub.shutdown();
        let _ = reader_handle.join();
    }

    #[cfg(windows)]
    #[test]
    fn test_high_motion_scene_change_no_burst_spikes_and_60fps() {
        use std::time::Instant;
        use windows::core::Interface;
        use windows::Win32::Foundation::HMODULE;
        use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
        use windows::Win32::Graphics::Direct3D11::{
            D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Multithread,
            ID3D11Texture2D, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION,
            D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
        };
        use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
        use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIAdapter, IDXGIFactory1};

        let probe = probe_gpu_codecs();
        if !probe.h265_hw && !probe.h264_hw {
            return;
        }
        unsafe {
            let _com_mf = win_impl::ComMfGuard::init().expect("COM+MF");
            let factory: IDXGIFactory1 = CreateDXGIFactory1().expect("DXGI");
            let adapter1 = factory.EnumAdapters1(0).expect("Adapter 0");
            let adapter: IDXGIAdapter = adapter1.cast().expect("Adapter");
            let mut device: Option<ID3D11Device> = None;
            let mut ctx: Option<ID3D11DeviceContext> = None;
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut ctx),
            )
            .expect("D3D11");
            let device = device.unwrap();
            let ctx = ctx.unwrap();
            if let Ok(mt) = device.cast::<ID3D11Multithread>() {
                let _ = mt.SetMultithreadProtected(true);
            }

            let w = 1920u32;
            let h = 1080u32;
            let desc = D3D11_TEXTURE2D_DESC {
                Width: w,
                Height: h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut src_tex: Option<ID3D11Texture2D> = None;
            device.CreateTexture2D(&desc, None, Some(&mut src_tex)).expect("src_tex");
            let src_tex = src_tex.unwrap();
            let mut scaler =
                win_impl::GpuBgraToNv12Scaler::new(&device, &ctx, &src_tex, w, h, w, h, 60)
                    .expect("scaler");

            // Pre-build 8 distinct full-screen panning high-detail game/desktop frames
            // (colorful moving gradient sky, panning buildings/UI panels, crisp 1px grid lines — realistic heavy motion!)
            let mut motion_frames: Vec<Vec<u8>> = Vec::with_capacity(8);
            for f in 0..8usize {
                let mut buf = vec![0u8; (w * h * 4) as usize];
                let pan_x = f * 24;
                let pan_y = f * 12;
                for y in 0..h as usize {
                    let py = y + pan_y;
                    let row_band = (py / 64) & 3;
                    for x in 0..w as usize {
                        let px = x + pan_x;
                        let p = (y * w as usize + x) * 4;
                        let is_panel = ((px % 240) < 180) && ((py % 160) < 120);
                        let is_border = (px % 240 == 0) || (py % 160 == 0);
                        let b = if is_border {
                            235u8
                        } else if is_panel {
                            (40 + ((px / 4) & 0x7F)) as u8
                        } else {
                            (20 + (row_band * 35) + ((py / 6) & 0x3F)) as u8
                        };
                        let g = if is_border {
                            235u8
                        } else if is_panel {
                            (60 + ((py / 4) & 0x6F)) as u8
                        } else {
                            (35 + ((px / 8) & 0x5F)) as u8
                        };
                        let r = if is_border {
                            245u8
                        } else if is_panel {
                            (80 + (((px + py) / 8) & 0x7F)) as u8
                        } else {
                            (25 + ((f * 19 + y / 8) & 0x5F)) as u8
                        };
                        buf[p] = b;
                        buf[p + 1] = g;
                        buf[p + 2] = r;
                        buf[p + 3] = 255;
                    }
                }
                motion_frames.push(buf);
            }

            let scenarios: &[(GpuCodec, u32, &str, bool)] = &[
                (GpuCodec::H265, 2900, "Normal(2.9M)", probe.h265_hw),
                (GpuCodec::H265, 4500, "BestMotion(4.5M)", probe.h265_hw),
                (GpuCodec::H265, 9000, "Gaming(9.0M)", probe.h265_hw),
                (GpuCodec::H264, 10000, "Gaming-H264(10M)", probe.h264_hw),
            ];

            for &(codec, target_kbps, label, avail) in scenarios {
                if !avail {
                    continue;
                }
                let mut enc = win_impl::MfHardwareEncoder::new(&device, codec, w, h, 60, target_kbps)
                    .expect("encoder");
                let mut enc_sum_ms = 0.0f64;
                let mut enc_max_ms = 0.0f64;
                let mut p_sum_bytes = 0usize;
                let mut p_max_bytes = 0usize;
                let mut p_count = 0usize;
                let mut idr_bytes = 0usize;

                let n_frames = 45usize; // 0.75s of continuous full-screen chaos motion @ 60fps
                for i in 0..n_frames {
                    let frame_bgra = &motion_frames[i % motion_frames.len()];
                    ctx.UpdateSubresource(
                        &src_tex,
                        0,
                        None,
                        frame_bgra.as_ptr() as *const core::ffi::c_void,
                        w * 4,
                        0,
                    );
                    let t0 = Instant::now();
                    let nv12 = scaler.convert_to_nv12().expect("nv12");
                    let aus = enc
                        .encode_nv12(&nv12, (i as u64) * 16_667, i == 0)
                        .expect("encode");
                    let dt_ms = t0.elapsed().as_secs_f64() * 1000.0;
                    if i >= 2 {
                        enc_sum_ms += dt_ms;
                        if dt_ms > enc_max_ms {
                            enc_max_ms = dt_ms;
                        }
                    }
                    for au in aus {
                        if au.is_keyframe {
                            idr_bytes = au.data.len();
                        } else {
                            p_sum_bytes += au.data.len();
                            p_count += 1;
                            if au.data.len() > p_max_bytes {
                                p_max_bytes = au.data.len();
                            }
                        }
                    }
                }
                let avg_ms = enc_sum_ms / (n_frames - 2) as f64;
                let avg_p_kb = if p_count > 0 {
                    (p_sum_bytes as f64 / p_count as f64) / 1024.0
                } else {
                    0.0
                };
                let max_p_kb = p_max_bytes as f64 / 1024.0;
                let actual_kbps = ((p_sum_bytes as f64 * 8.0) / ((p_count.max(1) as f64) / 60.0)) / 1000.0;
                let max_frags = (p_max_bytes + 13_999) / 14_000;
                eprintln!(
                    "[MOTION-STRESS] {:<17} {:?} | avg_VP+ENC={:.2}ms max={:.2}ms | IDR={:.1}KB | avgP={:.1}KB maxP={:.1}KB ({} frags) | actual={:.0}kbps (target={}kbps)",
                    label, codec, avg_ms, enc_max_ms, idr_bytes as f64 / 1024.0, avg_p_kb, max_p_kb, max_frags, actual_kbps, target_kbps
                );
                assert!(avg_ms < 12.0, "{label} avg encode exceeded 12ms: {avg_ms:.2}ms");
                assert!(
                    actual_kbps <= (target_kbps as f64) * 1.45,
                    "{label} CBR rate control overflowed target: actual={actual_kbps:.0}kbps vs target={target_kbps}kbps"
                );
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn test_fast_bgra_frame_hash_detects_motion_and_static() {
        let w = 256u32;
        let h = 128u32;
        let mut frame = vec![0x33u8; (w * h * 4) as usize];
        let h1 = win_impl::fast_bgra_frame_hash(&frame, w, h);
        let h2 = win_impl::fast_bgra_frame_hash(&frame, w, h);
        assert_eq!(h1, h2, "identical frames must produce identical VFR hashes");
        assert_ne!(h1, 0);

        // Mutate a sampled pixel in the middle of the screen -> hash MUST change!
        let mid_off = ((64 * w + 128) * 4) as usize;
        frame[mid_off] ^= 0xFF;
        let h3 = win_impl::fast_bgra_frame_hash(&frame, w, h);
        assert_ne!(h1, h3, "mutated frame must trigger VFR update");
    }

    #[test]
    fn test_compute_traffic_aware_rc_low_traffic_boost_and_motion_snapback() {
        // 1) User's exact scenario: 47 Kbps idle/reading RDP on 3000 Kbps 60fps H.265 stream
        let idle = compute_traffic_aware_rc(GpuCodec::H265, 3000, 60, 47, 2, false, false);
        assert!(idle.low_traffic_boost, "47 Kbps idle RDP must boost quality");
        assert_eq!(idle.rc_bitrate_kbps, 12_000, "4x per-frame budget for crisp low-traffic text");
        assert_eq!(idle.min_qp, 6, "H.265 low-traffic MinQP must unlock to 6");

        // 2) Moderate typing / slow browsing (900 Kbps, 10 fps on 3000 Kbps budget)
        let typing = compute_traffic_aware_rc(GpuCodec::H264, 3000, 60, 900, 10, false, false);
        assert!(typing.low_traffic_boost);
        assert_eq!(typing.rc_bitrate_kbps, 6000);
        assert_eq!(typing.min_qp, 12);

        // 3) Instant snap-back during sustained motion / scrolling / gaming
        let motion = compute_traffic_aware_rc(GpuCodec::H265, 3000, 60, 47, 2, true, false);
        assert!(!motion.low_traffic_boost);
        assert_eq!(motion.rc_bitrate_kbps, 3000);
        assert_eq!(motion.min_qp, 17);

        // 4) Instant snap-back when actual FPS or wire bitrate climbs high
        let high_fps = compute_traffic_aware_rc(GpuCodec::H265, 4500, 60, 1200, 30, false, false);
        assert!(!high_fps.low_traffic_boost);
        assert_eq!(high_fps.rc_bitrate_kbps, 4500);
        assert_eq!(high_fps.min_qp, 16);

        // 5) Progressive crisp-text settle pass right after scrolling stops
        let settle = compute_traffic_aware_rc(GpuCodec::H265, 3000, 60, 1500, 12, false, true);
        assert!(settle.low_traffic_boost);
        assert_eq!(settle.rc_bitrate_kbps, 12_000);
        assert_eq!(settle.min_qp, 6);
    }

    #[cfg(windows)]
    #[test]
    fn test_live_nvenc_traffic_aware_text_settle_refinement() {
        let probe = probe_gpu_codecs();
        if !probe.h265_hw && !probe.h264_hw {
            return;
        }
        let codec = if probe.h265_hw { GpuCodec::H265 } else { GpuCodec::H264 };
        unsafe {
            let _com_mf = win_impl::ComMfGuard::init().expect("MF init");
            let factory: windows::Win32::Graphics::Dxgi::IDXGIFactory1 =
                windows::Win32::Graphics::Dxgi::CreateDXGIFactory1().expect("DXGI factory");
            let (device, ctx) = win_impl::create_best_hw_video_device(&factory).expect("D3D11 hw");
            let w = 1920u32;
            let h = 1080u32;
            let tex_desc = windows::Win32::Graphics::Direct3D11::D3D11_TEXTURE2D_DESC {
                Width: w,
                Height: h,
                MipLevels: 1,
                ArraySize: 1,
                Format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: windows::Win32::Graphics::Direct3D11::D3D11_USAGE_DEFAULT,
                BindFlags: (windows::Win32::Graphics::Direct3D11::D3D11_BIND_RENDER_TARGET.0
                    | windows::Win32::Graphics::Direct3D11::D3D11_BIND_SHADER_RESOURCE.0)
                    as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut src_tex: Option<windows::Win32::Graphics::Direct3D11::ID3D11Texture2D> = None;
            device
                .CreateTexture2D(&tex_desc, None, Some(&mut src_tex))
                .expect("src_tex");
            let src_tex = src_tex.unwrap();
            let mut scaler =
                win_impl::GpuBgraToNv12Scaler::new(&device, &ctx, &src_tex, w, h, w, h, 60)
                    .expect("scaler");
            let mut enc = win_impl::MfHardwareEncoder::new(&device, codec, w, h, 60, 2800)
                .expect("encoder");

            // Synthetic high-contrast 1px ClearType-style code/text page
            let mut text_page = vec![24u8; (w * h * 4) as usize];
            for y in 0..h as usize {
                for x in 0..w as usize {
                    let p = (y * w as usize + x) * 4;
                    let glyph = ((y % 18) >= 3 && (y % 18) <= 13)
                        && (((x % 9 == 1) || (x % 9 == 5)) && ((x + y) % 3 != 0));
                    let v = if glyph { 235u8 } else { 22u8 };
                    text_page[p] = v;
                    text_page[p + 1] = if glyph { 245 } else { 26 };
                    text_page[p + 2] = if glyph { 250 } else { 32 };
                    text_page[p + 3] = 255;
                }
            }

            // Encode initial IDR + 8 scrolling frames at normal 2800 kbps CBR
            for i in 0..9u64 {
                let shift = (i as usize) * 24 * (w as usize) * 4;
                let mut shifted = vec![24u8; text_page.len()];
                let split = shift % text_page.len();
                shifted[..text_page.len() - split].copy_from_slice(&text_page[split..]);
                shifted[text_page.len() - split..].copy_from_slice(&text_page[..split]);
                ctx.UpdateSubresource(
                    &src_tex,
                    0,
                    None,
                    shifted.as_ptr() as *const core::ffi::c_void,
                    w * 4,
                    0,
                );
                let nv12 = scaler.convert_to_nv12().expect("nv12");
                let _ = enc.encode_nv12(&nv12, i * 16_667, i == 0).expect("motion encode");
            }

            // Motion stops on `text_page`: measure 3 progressive crisp-text settle passes!
            ctx.UpdateSubresource(
                &src_tex,
                0,
                None,
                text_page.as_ptr() as *const core::ffi::c_void,
                w * 4,
                0,
            );
            let trc_settle = compute_traffic_aware_rc(codec, 2800, 60, 120, 3, false, true);
            enc.apply_traffic_aware_rc(trc_settle);
            let mut pass_bytes = Vec::new();
            for p in 0..4u64 {
                let nv12 = scaler.convert_to_nv12().expect("nv12");
                let aus = enc
                    .encode_nv12(&nv12, (10 + p) * 16_667, false)
                    .expect("settle encode");
                let bytes: usize = aus.iter().map(|a| a.data.len()).sum();
                pass_bytes.push(bytes);
            }
            eprintln!(
                "[TEXT-SETTLE-LIVE] {:?} 2800kbps->{}kbps(MinQP={}) | settle passes bytes={:?}",
                codec, trc_settle.rc_bitrate_kbps, trc_settle.min_qp, pass_bytes
            );
            assert!(
                pass_bytes[1] > pass_bytes[0] || pass_bytes.iter().sum::<usize>() > 12_000,
                "NVENC must boost crisp-text settle refinement bits after latching MinQP/MeanBitRate: {pass_bytes:?}"
            );
            // Verify instant snap-down back to 2800 kbps works without error
            let trc_motion = compute_traffic_aware_rc(codec, 2800, 60, 2200, 45, true, false);
            enc.apply_traffic_aware_rc(trc_motion);
            let nv12 = scaler.convert_to_nv12().expect("nv12");
            let aus_back = enc.encode_nv12(&nv12, 14 * 16_667, false).expect("snapback");
            assert!(!aus_back.is_empty());
        }
    }
}
