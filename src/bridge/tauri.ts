import { Channel, invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open, save } from '@tauri-apps/plugin-dialog';
import { open as openShellUrl } from '@tauri-apps/plugin-shell';

export interface IceServerConfig {
  urls: string;
  username?: string | null;
  credential?: string | null;
}

export interface HotkeyBinding {
  device: 'keyboard' | 'mouse' | string;
  code: string;
  modifiers: string[];
}

export interface HotkeysConfig {
  ptt: HotkeyBinding;
  whisper: HotkeyBinding;
  toggle_mute: HotkeyBinding;
  toggle_deafen: HotkeyBinding;
  toggle_clutch: HotkeyBinding;
  toggle_overlay: HotkeyBinding;
}

export type AiDenoiserMode = 'off' | 'browser' | 'speex' | 'rnnoise' | 'gtcrn';

export interface AudioSettings {
  input_device_id: string;
  output_device_id: string;
  input_mode: 'vad' | 'ptt';
  input_gain: number;
  output_volume: number;
  vad_threshold: number;
  ptt_release_ms: number;
  ai_denoiser: AiDenoiserMode;
  noise_suppression: boolean;
  echo_cancellation: boolean;
  auto_gain_control: boolean;
  noise_gate_enabled: boolean;
  noise_gate_threshold_db: number;
  noise_gate_hold_ms: number;
  highpass_enabled: boolean;
  highpass_freq_hz: number;
  presence_boost_db: number;
  limiter_enabled: boolean;
  compressor_threshold_db: number;
  compressor_ratio: number;
  spatial_enabled: boolean;
  ducking_enabled: boolean;
  ducking_percent: number;
}

export type RdpCaptureMode = 'webrtc';

export type PreferredVideoCodec = 'auto' | 'h265' | 'av1' | 'h264' | 'vp9' | 'vp8';

export type ScreenQualityPreset = 'text_15' | 'sharp' | 'smooth' | 'best_motion' | 'gaming' | 'ultra' | 'eco';

export interface RdpSettings {
  require_consent: boolean;
  allow_clipboard: boolean;
  auto_clipboard_sync: boolean;
  allow_drag_drop_files: boolean;
  show_active_banner: boolean;
  default_fps: number;
  capture_mode: RdpCaptureMode;
  preferred_video_codec: PreferredVideoCodec;
  quality_preset: ScreenQualityPreset;
  auto_optimize_network: boolean;
  use_native_d3d11_presenter?: boolean;
}

export interface SecuritySettings {
  totp_enabled: boolean;
  allow_unattended_screen: boolean;
  allow_unattended_rdp: boolean;
  allow_unattended_room_join: boolean;
}

export interface TotpSetupPayload {
  manual_key: string;
  otpauth_uri: string;
  qr_svg: string;
}

export interface TotpStatus {
  enabled: boolean;
  allow_unattended_screen: boolean;
  allow_unattended_rdp: boolean;
  allow_unattended_room_join: boolean;
  locked_remaining_secs: number;
}

export type AccentTheme = 'cyan' | 'emerald' | 'violet' | 'amber' | 'rose';
export type UiDensity = 'compact' | 'comfortable' | 'spacious';
export type MultiScreenLayout = 'side_by_side' | 'stacked' | 'grid';
export type AppLanguage = 'en' | 'tr';

export interface UiSettings {
  accent_theme: AccentTheme;
  density: UiDensity;
  font_scale: number;
  sidebar_position: 'left' | 'right';
  sidebar_collapsed: boolean;
  sidebar_width: number;
  multi_screen_layout: MultiScreenLayout;
  require_watch_approval: boolean;
  language: AppLanguage;
}

export interface FileShareSettings {
  download_dir: string;
  auto_accept_under_mb: number;
}

export type SignalingStrategy = 'nostr' | 'mqtt' | 'torrent';

export interface SavedSharedPort {
  port: number;
  label: string;
  protocol: 'tcp' | 'http' | 'https' | string;
}

export interface AppSettings {
  schema_version: number;
  nickname: string;
  nickname_configured?: boolean;
  last_room: string;
  room_password: string;
  signaling_strategy: SignalingStrategy;
  auto_failover: boolean;
  auto_start_with_windows?: boolean;
  auto_join_last_room?: boolean;
  has_joined_room?: boolean;
  auto_share_last_ports?: boolean;
  saved_shared_ports?: SavedSharedPort[];
  ice_servers: IceServerConfig[];
  audio: AudioSettings;
  hotkeys: HotkeysConfig;
  rdp: RdpSettings;
  ui: UiSettings;
  files: FileShareSettings;
  security: SecuritySettings;
}

export interface AudioSessionInfo {
  pid: number;
  name: string;
  display_name: string;
}

export interface MonitorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface MonitorInfo {
  id: string;
  name: string;
  is_primary: boolean;
  rect: MonitorRect;
  scale_factor: number;
  thumbnail_data_url?: string | null;
}

export interface CapturableWindowInfo {
  hwnd: number;
  title: string;
  process_name: string;
  pid: number;
  width: number;
  height: number;
  thumbnail_data_url: string | null;
}

export interface CapturedStreamInfo {
  stream_idx: number;
  source_id: string;
  label: string;
  width: number;
  height: number;
  pid: number | null;
}

export type GpuVideoCodecId = 'h264' | 'h265';

export interface GpuCodecProbeResult {
  h264_hw: boolean;
  h265_hw: boolean;
  h264_encoder_name: string | null;
  h265_encoder_name: string | null;
  gpu_adapter_name: string | null;
}

export interface GpuStreamInfo {
  stream_idx: number;
  source_id: string;
  label: string;
  width: number;
  height: number;
  codec: GpuVideoCodecId;
  encoder_name: string;
  pid: number | null;
}

export interface NativeDecoderProbeResult {
  h264_native_dec: boolean;
  h265_native_dec: boolean;
  h264_decoder_name: string | null;
  h265_decoder_name: string | null;
  d3d11_hevc_profile: boolean;
  tearing_supported: boolean;
  gpu_adapter_name: string | null;
}

export interface NativeSlotStats {
  stream_idx: number;
  active: boolean;
  failed?: boolean;
  codec: string;
  decoder_name: string;
  width: number;
  height: number;
  fps: number;
  decode_ms_x100: number;
  present_ms_x100: number;
  frames_presented: number;
  bytes_received: number;
  needs_keyframe: boolean;
}

export interface UdpEndpointOffer {
  port: number;
  candidates: string[];
  key_hex: string;
  session_id: number;
}

export interface UdpMediaStats {
  active: boolean;
  direct_connected: boolean;
  local_port: number;
  remote_addr: string | null;
  tx_packets: number;
  rx_packets: number;
  rx_frames: number;
  fec_recovered: number;
  rtt_ms: number;
}

export interface RdpPermissions {
  allow_mouse: boolean;
  allow_keyboard: boolean;
  allow_clipboard: boolean;
}

export interface RdpGuardStatus {
  active: boolean;
  controller_peer_id: string | null;
  controller_name: string | null;
  monitor_id: string | null;
  permissions: RdpPermissions;
  host_is_admin?: boolean;
  uipi_blocked?: boolean;
  uipi_window_title?: string | null;
}

export interface RdpInjectResult {
  uipi_blocked: boolean;
  uipi_window_title: string | null;
  host_is_admin: boolean;
}

export interface RdpResumeTicket {
  resume_token: string;
  room_id: string;
  signaling_strategy: string;
  controller_name: string;
  monitor_id: string | null;
  permissions: RdpPermissions;
  include_audio: boolean;
  share_target_kind: 'all' | 'monitor' | 'window' | string;
  share_monitor_id: string | null;
  share_hwnd: number | null;
  created_at_ms: number;
  expires_at_ms: number;
}

export type RdpInputEvent =
  | { kind: 'mouse_move'; nx: number; ny: number; monitor_id?: string }
  | { kind: 'mouse_down'; button: string; nx: number; ny: number; monitor_id?: string }
  | { kind: 'mouse_up'; button: string; nx: number; ny: number; monitor_id?: string }
  | { kind: 'mouse_wheel'; dx: number; dy: number }
  | { kind: 'key_down'; code: string }
  | { kind: 'key_up'; code: string }
  | { kind: 'release_all' };

export interface ExposedPortInfo {
  port: number;
  label: string;
  protocol: string;
}

export interface LocalForwardInfo {
  local_port: number;
  bind_addr: string;
  remote_peer_id: string;
  remote_port: number;
  protocol: string;
  label: string;
}

export interface VnetDiagnostic {
  code: string;
  port: number;
  message: string;
}

export interface VirtualNicStatus {
  active: boolean;
  is_admin: boolean;
  adapter_name: string | null;
  ip_address: string | null;
  netmask: string;
  mtu: number;
  tx_packets: number;
  rx_packets: number;
  tx_bytes: number;
  rx_bytes: number;
  last_error: string | null;
}

export interface VnetStatus {
  exposed_ports: ExposedPortInfo[];
  local_forwards: LocalForwardInfo[];
  active_connections: number;
}

export interface PreparedSendFile {
  transfer_id: string;
  filename: string;
  path: string;
  size: number;
  chunk_size: number;
  total_chunks: number;
  sha256: string;
}

export interface PreparedReceiveFile {
  transfer_id: string;
  final_path: string;
  part_path: string;
}

export interface OverlaySnapshot {
  room_name: string;
  peers: Array<{
    id: string;
    nickname: string;
    speaking: boolean;
    muted: boolean;
    sharing_audio: boolean;
  }>;
  rdp_active: boolean;
  rdp_controller: string | null;
  clutch_active: boolean;
}

export function isTauriEnv(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export const DEFAULT_SETTINGS: AppSettings = {
  schema_version: 6,
  nickname: 'User',
  nickname_configured: true,
  last_room: 'hypo-lobby',
  room_password: '',
  signaling_strategy: 'nostr',
  auto_failover: true,
  auto_start_with_windows: false,
  auto_join_last_room: true,
  has_joined_room: false,
  auto_share_last_ports: true,
  saved_shared_ports: [],
  ice_servers: [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ],
  audio: {
    input_device_id: 'default',
    output_device_id: 'default',
    input_mode: 'vad',
    input_gain: 1.0,
    output_volume: 1.0,
    vad_threshold: 0.025,
    ptt_release_ms: 180,
    ai_denoiser: 'rnnoise',
    noise_suppression: true,
    echo_cancellation: true,
    auto_gain_control: true,
    noise_gate_enabled: true,
    noise_gate_threshold_db: -48,
    noise_gate_hold_ms: 160,
    highpass_enabled: true,
    highpass_freq_hz: 95,
    presence_boost_db: 2.0,
    limiter_enabled: true,
    compressor_threshold_db: -18,
    compressor_ratio: 6,
    spatial_enabled: true,
    ducking_enabled: false,
    ducking_percent: 35,
  },
  hotkeys: {
    ptt: { device: 'keyboard', code: 'KeyV', modifiers: [] },
    whisper: { device: 'keyboard', code: 'KeyG', modifiers: [] },
    toggle_mute: { device: 'keyboard', code: 'F9', modifiers: ['Ctrl'] },
    toggle_deafen: { device: 'mouse', code: 'XButton2', modifiers: [] },
    toggle_clutch: { device: 'keyboard', code: 'KeyC', modifiers: ['Alt'] },
    toggle_overlay: { device: 'keyboard', code: 'KeyO', modifiers: ['Alt'] },
  },
  rdp: {
    require_consent: true,
    allow_clipboard: true,
    auto_clipboard_sync: true,
    allow_drag_drop_files: true,
    show_active_banner: true,
    default_fps: 60,
    capture_mode: 'webrtc',
    preferred_video_codec: 'auto',
    quality_preset: 'smooth',
    auto_optimize_network: true,
    use_native_d3d11_presenter: false,
  },
  ui: {
    accent_theme: 'violet',
    density: 'comfortable',
    font_scale: 100,
    sidebar_position: 'left',
    sidebar_collapsed: false,
    sidebar_width: 256,
    multi_screen_layout: 'side_by_side',
    require_watch_approval: true,
    language: 'en',
  },
  files: {
    download_dir: '',
    auto_accept_under_mb: 0,
  },
  security: {
    totp_enabled: false,
    allow_unattended_screen: true,
    allow_unattended_rdp: true,
    allow_unattended_room_join: true,
  },
};

function toUint8Array(payload: ArrayBuffer | Uint8Array | number[]): Uint8Array {
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  return new Uint8Array(payload);
}

// --- Ultra-Low-Latency Full-Duplex Localhost Binary WebSocket IPC (bypasses Tauri Channel eval()+fetch() overhead!) ---
const STREAM_TAG_GPU_VIDEO = 0x01;
const STREAM_TAG_WASAPI_AUDIO = 0x02;
const STREAM_TAG_CAPTURE_JPEG = 0x03;
export const STREAM_TAG_NATIVE_DECODE = 0x04;

interface IpcStreamInfo {
  port: number;
  token: string;
}

let cachedStreamInfo: IpcStreamInfo | null = null;
let localStreamWs: WebSocket | null = null;
let localStreamConnecting: Promise<void> | null = null;
let localStreamReconnectTimer: number | null = null;
let activeGpuPacketHandler: ((pkt: Uint8Array) => void) | null = null;
let activeAudioPcmHandler: ((bytes: Uint8Array) => void) | null = null;
let activeCaptureFrameHandler: ((pkt: Uint8Array) => void) | null = null;
let localStreamOpenHandler: (() => void) | null = null;
let nativeDecodeWsDesired = false;

export function setLocalStreamKeepAlive(active: boolean) {
  nativeDecodeWsDesired = active;
}

export function setLocalStreamOpenHandler(cb: (() => void) | null) {
  localStreamOpenHandler = cb;
}

/** Sends a binary frame from WebView2 -> Rust over the open localhost WebSocket (<0.15ms!). */
export function sendLocalStreamPacket(tag: number, payload: Uint8Array): boolean {
  if (!localStreamWs || localStreamWs.readyState !== WebSocket.OPEN) {
    return false;
  }
  const msg = new Uint8Array(1 + payload.byteLength);
  msg[0] = tag & 0xff;
  msg.set(payload, 1);
  try {
    localStreamWs.send(msg);
    return true;
  } catch {
    return false;
  }
}

export async function ensureLocalStreamSocket(): Promise<void> {
  if (!isTauriEnv() || typeof WebSocket === 'undefined') return;
  if (localStreamWs && localStreamWs.readyState === WebSocket.OPEN) return;
  if (localStreamConnecting) return localStreamConnecting;

  localStreamConnecting = (async () => {
    try {
      if (!cachedStreamInfo) {
        cachedStreamInfo = await invoke<IpcStreamInfo>('ipc_stream_info');
      }
      const info = cachedStreamInfo;
      if (!info || !info.port || !info.token) return;

      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        const timer = window.setTimeout(finish, 300);
        try {
          const ws = new WebSocket(`ws://127.0.0.1:${info.port}/?token=${encodeURIComponent(info.token)}`);
          ws.binaryType = 'arraybuffer';
          ws.onopen = () => {
            window.clearTimeout(timer);
            localStreamWs = ws;
            localStreamOpenHandler?.();
            finish();
          };
          ws.onmessage = (ev: MessageEvent) => {
            if (!(ev.data instanceof ArrayBuffer) || ev.data.byteLength <= 1) return;
            const bytes = new Uint8Array(ev.data);
            const tag = bytes[0];
            const payload = bytes.subarray(1);
            if (tag === STREAM_TAG_GPU_VIDEO) {
              activeGpuPacketHandler?.(payload);
            } else if (tag === STREAM_TAG_WASAPI_AUDIO) {
              activeAudioPcmHandler?.(payload);
            } else if (tag === STREAM_TAG_CAPTURE_JPEG) {
              activeCaptureFrameHandler?.(payload);
            }
          };
          ws.onerror = () => {
            window.clearTimeout(timer);
            finish();
          };
          ws.onclose = () => {
            if (localStreamWs === ws) {
              localStreamWs = null;
            }
            window.clearTimeout(timer);
            finish();
            if (
              (activeGpuPacketHandler ||
                activeAudioPcmHandler ||
                activeCaptureFrameHandler ||
                nativeDecodeWsDesired) &&
              localStreamReconnectTimer === null
            ) {
              localStreamReconnectTimer = window.setTimeout(() => {
                localStreamReconnectTimer = null;
                void ensureLocalStreamSocket();
              }, 500);
            }
          };
        } catch {
          window.clearTimeout(timer);
          finish();
        }
      });
    } catch {
      // Fallback to Tauri Channel automatically
    } finally {
      localStreamConnecting = null;
    }
  })();

  return localStreamConnecting;
}

// --- System ---
export async function systemGetDesktopDir(): Promise<string> {
  if (!isTauriEnv()) return '';
  return invoke<string>('system_get_desktop_dir');
}

const WEB_SETTINGS_STORAGE_KEY = 'hypo_web_settings_v1';

function loadBrowserSettings(): AppSettings {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(WEB_SETTINGS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<AppSettings>;
        return {
          ...DEFAULT_SETTINGS,
          ...parsed,
          audio: { ...DEFAULT_SETTINGS.audio, ...(parsed.audio ?? {}) },
          hotkeys: { ...DEFAULT_SETTINGS.hotkeys, ...(parsed.hotkeys ?? {}) },
          rdp: { ...DEFAULT_SETTINGS.rdp, ...(parsed.rdp ?? {}) },
          ui: { ...DEFAULT_SETTINGS.ui, ...(parsed.ui ?? {}) },
          files: { ...DEFAULT_SETTINGS.files, ...(parsed.files ?? {}) },
          security: { ...DEFAULT_SETTINGS.security, ...(parsed.security ?? {}) },
        };
      }
    }
  } catch {
    // ignore storage access issues
  }
  return { ...DEFAULT_SETTINGS };
}

function persistBrowserSettings(settings: AppSettings) {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(WEB_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    }
  } catch {
    // ignore storage quota errors
  }
}

let browserSettingsCache: AppSettings = loadBrowserSettings();

// --- Settings ---
export async function settingsGet(): Promise<AppSettings> {
  if (!isTauriEnv()) {
    browserSettingsCache = loadBrowserSettings();
    return browserSettingsCache;
  }
  return invoke<AppSettings>('settings_get');
}

export async function settingsPatch(patch: Partial<AppSettings> | Record<string, unknown>): Promise<AppSettings> {
  if (!isTauriEnv()) {
    const p = patch as Partial<AppSettings>;
    browserSettingsCache = {
      ...browserSettingsCache,
      ...p,
      audio: { ...browserSettingsCache.audio, ...(p.audio ?? {}) },
      hotkeys: { ...browserSettingsCache.hotkeys, ...(p.hotkeys ?? {}) },
      rdp: { ...browserSettingsCache.rdp, ...(p.rdp ?? {}) },
      ui: { ...browserSettingsCache.ui, ...(p.ui ?? {}) },
      files: { ...browserSettingsCache.files, ...(p.files ?? {}) },
      security: { ...browserSettingsCache.security, ...(p.security ?? {}) },
    };
    persistBrowserSettings(browserSettingsCache);
    return browserSettingsCache;
  }
  return invoke<AppSettings>('settings_patch', { patch });
}

export async function settingsReset(): Promise<AppSettings> {
  if (!isTauriEnv()) {
    browserSettingsCache = { ...DEFAULT_SETTINGS };
    try {
      window.localStorage?.removeItem(WEB_SETTINGS_STORAGE_KEY);
    } catch {
      // ignore
    }
    return browserSettingsCache;
  }
  return invoke<AppSettings>('settings_reset');
}

export async function hotkeysCaptureNext(): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('hotkeys_capture_next');
}

// --- Google Authenticator (RFC 6238 TOTP) ---
export async function totpGetStatus(): Promise<TotpStatus> {
  if (!isTauriEnv()) {
    return {
      enabled: false,
      allow_unattended_screen: true,
      allow_unattended_rdp: true,
      allow_unattended_room_join: true,
      locked_remaining_secs: 0,
    };
  }
  return invoke<TotpStatus>('totp_get_status');
}

export async function totpBeginSetup(accountLabel?: string): Promise<TotpSetupPayload> {
  return invoke<TotpSetupPayload>('totp_begin_setup', { accountLabel: accountLabel ?? null });
}

export async function totpConfirmSetup(code: string): Promise<TotpStatus> {
  return invoke<TotpStatus>('totp_confirm_setup', { code });
}

export async function totpDisable(code?: string): Promise<TotpStatus> {
  return invoke<TotpStatus>('totp_disable', { code: code ?? null });
}

export async function totpVerifyRemote(
  code: string,
  mode: 'screen' | 'rdp' | 'room_join',
): Promise<void> {
  if (!isTauriEnv()) throw new Error('Authenticator doğrulaması yalnızca masaüstü uygulamasında çalışır.');
  await invoke('totp_verify_remote', { code, mode });
}

// --- Audio WASAPI Loopback & Ducking ---
export async function audioListSessions(): Promise<AudioSessionInfo[]> {
  if (!isTauriEnv()) return [];
  return invoke<AudioSessionInfo[]>('audio_list_sessions');
}

export async function audioStartLoopback(
  targetPid: number | null,
  onPcmChunk: (bytes: Uint8Array) => void,
): Promise<string> {
  if (!isTauriEnv()) throw new Error('WASAPI yalnızca masaüstü uygulamasında çalışır');
  activeAudioPcmHandler = onPcmChunk;
  await ensureLocalStreamSocket();
  const ch = new Channel<ArrayBuffer | Uint8Array | number[]>();
  ch.onmessage = (payload) => onPcmChunk(toUint8Array(payload));
  return invoke<string>('audio_start_loopback', { targetPid, onPcm: ch });
}

export async function audioStopLoopback(): Promise<void> {
  activeAudioPcmHandler = null;
  if (!isTauriEnv()) return;
  await invoke('audio_stop_loopback');
}

export async function duckingSetActive(active: boolean): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('ducking_set_active', { active });
}

// --- RDP & Native Parallel Screen/Window Capture ---
export async function rdpListMonitors(includeThumbnails = false): Promise<MonitorInfo[]> {
  if (!isTauriEnv()) {
    return [
      {
        id: 'mon_1',
        name: 'Birincil Ekran (1920x1080)',
        is_primary: true,
        rect: { left: 0, top: 0, width: 1920, height: 1080 },
        scale_factor: 1,
        thumbnail_data_url: null,
      },
    ];
  }
  return invoke<MonitorInfo[]>('rdp_list_monitors', { includeThumbnails });
}

export async function rdpListWindows(): Promise<CapturableWindowInfo[]> {
  if (!isTauriEnv()) return [];
  return invoke<CapturableWindowInfo[]>('rdp_list_windows');
}

export async function rdpCaptureStartMonitors(
  monitorIds: string[],
  fps: number,
  maxWidth: number,
  quality: number,
  onFrame: (packet: Uint8Array) => void,
): Promise<CapturedStreamInfo[]> {
  if (!isTauriEnv()) throw new Error('Yerel ekran yakalama yalnızca masaüstü uygulamasında çalışır');
  activeCaptureFrameHandler = onFrame;
  await ensureLocalStreamSocket();
  const ch = new Channel<ArrayBuffer | Uint8Array | number[]>();
  ch.onmessage = (payload) => onFrame(toUint8Array(payload));
  return invoke<CapturedStreamInfo[]>('rdp_capture_start_monitors', {
    monitorIds,
    fps,
    maxWidth,
    quality,
    onFrame: ch,
  });
}

export async function rdpCaptureStartWindow(
  hwnd: number,
  fps: number,
  maxWidth: number,
  quality: number,
  onFrame: (packet: Uint8Array) => void,
): Promise<CapturedStreamInfo> {
  if (!isTauriEnv()) throw new Error('Yerel pencere yakalama yalnızca masaüstü uygulamasında çalışır');
  activeCaptureFrameHandler = onFrame;
  await ensureLocalStreamSocket();
  const ch = new Channel<ArrayBuffer | Uint8Array | number[]>();
  ch.onmessage = (payload) => onFrame(toUint8Array(payload));
  return invoke<CapturedStreamInfo>('rdp_capture_start_window', {
    hwnd,
    fps,
    maxWidth,
    quality,
    onFrame: ch,
  });
}

export async function rdpCaptureStop(): Promise<void> {
  activeCaptureFrameHandler = null;
  if (!isTauriEnv()) return;
  await invoke('rdp_capture_stop');
}

export async function rdpCaptureUpdateParams(fps: number, maxWidth: number, quality: number): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('rdp_capture_update_params', { fps, maxWidth, quality });
}

// --- Direct Rust GPU Hardware Encoder (DXGI -> D3D11VideoProcessor NV12 -> MF H.264/H.265 MFT) ---

export async function rdpGpuProbeCodecs(): Promise<GpuCodecProbeResult> {
  if (!isTauriEnv()) {
    return {
      h264_hw: false,
      h265_hw: false,
      h264_encoder_name: null,
      h265_encoder_name: null,
      gpu_adapter_name: null,
    };
  }
  return invoke<GpuCodecProbeResult>('rdp_gpu_probe_codecs');
}

export async function rdpGpuStartMonitors(
  monitorIds: string[],
  codec: GpuVideoCodecId,
  fps: number,
  maxWidth: number,
  bitrateKbps: number,
  onPacket: (packet: Uint8Array) => void,
): Promise<GpuStreamInfo[]> {
  if (!isTauriEnv()) throw new Error('GPU kodlayıcı yalnızca masaüstü uygulamasında çalışır');
  activeGpuPacketHandler = onPacket;
  await ensureLocalStreamSocket();
  const ch = new Channel<ArrayBuffer | Uint8Array | number[]>();
  ch.onmessage = (payload) => onPacket(toUint8Array(payload));
  return invoke<GpuStreamInfo[]>('rdp_gpu_start_monitors', {
    monitorIds,
    codec,
    fps,
    maxWidth,
    bitrateKbps,
    onPacket: ch,
  });
}

export async function rdpGpuStartWindow(
  hwnd: number,
  codec: GpuVideoCodecId,
  fps: number,
  maxWidth: number,
  bitrateKbps: number,
  onPacket: (packet: Uint8Array) => void,
): Promise<GpuStreamInfo> {
  if (!isTauriEnv()) throw new Error('GPU pencere kodlayıcı yalnızca masaüstü uygulamasında çalışır');
  activeGpuPacketHandler = onPacket;
  await ensureLocalStreamSocket();
  const ch = new Channel<ArrayBuffer | Uint8Array | number[]>();
  ch.onmessage = (payload) => onPacket(toUint8Array(payload));
  return invoke<GpuStreamInfo>('rdp_gpu_start_window', {
    hwnd,
    codec,
    fps,
    maxWidth,
    bitrateKbps,
    onPacket: ch,
  });
}

export async function rdpGpuStop(): Promise<void> {
  activeGpuPacketHandler = null;
  if (!isTauriEnv()) return;
  await invoke('rdp_gpu_stop');
}

export async function rdpGpuUpdateParams(
  fps: number,
  maxWidth: number,
  bitrateKbps: number,
): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('rdp_gpu_update_params', { fps, maxWidth, bitrateKbps });
}

export async function rdpGpuForceKeyframe(streamIdx?: number | null): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('rdp_gpu_force_keyframe', { streamIdx: streamIdx ?? null });
}

export async function rdpGpuSetActiveStreams(mask: number): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('rdp_gpu_set_active_streams', { mask: mask >>> 0 });
}

// --- Hybrid Native Rust D3D11 Flip-Model Video Presenter & Direct Encrypted UDP Media ---

export async function rdpNativeProbeDecoders(): Promise<NativeDecoderProbeResult> {
  if (!isTauriEnv()) {
    return {
      h264_native_dec: false,
      h265_native_dec: false,
      h264_decoder_name: null,
      h265_decoder_name: null,
      d3d11_hevc_profile: false,
      tearing_supported: false,
      gpu_adapter_name: null,
    };
  }
  return invoke<NativeDecoderProbeResult>('rdp_native_probe_decoders');
}

export async function rdpNativeSyncSurface(
  streamIdx: number,
  x: number,
  y: number,
  width: number,
  height: number,
  visible: boolean,
): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('rdp_native_sync_surface', {
    streamIdx,
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(0, Math.round(width)),
    height: Math.max(0, Math.round(height)),
    visible,
  });
}

export async function rdpNativeSetLocalPreview(enabled: boolean): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('rdp_native_set_local_preview', { enabled });
}

export async function rdpNativeHideAll(): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('rdp_native_hide_all');
}

export async function rdpNativeDestroySlot(streamIdx: number): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('rdp_native_destroy_slot', { streamIdx });
}

export async function rdpNativeDestroyAll(): Promise<void> {
  setLocalStreamKeepAlive(false);
  if (!isTauriEnv()) return;
  await invoke('rdp_native_destroy_all');
}

export async function rdpNativeGetStats(): Promise<NativeSlotStats[]> {
  if (!isTauriEnv()) return [];
  return invoke<NativeSlotStats[]>('rdp_native_get_stats');
}

export async function rdpUdpStart(
  keyHex?: string | null,
  sessionId?: number | null,
): Promise<UdpEndpointOffer> {
  if (!isTauriEnv()) {
    throw new Error('Doğrudan UDP medya motoru yalnızca masaüstü uygulamasında çalışır');
  }
  return invoke<UdpEndpointOffer>('rdp_udp_start', {
    keyHex: keyHex ?? null,
    sessionId: sessionId ?? null,
  });
}

export async function rdpUdpProbe(candidates: string[], port: number): Promise<boolean> {
  if (!isTauriEnv()) return false;
  return invoke<boolean>('rdp_udp_probe', { candidates, port });
}

export async function rdpUdpStats(): Promise<UdpMediaStats> {
  if (!isTauriEnv()) {
    return {
      active: false,
      direct_connected: false,
      local_port: 0,
      remote_addr: null,
      tx_packets: 0,
      rx_packets: 0,
      rx_frames: 0,
      fec_recovered: 0,
      rtt_ms: 0,
    };
  }
  return invoke<UdpMediaStats>('rdp_udp_stats');
}

export async function rdpUdpStop(): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('rdp_udp_stop');
}

export async function rdpCaptureScreenshot(
  monitorId?: string | null,
  hwnd?: number | null,
): Promise<Uint8Array> {
  if (!isTauriEnv()) throw new Error('Yerel ekran görüntüsü yalnızca masaüstü uygulamasında çalışır');
  const buf = await invoke<ArrayBuffer>('rdp_capture_screenshot', {
    monitorId: monitorId ?? null,
    hwnd: hwnd ?? null,
  });
  return new Uint8Array(buf);
}

export async function recorderCaptureStartMonitors(
  monitorIds: string[],
  fps: number,
  maxWidth: number,
  quality: number,
  onFrame: (packet: Uint8Array) => void,
): Promise<CapturedStreamInfo[]> {
  if (!isTauriEnv()) throw new Error('Yerel ekran kaydı yalnızca masaüstü uygulamasında çalışır');
  const ch = new Channel<ArrayBuffer | Uint8Array | number[]>();
  ch.onmessage = (payload) => onFrame(toUint8Array(payload));
  return invoke<CapturedStreamInfo[]>('recorder_capture_start_monitors', {
    monitorIds,
    fps,
    maxWidth,
    quality,
    onFrame: ch,
  });
}

export async function recorderCaptureStartWindow(
  hwnd: number,
  fps: number,
  maxWidth: number,
  quality: number,
  onFrame: (packet: Uint8Array) => void,
): Promise<CapturedStreamInfo> {
  if (!isTauriEnv()) throw new Error('Yerel pencere kaydı yalnızca masaüstü uygulamasında çalışır');
  const ch = new Channel<ArrayBuffer | Uint8Array | number[]>();
  ch.onmessage = (payload) => onFrame(toUint8Array(payload));
  return invoke<CapturedStreamInfo>('recorder_capture_start_window', {
    hwnd,
    fps,
    maxWidth,
    quality,
    onFrame: ch,
  });
}

export async function recorderCaptureStop(): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('recorder_capture_stop');
}

export async function rdpClipboardSeq(): Promise<number> {
  if (!isTauriEnv()) return 0;
  return invoke<number>('rdp_clipboard_seq');
}

export async function rdpGrantControl(
  peerId: string,
  peerName: string,
  monitorId: string | null,
  permissions: RdpPermissions,
): Promise<RdpGuardStatus> {
  if (!isTauriEnv()) {
    return {
      active: true,
      controller_peer_id: peerId,
      controller_name: peerName,
      monitor_id: monitorId,
      permissions,
    };
  }
  return invoke<RdpGuardStatus>('rdp_grant_control', {
    peerId,
    peerName,
    monitorId,
    permissions,
  });
}

export async function rdpRevokeControl(): Promise<RdpGuardStatus> {
  if (!isTauriEnv()) {
    return {
      active: false,
      controller_peer_id: null,
      controller_name: null,
      monitor_id: null,
      permissions: { allow_mouse: false, allow_keyboard: false, allow_clipboard: false },
    };
  }
  return invoke<RdpGuardStatus>('rdp_revoke_control');
}

export async function rdpInjectInput(
  peerId: string,
  event: RdpInputEvent,
): Promise<RdpInjectResult | null> {
  if (!isTauriEnv()) return null;
  return invoke<RdpInjectResult>('rdp_inject_input', { peerId, event });
}

const WEB_RESUME_TICKET_KEY = 'hypo_rdp_resume_ticket';

export async function rdpSaveResumeTicket(ticket: RdpResumeTicket): Promise<void> {
  if (!isTauriEnv()) {
    try {
      localStorage.setItem(WEB_RESUME_TICKET_KEY, JSON.stringify(ticket));
    } catch {
      // ignore
    }
    return;
  }
  await invoke('rdp_save_resume_ticket', { ticket });
}

export async function rdpConsumeResumeTicket(): Promise<RdpResumeTicket | null> {
  if (!isTauriEnv()) {
    try {
      const raw = localStorage.getItem(WEB_RESUME_TICKET_KEY);
      localStorage.removeItem(WEB_RESUME_TICKET_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as RdpResumeTicket;
      if (!parsed?.resume_token || parsed.expires_at_ms < Date.now()) return null;
      return parsed;
    } catch {
      return null;
    }
  }
  return invoke<RdpResumeTicket | null>('rdp_consume_resume_ticket');
}

export async function rdpClipboardRead(): Promise<string> {
  if (!isTauriEnv()) return navigator.clipboard.readText();
  return invoke<string>('rdp_clipboard_read');
}

export async function rdpClipboardReadLocal(): Promise<string> {
  if (!isTauriEnv()) return navigator.clipboard.readText();
  return invoke<string>('rdp_clipboard_read_local');
}

export async function rdpClipboardWrite(peerId: string, text: string): Promise<void> {
  if (!isTauriEnv()) return navigator.clipboard.writeText(text);
  await invoke('rdp_clipboard_write', { peerId, text });
}

export async function rdpClipboardWriteLocal(text: string): Promise<void> {
  if (!isTauriEnv()) return navigator.clipboard.writeText(text);
  await invoke('rdp_clipboard_write_local', { text });
}

// --- Virtual Network & Custom Port Opener ---
export async function vnetStatus(): Promise<VnetStatus> {
  if (!isTauriEnv()) return { exposed_ports: [], local_forwards: [], active_connections: 0 };
  return invoke<VnetStatus>('vnet_status');
}

export async function vnetExposePort(
  port: number,
  label: string,
  protocol: string = 'http',
): Promise<ExposedPortInfo> {
  return invoke<ExposedPortInfo>('vnet_expose_port', { port, label, protocol });
}

export async function vnetUnexposePort(port: number): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('vnet_unexpose_port', { port });
}

export async function vnetOpenLocalForward(
  localPort: number,
  bindAll: boolean,
  remotePeerId: string,
  remotePort: number,
  protocol: string,
  label: string,
  onEvent: (pkt: Uint8Array) => void,
): Promise<LocalForwardInfo> {
  const ch = new Channel<ArrayBuffer | Uint8Array | number[]>();
  ch.onmessage = (payload) => onEvent(toUint8Array(payload));
  return invoke<LocalForwardInfo>('vnet_open_local_forward', {
    localPort,
    bindAll,
    remotePeerId,
    remotePort,
    protocol,
    label,
    onEvent: ch,
  });
}

export async function vnetClientConfirmOpen(connId: number, peerId?: string): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('vnet_client_confirm_open', { connId, peerId: peerId ?? null });
}

export async function vnetCloseLocalForward(localPort: number): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('vnet_close_local_forward', { localPort });
}

export async function vnetHostDial(
  connId: number,
  targetPort: number,
  peerId: string,
  onEvent: (pkt: Uint8Array) => void,
): Promise<void> {
  const ch = new Channel<ArrayBuffer | Uint8Array | number[]>();
  ch.onmessage = (payload) => onEvent(toUint8Array(payload));
  await invoke('vnet_host_dial', { connId, targetPort, peerId, onEvent: ch });
}

export async function vnetWriteOrdered(
  connId: number,
  seq: number,
  data: Uint8Array,
  peerId?: string,
): Promise<void> {
  await invoke('vnet_write_ordered', {
    connId,
    seq,
    data: Array.from(data),
    peerId: peerId ?? null,
  });
}

export async function vnetCloseConn(
  connId: number,
  finalSeq?: number,
  peerId?: string,
): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('vnet_close_conn', {
    connId,
    finalSeq: finalSeq ?? null,
    peerId: peerId ?? null,
  });
}

// --- Real Windows Virtual Ethernet Adapter (Wintun L3 TUN) ---
export async function vnicGetStatus(): Promise<VirtualNicStatus> {
  if (!isTauriEnv()) {
    return {
      active: false,
      is_admin: false,
      adapter_name: null,
      ip_address: null,
      netmask: '255.255.0.0',
      mtu: 1380,
      tx_packets: 0,
      rx_packets: 0,
      tx_bytes: 0,
      rx_bytes: 0,
      last_error: null,
    };
  }
  return invoke<VirtualNicStatus>('vnic_get_status');
}

export async function vnicRelaunchAsAdmin(): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('vnic_relaunch_as_admin');
}

export async function vnicCreateAdapter(
  networkName: string,
  ipAddress: string,
  onPacket: (ipPacket: Uint8Array) => void,
): Promise<VirtualNicStatus> {
  const ch = new Channel<ArrayBuffer | Uint8Array | number[]>();
  ch.onmessage = (payload) => onPacket(toUint8Array(payload));
  return invoke<VirtualNicStatus>('vnic_create_adapter', {
    networkName,
    ipAddress,
    onPacket: ch,
  });
}

export async function vnicDestroyAdapter(): Promise<VirtualNicStatus> {
  if (!isTauriEnv()) return vnicGetStatus();
  return invoke<VirtualNicStatus>('vnic_destroy_adapter');
}

export async function vnicInjectPacket(packet: Uint8Array): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('vnic_inject_packet', { packet: Array.from(packet) });
}

// --- File Transfer Streaming Disk I/O ---
export async function pickFilesToSend(): Promise<string[]> {
  if (!isTauriEnv()) return [];
  const defaultPath = await systemGetDesktopDir().catch(() => undefined);
  const res = await open({
    multiple: true,
    directory: false,
    defaultPath: defaultPath || undefined,
    title: 'P2P Gönderilecek Dosyaları Seç (Masaüstü)',
  });
  if (!res) return [];
  return Array.isArray(res) ? res : [res];
}

export async function pickDownloadDirectory(): Promise<string | null> {
  if (!isTauriEnv()) return null;
  const defaultPath = await systemGetDesktopDir().catch(() => undefined);
  const res = await open({
    multiple: false,
    directory: true,
    defaultPath: defaultPath || undefined,
    title: 'İndirme Klasörü Seç',
  });
  return typeof res === 'string' ? res : null;
}

export async function filePrepareSend(path: string, chunkSize = 131072): Promise<PreparedSendFile> {
  return invoke<PreparedSendFile>('file_prepare_send', { path, chunkSize });
}

export async function fileReadChunk(transferId: string, chunkIndex: number): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>('file_read_chunk', { transferId, chunkIndex });
  return new Uint8Array(buf);
}

export async function filePrepareReceive(
  transferId: string,
  filename: string,
  expectedSha256: string,
  chunkSize: number,
  destDir?: string,
): Promise<PreparedReceiveFile> {
  return invoke<PreparedReceiveFile>('file_prepare_receive', {
    transferId,
    filename,
    expectedSha256,
    chunkSize,
    destDir: destDir || null,
  });
}

export async function fileWriteChunk(
  transferId: string,
  chunkIndex: number,
  data: Uint8Array,
): Promise<void> {
  await invoke('file_write_chunk', {
    transferId,
    chunkIndex,
    data: Array.from(data),
  });
}

export async function fileFinalizeReceive(transferId: string): Promise<string> {
  return invoke<string>('file_finalize_receive', { transferId });
}

export async function fileCancelTransfer(transferId: string): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('file_cancel_transfer', { transferId });
}

export async function fileRevealInExplorer(path: string): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('file_reveal_in_explorer', { path });
}

export async function filePrepareSendBytes(
  filename: string,
  data: Uint8Array,
  chunkSize = 131072,
): Promise<PreparedSendFile> {
  return invoke<PreparedSendFile>('file_prepare_send_bytes', {
    filename,
    data: Array.from(data),
    chunkSize,
  });
}

export async function fileSaveBytes(path: string, data: Uint8Array): Promise<string> {
  return invoke<string>('file_save_bytes', {
    path,
    data: Array.from(data),
  });
}

export async function pickSaveFilePath(defaultFilename: string): Promise<string | null> {
  if (!isTauriEnv()) return null;
  const desktop = await systemGetDesktopDir().catch(() => '');
  const defaultPath = desktop ? `${desktop}\\${defaultFilename}` : defaultFilename;
  const chosen = await save({
    defaultPath,
    title: 'Dosyayı Kaydet',
  });
  return typeof chosen === 'string' && chosen.trim() ? chosen : null;
}

export async function fileRegisterMediaPath(path: string): Promise<string> {
  if (!isTauriEnv()) return '';
  return invoke<string>('file_register_media_path', { path });
}

export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return;
  if (isTauriEnv()) {
    try {
      await invoke('open_external_url', { url: trimmed });
      return;
    } catch {
      await openShellUrl(trimmed).catch(() => {});
      return;
    }
  }
  window.open(trimmed, '_blank', 'noopener,noreferrer');
}

// --- Overlay & Window ---
export async function overlaySetVisible(visible: boolean): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('overlay_set_visible', { visible });
}

export async function overlaySyncState(snapshot: OverlaySnapshot): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('overlay_sync_state', { snapshot });
}

export async function windowMinimize(): Promise<void> {
  if (isTauriEnv()) await invoke('window_minimize');
}
export async function windowToggleMaximize(): Promise<boolean> {
  if (!isTauriEnv()) return false;
  return invoke<boolean>('window_toggle_maximize');
}
export async function windowClose(): Promise<void> {
  if (isTauriEnv()) await invoke('window_close');
}
export async function windowStartDragging(): Promise<void> {
  if (isTauriEnv()) await invoke('window_start_dragging');
}

export async function subscribeNativeEvents(handlers: {
  onPtt?: (pressed: boolean) => void;
  onWhisper?: (pressed: boolean) => void;
  onHotkeyAction?: (action: string) => void;
  onHotkeyCaptured?: (binding: HotkeyBinding) => void;
  onRdpKillSwitch?: (status: RdpGuardStatus) => void;
  onVnetDiagnostic?: (diag: VnetDiagnostic) => void;
}): Promise<() => void> {
  if (!isTauriEnv()) return () => {};
  const unlisteners: UnlistenFn[] = [];
  if (handlers.onPtt) {
    unlisteners.push(await listen<{ pressed: boolean }>('ptt://state', (e) => handlers.onPtt!(e.payload.pressed)));
  }
  if (handlers.onWhisper) {
    unlisteners.push(await listen<{ pressed: boolean }>('whisper://state', (e) => handlers.onWhisper!(e.payload.pressed)));
  }
  if (handlers.onHotkeyAction) {
    unlisteners.push(await listen<{ action: string }>('hotkey://action', (e) => handlers.onHotkeyAction!(e.payload.action)));
  }
  if (handlers.onHotkeyCaptured) {
    unlisteners.push(await listen<HotkeyBinding>('hotkey://captured', (e) => handlers.onHotkeyCaptured!(e.payload)));
  }
  if (handlers.onRdpKillSwitch) {
    unlisteners.push(await listen<RdpGuardStatus>('rdp://killswitch', (e) => handlers.onRdpKillSwitch!(e.payload)));
  }
  if (handlers.onVnetDiagnostic) {
    unlisteners.push(await listen<VnetDiagnostic>('vnet://diagnostic', (e) => handlers.onVnetDiagnostic!(e.payload)));
  }
  return () => {
    for (const u of unlisteners) u();
  };
}

export async function subscribeWindowFileDrop(handlers: {
  onHover?: (hovering: boolean) => void;
  onDrop?: (paths: string[]) => void;
}): Promise<() => void> {
  if (!isTauriEnv()) return () => {};
  try {
    const unlisten = await getCurrentWebview().onDragDropEvent((event) => {
      const p = event.payload;
      if (p.type === 'enter' || p.type === 'over') {
        handlers.onHover?.(true);
      } else if (p.type === 'leave') {
        handlers.onHover?.(false);
      } else if (p.type === 'drop') {
        handlers.onHover?.(false);
        if (p.paths?.length) {
          handlers.onDrop?.(p.paths);
        }
      }
    });
    return unlisten;
  } catch {
    return () => {};
  }
}
