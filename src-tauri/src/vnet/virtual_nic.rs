use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};

#[cfg(windows)]
static WINTUN_DLL_BYTES: &[u8] = include_bytes!("../../resources/wintun.dll");

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VirtualNicStatus {
    pub active: bool,
    pub is_admin: bool,
    pub adapter_name: Option<String>,
    pub ip_address: Option<String>,
    pub netmask: String,
    pub mtu: u16,
    pub tx_packets: u64,
    pub rx_packets: u64,
    pub tx_bytes: u64,
    pub rx_bytes: u64,
    pub last_error: Option<String>,
}

/// Checks if the current Windows process has Administrator privileges (required to create a Wintun NIC).
#[cfg(windows)]
pub fn is_running_as_admin() -> bool {
    use std::mem::size_of;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elev = TOKEN_ELEVATION::default();
        let mut ret_len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elev as *mut _ as *mut _),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok && elev.TokenIsElevated != 0
    }
}

#[cfg(not(windows))]
pub fn is_running_as_admin() -> bool {
    false
}

/// Relaunches the current HYPO executable with Windows UAC Administrator elevation ("runas").
#[cfg(windows)]
pub fn relaunch_as_admin() -> Result<(), String> {
    use windows::core::HSTRING;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let exe = std::env::current_exe().map_err(|e| format!("Uygulama yolu alınamadı: {e}"))?;
    let exe_str = exe.to_string_lossy().to_string();
    unsafe {
        let res = ShellExecuteW(
            None,
            &HSTRING::from("runas"),
            &HSTRING::from(&exe_str),
            None,
            None,
            SW_SHOWNORMAL,
        );
        if (res.0 as isize) <= 32 {
            return Err(
                "Yönetici izni (UAC) kullanıcı tarafından iptal edildi veya reddedildi.".into(),
            );
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn relaunch_as_admin() -> Result<(), String> {
    Err("Yalnızca Windows'ta desteklenir".into())
}

pub fn sanitize_adapter_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == ' ' || *c == '-' || *c == '_')
        .take(36)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "HYPO Sanal Ag".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Returns destination IPv4 address if `pkt` is a valid IPv4 packet inside the 10.77.0.0/16 HYPO mesh.
pub fn extract_hypo_ipv4_dest(pkt: &[u8]) -> Option<Ipv4Addr> {
    if pkt.len() < 20 {
        return None;
    }
    let version = pkt[0] >> 4;
    if version != 4 {
        return None;
    }
    let dst = Ipv4Addr::new(pkt[16], pkt[17], pkt[18], pkt[19]);
    let oct = dst.octets();
    if oct[0] == 10 && oct[1] == 77 {
        Some(dst)
    } else {
        None
    }
}

/// Deterministic 128-bit GUID for a named Wintun adapter so Windows reuses the interface cleanly.
pub fn deterministic_adapter_guid(name: &str) -> u128 {
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for &b in name.as_bytes() {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 ^= (b ^ 0x5A) as u64;
        h2 = h2.wrapping_mul(0x100000001b3);
    }
    ((h1 as u128) << 64) | (h2 as u128)
}

#[cfg(windows)]
fn ensure_wintun_dll() -> Result<PathBuf, String> {
    let dir = dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("HYPO");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Wintun klasörü oluşturulamadı: {e}"))?;
    let path = dir.join("wintun.dll");
    let need_write = match std::fs::metadata(&path) {
        Ok(m) => m.len() != WINTUN_DLL_BYTES.len() as u64,
        Err(_) => true,
    };
    if need_write {
        std::fs::write(&path, WINTUN_DLL_BYTES)
            .map_err(|e| format!("wintun.dll yazılamadı: {e}"))?;
    }
    Ok(path)
}

/// Builds a properly initialized Win32 `MIB_UNICASTIPADDRESS_ROW` for a static IPv4/prefix on `luid_val`.
#[cfg(windows)]
pub fn build_ipv4_unicast_row(
    luid_val: u64,
    ip: Ipv4Addr,
    prefix_len: u8,
) -> windows::Win32::NetworkManagement::IpHelper::MIB_UNICASTIPADDRESS_ROW {
    use windows::Win32::NetworkManagement::IpHelper::{
        InitializeUnicastIpAddressEntry, MIB_UNICASTIPADDRESS_ROW,
    };
    use windows::Win32::NetworkManagement::Ndis::NET_LUID_LH;
    use windows::Win32::Networking::WinSock::{
        IpDadStatePreferred, AF_INET, IN_ADDR_0, IN_ADDR_0_0,
    };

    let oct = ip.octets();
    let mut row = MIB_UNICASTIPADDRESS_ROW::default();
    unsafe {
        InitializeUnicastIpAddressEntry(&mut row);
    }
    row.InterfaceLuid = NET_LUID_LH { Value: luid_val };
    row.Address.Ipv4.sin_family = AF_INET;
    row.Address.Ipv4.sin_addr.S_un = IN_ADDR_0 {
        S_un_b: IN_ADDR_0_0 {
            s_b1: oct[0],
            s_b2: oct[1],
            s_b3: oct[2],
            s_b4: oct[3],
        },
    };
    row.OnLinkPrefixLength = prefix_len;
    row.DadState = IpDadStatePreferred;
    row
}

/// Configures static IPv4 (/16) and MTU (1380) directly via the official Win32 IP Helper API
/// using the adapter's kernel `NET_LUID` (zero `netsh.exe` quoting/locale issues!).
/// Falls back to numeric-index `netsh` only if the kernel API is blocked by policy.
#[cfg(windows)]
fn configure_adapter_ipv4_and_mtu(
    adapter: &wintun::Adapter,
    ip: Ipv4Addr,
    prefix_len: u8,
    mtu: u32,
) -> Result<(), String> {
    use windows::Win32::Foundation::{ERROR_NOT_FOUND, ERROR_OBJECT_ALREADY_EXISTS, NO_ERROR};
    use windows::Win32::NetworkManagement::IpHelper::{
        CreateUnicastIpAddressEntry, DeleteUnicastIpAddressEntry, FreeMibTable,
        GetIpInterfaceEntry, GetUnicastIpAddressTable, InitializeIpInterfaceEntry,
        SetIpInterfaceEntry, MIB_IPINTERFACE_ROW, MIB_UNICASTIPADDRESS_TABLE,
    };
    use windows::Win32::NetworkManagement::Ndis::NET_LUID_LH;
    use windows::Win32::Networking::WinSock::AF_INET;

    let luid_val: u64 = unsafe { adapter.get_luid().Value };
    let target_oct = ip.octets();

    // 1. Clean any stale different IPv4 addresses already bound to this LUID
    unsafe {
        let mut table_ptr: *mut MIB_UNICASTIPADDRESS_TABLE = std::ptr::null_mut();
        if GetUnicastIpAddressTable(AF_INET, &mut table_ptr) == NO_ERROR && !table_ptr.is_null() {
            let count = (*table_ptr).NumEntries as usize;
            let rows = std::slice::from_raw_parts((*table_ptr).Table.as_ptr(), count);
            for existing in rows {
                if existing.InterfaceLuid.Value == luid_val {
                    let b = existing.Address.Ipv4.sin_addr.S_un.S_un_b;
                    let cur = [b.s_b1, b.s_b2, b.s_b3, b.s_b4];
                    if cur != target_oct {
                        let _ = DeleteUnicastIpAddressEntry(existing);
                    }
                }
            }
            FreeMibTable(table_ptr as *const _);
        }
    }

    // 2. Assign static IPv4 directly via CreateUnicastIpAddressEntry (with NDIS startup retries)
    let row = build_ipv4_unicast_row(luid_val, ip, prefix_len);
    let mut last_err_code = NO_ERROR;
    let mut ip_ok = false;

    for attempt in 0..6 {
        let err = unsafe { CreateUnicastIpAddressEntry(&row) };
        if err == NO_ERROR || err == ERROR_OBJECT_ALREADY_EXISTS {
            ip_ok = true;
            break;
        }
        last_err_code = err;
        if err == ERROR_NOT_FOUND || attempt < 5 {
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
    }

    // 3. Fallback: if Win32 CreateUnicastIpAddressEntry failed, try numeric interface index via netsh
    //    (using numeric index completely avoids the wintun-0.5.1 space/quote-escaping bug!)
    if !ip_ok {
        if let Ok(if_idx) = adapter.get_adapter_index() {
            let out = std::process::Command::new("netsh")
                .args([
                    "interface",
                    "ipv4",
                    "set",
                    "address",
                    &if_idx.to_string(),
                    "static",
                    &ip.to_string(),
                    "255.255.0.0",
                ])
                .creation_flags_hidden()
                .output();

            match out {
                Ok(o) if o.status.success() => {}
                Ok(o) => {
                    let stdout = String::from_utf8_lossy(&o.stdout).trim().to_string();
                    let stderr = String::from_utf8_lossy(&o.stderr).trim().to_string();
                    return Err(format!(
                        "Win32 IP Helper kodu: {} | netsh(idx={if_idx}) çıktı: {} {}",
                        last_err_code.0, stdout, stderr
                    ));
                }
                Err(e) => {
                    return Err(format!(
                        "Win32 IP Helper kodu: {} | netsh başlatılamadı: {e}",
                        last_err_code.0
                    ));
                }
            }
        } else {
            return Err(format!("Win32 CreateUnicastIpAddressEntry hata kodu: {}", last_err_code.0));
        }
    }

    // 4. Configure MTU (1380) and low interface metric directly via SetIpInterfaceEntry (no netsh needed)
    unsafe {
        let mut ip_if = MIB_IPINTERFACE_ROW::default();
        InitializeIpInterfaceEntry(&mut ip_if);
        ip_if.Family = AF_INET;
        ip_if.InterfaceLuid = NET_LUID_LH { Value: luid_val };
        if GetIpInterfaceEntry(&mut ip_if) == NO_ERROR {
            ip_if.NlMtu = mtu;
            ip_if.SitePrefixLength = 0; // Required by Windows for IPv4 SetIpInterfaceEntry
            ip_if.UseAutomaticMetric = false.into();
            ip_if.Metric = 50;
            let _ = SetIpInterfaceEntry(&mut ip_if);
        }
    }

    // 5. Ensure Windows Defender Firewall permits HYPO Virtual LAN (10.77.0.0/16) traffic!
    // Without this, Windows classifies Wintun (no default gateway) as "Public / Unidentified Network"
    // and silently drops 100% of inbound ICMP echo (ping) and TCP/UDP connections (SSH, HTTP, LAN games).
    ensure_hypo_vnet_firewall_rules();

    Ok(())
}

/// Idempotently creates scoped Windows Firewall allow rules for the private `10.77.0.0/16` HYPO virtual subnet
/// so ping (ICMP) and TCP/UDP services work immediately even when Windows NLA tags Wintun as a Public network.
#[cfg(windows)]
fn ensure_hypo_vnet_firewall_rules() {
    const RULE_IN: &str = "HYPO Virtual LAN (In)";
    const RULE_OUT: &str = "HYPO Virtual LAN (Out)";

    // Delete any existing copy first to stay strictly idempotent with zero duplicate rules
    let _ = std::process::Command::new("netsh")
        .args(["advfirewall", "firewall", "delete", "rule", &format!("name={RULE_IN}")])
        .creation_flags_hidden()
        .output();
    let _ = std::process::Command::new("netsh")
        .args(["advfirewall", "firewall", "delete", "rule", &format!("name={RULE_OUT}")])
        .creation_flags_hidden()
        .output();

    let _ = std::process::Command::new("netsh")
        .args([
            "advfirewall",
            "firewall",
            "add",
            "rule",
            &format!("name={RULE_IN}"),
            "dir=in",
            "action=allow",
            "protocol=any",
            "localip=10.77.0.0/16",
            "remoteip=10.77.0.0/16",
            "profile=any",
            "enable=yes",
        ])
        .creation_flags_hidden()
        .output();

    let _ = std::process::Command::new("netsh")
        .args([
            "advfirewall",
            "firewall",
            "add",
            "rule",
            &format!("name={RULE_OUT}"),
            "dir=out",
            "action=allow",
            "protocol=any",
            "localip=10.77.0.0/16",
            "remoteip=10.77.0.0/16",
            "profile=any",
            "enable=yes",
        ])
        .creation_flags_hidden()
        .output();
}

#[cfg(windows)]
struct ActiveWintun {
    adapter_name: String,
    ip_address: String,
    session: Arc<wintun::Session>,
    _adapter: Arc<wintun::Adapter>,
    stop: Arc<AtomicBool>,
}

pub struct VirtualNicState {
    #[cfg(windows)]
    active: Mutex<Option<ActiveWintun>>,
    last_error: Mutex<Option<String>>,
    tx_packets: Arc<AtomicU64>,
    rx_packets: Arc<AtomicU64>,
    tx_bytes: Arc<AtomicU64>,
    rx_bytes: Arc<AtomicU64>,
}

impl Default for VirtualNicState {
    fn default() -> Self {
        Self {
            #[cfg(windows)]
            active: Mutex::new(None),
            last_error: Mutex::new(None),
            tx_packets: Arc::new(AtomicU64::new(0)),
            rx_packets: Arc::new(AtomicU64::new(0)),
            tx_bytes: Arc::new(AtomicU64::new(0)),
            rx_bytes: Arc::new(AtomicU64::new(0)),
        }
    }
}

impl VirtualNicState {
    pub fn status(&self) -> VirtualNicStatus {
        #[cfg(windows)]
        let (active, adapter_name, ip_address) = {
            let g = self.active.lock();
            if let Some(ref a) = *g {
                (true, Some(a.adapter_name.clone()), Some(a.ip_address.clone()))
            } else {
                (false, None, None)
            }
        };
        #[cfg(not(windows))]
        let (active, adapter_name, ip_address) = (false, None, None);

        VirtualNicStatus {
            active,
            is_admin: is_running_as_admin(),
            adapter_name,
            ip_address,
            netmask: "255.255.0.0".into(),
            mtu: 1380,
            tx_packets: self.tx_packets.load(Ordering::Relaxed),
            rx_packets: self.rx_packets.load(Ordering::Relaxed),
            tx_bytes: self.tx_bytes.load(Ordering::Relaxed),
            rx_bytes: self.rx_bytes.load(Ordering::Relaxed),
            last_error: self.last_error.lock().clone(),
        }
    }

    pub fn create_adapter(
        &self,
        network_name: &str,
        ip_str: &str,
        on_packet: Channel<InvokeResponseBody>,
    ) -> Result<VirtualNicStatus, String> {
        #[cfg(not(windows))]
        {
            let _ = (network_name, ip_str, on_packet);
            return Err("Wintun sanal ethernet kartı yalnızca Windows'ta desteklenir".into());
        }

        #[cfg(windows)]
        {
            if !is_running_as_admin() {
                let msg = "Sanal Ethernet kartı (Wintun) oluşturmak için Yönetici izni gereklidir. 'Yönetici Olarak Yeniden Başlat' butonuna tıklayın.".to_string();
                *self.last_error.lock() = Some(msg.clone());
                return Err(msg);
            }

            let ip: Ipv4Addr = ip_str
                .trim()
                .parse()
                .map_err(|_| format!("Geçersiz IPv4 adresi: {ip_str}"))?;
            let adapter_name = sanitize_adapter_name(network_name);

            self.destroy_adapter();

            let dll_path = ensure_wintun_dll().map_err(|e| {
                *self.last_error.lock() = Some(e.clone());
                e
            })?;
            let wintun_lib = unsafe { wintun::load_from_path(&dll_path) }.map_err(|e| {
                let msg = format!("wintun.dll yüklenemedi: {e}");
                *self.last_error.lock() = Some(msg.clone());
                msg
            })?;

            let guid = deterministic_adapter_guid(&adapter_name);
            let adapter = match wintun::Adapter::open(&wintun_lib, &adapter_name) {
                Ok(a) => a,
                Err(_) => {
                    // Try deterministic GUID first; if Windows PnP is still tearing down a
                    // recently destroyed adapter with the same GUID, immediately fall back to
                    // an OS-assigned fresh GUID (`None`) with brief retries so create never fails!
                    let mut created =
                        wintun::Adapter::create(&wintun_lib, &adapter_name, "HYPO", Some(guid));
                    if created.is_err() {
                        for attempt in 0..3 {
                            std::thread::sleep(std::time::Duration::from_millis(250 * (attempt + 1)));
                            created =
                                wintun::Adapter::create(&wintun_lib, &adapter_name, "HYPO", None);
                            if created.is_ok() {
                                break;
                            }
                        }
                    }
                    created.map_err(|e| {
                        let msg = format!("Sanal Ethernet kartı oluşturulamadı: {e}");
                        *self.last_error.lock() = Some(msg.clone());
                        msg
                    })?
                }
            };

            // Configure static IPv4 & MTU directly via Win32 IP Helper API (NET_LUID)
            if let Err(e) = configure_adapter_ipv4_and_mtu(&adapter, ip, 16, 1380) {
                let msg = format!("Sanal kart IP ({ip}) atanamadı: {e}");
                *self.last_error.lock() = Some(msg.clone());
                return Err(msg);
            }

            let session = Arc::new(
                adapter
                    .start_session(wintun::MAX_RING_CAPACITY)
                    .map_err(|e| {
                        let msg = format!("Wintun paket oturumu başlatılamadı: {e}");
                        *self.last_error.lock() = Some(msg.clone());
                        msg
                    })?,
            );

            self.tx_packets.store(0, Ordering::Relaxed);
            self.rx_packets.store(0, Ordering::Relaxed);
            self.tx_bytes.store(0, Ordering::Relaxed);
            self.rx_bytes.store(0, Ordering::Relaxed);
            *self.last_error.lock() = None;

            let stop = Arc::new(AtomicBool::new(false));
            let rx_session = session.clone();
            let rx_stop = stop.clone();
            let tx_pkts = self.tx_packets.clone();
            let tx_bytes = self.tx_bytes.clone();

            std::thread::Builder::new()
                .name("hypo-wintun-rx".into())
                .spawn(move || {
                    while !rx_stop.load(Ordering::Relaxed) {
                        match rx_session.receive_blocking() {
                            Ok(pkt) => {
                                let raw = pkt.bytes();
                                if extract_hypo_ipv4_dest(raw).is_some() {
                                    tx_pkts.fetch_add(1, Ordering::Relaxed);
                                    tx_bytes.fetch_add(raw.len() as u64, Ordering::Relaxed);
                                    if on_packet
                                        .send(InvokeResponseBody::Raw(raw.to_vec()))
                                        .is_err()
                                    {
                                        break;
                                    }
                                }
                            }
                            Err(_) => {
                                if rx_stop.load(Ordering::Relaxed) {
                                    break;
                                }
                                std::thread::sleep(std::time::Duration::from_millis(5));
                            }
                        }
                    }
                })
                .map_err(|e| format!("Sanal kart okuma iş parçacığı başlatılamadı: {e}"))?;

            *self.active.lock() = Some(ActiveWintun {
                adapter_name,
                ip_address: ip.to_string(),
                session,
                _adapter: adapter,
                stop,
            });

            Ok(self.status())
        }
    }

    pub fn inject_ip_packet(&self, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() < 20 || bytes.len() > 65535 {
            return Ok(());
        }
        #[cfg(windows)]
        {
            let guard = self.active.lock();
            if let Some(ref a) = *guard {
                let mut pkt = a
                    .session
                    .allocate_send_packet(bytes.len() as u16)
                    .map_err(|e| format!("Wintun paket belleği ayrılamadı: {e}"))?;
                pkt.bytes_mut().copy_from_slice(bytes);
                a.session.send_packet(pkt);
                self.rx_packets.fetch_add(1, Ordering::Relaxed);
                self.rx_bytes
                    .fetch_add(bytes.len() as u64, Ordering::Relaxed);
            }
        }
        Ok(())
    }

    pub fn destroy_adapter(&self) {
        #[cfg(windows)]
        {
            if let Some(active) = self.active.lock().take() {
                active.stop.store(true, Ordering::SeqCst);
                let _ = active.session.shutdown();
            }
        }
    }
}

#[cfg(windows)]
trait CommandHideExt {
    fn creation_flags_hidden(&mut self) -> &mut Self;
}

#[cfg(windows)]
impl CommandHideExt for std::process::Command {
    fn creation_flags_hidden(&mut self) -> &mut Self {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        self.creation_flags(CREATE_NO_WINDOW)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_adapter_name_and_guid() {
        assert_eq!(sanitize_adapter_name("HYPO Sanal Ag #1!"), "HYPO Sanal Ag 1");
        assert_eq!(sanitize_adapter_name("   "), "HYPO Sanal Ag");
        assert_eq!(
            deterministic_adapter_guid("HYPO Sanal Ag"),
            deterministic_adapter_guid("HYPO Sanal Ag")
        );
        assert_ne!(
            deterministic_adapter_guid("HYPO-A"),
            deterministic_adapter_guid("HYPO-B")
        );
    }

    #[test]
    fn test_ipv4_hypo_subnet_packet_filter() {
        let mut pkt = [0u8; 20];
        pkt[0] = 0x45;
        pkt[16] = 10;
        pkt[17] = 77;
        pkt[18] = 5;
        pkt[19] = 12;
        assert_eq!(
            extract_hypo_ipv4_dest(&pkt),
            Some(Ipv4Addr::new(10, 77, 5, 12))
        );

        pkt[16] = 224;
        pkt[17] = 0;
        assert_eq!(extract_hypo_ipv4_dest(&pkt), None);

        pkt[0] = 0x60;
        pkt[16] = 10;
        pkt[17] = 77;
        assert_eq!(extract_hypo_ipv4_dest(&pkt), None);
    }

    #[cfg(windows)]
    #[test]
    fn test_build_ipv4_unicast_row_network_byte_order() {
        use windows::Win32::Networking::WinSock::{IpDadStatePreferred, AF_INET};

        let row = build_ipv4_unicast_row(0x0006_0000_0001_0000, Ipv4Addr::new(10, 77, 5, 12), 16);
        unsafe {
            assert_eq!(row.InterfaceLuid.Value, 0x0006_0000_0001_0000);
            assert_eq!(row.Address.Ipv4.sin_family, AF_INET);
            let b = row.Address.Ipv4.sin_addr.S_un.S_un_b;
            assert_eq!([b.s_b1, b.s_b2, b.s_b3, b.s_b4], [10, 77, 5, 12]);
        }
        assert_eq!(row.OnLinkPrefixLength, 16);
        assert_eq!(row.DadState, IpDadStatePreferred);
    }
}
