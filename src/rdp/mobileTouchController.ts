/**
 * HYPO Mobile Touch RDP Controller (Chrome Remote Desktop–style Zoom + Pan-Center-Cursor)
 *
 * - At 1.0x (full view): 1-finger drag glides the remote cursor smoothly like a virtual trackpad,
 *   keeping your fingertip out of the way of tiny desktop UI targets.
 * - When zoomed in (`zoom > 1.05`, via 2-finger pinch or quick +/- buttons): the zoomed remote
 *   desktop pans 1:1 beneath a dead-center crosshair/cursor reticle. Dragging the screen left/right/
 *   up/down aims the centered cursor over any pixel on the remote PC (including corners like Start
 *   Menu `(0, 1)` or window Close `X` `(1, 0)`!), and tapping anywhere clicks directly at the center!
 * - 2-finger tap -> Right-Click; 2-finger parallel swipe -> Mouse Wheel scroll;
 *   Pinch/Spread -> Smooth zoom (1.0x .. 4.5x) anchored on the current cursor target.
 */

export const MOBILE_ZOOM_MIN = 1.0;
export const MOBILE_ZOOM_MAX = 4.5;
export const MOBILE_ZOOMED_THRESHOLD = 1.05;

export interface MobileRdpViewportState {
  zoom: number;
  cursorNx: number;
  cursorNy: number;
  dragLocked: boolean;
}

export interface MobileViewportRect {
  containerWidth: number;
  containerHeight: number;
  videoWidth: number;
  videoHeight: number;
}

export interface FittedVideoBox {
  fitWidth: number;
  fitHeight: number;
  offsetX: number;
  offsetY: number;
}

export interface MobileVideoTransform {
  translateX: number;
  translateY: number;
  scale: number;
  isZoomed: boolean;
  /** CSS transform string ready for `transform: ...` with `transformOrigin: 'center center'`. */
  cssTransform: string;
  /** Viewport-relative pixel position where the remote cursor currently sits. */
  cursorScreenX: number;
  cursorScreenY: number;
}

export function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0.5;
  return Math.max(0, Math.min(1, v));
}

export function clampMobileZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MOBILE_ZOOM_MIN;
  const clamped = Math.max(MOBILE_ZOOM_MIN, Math.min(MOBILE_ZOOM_MAX, zoom));
  return clamped < MOBILE_ZOOMED_THRESHOLD ? MOBILE_ZOOM_MIN : Math.round(clamped * 100) / 100;
}

export function createInitialMobileRdpState(): MobileRdpViewportState {
  return {
    zoom: 1.0,
    cursorNx: 0.5,
    cursorNy: 0.5,
    dragLocked: false,
  };
}

/** Computes exact `object-contain` base rectangle of the remote video inside its stage container. */
export function computeFittedVideoBox(rect: MobileViewportRect): FittedVideoBox {
  const cw = Math.max(1, rect.containerWidth);
  const ch = Math.max(1, rect.containerHeight);
  const vw = Math.max(1, rect.videoWidth || 1920);
  const vh = Math.max(1, rect.videoHeight || 1080);

  const containerAspect = cw / ch;
  const videoAspect = vw / vh;

  let fitWidth = cw;
  let fitHeight = ch;
  if (videoAspect > containerAspect) {
    fitWidth = cw;
    fitHeight = cw / videoAspect;
  } else {
    fitHeight = ch;
    fitWidth = ch * videoAspect;
  }

  return {
    fitWidth,
    fitHeight,
    offsetX: (cw - fitWidth) / 2,
    offsetY: (ch - fitHeight) / 2,
  };
}

/**
 * Computes exact GPU `translate3d + scale` transform so that when zoomed in (`zoom > 1.05`),
 * remote coordinate `(cursorNx, cursorNy)` is locked to the EXACT dead-center of the viewport
 * `(containerWidth / 2, containerHeight / 2)` — even all the way to `(0, 0)` and `(1, 1)` corners!
 */
export function computeMobileVideoTransform(
  state: MobileRdpViewportState,
  rect: MobileViewportRect,
): MobileVideoTransform {
  const box = computeFittedVideoBox(rect);
  const zoom = clampMobileZoom(state.zoom);
  const nx = clamp01(state.cursorNx);
  const ny = clamp01(state.cursorNy);
  const isZoomed = zoom >= MOBILE_ZOOMED_THRESHOLD;

  if (!isZoomed) {
    return {
      translateX: 0,
      translateY: 0,
      scale: 1,
      isZoomed: false,
      cssTransform: 'translate3d(0px, 0px, 0px) scale(1)',
      cursorScreenX: box.offsetX + nx * box.fitWidth,
      cursorScreenY: box.offsetY + ny * box.fitHeight,
    };
  }

  // Place normalized (nx, ny) right at the container center:
  // Scaled offset from center is ((nx - 0.5) * fitW * zoom), so translating by (0.5 - nx) * fitW * zoom
  // cancels it out to exact (0, 0) center!
  const translateX = (0.5 - nx) * box.fitWidth * zoom;
  const translateY = (0.5 - ny) * box.fitHeight * zoom;

  return {
    translateX,
    translateY,
    scale: zoom,
    isZoomed: true,
    cssTransform: `translate3d(${translateX.toFixed(1)}px, ${translateY.toFixed(1)}px, 0px) scale(${zoom.toFixed(3)})`,
    cursorScreenX: Math.max(1, rect.containerWidth) / 2,
    cursorScreenY: Math.max(1, rect.containerHeight) / 2,
  };
}

/**
 * Updates cursor/viewport coordinates from a 1-finger touch drag delta `(dx, dy)` in CSS pixels.
 * - When zoomed (`zoom >= 1.05`): pans the remote desktop 1:1 underneath the centered cursor
 *   (dragging finger left moves desktop left -> cursor moves right across the remote desktop!).
 * - When unzoomed (`zoom == 1.0`): acts like a smooth precision trackpad (dragging finger right
 *   glides the cursor right across the remote desktop with 1.25x gain!).
 */
export function applyMobilePanDelta(
  state: MobileRdpViewportState,
  dx: number,
  dy: number,
  rect: MobileViewportRect,
  trackpadGain = 1.25,
): MobileRdpViewportState {
  const box = computeFittedVideoBox(rect);
  const zoom = clampMobileZoom(state.zoom);
  const isZoomed = zoom >= MOBILE_ZOOMED_THRESHOLD;

  if (isZoomed) {
    const nextNx = clamp01(state.cursorNx - dx / Math.max(1, box.fitWidth * zoom));
    const nextNy = clamp01(state.cursorNy - dy / Math.max(1, box.fitHeight * zoom));
    return { ...state, zoom, cursorNx: nextNx, cursorNy: nextNy };
  }

  const nextNx = clamp01(state.cursorNx + (dx * trackpadGain) / Math.max(1, box.fitWidth));
  const nextNy = clamp01(state.cursorNy + (dy * trackpadGain) / Math.max(1, box.fitHeight));
  return { ...state, zoom: 1.0, cursorNx: nextNx, cursorNy: nextNy };
}

/** Applies a 2-finger pinch ratio while keeping the remote cursor anchored cleanly in view. */
export function applyMobilePinchZoom(
  state: MobileRdpViewportState,
  startZoom: number,
  pinchRatio: number,
): MobileRdpViewportState {
  if (!Number.isFinite(pinchRatio) || pinchRatio <= 0) return state;
  const nextZoom = clampMobileZoom(startZoom * pinchRatio);
  return { ...state, zoom: nextZoom };
}

/** Maps a typed character or control key from a mobile soft keyboard into standard DOM `KeyboardEvent.code` sequences. */
export interface MappedRdpKeySequence {
  kind: 'keys';
  codes: string[];
  shift: boolean;
}

export interface MappedRdpClipboardPaste {
  kind: 'clipboard_paste';
  text: string;
}

export type MobileKeyMapping = MappedRdpKeySequence | MappedRdpClipboardPaste;

const SHIFTED_SYMBOLS: Record<string, string> = {
  '!': 'Digit1',
  '@': 'Digit2',
  '#': 'Digit3',
  $: 'Digit4',
  '%': 'Digit5',
  '^': 'Digit6',
  '&': 'Digit7',
  '*': 'Digit8',
  '(': 'Digit9',
  ')': 'Digit0',
  _: 'Minus',
  '+': 'Equal',
  '{': 'BracketLeft',
  '}': 'BracketRight',
  '|': 'Backslash',
  ':': 'Semicolon',
  '"': 'Quote',
  '<': 'Comma',
  '>': 'Period',
  '?': 'Slash',
  '~': 'Backquote',
};

const PLAIN_SYMBOLS: Record<string, string> = {
  ' ': 'Space',
  '-': 'Minus',
  '=': 'Equal',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  ';': 'Semicolon',
  "'": 'Quote',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  '`': 'Backquote',
};

export function mapMobileCharToRdpKey(ch: string): MobileKeyMapping {
  if (ch.length === 1) {
    if (ch >= 'a' && ch <= 'z') {
      return { kind: 'keys', codes: [`Key${ch.toUpperCase()}`], shift: false };
    }
    if (ch >= 'A' && ch <= 'Z') {
      return { kind: 'keys', codes: [`Key${ch}`], shift: true };
    }
    if (ch >= '0' && ch <= '9') {
      return { kind: 'keys', codes: [`Digit${ch}`], shift: false };
    }
    if (PLAIN_SYMBOLS[ch]) {
      return { kind: 'keys', codes: [PLAIN_SYMBOLS[ch]], shift: false };
    }
    if (SHIFTED_SYMBOLS[ch]) {
      return { kind: 'keys', codes: [SHIFTED_SYMBOLS[ch]], shift: true };
    }
  }
  // Non-ASCII characters (e.g. Turkish ğüşıöçĞÜŞİÖÇ or emojis) -> reliable clipboard sync + Ctrl+V!
  return { kind: 'clipboard_paste', text: ch };
}
