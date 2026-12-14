import { useCallback, useEffect, useState } from 'react';
import { useI18n } from '../i18n/translations';

const SIGNAL_BARS = [
  4, 8, 5, 12, 8, 18, 32, 19, 14, 25, 38, 70, 43, 24, 39, 76, 108, 68, 97, 46, 23, 47, 29, 18, 13, 7,
];

function shouldSkipSplashInitially(): boolean {
  if (typeof window === 'undefined') return true;
  if (import.meta.env.MODE === 'test') return true;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return true;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return true;
  return false;
}

export function SplashScreen({ ready }: { ready: boolean }) {
  const { pick } = useI18n();
  const [phase, setPhase] = useState<'showing' | 'exiting' | 'done'>(() =>
    shouldSkipSplashInitially() ? 'done' : 'showing',
  );

  const dismiss = useCallback(() => {
    setPhase((prev) => (prev === 'showing' ? 'exiting' : prev));
  }, []);

  useEffect(() => {
    if (phase !== 'showing') return;
    const minTimer = window.setTimeout(() => {
      if (ready) setPhase('exiting');
    }, 1350);
    return () => window.clearTimeout(minTimer);
  }, [phase, ready]);

  useEffect(() => {
    if (phase !== 'showing' || !ready) return;
    const fallbackTimer = window.setTimeout(() => {
      setPhase('exiting');
    }, 1550);
    return () => window.clearTimeout(fallbackTimer);
  }, [phase, ready]);

  useEffect(() => {
    if (phase !== 'exiting') return;
    const exitTimer = window.setTimeout(() => {
      setPhase('done');
    }, 340);
    return () => window.clearTimeout(exitTimer);
  }, [phase]);

  useEffect(() => {
    if (phase !== 'showing') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        dismiss();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [phase, dismiss]);

  if (phase === 'done') return null;

  const renderWave = (side: 'left' | 'right') => (
    <div className={`signal-wave ${side}`} aria-hidden="true">
      {SIGNAL_BARS.map((height, index) => (
        <i
          key={index}
          style={{
            height: `${height}px`,
            animationDelay: `${index * 35 - 920}ms`,
          }}
        />
      ))}
    </div>
  );

  return (
    <div
      className={`hypo-splash ${phase === 'exiting' ? 'is-exiting' : ''}`}
      onClick={dismiss}
      title={pick(
        'Click or press Enter / Space / Esc to skip',
        'Geçmek için tıkla veya Enter / Boşluk / Esc tuşuna bas',
      )}
    >
      <div className="signal-stage">
        {renderWave('left')}
        <div className="signal-mark">
          <img src="./hypo.svg" alt="" />
        </div>
        {renderWave('right')}
      </div>
      <h1>HYPO</h1>
      <div className="signal-line" aria-hidden="true" />
      <span role="status">{pick('Starting HYPO…', 'HYPO açılıyor…')}</span>
    </div>
  );
}
