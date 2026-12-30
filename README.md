<div align="center">

![LiveGoblin](assets/banner.svg)

<p>
  <img src="https://img.shields.io/badge/License-MIT-2dd4bf?style=flat-square" alt="MIT License" />
  <img src="https://img.shields.io/badge/Price-%240%2Fmo-22d3ee?style=flat-square" alt="$0/month" />
  <img src="https://img.shields.io/badge/Watermarks-None-334155?style=flat-square" alt="Zero Watermark" />
</p>

<p>
  <a href="#screenshots">Screenshots</a> ·
  <a href="#install">Install</a> ·
  <a href="#go-live">Go live</a> ·
  <a href="#what-it-does">What it does</a> ·
  <a href="#security">Security</a>
</p>

</div>

**LiveGoblin** is a free live streaming studio for Windows. It does the jobs people usually combine OBS, Streamlabs and Restream for: scenes, camera, overlays, recording, chat, and streaming to several platforms at once. One installer, no account, no watermark, no subscription. The OBS engine and FFmpeg are inside.

---

## Screenshots

| Studio, with the phone picture next to the main one | Overlay on the stream |
|---|---|
| ![LiveGoblin Studio](assets/studio-preview.png) | ![LiveGoblin Overlay](assets/overlay-preview.png) |

---

## Install

1. Download `LiveGoblin-Setup-0.4.0.exe` from the [Releases page](https://github.com/ShahzadaYT/livegoblin/releases) and run it.
2. Windows may show "Windows protected your PC", because the installer is not signed with a paid certificate. Click **More info**, then **Run anyway**, if you downloaded it from the page above.
3. Start LiveGoblin and press **Use These Settings**. It measures your PC and upload speed and makes four ready scenes.

Needs Windows 10 or 11 (64-bit). An NVIDIA, AMD or Intel graphics card is recommended for encoding; without one the processor does the work.

## Go live

1. Open **Multistream**, pick a platform, paste its stream key and press **Add Platform**. **Get Key** opens the page where the platform shows it.
2. Choose **Wide 16:9** or **Phone 9:16** for each platform.
3. Type your channel name under **Live Chat** to see chat in the app and on the stream.
4. Press **Go Live**.

You need upload speed for every platform together: about 6 Mbps for each wide 1080p60 stream and 4 Mbps for each phone stream. The app shows the total.

---

## What it does

- **Several platforms at once:** Twitch, YouTube, Kick, Facebook, TikTok and any RTMP address. If one platform drops, the others go on and that one reconnects.
- **Wide and phone picture at the same time:** the phone picture is made from your scene (whole picture, middle, or camera on top) and can go to TikTok or YouTube Shorts while the wide one goes to Twitch.
- **Scenes and sources:** screens, games, windows, cameras, microphones, PC sound, text, pictures, videos and web pages. Drag them in the preview.
- **Recording and clips:** record while streaming or on its own, and turn on **Replay** to save the last 30 seconds as a clip with Ctrl+F9, also while in a game.
- **Overlay:** chat, alerts, goal and poll, with four themes.
- **Live chat in one place:** Twitch, Kick and YouTube, without a login. Read-only.
- **AI Crew (optional):** two on-screen co-hosts, always marked as AI. They work with fixed lines or with your own AI key, and never write in your platform chat.

## What it does not do

- Send messages to chat, or moderate it.
- Read TikTok or Facebook chat by itself (possible through Social Stream Ninja).
- Update itself. Download the new installer; your scenes and keys stay.
- Give you a TikTok stream key. TikTok decides which accounts get one.

---

## Run from source

Needs [Node.js](https://nodejs.org) 22 or newer. `Install-LiveGoblin.cmd` does it all, or:

```powershell
git clone https://github.com/ShahzadaYT/livegoblin.git
cd livegoblin
npm install
node setup-runtime.mjs
npm start
```

`npm run build:exe` makes the installer. The mic listener for the AI Crew is optional and needs Python.

## How it works

A local server on `127.0.0.1` controls a private copy of OBS that runs hidden, with its own port, a random password and its own folder. It never touches an OBS you installed yourself. For more than one platform, OBS sends one stream to FFmpeg on your PC, which copies it to each wide platform and encodes the phone picture once for all phone platforms.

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
npm run test:live                                    # real OBS engine and local test receivers, about 70 s
node test-app.mjs dist/win-unpacked/LiveGoblin.exe   # the packaged app, about 20 s
```

---

## Later

See [FEATURE-CHECKLIST.md](FEATURE-CHECKLIST.md).

LiveGoblin is licensed under the [MIT License](LICENSE). The installer also contains OBS Studio and FFmpeg, unmodified, as separate programs under the GPL: see [THIRD-PARTY.txt](THIRD-PARTY.txt).
