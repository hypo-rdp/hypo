import { audioStartLoopback, audioStopLoopback, isTauriEnv } from '../bridge/tauri';

const WORKLET_CODE = `
class WasapiRingBufferProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 48000 * 2; // 1 second stereo interleaved ring buffer
    this.buf = new Float32Array(this.capacity);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.count = 0;

    this.port.onmessage = (ev) => {
      const samples = ev.data;
      if (!(samples instanceof Float32Array)) return;
      for (let i = 0; i < samples.length; i++) {
        if (this.count >= this.capacity) {
          this.readIdx = (this.readIdx + 1) % this.capacity;
          this.count--;
        }
        this.buf[this.writeIdx] = samples[i];
        this.writeIdx = (this.writeIdx + 1) % this.capacity;
        this.count++;
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const left = out[0];
    const right = out[1] || out[0];
    const frames = left.length;

    for (let i = 0; i < frames; i++) {
      if (this.count >= 2) {
        left[i] = this.buf[this.readIdx];
        this.readIdx = (this.readIdx + 1) % this.capacity;
        right[i] = this.buf[this.readIdx];
        this.readIdx = (this.readIdx + 1) % this.capacity;
        this.count -= 2;
      } else {
        left[i] = 0;
        right[i] = 0;
      }
    }
    return true;
  }
}
registerProcessor('wasapi-ring-buffer', WasapiRingBufferProcessor);
`;

/**
 * Bridges native Rust WASAPI Loopback (system-wide or per-process audio)
 * directly into a WebRTC-ready MediaStream via AudioWorklet for Trystero addStream().
 */
export class SystemAudioBridge {
  private ctx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private gainNode: GainNode | null = null;
  private stream: MediaStream | null = null;
  private activeLabel: string | null = null;
  private fallbackDisplayStream: MediaStream | null = null;

  public get currentStream(): MediaStream | null {
    return this.stream;
  }

  public get label(): string | null {
    return this.activeLabel;
  }

  public async start(targetPid: number | null, label: string, volume = 0.85): Promise<MediaStream> {
    await this.stop();

    if (!isTauriEnv()) {
      // Browser preview fallback using getDisplayMedia audio track
      const ds = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      ds.getVideoTracks().forEach((t) => t.stop());
      this.fallbackDisplayStream = ds;
      this.stream = new MediaStream(ds.getAudioTracks());
      this.activeLabel = label || 'Tarayıcı Sistem Sesi';
      return this.stream;
    }

    this.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    try {
      await this.ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }

    this.workletNode = new AudioWorkletNode(this.ctx, 'wasapi-ring-buffer', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    this.gainNode = this.ctx.createGain();
    this.gainNode.gain.value = volume;

    const dest = this.ctx.createMediaStreamDestination();
    this.workletNode.connect(this.gainNode);
    this.gainNode.connect(dest);

    const startedLabel = await audioStartLoopback(targetPid, (bytes) => {
      if (!this.workletNode || bytes.byteLength < 8) return;
      const aligned = bytes.byteOffset % 4 === 0
        ? new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4))
        : new Float32Array(bytes.slice().buffer);
      this.workletNode.port.postMessage(aligned, [aligned.buffer]);
    });

    this.stream = dest.stream;
    this.activeLabel = label || startedLabel;
    return this.stream;
  }

  public setVolume(volume: number) {
    if (this.gainNode) {
      this.gainNode.gain.value = Math.max(0, Math.min(2, volume));
    }
  }

  public async stop(): Promise<void> {
    await audioStopLoopback().catch(() => {});
    if (this.fallbackDisplayStream) {
      this.fallbackDisplayStream.getTracks().forEach((t) => t.stop());
      this.fallbackDisplayStream = null;
    }
    if (this.workletNode) {
      try {
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    if (this.ctx) {
      await this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.gainNode = null;
    this.stream = null;
    this.activeLabel = null;
  }
}

export const systemAudioBridge = new SystemAudioBridge();
