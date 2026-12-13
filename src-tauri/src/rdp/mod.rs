pub mod gpu_encoder;
pub mod input_injector;
pub mod monitors;
pub mod native_player;
pub mod screen_capture;
pub mod udp_media;

pub use gpu_encoder::{
    probe_gpu_codecs, GpuCodec, GpuCodecProbeResult, GpuEncoderState, GpuStreamInfo,
};
pub use input_injector::{
    clipboard_read, clipboard_read_local, clipboard_sequence_number, clipboard_write,
    consume_resume_ticket, inject_input, save_resume_ticket, RdpGuardStatus, RdpInjectResult,
    RdpInputEvent, RdpPermissions, RdpResumeTicket, RdpSessionGuard,
};
pub use monitors::{get_window_rect, list_monitors, MonitorInfo, MonitorRect};
pub use native_player::{
    probe_native_decoders, NativeDecoderProbeResult, NativePlayerState, NativeSlotStats,
    NativeSurfaceRect,
};
pub use screen_capture::{
    capture_monitor_thumbnail_data_url, capture_screenshot_jpeg, list_capturable_windows,
    list_monitors_with_thumbnails, CapturableWindowInfo, CapturedStreamInfo, ScreenCaptureState,
};
pub use udp_media::{UdpEndpointOffer, UdpMediaState, UdpMediaStats};
