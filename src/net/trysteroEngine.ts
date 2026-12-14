import { joinRoom as joinNostr } from '@trystero-p2p/nostr';
import { joinRoom as joinMqtt } from '@trystero-p2p/mqtt';
import { joinRoom as joinTorrent } from '@trystero-p2p/torrent';
import type {
  AddMediaOptions,
  JsonValue,
  MessageAction,
  PeerInfo,
  PeerJoinContext,
  PeerLeaveContext,
  PeerMediaContext,
  RemoveMediaOptions,
  RoomError,
  SelfInfo,
} from '@trystero-p2p/nostr';
import type {
  ExposedPortInfo,
  IceServerConfig,
  PreferredVideoCodec,
  RdpInputEvent,
  RdpPermissions,
  ScreenQualityPreset,
  SignalingStrategy,
} from '../bridge/tauri';
import {
  computePerSenderWebRtcEncoding,
  getCodecTuningProfile,
} from '../rdp/rdpController';
import { deriveRelayCredentials } from './roomSecurity';
import {
  canReceiveCustomH265,
  canSendCustomH265,
  getCachedH265Capabilities,
} from '../media/h265Pipeline';

let preferredVideoCodecGlobal: PreferredVideoCodec = 'auto';
let targetVideoMaxBitrateBps = 14_000_000;
let targetVideoStartBitrateKbps = 2_500;
let targetVideoMaxFps = 60;
let sdpHookInstalled = false;

/**
 * Fixed pre-negotiated SCTP stream ID for Hypo's unordered low-latency video DataChannel (`hypo-llv`).
 * Using `negotiated: true, id: 100` on both peers avoids SDP renegotiation AND prevents
 * `@trystero-p2p/core`'s `pc.ondatachannel` handler from mistaking `hypo-llv` for its `"data"`
 * control channel (which previously closed `"data"` and kicked both peers out of the room!).
 */
export const HYPO_LLV_CHANNEL_LABEL = 'hypo-llv';
export const HYPO_LLV_CHANNEL_ID = 100;
/**
 * Dedicated pre-negotiated ordered SCTP stream (`id: 101`) for remote mouse/keyboard RDP input.
 * Isolates mouse clicks & keystrokes completely from Trystero's shared `"data"` channel
 * (so SSH tunnels, file transfers, or presence bursts can NEVER stall remote mouse clicks!).
 */
export const HYPO_RDP_CHANNEL_LABEL = 'hypo-rdp';
export const HYPO_RDP_CHANNEL_ID = 101;

// Per-RTCPeerConnection codec override (allows each viewer to choose their own codec independently!)
const pcCodecOverrides = new WeakMap<RTCPeerConnection, PreferredVideoCodec>();
// Defensive per-PC handler for any non-negotiated incoming `hypo-llv` channel (legacy peers)
const pcLlvChannelHandlers = new WeakMap<RTCPeerConnection, (ch: RTCDataChannel) => void>();
const pcRdpChannelHandlers = new WeakMap<RTCPeerConnection, (ch: RTCDataChannel) => void>();

export function setPreferredVideoCodec(codec: PreferredVideoCodec) {
  preferredVideoCodecGlobal = codec;
}

export function setPeerConnectionCodecOverride(
  pc: RTCPeerConnection,
  codec: PreferredVideoCodec,
) {
  pcCodecOverrides.set(pc, codec);
}

export function setTargetVideoEncoding(params: {
  maxBitrateBps: number;
  startBitrateKbps: number;
  maxFramerate: number;
}) {
  targetVideoMaxBitrateBps = Math.max(1_000_000, params.maxBitrateBps);
  targetVideoStartBitrateKbps = Math.max(1_000, params.startBitrateKbps);
  targetVideoMaxFps = Math.max(10, Math.min(60, params.maxFramerate));
}

export function getPreferredVideoCodec(): PreferredVideoCodec {
  return preferredVideoCodecGlobal;
}

// Prioritize hardware-accelerated codecs (H.265/HEVC, H.264/AVC) before software AV1 (libaom CPU bottleneck!)
const CODEC_PRIORITY_MAP: Record<PreferredVideoCodec, string[]> = {
  auto: ['video/h265', 'video/hevc', 'video/h264', 'video/vp9', 'video/av1', 'video/vp8'],
  h265: ['video/h265', 'video/hevc', 'video/h264', 'video/vp9', 'video/av1', 'video/vp8'],
  av1: ['video/av1', 'video/h265', 'video/hevc', 'video/h264', 'video/vp9', 'video/vp8'],
  h264: ['video/h264', 'video/h265', 'video/hevc', 'video/vp9', 'video/av1', 'video/vp8'],
  vp9: ['video/vp9', 'video/h264', 'video/h265', 'video/hevc', 'video/av1', 'video/vp8'],
  vp8: ['video/vp8', 'video/h264', 'video/vp9', 'video/h265', 'video/hevc', 'video/av1'],
};

/**
 * Injects WebRTC VBR start/min/max bitrate parameters into the video SDP section.
 * Keeps `minKbps` low (default 150 kbps) so static/low-FPS desktop screens drop to ~50-250 Kbps
 * instead of blasting megabits of RTX padding, while scaling smoothly up to `maxKbps` during motion.
 */
export function applyVideoSdpBitrateHint(
  sdp: string,
  startKbps = targetVideoStartBitrateKbps,
  minKbps = 150,
  maxKbps = Math.round(targetVideoMaxBitrateBps / 1000),
): string {
  if (!sdp || !sdp.includes('m=video')) return sdp;
  const lines = sdp.split('\r\n');
  let inVideo = false;
  const videoCodecPts = new Set<string>();
  const validVideoCodecs = new Set(['vp8', 'vp9', 'h264', 'h265', 'hevc', 'av1']);

  for (const line of lines) {
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video');
      continue;
    }
    if (inVideo && line.startsWith('a=rtpmap:')) {
      const m = /^a=rtpmap:(\d+)\s+([^/\s]+)/i.exec(line);
      if (m && validVideoCodecs.has(m[2].toLowerCase())) {
        videoCodecPts.add(m[1]);
      }
    }
  }

  inVideo = false;
  const out: string[] = [];

  for (const line of lines) {
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video');
      out.push(line);
      continue;
    }
    if (inVideo && line.startsWith('a=fmtp:') && !line.includes('apt=')) {
      const fm = /^a=fmtp:(\d+)\s+/.exec(line);
      const ptAllowed = !fm || videoCodecPts.size === 0 || videoCodecPts.has(fm[1]);
      if (ptAllowed && !line.includes('x-google-start-bitrate')) {
        out.push(
          `${line};x-google-start-bitrate=${startKbps};x-google-min-bitrate=${minKbps};x-google-max-bitrate=${maxKbps}`,
        );
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\r\n');
}

/**
 * Tunes Opus audio fmtp parameters for crisp high-bitrate audio + DTX during silence.
 */
export function applyAudioSdpTuning(sdp: string): string {
  if (!sdp || !sdp.includes('m=audio')) return sdp;
  const lines = sdp.split('\r\n');
  let inAudio = false;
  const opusPts = new Set<string>();

  for (const line of lines) {
    if (line.startsWith('m=')) {
      inAudio = line.startsWith('m=audio');
      continue;
    }
    if (inAudio && line.startsWith('a=rtpmap:')) {
      const m = /^a=rtpmap:(\d+)\s+opus\//i.exec(line);
      if (m) opusPts.add(m[1]);
    }
  }
  if (opusPts.size === 0) return sdp;

  inAudio = false;
  const out: string[] = [];
  for (const line of lines) {
    if (line.startsWith('m=')) {
      inAudio = line.startsWith('m=audio');
      out.push(line);
      continue;
    }
    if (inAudio && line.startsWith('a=fmtp:')) {
      const m = /^a=fmtp:(\d+)\s+(.*)$/.exec(line);
      if (m && opusPts.has(m[1])) {
        let params = m[2];
        const addParam = (key: string, val: string) => {
          if (!new RegExp(`(?:^|;)${key}=`).test(params)) {
            params += `;${key}=${val}`;
          }
        };
        addParam('useinbandfec', '1');
        addParam('usedtx', '1');
        addParam('stereo', '1');
        addParam('sprop-stereo', '1');
        addParam('maxaveragebitrate', '128000');
        out.push(`a=fmtp:${m[1]} ${params}`);
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\r\n');
}

/**
 * Reorders video payload types in SDP `m=video` lines to prioritize the chosen codec
 * (keeping associated RTX payload types right next to their primary codec).
 */
export function applyVideoCodecOrderToSdp(
  sdp: string,
  preferred: PreferredVideoCodec = preferredVideoCodecGlobal,
): string {
  if (!sdp || !sdp.includes('m=video')) return sdp;
  const priority = CODEC_PRIORITY_MAP[preferred] ?? CODEC_PRIORITY_MAP.auto;
  const sections = sdp.split(/(?=m=)/);

  const reordered = sections.map((sec) => {
    if (!sec.startsWith('m=video')) return sec;
    const lines = sec.split('\r\n');
    const mParts = lines[0].split(' ');
    if (mParts.length <= 4) return sec;

    const header = mParts.slice(0, 3);
    const payloads = mParts.slice(3);

    const ptToMime = new Map<string, string>();
    const aptToRtx = new Map<string, string[]>();
    const rtxPts = new Set<string>();

    for (const line of lines) {
      const rm = /^a=rtpmap:(\d+)\s+([^/\s]+)/i.exec(line);
      if (rm) {
        ptToMime.set(rm[1], `video/${rm[2].toLowerCase()}`);
      }
      const fm = /^a=fmtp:(\d+)\s+.*apt=(\d+)/i.exec(line);
      if (fm) {
        rtxPts.add(fm[1]);
        const list = aptToRtx.get(fm[2]) ?? [];
        list.push(fm[1]);
        aptToRtx.set(fm[2], list);
      }
    }

    const rankMime = (mime?: string) => {
      if (!mime) return 99;
      const idx = priority.indexOf(mime.toLowerCase());
      return idx === -1 ? 99 : idx;
    };

    const primaryPts = payloads.filter((pt) => !rtxPts.has(pt));
    primaryPts.sort((a, b) => rankMime(ptToMime.get(a)) - rankMime(ptToMime.get(b)));

    const nextPayloads: string[] = [];
    const used = new Set<string>();
    for (const pt of primaryPts) {
      if (!used.has(pt)) {
        nextPayloads.push(pt);
        used.add(pt);
      }
      const rtxList = aptToRtx.get(pt);
      if (rtxList) {
        for (const r of rtxList) {
          if (payloads.includes(r) && !used.has(r)) {
            nextPayloads.push(r);
            used.add(r);
          }
        }
      }
    }
    for (const pt of payloads) {
      if (!used.has(pt)) {
        nextPayloads.push(pt);
        used.add(pt);
      }
    }

    lines[0] = [...header, ...nextPayloads].join(' ');
    return lines.join('\r\n');
  });

  return reordered.join('');
}

export interface VideoCodecOption {
  id: PreferredVideoCodec;
  label: string;
  supported: boolean;
  gpuHint: boolean;
}

export function listAvailableVideoCodecs(
  direction: 'receive' | 'send' = 'receive',
): VideoCodecOption[] {
  const caps =
    direction === 'receive' && typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities
      ? RTCRtpReceiver.getCapabilities('video')?.codecs ?? []
      : typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities
        ? RTCRtpSender.getCapabilities('video')?.codecs ?? []
        : [];
  const mimes = new Set(caps.map((c) => c.mimeType.toLowerCase()));
  const hasCaps = mimes.size > 0;

  const h265NativeRecv = hasCaps ? mimes.has('video/h265') || mimes.has('video/hevc') : true;
  const h265Supported =
    h265NativeRecv ||
    (direction === 'receive' ? canReceiveCustomH265() : canSendCustomH265());

  return [
    {
      id: 'auto',
      label: 'Otomatik (En İyi)',
      supported: true,
      gpuHint: true,
    },
    {
      id: 'h265',
      label: 'H.265 / HEVC (GPU)',
      supported: h265Supported,
      gpuHint: true,
    },
    {
      id: 'av1',
      label: 'AV1 (Yüksek Sıkıştırma)',
      supported: hasCaps ? mimes.has('video/av1') : true,
      gpuHint: false,
    },
    {
      id: 'h264',
      label: 'H.264 / AVC (GPU)',
      supported: hasCaps ? mimes.has('video/h264') : true,
      gpuHint: true,
    },
    {
      id: 'vp9',
      label: 'VP9 (WebRTC)',
      supported: hasCaps ? mimes.has('video/vp9') : true,
      gpuHint: false,
    },
    {
      id: 'vp8',
      label: 'VP8 (Uyumlu)',
      supported: hasCaps ? mimes.has('video/vp8') : true,
      gpuHint: false,
    },
  ];
}

/**
 * Reorders video codecs so the target codec (default 'auto' -> GPU H.265 / AV1 / H.264 / VP9 / VP8)
 * is negotiated first.
 */
export function buildPrioritizedVideoCodecs(
  codecs: RTCRtpCodec[],
  preferred: PreferredVideoCodec = preferredVideoCodecGlobal,
): RTCRtpCodec[] {
  const priority = CODEC_PRIORITY_MAP[preferred] ?? CODEC_PRIORITY_MAP.auto;
  const rank = (mime: string) => {
    const idx = priority.indexOf(mime.toLowerCase());
    return idx === -1 ? 99 : idx;
  };
  return [...codecs].sort((a, b) => rank(a.mimeType) - rank(b.mimeType));
}

export function applyVideoCodecPreferences(
  pc: RTCPeerConnection,
  preferred?: PreferredVideoCodec,
): boolean {
  const effective = preferred ?? pcCodecOverrides.get(pc) ?? preferredVideoCodecGlobal;
  const senderCaps =
    typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities
      ? RTCRtpSender.getCapabilities('video')?.codecs ?? []
      : [];
  const recvCaps =
    typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities
      ? RTCRtpReceiver.getCapabilities('video')?.codecs ?? []
      : [];
  if (!senderCaps.length && !recvCaps.length) return false;

  const prioritizedSend = buildPrioritizedVideoCodecs(
    senderCaps.length > 0 ? senderCaps : recvCaps,
    effective,
  );
  const prioritizedRecv = buildPrioritizedVideoCodecs(
    recvCaps.length > 0 ? recvCaps : senderCaps,
    effective,
  );
  let applied = false;
  for (const transceiver of pc.getTransceivers?.() ?? []) {
    const hasSendVideo = transceiver.sender?.track?.kind === 'video';
    const hasRecvVideo = transceiver.receiver?.track?.kind === 'video';
    const isVideo = hasSendVideo || hasRecvVideo;
    if (isVideo && typeof transceiver.setCodecPreferences === 'function') {
      const isRecvOnly =
        transceiver.direction === 'recvonly' || (!hasSendVideo && hasRecvVideo);
      const list = isRecvOnly ? prioritizedRecv : prioritizedSend;
      try {
        transceiver.setCodecPreferences(list);
        applied = true;
      } catch {
        // fallback: SDP codec reordering in setLocalDescription hook handles this cleanly
      }
    }
  }
  return applied;
}

function tuneSdpForPeer(pc: RTCPeerConnection, sdp: string): string {
  const codec = pcCodecOverrides.get(pc) ?? preferredVideoCodecGlobal;
  const profile = getCodecTuningProfile(codec);
  const startKbps = Math.max(1200, Math.min(profile.sdpStartKbps, targetVideoStartBitrateKbps + 600));
  const maxKbps = Math.max(
    1800,
    Math.round((targetVideoMaxBitrateBps / 1000) * profile.bitrateScale),
  );
  let tuned = applyVideoCodecOrderToSdp(sdp, codec);
  tuned = applyVideoSdpBitrateHint(tuned, startKbps, 150, maxKbps);
  tuned = applyAudioSdpTuning(tuned);
  return tuned;
}

/**
 * Hooks RTCPeerConnection.prototype.createOffer, createAnswer, setLocalDescription, AND ondatachannel once.
 * Critical fixes:
 * 1) @trystero-p2p/core v0.27 uses implicit `pc.setLocalDescription()` (no args), which bypasses
 *    createOffer/createAnswer. Hooking setLocalDescription with a safe fallback ensures SDP tuning
 *    applies cleanly AND can never throw an error that makes Trystero kick a peer.
 * 2) Intercepts `pc.ondatachannel` so even if a legacy peer opens a non-negotiated `hypo-llv`
 *    channel, Trystero's handler never receives it and never closes its `"data"` control channel.
 */
export function installH265PreferredHook() {
  if (sdpHookInstalled || typeof RTCPeerConnection === 'undefined') return;
  sdpHookInstalled = true;
  const origOffer = RTCPeerConnection.prototype.createOffer;
  const origAnswer = RTCPeerConnection.prototype.createAnswer;
  const origSetLocal = RTCPeerConnection.prototype.setLocalDescription;

  // Defensive guard: prevent Trystero's `pc.ondatachannel` from hijacking `hypo-llv`
  const onDcDesc = Object.getOwnPropertyDescriptor(RTCPeerConnection.prototype, 'ondatachannel');
  if (onDcDesc && onDcDesc.configurable && typeof onDcDesc.set === 'function') {
    const origGet = onDcDesc.get;
    const origSet = onDcDesc.set;
    const rawHandlers = new WeakMap<RTCPeerConnection, ((ev: RTCDataChannelEvent) => unknown) | null>();
    Object.defineProperty(RTCPeerConnection.prototype, 'ondatachannel', {
      configurable: true,
      enumerable: onDcDesc.enumerable ?? true,
      get(this: RTCPeerConnection) {
        return rawHandlers.get(this) ?? (origGet ? origGet.call(this) : null);
      },
      set(this: RTCPeerConnection, handler: ((ev: RTCDataChannelEvent) => unknown) | null) {
        rawHandlers.set(this, handler);
        if (typeof handler !== 'function') {
          origSet.call(this, handler);
          return;
        }
        origSet.call(this, function (this: RTCPeerConnection, ev: RTCDataChannelEvent) {
          if (ev?.channel?.label === HYPO_LLV_CHANNEL_LABEL) {
            const llvCb = pcLlvChannelHandlers.get(this);
            if (llvCb) {
              try {
                llvCb(ev.channel);
              } catch {
                // ignore
              }
            }
            return;
          }
          if (ev?.channel?.label === HYPO_RDP_CHANNEL_LABEL) {
            const rdpCb = pcRdpChannelHandlers.get(this);
            if (rdpCb) {
              try {
                rdpCb(ev.channel);
              } catch {
                // ignore
              }
            }
            return;
          }
          return handler.call(this, ev);
        });
      },
    });
  }

  RTCPeerConnection.prototype.createOffer = (async function (
    this: RTCPeerConnection,
    ...args: unknown[]
  ) {
    try {
      applyVideoCodecPreferences(this);
    } catch {
      // ignore
    }
    const desc = (await (origOffer as (...a: unknown[]) => Promise<RTCSessionDescriptionInit>).apply(
      this,
      args,
    )) as RTCSessionDescriptionInit;
    if (desc?.sdp) {
      desc.sdp = tuneSdpForPeer(this, desc.sdp);
    }
    return desc;
  }) as typeof RTCPeerConnection.prototype.createOffer;

  RTCPeerConnection.prototype.createAnswer = (async function (
    this: RTCPeerConnection,
    ...args: unknown[]
  ) {
    try {
      applyVideoCodecPreferences(this);
    } catch {
      // ignore
    }
    const desc = (await (origAnswer as (...a: unknown[]) => Promise<RTCSessionDescriptionInit>).apply(
      this,
      args,
    )) as RTCSessionDescriptionInit;
    if (desc?.sdp) {
      desc.sdp = tuneSdpForPeer(this, desc.sdp);
    }
    return desc;
  }) as typeof RTCPeerConnection.prototype.createAnswer;

  RTCPeerConnection.prototype.setLocalDescription = (async function (
    this: RTCPeerConnection,
    description?: RTCLocalSessionDescriptionInit,
  ) {
    if (description?.type === 'rollback') {
      return (origSetLocal as (d?: RTCLocalSessionDescriptionInit) => Promise<void>).call(
        this,
        description,
      );
    }
    try {
      applyVideoCodecPreferences(this);
    } catch {
      // ignore
    }
    if (!description) {
      try {
        const isAnswer =
          this.signalingState === 'have-remote-offer' ||
          this.signalingState === 'have-local-pranswer';
        const generated = isAnswer
          ? await (origAnswer as () => Promise<RTCSessionDescriptionInit>).call(this)
          : await (origOffer as () => Promise<RTCSessionDescriptionInit>).call(this);
        if (generated?.sdp) {
          generated.sdp = tuneSdpForPeer(this, generated.sdp);
        }
        return await (origSetLocal as (d?: RTCLocalSessionDescriptionInit) => Promise<void>).call(
          this,
          generated,
        );
      } catch {
        // Safe fallback: let browser perform native implicit setLocalDescription so peer is never kicked!
        return (origSetLocal as (d?: RTCLocalSessionDescriptionInit) => Promise<void>).call(this);
      }
    }
    if (description.sdp) {
      try {
        const tuned: RTCLocalSessionDescriptionInit = {
          ...description,
          sdp: tuneSdpForPeer(this, description.sdp),
        };
        return await (origSetLocal as (d?: RTCLocalSessionDescriptionInit) => Promise<void>).call(
          this,
          tuned,
        );
      } catch {
        return (origSetLocal as (d?: RTCLocalSessionDescriptionInit) => Promise<void>).call(
          this,
          description,
        );
      }
    }
    return (origSetLocal as (d?: RTCLocalSessionDescriptionInit) => Promise<void>).call(
      this,
      description,
    );
  }) as typeof RTCPeerConnection.prototype.setLocalDescription;
}

export function detectBrowserH265Support(): boolean {
  const capsCache = getCachedH265Capabilities();
  if (capsCache.nativeWebRtcSend || capsCache.nativeWebRtcRecv || capsCache.webCodecsEncodeCodec) {
    return true;
  }
  if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return false;
  const caps = RTCRtpSender.getCapabilities('video');
  return Boolean(
    caps?.codecs?.some((c) => {
      const m = c.mimeType.toLowerCase();
      return m === 'video/h265' || m === 'video/hevc';
    }),
  );
}

export type StreamKind = 'voice' | 'system_audio' | 'rdp_screen' | 'webcam';

export interface StreamMeta {
  kind: StreamKind;
  streamKey?: string;
  label?: string;
  appName?: string;
  monitorId?: string;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  [key: string]: JsonValue | undefined;
}

export type ConnectionRoute = 'none' | 'lan' | 'p2p' | 'relay';

/** Default fast multi-STUN list for 100% direct P2P hole-punching (zero third-party TURN by default). */
export const DEFAULT_DIRECT_P2P_STUN_SERVERS: IceServerConfig[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
];

/**
 * Builds an ICE configuration optimized for 100% direct P2P NAT traversal:
 * - Always merges fast multi-STUN (Cloudflare + Google) first so UDP hole-punching runs immediately.
 * - Preserves any optional user-added custom STUN/TURN entries without ever forcing relay-only mode
 *   (`iceTransportPolicy: 'all'` always prefers host LAN -> direct srflx P2P -> optional relay fallback).
 * - Uses `iceCandidatePoolSize: 4` and `bundlePolicy: 'max-bundle'` to pre-allocate UDP NAT bindings
 *   and multiplex all media/data on a single UDP port for much higher first-try hole-punch success.
 */
export function buildDirectP2pRtcConfig(userIceServers: IceServerConfig[] = []): RTCConfiguration {
  const seen = new Set<string>();
  const iceServers: RTCIceServer[] = [];

  const pushEntry = (s: IceServerConfig) => {
    const url = s.urls?.trim();
    if (!url) return;
    const dedupeKey = `${url.toLowerCase()}|${s.username ?? ''}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    const entry: RTCIceServer = { urls: url };
    if (s.username) entry.username = s.username;
    if (s.credential) entry.credential = s.credential;
    iceServers.push(entry);
  };

  // Always place fast STUN servers first for zero-TURN direct P2P hole-punching
  for (const stun of DEFAULT_DIRECT_P2P_STUN_SERVERS) {
    pushEntry(stun);
  }
  for (const custom of userIceServers) {
    pushEntry(custom);
  }

  return {
    iceServers,
    iceCandidatePoolSize: 4,
    bundlePolicy: 'max-bundle',
    iceTransportPolicy: 'all',
  };
}

/** In-App Cryptographic Challenge-Response & Waiting-Room Admission Protocol */
export type AuthPayload =
  | {
      type: 'challenge';
      nonce: string;
      admitted: boolean;
      joinedAt: number;
      roomAgeMs?: number;
      nickname: string;
      userColor: string;
    }
  | {
      type: 'proof';
      proof: string;
      senderNonce: string;
      verifierNonce: string;
      admitted: boolean;
      joinedAt: number;
      roomAgeMs?: number;
      nickname: string;
      userColor: string;
      virtualIp: string;
    }
  | { type: 'waiting_approval'; memberCount: number; totpAvailable?: boolean }
  | { type: 'totp_join'; code: string; autoStartRdp?: boolean }
  | { type: 'rdp_resume_auth'; resumeToken: string }
  | { type: 'approved'; approverName: string }
  | { type: 'member_admitted'; peerId: string; approverName: string }
  | { type: 'member_denied'; peerId: string }
  | { type: 'reject'; reason: 'wrong_password' | 'denied_by_host' | 'totp_failed'; detail?: string };

export interface PeerPresence {
  nickname: string;
  userColor?: string;
  muted: boolean;
  deafened: boolean;
  speaking: boolean;
  clutch: boolean;
  sharingSystemAudio: boolean;
  systemAudioLabel?: string;
  sharingScreen: boolean;
  screenMonitorId?: string;
  screenCount?: number;
  sharingWebcam?: boolean;
  webcamFacingMode?: 'user' | 'environment';
  watchingPeerId?: string | null;
  exposedPorts?: ExposedPortInfo[];
  virtualIp?: string;
  vnicActive?: boolean;
  totpEnabled?: boolean;
}

export type ChatAttachmentKind = 'image' | 'audio' | 'video' | 'file';

export interface ChatAttachmentMeta {
  attachmentId: string;
  kind: ChatAttachmentKind;
  filename: string;
  mimeType: string;
  size: number;
  durationSec?: number;
  thumbnailDataUrl?: string;
  requiresAccept: boolean;
  transferId?: string;
  // Local runtime presentation state (not sent over network or ignored on receive)
  localUrl?: string;
  savedPath?: string;
  transferStatus?: 'pending_accept' | 'transferring' | 'ready' | 'rejected' | 'cancelled' | 'error';
  progressPct?: number;
}

export interface ChatPayload {
  id: string;
  senderId: string;
  senderName: string;
  senderColor?: string;
  text: string;
  ts: number;
  attachment?: ChatAttachmentMeta;
}

export type RdpCtrlPayload =
  | {
      type: 'request';
      requesterName: string;
      wantKeyboard: boolean;
      wantMouse: boolean;
      wantClipboard: boolean;
      autoStartScreen?: boolean;
    }
  | { type: 'grant'; monitorId: string | null; permissions: RdpPermissions }
  | { type: 'deny'; reason?: string }
  | { type: 'revoke'; reason?: string; endTotpSession?: boolean }
  | { type: 'clipboard'; text: string }
  | { type: 'clipboard_request' }
  | { type: 'screen_request'; requesterName: string }
  | { type: 'screen_request_deny'; reason?: string }
  | { type: 'totp_unattended_request'; requesterName: string; code: string; mode: 'screen' | 'rdp' }
  | { type: 'totp_unattended_granted'; mode: 'screen' | 'rdp' }
  | { type: 'totp_unattended_denied'; reason: string }
  | {
      type: 'watch_subscribe';
      codec?: PreferredVideoCodec;
      qualityPreset?: ScreenQualityPreset;
      activeStreamIndices?: number[] | null;
      supportsNativeH265?: boolean;
      supportsWebCodecsH265Dec?: boolean;
      supportsWebCodecsH264Dec?: boolean;
    }
  | { type: 'watch_unsubscribe'; closeTotpSession?: boolean }
  | {
      type: 'watch_codec_change';
      codec: PreferredVideoCodec;
      supportsNativeH265?: boolean;
      supportsWebCodecsH265Dec?: boolean;
      supportsWebCodecsH264Dec?: boolean;
    }
  | {
      type: 'watch_quality_change';
      qualityPreset: ScreenQualityPreset;
    }
  | {
      type: 'watch_active_streams';
      streamIndices: number[] | null;
    }
  | {
      type: 'host_elevating';
      resumeToken: string;
      expiresAt: number;
      hostNickname: string;
    }
  | {
      type: 'rdp_resume_ready';
      resumeToken: string;
      codec?: PreferredVideoCodec;
      qualityPreset?: ScreenQualityPreset;
      activeStreamIndices?: number[] | null;
      supportsNativeH265?: boolean;
      supportsWebCodecsH265Dec?: boolean;
      supportsWebCodecsH264Dec?: boolean;
    }
  | {
      type: 'uipi_status';
      blocked: boolean;
      windowTitle?: string | null;
      hostIsAdmin?: boolean;
    }
  | {
      type: 'llv_mode';
      active: boolean;
      codec: 'h264' | 'h265';
      streams: Array<{
        streamIdx: number;
        streamKey: string;
        label: string;
        monitorId?: string;
        width: number;
        height: number;
      }>;
    }
  | { type: 'llv_keyframe_req'; streamIdx?: number }
  | { type: 'udp_media_offer'; port: number; candidates: string[]; keyHex: string; sessionId: number }
  | { type: 'udp_media_answer'; port: number; candidates: string[]; sessionId: number }
  | { type: 'udp_media_stop' }
  | {
      type: 'h265_mode';
      active: boolean;
      streams: Array<{
        streamIdx: number;
        streamKey: string;
        label: string;
        monitorId?: string;
        width: number;
        height: number;
      }>;
    }
  | { type: 'h265_keyframe_req'; streamIdx?: number }
  | { type: 'stream_meta_update'; streamKey: string; label: string; monitorId?: string };

export type FileMetaPayload =
  | {
      type: 'offer';
      transferId: string;
      filename: string;
      size: number;
      chunkSize: number;
      totalChunks: number;
      sha256: string;
      senderName: string;
      destHint?: 'desktop' | 'downloads';
      autoAccept?: boolean;
      chatMessageId?: string;
      attachmentId?: string;
      mimeType?: string;
    }
  | { type: 'accept'; transferId: string; resumeFromChunk?: number }
  | { type: 'reject'; transferId: string }
  | { type: 'complete'; transferId: string }
  | { type: 'cancel'; transferId: string };

export interface FileAckPayload {
  transferId: string;
  chunkIndex: number;
}

export interface FileChunkMeta {
  transferId: string;
  chunkIndex: number;
  totalChunks: number;
  [key: string]: JsonValue;
}

export type VnetCtrlPayload =
  | { type: 'open'; connId: number; targetPort: number }
  | { type: 'open_ack'; connId: number }
  | { type: 'open_err'; connId: number; error: string }
  | { type: 'close'; connId: number; finalSeq?: number };

export interface VnetDataMeta {
  connId: number;
  seq: number;
  [key: string]: JsonValue;
}

export type WhiteboardTool =
  | 'pen'
  | 'highlighter'
  | 'line'
  | 'arrow'
  | 'rect'
  | 'ellipse'
  | 'text'
  | 'eraser';

export interface WhiteboardPoint {
  x: number;
  y: number;
}

export interface WhiteboardOp {
  id: string;
  authorId: string;
  authorName: string;
  tool: WhiteboardTool;
  color: string;
  size: number;
  points: WhiteboardPoint[];
  text?: string;
  ts: number;
}

export interface WhiteboardBgImage {
  imageId: string;
  name: string;
  width: number;
  height: number;
  dataUrl: string;
  authorName: string;
}

export type WhiteboardPayload =
  | { type: 'op'; op: WhiteboardOp }
  | { type: 'undo'; opId: string; actorName: string }
  | { type: 'clear'; clearImage: boolean; actorName: string }
  | { type: 'set_image'; image: WhiteboardBgImage }
  | { type: 'sync_request' }
  | { type: 'sync_state'; image: WhiteboardBgImage | null; ops: WhiteboardOp[] };

export interface NetworkHealthStats {
  rttMs: number;
  jitterMs: number;
  packetLossPct: number;
  availableBitrateKbps: number;
  uploadKbps: number;
  downloadKbps: number;
  totalSentMB: number;
  totalReceivedMB: number;
  fps: number;
  resolution: string;
  peerCount: number;
  viewerCount: number;
  activeVideoCodec: string;
  gpuAccelerated: boolean;
}

export interface CustomH265Stats {
  active: boolean;
  codec?: 'H264' | 'H265';
  bytesSent: number;
  bytesRecv: number;
  fps: number;
  resolution: string;
  gpuAccelerated: boolean;
}

export interface PeerLinkProbe {
  rttMs: number;
  jitterMs: number;
  packetLossPct: number;
  availableBitrateKbps: number;
}

export interface LowLatencySendTelemetry {
  maxBufferedBytes: number;
  droppedDeltaFrames: number;
  openUnorderedCount: number;
  needKeyframeAfterDrain: boolean;
}

export interface StatsQueryOptions {
  mode?: 'broadcaster' | 'viewer' | 'idle';
  watchingPeerId?: string | null;
  viewerPeerIds?: string[];
  customH265Stats?: CustomH265Stats;
  customVideoStats?: CustomH265Stats;
}

/** Matches @trystero-p2p/core v0.27 Room API */
export interface TrysteroRoomLike {
  leave: () => Promise<void> | void;
  getSelf?: () => Promise<SelfInfo>;
  getPeers: () => Record<string, PeerInfo>;
  onPeerJoin: (cb: (ctx: PeerJoinContext) => unknown) => () => void;
  onPeerLeave: (cb: (ctx: PeerLeaveContext) => unknown) => () => void;
  addStream: (stream: MediaStream, options?: AddMediaOptions) => Promise<void> | void;
  removeStream: (stream: MediaStream, options?: RemoveMediaOptions) => void;
  onPeerStream: (cb: (stream: MediaStream, ctx: PeerMediaContext) => unknown) => () => void;
  onError?: (cb: (err: RoomError) => unknown) => () => void;
  makeAction: <T = unknown>(namespace: string) => MessageAction<T>;
}

export type JoinRoomFn = (config: Record<string, unknown>, roomId: string) => TrysteroRoomLike;

const STRATEGY_ORDER: SignalingStrategy[] = ['nostr', 'mqtt', 'torrent'];

// Live-verified fast signaling relays (513-1657ms 2-client #x delivery; dropped 4.2s relay.nostr.net
// and dead soloco.nl while keeping 4 overlapping Trystero defaults for older-build compatibility).
export const RELIABLE_NOSTR_RELAYS: string[] = [
  'wss://nostrelay.circum.space',
  'wss://relay.primal.net',
  'wss://nos.lol',
  'wss://relay.snort.social',
  'wss://relay.fundstr.me',
  'wss://no.str.cr',
  'wss://relay.ditto.pub',
];

export const RELIABLE_MQTT_RELAYS: string[] = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://public:public@public.cloud.shiftr.io',
  'wss://broker.hivemq.com:8884/mqtt',
];

const DEFAULT_STRATEGIES: Record<SignalingStrategy, JoinRoomFn> = {
  nostr: joinNostr as unknown as JoinRoomFn,
  mqtt: joinMqtt as unknown as JoinRoomFn,
  torrent: joinTorrent as unknown as JoinRoomFn,
};

export interface EngineCallbacks {
  onPeerJoin?: (peerId: string) => void;
  onPeerLeave?: (peerId: string) => void;
  onAuth?: (payload: AuthPayload, peerId: string) => void;
  onPeerStream?: (stream: MediaStream, peerId: string, meta: StreamMeta) => void;
  onPresence?: (presence: PeerPresence, peerId: string) => void;
  onChat?: (msg: ChatPayload, peerId: string) => void;
  onRdpCtrl?: (ctrl: RdpCtrlPayload, peerId: string) => void;
  onRdpInput?: (input: RdpInputEvent, peerId: string) => void;
  onFileMeta?: (meta: FileMetaPayload, peerId: string) => void;
  onFileChunk?: (chunk: Uint8Array, peerId: string, meta: FileChunkMeta) => void;
  onFileAck?: (ack: FileAckPayload, peerId: string) => void;
  onVnetCtrl?: (ctrl: VnetCtrlPayload, peerId: string) => void;
  onVnetData?: (bytes: Uint8Array, peerId: string, connId: number, seq: number) => void;
  onVnetIpPacket?: (packet: Uint8Array, peerId: string) => void;
  onWhiteboard?: (payload: WhiteboardPayload, peerId: string) => void;
  onH265Packet?: (packet: Uint8Array, peerId: string) => void;
  onLowLatencyVideoPacket?: (packet: Uint8Array, peerId: string) => void;
  onLowLatencyChannelOpen?: (peerId: string) => void;
  onStrategyChange?: (strategy: SignalingStrategy) => void;
  onRoomError?: (err: RoomError) => void;
}

export class TrysteroEngine {
  private room: TrysteroRoomLike | null = null;
  // Keyed by unique streamKey (e.g., "voice", "rdp_screen:mon_1", "rdp_screen:mon_2")
  private activeStreams = new Map<
    string,
    { stream: MediaStream; meta: StreamMeta; demandDriven: boolean }
  >();
  // Track which peers have received which stream keys
  private streamRecipients = new Map<string, Set<string>>();
  // Per-peer codec preferences (viewer-selected codecs)
  private peerCodecPrefs = new Map<string, PreferredVideoCodec>();
  // Peers whose standard WebRTC video senders are paused because custom GPU H.265 / LLV channel is active
  private pausedVideoPeers = new Set<string>();
  // Dedicated pre-negotiated unordered RTCDataChannels (`hypo-llv`, id: 100) per peer
  private llvChannels = new Map<string, RTCDataChannel>();
  // Dedicated pre-negotiated ordered RTCDataChannels (`hypo-rdp`, id: 101) for zero-stall RDP input
  private rdpChannels = new Map<string, RTCDataChannel>();
  private llvBoundPcs = new WeakSet<RTCPeerConnection>();
  private llvDroppedDeltas = 0;
  private llvNeedKeyframePeers = new Set<string>();
  private llvNeedKeyframeDrainFlag = false;
  // BDP link hints for 110ms+ WAN backpressure sizing (prevents dropping deltas on normal IDRs!)
  private llvLinkRttMs = 50;
  private llvLinkBitrateKbps = 3500;
  // Safe fallback token-bucket per peer so Trystero's reliable `"data"` channel can NEVER overflow (>1MB -> failPeer)
  private llvFallbackBucket = new Map<string, { tokensBytes: number; lastTs: number; lastKeyTs: number }>();
  private h265InFlightPeers = new Map<string, number>();
  // Voice zero-traffic state: when false, voice RTP senders are set to null track (0 B/s)
  private voiceTransmitting = true;
  private voicePublishedPeers = new Set<string>();
  private voiceSenders = new WeakSet<RTCRtpSender>();
  private voiceTrackRef: MediaStreamTrack | null = null;
  // Webcam sender tracking (isolates webcam tracks from RDP screen share sweeps & enables seamless camera flip)
  private webcamSenders = new WeakSet<RTCRtpSender>();

  // Security Quarantine Gate: only peers in `admittedPeers` receive streams or pass non-auth actions!
  private admittedPeers = new Set<string>();
  private notifiedPeers = new Set<string>();
  private requireAdmissionGate = true;
  private strategies: Record<SignalingStrategy, JoinRoomFn>;
  private currentStrategy: SignalingStrategy = 'nostr';
  private callbacks: EngineCallbacks = {};
  private roomId = '';
  private _selfId = `hypo-${Math.random().toString(36).slice(2, 10)}`;
  private selfIdReady: Promise<string> | null = null;
  private lastConnectParams: {
    roomId: string;
    strategy: SignalingStrategy;
    autoFailover?: boolean;
    iceServers: IceServerConfig[];
  } | null = null;

  // Bandwidth delta tracking across getStats() polls
  private lastStatsTs = 0;
  private lastBytesSent = 0;
  private lastBytesRecv = 0;
  private lastStatsModeKey = '';

  private authAction: MessageAction<AuthPayload> | null = null;
  private presenceAction: MessageAction<PeerPresence> | null = null;
  private chatAction: MessageAction<ChatPayload> | null = null;
  private rdpCtrlAction: MessageAction<RdpCtrlPayload> | null = null;
  private rdpInputAction: MessageAction<RdpInputEvent> | null = null;
  private fileMetaAction: MessageAction<FileMetaPayload> | null = null;
  private fileChunkAction: MessageAction<Uint8Array> | null = null;
  private fileAckAction: MessageAction<FileAckPayload> | null = null;
  private vnetCtrlAction: MessageAction<VnetCtrlPayload> | null = null;
  private vnetDataAction: MessageAction<Uint8Array> | null = null;
  private vnetIpAction: MessageAction<Uint8Array> | null = null;
  private whiteboardAction: MessageAction<WhiteboardPayload> | null = null;
  private h265VideoAction: MessageAction<Uint8Array> | null = null;

  constructor(
    customStrategies?: Partial<Record<SignalingStrategy, JoinRoomFn>>,
    options?: { requireAdmissionGate?: boolean },
  ) {
    this.strategies = { ...DEFAULT_STRATEGIES, ...customStrategies };
    if (options && typeof options.requireAdmissionGate === 'boolean') {
      this.requireAdmissionGate = options.requireAdmissionGate;
    }
  }

  public get selfId(): string {
    return this._selfId;
  }

  public async ensureSelfId(): Promise<string> {
    if (this.selfIdReady) {
      try {
        await this.selfIdReady;
      } catch {
        // ignore
      }
    }
    return this._selfId;
  }

  public get strategy(): SignalingStrategy {
    return this.currentStrategy;
  }

  public get connectedRoomId(): string {
    return this.roomId;
  }

  public get isConnected(): boolean {
    return this.room !== null;
  }

  public setCallbacks(cb: EngineCallbacks) {
    this.callbacks = cb;
  }

  public isPeerAdmitted(peerId: string): boolean {
    return !this.requireAdmissionGate || this.admittedPeers.has(peerId);
  }

  public getAdmittedPeerIds(): string[] {
    return Array.from(this.admittedPeers);
  }

  public getConnectedPeerIds(): string[] {
    if (!this.room) return [];
    try {
      return Object.keys(this.room.getPeers() ?? {});
    } catch {
      return [];
    }
  }

  public resetStatsBaseline() {
    this.lastStatsTs = 0;
    this.lastBytesSent = 0;
    this.lastBytesRecv = 0;
    this.lastStatsModeKey = '';
  }

  public setPeerVideoCodecPreference(peerId: string, codec: PreferredVideoCodec) {
    this.peerCodecPrefs.set(peerId, codec);
    const pc = this.room?.getPeers()?.[peerId]?.connection;
    if (pc) {
      setPeerConnectionCodecOverride(pc, codec);
      applyVideoCodecPreferences(pc, codec);
    }
  }

  /**
   * Triggers live WebRTC renegotiation on a specific viewer's RTCPeerConnection
   * to switch the video encoder to the viewer's chosen codec without affecting other viewers.
   */
  public async renegotiateVideoCodecForPeer(
    peerId: string,
    codec: PreferredVideoCodec,
  ): Promise<void> {
    this.setPeerVideoCodecPreference(peerId, codec);
    const pc = this.room?.getPeers()?.[peerId]?.connection;
    if (!pc) return;
    applyVideoCodecPreferences(pc, codec);
    try {
      // Trigger Trystero's internal polite renegotiation (peer.mjs pc.onnegotiationneeded -> setLocalDescription())
      if (typeof pc.onnegotiationneeded === 'function') {
        pc.onnegotiationneeded(new Event('negotiationneeded'));
      } else {
        pc.dispatchEvent(new Event('negotiationneeded'));
      }
    } catch {
      // ignore transient renegotiation state
    }
    window.setTimeout(() => {
      this.applyAdaptiveVideoEncoding({
        maxBitrateBps: targetVideoMaxBitrateBps,
        maxFramerate: targetVideoMaxFps,
        scaleResolutionDownBy: 1.0,
      }).catch(() => {});
    }, 400);
  }

  /**
   * Admits an authenticated & approved peer past the quarantine gate.
   * Only publishes non-demand streams (e.g., voice if actively transmitting);
   * screen streams are strictly demand-driven (`publishScreenStreamsToPeer`) so 0 video bytes
   * are uploaded to peers who are not watching!
   */
  public admitPeer(peerId: string) {
    const isNew = !this.admittedPeers.has(peerId);
    this.admittedPeers.add(peerId);
    if (isNew && this.room) {
      const peerInfo = this.room.getPeers()?.[peerId];
      if (peerInfo?.connection) {
        this.bindLowLatencyDataChannelListener(peerId, peerInfo.connection);
        const pref = this.peerCodecPrefs.get(peerId) ?? preferredVideoCodecGlobal;
        setPeerConnectionCodecOverride(peerInfo.connection, pref);
        applyVideoCodecPreferences(peerInfo.connection, pref);
      }
      // Pre-open negotiated `hypo-llv` (id: 100) & `hypo-rdp` (id: 101) on BOTH sides once admitted
      // (0 B/s while idle, zero SDP renegotiation, isolates video & mouse clicks from `"data"` traffic!).
      this.ensureLowLatencyChannel(peerId);
      this.ensureRdpInputChannel(peerId);
      for (const [key, { stream, meta, demandDriven }] of this.activeStreams.entries()) {
        if (demandDriven) continue;
        if (meta.kind === 'voice' && !this.voiceTransmitting) continue;
        try {
          Promise.resolve(
            this.room.addStream(stream, {
              target: peerId,
              metadata: meta as unknown as JsonValue,
            }),
          ).catch(() => {});
          if (meta.kind === 'voice') this.voicePublishedPeers.add(peerId);
          this.recordStreamRecipient(key, peerId);
          if (meta.kind === 'webcam') {
            window.setTimeout(() => {
              this.applyWebcamVideoEncoding().catch(() => {});
            }, 350);
          }
        } catch {
          // ignore transient WebRTC state
        }
      }
    }
  }

  public revokeAdmittedPeer(peerId: string) {
    this.admittedPeers.delete(peerId);
    this.voicePublishedPeers.delete(peerId);
    this.peerCodecPrefs.delete(peerId);
    this.llvNeedKeyframePeers.delete(peerId);
    this.llvFallbackBucket.delete(peerId);
    this.h265InFlightPeers.delete(peerId);
    const dc = this.llvChannels.get(peerId);
    if (dc) {
      try {
        dc.onopen = null;
        dc.onmessage = null;
        dc.onclose = null;
        dc.onerror = null;
        dc.close();
      } catch {
        // ignore
      }
      this.llvChannels.delete(peerId);
    }
    const rdpDc = this.rdpChannels.get(peerId);
    if (rdpDc) {
      try {
        rdpDc.onopen = null;
        rdpDc.onmessage = null;
        rdpDc.onclose = null;
        rdpDc.onerror = null;
        rdpDc.close();
      } catch {
        // ignore
      }
      this.rdpChannels.delete(peerId);
    }
    for (const set of this.streamRecipients.values()) {
      set.delete(peerId);
    }
  }

  private bindLowLatencyChannel(peerId: string, dc: RTCDataChannel) {
    try {
      dc.binaryType = 'arraybuffer';
    } catch {
      // ignore
    }
    const prev = this.llvChannels.get(peerId);
    if (prev && prev !== dc && prev.readyState !== 'closed') {
      try {
        prev.onopen = null;
        prev.onmessage = null;
        prev.onclose = null;
        prev.onerror = null;
        prev.close();
      } catch {
        // ignore
      }
    }
    this.llvChannels.set(peerId, dc);
    const notifyOpen = () => {
      if (this.llvChannels.get(peerId) === dc && dc.readyState === 'open') {
        this.callbacks.onLowLatencyChannelOpen?.(peerId);
      }
    };
    dc.onopen = notifyOpen;
    if (dc.readyState === 'open') {
      queueMicrotask(notifyOpen);
    }
    dc.onmessage = (ev: MessageEvent) => {
      if (!this.isPeerAdmitted(peerId)) return;
      const raw = ev.data;
      let bytes: Uint8Array | null = null;
      if (raw instanceof ArrayBuffer) {
        bytes = new Uint8Array(raw);
      } else if (raw instanceof Uint8Array) {
        bytes = raw;
      } else if (ArrayBuffer.isView(raw)) {
        bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      }
      if (bytes && bytes.byteLength > 0) {
        this.callbacks.onLowLatencyVideoPacket?.(bytes, peerId);
      }
    };
    dc.onerror = () => {
      // Never propagate DataChannel errors into unhandled rejections
    };
    dc.onclose = () => {
      if (this.llvChannels.get(peerId) === dc) {
        this.llvChannels.delete(peerId);
      }
    };
  }

  private bindRdpInputChannel(peerId: string, dc: RTCDataChannel) {
    const prev = this.rdpChannels.get(peerId);
    if (prev && prev !== dc && prev.readyState !== 'closed') {
      try {
        prev.onopen = null;
        prev.onmessage = null;
        prev.onclose = null;
        prev.onerror = null;
        prev.close();
      } catch {
        // ignore
      }
    }
    this.rdpChannels.set(peerId, dc);
    dc.onmessage = (ev: MessageEvent) => {
      if (!this.isPeerAdmitted(peerId)) return;
      try {
        const text =
          typeof ev.data === 'string'
            ? ev.data
            : ev.data instanceof ArrayBuffer
              ? new TextDecoder().decode(new Uint8Array(ev.data))
              : ArrayBuffer.isView(ev.data)
                ? new TextDecoder().decode(
                    new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength),
                  )
                : '';
        if (!text) return;
        const parsed = JSON.parse(text) as RdpInputEvent;
        if (parsed && typeof parsed.kind === 'string') {
          this.callbacks.onRdpInput?.(parsed, peerId);
        }
      } catch {
        // ignore malformed remote input packet
      }
    };
    dc.onerror = () => {
      // Never propagate DataChannel errors into unhandled rejections
    };
    dc.onclose = () => {
      if (this.rdpChannels.get(peerId) === dc) {
        this.rdpChannels.delete(peerId);
      }
    };
  }

  public ensureRdpInputChannel(peerId: string): RTCDataChannel | null {
    if (!this.room || !this.isPeerAdmitted(peerId)) return null;
    const existing = this.rdpChannels.get(peerId);
    if (existing && (existing.readyState === 'open' || existing.readyState === 'connecting')) {
      return existing;
    }
    const pc = this.room.getPeers()?.[peerId]?.connection;
    if (!pc || typeof pc.createDataChannel !== 'function') return null;
    if (pc.connectionState === 'closed' || pc.signalingState === 'closed') return null;
    this.bindLowLatencyDataChannelListener(peerId, pc);
    try {
      const dc = pc.createDataChannel(HYPO_RDP_CHANNEL_LABEL, {
        negotiated: true,
        id: HYPO_RDP_CHANNEL_ID,
        ordered: true,
      });
      this.bindRdpInputChannel(peerId, dc);
      return dc;
    } catch {
      return null;
    }
  }

  private bindLowLatencyDataChannelListener(peerId: string, pc: RTCPeerConnection) {
    pcLlvChannelHandlers.set(pc, (ch) => {
      this.bindLowLatencyChannel(peerId, ch);
    });
    pcRdpChannelHandlers.set(pc, (ch) => {
      this.bindRdpInputChannel(peerId, ch);
    });
    if (this.llvBoundPcs.has(pc)) return;
    this.llvBoundPcs.add(pc);
    if (typeof pc.addEventListener === 'function') {
      pc.addEventListener('datachannel', (ev: RTCDataChannelEvent) => {
        if (ev.channel?.label === HYPO_LLV_CHANNEL_LABEL) {
          this.bindLowLatencyChannel(peerId, ev.channel);
        } else if (ev.channel?.label === HYPO_RDP_CHANNEL_LABEL) {
          this.bindRdpInputChannel(peerId, ev.channel);
        }
      });
    }
  }

  /**
   * Opens a dedicated pre-negotiated unordered partial-reliability RTCDataChannel
   * (`hypo-llv`, `negotiated: true, id: 100, ordered: false, maxRetransmits: 1`).
   * - `negotiated: true, id: 100`: zero SDP renegotiation, NEVER invokes Trystero's `pc.ondatachannel`!
   * - `ordered: false, maxRetransmits: 1`: zero inter-frame HoL blocking while rescuing single-packet
   *   drops inside 40-80KB H.265 IDR keyframes on 110ms WAN (~200x higher IDR reliability!).
   */
  public ensureLowLatencyChannel(peerId: string): RTCDataChannel | null {
    if (!this.room || !this.isPeerAdmitted(peerId)) return null;
    const existing = this.llvChannels.get(peerId);
    if (existing && (existing.readyState === 'open' || existing.readyState === 'connecting')) {
      return existing;
    }
    const pc = this.room.getPeers()?.[peerId]?.connection;
    if (!pc || typeof pc.createDataChannel !== 'function') return null;
    if (pc.connectionState === 'closed' || pc.signalingState === 'closed') return null;
    this.bindLowLatencyDataChannelListener(peerId, pc);
    try {
      const dc = pc.createDataChannel(HYPO_LLV_CHANNEL_LABEL, {
        negotiated: true,
        id: HYPO_LLV_CHANNEL_ID,
        ordered: false,
        maxRetransmits: 1,
      });
      this.bindLowLatencyChannel(peerId, dc);
      return dc;
    } catch {
      return null;
    }
  }

  /** Updates live RTT and target bitrate so `hypo-llv` backpressure scales properly with link BDP. */
  public setLowLatencyLinkHints(rttMs: number, bitrateKbps: number) {
    if (Number.isFinite(rttMs) && rttMs > 0) {
      this.llvLinkRttMs = Math.max(10, Math.min(300, rttMs));
    }
    if (Number.isFinite(bitrateKbps) && bitrateKbps > 0) {
      this.llvLinkBitrateKbps = Math.max(1000, Math.min(32_000, bitrateKbps));
    }
  }

  private consumeFallbackBudget(peerId: string, bytes: number, isKeyFrame: boolean): boolean {
    const now = performance.now();
    const rateBytesPerSec = 260_000; // ~2.1 Mbps hard cap on reliable fallback -> NEVER hits Trystero's 1MB kick limit!
    const burstBytes = 96_000;
    let state = this.llvFallbackBucket.get(peerId);
    if (!state) {
      state = { tokensBytes: burstBytes, lastTs: now, lastKeyTs: 0 };
      this.llvFallbackBucket.set(peerId, state);
    }
    const elapsedSec = Math.max(0, (now - state.lastTs) / 1000);
    state.tokensBytes = Math.min(burstBytes, state.tokensBytes + elapsedSec * rateBytesPerSec);
    state.lastTs = now;

    if (state.tokensBytes >= bytes) {
      state.tokensBytes -= bytes;
      if (isKeyFrame) state.lastKeyTs = now;
      return true;
    }
    if (isKeyFrame && now - state.lastKeyTs >= 400) {
      // Allow periodic keyframes even under fallback throttle so viewer never stalls
      state.tokensBytes = Math.max(-64_000, state.tokensBytes - bytes);
      state.lastKeyTs = now;
      return true;
    }
    return false;
  }

  /**
   * Sends GPU-encoded video fragments to subscribed viewers over pre-negotiated `hypo-llv`
   * (unordered, zero HoL blocking) with automatic `bufferedAmount` backpressure.
   * When `hypo-llv` is not open yet, safely throttles fallback over `h265v` so Trystero's
   * reliable `"data"` channel can never exceed `maxControlBufferedBytes` (1 MB) and kick the peer.
   */
  public sendLowLatencyFragments(
    fragments: Uint8Array[],
    targetPeerIds: string[],
    isKeyFrame: boolean,
  ): { bytesSentTotal: number; droppedForPeers: number; needKeyframeNow: boolean } {
    if (fragments.length === 0 || targetPeerIds.length === 0) {
      return { bytesSentTotal: 0, droppedForPeers: 0, needKeyframeNow: false };
    }
    let bytesSentTotal = 0;
    let droppedForPeers = 0;
    let needKeyframeNow = false;
    const fallbackTargets: string[] = [];
    // BDP-aware backpressure cap: generous enough for 4-5 Mbps full-screen scene changes
    // without falsely dropping delta frames, while capping worst-case SCTP queue buildup cleanly!
    const bdpBytes = Math.round((this.llvLinkBitrateKbps * 125 * this.llvLinkRttMs) / 1000);
    // Anti-bufferbloat cap: 1.6x BDP (120KB..360KB) absorbs normal motion bursts without letting
    // SCTP queue bloat to 500ms ping on 125ms WAN links!
    const maxDeltaBackpressureBytes = Math.max(120_000, Math.min(360_000, Math.round(bdpBytes * 1.6)));
    const maxKeyBackpressureBytes = Math.max(420_000, maxDeltaBackpressureBytes * 2);
    const frameBytes = fragments.reduce((acc, f) => acc + f.byteLength, 0);

    for (const peerId of targetPeerIds) {
      if (!this.isPeerAdmitted(peerId)) continue;
      const dc = this.llvChannels.get(peerId) ?? this.ensureLowLatencyChannel(peerId);
      if (dc && dc.readyState === 'open') {
        const queued = dc.bufferedAmount || 0;
        if (!isKeyFrame && queued > maxDeltaBackpressureBytes) {
          // Drop delta frame immediately so latency never balloons on 5 Mbps / congested WAN!
          this.llvDroppedDeltas += 1;
          this.llvNeedKeyframePeers.add(peerId);
          droppedForPeers += 1;
          continue;
        }
        if (isKeyFrame && queued > maxKeyBackpressureBytes) {
          this.llvDroppedDeltas += 1;
          this.llvNeedKeyframePeers.add(peerId);
          droppedForPeers += 1;
          continue;
        }
        if (this.llvNeedKeyframePeers.has(peerId) && queued < 64_000) {
          this.llvNeedKeyframePeers.delete(peerId);
          if (!isKeyFrame) {
            this.llvNeedKeyframeDrainFlag = true;
            needKeyframeNow = true;
          }
        }
        try {
          for (const frag of fragments) {
            dc.send(frag as unknown as ArrayBufferView<ArrayBuffer>);
            bytesSentTotal += frag.byteLength;
          }
        } catch {
          if (this.consumeFallbackBudget(peerId, frameBytes, isKeyFrame)) {
            fallbackTargets.push(peerId);
          } else {
            this.llvDroppedDeltas += 1;
            droppedForPeers += 1;
          }
        }
      } else if (dc && dc.readyState === 'connecting' && !isKeyFrame) {
        // Channel is opening (~1ms for pre-negotiated SCTP stream 100); skip delta spam on `"data"`
        this.llvDroppedDeltas += 1;
        this.llvNeedKeyframePeers.add(peerId);
        droppedForPeers += 1;
      } else if (this.consumeFallbackBudget(peerId, frameBytes, isKeyFrame)) {
        fallbackTargets.push(peerId);
      } else {
        this.llvDroppedDeltas += 1;
        this.llvNeedKeyframePeers.add(peerId);
        droppedForPeers += 1;
      }
    }

    if (fallbackTargets.length > 0 && this.h265VideoAction) {
      for (const frag of fragments) {
        bytesSentTotal += frag.byteLength * fallbackTargets.length;
        this.h265VideoAction.send(frag, { target: fallbackTargets }).catch(() => {});
      }
    }

    return { bytesSentTotal, droppedForPeers, needKeyframeNow };
  }

  public getMaxLowLatencyBufferedBytes(peerIds: string[]): number {
    let maxB = 0;
    for (const id of peerIds) {
      const dc = this.llvChannels.get(id);
      if (dc && dc.readyState === 'open') {
        maxB = Math.max(maxB, dc.bufferedAmount || 0);
      }
    }
    return maxB;
  }

  public consumeLowLatencyTelemetry(peerIds: string[]): LowLatencySendTelemetry {
    let maxBufferedBytes = 0;
    let openUnorderedCount = 0;
    for (const id of peerIds) {
      const dc = this.llvChannels.get(id);
      if (dc && dc.readyState === 'open') {
        openUnorderedCount += 1;
        maxBufferedBytes = Math.max(maxBufferedBytes, dc.bufferedAmount || 0);
      }
    }
    const droppedDeltaFrames = this.llvDroppedDeltas;
    this.llvDroppedDeltas = 0;
    const needKeyframeAfterDrain = this.llvNeedKeyframeDrainFlag;
    this.llvNeedKeyframeDrainFlag = false;
    return {
      maxBufferedBytes,
      droppedDeltaFrames,
      openUnorderedCount,
      needKeyframeAfterDrain,
    };
  }

  /** Probes live RTT, jitter, loss, and WebRTC available outgoing bandwidth for a peer right before starting a stream! */
  public async probePeerLinkStats(peerId: string): Promise<PeerLinkProbe> {
    const pc = this.room?.getPeers()?.[peerId]?.connection;
    if (!pc || typeof pc.getStats !== 'function') {
      return { rttMs: 50, jitterMs: 5, packetLossPct: 0, availableBitrateKbps: 0 };
    }
    let rttMs = 0;
    let jitterMs = 0;
    let availableBitrateKbps = 0;
    let packetsTotal = 0;
    let packetsLost = 0;
    try {
      const stats = await pc.getStats();
      stats.forEach((report) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded') {
          if (typeof report.currentRoundTripTime === 'number' && report.currentRoundTripTime > 0) {
            rttMs = Math.max(rttMs, report.currentRoundTripTime * 1000);
          }
          if (
            typeof report.availableOutgoingBitrate === 'number' &&
            report.availableOutgoingBitrate > 0
          ) {
            availableBitrateKbps = Math.round(report.availableOutgoingBitrate / 1000);
          }
        }
        if (report.type === 'remote-inbound-rtp') {
          if (typeof report.roundTripTime === 'number' && report.roundTripTime > 0) {
            rttMs = Math.max(rttMs, report.roundTripTime * 1000);
          }
          if (typeof report.jitter === 'number') {
            jitterMs = Math.max(jitterMs, report.jitter * 1000);
          }
          if (typeof report.packetsLost === 'number') {
            packetsLost += Math.max(0, report.packetsLost);
          }
        }
        if (report.type === 'outbound-rtp' && typeof report.packetsSent === 'number') {
          packetsTotal += report.packetsSent;
        }
      });
    } catch {
      // ignore transient getStats error
    }
    const packetLossPct =
      packetsTotal > 0 ? Number(((packetsLost / (packetsTotal + packetsLost)) * 100).toFixed(1)) : 0;
    return {
      rttMs: Math.round(rttMs),
      jitterMs: Number(jitterMs.toFixed(1)),
      packetLossPct,
      availableBitrateKbps,
    };
  }

  /** Dynamically updates incoming WebRTC video receiver jitterBufferTarget (0ms LAN, 10-18ms ~50ms WAN, 22-40ms high jitter). */
  public updateIncomingVideoJitterTarget(peerId: string, targetMs: number) {
    const pc = this.room?.getPeers()?.[peerId]?.connection;
    if (!pc) return;
    const clampedMs = Math.max(0, Math.min(50, Math.round(targetMs)));
    for (const receiver of pc.getReceivers?.() ?? []) {
      if (receiver.track?.kind === 'video') {
        const r = receiver as RTCRtpReceiver & {
          jitterBufferTarget?: number;
          playoutDelayHint?: number;
        };
        try {
          if ('jitterBufferTarget' in r) r.jitterBufferTarget = clampedMs;
          if ('playoutDelayHint' in r) r.playoutDelayHint = clampedMs / 1000;
        } catch {
          // ignore
        }
      }
    }
  }

  private recordStreamRecipient(key: string, peerId: string) {
    let set = this.streamRecipients.get(key);
    if (!set) {
      set = new Set();
      this.streamRecipients.set(key, set);
    }
    set.add(peerId);
  }

  /**
   * Zero-traffic microphone transmission gate:
   * - When `active === false` (muted, deafened, PTT released, or VAD silent), calls `replaceTrack(null)`
   *   on all voice RTP senders so outgoing voice network traffic drops to strictly 0 B/s!
   * - When `active === true`, restores `replaceTrack(track)` in <1ms without SDP renegotiation
   *   (or publishes the voice stream to admitted peers that haven't received it yet).
   */
  public setVoiceTransmissionActive(active: boolean, track: MediaStreamTrack | null) {
    this.voiceTransmitting = active;
    if (track) this.voiceTrackRef = track;
    if (!this.room) return;

    const voiceEntry = this.activeStreams.get('voice');
    const peersMap = this.room.getPeers();
    const targetPeerIds = this.requireAdmissionGate
      ? Array.from(this.admittedPeers)
      : Object.keys(peersMap);

    if (active && voiceEntry) {
      const effectiveTrack = track ?? this.voiceTrackRef ?? voiceEntry.stream.getAudioTracks()[0] ?? null;
      if (effectiveTrack) effectiveTrack.enabled = true;
      for (const peerId of targetPeerIds) {
        if (!this.voicePublishedPeers.has(peerId)) {
          try {
            Promise.resolve(
              this.room.addStream(voiceEntry.stream, {
                target: peerId,
                metadata: voiceEntry.meta as unknown as JsonValue,
              }),
            ).catch(() => {});
            this.voicePublishedPeers.add(peerId);
            this.recordStreamRecipient('voice', peerId);
          } catch {
            // ignore transient state
          }
        } else {
          const pc = peersMap[peerId]?.connection;
          if (pc && effectiveTrack) {
            for (const sender of pc.getSenders()) {
              if (this.isVoiceSender(sender, voiceEntry.stream)) {
                sender.replaceTrack(effectiveTrack).catch(() => {});
              }
            }
          }
        }
      }
      return;
    }

    // Active === false -> hard-zero all outgoing voice RTP packets immediately!
    const screenAudioTracks = new Set<MediaStreamTrack>();
    for (const entry of this.activeStreams.values()) {
      if (entry.meta.kind === 'rdp_screen') {
        entry.stream.getAudioTracks().forEach((t) => screenAudioTracks.add(t));
      }
    }
    for (const peerId of targetPeerIds) {
      const pc = peersMap[peerId]?.connection;
      if (!pc) continue;
      for (const sender of pc.getSenders()) {
        if (sender.track && sender.track.kind === 'audio' && !screenAudioTracks.has(sender.track)) {
          this.voiceSenders.add(sender);
          sender.replaceTrack(null).catch(() => {});
        }
      }
    }
  }

  private isVoiceSender(sender: RTCRtpSender, voiceStream: MediaStream): boolean {
    if (this.voiceSenders.has(sender)) return true;
    const voiceTracks = voiceStream.getAudioTracks();
    if (sender.track && voiceTracks.includes(sender.track)) {
      this.voiceSenders.add(sender);
      return true;
    }
    return false;
  }

  public async connect(params: {
    roomId: string;
    strategy: SignalingStrategy;
    autoFailover?: boolean;
    iceServers: IceServerConfig[];
  }): Promise<SignalingStrategy> {
    this.disconnect();
    this.lastConnectParams = {
      roomId: params.roomId,
      strategy: params.strategy,
      autoFailover: params.autoFailover,
      iceServers: [...params.iceServers],
    };

    const ordered: SignalingStrategy[] = params.autoFailover
      ? [params.strategy, ...STRATEGY_ORDER.filter((s) => s !== params.strategy)]
      : [params.strategy];

    const rtcConfig = buildDirectP2pRtcConfig(params.iceServers);

    const { relayRoomId, relayPassword } = await deriveRelayCredentials(params.roomId);

    const config: Record<string, unknown> = {
      appId: 'hypo-p2p-mesh',
      password: relayPassword,
      rtcConfig,
    };

    let lastErr: unknown = null;
    for (const strat of ordered) {
      try {
        const joinFn = this.strategies[strat];
        const stratConfig: Record<string, unknown> = { ...config };
        if (strat === 'nostr') {
          stratConfig.relayConfig = {
            urls: RELIABLE_NOSTR_RELAYS,
            redundancy: RELIABLE_NOSTR_RELAYS.length,
            warnOnRelayFailure: false,
          };
        } else if (strat === 'mqtt') {
          stratConfig.relayConfig = {
            urls: RELIABLE_MQTT_RELAYS,
            redundancy: RELIABLE_MQTT_RELAYS.length,
            warnOnRelayFailure: false,
          };
        }
        const room = joinFn(stratConfig, relayRoomId);
        this.room = room;
        this.roomId = params.roomId.trim();
        this.currentStrategy = strat;
        // Bind room listeners IMMEDIATELY (synchronously, before ANY await) so fast peers
        // arriving during `getSelf()` resolution NEVER miss `onPeerJoin` or `authAction`!
        this.selfIdReady = this.resolveSelfId(room);
        this.bindRoom(room);
        await this.selfIdReady;
        // Catch any peer that finished connecting while `selfIdReady` was resolving
        this.syncAlreadyConnectedPeers(room);
        this.callbacks.onStrategyChange?.(strat);
        return strat;
      } catch (err) {
        lastErr = err;
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error('Trystero oda bağlantısı kurulamadı');
  }

  /**
   * Re-initializes the signaling room while preserving local active MediaStreams (e.g., mic).
   * Used for fast direct-P2P hole-punching retries when `peer-connect-failed` occurs (avoiding
   * Trystero's 60s steady announce gap!) or real `auto_failover` (`nostr -> mqtt -> torrent`).
   */
  public async refreshSignalingRoom(
    overrideStrategy?: SignalingStrategy,
    overrideIceServers?: IceServerConfig[],
  ): Promise<SignalingStrategy | null> {
    if (!this.lastConnectParams) return null;
    const savedStreams = Array.from(this.activeStreams.entries());
    const savedVoiceTransmitting = this.voiceTransmitting;
    const savedVoiceTrack = this.voiceTrackRef;
    const nextParams = {
      ...this.lastConnectParams,
      strategy: overrideStrategy ?? this.currentStrategy,
      iceServers: overrideIceServers ?? this.lastConnectParams.iceServers,
    };

    if (this.room) {
      try {
        await Promise.resolve(this.room.leave());
      } catch {
        // ignore
      }
      this.room = null;
    }

    const strat = await this.connect(nextParams);
    this.voiceTransmitting = savedVoiceTransmitting;
    this.voiceTrackRef = savedVoiceTrack;
    for (const [key, entry] of savedStreams) {
      this.activeStreams.set(key, entry);
    }
    return strat;
  }

  /** Returns the next fallback signaling strategy for `auto_failover`. */
  public getNextFallbackStrategy(current: SignalingStrategy = this.currentStrategy): SignalingStrategy {
    const idx = STRATEGY_ORDER.indexOf(current);
    return STRATEGY_ORDER[(idx + 1) % STRATEGY_ORDER.length];
  }

  /** Inspects active WebRTC `candidate-pair` stats to report exact transport (`lan` / `p2p` / `relay`). */
  public async detectConnectionRoute(): Promise<ConnectionRoute> {
    if (!this.room) return 'none';
    const peers = Object.values(this.room.getPeers() ?? {});
    if (peers.length === 0) return 'none';

    let sawLan = false;
    let sawP2p = false;
    let sawRelay = false;

    for (const info of peers) {
      const pc = info?.connection;
      if (!pc || typeof pc.getStats !== 'function') continue;
      try {
        const stats = await pc.getStats();
        const localCands = new Map<string, string>();
        const remoteCands = new Map<string, string>();
        let selectedPair: { localId?: string; remoteId?: string } | null = null;
        let fallbackPair: { localId?: string; remoteId?: string } | null = null;

        stats.forEach((report) => {
          if (report.type === 'local-candidate' && typeof report.candidateType === 'string') {
            localCands.set(report.id, report.candidateType);
          } else if (report.type === 'remote-candidate' && typeof report.candidateType === 'string') {
            remoteCands.set(report.id, report.candidateType);
          } else if (report.type === 'candidate-pair') {
            if (report.state === 'succeeded' && report.nominated) {
              selectedPair = {
                localId: report.localCandidateId,
                remoteId: report.remoteCandidateId,
              };
            } else if (report.state === 'succeeded' && !fallbackPair) {
              fallbackPair = {
                localId: report.localCandidateId,
                remoteId: report.remoteCandidateId,
              };
            }
          }
        });

        const pair = (selectedPair ?? fallbackPair) as {
          localId?: string;
          remoteId?: string;
        } | null;
        if (pair) {
          const lt = pair.localId ? localCands.get(pair.localId) : undefined;
          const rt = pair.remoteId ? remoteCands.get(pair.remoteId) : undefined;
          if (lt === 'relay' || rt === 'relay') {
            sawRelay = true;
          } else if (lt === 'srflx' || lt === 'prflx' || rt === 'srflx' || rt === 'prflx') {
            sawP2p = true;
          } else if (lt === 'host' || rt === 'host') {
            sawLan = true;
          }
        }
      } catch {
        // ignore transient stats error
      }
    }

    if (sawRelay) return 'relay';
    if (sawP2p) return 'p2p';
    if (sawLan) return 'lan';
    return 'none';
  }

  private resolveSelfId(room: TrysteroRoomLike): Promise<string> {
    if (typeof room.getSelf !== 'function') {
      return Promise.resolve(this._selfId);
    }
    const fetchPromise = Promise.resolve(room.getSelf())
      .then((info) => {
        if (info?.peerId) {
          this._selfId = info.peerId;
        }
        return this._selfId;
      })
      .catch(() => this._selfId);

    const timeoutPromise = new Promise<string>((resolve) => {
      setTimeout(() => resolve(this._selfId), 3500);
    });
    return Promise.race([fetchPromise, timeoutPromise]);
  }

  private handlePeerJoined(room: TrysteroRoomLike, peerId: string) {
    if (!peerId || this.notifiedPeers.has(peerId)) return;
    this.notifiedPeers.add(peerId);
    const joinedPc = room.getPeers()?.[peerId]?.connection;
    if (joinedPc) {
      this.bindLowLatencyDataChannelListener(peerId, joinedPc);
    }
    if (!this.requireAdmissionGate) {
      this.ensureLowLatencyChannel(peerId);
      this.ensureRdpInputChannel(peerId);
      for (const [key, { stream, meta, demandDriven }] of this.activeStreams.entries()) {
        if (demandDriven) continue;
        if (meta.kind === 'voice' && !this.voiceTransmitting) continue;
        try {
          Promise.resolve(
            room.addStream(stream, { target: peerId, metadata: meta as unknown as JsonValue }),
          ).catch(() => {});
          if (meta.kind === 'voice') this.voicePublishedPeers.add(peerId);
          this.recordStreamRecipient(key, peerId);
          if (meta.kind === 'webcam') {
            window.setTimeout(() => {
              this.applyWebcamVideoEncoding().catch(() => {});
            }, 350);
          }
        } catch {
          // ignore transient state
        }
      }
    }
    this.callbacks.onPeerJoin?.(peerId);
  }

  private syncAlreadyConnectedPeers(room: TrysteroRoomLike) {
    try {
      const peersMap = room.getPeers() ?? {};
      for (const peerId of Object.keys(peersMap)) {
        this.handlePeerJoined(room, peerId);
      }
    } catch {
      // ignore
    }
  }

  private bindRoom(room: TrysteroRoomLike) {
    // Keep listening in case getSelf() resolved after the initial race timeout
    room
      .getSelf?.()
      .then((info) => {
        if (info?.peerId) this._selfId = info.peerId;
      })
      .catch(() => {});

    this.authAction = room.makeAction<AuthPayload>('auth');
    this.presenceAction = room.makeAction<PeerPresence>('presence');
    this.chatAction = room.makeAction<ChatPayload>('chat');
    this.rdpCtrlAction = room.makeAction<RdpCtrlPayload>('rdpCtrl');
    this.rdpInputAction = room.makeAction<RdpInputEvent>('rdpInput');
    this.fileMetaAction = room.makeAction<FileMetaPayload>('fileMeta');
    this.fileChunkAction = room.makeAction<Uint8Array>('fileChunk');
    this.fileAckAction = room.makeAction<FileAckPayload>('fileAck');
    this.vnetCtrlAction = room.makeAction<VnetCtrlPayload>('vnetCtrl');
    this.vnetDataAction = room.makeAction<Uint8Array>('vnetData');
    this.vnetIpAction = room.makeAction<Uint8Array>('vnetIp');
    this.whiteboardAction = room.makeAction<WhiteboardPayload>('whiteboard');
    this.h265VideoAction = room.makeAction<Uint8Array>('h265v');

    this.authAction.onMessage((data, ctx) => this.callbacks.onAuth?.(data, ctx.peerId));

    this.presenceAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      this.callbacks.onPresence?.(data, ctx.peerId);
    });
    this.chatAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      this.callbacks.onChat?.(data, ctx.peerId);
    });
    this.rdpCtrlAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      this.callbacks.onRdpCtrl?.(data, ctx.peerId);
    });
    this.rdpInputAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      this.callbacks.onRdpInput?.(data, ctx.peerId);
    });
    this.fileMetaAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      this.callbacks.onFileMeta?.(data, ctx.peerId);
    });
    this.fileChunkAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as unknown as ArrayBuffer);
      const meta = ctx.metadata as unknown as FileChunkMeta | undefined;
      if (meta && typeof meta.transferId === 'string') {
        this.callbacks.onFileChunk?.(bytes, ctx.peerId, meta);
      }
    });
    this.fileAckAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      this.callbacks.onFileAck?.(data, ctx.peerId);
    });
    this.vnetCtrlAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      this.callbacks.onVnetCtrl?.(data, ctx.peerId);
    });
    this.vnetDataAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as unknown as ArrayBuffer);
      const meta = ctx.metadata as unknown as VnetDataMeta | undefined;
      if (meta && typeof meta.connId === 'number') {
        this.callbacks.onVnetData?.(bytes, ctx.peerId, meta.connId, meta.seq ?? 0);
      }
    });
    this.vnetIpAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as unknown as ArrayBuffer);
      this.callbacks.onVnetIpPacket?.(bytes, ctx.peerId);
    });
    this.whiteboardAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      this.callbacks.onWhiteboard?.(data, ctx.peerId);
    });
    this.h265VideoAction.onMessage((data, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as unknown as ArrayBuffer);
      // Route 'L' (0x4C) low-latency GPU packets to onLowLatencyVideoPacket; legacy H265 packets to onH265Packet
      if (bytes.byteLength > 20 && bytes[0] === 0x4c) {
        this.callbacks.onLowLatencyVideoPacket?.(bytes, ctx.peerId);
      } else {
        this.callbacks.onH265Packet?.(bytes, ctx.peerId);
      }
    });

    room.onError?.((err) => this.callbacks.onRoomError?.(err));

    room.onPeerJoin(({ peerId }) => {
      this.handlePeerJoined(room, peerId);
    });

    room.onPeerLeave(({ peerId }) => {
      this.notifiedPeers.delete(peerId);
      this.revokeAdmittedPeer(peerId);
      this.callbacks.onPeerLeave?.(peerId);
    });

    // Immediately process any peers that already connected before listener registration
    this.syncAlreadyConnectedPeers(room);

    room.onPeerStream((stream, ctx) => {
      if (!this.isPeerAdmitted(ctx.peerId)) return;
      const rawMeta = ctx.metadata;
      const meta: StreamMeta =
        rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta) && 'kind' in rawMeta
          ? (rawMeta as unknown as StreamMeta)
          : { kind: stream.getVideoTracks().length > 0 ? 'rdp_screen' : 'voice' };

      // Low-latency default 12ms jitter buffer target (dynamically adapted to 0ms LAN / 10-18ms 50ms-WAN / 22-40ms jittery!)
      if (meta.kind === 'rdp_screen') {
        this.updateIncomingVideoJitterTarget(ctx.peerId, 12);
      }

      this.callbacks.onPeerStream?.(stream, ctx.peerId, meta);
    });
  }

  /**
   * Registers and optionally publishes a local MediaStream.
   * For `rdp_screen`, pass `targetPeers` (e.g. subscribed viewers, or `[]` when 0 viewers)
   * so video bandwidth stays 0 Kbps until a viewer actually subscribes!
   */
  public publishStream(
    stream: MediaStream,
    meta: StreamMeta,
    targetPeers?: string[] | null,
    options?: { demandDriven?: boolean },
  ) {
    const key = meta.streamKey || meta.kind;
    const demandDriven = options?.demandDriven ?? meta.kind === 'rdp_screen';
    const existing = this.activeStreams.get(key);
    if (existing && this.room) {
      this.hardStopSendersForStream(existing.stream);
      try {
        this.room.removeStream(existing.stream);
      } catch {
        // ignore
      }
    }
    this.activeStreams.set(key, { stream, meta: { ...meta, streamKey: key }, demandDriven });
    if (meta.kind === 'voice') {
      this.voiceTrackRef = stream.getAudioTracks()[0] ?? null;
      if (!this.voiceTransmitting) {
        // Registered locally, but do NOT transmit RTP while muted/silent!
        return;
      }
    }

    if (!this.room) return;
    const peersMap = this.room.getPeers();
    const recipients =
      targetPeers !== undefined && targetPeers !== null
        ? targetPeers
        : this.requireAdmissionGate
          ? Array.from(this.admittedPeers)
          : null;

    if (Array.isArray(recipients) && recipients.length === 0) {
      return;
    }

    const targetsToTune = recipients ?? Object.keys(peersMap);
    for (const pid of targetsToTune) {
      const pc = peersMap[pid]?.connection;
      if (pc) {
        const pref = this.peerCodecPrefs.get(pid) ?? preferredVideoCodecGlobal;
        setPeerConnectionCodecOverride(pc, pref);
        applyVideoCodecPreferences(pc, pref);
      }
    }

    Promise.resolve(
      this.room.addStream(stream, {
        target: recipients,
        metadata: { ...meta, streamKey: key } as unknown as JsonValue,
      }),
    ).catch(() => {});

    for (const pid of targetsToTune) {
      this.recordStreamRecipient(key, pid);
      if (meta.kind === 'voice') this.voicePublishedPeers.add(pid);
    }

    if (meta.kind === 'rdp_screen') {
      window.setTimeout(() => {
        this.applyAdaptiveVideoEncoding({
          maxBitrateBps: targetVideoMaxBitrateBps,
          maxFramerate: targetVideoMaxFps,
          scaleResolutionDownBy: 1.0,
        }).catch(() => {});
      }, 300);
    } else if (meta.kind === 'webcam') {
      window.setTimeout(() => {
        this.applyWebcamVideoEncoding().catch(() => {});
      }, 300);
    }
  }

  private getWebcamTracks(): Set<MediaStreamTrack> {
    const webcamStream = this.activeStreams.get('webcam')?.stream;
    return new Set(webcamStream?.getTracks?.() ?? []);
  }

  private isWebcamSender(sender: RTCRtpSender, webcamTracks?: Set<MediaStreamTrack>): boolean {
    if (this.webcamSenders.has(sender)) return true;
    const tracks = webcamTracks ?? this.getWebcamTracks();
    if (sender.track && tracks.has(sender.track)) {
      this.webcamSenders.add(sender);
      return true;
    }
    return false;
  }

  /** Tags active webcam RTCRtpSenders before releasing hardware camera tracks during mobile front/back flip. */
  public prepareWebcamTrackSwap(): void {
    if (!this.room) return;
    const webcamTracks = this.getWebcamTracks();
    if (webcamTracks.size === 0) return;
    for (const info of Object.values(this.room.getPeers())) {
      const pc = info.connection;
      if (!pc) continue;
      for (const sender of pc.getSenders()) {
        if (sender.track && webcamTracks.has(sender.track)) {
          this.webcamSenders.add(sender);
        }
      }
    }
  }

  /**
   * Seamlessly swaps the webcam MediaStreamTrack across all admitted peers (e.g. mobile front <-> back flip
   * or desktop camera device change) via `RTCRtpSender.replaceTrack` without renegotiating SDP.
   */
  public async replaceWebcamStream(newStream: MediaStream, meta: StreamMeta): Promise<void> {
    const newTrack = newStream.getVideoTracks()[0] ?? null;
    const existing = this.activeStreams.get('webcam');
    if (!this.room || !existing || !newTrack) {
      this.publishStream(newStream, { ...meta, kind: 'webcam', streamKey: 'webcam' });
      return;
    }

    const oldTracks = new Set(existing.stream.getTracks?.() ?? []);
    const peersMap = this.room.getPeers();
    const targetIds = this.requireAdmissionGate
      ? Array.from(this.admittedPeers)
      : Object.keys(peersMap);

    let allReplacedOrAdded = true;
    for (const peerId of targetIds) {
      const pc = peersMap[peerId]?.connection;
      if (!pc) continue;
      const sender = pc
        .getSenders()
        .find((s) => this.webcamSenders.has(s) || Boolean(s.track && oldTracks.has(s.track)));
      if (sender) {
        this.webcamSenders.add(sender);
        try {
          await sender.replaceTrack(newTrack);
        } catch {
          allReplacedOrAdded = false;
          break;
        }
      } else {
        try {
          Promise.resolve(
            this.room.addStream(newStream, {
              target: peerId,
              metadata: { ...meta, kind: 'webcam', streamKey: 'webcam' } as unknown as JsonValue,
            }),
          ).catch(() => {});
          this.recordStreamRecipient('webcam', peerId);
        } catch {
          allReplacedOrAdded = false;
          break;
        }
      }
    }

    if (!allReplacedOrAdded) {
      this.publishStream(newStream, { ...meta, kind: 'webcam', streamKey: 'webcam' });
      return;
    }

    this.activeStreams.set('webcam', {
      stream: newStream,
      meta: { ...meta, kind: 'webcam', streamKey: 'webcam' },
      demandDriven: false,
    });

    window.setTimeout(() => {
      this.applyWebcamVideoEncoding().catch(() => {});
    }, 250);
  }

  /** Caps outgoing webcam bitrate (~1.2 Mbps, 30 FPS) so camera feeds stay smooth without crowding RDP/mobile links. */
  public async applyWebcamVideoEncoding(
    maxBitrateBps = 1_200_000,
    maxFramerate = 30,
  ): Promise<void> {
    if (!this.room) return;
    const webcamTracks = this.getWebcamTracks();
    if (webcamTracks.size === 0) return;

    for (const info of Object.values(this.room.getPeers())) {
      const pc = info.connection;
      if (!pc) continue;
      for (const sender of pc.getSenders()) {
        if (!sender.track || !webcamTracks.has(sender.track)) continue;
        this.webcamSenders.add(sender);
        try {
          const p = sender.getParameters();
          if (!p.encodings || p.encodings.length === 0) {
            p.encodings = [{}];
          }
          const enc = p.encodings[0];
          enc.maxBitrate = maxBitrateBps;
          enc.maxFramerate = maxFramerate;
          p.degradationPreference = 'maintain-framerate';
          await sender.setParameters(p);
        } catch {
          // ignore if browser rejects specific webcam sender parameter
        }
      }
    }
  }

  /** Publishes all active local screen streams exclusively to a subscribed viewer with their chosen codec. */
  public publishScreenStreamsToPeer(peerId: string, codec: PreferredVideoCodec = 'auto') {
    if (!this.room || !this.isPeerAdmitted(peerId)) return;
    this.setPeerVideoCodecPreference(peerId, codec);
    let publishedAny = false;
    for (const [key, { stream, meta }] of this.activeStreams.entries()) {
      if (meta.kind !== 'rdp_screen') continue;
      const sentSet = this.streamRecipients.get(key);
      if (sentSet?.has(peerId)) {
        // Already subscribed -> just renegotiate codec if needed
        continue;
      }
      try {
        Promise.resolve(
          this.room.addStream(stream, {
            target: peerId,
            metadata: meta as unknown as JsonValue,
          }),
        ).catch(() => {});
        this.recordStreamRecipient(key, peerId);
        publishedAny = true;
      } catch {
        // ignore transient WebRTC state
      }
    }
    if (publishedAny) {
      window.setTimeout(() => {
        this.applyAdaptiveVideoEncoding({
          maxBitrateBps: targetVideoMaxBitrateBps,
          maxFramerate: targetVideoMaxFps,
          scaleResolutionDownBy: 1.0,
        }).catch(() => {});
      }, 350);
    }
  }

  /**
   * Pauses standard WebRTC video RTP upload to a peer (keeps screen audio & voice intact!)
   * while custom GPU H.265 streams over the encrypted binary DataChannel.
   */
  public pauseScreenVideoForPeer(peerId: string) {
    this.pausedVideoPeers.add(peerId);
    const pc = this.room?.getPeers()?.[peerId]?.connection;
    if (!pc) return;
    const webcamTracks = this.getWebcamTracks();
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind === 'video' && !this.isWebcamSender(sender, webcamTracks)) {
        sender.replaceTrack(null).catch(() => {});
      }
    }
  }

  /** Restores standard WebRTC video RTP upload to a peer when leaving custom H.265 mode. */
  public async resumeScreenVideoForPeer(peerId: string): Promise<void> {
    this.pausedVideoPeers.delete(peerId);
    const pc = this.room?.getPeers()?.[peerId]?.connection;
    if (!pc) return;

    const screenVideoTracks: MediaStreamTrack[] = [];
    for (const { stream, meta } of this.activeStreams.values()) {
      if (meta.kind !== 'rdp_screen') continue;
      for (const vt of stream.getVideoTracks()) {
        if (vt.readyState === 'live') screenVideoTracks.push(vt);
      }
    }
    if (screenVideoTracks.length === 0) return;

    const webcamTracks = this.getWebcamTracks();
    const transceivers = pc.getTransceivers?.() ?? [];
    let trackIdx = 0;
    for (const tr of transceivers) {
      if (tr.sender && this.isWebcamSender(tr.sender, webcamTracks)) continue;
      const isVideoTr =
        tr.sender?.track?.kind === 'video' ||
        tr.receiver?.track?.kind === 'video' ||
        tr.mid !== null && tr.sender?.track === null && tr.receiver?.track?.kind === 'video';
      if (isVideoTr && trackIdx < screenVideoTracks.length) {
        try {
          await tr.sender.replaceTrack(screenVideoTracks[trackIdx++]);
        } catch {
          // ignore
        }
      }
    }
  }

  /** Immediately stops uploading screen video & screen audio RTP to a viewer who stopped watching. */
  public unpublishScreenStreamsFromPeer(peerId: string) {
    this.pausedVideoPeers.delete(peerId);
    if (!this.room) return;
    const pc = this.room.getPeers()?.[peerId]?.connection;
    for (const [key, { stream, meta }] of this.activeStreams.entries()) {
      if (meta.kind !== 'rdp_screen') continue;
      if (pc) {
        this.hardStopSendersOnPcForStream(pc, stream, true);
      }
      try {
        this.room.removeStream(stream, { target: peerId });
      } catch {
        // ignore
      }
      this.streamRecipients.get(key)?.delete(peerId);
    }
    this.resetStatsBaseline();
  }

  /**
   * Seamlessly replaces video/audio tracks for an active 1-stream screen share
   * when the broadcaster switches monitors or application windows live.
   */
  public async replaceScreenStreamTracks(params: {
    oldKey: string;
    newKey: string;
    newStream: MediaStream;
    newMeta: StreamMeta;
    viewerPeerIds: string[];
  }): Promise<boolean> {
    const existing = this.activeStreams.get(params.oldKey);
    if (!existing || !this.room) return false;

    const oldVideo = existing.stream.getVideoTracks()[0] ?? null;
    const newVideo = params.newStream.getVideoTracks()[0] ?? null;
    const oldAudio = existing.stream.getAudioTracks()[0] ?? null;
    const newAudio = params.newStream.getAudioTracks()[0] ?? null;

    if (!oldVideo || !newVideo || Boolean(oldAudio) !== Boolean(newAudio)) {
      return false;
    }

    const peersMap = this.room.getPeers();
    let replacedAll = true;

    for (const peerId of params.viewerPeerIds) {
      const pc = peersMap[peerId]?.connection;
      if (!pc) continue;
      const vSender = pc.getSenders().find((s) => s.track === oldVideo);
      if (!vSender) {
        replacedAll = false;
        break;
      }
      try {
        await vSender.replaceTrack(newVideo);
        if (oldAudio && newAudio) {
          const aSender = pc.getSenders().find((s) => s.track === oldAudio);
          if (aSender) await aSender.replaceTrack(newAudio);
        }
      } catch {
        replacedAll = false;
        break;
      }
    }

    if (!replacedAll) return false;

    // Update internal stream map preserving the subscribed recipient set
    const prevRecipients = this.streamRecipients.get(params.oldKey) ?? new Set(params.viewerPeerIds);
    this.activeStreams.delete(params.oldKey);
    this.streamRecipients.delete(params.oldKey);
    this.activeStreams.set(params.newKey, {
      stream: params.newStream,
      meta: { ...params.newMeta, streamKey: params.newKey },
      demandDriven: true,
    });
    this.streamRecipients.set(params.newKey, prevRecipients);

    await this.applyAdaptiveVideoEncoding({
      maxBitrateBps: targetVideoMaxBitrateBps,
      maxFramerate: targetVideoMaxFps,
      scaleResolutionDownBy: 1.0,
    }).catch(() => {});

    return true;
  }

  private hardStopSendersOnPcForStream(
    pc: RTCPeerConnection,
    stream: MediaStream,
    includeAllVideoAndNonVoiceAudio = false,
  ) {
    const streamTracks = new Set(stream.getTracks?.() ?? []);
    const voiceStream = this.activeStreams.get('voice')?.stream;
    const voiceTracks = new Set(voiceStream?.getAudioTracks?.() ?? []);
    const webcamTracks = this.getWebcamTracks();
    const isStoppingWebcam = this.activeStreams.get('webcam')?.stream === stream;

    for (const sender of pc.getSenders()) {
      const t = sender.track;
      const matchesStream =
        Boolean(t && streamTracks.has(t)) || (isStoppingWebcam && this.webcamSenders.has(sender));
      const isProtectedWebcam = !isStoppingWebcam && this.isWebcamSender(sender, webcamTracks);
      const matchesScreenKind =
        includeAllVideoAndNonVoiceAudio &&
        !isProtectedWebcam &&
        Boolean(t && (t.kind === 'video' || (t.kind === 'audio' && !voiceTracks.has(t))));

      if (matchesStream || matchesScreenKind) {
        if (isStoppingWebcam) {
          this.webcamSenders.delete(sender);
        }
        try {
          sender.replaceTrack(null).catch(() => {});
        } catch {
          // ignore
        }
        try {
          pc.removeTrack(sender);
        } catch {
          // ignore
        }
      }
    }
  }

  private hardStopSendersForStream(stream: MediaStream, includeAllVideoAndNonVoiceAudio = false) {
    if (!this.room) return;
    for (const info of Object.values(this.room.getPeers())) {
      if (info.connection) {
        this.hardStopSendersOnPcForStream(info.connection, stream, includeAllVideoAndNonVoiceAudio);
      }
    }
  }

  public unpublishStream(kindOrKey: string) {
    const existing = this.activeStreams.get(kindOrKey);
    if (!existing) return;
    const isScreen = existing.meta.kind === 'rdp_screen';
    const hasOtherScreenStreams =
      isScreen &&
      Array.from(this.activeStreams.entries()).some(
        ([k, v]) => k !== kindOrKey && v.meta.kind === 'rdp_screen',
      );
    if (this.room) {
      // CRITICAL ZERO-TRAFFIC FIX: Null out and remove RTCRtpSenders FIRST so Chromium stops encoding immediately!
      // Only sweep all video/screen-audio senders if no other screen stream (e.g. monitor 2 or rdp_screen:audio) remains!
      this.hardStopSendersForStream(existing.stream, isScreen && !hasOtherScreenStreams);
      try {
        this.room.removeStream(existing.stream);
      } catch {
        // ignore
      }
    }
    this.activeStreams.delete(kindOrKey);
    this.streamRecipients.delete(kindOrKey);
    if (existing.meta.kind === 'voice') {
      this.voicePublishedPeers.clear();
    }
    this.resetStatsBaseline();
  }

  public unpublishStreamsByKind(kind: StreamKind) {
    let removed = false;
    for (const [k, v] of Array.from(this.activeStreams.entries())) {
      if (v.meta.kind === kind) {
        this.unpublishStream(k);
        removed = true;
      }
    }
    // Safety sweep: even if activeStreams was already cleared, ensure zero lingering screen video senders remain (preserving active webcam)!
    if (kind === 'rdp_screen' && this.room) {
      const voiceTracks = new Set(this.activeStreams.get('voice')?.stream.getAudioTracks?.() ?? []);
      const webcamTracks = this.getWebcamTracks();
      for (const info of Object.values(this.room.getPeers())) {
        const pc = info.connection;
        if (!pc) continue;
        for (const sender of pc.getSenders()) {
          if (this.isWebcamSender(sender, webcamTracks)) continue;
          const t = sender.track;
          if (t && (t.kind === 'video' || (t.kind === 'audio' && !voiceTracks.has(t)))) {
            sender.replaceTrack(null).catch(() => {});
            try {
              pc.removeTrack(sender);
            } catch {
              // ignore
            }
          }
        }
      }
    }
    if (removed) this.resetStatsBaseline();
  }

  /**
   * Dynamically tunes all outgoing video senders per peer & per codec (H.265, H.264, VP9, AV1, VP8):
   * - Splits upload budget across simultaneous monitors (`1/sqrt(videoSenderCount)`)
   * - Applies codec-specific bitrate efficiency, FPS cap (e.g. dual-monitor software AV1 30 FPS),
   *   temporal scalability (`L1T2` for 100ms WAN loss immunity), and degradationPreference.
   */
  public async applyAdaptiveVideoEncoding(params: {
    maxBitrateBps: number;
    maxFramerate: number;
    scaleResolutionDownBy: number;
    preferFramerate?: boolean;
    rttMs?: number;
    presetId?: ScreenQualityPreset;
  }): Promise<void> {
    if (!this.room) return;
    const peersMap = this.room.getPeers();
    const webcamTracks = this.getWebcamTracks();
    for (const [peerId, info] of Object.entries(peersMap)) {
      const pc = info.connection;
      if (!pc) continue;
      const videoSenders = pc
        .getSenders()
        .filter((s) => s.track?.kind === 'video' && !this.isWebcamSender(s, webcamTracks));
      if (videoSenders.length === 0) continue;

      const peerCodec =
        this.peerCodecPrefs.get(peerId) ?? pcCodecOverrides.get(pc) ?? preferredVideoCodecGlobal;
      const tuned = computePerSenderWebRtcEncoding({
        codec: peerCodec,
        baseMaxBitrateBps: params.maxBitrateBps,
        baseMaxFramerate: params.maxFramerate,
        scaleResolutionDownBy: params.scaleResolutionDownBy,
        videoSenderCount: videoSenders.length,
        rttMs: params.rttMs ?? 50,
        presetId: params.presetId ?? 'smooth',
      });
      const prefMode: RTCDegradationPreference =
        params.preferFramerate === false ? 'maintain-resolution' : tuned.degradationPreference;

      for (const sender of videoSenders) {
        try {
          const p = sender.getParameters();
          if (!p.encodings || p.encodings.length === 0) {
            p.encodings = [{}];
          }
          const enc = p.encodings[0] as RTCRtpEncodingParameters & { scalabilityMode?: string };
          const wantScalability = tuned.scalabilityMode !== 'L1T1' ? tuned.scalabilityMode : undefined;
          const unchanged =
            enc.maxBitrate === tuned.maxBitrateBps &&
            enc.maxFramerate === tuned.maxFramerate &&
            (enc.scaleResolutionDownBy ?? 1.0) === tuned.scaleResolutionDownBy &&
            p.degradationPreference === prefMode &&
            (wantScalability === undefined || enc.scalabilityMode === wantScalability);
          if (unchanged) continue;

          enc.maxBitrate = tuned.maxBitrateBps;
          enc.maxFramerate = tuned.maxFramerate;
          enc.scaleResolutionDownBy = tuned.scaleResolutionDownBy;
          enc.priority = 'high';
          enc.networkPriority = 'high';
          p.degradationPreference = prefMode;
          if (wantScalability) {
            enc.scalabilityMode = wantScalability;
          }
          try {
            await sender.setParameters(p);
          } catch {
            // Some HW MFTs reject scalabilityMode (e.g. L1T2 on H.264/HEVC) -> retry cleanly without it!
            if (enc.scalabilityMode) {
              delete enc.scalabilityMode;
              await sender.setParameters(p);
            }
          }
        } catch {
          // ignore if browser rejects specific encoding tweak
        }
      }
    }
  }

  /**
   * Computes accurate live upload/download speed, FPS, resolution, RTT, jitter, packet loss,
   * total transferred MB, and ACTUAL negotiated video codec scoped strictly to the active role
   * (broadcaster -> subscribed viewers; viewer -> watched broadcaster).
   */
  public async getAggregateNetworkStats(opts?: StatsQueryOptions): Promise<NetworkHealthStats> {
    const mode = opts?.mode ?? 'idle';
    const empty: NetworkHealthStats = {
      rttMs: 0,
      jitterMs: 0,
      packetLossPct: 0,
      availableBitrateKbps: 0,
      uploadKbps: 0,
      downloadKbps: 0,
      totalSentMB: 0,
      totalReceivedMB: 0,
      fps: 0,
      resolution: '',
      peerCount: 0,
      viewerCount: opts?.viewerPeerIds?.length ?? 0,
      activeVideoCodec: '',
      gpuAccelerated: false,
    };

    if (!this.room || mode === 'idle') {
      this.resetStatsBaseline();
      return empty;
    }

    const allPeers = this.room.getPeers();
    const targetIds: string[] =
      mode === 'viewer'
        ? opts?.watchingPeerId
          ? [opts.watchingPeerId]
          : []
        : opts?.viewerPeerIds ?? [];

    const modeKey = `${mode}:${targetIds.slice().sort().join(',')}`;
    if (modeKey !== this.lastStatsModeKey) {
      this.resetStatsBaseline();
      this.lastStatsModeKey = modeKey;
    }

    const peers = targetIds
      .filter((id) => allPeers[id]?.connection && this.isPeerAdmitted(id))
      .map((id) => allPeers[id]);

    if (peers.length === 0) {
      this.resetStatsBaseline();
      return { ...empty, viewerCount: mode === 'broadcaster' ? 0 : 0 };
    }

    let maxRttMs = 0;
    let maxJitterMs = 0;
    let maxLossPct = 0;
    let minAvailKbps = Number.POSITIVE_INFINITY;
    let totalBytesSent = 0;
    let totalBytesRecv = 0;
    let bestFps = 0;
    let bestVideoScore = -1;
    let resolution = '';
    let activeVideoCodec = '';
    let gpuAccelerated = false;

    for (const p of peers) {
      try {
        const stats = await p.connection!.getStats();
        const codecMap = new Map<string, string>();
        let packetsTotal = 0;
        let packetsLost = 0;

        stats.forEach((report) => {
          if (report.type === 'codec' && typeof report.mimeType === 'string') {
            codecMap.set(report.id, report.mimeType);
          }
        });

        stats.forEach((report) => {
          if (report.type === 'candidate-pair' && report.state === 'succeeded') {
            if (typeof report.currentRoundTripTime === 'number') {
              maxRttMs = Math.max(maxRttMs, report.currentRoundTripTime * 1000);
            }
            if (
              typeof report.availableOutgoingBitrate === 'number' &&
              report.availableOutgoingBitrate > 0
            ) {
              minAvailKbps = Math.min(minAvailKbps, report.availableOutgoingBitrate / 1000);
            }
          }
          if (report.type === 'remote-inbound-rtp') {
            if (typeof report.packetsLost === 'number') packetsLost += Math.max(0, report.packetsLost);
            if (typeof report.roundTripTime === 'number') {
              maxRttMs = Math.max(maxRttMs, report.roundTripTime * 1000);
            }
            if (typeof report.jitter === 'number') {
              maxJitterMs = Math.max(maxJitterMs, report.jitter * 1000);
            }
          }
          if (report.type === 'outbound-rtp') {
            if (typeof report.bytesSent === 'number') totalBytesSent += report.bytesSent;
            if (typeof report.packetsSent === 'number') packetsTotal += report.packetsSent;
            if (
              mode === 'broadcaster' &&
              report.kind === 'video' &&
              ((typeof report.bytesSent === 'number' && report.bytesSent > 0) ||
                (typeof report.framesEncoded === 'number' && report.framesEncoded > 0))
            ) {
              const fpsVal = typeof report.framesPerSecond === 'number' ? Math.round(report.framesPerSecond) : 0;
              bestFps = Math.max(bestFps, fpsVal);
              const score =
                (report.active !== false ? 1_000_000 : 0) +
                fpsVal * 1000 +
                (typeof report.framesEncoded === 'number' ? Math.min(999, report.framesEncoded) : 0);
              if (score >= bestVideoScore) {
                bestVideoScore = score;
                if (
                  typeof report.frameWidth === 'number' &&
                  typeof report.frameHeight === 'number' &&
                  report.frameWidth > 0
                ) {
                  resolution = `${report.frameWidth}x${report.frameHeight}`;
                }
                const mime = report.codecId ? codecMap.get(report.codecId) : undefined;
                if (mime) {
                  activeVideoCodec = mime.replace(/^video\//i, '').toUpperCase();
                }
                const impl = String(report.encoderImplementation || '').toLowerCase();
                gpuAccelerated =
                  impl.includes('mediafoundation') ||
                  impl.includes('external') ||
                  impl.includes('nvenc') ||
                  impl.includes('amf') ||
                  impl.includes('qsv') ||
                  impl.includes('d3d') ||
                  impl.includes('hardware') ||
                  activeVideoCodec === 'H265' ||
                  activeVideoCodec === 'HEVC';
              }
            }
          }
          if (report.type === 'inbound-rtp') {
            if (typeof report.bytesReceived === 'number') totalBytesRecv += report.bytesReceived;
            if (typeof report.packetsReceived === 'number') packetsTotal += report.packetsReceived;
            if (typeof report.packetsLost === 'number') packetsLost += Math.max(0, report.packetsLost);
            if (typeof report.jitter === 'number') {
              maxJitterMs = Math.max(maxJitterMs, report.jitter * 1000);
            }
            if (
              mode === 'viewer' &&
              report.kind === 'video' &&
              ((typeof report.bytesReceived === 'number' && report.bytesReceived > 0) ||
                (typeof report.framesDecoded === 'number' && report.framesDecoded > 0))
            ) {
              const fpsVal = typeof report.framesPerSecond === 'number' ? Math.round(report.framesPerSecond) : 0;
              bestFps = Math.max(bestFps, fpsVal);
              const score =
                fpsVal * 1000 +
                (typeof report.framesDecoded === 'number' ? Math.min(999, report.framesDecoded) : 0);
              if (score >= bestVideoScore) {
                bestVideoScore = score;
                if (
                  typeof report.frameWidth === 'number' &&
                  typeof report.frameHeight === 'number' &&
                  report.frameWidth > 0
                ) {
                  resolution = `${report.frameWidth}x${report.frameHeight}`;
                }
                const mime = report.codecId ? codecMap.get(report.codecId) : undefined;
                if (mime) {
                  activeVideoCodec = mime.replace(/^video\//i, '').toUpperCase();
                }
                const impl = String(report.decoderImplementation || '').toLowerCase();
                gpuAccelerated =
                  impl.includes('mediafoundation') ||
                  impl.includes('external') ||
                  impl.includes('d3d') ||
                  impl.includes('hardware') ||
                  activeVideoCodec === 'H265' ||
                  activeVideoCodec === 'HEVC';
              }
            }
          }
        });

        if (packetsTotal > 0) {
          maxLossPct = Math.max(maxLossPct, (packetsLost / (packetsTotal + packetsLost)) * 100);
        }
      } catch {
        // ignore transient stats failure
      }
    }

    const customVid = opts?.customVideoStats ?? opts?.customH265Stats;
    if (customVid?.active) {
      totalBytesSent += customVid.bytesSent;
      totalBytesRecv += customVid.bytesRecv;
      if (customVid.fps > 0) bestFps = Math.max(bestFps, customVid.fps);
      if (customVid.resolution) resolution = customVid.resolution;
      activeVideoCodec = customVid.codec ?? 'H265';
      gpuAccelerated = customVid.gpuAccelerated;
    }

    const now = performance.now();
    let uploadKbps = 0;
    let downloadKbps = 0;
    if (this.lastStatsTs > 0 && now > this.lastStatsTs) {
      const dtSec = (now - this.lastStatsTs) / 1000;
      const dSent = Math.max(0, totalBytesSent - this.lastBytesSent);
      const dRecv = Math.max(0, totalBytesRecv - this.lastBytesRecv);
      uploadKbps = Math.round((dSent * 8) / dtSec / 1000);
      downloadKbps = Math.round((dRecv * 8) / dtSec / 1000);
    }
    this.lastStatsTs = now;
    this.lastBytesSent = totalBytesSent;
    this.lastBytesRecv = totalBytesRecv;

    return {
      rttMs: Math.round(maxRttMs),
      jitterMs: Number(maxJitterMs.toFixed(1)),
      packetLossPct: Number(maxLossPct.toFixed(1)),
      availableBitrateKbps: Number.isFinite(minAvailKbps) ? Math.round(minAvailKbps) : 5500,
      uploadKbps,
      downloadKbps,
      totalSentMB: Number((totalBytesSent / (1024 * 1024)).toFixed(2)),
      totalReceivedMB: Number((totalBytesRecv / (1024 * 1024)).toFixed(2)),
      fps: bestFps,
      resolution,
      peerCount: peers.length,
      viewerCount: mode === 'broadcaster' ? peers.length : 1,
      activeVideoCodec,
      gpuAccelerated,
    };
  }

  private resolveAdmittedTargets(explicitTarget?: string | string[] | null): string | string[] | null | undefined {
    if (explicitTarget) return explicitTarget;
    if (!this.requireAdmissionGate) return null;
    const admitted = Array.from(this.admittedPeers);
    return admitted.length > 0 ? admitted : undefined;
  }

  public async sendAuth(payload: AuthPayload, targetPeerId?: string | string[] | null) {
    await this.authAction?.send(payload, { target: targetPeerId ?? null });
  }

  public async sendPresence(presence: PeerPresence, targetPeerId?: string) {
    const target = this.resolveAdmittedTargets(targetPeerId);
    if (target === undefined) return;
    await this.presenceAction?.send(presence, { target });
  }

  public async sendChat(msg: ChatPayload) {
    const target = this.resolveAdmittedTargets();
    if (target === undefined) return;
    await this.chatAction?.send(msg, { target });
  }

  public async sendRdpCtrl(ctrl: RdpCtrlPayload, targetPeerId: string) {
    if (!this.isPeerAdmitted(targetPeerId)) return;
    await this.rdpCtrlAction?.send(ctrl, { target: targetPeerId });
  }

  public async sendRdpInput(event: RdpInputEvent, targetPeerId: string) {
    if (!this.isPeerAdmitted(targetPeerId)) return;
    const isDroppableMove = event.kind === 'mouse_move';
    // Fast-path: send over isolated pre-negotiated `hypo-rdp` (id: 101) so SSH/file traffic on `"data"`
    // can NEVER stall or delay mouse clicks! Drop stale mouse_move frames under congestion so clicks stay instant.
    const rdpDc = this.rdpChannels.get(targetPeerId) ?? this.ensureRdpInputChannel(targetPeerId);
    if (rdpDc && rdpDc.readyState === 'open') {
      if (isDroppableMove && (rdpDc.bufferedAmount || 0) > 8_192) {
        return;
      }
      try {
        rdpDc.send(JSON.stringify(event));
        return;
      } catch {
        // fall through to Trystero reliable action below
      }
    }
    // Fallback for peers without `hypo-rdp`: protect Trystero's `"data"` inline queue from mouse_move pileup!
    if (isDroppableMove) {
      const peerInfo = this.room?.getPeers()?.[targetPeerId] as
        | { channel?: { bufferedAmount?: number } }
        | undefined;
      if ((peerInfo?.channel?.bufferedAmount ?? 0) > 16_384) {
        return;
      }
    }
    await this.rdpInputAction?.send(event, { target: targetPeerId });
  }

  public async sendFileMeta(meta: FileMetaPayload, targetPeerId?: string | null) {
    const target = this.resolveAdmittedTargets(targetPeerId);
    if (target === undefined) return;
    await this.fileMetaAction?.send(meta, { target });
  }

  public async sendFileChunk(chunk: Uint8Array, targetPeerId: string, meta: FileChunkMeta) {
    if (!this.isPeerAdmitted(targetPeerId)) return;
    await this.fileChunkAction?.send(chunk, {
      target: targetPeerId,
      metadata: meta as unknown as JsonValue,
    });
  }

  public async sendFileAck(ack: FileAckPayload, targetPeerId: string) {
    if (!this.isPeerAdmitted(targetPeerId)) return;
    await this.fileAckAction?.send(ack, { target: targetPeerId });
  }

  public async sendVnetCtrl(ctrl: VnetCtrlPayload, targetPeerId: string) {
    if (!this.isPeerAdmitted(targetPeerId)) return;
    await this.vnetCtrlAction?.send(ctrl, { target: targetPeerId });
  }

  public async sendVnetData(bytes: Uint8Array, targetPeerId: string, connId: number, seq: number) {
    if (!this.isPeerAdmitted(targetPeerId)) return;
    await this.vnetDataAction?.send(bytes, {
      target: targetPeerId,
      metadata: { connId, seq } as unknown as JsonValue,
    });
  }

  public async sendVnetIpPacket(packet: Uint8Array, targetPeerId?: string | null) {
    const target = this.resolveAdmittedTargets(targetPeerId);
    if (target === undefined) return;
    await this.vnetIpAction?.send(packet, { target });
  }

  public async sendWhiteboard(payload: WhiteboardPayload, targetPeerId?: string | null) {
    const target = this.resolveAdmittedTargets(targetPeerId);
    if (target === undefined) return;
    await this.whiteboardAction?.send(payload, { target });
  }

  public async sendH265Packet(packet: Uint8Array, targetPeerIds: string[]) {
    if (!this.h265VideoAction || targetPeerIds.length === 0) return;
    const readyTargets: string[] = [];
    for (const id of targetPeerIds) {
      if (!this.isPeerAdmitted(id)) continue;
      // Cap concurrent in-flight bulk transfers per peer so Trystero's 64-offer/1MB limit is never breached
      if ((this.h265InFlightPeers.get(id) ?? 0) >= 2) continue;
      readyTargets.push(id);
      this.h265InFlightPeers.set(id, (this.h265InFlightPeers.get(id) ?? 0) + 1);
    }
    if (readyTargets.length === 0) return;
    try {
      await this.h265VideoAction.send(packet, { target: readyTargets });
    } catch {
      // ignore transient peer disconnect / drop
    } finally {
      for (const id of readyTargets) {
        const next = Math.max(0, (this.h265InFlightPeers.get(id) ?? 1) - 1);
        if (next === 0) this.h265InFlightPeers.delete(id);
        else this.h265InFlightPeers.set(id, next);
      }
    }
  }

  public disconnect() {
    if (this.room) {
      for (const { stream } of this.activeStreams.values()) {
        this.hardStopSendersForStream(stream, true);
      }
      try {
        this.room.leave();
      } catch {
        // ignore
      }
    }
    this.room = null;
    this.roomId = '';
    this.selfIdReady = null;
    this.lastConnectParams = null;
    this.activeStreams.clear();
    this.streamRecipients.clear();
    this.peerCodecPrefs.clear();
    this.pausedVideoPeers.clear();
    for (const dc of this.llvChannels.values()) {
      try {
        dc.onopen = null;
        dc.onmessage = null;
        dc.onclose = null;
        dc.onerror = null;
        dc.close();
      } catch {
        // ignore
      }
    }
    this.llvChannels.clear();
    for (const rdpDc of this.rdpChannels.values()) {
      try {
        rdpDc.onopen = null;
        rdpDc.onmessage = null;
        rdpDc.onclose = null;
        rdpDc.onerror = null;
        rdpDc.close();
      } catch {
        // ignore
      }
    }
    this.rdpChannels.clear();
    this.llvNeedKeyframePeers.clear();
    this.llvFallbackBucket.clear();
    this.h265InFlightPeers.clear();
    this.llvDroppedDeltas = 0;
    this.llvNeedKeyframeDrainFlag = false;
    this.voicePublishedPeers.clear();
    this.voiceTransmitting = true;
    this.voiceTrackRef = null;
    this.admittedPeers.clear();
    this.notifiedPeers.clear();
    this.resetStatsBaseline();
    this.authAction = null;
    this.presenceAction = null;
    this.chatAction = null;
    this.rdpCtrlAction = null;
    this.rdpInputAction = null;
    this.fileMetaAction = null;
    this.fileChunkAction = null;
    this.fileAckAction = null;
    this.vnetCtrlAction = null;
    this.vnetDataAction = null;
    this.vnetIpAction = null;
    this.whiteboardAction = null;
    this.h265VideoAction = null;
  }
}

export const trysteroEngine = new TrysteroEngine();
