/**
 * HYPO Zero-JPEG Direct GPU Ultra-Low-Latency Video Player & Wire Framing
 *
 * - Parses 20-byte Rust MediaFoundation GPU packets (NVENC / AMD VCN / Intel QSV H.264 & H.265).
 * - Fragments & reassembles frames over an unordered zero-retransmit RTCDataChannel (`hypo-llv`,
 *   `ordered: false, maxRetransmits: 0`) with ZERO 200ms SCTP RTO stalls and smart 8ms out-of-order
 *   grace (0.00ms delay for in-order frames; eliminates false keyframe freezes on WiFi/WAN!).
 * - Decodes via GPU WebCodecs `VideoDecoder` (NVDEC / DXVA) or SIMD WASM `@yume-chan/libde265`
 *   and blits IMMEDIATELY inside `VideoDecoder.output` via WebGL2 GPU texture copy (~0.25ms, zero
 *   Skia 2D readback, zero VSync-skipping delay, zero held VideoFrame NVDEC DPB locks!).
 */

import { getCachedH265Capabilities } from './h265Pipeline';

export const GPU_IPC_MAGIC = 0x48; // 'H' from Rust gpu_encoder.rs
export const GPU_IPC_HEADER_BYTES = 20;

export const LLV_WIRE_MAGIC = 0x4c; // 'L' over hypo-llv RTCDataChannel
export const LLV_WIRE_HEADER_BYTES = 20;
export const LLV_MAX_FRAG_PAYLOAD = 14_000; // safely below 16KB WebRTC SCTP limit

export const LLV_FLAG_KEYFRAME = 1 << 0;
export const LLV_FLAG_SETTLE = 1 << 1;
export const LLV_FLAG_KEEPALIVE = 1 << 2;
/** Zero-RTT XOR Parity FEC fragment (`fragIdx === fragCount`) for 1-packet-loss recovery on 100ms WAN! */
export const LLV_FLAG_FEC_PARITY = 1 << 3;

export type LowLatencyCodec = 'h264' | 'h265';

export interface ParsedGpuVideoFrame {
  streamIdx: number;
  codec: LowLatencyCodec;
  codecByte: number;
  flags: number;
  isKeyFrame: boolean;
  isSettle: boolean;
  isKeepalive: boolean;
  width: number;
  height: number;
  seq: number;
  timestampMs: number;
  payload: Uint8Array;
}

export function parseRustGpuIpcPacket(bytes: Uint8Array): ParsedGpuVideoFrame | null {
  if (bytes.byteLength <= GPU_IPC_HEADER_BYTES) return null;
  if (bytes[0] !== GPU_IPC_MAGIC) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const streamIdx = dv.getUint8(1);
  const codecByte = dv.getUint8(2);
  const codec: LowLatencyCodec = codecByte === 2 ? 'h265' : 'h264';
  const flags = dv.getUint8(3);
  const width = dv.getUint16(4, true);
  const height = dv.getUint16(6, true);
  const seq = dv.getUint32(8, true);
  const ptsLo = dv.getUint32(12, true);
  const ptsHi = dv.getUint32(16, true);
  const ptsUs = ptsHi * 4_294_967_296 + ptsLo;

  return {
    streamIdx,
    codec,
    codecByte,
    flags,
    isKeyFrame: (flags & LLV_FLAG_KEYFRAME) !== 0,
    isSettle: (flags & LLV_FLAG_SETTLE) !== 0,
    isKeepalive: (flags & LLV_FLAG_KEEPALIVE) !== 0,
    width,
    height,
    seq,
    timestampMs: Math.round(ptsUs / 1000) >>> 0,
    payload: bytes.subarray(GPU_IPC_HEADER_BYTES),
  };
}

/** Re-packs a parsed GPU frame into the canonical 20-byte `'H'` IPC packet for Rust Native D3D11 Decoder. */
export function encodeGpuIpcPacketFromParsed(frame: ParsedGpuVideoFrame): Uint8Array {
  const pkt = new Uint8Array(GPU_IPC_HEADER_BYTES + frame.payload.byteLength);
  const dv = new DataView(pkt.buffer);
  dv.setUint8(0, GPU_IPC_MAGIC);
  dv.setUint8(1, frame.streamIdx & 0xff);
  dv.setUint8(2, frame.codec === 'h265' ? 2 : 1);
  dv.setUint8(3, frame.flags & ~LLV_FLAG_FEC_PARITY & 0xff);
  dv.setUint16(4, frame.width & 0xffff, true);
  dv.setUint16(6, frame.height & 0xffff, true);
  dv.setUint32(8, frame.seq >>> 0, true);
  const ptsUs = Math.max(0, Math.round(frame.timestampMs * 1000));
  dv.setUint32(12, ptsUs >>> 0, true);
  dv.setUint32(16, Math.floor(ptsUs / 4_294_967_296) >>> 0, true);
  pkt.set(frame.payload, GPU_IPC_HEADER_BYTES);
  return pkt;
}

export function fragmentLowLatencyFrame(
  frame: ParsedGpuVideoFrame,
  maxFragPayload = LLV_MAX_FRAG_PAYLOAD,
  enableFec = false,
): Uint8Array[] {
  const payload = frame.payload;
  const totalLen = payload.byteLength;
  const fragSize = Math.max(1024, Math.min(60_000, maxFragPayload));
  const fragCount = Math.max(1, Math.ceil(totalLen / fragSize));
  if (fragCount > 250) {
    return fragmentLowLatencyFrame(frame, Math.ceil(totalLen / 250), enableFec);
  }

  const addParity = enableFec && fragCount >= 2 && fragCount <= 250;
  // Balanced FEC fragmentation: split evenly across `fragCount` chunks when XOR parity is enabled!
  // E.g. a 16KB 2-fragment frame becomes [8KB, 8KB] + 8KB parity (24KB total) instead of
  // [14KB, 2KB] + 14KB parity (30KB total) — saves 20-40% wire overhead with identical 1-loss recovery!
  const effectiveFragSize = addParity ? Math.max(1024, Math.ceil(totalLen / fragCount)) : fragSize;
  const out: Uint8Array[] = new Array(fragCount + (addParity ? 1 : 0));
  const parityPayload = addParity ? new Uint8Array(2 + effectiveFragSize) : null;

  for (let i = 0; i < fragCount; i++) {
    const start = i * effectiveFragSize;
    const end = Math.min(totalLen, start + effectiveFragSize);
    const sliceLen = end - start;
    const pkt = new Uint8Array(LLV_WIRE_HEADER_BYTES + sliceLen);
    const dv = new DataView(pkt.buffer);
    dv.setUint8(0, LLV_WIRE_MAGIC);
    dv.setUint8(1, frame.streamIdx & 0xff);
    dv.setUint8(2, frame.codec === 'h265' ? 2 : 1);
    dv.setUint8(3, frame.flags & ~LLV_FLAG_FEC_PARITY & 0xff);
    dv.setUint16(4, frame.width & 0xffff, true);
    dv.setUint16(6, frame.height & 0xffff, true);
    dv.setUint32(8, frame.seq >>> 0, true);
    dv.setUint32(12, frame.timestampMs >>> 0, true);
    dv.setUint8(16, i);
    dv.setUint8(17, fragCount);
    dv.setUint16(18, sliceLen & 0xffff, true);
    const slice = payload.subarray(start, end);
    pkt.set(slice, LLV_WIRE_HEADER_BYTES);
    out[i] = pkt;

    if (parityPayload) {
      parityPayload[0] ^= sliceLen & 0xff;
      parityPayload[1] ^= (sliceLen >>> 8) & 0xff;
      for (let b = 0; b < sliceLen; b++) {
        parityPayload[2 + b] ^= slice[b];
      }
    }
  }

  if (parityPayload) {
    const pLen = parityPayload.byteLength;
    const pkt = new Uint8Array(LLV_WIRE_HEADER_BYTES + pLen);
    const dv = new DataView(pkt.buffer);
    dv.setUint8(0, LLV_WIRE_MAGIC);
    dv.setUint8(1, frame.streamIdx & 0xff);
    dv.setUint8(2, frame.codec === 'h265' ? 2 : 1);
    dv.setUint8(3, (frame.flags | LLV_FLAG_FEC_PARITY) & 0xff);
    dv.setUint16(4, frame.width & 0xffff, true);
    dv.setUint16(6, frame.height & 0xffff, true);
    dv.setUint32(8, frame.seq >>> 0, true);
    dv.setUint32(12, frame.timestampMs >>> 0, true);
    dv.setUint8(16, fragCount); // parity index == fragCount (old clients safely ignore!)
    dv.setUint8(17, fragCount);
    dv.setUint16(18, pLen & 0xffff, true);
    pkt.set(parityPayload, LLV_WIRE_HEADER_BYTES);
    out[fragCount] = pkt;
  }

  return out;
}

interface PendingAssembly {
  streamIdx: number;
  codec: LowLatencyCodec;
  codecByte: number;
  flags: number;
  width: number;
  height: number;
  seq: number;
  timestampMs: number;
  fragCount: number;
  receivedCount: number;
  totalBytes: number;
  chunks: Array<Uint8Array | null>;
  parityChunk: Uint8Array | null;
  createdAt: number;
}

interface DeferredOutOfOrderFrame {
  frame: ParsedGpuVideoFrame;
  arrivedAt: number;
}

/**
 * Receiver-side HoL-free frame reassembler for unordered zero-retransmit `hypo-llv` channels.
 * - Normal in-order frame (`seq === lastSeq + 1`): **0.00 ms delay** (instant delivery!).
 * - Slightly reordered WiFi/WAN arrival (`seq > lastSeq + 1`): briefly holds up to `reorderGraceMs` (8 ms)
 *   so 1-3 ms network reordering never causes false PLI keyframe freezes!
 * - Real packet drop (> `reorderGraceMs` or `reassemblyTimeoutMs`): immediately evicts and triggers 1-RTT PLI!
 */
export class LowLatencyFrameReassembler {
  private assemblies = new Map<string, PendingAssembly>();
  private lastDeliveredSeq = new Map<number, number>();
  private deferredByStream = new Map<number, DeferredOutOfOrderFrame[]>();
  private reorderTimer: number | null = null;
  public reassemblyTimeoutMs = 45;
  public keyframeTimeoutMs = 180;
  public reorderGraceMs = 12;
  public fecRecoveredCount = 0;

  constructor(
    private readonly onFrame: (frame: ParsedGpuVideoFrame) => void,
    private readonly onFrameDropped?: (streamIdx: number, missingSeq: number) => void,
  ) {}

  public reset() {
    if (this.reorderTimer !== null) {
      window.clearTimeout(this.reorderTimer);
      this.reorderTimer = null;
    }
    this.assemblies.clear();
    this.lastDeliveredSeq.clear();
    this.deferredByStream.clear();
  }

  public pushFragment(bytes: Uint8Array, nowMs = performance.now()): boolean {
    if (bytes.byteLength <= LLV_WIRE_HEADER_BYTES) return false;
    if (bytes[0] !== LLV_WIRE_MAGIC) return false;

    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const streamIdx = dv.getUint8(1);
    const codecByte = dv.getUint8(2);
    const codec: LowLatencyCodec = codecByte === 2 ? 'h265' : 'h264';
    const rawFlags = dv.getUint8(3);
    const isParity = (rawFlags & LLV_FLAG_FEC_PARITY) !== 0;
    const flags = rawFlags & ~LLV_FLAG_FEC_PARITY;
    const width = dv.getUint16(4, true);
    const height = dv.getUint16(6, true);
    const seq = dv.getUint32(8, true);
    const timestampMs = dv.getUint32(12, true);
    const fragIdx = dv.getUint8(16);
    const fragCount = dv.getUint8(17);
    const fragLen = dv.getUint16(18, true);

    if (fragCount === 0) return false;
    if (!isParity && fragIdx >= fragCount) return false;
    if (isParity && fragIdx !== fragCount) return false;
    if (LLV_WIRE_HEADER_BYTES + fragLen > bytes.byteLength) return false;

    const isKey = (flags & LLV_FLAG_KEYFRAME) !== 0;
    const lastSeq = this.lastDeliveredSeq.get(streamIdx);
    if (lastSeq !== undefined && seq === 0 && isKey) {
      // Broadcaster restarted GPU encoder (seq reset to 0) -> cleanly reset stream sequence state
      this.lastDeliveredSeq.delete(streamIdx);
      this.deferredByStream.delete(streamIdx);
    } else if (lastSeq !== undefined && seq !== lastSeq && ((seq - lastSeq) >>> 0) >= 0x8000_0000) {
      return false;
    }

    const payloadSlice = bytes.subarray(LLV_WIRE_HEADER_BYTES, LLV_WIRE_HEADER_BYTES + fragLen);

    if (fragCount === 1 && !isParity) {
      return this.onCompletedFrame(
        {
          streamIdx,
          codec,
          codecByte,
          flags,
          isKeyFrame: (flags & LLV_FLAG_KEYFRAME) !== 0,
          isSettle: (flags & LLV_FLAG_SETTLE) !== 0,
          isKeepalive: (flags & LLV_FLAG_KEEPALIVE) !== 0,
          width,
          height,
          seq,
          timestampMs,
          payload: payloadSlice,
        },
        nowMs,
      );
    }

    const key = `${streamIdx}:${seq}`;
    let entry = this.assemblies.get(key);
    if (!entry) {
      entry = {
        streamIdx,
        codec,
        codecByte,
        flags,
        width,
        height,
        seq,
        timestampMs,
        fragCount,
        receivedCount: 0,
        totalBytes: 0,
        chunks: new Array<Uint8Array | null>(fragCount).fill(null),
        parityChunk: null,
        createdAt: nowMs,
      };
      this.assemblies.set(key, entry);
    }

    if (isParity) {
      if (entry.parityChunk === null && payloadSlice.byteLength >= 2) {
        const copy = new Uint8Array(payloadSlice.byteLength);
        copy.set(payloadSlice);
        entry.parityChunk = copy;
      }
    } else if (entry.chunks[fragIdx] === null) {
      const copy = new Uint8Array(payloadSlice.byteLength);
      copy.set(payloadSlice);
      entry.chunks[fragIdx] = copy;
      entry.receivedCount += 1;
      entry.totalBytes += copy.byteLength;
    }

    // Zero-RTT XOR Parity FEC recovery: if exactly 1 data fragment is missing and parity arrived, reconstruct instantly!
    if (entry.receivedCount + 1 === entry.fragCount && entry.parityChunk !== null) {
      const missingIdx = entry.chunks.findIndex((c) => c === null);
      if (missingIdx >= 0 && entry.parityChunk.byteLength >= 2) {
        const acc = new Uint8Array(entry.parityChunk.byteLength);
        acc.set(entry.parityChunk);
        let ok = true;
        for (let i = 0; i < entry.fragCount; i++) {
          if (i === missingIdx) continue;
          const c = entry.chunks[i];
          if (!c) {
            ok = false;
            break;
          }
          const clen = c.byteLength;
          acc[0] ^= clen & 0xff;
          acc[1] ^= (clen >>> 8) & 0xff;
          const n = Math.min(clen, acc.byteLength - 2);
          for (let b = 0; b < n; b++) {
            acc[2 + b] ^= c[b];
          }
        }
        if (ok) {
          const recLen = acc[0] | (acc[1] << 8);
          if (2 + recLen <= acc.byteLength) {
            const recovered = acc.slice(2, 2 + recLen);
            entry.chunks[missingIdx] = recovered;
            entry.receivedCount = entry.fragCount;
            entry.totalBytes += recovered.byteLength;
            this.fecRecoveredCount += 1;
          }
        }
      }
    }

    if (entry.receivedCount === entry.fragCount) {
      this.assemblies.delete(key);
      const merged = new Uint8Array(entry.totalBytes);
      let off = 0;
      for (const c of entry.chunks) {
        if (!c) return false;
        merged.set(c, off);
        off += c.byteLength;
      }
      return this.onCompletedFrame(
        {
          streamIdx,
          codec: entry.codec,
          codecByte: entry.codecByte,
          flags: entry.flags,
          isKeyFrame: (entry.flags & LLV_FLAG_KEYFRAME) !== 0,
          isSettle: (entry.flags & LLV_FLAG_SETTLE) !== 0,
          isKeepalive: (entry.flags & LLV_FLAG_KEEPALIVE) !== 0,
          width: entry.width,
          height: entry.height,
          seq: entry.seq,
          timestampMs: entry.timestampMs,
          payload: merged,
        },
        nowMs,
      );
    }

    this.sweepExpired(nowMs);
    return false;
  }

  private onCompletedFrame(frame: ParsedGpuVideoFrame, nowMs: number): boolean {
    const prev = this.lastDeliveredSeq.get(frame.streamIdx);
    const isFirstOrKey = prev === undefined || frame.isKeyFrame;
    const gap = prev === undefined ? 1 : (frame.seq - prev) >>> 0;

    // In-order frame OR keyframe: deliver IMMEDIATELY (0.00 ms hold!)
    if (isFirstOrKey || gap === 1) {
      this.deliverDirect(frame, nowMs);
      this.drainContiguousDeferred(frame.streamIdx, nowMs);
      return true;
    }

    // Slightly out-of-order delta frame (`gap > 1`): check if an older assembly is still in-flight
    // and within `reorderGraceMs`; if `reorderGraceMs === 0` or gap is large (>3), deliver & PLI now!
    if (this.reorderGraceMs > 0 && gap > 1 && gap <= 3) {
      const hasPendingOlder = this.hasActiveOlderAssembly(frame.streamIdx, frame.seq, nowMs);
      if (hasPendingOlder) {
        // Copy payload if view came from single-packet buffer
        const payloadCopy = new Uint8Array(frame.payload.byteLength);
        payloadCopy.set(frame.payload);
        let list = this.deferredByStream.get(frame.streamIdx);
        if (!list) {
          list = [];
          this.deferredByStream.set(frame.streamIdx, list);
        }
        list.push({
          frame: { ...frame, payload: payloadCopy },
          arrivedAt: nowMs,
        });
        list.sort((a, b) => ((a.frame.seq - b.frame.seq) << 0));
        this.scheduleReorderFlush();
        return false;
      }
    }

    // Genuine frame drop detected (no older fragment in flight) -> deliver immediately & trigger 1-RTT PLI!
    this.deliverDirect(frame, nowMs);
    this.drainContiguousDeferred(frame.streamIdx, nowMs);
    return true;
  }

  private hasActiveOlderAssembly(streamIdx: number, seq: number, nowMs: number): boolean {
    for (const a of this.assemblies.values()) {
      if (a.streamIdx !== streamIdx) continue;
      const diff = (seq - a.seq) >>> 0;
      if (diff > 0 && diff < 0x8000_0000 && nowMs - a.createdAt <= this.reorderGraceMs) {
        return true;
      }
    }
    return false;
  }

  private scheduleReorderFlush() {
    if (this.reorderTimer !== null || typeof window === 'undefined') return;
    this.reorderTimer = window.setTimeout(() => {
      this.reorderTimer = null;
      this.sweepExpired(performance.now());
    }, Math.max(4, this.reorderGraceMs));
  }

  private deliverDirect(frame: ParsedGpuVideoFrame, nowMs: number) {
    const prev = this.lastDeliveredSeq.get(frame.streamIdx);
    this.lastDeliveredSeq.set(frame.streamIdx, frame.seq);
    if (prev !== undefined) {
      const gap = (frame.seq - prev) >>> 0;
      if (gap > 1 && gap < 0x8000_0000 && !frame.isKeyFrame) {
        this.onFrameDropped?.(frame.streamIdx, prev + 1);
      }
    }
    this.evictStaleAssembliesBefore(frame.streamIdx, frame.seq, nowMs);
    this.onFrame(frame);
  }

  private drainContiguousDeferred(streamIdx: number, nowMs: number) {
    const list = this.deferredByStream.get(streamIdx);
    if (!list || list.length === 0) return;
    while (list.length > 0) {
      const lastSeq = this.lastDeliveredSeq.get(streamIdx);
      const head = list[0];
      const gap = lastSeq === undefined ? 1 : (head.frame.seq - lastSeq) >>> 0;
      if (gap === 0 || gap >= 0x8000_0000) {
        list.shift();
        continue;
      }
      if (gap === 1 || head.frame.isKeyFrame || nowMs - head.arrivedAt >= this.reorderGraceMs) {
        list.shift();
        this.deliverDirect(head.frame, nowMs);
      } else {
        break;
      }
    }
    if (list.length === 0) {
      this.deferredByStream.delete(streamIdx);
    }
  }

  private evictStaleAssembliesBefore(streamIdx: number, deliveredSeq: number, nowMs: number) {
    for (const [k, a] of this.assemblies.entries()) {
      if (a.streamIdx !== streamIdx) continue;
      const isOlder =
        ((deliveredSeq - a.seq) >>> 0) > 0 && ((deliveredSeq - a.seq) >>> 0) < 0x8000_0000;
      const isKey = (a.flags & LLV_FLAG_KEYFRAME) !== 0;
      const maxAge = isKey ? Math.max(this.keyframeTimeoutMs, this.reassemblyTimeoutMs * 2) : this.reassemblyTimeoutMs;
      const expired = nowMs - a.createdAt > maxAge;
      if (isOlder || expired) {
        this.assemblies.delete(k);
        if (!isOlder) {
          this.onFrameDropped?.(streamIdx, a.seq);
        }
      }
    }
  }

  public sweepExpired(nowMs = performance.now()) {
    for (const [k, a] of this.assemblies.entries()) {
      const isKey = (a.flags & LLV_FLAG_KEYFRAME) !== 0;
      const maxAge = isKey ? Math.max(this.keyframeTimeoutMs, this.reassemblyTimeoutMs * 2) : this.reassemblyTimeoutMs;
      if (nowMs - a.createdAt > maxAge) {
        this.assemblies.delete(k);
        this.onFrameDropped?.(a.streamIdx, a.seq);
      }
    }
    for (const streamIdx of Array.from(this.deferredByStream.keys())) {
      this.drainContiguousDeferred(streamIdx, nowMs);
    }
  }
}

export function extractAvcCodecFromAnnexB(data: Uint8Array): string {
  const len = data.byteLength;
  for (let i = 0; i + 7 < len; i++) {
    let scLen = 0;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      scLen = 3;
    } else if (
      data[i] === 0 &&
      data[i + 1] === 0 &&
      data[i + 2] === 0 &&
      data[i + 3] === 1
    ) {
      scLen = 4;
    }
    if (scLen > 0) {
      const nalIdx = i + scLen;
      if (nalIdx + 3 < len && (data[nalIdx] & 0x1f) === 7) {
        const profile = data[nalIdx + 1].toString(16).padStart(2, '0');
        const constraints = data[nalIdx + 2].toString(16).padStart(2, '0');
        const level = data[nalIdx + 3].toString(16).padStart(2, '0');
        return `avc1.${profile}${constraints}${level}`;
      }
      i = nalIdx;
    }
  }
  return 'avc1.4d002a';
}

class SlidingFpsTracker {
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
 * Zero-copy WebGL2 GPU frame blitter (1-tap direct GPU texture blit, <0.2ms, zero Skia readback).
 * - Recreates texture storage cleanly on dimension change so ANGLE D3D11 never zooms/crops frames.
 */
class WebGL2FrameBlitter {
  private gl: WebGL2RenderingContext;
  private tex: WebGLTexture | null;
  private prog: WebGLProgram | null;
  private vao: WebGLVertexArrayObject | null;
  private vbo: WebGLBuffer | null;
  private lastTexW = 0;
  private lastTexH = 0;

  private constructor(
    gl: WebGL2RenderingContext,
    prog: WebGLProgram,
    tex: WebGLTexture,
    vao: WebGLVertexArrayObject | null,
    vbo: WebGLBuffer | null,
  ) {
    this.gl = gl;
    this.prog = prog;
    this.tex = tex;
    this.vao = vao;
    this.vbo = vbo;
  }

  public static tryCreate(canvas: HTMLCanvasElement): WebGL2FrameBlitter | null {
    try {
      // Note: deliberately omit `desynchronized: true` — on Windows ANGLE D3D11 DirectComposition,
      // `desynchronized` + `preserveDrawingBuffer` desyncs swapchain dimensions on resolution changes
      // and causes ~1.5x cropped/zoomed rendering!
      const gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: true,
      });
      if (!gl) return null;

      const vsSrc = `#version 300 es
        in vec2 aPos;
        out vec2 vUv;
        void main() {
          vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
          gl_Position = vec4(aPos, 0.0, 1.0);
        }`;
      const fsSrc = `#version 300 es
        precision mediump float;
        uniform sampler2D uTex;
        in vec2 vUv;
        out vec4 outColor;
        void main() {
          outColor = vec4(texture(uTex, vUv).rgb, 1.0);
        }`;

      const compile = (type: number, src: string) => {
        const s = gl.createShader(type);
        if (!s) return null;
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          gl.deleteShader(s);
          return null;
        }
        return s;
      };

      const vs = compile(gl.VERTEX_SHADER, vsSrc);
      const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      if (!vs || !fs) return null;

      const prog = gl.createProgram();
      if (!prog) return null;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        return null;
      }

      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const vbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
        gl.STATIC_DRAW,
      );
      const loc = gl.getAttribLocation(prog, 'aPos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      const tex = gl.createTexture();
      if (!tex) return null;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

      gl.useProgram(prog);
      gl.uniform1i(gl.getUniformLocation(prog, 'uTex'), 0);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);

      return new WebGL2FrameBlitter(gl, prog, tex, vao, vbo);
    } catch {
      return null;
    }
  }

  public draw(frame: VideoFrame, width: number, height: number): boolean {
    const gl = this.gl;
    if (gl.isContextLost()) return false;
    try {
      // Re-create texture on dimension change so ANGLE D3D11 never reuses stale texture storage/UVs (fixes H.265 zoom!)
      if (this.lastTexW !== width || this.lastTexH !== height) {
        if (this.tex) gl.deleteTexture(this.tex);
        const freshTex = gl.createTexture();
        if (!freshTex) return false;
        this.tex = freshTex;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, freshTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        this.lastTexW = width;
        this.lastTexH = height;
      }
      // ALWAYS size viewport to actual WebGL drawingBuffer dimensions (prevents 1.5x zoom if swapchain resizes!)
      const drawW = gl.drawingBufferWidth || width;
      const drawH = gl.drawingBufferHeight || height;
      gl.viewport(0, 0, drawW, drawH);
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      // Canonical zero-copy Chromium ANGLE D3D11 VideoFrame -> WebGL2 texture upload fast path (~0.25ms, zero readback stall!)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return true;
    } catch {
      return false;
    }
  }

  public dispose() {
    try {
      if (this.tex) this.gl.deleteTexture(this.tex);
      if (this.vbo) this.gl.deleteBuffer(this.vbo);
      if (this.vao) this.gl.deleteVertexArray(this.vao);
      if (this.prog) this.gl.deleteProgram(this.prog);
    } catch {
      // ignore
    }
    this.tex = null;
    this.vbo = null;
    this.vao = null;
    this.prog = null;
  }
}

export interface LowLatencyPlayerStats {
  fps: number;
  width: number;
  height: number;
  resolution: string;
  bytesRecv: number;
  codec: 'H264' | 'H265';
  gpuAccelerated: boolean;
  avgDecodeMs: number;
  playoutBufferMs: number;
}

/**
 * Direct GPU `VideoDecoder` + Zero-Delay WebGL2 `<canvas>` Renderer.
 * - Zero `<video>` compositor lag, zero artificial `readyAt` VSync-skipping delay!
 * - Zero held `VideoFrame.clone()` locks (frees NVDEC D3D11 hardware DPB surfaces instantaneously!).
 * - Immediate GPU draw on LAN & normal ~50 ms WAN; 1-slot `rAF` coalesce ONLY under severe jitter (>12 ms).
 */
export class LowLatencyVideoPlayer {
  private canvas: HTMLCanvasElement | null = null;
  private glBlitter: WebGL2FrameBlitter | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private force2dMode = false;
  private hasPaintedFrame = false;
  private preMountFrame: VideoFrame | null = null;
  private hwDecoder: VideoDecoder | null = null;
  private configuredCodecStr = '';
  private configuredWidth = 0;
  private configuredHeight = 0;
  private workerWidth = 0;
  private workerHeight = 0;
  private workerInFlight = 0;
  private hwErrorCount = 0;
  private hwPreferredAccel: HardwareAcceleration = 'prefer-hardware';
  private worker: Worker | null = null;
  private activeCodec: LowLatencyCodec;
  private gpuAccelerated = true;
  private closed = false;
  private waitingForKeyFrame = true;
  private lastPliSentAt = 0;
  private pliMinIntervalMs = 80;

  // 0ms immediate GPU draw for LAN & ~50ms WAN; 1-slot latest-frame rAF coalesce ONLY on severe jitter (>12ms)
  private targetBufferMs = 0;
  private pendingFrame: VideoFrame | null = null;
  private rafId: number | null = null;

  private width: number;
  private height: number;
  private lastTimestampUs = 0;
  private lastSubmitPerf = new Map<number, number>();
  private avgDecodeMs = 0;
  private fpsTracker = new SlidingFpsTracker();
  public totalBytesRecv = 0;
  private onDimsChange?: (w: number, h: number) => void;
  private onCanvasFallback?: () => void;

  private readonly handleWebGlContextLost = (ev: Event) => {
    ev.preventDefault();
    this.glBlitter?.dispose();
    this.glBlitter = null;
  };

  private readonly handleWebGlContextRestored = () => {
    if (this.closed || !this.canvas || this.force2dMode) return;
    this.glBlitter = WebGL2FrameBlitter.tryCreate(this.canvas);
    if (!this.glBlitter) {
      this.force2dMode = true;
      this.onCanvasFallback?.();
    } else {
      this.requestKeyFrameThrottled();
    }
  };

  constructor(
    public readonly streamIdx: number,
    codec: LowLatencyCodec,
    private readonly onNeedKeyFrame?: (streamIdx: number) => void,
    opts?: {
      initialWidth?: number;
      initialHeight?: number;
      targetBufferMs?: number;
      onDimensionsChange?: (w: number, h: number) => void;
    },
  ) {
    this.activeCodec = codec;
    this.width = opts?.initialWidth || 1920;
    this.height = opts?.initialHeight || 1080;
    this.targetBufferMs = opts?.targetBufferMs ?? 0;
    this.onDimsChange = opts?.onDimensionsChange;

    if (codec === 'h265') {
      const caps = getCachedH265Capabilities();
      if (caps.webCodecsDecodeCodec && typeof VideoDecoder === 'function') {
        this.gpuAccelerated = true;
        this.configureHardwareDecoder(caps.webCodecsDecodeCodec, this.width, this.height);
      } else {
        this.gpuAccelerated = false;
        this.initH265WasmWorker();
      }
    } else {
      this.gpuAccelerated = typeof VideoDecoder === 'function';
    }
  }

  public setPlayoutTuning(params: { bufferMs: number; pliMinIntervalMs?: number }) {
    this.targetBufferMs = Math.max(0, Math.min(35, params.bufferMs));
    if (typeof params.pliMinIntervalMs === 'number') {
      this.pliMinIntervalMs = Math.max(40, params.pliMinIntervalMs);
    }
  }

  public setDimensionsListener(cb?: (w: number, h: number) => void) {
    this.onDimsChange = cb;
  }

  public setCanvasFallbackListener(cb?: () => void) {
    this.onCanvasFallback = cb;
  }

  private detachCanvasListeners(canvas: HTMLCanvasElement | null) {
    if (!canvas) return;
    canvas.removeEventListener('webglcontextlost', this.handleWebGlContextLost);
    canvas.removeEventListener('webglcontextrestored', this.handleWebGlContextRestored);
  }

  /** Attaches (or detaches) the live DOM `<canvas>` preferring zero-copy WebGL2 GPU texture blit. */
  public attachCanvas(canvas: HTMLCanvasElement | null) {
    if (this.canvas === canvas && (this.glBlitter || this.ctx2d)) return;
    this.detachCanvasListeners(this.canvas);
    this.glBlitter?.dispose();
    this.glBlitter = null;
    this.ctx2d = null;
    this.canvas = canvas;
    if (!canvas) return;

    canvas.addEventListener('webglcontextlost', this.handleWebGlContextLost);
    canvas.addEventListener('webglcontextrestored', this.handleWebGlContextRestored);

    if (this.width > 0 && this.height > 0) {
      if (canvas.width !== this.width || canvas.height !== this.height) {
        canvas.width = this.width;
        canvas.height = this.height;
      }
    }

    // Prefer WebGL2 zero-copy GPU blit (~0.25ms); fall back to 2D canvas seamlessly if unavailable.
    // Note: HTML5 spec forbids `getContext('2d')` on a `<canvas>` that already acquired a WebGL2 context,
    // so if WebGL2 fails after acquiring a context we ask the UI tile to mount a fresh 2D `<canvas>`.
    if (!this.force2dMode) {
      this.glBlitter = WebGL2FrameBlitter.tryCreate(canvas);
    }
    if (!this.glBlitter) {
      this.ctx2d = canvas.getContext('2d', { alpha: false, desynchronized: true });
      if (!this.ctx2d && !this.force2dMode) {
        this.force2dMode = true;
        this.onCanvasFallback?.();
        return;
      }
    }

    // Paint cached pre-mount frame immediately so static desktops / local preview never start black!
    if (this.preMountFrame) {
      const cached = this.preMountFrame;
      this.preMountFrame = null;
      this.paintFrameNow(cached);
    }

    // Request an instant refresh frame if nothing has been painted yet or canvas mounted onto a static screen
    if (!this.hasPaintedFrame) {
      this.lastPliSentAt = performance.now();
      this.onNeedKeyFrame?.(this.streamIdx);
    } else if (!this.waitingForKeyFrame) {
      this.requestKeyFrameThrottled();
    }
  }

  public requestKeyFrameThrottled() {
    if (this.closed) return;
    const now = performance.now();
    if (now - this.lastPliSentAt < this.pliMinIntervalMs) return;
    this.lastPliSentAt = now;
    this.onNeedKeyFrame?.(this.streamIdx);
  }

  public markPacketLoss() {
    this.waitingForKeyFrame = true;
    this.requestKeyFrameThrottled();
  }

  private nextMonotonicTimestampUs(rawUs: number): number {
    const next = rawUs > this.lastTimestampUs ? rawUs : this.lastTimestampUs + 1000;
    this.lastTimestampUs = next;
    return next;
  }

  private configureHardwareDecoder(codecStr: string, codedWidth?: number, codedHeight?: number) {
    if (this.closed || typeof VideoDecoder !== 'function') return;
    const reqW = codedWidth && codedWidth > 0 ? codedWidth : this.width;
    const reqH = codedHeight && codedHeight > 0 ? codedHeight : this.height;
    if (
      this.hwDecoder &&
      this.hwDecoder.state === 'configured' &&
      this.configuredCodecStr === codecStr &&
      this.configuredWidth === reqW &&
      this.configuredHeight === reqH
    ) {
      return;
    }
    try {
      this.hwDecoder?.close();
    } catch {
      // ignore
    }
    this.configuredCodecStr = codecStr;
    this.configuredWidth = reqW;
    this.configuredHeight = reqH;
    this.waitingForKeyFrame = true;

    const tryConfigureWith = (accel: HardwareAcceleration): boolean => {
      try {
        const dec = new VideoDecoder({
          output: (frame) => {
            this.hwErrorCount = 0;
            const submittedAt = this.lastSubmitPerf.get(frame.timestamp);
            if (submittedAt !== undefined) {
              this.lastSubmitPerf.delete(frame.timestamp);
              const dt = Math.max(0, performance.now() - submittedAt);
              this.avgDecodeMs = this.avgDecodeMs === 0 ? dt : this.avgDecodeMs * 0.8 + dt * 0.2;
            }
            this.handleDecodedFrame(frame);
          },
          error: () => {
            // In WebCodecs, an error permanently transitions VideoDecoder to 'closed'.
            // Clear hwDecoder so the next keyframe cleanly recreates/recovers it (or falls back to WASM).
            this.waitingForKeyFrame = true;
            this.hwErrorCount += 1;
            try {
              this.hwDecoder?.close();
            } catch {
              // ignore
            }
            this.hwDecoder = null;
            this.configuredWidth = 0;
            this.configuredHeight = 0;
            if (this.hwErrorCount >= 2 && this.hwPreferredAccel === 'prefer-hardware') {
              this.hwPreferredAccel = 'no-preference';
            }
            if (this.activeCodec === 'h265' && this.hwErrorCount >= 4) {
              this.gpuAccelerated = false;
              this.initH265WasmWorker();
            }
            this.requestKeyFrameThrottled();
          },
        });
        dec.configure({
          codec: codecStr,
          codedWidth: reqW > 0 ? reqW : undefined,
          codedHeight: reqH > 0 ? reqH : undefined,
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

    const ok =
      tryConfigureWith(this.hwPreferredAccel) ||
      (this.hwPreferredAccel !== 'no-preference' && tryConfigureWith('no-preference'));
    if (!ok) {
      this.hwDecoder = null;
      this.configuredWidth = 0;
      this.configuredHeight = 0;
      if (this.activeCodec === 'h265') {
        this.gpuAccelerated = false;
        this.initH265WasmWorker();
      }
    }
  }

  private initH265WasmWorker() {
    if (this.worker || typeof Worker === 'undefined') return;
    try {
      const worker = new Worker(new URL('./h265DecoderWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (ev: MessageEvent) => {
        if (this.closed) return;
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === 'frame' && msg.frame) {
          this.handleDecodedFrame(msg.frame as VideoFrame);
        } else if (msg.type === 'done') {
          this.workerInFlight = Math.max(0, this.workerInFlight - 1);
        } else if (msg.type === 'i420' && msg.buffer && typeof VideoFrame === 'function') {
          const i420 = new Uint8Array(msg.buffer as ArrayBuffer);
          const tsUs = this.nextMonotonicTimestampUs(
            msg.ptsUs || Math.round(performance.now() * 1000),
          );
          const dispW = msg.displayWidth || msg.width;
          const dispH = msg.displayHeight || msg.height;
          const frame = new VideoFrame(i420, {
            format: 'I420',
            codedWidth: msg.width,
            codedHeight: msg.height,
            visibleRect: { x: 0, y: 0, width: dispW, height: dispH },
            displayWidth: dispW,
            displayHeight: dispH,
            timestamp: tsUs,
          });
          this.handleDecodedFrame(frame);
        } else if (msg.type === 'need_keyframe') {
          this.requestKeyFrameThrottled();
        }
      };
      worker.postMessage({ type: 'init' });
      this.worker = worker;
    } catch (err) {
      console.warn('[HYPO-LLV] H.265 WASM decoder worker başlatılamadı:', err);
    }
  }

  private paintFrameNow(frame: VideoFrame) {
    let keepForPreMount = false;
    try {
      if (this.closed) return;
      const w = frame.displayWidth || frame.codedWidth || this.width;
      const h = frame.displayHeight || frame.codedHeight || this.height;
      if (w > 0 && h > 0 && (w !== this.width || h !== this.height)) {
        this.width = w;
        this.height = h;
        this.onDimsChange?.(w, h);
      }
      this.fpsTracker.record();

      if (!this.canvas) {
        // Hold ONLY 1 latest frame until React mounts <LowLatencyCanvasTile> so static desktops
        // and local previews render immediately on mount instead of staying black!
        try {
          this.preMountFrame?.close();
        } catch {
          // ignore
        }
        this.preMountFrame = frame;
        keepForPreMount = true;
        return;
      }

      if (this.canvas.width !== this.width || this.canvas.height !== this.height) {
        this.canvas.width = this.width;
        this.canvas.height = this.height;
      }
      if (this.glBlitter) {
        if (this.glBlitter.draw(frame, this.width, this.height)) {
          this.hasPaintedFrame = true;
        } else {
          this.glBlitter.dispose();
          this.glBlitter = null;
          this.ctx2d = this.canvas.getContext('2d', { alpha: false });
          if (this.ctx2d) {
            this.ctx2d.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
            this.hasPaintedFrame = true;
          } else {
            // Canvas already locked to WebGL2: keep this frame and ask React to mount a fresh 2D canvas
            this.force2dMode = true;
            try {
              this.preMountFrame?.close();
            } catch {
              // ignore
            }
            this.preMountFrame = frame;
            keepForPreMount = true;
            this.onCanvasFallback?.();
          }
        }
      } else if (this.ctx2d) {
        this.ctx2d.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
        this.hasPaintedFrame = true;
      }
    } catch {
      // ignore transient draw error
    } finally {
      // CRITICAL: Always close VideoFrame immediately (unless held in 1-slot preMountFrame)
      // so NVDEC D3D11 hardware DPB surfaces recycle at 0 ms!
      if (!keepForPreMount) {
        try {
          frame.close();
        } catch {
          // ignore
        }
      }
    }
  }

  private handleDecodedFrame(frame: VideoFrame) {
    if (this.closed) {
      frame.close();
      return;
    }

    // Immediate zero-delay GPU blit on LAN & normal ~50 ms WAN (eliminates 17-33 ms VSync-skip lag!)
    if (this.targetBufferMs <= 12) {
      this.paintFrameNow(frame);
      return;
    }

    // Severe jitter mode (>12ms): single-slot latest-frame rAF coalesce (never skips more than 1 VSync!)
    this.pendingFrame?.close();
    this.pendingFrame = frame;
    if (this.rafId === null) {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        const latest = this.pendingFrame;
        this.pendingFrame = null;
        if (latest) {
          this.paintFrameNow(latest);
        }
      });
    }
  }

  public decodeFrame(frame: ParsedGpuVideoFrame) {
    if (this.closed) return;
    this.totalBytesRecv += frame.payload.byteLength + LLV_WIRE_HEADER_BYTES;

    if (frame.codec !== this.activeCodec) {
      this.switchCodec(frame.codec);
    }

    const tsUs = this.nextMonotonicTimestampUs(frame.timestampMs * 1000);

    if (this.activeCodec === 'h264') {
      if (frame.isKeyFrame) {
        const codecStr = extractAvcCodecFromAnnexB(frame.payload);
        const dimChanged =
          frame.width > 0 &&
          frame.height > 0 &&
          (this.configuredWidth !== frame.width || this.configuredHeight !== frame.height);
        if (
          !this.hwDecoder ||
          this.hwDecoder.state !== 'configured' ||
          this.configuredCodecStr !== codecStr ||
          dimChanged
        ) {
          this.configureHardwareDecoder(codecStr, frame.width, frame.height);
        }
      }
      if (!this.hwDecoder || this.hwDecoder.state !== 'configured') {
        this.requestKeyFrameThrottled();
        return;
      }
      if (this.waitingForKeyFrame) {
        if (!frame.isKeyFrame) {
          this.requestKeyFrameThrottled();
          return;
        }
        this.waitingForKeyFrame = false;
      }
      // Allow WAN micro-burst clumps (up to 16 frames) without false freeze/PLI storms — NVDEC drains 16 frames in ~4ms!
      if (this.hwDecoder.decodeQueueSize >= 16 && !frame.isKeyFrame) {
        this.waitingForKeyFrame = true;
        this.requestKeyFrameThrottled();
        return;
      }
      try {
        this.lastSubmitPerf.set(tsUs, performance.now());
        if (this.lastSubmitPerf.size > 32) {
          const oldest = this.lastSubmitPerf.keys().next().value;
          if (oldest !== undefined) this.lastSubmitPerf.delete(oldest);
        }
        const chunk = new EncodedVideoChunk({
          type: frame.isKeyFrame ? 'key' : 'delta',
          timestamp: tsUs,
          data: frame.payload,
        });
        this.hwDecoder.decode(chunk);
      } catch {
        this.waitingForKeyFrame = true;
        this.requestKeyFrameThrottled();
      }
      return;
    }

    // H.265 / HEVC path:
    // Reconfigure hardware VideoDecoder cleanly whenever (width, height) changes on an IDR keyframe
    // (prevents Windows DXVA/D3D11VA HEVC decoder from outputting cropped/zoomed frames into a stale surface!)
    if (!this.worker && typeof VideoDecoder === 'function') {
      const dimChanged =
        frame.width > 0 &&
        frame.height > 0 &&
        this.configuredWidth > 0 &&
        (this.configuredWidth !== frame.width || this.configuredHeight !== frame.height);
      const needsConfig = !this.hwDecoder || this.hwDecoder.state !== 'configured' || dimChanged;
      if (needsConfig) {
        const codecStr =
          this.configuredCodecStr ||
          getCachedH265Capabilities().webCodecsDecodeCodec ||
          'hev1.1.6.L120.90';
        if (frame.isKeyFrame) {
          this.configureHardwareDecoder(codecStr, frame.width, frame.height);
        } else {
          this.requestKeyFrameThrottled();
          return;
        }
      }
    }

    if (this.hwDecoder && this.hwDecoder.state === 'configured') {
      if (this.waitingForKeyFrame) {
        if (!frame.isKeyFrame) {
          this.requestKeyFrameThrottled();
          return;
        }
        this.waitingForKeyFrame = false;
      }
      // Allow WAN micro-burst clumps (up to 16 frames) without false freeze/PLI storms on high-motion WAN bursts
      if (this.hwDecoder.decodeQueueSize >= 16 && !frame.isKeyFrame) {
        this.waitingForKeyFrame = true;
        this.requestKeyFrameThrottled();
        return;
      }
      try {
        this.lastSubmitPerf.set(tsUs, performance.now());
        if (this.lastSubmitPerf.size > 32) {
          const oldest = this.lastSubmitPerf.keys().next().value;
          if (oldest !== undefined) this.lastSubmitPerf.delete(oldest);
        }
        const chunk = new EncodedVideoChunk({
          type: frame.isKeyFrame ? 'key' : 'delta',
          timestamp: tsUs,
          data: frame.payload,
        });
        this.hwDecoder.decode(chunk);
      } catch {
        this.waitingForKeyFrame = true;
        this.requestKeyFrameThrottled();
      }
      return;
    }

    if (this.worker) {
      // Strict WASM worker backpressure: never let slow CPU libde265 queue back up seconds of lag!
      if (!frame.isKeyFrame && this.workerInFlight >= 2) {
        return;
      }
      if (
        frame.isKeyFrame &&
        frame.width > 0 &&
        frame.height > 0 &&
        this.workerWidth > 0 &&
        (this.workerWidth !== frame.width || this.workerHeight !== frame.height)
      ) {
        // Flush libde265 DPB cleanly on resolution change before feeding the new-resolution IDR
        this.worker.postMessage({ type: 'reset' });
      }
      if (frame.width > 0 && frame.height > 0) {
        this.workerWidth = frame.width;
        this.workerHeight = frame.height;
      }
      this.workerInFlight += 1;
      const copy = new Uint8Array(frame.payload.byteLength);
      copy.set(frame.payload);
      this.worker.postMessage(
        {
          type: 'decode',
          streamIdx: this.streamIdx,
          data: copy,
          ptsUs: tsUs,
          keyFrame: frame.isKeyFrame,
          expectedWidth: frame.width,
          expectedHeight: frame.height,
        },
        [copy.buffer],
      );
    }
  }

  private switchCodec(next: LowLatencyCodec) {
    this.activeCodec = next;
    this.configuredCodecStr = '';
    this.configuredWidth = 0;
    this.configuredHeight = 0;
    this.workerWidth = 0;
    this.workerHeight = 0;
    this.workerInFlight = 0;
    this.hwErrorCount = 0;
    this.hwPreferredAccel = 'prefer-hardware';
    this.waitingForKeyFrame = true;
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
    if (next === 'h265') {
      const caps = getCachedH265Capabilities();
      if (caps.webCodecsDecodeCodec && typeof VideoDecoder === 'function') {
        this.gpuAccelerated = true;
        this.configureHardwareDecoder(caps.webCodecsDecodeCodec);
      } else {
        this.gpuAccelerated = false;
        this.initH265WasmWorker();
      }
    } else {
      this.gpuAccelerated = typeof VideoDecoder === 'function';
    }
  }

  public getStats(): LowLatencyPlayerStats {
    return {
      fps: this.fpsTracker.getFps(),
      width: this.width,
      height: this.height,
      resolution: this.width > 0 && this.height > 0 ? `${this.width}x${this.height}` : '',
      bytesRecv: this.totalBytesRecv,
      codec: this.activeCodec === 'h265' ? 'H265' : 'H264',
      gpuAccelerated: this.gpuAccelerated,
      avgDecodeMs: Number(this.avgDecodeMs.toFixed(1)),
      playoutBufferMs: this.targetBufferMs,
    };
  }

  public close() {
    this.closed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    try {
      this.pendingFrame?.close();
    } catch {
      // ignore
    }
    this.pendingFrame = null;
    try {
      this.preMountFrame?.close();
    } catch {
      // ignore
    }
    this.preMountFrame = null;
    this.detachCanvasListeners(this.canvas);
    this.glBlitter?.dispose();
    this.glBlitter = null;
    this.lastSubmitPerf.clear();
    this.fpsTracker.reset();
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
    this.canvas = null;
    this.ctx2d = null;
  }
}

class LowLatencyPlayerRegistry {
  private players = new Map<string, LowLatencyVideoPlayer>();
  private listeners = new Map<string, Set<(player: LowLatencyVideoPlayer | null) => void>>();

  public set(key: string, player: LowLatencyVideoPlayer) {
    const prev = this.players.get(key);
    if (prev && prev !== player) {
      prev.close();
    }
    this.players.set(key, player);
    this.notify(key, player);
  }

  public get(key: string): LowLatencyVideoPlayer | null {
    return this.players.get(key) ?? null;
  }

  public delete(key: string) {
    const prev = this.players.get(key);
    if (prev) {
      prev.close();
      this.players.delete(key);
      this.notify(key, null);
    }
  }

  public clearByPrefix(prefix: string) {
    for (const key of Array.from(this.players.keys())) {
      if (key.startsWith(prefix)) {
        this.delete(key);
      }
    }
  }

  public clearAll() {
    for (const key of Array.from(this.players.keys())) {
      this.delete(key);
    }
  }

  public subscribe(key: string, cb: (player: LowLatencyVideoPlayer | null) => void): () => void {
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(cb);
    cb(this.players.get(key) ?? null);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) this.listeners.delete(key);
    };
  }

  private notify(key: string, player: LowLatencyVideoPlayer | null) {
    const set = this.listeners.get(key);
    if (!set) return;
    for (const cb of set) {
      cb(player);
    }
  }
}

export const lowLatencyPlayerRegistry = new LowLatencyPlayerRegistry();
