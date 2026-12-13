import type { PreferredVideoCodec, RdpInputEvent, ScreenQualityPreset } from '../bridge/tauri';
import type { NetworkHealthStats } from '../net/trysteroEngine';

export type ConcreteVideoCodec = 'h265' | 'h264' | 'vp9' | 'av1' | 'vp8';

export interface CodecTuningProfile {
  codec: ConcreteVideoCodec;
  /** Relative bitrate efficiency vs H.264 baseline (1.0). */
  bitrateScale: number;
  /** Mud-proof minimum bitrate (Kbps) for 1080p single-monitor desktop text clarity. */
  minBitrate1080pKbps: number;
  /** Safe max FPS cap factoring CPU/HW encoder load & multi-monitor concurrency. */
  maxFpsCap: number;
  /** WebRTC temporal scalability mode (L1T2 gives packet-loss immunity on 100ms WAN). */
  scalabilityMode: 'L1T1' | 'L1T2';
  /** Preferred WebRTC degradationPreference for crisp desktop text vs smooth motion. */
  degradationPreference: RTCDegradationPreference;
  /** Recommended SDP x-google-start-bitrate (Kbps). */
  sdpStartKbps: number;
  /** Recommended MediaStreamTrack.contentHint for Chromium WebRTC encoders. */
  contentHint: 'detail' | 'motion';
}

export interface PerSenderWebRtcEncoding {
  codec: ConcreteVideoCodec;
  maxBitrateBps: number;
  maxFramerate: number;
  scaleResolutionDownBy: number;
  scalabilityMode: 'L1T1' | 'L1T2';
  degradationPreference: RTCDegradationPreference;
  contentHint: 'detail' | 'motion';
}

/**
 * Returns optimal per-codec tuning parameters for H.265, H.264, VP9, AV1, and VP8
 * tailored for single/multi-monitor setups and LAN / ~50ms WAN / ~100ms+ WAN links.
 */
export function getCodecTuningProfile(
  codec: PreferredVideoCodec = 'auto',
  screenCount = 1,
  rttMs = 50,
  presetId: ScreenQualityPreset = 'smooth',
): CodecTuningProfile {
  const concrete: ConcreteVideoCodec = codec === 'auto' ? 'h265' : codec;
  const screens = Math.max(1, screenCount);
  const safeRtt = Math.max(0, Number.isFinite(rttMs) ? rttMs : 50);
  const isLan = safeRtt < 15;
  const isHighRtt = safeRtt >= 80;
  const isSharpPreset = presetId === 'text_15' || presetId === 'sharp' || presetId === 'eco';

  switch (concrete) {
    case 'h265':
      return {
        codec: 'h265',
        bitrateScale: 0.82,
        minBitrate1080pKbps: 1800,
        maxFpsCap: 60,
        scalabilityMode: 'L1T1',
        degradationPreference: 'maintain-resolution',
        sdpStartKbps: isLan ? 5000 : isHighRtt ? 2800 : 3000,
        contentHint: isSharpPreset ? 'detail' : 'motion',
      };
    case 'h264':
      return {
        codec: 'h264',
        bitrateScale: 1.0,
        minBitrate1080pKbps: 2200,
        maxFpsCap: 60,
        scalabilityMode: 'L1T2',
        degradationPreference: isSharpPreset || isHighRtt ? 'maintain-resolution' : 'balanced',
        sdpStartKbps: isLan ? 5800 : isHighRtt ? 2600 : 2800,
        contentHint: isSharpPreset ? 'detail' : 'motion',
      };
    case 'vp9':
      // VP9 + L1T2 temporal layers + 'detail' (VP9E_CONTENT_SCREEN) excels on 100ms WAN desktops!
      return {
        codec: 'vp9',
        bitrateScale: 0.8,
        minBitrate1080pKbps: 1650,
        maxFpsCap: screens >= 2 ? 45 : 60,
        scalabilityMode: 'L1T2',
        degradationPreference: 'maintain-resolution',
        sdpStartKbps: isLan ? 4600 : isHighRtt ? 2400 : 2600,
        contentHint: 'detail',
      };
    case 'av1':
      // Software libaom-av1 pins CPU if pushed at 2x 1080p60: cap to 30fps (dual) / 45fps (single)
      // with L1T2 + 'detail' (AOM_CONTENT_SCREEN IntraBC/palette) for ultra-sharp low-bitrate desktop!
      return {
        codec: 'av1',
        bitrateScale: 0.7,
        minBitrate1080pKbps: 1400,
        maxFpsCap: screens >= 2 ? 30 : 45,
        scalabilityMode: 'L1T2',
        degradationPreference: 'maintain-resolution',
        sdpStartKbps: isLan ? 4000 : isHighRtt ? 2100 : 2300,
        contentHint: 'detail',
      };
    case 'vp8':
      // VP8 needs ~22% more bitrate headroom to stay crisp on desktop UI + L1T2 for 100ms loss resilience
      return {
        codec: 'vp8',
        bitrateScale: 1.22,
        minBitrate1080pKbps: 2600,
        maxFpsCap: screens >= 2 ? 45 : 60,
        scalabilityMode: 'L1T2',
        degradationPreference: 'maintain-framerate',
        sdpStartKbps: isLan ? 6400 : isHighRtt ? 3000 : 3400,
        contentHint: 'motion',
      };
  }
}

/**
 * Computes exact per-RTCRtpSender WebRTC encoding parameters for any codec + monitor count.
 * Splits total bitrate across simultaneous monitors (`1/sqrt(N)`) so 2 monitors never double upload,
 * respects each codec's bitrate efficiency & CPU FPS cap, and keeps mud-proof text floors.
 */
export function computePerSenderWebRtcEncoding(params: {
  codec: PreferredVideoCodec;
  baseMaxBitrateBps: number;
  baseMaxFramerate: number;
  scaleResolutionDownBy: number;
  videoSenderCount?: number;
  rttMs?: number;
  presetId?: ScreenQualityPreset;
}): PerSenderWebRtcEncoding {
  const senders = Math.max(1, params.videoSenderCount ?? 1);
  const presetId = params.presetId ?? 'smooth';
  const rttMs = params.rttMs ?? 50;
  const profile = getCodecTuningProfile(params.codec, senders, rttMs, presetId);

  const resFactor = presetId === 'ultra' ? 1.42 : presetId === 'eco' ? 0.62 : 1.0;
  const scaledTotalBps = Math.round(Math.max(1_000_000, params.baseMaxBitrateBps) * profile.bitrateScale);
  const perSenderRaw = Math.round(scaledTotalBps / Math.sqrt(senders));
  const minFloorBps = Math.max(
    900_000,
    Math.round((profile.minBitrate1080pKbps * 1000 * resFactor) / Math.sqrt(senders)),
  );
  const maxCeilBps = Math.round(20_000_000 * profile.bitrateScale);

  // Respect severe congestion tier if baseMaxBitrateBps is already explicitly below floor
  const effectiveFloor = Math.min(minFloorBps, scaledTotalBps);
  const maxBitrateBps = Math.max(effectiveFloor, Math.min(maxCeilBps, perSenderRaw));
  const maxFramerate = Math.max(10, Math.min(params.baseMaxFramerate, profile.maxFpsCap));

  return {
    codec: profile.codec,
    maxBitrateBps,
    maxFramerate,
    scaleResolutionDownBy: Math.max(1.0, params.scaleResolutionDownBy),
    scalabilityMode: profile.scalabilityMode,
    degradationPreference: profile.degradationPreference,
    contentHint: profile.contentHint,
  };
}

export interface VideoBounds {
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  videoWidth: number;
  videoHeight: number;
}

export interface QualityPresetConfig {
  id: ScreenQualityPreset;
  label: string;
  fps: number;
  maxWidth: number;
  jpegQuality: number;
  maxBitrateBps: number;
  startBitrateKbps: number;
}

export const SCREEN_QUALITY_PRESETS: Record<ScreenQualityPreset, QualityPresetConfig> = {
  text_15: {
    id: 'text_15',
    label: 'Metin / Ofis · Doğal 1440p (Ultra Net Yazı)',
    fps: 15,
    maxWidth: 2560,
    jpegQuality: 77,
    maxBitrateBps: 4_500_000,
    startBitrateKbps: 3200,
  },
  sharp: {
    id: 'sharp',
    label: 'Keskin · 1080p',
    fps: 45,
    maxWidth: 1920,
    jpegQuality: 77,
    maxBitrateBps: 8_500_000,
    startBitrateKbps: 2200,
  },
  smooth: {
    id: 'smooth',
    label: 'Akıcı · 1080p60',
    fps: 60,
    maxWidth: 1920,
    jpegQuality: 77,
    maxBitrateBps: 12_000_000,
    startBitrateKbps: 2400,
  },
  best_motion: {
    id: 'best_motion',
    label: 'En İyi Kalite · 1080p60 (4-5 Mbps)',
    fps: 60,
    maxWidth: 1920,
    jpegQuality: 77,
    maxBitrateBps: 5_000_000,
    startBitrateKbps: 4500,
  },
  gaming: {
    id: 'gaming',
    label: 'Oyun Modu · 1080p60 (8-12 Mbps)',
    fps: 60,
    maxWidth: 1920,
    jpegQuality: 77,
    maxBitrateBps: 14_000_000,
    startBitrateKbps: 8500,
  },
  ultra: {
    id: 'ultra',
    label: 'Ultra · 1440p60',
    fps: 60,
    maxWidth: 2560,
    jpegQuality: 77,
    maxBitrateBps: 16_000_000,
    startBitrateKbps: 3000,
  },
  eco: {
    id: 'eco',
    label: 'Tasarruf · 720p',
    fps: 30,
    maxWidth: 1280,
    jpegQuality: 77,
    maxBitrateBps: 2_800_000,
    startBitrateKbps: 1200,
  },
};

export interface InitialStreamProfile {
  bitrateKbps: number;
  fps: number;
  maxWidth: number;
  jpegQuality: number;
  reason: string;
}

/**
 * Picks a zero-bufferbloat starting bitrate/FPS/resolution from live ICE RTT + available bandwidth
 * BEFORE Frame 0 is encoded — safe even on 5 Mbps upload links at 50 ms ping, while ramping up smoothly
 * when real uplink headroom exists!
 */
export function computeInitialStreamProfile(params: {
  rttMs: number;
  availableBitrateKbps: number;
  packetLossPct?: number;
  codec: 'h264' | 'h265';
  viewerCount?: number;
  screenCount?: number;
  presetId?: ScreenQualityPreset;
}): InitialStreamProfile {
  const preset = getQualityPreset(params.presetId ?? 'smooth');
  const rtt = Math.max(0, Number.isFinite(params.rttMs) ? params.rttMs : 50);
  const avail = Math.max(0, Number.isFinite(params.availableBitrateKbps) ? params.availableBitrateKbps : 0);
  const loss = Math.max(0, params.packetLossPct ?? 0);
  const viewers = Math.max(1, params.viewerCount ?? 1);
  const screens = Math.max(1, params.screenCount ?? 1);
  const isText15 = preset.id === 'text_15';
  const isBestMotion = preset.id === 'best_motion';
  const isGaming = preset.id === 'gaming';
  // For best_motion & text_15, keep total link budget cleanly inside 3-5 Mbps!
  const multiScreenBoost = isBestMotion || isText15
    ? 1.0
    : screens >= 2
      ? Math.min(1.25, 1 + 0.12 * (screens - 1))
      : 1.0;

  let baseKbps: number;
  let fps: number;
  // Lock resolution to the user's chosen preset (NEVER auto-drop 1080p->720p on normal WAN ping!)
  const maxWidth = preset.maxWidth;
  let reason: string;

  if (isText15) {
    // 15 FPS Ultra-Sharp Office/Text mode: 4x more bits per frame at the exact same bitrate -> razor-sharp Windows ClearType fonts!
    baseKbps =
      rtt < 15
        ? 4500
        : loss >= 4 || rtt >= 240
          ? 2400
          : params.codec === 'h265'
            ? 3200
            : 3600;
    fps = 15;
    reason = 'office_text_15fps_sharp';
  } else if (loss >= 4 || rtt >= 240 || (avail > 0 && avail < 1800)) {
    baseKbps = isGaming ? 3200 : isBestMotion ? 2200 : params.codec === 'h265' ? 1900 : 1800;
    fps = isGaming ? Math.min(45, preset.fps) : Math.min(30, preset.fps);
    reason = 'slow_wan_safe_start';
  } else if (rtt < 15 && loss < 0.5 && (avail === 0 || avail >= 8000)) {
    // LAN (<15ms): start crisp and fast (keep best_motion inside its 4-5 Mbps envelope; unlock Gaming to 12-14 Mbps!)
    baseKbps = isGaming
      ? params.codec === 'h265'
        ? 12_000
        : 14_000
      : isBestMotion
        ? params.codec === 'h265'
          ? 4800
          : 5000
        : params.codec === 'h265'
          ? 5500
          : 6000;
    fps = preset.fps;
    reason = isGaming ? 'lan_gaming_start' : isBestMotion ? 'lan_best_motion_start' : 'lan_fast_start';
  } else if (rtt >= 165 || loss >= 2) {
    // High-latency / lossy WAN: keep 1080p sharp (Gaming preserves 60 FPS with 5 Mbps!)
    baseKbps = isGaming ? 5000 : isBestMotion ? 3400 : 2400;
    fps = isGaming ? preset.fps : Math.min(45, preset.fps);
    reason = isGaming
      ? 'high_ping_gaming_start'
      : isBestMotion
        ? 'high_ping_best_motion_start'
        : 'high_ping_wan_safe_start';
  } else if (isGaming) {
    // Dedicated High-Bandwidth Gaming Mode on WAN:
    // - On <100ms WAN: start immediately at 8.0-9.5 Mbps @ 1080p60!
    // - On >=100ms higher-RTT WAN (e.g. 125ms): start bufferbloat-free at 5.0-5.5 Mbps and ramp fast up to 12-14 Mbps!
    baseKbps =
      rtt >= 100
        ? params.codec === 'h265'
          ? 5000
          : 5500
        : params.codec === 'h265'
          ? 8000
          : 9500;
    fps = preset.fps;
    reason = 'wan_gaming_start';
  } else if (isBestMotion) {
    // Dedicated 4-5 Mbps High-Motion WAN preset:
    // - On <100ms WAN: start right at 4.5-4.7 Mbps @ 1080p60!
    // - On >=100ms higher-RTT WAN: start bufferbloat-free at 3.8-4.0 Mbps and ramp cleanly up to 5.0 Mbps!
    baseKbps =
      rtt >= 100
        ? params.codec === 'h265'
          ? 3800
          : 4000
        : params.codec === 'h265'
          ? 4500
          : 4700;
    fps = preset.fps;
    reason = 'wan_best_motion_start';
  } else {
    // Typical WAN (15-165 ms ping, including 50ms 5 Mbps links AND 110ms cross-region WAN!):
    // H.265 starts crisp at 2900 kbps @ 60fps; H.264 starts safely at 2400 kbps @ 60fps
    baseKbps = params.codec === 'h265' ? 2900 : 2400;
    fps = preset.fps;
    reason = 'wan_50ms_safe_start';
  }

  // Respect measured WebRTC availableOutgoingBitrate ONLY when explicitly probed (>600 kbps)
  if (avail > 600) {
    const safeCapFromProbe = Math.round(avail * 0.78);
    baseKbps = Math.min(baseKbps, Math.max(1200, safeCapFromProbe));
  }

  // Share upload headroom fairly across multiple viewers (and gently lift total budget for multi-monitor split)
  const perViewerKbps = Math.round((baseKbps * multiScreenBoost) / Math.sqrt(viewers));
  const minFloorBase =
    viewers > 1
      ? 1200
      : isGaming
        ? params.codec === 'h265'
          ? 4500
          : 5200
        : isBestMotion
          ? params.codec === 'h265'
            ? 2800
            : 3000
          : preset.maxWidth >= 2560
            ? params.codec === 'h265'
              ? 2400
              : 3000
            : preset.maxWidth >= 1920
              ? params.codec === 'h265'
                ? 1800
                : 2000
              : 1100;
  const minFloor = screens >= 2 && !isBestMotion ? Math.round(minFloorBase * 1.2) : minFloorBase;
  const maxStartCap = isGaming
    ? params.codec === 'h265'
      ? 16_000
      : 18_000
    : isBestMotion
      ? params.codec === 'h265'
        ? 5000
        : 5200
      : Math.round(preset.maxBitrateBps / 1000);

  return {
    bitrateKbps: Math.max(minFloor, Math.min(maxStartCap, perViewerKbps)),
    fps,
    maxWidth,
    jpegQuality: preset.jpegQuality,
    reason,
  };
}

export interface LowLatencyRateState {
  currentBitrateKbps: number;
  targetFps: number;
  targetMaxWidth: number;
  baselineRttMs: number;
  softCeilingKbps: number | null;
  cleanStreak: number;
  smoothedRttMs?: number;
  congestionStreak?: number;
}

/**
 * BDP-aware, hysteresis-stabilized AIMD congestion controller for `hypo-llv` GPU video.
 * - Locks resolution (`targetMaxWidth = preset.maxWidth`) to eliminate mid-stream encoder resets & zoom glitches!
 * - Enforces mud-proof minimum bitrate floors (1800+ kbps for 1080p H.265) so text never blurs into soup!
 * - Uses BDP-scaled SCTP queue thresholds + relative RTT inflation + multi-tick hysteresis so 110ms WAN
 *   links stay rock-solid instead of oscillating every second.
 */
export function stepLowLatencyRateControl(
  prev: LowLatencyRateState,
  input: {
    rttMs: number;
    packetLossPct: number;
    availableBitrateKbps: number;
    bufferedBytesMax: number;
    droppedDeltaFrames: number;
    actualUploadKbps: number;
    viewerCount: number;
    screenCount?: number;
    codec: 'h264' | 'h265';
    presetId?: ScreenQualityPreset;
  },
): LowLatencyRateState {
  const preset = getQualityPreset(input.presetId ?? 'smooth');
  const isText15 = preset.id === 'text_15';
  const isBestMotion = preset.id === 'best_motion';
  const isGaming = preset.id === 'gaming';
  const codecFactor = input.codec === 'h265' ? 0.85 : 1.0;
  const viewers = Math.max(1, input.viewerCount);
  const screens = Math.max(1, input.screenCount ?? 1);
  const isLanLink = input.rttMs > 0 && input.rttMs < 15;
  // - `gaming`: 12 Mbps H.265 / 14 Mbps H.264 on WAN, up to 16/18 Mbps on LAN!
  // - `best_motion`: exact 4-5 Mbps ceiling (5000 H.265 / 5200 H.264).
  // - `text_15`: 15 FPS ultra-sharp text mode (4500 H.265 / 5000 H.264 -> 4x bits/frame!).
  const absMaxKbps = isGaming
    ? isLanLink
      ? input.codec === 'h265'
        ? 16_000
        : 18_000
      : input.codec === 'h265'
        ? 12_000
        : 14_000
    : isBestMotion
      ? input.codec === 'h265'
        ? 5000
        : 5200
      : isText15
        ? input.codec === 'h265'
          ? 4500
          : 5000
        : Math.round((preset.maxBitrateBps / 1000) * codecFactor);

  // Congestion-safe, mud-proof quality floors: NEVER trap `gaming`/`best_motion` above real link capacity,
  // while keeping 1080p H.265 >= 1800 kbps (sharp text, zero mud, and 900+900=1800 kbps easily fits 125ms WAN!)
  const baseMinKbps =
    preset.maxWidth >= 2560
      ? input.codec === 'h265'
        ? 2400
        : 3000
      : preset.maxWidth >= 1920
        ? input.codec === 'h265'
          ? 1800
          : 2200
        : input.codec === 'h265'
          ? 1100
          : 1400;
  const screenAdjustedMin = screens >= 2 && !isBestMotion && !isGaming ? Math.round(baseMinKbps * 1.15) : baseMinKbps;
  const minKbps =
    viewers > 1 ? Math.max(1200, Math.round(screenAdjustedMin / Math.sqrt(viewers))) : screenAdjustedMin;

  // Smooth RTT via EWMA + slow baseline tracking so normal 110ms WAN jitter never panics ABR
  const rawRtt = Math.max(0, input.rttMs);
  const prevSmoothed = prev.smoothedRttMs && prev.smoothedRttMs > 0 ? prev.smoothedRttMs : rawRtt;
  const smoothedRttMs = rawRtt > 0 ? prevSmoothed * 0.5 + rawRtt * 0.5 : prevSmoothed;

  let baselineRttMs = prev.baselineRttMs;
  if (rawRtt > 0) {
    if (baselineRttMs <= 0 || rawRtt < baselineRttMs) {
      baselineRttMs = rawRtt;
    } else {
      baselineRttMs = baselineRttMs * 0.97 + rawRtt * 0.03;
    }
  }
  const rttInflationMs =
    smoothedRttMs > 0 && baselineRttMs > 0 ? Math.max(0, smoothedRttMs - baselineRttMs) : 0;

  // BDP-aware SCTP buffer thresholds: at 110ms RTT & 4 Mbps, BDP = 55KB so a 70KB IDR is healthy!
  // Multi-monitor streams share the same hypo-llv socket (staggered IDRs), so scale buffer floor
  // cleanly (75KB single-monitor, ~125KB dual-monitor) to match measured live IDR+P occupancy!
  const effRttMs = Math.max(25, Math.min(250, baselineRttMs || rawRtt || 50));
  const screenBdpScale = screens >= 2 ? 1 + 0.4 * Math.min(2, screens - 1) : 1.0;
  const bdpBytes = Math.round(((prev.currentBitrateKbps * 125 * effRttMs) / 1000) * screenBdpScale);
  const mildFloorBytes = screens >= 2 ? Math.round(75_000 * (1 + 0.65 * Math.min(2, screens - 1))) : 75_000;
  const severeFloorBytes = screens >= 2 ? Math.round(220_000 * (1 + 0.55 * Math.min(2, screens - 1))) : 220_000;
  const mildBufferBytes = Math.max(mildFloorBytes, Math.round(bdpBytes * 2.2));
  const severeBufferBytes = Math.max(severeFloorBytes, Math.round(bdpBytes * 4.5));

  // Relative RTT inflation thresholds: at 50ms -> +28ms; at 110ms -> +39ms (ignores normal WAN jitter!)
  const mildRttThreshold = Math.max(28, Math.round(baselineRttMs * 0.35));
  const severeRttThreshold = Math.max(75, Math.round(baselineRttMs * 0.85));

  const hardSevere =
    input.packetLossPct >= 5 ||
    input.droppedDeltaFrames >= 4 ||
    input.bufferedBytesMax >= severeBufferBytes ||
    rttInflationMs >= severeRttThreshold ||
    smoothedRttMs >= 280;

  const hardMild =
    !hardSevere &&
    (input.packetLossPct >= 2.0 ||
      input.droppedDeltaFrames >= 1 ||
      input.bufferedBytesMax >= mildBufferBytes);

  const rttOnlyMild = !hardSevere && !hardMild && rttInflationMs >= mildRttThreshold;
  let congestionStreak = prev.congestionStreak ?? 0;
  if (hardSevere || hardMild || rttOnlyMild) {
    congestionStreak += 1;
  } else {
    congestionStreak = 0;
  }

  // Require 3 consecutive ticks for pure RTT-only jitter spikes; react immediately to real buffer/drop/loss
  const severeCongestion = hardSevere;
  const mildCongestion = hardMild || (rttOnlyMild && congestionStreak >= 3);

  let nextBitrate = prev.currentBitrateKbps;
  let nextFps = prev.targetFps;
  // ALWAYS lock resolution to preset.maxWidth (zero 1080p<->720p ping-pong, zero encoder teardown!)
  const nextMaxWidth = preset.maxWidth;
  let softCeilingKbps = prev.softCeilingKbps;
  let cleanStreak = prev.cleanStreak;

  const fps45DropKbps = input.codec === 'h265' ? 2100 : 2500;
  const fps30DropKbps = input.codec === 'h265' ? 1850 : 2250;

  if (severeCongestion) {
    // Fast anti-bufferbloat snap-down: align immediately with actual drained link throughput so 60 FPS recovers in 1s!
    const measuredCap =
      input.droppedDeltaFrames >= 2 && input.actualUploadKbps >= minKbps
        ? Math.round(input.actualUploadKbps * 0.9)
        : prev.currentBitrateKbps;
    const observedCap = Math.max(minKbps, Math.min(Math.round(prev.currentBitrateKbps * 0.84), measuredCap));
    softCeilingKbps = softCeilingKbps ? Math.min(softCeilingKbps, observedCap) : observedCap;
    nextBitrate = Math.max(minKbps, Math.min(Math.round(prev.currentBitrateKbps * 0.76), measuredCap));
    if (nextBitrate <= fps30DropKbps) nextFps = Math.min(30, preset.fps);
    else if (nextBitrate <= fps45DropKbps) nextFps = Math.min(45, preset.fps);
    cleanStreak = 0;
  } else if (mildCongestion) {
    const observedCap = Math.max(minKbps, Math.round(prev.currentBitrateKbps * 0.92));
    softCeilingKbps = softCeilingKbps ? Math.min(softCeilingKbps, observedCap) : observedCap;
    nextBitrate = Math.max(minKbps, Math.round(prev.currentBitrateKbps * 0.86));
    if (nextBitrate <= fps30DropKbps) nextFps = Math.min(30, preset.fps);
    else if (nextBitrate <= fps45DropKbps) nextFps = Math.min(45, preset.fps);
    cleanStreak = 0;
  } else {
    cleanStreak += 1;
    // Gently probe upward ONLY when stream is actively pushing traffic and cleanly stable.
    // For `gaming` & `best_motion`, recover smoothly back toward target bandwidth even during intermittent motion!
    const probeThresholdRatio =
      isGaming && prev.currentBitrateKbps < 9000
        ? 0.2
        : isBestMotion && prev.currentBitrateKbps < 4500
          ? 0.25
          : 0.45;
    const activelyPushing = input.actualUploadKbps >= prev.currentBitrateKbps * probeThresholdRatio;
    if (cleanStreak >= 3 && activelyPushing) {
      const stepPct = rawRtt < 20 || isGaming ? 1.15 : 1.1;
      let candidate = Math.round(prev.currentBitrateKbps * stepPct + 150);
      // Hold learned soft ceiling for 30 clean seconds before gently re-probing (+6%) to prevent periodic quality breathing
      if (softCeilingKbps && cleanStreak < 30) {
        candidate = Math.min(candidate, softCeilingKbps);
      } else if (softCeilingKbps && cleanStreak >= 30) {
        softCeilingKbps = Math.min(absMaxKbps, Math.round(softCeilingKbps * 1.06));
        candidate = Math.min(candidate, softCeilingKbps);
        cleanStreak = 3;
      }
      // Only respect RTP GCC cap when explicitly supplied (>1200 kbps); hypo-llv passes 0
      if (input.availableBitrateKbps > 1200) {
        const gccPerViewer = Math.round((input.availableBitrateKbps * 0.85) / viewers);
        candidate = Math.min(candidate, Math.max(minKbps, gccPerViewer));
      }
      nextBitrate = Math.max(minKbps, Math.min(absMaxKbps, candidate));
    }
    // Schmitt-trigger FPS recovery hysteresis (+350 kbps above drop threshold + 4 clean ticks)
    if (cleanStreak >= 4) {
      if (nextFps < preset.fps && nextBitrate >= fps45DropKbps + 400) {
        nextFps = preset.fps;
      } else if (nextFps < Math.min(45, preset.fps) && nextBitrate >= fps30DropKbps + 350) {
        nextFps = Math.min(45, preset.fps);
      }
    }
  }

  return {
    currentBitrateKbps: Math.max(minKbps, Math.min(absMaxKbps, nextBitrate)),
    targetFps: isText15 ? 15 : nextFps,
    targetMaxWidth: nextMaxWidth,
    baselineRttMs,
    softCeilingKbps,
    cleanStreak,
    smoothedRttMs,
    congestionStreak,
  };
}

export function getQualityPreset(preset?: ScreenQualityPreset): QualityPresetConfig {
  return SCREEN_QUALITY_PRESETS[preset ?? 'smooth'] ?? SCREEN_QUALITY_PRESETS.smooth;
}

export interface AdaptiveStreamTier {
  name: 'ultra' | 'high' | 'balanced' | 'eco' | 'low';
  label: string;
  maxBitrateBps: number;
  maxFramerate: number;
  scaleResolutionDownBy: number;
  captureMaxWidth: number;
  captureQuality: number;
}

export interface AdaptivePlayoutTarget {
  profile: 'lan' | 'wan_50ms' | 'wan_high_jitter';
  bufferMs: number;
  webrtcJitterTargetMs: number;
  reassemblyTimeoutMs: number;
  reorderGraceMs: number;
  pliMinIntervalMs: number;
}

/**
 * Computes optimal client micro-jitter playout buffer, WebRTC receiver jitterBufferTarget,
 * and unordered-SCTP reassembly/PLI recovery timers tuned for LAN (<15ms), ~50ms WAN,
 * and higher-RTT WAN (~110ms) without firing duplicate PLIs inside 1 RTT.
 */
export function computeAdaptivePlayoutTarget(
  rttMs: number,
  jitterMs: number,
  packetLossPct: number,
): AdaptivePlayoutTarget {
  const safeRtt = Math.max(0, Number.isFinite(rttMs) ? rttMs : 0);
  const safeJitter = Math.max(0, Number.isFinite(jitterMs) ? jitterMs : 0);
  const safeLoss = Math.max(0, Number.isFinite(packetLossPct) ? packetLossPct : 0);

  if (safeRtt < 15 && safeJitter < 3 && safeLoss < 0.5) {
    return {
      profile: 'lan',
      bufferMs: 0,
      webrtcJitterTargetMs: 0,
      reassemblyTimeoutMs: 24,
      reorderGraceMs: 4,
      pliMinIntervalMs: 60,
    };
  }

  if (safeRtt <= 80 && safeLoss < 2.0 && safeJitter <= 12) {
    // Target ~50 ms WAN sweet spot: 0ms immediate GPU blit on VideoDecoder.output (no VSync skipping!),
    // while giving multi-fragment high-motion frames enough reassembly/reorder headroom for BOTH
    // 0-RTT Balanced XOR-FEC AND 1-RTT `maxRetransmits: 1` SCTP recovery without premature eviction!
    return {
      profile: 'wan_50ms',
      bufferMs: 0,
      webrtcJitterTargetMs: Math.max(8, Math.min(16, Math.round(safeJitter * 1.4 + 4))),
      reassemblyTimeoutMs: Math.max(70, Math.min(130, Math.round(safeRtt * 1.35 + 25))),
      reorderGraceMs: Math.max(18, Math.min(32, Math.round(safeJitter * 1.5 + 16))),
      pliMinIntervalMs: Math.max(130, Math.min(220, Math.round(safeRtt * 2.2 + 30))),
    };
  }

  // Higher-RTT / jittery WAN (>80 ms RTT, e.g. ~110 ms): single-slot rAF coalesce (14-24ms),
  // generous reassembly & reorder grace so multi-fragment scene changes never trigger false freezes,
  // and PLI interval >= 2.3x RTT so duplicate keyframes are never requested mid-flight!
  const bufferMs = Math.max(
    14,
    Math.min(24, Math.round(safeJitter * 1.4 + safeLoss * 2.0 + 6)),
  );
  return {
    profile: 'wan_high_jitter',
    bufferMs,
    webrtcJitterTargetMs: Math.max(18, Math.min(35, bufferMs + 5)),
    reassemblyTimeoutMs: Math.max(95, Math.min(180, Math.round(safeRtt * 1.3 + 25))),
    reorderGraceMs: Math.max(24, Math.min(42, Math.round(safeJitter * 1.5 + 18))),
    pliMinIntervalMs: Math.max(240, Math.min(480, Math.round(safeRtt * 2.3 + 40))),
  };
}

/**
 * Selects optimal FPS and bitrate dynamically without falling into a GCC startup/idle throttle trap.
 * Tuned for 2 ms LAN (16-20 Mbps), ~50 ms WAN (8-14 Mbps H.264 / 5-9 Mbps H.265), and congested WAN.
 */
export function computeAdaptiveTier(
  stats: NetworkHealthStats,
  maxDesiredFps = 60,
  presetId: ScreenQualityPreset = 'smooth',
): AdaptiveStreamTier {
  const preset = getQualityPreset(presetId);
  const desiredFps = Math.min(maxDesiredFps, preset.fps);
  const { rttMs, packetLossPct, availableBitrateKbps, uploadKbps } = stats;
  const activeUpload = uploadKbps > 400;

  if (
    packetLossPct >= 8 ||
    rttMs >= 260 ||
    (activeUpload && availableBitrateKbps > 0 && availableBitrateKbps < 900)
  ) {
    return {
      name: 'low',
      label: 'Düşük Ağ (720p · 15 FPS)',
      maxBitrateBps: 1_500_000,
      maxFramerate: Math.min(15, desiredFps),
      scaleResolutionDownBy: 1.5,
      captureMaxWidth: Math.min(1280, preset.maxWidth),
      captureQuality: 77,
    };
  }
  if (
    packetLossPct >= 4 ||
    rttMs >= 165 ||
    (activeUpload && availableBitrateKbps > 0 && availableBitrateKbps < 2200)
  ) {
    return {
      name: 'eco',
      label: 'Dengeli (1080p · 30 FPS)',
      maxBitrateBps: Math.min(3_500_000, preset.maxBitrateBps),
      maxFramerate: Math.min(30, desiredFps),
      scaleResolutionDownBy: 1.0,
      captureMaxWidth: preset.maxWidth,
      captureQuality: 77,
    };
  }
  if (
    packetLossPct >= 3 ||
    rttMs >= 145 ||
    (activeUpload && availableBitrateKbps > 0 && availableBitrateKbps < 3200)
  ) {
    return {
      name: 'balanced',
      label: `Yüksek (${Math.min(45, desiredFps)} FPS)`,
      maxBitrateBps: Math.min(6_000_000, preset.maxBitrateBps),
      maxFramerate: Math.min(45, desiredFps),
      scaleResolutionDownBy: 1.0,
      captureMaxWidth: preset.maxWidth,
      captureQuality: 77,
    };
  }
  if (rttMs < 15 && packetLossPct < 0.5 && (availableBitrateKbps >= 8000 || !activeUpload)) {
    // LAN (<15ms): maximum crispness ceiling (keep best_motion strictly within its 5 Mbps budget!)
    return {
      name: 'ultra',
      label: `${preset.label} · LAN`,
      maxBitrateBps:
        preset.id === 'best_motion' ? preset.maxBitrateBps : Math.round(preset.maxBitrateBps * 1.25),
      maxFramerate: desiredFps,
      scaleResolutionDownBy: 1.0,
      captureMaxWidth: preset.maxWidth,
      captureQuality: preset.jpegQuality,
    };
  }
  if (rttMs <= 75 && packetLossPct < 1.0) {
    // Target ~50ms WAN sweet spot: full 60 FPS with generous VBR ceiling
    return {
      name: 'ultra',
      label: `${preset.label}`,
      maxBitrateBps: preset.maxBitrateBps,
      maxFramerate: desiredFps,
      scaleResolutionDownBy: 1.0,
      captureMaxWidth: preset.maxWidth,
      captureQuality: preset.jpegQuality,
    };
  }
  return {
    name: 'high',
    label: `${preset.label}`,
    maxBitrateBps:
      preset.id === 'best_motion'
        ? Math.min(preset.maxBitrateBps, 4_600_000)
        : Math.round(preset.maxBitrateBps * 0.8),
    maxFramerate: desiredFps,
    scaleResolutionDownBy: 1.0,
    captureMaxWidth: preset.maxWidth,
    captureQuality: preset.jpegQuality,
  };
}

/**
 * Computes normalized [0..1, 0..1] remote desktop coordinates from pointer coordinates
 * on an `object-fit: contain` <video> element, compensating accurately for letterboxing.
 */
export function normalizeVideoPointer(
  clientX: number,
  clientY: number,
  b: VideoBounds,
): { nx: number; ny: number; inside: boolean } {
  if (b.rectWidth <= 0 || b.rectHeight <= 0 || b.videoWidth <= 0 || b.videoHeight <= 0) {
    return { nx: 0, ny: 0, inside: false };
  }

  const videoAspect = b.videoWidth / b.videoHeight;
  const elemAspect = b.rectWidth / b.rectHeight;

  let renderW = b.rectWidth;
  let renderH = b.rectHeight;
  let offsetX = 0;
  let offsetY = 0;

  if (elemAspect > videoAspect) {
    renderW = b.rectHeight * videoAspect;
    offsetX = (b.rectWidth - renderW) / 2;
  } else {
    renderH = b.rectWidth / videoAspect;
    offsetY = (b.rectHeight - renderH) / 2;
  }

  const relX = (clientX - b.rectLeft - offsetX) / renderW;
  const relY = (clientY - b.rectTop - offsetY) / renderH;
  const inside = relX >= 0 && relX <= 1 && relY >= 0 && relY <= 1;

  return {
    nx: Math.max(0, Math.min(1, relX)),
    ny: Math.max(0, Math.min(1, relY)),
    inside,
  };
}

export function mapMouseButton(btn: number): string | null {
  switch (btn) {
    case 0:
      return 'left';
    case 1:
      return 'middle';
    case 2:
      return 'right';
    case 3:
      return 'x1';
    case 4:
      return 'x2';
    default:
      return null;
  }
}

export interface SmoothMoveEmitter {
  emit: (nx: number, ny: number, monitorId?: string) => void;
  flush: () => void;
  cancel: () => void;
}

/**
 * High-precision pointer move coalescer (~120Hz / 8ms cadence) with instant `flush()` before clicks
 * and monitor_id tagging for pixel-accurate simultaneous multi-monitor RDP.
 */
export function createSmoothMoveEmitter(
  send: (ev: RdpInputEvent) => void,
  intervalMs = 8,
): SmoothMoveEmitter {
  let lastSent = 0;
  let pending: { nx: number; ny: number; monitorId?: string } | null = null;
  let timer: number | null = null;

  const flush = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    if (pending) {
      lastSent = performance.now();
      const p = pending;
      pending = null;
      send({ kind: 'mouse_move', nx: p.nx, ny: p.ny, monitor_id: p.monitorId });
    }
  };

  const cancel = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    pending = null;
  };

  const emit = (nx: number, ny: number, monitorId?: string) => {
    const now = performance.now();
    if (now - lastSent >= intervalMs) {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      lastSent = now;
      pending = null;
      send({ kind: 'mouse_move', nx, ny, monitor_id: monitorId });
    } else {
      pending = { nx, ny, monitorId };
      if (timer === null) {
        timer = window.setTimeout(flush, Math.max(1, intervalMs - (now - lastSent)));
      }
    }
  };

  return { emit, flush, cancel };
}
