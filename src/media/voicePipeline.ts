import {
  GtcrnWorkletNode,
  NoiseGateWorkletNode,
  RnnoiseWorkletNode,
  SpeexWorkletNode,
  loadGtcrn,
  loadRnnoise,
  loadSpeex,
} from '@sapphi-red/web-noise-suppressor';
import rnnoiseWorkletUrl from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url';
import rnnoiseWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url';
import rnnoiseSimdWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url';
import speexWorkletUrl from '@sapphi-red/web-noise-suppressor/speexWorklet.js?url';
import speexWasmUrl from '@sapphi-red/web-noise-suppressor/speex.wasm?url';
import gtcrnWorkletUrl from '@sapphi-red/web-noise-suppressor/gtcrnWorklet.js?url';
import gtcrnWasmUrl from '@sapphi-red/web-noise-suppressor/gtcrn.wasm?url';
import noiseGateWorkletUrl from '@sapphi-red/web-noise-suppressor/noiseGateWorklet.js?url';
import type { AiDenoiserMode, AudioSettings } from '../bridge/tauri';

export interface AudioDeviceOption {
  deviceId: string;
  label: string;
  kind: 'audioinput' | 'audiooutput';
}

export interface PeerAudioNode {
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  panner: StereoPannerNode;
  audioEl: HTMLAudioElement;
}

type DestroyableNode = AudioNode & { destroy?: () => void };

/**
 * Studio-grade WebAudio DSP pipeline for HYPO:
 * Mic (chosen input device)
 *   -> High-Pass Filter (80-160Hz fan/keyboard rumble killer)
 *   -> AI Denoiser AudioWorklet (RNNoise SIMD / GTCRN Deep Learning / SpeexDSP)
 *   -> Noise Gate AudioWorklet (dB open/close threshold + hold ms)
 *   -> Input Gain
 *   -> Voice Presence EQ (3kHz clarity boost)
 *   -> DynamicsCompressor / Ceiling Limiter
 *   -> Analyser (live dB/RMS meter + VAD)
 *   -> Gate Gain (Mute / PTT) -> WebRTC MediaStreamDestination (+ optional Mic Test Loopback)
 *
 * Remote streams -> Per-peer Gain + StereoPanner -> Master/Clutch -> Chosen Output Device (setSinkId)
 */
export class VoicePipeline {
  private ctx: AudioContext | null = null;
  private loadedWorklets = new Set<string>();
  private rawMicStream: MediaStream | null = null;
  private processedStream: MediaStream | null = null;

  private micSource: MediaStreamAudioSourceNode | null = null;
  private highpass: BiquadFilterNode | null = null;
  private aiNode: DestroyableNode | null = null;
  private noiseGateNode: AudioNode | null = null;
  private inputGain: GainNode | null = null;
  private presenceEq: BiquadFilterNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private gateGain: GainNode | null = null;
  private loopbackGain: GainNode | null = null;
  private destNode: MediaStreamAudioDestinationNode | null = null;

  private masterOutGain: GainNode | null = null;
  private masterOutDest: MediaStreamAudioDestinationNode | null = null;
  private masterSinkEl: HTMLAudioElement | null = null;

  private peerNodes = new Map<string, PeerAudioNode>();
  private rafId: number | null = null;
  private settings: AudioSettings | null = null;
  private activeAiMode: AiDenoiserMode = 'off';

  private muted = false;
  private deafened = false;
  private clutch = false;
  private pttPressed = false;
  private pttReleaseTimer: number | null = null;
  private speaking = false;
  private micTestEnabled = false;
  private transmitting = false;
  private vadHangoverUntil = 0;
  private onSpeakingChange?: (speaking: boolean, level: number) => void;
  private onTransmissionChange?: (transmitting: boolean, track: MediaStreamTrack | null) => void;

  public static async enumerateDevices(): Promise<{
    inputs: AudioDeviceOption[];
    outputs: AudioDeviceOption[];
  }> {
    if (!navigator.mediaDevices?.enumerateDevices) {
      return { inputs: [], outputs: [] };
    }
    const list = await navigator.mediaDevices.enumerateDevices();
    const inputs: AudioDeviceOption[] = [];
    const outputs: AudioDeviceOption[] = [];
    for (const d of list) {
      if (d.kind === 'audioinput') {
        inputs.push({
          deviceId: d.deviceId,
          label: d.label || `Mikrofon (${inputs.length + 1})`,
          kind: 'audioinput',
        });
      } else if (d.kind === 'audiooutput') {
        outputs.push({
          deviceId: d.deviceId,
          label: d.label || `Kulaklık / Hoparlör (${outputs.length + 1})`,
          kind: 'audiooutput',
        });
      }
    }
    return { inputs, outputs };
  }

  private async ensureContext(outputDeviceId?: string): Promise<AudioContext> {
    if (!this.ctx) {
      const AudioCtxCtor =
        typeof window !== 'undefined'
          ? window.AudioContext ||
            (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          : AudioContext;
      this.ctx = new AudioCtxCtor({ sampleRate: 48000, latencyHint: 'interactive' });
      this.masterOutGain = this.ctx.createGain();

      // Route via HTMLAudioElement when setSinkId is supported (Desktop Chromium/WebView2),
      // and directly to AudioContext.destination on iOS Safari/WKWebView & mobile WebViews
      // where MediaStreamDestination -> <audio> silently drops audio without setSinkId.
      const supportsSinkId =
        typeof HTMLAudioElement !== 'undefined' && 'setSinkId' in HTMLAudioElement.prototype;
      if (supportsSinkId) {
        this.masterOutDest = this.ctx.createMediaStreamDestination();
        this.masterOutGain.connect(this.masterOutDest);
        this.masterSinkEl = document.createElement('audio');
        this.masterSinkEl.setAttribute('playsinline', 'true');
        this.masterSinkEl.srcObject = this.masterOutDest.stream;
        this.masterSinkEl.autoplay = true;
        this.masterSinkEl.play().catch(() => {});
      } else {
        this.masterOutGain.connect(this.ctx.destination);
      }
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => {});
    }
    if (outputDeviceId) {
      await this.applyOutputDevice(outputDeviceId);
    }
    return this.ctx;
  }

  /**
   * Unlocks suspended WebAudio AudioContext on first user touch/click (essential for iOS WKWebView & Safari).
   */
  public unlockAudio(): void {
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    if (this.masterSinkEl && this.masterSinkEl.paused) {
      void this.masterSinkEl.play().catch(() => {});
    }
  }

  public async applyOutputDevice(deviceId: string): Promise<void> {
    const target = !deviceId || deviceId === 'default' ? '' : deviceId;
    if (this.masterSinkEl && 'setSinkId' in this.masterSinkEl) {
      try {
        await (this.masterSinkEl as HTMLAudioElement & { setSinkId: (id: string) => Promise<void> }).setSinkId(target);
      } catch {
        // fallback to default device if unplugged
      }
    }
    if (this.ctx && 'setSinkId' in this.ctx) {
      try {
        await (this.ctx as AudioContext & { setSinkId: (id: string) => Promise<void> }).setSinkId(target);
      } catch {
        // ignore if unsupported
      }
    }
  }

  private async ensureWorkletLoaded(ctx: AudioContext, key: string, url: string) {
    if (this.loadedWorklets.has(key)) return;
    await ctx.audioWorklet.addModule(url);
    this.loadedWorklets.add(key);
  }

  private async buildAiDenoiserNode(
    ctx: AudioContext,
    mode: AiDenoiserMode,
  ): Promise<DestroyableNode | null> {
    try {
      if (mode === 'rnnoise') {
        await this.ensureWorkletLoaded(ctx, 'rnnoise', rnnoiseWorkletUrl);
        const wasmBinary = await loadRnnoise({ url: rnnoiseWasmUrl, simdUrl: rnnoiseSimdWasmUrl });
        return new RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary });
      }
      if (mode === 'gtcrn') {
        await this.ensureWorkletLoaded(ctx, 'gtcrn', gtcrnWorkletUrl);
        const wasmBinary = await loadGtcrn({ url: gtcrnWasmUrl });
        return new GtcrnWorkletNode(ctx, { maxChannels: 1, wasmBinary });
      }
      if (mode === 'speex') {
        await this.ensureWorkletLoaded(ctx, 'speex', speexWorkletUrl);
        const wasmBinary = await loadSpeex({ url: speexWasmUrl });
        return new SpeexWorkletNode(ctx, { maxChannels: 1, wasmBinary });
      }
    } catch (err) {
      console.warn(`[HYPO-DSP] AI denoiser "${mode}" yüklenemedi, standart moda düşüldü:`, err);
    }
    return null;
  }

  private async buildNoiseGateNode(
    ctx: AudioContext,
    settings: AudioSettings,
  ): Promise<AudioNode | null> {
    if (!settings.noise_gate_enabled) return null;
    try {
      await this.ensureWorkletLoaded(ctx, 'noiseGate', noiseGateWorkletUrl);
      const openDb = Math.max(-80, Math.min(-10, settings.noise_gate_threshold_db));
      return new NoiseGateWorkletNode(ctx, {
        openThreshold: openDb,
        closeThreshold: Math.max(-90, openDb - 5),
        holdMs: Math.max(40, Math.min(600, settings.noise_gate_hold_ms)),
        maxChannels: 1,
      });
    } catch {
      return null;
    }
  }

  private disconnectMicGraph() {
    const nodes = [
      this.micSource,
      this.highpass,
      this.aiNode,
      this.noiseGateNode,
      this.inputGain,
      this.presenceEq,
      this.compressor,
      this.analyser,
      this.gateGain,
      this.loopbackGain,
    ];
    for (const n of nodes) {
      if (!n) continue;
      try {
        n.disconnect();
      } catch {
        // ignore
      }
    }
    try {
      this.aiNode?.destroy?.();
    } catch {
      // ignore
    }
    this.aiNode = null;
    this.noiseGateNode = null;
  }

  public async initMicrophone(
    settings: AudioSettings,
    onSpeakingChange?: (speaking: boolean, level: number) => void,
  ): Promise<MediaStream> {
    this.settings = settings;
    if (onSpeakingChange) this.onSpeakingChange = onSpeakingChange;

    const ctx = await this.ensureContext(settings.output_device_id);

    if (this.rawMicStream) {
      this.rawMicStream.getTracks().forEach((t) => t.stop());
    }

    const useBrowserNs = settings.ai_denoiser === 'browser' || (settings.noise_suppression && settings.ai_denoiser === 'off');
    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: settings.echo_cancellation,
      noiseSuppression: useBrowserNs,
      autoGainControl: settings.auto_gain_control,
      channelCount: 1,
      sampleRate: 48000,
    };
    if (settings.input_device_id && settings.input_device_id !== 'default') {
      audioConstraints.deviceId = { ideal: settings.input_device_id };
    }

    this.rawMicStream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false,
    });

    await this.rebuildMicGraph(ctx, settings);
    this.syncRawMicTrackState();
    this.updateGate(false);
    this.applyOutputGain();
    this.startVadLoop();
    return this.processedStream!;
  }

  private async rebuildMicGraph(ctx: AudioContext, settings: AudioSettings) {
    this.disconnectMicGraph();
    if (!this.rawMicStream) return;

    this.micSource = ctx.createMediaStreamSource(this.rawMicStream);

    // 1. High-Pass Filter (cuts desk vibration, PC fan hum, low keyboard thumps)
    this.highpass = ctx.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.highpass.frequency.value = settings.highpass_enabled ? settings.highpass_freq_hz : 20;
    this.highpass.Q.value = 0.707;

    // 2. AI Denoiser Worklet (RNNoise SIMD / GTCRN / Speex)
    this.aiNode = await this.buildAiDenoiserNode(ctx, settings.ai_denoiser);
    this.activeAiMode = this.aiNode ? settings.ai_denoiser : 'off';

    // 3. Hardware-style Noise Gate Worklet
    this.noiseGateNode = await this.buildNoiseGateNode(ctx, settings);

    // 4. Input Gain
    this.inputGain = ctx.createGain();
    this.inputGain.gain.value = settings.input_gain;

    // 5. Voice Presence EQ (3 kHz clarity shelf)
    this.presenceEq = ctx.createBiquadFilter();
    this.presenceEq.type = 'peaking';
    this.presenceEq.frequency.value = 3000;
    this.presenceEq.Q.value = 1.1;
    this.presenceEq.gain.value = settings.presence_boost_db;

    // 6. Smart Compressor & Ceiling Limiter
    this.compressor = ctx.createDynamicsCompressor();
    this.compressor.threshold.value = settings.limiter_enabled ? settings.compressor_threshold_db : 0;
    this.compressor.knee.value = 12;
    this.compressor.ratio.value = settings.limiter_enabled ? settings.compressor_ratio : 1;
    this.compressor.attack.value = 0.003;
    this.compressor.release.value = 0.15;

    // 7. Analyser + Gate Gain
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 512;

    this.gateGain = ctx.createGain();
    this.gateGain.gain.value = 1;

    this.loopbackGain = ctx.createGain();
    this.loopbackGain.gain.value = this.micTestEnabled ? 1 : 0;

    if (!this.destNode) {
      this.destNode = ctx.createMediaStreamDestination();
      this.processedStream = this.destNode.stream;
    }

    // Wire chain cleanly
    let cur: AudioNode = this.micSource;
    cur.connect(this.highpass);
    cur = this.highpass;

    if (this.aiNode) {
      cur.connect(this.aiNode);
      cur = this.aiNode;
    }
    if (this.noiseGateNode) {
      cur.connect(this.noiseGateNode);
      cur = this.noiseGateNode;
    }

    cur.connect(this.inputGain);
    this.inputGain.connect(this.presenceEq);
    this.presenceEq.connect(this.compressor);
    this.compressor.connect(this.analyser);
    this.analyser.connect(this.gateGain);
    this.gateGain.connect(this.destNode);

    // Local mic monitor test path
    this.gateGain.connect(this.loopbackGain);
    if (this.masterOutGain) {
      this.loopbackGain.connect(this.masterOutGain);
    }
  }

  public getStream(): MediaStream | null {
    return this.processedStream;
  }

  public getActiveAudioTrack(): MediaStreamTrack | null {
    return this.processedStream?.getAudioTracks()[0] ?? null;
  }

  public isTransmitting(): boolean {
    return this.transmitting;
  }

  public setTransmissionHandler(
    handler?: (transmitting: boolean, track: MediaStreamTrack | null) => void,
  ) {
    this.onTransmissionChange = handler;
  }

  public getActiveAiMode(): AiDenoiserMode {
    return this.activeAiMode;
  }

  public setMicTestEnabled(enabled: boolean) {
    this.micTestEnabled = enabled;
    if (this.loopbackGain) {
      this.loopbackGain.gain.value = enabled ? 1 : 0;
    }
    this.syncRawMicTrackState();
  }

  public async updateSettings(next: AudioSettings): Promise<boolean> {
    const prev = this.settings;
    this.settings = next;

    if (prev?.output_device_id !== next.output_device_id) {
      await this.applyOutputDevice(next.output_device_id);
    }

    const needsMicReopen =
      this.rawMicStream !== null &&
      (prev?.input_device_id !== next.input_device_id ||
        prev?.echo_cancellation !== next.echo_cancellation ||
        prev?.auto_gain_control !== next.auto_gain_control ||
        (prev?.ai_denoiser === 'browser') !== (next.ai_denoiser === 'browser'));

    const needsGraphRebuild =
      this.rawMicStream !== null &&
      (prev?.ai_denoiser !== next.ai_denoiser ||
        prev?.noise_gate_enabled !== next.noise_gate_enabled ||
        prev?.noise_gate_threshold_db !== next.noise_gate_threshold_db ||
        prev?.noise_gate_hold_ms !== next.noise_gate_hold_ms);

    if (needsMicReopen) {
      await this.initMicrophone(next);
      return true;
    }
    if (needsGraphRebuild && this.ctx) {
      await this.rebuildMicGraph(this.ctx, next);
      return false;
    }

    if (this.highpass) {
      this.highpass.frequency.value = next.highpass_enabled ? next.highpass_freq_hz : 20;
    }
    if (this.inputGain) {
      this.inputGain.gain.value = next.input_gain;
    }
    if (this.presenceEq) {
      this.presenceEq.gain.value = next.presence_boost_db;
    }
    if (this.compressor) {
      this.compressor.threshold.value = next.limiter_enabled ? next.compressor_threshold_db : 0;
      this.compressor.ratio.value = next.limiter_enabled ? next.compressor_ratio : 1;
    }
    this.applyOutputGain();
    return false;
  }

  public setMuted(muted: boolean) {
    this.muted = muted;
    this.syncRawMicTrackState();
    this.updateGate(false);
  }

  public setDeafened(deafened: boolean) {
    this.deafened = deafened;
    this.syncRawMicTrackState();
    this.applyOutputGain();
    this.updateGate(false);
  }

  private syncRawMicTrackState() {
    if (!this.rawMicStream) return;
    // Keep mic hardware active only if unmuted & undeafened OR local mic test is enabled
    const shouldCapture = (!this.muted && !this.deafened) || this.micTestEnabled;
    for (const track of this.rawMicStream.getAudioTracks()) {
      if (track.enabled !== shouldCapture) {
        track.enabled = shouldCapture;
      }
    }
  }

  private setTransmittingState(next: boolean) {
    if (next === this.transmitting) return;
    this.transmitting = next;
    const track = this.processedStream?.getAudioTracks()[0] ?? null;
    if (track) {
      track.enabled = next;
    }
    this.onTransmissionChange?.(next, next ? track : null);
  }

  public setClutch(clutch: boolean) {
    this.clutch = clutch;
    this.applyOutputGain();
  }

  public setPttPressed(pressed: boolean) {
    if (this.pttReleaseTimer) {
      window.clearTimeout(this.pttReleaseTimer);
      this.pttReleaseTimer = null;
    }
    if (pressed) {
      this.pttPressed = true;
      this.updateGate();
    } else {
      const delay = this.settings?.ptt_release_ms ?? 180;
      this.pttReleaseTimer = window.setTimeout(() => {
        this.pttPressed = false;
        this.updateGate();
      }, delay);
    }
  }

  private attachGeneration = new Map<string, number>();

  public attachRemoteStream(key: string, stream: MediaStream, initialVolume = 1.0, pan = 0) {
    this.detachRemoteStream(key);
    if (!stream || stream.getAudioTracks().length === 0) return;

    const gen = (this.attachGeneration.get(key) ?? 0) + 1;
    this.attachGeneration.set(key, gen);

    const audioEl = document.createElement('audio');
    audioEl.setAttribute('playsinline', 'true');
    audioEl.srcObject = stream;
    audioEl.muted = true;
    audioEl.autoplay = true;
    audioEl.play().catch(() => {});

    this.ensureContext(this.settings?.output_device_id)
      .then((ctx) => {
        // Abort if superseded, detached, or pipeline disposed while waiting for AudioContext
        if (this.attachGeneration.get(key) !== gen || !this.masterOutGain || this.ctx !== ctx) {
          audioEl.srcObject = null;
          return;
        }
        if (stream.getAudioTracks().length === 0) {
          audioEl.srcObject = null;
          return;
        }
        const source = ctx.createMediaStreamSource(stream);
        const gain = ctx.createGain();
        gain.gain.value = initialVolume;
        const panner = ctx.createStereoPanner();
        panner.pan.value = this.settings?.spatial_enabled ? pan : 0;

        source.connect(gain);
        gain.connect(panner);
        panner.connect(this.masterOutGain);

        this.peerNodes.set(key, { source, gain, panner, audioEl });
      })
      .catch(() => {
        audioEl.srcObject = null;
      });
  }

  public setRemotePeerMix(key: string, volume: number, pan: number) {
    const node = this.peerNodes.get(key);
    if (!node) return;
    node.gain.gain.value = Math.max(0, Math.min(2, volume));
    node.panner.pan.value = this.settings?.spatial_enabled ? Math.max(-1, Math.min(1, pan)) : 0;
  }

  public detachRemoteStream(key: string) {
    // Bump generation so any in-flight async attachRemoteStream for this key aborts cleanly
    this.attachGeneration.set(key, (this.attachGeneration.get(key) ?? 0) + 1);
    const existing = this.peerNodes.get(key);
    if (!existing) return;
    try {
      existing.source.disconnect();
      existing.gain.disconnect();
      existing.panner.disconnect();
      existing.audioEl.srcObject = null;
    } catch {
      // ignore
    }
    this.peerNodes.delete(key);
  }

  private applyOutputGain() {
    if (!this.masterOutGain) return;
    if (this.deafened) {
      this.masterOutGain.gain.value = 0;
      return;
    }
    const base = this.settings?.output_volume ?? 1.0;
    this.masterOutGain.gain.value = this.clutch ? base * 0.1 : base;
  }

  private updateGate(vadOpen = true) {
    if (this.muted || this.deafened) {
      if (this.gateGain) this.gateGain.gain.value = 0;
      this.setTransmittingState(false);
      return;
    }
    const mode = this.settings?.input_mode ?? 'vad';
    if (mode === 'ptt') {
      const open = this.pttPressed;
      if (this.gateGain) this.gateGain.gain.value = open ? 1 : 0;
      this.setTransmittingState(open);
    } else {
      const now = performance.now();
      if (vadOpen) {
        this.vadHangoverUntil = now + 1200;
      }
      const open = vadOpen || now < this.vadHangoverUntil;
      if (this.gateGain) this.gateGain.gain.value = open ? 1 : 0;
      this.setTransmittingState(open);
    }
  }

  private startVadLoop() {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    const buf = new Float32Array(256);

    const tick = () => {
      if (this.analyser) {
        this.analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        const threshold = this.settings?.vad_threshold ?? 0.025;
        const mode = this.settings?.input_mode ?? 'vad';

        const active =
          !this.muted &&
          !this.deafened &&
          (mode === 'ptt' ? this.pttPressed : rms >= threshold);

        this.updateGate(rms >= threshold);
        if (active !== this.speaking || this.micTestEnabled) {
          this.speaking = active;
          this.onSpeakingChange?.(active, rms);
        }
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  public dispose() {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    this.micTestEnabled = false;
    this.transmitting = false;
    this.vadHangoverUntil = 0;
    for (const k of Array.from(this.peerNodes.keys())) {
      this.detachRemoteStream(k);
    }
    for (const k of Array.from(this.attachGeneration.keys())) {
      this.attachGeneration.set(k, (this.attachGeneration.get(k) ?? 0) + 1);
    }
    this.disconnectMicGraph();
    if (this.rawMicStream) {
      this.rawMicStream.getTracks().forEach((t) => t.stop());
      this.rawMicStream = null;
    }
    if (this.masterSinkEl) {
      this.masterSinkEl.srcObject = null;
      this.masterSinkEl = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.loadedWorklets.clear();
    this.destNode = null;
    this.processedStream = null;
  }
}

export const voicePipeline = new VoicePipeline();
