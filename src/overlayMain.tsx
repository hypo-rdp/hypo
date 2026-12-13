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
    <div className="p-2 select-none pointer-events-none space-y-2">
      {snap.rdp_active && (
        <div className="px-3 py-2 rounded-xl bg-red-600/90 border border-red-300/70 text-white shadow-xl">
          <div className="text-xs font-extrabold tracking-wide">
            RDP CONTROL ACTIVE — {snap.rdp_controller || 'Remote Peer'}
          </div>
          <div className="text-[10px] text-red-100">
            Press Ctrl + Alt + Esc for emergency kill-switch
          </div>
        </div>
      )}

      {snap.peers.length > 0 && (
        <div className="p-2.5 rounded-xl bg-[#090B12]/80 border border-cyan-400/30 backdrop-blur-md space-y-1.5 w-60">
          <div className="flex items-center justify-between text-[10px] font-bold text-cyan-300">
            <span>HYPO · #{snap.room_name}</span>
            {snap.clutch_active && <span className="text-amber-300">CLUTCH</span>}
          </div>
          {snap.peers.map((p) => (
            <div key={p.id} className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-1.5 truncate">
                <span
                  className={`w-2 h-2 rounded-full ${
                    p.muted ? 'bg-red-500' : p.speaking ? 'bg-emerald-400' : 'bg-slate-500'
                  }`}
                />
                <span className={p.speaking ? 'text-white font-semibold' : 'text-slate-300'}>
                  {p.nickname}
                </span>
              </div>
              {p.sharing_audio && <span className="text-[10px] text-violet-300">♪</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('overlay-root')!).render(<OverlayApp />);
