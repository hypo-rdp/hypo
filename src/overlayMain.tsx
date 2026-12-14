import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { listen } from '@tauri-apps/api/event';
import type { OverlaySnapshot } from './bridge/tauri';
import './index.css';

function OverlayApp() {
  const [snap, setSnap] = useState<OverlaySnapshot>({
    room_name: '',
    peers: [],
    rdp_active: false,
    rdp_controller: null,
    clutch_active: false,
  });

  useEffect(() => {
    let unsub: (() => void) | null = null;
    listen<OverlaySnapshot>('overlay://state', (e) => {
      setSnap(e.payload);
    }).then((fn) => {
      unsub = fn;
    });
    return () => {
      unsub?.();
    };
  }, []);

  return (
    <div className="p-2.5 select-none pointer-events-none space-y-2 bg-transparent">
      {snap.rdp_active && (
        <div className="px-3.5 py-2.5 rounded-xl bg-[#d73851]/92 border border-[#ffadb9]/60 text-white shadow-xl backdrop-blur-md">
          <div className="text-xs font-extrabold tracking-wide">
            RDP CONTROL ACTIVE — {snap.rdp_controller || 'Remote Peer'}
          </div>
          <div className="text-[10.5px] text-[#ffe4e8]">
            Press Ctrl + Alt + Esc for emergency kill-switch
          </div>
        </div>
      )}

      {snap.peers.length > 0 && (
        <div className="p-3 rounded-xl bg-[#101016]/85 border border-[#b09aff]/35 backdrop-blur-md space-y-1.5 w-60 shadow-2xl">
          <div className="flex items-center justify-between text-[11px] font-bold text-[#c7b4ff]">
            <span className="flex items-center gap-1.5 truncate">
              <img src="./hypo.svg" alt="" className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">HYPO · #{snap.room_name}</span>
            </span>
            {snap.clutch_active && (
              <span className="px-1.5 py-0.5 rounded bg-[#ff5775]/25 text-[#ffadb9] text-[9.5px] font-extrabold">
                CLUTCH
              </span>
            )}
          </div>
          {snap.peers.map((p) => (
            <div key={p.id} className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-2 truncate">
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    p.muted
                      ? 'bg-[#ff6d85]'
                      : p.speaking
                        ? 'bg-[#4ad9a0] shadow-[0_0_8px_rgba(74,217,160,0.85)]'
                        : 'bg-[#6f6e82]'
                  }`}
                />
                <span className={p.speaking ? 'text-[#f6f5fc] font-semibold truncate' : 'text-[#c2c1d1] truncate'}>
                  {p.nickname}
                </span>
              </div>
              {p.sharing_audio && <span className="text-[10px] text-[#b09aff]">♪</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('overlay-root')!).render(<OverlayApp />);
