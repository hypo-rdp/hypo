import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Copy,
  EthernetPort,
  ExternalLink,
  Globe,
  Link2,
  Network,
  Plus,
  Power,
  RefreshCw,
  Server,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { open as openShell } from '@tauri-apps/plugin-shell';
import { isTauriEnv } from '../bridge/tauri';
import { useI18n } from '../i18n/translations';
import { useAppStore } from '../store/useAppStore';
import { HYPO_RELEASES_URL } from './TitleBar';

const PORT_PRESETS = [
  { port: 1453, label: 'Web', protocol: 'http' },
  { port: 3000, label: 'Dev', protocol: 'http' },
  { port: 8080, label: 'HTTP', protocol: 'http' },
  { port: 443, label: 'HTTPS', protocol: 'https' },
  { port: 25565, label: 'Minecraft', protocol: 'tcp' },
  { port: 27015, label: 'CS2', protocol: 'tcp' },
  { port: 3389, label: 'RDP', protocol: 'tcp' },
  { port: 22, label: 'SSH', protocol: 'tcp' },
];

export function VirtualNetworkPanel() {
  const {
    connected,
    selfVirtualIp,
    peers,
    exposedPorts,
    localForwards,
    activeVnetConns,
    vnetDiagnostics,
    vnicStatus,
    exposeVnetPort,
    unexposeVnetPort,
    openVnetForward,
    closeVnetForward,
    refreshVnetStatus,
    refreshVnicStatus,
    createVirtualNetwork,
    destroyVirtualNetwork,
    relaunchAsAdminForVnic,
    clearVnetDiagnostics,
    showToast,
  } = useAppStore();
  const { pick } = useI18n();

  const [adapterNameInput, setAdapterNameInput] = useState('HYPO Virtual LAN');
  const [creatingNic, setCreatingNic] = useState(false);

  const [newPort, setNewPort] = useState('1453');
  const [newLabel, setNewLabel] = useState('Web');
  const [newProtocol, setNewProtocol] = useState<'http' | 'https' | 'tcp'>('http');
  const [customPeerId, setCustomPeerId] = useState('');
  const [customRemotePort, setCustomRemotePort] = useState('1453');
  const [customLocalPort, setCustomLocalPort] = useState('1453');
  const [customProtocol, setCustomProtocol] = useState<'http' | 'https' | 'tcp'>('http');
  const [bindAllLan, setBindAllLan] = useState(false);

  const peerList = Object.values(peers);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (vnicStatus.active) {
        refreshVnicStatus();
      }
    }, 2500);
    return () => window.clearInterval(id);
  }, [vnicStatus.active, refreshVnicStatus]);

  const handleCreateVirtualNic = async () => {
    setCreatingNic(true);
    try {
      await createVirtualNetwork(adapterNameInput);
    } finally {
      setCreatingNic(false);
    }
  };

  const handleExpose = async () => {
    const p = parseInt(newPort, 10);
    if (!Number.isFinite(p) || p < 1 || p > 65535) {
      showToast('Geçersiz port.');
      return;
    }
    await exposeVnetPort(p, newLabel || `Port ${p}`, newProtocol);
  };

  const handleManualConnect = async () => {
    const target = customPeerId || peerList[0]?.id;
    if (!target) {
      showToast('Odada eş yok.');
      return;
    }
    const lp = parseInt(customLocalPort, 10);
    const rp = parseInt(customRemotePort, 10);
    if (!lp || !rp || lp < 1 || lp > 65535 || rp < 1 || rp > 65535) {
      showToast('Geçersiz port.');
      return;
    }
    await openVnetForward(lp, bindAllLan, target, rp, customProtocol, `:${lp}→:${rp}`);
  };

  const handleOpenUrl = async (url: string) => {
    if (isTauriEnv()) {
      await openShell(url).catch(() => {});
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <div className="h-full overflow-y-auto p-3 sm:p-4 space-y-4">
      {!isTauriEnv() && (
        <div className="p-3.5 rounded-xl bg-cyan-500/10 border border-cyan-400/35 flex flex-wrap items-center justify-between gap-2 text-xs text-cyan-100">
          <span>
            {pick(
              'Virtual Ethernet (Wintun) and local TCP port forwarding require the Windows desktop app.',
              'Sanal Ethernet Kartı (Wintun) ve yerel TCP port yönlendirme için Windows masaüstü uygulaması gerekir.',
            )}
          </span>
          <a
            href={HYPO_RELEASES_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/50 text-cyan-200 font-bold shrink-0"
          >
            {pick('Download HYPO for Windows', 'Windows için HYPO İndir')}
          </a>
        </div>
      )}

      {/* Compact Virtual Ethernet Card */}
      <div className="p-4 rounded-2xl bg-[#111727] border border-emerald-500/30 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-xl bg-emerald-500/15 border border-emerald-400/40">
              <EthernetPort className="w-5 h-5 text-emerald-300" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white flex items-center gap-2">
                {pick('Virtual Network Card (Wintun)', 'Sanal Ağ Kartı (Wintun)')}
                {vnicStatus.active && (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 font-bold">
                    {pick('ACTIVE', 'AKTİF')}
                  </span>
                )}
              </h2>
              <div className="text-xs font-mono text-cyan-300 flex items-center gap-2 mt-0.5">
                <span>{vnicStatus.ip_address || selfVirtualIp}/16</span>
                <button
                  onClick={() =>
                    navigator.clipboard
                      .writeText(vnicStatus.ip_address || selfVirtualIp)
                      .then(() => showToast('IP kopyalandı'))
                  }
                  className="text-slate-400 hover:text-white cursor-pointer"
                  title="IP Kopyala"
                >
                  <Copy className="w-3 h-3" />
                </button>
                <span className="text-slate-500">·</span>
                <span className="text-slate-400">
                  ↑{vnicStatus.tx_packets} ↓{vnicStatus.rx_packets}
                </span>
                <span className="text-slate-500">·</span>
                <span className="text-slate-400">TCP: {activeVnetConns}</span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {!vnicStatus.is_admin ? (
              <button
                onClick={() => relaunchAsAdminForVnic()}
                className="px-3 py-1.5 rounded-xl bg-amber-500/20 border border-amber-400/60 text-amber-200 font-bold text-xs flex items-center gap-1.5 hover:bg-amber-500/30 cursor-pointer"
              >
                <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
                {pick('Restart as Admin', 'Yönetici Olarak Başlat')}
              </button>
            ) : !vnicStatus.active ? (
              <div className="flex items-center gap-2">
                <input
                  value={adapterNameInput}
                  onChange={(e) => setAdapterNameInput(e.target.value)}
                  placeholder={pick('Adapter name', 'Kart adı')}
                  className="w-36 px-2.5 py-1.5 rounded-lg bg-[#090B12] border border-white/15 text-xs text-white"
                />
                <button
                  disabled={creatingNic}
                  onClick={handleCreateVirtualNic}
                  className="px-3.5 py-1.5 rounded-lg bg-gradient-to-r from-emerald-400 to-cyan-400 text-slate-950 font-extrabold text-xs flex items-center gap-1.5 hover:brightness-110 cursor-pointer disabled:opacity-50"
                >
                  <Power className="w-3.5 h-3.5" />
                  {creatingNic ? pick('Creating...', 'Oluşturuluyor...') : pick('Create Virtual LAN', 'Sanal Ağ Oluştur')}
                </button>
              </div>
            ) : (
              <button
                onClick={() => destroyVirtualNetwork()}
                className="px-3.5 py-1.5 rounded-lg bg-red-500/20 border border-red-500/50 text-red-200 font-bold text-xs flex items-center gap-1.5 hover:bg-red-500/30 cursor-pointer"
              >
                <Power className="w-3.5 h-3.5" />
                {pick('Disconnect', 'Kapat')}
              </button>
            )}
          </div>
        </div>

        {vnicStatus.last_error && (
          <div className="px-3 py-2 rounded-xl bg-red-500/15 border border-red-500/45 text-xs text-red-200 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <div className="break-words">{vnicStatus.last_error}</div>
          </div>
        )}

        {/* Room peers' 10.77.x.y Virtual LAN IP addresses & Wintun status */}
        {peerList.length > 0 && (
          <div className="pt-2 border-t border-white/10 space-y-1.5">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Odadaki Sanal Ağ Eşleri (10.77.0.0/16)
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {peerList.map((peer) => (
                <div
                  key={peer.id}
                  className="px-2.5 py-1.5 rounded-lg bg-[#0B101D] border border-white/10 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="font-semibold text-white truncate">{peer.nickname}</span>
                    <span className="font-mono text-cyan-300">{peer.virtualIp}</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded font-bold ${
                        peer.vnicActive
                          ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/40'
                          : 'bg-amber-500/15 text-amber-300 border border-amber-400/30'
                      }`}
                      title={
                        peer.vnicActive
                          ? 'Karşı tarafın sanal ağ kartı aktif — doğrudan 10.77.x.y IP üzerinden bağlanabilirsiniz'
                          : 'Karşı taraf henüz Sanal Ağ Kartını başlatmamış (doğrudan IP erişimi için her iki tarafta aktif olmalıdır)'
                      }
                    >
                      {peer.vnicActive ? 'Wintun Aktif' : 'Kart Kapalı'}
                    </span>
                    <button
                      onClick={() =>
                        navigator.clipboard
                          .writeText(peer.virtualIp)
                          .then(() => showToast(`${peer.nickname} IP kopyalandı: ${peer.virtualIp}`))
                      }
                      className="p-1 rounded bg-white/5 hover:bg-white/15 text-slate-300 cursor-pointer"
                      title="Eşin Sanal IP adresini kopyala"
                    >
                      <Copy className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Protocol Mismatch Warning */}
      {vnetDiagnostics.length > 0 && (
        <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-400/50 text-amber-100 space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold flex items-center gap-1.5 text-amber-300">
              <AlertTriangle className="w-3.5 h-3.5" /> Protokol Uyarısı
            </span>
            <button onClick={() => clearVnetDiagnostics()} className="p-1 rounded hover:bg-white/10 text-amber-200 cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {vnetDiagnostics.map((d, i) => (
            <div key={i} className="text-xs">{d.message}</div>
          ))}
        </div>
      )}

      {/* TCP Port Tunneling */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Left: Expose Local Port */}
        <div className="p-4 rounded-2xl bg-[#111522] border border-white/8 space-y-3">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
            <Server className="w-3.5 h-3.5 text-violet-400" />
            Port Paylaş
          </h3>

          <div className="flex flex-wrap gap-1.5">
            {PORT_PRESETS.map((pr) => (
              <button
                key={pr.port}
                onClick={() => {
                  setNewPort(String(pr.port));
                  setNewLabel(pr.label);
                  setNewProtocol(pr.protocol as 'http' | 'https' | 'tcp');
                }}
                className="px-2 py-1 rounded-md bg-white/5 hover:bg-violet-500/20 text-[11px] text-slate-300 hover:text-violet-200 cursor-pointer"
              >
                {pr.label} ({pr.port})
              </button>
            ))}
          </div>

          <div className="flex flex-wrap gap-2">
            <select
              value={newProtocol}
              onChange={(e) => setNewProtocol(e.target.value as 'http' | 'https' | 'tcp')}
              className="px-2 py-2 rounded-lg bg-[#090B12] border border-white/10 text-xs text-cyan-300 font-bold uppercase"
            >
              <option value="http">HTTP</option>
              <option value="https">HTTPS</option>
              <option value="tcp">TCP</option>
            </select>
            <input
              type="number"
              min={1}
              max={65535}
              value={newPort}
              onChange={(e) => setNewPort(e.target.value)}
              placeholder="Port"
              className="w-20 px-2.5 py-2 rounded-lg bg-[#090B12] border border-white/10 text-xs text-white font-mono"
            />
            <input
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder="Ad"
              className="flex-1 min-w-[100px] px-2.5 py-2 rounded-lg bg-[#090B12] border border-white/10 text-xs text-white"
            />
            <button
              onClick={handleExpose}
              className="px-3 py-2 rounded-lg bg-gradient-to-r from-violet-500 to-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-1 cursor-pointer hover:brightness-110"
            >
              <Plus className="w-3.5 h-3.5" /> Aç
            </button>
          </div>

          <div className="space-y-1.5">
            {exposedPorts.length === 0 ? (
              <div className="py-4 text-center text-xs text-slate-500 rounded-xl border border-dashed border-white/10">
                Açık port yok
              </div>
            ) : (
              exposedPorts.map((p) => (
                <div
                  key={p.port}
                  className="px-3 py-2 rounded-xl bg-[#161C2E] border border-violet-500/30 flex items-center justify-between text-xs"
                >
                  <div>
                    <span className="px-1.5 py-0.5 rounded bg-violet-500/20 text-violet-200 font-mono text-[10px] uppercase mr-2">
                      {p.protocol}
                    </span>
                    <span className="font-mono font-bold text-violet-300">:{p.port}</span>
                    <span className="text-slate-200 ml-2">{p.label}</span>
                  </div>
                  <button
                    onClick={() => unexposeVnetPort(p.port)}
                    className="p-1 rounded-lg bg-red-500/15 hover:bg-red-500/30 text-red-300 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Right: Remote Peer Ports */}
        <div className="p-4 rounded-2xl bg-[#111522] border border-white/8 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
              <Globe className="w-3.5 h-3.5 text-cyan-400" />
              Portlara Bağlan
            </h3>
            <button
              onClick={() => {
                refreshVnetStatus();
                refreshVnicStatus();
              }}
              className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 cursor-pointer"
              title="Yenile"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="space-y-1.5">
            {peerList.every((p) => p.exposedPorts.length === 0) ? (
              <div className="py-3 text-center text-xs text-slate-500 rounded-xl border border-dashed border-white/10">
                Paylaşılan servis yok
              </div>
            ) : (
              peerList.map((peer) =>
                peer.exposedPorts.map((ep) => (
                  <div
                    key={`${peer.id}-${ep.port}`}
                    className="px-3 py-2 rounded-xl bg-[#161C2E] border border-cyan-500/25 flex items-center justify-between text-xs"
                  >
                    <div>
                      <span className="font-bold text-white">{peer.nickname}</span>
                      <span className="text-cyan-300 font-mono ml-2">:{ep.port}</span>
                      <span className="text-slate-400 ml-1.5">{ep.label}</span>
                    </div>
                    <button
                      onClick={() =>
                        openVnetForward(
                          ep.port,
                          bindAllLan,
                          peer.id,
                          ep.port,
                          ep.protocol || 'http',
                          `${peer.nickname} · ${ep.label}`,
                        )
                      }
                      className="px-2.5 py-1 rounded-lg bg-cyan-500/20 border border-cyan-400/40 text-cyan-200 font-semibold hover:bg-cyan-500/35 flex items-center gap-1 cursor-pointer"
                    >
                      <Link2 className="w-3 h-3" /> Bağlan
                    </button>
                  </div>
                )),
              )
            )}
          </div>

          {/* Custom Local -> Remote */}
          <div className="pt-2 border-t border-white/8 space-y-2">
            <div className="grid grid-cols-4 gap-1.5">
              <select
                value={customPeerId || peerList[0]?.id || ''}
                onChange={(e) => setCustomPeerId(e.target.value)}
                className="px-2 py-1.5 rounded-lg bg-[#090B12] border border-white/10 text-xs text-slate-200"
              >
                {peerList.length === 0 ? (
                  <option value="">Eş yok</option>
                ) : (
                  peerList.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.nickname}
                    </option>
                  ))
                )}
              </select>
              <select
                value={customProtocol}
                onChange={(e) => setCustomProtocol(e.target.value as 'http' | 'https' | 'tcp')}
                className="px-2 py-1.5 rounded-lg bg-[#090B12] border border-white/10 text-xs text-cyan-300 font-bold uppercase"
              >
                <option value="http">HTTP</option>
                <option value="https">HTTPS</option>
                <option value="tcp">TCP</option>
              </select>
              <input
                type="number"
                value={customLocalPort}
                onChange={(e) => setCustomLocalPort(e.target.value)}
                placeholder="Yerel"
                className="px-2 py-1.5 rounded-lg bg-[#090B12] border border-white/10 text-xs text-white font-mono"
              />
              <input
                type="number"
                value={customRemotePort}
                onChange={(e) => setCustomRemotePort(e.target.value)}
                placeholder="Uzak"
                className="px-2 py-1.5 rounded-lg bg-[#090B12] border border-white/10 text-xs text-white font-mono"
              />
            </div>

            <div className="flex items-center justify-between">
              <label className="flex items-center gap-1.5 text-xs text-slate-400 cursor-pointer">
                <input
                  type="checkbox"
                  checked={bindAllLan}
                  onChange={(e) => setBindAllLan(e.target.checked)}
                  className="accent-cyan-400"
                />
                LAN (0.0.0.0)
              </label>
              <button
                disabled={!connected || peerList.length === 0}
                onClick={handleManualConnect}
                className="px-3 py-1.5 rounded-lg bg-cyan-500/20 border border-cyan-400/50 text-cyan-200 text-xs font-bold disabled:opacity-40 cursor-pointer hover:bg-cyan-500/35"
              >
                Tüneli Başlat
              </button>
            </div>
          </div>

          {localForwards.length > 0 && (
            <div className="pt-2 border-t border-white/8 space-y-1.5">
              <div className="text-[10px] font-bold uppercase text-emerald-400 flex items-center gap-1">
                <Network className="w-3 h-3" /> Aktif Tüneller
              </div>
              {localForwards.map((f) => {
                const host = f.bind_addr === '0.0.0.0' ? '127.0.0.1' : f.bind_addr;
                const isWeb = f.protocol === 'http' || f.protocol === 'https';
                const fullUrl = isWeb ? `${f.protocol}://${host}:${f.local_port}` : `${host}:${f.local_port}`;
                return (
                  <div
                    key={f.local_port}
                    className="px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-between text-xs gap-2"
                  >
                    <div className="font-mono font-bold text-emerald-300 truncate">
                      {fullUrl} → :{f.remote_port}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {isWeb && (
                        <button
                          onClick={() => handleOpenUrl(fullUrl)}
                          className="px-2 py-1 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/35 text-cyan-200 text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                        >
                          <ExternalLink className="w-3 h-3" /> Aç
                        </button>
                      )}
                      <button
                        onClick={() => navigator.clipboard.writeText(fullUrl).then(() => showToast('Kopyalandı'))}
                        className="p-1.5 rounded-lg bg-white/5 hover:bg-white/15 text-slate-200 cursor-pointer"
                      >
                        <Copy className="w-3 h-3" />
                      </button>
                      <button
                        onClick={() => closeVnetForward(f.local_port)}
                        className="p-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/30 text-red-300 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
