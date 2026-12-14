export type WebcamFacingMode = 'user' | 'environment';

export interface VideoDeviceOption {
  deviceId: string;
  label: string;
}

const STORAGE_WEBCAM_DEVICE_KEY = 'hypo_webcam_device_id';

export function getSavedWebcamDeviceId(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_WEBCAM_DEVICE_KEY) : null;
  } catch {
    return null;
  }
}

export function saveWebcamDeviceId(deviceId: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (!deviceId) localStorage.removeItem(STORAGE_WEBCAM_DEVICE_KEY);
    else localStorage.setItem(STORAGE_WEBCAM_DEVICE_KEY, deviceId);
  } catch {
    // ignore private browsing / restricted storage
  }
}

export function isLikelyMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod|Mobile|webOS|BlackBerry|IEMobile|Opera Mini/i.test(ua)) {
    return true;
  }
  // iPadOS 13+ reports Macintosh UA with multi-touch support
  if (typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1 && /Macintosh/i.test(ua)) {
    return true;
  }
  return false;
}

export function formatWebcamError(err: unknown, lang: 'tr' | 'en' = 'tr'): string {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');

  if (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    /permission|denied|not allowed/i.test(msg)
  ) {
    return lang === 'tr'
      ? 'Kamera izni reddedildi. Tarayıcı veya cihaz ayarlarından kamera iznini açın.'
      : 'Camera permission was denied. Please allow camera access in browser/device settings.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || /not found|no video/i.test(msg)) {
    return lang === 'tr'
      ? 'Kamera bulunamadı. Cihazınızda bağlı bir webcam/kamera olduğundan emin olun.'
      : 'No camera found. Please verify a webcam or phone camera is available.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || /in use|could not start/i.test(msg)) {
    return lang === 'tr'
      ? 'Kamera şu anda başka bir uygulama tarafından kullanılıyor.'
      : 'Camera is currently in use by another application.';
  }
  if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
    return lang === 'tr'
      ? 'Seçilen kamera modu bu cihazda desteklenmiyor.'
      : 'Selected camera mode is not supported on this device.';
  }
  if (name === 'SecurityError' || /secure|https/i.test(msg)) {
    return lang === 'tr'
      ? 'Mobil tarayıcılarda kamera erişimi için güvenli HTTPS bağlantısı gerekir.'
      : 'Camera access on mobile browsers requires a secure HTTPS connection.';
  }
  return lang === 'tr'
    ? `Kamera başlatılamadı: ${msg || 'Bilinmeyen hata'}`
    : `Could not start camera: ${msg || 'Unknown error'}`;
}

/**
 * Cross-platform Webcam / Mobile Phone Camera manager for HYPO.
 * Works seamlessly on Windows Desktop (Tauri WebView2), Desktop Web, Android Chrome, and iOS Safari.
 * - Video-only (`audio: false`) so it coexists cleanly with HYPO's studio VoicePipeline without echo.
 * - Supports front/rear phone camera flipping (`facingMode: 'user' | 'environment'`) with safe
 *   track release before reopening (prevents `NotReadableError` on single-ISP Android/iOS phones).
 */
export class WebcamManager {
  private stream: MediaStream | null = null;
  private facingMode: WebcamFacingMode = 'user';
  private deviceId: string | null = getSavedWebcamDeviceId();
  private onEndedCb: (() => void) | null = null;

  public getStream(): MediaStream | null {
    return this.stream;
  }

  public getFacingMode(): WebcamFacingMode {
    return this.facingMode;
  }

  public getDeviceId(): string | null {
    return this.deviceId;
  }

  public isActive(): boolean {
    return Boolean(this.stream && this.stream.getVideoTracks().some((t) => t.readyState === 'live'));
  }

  public async listVideoInputs(): Promise<VideoDeviceOption[]> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return [];
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = devices.filter((d) => d.kind === 'videoinput');
      return videoInputs.map((d, idx) => ({
        deviceId: d.deviceId,
        label: d.label || `Kamera ${idx + 1}`,
      }));
    } catch {
      return [];
    }
  }

  public async start(options?: {
    facingMode?: WebcamFacingMode;
    deviceId?: string | null;
    strictFacingMode?: boolean;
    onEnded?: () => void;
  }): Promise<{ stream: MediaStream; facingMode: WebcamFacingMode; deviceId: string | null }> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      const secErr = new Error('Camera API requires HTTPS / getUserMedia support');
      secErr.name = 'SecurityError';
      throw secErr;
    }

    const nextFacing = options?.facingMode ?? this.facingMode;
    const nextDeviceId =
      options?.deviceId !== undefined ? options.deviceId : this.deviceId;
    this.onEndedCb = options?.onEnded ?? this.onEndedCb;

    // Release any existing live track BEFORE opening a new camera (critical on Android/iOS hardware!)
    this.stopTracksOnly();

    const constraintAttempts: MediaStreamConstraints[] = [];

    if (nextDeviceId) {
      constraintAttempts.push({
        video: {
          deviceId: { exact: nextDeviceId },
          width: { ideal: 960, max: 1280 },
          height: { ideal: 540, max: 720 },
          frameRate: { ideal: 24, max: 30 },
        },
        audio: false,
      });
    }

    if (options?.strictFacingMode) {
      constraintAttempts.push({
        video: {
          facingMode: { exact: nextFacing },
          width: { ideal: 960, max: 1280 },
          height: { ideal: 540, max: 720 },
          frameRate: { ideal: 24, max: 30 },
        },
        audio: false,
      });
    }

    constraintAttempts.push(
      {
        video: {
          facingMode: { ideal: nextFacing },
          width: { ideal: 960, max: 1280 },
          height: { ideal: 540, max: 720 },
          frameRate: { ideal: 24, max: 30 },
        },
        audio: false,
      },
      {
        video: {
          facingMode: { ideal: nextFacing },
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      },
      {
        video: true,
        audio: false,
      },
    );

    let acquired: MediaStream | null = null;
    let lastError: unknown = null;

    for (const constraints of constraintAttempts) {
      try {
        acquired = await navigator.mediaDevices.getUserMedia(constraints);
        break;
      } catch (err) {
        lastError = err;
        const errName = err instanceof Error ? err.name : '';
        // Do not retry if the user explicitly denied permission or no camera hardware exists
        if (
          errName === 'NotAllowedError' ||
          errName === 'PermissionDeniedError' ||
          errName === 'NotFoundError' ||
          errName === 'DevicesNotFoundError' ||
          errName === 'SecurityError'
        ) {
          throw err;
        }
      }
    }

    if (!acquired) {
      throw lastError ?? new Error('Could not open camera stream');
    }

    const vTrack = acquired.getVideoTracks()[0];
    if (vTrack) {
      try {
        if ('contentHint' in vTrack) {
          (vTrack as MediaStreamTrack & { contentHint: string }).contentHint = 'motion';
        }
      } catch {
        // ignore unsupported contentHint
      }

      const settings = vTrack.getSettings?.();
      if (settings?.facingMode === 'environment' || settings?.facingMode === 'user') {
        this.facingMode = settings.facingMode;
      } else {
        this.facingMode = nextFacing;
      }
      if (settings?.deviceId) {
        this.deviceId = settings.deviceId;
      } else if (nextDeviceId) {
        this.deviceId = nextDeviceId;
      }

      const capturedStream = acquired;
      vTrack.addEventListener('ended', () => {
        if (this.stream === capturedStream) {
          this.stream = null;
          this.onEndedCb?.();
        }
      });
    } else {
      this.facingMode = nextFacing;
    }

    this.stream = acquired;
    return {
      stream: acquired,
      facingMode: this.facingMode,
      deviceId: this.deviceId,
    };
  }

  public stop(): void {
    this.onEndedCb = null;
    this.stopTracksOnly();
  }

  private stopTracksOnly(): void {
    if (!this.stream) return;
    for (const track of this.stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
    this.stream = null;
  }
}

export const webcamManager = new WebcamManager();
