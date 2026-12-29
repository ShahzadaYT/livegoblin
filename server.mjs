import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import OBSWebSocket from 'obs-websocket-js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.LIVEGOBLIN_DATA_DIR || __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONFIG_PATH = path.join(DATA_DIR, 'config.local.json');
const PORT = Number(process.env.PORT || 8787);
const PORTABLE_OBS_EXE = path.join(DATA_DIR, 'runtime', 'obs', 'bin', '64bit', 'obs64.exe');
const SYSTEM_OBS_EXE = 'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe';

function resolveObsPath() {
  if (fs.existsSync(PORTABLE_OBS_EXE)) return PORTABLE_OBS_EXE;
  if (fs.existsSync(SYSTEM_OBS_EXE)) return SYSTEM_OBS_EXE;
  return null;
}

function ensureObsWebSocketConfig(obsExePath) {
  const isPortable = obsExePath && obsExePath.toLowerCase().startsWith(path.join(DATA_DIR, 'runtime').toLowerCase());
  const obsCfgDir = isPortable
    ? path.join(DATA_DIR, 'runtime', 'obs', 'config', 'obs-studio')
    : path.join(process.env.APPDATA || '', 'obs-studio');
  if (isPortable) {
    try {
      const sentinelDir = path.join(obsCfgDir, '.sentinel');
      if (fs.existsSync(sentinelDir)) {
        for (const f of fs.readdirSync(sentinelDir)) {
          try { fs.unlinkSync(path.join(sentinelDir, f)); } catch {}
        }
      }
      const globalIni = path.join(obsCfgDir, 'global.ini');
      if (!fs.existsSync(globalIni)) {
        fs.mkdirSync(obsCfgDir, { recursive: true });
        fs.writeFileSync(
          globalIni,
          '[General]\nFirstRun=true\nEnableAutoUpdates=false\n\n[BasicWindow]\nSysTrayEnabled=true\nSysTrayWhenStarted=true\nSysTrayMinimizeToTray=true\n',
          'utf8'
        );
      }
    } catch {}
  }
  const wsCfgPath = path.join(obsCfgDir, 'plugin_config', 'obs-websocket', 'config.json');
  try {
    if (!fs.existsSync(wsCfgPath)) {
      fs.mkdirSync(path.dirname(wsCfgPath), { recursive: true });
      fs.writeFileSync(
        wsCfgPath,
        JSON.stringify({ alerts_enabled: false, auth_required: false, server_enabled: true, server_port: 4455 }, null, 2),
        'utf8'
      );
    } else {
      const existing = JSON.parse(fs.readFileSync(wsCfgPath, 'utf8'));
      if (existing.server_enabled !== true) {
        existing.server_enabled = true;
        fs.writeFileSync(wsCfgPath, JSON.stringify(existing, null, 2), 'utf8');
      }
    }
  } catch {}
}

const PERSONAS = {
  nova: {
    id: 'nova',
    name: 'Nova',
    role: 'Curious Co-Host',
    color: '#22d3ee',
    systemPrompt:
      'You are Nova, a curious, upbeat AI co-host on a gaming livestream. Reply in 1-2 short punchy sentences (max 180 chars). Ask a sharp follow-up about the game or streamer, or welcome a real viewer by name.'
  },
  rift: {
    id: 'rift',
    name: 'Rift',
    role: 'Playful Skeptic',
    color: '#f59e0b',
    systemPrompt:
      'You are Rift, a witty, playfully skeptical AI co-host on a gaming livestream. Reply in 1-2 short punchy sentences (max 180 chars). Tease lightly or run a quick 1-vs-2 chat poll for lurkers.'
  }
};

const DEMO_LINES = {
  nova: [
    'Wait, was that the actual strat or did you just improvise that whole play?',
    'Chat, quick check: 1 if he clears this next fight, 2 if we are witnessing chaos.',
    'Hold on, you said five minutes ago this build was unstoppable—what happened?',
    'Yo, appreciate everyone lurking! Drop a 1 if you have ever choked this exact spot.'
  ],
  rift: [
    'Bold strategy. Let us see how long that confidence survives the next round.',
    'I am just saying, blaming the game latency only works twice per stream.',
    'Chat, settle this: 1 for calculated genius, 2 for pure luck.',
    'Not bad! Almost looked intentional that time.'
  ]
};

const VIDEO_PRESETS = {
  '4k60': { baseWidth: 3840, baseHeight: 2160, outputWidth: 3840, outputHeight: 2160, fpsNumerator: 60, fpsDenominator: 1 },
  '1440p60': { baseWidth: 2560, baseHeight: 1440, outputWidth: 2560, outputHeight: 1440, fpsNumerator: 60, fpsDenominator: 1 },
  '1080p60': { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 },
  '1080p30': { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 30, fpsDenominator: 1 },
  '720p60': { baseWidth: 1280, baseHeight: 720, outputWidth: 1280, outputHeight: 720, fpsNumerator: 60, fpsDenominator: 1 },
  'vertical1080p60': { baseWidth: 1080, baseHeight: 1920, outputWidth: 1080, outputHeight: 1920, fpsNumerator: 60, fpsDenominator: 1 }
};

function recommendedBitrateKbps(height, fps) {
  if (height >= 2160) return fps >= 50 ? 35000 : 20000;
  if (height >= 1440) return fps >= 50 ? 18000 : 12000;
  if (height >= 1080) return fps >= 50 ? 6000 : 4500;
  return fps >= 50 ? 4500 : 3000;
}

const SOURCE_KINDS = {
  game: { obsKind: 'game_capture', settings: { capture_mode: 'any_fullscreen' } },
  window: { obsKind: 'window_capture', settings: {} },
  display: { obsKind: 'monitor_capture', settings: {} },
  webcam: { obsKind: 'dshow_input', settings: {} },
  mic: { obsKind: 'wasapi_input_capture', settings: {} },
  desktop: { obsKind: 'wasapi_output_capture', settings: {} },
  browser: { obsKind: 'browser_source', settings: { url: `http://127.0.0.1:${PORT}/overlay?layout=16x9`, width: 1920, height: 1080 } },
  text: { obsKind: 'text_gdiplus_v3', settings: { text: 'LiveGoblin Live' } }
};

const dpapiCache = new Map();
function dpapiEncrypt(plain) {
  const s = String(plain || '');
  if (process.platform !== 'win32' || !s || s.startsWith('dpapi:')) return s;
  if (dpapiCache.has(s)) return dpapiCache.get(s);
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-Command', "Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($env:LG_SEC), $null, 'CurrentUser'))"],
      { env: { ...process.env, LG_SEC: s }, encoding: 'utf8', timeout: 5000 }
    );
    const enc = `dpapi:${out.trim()}`;
    dpapiCache.set(s, enc);
    return enc;
  } catch {
    return s;
  }
}

function dpapiDecrypt(val) {
  const s = String(val || '');
  if (process.platform !== 'win32' || !s.startsWith('dpapi:')) return s;
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-Command', "Add-Type -AssemblyName System.Security; [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($env:LG_SEC), $null, 'CurrentUser'))"],
      { env: { ...process.env, LG_SEC: s.slice(6) }, encoding: 'utf8', timeout: 5000 }
    );
    dpapiCache.set(out, s);
    return out;
  } catch {
    return '';
  }
}

function loadConfig() {
  const defaults = {
    obsUrl: 'ws://127.0.0.1:4455',
    obsPassword: '',
    preferences: {
      confirmGoLive: true,
      autoRecordOnLive: false,
      dualOutput: false,
      gameMode: false,
      engineMode: 'obs',
      wizardCompleted: false,
      verticalScene: 'Vertical Live (9:16)',
      mobileLayout: 'compact'
    },
    overlayTheme: {
      theme: 'glass',
      accent: '#31c4a8',
      fontSize: 'md',
      opacity: 86,
      showChat: true,
      showLiveBadge: false,
      chatPos: 'bottom-left',
      scale: 100
    },
    ssnUrl: '',
    channels: { twitch: '', youtube: '', tiktok: '', kick: '' },
    destinations: [],
    ai: {
      provider: 'demo',
      endpoint: 'http://127.0.0.1:11434',
      model: 'qwen2.5:1.5b',
      apiKey: '',
      paused: false,
      cooldownSec: 20,
      autoBanter: false,
      quietSec: 35
    }
  };
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      const dests = (Array.isArray(saved.destinations) ? saved.destinations : []).map((d) => ({
        ...d,
        key: dpapiDecrypt(d.key || '')
      }));
      const aiSaved = { ...defaults.ai, ...(saved.ai || {}) };
      aiSaved.apiKey = dpapiDecrypt(aiSaved.apiKey || '');
      return {
        ...defaults,
        ...saved,
        obsPassword: dpapiDecrypt(saved.obsPassword || ''),
        destinations: dests,
        channels: { ...defaults.channels, ...(saved.channels || {}) },
        preferences: { ...defaults.preferences, ...(saved.preferences || {}) },
        overlayTheme: { ...defaults.overlayTheme, ...(saved.overlayTheme || {}) },
        ai: aiSaved
      };
    }
  } catch {
    // Ignore malformed local config and use defaults.
  }
  return defaults;
}

function saveConfig(cfg) {
  const out = {
    ...cfg,
    obsPassword: dpapiEncrypt(cfg.obsPassword || ''),
    destinations: (cfg.destinations || []).map((d) => ({ ...d, key: dpapiEncrypt(d.key || '') })),
    ai: { ...(cfg.ai || {}), apiKey: dpapiEncrypt(cfg.ai?.apiKey || '') }
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(out, null, 2), 'utf8');
}

const config = loadConfig();
const state = {
  obs: {
    connected: false,
    engineStatus: 'standby',
    url: config.obsUrl,
    obsInstalled: Boolean(resolveObsPath()),
    portableObsInstalled: fs.existsSync(PORTABLE_OBS_EXE),
    systemObsInstalled: fs.existsSync(SYSTEM_OBS_EXE),
    currentScene: null,
    scenes: [],
    sources: [],
    audioInputs: [],
    transitions: [],
    currentTransition: null,
    transitionDuration: 300,
    streaming: false,
    recording: false,
    virtualCam: false,
    studioMode: false,
    fps: 0,
    cpuUsage: 0,
    skippedFrames: 0,
    lastError: null
  },
  messages: [],
  alerts: [],
  pinnedMessage: null,
  goal: { enabled: false, title: 'Follower Goal', current: 0, target: 100 },
  poll: { enabled: false, question: 'Do we clutch this?', opt1: 'Yes (Type 1)', opt2: 'No (Type 2)', votes1: 0, votes2: 0 },
  speechContext: [],
  mic: {
    running: false,
    status: 'stopped',
    model: 'tiny.en',
    lastTranscript: '',
    lastError: null
  },
  ssn: {
    connected: false,
    url: config.ssnUrl || '',
    lastError: null
  },
  chatBridge: {
    twitchConnected: false,
    twitchChannel: config.channels?.twitch || '',
    kickConnected: false,
    kickChannel: config.channels?.kick || '',
    youtubeConnected: false,
    youtubeVideoId: config.channels?.youtube || '',
    lastError: null
  },
  viewers: { total: 0, twitch: 0, kick: 0, youtube: 0 },
  setup: {
    installingMic: false,
    status: 'idle',
    message: ''
  },
  multistream: {
    active: false,
    mode: 'idle',
    targetsCount: 0,
    ffmpegAvailable: false,
    lastError: null
  },
  standalone: {
    active: false,
    targetsCount: 0,
    resolution: '1920x1080',
    fps: 60,
    encoder: 'h264_nvenc',
    audioDevice: '',
    lastError: null
  },
  runtime: {
    installing: false,
    status: fs.existsSync(PORTABLE_OBS_EXE) ? 'ready' : 'not_installed',
    message: ''
  },
  lastSpeechAt: 0,
  lastRealChatAt: 0,
  lastAiTriggerAt: 0,
  nextPersonaIdx: 0,
  demoIdx: 0
};

let devicesCache = { ts: 0, data: null };
let obsProc = null;
let micProc = null;
let ssnWs = null;
let twitchWs = null;
let kickWs = null;
let ytTimer = null;
let relayProc = null;
let standaloneProc = null;
let runtimeProc = null;
let micInstallProc = null;

let availableEncoders = ['libx264'];
let bestEncoder = 'libx264';

execFile('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 4000 }, (err, stdout, stderr) => {
  state.multistream.ffmpegAvailable = !err;
  if (!err) {
    const txt = `${stdout || ''}\n${stderr || ''}`;
    const detected = ['h264_nvenc', 'h264_amf', 'h264_qsv', 'libx264'].filter((e) => txt.includes(e));
    if (detected.length) {
      availableEncoders = detected;
      bestEncoder = detected[0];
    }
  }
});

const obs = new OBSWebSocket();
let obsPollTimer = null;

function isValidRtmpUrl(u) {
  return /^rtmps?:\/\/[^\s|[\]]+$/i.test(String(u || '').trim());
}

function isValidStreamKey(k) {
  return /^[^\s|[\]\r\n]+$/.test(String(k || '').trim());
}

function redactSecrets(text) {
  let out = String(text || '');
  const secrets = [
    config.obsPassword,
    config.ai?.apiKey,
    ...(config.destinations || []).map((d) => d.key)
  ].filter((s) => s && String(s).length >= 4);
  for (const s of secrets) {
    out = out.split(String(s)).join('[REDACTED]');
  }
  return out;
}

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

function maskDestinations(dests) {
  return (dests || []).map((d) => ({
    id: d.id,
    name: d.name,
    platform: d.platform,
    server: d.server,
    enabled: Boolean(d.enabled),
    hasKey: Boolean(d.key),
    keyMasked: d.key ? `***${String(d.key).slice(-4)}` : ''
  }));
}

function maskedState() {
  return {
    obs: state.obs,
    messages: state.messages.slice(-50),
    alerts: state.alerts.slice(-30),
    pinnedMessage: state.pinnedMessage,
    goal: state.goal,
    poll: state.poll,
    overlayTheme: config.overlayTheme,
    mic: state.mic,
    ssn: state.ssn,
    chatBridge: state.chatBridge,
    viewers: state.viewers,
    setup: state.setup,
    multistream: state.multistream,
    standalone: state.standalone,
    runtime: state.runtime,
    destinations: maskDestinations(config.destinations),
    preferences: config.preferences,
    ai: {
      provider: config.ai.provider,
      endpoint: config.ai.endpoint,
      model: config.ai.model,
      hasApiKey: Boolean(config.ai.apiKey),
      apiKeyMasked: config.ai.apiKey ? `***${config.ai.apiKey.slice(-4)}` : '',
      paused: config.ai.paused,
      cooldownSec: config.ai.cooldownSec,
      autoBanter: Boolean(config.ai.autoBanter),
      quietSec: Number(config.ai.quietSec || 35)
    }
  };
}

let wss;
function broadcast(event, payload) {
  if (!wss) return;
  const msg = JSON.stringify({ event, payload });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(msg);
  }
}

const ALERT_EVENT_RE = /^(follow|sub|subscribe|like|gift|donation|raid|bits)$/i;

function pushAlert({ type = 'alert', platform = 'stream', user = 'Viewer', detail = '' }) {
  const entry = {
    id: `al-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ts: Date.now(),
    type: String(type).toLowerCase(),
    platform: String(platform).toLowerCase(),
    user: String(user || 'Viewer').slice(0, 40),
    detail: String(detail || '').trim().slice(0, 180)
  };
  state.alerts.push(entry);
  if (state.alerts.length > 50) state.alerts.shift();
  broadcast('stream_alert', entry);
  return entry;
}

function pushMessage({ platform = 'system', user = 'Viewer', text = '', isAI = false, persona = null }) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return null;
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ts: Date.now(),
    platform: String(platform).toLowerCase(),
    user: String(user).slice(0, 40),
    text: cleanText.slice(0, 320),
    isAI: Boolean(isAI),
    persona
  };
  state.messages.push(entry);
  if (state.messages.length > 100) state.messages.shift();
  if (!entry.isAI) {
    state.lastRealChatAt = entry.ts;
    if (state.poll.enabled) {
      if (/^1(\b|\s|$)/.test(cleanText)) {
        state.poll.votes1 += 1;
        broadcast('poll_state', state.poll);
      } else if (/^2(\b|\s|$)/.test(cleanText)) {
        state.poll.votes2 += 1;
        broadcast('poll_state', state.poll);
      }
    }
  }
  broadcast('chat_message', entry);
  return entry;
}

async function fetchAudioInputs() {
  const { inputs } = await obs.call('GetInputList');
  const results = [];
  for (const inp of inputs || []) {
    try {
      const [vol, mute] = await Promise.all([
        obs.call('GetInputVolume', { inputName: inp.inputName }),
        obs.call('GetInputMute', { inputName: inp.inputName })
      ]);
      results.push({
        name: inp.inputName,
        kind: inp.inputKind,
        muted: Boolean(mute.inputMuted),
        volumeMul: Number(vol.inputVolumeMul ?? 1),
        volumeDb: Number((vol.inputVolumeDb ?? 0).toFixed(1))
      });
    } catch {
      // Skip non-audio inputs.
    }
  }
  return results;
}

async function refreshObsState() {
  if (!state.obs.connected) return;
  try {
    const [sceneList, streamStatus, recordStatus, stats] = await Promise.all([
      obs.call('GetSceneList'),
      obs.call('GetStreamStatus'),
      obs.call('GetRecordStatus'),
      obs.call('GetStats')
    ]);
    const currentScene = sceneList.currentProgramSceneName || null;
    let sources = [];
    if (currentScene) {
      try {
        const items = await obs.call('GetSceneItemList', { sceneName: currentScene });
        sources = (items.sceneItems || [])
          .map((item) => ({
            sceneItemId: item.sceneItemId,
            sceneItemIndex: item.sceneItemIndex,
            sourceName: item.sourceName,
            enabled: Boolean(item.sceneItemEnabled),
            locked: Boolean(item.sceneItemLocked),
            transform: item.sceneItemTransform || null
          }))
          .reverse();
      } catch {
        sources = [];
      }
    }
    let audioInputs = [];
    try {
      audioInputs = await fetchAudioInputs();
    } catch {
      audioInputs = [];
    }
    let transitions = [];
    let currentTransition = null;
    let transitionDuration = 300;
    try {
      const [tList, tCur] = await Promise.all([
        obs.call('GetSceneTransitionList'),
        obs.call('GetCurrentSceneTransition')
      ]);
      transitions = (tList.transitions || []).map((t) => t.transitionName);
      currentTransition = tCur.transitionName || null;
      transitionDuration = Number(tCur.transitionDuration || 300);
    } catch {
      transitions = [];
    }
    let virtualCam = false;
    try {
      const vc = await obs.call('GetVirtualCamStatus');
      virtualCam = Boolean(vc.outputActive);
    } catch {
      virtualCam = false;
    }
    let studioMode = false;
    try {
      const sm = await obs.call('GetStudioModeEnabled');
      studioMode = Boolean(sm.studioModeEnabled);
    } catch {
      studioMode = false;
    }

    let replayActive = false;
    try {
      const rb = await obs.call('GetReplayBufferStatus');
      replayActive = Boolean(rb.outputActive);
    } catch {
      replayActive = false;
    }

    state.obs.currentScene = currentScene;
    state.obs.scenes = (sceneList.scenes || []).map((s) => s.sceneName).reverse();
    state.obs.sources = sources;
    state.obs.audioInputs = audioInputs;
    state.obs.transitions = transitions;
    state.obs.currentTransition = currentTransition;
    state.obs.transitionDuration = transitionDuration;
    state.obs.streaming = Boolean(streamStatus.outputActive);
    state.obs.recording = Boolean(recordStatus.outputActive);
    state.obs.virtualCam = virtualCam;
    state.obs.replayActive = replayActive;
    state.obs.studioMode = studioMode;
    state.obs.fps = Math.round(stats.activeFps || 0);
    state.obs.cpuUsage = Number((stats.cpuUsage || 0).toFixed(1));
    state.obs.skippedFrames = Number(stats.renderSkippedFrames || 0);
    state.obs.lastError = null;
    broadcast('obs_state', state.obs);
  } catch (err) {
    state.obs.lastError = err?.message || 'OBS poll error';
  }
}

obs.on('ConnectionClosed', () => {
  state.obs.connected = false;
  if (obsPollTimer) clearInterval(obsPollTimer);
  obsPollTimer = null;
  broadcast('obs_state', state.obs);
});

obs.on('CurrentProgramSceneChanged', () => refreshObsState());
obs.on('SceneListChanged', () => refreshObsState());
obs.on('SceneItemEnableStateChanged', () => refreshObsState());
obs.on('SceneItemLockStateChanged', () => refreshObsState());
obs.on('InputMuteStateChanged', () => refreshObsState());
obs.on('InputVolumeChanged', () => refreshObsState());

let lastMeterEmit = 0;
obs.on('InputVolumeMeters', (data) => {
  const now = Date.now();
  if (now - lastMeterEmit < 100) return;
  lastMeterEmit = now;
  const levels = {};
  for (const inp of data?.inputs || []) {
    const peaks = (inp.inputLevelsMul || []).map((ch) => Number(ch?.[1] ?? ch?.[0] ?? 0));
    const maxPeak = peaks.length ? Math.max(...peaks) : 0;
    levels[inp.inputName] = Math.min(100, Math.round(maxPeak * 100));
  }
  broadcast('audio_meters', levels);
});

let lastStatsSig = '';
async function refreshObsStats() {
  if (!state.obs.connected) return;
  try {
    const [streamStatus, recordStatus, stats] = await Promise.all([
      obs.call('GetStreamStatus'),
      obs.call('GetRecordStatus'),
      obs.call('GetStats')
    ]);
    const streaming = Boolean(streamStatus.outputActive);
    const recording = Boolean(recordStatus.outputActive);
    const fps = Math.round(stats.activeFps || 0);
    const cpuUsage = Number((stats.cpuUsage || 0).toFixed(1));
    const skippedFrames = Number(stats.renderSkippedFrames || 0);
    const frameTimeMs = Number((stats.averageFrameRenderTime || 0).toFixed(2));
    const sig = `${fps}|${cpuUsage}|${skippedFrames}|${frameTimeMs}|${streaming}|${recording}`;
    if (sig === lastStatsSig) return;
    lastStatsSig = sig;
    state.obs.streaming = streaming;
    state.obs.recording = recording;
    if (streaming && !state.obs.streamStartedAt) state.obs.streamStartedAt = Date.now();
    if (!streaming) state.obs.streamStartedAt = 0;
    const streamDurationSec = state.obs.streamStartedAt ? Math.floor((Date.now() - state.obs.streamStartedAt) / 1000) : 0;
    state.obs.streamDurationSec = streamDurationSec;
    state.obs.fps = fps;
    state.obs.cpuUsage = cpuUsage;
    state.obs.skippedFrames = skippedFrames;
    state.obs.frameTimeMs = frameTimeMs;
    const ramMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    broadcast('obs_stats', { fps, cpuUsage, skippedFrames, frameTimeMs, streaming, recording, streamDurationSec, ramMb });
  } catch {}
}

function resetStatsTimer() {
  if (obsPollTimer) clearInterval(obsPollTimer);
  if (state.obs.connected) {
    obsPollTimer = setInterval(refreshObsStats, config.preferences.gameMode ? 6000 : 3000);
  }
}

async function connectObs(url, password) {
  config.obsUrl = url || config.obsUrl;
  if (password !== undefined) config.obsPassword = password;
  saveConfig(config);
  state.obs.url = config.obsUrl;
  try {
    await obs.connect(config.obsUrl, config.obsPassword || undefined, { eventSubscriptions: (1 << 16) | 2047 });
    state.obs.connected = true;
    state.obs.engineStatus = 'ready';
    state.obs.lastError = null;
    await refreshObsState();
    resetStatsTimer();
  } catch (err) {
    state.obs.connected = false;
    state.obs.engineStatus = 'standby';
    state.obs.lastError = err?.message || 'Failed to connect to OBS WebSocket';
    broadcast('obs_state', state.obs);
  }
  return state.obs;
}

let engineBooting = false;
function startObsRuntimeInstall() {
  if (runtimeProc) return Promise.resolve(state.runtime);
  return new Promise((resolve) => {
    state.runtime = { installing: true, status: 'starting', message: 'Starting portable OBS setup...' };
    broadcast('runtime_state', state.runtime);
    runtimeProc = spawn(process.execPath, [path.join(__dirname, 'setup-runtime.mjs')], {
      cwd: __dirname,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', LIVEGOBLIN_DATA_DIR: DATA_DIR },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let buf = '';
    runtimeProc.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        try {
          const ev = JSON.parse(line.trim());
          state.runtime = { installing: ev.status !== 'ready' && ev.status !== 'error', status: ev.status, message: ev.message };
          if (ev.status === 'ready') {
            state.obs.obsInstalled = true;
            state.obs.portableObsInstalled = true;
            broadcast('obs_state', state.obs);
          }
          broadcast('runtime_state', state.runtime);
        } catch {}
      }
    });
    runtimeProc.on('close', () => {
      runtimeProc = null;
      state.runtime.installing = false;
      broadcast('runtime_state', state.runtime);
      resolve(state.runtime);
    });
  });
}

async function ensureEngineReady() {
  if (state.obs.connected || engineBooting) return;
  engineBooting = true;
  state.obs.engineStatus = 'starting';
  broadcast('obs_state', state.obs);
  try {
    await connectObs(config.obsUrl, config.obsPassword);
    if (state.obs.connected || config.preferences.engineMode !== 'obs') return;
    let obsExe = resolveObsPath();
    if (!obsExe && process.env.LIVEGOBLIN_AUTO_INSTALL_OBS === '1') {
      await startObsRuntimeInstall();
      obsExe = resolveObsPath();
    }
    if (!obsExe) return;
    ensureObsWebSocketConfig(obsExe);
    const isPortable = obsExe.toLowerCase().startsWith(path.join(DATA_DIR, 'runtime').toLowerCase());
    if (!obsProc) {
      obsProc = spawn(obsExe, ['--minimize-to-tray', '--disable-shutdown-check', '--disable-updater'], {
        cwd: path.dirname(obsExe),
        detached: !isPortable,
        windowsHide: true,
        stdio: 'ignore'
      });
      obsProc.on('error', () => { obsProc = null; });
      obsProc.on('close', () => { obsProc = null; });
      if (!isPortable) obsProc.unref();
    }
    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => setTimeout(r, 2500));
      await connectObs(config.obsUrl, config.obsPassword);
      if (state.obs.connected) break;
    }
  } finally {
    engineBooting = false;
    if (!state.obs.connected) {
      state.obs.engineStatus = 'standby';
      broadcast('obs_state', state.obs);
    }
  }
}

async function launchObsBackend() {
  if (state.obs.connected) return { launched: false, obs: state.obs };
  await connectObs(config.obsUrl, config.obsPassword);
  if (state.obs.connected) return { launched: false, obs: state.obs };
  if (engineBooting) return { launched: false, obs: state.obs };
  const obsExe = resolveObsPath();
  if (!obsExe) {
    state.obs.lastError = 'No OBS runtime found. Click "1-Click Install Portable OBS Runtime" in Settings or install OBS Studio.';
    return { launched: false, obs: state.obs };
  }
  ensureObsWebSocketConfig(obsExe);
  try {
    const isPortable = obsExe.toLowerCase().startsWith(path.join(DATA_DIR, 'runtime').toLowerCase());
    if (!obsProc) {
      obsProc = spawn(obsExe, ['--minimize-to-tray', '--disable-shutdown-check', '--disable-updater'], {
        cwd: path.dirname(obsExe),
        detached: !isPortable,
        windowsHide: true,
        stdio: 'ignore'
      });
      obsProc.on('error', () => { obsProc = null; });
      obsProc.on('close', () => { obsProc = null; });
      if (!isPortable) obsProc.unref();
    }
    setTimeout(() => {
      connectObs(config.obsUrl, config.obsPassword);
    }, 3500);
    return { launched: true, obs: state.obs };
  } catch (err) {
    state.obs.lastError = err?.message || 'Failed to launch OBS';
    return { launched: false, obs: state.obs };
  }
}

async function createStarterScenes() {
  const starterNames = ['Starting Soon', 'Live Scene', 'Be Right Back', 'Ending Soon'];
  for (const name of starterNames) {
    try {
      await obs.call('CreateScene', { sceneName: name });
    } catch {
      // Scene already exists; continue.
    }
  }
  try {
    await obs.call('CreateInput', {
      sceneName: 'Live Scene',
      inputName: 'LiveGoblin Overlay',
      inputKind: 'browser_source',
      inputSettings: {
        url: `http://127.0.0.1:${PORT}/overlay?layout=16x9`,
        width: 1920,
        height: 1080
      },
      sceneItemEnabled: true
    });
  } catch {
    // Input may already exist.
  }
  try {
    const vid = await obs.call('GetVideoSettings');
    if (vid.outputWidth === 1280 && vid.outputHeight === 720 && Math.round(vid.fpsNumerator / Math.max(1, vid.fpsDenominator)) <= 30) {
      await obs.call('SetVideoSettings', VIDEO_PRESETS['1080p60']);
    }
  } catch {}
  await obs.call('SetCurrentProgramScene', { sceneName: 'Live Scene' });
  await refreshObsState();
  return state.obs;
}

function buildContextPrompt(customPrompt) {
  const recentChat = state.messages
    .slice(-8)
    .map((m) => `${m.isAI ? `[AI:${m.user}]` : `[${m.platform}:${m.user}]`}: ${m.text}`)
    .join('\n');
  const recentSpeech = state.speechContext.slice(-5).join(' | ');
  const parts = [];
  if (recentSpeech) parts.push(`Streamer mic just said: "${recentSpeech}"`);
  if (recentChat) parts.push(`Recent overlay/chat:\n${recentChat}`);
  if (customPrompt) parts.push(`Prompt hint: ${customPrompt}`);
  if (parts.length === 0) {
    parts.push('Stream just started or chat is quiet. Say something engaging to spark conversation.');
  }
  return parts.join('\n\n');
}

async function generateAiReply(persona, userPrompt) {
  const { provider, endpoint, model, apiKey } = config.ai;
  if (provider === 'ollama') {
    const base = (endpoint || 'http://127.0.0.1:11434').replace(/\/$/, '');
    const res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model || 'qwen2.5:1.5b',
        stream: false,
        options: { num_gpu: 0, num_predict: 64 },
        messages: [
          { role: 'system', content: persona.systemPrompt },
          { role: 'user', content: userPrompt }
        ]
      })
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = await res.json();
    return data?.message?.content?.trim();
  }
  if (provider === 'openai-compat') {
    const base = (endpoint || 'https://api.openai.com/v1').replace(/\/$/, '');
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: model || 'gpt-4o-mini',
        max_tokens: 90,
        temperature: 0.85,
        messages: [
          { role: 'system', content: persona.systemPrompt },
          { role: 'user', content: userPrompt }
        ]
      })
    });
    if (!res.ok) throw new Error(`API HTTP ${res.status}`);
    const data = await res.json();
    return data?.choices?.[0]?.message?.content?.trim();
  }
  const lastAiMsg = [...state.messages].reverse().find((m) => m.isAI);
  const lastAiText = lastAiMsg ? lastAiMsg.text : '';
  const recentSpeech = state.speechContext[state.speechContext.length - 1];
  const hasFreshSpeech = recentSpeech && (Date.now() - state.lastSpeechAt < 45000);
  if (hasFreshSpeech) {
    const low = recentSpeech.toLowerCase();
    const snippet = recentSpeech.slice(0, 60);
    const candidates = [];
    if (/(clutch|win|won|beat|clean|gg|nice)/.test(low)) {
      candidates.push(
        persona.id === 'nova' ? `Clean! "${snippet}" — chat, drop a 1 if that was pure skill!` : `Okay, I actually respect that play. Don't let it go to your head though.`
      );
    } else if (/(died|dead|choke|lag|bug|lost|fail|rip)/.test(low)) {
      candidates.push(
        persona.id === 'nova' ? `Wait, what happened there? "${snippet}" — run it back!` : `I'm not saying it was a skill issue, but chat definitely saw that.`
      );
    } else if (/(boss|fight|round|level|next|ready)/.test(low)) {
      candidates.push(
        persona.id === 'nova' ? `Locked in! Chat: 1 if we clear this, 2 if chaos wins.` : `Big talk before the fight—let's see if the plan survives 10 seconds.`
      );
    } else {
      candidates.push(
        persona.id === 'nova' ? `Wait, "${snippet}" — tell chat the real story behind that!` : `Hold on, "${snippet}"? Chat, do we actually believe that?`
      );
    }
    const fresh = candidates.find((c) => c !== lastAiText);
    if (fresh) return fresh;
  }

  const realMsgs = state.messages.filter((m) => !m.isAI);
  const lastViewer = realMsgs[realMsgs.length - 1];
  if (lastViewer && Date.now() - lastViewer.ts < 60000) {
    const vOptions = persona.id === 'nova'
      ? [
          `Hey ${lastViewer.user} on ${lastViewer.platform}! Good to see you here—what do you think of this run so far?`,
          `Yo ${lastViewer.user}! Appreciate you hanging out in ${lastViewer.platform} chat today.`
        ]
      : [
          `${lastViewer.user} speaks the truth! Chat, drop a 1 if you agree with ${lastViewer.user}.`,
          `${lastViewer.user} calling it how it is—who else is backing that?`
        ];
    const picked = vOptions.find((c) => c !== lastAiText);
    if (picked) return picked;
  }
  const pool = DEMO_LINES[persona.id];
  for (let i = 0; i < pool.length; i += 1) {
    const line = pool[(state.demoIdx + i) % pool.length];
    if (line !== lastAiText) {
      state.demoIdx += i + 1;
      return line;
    }
  }
  state.demoIdx += 1;
  return pool[0];
}

async function triggerAiBanter({ force = false, personaId = null, prompt = '' } = {}) {
  if (config.ai.paused && !force) return { skipped: true, reason: 'AI Crew is paused' };
  const now = Date.now();
  const cooldownMs = Number(config.ai.cooldownSec || 20) * 1000;
  if (!force && now - state.lastAiTriggerAt < cooldownMs) return { skipped: true, reason: 'Cooldown active' };

  const keys = Object.keys(PERSONAS);
  const chosenKey = personaId && PERSONAS[personaId] ? personaId : keys[state.nextPersonaIdx % keys.length];
  state.nextPersonaIdx += 1;
  const persona = PERSONAS[chosenKey];

  const reply = await generateAiReply(persona, buildContextPrompt(prompt));
  state.lastAiTriggerAt = Date.now();
  const entry = pushMessage({
    platform: 'ai',
    user: persona.name,
    text: reply,
    isAI: true,
    persona: { id: persona.id, role: persona.role, color: persona.color }
  });
  return { skipped: false, message: entry };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function serveFile(res, filePath) {
  const ext = path.extname(filePath);
  const mime = ext === '.html' ? 'text/html; charset=utf-8'
    : ext === '.css' ? 'text/css; charset=utf-8'
      : ext === '.js' ? 'application/javascript; charset=utf-8'
        : 'text/plain';
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': mime });
    res.end(buf);
  });
}

let cachedDisplay = null;
function detectPrimaryDisplay() {
  return new Promise((resolve) => {
    if (cachedDisplay) return resolve(cachedDisplay);
    execFile(
      'powershell',
      ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; Write-Output "$($b.Width)x$($b.Height)"'],
      { timeout: 5000 },
      (err, stdout) => {
        const match = String(stdout || '').trim().match(/^(\d+)x(\d+)$/);
        cachedDisplay = match ? { width: Number(match[1]), height: Number(match[2]) } : { width: 1920, height: 1080 };
        resolve(cachedDisplay);
      }
    );
  });
}

function checkNvencAvailable() {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 4000 }, (_err, stdout, stderr) => {
      resolve((String(stdout || '') + String(stderr || '')).includes('h264_nvenc'));
    });
  });
}

async function runUploadSpeedTest() {
  try {
    const payload = Buffer.alloc(1500 * 1024); // 1.5 MB test upload
    const t0 = performance.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch('https://speed.cloudflare.com/__up', {
      method: 'POST',
      body: payload,
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const sec = Math.max(0.05, (performance.now() - t0) / 1000);
    const mbps = Number(((payload.length * 8) / (sec * 1_000_000)).toFixed(1));
    return { uploadMbps: mbps, tested: true };
  } catch {
    return { uploadMbps: null, tested: false };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  if (req.method === 'POST' && req.headers.origin) {
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.origin)) {
      return sendJson(res, 403, { error: 'Forbidden cross-origin request' });
    }
  }
  try {
    if (req.method === 'GET' && url.pathname === '/') return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
    if (req.method === 'GET' && url.pathname === '/styles.css') return serveFile(res, path.join(PUBLIC_DIR, 'styles.css'));
    if (req.method === 'GET' && url.pathname === '/app.js') return serveFile(res, path.join(PUBLIC_DIR, 'app.js'));
    if (req.method === 'GET' && (url.pathname === '/overlay' || url.pathname === '/overlay.html')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'overlay.html'));
    }
    if (req.method === 'GET' && (url.pathname === '/overlay/ai' || url.pathname === '/overlay-ai.html')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'overlay-ai.html'));
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return sendJson(res, 200, maskedState());
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        port: PORT,
        memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        uptimeSec: Math.round(process.uptime()),
        obsInstalled: Boolean(resolveObsPath()),
        portableObsInstalled: fs.existsSync(PORTABLE_OBS_EXE),
        systemObsInstalled: fs.existsSync(SYSTEM_OBS_EXE),
        obsConnected: state.obs.connected,
        scenesCount: state.obs.scenes.length,
        sourcesCount: state.obs.sources.length,
        audioInputsCount: state.obs.audioInputs.length,
        micRunning: state.mic.running,
        micStatus: state.mic.status,
        ssnConnected: state.ssn.connected,
        multistreamActive: state.multistream.active,
        standaloneActive: state.standalone.active,
        standaloneEngine: `ddagrab-${bestEncoder}`,
        bestEncoder,
        availableEncoders,
        ffmpegAvailable: state.multistream.ffmpegAvailable,
        aiProvider: config.ai.provider,
        dualOutput: config.preferences.dualOutput,
        gameMode: Boolean(config.preferences.gameMode)
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/runtime/status') {
      return sendJson(res, 200, {
        ...state.runtime,
        portableObsInstalled: fs.existsSync(PORTABLE_OBS_EXE),
        systemObsInstalled: fs.existsSync(SYSTEM_OBS_EXE)
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/runtime/install-obs') {
      startObsRuntimeInstall();
      return sendJson(res, 200, state.runtime);
    }
    if (req.method === 'GET' && url.pathname === '/api/setup/status') {
      return execFile('python', ['-c', 'import faster_whisper, sounddevice'], { timeout: 5000 }, (err) => {
        sendJson(res, 200, {
          micDepsReady: !err,
          installingMic: state.setup.installingMic,
          setupStatus: state.setup.status,
          setupMessage: state.setup.message,
          ffmpegAvailable: state.multistream.ffmpegAvailable,
          portableObsInstalled: fs.existsSync(PORTABLE_OBS_EXE),
          systemObsInstalled: fs.existsSync(SYSTEM_OBS_EXE)
        });
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/setup/install-mic') {
      if (micInstallProc) return sendJson(res, 200, state.setup);
      state.setup = { installingMic: true, status: 'installing', message: 'Installing faster-whisper & sounddevice...' };
      broadcast('setup_state', state.setup);
      micInstallProc = spawn('python', ['-m', 'pip', 'install', 'faster-whisper', 'sounddevice'], { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
      let lastLine = '';
      const onOut = (chunk) => {
        const lines = chunk.toString().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (lines.length) {
          lastLine = lines[lines.length - 1].slice(0, 120);
          state.setup.message = lastLine;
          broadcast('setup_state', state.setup);
        }
      };
      micInstallProc.stdout.on('data', onOut);
      micInstallProc.stderr.on('data', onOut);
      micInstallProc.on('error', (err) => {
        micInstallProc = null;
        state.setup = { installingMic: false, status: 'error', message: err?.message || 'Python/pip not found' };
        broadcast('setup_state', state.setup);
      });
      micInstallProc.on('close', (code) => {
        micInstallProc = null;
        state.setup = {
          installingMic: false,
          status: code === 0 ? 'ready' : 'error',
          message: code === 0 ? 'AI Mic Engine installed & ready!' : (lastLine || `pip exited with code ${code}`)
        };
        broadcast('setup_state', state.setup);
      });
      return sendJson(res, 200, state.setup);
    }
    if (req.method === 'GET' && url.pathname === '/api/devices/detect') {
      const forceRefresh = url.searchParams.get('refresh') === '1';
      if (!forceRefresh && devicesCache.data && Date.now() - devicesCache.ts < 15000) {
        return sendJson(res, 200, devicesCache.data);
      }
      const dshowP = new Promise((resolve) => {
        execFile('ffmpeg', ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { timeout: 4000 }, (_err, _stdout, stderr) => {
          const videoDevices = [];
          const audioDevices = [];
          for (const line of String(stderr || '').split(/\r?\n/)) {
            const vm = line.match(/"([^"]+)"\s+\(video\)/);
            if (vm && !videoDevices.includes(vm[1])) videoDevices.push(vm[1]);
            const am = line.match(/"([^"]+)"\s+\(audio\)/);
            if (am && !audioDevices.includes(am[1])) audioDevices.push(am[1]);
          }
          resolve({ videoDevices, audioDevices });
        });
      });
      const psCmd = "Add-Type -AssemblyName System.Windows.Forms; $m = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object { @{ name=$_.DeviceName; width=$_.Bounds.Width; height=$_.Bounds.Height; primary=$_.Primary } }); $w = @(Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.Trim().Length -gt 0 } | Select-Object -First 25 | ForEach-Object { @{ process=$_.ProcessName; title=$_.MainWindowTitle } }); @{ monitors=$m; windows=$w } | ConvertTo-Json -Compress";
      const winP = new Promise((resolve) => {
        execFile('powershell', ['-NoProfile', '-Command', psCmd], { timeout: 5000 }, (err, stdout) => {
          if (err) return resolve({ monitors: [], windows: [] });
          try {
            const j = JSON.parse(stdout);
            resolve({
              monitors: Array.isArray(j.monitors) ? j.monitors : (j.monitors ? [j.monitors] : []),
              windows: Array.isArray(j.windows) ? j.windows : (j.windows ? [j.windows] : [])
            });
          } catch {
            resolve({ monitors: [], windows: [] });
          }
        });
      });
      const [dshow, winInfo] = await Promise.all([dshowP, winP]);
      const payload = { ...winInfo, ...dshow };
      devicesCache = { ts: Date.now(), data: payload };
      return sendJson(res, 200, payload);
    }
    if (req.method === 'GET' && url.pathname === '/api/standalone/audio-devices') {
      return execFile('ffmpeg', ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { timeout: 5000 }, (_err, _stdout, stderr) => {
        const devices = [];
        for (const line of String(stderr || '').split(/\r?\n/)) {
          const m = line.match(/"([^"]+)"\s+\(audio\)/);
          if (m && !devices.includes(m[1])) devices.push(m[1]);
        }
        sendJson(res, 200, { devices });
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/obs/plugins') {
      const dirs = [
        'C:\\Program Files\\obs-studio\\obs-plugins\\64bit',
        path.join(process.env.APPDATA || '', 'obs-studio', 'plugins')
      ];
      const found = new Set();
      for (const d of dirs) {
        try {
          if (fs.existsSync(d)) {
            for (const entry of fs.readdirSync(d)) found.add(entry.toLowerCase());
          }
        } catch {}
      }
      const has = (needle) => [...found].some((f) => f.includes(needle));
      return sendJson(res, 200, {
        obsMultiRtmp: has('multi-rtmp'),
        aitumMultistream: has('aitum-multistream'),
        aitumVertical: has('vertical-canvas')
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/multistream/destinations') {
      const body = await readJsonBody(req);
      const platform = String(body.platform || 'custom').toLowerCase();
      const serverUrl = String(body.server || '').trim();
      const key = String(body.key || '').trim();
      const name = String(body.name || platform.toUpperCase()).trim().slice(0, 32);
      if (!isValidRtmpUrl(serverUrl) || !isValidStreamKey(key)) {
        return sendJson(res, 400, { error: 'Valid rtmp:// or rtmps:// URL and stream key (no spaces or |/[ ]) are required.' });
      }
      const dest = {
        id: body.id || `${platform}-${Date.now().toString(36)}`,
        name,
        platform,
        server: serverUrl,
        key,
        enabled: body.enabled !== false
      };
      const idx = config.destinations.findIndex((d) => d.id === dest.id);
      if (idx >= 0) config.destinations[idx] = dest;
      else config.destinations.push(dest);
      saveConfig(config);
      const masked = maskDestinations(config.destinations);
      broadcast('destinations', masked);
      return sendJson(res, 200, { ok: true, destinations: masked });
    }
    if (req.method === 'POST' && url.pathname === '/api/multistream/destinations/toggle') {
      const body = await readJsonBody(req);
      const dest = config.destinations.find((d) => d.id === body.id);
      if (!dest) return sendJson(res, 404, { error: 'Destination not found' });
      dest.enabled = !dest.enabled;
      saveConfig(config);
      const masked = maskDestinations(config.destinations);
      broadcast('destinations', masked);
      return sendJson(res, 200, { ok: true, destinations: masked });
    }
    if (req.method === 'POST' && url.pathname === '/api/multistream/destinations/delete') {
      const body = await readJsonBody(req);
      config.destinations = config.destinations.filter((d) => d.id !== body.id);
      saveConfig(config);
      const masked = maskDestinations(config.destinations);
      broadcast('destinations', masked);
      return sendJson(res, 200, { ok: true, destinations: masked });
    }
    if (req.method === 'POST' && url.pathname === '/api/multistream/test') {
      const body = await readJsonBody(req);
      const targets = Array.isArray(body.targets) && body.targets.length
        ? body.targets
        : config.destinations.filter((d) => d.enabled && d.server);
      if (!targets.length) {
        return sendJson(res, 400, { error: 'Add and enable at least one destination to test.' });
      }
      const results = await Promise.all(targets.map((t) => new Promise((resolve) => {
        const srv = String(t.server || '').trim();
        const name = String(t.name || t.platform || 'RTMP').slice(0, 32);
        if (!isValidRtmpUrl(srv)) {
          return resolve({ name, server: srv, reachable: false, latencyMs: null, error: 'Invalid RTMP URL' });
        }
        try {
          const u = new URL(srv);
          const port = Number(u.port || (u.protocol === 'rtmps:' ? 443 : 1935));
          const t0 = Date.now();
          const sock = net.createConnection({ host: u.hostname, port });
          sock.setTimeout(3000);
          sock.once('connect', () => {
            const latencyMs = Date.now() - t0;
            sock.destroy();
            resolve({ name, server: srv, host: u.hostname, port, reachable: true, latencyMs });
          });
          sock.once('timeout', () => { sock.destroy(); resolve({ name, server: srv, reachable: false, latencyMs: null, error: 'Timed out' }); });
          sock.once('error', (err) => { sock.destroy(); resolve({ name, server: srv, reachable: false, latencyMs: null, error: err?.code || 'Connect failed' }); });
        } catch {
          resolve({ name, server: srv, reachable: false, latencyMs: null, error: 'Invalid URL' });
        }
      })));
      const relayPort1935Free = await isPortFree(1935);
      return sendJson(res, 200, {
        ok: true,
        allReachable: results.every((r) => r.reachable),
        ffmpegAvailable: state.multistream.ffmpegAvailable,
        relayPort1935Free,
        results
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/multistream/start') {
      const active = config.destinations.filter((d) => d.enabled && d.server && d.key);
      if (active.length === 0) return sendJson(res, 400, { error: 'Add and enable at least one destination first.' });
      if (!state.obs.connected) return sendJson(res, 400, { error: 'Connect OBS Studio first.' });
      if (relayProc) { try { relayProc.kill(); } catch {} relayProc = null; }
      if (active.length === 1) {
        const t = active[0];
        await obs.call('SetStreamServiceSettings', {
          streamServiceType: 'rtmp_custom',
          streamServiceSettings: { server: t.server, key: t.key }
        });
        if (!state.obs.streaming) await obs.call('StartStream');
        state.multistream = { ...state.multistream, active: true, mode: 'direct-obs', targetsCount: 1, lastError: null };
      } else {
        if (!state.multistream.ffmpegAvailable) {
          return sendJson(res, 400, { error: 'FFmpeg not found on PATH for local multi-RTMP fan-out. Install FFmpeg or obs-multi-rtmp.' });
        }
        if (!(await isPortFree(1935))) {
          return sendJson(res, 400, { error: 'Local RTMP port 1935 is already in use by another app.' });
        }
        const teeTargets = active
          .map((d) => `[f=flv:onfail=ignore]${d.server.replace(/\/$/, '')}/${d.key}`)
          .join('|');
        const relayUrl = 'rtmp://127.0.0.1:1935/live';
        relayProc = spawn(
          'ffmpeg',
          ['-y', '-rw_timeout', '5000000', '-listen', '1', '-i', `${relayUrl}/hub`, '-c', 'copy', '-flvflags', 'no_duration_filesize', '-f', 'tee', teeTargets],
          { stdio: ['ignore', 'ignore', 'pipe'] }
        );
        relayProc.stderr.on('data', (chunk) => {
          const msg = chunk.toString();
          if (msg.toLowerCase().includes('error')) state.multistream.lastError = redactSecrets(msg.slice(-180));
        });
        relayProc.on('close', () => {
          relayProc = null;
          state.multistream.active = false;
          state.multistream.mode = 'idle';
          broadcast('multistream_state', state.multistream);
        });
        await obs.call('SetStreamServiceSettings', {
          streamServiceType: 'rtmp_custom',
          streamServiceSettings: { server: relayUrl, key: 'hub' }
        });
        await new Promise((r) => setTimeout(r, 800));
        if (!state.obs.streaming) await obs.call('StartStream');
        state.multistream = { ...state.multistream, active: true, mode: 'ffmpeg-copy-tee', targetsCount: active.length, lastError: null };
      }
      await refreshObsState();
      broadcast('multistream_state', state.multistream);
      return sendJson(res, 200, state.multistream);
    }
    if (req.method === 'POST' && url.pathname === '/api/multistream/stop') {
      if (state.obs.connected && state.obs.streaming) {
        try { await obs.call('StopStream'); } catch {}
      }
      if (relayProc) { try { relayProc.kill(); } catch {} relayProc = null; }
      state.multistream = { ...state.multistream, active: false, mode: 'idle', targetsCount: 0 };
      await refreshObsState();
      broadcast('multistream_state', state.multistream);
      return sendJson(res, 200, state.multistream);
    }
    if (req.method === 'POST' && url.pathname === '/api/standalone/start') {
      const body = await readJsonBody(req);
      const active = config.destinations.filter((d) => d.enabled && isValidRtmpUrl(d.server) && isValidStreamKey(d.key));
      if (active.length === 0) return sendJson(res, 400, { error: 'Add and enable at least one destination first.' });
      if (!state.multistream.ffmpegAvailable) {
        return sendJson(res, 400, { error: 'FFmpeg is required on PATH for built-in standalone streaming.' });
      }
      if (standaloneProc) { try { standaloneProc.kill(); } catch {} standaloneProc = null; }
      const resStr = /^\d+x\d+$/.test(String(body.resolution || '')) ? String(body.resolution) : '1920x1080';
      const [w, h] = resStr.split('x').map(Number);
      const fps = Math.max(24, Math.min(120, Number(body.fps || 60)));
      const bitrateKbps = Math.max(1500, Math.min(50000, Number(body.bitrateKbps || recommendedBitrateKbps(h, fps))));
      const encoder = availableEncoders.includes(body.encoder) ? body.encoder : bestEncoder;
      const audioDevice = String(body.audioDevice || '').replace(/["\r\n]/g, '').trim();
      const disp = await detectPrimaryDisplay();
      const nativeMatch = encoder === 'h264_nvenc' && w === disp.width && h === disp.height;
      const filterGraph = nativeMatch
        ? `ddagrab=framerate=${fps}:draw_mouse=1[v]`
        : `ddagrab=framerate=${fps}:draw_mouse=1,hwdownload,format=bgra,scale=${w}:${h}:flags=fast_bilinear,format=yuv420p[v]`;
      const encFlags = encoder === 'h264_nvenc'
        ? ['-preset', 'p4', '-tune', 'll', '-rc', 'cbr']
        : encoder === 'h264_amf'
          ? ['-quality', 'speed', '-rc', 'cbr']
          : encoder === 'h264_qsv'
            ? ['-preset', 'veryfast']
            : ['-preset', 'ultrafast', '-tune', 'zerolatency'];
      const teeTargets = active
        .map((d) => `[f=flv:onfail=ignore]${d.server.replace(/\/$/, '')}/${d.key}`)
        .join('|');
      const args = [
        '-y',
        ...(audioDevice ? ['-f', 'dshow', '-i', `audio=${audioDevice}`] : ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100']),
        '-filter_complex', filterGraph,
        '-map', '[v]', '-map', '0:a',
        '-c:v', encoder,
        ...encFlags,
        '-b:v', `${bitrateKbps}k`, '-maxrate', `${bitrateKbps}k`, '-bufsize', `${bitrateKbps * 2}k`,
        '-g', String(fps * 2),
        '-c:a', 'aac', '-b:a', '160k',
        '-rw_timeout', '5000000', '-flvflags', 'no_duration_filesize',
        '-f', 'tee', teeTargets
      ];
      standaloneProc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      standaloneProc.stderr.on('data', (chunk) => {
        const msg = chunk.toString();
        if (msg.toLowerCase().includes('error')) state.standalone.lastError = redactSecrets(msg.slice(-180));
      });
      standaloneProc.on('close', () => {
        standaloneProc = null;
        state.standalone.active = false;
        broadcast('standalone_state', state.standalone);
      });
      state.standalone = { active: true, targetsCount: active.length, resolution: resStr, fps, encoder, audioDevice, lastError: null };
      broadcast('standalone_state', state.standalone);
      return sendJson(res, 200, state.standalone);
    }
    if (req.method === 'POST' && url.pathname === '/api/standalone/stop') {
      if (standaloneProc) { try { standaloneProc.kill(); } catch {} standaloneProc = null; }
      state.standalone.active = false;
      state.standalone.targetsCount = 0;
      broadcast('standalone_state', state.standalone);
      return sendJson(res, 200, state.standalone);
    }
    if (req.method === 'GET' && url.pathname === '/api/system/display') {
      return sendJson(res, 200, await detectPrimaryDisplay());
    }
    if (req.method === 'GET' && url.pathname === '/api/wizard/auto-optimize') {
      const cpus = os.cpus() || [];
      const [display, nvenc, netSpeed] = await Promise.all([
        detectPrimaryDisplay(),
        checkNvencAvailable(),
        runUploadSpeedTest()
      ]);
      const uploadMbps = netSpeed.uploadMbps ?? 12;
      let resolution = '1920x1080';
      let fps = 60;
      let bitrateKbps = 6000;
      if (uploadMbps < 8) {
        resolution = '1280x720';
        fps = 30;
        bitrateKbps = 3000;
      } else if (uploadMbps < 14) {
        resolution = '1920x1080';
        fps = 60;
        bitrateKbps = 5500;
      }
      const maxPlatforms = Math.max(1, Math.min(4, Math.floor(uploadMbps / 6) || 1));
      const encoder = bestEncoder;
      const engineMode = 'obs';
      return sendJson(res, 200, {
        hardware: {
          cpuModel: (cpus[0]?.model || 'Unknown CPU').trim(),
          cpuCores: cpus.length,
          ramGb: Math.round(os.totalmem() / (1024 ** 3)),
          display: `${display.width}x${display.height}`,
          nvenc,
          bestEncoder,
          availableEncoders,
          obsAvailable: Boolean(resolveObsPath())
        },
        network: netSpeed,
        recommendation: {
          resolution,
          fps,
          bitrateKbps,
          encoder,
          maxPlatforms,
          engineMode
        }
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/wizard/apply') {
      const body = await readJsonBody(req);
      if (body.engineMode && ['standalone', 'obs'].includes(body.engineMode)) {
        config.preferences.engineMode = body.engineMode;
      }
      config.preferences.wizardCompleted = true;
      saveConfig(config);
      if (body.resolution && /^\d+x\d+$/.test(body.resolution)) state.standalone.resolution = body.resolution;
      if (body.fps) state.standalone.fps = Number(body.fps);
      if (body.encoder) state.standalone.encoder = body.encoder;
      if (state.obs.connected && !state.obs.streaming && !state.obs.recording && body.resolution) {
        const [ow, oh] = String(body.resolution).split('x').map(Number);
        const disp = await detectPrimaryDisplay();
        try {
          await obs.call('SetVideoSettings', {
            baseWidth: disp.width,
            baseHeight: disp.height,
            outputWidth: ow,
            outputHeight: oh,
            fpsNumerator: Number(body.fps || 60),
            fpsDenominator: 1
          });
        } catch {}
      }
      broadcast('preferences', config.preferences);
      broadcast('standalone_state', state.standalone);
      return sendJson(res, 200, { ok: true, preferences: config.preferences, standalone: state.standalone });
    }

    if (req.method === 'POST' && url.pathname === '/api/obs/launch') return sendJson(res, 200, await launchObsBackend());
    if (req.method === 'POST' && url.pathname === '/api/obs/connect') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await connectObs(body.url, body.password));
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/disconnect') {
      await obs.disconnect();
      state.obs.connected = false;
      broadcast('obs_state', state.obs);
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/scene') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('SetCurrentProgramScene', { sceneName: body.sceneName });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/scene/create') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const sceneName = String(body.sceneName || '').trim();
      if (!sceneName) return sendJson(res, 400, { error: 'Scene name required' });
      try {
        await obs.call('CreateScene', { sceneName });
      } catch (err) {
        if (/already exists/i.test(err?.message || '')) {
          return sendJson(res, 400, { error: 'Scene already exists' });
        }
        return sendJson(res, 400, { error: err?.message || 'Failed to create scene' });
      }
      await obs.call('SetCurrentProgramScene', { sceneName });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/scene/starter') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      return sendJson(res, 200, await createStarterScenes());
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/transition') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      if (body.transitionName) await obs.call('SetCurrentSceneTransition', { transitionName: body.transitionName });
      if (body.durationMs) await obs.call('SetCurrentSceneTransitionDuration', { transitionDuration: Number(body.durationMs) });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source/add') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const spec = SOURCE_KINDS[body.kind];
      if (!spec) return sendJson(res, 400, { error: 'Unknown source preset' });
      const sceneName = body.sceneName || state.obs.currentScene;
      const sourceName = String(body.sourceName || `${body.kind}-${Date.now().toString().slice(-3)}`).trim();
      try {
        await obs.call('CreateInput', {
          sceneName,
          inputName: sourceName,
          inputKind: spec.obsKind,
          inputSettings: { ...spec.settings, ...(body.settings || {}) },
          sceneItemEnabled: true
        });
      } catch (err) {
        if (/already exists/i.test(err?.message || '')) {
          await obs.call('CreateInput', {
            sceneName,
            inputName: `${sourceName}-${Date.now().toString().slice(-3)}`,
            inputKind: spec.obsKind,
            inputSettings: { ...spec.settings, ...(body.settings || {}) },
            sceneItemEnabled: true
          });
        } else {
          return sendJson(res, 400, { error: err?.message || 'Failed to add source' });
        }
      }
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source-toggle') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('SetSceneItemEnabled', {
        sceneName: body.sceneName || state.obs.currentScene,
        sceneItemId: Number(body.sceneItemId),
        sceneItemEnabled: Boolean(body.enabled)
      });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source-lock') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('SetSceneItemLocked', {
        sceneName: body.sceneName || state.obs.currentScene,
        sceneItemId: Number(body.sceneItemId),
        sceneItemLocked: Boolean(body.locked)
      });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source-remove') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('RemoveSceneItem', {
        sceneName: body.sceneName || state.obs.currentScene,
        sceneItemId: Number(body.sceneItemId)
      });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/audio/mute') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('ToggleInputMute', { inputName: body.inputName });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source/transform') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const sceneName = body.sceneName || state.obs.currentScene;
      const sceneItemId = Number(body.sceneItemId);
      const { sceneItemTransform: cur } = await obs.call('GetSceneItemTransform', { sceneName, sceneItemId });
      const next = {};
      if (body.fitToScreen && cur.sourceWidth > 0 && cur.sourceHeight > 0) {
        const sx = 1920 / cur.sourceWidth;
        const sy = 1080 / cur.sourceHeight;
        const s = Math.min(sx, sy);
        next.scaleX = s; next.scaleY = s;
        next.positionX = (1920 - cur.sourceWidth * s) / 2;
        next.positionY = (1080 - cur.sourceHeight * s) / 2;
      } else if (body.center && cur.sourceWidth > 0) {
        const w = cur.sourceWidth * (cur.scaleX || 1);
        const h = cur.sourceHeight * (cur.scaleY || 1);
        next.positionX = (1920 - w) / 2;
        next.positionY = (1080 - h) / 2;
      } else if (body.reset) {
        next.positionX = 0; next.positionY = 0; next.scaleX = 1; next.scaleY = 1; next.rotation = 0;
      } else {
        if (body.positionX !== undefined) next.positionX = Number(body.positionX);
        if (body.positionY !== undefined) next.positionY = Number(body.positionY);
        if (body.scaleX !== undefined) next.scaleX = Math.max(0.05, Math.min(4, Number(body.scaleX)));
        if (body.scaleY !== undefined) next.scaleY = Math.max(0.05, Math.min(4, Number(body.scaleY)));
      }
      await obs.call('SetSceneItemTransform', { sceneName, sceneItemId, sceneItemTransform: next });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/source/reorder') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('SetSceneItemIndex', {
        sceneName: body.sceneName || state.obs.currentScene,
        sceneItemId: Number(body.sceneItemId),
        sceneItemIndex: Math.max(0, Number(body.sceneItemIndex || 0))
      });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/audio/filter') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const presets = {
        rnnoise: { name: 'LiveGoblin RNNoise', kind: 'noise_suppress_filter_v2', settings: { method: 'rnnoise' } },
        limiter: { name: 'LiveGoblin Limiter', kind: 'limiter_filter', settings: { threshold: -3.0, release_time: 60 } },
        gain: { name: 'LiveGoblin +6dB', kind: 'gain_filter', settings: { db: 6.0 } }
      };
      const spec = presets[body.preset];
      if (!spec) return sendJson(res, 400, { error: 'Unknown audio filter preset' });
      try {
        await obs.call('CreateSourceFilter', {
          sourceName: body.inputName,
          filterName: spec.name,
          filterKind: spec.kind,
          filterSettings: spec.settings
        });
      } catch (err) {
        if (/already exists/i.test(err?.message || '')) {
          await obs.call('SetSourceFilterEnabled', { sourceName: body.inputName, filterName: spec.name, filterEnabled: true });
        } else {
          return sendJson(res, 400, { error: err?.message || 'Filter failed' });
        }
      }
      return sendJson(res, 200, { ok: true, filter: spec.name });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/replay/toggle') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      try {
        await obs.call('ToggleReplayBuffer');
        await refreshObsState();
        return sendJson(res, 200, state.obs);
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || 'Replay buffer not enabled in OBS Output settings' });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/replay/save') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      try {
        await obs.call('SaveReplayBuffer');
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || 'Start Replay Buffer first' });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/audio/volume') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const mul = Math.max(0, Math.min(1, Number(body.volumeMul ?? 1)));
      await obs.call('SetInputVolume', { inputName: body.inputName, inputVolumeMul: mul });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'GET' && url.pathname === '/api/obs/settings') {
      if (!state.obs.connected) return sendJson(res, 200, { connected: false });
      const [video, stream] = await Promise.all([
        obs.call('GetVideoSettings'),
        obs.call('GetStreamServiceSettings')
      ]);
      return sendJson(res, 200, {
        connected: true,
        video: {
          baseWidth: video.baseWidth,
          baseHeight: video.baseHeight,
          outputWidth: video.outputWidth,
          outputHeight: video.outputHeight,
          fps: Math.round((video.fpsNumerator || 60) / (video.fpsDenominator || 1))
        },
        stream: {
          serviceType: stream.streamServiceType,
          server: stream.streamServiceSettings?.server || '',
          hasKey: Boolean(stream.streamServiceSettings?.key)
        }
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/settings/video') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      if (state.obs.streaming || state.obs.recording) {
        return sendJson(res, 400, { error: 'Stop streaming/recording before changing video resolution.' });
      }
      let settings = body.preset ? VIDEO_PRESETS[body.preset] : null;
      if (!settings && body.outputWidth && body.outputHeight) {
        settings = {
          baseWidth: Number(body.baseWidth || body.outputWidth),
          baseHeight: Number(body.baseHeight || body.outputHeight),
          outputWidth: Number(body.outputWidth),
          outputHeight: Number(body.outputHeight),
          fpsNumerator: Number(body.fps || 60),
          fpsDenominator: 1
        };
      }
      if (!settings) return sendJson(res, 400, { error: 'Provide a valid preset or custom scaling dimensions.' });
      await obs.call('SetVideoSettings', settings);
      return sendJson(res, 200, {
        ok: true,
        settings,
        recommendedBitrateKbps: recommendedBitrateKbps(settings.outputHeight, settings.fpsNumerator)
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/settings/stream') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const srv = String(body.server || '').trim();
      const key = String(body.key || '').trim();
      if (!isValidRtmpUrl(srv) || !isValidStreamKey(key)) {
        return sendJson(res, 400, { error: 'Invalid RTMP server URL or stream key.' });
      }
      await obs.call('SetStreamServiceSettings', {
        streamServiceType: 'rtmp_custom',
        streamServiceSettings: { server: srv, key }
      });
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/obs/preview') {
      const targetScene = url.searchParams.get('scene') || state.obs.currentScene;
      if (!state.obs.connected || !targetScene) return sendJson(res, 200, { imageData: null });
      try {
        const shot = await obs.call('GetSourceScreenshot', {
          sourceName: targetScene,
          imageFormat: 'jpeg',
          imageWidth: 854,
          imageCompressionQuality: 60
        });
        return sendJson(res, 200, { imageData: shot.imageData || null });
      } catch {
        return sendJson(res, 200, { imageData: null });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/obs/diagnostics') {
      let previewLatencyMs = null;
      if (state.obs.connected && state.obs.currentScene) {
        const t0 = Date.now();
        try {
          await obs.call('GetSourceScreenshot', {
            sourceName: state.obs.currentScene,
            imageFormat: 'jpeg',
            imageWidth: 854,
            imageCompressionQuality: 60
          });
          previewLatencyMs = Date.now() - t0;
        } catch {}
      }
      return sendJson(res, 200, {
        connected: state.obs.connected,
        fps: state.obs.fps || 0,
        frameTimeMs: state.obs.frameTimeMs || 0,
        cpuUsage: state.obs.cpuUsage || 0,
        skippedFrames: state.obs.skippedFrames || 0,
        currentScene: state.obs.currentScene,
        scenesCount: (state.obs.scenes || []).length,
        sourcesCount: (state.obs.sources || []).length,
        audioInputsCount: (state.obs.audioInputs || []).length,
        previewLatencyMs
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/dual/setup') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const vScene = config.preferences.verticalScene || 'Vertical Live (9:16)';
      try { await obs.call('CreateScene', { sceneName: vScene }); } catch {}
      try {
        await obs.call('CreateInput', {
          sceneName: vScene,
          inputName: 'LiveGoblin Vertical Overlay',
          inputKind: 'browser_source',
          inputSettings: {
            url: `http://127.0.0.1:${PORT}/overlay?layout=9x16`,
            width: 1080,
            height: 1920
          },
          sceneItemEnabled: true
        });
      } catch {}
      config.preferences.dualOutput = true;
      config.preferences.verticalScene = vScene;
      saveConfig(config);
      await refreshObsState();
      broadcast('preferences', config.preferences);
      return sendJson(res, 200, { ok: true, obs: state.obs, preferences: config.preferences });
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/studio-mode') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('SetStudioModeEnabled', { studioModeEnabled: Boolean(body.enabled) });
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/studio-transition') {
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      await obs.call('TriggerStudioModeTransition');
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/obs/action') {
      const body = await readJsonBody(req);
      if (!state.obs.connected) return sendJson(res, 400, { error: 'OBS not connected' });
      const actionMap = {
        toggleStream: 'ToggleStream',
        toggleRecord: 'ToggleRecord',
        toggleVirtualCam: 'ToggleVirtualCam'
      };
      const cmd = actionMap[body.action];
      if (!cmd) return sendJson(res, 400, { error: 'Unknown OBS action' });
      const wasStreaming = state.obs.streaming;
      await obs.call(cmd);
      if (body.action === 'toggleStream' && !wasStreaming && config.preferences.autoRecordOnLive && !state.obs.recording) {
        try { await obs.call('StartRecord'); } catch {}
      }
      await refreshObsState();
      return sendJson(res, 200, state.obs);
    }
    if (req.method === 'POST' && url.pathname === '/api/hub/preferences') {
      const body = await readJsonBody(req);
      if (body.confirmGoLive !== undefined) config.preferences.confirmGoLive = Boolean(body.confirmGoLive);
      if (body.autoRecordOnLive !== undefined) config.preferences.autoRecordOnLive = Boolean(body.autoRecordOnLive);
      if (body.dualOutput !== undefined) config.preferences.dualOutput = Boolean(body.dualOutput);
      if (body.engineMode && ['standalone', 'obs'].includes(body.engineMode)) config.preferences.engineMode = body.engineMode;
      if (body.wizardCompleted !== undefined) config.preferences.wizardCompleted = Boolean(body.wizardCompleted);
      if (body.gameMode !== undefined) {
        config.preferences.gameMode = Boolean(body.gameMode);
        resetStatsTimer();
      }
      if (body.verticalScene !== undefined) config.preferences.verticalScene = String(body.verticalScene || 'Vertical Live (9:16)').trim();
      if (body.mobileLayout !== undefined && ['compact', 'split', 'full'].includes(body.mobileLayout)) {
        config.preferences.mobileLayout = body.mobileLayout;
      }
      saveConfig(config);
      broadcast('preferences', config.preferences);
      return sendJson(res, 200, config.preferences);
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const body = await readJsonBody(req);
      const platform = body.platform || body.type || 'chat';
      const user = body.user || body.chatname || 'Viewer';
      const text = body.text || body.chatmessage || '';
      const eventType = String(body.event || body.eventType || '').trim();
      if (ALERT_EVENT_RE.test(eventType)) {
        const alert = pushAlert({ type: eventType, platform, user, detail: text || eventType });
        return sendJson(res, 200, { ok: true, alert });
      }
      const entry = pushMessage({ platform, user, text, isAI: Boolean(body.isAI) });
      return sendJson(res, 200, { ok: true, message: entry });
    }
    if (req.method === 'POST' && url.pathname === '/api/overlay/pin') {
      const body = await readJsonBody(req);
      state.pinnedMessage = body && body.text ? {
        id: body.id || `pin-${Date.now()}`,
        platform: String(body.platform || 'chat').toLowerCase(),
        user: String(body.user || 'Viewer').slice(0, 40),
        text: String(body.text).slice(0, 320),
        isAI: Boolean(body.isAI),
        persona: body.persona || null
      } : null;
      broadcast('pinned_message', state.pinnedMessage);
      return sendJson(res, 200, { ok: true, pinnedMessage: state.pinnedMessage });
    }
    if (req.method === 'POST' && url.pathname === '/api/overlay/goal') {
      const body = await readJsonBody(req);
      state.goal = {
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : state.goal.enabled,
        title: String(body.title ?? state.goal.title).slice(0, 40),
        current: Math.max(0, Number(body.current ?? state.goal.current) || 0),
        target: Math.max(1, Number(body.target ?? state.goal.target) || 100)
      };
      broadcast('goal_state', state.goal);
      return sendJson(res, 200, state.goal);
    }
    if (req.method === 'POST' && url.pathname === '/api/overlay/poll') {
      const body = await readJsonBody(req);
      state.poll = {
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : state.poll.enabled,
        question: String(body.question ?? state.poll.question).trim().slice(0, 80) || state.poll.question || 'Quick Poll?',
        opt1: String(body.opt1 ?? state.poll.opt1).trim().slice(0, 30) || state.poll.opt1 || 'Option 1',
        opt2: String(body.opt2 ?? state.poll.opt2).trim().slice(0, 30) || state.poll.opt2 || 'Option 2',
        votes1: body.reset ? 0 : Math.max(0, Number(body.votes1 ?? state.poll.votes1) || 0),
        votes2: body.reset ? 0 : Math.max(0, Number(body.votes2 ?? state.poll.votes2) || 0)
      };
      broadcast('poll_state', state.poll);
      return sendJson(res, 200, state.poll);
    }
    if (req.method === 'POST' && url.pathname === '/api/overlay/theme') {
      const body = await readJsonBody(req);
      if (body.theme && ['glass', 'neon', 'minimal', 'broadcast'].includes(body.theme)) config.overlayTheme.theme = body.theme;
      if (body.accent && /^#[0-9a-f]{6}$/i.test(String(body.accent).trim())) {
        config.overlayTheme.accent = String(body.accent).trim();
      } else if (!/^#[0-9a-f]{6}$/i.test(String(config.overlayTheme.accent || ''))) {
        config.overlayTheme.accent = '#31c4a8';
      }
      if (body.fontSize && ['sm', 'md', 'lg'].includes(body.fontSize)) config.overlayTheme.fontSize = body.fontSize;
      if (body.opacity !== undefined) config.overlayTheme.opacity = Math.max(20, Math.min(100, Number(body.opacity)));
      if (body.showChat !== undefined) config.overlayTheme.showChat = Boolean(body.showChat);
      if (body.showLiveBadge !== undefined) config.overlayTheme.showLiveBadge = Boolean(body.showLiveBadge);
      if (body.chatPos && ['bottom-left', 'bottom-right', 'top-left'].includes(body.chatPos)) config.overlayTheme.chatPos = body.chatPos;
      if (body.scale !== undefined) config.overlayTheme.scale = Math.max(80, Math.min(125, Number(body.scale) || 100));
      saveConfig(config);
      broadcast('overlay_theme', config.overlayTheme);
      return sendJson(res, 200, config.overlayTheme);
    }
    if (req.method === 'POST' && url.pathname === '/api/overlay/test-widgets') {
      const viewerMsg = pushMessage({ platform: 'tiktok', user: 'TestViewer', text: '1 — This overlay looks super clean!' });
      const aiMsg = await triggerAiBanter({ force: true, personaId: 'nova' });
      state.goal = { enabled: true, title: state.goal.title || 'Follower Goal', current: 42, target: 100 };
      state.poll = { enabled: true, question: 'Do we clutch this?', opt1: 'Yes (1)', opt2: 'No (2)', votes1: 7, votes2: 2 };
      state.pinnedMessage = viewerMsg;
      broadcast('goal_state', state.goal);
      broadcast('poll_state', state.poll);
      broadcast('pinned_message', state.pinnedMessage);
      pushAlert({ type: 'sub', platform: 'youtube', user: 'CeeDog100', detail: 'subscribed' });
      pushAlert({ type: 'follow', platform: 'tiktok', user: 'Alex', detail: 'followed & liked' });
      return sendJson(res, 200, { ok: true, viewerMsg, aiMsg, goal: state.goal, poll: state.poll });
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/speech') {
      const body = await readJsonBody(req);
      const transcript = String(body.text || '').trim();
      if (transcript) {
        const clean = transcript.slice(0, 300);
        state.speechContext.push(clean);
        if (state.speechContext.length > 10) state.speechContext.shift();
        state.mic.lastTranscript = clean;
        state.lastSpeechAt = Date.now();
        broadcast('mic_state', state.mic);
      }
      return sendJson(res, 200, { ok: true, buffered: state.speechContext.length, lastTranscript: state.mic.lastTranscript });
    }
    if (req.method === 'GET' && url.pathname === '/api/mic/devices') {
      return execFile('python', [path.join(__dirname, 'mic_listener.py'), '--list-devices'], { timeout: 8000 }, (err, stdout) => {
        if (err) return sendJson(res, 500, { devices: [], error: err.message });
        try { return sendJson(res, 200, JSON.parse(stdout)); } catch { return sendJson(res, 200, { devices: [] }); }
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/mic/start') {
      const body = await readJsonBody(req);
      if (micProc) return sendJson(res, 200, state.mic);
      const model = String(body.model || state.mic.model || 'base.en');
      const args = [path.join(__dirname, 'mic_listener.py'), '--hub-url', `http://127.0.0.1:${PORT}`, '--model', model];
      if (body.device !== undefined && body.device !== '' && body.device !== null) {
        args.push('--device', String(body.device));
      }
      state.mic = { running: true, status: 'starting', model, lastTranscript: state.mic.lastTranscript, lastError: null };
      broadcast('mic_state', state.mic);
      micProc = spawn('python', args, { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
      let buf = '';
      micProc.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          try {
            const ev = JSON.parse(line.trim());
            if (ev.event === 'loading_model') state.mic.status = 'loading_model';
            else if (ev.event === 'listening') state.mic.status = 'listening';
            else if (ev.event === 'heard') state.mic.lastTranscript = ev.text;
            else if (ev.event === 'error') state.mic.lastError = ev.message;
            broadcast('mic_state', state.mic);
          } catch {}
        }
      });
      micProc.stderr.on('data', (chunk) => {
        const msg = chunk.toString().trim();
        if (msg && !state.mic.lastError && /(error|exception|traceback|failed)/i.test(msg)) {
          state.mic.lastError = msg.slice(-200);
        }
      });
      micProc.on('error', (err) => {
        micProc = null;
        state.mic.running = false;
        state.mic.status = 'stopped';
        state.mic.lastError = err?.message || 'Python not found on PATH';
        broadcast('mic_state', state.mic);
      });
      micProc.on('close', () => {
        micProc = null;
        state.mic.running = false;
        state.mic.status = 'stopped';
        broadcast('mic_state', state.mic);
      });
      return sendJson(res, 200, state.mic);
    }
    if (req.method === 'POST' && url.pathname === '/api/mic/stop') {
      if (micProc) {
        micProc.kill();
        micProc = null;
      }
      state.mic.running = false;
      state.mic.status = 'stopped';
      broadcast('mic_state', state.mic);
      return sendJson(res, 200, state.mic);
    }
    if (req.method === 'POST' && url.pathname === '/api/ssn/connect') {
      const body = await readJsonBody(req);
      const targetUrl = String(body.url || '').trim();
      if (!/^wss?:\/\/[^\s]+$/i.test(targetUrl)) {
        return sendJson(res, 400, { error: 'Valid ws:// or wss:// WebSocket URL required' });
      }
      if (ssnWs) { try { ssnWs.close(); } catch {} ssnWs = null; }
      config.ssnUrl = targetUrl;
      saveConfig(config);
      state.ssn = { connected: false, url: targetUrl, lastError: null };
      try {
        ssnWs = new WebSocket(targetUrl);
        ssnWs.on('open', () => {
          state.ssn.connected = true;
          state.ssn.lastError = null;
          broadcast('ssn_state', state.ssn);
        });
        ssnWs.on('message', (raw) => {
          try {
            const msg = JSON.parse(raw.toString());
            const text = msg.chatmessage || msg.text || '';
            const evType = String(msg.event || msg.donation ? 'donation' : (msg.type || '')).trim();
            if (ALERT_EVENT_RE.test(evType) || msg.hasDonation) {
              pushAlert({
                type: msg.hasDonation ? 'gift' : evType,
                platform: msg.type || msg.platform || 'stream',
                user: msg.chatname || msg.user || 'Viewer',
                detail: msg.hasDonation || text || evType
              });
            } else if (text) {
              pushMessage({
                platform: msg.type || msg.platform || 'chat',
                user: msg.chatname || msg.user || 'Viewer',
                text
              });
            }
          } catch {}
        });
        ssnWs.on('error', (err) => {
          state.ssn.connected = false;
          state.ssn.lastError = err?.message || 'SSN WebSocket error';
          broadcast('ssn_state', state.ssn);
        });
        ssnWs.on('close', () => {
          state.ssn.connected = false;
          broadcast('ssn_state', state.ssn);
        });
      } catch (err) {
        state.ssn.lastError = err?.message || 'Invalid SSN WebSocket URL';
      }
      broadcast('ssn_state', state.ssn);
      return sendJson(res, 200, state.ssn);
    }
    if (req.method === 'POST' && url.pathname === '/api/ssn/disconnect') {
      if (ssnWs) { try { ssnWs.close(); } catch {} ssnWs = null; }
      state.ssn.connected = false;
      broadcast('ssn_state', state.ssn);
      return sendJson(res, 200, state.ssn);
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/twitch/connect') {
      const body = await readJsonBody(req);
      const ch = String(body.channel || '').trim().replace(/^#/, '').toLowerCase();
      if (!ch || !/^[a-z0-9_]{1,32}$/.test(ch)) {
        return sendJson(res, 400, { error: 'Valid Twitch channel name required' });
      }
      if (twitchWs) { try { twitchWs.close(); } catch {} twitchWs = null; }
      config.channels.twitch = ch;
      saveConfig(config);
      state.chatBridge = { twitchConnected: false, twitchChannel: ch, lastError: null };
      try {
        twitchWs = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
        twitchWs.on('open', () => {
          twitchWs.send('PASS SCHMOOPIIE\r\n');
          twitchWs.send(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}\r\n`);
          twitchWs.send(`JOIN #${ch}\r\n`);
          state.chatBridge.twitchConnected = true;
          state.chatBridge.lastError = null;
          broadcast('chat_bridge', state.chatBridge);
        });
        twitchWs.on('message', (raw) => {
          const lines = raw.toString().split('\r\n');
          for (const line of lines) {
            if (!line) continue;
            if (line.startsWith('PING ')) {
              try { twitchWs.send('PONG :tmi.twitch.tv\r\n'); } catch {}
              continue;
            }
            const m = line.match(/^:([^!]+)![^ ]+ PRIVMSG #[^ ]+ :(.+)$/);
            if (m) {
              pushMessage({ platform: 'twitch', user: m[1], text: m[2] });
            }
          }
        });
        twitchWs.on('error', (err) => {
          state.chatBridge.twitchConnected = false;
          state.chatBridge.lastError = err?.message || 'Twitch IRC error';
          broadcast('chat_bridge', state.chatBridge);
        });
        twitchWs.on('close', () => {
          state.chatBridge.twitchConnected = false;
          broadcast('chat_bridge', state.chatBridge);
        });
      } catch (err) {
        state.chatBridge.lastError = err?.message || 'Twitch connection failed';
      }
      broadcast('chat_bridge', state.chatBridge);
      return sendJson(res, 200, state.chatBridge);
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/twitch/disconnect') {
      if (twitchWs) { try { twitchWs.close(); } catch {} twitchWs = null; }
      state.chatBridge.twitchConnected = false;
      broadcast('chat_bridge', state.chatBridge);
      return sendJson(res, 200, state.chatBridge);
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/kick/connect') {
      const body = await readJsonBody(req);
      const slug = String(body.channel || '').trim().replace(/^@/, '').toLowerCase();
      if (!slug || !/^[a-z0-9_-]{1,40}$/.test(slug)) {
        return sendJson(res, 400, { error: 'Valid Kick channel slug required' });
      }
      if (kickWs) { try { kickWs.close(); } catch {} kickWs = null; }
      config.channels.kick = slug;
      saveConfig(config);
      state.chatBridge.kickChannel = slug;
      state.chatBridge.kickConnected = false;
      state.chatBridge.lastError = null;
      try {
        const metaRes = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
          headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
        });
        if (!metaRes.ok) throw new Error(`Kick channel lookup HTTP ${metaRes.status}`);
        const meta = await metaRes.json();
        const chatroomId = meta?.chatroom?.id;
        if (!chatroomId) throw new Error('Kick chatroom ID not found');
        if (meta?.livestream?.viewer_count !== undefined) {
          state.viewers.kick = Number(meta.livestream.viewer_count || 0);
          state.viewers.total = state.viewers.twitch + state.viewers.kick + state.viewers.youtube;
          broadcast('viewers_state', state.viewers);
        }
        kickWs = new WebSocket('wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.4.0&flash=false');
        kickWs.on('open', () => {
          kickWs.send(JSON.stringify({ event: 'pusher:subscribe', data: { auth: '', channel: `chatrooms.${chatroomId}.v2` } }));
          state.chatBridge.kickConnected = true;
          broadcast('chat_bridge', state.chatBridge);
        });
        kickWs.on('message', (raw) => {
          try {
            const pkt = JSON.parse(raw.toString());
            if (pkt.event === 'App\\Events\\ChatMessageEvent') {
              const d = typeof pkt.data === 'string' ? JSON.parse(pkt.data) : pkt.data;
              if (d?.content) pushMessage({ platform: 'kick', user: d.sender?.username || 'KickUser', text: d.content });
            }
          } catch {}
        });
        kickWs.on('error', (err) => {
          state.chatBridge.kickConnected = false;
          state.chatBridge.lastError = err?.message || 'Kick WebSocket error';
          broadcast('chat_bridge', state.chatBridge);
        });
        kickWs.on('close', () => {
          state.chatBridge.kickConnected = false;
          broadcast('chat_bridge', state.chatBridge);
        });
      } catch (err) {
        state.chatBridge.lastError = err?.message || 'Kick connect failed';
      }
      broadcast('chat_bridge', state.chatBridge);
      return sendJson(res, 200, state.chatBridge);
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/kick/disconnect') {
      if (kickWs) { try { kickWs.close(); } catch {} kickWs = null; }
      state.chatBridge.kickConnected = false;
      broadcast('chat_bridge', state.chatBridge);
      return sendJson(res, 200, state.chatBridge);
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/youtube/connect') {
      const body = await readJsonBody(req);
      const raw = String(body.videoId || '').trim();
      const m = raw.match(/(?:v=|youtu\.be\/|live\/)?([A-Za-z0-9_-]{11})/);
      if (!m) return sendJson(res, 400, { error: 'Valid YouTube Live video URL or 11-char video ID required' });
      const vid = m[1];
      if (ytTimer) { clearInterval(ytTimer); ytTimer = null; }
      config.channels.youtube = vid;
      saveConfig(config);
      state.chatBridge.youtubeVideoId = vid;
      state.chatBridge.youtubeConnected = true;
      state.chatBridge.lastError = null;
      broadcast('chat_bridge', state.chatBridge);
      return sendJson(res, 200, state.chatBridge);
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/youtube/disconnect') {
      if (ytTimer) { clearInterval(ytTimer); ytTimer = null; }
      state.chatBridge.youtubeConnected = false;
      broadcast('chat_bridge', state.chatBridge);
      return sendJson(res, 200, state.chatBridge);
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/config') {
      const body = await readJsonBody(req);
      config.ai.provider = body.provider || config.ai.provider;
      if (body.endpoint !== undefined) config.ai.endpoint = body.endpoint;
      if (body.model !== undefined) config.ai.model = body.model;
      if (body.apiKey !== undefined && body.apiKey !== '' && !String(body.apiKey).startsWith('***')) {
        config.ai.apiKey = body.apiKey;
      }
      if (body.paused !== undefined) config.ai.paused = Boolean(body.paused);
      if (body.cooldownSec !== undefined) config.ai.cooldownSec = Math.max(5, Math.min(600, Number(body.cooldownSec) || 20));
      if (body.autoBanter !== undefined) config.ai.autoBanter = Boolean(body.autoBanter);
      if (body.quietSec !== undefined) config.ai.quietSec = Math.max(10, Math.min(600, Number(body.quietSec) || 35));
      saveConfig(config);
      broadcast('ai_config', maskedState().ai);
      return sendJson(res, 200, maskedState().ai);
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/trigger') {
      const body = await readJsonBody(req);
      const result = await triggerAiBanter({
        force: body.force !== false,
        personaId: body.personaId || null,
        prompt: body.prompt || ''
      });
      return sendJson(res, 200, result);
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const code = (err?.message === 'Invalid JSON' || err?.message === 'Body too large') ? 400 : 500;
    return sendJson(res, code, { error: err?.message || 'Server error' });
  }
});

wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ event: 'init', payload: maskedState() }));
});

setInterval(() => {
  if (!config.ai.autoBanter || config.ai.paused) return;
  const now = Date.now();
  const cooldownMs = Number(config.ai.cooldownSec || 20) * 1000;
  const quietMs = Number(config.ai.quietSec || 35) * 1000;
  if (now - state.lastAiTriggerAt < cooldownMs) return;
  if (now - state.lastRealChatAt < quietMs) return; // Human-First Rule
  const hasNewSpeech = state.lastSpeechAt > state.lastAiTriggerAt;
  const longSilence = now - state.lastAiTriggerAt >= quietMs * 2;
  if (hasNewSpeech || longSilence) {
    triggerAiBanter({ force: false }).catch(() => {});
  }
}, 5000);

function cleanup() {
  if (obsProc) { try { obsProc.kill(); } catch {} obsProc = null; }
  if (micProc) { try { micProc.kill(); } catch {} micProc = null; }
  if (ssnWs) { try { ssnWs.close(); } catch {} ssnWs = null; }
  if (twitchWs) { try { twitchWs.close(); } catch {} twitchWs = null; }
  if (kickWs) { try { kickWs.close(); } catch {} kickWs = null; }
  if (ytTimer) { clearInterval(ytTimer); ytTimer = null; }
  if (relayProc) { try { relayProc.kill(); } catch {} relayProc = null; }
  if (standaloneProc) { try { standaloneProc.kill(); } catch {} standaloneProc = null; }
  if (micInstallProc) { try { micInstallProc.kill(); } catch {} micInstallProc = null; }
}
process.on('uncaughtException', (err) => { console.error('Uncaught:', redactSecrets(err?.message || err)); });
process.on('unhandledRejection', (err) => { console.error('Unhandled:', redactSecrets(err?.message || err)); });
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('SIGTERM', () => { cleanup(); process.exit(0); });

server.listen(PORT, '127.0.0.1', () => {
  console.log(`LiveGoblin running at http://127.0.0.1:${PORT}`);
  console.log(`OBS 16:9 Overlay: http://127.0.0.1:${PORT}/overlay?layout=16x9`);
  console.log(`OBS 9:16 Overlay: http://127.0.0.1:${PORT}/overlay?layout=9x16`);
  if (process.env.LIVEGOBLIN_NO_AUTO_OBS !== '1') {
    ensureEngineReady().catch(() => {});
    let reconnectDelay = 3000;
    const scheduleReconnect = () => {
      setTimeout(async () => {
        if (!state.obs.connected && config.preferences.engineMode === 'obs' && !engineBooting) {
          await connectObs(config.obsUrl, config.obsPassword).catch(() => {});
          reconnectDelay = state.obs.connected ? 3000 : Math.min(20000, reconnectDelay * 2);
        } else if (state.obs.connected) {
          reconnectDelay = 3000;
        }
        scheduleReconnect();
      }, reconnectDelay);
    };
    scheduleReconnect();
  }
});
