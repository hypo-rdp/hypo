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
    <div className="h-full overflow-y-auto p-3.5 sm:p-5 space-y-4 bg-[#101016]">
      {!isTauriEnv() && (
        <div className="p-3.5 rounded-xl bg-[var(--purple-dim)] border border-[var(--accent-border)] flex flex-wrap items-center justify-between gap-2 text-xs text-[#ecebf5]">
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
            className="hypo-btn hypo-btn--sm hypo-btn--outline shrink-0"
          >
            {pick('Download HYPO for Windows', 'Windows için HYPO İndir')}
          </a>
        </div>
      )}

      {/* Virtual Ethernet Card (Wintun) */}
      <section className="hypo-card space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-[#4ad9a0]/15 border border-[#4ad9a0]/35">
              <EthernetPort className="w-5 h-5 text-[#4ad9a0]" />
            </div>
            <div>
              <h2 className="text-[15px] font-bold text-[#f6f5fc] flex items-center gap-2 m-0">
                {pick('Virtual Network Card (Wintun)', 'Sanal Ağ Kartı (Wintun)')}
                {vnicStatus.active && (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-[#4ad9a0]/15 border border-[#4ad9a0]/40 text-[#4ad9a0] font-bold">
                    {pick('ACTIVE', 'AKTİF')}
                  </span>
                )}
              </h2>
              <div className="text-xs font-mono text-[var(--accent)] flex items-center gap-2 mt-1 tabular-nums">
                <span>{vnicStatus.ip_address || selfVirtualIp}/16</span>
                <button
                  type="button"
                  onClick={() =>
                    navigator.clipboard
                      .writeText(vnicStatus.ip_address || selfVirtualIp)
                      .then(() => showToast('IP kopyalandı'))
                  }
                  className="text-[#9d9cb0] hover:text-[#f6f5fc] cursor-pointer"
                  title="IP Kopyala"
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>
                <span className="text-[#5e5d72]">·</span>
                <span className="text-[#9d9cb0]">
                  ↑{vnicStatus.tx_packets} ↓{vnicStatus.rx_packets}
                </span>
                <span className="text-[#5e5d72]">·</span>
                <span className="text-[#9d9cb0]">TCP: {activeVnetConns}</span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {!vnicStatus.is_admin ? (
              <button
                type="button"
                onClick={() => relaunchAsAdminForVnic()}
                className="hypo-btn hypo-btn--sm !bg-[#f9be5f]/15 !border-[#f9be5f]/45 !text-[#f9be5f]"
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                {pick('Restart as Admin', 'Yönetici Olarak Başlat')}
              </button>
            ) : !vnicStatus.active ? (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={adapterNameInput}
                  onChange={(e) => setAdapterNameInput(e.target.value)}
                  placeholder={pick('Adapter name', 'Kart adı')}
                  className="hypo-input w-40 h-9 text-xs"
                />
                <button
                  type="button"
                  disabled={creatingNic}
                  onClick={handleCreateVirtualNic}
                  className="hypo-btn hypo-btn--primary hypo-btn--sm"
                >
                  <Power className="w-3.5 h-3.5" />
                  {creatingNic ? pick('Creating...', 'Oluşturuluyor...') : pick('Create Virtual LAN', 'Sanal Ağ Oluştur')}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => destroyVirtualNetwork()}
                className="hypo-btn hypo-btn--danger hypo-btn--sm"
              >
                <Power className="w-3.5 h-3.5" />
                {pick('Disconnect', 'Kapat')}
              </button>
            )}
          </div>
        </div>

        {vnicStatus.last_error && (
          <div className="px-3.5 py-2.5 rounded-xl bg-[#ff5775]/15 border border-[#ff6d85]/40 text-xs text-[#ffb9c6] flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-[#ff6d85] shrink-0 mt-0.5" />
            <div className="break-words">{vnicStatus.last_error}</div>
          </div>
        )}

        {/* Room peers' 10.77.x.y Virtual LAN IP addresses & Wintun status */}
        {peerList.length > 0 && (
          <div className="pt-3 border-t border-white/[0.08] space-y-2">
            <div className="text-[10.5px] font-bold uppercase tracking-wider text-[#9d9cb0]">
              Odadaki Sanal Ağ Eşleri (10.77.0.0/16)
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {peerList.map((peer) => (
                <div
                  key={peer.id}
                  className="px-3 py-2 rounded-xl bg-[#101016] border border-white/[0.08] flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="font-semibold text-[#f6f5fc] truncate">{peer.nickname}</span>
                    <span className="font-mono text-[var(--accent)] tabular-nums">{peer.virtualIp}</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded font-bold ${
                        peer.vnicActive
                          ? 'bg-[#4ad9a0]/15 text-[#4ad9a0] border border-[#4ad9a0]/35'
                          : 'bg-[#f9be5f]/15 text-[#f9be5f] border border-[#f9be5f]/35'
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
                      type="button"
                      onClick={() =>
                        navigator.clipboard
                          .writeText(peer.virtualIp)
                          .then(() => showToast(`${peer.nickname} IP kopyalandı: ${peer.virtualIp}`))
                      }
                      className="hypo-icon-btn w-6 h-6"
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
      </section>

      {/* Protocol Mismatch Warning */}
      {vnetDiagnostics.length > 0 && (
        <div className="p-3.5 rounded-xl bg-[#f9be5f]/12 border border-[#f9be5f]/40 text-[#fde68a] space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold flex items-center gap-1.5 text-[#f9be5f]">
              <AlertTriangle className="w-3.5 h-3.5" /> Protokol Uyarısı
            </span>
            <button
              type="button"
              onClick={() => clearVnetDiagnostics()}
              className="hypo-icon-btn w-6 h-6 !text-[#fde68a]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {vnetDiagnostics.map((d, i) => (
            <div key={i} className="text-xs">
              {d.message}
            </div>
          ))}
        </div>
      )}

      {/* TCP Port Tunneling */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Left: Expose Local Port */}
        <section className="hypo-card space-y-3.5">
          <h3 className="text-sm font-bold text-[#f6f5fc] flex items-center gap-2 m-0">
            <Server className="w-4 h-4 text-[var(--accent)]" />
            {pick('Share Local Port', 'Port Paylaş')}
          </h3>

          <div className="flex flex-wrap gap-1.5">
            {PORT_PRESETS.map((pr) => (
              <button
                key={pr.port}
                type="button"
                onClick={() => {
                  setNewPort(String(pr.port));
                  setNewLabel(pr.label);
                  setNewProtocol(pr.protocol as 'http' | 'https' | 'tcp');
                }}
                className="px-2.5 py-1 rounded-full bg-[#101016] border border-white/[0.08] hover:border-[var(--accent-border)] hover:text-[var(--hypo-accent-text)] text-[11px] font-medium text-[#c2c1d1] transition cursor-pointer"
              >
                {pr.label} ({pr.port})
              </button>
            ))}
          </div>

          <div className="flex flex-wrap gap-2">
            <select
              value={newProtocol}
              onChange={(e) => setNewProtocol(e.target.value as 'http' | 'https' | 'tcp')}
              className="hypo-select h-9 text-xs text-[var(--hypo-accent-text)] font-bold uppercase"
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
              className="hypo-input w-24 h-9 text-xs font-mono"
            />
            <input
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder={pick('Label', 'Ad')}
              className="hypo-input flex-1 min-w-[100px] h-9 text-xs"
            />
            <button
              type="button"
              onClick={handleExpose}
              className="hypo-btn hypo-btn--primary hypo-btn--sm"
            >
              <Plus className="w-3.5 h-3.5" /> {pick('Open', 'Aç')}
            </button>
          </div>

          <div className="space-y-2">
            {exposedPorts.length === 0 ? (
              <div className="py-5 text-center text-xs text-[#9d9cb0] rounded-xl bg-[#101016] border border-dashed border-white/10">
                {pick('No exposed ports', 'Açık port yok')}
              </div>
            ) : (
              exposedPorts.map((p) => (
                <div
                  key={p.port}
                  className="px-3 py-2.5 rounded-xl bg-[#101016] border border-[var(--accent-border)] flex items-center justify-between text-xs"
                >
                  <div>
                    <span className="px-1.5 py-0.5 rounded bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] font-mono text-[10px] uppercase mr-2">
                      {p.protocol}
                    </span>
                    <span className="font-mono font-bold text-[var(--accent)]">:{p.port}</span>
                    <span className="text-[#f6f5fc] ml-2">{p.label}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => unexposeVnetPort(p.port)}
                    className="hypo-icon-btn w-7 h-7 !text-[#ff8b9c] hover:!bg-[#ff5775]/20"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Right: Remote Peer Ports */}
        <section className="hypo-card space-y-3.5">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-[#f6f5fc] flex items-center gap-2 m-0">
              <Globe className="w-4 h-4 text-[var(--accent)]" />
              {pick('Connect to Peer Ports', 'Portlara Bağlan')}
            </h3>
            <button
              type="button"
              onClick={() => {
                refreshVnetStatus();
                refreshVnicStatus();
              }}
              className="hypo-icon-btn"
              title={pick('Refresh', 'Yenile')}
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="space-y-2">
            {peerList.every((p) => p.exposedPorts.length === 0) ? (
              <div className="py-4 text-center text-xs text-[#9d9cb0] rounded-xl bg-[#101016] border border-dashed border-white/10">
                {pick('No shared services', 'Paylaşılan servis yok')}
              </div>
            ) : (
              peerList.map((peer) =>
                peer.exposedPorts.map((ep) => (
                  <div
                    key={`${peer.id}-${ep.port}`}
                    className="px-3 py-2.5 rounded-xl bg-[#101016] border border-white/[0.08] flex items-center justify-between text-xs"
                  >
                    <div>
                      <span className="font-bold text-[#f6f5fc]">{peer.nickname}</span>
                      <span className="text-[var(--accent)] font-mono ml-2">:{ep.port}</span>
                      <span className="text-[#9d9cb0] ml-1.5">{ep.label}</span>
                    </div>
                    <button
                      type="button"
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
                      className="hypo-btn hypo-btn--sm hypo-btn--outline"
                    >
                      <Link2 className="w-3 h-3" /> {pick('Connect', 'Bağlan')}
                    </button>
                  </div>
                )),
              )
            )}
          </div>

          {/* Custom Local -> Remote */}
          <div className="pt-3 border-t border-white/[0.08] space-y-2.5">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <select
                value={customPeerId || peerList[0]?.id || ''}
                onChange={(e) => setCustomPeerId(e.target.value)}
                className="hypo-select h-9 text-xs"
              >
                {peerList.length === 0 ? (
                  <option value="">{pick('No peer', 'Eş yok')}</option>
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
                className="hypo-select h-9 text-xs text-[var(--hypo-accent-text)] font-bold uppercase"
              >
                <option value="http">HTTP</option>
                <option value="https">HTTPS</option>
                <option value="tcp">TCP</option>
              </select>
              <input
                type="number"
                value={customLocalPort}
                onChange={(e) => setCustomLocalPort(e.target.value)}
                placeholder={pick('Local', 'Yerel')}
                className="hypo-input h-9 text-xs font-mono"
              />
              <input
                type="number"
                value={customRemotePort}
                onChange={(e) => setCustomRemotePort(e.target.value)}
                placeholder={pick('Remote', 'Uzak')}
                className="hypo-input h-9 text-xs font-mono"
              />
            </div>

            <div className="flex items-center justify-between">
              <label className="flex items-center gap-2 text-xs text-[#c2c1d1] cursor-pointer">
                <input
                  type="checkbox"
                  checked={bindAllLan}
                  onChange={(e) => setBindAllLan(e.target.checked)}
                  className="accent-[#956cfa]"
                />
                LAN (0.0.0.0)
              </label>
              <button
                type="button"
                disabled={!connected || peerList.length === 0}
                onClick={handleManualConnect}
                className="hypo-btn hypo-btn--sm hypo-btn--outline"
              >
                {pick('Start Tunnel', 'Tüneli Başlat')}
              </button>
            </div>
          </div>

          {localForwards.length > 0 && (
            <div className="pt-3 border-t border-white/[0.08] space-y-2">
              <div className="text-[10.5px] font-bold uppercase tracking-wider text-[#4ad9a0] flex items-center gap-1.5">
                <Network className="w-3.5 h-3.5" /> {pick('Active Tunnels', 'Aktif Tüneller')}
              </div>
              {localForwards.map((f) => {
                const host = f.bind_addr === '0.0.0.0' ? '127.0.0.1' : f.bind_addr;
                const isWeb = f.protocol === 'http' || f.protocol === 'https';
                const fullUrl = isWeb ? `${f.protocol}://${host}:${f.local_port}` : `${host}:${f.local_port}`;
                return (
                  <div
                    key={f.local_port}
                    className="px-3 py-2.5 rounded-xl bg-[#4ad9a0]/10 border border-[#4ad9a0]/30 flex items-center justify-between text-xs gap-2"
                  >
                    <div className="font-mono font-bold text-[#6ee7b7] truncate">
                      {fullUrl} → :{f.remote_port}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {isWeb && (
                        <button
                          type="button"
                          onClick={() => handleOpenUrl(fullUrl)}
                          className="hypo-btn hypo-btn--sm hypo-btn--outline !min-h-[26px]"
                        >
                          <ExternalLink className="w-3 h-3" /> {pick('Open', 'Aç')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => navigator.clipboard.writeText(fullUrl).then(() => showToast('Kopyalandı'))}
                        className="hypo-icon-btn w-7 h-7"
                      >
                        <Copy className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => closeVnetForward(f.local_port)}
                        className="hypo-icon-btn w-7 h-7 !text-[#ff8b9c] hover:!bg-[#ff5775]/20"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
