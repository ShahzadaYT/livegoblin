<div align="center">

![LiveGoblin](assets/banner.svg)

<p>
  <img src="https://img.shields.io/badge/License-MIT-2dd4bf?style=flat-square" alt="MIT License" />
  <img src="https://img.shields.io/badge/RAM-~71%20MB-22d3ee?style=flat-square" alt="71 MB RAM" />
  <img src="https://img.shields.io/badge/AI%20VRAM-0%20GB-2dd4bf?style=flat-square" alt="0 GB VRAM" />
  <img src="https://img.shields.io/badge/Price-%240%2Fmo-22d3ee?style=flat-square" alt="$0/month" />
  <img src="https://img.shields.io/badge/Watermarks-None-334155?style=flat-square" alt="Zero Watermark" />
</p>

<p>
  <a href="#screenshots">Screenshots</a> ·
  <a href="#why-livegoblin">Why LiveGoblin</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#core-features">Core Features</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#security">Security</a>
</p>

</div>

**LiveGoblin** is a compact, **$0/month**, gaming-safe broadcast studio with the OBS engine and FFmpeg built in: one installer, one app, nothing else to set up. Stream to Twitch, YouTube, Kick, Facebook, and TikTok with **zero watermarks**, **zero paid relays**, and **built-in AI co-hosts (`Nova` & `Rift`)** that listen to your mic on CPU so your chat never looks empty.

---

## Screenshots

| Broadcast Studio (Dual Output 16:9 + 9:16) | Live Transparent Overlay (`Glass` Theme) |
|---|---|
| ![LiveGoblin Studio](assets/studio-preview.png) | ![LiveGoblin Overlay](assets/overlay-preview.png) |

---

## Why LiveGoblin?

| Feature | **LiveGoblin** | Streamlabs Desktop | Restream (Free) | TikTok LIVE Studio |
|---|---|---|---|---|
| **Disk / App Footprint** | about 334 MB installer with the OBS engine and FFmpeg inside | 988.6 MB | Web | 1,735.9 MB |
| **Multi-Platform Streaming** | **$0** (Built-in NVENC/FFmpeg fan-out) | Paywalled (Ultra) | Capped at 2 + watermark | TikTok only |
| **Max Resolution** | **4K / 1440p / 1080p60** | 1080p60+ | 720p (Free) | 1080p |
| **Dual Output (16:9 + 9:16)** | Preview and layouts only; the 16:9 scene is what is streamed | Yes | Yes | Yes |
| **AI Co-Hosts (`0 GB VRAM`)** | **Built-in (`Nova` & `Rift`)** | Paid / Heavy | No | No |
| **Watermarks** | **None** | None | `RESTREAM` logo | None |

---

## Architecture

LiveGoblin runs as a single local workstation (`127.0.0.1:8787`) with two pro streaming engines:
1. **Path A — Built-In Standalone Engine (DXGI GPU `ddagrab` + NVENC, No OBS Required):** Zero-copy Windows Desktop Duplication straight to hardware `h264_nvenc` + live DirectShow audio + multi-RTMP `-f tee` fan-out.
2. **Path B — Built-In OBS Engine (default: scenes, camera, overlays):** a private OBS Studio 33.0.3 ships inside LiveGoblin and runs hidden in the background. It has its own port and a random password, and it never touches an OBS you installed yourself. Your scenes and settings live in your user folder.

```mermaid
flowchart LR
  Mic["Your Mic (CPU faster-whisper, 0 GB VRAM)"] --> Dir["AI Crew Director (Nova & Rift)"]
  SSN["Social Stream Ninja (Twitch / YT / TikTok / FB)"] --> Dir
  Dir --> UI["LiveGoblin Studio (127.0.0.1:8787)"]
  Dir --> OV["16:9 & 9:16 Broadcast Overlays"]
  UI -->|"Standalone Mode (No OBS)"| FF["Built-In NVENC + Multi-RTMP Tee"]
  UI -->|"Default"| OBS["Built-in OBS engine (WebSocket v5)"]
  FF --> Dest["Twitch · YouTube · Kick · Facebook"]
  OBS --> Dest
  OBS -->|"Virtual Cam"| TT["TikTok LIVE Studio"]
```

---

## Core Features

- **Zero-Reencode Multistreaming ($0/mo):** Stream to Twitch, YouTube, Kick, Facebook, and Custom RTMP from one dashboard—either standalone (no OBS needed) or via OBS + `ffmpeg -c copy -f tee`.
- **9:16 Preview & Studio Mode:** Side-by-side horizontal & vertical previews with mobile-safe 9:16 overlay zones (`Compact`, `Split`, `Full`).
- **Video & Monitor Scaling:** Auto-detects your primary monitor (`4K` / `1440p` / `1080p`) and configures Base Canvas → Output Scaled resolution + FPS with recommended bitrates.
- **Broadcast Overlay Designer:** 4 live themes (`Glass`, `Neon`, `Minimal`, `Broadcast`), custom accent color, font size, opacity, **Live Goal**, **1-vs-2 Chat Poll** (auto-tallies viewer `1`/`2` messages), and **Click-to-Pin** featured cards.
- **CPU-Only AI Crew (`Nova` & `Rift`):** Uses `faster-whisper` on CPU (`BELOW_NORMAL` priority, `cpu_threads=2`, **0 GB VRAM**) with a **Human-First Rule**—only chimes in when chat is quiet, and steps back the instant a real viewer types.
- **Game Mode:** 1-click switch that slows preview polling and disables GPU `backdrop-filter` blur on overlays for zero FPS loss.

---

## Quick Start

1. **Single Windows Installer EXE (Zero Prerequisites):**
   Run **`LiveGoblin-Setup-0.3.0.exe`** (built via `npm run build:exe`). The OBS engine and FFmpeg are inside, so there is nothing to download on first launch. The AI mic listener is optional and needs Python.
2. **Or Run From Source (1-Click Dev/Portable Setup):**
   Double-click **`Install-LiveGoblin.cmd`** (installs Node dependencies, downloads & pre-configures the **Built-In Embedded OBS Engine** into `runtime/obs/`, sets up the CPU AI Mic Engine `faster-whisper` + `sounddevice`, creates a Desktop shortcut, and launches LiveGoblin).
   Or manually:
   ```powershell
   git clone https://github.com/ShahzadaYT/livegoblin.git
   cd livegoblin
   npm install
   node setup-runtime.mjs
   npm start
   ```
   *(You can also install/check the AI Mic Engine anytime inside **Settings → Audio & Mic → Install AI Mic Engine**.)*
3. **Connect Live Chat & Go Live (All-In-One):**
   - LiveGoblin boots the embedded OBS engine automatically in the background—no separate OBS install or manual WebSocket setup required.
   - Open **Multistream**, enter your Twitch channel under **Live Chat Connections** and click **Connect Live Chat** (zero OAuth/extensions needed).
   - Add your Twitch / YouTube / Kick stream keys and click **Go Live to All Enabled** (or **Go Live** in Studio).
---

## Security

- **Localhost-only:** HTTP/WebSocket server binds strictly to `127.0.0.1`.
- **Website Guard:** Requests and live connections from other websites or host names are rejected (`403` / `401`).
- **RTMP Validation & Secret Redaction:** Rejects invalid RTMP URLs/delimiters (`400`) and automatically redacts stream keys, OBS passwords, and API keys from error logs.
- **Encrypted keys:** Stream keys, API keys and the OBS password are encrypted for your Windows account (DPAPI). Platform keys are removed from the OBS engine when a stream ends.
- **Local-Only Secrets:** `config.local.json` is excluded in `.gitignore`.

---

## Tests

```powershell
npm test                                             # app logic, about 10 s
npm run test:live                                    # real OBS engine and local test receivers, about 50 s
node test-app.mjs dist/win-unpacked/LiveGoblin.exe   # the packaged app, about 20 s
```

---

## Roadmap

See [FEATURE-CHECKLIST.md](FEATURE-CHECKLIST.md) for Tier 1 (Done), Tier 2 (Done), and Tier 3 (Back Burner: `.overlay` pack importer, Replay Highlighter, Cloudbot rules).

LiveGoblin is licensed under the [MIT License](LICENSE). The installer also contains OBS Studio and FFmpeg, unmodified, as separate programs under the GPL: see [THIRD-PARTY.txt](THIRD-PARTY.txt).
