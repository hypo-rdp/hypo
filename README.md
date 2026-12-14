# HYPO

**Serverless P2P Remote Desktop (RDP), Ultra-Low-Latency GPU Screen Sharing, Studio Voice Chat, Encrypted Virtual LAN & File Sharing — for Windows Desktop and Web/Mobile Browsers.**

[![Live Web App](https://img.shields.io/badge/Web%20App-hypo--rdp.github.io%2Fhypo-22d3ee?style=for-the-badge&logo=googlechrome&logoColor=white)](https://hypo-rdp.github.io/hypo/)
[![Windows Download](https://img.shields.io/badge/Windows%20Installer-v1.0.0-8b5cf6?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/hypo-rdp/hypo/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981?style=for-the-badge)](./LICENSE)

---

## Quick Access

- **Use directly in any Desktop or Mobile Browser (no install):** [https://hypo-rdp.github.io/hypo/](https://hypo-rdp.github.io/hypo/)
- **Download Windows Desktop App (Host RDP, GPU NVENC, Virtual LAN):** [Latest Release (`HYPO_1.0.0_x64-setup.exe`)](https://github.com/hypo-rdp/hypo/releases/latest)

---

## Key Features

### Ultra-Low-Latency GPU Screen Sharing & Crisp Text Engine
- **Zero-JPEG Direct GPU Pipeline (Windows Host):** Captures monitors via DXGI Desktop Duplication / Windows Graphics Capture (WGC) directly in VRAM, converts BGRA→NV12 on GPU via D3D11 VideoProcessor, and encodes with hardware **MediaFoundation H.265 (HEVC) / H.264 (NVIDIA NVENC, AMD VCN, Intel QSV)**.
- **Traffic-Aware Crisp Text Sharpening:** Monitors real-time wire bandwidth and automatically lowers compression (`MinQP 6/8` with 4-pass progressive ClearType text refinement) whenever the desktop is idle or low-traffic — turning static documents, code editors, and terminals razor-sharp while snapping back to `1.0×` budget in `0 ms` the moment fast motion or gaming begins.
- **Client-Controlled Quality & Codec Switching:** Viewers can switch live between **Office / Text (Native 1440p15)**, **Smooth (1080p60)**, **Best Quality (4–5 Mbps)**, **Gaming Mode (8–12 Mbps locked 60 FPS)**, **Ultra (1440p60)**, and **Data Saver (720p)** as well as H.265 / H.264 / VP9 / AV1.
- **Zero-Waste Multi-Monitor Gating:** When a viewer selects a single monitor (`Screen 1` / `Screen 2`), the Host completely pauses capture and NVENC encoding on unselected monitors (`0% GPU`, `0 B/s` network) and allocates 100% of bandwidth to the active screen.
- **Zero-RTT Balanced XOR-FEC & HoL-Free Transport:** Custom unordered `hypo-llv` WebRTC DataChannel with adaptive XOR-FEC packet recovery and GPU WebCodecs + WebGL2 playback.

### Remote Desktop (RDP) — Desktop & Mobile Touch
- **Full Desktop Control:** Multi-monitor coordinate mapping, single-cursor mode (`cursor-none` over remote stage), isolated ordered `hypo-rdp` input channel, stuck-button/modifier self-healing, automatic bidirectional clipboard sync, and drag-and-drop file delivery straight to the Host desktop.
- **Seamless Admin Relaunch Auto-Resume:** Live Windows UIPI detection warns if an Administrator window is blocking clicks. Clicking **Restart as Admin** on Host persists a one-time atomic resume ticket, relaunches elevated, auto-rejoins the room, auto-authenticates past the waiting room, and resumes screen sharing + full Admin RDP automatically.
- **Hardware Emergency Kill-Switch:** Host can instantly cut remote control at any time with `Ctrl + Alt + Esc` (hooked via Win32 RawInput).
- **Mobile Touch Zoom-Pan-Center-Cursor UX (Chrome Remote Desktop–style):**
  - Minimalist distraction-free mobile viewport keeping >90% of the screen for the remote PC.
  - **Pinch-to-Zoom (`1.0× – 4.5×`)** or 1-hand `+ / -` buttons lock a precision crosshair reticle to the exact dead center of your phone screen — drag to pan any corner (including Start Menu and window Close buttons) under the center cursor, and **tap anywhere to click**.
  - **1-finger drag at `1×`** works as a smooth virtual trackpad; **2-finger tap** right-clicks; **2-finger swipe** scrolls; **long-press or Drag button** drags windows/text; **Keys button** opens your mobile keyboard with full Unicode/Turkish clipboard-paste support.

### Security & Unattended Access
- **100% Serverless Direct P2P:** Zero central media servers. Uses decentralized signaling (**Nostr**, **MQTT**, **BitTorrent**) with automatic failover and direct STUN P2P WebRTC (DTLS-SRTP encrypted end-to-end; optional user-configured TURN).
- **Zero-Knowledge Room Auth & Waiting Room:** Room passwords are never exposed to signaling relays — peers prove knowledge via HMAC-SHA256 challenge-response over WebRTC and must be approved by an admitted room member.
- **Google Authenticator (RFC 6238 TOTP) Unattended Access:** DPAPI-encrypted secret on Host allows authorized remote entry, screen share, and RDP using a 6-digit 2FA code with brute-force lockout protection.
- **Auto-Start, Auto-Join & Auto-Port Share:** Optional Windows startup launch, automatic reconnection to the last room, and automatic re-sharing of saved local ports (e.g., SSH `:22`).

### Virtual LAN (Wintun) & TCP Port Tunneling
- **Real Virtual Ethernet Adapter (`10.77.0.0/16`):** Creates a native Windows L3 Wintun adapter with automatic firewall rules for direct LAN gaming, ping, and service access over P2P.
- **Ordered TCP Port Forwarding:** Expose any local port (SSH, HTTP, Dev server, Minecraft, CS2, RDP) to peers in one click with guaranteed in-order chunk delivery (`127.0.0.1:<local> → remote:<port>`).

### Studio Voice Chat, Collaborative Whiteboard & Encrypted Chat
- **AI Noise Suppression & DSP:** Built-in **RNNoise AI**, **GTCRN Deep Learning**, and **SpeexDSP** denoisers, noise gate, high-pass filter, presence boost, limiter/compressor, per-peer stereo panning, Push-to-Talk, Clutch mode, and WASAPI system/per-window audio sharing.
- **Live Collaborative Whiteboard:** Synced `1000×1000` canvas with pen, highlighter, shapes, text, image drop/paste, undo, PNG export, and local IndexedDB history.
- **Rich P2P Chat & File Transfer:** Chunked SHA-256 verified P2P file transfers, voice notes, screenshots, screen video recording, emoji picker, and YouTube link cards.
- **Bilingual UI & Themes:** English default with instant **Turkish (`Türkçe`)** switching in Settings, 5 neon accent themes, font scaling, and customizable sidebar.

---

## Desktop App vs. Web Browser

| Feature | Windows Desktop (`.exe`) | Web / Mobile Browser (`github.io`) |
| :--- | :---: | :---: |
| Watch 60 FPS GPU Streams (WebCodecs / WebGL2) | Yes | Yes |
| Remote Desktop (RDP) Control (Mouse, Keyboard, Mobile Zoom-Pan) | Yes | Yes |
| P2P Voice Chat (AI Denoise), Chat, File Transfer, Whiteboard | Yes | Yes |
| 2FA Unattended Remote Login | Yes | Yes |
| **Host** Screen Share (DXGI / WGC / NVENC / WASAPI Audio) | Yes | — |
| **Host** Remote Desktop (`SendInput`, Admin Elevation, `Ctrl+Alt+Esc`) | Yes | — |
| Virtual Ethernet LAN (Wintun) & Local TCP Port Forwarding | Yes | — |

---

## Development & Building from Source

### Prerequisites
- Node.js 20+
- Rust toolchain (`rustup`, stable MSVC target on Windows)
- Windows 10/11 WebView2 Runtime (for desktop build)

### Commands
```bash
# Install dependencies
npm install

# Run frontend dev server (Web)
npm run dev

# Run TypeScript check + production static web build (outputs to dist/)
npm run build

# Run frontend Vitest test suite
npm test

# Run Rust backend & live hardware tests
cd src-tauri && cargo test --release

# Build Windows desktop executable & NSIS installer
npm run tauri build
```

---

## License

Released under the [MIT License](./LICENSE). Bundled WireGuard Wintun (`wintun.dll`) is licensed under GPLv2.
