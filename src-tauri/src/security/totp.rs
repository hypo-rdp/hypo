use parking_lot::Mutex;
use qrcode::render::svg;
use qrcode::QrCode;
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

pub const TOTP_PERIOD_SECS: u64 = 30;
pub const TOTP_DIGITS: u32 = 6;
const MAX_FAILED_ATTEMPTS: u32 = 5;
const LOCKOUT_DURATION_SECS: u64 = 300; // 5 minutes

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TotpSetupPayload {
    pub manual_key: String,
    pub otpauth_uri: String,
    pub qr_svg: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TotpStatus {
    pub enabled: bool,
    pub allow_unattended_screen: bool,
    pub allow_unattended_rdp: bool,
    pub allow_unattended_room_join: bool,
    pub locked_remaining_secs: u64,
}

#[derive(Default)]
struct GuardInner {
    pending_secret: Option<Vec<u8>>,
    failed_attempts: u32,
    locked_until_unix: u64,
    last_accepted_step: Option<u64>,
}

#[derive(Default)]
pub struct TotpGuardState {
    inner: Mutex<GuardInner>,
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Pure-Rust RFC 3174 SHA-1 (used exclusively for RFC 6238 Google Authenticator TOTP HMAC-SHA1).
pub fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 80];
    for chunk in msg.chunks_exact(64) {
        for (i, word) in w.iter_mut().take(16).enumerate() {
            let o = i * 4;
            *word = u32::from_be_bytes([chunk[o], chunk[o + 1], chunk[o + 2], chunk[o + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC_u32),
                _ => (b ^ c ^ d, 0xCA62_C1D6_u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

/// Pure-Rust RFC 2104 HMAC-SHA1.
pub fn hmac_sha1(key: &[u8], message: &[u8]) -> [u8; 20] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha1_digest(key);
        k_block[..20].copy_from_slice(&hashed);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }

    let mut i_pad = Vec::with_capacity(64 + message.len());
    for b in k_block {
        i_pad.push(b ^ 0x36);
    }
    i_pad.extend_from_slice(message);
    let inner = sha1_digest(&i_pad);

    let mut o_pad = Vec::with_capacity(84);
    for b in k_block {
        o_pad.push(b ^ 0x5C);
    }
    o_pad.extend_from_slice(&inner);
    sha1_digest(&o_pad)
}

/// RFC 4648 Base32 (uppercase, no padding — Google Authenticator standard).
pub fn base32_encode(data: &[u8]) -> String {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut out = String::with_capacity((data.len() * 8).div_ceil(5));
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for &b in data {
        buf = (buf << 8) | (b as u32);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((buf >> bits) & 0x1F) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((buf << (5 - bits)) & 0x1F) as usize] as char);
    }
    out
}

pub fn base32_decode(encoded: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(encoded.len() * 5 / 8);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for ch in encoded.chars() {
        if ch.is_ascii_whitespace() || ch == '-' || ch == '=' {
            continue;
        }
        let val = match ch.to_ascii_uppercase() {
            'A'..='Z' => (ch.to_ascii_uppercase() as u8) - b'A',
            '2'..='7' => (ch as u8) - b'2' + 26,
            _ => return Err(format!("Geçersiz Base32 karakteri: {ch}")),
        };
        buf = (buf << 5) | (val as u32);
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

/// RFC 6238 / RFC 4226 6-digit TOTP code for a given time step (`unix_secs / 30`).
pub fn generate_totp_for_step(secret: &[u8], step: u64) -> String {
    let counter = step.to_be_bytes();
    let mac = hmac_sha1(secret, &counter);
    let offset = (mac[19] & 0x0F) as usize;
    let bin_code = (((mac[offset] & 0x7F) as u32) << 24)
        | ((mac[offset + 1] as u32) << 16)
        | ((mac[offset + 2] as u32) << 8)
        | (mac[offset + 3] as u32);
    let modulo = 10u32.pow(TOTP_DIGITS);
    format!("{:06}", bin_code % modulo)
}

pub fn generate_totp_at(secret: &[u8], unix_secs: u64) -> String {
    generate_totp_for_step(secret, unix_secs / TOTP_PERIOD_SECS)
}

fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn clean_otp_code(raw: &str) -> String {
    raw.chars().filter(|c| c.is_ascii_digit()).collect()
}

/// Verifies a 6-digit TOTP code against `unix_secs` with ±1 step (±30s) clock-skew tolerance.
/// Returns the matched `step` if valid.
pub fn verify_totp_at(secret: &[u8], code: &str, unix_secs: u64) -> Option<u64> {
    let digits = clean_otp_code(code);
    if digits.len() != 6 || secret.is_empty() {
        return None;
    }
    let cur_step = unix_secs / TOTP_PERIOD_SECS;
    for delta in [0i64, -1, 1] {
        let Some(candidate_step) = cur_step.checked_add_signed(delta) else {
            continue;
        };
        let expected = generate_totp_for_step(secret, candidate_step);
        if constant_time_eq_bytes(expected.as_bytes(), digits.as_bytes()) {
            return Some(candidate_step);
        }
    }
    None
}

fn generate_random_secret_20() -> Vec<u8> {
    #[cfg(windows)]
    {
        use windows::Win32::Security::Cryptography::{
            BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        };
        let mut buf = vec![0u8; 20];
        let ok = unsafe { BCryptGenRandom(None, &mut buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG).is_ok() };
        if ok {
            return buf;
        }
    }
    // Fallback using OS-seeded UUID v4 bytes
    let u1 = uuid::Uuid::new_v4();
    let u2 = uuid::Uuid::new_v4();
    let mut out = Vec::with_capacity(20);
    out.extend_from_slice(u1.as_bytes());
    out.extend_from_slice(&u2.as_bytes()[..4]);
    out
}

/// Encrypts the 20-byte TOTP secret bound to the current Windows user account via DPAPI.
#[cfg(windows)]
pub fn protect_secret_for_storage(secret: &[u8]) -> Result<String, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    unsafe {
        let mut input = CRYPT_INTEGER_BLOB {
            cbData: secret.len() as u32,
            pbData: secret.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        CryptProtectData(
            &mut input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .map_err(|e| format!("DPAPI şifreleme hatası: {e}"))?;

        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let encoded = format!("dpapi:{}", hex::encode(slice));
        let _ = LocalFree(HLOCAL(output.pbData as *mut core::ffi::c_void));
        Ok(encoded)
    }
}

#[cfg(not(windows))]
pub fn protect_secret_for_storage(secret: &[u8]) -> Result<String, String> {
    Ok(format!("raw:{}", hex::encode(secret)))
}

#[cfg(windows)]
pub fn unprotect_secret_from_storage(stored: &str) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    if let Some(hex_body) = stored.strip_prefix("dpapi:") {
        let mut cipher = hex::decode(hex_body).map_err(|e| format!("Bozuk anahtar verisi: {e}"))?;
        unsafe {
            let mut input = CRYPT_INTEGER_BLOB {
                cbData: cipher.len() as u32,
                pbData: cipher.as_mut_ptr(),
            };
            let mut output = CRYPT_INTEGER_BLOB::default();
            CryptUnprotectData(
                &mut input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
            .map_err(|e| format!("DPAPI çözme hatası: {e}"))?;

            let plain = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
            let _ = LocalFree(HLOCAL(output.pbData as *mut core::ffi::c_void));
            return Ok(plain);
        }
    }
    if let Some(hex_body) = stored.strip_prefix("raw:") {
        return hex::decode(hex_body).map_err(|e| e.to_string());
    }
    Err("Geçersiz kayıtlı TOTP anahtarı".into())
}

#[cfg(not(windows))]
pub fn unprotect_secret_from_storage(stored: &str) -> Result<Vec<u8>, String> {
    let hex_body = stored.strip_prefix("raw:").unwrap_or(stored);
    hex::decode(hex_body).map_err(|e| e.to_string())
}

fn percent_encode_label(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub fn build_otpauth_and_qr(secret: &[u8], account_label: &str) -> Result<TotpSetupPayload, String> {
    let manual_key = base32_encode(secret);
    let clean_label = if account_label.trim().is_empty() {
        "HYPO-PC"
    } else {
        account_label.trim()
    };
    let enc_label = percent_encode_label(clean_label);
    let otpauth_uri = format!(
        "otpauth://totp/HYPO%20v2:{enc_label}?secret={manual_key}&issuer=HYPO%20v2&algorithm=SHA1&digits=6&period=30"
    );

    let qr = QrCode::new(otpauth_uri.as_bytes())
        .map_err(|e| format!("QR kod oluşturulamadı: {e}"))?;
    let qr_svg = qr
        .render::<svg::Color>()
        .min_dimensions(200, 200)
        .quiet_zone(true)
        .dark_color(svg::Color("#0B0E17"))
        .light_color(svg::Color("#FFFFFF"))
        .build();

    Ok(TotpSetupPayload {
        manual_key,
        otpauth_uri,
        qr_svg,
    })
}

impl TotpGuardState {
    pub fn begin_setup(&self, account_label: &str) -> Result<TotpSetupPayload, String> {
        let secret = generate_random_secret_20();
        let payload = build_otpauth_and_qr(&secret, account_label)?;
        self.inner.lock().pending_secret = Some(secret);
        Ok(payload)
    }

    pub fn confirm_setup(&self, code: &str) -> Result<String, String> {
        self.confirm_setup_at(code, now_unix_secs())
    }

    pub fn confirm_setup_at(&self, code: &str, unix_secs: u64) -> Result<String, String> {
        let mut guard = self.inner.lock();
        let Some(ref secret) = guard.pending_secret else {
            return Err("Önce QR kod kurulumunu başlatın.".into());
        };
        let Some(matched_step) = verify_totp_at(secret, code, unix_secs) else {
            return Err("6 haneli Google Authenticator kodu eşleşmedi.".into());
        };
        let encrypted = protect_secret_for_storage(secret)?;
        guard.pending_secret = None;
        guard.failed_attempts = 0;
        guard.locked_until_unix = 0;
        guard.last_accepted_step = Some(matched_step);
        Ok(encrypted)
    }

    pub fn locked_remaining_secs(&self) -> u64 {
        let now = now_unix_secs();
        let until = self.inner.lock().locked_until_unix;
        until.saturating_sub(now)
    }

    pub fn reset_guard(&self) {
        let mut g = self.inner.lock();
        g.pending_secret = None;
        g.failed_attempts = 0;
        g.locked_until_unix = 0;
        g.last_accepted_step = None;
    }

    /// Verifies a remote peer's 6-digit Authenticator code with rate-limiting and replay defense.
    pub fn verify_remote(&self, stored_secret_enc: &str, code: &str) -> Result<(), String> {
        self.verify_remote_at(stored_secret_enc, code, now_unix_secs())
    }

    pub fn verify_remote_at(
        &self,
        stored_secret_enc: &str,
        code: &str,
        unix_secs: u64,
    ) -> Result<(), String> {
        let mut guard = self.inner.lock();
        if guard.locked_until_unix > unix_secs {
            let rem = guard.locked_until_unix - unix_secs;
            return Err(format!(
                "Çok fazla hatalı deneme. {rem} sn sonra tekrar deneyin."
            ));
        }
        let secret = unprotect_secret_from_storage(stored_secret_enc)?;
        match verify_totp_at(&secret, code, unix_secs) {
            Some(step) => {
                if let Some(last) = guard.last_accepted_step {
                    if step <= last {
                        return Err(
                            "Bu 6 haneli kod az önce kullanıldı. Yeni kod üretilmesini bekleyin."
                                .into(),
                        );
                    }
                }
                guard.failed_attempts = 0;
                guard.locked_until_unix = 0;
                guard.last_accepted_step = Some(step);
                Ok(())
            }
            None => {
                guard.failed_attempts += 1;
                if guard.failed_attempts >= MAX_FAILED_ATTEMPTS {
                    guard.locked_until_unix = unix_secs + LOCKOUT_DURATION_SECS;
                    guard.failed_attempts = 0;
                    Err("5 hatalı deneme nedeniyle 5 dakika kilitlendi.".into())
                } else {
                    let left = MAX_FAILED_ATTEMPTS - guard.failed_attempts;
                    Err(format!("Authenticator kodu hatalı (kalan deneme: {left})."))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_totp_rfc6238_official_vectors() {
        // Official RFC 6238 Appendix B SHA-1 test seed: ASCII "12345678901234567890"
        let seed = b"12345678901234567890";
        assert_eq!(generate_totp_at(seed, 59), "287082");
        assert_eq!(generate_totp_at(seed, 1_111_111_109), "081804");
        assert_eq!(generate_totp_at(seed, 1_111_111_111), "050471");
        assert_eq!(generate_totp_at(seed, 1_234_567_890), "005924");
        assert_eq!(generate_totp_at(seed, 2_000_000_000), "279037");
    }

    #[test]
    fn test_totp_base32_roundtrip_and_qr_svg() {
        let seed = b"12345678901234567890";
        let b32 = base32_encode(seed);
        assert_eq!(b32, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
        assert_eq!(base32_decode(&b32).unwrap(), seed);

        let setup = build_otpauth_and_qr(seed, "Ev-PC").unwrap();
        assert!(setup.otpauth_uri.starts_with("otpauth://totp/HYPO%20v2:Ev-PC?secret="));
        assert!(setup.qr_svg.contains("<svg"));
        assert!(setup.qr_svg.contains("</svg>"));
    }

    #[test]
    fn test_totp_setup_verify_replay_and_rate_limit() {
        let guard = TotpGuardState::default();
        let setup = guard.begin_setup("TestPC").unwrap();
        let secret = base32_decode(&setup.manual_key).unwrap();

        let t0 = 1_700_000_010u64;
        let code0 = generate_totp_at(&secret, t0);
        // Wrong code fails setup
        assert!(guard.confirm_setup_at("000000", t0).is_err());
        // Valid code confirms setup and returns DPAPI-encrypted secret
        let enc = guard.confirm_setup_at(&code0, t0).unwrap();
        assert!(!enc.is_empty());

        // Same 30s step replay must be rejected!
        assert!(guard.verify_remote_at(&enc, &code0, t0 + 2).is_err());

        // Next 30s step succeeds cleanly
        let t1 = t0 + 30;
        let code1 = generate_totp_at(&secret, t1);
        assert!(guard.verify_remote_at(&enc, &code1, t1).is_ok());

        // 5 consecutive wrong codes trigger 5-minute lockout
        let t2 = t1 + 30;
        for _ in 0..5 {
            assert!(guard.verify_remote_at(&enc, "999999", t2).is_err());
        }
        // Even a valid code is blocked while locked out!
        let valid_t2 = generate_totp_at(&secret, t2);
        let locked_err = guard.verify_remote_at(&enc, &valid_t2, t2 + 1).unwrap_err();
        assert!(locked_err.contains("Çok fazla hatalı deneme"));
    }
}
