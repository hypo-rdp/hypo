import {
  type CapturedStreamInfo,
  isTauriEnv,
  rdpCaptureStartMonitors,
  rdpCaptureStartWindow,
  rdpCaptureStop,
  rdpCaptureUpdateParams,
} from '../bridge/tauri';
import { systemAudioBridge } from '../media/systemAudioBridge';

export interface NativeCapturedWebrtcStream {
  streamIdx: number;
  sourceId: string; // e.g., "mon_1", "mon_2", "win:12345"
  label: string;
  stream: MediaStream;
  width: number;
  height: number;
}

interface StreamPipeline {
  info: CapturedStreamInfo;
  canvas: HTMLCanvasElement | null;
  ctx: CanvasRenderingContext2D | null;
  stream: MediaStream;
  busy: boolean;
  inFlightDecodes: number;
  lastDecodedSeq: number;
  pendingBytes: Uint8Array | null;
  generatorWriter: WritableStreamDefaultWriter<VideoFrame> | null;
  cachedFrame: VideoFrame | null;
  lastRealFrameAt: number;
  lastPushedAt: number;
  lastTimestampUs: number;
  settleSentCount: number;
  lastWidth: number;
  lastHeight: number;
}

/**
 * Decodes 12-byte Rust native capture frame header:
 *   [0]      u8  stream_idx
 *   [1]      u8  flags
 *   [2..4]   u16 width
 *   [4..6]   u16 height
 *   [6..10]  u32 seq
 *   [10..12] u16 reserved
 *   [12..]   JPEG (4:2:0 WebRTC-matched) bytes
 */
export function parseNativeCapturePacket(bytes: Uint8Array): {
  streamIdx: number;
  flags: number;
  width: number;
  height: number;
  seq: number;
  jpeg: Uint8Array;
} | null {
  if (bytes.byteLength <= 14) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    streamIdx: dv.getUint8(0),
    flags: dv.getUint8(1),
    width: dv.getUint16(2, true),
    height: dv.getUint16(4, true),
    seq: dv.getUint32(6, true),
    jpeg: bytes.subarray(12),
  };
}

/**
 * Smart VFR keepalive scheduler for static desktops:
 * - Sends 2 crisp QP-refinement settle frames (+160ms, +460ms) right after motion stops so text locks in razor-sharp.
 * - Then drops to a gentle 1 FPS (1000ms) idle keepalive (~50-200 Kbps) instead of spamming 8 FPS / 2.4+ Mbps!
 */
export function shouldSendKeepaliveFrame(
  sinceRealMs: number,
  sincePushMs: number,
  settleSentCount: number,
): boolean {
  if (settleSentCount === 0) return sinceRealMs >= 160;
  if (settleSentCount === 1) return sinceRealMs >= 460 && sincePushMs >= 220;
  return sincePushMs >= 1000;
}

/**
 * Bridges parallel native Rust DXGI/PrintWindow capture + WASAPI loopback audio directly
 * into smooth 60 FPS WebRTC MediaStreams (GPU H.265 / H.264 / VP9 / AV1 / VP8)
 * with zero 2D canvas blit overhead when MediaStreamTrackGenerator is available.
 */
export class NativeCaptureBridge {
  private pipelines = new Map<number, StreamPipeline>();
  private active = false;
  private hasAudio = false;
  private currentFps = 60;
  private currentContentHint: 'detail' | 'motion' = 'motion';
  private keepaliveTimer: number | null = null;
  private frameTap: ((streamIdx: number, frame: VideoFrame) => void) | null = null;

  public setContentHint(hint: 'detail' | 'motion') {
    this.currentContentHint = hint;
    for (const pipe of this.pipelines.values()) {
      for (const vt of pipe.stream.getVideoTracks()) {
        if ('contentHint' in vt) {
          try {
            (vt as MediaStreamTrack & { contentHint: string }).contentHint = hint;
          } catch {
            // ignore
          }
        }
      }
    }
  }

  public setFrameTap(cb: ((streamIdx: number, frame: VideoFrame) => void) | null) {
    this.frameTap = cb;
  }

  public getActiveStreamInfos(): CapturedStreamInfo[] {
    return Array.from(this.pipelines.values()).map((p) => ({
      ...p.info,
      width: p.lastWidth || p.info.width,
      height: p.lastHeight || p.info.height,
    }));
  }

  /** Immediately feeds the latest cached GPU VideoFrame of each active stream into the frameTap (e.g. instant H.265 IDR keyframe on static desktop!). */
  public emitCachedFramesToTap() {
    if (!this.active || !this.frameTap) return;
    const now = performance.now();
    for (const pipe of this.pipelines.values()) {
      if (!pipe.cachedFrame) continue;
      try {
        const tsUs = this.nextMonotonicTimestampUs(pipe, now);
        let tapFrame: VideoFrame;
        try {
          tapFrame = new VideoFrame(pipe.cachedFrame, { timestamp: tsUs });
        } catch {
          tapFrame = pipe.cachedFrame.clone();
        }
        this.frameTap(pipe.info.stream_idx, tapFrame);
      } catch {
        // ignore transient frame error
      }
    }
  }

  private createPipeline(info: CapturedStreamInfo, fps: number): StreamPipeline {
    const initW = Math.max(16, info.width || 1920);
    const initH = Math.max(16, info.height || 1080);

    let stream: MediaStream;
    let generatorWriter: WritableStreamDefaultWriter<VideoFrame> | null = null;
    let canvas: HTMLCanvasElement | null = null;
    let ctx: CanvasRenderingContext2D | null = null;

    const GeneratorCtor = (
      globalThis as unknown as {
        MediaStreamTrackGenerator?: new (init: { kind: 'video' }) => MediaStreamTrack & {
          writable: WritableStream<VideoFrame>;
        };
      }
    ).MediaStreamTrackGenerator;

    if (typeof GeneratorCtor === 'function' && typeof VideoFrame === 'function') {
      try {
        const track = new GeneratorCtor({ kind: 'video' });
        generatorWriter = track.writable.getWriter();
        stream = new MediaStream([track]);
      } catch {
        generatorWriter = null;
      }
    }

    if (!generatorWriter) {
      // Fallback for environments without MediaStreamTrackGenerator
      canvas = document.createElement('canvas');
      canvas.width = initW;
      canvas.height = initH;
      ctx = canvas.getContext('2d', { alpha: false });
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.fillStyle = '#05070D';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      stream = canvas.captureStream(fps);
    }

    // Apply contentHint so Chromium VP9/AV1/VP8/H.264 encoders optimize for sharp desktop text vs motion
    const vt = stream!.getVideoTracks()[0];
    if (vt && 'contentHint' in vt) {
      try {
        (vt as MediaStreamTrack & { contentHint: string }).contentHint = this.currentContentHint;
      } catch {
        // ignore unsupported contentHint
      }
    }

    return {
      info,
      canvas,
      ctx,
      stream: stream!,
      busy: false,
      inFlightDecodes: 0,
      lastDecodedSeq: -1,
      pendingBytes: null,
      generatorWriter,
      cachedFrame: null,
      lastRealFrameAt: 0,
      lastPushedAt: 0,
      lastTimestampUs: 0,
      settleSentCount: 0,
      lastWidth: initW,
      lastHeight: initH,
    };
  }

  private nextMonotonicTimestampUs(pipe: StreamPipeline, nowMs: number): number {
    const raw = Math.round(nowMs * 1000);
    const next = raw > pipe.lastTimestampUs ? raw : pipe.lastTimestampUs + 1000;
    pipe.lastTimestampUs = next;
    return next;
  }

  private startKeepaliveLoop() {
    if (this.keepaliveTimer !== null) return;
    // Lightweight scheduler checks every 160ms; sends 2 settle frames when motion stops,
    // then idles at 1 FPS (1000ms) using zero-copy GPU VideoFrame clones (0% Rust CPU!).
    this.keepaliveTimer = window.setInterval(() => {
      if (!this.active) return;
      const now = performance.now();
      for (const pipe of this.pipelines.values()) {
        if (!pipe.cachedFrame || pipe.busy || !pipe.generatorWriter) continue;
        const sinceReal = now - pipe.lastRealFrameAt;
        const sincePush = now - pipe.lastPushedAt;
        if (!shouldSendKeepaliveFrame(sinceReal, sincePush, pipe.settleSentCount)) continue;
        void this.pushCachedKeepalive(pipe, now);
      }
    }, 160);
  }

  private async pushCachedKeepalive(pipe: StreamPipeline, nowMs: number) {
    if (!pipe.cachedFrame || !pipe.generatorWriter || pipe.busy || !this.active) return;
    pipe.busy = true;
    let frame: VideoFrame | null = null;
    try {
      const tsUs = this.nextMonotonicTimestampUs(pipe, nowMs);
      try {
        frame = new VideoFrame(pipe.cachedFrame, { timestamp: tsUs });
      } catch {
        frame = pipe.cachedFrame.clone();
      }
      pipe.lastPushedAt = nowMs;
      if (pipe.settleSentCount < 2) {
        pipe.settleSentCount += 1;
      }
      if (this.frameTap) {
        try {
          this.frameTap(pipe.info.stream_idx, frame.clone());
        } catch {
          // ignore tap error
        }
      }
      await pipe.generatorWriter.write(frame);
    } catch {
      // ignore transient writer close
    } finally {
      frame?.close();
      pipe.busy = false;
      this.drainPending(pipe);
    }
  }

  private stopKeepaliveLoop() {
    if (this.keepaliveTimer !== null) {
      window.clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private drainPending(pipe: StreamPipeline) {
    const queued = pipe.pendingBytes;
    pipe.pendingBytes = null;
    if (queued && this.active && pipe.inFlightDecodes < 2) {
      const nextParsed = parseNativeCapturePacket(queued);
      if (nextParsed) {
        void this.decodeAndPush(pipe, nextParsed);
      }
    }
  }

  private handleIncomingPacket = (packet: Uint8Array) => {
    if (!this.active) return;
    const parsed = parseNativeCapturePacket(packet);
    if (!parsed) return;
    const pipe = this.pipelines.get(parsed.streamIdx);
    if (!pipe) return;

    // Allow up to 2 overlapping off-thread libjpeg-turbo decodes so 60 FPS motion never stalls!
    if (pipe.inFlightDecodes >= 2) {
      pipe.pendingBytes = packet;
      return;
    }
    void this.decodeAndPush(pipe, parsed);
  };

  private async decodeAndPush(
    pipe: StreamPipeline,
    parsed: NonNullable<ReturnType<typeof parseNativeCapturePacket>>,
  ) {
    pipe.inFlightDecodes += 1;
    pipe.busy = true;
    try {
      const blob = new Blob([parsed.jpeg as BlobPart], { type: 'image/jpeg' });
      const bmp = await createImageBitmap(blob);
      try {
        // Drop if a newer frame already finished decoding first (zero out-of-order stutter!)
        if (pipe.lastDecodedSeq >= 0 && ((parsed.seq - pipe.lastDecodedSeq) >>> 0) >= 0x8000_0000) {
          return;
        }
        pipe.lastDecodedSeq = parsed.seq;

        const now = performance.now();
        pipe.lastWidth = bmp.width;
        pipe.lastHeight = bmp.height;
        pipe.lastRealFrameAt = now;
        pipe.lastPushedAt = now;
        pipe.settleSentCount = 0;

        if (pipe.generatorWriter && typeof VideoFrame === 'function') {
          // Zero-canvas fast path: decode off-thread -> wrap directly into GPU VideoFrame!
          const tsUs = this.nextMonotonicTimestampUs(pipe, now);
          const frame = new VideoFrame(bmp, { timestamp: tsUs });
          let nextCache: VideoFrame | null = null;
          try {
            nextCache = frame.clone();
          } catch {
            nextCache = null;
          }
          if (nextCache) {
            pipe.cachedFrame?.close();
            pipe.cachedFrame = nextCache;
          }
          if (this.frameTap) {
            try {
              this.frameTap(pipe.info.stream_idx, frame.clone());
            } catch {
              // ignore tap error
            }
          }
          try {
            await pipe.generatorWriter.write(frame);
          } finally {
            frame.close();
          }
        } else if (pipe.canvas && pipe.ctx) {
          if (pipe.canvas.width !== bmp.width || pipe.canvas.height !== bmp.height) {
            pipe.canvas.width = bmp.width;
            pipe.canvas.height = bmp.height;
          }
          pipe.ctx.drawImage(bmp, 0, 0, pipe.canvas.width, pipe.canvas.height);
        }
      } finally {
        bmp.close();
      }
    } catch {
      // ignore transient decode error
    } finally {
      pipe.inFlightDecodes = Math.max(0, pipe.inFlightDecodes - 1);
      pipe.busy = pipe.inFlightDecodes > 0;
      this.drainPending(pipe);
    }
  }

  public async startMonitors(params: {
    monitorIds: string[];
    fps: number;
    maxWidth?: number;
    quality?: number;
    includeAudio: boolean;
    contentHint?: 'detail' | 'motion';
  }): Promise<NativeCapturedWebrtcStream[]> {
    await this.stop();
    this.active = true;
    this.currentFps = Math.max(10, Math.min(60, params.fps || 60));
    if (params.contentHint) {
      this.currentContentHint = params.contentHint;
    }

    if (!isTauriEnv()) {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: this.currentFps, max: 60 } },
        audio: params.includeAudio,
      });
      return [
        {
          streamIdx: 0,
          sourceId: params.monitorIds[0] || 'mon_1',
          label: stream.getVideoTracks()[0]?.label || 'Ekran 1',
          stream,
          width: 1920,
          height: 1080,
        },
      ];
    }

    const maxW = params.maxWidth ?? 1920;
    const quality = params.quality ?? 77;

    const infos = await rdpCaptureStartMonitors(
      params.monitorIds,
      this.currentFps,
      maxW,
      quality,
      this.handleIncomingPacket,
    );

    const results: NativeCapturedWebrtcStream[] = [];
    for (const info of infos) {
      const pipe = this.createPipeline(info, this.currentFps);
      this.pipelines.set(info.stream_idx, pipe);
      results.push({
        streamIdx: info.stream_idx,
        sourceId: info.source_id,
        label: info.label,
        stream: pipe.stream,
        width: info.width,
        height: info.height,
      });
    }

    this.startKeepaliveLoop();

    if (params.includeAudio && results.length > 0) {
      try {
        const sysAudioStream = await systemAudioBridge.start(null, 'Sistem Sesi', 1.0);
        for (const audioTrack of sysAudioStream.getAudioTracks()) {
          results[0].stream.addTrack(audioTrack);
        }
        this.hasAudio = true;
      } catch (err) {
        console.warn('[HYPO-Capture] Sistem sesi (WASAPI) eklenemedi:', err);
      }
    }

    return results;
  }

  public async startWindow(params: {
    hwnd: number;
    fps: number;
    maxWidth?: number;
    quality?: number;
    includeAudio: boolean;
    contentHint?: 'detail' | 'motion';
  }): Promise<NativeCapturedWebrtcStream> {
    await this.stop();
    this.active = true;
    this.currentFps = Math.max(10, Math.min(60, params.fps || 60));
    if (params.contentHint) {
      this.currentContentHint = params.contentHint;
    }

    const info = await rdpCaptureStartWindow(
      params.hwnd,
      this.currentFps,
      params.maxWidth ?? 1920,
      params.quality ?? 77,
      this.handleIncomingPacket,
    );

    const pipe = this.createPipeline(info, this.currentFps);
    this.pipelines.set(info.stream_idx, pipe);
    this.startKeepaliveLoop();

    if (params.includeAudio) {
      try {
        const sysAudioStream = await systemAudioBridge.start(info.pid ?? null, info.label, 1.0);
        for (const audioTrack of sysAudioStream.getAudioTracks()) {
          pipe.stream.addTrack(audioTrack);
        }
        this.hasAudio = true;
      } catch (err) {
        console.warn('[HYPO-Capture] Pencere sesi (WASAPI) eklenemedi:', err);
      }
    }

    return {
      streamIdx: info.stream_idx,
      sourceId: info.source_id,
      label: info.label,
      stream: pipe.stream,
      width: info.width,
      height: info.height,
    };
  }

  public async updateCaptureParams(fps: number, maxWidth: number, quality: number): Promise<void> {
    if (!this.active || !isTauriEnv()) return;
    await rdpCaptureUpdateParams(fps, maxWidth, quality).catch(() => {});
  }

  public async stop(): Promise<void> {
    this.active = false;
    this.stopKeepaliveLoop();
    await rdpCaptureStop().catch(() => {});
    if (this.hasAudio) {
      await systemAudioBridge.stop().catch(() => {});
      this.hasAudio = false;
    }
    for (const pipe of this.pipelines.values()) {
      try {
        pipe.cachedFrame?.close();
      } catch {
        // ignore
      }
      pipe.cachedFrame = null;
      try {
        await pipe.generatorWriter?.close().catch(() => {});
      } catch {
        // ignore
      }
      pipe.stream.getTracks().forEach((t) => t.stop());
    }
    this.pipelines.clear();
  }
}

export const nativeCaptureBridge = new NativeCaptureBridge();
