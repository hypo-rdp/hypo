/// <reference lib="webworker" />
import initializeLibde265, { type Decoder, type MainModule } from '@yume-chan/libde265';
import libde265WasmUrl from '@yume-chan/libde265/libde265.wasm?url';

type WorkerInMsg =
  | { type: 'init' }
  | { type: 'reset' }
  | { type: 'dispose' }
  | {
      type: 'decode';
      streamIdx: number;
      data: Uint8Array;
      ptsUs: number;
      keyFrame: boolean;
      expectedWidth?: number;
      expectedHeight?: number;
    };

let mod: MainModule | null = null;
let decoder: Decoder | null = null;
let waitingForKeyFrame = true;
let initPromise: Promise<void> | null = null;

async function ensureDecoder(): Promise<void> {
  if (mod && decoder) return;
  if (!initPromise) {
    initPromise = (async () => {
      mod = await initializeLibde265({
        locateFile: () => libde265WasmUrl,
      });
      decoder = new mod.Decoder();
      waitingForKeyFrame = true;
    })();
  }
  await initPromise;
}

function packPlanarI420(
  yPlane: { width: number; height: number; bytes: Uint8Array; stride: number },
  uPlane: { width: number; height: number; bytes: Uint8Array; stride: number },
  vPlane: { width: number; height: number; bytes: Uint8Array; stride: number },
): Uint8Array {
  const w = yPlane.width;
  const h = yPlane.height;
  const uw = uPlane.width;
  const uh = uPlane.height;
  const vw = vPlane.width;
  const vh = vPlane.height;

  const ySize = w * h;
  const uSize = uw * uh;
  const vSize = vw * vh;
  const out = new Uint8Array(ySize + uSize + vSize);

  // Copy Y plane
  if (yPlane.stride === w) {
    out.set(yPlane.bytes.subarray(0, ySize), 0);
  } else {
    for (let r = 0; r < h; r++) {
      const srcOff = r * yPlane.stride;
      out.set(yPlane.bytes.subarray(srcOff, srcOff + w), r * w);
    }
  }

  // Copy U plane
  let offset = ySize;
  if (uPlane.stride === uw) {
    out.set(uPlane.bytes.subarray(0, uSize), offset);
  } else {
    for (let r = 0; r < uh; r++) {
      const srcOff = r * uPlane.stride;
      out.set(uPlane.bytes.subarray(srcOff, srcOff + uw), offset + r * uw);
    }
  }

  // Copy V plane
  offset += uSize;
  if (vPlane.stride === vw) {
    out.set(vPlane.bytes.subarray(0, vSize), offset);
  } else {
    for (let r = 0; r < vh; r++) {
      const srcOff = r * vPlane.stride;
      out.set(vPlane.bytes.subarray(srcOff, srcOff + vw), offset + r * vw);
    }
  }

  return out;
}

self.onmessage = async (ev: MessageEvent<WorkerInMsg>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'init') {
    try {
      await ensureDecoder();
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'error', message: String(err) });
    }
    return;
  }

  if (msg.type === 'reset') {
    waitingForKeyFrame = true;
    try {
      decoder?.reset();
    } catch {
      // ignore
    }
    return;
  }

  if (msg.type === 'dispose') {
    try {
      decoder?.delete();
    } catch {
      // ignore
    }
    decoder = null;
    waitingForKeyFrame = true;
    return;
  }

  if (msg.type === 'decode') {
    try {
      await ensureDecoder();
      if (!mod || !decoder) return;

      if (waitingForKeyFrame) {
        if (!msg.keyFrame) return;
        waitingForKeyFrame = false;
      }

      const pushErr = decoder.pushData(msg.data, BigInt(Math.max(0, Math.round(msg.ptsUs))));
      if (!mod.isOk(pushErr)) {
        decoder.reset();
        waitingForKeyFrame = true;
        self.postMessage({ type: 'need_keyframe', streamIdx: msg.streamIdx });
        return;
      }
      decoder.pushEndOfFrame();

      let more = true;
      let guard = 0;
      while (more && guard < 16) {
        guard++;
        const res = decoder.decode();
        more = res.more;

        if (!mod.isOk(res.error)) {
          if (res.error === mod.Error.ERROR_WAITING_FOR_INPUT_DATA) {
            break;
          }
          decoder.reset();
          waitingForKeyFrame = true;
          self.postMessage({ type: 'need_keyframe', streamIdx: msg.streamIdx });
          break;
        }

        let img = decoder.getNextPicture();
        while (img) {
          try {
            const y = img.getImagePlane(0);
            const u = img.getImagePlane(1);
            const v = img.getImagePlane(2);
            const w = y.width;
            const h = y.height;
            const ptsUs = Number(img.pts) || msg.ptsUs;
            if (w >= 16 && h >= 16) {
              // Crop any HEVC 16px CTU padding (e.g. 1088 -> 1080) to exact visible display dimensions
              const dispW =
                msg.expectedWidth && msg.expectedWidth > 0 && msg.expectedWidth <= w
                  ? msg.expectedWidth
                  : w;
              const dispH =
                msg.expectedHeight && msg.expectedHeight > 0 && msg.expectedHeight <= h
                  ? msg.expectedHeight
                  : h;
              const i420 = packPlanarI420(y, u, v);
              if (typeof VideoFrame === 'function') {
                const frame = new VideoFrame(i420, {
                  format: 'I420',
                  codedWidth: w,
                  codedHeight: h,
                  visibleRect: { x: 0, y: 0, width: dispW, height: dispH },
                  displayWidth: dispW,
                  displayHeight: dispH,
                  timestamp: ptsUs,
                });
                self.postMessage(
                  { type: 'frame', streamIdx: msg.streamIdx, frame, width: dispW, height: dispH },
                  [frame as unknown as Transferable],
                );
              } else {
                self.postMessage(
                  {
                    type: 'i420',
                    streamIdx: msg.streamIdx,
                    buffer: i420.buffer,
                    width: w,
                    height: h,
                    displayWidth: dispW,
                    displayHeight: dispH,
                    ptsUs,
                  },
                  [i420.buffer],
                );
              }
            }
          } finally {
            img.delete();
          }
          img = decoder.getNextPicture();
        }
      }
    } catch (err) {
      waitingForKeyFrame = true;
      self.postMessage({ type: 'error', message: String(err) });
    } finally {
      self.postMessage({ type: 'done', streamIdx: msg.streamIdx });
    }
  }
};
