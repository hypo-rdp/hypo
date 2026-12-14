import { create } from 'zustand';
import {
  type AppSettings,
  type CapturableWindowInfo,
  DEFAULT_SETTINGS,
  type ExposedPortInfo,
  type GpuCodecProbeResult,
  type GpuVideoCodecId,
  type LocalForwardInfo,
  type MonitorInfo,
  type NativeDecoderProbeResult,
  type NativeSlotStats,
  type PreferredVideoCodec,
  type RdpGuardStatus,
  type RdpInputEvent,
  type RdpPermissions,
  type RdpResumeTicket,
  STREAM_TAG_NATIVE_DECODE,
  type ScreenQualityPreset,
  type SignalingStrategy,
  type TotpSetupPayload,
  type TotpStatus,
  type VirtualNicStatus,
  type VnetDiagnostic,
  duckingSetActive,
  ensureLocalStreamSocket,
  fileCancelTransfer,
  filePrepareSend,
  fileRegisterMediaPath,
  isTauriEnv,
  overlaySetVisible,
  overlaySyncState,
  rdpClipboardRead,
  rdpClipboardReadLocal,
  rdpClipboardSeq,
  rdpClipboardWrite,
  rdpClipboardWriteLocal,
  rdpConsumeResumeTicket,
  rdpGpuForceKeyframe,
  rdpGpuProbeCodecs,
  rdpGpuSetActiveStreams,
  rdpGpuStartMonitors,
  rdpGpuStartWindow,
  rdpGpuStop,
  rdpGpuUpdateParams,
  rdpGrantControl,
  rdpInjectInput,
  rdpListMonitors,
  rdpListWindows,
  rdpNativeDestroyAll,
  rdpNativeGetStats,
  rdpNativeProbeDecoders,
  rdpNativeSetLocalPreview,
  rdpRevokeControl,
  rdpSaveResumeTicket,
  rdpUdpProbe,
  rdpUdpStart,
  rdpUdpStats,
  rdpUdpStop,
  sendLocalStreamPacket,
  setLocalStreamKeepAlive,
  setLocalStreamOpenHandler,
  settingsGet,
  settingsPatch,
  settingsReset,
  subscribeNativeEvents,
  totpBeginSetup,
  totpConfirmSetup,
  totpDisable,
  totpGetStatus,
  totpVerifyRemote,
  vnicCreateAdapter,
  vnicDestroyAdapter,
  vnicGetStatus,
  vnicInjectPacket,
  vnicRelaunchAsAdmin,
} from '../bridge/tauri';
import { FileTransferManager, type FileTransferItem } from '../files/fileTransferManager';
import {
  H265StreamDecoder,
  H265StreamEncoder,
  canSendCustomH265,
  getCachedH265Capabilities,
  parseH265Packet,
  probeH265Capabilities,
} from '../media/h265Pipeline';
import {
  LLV_MAX_FRAG_PAYLOAD,
  LowLatencyFrameReassembler,
  LowLatencyVideoPlayer,
  type LowLatencyCodec,
  encodeGpuIpcPacketFromParsed,
  fragmentLowLatencyFrame,
  lowLatencyPlayerRegistry,
  parseRustGpuIpcPacket,
} from '../media/lowLatencyPlayer';
import { systemAudioBridge } from '../media/systemAudioBridge';
import { type AudioDeviceOption, VoicePipeline, voicePipeline } from '../media/voicePipeline';
import {
  type VideoDeviceOption,
  type WebcamFacingMode,
  formatWebcamError,
  getSavedWebcamDeviceId,
  isLikelyMobileDevice,
  saveWebcamDeviceId,
  webcamManager,
} from '../media/webcamManager';
import {
  computeRoomAuthProof,
  generateAuthNonce,
  verifyRoomAuthProof,
} from '../net/roomSecurity';
import {
  type AuthPayload,
  type ChatAttachmentMeta,
  type ChatPayload,
  type ConnectionRoute,
  type NetworkHealthStats,
  type PeerPresence,
  type RdpCtrlPayload,
  type StreamMeta,
  type WhiteboardBgImage,
  type WhiteboardOp,
  type WhiteboardPayload,
  detectBrowserH265Support,
  installH265PreferredHook,
  setPreferredVideoCodec,
  setTargetVideoEncoding,
  trysteroEngine,
} from '../net/trysteroEngine';
import {
  CHAT_AUTO_ACCEPT_LIMIT_BYTES,
  classifyAttachmentKind,
  generateImageThumbDataUrl,
  generateVideoPosterDataUrl,
  guessMimeFromFilename,
} from '../utils/chatMedia';
import { nativeCaptureBridge } from '../rdp/nativeCaptureBridge';
import {
  type AdaptiveStreamTier,
  type LowLatencyRateState,
  computeAdaptivePlayoutTarget,
  computeAdaptiveTier,
  computeInitialStreamProfile,
  getCodecTuningProfile,
  getQualityPreset,
  stepLowLatencyRateControl,
} from '../rdp/rdpController';
import { applyUiPreferencesToDom } from '../utils/uiTheme';
import { getRoomUserColor, getUserColor } from '../utils/userColor';
import { VirtualNetworkManager, computeVirtualIp } from '../vnet/virtualNetworkManager';

export type AdmissionState = 'idle' | 'checking' | 'pending_approval' | 'admitted';

export interface PendingJoinRequest {
  peerId: string;
  nickname: string;
  userColor: string;
  virtualIp: string;
  requestedAt: number;
}

export interface RemoteScreenEntry {
  streamKey: string;
  label: string;
  stream: MediaStream;
  monitorId?: string;
  canvasPlayerKey?: string;
  streamIdx?: number;
}

export interface PeerState {
  id: string;
  nickname: string;
  userColor: string;
  virtualIp: string;
  vnicActive?: boolean;
  muted: boolean;
  deafened: boolean;
  speaking: boolean;
  clutch: boolean;
  sharingSystemAudio: boolean;
  systemAudioLabel?: string;
  sharingScreen: boolean;
  screenMonitorId?: string;
  screenCount: number;
  sharingWebcam?: boolean;
  webcamFacingMode?: WebcamFacingMode;
  watchingPeerId?: string | null;
  exposedPorts: ExposedPortInfo[];
  totpEnabled: boolean;
  volume: number;
  pan: number;
  voiceStream?: MediaStream;
  webcamStream?: MediaStream;
  screenStreams: Record<string, RemoteScreenEntry>;
}

export interface LocalScreenEntry {
  key: string;
  label: string;
  stream: MediaStream | null;
  monitorId?: string;
  canvasPlayerKey?: string;
  width?: number;
  height?: number;
  streamIdx?: number;
}

export interface IncomingRdpRequest {
  peerId: string;
  requesterName: string;
  wantKeyboard: boolean;
  wantMouse: boolean;
  wantClipboard: boolean;
  autoStartScreen?: boolean;
}

export interface IncomingScreenRequest {
  peerId: string;
  requesterName: string;
}

export interface TotpRemoteModalState {
  peerId: string;
  peerName: string;
  mode: 'screen' | 'rdp';
}

export type SettingsTabSection = 'network' | 'security' | 'ui' | 'audio' | 'hotkeys' | 'rdp_files';

export type ActiveTab = 'chat' | 'stage' | 'whiteboard' | 'vnet';

export type ScreenSourceTarget =
  | { kind: 'all' }
  | { kind: 'monitor'; monitorId: string }
  | { kind: 'window'; hwnd: number };

export const fileTransferManager = new FileTransferManager(trysteroEngine);
export const virtualNetworkManager = new VirtualNetworkManager(trysteroEngine);

interface PeerAuthEntry {
  localNonce: string;
  remoteNonce?: string;
  remoteAdmitted?: boolean;
  remoteJoinedAt?: number;
  proofVerified: boolean;
  waitingAckReceived?: boolean;
  retryCount?: number;
  nickname: string;
  userColor: string;
  virtualIp: string;
}

interface AppStoreState {
  settings: AppSettings;
  loaded: boolean;
  connected: boolean;
  admissionState: AdmissionState;
  waitingRoomTotpAvailable: boolean;
  pendingJoinRequests: Record<string, PendingJoinRequest>;
  activeStrategy: SignalingStrategy;
  connectionRoute: ConnectionRoute;
  p2pRetryCount: number;
  p2pRetrying: boolean;
  lastConnectionDiag: string | null;
  roomId: string;
  activeTab: ActiveTab;
  showSettings: boolean;
  settingsSection: SettingsTabSection;
  mobileSidebarOpen: boolean;
  overlayVisible: boolean;

  // Google Authenticator (RFC 6238 TOTP) Unattended Access
  totpStatus: TotpStatus;
  totpSetupPayload: TotpSetupPayload | null;
  totpRemoteModal: TotpRemoteModalState | null;
  totpAuthError: string | null;
  totpBusy: boolean;

  // Audio devices & local voice state
  audioInputs: AudioDeviceOption[];
  audioOutputs: AudioDeviceOption[];
  micReady: boolean;
  micTestEnabled: boolean;
  muted: boolean;
  deafened: boolean;
  clutch: boolean;
  speaking: boolean;
  micLevel: number;
  pttActive: boolean;

  // Webcam / Mobile Video Call state
  videoInputs: VideoDeviceOption[];
  selectedWebcamDeviceId: string | null;
  webcamActive: boolean;
  webcamBusy: boolean;
  webcamFacingMode: WebcamFacingMode;
  localWebcamStream: MediaStream | null;
  hiddenSidebarWebcams: Record<string, boolean>;
  hiddenChatWebcams: Record<string, boolean>;
  chatVideoCallOpen: boolean;
  chatVideoSpotlightId: string | null;

  // Screen & RDP state (100% Native Rust -> WebRTC Auto Best / Viewer-Selectable Codec)
  monitors: MonitorInfo[];
  capturableWindows: CapturableWindowInfo[];
  showSourcePicker: boolean;
  selectedMonitorId: string;
  sharingScreen: boolean;
  localScreens: LocalScreenEntry[];
  broadcasterPreviewEnabled: boolean;
  gpuEncoderActive: boolean;
  gpuCodecProbe: GpuCodecProbeResult;
  nativeDecoderProbe: NativeDecoderProbeResult;
  nativePlayerActive: boolean;
  udpDirectActive: boolean;
  streamViewers: string[];
  totpSessionPeerId: string | null;
  networkStats: NetworkHealthStats;
  adaptiveTier: AdaptiveStreamTier;
  h265Supported: boolean;

  // Viewer Watch Approval, Codec & Quality Selection, Screen Audio Volume & Multi-Screen Zoom
  approvedWatchPeers: Record<string, boolean>;
  dismissedWatchPeers: Record<string, boolean>;
  watchingPeerId: string | null;
  viewerPreferredCodec: PreferredVideoCodec;
  viewerPreferredQualityPreset: ScreenQualityPreset;
  broadcasterActiveQualityPreset: ScreenQualityPreset;
  zoomedScreenTarget: string | null;
  screenAudioVolume: number;
  screenAudioMuted: boolean;

  // RDP Control & Peer Requests
  rdpControllingPeerId: string | null;
  rdpControlPendingFor: string | null;
  screenRequestPendingFor: string | null;
  rdpHostGuard: RdpGuardStatus;
  rdpRemoteUipiBlocked: boolean;
  rdpRemoteUipiWindowTitle: string | null;
  rdpRemoteHostIsAdmin: boolean | null;
  rdpHostReconnectingName: string | null;
  incomingRdpRequest: IncomingRdpRequest | null;
  incomingScreenRequest: IncomingScreenRequest | null;

  // Virtual Network & Custom Port Opener + Real Wintun Virtual Ethernet Card
  selfVirtualIp: string;
  exposedPorts: ExposedPortInfo[];
  localForwards: LocalForwardInfo[];
  activeVnetConns: number;
  vnetDiagnostics: VnetDiagnostic[];
  vnicStatus: VirtualNicStatus;

  // Peers, Chat, Files, Whiteboard
  peers: Record<string, PeerState>;
  chatMessages: ChatPayload[];
  unreadChatCount: number;
  transfers: FileTransferItem[];
  whiteboardOps: WhiteboardOp[];
  whiteboardImage: WhiteboardBgImage | null;
  whiteboardHasActivity: boolean;
  whiteboardLastActor: string | null;
  toast: string | null;

  // Actions
  init: () => Promise<void>;
  setActiveTab: (tab: ActiveTab) => void;
  setShowSettings: (show: boolean, section?: SettingsTabSection) => void;
  setSettingsSection: (section: SettingsTabSection) => void;
  setMobileSidebarOpen: (open: boolean) => void;
  showToast: (msg: string) => void;
  patchSettings: (patch: Partial<AppSettings> | Record<string, unknown>) => Promise<void>;
  resetSettings: () => Promise<void>;

  refreshAudioDevices: () => Promise<void>;
  toggleMicTest: () => Promise<void>;

  refreshVideoDevices: () => Promise<void>;
  setSelectedWebcamDevice: (deviceId: string | null) => Promise<void>;
  startWebcam: (options?: { facingMode?: WebcamFacingMode; deviceId?: string | null }) => Promise<void>;
  stopWebcam: () => void;
  toggleWebcam: () => Promise<void>;
  switchWebcamCamera: () => Promise<void>;
  toggleSidebarWebcamHidden: (id: string) => void;
  setSidebarWebcamHidden: (id: string, hidden: boolean) => void;
  toggleChatWebcamHidden: (id: string) => void;
  showAllHiddenChatWebcams: () => void;
  setChatVideoCallOpen: (open: boolean) => void;
  setChatVideoSpotlightId: (id: string | null) => void;

  joinRoom: (roomId: string, password: string, strategy?: SignalingStrategy) => Promise<void>;
  retryRoomDiscovery: (switchStrategy?: boolean) => Promise<void>;
  leaveRoom: () => Promise<void>;
  approvePendingJoin: (peerId: string) => Promise<void>;
  rejectPendingJoin: (peerId: string) => Promise<void>;
  submitTotpWaitingRoomJoin: (code: string, autoStartRdp?: boolean) => Promise<void>;

  refreshTotpStatus: () => Promise<void>;
  beginTotpSetup: () => Promise<void>;
  cancelTotpSetup: () => void;
  confirmTotpSetup: (code: string) => Promise<boolean>;
  disableTotp: (code?: string) => Promise<void>;
  openTotpRemoteModal: (peerId: string, mode: 'screen' | 'rdp') => void;
  closeTotpRemoteModal: () => void;
  submitTotpRemoteAccess: (peerId: string, code: string, mode: 'screen' | 'rdp') => Promise<void>;

  toggleMute: () => void;
  toggleDeafen: () => void;
  toggleClutch: () => void;
  toggleOverlay: () => Promise<void>;
  setPeerMix: (peerId: string, volume: number, pan: number) => void;

  refreshMonitors: (withThumbnails?: boolean) => Promise<void>;
  refreshWindows: () => Promise<void>;
  setShowSourcePicker: (show: boolean) => void;
  setSelectedMonitorId: (id: string) => void;
  setPreferredCodec: (codec: PreferredVideoCodec) => Promise<void>;
  setViewerCodec: (codec: PreferredVideoCodec) => Promise<void>;
  setViewerQualityPreset: (preset: ScreenQualityPreset) => Promise<void>;
  setQualityPreset: (preset: ScreenQualityPreset) => Promise<void>;
  startAllMonitorsShare: (includeAudio?: boolean) => Promise<void>;
  startSingleMonitorShare: (monitorId: string, includeAudio?: boolean) => Promise<void>;
  startWindowShare: (hwnd: number, includeAudio?: boolean) => Promise<void>;
  switchScreenSource: (target: ScreenSourceTarget, includeAudio?: boolean) => Promise<void>;
  toggleBroadcasterPreview: () => Promise<void>;
  stopOneLocalScreen: (key: string) => void;
  stopAllScreenShares: () => Promise<void>;

  approveWatchPeer: (peerId: string) => void;
  declineWatchPeer: (peerId: string) => void;
  stopWatchingPeer: () => void;
  leaveRdpControl: () => Promise<void>;
  setZoomedScreenTarget: (target: string | null) => void;
  setScreenAudioVolume: (volume: number) => void;
  toggleScreenAudioMute: () => void;

  requestPeerScreenShare: (targetPeerId: string) => Promise<void>;
  respondScreenShareRequest: (choice: 'all' | 'pick' | 'deny') => Promise<void>;
  requestRdpControl: (targetPeerId: string) => Promise<void>;
  approveRdpRequest: (perms: RdpPermissions) => Promise<void>;
  denyRdpRequest: () => Promise<void>;
  revokeRdpControl: (reason?: string) => Promise<void>;

  refreshVnetStatus: () => Promise<void>;
  exposeVnetPort: (port: number, label: string, protocol: string) => Promise<void>;
  unexposeVnetPort: (port: number) => Promise<void>;
  openVnetForward: (
    localPort: number,
    bindAll: boolean,
    remotePeerId: string,
    remotePort: number,
    protocol: string,
    label: string,
  ) => Promise<void>;
  closeVnetForward: (localPort: number) => Promise<void>;
  clearVnetDiagnostics: () => void;

  refreshVnicStatus: () => Promise<void>;
  createVirtualNetwork: (networkName: string) => Promise<void>;
  destroyVirtualNetwork: () => Promise<void>;
  relaunchAsAdminForVnic: () => Promise<void>;

  sendChatMessage: (text: string) => Promise<void>;
  sendChatFilesFromPaths: (paths: string[]) => Promise<void>;
  sendChatBlobAttachment: (
    blob: Blob,
    filename: string,
    options?: {
      text?: string;
      durationSec?: number;
      thumbnailDataUrl?: string;
      mimeType?: string;
    },
  ) => Promise<void>;
  acceptChatAttachment: (messageId: string) => Promise<void>;
  rejectChatAttachment: (messageId: string) => Promise<void>;
  cancelChatAttachment: (messageId: string) => Promise<void>;

  addWhiteboardOp: (op: WhiteboardOp) => Promise<void>;
  undoWhiteboardOp: () => Promise<void>;
  clearWhiteboard: (clearImage?: boolean) => Promise<void>;
  setWhiteboardImage: (image: WhiteboardBgImage | null) => Promise<void>;
  requestWhiteboardSync: () => Promise<void>;
}

let unsubNative: (() => void) | null = null;
let unsubFiles: (() => void) | null = null;
let toastTimer: number | null = null;
let statsInterval: number | null = null;
let clipSyncInterval: number | null = null;
let emptyRoomBootstrapTimer: number | null = null;
let authRetryTimer: number | null = null;
let p2pRetryTimer: number | null = null;
let routePollTimer: number | null = null;
let p2pRelayFailoverAttempted = false;
let selfBootstrapAdmitted = false;

// In-memory cryptographic auth runtime (never serialized to relays)
let activeRoomPassword = '';
let selfJoinedAt = 0;
let pendingLocalMicStream: MediaStream | null = null;
const peerAuthState = new Map<string, PeerAuthEntry>();

// Auto-clipboard echo suppression state
let lastClipSeq = 0;
let lastSyncedClipText = '';
let activeScreenAudioPeerKey: string | null = null;

// HYPO GPU H.265 P2P Pipeline runtime state (legacy WebCodecs fallback)
const h265BroadcasterViewers = new Set<string>();
const h265Encoders = new Map<number, H265StreamEncoder>();
let activeH265RecvPeerId: string | null = null;
const h265Decoders = new Map<
  number,
  { streamKey: string; label: string; monitorId?: string; decoder: H265StreamDecoder }
>();
const webrtcScreenStreamsBackup = new Map<string, Record<string, RemoteScreenEntry>>();

// HYPO Zero-JPEG Direct Rust GPU Pipeline (`hypo-llv` HoL-free transport + direct GPU VideoDecoder canvas)
let webCodecsH264DecSupported = true;
let activeShareTarget: ScreenSourceTarget | null = null;
let activeShareIncludeAudio = true;
let gpuAudioOnlyRunning = false;
let rustGpuRunning = false;
let rustGpuCodec: GpuVideoCodecId = 'h264';
let rustGpuTotalBytesSent = 0;
let rustGpuLastWidth = 1920;
let rustGpuLastHeight = 1080;
let rustGpuFpsStamps: number[] = [];
let rustGpuRateState: LowLatencyRateState | null = null;
let webrtcFallbackActive = false;
const llvBroadcasterViewers = new Map<string, GpuVideoCodecId>();
const webrtcFallbackViewers = new Map<string, PreferredVideoCodec>();
const viewerQualityPrefs = new Map<string, ScreenQualityPreset>();
// Per-viewer active monitor bitmask (0xFFFFFFFF = all monitors; bit `i` = streamIdx `i`).
// When a client zooms onto 1 monitor, unselected monitors pause capture/NVENC (0% GPU, 0 B/s network!).
const viewerActiveStreamMasks = new Map<string, number>();
let lastPushedGpuActiveMask = 0xffffffff;
// Seamless RDP auto-resume across UAC "Yönetici Olarak Başlat" relaunch
let activeHostResumeTicket: RdpResumeTicket | null = null;
const resumeAuthSentPeers = new Set<string>();
let pendingViewerElevationResume: {
  resumeToken: string;
  hostNickname: string;
  expiresAt: number;
  codec: PreferredVideoCodec;
  qualityPreset: ScreenQualityPreset;
  activeStreamIndices: number[] | null;
  zoomedStreamKey: string | null;
} | null = null;
let viewerElevationExpiryTimer: number | null = null;
let startupAutoJoinAttempted = false;
let autoSharePortsInFlight = false;
let activeLlvRecvPeerId: string | null = null;
let activeLlvReassembler: LowLatencyFrameReassembler | null = null;
const llvRemotePlayers = new Map<
  number,
  { streamKey: string; playerKey: string; label: string; monitorId?: string; player: LowLatencyVideoPlayer }
>();
const llvLocalPreviewPlayers = new Map<number, LowLatencyVideoPlayer>();
let nativeRemoteRecvActive = false;
let nativeLocalPreviewActive = false;
let udpDirectViewerPeerId: string | null = null;
let udpSessionStarted = false;
let lastNativePliAt = 0;
let lastNativeSlotStats: NativeSlotStats[] = [];
let lastRustGpuError: string | null = null;
// Serialized, mouse_move-coalescing Host RDP input pump (prevents 120Hz Tauri IPC storms while keeping click/key order exact!)
let rdpInputPumping = false;
let rdpPendingMove: { peerId: string; event: RdpInputEvent } | null = null;
const rdpCriticalInputQueue: Array<{ peerId: string; event: RdpInputEvent }> = [];
let lastReportedHostUipiKey = '';
let lastUnauthorizedRevokeAt = 0;

export const useAppStore = create<AppStoreState>((set, get) => {
  const getEffectiveVirtualIp = (st: AppStoreState): string =>
    st.vnicStatus.active && st.vnicStatus.ip_address ? st.vnicStatus.ip_address : st.selfVirtualIp;

  const pushPresence = (targetPeerId?: string) => {
    const st = get();
    if (!st.connected || st.admissionState !== 'admitted') return;
    const selfColor = getRoomUserColor(trysteroEngine.selfId, [
      trysteroEngine.selfId,
      ...Object.keys(st.peers),
    ]).hex;
    const p: PeerPresence = {
      nickname: st.settings.nickname,
      userColor: selfColor,
      muted: st.muted,
      deafened: st.deafened,
      speaking: st.speaking,
      clutch: st.clutch,
      sharingSystemAudio: false,
      sharingScreen: st.sharingScreen,
      screenMonitorId: st.selectedMonitorId,
      screenCount: st.localScreens.length,
      sharingWebcam: st.webcamActive,
      webcamFacingMode: st.webcamFacingMode,
      watchingPeerId: st.watchingPeerId,
      exposedPorts: st.exposedPorts,
      virtualIp: getEffectiveVirtualIp(st),
      vnicActive: st.vnicStatus.active,
      totpEnabled: st.totpStatus.enabled,
    };
    trysteroEngine.sendPresence(p, targetPeerId).catch(() => {});

    overlaySyncState({
      room_name: st.roomId,
      peers: [
        {
          id: trysteroEngine.selfId,
          nickname: `${st.settings.nickname} (Sen)`,
          speaking: st.speaking,
          muted: st.muted,
          sharing_audio: false,
        },
        ...Object.values(st.peers).map((peer) => ({
          id: peer.id,
          nickname: peer.nickname,
          speaking: peer.speaking,
          muted: peer.muted,
          sharing_audio: peer.sharingSystemAudio,
        })),
      ],
      rdp_active: st.rdpHostGuard.active,
      rdp_controller: st.rdpHostGuard.controller_name,
      clutch_active: st.clutch,
    }).catch(() => {});
  };

  const clearBootstrapTimer = () => {
    if (emptyRoomBootstrapTimer !== null) {
      window.clearTimeout(emptyRoomBootstrapTimer);
      emptyRoomBootstrapTimer = null;
    }
  };

  const clearAuthRetryTimer = () => {
    if (authRetryTimer !== null) {
      window.clearInterval(authRetryTimer);
      authRetryTimer = null;
    }
  };

  const clearP2pRetryTimer = () => {
    if (p2pRetryTimer !== null) {
      window.clearTimeout(p2pRetryTimer);
      p2pRetryTimer = null;
    }
  };

  const clearRoutePollTimer = () => {
    if (routePollTimer !== null) {
      window.clearInterval(routePollTimer);
      routePollTimer = null;
    }
  };

  const clearViewerElevationTimer = () => {
    if (viewerElevationExpiryTimer !== null) {
      window.clearTimeout(viewerElevationExpiryTimer);
      viewerElevationExpiryTimer = null;
    }
  };

  const generateResumeToken = (): string => {
    const bytes = new Uint8Array(24);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  };

  const streamIndicesToMask = (indices?: number[] | null): number => {
    if (!indices || indices.length === 0) return 0xffffffff;
    let mask = 0;
    for (const idx of indices) {
      if (Number.isInteger(idx) && idx >= 0 && idx < 32) {
        mask = (mask | (1 << idx)) >>> 0;
      }
    }
    return mask === 0 ? 0xffffffff : mask;
  };

  const computeEffectiveGpuActiveMask = (): number => {
    const st = get();
    let union = 0;
    if (st.broadcasterPreviewEnabled) {
      if (st.zoomedScreenTarget) {
        const localItem = st.localScreens.find((s) => s.key === st.zoomedScreenTarget);
        if (localItem && typeof localItem.streamIdx === 'number' && localItem.streamIdx >= 0 && localItem.streamIdx < 32) {
          union = (union | (1 << localItem.streamIdx)) >>> 0;
        } else {
          union = 0xffffffff;
        }
      } else {
        union = 0xffffffff;
      }
    }
    for (const vid of llvBroadcasterViewers.keys()) {
      const vm = viewerActiveStreamMasks.get(vid) ?? 0xffffffff;
      union = (union | vm) >>> 0;
    }
    return union === 0 ? 0xffffffff : union;
  };

  const syncGpuActiveStreamMask = (force = false) => {
    const mask = computeEffectiveGpuActiveMask();
    if (force || mask !== lastPushedGpuActiveMask) {
      lastPushedGpuActiveMask = mask;
      if (rustGpuRunning) {
        void rdpGpuSetActiveStreams(mask).catch(() => {});
      }
    }
  };

  const trySendRdpResumeAuth = (peerId: string) => {
    if (!activeHostResumeTicket) return;
    if (Date.now() > activeHostResumeTicket.expires_at_ms) {
      activeHostResumeTicket = null;
      resumeAuthSentPeers.clear();
      return;
    }
    if (resumeAuthSentPeers.has(peerId)) return;
    resumeAuthSentPeers.add(peerId);
    trysteroEngine
      .sendAuth(
        { type: 'rdp_resume_auth', resumeToken: activeHostResumeTicket.resume_token },
        peerId,
      )
      .catch(() => {
        resumeAuthSentPeers.delete(peerId);
      });
  };

  const startRoutePollLoop = () => {
    clearRoutePollTimer();
    const poll = async () => {
      const st = get();
      if (!st.connected) {
        clearRoutePollTimer();
        return;
      }
      if (trysteroEngine.getConnectedPeerIds().length === 0) {
        if (st.connectionRoute !== 'none') set({ connectionRoute: 'none' });
        return;
      }
      const route = await trysteroEngine.detectConnectionRoute().catch(() => 'none' as ConnectionRoute);
      if (get().connected && route !== get().connectionRoute) {
        set({ connectionRoute: route });
      }
    };
    routePollTimer = window.setInterval(() => {
      void poll();
    }, 2500);
  };

  const sendChallengeToPeer = async (peerId: string, existing?: PeerAuthEntry) => {
    await trysteroEngine.ensureSelfId();
    const st = get();
    if (!st.connected && !trysteroEngine.isConnected) return;
    let entry = existing ?? peerAuthState.get(peerId);
    if (!entry) {
      entry = {
        localNonce: generateAuthNonce(),
        proofVerified: false,
        waitingAckReceived: false,
        retryCount: 0,
        nickname: `Eş ${peerId.slice(0, 5)}`,
        userColor: '#22D3EE',
        virtualIp: computeVirtualIp(peerId),
      };
      peerAuthState.set(peerId, entry);
    }
    const selfColor = getRoomUserColor(trysteroEngine.selfId, [
      trysteroEngine.selfId,
      ...Object.keys(st.peers),
    ]).hex;
    await trysteroEngine
      .sendAuth(
        {
          type: 'challenge',
          nonce: entry.localNonce,
          admitted: st.admissionState === 'admitted',
          joinedAt: selfJoinedAt,
          roomAgeMs: Math.max(0, Date.now() - selfJoinedAt),
          nickname: st.settings.nickname,
          userColor: selfColor,
        },
        peerId,
      )
      .catch(() => {});
  };

  const startAuthRetryLoop = () => {
    clearAuthRetryTimer();
    authRetryTimer = window.setInterval(() => {
      const st = get();
      if (!st.connected && !trysteroEngine.isConnected) {
        clearAuthRetryTimer();
        return;
      }
      const connectedPeers = trysteroEngine.getConnectedPeerIds();
      for (const peerId of connectedPeers) {
        const entry = peerAuthState.get(peerId);
        if (!entry) {
          void sendChallengeToPeer(peerId);
          continue;
        }
        if (!entry.proofVerified) {
          const tries = entry.retryCount ?? 0;
          if (tries < 12) {
            entry.retryCount = tries + 1;
            void sendChallengeToPeer(peerId, entry);
          }
          continue;
        }
        if (st.admissionState === 'admitted' && entry.remoteAdmitted) {
          if (!trysteroEngine.isPeerAdmitted(peerId)) {
            trysteroEngine.admitPeer(peerId);
          }
          if (!st.peers[peerId]) {
            pushPresence(peerId);
          }
        } else if (
          st.admissionState === 'pending_approval' &&
          entry.remoteAdmitted &&
          entry.remoteNonce &&
          !entry.waitingAckReceived &&
          (entry.retryCount ?? 0) < 10
        ) {
          entry.retryCount = (entry.retryCount ?? 0) + 1;
          const activeRoomName = st.roomId || trysteroEngine.connectedRoomId;
          const selfColor = getRoomUserColor(trysteroEngine.selfId, [
            trysteroEngine.selfId,
            ...Object.keys(st.peers),
          ]).hex;
          void computeRoomAuthProof({
            roomName: activeRoomName,
            realPassword: activeRoomPassword,
            senderNonce: entry.localNonce,
            verifierNonce: entry.remoteNonce,
            senderPeerId: trysteroEngine.selfId,
            verifierPeerId: peerId,
          })
            .then((proof) =>
              trysteroEngine.sendAuth(
                {
                  type: 'proof',
                  proof,
                  senderNonce: entry.localNonce,
                  verifierNonce: entry.remoteNonce!,
                  admitted: false,
                  joinedAt: selfJoinedAt,
                  roomAgeMs: Math.max(0, Date.now() - selfJoinedAt),
                  nickname: st.settings.nickname,
                  userColor: selfColor,
                  virtualIp: getEffectiveVirtualIp(get()),
                },
                peerId,
              ),
            )
            .catch(() => {});
        } else if (
          activeHostResumeTicket &&
          entry.proofVerified &&
          entry.remoteAdmitted &&
          Date.now() <= activeHostResumeTicket.expires_at_ms
        ) {
          // Retry one-time RDP elevation resume auth in case the first packet arrived before peer proof finished
          trysteroEngine
            .sendAuth(
              { type: 'rdp_resume_auth', resumeToken: activeHostResumeTicket.resume_token },
              peerId,
            )
            .catch(() => {});
        }
      }
    }, 1500);
  };

  const getEffectiveBroadcasterPresetId = (): ScreenQualityPreset => {
    // Viewer (client) quality preference controls the live broadcast profile!
    if (viewerQualityPrefs.size > 0) {
      let chosen: ScreenQualityPreset | null = null;
      for (const p of viewerQualityPrefs.values()) {
        chosen = p;
      }
      if (chosen) return chosen;
    }
    return get().broadcasterActiveQualityPreset || get().settings.rdp.quality_preset || 'smooth';
  };

  const applyLiveBroadcasterQualityPreset = async (
    nextPresetId: ScreenQualityPreset,
    requesterName?: string,
  ) => {
    const stNow = get();
    const nextPreset = getQualityPreset(nextPresetId);
    set({ broadcasterActiveQualityPreset: nextPresetId });
    if (!stNow.sharingScreen) return;

    if (rustGpuRunning) {
      const viewerCount = Math.max(1, llvBroadcasterViewers.size || stNow.streamViewers.length || 1);
      const initProfile = computeInitialStreamProfile({
        rttMs: stNow.networkStats.rttMs || 50,
        availableBitrateKbps: 0,
        packetLossPct: stNow.networkStats.packetLossPct || 0,
        codec: rustGpuCodec,
        viewerCount,
        screenCount: getActiveShareScreenCount(),
        presetId: nextPresetId,
      });
      rustGpuRateState = {
        currentBitrateKbps: initProfile.bitrateKbps,
        targetFps: initProfile.fps,
        targetMaxWidth: initProfile.maxWidth,
        baselineRttMs: rustGpuRateState?.baselineRttMs ?? (stNow.networkStats.rttMs || 50),
        softCeilingKbps: null,
        cleanStreak: 0,
      };
      trysteroEngine.setLowLatencyLinkHints(stNow.networkStats.rttMs || 50, initProfile.bitrateKbps);
      await rdpGpuUpdateParams(initProfile.fps, initProfile.maxWidth, initProfile.bitrateKbps).catch(() => {});
      await rdpGpuForceKeyframe().catch(() => {});
    }
    if (webrtcFallbackActive || h265BroadcasterViewers.size > 0) {
      const nextTier = computeAdaptiveTier(stNow.networkStats, stNow.settings.rdp.default_fps || 60, nextPresetId);
      set({ adaptiveTier: nextTier });
      await trysteroEngine
        .applyAdaptiveVideoEncoding({
          maxBitrateBps: nextTier.maxBitrateBps,
          maxFramerate: nextTier.maxFramerate,
          scaleResolutionDownBy: nextTier.scaleResolutionDownBy,
          rttMs: stNow.networkStats.rttMs,
          presetId: nextPresetId,
        })
        .catch(() => {});
      for (const enc of h265Encoders.values()) {
        enc.updateBitrate(nextTier.maxBitrateBps, nextTier.maxFramerate);
      }
      if (webrtcFallbackActive) {
        const capTuning = computeWebRtcCaptureTuning(
          nextTier.maxFramerate,
          nextPresetId,
          stNow.networkStats.rttMs || 50,
        );
        nativeCaptureBridge.setContentHint(capTuning.contentHint);
        await nativeCaptureBridge
          .updateCaptureParams(capTuning.captureFps, nextTier.captureMaxWidth, 77)
          .catch(() => {});
      }
    }
    if (requesterName) {
      get().showToast(`${requesterName} yayın kalitesini değiştirdi: ${nextPreset.label}`);
    }
  };

  const restoreSavedSharedPorts = async () => {
    if (autoSharePortsInFlight) return;
    const st = get();
    if (!st.connected || st.admissionState !== 'admitted') return;
    if (!st.settings.auto_share_last_ports) return;
    const saved = st.settings.saved_shared_ports ?? [];
    if (saved.length === 0) return;

    autoSharePortsInFlight = true;
    try {
      const existing = new Set(get().exposedPorts.map((p) => p.port));
      const opened: number[] = [];
      for (const sp of saved) {
        if (!sp.port || sp.port < 1 || sp.port > 65535 || existing.has(sp.port)) continue;
        try {
          const proto = sp.protocol === 'http' || sp.protocol === 'https' ? sp.protocol : 'tcp';
          await virtualNetworkManager.exposePort(sp.port, sp.label || `Port ${sp.port}`, proto);
          opened.push(sp.port);
        } catch {
          // ignore individual port failure
        }
      }
      if (opened.length > 0) {
        await get().refreshVnetStatus();
        pushPresence();
        get().showToast(`Kayıtlı portlar otomatik paylaşıldı: ${opened.map((p) => `:${p}`).join(', ')}`);
      }
    } finally {
      autoSharePortsInFlight = false;
    }
  };

  const becomeAdmitted = (fromEmptyBootstrap = false) => {
    clearBootstrapTimer();
    const st = get();
    if (!st.connected) return;
    const alreadyAdmitted = st.admissionState === 'admitted';
    if (!alreadyAdmitted) {
      selfBootstrapAdmitted = fromEmptyBootstrap;
      set({ admissionState: 'admitted' });
    } else if (!fromEmptyBootstrap) {
      selfBootstrapAdmitted = false;
    }
    if (pendingLocalMicStream) {
      trysteroEngine.setVoiceTransmissionActive(
        voicePipeline.isTransmitting(),
        voicePipeline.getActiveAudioTrack(),
      );
      trysteroEngine.publishStream(pendingLocalMicStream, {
        kind: 'voice',
        label: st.settings.nickname,
      });
    }
    // Admit all peers whose proof we verified AND who are already admitted members
    for (const [pid, entry] of peerAuthState.entries()) {
      if (entry.proofVerified && entry.remoteAdmitted) {
        trysteroEngine.admitPeer(pid);
      }
    }
    pushPresence();
    // Ask room peers for latest whiteboard state if any
    trysteroEngine.sendWhiteboard({ type: 'sync_request' }).catch(() => {});
    // Auto-share persisted ports ONLY once actually admitted into the room (never while pending approval!)
    if (
      !alreadyAdmitted &&
      st.settings.auto_share_last_ports &&
      (st.settings.saved_shared_ports?.length ?? 0) > 0
    ) {
      void restoreSavedSharedPorts();
    }
  };

  const syncWatchedScreenAudio = (peerId: string | null) => {
    if (activeScreenAudioPeerKey) {
      voicePipeline.detachRemoteStream(activeScreenAudioPeerKey);
      activeScreenAudioPeerKey = null;
    }
    if (!peerId) return;
    const st = get();
    if (!st.approvedWatchPeers[peerId]) return;
    const peer = st.peers[peerId];
    if (!peer) return;

    const audioTracks: MediaStreamTrack[] = [];
    const seenTrackIds = new Set<string>();
    const collectFrom = (entries: Record<string, RemoteScreenEntry> | undefined) => {
      if (!entries) return;
      for (const entry of Object.values(entries)) {
        for (const track of entry.stream.getAudioTracks()) {
          if (!seenTrackIds.has(track.id)) {
            seenTrackIds.add(track.id);
            audioTracks.push(track);
          }
        }
      }
    };
    collectFrom(peer.screenStreams);
    collectFrom(webrtcScreenStreamsBackup.get(peerId));
    if (audioTracks.length === 0) return;

    const audioOnly = new MediaStream(audioTracks);
    const key = `screen:${peerId}`;
    activeScreenAudioPeerKey = key;
    const effectiveVol = st.screenAudioMuted ? 0 : st.screenAudioVolume;
    voicePipeline.attachRemoteStream(key, audioOnly, effectiveVol, 0);
  };

  const stopAllH265Encoders = () => {
    nativeCaptureBridge.setFrameTap(null);
    for (const enc of h265Encoders.values()) {
      enc.close();
    }
    h265Encoders.clear();
    h265BroadcasterViewers.clear();
  };

  const stopAllH265Decoders = (restoreWebrtcForPeerId?: string | null) => {
    const prevPeer = activeH265RecvPeerId;
    activeH265RecvPeerId = null;
    for (const entry of h265Decoders.values()) {
      entry.decoder.close();
    }
    h265Decoders.clear();
    const targetRestore = restoreWebrtcForPeerId ?? prevPeer;
    if (targetRestore) {
      const backup = webrtcScreenStreamsBackup.get(targetRestore);
      if (backup) {
        set((s) => {
          const peer = s.peers[targetRestore];
          if (!peer) return s;
          return {
            peers: {
              ...s.peers,
              [targetRestore]: {
                ...peer,
                screenStreams: { ...backup },
                screenCount: Object.keys(backup).length,
              },
            },
          };
        });
      }
    }
  };

  const buildLocalH265StreamList = () => {
    const nativeInfos = nativeCaptureBridge.getActiveStreamInfos();
    if (nativeInfos.length > 0) {
      return nativeInfos.map((info) => ({
        streamIdx: info.stream_idx,
        streamKey: `rdp_screen:${info.source_id}`,
        label: info.label,
        monitorId: info.source_id,
        width: info.width || 1920,
        height: info.height || 1080,
      }));
    }
    return get().localScreens.map((s, idx) => ({
      streamIdx: idx,
      streamKey: s.key,
      label: s.label,
      monitorId: s.monitorId,
      width: 1920,
      height: 1080,
    }));
  };

  const ensureH265EncoderTap = () => {
    if (h265BroadcasterViewers.size === 0) {
      stopAllH265Encoders();
      return;
    }
    const preset = getQualityPreset(get().settings.rdp.quality_preset || 'smooth');
    nativeCaptureBridge.setFrameTap((streamIdx, frame) => {
      if (h265BroadcasterViewers.size === 0) {
        frame.close();
        return;
      }
      let enc = h265Encoders.get(streamIdx);
      if (!enc) {
        enc = new H265StreamEncoder(
          streamIdx,
          (pkt) => {
            const targets = Array.from(h265BroadcasterViewers);
            if (targets.length > 0) {
              trysteroEngine.sendH265Packet(pkt, targets).catch(() => {});
            }
          },
          {
            bitrateBps: Math.round(preset.maxBitrateBps * 0.5),
            framerate: preset.fps,
          },
        );
        h265Encoders.set(streamIdx, enc);
      }
      enc.encodeFrame(frame);
    });
    for (const enc of h265Encoders.values()) {
      enc.requestKeyFrame();
    }
    nativeCaptureBridge.emitCachedFramesToTap();
  };

  const enableCustomH265ForPeer = (peerId: string) => {
    // Keep WebRTC stream registered for system audio, then immediately silence its video sender (0 duplicate H.264!)
    trysteroEngine.publishScreenStreamsToPeer(peerId, 'h264');
    trysteroEngine.pauseScreenVideoForPeer(peerId);
    window.setTimeout(() => {
      if (h265BroadcasterViewers.has(peerId)) {
        trysteroEngine.pauseScreenVideoForPeer(peerId);
      }
    }, 220);

    h265BroadcasterViewers.add(peerId);
    const streams = buildLocalH265StreamList();
    trysteroEngine
      .sendRdpCtrl({ type: 'h265_mode', active: true, streams }, peerId)
      .catch(() => {});
    ensureH265EncoderTap();
    // Follow-up keyframe after viewer worker finishes spinning up
    window.setTimeout(() => {
      if (h265BroadcasterViewers.has(peerId)) {
        for (const enc of h265Encoders.values()) enc.requestKeyFrame();
        nativeCaptureBridge.emitCachedFramesToTap();
      }
    }, 450);
  };

  const disableCustomH265ForPeer = async (
    peerId: string,
    resumeWebRtcCodec?: PreferredVideoCodec,
  ) => {
    const wasH265 = h265BroadcasterViewers.delete(peerId);
    if (h265BroadcasterViewers.size === 0) {
      stopAllH265Encoders();
    }
    if (wasH265) {
      await trysteroEngine
        .sendRdpCtrl({ type: 'h265_mode', active: false, streams: [] }, peerId)
        .catch(() => {});
    }
    if (resumeWebRtcCodec) {
      await trysteroEngine.resumeScreenVideoForPeer(peerId);
      await trysteroEngine.renegotiateVideoCodecForPeer(peerId, resumeWebRtcCodec);
    }
  };

  const recordRustGpuFrameFps = () => {
    const now = performance.now();
    rustGpuFpsStamps.push(now);
    const cutoff = now - 1100;
    while (rustGpuFpsStamps.length > 0 && rustGpuFpsStamps[0] < cutoff) {
      rustGpuFpsStamps.shift();
    }
  };

  const getRustGpuFps = (): number => {
    const cutoff = performance.now() - 1100;
    while (rustGpuFpsStamps.length > 0 && rustGpuFpsStamps[0] < cutoff) {
      rustGpuFpsStamps.shift();
    }
    return rustGpuFpsStamps.length;
  };

  const buildLocalLlvStreamList = () =>
    get().localScreens.map((s, idx) => ({
      streamIdx: s.streamIdx ?? idx,
      streamKey: s.key,
      label: s.label,
      monitorId: s.monitorId,
      width: s.width || rustGpuLastWidth || 1920,
      height: s.height || rustGpuLastHeight || 1080,
    }));

  const canUseNativeDecoderFor = (codec: LowLatencyCodec): boolean => {
    const st = get();
    // Default OFF: WebCodecs GPU VideoDecoder + WebGL2 (DirectComposition) avoids Win32 child HWND
    // NVIDIA GeForce Experience / NVIDIA App Overlay hooks and cross-process WebView2 input lockups!
    if (!st.settings.rdp.use_native_d3d11_presenter) return false;
    const p = st.nativeDecoderProbe;
    return isTauriEnv() && (codec === 'h265' ? p.h265_native_dec : p.h264_native_dec);
  };

  const stopLocalPreviewPlayers = () => {
    for (const p of llvLocalPreviewPlayers.values()) {
      p.close();
    }
    llvLocalPreviewPlayers.clear();
    lowLatencyPlayerRegistry.clearByPrefix('local:');
    if (nativeLocalPreviewActive) {
      nativeLocalPreviewActive = false;
      void rdpNativeSetLocalPreview(false).catch(() => {});
      if (!nativeRemoteRecvActive) {
        void rdpNativeDestroyAll().catch(() => {});
        lastNativeSlotStats = [];
        set({ nativePlayerActive: false });
      }
    }
  };

  const stopRustGpuEncoderOnly = async () => {
    if (rustGpuRunning) {
      rustGpuRunning = false;
      await rdpGpuStop().catch(() => {});
    }
    if (udpSessionStarted && !nativeRemoteRecvActive) {
      udpSessionStarted = false;
      udpDirectViewerPeerId = null;
      await rdpUdpStop().catch(() => {});
      set({ udpDirectActive: false });
    }
    rustGpuFpsStamps = [];
    rustGpuRateState = null;
    stopLocalPreviewPlayers();
    set({ gpuEncoderActive: false });
  };

  const stopAllLlvRemotePlayers = (restoreWebrtcForPeerId?: string | null) => {
    const prevPeer = activeLlvRecvPeerId;
    activeLlvRecvPeerId = null;
    activeLlvReassembler?.reset();
    activeLlvReassembler = null;
    for (const entry of llvRemotePlayers.values()) {
      lowLatencyPlayerRegistry.delete(entry.playerKey);
    }
    llvRemotePlayers.clear();
    if (nativeRemoteRecvActive) {
      nativeRemoteRecvActive = false;
      setLocalStreamKeepAlive(false);
      lastNativeSlotStats = [];
      if (!nativeLocalPreviewActive) {
        void rdpNativeDestroyAll().catch(() => {});
        set({ nativePlayerActive: false });
      }
    }
    if (udpSessionStarted && !rustGpuRunning) {
      udpSessionStarted = false;
      void rdpUdpStop().catch(() => {});
      set({ udpDirectActive: false });
    }
    const targetRestore = restoreWebrtcForPeerId ?? prevPeer;
    if (targetRestore) {
      const backup = webrtcScreenStreamsBackup.get(targetRestore);
      if (backup) {
        const videoOnly: Record<string, RemoteScreenEntry> = {};
        for (const [k, v] of Object.entries(backup)) {
          if (v.stream.getVideoTracks().length > 0) {
            videoOnly[k] = v;
          }
        }
        set((s) => {
          const peer = s.peers[targetRestore];
          if (!peer) return s;
          return {
            peers: {
              ...s.peers,
              [targetRestore]: {
                ...peer,
                screenStreams: videoOnly,
                screenCount: Object.keys(videoOnly).length,
              },
            },
          };
        });
      }
    }
  };

  const handleRustGpuIpcPacket = (rawPacket: Uint8Array) => {
    if (!rustGpuRunning) return;
    const frame = parseRustGpuIpcPacket(rawPacket);
    if (!frame) return;

    if (frame.width > 0 && frame.height > 0) {
      rustGpuLastWidth = frame.width;
      rustGpuLastHeight = frame.height;
    }
    recordRustGpuFrameFps();

    // Feed local broadcaster preview ONLY if broadcaster explicitly enabled it (prevents Hall-of-Mirrors VFR loop!)
    // When Native D3D11 local preview is active, Rust already fed `NativePlayerState` directly in RAM (0.00ms IPC!).
    if (get().broadcasterPreviewEnabled && !nativeLocalPreviewActive) {
      let localPlayer = llvLocalPreviewPlayers.get(frame.streamIdx);
      if (!localPlayer) {
        const key = `local:${frame.streamIdx}`;
        localPlayer = new LowLatencyVideoPlayer(
          frame.streamIdx,
          frame.codec,
          (sIdx) => {
            rdpGpuForceKeyframe(sIdx).catch(() => {});
          },
          {
            initialWidth: frame.width,
            initialHeight: frame.height,
            targetBufferMs: 0,
          },
        );
        llvLocalPreviewPlayers.set(frame.streamIdx, localPlayer);
        lowLatencyPlayerRegistry.set(key, localPlayer);
      }
      localPlayer.decodeFrame(frame);
    }

    const stNow = get();
    const skipUdpPeer = stNow.udpDirectActive ? udpDirectViewerPeerId : null;
    const streamBit = frame.streamIdx < 32 ? (1 << frame.streamIdx) >>> 0 : 0xffffffff;
    const targets = Array.from(llvBroadcasterViewers.keys()).filter((id) => {
      if (id === skipUdpPeer) return false;
      const vMask = viewerActiveStreamMasks.get(id) ?? 0xffffffff;
      return ((vMask & streamBit) >>> 0) !== 0;
    });
    if (targets.length === 0) return;

    // Congestion-aware Zero-RTT Balanced XOR-FEC:
    // - ALWAYS protect Keyframes (IDRs) for instant lossless recovery.
    // - Protect multi-fragment motion P-frames on Wi-Fi/WAN (>=10ms RTT or loss) ONLY when SCTP send buffer
    //   is healthy (<90KB), so we rescue Wi-Fi drops at 0ms WITHOUT piling +33% parity onto a congested queue!
    const maxQueuedNow = trysteroEngine.getMaxLowLatencyBufferedBytes(targets);
    const enableFec =
      frame.isKeyFrame ||
      (maxQueuedNow < 90_000 &&
        (stNow.networkStats.rttMs >= 10 || stNow.networkStats.packetLossPct >= 0.1));
    const frags = fragmentLowLatencyFrame(frame, LLV_MAX_FRAG_PAYLOAD, enableFec);
    const { bytesSentTotal, needKeyframeNow } = trysteroEngine.sendLowLatencyFragments(
      frags,
      targets,
      frame.isKeyFrame,
    );
    rustGpuTotalBytesSent += bytesSentTotal;
    if (needKeyframeNow) {
      // Recover IMMEDIATELY on buffer drain instead of waiting up to 1000ms for statsInterval!
      rdpGpuForceKeyframe(frame.streamIdx).catch(() => {});
    }
  };

  const getActiveShareScreenCount = (): number => {
    const st = get();
    const total =
      activeShareTarget?.kind === 'all'
        ? Math.max(1, st.monitors.length || st.localScreens.length || 1)
        : Math.max(1, st.localScreens.length || 1);
    if (total > 1 && rustGpuRunning && (llvBroadcasterViewers.size > 0 || st.broadcasterPreviewEnabled)) {
      const mask = computeEffectiveGpuActiveMask();
      let activeCount = 0;
      for (let i = 0; i < Math.min(total, 32); i++) {
        if (((mask >>> i) & 1) !== 0) activeCount += 1;
      }
      return Math.max(1, activeCount);
    }
    return total;
  };

  const computeWebRtcCaptureTuning = (
    baseFps: number,
    presetId: ScreenQualityPreset,
    rttMs = 50,
  ): { captureFps: number; contentHint: 'detail' | 'motion' } => {
    const screenCount = getActiveShareScreenCount();
    const defaultProfile = getCodecTuningProfile('auto', screenCount, rttMs, presetId);
    if (webrtcFallbackViewers.size === 0) {
      return {
        captureFps: Math.min(baseFps, defaultProfile.maxFpsCap),
        contentHint: defaultProfile.contentHint,
      };
    }
    let maxNeededFps = 15;
    let wantDetail = presetId === 'text_15' || presetId === 'sharp' || presetId === 'eco';
    for (const codec of webrtcFallbackViewers.values()) {
      const p = getCodecTuningProfile(codec, screenCount, rttMs, presetId);
      maxNeededFps = Math.max(maxNeededFps, Math.min(baseFps, p.maxFpsCap));
      if (p.contentHint === 'detail') wantDetail = true;
    }
    return {
      captureFps: Math.max(15, Math.min(baseFps, maxNeededFps)),
      contentHint: wantDetail ? 'detail' : 'motion',
    };
  };

  const ensureRustGpuEncoderRunning = async (
    desiredCodec: GpuVideoCodecId,
    initialProfile?: { bitrateKbps: number; fps: number; maxWidth: number; baselineRttMs?: number },
  ): Promise<boolean> => {
    const st = get();
    if (!isTauriEnv() || !activeShareTarget) return false;
    const probe = st.gpuCodecProbe;
    const effectiveCodec: GpuVideoCodecId =
      desiredCodec === 'h265' && probe.h265_hw ? 'h265' : probe.h264_hw ? 'h264' : 'h265';
    if (effectiveCodec === 'h264' && !probe.h264_hw) return false;
    if (effectiveCodec === 'h265' && !probe.h265_hw) return false;

    const preset = getQualityPreset(getEffectiveBroadcasterPresetId());
    const screenCount = getActiveShareScreenCount();
    // For local-only preview (0 remote viewers), lift total budget cleanly (keeping best_motion inside 4-5 Mbps).
    const defaultStartKbps =
      llvBroadcasterViewers.size === 0
        ? preset.id === 'gaming'
          ? effectiveCodec === 'h265'
            ? 12_000
            : 14_000
          : preset.id === 'best_motion'
            ? effectiveCodec === 'h265'
              ? 4800
              : 5000
            : preset.id === 'text_15'
              ? effectiveCodec === 'h265'
                ? 3600
                : 4200
              : Math.min(
                  Math.round(8000 * Math.sqrt(screenCount)),
                  Math.round((preset.maxBitrateBps / 1000) * Math.sqrt(screenCount)),
                )
        : preset.id === 'gaming'
          ? effectiveCodec === 'h265'
            ? 8000
            : 9500
          : preset.id === 'best_motion'
            ? effectiveCodec === 'h265'
              ? 4500
              : 4700
            : preset.id === 'text_15'
              ? effectiveCodec === 'h265'
                ? 3200
                : 3600
              : effectiveCodec === 'h265'
                ? Math.round(2900 * (screenCount >= 2 ? 1.12 : 1.0))
                : Math.round(2400 * (screenCount >= 2 ? 1.12 : 1.0));
    const startBitrateKbps = initialProfile?.bitrateKbps ?? defaultStartKbps;
    const startFps = initialProfile?.fps ?? preset.fps;
    const startMaxWidth = initialProfile?.maxWidth ?? preset.maxWidth;

    if (rustGpuRunning && rustGpuCodec === effectiveCodec) {
      if (initialProfile) {
        rustGpuRateState = {
          currentBitrateKbps: startBitrateKbps,
          targetFps: startFps,
          targetMaxWidth: startMaxWidth,
          baselineRttMs: initialProfile.baselineRttMs ?? rustGpuRateState?.baselineRttMs ?? 50,
          softCeilingKbps: null,
          cleanStreak: 0,
        };
        await rdpGpuUpdateParams(startFps, startMaxWidth, startBitrateKbps).catch(() => {});
      }
      await rdpGpuForceKeyframe().catch(() => {});
      return true;
    }

    await stopRustGpuEncoderOnly();
    rustGpuCodec = effectiveCodec;
    rustGpuRunning = true;
    // Sync local native D3D11 preview state with the newly chosen codec (e.g., if remote viewer switched H.264 <-> H.265!)
    if (get().broadcasterPreviewEnabled && canUseNativeDecoderFor(effectiveCodec)) {
      nativeLocalPreviewActive = true;
      await rdpNativeSetLocalPreview(true).catch(() => {});
      set({ nativePlayerActive: true });
    } else {
      nativeLocalPreviewActive = false;
      await rdpNativeSetLocalPreview(false).catch(() => {});
      if (!nativeRemoteRecvActive) {
        await rdpNativeDestroyAll().catch(() => {});
        set({ nativePlayerActive: false });
      }
    }
    rustGpuRateState = {
      currentBitrateKbps: startBitrateKbps,
      targetFps: startFps,
      targetMaxWidth: startMaxWidth,
      baselineRttMs: initialProfile?.baselineRttMs ?? 50,
      softCeilingKbps: null,
      cleanStreak: 0,
    };

    try {
      const infos =
        activeShareTarget.kind === 'all'
          ? await rdpGpuStartMonitors(
              ['all'],
              effectiveCodec,
              startFps,
              startMaxWidth,
              startBitrateKbps,
              handleRustGpuIpcPacket,
            )
          : activeShareTarget.kind === 'monitor'
            ? await rdpGpuStartMonitors(
                [activeShareTarget.monitorId],
                effectiveCodec,
                startFps,
                startMaxWidth,
                startBitrateKbps,
                handleRustGpuIpcPacket,
              )
            : [
                await rdpGpuStartWindow(
                  activeShareTarget.hwnd,
                  effectiveCodec,
                  startFps,
                  startMaxWidth,
                  startBitrateKbps,
                  handleRustGpuIpcPacket,
                ),
              ];

      if (infos.length > 0) {
        rustGpuLastWidth = infos[0].width || 1920;
        rustGpuLastHeight = infos[0].height || 1080;
        lastPushedGpuActiveMask = 0xffffffff;
        set({
          gpuEncoderActive: true,
          localScreens: infos.map((info) => ({
            key: `rdp_screen:${info.source_id}`,
            streamIdx: info.stream_idx,
            label: info.label,
            monitorId: info.source_id,
            width: info.width,
            height: info.height,
            stream: null,
            canvasPlayerKey: `local:${info.stream_idx}`,
          })),
        });
        syncGpuActiveStreamMask(true);
      }
      return true;
    } catch (err) {
      lastRustGpuError = err instanceof Error ? err.message : String(err);
      console.warn('[HYPO-GPU] Rust donanımsal kodlayıcı başlatılamadı, WebRTC yedek yoluna geçiliyor:', err);
      rustGpuRunning = false;
      rustGpuRateState = null;
      set({ gpuEncoderActive: false });
      return false;
    }
  };

  const ensureWebRtcFallbackRunning = async (): Promise<boolean> => {
    if (webrtcFallbackActive || !activeShareTarget) return webrtcFallbackActive;
    const st = get();
    const presetId = st.settings.rdp.quality_preset || 'smooth';
    const preset = getQualityPreset(presetId);
    const capTuning = computeWebRtcCaptureTuning(preset.fps, presetId, st.networkStats.rttMs || 50);
    try {
      // Preserve standalone `rdp_screen:audio` when GPU LLV viewers are still active (avoid cutting their audio!);
      // only hand WASAPI ownership to nativeCaptureBridge when no GPU LLV encoder is running.
      let fallbackIncludeAudio = activeShareIncludeAudio;
      if (gpuAudioOnlyRunning) {
        if (rustGpuRunning || llvBroadcasterViewers.size > 0) {
          fallbackIncludeAudio = false;
        } else {
          trysteroEngine.unpublishStream('rdp_screen:audio');
          await systemAudioBridge.stop().catch(() => {});
          gpuAudioOnlyRunning = false;
        }
      }
      const captured =
        activeShareTarget.kind === 'all'
          ? await nativeCaptureBridge.startMonitors({
              monitorIds: ['all'],
              fps: capTuning.captureFps,
              maxWidth: preset.maxWidth,
              quality: 77,
              includeAudio: fallbackIncludeAudio,
              contentHint: capTuning.contentHint,
            })
          : activeShareTarget.kind === 'monitor'
            ? await nativeCaptureBridge.startMonitors({
                monitorIds: [activeShareTarget.monitorId],
                fps: capTuning.captureFps,
                maxWidth: preset.maxWidth,
                quality: 77,
                includeAudio: fallbackIncludeAudio,
                contentHint: capTuning.contentHint,
              })
            : [
                await nativeCaptureBridge.startWindow({
                  hwnd: activeShareTarget.hwnd,
                  fps: capTuning.captureFps,
                  maxWidth: preset.maxWidth,
                  quality: 77,
                  includeAudio: fallbackIncludeAudio,
                  contentHint: capTuning.contentHint,
                }),
              ];

      for (const c of captured) {
        const key = `rdp_screen:${c.sourceId}`;
        trysteroEngine.publishStream(
          c.stream,
          {
            kind: 'rdp_screen',
            streamKey: key,
            label: c.label,
            monitorId: c.sourceId,
            width: c.width,
            height: c.height,
            hasAudio: c.stream.getAudioTracks().length > 0,
          },
          [],
          { demandDriven: true },
        );
      }
      webrtcFallbackActive = true;
      if (!rustGpuRunning) {
        set({
          localScreens: captured.map((c) => ({
            key: `rdp_screen:${c.sourceId}`,
            streamIdx: c.streamIdx,
            label: c.label,
            monitorId: c.sourceId,
            width: c.width,
            height: c.height,
            stream: c.stream,
          })),
        });
      }
      return true;
    } catch {
      return false;
    }
  };

  const subscribeViewerToLocalStream = async (
    peerId: string,
    codec: PreferredVideoCodec,
    viewerCaps?: {
      supportsNativeH265?: boolean;
      supportsWebCodecsH265Dec?: boolean;
      supportsWebCodecsH264Dec?: boolean;
    },
  ) => {
    const st = get();
    if (!st.sharingScreen) return;
    const probe = st.gpuCodecProbe;
    const canUseRustGpu = isTauriEnv() && Boolean(activeShareTarget) && (probe.h264_hw || probe.h265_hw);

    let chosenGpuCodec: GpuVideoCodecId | null = null;
    if (canUseRustGpu) {
      if (codec === 'h265' && probe.h265_hw) {
        chosenGpuCodec = 'h265';
      } else if (codec === 'h264' && probe.h264_hw && viewerCaps?.supportsWebCodecsH264Dec !== false) {
        chosenGpuCodec = 'h264';
      } else if (codec === 'auto') {
        // Multi-viewer stability: if Rust GPU encoder is already running for other viewers,
        // keep the active codec whenever the new viewer can decode it (avoids disrupting existing viewers!)
        if (
          rustGpuRunning &&
          llvBroadcasterViewers.size > 0 &&
          ((rustGpuCodec === 'h264' && viewerCaps?.supportsWebCodecsH264Dec !== false) ||
            (rustGpuCodec === 'h265' && Boolean(viewerCaps?.supportsWebCodecsH265Dec)))
        ) {
          chosenGpuCodec = rustGpuCodec;
        } else if (probe.h265_hw && viewerCaps?.supportsWebCodecsH265Dec) {
          chosenGpuCodec = 'h265';
        } else if (probe.h264_hw && viewerCaps?.supportsWebCodecsH264Dec !== false) {
          chosenGpuCodec = 'h264';
        }
      }
    }

    if (chosenGpuCodec) {
      // Remove from legacy paths first (zero duplicate traffic!)
      webrtcFallbackViewers.delete(peerId);
      await disableCustomH265ForPeer(peerId);

      // Pre-start ping + loss probe (ignore WebRTC RTP availableOutgoingBitrate because hypo-llv runs over SCTP!)
      const link = await trysteroEngine.probePeerLinkStats(peerId);
      const nextViewerCount = Math.max(1, get().streamViewers.length);
      const initProfile = computeInitialStreamProfile({
        rttMs: link.rttMs || 50,
        availableBitrateKbps: 0,
        packetLossPct: link.packetLossPct,
        codec: chosenGpuCodec,
        viewerCount: nextViewerCount,
        screenCount: getActiveShareScreenCount(),
        presetId: getEffectiveBroadcasterPresetId(),
      });
      trysteroEngine.setLowLatencyLinkHints(link.rttMs || 50, initProfile.bitrateKbps);

      trysteroEngine.ensureLowLatencyChannel(peerId);
      // Publish audio-only screen stream (if active) while silencing any WebRTC video sender
      trysteroEngine.publishScreenStreamsToPeer(peerId, 'h264');
      trysteroEngine.pauseScreenVideoForPeer(peerId);

      const started = await ensureRustGpuEncoderRunning(chosenGpuCodec, {
        ...initProfile,
        baselineRttMs: link.rttMs || 50,
      });

      if (started) {
        llvBroadcasterViewers.set(peerId, chosenGpuCodec);
        syncGpuActiveStreamMask(true);
        const streams = buildLocalLlvStreamList();
        // Notify this viewer (and any other LLV viewers if codec switched between H.264/H.265)
        for (const vid of llvBroadcasterViewers.keys()) {
          trysteroEngine
            .sendRdpCtrl({ type: 'llv_mode', active: true, codec: rustGpuCodec, streams }, vid)
            .catch(() => {});
        }
        // Attempt direct encrypted Rust-to-Rust ChaCha20-Poly1305 + XOR-FEC UDP fast lane for 1:1 desktop peer!
        if (isTauriEnv() && llvBroadcasterViewers.size === 1) {
          rdpUdpStart()
            .then((offer) => {
              udpSessionStarted = true;
              udpDirectViewerPeerId = peerId;
              trysteroEngine
                .sendRdpCtrl(
                  {
                    type: 'udp_media_offer',
                    port: offer.port,
                    candidates: offer.candidates,
                    keyHex: offer.key_hex,
                    sessionId: offer.session_id,
                  },
                  peerId,
                )
                .catch(() => {});
            })
            .catch(() => {});
        } else if (udpSessionStarted) {
          udpSessionStarted = false;
          udpDirectViewerPeerId = null;
          void rdpUdpStop().catch(() => {});
          set({ udpDirectActive: false });
        }
        await rdpGpuForceKeyframe().catch(() => {});
        window.setTimeout(() => {
          if (llvBroadcasterViewers.has(peerId)) {
            rdpGpuForceKeyframe().catch(() => {});
          }
        }, 350);
        return;
      }
    }

    // Fallback path: Viewer chose VP9 / AV1 / VP8 or GPU MFT unavailable -> run WebRTC RTP (or legacy WebCodecs H.265)
    const wasLlv = llvBroadcasterViewers.delete(peerId);
    if (wasLlv) {
      await trysteroEngine
        .sendRdpCtrl({ type: 'llv_mode', active: false, codec: 'h264', streams: [] }, peerId)
        .catch(() => {});
      if (llvBroadcasterViewers.size === 0 && !get().broadcasterPreviewEnabled) {
        await stopRustGpuEncoderOnly();
      }
    }

    const caps = getCachedH265Capabilities();
    const bothNativeH265 = caps.nativeWebRtcSend && Boolean(viewerCaps?.supportsNativeH265);
    const wantLegacyCustomH265 =
      !bothNativeH265 &&
      canSendCustomH265() &&
      (codec === 'h265' || (codec === 'auto' && Boolean(viewerCaps?.supportsWebCodecsH265Dec)));

    if (wantLegacyCustomH265) {
      webrtcFallbackViewers.delete(peerId);
      await ensureWebRtcFallbackRunning();
      enableCustomH265ForPeer(peerId);
    } else {
      webrtcFallbackViewers.set(peerId, codec);
      await ensureWebRtcFallbackRunning();
      const presetId = st.settings.rdp.quality_preset || 'smooth';
      const preset = getQualityPreset(presetId);
      const capTuning = computeWebRtcCaptureTuning(preset.fps, presetId, st.networkStats.rttMs || 50);
      nativeCaptureBridge.setContentHint(capTuning.contentHint);
      await nativeCaptureBridge.updateCaptureParams(capTuning.captureFps, preset.maxWidth, 77);
      await disableCustomH265ForPeer(peerId);
      trysteroEngine.publishScreenStreamsToPeer(peerId, codec);
      await trysteroEngine.resumeScreenVideoForPeer(peerId);
      await trysteroEngine.renegotiateVideoCodecForPeer(peerId, codec);
    }
  };

  const unsubscribeViewerFromLocalStream = async (peerId: string) => {
    const wasLlv = llvBroadcasterViewers.delete(peerId);
    viewerActiveStreamMasks.delete(peerId);
    webrtcFallbackViewers.delete(peerId);
    if (wasLlv) {
      await trysteroEngine
        .sendRdpCtrl({ type: 'llv_mode', active: false, codec: 'h264', streams: [] }, peerId)
        .catch(() => {});
      if (llvBroadcasterViewers.size === 0 && !get().broadcasterPreviewEnabled) {
        await stopRustGpuEncoderOnly();
      } else {
        syncGpuActiveStreamMask();
      }
    }
    await disableCustomH265ForPeer(peerId);
    trysteroEngine.unpublishScreenStreamsFromPeer(peerId);
    if (webrtcFallbackActive && webrtcFallbackViewers.size === 0 && h265BroadcasterViewers.size === 0 && isTauriEnv() && get().gpuCodecProbe.h264_hw) {
      await nativeCaptureBridge.stop().catch(() => {});
      webrtcFallbackActive = false;
    }
  };

  const getCustomH265StatsForHud = (mode: 'broadcaster' | 'viewer' | 'idle') => {
    // Priority 1: Zero-JPEG Direct Rust GPU (`hypo-llv`) stats
    if (mode === 'broadcaster' && llvBroadcasterViewers.size > 0 && rustGpuRunning) {
      return {
        active: true,
        codec: (rustGpuCodec === 'h265' ? 'H265' : 'H264') as 'H264' | 'H265',
        bytesSent: rustGpuTotalBytesSent,
        bytesRecv: 0,
        fps: getRustGpuFps(),
        resolution: `${rustGpuLastWidth}x${rustGpuLastHeight}`,
        gpuAccelerated: true,
      };
    }
    if (mode === 'viewer' && activeLlvRecvPeerId && llvRemotePlayers.size > 0) {
      if (nativeRemoteRecvActive && lastNativeSlotStats.length > 0) {
        let bytesRecv = 0;
        let fps = 0;
        let resolution = '';
        let codec: 'H264' | 'H265' = 'H264';
        for (const s of lastNativeSlotStats) {
          bytesRecv += s.bytes_received;
          fps = Math.max(fps, s.fps);
          if (s.width > 0 && s.height > 0) resolution = `${s.width}x${s.height}`;
          if (s.codec === 'H265') codec = 'H265';
        }
        return {
          active: true,
          codec,
          bytesSent: 0,
          bytesRecv,
          fps,
          resolution,
          gpuAccelerated: true,
        };
      }
      let bytesRecv = 0;
      let fps = 0;
      let resolution = '';
      let gpuAccelerated = false;
      let codec: 'H264' | 'H265' = 'H264';
      for (const entry of llvRemotePlayers.values()) {
        const s = entry.player.getStats();
        bytesRecv += s.bytesRecv;
        fps = Math.max(fps, s.fps);
        if (s.resolution) resolution = s.resolution;
        if (s.gpuAccelerated) gpuAccelerated = true;
        codec = s.codec;
      }
      return {
        active: true,
        codec,
        bytesSent: 0,
        bytesRecv,
        fps,
        resolution,
        gpuAccelerated,
      };
    }
    // Priority 2: Legacy WebCodecs H.265 stats
    if (mode === 'broadcaster' && h265BroadcasterViewers.size > 0 && h265Encoders.size > 0) {
      let bytesSent = 0;
      let fps = 0;
      let resolution = '';
      for (const enc of h265Encoders.values()) {
        const s = enc.getStats();
        bytesSent += s.bytesSent * h265BroadcasterViewers.size;
        fps = Math.max(fps, s.fps);
        if (s.resolution) resolution = s.resolution;
      }
      return {
        active: true,
        codec: 'H265' as const,
        bytesSent,
        bytesRecv: 0,
        fps,
        resolution,
        gpuAccelerated: true,
      };
    }
    if (mode === 'viewer' && activeH265RecvPeerId && h265Decoders.size > 0) {
      let bytesRecv = 0;
      let fps = 0;
      let resolution = '';
      let gpuAccelerated = false;
      for (const entry of h265Decoders.values()) {
        const s = entry.decoder.getStats();
        bytesRecv += s.bytesRecv;
        fps = Math.max(fps, s.fps);
        if (s.resolution) resolution = s.resolution;
        if (s.gpuAccelerated) gpuAccelerated = true;
      }
      return {
        active: true,
        codec: 'H265' as const,
        bytesSent: 0,
        bytesRecv,
        fps,
        resolution,
        gpuAccelerated,
      };
    }
    return undefined;
  };

  const resetZeroNetStats = () => {
    trysteroEngine.resetStatsBaseline();
    set({
      networkStats: {
        rttMs: 0,
        jitterMs: 0,
        packetLossPct: 0,
        availableBitrateKbps: 5500,
        uploadKbps: 0,
        downloadKbps: 0,
        totalSentMB: 0,
        totalReceivedMB: 0,
        fps: 0,
        resolution: '',
        peerCount: 0,
        viewerCount: 0,
        activeVideoCodec: '',
        gpuAccelerated: false,
      },
    });
  };

  const ensureStatsLoop = () => {
    if (statsInterval !== null) return;
    statsInterval = window.setInterval(async () => {
      const st = get();
      if (!st.connected || (!st.sharingScreen && !st.watchingPeerId)) {
        if (statsInterval !== null) {
          window.clearInterval(statsInterval);
          statsInterval = null;
        }
        resetZeroNetStats();
        return;
      }
      const statsMode = st.sharingScreen ? 'broadcaster' : st.watchingPeerId ? 'viewer' : 'idle';
      if (st.nativePlayerActive && isTauriEnv()) {
        lastNativeSlotStats = await rdpNativeGetStats().catch(() => []);
        // Self-healing fallback: if a Native Rust D3D11/MF decoder slot fails on software GPU / broken driver,
        // seamlessly switch back to WebCodecs canvas instead of sticking on a black screen!
        if (lastNativeSlotStats.some((slot) => slot.failed)) {
          const hadRemote = nativeRemoteRecvActive;
          const hadLocal = nativeLocalPreviewActive;
          nativeRemoteRecvActive = false;
          nativeLocalPreviewActive = false;
          setLocalStreamKeepAlive(false);
          lastNativeSlotStats = [];
          void rdpNativeSetLocalPreview(false).catch(() => {});
          void rdpNativeDestroyAll().catch(() => {});
          if (hadRemote && udpSessionStarted && !rustGpuRunning) {
            udpSessionStarted = false;
            void rdpUdpStop().catch(() => {});
            set({ udpDirectActive: false });
            if (activeLlvRecvPeerId) {
              trysteroEngine
                .sendRdpCtrl({ type: 'udp_media_stop' }, activeLlvRecvPeerId)
                .catch(() => {});
            }
          }
          set({ nativePlayerActive: false });
          if (hadRemote && activeLlvRecvPeerId) {
            trysteroEngine
              .sendRdpCtrl({ type: 'llv_keyframe_req' }, activeLlvRecvPeerId)
              .catch(() => {});
          }
          if (hadLocal && rustGpuRunning) {
            rdpGpuForceKeyframe().catch(() => {});
          }
          get().showToast('Donanım D3D11 çözücü desteklenmedi — WebCodecs moduna geçildi.');
        } else if (statsMode === 'viewer' && activeLlvRecvPeerId) {
          // Trigger throttled PLI if a native Rust decoder slot is waiting for its initial/recovery IDR
          const nowMs = performance.now();
          const playout = computeAdaptivePlayoutTarget(
            st.networkStats.rttMs || 50,
            st.networkStats.jitterMs || 5,
            st.networkStats.packetLossPct || 0,
          );
          if (nowMs - lastNativePliAt >= playout.pliMinIntervalMs) {
            for (const slot of lastNativeSlotStats) {
              if (slot.needs_keyframe && slot.active) {
                lastNativePliAt = nowMs;
                trysteroEngine
                  .sendRdpCtrl({ type: 'llv_keyframe_req', streamIdx: slot.stream_idx }, activeLlvRecvPeerId)
                  .catch(() => {});
                break;
              }
            }
          }
        }
      }
      if (udpSessionStarted && isTauriEnv()) {
        const uStats = await rdpUdpStats().catch(() => null);
        if (uStats && uStats.direct_connected !== st.udpDirectActive) {
          set({ udpDirectActive: uStats.direct_connected });
        }
      }
      const customStats = getCustomH265StatsForHud(statsMode);
      const stats = await trysteroEngine.getAggregateNetworkStats({
        mode: statsMode,
        watchingPeerId: st.watchingPeerId,
        viewerPeerIds: st.streamViewers,
        customVideoStats: customStats,
      });
      const presetId = st.sharingScreen
        ? getEffectiveBroadcasterPresetId()
        : st.viewerPreferredQualityPreset || st.settings.rdp.quality_preset || 'smooth';
      const tier = computeAdaptiveTier(stats, st.settings.rdp.default_fps || 60, presetId);
      set({ networkStats: stats, adaptiveTier: tier });

      // Viewer-side dynamic micro-jitter playout tuning (0ms LAN, 0ms 50ms-WAN, 14-24ms 110ms+ WAN)
      if (statsMode === 'viewer' && st.watchingPeerId) {
        const playout = computeAdaptivePlayoutTarget(stats.rttMs, stats.jitterMs, stats.packetLossPct);
        if (activeLlvReassembler) {
          activeLlvReassembler.reassemblyTimeoutMs = playout.reassemblyTimeoutMs;
          activeLlvReassembler.reorderGraceMs = playout.reorderGraceMs;
          activeLlvReassembler.keyframeTimeoutMs = Math.max(160, playout.reassemblyTimeoutMs * 2);
          activeLlvReassembler.sweepExpired();
        }
        for (const entry of llvRemotePlayers.values()) {
          entry.player.setPlayoutTuning({
            bufferMs: playout.bufferMs,
            pliMinIntervalMs: playout.pliMinIntervalMs,
          });
        }
        trysteroEngine.updateIncomingVideoJitterTarget(st.watchingPeerId, playout.webrtcJitterTargetMs);
      }

      // Broadcaster-side BDP-aware hysteresis AIMD controller for Zero-JPEG Rust GPU (`hypo-llv`)
      if (st.sharingScreen && llvBroadcasterViewers.size > 0 && rustGpuRunning && rustGpuRateState) {
        const llvIds = Array.from(llvBroadcasterViewers.keys());
        const telem = trysteroEngine.consumeLowLatencyTelemetry(llvIds);
        if (telem.needKeyframeAfterDrain) {
          rdpGpuForceKeyframe().catch(() => {});
        }
        if (st.settings.rdp.auto_optimize_network) {
          // CRITICAL: Pass availableBitrateKbps=0 because video RTP is paused during hypo-llv!
          // WebRTC's RTP GCC only sees idle audio (0-128kbps) and would otherwise crush H.265 into mud!
          const nextRate = stepLowLatencyRateControl(rustGpuRateState, {
            rttMs: stats.rttMs,
            packetLossPct: stats.packetLossPct,
            availableBitrateKbps: 0,
            bufferedBytesMax: telem.maxBufferedBytes,
            droppedDeltaFrames: telem.droppedDeltaFrames,
            actualUploadKbps: stats.uploadKbps,
            viewerCount: llvIds.length,
            screenCount: getActiveShareScreenCount(),
            codec: rustGpuCodec,
            presetId,
          });
          trysteroEngine.setLowLatencyLinkHints(stats.rttMs, nextRate.currentBitrateKbps);
          const bitrateDelta = Math.abs(nextRate.currentBitrateKbps - rustGpuRateState.currentBitrateKbps);
          const changed =
            bitrateDelta >= 280 ||
            bitrateDelta >= rustGpuRateState.currentBitrateKbps * 0.1 ||
            nextRate.targetFps !== rustGpuRateState.targetFps ||
            nextRate.targetMaxWidth !== rustGpuRateState.targetMaxWidth;
          rustGpuRateState = nextRate;
          if (changed) {
            await rdpGpuUpdateParams(
              nextRate.targetFps,
              nextRate.targetMaxWidth,
              nextRate.currentBitrateKbps,
            ).catch(() => {});
          }
        }
      }

      // Apply WebRTC/legacy adaptive encoding ONLY when WebRTC or legacy H.265 viewers exist
      const hasLegacyOrWebRtcViewers =
        webrtcFallbackViewers.size > 0 || h265BroadcasterViewers.size > 0 || llvBroadcasterViewers.size === 0;
      if (
        st.sharingScreen &&
        st.streamViewers.length > 0 &&
        st.settings.rdp.auto_optimize_network &&
        hasLegacyOrWebRtcViewers
      ) {
        const prevTier = st.adaptiveTier;
        const tierChanged =
          !prevTier ||
          prevTier.maxBitrateBps !== tier.maxBitrateBps ||
          prevTier.maxFramerate !== tier.maxFramerate ||
          prevTier.scaleResolutionDownBy !== tier.scaleResolutionDownBy ||
          prevTier.captureMaxWidth !== tier.captureMaxWidth ||
          prevTier.captureQuality !== tier.captureQuality;
        if (tierChanged) {
          await trysteroEngine.applyAdaptiveVideoEncoding({
            maxBitrateBps: tier.maxBitrateBps,
            maxFramerate: tier.maxFramerate,
            scaleResolutionDownBy: tier.scaleResolutionDownBy,
            rttMs: stats.rttMs,
            presetId,
          });
          for (const enc of h265Encoders.values()) {
            enc.updateBitrate(tier.maxBitrateBps, tier.maxFramerate);
          }
          if (webrtcFallbackActive) {
            const capTuning = computeWebRtcCaptureTuning(tier.maxFramerate, presetId, stats.rttMs);
            nativeCaptureBridge.setContentHint(capTuning.contentHint);
            await nativeCaptureBridge.updateCaptureParams(
              capTuning.captureFps,
              tier.captureMaxWidth,
              77,
            );
          }
        }
      }
    }, 1000);
  };

  const stopStatsLoop = () => {
    if (statsInterval !== null) {
      window.clearInterval(statsInterval);
      statsInterval = null;
    }
    resetZeroNetStats();
  };

  const ensureAutoClipboardLoop = () => {
    if (clipSyncInterval !== null) return;
    rdpClipboardSeq()
      .then((s) => {
        lastClipSeq = s;
      })
      .catch(() => {});

    clipSyncInterval = window.setInterval(async () => {
      const st = get();
      const isHostActive =
        st.rdpHostGuard.active &&
        st.rdpHostGuard.permissions.allow_clipboard &&
        Boolean(st.rdpHostGuard.controller_peer_id);
      const isViewerActive = Boolean(st.rdpControllingPeerId);

      if (!st.connected || !st.settings.rdp.auto_clipboard_sync || (!isHostActive && !isViewerActive)) {
        if (!isHostActive && !isViewerActive && clipSyncInterval !== null) {
          window.clearInterval(clipSyncInterval);
          clipSyncInterval = null;
        }
        return;
      }

      try {
        const seq = await rdpClipboardSeq();
        if (seq !== 0 && seq === lastClipSeq) return;
        lastClipSeq = seq;

        const txt = isHostActive ? await rdpClipboardRead() : await rdpClipboardReadLocal();
        if (!txt || txt === lastSyncedClipText) return;
        lastSyncedClipText = txt;

        const targetPeerId = isHostActive
          ? st.rdpHostGuard.controller_peer_id!
          : st.rdpControllingPeerId!;
        await trysteroEngine.sendRdpCtrl({ type: 'clipboard', text: txt }, targetPeerId);
      } catch {
        // clipboard may hold non-text (e.g. image/file) or be transiently locked
      }
    }, 350);
  };

  const stopAutoClipboardLoop = () => {
    if (clipSyncInterval !== null) {
      window.clearInterval(clipSyncInterval);
      clipSyncInterval = null;
    }
    lastSyncedClipText = '';
  };

  const initialNetStats: NetworkHealthStats = {
    rttMs: 0,
    jitterMs: 0,
    packetLossPct: 0,
    availableBitrateKbps: 5500,
    uploadKbps: 0,
    downloadKbps: 0,
    totalSentMB: 0,
    totalReceivedMB: 0,
    fps: 0,
    resolution: '',
    peerCount: 0,
    viewerCount: 0,
    activeVideoCodec: '',
    gpuAccelerated: detectBrowserH265Support(),
  };
  const defaultTier = computeAdaptiveTier(initialNetStats);

  return {
    settings: DEFAULT_SETTINGS,
    loaded: false,
    connected: false,
    admissionState: 'idle',
    waitingRoomTotpAvailable: false,
    pendingJoinRequests: {},
    activeStrategy: 'nostr',
    connectionRoute: 'none',
    p2pRetryCount: 0,
    p2pRetrying: false,
    lastConnectionDiag: null,
    roomId: '',
    activeTab: 'chat',
    showSettings: false,
    settingsSection: 'network',
    mobileSidebarOpen: false,
    overlayVisible: false,

    totpStatus: {
      enabled: false,
      allow_unattended_screen: true,
      allow_unattended_rdp: true,
      allow_unattended_room_join: true,
      locked_remaining_secs: 0,
    },
    totpSetupPayload: null,
    totpRemoteModal: null,
    totpAuthError: null,
    totpBusy: false,

    audioInputs: [],
    audioOutputs: [],
    micReady: false,
    micTestEnabled: false,
    muted: false,
    deafened: false,
    clutch: false,
    speaking: false,
    micLevel: 0,
    pttActive: false,

    videoInputs: [],
    selectedWebcamDeviceId: getSavedWebcamDeviceId(),
    webcamActive: false,
    webcamBusy: false,
    webcamFacingMode: 'user',
    localWebcamStream: null,
    hiddenSidebarWebcams: {},
    hiddenChatWebcams: {},
    chatVideoCallOpen: false,
    chatVideoSpotlightId: null,

    monitors: [],
    capturableWindows: [],
    showSourcePicker: false,
    selectedMonitorId: 'all',
    sharingScreen: false,
    localScreens: [],
    broadcasterPreviewEnabled: false,
    gpuEncoderActive: false,
    gpuCodecProbe: {
      h264_hw: false,
      h265_hw: false,
      h264_encoder_name: null,
      h265_encoder_name: null,
      gpu_adapter_name: null,
    },
    nativeDecoderProbe: {
      h264_native_dec: false,
      h265_native_dec: false,
      h264_decoder_name: null,
      h265_decoder_name: null,
      d3d11_hevc_profile: false,
      tearing_supported: false,
      gpu_adapter_name: null,
    },
    nativePlayerActive: false,
    udpDirectActive: false,
    streamViewers: [],
    totpSessionPeerId: null,
    networkStats: initialNetStats,
    adaptiveTier: defaultTier,
    h265Supported: detectBrowserH265Support(),

    approvedWatchPeers: {},
    dismissedWatchPeers: {},
    watchingPeerId: null,
    viewerPreferredCodec: 'auto',
    viewerPreferredQualityPreset: 'smooth',
    broadcasterActiveQualityPreset: 'smooth',
    zoomedScreenTarget: null,
    screenAudioVolume: 1.0,
    screenAudioMuted: false,

    rdpControllingPeerId: null,
    rdpControlPendingFor: null,
    screenRequestPendingFor: null,
    rdpHostGuard: {
      active: false,
      controller_peer_id: null,
      controller_name: null,
      monitor_id: null,
      permissions: { allow_mouse: false, allow_keyboard: false, allow_clipboard: false },
      host_is_admin: false,
      uipi_blocked: false,
      uipi_window_title: null,
    },
    rdpRemoteUipiBlocked: false,
    rdpRemoteUipiWindowTitle: null,
    rdpRemoteHostIsAdmin: null,
    rdpHostReconnectingName: null,
    incomingRdpRequest: null,
    incomingScreenRequest: null,

    selfVirtualIp: computeVirtualIp(trysteroEngine.selfId),
    exposedPorts: [],
    localForwards: [],
    activeVnetConns: 0,
    vnetDiagnostics: [],
    vnicStatus: {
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
    },

    peers: {},
    chatMessages: [],
    unreadChatCount: 0,
    transfers: [],
    whiteboardOps: [],
    whiteboardImage: null,
    whiteboardHasActivity: false,
    whiteboardLastActor: null,
    toast: null,

    init: async () => {
      installH265PreferredHook();
      setLocalStreamOpenHandler(() => {
        if (nativeRemoteRecvActive && activeLlvRecvPeerId) {
          trysteroEngine
            .sendRdpCtrl({ type: 'llv_keyframe_req' }, activeLlvRecvPeerId)
            .catch(() => {});
        }
      });
      voicePipeline.setTransmissionHandler((active, track) => {
        trysteroEngine.setVoiceTransmissionActive(active, track);
      });
      const loaded = await settingsGet();
      // Broadcaster always defaults to automatic best codec
      setPreferredVideoCodec('auto');
      const preset = getQualityPreset(loaded.rdp.quality_preset || 'smooth');
      setTargetVideoEncoding({
        maxBitrateBps: preset.maxBitrateBps,
        startBitrateKbps: preset.startBitrateKbps,
        maxFramerate: preset.fps,
      });
      applyUiPreferencesToDom(loaded.ui);

      const monitors = await rdpListMonitors();
      const vnicStatus = await vnicGetStatus();
      const totpStatus = await totpGetStatus();
      const h265Caps = await probeH265Capabilities().catch(() => getCachedH265Capabilities());
      const gpuCodecProbe = await rdpGpuProbeCodecs().catch(() => ({
        h264_hw: false,
        h265_hw: false,
        h264_encoder_name: null,
        h265_encoder_name: null,
        gpu_adapter_name: null,
      }));
      const nativeDecoderProbe = await rdpNativeProbeDecoders().catch(() => ({
        h264_native_dec: false,
        h265_native_dec: false,
        h264_decoder_name: null,
        h265_decoder_name: null,
        d3d11_hevc_profile: false,
        tearing_supported: false,
        gpu_adapter_name: null,
      }));
      if (typeof VideoDecoder === 'function' && typeof VideoDecoder.isConfigSupported === 'function') {
        try {
          const h264Sup = await VideoDecoder.isConfigSupported({ codec: 'avc1.4d002a' });
          webCodecsH264DecSupported = Boolean(h264Sup.supported);
        } catch {
          webCodecsH264DecSupported = false;
        }
      } else {
        webCodecsH264DecSupported = false;
      }
      set({
        settings: loaded,
        loaded: true,
        monitors,
        vnicStatus,
        totpStatus,
        gpuCodecProbe,
        nativeDecoderProbe,
        selectedMonitorId: 'all',
        viewerPreferredQualityPreset: loaded.rdp.quality_preset || 'smooth',
        broadcasterActiveQualityPreset: loaded.rdp.quality_preset || 'smooth',
        h265Supported: Boolean(
          gpuCodecProbe.h265_hw ||
            h265Caps.nativeWebRtcSend ||
            h265Caps.nativeWebRtcRecv ||
            h265Caps.webCodecsEncodeCodec ||
            detectBrowserH265Support(),
        ),
      });

      await get().refreshAudioDevices();

      virtualNetworkManager.setOnOpenError(({ peerId, error }) => {
        const peerName = get().peers[peerId]?.nickname || `Eş ${peerId.slice(0, 5)}`;
        const msg = `${peerName} port yönlendirme hatası: ${error}`;
        set((s) => ({
          vnetDiagnostics: [
            ...s.vnetDiagnostics.slice(-4),
            { code: 'OPEN_ERR', port: 0, message: msg },
          ],
        }));
        get().showToast(msg);
      });

      trysteroEngine.setCallbacks({
        onPeerJoin: (peerId) => {
          // A real peer connected -> cancel empty-room timer and P2P retry loop!
          clearP2pRetryTimer();
          if (get().admissionState === 'checking') {
            clearBootstrapTimer();
          }
          set({ p2pRetryCount: 0, p2pRetrying: false, lastConnectionDiag: null });
          void sendChallengeToPeer(peerId);
          window.setTimeout(() => {
            if (!get().connected) return;
            void trysteroEngine
              .detectConnectionRoute()
              .then((route) => {
                if (get().connected && route !== 'none') {
                  set({ connectionRoute: route });
                }
              })
              .catch(() => {});
          }, 500);
        },
        onPeerLeave: (peerId) => {
          peerAuthState.delete(peerId);
          resumeAuthSentPeers.delete(peerId);
          viewerActiveStreamMasks.delete(peerId);
          webrtcScreenStreamsBackup.delete(peerId);
          if (llvBroadcasterViewers.delete(peerId)) {
            if (llvBroadcasterViewers.size === 0 && !get().broadcasterPreviewEnabled) {
              void stopRustGpuEncoderOnly();
            } else {
              syncGpuActiveStreamMask();
            }
          }
          webrtcFallbackViewers.delete(peerId);
          if (activeLlvRecvPeerId === peerId) {
            stopAllLlvRemotePlayers(null);
          }
          if (h265BroadcasterViewers.delete(peerId) && h265BroadcasterViewers.size === 0) {
            stopAllH265Encoders();
          }
          if (activeH265RecvPeerId === peerId) {
            stopAllH265Decoders(null);
          }
          voicePipeline.detachRemoteStream(`voice:${peerId}`);
          if (activeScreenAudioPeerKey === `screen:${peerId}`) {
            syncWatchedScreenAudio(null);
          }
          const wasTotpOwner = get().totpSessionPeerId === peerId;
          set((s) => {
            const nextPeers = { ...s.peers };
            delete nextPeers[peerId];
            const nextPending = { ...s.pendingJoinRequests };
            delete nextPending[peerId];
            const nextApproved = { ...s.approvedWatchPeers };
            delete nextApproved[peerId];
            const nextDismissed = { ...s.dismissedWatchPeers };
            delete nextDismissed[peerId];
            const nextHiddenSidebar = { ...s.hiddenSidebarWebcams };
            delete nextHiddenSidebar[peerId];
            const nextHiddenChat = { ...s.hiddenChatWebcams };
            delete nextHiddenChat[peerId];
            return {
              peers: nextPeers,
              pendingJoinRequests: nextPending,
              approvedWatchPeers: nextApproved,
              dismissedWatchPeers: nextDismissed,
              hiddenSidebarWebcams: nextHiddenSidebar,
              hiddenChatWebcams: nextHiddenChat,
              chatVideoSpotlightId: s.chatVideoSpotlightId === peerId ? null : s.chatVideoSpotlightId,
              streamViewers: s.streamViewers.filter((id) => id !== peerId),
              watchingPeerId: s.watchingPeerId === peerId ? null : s.watchingPeerId,
              zoomedScreenTarget: s.watchingPeerId === peerId ? null : s.zoomedScreenTarget,
              rdpControllingPeerId: s.rdpControllingPeerId === peerId ? null : s.rdpControllingPeerId,
              rdpRemoteUipiBlocked: s.rdpControllingPeerId === peerId ? false : s.rdpRemoteUipiBlocked,
              rdpRemoteUipiWindowTitle:
                s.rdpControllingPeerId === peerId ? null : s.rdpRemoteUipiWindowTitle,
              rdpRemoteHostIsAdmin:
                s.rdpControllingPeerId === peerId ? null : s.rdpRemoteHostIsAdmin,
              rdpControlPendingFor: s.rdpControlPendingFor === peerId ? null : s.rdpControlPendingFor,
              screenRequestPendingFor: s.screenRequestPendingFor === peerId ? null : s.screenRequestPendingFor,
              incomingRdpRequest: s.incomingRdpRequest?.peerId === peerId ? null : s.incomingRdpRequest,
              incomingScreenRequest: s.incomingScreenRequest?.peerId === peerId ? null : s.incomingScreenRequest,
            };
          });
          trysteroEngine.unpublishScreenStreamsFromPeer(peerId);
          if (wasTotpOwner) {
            get().stopAllScreenShares();
          } else if (get().rdpHostGuard.controller_peer_id === peerId) {
            get().revokeRdpControl('Kontrol eden kullanıcı odadan ayrıldı');
          }
          // Prevent permanent deadlock in 'checking' if the only peer left before completing auth
          if (
            get().connected &&
            get().admissionState === 'checking' &&
            peerAuthState.size === 0 &&
            !emptyRoomBootstrapTimer
          ) {
            const roomNameSnapshot = get().roomId;
            const stratSnapshot = get().activeStrategy;
            emptyRoomBootstrapTimer = window.setTimeout(() => {
              emptyRoomBootstrapTimer = null;
              const cur = get();
              if (cur.connected && cur.admissionState === 'checking' && peerAuthState.size === 0) {
                becomeAdmitted(true);
                get().showToast(
                  `"${roomNameSnapshot}" odasına (${stratSnapshot.toUpperCase()}) güvenli şekilde bağlanıldı.`,
                );
              }
            }, 400);
          }
        },
        onAuth: async (payload: AuthPayload, peerId: string) => {
          await trysteroEngine.ensureSelfId();
          const st = get();
          if (!st.connected && !trysteroEngine.isConnected) return;
          const activeRoomName = st.roomId || trysteroEngine.connectedRoomId;
          const selfColor = getRoomUserColor(trysteroEngine.selfId, [
      trysteroEngine.selfId,
      ...Object.keys(st.peers),
    ]).hex;

          const ensureEntry = (): PeerAuthEntry => {
            let entry = peerAuthState.get(peerId);
            if (!entry) {
              entry = {
                localNonce: generateAuthNonce(),
                proofVerified: false,
                nickname: `Eş ${peerId.slice(0, 5)}`,
                userColor: '#22D3EE',
                virtualIp: computeVirtualIp(peerId),
              };
              peerAuthState.set(peerId, entry);
              trysteroEngine
                .sendAuth(
                  {
                    type: 'challenge',
                    nonce: entry.localNonce,
                    admitted: st.admissionState === 'admitted',
                    joinedAt: selfJoinedAt,
                    roomAgeMs: Math.max(0, Date.now() - selfJoinedAt),
                    nickname: st.settings.nickname,
                    userColor: selfColor,
                  },
                  peerId,
                )
                .catch(() => {});
            }
            return entry;
          };

          if (payload.type === 'challenge') {
            const entry = ensureEntry();
            entry.remoteNonce = payload.nonce;
            entry.remoteAdmitted = payload.admitted;
            entry.remoteJoinedAt = payload.joinedAt;
            entry.nickname = payload.nickname || entry.nickname;
            entry.userColor = payload.userColor || entry.userColor;

            const proof = await computeRoomAuthProof({
              roomName: activeRoomName,
              realPassword: activeRoomPassword,
              senderNonce: entry.localNonce,
              verifierNonce: payload.nonce,
              senderPeerId: trysteroEngine.selfId,
              verifierPeerId: peerId,
            });
            await trysteroEngine
              .sendAuth(
                {
                  type: 'proof',
                  proof,
                  senderNonce: entry.localNonce,
                  verifierNonce: payload.nonce,
                  admitted: get().admissionState === 'admitted',
                  joinedAt: selfJoinedAt,
                  roomAgeMs: Math.max(0, Date.now() - selfJoinedAt),
                  nickname: st.settings.nickname,
                  userColor: selfColor,
                  virtualIp: getEffectiveVirtualIp(get()),
                },
                peerId,
              )
              .catch(() => {});
            return;
          }

          if (payload.type === 'proof') {
            const entry = ensureEntry();
            entry.remoteNonce = payload.senderNonce;
            entry.remoteAdmitted = payload.admitted;
            entry.remoteJoinedAt = payload.joinedAt;
            entry.nickname = payload.nickname || entry.nickname;
            entry.userColor = payload.userColor || entry.userColor;
            entry.virtualIp = payload.virtualIp || entry.virtualIp;

            const valid =
              payload.verifierNonce === entry.localNonce &&
              (await verifyRoomAuthProof({
                expectedProofParams: {
                  roomName: activeRoomName,
                  realPassword: activeRoomPassword,
                  senderNonce: payload.senderNonce,
                  verifierNonce: entry.localNonce,
                  senderPeerId: peerId,
                  verifierPeerId: trysteroEngine.selfId,
                },
                receivedProof: payload.proof,
              }));

            if (!valid) {
              if (get().admissionState === 'admitted') {
                await trysteroEngine.sendAuth({ type: 'reject', reason: 'wrong_password' }, peerId).catch(() => {});
              } else if (payload.admitted) {
                get().showToast('Oda şifresi eşleşmedi! Bağlantı kapatıldı.');
                await get().leaveRoom();
              }
              return;
            }

            entry.proofVerified = true;
            const curState = get().admissionState;

            if (curState === 'admitted') {
              if (payload.admitted) {
                // Late-discovery split-room convergence:
                // If WE only self-bootstrapped because Nostr/ICE took >4.2s while this peer was
                // ALREADY in the room earlier (and we still have 0 peers), yield cleanly into
                // `pending_approval` and re-send proof(admitted:false) so the existing host gets our join request!
                const curPeersCount = Object.keys(get().peers).length;
                const myAgeMs = Math.max(0, Date.now() - selfJoinedAt);
                const remoteIsOlder =
                  typeof payload.roomAgeMs === 'number'
                    ? payload.roomAgeMs > myAgeMs + 1500
                    : payload.joinedAt > 0 && payload.joinedAt < selfJoinedAt - 1500;
                if (selfBootstrapAdmitted && curPeersCount === 0 && remoteIsOlder) {
                  selfBootstrapAdmitted = false;
                  trysteroEngine.setVoiceTransmissionActive(false, null);
                  set({ admissionState: 'pending_approval' });
                  const demoteProof = await computeRoomAuthProof({
                    roomName: activeRoomName,
                    realPassword: activeRoomPassword,
                    senderNonce: entry.localNonce,
                    verifierNonce: payload.senderNonce,
                    senderPeerId: trysteroEngine.selfId,
                    verifierPeerId: peerId,
                  });
                  await trysteroEngine
                    .sendAuth(
                      {
                        type: 'proof',
                        proof: demoteProof,
                        senderNonce: entry.localNonce,
                        verifierNonce: payload.senderNonce,
                        admitted: false,
                        joinedAt: selfJoinedAt,
                        roomAgeMs: Math.max(0, Date.now() - selfJoinedAt),
                        nickname: st.settings.nickname,
                        userColor: selfColor,
                        virtualIp: getEffectiveVirtualIp(get()),
                      },
                      peerId,
                    )
                    .catch(() => {});
                  trySendRdpResumeAuth(peerId);
                  return;
                }
                // Already admitted room member reconnecting/syncing
                selfBootstrapAdmitted = false;
                trysteroEngine.admitPeer(peerId);
                pushPresence(peerId);
                trySendRdpResumeAuth(peerId);
              } else {
                // Valid password, but room is occupied -> place in "Onay Bekleyenler" list!
                selfBootstrapAdmitted = false;
                set((s) => ({
                  pendingJoinRequests: {
                    ...s.pendingJoinRequests,
                    [peerId]: {
                      peerId,
                      nickname: entry.nickname,
                      userColor: entry.userColor,
                      virtualIp: entry.virtualIp,
                      requestedAt: Date.now(),
                    },
                  },
                }));
                const hostTotpAvail =
                  get().totpStatus.enabled && get().totpStatus.allow_unattended_room_join;
                await trysteroEngine
                  .sendAuth(
                    {
                      type: 'waiting_approval',
                      memberCount: Object.keys(get().peers).length + 1,
                      totpAvailable: hostTotpAvail,
                    },
                    peerId,
                  )
                  .catch(() => {});
                get().showToast(`${entry.nickname} odaya katılmak için onay bekliyor.`);
              }
            } else if (payload.admitted) {
              // We are joining an occupied room -> wait for ANY admitted peer to approve us!
              clearBootstrapTimer();
              set({ admissionState: 'pending_approval' });
              trySendRdpResumeAuth(peerId);
            } else {
              // Simultaneous join on an empty room -> deterministic tie-breaker prevents deadlock!
              clearBootstrapTimer();
              const selfWins =
                selfJoinedAt < payload.joinedAt ||
                (selfJoinedAt === payload.joinedAt && trysteroEngine.selfId < peerId);
              if (selfWins) {
                becomeAdmitted(false);
                set((s) => ({
                  pendingJoinRequests: {
                    ...s.pendingJoinRequests,
                    [peerId]: {
                      peerId,
                      nickname: entry.nickname,
                      userColor: entry.userColor,
                      virtualIp: entry.virtualIp,
                      requestedAt: Date.now(),
                    },
                  },
                }));
                const hostTotpAvail =
                  get().totpStatus.enabled && get().totpStatus.allow_unattended_room_join;
                await trysteroEngine
                  .sendAuth(
                    { type: 'waiting_approval', memberCount: 1, totpAvailable: hostTotpAvail },
                    peerId,
                  )
                  .catch(() => {});
                get().showToast(`${entry.nickname} odaya katılmak için onay bekliyor.`);
              } else {
                set({ admissionState: 'pending_approval' });
              }
            }
            return;
          }

          if (payload.type === 'waiting_approval') {
            clearBootstrapTimer();
            const entry = peerAuthState.get(peerId);
            if (entry) entry.waitingAckReceived = true;
            if (get().admissionState !== 'admitted') {
              set((s) => ({
                admissionState: 'pending_approval',
                waitingRoomTotpAvailable: s.waitingRoomTotpAvailable || Boolean(payload.totpAvailable),
              }));
            }
            trySendRdpResumeAuth(peerId);
            return;
          }

          if (payload.type === 'rdp_resume_auth') {
            // Viewer-side verification of Host's one-time Admin-relaunch resume token
            if (get().admissionState !== 'admitted') return;
            const entry = peerAuthState.get(peerId);
            if (!entry?.proofVerified) return;
            const pending = pendingViewerElevationResume;
            if (!pending || Date.now() > pending.expiresAt) return;
            if (payload.resumeToken !== pending.resumeToken) return;
            if (!trysteroEngine.isPeerAdmitted(peerId) || get().pendingJoinRequests[peerId]) {
              await get().approvePendingJoin(peerId);
            }
            trysteroEngine.ensureLowLatencyChannel(peerId);
            trysteroEngine.ensureRdpInputChannel(peerId);
            const caps = getCachedH265Capabilities();
            const readyPayload: RdpCtrlPayload = {
              type: 'rdp_resume_ready',
              resumeToken: pending.resumeToken,
              codec: pending.codec,
              qualityPreset: pending.qualityPreset,
              activeStreamIndices: pending.activeStreamIndices,
              supportsNativeH265: caps.nativeWebRtcRecv,
              supportsWebCodecsH265Dec: Boolean(caps.webCodecsDecodeCodec),
              supportsWebCodecsH264Dec: webCodecsH264DecSupported,
            };
            await trysteroEngine.sendRdpCtrl(readyPayload, peerId).catch(() => {});
            window.setTimeout(() => {
              if (
                pendingViewerElevationResume &&
                pendingViewerElevationResume.resumeToken === pending.resumeToken &&
                get().rdpControllingPeerId !== peerId
              ) {
                trysteroEngine.sendRdpCtrl(readyPayload, peerId).catch(() => {});
              }
            }, 380);
            window.setTimeout(() => {
              if (
                pendingViewerElevationResume &&
                pendingViewerElevationResume.resumeToken === pending.resumeToken &&
                get().rdpControllingPeerId !== peerId
              ) {
                trysteroEngine.sendRdpCtrl(readyPayload, peerId).catch(() => {});
              }
            }, 950);
            return;
          }

          if (payload.type === 'totp_join') {
            // Unattended room admission via Host's Google Authenticator 6-digit TOTP code
            if (get().admissionState !== 'admitted') return;
            const entry = peerAuthState.get(peerId);
            if (!entry?.proofVerified) return;
            try {
              await totpVerifyRemote(payload.code, 'room_join');
              await get().approvePendingJoin(peerId);
              if (payload.autoStartRdp && get().totpStatus.allow_unattended_rdp) {
                if (!get().sharingScreen) {
                  await get().startAllMonitorsShare(true);
                }
                set((s) => ({
                  totpSessionPeerId: peerId,
                  streamViewers: s.streamViewers.includes(peerId)
                    ? s.streamViewers
                    : [...s.streamViewers, peerId],
                }));
                await subscribeViewerToLocalStream(peerId, 'auto', {
                  supportsWebCodecsH264Dec: true,
                });
                const perms: RdpPermissions = {
                  allow_mouse: true,
                  allow_keyboard: true,
                  allow_clipboard: true,
                };
                const guard = await rdpGrantControl(peerId, entry.nickname, 'all', perms);
                set({ rdpHostGuard: guard });
                window.setTimeout(() => {
                  trysteroEngine
                    .sendRdpCtrl(
                      { type: 'grant', monitorId: guard.monitor_id, permissions: guard.permissions },
                      peerId,
                    )
                    .catch(() => {});
                }, 400);
                ensureStatsLoop();
                ensureAutoClipboardLoop();
                pushPresence();
                get().showToast(`${entry.nickname} Authenticator ile odaya girip RDP başlattı.`);
              }
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              await trysteroEngine
                .sendAuth({ type: 'reject', reason: 'totp_failed', detail }, peerId)
                .catch(() => {});
            }
            return;
          }

          if (payload.type === 'approved') {
            const entry = peerAuthState.get(peerId);
            if (!entry?.proofVerified) return;
            entry.remoteAdmitted = true;
            set({ totpAuthError: null, totpBusy: false, waitingRoomTotpAvailable: false });
            becomeAdmitted();
            trysteroEngine.admitPeer(peerId);
            pushPresence();
            get().showToast(`${payload.approverName} katılımınızı onayladı — odaya alındınız!`);
            return;
          }

          if (payload.type === 'member_admitted') {
            // Another admitted member approved `payload.peerId` -> admit across the whole room!
            if (!trysteroEngine.isPeerAdmitted(peerId)) return;
            const targetEntry = peerAuthState.get(payload.peerId);
            if (targetEntry && !targetEntry.proofVerified) return;
            if (targetEntry) targetEntry.remoteAdmitted = true;
            set((s) => {
              const nextPending = { ...s.pendingJoinRequests };
              delete nextPending[payload.peerId];
              return { pendingJoinRequests: nextPending };
            });
            trysteroEngine.admitPeer(payload.peerId);
            pushPresence(payload.peerId);
            return;
          }

          if (payload.type === 'member_denied') {
            if (!trysteroEngine.isPeerAdmitted(peerId)) return;
            set((s) => {
              const nextPending = { ...s.pendingJoinRequests };
              delete nextPending[payload.peerId];
              return { pendingJoinRequests: nextPending };
            });
            return;
          }

          if (payload.type === 'reject') {
            if (payload.reason === 'totp_failed') {
              set({
                totpBusy: false,
                totpAuthError: payload.detail || 'Authenticator kodu hatalı.',
              });
              return;
            }
            if (get().admissionState !== 'admitted') {
              get().showToast(
                payload.reason === 'wrong_password'
                  ? 'Oda şifresi hatalı! Bağlantı reddedildi.'
                  : 'Odaya katılım isteğiniz reddedildi.',
              );
              await get().leaveRoom();
            }
          }
        },
        onPeerStream: (stream, peerId, meta: StreamMeta) => {
          const requireApproval = get().settings.ui.require_watch_approval;
          set((s) => {
            const prev = s.peers[peerId] ?? {
              id: peerId,
              nickname: peerAuthState.get(peerId)?.nickname || `Eş ${peerId.slice(0, 5)}`,
              userColor: peerAuthState.get(peerId)?.userColor || getUserColor(peerId).hex,
              virtualIp: peerAuthState.get(peerId)?.virtualIp || computeVirtualIp(peerId),
              muted: false,
              deafened: false,
              speaking: false,
              clutch: false,
              sharingSystemAudio: false,
              sharingScreen: false,
              screenCount: 0,
              exposedPorts: [],
              totpEnabled: false,
              volume: 1,
              pan: 0,
              screenStreams: {},
            };
            const updated: PeerState = { ...prev, screenStreams: { ...prev.screenStreams } };
            if (meta.kind === 'voice') {
              updated.voiceStream = stream;
              voicePipeline.attachRemoteStream(`voice:${peerId}`, stream, prev.volume, prev.pan);
            } else if (meta.kind === 'webcam') {
              updated.webcamStream = stream;
              updated.sharingWebcam = true;
              const vTrack = stream.getVideoTracks()[0];
              if (vTrack) {
                const capturedStream = stream;
                vTrack.addEventListener('ended', () => {
                  set((cur) => {
                    const p = cur.peers[peerId];
                    if (!p || p.webcamStream !== capturedStream) return cur;
                    return {
                      peers: {
                        ...cur.peers,
                        [peerId]: { ...p, webcamStream: undefined },
                      },
                    };
                  });
                });
              }
            } else if (meta.kind === 'rdp_screen') {
              const sk = meta.streamKey || `rdp_screen:${stream.id}`;
              const backupMap = webrtcScreenStreamsBackup.get(peerId) ?? {};
              backupMap[sk] = {
                streamKey: sk,
                label: meta.label || `Ekran ${Object.keys(backupMap).length + 1}`,
                stream,
                monitorId: meta.monitorId,
              };
              webrtcScreenStreamsBackup.set(peerId, backupMap);

              // Do NOT overwrite active Zero-JPEG LLV / H.265 canvas players, and do NOT show audio-only tracks as black screen tiles!
              const hasVideoTrack = stream.getVideoTracks().length > 0;
              if (hasVideoTrack && activeLlvRecvPeerId !== peerId && activeH265RecvPeerId !== peerId) {
                updated.screenStreams[sk] = backupMap[sk];
              }
              updated.sharingScreen = true;
              const videoBackupCount = Object.values(backupMap).filter(
                (e) => e.stream.getVideoTracks().length > 0,
              ).length;
              updated.screenCount = Math.max(
                Object.keys(updated.screenStreams).length,
                videoBackupCount,
                prev.screenCount || 1,
              );
            }
            const alreadyApproved = Boolean(s.approvedWatchPeers[peerId]);
            const autoWatch = (!requireApproval || s.rdpControllingPeerId === peerId) && meta.kind === 'rdp_screen';
            const wasVideoActive =
              s.webcamActive || Object.values(s.peers).some((p) => Boolean(p.sharingWebcam || p.webcamStream));
            return {
              peers: { ...s.peers, [peerId]: updated },
              approvedWatchPeers:
                autoWatch || alreadyApproved
                  ? { ...s.approvedWatchPeers, [peerId]: true }
                  : s.approvedWatchPeers,
              watchingPeerId:
                meta.kind === 'rdp_screen' && (autoWatch || alreadyApproved) && !s.watchingPeerId
                  ? peerId
                  : s.watchingPeerId,
              chatVideoCallOpen:
                meta.kind === 'webcam' && !wasVideoActive ? true : s.chatVideoCallOpen,
            };
          });
          if (meta.kind === 'rdp_screen') {
            if (get().watchingPeerId === peerId && get().approvedWatchPeers[peerId]) {
              syncWatchedScreenAudio(peerId);
              ensureStatsLoop();
            } else if (requireApproval && !get().approvedWatchPeers[peerId]) {
              const peerName = get().peers[peerId]?.nickname || 'Bir kullanıcı';
              get().showToast(`${peerName} ekran paylaşımı başlattı — izlemek için onay verin.`);
            }
          }
        },
        onPresence: (presence, peerId) => {
          const prevPeer = get().peers[peerId];
          const justStartedSharing = !prevPeer?.sharingScreen && presence.sharingScreen;
          const justStoppedSharing = prevPeer?.sharingScreen && !presence.sharingScreen;
          const peerSharingWebcam = Boolean(presence.sharingWebcam);
          const justStartedWebcam = !prevPeer?.sharingWebcam && peerSharingWebcam;
          const justStoppedWebcam = Boolean(prevPeer?.sharingWebcam) && !peerSharingWebcam;

          set((s) => {
            const prev = s.peers[peerId] ?? {
              id: peerId,
              nickname: presence.nickname,
              userColor: presence.userColor || getUserColor(presence.nickname).hex,
              virtualIp: presence.virtualIp || computeVirtualIp(peerId),
              vnicActive: Boolean(presence.vnicActive),
              muted: false,
              deafened: false,
              speaking: false,
              clutch: false,
              sharingSystemAudio: false,
              sharingScreen: false,
              sharingWebcam: false,
              screenCount: 0,
              exposedPorts: [],
              totpEnabled: false,
              volume: 1,
              pan: 0,
              screenStreams: {},
            };
            const updated: PeerState = {
              ...prev,
              nickname: presence.nickname,
              userColor: presence.userColor || getUserColor(presence.nickname).hex,
              virtualIp: presence.virtualIp || prev.virtualIp,
              vnicActive:
                typeof presence.vnicActive === 'boolean' ? presence.vnicActive : prev.vnicActive,
              muted: presence.muted,
              deafened: presence.deafened,
              speaking: presence.speaking,
              clutch: presence.clutch,
              sharingScreen: presence.sharingScreen,
              screenMonitorId: presence.screenMonitorId,
              screenCount: presence.screenCount ?? prev.screenCount,
              sharingWebcam: peerSharingWebcam,
              webcamFacingMode: presence.webcamFacingMode ?? prev.webcamFacingMode,
              webcamStream: peerSharingWebcam ? prev.webcamStream : undefined,
              watchingPeerId: presence.watchingPeerId ?? null,
              exposedPorts: presence.exposedPorts ?? [],
              totpEnabled: Boolean(presence.totpEnabled),
              screenStreams: presence.sharingScreen ? prev.screenStreams : {},
            };

            const nextApproved = { ...s.approvedWatchPeers };
            const nextDismissed = { ...s.dismissedWatchPeers };
            const nextHiddenSidebar = { ...s.hiddenSidebarWebcams };
            const nextHiddenChat = { ...s.hiddenChatWebcams };
            let nextWatching = s.watchingPeerId;
            let nextZoom = s.zoomedScreenTarget;

            if (justStartedWebcam) {
              delete nextHiddenSidebar[peerId];
              delete nextHiddenChat[peerId];
            }

            if (justStoppedSharing) {
              delete nextApproved[peerId];
              delete nextDismissed[peerId];
              if (nextWatching === peerId) {
                nextWatching = null;
                nextZoom = null;
              }
            } else if (justStartedSharing && !s.settings.ui.require_watch_approval) {
              nextApproved[peerId] = true;
              if (!nextWatching) nextWatching = peerId;
            }

            return {
              peers: { ...s.peers, [peerId]: updated },
              approvedWatchPeers: nextApproved,
              dismissedWatchPeers: nextDismissed,
              hiddenSidebarWebcams: nextHiddenSidebar,
              hiddenChatWebcams: nextHiddenChat,
              chatVideoCallOpen: justStartedWebcam ? true : s.chatVideoCallOpen,
              chatVideoSpotlightId:
                justStoppedWebcam && s.chatVideoSpotlightId === peerId
                  ? null
                  : s.chatVideoSpotlightId,
              watchingPeerId: nextWatching,
              zoomedScreenTarget: nextZoom,
            };
          });

          if (justStartedWebcam) {
            const lang = get().settings.ui.language === 'tr' ? 'tr' : 'en';
            get().showToast(
              lang === 'tr'
                ? `${presence.nickname} görüntülü görüşmeye katıldı.`
                : `${presence.nickname} turned on their camera.`,
            );
          }

          if (justStoppedSharing) {
            webrtcScreenStreamsBackup.delete(peerId);
            if (activeLlvRecvPeerId === peerId) {
              stopAllLlvRemotePlayers(null);
            }
            if (activeH265RecvPeerId === peerId) {
              stopAllH265Decoders(null);
            }
            if (activeScreenAudioPeerKey === `screen:${peerId}`) {
              syncWatchedScreenAudio(null);
            }
            if (!get().sharingScreen && !get().watchingPeerId) {
              stopStatsLoop();
            }
            pushPresence();
          }

          if (justStartedSharing) {
            const cur = get();
            if (!cur.settings.ui.require_watch_approval && cur.watchingPeerId === peerId) {
              trysteroEngine.ensureLowLatencyChannel(peerId);
              const caps = getCachedH265Capabilities();
              trysteroEngine
                .sendRdpCtrl(
                  {
                    type: 'watch_subscribe',
                    codec: cur.viewerPreferredCodec,
                    supportsNativeH265: caps.nativeWebRtcRecv,
                    supportsWebCodecsH265Dec: Boolean(caps.webCodecsDecodeCodec),
                    supportsWebCodecsH264Dec: webCodecsH264DecSupported,
                  },
                  peerId,
                )
                .catch(() => {});
              ensureStatsLoop();
              pushPresence();
            } else if (cur.settings.ui.require_watch_approval && cur.rdpControllingPeerId !== peerId) {
              get().showToast(`${presence.nickname} ekran paylaşımı başlattı — izlemek için onay verin.`);
            }
          }

          const st = get();
          if (st.settings.audio.ducking_enabled) {
            const someoneSpeaking = Object.values(st.peers).some((p) => p.speaking);
            duckingSetActive(someoneSpeaking || st.clutch).catch(() => {});
          }
        },
        onChat: (msg) => {
          const normalized: ChatPayload = msg.attachment
            ? {
                ...msg,
                attachment: {
                  ...msg.attachment,
                  localUrl: undefined,
                  savedPath: undefined,
                  transferStatus: msg.attachment.requiresAccept ? 'pending_accept' : 'transferring',
                  progressPct: 0,
                },
              }
            : msg;

          // Reconcile if file offer/chunks arrived slightly before chat payload
          const matchingTransfer = normalized.attachment
            ? fileTransferManager.findByChatMessage(normalized.id)[0]
            : undefined;
          if (normalized.attachment && matchingTransfer) {
            const pct =
              matchingTransfer.totalChunks > 0
                ? Math.min(100, Math.round((matchingTransfer.completedChunks / matchingTransfer.totalChunks) * 100))
                : 0;
            normalized.attachment.transferId = matchingTransfer.transferId;
            normalized.attachment.progressPct = matchingTransfer.status === 'completed' ? 100 : pct;
            normalized.attachment.savedPath = matchingTransfer.savedPath;
            normalized.attachment.localUrl = matchingTransfer.localUrl;
            normalized.attachment.transferStatus =
              matchingTransfer.status === 'completed'
                ? 'ready'
                : matchingTransfer.status === 'offered'
                  ? 'pending_accept'
                  : matchingTransfer.status === 'rejected'
                    ? 'rejected'
                    : matchingTransfer.status === 'cancelled'
                      ? 'cancelled'
                      : matchingTransfer.status === 'error'
                        ? 'error'
                        : 'transferring';
          }

          set((s) => ({
            chatMessages: [...s.chatMessages.slice(-249), normalized],
            unreadChatCount: s.activeTab === 'chat' ? 0 : s.unreadChatCount + 1,
          }));
        },
        onRdpCtrl: async (ctrl: RdpCtrlPayload, peerId: string) => {
          const st = get();
          if (ctrl.type === 'watch_subscribe') {
            if (!st.sharingScreen) return;
            const codec = ctrl.codec || 'auto';
            if (ctrl.qualityPreset) {
              viewerQualityPrefs.set(peerId, ctrl.qualityPreset);
              set({ broadcasterActiveQualityPreset: ctrl.qualityPreset });
            }
            if (ctrl.activeStreamIndices !== undefined) {
              viewerActiveStreamMasks.set(peerId, streamIndicesToMask(ctrl.activeStreamIndices));
            } else if (!viewerActiveStreamMasks.has(peerId)) {
              viewerActiveStreamMasks.set(peerId, 0xffffffff);
            }
            set((s) => ({
              streamViewers: s.streamViewers.includes(peerId)
                ? s.streamViewers
                : [...s.streamViewers, peerId],
            }));
            await subscribeViewerToLocalStream(peerId, codec, {
              supportsNativeH265: ctrl.supportsNativeH265,
              supportsWebCodecsH265Dec: ctrl.supportsWebCodecsH265Dec,
              supportsWebCodecsH264Dec: ctrl.supportsWebCodecsH264Dec,
            });
            syncGpuActiveStreamMask(true);
            ensureStatsLoop();
          } else if (ctrl.type === 'watch_active_streams') {
            if (!st.sharingScreen) return;
            const prevMask = viewerActiveStreamMasks.get(peerId) ?? 0xffffffff;
            const nextMask = streamIndicesToMask(ctrl.streamIndices);
            viewerActiveStreamMasks.set(peerId, nextMask);
            syncGpuActiveStreamMask();
            const newlyForViewer = (nextMask & ~prevMask) >>> 0;
            if (newlyForViewer !== 0 && rustGpuRunning) {
              if (nextMask === 0xffffffff) {
                await rdpGpuForceKeyframe(null).catch(() => {});
              } else if (Array.isArray(ctrl.streamIndices)) {
                for (const idx of ctrl.streamIndices) {
                  if (Number.isInteger(idx) && idx >= 0 && idx < 32 && ((newlyForViewer >>> idx) & 1) !== 0) {
                    await rdpGpuForceKeyframe(idx).catch(() => {});
                  }
                }
              }
            }
          } else if (ctrl.type === 'watch_unsubscribe') {
            viewerQualityPrefs.delete(peerId);
            viewerActiveStreamMasks.delete(peerId);
            await unsubscribeViewerFromLocalStream(peerId);
            set((s) => ({
              streamViewers: s.streamViewers.filter((id) => id !== peerId),
              broadcasterActiveQualityPreset: getEffectiveBroadcasterPresetId(),
            }));
            // 2FA sync: if the 2FA requester closed the stream, immediately close broadcaster's stream too!
            if (get().totpSessionPeerId === peerId) {
              await get().stopAllScreenShares();
              get().showToast('2FA oturumu kapatıldığı için yayın otomatik sonlandırıldı.');
            }
          } else if (ctrl.type === 'watch_codec_change') {
            if (!st.sharingScreen) return;
            const codec = ctrl.codec || 'auto';
            await subscribeViewerToLocalStream(peerId, codec, {
              supportsNativeH265: ctrl.supportsNativeH265,
              supportsWebCodecsH265Dec: ctrl.supportsWebCodecsH265Dec,
              supportsWebCodecsH264Dec: ctrl.supportsWebCodecsH264Dec,
            });
          } else if (ctrl.type === 'watch_quality_change') {
            if (!st.sharingScreen || !ctrl.qualityPreset) return;
            viewerQualityPrefs.set(peerId, ctrl.qualityPreset);
            const peerName = st.peers[peerId]?.nickname || 'İzleyici';
            await applyLiveBroadcasterQualityPreset(ctrl.qualityPreset, peerName);
          } else if (ctrl.type === 'llv_mode') {
            if (ctrl.active && ctrl.streams.length > 0) {
              trysteroEngine.ensureLowLatencyChannel(peerId);
              stopAllH265Decoders(null);
              stopAllLlvRemotePlayers(null);
              activeLlvRecvPeerId = peerId;
              const nextScreens: Record<string, RemoteScreenEntry> = {};
              const playout = computeAdaptivePlayoutTarget(
                get().networkStats.rttMs || 50,
                get().networkStats.jitterMs || 5,
                get().networkStats.packetLossPct || 0,
              );

              // Activate Hybrid Native Rust D3D11 Flip-Model Presenter whenever Rust MF decoder supports the codec!
              const useNativeD3D11 = canUseNativeDecoderFor(ctrl.codec as LowLatencyCodec);
              if (useNativeD3D11) {
                nativeRemoteRecvActive = true;
                setLocalStreamKeepAlive(true);
                await ensureLocalStreamSocket();
                set({ nativePlayerActive: true });
              }

              activeLlvReassembler = new LowLatencyFrameReassembler(
                (frame) => {
                  if (nativeRemoteRecvActive) {
                    const ipcPkt = encodeGpuIpcPacketFromParsed(frame);
                    if (sendLocalStreamPacket(STREAM_TAG_NATIVE_DECODE, ipcPkt)) {
                      return;
                    }
                  }
                  const slot =
                    llvRemotePlayers.get(frame.streamIdx) ?? llvRemotePlayers.values().next().value;
                  slot?.player.decodeFrame(frame);
                },
                (streamIdx) => {
                  if (nativeRemoteRecvActive) {
                    const nowMs = performance.now();
                    if (nowMs - lastNativePliAt >= playout.pliMinIntervalMs) {
                      lastNativePliAt = nowMs;
                      trysteroEngine
                        .sendRdpCtrl({ type: 'llv_keyframe_req', streamIdx }, peerId)
                        .catch(() => {});
                    }
                  }
                  const slot = llvRemotePlayers.get(streamIdx);
                  slot?.player.markPacketLoss();
                },
              );
              activeLlvReassembler.reassemblyTimeoutMs = playout.reassemblyTimeoutMs;
              activeLlvReassembler.reorderGraceMs = playout.reorderGraceMs;
              activeLlvReassembler.keyframeTimeoutMs = Math.max(160, playout.reassemblyTimeoutMs * 2);

              for (const info of ctrl.streams) {
                const playerKey = `remote:${peerId}:${info.streamKey}`;
                const player = new LowLatencyVideoPlayer(
                  info.streamIdx,
                  ctrl.codec as LowLatencyCodec,
                  (sIdx) => {
                    trysteroEngine
                      .sendRdpCtrl({ type: 'llv_keyframe_req', streamIdx: sIdx }, peerId)
                      .catch(() => {});
                  },
                  {
                    initialWidth: info.width || 1920,
                    initialHeight: info.height || 1080,
                    targetBufferMs: playout.bufferMs,
                  },
                );
                player.setPlayoutTuning({
                  bufferMs: playout.bufferMs,
                  pliMinIntervalMs: playout.pliMinIntervalMs,
                });
                lowLatencyPlayerRegistry.set(playerKey, player);
                llvRemotePlayers.set(info.streamIdx, {
                  streamKey: info.streamKey,
                  playerKey,
                  label: info.label,
                  monitorId: info.monitorId,
                  player,
                });
                nextScreens[info.streamKey] = {
                  streamKey: info.streamKey,
                  label: info.label,
                  stream: new MediaStream(),
                  monitorId: info.monitorId,
                  canvasPlayerKey: playerKey,
                  streamIdx: info.streamIdx,
                };
              }
              set((s) => {
                const peer = s.peers[peerId];
                if (!peer) return s;
                return {
                  peers: {
                    ...s.peers,
                    [peerId]: {
                      ...peer,
                      sharingScreen: true,
                      screenStreams: nextScreens,
                      screenCount: Object.keys(nextScreens).length,
                    },
                  },
                };
              });
              trysteroEngine.resetStatsBaseline();
              syncWatchedScreenAudio(peerId);
              ensureStatsLoop();
              trysteroEngine.sendRdpCtrl({ type: 'llv_keyframe_req' }, peerId).catch(() => {});
            } else if (activeLlvRecvPeerId === peerId) {
              stopAllLlvRemotePlayers(peerId);
              trysteroEngine.resetStatsBaseline();
              syncWatchedScreenAudio(peerId);
            }
          } else if (ctrl.type === 'llv_keyframe_req') {
            if (!st.sharingScreen || !llvBroadcasterViewers.has(peerId)) return;
            await rdpGpuForceKeyframe(
              typeof ctrl.streamIdx === 'number' ? ctrl.streamIdx : null,
            ).catch(() => {});
          } else if (ctrl.type === 'udp_media_offer') {
            // Viewer side: accept direct encrypted Rust-to-Rust UDP+FEC fast lane when Native D3D11 Player is active!
            if (isTauriEnv() && nativeRemoteRecvActive && activeLlvRecvPeerId === peerId) {
              try {
                const ans = await rdpUdpStart(ctrl.keyHex, ctrl.sessionId);
                udpSessionStarted = true;
                await rdpUdpProbe(ctrl.candidates, ctrl.port).catch(() => {});
                trysteroEngine
                  .sendRdpCtrl(
                    {
                      type: 'udp_media_answer',
                      port: ans.port,
                      candidates: ans.candidates,
                      sessionId: ans.session_id,
                    },
                    peerId,
                  )
                  .catch(() => {});
              } catch {
                // fallback seamlessly stays on hypo-llv + XOR-FEC
              }
            }
          } else if (ctrl.type === 'udp_media_answer') {
            if (isTauriEnv() && udpSessionStarted && llvBroadcasterViewers.has(peerId)) {
              udpDirectViewerPeerId = peerId;
              await rdpUdpProbe(ctrl.candidates, ctrl.port).catch(() => {});
            }
          } else if (ctrl.type === 'udp_media_stop') {
            if (udpDirectViewerPeerId === peerId) {
              udpDirectViewerPeerId = null;
              if (udpSessionStarted) {
                udpSessionStarted = false;
                await rdpUdpStop().catch(() => {});
                set({ udpDirectActive: false });
              }
              if (rustGpuRunning) {
                await rdpGpuForceKeyframe().catch(() => {});
              }
            }
          } else if (ctrl.type === 'h265_mode') {
            if (ctrl.active && ctrl.streams.length > 0) {
              stopAllH265Decoders(null);
              activeH265RecvPeerId = peerId;
              const nextScreens: Record<string, RemoteScreenEntry> = {};
              for (const info of ctrl.streams) {
                const dec = new H265StreamDecoder(
                  info.streamIdx,
                  (sIdx) => {
                    trysteroEngine
                      .sendRdpCtrl({ type: 'h265_keyframe_req', streamIdx: sIdx }, peerId)
                      .catch(() => {});
                  },
                  info.width || 1920,
                  info.height || 1080,
                );
                h265Decoders.set(info.streamIdx, {
                  streamKey: info.streamKey,
                  label: info.label,
                  monitorId: info.monitorId,
                  decoder: dec,
                });
                nextScreens[info.streamKey] = {
                  streamKey: info.streamKey,
                  label: info.label,
                  stream: dec.stream,
                  monitorId: info.monitorId,
                };
              }
              set((s) => {
                const peer = s.peers[peerId];
                if (!peer) return s;
                return {
                  peers: {
                    ...s.peers,
                    [peerId]: {
                      ...peer,
                      sharingScreen: true,
                      screenStreams: nextScreens,
                      screenCount: Object.keys(nextScreens).length,
                    },
                  },
                };
              });
              trysteroEngine.resetStatsBaseline();
              syncWatchedScreenAudio(peerId);
              ensureStatsLoop();
              trysteroEngine.sendRdpCtrl({ type: 'h265_keyframe_req' }, peerId).catch(() => {});
            } else if (activeH265RecvPeerId === peerId) {
              stopAllH265Decoders(peerId);
              trysteroEngine.resetStatsBaseline();
              syncWatchedScreenAudio(peerId);
            }
          } else if (ctrl.type === 'h265_keyframe_req') {
            if (!st.sharingScreen || !h265BroadcasterViewers.has(peerId)) return;
            if (typeof ctrl.streamIdx === 'number') {
              h265Encoders.get(ctrl.streamIdx)?.requestKeyFrame();
            } else {
              for (const enc of h265Encoders.values()) enc.requestKeyFrame();
            }
            nativeCaptureBridge.emitCachedFramesToTap();
          } else if (ctrl.type === 'stream_meta_update') {
            set((s) => {
              const peer = s.peers[peerId];
              if (!peer) return s;
              const nextStreams = { ...peer.screenStreams };
              const entries = Object.entries(nextStreams);
              if (entries.length === 1) {
                const [oldKey, entry] = entries[0];
                delete nextStreams[oldKey];
                nextStreams[ctrl.streamKey] = {
                  ...entry,
                  streamKey: ctrl.streamKey,
                  label: ctrl.label,
                  monitorId: ctrl.monitorId,
                };
              } else if (nextStreams[ctrl.streamKey]) {
                nextStreams[ctrl.streamKey] = {
                  ...nextStreams[ctrl.streamKey],
                  label: ctrl.label,
                  monitorId: ctrl.monitorId,
                };
              }
              return {
                peers: {
                  ...s.peers,
                  [peerId]: { ...peer, screenStreams: nextStreams },
                },
              };
            });
          } else if (ctrl.type === 'screen_request') {
            set({
              incomingScreenRequest: {
                peerId,
                requesterName: ctrl.requesterName || st.peers[peerId]?.nickname || 'Bir katılımcı',
              },
            });
          } else if (ctrl.type === 'screen_request_deny') {
            if (st.screenRequestPendingFor === peerId) {
              set({ screenRequestPendingFor: null });
            }
            get().showToast(ctrl.reason || 'Ekran paylaşımı talebi reddedildi.');
          } else if (ctrl.type === 'request') {
            set({
              incomingRdpRequest: {
                peerId,
                requesterName: ctrl.requesterName || st.peers[peerId]?.nickname || 'Bir katılımcı',
                wantKeyboard: ctrl.wantKeyboard,
                wantMouse: ctrl.wantMouse,
                wantClipboard: ctrl.wantClipboard,
                autoStartScreen: ctrl.autoStartScreen,
              },
            });
          } else if (ctrl.type === 'totp_unattended_request') {
            // Host-side verification of peer's 6-digit Google Authenticator code for unattended access
            const requesterName = ctrl.requesterName || st.peers[peerId]?.nickname || 'Katılımcı';
            try {
              await totpVerifyRemote(ctrl.code, ctrl.mode);
              if (!get().sharingScreen) {
                set({ activeTab: 'stage' });
                await get().startAllMonitorsShare(true);
              }
              set((s) => ({
                totpSessionPeerId: peerId,
                streamViewers: s.streamViewers.includes(peerId)
                  ? s.streamViewers
                  : [...s.streamViewers, peerId],
              }));
              await subscribeViewerToLocalStream(peerId, 'auto', {
                supportsWebCodecsH264Dec: true,
              });
              ensureStatsLoop();

              if (ctrl.mode === 'rdp') {
                const perms: RdpPermissions = {
                  allow_mouse: true,
                  allow_keyboard: true,
                  allow_clipboard: true,
                };
                const guard = await rdpGrantControl(peerId, requesterName, 'all', perms);
                set({ rdpHostGuard: guard });
                await trysteroEngine.sendRdpCtrl(
                  { type: 'grant', monitorId: guard.monitor_id, permissions: guard.permissions },
                  peerId,
                );
                ensureAutoClipboardLoop();
                pushPresence();
                get().showToast(`${requesterName} Authenticator ile gözetimsiz RDP başlattı (Kes: Ctrl+Alt+Esc).`);
              } else {
                await trysteroEngine.sendRdpCtrl({ type: 'totp_unattended_granted', mode: 'screen' }, peerId);
                get().showToast(`${requesterName} Authenticator ile ekran paylaşımını başlattı.`);
              }
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err);
              await trysteroEngine
                .sendRdpCtrl({ type: 'totp_unattended_denied', reason }, peerId)
                .catch(() => {});
            }
          } else if (ctrl.type === 'totp_unattended_granted') {
            trysteroEngine.ensureLowLatencyChannel(peerId);
            set((s) => ({
              totpRemoteModal: null,
              totpAuthError: null,
              totpBusy: false,
              approvedWatchPeers: { ...s.approvedWatchPeers, [peerId]: true },
              watchingPeerId: peerId,
              activeTab: 'stage',
            }));
            syncWatchedScreenAudio(peerId);
            ensureStatsLoop();
            pushPresence();
            get().showToast('Google Authenticator doğrulandı — bağlanıldı!');
          } else if (ctrl.type === 'totp_unattended_denied') {
            set({ totpBusy: false, totpAuthError: ctrl.reason || 'Authenticator kodu hatalı.' });
          } else if (ctrl.type === 'host_elevating') {
            const curPeer = get().peers[peerId];
            const zoomedKey = get().zoomedScreenTarget;
            let activeStreamIndices: number[] | null = null;
            if (zoomedKey && curPeer?.screenStreams[zoomedKey]) {
              const entry = curPeer.screenStreams[zoomedKey];
              const idx =
                typeof entry.streamIdx === 'number'
                  ? entry.streamIdx
                  : Object.keys(curPeer.screenStreams).indexOf(zoomedKey);
              if (idx >= 0) activeStreamIndices = [idx];
            }
            clearViewerElevationTimer();
            const hostNick = ctrl.hostNickname || curPeer?.nickname || 'Host';
            pendingViewerElevationResume = {
              resumeToken: ctrl.resumeToken,
              hostNickname: hostNick,
              expiresAt: ctrl.expiresAt,
              codec: get().viewerPreferredCodec || 'auto',
              qualityPreset:
                get().viewerPreferredQualityPreset || get().settings.rdp.quality_preset || 'smooth',
              activeStreamIndices,
              zoomedStreamKey: zoomedKey,
            };
            set({ rdpHostReconnectingName: hostNick });
            get().showToast(
              `${hostNick} Yönetici olarak yeniden başlatılıyor — RDP otomatik devam edecek...`,
            );
            const ttlMs = Math.max(5_000, ctrl.expiresAt - Date.now());
            viewerElevationExpiryTimer = window.setTimeout(() => {
              viewerElevationExpiryTimer = null;
              if (pendingViewerElevationResume?.resumeToken === ctrl.resumeToken) {
                pendingViewerElevationResume = null;
                set({ rdpHostReconnectingName: null });
              }
            }, ttlMs);
          } else if (ctrl.type === 'rdp_resume_ready') {
            const ticket = activeHostResumeTicket;
            if (
              !ticket ||
              ticket.resume_token !== ctrl.resumeToken ||
              Date.now() > ticket.expires_at_ms
            ) {
              return;
            }
            activeHostResumeTicket = null;
            resumeAuthSentPeers.clear();
            const chosenPreset =
              ctrl.qualityPreset || get().settings.rdp.quality_preset || 'smooth';
            viewerQualityPrefs.set(peerId, chosenPreset);
            viewerActiveStreamMasks.set(peerId, streamIndicesToMask(ctrl.activeStreamIndices));
            set({ broadcasterActiveQualityPreset: chosenPreset, activeTab: 'stage' });

            if (!get().sharingScreen) {
              if (ticket.share_target_kind === 'monitor' && ticket.share_monitor_id) {
                await get().startSingleMonitorShare(ticket.share_monitor_id, ticket.include_audio);
              } else if (ticket.share_target_kind === 'window' && ticket.share_hwnd) {
                await get().startWindowShare(ticket.share_hwnd, ticket.include_audio);
                if (!get().sharingScreen) {
                  await get().startAllMonitorsShare(ticket.include_audio);
                }
              } else {
                await get().startAllMonitorsShare(ticket.include_audio);
              }
            }

            set((s) => ({
              streamViewers: s.streamViewers.includes(peerId)
                ? s.streamViewers
                : [...s.streamViewers, peerId],
            }));
            await subscribeViewerToLocalStream(peerId, ctrl.codec || 'auto', {
              supportsNativeH265: ctrl.supportsNativeH265,
              supportsWebCodecsH265Dec: ctrl.supportsWebCodecsH265Dec,
              supportsWebCodecsH264Dec: ctrl.supportsWebCodecsH264Dec,
            });
            syncGpuActiveStreamMask(true);
            ensureStatsLoop();

            const guard = await rdpGrantControl(
              peerId,
              ticket.controller_name || st.peers[peerId]?.nickname || 'İzleyici',
              ticket.monitor_id || 'all',
              ticket.permissions,
            );
            lastReportedHostUipiKey = '';
            trysteroEngine.ensureRdpInputChannel(peerId);
            set({ rdpHostGuard: guard });
            await trysteroEngine
              .sendRdpCtrl(
                { type: 'grant', monitorId: guard.monitor_id, permissions: guard.permissions },
                peerId,
              )
              .catch(() => {});
            await trysteroEngine
              .sendRdpCtrl(
                {
                  type: 'uipi_status',
                  blocked: Boolean(guard.uipi_blocked),
                  windowTitle: guard.uipi_window_title ?? null,
                  hostIsAdmin: Boolean(guard.host_is_admin),
                },
                peerId,
              )
              .catch(() => {});
            ensureAutoClipboardLoop();
            pushPresence();
            get().showToast(
              `Yönetici modunda RDP otomatik devam ettirildi (${guard.controller_name || 'İzleyici'}).`,
            );
          } else if (ctrl.type === 'uipi_status') {
            if (st.rdpControllingPeerId === peerId) {
              const wasBlocked = st.rdpRemoteUipiBlocked;
              set({
                rdpRemoteUipiBlocked: Boolean(ctrl.blocked),
                rdpRemoteUipiWindowTitle: ctrl.windowTitle || null,
                rdpRemoteHostIsAdmin:
                  typeof ctrl.hostIsAdmin === 'boolean' ? ctrl.hostIsAdmin : st.rdpRemoteHostIsAdmin,
              });
              if (ctrl.blocked && !wasBlocked) {
                get().showToast(
                  `Host'ta Yönetici penceresi açık (${ctrl.windowTitle || 'Admin'}) — Windows UIPI tıklamaları engelliyor.`,
                );
              }
            }
          } else if (ctrl.type === 'grant') {
            trysteroEngine.ensureLowLatencyChannel(peerId);
            trysteroEngine.ensureRdpInputChannel(peerId);
            const resumedFromElevation = Boolean(pendingViewerElevationResume);
            const restoredZoom = pendingViewerElevationResume?.zoomedStreamKey ?? null;
            const restoredIndices = pendingViewerElevationResume?.activeStreamIndices ?? null;
            pendingViewerElevationResume = null;
            clearViewerElevationTimer();
            set((s) => ({
              rdpControllingPeerId: peerId,
              rdpControlPendingFor: null,
              rdpRemoteUipiBlocked: false,
              rdpRemoteUipiWindowTitle: null,
              rdpRemoteHostIsAdmin: null,
              rdpHostReconnectingName: null,
              totpRemoteModal: null,
              totpAuthError: null,
              totpBusy: false,
              approvedWatchPeers: { ...s.approvedWatchPeers, [peerId]: true },
              watchingPeerId: peerId,
              zoomedScreenTarget: resumedFromElevation ? restoredZoom : s.zoomedScreenTarget,
              activeTab: 'stage',
            }));
            const grantCaps = getCachedH265Capabilities();
            const curZoom = get().zoomedScreenTarget;
            let activeIndices = restoredIndices;
            if (!resumedFromElevation && curZoom) {
              const p = get().peers[peerId];
              const entry = p?.screenStreams[curZoom];
              const idx =
                typeof entry?.streamIdx === 'number'
                  ? entry.streamIdx
                  : Object.keys(p?.screenStreams ?? {}).indexOf(curZoom);
              activeIndices = idx >= 0 ? [idx] : null;
            }
            trysteroEngine
              .sendRdpCtrl(
                {
                  type: 'watch_subscribe',
                  codec: get().viewerPreferredCodec,
                  qualityPreset: get().viewerPreferredQualityPreset,
                  activeStreamIndices: activeIndices,
                  supportsNativeH265: grantCaps.nativeWebRtcRecv,
                  supportsWebCodecsH265Dec: Boolean(grantCaps.webCodecsDecodeCodec),
                  supportsWebCodecsH264Dec: webCodecsH264DecSupported,
                },
                peerId,
              )
              .catch(() => {});
            syncWatchedScreenAudio(peerId);
            ensureStatsLoop();
            ensureAutoClipboardLoop();
            pushPresence();
            get().showToast(
              resumedFromElevation
                ? 'Host Yönetici modunda bağlandı — RDP kaldığı yerden devam ediyor!'
                : 'RDP bağlantısı aktif.',
            );
          } else if (ctrl.type === 'deny') {
            set({ rdpControlPendingFor: null });
            get().showToast(ctrl.reason || 'Uzak kontrol isteği reddedildi.');
          } else if (ctrl.type === 'revoke') {
            // Viewer side: host revoked our control
            if (st.rdpControllingPeerId === peerId) {
              set({
                rdpControllingPeerId: null,
                rdpRemoteUipiBlocked: false,
                rdpRemoteUipiWindowTitle: null,
                rdpRemoteHostIsAdmin: null,
              });
              stopAutoClipboardLoop();
              get().showToast(ctrl.reason || 'Uzak kontrol sonlandırıldı.');
            }
            // Host side: controller voluntarily left RDP -> revoke Rust guard, and if 2FA session, stop broadcast!
            if (st.rdpHostGuard.controller_peer_id === peerId) {
              const guard = await rdpRevokeControl();
              lastReportedHostUipiKey = '';
              set({ rdpHostGuard: guard });
              stopAutoClipboardLoop();
              pushPresence();
            }
            if (get().totpSessionPeerId === peerId) {
              await get().stopAllScreenShares();
              get().showToast('2FA RDP oturumu kapatıldığı için yayın otomatik sonlandırıldı.');
            }
          } else if (ctrl.type === 'clipboard') {
            if (ctrl.text && ctrl.text !== lastSyncedClipText) {
              lastSyncedClipText = ctrl.text;
              if (st.rdpHostGuard.active && st.rdpHostGuard.controller_peer_id === peerId) {
                await rdpClipboardWrite(peerId, ctrl.text).catch(() => {});
                lastClipSeq = await rdpClipboardSeq().catch(() => lastClipSeq);
              } else if (st.rdpControllingPeerId === peerId) {
                await rdpClipboardWriteLocal(ctrl.text).catch(() => {});
                lastClipSeq = await rdpClipboardSeq().catch(() => lastClipSeq);
              }
            }
          } else if (ctrl.type === 'clipboard_request') {
            if (st.rdpHostGuard.active && st.rdpHostGuard.controller_peer_id === peerId) {
              try {
                const txt = await rdpClipboardRead();
                if (txt) {
                  lastSyncedClipText = txt;
                  await trysteroEngine.sendRdpCtrl({ type: 'clipboard', text: txt }, peerId);
                }
              } catch {
                // ignore
              }
            }
          }
        },
        onRdpInput: (event, peerId) => {
          // Coalesce high-frequency mouse_move events while preserving exact FIFO order for clicks/keys/releases!
          if (event.kind === 'mouse_move') {
            rdpPendingMove = { peerId, event };
          } else {
            if (rdpPendingMove && rdpPendingMove.peerId === peerId) {
              rdpCriticalInputQueue.push(rdpPendingMove);
              rdpPendingMove = null;
            }
            if (rdpCriticalInputQueue.length < 256) {
              rdpCriticalInputQueue.push({ peerId, event });
            }
          }
          if (rdpInputPumping) return;
          rdpInputPumping = true;
          void (async () => {
            try {
              while (rdpCriticalInputQueue.length > 0 || rdpPendingMove !== null) {
                const next =
                  rdpCriticalInputQueue.length > 0
                    ? rdpCriticalInputQueue.shift()!
                    : (() => {
                        const m = rdpPendingMove!;
                        rdpPendingMove = null;
                        return m;
                      })();
                try {
                  const res = await rdpInjectInput(next.peerId, next.event);
                  if (res) {
                    const key = `${res.uipi_blocked ? 1 : 0}|${res.host_is_admin ? 1 : 0}|${res.uipi_window_title || ''}`;
                    if (key !== lastReportedHostUipiKey) {
                      lastReportedHostUipiKey = key;
                      set((s) => ({
                        rdpHostGuard: {
                          ...s.rdpHostGuard,
                          host_is_admin: res.host_is_admin,
                          uipi_blocked: res.uipi_blocked,
                          uipi_window_title: res.uipi_window_title,
                        },
                      }));
                      trysteroEngine
                        .sendRdpCtrl(
                          {
                            type: 'uipi_status',
                            blocked: res.uipi_blocked,
                            windowTitle: res.uipi_window_title,
                            hostIsAdmin: res.host_is_admin,
                          },
                          next.peerId,
                        )
                        .catch(() => {});
                    }
                  }
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  if (msg.includes('RDP kontrol izni aktif değil')) {
                    const now = Date.now();
                    if (!get().rdpHostGuard.active && now - lastUnauthorizedRevokeAt > 2000) {
                      lastUnauthorizedRevokeAt = now;
                      trysteroEngine
                        .sendRdpCtrl({ type: 'revoke', reason: 'RDP oturumu Host üzerinde aktif değil' }, next.peerId)
                        .catch(() => {});
                    }
                  }
                }
              }
            } finally {
              rdpInputPumping = false;
            }
          })();
        },
        onFileMeta: (meta, peerId) => {
          const st = get();
          const allowAuto =
            st.settings.rdp.allow_drag_drop_files &&
            st.rdpHostGuard.active &&
            st.rdpHostGuard.controller_peer_id === peerId;
          fileTransferManager.handleIncomingMeta(meta, peerId, st.settings.files.download_dir, allowAuto);
          if (meta.type === 'offer') {
            const overLimit = meta.size > CHAT_AUTO_ACCEPT_LIMIT_BYTES;
            if (meta.chatMessageId) {
              if (overLimit) {
                get().showToast(`${meta.senderName} büyük dosya gönderdi (${meta.filename}) — sohbette onaylayın.`);
              }
            } else {
              get().showToast(
                meta.autoAccept && allowAuto
                  ? `RDP Sürükle-Bırak: ${meta.filename} Masaüstüne aktarılıyor...`
                  : `${meta.senderName} dosya gönderiyor: ${meta.filename}`,
              );
            }
          }
        },
        onFileChunk: (chunk, peerId, meta) => {
          fileTransferManager.handleIncomingChunk(chunk, peerId, meta);
        },
        onFileAck: (ack) => {
          fileTransferManager.handleIncomingAck(ack);
        },
        onVnetCtrl: async (ctrl, peerId) => {
          await virtualNetworkManager.handleRemoteCtrl(ctrl, peerId);
          get().refreshVnetStatus();
        },
        onVnetData: async (bytes, peerId, connId, seq) => {
          await virtualNetworkManager.handleRemoteData(bytes, connId, seq, peerId);
        },
        onVnetIpPacket: async (packet) => {
          if (get().vnicStatus.active) {
            await vnicInjectPacket(packet).catch(() => {});
          }
        },
        onH265Packet: (packet: Uint8Array, peerId: string) => {
          if (activeH265RecvPeerId !== peerId) return;
          const parsed = parseH265Packet(packet);
          if (!parsed) return;
          const slot = h265Decoders.get(parsed.streamIdx) ?? h265Decoders.values().next().value;
          slot?.decoder.decodePacket(parsed);
        },
        onLowLatencyVideoPacket: (packet: Uint8Array, peerId: string) => {
          if (activeLlvRecvPeerId !== peerId || !activeLlvReassembler) return;
          activeLlvReassembler.pushFragment(packet);
        },
        onLowLatencyChannelOpen: (peerId: string) => {
          if (get().sharingScreen && llvBroadcasterViewers.has(peerId)) {
            rdpGpuForceKeyframe().catch(() => {});
          }
        },
        onRoomError: (err) => {
          console.warn('[HYPO-RoomError]', err);
          const st = get();
          if (!st.connected) return;
          const code = (err as { code?: string })?.code;
          if (code === 'peer-connect-failed') {
            const connectedCount = trysteroEngine.getConnectedPeerIds().length;
            const turnConfigured = Boolean((err as { turnConfigured?: boolean })?.turnConfigured);
            if (connectedCount === 0) {
              const nextAttempt = st.p2pRetryCount + 1;
              if (nextAttempt <= 5) {
                const delayMs = Math.round(1600 + Math.random() * 900 + (nextAttempt - 1) * 1100);
                const diagMsg = `Eş bulundu ancak NAT/güvenlik duvarı engelledi — doğrudan P2P tekrar deneniyor (${nextAttempt}/5)...`;
                set({ p2pRetryCount: nextAttempt, p2pRetrying: true, lastConnectionDiag: diagMsg });
                if (nextAttempt === 1) {
                  get().showToast(diagMsg);
                }
                clearP2pRetryTimer();
                p2pRetryTimer = window.setTimeout(() => {
                  p2pRetryTimer = null;
                  if (get().connected && trysteroEngine.getConnectedPeerIds().length === 0) {
                    void get().retryRoomDiscovery(false);
                  }
                }, delayMs);
              } else {
                const failMsg = turnConfigured
                  ? 'P2P ve özel TURN bağlantısı başarısız oldu — TURN ayarlarını kontrol edin veya "Yeniden Ara" deneyin.'
                  : 'Doğrudan P2P NAT geçişi başarısız (katı CGNAT/mobil ağ). "Yeniden Ara" deneyin veya Ayarlar → Genel\'den özel TURN ekleyin.';
                set({ p2pRetrying: false, lastConnectionDiag: failMsg });
                get().showToast(failMsg);
              }
            } else {
              set({
                lastConnectionDiag:
                  'Yeni bir eş bulundu ancak katı NAT nedeniyle doğrudan P2P kurulamadı.',
              });
            }
          } else if (code === 'relay-failed') {
            const connectedCount = trysteroEngine.getConnectedPeerIds().length;
            if (connectedCount === 0 && st.settings.auto_failover && !p2pRelayFailoverAttempted) {
              p2pRelayFailoverAttempted = true;
              const nextStrat = trysteroEngine.getNextFallbackStrategy(st.activeStrategy);
              const msg = `${st.activeStrategy.toUpperCase()} sinyalleme erişilemiyor — ${nextStrat.toUpperCase()} yedeğine geçiliyor...`;
              set({ lastConnectionDiag: msg, p2pRetrying: true });
              get().showToast(msg);
              void get().retryRoomDiscovery(true);
            } else {
              set({
                lastConnectionDiag: `${st.activeStrategy.toUpperCase()} sinyalleme sunucularına ulaşılamadı. İnterneti veya protokolü kontrol edin.`,
              });
            }
          }
        },
        onWhiteboard: (payload: WhiteboardPayload, peerId: string) => {
          const st = get();
          const peerName = st.peers[peerId]?.nickname || 'Katılımcı';
          if (payload.type === 'sync_request') {
            if (st.whiteboardImage || st.whiteboardOps.length > 0) {
              trysteroEngine
                .sendWhiteboard(
                  { type: 'sync_state', image: st.whiteboardImage, ops: st.whiteboardOps },
                  peerId,
                )
                .catch(() => {});
            }
            return;
          }
          if (payload.type === 'sync_state') {
            set((s) => ({
              whiteboardImage: payload.image ?? s.whiteboardImage,
              whiteboardOps: payload.ops.length > 0 ? payload.ops : s.whiteboardOps,
              whiteboardHasActivity:
                s.activeTab !== 'whiteboard' && (Boolean(payload.image) || payload.ops.length > 0)
                  ? true
                  : s.whiteboardHasActivity,
            }));
            return;
          }
          if (payload.type === 'op') {
            set((s) => ({
              whiteboardOps: s.whiteboardOps.some((o) => o.id === payload.op.id)
                ? s.whiteboardOps
                : [...s.whiteboardOps.slice(-499), payload.op],
              whiteboardHasActivity: s.activeTab !== 'whiteboard' ? true : s.whiteboardHasActivity,
              whiteboardLastActor: payload.op.authorName || peerName,
            }));
          } else if (payload.type === 'undo') {
            set((s) => ({
              whiteboardOps: s.whiteboardOps.filter((o) => o.id !== payload.opId),
              whiteboardHasActivity: s.activeTab !== 'whiteboard' ? true : s.whiteboardHasActivity,
              whiteboardLastActor: payload.actorName || peerName,
            }));
          } else if (payload.type === 'clear') {
            set((s) => ({
              whiteboardOps: [],
              whiteboardImage: payload.clearImage ? null : s.whiteboardImage,
              whiteboardHasActivity: s.activeTab !== 'whiteboard' ? true : s.whiteboardHasActivity,
              whiteboardLastActor: payload.actorName || peerName,
            }));
          } else if (payload.type === 'set_image') {
            set((s) => ({
              whiteboardImage: payload.image,
              whiteboardHasActivity: s.activeTab !== 'whiteboard' ? true : s.whiteboardHasActivity,
              whiteboardLastActor: payload.image.authorName || peerName,
            }));
          }
        },
      });

      unsubFiles?.();
      unsubFiles = fileTransferManager.subscribe((transfers) => {
        set((s) => {
          let changed = false;
          const nextMsgs = s.chatMessages.map((m) => {
            if (!m.attachment) return m;
            const related = transfers.filter((t) => t.chatMessageId === m.id);
            if (related.length === 0) return m;

            // Receiver sees their single incoming transfer; sender sees aggregated progress across recipients
            const recv = related.find((t) => t.direction === 'receive');
            const target = recv ?? related[0];
            const pct = recv
              ? recv.status === 'completed'
                ? 100
                : recv.totalChunks > 0
                  ? Math.min(100, Math.round((recv.completedChunks / recv.totalChunks) * 100))
                  : 0
              : Math.round(
                  related.reduce((acc, t) => {
                    const p =
                      t.status === 'completed'
                        ? 100
                        : t.totalChunks > 0
                          ? Math.min(100, (t.completedChunks / t.totalChunks) * 100)
                          : 0;
                    return acc + p;
                  }, 0) / related.length,
                );

            const status: ChatAttachmentMeta['transferStatus'] = recv
              ? recv.status === 'completed'
                ? 'ready'
                : recv.status === 'offered'
                  ? 'pending_accept'
                  : recv.status === 'rejected'
                    ? 'rejected'
                    : recv.status === 'cancelled'
                      ? 'cancelled'
                      : recv.status === 'error'
                        ? 'error'
                        : 'transferring'
              : related.every((t) => t.status === 'completed')
                ? 'ready'
                : related.some((t) => t.status === 'transferring' || t.status === 'verifying')
                  ? 'transferring'
                  : related.every((t) => t.status === 'rejected')
                    ? 'rejected'
                    : related.every((t) => t.status === 'cancelled')
                      ? 'cancelled'
                      : m.attachment.requiresAccept
                        ? 'pending_accept'
                        : 'ready';

            const nextAtt: ChatAttachmentMeta = {
              ...m.attachment,
              transferId: target.transferId,
              progressPct: pct,
              transferStatus: status,
              savedPath: recv?.savedPath ?? m.attachment.savedPath,
              localUrl: recv?.localUrl ?? m.attachment.localUrl,
            };

            if (
              nextAtt.progressPct !== m.attachment.progressPct ||
              nextAtt.transferStatus !== m.attachment.transferStatus ||
              nextAtt.savedPath !== m.attachment.savedPath ||
              nextAtt.localUrl !== m.attachment.localUrl ||
              nextAtt.transferId !== m.attachment.transferId
            ) {
              changed = true;
              return { ...m, attachment: nextAtt };
            }
            return m;
          });

          return changed ? { transfers, chatMessages: nextMsgs } : { transfers };
        });
      });

      // Expose lightweight read-only telemetry helper for diagnostics/testing
      if (typeof window !== 'undefined') {
        (window as unknown as Record<string, unknown>).__hypoTelemetry = () => {
          const cur = get();
          const remotePlayers = Array.from(llvRemotePlayers.values()).map((e) => ({
            streamKey: e.streamKey,
            ...e.player.getStats(),
          }));
          return {
            connected: cur.connected,
            roomId: cur.roomId,
            admissionState: cur.admissionState,
            activeStrategy: cur.activeStrategy,
            connectionRoute: cur.connectionRoute,
            peerIds: Object.keys(cur.peers),
            sharingScreen: cur.sharingScreen,
            localScreenCount: cur.localScreens.length,
            watchingPeerId: cur.watchingPeerId,
            qualityPreset: cur.sharingScreen
              ? cur.broadcasterActiveQualityPreset
              : cur.viewerPreferredQualityPreset,
            viewerQualityPreset: cur.viewerPreferredQualityPreset,
            broadcasterQualityPreset: cur.broadcasterActiveQualityPreset,
            networkStats: cur.networkStats,
            rateState: rustGpuRateState,
            lastGpuError: lastRustGpuError,
            fecRecovered: activeLlvReassembler?.fecRecoveredCount ?? 0,
            remotePlayers,
          };
        };
      }

      unsubNative?.();
      unsubNative = await subscribeNativeEvents({
        onPtt: (pressed) => {
          set({ pttActive: pressed });
          voicePipeline.setPttPressed(pressed);
        },
        onHotkeyAction: (action) => {
          if (action === 'toggle_mute') get().toggleMute();
          else if (action === 'toggle_deafen') get().toggleDeafen();
          else if (action === 'toggle_clutch') get().toggleClutch();
          else if (action === 'toggle_overlay') get().toggleOverlay();
        },
        onRdpKillSwitch: (guardStatus) => {
          const prevCtrl = get().rdpHostGuard.controller_peer_id;
          set({ rdpHostGuard: guardStatus });
          stopAutoClipboardLoop();
          if (prevCtrl) {
            trysteroEngine
              .sendRdpCtrl({ type: 'revoke', reason: 'Host Ctrl+Alt+Esc acil kesme tuşuna bastı' }, prevCtrl)
              .catch(() => {});
          }
          get().showToast('Acil Kısayol (Ctrl+Alt+Esc): Uzak masaüstü kontrolü anında kesildi!');
          pushPresence();
        },
        onVnetDiagnostic: (diag) => {
          set((s) => ({
            vnetDiagnostics: [diag, ...s.vnetDiagnostics.filter((d) => d.port !== diag.port)].slice(0, 6),
          }));
          get().showToast(diag.message);
        },
      });

      // 1) Seamless RDP Auto-Resume across "Yönetici Olarak Başlat" (UAC Admin Relaunch):
      // One-time atomic ticket consumes & deletes `rdp_resume.json` immediately on boot, rejoins
      // the active room, authenticates with Viewer via `rdp_resume_auth`, and restores screen + RDP!
      const resumeTicket = await rdpConsumeResumeTicket().catch(() => null);
      if (
        resumeTicket &&
        resumeTicket.room_id.trim().length > 0 &&
        resumeTicket.resume_token.trim().length > 0 &&
        Date.now() <= resumeTicket.expires_at_ms &&
        !get().connected
      ) {
        activeHostResumeTicket = resumeTicket;
        resumeAuthSentPeers.clear();
        startupAutoJoinAttempted = true;
        set({ activeTab: 'stage' });
        const ttlMs = Math.max(5_000, resumeTicket.expires_at_ms - Date.now());
        window.setTimeout(() => {
          if (activeHostResumeTicket?.resume_token === resumeTicket.resume_token) {
            activeHostResumeTicket = null;
            resumeAuthSentPeers.clear();
          }
        }, ttlMs);
        void get()
          .joinRoom(
            resumeTicket.room_id,
            loaded.room_password || '',
            (resumeTicket.signaling_strategy as SignalingStrategy) || loaded.signaling_strategy,
          )
          .catch((err) => {
            activeHostResumeTicket = null;
            resumeAuthSentPeers.clear();
            get().showToast(
              `Yönetici modunda odaya yeniden bağlanılamadı: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        return;
      }

      // 2) Auto-join last connected room on app launch (if peers are already present, HYPO automatically
      // enters waiting-room approval and sends a join request; if empty, connects directly!).
      if (
        !startupAutoJoinAttempted &&
        loaded.auto_join_last_room &&
        loaded.has_joined_room &&
        loaded.nickname_configured !== false &&
        loaded.last_room.trim().length > 0 &&
        !get().connected
      ) {
        startupAutoJoinAttempted = true;
        void get()
          .joinRoom(loaded.last_room, loaded.room_password || '', loaded.signaling_strategy)
          .catch((err) => {
            get().showToast(
              `Son odaya otomatik bağlanılamadı: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      }
    },

    setActiveTab: (activeTab) =>
      set((s) => ({
        activeTab,
        whiteboardHasActivity: activeTab === 'whiteboard' ? false : s.whiteboardHasActivity,
        unreadChatCount: activeTab === 'chat' ? 0 : s.unreadChatCount,
      })),
    setShowSettings: (showSettings, section) =>
      set((s) => ({
        showSettings,
        settingsSection: section ?? s.settingsSection,
      })),
    setSettingsSection: (settingsSection) => set({ settingsSection }),
    setMobileSidebarOpen: (mobileSidebarOpen) => set({ mobileSidebarOpen }),

    showToast: (msg) => {
      if (toastTimer) window.clearTimeout(toastTimer);
      set({ toast: msg });
      toastTimer = window.setTimeout(() => set({ toast: null }), 4500);
    },

    patchSettings: async (patch) => {
      const prevSettings = get().settings;
      const updated = await settingsPatch(patch);
      // Broadcaster codec stays automatic best ('auto')
      setPreferredVideoCodec('auto');
      applyUiPreferencesToDom(updated.ui);
      const totpStatus = 'security' in patch ? await totpGetStatus() : get().totpStatus;
      set({ settings: updated, totpStatus });

      // Live mid-stream quality preset sync (viewer sends to broadcaster; local preview updates immediately)
      const rdpPatch = patch.rdp as Partial<AppSettings['rdp']> | undefined;
      if (
        rdpPatch?.quality_preset &&
        rdpPatch.quality_preset !== prevSettings.rdp.quality_preset
      ) {
        const nextPresetId = updated.rdp.quality_preset || 'smooth';
        set({ viewerPreferredQualityPreset: nextPresetId });
        if (get().sharingScreen && viewerQualityPrefs.size === 0) {
          await applyLiveBroadcasterQualityPreset(nextPresetId);
        }
      }
      if (get().micReady) {
        const needsReinit = await voicePipeline.updateSettings(updated.audio);
        if (needsReinit) {
          try {
            const newStream = await voicePipeline.initMicrophone(updated.audio, (speaking, level) => {
              const prev = get().speaking;
              set({ speaking, micLevel: level });
              if (prev !== speaking) pushPresence();
            });
            pendingLocalMicStream = newStream;
            if (get().connected && get().admissionState === 'admitted') {
              trysteroEngine.publishStream(newStream, { kind: 'voice', label: updated.nickname });
            }
          } catch (err) {
            get().showToast(`Mikrofon güncellenemedi: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      if (get().connected) pushPresence();
    },

    resetSettings: async () => {
      const defaults = await settingsReset();
      setPreferredVideoCodec('auto');
      applyUiPreferencesToDom(defaults.ui);
      set({ settings: defaults });
    },

    refreshAudioDevices: async () => {
      try {
        const { inputs, outputs } = await VoicePipeline.enumerateDevices();
        set({ audioInputs: inputs, audioOutputs: outputs });
      } catch {
        // ignore
      }
    },

    toggleMicTest: async () => {
      const next = !get().micTestEnabled;
      if (next && !get().micReady) {
        try {
          const micStream = await voicePipeline.initMicrophone(get().settings.audio, (speaking, level) => {
            set({ speaking, micLevel: level });
          });
          pendingLocalMicStream = micStream;
          set({ micReady: true });
          await get().refreshAudioDevices();
        } catch (err) {
          get().showToast(`Mikrofon açılamadı: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
      }
      voicePipeline.setMicTestEnabled(next);
      set({ micTestEnabled: next });
    },

    refreshVideoDevices: async () => {
      try {
        const videoInputs = await webcamManager.listVideoInputs();
        set({ videoInputs });
      } catch {
        // ignore
      }
    },

    setSelectedWebcamDevice: async (deviceId) => {
      saveWebcamDeviceId(deviceId);
      set({ selectedWebcamDeviceId: deviceId });
      if (get().webcamActive) {
        await get().startWebcam({ deviceId });
      }
    },

    startWebcam: async (options) => {
      const st = get();
      const lang = st.settings.ui.language === 'tr' ? 'tr' : 'en';
      if (!st.connected || st.admissionState !== 'admitted') {
        st.showToast(
          lang === 'tr'
            ? 'Görüntülü görüşme için önce bir odaya bağlanın.'
            : 'Join a room first to start a video call.',
        );
        return;
      }
      if (st.webcamBusy) return;

      // Unlock mobile WebAudio playback synchronously inside the user gesture
      voicePipeline.unlockAudio();
      const wasActive = st.webcamActive;
      if (wasActive) {
        trysteroEngine.prepareWebcamTrackSwap();
      }
      set({ webcamBusy: true });

      try {
        const requestedDeviceId =
          options?.deviceId !== undefined ? options.deviceId : st.selectedWebcamDeviceId;
        const requestedFacing = options?.facingMode ?? st.webcamFacingMode;
        const result = await webcamManager.start({
          facingMode: requestedFacing,
          deviceId: requestedDeviceId,
          strictFacingMode: Boolean(options?.facingMode && requestedDeviceId === null),
          onEnded: () => {
            get().stopWebcam();
          },
        });

        const meta: StreamMeta = {
          kind: 'webcam',
          streamKey: 'webcam',
          label: get().settings.nickname,
        };

        if (wasActive) {
          await trysteroEngine.replaceWebcamStream(result.stream, meta);
        } else {
          trysteroEngine.publishStream(result.stream, meta, null, { demandDriven: false });
        }

        const selfId = trysteroEngine.selfId;
        set((s) => {
          const nextHiddenSidebar = { ...s.hiddenSidebarWebcams };
          const nextHiddenChat = { ...s.hiddenChatWebcams };
          delete nextHiddenSidebar[selfId];
          delete nextHiddenChat[selfId];
          return {
            webcamActive: true,
            webcamBusy: false,
            webcamFacingMode: result.facingMode,
            selectedWebcamDeviceId: result.deviceId ?? s.selectedWebcamDeviceId,
            localWebcamStream: result.stream,
            hiddenSidebarWebcams: nextHiddenSidebar,
            hiddenChatWebcams: nextHiddenChat,
            chatVideoCallOpen: true,
          };
        });

        pushPresence();
        void get().refreshVideoDevices();
      } catch (err) {
        set({ webcamBusy: false });
        if (!webcamManager.isActive() && wasActive) {
          get().stopWebcam();
        }
        get().showToast(formatWebcamError(err, lang));
      }
    },

    stopWebcam: () => {
      const wasActive = get().webcamActive || Boolean(get().localWebcamStream);
      trysteroEngine.unpublishStream('webcam');
      webcamManager.stop();
      const selfId = trysteroEngine.selfId;
      set((s) => ({
        webcamActive: false,
        webcamBusy: false,
        localWebcamStream: null,
        chatVideoSpotlightId: s.chatVideoSpotlightId === selfId ? null : s.chatVideoSpotlightId,
      }));
      if (wasActive) {
        pushPresence();
      }
    },

    toggleWebcam: async () => {
      if (get().webcamActive) {
        get().stopWebcam();
      } else {
        await get().startWebcam();
      }
    },

    switchWebcamCamera: async () => {
      const st = get();
      if (!st.webcamActive || st.webcamBusy) return;
      const devices = st.videoInputs.length > 0 ? st.videoInputs : await webcamManager.listVideoInputs();
      if (devices.length > 0 && st.videoInputs.length === 0) {
        set({ videoInputs: devices });
      }

      // On mobile phones/tablets, toggle front ('user') <-> rear ('environment') camera via facingMode
      if (isLikelyMobileDevice() || devices.length <= 1) {
        const nextFacing: WebcamFacingMode = st.webcamFacingMode === 'user' ? 'environment' : 'user';
        await get().startWebcam({ facingMode: nextFacing, deviceId: null });
        return;
      }

      // On desktop with multiple webcams, cycle to the next available camera device
      const currentIdx = devices.findIndex((d) => d.deviceId === st.selectedWebcamDeviceId);
      const nextDevice = devices[(currentIdx + 1) % devices.length];
      if (nextDevice) {
        saveWebcamDeviceId(nextDevice.deviceId);
        await get().startWebcam({ deviceId: nextDevice.deviceId });
      }
    },

    toggleSidebarWebcamHidden: (id) => {
      set((s) => {
        const next = { ...s.hiddenSidebarWebcams };
        if (next[id]) delete next[id];
        else next[id] = true;
        return { hiddenSidebarWebcams: next };
      });
    },

    setSidebarWebcamHidden: (id, hidden) => {
      set((s) => {
        const next = { ...s.hiddenSidebarWebcams };
        if (hidden) next[id] = true;
        else delete next[id];
        return { hiddenSidebarWebcams: next };
      });
    },

    toggleChatWebcamHidden: (id) => {
      set((s) => {
        const next = { ...s.hiddenChatWebcams };
        if (next[id]) delete next[id];
        else next[id] = true;
        return {
          hiddenChatWebcams: next,
          chatVideoSpotlightId: next[id] && s.chatVideoSpotlightId === id ? null : s.chatVideoSpotlightId,
        };
      });
    },

    showAllHiddenChatWebcams: () => {
      set({ hiddenChatWebcams: {} });
    },

    setChatVideoCallOpen: (open) => {
      set({ chatVideoCallOpen: open });
    },

    setChatVideoSpotlightId: (id) => {
      set({ chatVideoSpotlightId: id });
    },

    joinRoom: async (roomId, password, strategy) => {
      const cleanRoom = roomId.trim();
      if (!cleanRoom) {
        get().showToast('Lütfen bir oda adı girin.');
        return;
      }
      const st = get();
      const chosenStrat = strategy ?? st.settings.signaling_strategy;

      let micStream: MediaStream | null = null;
      try {
        micStream = await voicePipeline.initMicrophone(st.settings.audio, (speaking, level) => {
          const prev = get().speaking;
          set({ speaking, micLevel: level });
          if (prev !== speaking) pushPresence();
        });
        pendingLocalMicStream = micStream;
        set({ micReady: true });
        await get().refreshAudioDevices();
      } catch (err) {
        get().showToast(
          `Mikrofon açılamadı (dinleyici modunda bağlanılıyor): ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      clearBootstrapTimer();
      clearAuthRetryTimer();
      clearP2pRetryTimer();
      clearRoutePollTimer();
      p2pRelayFailoverAttempted = false;
      selfBootstrapAdmitted = false;
      peerAuthState.clear();
      activeRoomPassword = password || '';
      selfJoinedAt = Date.now();

      // Zero-Knowledge Relay Connect: real password is NEVER passed to Nostr/MQTT/Torrent!
      // Set roomId BEFORE connect() so instant peer handshakes never see an empty roomId.
      set({
        roomId: cleanRoom,
        admissionState: 'checking',
        connectionRoute: 'none',
        p2pRetryCount: 0,
        p2pRetrying: false,
        lastConnectionDiag: null,
        pendingJoinRequests: {},
        peers: {},
        approvedWatchPeers: {},
        dismissedWatchPeers: {},
      });

      let activeStrategy: SignalingStrategy;
      try {
        activeStrategy = await trysteroEngine.connect({
          roomId: cleanRoom,
          strategy: chosenStrat,
          autoFailover: st.settings.auto_failover,
          iceServers: st.settings.ice_servers,
        });
      } catch (err) {
        set({ connected: false, admissionState: 'idle', roomId: '' });
        throw err;
      }

      // Preserve active Wintun IP if virtual adapter is already up so OS IP and advertised virtualIp NEVER diverge!
      const curVnic = get().vnicStatus;
      const stableVirtualIp =
        curVnic.active && curVnic.ip_address
          ? curVnic.ip_address
          : computeVirtualIp(trysteroEngine.selfId);

      // Immediately mark connected BEFORE awaiting disk persistence (patchSettings) so
      // early peer auth packets on fast LAN/MQTT connections are never dropped!
      set({
        connected: true,
        admissionState: 'checking',
        roomId: cleanRoom,
        activeStrategy,
        selfVirtualIp: stableVirtualIp,
      });

      startAuthRetryLoop();
      startRoutePollLoop();

      await get()
        .patchSettings({
          last_room: cleanRoom,
          room_password: password,
          signaling_strategy: chosenStrat,
          has_joined_room: true,
        })
        .catch(() => {});

      // Wait 4.2s for Nostr/MQTT relay discovery + STUN/ICE + auth handshake before declaring empty room!
      // (1.8s was shorter than Nostr + WebRTC ICE latency, causing split rooms & missed join requests.)
      if (get().connected && get().admissionState === 'checking' && peerAuthState.size === 0) {
        emptyRoomBootstrapTimer = window.setTimeout(() => {
          emptyRoomBootstrapTimer = null;
          const cur = get();
          if (
            cur.connected &&
            cur.admissionState === 'checking' &&
            peerAuthState.size === 0 &&
            trysteroEngine.getConnectedPeerIds().length === 0
          ) {
            becomeAdmitted(true);
            get().showToast(`"${cleanRoom}" odasına (${activeStrategy.toUpperCase()}) güvenli şekilde bağlanıldı.`);
          }
        }, 4200);
      }
    },

    retryRoomDiscovery: async (switchStrategy = false) => {
      const st = get();
      if (!st.connected) return;
      if (trysteroEngine.getConnectedPeerIds().length > 0 && !switchStrategy) {
        get().showToast('Zaten bağlı katılımcılar mevcut.');
        return;
      }
      clearP2pRetryTimer();
      const targetStrat = switchStrategy
        ? trysteroEngine.getNextFallbackStrategy(st.activeStrategy)
        : st.activeStrategy;
      const isManual = !st.p2pRetrying;
      if (isManual) {
        set({
          p2pRetryCount: 0,
          p2pRetrying: true,
          lastConnectionDiag: `Eşler yeniden aranıyor (${targetStrat.toUpperCase()} · Doğrudan P2P)...`,
        });
      }
      try {
        const nextStrat = await trysteroEngine.refreshSignalingRoom(
          targetStrat,
          st.settings.ice_servers,
        );
        if (!nextStrat || !get().connected) return;
        const curVnic = get().vnicStatus;
        const stableVirtualIp =
          curVnic.active && curVnic.ip_address
            ? curVnic.ip_address
            : computeVirtualIp(trysteroEngine.selfId);
        set({
          activeStrategy: nextStrat,
          selfVirtualIp: stableVirtualIp,
          p2pRetrying: false,
        });
        if (isManual) {
          get().showToast(`Doğrudan P2P yeniden arama başlatıldı (${nextStrat.toUpperCase()}).`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        set({ p2pRetrying: false, lastConnectionDiag: `Yeniden arama başarısız: ${msg}` });
      }
    },

    leaveRoom: async () => {
      clearBootstrapTimer();
      clearAuthRetryTimer();
      clearP2pRetryTimer();
      clearRoutePollTimer();
      clearViewerElevationTimer();
      pendingViewerElevationResume = null;
      activeHostResumeTicket = null;
      resumeAuthSentPeers.clear();
      p2pRelayFailoverAttempted = false;
      selfBootstrapAdmitted = false;
      stopStatsLoop();
      stopAutoClipboardLoop();
      stopAllH265Encoders();
      stopAllH265Decoders(null);
      stopAllLlvRemotePlayers(null);
      await stopRustGpuEncoderOnly();
      await rdpNativeDestroyAll().catch(() => {});
      await rdpUdpStop().catch(() => {});
      nativeLocalPreviewActive = false;
      nativeRemoteRecvActive = false;
      udpSessionStarted = false;
      udpDirectViewerPeerId = null;
      lastNativeSlotStats = [];
      llvBroadcasterViewers.clear();
      viewerActiveStreamMasks.clear();
      lastPushedGpuActiveMask = 0xffffffff;
      webrtcFallbackViewers.clear();
      webrtcFallbackActive = false;
      activeShareTarget = null;
      webrtcScreenStreamsBackup.clear();
      syncWatchedScreenAudio(null);
      get().stopWebcam();
      await get().stopAllScreenShares();
      await get().revokeRdpControl('Odadan ayrılındı');
      trysteroEngine.disconnect();
      voicePipeline.dispose();
      pendingLocalMicStream = null;
      peerAuthState.clear();
      activeRoomPassword = '';
      await duckingSetActive(false).catch(() => {});
      set({
        connected: false,
        admissionState: 'idle',
        connectionRoute: 'none',
        p2pRetryCount: 0,
        p2pRetrying: false,
        lastConnectionDiag: null,
        waitingRoomTotpAvailable: false,
        pendingJoinRequests: {},
        roomId: '',
        peers: {},
        micReady: false,
        micTestEnabled: false,
        speaking: false,
        streamViewers: [],
        totpSessionPeerId: null,
        watchingPeerId: null,
        zoomedScreenTarget: null,
        approvedWatchPeers: {},
        dismissedWatchPeers: {},
        rdpControllingPeerId: null,
        rdpControlPendingFor: null,
        rdpRemoteUipiBlocked: false,
        rdpRemoteUipiWindowTitle: null,
        rdpRemoteHostIsAdmin: null,
        rdpHostReconnectingName: null,
        screenRequestPendingFor: null,
        incomingRdpRequest: null,
        incomingScreenRequest: null,
        totpRemoteModal: null,
        totpAuthError: null,
        totpBusy: false,
        unreadChatCount: 0,
        whiteboardOps: [],
        whiteboardImage: null,
        whiteboardHasActivity: false,
        whiteboardLastActor: null,
        nativePlayerActive: false,
        udpDirectActive: false,
        webcamActive: false,
        webcamBusy: false,
        localWebcamStream: null,
        hiddenSidebarWebcams: {},
        hiddenChatWebcams: {},
        chatVideoCallOpen: false,
        chatVideoSpotlightId: null,
      });
    },

    approvePendingJoin: async (peerId) => {
      const st = get();
      if (st.admissionState !== 'admitted') return;
      const req = st.pendingJoinRequests[peerId];
      const entry = peerAuthState.get(peerId);
      if (!req && !entry) return;
      if (entry && !entry.proofVerified) {
        get().showToast('Bu katılımcının şifre doğrulaması henüz tamamlanmadı.');
        return;
      }

      if (entry) entry.remoteAdmitted = true;
      set((s) => {
        const nextPending = { ...s.pendingJoinRequests };
        delete nextPending[peerId];
        return { pendingJoinRequests: nextPending };
      });

      const existingAdmitted = trysteroEngine.getAdmittedPeerIds().filter((id) => id !== peerId);
      trysteroEngine.admitPeer(peerId);

      await trysteroEngine
        .sendAuth({ type: 'approved', approverName: st.settings.nickname }, peerId)
        .catch(() => {});

      if (existingAdmitted.length > 0) {
        await trysteroEngine
          .sendAuth(
            { type: 'member_admitted', peerId, approverName: st.settings.nickname },
            existingAdmitted,
          )
          .catch(() => {});
      }

      pushPresence(peerId);
      get().showToast(`${req?.nickname || entry?.nickname || 'Katılımcı'} odaya kabul edildi.`);
    },

    rejectPendingJoin: async (peerId) => {
      const st = get();
      if (st.admissionState !== 'admitted') return;
      const req = st.pendingJoinRequests[peerId];
      set((s) => {
        const nextPending = { ...s.pendingJoinRequests };
        delete nextPending[peerId];
        return { pendingJoinRequests: nextPending };
      });
      await trysteroEngine.sendAuth({ type: 'reject', reason: 'denied_by_host' }, peerId).catch(() => {});
      const others = trysteroEngine.getAdmittedPeerIds();
      if (others.length > 0) {
        await trysteroEngine.sendAuth({ type: 'member_denied', peerId }, others).catch(() => {});
      }
      peerAuthState.delete(peerId);
      get().showToast(`${req?.nickname || 'Katılımcı'} katılım isteği reddedildi.`);
    },

    submitTotpWaitingRoomJoin: async (code, autoStartRdp = false) => {
      const clean = code.replace(/\D/g, '');
      if (clean.length !== 6) {
        set({ totpAuthError: '6 haneli Authenticator kodunu girin.' });
        return;
      }
      set({ totpBusy: true, totpAuthError: null });
      const admittedHosts = Array.from(peerAuthState.entries())
        .filter(([, e]) => e.remoteAdmitted)
        .map(([id]) => id);
      const targets = admittedHosts.length > 0 ? admittedHosts : null;
      await trysteroEngine
        .sendAuth({ type: 'totp_join', code: clean, autoStartRdp }, targets)
        .catch(() => {});
      window.setTimeout(() => {
        if (get().totpBusy && get().admissionState !== 'admitted') {
          set({ totpBusy: false });
        }
      }, 6000);
    },

    refreshTotpStatus: async () => {
      const totpStatus = await totpGetStatus();
      set({ totpStatus });
    },

    beginTotpSetup: async () => {
      try {
        set({ totpAuthError: null, totpBusy: true });
        const payload = await totpBeginSetup(get().settings.nickname);
        set({ totpSetupPayload: payload, totpBusy: false });
      } catch (err) {
        set({
          totpBusy: false,
          totpAuthError: err instanceof Error ? err.message : String(err),
        });
      }
    },

    cancelTotpSetup: () => set({ totpSetupPayload: null, totpAuthError: null }),

    confirmTotpSetup: async (code) => {
      const clean = code.replace(/\D/g, '');
      if (clean.length !== 6) {
        set({ totpAuthError: '6 haneli kodu girin.' });
        return false;
      }
      try {
        set({ totpBusy: true, totpAuthError: null });
        const totpStatus = await totpConfirmSetup(clean);
        const refreshedSettings = await settingsGet();
        set({
          totpStatus,
          settings: refreshedSettings,
          totpSetupPayload: null,
          totpBusy: false,
          totpAuthError: null,
        });
        pushPresence();
        get().showToast('Google Authenticator başarıyla bağlandı.');
        return true;
      } catch (err) {
        set({
          totpBusy: false,
          totpAuthError: err instanceof Error ? err.message : String(err),
        });
        return false;
      }
    },

    disableTotp: async (code) => {
      try {
        set({ totpBusy: true, totpAuthError: null });
        const totpStatus = await totpDisable(code);
        const refreshedSettings = await settingsGet();
        set({
          totpStatus,
          settings: refreshedSettings,
          totpSetupPayload: null,
          totpBusy: false,
          totpAuthError: null,
        });
        pushPresence();
        get().showToast('Google Authenticator bağlantısı kaldırıldı.');
      } catch (err) {
        set({
          totpBusy: false,
          totpAuthError: err instanceof Error ? err.message : String(err),
        });
      }
    },

    openTotpRemoteModal: (peerId, mode) => {
      const peer = get().peers[peerId];
      if (!peer) return;
      set({
        totpRemoteModal: { peerId, peerName: peer.nickname, mode },
        totpAuthError: null,
        totpBusy: false,
      });
    },

    closeTotpRemoteModal: () => set({ totpRemoteModal: null, totpAuthError: null, totpBusy: false }),

    submitTotpRemoteAccess: async (peerId, code, mode) => {
      const clean = code.replace(/\D/g, '');
      if (clean.length !== 6) {
        set({ totpAuthError: '6 haneli kodu girin.' });
        return;
      }
      set({ totpBusy: true, totpAuthError: null });
      await trysteroEngine
        .sendRdpCtrl(
          {
            type: 'totp_unattended_request',
            requesterName: get().settings.nickname,
            code: clean,
            mode,
          },
          peerId,
        )
        .catch(() => {});
      window.setTimeout(() => {
        if (get().totpBusy) {
          set({ totpBusy: false });
        }
      }, 6000);
    },

    toggleMute: () => {
      const next = !get().muted;
      voicePipeline.setMuted(next);
      set({ muted: next });
      pushPresence();
    },

    toggleDeafen: () => {
      const next = !get().deafened;
      voicePipeline.setDeafened(next);
      set({ deafened: next });
      pushPresence();
    },

    toggleClutch: () => {
      const next = !get().clutch;
      voicePipeline.setClutch(next);
      set({ clutch: next });
      if (get().settings.audio.ducking_enabled) {
        duckingSetActive(next).catch(() => {});
      }
      pushPresence();
    },

    toggleOverlay: async () => {
      const next = !get().overlayVisible;
      await overlaySetVisible(next);
      set({ overlayVisible: next });
      pushPresence();
    },

    setPeerMix: (peerId, volume, pan) => {
      voicePipeline.setRemotePeerMix(`voice:${peerId}`, volume, pan);
      set((s) => {
        const peer = s.peers[peerId];
        if (!peer) return s;
        return { peers: { ...s.peers, [peerId]: { ...peer, volume, pan } } };
      });
    },

    refreshMonitors: async (withThumbnails = false) => {
      const monitors = await rdpListMonitors(withThumbnails);
      set({ monitors });
    },

    refreshWindows: async () => {
      const capturableWindows = await rdpListWindows();
      set({ capturableWindows });
    },

    setShowSourcePicker: (showSourcePicker) => {
      set({ showSourcePicker });
      if (showSourcePicker) {
        get().refreshMonitors(true);
        get().refreshWindows();
      }
    },

    setSelectedMonitorId: (selectedMonitorId) => set({ selectedMonitorId }),

    setPreferredCodec: async (_codec) => {
      // Broadcaster codec is locked to automatic best ('auto')
      setPreferredVideoCodec('auto');
    },

    setViewerCodec: async (codec) => {
      set({ viewerPreferredCodec: codec });
      const targetId = get().watchingPeerId;
      if (targetId) {
        trysteroEngine.setPeerVideoCodecPreference(targetId, codec);
        const caps = getCachedH265Capabilities();
        await trysteroEngine
          .sendRdpCtrl(
            {
              type: 'watch_codec_change',
              codec,
              supportsNativeH265: caps.nativeWebRtcRecv,
              supportsWebCodecsH265Dec: Boolean(caps.webCodecsDecodeCodec),
              supportsWebCodecsH264Dec: webCodecsH264DecSupported,
            },
            targetId,
          )
          .catch(() => {});
        get().showToast(
          codec === 'auto'
            ? 'Codec: Otomatik (En İyi) talep edildi'
            : `Codec değiştiriliyor: ${codec.toUpperCase()}`,
        );
      }
    },

    setViewerQualityPreset: async (presetId) => {
      const preset = getQualityPreset(presetId);
      set({ viewerPreferredQualityPreset: presetId });
      await get().patchSettings({ rdp: { quality_preset: presetId, default_fps: preset.fps } });
      const targetId = get().watchingPeerId;
      if (targetId) {
        await trysteroEngine
          .sendRdpCtrl({ type: 'watch_quality_change', qualityPreset: presetId }, targetId)
          .catch(() => {});
        get().showToast(`Yayın kalitesi değiştirildi: ${preset.label}`);
      } else {
        get().showToast(`İzleme kalitesi tercih edildi: ${preset.label}`);
      }
    },

    setQualityPreset: async (presetId) => {
      await get().setViewerQualityPreset(presetId);
    },

    /** One-click: prepares ALL physical monitors in Zero-JPEG Direct GPU mode (0% GPU/traffic until a viewer subscribes or preview is toggled!) */
    startAllMonitorsShare: async (includeAudio = true) => {
      const st = get();
      if (st.sharingScreen) {
        await get().switchScreenSource({ kind: 'all' }, includeAudio);
        return;
      }
      try {
        if (rustGpuRunning || webrtcFallbackActive || gpuAudioOnlyRunning || st.localScreens.length > 0) {
          await get().stopAllScreenShares();
        }
        const preset = getQualityPreset(getEffectiveBroadcasterPresetId());
        setPreferredVideoCodec('auto');
        setTargetVideoEncoding({
          maxBitrateBps: preset.maxBitrateBps,
          startBitrateKbps: preset.startBitrateKbps,
          maxFramerate: preset.fps,
        });

        const monitors = await rdpListMonitors();
        set({ monitors });
        activeShareTarget = { kind: 'all' };
        activeShareIncludeAudio = includeAudio;

        const probe = get().gpuCodecProbe;
        if (isTauriEnv() && (probe.h264_hw || probe.h265_hw)) {
          const entries: LocalScreenEntry[] = monitors.map((m, idx) => ({
            key: `rdp_screen:${m.id}`,
            streamIdx: idx,
            label: m.name,
            monitorId: m.id,
            width: Math.min(m.rect.width, preset.maxWidth),
            height: Math.round(
              (m.rect.height * Math.min(m.rect.width, preset.maxWidth)) / Math.max(1, m.rect.width),
            ),
            stream: null,
            canvasPlayerKey: `local:${idx}`,
          }));

          if (includeAudio) {
            try {
              const sysAudio = await systemAudioBridge.start(null, 'Sistem Sesi', 1.0);
              trysteroEngine.publishStream(
                sysAudio,
                { kind: 'rdp_screen', streamKey: 'rdp_screen:audio', label: 'Sistem Sesi', hasAudio: true },
                [],
                { demandDriven: true },
              );
              gpuAudioOnlyRunning = true;
            } catch (err) {
              console.warn('[HYPO-GPU] Sistem sesi (WASAPI) eklenemedi:', err);
            }
          }

          set({
            sharingScreen: entries.length > 0,
            selectedMonitorId: 'all',
            localScreens: entries,
            broadcasterPreviewEnabled: false,
            showSourcePicker: false,
          });
          ensureStatsLoop();
          pushPresence();
          get().showToast(
            entries.length > 1
              ? `${entries.length} ekran GPU yayını hazır (Sıfır JPEG · VFR).`
              : 'GPU donanım yayını hazır (Sıfır JPEG · VFR).',
          );
          return;
        }

        const captured = await nativeCaptureBridge.startMonitors({
          monitorIds: ['all'],
          fps: preset.fps,
          maxWidth: preset.maxWidth,
          quality: 77,
          includeAudio,
        });
        webrtcFallbackActive = true;

        const entries: LocalScreenEntry[] = [];
        for (const c of captured) {
          const key = `rdp_screen:${c.sourceId}`;
          // Demand-driven: targetPeers=[] until viewers subscribe (0 Kbps idle upload!)
          trysteroEngine.publishStream(
            c.stream,
            {
              kind: 'rdp_screen',
              streamKey: key,
              label: c.label,
              monitorId: c.sourceId,
              width: c.width,
              height: c.height,
              hasAudio: c.stream.getAudioTracks().length > 0,
            },
            [],
            { demandDriven: true },
          );
          entries.push({ key, streamIdx: c.streamIdx, label: c.label, stream: c.stream, monitorId: c.sourceId, width: c.width, height: c.height });
        }

        set({
          sharingScreen: entries.length > 0,
          selectedMonitorId: 'all',
          localScreens: entries,
          broadcasterPreviewEnabled: false,
          showSourcePicker: false,
        });
        ensureStatsLoop();
        pushPresence();
        get().showToast(
          entries.length > 1
            ? `${entries.length} ekran yayını başladı (Otomatik en iyi codec).`
            : 'Yayın başladı (Otomatik en iyi codec).',
        );
      } catch (err) {
        get().showToast(`Yayın başlatılamadı: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    startSingleMonitorShare: async (monitorId, includeAudio = true) => {
      const st = get();
      if (st.sharingScreen) {
        await get().switchScreenSource({ kind: 'monitor', monitorId }, includeAudio);
        return;
      }
      try {
        if (rustGpuRunning || webrtcFallbackActive || gpuAudioOnlyRunning || st.localScreens.length > 0) {
          await get().stopAllScreenShares();
        }
        const preset = getQualityPreset(getEffectiveBroadcasterPresetId());
        setPreferredVideoCodec('auto');
        setTargetVideoEncoding({
          maxBitrateBps: preset.maxBitrateBps,
          startBitrateKbps: preset.startBitrateKbps,
          maxFramerate: preset.fps,
        });

        const monitors = await rdpListMonitors();
        set({ monitors });
        activeShareTarget = { kind: 'monitor', monitorId };
        activeShareIncludeAudio = includeAudio;

        const probe = get().gpuCodecProbe;
        if (isTauriEnv() && (probe.h264_hw || probe.h265_hw)) {
          const mon = monitors.find((m) => m.id === monitorId) ?? monitors[0];
          const entries: LocalScreenEntry[] = mon
            ? [
                {
                  key: `rdp_screen:${mon.id}`,
                  streamIdx: 0,
                  label: mon.name,
                  monitorId: mon.id,
                  width: Math.min(mon.rect.width, preset.maxWidth),
                  height: Math.round(
                    (mon.rect.height * Math.min(mon.rect.width, preset.maxWidth)) /
                      Math.max(1, mon.rect.width),
                  ),
                  stream: null,
                  canvasPlayerKey: 'local:0',
                },
              ]
            : [];

          if (includeAudio) {
            try {
              const sysAudio = await systemAudioBridge.start(null, 'Sistem Sesi', 1.0);
              trysteroEngine.publishStream(
                sysAudio,
                { kind: 'rdp_screen', streamKey: 'rdp_screen:audio', label: 'Sistem Sesi', hasAudio: true },
                [],
                { demandDriven: true },
              );
              gpuAudioOnlyRunning = true;
            } catch (err) {
              console.warn('[HYPO-GPU] Sistem sesi (WASAPI) eklenemedi:', err);
            }
          }

          set({
            sharingScreen: entries.length > 0,
            selectedMonitorId: monitorId,
            localScreens: entries,
            broadcasterPreviewEnabled: false,
            showSourcePicker: false,
          });
          ensureStatsLoop();
          pushPresence();
          get().showToast('Seçili ekran GPU yayını hazır (Sıfır JPEG · VFR).');
          return;
        }

        const captured = await nativeCaptureBridge.startMonitors({
          monitorIds: [monitorId],
          fps: preset.fps,
          maxWidth: preset.maxWidth,
          quality: 77,
          includeAudio,
        });
        webrtcFallbackActive = true;

        const entries: LocalScreenEntry[] = [];
        for (const c of captured) {
          const key = `rdp_screen:${c.sourceId}`;
          trysteroEngine.publishStream(
            c.stream,
            {
              kind: 'rdp_screen',
              streamKey: key,
              label: c.label,
              monitorId: c.sourceId,
              width: c.width,
              height: c.height,
              hasAudio: c.stream.getAudioTracks().length > 0,
            },
            [],
            { demandDriven: true },
          );
          entries.push({ key, streamIdx: c.streamIdx, label: c.label, stream: c.stream, monitorId: c.sourceId, width: c.width, height: c.height });
        }

        set({
          sharingScreen: entries.length > 0,
          selectedMonitorId: monitorId,
          localScreens: entries,
          broadcasterPreviewEnabled: false,
          showSourcePicker: false,
        });
        ensureStatsLoop();
        pushPresence();
        get().showToast('Seçili ekran yayını başladı (Otomatik en iyi codec).');
      } catch (err) {
        get().showToast(`Yayın başlatılamadı: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    startWindowShare: async (hwnd, includeAudio = true) => {
      const st = get();
      if (st.sharingScreen) {
        await get().switchScreenSource({ kind: 'window', hwnd }, includeAudio);
        return;
      }
      try {
        if (rustGpuRunning || webrtcFallbackActive || gpuAudioOnlyRunning || st.localScreens.length > 0) {
          await get().stopAllScreenShares();
        }
        const preset = getQualityPreset(getEffectiveBroadcasterPresetId());
        setPreferredVideoCodec('auto');
        setTargetVideoEncoding({
          maxBitrateBps: preset.maxBitrateBps,
          startBitrateKbps: preset.startBitrateKbps,
          maxFramerate: preset.fps,
        });

        activeShareTarget = { kind: 'window', hwnd };
        activeShareIncludeAudio = includeAudio;
        const probe = get().gpuCodecProbe;
        if (isTauriEnv() && (probe.h264_hw || probe.h265_hw)) {
          const winInfo = get().capturableWindows.find((w) => w.hwnd === hwnd);
          const sourceId = `win:${hwnd}`;
          const label = winInfo?.title || `Pencere (${hwnd})`;
          const w = Math.min(winInfo?.width || 1920, preset.maxWidth);
          const h = winInfo?.height
            ? Math.round((winInfo.height * w) / Math.max(1, winInfo.width))
            : 1080;

          if (includeAudio) {
            try {
              const sysAudio = await systemAudioBridge.start(winInfo?.pid ?? null, label, 1.0);
              trysteroEngine.publishStream(
                sysAudio,
                { kind: 'rdp_screen', streamKey: 'rdp_screen:audio', label, hasAudio: true },
                [],
                { demandDriven: true },
              );
              gpuAudioOnlyRunning = true;
            } catch (err) {
              console.warn('[HYPO-GPU] Pencere sesi (WASAPI) eklenemedi:', err);
            }
          }

          set({
            sharingScreen: true,
            selectedMonitorId: sourceId,
            localScreens: [
              {
                key: `rdp_screen:${sourceId}`,
                streamIdx: 0,
                label,
                monitorId: sourceId,
                width: w,
                height: h,
                stream: null,
                canvasPlayerKey: 'local:0',
              },
            ],
            broadcasterPreviewEnabled: false,
            showSourcePicker: false,
          });
          ensureStatsLoop();
          pushPresence();
          get().showToast(`Pencere GPU yayını hazır: "${label}"`);
          return;
        }

        const c = await nativeCaptureBridge.startWindow({
          hwnd,
          fps: preset.fps,
          maxWidth: preset.maxWidth,
          quality: 77,
          includeAudio,
        });
        webrtcFallbackActive = true;
        const key = `rdp_screen:${c.sourceId}`;
        trysteroEngine.publishStream(
          c.stream,
          {
            kind: 'rdp_screen',
            streamKey: key,
            label: c.label,
            monitorId: c.sourceId,
            width: c.width,
            height: c.height,
            hasAudio: c.stream.getAudioTracks().length > 0,
          },
          [],
          { demandDriven: true },
        );

        set({
          sharingScreen: true,
          selectedMonitorId: c.sourceId,
          localScreens: [{ key, streamIdx: c.streamIdx, label: c.label, stream: c.stream, monitorId: c.sourceId, width: c.width, height: c.height }],
          broadcasterPreviewEnabled: false,
          showSourcePicker: false,
        });
        ensureStatsLoop();
        pushPresence();
        get().showToast(`Pencere yayını başladı: "${c.label}"`);
      } catch (err) {
        get().showToast(`Pencere yayını başlatılamadı: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    toggleBroadcasterPreview: async () => {
      const st = get();
      if (!st.sharingScreen) return;
      const next = !st.broadcasterPreviewEnabled;
      set({ broadcasterPreviewEnabled: next });

      if (isTauriEnv() && (st.gpuCodecProbe.h264_hw || st.gpuCodecProbe.h265_hw)) {
        if (next) {
          // Prefer a codec supported by Hybrid Native Rust D3D11 Flip-Model Presenter (0.00ms IPC, 434+ FPS!)
          let previewCodec = rustGpuCodec;
          if (llvBroadcasterViewers.size === 0 && !rustGpuRunning) {
            const np = st.nativeDecoderProbe;
            const caps = getCachedH265Capabilities();
            if (st.gpuCodecProbe.h265_hw && np.h265_native_dec) {
              previewCodec = 'h265';
            } else if (st.gpuCodecProbe.h264_hw && np.h264_native_dec) {
              previewCodec = 'h264';
            } else if (st.gpuCodecProbe.h265_hw && caps.webCodecsDecodeCodec) {
              previewCodec = 'h265';
            } else if (st.gpuCodecProbe.h264_hw) {
              previewCodec = 'h264';
            }
          }
          const useNativePreview = canUseNativeDecoderFor(previewCodec);
          if (useNativePreview) {
            nativeLocalPreviewActive = true;
            await rdpNativeSetLocalPreview(true).catch(() => {});
            set({ nativePlayerActive: true });
          } else {
            nativeLocalPreviewActive = false;
            await rdpNativeSetLocalPreview(false).catch(() => {});
          }
          await ensureRustGpuEncoderRunning(previewCodec);
          syncGpuActiveStreamMask(true);
          await rdpGpuForceKeyframe().catch(() => {});
        } else {
          stopLocalPreviewPlayers();
          if (llvBroadcasterViewers.size === 0) {
            await stopRustGpuEncoderOnly();
          } else {
            syncGpuActiveStreamMask();
          }
        }
      }
    },

    /** Live source switching while broadcasting — preserves active viewers & RDP session seamlessly! */
    switchScreenSource: async (target, includeAudio = true) => {
      const st = get();
      if (!st.sharingScreen) {
        if (target.kind === 'all') return get().startAllMonitorsShare(includeAudio);
        if (target.kind === 'monitor') return get().startSingleMonitorShare(target.monitorId, includeAudio);
        return get().startWindowShare(target.hwnd, includeAudio);
      }

      try {
        const preset = getQualityPreset(getEffectiveBroadcasterPresetId());
        activeShareTarget = target;
        activeShareIncludeAudio = includeAudio;

        // Zero-JPEG Direct Rust GPU live switch path
        if (isTauriEnv() && (st.gpuCodecProbe.h264_hw || st.gpuCodecProbe.h265_hw)) {
          const monitors = await rdpListMonitors();
          set({ monitors });

          let newEntries: LocalScreenEntry[] = [];
          if (target.kind === 'all') {
            newEntries = monitors.map((m, idx) => ({
              key: `rdp_screen:${m.id}`,
              streamIdx: idx,
              label: m.name,
              monitorId: m.id,
              width: Math.min(m.rect.width, preset.maxWidth),
              height: Math.round(
                (m.rect.height * Math.min(m.rect.width, preset.maxWidth)) / Math.max(1, m.rect.width),
              ),
              stream: null,
              canvasPlayerKey: `local:${idx}`,
            }));
          } else if (target.kind === 'monitor') {
            const mon = monitors.find((m) => m.id === target.monitorId) ?? monitors[0];
            if (mon) {
              newEntries = [
                {
                  key: `rdp_screen:${mon.id}`,
                  streamIdx: 0,
                  label: mon.name,
                  monitorId: mon.id,
                  width: Math.min(mon.rect.width, preset.maxWidth),
                  height: Math.round(
                    (mon.rect.height * Math.min(mon.rect.width, preset.maxWidth)) /
                      Math.max(1, mon.rect.width),
                  ),
                  stream: null,
                  canvasPlayerKey: 'local:0',
                },
              ];
            }
          } else {
            const winInfo = get().capturableWindows.find((w) => w.hwnd === target.hwnd);
            const sourceId = `win:${target.hwnd}`;
            newEntries = [
              {
                key: `rdp_screen:${sourceId}`,
                streamIdx: 0,
                label: winInfo?.title || `Pencere (${target.hwnd})`,
                monitorId: sourceId,
                width: Math.min(winInfo?.width || 1920, preset.maxWidth),
                height: winInfo?.height || 1080,
                stream: null,
                canvasPlayerKey: 'local:0',
              },
            ];
          }

          const nextSelectedId =
            target.kind === 'all'
              ? 'all'
              : target.kind === 'monitor'
                ? target.monitorId
                : newEntries[0]?.monitorId || 'all';

          set({
            sharingScreen: newEntries.length > 0,
            selectedMonitorId: nextSelectedId,
            localScreens: newEntries,
            zoomedScreenTarget: null,
            showSourcePicker: false,
          });
          viewerActiveStreamMasks.clear();
          lastPushedGpuActiveMask = 0xffffffff;

          // Refresh standalone WASAPI audio stream cleanly when switching source or toggling audio
          if (gpuAudioOnlyRunning) {
            trysteroEngine.unpublishStream('rdp_screen:audio');
            await systemAudioBridge.stop().catch(() => {});
            gpuAudioOnlyRunning = false;
          }
          if (includeAudio) {
            try {
              const targetPid =
                target.kind === 'window'
                  ? (get().capturableWindows.find((w) => w.hwnd === target.hwnd)?.pid ?? null)
                  : null;
              const audioLabel =
                target.kind === 'window' ? newEntries[0]?.label || 'Pencere Sesi' : 'Sistem Sesi';
              const sysAudio = await systemAudioBridge.start(targetPid, audioLabel, 1.0);
              const existingViewers = Array.from(llvBroadcasterViewers.keys());
              trysteroEngine.publishStream(
                sysAudio,
                { kind: 'rdp_screen', streamKey: 'rdp_screen:audio', label: audioLabel, hasAudio: true },
                existingViewers,
                { demandDriven: true },
              );
              gpuAudioOnlyRunning = true;
            } catch (err) {
              console.warn('[HYPO-GPU] Kaynak değişiminde WASAPI sesi yenilenemedi:', err);
            }
          }

          if (llvBroadcasterViewers.size > 0 || get().broadcasterPreviewEnabled) {
            const prevRate = rustGpuRateState;
            await stopRustGpuEncoderOnly();
            const restarted = await ensureRustGpuEncoderRunning(
              rustGpuCodec,
              prevRate
                ? {
                    bitrateKbps: prevRate.currentBitrateKbps,
                    fps: prevRate.targetFps,
                    maxWidth: prevRate.targetMaxWidth,
                    baselineRttMs: prevRate.baselineRttMs,
                  }
                : undefined,
            );
            if (restarted) {
              const llvStreams = buildLocalLlvStreamList();
              for (const vid of llvBroadcasterViewers.keys()) {
                trysteroEngine
                  .sendRdpCtrl({ type: 'llv_mode', active: true, codec: rustGpuCodec, streams: llvStreams }, vid)
                  .catch(() => {});
              }
              await rdpGpuForceKeyframe().catch(() => {});
            } else {
              // Graceful fallback to WebRTC RTP if GPU MFT failed on the newly selected source
              const movedViewers = Array.from(llvBroadcasterViewers.keys());
              llvBroadcasterViewers.clear();
              for (const vid of movedViewers) {
                trysteroEngine
                  .sendRdpCtrl({ type: 'llv_mode', active: false, codec: 'h264', streams: [] }, vid)
                  .catch(() => {});
                webrtcFallbackViewers.set(vid, 'auto');
              }
              webrtcFallbackActive = false;
              await ensureWebRtcFallbackRunning();
              for (const vid of movedViewers) {
                trysteroEngine.publishScreenStreamsToPeer(vid, 'auto');
                await trysteroEngine.resumeScreenVideoForPeer(vid);
              }
            }
          }

          if (webrtcFallbackViewers.size > 0 || h265BroadcasterViewers.size > 0) {
            webrtcFallbackActive = false;
            await ensureWebRtcFallbackRunning();
            for (const [vid, chosenCodec] of webrtcFallbackViewers.entries()) {
              trysteroEngine.publishScreenStreamsToPeer(vid, chosenCodec);
            }
          }

          pushPresence();
          get().showToast(`Yayın kaynağı değiştirildi: ${newEntries.map((e) => e.label).join(', ')}`);
          return;
        }

        const oldScreens = [...st.localScreens];
        const viewers = [...st.streamViewers];

        const captured =
          target.kind === 'all'
            ? await nativeCaptureBridge.startMonitors({
                monitorIds: ['all'],
                fps: preset.fps,
                maxWidth: preset.maxWidth,
                quality: 77,
                includeAudio,
              })
            : target.kind === 'monitor'
              ? await nativeCaptureBridge.startMonitors({
                  monitorIds: [target.monitorId],
                  fps: preset.fps,
                  maxWidth: preset.maxWidth,
                  quality: 77,
                  includeAudio,
                })
              : [
                  await nativeCaptureBridge.startWindow({
                    hwnd: target.hwnd,
                    fps: preset.fps,
                    maxWidth: preset.maxWidth,
                    quality: 77,
                    includeAudio,
                  }),
                ];

        const newEntries: LocalScreenEntry[] = captured.map((c) => ({
          key: `rdp_screen:${c.sourceId}`,
          streamIdx: c.streamIdx,
          label: c.label,
          stream: c.stream,
          monitorId: c.sourceId,
          width: c.width,
          height: c.height,
        }));

        // Fast path: 1 stream -> 1 stream seamless replaceTrack without renegotiation flash!
        let replacedInPlace = false;
        if (oldScreens.length === 1 && captured.length === 1) {
          const oldEntry = oldScreens[0];
          const c = captured[0];
          const newKey = `rdp_screen:${c.sourceId}`;
          replacedInPlace = await trysteroEngine.replaceScreenStreamTracks({
            oldKey: oldEntry.key,
            newKey,
            newStream: c.stream,
            newMeta: {
              kind: 'rdp_screen',
              streamKey: newKey,
              label: c.label,
              monitorId: c.sourceId,
              width: c.width,
              height: c.height,
              hasAudio: c.stream.getAudioTracks().length > 0,
            },
            viewerPeerIds: viewers,
          });
          if (replacedInPlace) {
            for (const vid of viewers) {
              trysteroEngine
                .sendRdpCtrl(
                  { type: 'stream_meta_update', streamKey: newKey, label: c.label, monitorId: c.sourceId },
                  vid,
                )
                .catch(() => {});
            }
          }
        }

        if (!replacedInPlace) {
          trysteroEngine.unpublishStreamsByKind('rdp_screen');
          for (const c of captured) {
            const key = `rdp_screen:${c.sourceId}`;
            trysteroEngine.publishStream(
              c.stream,
              {
                kind: 'rdp_screen',
                streamKey: key,
                label: c.label,
                monitorId: c.sourceId,
                width: c.width,
                height: c.height,
                hasAudio: c.stream.getAudioTracks().length > 0,
              },
              viewers,
              { demandDriven: true },
            );
          }
        }

        for (const old of oldScreens) {
          old.stream?.getTracks().forEach((t) => t.stop());
        }

        const nextSelectedId =
          target.kind === 'all'
            ? 'all'
            : target.kind === 'monitor'
              ? target.monitorId
              : newEntries[0]?.monitorId || 'all';

        set({
          sharingScreen: newEntries.length > 0,
          selectedMonitorId: nextSelectedId,
          localScreens: newEntries,
          zoomedScreenTarget: null,
          showSourcePicker: false,
        });
        if (h265BroadcasterViewers.size > 0) {
          const h265Streams = buildLocalH265StreamList();
          for (const vid of h265BroadcasterViewers) {
            trysteroEngine.pauseScreenVideoForPeer(vid);
            trysteroEngine
              .sendRdpCtrl({ type: 'h265_mode', active: true, streams: h265Streams }, vid)
              .catch(() => {});
          }
          ensureH265EncoderTap();
        }
        pushPresence();
        get().showToast(`Yayın kaynağı değiştirildi: ${newEntries.map((e) => e.label).join(', ')}`);
      } catch (err) {
        get().showToast(`Kaynak değiştirilemedi: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    stopOneLocalScreen: (key) => {
      const st = get();
      const existing = st.localScreens.find((s) => s.key === key);
      const remaining = st.localScreens.filter((s) => s.key !== key);
      if (remaining.length === 0) {
        void get().stopAllScreenShares();
        return;
      }
      // In Direct Rust GPU mode, closing 1 of 2 monitors should cleanly switch the GPU encoder to the remaining monitor!
      if (
        isTauriEnv() &&
        (st.gpuCodecProbe.h264_hw || st.gpuCodecProbe.h265_hw) &&
        remaining.length === 1 &&
        remaining[0].monitorId &&
        !remaining[0].monitorId.startsWith('win:')
      ) {
        void get().switchScreenSource(
          { kind: 'monitor', monitorId: remaining[0].monitorId },
          activeShareIncludeAudio,
        );
        return;
      }
      trysteroEngine.unpublishStream(key);
      existing?.stream?.getTracks().forEach((t) => t.stop());
      set({ localScreens: remaining, sharingScreen: remaining.length > 0 });
      pushPresence();
    },

    stopAllScreenShares: async () => {
      // CRITICAL ZERO-TRAFFIC ORDER:
      // 0) Notify & stop Zero-JPEG Rust GPU encoder + legacy H.265 encoders immediately (0 B/s!)
      for (const vid of Array.from(llvBroadcasterViewers.keys())) {
        trysteroEngine.sendRdpCtrl({ type: 'llv_mode', active: false, codec: 'h264', streams: [] }, vid).catch(() => {});
      }
      llvBroadcasterViewers.clear();
      viewerActiveStreamMasks.clear();
      lastPushedGpuActiveMask = 0xffffffff;
      webrtcFallbackViewers.clear();
      viewerQualityPrefs.clear();
      await stopRustGpuEncoderOnly();
      rustGpuTotalBytesSent = 0;

      for (const vid of Array.from(h265BroadcasterViewers)) {
        trysteroEngine.sendRdpCtrl({ type: 'h265_mode', active: false, streams: [] }, vid).catch(() => {});
      }
      stopAllH265Encoders();
      // 1) Immediately null & remove all WebRTC video/screen-audio senders FIRST so RTP stops at 0 ms!
      trysteroEngine.unpublishStreamsByKind('rdp_screen');
      // 2) Stop native Rust screen capture & WASAPI system audio bridge
      if (gpuAudioOnlyRunning) {
        await systemAudioBridge.stop().catch(() => {});
        gpuAudioOnlyRunning = false;
      }
      await nativeCaptureBridge.stop().catch(() => {});
      webrtcFallbackActive = false;
      activeShareTarget = null;
      // 3) Revoke active RDP guard if any
      await get().revokeRdpControl('Yayın durduruldu');
      for (const s of get().localScreens) {
        s.stream?.getTracks().forEach((t) => t.stop());
      }
      set({
        sharingScreen: false,
        localScreens: [],
        broadcasterPreviewEnabled: false,
        gpuEncoderActive: false,
        streamViewers: [],
        totpSessionPeerId: null,
        zoomedScreenTarget: null,
      });
      if (!get().watchingPeerId) {
        stopStatsLoop();
      }
      pushPresence();
    },

    approveWatchPeer: (peerId) => {
      const prevWatching = get().watchingPeerId;
      if (prevWatching && prevWatching !== peerId) {
        if (activeLlvRecvPeerId === prevWatching) {
          stopAllLlvRemotePlayers(null);
        }
        if (activeH265RecvPeerId === prevWatching) {
          stopAllH265Decoders(null);
        }
        trysteroEngine.sendRdpCtrl({ type: 'watch_unsubscribe' }, prevWatching).catch(() => {});
      }
      const codec = get().viewerPreferredCodec || 'auto';
      const qualityPreset = get().viewerPreferredQualityPreset || get().settings.rdp.quality_preset || 'smooth';
      trysteroEngine.ensureLowLatencyChannel(peerId);
      trysteroEngine.setPeerVideoCodecPreference(peerId, codec);
      set((s) => {
        const nextDismissed = { ...s.dismissedWatchPeers };
        delete nextDismissed[peerId];
        return {
          approvedWatchPeers: { ...s.approvedWatchPeers, [peerId]: true },
          dismissedWatchPeers: nextDismissed,
          watchingPeerId: peerId,
          zoomedScreenTarget: null,
        };
      });
      const caps = getCachedH265Capabilities();
      trysteroEngine
        .sendRdpCtrl(
          {
            type: 'watch_subscribe',
            codec,
            qualityPreset,
            activeStreamIndices: null,
            supportsNativeH265: caps.nativeWebRtcRecv,
            supportsWebCodecsH265Dec: Boolean(caps.webCodecsDecodeCodec),
            supportsWebCodecsH264Dec: webCodecsH264DecSupported,
          },
          peerId,
        )
        .catch(() => {});
      syncWatchedScreenAudio(peerId);
      ensureStatsLoop();
      pushPresence();
    },

    declineWatchPeer: (peerId) => {
      if (get().watchingPeerId === peerId) {
        if (activeLlvRecvPeerId === peerId) {
          stopAllLlvRemotePlayers(null);
        }
        if (activeH265RecvPeerId === peerId) {
          stopAllH265Decoders(null);
        }
        trysteroEngine.sendRdpCtrl({ type: 'watch_unsubscribe', closeTotpSession: true }, peerId).catch(() => {});
        syncWatchedScreenAudio(null);
      }
      set((s) => ({
        dismissedWatchPeers: { ...s.dismissedWatchPeers, [peerId]: true },
        watchingPeerId: s.watchingPeerId === peerId ? null : s.watchingPeerId,
      }));
      if (!get().sharingScreen && !get().watchingPeerId) {
        stopStatsLoop();
      }
      pushPresence();
    },

    stopWatchingPeer: () => {
      const cur = get().watchingPeerId;
      const rdpPeer = get().rdpControllingPeerId;
      if (cur && activeLlvRecvPeerId === cur) {
        stopAllLlvRemotePlayers(null);
      }
      if (cur && activeH265RecvPeerId === cur) {
        stopAllH265Decoders(null);
      }
      syncWatchedScreenAudio(null);
      if (cur) {
        trysteroEngine
          .sendRdpCtrl({ type: 'watch_unsubscribe', closeTotpSession: true }, cur)
          .catch(() => {});
      }
      if (rdpPeer && (!cur || rdpPeer === cur)) {
        trysteroEngine.sendRdpInput({ kind: 'release_all' }, rdpPeer).catch(() => {});
        trysteroEngine
          .sendRdpCtrl({ type: 'revoke', reason: 'Yayın kapatıldı', endTotpSession: true }, rdpPeer)
          .catch(() => {});
        stopAutoClipboardLoop();
      }
      set((s) => {
        const nextApproved = { ...s.approvedWatchPeers };
        if (cur) delete nextApproved[cur];
        const clearingRdp = Boolean(rdpPeer && (!cur || rdpPeer === cur));
        return {
          approvedWatchPeers: nextApproved,
          watchingPeerId: null,
          rdpControllingPeerId: clearingRdp ? null : s.rdpControllingPeerId,
          rdpRemoteUipiBlocked: clearingRdp ? false : s.rdpRemoteUipiBlocked,
          rdpRemoteUipiWindowTitle: clearingRdp ? null : s.rdpRemoteUipiWindowTitle,
          rdpRemoteHostIsAdmin: clearingRdp ? null : s.rdpRemoteHostIsAdmin,
          zoomedScreenTarget: null,
        };
      });
      if (!get().sharingScreen) {
        stopStatsLoop();
      }
      pushPresence();
    },

    leaveRdpControl: async () => {
      const rdpPeer = get().rdpControllingPeerId;
      if (!rdpPeer) return;
      stopAutoClipboardLoop();
      set({
        rdpControllingPeerId: null,
        rdpRemoteUipiBlocked: false,
        rdpRemoteUipiWindowTitle: null,
        rdpRemoteHostIsAdmin: null,
      });
      await trysteroEngine.sendRdpInput({ kind: 'release_all' }, rdpPeer).catch(() => {});
      await trysteroEngine
        .sendRdpCtrl({ type: 'revoke', reason: 'Kontrol bırakıldı', endTotpSession: true }, rdpPeer)
        .catch(() => {});
    },

    setZoomedScreenTarget: (zoomedScreenTarget) => {
      set({ zoomedScreenTarget });
      const st = get();
      if (st.watchingPeerId) {
        let streamIndices: number[] | null = null;
        if (zoomedScreenTarget) {
          const peer = st.peers[st.watchingPeerId];
          const entry = peer?.screenStreams[zoomedScreenTarget];
          const idx =
            typeof entry?.streamIdx === 'number'
              ? entry.streamIdx
              : Object.keys(peer?.screenStreams ?? {}).indexOf(zoomedScreenTarget);
          if (idx >= 0) {
            streamIndices = [idx];
          }
        }
        trysteroEngine
          .sendRdpCtrl({ type: 'watch_active_streams', streamIndices }, st.watchingPeerId)
          .catch(() => {});
      } else if (st.sharingScreen && st.broadcasterPreviewEnabled) {
        syncGpuActiveStreamMask();
      }
    },

    setScreenAudioVolume: (volume) => {
      const clamped = Math.max(0, Math.min(2, volume));
      set({ screenAudioVolume: clamped, screenAudioMuted: clamped === 0 });
      if (activeScreenAudioPeerKey) {
        voicePipeline.setRemotePeerMix(activeScreenAudioPeerKey, clamped, 0);
      }
    },

    toggleScreenAudioMute: () => {
      const nextMuted = !get().screenAudioMuted;
      set({ screenAudioMuted: nextMuted });
      if (activeScreenAudioPeerKey) {
        voicePipeline.setRemotePeerMix(
          activeScreenAudioPeerKey,
          nextMuted ? 0 : get().screenAudioVolume,
          0,
        );
      }
    },

    requestPeerScreenShare: async (targetPeerId) => {
      set({ screenRequestPendingFor: targetPeerId });
      await trysteroEngine.sendRdpCtrl(
        {
          type: 'screen_request',
          requesterName: get().settings.nickname,
        },
        targetPeerId,
      );
      const name = get().peers[targetPeerId]?.nickname || 'katılımcı';
      get().showToast(`${name} kullanıcısına ekran paylaşımı talebi gönderildi.`);
      window.setTimeout(() => {
        if (get().screenRequestPendingFor === targetPeerId) {
          set({ screenRequestPendingFor: null });
        }
      }, 15000);
    },

    respondScreenShareRequest: async (choice) => {
      const req = get().incomingScreenRequest;
      if (!req) return;
      set({ incomingScreenRequest: null });
      if (choice === 'deny') {
        await trysteroEngine
          .sendRdpCtrl(
            { type: 'screen_request_deny', reason: `${get().settings.nickname} ekran paylaşımı talebini reddetti.` },
            req.peerId,
          )
          .catch(() => {});
        return;
      }
      set({ activeTab: 'stage' });
      if (choice === 'all') {
        await get().startAllMonitorsShare(true);
      } else {
        get().setShowSourcePicker(true);
      }
    },

    requestRdpControl: async (targetPeerId) => {
      set({ rdpControlPendingFor: targetPeerId });
      await trysteroEngine.sendRdpCtrl(
        {
          type: 'request',
          requesterName: get().settings.nickname,
          wantKeyboard: true,
          wantMouse: true,
          wantClipboard: get().settings.rdp.allow_clipboard,
          autoStartScreen: true,
        },
        targetPeerId,
      );
      const name = get().peers[targetPeerId]?.nickname || 'katılımcı';
      get().showToast(`${name} kullanıcısına RDP kontrol talebi gönderildi, onay bekleniyor...`);
    },

    approveRdpRequest: async (perms) => {
      const req = get().incomingRdpRequest;
      if (!req) return;
      set({ incomingRdpRequest: null });

      // If host is not sharing screens yet, start all-monitors share automatically!
      if (!get().sharingScreen) {
        set({ activeTab: 'stage' });
        await get().startAllMonitorsShare(true);
      }
      set((s) => ({
        streamViewers: s.streamViewers.includes(req.peerId)
          ? s.streamViewers
          : [...s.streamViewers, req.peerId],
      }));
      await subscribeViewerToLocalStream(req.peerId, 'auto', {
        supportsWebCodecsH264Dec: true,
      });
      ensureStatsLoop();

      const monId = get().selectedMonitorId || 'all';
      const guard = await rdpGrantControl(req.peerId, req.requesterName, monId, perms);
      lastReportedHostUipiKey = '';
      trysteroEngine.ensureRdpInputChannel(req.peerId);
      set({ rdpHostGuard: guard });
      await trysteroEngine.sendRdpCtrl(
        { type: 'grant', monitorId: guard.monitor_id, permissions: guard.permissions },
        req.peerId,
      );
      if (guard.uipi_blocked || guard.host_is_admin === false) {
        trysteroEngine
          .sendRdpCtrl(
            {
              type: 'uipi_status',
              blocked: Boolean(guard.uipi_blocked),
              windowTitle: guard.uipi_window_title ?? null,
              hostIsAdmin: Boolean(guard.host_is_admin),
            },
            req.peerId,
          )
          .catch(() => {});
      }
      ensureAutoClipboardLoop();
      pushPresence();
      get().showToast(`${req.requesterName} için RDP kontrolü verildi. Acil kesme: Ctrl+Alt+Esc`);
    },

    denyRdpRequest: async () => {
      const req = get().incomingRdpRequest;
      if (!req) return;
      await trysteroEngine
        .sendRdpCtrl({ type: 'deny', reason: 'Ev sahibi RDP talebini reddetti.' }, req.peerId)
        .catch(() => {});
      set({ incomingRdpRequest: null });
    },

    revokeRdpControl: async (reason) => {
      const prevCtrl = get().rdpHostGuard.controller_peer_id;
      const guard = await rdpRevokeControl();
      lastReportedHostUipiKey = '';
      rdpPendingMove = null;
      rdpCriticalInputQueue.length = 0;
      set({ rdpHostGuard: guard });
      stopAutoClipboardLoop();
      if (prevCtrl) {
        await trysteroEngine.sendRdpCtrl({ type: 'revoke', reason }, prevCtrl).catch(() => {});
      }
      pushPresence();
    },

    refreshVnetStatus: async () => {
      const status = await virtualNetworkManager.getStatus();
      set({
        exposedPorts: status.exposed_ports,
        localForwards: status.local_forwards,
        activeVnetConns: status.active_connections,
      });
    },

    clearVnetDiagnostics: () => set({ vnetDiagnostics: [] }),

    exposeVnetPort: async (port, label, protocol) => {
      try {
        await virtualNetworkManager.exposePort(port, label, protocol);
        await get().refreshVnetStatus();
        const prevSaved = get().settings.saved_shared_ports ?? [];
        const nextSaved = [
          ...prevSaved.filter((p) => p.port !== port),
          { port, label, protocol },
        ];
        await get().patchSettings({ saved_shared_ports: nextSaved }).catch(() => {});
        pushPresence();
        get().showToast(`Yerel ${protocol.toUpperCase()} port ${port} (${label}) sanal ağa açıldı.`);
      } catch (err) {
        get().showToast(`Port açılamadı: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    unexposeVnetPort: async (port) => {
      await virtualNetworkManager.unexposePort(port);
      await get().refreshVnetStatus();
      const prevSaved = get().settings.saved_shared_ports ?? [];
      const nextSaved = prevSaved.filter((p) => p.port !== port);
      if (nextSaved.length !== prevSaved.length) {
        await get().patchSettings({ saved_shared_ports: nextSaved }).catch(() => {});
      }
      pushPresence();
      get().showToast(`Port ${port} paylaşımdan kaldırıldı.`);
    },

    openVnetForward: async (localPort, bindAll, remotePeerId, remotePort, protocol, label) => {
      try {
        await virtualNetworkManager.openLocalPort(
          localPort,
          bindAll,
          remotePeerId,
          remotePort,
          protocol,
          label,
        );
        await get().refreshVnetStatus();
        const scheme = protocol === 'https' ? 'https://' : protocol === 'http' ? 'http://' : '';
        get().showToast(
          `Sıralı TCP tüneli açıldı: ${scheme}${bindAll ? '0.0.0.0' : '127.0.0.1'}:${localPort} → uzak :${remotePort}`,
        );
      } catch (err) {
        get().showToast(`Yerel port açılamadı: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    closeVnetForward: async (localPort) => {
      await virtualNetworkManager.closeLocalPort(localPort);
      await get().refreshVnetStatus();
      get().showToast(`Yerel port ${localPort} kapatıldı.`);
    },

    refreshVnicStatus: async () => {
      const vnicStatus = await vnicGetStatus();
      set({ vnicStatus });
    },

    createVirtualNetwork: async (networkName) => {
      const st = get();
      let ip = st.selfVirtualIp;
      // Avoid accidental IP collision with any peer already in the room
      const usedIps = new Set(Object.values(st.peers).map((p) => p.virtualIp));
      if (usedIps.has(ip)) {
        const parts = ip.split('.').map((n) => parseInt(n, 10));
        if (parts.length === 4) {
          for (let attempt = 1; attempt <= 240; attempt++) {
            const candidate = `10.77.${parts[2]}.${((parts[3] - 2 + attempt) % 250) + 2}`;
            if (!usedIps.has(candidate)) {
              ip = candidate;
              break;
            }
          }
        }
      }
      try {
        const vnicStatus = await vnicCreateAdapter(networkName || 'HYPO Sanal Ag', ip, (ipPacket) => {
          if (ipPacket.byteLength < 20) return;
          const dstIp = `${ipPacket[16]}.${ipPacket[17]}.${ipPacket[18]}.${ipPacket[19]}`;
          const currentPeers = Object.values(get().peers);
          if (dstIp === '10.77.255.255' || ipPacket[19] === 255) {
            trysteroEngine.sendVnetIpPacket(ipPacket, null).catch(() => {});
          } else {
            const match = currentPeers.find((p) => p.virtualIp === dstIp);
            if (match) {
              trysteroEngine.sendVnetIpPacket(ipPacket, match.id).catch(() => {});
            }
          }
        });
        set({
          vnicStatus,
          selfVirtualIp: vnicStatus.ip_address || ip,
        });
        // Immediately notify all room peers of our active Wintun adapter & exact 10.77.x.y IP!
        pushPresence();
        get().showToast(
          `Sanal Ethernet Kartı oluşturuldu: "${vnicStatus.adapter_name}" (${vnicStatus.ip_address}/16)`,
        );
      } catch (err) {
        await get().refreshVnicStatus();
        get().showToast(err instanceof Error ? err.message : String(err));
      }
    },

    destroyVirtualNetwork: async () => {
      const vnicStatus = await vnicDestroyAdapter();
      set({ vnicStatus });
      pushPresence();
      get().showToast('Sanal Ethernet Kartı kapatıldı ve sistemden kaldırıldı.');
    },

    relaunchAsAdminForVnic: async () => {
      const st = get();
      let savedTicket = false;
      if (st.connected && st.rdpHostGuard.active && st.rdpHostGuard.controller_peer_id) {
        const controllerPeerId = st.rdpHostGuard.controller_peer_id;
        const resumeToken = generateResumeToken();
        const nowMs = Date.now();
        const expiresAt = nowMs + 120_000;
        const ticket: RdpResumeTicket = {
          room_id: st.roomId,
          signaling_strategy: st.activeStrategy,
          resume_token: resumeToken,
          controller_name:
            st.rdpHostGuard.controller_name || st.peers[controllerPeerId]?.nickname || 'İzleyici',
          monitor_id: st.rdpHostGuard.monitor_id || st.selectedMonitorId || 'all',
          permissions: st.rdpHostGuard.permissions,
          share_target_kind: activeShareTarget?.kind ?? 'all',
          share_monitor_id:
            activeShareTarget?.kind === 'monitor' ? activeShareTarget.monitorId : null,
          share_hwnd: activeShareTarget?.kind === 'window' ? activeShareTarget.hwnd : null,
          include_audio: activeShareIncludeAudio,
          created_at_ms: nowMs,
          expires_at_ms: expiresAt,
        };
        try {
          await rdpSaveResumeTicket(ticket);
          savedTicket = true;
          await trysteroEngine
            .sendRdpCtrl(
              {
                type: 'host_elevating',
                resumeToken,
                expiresAt,
                hostNickname: st.settings.nickname,
              },
              controllerPeerId,
            )
            .catch(() => {});
          // Brief flush window so the DataChannel notification reaches Viewer before process exit
          await new Promise<void>((resolve) => window.setTimeout(resolve, 220));
        } catch {
          // Proceed with UAC relaunch even if ticket write failed
        }
      }
      try {
        await vnicRelaunchAsAdmin();
      } catch (err) {
        if (savedTicket) {
          await rdpConsumeResumeTicket().catch(() => null);
        }
        get().showToast(err instanceof Error ? err.message : String(err));
      }
    },

    sendChatMessage: async (text) => {
      const clean = text.trim();
      if (!clean || !get().connected || get().admissionState !== 'admitted') return;
      const nick = get().settings.nickname;
      const msg: ChatPayload = {
        id: crypto.randomUUID(),
        senderId: trysteroEngine.selfId,
        senderName: nick,
        senderColor: getUserColor(nick || trysteroEngine.selfId).hex,
        text: clean,
        ts: Date.now(),
      };
      set((s) => ({ chatMessages: [...s.chatMessages.slice(-249), msg] }));
      await trysteroEngine.sendChat(msg);
    },

    sendChatFilesFromPaths: async (paths) => {
      const st = get();
      if (!st.connected || st.admissionState !== 'admitted' || paths.length === 0) return;
      const peerList = Object.values(st.peers);
      const nick = st.settings.nickname;

      for (const p of paths) {
        try {
          const probe = await filePrepareSend(p, 131072);
          await fileCancelTransfer(probe.transfer_id).catch(() => {});
          const mimeType = guessMimeFromFilename(probe.filename);
          const kind = classifyAttachmentKind(probe.filename, mimeType);
          const requiresAccept = probe.size > CHAT_AUTO_ACCEPT_LIMIT_BYTES;

          let localUrl = '';
          let thumbnailDataUrl: string | undefined;
          let durationSec: number | undefined;

          if (isTauriEnv()) {
            localUrl = await fileRegisterMediaPath(p).catch(() => '');
          }
          if (localUrl && kind === 'video') {
            const meta = await generateVideoPosterDataUrl(localUrl);
            thumbnailDataUrl = meta.posterDataUrl;
            durationSec = meta.durationSec;
          } else if (localUrl && kind === 'image') {
            thumbnailDataUrl = await generateImageThumbDataUrl(localUrl);
          }

          const msgId = crypto.randomUUID();
          const attachmentId = crypto.randomUUID();
          const wireAttachment: ChatAttachmentMeta = {
            attachmentId,
            kind,
            filename: probe.filename,
            mimeType,
            size: probe.size,
            durationSec,
            thumbnailDataUrl,
            requiresAccept,
          };

          const localMsg: ChatPayload = {
            id: msgId,
            senderId: trysteroEngine.selfId,
            senderName: nick,
            senderColor: getUserColor(nick || trysteroEngine.selfId).hex,
            text: '',
            ts: Date.now(),
            attachment: {
              ...wireAttachment,
              localUrl: localUrl || undefined,
              savedPath: p,
              transferStatus: peerList.length === 0 ? 'ready' : requiresAccept ? 'pending_accept' : 'transferring',
              progressPct: peerList.length === 0 ? 100 : 0,
            },
          };

          set((s) => ({ chatMessages: [...s.chatMessages.slice(-249), localMsg] }));
          await trysteroEngine.sendChat({
            id: msgId,
            senderId: localMsg.senderId,
            senderName: localMsg.senderName,
            senderColor: localMsg.senderColor,
            text: '',
            ts: localMsg.ts,
            attachment: wireAttachment,
          });

          for (const peer of peerList) {
            await fileTransferManager.offerNativeFile(p, peer.id, peer.nickname, nick, {
              autoAccept: !requiresAccept,
              chatMessageId: msgId,
              attachmentId,
              mimeType,
            });
          }
        } catch (err) {
          get().showToast(`Dosya gönderilemedi: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },

    sendChatBlobAttachment: async (blob, filename, options) => {
      const st = get();
      if (!st.connected || st.admissionState !== 'admitted') return;
      const peerList = Object.values(st.peers);
      const nick = st.settings.nickname;
      const mimeType = options?.mimeType || blob.type || guessMimeFromFilename(filename);
      const kind = classifyAttachmentKind(filename, mimeType);
      const requiresAccept = blob.size > CHAT_AUTO_ACCEPT_LIMIT_BYTES;

      let thumbnailDataUrl = options?.thumbnailDataUrl;
      let durationSec = options?.durationSec;
      if (!thumbnailDataUrl && kind === 'video') {
        const meta = await generateVideoPosterDataUrl(blob);
        thumbnailDataUrl = meta.posterDataUrl;
        durationSec = durationSec ?? meta.durationSec;
      } else if (!thumbnailDataUrl && kind === 'image') {
        thumbnailDataUrl = await generateImageThumbDataUrl(blob);
      }

      const localUrl = typeof URL !== 'undefined' && URL.createObjectURL ? URL.createObjectURL(blob) : '';
      const msgId = crypto.randomUUID();
      const attachmentId = crypto.randomUUID();
      const wireAttachment: ChatAttachmentMeta = {
        attachmentId,
        kind,
        filename,
        mimeType,
        size: blob.size,
        durationSec,
        thumbnailDataUrl,
        requiresAccept,
      };

      const localMsg: ChatPayload = {
        id: msgId,
        senderId: trysteroEngine.selfId,
        senderName: nick,
        senderColor: getUserColor(nick || trysteroEngine.selfId).hex,
        text: options?.text?.trim() || '',
        ts: Date.now(),
        attachment: {
          ...wireAttachment,
          localUrl: localUrl || undefined,
          transferStatus: peerList.length === 0 ? 'ready' : requiresAccept ? 'pending_accept' : 'transferring',
          progressPct: peerList.length === 0 ? 100 : 0,
        },
      };

      set((s) => ({ chatMessages: [...s.chatMessages.slice(-249), localMsg] }));
      await trysteroEngine.sendChat({
        id: msgId,
        senderId: localMsg.senderId,
        senderName: localMsg.senderName,
        senderColor: localMsg.senderColor,
        text: localMsg.text,
        ts: localMsg.ts,
        attachment: wireAttachment,
      });

      for (const peer of peerList) {
        try {
          await fileTransferManager.offerBrowserFile(blob, peer.id, peer.nickname, nick, {
            filename,
            mimeType,
            autoAccept: !requiresAccept,
            chatMessageId: msgId,
            attachmentId,
          });
        } catch (err) {
          get().showToast(`Ek gönderilemedi: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },

    acceptChatAttachment: async (messageId) => {
      const transfers = fileTransferManager.findByChatMessage(messageId);
      const recv = transfers.find((t) => t.direction === 'receive');
      if (!recv) {
        get().showToast('Aktarım teklifi henüz ulaşmadı, lütfen tekrar deneyin.');
        return;
      }
      await fileTransferManager.acceptOffer(recv.transferId, get().settings.files.download_dir);
    },

    rejectChatAttachment: async (messageId) => {
      const transfers = fileTransferManager.findByChatMessage(messageId);
      const recv = transfers.find((t) => t.direction === 'receive');
      if (recv) {
        await fileTransferManager.rejectOffer(recv.transferId);
      }
    },

    cancelChatAttachment: async (messageId) => {
      const transfers = fileTransferManager.findByChatMessage(messageId);
      for (const t of transfers) {
        await fileTransferManager.cancel(t.transferId);
      }
    },

    addWhiteboardOp: async (op) => {
      set((s) => ({
        whiteboardOps: [...s.whiteboardOps.slice(-499), op],
        whiteboardLastActor: op.authorName,
      }));
      if (get().connected && get().admissionState === 'admitted') {
        await trysteroEngine.sendWhiteboard({ type: 'op', op }).catch(() => {});
      }
    },

    undoWhiteboardOp: async () => {
      const st = get();
      const ops = st.whiteboardOps;
      if (ops.length === 0) return;
      // Undo the user's most recent op, or the last op overall
      const selfIdx = [...ops].reverse().findIndex((o) => o.authorId === trysteroEngine.selfId);
      const target = selfIdx >= 0 ? ops[ops.length - 1 - selfIdx] : ops[ops.length - 1];
      set((s) => ({
        whiteboardOps: s.whiteboardOps.filter((o) => o.id !== target.id),
      }));
      if (st.connected && st.admissionState === 'admitted') {
        await trysteroEngine
          .sendWhiteboard({ type: 'undo', opId: target.id, actorName: st.settings.nickname })
          .catch(() => {});
      }
    },

    clearWhiteboard: async (clearImage = false) => {
      const st = get();
      set((s) => ({
        whiteboardOps: [],
        whiteboardImage: clearImage ? null : s.whiteboardImage,
      }));
      if (st.connected && st.admissionState === 'admitted') {
        await trysteroEngine
          .sendWhiteboard({ type: 'clear', clearImage, actorName: st.settings.nickname })
          .catch(() => {});
      }
    },

    setWhiteboardImage: async (image) => {
      const st = get();
      set({ whiteboardImage: image });
      if (st.connected && st.admissionState === 'admitted') {
        if (image) {
          await trysteroEngine.sendWhiteboard({ type: 'set_image', image }).catch(() => {});
        } else {
          await trysteroEngine
            .sendWhiteboard({ type: 'clear', clearImage: true, actorName: st.settings.nickname })
            .catch(() => {});
        }
      }
    },

    requestWhiteboardSync: async () => {
      if (get().connected && get().admissionState === 'admitted') {
        await trysteroEngine.sendWhiteboard({ type: 'sync_request' }).catch(() => {});
      }
    },
  };
});
