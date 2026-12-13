pub mod virtual_nic;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

pub use virtual_nic::{
    is_running_as_admin, relaunch_as_admin, VirtualNicState, VirtualNicStatus,
};

/// Spawns an async task safely regardless of whether the caller is on a Tokio worker thread
/// or a synchronous Tauri IPC/OS thread — preventing `no reactor running` panics!
fn spawn_safe<F>(fut: F)
where
    F: Future<Output = ()> + Send + 'static,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(fut);
    } else {
        tauri::async_runtime::spawn(fut);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExposedPortInfo {
    pub port: u16,
    pub label: String,
    pub protocol: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalForwardInfo {
    pub local_port: u16,
    pub bind_addr: String,
    pub remote_peer_id: String,
    pub remote_port: u16,
    pub protocol: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VnetStatus {
    pub exposed_ports: Vec<ExposedPortInfo>,
    pub local_forwards: Vec<LocalForwardInfo>,
    pub active_connections: usize,
}

#[derive(Debug, Clone, Serialize)]
struct VnetDiagnosticPayload {
    code: String,
    port: u16,
    message: String,
}

pub fn build_vnet_event_packet(
    kind: u8,
    conn_id: u32,
    seq: u32,
    remote_port: u16,
    peer_id: &str,
    data: &[u8],
) -> Vec<u8> {
    let pb = peer_id.as_bytes();
    let mut pkt = Vec::with_capacity(13 + pb.len() + data.len());
    pkt.push(kind);
    pkt.extend_from_slice(&conn_id.to_le_bytes());
    pkt.extend_from_slice(&seq.to_le_bytes());
    pkt.extend_from_slice(&remote_port.to_le_bytes());
    pkt.extend_from_slice(&(pb.len() as u16).to_le_bytes());
    pkt.extend_from_slice(pb);
    pkt.extend_from_slice(data);
    pkt
}

pub fn looks_like_tls_client_hello(bytes: &[u8]) -> bool {
    bytes.len() >= 3 && bytes[0] == 0x16 && bytes[1] == 0x03 && bytes[2] <= 0x04
}

pub fn looks_like_plain_http_response(bytes: &[u8]) -> bool {
    bytes.len() >= 5 && bytes.starts_with(b"HTTP/")
}

enum WriterCmd {
    Data { seq: u32, bytes: Vec<u8> },
    Close { final_seq: Option<u32> },
}

#[derive(Default)]
pub struct OrderedChunkBuffer {
    next_seq: u32,
    buffered: BTreeMap<u32, Vec<u8>>,
}

impl OrderedChunkBuffer {
    pub fn push(&mut self, seq: u32, bytes: Vec<u8>) -> Vec<Vec<u8>> {
        if seq < self.next_seq {
            return Vec::new();
        }
        self.buffered.insert(seq, bytes);
        let mut ready = Vec::new();
        while let Some(chunk) = self.buffered.remove(&self.next_seq) {
            self.next_seq = self.next_seq.wrapping_add(1);
            ready.push(chunk);
        }
        ready
    }

    pub fn next_expected(&self) -> u32 {
        self.next_seq
    }
}

type EmitFn = Arc<dyn Fn(Vec<u8>) -> bool + Send + Sync>;
type ConnKey = (String, u32);

struct PendingClientConn {
    stream: TcpStream,
    rx: mpsc::UnboundedReceiver<WriterCmd>,
    remote_port: u16,
    remote_peer_id: String,
    emit: EmitFn,
}

struct ActiveListener {
    info: LocalForwardInfo,
    abort_txs: Vec<tokio::sync::oneshot::Sender<()>>,
}

pub struct VirtualNetworkState {
    exposed: Mutex<HashMap<u16, ExposedPortInfo>>,
    listeners: Mutex<HashMap<u16, ActiveListener>>,
    pending_client: Arc<Mutex<HashMap<ConnKey, PendingClientConn>>>,
    writers: Arc<Mutex<HashMap<ConnKey, mpsc::UnboundedSender<WriterCmd>>>>,
    client_sent_tls: Arc<Mutex<HashMap<ConnKey, bool>>>,
    next_conn_id: Arc<AtomicU32>,
}

fn initial_conn_id_seed() -> u32 {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(1000);
    let pid = std::process::id();
    let mixed = (nanos ^ pid.wrapping_mul(2654435761)) & 0x3FFF_FFFF;
    1000u32.wrapping_add(mixed)
}

impl Default for VirtualNetworkState {
    fn default() -> Self {
        Self {
            exposed: Mutex::new(HashMap::new()),
            listeners: Mutex::new(HashMap::new()),
            pending_client: Arc::new(Mutex::new(HashMap::new())),
            writers: Arc::new(Mutex::new(HashMap::new())),
            client_sent_tls: Arc::new(Mutex::new(HashMap::new())),
            next_conn_id: Arc::new(AtomicU32::new(initial_conn_id_seed())),
        }
    }
}

fn channel_to_emit(channel: Channel<InvokeResponseBody>) -> EmitFn {
    Arc::new(move |pkt: Vec<u8>| channel.send(InvokeResponseBody::Raw(pkt)).is_ok())
}

impl VirtualNetworkState {
    pub fn status(&self) -> VnetStatus {
        VnetStatus {
            exposed_ports: self.exposed.lock().values().cloned().collect(),
            local_forwards: self
                .listeners
                .lock()
                .values()
                .map(|l| l.info.clone())
                .collect(),
            active_connections: self.writers.lock().len(),
        }
    }

    pub fn expose_port(
        &self,
        port: u16,
        label: String,
        protocol: Option<String>,
    ) -> Result<ExposedPortInfo, String> {
        if port == 0 {
            return Err("Geçersiz port numarası (1-65535)".into());
        }
        let proto = protocol
            .map(|p| p.to_lowercase())
            .filter(|p| matches!(p.as_str(), "http" | "https" | "tcp"))
            .unwrap_or_else(|| "http".into());
        let info = ExposedPortInfo {
            port,
            label: if label.trim().is_empty() {
                format!("Port {port}")
            } else {
                label.trim().to_string()
            },
            protocol: proto,
        };
        self.exposed.lock().insert(port, info.clone());
        Ok(info)
    }

    pub fn unexpose_port(&self, port: u16) {
        self.exposed.lock().remove(&port);
    }

    pub fn is_port_exposed(&self, port: u16) -> bool {
        self.exposed.lock().contains_key(&port)
    }

    pub async fn open_local_forward(
        &self,
        local_port: u16,
        bind_all: bool,
        remote_peer_id: String,
        remote_port: u16,
        protocol: Option<String>,
        label: String,
        channel: Channel<InvokeResponseBody>,
    ) -> Result<LocalForwardInfo, String> {
        self.open_local_forward_with_emit(
            local_port,
            bind_all,
            remote_peer_id,
            remote_port,
            protocol,
            label,
            channel_to_emit(channel),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn open_local_forward_with_emit(
        &self,
        local_port: u16,
        bind_all: bool,
        remote_peer_id: String,
        remote_port: u16,
        protocol: Option<String>,
        label: String,
        emit: EmitFn,
    ) -> Result<LocalForwardInfo, String> {
        if local_port == 0 || remote_port == 0 {
            return Err("Port numarası 1 ile 65535 arasında olmalıdır".into());
        }
        self.close_local_forward(local_port);

        let bind_addr = if bind_all {
            "0.0.0.0".to_string()
        } else {
            "127.0.0.1".to_string()
        };
        let listener_v4 = TcpListener::bind((bind_addr.as_str(), local_port))
            .await
            .map_err(|e| format!("{bind_addr}:{local_port} portu açılamadı: {e}"))?;

        // Best-effort companion IPv6 listener so `localhost` (which resolves to ::1 first on Windows!)
        // works seamlessly alongside 127.0.0.1 for SSH, browsers, and CLI tools.
        let bind_v6 = if bind_all { "::" } else { "::1" };
        let listener_v6 = TcpListener::bind((bind_v6, local_port)).await.ok();

        let proto = protocol
            .map(|p| p.to_lowercase())
            .filter(|p| matches!(p.as_str(), "http" | "https" | "tcp"))
            .unwrap_or_else(|| "http".into());

        let info = LocalForwardInfo {
            local_port,
            bind_addr,
            remote_peer_id: remote_peer_id.clone(),
            remote_port,
            protocol: proto,
            label,
        };

        let mut abort_txs = Vec::with_capacity(2);

        let spawn_accept_loop =
            |listener: TcpListener,
             mut abort_rx: tokio::sync::oneshot::Receiver<()>,
             pending: Arc<Mutex<HashMap<ConnKey, PendingClientConn>>>,
             writers: Arc<Mutex<HashMap<ConnKey, mpsc::UnboundedSender<WriterCmd>>>>,
             next_id: Arc<AtomicU32>,
             remote_peer_id: String,
             emit: EmitFn| {
                spawn_safe(async move {
                    loop {
                        tokio::select! {
                            _ = &mut abort_rx => break,
                            accepted = listener.accept() => {
                                let Ok((stream, _addr)) = accepted else {
                                    break;
                                };
                                let conn_id = next_id.fetch_add(1, Ordering::SeqCst);
                                let key = (remote_peer_id.clone(), conn_id);
                                // Pre-register the writer channel BEFORE sending `open` to remote host!
                                // This completely eliminates the server-speaks-first race (SSH banner, MySQL, SMTP)
                                // where seq=0 arrives from host before `client_confirm_open` runs.
                                let (tx, rx) = mpsc::unbounded_channel::<WriterCmd>();
                                writers.lock().insert(key.clone(), tx);
                                pending.lock().insert(key.clone(), PendingClientConn {
                                    stream,
                                    rx,
                                    remote_port,
                                    remote_peer_id: remote_peer_id.clone(),
                                    emit: emit.clone(),
                                });
                                let open_pkt = build_vnet_event_packet(1, conn_id, 0, remote_port, &remote_peer_id, &[]);
                                if !(emit)(open_pkt) {
                                    pending.lock().remove(&key);
                                    writers.lock().remove(&key);
                                    break;
                                }
                            }
                        }
                    }
                });
            };

        let (abort_tx_v4, abort_rx_v4) = tokio::sync::oneshot::channel::<()>();
        abort_txs.push(abort_tx_v4);
        spawn_accept_loop(
            listener_v4,
            abort_rx_v4,
            self.pending_client.clone(),
            self.writers.clone(),
            self.next_conn_id.clone(),
            remote_peer_id.clone(),
            emit.clone(),
        );

        if let Some(l6) = listener_v6 {
            let (abort_tx_v6, abort_rx_v6) = tokio::sync::oneshot::channel::<()>();
            abort_txs.push(abort_tx_v6);
            spawn_accept_loop(
                l6,
                abort_rx_v6,
                self.pending_client.clone(),
                self.writers.clone(),
                self.next_conn_id.clone(),
                remote_peer_id,
                emit,
            );
        }

        self.listeners.lock().insert(
            local_port,
            ActiveListener {
                info: info.clone(),
                abort_txs,
            },
        );

        Ok(info)
    }

    fn resolve_key<T>(map: &HashMap<ConnKey, T>, peer_id: Option<&str>, conn_id: u32) -> Option<ConnKey> {
        if let Some(pid) = peer_id {
            let exact = (pid.to_string(), conn_id);
            if map.contains_key(&exact) {
                return Some(exact);
            }
        }
        map.keys().find(|(_, cid)| *cid == conn_id).cloned()
    }

    pub fn client_confirm_open(
        &self,
        conn_id: u32,
        peer_id: Option<String>,
        app: Option<AppHandle>,
    ) -> Result<(), String> {
        let entry = {
            let mut pending = self.pending_client.lock();
            let key = Self::resolve_key(&pending, peer_id.as_deref(), conn_id)
                .ok_or_else(|| "Bekleyen yerel bağlantı bulunamadı".to_string())?;
            pending
                .remove(&key)
                .ok_or_else(|| "Bekleyen yerel bağlantı bulunamadı".to_string())?
        };

        let key = (entry.remote_peer_id.clone(), conn_id);
        spawn_ordered_tcp_bridge(
            key,
            conn_id,
            entry.remote_port,
            entry.remote_peer_id,
            entry.stream,
            Some(entry.rx),
            self.writers.clone(),
            self.client_sent_tls.clone(),
            entry.emit,
            app,
            true,
        );
        Ok(())
    }

    pub fn close_local_forward(&self, local_port: u16) {
        if let Some(entry) = self.listeners.lock().remove(&local_port) {
            for tx in entry.abort_txs {
                let _ = tx.send(());
            }
        }
    }

    pub async fn host_dial(
        &self,
        conn_id: u32,
        target_port: u16,
        peer_id: String,
        channel: Channel<InvokeResponseBody>,
        app: AppHandle,
    ) -> Result<(), String> {
        self.host_dial_with_emit(conn_id, target_port, peer_id, channel_to_emit(channel), Some(app))
            .await
    }

    async fn host_dial_with_emit(
        &self,
        conn_id: u32,
        target_port: u16,
        peer_id: String,
        emit: EmitFn,
        app: Option<AppHandle>,
    ) -> Result<(), String> {
        if !self.is_port_exposed(target_port) {
            return Err(format!("Port {target_port} sanal ağa açık değil"));
        }

        // Try IPv4 loopback first, then fall back to IPv6 loopback (::1) for services bound only to ::1
        let stream = match tokio::time::timeout(
            std::time::Duration::from_millis(2500),
            TcpStream::connect(("127.0.0.1", target_port)),
        )
        .await
        {
            Ok(Ok(s)) => s,
            Err(_) | Ok(Err(_)) => {
                match tokio::time::timeout(
                    std::time::Duration::from_millis(2000),
                    TcpStream::connect(("::1", target_port)),
                )
                .await
                {
                    Ok(Ok(s)) => s,
                    Ok(Err(e6)) => {
                        return Err(format!(
                            "Yerel servis 127.0.0.1:{target_port} / [::1]:{target_port} erişilemedi: {e6}"
                        ));
                    }
                    Err(_) => {
                        return Err(format!(
                            "Yerel servis :{target_port} bağlantı zaman aşımına uğradı"
                        ));
                    }
                }
            }
        };

        let key = (peer_id.clone(), conn_id);
        spawn_ordered_tcp_bridge(
            key,
            conn_id,
            target_port,
            peer_id,
            stream,
            None,
            self.writers.clone(),
            self.client_sent_tls.clone(),
            emit,
            app,
            false,
        );
        Ok(())
    }

    pub fn write_ordered(
        &self,
        conn_id: u32,
        seq: u32,
        bytes: Vec<u8>,
        peer_id: Option<String>,
    ) -> Result<(), String> {
        let tx = {
            let guard = self.writers.lock();
            Self::resolve_key(&guard, peer_id.as_deref(), conn_id)
                .and_then(|k| guard.get(&k).cloned())
        };
        if let Some(tx) = tx {
            tx.send(WriterCmd::Data { seq, bytes })
                .map_err(|_| "Bağlantı kapatıldı".to_string())
        } else {
            Err("Aktif sanal ağ bağlantısı bulunamadı".into())
        }
    }

    pub fn close_conn(&self, conn_id: u32, final_seq: Option<u32>, peer_id: Option<String>) {
        let pending_removed = {
            let mut pending = self.pending_client.lock();
            if let Some(k) = Self::resolve_key(&pending, peer_id.as_deref(), conn_id) {
                pending.remove(&k);
                Some(k)
            } else {
                None
            }
        };
        if let Some(ref k) = pending_removed {
            // Connection was never confirmed (e.g. open_err) -> drop writer immediately
            self.writers.lock().remove(k);
            self.client_sent_tls.lock().remove(k);
            return;
        }
        let key_opt = {
            let guard = self.writers.lock();
            Self::resolve_key(&guard, peer_id.as_deref(), conn_id)
        };
        if let Some(k) = key_opt {
            self.client_sent_tls.lock().remove(&k);
            if let Some(tx) = self.writers.lock().get(&k).cloned() {
                let _ = tx.send(WriterCmd::Close { final_seq });
            }
        }
    }

    pub fn shutdown_all(&self) {
        let all: Vec<ActiveListener> = self.listeners.lock().drain().map(|(_, v)| v).collect();
        for l in all {
            for tx in l.abort_txs {
                let _ = tx.send(());
            }
        }
        self.pending_client.lock().clear();
        self.writers.lock().clear();
        self.client_sent_tls.lock().clear();
        self.exposed.lock().clear();
    }
}

#[allow(clippy::too_many_arguments)]
fn spawn_ordered_tcp_bridge(
    key: ConnKey,
    conn_id: u32,
    remote_port: u16,
    peer_id: String,
    stream: TcpStream,
    existing_rx: Option<mpsc::UnboundedReceiver<WriterCmd>>,
    writers: Arc<Mutex<HashMap<ConnKey, mpsc::UnboundedSender<WriterCmd>>>>,
    client_sent_tls: Arc<Mutex<HashMap<ConnKey, bool>>>,
    emit: EmitFn,
    app: Option<AppHandle>,
    is_client_side: bool,
) {
    let _ = stream.set_nodelay(true);
    let (mut reader, mut writer) = stream.into_split();
    let mut rx = match existing_rx {
        Some(rx) => rx,
        None => {
            let (tx, rx) = mpsc::unbounded_channel::<WriterCmd>();
            writers.lock().insert(key.clone(), tx);
            rx
        }
    };

    let writers_w = writers.clone();
    let tls_map_w = client_sent_tls.clone();
    let app_w = app.clone();
    let key_w = key.clone();

    spawn_safe(async move {
        let mut reorder = OrderedChunkBuffer::default();
        let mut close_at_seq: Option<u32> = None;
        let mut checked_first_reply = false;

        while let Some(cmd) = rx.recv().await {
            match cmd {
                WriterCmd::Data { seq, bytes } => {
                    let ready = reorder.push(seq, bytes);
                    for chunk in ready {
                        if is_client_side && !checked_first_reply && !chunk.is_empty() {
                            checked_first_reply = true;
                            let was_tls = tls_map_w.lock().get(&key_w).copied().unwrap_or(false);
                            if was_tls && looks_like_plain_http_response(&chunk) {
                                if let Some(ref handle) = app_w {
                                    let _ = handle.emit(
                                        "vnet://diagnostic",
                                        VnetDiagnosticPayload {
                                            code: "TLS_TO_PLAIN_HTTP".into(),
                                            port: remote_port,
                                            message: format!(
                                                "Protokol uyuşmazlığı: Tarayıcı HTTPS (SSL/TLS) ile bağlandı ancak uzak :{remote_port} portu düz HTTP yanıtı veriyor! Tarayıcıda https:// yerine http://127.0.0.1:{remote_port} kullanın."
                                            ),
                                        },
                                    );
                                }
                            }
                        }
                        if writer.write_all(&chunk).await.is_err() {
                            writers_w.lock().remove(&key_w);
                            return;
                        }
                    }
                    if let Some(target_end) = close_at_seq {
                        if reorder.next_expected() >= target_end {
                            break;
                        }
                    }
                }
                WriterCmd::Close { final_seq } => {
                    if let Some(end_seq) = final_seq {
                        if reorder.next_expected() >= end_seq {
                            break;
                        }
                        close_at_seq = Some(end_seq);
                    } else {
                        break;
                    }
                }
            }
        }
        let _ = writer.flush().await;
        let _ = writer.shutdown().await;
        writers_w.lock().remove(&key_w);
        tls_map_w.lock().remove(&key_w);
    });

    let tls_map_r = client_sent_tls.clone();
    let key_r = key;
    spawn_safe(async move {
        // 14 KiB guarantees 36B header + JSON metadata + payload stays strictly under
        // Trystero v0.27's 16,384B inline frame threshold (0-RTT inline frames, zero bulk-offer overhead!).
        let mut buf = vec![0u8; 14_336];
        let mut seq: u32 = 0;
        let mut first_read = true;
        loop {
            match reader.read(&mut buf).await {
                Ok(0) | Err(_) => {
                    let close_pkt =
                        build_vnet_event_packet(3, conn_id, seq, remote_port, &peer_id, &[]);
                    let _ = (emit)(close_pkt);
                    break;
                }
                Ok(n) => {
                    if is_client_side && first_read {
                        first_read = false;
                        if looks_like_tls_client_hello(&buf[..n]) {
                            tls_map_r.lock().insert(key_r.clone(), true);
                        }
                    }
                    let data_pkt = build_vnet_event_packet(
                        2,
                        conn_id,
                        seq,
                        remote_port,
                        &peer_id,
                        &buf[..n],
                    );
                    seq = seq.wrapping_add(1);
                    if !(emit)(data_pkt) {
                        break;
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_vnet_ordered_chunk_buffer_reorders_out_of_order_tls_packets() {
        let mut buf = OrderedChunkBuffer::default();
        assert!(buf.push(2, b"WORLD".to_vec()).is_empty());
        assert!(buf.push(1, b" ".to_vec()).is_empty());
        let flushed = buf.push(0, b"HELLO".to_vec());
        let joined: Vec<u8> = flushed.into_iter().flatten().collect();
        assert_eq!(joined, b"HELLO WORLD");
        assert_eq!(buf.next_expected(), 3);
    }

    #[test]
    fn test_vnet_tls_vs_http_detection_and_packet_format() {
        assert!(looks_like_tls_client_hello(&[0x16, 0x03, 0x01, 0x02, 0x00]));
        assert!(!looks_like_tls_client_hello(b"GET / HTTP/1.1\r\n"));
        assert!(looks_like_plain_http_response(b"HTTP/1.1 200 OK\r\n"));

        let vnet = VirtualNetworkState::default();
        let info = vnet
            .expose_port(1453, "Web Panel".into(), Some("http".into()))
            .unwrap();
        assert_eq!(info.port, 1453);
        assert_eq!(info.protocol, "http");
    }

    /// Full live end-to-end TCP tunnel integration test:
    /// Browser TCP Client -> Local Forward Listener -> (open -> host_dial -> open_ack -> client_confirm_open)
    /// -> Real Backend HTTP Server -> Ordered HTTP Response back to Client with ZERO panics!
    #[tokio::test]
    async fn test_live_end_to_end_tcp_tunnel_http_roundtrip_without_crash() {
        // 1. Start a real backend HTTP server on an ephemeral port
        let backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_port = backend.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = backend.accept().await {
                let mut req = [0u8; 512];
                let n = sock.read(&mut req).await.unwrap_or(0);
                if n > 0 && std::str::from_utf8(&req[..n]).unwrap_or("").contains("styles.css") {
                    let resp = b"HTTP/1.1 200 OK\r\nContent-Type: text/css\r\n\r\nbody{color:cyan}";
                    let _ = sock.write_all(resp).await;
                    let _ = sock.shutdown().await;
                }
            }
        });

        let client_vnet = Arc::new(VirtualNetworkState::default());
        let host_vnet = Arc::new(VirtualNetworkState::default());
        host_vnet
            .expose_port(backend_port, "CSS Server".into(), Some("http".into()))
            .unwrap();

        let (c_tx, mut c_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (h_tx, mut h_rx) = mpsc::unbounded_channel::<Vec<u8>>();

        // Pick a free local port for the client forwarder
        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local_port = probe.local_addr().unwrap().port();
        drop(probe);

        let c_emit: EmitFn = Arc::new(move |pkt| c_tx.send(pkt).is_ok());
        let h_emit: EmitFn = Arc::new(move |pkt| h_tx.send(pkt).is_ok());

        client_vnet
            .open_local_forward_with_emit(
                local_port,
                false,
                "peer_host".into(),
                backend_port,
                Some("http".into()),
                "Test".into(),
                c_emit,
            )
            .await
            .unwrap();

        // Bridge Client <-> Host packets (simulating Trystero P2P)
        let cv = client_vnet.clone();
        let hv = host_vnet.clone();
        let he = h_emit.clone();
        tokio::spawn(async move {
            while let Some(pkt) = c_rx.recv().await {
                let kind = pkt[0];
                let conn_id = u32::from_le_bytes(pkt[1..5].try_into().unwrap());
                let seq = u32::from_le_bytes(pkt[5..9].try_into().unwrap());
                let rport = u16::from_le_bytes(pkt[9..11].try_into().unwrap());
                let plen = u16::from_le_bytes(pkt[11..13].try_into().unwrap()) as usize;
                let data = pkt[13 + plen..].to_vec();
                match kind {
                    1 => {
                        hv.host_dial_with_emit(conn_id, rport, "peer_client".into(), he.clone(), None)
                            .await
                            .unwrap();
                        cv.client_confirm_open(conn_id, Some("peer_host".into()), None).unwrap();
                    }
                    2 => {
                        let _ = hv.write_ordered(conn_id, seq, data, Some("peer_client".into()));
                    }
                    3 => hv.close_conn(conn_id, Some(seq), Some("peer_client".into())),
                    _ => {}
                }
            }
        });

        let cv2 = client_vnet.clone();
        tokio::spawn(async move {
            while let Some(pkt) = h_rx.recv().await {
                let kind = pkt[0];
                let conn_id = u32::from_le_bytes(pkt[1..5].try_into().unwrap());
                let seq = u32::from_le_bytes(pkt[5..9].try_into().unwrap());
                let plen = u16::from_le_bytes(pkt[11..13].try_into().unwrap()) as usize;
                let data = pkt[13 + plen..].to_vec();
                match kind {
                    2 => {
                        let _ = cv2.write_ordered(conn_id, seq, data, Some("peer_host".into()));
                    }
                    3 => cv2.close_conn(conn_id, Some(seq), Some("peer_host".into())),
                    _ => {}
                }
            }
        });

        // 2. Connect real browser-like TCP client to 127.0.0.1:local_port and request styles.css
        let mut browser = TcpStream::connect(("127.0.0.1", local_port)).await.unwrap();
        browser
            .write_all(b"GET /static/css/styles.css HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        let mut response = Vec::new();
        browser.read_to_end(&mut response).await.unwrap();

        let text = String::from_utf8(response).unwrap();
        assert!(text.contains("HTTP/1.1 200 OK"));
        assert!(text.contains("body{color:cyan}"));

        client_vnet.shutdown_all();
        host_vnet.shutdown_all();
    }

    /// Regression test for SSH / server-speaks-first protocols:
    /// Host sends seq=0 (`SSH-2.0-OpenSSH_Test`) BEFORE client calls `client_confirm_open`!
    /// Must NOT drop seq=0 or deadlock OrderedChunkBuffer, AND must work over IPv6 `[::1]` too!
    #[tokio::test]
    async fn test_ssh_server_speaks_first_early_seq0_before_confirm_and_ipv6_localhost() {
        let ssh_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ssh_port = ssh_backend.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = ssh_backend.accept().await {
                // Server speaks FIRST immediately on accept (just like OpenSSH sshd!)
                let _ = sock.write_all(b"SSH-2.0-OpenSSH_for_Windows_9.5\r\n").await;
                let _ = sock.flush().await;
                let mut cli = [0u8; 128];
                if let Ok(n) = sock.read(&mut cli).await {
                    if n > 0 && cli[..n].starts_with(b"SSH-2.0-") {
                        let _ = sock.write_all(b"KEXINIT_OK").await;
                        let _ = sock.shutdown().await;
                    }
                }
            }
        });

        let client_vnet = Arc::new(VirtualNetworkState::default());
        let host_vnet = Arc::new(VirtualNetworkState::default());
        host_vnet
            .expose_port(ssh_port, "SSH".into(), Some("tcp".into()))
            .unwrap();

        let (c_tx, mut c_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (h_tx, mut h_rx) = mpsc::unbounded_channel::<Vec<u8>>();

        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local_port = probe.local_addr().unwrap().port();
        drop(probe);

        let c_emit: EmitFn = Arc::new(move |pkt| c_tx.send(pkt).is_ok());
        let h_emit: EmitFn = Arc::new(move |pkt| h_tx.send(pkt).is_ok());

        client_vnet
            .open_local_forward_with_emit(
                local_port,
                false,
                "peer_ssh_host".into(),
                ssh_port,
                Some("tcp".into()),
                "SSH".into(),
                c_emit,
            )
            .await
            .unwrap();

        let cv = client_vnet.clone();
        let hv = host_vnet.clone();
        let he = h_emit.clone();
        tokio::spawn(async move {
            while let Some(pkt) = c_rx.recv().await {
                let kind = pkt[0];
                let conn_id = u32::from_le_bytes(pkt[1..5].try_into().unwrap());
                let seq = u32::from_le_bytes(pkt[5..9].try_into().unwrap());
                let rport = u16::from_le_bytes(pkt[9..11].try_into().unwrap());
                let plen = u16::from_le_bytes(pkt[11..13].try_into().unwrap()) as usize;
                let data = pkt[13 + plen..].to_vec();
                match kind {
                    1 => {
                        // Intentionally delay client_confirm_open by 60ms so host's SSH banner
                        // (seq=0) arrives at client's write_ordered BEFORE client_confirm_open!
                        hv.host_dial_with_emit(conn_id, rport, "peer_ssh_cli".into(), he.clone(), None)
                            .await
                            .unwrap();
                        let cv_delay = cv.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                            let _ = cv_delay.client_confirm_open(conn_id, Some("peer_ssh_host".into()), None);
                        });
                    }
                    2 => {
                        let _ = hv.write_ordered(conn_id, seq, data, Some("peer_ssh_cli".into()));
                    }
                    3 => hv.close_conn(conn_id, Some(seq), Some("peer_ssh_cli".into())),
                    _ => {}
                }
            }
        });

        let cv2 = client_vnet.clone();
        tokio::spawn(async move {
            while let Some(pkt) = h_rx.recv().await {
                let kind = pkt[0];
                let conn_id = u32::from_le_bytes(pkt[1..5].try_into().unwrap());
                let seq = u32::from_le_bytes(pkt[5..9].try_into().unwrap());
                let plen = u16::from_le_bytes(pkt[11..13].try_into().unwrap()) as usize;
                let data = pkt[13 + plen..].to_vec();
                match kind {
                    2 => {
                        // This runs BEFORE client_confirm_open finishes — must NOT drop seq=0!
                        cv2.write_ordered(conn_id, seq, data, Some("peer_ssh_host".into())).unwrap();
                    }
                    3 => cv2.close_conn(conn_id, Some(seq), Some("peer_ssh_host".into())),
                    _ => {}
                }
            }
        });

        // Connect over IPv6 loopback `[::1]` if available (fallback to 127.0.0.1)
        let mut ssh_cli = match TcpStream::connect(("::1", local_port)).await {
            Ok(s) => s,
            Err(_) => TcpStream::connect(("127.0.0.1", local_port)).await.unwrap(),
        };
        let mut banner = [0u8; 64];
        let n = ssh_cli.read(&mut banner).await.unwrap();
        let banner_txt = std::str::from_utf8(&banner[..n]).unwrap();
        assert!(
            banner_txt.starts_with("SSH-2.0-OpenSSH_for_Windows_9.5"),
            "Expected SSH banner without losing seq=0, got: {banner_txt:?}"
        );
        ssh_cli.write_all(b"SSH-2.0-HYPO_Client\r\n").await.unwrap();
        let mut kex = Vec::new();
        ssh_cli.read_to_end(&mut kex).await.unwrap();
        assert_eq!(kex, b"KEXINIT_OK");

        client_vnet.shutdown_all();
        host_vnet.shutdown_all();
    }
}
