# LiveGoblin

A compact, **$0/month**, gaming-safe broadcast studio front-end powered by **OBS Studio** as the quiet backend. Built to replace heavy 1 GB+ Electron wrappers and paid multistreaming subscriptions with one lightweight (< 75 MB RAM, 0 GB VRAM) local workstation.

## Key Features

- **Multi-Platform Streaming ($0, Zero Watermark):** Stream to 1 destination directly via OBS, or fan out to Twitch, YouTube, Kick, Facebook, and Custom RTMP simultaneously using the built-in zero-reencode FFmpeg local relay (`-c copy -f tee`, 0 GB VRAM), plus **OBS Virtual Camera** for TikTok LIVE Studio.
- **Dual Output (PC 16:9 + Mobile 9:16) & Studio Mode:** Toggle side-by-side horizontal & vertical previews and OBS Studio Mode transitions.
- **Video Resolution & Monitor Scaling:** Auto-detects your primary monitor (`4K` / `1440p` / `1080p`) and configures OBS Base Canvas + Output Scaled resolution (`1080p60`, `720p60`, `Vertical 1080x1920`) with recommended bitrates.
- **Broadcast Overlay Designer:** 4 live themes (`Glass`, `Neon`, `Minimal`, `Broadcast`), custom accent/opacity/font controls, **Live Goal**, **1-vs-2 Chat Poll**, **Click-to-Pin** featured cards, and mobile-safe 9:16 zones.
- **CPU-Only AI Crew (`Nova` & `Rift`):** Uses `faster-whisper` on CPU (0 GB VRAM) to hear your mic, respects the **Human-First Rule** (silence-gated banter), and supports Offline Demo, local Ollama, or OpenAI-compatible APIs + zero-VRAM browser TTS.
- **Social Stream Ninja Bridge:** Live WebSocket & webhook ingest for unified Twitch, YouTube, TikTok, and Facebook chat.

## Quick Start

1. Install **OBS Studio** and enable **Tools → WebSocket Server Settings → Enable WebSocket server** (port `4455`).
2. Install dependencies and launch:
   ```powershell
   cd D:\AI\stream-hub
   npm install
   pip install faster-whisper sounddevice
   npm start
   ```
   Or double-click **`Launch-StreamHub.cmd`** to open it in a standalone desktop app window.
3. Add OBS Browser Sources:
   - **16:9 PC:** `http://127.0.0.1:8787/overlay?layout=16x9`
   - **9:16 Mobile:** `http://127.0.0.1:8787/overlay?layout=9x16`
