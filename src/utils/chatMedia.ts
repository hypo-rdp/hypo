import type { ChatAttachmentKind } from '../net/trysteroEngine';

export const CHAT_AUTO_ACCEPT_LIMIT_BYTES = 100 * 1024 * 1024; // 100 MB

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function guessMimeFromFilename(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'bmp':
      return 'image/bmp';
    case 'svg':
      return 'image/svg+xml';
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case 'mov':
      return 'video/quicktime';
    case 'mkv':
      return 'video/x-matroska';
    case 'avi':
      return 'video/x-msvideo';
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    case 'ogg':
    case 'oga':
    case 'opus':
      return 'audio/ogg';
    case 'm4a':
    case 'aac':
      return 'audio/mp4';
    case 'flac':
      return 'audio/flac';
    case 'pdf':
      return 'application/pdf';
    default:
      return 'application/octet-stream';
  }
}

export function classifyAttachmentKind(
  filename: string,
  mimeType?: string,
): ChatAttachmentKind {
  const mime = (mimeType || guessMimeFromFilename(filename)).toLowerCase();
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  // Voice notes saved as .webm with audio/webm mime must classify as audio!
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) return 'image';
  if (['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac'].includes(ext)) return 'audio';
  if (['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi'].includes(ext)) return 'video';
  return 'file';
}

export function extractYoutubeVideoId(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.replace(/^www\./i, '').toLowerCase();
    if (host === 'youtu.be') {
      const id = url.pathname.replace(/^\/+/, '').split('/')[0];
      return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      const v = url.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'live', 'embed', 'v'].includes(parts[0])) {
        return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function getYoutubeThumbnailUrl(videoId: string): string {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

export interface ChatTextSegment {
  type: 'text' | 'link';
  value: string;
  youtubeId?: string | null;
}

const URL_REGEX = /(https?:\/\/[^\s<>"']+)/gi;

export function parseChatTextSegments(text: string): ChatTextSegment[] {
  if (!text) return [];
  const segments: ChatTextSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  URL_REGEX.lastIndex = 0;

  while ((match = URL_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }
    // Strip trailing punctuation like .,!?) that is not part of the URL
    let rawUrl = match[0];
    let trailing = '';
    while (/[.,!?;:)\]]$/.test(rawUrl)) {
      trailing = rawUrl.slice(-1) + trailing;
      rawUrl = rawUrl.slice(0, -1);
    }
    segments.push({
      type: 'link',
      value: rawUrl,
      youtubeId: extractYoutubeVideoId(rawUrl),
    });
    if (trailing) {
      segments.push({ type: 'text', value: trailing });
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}

export function extractYoutubeLinks(text: string): Array<{ url: string; videoId: string }> {
  const seen = new Set<string>();
  const out: Array<{ url: string; videoId: string }> = [];
  for (const seg of parseChatTextSegments(text)) {
    if (seg.type === 'link' && seg.youtubeId && !seen.has(seg.youtubeId)) {
      seen.add(seg.youtubeId);
      out.push({ url: seg.value, videoId: seg.youtubeId });
    }
  }
  return out;
}

/**
 * Extracts a compact JPEG poster thumbnail and duration from a video Blob or media URL.
 */
export async function generateVideoPosterDataUrl(
  source: Blob | string,
  maxWidth = 480,
): Promise<{ posterDataUrl?: string; durationSec?: number }> {
  if (typeof document === 'undefined') return {};
  const isBlob = typeof source !== 'string';
  const url = isBlob ? URL.createObjectURL(source) : source;
  try {
    return await new Promise((resolve) => {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.crossOrigin = 'anonymous';
      let settled = false;

      const finish = (res: { posterDataUrl?: string; durationSec?: number }) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        video.pause();
        video.removeAttribute('src');
        video.load();
        resolve(res);
      };

      const timer = window.setTimeout(() => finish({}), 4000);

      video.onerror = () => finish({});
      video.onloadedmetadata = () => {
        const dur = Number.isFinite(video.duration) ? video.duration : undefined;
        try {
          video.currentTime = dur && dur > 0.6 ? Math.min(0.5, dur * 0.15) : 0;
        } catch {
          finish({ durationSec: dur });
        }
      };
      video.onseeked = () => {
        try {
          const vw = video.videoWidth || 640;
          const vh = video.videoHeight || 360;
          const scale = vw > maxWidth ? maxWidth / vw : 1;
          const cw = Math.max(16, Math.round(vw * scale));
          const ch = Math.max(16, Math.round(vh * scale));
          const canvas = document.createElement('canvas');
          canvas.width = cw;
          canvas.height = ch;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(video, 0, 0, cw, ch);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
            finish({
              posterDataUrl: dataUrl,
              durationSec: Number.isFinite(video.duration) ? video.duration : undefined,
            });
            return;
          }
        } catch {
          // fallback without poster
        }
        finish({ durationSec: Number.isFinite(video.duration) ? video.duration : undefined });
      };
      video.src = url;
    });
  } finally {
    if (isBlob) URL.revokeObjectURL(url);
  }
}

/**
 * Generates a lightweight JPEG preview data URL for images so chat bubbles render instantly.
 */
export async function generateImageThumbDataUrl(
  source: Blob | string,
  maxDim = 360,
): Promise<string | undefined> {
  if (typeof document === 'undefined') return undefined;
  const isBlob = typeof source !== 'string';
  const url = isBlob ? URL.createObjectURL(source) : source;
  try {
    return await new Promise<string | undefined>((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      const timer = window.setTimeout(() => resolve(undefined), 3000);
      img.onerror = () => {
        window.clearTimeout(timer);
        resolve(undefined);
      };
      img.onload = () => {
        window.clearTimeout(timer);
        try {
          const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
          const w = Math.max(16, Math.round((img.naturalWidth || 320) * scale));
          const h = Math.max(16, Math.round((img.naturalHeight || 240) * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(undefined);
            return;
          }
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.78));
        } catch {
          resolve(undefined);
        }
      };
      img.src = url;
    });
  } finally {
    if (isBlob) URL.revokeObjectURL(url);
  }
}

export interface EmojiCategory {
  id: string;
  label: string;
  emojis: string[];
}

export const EMOJI_CATEGORIES: EmojiCategory[] = [
  {
    id: 'popular',
    label: 'Sık',
    emojis: ['😀', '😂', '🤣', '😍', '😎', '🤔', '😅', '😭', '😡', '🤯', '👍', '👎', '👏', '🔥', '❤️', '💯', '🎉', '✅', '❌', '⚡'],
  },
  {
    id: 'faces',
    label: 'Yüzler',
    emojis: ['😊', '😁', '😉', '😇', '🥰', '😘', '😋', '😜', '🤪', '🤨', '🧐', '😏', '😒', '🙄', '😬', '😮', '😱', '😴', '🤒', '🥳'],
  },
  {
    id: 'hands',
    label: 'El & Jest',
    emojis: ['👋', '🤚', '👌', '✌️', '🤞', '🤟', '🤘', '🤙', '👈', '👉', '👆', '👇', '☝️', '✊', '👊', '🤝', '🙏', '💪', '👀', '🧠'],
  },
  {
    id: 'gaming',
    label: 'Oyun & Ekip',
    emojis: ['🎮', '🕹️', '🎧', '🎤', '🖥️', '💻', '⌨️', '🖱️', '🏆', '🥇', '🎯', '💣', '🛡️', '⚔️', '🚀', '💎', '👑', '⭐', '🌟', '🔊'],
  },
  {
    id: 'objects',
    label: 'Araçlar',
    emojis: ['📎', '📁', '📷', '🎥', '🎵', '🎶', '🔔', '🔒', '🔑', '📌', '✏️', '🎨', '💡', '⚙️', '🛠️', '📡', '🌐', '⏱️', '☕', '🍕'],
  },
];
