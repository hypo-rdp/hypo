import {
  isTauriEnv,
  rdpCaptureScreenshot,
  recorderCaptureStartMonitors,
  recorderCaptureStartWindow,
  recorderCaptureStop,
} from '../bridge/tauri';
import { parseNativeCapturePacket } from '../rdp/nativeCaptureBridge';
import { generateVideoPosterDataUrl } from '../utils/chatMedia';

export interface CapturedMediaResult {
  blob: Blob;
  filename: string;
  mimeType: string;
  previewUrl: string;
  durationSec?: number;
  posterDataUrl?: string;
}

export type ScreenRecordSource =
  | { kind: 'monitor'; monitorId: string; label: string }
  | { kind: 'window'; hwnd: number; label: string };

function pickSupportedMime(candidates: string[], fallback: string): string {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return fallback;
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c)) return c;
  }
  return fallback;
}

export function pickSupportedVoiceMime(): string {
  return pickSupportedMime(
    [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4;codecs=mp4a.40.2',
      'audio/mp4',
      'audio/aac',
      'audio/ogg;codecs=opus',
    ],
    '',
  );
}

export function extensionForVoiceMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('mp4') || lower.includes('aac') || lower.includes('m4a')) return 'm4a';
  if (lower.includes('ogg')) return 'ogg';
  return 'webm';
}
function timestampSlug(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Captures a single crisp screenshot of a monitor or window as a JPEG Blob ready for preview/send/save.
 */
export async function captureChatScreenshot(
  source?: { monitorId?: string | null; hwnd?: number | null },
): Promise<CapturedMediaResult> {
  if (isTauriEnv()) {
    const bytes = await rdpCaptureScreenshot(source?.monitorId ?? null, source?.hwnd ?? null);
    const blob = new Blob([bytes as BlobPart], { type: 'image/jpeg' });
    return {
      blob,
      filename: `ekran-goruntusu-${timestampSlug()}.jpg`,
      mimeType: 'image/jpeg',
      previewUrl: URL.createObjectURL(blob),
    };
  }

  // Browser preview fallback
  const ds = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  try {
    const video = document.createElement('video');
    video.srcObject = ds;
    video.muted = true;
    await video.play();
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 1280;
    canvas.height = video.videoHeight || 720;
    const ctx = canvas.getContext('2d');
    ctx?.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Görüntü oluşturulamadı'))), 'image/jpeg', 0.92);
    });
    return {
      blob,
      filename: `ekran-goruntusu-${timestampSlug()}.jpg`,
      mimeType: 'image/jpeg',
      previewUrl: URL.createObjectURL(blob),
    };
  } finally {
    ds.getTracks().forEach((t) => t.stop());
  }
}

/**
 * Records a voice message directly from the user's microphone and ALWAYS stops all mic tracks
 * immediately upon stop() or cancel() so zero background mic capture or traffic leaks.
 */
export class VoiceNoteRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;

  public async start(inputDeviceId?: string): Promise<void> {
    this.cleanup();
    const constraints: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 48000,
    };
    if (inputDeviceId && inputDeviceId !== 'default') {
      constraints.deviceId = { ideal: inputDeviceId };
    }
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
    const mime = pickSupportedVoiceMime();
    this.chunks = [];
    const options: MediaRecorderOptions = { audioBitsPerSecond: 64_000 };
    if (mime) options.mimeType = mime;
    this.recorder = new MediaRecorder(this.stream, options);
    this.recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    this.startedAt = performance.now();
    this.recorder.start(200);
  }

  public async stop(): Promise<CapturedMediaResult> {
    const rec = this.recorder;
    if (!rec) throw new Error('Aktif ses kaydı yok');
    const mime = rec.mimeType || 'audio/webm';
    const durationSec = Math.max(0.5, (performance.now() - this.startedAt) / 1000);

    const blob = await new Promise<Blob>((resolve) => {
      rec.onstop = () => {
        resolve(new Blob(this.chunks, { type: mime }));
      };
      if (rec.state !== 'inactive') {
        rec.stop();
      } else {
        resolve(new Blob(this.chunks, { type: mime }));
      }
    });

    this.cleanup();
    const ext = extensionForVoiceMime(mime);
    return {
      blob,
      filename: `ses-kaydi-${timestampSlug()}.${ext}`,
      mimeType: mime,
      previewUrl: URL.createObjectURL(blob),
      durationSec,
    };
  }

  public cancel() {
    if (this.recorder && this.recorder.state !== 'inactive') {
      try {
        this.recorder.stop();
      } catch {
        // ignore
      }
    }
    this.cleanup();
  }

  private cleanup() {
    this.recorder = null;
    this.chunks = [];
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }
}

/**
 * Independent Screen/Window Video Recorder for Chat with Start / Pause / Resume / Stop.
 * Uses dedicated Rust `recorder_capture` so it never conflicts with live screen broadcasting!
 */
export class ScreenVideoRecorder {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private canvasStream: MediaStream | null = null;
  private micStream: MediaStream | null = null;
  private fallbackDisplayStream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private active = false;
  private paused = false;
  private busyDecode = false;
  private pendingPacket: Uint8Array | null = null;
  private accumulatedMs = 0;
  private segmentStartMs = 0;

  public get isRecording(): boolean {
    return this.active;
  }

  public get isPaused(): boolean {
    return this.paused;
  }

  public getElapsedSeconds(): number {
    const running = this.active && !this.paused ? performance.now() - this.segmentStartMs : 0;
    return Math.max(0, (this.accumulatedMs + running) / 1000);
  }

  private handlePacket = (packet: Uint8Array) => {
    if (!this.active || this.paused) return;
    if (this.busyDecode) {
      this.pendingPacket = packet;
      return;
    }
    void this.decodeFrame(packet);
  };

  private async decodeFrame(packet: Uint8Array) {
    const parsed = parseNativeCapturePacket(packet);
    if (!parsed || !this.canvas || !this.ctx) return;
    this.busyDecode = true;
    try {
      const blob = new Blob([parsed.jpeg as BlobPart], { type: 'image/jpeg' });
      const bmp = await createImageBitmap(blob);
      try {
        if (this.canvas.width !== bmp.width || this.canvas.height !== bmp.height) {
          this.canvas.width = bmp.width;
          this.canvas.height = bmp.height;
        }
        this.ctx.drawImage(bmp, 0, 0);
      } finally {
        bmp.close();
      }
    } catch {
      // ignore transient decode error
    } finally {
      this.busyDecode = false;
      const queued = this.pendingPacket;
      this.pendingPacket = null;
      if (queued && this.active && !this.paused) {
        void this.decodeFrame(queued);
      }
    }
  }

  public async start(
    source: ScreenRecordSource,
    options?: { includeMic?: boolean; inputDeviceId?: string },
  ): Promise<void> {
    await this.cancel();
    this.active = true;
    this.paused = false;
    this.chunks = [];
    this.accumulatedMs = 0;

    let combinedTracks: MediaStreamTrack[] = [];

    if (isTauriEnv()) {
      const info =
        source.kind === 'monitor'
          ? (
              await recorderCaptureStartMonitors(
                [source.monitorId],
                30,
                1920,
                88,
                this.handlePacket,
              )
            )[0]
          : await recorderCaptureStartWindow(source.hwnd, 30, 1920, 88, this.handlePacket);

      this.canvas = document.createElement('canvas');
      this.canvas.width = Math.max(16, info?.width || 1280);
      this.canvas.height = Math.max(16, info?.height || 720);
      this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
      if (this.ctx) {
        this.ctx.fillStyle = '#05070D';
        this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      }
      this.canvasStream = this.canvas.captureStream(30);
      combinedTracks = [...this.canvasStream.getVideoTracks()];
    } else {
      this.fallbackDisplayStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 60 } },
        audio: true,
      });
      combinedTracks = [...this.fallbackDisplayStream.getTracks()];
    }

    if (options?.includeMic) {
      try {
        const audioConstraint: MediaTrackConstraints = {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        };
        if (options.inputDeviceId && options.inputDeviceId !== 'default') {
          audioConstraint.deviceId = { ideal: options.inputDeviceId };
        }
        this.micStream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraint,
          video: false,
        });
        combinedTracks.push(...this.micStream.getAudioTracks());
      } catch {
        // continue recording video without mic if unavailable
      }
    }

    const combined = new MediaStream(combinedTracks);
    const mime = pickSupportedMime(
      [
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=h264,opus',
        'video/webm',
      ],
      'video/webm',
    );

    this.recorder = new MediaRecorder(combined, {
      mimeType: mime,
      videoBitsPerSecond: 4_500_000,
    });
    this.recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    this.segmentStartMs = performance.now();
    this.recorder.start(250);
  }

  public pause() {
    if (!this.active || this.paused || !this.recorder) return;
    if (this.recorder.state === 'recording') {
      this.recorder.pause();
    }
    this.accumulatedMs += performance.now() - this.segmentStartMs;
    this.paused = true;
  }

  public resume() {
    if (!this.active || !this.paused || !this.recorder) return;
    if (this.recorder.state === 'paused') {
      this.recorder.resume();
    }
    this.segmentStartMs = performance.now();
    this.paused = false;
  }

  public async stop(): Promise<CapturedMediaResult> {
    const rec = this.recorder;
    if (!rec) throw new Error('Aktif ekran video kaydı yok');
    const durationSec = Math.max(0.5, this.getElapsedSeconds());
    const mime = rec.mimeType || 'video/webm';

    const blob = await new Promise<Blob>((resolve) => {
      rec.onstop = () => {
        resolve(new Blob(this.chunks, { type: mime }));
      };
      if (rec.state !== 'inactive') {
        rec.stop();
      } else {
        resolve(new Blob(this.chunks, { type: mime }));
      }
    });

    await this.cleanup();
    const { posterDataUrl } = await generateVideoPosterDataUrl(blob);

    return {
      blob,
      filename: `ekran-kaydi-${timestampSlug()}.webm`,
      mimeType: mime,
      previewUrl: URL.createObjectURL(blob),
      durationSec,
      posterDataUrl,
    };
  }

  public async cancel(): Promise<void> {
    if (this.recorder && this.recorder.state !== 'inactive') {
      try {
        this.recorder.stop();
      } catch {
        // ignore
      }
    }
    await this.cleanup();
  }

  private async cleanup(): Promise<void> {
    this.active = false;
    this.paused = false;
    this.pendingPacket = null;
    this.recorder = null;
    this.chunks = [];
    await recorderCaptureStop().catch(() => {});
    if (this.canvasStream) {
      this.canvasStream.getTracks().forEach((t) => t.stop());
      this.canvasStream = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
    }
    if (this.fallbackDisplayStream) {
      this.fallbackDisplayStream.getTracks().forEach((t) => t.stop());
      this.fallbackDisplayStream = null;
    }
    this.canvas = null;
    this.ctx = null;
  }
}
