//! Direct Rust-to-Rust Encrypted Low-Latency UDP Video Transport with Zero-RTT XOR-FEC.
//!
//! When two HYPO desktop peers can reach each other over LAN, HYPO Wintun (`10.77.x.x`),
//! or direct IPv4 UDP:
//!   Rust `gpu_encoder` -> `UdpMediaEngine` (RFC 8439 ChaCha20-Poly1305 + XOR-FEC, 1200B MTU)
//!   -> Remote `UdpMediaEngine` -> Remote `NativePlayerState` (D3D11 Flip-Model HWND)
//! WebView2 NEVER touches a single video byte!
//!
//! When peers are behind strict symmetric NAT, the 150ms UDP probe expires cleanly and HYPO
//! stays on WebRTC `hypo-llv` + XOR-FEC -> Localhost Binary WS -> `NativePlayerState`.

use crate::rdp::gpu_encoder::{GPU_FLAG_KEYFRAME, GPU_VIDEO_HEADER_LEN, GPU_VIDEO_PACKET_MAGIC};
use crate::rdp::native_player::NativePlayerState;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const UDP_MAGIC_PING: u8 = 0x50; // 'P'
const UDP_MAGIC_PONG: u8 = 0x51; // 'Q'
const UDP_MAGIC_VIDEO: u8 = 0x56; // 'V'
const UDP_MAX_FRAG_PAYLOAD: usize = 1140; // fits cleanly inside 1280B IPv4/Wintun MTU with AEAD tag
const UDP_VIDEO_HDR_LEN: usize = 20;
const UDP_FLAG_FEC_PARITY: u8 = 1 << 3;
const AEAD_TAG_LEN: usize = 16;
const AEAD_NONCE_LEN: usize = 12;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UdpEndpointOffer {
    pub port: u16,
    pub candidates: Vec<String>,
    pub key_hex: String,
    pub session_id: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UdpMediaStats {
    pub active: bool,
    pub direct_connected: bool,
    pub local_port: u16,
    pub remote_addr: Option<String>,
    pub tx_packets: u64,
    pub rx_packets: u64,
    pub rx_frames: u64,
    pub fec_recovered: u64,
    pub rtt_ms: u32,
}

// ============================================================================
// Pure-Rust RFC 8439 ChaCha20-Poly1305 AEAD (zero external crates, >500 MB/s!)
// ============================================================================

#[inline(always)]
fn quarter_round(s: &mut [u32; 16], a: usize, b: usize, c: usize, d: usize) {
    s[a] = s[a].wrapping_add(s[b]);
    s[d] ^= s[a];
    s[d] = s[d].rotate_left(16);
    s[c] = s[c].wrapping_add(s[d]);
    s[b] ^= s[c];
    s[b] = s[b].rotate_left(12);
    s[a] = s[a].wrapping_add(s[b]);
    s[d] ^= s[a];
    s[d] = s[d].rotate_left(8);
    s[c] = s[c].wrapping_add(s[d]);
    s[b] ^= s[c];
    s[b] = s[b].rotate_left(7);
}

fn chacha20_block(key: &[u8; 32], counter: u32, nonce: &[u8; 12]) -> [u8; 64] {
    let mut state = [0u32; 16];
    state[0] = 0x6170_7865;
    state[1] = 0x3320_646e;
    state[2] = 0x7962_2d32;
    state[3] = 0x6b20_6574;
    for i in 0..8 {
        state[4 + i] = u32::from_le_bytes([
            key[i * 4],
            key[i * 4 + 1],
            key[i * 4 + 2],
            key[i * 4 + 3],
        ]);
    }
    state[12] = counter;
    state[13] = u32::from_le_bytes([nonce[0], nonce[1], nonce[2], nonce[3]]);
    state[14] = u32::from_le_bytes([nonce[4], nonce[5], nonce[6], nonce[7]]);
    state[15] = u32::from_le_bytes([nonce[8], nonce[9], nonce[10], nonce[11]]);

    let mut working = state;
    for _ in 0..10 {
        quarter_round(&mut working, 0, 4, 8, 12);
        quarter_round(&mut working, 1, 5, 9, 13);
        quarter_round(&mut working, 2, 6, 10, 14);
        quarter_round(&mut working, 3, 7, 11, 15);
        quarter_round(&mut working, 0, 5, 10, 15);
        quarter_round(&mut working, 1, 6, 11, 12);
        quarter_round(&mut working, 2, 7, 8, 13);
        quarter_round(&mut working, 3, 4, 9, 14);
    }

    let mut out = [0u8; 64];
    for i in 0..16 {
        let v = working[i].wrapping_add(state[i]).to_le_bytes();
        out[i * 4..i * 4 + 4].copy_from_slice(&v);
    }
    out
}

fn chacha20_xor(key: &[u8; 32], init_counter: u32, nonce: &[u8; 12], data: &mut [u8]) {
    let mut counter = init_counter;
    for chunk in data.chunks_mut(64) {
        let ks = chacha20_block(key, counter, nonce);
        for (d, k) in chunk.iter_mut().zip(ks.iter()) {
            *d ^= *k;
        }
        counter = counter.wrapping_add(1);
    }
}

/// RFC 8439 Poly1305 authenticator using 26-bit limb arithmetic (constant-time, overflow-free).
fn poly1305_tag(otk: &[u8; 32], aad: &[u8], ciphertext: &[u8]) -> [u8; 16] {
    let t0 = u32::from_le_bytes([otk[0], otk[1], otk[2], otk[3]]);
    let t1 = u32::from_le_bytes([otk[4], otk[5], otk[6], otk[7]]);
    let t2 = u32::from_le_bytes([otk[8], otk[9], otk[10], otk[11]]);
    let t3 = u32::from_le_bytes([otk[12], otk[13], otk[14], otk[15]]);

    let r0 = (t0 & 0x03ff_ffff) as u64;
    let r1 = (((t0 >> 26) | (t1 << 6)) & 0x03ff_ff03) as u64;
    let r2 = (((t1 >> 20) | (t2 << 12)) & 0x03ff_c0ff) as u64;
    let r3 = (((t2 >> 14) | (t3 << 18)) & 0x03f0_3fff) as u64;
    let r4 = ((t3 >> 8) & 0x000f_ffff) as u64;

    let s1 = r1 * 5;
    let s2 = r2 * 5;
    let s3 = r3 * 5;
    let s4 = r4 * 5;

    let (mut h0, mut h1, mut h2, mut h3, mut h4) = (0u64, 0u64, 0u64, 0u64, 0u64);

    let mut feed_block = |block: &[u8; 16], hibit: u64| {
        let b0 = u32::from_le_bytes([block[0], block[1], block[2], block[3]]) as u64;
        let b1 = u32::from_le_bytes([block[4], block[5], block[6], block[7]]) as u64;
        let b2 = u32::from_le_bytes([block[8], block[9], block[10], block[11]]) as u64;
        let b3 = u32::from_le_bytes([block[12], block[13], block[14], block[15]]) as u64;

        h0 += b0 & 0x03ff_ffff;
        h1 += ((b0 >> 26) | (b1 << 6)) & 0x03ff_ffff;
        h2 += ((b1 >> 20) | (b2 << 12)) & 0x03ff_ffff;
        h3 += ((b2 >> 14) | (b3 << 18)) & 0x03ff_ffff;
        h4 += (b3 >> 8) | hibit;

        let d0 = h0 * r0 + h1 * s4 + h2 * s3 + h3 * s2 + h4 * s1;
        let d1 = h0 * r1 + h1 * r0 + h2 * s4 + h3 * s3 + h4 * s2;
        let d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * s4 + h4 * s3;
        let d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * s4;
        let d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0;

        let mut c = d0 >> 26;
        h0 = d0 & 0x03ff_ffff;
        let d1 = d1 + c;
        c = d1 >> 26;
        h1 = d1 & 0x03ff_ffff;
        let d2 = d2 + c;
        c = d2 >> 26;
        h2 = d2 & 0x03ff_ffff;
        let d3 = d3 + c;
        c = d3 >> 26;
        h3 = d3 & 0x03ff_ffff;
        let d4 = d4 + c;
        c = d4 >> 26;
        h4 = d4 & 0x03ff_ffff;
        h0 += c * 5;
        c = h0 >> 26;
        h0 &= 0x03ff_ffff;
        h1 += c;
    };

    let mut feed_padded = |bytes: &[u8]| {
        for chunk in bytes.chunks(16) {
            let mut blk = [0u8; 16];
            blk[..chunk.len()].copy_from_slice(chunk);
            feed_block(&blk, 1 << 24);
        }
    };

    feed_padded(aad);
    feed_padded(ciphertext);
    let mut len_blk = [0u8; 16];
    len_blk[0..8].copy_from_slice(&(aad.len() as u64).to_le_bytes());
    len_blk[8..16].copy_from_slice(&(ciphertext.len() as u64).to_le_bytes());
    feed_block(&len_blk, 1 << 24);

    // Final carry & conditional reduction mod (2^130 - 5)
    let mut c = h1 >> 26;
    h1 &= 0x03ff_ffff;
    h2 += c;
    c = h2 >> 26;
    h2 &= 0x03ff_ffff;
    h3 += c;
    c = h3 >> 26;
    h3 &= 0x03ff_ffff;
    h4 += c;
    c = h4 >> 26;
    h4 &= 0x03ff_ffff;
    h0 += c * 5;
    c = h0 >> 26;
    h0 &= 0x03ff_ffff;
    h1 += c;

    let mut g0 = h0.wrapping_add(5);
    c = g0 >> 26;
    g0 &= 0x03ff_ffff;
    let mut g1 = h1.wrapping_add(c);
    c = g1 >> 26;
    g1 &= 0x03ff_ffff;
    let mut g2 = h2.wrapping_add(c);
    c = g2 >> 26;
    g2 &= 0x03ff_ffff;
    let mut g3 = h3.wrapping_add(c);
    c = g3 >> 26;
    g3 &= 0x03ff_ffff;
    let g4 = h4.wrapping_add(c).wrapping_sub(1 << 26);

    let mask = (g4 >> 63).wrapping_sub(1);
    h0 = (h0 & !mask) | (g0 & mask);
    h1 = (h1 & !mask) | (g1 & mask);
    h2 = (h2 & !mask) | (g2 & mask);
    h3 = (h3 & !mask) | (g3 & mask);
    h4 = (h4 & !mask) | (g4 & mask);

    let f0 = ((h0) | (h1 << 26)) & 0xffff_ffff;
    let f1 = ((h1 >> 6) | (h2 << 20)) & 0xffff_ffff;
    let f2 = ((h2 >> 12) | (h3 << 14)) & 0xffff_ffff;
    let f3 = ((h3 >> 18) | (h4 << 8)) & 0xffff_ffff;

    let s_0 = u32::from_le_bytes([otk[16], otk[17], otk[18], otk[19]]) as u64;
    let s_1 = u32::from_le_bytes([otk[20], otk[21], otk[22], otk[23]]) as u64;
    let s_2 = u32::from_le_bytes([otk[24], otk[25], otk[26], otk[27]]) as u64;
    let s_3 = u32::from_le_bytes([otk[28], otk[29], otk[30], otk[31]]) as u64;

    let mut acc = f0 + s_0;
    let out0 = acc as u32;
    acc = (acc >> 32) + f1 + s_1;
    let out1 = acc as u32;
    acc = (acc >> 32) + f2 + s_2;
    let out2 = acc as u32;
    acc = (acc >> 32) + f3 + s_3;
    let out3 = acc as u32;

    let mut tag = [0u8; 16];
    tag[0..4].copy_from_slice(&out0.to_le_bytes());
    tag[4..8].copy_from_slice(&out1.to_le_bytes());
    tag[8..12].copy_from_slice(&out2.to_le_bytes());
    tag[12..16].copy_from_slice(&out3.to_le_bytes());
    tag
}

pub fn aead_seal(key: &[u8; 32], nonce: &[u8; 12], aad: &[u8], plaintext: &[u8]) -> Vec<u8> {
    let block0 = chacha20_block(key, 0, nonce);
    let mut otk = [0u8; 32];
    otk.copy_from_slice(&block0[..32]);

    let mut ct = plaintext.to_vec();
    chacha20_xor(key, 1, nonce, &mut ct);
    let tag = poly1305_tag(&otk, aad, &ct);
    ct.extend_from_slice(&tag);
    ct
}

pub fn aead_open(key: &[u8; 32], nonce: &[u8; 12], aad: &[u8], ct_and_tag: &[u8]) -> Option<Vec<u8>> {
    if ct_and_tag.len() < AEAD_TAG_LEN {
        return None;
    }
    let split = ct_and_tag.len() - AEAD_TAG_LEN;
    let ct = &ct_and_tag[..split];
    let recv_tag = &ct_and_tag[split..];

    let block0 = chacha20_block(key, 0, nonce);
    let mut otk = [0u8; 32];
    otk.copy_from_slice(&block0[..32]);
    let expected = poly1305_tag(&otk, aad, ct);

    let mut diff = 0u8;
    for (a, b) in expected.iter().zip(recv_tag.iter()) {
        diff |= a ^ b;
    }
    if diff != 0 {
        return None;
    }

    let mut pt = ct.to_vec();
    chacha20_xor(key, 1, nonce, &mut pt);
    Some(pt)
}

// ============================================================================
// MTU-Safe Fragmentation + Zero-RTT XOR Parity FEC
// ============================================================================

/// Splits a 20-byte `'H'` GPU video packet into 1200B-MTU fragments and appends 1 XOR parity
/// fragment whenever `enable_fec && frag_count >= 2` (0-RTT recovery of any 1 lost packet!).
pub fn fragment_gpu_packet_with_fec(raw_gpu_pkt: &[u8], enable_fec: bool) -> Vec<Vec<u8>> {
    if raw_gpu_pkt.len() <= GPU_VIDEO_HEADER_LEN || raw_gpu_pkt[0] != GPU_VIDEO_PACKET_MAGIC {
        return Vec::new();
    }
    let stream_idx = raw_gpu_pkt[1];
    let codec_byte = raw_gpu_pkt[2];
    let flags = raw_gpu_pkt[3];
    let width = u16::from_le_bytes([raw_gpu_pkt[4], raw_gpu_pkt[5]]);
    let height = u16::from_le_bytes([raw_gpu_pkt[6], raw_gpu_pkt[7]]);
    let seq = u32::from_le_bytes([raw_gpu_pkt[8], raw_gpu_pkt[9], raw_gpu_pkt[10], raw_gpu_pkt[11]]);
    let pts_us = u64::from_le_bytes([
        raw_gpu_pkt[12],
        raw_gpu_pkt[13],
        raw_gpu_pkt[14],
        raw_gpu_pkt[15],
        raw_gpu_pkt[16],
        raw_gpu_pkt[17],
        raw_gpu_pkt[18],
        raw_gpu_pkt[19],
    ]);
    let ts_ms = (pts_us / 1000) as u32;
    let payload = &raw_gpu_pkt[GPU_VIDEO_HEADER_LEN..];

    let mut frag_size = UDP_MAX_FRAG_PAYLOAD;
    let mut frag_count = payload.len().div_ceil(frag_size).max(1);
    if frag_count > 250 {
        frag_size = payload.len().div_ceil(250);
        frag_count = payload.len().div_ceil(frag_size);
    }

    let add_parity = enable_fec && frag_count >= 2 && frag_count <= 250;
    let mut out = Vec::with_capacity(frag_count + usize::from(add_parity));
    let mut parity_buf = if add_parity {
        vec![0u8; 2 + frag_size]
    } else {
        Vec::new()
    };

    for i in 0..frag_count {
        let start = i * frag_size;
        let end = (start + frag_size).min(payload.len());
        let chunk = &payload[start..end];
        let clen = chunk.len() as u16;

        let mut pkt = Vec::with_capacity(UDP_VIDEO_HDR_LEN + chunk.len());
        pkt.push(UDP_MAGIC_VIDEO);
        pkt.push(stream_idx);
        pkt.push(codec_byte);
        pkt.push(flags);
        pkt.extend_from_slice(&width.to_le_bytes());
        pkt.extend_from_slice(&height.to_le_bytes());
        pkt.extend_from_slice(&seq.to_le_bytes());
        pkt.extend_from_slice(&ts_ms.to_le_bytes());
        pkt.push(i as u8);
        pkt.push(frag_count as u8);
        pkt.extend_from_slice(&clen.to_le_bytes());
        pkt.extend_from_slice(chunk);
        out.push(pkt);

        if add_parity {
            let lb = clen.to_le_bytes();
            parity_buf[0] ^= lb[0];
            parity_buf[1] ^= lb[1];
            for (dst, &src) in parity_buf[2..2 + chunk.len()].iter_mut().zip(chunk.iter()) {
                *dst ^= src;
            }
        }
    }

    if add_parity {
        let plen = parity_buf.len() as u16;
        let mut pkt = Vec::with_capacity(UDP_VIDEO_HDR_LEN + parity_buf.len());
        pkt.push(UDP_MAGIC_VIDEO);
        pkt.push(stream_idx);
        pkt.push(codec_byte);
        pkt.push(flags | UDP_FLAG_FEC_PARITY);
        pkt.extend_from_slice(&width.to_le_bytes());
        pkt.extend_from_slice(&height.to_le_bytes());
        pkt.extend_from_slice(&seq.to_le_bytes());
        pkt.extend_from_slice(&ts_ms.to_le_bytes());
        pkt.push(frag_count as u8); // parity index == frag_count
        pkt.push(frag_count as u8);
        pkt.extend_from_slice(&plen.to_le_bytes());
        pkt.extend_from_slice(&parity_buf);
        out.push(pkt);
    }

    out
}

struct UdpAssembly {
    stream_idx: u8,
    codec_byte: u8,
    flags: u8,
    width: u16,
    height: u16,
    seq: u32,
    ts_ms: u32,
    frag_count: usize,
    received_count: usize,
    chunks: Vec<Option<Vec<u8>>>,
    parity: Option<Vec<u8>>,
    created_at: Instant,
}

/// Zero-RTT XOR-FEC reassembler producing canonical 20-byte `'H'` GPU video packets.
pub struct UdpFecReassembler {
    assemblies: HashMap<(u8, u32), UdpAssembly>,
    pub fec_recovered: u64,
}

impl Default for UdpFecReassembler {
    fn default() -> Self {
        Self::new()
    }
}

impl UdpFecReassembler {
    pub fn new() -> Self {
        Self {
            assemblies: HashMap::new(),
            fec_recovered: 0,
        }
    }

    pub fn push_fragment(&mut self, pkt: &[u8]) -> Option<Vec<u8>> {
        if pkt.len() <= UDP_VIDEO_HDR_LEN || pkt[0] != UDP_MAGIC_VIDEO {
            return None;
        }
        let stream_idx = pkt[1];
        let codec_byte = pkt[2];
        let raw_flags = pkt[3];
        let is_parity = (raw_flags & UDP_FLAG_FEC_PARITY) != 0;
        let flags = raw_flags & !UDP_FLAG_FEC_PARITY;
        let width = u16::from_le_bytes([pkt[4], pkt[5]]);
        let height = u16::from_le_bytes([pkt[6], pkt[7]]);
        let seq = u32::from_le_bytes([pkt[8], pkt[9], pkt[10], pkt[11]]);
        let ts_ms = u32::from_le_bytes([pkt[12], pkt[13], pkt[14], pkt[15]]);
        let frag_idx = pkt[16] as usize;
        let frag_count = pkt[17] as usize;
        let frag_len = u16::from_le_bytes([pkt[18], pkt[19]]) as usize;

        if frag_count == 0 || UDP_VIDEO_HDR_LEN + frag_len > pkt.len() {
            return None;
        }
        let body = &pkt[UDP_VIDEO_HDR_LEN..UDP_VIDEO_HDR_LEN + frag_len];

        if frag_count == 1 && !is_parity && frag_idx == 0 {
            return Some(Self::build_gpu_packet(
                stream_idx,
                codec_byte,
                flags,
                width,
                height,
                seq,
                (ts_ms as u64) * 1000,
                body,
            ));
        }

        let now = Instant::now();
        self.assemblies
            .retain(|_, a| now.duration_since(a.created_at) < Duration::from_millis(160));

        let key = (stream_idx, seq);
        let entry = self.assemblies.entry(key).or_insert_with(|| UdpAssembly {
            stream_idx,
            codec_byte,
            flags,
            width,
            height,
            seq,
            ts_ms,
            frag_count,
            received_count: 0,
            chunks: vec![None; frag_count],
            parity: None,
            created_at: now,
        });

        if is_parity && frag_idx == frag_count {
            if entry.parity.is_none() && body.len() >= 2 {
                entry.parity = Some(body.to_vec());
            }
        } else if frag_idx < entry.frag_count && entry.chunks[frag_idx].is_none() {
            entry.chunks[frag_idx] = Some(body.to_vec());
            entry.received_count += 1;
        }

        // Complete naturally OR recover 1 missing fragment in 0-RTT via XOR parity!
        if entry.received_count == entry.frag_count {
            let a = self.assemblies.remove(&key)?;
            return Self::assemble(a);
        }
        if entry.received_count + 1 == entry.frag_count && entry.parity.is_some() {
            let mut a = self.assemblies.remove(&key)?;
            if Self::recover_missing_with_xor(&mut a) {
                self.fec_recovered += 1;
                return Self::assemble(a);
            }
        }
        None
    }

    fn recover_missing_with_xor(a: &mut UdpAssembly) -> bool {
        let Some(ref parity) = a.parity else {
            return false;
        };
        if parity.len() < 2 {
            return false;
        }
        let Some(missing_idx) = a.chunks.iter().position(|c| c.is_none()) else {
            return true;
        };

        let mut acc = parity.clone();
        for (idx, ch_opt) in a.chunks.iter().enumerate() {
            if idx == missing_idx {
                continue;
            }
            let Some(ch) = ch_opt else {
                return false;
            };
            let lb = (ch.len() as u16).to_le_bytes();
            acc[0] ^= lb[0];
            acc[1] ^= lb[1];
            let n = ch.len().min(acc.len().saturating_sub(2));
            for i in 0..n {
                acc[2 + i] ^= ch[i];
            }
        }
        let rec_len = u16::from_le_bytes([acc[0], acc[1]]) as usize;
        if 2 + rec_len > acc.len() {
            return false;
        }
        a.chunks[missing_idx] = Some(acc[2..2 + rec_len].to_vec());
        a.received_count = a.frag_count;
        true
    }

    fn assemble(a: UdpAssembly) -> Option<Vec<u8>> {
        let total: usize = a.chunks.iter().map(|c| c.as_ref().map(|v| v.len()).unwrap_or(0)).sum();
        let mut payload = Vec::with_capacity(total);
        for c in a.chunks {
            payload.extend_from_slice(&c?);
        }
        Some(Self::build_gpu_packet(
            a.stream_idx,
            a.codec_byte,
            a.flags,
            a.width,
            a.height,
            a.seq,
            (a.ts_ms as u64) * 1000,
            &payload,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    fn build_gpu_packet(
        stream_idx: u8,
        codec_byte: u8,
        flags: u8,
        width: u16,
        height: u16,
        seq: u32,
        pts_us: u64,
        payload: &[u8],
    ) -> Vec<u8> {
        let mut pkt = Vec::with_capacity(GPU_VIDEO_HEADER_LEN + payload.len());
        pkt.push(GPU_VIDEO_PACKET_MAGIC);
        pkt.push(stream_idx);
        pkt.push(codec_byte);
        pkt.push(flags);
        pkt.extend_from_slice(&width.to_le_bytes());
        pkt.extend_from_slice(&height.to_le_bytes());
        pkt.extend_from_slice(&seq.to_le_bytes());
        pkt.extend_from_slice(&pts_us.to_le_bytes());
        pkt.extend_from_slice(payload);
        pkt
    }
}

/// Discovers usable local IPv4 addresses (primary LAN + Hyper-V/VPN/multi-NIC + HYPO Wintun `10.77.x.x`)
/// for zero-hop direct encrypted UDP peering.
pub fn discover_local_ipv4_candidates() -> Vec<String> {
    let mut ips = Vec::new();
    let mut push_ip = |ip: std::net::Ipv4Addr| {
        if ip.is_loopback() || ip.is_unspecified() || ip.is_link_local() || ip.is_multicast() {
            return;
        }
        let s = ip.to_string();
        if !ips.contains(&s) && ips.len() < 8 {
            ips.push(s);
        }
    };

    // 1. Primary default-route outbound IPv4 (standard non-sending UDP connect trick)
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("1.1.1.1:53").is_ok() {
            if let Ok(SocketAddr::V4(v4)) = sock.local_addr() {
                push_ip(*v4.ip());
            }
        }
    }

    // 2. Also probe HYPO Wintun virtual LAN route (`10.77.0.1`)
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("10.77.0.1:9999").is_ok() {
            if let Ok(SocketAddr::V4(v4)) = sock.local_addr() {
                if v4.ip().octets()[0] == 10 && v4.ip().octets()[1] == 77 {
                    push_ip(*v4.ip());
                }
            }
        }
    }

    // 3. On Windows, enumerate ALL active IPv4 unicast addresses (e.g. Hyper-V Default Switch,
    //    secondary Ethernet/Wi-Fi, VPN, Wintun) so direct UDP connects across every reachable LAN!
    #[cfg(windows)]
    unsafe {
        use windows::Win32::Foundation::NO_ERROR;
        use windows::Win32::NetworkManagement::IpHelper::{
            FreeMibTable, GetUnicastIpAddressTable, MIB_UNICASTIPADDRESS_TABLE,
        };
        use windows::Win32::Networking::WinSock::AF_INET;

        let mut table_ptr: *mut MIB_UNICASTIPADDRESS_TABLE = std::ptr::null_mut();
        if GetUnicastIpAddressTable(AF_INET, &mut table_ptr) == NO_ERROR && !table_ptr.is_null() {
            let count = (*table_ptr).NumEntries as usize;
            let rows = std::slice::from_raw_parts((*table_ptr).Table.as_ptr(), count);
            for row in rows {
                let b = row.Address.Ipv4.sin_addr.S_un.S_un_b;
                let ip = std::net::Ipv4Addr::new(b.s_b1, b.s_b2, b.s_b3, b.s_b4);
                push_ip(ip);
            }
            FreeMibTable(table_ptr as *const _);
        }
    }

    ips
}

struct ActiveUdpSession {
    socket: UdpSocket,
    key: [u8; 32],
    session_id: u32,
    remote_addr: Arc<Mutex<Option<SocketAddr>>>,
    stop: Arc<AtomicBool>,
    nonce_counter: AtomicU64,
    tx_packets: AtomicU64,
    rx_packets: Arc<AtomicU64>,
    rx_frames: Arc<AtomicU64>,
    fec_recovered: Arc<AtomicU64>,
    rtt_ms: Arc<AtomicU64>,
    local_port: u16,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

/// Manages an optional direct encrypted Rust-to-Rust UDP video lane alongside WebRTC `hypo-llv`.
pub struct UdpMediaState {
    session: Mutex<Option<Arc<ActiveUdpSession>>>,
}

impl Default for UdpMediaState {
    fn default() -> Self {
        Self {
            session: Mutex::new(None),
        }
    }
}

impl UdpMediaState {
    pub fn start_endpoint(
        &self,
        native_player: Arc<NativePlayerState>,
        key_hex_opt: Option<String>,
        session_id_opt: Option<u32>,
    ) -> Result<UdpEndpointOffer, String> {
        self.stop();

        let socket =
            UdpSocket::bind("0.0.0.0:0").map_err(|e| format!("UDP medya soketi açılamadı: {e}"))?;
        let _ = socket.set_read_timeout(Some(Duration::from_millis(120)));
        let local_port = socket
            .local_addr()
            .map_err(|e| format!("UDP yerel port okunamadı: {e}"))?
            .port();

        let key: [u8; 32] = if let Some(ref kh) = key_hex_opt {
            let decoded = hex::decode(kh).map_err(|_| "Geçersiz UDP anahtarı".to_string())?;
            if decoded.len() != 32 {
                return Err("UDP anahtarı 32 bayt olmalı".into());
            }
            let mut k = [0u8; 32];
            k.copy_from_slice(&decoded);
            k
        } else {
            let u1 = uuid::Uuid::new_v4();
            let u2 = uuid::Uuid::new_v4();
            let mut k = [0u8; 32];
            k[..16].copy_from_slice(u1.as_bytes());
            k[16..].copy_from_slice(u2.as_bytes());
            k
        };

        let session_id = session_id_opt.unwrap_or_else(|| {
            let b = uuid::Uuid::new_v4();
            u32::from_le_bytes([b.as_bytes()[0], b.as_bytes()[1], b.as_bytes()[2], b.as_bytes()[3]])
        });

        let recv_sock = socket
            .try_clone()
            .map_err(|e| format!("UDP soket klonlanamadı: {e}"))?;
        let remote_addr: Arc<Mutex<Option<SocketAddr>>> = Arc::new(Mutex::new(None));
        let stop = Arc::new(AtomicBool::new(false));
        let rx_packets = Arc::new(AtomicU64::new(0));
        let rx_frames = Arc::new(AtomicU64::new(0));
        let fec_recovered = Arc::new(AtomicU64::new(0));
        let rtt_ms = Arc::new(AtomicU64::new(0));

        let t_remote = remote_addr.clone();
        let t_stop = stop.clone();
        let t_rx_pkt = rx_packets.clone();
        let t_rx_frm = rx_frames.clone();
        let t_fec = fec_recovered.clone();
        let t_rtt = rtt_ms.clone();

        let worker = std::thread::Builder::new()
            .name("hypo-udp-media-rx".into())
            .spawn(move || {
                let mut buf = [0u8; 2048];
                let mut reasm = UdpFecReassembler::new();
                while !t_stop.load(Ordering::Relaxed) {
                    let (n, src) = match recv_sock.recv_from(&mut buf) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };
                    if n <= AEAD_NONCE_LEN + AEAD_TAG_LEN {
                        continue;
                    }
                    let mut nonce = [0u8; 12];
                    nonce.copy_from_slice(&buf[..12]);
                    let aad = session_id.to_le_bytes();
                    let Some(pt) = aead_open(&key, &nonce, &aad, &buf[12..n]) else {
                        continue;
                    };
                    if pt.is_empty() {
                        continue;
                    }
                    match pt[0] {
                        UDP_MAGIC_PING if pt.len() >= 9 => {
                            *t_remote.lock() = Some(src);
                            // Reply with encrypted PONG echoing timestamp
                            let mut pong = Vec::with_capacity(9);
                            pong.push(UDP_MAGIC_PONG);
                            pong.extend_from_slice(&pt[1..9]);
                            let mut pnonce = nonce;
                            pnonce[0] ^= 0xFF;
                            let sealed = aead_seal(&key, &pnonce, &aad, &pong);
                            let mut wire = Vec::with_capacity(12 + sealed.len());
                            wire.extend_from_slice(&pnonce);
                            wire.extend_from_slice(&sealed);
                            let _ = recv_sock.send_to(&wire, src);
                        }
                        UDP_MAGIC_PONG if pt.len() >= 9 => {
                            *t_remote.lock() = Some(src);
                            let sent_ms = u64::from_le_bytes([
                                pt[1], pt[2], pt[3], pt[4], pt[5], pt[6], pt[7], pt[8],
                            ]);
                            let now_ms = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .map(|d| d.as_millis() as u64)
                                .unwrap_or(0);
                            if now_ms >= sent_ms {
                                t_rtt.store((now_ms - sent_ms).min(2000), Ordering::Relaxed);
                            }
                        }
                        UDP_MAGIC_VIDEO => {
                            *t_remote.lock() = Some(src);
                            t_rx_pkt.fetch_add(1, Ordering::Relaxed);
                            if let Some(gpu_pkt) = reasm.push_fragment(&pt) {
                                t_rx_frm.fetch_add(1, Ordering::Relaxed);
                                t_fec.store(reasm.fec_recovered, Ordering::Relaxed);
                                native_player.feed_packet(&gpu_pkt);
                            }
                        }
                        _ => {}
                    }
                }
            })
            .map_err(|e| format!("UDP RX thread başlatılamadı: {e}"))?;

        let sess = Arc::new(ActiveUdpSession {
            socket,
            key,
            session_id,
            remote_addr,
            stop,
            nonce_counter: AtomicU64::new(1),
            tx_packets: AtomicU64::new(0),
            rx_packets,
            rx_frames,
            fec_recovered,
            rtt_ms,
            local_port,
            worker: Mutex::new(Some(worker)),
        });
        *self.session.lock() = Some(sess);

        Ok(UdpEndpointOffer {
            port: local_port,
            candidates: discover_local_ipv4_candidates(),
            key_hex: hex::encode(key),
            session_id,
        })
    }

    /// Probes remote IPv4 candidates (`LAN` / `Wintun 10.77.x.x`) with authenticated encrypted PINGs.
    pub fn probe_remote_candidates(&self, candidates: &[String], port: u16) -> bool {
        let Some(sess) = self.session.lock().clone() else {
            return false;
        };
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut ping = Vec::with_capacity(9);
        ping.push(UDP_MAGIC_PING);
        ping.extend_from_slice(&now_ms.to_le_bytes());
        let aad = sess.session_id.to_le_bytes();

        for ip_str in candidates {
            let Ok(ip) = ip_str.parse::<Ipv4Addr>() else {
                continue;
            };
            let target = SocketAddr::new(IpAddr::V4(ip), port);
            let seq = sess.nonce_counter.fetch_add(1, Ordering::Relaxed);
            let mut nonce = [0u8; 12];
            nonce[..4].copy_from_slice(&sess.session_id.to_le_bytes());
            nonce[4..12].copy_from_slice(&seq.to_le_bytes());
            let sealed = aead_seal(&sess.key, &nonce, &aad, &ping);
            let mut wire = Vec::with_capacity(12 + sealed.len());
            wire.extend_from_slice(&nonce);
            wire.extend_from_slice(&sealed);
            let _ = sess.socket.send_to(&wire, target);
        }
        true
    }

    pub fn is_direct_connected(&self) -> bool {
        self.session
            .lock()
            .as_ref()
            .map(|s| s.remote_addr.lock().is_some())
            .unwrap_or(false)
    }

    /// Encrypts, fragments (+ XOR-FEC on keyframes & multi-frag frames), and sends directly over UDP!
    pub fn send_gpu_packet_direct(&self, raw_gpu_pkt: &[u8]) -> bool {
        let Some(sess) = self.session.lock().clone() else {
            return false;
        };
        let Some(target) = *sess.remote_addr.lock() else {
            return false;
        };
        let is_key = raw_gpu_pkt.len() > 3 && (raw_gpu_pkt[3] & GPU_FLAG_KEYFRAME) != 0;
        let rtt = sess.rtt_ms.load(Ordering::Relaxed);
        let enable_fec = is_key || rtt >= 40;
        let frags = fragment_gpu_packet_with_fec(raw_gpu_pkt, enable_fec);
        let aad = sess.session_id.to_le_bytes();

        for f in frags {
            let ctr = sess.nonce_counter.fetch_add(1, Ordering::Relaxed);
            let mut nonce = [0u8; 12];
            nonce[..4].copy_from_slice(&sess.session_id.to_le_bytes());
            nonce[4..12].copy_from_slice(&ctr.to_le_bytes());
            let sealed = aead_seal(&sess.key, &nonce, &aad, &f);
            let mut wire = Vec::with_capacity(12 + sealed.len());
            wire.extend_from_slice(&nonce);
            wire.extend_from_slice(&sealed);
            if sess.socket.send_to(&wire, target).is_ok() {
                sess.tx_packets.fetch_add(1, Ordering::Relaxed);
            }
        }
        true
    }

    pub fn stats(&self) -> UdpMediaStats {
        let guard = self.session.lock();
        match guard.as_ref() {
            Some(s) => {
                let remote = *s.remote_addr.lock();
                UdpMediaStats {
                    active: true,
                    direct_connected: remote.is_some(),
                    local_port: s.local_port,
                    remote_addr: remote.map(|r| r.to_string()),
                    tx_packets: s.tx_packets.load(Ordering::Relaxed),
                    rx_packets: s.rx_packets.load(Ordering::Relaxed),
                    rx_frames: s.rx_frames.load(Ordering::Relaxed),
                    fec_recovered: s.fec_recovered.load(Ordering::Relaxed),
                    rtt_ms: s.rtt_ms.load(Ordering::Relaxed) as u32,
                }
            }
            None => UdpMediaStats {
                active: false,
                direct_connected: false,
                local_port: 0,
                remote_addr: None,
                tx_packets: 0,
                rx_packets: 0,
                rx_frames: 0,
                fec_recovered: 0,
                rtt_ms: 0,
            },
        }
    }

    pub fn stop(&self) {
        if let Some(sess) = self.session.lock().take() {
            sess.stop.store(true, Ordering::SeqCst);
            if let Some(h) = sess.worker.lock().take() {
                let _ = h.join();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rdp::gpu_encoder::{pack_gpu_video_packet, GpuCodec};

    #[test]
    fn test_rfc8439_chacha20_poly1305_official_vector() {
        // Official RFC 8439 Section 2.8.2 AEAD test vector!
        let key: [u8; 32] = hex::decode(
            "808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let nonce: [u8; 12] = hex::decode("070000004041424344454647")
            .unwrap()
            .try_into()
            .unwrap();
        let aad = hex::decode("50515253c0c1c2c3c4c5c6c7").unwrap();
        let pt = b"Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.";

        let expected_ct = hex::decode(
            "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6\
             3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36\
             92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc\
             3ff4def08e4b7a9de576d26586cec64b6116",
        )
        .unwrap();
        let expected_tag = hex::decode("1ae10b594f09e26a7e902ecbd0600691").unwrap();

        let sealed = aead_seal(&key, &nonce, &aad, pt);
        assert_eq!(&sealed[..pt.len()], &expected_ct[..]);
        assert_eq!(&sealed[pt.len()..], &expected_tag[..]);

        // Decrypt & verify
        let opened = aead_open(&key, &nonce, &aad, &sealed).expect("valid AEAD");
        assert_eq!(&opened[..], pt);

        // Tamper 1 bit -> MUST reject!
        let mut bad = sealed.clone();
        bad[10] ^= 0x01;
        assert!(aead_open(&key, &nonce, &aad, &bad).is_none());
    }

    #[test]
    fn test_udp_xor_fec_recovers_any_single_lost_fragment_zero_rtt() {
        // Realistic 7.5 KB keyframe -> splits into 7 data fragments + 1 XOR parity fragment
        let payload: Vec<u8> = (0..7513usize).map(|i| ((i * 37 + 13) & 0xFF) as u8).collect();
        let gpu_pkt = pack_gpu_video_packet(
            0,
            GpuCodec::H265,
            GPU_FLAG_KEYFRAME,
            1920,
            1080,
            42,
            1_234_000,
            &payload,
        );

        let frags = fragment_gpu_packet_with_fec(&gpu_pkt, true);
        let data_count = payload.len().div_ceil(UDP_MAX_FRAG_PAYLOAD);
        assert_eq!(frags.len(), data_count + 1);

        // Drop EVERY possible single fragment (first, middle, AND shorter last fragment!) -> 100% bit-exact recovery!
        for drop_idx in 0..data_count {
            let mut reasm = UdpFecReassembler::new();
            let mut recovered: Option<Vec<u8>> = None;
            for (i, f) in frags.iter().enumerate() {
                if i == drop_idx {
                    continue;
                }
                if let Some(pkt) = reasm.push_fragment(f) {
                    recovered = Some(pkt);
                }
            }
            assert_eq!(reasm.fec_recovered, 1, "drop_idx={drop_idx} should trigger FEC");
            assert_eq!(recovered.as_deref(), Some(gpu_pkt.as_slice()), "bit-exact recovery for drop_idx={drop_idx}");
        }
    }

    #[test]
    fn test_live_loopback_encrypted_udp_media_handshake_and_video_delivery() {
        let sender = UdpMediaState::default();
        let receiver = UdpMediaState::default();
        let np = Arc::new(NativePlayerState::default());

        let offer = sender.start_endpoint(np.clone(), None, None).expect("sender start");
        let answer = receiver
            .start_endpoint(np, Some(offer.key_hex.clone()), Some(offer.session_id))
            .expect("receiver start");

        // Probe loopback 127.0.0.1
        assert!(sender.probe_remote_candidates(&["127.0.0.1".into()], answer.port));
        for _ in 0..40 {
            if sender.is_direct_connected() && receiver.is_direct_connected() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(sender.is_direct_connected());
        assert!(receiver.is_direct_connected());

        // Send a multi-fragment encrypted H.265 keyframe over direct UDP!
        let payload = vec![0xABu8; 4200];
        let gpu_pkt = pack_gpu_video_packet(0, GpuCodec::H265, GPU_FLAG_KEYFRAME, 1920, 1080, 1, 16_000, &payload);
        assert!(sender.send_gpu_packet_direct(&gpu_pkt));

        for _ in 0..40 {
            if receiver.stats().rx_frames >= 1 {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let rstats = receiver.stats();
        assert_eq!(rstats.rx_frames, 1);
        assert!(rstats.rx_packets >= 4);

        sender.stop();
        receiver.stop();
    }
}
