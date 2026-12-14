import { useEffect, useRef } from 'react';
import { Video } from 'lucide-react';
import { useI18n } from '../i18n/translations';

interface WebcamFeedProps {
  stream?: MediaStream | null;
  mirror?: boolean;
  className?: string;
  compact?: boolean;
  label?: string;
}

/**
 * Mobile & Desktop compatible webcam `<video>` player.
 * Uses `autoPlay`, `playsInline`, `webkit-playsinline`, and `muted` so video renders
 * immediately inline on iOS Safari, Android Chrome, Desktop Web, and Tauri WebView2.
 */
export function WebcamFeed({
  stream,
  mirror = false,
  className = '',
  compact = false,
  label,
}: WebcamFeedProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const { pick } = useI18n();

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.setAttribute('webkit-playsinline', 'true');
    el.setAttribute('playsinline', 'true');
    if (stream) {
      if (el.srcObject !== stream) {
        el.srcObject = stream;
      }
      el.play().catch(() => {});
    } else {
      el.srcObject = null;
    }
    return () => {
      if (el.srcObject === stream) {
        el.srcObject = null;
      }
    };
  }, [stream]);

  if (!stream) {
    return (
      <div
        className={`w-full h-full flex flex-col items-center justify-center gap-1.5 bg-[#11111a] text-[#9d9cb0] ${className}`}
      >
        <Video className={`${compact ? 'w-4 h-4' : 'w-5 h-5'} text-[var(--accent)] animate-pulse`} />
        <span className={`${compact ? 'text-[10px]' : 'text-[11px]'} font-medium`}>
          {pick('Connecting camera...', 'Kamera bağlanıyor...')}
        </span>
      </div>
    );
  }

  return (
    <video
      ref={videoRef}
      autoPlay
      playsInline
      muted
      aria-label={label}
      onLoadedMetadata={(e) => {
        e.currentTarget.play().catch(() => {});
      }}
      className={`w-full h-full object-cover bg-black ${mirror ? '-scale-x-100' : ''} ${className}`}
    />
  );
}
