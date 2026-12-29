# LiveGoblin — Feature Comparison & Roadmap Checklist

Comparison against **Streamlabs Desktop 1.21.9**, **OBS Studio 33.0.3**, and **TikTok LIVE Studio 1.41.2** (from your screenshots and local audits).

---

## Tier 1 — Core Streaming Essentials (Built & Wired to OBS Backend)

| Feature | Streamlabs / OBS / TikTok | Stream Hub Status |
|---|---|---|
| **Quiet OBS Engine** | Streamlabs bundles `obs-studio-node` (988 MB) | **Done** — Path A: Built-in DXGI GPU `ddagrab` + `h264_nvenc` + DirectShow audio (no OBS needed); Path B: 1-click Portable OBS Runtime (`setup-runtime.mjs`) with auto-WebSocket v5 |
| **Dual-Output Preview (16:9 + 9:16)** | Streamlabs Dual Output toggle; TikTok Studio View | **Done** — `16:9`, `9:16`, and **`Dual` side-by-side** live preview |
| **Mini Event Feed** | Streamlabs `Mini Feed` strip | **Done** — Compact live activity strip above the bottom dock |
| **Scenes + Transitions** | OBS/Streamlabs Scenes + Fade duration | **Done** — Switch scenes, **`+ Add Scene`**, **`✨ Starter` 1-click wizard** (`Starting Soon`, `Live Scene`, `Be Right Back`, `Ending Soon`), and Transition selector |
| **Sources (+ Add, Eye, Lock)** | OBS/Streamlabs Sources + TikTok Eye/Lock | **Done** — Beginner **`+ Add Source`** presets (Game Capture, Display Capture, Webcam, Browser Overlay, Text) + **👁 Visibility** & **🔒 Lock** toggles |
| **Audio Mixer (dB + Slider + Mute)** | OBS/Streamlabs/TikTok Mixer | **Done** — Real OBS audio inputs with live `dB` readout, slider, and Mute |
| **Settings Modal (Left-Tab Dialog)** | Streamlabs & OBS Settings | **Done** — `General & Health`, `Stream (RTMP)` (Twitch/YT/Kick/FB presets), `Video & Scaling` (auto-detects monitor + Base/Output scaling for 4K/1440p/1080p/720p/Vertical + recommended bitrate), `Audio & Mic` (device picker) |
| **Overlay Designer + Test Widgets** | Streamlabs `Overlays` + `Test Widgets` | **Done** — 4 live themes (`Glass`, `Neon`, `Minimal`, `Broadcast`), accent/font/opacity controls, embedded 16:9/9:16 preview, and 1-click `Test Widgets` |
| **TikTok-Style Engagement Widgets** | TikTok `LIVE Goal` + `Poll` | **Done** — Live Goal progress pill + `1` vs `2` Chat Poll (auto-tallies viewer `1`/`2` messages) on the OBS overlay |
| **Unified Chat + AI Crew + Pinning** | Restream `Show on stream` + AI Co-Hosts | **Done** — `Nova` & `Rift` `[AI]` co-hosts + 1-click **Pin to Stream** |
| **Footer Controls** | Streamlabs `REC` + `Go Live` + OBS `Virtual Cam` | **Done** — `FPS`, `CPU %`, `Skipped`, `Virtual Cam (TikTok)`, `REC`, and `Go Live` |

---

## Tier 2 — Stage 2 (AI Crew & Growth — Built Now)
- [x] **CPU-only `faster-whisper` mic listener** (`mic_listener.py`, 0 GB VRAM) feeding `/api/ai/speech` so Nova & Rift react to your voice live while gaming
- [x] **Automatic silence-gated banter** (Human-First Rule: triggers only when chat is quiet and a real viewer isn't mid-conversation)
- [x] **Zero-VRAM TTS voice toggle** (Browser Web Speech API speaking Nova & Rift aloud)
- [x] **Social Stream Ninja live WebSocket bridge** (`/api/ssn/connect` for Twitch + YouTube + TikTok + FB chat)

---

## Tier 3 — Back Burner (Later)
- [ ] **Import existing Streamlabs / OBS overlay packs** (`.overlay` / scene collection JSON importer)
- [ ] **Replay Buffer / Highlighter** auto-clipping
- [ ] **Full Cloudbot moderation rules** & custom commands
- [ ] **Multi-guest WebRTC rooms**
