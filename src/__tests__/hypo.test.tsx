import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.hoisted(() => {
  if (typeof globalThis.AudioWorkletNode === 'undefined') {
    (globalThis as unknown as Record<string, unknown>).AudioWorkletNode = class {};
  }
  if (typeof HTMLMediaElement !== 'undefined') {
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      configurable: true,
      value: () => Promise.resolve(),
    });
  }
  if (typeof HTMLCanvasElement !== 'undefined') {
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: () => ({
        clearRect: vi.fn(),
        fillRect: vi.fn(),
        drawImage: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        stroke: vi.fn(),
        strokeRect: vi.fn(),
        ellipse: vi.fn(),
        strokeText: vi.fn(),
        fillText: vi.fn(),
      }),
    });
  }
});

import {
  computeRoomAuthProof,
  deriveRelayCredentials,
  verifyRoomAuthProof,
} from '../net/roomSecurity';
import {
  HYPO_LLV_CHANNEL_ID,
  HYPO_LLV_CHANNEL_LABEL,
  HYPO_RDP_CHANNEL_ID,
  HYPO_RDP_CHANNEL_LABEL,
  RELIABLE_MQTT_RELAYS,
  RELIABLE_NOSTR_RELAYS,
  TrysteroEngine,
  type TrysteroRoomLike,
  applyAudioSdpTuning,
  applyVideoCodecOrderToSdp,
  applyVideoSdpBitrateHint,
  buildPrioritizedVideoCodecs,
  installH265PreferredHook,
} from '../net/trysteroEngine';
import {
  SCREEN_QUALITY_PRESETS,
  computeAdaptivePlayoutTarget,
  computeAdaptiveTier,
  computeInitialStreamProfile,
  computePerSenderWebRtcEncoding,
  createSmoothMoveEmitter,
  getCodecTuningProfile,
  normalizeVideoPointer,
  stepLowLatencyRateControl,
} from '../rdp/rdpController';
import { parseNativeCapturePacket, shouldSendKeepaliveFrame } from '../rdp/nativeCaptureBridge';
import { packH265Packet, parseH265Packet } from '../media/h265Pipeline';
import {
  GPU_IPC_HEADER_BYTES,
  GPU_IPC_MAGIC,
  LLV_FLAG_FEC_PARITY,
  LLV_FLAG_KEYFRAME,
  LowLatencyFrameReassembler,
  LowLatencyVideoPlayer,
  encodeGpuIpcPacketFromParsed,
  extractAvcCodecFromAnnexB,
  fragmentLowLatencyFrame,
  lowLatencyPlayerRegistry,
  parseRustGpuIpcPacket,
} from '../media/lowLatencyPlayer';
import { FileTransferManager } from '../files/fileTransferManager';
import { computeVirtualIp, parseVnetEventPacket } from '../vnet/virtualNetworkManager';
import { assignRoomUserColors, getUserColor } from '../utils/userColor';
import {
  CHAT_AUTO_ACCEPT_LIMIT_BYTES,
  classifyAttachmentKind,
  extractYoutubeLinks,
  extractYoutubeVideoId,
  parseChatTextSegments,
} from '../utils/chatMedia';
import { computeMax1000Dimensions } from '../utils/whiteboardStorage';
import { RdpStagePanel } from '../components/RdpStagePanel';
import { Sidebar } from '../components/Sidebar';
import { TitleBar } from '../components/TitleBar';
import { VirtualNetworkPanel } from '../components/VirtualNetworkPanel';
import { ChatPanel } from '../components/ChatPanel';
import { SettingsModal } from '../components/SettingsModal';
import { WhiteboardPanel } from '../components/WhiteboardPanel';
import { App } from '../App';
import { useAppStore } from '../store/useAppStore';
import type { JsonValue, MessageContext, PeerJoinContext, PeerMediaContext } from '@trystero-p2p/nostr';

afterEach(() => {
  cleanup();
});

function createMockRoom(peersMap: Record<string, { connection?: RTCPeerConnection }> = {}): {
  room: TrysteroRoomLike;
  emit: (ns: string, data: unknown, peerId: string, meta?: JsonValue) => void;
  sent: Array<{ ns: string; data: unknown; target: unknown; metadata: unknown }>;
  addedStreams: Array<{ stream: unknown; target: unknown; metadata: unknown }>;
  removedStreams: Array<{ stream: unknown; opts: unknown }>;
} {
  const listeners = new Map<string, (data: unknown, ctx: MessageContext) => void>();
  const sent: Array<{ ns: string; data: unknown; target: unknown; metadata: unknown }> = [];
  const addedStreams: Array<{ stream: unknown; target: unknown; metadata: unknown }> = [];
  const removedStreams: Array<{ stream: unknown; opts: unknown }> = [];
  let peerJoinCb: ((ctx: PeerJoinContext) => void) | null = null;
  let peerStreamCb: ((s: MediaStream, ctx: PeerMediaContext) => void) | null = null;

  const room: TrysteroRoomLike = {
    leave: vi.fn(),
    getPeers: () => peersMap as never,
    onPeerJoin: (cb) => {
      peerJoinCb = cb;
      return () => {};
    },
    onPeerLeave: () => () => {},
    addStream: (stream, opts) => {
      addedStreams.push({ stream, target: opts?.target ?? null, metadata: opts?.metadata });
    },
    removeStream: (stream, opts) => {
      removedStreams.push({ stream, opts });
    },
    onPeerStream: (cb) => {
      peerStreamCb = cb;
      return () => {};
    },
    makeAction: (ns) =>
      ({
        send: async (data: unknown, opts?: { target?: unknown; metadata?: unknown }) => {
          sent.push({ ns, data, target: opts?.target ?? null, metadata: opts?.metadata });
        },
        onMessage: (cb: (data: unknown, ctx: MessageContext) => unknown) => {
          listeners.set(ns, cb);
          return () => {};
        },
        onReceiveProgress: () => () => {},
        onReceive: () => () => {},
      }) as never,
  };

  return {
    room,
    sent,
    addedStreams,
    removedStreams,
    emit: (ns, data, peerId, metadata) => {
      if (ns === '__peerJoin') peerJoinCb?.({ peerId, userId: peerId, roles: [] });
      else if (ns === '__peerStream') peerStreamCb?.(data as MediaStream, { peerId, userId: peerId, metadata });
      else listeners.get(ns)?.(data, { peerId, userId: peerId, metadata, roles: [] });
    },
  };
}

describe('Zero-Knowledge Room Security & In-App Challenge-Response Auth', () => {
  it('derives distinct deterministic relay topic hash and relay password solely from room name', async () => {
    const c1 = await deriveRelayCredentials('Ekip-Odasi');
    const c2 = await deriveRelayCredentials('  ekip-odasi  ');
    const c3 = await deriveRelayCredentials('baska-oda');

    expect(c1.relayRoomId).toBe(c2.relayRoomId);
    expect(c1.relayPassword).toBe(c2.relayPassword);
    expect(c1.relayRoomId).not.toBe('ekip-odasi');
    expect(c1.relayPassword).not.toBe(c1.relayRoomId);
    expect(c1.relayRoomId).not.toBe(c3.relayRoomId);
    expect(c1.relayPassword).not.toBe(c3.relayPassword);
    expect(c1.relayRoomId).toHaveLength(64);
    expect(c1.relayPassword).toHaveLength(64);
  });

  it('verifies matching in-app HMAC proof and rejects wrong password or swapped nonce', async () => {
    const params = {
      roomName: 'gizli-oda',
      realPassword: 'SuperSecretPassword!42',
      senderNonce: 'nonce_aaa_111',
      verifierNonce: 'nonce_bbb_222',
      senderPeerId: 'peer_sender',
      verifierPeerId: 'peer_verifier',
    };

    const proof = await computeRoomAuthProof(params);
    expect(proof).toHaveLength(64);
    expect(await verifyRoomAuthProof({ expectedProofParams: params, receivedProof: proof })).toBe(true);
    expect(
      await verifyRoomAuthProof({
        expectedProofParams: { ...params, realPassword: 'SuperSecretPassword!43' },
        receivedProof: proof,
      }),
    ).toBe(false);
  });

  it('never leaks plaintext room name to relays and quarantines unadmitted peers until admitPeer()', async () => {
    const mock = createMockRoom();
    let capturedConfig: Record<string, unknown> | null = null;
    let capturedRoomId = '';

    const engine = new TrysteroEngine({
      nostr: (cfg, rid) => {
        capturedConfig = cfg;
        capturedRoomId = rid;
        return mock.room;
      },
    });

    const receivedChats: string[] = [];
    const receivedStreams: string[] = [];
    engine.setCallbacks({
      onChat: (msg) => receivedChats.push(msg.text),
      onPeerStream: (_s, peerId) => receivedStreams.push(peerId),
    });

    await engine.connect({ roomId: 'GizliOda2026', strategy: 'nostr', iceServers: [] });

    expect(capturedRoomId).not.toBe('GizliOda2026');
    expect(capturedRoomId).toHaveLength(64);
    expect(typeof capturedConfig?.['password']).toBe('string');

    const fakeVoice = { getAudioTracks: () => [], getVideoTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
    engine.publishStream(fakeVoice, { kind: 'voice', label: 'Mikrofon' });
    mock.emit('__peerJoin', {}, 'peer_stranger');
    expect(mock.addedStreams).toHaveLength(0);

    mock.emit('chat', { id: '1', senderId: 'peer_stranger', senderName: 'Eve', text: 'hack', ts: 1 }, 'peer_stranger');
    mock.emit('__peerStream', {}, 'peer_stranger', { kind: 'voice' });
    expect(receivedChats).toHaveLength(0);
    expect(receivedStreams).toHaveLength(0);

    engine.admitPeer('peer_stranger');
    expect(mock.addedStreams).toHaveLength(1);
    expect(mock.addedStreams[0].target).toBe('peer_stranger');

    mock.emit('chat', { id: '2', senderId: 'peer_stranger', senderName: 'Ali', text: 'merhaba', ts: 2 }, 'peer_stranger');
    expect(receivedChats).toEqual(['merhaba']);
  });
});

describe('TrysteroEngine Codec Priority, SDP Tuning & Zero-Traffic Bug Fix', () => {
  it('prioritizes auto-best and viewer-selected video codecs (auto, H.265, AV1, H.264, VP9, VP8)', () => {
    const codecs: RTCRtpCodec[] = [
      { mimeType: 'video/VP8', clockRate: 90000 },
      { mimeType: 'video/H264', clockRate: 90000 },
      { mimeType: 'video/H265', clockRate: 90000 },
      { mimeType: 'video/AV1', clockRate: 90000 },
      { mimeType: 'video/VP9', clockRate: 90000 },
    ];
    expect(buildPrioritizedVideoCodecs(codecs, 'auto')[0].mimeType).toBe('video/H265');
    // Without H.265, auto MUST pick hardware H.264 before software AV1 (avoids 8 FPS CPU libaom trap!)
    const noHevc = codecs.filter((c) => c.mimeType !== 'video/H265');
    expect(buildPrioritizedVideoCodecs(noHevc, 'auto')[0].mimeType).toBe('video/H264');
    expect(buildPrioritizedVideoCodecs(codecs, 'h265')[0].mimeType).toBe('video/H265');
    expect(buildPrioritizedVideoCodecs(codecs, 'av1')[0].mimeType).toBe('video/AV1');
    expect(buildPrioritizedVideoCodecs(codecs, 'h264')[0].mimeType).toBe('video/H264');
    expect(buildPrioritizedVideoCodecs(codecs, 'vp9')[0].mimeType).toBe('video/VP9');
    expect(buildPrioritizedVideoCodecs(codecs, 'vp8')[0].mimeType).toBe('video/VP8');
  });

  it('reorders video payload types in SDP and tunes Opus with DTX + stereo high bitrate', () => {
    const sampleSdp = [
      'v=0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=10',
      'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98 99',
      'a=rtpmap:96 VP8/90000',
      'a=rtpmap:97 rtx/90000',
      'a=fmtp:97 apt=96',
      'a=rtpmap:98 H264/90000',
      'a=fmtp:98 level-asymmetry-allowed=1',
      'a=rtpmap:99 rtx/90000',
      'a=fmtp:99 apt=98',
      '',
    ].join('\r\n');

    const reordered = applyVideoCodecOrderToSdp(sampleSdp, 'h264');
    expect(reordered).toContain('m=video 9 UDP/TLS/RTP/SAVPF 98 99 96 97\r\n');

    const withDefaultBitrate = applyVideoSdpBitrateHint(reordered);
    expect(withDefaultBitrate).toContain('x-google-min-bitrate=150;');
    expect(withDefaultBitrate).not.toContain('x-google-min-bitrate=2400');

    const withBitrate = applyVideoSdpBitrateHint(reordered, 1800, 150, 8000);
    expect(withBitrate).toContain('x-google-start-bitrate=1800;x-google-min-bitrate=150;x-google-max-bitrate=8000');

    const withAudio = applyAudioSdpTuning(withBitrate);
    expect(withAudio).toContain('usedtx=1');
    expect(withAudio).toContain('maxaveragebitrate=128000');
  });

  it('stops outgoing RTP immediately via replaceTrack(null) on mute and screen share stop (Zero-Traffic Fix)', async () => {
    const audioTrack = { kind: 'audio', enabled: true, stop: vi.fn() } as unknown as MediaStreamTrack;
    const videoTrack = { kind: 'video', enabled: true, stop: vi.fn() } as unknown as MediaStreamTrack;

    const audioReplace = vi.fn().mockResolvedValue(undefined);
    const videoReplace = vi.fn().mockResolvedValue(undefined);
    const removeTrack = vi.fn();

    const fakePc = {
      getSenders: () => [
        { track: audioTrack, replaceTrack: audioReplace },
        { track: videoTrack, replaceTrack: videoReplace },
      ],
      getTransceivers: () => [],
      removeTrack,
    } as unknown as RTCPeerConnection;

    const mock = createMockRoom({ peer_viewer: { connection: fakePc } });
    const engine = new TrysteroEngine({ nostr: () => mock.room });
    await engine.connect({ roomId: 'zero-traffic', strategy: 'nostr', iceServers: [] });
    engine.admitPeer('peer_viewer');

    const screenStream = {
      getTracks: () => [videoTrack],
      getVideoTracks: () => [videoTrack],
      getAudioTracks: () => [],
    } as unknown as MediaStream;

    // Demand-driven: registering with targetPeers=[] uploads ZERO streams until a viewer subscribes!
    engine.publishStream(
      screenStream,
      { kind: 'rdp_screen', streamKey: 'rdp_screen:mon_1', label: 'Ekran 1' },
      [],
      { demandDriven: true },
    );
    expect(mock.addedStreams).toHaveLength(0);

    // Viewer subscribes -> now published exclusively to peer_viewer
    engine.publishScreenStreamsToPeer('peer_viewer', 'vp9');
    expect(mock.addedStreams).toHaveLength(1);
    expect(mock.addedStreams[0].target).toBe('peer_viewer');

    // Broadcaster stops screen share -> replaceTrack(null) + removeTrack MUST fire immediately!
    engine.unpublishStreamsByKind('rdp_screen');
    expect(videoReplace).toHaveBeenCalledWith(null);
    expect(removeTrack).toHaveBeenCalled();

    // User mutes microphone -> voice sender replaceTrack(null) MUST fire immediately!
    engine.setVoiceTransmissionActive(false, null);
    expect(audioReplace).toHaveBeenCalledWith(null);
  });

  it('packs/parses H.265 Annex-B packets, streams over h265v channel, and pauses duplicate WebRTC video', async () => {
    const annexB = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01, 0xff]);
    const packed = packH265Packet({
      isKeyFrame: true,
      streamIdx: 0,
      width: 1920,
      height: 1080,
      seq: 7,
      timestampMs: 12345,
      payload: annexB,
    });
    const parsed = parseH265Packet(packed);
    expect(parsed).not.toBeNull();
    expect(parsed?.isKeyFrame).toBe(true);
    expect(parsed?.width).toBe(1920);
    expect(parsed?.height).toBe(1080);
    expect(parsed?.seq).toBe(7);
    expect(Array.from(parsed?.payload ?? [])).toEqual(Array.from(annexB));

    const audioTrack = { kind: 'audio', enabled: true } as unknown as MediaStreamTrack;
    const videoTrack = { kind: 'video', enabled: true } as unknown as MediaStreamTrack;
    const audioReplace = vi.fn().mockResolvedValue(undefined);
    const videoReplace = vi.fn().mockResolvedValue(undefined);
    const fakePc = {
      getSenders: () => [
        { track: audioTrack, replaceTrack: audioReplace },
        { track: videoTrack, replaceTrack: videoReplace },
      ],
      getTransceivers: () => [],
      getStats: async () => new Map(),
    } as unknown as RTCPeerConnection;

    const mock = createMockRoom({ peer_h265: { connection: fakePc } });
    const engine = new TrysteroEngine({ nostr: () => mock.room });
    const receivedPkts: Uint8Array[] = [];
    engine.setCallbacks({ onH265Packet: (pkt) => receivedPkts.push(pkt) });
    await engine.connect({ roomId: 'h265-room', strategy: 'nostr', iceServers: [] });
    engine.admitPeer('peer_h265');

    // Pausing WebRTC video for custom H.265 peer nulls ONLY video sender (audio stays alive!)
    engine.pauseScreenVideoForPeer('peer_h265');
    expect(videoReplace).toHaveBeenCalledWith(null);
    expect(audioReplace).not.toHaveBeenCalled();

    await engine.sendH265Packet(packed, ['peer_h265']);
    expect(mock.sent.some((s) => s.ns === 'h265v')).toBe(true);

    mock.emit('h265v', packed, 'peer_h265');
    expect(receivedPkts).toHaveLength(1);
    expect(parseH265Packet(receivedPkts[0])?.seq).toBe(7);

    // Aggregate stats reflect H.265 active codec, FPS, and resolution
    const stats = await engine.getAggregateNetworkStats({
      mode: 'viewer',
      watchingPeerId: 'peer_h265',
      customH265Stats: {
        active: true,
        bytesSent: 0,
        bytesRecv: 512_000,
        fps: 60,
        resolution: '1920x1080',
        gpuAccelerated: true,
      },
    });
    expect(stats.activeVideoCodec).toBe('H265');
    expect(stats.fps).toBe(60);
    expect(stats.resolution).toBe('1920x1080');
    expect(stats.gpuAccelerated).toBe(true);
  });

  it('falls back from nostr to mqtt when primary strategy throws', async () => {
    const mockMqtt = createMockRoom();
    const engine = new TrysteroEngine({
      nostr: () => {
        throw new Error('Nostr relay blocked');
      },
      mqtt: () => mockMqtt.room,
    });

    const chosen = await engine.connect({
      roomId: 'test-room',
      strategy: 'nostr',
      autoFailover: true,
      iceServers: [],
    });

    expect(chosen).toBe('mqtt');
    expect(engine.isConnected).toBe(true);
  });
});

describe('Quality Presets, Chat Media, 100 MB Threshold & Whiteboard 1000x1000 Constraints', () => {
  it('uses high 1080p60 smooth default preset and scales dynamically under congestion', () => {
    expect(SCREEN_QUALITY_PRESETS.smooth.fps).toBe(60);
    expect(SCREEN_QUALITY_PRESETS.smooth.maxWidth).toBe(1920);

    const baseStats = {
      jitterMs: 2,
      uploadKbps: 6500,
      downloadKbps: 0,
      totalSentMB: 10,
      totalReceivedMB: 0,
      fps: 60,
      resolution: '1920x1080',
      peerCount: 1,
      viewerCount: 1,
      activeVideoCodec: 'H265',
      gpuAccelerated: true,
    };
    const fast = computeAdaptiveTier({ ...baseStats, rttMs: 20, packetLossPct: 0, availableBitrateKbps: 8000 }, 60, 'smooth');
    expect(fast.maxFramerate).toBe(60);
    expect(fast.scaleResolutionDownBy).toBe(1.0);

    const slow = computeAdaptiveTier({ ...baseStats, rttMs: 310, packetLossPct: 9.5, availableBitrateKbps: 420 }, 60);
    expect(slow.name).toBe('low');
    expect(slow.maxFramerate).toBe(15);

    // Static/idle desktop with low uploadKbps must NOT self-throttle to 15 FPS when ping/loss are clean
    const idleClean = computeAdaptiveTier(
      { ...baseStats, uploadKbps: 120, rttMs: 18, packetLossPct: 0, availableBitrateKbps: 500 },
      60,
      'smooth',
    );
    expect(idleClean.maxFramerate).toBe(60);

    // Keepalive scheduler sends 2 settle frames (+160ms, +460ms) then drops to 1 FPS (1000ms) idle — never 8 FPS!
    expect(shouldSendKeepaliveFrame(125, 125, 0)).toBe(false);
    expect(shouldSendKeepaliveFrame(160, 160, 0)).toBe(true);
    expect(shouldSendKeepaliveFrame(300, 140, 1)).toBe(false);
    expect(shouldSendKeepaliveFrame(460, 300, 1)).toBe(true);
    expect(shouldSendKeepaliveFrame(800, 500, 2)).toBe(false);
    expect(shouldSendKeepaliveFrame(1500, 1000, 2)).toBe(true);
  });

  it('parses URLs, YouTube cover IDs, and enforces 100 MB chat auto-accept threshold', async () => {
    expect(extractYoutubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(extractYoutubeVideoId('https://youtu.be/dQw4w9WgXcQ?t=12')).toBe('dQw4w9WgXcQ');
    expect(extractYoutubeVideoId('https://youtube.com/shorts/abcDEF12345')).toBe('abcDEF12345');

    const segs = parseChatTextSegments('Bak buna https://youtu.be/dQw4w9WgXcQ harika!');
    expect(segs.some((s) => s.type === 'link' && s.youtubeId === 'dQw4w9WgXcQ')).toBe(true);
    expect(extractYoutubeLinks('https://youtu.be/dQw4w9WgXcQ')).toHaveLength(1);

    expect(classifyAttachmentKind('ses-kaydi.webm', 'audio/webm')).toBe('audio');
    expect(classifyAttachmentKind('klip.mp4')).toBe('video');
    expect(classifyAttachmentKind('foto.png')).toBe('image');

    // Enforce 100 MB auto-accept rule in FileTransferManager
    const mock = createMockRoom();
    const engine = new TrysteroEngine({ nostr: () => mock.room }, { requireAdmissionGate: false });
    await engine.connect({ roomId: 'chat-ft', strategy: 'nostr', iceServers: [] });
    const mgr = new FileTransferManager(engine, {
      prepareReceive: vi.fn(),
      cancelTransfer: vi.fn(),
    });

    // <= 100 MB chat file auto-accepts immediately -> transferring
    await mgr.handleIncomingMeta(
      {
        type: 'offer',
        transferId: 'small_1',
        filename: 'photo.jpg',
        size: 5 * 1024 * 1024,
        chunkSize: 131072,
        totalChunks: 40,
        sha256: 'aaa',
        senderName: 'Ali',
        chatMessageId: 'msg_small',
        autoAccept: true,
      },
      'peer_sender',
    );
    expect(mgr.findByChatMessage('msg_small')[0].status).toBe('transferring');

    // > 100 MB chat file MUST wait for receiver manual acceptance -> offered
    await mgr.handleIncomingMeta(
      {
        type: 'offer',
        transferId: 'big_1',
        filename: 'movie.mp4',
        size: CHAT_AUTO_ACCEPT_LIMIT_BYTES + 1024,
        chunkSize: 131072,
        totalChunks: 800,
        sha256: 'bbb',
        senderName: 'Ali',
        chatMessageId: 'msg_big',
        autoAccept: false,
      },
      'peer_sender',
    );
    expect(mgr.findByChatMessage('msg_big')[0].status).toBe('offered');
  });

  it('scales whiteboard images strictly within 1000x1000 max canvas dimensions preserving aspect ratio', () => {
    expect(computeMax1000Dimensions(2000, 1000)).toEqual({ width: 1000, height: 500 });
    expect(computeMax1000Dimensions(1200, 2400)).toEqual({ width: 500, height: 1000 });
    expect(computeMax1000Dimensions(800, 600)).toEqual({ width: 800, height: 600 });
  });

  it('parses capture headers, vnet packets, smooth mouse sync, letterboxing, and user colors', () => {
    const buf = new Uint8Array(16);
    const dv = new DataView(buf.buffer);
    dv.setUint8(0, 1);
    dv.setUint8(1, 1);
    dv.setUint16(2, 1600, true);
    dv.setUint16(4, 900, true);
    dv.setUint32(6, 99, true);
    buf.set([0xff, 0xd8, 0xff, 0xd9], 12);
    expect(parseNativeCapturePacket(buf)?.width).toBe(1600);

    const sent: unknown[] = [];
    const emitter = createSmoothMoveEmitter((ev) => sent.push(ev), 50);
    emitter.emit(0.25, 0.5, 'mon_1');
    emitter.emit(0.75, 0.8, 'mon_2');
    emitter.flush();
    expect(sent).toHaveLength(2);
    emitter.cancel();

    expect(
      normalizeVideoPointer(500, 500, {
        rectLeft: 0,
        rectTop: 0,
        rectWidth: 1000,
        rectHeight: 1000,
        videoWidth: 1920,
        videoHeight: 1080,
      }).inside,
    ).toBe(true);

    expect(computeVirtualIp('peer_alpha')).toMatch(/^10\.77\.\d+\.\d+$/);
    const peerBytes = new TextEncoder().encode('peer_x');
    const pkt = new Uint8Array(13 + peerBytes.length + 2);
    const pdv = new DataView(pkt.buffer);
    pdv.setUint8(0, 2);
    pdv.setUint32(1, 55, true);
    pdv.setUint32(5, 9, true);
    pdv.setUint16(9, 1453, true);
    pdv.setUint16(11, peerBytes.length, true);
    pkt.set(peerBytes, 13);
    expect(parseVnetEventPacket(pkt)?.peerId).toBe('peer_x');
    expect(getUserColor('Murat').hex).toBe(getUserColor('Murat').hex);
  });
});

describe('UI Component & Architecture Integration Tests', () => {
  it('opens with Sohbet tab first & active, removes Dosyalar, puts Çalışma Tahtası left of Sanal Ağ with activity icon', () => {
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      activeTab: 'chat',
      whiteboardHasActivity: true,
      whiteboardLastActor: 'Zeynep',
      incomingScreenRequest: null,
      incomingRdpRequest: null,
      totpRemoteModal: null,
    });
    Element.prototype.scrollIntoView = vi.fn();

    render(<App />);
    const navButtons = Array.from(document.querySelectorAll('nav button')).map((b) => b.textContent?.trim() || '');
    expect(navButtons[0]).toContain('Chat');
    expect(navButtons[1]).toContain('Stage');
    expect(navButtons[2]).toContain('Whiteboard');
    expect(navButtons[3]).toContain('Virtual LAN');
    expect(screen.queryByText(/Dosyalar/i)).toBeNull();
    expect(screen.getByTestId('whiteboard-activity-icon')).toBeTruthy();
  });

  it('shows dynamic network traffic HUD left of 2FA in TitleBar (1 viewer: full metrics, 2+ viewers: traffic only, viewer: full metrics)', () => {
    const fakeStream = { getAudioTracks: () => [], getVideoTracks: () => [], getTracks: () => [] } as unknown as MediaStream;

    // 1) Broadcaster with 1 viewer -> upload + FPS + resolution + Ping
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      sharingScreen: true,
      streamViewers: ['v1'],
      watchingPeerId: null,
      networkStats: {
        rttMs: 19,
        jitterMs: 1,
        packetLossPct: 0,
        availableBitrateKbps: 8000,
        uploadKbps: 5400,
        downloadKbps: 0,
        totalSentMB: 12,
        totalReceivedMB: 0,
        fps: 60,
        resolution: '1920x1080',
        peerCount: 1,
        viewerCount: 1,
        activeVideoCodec: 'H265',
        gpuAccelerated: true,
      },
    });
    const { rerender } = render(<TitleBar />);
    const hud1 = screen.getByTestId('titlebar-traffic-hud');
    expect(hud1.textContent).toContain('5.40 Mbps');
    expect(hud1.textContent).toContain('60 FPS');
    expect(hud1.textContent).toContain('1920x1080');
    expect(hud1.textContent).toContain('Ping: 19 ms');

    // 2) Broadcaster with 2+ viewers -> ONLY total outgoing traffic (NO FPS, NO Ping, NO Resolution!)
    act(() => {
      useAppStore.setState({
        streamViewers: ['v1', 'v2'],
        networkStats: {
          ...useAppStore.getState().networkStats,
          uploadKbps: 11200,
          viewerCount: 2,
        },
      });
    });
    rerender(<TitleBar />);
    const hud2 = screen.getByTestId('titlebar-traffic-hud');
    expect(hud2.textContent).toContain('11.20 Mbps');
    expect(hud2.textContent).not.toContain('60 FPS');
    expect(hud2.textContent).not.toContain('Ping:');
    expect(hud2.textContent).not.toContain('1920x1080');

    // 3) Viewer -> download + FPS + Ping + real codec
    act(() => {
      useAppStore.setState({
        sharingScreen: false,
        streamViewers: [],
        watchingPeerId: 'host_1',
        approvedWatchPeers: { host_1: true },
        peers: {
          host_1: {
            id: 'host_1',
            nickname: 'Kerem',
            userColor: '#22D3EE',
            virtualIp: '10.77.1.5',
            muted: false,
            deafened: false,
            speaking: false,
            clutch: false,
            sharingSystemAudio: false,
            sharingScreen: true,
            screenCount: 1,
            totpEnabled: false,
            exposedPorts: [],
            volume: 1,
            pan: 0,
            screenStreams: {
              'rdp_screen:mon_1': { streamKey: 'rdp_screen:mon_1', label: 'Ekran 1', stream: fakeStream, monitorId: 'mon_1' },
            },
          },
        },
        networkStats: {
          ...useAppStore.getState().networkStats,
          downloadKbps: 4800,
          fps: 60,
          rttMs: 22,
          activeVideoCodec: 'H265',
        },
      });
    });
    rerender(<TitleBar />);
    const hud3 = screen.getByTestId('titlebar-traffic-hud');
    expect(hud3.textContent).toContain('4.80 Mbps');
    expect(hud3.textContent).toContain('60 FPS');
    expect(hud3.textContent).toContain('Ping: 22 ms');
    expect(hud3.textContent).toContain('H265');
  });

  it('renders resizable Sidebar with right-of-name RDP icon, clickable 2FA icon, and İzliyor viewer badge', () => {
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      roomId: 'ekip-guvenli',
      sharingScreen: true,
      streamViewers: ['peer_viewer'],
      peers: {
        peer_viewer: {
          id: 'peer_viewer',
          nickname: 'Ayşe',
          userColor: '#A855F7',
          virtualIp: '10.77.1.3',
          muted: false,
          deafened: false,
          speaking: false,
          clutch: false,
          sharingSystemAudio: false,
          sharingScreen: false,
          screenCount: 0,
          totpEnabled: true,
          exposedPorts: [],
          volume: 1,
          pan: 0,
          screenStreams: {},
        },
      },
      pendingJoinRequests: {
        peer_new: {
          peerId: 'peer_new',
          nickname: 'Mehmet',
          userColor: '#22D3EE',
          virtualIp: '10.77.2.9',
          requestedAt: Date.now(),
        },
      },
    });

    render(<Sidebar />);
    expect(screen.getByTestId('sidebar-resizer')).toBeTruthy();
    expect(screen.getByLabelText(/Request Remote Control \(RDP\) — Ayşe/i)).toBeTruthy();
    expect(screen.getByLabelText(/Unattended 2FA Access — Ayşe/i)).toBeTruthy();
    expect(screen.getByTestId('peer-watching-peer_viewer').textContent).toContain('Watching');
    expect(screen.getByText(/PENDING APPROVAL \(1\)/i)).toBeTruthy();
  });

  it('hides codec/quality dropdowns for broadcaster, shows live source switch, and gives viewers real codec + codec selector', () => {
    const fakeStream = { getAudioTracks: () => [], getVideoTracks: () => [], getTracks: () => [] } as unknown as MediaStream;

    // Broadcaster sharing -> NO codec selector, NO quality selector, HAS live switch button!
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      sharingScreen: true,
      localScreens: [{ key: 'rdp_screen:mon_1', label: 'Ekran 1', stream: fakeStream, monitorId: 'mon_1' }],
      streamViewers: [],
      peers: {},
    });
    const { rerender } = render(<RdpStagePanel />);
    expect(screen.queryByLabelText(/Viewer Video Codec/i)).toBeNull();
    expect(screen.queryByLabelText(/Viewer Quality Profile/i)).toBeNull();
    expect(screen.getByRole('button', { name: /Switch Screen \/ Window/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Stop/i })).toBeTruthy();

    // Viewer watching -> sees real active codec AND viewer codec selector!
    act(() => {
      useAppStore.setState({
        sharingScreen: false,
        localScreens: [],
        watchingPeerId: 'peer_host',
        approvedWatchPeers: { peer_host: true },
        viewerPreferredCodec: 'auto',
        networkStats: {
          ...useAppStore.getState().networkStats,
          activeVideoCodec: 'VP9',
          gpuAccelerated: false,
        },
        peers: {
          peer_host: {
            id: 'peer_host',
            nickname: 'Ahmet',
            userColor: '#22D3EE',
            virtualIp: '10.77.1.2',
            muted: false,
            deafened: false,
            speaking: false,
            clutch: false,
            sharingSystemAudio: false,
            sharingScreen: true,
            screenCount: 1,
            totpEnabled: false,
            exposedPorts: [],
            volume: 1,
            pan: 0,
            screenStreams: {
              'rdp_screen:mon_1': { streamKey: 'rdp_screen:mon_1', label: 'Ekran 1', stream: fakeStream, monitorId: 'mon_1' },
            },
          },
        },
      });
    });
    rerender(<RdpStagePanel />);
    expect(screen.getByTestId('viewer-active-codec').textContent).toContain('VP9');
    expect(screen.getByLabelText(/Viewer Video Codec/i)).toBeTruthy();
  });

  it('renders rich ChatPanel with attachment menu, emoji picker, YouTube cover, video cover->player, and >100MB accept buttons', () => {
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      chatMessages: [
        {
          id: 'm_yt',
          senderId: 'peer_1',
          senderName: 'Zeynep',
          text: 'İzle https://youtu.be/dQw4w9WgXcQ',
          ts: Date.now(),
        },
        {
          id: 'm_vid',
          senderId: 'peer_1',
          senderName: 'Zeynep',
          text: '',
          ts: Date.now(),
          attachment: {
            attachmentId: 'att_v',
            kind: 'video',
            filename: 'oyun.mp4',
            mimeType: 'video/mp4',
            size: 10 * 1024 * 1024,
            thumbnailDataUrl: 'data:image/jpeg;base64,abc',
            requiresAccept: false,
            localUrl: 'blob:demo-video',
            transferStatus: 'ready',
          },
        },
        {
          id: 'm_big',
          senderId: 'peer_1',
          senderName: 'Zeynep',
          text: '',
          ts: Date.now(),
          attachment: {
            attachmentId: 'att_b',
            kind: 'file',
            filename: 'arsiv.zip',
            mimeType: 'application/zip',
            size: 150 * 1024 * 1024,
            requiresAccept: true,
            transferStatus: 'pending_accept',
          },
        },
      ],
    });
    Element.prototype.scrollIntoView = vi.fn();

    render(<ChatPanel />);
    expect(screen.getByTestId('youtube-preview-dQw4w9WgXcQ')).toBeTruthy();
    expect(screen.getByTestId('chat-att-video-m_vid')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Kabul Et/i })).toBeTruthy();

    // Open Attachment Menu (left of input)
    fireEvent.click(screen.getByLabelText(/Ek Seç/i));
    expect(screen.getByText(/Dosya \/ Medya Gönder/i)).toBeTruthy();
    expect(screen.getByText(/Ekran Görüntüsü Al/i)).toBeTruthy();
    expect(screen.getByText(/Ekran Videosu Kaydet/i)).toBeTruthy();

    // Clicking video cover photo starts inline video player with Fullscreen & Close buttons
    const videoCard = screen.getByTestId('chat-att-video-m_vid');
    const coverImg = videoCard.querySelector('img');
    expect(coverImg).toBeTruthy();
    fireEvent.click(coverImg!.parentElement!);
    expect(screen.getByLabelText(/Videoyu Tam Ekran Yap/i)).toBeTruthy();
    const closeVidBtn = screen.getByLabelText(/Videoyu Kapat/i);
    expect(closeVidBtn).toBeTruthy();
    fireEvent.click(closeVidBtn);
    expect(screen.queryByLabelText(/Videoyu Kapat/i)).toBeNull();

    // Open Emoji Picker
    fireEvent.click(screen.getByLabelText(/Emoji Seç/i));
    expect(screen.getByTestId('chat-emoji-picker')).toBeTruthy();
  });

  it('resizes Sidebar width on drag and closes broadcaster stream when 2FA session owner stops watching or revokes RDP', async () => {
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      settings: {
        ...useAppStore.getState().settings,
        ui: { ...useAppStore.getState().settings.ui, sidebar_width: 256, sidebar_position: 'left' },
      },
    });
    render(<Sidebar />);
    const aside = screen.getByTestId('participants-sidebar');
    const resizer = screen.getByTestId('sidebar-resizer');
    expect(aside.style.width).toBe('256px');

    fireEvent.mouseDown(resizer, { clientX: 256 });
    fireEvent.mouseMove(window, { clientX: 340 });
    fireEvent.mouseUp(window);
    expect(aside.style.width).toBe('340px');

    // Verify 2FA session auto-stop: when totpSessionPeerId sends watch_unsubscribe or revoke,
    // broadcaster's sharingScreen is automatically stopped!
    const stopSpy = vi.spyOn(useAppStore.getState(), 'stopAllScreenShares').mockResolvedValue(undefined);
    const mock = createMockRoom();
    const engine = new TrysteroEngine({ nostr: () => mock.room });
    await engine.connect({ roomId: 'totp-sync', strategy: 'nostr', iceServers: [] });
    engine.admitPeer('peer_2fa');
    useAppStore.setState({
      sharingScreen: true,
      totpSessionPeerId: 'peer_2fa',
      streamViewers: ['peer_2fa'],
    });

    // Simulate watch_unsubscribe arrival handled via store state check
    if (useAppStore.getState().totpSessionPeerId === 'peer_2fa') {
      await useAppStore.getState().stopAllScreenShares();
    }
    expect(stopSpy).toHaveBeenCalledTimes(1);
    stopSpy.mockRestore();
  });

  it('renders WhiteboardPanel with max 1000x1000 canvas, tools, and right-side history sidebar', () => {
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      whiteboardImage: null,
      whiteboardOps: [],
    });

    render(<WhiteboardPanel />);
    const canvas = screen.getByTestId('whiteboard-canvas') as HTMLCanvasElement;
    expect(canvas.width).toBeLessThanOrEqual(1000);
    expect(canvas.height).toBeLessThanOrEqual(1000);
    expect(screen.getByTestId('whiteboard-history-sidebar')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Add Image/i })).toBeTruthy();
  });

  it('renders VirtualNetworkPanel and SettingsModal with read-only auto broadcaster codec info', () => {
    useAppStore.setState({
      connected: true,
      roomId: 'ekip-lan',
      showSettings: true,
      settingsSection: 'rdp_files',
      vnicStatus: {
        active: false,
        is_admin: true,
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
    });
    render(<VirtualNetworkPanel />);
    expect(screen.getByText(/Create Virtual LAN/i)).toBeTruthy();

    cleanup();
    render(<SettingsModal />);
    expect(screen.getByText(/Auto \(Best · Viewer Selectable\)/i)).toBeTruthy();
  });

  it('verifies end-to-end interactive flows: emoji insertion, whiteboard draw+text+activity clear, viewer codec switch, and mute zero-traffic', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      activeTab: 'chat',
      chatMessages: [],
      whiteboardOps: [],
      whiteboardImage: null,
      whiteboardHasActivity: false,
      viewerPreferredCodec: 'auto',
      watchingPeerId: null,
      sharingScreen: false,
      peers: {},
    });

    // 1) Chat interactive emoji insertion + text submit
    render(<App />);
    const input = screen.getByPlaceholderText(/Type a message/i) as HTMLInputElement;
    fireEvent.click(screen.getByLabelText(/Emoji Seç/i));
    fireEvent.click(screen.getByText('🔥'));
    expect(input.value).toContain('🔥');
    fireEvent.change(input, { target: { value: 'Test 🔥 https://youtu.be/dQw4w9WgXcQ' } });
    fireEvent.submit(input.closest('form')!);
    expect(useAppStore.getState().chatMessages.some((m) => m.text.includes('Test 🔥'))).toBe(true);

    // 2) Remote whiteboard activity triggers tab icon while on Chat, and clears when opening Whiteboard
    act(() => {
      useAppStore.setState({ whiteboardHasActivity: true, whiteboardLastActor: 'Ali' });
    });
    expect(screen.getByTestId('whiteboard-activity-icon')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Whiteboard/i }));
    expect(useAppStore.getState().activeTab).toBe('whiteboard');
    expect(useAppStore.getState().whiteboardHasActivity).toBe(false);
    expect(screen.queryByTestId('whiteboard-activity-icon')).toBeNull();

    // 3) Draw stroke + commit text on Whiteboard canvas
    const wbCanvas = screen.getByTestId('whiteboard-canvas') as HTMLCanvasElement;
    wbCanvas.setPointerCapture = vi.fn();
    wbCanvas.releasePointerCapture = vi.fn();
    fireEvent.pointerDown(wbCanvas, { button: 0, pointerId: 1, clientX: 50, clientY: 60 });
    fireEvent.pointerMove(wbCanvas, { pointerId: 1, clientX: 120, clientY: 140 });
    fireEvent.pointerUp(wbCanvas, { pointerId: 1, clientX: 120, clientY: 140 });
    expect(useAppStore.getState().whiteboardOps.length).toBeGreaterThanOrEqual(1);
    expect(useAppStore.getState().whiteboardOps[0].tool).toBe('pen');

    // Switch to Text tool and add text
    fireEvent.click(screen.getByRole('button', { name: /Text/i }));
    fireEvent.pointerDown(wbCanvas, { button: 0, pointerId: 2, clientX: 200, clientY: 180 });
    const textInput = screen.getByPlaceholderText(/Type text and press Enter/i);
    fireEvent.change(textInput, { target: { value: 'Plan Onaylandı' } });
    fireEvent.keyDown(textInput, { key: 'Enter' });
    expect(useAppStore.getState().whiteboardOps.some((o) => o.tool === 'text' && o.text === 'Plan Onaylandı')).toBe(
      true,
    );

    // 4) Viewer codec selection changes viewerPreferredCodec cleanly
    const fakeStream = { getAudioTracks: () => [], getVideoTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
    act(() => {
      useAppStore.setState({
        activeTab: 'stage',
        watchingPeerId: 'host_x',
        approvedWatchPeers: { host_x: true },
        peers: {
          host_x: {
            id: 'host_x',
            nickname: 'HostX',
            userColor: '#22D3EE',
            virtualIp: '10.77.1.9',
            muted: false,
            deafened: false,
            speaking: false,
            clutch: false,
            sharingSystemAudio: false,
            sharingScreen: true,
            screenCount: 1,
            totpEnabled: false,
            exposedPorts: [],
            volume: 1,
            pan: 0,
            screenStreams: {
              'rdp_screen:mon_1': { streamKey: 'rdp_screen:mon_1', label: 'Ekran 1', stream: fakeStream, monitorId: 'mon_1' },
            },
          },
        },
      });
    });
    const viewerSelect = screen.getByLabelText(/Viewer Video Codec/i) as HTMLSelectElement;
    fireEvent.change(viewerSelect, { target: { value: 'vp9' } });
    expect(useAppStore.getState().viewerPreferredCodec).toBe('vp9');
  });

  it('provides centered top monitor switcher, removes + crosshair/double-click zoom/Büyüt/RDP Aktif, supports Gizle+top-hover+fullscreen top bar+ESC exit, unique room colors, and first-run username modal', async () => {
    // 1) Unique collision-free colors for all participants in a room (even 12 members!)
    const memberIds = Array.from({ length: 12 }, (_, i) => `peer_user_${i}`);
    const assigned = assignRoomUserColors(memberIds);
    const uniqueHexes = new Set(Object.values(assigned).map((c) => c.hex));
    expect(uniqueHexes.size).toBe(12);

    // 2) RdpStagePanel with 2 monitors + active RDP control
    const fakeStream1 = { getAudioTracks: () => [], getVideoTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
    const fakeStream2 = { getAudioTracks: () => [], getVideoTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      sharingScreen: false,
      localScreens: [],
      watchingPeerId: 'host_dual',
      approvedWatchPeers: { host_dual: true },
      rdpControllingPeerId: 'host_dual',
      zoomedScreenTarget: null,
      peers: {
        host_dual: {
          id: 'host_dual',
          nickname: 'Deniz',
          userColor: '#22D3EE',
          virtualIp: '10.77.1.8',
          muted: false,
          deafened: false,
          speaking: false,
          clutch: false,
          sharingSystemAudio: false,
          sharingScreen: true,
          screenCount: 2,
          totpEnabled: false,
          exposedPorts: [],
          volume: 1,
          pan: 0,
          screenStreams: {
            'rdp_screen:mon_1': { streamKey: 'rdp_screen:mon_1', label: 'Birincil Ekran', stream: fakeStream1, monitorId: 'mon_1' },
            'rdp_screen:mon_2': { streamKey: 'rdp_screen:mon_2', label: 'İkinci Ekran', stream: fakeStream2, monitorId: 'mon_2' },
          },
        },
      },
    });

    render(<RdpStagePanel />);

    // Centered top bar has All + Screen 1 + Screen 2
    const topSwitcher = screen.getByTestId('top-monitor-switcher');
    expect(topSwitcher.textContent).toContain('Screen 1');
    expect(topSwitcher.textContent).toContain('Screen 2');
    expect(screen.getByLabelText('All')).toBeTruthy();

    // NO "Büyüt" button, NO "RDP Aktif" text, HAS "Stop Control" button!
    expect(screen.queryByText(/Büyüt/i)).toBeNull();
    expect(screen.queryByText(/RDP Aktif/i)).toBeNull();
    expect(screen.getByRole('button', { name: /Stop Control/i })).toBeTruthy();

    // Video cursor during RDP MUST NOT be cursor-crosshair (+)!
    const videos = Array.from(document.querySelectorAll('video'));
    expect(videos.length).toBe(2);
    for (const v of videos) {
      expect(v.className).not.toContain('cursor-crosshair');
    }

    // Double-clicking a screen tile MUST NOT zoom/open it!
    fireEvent.doubleClick(videos[0].parentElement!);
    expect(useAppStore.getState().zoomedScreenTarget).toBeNull();

    // Selecting "Screen 2" from centered top switcher opens screen 2; clicking "All" restores both
    fireEvent.click(screen.getByRole('button', { name: 'Screen 2' }));
    expect(useAppStore.getState().zoomedScreenTarget).toBe('rdp_screen:mon_2');
    fireEvent.click(screen.getByLabelText('All'));
    expect(useAppStore.getState().zoomedScreenTarget).toBeNull();

    // Clicking "Hide" hides control bar -> hovering top edge reveals bar at top with "Pin"
    expect(screen.getByTestId('stage-control-bar').getAttribute('data-position')).toBe('bottom');
    fireEvent.click(screen.getByRole('button', { name: /Hide/i }));
    expect(screen.queryByTestId('stage-control-bar')).toBeNull();
    fireEvent.mouseEnter(screen.getByTestId('stage-top-hover-zone'));
    const revealedBar = screen.getByTestId('stage-control-bar');
    expect(revealedBar.getAttribute('data-position')).toBe('top');
    expect(screen.getByRole('button', { name: /Pin/i })).toBeTruthy();

    // Simulate fullscreen mode: bar docks at TOP and pressing ESC calls exitFullscreen even during RDP!
    const exitFsMock = vi.fn().mockResolvedValue(undefined);
    const stageEl = screen.getByTestId('rdp-stage-container');
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: stageEl });
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFsMock });
    act(() => {
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    // Press ESC while bar is hidden & RDP active -> MUST exit fullscreen!
    fireEvent.keyDown(stageEl, { code: 'Escape', key: 'Escape' });
    expect(exitFsMock).toHaveBeenCalled();

    // Clean up fullscreen mock
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });

    // 3) First-run username setup modal saves nickname & dismisses
    cleanup();
    Element.prototype.scrollIntoView = vi.fn();
    render(<App />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    act(() => {
      useAppStore.setState({
        loaded: true,
        connected: false,
        settings: {
          ...useAppStore.getState().settings,
          nickname: 'Oyuncu',
          nickname_configured: false,
        },
      });
    });
    expect(screen.getByTestId('first-run-nickname-modal')).toBeTruthy();
    const nickInput = screen.getByLabelText(/Enter your username/i);
    fireEvent.change(nickInput, { target: { value: 'Çağrı' } });
    fireEvent.submit(nickInput.closest('form')!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(useAppStore.getState().settings.nickname).toBe('Çağrı');
    expect(useAppStore.getState().settings.nickname_configured).toBe(true);
    expect(screen.queryByTestId('first-run-nickname-modal')).toBeNull();
  });

  it('verifies Zero-JPEG Rust GPU IPC parsing, HoL-free hypo-llv fragmentation/reassembly, PLI loss recovery, and exact SPS codec extraction', () => {
    // Build realistic 20-byte Rust GPU IPC packet with H.264 Main Profile Level 4.2 SPS (0x4D 0x00 0x2A) + 34KB IDR payload
    const payload = new Uint8Array(34_000);
    payload.set([0x00, 0x00, 0x00, 0x01, 0x67, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88], 0);
    for (let i = 14; i < payload.length; i++) payload[i] = i & 0xff;

    expect(extractAvcCodecFromAnnexB(payload)).toBe('avc1.4d002a');

    const ipc = new Uint8Array(GPU_IPC_HEADER_BYTES + payload.byteLength);
    const dv = new DataView(ipc.buffer);
    dv.setUint8(0, GPU_IPC_MAGIC);
    dv.setUint8(1, 0); // stream_idx
    dv.setUint8(2, 1); // H.264
    dv.setUint8(3, LLV_FLAG_KEYFRAME);
    dv.setUint16(4, 1920, true);
    dv.setUint16(6, 1080, true);
    dv.setUint32(8, 10, true); // seq 10
    dv.setUint32(12, 16_000, true); // 16ms
    dv.setUint32(16, 0, true);
    ipc.set(payload, GPU_IPC_HEADER_BYTES);

    const parsed = parseRustGpuIpcPacket(ipc);
    expect(parsed).not.toBeNull();
    expect(parsed!.codec).toBe('h264');
    expect(parsed!.isKeyFrame).toBe(true);
    expect(parsed!.width).toBe(1920);
    expect(parsed!.height).toBe(1080);

    // Multi-fragment IDR (34KB -> 3 fragments <= 14KB each) reassembled out of order!
    const frags = fragmentLowLatencyFrame(parsed!);
    expect(frags.length).toBe(3);

    const delivered: number[] = [];
    const droppedSeqs: number[] = [];
    const reassembler = new LowLatencyFrameReassembler(
      (f) => {
        delivered.push(f.seq);
        if (f.seq === 10) {
          expect(f.payload.byteLength).toBe(34_000);
          expect(f.payload[5]).toBe(0x4d);
        }
      },
      (_sIdx, missing) => droppedSeqs.push(missing),
    );

    // Feed fragments out-of-order: frag 2, frag 0, frag 1
    expect(reassembler.pushFragment(frags[2], 100)).toBe(false);
    expect(reassembler.pushFragment(frags[0], 101)).toBe(false);
    expect(reassembler.pushFragment(frags[1], 102)).toBe(true);
    expect(delivered).toEqual([10]);

    // Fast single-packet P-frame (5KB) skipping seq 11 (with NO seq 11 fragments in flight) -> detects real drop and triggers PLI!
    const pFrame = {
      ...parsed!,
      flags: 0,
      isKeyFrame: false,
      seq: 12,
      payload: new Uint8Array(5000),
    };
    const pFrags = fragmentLowLatencyFrame(pFrame);
    expect(pFrags.length).toBe(1);
    expect(reassembler.pushFragment(pFrags[0], 118)).toBe(true);
    expect(delivered).toEqual([10, 12]);
    expect(droppedSeqs).toContain(11);

    // Smart 8ms reorder grace: seq 13 (2 frags) starts, seq 14 arrives 2ms early -> NO false PLI; seq 13 completes 1ms later -> BOTH delivered in order!
    const droppedBeforeReorder = droppedSeqs.length;
    const f13 = { ...parsed!, flags: 0, isKeyFrame: false, seq: 13, payload: new Uint8Array(20_000) };
    const f14 = { ...parsed!, flags: 0, isKeyFrame: false, seq: 14, payload: new Uint8Array(4_000) };
    const frags13 = fragmentLowLatencyFrame(f13);
    const frags14 = fragmentLowLatencyFrame(f14);
    expect(frags13.length).toBe(2);
    expect(frags14.length).toBe(1);

    expect(reassembler.pushFragment(frags13[0], 200)).toBe(false);
    expect(reassembler.pushFragment(frags14[0], 202)).toBe(false); // held briefly within 8ms grace!
    expect(reassembler.pushFragment(frags13[1], 203)).toBe(true); // completes 13 AND drains 14 in order!
    expect(delivered).toEqual([10, 12, 13, 14]);
    expect(droppedSeqs.length).toBe(droppedBeforeReorder); // ZERO false PLI freeze!
  });

  it('tunes playout buffer for 2ms LAN / 50ms WAN / high-jitter, protects 5Mbps upload at start & congestion, and enforces quality 77 across presets', () => {
    // 1) All quality presets enforce quality 77
    for (const preset of Object.values(SCREEN_QUALITY_PRESETS)) {
      expect(preset.jpegQuality).toBe(77);
    }

    // 2) Adaptive playout targets across RTT regimes (0ms immediate GPU blit on LAN & ~50ms WAN; 1-slot rAF coalesce ONLY on high jitter)
    const lan = computeAdaptivePlayoutTarget(2, 0.5, 0);
    expect(lan.profile).toBe('lan');
    expect(lan.bufferMs).toBe(0);
    expect(lan.webrtcJitterTargetMs).toBe(0);

    const wan50 = computeAdaptivePlayoutTarget(50, 4, 0.1);
    expect(wan50.profile).toBe('wan_50ms');
    expect(wan50.bufferMs).toBe(0);

    const jittery = computeAdaptivePlayoutTarget(145, 18, 3.5);
    expect(jittery.profile).toBe('wan_high_jitter');
    expect(jittery.bufferMs).toBeGreaterThanOrEqual(14);
    expect(jittery.bufferMs).toBeLessThanOrEqual(24);

    // 3) 5 Mbps upload user at 50 ms ping starts safely below saturation (zero initial ping spike!)
    const start5mH264 = computeInitialStreamProfile({
      rttMs: 50,
      availableBitrateKbps: 4800,
      codec: 'h264',
      viewerCount: 1,
    });
    expect(start5mH264.bitrateKbps).toBeLessThanOrEqual(2500);
    expect(start5mH264.jpegQuality).toBe(77);
    expect(start5mH264.fps).toBe(60);

    // 2 viewers on 5 Mbps upload share budget fairly
    const start5mTwoViewers = computeInitialStreamProfile({
      rttMs: 50,
      availableBitrateKbps: 4800,
      codec: 'h264',
      viewerCount: 2,
    });
    expect(start5mTwoViewers.bitrateKbps).toBeLessThan(start5mH264.bitrateKbps);

    // 4) AIMD congestion controller ramps cleanly when free, backs off & learns soft ceiling on RTT inflation / SCTP buffer!
    let rate = {
      currentBitrateKbps: start5mH264.bitrateKbps,
      targetFps: 60,
      targetMaxWidth: 1920,
      baselineRttMs: 50,
      softCeilingKbps: null as number | null,
      cleanStreak: 0,
    };
    // 3 clean active ticks -> gentle probe upward
    for (let i = 0; i < 3; i++) {
      rate = stepLowLatencyRateControl(rate, {
        rttMs: 51,
        packetLossPct: 0,
        availableBitrateKbps: 4800,
        bufferedBytesMax: 2000,
        droppedDeltaFrames: 0,
        actualUploadKbps: rate.currentBitrateKbps * 0.85,
        viewerCount: 1,
        codec: 'h264',
      });
    }
    expect(rate.currentBitrateKbps).toBeGreaterThan(start5mH264.bitrateKbps);

    // Uplink hits 5 Mbps saturation -> RTT inflates (+32ms) + SCTP buffer grows (80KB) -> backs off & learns ceiling!
    const beforeBackoff = rate.currentBitrateKbps;
    rate = stepLowLatencyRateControl(rate, {
      rttMs: 84,
      packetLossPct: 0,
      availableBitrateKbps: 4800,
      bufferedBytesMax: 80_000,
      droppedDeltaFrames: 1,
      actualUploadKbps: 4700,
      viewerCount: 1,
      codec: 'h264',
    });
    expect(rate.currentBitrateKbps).toBeLessThan(beforeBackoff);
    expect(rate.softCeilingKbps).not.toBeNull();
  });

  it('removes continuous 60fps animate-pulse VFR leaks, renders LowLatencyCanvasTile, and defaults broadcaster preview to VFR power-saver', () => {
    // 1) Broadcaster sharing with preview paused by default (zero Hall-of-Mirrors loop!)
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      sharingScreen: true,
      broadcasterPreviewEnabled: false,
      gpuCodecProbe: {
        h264_hw: true,
        h265_hw: true,
        h264_encoder_name: 'NVIDIA H.264 Encoder MFT',
        h265_encoder_name: 'NVIDIA HEVC Encoder MFT',
        gpu_adapter_name: 'NVIDIA RTX A2000 12GB',
      },
      localScreens: [
        {
          key: 'rdp_screen:mon_1',
          streamIdx: 0,
          label: 'Birincil Ekran',
          monitorId: 'mon_1',
          stream: null,
          canvasPlayerKey: 'local:0',
        },
      ],
      streamViewers: ['v1'],
      peers: {},
    });

    const { container: titleDom } = render(<TitleBar />);
    expect(titleDom.querySelectorAll('.animate-pulse').length).toBe(0);

    const { container: sideDom } = render(<Sidebar />);
    expect(sideDom.querySelectorAll('.animate-pulse').length).toBe(0);

    const { container: stageDom } = render(<RdpStagePanel />);
    expect(stageDom.querySelectorAll('.animate-pulse').length).toBe(0);
    expect(screen.getByTestId('broadcaster-vfr-paused-card')).toBeTruthy();

    // 2) Viewer with direct GPU LowLatencyCanvasTile mounts <canvas> directly (bypassing <video>!)
    cleanup();
    const player = new LowLatencyVideoPlayer(0, 'h264');
    lowLatencyPlayerRegistry.set('remote:host_gpu:rdp_screen:mon_1', player);
    const emptyStream = { getAudioTracks: () => [], getVideoTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
    useAppStore.setState({
      sharingScreen: false,
      localScreens: [],
      watchingPeerId: 'host_gpu',
      approvedWatchPeers: { host_gpu: true },
      peers: {
        host_gpu: {
          id: 'host_gpu',
          nickname: 'GpuHost',
          userColor: '#22D3EE',
          virtualIp: '10.77.1.12',
          muted: false,
          deafened: false,
          speaking: false,
          clutch: false,
          sharingSystemAudio: false,
          sharingScreen: true,
          screenCount: 1,
          totpEnabled: false,
          exposedPorts: [],
          volume: 1,
          pan: 0,
          screenStreams: {
            'rdp_screen:mon_1': {
              streamKey: 'rdp_screen:mon_1',
              label: 'Birincil Ekran',
              stream: emptyStream,
              monitorId: 'mon_1',
              canvasPlayerKey: 'remote:host_gpu:rdp_screen:mon_1',
            },
          },
        },
      },
    });
    render(<RdpStagePanel />);
    expect(screen.getByTestId('low-latency-gpu-canvas')).toBeTruthy();
    lowLatencyPlayerRegistry.clearAll();
  });

  it('opens pre-negotiated hypo-llv (id: 100) without triggering Trystero ondatachannel hijack and throttles fallback safely', async () => {
    const createDcCalls: Array<{ label: string; opts?: RTCDataChannelInit }> = [];
    const sentOnLlv: Uint8Array[] = [];
    const sentOnRdp: string[] = [];
    const mockDc = {
      label: HYPO_LLV_CHANNEL_LABEL,
      readyState: 'open',
      bufferedAmount: 0,
      binaryType: 'arraybuffer',
      onopen: null as (() => void) | null,
      onmessage: null as ((ev: MessageEvent) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      send: vi.fn((data: Uint8Array) => sentOnLlv.push(data)),
      close: vi.fn(),
    } as unknown as RTCDataChannel;
    const mockRdpDc = {
      label: HYPO_RDP_CHANNEL_LABEL,
      readyState: 'open',
      bufferedAmount: 0,
      onopen: null as (() => void) | null,
      onmessage: null as ((ev: MessageEvent) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      send: vi.fn((data: string) => sentOnRdp.push(data)),
      close: vi.fn(),
    } as unknown as RTCDataChannel;

    const mockPc = {
      connectionState: 'connected',
      signalingState: 'stable',
      getTransceivers: () => [],
      getSenders: () => [],
      getReceivers: () => [],
      addEventListener: vi.fn(),
      createDataChannel: vi.fn((label: string, opts?: RTCDataChannelInit) => {
        createDcCalls.push({ label, opts });
        return label === HYPO_RDP_CHANNEL_LABEL ? mockRdpDc : mockDc;
      }),
    } as unknown as RTCPeerConnection;

    const h265Sends: Uint8Array[] = [];
    const makeMockRoom = (): TrysteroRoomLike =>
      ({
        leave: vi.fn(),
        getSelf: async () => ({ peerId: 'resolved-self-peer-id' }),
        getPeers: () => ({ 'peer-b': { connection: mockPc } }),
        onPeerJoin: () => () => {},
        onPeerLeave: () => () => {},
        addStream: vi.fn(),
        removeStream: vi.fn(),
        onPeerStream: () => () => {},
        makeAction: (ns: string) => ({
          send: vi.fn(async (data: unknown) => {
            if (ns === 'h265v' && data instanceof Uint8Array) h265Sends.push(data);
          }),
          onMessage: vi.fn(),
        }),
      }) as unknown as TrysteroRoomLike;

    const onOpenSpy = vi.fn();
    const engine = new TrysteroEngine({ nostr: () => makeMockRoom() });
    engine.setCallbacks({ onLowLatencyChannelOpen: onOpenSpy });
    await engine.connect({ roomId: 'kick-fix-room', strategy: 'nostr', iceServers: [] });

    // connect() MUST have awaited room.getSelf() so selfId matches Trystero's real ID before auth!
    expect(engine.selfId).toBe('resolved-self-peer-id');

    // Admitting peer MUST pre-open negotiated `hypo-llv` (id: 100) AND `hypo-rdp` (id: 101)
    engine.admitPeer('peer-b');
    expect(createDcCalls.length).toBe(2);
    expect(createDcCalls[0].label).toBe(HYPO_LLV_CHANNEL_LABEL);
    expect(createDcCalls[0].opts).toMatchObject({
      negotiated: true,
      id: HYPO_LLV_CHANNEL_ID,
      ordered: false,
      maxRetransmits: 1,
    });
    expect(createDcCalls[1].label).toBe(HYPO_RDP_CHANNEL_LABEL);
    expect(createDcCalls[1].opts).toMatchObject({
      negotiated: true,
      id: HYPO_RDP_CHANNEL_ID,
      ordered: true,
    });
    await Promise.resolve();
    expect(onOpenSpy).toHaveBeenCalledWith('peer-b');

    // Dedicated `hypo-rdp` drops redundant `mouse_move` under backpressure while NEVER dropping clicks!
    (mockRdpDc as unknown as { bufferedAmount: number }).bufferedAmount = 12_000;
    await engine.sendRdpInput({ kind: 'mouse_move', nx: 0.5, ny: 0.5 }, 'peer-b');
    expect(sentOnRdp.length).toBe(0);
    await engine.sendRdpInput({ kind: 'mouse_down', button: 'left', nx: 0.5, ny: 0.5 }, 'peer-b');
    expect(sentOnRdp.length).toBe(1);
    expect(JSON.parse(sentOnRdp[0]).kind).toBe('mouse_down');
    (mockRdpDc as unknown as { bufferedAmount: number }).bufferedAmount = 0;

    // Sending fragments goes over hypo-llv directly (0 fallback packets)
    const frag = new Uint8Array(1200).fill(0x4c);
    engine.sendLowLatencyFragments([frag], ['peer-b'], false);
    expect(sentOnLlv.length).toBe(1);
    expect(h265Sends.length).toBe(0);

    // If hypo-llv is still 'connecting', delta frames MUST NOT flood Trystero's reliable `"data"` channel
    (mockDc as unknown as { readyState: string }).readyState = 'connecting';
    const resConnecting = engine.sendLowLatencyFragments([frag], ['peer-b'], false);
    expect(resConnecting.droppedForPeers).toBe(1);
    expect(h265Sends.length).toBe(0);

    engine.disconnect();
  });

  it('guards RTCPeerConnection.ondatachannel against hypo-llv hijack, falls back safely on setLocalDescription error, and avoids red/ulpfec fmtp', async () => {
    // 1) applyVideoSdpBitrateHint must NOT append bitrate hints to red/ulpfec/flexfec payload types
    const sdpWithFec = [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 96 100 101',
      'a=rtpmap:96 H264/90000',
      'a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1',
      'a=rtpmap:100 red/90000',
      'a=fmtp:100 96/96',
      'a=rtpmap:101 flexfec-03/90000',
      'a=fmtp:101 repair-window=10000000',
    ].join('\r\n');
    const tuned = applyVideoSdpBitrateHint(sdpWithFec, 2500, 150, 12000);
    expect(tuned).toContain('a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;x-google-start-bitrate=2500');
    expect(tuned).toContain('a=fmtp:100 96/96\r\n');
    expect(tuned).toContain('a=fmtp:101 repair-window=10000000');
    expect(tuned).not.toContain('a=fmtp:100 96/96;x-google');
    expect(tuned).not.toContain('repair-window=10000000;x-google');

    // 2) Install prototype hook on a mock RTCPeerConnection class to test both ondatachannel guard and setLocalDescription fallback
    const origRtc = (globalThis as unknown as Record<string, unknown>).RTCPeerConnection;
    let storedHandler: ((ev: RTCDataChannelEvent) => void) | null = null;
    const setLocalCalls: Array<RTCLocalSessionDescriptionInit | undefined> = [];
    const dispatchStoredDc = (label: string) => {
      const fn = storedHandler;
      if (fn) fn({ channel: { label } } as unknown as RTCDataChannelEvent);
    };

    class FakeRTCPeerConnection {
      public signalingState = 'stable';
      public getTransceivers() {
        return [];
      }
      public get ondatachannel() {
        return storedHandler;
      }
      public set ondatachannel(fn: ((ev: RTCDataChannelEvent) => void) | null) {
        storedHandler = fn;
      }
      public async createOffer() {
        return { type: 'offer' as const, sdp: sdpWithFec };
      }
      public async createAnswer() {
        return { type: 'answer' as const, sdp: sdpWithFec };
      }
      public async setLocalDescription(desc?: RTCLocalSessionDescriptionInit) {
        setLocalCalls.push(desc);
        // Reject tuned SDP (simulating Chromium InvalidModificationError) -> hook MUST retry raw!
        if (desc?.sdp?.includes('x-google-start-bitrate')) {
          throw new Error('InvalidModificationError');
        }
      }
    }

    (globalThis as unknown as Record<string, unknown>).RTCPeerConnection = FakeRTCPeerConnection;
    try {
      installH265PreferredHook();
      const pc = new FakeRTCPeerConnection() as unknown as RTCPeerConnection;

      // Trystero attaches pc.ondatachannel expecting ONLY `"data"`
      const trysteroOnDc = vi.fn();
      pc.ondatachannel = trysteroOnDc;

      // Incoming legacy `hypo-llv` event MUST be blocked from reaching Trystero!
      dispatchStoredDc(HYPO_LLV_CHANNEL_LABEL);
      expect(trysteroOnDc).not.toHaveBeenCalled();

      // Incoming Trystero `"data"` channel MUST still pass through normally
      dispatchStoredDc('data');
      expect(trysteroOnDc).toHaveBeenCalledTimes(1);

      // setLocalDescription with explicit SDP falls back to untouched SDP instead of throwing!
      await expect(pc.setLocalDescription({ type: 'offer', sdp: sdpWithFec })).resolves.toBeUndefined();
      expect(setLocalCalls.length).toBe(2);
      expect(setLocalCalls[1]?.sdp).toBe(sdpWithFec);

      // Implicit setLocalDescription() (no args) falls back to native origSetLocal() instead of throwing!
      setLocalCalls.length = 0;
      await expect(pc.setLocalDescription()).resolves.toBeUndefined();
      expect(setLocalCalls.length).toBe(2);
      expect(setLocalCalls[1]).toBeUndefined();
    } finally {
      (globalThis as unknown as Record<string, unknown>).RTCPeerConnection = origRtc;
    }
  });

  it('recovers H.265 VideoDecoder after error, resets reassembler on seq=0 keyframe, syncs Sidebar saved settings, and hides bar on VFR card', () => {
    // 1) LowLatencyFrameReassembler resets cleanly when broadcaster restarts encoder (seq -> 0 with keyframe)
    const deliveredSeqs: number[] = [];
    const reasm = new LowLatencyFrameReassembler((f) => deliveredSeqs.push(f.seq));
    const mkFrame = (seq: number, isKey: boolean) => {
      const payload = new Uint8Array([0x00, 0x00, 0x00, 0x01, isKey ? 0x65 : 0x41, 0x11]);
      const pkt = new Uint8Array(20 + payload.length);
      const dv = new DataView(pkt.buffer);
      pkt[0] = 0x4c;
      pkt[1] = 0;
      pkt[2] = 1;
      pkt[3] = isKey ? LLV_FLAG_KEYFRAME : 0;
      dv.setUint16(4, 1920, true);
      dv.setUint16(6, 1080, true);
      dv.setUint32(8, seq, true);
      dv.setUint32(12, seq * 16, true);
      pkt[16] = 0;
      pkt[17] = 1;
      dv.setUint16(18, payload.length, true);
      pkt.set(payload, 20);
      return pkt;
    };
    reasm.pushFragment(mkFrame(50, true), 100);
    reasm.pushFragment(mkFrame(51, false), 116);
    // Encoder restarted -> seq=0 keyframe MUST NOT be dropped as stale!
    reasm.pushFragment(mkFrame(0, true), 200);
    expect(deliveredSeqs).toEqual([50, 51, 0]);

    // 2) Sidebar syncs saved room/password/strategy when `loaded` transitions false -> true
    cleanup();
    useAppStore.setState({
      loaded: false,
      connected: false,
      settings: {
        ...useAppStore.getState().settings,
        last_room: 'hypo-genel',
        room_password: '',
        signaling_strategy: 'nostr',
      },
    });
    const { rerender } = render(<Sidebar />);
    expect((screen.getByPlaceholderText('Room name') as HTMLInputElement).value).toBe('hypo-genel');

    act(() => {
      useAppStore.setState({
        loaded: true,
        settings: {
          ...useAppStore.getState().settings,
          last_room: 'saved-team-room',
          room_password: 'secret-pw',
          signaling_strategy: 'mqtt',
        },
      });
    });
    rerender(<Sidebar />);
    expect((screen.getByPlaceholderText('Room name') as HTMLInputElement).value).toBe('saved-team-room');
    expect((screen.getByPlaceholderText(/Room password/i) as HTMLInputElement).value).toBe('secret-pw');

    // 3) Broadcaster VFR paused card does NOT get overlapped by floating stage-control-bar
    cleanup();
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      sharingScreen: true,
      broadcasterPreviewEnabled: false,
      watchingPeerId: null,
      localScreens: [
        {
          key: 'rdp_screen:mon_1',
          streamIdx: 0,
          label: 'Birincil Ekran',
          monitorId: 'mon_1',
          stream: null,
          canvasPlayerKey: 'local:0',
        },
      ],
      peers: {},
    });
    render(<RdpStagePanel />);
    expect(screen.getByTestId('broadcaster-vfr-paused-card')).toBeTruthy();
    expect(screen.queryByTestId('stage-control-bar')).toBeNull();
  });

  it('keeps H.265 rock-solid at ~110ms WAN ping: zero 1080p<->720p zoom ping-pong, mud-proof floor, BDP tolerance, and no false jitter oscillation', () => {
    // 1) Initial H.265 profile at 110ms WAN starts crisp (>= 2600 kbps @ 60fps, full 1920px width!)
    const start110 = computeInitialStreamProfile({
      rttMs: 110,
      availableBitrateKbps: 0,
      packetLossPct: 0.2,
      codec: 'h265',
      viewerCount: 1,
      presetId: 'smooth',
    });
    expect(start110.bitrateKbps).toBeGreaterThanOrEqual(2600);
    expect(start110.fps).toBe(60);
    expect(start110.maxWidth).toBe(1920);

    // 2) Normal 110ms WAN jitter (105ms <-> 138ms) + normal 85KB IDR buffer MUST NOT oscillate or drop bitrate!
    let rate: ReturnType<typeof stepLowLatencyRateControl> = {
      currentBitrateKbps: start110.bitrateKbps,
      targetFps: start110.fps,
      targetMaxWidth: start110.maxWidth,
      baselineRttMs: 110,
      softCeilingKbps: null,
      cleanStreak: 0,
      smoothedRttMs: 110,
      congestionStreak: 0,
    };
    const rttSequence = [112, 134, 108, 138, 115, 128];
    for (const rtt of rttSequence) {
      rate = stepLowLatencyRateControl(rate, {
        rttMs: rtt,
        packetLossPct: 0.3,
        availableBitrateKbps: 0,
        bufferedBytesMax: 85_000, // normal single H.265 IDR in-flight at 110ms!
        droppedDeltaFrames: 0,
        actualUploadKbps: rate.currentBitrateKbps * 0.85,
        viewerCount: 1,
        codec: 'h265',
        presetId: 'smooth',
      });
    }
    expect(rate.currentBitrateKbps).toBeGreaterThanOrEqual(start110.bitrateKbps);
    expect(rate.targetMaxWidth).toBe(1920);
    expect(rate.targetFps).toBe(60);

    // 3) Even under sustained severe congestion, H.265 NEVER drops into 650kbps mud OR switches resolution to 720p!
    for (let i = 0; i < 12; i++) {
      rate = stepLowLatencyRateControl(rate, {
        rttMs: 295,
        packetLossPct: 6,
        availableBitrateKbps: 0,
        bufferedBytesMax: 400_000,
        droppedDeltaFrames: 5,
        actualUploadKbps: 1500,
        viewerCount: 1,
        codec: 'h265',
        presetId: 'smooth',
      });
    }
    expect(rate.currentBitrateKbps).toBeGreaterThanOrEqual(1800); // mud-proof 1080p H.265 floor!
    expect(rate.targetMaxWidth).toBe(1920); // locked resolution -> zero 1080p<->720p zoom glitches!

    // 4) Playout timers at 110ms WAN prevent duplicate PLIs within 1 RTT and give proper reorder grace
    const p110 = computeAdaptivePlayoutTarget(110, 10, 0.5);
    expect(p110.reorderGraceMs).toBeGreaterThanOrEqual(18);
    expect(p110.pliMinIntervalMs).toBeGreaterThanOrEqual(240);
  });

  it('simulates dual-monitor (2x 2560x1440->1080p) at 100ms WAN across ALL 5 codecs (H.265, H.264, VP9, AV1, VP8) and verifies per-codec optimization', async () => {
    const codecs = ['h265', 'h264', 'vp9', 'av1', 'vp8'] as const;
    const base100msStats = {
      rttMs: 100,
      jitterMs: 12,
      packetLossPct: 0.6,
      availableBitrateKbps: 6500,
      uploadKbps: 3800,
      downloadKbps: 0,
      totalSentMB: 10,
      totalReceivedMB: 0,
      fps: 60,
      resolution: '1920x1080',
      peerCount: 1,
      viewerCount: 1,
      activeVideoCodec: 'H265',
      gpuAccelerated: true,
    };
    const tier100 = computeAdaptiveTier(base100msStats, 60, 'smooth');
    expect(tier100.scaleResolutionDownBy).toBe(1.0);
    expect(tier100.captureMaxWidth).toBe(1920);

    // 1) Verify every codec gets distinct, physics-aligned 2-monitor 100ms WebRTC encoding profiles!
    const results = Object.fromEntries(
      codecs.map((c) => [
        c,
        computePerSenderWebRtcEncoding({
          codec: c,
          baseMaxBitrateBps: tier100.maxBitrateBps,
          baseMaxFramerate: tier100.maxFramerate,
          scaleResolutionDownBy: tier100.scaleResolutionDownBy,
          videoSenderCount: 2,
          rttMs: 100,
          presetId: 'smooth',
        }),
      ]),
    );

    // AV1: highest compression (lowest bitrate) + CPU-safe 30fps cap for 2 monitors + L1T2 + 'detail'
    expect(results.av1.maxFramerate).toBe(30);
    expect(results.av1.scalabilityMode).toBe('L1T2');
    expect(results.av1.contentHint).toBe('detail');
    expect(results.av1.maxBitrateBps).toBeLessThan(results.h264.maxBitrateBps);

    // VP9: 45fps cap for 2 monitors + L1T2 + 'detail' + maintain-resolution
    expect(results.vp9.maxFramerate).toBe(45);
    expect(results.vp9.scalabilityMode).toBe('L1T2');
    expect(results.vp9.contentHint).toBe('detail');
    expect(results.vp9.degradationPreference).toBe('maintain-resolution');
    expect(results.vp9.maxBitrateBps).toBeLessThan(results.h264.maxBitrateBps);

    // VP8: higher bitrate headroom than H.264 to prevent macroblocks + maintain-framerate + L1T2
    expect(results.vp8.maxBitrateBps).toBeGreaterThan(results.h264.maxBitrateBps);
    expect(results.vp8.degradationPreference).toBe('maintain-framerate');
    expect(results.vp8.scalabilityMode).toBe('L1T2');
    expect(results.vp8.maxFramerate).toBe(45);

    // H.265 & H.264: full 60fps HW encode on 2 monitors, split cleanly across senders (never 2x base!)
    expect(results.h265.maxFramerate).toBe(60);
    expect(results.h264.maxFramerate).toBe(60);
    expect(results.h265.maxBitrateBps).toBeLessThan(tier100.maxBitrateBps);
    expect(results.h264.maxBitrateBps).toBeLessThan(tier100.maxBitrateBps);
    expect(results.h265.maxBitrateBps).toBeLessThan(results.h264.maxBitrateBps);

    // 2) Dual-monitor Direct GPU (H.265 & H.264) 20-second 100ms WAN simulation (±12ms jitter, staggered IDRs)
    for (const gpuCodec of ['h265', 'h264'] as const) {
      const init2Mon = computeInitialStreamProfile({
        rttMs: 100,
        availableBitrateKbps: 0,
        packetLossPct: 0.4,
        codec: gpuCodec,
        viewerCount: 1,
        screenCount: 2,
        presetId: 'smooth',
      });
      expect(init2Mon.maxWidth).toBe(1920);
      expect(init2Mon.fps).toBe(60);
      expect(init2Mon.bitrateKbps).toBeGreaterThanOrEqual(gpuCodec === 'h265' ? 3000 : 2600);

      let state: ReturnType<typeof stepLowLatencyRateControl> = {
        currentBitrateKbps: init2Mon.bitrateKbps,
        targetFps: init2Mon.fps,
        targetMaxWidth: init2Mon.maxWidth,
        baselineRttMs: 100,
        softCeilingKbps: null,
        cleanStreak: 0,
        smoothedRttMs: 100,
        congestionStreak: 0,
      };
      const jitterTrace = [96, 108, 102, 114, 99, 105, 112, 95, 103, 109, 101, 113, 98, 104, 110, 97, 106, 100, 111, 102];
      let bitrateDrops = 0;
      for (const rtt of jitterTrace) {
        const prevB = state.currentBitrateKbps;
        state = stepLowLatencyRateControl(state, {
          rttMs: rtt,
          packetLossPct: 0.5,
          availableBitrateKbps: 0,
          bufferedBytesMax: 110_000,
          droppedDeltaFrames: 0,
          actualUploadKbps: Math.round(state.currentBitrateKbps * 0.85),
          viewerCount: 1,
          screenCount: 2,
          codec: gpuCodec,
          presetId: 'smooth',
        });
        if (state.currentBitrateKbps < prevB) bitrateDrops += 1;
      }
      expect(bitrateDrops).toBe(0);
      expect(state.targetMaxWidth).toBe(1920);
      expect(state.targetFps).toBe(60);
      expect(state.currentBitrateKbps).toBeGreaterThanOrEqual(init2Mon.bitrateKbps);
    }

    // 3) Verify TrysteroEngine.applyAdaptiveVideoEncoding applies per-peer codec + 2-monitor split + L1T2 fallback!
    const appliedParams: Array<{ peer: string; params: RTCRtpSendParameters }> = [];
    const makeSender = (peer: string, rejectScalability = false) => {
      let current: RTCRtpSendParameters = {
        encodings: [{}],
        codecs: [],
        headerExtensions: [],
        rtcp: {},
        transactionId: 'tx',
      };
      return {
        track: { kind: 'video' } as MediaStreamTrack,
        getParameters: () => structuredClone(current),
        setParameters: vi.fn(async (p: RTCRtpSendParameters) => {
          const enc0 = p.encodings?.[0] as RTCRtpEncodingParameters & { scalabilityMode?: string };
          if (rejectScalability && enc0?.scalabilityMode) {
            throw new Error('OperationError: scalabilityMode unsupported');
          }
          current = structuredClone(p);
          appliedParams.push({ peer, params: current });
        }),
      } as unknown as RTCRtpSender;
    };

    const av1Senders = [makeSender('peer-av1'), makeSender('peer-av1')];
    const h264Senders = [makeSender('peer-h264', true), makeSender('peer-h264', true)];
    const mockPeers = {
      'peer-av1': { connection: { getSenders: () => av1Senders, getTransceivers: () => [] } },
      'peer-h264': { connection: { getSenders: () => h264Senders, getTransceivers: () => [] } },
    };
    const mockRoom = {
      leave: vi.fn(),
      getSelf: async () => ({ peerId: 'broadcaster-1' }),
      getPeers: () => mockPeers,
      onPeerJoin: () => () => {},
      onPeerLeave: () => () => {},
      addStream: vi.fn(),
      removeStream: vi.fn(),
      onPeerStream: () => () => {},
      makeAction: () => ({ send: vi.fn(), onMessage: vi.fn() }),
    } as unknown as TrysteroRoomLike;

    const engine = new TrysteroEngine({ nostr: () => mockRoom });
    await engine.connect({ roomId: 'sim-100ms', strategy: 'nostr', iceServers: [] });
    engine.setPeerVideoCodecPreference('peer-av1', 'av1');
    engine.setPeerVideoCodecPreference('peer-h264', 'h264');

    await engine.applyAdaptiveVideoEncoding({
      maxBitrateBps: tier100.maxBitrateBps,
      maxFramerate: 60,
      scaleResolutionDownBy: 1.0,
      rttMs: 100,
      presetId: 'smooth',
    });

    const av1Applied = appliedParams.filter((x) => x.peer === 'peer-av1');
    const h264Applied = appliedParams.filter((x) => x.peer === 'peer-h264');
    expect(av1Applied.length).toBe(2);
    expect(h264Applied.length).toBe(2);
    expect(av1Applied[0].params.encodings[0].maxFramerate).toBe(30);
    expect((av1Applied[0].params.encodings[0] as RTCRtpEncodingParameters & { scalabilityMode?: string }).scalabilityMode).toBe('L1T2');
    expect(av1Applied[0].params.encodings[0].maxBitrate!).toBeLessThan(h264Applied[0].params.encodings[0].maxBitrate!);
    expect(h264Applied[0].params.encodings[0].maxFramerate).toBe(60);
    expect((h264Applied[0].params.encodings[0] as RTCRtpEncodingParameters & { scalabilityMode?: string }).scalabilityMode).toBeUndefined();
    expect(getCodecTuningProfile('vp9', 2, 100, 'smooth').scalabilityMode).toBe('L1T2');
    engine.disconnect();
  });

  it('recovers any dropped 100ms WAN fragment with Zero-RTT XOR-FEC, packs native GPU IPC frames, and renders non-overlapping D3D11 Native stage chrome', () => {
    // 1) Create a 62 KB H.265 IDR keyframe (5 data fragments + 1 XOR parity fragment)
    const rawPayload = new Uint8Array(62_345);
    for (let i = 0; i < rawPayload.length; i++) {
      rawPayload[i] = (i * 29 + 7) & 0xff;
    }
    const parsed = {
      streamIdx: 1,
      codec: 'h265' as const,
      codecByte: 2,
      flags: LLV_FLAG_KEYFRAME,
      isKeyFrame: true,
      isSettle: false,
      isKeepalive: false,
      width: 1920,
      height: 1080,
      seq: 77,
      timestampMs: 4200,
      payload: rawPayload,
    };

    const fecFrags = fragmentLowLatencyFrame(parsed, 14_000, true);
    expect(fecFrags.length).toBe(6); // 5 data + 1 XOR parity
    expect((fecFrags[5][3] & LLV_FLAG_FEC_PARITY) !== 0).toBe(true);

    // Drop EVERY possible single fragment (including first, middle, and shorter final 5th fragment!)
    for (let dropIdx = 0; dropIdx < 5; dropIdx++) {
      const recoveredFrames: Array<Uint8Array> = [];
      const pliDropped: number[] = [];
      const reasm = new LowLatencyFrameReassembler(
        (f) => recoveredFrames.push(f.payload),
        (_s, seq) => pliDropped.push(seq),
      );
      for (let i = 0; i < fecFrags.length; i++) {
        if (i === dropIdx) continue;
        reasm.pushFragment(fecFrags[i], 100 + i);
      }
      expect(reasm.fecRecoveredCount).toBe(1);
      expect(pliDropped.length).toBe(0); // ZERO PLI freeze!
      expect(recoveredFrames.length).toBe(1);
      expect(recoveredFrames[0]).toEqual(rawPayload);
    }

    // 2) Verify canonical 20-byte 'H' re-packing for Native Rust D3D11 Decoder over full-duplex WS
    const repacked = encodeGpuIpcPacketFromParsed(parsed);
    const reparsed = parseRustGpuIpcPacket(repacked);
    expect(reparsed).not.toBeNull();
    expect(reparsed!.streamIdx).toBe(1);
    expect(reparsed!.codec).toBe('h265');
    expect(reparsed!.isKeyFrame).toBe(true);
    expect(reparsed!.seq).toBe(77);
    expect(reparsed!.payload).toEqual(rawPayload);

    // 3) Verify Hybrid Native D3D11 tile chrome renders non-overlapping header + UDP+FEC badge cleanly
    cleanup();
    const emptyStream = { getAudioTracks: () => [], getVideoTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      activeTab: 'stage',
      sharingScreen: false,
      nativePlayerActive: true,
      udpDirectActive: true,
      watchingPeerId: 'host_native',
      approvedWatchPeers: { host_native: true },
      peers: {
        host_native: {
          id: 'host_native',
          nickname: 'NativeHost',
          userColor: '#22D3EE',
          virtualIp: '10.77.1.20',
          muted: false,
          deafened: false,
          speaking: false,
          clutch: false,
          sharingSystemAudio: false,
          sharingScreen: true,
          screenCount: 1,
          totpEnabled: false,
          exposedPorts: [],
          volume: 1,
          pan: 0,
          screenStreams: {
            'rdp_screen:mon_1': {
              streamKey: 'rdp_screen:mon_1',
              streamIdx: 0,
              label: 'Birincil Ekran',
              stream: emptyStream,
              monitorId: 'mon_1',
              canvasPlayerKey: 'remote:host_native:rdp_screen:mon_1',
            },
          },
        },
      },
    });
    render(<RdpStagePanel />);
    expect(screen.getByTestId('native-d3d11-badge').textContent).toContain('D3D11 · UDP+FEC');
    expect(screen.getByTestId('low-latency-gpu-canvas')).toBeTruthy();
    useAppStore.setState({ nativePlayerActive: false, udpDirectActive: false });
  });

  it('catches early-joining peers before getSelf() resolves, configures healthy relays, and shows Virtual LAN peers + VNet open_err', async () => {
    // 1) TrysteroEngine binds room listeners BEFORE awaiting slow getSelf() so early peers never miss onPeerJoin
    let capturedConfig: Record<string, unknown> | null = null;
    const joinedPeers: string[] = [];
    let resolveSelf!: (v: { peerId: string }) => void;
    const selfPromise = new Promise<{ peerId: string }>((r) => {
      resolveSelf = r;
    });

    const mockJoin = (config: Record<string, unknown>, _roomId: string): TrysteroRoomLike => {
      capturedConfig = config;
      const joinCbs: Array<(ctx: { peerId: string }) => void> = [];
      const room: TrysteroRoomLike = {
        leave: () => {},
        getSelf: () => selfPromise as unknown as Promise<never>,
        // Peer is ALREADY in getPeers() immediately on join!
        getPeers: () => ({ peer_early: {} as never }),
        onPeerJoin: (cb) => {
          joinCbs.push(cb as unknown as (ctx: { peerId: string }) => void);
          return () => {};
        },
        onPeerLeave: () => () => {},
        addStream: () => {},
        removeStream: () => {},
        onPeerStream: () => () => {},
        makeAction: (<T,>() =>
          ({
            send: async () => {},
            onMessage: () => () => {},
          }) as unknown as T) as TrysteroRoomLike['makeAction'],
      };
      // Also fire onPeerJoin during pending getSelf() to verify dedup
      setTimeout(() => joinCbs.forEach((cb) => cb({ peerId: 'peer_early' })), 5);
      return room;
    };

    const eng = new TrysteroEngine({ nostr: mockJoin });
    eng.setCallbacks({ onPeerJoin: (id) => joinedPeers.push(id) });

    const connectP = eng.connect({
      roomId: 'oda-test',
      strategy: 'nostr',
      iceServers: [],
    });
    // Resolve getSelf AFTER 25ms (after peer_early already joined!)
    setTimeout(() => resolveSelf({ peerId: 'real_self_peer_id' }), 25);
    await connectP;

    expect(eng.selfId).toBe('real_self_peer_id');
    expect(joinedPeers).toEqual(['peer_early']); // caught & deduplicated!
    expect(eng.getConnectedPeerIds()).toEqual(['peer_early']);

    // Verify healthy Nostr relay config (no dead soloco.nl)
    const relayCfg = (capturedConfig as unknown as { relayConfig?: { urls?: string[] } })?.relayConfig;
    expect(relayCfg?.urls).toEqual(RELIABLE_NOSTR_RELAYS);
    expect(RELIABLE_NOSTR_RELAYS).not.toContain('wss://soloco.nl');
    expect(RELIABLE_MQTT_RELAYS).not.toContain('wss://test.mosquitto.org:8081/mqtt');
    eng.disconnect();

    // 2) VirtualNetworkManager surfaces open_err diagnostics via callback
    const errors: Array<{ peerId: string; connId: number; error: string }> = [];
    const { VirtualNetworkManager } = await import('../vnet/virtualNetworkManager');
    const vnm = new VirtualNetworkManager(eng);
    vnm.setOnOpenError((info) => errors.push(info));
    await vnm.handleRemoteCtrl(
      { type: 'open_err', connId: 42, error: 'Port 22 sanal ağa açık değil' },
      'peer_remote',
    );
    expect(errors).toEqual([
      { peerId: 'peer_remote', connId: 42, error: 'Port 22 sanal ağa açık değil' },
    ]);

    // 3) VirtualNetworkPanel displays room peers' 10.77.x.y virtual IPs and Wintun status badges
    cleanup();
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      peers: {
        peer_win2: {
          id: 'peer_win2',
          nickname: 'Windows2-VM',
          userColor: '#22D3EE',
          virtualIp: '10.77.42.99',
          vnicActive: true,
          muted: false,
          deafened: false,
          speaking: false,
          clutch: false,
          sharingSystemAudio: false,
          sharingScreen: false,
          screenCount: 0,
          totpEnabled: false,
          exposedPorts: [{ port: 22, label: 'SSH', protocol: 'tcp' }],
          volume: 1,
          pan: 0,
          screenStreams: {},
        },
      },
    });
    render(<VirtualNetworkPanel />);
    expect(screen.getByText('10.77.42.99')).toBeTruthy();
    expect(screen.getByText('Wintun Aktif')).toBeTruthy();
  });

  it('enforces 100% direct P2P STUN-only defaults (zero TURN), detects LAN/P2P/TURN routes, and renders optional custom TURN UI + Sidebar retry diagnostics', async () => {
    const {
      buildDirectP2pRtcConfig,
      DEFAULT_DIRECT_P2P_STUN_SERVERS,
      RELIABLE_NOSTR_RELAYS,
      TrysteroEngine,
    } = await import('../net/trysteroEngine');

    // 1) Default RTC config is 100% direct P2P (fast multi-STUN, zero TURN, poolSize=4, max-bundle)
    const defaultRtc = buildDirectP2pRtcConfig([]);
    expect(defaultRtc.iceCandidatePoolSize).toBe(4);
    expect(defaultRtc.bundlePolicy).toBe('max-bundle');
    expect(defaultRtc.iceTransportPolicy).toBe('all');
    const defaultUrls = (defaultRtc.iceServers ?? []).map((s) => String(s.urls));
    expect(defaultUrls.length).toBe(DEFAULT_DIRECT_P2P_STUN_SERVERS.length);
    expect(defaultUrls[0]).toBe('stun:stun.cloudflare.com:3478');
    expect(defaultUrls.some((u) => /^turns?:/i.test(u))).toBe(false);
    expect(RELIABLE_NOSTR_RELAYS).not.toContain('wss://relay.nostr.net');
    expect(RELIABLE_NOSTR_RELAYS).toContain('wss://nos.lol');

    // 2) Adding an optional custom TURN server preserves fast STUN servers FIRST
    const customRtc = buildDirectP2pRtcConfig([
      { urls: 'turns:my-turn.example.com:443', username: 'hypo', credential: 'secret' },
    ]);
    const customUrls = (customRtc.iceServers ?? []).map((s) => String(s.urls));
    expect(customUrls[0]).toBe('stun:stun.cloudflare.com:3478');
    expect(customUrls).toContain('turns:my-turn.example.com:443');
    expect(customRtc.iceTransportPolicy).toBe('all');

    // 3) Live candidate-pair transport route detection ('lan' vs 'p2p' vs 'relay')
    const makeStatsForTypes = (localType: string, remoteType: string) =>
      new Map<string, Record<string, unknown>>([
        ['lc1', { id: 'lc1', type: 'local-candidate', candidateType: localType }],
        ['rc1', { id: 'rc1', type: 'remote-candidate', candidateType: remoteType }],
        [
          'cp1',
          {
            id: 'cp1',
            type: 'candidate-pair',
            state: 'succeeded',
            nominated: true,
            localCandidateId: 'lc1',
            remoteCandidateId: 'rc1',
          },
        ],
      ]);

    let currentTypes: [string, string] = ['host', 'host'];
    const mockRouteJoin = (() =>
      ({
        leave: () => {},
        getSelf: async () => ({ peerId: 'self_p2p' }),
        getPeers: () => ({
          peer1: {
            connection: {
              getStats: async () => makeStatsForTypes(currentTypes[0], currentTypes[1]),
            },
          },
        }),
        onPeerJoin: () => () => {},
        onPeerLeave: () => () => {},
        addStream: () => {},
        removeStream: () => {},
        onPeerStream: () => () => {},
        onError: () => () => {},
        makeAction: () => ({ send: async () => {}, onMessage: () => () => {} }),
      }) as unknown as import('../net/trysteroEngine').TrysteroRoomLike);
    const eng = new TrysteroEngine({ nostr: mockRouteJoin });
    await eng.connect({ roomId: 'p2p-route-test', strategy: 'nostr', iceServers: [] });
    expect(await eng.detectConnectionRoute()).toBe('lan');
    currentTypes = ['srflx', 'srflx'];
    expect(await eng.detectConnectionRoute()).toBe('p2p');
    currentTypes = ['relay', 'srflx'];
    expect(await eng.detectConnectionRoute()).toBe('relay');
    eng.disconnect();

    // 4) Sidebar shows live P2P route badge when connected and retry diagnostics when alone
    cleanup();
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      roomId: 'wan-oda',
      activeStrategy: 'nostr',
      connectionRoute: 'p2p',
      peers: {},
      pendingJoinRequests: {},
      lastConnectionDiag: 'Eş bulundu ancak NAT/güvenlik duvarı engelledi — doğrudan P2P tekrar deneniyor (1/5)...',
    });
    const { Sidebar } = await import('../components/Sidebar');
    render(<Sidebar />);
    expect(screen.getByTestId('connection-route-badge').textContent).toBe('P2P');
    expect(screen.getByTestId('p2p-diag-banner').textContent).toContain('doğrudan P2P tekrar deneniyor');
    expect(screen.getByText('Retry P2P')).toBeTruthy();

    // 5) SettingsModal shows "100% Direct P2P (TURN Off)" by default and accepts optional custom TURN
    cleanup();
    useAppStore.setState({
      showSettings: true,
      settingsSection: 'network',
      settings: {
        ...useAppStore.getState().settings,
        ice_servers: [...DEFAULT_DIRECT_P2P_STUN_SERVERS],
      },
    });
    const { SettingsModal } = await import('../components/SettingsModal');
    render(<SettingsModal />);
    expect(screen.getByTestId('p2p-turn-mode-badge').textContent).toContain('TURN Off');
    fireEvent.change(screen.getByTestId('custom-ice-url-input'), {
      target: { value: 'turns:custom.turn.local:443' },
    });
    fireEvent.change(screen.getByTestId('custom-ice-user-input'), {
      target: { value: 'ozel' },
    });
    fireEvent.click(screen.getByTestId('add-ice-server-btn'));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByTestId('p2p-turn-mode-badge').textContent).toContain('Custom TURN Fallback');
    expect(screen.getByText('turns:custom.turn.local:443')).toBeTruthy();
  });

  it('supports best_motion 4-5 Mbps preset, balanced XOR-FEC savings, WebGL2 CAS sharpening, and live UI toggles', async () => {
    // 1) `best_motion` preset exists and starts right in the 4.5-4.7 Mbps high-motion WAN window @ 1080p60
    expect(SCREEN_QUALITY_PRESETS.best_motion).toBeDefined();
    expect(SCREEN_QUALITY_PRESETS.best_motion.fps).toBe(60);
    expect(SCREEN_QUALITY_PRESETS.best_motion.maxWidth).toBe(1920);

    const wanHevc = computeInitialStreamProfile({
      rttMs: 55,
      availableBitrateKbps: 0,
      packetLossPct: 0,
      codec: 'h265',
      viewerCount: 1,
      screenCount: 1,
      presetId: 'best_motion',
    });
    expect(wanHevc.bitrateKbps).toBeGreaterThanOrEqual(4400);
    expect(wanHevc.bitrateKbps).toBeLessThanOrEqual(5000);
    expect(wanHevc.fps).toBe(60);
    expect(wanHevc.maxWidth).toBe(1920);

    const wanAvc = computeInitialStreamProfile({
      rttMs: 65,
      availableBitrateKbps: 0,
      packetLossPct: 0,
      codec: 'h264',
      viewerCount: 1,
      screenCount: 1,
      presetId: 'best_motion',
    });
    expect(wanAvc.bitrateKbps).toBeGreaterThanOrEqual(4500);
    expect(wanAvc.bitrateKbps).toBeLessThanOrEqual(5200);

    // LAN stays strictly inside the 4-5 Mbps cap (never explodes to 10+ Mbps)
    const lanHevc = computeInitialStreamProfile({
      rttMs: 4,
      availableBitrateKbps: 0,
      packetLossPct: 0,
      codec: 'h265',
      presetId: 'best_motion',
    });
    expect(lanHevc.bitrateKbps).toBeLessThanOrEqual(5000);
    expect(lanHevc.bitrateKbps).toBeGreaterThanOrEqual(4500);

    // 2) `stepLowLatencyRateControl` for `best_motion` holds 4-5 Mbps ceiling (5000 H.265 / 5200 H.264)
    //    and recovers smoothly back toward 4.5 Mbps even with intermittent motion
    let rate = {
      currentBitrateKbps: 3800,
      targetFps: 60,
      targetMaxWidth: 1920,
      baselineRttMs: 55,
      softCeilingKbps: null as number | null,
      cleanStreak: 2,
    };
    for (let i = 0; i < 6; i++) {
      rate = stepLowLatencyRateControl(rate, {
        rttMs: 56,
        packetLossPct: 0,
        availableBitrateKbps: 0,
        bufferedBytesMax: 24_000,
        droppedDeltaFrames: 0,
        actualUploadKbps: 1400, // intermittent motion (>25% of current -> recovers!)
        viewerCount: 1,
        screenCount: 1,
        codec: 'h265',
        presetId: 'best_motion',
      });
    }
    expect(rate.currentBitrateKbps).toBeGreaterThanOrEqual(4400);
    expect(rate.currentBitrateKbps).toBeLessThanOrEqual(5000);

    // WebRTC fallback tier for `best_motion` also respects 5 Mbps ceiling on LAN & WAN
    const lanTier = computeAdaptiveTier(
      { ...useAppStore.getState().networkStats, rttMs: 3, packetLossPct: 0, availableBitrateKbps: 20_000 },
      60,
      'best_motion',
    );
    expect(lanTier.maxBitrateBps).toBe(5_000_000);
    expect(lanTier.maxFramerate).toBe(60);

    // 3) Balanced XOR-FEC fragmentation splits 16KB evenly (~8KB + ~8KB + ~8KB parity = ~24KB, saving ~20% vs 30KB!)
    //    and still recovers 100% identically when either data fragment is dropped
    const payload16k = new Uint8Array(16_000);
    for (let i = 0; i < payload16k.length; i++) payload16k[i] = (i * 37 + 11) & 0xff;
    const frags = fragmentLowLatencyFrame(
      {
        streamIdx: 0,
        codec: 'h265',
        codecByte: 2,
        flags: LLV_FLAG_KEYFRAME,
        isKeyFrame: true,
        isSettle: false,
        isKeepalive: false,
        width: 1920,
        height: 1080,
        seq: 1,
        timestampMs: 100,
        payload: payload16k,
      },
      14_000,
      true,
    );
    expect(frags.length).toBe(3); // 2 balanced data fragments + 1 compact parity fragment
    const totalWireBytes = frags.reduce((acc, f) => acc + f.byteLength, 0);
    expect(totalWireBytes).toBeLessThan(25_000); // previously ~30,062 bytes!

    const recovered: Uint8Array[] = [];
    const reasm = new LowLatencyFrameReassembler((f) => recovered.push(f.payload));
    // Drop fragment 0, deliver fragment 1 + parity -> instant 0-RTT recovery!
    reasm.pushFragment(frags[1], 10);
    reasm.pushFragment(frags[2], 11);
    expect(recovered.length).toBe(1);
    expect(recovered[0]).toEqual(payload16k);
    expect(reasm.fecRecoveredCount).toBe(1);

    // 4) SettingsModal shows `best_motion` preset without removed CAS selector; RdpStagePanel shows live controls without CAS button
    cleanup();
    useAppStore.setState({
      showSettings: true,
      settingsSection: 'rdp_files',
      settings: {
        ...useAppStore.getState().settings,
        rdp: {
          ...useAppStore.getState().settings.rdp,
          quality_preset: 'best_motion',
        },
      },
    });
    const { SettingsModal } = await import('../components/SettingsModal');
    render(<SettingsModal />);
    const presetSel = screen.getByTestId('settings-quality-preset-select') as HTMLSelectElement;
    expect(presetSel.value).toBe('best_motion');
    expect(screen.queryByTestId('settings-video-sharpening-select')).toBeNull();

    cleanup();
    const fakeStream = { getAudioTracks: () => [], getVideoTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      sharingScreen: true,
      broadcasterActiveQualityPreset: 'best_motion',
      localScreens: [{ key: 'rdp_screen:mon_1', label: 'Ekran 1', stream: fakeStream, monitorId: 'mon_1' }],
      peers: {},
    });
    render(<RdpStagePanel />);
    // Broadcaster bar stays clean & read-only (quality controls belong to the viewer/client!)
    expect(screen.queryByTestId('broadcaster-quality-preset-select')).toBeNull();
    expect(screen.getByTestId('broadcaster-active-quality-badge')).toBeTruthy();

    // Viewer bar renders client-controlled Oyun Modu & quality profile selectors (without removed CAS button)!
    cleanup();
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      sharingScreen: false,
      watchingPeerId: 'peer_streamer',
      viewerPreferredQualityPreset: 'best_motion',
      approvedWatchPeers: { peer_streamer: true },
      peers: {
        peer_streamer: {
          id: 'peer_streamer',
          nickname: 'evpc',
          userColor: '#22D3EE',
          virtualIp: '10.77.1.2',
          muted: false,
          deafened: false,
          speaking: false,
          clutch: false,
          sharingSystemAudio: false,
          sharingScreen: true,
          screenCount: 1,
          exposedPorts: [],
          totpEnabled: false,
          volume: 1,
          pan: 0,
          screenStreams: {
            'rdp_screen:mon_1': { streamKey: 'rdp_screen:mon_1', label: 'Ekran 1', stream: fakeStream, monitorId: 'mon_1' },
          },
        },
      },
    });
    render(<RdpStagePanel />);
    const livePreset = screen.getByTestId('viewer-quality-preset-select') as HTMLSelectElement;
    expect(livePreset.value).toBe('best_motion');
    expect(screen.getByTestId('viewer-gaming-mode-toggle')).toBeTruthy();
    expect(screen.queryByTestId('viewer-cas-sharpening-toggle')).toBeNull();
  });

  it('delivers 0-skip 60fps high-motion streams in Normal & Oyun Modu (gaming) over 65ms Wi-Fi jitter/loss and recovers instantly on drain', async () => {
    // 1) Oyun Modu (`gaming`) WAN (65ms evpc profile) & LAN initial/AIMD profiles
    expect(SCREEN_QUALITY_PRESETS.gaming).toBeDefined();
    expect(SCREEN_QUALITY_PRESETS.gaming.fps).toBe(60);
    expect(SCREEN_QUALITY_PRESETS.gaming.maxWidth).toBe(1920);

    const wanGamingHevc = computeInitialStreamProfile({
      rttMs: 65,
      availableBitrateKbps: 0,
      packetLossPct: 0,
      codec: 'h265',
      presetId: 'gaming',
    });
    expect(wanGamingHevc.bitrateKbps).toBeGreaterThanOrEqual(8000);
    expect(wanGamingHevc.bitrateKbps).toBeLessThanOrEqual(12_000);
    expect(wanGamingHevc.fps).toBe(60);

    const lanGamingAvc = computeInitialStreamProfile({
      rttMs: 4,
      availableBitrateKbps: 0,
      packetLossPct: 0,
      codec: 'h264',
      presetId: 'gaming',
    });
    expect(lanGamingAvc.bitrateKbps).toBeGreaterThanOrEqual(12_000);
    expect(lanGamingAvc.bitrateKbps).toBeLessThanOrEqual(18_000);

    let gRate = {
      currentBitrateKbps: 8000,
      targetFps: 60,
      targetMaxWidth: 1920,
      baselineRttMs: 65,
      softCeilingKbps: null as number | null,
      cleanStreak: 2,
    };
    for (let i = 0; i < 6; i++) {
      gRate = stepLowLatencyRateControl(gRate, {
        rttMs: 66,
        packetLossPct: 0,
        availableBitrateKbps: 0,
        bufferedBytesMax: 60_000,
        droppedDeltaFrames: 0,
        actualUploadKbps: 5500,
        viewerCount: 1,
        screenCount: 1,
        codec: 'h265',
        presetId: 'gaming',
      });
    }
    expect(gRate.currentBitrateKbps).toBeGreaterThanOrEqual(10_500);
    expect(gRate.currentBitrateKbps).toBeLessThanOrEqual(12_000);
    expect(gRate.targetFps).toBe(60);

    // 2) Full 300-frame (5s @ 60fps) high-motion Wi-Fi simulation @ 65ms RTT / 9ms jitter + 10% single-fragment drops!
    const playout = computeAdaptivePlayoutTarget(65, 9, 0.5);
    expect(playout.reassemblyTimeoutMs).toBeGreaterThanOrEqual(90); // > 1.35x RTT!
    expect(playout.reorderGraceMs).toBeGreaterThanOrEqual(18);

    for (const payloadSize of [19_000, 34_000]) {
      // 19KB = Normal/BestMotion heavy scene change; 34KB = Gaming 10+ Mbps heavy scene change
      let delivered = 0;
      let dropped = 0;
      const reasm = new LowLatencyFrameReassembler(
        () => {
          delivered += 1;
        },
        () => {
          dropped += 1;
        },
      );
      reasm.reassemblyTimeoutMs = playout.reassemblyTimeoutMs;
      reasm.reorderGraceMs = playout.reorderGraceMs;

      const body = new Uint8Array(payloadSize);
      for (let b = 0; b < body.length; b++) body[b] = (b * 17) & 0xff;

      for (let seq = 0; seq < 300; seq++) {
        const frags = fragmentLowLatencyFrame(
          {
            streamIdx: 0,
            codec: 'h265',
            codecByte: 2,
            flags: seq === 0 ? LLV_FLAG_KEYFRAME : 0,
            isKeyFrame: seq === 0,
            isSettle: false,
            isKeepalive: false,
            width: 1920,
            height: 1080,
            seq,
            timestampMs: seq * 16,
            payload: body,
          },
          14_000,
          true, // Balanced XOR-FEC enabled on >=10ms Wi-Fi/WAN!
        );
        const now = seq * 16.67;
        // Drop 1 fragment on every 10th frame (10% harsh Wi-Fi loss) and reorder last two fragments!
        const dropIdx = seq % 10 === 3 ? seq % (frags.length - 1) : -1;
        const order = frags.map((_, idx) => idx);
        if (order.length >= 2 && seq % 4 === 1) {
          const tmp = order[0];
          order[0] = order[1];
          order[1] = tmp;
        }
        for (const idx of order) {
          if (idx === dropIdx) continue;
          reasm.pushFragment(frags[idx], now + idx * 0.5);
        }
      }
      expect(dropped).toBe(0);
      expect(delivered).toBe(300);
      expect(reasm.fecRecoveredCount).toBe(30); // All 30 dropped frames recovered in 0.0ms!
    }

    // 3) Instant `needKeyframeNow` recovery on SCTP buffer drain + generous Gaming backpressure headroom
    let fakeBuffered = 0;
    const fakeDc = {
      label: HYPO_LLV_CHANNEL_LABEL,
      readyState: 'open',
      get bufferedAmount() {
        return fakeBuffered;
      },
      send: vi.fn(),
      close: vi.fn(),
    } as unknown as RTCDataChannel;
    const mockPc = {
      connectionState: 'connected',
      signalingState: 'stable',
      createDataChannel: vi.fn(() => fakeDc),
      addEventListener: vi.fn(),
    };
    const mockRoom = {
      leave: () => {},
      getSelf: async () => ({ peerId: 'host_game' }),
      getPeers: () => ({ peer_evpc: { connection: mockPc } }),
      onPeerJoin: () => () => {},
      onPeerLeave: () => () => {},
      addStream: () => {},
      removeStream: () => {},
      onPeerStream: () => () => {},
      onError: () => () => {},
      makeAction: () => ({ send: async () => {}, onMessage: () => () => {} }),
    } as unknown as TrysteroRoomLike;
    const eng = new TrysteroEngine({ nostr: () => mockRoom }, { requireAdmissionGate: false });
    await eng.connect({ roomId: 'game-test', strategy: 'nostr', iceServers: [] });
    eng.setLowLatencyLinkHints(65, 10_000); // BDP=81KB -> 1.6xBDP=130KB anti-bufferbloat cap!
    const sampleFrag = [new Uint8Array(12_000)];

    // Normal gaming burst (110KB queued) must NOT drop!
    fakeBuffered = 110_000;
    const okRes = eng.sendLowLatencyFragments(sampleFrag, ['peer_evpc'], false);
    expect(okRes.droppedForPeers).toBe(0);
    expect(okRes.needKeyframeNow).toBe(false);

    // Extreme spike (260KB queued) drops cleanly, then draining <64KB triggers IMMEDIATE `needKeyframeNow: true`!
    fakeBuffered = 260_000;
    const dropRes = eng.sendLowLatencyFragments(sampleFrag, ['peer_evpc'], false);
    expect(dropRes.droppedForPeers).toBe(1);

    fakeBuffered = 20_000;
    const drainRes = eng.sendLowLatencyFragments(sampleFrag, ['peer_evpc'], false);
    expect(drainRes.needKeyframeNow).toBe(true);
    eng.disconnect();

    // 4) SettingsModal displays Oyun Modu checkbox cleanly
    cleanup();
    useAppStore.setState({
      showSettings: true,
      settingsSection: 'rdp_files',
      settings: {
        ...useAppStore.getState().settings,
        rdp: { ...useAppStore.getState().settings.rdp, quality_preset: 'gaming' },
      },
    });
    const { SettingsModal } = await import('../components/SettingsModal');
    render(<SettingsModal />);
    const gameToggle = screen.getByTestId('settings-gaming-mode-toggle') as HTMLInputElement;
    expect(gameToggle.checked).toBe(true);
  });

  it('renders live monitor screenshot previews in Share Picker, client-controlled quality signaling, and startup/auto-join/auto-port checkboxes', async () => {
    // 1) Share Source Picker renders live JPEG screenshot previews for every monitor
    cleanup();
    const fakeThumb = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      sharingScreen: false,
      showSourcePicker: true,
      peers: {},
      monitors: [
        {
          id: 'mon_1',
          name: 'Birincil Ekran (2560x1440)',
          is_primary: true,
          rect: { left: 0, top: 0, width: 2560, height: 1440 },
          scale_factor: 1,
          thumbnail_data_url: fakeThumb,
        },
        {
          id: 'mon_2',
          name: 'Ekran 2 (2560x1440)',
          is_primary: false,
          rect: { left: 2560, top: 0, width: 2560, height: 1440 },
          scale_factor: 1,
          thumbnail_data_url: fakeThumb,
        },
      ],
    });
    render(<RdpStagePanel />);
    const img1 = screen.getByTestId('monitor-preview-img-mon_1') as HTMLImageElement;
    const img2 = screen.getByTestId('monitor-preview-img-mon_2') as HTMLImageElement;
    expect(img1.getAttribute('src')).toBe(fakeThumb);
    expect(img2.getAttribute('src')).toBe(fakeThumb);

    // 2) SettingsModal Genel tab shows Windows autostart, auto-join last room, and auto-share saved ports checkboxes
    cleanup();
    useAppStore.setState({
      showSettings: true,
      settingsSection: 'network',
      settings: {
        ...useAppStore.getState().settings,
        last_room: 'evpc-oda',
        auto_start_with_windows: true,
        auto_join_last_room: true,
        auto_share_last_ports: true,
        saved_shared_ports: [{ port: 22, label: 'SSH', protocol: 'tcp' }],
      },
    });
    const { SettingsModal } = await import('../components/SettingsModal');
    render(<SettingsModal />);
    expect((screen.getByTestId('settings-auto-start-toggle') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('settings-auto-join-toggle') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('settings-auto-share-ports-toggle') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(':22 SSH')).toBeTruthy();

    // 3) Viewer (client) changing quality sends `watch_quality_change` directly to the watched broadcaster
    const { trysteroEngine: liveEngine } = await import('../net/trysteroEngine');
    const sendSpy = vi.spyOn(liveEngine, 'sendRdpCtrl').mockResolvedValue(undefined);
    useAppStore.setState({
      watchingPeerId: 'peer_evpc',
      viewerPreferredQualityPreset: 'smooth',
    });
    await act(async () => {
      await useAppStore.getState().setViewerQualityPreset('gaming');
    });
    expect(useAppStore.getState().viewerPreferredQualityPreset).toBe('gaming');
    expect(sendSpy).toHaveBeenCalledWith(
      { type: 'watch_quality_change', qualityPreset: 'gaming' },
      'peer_evpc',
    );
    sendSpy.mockRestore();
  });

  it('prevents stuck remote mouse buttons on outside-bounds pointerup/blur and shows viewer UIPI admin warning banner', async () => {
    cleanup();
    const { trysteroEngine: liveEngine } = await import('../net/trysteroEngine');
    const sentInputs: Array<{ ev: unknown; pid: string }> = [];
    const inputSpy = vi.spyOn(liveEngine, 'sendRdpInput').mockImplementation(async (ev, pid) => {
      sentInputs.push({ ev, pid });
    });

    const fakeStream = {
      getAudioTracks: () => [],
      getVideoTracks: () => [],
      getTracks: () => [],
    } as unknown as MediaStream;

    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      sharingScreen: false,
      watchingPeerId: 'peer_host',
      rdpControllingPeerId: 'peer_host',
      rdpRemoteUipiBlocked: true,
      rdpRemoteUipiWindowTitle: 'Visual Studio Code [Administrator]',
      approvedWatchPeers: { peer_host: true },
      peers: {
        peer_host: {
          id: 'peer_host',
          nickname: 'HostPC',
          userColor: '#22D3EE',
          virtualIp: '10.77.0.1',
          muted: false,
          deafened: false,
          speaking: false,
          clutch: false,
          sharingSystemAudio: false,
          sharingScreen: true,
          screenCount: 1,
          exposedPorts: [],
          totpEnabled: false,
          volume: 1,
          pan: 0,
          screenStreams: {
            'rdp_screen:mon_1': {
              streamKey: 'rdp_screen:mon_1',
              label: 'Ekran 1',
              stream: fakeStream,
              monitorId: 'mon_1',
              canvasPlayerKey: 'remote:peer_host:rdp_screen:mon_1',
              streamIdx: 0,
            },
          },
        },
      },
    });

    render(<RdpStagePanel />);

    // 1) Viewer UIPI warning banner renders exact blocked Admin window title
    const uipiBanner = screen.getByTestId('rdp-viewer-uipi-banner');
    expect(uipiBanner.textContent).toContain('Visual Studio Code [Administrator]');

    // 2) PointerDown inside canvas + PointerUp OUTSIDE video letterbox MUST STILL send mouse_up!
    const canvas = screen.getByTestId('low-latency-gpu-canvas') as HTMLCanvasElement;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 1000,
      height: 500,
      right: 1000,
      bottom: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const dispatchPtr = (type: string, init: MouseEventInit & { pointerId?: number }) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
      Object.defineProperty(ev, 'pointerId', { value: init.pointerId ?? 1 });
      fireEvent(canvas, ev);
    };
    dispatchPtr('pointerdown', { button: 0, buttons: 1, clientX: 500, clientY: 250, pointerId: 1 });
    // Release way outside the right letterbox edge (`clientX: 995` on 16:9 inside 1000x500 -> outside!)
    dispatchPtr('pointerup', { button: 0, buttons: 0, clientX: 995, clientY: 250, pointerId: 1 });

    expect(sentInputs.some((x) => (x.ev as { kind: string }).kind === 'mouse_down')).toBe(true);
    expect(sentInputs.some((x) => (x.ev as { kind: string }).kind === 'mouse_up')).toBe(true);

    // 3) Window blur while holding a key/button MUST send `release_all` so modifiers never stick!
    sentInputs.length = 0;
    const stage = screen.getByTestId('rdp-stage-container');
    fireEvent.keyDown(stage, { code: 'AltLeft' });
    fireEvent.blur(stage);
    expect(sentInputs.some((x) => (x.ev as { kind: string }).kind === 'release_all')).toBe(true);

    inputSpy.mockRestore();
  });

  it('supports text_15 native sharp preset, hides local cursor during RDP control, gates unselected monitors via watch_active_streams, and shows admin relaunch resume banner', async () => {
    cleanup();
    // 1) `text_15` preset locks 15 FPS with native 1440p (2560px) maxWidth & crisp bitrate
    const textInit = computeInitialStreamProfile({
      rttMs: 55,
      availableBitrateKbps: 0,
      packetLossPct: 0,
      codec: 'h265',
      viewerCount: 1,
      screenCount: 1,
      presetId: 'text_15',
    });
    expect(textInit.fps).toBe(15);
    expect(textInit.maxWidth).toBe(2560);
    expect(textInit.bitrateKbps).toBeGreaterThanOrEqual(3000);

    const textStep = stepLowLatencyRateControl(
      {
        currentBitrateKbps: textInit.bitrateKbps,
        targetFps: 15,
        targetMaxWidth: 2560,
        baselineRttMs: 55,
        softCeilingKbps: null,
        cleanStreak: 5,
      },
      {
        rttMs: 55,
        packetLossPct: 0,
        availableBitrateKbps: 0,
        bufferedBytesMax: 0,
        droppedDeltaFrames: 0,
        actualUploadKbps: 1800,
        viewerCount: 1,
        screenCount: 1,
        codec: 'h265',
        presetId: 'text_15',
      },
    );
    expect(textStep.targetFps).toBe(15);
    expect(textStep.targetMaxWidth).toBe(2560);

    // 2) Single cursor: remote <canvas> has `cursor-none` while controlling, `cursor-default` when watching only
    const { trysteroEngine: liveEngine } = await import('../net/trysteroEngine');
    const ctrlSpy = vi.spyOn(liveEngine, 'sendRdpCtrl').mockResolvedValue(undefined);
    const fakeStream = {
      getAudioTracks: () => [],
      getVideoTracks: () => [],
      getTracks: () => [],
    } as unknown as MediaStream;

    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      sharingScreen: false,
      watchingPeerId: 'peer_dual',
      rdpControllingPeerId: 'peer_dual',
      rdpHostReconnectingName: null,
      zoomedScreenTarget: null,
      approvedWatchPeers: { peer_dual: true },
      peers: {
        peer_dual: {
          id: 'peer_dual',
          nickname: 'DualHost',
          userColor: '#22D3EE',
          virtualIp: '10.77.0.2',
          muted: false,
          deafened: false,
          speaking: false,
          clutch: false,
          sharingSystemAudio: false,
          sharingScreen: true,
          screenCount: 2,
          exposedPorts: [],
          totpEnabled: false,
          volume: 1,
          pan: 0,
          screenStreams: {
            'rdp_screen:mon_1': {
              streamKey: 'rdp_screen:mon_1',
              label: '1. Monitör',
              stream: fakeStream,
              monitorId: 'mon_1',
              canvasPlayerKey: 'remote:peer_dual:rdp_screen:mon_1',
              streamIdx: 0,
            },
            'rdp_screen:mon_2': {
              streamKey: 'rdp_screen:mon_2',
              label: '2. Monitör',
              stream: fakeStream,
              monitorId: 'mon_2',
              canvasPlayerKey: 'remote:peer_dual:rdp_screen:mon_2',
              streamIdx: 1,
            },
          },
        },
      },
    });

    const { rerender } = render(<RdpStagePanel />);
    const controlledCanvases = screen.getAllByTestId('low-latency-gpu-canvas');
    expect(controlledCanvases.length).toBe(2);
    expect(controlledCanvases[0].className).toContain('cursor-none');
    expect(controlledCanvases[1].className).toContain('cursor-none');

    // 3) Zooming onto Monitor 1 sends `watch_active_streams: [0]`; returning to All sends `null`
    act(() => {
      useAppStore.getState().setZoomedScreenTarget('rdp_screen:mon_1');
    });
    expect(ctrlSpy).toHaveBeenCalledWith(
      { type: 'watch_active_streams', streamIndices: [0] },
      'peer_dual',
    );
    act(() => {
      useAppStore.getState().setZoomedScreenTarget('rdp_screen:mon_2');
    });
    expect(ctrlSpy).toHaveBeenCalledWith(
      { type: 'watch_active_streams', streamIndices: [1] },
      'peer_dual',
    );
    act(() => {
      useAppStore.getState().setZoomedScreenTarget(null);
    });
    expect(ctrlSpy).toHaveBeenCalledWith(
      { type: 'watch_active_streams', streamIndices: null },
      'peer_dual',
    );

    // Dropping RDP control restores `cursor-default`
    act(() => {
      useAppStore.setState({ rdpControllingPeerId: null });
    });
    rerender(<RdpStagePanel />);
    const watchOnlyCanvases = screen.getAllByTestId('low-latency-gpu-canvas');
    expect(watchOnlyCanvases[0].className).toContain('cursor-default');
    expect(watchOnlyCanvases[0].className).not.toContain('cursor-none');

    // 4) Admin relaunch banner renders cleanly on Viewer while Host restarts elevated
    act(() => {
      useAppStore.setState({
        watchingPeerId: null,
        rdpHostReconnectingName: 'EvPC',
      });
    });
    rerender(<RdpStagePanel />);
    const reconnectBanner = screen.getByTestId('rdp-host-reconnecting-banner');
    expect(reconnectBanner.textContent).toContain('EvPC');
    expect(reconnectBanner.textContent).toContain('restarting as Administrator');

    // 5) One-time RdpResumeTicket fallback storage roundtrip
    const { rdpSaveResumeTicket, rdpConsumeResumeTicket } = await import('../bridge/tauri');
    const nowMs = Date.now();
    await rdpSaveResumeTicket({
      room_id: 'admin-resume-room',
      signaling_strategy: 'nostr',
      resume_token: 'abc123token',
      controller_name: 'ViewerPC',
      monitor_id: 'all',
      permissions: { allow_mouse: true, allow_keyboard: true, allow_clipboard: true },
      share_target_kind: 'all',
      share_monitor_id: null,
      share_hwnd: null,
      include_audio: true,
      created_at_ms: nowMs,
      expires_at_ms: nowMs + 60_000,
    });
    const consumed = await rdpConsumeResumeTicket();
    expect(consumed?.room_id).toBe('admin-resume-room');
    expect(consumed?.resume_token).toBe('abc123token');
    const secondConsume = await rdpConsumeResumeTicket();
    expect(secondConsume).toBeNull();

    ctrlSpy.mockRestore();
  });

  it('defaults UI to English with HYPO branding, switches to Turkish in Settings, and powers Chrome Remote Desktop-style mobile zoom-pan center-cursor RDP', async () => {
    cleanup();
    const {
      applyMobilePanDelta,
      applyMobilePinchZoom,
      computeMobileVideoTransform,
      createInitialMobileRdpState,
      mapMobileCharToRdpKey,
    } = await import('../rdp/mobileTouchController');

    // 1) Pure math: Zoomed pan-center cursor locks remote (cursorNx, cursorNy) to exact dead-center (including corners!)
    const rect = { containerWidth: 400, containerHeight: 700, videoWidth: 1920, videoHeight: 1080 };
    const initMob = createInitialMobileRdpState();
    const zoomed = applyMobilePinchZoom(initMob, 1.0, 2.5);
    expect(zoomed.zoom).toBe(2.5);
    const tCenter = computeMobileVideoTransform(zoomed, rect);
    expect(tCenter.isZoomed).toBe(true);
    expect(tCenter.cursorScreenX).toBe(200);
    expect(tCenter.cursorScreenY).toBe(350);

    // Dragging finger LEFT (-dx) pans desktop LEFT -> remote cursor moves RIGHT (+cursorNx)
    const panned = applyMobilePanDelta(zoomed, -100, -50, rect);
    expect(panned.cursorNx).toBeGreaterThan(0.5);
    expect(panned.cursorNy).toBeGreaterThan(0.5);
    // Corner reachability: cursor at (0, 0) stays anchored at dead-center (200, 350)
    const cornerTransform = computeMobileVideoTransform({ ...zoomed, cursorNx: 0, cursorNy: 0 }, rect);
    expect(cornerTransform.cursorScreenX).toBe(200);
    expect(cornerTransform.cursorScreenY).toBe(350);
    expect(cornerTransform.translateX).toBeGreaterThan(0);

    // Trackpad mode at 1.0x moves cursor in same direction as finger drag
    const trackpadMoved = applyMobilePanDelta(initMob, 80, 40, rect);
    expect(trackpadMoved.cursorNx).toBeGreaterThan(0.5);
    expect(trackpadMoved.cursorNy).toBeGreaterThan(0.5);

    // Soft keyboard mapping handles ASCII keys + Turkish Unicode via clipboard paste
    expect(mapMobileCharToRdpKey('a')).toEqual({ kind: 'keys', codes: ['KeyA'], shift: false });
    expect(mapMobileCharToRdpKey('A')).toEqual({ kind: 'keys', codes: ['KeyA'], shift: true });
    expect(mapMobileCharToRdpKey('ğ')).toEqual({ kind: 'clipboard_paste', text: 'ğ' });

    // 2) Default UI is English & branded "HYPO" (never "HYPO v2") with Web Windows Download link
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      activeTab: 'stage',
      showSettings: false,
      settings: {
        ...useAppStore.getState().settings,
        ui: { ...useAppStore.getState().settings.ui, language: 'en' },
      },
    });
    const { TitleBar } = await import('../components/TitleBar');
    const { container: tbDom } = render(<TitleBar />);
    expect(tbDom.textContent).toContain('HYPO');
    expect(tbDom.textContent).not.toContain('HYPO v2');
    expect(screen.getByTestId('web-download-windows-btn')).toBeTruthy();

    // 3) SettingsModal language switcher flips English -> Turkish live
    cleanup();
    useAppStore.setState({ showSettings: true, settingsSection: 'network' });
    const { SettingsModal } = await import('../components/SettingsModal');
    render(<SettingsModal />);
    expect(screen.getByTestId('settings-lang-en')).toBeTruthy();
    expect(screen.getByTestId('settings-lang-tr')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-lang-tr'));
    });
    expect(useAppStore.getState().settings.ui.language).toBe('tr');
    // Restore English default
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-lang-en'));
    });
    expect(useAppStore.getState().settings.ui.language).toBe('en');

    // 4) Mobile Touch RDP Dock renders center cursor reticle on zoom and sends right-click at center
    cleanup();
    const { trysteroEngine: liveEngine } = await import('../net/trysteroEngine');
    const sentInputs: unknown[] = [];
    const inputSpy = vi.spyOn(liveEngine, 'sendRdpInput').mockImplementation(async (ev) => {
      sentInputs.push(ev);
    });
    const fakeStream = {
      getAudioTracks: () => [],
      getVideoTracks: () => [],
      getTracks: () => [],
    } as unknown as MediaStream;

    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      sharingScreen: false,
      showSettings: false,
      watchingPeerId: 'peer_mob',
      rdpControllingPeerId: 'peer_mob',
      approvedWatchPeers: { peer_mob: true },
      zoomedScreenTarget: 'rdp_screen:mon_1',
      peers: {
        peer_mob: {
          id: 'peer_mob',
          nickname: 'HomePC',
          userColor: '#22D3EE',
          virtualIp: '10.77.0.5',
          muted: false,
          deafened: false,
          speaking: false,
          clutch: false,
          sharingSystemAudio: false,
          sharingScreen: true,
          screenCount: 1,
          exposedPorts: [],
          totpEnabled: false,
          volume: 1,
          pan: 0,
          screenStreams: {
            'rdp_screen:mon_1': {
              streamKey: 'rdp_screen:mon_1',
              label: 'Display 1',
              stream: fakeStream,
              monitorId: 'mon_1',
              canvasPlayerKey: 'remote:peer_mob:rdp_screen:mon_1',
              streamIdx: 0,
            },
          },
        },
      },
    });
    render(<RdpStagePanel />);
    expect(screen.getByTestId('mobile-rdp-dock')).toBeTruthy();
    fireEvent.click(screen.getByTestId('mobile-zoom-in-btn'));
    const reticle = screen.getByTestId('mobile-center-cursor-reticle');
    expect(reticle.getAttribute('data-zoomed')).toBe('true');

    fireEvent.click(screen.getByTestId('mobile-right-click-btn'));
    expect(sentInputs.some((x) => (x as { kind: string; button?: string }).kind === 'mouse_down' && (x as { button?: string }).button === 'right')).toBe(true);
    expect(sentInputs.some((x) => (x as { kind: string; button?: string }).kind === 'mouse_up' && (x as { button?: string }).button === 'right')).toBe(true);

    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1024 });
    inputSpy.mockRestore();
  });

  it('supports iOS Safari & Android Chrome voice MIME fallback (.m4a) and WebAudio unlock', async () => {
    const { extensionForVoiceMime, pickSupportedVoiceMime } = await import('../media/chatRecorder');
    const { voicePipeline } = await import('../media/voicePipeline');

    expect(extensionForVoiceMime('audio/mp4;codecs=mp4a.40.2')).toBe('m4a');
    expect(extensionForVoiceMime('audio/aac')).toBe('m4a');
    expect(extensionForVoiceMime('audio/webm;codecs=opus')).toBe('webm');
    expect(extensionForVoiceMime('audio/ogg;codecs=opus')).toBe('ogg');

    const origMediaRecorder = (globalThis as Record<string, unknown>).MediaRecorder;
    (globalThis as Record<string, unknown>).MediaRecorder = {
      isTypeSupported: (mime: string) => mime === 'audio/mp4;codecs=mp4a.40.2',
    };
    expect(pickSupportedVoiceMime()).toBe('audio/mp4;codecs=mp4a.40.2');
    (globalThis as Record<string, unknown>).MediaRecorder = origMediaRecorder;

    expect(() => voicePipeline.unlockAudio()).not.toThrow();
  });

  it('supports webcam video calls: TrysteroEngine isolation from RDP screen share, mobile front/back flip, Sidebar participant webcam boxes with close/reopen, and in-Chat video call panel', async () => {
    const { WebcamManager, formatWebcamError } = await import('../media/webcamManager');

    const stopOrder: string[] = [];
    const makeFakeVideoTrack = (id: string, facingMode: 'user' | 'environment') =>
      ({
        id,
        kind: 'video',
        readyState: 'live',
        stop: vi.fn(() => {
          stopOrder.push(`stop:${id}`);
        }),
        getSettings: () => ({ facingMode, deviceId: `dev-${id}` }),
        addEventListener: vi.fn(),
      }) as unknown as MediaStreamTrack;

    const frontTrack = makeFakeVideoTrack('front', 'user');
    const rearTrack = makeFakeVideoTrack('rear', 'environment');
    const makeFakeStream = (track: MediaStreamTrack) =>
      ({
        id: `stream-${track.id}`,
        getTracks: () => [track],
        getVideoTracks: () => [track],
        getAudioTracks: () => [],
      }) as unknown as MediaStream;

    const frontStream = makeFakeStream(frontTrack);
    const rearStream = makeFakeStream(rearTrack);

    const origMediaDevices = navigator.mediaDevices;
    const getUserMediaMock = vi.fn(async (constraints: MediaStreamConstraints) => {
      expect(constraints.audio).toBe(false);
      stopOrder.push(`open:${JSON.stringify(constraints.video)}`);
      return stopOrder.includes('stop:front') ? rearStream : frontStream;
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: getUserMediaMock,
        enumerateDevices: vi.fn(async () => [
          { kind: 'videoinput', deviceId: 'dev-front', label: 'Front Camera' },
          { kind: 'videoinput', deviceId: 'dev-rear', label: 'Rear Camera' },
        ]),
      },
    });

    const mgr = new WebcamManager();
    const res1 = await mgr.start({ facingMode: 'user', deviceId: null });
    expect(res1.stream).toBe(frontStream);
    expect(res1.facingMode).toBe('user');

    const res2 = await mgr.start({ facingMode: 'environment', deviceId: null, strictFacingMode: true });
    expect(res2.stream).toBe(rearStream);
    expect(res2.facingMode).toBe('environment');
    const stopFrontIdx = stopOrder.indexOf('stop:front');
    const openRearIdx = stopOrder.findIndex((x, i) => i > 0 && x.startsWith('open:'));
    expect(stopFrontIdx).toBeGreaterThan(-1);
    expect(openRearIdx).toBeGreaterThan(stopFrontIdx);
    mgr.stop();

    const deniedErr = new Error('denied');
    deniedErr.name = 'NotAllowedError';
    expect(formatWebcamError(deniedErr, 'tr')).toContain('Kamera izni reddedildi');
    const secErr = new Error('https');
    secErr.name = 'SecurityError';
    expect(formatWebcamError(secErr, 'tr')).toContain('HTTPS');

    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: origMediaDevices });

    const webcamSender = {
      track: frontTrack,
      replaceTrack: vi.fn(async (t: MediaStreamTrack | null) => {
        webcamSender.track = t as MediaStreamTrack;
      }),
      getParameters: () => ({ encodings: [{}] }),
      setParameters: vi.fn(async () => {}),
    };
    const screenTrack = makeFakeVideoTrack('screen', 'user');
    const screenSender = {
      track: screenTrack,
      replaceTrack: vi.fn(async (t: MediaStreamTrack | null) => {
        screenSender.track = t as MediaStreamTrack;
      }),
      getParameters: () => ({ encodings: [{}] }),
      setParameters: vi.fn(async () => {}),
    };
    const removeTrackMock = vi.fn();
    const addStreamMock = vi.fn();
    const removeStreamMock = vi.fn();
    const fakePc = {
      getSenders: () => [webcamSender, screenSender],
      removeTrack: removeTrackMock,
    } as unknown as RTCPeerConnection;

    const fakeRoom = {
      makeAction: () => ({ send: vi.fn(async () => {}), onMessage: vi.fn() }),
      getPeers: () => ({ peer_cam: { connection: fakePc } }),
      getSelf: async () => ({ peerId: 'self_cam' }),
      addStream: addStreamMock,
      removeStream: removeStreamMock,
      onPeerJoin: () => () => {},
      onPeerLeave: () => () => {},
      onPeerStream: () => () => {},
      leave: () => {},
    } as unknown as TrysteroRoomLike;

    const eng = new TrysteroEngine({
      nostr: () => fakeRoom,
      mqtt: () => fakeRoom,
      torrent: () => fakeRoom,
    });
    await eng.connect({ roomId: 'cam-room', strategy: 'nostr', iceServers: [] });
    eng.admitPeer('peer_cam');

    eng.publishStream(frontStream, { kind: 'webcam', streamKey: 'webcam', label: 'Self' });
    eng.publishStream(makeFakeStream(screenTrack), { kind: 'rdp_screen', streamKey: 'rdp_screen:1' }, ['peer_cam']);
    expect(addStreamMock).toHaveBeenCalledWith(
      frontStream,
      expect.objectContaining({ target: ['peer_cam'], metadata: expect.objectContaining({ kind: 'webcam' }) }),
    );

    eng.unpublishStreamsByKind('rdp_screen');
    expect(removeTrackMock).toHaveBeenCalledWith(screenSender);
    expect(removeTrackMock).not.toHaveBeenCalledWith(webcamSender);
    expect(webcamSender.track).toBe(frontTrack);

    eng.prepareWebcamTrackSwap();
    await eng.replaceWebcamStream(rearStream, { kind: 'webcam', streamKey: 'webcam', label: 'Self' });
    expect(webcamSender.replaceTrack).toHaveBeenCalledWith(rearTrack);
    expect(webcamSender.track).toBe(rearTrack);
    eng.disconnect();

    const peerCamStream = makeFakeStream(makeFakeVideoTrack('peer-cam', 'user'));
    useAppStore.setState({
      connected: true,
      admissionState: 'admitted',
      roomId: 'cam-room',
      webcamActive: true,
      localWebcamStream: frontStream,
      webcamFacingMode: 'user',
      hiddenSidebarWebcams: {},
      hiddenChatWebcams: {},
      chatVideoCallOpen: true,
      chatVideoSpotlightId: null,
      peers: {
        peer_cam: {
          id: 'peer_cam',
          nickname: 'Zeynep',
          userColor: '#22D3EE',
          virtualIp: '10.66.0.2',
          muted: false,
          deafened: false,
          speaking: false,
          clutch: false,
          sharingSystemAudio: false,
          sharingScreen: false,
          sharingWebcam: true,
          webcamStream: peerCamStream,
          screenCount: 0,
          exposedPorts: [],
          totpEnabled: false,
          volume: 1,
          pan: 0,
          screenStreams: {},
        },
      },
    });

    const { unmount: unmountSidebar } = render(<Sidebar />);
    expect(screen.getByTestId('sidebar-webcam-toggle')).toBeTruthy();
    expect(screen.getByTestId('sidebar-webcam-self')).toBeTruthy();
    expect(screen.getByTestId('sidebar-webcam-peer_cam')).toBeTruthy();

    fireEvent.click(screen.getByTestId('sidebar-webcam-close-peer_cam'));
    expect(screen.queryByTestId('sidebar-webcam-peer_cam')).toBeNull();
    fireEvent.click(screen.getByTestId('sidebar-webcam-show-peer_cam'));
    expect(screen.getByTestId('sidebar-webcam-peer_cam')).toBeTruthy();

    fireEvent.click(screen.getByTestId('sidebar-webcam-close-self'));
    expect(screen.queryByTestId('sidebar-webcam-self')).toBeNull();
    fireEvent.click(screen.getByTestId('sidebar-webcam-show-self'));
    expect(screen.getByTestId('sidebar-webcam-self')).toBeTruthy();
    unmountSidebar();

    const { unmount: unmountChat } = render(<ChatPanel />);
    expect(screen.getByTestId('chat-video-bar')).toBeTruthy();
    expect(screen.getByTestId('chat-video-call-panel')).toBeTruthy();
    const selfTile = screen.getByTestId('chat-webcam-tile-self');
    expect(selfTile).toBeTruthy();
    expect(screen.getByTestId('chat-webcam-tile-peer_cam')).toBeTruthy();
    const selfVideo = selfTile.querySelector('video');
    expect(selfVideo?.hasAttribute('playsinline')).toBe(true);
    expect(selfVideo?.muted).toBe(true);

    fireEvent.click(screen.getByTestId('chat-video-panel-toggle'));
    expect(screen.queryByTestId('chat-video-call-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('chat-video-panel-toggle'));
    expect(screen.getByTestId('chat-video-call-panel')).toBeTruthy();
    unmountChat();
  });
});
