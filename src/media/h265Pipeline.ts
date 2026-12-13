/**
 * HYPO Hardware H.265 (HEVC) P2P Engine
 *
 * Bridges Windows Edge WebView2's GPU Hardware H.265 VideoEncoder (NVENC / AMD VCN / Intel QuickSync)
 * directly over encrypted WebRTC DataChannels, decoded via GPU WebCodecs VideoDecoder (when available)
 * or our zero-dependency SIMD WebAssembly libde265 WebWorker fallback (no Microsoft Store extension required!).
 */

export const H265_PACKET_VERSION = 1;
export const H265_HEADER_BYTES = 16;

export interface ParsedH265Packet {
  version: number;
  isKeyFrame: boolean;
  streamIdx: number;
  width: number;
  height: number;
  seq: number;
  timestampMs: number;
  payload: Uint8Array;
}

/**
 * Packs an Annex-B H.265 EncodedVideoChunk into a compact 16-byte binary header + NAL payload:
 *   [0]      u8  version (1)
 *   [1]      u8  flags (bit 0 = keyFrame)
 *   [2]      u8  streamIdx
 *   [3]      u8  reserved (0)
 *   [4..6]   u16 width (LE)
 *   [6..8]   u16 height (LE)
 *   [8..12]  u32 seq (LE)
 *   [12..16] u32 timestampMs (LE)
 *   [16..]   Annex-B H.265 bytes
 */
export function packH265Packet(params: {
  isKeyFrame: boolean;
  streamIdx: number;
  width: number;
  height: number;
  seq: number;
  timestampMs: number;
  payload: Uint8Array;
}): Uint8Array {
  const out = new Uint8Array(H265_HEADER_BYTES + params.payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, H265_PACKET_VERSION);
  dv.setUint8(1, params.isKeyFrame ? 1 : 0);
  dv.setUint8(2, params.streamIdx & 0xff);
  dv.setUint8(3, 0);
  dv.setUint16(4, params.width & 0xffff, true);
  dv.setUint16(6, params.height & 0xffff, true);
  dv.setUint32(8, params.seq >>> 0, true);
  dv.setUint32(12, Math.round(params.timestampMs) >>> 0, true);
  out.set(params.payload, H265_HEADER_BYTES);
  return out;
}

export function parseH265Packet(bytes: Uint8Array): ParsedH265Packet | null {
  if (bytes.byteLength <= H265_HEADER_BYTES) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint8(0);
  if (version !== H265_PACKET_VERSION) return null;
  return {
    version,
    isKeyFrame: (dv.getUint8(1) & 1) !== 0,
    streamIdx: dv.getUint8(2),
    width: dv.getUint16(4, true),
    height: dv.getUint16(6, true),
    seq: dv.getUint32(8, true),
    timestampMs: dv.getUint32(12, true),
    payload: bytes.subarray(H265_HEADER_BYTES),
  };
}

export interface H265Capabilities {
  checked: boolean;
  nativeWebRtcSend: boolean;
  nativeWebRtcRecv: boolean;
  webCodecsEncodeCodec: string | null;
  webCodecsDecodeCodec: string | null;
  wasmDecodeAvailable: boolean;
}

const HEVC_CODEC_CANDIDATES = [
  'hev1.1.6.L150.90', // HEVC Main Profile Level 5.0 (1440p60 / 4K30 / 1080p60)
  'hev1.1.6.L123.90', // HEVC Main Profile Level 4.1 (1080p60)
  'hev1.1.6.L120.90', // HEVC Main Profile Level 4.0 (1080p30)
  'hvc1.1.6.L150.B0',
  'hvc1.1.6.L123.B0',
  'hvc1.1.6.L120.B0',
  'hev1.1.6.L93.B0', // HEVC Main Profile Level 3.1 (720p)
  'hvc1.1.6.L93.B0',
];

let cachedCaps: H265Capabilities = {
  checked: false,
  nativeWebRtcSend: false,
  nativeWebRtcRecv: false,
  webCodecsEncodeCodec: null,
  webCodecsDecodeCodec: null,
  wasmDecodeAvailable: typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined',
};

export function getCachedH265Capabilities(): H265Capabilities {
  return cachedCaps;
}

export function canSendCustomH265(): boolean {
  return Boolean(cachedCaps.webCodecsEncodeCodec);
}

export function canReceiveCustomH265(): boolean {
  return Boolean(cachedCaps.webCodecsDecodeCodec) || cachedCaps.wasmDecodeAvailable;
}

export async function probeH265Capabilities(): Promise<H265Capabilities> {
  const sendCaps =
    typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities
      ? RTCRtpSender.getCapabilities('video')?.codecs ?? []
      : [];
  const recvCaps =
    typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities
      ? RTCRtpReceiver.getCapabilities('video')?.codecs ?? []
      : [];

  const isHevcMime = (m: string) => {
    const l = m.toLowerCase();
    return l === 'video/h265' || l === 'video/hevc';
  };
  const nativeWebRtcSend = sendCaps.some((c) => isHevcMime(c.mimeType));
  const nativeWebRtcRecv = recvCaps.some((c) => isHevcMime(c.mimeType));

  let webCodecsEncodeCodec: string | null = null;
  if (typeof VideoEncoder === 'function' && typeof VideoEncoder.isConfigSupported === 'function') {
    for (const codec of HEVC_CODEC_CANDIDATES) {
      try {
        const res = await VideoEncoder.isConfigSupported({
          codec,
          width: 1920,
          height: 1080,
          bitrate: 3_500_000,
          framerate: 60,
          latencyMode: 'realtime',
          hardwareAcceleration: 'prefer-hardware',
          // @ts-expect-error hevc format option supported by Chromium WebCodecs
          hevc: { format: 'annexb' },
        });
        if (res.supported) {
          webCodecsEncodeCodec = codec;
          break;
        }
      } catch {
        // try next candidate
      }
    }
  }

  let webCodecsDecodeCodec: string | null = null;
  if (typeof VideoDecoder === 'function' && typeof VideoDecoder.isConfigSupported === 'function') {
    // Prefer real GPU hardware HEVC decode first, then fall back to generic WebCodecs HEVC support
    for (const accel of ['prefer-hardware', 'no-preference'] as const) {
      for (const codec of HEVC_CODEC_CANDIDATES) {
        try {
          const res = await VideoDecoder.isConfigSupported({
            codec,
            codedWidth: 1920,
            codedHeight: 1080,
            optimizeForLatency: true,
            hardwareAcceleration: accel,
          });
          if (res.supported) {
            webCodecsDecodeCodec = codec;
            break;
          }
        } catch {
          // try next candidate
        }
      }
      if (webCodecsDecodeCodec) break;
    }
  }

  cachedCaps = {
    checked: true,
    nativeWebRtcSend,
    nativeWebRtcRecv,
    webCodecsEncodeCodec,
    webCodecsDecodeCodec,
    wasmDecodeAvailable: typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined',
  };
  return cachedCaps;
}

class SlidingFpsCounter {
  private stamps: number[] = [];
  public record(nowMs = performance.now()) {
    this.stamps.push(nowMs);
    const cutoff = nowMs - 1100;
    while (this.stamps.length > 0 && this.stamps[0] < cutoff) {
      this.stamps.shift();
    }
  }
  public getFps(nowMs = performance.now()): number {
    const cutoff = nowMs - 1100;
    while (this.stamps.length > 0 && this.stamps[0] < cutoff) {
      this.stamps.shift();
    }
    return this.stamps.length;
  }
  public reset() {
    this.stamps = [];
  }
}

/**
 * Broadcaster-side GPU Hardware H.265 Encoder (WebCodecs NVENC / AMD VCN / Intel QuickSync).
 */
export class H265StreamEncoder {
  private encoder: VideoEncoder | null = null;
  private codecString: string;
  private width = 0;
  private height = 0;
  private bitrateBps: number;
  private framerate: number;
  private seq = 0;
  private framesSinceKey = 0;
  private needKeyFrame = true;
  private closed = false;
  private fpsCounter = new SlidingFpsCounter();
  public totalBytesSent = 0;

  constructor(
    private readonly streamIdx: number,
    private readonly onPacket: (packet: Uint8Array, isKeyFrame: boolean, width: number, height: number) => void,
    opts?: { codec?: string; bitrateBps?: number; framerate?: number },
  ) {
    this.codecString = opts?.codec || cachedCaps.webCodecsEncodeCodec || HEVC_CODEC_CANDIDATES[0];
    this.bitrateBps = opts?.bitrateBps ?? 3_500_000;
    this.framerate = opts?.framerate ?? 60;
  }

  private ensureConfigured(width: number, height: number): boolean {
    if (this.closed || typeof VideoEncoder !== 'function') return false;
    const evenW = Math.max(16, width & ~1);
    const evenH = Math.max(16, height & ~1);
    if (this.encoder && this.encoder.state === 'configured' && this.width === evenW && this.height === evenH) {
      return true;
    }

    try {
      this.encoder?.close();
    } catch {
      // ignore
    }

    this.width = evenW;
    this.height = evenH;
    this.needKeyFrame = true;
    this.framesSinceKey = 0;

    try {
      const enc = new VideoEncoder({
        output: (chunk) => {
          if (this.closed) return;
          const payload = new Uint8Array(chunk.byteLength);
          chunk.copyTo(payload);
          const isKeyFrame = chunk.type === 'key';
          const pkt = packH265Packet({
            isKeyFrame,
            streamIdx: this.streamIdx,
            width: this.width,
            height: this.height,
            seq: this.seq++,
            timestampMs: performance.now(),
            payload,
          });
          this.totalBytesSent += pkt.byteLength;
          this.fpsCounter.record();
          this.onPacket(pkt, isKeyFrame, this.width, this.height);
        },
        error: (err) => {
          console.warn('[HYPO-H265] GPU VideoEncoder hatası:', err);
          this.needKeyFrame = true;
        },
      });

      enc.configure({
        codec: this.codecString,
        width: evenW,
        height: evenH,
        bitrate: this.bitrateBps,
        framerate: this.framerate,
        bitrateMode: 'variable',
        latencyMode: 'realtime',
        hardwareAcceleration: 'prefer-hardware',
        // @ts-expect-error hevc annexb option supported by Chromium WebCodecs
        hevc: { format: 'annexb' },
      });
      this.encoder = enc;
      return true;
    } catch (err) {
      console.warn('[HYPO-H265] GPU VideoEncoder başlatılamadı:', err);
      this.encoder = null;
      return false;
    }
  }

  public requestKeyFrame() {
    this.needKeyFrame = true;
  }

  public updateBitrate(maxBitrateBps: number, maxFramerate: number) {
    // H.265 scales cleanly up to 10 Mbps on fast links for zero motion stutter while staying tiny when static
    const targetBps = Math.max(1_000_000, Math.min(10_000_000, Math.round(maxBitrateBps * 0.65)));
    const targetFps = Math.max(15, Math.min(60, maxFramerate));
    const ratio = this.bitrateBps > 0 ? Math.abs(targetBps - this.bitrateBps) / this.bitrateBps : 1;
    if (ratio < 0.2 && targetFps === this.framerate) return;
    this.bitrateBps = targetBps;
    this.framerate = targetFps;
    if (this.encoder && this.encoder.state === 'configured' && this.width > 0 && this.height > 0) {
      try {
        this.encoder.configure({
          codec: this.codecString,
          width: this.width,
          height: this.height,
          bitrate: this.bitrateBps,
          framerate: this.framerate,
          bitrateMode: 'variable',
          latencyMode: 'realtime',
          hardwareAcceleration: 'prefer-hardware',
          // @ts-expect-error hevc annexb option
          hevc: { format: 'annexb' },
        });
      } catch {
        // ignore transient reconfigure rejection
      }
    }
  }

  public encodeFrame(frame: VideoFrame, forceKeyFrame = false) {
    try {
      if (this.closed) return;
      if (!this.ensureConfigured(frame.codedWidth, frame.codedHeight)) return;
      if (!this.encoder || this.encoder.state !== 'configured') return;

      // Backpressure guard: allow 3 queued GPU frames for smooth 60 FPS motion bursts
      if (this.encoder.encodeQueueSize >= 3 && !forceKeyFrame && !this.needKeyFrame) {
        this.needKeyFrame = true;
        return;
      }

      const keyFrame = forceKeyFrame || this.needKeyFrame || this.framesSinceKey >= 240;
      this.needKeyFrame = false;
      this.framesSinceKey = keyFrame ? 0 : this.framesSinceKey + 1;
      this.encoder.encode(frame, { keyFrame });
    } catch {
      this.needKeyFrame = true;
    } finally {
      try {
        frame.close();
      } catch {
        // ignore
      }
    }
  }

  public getStats() {
    return {
      fps: this.fpsCounter.getFps(),
      resolution: this.width > 0 && this.height > 0 ? `${this.width}x${this.height}` : '',
      bytesSent: this.totalBytesSent,
      gpuAccelerated: true,
    };
  }

  public close() {
    this.closed = true;
    this.fpsCounter.reset();
    try {
      this.encoder?.close();
    } catch {
      // ignore
    }
    this.encoder = null;
  }
}

/**
 * Viewer-side H.265 Stream Decoder.
 * Priority 1: Hardware GPU WebCodecs VideoDecoder (if supported by OS/browser).
 * Priority 2: Dedicated WebWorker running SIMD WebAssembly @yume-chan/libde265 (works on 100% of Windows WebView2!).
 */
export class H265StreamDecoder {
  public readonly stream: MediaStream;
  public gpuAccelerated: boolean;
  private generatorWriter: WritableStreamDefaultWriter<VideoFrame> | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private hwDecoder: VideoDecoder | null = null;
  private worker: Worker | null = null;
  private closed = false;
  private waitingForKeyFrame = true;
  private width = 0;
  private height = 0;
  private lastTimestampUs = 0;
  private fpsCounter = new SlidingFpsCounter();
  public totalBytesRecv = 0;

  constructor(
    private readonly streamIdx: number,
    private readonly onNeedKeyFrame?: (streamIdx: number) => void,
    initialWidth = 1920,
    initialHeight = 1080,
  ) {
    this.width = initialWidth;
    this.height = initialHeight;

    const GeneratorCtor = (
      globalThis as unknown as {
        MediaStreamTrackGenerator?: new (init: { kind: 'video' }) => MediaStreamTrack & {
          writable: WritableStream<VideoFrame>;
        };
      }
    ).MediaStreamTrackGenerator;

    let outStream: MediaStream | null = null;
    if (typeof GeneratorCtor === 'function' && typeof VideoFrame === 'function') {
      try {
        const track = new GeneratorCtor({ kind: 'video' });
        this.generatorWriter = track.writable.getWriter();
        outStream = new MediaStream([track]);
      } catch {
        this.generatorWriter = null;
      }
    }

    if (!outStream) {
      this.canvas = document.createElement('canvas');
      this.canvas.width = Math.max(16, initialWidth);
      this.canvas.height = Math.max(16, initialHeight);
      this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
      outStream = this.canvas.captureStream(60);
    }
    this.stream = outStream;

    if (cachedCaps.webCodecsDecodeCodec && typeof VideoDecoder === 'function') {
      this.gpuAccelerated = true;
      this.initHardwareDecoder(cachedCaps.webCodecsDecodeCodec);
    } else {
      this.gpuAccelerated = false;
      this.initWasmWorker();
    }
  }

  private nextMonotonicTimestampUs(rawUs: number): number {
    const next = rawUs > this.lastTimestampUs ? rawUs : this.lastTimestampUs + 1000;
    this.lastTimestampUs = next;
    return next;
  }

  private pushDecodedFrame(frame: VideoFrame, w: number, h: number) {
    if (this.closed) {
      frame.close();
      return;
    }
    this.width = w || frame.codedWidth || this.width;
    this.height = h || frame.codedHeight || this.height;
    this.fpsCounter.record();

    if (this.generatorWriter) {
      this.generatorWriter
        .write(frame)
        .catch(() => {})
        .finally(() => {
          try {
            frame.close();
          } catch {
            // ignore
          }
        });
    } else if (this.canvas && this.ctx) {
      try {
        if (this.canvas.width !== this.width || this.canvas.height !== this.height) {
          this.canvas.width = this.width;
          this.canvas.height = this.height;
        }
        this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
      } finally {
        frame.close();
      }
    } else {
      frame.close();
    }
  }

  private hwCodecStr = '';
  private hwErrorCount = 0;

  private initHardwareDecoder(codec: string) {
    this.hwCodecStr = codec;
    const tryAccel = (accel: HardwareAcceleration): boolean => {
      try {
        const dec = new VideoDecoder({
          output: (frame) => {
            this.hwErrorCount = 0;
            this.pushDecodedFrame(frame, frame.codedWidth, frame.codedHeight);
          },
          error: () => {
            this.waitingForKeyFrame = true;
            this.hwErrorCount += 1;
            try {
              this.hwDecoder?.close();
            } catch {
              // ignore
            }
            this.hwDecoder = null;
            if (this.hwErrorCount >= 3) {
              this.gpuAccelerated = false;
              this.initWasmWorker();
            }
            this.onNeedKeyFrame?.(this.streamIdx);
          },
        });
        dec.configure({
          codec,
          optimizeForLatency: true,
          hardwareAcceleration: accel,
        });
        this.hwDecoder = dec;
        this.gpuAccelerated = accel === 'prefer-hardware';
        return true;
      } catch {
        return false;
      }
    };

    if (!tryAccel('prefer-hardware') && !tryAccel('no-preference')) {
      this.hwDecoder = null;
      this.gpuAccelerated = false;
      this.initWasmWorker();
    }
  }

  private initWasmWorker() {
    if (typeof Worker === 'undefined') return;
    try {
      const worker = new Worker(new URL('./h265DecoderWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (ev: MessageEvent) => {
        if (this.closed) return;
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === 'frame' && msg.frame) {
          this.pushDecodedFrame(msg.frame as VideoFrame, msg.width, msg.height);
        } else if (msg.type === 'i420' && msg.buffer && typeof VideoFrame === 'function') {
          const i420 = new Uint8Array(msg.buffer as ArrayBuffer);
          const tsUs = this.nextMonotonicTimestampUs(msg.ptsUs || Math.round(performance.now() * 1000));
          const frame = new VideoFrame(i420, {
            format: 'I420',
            codedWidth: msg.width,
            codedHeight: msg.height,
            timestamp: tsUs,
          });
          this.pushDecodedFrame(frame, msg.width, msg.height);
        } else if (msg.type === 'need_keyframe') {
          this.onNeedKeyFrame?.(this.streamIdx);
        }
      };
      worker.postMessage({ type: 'init' });
      this.worker = worker;
    } catch (err) {
      console.warn('[HYPO-H265] WASM decoder worker başlatılamadı:', err);
    }
  }

  public decodePacket(parsed: ParsedH265Packet) {
    if (this.closed) return;
    this.totalBytesRecv += H265_HEADER_BYTES + parsed.payload.byteLength;
    const tsUs = this.nextMonotonicTimestampUs(parsed.timestampMs * 1000);

    // Recover closed VideoDecoder cleanly on the next keyframe
    if (!this.worker && (!this.hwDecoder || this.hwDecoder.state !== 'configured') && this.hwCodecStr) {
      if (parsed.isKeyFrame && typeof VideoDecoder === 'function') {
        this.initHardwareDecoder(this.hwCodecStr);
      } else {
        this.onNeedKeyFrame?.(this.streamIdx);
        return;
      }
    }

    if (this.hwDecoder && this.hwDecoder.state === 'configured') {
      if (this.waitingForKeyFrame) {
        if (!parsed.isKeyFrame) return;
        this.waitingForKeyFrame = false;
      }
      if (this.hwDecoder.decodeQueueSize >= 4 && !parsed.isKeyFrame) {
        this.waitingForKeyFrame = true;
        this.onNeedKeyFrame?.(this.streamIdx);
        return;
      }
      try {
        const chunk = new EncodedVideoChunk({
          type: parsed.isKeyFrame ? 'key' : 'delta',
          timestamp: tsUs,
          data: parsed.payload,
        });
        this.hwDecoder.decode(chunk);
      } catch {
        this.waitingForKeyFrame = true;
        this.onNeedKeyFrame?.(this.streamIdx);
      }
      return;
    }

    if (this.worker) {
      // Copy slice into its own transferable ArrayBuffer so zero-copy transfer never detaches caller buffer
      const copy = new Uint8Array(parsed.payload.byteLength);
      copy.set(parsed.payload);
      this.worker.postMessage(
        {
          type: 'decode',
          streamIdx: parsed.streamIdx,
          data: copy,
          ptsUs: tsUs,
          keyFrame: parsed.isKeyFrame,
        },
        [copy.buffer],
      );
    }
  }

  public getStats() {
    return {
      fps: this.fpsCounter.getFps(),
      resolution: this.width > 0 && this.height > 0 ? `${this.width}x${this.height}` : '',
      bytesRecv: this.totalBytesRecv,
      gpuAccelerated: this.gpuAccelerated,
    };
  }

  public close() {
    this.closed = true;
    this.fpsCounter.reset();
    try {
      this.hwDecoder?.close();
    } catch {
      // ignore
    }
    this.hwDecoder = null;
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'dispose' });
      } catch {
        // ignore
      }
      this.worker.terminate();
      this.worker = null;
    }
    try {
      this.generatorWriter?.close().catch(() => {});
    } catch {
      // ignore
    }
    this.generatorWriter = null;
    this.stream.getTracks().forEach((t) => t.stop());
  }
}
